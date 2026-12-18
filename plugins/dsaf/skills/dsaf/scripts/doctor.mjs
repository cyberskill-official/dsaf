#!/usr/bin/env node
/**
 * DSAF — Read-Only Diagnostic & Drift Inspector (`dsaf doctor`).
 * Zero external dependencies. Checks:
 * 1. CLI & generated guardrail version parity
 * 2. Token files, DESIGN.md & AGENTS/llms doc mtime freshness
 * 3. Edit-time agent hook configuration
 * 4. CI regression gate workflow presence
 * 5. Optional Chromium/Playwright & axe-core discoverability
 * 6. Active Floor defects & stale `dsaf-ignore` waivers across UI files
 * 7. Cryptographic SHA-256 waiver & N/A evidence receipt drift
 * 8. Build artifact provenance SHA-256 verification
 * 9. DS manifest component coverage
 * 10. CLI & npm update freshness (cached 24h / `--offline` safe)
 */

import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { computeFileReceipt, verifyReceiptMap } from "./audit-diff.mjs";
import { probeRuntimeDeps } from "./audit-runtime.mjs";
import { scanTarget } from "./audit-tokens.mjs";
import { auditDesignMd } from "./audit-design-md.mjs";
import { applyCentralWaivers, applyFileKindDemotion, applyGateProfile, applyVendoredDemotion, assertGateProfile, assertWritableOutputFile, collectWaiverCustomRules, DEFAULT_GATE_PROFILE, errorExitCode, exitAfterStdoutFlush, isDirectCliEntry, loadWaivers, parseRuleSet, writeValidatedOutputFile } from "./ci-report.mjs";
import { applyConfigRules, ignoreMatcher, loadEffectiveConfig } from "./config.mjs";
import { describeCustomRules, syncCustomRules } from "./custom-rules.mjs";
import { checkTarget, decodeSourceBytes, discoverExternalDsCss, matchDsafHookPkgTargets, walkParsedDsafHookCommands } from "./dsaf-hook.mjs";
import { hasDesignTokenEvidence } from "./recon.mjs";
import { findStaleMcpConfigs } from "./mcp-server.mjs";
import { collectMcpTargets, splitYamlDocumentLines, stripYamlComments } from "./update.mjs";
import { checkLatestVersion, compareSemver, readCachedUpdate } from "./update-check.mjs";
import { escCtl, safeErr } from "./term-safe.mjs";
import { cliUsage } from "./command-manifest.mjs";
import { DSAF_VERSION } from "./version.mjs";

export const DOCTOR_VERSION = DSAF_VERSION;

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "storybook-static",
  "_audit",
  "_vendor",
  "_site",
  "src-tauri",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".vite",
  "coverage",
  "playwright-report",
  "test-results",
  "audit-output",
  "dsaf-audit-output",
  "draft",
  "__pycache__",
  ".venv",
]);

const AUTH_OR_TEST_TOKEN_RE = /(?:^|[._-])(?:auth|csrf|jwt|oauth|session|refresh|access|api|secret|bearer|test|mock|fixture)(?:$|[._-])/i;

function isTokenFileRel(rel, isTokenRootDir = false) {
  const base = rel.split("/").pop() || "";
  if (AUTH_OR_TEST_TOKEN_RE.test(base)) return false;
  if (/(?:^|\/)(?:auth|oauth|oa|jwt|csrf|session|access|refresh|api|secret|secrets|bearer)\/.+\.json$/i.test(rel)) {
    return false;
  }
  return (
    (/\.tokens\.json$/i.test(rel) ||
      /(^|\/)(?:design[-_]?)?(?:tokens?|variables)(?:[._-][^/]*)?\.(?:css|scss|json)$/i.test(rel) ||
      /(^|\/)(?:tokens|design-tokens)\/(?:.+\/)?[^/]+\.(?:css|scss|json)$/i.test(rel) ||
      (isTokenRootDir && /\.(?:css|scss|json)$/i.test(rel))) &&
    !/(^|\/)(?:tests?|fixtures|__fixtures__|_audit|storybook-static)\//i.test(rel) &&
    !/(?:^|\/)(?:package|tsconfig[^/]*|.*schema.*|meta)\.json$/i.test(rel)
  );
}

function isDsafReportJson(absPath) {
  try {
    const st = statSync(absPath);
    if (!st.isFile()) return false;
    if (st.size <= 2_000_000) {
      const decoded = decodeSourceBytes(readFileSync(absPath));
      if (decoded === null) return false;
      const parsed = JSON.parse(decoded.replace(/^\uFEFF/, ""));
      return Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof parsed.schema === "string" && /^dsaf-/i.test(parsed.schema));
    }
    const buf = Buffer.alloc(1024);
    const fd = openSync(absPath, "r");
    try {
      const n = readSync(fd, buf, 0, 1024, 0);
      const head = decodeSourceBytes(buf.subarray(0, n));
      if (head === null) return false;
      return /"schema"\s*:\s*"dsaf-/i.test(head.replace(/^\uFEFF/, ""));
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

function safeRealpath(p) {
  try {
    return (realpathSync.native || realpathSync)(p);
  } catch {
    return resolve(p);
  }
}

function canonicalizePathWithAncestor(p) {
  const resolved = resolve(p);
  const tail = [];
  let cur = resolved;
  while (true) {
    try {
      const real = (realpathSync.native || realpathSync)(cur);
      return tail.length > 0 ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return resolved;
      tail.push(basename(cur));
      cur = parent;
    }
  }
}

function findTokenFiles(root, maxDirs = 10_000, maxMatches = 500) {
  const matches = [];
  const rootReal = safeRealpath(root);
  const isTokenRootDir = /^(?:tokens|design-tokens)$/i.test(basename(resolve(root)));
  const isWithinRoot = withinRootFn(rootReal);
  const ciFs = process.platform === "darwin" || process.platform === "win32";
  const seenDirs = new Set([ciFs ? rootReal.toLowerCase() : rootReal]);
  const queue = [root];
  let visitedDirs = 0;
  let qi = 0;
  while (qi < queue.length && visitedDirs < maxDirs && matches.length < maxMatches) {
    const dir = queue[qi++];
    visitedDirs++;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"));
    } catch {
      continue;
    }
    for (const e of entries) {
      if (matches.length >= maxMatches) break;
      if (SKIP_DIRS.has(e.name)) continue;
      const full = join(dir, e.name);
      let isDir = e.isDirectory();
      let isFile = e.isFile();
      let dirReal = null;
      let symTargetReal = null;
      if (e.isSymbolicLink()) {
        try {
          const targetReal = (realpathSync.native || realpathSync)(full);
          if (!isWithinRoot(targetReal)) continue;
          symTargetReal = targetReal;
          const st = statSync(full);
          isDir = st.isDirectory();
          isFile = st.isFile();
          if (isDir) dirReal = targetReal;
        } catch {
          continue;
        }
      }
      if (isDir && e.name.startsWith(".") && ![".claude", ".cursor", ".codex", ".github", ".dsaf-guardrails"].includes(e.name)) {
        continue;
      }
      const rel = relative(root, full).replace(/\\/g, "/");
      if (/(^|\/)(?:ios\/App\/App\/public|android\/app\/src\/main\/assets\/public)\//i.test(rel)) continue;
      if (symTargetReal) {
        const realRel = relative(rootReal, symTargetReal).replace(/\\/g, "/");
        const segs = realRel.split("/").filter(Boolean);
        const dirSegs = isDir ? segs : segs.slice(0, -1);
        if (
          dirSegs.some(
            (seg) =>
              SKIP_DIRS.has(seg) ||
              (seg.startsWith(".") && !seg.startsWith("..") && ![".claude", ".cursor", ".codex", ".github", ".dsaf-guardrails"].includes(seg))
          )
        ) {
          continue;
        }
        const checkRelPath = isDir ? realRel : dirSegs.join("/");
        if (
          checkRelPath &&
          /(^|\/)(?:tests?|fixtures|__fixtures__|_audit|_vendor|storybook-static|ios\/App\/App\/public|android\/app\/src\/main\/assets\/public)(?:\/|$)/i.test(
            checkRelPath
          )
        ) {
          continue;
        }
      }
      if (isDir) {
        const realKey = ciFs ? (dirReal || safeRealpath(full)).toLowerCase() : (dirReal || safeRealpath(full));
        if (!isWithinRoot(dirReal || safeRealpath(full)) || seenDirs.has(realKey)) continue;
        seenDirs.add(realKey);
        queue.push(full);
      } else if (isFile && isTokenFileRel(rel, isTokenRootDir)) {
        if (/\.json$/i.test(rel)) {
          if (isDsafReportJson(full)) continue;
          try {
            if (statSync(full).size > 2_000_000) continue;
            const rawJson = decodeSourceBytes(readFileSync(full));
            if (rawJson === null || !hasDesignTokenEvidence(rawJson.replace(/^\uFEFF/, "")).valid) continue;
          } catch {
            continue;
          }
        }
        matches.push(rel);
      }
    }
  }
  return matches.sort();
}

function resolveDoctorScope(root, rawScope) {
  if (rawScope === undefined || rawScope === null) {
    return { cleanScope: "", scopedRoot: root };
  }
  if (typeof rawScope !== "string" || rawScope.trim().length === 0) {
    throw new Error("Parameter '--scope' must be a non-empty relative path.");
  }
  const trimmed = rawScope.trim().replace(/\\/g, "/");
  const segs = trimmed.split("/").filter(Boolean);
  if (!trimmed.startsWith("/") && segs.length > 0 && segs.every((s) => s === ".")) {
    return { cleanScope: "", scopedRoot: root };
  }
  const scopedRoot = resolve(root, trimmed);
  if (!existsSync(scopedRoot) || !statSync(scopedRoot).isDirectory()) {
    throw new Error(`Scope directory not found: ${scopedRoot}`);
  }
  const nativeReal = (p) => (realpathSync.native ? realpathSync.native(p) : realpathSync(p));
  const normCase = (p) => (process.platform === "darwin" || process.platform === "win32" ? p.toLowerCase() : p);
  const realRoot = nativeReal(root);
  const realScoped = nativeReal(scopedRoot);
  const relScope = relative(normCase(realRoot), normCase(realScoped));
  if (relScope === ".." || relScope.startsWith(`..${sep}`) || isAbsolute(relScope)) {
    throw new Error(`Scope directory escapes target root: ${rawScope}`);
  }
  if (!relScope) {
    return { cleanScope: "", scopedRoot: root };
  }
  const canonicalRel = relative(realRoot, realScoped).replace(/\\/g, "/");
  const cleanScope =
    canonicalRel === ".." || canonicalRel.startsWith("../") || isAbsolute(canonicalRel)
      ? relScope.replace(/\\/g, "/")
      : canonicalRel;
  if (!cleanScope) {
    return { cleanScope: "", scopedRoot: root };
  }
  return { cleanScope, scopedRoot: join(root, cleanScope) };
}

function isPlainObj(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function withinRootFn(rootReal) {
  const ciFs = process.platform === "darwin" || process.platform === "win32";
  return (candidateReal) => {
    const r = relative(ciFs ? rootReal.toLowerCase() : rootReal, ciFs ? candidateReal.toLowerCase() : candidateReal);
    return r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r));
  };
}

function isSymlinkContained(rootReal, linkPath, isWithinRoot) {
  let lst;
  try {
    lst = lstatSync(linkPath);
  } catch (err) {
    if (err && err.code === "ENOENT") return { exists: false, valid: true };
    return { exists: true, valid: false, reason: err instanceof Error ? err.message : String(err) };
  }
  if (lst.isSymbolicLink()) {
    try {
      const targetReal = (realpathSync.native || realpathSync)(linkPath);
      if (!isWithinRoot(targetReal)) {
        return { exists: true, valid: false, reason: "Refusing external symlink outside target root." };
      }
      return { exists: true, valid: true, isFile: statSync(linkPath).isFile(), isDir: statSync(linkPath).isDirectory() };
    } catch (err) {
      if (err && err.code === "ENOENT") {
        try {
          const rawLink = readlinkSync(linkPath);
          const resolvedBroken = resolve(safeRealpath(dirname(linkPath)), rawLink);
          if (!isWithinRoot(resolvedBroken)) {
            return { exists: true, valid: false, reason: "Refusing broken external symlink outside target root." };
          }
        } catch {}
        return { exists: true, valid: false, reason: "Broken symlink at evidence config path." };
      }
      return { exists: true, valid: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }
  if (!isWithinRoot(safeRealpath(linkPath))) {
    return { exists: true, valid: false, reason: "Path escapes target root." };
  }
  return { exists: true, valid: true, isFile: lst.isFile(), isDir: lst.isDirectory() };
}

function extractEvidenceContainers(parsed, displayRel, isWaiversFile) {
  const containers = [];
  const parseErrors = [];

  if (Array.isArray(parsed)) {
    if (!isWaiversFile) {
      parseErrors.push({ source: displayRel, entry: "root", path: displayRel, reason: "Expected JSON object in scores.json." });
      return { containers, parseErrors };
    }
    parsed.forEach((w, idx) => {
      if (!isPlainObj(w)) {
        parseErrors.push({ source: displayRel, entry: `waivers[${idx}]`, path: displayRel, reason: "Waiver entry must be an object." });
      } else if (w.evidence !== undefined && w.evidence !== null) {
        containers.push({ label: String(w.id || w.ruleId || `waivers[${idx}]`), evidence: w.evidence });
      }
    });
    return { containers, parseErrors };
  }

  if (!isPlainObj(parsed)) {
    parseErrors.push({ source: displayRel, entry: "root", path: displayRel, reason: "Expected JSON object or waiver array." });
    return { containers, parseErrors };
  }

  let matchedKnownShape = false;
  if (Object.prototype.hasOwnProperty.call(parsed, "waivers")) {
    matchedKnownShape = true;
    if (parsed.waivers !== undefined && parsed.waivers !== null) {
      if (!Array.isArray(parsed.waivers)) {
        parseErrors.push({ source: displayRel, entry: "waivers", path: displayRel, reason: "Field 'waivers' must be an array." });
      } else {
        parsed.waivers.forEach((w, idx) => {
          if (!isPlainObj(w)) {
            parseErrors.push({ source: displayRel, entry: `waivers[${idx}]`, path: displayRel, reason: "Waiver entry must be an object." });
          } else if (w.evidence !== undefined && w.evidence !== null) {
            containers.push({ label: String(w.id || w.ruleId || `waivers[${idx}]`), evidence: w.evidence });
          }
        });
      }
    }
  }

  if (Object.prototype.hasOwnProperty.call(parsed, "na_justifications")) {
    matchedKnownShape = true;
    if (parsed.na_justifications !== undefined && parsed.na_justifications !== null) {
      if (!isPlainObj(parsed.na_justifications)) {
        parseErrors.push({
          source: displayRel,
          entry: "na_justifications",
          path: displayRel,
          reason: "Field 'na_justifications' must be an object.",
        });
      } else {
        for (const [cid, nj] of Object.entries(parsed.na_justifications)) {
          if (!isPlainObj(nj)) {
            parseErrors.push({
              source: displayRel,
              entry: `na_justifications.${cid}`,
              path: displayRel,
              reason: `na_justifications.${cid} must be an object.`,
            });
          } else if (nj.evidence !== undefined && nj.evidence !== null) {
            containers.push({ label: `na_justifications.${cid}`, evidence: nj.evidence });
          }
        }
      }
    }
  }

  if (Object.prototype.hasOwnProperty.call(parsed, "evidence") && parsed.evidence !== undefined && parsed.evidence !== null) {
    matchedKnownShape = true;
    containers.push({ label: "evidence", evidence: parsed.evidence });
  }

  if (isWaiversFile && !matchedKnownShape) {
    for (const [k, val] of Object.entries(parsed)) {
      if (isPlainObj(val) && val.evidence !== undefined && val.evidence !== null) {
        containers.push({ label: k, evidence: val.evidence });
      }
    }
  }

  return { containers, parseErrors };
}

function validateReceiptParent(root, rootReal, absFilePath, isWithinRoot) {
  const ciFs = process.platform === "darwin" || process.platform === "win32";
  const samePath = (a, b) => (ciFs ? a.toLowerCase() === b.toLowerCase() : a === b);
  const absRoot = resolve(root);
  let cur = dirname(absFilePath);
  while (true) {
    const check = isSymlinkContained(rootReal, cur, isWithinRoot);
    if (check.exists) {
      if (!check.valid) return check.reason || "Invalid parent directory.";
      if (!check.isDir) {
        const rawRel = relative(absRoot, cur).replace(/\\/g, "/");
        let parentDisplay = rawRel;
        if (rawRel === ".." || rawRel.startsWith("../") || isAbsolute(rawRel)) {
          const curReal = safeRealpath(cur);
          const realRel = relative(rootReal, curReal).replace(/\\/g, "/");
          if (realRel === "" || (realRel !== ".." && !realRel.startsWith("../") && !isAbsolute(realRel))) {
            parentDisplay = realRel;
          } else if (ciFs) {
            const ciRel = relative(rootReal.toLowerCase(), curReal.toLowerCase()).replace(/\\/g, "/");
            if (ciRel === "" || (ciRel !== ".." && !ciRel.startsWith("../") && !isAbsolute(ciRel))) {
              const rootPref = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
              parentDisplay = curReal.length >= rootPref.length ? curReal.slice(rootPref.length).replace(/\\/g, "/") : "";
            }
          }
        }
        return `Parent path is not a directory: ${parentDisplay || "."}`;
      }
      return null;
    }
    if (samePath(cur, rootReal) || samePath(cur, absRoot)) return null;
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function collectReceiptCandidates(root, rootReal, scopedRoot, cleanScope, options, isWithinRoot) {
  const candidates = [];
  const byKey = new Map();
  const ci = process.platform === "darwin" || process.platform === "win32";
  const addCandidate = (absPath, displayRel, isWaiversFile, isExplicit = false) => {
    const canon = canonicalizePathWithAncestor(absPath);
    const key = ci ? canon.toLowerCase() : canon;
    const existing = byKey.get(key);
    if (existing) {
      if (isExplicit) existing.isExplicit = true;
      return;
    }
    const entry = { absPath, displayRel, isWaiversFile, isExplicit };
    byKey.set(key, entry);
    candidates.push(entry);
  };
  const displayRelFor = (absPath, canonPath, fallbackName) => {
    const rawRel = relative(root, absPath).replace(/\\/g, "/");
    if (rawRel && rawRel !== ".." && !rawRel.startsWith("../") && !isAbsolute(rawRel)) return rawRel;
    const realRel = relative(rootReal, canonPath).replace(/\\/g, "/");
    if (realRel && realRel !== ".." && !realRel.startsWith("../") && !isAbsolute(realRel)) return realRel;
    return rawRel || fallbackName;
  };

  addCandidate(join(root, ".dsaf/waivers.json"), ".dsaf/waivers.json", true, false);
  if (cleanScope) {
    addCandidate(join(scopedRoot, ".dsaf/waivers.json"), `${cleanScope}/.dsaf/waivers.json`, true, false);
  }
  addCandidate(join(root, "scores.json"), "scores.json", false, false);
  if (cleanScope) {
    addCandidate(join(scopedRoot, "scores.json"), `${cleanScope}/scores.json`, false, false);
  }
  if (typeof options.waiversPath === "string" && options.waiversPath.trim()) {
    const absW = resolve(root, options.waiversPath.trim());
    const canonW = canonicalizePathWithAncestor(absW);
    if (!isWithinRoot(canonW)) throw new Error(`Waivers path escapes target root: ${options.waiversPath}`);
    addCandidate(absW, displayRelFor(absW, canonW, "waivers.json"), true, true);
  }
  if (typeof options.scoresPath === "string" && options.scoresPath.trim()) {
    const absS = resolve(root, options.scoresPath.trim());
    const canonS = canonicalizePathWithAncestor(absS);
    if (!isWithinRoot(canonS)) throw new Error(`Scores path escapes target root: ${options.scoresPath}`);
    addCandidate(absS, displayRelFor(absS, canonS, "scores.json"), false, true);
  }
  return candidates;
}

function inspectEvidenceReceipts(root, scopedRoot, cleanScope, options, rootReal, isWithinRoot) {
  let checked = 0;
  const checkedEntries = [];
  const changed = [];
  const missing = [];
  const malformed = [];
  const sourcesRead = [];

  const dsafDirCheck = isSymlinkContained(rootReal, join(root, ".dsaf"), isWithinRoot);
  const dsafDirUnsafe = dsafDirCheck.exists && (!dsafDirCheck.valid || !dsafDirCheck.isDir);
  if (dsafDirCheck.exists && !dsafDirCheck.valid) {
    malformed.push({ source: ".dsaf", entry: ".dsaf", path: ".dsaf", reason: dsafDirCheck.reason });
  }
  let scopedDsafDirUnsafe = false;
  if (cleanScope) {
    const scopedDsafCheck = isSymlinkContained(rootReal, join(scopedRoot, ".dsaf"), isWithinRoot);
    scopedDsafDirUnsafe = scopedDsafCheck.exists && (!scopedDsafCheck.valid || !scopedDsafCheck.isDir);
    if (scopedDsafCheck.exists && !scopedDsafCheck.valid) {
      malformed.push({
        source: `${cleanScope}/.dsaf`,
        entry: `${cleanScope}/.dsaf`,
        path: `${cleanScope}/.dsaf`,
        reason: scopedDsafCheck.reason,
      });
    }
  }

  const candidates = collectReceiptCandidates(root, rootReal, scopedRoot, cleanScope, options, isWithinRoot);
  for (const cand of candidates) {
    if (
      !cand.isExplicit &&
      ((cand.displayRel === ".dsaf/waivers.json" && dsafDirUnsafe) ||
        (cleanScope && cand.displayRel === `${cleanScope}/.dsaf/waivers.json` && scopedDsafDirUnsafe))
    ) {
      continue;
    }
    const parentReason = validateReceiptParent(root, rootReal, cand.absPath, isWithinRoot);
    if (parentReason) {
      malformed.push({ source: cand.displayRel, entry: "parent", path: cand.displayRel, reason: parentReason });
      continue;
    }
    const fileCheck = isSymlinkContained(rootReal, cand.absPath, isWithinRoot);
    if (!fileCheck.exists) continue;
    if (!fileCheck.valid) {
      malformed.push({ source: cand.displayRel, entry: "file", path: cand.displayRel, reason: fileCheck.reason });
      continue;
    }
    if (!fileCheck.isFile) {
      malformed.push({ source: cand.displayRel, entry: "file", path: cand.displayRel, reason: "Expected regular JSON file." });
      continue;
    }

    let parsed;
    try {
      const fst = statSync(cand.absPath);
      if (fst.size > 5_000_000) {
        malformed.push({
          source: cand.displayRel,
          entry: "json",
          path: cand.displayRel,
          reason: `Exceeds 5 MB receipt file limit (${fst.size} bytes).`,
        });
        continue;
      }
      const decoded = decodeSourceBytes(readFileSync(cand.absPath));
      if (decoded === null) {
        malformed.push({
          source: cand.displayRel,
          entry: "json",
          path: cand.displayRel,
          reason: "Invalid JSON: binary or unsupported text encoding.",
        });
        continue;
      }
      parsed = JSON.parse(decoded.replace(/^\uFEFF/, ""));
    } catch (err) {
      malformed.push({
        source: cand.displayRel,
        entry: "json",
        path: cand.displayRel,
        reason: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    sourcesRead.push(cand.displayRel);
    const { containers, parseErrors } = extractEvidenceContainers(parsed, cand.displayRel, cand.isWaiversFile);
    malformed.push(...parseErrors);

    for (const c of containers) {
      if (!isPlainObj(c.evidence)) {
        malformed.push({
          source: cand.displayRel,
          entry: c.label,
          path: cand.displayRel,
          reason: "Field 'evidence' must be an object mapping relative paths to SHA-256 receipts.",
        });
        continue;
      }
      const res = verifyReceiptMap(root, c.evidence);
      checked += res.checked;
      for (const relKey of Object.keys(c.evidence)) checkedEntries.push({ source: cand.displayRel, path: relKey });
      for (const item of res.changed) changed.push({ source: cand.displayRel, entry: c.label, ...item });
      for (const item of res.missing) missing.push({ source: cand.displayRel, entry: c.label, ...item });
      for (const item of res.malformed) malformed.push({ source: cand.displayRel, entry: c.label, ...item });
    }
  }

  return { checked, checkedEntries, changed, missing, malformed, sourcesRead };
}

/**
 * Compute refreshed SHA-256 evidence receipts read-only without mutating files on disk.
 */
export function refreshReceipts(targetDir = ".", options = {}) {
  if (typeof targetDir !== "string" || targetDir.trim().length === 0) {
    throw new Error("Target directory must be a non-empty path.");
  }
  const root = resolve(targetDir);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error(`Target directory not found: ${root}`);
  }
  const { cleanScope, scopedRoot } = resolveDoctorScope(root, options.scope);
  const currentVersion = options.version || DOCTOR_VERSION;
  const rootReal = safeRealpath(root);
  const isWithinRoot = withinRootFn(rootReal);

  const dsafDirCheck = isSymlinkContained(rootReal, join(root, ".dsaf"), isWithinRoot);
  const dsafDirUnsafe = dsafDirCheck.exists && (!dsafDirCheck.valid || !dsafDirCheck.isDir);
  if (dsafDirCheck.exists && !dsafDirCheck.valid) {
    throw new Error(`.dsaf: ${dsafDirCheck.reason}`);
  }
  let scopedDsafDirUnsafe = false;
  if (cleanScope) {
    const scopedDsafCheck = isSymlinkContained(rootReal, join(scopedRoot, ".dsaf"), isWithinRoot);
    scopedDsafDirUnsafe = scopedDsafCheck.exists && (!scopedDsafCheck.valid || !scopedDsafCheck.isDir);
    if (scopedDsafCheck.exists && !scopedDsafCheck.valid) {
      throw new Error(`${cleanScope}/.dsaf: ${scopedDsafCheck.reason}`);
    }
  }

  const candidates = collectReceiptCandidates(root, rootReal, scopedRoot, cleanScope, options, isWithinRoot);
  let refreshedCount = 0;
  let unchangedCount = 0;
  const missingFiles = [];
  const refreshedWaivers = [];
  let refreshedNaJustifications = null;
  let refreshedTopEvidence = null;
  const sources = [];

  const refreshEvidenceMap = (evidenceMap, sourceRel, label) => {
    if (!isPlainObj(evidenceMap)) {
      throw new Error(`${sourceRel} (${label}): 'evidence' must be a plain object.`);
    }
    const nextMap = Object.create(null);
    const badReceiptKeys = new Set(["__proto__", "constructor", "prototype"]);
    for (const [relPath, oldReceipt] of Object.entries(evidenceMap)) {
      if (badReceiptKeys.has(relPath)) continue;
      const fresh = computeFileReceipt(root, relPath);
      if (fresh === null) {
        missingFiles.push({ source: sourceRel, entry: label, path: relPath });
        nextMap[relPath] = oldReceipt;
      } else {
        const normOld = typeof oldReceipt === "string" ? oldReceipt.trim().toLowerCase() : "";
        if (normOld !== fresh) refreshedCount++;
        else unchangedCount++;
        nextMap[relPath] = fresh;
      }
    }
    return nextMap;
  };

  for (const cand of candidates) {
    if (
      !cand.isExplicit &&
      ((cand.displayRel === ".dsaf/waivers.json" && dsafDirUnsafe) ||
        (cleanScope && cand.displayRel === `${cleanScope}/.dsaf/waivers.json` && scopedDsafDirUnsafe))
    ) {
      continue;
    }
    const parentReason = validateReceiptParent(root, rootReal, cand.absPath, isWithinRoot);
    if (parentReason) {
      throw new Error(`${cand.displayRel}: ${parentReason}`);
    }
    const fileCheck = isSymlinkContained(rootReal, cand.absPath, isWithinRoot);
    if (!fileCheck.exists) continue;
    if (!fileCheck.valid) {
      throw new Error(`${cand.displayRel}: ${fileCheck.reason}`);
    }
    if (!fileCheck.isFile) {
      throw new Error(`${cand.displayRel}: expected regular JSON file.`);
    }

    let fst;
    try {
      fst = statSync(cand.absPath);
    } catch (err) {
      throw new Error(`${cand.displayRel}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (fst.size > 5_000_000) {
      throw new Error(`${cand.displayRel}: exceeds 5 MB receipt file limit (${fst.size} bytes).`);
    }
    let parsed;
    try {
      const decoded = decodeSourceBytes(readFileSync(cand.absPath));
      if (decoded === null) {
        throw new Error("binary or unsupported text encoding");
      }
      parsed = JSON.parse(decoded.replace(/^\uFEFF/, ""));
    } catch (err) {
      throw new Error(`Invalid JSON in ${cand.displayRel}: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (Array.isArray(parsed)) {
      if (!cand.isWaiversFile) throw new Error(`${cand.displayRel}: expected JSON object.`);
      const nextArr = parsed.map((w, idx) => {
        if (!isPlainObj(w)) throw new Error(`${cand.displayRel}: waivers[${idx}] must be an object.`);
        const nextW = { ...w };
        if (w.evidence !== undefined && w.evidence !== null) {
          nextW.evidence = refreshEvidenceMap(w.evidence, cand.displayRel, String(w.id || w.ruleId || `waivers[${idx}]`));
        }
        refreshedWaivers.push(nextW);
        return nextW;
      });
      sources.push({ source: cand.displayRel, data: nextArr });
      continue;
    }

    if (!isPlainObj(parsed)) {
      throw new Error(`${cand.displayRel}: expected JSON object or array.`);
    }

    const DANGEROUS_OBJ_KEYS = new Set(["__proto__", "prototype", "constructor"]);
    const nextObj = Object.create(null);
    for (const [pk, pv] of Object.entries(parsed)) {
      if (!DANGEROUS_OBJ_KEYS.has(pk)) nextObj[pk] = pv;
    }
    let matchedKnown = false;
    if (Object.prototype.hasOwnProperty.call(parsed, "waivers") && parsed.waivers !== undefined && parsed.waivers !== null) {
      matchedKnown = true;
      if (!Array.isArray(parsed.waivers)) throw new Error(`${cand.displayRel}: 'waivers' must be an array.`);
      nextObj.waivers = parsed.waivers.map((w, idx) => {
        if (!isPlainObj(w)) throw new Error(`${cand.displayRel}: waivers[${idx}] must be an object.`);
        const nextW = { ...w };
        if (w.evidence !== undefined && w.evidence !== null) {
          nextW.evidence = refreshEvidenceMap(w.evidence, cand.displayRel, String(w.id || w.ruleId || `waivers[${idx}]`));
        }
        refreshedWaivers.push(nextW);
        return nextW;
      });
    }
    if (
      Object.prototype.hasOwnProperty.call(parsed, "na_justifications") &&
      parsed.na_justifications !== undefined &&
      parsed.na_justifications !== null
    ) {
      matchedKnown = true;
      if (!isPlainObj(parsed.na_justifications)) {
        throw new Error(`${cand.displayRel}: 'na_justifications' must be an object.`);
      }
      const nextNa = Object.create(null);
      for (const [cid, nj] of Object.entries(parsed.na_justifications)) {
        if (DANGEROUS_OBJ_KEYS.has(cid)) continue;
        if (!isPlainObj(nj)) throw new Error(`${cand.displayRel}: na_justifications.${cid} must be an object.`);
        const nextEntry = { ...nj };
        if (nj.evidence !== undefined && nj.evidence !== null) {
          nextEntry.evidence = refreshEvidenceMap(nj.evidence, cand.displayRel, `na_justifications.${cid}`);
        }
        nextNa[cid] = nextEntry;
      }
      nextObj.na_justifications = nextNa;
      refreshedNaJustifications = { ...(refreshedNaJustifications || {}), ...nextNa };
    }
    if (Object.prototype.hasOwnProperty.call(parsed, "evidence") && parsed.evidence !== undefined && parsed.evidence !== null) {
      matchedKnown = true;
      nextObj.evidence = refreshEvidenceMap(parsed.evidence, cand.displayRel, "evidence");
      refreshedTopEvidence = { ...(refreshedTopEvidence || {}), ...nextObj.evidence };
    }
    if (cand.isWaiversFile && !matchedKnown) {
      for (const [k, val] of Object.entries(parsed)) {
        if (DANGEROUS_OBJ_KEYS.has(k)) continue;
        if (isPlainObj(val) && val.evidence !== undefined && val.evidence !== null) {
          const nextEntry = { ...val, evidence: refreshEvidenceMap(val.evidence, cand.displayRel, k) };
          nextObj[k] = nextEntry;
          refreshedWaivers.push({ id: k, ...nextEntry });
        }
      }
    }
    sources.push({ source: cand.displayRel, data: nextObj });
  }

  return {
    schema: "dsaf-receipts-refresh/1",
    version: currentVersion,
    readOnly: true,
    applied: false,
    refreshedCount,
    unchangedCount,
    missingFiles,
    waivers: refreshedWaivers,
    ...(refreshedNaJustifications ? { na_justifications: refreshedNaJustifications } : {}),
    ...(refreshedTopEvidence ? { evidence: refreshedTopEvidence } : {}),
    sources,
  };
}

const CMD_TARGET_SRC = String.raw`(@cyberskill\/dsaf@[^\s"'\`\\/]+|dsaf-hook\.mjs|dsaf(?:\.(?:mjs|cjs|cmd|ps1|bat))?)`;
const CMD_SEP_ESC_SRC = String.raw`(?:\\\\(?:\\r)?\\n|\\[nrt]|\\\r?\n|\s)+`;
const CMD_TAIL_ESC_SRC = String.raw`(?:(?:\\*"){1,2}|''|\\*['` + "`" + String.raw`]|\\(?=\r?\n))?${CMD_SEP_ESC_SRC}(?:--${CMD_SEP_ESC_SRC})?`;
const CMD_SEP_PLAIN_SRC = String.raw`(?:\\\r?\n|\s)+`;
const CMD_TAIL_PLAIN_SRC = String.raw`(?:(?:\\*"){1,2}|''|\\*['` + "`" + String.raw`]|\\(?=\r?\n))?${CMD_SEP_PLAIN_SRC}(?:--${CMD_SEP_PLAIN_SRC})?`;
const CI_GATE_CMD_ESC_RE = new RegExp(
  `${CMD_TARGET_SRC}${CMD_TAIL_ESC_SRC}(?:audit|check|tokens|hook|doctor|runtime|diff|figma-diff|scorecard)\\b`,
  "gi"
);
const CI_GATE_CMD_PLAIN_RE = new RegExp(
  `${CMD_TARGET_SRC}${CMD_TAIL_PLAIN_SRC}(?:audit|check|tokens|hook|doctor|runtime|diff|figma-diff|scorecard)\\b`,
  "gi"
);

function isOddBackslashControlBoundary(text, idx) {
  if (idx < 2 || text[idx - 2] !== "\\") return false;
  const prev = text[idx - 1];
  if (prev !== "n" && prev !== "r" && prev !== "t") return false;
  let bs = 0;
  for (let k = idx - 2; k >= 0 && text[k] === "\\"; k--) bs++;
  return bs % 2 === 1;
}

function hasValidDsafCommandPrefix(text, idx, isPkgSpec, allowBackslashControl = true, isHookScript = false, isSingleToken = false) {
  if (idx === 0) return true;
  const prev = text[idx - 1];
  const isCmdBoundaryChar = (ch) => /[\s"'`;|&<>()]/.test(ch);
  if (isPkgSpec) {
    if (isCmdBoundaryChar(prev)) return true;
    return allowBackslashControl && isOddBackslashControlBoundary(text, idx);
  }
  if (prev !== "/" && prev !== "\\") {
    if (isCmdBoundaryChar(prev)) return true;
    return allowBackslashControl && isOddBackslashControlBoundary(text, idx);
  }

  let rawSegs;
  if (isSingleToken) {
    const prefix = text.slice(0, idx);
    rawSegs = prefix.split(/[/\\]+/).filter((s) => s.length > 0);
    if (rawSegs.length === 0 || rawSegs.length > 64) return false;
  } else {
    let tokEnd = idx;
    while (tokEnd < text.length && /[A-Za-z0-9_.-]/.test(text[tokEnd])) tokEnd++;
    let closeQuote = null;
    let closeBs = 0;
    if (tokEnd < text.length) {
      let bs = 0;
      while (tokEnd + bs < text.length && text[tokEnd + bs] === "\\") bs++;
      const qch = tokEnd + bs < text.length ? text[tokEnd + bs] : "";
      if (qch === '"') {
        if (bs === 0 || bs % 2 === 1) {
          closeQuote = bs === 0 && text[tokEnd + 1] === '"' ? '""' : '"';
          closeBs = bs;
        }
      } else if (bs === 0 && (qch === "'" || qch === "`")) {
        closeQuote = qch === "'" && text[tokEnd + 1] === "'" ? "''" : qch;
      }
    }

    const isEscapedAt = (p) => {
      let bs = 0;
      for (let k = p - 1; k >= 0 && text[k] === "\\"; k--) bs++;
      return bs % 2 === 1;
    };

    const isOpeningQuoteAt = (qIdx, qChar, qBs) => {
      const lineStart = Math.max(0, text.lastIndexOf("\n", qIdx - 1) + 1);
      let p = lineStart;
      let inYamlSq = false;
      if (allowBackslashControl) {
        if (lineStart === 0 && text[0] === '"') p = 1;
      } else {
        const lineHead = text.slice(lineStart, qIdx);
        const yamlSqM = /^[ \t]*(?:(?:-[ \t]+)+(?:[^'"#\n]*?:[ \t]+)?|[^'"#\n]*?:[ \t]+)'(?!')/.exec(lineHead);
        if (yamlSqM) {
          p = lineStart + yamlSqM[0].length;
          inYamlSq = true;
        }
      }
      const stack = [];
      while (p <= qIdx) {
        const c = text[p];
        if (c === "\\") {
          let bs = 0;
          while (p + bs <= qIdx && text[p + bs] === "\\") bs++;
          const after = p + bs <= qIdx ? text[p + bs] : "";
          if (after === '"') {
            const hitTarget = p + bs === qIdx;
            if (allowBackslashControl) {
              if (bs % 2 === 1) {
                const top = stack[stack.length - 1];
                if (top && top.ch === '"' && top.bs === bs) {
                  stack.pop();
                  if (hitTarget) return false;
                } else {
                  stack.push({ ch: '"', bs });
                  if (hitTarget) return true;
                }
              }
            } else {
              const effBs = bs % 2 === 1 ? bs : 0;
              const top = stack[stack.length - 1];
              if (top && top.ch === '"' && top.bs === effBs) {
                stack.pop();
                if (hitTarget) return false;
              } else {
                stack.push({ ch: '"', bs: effBs });
                if (hitTarget) return true;
              }
            }
            p += bs + 1;
            continue;
          }
          if (allowBackslashControl && (after === "n" || after === "r" || after === "t") && bs % 2 === 1) {
            p += bs + 1;
            continue;
          }
          if (!allowBackslashControl && stack.length > 0 && stack[stack.length - 1].ch === "'") {
            p += bs;
            continue;
          }
          p += bs + (p + bs <= qIdx ? 1 : 0);
          continue;
        }
        if (inYamlSq && c === "'" && p + 1 <= qIdx && text[p + 1] === "'") {
          const top = stack[stack.length - 1];
          const hitTarget = p === qIdx || p + 1 === qIdx;
          if (!top) {
            stack.push({ ch: "'", bs: 0 });
            if (hitTarget) return true;
          } else if (top.ch === "'" && top.bs === 0) {
            stack.pop();
            if (hitTarget) return false;
          } else if (hitTarget) {
            return true;
          }
          p += 2;
          continue;
        }
        if (c === '"' || c === "'" || c === "`") {
          const top = stack[stack.length - 1];
          const hitTarget = p === qIdx;
          if (!top) {
            stack.push({ ch: c, bs: 0 });
            if (hitTarget) return true;
          } else if (top.ch === c && top.bs === 0) {
            stack.pop();
            if (hitTarget) return false;
          } else if (top.ch === '"' && c === "`") {
            stack.push({ ch: c, bs: 0 });
            if (hitTarget) return true;
          } else if (hitTarget) {
            return true;
          }
          p++;
          continue;
        }
        p++;
      }
      return true;
    };

    const segs = [];
    let pos = idx;
    let inOuterQuote = Boolean(closeQuote);
    let innerQuote = null;
    let innerQuoteBs = 0;
    while (pos > 0 && segs.length < 64) {
      let sepCount = 0;
      while (pos > 0 && (text[pos - 1] === "/" || text[pos - 1] === "\\")) {
        pos--;
        sepCount++;
      }
      if (sepCount === 0) break;
      const segParts = [];
      let stopAll = false;
      while (pos > 0) {
        const ch = text[pos - 1];
        if (ch === "/" || ch === "\\") {
          if (innerQuote) {
            segParts.push(ch);
            pos--;
            continue;
          }
          if (ch === "\\" && allowBackslashControl && !inOuterQuote && segParts.length > 0) {
            const tailCh = segParts[segParts.length - 1];
            if (tailCh === "n" || tailCh === "r" || tailCh === "t") {
              let bs = 0;
              for (let k = pos - 1; k >= 0 && text[k] === "\\"; k--) bs++;
              const rest = segParts.slice(0, -1).reverse().join("");
              if (
                bs % 2 === 1 &&
                rest.length > 0 &&
                (rest[0] === "@" || rest === ".pnpm" || rest === ".bin" || rest === "node_modules" || rest === "." || rest === ".." || rest === "dsaf" || rest === "bin")
              ) {
                segParts.pop();
                stopAll = true;
              }
            }
          }
          break;
        }
        if (inOuterQuote) {
          if (ch === "\n" || ch === "\r") {
            inOuterQuote = false;
            stopAll = true;
            break;
          }
          if (closeQuote === '""') {
            if (ch === '"' && pos >= 2 && text[pos - 2] === '"' && !isEscapedAt(pos - 2)) {
              inOuterQuote = false;
              pos -= 2;
              continue;
            }
          } else if (closeQuote === "''") {
            if (ch === "'" && pos >= 2 && text[pos - 2] === "'") {
              inOuterQuote = false;
              pos -= 2;
              continue;
            }
          } else if (ch === closeQuote) {
            let bs = 0;
            for (let k = pos - 2; k >= 0 && text[k] === "\\"; k--) bs++;
            if (bs === closeBs) {
              inOuterQuote = false;
              pos = pos - 1 - bs;
              continue;
            }
          }
          segParts.push(ch);
          pos--;
          continue;
        }
        if (innerQuote) {
          if (ch === "\n" || ch === "\r") {
            innerQuote = null;
            stopAll = true;
            break;
          }
          if (ch === innerQuote) {
            let bs = 0;
            for (let k = pos - 2; k >= 0 && text[k] === "\\"; k--) bs++;
            if (bs === innerQuoteBs) {
              innerQuote = null;
              pos = pos - 1 - bs;
              continue;
            }
          }
          segParts.push(ch);
          pos--;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") {
          let bs = 0;
          for (let k = pos - 2; k >= 0 && text[k] === "\\"; k--) bs++;
          const isQuoteChar = ch === '"' ? bs === 0 || bs % 2 === 1 : bs === 0;
          if (isQuoteChar) {
            const qIdx = pos - 1;
            const qLeft = qIdx - bs;
            const beforeQ = qLeft > 0 ? text[qLeft - 1] : "";
            if ((qLeft === 0 || /[\s;|&<>(:,\[{]/.test(beforeQ)) && isOpeningQuoteAt(qIdx, ch, bs)) {
              stopAll = true;
              break;
            }
            innerQuote = ch;
            innerQuoteBs = bs;
            pos = qLeft;
            continue;
          }
        }
        if (ch === "\n" || ch === "\r") {
          stopAll = true;
          break;
        }
        if (ch === " " || ch === "\t") {
          if (ch === " " && !allowBackslashControl && isEscapedAt(pos - 1)) {
            segParts.push(" ", "\\");
            pos -= 2;
            continue;
          }
          stopAll = true;
          break;
        }
        if ((ch === ";" || ch === "|" || ch === "&" || ch === "<" || ch === ">") && !isEscapedAt(pos - 1)) {
          stopAll = true;
          break;
        }
        if (ch === "(" && !isEscapedAt(pos - 1) && (pos - 1 === 0 || /[\s;|&<>(]/.test(text[pos - 2]))) {
          stopAll = true;
          break;
        }
        segParts.push(ch);
        pos--;
      }
      const seg = segParts.reverse().join("");
      if (seg) {
        segs.push(seg);
      } else if (stopAll || pos === 0 || (text[pos - 1] !== "/" && text[pos - 1] !== "\\")) {
        break;
      }
      if (stopAll || pos === 0 || (text[pos - 1] !== "/" && text[pos - 1] !== "\\")) break;
    }
    if (segs.length === 0) return false;
    if (segs.length >= 64 && pos > 0 && (text[pos - 1] === "/" || text[pos - 1] === "\\")) return false;
    rawSegs = segs.reverse();
  }
  const norm = [];
  let escapedRoot = false;
  let poppedNodeModules = false;
  for (const s of rawSegs) {
    if (s === ".") continue;
    if (s === "..") {
      if (norm.length > 0 && norm[norm.length - 1] !== "..") {
        const popped = norm.pop();
        if (popped.toLowerCase() === "node_modules") poppedNodeModules = true;
      } else {
        escapedRoot = true;
        norm.push("..");
      }
      continue;
    }
    norm.push(s);
  }
  if (escapedRoot || poppedNodeModules || norm.includes("..")) return false;

  let lastNmIdx = -1;
  for (let i = norm.length - 1; i >= 0; i--) {
    if (norm[i].toLowerCase() === "node_modules") {
      lastNmIdx = i;
      break;
    }
  }
  if (lastNmIdx !== -1) {
    const afterNm = norm.slice(lastNmIdx + 1);
    if (afterNm.length === 0) return false;
    const pkg0 = afterNm[0];
    const pkg0Low = pkg0.toLowerCase();
    if (pkg0Low === ".bin") {
      if (afterNm.length !== 1) return false;
      const prefix = norm.slice(0, lastNmIdx);
      let lastPnpmIdx = -1;
      for (let i = prefix.length - 1; i >= 0; i--) {
        if (prefix[i].toLowerCase() === ".pnpm") {
          lastPnpmIdx = i;
          break;
        }
      }
      if (lastPnpmIdx !== -1) {
        if (lastPnpmIdx !== prefix.length - 2) return false;
        const pnpmEntry = (prefix[lastPnpmIdx + 1] || "").toLowerCase();
        if (!pnpmEntry.startsWith("@cyberskill+dsaf@") && !pnpmEntry.startsWith("dsaf@")) return false;
        const beforePnpm =
          lastPnpmIdx > 0 && prefix[lastPnpmIdx - 1].toLowerCase() === "node_modules"
            ? prefix.slice(0, lastPnpmIdx - 1)
            : prefix.slice(0, lastPnpmIdx);
        return !beforePnpm.some((s) => s.toLowerCase() === "node_modules");
      }
      return !prefix.some((s) => s.toLowerCase() === "node_modules");
    }
    if (pkg0.startsWith("@")) {
      return afterNm.length >= 2 && pkg0Low === "@cyberskill" && afterNm[1].toLowerCase() === "dsaf";
    }
    return pkg0Low === "dsaf";
  }

  for (let i = 0; i < norm.length; i++) {
    if (norm[i].toLowerCase() === ".pnpm") {
      const pnpmEntry = (norm[i + 1] || "").toLowerCase();
      if (!pnpmEntry.startsWith("@cyberskill+dsaf@") && !pnpmEntry.startsWith("dsaf@")) return false;
    }
  }

  const lastLow = norm.length > 0 ? norm[norm.length - 1].toLowerCase() : "";
  let trimmed = lastLow === "bin" || lastLow === ".bin" ? norm.slice(0, -1) : norm;
  if (isHookScript) {
    if (norm.length >= 2 && norm[norm.length - 2].toLowerCase() === "skill" && lastLow === "scripts") {
      trimmed = norm.slice(0, -2);
    } else if (lastLow === "scripts") {
      trimmed = norm.slice(0, -1);
    }
  }
  if (trimmed.length === 0) return true;
  const parentLow = trimmed[trimmed.length - 1].toLowerCase();
  if (parentLow === "@cyberskill") {
    return trimmed.length === 1 && trimmed.length === norm.length;
  }
  if (parentLow === "dsaf") {
    const hasAt = trimmed.some((s) => s.startsWith("@") || s.includes("@"));
    if (hasAt) {
      return trimmed.length === 2 && trimmed[0].toLowerCase() === "@cyberskill";
    }
    return trimmed.length === 1 && parentLow === "dsaf";
  }
  return false;
}

const HOOK_DANGEROUS_OBJ_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const DOCTOR_HOOK_PKG_RUNNERS = new Set([
  "npx", "pnpx", "bunx", "npm", "pnpm", "yarn", "bun", "deno", "corepack",
  "dlx", "volta", "mise", "asdf", "fnm", "nvm", "command", "exec", "nohup",
  "nice", "time", "sudo", "doas", "dotenv", "dotenvx", "direnv",
]);
const DOCTOR_HOOK_SCRIPT_RUNNERS = new Set([
  "node", "nodejs", "bun", "deno", "tsx", "npx", "npm", "pnpm", "yarn",
  "pnpx", "bunx", "command", "exec", "nohup", "nice", "time",
  "sudo", "doas", "dotenv", "dotenvx", "direnv",
]);

function extractHookCommandStrings(parsed) {
  const cmds = [];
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
      cmds.push(node.command);
    }
    for (const [k, v] of Object.entries(node)) {
      if (HOOK_DANGEROUS_OBJ_KEYS.has(k) || k === "command") continue;
      if (v && typeof v === "object") stack.push(v);
    }
  }
  return cmds;
}

function isValidDoctorHookCommand(command) {
  if (typeof command !== "string" || !command.trim()) return false;
  return walkParsedDsafHookCommands(command, (words, ci) => {
    if (matchDsafHookPkgTargets(words, ci).length > 0) return true;
    const headBase = words[ci].val.replace(/^.*[/\\]/, "").toLowerCase();
    const isPkgRunner = DOCTOR_HOOK_PKG_RUNNERS.has(headBase);
    for (let wi = ci; wi < words.length; wi++) {
      const w = words[wi];
      const next1 = words[wi + 1];
      const next2 = words[wi + 2];
      const hasHookArg =
        (next1 && !next1.unquotedBackslash && next1.val === "hook") ||
        (next1 && !next1.unquotedBackslash && next1.val === "--" && next2 && !next2.unquotedBackslash && next2.val === "hook");
      const candidate = w.unquotedBackslash && (process.platform === "win32" || !w.raw.includes("/")) ? w.raw : w.val;
      if (!candidate || /[\s\r\n]/.test(candidate)) continue;
      const hookScriptM = /(?:^|[\\/])(dsaf-hook\.mjs)$/i.exec(candidate);
      if (hookScriptM) {
        if (
          (wi === ci || DOCTOR_HOOK_SCRIPT_RUNNERS.has(headBase)) &&
          hasValidDsafCommandPrefix(candidate, candidate.length - hookScriptM[1].length, false, false, true, true)
        ) {
          return true;
        }
        continue;
      }
      const binM = /(?:^|[\\/])(dsaf(?:\.(?:mjs|cjs|cmd|ps1|bat))?)$/i.exec(candidate);
      if (binM && hasHookArg && (wi === ci || (DOCTOR_HOOK_SCRIPT_RUNNERS.has(headBase) && !(isPkgRunner && wi > ci && candidate === binM[1])))) {
        if (hasValidDsafCommandPrefix(candidate, candidate.length - binM[1].length, false, false, false, true)) {
          return true;
        }
      }
    }
    return false;
  });
}

function hasMatchingDsafCommand(text, cmdRe, allowBackslashControl = true) {
  if (!text) return false;
  cmdRe.lastIndex = 0;
  let m;
  while ((m = cmdRe.exec(text)) !== null) {
    const target = m[1].toLowerCase();
    if (hasValidDsafCommandPrefix(text, m.index, target.startsWith("@"), allowBackslashControl, target === "dsaf-hook.mjs")) {
      return true;
    }
  }
  return false;
}

function splitYamlDoubleQuotedScalars(raw) {
  const entries = splitYamlDocumentLines(raw);
  const doubleQuoted = [];
  const otherParts = [];
  let activeQuote = null;
  let dqBuf = "";
  let flowDepth = 0;
  let plainParentIndent = null;
  let pendingParentIndent = null;

  for (let lineIdx = 0; lineIdx < entries.length; lineIdx++) {
    const { code, eol, inBlockScalar } = entries[lineIdx];
    if (inBlockScalar) {
      if (activeQuote === '"') {
        otherParts.push(dqBuf);
        dqBuf = "";
      }
      activeQuote = null;
      plainParentIndent = null;
      pendingParentIndent = null;
      otherParts.push(code, eol);
      continue;
    }
    const isBlank = /^[ \t\r]*$/.test(code);
    if (isBlank) {
      if (activeQuote === '"') {
        dqBuf += code + eol;
        otherParts.push(eol);
      } else {
        otherParts.push(code, eol);
      }
      continue;
    }

    const leadingIndent = (/^ */.exec(code)?.[0] || "").length;
    const isDocMarker = leadingIndent === 0 && /^(?:---|\.\.\.)(?:\s|$)/.test(code);
    if (isDocMarker) {
      if (activeQuote === '"') {
        otherParts.push(dqBuf);
        dqBuf = "";
      }
      activeQuote = null;
      flowDepth = 0;
      plainParentIndent = null;
      pendingParentIndent = null;
      otherParts.push(code, eol);
      continue;
    }
    if (activeQuote === null && flowDepth === 0) {
      if (plainParentIndent !== null && (leadingIndent <= plainParentIndent || isDocMarker)) {
        plainParentIndent = null;
      }
      if (pendingParentIndent !== null && (leadingIndent <= pendingParentIndent || isDocMarker)) {
        pendingParentIndent = null;
      }
    }
    if (activeQuote === null && flowDepth === 0 && leadingIndent === 0 && isDocMarker) {
      plainParentIndent = null;
      pendingParentIndent = null;
      otherParts.push(code, eol);
      continue;
    }

    let canStartScalar = activeQuote === null && plainParentIndent === null;
    let inPlainOnLine = activeQuote === null && plainParentIndent !== null;
    let seenMappingColon = false;
    let sawSeqDash = false;
    let justClosedQuote = false;
    let lineNodeIndent = plainParentIndent !== null ? plainParentIndent : leadingIndent;
    let plainSegStart = leadingIndent;
    let scalarStart = leadingIndent;
    let outLine = "";

    for (let i = 0; i < code.length; i++) {
      const ch = code[i];
      if (activeQuote === '"') {
        dqBuf += ch;
        if (ch === "\\" && i + 1 < code.length) {
          dqBuf += code[i + 1];
          i++;
          continue;
        }
        if (ch === '"') {
          doubleQuoted.push(dqBuf);
          dqBuf = "";
          activeQuote = null;
          justClosedQuote = true;
          canStartScalar = false;
        }
        continue;
      }
      if (activeQuote === "'") {
        outLine += ch;
        if (ch === "'") {
          if (code[i + 1] === "'") {
            outLine += "'";
            i++;
            continue;
          }
          activeQuote = null;
          justClosedQuote = true;
          canStartScalar = false;
        }
        continue;
      }

      if (ch === " " || ch === "\t" || ch === "\r" || (i === 0 && ch === "\uFEFF")) {
        outLine += ch;
        continue;
      }

      if ((ch === "[" || ch === "{") && canStartScalar) {
        flowDepth++;
        outLine += ch;
        canStartScalar = true;
        inPlainOnLine = false;
        justClosedQuote = false;
        seenMappingColon = false;
        continue;
      }
      if ((ch === "]" || ch === "}") && flowDepth > 0) {
        flowDepth--;
        outLine += ch;
        canStartScalar = false;
        inPlainOnLine = false;
        justClosedQuote = false;
        continue;
      }
      if (ch === "," && flowDepth > 0) {
        outLine += ch;
        canStartScalar = true;
        inPlainOnLine = false;
        justClosedQuote = false;
        seenMappingColon = false;
        continue;
      }
      if (
        ch === "-" &&
        canStartScalar &&
        flowDepth === 0 &&
        (i + 1 >= code.length || code[i + 1] === " " || code[i + 1] === "\t" || code[i + 1] === "\r")
      ) {
        outLine += ch;
        lineNodeIndent = i;
        sawSeqDash = true;
        canStartScalar = true;
        inPlainOnLine = false;
        justClosedQuote = false;
        seenMappingColon = false;
        continue;
      }
      if (ch === ":" && !seenMappingColon) {
        const nextCh = code[i + 1];
        const isMapSep =
          nextCh === undefined ||
          nextCh === " " ||
          nextCh === "\t" ||
          nextCh === "\r" ||
          justClosedQuote;
        if (isMapSep) {
          outLine += ch;
          if (inPlainOnLine) lineNodeIndent = plainSegStart;
          else if (justClosedQuote) lineNodeIndent = scalarStart;
          seenMappingColon = true;
          canStartScalar = true;
          inPlainOnLine = false;
          justClosedQuote = false;
          continue;
        }
      }
      if (canStartScalar && (ch === "&" || ch === "!" || ch === "*")) {
        outLine += ch;
        while (i + 1 < code.length && !/[\s,\[\]{}]/.test(code[i + 1])) {
          i++;
          outLine += code[i];
        }
        if (ch === "*") canStartScalar = false;
        justClosedQuote = false;
        continue;
      }
      if (canStartScalar && ch === '"') {
        scalarStart = i;
        activeQuote = '"';
        dqBuf = '"';
        canStartScalar = false;
        justClosedQuote = false;
        outLine += " ";
        continue;
      }
      if (canStartScalar && ch === "'") {
        scalarStart = i;
        activeQuote = "'";
        canStartScalar = false;
        justClosedQuote = false;
        outLine += ch;
        continue;
      }

      if (!inPlainOnLine) plainSegStart = i;
      outLine += ch;
      canStartScalar = false;
      inPlainOnLine = true;
      justClosedQuote = false;
    }

    if (activeQuote === '"') {
      dqBuf += eol;
      otherParts.push(outLine, eol);
    } else {
      otherParts.push(outLine, eol);
    }
    if (activeQuote === null && flowDepth === 0) {
      if (inPlainOnLine) {
        plainParentIndent = !seenMappingColon && pendingParentIndent !== null ? pendingParentIndent : lineNodeIndent;
        pendingParentIndent = null;
      } else if (canStartScalar && (seenMappingColon || sawSeqDash)) {
        plainParentIndent = null;
        pendingParentIndent = lineNodeIndent;
      } else if (pendingParentIndent !== null && canStartScalar && !seenMappingColon && !sawSeqDash) {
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
  if (activeQuote === '"' && dqBuf) {
    otherParts.push(dqBuf);
  }
  return { doubleQuoted, otherText: otherParts.join("") };
}

function hasMatchingDsafWorkflowCommand(raw) {
  if (!raw) return false;
  const { doubleQuoted, otherText } = splitYamlDoubleQuotedScalars(raw);
  for (const dq of doubleQuoted) {
    if (hasMatchingDsafCommand(dq, CI_GATE_CMD_ESC_RE, true)) return true;
  }
  return hasMatchingDsafCommand(otherText, CI_GATE_CMD_PLAIN_RE, false);
}

export function runDoctor(targetDir = ".", options = {}) {
  if (typeof targetDir !== "string" || targetDir.trim().length === 0) {
    throw new Error("Target directory must be a non-empty path.");
  }
  const rawDsCss =
    options.dsCss === undefined || options.dsCss === null ? [] : Array.isArray(options.dsCss) ? options.dsCss : [options.dsCss];
  if (rawDsCss.some((x) => typeof x !== "string" || x.trim().length === 0 || x.split(",").some((p) => p.trim().length === 0))) {
    throw new Error("Parameter '--ds-css' must be a non-empty file path.");
  }
  const root = resolve(targetDir);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error(`Target directory not found: ${root}`);
  }
  const { cleanScope, scopedRoot } = resolveDoctorScope(root, options.scope);
  if (rawDsCss.length > 0) {
    discoverExternalDsCss(scopedRoot, rawDsCss, [root]);
  }
  const currentVersion = options.version || DOCTOR_VERSION;
  const checks = [];

  const rootReal = safeRealpath(root);
  const isWithinRoot = withinRootFn(rootReal);

  const isRegularFile = (p) => {
    try {
      return existsSync(p) && statSync(p).isFile() && isWithinRoot(safeRealpath(p));
    } catch {
      return false;
    }
  };
  const readBoundedUtf8 = (p, maxBytes = 2_000_000) => {
    if (!isRegularFile(p)) return null;
    const st = statSync(p);
    if (!st.isFile() || st.size > maxBytes) return null;
    return decodeSourceBytes(readFileSync(p));
  };

  // 1. CLI & guardrail parity
  const guardrailPaths = [
    ".dsaf-guardrails/check-design-discipline.mjs",
    ".dsaf-guardrails/dsaf-regression-gate.yml",
    ".dsaf-guardrails/AGENTS-dsaf-rules.md",
  ].filter((p) =>
    isRegularFile(join(root, p))
  );
  if (guardrailPaths.length === 0) {
    checks.push({
      id: "cli_and_guardrail_parity",
      status: "WARN",
      detail: "No .dsaf-guardrails/ files found in target.",
      fix: "npx @cyberskill/dsaf guardrails --out .dsaf-guardrails --stack tailwind",
    });
  } else {
    const versions = new Set();
    for (const gp of guardrailPaths) {
      try {
        const rawGr = readBoundedUtf8(join(root, gp));
        if (rawGr === null) continue;
        let m = null;
        for (const ln of rawGr.split(/\r?\n/)) {
          const idx = ln.search(/DSAF/i);
          if (idx === -1) continue;
          m = /\bv(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)/i.exec(ln.slice(idx + 4));
          if (m) break;
        }
        if (m) versions.add(m[1]);
      } catch {}
    }
    const stale = [...versions].filter((v) => compareSemver(v, currentVersion) < 0);
    checks.push(
      versions.size === 0 || stale.length > 0
        ? {
            id: "cli_and_guardrail_parity",
            status: "WARN",
            detail:
              versions.size === 0
                ? `Could not parse DSAF version from .dsaf-guardrails/ (installed CLI is v${currentVersion}).`
                : `Generated guardrails pinned to ${stale.map((v) => `v${v}`).join(", ")} (installed CLI is v${currentVersion}).`,
            fix: "npx @cyberskill/dsaf guardrails --out .dsaf-guardrails --stack tailwind",
          }
        : {
            id: "cli_and_guardrail_parity",
            status: "OK",
            detail: `Guardrails match CLI v${currentVersion}.`,
            fix: null,
          }
    );
  }

  // 2. Token & DESIGN/AGENTS doc freshness
  const tokenFiles = findTokenFiles(root);
  let rootEntryNames = [];
  try {
    rootEntryNames = readdirSync(root);
  } catch {}
  const designMdCandidates = [
    ...rootEntryNames.filter((n) => n === "DESIGN.md"),
    ...rootEntryNames.filter((n) => n === "design.md"),
    ...rootEntryNames.filter((n) => n !== "DESIGN.md" && n !== "design.md" && n.toLowerCase() === "design.md"),
  ];
  const designMdFile = designMdCandidates.find((p) => isRegularFile(join(root, p))) || null;
  const designDoc = [".dsaf-guardrails/AGENTS-dsaf-rules.md", ...(designMdFile ? [designMdFile] : []), "AGENTS.md"].find((p) =>
    isRegularFile(join(root, p))
  );
  let designMdSummary = null;
  if (designMdFile) {
    try {
      const dmAudit = auditDesignMd(join(root, designMdFile), { rootDir: root });
      designMdSummary = {
        file: designMdFile,
        format: dmAudit.designMdFormat,
        passed: dmAudit.passed,
        contrastFailures: dmAudit.summary.contrastFailures,
        completenessGaps: dmAudit.summary.completenessGaps,
        unresolvedAliases: dmAudit.summary.unresolvedAliases,
        failingPairs: dmAudit.contrast.failingPairs.map((p) => `${p.fgKey} on ${p.bgKey} (${p.wcagRatio}:1)`),
        missingItems: dmAudit.completeness.missing.map((m) => m.id),
      };
    } catch (err) {
      designMdSummary = {
        file: designMdFile,
        format: "error",
        passed: false,
        contrastFailures: 0,
        completenessGaps: 0,
        unresolvedAliases: 0,
        failingPairs: [],
        missingItems: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  let tokCheck;
  if (tokenFiles.length === 0) {
    tokCheck = {
      id: "tokens_and_docs_freshness",
      status: "WARN",
      detail: "No dedicated DTCG/CSS token files detected.",
      fix: "npx @cyberskill/dsaf audit . --out ./audit-output",
    };
  } else if (guardrailPaths.length > 0) {
    const newestTokMs = Math.max(...tokenFiles.map((tf) => statSync(join(root, tf)).mtimeMs));
    const oldestGuardMs = Math.min(...guardrailPaths.map((gp) => statSync(join(root, gp)).mtimeMs));
    if (newestTokMs > oldestGuardMs + 2000) {
      tokCheck = {
        id: "tokens_and_docs_freshness",
        status: "WARN",
        detail: `${tokenFiles.length} token file(s) modified after .dsaf-guardrails/.`,
        fix: "npx @cyberskill/dsaf guardrails --out .dsaf-guardrails --stack tailwind",
      };
    } else {
      tokCheck = {
        id: "tokens_and_docs_freshness",
        status: "OK",
        detail: `${tokenFiles.length} token file(s) in sync${designDoc ? ` (${designDoc})` : ""}.`,
        fix: null,
      };
    }
  } else {
    tokCheck = {
      id: "tokens_and_docs_freshness",
      status: "OK",
      detail: `${tokenFiles.length} token file(s) present${designDoc ? ` (${designDoc})` : ""}.`,
      fix: null,
    };
  }

  if (designMdSummary) {
    tokCheck.designMdSummary = designMdSummary;
    if (designMdSummary.error) {
      tokCheck.status = "WARN";
      tokCheck.detail = `${tokCheck.detail} | ${designMdSummary.file} audit error: ${designMdSummary.error}`;
    } else {
      const dmNote = `${designMdSummary.file} (${designMdSummary.format}): ${designMdSummary.contrastFailures} contrast fail(s), ${designMdSummary.completenessGaps} completeness gap(s)`;
      tokCheck.detail = `${tokCheck.detail} | ${dmNote}`;
      if (designMdSummary.contrastFailures > 0 || designMdSummary.unresolvedAliases > 0) {
        tokCheck.status = "ACTION";
        tokCheck.fix = `Fix failing ${designMdSummary.file} contrast pairs (>= 4.5:1 WCAG 2.2 AA) and run npx @cyberskill/dsaf design-md ${designMdSummary.file}`;
        if (designMdSummary.failingPairs.length > 0) {
          tokCheck.samples = designMdSummary.failingPairs.slice(0, 4);
        }
      }
    }
  }
  checks.push(tokCheck);

  // 3. Edit-time agent hook
  // Claude Code also reads hooks from .claude/settings.local.json and the user-scope ~/.claude/settings.json.
  const hookCandidates = [".claude/settings.json", ".claude/settings.local.json", ".cursor/hooks.json", ".codex/dsaf-hook.json", ".codex/hooks.json"].map(
    (rel) => ({ label: rel, abs: join(root, rel), user: false })
  );
  if (typeof options.home === "string" && options.home.trim()) {
    hookCandidates.push({ label: "~/.claude/settings.json", abs: join(resolve(options.home.trim()), ".claude", "settings.json"), user: true });
  }
  const readUserHookFile = (p) => {
    try {
      const st = statSync(p);
      if (!st.isFile() || st.size > 2_000_000) return null;
      return decodeSourceBytes(readFileSync(p));
    } catch {
      return null;
    }
  };
  const installedHooks = [];
  for (const { label: hc, abs, user } of hookCandidates) {
    if (!user && !isRegularFile(abs)) continue;
    try {
      const raw = user ? readUserHookFile(abs) : readBoundedUtf8(abs);
      if (raw === null || !raw.trim()) continue;
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const cmds = extractHookCommandStrings(parsed);
      if (cmds.some((cmd) => isValidDoctorHookCommand(cmd))) {
        installedHooks.push(hc);
      }
    } catch {}
  }
  checks.push(
    installedHooks.length > 0
      ? {
          id: "edit_time_hook",
          status: "OK",
          detail: `Edit-time Floor hook active in ${installedHooks.join(", ")}.`,
          fix: null,
        }
      : {
          id: "edit_time_hook",
          status: "WARN",
          detail: "No edit-time DSAF hook found (.claude / .cursor / .codex).",
          fix: "npx @cyberskill/dsaf hook install --agent claude --dir .",
        }
  );

  // 3b. User-scope MCP entry that starts dsaf by path (`node <abs>/bin/dsaf.mjs mcp`, written by `dsaf setup`):
  // reported only when such an entry exists; is the install it points at still there, and how old is it?
  let pathMcp = [];
  try {
    if (options.home) pathMcp = collectMcpTargets({ absTarget: root, scope: "user", home: options.home }).filter((m) => m.launch === "path");
  } catch {}
  if (pathMcp.length > 0) {
    const badMcp = pathMcp.filter((m) => m.status !== "up_to_date");
    checks.push({
      id: "mcp_entry",
      status: badMcp.length > 0 ? "WARN" : "OK",
      detail:
        badMcp.length > 0
          ? `MCP entry ${badMcp
              .map((m) => `${m.displayPath} is ${m.status === "broken" ? `broken (no dsaf install at ${m.binPath})` : `outdated (starts v${m.installedVersion} at ${m.binPath})`}`)
              .join("; ")}.`
          : `MCP entry starts the installed dsaf by path in ${pathMcp.map((m) => m.displayPath).join(", ")}.`,
      fix: badMcp.length === 0 ? null : badMcp.some((m) => m.status === "broken") ? "dsaf setup" : badMcp[0].fix,
    });
  }

  // 3c. DSAF MCP entries left where the client does not read them (Codex `mcp.json` before config.toml support,
  // old Antigravity paths). Reported only when one exists; DSAF never deletes them.
  const staleMcp = [];
  try {
    staleMcp.push(...findStaleMcpConfigs({ agent: "all", scope: "project", cwd: root }));
    if (options.home) staleMcp.push(...findStaleMcpConfigs({ agent: "all", scope: "user", home: options.home }));
  } catch {}
  if (staleMcp.length > 0) {
    checks.push({
      id: "mcp_stale_config",
      status: "WARN",
      detail: `Stale DSAF MCP entry in ${staleMcp.map((m) => m.path).join(", ")}: ${staleMcp[0].fix}`,
      fix: `dsaf setup --agent ${[...new Set(staleMcp.map((m) => m.agent))].join(",")}${staleMcp.some((m) => m.scope === "project") ? " --scope project" : ""}, then remove the stale entry by hand`,
    });
  }

  // 4. CI regression workflow presence (read directly so large repos do not hit walkRepo file cap)
  const wfDir = join(root, ".github", "workflows");
  let wfFiles = [];
  try {
    if (existsSync(wfDir) && statSync(wfDir).isDirectory() && isWithinRoot(safeRealpath(wfDir))) {
      wfFiles = readdirSync(wfDir)
        .filter((name) => /\.(ya?ml)$/i.test(name))
        .sort()
        .map((name) => `.github/workflows/${name}`)
        .filter((wf) => isRegularFile(join(root, wf)));
    }
  } catch {}
  const dsafWorkflow = wfFiles.find((wf) => {
    try {
      const raw = readBoundedUtf8(join(root, wf));
      if (raw === null) return false;
      const active = stripYamlComments(raw);
      return (
        /(?:(?<![A-Za-z0-9_@./\\-])cyberskill-official\/dsaf(?:\/[A-Za-z0-9._/-]+)?@|check-design-discipline|dsaf-regression-gate|audit-(?:pipeline|tokens|runtime|diff|figma-diff)\.mjs)/i.test(
          active
        ) || hasMatchingDsafWorkflowCommand(raw)
      );
    } catch {
      return false;
    }
  });
  checks.push(
    dsafWorkflow
      ? {
          id: "ci_regression_gate",
          status: "OK",
          detail: `CI gate configured in ${dsafWorkflow}.`,
          fix: null,
        }
      : {
          id: "ci_regression_gate",
          status: "WARN",
          detail: "No GitHub Actions workflow running DSAF checks found.",
          fix: "Copy .dsaf-guardrails/dsaf-regression-gate.yml into .github/workflows/",
        }
  );

  // 5. Runtime deps (Playwright & axe-core)
  const runtimeProbe = probeRuntimeDeps(cleanScope ? [scopedRoot, root] : [root]);
  checks.push(
    runtimeProbe.playwrightAvailable
      ? {
          id: "runtime_deps",
          status: "OK",
          detail: `Playwright reachable (axe-core: ${runtimeProbe.axeAvailable ? "yes" : "not found — optional"}).`,
          fix: null,
        }
      : {
          id: "runtime_deps",
          status: "WARN",
          detail: "Playwright not resolved in ancestor node_modules (static CLI audits still run zero-dep).",
          fix: "npm install -D playwright axe-core && npx playwright install chromium",
        }
  );

  // 6. Waiver & Floor hygiene via shared dsaf-hook checkTarget + audit-tokens reconciliation
  let explicitConfigPath = null;
  if (options.configPath !== undefined && options.configPath !== null) {
    const trimmedCfgPath = typeof options.configPath === "string" ? options.configPath.trim() : "";
    if (!trimmedCfgPath) throw new Error("Option 'configPath' must be a non-empty file path when provided.");
    explicitConfigPath = resolve(trimmedCfgPath);
  }
  const cfg =
    options.config !== undefined
      ? options.config
      : loadEffectiveConfig(scopedRoot, {
          configPath: explicitConfigPath,
          fallbackDir: root,
        });
  syncCustomRules(cfg ?? null);
  let waivers = null;
  let waiversError = null;
  let waiversErrorPath = cleanScope ? `${cleanScope}/.dsaf/waivers.json` : ".dsaf/waivers.json";
  if (options.waivers !== undefined) {
    waivers = options.waivers;
  } else {
    let curWaiverDir = scopedRoot;
    try {
      const waiverCustomRules = collectWaiverCustomRules([scopedRoot, root], cfg?.customRules);
      const waiverOpts = waiverCustomRules.length > 0 ? { customRules: waiverCustomRules } : undefined;
      waivers = loadWaivers(scopedRoot, waiverOpts);
      if (!waivers && scopedRoot !== root) {
        curWaiverDir = root;
        waivers = loadWaivers(root, waiverOpts);
      }
    } catch (err) {
      waiversError = err instanceof Error ? safeErr(err) : escCtl(String(err));
      waivers = null;
      const failedWaiverAbs = typeof err?.waiverFile === "string" ? err.waiverFile : join(curWaiverDir, ".dsaf", "waivers.json");
      waiversErrorPath = relative(root, failedWaiverAbs).replace(/\\/g, "/") || ".dsaf/waivers.json";
    }
  }
  const reqProfile = options.profile ? assertGateProfile(String(options.profile)) : undefined;
  const reqRuleSet = options.ruleSet ? parseRuleSet(options.ruleSet) : null;
  const reqMaxFileBytes = options.maxFileBytes !== undefined && options.maxFileBytes !== null ? options.maxFileBytes : undefined;
  if (cfg?.locked?.includes("profile") && reqProfile !== undefined && reqProfile !== cfg.profile) {
    throw new Error(`--profile ${reqProfile} conflicts with "profile": "${cfg.profile ?? "unset"}", locked by ${cfg.path || "config"}`);
  }
  if (cfg?.locked?.includes("ruleSet") && reqRuleSet) {
    const reqRs = reqRuleSet.join(".");
    const cfgRs = cfg.ruleSet !== undefined && cfg.ruleSet !== null ? parseRuleSet(cfg.ruleSet)?.join(".") : null;
    if (reqRs !== cfgRs) {
      throw new Error(`--rule-set ${reqRs} conflicts with "ruleSet": "${cfgRs ?? "unset"}", locked by ${cfg.path || "config"}`);
    }
  }
  if (cfg?.locked?.includes("maxFileSize") && reqMaxFileBytes !== undefined && reqMaxFileBytes !== cfg.maxFileSize) {
    throw new Error(`--max-file-size ${reqMaxFileBytes} conflicts with "maxFileSize": ${cfg.maxFileSize ?? "unset"}, locked by ${cfg.path || "config"}`);
  }
  const profile = reqProfile || cfg?.profile || DEFAULT_GATE_PROFILE;
  const ruleSet = reqRuleSet || parseRuleSet(cfg?.ruleSet);
  const effMaxFileBytes = reqMaxFileBytes !== undefined ? reqMaxFileBytes : cfg?.maxFileSize;
  const isRootWaiverFile = (f) => {
    const n = String(f || "").replace(/\\/g, "/");
    return n === ".dsaf/waivers.json" || n.endsWith("/.dsaf/waivers.json");
  };
  const rootCanon = canonicalizePathWithAncestor(root);
  const ciRelFs = process.platform === "darwin" || process.platform === "win32";
  const relFromScoped = (f) => {
    if (isRootWaiverFile(f)) {
      const waiverAbs = canonicalizePathWithAncestor(resolve(waivers?.dir || root, ".dsaf/waivers.json"));
      const rel = relative(rootCanon, waiverAbs).replace(/\\/g, "/");
      const relCmp = ciRelFs ? relative(rootCanon.toLowerCase(), waiverAbs.toLowerCase()).replace(/\\/g, "/") : rel;
      if (!relCmp || relCmp === ".." || relCmp.startsWith("../") || isAbsolute(relCmp)) return ".dsaf/waivers.json";
      if (ciRelFs && (rel === ".." || rel.startsWith("../") || isAbsolute(rel))) {
        const rootPref = rootCanon.endsWith(sep) ? rootCanon : rootCanon + sep;
        return (waiverAbs.length >= rootPref.length ? waiverAbs.slice(rootPref.length).replace(/\\/g, "/") : "") || ".dsaf/waivers.json";
      }
      return rel || ".dsaf/waivers.json";
    }
    return relative(root, resolve(scopedRoot, String(f || ""))).replace(/\\/g, "/") || ".";
  };
  const hookRes = checkTarget(scopedRoot, {
    tier: "all",
    dsCss: rawDsCss,
    dsCssBaseDir: root,
    configBaseDir: root,
    reportUnusedIgnores: true,
    config: cfg,
    waivers,
    profile: reqProfile,
    defaultProfile: profile,
    ruleSet,
    ...(effMaxFileBytes !== undefined ? { maxFileBytes: effMaxFileBytes } : {}),
  });
  const tokRes = scanTarget(root, {
    ...(cleanScope ? { scope: cleanScope } : {}),
    reportUnusedIgnores: true,
    config: cfg,
    waivers,
    profile,
    ruleSet,
    ...(effMaxFileBytes !== undefined ? { maxFileBytes: effMaxFileBytes } : {}),
  });
  let tokActive = tokRes.ciFindings?.active || [];
  let tokUnused = (tokRes.ciFindings?.unusedIgnores || []).filter(
    (u) => !(cfg?.rules?.["dsaf/unused-ignore"] === "off" && u?.ruleId === "dsaf/unused-ignore")
  );
  let tokRawWaived = tokRes.ciFindings?.waived || [];
  if (cfg && cfg.ignores && cfg.ignores.length > 0) {
    const isIgnoredTok = ignoreMatcher(cfg);
    const cfgDir = canonicalizePathWithAncestor(cfg.path ? dirname(cfg.path) : root);
    const scopedCanon = canonicalizePathWithAncestor(scopedRoot);
    const keepTok = (item) => {
      if (isRootWaiverFile(item?.file)) return true;
      const relFromCfg = relative(cfgDir, canonicalizePathWithAncestor(resolve(scopedCanon, String(item?.file || "")))).replace(/\\/g, "/");
      return !(relFromCfg && relFromCfg !== ".." && !relFromCfg.startsWith("../") && !isAbsolute(relFromCfg) && isIgnoredTok(relFromCfg));
    };
    tokActive = tokActive.filter(keepTok);
    tokUnused = tokUnused.filter(keepTok);
    tokRawWaived = tokRawWaived.filter(keepTok);
  }
  tokActive = tokActive.map((f) => ({ ...f, file: relFromScoped(f.file) }));
  if (profile !== "strict" || ruleSet) {
    tokActive = applyGateProfile(tokActive, profile, { ruleSet });
  }
  if (cfg) tokActive = applyConfigRules(tokActive, cfg);
  if (hookRes.vendoredFiles?.size > 0 && tokActive.length > 0) {
    const vendoredMap = new Map();
    for (const [rel, entry] of hookRes.vendoredFiles) {
      const key = relFromScoped(rel);
      vendoredMap.set(key, { ...entry, path: key });
    }
    tokActive = applyVendoredDemotion(tokActive, vendoredMap, { config: cfg }).findings;
  }
  tokActive = applyFileKindDemotion(tokActive, { config: cfg }).findings;
  const tokCentral = applyCentralWaivers(tokActive, waivers, {
    allowFloorWaivers: Boolean(cfg?.allowFloorWaivers),
    profile,
    ruleSet,
    config: cfg,
    reportRoot: root,
    absPath: (f) => resolve(root, String(f.file || "")),
  });
  tokActive = tokCentral.active;
  const tokWaived = [...tokRawWaived.map((w) => ({ ...w, file: relFromScoped(w.file) })), ...(tokCentral.waived || [])];
  tokUnused = tokUnused.map((u) => ({ ...u, file: relFromScoped(u.file) }));
  const hookActive = (hookRes.active || []).map((f) => ({ ...f, file: relFromScoped(f.file) }));
  const hookWaived = (hookRes.waived || []).map((w) => ({ ...w, file: relFromScoped(w.file) }));
  const hookUnused = (hookRes.unusedIgnores || []).map((u) => ({ ...u, file: relFromScoped(u.file) }));
  const REJECTED_WAIVER_RULES = new Set(["dsaf/floor-waiver-rejected", "dsaf/waiver-reason-weak"]);
  const rejectedTarget = (f) => f.targetRuleId || f.message?.match(/'(dsaf\/[^']+)'/)?.[1] || "";

  const hookHandledLocs = new Set([
    ...hookWaived.map((w) => `${w.file}:${w.waiverLine || w.line}:${w.ruleId}`),
    ...hookActive.filter((f) => REJECTED_WAIVER_RULES.has(f.ruleId)).map((f) => `${f.file}:${f.line}:${rejectedTarget(f)}`),
  ]);
  const tokHandledLocs = new Set([
    ...tokWaived.map((w) => `${w.file}:${w.waiverLine || w.line}:${w.ruleId}`),
    ...tokActive.filter((f) => REJECTED_WAIVER_RULES.has(f.ruleId)).map((f) => `${f.file}:${f.line}:${rejectedTarget(f)}`),
  ]);

  const hookFloorKeys = new Set();
  const hookRejectedKeys = new Set();
  const unusedSeen = new Set();
  const sampleSet = new Set();
  let floorHits = 0;
  let rejectedWaivers = 0;

  for (const f of hookActive) {
    if (f.ruleId === "dsaf/unused-ignore" && f.tier !== "floor") continue;
    const key =
      f.ruleId === "dsaf/floor-waiver-rejected"
        ? `${f.file}:${f.line}:${f.ruleId}:${rejectedTarget(f)}`
        : `${f.file}:${f.line}:${f.ruleId}`;
    if (f.ruleId === "dsaf/floor-waiver-rejected" && f.tier === "floor") {
      rejectedWaivers++;
      hookRejectedKeys.add(key);
      sampleSet.add(`${f.file}:${f.line} ${f.ruleId}`);
    } else if (f.tier === "floor") {
      floorHits++;
      hookFloorKeys.add(key);
      sampleSet.add(`${f.file}:${f.line} ${f.ruleId}`);
    }
  }
  for (const f of tokActive) {
    if (f.ruleId === "dsaf/unused-ignore" && f.tier !== "floor") continue;
    const key =
      f.ruleId === "dsaf/floor-waiver-rejected"
        ? `${f.file}:${f.line}:${f.ruleId}:${rejectedTarget(f)}`
        : `${f.file}:${f.line}:${f.ruleId}`;
    if (f.ruleId === "dsaf/floor-waiver-rejected" && f.tier === "floor") {
      if (hookRejectedKeys.has(key)) continue;
      rejectedWaivers++;
      sampleSet.add(`${f.file}:${f.line} ${f.ruleId}`);
    } else if (f.tier === "floor") {
      if (hookFloorKeys.has(key)) continue;
      floorHits++;
      sampleSet.add(`${f.file}:${f.line} ${f.ruleId}`);
    }
  }
  for (const u of hookUnused) {
    if (tokHandledLocs.has(`${u.file}:${u.line}:${u.targetRuleId || ""}`)) continue;
    unusedSeen.add(`${u.file}:${u.line}:${u.targetRuleId || ""}`);
    sampleSet.add(`${u.file}:${u.line} ${u.ruleId}`);
  }
  for (const u of tokUnused) {
    if (hookHandledLocs.has(`${u.file}:${u.line}:${u.targetRuleId || ""}`)) continue;
    unusedSeen.add(`${u.file}:${u.line}:${u.targetRuleId || ""}`);
    sampleSet.add(`${u.file}:${u.line} ${u.ruleId}`);
  }
  const unusedIgnores = unusedSeen.size;
  const sampleIssues = [...sampleSet].slice(0, 8);
  const totalScanned = Math.max(hookRes.filesScanned, tokRes.filesScanned?.uiAndStyle || 0);
  if (waiversError) {
    checks.push({
      id: "waiver_and_floor_hygiene",
      status: "ACTION",
      detail: `Scanned ${totalScanned} UI file(s), but ${waiversErrorPath} could not be loaded (${waiversError}); ${floorHits} Floor finding(s).`,
      samples: [waiversErrorPath, ...sampleIssues].slice(0, 8),
      fix: `Fix syntax/schema errors in ${waiversErrorPath} and re-run dsaf doctor`,
    });
  } else if (floorHits > 0 || rejectedWaivers > 0) {
    checks.push({
      id: "waiver_and_floor_hygiene",
      status: "ACTION",
      detail: `Scanned ${totalScanned} UI file(s): ${floorHits} Floor finding(s), ${rejectedWaivers} rejected Floor waiver(s), ${unusedIgnores} unused ignore(s).`,
      samples: sampleIssues,
      fix: "npx @cyberskill/dsaf hook check . --tier all --report-unused-ignores",
    });
  } else if (unusedIgnores > 0) {
    checks.push({
      id: "waiver_and_floor_hygiene",
      status: "WARN",
      detail: `Scanned ${totalScanned} UI file(s): 0 Floor findings, ${unusedIgnores} unused dsaf-ignore directive(s).`,
      samples: sampleIssues,
      fix: "Remove stale dsaf-ignore directives flagged by --report-unused-ignores",
    });
  } else {
    checks.push({
      id: "waiver_and_floor_hygiene",
      status: "OK",
      detail: `Scanned ${totalScanned} UI file(s): 0 Floor findings, 0 stale waivers.`,
      fix: null,
    });
  }

  // 6b. Project custom rules (dsaf.config.json customRules): listed only when the config declares some.
  if (Array.isArray(cfg?.customRules) && cfg.customRules.length > 0) {
    const customRules = describeCustomRules(cfg.customRules);
    checks.push({
      id: "custom_rules",
      status: "OK",
      detail: `${customRules.length} custom rule(s) active (experimental): ${customRules.map((r) => `${r.id} (${r.level}, ${r.matcher})`).join(", ")}.`,
      fix: null,
      customRules,
    });
  }

  // 7 & 7b & 7c. Evidence receipt drift (config/scope filtered) + Artifact Provenance + DS Manifest Coverage
  const rawReceiptCheck = inspectEvidenceReceipts(root, scopedRoot, cleanScope, options, rootReal, isWithinRoot);
  const { provCheck, covCheck, receipts: receiptCheck } = collectScopedIntegrity(
    root,
    scopedRoot,
    cleanScope,
    cfg,
    isRegularFile,
    isWithinRoot,
    rawReceiptCheck
  );
  const receiptHasDrift =
    receiptCheck.changed.length > 0 || receiptCheck.missing.length > 0 || receiptCheck.malformed.length > 0;
  const receiptSamples = [
    ...receiptCheck.changed.map((c) => `${c.path} (changed in ${c.source})`),
    ...receiptCheck.missing.map((m) => `${m.path} (missing in ${m.source})`),
    ...receiptCheck.malformed.map((m) => `${m.path} (${m.reason})`),
  ].slice(0, 8);
  checks.push({
    id: "receipt_drift",
    status: receiptHasDrift ? "ACTION" : "OK",
    detail: receiptHasDrift
      ? `Checked ${receiptCheck.checked} SHA-256 receipt(s): ${receiptCheck.changed.length} changed, ${receiptCheck.missing.length} missing, ${receiptCheck.malformed.length} malformed.`
      : receiptCheck.checked > 0
      ? `Verified ${receiptCheck.checked} SHA-256 evidence receipt(s) across ${receiptCheck.sourcesRead.join(", ")}: all valid.`
      : "No SHA-256 waiver or N/A evidence receipts found.",
    checked: receiptCheck.checked,
    changed: receiptCheck.changed,
    missing: receiptCheck.missing,
    malformed: receiptCheck.malformed,
    ...(receiptSamples.length > 0 ? { samples: receiptSamples } : {}),
    fix: receiptHasDrift ? "Review changed evidence files and run: npx @cyberskill/dsaf doctor . --refresh-receipts" : null,
  });
  if (provCheck.checked === 0 && provCheck.malformed.length === 0) {
    checks.push({
      id: "artifact_provenance",
      status: "OK",
      detail: "No build provenance manifest or bundle provenance header found.",
      checked: 0,
      fix: null,
    });
  } else {
    const provBroken = provCheck.changed.length > 0 || provCheck.missing.length > 0 || provCheck.malformed.length > 0;
    const provSamples = [
      ...provCheck.changed.map((c) => `${c.source} (${c.artifact})`),
      ...provCheck.missing.map((m) => `${m.source} missing (${m.artifact})`),
      ...provCheck.malformed.map((m) => `${m.artifact} (${m.reason})`),
    ].slice(0, 8);
    checks.push({
      id: "artifact_provenance",
      status: provBroken ? "WARN" : "OK",
      detail: provBroken
        ? `Checked ${provCheck.checked} build provenance hash(es): ${provCheck.changed.length} stale, ${provCheck.missing.length} missing, ${provCheck.malformed.length} malformed.`
        : `Verified ${provCheck.checked} build provenance SHA-256 hash(es): all fresh.`,
      checked: provCheck.checked,
      changed: provCheck.changed,
      missing: provCheck.missing,
      malformed: provCheck.malformed,
      ...(provSamples.length > 0 ? { samples: provSamples } : {}),
      fix: provBroken ? "Rebuild design token outputs and refresh bundle/provenance SHA-256 headers." : null,
    });
  }

  // 7c. 100% DS Manifest Coverage Check (_ds_manifest.json / .dsaf/ds-manifest.json)
  if (!covCheck.manifestFound) {
    checks.push({
      id: "manifest_coverage",
      status: "OK",
      detail: "No _ds_manifest.json / .dsaf/ds-manifest.json manifest found.",
      fix: null,
    });
  } else if (covCheck.parseError) {
    checks.push({
      id: "manifest_coverage",
      status: "ACTION",
      detail: `Manifest ${covCheck.manifestFile} could not be parsed as JSON (${covCheck.parseError}).`,
      fix: `Fix JSON syntax in ${covCheck.manifestFile}.`,
    });
  } else if (!covCheck.declaresFiles) {
    checks.push({
      id: "manifest_coverage",
      status: "OK",
      detail: `Manifest ${covCheck.manifestFile} declares no component/template lists (coverage check skipped).`,
      fix: null,
    });
  } else {
    checks.push({
      id: "manifest_coverage",
      status: covCheck.uncovered.length > 0 ? "WARN" : "OK",
      detail:
        covCheck.uncovered.length > 0
          ? `Manifest ${covCheck.manifestFile} leaves ${covCheck.uncovered.length} shipped file(s) unregistered.`
          : `Manifest ${covCheck.manifestFile} covers all ${covCheck.totalShipped} shipped file(s).`,
      ...(covCheck.uncovered.length > 0 ? { samples: covCheck.uncovered.slice(0, 8) } : {}),
      fix: covCheck.uncovered.length > 0 ? "Register shipped components/templates in the manifest or add allowlist entries." : null,
    });
  }

  // 8. CLI & npm update freshness
  const upd = options.updateStatus || readCachedUpdate(currentVersion, options.cachePath);
  if (upd.outdated && upd.latestVersion) {
    checks.push({
      id: "cli_update_freshness",
      status: "WARN",
      detail: `Installed DSAF v${currentVersion} is behind npm latest v${upd.latestVersion}.`,
      fix: "npx @cyberskill/dsaf@latest update",
    });
  } else if (upd.ok && upd.latestVersion) {
    const verCmp = compareSemver(currentVersion, upd.latestVersion);
    const verRelation = verCmp !== null && verCmp > 0 ? "is ahead of npm latest" : "matches latest";
    checks.push({
      id: "cli_update_freshness",
      status: "OK",
      detail: `CLI v${currentVersion} ${verRelation} v${upd.latestVersion} (${upd.fromCache ? "cached" : "online"}).`,
      fix: null,
    });
  } else {
    checks.push({
      id: "cli_update_freshness",
      status: "OK",
      detail: `CLI v${currentVersion} (${options.offline ? "offline mode" : upd.reason || "update cache unavailable"}).`,
      fix: null,
    });
  }

  const summary = {
    ok: checks.filter((c) => c.status === "OK").length,
    warn: checks.filter((c) => c.status === "WARN").length,
    action: checks.filter((c) => c.status === "ACTION").length,
  };

  return {
    schema: "dsaf-doctor/1",
    version: currentVersion,
    target: root,
    passed: summary.action === 0,
    summary,
    checks,
    ...(designMdSummary ? { designMdSummary } : {}),
  };
}

export function renderDoctorText(report) {
  // Details, samples and fixes carry names from the audited repository (files, workflows, JSON keys): escape each value.
  const lines = [`DSAF Doctor v${report.version} — Target: ${escCtl(report.target)}`, ""];
  for (const c of report.checks) {
    lines.push(`[${c.status.padEnd(6)}] ${c.id.padEnd(28)} ${escCtl(c.detail)}`);
    if (c.designMdSummary) {
      lines.push(
        `         design.md: contrastFailures=${escCtl(c.designMdSummary.contrastFailures)} completenessGaps=${escCtl(c.designMdSummary.completenessGaps)}`
      );
    }
    if (c.samples?.length) lines.push(`         samples: ${c.samples.slice(0, 4).map(escCtl).join(", ")}`);
    if (c.fix) lines.push(`         fix:     ${escCtl(c.fix)}`);
  }
  lines.push("", `Summary: OK=${report.summary.ok} WARN=${report.summary.warn} ACTION=${report.summary.action}`);
  return lines.join("\n") + "\n";
}

export function checkArtifactProvenance(rootAbs, isRegularFileFn = null, filterOpts = null) {
  const isReg =
    isRegularFileFn ||
    ((p) => {
      try {
        return existsSync(p) && statSync(p).isFile();
      } catch {
        return false;
      }
    });
  const baseRel = filterOpts?.baseRel ? String(filterOpts.baseRel).replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") : "";
  const isSafeSubRel = (p) => typeof p === "string" && p.length > 0 && !isAbsolute(p) && !p.split(/[\\/]/).includes("..");
  const withBase = (p) => (baseRel && isSafeSubRel(p) ? `${baseRel}/${p.replace(/^\.\//, "")}` : p);
  let checked = 0;
  const changed = [];
  const missing = [];
  const malformed = [];

  const verifySourceHash = (artifactRel, srcRel, expectedRaw) => {
    if (filterOpts?.isEntryExcluded?.(artifactRel, srcRel, baseRel)) return;
    checked++;
    const rawStr = typeof expectedRaw === "string" ? expectedRaw.trim() : "";
    const normExpected = /^[0-9a-f]{64}$/i.test(rawStr)
      ? `sha256:${rawStr.toLowerCase()}`
      : /^sha256:[0-9a-f]{64}$/i.test(rawStr)
      ? rawStr.toLowerCase()
      : null;
    const outArt = withBase(artifactRel);
    const outSrc = withBase(srcRel);
    if (!normExpected) {
      malformed.push({ artifact: outArt, source: outSrc, reason: "Expected 64-hex SHA-256 digest." });
      return;
    }
    let actual = null;
    try {
      actual = computeFileReceipt(rootAbs, srcRel);
    } catch (err) {
      malformed.push({
        artifact: outArt,
        source: outSrc,
        reason: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (actual === null) missing.push({ artifact: outArt, source: outSrc, expected: normExpected });
    else if (actual !== normExpected) changed.push({ artifact: outArt, source: outSrc, expected: normExpected, actual });
  };

  for (const provRel of ["tokens/provenance.json", ".dsaf/provenance.json"]) {
    if (filterOpts?.skipManifestFile?.(provRel, baseRel)) continue;
    const abs = join(rootAbs, provRel);
    if (!isReg(abs)) continue;
    let doc;
    try {
      if (statSync(abs).size > 5_000_000) {
        malformed.push({ artifact: withBase(provRel), source: withBase(provRel), reason: "Provenance file exceeds 5 MB limit." });
        continue;
      }
      const decoded = decodeSourceBytes(readFileSync(abs));
      if (decoded === null) {
        if (!filterOpts?.skipMalformedManifest?.(provRel, baseRel)) {
          malformed.push({ artifact: withBase(provRel), source: withBase(provRel), reason: "Invalid JSON: binary or unsupported text encoding." });
        }
        continue;
      }
      doc = JSON.parse(decoded.replace(/^\uFEFF/, ""));
    } catch (err) {
      if (!filterOpts?.skipMalformedManifest?.(provRel, baseRel)) {
        malformed.push({ artifact: withBase(provRel), source: withBase(provRel), reason: `Invalid JSON: ${err.message}` });
      }
      continue;
    }
    if (doc && typeof doc.source === "string" && typeof doc.sourceSha256 === "string") {
      verifySourceHash(provRel, doc.source, doc.sourceSha256);
    }
    if (doc && doc.sources && typeof doc.sources === "object" && !Array.isArray(doc.sources)) {
      for (const [srcRel, exp] of Object.entries(doc.sources)) verifySourceHash(provRel, srcRel, exp);
    }
    if (Array.isArray(doc?.artifacts)) {
      for (const art of doc.artifacts) {
        if (art && art.sources && typeof art.sources === "object" && !Array.isArray(art.sources)) {
          const label = String(art.output || provRel);
          for (const [srcRel, exp] of Object.entries(art.sources)) verifySourceHash(label, srcRel, exp);
        }
      }
    }
  }

  for (const bundleRel of ["_ds_bundle.js", "dist/tokens.css", "build/tokens.css", "tokens/tokens.css"]) {
    if (filterOpts?.isBundleIgnored?.(bundleRel, baseRel)) continue;
    const abs = join(rootAbs, bundleRel);
    if (!isReg(abs)) continue;
    try {
      const fd = openSync(abs, "r");
      let hdrText = "";
      let decodedHdr = null;
      let bytesRead = 0;
      const hdrBuf = Buffer.alloc(65_536);
      try {
        bytesRead = readSync(fd, hdrBuf, 0, hdrBuf.length, 0);
        decodedHdr = decodeSourceBytes(hdrBuf.subarray(0, bytesRead));
      } finally {
        closeSync(fd);
      }
      if (decodedHdr === null) continue;
      hdrText = decodedHdr.replace(/^\uFEFF/, "");
      const firstLine = hdrText.split(/\r?\n/, 1)[0] || "";
      const hmStart = /\/\*\s*@(?:ds-bundle|dsaf-provenance):\s*/.exec(firstLine);
      if (!hmStart) continue;
      const bodyStart = hmStart.index + hmStart[0].length;
      let scanStart = bodyStart;
      while (scanStart < hdrText.length && /\s/.test(hdrText[scanStart])) scanStart++;
      let closeIdx = -1;
      if (hdrText[scanStart] === "{") {
        let inStr = false;
        let esc = false;
        let firstStarSlashInStr = -1;
        for (let i = scanStart; i < hdrText.length - 1; i++) {
          const ch = hdrText[i];
          if (inStr) {
            if (ch === "\r" || ch === "\n") {
              if (firstStarSlashInStr !== -1) {
                closeIdx = firstStarSlashInStr;
                break;
              }
              inStr = false;
              esc = false;
            } else if (esc) {
              esc = false;
            } else if (ch === "\\") {
              esc = true;
            } else if (ch === '"') {
              inStr = false;
              firstStarSlashInStr = -1;
            } else if (firstStarSlashInStr === -1 && ch === "*" && hdrText[i + 1] === "/") {
              firstStarSlashInStr = i;
            }
          } else if (ch === '"') {
            inStr = true;
          } else if (ch === "*" && hdrText[i + 1] === "/") {
            closeIdx = i;
            break;
          }
        }
        if (closeIdx === -1) closeIdx = hdrText.indexOf("*/", bodyStart);
      } else {
        closeIdx = hdrText.indexOf("*/", bodyStart);
      }
      const headerSpan = closeIdx === -1 ? hdrText.length - hmStart.index : closeIdx + 2 - hmStart.index;
      if ((bytesRead === hdrBuf.length && closeIdx === -1) || headerSpan > 16_384) {
        malformed.push({
          artifact: withBase(bundleRel),
          source: withBase(bundleRel),
          reason: "Invalid provenance comment header: exceeds 16384 characters.",
        });
        continue;
      }
      if (closeIdx === -1) {
        if (hdrText[scanStart] === "{") {
          malformed.push({
            artifact: withBase(bundleRel),
            source: withBase(bundleRel),
            reason: "Invalid provenance comment header: unterminated JSON block comment.",
          });
        }
        continue;
      }
      const bodyStr = hdrText.slice(bodyStart, closeIdx).trim();
      if (!bodyStr.startsWith("{")) continue;
      const meta = JSON.parse(bodyStr);
      const hasSources = isPlainObj(meta) && Object.hasOwn(meta, "sources");
      const hasSourceHashes = isPlainObj(meta) && Object.hasOwn(meta, "sourceHashes");
      const srcMap = isPlainObj(meta)
        ? isPlainObj(meta.sources)
          ? meta.sources
          : isPlainObj(meta.sourceHashes)
          ? meta.sourceHashes
          : !hasSources && !hasSourceHashes
          ? meta
          : null
        : null;
      if (srcMap && typeof srcMap === "object" && !Array.isArray(srcMap)) {
        for (const [srcRel, exp] of Object.entries(srcMap)) verifySourceHash(bundleRel, srcRel, exp);
      }
    } catch (err) {
      malformed.push({
        artifact: withBase(bundleRel),
        source: withBase(bundleRel),
        reason: `Invalid provenance comment header: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  return { checked, changed, missing, malformed };
}

export function checkManifestCoverage(rootAbs, isRegularFileFn = null, isWithinRootFn = null, filterOpts = null) {
  const isReg =
    isRegularFileFn ||
    ((p) => {
      try {
        return existsSync(p) && statSync(p).isFile();
      } catch {
        return false;
      }
    });
  const baseRel = filterOpts?.baseRel ? String(filterOpts.baseRel).replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") : "";
  const withBase = (rel) => (baseRel ? `${baseRel}/${rel}` : rel);
  const manifestRel = ["_ds_manifest.json", ".dsaf/ds-manifest.json"].find(
    (rel) => isReg(join(rootAbs, rel)) && !filterOpts?.isIgnoredRel?.(withBase(rel))
  );
  if (!manifestRel) {
    return { manifestFound: false, manifestFile: null, totalShipped: 0, uncovered: [] };
  }
  const reportedManifest = withBase(manifestRel);
  let manifestDoc;
  try {
    const manifestAbs = join(rootAbs, manifestRel);
    if (statSync(manifestAbs).size > 5_000_000) {
      throw new Error(`Manifest file exceeds 5 MB limit: ${reportedManifest}`);
    }
    const decoded = decodeSourceBytes(readFileSync(manifestAbs));
    if (decoded === null) {
      throw new Error("Binary or unsupported text encoding.");
    }
    manifestDoc = JSON.parse(decoded.replace(/^\uFEFF/, ""));
  } catch (err) {
    return {
      manifestFound: true,
      manifestFile: reportedManifest,
      parseError: safeErr(err),
      totalShipped: 0,
      uncovered: [],
      declaresFiles: false,
    };
  }
  const registered = new Set();
  const collectPaths = (list) => {
    for (const it of Array.isArray(list) ? list : []) {
      const p = typeof it === "string" ? it : it?.path || it?.file;
      if (typeof p === "string" && p.trim()) registered.add(p.trim().replace(/\\/g, "/").replace(/^\.\//, ""));
    }
  };
  const compList = Array.isArray(manifestDoc?.components)
    ? manifestDoc.components
    : Array.isArray(manifestDoc?.components?.files)
    ? manifestDoc.components.files
    : null;
  collectPaths(manifestDoc?.entries);
  collectPaths(compList);
  collectPaths(manifestDoc?.templates);
  collectPaths(manifestDoc?.allowlist);

  const shipped = [];
  for (const dirRel of ["components", "src/components", "templates"]) {
    const dirAbs = join(rootAbs, dirRel);
    if (!existsSync(dirAbs) || !statSync(dirAbs).isDirectory()) continue;
    if (isWithinRootFn && !isWithinRootFn(safeRealpath(dirAbs))) continue;
    try {
      for (const e of readdirSync(dirAbs, { withFileTypes: true })) {
        if (!e.isFile()) continue;
        if (/\.(?:test|spec|stories)\./i.test(e.name)) continue;
        if (!/\.(?:tsx|jsx|ts|js|vue|svelte|html)$/i.test(e.name)) continue;
        if (/^index\./i.test(e.name)) continue;
        const full = join(dirAbs, e.name);
        if (isWithinRootFn && !isWithinRootFn(safeRealpath(full))) continue;
        const relLocal = relative(rootAbs, full).replace(/\\/g, "/");
        if (filterOpts?.isShippedExcluded?.(withBase(relLocal), relLocal)) continue;
        shipped.push(relLocal);
      }
    } catch {}
  }

  const uncovered = shipped.filter((p) => !registered.has(p)).map((p) => withBase(p));
  // A generated `dsaf-ds-manifest/1` summary lists no files unless `components.files` is populated (`files.length > 0`); `dsaf check` only reports gaps against a manifest that declares files.
  const hasNestedComponentFiles =
    Array.isArray(manifestDoc?.components?.files) && manifestDoc.components.files.length > 0;
  const declaresFiles =
    ["entries", "components", "templates", "allowlist"].some((k) => Array.isArray(manifestDoc?.[k])) ||
    hasNestedComponentFiles;
  return { manifestFound: true, manifestFile: reportedManifest, totalShipped: shipped.length, uncovered, declaresFiles };
}

function collectScopedIntegrity(root, scopedRoot, cleanScope, config, isRegularFile, isWithinRoot, rawReceipts = null) {
  const cfgIgnored = config?.ignores?.length ? ignoreMatcher(config) : null;
  const cfgDir = canonicalizePathWithAncestor(config?.path ? dirname(config.path) : root);
  const rootCanon = canonicalizePathWithAncestor(root);
  const isIgnoredRootRel = (relPath) => {
    if (!cfgIgnored || !relPath) return false;
    const raw = String(relPath).replace(/\\/g, "/").replace(/^\.\//, "");
    if (!raw || isAbsolute(raw) || raw.split(/[\\/]/).includes("..")) return false;
    const relCfg = relative(cfgDir, canonicalizePathWithAncestor(resolve(rootCanon, raw))).replace(/\\/g, "/");
    return Boolean(relCfg && relCfg !== ".." && !relCfg.startsWith("../") && !isAbsolute(relCfg) && cfgIgnored(relCfg));
  };
  const inScopeRel = (relPath) => {
    if (!cleanScope) return true;
    const norm = String(relPath || "").replace(/\\/g, "/").replace(/^\.\//, "");
    return norm === cleanScope || norm.startsWith(`${cleanScope}/`);
  };
  const filterReceiptList = (list) =>
    (list || []).filter((item) => {
      const src = item?.source && !isAbsolute(item.source) && !item.source.split(/[\\/]/).includes("..") ? item.source : ".dsaf/waivers.json";
      if (isIgnoredRootRel(src) || (item?.path && isIgnoredRootRel(item.path))) return false;
      if (cleanScope && !inScopeRel(src) && (!item?.path || !inScopeRel(item.path))) return false;
      return true;
    });
  const filteredChanged = rawReceipts ? filterReceiptList(rawReceipts.changed) : [];
  const filteredMissing = rawReceipts ? filterReceiptList(rawReceipts.missing) : [];
  const filteredMalformed = rawReceipts ? filterReceiptList(rawReceipts.malformed) : [];
  const filteredCheckedEntries = rawReceipts && Array.isArray(rawReceipts.checkedEntries) ? filterReceiptList(rawReceipts.checkedEntries) : null;
  const filteredSources = filteredCheckedEntries
    ? [...new Set([...filteredCheckedEntries.map((x) => x.source), ...filteredMalformed.map((x) => x.source)].filter(Boolean))]
    : rawReceipts?.sourcesRead || [];
  const receipts = rawReceipts
    ? {
        ...rawReceipts,
        checked: filteredCheckedEntries ? filteredCheckedEntries.length : rawReceipts.checked,
        sourcesRead: filteredSources,
        changed: filteredChanged,
        missing: filteredMissing,
        malformed: filteredMalformed,
      }
    : null;
  const scopeIsDir = Boolean(cleanScope && scopedRoot !== root && existsSync(scopedRoot) && statSync(scopedRoot).isDirectory());

  const provRoot = checkArtifactProvenance(root, isRegularFile, {
    baseRel: "",
    isEntryExcluded: (art, src) => (cleanScope && !inScopeRel(src) && !inScopeRel(art)) || isIgnoredRootRel(src) || isIgnoredRootRel(art),
    skipManifestFile: (rel) => isIgnoredRootRel(rel),
    skipMalformedManifest: (rel) => Boolean(cleanScope && !inScopeRel(rel)),
    isBundleIgnored: (rel) => (cleanScope && !inScopeRel(rel)) || isIgnoredRootRel(rel),
  });
  let provCheck = provRoot;
  if (scopeIsDir) {
    const provScoped = checkArtifactProvenance(scopedRoot, isRegularFile, {
      baseRel: cleanScope,
      isEntryExcluded: (art, src, b) => isIgnoredRootRel(`${b}/${src}`) || isIgnoredRootRel(`${b}/${art}`),
      skipManifestFile: (rel, b) => isIgnoredRootRel(`${b}/${rel}`),
      isBundleIgnored: (rel, b) => isIgnoredRootRel(`${b}/${rel}`),
    });
    const mergeUniq = (a, b) => {
      const seen = new Set();
      const res = [];
      for (const item of [...a, ...b]) {
        const k = `${item.artifact || ""}\0${item.source || ""}\0${item.reason || ""}`;
        if (seen.has(k)) continue;
        seen.add(k);
        res.push(item);
      }
      return res;
    };
    provCheck = {
      checked: provRoot.checked + provScoped.checked,
      changed: mergeUniq(provRoot.changed, provScoped.changed),
      missing: mergeUniq(provRoot.missing, provScoped.missing),
      malformed: mergeUniq(provRoot.malformed, provScoped.malformed),
    };
  }

  const covRoot = checkManifestCoverage(root, isRegularFile, isWithinRoot, {
    baseRel: "",
    isIgnoredRel: isIgnoredRootRel,
    isShippedExcluded: (relFull) => isIgnoredRootRel(relFull) || (cleanScope && !inScopeRel(relFull)),
  });
  const covScoped = scopeIsDir
    ? checkManifestCoverage(scopedRoot, isRegularFile, isWithinRoot, {
        baseRel: cleanScope,
        isIgnoredRel: isIgnoredRootRel,
        isShippedExcluded: (relFull) => isIgnoredRootRel(relFull),
      })
    : null;
  const covList = [];
  if (covScoped?.declaresFiles) covList.push(covScoped);
  if (covRoot.declaresFiles && (!cleanScope || covRoot.totalShipped > 0)) covList.push(covRoot);
  const covCheck = covScoped?.manifestFound
    ? covScoped
    : cleanScope && (!covRoot.manifestFound || (!covRoot.parseError && covRoot.totalShipped === 0) || (covRoot.parseError && !inScopeRel(covRoot.manifestFile)))
    ? { manifestFound: false, manifestFile: null, totalShipped: 0, uncovered: [] }
    : covRoot;

  return { isIgnoredRootRel, inScopeRel, provCheck, covCheck, covList, receipts };
}

/**
 * The receipt, provenance and manifest checks above as catalog findings for `dsaf check` / `dsaf audit`
 * (file paths relative to the target). Empty when the files those checks read are absent.
 */
export function integrityFindings(targetDir, options = {}) {
  const root = resolve(targetDir);
  const rootReal = safeRealpath(root);
  const isWithinRoot = withinRootFn(rootReal);
  const isRegularFile = (p) => {
    try {
      return existsSync(p) && statSync(p).isFile() && isWithinRoot(safeRealpath(p));
    } catch {
      return false;
    }
  };
  const readBoundedUtf8 = (p, maxBytes = 2_000_000) => {
    if (!isRegularFile(p)) return null;
    const st = statSync(p);
    if (!st.isFile() || st.size > maxBytes) return null;
    return decodeSourceBytes(readFileSync(p));
  };
  const { cleanScope, scopedRoot } = resolveDoctorScope(root, options.scope);
  const out = [];
  const reflex = (ruleId, file, message) => out.push({ ruleId, tier: "reflex", severity: "warning", file, line: 1, message });
  const rawReceipts = inspectEvidenceReceipts(root, scopedRoot, cleanScope, {}, rootReal, isWithinRoot);
  const { isIgnoredRootRel, provCheck: prov, covList, receipts } = collectScopedIntegrity(
    root,
    scopedRoot,
    cleanScope,
    options.config || null,
    isRegularFile,
    isWithinRoot,
    rawReceipts
  );

  for (const c of receipts.changed) {
    reflex("dsaf/waiver-receipt-drift", c.source, `Evidence receipt of '${c.path}' (${c.entry}) no longer matches the file bytes. Re-verify it, then run: dsaf doctor --refresh-receipts`);
  }
  for (const m of receipts.missing) {
    reflex("dsaf/waiver-receipt-drift", m.source, `Evidence file '${m.path}' (${m.entry}) has a receipt but no longer exists. Re-verify it, then run: dsaf doctor --refresh-receipts`);
  }
  for (const bad of receipts.malformed) {
    const loc = bad.source && !isAbsolute(bad.source) && !bad.source.split(/[\\/]/).includes("..") ? bad.source : ".dsaf/waivers.json";
    reflex("dsaf/waiver-receipt-drift", loc, `Malformed evidence receipt${bad.path ? ` ('${bad.path}')` : ""}: ${bad.reason}`);
  }

  // `artifacts[].output` is free text in provenance.json: only a path inside the target becomes the finding's file.
  const provFile = (a) => (isAbsolute(a) || a.split(/[\\/]/).includes("..") ? "." : a);
  for (const c of prov.changed) {
    const pf = provFile(c.artifact);
    if (isIgnoredRootRel(pf) || isIgnoredRootRel(c.source)) continue;
    reflex("dsaf/provenance-stale", pf, `Source '${c.source}' changed after ${c.artifact} recorded its SHA-256. Rebuild the token outputs and refresh the provenance hashes.`);
  }
  for (const m of prov.missing) {
    const pf = provFile(m.artifact);
    if (isIgnoredRootRel(pf) || isIgnoredRootRel(m.source)) continue;
    reflex("dsaf/provenance-stale", pf, `Source '${m.source}' recorded in ${m.artifact} no longer exists. Rebuild the token outputs and refresh the provenance hashes.`);
  }
  for (const bad of prov.malformed) {
    const pf = provFile(bad.artifact || ".dsaf/provenance.json");
    if (isIgnoredRootRel(pf) || (bad.source && isIgnoredRootRel(bad.source))) continue;
    reflex("dsaf/provenance-stale", pf, `Malformed provenance entry for '${bad.source || bad.artifact}': ${bad.reason}`);
  }

  const seenUncovered = new Set();
  for (const cov of covList) {
    for (const file of cov.uncovered) {
      if (isIgnoredRootRel(file) || seenUncovered.has(file)) continue;
      seenUncovered.add(file);
      out.push({
        ruleId: "dsaf/manifest-coverage-gap",
        tier: "finish",
        severity: "note",
        file,
        line: 1,
        message: `Shipped file is not listed in ${cov.manifestFile}. Add it to 'components' / 'templates' / 'entries', or to 'allowlist' when it is left out on purpose.`,
      });
    }
  }
  return out;
}

// The self-test suite lives in doctor-selftest.mjs and is loaded only for --self-test, so normal doctor runs never parse it.
async function runSelfTest() {
  let selfTest;
  try {
    selfTest = await import("./doctor-selftest.mjs");
  } catch (err) {
    if (err?.code !== "ERR_MODULE_NOT_FOUND" || !String(err.message).includes("doctor-selftest.mjs")) throw err;
    console.error("ERROR: dsaf doctor --self-test needs doctor-selftest.mjs, and the self-test suites are not part of the published package. Run them from a repository checkout of cyberskill-official/dsaf.");
    return 2;
  }
  return selfTest.runSelfTest({
    DOCTOR_MODULE_URL: import.meta.url,
    DOCTOR_VERSION,
    findTokenFiles,
    integrityFindings,
    refreshReceipts,
    renderDoctorText,
    runDoctor,
  });
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      json: { type: "boolean", default: false },
      out: { type: "string" },
      scope: { type: "string" },
      config: { type: "string" },
      profile: { type: "string" },
      "rule-set": { type: "string" },
      "max-file-size": { type: "string" },
      "ds-css": { type: "string", multiple: true, default: [] },
      "refresh-receipts": { type: "boolean", default: false },
      offline: { type: "boolean", default: false },
      "self-test": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    console.log(cliUsage("Usage: node skill/scripts/doctor.mjs [target-dir] [--scope <subdir>] [--config <file>] [--profile <p>] [--rule-set <ver>] [--max-file-size <bytes>] [--ds-css <path>] [--refresh-receipts] [--offline] [--json] [--out <file>] [--self-test] [--help]"));
    process.exit(0);
  }
  if (values["self-test"]) process.exit(await runSelfTest());

  if (positionals.length > 1) {
    throw new Error(`Unexpected extra positional argument '${positionals[1]}'. Pass a single [target-dir].`);
  }
  if (positionals.length > 0 && positionals[0].trim().length === 0) {
    throw new Error("Target directory must be a non-empty path.");
  }
  const assertNotFlagValue = (val, flagName) => {
    const trimmed = String(val ?? "").trim();
    if (trimmed.startsWith("--") || trimmed === "-h") {
      throw new Error(`Invalid value '${val}' for ${flagName} (looks like a CLI flag; provide an explicit value instead).`);
    }
  };
  if (positionals.length > 0) assertNotFlagValue(positionals[0], "<target-dir>");
  if (values.scope !== undefined) assertNotFlagValue(values.scope, "--scope");
  if (values.out !== undefined) assertNotFlagValue(values.out, "--out");
  if (values.config !== undefined) {
    assertNotFlagValue(values.config, "--config");
    if (!String(values.config).trim()) throw new Error("Option '--config' must be a non-empty file path.");
  }
  if (values.profile !== undefined) assertNotFlagValue(values.profile, "--profile");
  if (values["rule-set"] !== undefined) assertNotFlagValue(values["rule-set"], "--rule-set");
  if (values["max-file-size"] !== undefined) assertNotFlagValue(values["max-file-size"], "--max-file-size");
  if (values.profile !== undefined) assertGateProfile(String(values.profile));
  if (values["rule-set"] !== undefined) {
    if (!String(values["rule-set"]).trim()) throw new Error("Option '--rule-set' cannot be empty. Expected a version such as 2026.12.");
    parseRuleSet(values["rule-set"]);
  }
  const cliMaxFileBytes = values["max-file-size"] !== undefined ? (() => {
    const s = String(values["max-file-size"]).trim();
    if (!/^\d+$/.test(s)) throw new Error(`Invalid --max-file-size '${values["max-file-size"]}'. Expected a non-negative integer.`);
    return Number(s);
  })() : undefined;
  const target = positionals.length > 0 ? positionals[0] : ".";
  const absRoot = resolve(target);
  if (!existsSync(absRoot) || !statSync(absRoot).isDirectory()) {
    throw new Error(`Target directory not found: ${absRoot}`);
  }
  const { scopedRoot } = resolveDoctorScope(absRoot, values.scope);
  const cliDsCss = values["ds-css"] || [];
  for (const val of cliDsCss) assertNotFlagValue(val, "--ds-css");
  if (cliDsCss.some((x) => typeof x !== "string" || x.trim().length === 0 || x.split(",").some((p) => p.trim().length === 0))) {
    throw new Error("Parameter '--ds-css' must be a non-empty file path.");
  }
  if (cliDsCss.length > 0) {
    discoverExternalDsCss(scopedRoot, cliDsCss, [absRoot]);
  }
  const outRootDirs = [...new Set([absRoot, process.cwd()])];
  if (values.out !== undefined) {
    assertWritableOutputFile(values.out, "--out", { rootDirs: outRootDirs });
  }
  if (values["refresh-receipts"]) {
    const refreshed = refreshReceipts(target, {
      scope: values.scope,
      version: DOCTOR_VERSION,
    });
    const refreshJson = JSON.stringify(refreshed, null, 2) + "\n";
    if (values.out) {
      writeValidatedOutputFile(values.out, refreshJson, { label: "--out", rootDirs: outRootDirs });
    }
    process.stdout.write(refreshJson);
    return exitAfterStdoutFlush(0);
  }
  const noUpdateCheck =
    Boolean(values.offline) ||
    process.env.DSAF_OFFLINE === "1" ||
    process.env.DSAF_OFFLINE === "true" ||
    process.env.DSAF_NO_UPDATE_CHECK === "1" ||
    process.env.DSAF_NO_UPDATE_CHECK === "true" ||
    process.env.CI === "true" ||
    process.env.CI === "1";
  const updateStatus = await checkLatestVersion({
    currentVersion: DOCTOR_VERSION,
    cacheOnly: noUpdateCheck,
    timeoutMs: 1200,
  });
  const report = runDoctor(target, {
    scope: values.scope,
    ...(values.config !== undefined ? { configPath: values.config } : {}),
    ...(values.profile !== undefined ? { profile: values.profile } : {}),
    ...(values["rule-set"] !== undefined ? { ruleSet: values["rule-set"] } : {}),
    ...(cliMaxFileBytes !== undefined ? { maxFileBytes: cliMaxFileBytes } : {}),
    dsCss: values["ds-css"],
    offline: noUpdateCheck,
    updateStatus,
    home: (() => {
      try {
        return homedir(); // throws on Windows when USERPROFILE is empty
      } catch {
        return "";
      }
    })(),
  });
  const jsonStr = JSON.stringify(report, null, 2) + "\n";
  if (values.out) {
    writeValidatedOutputFile(values.out, jsonStr, { label: "--out", rootDirs: outRootDirs });
  }
  process.stdout.write(values.json ? jsonStr : renderDoctorText(report));
  return exitAfterStdoutFlush(report.passed ? 0 : 1);
}

if (isDirectCliEntry(import.meta.url)) {
  try {
    await main();
  } catch (err) {
    console.error("ERROR:", safeErr(err));
    process.exit(errorExitCode(err));
  }
}
