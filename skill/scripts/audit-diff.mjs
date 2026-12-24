#!/usr/bin/env node
/**
 * DSAF — No-Silent-Regression Gate, Churn-Proof Baselines & Receipt Verifier (`audit-diff`).
 * Compares two `dsaf-scores/2` JSON files across system, usability, or visual audits,
 * manages rename/format-proof `dsaf-finding-baseline/2` finding baselines (legacy `dsaf-baseline/1` still read), and verifies SHA-256 evidence receipts.
 * Exits 1 on any unapproved per-criterion score regression or new baselined finding violation.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve, sep, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { escCtl, safeErr } from "./term-safe.mjs";
import { assertGateProfile, assertWritableOutputFile, baselineRestText, errorExitCode, escMdProseCell, escMdProseInline, exitAfterStdoutFlush, EXIT_CODES_HELP, findGitRoot, formatMdCodeSpan, hasLegacyLineOneKey, isDirectCliEntry, isUnjudgedSkip, parseRuleSet, splitConfigNotices, writeValidatedOutputFile } from "./ci-report.mjs";
import { cliUsage } from "./command-manifest.mjs";
import { DSAF_VERSION } from "./version.mjs";
import { fileScanRuleIds } from "./rule-api.mjs";
import { MODULE_RULES, legacyRuleIds } from "./rule-registry.mjs";
import { assertUtf8ForRewrite } from "./lib/config-files.mjs";
import { decodeSourceBytes, deterministicNowIso, slashPath } from "./lib/fs-safe.mjs";
import { aboutOf, identityKindOf, normalizeSnippet, normalizeUnit, normalizeValuePart, messageText, placeText, readSource, unitsByText, unitsIn } from "./lib/finding-identity.mjs";

export const DIFF_VERSION = DSAF_VERSION;
const MAX_DIFF_JSON_BYTES = 20_000_000;

function readDiffJsonBounded(absPath, label) {
  const st = statSync(absPath);
  if (!st.isFile()) {
    throw new Error(`${label} is not a regular file: ${absPath}`);
  }
  if (st.size > MAX_DIFF_JSON_BYTES) {
    throw new Error(`${label} exceeds ${(MAX_DIFF_JSON_BYTES / 1_000_000).toFixed(0)} MB safety limit (${st.size} bytes): ${absPath}`);
  }
  const text = decodeSourceBytes(readFileSync(absPath));
  if (text === null) {
    throw new Error(`${label} contains binary or undecodable bytes: ${absPath}`);
  }
  return text.replace(/^\uFEFF/, "");
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function loadScores(path) {
  const parsed = JSON.parse(readDiffJsonBounded(resolve(path), path));
  if (!isPlainObject(parsed) || parsed.schema !== "dsaf-scores/2" || !isPlainObject(parsed.criteria?.before) || !isPlainObject(parsed.phases?.before)) {
    throw new Error(`${path} is not a valid dsaf-scores/2 scorecard output`);
  }
  return parsed;
}

function majorOf(version) {
  return String(version ?? "0").split(".").slice(0, 2).join(".");
}

export function diffScorecards(baseline, current, currentPhase = "before", opts = {}) {
  if (!isPlainObject(baseline) || baseline.schema !== "dsaf-scores/2" || !isPlainObject(baseline.phases?.before) || !isPlainObject(baseline.criteria?.before)) {
    throw new Error("Invalid baseline scorecard: expected dsaf-scores/2 object with phases.before and criteria.before objects.");
  }
  if (!isPlainObject(current) || current.schema !== "dsaf-scores/2") {
    throw new Error("Invalid current scorecard: expected dsaf-scores/2 object.");
  }
  const normZero = (v) => (typeof v === "number" && v === 0 ? 0 : v);
  const baseTotal = normZero(baseline.phases.before.total);
  if (baseTotal !== undefined && baseTotal !== null && (typeof baseTotal !== "number" || !Number.isFinite(baseTotal))) {
    throw new Error("Invalid baseline phase total: expected finite number or null.");
  }
  const curPhases = isPlainObject(current.phases) ? current.phases : null;
  const curCriteriaRoot = isPlainObject(current.criteria) ? current.criteria : null;
  const hasPhase = Boolean(curPhases && Object.prototype.hasOwnProperty.call(curPhases, currentPhase));
  const hasCriteria = Boolean(curCriteriaRoot && Object.prototype.hasOwnProperty.call(curCriteriaRoot, currentPhase));
  const curPhaseObj = hasPhase ? curPhases[currentPhase] : null;
  const curCriteria = hasCriteria ? curCriteriaRoot[currentPhase] : null;
  if (!isPlainObject(curPhaseObj) || !isPlainObject(curCriteria)) {
    throw new Error(`Phase '${currentPhase}' does not exist in current scorecard.`);
  }
  const curTotal = normZero(curPhaseObj.total);
  if (curTotal !== undefined && curTotal !== null && (typeof curTotal !== "number" || !Number.isFinite(curTotal))) {
    throw new Error("Invalid current phase total: expected finite number or null.");
  }
  const baseCriteria = baseline.criteria.before;

  const ALLOWED_TYPES = new Set(["usability", "visual", "system"]);
  if (typeof baseline.type !== "string" || !ALLOWED_TYPES.has(baseline.type)) {
    throw new Error(`Invalid baseline audit type: ${JSON.stringify(baseline.type)}. Expected 'usability', 'visual', or 'system'.`);
  }
  if (typeof current.type !== "string" || !ALLOWED_TYPES.has(current.type)) {
    throw new Error(`Invalid current audit type: ${JSON.stringify(current.type)}. Expected 'usability', 'visual', or 'system'.`);
  }
  if (baseline.type !== current.type) {
    throw new Error(`Cannot compare differing audit types: ${baseline.type} vs ${current.type}`);
  }
  const normProfile = (prof, label) => {
    if (prof === undefined || prof === null) return "";
    if (typeof prof !== "string" || !prof.trim()) {
      throw new Error(`Invalid ${label} profile: expected a non-empty string.`);
    }
    return prof.trim();
  };
  const baseProf = normProfile(baseline.profile, "baseline");
  const curProf = normProfile(current.profile, "current");
  const validateWeightsObj = (w, label) => {
    if (w === undefined || w === null) return null;
    if (!isPlainObject(w)) {
      throw new Error(`Invalid ${label} weights: expected an object mapping pillar IDs to finite numbers.`);
    }
    for (const [k, v] of Object.entries(w)) {
      if (typeof v !== "number" || !Number.isFinite(v)) {
        throw new Error(`Invalid ${label} weight for '${k}': expected finite number.`);
      }
    }
    return w;
  };
  const baseWeights = validateWeightsObj(baseline.weights, "baseline");
  const curWeights = validateWeightsObj(current.weights, "current");
  let sameWeights = false;
  if (baseWeights && curWeights) {
    const bKeys = Object.keys(baseWeights).sort();
    const cKeys = Object.keys(curWeights).sort();
    sameWeights =
      bKeys.length === cKeys.length &&
      bKeys.every((k, idx) => k === cKeys[idx] && Math.abs(baseWeights[k] - curWeights[k]) <= 1e-6);
    if (!sameWeights) {
      throw new Error("Cannot compare scorecards with differing pillar weights.");
    }
  }
  // The profile name is only a label for the weights: when both sides carry equal weights, a differing name (a
  // baseline labelled "balanced" by an older release for custom weights that now report "custom") is not a mismatch.
  if (!sameWeights && baseProf && curProf && baseProf !== curProf) {
    throw new Error(`Cannot compare differing weight profiles: ${baseProf} vs ${curProf}`);
  }

  const normVol = (v, label, cid) => {
    if (v === undefined || v === null) return "FIXED";
    if (typeof v !== "string") {
      throw new Error(`Invalid ${label} volatility for criterion '${cid}': expected 'FIXED' or 'DYNAMIC'.`);
    }
    const s = v.trim().toUpperCase();
    if (!s) return "FIXED";
    if (s !== "FIXED" && s !== "DYNAMIC") {
      throw new Error(`Invalid ${label} volatility for criterion '${cid}': expected 'FIXED' or 'DYNAMIC', got ${JSON.stringify(v)}.`);
    }
    return s;
  };
  const isValidScore = (s) => s === "N/A" || s === 0 || s === 1 || s === 2;
  const majorMismatch = majorOf(baseline.engine_version) !== majorOf(current.engine_version);
  const improvements = [];
  const regressions = [];

  for (const [cid, curEntry] of Object.entries(curCriteria)) {
    if (!isPlainObject(curEntry) || !isValidScore(curEntry.score)) {
      throw new Error(`Invalid current score for criterion '${cid}': expected 0, 1, 2, or 'N/A'.`);
    }
    normVol(curEntry.volatility, "current", cid);
    if (!Object.prototype.hasOwnProperty.call(baseCriteria, cid)) continue;
    const baseEntry = baseCriteria[cid];
    if (!isPlainObject(baseEntry)) {
      throw new Error(`Invalid baseline entry for criterion '${cid}': expected object.`);
    }
    if (!isValidScore(baseEntry.score)) {
      throw new Error(`Invalid baseline score for criterion '${cid}': expected 0, 1, 2, or 'N/A'.`);
    }
    const baseVol = normVol(baseEntry.volatility, "baseline", cid);
    if (baseEntry.score === "N/A") continue;
    const baseScore = normZero(baseEntry.score);
    const hasCurVol = typeof curEntry.volatility === "string" ? curEntry.volatility.trim().length > 0 : curEntry.volatility !== undefined && curEntry.volatility !== null;
    const volatility = baseVol === "FIXED" ? "FIXED" : normVol(hasCurVol ? curEntry.volatility : baseVol, "current", cid);
    if (curEntry.score === "N/A") {
      const naDelta = baseScore === 0 ? 0 : -baseScore;
      regressions.push({ id: cid, volatility, pre: baseScore, post: "N/A", delta: naDelta, reason: "Converted numeric score to N/A" });
      continue;
    }
    const curScore = normZero(curEntry.score);
    const delta = curScore - baseScore;
    if (delta > 0) improvements.push({ id: cid, pre: baseScore, post: curScore, delta });
    else if (delta < 0) regressions.push({ id: cid, volatility, pre: baseScore, post: curScore, delta });
  }
  for (const [cid, baseEntry] of Object.entries(baseCriteria)) {
    if (!isPlainObject(baseEntry)) {
      throw new Error(`Invalid baseline entry for criterion '${cid}': expected object.`);
    }
    if (!isValidScore(baseEntry.score)) {
      throw new Error(`Invalid baseline score for criterion '${cid}': expected 0, 1, 2, or 'N/A'.`);
    }
    const baseVol = normVol(baseEntry.volatility, "baseline", cid);
    if (baseEntry.score !== "N/A" && !Object.prototype.hasOwnProperty.call(curCriteria, cid)) {
      const baseScore = normZero(baseEntry.score);
      const omitDelta = baseScore === 0 ? 0 : -baseScore;
      regressions.push({
        id: cid,
        volatility: baseVol,
        pre: baseScore,
        post: "missing",
        delta: omitDelta,
        reason: "Criterion omitted in current scorecard",
      });
    }
  }

  const normBlockers = (arr, label) => {
    if (arr !== undefined && arr !== null && !Array.isArray(arr)) {
      throw new Error(`Invalid ${label}: expected an array.`);
    }
    return [...new Set((arr || []).filter((x) => typeof x === "string").map((x) => x.trim()).filter(Boolean))];
  };
  const baseBlockers = new Set(normBlockers(baseline.phases.before.hard_floor_blockers, "baseline hard_floor_blockers"));
  const newBlockers = normBlockers(curPhaseObj.hard_floor_blockers, "current hard_floor_blockers").filter((b) => !baseBlockers.has(b));
  for (const nb of newBlockers) {
    regressions.push({
      id: `BLOCKER:${nb}`,
      volatility: "FIXED",
      pre: "clear",
      post: "blocked",
      delta: -1,
      reason: `Newly introduced Hard Floor blocker: ${nb}`,
    });
  }
  const baseProseOnly = Boolean(baseline.phases.before.prose_only || baseline.phases.before.prose_only_capped);
  const curCapped = Boolean(curPhaseObj.prose_only_capped);
  if (!baseProseOnly && curCapped) {
    const capDelta =
      baseTotal != null && curTotal != null
        ? normZero(Number((curTotal - baseTotal).toFixed(2)))
        : -1;
    regressions.push({
      id: "CAP:prose-only",
      volatility: "FIXED",
      pre: baseTotal != null ? `${baseTotal} (${baseline.phases.before.grade})` : baseline.phases.before.grade,
      post: curTotal != null ? `${curTotal} (${curPhaseObj.grade})` : curPhaseObj.grade,
      delta: capDelta < 0 ? capDelta : -1,
      reason: "System audit regressed to prose-only evidence (capped at 39.9 / L1; zero artifact and verification bands).",
    });
  }

  const hasExplicitTol = opts?.ratchetTolerance !== undefined && opts?.ratchetTolerance !== null;
  const explicitTol = hasExplicitTol && Number.isFinite(opts.ratchetTolerance) && opts.ratchetTolerance > 0 ? Number(opts.ratchetTolerance) : 0;
  const scoreTolerance = hasExplicitTol ? explicitTol : opts?.crossOsRatchet ? 0.5 : 0;
  const hasTotals = baseTotal != null && curTotal != null;
  const rawScoreDrop = hasTotals ? normZero(Number(Math.max(0, baseTotal - curTotal).toFixed(2))) : null;
  const hasAnyBlockerOrCap =
    newBlockers.length > 0 || (!baseProseOnly && curCapped);
  const toleratedRegressions = [];
  let effectiveRegressions = regressions;
  if (scoreTolerance > 0 && hasTotals && !hasAnyBlockerOrCap && rawScoreDrop <= scoreTolerance && regressions.length > 0) {
    const canTolerateAll = regressions.every(
      (r) =>
        String(r.volatility || "").toUpperCase() === "DYNAMIC" &&
        typeof r.pre === "number" &&
        typeof r.post === "number" &&
        !String(r.id).startsWith("BLOCKER:") &&
        r.id !== "CAP:prose-only"
    );
    if (canTolerateAll) {
      toleratedRegressions.push(...regressions);
      effectiveRegressions = [];
    }
  }

  return {
    engine_version: DIFF_VERSION,
    type: current.type,
    baselineTotal: baseTotal,
    currentTotal: curTotal,
    baselineGrade: baseline.phases.before.grade,
    currentGrade: curPhaseObj.grade,
    majorMismatch,
    newBlockers,
    improvements,
    regressions: effectiveRegressions,
    toleratedRegressions,
    ratchet: {
      enabled: scoreTolerance > 0 && hasTotals,
      scoreTolerance,
      scoreDrop: rawScoreDrop,
      toleratedCount: toleratedRegressions.length,
      fixedCount: improvements.length,
    },
  };
}

export function renderDiffMarkdown(diff) {
  const lines = [
    "# DSAF No-Silent-Regression Diff",
    "",
  ];
  if (diff.majorMismatch) {
    lines.push("> ⚠️ **Engine Version Mismatch:** baseline and current scorecards come from different minor/major engine versions; cross-version deltas require manual review.", "");
  }
  lines.push(
    `| Metric | Baseline | Current |`,
    `|---|---|---|`,
    `| Audit Type | ${formatMdCodeSpan(diff.type, true)} | ${formatMdCodeSpan(diff.type, true)} |`,
    `| Total Score | ${escMdProseCell(diff.baselineTotal ?? "N/A")} | ${escMdProseCell(diff.currentTotal ?? "N/A")} |`,
    `| Grade / Maturity | ${escMdProseCell(diff.baselineGrade)} | ${escMdProseCell(diff.currentGrade)} |`,
    "",
    `- Improvements: ${diff.improvements.length}`,
    `- Regressions: ${diff.regressions.length}`,
    ""
  );
  if (diff.improvements.length > 0) {
    lines.push("## Improvements", "", "| Criterion | Pre | Post | Delta |", "|---|---:|---:|---:|");
    for (const r of diff.improvements) lines.push(`| ${formatMdCodeSpan(r.id, true)} | ${escMdProseCell(r.pre)} | ${escMdProseCell(r.post)} | +${r.delta} |`);
    lines.push("");
  }
  if (diff.regressions.length > 0) {
    const date = deterministicNowIso().slice(0, 10);
    lines.push("## Regressions (Human Sign-Off Required)", "", "| Criterion | Pre | Post | Delta | Cause | Approver | Date | Tag | Notes |", "|---|---:|---:|---:|---|---|---|---|---|");
    for (const r of diff.regressions) {
      const note =
        r.reason
          ? escMdProseCell(r.reason)
          : String(r.volatility || "").trim().toUpperCase() === "DYNAMIC"
          ? "DYNAMIC: `rubric-tightened` (`D-RT`) valid only if external standard shifted."
          : "FIXED: requires explicit override (`OVRD-*`) or rollback.";
      lines.push(`| ${formatMdCodeSpan(r.id, true)} | ${escMdProseCell(r.pre)} | ${escMdProseCell(r.post)} | ${r.delta} | unresolved | null | ${date} | UNRESOLVED | ${note} |`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

function nativeRealpath(p) {
  return realpathSync.native ? realpathSync.native(p) : realpathSync(p);
}

function normFsCase(p) {
  return process.platform === "darwin" || process.platform === "win32" ? p.toLowerCase() : p;
}

function isWithinDir(realBase, candidateReal) {
  const rel = relative(normFsCase(realBase), normFsCase(candidateReal));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function safeResolveReal(p) {
  try {
    return nativeRealpath(p);
  } catch {
    return resolve(p);
  }
}

function resolveWithExistingAncestor(absPath) {
  if (existsSync(absPath)) {
    try {
      return nativeRealpath(absPath);
    } catch {
      return absPath;
    }
  }
  const tail = [];
  let cur = absPath;
  while (!existsSync(cur)) {
    const par = dirname(cur);
    if (par === cur) return absPath;
    tail.unshift(basename(cur));
    cur = par;
  }
  try {
    return join(nativeRealpath(cur), ...tail);
  } catch {
    return absPath;
  }
}

// A finding's rule id: `ruleId` / `rule` must be strings when present (a number or object would key the baseline on its
// String() form); a non-string `id` fallback is ignored. Missing -> "unknown".
function findingRuleIdOf(finding) {
  for (const k of ["ruleId", "rule"]) {
    const v = finding[k];
    if (v === undefined || v === null) continue;
    if (typeof v !== "string") throw new Error(`Invalid finding: '${k}' must be a string, got ${Array.isArray(v) ? "array" : typeof v}.`);
    return v.trim().toLowerCase() || "unknown";
  }
  return typeof finding.id === "string" ? finding.id.trim().toLowerCase() || "unknown" : "unknown";
}

// A finding's file: a non-string `file` / `path` is treated as "" (never "[object Object]").
function findingFileOf(finding) {
  const v = finding.file ?? finding.path;
  return typeof v === "string" ? v.trim() : "";
}

function normalizeRelPosixPath(rawFile, repoRoot) {
  const raw = typeof rawFile === "string" ? rawFile.trim() : "";
  if (!raw) return "unknown";
  const slashRaw = /^(?:[A-Za-z]:|\\\\)/.test(raw) ? raw.replace(/\\/g, "/") : slashPath(raw); // also a Windows path read elsewhere
  if (/^[A-Za-z]:\//.test(slashRaw) && process.platform !== "win32") {
    if (repoRoot && typeof repoRoot === "string" && repoRoot.trim()) {
      const normRootSlash = slashPath(resolve(repoRoot)).replace(/\/+$/, "").toLowerCase();
      const idx = slashRaw.toLowerCase().indexOf(normRootSlash + "/");
      if (idx !== -1) {
        const sub = slashRaw.slice(idx + normRootSlash.length + 1);
        return posix.normalize(sub).replace(/^(?:\.\/)+/, "") || ".";
      }
    }
    return slashRaw.replace(/^[A-Za-z]:\/+/, "");
  }
  if (repoRoot && typeof repoRoot === "string" && repoRoot.trim()) {
    const absRoot = resolve(repoRoot);
    const realRoot = safeResolveReal(absRoot);
    if (isAbsolute(raw) || /^[A-Za-z]:\//.test(slashRaw)) {
      const absFile = resolve(raw);
      const realFile = resolveWithExistingAncestor(absFile);
      if (isWithinDir(realRoot, realFile)) {
        const rel = slashPath(relative(realRoot, realFile));
        return rel ? posix.normalize(rel).replace(/^(?:\.\/)+/, "") || "." : ".";
      }
      if (isWithinDir(absRoot, absFile)) {
        const rel = slashPath(relative(absRoot, absFile));
        return rel ? posix.normalize(rel).replace(/^(?:\.\/)+/, "") || "." : ".";
      }
    }
  }
  const normalized = posix.normalize(slashRaw).replace(/^(?:\.\/)+/, "");
  return normalized || ".";
}

function extractNormalizedFindingValue(finding, allowMessage = true) {
  if (typeof finding.normalizedValue === "string" && finding.normalizedValue.trim()) {
    return normalizeValuePart(finding.normalizedValue);
  }
  const normProp = normalizeValuePart(finding.prop ?? finding.property);
  const normVal = normalizeValuePart(finding.value);
  const normSnippet = normalizeValuePart(finding.snippet ?? finding.code ?? finding.excerpt);
  const pairStr =
    finding.fg && finding.bg
      ? `${String(finding.fg).trim()}->${String(finding.bg).trim()}`
      : finding.fg
      ? String(finding.fg).trim()
      : "";
  const extraParts = [
    finding.token,
    finding.selector,
    finding.pair,
    finding.gap,
    pairStr,
    finding.targetRuleId,
    finding.label,
    finding.mode,
  ]
    .map(normalizeValuePart)
    .filter(Boolean);

  const parts = [];
  if (normProp || normVal) {
    parts.push(normProp && normVal ? `${normProp}:${normVal}` : normProp || normVal);
  }
  if (normSnippet && normSnippet !== parts[0]) {
    parts.push(normSnippet);
  }
  for (const extra of extraParts) {
    if (!parts.includes(extra)) parts.push(extra);
  }
  if (parts.length > 0) {
    return parts.join("|");
  }

  if (allowMessage && typeof finding.message === "string" && finding.message.trim()) {
    const lineStripped = finding.message
      .replace(/([A-Za-z0-9_./-]+\.[A-Za-z][A-Za-z0-9]*):\d+(?::\d+)?/g, "$1")
      .replace(/\bline\s+#?\d+(?:\s*,\s*col(?:umn)?\s+#?\d+)?\b/gi, "");
    const normMsg = normalizeValuePart(lineStripped);
    if (normMsg) return normMsg;
  }
  return "default";
}

function extractComponentOrRoute(finding, relPosixPath, repoRoot) {
  if (typeof finding.component === "string" && finding.component.trim()) {
    return finding.component.trim();
  }
  if (typeof finding.route === "string" && finding.route.trim()) {
    let r = finding.route.trim().replace(/\s+/g, "");
    if (r.length > 1) r = r.replace(/\/+$/, "");
    return r || "/";
  }
  if (typeof finding.url === "string" && finding.url.trim()) {
    const rawUrl = finding.url.trim();
    try {
      const u = new URL(rawUrl);
      if (u.protocol === "http:" || u.protocol === "https:") {
        if (typeof finding.storyId === "string" && finding.storyId.trim() && /\/iframe\.html$/i.test(u.pathname || "")) {
          if (relPosixPath && relPosixPath !== "unknown" && relPosixPath !== "runtime") return relPosixPath;
          const sid = finding.storyId.trim();
          return sid.includes("--") ? sid.split("--")[0] || "storybook" : "storybook";
        }
        let p = u.pathname || "/";
        if (p.length > 1) p = p.replace(/\/+$/, "");
        return `${p}${u.search || ""}`;
      }
      if (u.protocol === "file:") {
        if (relPosixPath && relPosixPath !== "unknown" && relPosixPath !== "runtime") {
          return relPosixPath;
        }
        try {
          const fsPath = fileURLToPath(u);
          return normalizeRelPosixPath(fsPath, repoRoot);
        } catch {
          return u.pathname || rawUrl;
        }
      }
      return `${u.pathname || "/"}${u.search || ""}`;
    } catch {
      return rawUrl.replace(/\/+$/, "") || "/";
    }
  }
  if (relPosixPath && relPosixPath !== "unknown" && relPosixPath !== "runtime") {
    return relPosixPath;
  }
  if (typeof finding.storyId === "string" && finding.storyId.includes("--")) {
    return finding.storyId.trim().split("--")[0] || "storybook";
  }
  return "runtime";
}

/**
 * Produce a line-number-free, formatting-invariant finding key.
 */
export function buildFindingKey(finding, repoRoot) {
  if (!isPlainObject(finding)) {
    throw new Error("Invalid finding: expected a plain object.");
  }
  const normRuleId = findingRuleIdOf(finding);
  const relPosixPath = normalizeRelPosixPath(findingFileOf(finding), repoRoot);

  const hasStory = typeof finding.storyId === "string" && finding.storyId.trim().length > 0;
  const hasRoute = typeof finding.route === "string" && finding.route.trim().length > 0;
  const hasUrl = typeof finding.url === "string" && finding.url.trim().length > 0;

  if (hasStory || hasRoute || hasUrl) {
    const storyPart = hasStory ? finding.storyId.trim() : "page";
    const componentOrRoute = extractComponentOrRoute(finding, relPosixPath, repoRoot);
    return `${componentOrRoute}::${storyPart}::${normRuleId}`;
  }

  const normalizedValue = extractNormalizedFindingValue(finding);
  return `${relPosixPath}::${normRuleId}::${normalizedValue}`;
}

// ───────── Finding-baseline identity v2 (`dsaf-finding-baseline/2`) ─────────
// Identity = ruleId + hash of what the finding is about (`aboutOf`: one declaration, selector, element, token pair, ...) +
// occurrence index of that pair in the file. NOT part of the identity: engine, line number, absolute path; the message only
// for the names in it, or when nothing else is certain. A finding is new unless an entry is proven to be its own: one with
// the same identity in its file, or in another file that no longer holds that part of the source -> reported as `moved`.
// Entries of earlier releases hold the hash of the whole line, and for a line with several declarations or tags that of
// one of them (`preciseHash`). They answer only in their own file: see earlierSnippets.
export { normalizeSnippet };
export const BASELINE_SCHEMA_V1 = "dsaf-baseline/1";
export const BASELINE_SCHEMA_V2 = "dsaf-finding-baseline/2";

export function isFindingBaselineDoc(doc) {
  return isPlainObject(doc) && (doc.schema === BASELINE_SCHEMA_V1 || doc.schema === BASELINE_SCHEMA_V2) && Array.isArray(doc.entries);
}

const CSS_LIKE_FILE_RE = /\.(?:css|scss|sass|less|pcss|postcss|styl)$/i;

// ───────── The identity in baselines of earlier releases: read, never written ─────────
/** The declarations or opening tags of a file, as earlier releases found them. */
function scanSnippetUnits(text, cssLike) {
  const units = [];
  if (cssLike) {
    let start = 0;
    let paren = 0;
    let quote = "";
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quote) {
        if (c === "\\") i++;
        else if (c === quote) quote = "";
      } else if (c === '"' || c === "'") quote = c;
      else if (c === "/" && text[i + 1] === "*") {
        const e = text.indexOf("*/", i + 2);
        i = e < 0 ? text.length : e + 1;
      } else if (c === "(") paren++;
      else if (c === ")") paren = Math.max(0, paren - 1);
      else if (paren === 0 && (c === "{" || c === "}" || c === ";")) {
        const rawSeg = text.slice(start, i);
        if (c !== "{" && rawSeg.trim()) {
          units.push({ start: start + rawSeg.length - rawSeg.trimStart().length, end: start + rawSeg.trimEnd().length });
        }
        start = i + 1;
      }
    }
    return units;
  }
  const tagStart = /<[A-Za-z]/g;
  for (let m; (m = tagStart.exec(text)); ) {
    const i = m.index;
    if (i > 0 && /[\w)\]]/.test(text[i - 1])) continue; // `a<b`, `Array<string>`: not a tag
    let depth = 0;
    let quote = "";
    for (let j = i + 1; j < text.length && j - i < 4000; j++) {
      const c = text[j];
      if (quote) {
        if (c === "\\") j++;
        else if (c === quote) quote = "";
      } else if (c === '"' || c === "'" || c === "`") quote = c;
      else if (c === "{") depth++;
      else if (c === "}") depth--;
      else if (depth === 0 && c === "<") break;
      else if (depth <= 0 && c === ">") {
        units.push({ start: i, end: j + 1 });
        break;
      }
    }
  }
  return units;
}

/** What the snippets need to know about a line, worked out once per line (a minified file has all its findings on one); null for a blank one. */
function lineInfoAt(src, line) {
  if (src.lineInfo.has(line)) return src.lineInfo.get(line);
  let info = null;
  const ls = src.lineStarts[line - 1];
  const lineText = ls === undefined ? "" : src.text.slice(ls, (src.lineStarts[line] ?? src.text.length + 1) - 1);
  if (lineText.trim()) {
    const a = ls + lineText.length - lineText.trimStart().length;
    const b = ls + lineText.trimEnd().length;
    const units = unitsIn(src.units, a, b);
    const parts = units.map((u) => normalizeSnippet(src.text.slice(u.start, u.end))).filter(Boolean);
    info = { ls, a, b, unitCount: units.length, snippet: parts.length > 0 ? parts.join(";") : normalizeSnippet(lineText) };
  }
  src.lineInfo.set(line, info);
  return info;
}

/** The one unit under `column`: empty when the line has fewer than two, or the column is that of its first character. */
function preciseSnippetAt(src, line, column) {
  const info = lineInfoAt(src, line);
  if (!info || info.unitCount < 2) return "";
  const off = info.ls + column - 1;
  if (off <= info.a || off >= info.b) return "";
  const unit = unitsIn(src.units, off, off + 1).pop(); // innermost when tags nest in JSX braces
  return unit ? normalizeSnippet(src.text.slice(unit.start, unit.end)) : "";
}

/** The hashes that an entry of an earlier release can have for a finding: `[field of the entry, snippet]`, the most precise first. */
function earlierSnippets(src, finding, stood) {
  // The text with its comments first, as it was hashed; then without them, for a finding that got one since.
  src.earlier ??= [src.raw, src.clean].map((text) => {
    const units = scanSnippetUnits(text, CSS_LIKE_FILE_RE.test(src.file));
    let reach = 0;
    for (const u of units) u.reach = reach = Math.max(reach, u.end);
    return { text, lineStarts: src.lineStarts, units, lineInfo: new Map() };
  });
  const out = [];
  for (const one of src.earlier) {
    if (Number.isInteger(finding.column) && finding.column >= 1) out.push(["preciseHash", preciseSnippetAt(one, finding.line, finding.column)]);
    const info = lineInfoAt(one, finding.line);
    const first = src.earlier[0].lineInfo.get(finding.line);
    // One string for one text: comparing two copies of a minified line for each finding on it takes quadratic time.
    if (info && !info.isShared && info.snippet === first?.snippet) info.snippet = first.snippet;
    if (info) info.isShared = true;
    out.push(["snippetHash", info?.snippet]);
  }
  const alone = normalizeSnippet(stood); // the line was split or joined since
  for (const text of [alone, alone.replace(/\/?>$/, (end) => (end === ">" ? "/>" : ">"))]) out.push(["preciseHash", text], ["snippetHash", text]);
  return out.filter(([, snippet]) => snippet);
}

function cmpCodePoint(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

const BROWSER_RULE_RE = /^(?:axe\/|dsaf\/(?:runtime|craft|multipage|slop|brand)-)/i;
// audit-runtime.mjs sets `engine` for the rules that it shares with the file scan.
const isBrowserFinding = (f) => f.engine === "axe" || f.engine === "dsaf" || BROWSER_RULE_RE.test(String(f.ruleId ?? ""));

/** What a browser finding is about: its selector, or the name that its probe gives the element or the pattern. */
function browserElementOf(f) {
  const names = [f.pattern, f.kind, f.tell, f.dimension, f.category, f.label, f.visibleLabel, f.accessibleName].filter((v) => typeof v === "string" && v.trim());
  return f.selector || names.join(" ") || /'([^']+)'|"([^"]+)"/.exec(String(f.message ?? ""))?.[0] || "";
}

// The hash of what a finding stands on in its source starts with this. Without it (and without `browser`) an entry was
// written by an earlier release.
const SOURCE_HASH = "s:";
const sourceHashOf = (unit) => SOURCE_HASH + createHash("sha256").update(placeText(unit)).digest("hex").slice(0, 16);
const isEarlierEntry = (entry) => !entry.browser && !entry.snippetHash.startsWith(SOURCE_HASH);

// Rules of the file, token and custom scans, whose findings have a line and a column. "axe/" is the browser audit.
const isScanRule = (ruleId) => FILE_SCAN_RULES.has(ruleId) || TOKEN_SCAN_RULES.has(ruleId) || !/^(?:dsaf|axe)\//.test(ruleId);
/** What the findings of a rule are known by, see KINDS in finding-identity.mjs. undefined for a rule that nobody has decided on. */
export const identityOfRule = (ruleId) => identityKindOf(ruleId, isScanRule(ruleId));

/**
 * Reads the files of a project for the identities. A file that is not in `repoRoot`, is over 5 MB or is not text gives null.
 */
function sourceReader(repoRoot) {
  const rootReal = repoRoot ? safeResolveReal(repoRoot) : null;
  const sources = new Map();
  return (rel) => {
    if (sources.has(rel)) return sources.get(rel);
    let src = null;
    try {
      const abs = isAbsolute(rel) ? rel : resolve(repoRoot, rel);
      const absReal = rootReal && safeResolveReal(abs);
      if (absReal && isWithinDir(rootReal, absReal) && !lstatSync(abs).isSymbolicLink() && statSync(absReal).isFile() && statSync(absReal).size <= 5 * 1024 * 1024) {
        const decoded = decodeSourceBytes(readFileSync(absReal));
        if (typeof decoded === "string") src = readSource(decoded.replace(/\r\n?/g, "\n"), rel);
      }
    } catch {}
    sources.set(rel, src);
    return src;
  };
}

/**
 * Build v2 identity records (`{ ruleId, tier, file, snippetHash, occurrence, browser? }` + the source `finding`).
 * `browser`: the options of the browser audit the findings come from. `loadSource`: a sourceReader.
 * `unit`: the part of the file that the finding stands on, the only thing that can move to another file; undefined when it
 * has none, or when it is not certain: then the finding is known by its rule, message and file.
 * `formerHashes`: other hashes that an entry of the finding can have, see `former` and `worse` of aboutOf.
 * `places`: the files that an entry of the finding can name. `earlier()`: the hashes that entries of earlier releases can
 * have for the finding, `[field, hash]`; `lineOneHash()`: one that names the page or line 1 of the file only.
 */
function buildV2Records(list, repoRoot, { browser = [], loadSource = sourceReader(repoRoot) } = {}) {
  const hashes = new Map(); // one line's snippet can be as long as the file: hash it once, not once per finding
  const hash16 = (snippet) => {
    if (!hashes.has(snippet)) hashes.set(snippet, createHash("sha256").update(snippet).digest("hex").slice(0, 16));
    return hashes.get(snippet);
  };
  const seen = new Map();
  return list.map((finding) => {
    if (!isPlainObject(finding)) throw new Error("Invalid finding: expected a plain object.");
    const ruleId = findingRuleIdOf(finding);
    const tier = typeof finding.tier === "string" && finding.tier.trim() ? finding.tier.trim().toLowerCase() : "reflex";
    const rawFile = findingFileOf(finding);
    const fileIsUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(rawFile);
    const rel = fileIsUrl ? "unknown" : normalizeRelPosixPath(rawFile, repoRoot);
    const hasStr = (v) => typeof v === "string" && v.trim().length > 0;
    const isRuntime =
      fileIsUrl || rel === "runtime" || hasStr(finding.storyId) || hasStr(finding.route) || hasStr(finding.url) || (rel === "unknown" && hasStr(finding.selector));
    const isBrowser = isRuntime || isBrowserFinding(finding);
    const place = isRuntime
      ? extractComponentOrRoute(fileIsUrl && !hasStr(finding.url) ? { ...finding, url: rawFile } : finding, rel, repoRoot)
      : isAbsolute(rel) || /^[A-Za-z]:\//.test(rel)
      ? posix.basename(rel) // never store absolute paths
      : rel;
    const src = !isRuntime && Number.isInteger(finding.line) && finding.line > 0 ? loadSource(rel) : null;
    // The finding's own prop/value/snippet fields, never the message.
    const ownValue = () => normalizeSnippet(extractNormalizedFindingValue(finding, false));
    const lineOf = (line) => (src && earlierSnippets(src, { line }, "")[0]?.[1]) || "";
    let snippetHash;
    let lineOne = null;
    let earlier = () => [];
    let formerHashes = [];
    const about = isBrowser ? null : aboutOf(src, { ...finding, ruleId }, identityOfRule(ruleId));
    if (isBrowser) {
      // The browser audit names the element, not a source line: its findings on a local page all say line 1.
      const element = browserElementOf(finding);
      snippetHash = hash16(!isRuntime || finding.selector ? normalizeSnippet(element) : normalizeSnippet(`${finding.storyId ?? ""} ${element}`));
      lineOne = () => (isRuntime ? normalizeSnippet(finding.selector ?? finding.storyId ?? "") : lineOf(finding.line) || ownValue());
    } else {
      // Not certain what it is about: the whole message, without the line numbers in it.
      const message = String(finding.message ?? "").replace(/\bline \d+(?:\.\.\d+)?/g, "line");
      const told = (text) => `message\0${ownValue()}\0${normalizeUnit(text)}`;
      const text = about?.text ?? told(messageText(message));
      snippetHash = SOURCE_HASH + hash16(text);
      formerHashes = [about?.former, about?.worse, about?.former || about?.part ? null : told(message)].filter((x) => x && x !== text).map((x) => SOURCE_HASH + hash16(x));
      earlier = () => [...(src ? earlierSnippets(src, finding, about?.unit ?? "") : []), ["snippetHash", ownValue()]].map(([field, snippet]) => [field, hash16(snippet)]);
      // Token rules reported line 1 of a JSON token file until they got real lines.
      if (src && hasLegacyLineOneKey(finding)) lineOne = () => lineOf(1);
    }
    const file = about?.isTotal ? "." : place;
    const seenKey = `${file}\0${ruleId}\0${snippetHash}`;
    const occurrence = seen.get(seenKey) ?? 0;
    seen.set(seenKey, occurrence + 1);
    const { defectCount } = finding;
    return { ruleId, tier, file, snippetHash, occurrence, ...(defectCount > 0 ? { defectCount } : {}), ...(isBrowser ? { browser } : {}), finding, unit: about?.unit, formerHashes, places: [...new Set([file, place])], earlier, lineOneHash: () => lineOne && hash16(lineOne()) };
  });
}

function countByTier(findings) {
  const out = { total: findings.length, floor: 0, reflex: 0, finish: 0 };
  for (const f of findings) {
    const t = String(f?.tier || "reflex").toLowerCase();
    if (t in out && t !== "total") out[t]++;
  }
  return out;
}

function extractFindingsList(input) {
  if (Array.isArray(input)) return input;
  if (isPlainObject(input)) {
    if (Array.isArray(input.ciFindings)) return input.ciFindings;
    if (isPlainObject(input.ciFindings) && Array.isArray(input.ciFindings.active)) return input.ciFindings.active;
    if (Array.isArray(input.active)) return input.active;
    if (Array.isArray(input.findings)) return input.findings;
  }
  throw new Error("Expected an array of findings or a DSAF JSON report containing 'ciFindings', 'active', or 'findings'.");
}

function buildFindingRecord(finding, repoRoot) {
  const key = buildFindingKey(finding, repoRoot);
  const ruleId = findingRuleIdOf(finding);
  const tier = typeof finding.tier === "string" && finding.tier.trim() ? finding.tier.trim().toLowerCase() : "reflex";
  const relPosixPath = normalizeRelPosixPath(findingFileOf(finding), repoRoot);
  const hasStory = typeof finding.storyId === "string" && finding.storyId.trim().length > 0;
  const hasRoute = typeof finding.route === "string" && finding.route.trim().length > 0;
  const hasUrl = typeof finding.url === "string" && finding.url.trim().length > 0;
  const file =
    relPosixPath !== "unknown"
      ? relPosixPath
      : hasStory || hasRoute || hasUrl
      ? extractComponentOrRoute(finding, relPosixPath, repoRoot)
      : "unknown";
  const normalizedValue =
    hasStory || hasRoute || hasUrl ? (hasStory ? finding.storyId.trim() : "page") : extractNormalizedFindingValue(finding);
  return { key, ruleId, tier, file, normalizedValue };
}

const minorOf = (v) => /^\d+\.\d+/.exec(String(v ?? "").trim())?.[0] || "";
/** The rule set a run gates on, as "major.minor": the `--rule-set` / config `ruleSet` pin, else the rules of this tool version. */
export const effectiveRuleSet = (pin) => minorOf(Array.isArray(pin) ? pin.join(".") : pin) || minorOf(DIFF_VERSION);

/**
 * D6: was the baseline written by another major.minor tool version, gate profile or rule set than this run uses?
 * Returns null, or an object with one `{ baseline, current }` pair per differing aspect. An aspect the baseline does not
 * record (older baselines) or the run does not know (no profile passed) is never a mismatch.
 */
export function baselineMismatchOf(baselineDoc, currentProfile, currentRuleSetPin) {
  const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : "");
  const minor = (v) => minorOf(v) || v;
  const out = {};
  const add = (key, baseline, current, same = baseline === current) => {
    if (baseline && current && !same) out[key] = { baseline, current };
  };
  const baseVersion = str(baselineDoc?.engine_version);
  add("toolVersion", baseVersion, DIFF_VERSION, minor(baseVersion) === minor(DIFF_VERSION));
  add("profile", str(baselineDoc?.profile), str(currentProfile));
  add("ruleSet", str(baselineDoc?.ruleSet), effectiveRuleSet(currentRuleSetPin));
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Write a canonical `dsaf-finding-baseline/2` JSON file (identity v2, deterministic, no absolute paths).
 * Ratchet: overwriting an existing baseline with findings it does not already cover throws unless `opts.allowIncrease`.
 * `opts.run`: the report `findings` comes from (default: `findings` itself), see entryStates. Entries of the old
 * baseline whose finding this run did not judge are kept. `opts.keep`: `{ entries, waived, waivedFindings }` instead.
 */
export function writeFindingBaseline(findings, outPath, opts = {}) {
  const baseGuardRoot = opts.rootDir || opts.repoRoot || null;
  const outGitRoot = findGitRoot(dirname(resolve(String(outPath || ""))));
  const guardRoots = [
    ...(Array.isArray(opts.rootDirs) ? opts.rootDirs : []),
    ...(baseGuardRoot ? [baseGuardRoot] : []),
    ...(outGitRoot ? [outGitRoot] : []),
  ];
  const absOut = assertWritableOutputFile(
    outPath,
    opts.outLabel || "--write-baseline",
    guardRoots.length > 0 ? { rootDirs: guardRoots } : {}
  );
  // The entries and the waived findings that this run did not judge go into the new file.
  if (existsSync(absOut) && statSync(absOut).isFile()) assertUtf8ForRewrite(readFileSync(absOut), absOut);
  const list = extractFindingsList(findings);
  const run = opts.run ?? findings;
  const againstOld = (doc) => diffFindingsAgainstBaseline(list, doc, { repoRoot: opts.repoRoot, warnMismatch: false, run, whole: opts.whole, baselinePath: absOut });
  if (!opts.allowIncrease && existsSync(absOut)) {
    const prevStat = statSync(absOut);
    if (!prevStat.isFile()) {
      throw new Error(`--write-baseline path is not a regular file: ${absOut}`);
    }
    if (prevStat.size > MAX_DIFF_JSON_BYTES) {
      throw new Error(`Existing baseline ${absOut} exceeds ${(MAX_DIFF_JSON_BYTES / 1_000_000).toFixed(0)} MB safety limit (${prevStat.size} bytes).`);
    }
    if (prevStat.size > 0) {
      const prevText = decodeSourceBytes(readFileSync(absOut));
      if (prevText === null) {
        throw new Error(
          `Refusing to overwrite undecodable existing baseline ${absOut}: pass --allow-increase to replace it.`
        );
      }
      let prev;
      try {
        prev = JSON.parse(prevText.replace(/^\uFEFF/, ""));
      } catch (err) {
        throw new Error(
          `Refusing to overwrite corrupt existing baseline ${absOut} (${escCtl(err?.message || err)}): pass --allow-increase to replace it.`
        );
      }
      if (!isFindingBaselineDoc(prev)) {
        throw new Error(
          `Refusing to overwrite non-baseline existing file ${absOut}: pass --allow-increase to replace it.`
        );
      }
      const grow = againstOld(prev);
      if (grow.newCount > 0) {
        const f0 = grow.newFindings[0];
        throw new Error(
          `Refusing to grow finding baseline ${absOut}: ${grow.newCount} finding(s) are not covered by the existing baseline ` +
            `(first: ${escCtl(f0.ruleId || f0.rule || "unknown")} at ${escCtl(f0.file || "unknown")}${f0.line ? `:${escCtl(f0.line)}` : ""}). ` +
            "The ratchet only goes down: fix them, or pass --allow-increase to accept the new debt on purpose."
        );
      }
    }
  }
  const keep = opts.keep ?? { ...keptOf(againstOld(existingBaseline(absOut)), absOut), waivedFindings: waivedOf(run) };
  const plain = ({ ruleId, tier, file, snippetHash, occurrence, preciseHash, defectCount, browser, finding, scope = keep.scopeOf.get(finding) }) => ({ ruleId, tier, file, snippetHash, occurrence, ...(defectCount ? { defectCount } : {}), ...(preciseHash ? { preciseHash } : {}), ...(browser ? { browser } : {}), ...(scope ? { scope } : {}) });
  const sorted = (records) => {
    const seen = new Map();
    return records.map(plain).sort((a, b) => cmpCodePoint(a.file, b.file) || cmpCodePoint(a.ruleId, b.ruleId) || cmpCodePoint(a.snippetHash, b.snippetHash) || a.occurrence - b.occurrence).map((e) => {
      const key = `${e.file}\0${e.ruleId}\0${e.snippetHash}`; // a kept entry can have the number of a new one
      seen.set(key, (seen.get(key) ?? -1) + 1);
      return { ...e, occurrence: seen.get(key) };
    });
  };
  const browser = browserOptionsOf(run);
  const entries = sorted([...buildV2Records(list, opts.repoRoot, { browser }), ...keep.entries]);
  const waived =
    keep.waived || keep.waivedFindings
      ? sorted([...buildV2Records(keep.waivedFindings || [], opts.repoRoot, { browser }), ...(keep.waived || [])]).map(({ defectCount, ...entry }) => entry)
      : null;
  const profile =
    typeof opts.profile === "string" && opts.profile.trim()
      ? opts.profile.trim()
      : isPlainObject(findings) && typeof findings.profile === "string" && findings.profile.trim()
      ? findings.profile.trim()
      : null;
  const doc = {
    schema: BASELINE_SCHEMA_V2,
    version: 2,
    engine_version: DIFF_VERSION,
    profile,
    ruleSet: effectiveRuleSet(opts.ruleSet ?? (isPlainObject(findings) ? findings.ruleSet : undefined)),
    generated: deterministicNowIso(),
    ...(rootLabelOf(opts.repoRoot) ? { root: rootLabelOf(opts.repoRoot) } : {}),
    totalEntries: entries.length,
    summary: countByTier(entries),
    entries,
    // What was waived when the baseline was written. These are not accepted findings: a finding waived later is one that
    // an entry stands for, and the comparison has to tell the two apart. Absent when the run did not say.
    ...(waived ? { waived } : {}),
  };
  writeValidatedOutputFile(absOut, JSON.stringify(doc, null, 2) + "\n", {
    label: opts.outLabel || "--write-baseline",
    rootDir: opts.rootDir || opts.repoRoot,
    ...(guardRoots.length > 0 ? { rootDirs: guardRoots } : {}),
  });
  return doc;
}

const filesText = (n) => `${n} file${n === 1 ? "" : "s"}`;
const WAY_OUT =
  'Raise DSAF_FILE_TIMEOUT_MS (time limit) or "maxFileSize" in dsaf.config.json (size), leave the files out with "ignores", or accept skipped files with "failOnUnanalysed": false.';

/**
 * Refuses a report that does not hold every finding of its run: none of `diff`, `write` and `prune` can tell a finding
 * that is gone from one that was cut off.
 */
function assertWholeReport(report, label, diff) {
  if (!isPlainObject(report)) return;
  const refuse = (what, how) => {
    throw Object.assign(new Error(`The report in ${label} ${what}, so it cannot be compared with a baseline. ${how}`), { exitCode: 2 });
  };
  const cut = report.truncated;
  const waived = cut?.lists?.waivedFindings;
  for (const [n, what] of [[cut, "findings"], [waived, "waived findings"]]) {
    if (Number(n?.total) > Number(n?.included)) refuse(`is cut: it lists ${n.included} of ${n.total} ${what}`, "Write it with --max-findings-in-summary 0.");
  }
  if (typeof report.scope === "string" && report.scope && diff && needsWholeRun(diff)) {
    const f = diff.newFindings.find((x) => isDecidedOutside([x]));
    refuse(`is of --scope ${report.scope} alone, and ${f ? `${findingRuleIdOf(f)} at ${findingFileOf(f)} can depend on files outside of it` : "a file with an entry in the baseline is gone, so its findings can be outside of it now"}`, "Write it without --scope, or let 'dsaf audit --scope <dir> --finding-baseline <file>' or 'dsaf baseline write --scope <dir>' make the comparison.");
  }
  if (report.findingBaselineDiff?.scopeNew) refuse("lists only the findings that are not in a baseline (--scope-new)", "Write it without --scope-new.");
}

/** The waived findings of a report, or null when it does not list them. */
function waivedOf(report) {
  if (!isPlainObject(report)) return null;
  for (const list of [report.waivedFindings, report.waived, report.ciFindings?.waived]) if (Array.isArray(list)) return list;
  return report.schema === "dsaf-audit/1" && report.ciGate?.waived === 0 ? [] : null;
}

const runtimeOf = (report) => (report?.schema === "dsaf-runtime/2" ? report : isPlainObject(report?.runtime) ? report.runtime : null);
/** The browser and the opt-in checks of the browser audit in a report; undefined when it does not say. */
const browserOptionsOf = (report) => (Array.isArray(runtimeOf(report)?.options) ? runtimeOf(report).options.map(String) : undefined);

// The checks outside the browser audit that a run makes only on request, and where its report says that it did.
const ON_REQUEST = [
  [/^dsaf\/design-md-/, /\.md$/i, (doc, file) => doc.designMd?.file === file],
  [/^dsaf\/regression-detected$/, null, (doc) => doc.regressionDiff],
  [/^dsaf\/new-drift-finding$/, null, (doc) => doc.findingBaselineDiff],
  [/^dsaf\/policy-changed$/, null, (doc) => doc.changedLines],
  [/^dsaf\/unused-ignore$/, null, (doc) => doc.optionalChecks?.includes("report-unused-ignores")],
  // Without --rtl the rule still runs where the project or the file shows that it is used right to left.
  [/^dsaf\/no-physical-properties$/, null, (doc, _file, found) => doc.optionalChecks?.includes("rtl") || found.has("dsaf/no-physical-properties")],
  [null, /(?:^|\/)\.dsaf\/waivers\.json$/, (doc) => doc.waivers],
];

// The checks of a design system as a package. A run makes them only when it takes the scanned directory for one (Mode S).
const MODE_S_RULE_RE = /^dsaf\/(?:component-parity-gap|llms-txt-missing|registry-schema-invalid|rsc-barrel-use-client|optional-peer-leak|duplicate-animation-lib|bundle-gzip-budget)$/;

// Which rules a report of one scan speaks for. An audit makes every scan.
const COMMENT_RULE_RE = /^dsaf\/(?:waiver-malformed|waiver-reason-weak|floor-waiver-rejected|unused-ignore)$/;
const RULES_OF = {
  "dsaf-hook/1": (id) => FILE_SCAN_RULES.has(id) || COMMENT_RULE_RE.test(id),
  "dsaf-tokens/2": (id) => TOKEN_SCAN_RULES.has(id) || /^dsaf\/(?:dtcg-|token-(?!role-))/.test(id),
  "dsaf-adoption/1": (id) => PROJECT_RULE_RE.test(id),
};
const FILE_SCAN_RULES = new Set([...legacyRuleIds("file-scan"), ...["floor", "reflex", "finish"].flatMap((tier) => fileScanRuleIds(tier))]);
const TOKEN_SCAN_RULES = new Set([...legacyRuleIds("token-scan"), ...MODULE_RULES.map((r) => r.meta.id).filter((id) => !FILE_SCAN_RULES.has(id))]);
// These name the scanned directory: "." in a run over the whole project, the scope with --scope.
const PROJECT_RULE_RE = /^dsaf\/(?:adoption-low|story-coverage-gap)$/;
// Rules of the scans that read a project as a whole: what they find in a directory depends on tokens, components and packages
// outside of it. With --scope they see the scope only, and find more or less there than a run over the project does.
const needsProject = (ruleId) => /^dsaf\//.test(ruleId) && !FILE_SCAN_RULES.has(ruleId) && !COMMENT_RULE_RE.test(ruleId) && !BROWSER_RULE_RE.test(ruleId) && !ON_REQUEST.some(([rule]) => rule?.test(ruleId));
// What a run with --scope can find and the run over the whole project does not: totals of a directory, the checks of a design
// system in a project that is none, files that DSAF reads from the scanned directory, and tokens whose names several packages
// use. tests/rules/baseline-scope.mjs holds this list and the one in docs/concepts.md against the rule fixtures.
const SCOPE_ONLY_RULE_RE = /^dsaf\/(?:css-proliferation|design-md-.+|bilingual-parity-gap|deprecated-prop-used|manifest-coverage-gap|provenance-stale|waiver-receipt-drift|semantic-orphan-var|dtcg-.+|token-(?!role-).+)$/;
export const isScopeOnlyRule = (ruleId) => [SCOPE_ONLY_RULE_RE, MODE_S_RULE_RE, PROJECT_RULE_RE].some((re) => re.test(ruleId));
const isWithinLabel = (dir, file) => dir === "." || file === dir || file.startsWith(`${dir}/`);

/**
 * What stands at a path of a project: "file" (or a directory), "link" when it or a directory above it is one, null when
 * there is no entry with exactly this name, undefined when nobody can tell. `list(dir)`: the names in a directory, and whether
 * each is a link; null when there is no such directory, undefined when it cannot be read. A look at the file itself does
 * not do: a disk that ignores case, or the form of an accent, finds a renamed file under its old name.
 */
export function standsAt(file, list) {
  let dir = "";
  for (const name of file.split("/").filter((part) => part && part !== ".")) {
    const names = list(dir);
    if (!names) return names;
    if (!names.has(name)) return null;
    if (names.get(name)) return "link";
    dir = dir ? `${dir}/${name}` : name;
  }
  return "file";
}

/**
 * What a run can say about a baseline entry that no finding at its own place claims. An entry stands for one finding:
 *   "free"      the finding is gone: its file was judged and has no such finding, or the file no longer exists.
 *   "unjudged"  the run cannot tell: the file is outside --scope, left out by "ignores" or a default exclusion, or was not
 *               analysed; the page was not opened; the report covers only part of the findings; or the run did not look
 *               for the rule (off in the config, a custom rule it does not have, a check nobody asked for). A profile or
 *               a rule set only moves a finding to another tier, so the finding is still there and keeps its entry; a report
 *               of one tier (`dsaf hook check`) speaks for an entry of that tier only when all three are as in the baseline.
 * Only a free entry may answer for a finding at another place, is reported as resolved, and is pruned. A bare list of
 * findings (no report around it) counts as complete. `text` names the files that make the run incomplete (null when there
 * are none: the policy "failOnUnanalysed": false accepts files skipped for size or content, never a failed file).
 */
function entryStates(report, root, baselineDoc = {}, loadSource = sourceReader(root)) {
  const isReport = isPlainObject(report) && (typeof report.schema === "string" || isPlainObject(report.files));
  const doc = isReport ? report : {};
  const cov = isPlainObject(doc.files) ? doc.files : {};
  const rows = (list) => (Array.isArray(list) ? list.map((x) => (typeof x === "string" ? { path: x } : x)).filter((x) => typeof x?.path === "string") : []);
  const [failed, skipped, excluded, generated] = [rows(cov.failed), rows(cov.skipped), rows(cov.excluded), rows(cov.generated)];
  const accepted = doc.ciVerdict?.unanalysedPolicy === "off";
  const count = Math.max(Number(cov.failedCount) || 0, failed.length) + (accepted ? 0 : Number(cov.unjudgedCount) || 0);
  const named = [...failed, ...(accepted ? [] : skipped.filter((x) => isUnjudgedSkip(x.reason)))].slice(0, 10);
  const pagesFailed = rows((doc.runtime ?? doc).unanalysedTargets?.map?.((u) => ({ path: u?.file ?? u?.target, reason: u?.reason })));
  const scope = typeof doc.scope === "string" ? slashPath(doc.scope).replace(/^\.\/|\/+$/g, "") : "";
  // An entry that a run with --scope wrote for a finding that a run of the project does not have: only a run with the same
  // scope can say that it is resolved, as long as there is such a directory.
  const canMove = (ruleId) => ["place", "token"].includes(identityOfRule(ruleId)?.kind);
  /**
   * The first question about an entry: is its directory gone, the one of its scope, or the one of its file when the finding
   * cannot be in another file? Nobody can look there again, so it does not matter what this run looked for.
   */
  const hasLostPlace = ({ scope: ownScope, file, ruleId, browser }) =>
    typeof ownScope === "string" ? isGone(ownScope) : !browser && !BROWSER_RULE_RE.test(ruleId) && !canMove(ruleId) && isGone(PROJECT_RULE_RE.test(ruleId) ? file : posix.dirname(file));
  // The report gives paths relative to the scanned directory; entries are relative to the target.
  const pathSet = (list) => new Set(list.flatMap(({ path }) => (scope ? [`${scope}/${path}`, path] : [path])));
  const paths = pathSet([...failed, ...skipped, ...excluded, ...generated]);
  for (const { path } of rows(doc.leftOut)) paths.add(path);
  const [isHook, isAudit, isTokens] = ["dsaf-hook/1", "dsaf-audit/1", "dsaf-tokens/2"].map((schema) => doc.schema === schema);
  // The report does not list every file it left out (an audit names 200 of each kind by default), says nothing about its
  // waived findings, or speaks for the changed files only: then it judged a file only when it has a finding in it.
  const cutList = [["failed", failed], ["skipped", skipped], ["excluded", excluded], ["generated", generated]].find(([kind, list]) => (Number(cov[`${kind}Count`]) || 0) > list.length);
  const partial = Boolean(cutList) || (isHook && Boolean(doc.changed)) || (isAudit && !waivedOf(doc)) || doc.schema === "dsaf-adoption/1";
  let isCut = false; // an entry could not be judged only because a list is cut
  // An audit names what its token scan alone did not read, as a minified file, or only counts it.
  const tokenPaths = pathSet(rows(doc.tokens?.leftOut));
  const isTokenListCut = Boolean(doc.tokens?.leftOutCount) && !doc.tokens.leftOut;
  const seen = new Set(partial ? extractFindingsList(doc).map((f) => normalizeRelPosixPath(findingFileOf(f), root)) : []);
  const found = new Set([...(isReport ? extractFindingsList(doc) : []), ...(waivedOf(doc) || [])].map((f) => String(f?.ruleId ?? "").toLowerCase()));
  const rulesOff = new Set((doc.config?.rulesOff || []).map((id) => String(id).toLowerCase()));
  // Whether the run looked for a rule of the file, token and repository scans. A report of one scan does not speak for the
  // others, and a file scan of one tier does not list a finding that a profile moved to another.
  const lookedFor = ({ ruleId, file, tier }) => {
    if (doc.schema === undefined) return true;
    const isCustom = !/^(?:dsaf|axe)\//.test(ruleId);
    if (!isAudit && !(RULES_OF[doc.schema] && (isCustom || RULES_OF[doc.schema](ruleId)))) return false;
    // A report of an earlier release does not say which rules were off.
    if (MODE_S_RULE_RE.test(ruleId) && doc.recon?.recommendedMode !== "S" && !found.has(ruleId)) return false;
    if (ruleId === "dsaf/story-coverage-gap" && !(doc.storyCoverage?.applicable ?? doc.adoption?.storyCoverageApplicable) && !found.has(ruleId)) return false;
    if (isTokens ? !doc.leftOut : doc.config && !Array.isArray(doc.optionalChecks)) return false;
    if (isHook && (doc.tier ?? "all") !== "all") {
      const level = doc.config?.ruleLevels?.[ruleId];
      const isSameGate = doc.profile === baselineDoc.profile && effectiveRuleSet(doc.ruleSet) === baselineDoc.ruleSet;
      if (!isSameGate || tier !== doc.tier || (level && tier !== (level === "error" ? "floor" : "reflex"))) return false;
    }
    if (isCustom && !(doc.config?.customRules || []).some((id) => String(id).toLowerCase() === ruleId)) return false;
    const check = ON_REQUEST.find(([rule]) => rule?.test(ruleId)) ?? ON_REQUEST.find(([, path]) => path?.test(file));
    return !check || Boolean(check[2](doc, file, found));
  };
  const runtime = runtimeOf(doc);
  const pageOf = (file) => buildV2Records([{ ruleId: "page", engine: "dsaf", file }], root, { loadSource })[0].file;
  const pages = (Array.isArray(runtime?.pages) ? runtime.pages : Array.isArray(runtime?.files) ? runtime.files.map((f) => f?.file) : []).filter((p) => typeof p === "string");
  const opened = new Set((pages.length > 0 ? [...pages, "runtime"] : []).map(pageOf));
  const options = browserOptionsOf(doc);
  // What the browser audit could not decide on a page: "needsReview" names the rule ("axe/*" when axe-core did not run).
  const undecided = new Set((Array.isArray(runtime?.needsReview) ? runtime.needsReview : []).filter((n) => typeof n?.file === "string").map((n) => `${pageOf(n.file)}\0${String(n.ruleId).toLowerCase()}`));
  // An entry holds the browser and the opt-in checks of the run that found it: a run without them does not judge it.
  const browserJudged = ({ ruleId, file, browser }) =>
    (opened.has(file) || (opened.size > 0 && !file.startsWith("/") && /\.\w+$/.test(file) && isGone(file))) && Array.isArray(browser) && browser.every((o) => options?.includes(o)) && !undecided.has(`${file}\0${ruleId}`) && !(ruleId.startsWith("axe/") && undecided.has(`${file}\0axe/*`));
  // The project was a design system when its baseline was written and is none now: the run of the package judges its entries.
  const isOfPackage = ({ ruleId, file }) => MODE_S_RULE_RE.test(ruleId) && isWithinLabel(scope, file) && ![undefined, "S"].includes(doc.recon?.projectMode);
  const listings = new Map();
  const listOf = (dir) => {
    if (!listings.has(dir)) {
      let list;
      try {
        list = new Map(readdirSync(join(root, dir), { withFileTypes: true }).map((e) => [e.name, e.isSymbolicLink()]));
      } catch (err) {
        list = err?.code === "ENOENT" || err?.code === "ENOTDIR" ? null : undefined;
      }
      listings.set(dir, list);
    }
    return listings.get(dir);
  };
  const standing = (file) => (root ? standsAt(file, listOf) : undefined);
  // Also when a link stands there now: the file that it leads to has another name.
  const isGone = (file) => [null, "link"].includes(standing(file));
  const isV1Doc = baselineDoc.schema === BASELINE_SCHEMA_V1;
  const fileStates = new Map();
  /** Whether one of `list` is the file, or a directory above it that was not read. */
  const holds = (list, file) => {
    for (let p = file; p !== "."; p = posix.dirname(p)) {
      if (list.has(p)) return true;
      if (p === "/") break;
    }
    return list.has(".");
  };
  const stateOfFile = (file) => {
    if (standing(file) === "link") return "free";
    if (holds(paths, file)) return "unjudged";
    if (isGone(file)) return "free";
    if (scope && !isWithinLabel(scope, file)) return "unjudged";
    if (!partial || seen.has(file)) return "free";
    isCut ||= Boolean(cutList) && doc.schema !== undefined && cutList[0] !== "failed"; // failed files stop the run anyway
    return "unjudged";
  };
  /** The files that this run did not read and that a finding of `file` can be in now: those with the same extension. */
  const unreadLike = (file) => {
    const ext = posix.extname(file).toLowerCase();
    const has = (path, ...exts) => exts.includes(posix.extname(path).toLowerCase());
    // A path without an extension in the list of the file scan is a directory that could not be read.
    return [...[...paths].filter((path) => has(path, ext, "")), ...[...tokenPaths].filter((path) => has(path, ext))].filter((path) => standing(path) === "file");
  };
  /**
   * Whether an entry of a file that is gone can stand for a finding in a file that this run did not read: the file has another
   * name now, outside of --scope, under "ignores", or is too large. Then nobody knows that it is resolved.
   */
  const canBeUnread = ({ file, ruleId, snippetHash, scope: ownScope }) => {
    if (!isReport || !isGone(file)) return false;
    if (!canMove(ruleId)) return false;
    if (standing(file) === "link" && holds(paths, file)) return true; // it leads to a file that the run did not read
    if (scope && ownScope !== scope) return true;
    return unreadLike(file).some((path) => {
      const src = loadSource(path);
      // The hash of a token, or of an entry of an earlier release, does not say which part of the source it is of.
      if (!src || identityOfRule(ruleId).kind === "token" || ruleId === "dsaf/tailwind-theme-contract" || !snippetHash?.startsWith(SOURCE_HASH)) return true;
      src.hashes ??= new Set([...unitsByText(src).keys()].map(sourceHashOf));
      return src.hashes.has(snippetHash);
    });
  };
  return {
    text:
      count > 0
        ? `${filesText(count)} could not be analysed: ${named.map((x) => `${x.path} (${x.reason})`).join(", ")}${count > named.length ? ` and ${count - named.length} more` : ""}`
        : pagesFailed.length > 0
        ? `${pagesFailed.length} page(s) could not be opened: ${pagesFailed.slice(0, 10).map((x) => x.path).join(", ")}`
        : null,
    isGone,
    /** Whether the token scan of this run read the file. */
    hasRead: (file) => stateOfFile(file) === "free" && !isTokenListCut && !holds(tokenPaths, file),
    scope,
    // Two scans find some rules, and neither finds all that both do; others need the files outside --scope. A report of one
    // scan, or of a scope, does not call an entry of theirs resolved.
    mayMiss: (entry) => {
      if (hasLostPlace(entry)) return isReport && (!isAudit || Boolean(scope)) && canMove(entry.ruleId);
      if (typeof entry.scope === "string" && entry.scope !== scope) return true;
      return (!isAudit && isReport && FILE_SCAN_RULES.has(entry.ruleId) && TOKEN_SCAN_RULES.has(entry.ruleId)) || (Boolean(scope) && entry.scope !== scope && needsProject(entry.ruleId) && !isOfPackage(entry)) || (!isV1Doc && canBeUnread(entry));
    },
    assertNotCut: () => {
      if (!isCut) return;
      const [kind, list] = cutList ?? [];
      if (!kind) throw Object.assign(new Error("The report only counts the files that the token scan did not read, so it cannot be compared with this baseline. Write it with this release and --max-findings-in-summary 0."), { exitCode: 2 });
      const how = isHook ? "Write it with this release of 'dsaf hook check --json'." : "Write it with this release and --max-findings-in-summary 0.";
      throw Object.assign(new Error(`The report names only ${list.length} of ${cov[`${kind}Count`]} ${kind} files, so it cannot be compared with this baseline. ${how}`), { exitCode: 2 });
    },
    stateOf: (entry) => {
      const { file, ruleId, browser } = entry;
      if (!isReport || hasLostPlace(entry)) return "free";
      const isBrowser = browser || file.startsWith("/") || BROWSER_RULE_RE.test(ruleId);
      // Also when the file is gone: it can have another name now.
      if (rulesOff.has(ruleId) || !(isBrowser ? browserJudged(entry) : lookedFor(entry))) return "unjudged";
      if (isBrowser) return "free";
      if (PROJECT_RULE_RE.test(ruleId)) return file === (scope || ".") || isGone(file) ? "free" : "unjudged";
      if (!fileStates.has(file)) fileStates.set(file, stateOfFile(file));
      if (fileStates.get(file) === "free" && RULES_OF["dsaf-tokens/2"](ruleId) && !FILE_SCAN_RULES.has(ruleId) && !isGone(file)) {
        isCut ||= isTokenListCut;
        if (isTokenListCut || holds(tokenPaths, file)) return "unjudged";
      }
      return fileStates.get(file);
    },
  };
}

/**
 * Rules whose finding in a directory can be wrong only because files outside of it are missing, so that a run over the whole
 * project decides against one of --scope:
 *   semantic-orphan-var      another package uses the variable
 *   tailwind-theme-contract  another package has the theme that defines the utility
 *   off-scale-*              another package has more steps of the scale
 *   dtcg-unresolved-ref      another package has the token
 */
const DECIDED_OUTSIDE_RE = /^dsaf\/(?:semantic-orphan-var|tailwind-theme-contract|off-scale-(?:font-size|spacing|z-index|radius)|dtcg-unresolved-ref)$/;
const isDecidedOutside = (findings) => findings.some((f) => DECIDED_OUTSIDE_RE.test(findingRuleIdOf(f)));
/** Whether a run with --scope needs one of the whole project to be compared: `diff`, the comparison without it. */
export const needsWholeRun = (diff) => isDecidedOutside(diff.newFindings) || diff.rewrite.needsWhole;

/**
 * The report of a run with --scope, without the findings of those rules that a run over the whole project (`whole`) does not
 * have. Such a finding stays when that run did not read its file, or has the same finding at any place: it can name only the
 * first of several. Every other finding of the scope stays.
 */
export function withoutOverruled(scoped, whole, root) {
  const loadSource = sourceReader(root);
  const { hasRead } = entryStates(whole, root, {}, loadSource);
  const known = (list) => new Set(buildV2Records(list.filter((f) => isDecidedOutside([f])), root, { loadSource }).map(nameOf));
  const nameOf = ({ ruleId, finding, snippetHash }) => `${ruleId} ${ruleId === "dsaf/semantic-orphan-var" ? finding.message : snippetHash}`;
  const inWhole = known([...extractFindingsList(whole), ...(waivedOf(whole) ?? [])]);
  const keep = (list) => list.filter((f) => !isDecidedOutside([f]) || !hasRead(String(f.file ?? "")) || inWhole.has(nameOf(buildV2Records([f], root, { loadSource })[0])));
  const waived = waivedOf(scoped);
  return { ...scoped, ciFindings: keep(extractFindingsList(scoped)), ...(waived ? { waivedFindings: keep(waived) } : {}) };
}

const incompleteBaselineError = (text, outPath) =>
  Object.assign(new Error(`${text}. A baseline written from this run would miss the findings there, so nothing was written to ${outPath}. ${WAY_OUT}`), { exitCode: 3 });

/** The baseline that a write replaces, or one without entries (writeFindingBaseline judges a file that is not a baseline). */
function existingBaseline(path) {
  try {
    const doc = JSON.parse(decodeSourceBytes(readFileSync(path)).replace(/^\uFEFF/, ""));
    if (isFindingBaselineDoc(doc)) return doc;
  } catch {}
  return { schema: BASELINE_SCHEMA_V2, entries: [] };
}

/** What a rewritten baseline takes over from the old one. The legacy format has no hashes to take over, so there it stops the run. */
function keptOf(diff, outPath) {
  const entries = diff.notJudgedEntries ?? [];
  if (entries.length > 0 && diff.baselineSchema === BASELINE_SCHEMA_V1) {
    const names = [...new Set(entries.map((e) => String(e.file ?? e.key)))];
    throw incompleteBaselineError(`${filesText(names.length)} with entries in the legacy ${BASELINE_SCHEMA_V1} baseline could not be analysed, or lie outside the scan: ${names.slice(0, 10).join(", ")}`, outPath);
  }
  return { entries, waived: diff.rewrite.waived, scopeOf: diff.rewrite.scopeOf };
}

/** The directory that a baseline is for, from the Git root; "" outside of a Git repository. */
function rootLabelOf(root) {
  const at = root && safeResolveReal(resolve(root));
  const top = at && findGitRoot(at);
  return top ? slashPath(relative(safeResolveReal(top), at)) || "." : "";
}

/**
 * Refuses a run of another directory than the baseline is for: there every entry looks as if its file was gone, so a copy of
 * an accepted finding would pass as moved, and `write` and `prune` would drop the entries. `write` records the directory
 * (`root`). When the baseline lies in the scanned directory itself, where `write` puts it, and was written for one beside it,
 * the directory was moved or copied as a whole, and the next `write` records the new one. A baseline without `root`, or for a
 * directory that is gone since, is for the directory that it is kept in; one that is
 * kept elsewhere has to show that it is for this one and not for the Git root or the current directory above it: by more
 * entries with a file that is only here than with one that is only there. A file name that both have proves nothing.
 * Entries with the name of the scanned directory in front are always of the directory above.
 */
function assertSameRoot(root, entries, baselinePath, recorded) {
  if (!root) return;
  const at = safeResolveReal(resolve(root));
  const top = findGitRoot(at);
  const file = baselinePath ? resolveWithExistingAncestor(resolve(baselinePath)) : "";
  /** Stops with commands that work from the current directory. `for_`: the directory that the baseline is for. */
  const stop = (why, for_, more = "") => {
    const cwd = safeResolveReal(process.cwd());
    const say = (path) => {
      const text = escCtl(slashPath(relative(cwd, path)) || ".");
      return /[^\w./@+-]/.test(text) ? `"${text}"` : text;
    };
    const own = join(at, ".dsaf/baseline.json");
    const write = `'dsaf baseline write ${say(at)} --out ${say(own)}'`;
    const ways = [
      own === file ? `${existsSync(join(for_, ".dsaf/baseline.json")) ? `delete ${say(own)}` : `move ${say(own)} to ${say(join(for_, ".dsaf/baseline.json"))}`} and run ${write}` : existsSync(own) ? `use its own baseline, with '--finding-baseline ${say(own)}'` : `run ${write}`,
      file && isWithinDir(for_, at) ? `run 'dsaf audit ${say(for_)} --scope ${say(join(cwd, relative(for_, at)))} --finding-baseline ${say(file)}'` : "",
      more && own !== file && !existsSync(own) ? more.replace("%", say(own)) : "",
    ].filter(Boolean);
    const here = rootLabelOf(at);
    throw Object.assign(new Error(`The baseline is not for ${here === "." ? "the root of the repository" : `the directory ${escCtl(here || say(at))}`}: ${why}. To have one for it, ${ways.join("; or ")}.`), { exitCode: 2 });
  };
  const isKeptHere = Boolean(file) && isWithinDir(at, file);
  const own = top && typeof recorded === "string" && recorded ? resolve(safeResolveReal(top), recorded) : "";
  const isOwn = own === at;
  if (own && !isOwn && isWithinDir(safeResolveReal(top), own) && existsSync(own)) {
    const isBeside = !isWithinDir(own, at) && !isWithinDir(at, own);
    const isMoved = isBeside ? [at, join(at, ".dsaf")].includes(dirname(file)) : isKeptHere && isWithinDir(own, at);
    if (!isMoved) stop(`it was written for ${recorded === "." ? "the root of the repository" : `the directory ${escCtl(recorded)}`}`, own);
  }
  const above = [top, process.cwd()].filter(Boolean).map(safeResolveReal).filter((dir) => dir !== at && isWithinDir(dir, at));
  const files = [...new Set(entries.filter(({ file, browser }) => file && !browser && !file.startsWith("/")).map(({ file }) => file))];
  const only = (one, other) => files.filter((file) => existsSync(join(one, file)) && !existsSync(join(other, file)));
  for (const dir of files.length > 0 ? above : []) {
    const stray = only(dir, at);
    const isForHere = only(at, dir).length > stray.length;
    const named = isForHere ? "" : stray.find((file) => file.startsWith(`${slashPath(relative(dir, at))}/`));
    if (!named && (isOwn || isKeptHere || isForHere)) continue;
    const why = named || stray.length > 0 ? `its entry for ${escCtl(named ?? stray[0])} is a file of the directory above` : "it does not say so, and its entries fit the directory above as well";
    stop(why, dir, named ? "" : "if it was written for this directory, move it to %");
  }
}

// The legacy `dsaf-baseline/1` key embeds the message text. The colour-distance label in messages changed from
// `ΔE=<n>` to `ΔE_OK=<n>`; both sides of a legacy match read the new label as the old one, so an unchanged finding still
// matches its entry. Identity v2 does not use the message and is not affected.
const legacyMessageKey = (key) => String(key).replace(/ΔE_OK=/g, "ΔE=");

/**
 * The findings of a run for the matcher. `defects`: how many an entry must have accepted; a waiver is for any number.
 * `pathsOf(file)`: the names that a file can have in `items`.
 */
function currentsOf(list, { root, loadSource, isV1, isWaived = false, pathsOf = (file) => [file] }) {
  const defects = (finding) => (isWaived ? undefined : finding.defectCount);
  if (isV1) {
    return list.map((finding) => {
      const [key, baseKey = ""] = pathsOf(findingFileOf(finding)).map((file, i) => legacyMessageKey(buildFindingKey(i ? { ...finding, file } : finding, root)));
      return { finding, defects: defects(finding), keys: [["key", key]], pageKeys: [["key", baseKey]], fileKey: "" };
    });
  }
  return buildV2Records(list, root, { loadSource }).map((r) => {
    const keyed = (hash) => `${r.ruleId}\0${hash}`;
    return {
      finding: r.finding,
      defects: defects(r.finding),
      keys: [["key", keyed(r.snippetHash)]],
      formerKeys: r.formerHashes.flatMap((hash) => [["pkey", keyed(hash)], ["key", keyed(hash)]]),
      get earlierKeys() {
        return (this.earlierOnce ??= r.earlier().map(([field, hash]) => [field === "preciseHash" ? "pkey" : "key", keyed(hash)]));
      },
      // The same path only: an entry that names the page or the file, not the finding. Rewriting the baseline re-keys it.
      get pageKeys() {
        const hash = r.lineOneHash();
        return hash ? [["key", keyed(hash)]] : [];
      },
      fileKey: r.file,
      places: r.places,
      unit: r.unit,
      browser: r.browser,
      // The finding as something that another one can be, as an entry is.
      asItem: () => ({ entry: { ruleId: r.ruleId, tier: r.tier, file: r.file, snippetHash: r.snippetHash, defectCount: r.finding.defectCount, browser: r.browser }, key: keyed(r.snippetHash), pkey: r.formerHashes.length > 0 ? keyed(r.formerHashes[0]) : "", fileKey: r.file, isEarlier: false, used: false }),
    };
  });
}

/** The entries of a baseline for the matcher. */
const itemsOf = (entries, isV1) =>
  entries.map((entry, idx) => {
    const ok = isPlainObject(entry) && (isV1 ? typeof entry.key === "string" && entry.key.trim() : typeof entry.ruleId === "string" && typeof entry.snippetHash === "string");
    if (!ok) {
      throw new Error(
        `Invalid baseline entry at index ${idx}: expected object with ${isV1 ? "non-empty string 'key'" : "string 'ruleId' and 'snippetHash'"}.`
      );
    }
    return isV1
      ? { entry, key: legacyMessageKey(entry.key), fileKey: "", used: false }
      : {
          entry,
          key: `${String(entry.ruleId).trim().toLowerCase()}\0${entry.snippetHash}`,
          // Written by earlier releases only: see earlierSnippets. (That of `asItem` is the former hash.)
          pkey: typeof entry.preciseHash === "string" && entry.preciseHash ? `${String(entry.ruleId).trim().toLowerCase()}\0${entry.preciseHash}` : "",
          fileKey: typeof entry.file === "string" ? entry.file : "",
          isEarlier: isEarlierEntry(entry),
          used: false,
        };
  });
const subjectOf = ({ entry: { key, file, ruleId, tier, browser, snippetHash, scope } }) => {
  const isV1 = ruleId === undefined;
  const [keyFile, , keyRule] = isV1 ? key.split("::") : [];
  const rule = isV1 ? /(?:^|::)((?:axe|dsaf)\/[^:]+)/.exec(key)?.[1] ?? keyRule ?? "" : ruleId.trim().toLowerCase();
  return { file: String(file ?? keyFile ?? ""), ruleId: rule, tier, browser, snippetHash, scope };
};

// An entry of the legacy format is of its path only: when the file is gone, so is its finding.
const isFreeIn = (states, item) => states.stateOf(subjectOf(item)) === "free" || (item.entry.ruleId === undefined && states.isGone(subjectOf(item).file));

/**
 * Gives each finding of `current` and `waivedNow` at most one of `items`, in `cur.item`: at its own place, else one whose
 * finding has left its file (`cur.moved`). `cur.isGrown`: it stands for more defects than the item. A finding that has an item
 * keeps it, and one that `wasThere` goes first. `waivedFirst`: lists that the waived findings take from before the others; null when nobody recorded what was
 * waived, and then the active findings come first. `isMovedOut(item)`: whether an item of a file that is gone left the scope.
 */
function assignItems({ current, waivedNow, items, waivedFirst, states, loadSource, isV1, pathsOf = (file) => [file], isMovedOut }) {
  const hasEarlier = !isV1 && [...items, ...(waivedFirst ?? []).flat()].some((it) => it.isEarlier);
  // A count match: each finding of `list` without an entry takes an unused one of `from` with its identity. `atOwnPlace`:
  // of its own path only. Only there, or when its file no longer exists, does an entry of an earlier release answer.
  const claim = (list, from, atOwnPlace, neededBy = (cur) => cur.defects) => {
    const match = (keysOf, items) => {
      const open = list.filter((cur) => !cur.item);
      if (open.length === 0) return;
      const buckets = new Map();
      const place = (field, file, key) => `${field}\0${atOwnPlace ? file : ""}\0${key}`;
      for (const item of items) {
        for (const field of item.used ? [] : ["key", "pkey"]) {
          const k = item[field] && place(field, item.fileKey, item[field]);
          if (!k) continue;
          const count = item.entry.defectCount ?? Infinity;
          if (!buckets.has(k)) buckets.set(k, new Map());
          if (buckets.get(k).has(count)) buckets.get(k).get(count).push(item);
          else buckets.get(k).set(count, [item]);
        }
      }
      if (buckets.size === 0) return;
      for (const bucket of buckets.values()) for (const same of bucket.values()) same.reverse(); // pop() takes them in the order of the baseline
      // The entry with the smallest number of defects that is enough, so that every finding gets one if that is possible.
      const take = (k, needed = 0) => {
        const bucket = buckets.get(k);
        let best;
        for (const [count, same] of bucket ?? []) {
          while (same.at(-1)?.used) same.pop();
          if (same.length > 0 && count >= needed && !(best <= count)) best = count;
        }
        return bucket?.get(best)?.pop();
      };
      for (const cur of open) {
        for (const [field, key] of keysOf(cur)) for (const file of atOwnPlace && !isV1 ? cur.places.flatMap(pathsOf) : [""]) if (key) cur.item ??= take(place(field, file, key), neededBy(cur));
        if (!cur.item) continue;
        cur.item.used = true;
        cur.byPage = keysOf === pageKeysOf && !isV1;
        cur.moved = !isV1 && !cur.places.includes(cur.item.fileKey);
      }
    };
    // One with two keys comes last, and takes the entry that only it can have.
    match((cur) => (cur.formerKeys?.length > 0 ? [] : cur.keys), from);
    match((cur) => [...(cur.formerKeys ?? []), ...cur.keys], from);
    if (hasEarlier) match((cur) => cur.earlierKeys ?? [], from.filter((it) => it.isEarlier && (atOwnPlace || states.isGone(it.fileKey))));
    // Entries that name the page or the file, not the finding. No longer written.
    if (atOwnPlace) match(pageKeysOf, isV1 ? from : from.filter((it) => !it.entry.snippetHash.startsWith(SOURCE_HASH)));
  };
  const pageKeysOf = (cur) => cur.pageKeys;
  const knownFirst = (a, b) => Number(Boolean(b.wasThere)) - Number(Boolean(a.wasThere));
  const byPlace = (list) => [...list].sort((a, b) => knownFirst(a, b) || cmpCodePoint(a.fileKey, b.fileKey) || (a.finding.line ?? 0) - (b.finding.line ?? 0) || (a.finding.column ?? 0) - (b.finding.column ?? 0));
  /** How many findings of this run are at a place with an identity. */
  const present = new Map();
  for (const cur of isV1 ? [] : [...waivedNow, ...current]) present.set(`${cur.fileKey}\0${cur.keys[0][1]}`, (present.get(`${cur.fileKey}\0${cur.keys[0][1]}`) ?? 0) + 1);
  /**
   * Whether the finding of an entry has left its file, so that it can be `cur`, one with the same identity in another file:
   * the file is gone, or this run read it and every part of it with that text has its own finding.
   */
  const hasLeft = (it, cur) => {
    if (states.isGone(it.fileKey)) return !states.scope || !isMovedOut(it);
    const src = loadSource(it.fileKey);
    return Boolean(src) && (unitsByText(src).get(cur.unit)?.length ?? 0) <= (present.get(`${it.fileKey}\0${it.key}`) ?? 0);
  };
  // Findings that left their file: first the pair of files that share the most, so that a renamed file keeps all of its
  // entries and a copy in a third file gets none. Only what stands on a part of the source can move.
  const claimMoved = (all, entries, neededBy) => {
    const list = all.filter((cur) => !cur.item && cur.unit !== undefined).sort(knownFirst);
    const byKey = new Map(list.flatMap((cur) => [...(cur.formerKeys ?? []), ...cur.keys].map(([, key]) => [key, cur])));
    const from = entries.filter((it) => it.isEarlier || (byKey.has(it.key) && hasLeft(it, byKey.get(it.key))));
    const [openOf, freeOf, filesOf] = [new Map(), new Map(), new Map()];
    const add = (map, key, value) => (map.has(key) ? map.get(key).push(value) : map.set(key, [value]));
    for (const it of from) add(freeOf, it.fileKey, it);
    for (const it of from) if (!filesOf.get(it.key)?.includes(it.fileKey)) add(filesOf, it.key, it.fileKey);
    const shared = new Map();
    for (const cur of list) {
      if (cur.item) continue;
      add(openOf, cur.fileKey, cur);
      // ponytail: a finding that 50 files share says nothing about which file moved.
      const files = filesOf.get(cur.keys[0][1]) ?? [];
      if (files.length <= 50) for (const file of files) shared.set(`${file}\0${cur.fileKey}`, (shared.get(`${file}\0${cur.fileKey}`) ?? 0) + 1);
    }
    const sameName = (pair) => Number(posix.basename(pair[0]) === posix.basename(pair[1]));
    const pairs = [...shared].map(([pair, n]) => [...pair.split("\0"), n]).sort((a, b) => b[2] - a[2] || sameName(b) - sameName(a));
    for (const [file, to] of pairs) claim(openOf.get(to), freeOf.get(file), false, neededBy);
    claim(list, from, false, neededBy);
  };
  const free = (list) => list.filter((it) => !it.used && isFreeIn(states, it));
  waivedNow = [...waivedNow].sort(knownFirst);
  for (const from of waivedFirst ?? []) {
    claim(waivedNow, from, true);
    claimMoved(waivedNow, free(from));
  }
  const waivedSince = waivedNow.filter((cur) => !cur.item);
  // Active and waived findings of a file in one pass: a copy below an accepted finding gets no entry, waived or not.
  claim(waivedFirst ? byPlace([...waivedSince, ...current]) : current, items, true);
  // What is left at its own place stands for more defects than the entry accepted. It is new, and the entry stays for the others.
  const claimGrown = (match, from) => {
    const list = current.filter((cur) => !cur.item && cur.defects);
    match(list, from, () => 0);
    for (const cur of list) cur.isGrown = Boolean(cur.item);
  };
  claimGrown((list, from, neededBy) => claim(list, from, true, neededBy), items);
  if (!waivedFirst) claim(waivedSince, items, true);
  if (isV1) return;
  const left = free(items);
  claimMoved(waivedFirst ? [...waivedSince, ...current] : current, left);
  claimGrown(claimMoved, left);
}

/**
 * With --changed-lines, the merge base says what was accepted (`base`, from confirmPreExisting). Each entry belongs to the
 * finding that it stands for there, or to nobody. A finding of now has the entry of the finding that it was there, and one
 * that was not there has none, unless the change itself wrote the entry. So whatever happened on the base branch since the
 * baseline was written, a change cannot spend an entry on something new.
 */
function assignFromBase({ base, root, run, baselinePath, baselineDoc, isV1, current, waivedNow, items, states, loadSource, leftScope, assignRest }) {
  const now = [current, waivedNow];
  const listsOf = (doc) => JSON.stringify([doc.entries, doc.waived]);
  const { was, entryOf, oldItems, isRewritten } = base.view(() => {
    const loadSource = sourceReader(root);
    let doc = existingBaseline(resolve(baselinePath));
    let list;
    try {
      list = itemsOf(doc.entries, doc.schema === BASELINE_SCHEMA_V1);
    } catch {
      [doc, list] = [{ schema: BASELINE_SCHEMA_V2, entries: [] }, []]; // no baseline there
    }
    const isOldV1 = doc.schema === BASELINE_SCHEMA_V1;
    const recorded = !isOldV1 && Array.isArray(doc.waived) ? itemsOf(doc.waived, false) : null;
    const files = Object.fromEntries(["failed", "skipped", "excluded", "generated"].map((kind) => [kind, [run.files, base.files].flatMap((x) => x?.[kind] ?? [])]));
    const read = (isV1) => [base.findings, base.waived].map((findings, i) => currentsOf(findings, { root, loadSource, isV1, isWaived: i === 1 }));
    const [active, waived] = read(isOldV1);
    // Of a file whose past Git does not know, only its place says what a finding was.
    for (const cur of [...active, ...waived]) if (base.isOfUnknownPast(cur.finding)) cur.unit = undefined;
    assignItems({ current: active, waivedNow: waived, items: list, waivedFirst: recorded && [recorded], states: entryStates({ ...run, files, ciFindings: base.findings, waivedFindings: base.waived }, root, doc, loadSource), loadSource, isV1: isOldV1, isMovedOut: () => false });
    const isEntry = new Set(list);
    const was = (isOldV1 ? read(false) : [active, waived]).map((side) => side.map((cur) => ({ ...cur.asItem(), finding: cur.finding })));
    return { was, oldItems: list, isRewritten: listsOf(doc) !== listsOf(baselineDoc), entryOf: new Map([...active, ...waived].filter((cur) => isEntry.has(cur.item)).map((cur) => [cur.finding, cur])) };
  });

  // What each finding of now was at the merge base.
  const paths = (file) => [...new Set([file, base.pathOf(file)])];
  const heads = isV1 ? now.map((side, i) => currentsOf(side.map((cur) => cur.finding), { root, loadSource, isWaived: i === 1, pathsOf: paths })) : now;
  const wasItem = new Map(was.flat().map((it) => [it.finding, it]));
  for (const cur of heads.flat()) {
    const it = wasItem.get(base.pairs.get(cur.finding));
    if (it && !it.used) (cur.item = it).used = true;
  }
  const toWas = (lists, given, states, isMovedOut) => assignItems({ current: lists[0], waivedNow: lists[1], items: given.flat(), waivedFirst: [given[1], given.flat()], states, loadSource, isV1: false, pathsOf: paths, isMovedOut });
  const isMovedOut = leftScope((whole, wholeStates) => {
    const lists = [extractFindingsList(whole), waivedOf(whole) ?? []].map((list, i) => currentsOf(list.filter((f) => f.scope !== "pre-existing" && base.isTouched(f)), { root, loadSource, isWaived: i === 1, pathsOf: paths }));
    const given = was.map((side) => side.map((it) => ({ ...it, used: false })));
    toWas(lists, given, wholeStates, () => false);
    return new Map(lists.flat().filter((cur) => cur.item).map((cur) => [cur.item.entry, cur.fileKey]));
  });
  toWas(heads, was, states, isMovedOut);
  const wasOf = new Map(heads.flat().filter((cur) => cur.item).map((cur) => [cur.finding, cur.item.finding]));

  // The entries that are still in the file. The others there are the ones that the change wrote.
  const nameOf = ({ key, pkey, fileKey, entry }) => [key, pkey, fileKey, entry.defectCount].join("\0");
  const still = new Map();
  for (const it of [...items].reverse()) still.set(nameOf(it), [...(still.get(nameOf(it)) ?? []), it]);
  const stillOf = new Map(oldItems.map((it) => [it, still.get(nameOf(it))?.pop()]));
  const written = [...still.values()].flat();
  const tooFew = [];
  for (const cur of now.flat()) {
    delete cur.item;
    cur.isGrown = cur.moved = false;
    cur.wasThere = wasOf.has(cur.finding);
  }
  assignRest([]); // what the file says was waived when it was written has no entry
  for (const [i, side] of now.entries()) {
    for (const cur of side) {
      const owner = entryOf.get(wasOf.get(cur.finding));
      const it = owner && stillOf.get(owner.item);
      if (!it) continue;
      if (cur.item) {
        if (isRewritten) written.push(it); // the change recorded its waiver, so the entry with this name is for another one
        continue;
      }
      if (i === 0 && cur.defects > it.entry.defectCount) tooFew.push([cur, it]);
      else Object.assign(cur, { item: it, byPage: owner.byPage, moved: !isV1 && !cur.places.includes(it.fileKey) });
      it.used = true;
    }
  }
  assignRest(written);
  for (const [cur, it] of tooFew) {
    if (cur.item) it.used = false;
    else Object.assign(cur, { item: it, isGrown: true });
  }
}

/**
 * Diff active findings against a finding baseline. `dsaf-finding-baseline/2` uses identity v2 (rename/format/message
 * proof, reports `moved`); legacy `dsaf-baseline/1` is still matched by its message-based key and flagged in `notice`.
 * `baselinedCount` includes moved findings; `baselinedByTier` uses the CURRENT tier of each suppressed finding.
 *
 * Every entry stands for one finding. While that finding is at its place (active or waived), the entry answers for it and
 * for no other. Only an entry that is free (entryStates) may answer for a
 * finding at another path, which is then "moved". So one accepted finding never answers for two. One that stands for several
 * defects (`defectCount`) needs an entry with at least as many; an entry without the field answers for any number.
 * `opts.run`: the report the findings come from (default: `findings`): what it left out, and its waived findings.
 * `opts.base`: the merge base of --changed-lines (assignFromBase); needs `opts.baselinePath`, where the baseline is.
 * `opts.whole`: for a run with --scope, the report of a run without it; needed when `rewrite.needsWhole` of the result says so.
 */
export function diffFindingsAgainstBaseline(findings, baselineDoc, opts = {}) {
  if (!isFindingBaselineDoc(baselineDoc)) {
    throw new Error(`Invalid finding baseline: expected ${BASELINE_SCHEMA_V2} (or legacy ${BASELINE_SCHEMA_V1}) object with an 'entries' array.`);
  }
  const isV1 = baselineDoc.schema === BASELINE_SCHEMA_V1;
  const currentList = extractFindingsList(findings);
  const run = opts.run ?? findings;
  const loadSource = sourceReader(opts.repoRoot);
  const states = entryStates(run, opts.repoRoot, baselineDoc, loadSource);
  const read = (list, isWaived) => currentsOf(list, { root: opts.repoRoot, loadSource, isV1, isWaived });
  const current = read(currentList, false);
  const waivedNow = read(waivedOf(run) || [], true);
  const items = itemsOf(baselineDoc.entries, isV1);
  const waivedItems = !isV1 && Array.isArray(baselineDoc.waived) ? itemsOf(baselineDoc.waived, false) : null;
  assertSameRoot(opts.repoRoot, items.map(subjectOf), opts.baselinePath, baselineDoc.root);
  // With --scope, a file that is gone can have another name outside of the scope now, and the run of each scope would take a
  // copy for the finding. The comparison of the whole project (`opts.whole`) tells which finding has the entry.
  let needsWhole = false;
  const leftScope = (placesIn) => {
    let places;
    return (it) => {
      needsWhole ||= !opts.whole;
      if (!opts.whole) return true;
      places ??= placesIn(opts.whole, entryStates(opts.whole, opts.repoRoot, baselineDoc, loadSource));
      return places.has(it.entry) && !isWithinLabel(states.scope, places.get(it.entry));
    };
  };
  const isMovedOut = leftScope(() => diffFindingsAgainstBaseline(opts.whole, baselineDoc, { ...opts, run: undefined, whole: undefined, base: undefined, warnMismatch: false }).rewrite.placeOf);
  // What was waived when the baseline was written has no entry. The other waived findings are ones an entry stands for; an
  // old baseline does not say which, so there the active findings come first.
  const assign = (items) => assignItems({ current, waivedNow, items, waivedFirst: waivedItems && [waivedItems], states, loadSource, isV1, isMovedOut });
  if (opts.base && opts.baselinePath) assignFromBase({ base: opts.base, root: opts.repoRoot, run, baselinePath: opts.baselinePath, baselineDoc, isV1, current, waivedNow, items, states, loadSource, leftScope, assignRest: assign });
  else assign(items);
  const recordedWaived = new Set(waivedItems);
  const waivedSince = waivedNow.filter((cur) => !recordedWaived.has(cur.item));
  const isKnown = (cur) => cur.item && !cur.isGrown;
  const movedCurrent = current.filter((cur) => isKnown(cur) && cur.moved);
  const baselinedFindings = [...current.filter((cur) => isKnown(cur) && !cur.moved), ...movedCurrent].map((cur) => cur.finding);
  const movedFindings = movedCurrent.map((cur) => ({
    ruleId: cur.item.entry.ruleId,
    tier: String(cur.finding.tier || cur.item.entry.tier || "reflex").toLowerCase(),
    from: cur.item.fileKey,
    to: cur.fileKey,
    ...(cur.finding.line ? { line: cur.finding.line } : {}),
  }));
  const newFindings = current.filter((cur) => !isKnown(cur)).map((cur) => cur.finding);
  const isResolved = (it) => isFreeIn(states, it) && !states.mayMiss(subjectOf(it));
  const [resolvedBaselineEntries, notJudgedEntries] = [true, false].map((gone) => items.filter((it) => !it.used && isResolved(it) === gone).map((it) => it.entry));
  states.assertNotCut();
  const waivedEntries = waivedSince.filter((cur) => cur.item).map((cur) => cur.item.entry);
  // Nobody knows whether these findings were there when the baseline was written for another directory.
  const ofScope = newFindings.find((f) => (states.scope ? isScopeOnlyRule(findingRuleIdOf(f)) : PROJECT_RULE_RE.test(findingRuleIdOf(f)) && items.some((it) => subjectOf(it).ruleId === findingRuleIdOf(f))));
  // Without this, a finding that the baseline seems to have would be called new for no visible reason.
  const grown = current.filter((cur) => cur.isGrown);
  const worse = grown[0];
  const oldBrowserKeys = current.filter((cur) => cur.byPage && cur.browser).length;

  const newAllowed = opts?.crossOsRatchet
    ? Math.max(2, Math.floor((opts.totalEvaluated ?? Math.max(currentList.length, 1)) * 0.005))
    : Number.isInteger(opts?.newAllowed) && opts.newAllowed > 0
    ? opts.newAllowed
    : 0;
  const newFloorFindings = newFindings.filter((f) => String(f?.tier || "").toLowerCase() === "floor");
  const newAdvisoryFindings = newFindings.filter((f) => String(f?.tier || "").toLowerCase() !== "floor");
  const toleratedAdvisoryCount =
    newAllowed > 0 && newFloorFindings.length === 0 && newAdvisoryFindings.length <= newAllowed
      ? newAdvisoryFindings.length
      : 0;
  const passed =
    newFloorFindings.length === 0 &&
    (newAdvisoryFindings.length === 0 || (newAllowed > 0 && newAdvisoryFindings.length <= newAllowed));
  // D6: information only. It never changes a count, `passed` or an exit code.
  const runDoc = isPlainObject(findings) ? findings : {};
  const baselineMismatch = baselineMismatchOf(baselineDoc, opts.profile ?? runDoc.profile, opts.ruleSet ?? runDoc.ruleSet);
  if (baselineMismatch && opts.warnMismatch !== false) {
    const label = { toolVersion: "DSAF version", profile: "gate profile", ruleSet: "rule set" };
    console.error(
      "[audit-diff] Warning: the finding baseline was written with another " +
        Object.entries(baselineMismatch).map(([k, v]) => `${label[k]} (${escCtl(v.baseline)}; this run: ${escCtl(v.current)})`).join(", ") +
        ". New and resolved counts can differ for that reason alone; rewrite the baseline with 'dsaf baseline write' to clear this."
    );
  }

  const diff = {
    schema: "dsaf-baseline-diff/1",
    engine_version: DIFF_VERSION,
    baselineSchema: baselineDoc.schema,
    ...(baselineMismatch ? { baselineMismatch } : {}),
    ...(isV1
      ? {
          notice:
            `Baseline is legacy ${BASELINE_SCHEMA_V1} (identity = file + rule + message text): file renames and reworded messages show up as new findings. ` +
            `Rewrite it as ${BASELINE_SCHEMA_V2} with 'dsaf baseline write <target> --out <baseline.json>' (or 'dsaf baseline prune').`,
        }
      : oldBrowserKeys > 0
      ? {
          notice:
            `${oldBrowserKeys} browser finding(s) match entries that name the page but not the element, so another element of the same page would match them too. ` +
            "Rewrite the baseline with 'dsaf baseline write' or 'prune' from a report with the same pages (--findings <report.json>).",
        }
      : worse
      ? {
          notice: `${findingRuleIdOf(worse.finding)} at ${escCtl(findingFileOf(worse.finding))}${worse.finding.line ? `:${worse.finding.line}` : ""} counts as new: it is one finding for ${worse.finding.defectCount} defects now, such as selectors of a list, and the baseline accepted ${worse.item.entry.defectCount}.`,
        }
      : ofScope
      ? {
          notice:
            (states.scope
              ? `${findingRuleIdOf(ofScope)} at ${escCtl(findingFileOf(ofScope))} can be a finding that only a run with --scope ${escCtl(states.scope)} has, so a baseline of the whole project does not have it. `
              : `${findingRuleIdOf(ofScope)} counts all files of the scanned directory, and the baseline has it for another directory than ${escCtl(findingFileOf(ofScope))}. `) +
            `If it is not new, run once 'dsaf baseline write .${states.scope ? ` --scope ${escCtl(states.scope)}` : ""} --allow-increase' to accept it.`,
        }
      : {}),
    passed,
    totalCurrent: currentList.length,
    baselinedCount: baselinedFindings.length,
    baselinedByTier: countByTier(baselinedFindings),
    newCount: newFindings.length,
    resolvedCount: resolvedBaselineEntries.length,
    movedCount: movedFindings.length,
    newFindings,
    baselinedFindings,
    movedFindings,
    resolvedBaselineEntries,
    // Entries this run cannot judge, and entries whose finding is now waived: neither new, baselined nor resolved.
    ...(notJudgedEntries.length > 0 ? { notJudgedCount: notJudgedEntries.length, notJudgedEntries } : {}),
    ...(waivedEntries.length > 0 ? { waivedCount: waivedEntries.length, waivedEntries } : {}),
    ratchet: {
      enabled: newAllowed > 0,
      newAllowed,
      toleratedCount: toleratedAdvisoryCount,
      fixedCount: resolvedBaselineEntries.length,
    },
  };
  // For `prune`: the waived findings without an entry, and the recorded ones this run cannot judge.
  const waivedKnown = waivedOf(run) !== null;
  // The scope to write down with a finding: that of its entry, and for a new one that of this run when the run over the whole
  // project does not have it, or, when there was none, can miss it. A run of the project that has it can judge it from now on.
  const placeOf = ({ fileKey, keys: [[, key]] }) => `${fileKey}\0${key}`;
  const inWhole = states.scope && opts.whole ? new Set(read([...extractFindingsList(opts.whole), ...(waivedOf(opts.whole) ?? [])]).map(placeOf)) : null;
  const isOnlyInScope = (cur) => !cur.browser && (inWhole ? !inWhole.has(placeOf(cur)) : isScopeOnlyRule(findingRuleIdOf(cur.finding)));
  const hasScope = ({ scope }) => !scope || !states.isGone(scope); // else the package has another name now
  const scopeFor = (cur) => (cur.item && hasScope(cur.item.entry) ? cur.item.entry.scope : isOnlyInScope(cur) ? states.scope : undefined);
  const rewrite = {
    needsWhole,
    grown: grown.map((cur) => cur.item.entry),
    placeOf: new Map([...current, ...waivedNow].filter((cur) => cur.item).map((cur) => [cur.item.entry, cur.fileKey])),
    waived: waivedKnown ? (waivedItems || []).filter((it) => !it.used && !isResolved(it)).map((it) => it.entry) : baselineDoc.waived,
    waivedFindings: waivedKnown ? waivedNow.filter((cur) => !cur.item || recordedWaived.has(cur.item)).map((cur) => cur.finding) : null,
    scopeOf: new Map(states.scope && !isV1 ? [...current, ...waivedNow].map((cur) => [cur.finding, scopeFor(cur)]) : []),
  };
  return Object.defineProperty(diff, "rewrite", { value: rewrite, enumerable: false });
}

export function renderBaselineDiffMarkdown(diff) {
  const lines = [
    "# DSAF Churn-Proof Finding Baseline Diff",
    "",
    `| Metric | Value |`,
    `|---|---:|`,
    `| Status | ${diff.passed ? "PASS" : "FAIL"} |`,
    `| Total Current Findings | ${diff.totalCurrent} |`,
    `| Baselined (Suppressed) | ${diff.baselinedCount} |`,
    `| Baselined by Tier | Floor ${diff.baselinedByTier?.floor ?? 0} · Reflex ${diff.baselinedByTier?.reflex ?? 0} · Finish ${diff.baselinedByTier?.finish ?? 0} |`,
    `| Moved (Renamed File, Still Baselined) | ${diff.movedCount ?? 0} |`,
    `| New Findings | ${diff.newCount} |`,
    `| Resolved Baseline Entries | ${diff.resolvedCount} |`,
    ...(diff.notJudgedCount > 0 ? [`| Entries This Run Did Not Judge (Kept) | ${diff.notJudgedCount} |`] : []),
    ...(diff.waivedCount > 0 ? [`| Entries Whose Finding Is Now Waived | ${diff.waivedCount} |`] : []),
    "",
  ];
  if (diff.notice) lines.push(`> **Note:** ${escMdProseInline(diff.notice)}`, "");
  if (diff.newFindings.length > 0) {
    lines.push("## New Findings", "", "| Tier | Rule | File | Message |", "|---|---|---|---|");
    for (const f of diff.newFindings) {
      lines.push(
        `| ${escMdProseCell(f.tier || "reflex")} | ${formatMdCodeSpan(f.ruleId || f.rule || "unknown", true)} | ${formatMdCodeSpan(findingFileOf(f) || "unknown", true)} | ${escMdProseCell(f.message || f.snippet || f.value || "")} |`
      );
    }
    lines.push("");
  }
  if (diff.resolvedBaselineEntries.length > 0) {
    lines.push("## Resolved Baseline Entries", "", "| Tier | Rule | File | Key |", "|---|---|---|---|");
    for (const e of diff.resolvedBaselineEntries) {
      lines.push(
        `| ${escMdProseCell(e.tier || "reflex")} | ${formatMdCodeSpan(e.ruleId || "unknown", true)} | ${formatMdCodeSpan(e.file || "unknown", true)} | ${formatMdCodeSpan(e.key ?? `${e.snippetHash}#${e.occurrence ?? 0}`, true)} |`
      );
    }
    lines.push("");
  }
  return lines.join("\n");
}

function assertBrokenSymlinkWithinRoot(realRoot, linkPath, relLabel) {
  const linkTarget = readlinkSync(linkPath);
  const parentReal = safeResolveReal(dirname(linkPath));
  const resolvedTarget = resolve(parentReal, linkTarget);
  if (!isWithinDir(realRoot, resolvedTarget)) {
    throw new Error(`Evidence path '${relLabel}' escapes project root via symlink.`);
  }
  // Also ensure no existing ancestor of resolvedTarget is a symlink escaping realRoot
  let cur = resolvedTarget;
  while (true) {
    if (existsSync(cur)) {
      if (!isWithinDir(realRoot, nativeRealpath(cur))) {
        throw new Error(`Evidence path '${relLabel}' escapes project root via symlink.`);
      }
      break;
    }
    const par = dirname(cur);
    if (par === cur) break;
    cur = par;
  }
}

/**
 * Compute cryptographic SHA-256 receipt (`sha256:<64-hex>`) for a repo-contained relative file path.
 * Rejects absolute paths, `..` traversal, and symlinks escaping `projectRoot`. Returns `null` if missing.
 */
export function computeFileReceipt(projectRoot, relPath) {
  if (typeof projectRoot !== "string" || !projectRoot.trim()) {
    throw new Error("Project root must be a non-empty directory path.");
  }
  const absRoot = resolve(projectRoot);
  if (!existsSync(absRoot) || !statSync(absRoot).isDirectory()) {
    throw new Error(`Project root directory not found: ${absRoot}`);
  }
  const realRoot = nativeRealpath(absRoot);

  if (typeof relPath !== "string" || !relPath.trim()) {
    throw new Error("Evidence path must be a non-empty relative path.");
  }
  if (relPath.includes("\0")) {
    throw new Error("Evidence path contains invalid null byte.");
  }
  const trimmed = relPath.trim();
  if (
    isAbsolute(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    /^[A-Za-z]:/.test(trimmed)
  ) {
    throw new Error(`Evidence path must be relative to project root: '${relPath}'`);
  }
  const slashRel = trimmed.replace(/\\/g, "/");
  const rawSegs = slashRel.split("/").filter(Boolean);
  if (rawSegs.some((seg) => seg === "..")) {
    throw new Error(`Evidence path must not contain '..' traversal: '${relPath}'`);
  }
  const parts = rawSegs.filter((seg) => seg !== ".");
  if (parts.length === 0) {
    throw new Error(`Evidence path must name a file within project root: '${relPath}'`);
  }

  const absTarget = resolve(realRoot, ...parts);
  if (!isWithinDir(realRoot, absTarget)) {
    throw new Error(`Evidence path escapes project root: '${relPath}'`);
  }

  let cur = realRoot;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]);
    let lst;
    try {
      lst = lstatSync(cur);
    } catch (err) {
      if (err && err.code === "ENOENT") return null;
      throw err;
    }
    if (lst.isSymbolicLink()) {
      let realLink;
      try {
        realLink = nativeRealpath(cur);
      } catch (err) {
        if (err && err.code === "ENOENT") {
          assertBrokenSymlinkWithinRoot(realRoot, cur, relPath);
          return null;
        }
        throw err;
      }
      if (!isWithinDir(realRoot, realLink)) {
        throw new Error(`Evidence path '${relPath}' escapes project root via symlink.`);
      }
    }
    if (i === parts.length - 1) {
      const st = statSync(cur);
      if (!st.isFile()) return null;
      const hash = createHash("sha256");
      const fd = openSync(cur, "r");
      try {
        const buf = Buffer.allocUnsafe(65536);
        while (true) {
          const bytesRead = readSync(fd, buf, 0, buf.length, null);
          if (bytesRead === 0) break;
          hash.update(buf.subarray(0, bytesRead));
        }
      } finally {
        closeSync(fd);
      }
      return `sha256:${hash.digest("hex")}`;
    }
  }
  return null;
}

const RECEIPT_FORMAT_RE = /^sha256:[0-9a-f]{64}$/i;

/**
 * Verify a `{ [relPath]: "sha256:<64-hex>" }` evidence map against files inside `projectRoot`.
 */
export function verifyReceiptMap(projectRoot, evidenceMap) {
  if (!isPlainObject(evidenceMap)) {
    throw new Error("Invalid evidenceMap: expected a plain object mapping relative file paths to SHA-256 receipts.");
  }
  let checked = 0;
  const changed = [];
  const missing = [];
  const malformed = [];

  for (const [relPath, expectedRaw] of Object.entries(evidenceMap)) {
    checked++;
    const hasValidFormat = typeof expectedRaw === "string" && RECEIPT_FORMAT_RE.test(expectedRaw.trim());
    let actual = null;
    try {
      actual = computeFileReceipt(projectRoot, relPath);
    } catch (err) {
      malformed.push({
        path: relPath,
        expected: expectedRaw,
        reason: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (!hasValidFormat) {
      malformed.push({
        path: relPath,
        expected: expectedRaw,
        reason: "Malformed receipt format (expected 'sha256:<64-hex>').",
      });
      continue;
    }
    const expected = expectedRaw.trim().toLowerCase();
    if (actual === null) {
      missing.push({ path: relPath, expected });
    } else if (actual !== expected) {
      changed.push({ path: relPath, expected, actual });
    }
  }

  return {
    checked,
    valid: changed.length === 0 && missing.length === 0 && malformed.length === 0,
    changed,
    missing,
    malformed,
  };
}

// The self-test suite lives in audit-diff-selftest.mjs and is loaded only for --self-test, so normal diff runs never parse it.
async function runSelfTest() {
  let selfTest;
  try {
    selfTest = await import("./audit-diff-selftest.mjs");
  } catch (err) {
    if (err?.code !== "ERR_MODULE_NOT_FOUND" || !String(err.message).includes("audit-diff-selftest.mjs")) throw err;
    console.error("ERROR: dsaf diff --self-test needs audit-diff-selftest.mjs, and the self-test suites are not part of the published package. Run them from a repository checkout of cyberskill-official/dsaf.");
    return 2;
  }
  return selfTest.runSelfTest({
    DIFF_MODULE_URL: import.meta.url,
    BASELINE_SCHEMA_V1,
    BASELINE_SCHEMA_V2,
    baselineMismatchOf,
    buildFindingKey,
    buildV2Records,
    computeFileReceipt,
    DIFF_VERSION,
    diffFindingsAgainstBaseline,
    diffScorecards,
    effectiveRuleSet,
    loadScores,
    normalizeSnippet,
    readJsonFileStrict,
    renderBaselineDiffMarkdown,
    renderDiffMarkdown,
    verifyReceiptMap,
    writeFindingBaseline,
  });
}

function assertReadableRegularFile(rawPath, flagName) {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed || trimmed.startsWith("--") || trimmed === "-h") {
    throw Object.assign(new Error(`Invalid ${flagName} path: ${escCtl(JSON.stringify(rawPath))}`), { exitCode: 2 });
  }
  const abs = resolve(trimmed);
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    throw Object.assign(new Error(`${flagName} file not found: ${escCtl(abs)}`), { exitCode: 2 });
  }
  return abs;
}

function readJsonFileStrict(absPath, flagName) {
  try {
    return JSON.parse(readDiffJsonBounded(absPath, flagName));
  } catch (err) {
    if (err instanceof Error && (err.message.includes("safety limit") || err.message.includes("not a regular file"))) throw err;
    throw new Error(`Invalid JSON in ${flagName} (${absPath}): ${err instanceof Error ? err.message : String(err)}`);
  }
}

function resolveOptionalRepoRoot(rawDir, fallbackTarget) {
  if (rawDir !== undefined && rawDir !== null) {
    const trimmed = typeof rawDir === "string" ? rawDir.trim() : "";
    if (!trimmed || trimmed.startsWith("--") || trimmed === "-h") {
      throw Object.assign(new Error(`Invalid --repo-root directory ${JSON.stringify(rawDir)}: expected a non-empty existing directory.`), { exitCode: 2 });
    }
    const abs = resolve(trimmed);
    if (!existsSync(abs) || !statSync(abs).isDirectory()) {
      throw Object.assign(new Error(`--repo-root directory not found: ${abs}`), { exitCode: 2 });
    }
    return abs;
  }
  const candidate = typeof fallbackTarget === "string" && fallbackTarget.trim() ? fallbackTarget.trim() : "";
  if (!candidate) return undefined;
  const abs = resolve(candidate);
  return existsSync(abs) && statSync(abs).isDirectory() ? abs : undefined;
}

/**
 * The directory that the paths of a report start from: `flag` (--repo-root, or the target of `write` and `prune`), or the
 * target of the report, or the current directory, whichever holds a file with a finding. A report that says it is of another
 * directory, or that names a source file that is not there, is refused: its paths would stand for other files.
 */
function rootOfReport(flag, report, baselineDoc) {
  // The report says where to read files, and the baseline gets their hashes: never outside of the project.
  const project = findGitRoot(process.cwd()) ?? process.cwd();
  const named = typeof report?.target === "string" ? resolve(project, report.target) : "";
  const target = named && existsSync(named) && isWithinDir(safeResolveReal(project), safeResolveReal(named)) ? named : null;
  // These name a file that was read; others can name one that is missing.
  const isOfSource = (f) => ["place", "token", "comment"].includes(identityOfRule(findingRuleIdOf(f))?.kind) && !isBrowserFinding(f);
  const files = extractFindingsList(report).filter(isOfSource).map(findingFileOf).filter((f) => f && !isAbsolute(f));
  const has = (dir, file) => existsSync(join(dir, file));
  const holds = (dir) => files.some((file) => has(dir, file));
  const root = resolveOptionalRepoRoot(flag) ?? [target, process.cwd()].find((dir) => dir && holds(dir)) ?? target ?? undefined;
  const refuse = (text) => {
    throw Object.assign(new Error(text), { exitCode: 2 });
  };
  // Without a Git repository every report says ".".
  if (root && target && safeResolveReal(target) !== safeResolveReal(root) && (report.target !== "." || holds(target))) {
    const isForTarget = (baselineDoc?.entries ?? []).some((e) => typeof e?.file === "string" && e.file !== "." && has(target, e.file) && !has(root, e.file));
    const scope = slashPath(relative(root, target));
    const how = isForTarget || scope.startsWith("..") ? `Pass --repo-root ${report.target}.` : `In that directory, write the report with 'dsaf audit . --scope ${scope}'.`;
    refuse(`The report in --findings is of ${report.target}, and its paths start there, not at ${slashPath(relative(process.cwd(), root)) || "the current directory"}. ${how}`);
  }
  const missing = named && files.find((file) => !has(root ?? process.cwd(), file));
  if (missing) refuse(`The report in --findings names ${escCtl(missing)}, which is not in ${slashPath(relative(process.cwd(), root ?? process.cwd())) || "the current directory"}. Pass --repo-root with the directory that the report is of. When the baseline is for a directory above that one, write the report there, with --scope.`);
  return root;
}

async function main() {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        baseline: { type: "string" },
        current: { type: "string" },
        phase: { type: "string", default: "before" },
        out: { type: "string" },
        "allow-regressions": { type: "boolean", default: false },
        "write-baseline": { type: "string" },
        "finding-baseline": { type: "string" },
        findings: { type: "string" },
        "repo-root": { type: "string" },
        target: { type: "string" },
        scope: { type: "string" },
        profile: { type: "string" },
        "rule-set": { type: "string" },
        "fail-on-new": { type: "boolean", default: false },
        "ratchet-tolerance": { type: "string" },
        "cross-os-ratchet": { type: "boolean", default: false },
        "allow-increase": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        "self-test": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(2);
  }
  try {
    if (values.help) {
      console.log(cliUsage(
        [
          "Usage:",
          "  node skill/scripts/audit-diff.mjs --baseline <old.json> --current <new.json> [--phase before|after_track_a|after_track_b] [--allow-regressions] [--ratchet-tolerance <n>] [--cross-os-ratchet] [--out <diff.md>] [--json]",
          "  node skill/scripts/audit-diff.mjs write [target-dir] [--out <baseline.json> (default: .dsaf/baseline.json)] [--scope <subdir>] [--profile <gate-profile>] [--rule-set <version>] [--findings <findings.json>] [--allow-increase] [--json]",
          "  node skill/scripts/audit-diff.mjs prune [target-dir] --finding-baseline <baseline.json> [--out <pruned.json>] [--scope <subdir>] [--profile <gate-profile>] [--rule-set <version>] [--findings <findings.json>] [--json]",
          "  node skill/scripts/audit-diff.mjs --write-baseline <baseline.json> --findings <findings.json> [--repo-root|--target <dir>] [--allow-increase] [--json]",
          "  node skill/scripts/audit-diff.mjs --finding-baseline <baseline.json> --findings <findings.json> [--repo-root|--target <dir>] [--profile <gate-profile>] [--rule-set <version>] [--cross-os-ratchet] [--fail-on-new] [--json] [--out <file>]",
          "  node skill/scripts/audit-diff.mjs [--self-test] [--help]",
          "",
          "Finding baselines (dsaf-finding-baseline/2): identity = rule + hash of the normalised source snippet + occurrence;",
          "file renames are reported as 'moved', not 'new'. Writing over an existing baseline refuses to add entries (exit 2)",
          "unless --allow-increase is passed; 'prune' drops entries whose finding is resolved. Legacy dsaf-baseline/1 files still read.",
          "",
          EXIT_CODES_HELP,
        ].join("\n")
      ));
      process.exit(0);
    }
    if (values["self-test"]) process.exit(await runSelfTest());

    if (values.profile !== undefined) assertGateProfile(values.profile);
    if (values["rule-set"] !== undefined) {
      const trimmedRs = String(values["rule-set"] ?? "").trim();
      if (!trimmedRs || !parseRuleSet(trimmedRs)) {
        throw new Error(`Invalid --rule-set '${values["rule-set"]}'. Expected a version such as 2026.12.`);
      }
    }

    if (positionals.length > 0) {
      const isPrune = positionals[0] === "prune";
      if (positionals[0] !== "write" && !isPrune) {
        console.error(`Error: unexpected positional argument '${escCtl(positionals[0])}'. Use 'write [target-dir]', 'prune [target-dir]' or named flags.`);
        process.exit(2);
      }
      if (positionals.length > 2) {
        console.error(`Error: unexpected extra positional argument '${escCtl(positionals[2])}'.`);
        process.exit(2);
      }
      if (values.baseline !== undefined || values.current !== undefined || (!isPrune && values["finding-baseline"] !== undefined) || values["fail-on-new"]) {
        console.error(`Error: '${positionals[0]}' subcommand cannot be combined with --baseline, --current${isPrune ? "" : ", --finding-baseline"}, or --fail-on-new.`);
        process.exit(2);
      }
      if (isPrune && (!String(values["finding-baseline"] || "").trim() || values["write-baseline"] !== undefined)) {
        console.error("Error: 'prune' requires --finding-baseline <baseline.json> (optionally --out <pruned.json>) and cannot be combined with --write-baseline.");
        process.exit(2);
      }
      if (values["ratchet-tolerance"] !== undefined) {
        console.error(`Error: --ratchet-tolerance is only supported for scorecard diffs (--baseline/--current), not '${positionals[0]}'.`);
        process.exit(2);
      }
      const pruneDoc = isPrune
        ? readJsonFileStrict(assertReadableRegularFile(values["finding-baseline"], "--finding-baseline"), "--finding-baseline")
        : null;
      if (values.out !== undefined && values["write-baseline"] !== undefined) {
        console.error("Error: pass either --out or --write-baseline with 'write', not both.");
        process.exit(2);
      }
      const rawTarget = positionals[1] !== undefined ? positionals[1] : ".";
      const trimmedTarget = String(rawTarget || "").trim();
      if (!trimmedTarget || trimmedTarget.startsWith("--") || trimmedTarget === "-h") {
        console.error(`Error: invalid target directory '${escCtl(rawTarget)}'.`);
        process.exit(2);
      }
      const absTarget = resolve(trimmedTarget);
      if (!existsSync(absTarget) || !statSync(absTarget).isDirectory()) {
        console.error(`Error: target directory not found: ${escCtl(absTarget)}`);
        process.exit(2);
      }
      const outFlag = values.out !== undefined ? "--out" : values["write-baseline"] !== undefined ? "--write-baseline" : "--out";
      const outRaw =
        values.out !== undefined
          ? values.out
          : values["write-baseline"] !== undefined
          ? values["write-baseline"]
          : isPrune
          ? values["finding-baseline"]
          : join(absTarget, ".dsaf/baseline.json");
      if (!String(outRaw || "").trim()) {
        console.error(`Error: ${outFlag} path must be non-empty.`);
        process.exit(2);
      }
      assertWritableOutputFile(outRaw, outFlag, { rootDir: absTarget });
      const repoRoot = resolveOptionalRepoRoot(values["repo-root"] ?? values.target, absTarget) || absTarget;

      let findingsInput;
      let whole;
      const compared = (report) => diffFindingsAgainstBaseline(report, pruneDoc ?? existingBaseline(resolve(outRaw)), { repoRoot, warnMismatch: false, whole, baselinePath: isPrune ? values["finding-baseline"] : outRaw });
      if (values.findings !== undefined) {
        const absFindings = assertReadableRegularFile(values.findings, "--findings");
        findingsInput = readJsonFileStrict(absFindings, "--findings");
        assertWholeReport(findingsInput, "--findings");
        rootOfReport(repoRoot, findingsInput, pruneDoc ?? existingBaseline(resolve(outRaw)));
        if (findingsInput?.scope) assertWholeReport(findingsInput, "--findings", compared(findingsInput));
      } else {
        const scan = (scopeArgs) => {
          const pipelineScript = join(dirname(fileURLToPath(import.meta.url)), "audit-pipeline.mjs");
          const pipeArgs = [pipelineScript, absTarget, "--json", "--max-findings-in-summary", "0", ...scopeArgs]; // a baseline needs every finding, not the capped summary
          // Same gate as the runs that will compare against this baseline (the pipeline validates both values).
          for (const k of ["profile", "rule-set"]) if (values[k] !== undefined) pipeArgs.push(`--${k}`, String(values[k]));
          const pipeRes = spawnSync(process.execPath, pipeArgs, { encoding: "utf8", maxBuffer: 1024 * 1024 * 1024 });
          if (pipeRes.error) {
            throw Object.assign(new Error(`audit-pipeline failed: ${pipeRes.error.message}`), { exitCode: 3 });
          }
          const [configNotices, pipeStderr] = splitConfigNotices(pipeRes.stderr);
          let report;
          try {
            report = JSON.parse((pipeRes.stdout || "").replace(/^\uFEFF/, ""));
          } catch (err) {
            if (pipeRes.status === 0 || pipeRes.status === 1) {
              throw Object.assign(new Error(`audit-pipeline returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`), { exitCode: 3 });
            }
          }
          // Exit 3 with a report is an incomplete run (handled below, from the report's files block, as for exit 1).
          if (![0, 1].includes(pipeRes.status) && !(pipeRes.status === 3 && isPlainObject(report?.files))) {
            const reason = pipeStderr || report?.error?.message || (pipeRes.signal ? `ended by ${pipeRes.signal}` : `exit ${pipeRes.status}`);
            throw Object.assign(new Error(`audit-pipeline failed: ${reason}`), { exitCode: pipeRes.status === 2 ? 2 : 3 });
          }
          return { report, configNotices };
        };
        const scopeArg = values.scope === undefined ? "" : String(values.scope).trim();
        if (values.scope !== undefined && (!scopeArg || scopeArg.startsWith("--") || scopeArg === "-h")) {
          console.error(`Error: invalid --scope '${escCtl(values.scope)}'.`);
          process.exit(2);
        }
        const { report, configNotices } = scan(scopeArg ? ["--scope", scopeArg] : []);
        for (const line of configNotices) console.error(line);
        const first = report.scope ? compared(report) : null;
        if (first && (needsWholeRun(first) || (!isPrune && first.newCount > 0))) whole = scan([]).report;
        findingsInput = whole ? withoutOverruled(report, whole, absTarget) : report;
      }
      if (values.scope !== undefined && isPlainObject(findingsInput)) findingsInput.scope ??= slashPath(relative(absTarget, resolve(absTarget, String(values.scope).trim())));
      const incomplete = entryStates(findingsInput, repoRoot).text;

      const resolvedProfile = values.profile !== undefined ? values.profile : findingsInput?.profile;
      const resolvedRuleSet = values["rule-set"] !== undefined ? values["rule-set"] : findingsInput?.ruleSet;
      if (isPrune) {
        // Drops only the entries whose finding is gone. What this run cannot judge is taken over as it is, and so are the
        // entries of findings that are waived now; moved findings get their new path. Always rewritten as v2.
        const pDiff = compared(findingsInput);
        const kept = keptOf(pDiff, resolve(outRaw));
        const prunedDoc = writeFindingBaseline(pDiff.baselinedFindings, outRaw, {
          repoRoot,
          rootDir: absTarget,
          outLabel: outFlag,
          run: findingsInput,
          whole,
          allowIncrease: true, // kept findings are a subset of the old baseline by construction
          keep: { entries: [...kept.entries, ...pDiff.rewrite.grown, ...(pDiff.waivedEntries ?? [])], waived: kept.waived, scopeOf: kept.scopeOf, waivedFindings: pDiff.rewrite.waivedFindings },
          profile: resolvedProfile,
          ruleSet: resolvedRuleSet,
        });
        const result = {
          schema: "dsaf-baseline-prune/1",
          prunedCount: pDiff.resolvedCount,
          keptCount: prunedDoc.entries.length,
          movedCount: pDiff.movedCount,
          notBaselinedCount: pDiff.newCount,
          ...(pDiff.notJudgedCount ? { notAnalysedCount: pDiff.notJudgedCount } : {}), // part of keptCount: entries this run could not judge
          prunedEntries: pDiff.resolvedBaselineEntries,
          baseline: prunedDoc,
        };
        if (values.json) {
          process.stdout.write(JSON.stringify(result, null, 2) + "\n");
        } else {
          console.log(
            `[audit-diff] Pruned ${result.prunedCount} resolved entr${result.prunedCount === 1 ? "y" : "ies"}; kept ${result.keptCount} (${result.movedCount} moved) in ${resolve(outRaw)} (schema: ${prunedDoc.schema}).` +
              (result.notBaselinedCount > 0 ? ` ${result.notBaselinedCount} current finding(s) are not in the baseline and were not added.` : "") +
              (pDiff.notJudgedCount ? ` Kept entries that this run did not judge: ${pDiff.notJudgedCount}.` : "")
          );
        }
        if (incomplete) {
          console.error(`[audit-diff] Incomplete: ${escCtl(incomplete)}. The entries of such files were kept. ${WAY_OUT} Then prune again.`);
          return exitAfterStdoutFlush(3);
        }
        return exitAfterStdoutFlush(0);
      }
      if (incomplete) throw incompleteBaselineError(incomplete, resolve(outRaw));
      const baselineDoc = writeFindingBaseline(findingsInput, outRaw, {
        repoRoot,
        rootDir: absTarget,
        outLabel: outFlag,
        allowIncrease: Boolean(values["allow-increase"]),
        profile: resolvedProfile,
        ruleSet: resolvedRuleSet,
        whole,
      });
      if (values.json) {
        process.stdout.write(JSON.stringify(baselineDoc, null, 2) + "\n");
      } else {
        console.log(`[audit-diff] Wrote ${baselineDoc.entries.length} baselined finding(s) to ${resolve(outRaw)} (schema: ${baselineDoc.schema}).`);
      }
      return exitAfterStdoutFlush(0);
    }

    const hasScorecardFlags = values.baseline !== undefined || values.current !== undefined;
    const hasWriteBaseline = values["write-baseline"] !== undefined;
    const hasFindingBaseline = values["finding-baseline"] !== undefined;

    if ((hasWriteBaseline ? 1 : 0) + (hasFindingBaseline ? 1 : 0) + (hasScorecardFlags ? 1 : 0) > 1) {
      console.error("Error: cannot mix --baseline/--current, --write-baseline, and --finding-baseline modes.");
      process.exit(2);
    }

    if (hasWriteBaseline) {
      if (values["ratchet-tolerance"] !== undefined) {
        console.error("Error: --ratchet-tolerance is only supported for scorecard diffs (--baseline/--current), not --write-baseline.");
        process.exit(2);
      }
      if (!values["write-baseline"] || !values["write-baseline"].trim()) {
        console.error("Error: non-empty --write-baseline path is required.");
        process.exit(2);
      }
      if (!values.findings || !values.findings.trim()) {
        console.error("Error: non-empty --findings <json> is required with --write-baseline.");
        process.exit(2);
      }
      if (values.out !== undefined) {
        console.error("Error: --out cannot be combined with --write-baseline (pass target path directly to --write-baseline).");
        process.exit(2);
      }
      const absFindings = assertReadableRegularFile(values.findings, "--findings");
      const parsedFindings = readJsonFileStrict(absFindings, "--findings");
      assertWholeReport(parsedFindings, "--findings");
      const repoRoot = rootOfReport(values["repo-root"] ?? values.target, parsedFindings, existingBaseline(resolve(values["write-baseline"])));
      const incomplete = entryStates(parsedFindings, repoRoot).text;
      if (incomplete) throw incompleteBaselineError(incomplete, resolve(values["write-baseline"]));
      const outGitRoot = findGitRoot(dirname(resolve(values["write-baseline"])));
      const outGuardRoots = [repoRoot || findGitRoot(dirname(absFindings)) || dirname(absFindings), ...(outGitRoot ? [outGitRoot] : [])];
      const baselineDoc = writeFindingBaseline(parsedFindings, values["write-baseline"], {
        repoRoot,
        rootDirs: outGuardRoots,
        outLabel: "--write-baseline",
        allowIncrease: Boolean(values["allow-increase"]),
        profile: values.profile !== undefined ? values.profile : parsedFindings?.profile,
        ruleSet: values["rule-set"] !== undefined ? values["rule-set"] : parsedFindings?.ruleSet,
      });
      if (values.json) {
        process.stdout.write(JSON.stringify(baselineDoc, null, 2) + "\n");
      } else {
        console.log(
          `[audit-diff] Wrote ${baselineDoc.entries.length} baselined finding(s) to ${resolve(values["write-baseline"])} (schema: ${baselineDoc.schema}).`
        );
      }
      return exitAfterStdoutFlush(0);
    }

    if (hasFindingBaseline) {
      if (values["ratchet-tolerance"] !== undefined) {
        console.error("Error: --ratchet-tolerance is only supported for scorecard diffs (--baseline/--current), not --finding-baseline.");
        process.exit(2);
      }
      if (!values["finding-baseline"] || !values["finding-baseline"].trim()) {
        console.error("Error: non-empty --finding-baseline path is required.");
        process.exit(2);
      }
      if (!values.findings || !values.findings.trim()) {
        console.error("Error: non-empty --findings <json> is required with --finding-baseline.");
        process.exit(2);
      }
      const absBaseline = assertReadableRegularFile(values["finding-baseline"], "--finding-baseline");
      const absFindings = assertReadableRegularFile(values.findings, "--findings");
      const parsedBaseline = readJsonFileStrict(absBaseline, "--finding-baseline");
      const parsedFindings = readJsonFileStrict(absFindings, "--findings");
      assertWholeReport(parsedFindings, "--findings");
      const repoRoot = rootOfReport(values["repo-root"] ?? values.target, parsedFindings, parsedBaseline);
      const incomplete = entryStates(parsedFindings, repoRoot).text;
      if (incomplete) throw Object.assign(new Error(`${incomplete}. New findings there would be missed, so the report was not compared. ${WAY_OUT}`), { exitCode: 3 });
      const outGitRoot = values.out !== undefined ? findGitRoot(dirname(resolve(values.out))) : null;
      const outGuardRoots = [repoRoot || findGitRoot(dirname(absFindings)) || dirname(absFindings), ...(outGitRoot ? [outGitRoot] : [])];
      if (values.out !== undefined) {
        assertWritableOutputFile(values.out, "--out", { rootDirs: outGuardRoots });
      }
      const bDiff = diffFindingsAgainstBaseline(parsedFindings, parsedBaseline, {
        repoRoot,
        baselinePath: absBaseline,
        crossOsRatchet: Boolean(values["cross-os-ratchet"]),
        profile: values.profile !== undefined ? values.profile : parsedFindings?.profile,
        ruleSet: values["rule-set"] !== undefined ? values["rule-set"] : parsedFindings?.ruleSet,
      });
      assertWholeReport(parsedFindings, "--findings", bDiff);
      const rendered = values.json ? JSON.stringify(bDiff, null, 2) + "\n" : renderBaselineDiffMarkdown(bDiff);
      if (values.out) {
        writeValidatedOutputFile(values.out, rendered, { label: "--out", rootDirs: outGuardRoots });
      }
      process.stdout.write(rendered);
      if (values["fail-on-new"] && !bDiff.passed) {
        console.error(
          `[audit-diff] Blocked: ${bDiff.newFindings.length} new finding(s) not covered by baseline (${bDiff.baselinedCount} baselined, ${bDiff.resolvedCount} resolved${baselineRestText(bDiff, ", ")}).`
        );
        return exitAfterStdoutFlush(1);
      }
      if (!values.json) {
        console.log(`[audit-diff] PASS (${bDiff.newCount} new, ${bDiff.baselinedCount} baselined, ${bDiff.resolvedCount} resolved${baselineRestText(bDiff, ", ")}).`);
      }
      return exitAfterStdoutFlush(0);
    }

    if (values.findings !== undefined || values["fail-on-new"]) {
      console.error("Error: --findings and --fail-on-new require --finding-baseline (or --write-baseline with --findings).");
      process.exit(2);
    }

    const cleanPhase = String(values.phase || "").trim().toLowerCase();
    if (!["before", "after_track_a", "after_track_b"].includes(cleanPhase)) {
      console.error(`Error: invalid --phase '${escCtl(values.phase)}'. Expected before|after_track_a|after_track_b.`);
      process.exit(2);
    }
    if (!values.baseline && !values.current && process.env.DSAF_CLI_COMMAND === "baseline") {
      const msg = "Baseline command requires a subcommand ('write' or 'prune') or '--write-baseline' / '--finding-baseline'. Usage: dsaf baseline write [dir] [--out <file>] | dsaf baseline prune [dir] --finding-baseline <file>.";
      if (values.json) {
        console.log(JSON.stringify({ schema: "dsaf-error/1", error: { code: "usage_or_input_error", message: msg, exitCode: 2 } }, null, 2));
      }
      console.error(`Error: ${msg}`);
      process.exit(2);
    }
    if (!values.baseline || !values.baseline.trim() || !values.current || !values.current.trim()) {
      console.error("Error: non-empty --baseline and --current are required.");
      process.exit(2);
    }
    const absBaseline = assertReadableRegularFile(values.baseline, "--baseline");
    const absCurrent = assertReadableRegularFile(values.current, "--current");
    const outGitRoot = values.out !== undefined ? findGitRoot(dirname(resolve(values.out))) : null;
    const scGuardRoots = [findGitRoot(dirname(absCurrent)) || findGitRoot(dirname(absBaseline)) || dirname(absCurrent), ...(outGitRoot ? [outGitRoot] : [])];
    if (values.out !== undefined) {
      try {
        assertWritableOutputFile(values.out, "--out", { rootDirs: scGuardRoots });
      } catch (err) {
        console.error(`Error: ${safeErr(err)}`);
        process.exit(2);
      }
    }

    let ratchetToleranceVal = undefined;
    if (values["ratchet-tolerance"] !== undefined) {
      const rawTol = String(values["ratchet-tolerance"]).trim();
      ratchetToleranceVal = rawTol === "" ? Number.NaN : Number(rawTol);
      if (!Number.isFinite(ratchetToleranceVal) || ratchetToleranceVal < 0) {
        console.error(`Error: invalid --ratchet-tolerance '${escCtl(values["ratchet-tolerance"])}'. Expected non-negative number.`);
        process.exit(2);
      }
    }
    const diff = diffScorecards(loadScores(absBaseline), loadScores(absCurrent), cleanPhase, {
      ratchetTolerance: ratchetToleranceVal,
      crossOsRatchet: Boolean(values["cross-os-ratchet"]),
    });
    const output = values.json ? JSON.stringify(diff, null, 2) + "\n" : renderDiffMarkdown(diff);
    if (values.out) {
      writeValidatedOutputFile(values.out, output, { label: "--out", rootDirs: scGuardRoots });
    }
    process.stdout.write(output);

    if (diff.regressions.length > 0 && !values["allow-regressions"]) {
      console.error(`[audit-diff] Blocked: ${diff.regressions.length} unresolved regression(s). Record override rows and pass --allow-regressions, or fix target.`);
      return exitAfterStdoutFlush(1);
    }
    if (!values.json) {
      console.log(`[audit-diff] PASS (${diff.improvements.length} improvement(s), ${diff.regressions.length} allowed regression(s)).`);
    }
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(err?.exitCode ?? errorExitCode(err));
  }
}

// main() is async only so --self-test can load its suite on demand; a top-level await would make this module
// asynchronous, and `require()` of an ES module fails for asynchronous modules.
if (isDirectCliEntry(import.meta.url)) main().catch((err) => process.nextTick(() => { throw err; }));
