#!/usr/bin/env node
/**
 * DSAF — Universal Repo Auto-Distribution & Upgrade Tool (`dsaf update`).
 * Inspects and safely updates any repository using DSAF:
 * - Installed CLI vs npm `latest`
 * - Installed agent skills (Claude, Cursor, Codex, Antigravity, `.agents`)
 * - `.dsaf/personas.json` (preserving `.dsaf/personas.custom.json`)
 * - `.dsaf-guardrails/` scanner & CI rules
 * - `.github/workflows/` semver pins (preserving floating `@v<major>` channel)
 * - Project/User MCP JSON configs and project agent-hook configs (pinned `@cyberskill/dsaf@<version>` is moved to this version)
 * Zero external dependencies.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { generateGuardrails } from "./generate-guardrails.mjs";
import { generatePersonas } from "./generate-personas.mjs";
import { installSkills, resolveTargets } from "./install-skill.mjs";
import { installMcpConfig, resolveMcpTargets } from "./mcp-server.mjs";
import { assertPathWithinRoot, errorExitCode, exitAfterStdoutFlush, writeValidatedOutputFile } from "./ci-report.mjs";
import { analyzeDirectory } from "./recon.mjs";
import { escCtl, safeErr } from "./term-safe.mjs";
import { checkLatestVersion, compareSemver, parseSemver } from "./update-check.mjs";
import { DSAF_VERSION } from "./version.mjs";

export const UPDATE_VERSION = DSAF_VERSION;

function relPath(base, target) {
  return relative(base, target).replace(/\\/g, "/") || ".";
}

function readBoundedUtf8(filePath, label = filePath, maxBytes = 2_000_000) {
  let st;
  try {
    st = statSync(filePath);
  } catch (err) {
    if (err?.code === "ENOTDIR") {
      throw new Error(`Existing ${label} parent path is not a directory: ${dirname(filePath)}`);
    }
    throw err;
  }
  if (!st.isFile()) {
    throw new Error(`Existing ${label} is not a regular file: ${filePath}`);
  }
  if (st.size > maxBytes) {
    throw new Error(`Refusing to read oversized file (${st.size} bytes > ${maxBytes} bytes): ${label}`);
  }
  return readFileSync(filePath, "utf8");
}

function readJsonObjectStrict(absPath, label = absPath) {
  let lst;
  try {
    lst = lstatSync(absPath);
  } catch (err) {
    if (err?.code === "ENOTDIR") {
      throw new Error(`Existing ${label} parent path is not a directory: ${dirname(absPath)}`);
    }
    throw err;
  }
  if (lst.isSymbolicLink() && !existsSync(absPath)) {
    throw new Error(`Existing ${label} is a broken symlink: ${absPath}`);
  }
  if (!statSync(absPath).isFile()) {
    throw new Error(`Existing ${label} is not a regular file: ${absPath}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(readBoundedUtf8(absPath, label));
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Refusing to read oversized file")) throw err;
    throw new Error(`Existing ${label} is invalid JSON: ${err.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Existing ${label} must be a JSON object.`);
  }
  return parsed;
}

function isOlderSemver(ver, target = UPDATE_VERSION) {
  const clean = String(ver || "").trim();
  if (!/^[vV]?\d/.test(clean) || !parseSemver(clean)) return false;
  const cmp = compareSemver(clean, target);
  return cmp !== null && cmp < 0;
}

function canonicalCompareKey(p) {
  let cur = resolve(p);
  const trailing = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    trailing.unshift(basename(cur));
    cur = parent;
  }
  let canon = cur;
  try {
    canon = (realpathSync.native || realpathSync)(cur);
  } catch {
    canon = resolve(cur);
  }
  const full = trailing.length > 0 ? join(canon, ...trailing) : canon;
  return process.platform === "darwin" || process.platform === "win32" ? full.toLowerCase() : full;
}

function assertContainedProjectReadPath(absTarget, targetPath, label) {
  assertPathWithinRoot(absTarget, targetPath, label, { allowEqual: false });
  const relSegs = relative(resolve(absTarget), resolve(targetPath))
    .split(/[/\\]+/)
    .filter(Boolean);
  let cur = resolve(absTarget);
  for (const seg of relSegs) {
    cur = join(cur, seg);
    let lst = null;
    try {
      lst = lstatSync(cur);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return false;
      throw err;
    }
    if (lst.isSymbolicLink()) {
      let curKey = null;
      try {
        curKey = canonicalCompareKey(cur);
      } catch {
        curKey = null;
      }
      if (curKey) {
        const rootKeyNow = canonicalCompareKey(absTarget);
        const rootPrefNow = rootKeyNow.endsWith(sep) ? rootKeyNow : rootKeyNow + sep;
        if (curKey !== rootKeyNow && !curKey.startsWith(rootPrefNow)) {
          throw new Error(`Project path '${label}' escapes target root '${absTarget}': ${cur}`);
        }
      }
    }
  }
  const rootKey = canonicalCompareKey(absTarget);
  const rootPref = rootKey.endsWith(sep) ? rootKey : rootKey + sep;
  const targetKey = canonicalCompareKey(targetPath);
  if (targetKey !== rootKey && !targetKey.startsWith(rootPref)) {
    throw new Error(`Project path '${label}' escapes target root '${absTarget}': ${targetPath}`);
  }
  return true;
}

function isRegularFile(p) {
  try {
    return existsSync(p) && statSync(p).isFile();
  } catch {
    return false;
  }
}

function collectSkillTargets({ absTarget, scope, allAgents, home }) {
  const targets = [];
  const seenPaths = new Set();
  const scopesToScan = (
    scope === "user"
      ? ["user"]
      : allAgents && !scope
      ? ["project", "user"]
      : [scope || "project"]
  ).filter((sc) => sc !== "user" || Boolean(home));

  for (const sc of scopesToScan) {
    for (const entry of resolveTargets({ agent: "all", scope: sc, cwd: absTarget, home })) {
      const canonEntry = canonicalCompareKey(entry.path);
      if (seenPaths.has(canonEntry)) continue;
      seenPaths.add(canonEntry);
      const skillMd = join(entry.path, "SKILL.md");
      if (sc === "project" && !assertContainedProjectReadPath(absTarget, skillMd, relPath(absTarget, skillMd))) continue;
      if (!isRegularFile(skillMd)) continue;
      const body = readBoundedUtf8(skillMd, sc === "project" ? relPath(absTarget, skillMd) : skillMd);
      const m =
        body.match(/DSAF\s+v(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)/i) ||
        body.match(/version:\s*"?(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)"?/i);
      const installedVersion = m ? m[1] : "unknown";
      const outdated = installedVersion === "unknown" || isOlderSemver(installedVersion, UPDATE_VERSION);
      targets.push({
        agent: entry.agent,
        scope: entry.scope,
        path: entry.path,
        displayPath: sc === "project" ? relPath(absTarget, entry.path) : entry.path,
        installedVersion,
        targetVersion: UPDATE_VERSION,
        status: outdated ? "outdated" : "up_to_date",
      });
    }
  }
  return targets;
}

function stripWorkflowRefDelims(rawRef) {
  let ref = String(rawRef || "");
  while (ref.length > 0 && (/[,;:)\]}\`&|]$/.test(ref) || (ref.endsWith(".") && !ref.endsWith("..")))) {
    ref = ref.slice(0, -1);
  }
  return ref;
}

function splitYamlCodeAndComment(line, state = null) {
  const inBlockScalar = Boolean(state && state.inBlockScalar);
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === "'") {
      if (ch === "'") {
        if (!inBlockScalar && line[i + 1] === "'") {
          i++;
          continue;
        }
        quote = null;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < line.length) {
        i++;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (inBlockScalar && ch === "\\" && i + 1 < line.length) {
      i++;
      continue;
    }
    const canOpenQuote = (ch === "'" || ch === '"') && (i === 0 || /[\s:\-[{,=(]/.test(line[i - 1]));
    if (canOpenQuote) {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /[ \t]/.test(line[i - 1]))) {
      return { code: line.slice(0, i), comment: line.slice(i) };
    }
  }
  return { code: line, comment: "" };
}

function parseYamlBlockScalarHeader(code) {
  let end = code.length;
  while (end > 0 && (code[end - 1] === " " || code[end - 1] === "\t" || code[end - 1] === "\r")) end--;
  if (end === 0) return null;

  let indPos = -1;
  let expIndentStr = "";
  for (let offset = 1; offset <= 3 && end - offset >= 0; offset++) {
    const pos = end - offset;
    if (code[pos] === "|" || code[pos] === ">") {
      const m = /^(?:([+-])([1-9])?|([1-9])([+-])?)?$/.exec(code.slice(pos + 1, end));
      if (m) {
        indPos = pos;
        expIndentStr = m[2] || m[3] || "";
        break;
      }
    }
  }
  if (indPos === -1) return null;

  const isWs = (ch) => ch === " " || ch === "\t" || ch === "\r";
  const prefix = code.slice(0, indPos);
  let i = 0;
  while (i < indPos && isWs(prefix[i])) i++;

  // Advance across `- \s+` sequence prefixes in O(N) without regex backtracking.
  const seqEnds = [];
  while (i < indPos && prefix[i] === "-" && i + 1 < indPos && isWs(prefix[i + 1])) {
    let j = i + 1;
    while (j < indPos && isWs(prefix[j])) j++;
    seqEnds.push(j);
    i = j;
  }

  if (i === indPos) {
    return seqEnds.length > 0 ? { expIndentStr, seqMapLen: null } : null;
  }
  if (prefix[i] === ":") {
    if (seqEnds.length === 0 || prefix.slice(i + 1).trim() !== "") return null;
    return { expIndentStr, seqMapLen: i };
  }

  if (prefix[i] === '"') {
    let k = i + 1;
    let closed = false;
    while (k < indPos) {
      if (prefix[k] === "\\" && k + 1 < indPos) {
        k += 2;
        continue;
      }
      if (prefix[k] === '"') {
        k++;
        closed = true;
        break;
      }
      k++;
    }
    if (!closed) return null;
    while (k < indPos && isWs(prefix[k])) k++;
    if (k >= indPos || prefix[k] !== ":" || prefix.slice(k + 1).trim() !== "") return null;
    return { expIndentStr, seqMapLen: seqEnds.length > 0 ? i : null };
  }

  if (prefix[i] === "'") {
    let k = i + 1;
    let closed = false;
    while (k < indPos) {
      if (prefix[k] === "'") {
        if (k + 1 < indPos && prefix[k + 1] === "'") {
          k += 2;
          continue;
        }
        k++;
        closed = true;
        break;
      }
      k++;
    }
    if (!closed) return null;
    while (k < indPos && isWs(prefix[k])) k++;
    if (k >= indPos || prefix[k] !== ":" || prefix.slice(k + 1).trim() !== "") return null;
    return { expIndentStr, seqMapLen: seqEnds.length > 0 ? i : null };
  }

  if (prefix[i] === "#" || prefix[i] === "|" || prefix[i] === ">") return null;
  let pEnd = indPos;
  while (pEnd > i && isWs(prefix[pEnd - 1])) pEnd--;
  if (pEnd === indPos || pEnd <= i || prefix[pEnd - 1] !== ":") return null;
  for (let k = i; k < pEnd - 1; k++) {
    if (prefix[k] === ":" && isWs(prefix[k + 1])) return null;
  }
  return { expIndentStr, seqMapLen: seqEnds.length > 0 ? i : null };
}

export function splitYamlDocumentLines(raw) {
  const parts = String(raw || "").split(/(\r?\n)/);
  const out = [];
  let blockParentIndent = null;
  let blockContentIndent = null;
  const blockState = { inBlockScalar: false };

  for (let idx = 0; idx < parts.length; idx += 2) {
    const line = parts[idx];
    const eol = parts[idx + 1] || "";
    const leadingIndent = (/^ */.exec(line)?.[0] || "").length;
    const isBlank = /^[ \t]*$/.test(line);

    if (blockParentIndent !== null) {
      const exitsByIndent =
        !isBlank &&
        (leadingIndent <= blockParentIndent || (blockContentIndent !== null && leadingIndent < blockContentIndent));
      if (!exitsByIndent) {
        if (!isBlank && blockContentIndent === null) {
          blockContentIndent = leadingIndent;
        }
        blockState.inBlockScalar = true;
        const { code, comment } = isBlank ? { code: line, comment: "" } : splitYamlCodeAndComment(line, blockState);
        out.push({ code, comment, eol, inBlockScalar: true });
        continue;
      }
      blockParentIndent = null;
      blockContentIndent = null;
      blockState.inBlockScalar = false;
    }

    const { code, comment } = splitYamlCodeAndComment(line, null);
    out.push({ code, comment, eol, inBlockScalar: false });

    const blockHdr = parseYamlBlockScalarHeader(code);
    if (blockHdr) {
      blockParentIndent = blockHdr.seqMapLen !== null ? blockHdr.seqMapLen : leadingIndent;
      blockContentIndent = blockHdr.expIndentStr ? blockParentIndent + Number.parseInt(blockHdr.expIndentStr, 10) : null;
      blockState.inBlockScalar = true;
    }
  }
  return out;
}

export function stripYamlComments(raw) {
  return splitYamlDocumentLines(raw)
    .map((entry) => entry.code)
    .join("\n");
}

function rewriteWorkflowPins(raw, targetVersion = UPDATE_VERSION) {
  const entries = splitYamlDocumentLines(raw);
  const out = [];
  for (const { code, comment, eol } of entries) {
    let nextCode = code.replace(
      /(?<![A-Za-z0-9_@./-])cyberskill-official\/dsaf(\/[A-Za-z0-9._/-]+)?@([vV]?\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)(?=[\s"'#,;:)\]}\`&|]|\.(?:[\s,;:)\]}\`"'#&|]|$)|$)/g,
      (full, sub, ref) => (isOlderSemver(ref, targetVersion) ? `cyberskill-official/dsaf${sub || ""}@v${targetVersion}` : full)
    );
    nextCode = nextCode.replace(
      /(?<![A-Za-z0-9_@./-])@cyberskill\/dsaf@([vV]?\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)(?=[\s"'#,;:)\]}\`&|]|\.(?:[\s,;:)\]}\`"'#&|]|$)|$)/g,
      (full, ref) => (isOlderSemver(ref, targetVersion) ? `@cyberskill/dsaf@${targetVersion}` : full)
    );
    out.push(nextCode + comment + eol);
  }
  return out.join("");
}

// F5: agent hook configs written by `dsaf hook install` / `dsaf setup --with-hook` pin `@cyberskill/dsaf@<version> hook ...`.
// `update` moves an older pin to this version; the unpinned (--track-latest) form and local `node .../dsaf-hook.mjs` are left alone.
const HOOK_PIN_RE = /(@cyberskill\/dsaf@)(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?= hook\b)/g;
function collectHookTargets(absTarget) {
  const items = [];
  for (const rel of [".claude/settings.json", ".cursor/hooks.json", ".codex/hooks.json"]) {
    const full = join(absTarget, rel);
    if (!assertContainedProjectReadPath(absTarget, full, rel)) continue;
    let raw;
    try {
      if (!statSync(full).isFile()) continue;
      raw = readBoundedUtf8(full, rel);
    } catch {
      continue;
    }
    const pins = [...raw.matchAll(HOOK_PIN_RE)].map((m) => m[2]);
    if (pins.length === 0) continue;
    const pinnedOlder = [...new Set(pins.filter((v) => isOlderSemver(v, UPDATE_VERSION)))];
    items.push({ file: rel, fullPath: full, pins: [...new Set(pins)], pinnedOlder, status: pinnedOlder.length > 0 ? "outdated" : "up_to_date" });
  }
  return items;
}

function collectWorkflowTargets(absTarget) {
  const wfDir = join(absTarget, ".github", "workflows");
  if (!assertContainedProjectReadPath(absTarget, wfDir, ".github/workflows")) return [];
  try {
    if (!existsSync(wfDir) || !statSync(wfDir).isDirectory()) return [];
  } catch {
    return [];
  }
  const items = [];
  for (const name of readdirSync(wfDir).sort()) {
    if (!/\.(ya?ml)$/i.test(name)) continue;
    const full = join(wfDir, name);
    const rel = relPath(absTarget, full);
    if (!assertContainedProjectReadPath(absTarget, full, rel)) continue;
    try {
      if (!statSync(full).isFile()) continue;
    } catch {
      continue;
    }
    const raw = readBoundedUtf8(full, rel);
    const codeOnly = stripYamlComments(raw);
    const actionRefs = [...codeOnly.matchAll(/(?<![A-Za-z0-9_@./-])cyberskill-official\/dsaf(?:\/[A-Za-z0-9._/-]+)?@([^\s"'#,;:)\]}\`&|]+)/g)]
      .map((m) => stripWorkflowRefDelims(m[1]))
      .filter(Boolean);
    const npmRefs = [...codeOnly.matchAll(/(?<![A-Za-z0-9_@./-])@cyberskill\/dsaf@([^\s"'#,;:)\]}\`&|]+)/g)]
      .map((m) => stripWorkflowRefDelims(m[1]))
      .filter(Boolean);
    const refs = [...actionRefs, ...npmRefs];
    if (refs.length === 0) continue;

    const pinnedOlder = [];
    let hasFloatingV0 = false;
    for (const ref of actionRefs) {
      if (/^v\d+$/.test(ref)) {
        hasFloatingV0 = true;
        continue;
      }
      if (isOlderSemver(ref, UPDATE_VERSION)) {
        pinnedOlder.push(ref);
      }
    }
    for (const ref of npmRefs) {
      if (isOlderSemver(ref, UPDATE_VERSION)) {
        pinnedOlder.push(`npm:${ref}`);
      }
    }

    items.push({
      file: rel,
      fullPath: full,
      refs,
      hasFloatingV0,
      pinnedOlder,
      status: pinnedOlder.length > 0 ? "outdated" : "up_to_date",
      note: pinnedOlder.length > 0
        ? `Pinned older action/CLI ref(s): ${pinnedOlder.join(", ")}`
        : hasFloatingV0
        ? "Floating major-tag channel preserved"
        : "Up to date",
    });
  }
  return items;
}

// Path-based entry written by `dsaf setup` for user scope: `node <absolute .../bin/dsaf.mjs> mcp`. It follows the install
// it points at, so `update` never rewrites it; it only reports whether that install is there and how old it is.
function classifyPathMcpEntry(dsafCfg) {
  const binPath = dsafCfg.args.find((a) => typeof a === "string" && isAbsolute(a) && /[\\/]bin[\\/]dsaf\.mjs$/.test(a));
  if (!binPath) return null;
  const setupFix = "re-run `dsaf setup`";
  const pkgPath = join(dirname(dirname(binPath)), "package.json");
  let pkg = null;
  try {
    if (statSync(binPath).isFile()) {
      const pLst = lstatSync(pkgPath);
      if (!pLst.isSymbolicLink() && pLst.isFile()) {
        pkg = JSON.parse(readBoundedUtf8(pkgPath, pkgPath));
      }
    }
  } catch {}
  if (pkg?.name !== "@cyberskill/dsaf" || typeof pkg.version !== "string") {
    return { binPath, installedVersion: null, status: "broken", fix: setupFix };
  }
  const outdated = isOlderSemver(pkg.version, UPDATE_VERSION);
  return {
    binPath,
    installedVersion: pkg.version,
    status: outdated ? "outdated" : "up_to_date",
    fix: outdated ? `upgrade the install at that path (for a global install: npm i -g @cyberskill/dsaf@${UPDATE_VERSION}), or ${setupFix}` : null,
  };
}

export function collectMcpTargets({ absTarget, scope, allAgents, home }) {
  const items = [];
  const seenPaths = new Set();
  const scopesToScan = (
    scope === "user"
      ? ["user"]
      : allAgents && !scope
      ? ["project", "user"]
      : [scope || "project"]
  ).filter((sc) => sc !== "user" || Boolean(home));

  for (const sc of scopesToScan) {
    for (const entry of resolveMcpTargets({ agent: "all", scope: sc, cwd: absTarget, home })) {
      const canonEntry = canonicalCompareKey(entry.path);
      if (seenPaths.has(canonEntry)) continue;
      seenPaths.add(canonEntry);
      const displayPath = sc === "project" ? relPath(absTarget, entry.path) : entry.path;
      if (sc === "project" && !assertContainedProjectReadPath(absTarget, entry.path, displayPath)) continue;
      let lst = null;
      try {
        lst = lstatSync(entry.path);
      } catch (err) {
        if (err?.code === "ENOENT" || err?.code === "ENOTDIR") continue;
        throw err;
      }
      if (lst.isSymbolicLink() && !existsSync(entry.path)) {
        throw new Error(`Existing ${displayPath} is a broken symlink: ${entry.path}`);
      }
      if (!statSync(entry.path).isFile()) {
        throw new Error(`Existing ${displayPath} is not a regular file: ${entry.path}`);
      }
      const rawContent = readBoundedUtf8(entry.path, displayPath).trim();
      const parsed = rawContent ? readJsonObjectStrict(entry.path, displayPath) : {};
      if (
        parsed.mcpServers !== undefined &&
        (!parsed.mcpServers || typeof parsed.mcpServers !== "object" || Array.isArray(parsed.mcpServers))
      ) {
        throw new Error(`Existing ${displayPath} 'mcpServers' must be a JSON object.`);
      }
      const dsafCfg = parsed?.mcpServers?.dsaf;
      if (!dsafCfg || !Array.isArray(dsafCfg.args)) continue;
      const pathEntry = classifyPathMcpEntry(dsafCfg);
      if (pathEntry) {
        items.push({
          agent: entry.agent,
          scope: entry.scope,
          path: entry.path,
          displayPath,
          packageSpec: pathEntry.installedVersion ? `@cyberskill/dsaf@${pathEntry.installedVersion}` : "",
          launch: "path",
          ...pathEntry,
        });
        continue;
      }
      const spec = dsafCfg.args.find((a) => typeof a === "string" && a.startsWith("@cyberskill/dsaf")) || "";
      const m = spec.match(/^@cyberskill\/dsaf@(v?\d+\.\d+\.\d+.*)$/i);
      const outdated = Boolean(m && isOlderSemver(m[1], UPDATE_VERSION));
      items.push({
        agent: entry.agent,
        scope: entry.scope,
        path: entry.path,
        displayPath,
        packageSpec: spec,
        status: outdated ? "outdated" : "up_to_date",
      });
    }
  }
  return items;
}

function inspectPersonas(absTarget) {
  const personasPath = join(absTarget, ".dsaf", "personas.json");
  if (!assertContainedProjectReadPath(absTarget, personasPath, ".dsaf/personas.json")) return null;
  try {
    lstatSync(personasPath);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
    throw err;
  }
  const personasDoc = readJsonObjectStrict(personasPath, ".dsaf/personas.json");
  const personasVer = typeof personasDoc?.version === "string" ? personasDoc.version : null;
  const personasDepth = ["quick", "auto", "deep"].includes(personasDoc?.depth) ? personasDoc.depth : null;
  const personasMaxCap = Number.isSafeInteger(personasDoc?.maxCap) && personasDoc.maxCap > 0 ? personasDoc.maxCap : null;
  const rawSurface = typeof personasDoc?.surfaceMode === "string" ? personasDoc.surfaceMode.trim().toLowerCase() : "";
  const surfaceMode = ["persuade", "operate", "read", "experience"].includes(rawSurface) ? rawSurface : null;
  const rawMode = typeof personasDoc?.recommendedMode === "string" ? personasDoc.recommendedMode.trim().toUpperCase() : "";
  const mode = ["S", "C", "P"].includes(rawMode) ? rawMode : null;

  const cmp = personasVer ? compareSemver(personasVer, UPDATE_VERSION) : null;
  const personasNewer = cmp !== null && cmp > 0;
  const needsPersonasUpdate =
    !personasNewer && (!personasVer || !parseSemver(personasVer) || isOlderSemver(personasVer, UPDATE_VERSION));

  return {
    present: true,
    version: personasVer,
    depth: personasDepth,
    maxCap: personasMaxCap,
    mode,
    surfaceMode,
    needsPersonasUpdate,
    status: needsPersonasUpdate ? "outdated" : "up_to_date",
  };
}

function inspectGuardrails(absTarget) {
  const guardDir = join(absTarget, ".dsaf-guardrails");
  if (!assertContainedProjectReadPath(absTarget, guardDir, ".dsaf-guardrails")) return null;
  const checkerPath = join(guardDir, "check-design-discipline.mjs");
  const rulesPath = join(guardDir, "AGENTS-dsaf-rules.md");
  const ymlPath = join(guardDir, "dsaf-regression-gate.yml");
  const existing = [checkerPath, rulesPath, ymlPath].filter(
    (p) => assertContainedProjectReadPath(absTarget, p, relPath(absTarget, p)) && isRegularFile(p)
  );
  if (existing.length === 0) return null;

  const versions = new Set();
  let detectedStack = null;
  let detectedMode = null;
  for (const p of existing) {
    const raw = readBoundedUtf8(p, relPath(absTarget, p));
    let m = null;
    for (const ln of raw.split(/\r?\n/)) {
      const idx = ln.search(/DSAF/i);
      if (idx === -1) continue;
      m = /\bv(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)/i.exec(ln.slice(idx + 4));
      if (m) break;
    }
    if (m) versions.add(m[1]);
    if (!detectedStack) {
      const sm = raw.match(/Stack:\s*(tailwind|react|css)/i);
      if (sm) detectedStack = sm[1].toLowerCase();
    }
    if (!detectedMode) {
      const mm = raw.match(/Mode\s+([SCP])\b/);
      if (mm) detectedMode = mm[1];
    }
  }
  const staleVersions = [...versions].filter((v) => !parseSemver(v) || compareSemver(v, UPDATE_VERSION) < 0);
  const hasNewerVersion = [...versions].some((v) => {
    const cmp = compareSemver(v, UPDATE_VERSION);
    return cmp !== null && cmp > 0;
  });
  const outdated = !hasNewerVersion && (staleVersions.length > 0 || versions.size === 0 || existing.length < 3);

  return {
    present: true,
    versions: [...versions],
    stack: detectedStack,
    mode: detectedMode,
    status: outdated ? "outdated" : "up_to_date",
  };
}

function assertWritableTargetType(absPath, expectDir, label, stopDir) {
  if (stopDir) {
    assertPathWithinRoot(stopDir, absPath, label, { allowEqual: false });
  }
  let cur = dirname(absPath);
  while (stopDir && cur && cur !== stopDir && cur.startsWith(stopDir)) {
    let lst = null;
    try {
      lst = lstatSync(cur);
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") throw err;
    }
    if (lst) {
      if (lst.isSymbolicLink() && (!existsSync(cur) || !statSync(cur).isDirectory())) {
        throw new Error(`Destination parent for '${label}' is not a valid directory: ${cur}`);
      }
      if (!lst.isSymbolicLink() && !lst.isDirectory()) {
        throw new Error(`Destination parent for '${label}' is not a directory: ${cur}`);
      }
      break;
    }
    const next = dirname(cur);
    if (next === cur) break;
    cur = next;
  }
  let targetLst = null;
  try {
    targetLst = lstatSync(absPath);
  } catch (err) {
    if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") throw err;
  }
  if (targetLst) {
    if (targetLst.isSymbolicLink()) {
      throw new Error(`Refusing symlinked destination path '${label}': ${absPath}`);
    }
    const st = statSync(absPath);
    if (expectDir && !st.isDirectory()) {
      throw new Error(`Destination directory '${label}' is blocked by an existing file: ${absPath}`);
    }
    if (!expectDir && st.isDirectory()) {
      throw new Error(`Destination file '${label}' is a directory: ${absPath}`);
    }
  }
}

function inspectLocalUpdateState(targetDir = ".", opts = {}) {
  if (typeof targetDir !== "string" || targetDir.trim().length === 0) {
    throw new Error("Target directory must be a non-empty path.");
  }
  const absTarget = resolve(targetDir);
  if (!existsSync(absTarget) || !statSync(absTarget).isDirectory()) {
    throw new Error(`Target directory not found: ${absTarget}`);
  }
  let scope = null;
  if (opts.scope !== undefined && opts.scope !== null) {
    const normScope = typeof opts.scope === "string" ? opts.scope.trim().toLowerCase() : opts.scope;
    if (normScope !== "project" && normScope !== "user") {
      throw new Error(`Unsupported --scope '${opts.scope}'. Expected 'project' or 'user'.`);
    }
    scope = normScope;
  }
  const rawHome = opts.home !== undefined ? opts.home : homedir();
  const hasHome = typeof rawHome === "string" && rawHome.trim().length > 0;
  if (scope === "user" && !hasHome) {
    throw new Error("User home directory could not be resolved (HOME is empty).");
  }
  const home = hasHome ? resolve(rawHome) : null;
  const allAgents = Boolean(opts.allAgents);
  const skills = collectSkillTargets({ absTarget, scope, allAgents, home });
  const personas = inspectPersonas(absTarget);
  const guardrails = inspectGuardrails(absTarget);
  const workflows = collectWorkflowTargets(absTarget);
  const mcpConfigs = collectMcpTargets({ absTarget, scope, allAgents, home });
  const hooks = collectHookTargets(absTarget);
  return { absTarget, home, skills, personas, guardrails, workflows, mcpConfigs, hooks };
}

function planAndValidateApply({ absTarget, home, before }) {
  let personaUpdatePlan = null;
  if (before.personas?.status === "outdated") {
    const dsafDir = join(absTarget, ".dsaf");
    assertWritableTargetType(dsafDir, true, ".dsaf", absTarget);
    assertWritableTargetType(join(dsafDir, "personas.json"), false, ".dsaf/personas.json", absTarget);
    assertWritableTargetType(join(dsafDir, "personas.custom.json"), false, ".dsaf/personas.custom.json", absTarget);
    const recon = analyzeDirectory(absTarget);
    const mode = before.personas.mode || recon.recommendedMode || "P";
    const surfaceMode = before.personas.surfaceMode || recon.surfaceMode || "persuade";
    const personaReport = generatePersonas(absTarget, {
      depth: before.personas.depth || "auto",
      ...(before.personas.maxCap != null ? { max: before.personas.maxCap } : {}),
      recon: { ...recon, recommendedMode: mode, surfaceMode: String(surfaceMode).toLowerCase() },
      relativeTarget: ".",
    });
    personaUpdatePlan = { dsafDir, personaReport };
  }
  let guardrailUpdatePlan = null;
  if (before.guardrails?.status === "outdated") {
    const recon = analyzeDirectory(absTarget);
    const frameworks = (recon.stack?.frameworks || []).map((f) => String(f).toLowerCase());
    const inferredStack =
      Boolean(recon.stack?.hasTailwindTheme) || frameworks.some((f) => f.includes("tailwind")) ? "tailwind" : "css";
    const stack = before.guardrails.stack || inferredStack;
    const mode = before.guardrails.mode || recon.recommendedMode || "C";
    guardrailUpdatePlan = { stack, mode };
  }

  if (guardrailUpdatePlan) {
    const guardDir = join(absTarget, ".dsaf-guardrails");
    assertWritableTargetType(guardDir, true, ".dsaf-guardrails", absTarget);
    for (const gf of ["check-design-discipline.mjs", "dsaf-regression-gate.yml", "AGENTS-dsaf-rules.md"]) {
      assertWritableTargetType(join(guardDir, gf), false, `.dsaf-guardrails/${gf}`, absTarget);
    }
  }
  for (const s of before.skills) {
    if (s.status === "outdated") {
      assertWritableTargetType(s.path, true, s.displayPath || s.path, s.scope === "project" ? absTarget : null);
      installSkills({
        agent: s.agent,
        scope: s.scope,
        cwd: absTarget,
        home,
        dryRun: true,
      });
    }
  }
  for (const wf of before.workflows) {
    if (wf.status !== "outdated") continue;
    assertWritableTargetType(wf.fullPath, false, wf.file, absTarget);
    if (!existsSync(wf.fullPath) || !statSync(wf.fullPath).isFile()) {
      throw new Error(`Destination workflow file '${wf.file}' is not a regular file: ${wf.fullPath}`);
    }
  }
  for (const mcp of before.mcpConfigs) {
    if (mcp.status !== "outdated" || mcp.launch === "path") continue;
    assertWritableTargetType(mcp.path, false, mcp.displayPath, mcp.scope === "project" ? absTarget : null);
    installMcpConfig({
      agent: mcp.agent,
      scope: mcp.scope,
      cwd: absTarget,
      home,
      packageTag: UPDATE_VERSION,
      dryRun: true,
    });
  }
  for (const hk of before.hooks) {
    if (hk.status === "outdated") assertWritableTargetType(hk.fullPath, false, hk.file, absTarget);
  }
  return { personaUpdatePlan, guardrailUpdatePlan };
}

function countLocalOutdated(localState) {
  let c = localState.skills.filter((s) => s.status === "outdated").length;
  if (localState.personas?.status === "outdated") c++;
  if (localState.guardrails?.status === "outdated") c++;
  c += localState.workflows.filter((w) => w.status === "outdated").length;
  c += localState.mcpConfigs.filter((m) => m.status === "outdated").length;
  c += (localState.hooks || []).filter((h) => h.status === "outdated").length;
  return c;
}

function resolveEffectiveCachePath(opts = {}) {
  if (opts.cachePath !== undefined) return opts.cachePath;
  if (process.env.DSAF_UPDATE_CACHE || process.env.DSAF_UPDATE_CACHE_DIR) return undefined;
  if (Object.prototype.hasOwnProperty.call(opts, "home") && opts.home !== undefined) {
    if (typeof opts.home === "string" && opts.home.trim()) {
      return join(opts.home.trim(), ".dsaf", "update-check.json");
    }
    return null;
  }
  return undefined;
}

export async function inspectProjectUpdates(targetDir = ".", opts = {}) {
  const local = inspectLocalUpdateState(targetDir, opts);
  const cli = await checkLatestVersion({
    currentVersion: opts.currentVersion || UPDATE_VERSION,
    cacheOnly: Boolean(opts.offline),
    forceRefresh: !opts.offline && Boolean(opts.refresh),
    cachePath: resolveEffectiveCachePath(opts),
    fetchImpl: opts.fetchImpl,
  });

  const outdatedCount = (cli.outdated ? 1 : 0) + countLocalOutdated(local);

  return {
    schema: "dsaf-update/1",
    version: UPDATE_VERSION,
    target: local.absTarget,
    cli,
    skills: local.skills,
    personas: local.personas,
    guardrails: local.guardrails,
    workflows: local.workflows,
    mcpConfigs: local.mcpConfigs,
    outdatedCount,
  };
}

export async function runUpdate(targetDir = ".", opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const checkOnly = Boolean(opts.check);

  // Pre-validate all local targets, personas, guardrails, workflows, and MCP targets BEFORE any npm fetch or cache write
  const localBefore = inspectLocalUpdateState(targetDir, opts);
  const { absTarget, home } = localBefore;
  const applyPlan = !checkOnly ? planAndValidateApply({ absTarget, home, before: localBefore }) : { personaUpdatePlan: null, guardrailUpdatePlan: null };

  const cli = await checkLatestVersion({
    currentVersion: opts.currentVersion || UPDATE_VERSION,
    cacheOnly: Boolean(opts.offline),
    forceRefresh: !opts.offline && Boolean(opts.refresh),
    cachePath: resolveEffectiveCachePath(opts),
    fetchImpl: opts.fetchImpl,
  });
  const before = {
    schema: "dsaf-update/1",
    version: UPDATE_VERSION,
    target: absTarget,
    cli,
    skills: localBefore.skills,
    personas: localBefore.personas,
    guardrails: localBefore.guardrails,
    workflows: localBefore.workflows,
    mcpConfigs: localBefore.mcpConfigs,
    hooks: localBefore.hooks,
    outdatedCount: (cli.outdated ? 1 : 0) + countLocalOutdated(localBefore),
  };
  const { personaUpdatePlan, guardrailUpdatePlan } = applyPlan;
  const updated = [];
  const preserved = [];

  if (!checkOnly) {
    // 1. Refresh installed outdated skills
    for (const s of before.skills) {
      if (s.status !== "outdated") continue;
      installSkills({
        agent: s.agent,
        scope: s.scope,
        cwd: absTarget,
        home,
        dryRun,
      });
      updated.push(`skill:${s.agent}:${s.scope} (${s.installedVersion} -> v${UPDATE_VERSION})`);
    }

    // 2. Refresh .dsaf/personas.json while preserving .dsaf/personas.custom.json
    if (personaUpdatePlan) {
      const { dsafDir, personaReport } = personaUpdatePlan;
      if (!dryRun) {
        assertWritableTargetType(dsafDir, true, ".dsaf", absTarget);
        writeValidatedOutputFile(join(dsafDir, "personas.json"), JSON.stringify(personaReport, null, 2) + "\n", { label: ".dsaf/personas.json", rootDir: absTarget });
      }
      updated.push(`.dsaf/personas.json (${before.personas.version || "old"} -> v${UPDATE_VERSION})`);
      if (existsSync(join(dsafDir, "personas.custom.json"))) {
        preserved.push(".dsaf/personas.custom.json");
      }
    }

    // 3. Refresh .dsaf-guardrails/ while preserving stack & mode
    if (guardrailUpdatePlan) {
      const { stack, mode } = guardrailUpdatePlan;
      if (!dryRun) {
        const guardDir = join(absTarget, ".dsaf-guardrails");
        assertWritableTargetType(guardDir, true, ".dsaf-guardrails", absTarget);
        generateGuardrails({
          outDir: guardDir,
          stack,
          mode,
        });
      }
      updated.push(`.dsaf-guardrails (${before.guardrails.versions.join(",") || "stale"} -> v${UPDATE_VERSION})`);
    }

    // 4. Refresh explicit semver workflow pins (keep the floating major-tag channel untouched!)
    for (const wf of before.workflows) {
      if (wf.hasFloatingV0 && wf.pinnedOlder.length === 0) {
        preserved.push(`${wf.file} (floating major tag)`);
      }
      if (wf.status !== "outdated") continue;
      const raw = readBoundedUtf8(wf.fullPath, wf.file);
      const nextRaw = rewriteWorkflowPins(raw, UPDATE_VERSION);
      if (nextRaw !== raw) {
        if (!dryRun) {
          assertWritableTargetType(wf.fullPath, false, wf.file, absTarget);
          writeValidatedOutputFile(wf.fullPath, nextRaw, { label: wf.file, rootDir: absTarget });
        }
        updated.push(`${wf.file} (${wf.pinnedOlder.join(",")} -> v${UPDATE_VERSION})`);
      }
    }

    // 5. Move outdated pinned MCP configs to this exact version (F5: configs stay pinned; `@latest` / dist-tag specs are left alone)
    for (const mcp of before.mcpConfigs) {
      if (mcp.status !== "outdated" || mcp.launch === "path") continue;
      // User scope gets the same launch form `dsaf setup` writes (path-based, or npx resolved outside the project).
      const [moved] = installMcpConfig({
        agent: mcp.agent,
        scope: mcp.scope,
        cwd: absTarget,
        home,
        packageTag: UPDATE_VERSION,
        dryRun,
        dsafBin: opts.dsafBin,
        tmpRoots: opts.tmpRoots,
      });
      updated.push(`mcp:${mcp.agent}:${mcp.scope} (${mcp.packageSpec} -> ${moved?.launch === "path" ? `node ${moved.binPath}` : `@cyberskill/dsaf@${UPDATE_VERSION}`})`);
    }

    // 6. Move outdated pinned agent-hook commands to this exact version
    for (const hk of before.hooks) {
      if (hk.status !== "outdated") continue;
      const raw = readBoundedUtf8(hk.fullPath, hk.file);
      const nextRaw = raw.replace(HOOK_PIN_RE, (full, pre, ver) => (isOlderSemver(ver, UPDATE_VERSION) ? pre + UPDATE_VERSION : full));
      if (!dryRun) {
        assertWritableTargetType(hk.fullPath, false, hk.file, absTarget);
        writeValidatedOutputFile(hk.fullPath, nextRaw, { label: hk.file, rootDir: absTarget });
      }
      updated.push(`${hk.file} (${hk.pinnedOlder.join(",")} -> ${UPDATE_VERSION})`);
    }
  }

  let effectiveOutdatedCount = before.outdatedCount;
  let snapshot = before;
  if (!checkOnly && !dryRun) {
    const afterLocal = await inspectProjectUpdates(absTarget, { ...opts, offline: true, refresh: false });
    effectiveOutdatedCount =
      (before.cli.outdated ? 1 : 0) + (afterLocal.outdatedCount - (afterLocal.cli.outdated ? 1 : 0));
    snapshot = { ...afterLocal, cli: before.cli };
  }

  return {
    ...snapshot,
    outdatedCount: effectiveOutdatedCount,
    beforeOutdatedCount: before.outdatedCount,
    mode: checkOnly ? "check" : dryRun ? "dry-run" : "applied",
    updated,
    preserved: [...new Set(preserved)],
  };
}

function renderUpdateText(res) {
  const lines = [
    `DSAF Update v${res.version} (${res.mode.toUpperCase()}) — Target: ${res.target}`,
    `CLI: installed v${res.cli.currentVersion}${
      res.cli.latestVersion
        ? ` | npm latest v${res.cli.latestVersion}${res.cli.outdated ? " [OUTDATED — run: npm i -g @cyberskill/dsaf@latest]" : " [OK]"}`
        : ` (${res.cli.reason || "offline"})`
    }`,
  ];
  if (res.skills.length > 0) {
    lines.push(`Agent Skills: ${res.skills.map((s) => `${s.displayPath} (${s.installedVersion}:${s.status})`).join(", ")}`);
  }
  if (res.personas) {
    lines.push(`Personas (.dsaf/personas.json): ${res.personas.status} (v${res.personas.version || "?"})`);
  }
  if (res.guardrails) {
    lines.push(`Guardrails (.dsaf-guardrails/): ${res.guardrails.status} (v${res.guardrails.versions.join(",") || "?"})`);
  }
  if (res.workflows.length > 0) {
    lines.push(`Workflows: ${res.workflows.map((w) => `${w.file} [${w.status}]`).join(", ")}`);
  }
  if (res.mcpConfigs.length > 0) {
    lines.push(`MCP Configs: ${res.mcpConfigs.map((m) => `${m.displayPath} (${m.launch === "path" ? `node ${m.binPath} ` : ""}${m.packageSpec}:${m.status})`).join(", ")}`);
    for (const m of res.mcpConfigs) {
      if (m.launch === "path" && m.fix) lines.push(`MCP entry ${m.displayPath} is ${m.status === "broken" ? "broken (no dsaf install at that path)" : "outdated"}: ${m.fix}`);
    }
  }
  if (res.hooks?.length > 0) {
    lines.push(`Hook Configs: ${res.hooks.map((h) => `${h.file} (${h.pins.join(",")}:${h.status})`).join(", ")}`);
  }
  if (res.updated.length > 0) {
    const verb = res.mode === "dry-run" ? "Would update" : "Updated";
    lines.push(`${verb} (${res.updated.length}): ${res.updated.join("; ")}`);
  }
  if (res.preserved.length > 0) lines.push(`Preserved: ${res.preserved.join(", ")}`);
  lines.push(`Outdated items detected: ${res.outdatedCount}`);
  // Versions, package specs and workflow file names come from the repository: no line may carry a control character.
  return lines.map(escCtl).join("\n") + "\n";
}

async function runSelfTest() {
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-update-test-"));
  try {
    const repo = join(scratch, "ext-repo");
    const fakeHome = join(scratch, "home");
    const selfTestCache = join(scratch, "self-test-empty-cache.json");
    const selfTestEnv = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, DSAF_UPDATE_CACHE: selfTestCache };
    delete selfTestEnv.DSAF_UPDATE_CACHE_DIR;
    mkdirSync(join(repo, ".dsaf"), { recursive: true });
    mkdirSync(join(repo, ".dsaf-guardrails"), { recursive: true });
    mkdirSync(join(repo, ".github/workflows"), { recursive: true });
    mkdirSync(join(repo, ".claude/skills/dsaf"), { recursive: true });
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(fakeHome, { recursive: true });

    writeFileSync(join(repo, "src/app.css"), ":root { --ink: #111827; }\n.btn { color: var(--ink); }\n");
    writeFileSync(join(repo, ".claude/skills/dsaf/SKILL.md"), "---\nname: dsaf\n---\n# DSAF v0.9.1\n");
    writeFileSync(
      join(repo, ".dsaf/personas.custom.json"),
      JSON.stringify([{ name: "Custom Domain Reviewer", axis: "Custom Compliance" }])
    );
    writeFileSync(join(repo, ".dsaf/personas.json"), JSON.stringify({ schema: "dsaf-personas/1", version: "0.9.1", recommendedMode: "C", surfaceMode: "Operate", personas: [] }));
    writeFileSync(join(repo, ".dsaf-guardrails/check-design-discipline.mjs"), "// Generated by DSAF v0.9.1\n");
    writeFileSync(join(repo, ".dsaf-guardrails/AGENTS-dsaf-rules.md"), "# DSAF Rules (v0.9.1, Mode C, Stack: tailwind)\n");
    writeFileSync(join(repo, ".dsaf-guardrails/dsaf-regression-gate.yml"), "# Generated by DSAF v0.9.1\n");
    writeFileSync(join(repo, ".github/workflows/dsaf-pin.yml"), "steps:\n  - uses: cyberskill-official/dsaf@v0.9.1\n");
    writeFileSync(join(repo, ".github/workflows/dsaf-floating.yml"), "steps:\n  - uses: cyberskill-official/dsaf@v2026\n");
    mkdirSync(join(repo, ".cursor"), { recursive: true });
    writeFileSync(join(repo, ".claude/settings.json"), JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command", command: "npx -y @cyberskill/dsaf@0.9.1 hook stdin" }] }] } }));
    writeFileSync(join(repo, ".cursor/hooks.json"), JSON.stringify({ version: 1, hooks: { postToolUse: [{ type: "command", command: "npx -y @cyberskill/dsaf hook stdin --format cursor" }] } }));
    writeFileSync(
      join(repo, ".mcp.json"),
      JSON.stringify({ mcpServers: { dsaf: { command: "npx", args: ["-y", "@cyberskill/dsaf@0.9.1", "mcp"] } } })
    );

    const mockFetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ version: "9999.9.9" }),
    });
    const cachePath = join(scratch, "cache.json");

    // 1. Check only finds all outdated components & does not mutate
    const checked = await runUpdate(repo, {
      check: true,
      home: fakeHome,
      cachePath,
      fetchImpl: mockFetch,
    });
    assert.ok(checked.outdatedCount >= 6, `Expected >=6 outdated components, got ${checked.outdatedCount}`);
    assert.equal(checked.updated.length, 0);
    assert.match(readFileSync(join(repo, ".github/workflows/dsaf-pin.yml"), "utf8"), /v0\.9\.1/);

    // 2. Dry-run previews updates without modifying disk
    const dry = await runUpdate(repo, { dryRun: true, home: fakeHome, cachePath, fetchImpl: mockFetch });
    assert.ok(dry.updated.length >= 5);
    assert.match(readFileSync(join(repo, ".github/workflows/dsaf-pin.yml"), "utf8"), /v0\.9\.1/);
    const dryText = renderUpdateText(dry);
    assert.match(dryText, /Would update \(\d+\): /, "R43 A1-L1: dry-run text must say 'Would update'");
    assert.doesNotMatch(dryText, /\nUpdated \(\d+\): /, "R43 A1-L1: dry-run text must not claim files were 'Updated'");

    // 3. Apply updates safely & preserve custom personas & floating major-tag pin
    const applied = await runUpdate(repo, { home: fakeHome, cachePath, fetchImpl: mockFetch });
    assert.ok(applied.updated.length >= 5);
    const updatedPersonas = JSON.parse(readFileSync(join(repo, ".dsaf/personas.json"), "utf8"));
    assert.equal(updatedPersonas.version, UPDATE_VERSION);
    assert.ok(updatedPersonas.personas.some((p) => p.name === "Custom Domain Reviewer"));
    assert.match(readFileSync(join(repo, ".claude/skills/dsaf/SKILL.md"), "utf8"), new RegExp(`v${UPDATE_VERSION.replaceAll(".", "\\.")}`));
    assert.match(readFileSync(join(repo, ".dsaf-guardrails/check-design-discipline.mjs"), "utf8"), new RegExp(`v${UPDATE_VERSION.replaceAll(".", "\\.")}`));
    assert.match(readFileSync(join(repo, ".github/workflows/dsaf-pin.yml"), "utf8"), new RegExp(`cyberskill-official/dsaf@v${UPDATE_VERSION.replaceAll(".", "\\.")}`));
    assert.match(readFileSync(join(repo, ".github/workflows/dsaf-floating.yml"), "utf8"), /cyberskill-official\/dsaf@v2026\b/);
    const updatedMcp = JSON.parse(readFileSync(join(repo, ".mcp.json"), "utf8"));
    assert.deepEqual(updatedMcp.mcpServers.dsaf.args, ["-y", `@cyberskill/dsaf@${UPDATE_VERSION}`, "mcp"]);
    // F5: an older pinned hook command is moved to this version; the unpinned (--track-latest) form is left alone
    assert.ok(readFileSync(join(repo, ".claude/settings.json"), "utf8").includes(`npx -y @cyberskill/dsaf@${UPDATE_VERSION} hook stdin`));
    assert.ok(readFileSync(join(repo, ".cursor/hooks.json"), "utf8").includes("npx -y @cyberskill/dsaf hook stdin --format cursor"));
    assert.ok(applied.updated.some((u) => u.startsWith(".claude/settings.json (0.9.1 -> ")));

    // 4. Re-inspect offline
    const afterReinspect = await inspectProjectUpdates(repo, {
      home: fakeHome,
      cachePath: join(scratch, "fresh-cache.json"),
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ version: UPDATE_VERSION }) }),
    });
    assert.equal(afterReinspect.outdatedCount, 0, "All updated project items must now report up-to-date");

    // Path-based user-scope MCP entry (`node <abs>/bin/dsaf.mjs mcp`): recognised as current / outdated / broken, never rewritten
    const peHome = join(scratch, "pe-home");
    const peRepo = join(scratch, "pe-repo");
    mkdirSync(peHome, { recursive: true });
    mkdirSync(peRepo, { recursive: true });
    const peInstall = (name, version) => {
      const pkgDir = join(scratch, name, "node_modules/@cyberskill/dsaf");
      mkdirSync(join(pkgDir, "bin"), { recursive: true });
      writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "@cyberskill/dsaf", version }));
      writeFileSync(join(pkgDir, "bin/dsaf.mjs"), "");
      return join(pkgDir, "bin", "dsaf.mjs");
    };
    const peCur = peInstall("pe-cur", UPDATE_VERSION);
    const peOpts = { home: peHome, scope: "user", offline: true, cachePath: selfTestCache };
    const peCfgPath = join(peHome, ".claude.json");
    for (const [bin, status] of [
      [peCur, "up_to_date"],
      [peInstall("pe-old", "0.9.1"), "outdated"],
      [join(scratch, "pe-gone/bin/dsaf.mjs"), "broken"],
    ]) {
      const peRaw = JSON.stringify({ mcpServers: { dsaf: { command: "node", args: [bin, "mcp"] } } });
      writeFileSync(peCfgPath, peRaw);
      const peChk = await inspectProjectUpdates(peRepo, peOpts);
      assert.equal(peChk.mcpConfigs.length, 1);
      assert.equal(peChk.mcpConfigs[0].launch, "path");
      assert.equal(peChk.mcpConfigs[0].status, status, `path-based MCP entry ${bin}`);
      assert.equal(peChk.outdatedCount, status === "outdated" ? 1 : 0);
      const peDone = await runUpdate(peRepo, peOpts);
      assert.equal(readFileSync(peCfgPath, "utf8"), peRaw, "update must not rewrite a path-based MCP entry");
      assert.equal(peDone.mcpConfigs[0].status, status);
      if (status !== "up_to_date") assert.match(renderUpdateText(peDone), /re-run `dsaf setup`/);
    }
    // An outdated pinned npx entry at user scope moves to the form `dsaf setup` writes: by path from a stable install, npx --prefix otherwise
    const peNoTmp = [join(scratch, "not-the-temp-dir")];
    for (const [bin, entry] of [
      [peCur, { command: "node", args: [peCur, "mcp"] }],
      [peInstall("_npx/abc", UPDATE_VERSION), { command: "npx", args: ["--prefix", join(peHome, ".dsaf", "npx"), "-y", `@cyberskill/dsaf@${UPDATE_VERSION}`, "mcp"] }],
    ]) {
      writeFileSync(peCfgPath, JSON.stringify({ mcpServers: { dsaf: { command: "npx", args: ["-y", "@cyberskill/dsaf@0.9.1", "mcp"] } } }));
      const peMoved = await runUpdate(peRepo, { ...peOpts, dsafBin: bin, tmpRoots: peNoTmp });
      assert.deepEqual(JSON.parse(readFileSync(peCfgPath, "utf8")).mcpServers.dsaf, entry);
      assert.equal(peMoved.mcpConfigs[0].status, "up_to_date");
      assert.equal(peMoved.outdatedCount, 0);
    }

    // 5. Corrupt .dsaf/personas.json rejects strictly, prerelease & custom refs, depth/maxCap & surfaceMode preservation
    const r2Repo = join(scratch, "r2-repo");
    mkdirSync(join(r2Repo, ".dsaf"), { recursive: true });
    mkdirSync(join(r2Repo, ".github/workflows"), { recursive: true });
    writeFileSync(join(r2Repo, ".dsaf/personas.json"), "{ invalid-json");
    await assert.rejects(() => inspectProjectUpdates(r2Repo, { offline: true, cachePath: selfTestCache }), /invalid JSON/);

    writeFileSync(
      join(r2Repo, ".dsaf/personas.json"),
      JSON.stringify({ schema: "dsaf-personas/1", version: "0.9.1", depth: "quick", maxCap: 4, surfaceMode: "Read", personas: [] })
    );
    writeFileSync(
      join(r2Repo, ".github/workflows/ci.yml"),
      [
        "steps:",
        "  - uses: cyberskill-official/dsaf@v0.9.1-rc-1+build.1",
        "  - uses: cyberskill-official/dsaf@v0.9.1_custom",
        "  - run: npx -y @cyberskill/dsaf@0.9.1 check .",
      ].join("\n") + "\n"
    );
    const r2Applied = await runUpdate(r2Repo, {
      offline: true,
      cachePath: join(scratch, "fresh-cache.json"),
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ version: UPDATE_VERSION }) }),
    });
    assert.equal(r2Applied.outdatedCount, 0);
    const r2Wf = readFileSync(join(r2Repo, ".github/workflows/ci.yml"), "utf8");
    assert.match(r2Wf, new RegExp(`uses: cyberskill-official/dsaf@v${UPDATE_VERSION.replaceAll(".", "\\.")}\\n`));
    assert.match(r2Wf, /uses: cyberskill-official\/dsaf@v0\.9\.1_custom/);
    assert.match(r2Wf, new RegExp(`npx -y @cyberskill/dsaf@${UPDATE_VERSION.replaceAll(".", "\\.")} check \\.`));
    const r2Personas = JSON.parse(readFileSync(join(r2Repo, ".dsaf/personas.json"), "utf8"));
    assert.equal(r2Personas.depth, "quick");
    assert.equal(r2Personas.maxCap, 4);
    assert.equal(r2Personas.surfaceMode, "read", "Existing personas.surfaceMode must be preserved when regenerating personas.json");
    assert.equal(r2Applied.personas.status, "up_to_date");
    assert.equal(r2Applied.workflows[0].status, "up_to_date");

    // 6. Newer personas/guardrails never downgraded, malformed personas.custom.json aborts BEFORE mutating skill files or fetching remote
    const r5Repo = join(scratch, "r5-newer");
    mkdirSync(join(r5Repo, ".dsaf"), { recursive: true });
    mkdirSync(join(r5Repo, ".dsaf-guardrails"), { recursive: true });
    writeFileSync(join(r5Repo, ".dsaf/personas.json"), JSON.stringify({ schema: "dsaf-personas/1", version: "9999.9.9", personas: [] }));
    writeFileSync(join(r5Repo, ".dsaf-guardrails/check-design-discipline.mjs"), "// DSAF v9999.9.9\n");
    const r5Check = await inspectProjectUpdates(r5Repo, { offline: true, cachePath: selfTestCache });
    assert.equal(r5Check.personas.status, "up_to_date");
    assert.equal(r5Check.guardrails.status, "up_to_date");

    const r7Repo = join(scratch, "r7-malformed-personas");
    mkdirSync(join(r7Repo, ".dsaf"), { recursive: true });
    mkdirSync(join(r7Repo, "src"), { recursive: true });
    writeFileSync(join(r7Repo, "src/App.tsx"), "export const App = () => <h1>Hello</h1>;\n");
    installSkills({ agent: "claude", scope: "project", cwd: r7Repo });
    writeFileSync(join(r7Repo, ".claude/skills/dsaf/SKILL.md"), "---\nname: dsaf\n---\nDSAF v0.9.1\n");
    writeFileSync(join(r7Repo, ".dsaf/personas.json"), JSON.stringify({ schema: "dsaf-personas/1", version: "0.9.1", personas: [] }));
    writeFileSync(join(r7Repo, ".dsaf/personas.custom.json"), "{ invalid-personas-json");
    let fetchCalls = 0;
    const r18CacheFile = join(scratch, "r18-home/.dsaf/update-check.json");
    await assert.rejects(
      () =>
        runUpdate(r7Repo, {
          home: join(scratch, "r18-home"),
          cachePath: r18CacheFile,
          fetchImpl: async () => {
            fetchCalls++;
            throw new Error("should not fetch");
          },
        }),
      SyntaxError
    );
    assert.equal(fetchCalls, 0);
    assert.equal(existsSync(r18CacheFile), false);
    assert.match(readFileSync(join(r7Repo, ".claude/skills/dsaf/SKILL.md"), "utf8"), /DSAF v0\.9\.1/);

    // 7. Symlink & case dedupe, delimiters (&, |, ;, ), ], `), subpath action pins, repo-root escape, mcpServers array rejection
    const r9RealRepo = join(scratch, "r9-real-repo");
    const r9LinkRepo = join(scratch, "r9-link-repo");
    mkdirSync(r9RealRepo, { recursive: true });
    installSkills({ agent: "claude", scope: "project", cwd: r9RealRepo });
    writeFileSync(
      join(r9RealRepo, ".mcp.json"),
      JSON.stringify({ mcpServers: { dsaf: { command: "npx", args: ["-y", "@cyberskill/dsaf@0.9.1", "mcp"] } } })
    );
    symlinkSync(r9RealRepo, r9LinkRepo);
    const r9SymCheck = await inspectProjectUpdates(r9LinkRepo, { home: r9RealRepo, allAgents: true, offline: true, cachePath: selfTestCache });
    assert.equal(r9SymCheck.skills.length, 1);
    assert.equal(r9SymCheck.mcpConfigs.length, 1);
    const r9Done = await runUpdate(r9RealRepo, { home: r9RealRepo, allAgents: true, offline: true, cachePath: selfTestCache });
    assert.equal(r9Done.mcpConfigs[0].status, "up_to_date");

    // Round 24 (A1 L1, A1 L2, A4 M9): workflow shell operators && / |, mcpServers: [], case-normalized --scope
    const r24WfRepo = join(scratch, "r24-wf-ops");
    mkdirSync(join(r24WfRepo, ".github/workflows"), { recursive: true });
    writeFileSync(
      join(r24WfRepo, ".github/workflows/ci.yml"),
      "steps:\n  - run: npx @cyberskill/dsaf@0.9.1&&echo ok\n  - run: npx @cyberskill/dsaf@0.9.1|cat\n  - uses: cyberskill-official/dsaf/action@v0.9.1\n"
    );
    const r24WfRes = await runUpdate(r24WfRepo, { offline: true, home: fakeHome, cachePath: selfTestCache });
    assert.equal(r24WfRes.outdatedCount, 0);
    const r24WfAfter = readFileSync(join(r24WfRepo, ".github/workflows/ci.yml"), "utf8");
    assert.match(r24WfAfter, new RegExp(`@cyberskill/dsaf@${UPDATE_VERSION.replaceAll(".", "\\.")}&&echo ok`));
    assert.match(r24WfAfter, new RegExp(`@cyberskill/dsaf@${UPDATE_VERSION.replaceAll(".", "\\.")}\\|cat`));
    assert.match(r24WfAfter, new RegExp(`cyberskill-official/dsaf/action@v${UPDATE_VERSION.replaceAll(".", "\\.")}`));

    const r24BadMcp = join(scratch, "r24-bad-mcp");
    mkdirSync(join(r24BadMcp, ".cursor"), { recursive: true });
    writeFileSync(join(r24BadMcp, ".cursor/mcp.json"), '{"mcpServers": []}');
    await assert.rejects(() => inspectProjectUpdates(r24BadMcp, { offline: true, home: fakeHome, cachePath: selfTestCache }), /mcpServers/);

    const r24DirPersonas = join(scratch, "r24-dir-personas");
    mkdirSync(join(r24DirPersonas, ".dsaf/personas.json"), { recursive: true });
    await assert.rejects(() => inspectProjectUpdates(r24DirPersonas, { offline: true, home: fakeHome, cachePath: selfTestCache }), /not a regular file/);

    const r23SymUp = join(scratch, "r23-sym-up");
    mkdirSync(join(r23SymUp, ".dsaf-guardrails"), { recursive: true });
    const r23OutGuard = join(scratch, "r23-out-guard.mjs");
    writeFileSync(r23OutGuard, "// Generated by DSAF v0.9.1\n");
    symlinkSync(r23OutGuard, join(r23SymUp, ".dsaf-guardrails/check-design-discipline.mjs"));
    await assert.rejects(() => runUpdate(r23SymUp, { offline: true, dryRun: false, home: scratch, cachePath: selfTestCache }), /escapes/i);

    const updateSelfPath = fileURLToPath(import.meta.url);
    assert.equal(spawnSync(process.execPath, [updateSelfPath, r24WfRepo, "--scope", "PROJECT", "--offline", "--check"], { encoding: "utf8", env: selfTestEnv }).status, 0);
    assert.equal(spawnSync(process.execPath, [updateSelfPath, r24WfRepo, "--scope", "", "--offline"], { encoding: "utf8", env: selfTestEnv }).status, 2);
    assert.equal(spawnSync(process.execPath, [updateSelfPath, "", "--offline"], { encoding: "utf8", env: selfTestEnv }).status, 2);
    assert.equal(spawnSync(process.execPath, [updateSelfPath, r24WfRepo, r24WfRepo, "--offline", "--check"], { encoding: "utf8", env: selfTestEnv }).status, 2);

    // Round 26 regression (A1-M1): intra-repo live symlink under .dsaf-guardrails fails upfront on --dry-run and apply without mutating skills/personas
    const r26IntraSymRepo = join(scratch, "r26-intra-sym");
    mkdirSync(join(r26IntraSymRepo, ".claude/skills/dsaf"), { recursive: true });
    writeFileSync(join(r26IntraSymRepo, ".claude/skills/dsaf/SKILL.md"), "---\nname: dsaf\ndescription: v0.0.1\n---\nold\n");
    mkdirSync(join(r26IntraSymRepo, ".dsaf"), { recursive: true });
    writeFileSync(join(r26IntraSymRepo, ".dsaf/personas.json"), JSON.stringify({ version: "0.0.1", personas: [{ id: "p1", name: "Old" }] }));
    mkdirSync(join(r26IntraSymRepo, ".dsaf-guardrails"), { recursive: true });
    writeFileSync(join(r26IntraSymRepo, "real-guard.mjs"), "// DSAF Guardrail v0.0.1\n");
    symlinkSync(join(r26IntraSymRepo, "real-guard.mjs"), join(r26IntraSymRepo, ".dsaf-guardrails/check-design-discipline.mjs"));
    assert.equal(spawnSync(process.execPath, [updateSelfPath, r26IntraSymRepo, "--scope", "project", "--dry-run", "--offline"], { encoding: "utf8", env: selfTestEnv }).status, 2);
    assert.equal(spawnSync(process.execPath, [updateSelfPath, r26IntraSymRepo, "--scope", "project", "--offline"], { encoding: "utf8", env: selfTestEnv }).status, 2);
    assert.match(readFileSync(join(r26IntraSymRepo, ".claude/skills/dsaf/SKILL.md"), "utf8"), /v0\.0\.1/);
    assert.equal(JSON.parse(readFileSync(join(r26IntraSymRepo, ".dsaf/personas.json"), "utf8")).version, "0.0.1");

    const r26IntraDirSymRepo = join(scratch, "r26-intra-dir-sym");
    mkdirSync(join(r26IntraDirSymRepo, ".claude/skills/dsaf"), { recursive: true });
    writeFileSync(join(r26IntraDirSymRepo, ".claude/skills/dsaf/SKILL.md"), "---\nname: dsaf\ndescription: v0.0.1\n---\nold\n");
    mkdirSync(join(r26IntraDirSymRepo, "real-gr-dir"), { recursive: true });
    writeFileSync(join(r26IntraDirSymRepo, "real-gr-dir/check-design-discipline.mjs"), "// DSAF Guardrail v0.0.1\n");
    symlinkSync(join(r26IntraDirSymRepo, "real-gr-dir"), join(r26IntraDirSymRepo, ".dsaf-guardrails"));
    assert.equal(spawnSync(process.execPath, [updateSelfPath, r26IntraDirSymRepo, "--scope", "project", "--dry-run", "--offline"], { encoding: "utf8", env: selfTestEnv }).status, 2);
    assert.equal(spawnSync(process.execPath, [updateSelfPath, r26IntraDirSymRepo, "--scope", "project", "--offline"], { encoding: "utf8", env: selfTestEnv }).status, 2);
    assert.match(readFileSync(join(r26IntraDirSymRepo, ".claude/skills/dsaf/SKILL.md"), "utf8"), /v0\.0\.1/);

    // R30 (A1-M1): intra-repo live leaf symlink at .mcp.json must still inspect via --check, but fail upfront on --dry-run and apply without mutating target or skills/personas
    const r30McpSymRepo = join(scratch, "r30-mcp-sym-repo");
    mkdirSync(join(r30McpSymRepo, ".claude/skills/dsaf"), { recursive: true });
    writeFileSync(join(r30McpSymRepo, ".claude/skills/dsaf/SKILL.md"), "---\nname: dsaf\ndescription: v0.0.1\n---\nold\n");
    mkdirSync(join(r30McpSymRepo, ".dsaf"), { recursive: true });
    writeFileSync(join(r30McpSymRepo, ".dsaf/personas.json"), JSON.stringify({ version: "0.0.1", personas: [{ id: "p1", name: "Old" }] }));
    const r30SharedMcp = join(r30McpSymRepo, "shared-mcp.json");
    const r30OrigMcp = JSON.stringify({ mcpServers: { dsaf: { command: "npx", args: ["-y", "@cyberskill/dsaf@0.9.1", "mcp"] } } }, null, 2) + "\n";
    writeFileSync(r30SharedMcp, r30OrigMcp);
    symlinkSync(r30SharedMcp, join(r30McpSymRepo, ".mcp.json"));
    const r30Check = await inspectProjectUpdates(r30McpSymRepo, { offline: true, scope: "project", home: fakeHome, cachePath: selfTestCache });
    assert.ok(r30Check.mcpConfigs.some((m) => m.status === "outdated"), "R30 A1-M1: --check should report outdated symlinked MCP config");
    assert.equal(spawnSync(process.execPath, [updateSelfPath, r30McpSymRepo, "--scope", "project", "--dry-run", "--offline"], { encoding: "utf8", env: selfTestEnv }).status, 2);
    assert.equal(spawnSync(process.execPath, [updateSelfPath, r30McpSymRepo, "--scope", "project", "--offline"], { encoding: "utf8", env: selfTestEnv }).status, 2);
    assert.equal(readFileSync(r30SharedMcp, "utf8"), r30OrigMcp);
    assert.match(readFileSync(join(r30McpSymRepo, ".claude/skills/dsaf/SKILL.md"), "utf8"), /v0\.0\.1/);
    assert.equal(JSON.parse(readFileSync(join(r30McpSymRepo, ".dsaf/personas.json"), "utf8")).version, "0.0.1");

    // R31 (A1-L3): fractional/invalid positive personas.json maxCap must behave identically in --check and --dry-run/apply
    const r31FracRepo = join(scratch, "r31-frac-cap");
    mkdirSync(join(r31FracRepo, ".dsaf"), { recursive: true });
    writeFileSync(
      join(r31FracRepo, ".dsaf/personas.json"),
      JSON.stringify({ version: "0.9.2", maxCap: 4.5, personas: [{ id: "p1", name: "Keep" }] }, null, 2)
    );
    const r31CheckRes = await inspectProjectUpdates(r31FracRepo, { offline: true, scope: "project", home: fakeHome, cachePath: selfTestCache });
    assert.equal(r31CheckRes.personas.maxCap, null, "R31 A1-L3: inspectPersonas must ignore fractional maxCap");
    const r31DryRun = await runUpdate(r31FracRepo, { offline: true, scope: "project", dryRun: true, home: fakeHome, cachePath: selfTestCache });
    assert.equal(r31DryRun.mode, "dry-run");
    assert.ok(r31DryRun.updated.some((u) => u.includes(".dsaf/personas.json")));
    const r31ApplyRun = await runUpdate(r31FracRepo, { offline: true, scope: "project", dryRun: false, home: fakeHome, cachePath: selfTestCache });
    assert.equal(r31ApplyRun.mode, "applied");
    assert.equal(r31ApplyRun.outdatedCount, 0);
    assert.equal(JSON.parse(readFileSync(join(r31FracRepo, ".dsaf/personas.json"), "utf8")).version, UPDATE_VERSION);

    const r31IntRepo = join(scratch, "r31-int-cap");
    mkdirSync(join(r31IntRepo, ".dsaf"), { recursive: true });
    writeFileSync(
      join(r31IntRepo, ".dsaf/personas.json"),
      JSON.stringify({ version: "0.9.2", maxCap: 5, personas: [{ id: "p1", name: "Keep" }] }, null, 2)
    );
    const r31IntCheck = await inspectProjectUpdates(r31IntRepo, { offline: true, scope: "project", home: fakeHome, cachePath: selfTestCache });
    assert.equal(r31IntCheck.personas.maxCap, 5, "R31 A1-L3: valid integer maxCap must still be preserved");

    // Round 32 regressions (A1-M1 custom symlink escape, A1-L2 invalid surfaceMode/mode, A1-L3 YAML comment pin ignore)
    const r32SymCustomRepo = join(scratch, "r32-sym-custom");
    const r32SecretCustom = join(scratch, "r32-secret-custom.json");
    mkdirSync(join(r32SymCustomRepo, ".dsaf"), { recursive: true });
    writeFileSync(r32SymCustomRepo + "/.dsaf/personas.json", JSON.stringify({ version: "0.9.0", personas: [{ id: "p1", name: "Old" }] }));
    writeFileSync(r32SecretCustom, JSON.stringify({ personas: [{ name: "Secret External Persona", axis: "Ext" }] }));
    symlinkSync(r32SecretCustom, join(r32SymCustomRepo, ".dsaf/personas.custom.json"));
    await assert.rejects(
      () => runUpdate(r32SymCustomRepo, { offline: true, scope: "project", home: fakeHome, cachePath: selfTestCache }),
      /symlink|escapes/i,
      "R32 A1-M1: update must refuse symlinked/escaping .dsaf/personas.custom.json"
    );
    assert.doesNotMatch(readFileSync(join(r32SymCustomRepo, ".dsaf/personas.json"), "utf8"), /Secret External Persona/);

    const r32BadModesRepo = join(scratch, "r32-bad-modes");
    mkdirSync(join(r32BadModesRepo, ".dsaf"), { recursive: true });
    writeFileSync(
      join(r32BadModesRepo, ".dsaf/personas.json"),
      JSON.stringify({ version: "0.9.0", surfaceMode: "   ", recommendedMode: "INVALID", personas: [] })
    );
    const r32BadModesCheck = await inspectProjectUpdates(r32BadModesRepo, { offline: true, scope: "project", home: fakeHome, cachePath: selfTestCache });
    assert.equal(r32BadModesCheck.personas.surfaceMode, null);
    assert.equal(r32BadModesCheck.personas.mode, null);
    await runUpdate(r32BadModesRepo, { offline: true, scope: "project", dryRun: false, home: fakeHome, cachePath: selfTestCache });
    const r32RegenPersonas = JSON.parse(readFileSync(join(r32BadModesRepo, ".dsaf/personas.json"), "utf8"));
    assert.ok(["persuade", "operate", "read", "experience"].includes(r32RegenPersonas.surfaceMode));
    assert.ok(["S", "C", "P"].includes(r32RegenPersonas.recommendedMode));

    const r32WfRepo = join(scratch, "r32-wf-comment");
    mkdirSync(join(r32WfRepo, ".github/workflows"), { recursive: true });
    const r32WfPath = join(r32WfRepo, ".github/workflows/ci.yml");
    const r32WfOrig = [
      "name: CI",
      "jobs:",
      "  audit:",
      "    steps:",
      "      - uses: cyberskill-official/dsaf@v2026",
      "      - run: npx @cyberskill/dsaf@" + UPDATE_VERSION + " check . # keep comment cyberskill-official/dsaf@0.9.0",
      "      # comment cyberskill-official/dsaf@0.9.0 and @cyberskill/dsaf@0.9.0",
    ].join("\n") + "\n";
    writeFileSync(r32WfPath, r32WfOrig);
    const r32WfCheck = await inspectProjectUpdates(r32WfRepo, { offline: true, home: fakeHome, cachePath: selfTestCache });
    assert.equal(r32WfCheck.outdatedCount, 0, "R32 A1-L3: commented-out workflow pins must not mark workflow outdated");
    assert.equal(
      spawnSync(process.execPath, [updateSelfPath, r32WfRepo, "--check", "--offline", "--fail-if-outdated"], { encoding: "utf8", env: selfTestEnv }).status,
      0
    );
    await runUpdate(r32WfRepo, { offline: true, dryRun: false, home: fakeHome, cachePath: selfTestCache });
    assert.equal(readFileSync(r32WfPath, "utf8"), r32WfOrig, "R32 A1-L3: update must not rewrite commented workflow refs");

    // Round 33 (A1-M3): reject escaping symlinks during inspect/check & even when external files look up_to_date
    const r33ExtDir = join(scratch, "r33-ext");
    mkdirSync(r33ExtDir, { recursive: true });
    writeFileSync(join(r33ExtDir, "personas.json"), JSON.stringify({ version: UPDATE_VERSION, depth: "auto", personas: [] }));
    writeFileSync(join(r33ExtDir, "ci.yml"), `steps:\n  - uses: cyberskill-official/dsaf@v${UPDATE_VERSION}\n`);
    writeFileSync(join(r33ExtDir, "mcp.json"), JSON.stringify({ mcpServers: { dsaf: { args: ["-y", "@cyberskill/dsaf@latest"] } } }));
    writeFileSync(join(r33ExtDir, "SKILL.md"), `---\nname: dsaf\ndescription: "DSAF v${UPDATE_VERSION}"\n---\n`);
    writeFileSync(join(r33ExtDir, "checker.mjs"), `// DSAF v${UPDATE_VERSION}\n`);

    const makeR33SymRepo = (name, setupFn) => {
      const d = join(scratch, name);
      mkdirSync(d, { recursive: true });
      setupFn(d);
      return d;
    };
    const r33Cases = [
      makeR33SymRepo("r33-p", (d) => {
        mkdirSync(join(d, ".dsaf"), { recursive: true });
        symlinkSync(join(r33ExtDir, "personas.json"), join(d, ".dsaf/personas.json"));
      }),
      makeR33SymRepo("r33-w", (d) => {
        mkdirSync(join(d, ".github/workflows"), { recursive: true });
        symlinkSync(join(r33ExtDir, "ci.yml"), join(d, ".github/workflows/ci.yml"));
      }),
      makeR33SymRepo("r33-m", (d) => {
        symlinkSync(join(r33ExtDir, "mcp.json"), join(d, ".mcp.json"));
      }),
      makeR33SymRepo("r33-s", (d) => {
        mkdirSync(join(d, ".claude/skills/dsaf"), { recursive: true });
        symlinkSync(join(r33ExtDir, "SKILL.md"), join(d, ".claude/skills/dsaf/SKILL.md"));
      }),
      makeR33SymRepo("r33-g", (d) => {
        mkdirSync(join(d, ".dsaf-guardrails"), { recursive: true });
        symlinkSync(join(r33ExtDir, "checker.mjs"), join(d, ".dsaf-guardrails/check-design-discipline.mjs"));
      }),
    ];
    for (const r33Dir of r33Cases) {
      await assert.rejects(
        () => inspectProjectUpdates(r33Dir, { offline: true, scope: "project", home: fakeHome, cachePath: selfTestCache }),
        /symlink|escapes/i,
        `R33 A1-M3: inspectProjectUpdates must reject symlink in ${r33Dir}`
      );
      await assert.rejects(
        () => runUpdate(r33Dir, { offline: true, scope: "project", home: fakeHome, cachePath: selfTestCache }),
        /symlink|escapes/i,
        `R33 A1-M3: runUpdate must reject symlink in ${r33Dir}`
      );
    }

    // Round 43 (R42-A1-M2): outdated symlinked user-scope skill must fail in pre-flight BEFORE mutating outdated project skill
    const r43Proj = makeR33SymRepo("r43-user-skill-sym", (d) => {
      mkdirSync(join(d, ".claude/skills/dsaf"), { recursive: true });
      writeFileSync(join(d, ".claude/skills/dsaf/SKILL.md"), "---\nname: dsaf\nversion: 0.1.0\n---\n");
    });
    const r43Home = join(scratch, "r43-home");
    const r43ExtSkill = join(scratch, "r43-ext-skill");
    mkdirSync(join(r43Home, ".cursor/skills"), { recursive: true });
    mkdirSync(r43ExtSkill, { recursive: true });
    writeFileSync(join(r43ExtSkill, "SKILL.md"), "---\nname: dsaf\nversion: 0.1.0\n---\n");
    symlinkSync(r43ExtSkill, join(r43Home, ".cursor/skills/dsaf"));
    await assert.rejects(
      () => runUpdate(r43Proj, { offline: true, allAgents: true, home: r43Home, cachePath: selfTestCache }),
      /symlink/i,
      "R43 A1-M2: symlinked user-scope outdated skill must fail upfront"
    );
    assert.match(
      readFileSync(join(r43Proj, ".claude/skills/dsaf/SKILL.md"), "utf8"),
      /version:\s*0\.1\.0/,
      "R43 A1-M2: project-scope skill must stay untouched when user-scope preflight fails"
    );

    // Round 55 (#15): unquoted YAML plain-scalar apostrophes must not swallow inline # comments
    const r55WfRepo = join(scratch, "r55-wf");
    mkdirSync(join(r55WfRepo, ".github/workflows"), { recursive: true });
    const r55WfPath = join(r55WfRepo, ".github/workflows/ci.yml");
    const r55WfOrig = [
      "jobs:",
      "  ui:",
      "    steps:",
      "      - name: Check user's UI # previously cyberskill-official/dsaf@v0.9.1",
      "        uses: cyberskill-official/dsaf@v2026 # keep floating",
      "      - name: 'literal # not a comment' # previously cyberskill-official/dsaf@v0.9.0",
      "",
    ].join("\n");
    writeFileSync(r55WfPath, r55WfOrig);
    const r55Check = await inspectProjectUpdates(r55WfRepo, { offline: true, home: fakeHome, cachePath: selfTestCache });
    assert.equal(r55Check.outdatedCount, 0, "R55 #15: apostrophe in unquoted scalar must not expose comment pin as outdated");
    await runUpdate(r55WfRepo, { offline: true, dryRun: false, home: fakeHome, cachePath: selfTestCache });
    assert.equal(readFileSync(r55WfPath, "utf8"), r55WfOrig, "R55 #15: comments after apostrophe or after quoted scalar must remain untouched");

    // Round 57 (A1-M4 empty HOME must reject explicit --scope user and skip user targets in project/all-agents mode):
    assert.throws(
      () => inspectLocalUpdateState(r55WfRepo, { scope: "user", home: "" }),
      /HOME is empty/,
      "R57 A1-M4: explicit user scope with empty home must throw"
    );
    const r57NoHomeProj = await runUpdate(r55WfRepo, { offline: true, allAgents: true, check: true, home: "", cachePath: selfTestCache });
    assert.equal(r57NoHomeProj.skills.length, 0, "R57 A1-M4: empty home with allAgents must skip user-scope without scanning cwd as HOME");

    // Round 64 (#1): opts.home isolates update cache when cachePath is omitted & self-test stays isolated from host HOME
    const r64DirtyHome = join(scratch, "r64-dirty-home");
    mkdirSync(join(r64DirtyHome, ".dsaf"), { recursive: true });
    writeFileSync(
      join(r64DirtyHome, ".dsaf/update-check.json"),
      JSON.stringify({ checkedAt: new Date().toISOString(), latestVersion: "9999.9.9" })
    );
    const savedUpdateCache = process.env.DSAF_UPDATE_CACHE;
    const savedUpdateCacheDir = process.env.DSAF_UPDATE_CACHE_DIR;
    delete process.env.DSAF_UPDATE_CACHE;
    delete process.env.DSAF_UPDATE_CACHE_DIR;
    try {
      const r64DirtyCheck = await inspectProjectUpdates(r32WfRepo, { offline: true, home: r64DirtyHome });
      assert.equal(r64DirtyCheck.cli.outdated, true, "R64 #1: opts.home must resolve isolated HOME cache when cachePath is omitted");
      const r64CleanCheck = await inspectProjectUpdates(r32WfRepo, { offline: true, home: fakeHome });
      assert.equal(r64CleanCheck.cli.outdated, false, "R64 #1: clean opts.home without cache file must not report host outdated cache");
    } finally {
      if (savedUpdateCache !== undefined) process.env.DSAF_UPDATE_CACHE = savedUpdateCache;
      if (savedUpdateCacheDir !== undefined) process.env.DSAF_UPDATE_CACHE_DIR = savedUpdateCacheDir;
    }
    const r64CliEnv = { ...selfTestEnv, HOME: r64DirtyHome, USERPROFILE: r64DirtyHome };
    delete r64CliEnv.DSAF_UPDATE_CACHE;
    const r64CliOutdated = spawnSync(process.execPath, [updateSelfPath, r32WfRepo, "--check", "--offline", "--fail-if-outdated"], {
      encoding: "utf8",
      env: r64CliEnv,
    });
    assert.equal(r64CliOutdated.status, 1, "R64 #1: CLI --fail-if-outdated must read HOME/.dsaf/update-check.json");

    // Round 65 (#2): explicit opts.home === "" or null must disable host HOME cache reads and writes
    const savedEnvCache = process.env.DSAF_UPDATE_CACHE;
    const savedEnvCacheDir = process.env.DSAF_UPDATE_CACHE_DIR;
    const savedEnvHome = process.env.HOME;
    const savedEnvUserProfile = process.env.USERPROFILE;
    delete process.env.DSAF_UPDATE_CACHE;
    delete process.env.DSAF_UPDATE_CACHE_DIR;
    process.env.HOME = r64DirtyHome;
    process.env.USERPROFILE = r64DirtyHome;
    try {
      const r65HomeEmpty = await inspectProjectUpdates(r32WfRepo, { offline: true, home: "" });
      assert.equal(r65HomeEmpty.cli.outdated, false, "R65 #2: opts.home='' must not fall back to host HOME cache");
      assert.equal(r65HomeEmpty.cli.fromCache, false);
      const r65HomeNull = await inspectProjectUpdates(r32WfRepo, { offline: true, home: null });
      assert.equal(r65HomeNull.cli.outdated, false, "R65 #2: opts.home=null must not fall back to host HOME cache");
      assert.equal(r65HomeNull.cli.fromCache, false);
      const dirtyBeforeRun = readFileSync(join(r64DirtyHome, ".dsaf/update-check.json"), "utf8");
      await runUpdate(r32WfRepo, { offline: false, check: true, home: "", fetchImpl: mockFetch });
      assert.equal(
        readFileSync(join(r64DirtyHome, ".dsaf/update-check.json"), "utf8"),
        dirtyBeforeRun,
        "R65 #2: opts.home='' must never overwrite host HOME cache"
      );
    } finally {
      if (savedEnvHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedEnvHome;
      if (savedEnvUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = savedEnvUserProfile;
      if (savedEnvCache === undefined) delete process.env.DSAF_UPDATE_CACHE;
      else process.env.DSAF_UPDATE_CACHE = savedEnvCache;
      if (savedEnvCacheDir === undefined) delete process.env.DSAF_UPDATE_CACHE_DIR;
      else process.env.DSAF_UPDATE_CACHE_DIR = savedEnvCacheDir;
    }

    // R159 A1-1: YAML quotes after '=' / '(' and block scalars (run: |) with quoted '#' must not truncate active DSAF pins
    const r159WfRepo = join(scratch, "r159-wf-quotes");
    mkdirSync(join(r159WfRepo, ".github/workflows"), { recursive: true });
    const r159WfPath = join(r159WfRepo, ".github/workflows/ci.yml");
    writeFileSync(
      r159WfPath,
      [
        "jobs:",
        "  ui:",
        "    steps:",
        '      - run: TITLE="Step #1" && npx @cyberskill/dsaf@0.9.1 check . # comment @cyberskill/dsaf@0.9.0',
        "      - run: cmd --flag='a # b' && npx @cyberskill/dsaf@0.9.1 check .",
        '      - run: $(echo "sub #1") && npx @cyberskill/dsaf@0.9.1 audit .',
        "      - run: |",
        '          TITLE="Step #1" && npx @cyberskill/dsaf@0.9.1 check . # trailing @cyberskill/dsaf@0.9.0',
        "          # commented out @cyberskill/dsaf@0.9.1",
        "          echo 'x # y' && npx @cyberskill/dsaf@0.9.1 audit .",
        "      - uses: cyberskill-official/dsaf@v0.9.1 # old comment cyberskill-official/dsaf@0.9.0",
        "",
      ].join("\n")
    );
    const r159Check = await inspectProjectUpdates(r159WfRepo, { offline: true, home: fakeHome, cachePath: selfTestCache });
    assert.equal(r159Check.outdatedCount, 1, "R159 A1-1: quoted '#' and block scalars must still report outdated workflow");
    assert.equal(r159Check.workflows[0].pinnedOlder.length, 6, `R159 A1-1 expected 6 outdated pins, got: ${JSON.stringify(r159Check.workflows[0])}`);
    const r159Apply = await runUpdate(r159WfRepo, { offline: true, dryRun: false, home: fakeHome, cachePath: selfTestCache });
    assert.equal(r159Apply.outdatedCount, 0, "R159 A1-1: update must leave zero outdated workflow pins");
    const r159After = readFileSync(r159WfPath, "utf8");
    assert.match(r159After, new RegExp(`TITLE="Step #1" && npx @cyberskill/dsaf@${UPDATE_VERSION.replaceAll(".", "\\.")} check \\. # comment @cyberskill/dsaf@0\\.9\\.0`));
    assert.match(r159After, new RegExp(`--flag='a # b' && npx @cyberskill/dsaf@${UPDATE_VERSION.replaceAll(".", "\\.")} check \\.`));
    assert.match(r159After, new RegExp(`\\$\\(echo "sub #1"\\) && npx @cyberskill/dsaf@${UPDATE_VERSION.replaceAll(".", "\\.")} audit \\.`));
    assert.match(r159After, /# commented out @cyberskill\/dsaf@0\.9\.1/);
    assert.match(r159After, new RegExp(`echo 'x # y' && npx @cyberskill/dsaf@${UPDATE_VERSION.replaceAll(".", "\\.")} audit \\.`));
    assert.match(r159After, new RegExp(`uses: cyberskill-official/dsaf@v${UPDATE_VERSION.replaceAll(".", "\\.")} # old comment cyberskill-official/dsaf@0\\.9\\.0`));

    const r160WfRepo = join(scratch, "r160-wf-apostrophe");
    mkdirSync(join(r160WfRepo, ".github/workflows"), { recursive: true });
    const r160WfPath = join(r160WfRepo, ".github/workflows/ci.yml");
    writeFileSync(
      r160WfPath,
      [
        "jobs:",
        "  gate:",
        "    steps:",
        "      - run: |",
        "          echo It's ready!",
        "          # commented out @cyberskill/dsaf@0.9.1 check .",
        "          cat <<'EOF' > /dev/null",
        "          don't trip # inside block",
        "          EOF",
        "          npx @cyberskill/dsaf@0.9.0 check . # comment @cyberskill/dsaf@0.9.0",
        "",
      ].join("\n")
    );
    const r160Check = await inspectProjectUpdates(r160WfRepo, { offline: true, home: fakeHome, cachePath: selfTestCache });
    assert.equal(r160Check.workflows[0].pinnedOlder.length, 1, `R160 apostrophe/heredoc must leave 1 live pin, got: ${JSON.stringify(r160Check.workflows[0])}`);
    const r160Apply = await runUpdate(r160WfRepo, { offline: true, dryRun: false, home: fakeHome, cachePath: selfTestCache });
    assert.equal(r160Apply.outdatedCount, 0);
    const r160After = readFileSync(r160WfPath, "utf8");
    assert.match(r160After, /# commented out @cyberskill\/dsaf@0\.9\.1 check \./);
    assert.match(r160After, new RegExp(`npx @cyberskill/dsaf@${UPDATE_VERSION.replaceAll(".", "\\.")} check \\. # comment @cyberskill/dsaf@0\\.9\\.0`));

    // Security: repo-controlled versions, MCP package specs, workflow file names and JSON parse errors are printed escaped.
    {
      const esc = String.fromCharCode(27);
      const ctlRepo = join(scratch, "ctl-repo");
      mkdirSync(join(ctlRepo, ".dsaf"), { recursive: true });
      mkdirSync(join(ctlRepo, ".git"), { recursive: true });
      mkdirSync(join(ctlRepo, ".github/workflows"), { recursive: true });
      writeFileSync(join(ctlRepo, ".dsaf/personas.json"), JSON.stringify({ version: `1.0.0${esc}[1A${esc}[2KHIDDEN`, personas: [] }), "utf8");
      writeFileSync(join(ctlRepo, ".mcp.json"), JSON.stringify({ mcpServers: { dsaf: { command: "npx", args: [`@cyberskill/dsaf${esc}[2KSPEC`] } } }), "utf8");
      let ctlWfMade = true;
      try {
        writeFileSync(join(ctlRepo, ".github/workflows", `x${esc}[2KWF.yml`), "jobs:\n  a:\n    steps:\n      - run: npx @cyberskill/dsaf@1.0.0 audit\n", "utf8");
      } catch {
        ctlWfMade = false; // file system refuses control characters in names (Windows)
      }
      const ctlRun = spawnSync(process.execPath, [updateSelfPath, ctlRepo, "--scope", "project", "--check", "--offline"], { encoding: "utf8", env: selfTestEnv });
      assert.equal(ctlRun.status, 0, ctlRun.stderr);
      assert.match(ctlRun.stdout, /HIDDEN/);
      assert.match(ctlRun.stdout, /SPEC/);
      if (ctlWfMade) assert.match(ctlRun.stdout, /WF\.yml/);
      assert.doesNotMatch(ctlRun.stdout, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/, "update text output must escape control characters");
      writeFileSync(join(ctlRepo, ".dsaf/personas.json"), `x\n::error::T${esc}`, "utf8");
      const ctlFatal = spawnSync(process.execPath, [updateSelfPath, ctlRepo, "--scope", "project", "--check", "--offline"], { encoding: "utf8", env: selfTestEnv });
      assert.equal(ctlFatal.status, 2);
      assert.match(ctlFatal.stderr, /is invalid JSON/);
      assert.doesNotMatch(ctlFatal.stderr.trimEnd(), /[\u0000-\u001f\u007f-\u009f]/, "update fatal printer must print one line without control characters");
    }

    // Security R6-SEC-M1: splitYamlDocumentLines must run in strict linear time without quadratic ReDoS on `- ` prefixes.
    {
      const redosLine = "- ".repeat(30000) + "x\n";
      const t0 = performance.now();
      stripYamlComments(redosLine);
      const elapsedMs = performance.now() - t0;
      assert.ok(elapsedMs < 2500, `R6-SEC-M1: stripYamlComments ReDoS guard took ${elapsedMs.toFixed(1)}ms on 30k dash prefixes`);

      const redosBlock = "- ".repeat(30000) + "|\n  value\n";
      const t1 = performance.now();
      stripYamlComments(redosBlock);
      const elapsedBlockMs = performance.now() - t1;
      assert.ok(elapsedBlockMs < 2500, `R6-SEC-M1: stripYamlComments block scalar ReDoS guard took ${elapsedBlockMs.toFixed(1)}ms`);

      const hdrSample = [
        "- run: |2",
        "    # inside block",
        "- - >-",
        "    # inside seq block",
        '- "a:b": |-',
        "    # inside quoted key block",
        "- : |",
        "  uses: cyberskill-official/dsaf@v0.9.1",
        "- - : |",
        "    uses: cyberskill-official/dsaf@v0.9.1",
        "a:b: |",
        "  # inside unquoted colon-in-key block",
        "https://x.y: |",
        "  # inside url key block",
        "a:|",
        "  # not a YAML block scalar header",
        "",
      ].join("\n");
      const parsed = splitYamlDocumentLines(hdrSample);
      assert.equal(parsed[1].inBlockScalar, true, "explicit indent block scalar stays active");
      assert.equal(parsed[3].inBlockScalar, true, "nested sequence block scalar stays active");
      assert.equal(parsed[5].inBlockScalar, true, "quoted mapping block scalar stays active");
      assert.equal(parsed[7].inBlockScalar, false, "R7-ENG-M4: - : | sets parent indent at ':', sibling key exits");
      assert.equal(parsed[9].inBlockScalar, false, "R7-ENG-M4: - - : | sets parent indent at ':', sibling key exits");
      assert.equal(parsed[11].inBlockScalar, true, "R7-ENG-M4: unquoted colon-in-key stays active");
      assert.equal(parsed[13].inBlockScalar, true, "R7-ENG-M4: URL unquoted key stays active");
      assert.equal(parsed[15].inBlockScalar, false, "R7-ENG-M4: a:| without whitespace is plain scalar");

      // Security R7-SEC-M2: inspectProjectUpdates on `.dsaf-guardrails/` with repeated `DSAF ` lines has zero ReDoS
      const grDosRepo = join(scratch, "gr-redos-repo");
      mkdirSync(join(grDosRepo, ".dsaf-guardrails"), { recursive: true });
      writeFileSync(join(grDosRepo, ".dsaf-guardrails/check-design-discipline.mjs"), `// DSAF v${UPDATE_VERSION}\n`);
      writeFileSync(join(grDosRepo, ".dsaf-guardrails/AGENTS-dsaf-rules.md"), `${"DSAF ".repeat(40000)}\n`);
      writeFileSync(join(grDosRepo, ".dsaf-guardrails/dsaf-regression-gate.yml"), `name: gate\n# DSAF v${UPDATE_VERSION}\n`);
      const tGr0 = performance.now();
      await inspectProjectUpdates(grDosRepo, { offline: true, home: fakeHome, cachePath: selfTestCache });
      assert.ok(performance.now() - tGr0 < 2500, "R7-SEC-M2: inspectGuardrails must run in linear time");

      // R18-SEC-L2: oversized >2MB files are refused or safely skipped by bounded reads
      const hugeRepo = join(scratch, "r18-huge-read");
      mkdirSync(join(hugeRepo, ".github/workflows"), { recursive: true });
      mkdirSync(join(hugeRepo, ".claude/skills/dsaf"), { recursive: true });
      writeFileSync(join(hugeRepo, ".github/workflows/huge.yml"), "#" + "x".repeat(2_050_000));
      await assert.rejects(
        () => inspectProjectUpdates(hugeRepo, { offline: true, home: fakeHome, cachePath: selfTestCache }),
        /Refusing to read oversized file/i,
        "R18-SEC-L2: >2MB workflow YAML must be rejected without full read"
      );
      rmSync(join(hugeRepo, ".github/workflows/huge.yml"));
      writeFileSync(join(hugeRepo, ".mcp.json"), '{"pad":"' + "x".repeat(2_050_000) + '"}');
      await assert.rejects(
        () => inspectProjectUpdates(hugeRepo, { offline: true, home: fakeHome, cachePath: selfTestCache }),
        /Refusing to read oversized file/i,
        "R18-SEC-L2: >2MB .mcp.json must be rejected without full read"
      );
      rmSync(join(hugeRepo, ".mcp.json"));
      writeFileSync(join(hugeRepo, ".claude/settings.json"), '{"pad":"' + "x".repeat(2_050_000) + '"}');
      const hugeHookRes = await inspectProjectUpdates(hugeRepo, { offline: true, home: fakeHome, cachePath: selfTestCache });
      assert.equal(hugeHookRes.outdatedCount, 0, "R18-SEC-L2: >2MB hook file is safely skipped without OOM");

      // R19-SEC-M4: classifyPathMcpEntry rejects oversized (>2 MB) and symlinked package.json
      const r19McpProj = join(scratch, "r19-mcp-proj");
      const r19InstHuge = join(scratch, "r19-inst-huge");
      const r19InstSym = join(scratch, "r19-inst-sym");
      mkdirSync(r19McpProj, { recursive: true });
      mkdirSync(join(r19InstHuge, "bin"), { recursive: true });
      mkdirSync(join(r19InstSym, "bin"), { recursive: true });
      const fakeBinHuge = join(r19InstHuge, "bin/dsaf.mjs");
      const fakeBinSym = join(r19InstSym, "bin/dsaf.mjs");
      writeFileSync(fakeBinHuge, "#!/usr/bin/env node\n");
      writeFileSync(fakeBinSym, "#!/usr/bin/env node\n");
      writeFileSync(
        join(r19InstHuge, "package.json"),
        JSON.stringify({ name: "@cyberskill/dsaf", version: UPDATE_VERSION, pad: "x".repeat(2_050_000) })
      );
      const validPkgTarget = join(scratch, "r19-real-pkg.json");
      writeFileSync(validPkgTarget, JSON.stringify({ name: "@cyberskill/dsaf", version: UPDATE_VERSION }));
      let pkgSymCreated = false;
      try {
        symlinkSync(validPkgTarget, join(r19InstSym, "package.json"));
        pkgSymCreated = true;
      } catch {}
      writeFileSync(
        join(r19McpProj, ".mcp.json"),
        JSON.stringify({ mcpServers: { dsaf: { command: "node", args: [fakeBinHuge, "mcp"] } } })
      );
      const mcpHugeItems = collectMcpTargets({ absTarget: r19McpProj, scope: "project", allAgents: false, home: fakeHome });
      assert.equal(mcpHugeItems.find((i) => i.binPath === fakeBinHuge)?.status, "broken", "R19-SEC-M4: >2MB package.json must be rejected as broken");
      if (pkgSymCreated) {
        writeFileSync(
          join(r19McpProj, ".mcp.json"),
          JSON.stringify({ mcpServers: { dsaf: { command: "node", args: [fakeBinSym, "mcp"] } } })
        );
        const mcpSymItems = collectMcpTargets({ absTarget: r19McpProj, scope: "project", allAgents: false, home: fakeHome });
        assert.equal(mcpSymItems.find((i) => i.binPath === fakeBinSym)?.status, "broken", "R19-SEC-M4: symlinked package.json must be rejected as broken");
      }
    }

    console.log("DSAF_UPDATE_SELF_TEST_PASSED (CLI check + skills + personas preserve + guardrails + workflows + MCP)");
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function canonPath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

const isEntry = Boolean(process.argv[1]) && canonPath(process.argv[1]) === canonPath(fileURLToPath(import.meta.url));
if (isEntry) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        check: { type: "boolean", default: false },
        "fail-if-outdated": { type: "boolean", default: false },
        "all-agents": { type: "boolean", default: false },
        scope: { type: "string" },
        "dry-run": { type: "boolean", default: false },
        offline: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        "self-test": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });

    if (values.help) {
      console.log(
        "Usage: dsaf update [target] [--check] [--fail-if-outdated] [--all-agents] [--scope project|user] [--dry-run] [--offline] [--json] [--self-test] [--help]"
      );
      process.exit(0);
    }
    if (values["self-test"]) {
      process.exit(await runSelfTest());
    }
    let cliScope = null;
    if (values.scope !== undefined) {
      const normScope = values.scope.trim().toLowerCase();
      if (normScope !== "project" && normScope !== "user") {
        console.error(`Unsupported --scope '${values.scope}'. Expected 'project' or 'user'.`);
        process.exit(2);
      }
      cliScope = normScope;
    }
    if (positionals.length > 1) {
      console.error(`ERROR: Unexpected extra positional argument '${positionals[1]}'. Pass a single [target].`);
      process.exit(2);
    }
    if (positionals.length > 0 && positionals[0].trim().length === 0) {
      console.error("ERROR: Target directory must be a non-empty path.");
      process.exit(2);
    }

    const res = await runUpdate(positionals.length > 0 ? positionals[0] : ".", {
      check: Boolean(values.check),
      allAgents: Boolean(values["all-agents"]),
      scope: cliScope,
      dryRun: Boolean(values["dry-run"]),
      offline: Boolean(values.offline),
    });

    if (values.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    } else {
      process.stdout.write(renderUpdateText(res));
    }

    if (values["fail-if-outdated"] && res.outdatedCount > 0) {
      exitAfterStdoutFlush(1);
    } else {
      exitAfterStdoutFlush(0);
    }
  } catch (err) {
    console.error("ERROR:", safeErr(err));
    process.exit(errorExitCode(err));
  }
}
