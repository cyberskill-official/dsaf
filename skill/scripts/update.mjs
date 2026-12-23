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

import { execFile } from "node:child_process";
import { existsSync, lstatSync, readdirSync, realpathSync, readFileSync, statSync } from "node:fs";
import { devNull } from "node:os";
import { basename, dirname, isAbsolute, join, parse as parsePath, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { generateGuardrails } from "./generate-guardrails.mjs";
import { generatePersonas } from "./generate-personas.mjs";
import { installSkills, resolveTargets } from "./install-skill.mjs";
import { CodexTomlError, findStaleMcpConfigs, installMcpConfig, readMcpServerEntry, resolveMcpTargets, safeHomedir } from "./mcp-server.mjs";
import { assertPathWithinRoot, errorExitCode, exitAfterStdoutFlush, programPath, writeValidatedOutputFile } from "./ci-report.mjs";
import { jsonTextLike } from "./lib/config-files.mjs";
import { findDsafHookPinMatches } from "./dsaf-hook.mjs";
import { decodeSourceBytes, slashPath } from "./lib/fs-safe.mjs";
import { analyzeDirectory } from "./recon.mjs";
import { escCtl, safeErr } from "./term-safe.mjs";
import { checkLatestVersion, compareSemver, parseSemver } from "./update-check.mjs";
import { DSAF_VERSION } from "./version.mjs";

export const UPDATE_VERSION = DSAF_VERSION;

function relPath(base, target) {
  return slashPath(relative(base, target)) || ".";
}

function readBoundedUtf8(filePath, label = filePath, maxBytes = 2_000_000, { stripBom = true } = {}) {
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
  const rawBytes = readFileSync(filePath);
  const text = decodeSourceBytes(rawBytes);
  if (text === null) {
    throw new Error(`Refusing to read binary file containing NUL bytes: ${label}`);
  }
  return !stripBom && rawBytes.length >= 3 && rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf
    ? `\uFEFF${text}`
    : text;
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
    parsed = JSON.parse(readBoundedUtf8(absPath, label).replace(/^\uFEFF/, ""));
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Refusing to read ")) throw err;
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
  const inBlockScalar = Boolean(state && typeof state === "object" && state.inBlockScalar);
  let quote =
    typeof state === "string"
      ? state === "'" || state === '"'
        ? state
        : null
      : state && typeof state === "object" && (state.quote === "'" || state.quote === '"')
      ? state.quote
      : null;
  let flowDepth = state && typeof state === "object" && Number.isFinite(state.flowDepth) ? state.flowDepth : 0;
  const plainParentIndent = state && typeof state === "object" && state.plainParentIndent !== undefined ? state.plainParentIndent : null;
  const leadingIndent =
    state && typeof state === "object" && Number.isFinite(state.leadingIndent)
      ? state.leadingIndent
      : (/^ */.exec(line)?.[0] || "").length;
  let quoteIsYamlScalar = quote !== null && !inBlockScalar;
  let canStartYamlScalar = quote === null && !inBlockScalar && plainParentIndent === null;
  let inPlainOnLine = quote === null && !inBlockScalar && plainParentIndent !== null;
  let seenMappingColon = false;
  let sawSeqDash = false;
  let justClosedQuote = false;
  let lineNodeIndent = plainParentIndent !== null ? plainParentIndent : leadingIndent;
  let plainSegStart = leadingIndent;
  let scalarStart = leadingIndent;
  let firstShellHash = -1;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === "'") {
      if (ch === "'") {
        if (!inBlockScalar && line[i + 1] === "'") {
          i++;
          continue;
        }
        quote = null;
        quoteIsYamlScalar = false;
        firstShellHash = -1;
        justClosedQuote = true;
        continue;
      }
      if (!quoteIsYamlScalar && firstShellHash === -1 && ch === "#" && (i === 0 || (i === 1 && line[0] === "\uFEFF") || /[ \t]/.test(line[i - 1]))) {
        firstShellHash = i;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < line.length) {
        i++;
        continue;
      }
      if (ch === '"') {
        quote = null;
        quoteIsYamlScalar = false;
        firstShellHash = -1;
        justClosedQuote = true;
        continue;
      }
      if (!quoteIsYamlScalar && firstShellHash === -1 && ch === "#" && (i === 0 || (i === 1 && line[0] === "\uFEFF") || /[ \t]/.test(line[i - 1]))) {
        firstShellHash = i;
      }
      continue;
    }
    if (inBlockScalar && ch === "\\" && i + 1 < line.length) {
      i++;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r" || (i === 0 && ch === "\uFEFF")) {
      continue;
    }
    if (ch === "#" && (i === 0 || (i === 1 && line[0] === "\uFEFF") || /[ \t]/.test(line[i - 1]))) {
      return {
        code: line.slice(0, i),
        comment: line.slice(i),
        quote: null,
        flowDepth,
        inPlainOnLine,
        lineNodeIndent,
        seenMappingColon,
        canStartYamlScalar,
        sawSeqDash,
      };
    }
    if (!inBlockScalar) {
      if ((ch === "[" || ch === "{") && canStartYamlScalar) {
        flowDepth++;
        canStartYamlScalar = true;
        inPlainOnLine = false;
        justClosedQuote = false;
        seenMappingColon = false;
        continue;
      }
      if ((ch === "]" || ch === "}") && flowDepth > 0) {
        flowDepth--;
        canStartYamlScalar = false;
        inPlainOnLine = false;
        justClosedQuote = false;
        continue;
      }
      if (ch === "," && flowDepth > 0) {
        canStartYamlScalar = true;
        inPlainOnLine = false;
        justClosedQuote = false;
        seenMappingColon = false;
        continue;
      }
      if (
        ch === "-" &&
        canStartYamlScalar &&
        flowDepth === 0 &&
        (i + 1 >= line.length || line[i + 1] === " " || line[i + 1] === "\t" || line[i + 1] === "\r")
      ) {
        lineNodeIndent = i;
        sawSeqDash = true;
        canStartYamlScalar = true;
        inPlainOnLine = false;
        justClosedQuote = false;
        seenMappingColon = false;
        continue;
      }
      if (ch === ":" && !seenMappingColon) {
        const nextCh = line[i + 1];
        if (nextCh === undefined || nextCh === " " || nextCh === "\t" || nextCh === "\r" || justClosedQuote) {
          if (inPlainOnLine) lineNodeIndent = plainSegStart;
          else if (justClosedQuote) lineNodeIndent = scalarStart;
          seenMappingColon = true;
          canStartYamlScalar = true;
          inPlainOnLine = false;
          justClosedQuote = false;
          continue;
        }
      }
      if (canStartYamlScalar && (ch === "&" || ch === "!" || ch === "*")) {
        while (i + 1 < line.length && !/[\s,\[\]{}]/.test(line[i + 1])) i++;
        if (ch === "*") canStartYamlScalar = false;
        justClosedQuote = false;
        continue;
      }
      if (canStartYamlScalar && (ch === "'" || ch === '"')) {
        scalarStart = i;
        quote = ch;
        quoteIsYamlScalar = true;
        canStartYamlScalar = false;
        justClosedQuote = false;
        continue;
      }
    }
    const canOpenShellQuote =
      (ch === "'" || ch === '"') &&
      (i === 0 || (i === 1 && line[0] === "\uFEFF") || /[\s:\-[{,=(]/.test(line[i - 1]));
    if (canOpenShellQuote) {
      quote = ch;
      quoteIsYamlScalar = false;
      firstShellHash = -1;
      canStartYamlScalar = false;
      justClosedQuote = false;
      continue;
    }
    if (!inBlockScalar) {
      if (!inPlainOnLine) plainSegStart = i;
      canStartYamlScalar = false;
      inPlainOnLine = true;
      justClosedQuote = false;
    }
  }
  if (quote !== null && !quoteIsYamlScalar && firstShellHash !== -1) {
    return {
      code: line.slice(0, firstShellHash),
      comment: line.slice(firstShellHash),
      quote: null,
      flowDepth,
      inPlainOnLine,
      lineNodeIndent,
      seenMappingColon,
      canStartYamlScalar,
      sawSeqDash,
    };
  }
  return {
    code: line,
    comment: "",
    quote: quoteIsYamlScalar ? quote : null,
    flowDepth,
    inPlainOnLine,
    lineNodeIndent,
    seenMappingColon,
    canStartYamlScalar,
    sawSeqDash,
  };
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
  const isYamlPropsTail = (str, requireLeadingWs = true) => {
    if (requireLeadingWs && (str.length === 0 || !isWs(str[0]))) return false;
    let p = 0;
    while (p < str.length && isWs(str[p])) p++;
    if (p === str.length) return true;
    let lastWasVerbatimTag = false;
    while (p < str.length) {
      const ch = str[p];
      if (ch !== "&" && ch !== "*" && ch !== "!") return false;
      if (ch === "!" && str[p + 1] === "<") {
        const gt = str.indexOf(">", p + 2);
        if (gt === -1 || gt === p + 2) return false;
        p = gt + 1;
        lastWasVerbatimTag = true;
      } else {
        const start = p;
        p++;
        while (p < str.length && !isWs(str[p])) p++;
        if ((ch === "&" || ch === "*") && p === start + 1) return false;
        lastWasVerbatimTag = false;
      }
      if (p < str.length && !isWs(str[p])) return false;
      while (p < str.length && isWs(str[p])) p++;
    }
    return lastWasVerbatimTag || isWs(str[str.length - 1]);
  };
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
    if (seqEnds.length === 0 || !isYamlPropsTail(prefix.slice(i + 1))) return null;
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
    if (k >= indPos || prefix[k] !== ":" || !isYamlPropsTail(prefix.slice(k + 1))) return null;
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
    if (k >= indPos || prefix[k] !== ":" || !isYamlPropsTail(prefix.slice(k + 1))) return null;
    return { expIndentStr, seqMapLen: seqEnds.length > 0 ? i : null };
  }

  if (prefix[i] === "#" || prefix[i] === "|" || prefix[i] === ">") return null;
  if (seqEnds.length > 0 && (prefix[i] === "&" || prefix[i] === "*" || prefix[i] === "!") && isYamlPropsTail(prefix.slice(i), false)) {
    return { expIndentStr, seqMapLen: null };
  }
  let colonIdx = -1;
  for (let k = i; k < indPos; k++) {
    if (prefix[k] === ":" && (k + 1 === indPos || isWs(prefix[k + 1]))) {
      colonIdx = k;
      break;
    }
  }
  if (colonIdx <= i || !isYamlPropsTail(prefix.slice(colonIdx + 1))) return null;
  return { expIndentStr, seqMapLen: seqEnds.length > 0 ? i : null };
}

export function splitYamlDocumentLines(raw) {
  const parts = String(raw || "").split(/(\r?\n)/);
  const out = [];
  let blockParentIndent = null;
  let blockContentIndent = null;
  let activeQuote = null;
  let flowDepth = 0;
  let plainParentIndent = null;
  let pendingParentIndent = null;
  const blockState = { inBlockScalar: false };

  for (let idx = 0; idx < parts.length; idx += 2) {
    const rawLine = parts[idx];
    const bom = idx === 0 && rawLine.startsWith("\uFEFF") ? "\uFEFF" : "";
    const line = bom ? rawLine.slice(1) : rawLine;
    const eol = parts[idx + 1] || "";
    const leadingIndent = (/^ */.exec(line)?.[0] || "").length;
    const isBlank = /^[ \t\r]*$/.test(line);

    if (blockParentIndent !== null) {
      const exitsByIndent =
        !isBlank &&
        (leadingIndent <= blockParentIndent || (blockContentIndent !== null && leadingIndent < blockContentIndent));
      if (!exitsByIndent) {
        if (!isBlank && blockContentIndent === null) {
          blockContentIndent = leadingIndent;
        }
        blockState.inBlockScalar = true;
        plainParentIndent = null;
        pendingParentIndent = null;
        const { code, comment } = isBlank ? { code: line, comment: "" } : splitYamlCodeAndComment(line, blockState);
        out.push({ code: bom + code, comment, eol, inBlockScalar: true });
        continue;
      }
      blockParentIndent = null;
      blockContentIndent = null;
      blockState.inBlockScalar = false;
      activeQuote = null;
      plainParentIndent = null;
      pendingParentIndent = null;
    }

    if (isBlank) {
      out.push({ code: bom + line, comment: "", eol, inBlockScalar: false });
      continue;
    }

    const isDocMarker = leadingIndent === 0 && /^(?:---|\.\.\.)(?:\s|$)/.test(line);
    if (isDocMarker) {
      activeQuote = null;
      flowDepth = 0;
      plainParentIndent = null;
      pendingParentIndent = null;
      const docRes = splitYamlCodeAndComment(line, {
        quote: null,
        flowDepth: 0,
        plainParentIndent: null,
        leadingIndent: 0,
        inBlockScalar: false,
      });
      out.push({ code: bom + docRes.code, comment: docRes.comment, eol, inBlockScalar: false });
      continue;
    }

    if (activeQuote === null && flowDepth === 0) {
      if (plainParentIndent !== null && leadingIndent <= plainParentIndent) {
        plainParentIndent = null;
      }
      if (pendingParentIndent !== null && leadingIndent <= pendingParentIndent) {
        pendingParentIndent = null;
      }
    }

    const res = splitYamlCodeAndComment(line, {
      quote: activeQuote,
      flowDepth,
      plainParentIndent,
      leadingIndent,
      inBlockScalar: false,
    });
    activeQuote = res.quote;
    flowDepth = res.flowDepth;
    if (!/^[ \t\r]*$/.test(res.code)) {
      if (activeQuote === null && flowDepth === 0) {
        if (res.inPlainOnLine) {
          plainParentIndent = !res.seenMappingColon && pendingParentIndent !== null ? pendingParentIndent : res.lineNodeIndent;
          pendingParentIndent = null;
        } else if (res.canStartYamlScalar && (res.seenMappingColon || res.sawSeqDash)) {
          plainParentIndent = null;
          pendingParentIndent = res.lineNodeIndent;
        } else if (pendingParentIndent !== null && res.canStartYamlScalar && !res.seenMappingColon && !res.sawSeqDash) {
          plainParentIndent = null;
        } else {
          plainParentIndent = null;
          pendingParentIndent = null;
        }
      } else {
        plainParentIndent = null;
        pendingParentIndent = null;
      }
    }
    out.push({ code: bom + res.code, comment: res.comment, eol, inBlockScalar: false });

    if (activeQuote === null) {
      const blockHdr = parseYamlBlockScalarHeader(res.code);
      if (blockHdr) {
        blockParentIndent = blockHdr.seqMapLen !== null ? blockHdr.seqMapLen : leadingIndent;
        blockContentIndent = blockHdr.expIndentStr ? blockParentIndent + Number.parseInt(blockHdr.expIndentStr, 10) : null;
        blockState.inBlockScalar = true;
        activeQuote = null;
        plainParentIndent = null;
        pendingParentIndent = null;
      }
    }
  }
  return out;
}

export function stripYamlComments(raw) {
  return splitYamlDocumentLines(raw)
    .map((entry) => entry.code)
    .join("\n");
}

/**
 * The newest annual release line (CalVer year) this run knows about: the year of this CLI's own version, or of npm
 * `latest` when the registry answered. Prerelease versions never count (the floating tag follows stable `latest`
 * releases only). A year more than one past the current calendar year is ignored, since no floating `v<year>` tag can
 * exist for it yet.
 */
function newestAnnualLine(cli, nowYear = new Date().getUTCFullYear()) {
  const yearOf = (v) => {
    const p = parseSemver(String(v || ""));
    return p && p.pre.length === 0 && p.major >= 2000 && p.major <= nowYear + 1 ? p.major : null;
  };
  const years = [yearOf(UPDATE_VERSION), cli?.latestVersion ? yearOf(cli.latestVersion) : null].filter((y) => y !== null);
  return years.length > 0 ? Math.max(...years) : null;
}

const DSAF_ACTION_REMOTE = "https://github.com/cyberskill-official/dsaf.git";

/**
 * Environment for the tag check: never prompt and never follow the user's URL rewrites. A global or repo-local
 * `url.<base>.insteadOf` can turn the HTTPS remote into SSH, and ssh prompts on the terminal (host key, passphrase)
 * regardless of GIT_TERMINAL_PROMPT. So global and system config are ignored, the command runs from the filesystem
 * root (no repo-local config), config injected through the environment is dropped, and ssh, if still reached, runs in
 * batch mode. An `-c url.https://github.com/.insteadOf=` override does not help: the longest matching prefix wins, so
 * a user rule for `https://github.com/` still applies, and with no such rule the empty prefix rewrites every URL.
 */
function annualTagCheckEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|NAMESPACE|CONFIG|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|SSH|ASKPASS)$/.test(k)) delete env[k];
  }
  return {
    ...env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: devNull,
    GIT_SSH_COMMAND: "ssh -oBatchMode=yes",
  };
}

/**
 * The user's own transport settings are still honoured (audit r13-5): only `http.proxy`, `http.sslCAInfo`,
 * `http.sslBackend` and `http.sslVerify`, plain or URL-scoped (`http.<url>.proxy`), are read from the normal git config
 * and passed back through GIT_CONFIG_COUNT / GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n in the environment (never argv, where a
 * proxy password would show in the process list), so a proxy or corporate CA set only in ~/.gitconfig (or Git for
 * Windows' system CA bundle) keeps working. Git before 2.31 ignores these variables; the check then fails safe with the
 * note. `url.*` and `core.*` keys are never passed: they could rewrite the remote or run commands.
 */
const ANNUAL_TAG_HTTP_KEY_RE = /^http\.(?:[^=\n\0]+\.)?(?:proxy|sslcainfo|sslbackend|sslverify)$/i;

/**
 * [key, value] pairs from `git config --null --get-regexp ^http\.` output; anything but the allowed http keys is dropped.
 * A valueless key is boolean true: kept (as "true") for sslVerify only, since an empty env value would read as false.
 */
function annualTagHttpConfigPairs(configOutput) {
  const pairs = [];
  for (const record of String(configOutput || "").split("\0")) {
    if (!record) continue;
    const nl = record.indexOf("\n");
    const key = nl === -1 ? record : record.slice(0, nl);
    let value = nl === -1 ? null : record.slice(nl + 1);
    if (!ANNUAL_TAG_HTTP_KEY_RE.test(key) || /[=\s]/.test(key)) continue;
    if (value === null) {
      if (!/\.sslverify$/i.test(key)) continue;
      value = "true";
    }
    if (/[\r\n\0]/.test(value)) continue;
    pairs.push([key, value]);
  }
  return pairs;
}

/** argv and options for the tag check: `ls-remote` of the one tag, the allowed http keys in the env (never argv). */
function annualTagCheckCommand(tag, configOutput = "") {
  const env = annualTagCheckEnv();
  const pairs = annualTagHttpConfigPairs(configOutput);
  if (pairs.length > 0) {
    env.GIT_CONFIG_COUNT = String(pairs.length);
    pairs.forEach(([k, v], i) => {
      env[`GIT_CONFIG_KEY_${i}`] = k;
      env[`GIT_CONFIG_VALUE_${i}`] = v;
    });
  }
  return {
    args: ["ls-remote", "--tags", "--", DSAF_ACTION_REMOTE, `refs/tags/${tag}`],
    options: { timeout: 10_000, windowsHide: true, maxBuffer: 1_000_000, cwd: parsePath(process.cwd()).root, env },
  };
}

/** The user's http.* git config (system and global, not repo-local), as `git config --null --get-regexp` prints it; "" on any error. */
function readUserGitHttpConfig() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|NAMESPACE|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/.test(k)) delete env[k];
  }
  return new Promise((resolvePromise) => {
    try {
      execFile(
        programPath("git"), // null (no git on a Windows PATH) throws: caught below
        ["config", "--null", "--get-regexp", "^http\\."],
        { timeout: 5_000, windowsHide: true, maxBuffer: 1_000_000, cwd: parsePath(process.cwd()).root, env: { ...env, GIT_TERMINAL_PROMPT: "0" } },
        (err, stdout) => resolvePromise(err ? "" : String(stdout || ""))
      );
    } catch {
      resolvePromise("");
    }
  });
}

/**
 * `git ls-remote` (argv, no shell, 10 s timeout, no prompt, no URL rewrites) for `refs/tags/<tag>` on the DSAF repo:
 * true when listed, false when the remote answered without it, null when the check failed or timed out.
 */
async function defaultAnnualTagExists(tag) {
  if (!/^v\d{4}$/.test(String(tag))) return false;
  const { args, options } = annualTagCheckCommand(tag, await readUserGitHttpConfig());
  return new Promise((resolvePromise) => {
    try {
      execFile(programPath("git"), args, options, (err, stdout) => {
        if (err) return resolvePromise(null);
        resolvePromise(String(stdout || "").split(/\r?\n/).some((l) => l.split(/\s+/)[1] === `refs/tags/${tag}`));
      });
    } catch {
      resolvePromise(null);
    }
  });
}

/** One-line note for a tag check that errored or timed out (an absent tag is not noted). */
function annualLineUnconfirmedNote(line) {
  return `dsaf update: could not confirm the annual release line v${line} on the DSAF repository (tag check failed or timed out); the floating @vYYYY workflow rewrite was skipped.`;
}

/**
 * The annual line to move older floating `@vYYYY` refs to, or null. Fail safe: a rewrite happens only after the tag
 * `v<line>` is confirmed on the DSAF repository (`opts.annualTagExists(tag)` when given, else `git ls-remote`). Offline
 * (`--offline` or DSAF_OFFLINE), on an error, a timeout or a missing tag, nothing is marked outdated and nothing is rewritten. An error or timeout (any
 * answer but true or false) also prints one note on stderr (`opts.onNote` receives it instead when given).
 */
async function resolveAnnualLine(cli, workflows, opts = {}) {
  const line = newestAnnualLine(cli);
  if (!line) return null;
  const needsMove = (workflows || []).some((wf) => (wf.floatingRefs || []).some((r) => isOlderAnnualTag(r, line)));
  if (!needsMove) return line;
  // DSAF_OFFLINE means no network for every DSAF command: the tag check (`git ls-remote`) obeys it like the registry check.
  const env = opts.env || process.env;
  if (opts.offline || env.DSAF_OFFLINE === "1" || env.DSAF_OFFLINE === "true") return null;
  const check = typeof opts.annualTagExists === "function" ? opts.annualTagExists : defaultAnnualTagExists;
  let result;
  try {
    result = await check(`v${line}`);
  } catch {
    result = null;
  }
  if (result === true) return line;
  if (result !== false) {
    const note = annualLineUnconfirmedNote(line);
    if (typeof opts.onNote === "function") opts.onNote(note);
    else process.stderr.write(`${note}\n`);
  }
  return null;
}

/** A workflow file update is about to rewrite must be a regular, non-linked file inside the target. */
function assertWorkflowWritable(wf, absTarget) {
  assertWritableTargetType(wf.fullPath, false, wf.file, absTarget);
  if (!existsSync(wf.fullPath) || !statSync(wf.fullPath).isFile()) {
    throw new Error(`Destination workflow file '${wf.file}' is not a regular file: ${wf.fullPath}`);
  }
}

/** Floating annual Action tags (`@v2026`) behind `annualLine` move forward; any other floating major tag is left alone. */
function isOlderAnnualTag(ref, annualLine) {
  const m = /^v(\d{4})$/.exec(String(ref || ""));
  return Boolean(m && annualLine && Number(m[1]) >= 2000 && Number(m[1]) < annualLine);
}

/** Marks workflows whose floating `@vYYYY` channel is behind the newest annual line as outdated (in place). */
function applyAnnualLineToWorkflows(workflows, annualLine) {
  for (const wf of workflows) {
    const older = [...new Set((wf.floatingRefs || []).filter((r) => isOlderAnnualTag(r, annualLine)))];
    wf.floatingOlder = older;
    wf.annualLine = older.length > 0 ? annualLine : null;
    if (older.length === 0) continue;
    wf.status = "outdated";
    const parts = [];
    if (wf.pinnedOlder.length > 0) parts.push(`Pinned older action/CLI ref(s): ${wf.pinnedOlder.join(", ")}`);
    parts.push(`Floating annual tag ${older.map((r) => `@${r}`).join(", ")} is behind the newer release line @v${annualLine}`);
    wf.note = parts.join("; ");
  }
  return workflows;
}

function rewriteWorkflowPins(raw, targetVersion = UPDATE_VERSION, annualLine = null) {
  const entries = splitYamlDocumentLines(raw);
  const out = [];
  for (const { code, comment, eol } of entries) {
    let nextCode = code;
    if (annualLine) {
      nextCode = nextCode.replace(
        /(?<![A-Za-z0-9_@./-])cyberskill-official\/dsaf(\/[A-Za-z0-9._/-]+)?@(v\d{4})(?=[\s"'\\#,;:)\]}\`&|]|$)/g,
        (full, sub, ref) => (isOlderAnnualTag(ref, annualLine) ? `cyberskill-official/dsaf${sub || ""}@v${annualLine}` : full)
      );
    }
    nextCode = nextCode.replace(
      /(?<![A-Za-z0-9_@./-])cyberskill-official\/dsaf(\/[A-Za-z0-9._/-]+)?@([vV]?\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)(?=[\s"'\\#,;:)\]}\`&|]|\.(?:[\s,;:)\]}\`"'\\#&|]|$)|$)/g,
      (full, sub, ref) => (isOlderSemver(ref, targetVersion) ? `cyberskill-official/dsaf${sub || ""}@v${targetVersion}` : full)
    );
    nextCode = nextCode.replace(
      /(?<![A-Za-z0-9_@./-])@cyberskill\/dsaf@([vV]?\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)(?=[\s"'\\#,;:)\]}\`&|]|\.(?:[\s,;:)\]}\`"'\\#&|]|$)|$)/g,
      (full, ref) => (isOlderSemver(ref, targetVersion) ? `@cyberskill/dsaf@${targetVersion}` : full)
    );
    out.push(nextCode + comment + eol);
  }
  return out.join("");
}

// F5: agent hook configs written by `dsaf hook install` / `dsaf setup --with-hook` pin `@cyberskill/dsaf@<version> hook ...`.
// `update` moves an older pin to this version; the unpinned (--track-latest) form and local `node .../dsaf-hook.mjs` are left alone.
const HOOK_DANGEROUS_OBJ_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const HOOK_CONFIG_REL_PATHS = [".claude/settings.json", ".cursor/hooks.json", ".codex/hooks.json", ".codex/dsaf-hook.json"];

function walkHookCommandSlots(parsed, onSlot) {
  const seen = new Set();
  const stack = [parsed];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object" || seen.has(node)) continue;
    seen.add(node);
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) {
        if (node[i] && typeof node[i] === "object") stack.push(node[i]);
      }
      continue;
    }
    if (Object.hasOwn(node, "command") && typeof node.command === "string") {
      onSlot(node, "command", node.command);
    }
    for (const [k, v] of Object.entries(node)) {
      if (HOOK_DANGEROUS_OBJ_KEYS.has(k) || k === "command") continue;
      if (v && typeof v === "object") stack.push(v);
    }
  }
}

function collectHookTargets(absTarget) {
  const items = [];
  for (const rel of HOOK_CONFIG_REL_PATHS) {
    const full = join(absTarget, rel);
    if (!assertContainedProjectReadPath(absTarget, full, rel)) continue;
    let lst = null;
    try {
      lst = lstatSync(full);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") continue;
      throw err;
    }
    if (lst.isSymbolicLink() && !existsSync(full)) {
      throw new Error(`Existing ${rel} is a broken symlink: ${full}`);
    }
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size > 2_000_000) continue;
    const raw = readBoundedUtf8(full, rel);
    if (!raw.trim()) continue;
    const parsed = readJsonObjectStrict(full, rel);
    const pins = [];
    walkHookCommandSlots(parsed, (_obj, _key, cmdStr) => {
      for (const m of findDsafHookPinMatches(cmdStr)) {
        pins.push(m.version);
      }
    });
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
    const actionRefs = [...codeOnly.matchAll(/(?<![A-Za-z0-9_@./-])cyberskill-official\/dsaf(?:\/[A-Za-z0-9._/-]+)?@([^\s"'\\#,;:)\]}\`&|]+)/g)]
      .map((m) => stripWorkflowRefDelims(m[1]))
      .filter(Boolean);
    const npmRefs = [...codeOnly.matchAll(/(?<![A-Za-z0-9_@./-])@cyberskill\/dsaf@([^\s"'\\#,;:)\]}\`&|]+)/g)]
      .map((m) => stripWorkflowRefDelims(m[1]))
      .filter(Boolean);
    const refs = [...actionRefs, ...npmRefs];
    if (refs.length === 0) continue;

    const pinnedOlder = [];
    let hasFloatingV0 = false;
    const floatingRefs = [];
    for (const ref of actionRefs) {
      if (/^v\d+$/.test(ref)) {
        hasFloatingV0 = true;
        floatingRefs.push(ref);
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
      floatingRefs,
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
function classifyPathMcpEntry(dsafCfg, { agent, scope } = { agent: "claude", scope: "user" }) {
  const setupFix = `re-run \`dsaf setup${agent === "claude" ? "" : ` --agent ${agent}`}${scope === "project" ? " --scope project" : ""}\``;
  // Any program or script of the entry that is named by path and is gone: the client cannot start the server.
  const dead = [dsafCfg.command, ...dsafCfg.args.filter((a) => /\.[cm]?js$/.test(a))].find((a) => typeof a === "string" && isAbsolute(a) && !existsSync(a));
  if (dead) return { binPath: dead, installedVersion: null, status: "broken", fix: setupFix };
  const binPath = dsafCfg.args.find((a) => typeof a === "string" && isAbsolute(a) && /[\\/]bin[\\/]dsaf\.mjs$/.test(a));
  if (!binPath) return null;
  const pkgPath = join(dirname(dirname(binPath)), "package.json");
  let pkg = null;
  try {
    if (statSync(binPath).isFile()) {
      const pLst = lstatSync(pkgPath);
      if (!pLst.isSymbolicLink() && pLst.isFile()) {
        pkg = JSON.parse(readBoundedUtf8(pkgPath, pkgPath).replace(/^\uFEFF/, ""));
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
      const rawContent = readBoundedUtf8(entry.path, displayPath);
      let dsafCfg;
      if (entry.format === "toml") {
        // Codex config.toml holds much more than MCP servers: a form DSAF cannot edit is reported, never fatal.
        try {
          dsafCfg = readMcpServerEntry(rawContent, "dsaf");
        } catch (err) {
          if (!(err instanceof CodexTomlError)) throw err;
          items.push({
            agent: entry.agent,
            scope: entry.scope,
            path: entry.path,
            displayPath,
            packageSpec: "",
            status: "unreadable",
            fix: `DSAF cannot edit ${displayPath} (${err.message}); keep the dsaf server as a [mcp_servers.dsaf] table, then re-run \`dsaf setup --agent codex\``,
          });
          continue;
        }
      } else {
        const parsed = rawContent.trim() ? readJsonObjectStrict(entry.path, displayPath) : {};
        if (
          parsed.mcpServers !== undefined &&
          (!parsed.mcpServers || typeof parsed.mcpServers !== "object" || Array.isArray(parsed.mcpServers))
        ) {
          throw new Error(`Existing ${displayPath} 'mcpServers' must be a JSON object.`);
        }
        dsafCfg = parsed?.mcpServers?.dsaf;
      }
      if (!dsafCfg || !Array.isArray(dsafCfg.args)) continue;
      const pathEntry = classifyPathMcpEntry(dsafCfg, entry);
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
    // Entries left where the client does not read them (Codex `mcp.json`, old Antigravity paths): reported, never rewritten.
    for (const st of findStaleMcpConfigs({ agent: "all", scope: sc, cwd: absTarget, home })) {
      items.push({
        agent: st.agent,
        scope: st.scope,
        path: st.path,
        displayPath: sc === "project" ? relPath(absTarget, st.path) : st.path,
        packageSpec: "",
        status: "stale",
        fix: st.fix,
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
  const stopKey = stopDir ? canonicalCompareKey(stopDir) : null;
  let cur = dirname(absPath);
  while (cur && (!stopKey || canonicalCompareKey(cur) !== stopKey)) {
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
    if (err?.code === "ENOTDIR") {
      throw new Error(`Destination parent for '${label}' is not a directory: ${dirname(absPath)}`);
    }
    if (err?.code !== "ENOENT") throw err;
  }
  if (targetLst) {
    if (targetLst.isSymbolicLink()) {
      throw new Error(`Refusing symlinked destination path '${label}': ${absPath}`);
    }
    const st = statSync(absPath);
    if (expectDir && !st.isDirectory()) {
      throw new Error(`Destination directory '${label}' is blocked by an existing file: ${absPath}`);
    }
    if (!expectDir && !st.isFile()) {
      throw new Error(`Destination file '${label}' is not a regular file: ${absPath}`);
    }
    if (!expectDir && targetLst.isFile() && targetLst.nlink > 1) {
      throw new Error(`Refusing hardlinked output path '${label}': ${absPath}`);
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
  const rawHome = opts.home !== undefined ? opts.home : scope === "project" ? null : safeHomedir();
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

function planAndValidateApply({ absTarget, home, before, dsafBin, tmpRoots }) {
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
  // Workflows with a floating `@vYYYY` ref are checked here too, before the npm fetch and cache write, but only a
  // workflow that will be written can fail the run: a floating-only workflow is written only when a newer annual line
  // is confirmed, so its error is kept and thrown by runUpdate once that is known (still before any write).
  const floatingWriteErrors = new Map();
  for (const wf of before.workflows) {
    if (wf.status === "outdated") {
      assertWorkflowWritable(wf, absTarget);
      continue;
    }
    if (!(wf.floatingRefs || []).length) continue;
    try {
      assertWorkflowWritable(wf, absTarget);
    } catch (err) {
      floatingWriteErrors.set(wf.fullPath, err);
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
      dsafBin,
      tmpRoots,
    });
  }
  for (const hk of before.hooks) {
    if (hk.status !== "outdated") continue;
    assertWritableTargetType(hk.fullPath, false, hk.file, absTarget);
    jsonTextLike(readBoundedUtf8(hk.fullPath, hk.file, 2_000_000, { stripBom: false }), {}, hk.file); // throws when it cannot be rewritten
  }
  return { personaUpdatePlan, guardrailUpdatePlan, floatingWriteErrors };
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
    retryFailed: true, // the user asked for this lookup
  });

  applyAnnualLineToWorkflows(local.workflows, await resolveAnnualLine(cli, local.workflows, opts));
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
    hooks: local.hooks,
    outdatedCount,
  };
}

export async function runUpdate(targetDir = ".", opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const checkOnly = Boolean(opts.check);

  // Pre-validate all local targets, personas, guardrails, workflows, and MCP targets BEFORE any npm fetch or cache write
  const localBefore = inspectLocalUpdateState(targetDir, opts);
  const { absTarget, home } = localBefore;
  const applyPlan = !checkOnly ? planAndValidateApply({ absTarget, home, before: localBefore, dsafBin: opts.dsafBin, tmpRoots: opts.tmpRoots }) : { personaUpdatePlan: null, guardrailUpdatePlan: null, floatingWriteErrors: new Map() };

  const cli = await checkLatestVersion({
    currentVersion: opts.currentVersion || UPDATE_VERSION,
    cacheOnly: Boolean(opts.offline),
    forceRefresh: !opts.offline && Boolean(opts.refresh),
    cachePath: resolveEffectiveCachePath(opts),
    fetchImpl: opts.fetchImpl,
    retryFailed: true, // the user asked for this lookup
  });
  const annualLine = await resolveAnnualLine(cli, localBefore.workflows, opts);
  applyAnnualLineToWorkflows(localBefore.workflows, annualLine);
  if (!checkOnly) {
    // Workflows that only the annual line made outdated: raise the error recorded before the fetch, and check again
    // (the file may have changed during the network calls), still before any write.
    for (const wf of localBefore.workflows) {
      if ((wf.floatingOlder || []).length === 0 || wf.pinnedOlder.length > 0) continue;
      const early = applyPlan.floatingWriteErrors?.get(wf.fullPath);
      if (early) throw early;
      assertWorkflowWritable(wf, absTarget);
    }
  }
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
          targetDir: absTarget,
          outDir: guardDir,
          stack,
          mode,
        });
      }
      updated.push(`.dsaf-guardrails (${before.guardrails.versions.join(",") || "stale"} -> v${UPDATE_VERSION})`);
    }

    // 4. Refresh older semver workflow pins, and move older floating `@vYYYY` refs to the confirmed annual line (other floating major tags stay as they are)
    for (const wf of before.workflows) {
      const floatingOlder = wf.floatingOlder || [];
      if (wf.hasFloatingV0 && wf.pinnedOlder.length === 0 && floatingOlder.length === 0) {
        preserved.push(`${wf.file} (floating major tag)`);
      }
      if (wf.status !== "outdated") continue;
      const raw = readBoundedUtf8(wf.fullPath, wf.file, 2_000_000, { stripBom: false });
      const nextRaw = rewriteWorkflowPins(raw, UPDATE_VERSION, floatingOlder.length > 0 ? wf.annualLine : null);
      if (nextRaw !== raw) {
        if (!dryRun) {
          assertWritableTargetType(wf.fullPath, false, wf.file, absTarget);
          writeValidatedOutputFile(wf.fullPath, nextRaw, { label: wf.file, rootDir: absTarget });
        }
        const changes = [];
        if (wf.pinnedOlder.length > 0) changes.push(`${wf.pinnedOlder.join(",")} -> v${UPDATE_VERSION}`);
        if (floatingOlder.length > 0) {
          changes.push(`floating ${floatingOlder.map((r) => `@${r}`).join(",")} -> @v${wf.annualLine} (newer annual release line)`);
        }
        updated.push(`${wf.file} (${changes.join("; ")})`);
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
      const raw = readBoundedUtf8(hk.fullPath, hk.file, 2_000_000, { stripBom: false });
      const parsed = readJsonObjectStrict(hk.fullPath, hk.file);
      let changed = false;
      walkHookCommandSlots(parsed, (obj, key, cmdStr) => {
        const matches = findDsafHookPinMatches(cmdStr).filter((m) => isOlderSemver(m.version, UPDATE_VERSION));
        if (matches.length === 0) return;
        let nextCmd = cmdStr;
        for (const m of [...matches].sort((a, b) => b.start - a.start)) {
          nextCmd = nextCmd.slice(0, m.start) + UPDATE_VERSION + nextCmd.slice(m.end);
        }
        if (nextCmd !== cmdStr) {
          obj[key] = nextCmd;
          changed = true;
        }
      });
      if (!changed) continue;
      const nextRaw = jsonTextLike(raw, parsed, hk.file);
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
    for (const w of res.workflows) {
      if ((w.floatingOlder || []).length > 0) {
        lines.push(`Workflow ${w.file}: floating ${w.floatingOlder.map((r) => `@${r}`).join(", ")} is behind the newer annual release line @v${w.annualLine}`);
      }
    }
  }
  if (res.mcpConfigs.length > 0) {
    lines.push(`MCP Configs: ${res.mcpConfigs.map((m) => `${m.displayPath} (${m.launch === "path" ? `node ${m.binPath} ` : ""}${m.packageSpec}:${m.status})`).join(", ")}`);
    for (const m of res.mcpConfigs) {
      if (m.launch === "path" && m.fix) lines.push(`MCP entry ${m.displayPath} is ${m.status === "broken" ? "broken (no dsaf install at that path)" : "outdated"}: ${m.fix}`);
      else if ((m.status === "stale" || m.status === "unreadable") && m.fix) lines.push(`MCP entry ${m.displayPath} is ${m.status}: ${m.fix}`);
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

// The self-test suite lives in update-selftest.mjs and is loaded only for --self-test, so normal update runs never parse it.
async function runSelfTest() {
  let selfTest;
  try {
    selfTest = await import("./update-selftest.mjs");
  } catch (err) {
    if (err?.code !== "ERR_MODULE_NOT_FOUND" || !String(err.message).includes("update-selftest.mjs")) throw err;
    console.error("ERROR: dsaf update --self-test needs update-selftest.mjs, and the self-test suites are not part of the published package. Run them from a repository checkout of cyberskill-official/dsaf.");
    return 2;
  }
  return selfTest.runSelfTest({
    UPDATE_MODULE_URL: import.meta.url,
    annualTagCheckEnv,
    annualTagCheckCommand,
    annualTagHttpConfigPairs,
    classifyPathMcpEntry,
    collectMcpTargets,
    inspectGuardrails,
    inspectLocalUpdateState,
    inspectPersonas,
    inspectProjectUpdates,
    renderUpdateText,
    runUpdate,
    splitYamlDocumentLines,
    stripYamlComments,
    UPDATE_VERSION,
  });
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
        "Usage: dsaf update [target] [--check] [--fail-if-outdated] [--all-agents] [--scope project|user] [--dry-run] [--offline] [--json] [--self-test] [--help]\n" +
          "  A [target] means that project only. Skills and MCP entries in the home directory are updated with --scope user, or by `dsaf update --all-agents` without a target."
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
        console.error(`ERROR: Unsupported --scope '${escCtl(values.scope)}'. Expected 'project' or 'user'.`);
        process.exit(2);
      }
      cliScope = normScope;
    } else if (positionals.length > 0) {
      cliScope = "project"; // naming a project never touches the installs in HOME
    }
    if (positionals.length > 1) {
      console.error(`ERROR: Unexpected extra positional argument '${escCtl(positionals[1])}'. Pass a single [target].`);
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
