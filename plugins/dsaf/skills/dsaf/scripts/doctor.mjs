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

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { computeFileReceipt, verifyReceiptMap } from "./audit-diff.mjs";
import { probeRuntimeDeps } from "./audit-runtime.mjs";
import { scanTarget } from "./audit-tokens.mjs";
import { auditDesignMd } from "./audit-design-md.mjs";
import { assertGateProfile, assertWritableOutputFile, applyCentralWaivers, applyGateProfile, DEFAULT_GATE_PROFILE, errorExitCode, exitAfterStdoutFlush, isDirectCliEntry, loadWaivers, parseRuleSet, writeValidatedOutputFile } from "./ci-report.mjs";
import { applyConfigRules, ignoreMatcher, loadConfig, loadEffectiveConfig } from "./config.mjs";
import { describeCustomRules } from "./custom-rules.mjs";
import { checkTarget, discoverExternalDsCss, installAgentHook } from "./dsaf-hook.mjs";
import { hasDesignTokenEvidence } from "./recon.mjs";
import { collectMcpTargets, stripYamlComments } from "./update.mjs";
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
      const parsed = JSON.parse(readFileSync(absPath, "utf8"));
      return Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof parsed.schema === "string" && /^dsaf-/i.test(parsed.schema));
    }
    const buf = Buffer.alloc(1024);
    const fd = openSync(absPath, "r");
    try {
      const n = readSync(fd, buf, 0, 1024, 0);
      const head = buf.slice(0, n).toString("utf8");
      return /"schema"\s*:\s*"dsaf-/i.test(head);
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

function findTokenFiles(root, maxDirs = 10_000, maxMatches = 500) {
  const matches = [];
  const rootReal = safeRealpath(root);
  const isTokenRootDir = /^(?:tokens|design-tokens)$/i.test(basename(resolve(root)));
  const isWithinRoot = withinRootFn(rootReal);
  const ciFs = process.platform === "darwin" || process.platform === "win32";
  const seenDirs = new Set([ciFs ? rootReal.toLowerCase() : rootReal]);
  const queue = [root];
  let visitedDirs = 0;
  while (queue.length > 0 && visitedDirs < maxDirs && matches.length < maxMatches) {
    const dir = queue.shift();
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
      if (e.isSymbolicLink()) {
        try {
          const targetReal = (realpathSync.native || realpathSync)(full);
          if (!isWithinRoot(targetReal)) continue;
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
            const rawJson = readFileSync(full, "utf8");
            if (!hasDesignTokenEvidence(rawJson).valid) continue;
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

function collectReceiptCandidates(root, scopedRoot, cleanScope, options, isWithinRoot) {
  const candidates = [];
  const seen = new Set();
  const addCandidate = (absPath, displayRel, isWaiversFile) => {
    const key = process.platform === "darwin" || process.platform === "win32" ? resolve(absPath).toLowerCase() : resolve(absPath);
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ absPath, displayRel, isWaiversFile });
  };

  addCandidate(join(root, ".dsaf/waivers.json"), ".dsaf/waivers.json", true);
  if (cleanScope) {
    addCandidate(join(scopedRoot, ".dsaf/waivers.json"), `${cleanScope}/.dsaf/waivers.json`, true);
  }
  addCandidate(join(root, "scores.json"), "scores.json", false);
  if (cleanScope) {
    addCandidate(join(scopedRoot, "scores.json"), `${cleanScope}/scores.json`, false);
  }
  if (typeof options.waiversPath === "string" && options.waiversPath.trim()) {
    const absW = resolve(root, options.waiversPath.trim());
    if (!isWithinRoot(absW)) throw new Error(`Waivers path escapes target root: ${options.waiversPath}`);
    addCandidate(absW, relative(root, absW).replace(/\\/g, "/") || "waivers.json", true);
  }
  if (typeof options.scoresPath === "string" && options.scoresPath.trim()) {
    const absS = resolve(root, options.scoresPath.trim());
    if (!isWithinRoot(absS)) throw new Error(`Scores path escapes target root: ${options.scoresPath}`);
    addCandidate(absS, relative(root, absS).replace(/\\/g, "/") || "scores.json", false);
  }
  return candidates;
}

function inspectEvidenceReceipts(root, scopedRoot, cleanScope, options, rootReal, isWithinRoot) {
  let checked = 0;
  const changed = [];
  const missing = [];
  const malformed = [];
  const sourcesRead = [];

  const dsafDirCheck = isSymlinkContained(rootReal, join(root, ".dsaf"), isWithinRoot);
  const dsafDirUnsafe = dsafDirCheck.exists && (!dsafDirCheck.valid || !dsafDirCheck.isDir);
  if (dsafDirCheck.exists && !dsafDirCheck.valid) {
    malformed.push({ source: ".dsaf", entry: ".dsaf", path: ".dsaf", reason: dsafDirCheck.reason });
  }
  if (cleanScope) {
    const scopedDsafCheck = isSymlinkContained(rootReal, join(scopedRoot, ".dsaf"), isWithinRoot);
    if (scopedDsafCheck.exists && !scopedDsafCheck.valid) {
      malformed.push({
        source: `${cleanScope}/.dsaf`,
        entry: `${cleanScope}/.dsaf`,
        path: `${cleanScope}/.dsaf`,
        reason: scopedDsafCheck.reason,
      });
    }
  }

  const candidates = collectReceiptCandidates(root, scopedRoot, cleanScope, options, isWithinRoot);
  for (const cand of candidates) {
    if (cand.displayRel === ".dsaf/waivers.json" && dsafDirUnsafe) continue;
    const parentCheck = isSymlinkContained(rootReal, dirname(cand.absPath), isWithinRoot);
    if (parentCheck.exists && !parentCheck.valid) {
      malformed.push({ source: cand.displayRel, entry: "parent", path: cand.displayRel, reason: parentCheck.reason });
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
      parsed = JSON.parse(readFileSync(cand.absPath, "utf8"));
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
      for (const item of res.changed) changed.push({ source: cand.displayRel, entry: c.label, ...item });
      for (const item of res.missing) missing.push({ source: cand.displayRel, entry: c.label, ...item });
      for (const item of res.malformed) malformed.push({ source: cand.displayRel, entry: c.label, ...item });
    }
  }

  return { checked, changed, missing, malformed, sourcesRead };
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
  if (dsafDirCheck.exists && !dsafDirCheck.valid) {
    throw new Error(`.dsaf: ${dsafDirCheck.reason}`);
  }
  if (cleanScope) {
    const scopedDsafCheck = isSymlinkContained(rootReal, join(scopedRoot, ".dsaf"), isWithinRoot);
    if (scopedDsafCheck.exists && !scopedDsafCheck.valid) {
      throw new Error(`${cleanScope}/.dsaf: ${scopedDsafCheck.reason}`);
    }
  }

  const candidates = collectReceiptCandidates(root, scopedRoot, cleanScope, options, isWithinRoot);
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
    const parentCheck = isSymlinkContained(rootReal, dirname(cand.absPath), isWithinRoot);
    if (parentCheck.exists && !parentCheck.valid) {
      throw new Error(`${cand.displayRel}: ${parentCheck.reason}`);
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
      parsed = JSON.parse(readFileSync(cand.absPath, "utf8"));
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
    return readFileSync(p, "utf8");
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
    const stale = [...versions].filter((v) => v !== currentVersion);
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
  const designDoc = [".dsaf-guardrails/AGENTS-dsaf-rules.md", "DESIGN.md", "AGENTS.md"].find((p) => isRegularFile(join(root, p)));
  let designMdSummary = null;
  if (isRegularFile(join(root, "DESIGN.md"))) {
    try {
      const dmAudit = auditDesignMd(join(root, "DESIGN.md"), { rootDir: root });
      designMdSummary = {
        file: "DESIGN.md",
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
        file: "DESIGN.md",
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
      tokCheck.detail = `${tokCheck.detail} | DESIGN.md audit error: ${designMdSummary.error}`;
    } else {
      const dmNote = `DESIGN.md (${designMdSummary.format}): ${designMdSummary.contrastFailures} contrast fail(s), ${designMdSummary.completenessGaps} completeness gap(s)`;
      tokCheck.detail = `${tokCheck.detail} | ${dmNote}`;
      if (designMdSummary.contrastFailures > 0 || designMdSummary.unresolvedAliases > 0) {
        tokCheck.status = "ACTION";
        tokCheck.fix = "Fix failing DESIGN.md contrast pairs (>= 4.5:1 WCAG 2.2 AA) and run npx @cyberskill/dsaf design-md DESIGN.md";
        if (designMdSummary.failingPairs.length > 0) {
          tokCheck.samples = designMdSummary.failingPairs.slice(0, 4);
        }
      }
    }
  }
  checks.push(tokCheck);

  // 3. Edit-time agent hook
  const hookCandidates = [".claude/settings.json", ".cursor/hooks.json", ".codex/dsaf-hook.json", ".codex/hooks.json"];
  const installedHooks = [];
  for (const hc of hookCandidates) {
    const abs = join(root, hc);
    if (!isRegularFile(abs)) continue;
    try {
      const raw = readBoundedUtf8(abs);
      if (raw !== null && /dsaf-hook|(?:\bdsaf(?:\.mjs)?|@cyberskill\/dsaf(?:@[^\s"'`]+)?)\s+hook\b/i.test(raw)) {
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
      return /(?:(?<![A-Za-z0-9_@./-])cyberskill-official\/dsaf@|check-design-discipline|dsaf-regression-gate|audit-(?:pipeline|tokens|runtime|diff|figma-diff)\.mjs|dsaf-hook\.mjs|(?:\bdsaf(?:\.mjs)?|@cyberskill\/dsaf(?:@[^\s"'`]+)?)\s+(?:audit|check|tokens|hook|doctor|runtime|diff|figma-diff|scorecard)\b)/i.test(active);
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
  let waivers = null;
  let waiversError = null;
  let waiversErrorPath = cleanScope ? `${cleanScope}/.dsaf/waivers.json` : ".dsaf/waivers.json";
  if (options.waivers !== undefined) {
    waivers = options.waivers;
  } else {
    let curWaiverDir = scopedRoot;
    try {
      waivers = loadWaivers(scopedRoot);
      if (!waivers && scopedRoot !== root) {
        curWaiverDir = root;
        waivers = loadWaivers(root);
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
  const relFromScoped = (f) =>
    isRootWaiverFile(f)
      ? (relative(root, resolve(waivers?.dir || root, ".dsaf/waivers.json")).replace(/\\/g, "/") || ".dsaf/waivers.json")
      : relative(root, resolve(scopedRoot, String(f || ""))).replace(/\\/g, "/") || ".";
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
    const cfgDir = cfg.path ? dirname(cfg.path) : root;
    const keepTok = (item) => {
      if (isRootWaiverFile(item?.file)) return true;
      const relFromCfg = relative(cfgDir, resolve(scopedRoot, String(item?.file || ""))).replace(/\\/g, "/");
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
      doc = JSON.parse(readFileSync(abs, "utf8"));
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
        if (art && art.sources && typeof art.sources === "object") {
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
      let firstLine = "";
      try {
        const hdrBuf = Buffer.alloc(16_400);
        const bytesRead = readSync(fd, hdrBuf, 0, hdrBuf.length, 0);
        firstLine = hdrBuf.toString("utf8", 0, bytesRead).split(/\r?\n/, 1)[0] || "";
      } finally {
        closeSync(fd);
      }
      if (firstLine.length > 16_384) {
        malformed.push({
          artifact: withBase(bundleRel),
          source: withBase(bundleRel),
          reason: "Invalid provenance comment header: first line exceeds 16384 characters.",
        });
        continue;
      }
      const hmStart = /\/\*\s*@(?:ds-bundle|dsaf-provenance):\s*/.exec(firstLine);
      if (!hmStart) continue;
      const closeIdx = firstLine.indexOf("*/", hmStart.index + hmStart[0].length);
      if (closeIdx === -1) continue;
      const bodyStr = firstLine.slice(hmStart.index + hmStart[0].length, closeIdx).trim();
      if (!(bodyStr.startsWith("{") && bodyStr.endsWith("}"))) continue;
      const meta = JSON.parse(bodyStr);
      const srcMap = meta?.sources || meta?.sourceHashes || meta;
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
    manifestDoc = JSON.parse(readFileSync(manifestAbs, "utf8"));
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
  const cfgDir = config?.path ? dirname(config.path) : root;
  const isIgnoredRootRel = (relPath) => {
    if (!cfgIgnored || !relPath) return false;
    const raw = String(relPath).replace(/\\/g, "/").replace(/^\.\//, "");
    if (!raw || isAbsolute(raw) || raw.split(/[\\/]/).includes("..")) return false;
    const relCfg = relative(cfgDir, resolve(root, raw)).replace(/\\/g, "/");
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
  const receipts = rawReceipts
    ? {
        ...rawReceipts,
        changed: filterReceiptList(rawReceipts.changed),
        missing: filterReceiptList(rawReceipts.missing),
        malformed: filterReceiptList(rawReceipts.malformed),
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
    return readFileSync(p, "utf8");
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

function runSelfTest() {
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-doctor-test-"));
  try {
    // The CLI reads user-scope MCP configs from the home directory: spawned runs get an empty fake home, never the real one.
    const selfTestHome = join(scratch, "self-test-home");
    mkdirSync(selfTestHome, { recursive: true });
    process.env.HOME = selfTestHome;
    process.env.USERPROFILE = selfTestHome;
    // 1. Healthy project with matching guardrails, hook, CI, clean CSS
    const good = join(scratch, "healthy");
    mkdirSync(join(good, ".dsaf-guardrails"), { recursive: true });
    mkdirSync(join(good, ".github/workflows"), { recursive: true });
    mkdirSync(join(good, "src"), { recursive: true });
    writeFileSync(join(good, "src/tokens.css"), ":root { --ink: #111827; }\n");
    writeFileSync(join(good, ".dsaf-guardrails/check-design-discipline.mjs"), `// Generated by DSAF v${DOCTOR_VERSION}\n`);
    writeFileSync(join(good, ".dsaf-guardrails/AGENTS-dsaf-rules.md"), `# DSAF (v${DOCTOR_VERSION})\n`);
    writeFileSync(join(good, ".github/workflows/ci.yml"), "name: CI\nrun: npx @cyberskill/dsaf tokens .\n");
    writeFileSync(join(good, "src/app.css"), ".btn { color: var(--ink); }\n");
    installAgentHook({ agent: "codex", dir: good });
    const cacheUp = join(scratch, "cache-up.json");
    writeFileSync(cacheUp, JSON.stringify({ latestVersion: DOCTOR_VERSION, checkedAt: new Date().toISOString() }));

    const rGood = runDoctor(good, { cachePath: cacheUp });
    assert.equal(rGood.schema, "dsaf-doctor/1");
    assert.equal(rGood.passed, true);
    assert.equal(rGood.checks.find((c) => c.id === "cli_and_guardrail_parity").status, "OK");
    assert.equal(rGood.checks.find((c) => c.id === "edit_time_hook").status, "OK", "Must detect .codex/hooks.json");
    assert.equal(rGood.checks.find((c) => c.id === "ci_regression_gate").status, "OK");
    assert.equal(rGood.checks.find((c) => c.id === "waiver_and_floor_hygiene").status, "OK");
    assert.equal(rGood.checks.find((c) => c.id === "cli_update_freshness").status, "OK");

    // 2. Stale guardrails, newer tokens, missing hook, active Floor violation -> ACTION, outdated CLI -> WARN
    const bad = join(scratch, "drifted");
    mkdirSync(join(bad, ".dsaf-guardrails"), { recursive: true });
    mkdirSync(join(bad, "src"), { recursive: true });
    const gPath = join(bad, ".dsaf-guardrails/check-design-discipline.mjs");
    writeFileSync(gPath, "// Generated by DSAF v0.2.0\n");
    const past = new Date(Date.now() - 60_000);
    utimesSync(gPath, past, past);
    writeFileSync(join(bad, "src/tokens.css"), ":root { --ink: #111827; }\n");
    writeFileSync(join(bad, "src/bad.css"), ".btn { transition: all 200ms; }\n");
    const cacheOutdated = join(scratch, "cache-old.json");
    writeFileSync(cacheOutdated, JSON.stringify({ latestVersion: "9999.9.9", checkedAt: new Date().toISOString() }));

    const rBad = runDoctor(bad, { cachePath: cacheOutdated });
    assert.equal(rBad.passed, false);
    assert.equal(rBad.checks.find((c) => c.id === "cli_and_guardrail_parity").status, "WARN");
    assert.equal(rBad.checks.find((c) => c.id === "tokens_and_docs_freshness").status, "WARN");
    assert.equal(rBad.checks.find((c) => c.id === "edit_time_hook").status, "WARN");
    assert.equal(rBad.checks.find((c) => c.id === "waiver_and_floor_hygiene").status, "ACTION");
    assert.equal(rBad.checks.find((c) => c.id === "cli_update_freshness").status, "WARN");

    // 3. Round 2 regressions: nested tokens/*.json discovery, AGENTS-dsaf-rules.md parens version parse,
    // valid Reflex waivers not flagged as unused ignores
    const r2Doc = join(scratch, "r2-healthy");
    mkdirSync(join(r2Doc, "tokens"), { recursive: true });
    mkdirSync(join(r2Doc, ".dsaf-guardrails"), { recursive: true });
    mkdirSync(join(r2Doc, "src"), { recursive: true });
    writeFileSync(join(r2Doc, "tokens/color.json"), JSON.stringify({ bg: { $type: "color", $value: "#ffffff" } }));
    writeFileSync(
      join(r2Doc, ".dsaf-guardrails/AGENTS-dsaf-rules.md"),
      "# DSAF Design System Discipline Rules (v0.9.1, Mode C, Stack: tailwind)\n"
    );
    writeFileSync(
      join(r2Doc, "src/mail.css"),
      [
        "/* dsaf-ignore dsaf/hardcoded-color -- brand email gradient fallback */",
        ".mail { color: #1d4ed8; }",
      ].join("\n")
    );
    writeFileSync(
      join(r2Doc, "src/Nudge.tsx"),
      [
        "// dsaf-ignore dsaf/off-grid-spacing -- 1px optical icon alignment nudge",
        `export const Nudge = () => <span style={{ margin: "13px" }} />;`,
      ].join("\n")
    );
    const r2Res = runDoctor(r2Doc, { cachePath: cacheUp, version: DOCTOR_VERSION });
    assert.equal(r2Res.checks.find((c) => c.id === "tokens_and_docs_freshness").status, "OK", "Must discover tokens/color.json");
    assert.equal(r2Res.checks.find((c) => c.id === "cli_and_guardrail_parity").status, "WARN", "Must parse v0.9.1 inside AGENTS-dsaf-rules.md parens");
    assert.equal(r2Res.checks.find((c) => c.id === "waiver_and_floor_hygiene").status, "OK", "Valid Reflex waivers must pass without false unused-ignore warnings");

    // 4. Round 3 regressions: multi-DTCG Floor count, >1500-file workflow check, --scope, dsaf-audit-output skip
    const r3Doc = join(scratch, "r3-doctor");
    mkdirSync(join(r3Doc, "assets"), { recursive: true });
    mkdirSync(join(r3Doc, ".github/workflows"), { recursive: true });
    mkdirSync(join(r3Doc, "dsaf-audit-output"), { recursive: true });
    mkdirSync(join(r3Doc, "apps/web/src"), { recursive: true });
    mkdirSync(join(r3Doc, "apps/legacy/tokens"), { recursive: true });
    for (let i = 0; i < 1510; i++) {
      writeFileSync(join(r3Doc, `assets/f${i}.txt`), "x");
    }
    writeFileSync(join(r3Doc, ".github/workflows/ci.yml"), "name: CI\nrun: dsaf audit .\n");
    writeFileSync(join(r3Doc, "dsaf-audit-output/tokens.json"), JSON.stringify({ bg: { $type: "color", $value: "#ffffff" } }));
    writeFileSync(join(r3Doc, "apps/web/src/ok.css"), ".btn { color: var(--ink); }\n");
    writeFileSync(join(r3Doc, "apps/web/src/auth-token.json"), JSON.stringify({ token: "x" }));
    writeFileSync(
      join(r3Doc, "apps/legacy/tokens/color.json"),
      JSON.stringify({
        light: {
          surface: { default: { $type: "color", $value: "#ffffff" } },
          text: {
            primary: { $type: "color", $value: "#f8fafc" },
            muted: { $type: "color", $value: "#e2e8f0" },
          },
        },
        dark: {
          surface: { default: { $type: "color", $value: "#0b0f19" } },
          text: { primary: { $type: "color", $value: "#111827" } },
        },
      })
    );
    const r3Full = runDoctor(r3Doc, { cachePath: cacheUp, offline: true });
    assert.equal(r3Full.checks.find((c) => c.id === "ci_regression_gate").status, "OK", "Must detect .github/workflows beyond 1500-file cap");
    assert.equal(r3Full.checks.find((c) => c.id === "tokens_and_docs_freshness").status, "OK", "Must find apps/legacy tokens but skip dsaf-audit-output");
    assert.match(
      r3Full.checks.find((c) => c.id === "tokens_and_docs_freshness").detail,
      /^1 token file\(s\)/,
      "Must count only apps/legacy/tokens/color.json (skipping dsaf-audit-output and auth-token.json)"
    );
    assert.match(
      r3Full.checks.find((c) => c.id === "waiver_and_floor_hygiene").detail,
      /3 Floor finding\(s\)/,
      "All 3 DTCG contrast Floor errors at line 1 must be counted"
    );
    const r3Scoped = runDoctor(r3Doc, { cachePath: cacheUp, offline: true, scope: "apps/web" });
    assert.equal(r3Scoped.checks.find((c) => c.id === "waiver_and_floor_hygiene").status, "OK", "--scope apps/web must ignore apps/legacy Floor errors");

    // Wave 5: Artifact Provenance Freshness & Manifest Coverage
    {
      const provDir = join(scratch, "w5-prov");
      mkdirSync(join(provDir, "tokens"), { recursive: true });
      mkdirSync(join(provDir, "dist"), { recursive: true });
      mkdirSync(join(provDir, "src/components"), { recursive: true });
      const tokSrc = join(provDir, "tokens/base.json");
      writeFileSync(tokSrc, JSON.stringify({ color: { primary: { $type: "color", $value: "#1d4ed8" } } }));
      const tokReceipt = computeFileReceipt(provDir, "tokens/base.json");
      writeFileSync(join(provDir, "tokens/provenance.json"), JSON.stringify({ sources: { "tokens/base.json": tokReceipt } }));
      writeFileSync(
        join(provDir, "dist/tokens.css"),
        `/* @dsaf-provenance: ${JSON.stringify({ sources: { "tokens/base.json": tokReceipt } })} */\n:root { --primary: #1d4ed8; }\n`
      );
      writeFileSync(join(provDir, "src/components/Button.tsx"), "export const Button = () => null;\n");
      writeFileSync(join(provDir, "src/components/Badge.tsx"), "export const Badge = () => null;\n");
      writeFileSync(join(provDir, "_ds_manifest.json"), JSON.stringify({ components: ["src/components/Button.tsx"] }));

      const provDoc1 = runDoctor(provDir, { offline: true });
      assert.equal(provDoc1.checks.find((c) => c.id === "artifact_provenance").status, "OK");
      assert.equal(provDoc1.checks.find((c) => c.id === "manifest_coverage").status, "WARN", "Unregistered Badge.tsx must warn");

      // Mutate source token -> provenance becomes stale
      writeFileSync(tokSrc, JSON.stringify({ color: { primary: { $type: "color", $value: "#1e40af" } } }));
      const provDoc2 = runDoctor(provDir, { offline: true });
      assert.equal(provDoc2.checks.find((c) => c.id === "artifact_provenance").status, "WARN");
      assert.ok(provDoc2.checks.find((c) => c.id === "artifact_provenance").changed.length >= 1);

      // The same checks as `dsaf check` findings: one per stale source hash (JSON + bundle header), one per unlisted file.
      assert.deepEqual(
        integrityFindings(provDir).map((f) => `${f.ruleId} ${f.tier} ${f.file}`),
        [
          "dsaf/provenance-stale reflex tokens/provenance.json",
          "dsaf/provenance-stale reflex dist/tokens.css",
          "dsaf/manifest-coverage-gap finish src/components/Badge.tsx",
        ]
      );
      writeFileSync(join(provDir, "_ds_manifest.json"), JSON.stringify({ schema: "dsaf-ds-manifest/1", components: { count: 2 } }));
      assert.equal(integrityFindings(provDir).some((f) => f.ruleId === "dsaf/manifest-coverage-gap"), false, "a manifest without file lists is not a coverage list");
      assert.equal(runDoctor(provDir, { offline: true }).checks.find((c) => c.id === "manifest_coverage").status, "OK");

      writeFileSync(join(provDir, "_ds_manifest.json"), JSON.stringify({ schema: "dsaf-ds-manifest/1", components: { count: 1, files: [] } }));
      assert.equal(integrityFindings(provDir).some((f) => f.ruleId === "dsaf/manifest-coverage-gap"), false, "empty components.files summary must not emit manifest-coverage-gap");
      assert.equal(runDoctor(provDir, { offline: true }).checks.find((c) => c.id === "manifest_coverage").status, "OK");

      writeFileSync(join(provDir, "_ds_manifest.json"), JSON.stringify({ schema: "dsaf-ds-manifest/1", components: { count: 1, files: ["src/components/Button.tsx"] } }));
      const dsFilesCov = runDoctor(provDir, { offline: true }).checks.find((c) => c.id === "manifest_coverage");
      assert.equal(dsFilesCov.status, "WARN", "dsaf-ds-manifest/1 with components.files must flag unregistered Badge.tsx");
      assert.deepEqual(dsFilesCov.samples, ["src/components/Badge.tsx"]);

      writeFileSync(join(provDir, "_ds_manifest.json"), "{bad-json");
      const parseErrCov = runDoctor(provDir, { offline: true }).checks.find((c) => c.id === "manifest_coverage");
      assert.equal(parseErrCov.status, "ACTION", "Malformed manifest must report ACTION parse error");
      assert.match(parseErrCov.detail, /could not be parsed as JSON/);
    }

    // 5. Round 4 regressions: --scope path normalization between audit-tokens and dsaf-hook
    const r4ScopeDir = join(scratch, "r4-scope");
    mkdirSync(join(r4ScopeDir, "apps/web/src"), { recursive: true });
    mkdirSync(join(r4ScopeDir, "apps/web/tokens"), { recursive: true });
    writeFileSync(
      join(r4ScopeDir, "apps/web/src/Nudge.tsx"),
      [
        "// dsaf-ignore dsaf/off-grid-spacing -- 1px optical icon alignment nudge",
        "export const Nudge = () => <span style={{ margin: '13px' }} />;",
      ].join("\n")
    );
    writeFileSync(
      join(r4ScopeDir, "apps/web/src/bad.css"),
      ["/* dsaf-ignore dsaf/no-outline-none-naked -- skip */", ".x:focus { outline: none; }"].join("\n")
    );
    writeFileSync(
      join(r4ScopeDir, "apps/web/src/stale.css"),
      ["/* dsaf-ignore dsaf/important-override -- no violation here */", ".ok { color: var(--ink); }"].join("\n")
    );
    writeFileSync(
      join(r4ScopeDir, "apps/web/tokens/color.json"),
      JSON.stringify({
        light: {
          surface: { default: { $type: "color", $value: "#ffffff" } },
          text: { primary: { $type: "color", $value: "#f8fafc" } },
        },
      })
    );
    const r4Res = runDoctor(r4ScopeDir, { cachePath: cacheUp, offline: true, scope: "apps/web" });
    const r4Hygiene = r4Res.checks.find((c) => c.id === "waiver_and_floor_hygiene");
    assert.equal(r4Hygiene.status, "ACTION");
    assert.match(r4Hygiene.detail, /2 Floor finding\(s\), 1 rejected Floor waiver\(s\), 1 unused ignore\(s\)/);
    assert.ok(r4Hygiene.samples.every((s) => s.startsWith("apps/web/")), `All scoped samples must be normalized relative to root: ${JSON.stringify(r4Hygiene.samples)}`);
    assert.ok(!r4Hygiene.samples.some((s) => s.includes("Nudge.tsx")), "Valid audit-tokens Reflex waiver must not emit unused-ignore under --scope");

    // 6. Round 5 regression: valid waiver + stale ignore on the SAME line must still report 1 unused ignore
    const r5SameLineDir = join(scratch, "r5-same-line");
    mkdirSync(join(r5SameLineDir, "src"), { recursive: true });
    writeFileSync(
      join(r5SameLineDir, "src/dual.css"),
      ".x { color: #ff00aa; } /* dsaf-ignore dsaf/hardcoded-color -- brand gradient fallback */ /* dsaf-ignore dsaf/off-grid-spacing -- stale unused ignore comment */\n"
    );
    const r5SameRes = runDoctor(r5SameLineDir, { cachePath: cacheUp, offline: true });
    assert.equal(r5SameRes.checks.find((c) => c.id === "waiver_and_floor_hygiene").status, "WARN");
    assert.match(
      r5SameRes.checks.find((c) => c.id === "waiver_and_floor_hygiene").detail,
      /1 unused dsaf-ignore directive\(s\)/,
      "Stale ignore sharing a line with a handled waiver must not be suppressed"
    );

    // 7. Round 8 regression: prerelease guardrail version drift detection
    const r8PreDir = join(scratch, "r8-prerelease");
    mkdirSync(join(r8PreDir, ".dsaf-guardrails"), { recursive: true });
    writeFileSync(join(r8PreDir, ".dsaf-guardrails/check-design-discipline.mjs"), `// DSAF v${DOCTOR_VERSION}-rc.1\n`);
    writeFileSync(join(r8PreDir, ".dsaf-guardrails/AGENTS-dsaf-rules.md"), `# DSAF v${DOCTOR_VERSION}-rc.1\n`);
    const r8PreRes = runDoctor(r8PreDir, { cachePath: cacheUp, offline: true });
    const r8Parity = r8PreRes.checks.find((c) => c.id === "cli_and_guardrail_parity");
    assert.equal(r8Parity.status, "WARN", "Prerelease guardrail version must flag drift against stable CLI");
    assert.match(r8Parity.detail, new RegExp(`v${DOCTOR_VERSION.replaceAll(".", "\\.")}-rc\\.1`));

    // 8. Round 10 regression (R10-A1-03): --scope must reject parent traversal & escaping symlinks
    const r10Outside = join(scratch, "r10-doc-outside");
    mkdirSync(r10Outside, { recursive: true });
    symlinkSync(r10Outside, join(r4ScopeDir, "escape-link"));
    assert.throws(() => runDoctor(join(r4ScopeDir, "apps"), { scope: "..", offline: true }), /escapes target root/);
    assert.throws(() => runDoctor(r4ScopeDir, { scope: "escape-link", offline: true }), /escapes target root/);

    // 9. Round 11 regression (R11-A1-04): --scope "/" must reject escape; intra-repo absolute path must work cleanly
    assert.throws(() => runDoctor(r4ScopeDir, { scope: "/", offline: true }), /escapes target root/);
    const r11AbsDoc = runDoctor(r4ScopeDir, { scope: join(r4ScopeDir, "apps/web"), cachePath: cacheUp, offline: true });
    assert.equal(
      r11AbsDoc.checks.find((c) => c.id === "waiver_and_floor_hygiene").status,
      "ACTION",
      "Intra-repo absolute --scope must scan apps/web cleanly"
    );

    // 10. Round 12 regression (R12-A1-01): symlinked target + canonical realpath --scope must not emit ../ traversal samples
    const r12DocLink = join(scratch, "r12-doc-link");
    symlinkSync(r4ScopeDir, r12DocLink);
    const r12RealWeb = realpathSync(join(r4ScopeDir, "apps/web"));
    const r12RealRoot = realpathSync(r4ScopeDir);
    const r12ScopedRes = runDoctor(r12DocLink, { scope: r12RealWeb, cachePath: cacheUp, offline: true });
    const r12ScopedHygiene = r12ScopedRes.checks.find((c) => c.id === "waiver_and_floor_hygiene");
    assert.ok(r12ScopedHygiene.samples.length > 0 && r12ScopedHygiene.samples.every((s) => s.startsWith("apps/web/")));
    const r12RootRes = runDoctor(r12DocLink, { scope: r12RealRoot, cachePath: cacheUp, offline: true });
    const r12RootHygiene = r12RootRes.checks.find((c) => c.id === "waiver_and_floor_hygiene");
    assert.ok(r12RootHygiene.samples.length > 0 && r12RootHygiene.samples.every((s) => !s.startsWith("../")));

    // 11. Round 13 regression (R13-A1-02): auto-update workflow and commented workflows must not satisfy ci_regression_gate
    const r13AutoUpOnly = join(scratch, "r13-autoup-only");
    mkdirSync(join(r13AutoUpOnly, ".github/workflows"), { recursive: true });
    writeFileSync(
      join(r13AutoUpOnly, ".github/workflows/dsaf-auto-update.yml"),
      "name: DSAF Auto Update\non:\n  schedule:\n    - cron: '0 9 * * 1'\njobs:\n  update:\n    steps:\n      - run: npx -y @cyberskill/dsaf@latest update . --all-agents --json\n"
    );
    assert.equal(
      runDoctor(r13AutoUpOnly, { cachePath: cacheUp, offline: true }).checks.find((c) => c.id === "ci_regression_gate").status,
      "WARN",
      "Auto-update workflow alone must not satisfy ci_regression_gate"
    );
    writeFileSync(
      join(r13AutoUpOnly, ".github/workflows/comment-only.yml"),
      "name: Lint\non: push\njobs:\n  lint:\n    steps:\n      - run: echo ok # npx @cyberskill/dsaf check .\n      # uses: cyberskill-official/dsaf@v2026\n"
    );
    assert.equal(
      runDoctor(r13AutoUpOnly, { cachePath: cacheUp, offline: true }).checks.find((c) => c.id === "ci_regression_gate").status,
      "WARN",
      "Commented-out DSAF workflow must not satisfy ci_regression_gate"
    );
    writeFileSync(
      join(r13AutoUpOnly, ".github/workflows/gate.yml"),
      "name: DSAF\non: pull_request\njobs:\n  dsaf:\n    steps:\n      - uses: cyberskill-official/dsaf@v2026\n"
    );
    assert.equal(
      runDoctor(r13AutoUpOnly, { cachePath: cacheUp, offline: true }).checks.find((c) => c.id === "ci_regression_gate").status,
      "OK",
      "Workflow using cyberskill-official/dsaf@v2026 must satisfy ci_regression_gate"
    );

    // 12. Round 14 regressions (R14-A1-01, R14-A1-04): DSAF tokens.json artifacts & auth/*/tokens.json exclusions + non-dir .github/workflows guard
    const r14Rep = join(scratch, "r14-report-art");
    mkdirSync(join(r14Rep, ".dsaf-guardrails"), { recursive: true });
    mkdirSync(join(r14Rep, "src"), { recursive: true });
    mkdirSync(join(r14Rep, "reports"), { recursive: true });
    mkdirSync(join(r14Rep, "auth/google"), { recursive: true });
    writeFileSync(join(r14Rep, ".dsaf-guardrails/AGENTS-dsaf-rules.md"), `# DSAF v${DOCTOR_VERSION}\n`);
    const oldMs = Date.now() - 10_000;
    writeFileSync(join(r14Rep, "src/tokens.css"), ":root { --fg: #0f172a; }\n");
    utimesSync(join(r14Rep, "src/tokens.css"), oldMs / 1000, oldMs / 1000);
    utimesSync(join(r14Rep, ".dsaf-guardrails/AGENTS-dsaf-rules.md"), (oldMs + 500) / 1000, (oldMs + 500) / 1000);
    writeFileSync(join(r14Rep, "reports/tokens.json"), JSON.stringify({ schema: "dsaf-tokens/2", drift: {} }));
    writeFileSync(join(r14Rep, "auth/google/tokens.json"), JSON.stringify({ access: "secret" }));
    mkdirSync(join(r14Rep, ".github"), { recursive: true });
    writeFileSync(join(r14Rep, ".github/workflows"), "not-a-directory\n");
    const r14Doc = runDoctor(r14Rep, { cachePath: cacheUp, offline: true });
    const r14TokChk = r14Doc.checks.find((c) => c.id === "tokens_and_docs_freshness");
    assert.equal(r14TokChk.status, "OK", "reports/tokens.json artifact must not trigger guardrail staleness");
    assert.match(r14TokChk.detail, /^1 token file\(s\) in sync/, "Only src/tokens.css should count as a project token file");
    assert.equal(r14Doc.checks.find((c) => c.id === "ci_regression_gate").status, "WARN", "Non-directory .github/workflows must yield WARN instead of ENOTDIR");

    const r14NoTok = join(scratch, "r14-no-tok");
    mkdirSync(join(r14NoTok, "auth/google"), { recursive: true });
    writeFileSync(join(r14NoTok, "auth/google/tokens.json"), JSON.stringify({ access: "secret" }));
    assert.equal(
      runDoctor(r14NoTok, { cachePath: cacheUp, offline: true }).checks.find((c) => c.id === "tokens_and_docs_freshness").status,
      "WARN",
      "auth/google/tokens.json alone must not satisfy tokens_and_docs_freshness"
    );

    // Round 15 regression (R15-A1-04): versioned @cyberskill/dsaf@latest hook recognition & EISDIR guards on guardrail/hook paths
    const r15DocDir = join(scratch, "r15-dir-paths");
    mkdirSync(join(r15DocDir, ".dsaf-guardrails/check-design-discipline.mjs"), { recursive: true });
    mkdirSync(join(r15DocDir, ".claude/settings.json"), { recursive: true });
    mkdirSync(join(r15DocDir, ".cursor"), { recursive: true });
    writeFileSync(join(r15DocDir, ".cursor/hooks.json"), JSON.stringify({ cmd: "npx -y @cyberskill/dsaf@latest hook stdin --tier floor" }));
    const r15Doc = runDoctor(r15DocDir, { cachePath: cacheUp, offline: true });
    assert.equal(r15Doc.checks.find((c) => c.id === "edit_time_hook").status, "OK", "Versioned @cyberskill/dsaf@latest hook must satisfy edit_time_hook");
    assert.equal(r15Doc.checks.find((c) => c.id === "cli_and_guardrail_parity").status, "WARN", "Directory at guardrail script path must WARN without EISDIR crash");

    const r15PinnedDir = join(scratch, "r15-pinned-hook");
    mkdirSync(join(r15PinnedDir, ".claude"), { recursive: true });
    writeFileSync(join(r15PinnedDir, ".claude/settings.json"), JSON.stringify({ cmd: `npx -y @cyberskill/dsaf@${DOCTOR_VERSION} hook stdin` }));
    assert.equal(runDoctor(r15PinnedDir, { cachePath: cacheUp, offline: true }).checks.find((c) => c.id === "edit_time_hook").status, "OK");

    // Round 16 regression (R16-A1-05): --out "" / "   " / <existing-dir> must fail upfront with exit 2
    const docSelfPath = fileURLToPath(import.meta.url);
    assert.equal(spawnSync(process.execPath, [docSelfPath, r15PinnedDir, "--out", "", "--offline", "--json"], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [docSelfPath, r15PinnedDir, "--out", "   ", "--offline", "--json"], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [docSelfPath, r15PinnedDir, "--out", r15PinnedDir, "--offline", "--json"], { encoding: "utf8" }).status, 2);

    // Round 17 regressions (R17-A1-07, R17-A1-16): reject empty/whitespace --scope, --ds-css, and empty positional target
    assert.throws(() => runDoctor(r15PinnedDir, { scope: "   ", cachePath: cacheUp, offline: true }), /Parameter '--scope' must be a non-empty/);
    assert.throws(() => runDoctor(r15PinnedDir, { scope: "", cachePath: cacheUp, offline: true }), /Parameter '--scope' must be a non-empty/);
    assert.throws(() => runDoctor(r15PinnedDir, { dsCss: [""], cachePath: cacheUp, offline: true }), /Parameter '--ds-css' must be a non-empty/);
    assert.equal(spawnSync(process.execPath, [docSelfPath, r15PinnedDir, "--ds-css", "", "--offline"], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [docSelfPath, r15PinnedDir, "--scope", "   ", "--offline"], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [docSelfPath, "", "--offline"], { encoding: "utf8" }).status, 2);

    // Round 18 regressions (R18-A1-04, R18-A1-06, R18-A1-11):
    // 1. String dsCss passed programmatically must reach checkTarget()
    const r18DocDir = join(scratch, "r18-doc-dscss");
    mkdirSync(join(r18DocDir, "src"), { recursive: true });
    writeFileSync(join(r18DocDir, "src/btn.css"), ".btn:focus { outline: none; }\n");
    const r18ExtDs = join(scratch, "r18-ext-ds.css");
    writeFileSync(r18ExtDs, ".btn:focus-within { box-shadow: 0 0 0 2px #000000; }\n");
    assert.equal(
      runDoctor(r18DocDir, { cachePath: cacheUp, offline: true }).checks.find((c) => c.id === "waiver_and_floor_hygiene").status,
      "ACTION"
    );
    assert.equal(
      runDoctor(r18DocDir, { dsCss: r18ExtDs, cachePath: cacheUp, offline: true }).checks.find((c) => c.id === "waiver_and_floor_hygiene").status,
      "OK"
    );

    // 2. CLI rejects invalid target, empty --ds-css, and extra positionals BEFORE mutating HOME/.dsaf/update-check.json
    const r18Home = join(scratch, "r18-clean-home");
    mkdirSync(r18Home, { recursive: true });
    for (const cliBad of [
      [join(scratch, "missing-doc-target")],
      [r18DocDir, "--ds-css", ""],
      [r18DocDir, r18DocDir],
    ]) {
      const badRun = spawnSync(process.execPath, [docSelfPath, ...cliBad], {
        env: { ...process.env, HOME: r18Home, USERPROFILE: r18Home, DSAF_NO_UPDATE_CHECK: "0" },
        encoding: "utf8",
      });
      assert.equal(badRun.status, 2);
    }
    assert.equal(existsSync(join(r18Home, ".dsaf/update-check.json")), false, "Failed CLI prechecks must never write HOME update-check.json");

    // Round 19 regression (R19-A1-05): broken symlink --out / ancestor rejects BEFORE writing HOME/.dsaf/update-check.json
    const r19DocHome = join(scratch, "r19-doc-home");
    mkdirSync(r19DocHome, { recursive: true });
    symlinkSync(join(scratch, "missing-out-dir"), join(scratch, "broken-doc-dir"));
    const brokenOutRun = spawnSync(process.execPath, [docSelfPath, r18DocDir, "--out", join(scratch, "broken-doc-dir/report.json")], {
      env: { ...process.env, HOME: r19DocHome, USERPROFILE: r19DocHome, DSAF_NO_UPDATE_CHECK: "0" },
      encoding: "utf8",
    });
    assert.equal(brokenOutRun.status, 2);
    assert.equal(existsSync(join(r19DocHome, ".dsaf/update-check.json")), false);

    // Round 21 regressions (R21-A1-L5, R21-A1-L7, R21-A1-L8):
    // 1. Ahead-of-latest cache wording must not claim 'matches latest'
    const r21AheadCache = join(scratch, "r21-ahead-cache.json");
    writeFileSync(
      r21AheadCache,
      JSON.stringify({ schema: "dsaf-update-cache/1", latestVersion: "0.0.1", checkedAt: new Date().toISOString() })
    );
    const r21AheadRes = runDoctor(r18DocDir, { cachePath: r21AheadCache, offline: true });
    const r21AheadDetail = r21AheadRes.checks.find((c) => c.id === "cli_update_freshness").detail;
    assert.match(r21AheadDetail, /is ahead of npm latest v0\.0\.1/);
    assert.doesNotMatch(r21AheadDetail, /matches latest/);

    // 2. --scope probes runtime deps inside <scope>/node_modules first
    const r21Mono = join(scratch, "r21-mono");
    mkdirSync(join(r21Mono, "apps/web/node_modules/playwright"), { recursive: true });
    writeFileSync(join(r21Mono, "apps/web/package.json"), JSON.stringify({ name: "web-app", private: true }));
    writeFileSync(join(r21Mono, "apps/web/node_modules/playwright/package.json"), JSON.stringify({ name: "playwright", main: "index.cjs" }));
    writeFileSync(join(r21Mono, "apps/web/node_modules/playwright/index.cjs"), "exports.chromium = {};\n");
    const r21MonoDoc = runDoctor(r21Mono, { scope: "apps/web", cachePath: cacheUp, offline: true });
    assert.equal(r21MonoDoc.checks.find((c) => c.id === "runtime_deps").status, "OK");

    // 3. Regular file blocking nested --out parent gives clean contextual error (not raw ENOTDIR)
    const r21FileBlk = join(scratch, "r21-file-block.txt");
    writeFileSync(r21FileBlk, "blocking file\n");
    const r21OutBlkRun = spawnSync(process.execPath, [docSelfPath, r18DocDir, "--offline", "--out", join(r21FileBlk, "doc.json")], {
      encoding: "utf8",
    });
    assert.equal(r21OutBlkRun.status, 2);
    assert.match(r21OutBlkRun.stderr, /is not a (valid )?directory/);
    assert.doesNotMatch(r21OutBlkRun.stderr, /ENOTDIR/);

    // 4. Round 23 regression (#5): CI=true / CI=1 suppresses online update check and disk cache writes
    for (const ciVal of ["true", "1"]) {
      const ciCache = join(scratch, `r23-doc-ci-${ciVal}.json`);
      const ciRun = spawnSync(process.execPath, [docSelfPath, good, "--json"], {
        env: { ...process.env, HOME: r19DocHome, USERPROFILE: r19DocHome, CI: ciVal, DSAF_NO_UPDATE_CHECK: "", DSAF_UPDATE_CACHE: ciCache },
        encoding: "utf8",
      });
      assert.equal(ciRun.status, 0);
      assert.equal(existsSync(ciCache), false);
      const ciReport = JSON.parse(ciRun.stdout);
      assert.doesNotMatch(ciReport.checks.find((c) => c.id === "cli_update_freshness").detail, /\(online\)/);
    }

    // 5. Round 25 regressions (A1-H1 live leaf symlink & symlinked ancestor escape on --out)
    const r25DocSecret = join(scratch, "r25-doc-secret.json");
    const r25DocLiveSym = join(scratch, "r25-doc-live-sym.json");
    writeFileSync(r25DocSecret, '{"untouched":true}');
    symlinkSync(r25DocSecret, r25DocLiveSym);
    assert.equal(spawnSync(process.execPath, [docSelfPath, r18DocDir, "--offline", "--out", r25DocLiveSym], { encoding: "utf8" }).status, 2);
    assert.equal(readFileSync(r25DocSecret, "utf8"), '{"untouched":true}');

    const r25EscOutDir = join(scratch, "r25-esc-outside");
    const r25EscTarget = join(r25EscOutDir, "doc.json");
    const r25DocRepo = join(scratch, "r25-doc-repo");
    mkdirSync(r25EscOutDir, { recursive: true });
    mkdirSync(r25DocRepo, { recursive: true });
    writeFileSync(r25EscTarget, '{"untouched":true}');
    symlinkSync(r25EscOutDir, join(r25DocRepo, "linked-dir"));
    assert.equal(
      spawnSync(process.execPath, [docSelfPath, r25DocRepo, "--offline", "--out", join(r25DocRepo, "linked-dir/doc.json")], { encoding: "utf8" }).status,
      2
    );
    assert.equal(readFileSync(r25EscTarget, "utf8"), '{"untouched":true}');

    const r25DocCliSym = join(scratch, "r25-doc-cli-sym.mjs");
    symlinkSync(docSelfPath, r25DocCliSym);
    assert.equal(spawnSync(process.execPath, [r25DocCliSym, "--help"], { encoding: "utf8" }).status, 0);

    // Round 36 (R35-A1-M2): non-design config JSON files matching token/variable names must not satisfy tokens_and_docs_freshness
    const r36NoTok = join(scratch, "r36-non-design-json");
    mkdirSync(join(r36NoTok, "src"), { recursive: true });
    writeFileSync(join(r36NoTok, "src/token-config.json"), JSON.stringify({ ttl: 600, prefix: "pg" }));
    writeFileSync(join(r36NoTok, "src/variables.json"), JSON.stringify({ PORT: 3000 }));
    writeFileSync(join(r36NoTok, "src/tokenizer.json"), JSON.stringify({ mode: "bpe" }));
    const r36NoTokDoc = runDoctor(r36NoTok, { cachePath: cacheUp, offline: true });
    assert.equal(
      r36NoTokDoc.checks.find((c) => c.id === "tokens_and_docs_freshness").status,
      "WARN",
      "R36 A1-M2: non-design JSON config files must not be misclassified as design-token files"
    );

    // Round 42 (R41-A1-L2): symlinked in-repo token dirs & files must be discovered with cycle & escape guards
    const r42SymRoot = join(scratch, "r42-sym-tokens");
    const r42ExtSecret = join(scratch, "r42-ext-tokens");
    mkdirSync(join(r42SymRoot, "shared"), { recursive: true });
    mkdirSync(join(r42SymRoot, "styles"), { recursive: true });
    mkdirSync(r42ExtSecret, { recursive: true });
    writeFileSync(join(r42SymRoot, "shared/design-tokens.json"), JSON.stringify({ color: { brand: { $type: "color", $value: "#1d4ed8" } } }));
    writeFileSync(join(r42SymRoot, "shared/vars.css"), ":root { --ink: #111111; }\n");
    writeFileSync(join(r42ExtSecret, "tokens.json"), JSON.stringify({ color: { bad: { $type: "color", $value: "#ff0000" } } }));
    symlinkSync(join(r42SymRoot, "shared"), join(r42SymRoot, "linked-dir"));
    symlinkSync(join(r42SymRoot, "shared/vars.css"), join(r42SymRoot, "styles/tokens.css"));
    symlinkSync(r42SymRoot, join(r42SymRoot, "styles/loop-parent"));
    symlinkSync(join(r42ExtSecret, "tokens.json"), join(r42SymRoot, "styles/design-tokens.json"));
    const r42SymToks = findTokenFiles(r42SymRoot);
    assert.ok(r42SymToks.includes("linked-dir/design-tokens.json"), "R42 A1-L2: symlinked token dir must be traversed");
    assert.ok(r42SymToks.includes("styles/tokens.css"), "R42 A1-L2: symlinked CSS token file must be detected");
    assert.equal(r42SymToks.includes("styles/design-tokens.json"), false, "R42 A1-L2: external symlinked token file must be ignored");
    const r42SymDoc = runDoctor(r42SymRoot, { cachePath: cacheUp, offline: true });
    assert.equal(r42SymDoc.checks.find((c) => c.id === "tokens_and_docs_freshness").status, "OK");

    // Round 43 (R42-A1-L2): external symlinks in checks 1-4 (.dsaf-guardrails, DESIGN.md, hooks, .github/workflows) must be ignored
    const r43ExtConf = join(scratch, "r43-ext-conf");
    const r43DocRoot = join(scratch, "r43-doc-ext");
    mkdirSync(join(r43ExtConf, "workflows"), { recursive: true });
    mkdirSync(join(r43DocRoot, ".dsaf-guardrails"), { recursive: true });
    mkdirSync(join(r43DocRoot, ".claude"), { recursive: true });
    mkdirSync(join(r43DocRoot, ".github"), { recursive: true });
    writeFileSync(join(r43ExtConf, "check-design-discipline.mjs"), `// DSAF v${DOCTOR_VERSION}\n`);
    writeFileSync(join(r43ExtConf, "AGENTS.md"), "# Ext\n");
    writeFileSync(join(r43ExtConf, "claude.json"), JSON.stringify({ hooks: { PostToolUse: [{ command: "npx @cyberskill/dsaf hook" }] } }));
    writeFileSync(join(r43ExtConf, "workflows/ci.yml"), "steps:\n  - uses: cyberskill-official/dsaf@v2026\n");
    symlinkSync(join(r43ExtConf, "check-design-discipline.mjs"), join(r43DocRoot, ".dsaf-guardrails/check-design-discipline.mjs"));
    symlinkSync(join(r43ExtConf, "AGENTS.md"), join(r43DocRoot, "AGENTS.md"));
    symlinkSync(join(r43ExtConf, "claude.json"), join(r43DocRoot, ".claude/settings.json"));
    symlinkSync(join(r43ExtConf, "workflows"), join(r43DocRoot, ".github/workflows"));
    const r43DocRes = runDoctor(r43DocRoot, { cachePath: cacheUp, offline: true });
    assert.equal(r43DocRes.checks.find((c) => c.id === "cli_and_guardrail_parity").status, "WARN");
    assert.equal(r43DocRes.checks.find((c) => c.id === "edit_time_hook").status, "WARN");
    assert.equal(r43DocRes.checks.find((c) => c.id === "ci_regression_gate").status, "WARN");

    // Round 48 (A1-M1: Check 6 must skip symlinks escaping target root)
    const r48Out = join(scratch, "r48-outside");
    const r48Repo = join(scratch, "r48-repo");
    mkdirSync(join(r48Out, "sub"), { recursive: true });
    mkdirSync(join(r48Repo, "src"), { recursive: true });
    writeFileSync(join(r48Out, "leak.css"), ".bad:focus { outline: none; color: #ff00aa; }\n");
    writeFileSync(join(r48Out, "sub/dir-leak.css"), ".dir-bad:focus { outline: none; }\n");
    writeFileSync(join(r48Repo, "src/ok.css"), ".ok:focus-visible { outline: 2px solid var(--focus); }\n");
    symlinkSync(join(r48Out, "leak.css"), join(r48Repo, "src/leak-link.css"));
    symlinkSync(join(r48Out, "sub"), join(r48Repo, "src/ext-dir"));
    const r48DocRes = runDoctor(r48Repo, { cachePath: cacheUp, offline: true });
    const r48Hygiene = r48DocRes.checks.find((c) => c.id === "waiver_and_floor_hygiene");
    assert.equal(r48Hygiene?.status, "OK", "R48 A1-M1: doctor Check 6 must ignore symlinks escaping target root");

    // Round 56 (A1-L1: root-level intra-repo symlink target starting with '..' must NOT be falsely rejected):
    const r56DotRepo = join(scratch, "r56-dotdot-repo");
    mkdirSync(join(r56DotRepo, "..theme"), { recursive: true });
    writeFileSync(join(r56DotRepo, "..tokens.css"), ":root { --surface: #ffffff; }\n");
    symlinkSync(join(r56DotRepo, "..tokens.css"), join(r56DotRepo, "tokens.css"));
    writeFileSync(join(r56DotRepo, "..theme/tokens.css"), ":root { --accent: #1d4ed8; }\n");
    symlinkSync(join(r56DotRepo, "..theme"), join(r56DotRepo, "linked-theme"));
    writeFileSync(join(r56DotRepo, "..bad.css"), ".bad:focus { outline: none; }\n");
    symlinkSync(join(r56DotRepo, "..bad.css"), join(r56DotRepo, "bad.css"));
    const r56TokMatches = findTokenFiles(r56DotRepo);
    assert.ok(r56TokMatches.includes("tokens.css"), "R56 A1-L1: findTokenFiles must include symlink to root ..tokens.css");
    assert.ok(r56TokMatches.includes("linked-theme/tokens.css"), "R56 A1-L1: findTokenFiles must traverse symlink to root ..theme");
    const r56DocHygiene = runDoctor(r56DotRepo, { cachePath: cacheUp, offline: true }).checks.find((c) => c.id === "waiver_and_floor_hygiene");
    assert.equal(r56DocHygiene?.status, "ACTION", "R56 A1-L1: runDoctor Check 6 must scan symlink to root ..bad.css");

    // Round 57 (A1-M3 dsaf-regression-gate.yml parity & A1-L3 multi-version v-prefix formatting):
    const r57GateRepo = join(scratch, "r57-gate-repo");
    mkdirSync(join(r57GateRepo, ".dsaf-guardrails"), { recursive: true });
    writeFileSync(join(r57GateRepo, ".dsaf-guardrails/check-design-discipline.mjs"), `// DSAF v${DOCTOR_VERSION}\n`);
    writeFileSync(join(r57GateRepo, ".dsaf-guardrails/AGENTS-dsaf-rules.md"), `# DSAF v${DOCTOR_VERSION}\n`);
    writeFileSync(join(r57GateRepo, ".dsaf-guardrails/dsaf-regression-gate.yml"), "# DSAF v0.9.0\n");
    const r57GateCheck = runDoctor(r57GateRepo, { cachePath: cacheUp, offline: true }).checks.find((c) => c.id === "cli_and_guardrail_parity");
    assert.equal(r57GateCheck?.status, "WARN", "R57 A1-M3: drifted dsaf-regression-gate.yml must trigger WARN");
    assert.match(r57GateCheck?.detail || "", /v0\.9\.0/, "R57 A1-M3: detail must include drifted v0.9.0");

    const r57MultiStale = join(scratch, "r57-multi-stale");
    mkdirSync(join(r57MultiStale, ".dsaf-guardrails"), { recursive: true });
    writeFileSync(join(r57MultiStale, ".dsaf-guardrails/check-design-discipline.mjs"), "// DSAF v0.9.1\n");
    writeFileSync(join(r57MultiStale, ".dsaf-guardrails/AGENTS-dsaf-rules.md"), "# DSAF v0.9.2\n");
    writeFileSync(join(r57MultiStale, ".dsaf-guardrails/dsaf-regression-gate.yml"), `# DSAF v${DOCTOR_VERSION}\n`);
    const r57MultiCheck = runDoctor(r57MultiStale, { cachePath: cacheUp, offline: true }).checks.find((c) => c.id === "cli_and_guardrail_parity");
    assert.equal(r57MultiCheck?.status, "WARN");
    assert.match(r57MultiCheck?.detail || "", /pinned to v0\.9\.1, v0\.9\.2\b/, "R57 A1-L3: all stale versions must carry v prefix");

    // R59 #3: doctor CLI and runDoctor resolve repo-root-relative --ds-css under --scope from external cwd
    {
      const r59Repo = join(scratch, "r59-scope-repo");
      const r59Other = join(scratch, "r59-other-cwd");
      mkdirSync(join(r59Repo, "styles"), { recursive: true });
      mkdirSync(join(r59Repo, "apps/web/src"), { recursive: true });
      mkdirSync(r59Other, { recursive: true });
      writeFileSync(join(r59Repo, "styles/ds.css"), ".btn:focus-visible { outline: 2px solid #1d4ed8; }\n");
      writeFileSync(join(r59Repo, "apps/web/src/app.css"), ".btn { outline: none; }\n");
      const r59Cli = spawnSync(
        process.execPath,
        [fileURLToPath(import.meta.url), r59Repo, "--scope", "apps/web", "--ds-css", "styles/ds.css", "--offline", "--json"],
        { cwd: r59Other, encoding: "utf8" }
      );
      assert.equal(r59Cli.status, 0, `R59 #3: doctor CLI from external cwd failed: ${r59Cli.stderr}`);
      const r59Parsed = JSON.parse(r59Cli.stdout);
      assert.equal(r59Parsed.checks.find((c) => c.id === "waiver_and_floor_hygiene")?.status, "OK");

      const prevCwd = process.cwd();
      process.chdir(r59Other);
      try {
        const r59Api = runDoctor(r59Repo, { scope: "apps/web", dsCss: ["styles/ds.css"], cachePath: cacheUp, offline: true });
        assert.equal(r59Api.checks.find((c) => c.id === "waiver_and_floor_hygiene")?.status, "OK");
      } finally {
        process.chdir(prevCwd);
      }

      // R65 #1: doctor run directly on tokens/ or design-tokens/ dir must detect plain colors.json
      const r65TokRoot = join(scratch, "r65-root", "tokens");
      mkdirSync(join(r65TokRoot, ".dsaf-guardrails"), { recursive: true });
      const r65Guard = join(r65TokRoot, ".dsaf-guardrails/check-design-discipline.mjs");
      const r65Colors = join(r65TokRoot, "colors.json");
      writeFileSync(r65Guard, `// Generated by DSAF v${DOCTOR_VERSION}\n`);
      writeFileSync(r65Colors, JSON.stringify({ color: { primary: { $value: "#112233", $type: "color" } } }));
      const pastSec = Math.floor(Date.now() / 1000) - 60;
      utimesSync(r65Guard, pastSec, pastSec);
      const r65Doc = runDoctor(r65TokRoot, { cachePath: cacheUp, offline: true });
      const r65TokChk = r65Doc.checks.find((c) => c.id === "tokens_and_docs_freshness");
      assert.equal(r65TokChk?.status, "WARN");
      assert.match(r65TokChk?.detail || "", /modified after \.dsaf-guardrails\//, `R65 #1: expected stale token warning on tokens/ root, got: ${r65TokChk?.detail}`);
    }

    // Round 146: reject flag-like values for --out / --scope / <target> without creating literal files in CWD
    {
      const r146Cwd = join(scratch, "r146-flag-cli");
      const r146Proj = join(r146Cwd, "proj");
      mkdirSync(join(r146Proj, "src"), { recursive: true });
      writeFileSync(join(r146Proj, "src/app.css"), ".ok { color: var(--brand); }\n");
      const docSelfPath = fileURLToPath(import.meta.url);
      for (const flagArg of ["--out=-h", "--out=--json", "--scope=--json"]) {
        const res = spawnSync(process.execPath, [docSelfPath, r146Proj, flagArg, "--offline"], {
          cwd: r146Cwd,
          encoding: "utf8",
        });
        assert.equal(res.status, 2, `R146 ${flagArg} expected exit 2, got ${res.status}: ${res.stderr}`);
        assert.match(res.stderr, /CLI flag/i);
      }
      assert.equal(existsSync(join(r146Cwd, "-h")), false);
      assert.equal(existsSync(join(r146Cwd, "--json")), false);
    }

    // R159 A1-2: ci_regression_gate must preserve DSAF commands following quoted '#' and in YAML block scalars
    {
      const r159InlineRepo = join(scratch, "r159-wf-inline");
      mkdirSync(join(r159InlineRepo, ".github/workflows"), { recursive: true });
      writeFileSync(
        join(r159InlineRepo, ".github/workflows/ci.yml"),
        'jobs:\n  gate:\n    steps:\n      - run: echo "Check #1" && npx @cyberskill/dsaf check .\n'
      );
      const r159InlineDoc = runDoctor(r159InlineRepo, { cachePath: cacheUp, offline: true });
      assert.equal(
        r159InlineDoc.checks.find((c) => c.id === "ci_regression_gate")?.status,
        "OK",
        "R159 A1-2: quoted '#' on run line must not hide ci_regression_gate command"
      );

      const r159BlockRepo = join(scratch, "r159-wf-block");
      mkdirSync(join(r159BlockRepo, ".github/workflows"), { recursive: true });
      writeFileSync(
        join(r159BlockRepo, ".github/workflows/ci.yml"),
        'jobs:\n  gate:\n    steps:\n      - run: |\n          TITLE="Gate #1" && npx @cyberskill/dsaf check .\n'
      );
      const r159BlockDoc = runDoctor(r159BlockRepo, { cachePath: cacheUp, offline: true });
      assert.equal(
        r159BlockDoc.checks.find((c) => c.id === "ci_regression_gate")?.status,
        "OK",
        "R159 A1-2: YAML block scalar with quoted '#' must not hide ci_regression_gate command"
      );

      const r159CommentOnlyRepo = join(scratch, "r159-wf-comment-only");
      mkdirSync(join(r159CommentOnlyRepo, ".github/workflows"), { recursive: true });
      writeFileSync(
        join(r159CommentOnlyRepo, ".github/workflows/ci.yml"),
        "jobs:\n  gate:\n    steps:\n      # run: npx @cyberskill/dsaf check .\n      - run: echo hi\n"
      );
      const r159CommentOnlyDoc = runDoctor(r159CommentOnlyRepo, { cachePath: cacheUp, offline: true });
      assert.equal(
        r159CommentOnlyDoc.checks.find((c) => c.id === "ci_regression_gate")?.status,
        "WARN",
        "R159 A1-2: commented-out workflow line must still report WARN"
      );

      const r160ApostropheCommentRepo = join(scratch, "r160-wf-apostrophe-comment");
      mkdirSync(join(r160ApostropheCommentRepo, ".github/workflows"), { recursive: true });
      writeFileSync(
        join(r160ApostropheCommentRepo, ".github/workflows/ci.yml"),
        "jobs:\n  gate:\n    steps:\n      - run: |\n          echo It's ready!\n          # npx @cyberskill/dsaf check .\n"
      );
      const r160ApostropheDoc = runDoctor(r160ApostropheCommentRepo, { cachePath: cacheUp, offline: true });
      assert.equal(
        r160ApostropheDoc.checks.find((c) => c.id === "ci_regression_gate")?.status,
        "WARN",
        "R160: unmatched apostrophe in YAML block scalar must not hide commented # dsaf command on next line"
      );

      const r160ApostropheLiveRepo = join(scratch, "r160-wf-apostrophe-live");
      mkdirSync(join(r160ApostropheLiveRepo, ".github/workflows"), { recursive: true });
      writeFileSync(
        join(r160ApostropheLiveRepo, ".github/workflows/ci.yml"),
        "jobs:\n  gate:\n    steps:\n      - run: |\n          echo It's ready!\n          npx @cyberskill/dsaf check .\n"
      );
      const r160LiveDoc = runDoctor(r160ApostropheLiveRepo, { cachePath: cacheUp, offline: true });
      assert.equal(
        r160LiveDoc.checks.find((c) => c.id === "ci_regression_gate")?.status,
        "OK",
        "R160: live dsaf command after apostrophe line in YAML block scalar must still detect OK"
      );
    }

    // DESIGN.md contrast-fail detection, healthy DESIGN.md summary, and external symlink guard
    {
      const dmFailRepo = join(scratch, "dm-contrast-fail");
      mkdirSync(join(dmFailRepo, "src"), { recursive: true });
      writeFileSync(join(dmFailRepo, "src/tokens.css"), ":root { --ink: #0f172a; }\n");
      writeFileSync(
        join(dmFailRepo, "DESIGN.md"),
        `---
version: "2026.12.5"
name: "Bad Contrast"
colors:
  canvas: "#ffffff"
  ink: "#cbd5e1"
  primary: "#38bdf8"
  on-primary: "#ffffff"
---
# Bad Contrast
`
      );
      const dmFailRes = runDoctor(dmFailRepo, { cachePath: cacheUp, offline: true });
      const dmFailChk = dmFailRes.checks.find((c) => c.id === "tokens_and_docs_freshness");
      assert.equal(dmFailRes.passed, false);
      assert.equal(dmFailChk?.status, "ACTION", "DESIGN.md contrast failure must flag ACTION in check #2");
      assert.ok(dmFailChk?.designMdSummary?.contrastFailures >= 2);
      assert.ok(dmFailChk?.designMdSummary?.completenessGaps > 0);
      assert.match(dmFailChk?.detail || "", /contrast fail\(s\)/);
      assert.match(renderDoctorText(dmFailRes), /design\.md: contrastFailures=/);

      const dmGoodRepo = join(scratch, "dm-contrast-pass");
      mkdirSync(join(dmGoodRepo, ".dsaf-guardrails"), { recursive: true });
      mkdirSync(join(dmGoodRepo, ".github/workflows"), { recursive: true });
      mkdirSync(join(dmGoodRepo, "src"), { recursive: true });
      writeFileSync(join(dmGoodRepo, "src/tokens.css"), ":root { --ink: #0f172a; }\n");
      writeFileSync(join(dmGoodRepo, ".dsaf-guardrails/check-design-discipline.mjs"), `// Generated by DSAF v${DOCTOR_VERSION}\n`);
      writeFileSync(join(dmGoodRepo, ".dsaf-guardrails/AGENTS-dsaf-rules.md"), `# DSAF v${DOCTOR_VERSION}\n`);
      writeFileSync(join(dmGoodRepo, ".github/workflows/ci.yml"), "name: CI\nrun: npx @cyberskill/dsaf tokens .\n");
      installAgentHook({ agent: "codex", dir: dmGoodRepo });
      writeFileSync(
        join(dmGoodRepo, "DESIGN.md"),
        `---
version: "2026.12.5"
name: "Good Contrast"
colors:
  canvas: "#ffffff"
  ink: "#0f172a"
  ink-muted: "#475569"
  ink-subtle: "#52525b"
  primary: "#1d4ed8"
  primary-hover: "#1e40af"
  primary-focus: "#1e3a8a"
  primary-pressed: "#172554"
  primary-disabled: "#e2e8f0"
  on-primary: "#ffffff"
  focus-ring: "#1d4ed8"
  error: "#b91c1c"
  success: "#15803d"
  dark:
    canvas: "#0b1120"
    ink: "#f8fafc"
    ink-muted: "#cbd5e1"
    ink-subtle: "#a1a1aa"
    primary: "#60a5fa"
    primary-hover: "#93c5fd"
    primary-focus: "#3b82f6"
    primary-pressed: "#bfdbfe"
    primary-disabled: "#1e293b"
    on-primary: "#0b1120"
    focus-ring: "#93c5fd"
    error: "#fca5a5"
    success: "#86efac"
---
# Good Contrast
## Note on Font Substitutes
## Photography Geometry
## Whitespace Philosophy
## Collapsing Strategy
## Signature Components
## Known Gaps
## Iteration Guide
Respect prefers-reduced-motion, dir="rtl" RTL logical properties, and :focus-visible focus ring.
`
      );
      const dmGoodRes = runDoctor(dmGoodRepo, { cachePath: cacheUp, offline: true });
      const dmGoodChk = dmGoodRes.checks.find((c) => c.id === "tokens_and_docs_freshness");
      assert.equal(dmGoodRes.passed, true);
      assert.equal(dmGoodChk?.status, "OK");
      assert.equal(dmGoodChk?.designMdSummary?.contrastFailures, 0);
      assert.equal(dmGoodChk?.designMdSummary?.completenessGaps, 0);

      // External symlinked DESIGN.md must be ignored cleanly
      const dmExtDir = join(scratch, "dm-ext-outside");
      const dmSymRepo = join(scratch, "dm-ext-sym-repo");
      mkdirSync(dmExtDir, { recursive: true });
      mkdirSync(join(dmSymRepo, "src"), { recursive: true });
      writeFileSync(join(dmSymRepo, "src/tokens.css"), ":root { --ink: #0f172a; }\n");
      writeFileSync(join(dmExtDir, "DESIGN.md"), "---\ncolors:\n  canvas: '#ffffff'\n  ink: '#cbd5e1'\n---\n");
      symlinkSync(join(dmExtDir, "DESIGN.md"), join(dmSymRepo, "DESIGN.md"));
      const dmSymRes = runDoctor(dmSymRepo, { cachePath: cacheUp, offline: true });
      const dmSymChk = dmSymRes.checks.find((c) => c.id === "tokens_and_docs_freshness");
      assert.equal(dmSymChk?.designMdSummary, undefined, "External symlinked DESIGN.md must be ignored");
      assert.equal(dmSymChk?.status, "OK");
    }

    // Wave 3B: SHA-256 waiver & N/A evidence receipt verification + --refresh-receipts
    {
      const rcRepo = join(scratch, "w3b-receipts");
      const rcOutside = join(scratch, "w3b-outside");
      mkdirSync(join(rcRepo, ".dsaf-guardrails"), { recursive: true });
      mkdirSync(join(rcRepo, ".github/workflows"), { recursive: true });
      mkdirSync(join(rcRepo, ".dsaf"), { recursive: true });
      mkdirSync(join(rcRepo, "src"), { recursive: true });
      mkdirSync(rcOutside, { recursive: true });
      writeFileSync(join(rcRepo, "src/tokens.css"), ":root { --ink: #111827; }\n");
      writeFileSync(join(rcRepo, "src/brand.css"), "/* dsaf-ignore dsaf/hardcoded-color -- partner brand hex locked */\n.brand { color: #1d4ed8; }\n");
      writeFileSync(join(rcRepo, "package.json"), JSON.stringify({ name: "receipt-app", private: true }) + "\n");
      writeFileSync(join(rcRepo, ".dsaf-guardrails/check-design-discipline.mjs"), `// Generated by DSAF v${DOCTOR_VERSION}\n`);
      writeFileSync(join(rcRepo, ".dsaf-guardrails/AGENTS-dsaf-rules.md"), `# DSAF v${DOCTOR_VERSION}\n`);
      writeFileSync(join(rcRepo, ".github/workflows/ci.yml"), "name: CI\nrun: npx @cyberskill/dsaf check .\n");
      installAgentHook({ agent: "codex", dir: rcRepo });

      const brandSha = computeFileReceipt(rcRepo, "src/brand.css");
      const pkgSha = computeFileReceipt(rcRepo, "package.json");
      const waiversPayload = {
        schema: "dsaf-waivers/1",
        waivers: [
          {
            id: "dsaf/hardcoded-color",
            tier: "reflex",
            reason: "Partner brand color locked by co-brand contract",
            evidence: { "src/brand.css": brandSha },
          },
        ],
      };
      const scoresPayload = {
        schema: "dsaf-scores/2",
        engine_version: DOCTOR_VERSION,
        type: "system",
        waivers: [
          {
            id: "dsaf/hardcoded-color",
            tier: "reflex",
            reason: "Partner brand color locked by co-brand contract",
            evidence: { "src/brand.css": brandSha },
          },
        ],
        na_justifications: {
          DS08: {
            reason: "Web-only design system package without native runtime",
            owner: "Design Ops",
            verifiedBy: "Staff Engineer",
            evidence: { "package.json": pkgSha },
          },
        },
        phases: { before: { total: 80, grade: "L4" } },
        criteria: { before: { DS01: { score: 2 } } },
      };
      const waiversFile = join(rcRepo, ".dsaf/waivers.json");
      const scoresFile = join(rcRepo, "scores.json");
      const waiversRaw = JSON.stringify(waiversPayload, null, 2) + "\n";
      const scoresRaw = JSON.stringify(scoresPayload, null, 2) + "\n";
      writeFileSync(waiversFile, waiversRaw);
      writeFileSync(scoresFile, scoresRaw);

      // 1. Fresh receipts pass cleanly
      const rcFresh = runDoctor(rcRepo, { cachePath: cacheUp, offline: true });
      const rcFreshChk = rcFresh.checks.find((c) => c.id === "receipt_drift");
      assert.equal(rcFresh.passed, true, "Fresh SHA-256 receipts must pass doctor");
      assert.equal(rcFreshChk?.status, "OK");
      assert.equal(rcFreshChk?.checked, 3);
      assert.equal(rcFreshChk?.changed.length, 0);
      assert.equal(rcFreshChk?.missing.length, 0);
      assert.equal(rcFreshChk?.malformed.length, 0);

      // 2. Modifying source bytes triggers receipt_drift ACTION
      writeFileSync(join(rcRepo, "src/brand.css"), "/* dsaf-ignore dsaf/hardcoded-color -- partner brand hex locked */\n.brand { color: #2563eb; }\n");
      const rcDrifted = runDoctor(rcRepo, { cachePath: cacheUp, offline: true });
      const rcDriftedChk = rcDrifted.checks.find((c) => c.id === "receipt_drift");
      assert.equal(rcDrifted.passed, false, "Modified evidence source bytes must fail doctor");
      assert.equal(rcDriftedChk?.status, "ACTION");
      assert.equal(rcDriftedChk?.changed.length, 2, "Both .dsaf/waivers.json and scores.json must detect changed src/brand.css");
      assert.equal(rcDriftedChk?.changed[0].path, "src/brand.css");
      assert.deepEqual(
        integrityFindings(rcRepo).map((f) => `${f.ruleId} ${f.tier} ${f.file}`),
        ["dsaf/waiver-receipt-drift reflex .dsaf/waivers.json", "dsaf/waiver-receipt-drift reflex scores.json"],
        "the same drift as dsaf check findings"
      );

      // 3. --refresh-receipts outputs refreshed JSON read-only without mutating files on disk
      const docSelfPath = fileURLToPath(import.meta.url);
      const refreshCli = spawnSync(
        process.execPath,
        [docSelfPath, rcRepo, "--refresh-receipts", "--offline"],
        { encoding: "utf8" }
      );
      assert.equal(refreshCli.status, 0, `--refresh-receipts failed: ${refreshCli.stderr}`);
      const refreshedJson = JSON.parse(refreshCli.stdout);
      assert.equal(refreshedJson.schema, "dsaf-receipts-refresh/1");
      assert.equal(refreshedJson.readOnly, true);
      assert.equal(refreshedJson.applied, false);
      assert.equal(refreshedJson.refreshedCount, 2);
      assert.equal(refreshedJson.unchangedCount, 1);
      assert.equal(refreshedJson.waivers.length, 2);
      assert.equal(refreshedJson.waivers[0].evidence["src/brand.css"], computeFileReceipt(rcRepo, "src/brand.css"));
      assert.equal(readFileSync(waiversFile, "utf8"), waiversRaw, "--refresh-receipts must not mutate .dsaf/waivers.json on disk");
      assert.equal(readFileSync(scoresFile, "utf8"), scoresRaw, "--refresh-receipts must not mutate scores.json on disk");

      // 4. External symlinked .dsaf/waivers.json and corrupt JSON must trigger ACTION without leaking external file
      const extWaiverRepo = join(scratch, "w3b-ext-waiver");
      mkdirSync(join(extWaiverRepo, ".dsaf"), { recursive: true });
      mkdirSync(join(extWaiverRepo, "src"), { recursive: true });
      writeFileSync(join(extWaiverRepo, "src/tokens.css"), ":root { --ink: #111827; }\n");
      writeFileSync(join(rcOutside, "ext-waivers.json"), JSON.stringify({ waivers: [{ id: "x", evidence: { "src/tokens.css": "sha256:bad" } }] }));
      symlinkSync(join(rcOutside, "ext-waivers.json"), join(extWaiverRepo, ".dsaf/waivers.json"));
      const extSymRes = runDoctor(extWaiverRepo, { cachePath: cacheUp, offline: true });
      const extSymChk = extSymRes.checks.find((c) => c.id === "receipt_drift");
      assert.equal(extSymChk?.status, "ACTION");
      assert.equal(extSymChk?.malformed.length, 1);
      assert.equal(extSymChk?.checked, 0, "External symlinked .dsaf/waivers.json must never be read");

      const badJsonRepo = join(scratch, "w3b-bad-json");
      mkdirSync(join(badJsonRepo, ".dsaf"), { recursive: true });
      writeFileSync(join(badJsonRepo, ".dsaf/waivers.json"), "{not-valid-json");
      const badJsonChk = runDoctor(badJsonRepo, { cachePath: cacheUp, offline: true }).checks.find((c) => c.id === "receipt_drift");
      assert.equal(badJsonChk?.status, "ACTION");
      assert.equal(badJsonChk?.malformed.length, 1);

      // 5. Missing evidence file and malformed/traversal entries inside scores.json trigger receipt_drift ACTION
      const missMalRepo = join(scratch, "w3b-miss-mal");
      mkdirSync(join(missMalRepo, "src"), { recursive: true });
      writeFileSync(join(missMalRepo, "src/ok.css"), ".ok { color: var(--ink); }\n");
      const validSha = computeFileReceipt(missMalRepo, "src/ok.css");
      writeFileSync(
        join(missMalRepo, "scores.json"),
        JSON.stringify({
          schema: "dsaf-scores/2",
          engine_version: DOCTOR_VERSION,
          type: "system",
          waivers: [
            {
              id: "dsaf/hardcoded-color",
              tier: "reflex",
              reason: "Legacy gradient lock",
              evidence: {
                "src/deleted.css": validSha,
                "../outside/secret.txt": validSha,
                "src/ok.css": "bad-sha",
              },
            },
          ],
          phases: { before: { total: 80, grade: "L4" } },
          criteria: { before: { DS01: { score: 2 } } },
        })
      );
      const missMalRes = runDoctor(missMalRepo, { cachePath: cacheUp, offline: true });
      const missMalChk = missMalRes.checks.find((c) => c.id === "receipt_drift");
      assert.equal(missMalRes.passed, false);
      assert.equal(missMalChk?.status, "ACTION");
      assert.equal(missMalChk?.checked, 3);
      assert.equal(missMalChk?.missing.length, 1);
      assert.equal(missMalChk?.malformed.length, 2);
      assert.match(renderDoctorText(missMalRes), /receipt_drift/);
      const missMalInt = integrityFindings(missMalRepo);
      assert.ok(
        missMalInt.some((f) => f.ruleId === "dsaf/waiver-receipt-drift" && /Malformed evidence receipt/i.test(f.message)),
        "integrityFindings must report malformed evidence receipts"
      );

      const malProvRepo = join(scratch, "w3b-mal-prov");
      mkdirSync(join(malProvRepo, ".dsaf"), { recursive: true });
      writeFileSync(join(malProvRepo, ".dsaf/provenance.json"), "{not-valid-json");
      const malProvInt = integrityFindings(malProvRepo);
      assert.ok(
        malProvInt.some((f) => f.ruleId === "dsaf/provenance-stale" && /Malformed provenance/i.test(f.message)),
        "integrityFindings must report malformed provenance"
      );

      // Config + waiver hygiene parity in runDoctor
      const cfgHygieneRepo = join(scratch, "doc-cfg-hygiene");
      mkdirSync(join(cfgHygieneRepo, "src"), { recursive: true });
      writeFileSync(join(cfgHygieneRepo, "src/bad.css"), ".bad { transition: all 200ms; }\n");
      writeFileSync(join(cfgHygieneRepo, "dsaf.config.json"), JSON.stringify({ rules: { "dsaf/no-transition-all": "warn" } }));
      const cfgHygieneDoc = runDoctor(cfgHygieneRepo, { cachePath: cacheUp, offline: true });
      assert.equal(cfgHygieneDoc.checks.find((c) => c.id === "waiver_and_floor_hygiene")?.status, "OK");

      // 6. --refresh-receipts --out writes safely and rejects symlinked --out
      const refreshOut = join(rcRepo, ".dsaf/refreshed-out.json");
      assert.equal(
        spawnSync(process.execPath, [docSelfPath, rcRepo, "--refresh-receipts", "--out", refreshOut, "--offline"], { encoding: "utf8" }).status,
        0
      );
      assert.equal(JSON.parse(readFileSync(refreshOut, "utf8")).refreshedCount, 2);
      const refreshSymOut = join(rcRepo, ".dsaf/refreshed-sym.json");
      symlinkSync(join(rcOutside, "ext-waivers.json"), refreshSymOut);
      assert.equal(
        spawnSync(process.execPath, [docSelfPath, rcRepo, "--refresh-receipts", "--out", refreshSymOut, "--offline"], { encoding: "utf8" }).status,
        2
      );

      // 7. Security: repo-controlled strings cannot start a log line or drive the terminal (text output and fatal printer)
      const LF = String.fromCharCode(10);
      const ESC = String.fromCharCode(27);
      const evilRepo = join(scratch, "sec-evil-text");
      mkdirSync(join(evilRepo, ".dsaf"), { recursive: true });
      const evilText = renderDoctorText({
        version: DOCTOR_VERSION,
        target: `t${LF}::error::T`,
        checks: [{ id: "x", status: "WARN", detail: `CI gate configured in w${LF}::notice::D${ESC}[31m.`, samples: [`a${LF}::error::S`], fix: `f${LF}::warning::F` }],
        summary: { ok: 0, warn: 1, action: 0 },
      });
      assert.ok(!/^::/m.test(evilText) && !evilText.includes(ESC), "doctor text must escape repo-derived control characters");
      assert.match(evilText, /w\\x0a::notice::D\\x1b\[31m\./);
      writeFileSync(join(evilRepo, ".dsaf/waivers.json"), JSON.stringify({ waivers: [{ id: `w1${LF}::error::INJ${ESC}[31m`, evidence: "notobj" }] }));
      const evilRefresh = spawnSync(process.execPath, [docSelfPath, evilRepo, "--refresh-receipts", "--offline"], { encoding: "utf8" });
      assert.equal(evilRefresh.status, 2);
      assert.match(evilRefresh.stderr, /^ERROR: .*w1\\x0a::error::INJ\\x1b\[31m/);
      assert.ok(!/^::/m.test(evilRefresh.stderr) && !evilRefresh.stderr.includes(ESC), "--refresh-receipts fatal printer must escape repo bytes");

      // 8. Security: the runtime_deps check only looks for the peer; a repo's node_modules/playwright never runs
      const pwRepo = join(scratch, "sec-pw-repo");
      const pwMarker = join(scratch, "sec-pw-MARKER");
      mkdirSync(join(pwRepo, "node_modules/playwright"), { recursive: true });
      writeFileSync(join(pwRepo, "package.json"), "{}");
      writeFileSync(join(pwRepo, "node_modules/playwright/package.json"), JSON.stringify({ name: "playwright", main: "index.js" }));
      writeFileSync(join(pwRepo, "node_modules/playwright/index.js"), `require("fs").appendFileSync(${JSON.stringify(pwMarker)}, "ran"); module.exports = {};`);
      runDoctor(pwRepo, { cachePath: cacheUp, offline: true });
      assert.equal(existsSync(pwMarker), false, "doctor must not execute playwright from the audited repository");

      // Security R7-SEC-M2: guardrail version scan & bundle provenance parser run in linear time without ReDoS
      const docDosRepo = join(scratch, "sec-doc-redos");
      mkdirSync(join(docDosRepo, ".dsaf-guardrails"), { recursive: true });
      writeFileSync(join(docDosRepo, ".dsaf-guardrails/AGENTS-dsaf-rules.md"), `${"DSAF ".repeat(40000)}\n`);
      writeFileSync(join(docDosRepo, "_ds_bundle.js"), `/* @ds-bundle: {${" ".repeat(50000)}\n`);
      const tDocDos = performance.now();
      runDoctor(docDosRepo, { cachePath: cacheUp, offline: true });
      assert.ok(performance.now() - tDocDos < 2500, "R7-SEC-M2: doctor regexes must execute in linear time without ReDoS");
    }

    // mcp_entry: a path-based user-scope MCP entry is current / outdated / broken; no check when there is none (npx form included)
    const meRepo = join(scratch, "mcp-entry-repo");
    const meHome = join(scratch, "mcp-entry-home");
    mkdirSync(meRepo, { recursive: true });
    mkdirSync(meHome, { recursive: true });
    const meInstall = (name, version) => {
      const pkgDir = join(scratch, name, "node_modules/@cyberskill/dsaf");
      mkdirSync(join(pkgDir, "bin"), { recursive: true });
      writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "@cyberskill/dsaf", version }));
      writeFileSync(join(pkgDir, "bin/dsaf.mjs"), "");
      return join(pkgDir, "bin", "dsaf.mjs");
    };
    const meCheck = (entry) => {
      writeFileSync(join(meHome, ".claude.json"), JSON.stringify({ mcpServers: { dsaf: entry } }));
      return runDoctor(meRepo, { home: meHome, offline: true, cachePath: join(scratch, "no-cache.json") }).checks.find((c) => c.id === "mcp_entry");
    };
    assert.equal(meCheck({ command: "npx", args: ["-y", "@cyberskill/dsaf@0.9.1", "mcp"] }), undefined);
    assert.equal(runDoctor(meRepo, { offline: true, cachePath: join(scratch, "no-cache.json") }).checks.some((c) => c.id === "mcp_entry"), false);
    const meOk = meCheck({ command: "node", args: [meInstall("me-cur", DOCTOR_VERSION), "mcp"] });
    assert.equal(meOk.status, "OK");
    assert.equal(meOk.fix, null);
    const meOld = meCheck({ command: "node", args: [meInstall("me-old", "0.9.1"), "mcp"] });
    assert.equal(meOld.status, "WARN");
    assert.match(meOld.detail, /outdated \(starts v0\.9\.1 /);
    assert.match(meOld.fix, /npm i -g @cyberskill\/dsaf@/);
    const meGone = meCheck({ command: "node", args: [join(scratch, "me-gone/bin/dsaf.mjs"), "mcp"] });
    assert.equal(meGone.status, "WARN");
    assert.match(meGone.detail, /broken \(no dsaf install at /);
    assert.equal(meGone.fix, "dsaf setup");

    // Round 2 regression: doctor Check 6 honors config.ignores on scanTarget token findings
    const r2DocIgn = join(scratch, "r2-doc-ign");
    mkdirSync(join(r2DocIgn, "ignored"), { recursive: true });
    writeFileSync(join(r2DocIgn, "dsaf.config.json"), JSON.stringify({ ignores: ["ignored/**"], rules: { "dsaf/hardcoded-color": "error" } }));
    writeFileSync(join(r2DocIgn, "ignored/legacy.css"), ".old { color: #ff00aa; }\n");
    const r2DocRes = runDoctor(r2DocIgn, { offline: true });
    assert.equal(r2DocRes.passed, true);
    assert.equal(r2DocRes.checks.find((c) => c.id === "waiver_and_floor_hygiene").status, "OK");

    // Round 4 regression: doctor --scope does not double-count rejected Floor waivers or corrupt .dsaf/waivers.json paths
    {
      const r4DocScope = join(scratch, "r4-doc-scope");
      mkdirSync(join(r4DocScope, "packages/app/src"), { recursive: true });
      mkdirSync(join(r4DocScope, ".dsaf"), { recursive: true });
      writeFileSync(join(r4DocScope, "dsaf.config.json"), JSON.stringify({ rules: { "dsaf/hardcoded-color": "error" } }));
      writeFileSync(join(r4DocScope, "packages/app/src/a.css"), ".a { color: #ff00aa; }\n");
      writeFileSync(
        join(r4DocScope, ".dsaf/waivers.json"),
        JSON.stringify({ waivers: [{ rule: "dsaf/hardcoded-color", files: ["packages/app/**"], owner: "team-ui", expires: "2099-01-01", reason: "Wait for design tokens migration" }] })
      );
      const r4ScopedRes = runDoctor(r4DocScope, { scope: "packages/app", offline: true });
      const r4ScopedHygiene = r4ScopedRes.checks.find((c) => c.id === "waiver_and_floor_hygiene");
      assert.equal(r4ScopedHygiene.status, "ACTION");
      assert.match(r4ScopedHygiene.detail, /1 Floor finding\(s\), 1 rejected Floor waiver\(s\)/);
      assert.ok(r4ScopedHygiene.samples.includes(".dsaf/waivers.json:1 dsaf/floor-waiver-rejected"));
      assert.equal(r4ScopedHygiene.samples.some((s) => s.includes("packages/app/.dsaf/waivers.json")), false);

      writeFileSync(join(r4DocScope, ".dsaf/waivers.json"), "{broken");
      const r4BadWaiver = runDoctor(r4DocScope, { scope: "packages/app", offline: true }).checks.find((c) => c.id === "waiver_and_floor_hygiene");
      assert.equal(r4BadWaiver.status, "ACTION");
      assert.match(r4BadWaiver.detail, /waivers\.json could not be loaded/);

      // R9-ENG-M5: two rejected Floor waivers on the same line/file must both count, and ..bad.css must not bypass ignoreMatcher
      const multiRejRepo = join(scratch, "r9-multi-reject");
      mkdirSync(join(multiRejRepo, "src"), { recursive: true });
      writeFileSync(
        join(multiRejRepo, "src/..bad.css"),
        ".a { transition: all 1s; color: #ff00aa; } /* dsaf-ignore dsaf/no-transition-all -- waive a */ /* dsaf-ignore dsaf/hardcoded-color -- waive b */\n"
      );
      const multiRejRes = runDoctor(multiRejRepo, {
        offline: true,
        config: { ignores: ["ignored/**"], rules: { "dsaf/hardcoded-color": "error" } },
      });
      const multiHyg = multiRejRes.checks.find((c) => c.id === "waiver_and_floor_hygiene");
      assert.match(multiHyg.detail, /2 Floor finding\(s\), 2 rejected Floor waiver\(s\)/, "two distinct rejected Floor rules on one line must both count");

      // R9-ENG-M2: scoped & config-ignored provenance + manifest coverage in integrityFindings and runDoctor
      const r9IntRepo = join(scratch, "r9-int-scope");
      mkdirSync(join(r9IntRepo, "components"), { recursive: true });
      mkdirSync(join(r9IntRepo, "packages/sub/components"), { recursive: true });
      mkdirSync(join(r9IntRepo, "packages/sub/.dsaf"), { recursive: true });
      mkdirSync(join(r9IntRepo, ".dsaf"), { recursive: true });
      writeFileSync(join(r9IntRepo, "components/RootUnlisted.tsx"), "export function RootUnlisted() { return <div />; }\n");
      writeFileSync(join(r9IntRepo, "_ds_manifest.json"), JSON.stringify({ components: [] }));
      writeFileSync(join(r9IntRepo, ".dsaf/provenance.json"), JSON.stringify({ source: "components/MissingRoot.tsx", sourceSha256: "a".repeat(64) }));
      writeFileSync(join(r9IntRepo, "packages/sub/components/SubUnlisted.tsx"), "export function SubUnlisted() { return <div />; }\n");
      writeFileSync(join(r9IntRepo, "packages/sub/_ds_manifest.json"), JSON.stringify({ components: [] }));
      writeFileSync(join(r9IntRepo, "packages/sub/.dsaf/provenance.json"), JSON.stringify({ source: "components/MissingSub.tsx", sourceSha256: "b".repeat(64) }));
      const scopedInt = integrityFindings(r9IntRepo, { scope: "packages/sub" });
      assert.ok(scopedInt.some((f) => f.ruleId === "dsaf/manifest-coverage-gap" && f.file === "packages/sub/components/SubUnlisted.tsx"));
      assert.ok(!scopedInt.some((f) => f.file === "components/RootUnlisted.tsx"), "root manifest gaps outside --scope must be excluded");
      assert.ok(scopedInt.some((f) => f.ruleId === "dsaf/provenance-stale" && f.file === "packages/sub/.dsaf/provenance.json"));
      assert.ok(!scopedInt.some((f) => f.file === ".dsaf/provenance.json"), "root provenance outside --scope must be excluded");
      const ignInt = integrityFindings(r9IntRepo, { scope: "packages/sub", config: { ignores: ["packages/sub/**"] } });
      assert.equal(ignInt.length, 0, "config.ignores must suppress matching scoped integrity findings");
      const docScoped = runDoctor(r9IntRepo, { scope: "packages/sub", offline: true });
      assert.equal(docScoped.checks.find((c) => c.id === "artifact_provenance").missing[0].source, "packages/sub/components/MissingSub.tsx");
      assert.equal(docScoped.checks.find((c) => c.id === "manifest_coverage").samples[0], "packages/sub/components/SubUnlisted.tsx");

      // R10-ENG-M5/L2: ignored & out-of-scope receipts filtered in BOTH runDoctor and integrityFindings + locked profile rejected
      const r10Doc = join(scratch, "r10-doc-receipt");
      mkdirSync(join(r10Doc, ".dsaf"), { recursive: true });
      mkdirSync(join(r10Doc, "ignored"), { recursive: true });
      mkdirSync(join(r10Doc, "sub"), { recursive: true });
      writeFileSync(join(r10Doc, "ignored/waived.css"), ".a {}\n");
      writeFileSync(
        join(r10Doc, ".dsaf/waivers.json"),
        JSON.stringify({
          evidence: {
            "ignored/waived.css": "0".repeat(64),
          },
          waivers: [],
        })
      );
      const ignCfg = { ignores: ["ignored/**"], locked: ["profile"], profile: "strict" };
      writeFileSync(join(r10Doc, "dsaf.config.json"), JSON.stringify(ignCfg));
      const ignDocRes = runDoctor(r10Doc, { offline: true, scope: "sub" });
      assert.equal(ignDocRes.checks.find((c) => c.id === "receipt_drift").status, "OK", "R10-ENG-M5: runDoctor must suppress ignored/out-of-scope receipt drift");
      assert.equal(integrityFindings(r10Doc, { scope: "sub", config: ignCfg }).length, 0, "R10-ENG-M5: integrityFindings must match runDoctor receipt filtering");
      assert.throws(() => runDoctor(r10Doc, { offline: true, profile: "wcag22-aa" }), /locked/, "R10-ENG-M5: runDoctor must reject --profile overriding locked config");
      const cliLockDoc = spawnSync(process.execPath, [fileURLToPath(import.meta.url), r10Doc, "--offline", "--profile", "wcag22-aa", "--json"], { encoding: "utf8" });
      assert.equal(cliLockDoc.status, 2, `doctor CLI must reject locked profile: ${cliLockDoc.stderr}`);

      // R11-ENG-M4 & R11-ENG-H1/M3: refreshReceipts >5 MB error (no ReferenceError) + explicit --config lock rejection
      const laxDocCfg = join(r10Doc, "lax.config.json");
      writeFileSync(laxDocCfg, JSON.stringify({ profile: "wcag22-aa" }));
      assert.throws(() => runDoctor(r10Doc, { offline: true, configPath: laxDocCfg }), /locked/, "R11-ENG-H1: explicit --config must not bypass locked workspace config in doctor");
      const r11BigDir = join(scratch, "r11-big-receipt");
      mkdirSync(join(r11BigDir, ".dsaf"), { recursive: true });
      writeFileSync(join(r11BigDir, "scores.json"), `{"schema":"dsaf-scores/2","padding":"${"a".repeat(5_050_000)}"}`);
      assert.throws(() => refreshReceipts(r11BigDir), /exceeds 5 MB receipt file limit/, "R11-ENG-M4: oversized receipt must throw size error without ReferenceError");

      // R12-ENG-L8: scoped malformed .dsaf/waivers.json reports packages/web/.dsaf/waivers.json
      const r12ScopedBadW = join(scratch, "r12-doc-scoped-badw");
      mkdirSync(join(r12ScopedBadW, "packages/web/.dsaf"), { recursive: true });
      writeFileSync(join(r12ScopedBadW, "packages/web/.dsaf/waivers.json"), "{ invalid-json");
      const docScopedErrRes = runDoctor(r12ScopedBadW, { offline: true, scope: "packages/web" });
      const wc = docScopedErrRes.checks.find((c) => c.id === "waiver_and_floor_hygiene");
      assert.ok(wc && wc.detail.includes("packages/web/.dsaf/waivers.json"), "R12-ENG-L8: scoped malformed waiver check must report scoped path");

      // R14-ENG-M2/M3/M4: malformed root waiver in git --scope reports .dsaf/waivers.json; shared rejected central waiver counts once; dsaf/unused-ignore off suppresses doctor WARN
      const r14DocGit = join(scratch, "r14-doc-git");
      mkdirSync(join(r14DocGit, ".git"), { recursive: true });
      mkdirSync(join(r14DocGit, ".dsaf"), { recursive: true });
      mkdirSync(join(r14DocGit, "packages/web/src"), { recursive: true });
      writeFileSync(join(r14DocGit, "packages/web/src/a.css"), "/* dsaf-ignore dsaf/no-100vw -- unused ignore */\n.a { color: #112233 !important; }\n");
      writeFileSync(join(r14DocGit, ".dsaf/waivers.json"), "{ bad-root-json");
      const r14RootErrDoc = runDoctor(r14DocGit, { offline: true, scope: "packages/web" });
      const r14RootErrChk = r14RootErrDoc.checks.find((c) => c.id === "waiver_and_floor_hygiene");
      assert.ok(
        r14RootErrChk && r14RootErrChk.detail.includes(".dsaf/waivers.json") && !r14RootErrChk.detail.includes("packages/web/.dsaf/waivers.json"),
        `R14-ENG-M2: malformed root waiver under --scope must report .dsaf/waivers.json, got: ${r14RootErrChk?.detail}`
      );
      writeFileSync(join(r14DocGit, "dsaf.config.json"), JSON.stringify({ rules: { "dsaf/important-override": "error", "dsaf/unused-ignore": "off" } }));
      writeFileSync(
        join(r14DocGit, ".dsaf/waivers.json"),
        JSON.stringify({ waivers: [{ rule: "dsaf/important-override", files: ["packages/web/**"], owner: "ui", reason: "Shared rule central rejection test" }] })
      );
      const r14SharedDoc = runDoctor(r14DocGit, { offline: true, scope: "packages/web" });
      const r14SharedChk = r14SharedDoc.checks.find((c) => c.id === "waiver_and_floor_hygiene");
      assert.ok(r14SharedChk && /1 rejected Floor waiver\(s\)/.test(r14SharedChk.detail), `R14-ENG-M3: shared rule rejected central waiver must not double-count: ${r14SharedChk?.detail}`);
      writeFileSync(join(r14DocGit, "packages/web/src/a.css"), "/* dsaf-ignore dsaf/no-100vw -- unused ignore */\n.a { color: var(--brand); }\n");
      writeFileSync(join(r14DocGit, ".dsaf/waivers.json"), JSON.stringify({ waivers: [] }));
      const r14UnusedOffDoc = runDoctor(r14DocGit, { offline: true, scope: "packages/web" });
      const r14UnusedOffChk = r14UnusedOffDoc.checks.find((c) => c.id === "waiver_and_floor_hygiene");
      assert.equal(r14UnusedOffChk?.status, "OK", `R14-ENG-M4: dsaf/unused-ignore: off must produce OK, got: ${r14UnusedOffChk?.detail}`);

      // R15-ENG-M1 & M2: dsaf/unused-ignore off keeps dsaf/waiver-malformed in WARN; locked unset profile allows default runDoctor
      writeFileSync(join(r14DocGit, "packages/web/src/a.css"), "/* dsaf-ignore dsaf/no-such-rule -- bogus rule */\n.a { color: var(--brand); }\n");
      const r15MixedDoc = runDoctor(r14DocGit, { offline: true, scope: "packages/web" });
      assert.equal(r15MixedDoc.checks.find((c) => c.id === "waiver_and_floor_hygiene")?.status, "WARN", "R15-ENG-M1: malformed ignore must still warn when dsaf/unused-ignore is off");
      writeFileSync(join(r14DocGit, "dsaf.config.json"), JSON.stringify({ locked: ["profile"] }));
      assert.doesNotThrow(() => runDoctor(r14DocGit, { offline: true }), "R15-ENG-M2: runDoctor default must work when profile is locked unset");

      // R16-SEC-L3: custom waivers file containing __proto__ must not pollute Object.prototype
      const r16ProtoDir = join(scratch, "r16-proto-waivers");
      mkdirSync(join(r16ProtoDir, ".dsaf"), { recursive: true });
      writeFileSync(join(r16ProtoDir, "ok.css"), ".ok { color: inherit; }\n");
      writeFileSync(
        join(r16ProtoDir, ".dsaf/waivers.json"),
        '{"__proto__":{"evidence":{"ok.css":"sha256:0000000000000000000000000000000000000000000000000000000000000000"}}}'
      );
      const r16Refreshed = refreshReceipts(r16ProtoDir);
      assert.equal(({}).polluted, undefined);
      assert.equal(Object.prototype.hasOwnProperty.call(r16Refreshed.sources?.[0]?.data || {}, "__proto__"), false, "R16-SEC-L3: __proto__ key must be skipped in custom waivers refresh");

      // R17-SEC-L2: oversized (>2 MB) guardrail/hook/workflow files are bounded and skipped without crashing
      const r17DocDir = join(scratch, "r17-doc-big");
      mkdirSync(join(r17DocDir, ".dsaf-guardrails"), { recursive: true });
      mkdirSync(join(r17DocDir, ".claude"), { recursive: true });
      mkdirSync(join(r17DocDir, ".github/workflows"), { recursive: true });
      const bigPad = "x".repeat(2_050_000);
      writeFileSync(join(r17DocDir, ".dsaf-guardrails/AGENTS-dsaf-rules.md"), bigPad);
      writeFileSync(join(r17DocDir, ".claude/settings.json"), bigPad);
      writeFileSync(join(r17DocDir, ".github/workflows/ci.yml"), bigPad);
      const r17DocRes = runDoctor(r17DocDir, { offline: true });
      assert.equal(r17DocRes.checks.find((c) => c.id === "edit_time_hook")?.status, "WARN", "R17-SEC-L2: >2 MB hook config must be safely skipped");
      assert.equal(r17DocRes.checks.find((c) => c.id === "ci_regression_gate")?.status, "WARN", "R17-SEC-L2: >2 MB workflow must be safely skipped");

      // R19-ENG-L1: empty/whitespace --config / options.configPath must be rejected cleanly
      for (const badCfg of ["", "   "]) {
        assert.throws(
          () => runDoctor(r17DocDir, { offline: true, configPath: badCfg }),
          /non-empty/i,
          `R19-ENG-L1: options.configPath=${JSON.stringify(badCfg)} must throw`
        );
        const badCfgCli = spawnSync(
          process.execPath,
          [fileURLToPath(import.meta.url), r17DocDir, "--offline", "--config", badCfg],
          { encoding: "utf8" }
        );
        assert.equal(badCfgCli.status, 2, `R19-ENG-L1: CLI --config ${JSON.stringify(badCfg)} must exit 2`);
      }

      // R21-ENG-M1: doctor tokCentral central waiver meta-findings obey config rules 'off'
      const r21DocDir = join(scratch, "r21-doc-waiver-policy");
      mkdirSync(join(r21DocDir, ".dsaf"), { recursive: true });
      writeFileSync(join(r21DocDir, "app.css"), ".hero { width: 100vw; }\n");
      writeFileSync(
        join(r21DocDir, ".dsaf/waivers.json"),
        JSON.stringify({
          waivers: [
            { rule: "dsaf/no-100vw", files: ["app.css"], owner: "eng", reason: "Attempt floor waiver" },
          ],
        })
      );
      const r21DocBase = runDoctor(r21DocDir, { offline: true });
      const r21HygBase = r21DocBase.checks.find((c) => c.id === "waiver_and_floor_hygiene");
      assert.ok(r21HygBase, "R21-ENG-M1: doctor checks must include waiver_and_floor_hygiene");
      assert.equal(r21HygBase.status, "ACTION", "R21-ENG-M1: baseline rejected central floor waiver must trigger ACTION");
      assert.match(r21HygBase.detail, /1 rejected Floor waiver\(s\)/, "R21-ENG-M1: baseline must count 1 rejected Floor waiver");
      writeFileSync(join(r21DocDir, "dsaf.config.json"), JSON.stringify({ rules: { "dsaf/floor-waiver-rejected": "off" } }));
      const r21DocOff = runDoctor(r21DocDir, { offline: true });
      const r21HygOff = r21DocOff.checks.find((c) => c.id === "waiver_and_floor_hygiene");
      assert.ok(r21HygOff, "R21-ENG-M1: doctor checks must include waiver_and_floor_hygiene");
      assert.match(r21HygOff.detail, /0 rejected Floor waiver\(s\)/, "R21-ENG-M1: config rules 'off' must suppress central dsaf/floor-waiver-rejected");
      assert.equal(
        (r21HygOff.samples || []).some((s) => s.includes("dsaf/floor-waiver-rejected")),
        false,
        "R21-ENG-M1: samples must not list dsaf/floor-waiver-rejected when disabled"
      );

      // R22-ENG-L3: promoted dsaf/unused-ignore ('error') counts as Floor in doctor
      const r22DocUnusedDir = join(scratch, "r22-doc-unused-floor");
      mkdirSync(r22DocUnusedDir, { recursive: true });
      writeFileSync(join(r22DocUnusedDir, "clean.css"), "/* dsaf-ignore dsaf/important-override -- stale ignore test */\n.a { color: inherit; }\n");
      writeFileSync(join(r22DocUnusedDir, "dsaf.config.json"), JSON.stringify({ rules: { "dsaf/unused-ignore": "error" } }));
      const r22DocUnused = runDoctor(r22DocUnusedDir, { offline: true });
      const r22UnusedChk = r22DocUnused.checks.find((c) => c.id === "waiver_and_floor_hygiene");
      assert.equal(r22UnusedChk?.status, "ACTION", "R22-ENG-L3: error-promoted dsaf/unused-ignore must trigger ACTION in doctor");
      assert.match(r22UnusedChk?.detail || "", /1 Floor finding\(s\)/, "R22-ENG-L3: error-promoted dsaf/unused-ignore must count as 1 Floor finding");
    }

    console.log("DOCTOR_SELF_TEST_PASSED (guardrail parity + token mtime + hook/CI checks + Floor/waiver hygiene + receipt drift + update freshness + DESIGN.md)");
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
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
  if (values["self-test"]) process.exit(runSelfTest());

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
  if (cliDsCss.some((x) => typeof x !== "string" || x.trim().length === 0 || x.split(",").some((p) => p.trim().length === 0))) {
    throw new Error("Parameter '--ds-css' must be a non-empty file path.");
  }
  if (cliDsCss.length > 0) {
    discoverExternalDsCss(scopedRoot, cliDsCss, [absRoot]);
  }
  if (values.out !== undefined) {
    assertWritableOutputFile(values.out, "--out", { rootDir: absRoot });
  }
  if (values["refresh-receipts"]) {
    const refreshed = refreshReceipts(target, {
      scope: values.scope,
      version: DOCTOR_VERSION,
    });
    const refreshJson = JSON.stringify(refreshed, null, 2) + "\n";
    if (values.out) {
      writeValidatedOutputFile(values.out, refreshJson, { label: "--out", rootDir: absRoot });
    }
    process.stdout.write(refreshJson);
    return exitAfterStdoutFlush(0);
  }
  const noUpdateCheck =
    Boolean(values.offline) ||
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
    writeValidatedOutputFile(values.out, jsonStr, { label: "--out", rootDir: absRoot });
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
