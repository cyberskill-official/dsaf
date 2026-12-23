#!/usr/bin/env node
/**
 * DSAF — No-Silent-Regression Gate, Churn-Proof Baselines & Receipt Verifier (`audit-diff`).
 * Compares two `dsaf-scores/2` JSON files across system, usability, or visual audits,
 * manages rename/format-proof `dsaf-finding-baseline/2` finding baselines (legacy `dsaf-baseline/1` still read), and verifies SHA-256 evidence receipts.
 * Exits 1 on any unapproved per-criterion score regression or new baselined finding violation.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve, sep, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { escCtl, safeErr } from "./term-safe.mjs";
import { assertGateProfile, assertWritableOutputFile, errorExitCode, escMdProseCell, escMdProseInline, exitAfterStdoutFlush, EXIT_CODES_HELP, findGitRoot, formatMdCodeSpan, hasLegacyLineOneKey, isDirectCliEntry, isUnjudgedSkip, parseRuleSet, splitConfigNotices, writeValidatedOutputFile } from "./ci-report.mjs";
import { cliUsage } from "./command-manifest.mjs";
import { DSAF_VERSION } from "./version.mjs";
import { LEGACY_RULES } from "./legacy-rules.mjs";
import { decodeSourceBytes, deterministicNowIso, slashPath } from "./lib/fs-safe.mjs";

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

function normalizeValuePart(raw) {
  if (raw === undefined || raw === null) return "";
  let s = String(raw).trim();
  if (!s) return "";
  s = s.replace(/\r\n?/g, "\n").replace(/\s+/g, " ");
  s = s.replace(/\s*([:;{}(),=[\]])\s*/g, "$1");
  s = s.replace(/\s*\/>/g, "/>");
  s = s.replace(/[,;]+(?=[}\])]|$)/g, "");
  return s.trim();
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
// Identity = ruleId + sha256(normalised source snippet) + occurrence index of that (rule, snippet) pair in the file.
// Optional `preciseHash` = hash of the single declaration/tag under the finding's column, written only where a line
// holds 2+ units; it is tried first so editing one declaration on a line does not re-key its neighbours.
// NOT part of the identity: message text, engine, line number, absolute path. `file` is stored as a hint only:
// matching tries the same path first, then any other path with the same (rule, snippet) -> reported as `moved`.
export const BASELINE_SCHEMA_V1 = "dsaf-baseline/1";
export const BASELINE_SCHEMA_V2 = "dsaf-finding-baseline/2";

export function isFindingBaselineDoc(doc) {
  return isPlainObject(doc) && (doc.schema === BASELINE_SCHEMA_V1 || doc.schema === BASELINE_SCHEMA_V2) && Array.isArray(doc.entries);
}

/**
 * Snippet normalisation for identity v2. Every rule is a cosmetic edit that must not churn a baseline:
 * drop comments; trim + collapse whitespace (none around `:;{}(),=[]`, none before `>`/`/>`); `'` -> `"`;
 * lower-case hex colours; numbers `0.3` = `.3`, `1.50` = `1.5`, `0px|em|rem|pt` = `0`; strip trailing `;`/`,`.
 */
export function normalizeSnippet(raw) {
  let s = normalizeValuePart(String(raw ?? "").replace(/\/\*[\s\S]*?\*\//g, " ").replace(/'/g, '"'));
  s = s.replace(/\s+>/g, ">");
  s = s.replace(/#[0-9a-fA-F]{3,8}\b/g, (m) => m.toLowerCase());
  s = s.replace(/(?<![\w.#])(\d*)\.(\d+)/g, (_, i, f) => {
    const int = i.replace(/^0+/, "");
    const frac = f.replace(/0+$/, "");
    return frac ? `${int}.${frac}` : int || "0";
  });
  s = s.replace(/(?<![\w.#])0(?:px|r?em|pt)\b/g, "0");
  return s;
}

const CSS_LIKE_FILE_RE = /\.(?:css|scss|sass|less|pcss|postcss|styl)$/i;

/**
 * Reflow-proof "units" a finding line can belong to, so a statement split over several lines hashes the same as
 * its one-line form: CSS-like files -> declarations (selectors excluded); everything else -> opening tags
 * (`<div ...>`, JSX braces and strings respected). A line that touches no unit is hashed as the line itself.
 * ponytail: character scanner, not a parser (no `//` comments, no SCSS `#{}`); ceiling = exotic syntax falls back
 * to line-level hashing, which is still stable under renames and line shifts. Swap in a real parser if that bites.
 */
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

/** The units that overlap [a, b), in source order: `units` is sorted by start, and `reach` is the furthest end up to a unit. */
function unitsIn(units, a, b) {
  let lo = 0;
  let hi = units.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (units[mid].start < b) lo = mid + 1;
    else hi = mid;
  }
  const hit = [];
  for (let i = lo - 1; i >= 0 && units[i].reach > a; i--) if (units[i].end > a) hit.push(units[i]);
  return hit.reverse();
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

/**
 * Column-precise snippet: the one unit under a 1-based UTF-16 `column`. Empty (= "use the line snippet only") when the
 * line touches fewer than 2 units (the unit IS the line snippet) or the column is the line's first non-blank character
 * (the hook's "offset unknown" fallback, which says nothing about which unit the finding belongs to).
 */
function preciseSnippetAt(src, line, column) {
  const info = lineInfoAt(src, line);
  if (!info || info.unitCount < 2) return "";
  const off = info.ls + column - 1;
  if (off <= info.a || off >= info.b) return "";
  const unit = unitsIn(src.units, off, off + 1).pop(); // innermost when tags nest in JSX braces
  return unit ? normalizeSnippet(src.text.slice(unit.start, unit.end)) : "";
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

/**
 * Build v2 identity records (`{ ruleId, tier, file, snippetHash, occurrence, preciseHash?, browser? }` + the source
 * `finding`). `waived`: the list holds waived findings. `browser`: the options of the browser audit they come from.
 */
function buildV2Records(list, repoRoot, { waived = false, browser = [] } = {}) {
  const rootReal = repoRoot ? safeResolveReal(repoRoot) : null;
  const sources = new Map();
  const loadSource = (rel) => {
    if (sources.has(rel)) return sources.get(rel);
    if (!rootReal) {
      sources.set(rel, null);
      return null;
    }
    let src = null;
    const abs = isAbsolute(rel) ? rel : resolve(repoRoot, rel);
    try {
      const absReal = safeResolveReal(abs);
      if (absReal && isWithinDir(rootReal, absReal) && !lstatSync(abs).isSymbolicLink() && statSync(absReal).isFile() && statSync(absReal).size <= 5 * 1024 * 1024) {
        const decoded = decodeSourceBytes(readFileSync(absReal));
        if (typeof decoded === "string") {
          const text = decoded.replace(/\r\n?/g, "\n");
          const lineStarts = [0];
          for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) lineStarts.push(i + 1);
          const units = scanSnippetUnits(text, CSS_LIKE_FILE_RE.test(rel));
          let reach = 0;
          for (const u of units) u.reach = reach = Math.max(reach, u.end);
          src = { text, lineStarts, units, lineInfo: new Map() };
        }
      }
    } catch {
      src = null;
    }
    sources.set(rel, src);
    return src;
  };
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
    let file;
    let snippet;
    let precise = "";
    let legacyLineOne = null;
    // The browser audit names the element, not a source line: its findings on a local page all say line 1.
    const isPageFile = !isRuntime && isBrowserFinding(finding);
    if (isRuntime) {
      // Runtime findings have no source line: the selector stands in for the snippet, the route/component for the file.
      file = extractComponentOrRoute(fileIsUrl && !hasStr(finding.url) ? { ...finding, url: rawFile } : finding, rel, repoRoot);
      legacyLineOne = normalizeSnippet(finding.selector ?? finding.storyId ?? "");
      snippet = finding.selector ? legacyLineOne : normalizeSnippet(`${finding.storyId ?? ""} ${browserElementOf(finding)}`);
    } else {
      file = isAbsolute(rel) || /^[A-Za-z]:\//.test(rel) ? posix.basename(rel) : rel; // never store absolute paths
      const src = Number.isInteger(finding.line) && finding.line > 0 ? loadSource(rel) : null;
      const info = src && lineInfoAt(src, finding.line);
      // A `// dsaf-ignore` on a line without a declaration or tag is part of its text, but not of what it waives.
      const waivedLine = waived && info?.unitCount === 0 ? normalizeSnippet(src.text.slice(info.a, info.b).replace(/(?:\/\/|<!--|#)\s*dsaf-ignore\b.*$/, "")) : "";
      // Source unreadable (findings JSON without the repo): fall back to the finding's own prop/value/snippet fields, never the message.
      snippet = waivedLine || info?.snippet || normalizeSnippet(extractNormalizedFindingValue(finding, false));
      if (src && Number.isInteger(finding.column) && finding.column >= 1) precise = preciseSnippetAt(src, finding.line, finding.column);
      // Token rules reported line 1 of a JSON token file until they got real lines: an entry written then hashes line 1.
      if (src && hasLegacyLineOneKey(finding)) legacyLineOne = lineInfoAt(src, 1)?.snippet || null;
      if (isPageFile) {
        legacyLineOne = snippet; // what an entry of an earlier release holds
        snippet = normalizeSnippet(browserElementOf(finding));
        precise = "";
      }
    }
    const snippetHash = hash16(snippet);
    const seenKey = `${file}\0${ruleId}\0${snippetHash}`;
    const occurrence = seen.get(seenKey) ?? 0;
    seen.set(seenKey, occurrence + 1);
    // `occurrence` counts within the line hash only; precise matching is by bucket count, so it needs no index of its own.
    const preciseHash = precise ? hash16(precise) : undefined;
    const legacyHash = legacyLineOne !== null && legacyLineOne !== snippet ? hash16(legacyLineOne) : undefined;
    return { ruleId, tier, file, snippetHash, occurrence, ...(preciseHash ? { preciseHash } : {}), ...(legacyHash ? { legacyHash } : {}), ...(isRuntime || isPageFile ? { browser } : {}), finding };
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
  const list = extractFindingsList(findings);
  const run = opts.run ?? findings;
  const againstOld = (doc) => diffFindingsAgainstBaseline(list, doc, { repoRoot: opts.repoRoot, warnMismatch: false, run });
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
  const plain = ({ ruleId, tier, file, snippetHash, occurrence, preciseHash, browser }) => ({ ruleId, tier, file, snippetHash, occurrence, ...(preciseHash ? { preciseHash } : {}), ...(browser ? { browser } : {}) });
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
      ? sorted([...buildV2Records(keep.waivedFindings || [], opts.repoRoot, { waived: true, browser }), ...(keep.waived || [])])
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
function assertWholeReport(report, label) {
  if (!isPlainObject(report)) return;
  const refuse = (what, how) => {
    throw Object.assign(new Error(`The report in ${label} ${what}, so it cannot be compared with a baseline. ${how}`), { exitCode: 2 });
  };
  const cut = report.truncated;
  const waived = cut?.lists?.waivedFindings;
  for (const [n, what] of [[cut, "findings"], [waived, "waived findings"]]) {
    if (Number(n?.total) > Number(n?.included)) refuse(`is cut: it lists ${n.included} of ${n.total} ${what}`, "Write it with --max-findings-in-summary 0.");
  }
  if (report.findingBaselineDiff?.scopeNew) refuse("lists only the findings that are not in a baseline (--scope-new)", "Write it without --scope-new.");
}

/** The waived findings of a report, or null when it does not list them. */
function waivedOf(report) {
  if (!isPlainObject(report)) return null;
  for (const list of [report.waivedFindings, report.waived]) if (Array.isArray(list)) return list;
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

/**
 * What a run can say about a baseline entry that no finding at its own place claims. An entry stands for one finding:
 *   "free"      the finding is gone: its file was judged and has no such finding, or the file no longer exists.
 *   "unjudged"  the run cannot tell: the file is outside --scope, left out by "ignores" or a default exclusion, or was not
 *               analysed; the page was not opened; the report covers only part of the findings; or the run did not look
 *               for the rule (off in the config, a custom rule it does not have, a check nobody asked for). A profile or
 *               a rule set only moves a finding to another tier, so the finding is still there and keeps its entry.
 * Only a free entry may answer for a finding at another place, is reported as resolved, and is pruned. A bare list of
 * findings (no report around it) counts as complete. `text` names the files that make the run incomplete (null when there
 * are none: the policy "failOnUnanalysed": false accepts files skipped for size or content, never a failed file).
 */
function entryStates(report, root) {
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
  // The report gives paths relative to the scanned directory; entries are relative to the target.
  const paths = new Set([...failed, ...skipped, ...excluded, ...generated].flatMap(({ path }) => (scope ? [`${scope}/${path}`, path] : [path])));
  const [isHook, isAudit] = [doc.schema === "dsaf-hook/1", doc.schema === "dsaf-audit/1"];
  // The report does not list every file it left out (at most 200 of each kind), says nothing about its waived findings, or
  // speaks for the changed files only: then it judged a file only when it has a finding in it.
  const partial =
    [[cov.failedCount, failed], [cov.skippedCount, skipped], [cov.excludedCount, excluded], [cov.generatedCount, generated]].some(([n, list]) => (Number(n) || 0) > list.length) ||
    (isHook && Boolean(doc.changed)) ||
    (isAudit && !waivedOf(doc));
  const seen = new Set(partial ? extractFindingsList(doc).map((f) => normalizeRelPosixPath(findingFileOf(f), root)) : []);
  const found = new Set([...(isReport ? extractFindingsList(doc) : []), ...(waivedOf(doc) || [])].map((f) => String(f?.ruleId ?? "").toLowerCase()));
  const rulesOff = new Set((doc.config?.rulesOff || []).map((id) => String(id).toLowerCase()));
  // Whether the run looked for a rule of the file, token and repository scans. A report of one scan does not speak for the
  // others, and a file scan of one tier does not list a finding that a profile moved to another.
  const lookedFor = ({ ruleId, file }) => {
    if (doc.schema === undefined) return true;
    if (!isAudit && !(isHook && (doc.tier ?? "all") === "all")) return false;
    if (isHook && LEGACY_RULES.some((r) => r.id === ruleId && !r.evaluatedBy?.includes("file-scan") && ruleId !== "dsaf/unused-ignore")) return false;
    if (doc.config && !Array.isArray(doc.optionalChecks)) return false; // a report of an earlier release: not said which rules were off
    if (!/^(?:dsaf|axe)\//.test(ruleId) && !(doc.config?.customRules || []).some((id) => String(id).toLowerCase() === ruleId)) return false;
    const check = ON_REQUEST.find(([rule]) => rule?.test(ruleId)) ?? ON_REQUEST.find(([, path]) => path?.test(file));
    return !check || Boolean(check[2](doc, file, found));
  };
  const runtime = runtimeOf(doc);
  const pageOf = (file) => buildV2Records([{ ruleId: "page", engine: "dsaf", file }], root)[0].file;
  const pages = (Array.isArray(runtime?.pages) ? runtime.pages : Array.isArray(runtime?.files) ? runtime.files.map((f) => f?.file) : []).filter((p) => typeof p === "string");
  const opened = new Set((pages.length > 0 ? [...pages, "runtime"] : []).map(pageOf));
  const options = browserOptionsOf(doc);
  // What the browser audit could not decide on a page: "needsReview" names the rule ("axe/*" when axe-core did not run).
  const undecided = new Set((Array.isArray(runtime?.needsReview) ? runtime.needsReview : []).filter((n) => typeof n?.file === "string").map((n) => `${pageOf(n.file)}\0${String(n.ruleId).toLowerCase()}`));
  // An entry holds the browser and the opt-in checks of the run that found it: a run without them does not judge it.
  const browserJudged = ({ ruleId, file, browser }) =>
    opened.has(file) && Array.isArray(browser) && browser.every((o) => options?.includes(o)) && !undecided.has(`${file}\0${ruleId}`) && !(ruleId.startsWith("axe/") && undecided.has(`${file}\0axe/*`));
  const isGone = (file) => {
    if (!root) return false;
    try {
      lstatSync(resolve(root, file));
      return false;
    } catch (err) {
      return err?.code === "ENOENT" || err?.code === "ENOTDIR";
    }
  };
  const fileStates = new Map();
  const stateOfFile = (file) => {
    for (let p = file; p !== "."; p = posix.dirname(p)) {
      if (paths.has(p)) return "unjudged"; // the file, or a directory above it that could not be read
      if (p === "/") break;
    }
    if (paths.has(".")) return "unjudged";
    if (isGone(file)) return "free";
    return (scope && !file.startsWith(`${scope}/`)) || (partial && !seen.has(file)) ? "unjudged" : "free";
  };
  return {
    text:
      count > 0
        ? `${filesText(count)} could not be analysed: ${named.map((x) => `${x.path} (${x.reason})`).join(", ")}${count > named.length ? ` and ${count - named.length} more` : ""}`
        : pagesFailed.length > 0
        ? `${pagesFailed.length} page(s) could not be opened: ${pagesFailed.slice(0, 10).map((x) => x.path).join(", ")}`
        : null,
    stateOf: (entry) => {
      const { file, ruleId, browser } = entry;
      if (!isReport) return "free";
      const isBrowser = browser || file.startsWith("/") || BROWSER_RULE_RE.test(ruleId);
      if (rulesOff.has(ruleId) || !(isBrowser ? browserJudged(entry) : lookedFor(entry))) {
        const isFile = isBrowser ? !file.startsWith("/") && /\.\w+$/.test(file) : ruleId !== "dsaf/regression-detected"; // that one names a report
        return isFile && isGone(file) ? "free" : "unjudged";
      }
      if (isBrowser) return "free";
      if (!fileStates.has(file)) fileStates.set(file, stateOfFile(file));
      return fileStates.get(file);
    },
  };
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
  return { entries, waived: diff.rewrite.waived };
}

// The legacy `dsaf-baseline/1` key embeds the message text. The colour-distance label in messages changed from
// `ΔE=<n>` to `ΔE_OK=<n>`; both sides of a legacy match read the new label as the old one, so an unchanged finding still
// matches its entry. Identity v2 does not use the message and is not affected.
const legacyMessageKey = (key) => String(key).replace(/ΔE_OK=/g, "ΔE=");

/**
 * Diff active findings against a finding baseline. `dsaf-finding-baseline/2` uses identity v2 (rename/format/message
 * proof, reports `moved`); legacy `dsaf-baseline/1` is still matched by its message-based key and flagged in `notice`.
 * `baselinedCount` includes moved findings; `baselinedByTier` uses the CURRENT tier of each suppressed finding.
 *
 * Every entry stands for one finding. While that finding is at its place (active, waived, or pre-existing for
 * --changed-lines), the entry answers for it and for no other. Only an entry that is free (entryStates) may answer for a
 * finding at another path, which is then "moved". So one accepted finding never answers for two.
 * `opts.run`: the report the findings come from (default: `findings`): what it left out, and its waived findings.
 * `opts.basePathOf(file)`: the path a file had at the merge base, when the diff renames it. `opts.isNewPath(file)`: the
 * merge base had no file of that name, so an entry with it stands for a finding that has since moved.
 */
export function diffFindingsAgainstBaseline(findings, baselineDoc, opts = {}) {
  if (!isFindingBaselineDoc(baselineDoc)) {
    throw new Error(`Invalid finding baseline: expected ${BASELINE_SCHEMA_V2} (or legacy ${BASELINE_SCHEMA_V1}) object with an 'entries' array.`);
  }
  const isV1 = baselineDoc.schema === BASELINE_SCHEMA_V1;
  const currentList = extractFindingsList(findings);
  const run = opts.run ?? findings;
  const states = entryStates(run, opts.repoRoot);
  const basePaths = new Map();
  const pathsOf = (file) => {
    if (!basePaths.has(file)) basePaths.set(file, [...new Set([file, opts.basePathOf?.(file) || file])]);
    return basePaths.get(file);
  };
  const toCurrent = (list, options) =>
    isV1
      ? list.map((finding) => {
          const [key, baseKey = ""] = pathsOf(findingFileOf(finding)).map((file, i) => legacyMessageKey(buildFindingKey(i ? { ...finding, file } : finding, opts.repoRoot)));
          return { finding, key, lkey: baseKey, fileKey: "" };
        })
      : buildV2Records(list, opts.repoRoot, options).map((r) => ({
          finding: r.finding,
          key: `${r.ruleId}\0${r.snippetHash}`,
          pkey: r.preciseHash ? `${r.ruleId}\0${r.preciseHash}` : "",
          // Same path only: the hash of line 1, in an entry written while the finding's rule still reported line 1
          // (hasLegacyLineOneKey) or a browser finding was identified by it. Rewriting the baseline re-keys it.
          lkey: r.legacyHash ? `${r.ruleId}\0${r.legacyHash}` : "",
          fileKey: r.file,
          browser: r.browser,
        }));
  const current = toCurrent(currentList);
  const waivedNow = toCurrent(waivedOf(run) || [], { waived: true });

  const toItem = (entry, idx) => {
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
          // Optional column-precise hash (absent in baselines written before 0.19 -> those match exactly as before).
          pkey: typeof entry.preciseHash === "string" && entry.preciseHash ? `${String(entry.ruleId).trim().toLowerCase()}\0${entry.preciseHash}` : "",
          fileKey: typeof entry.file === "string" ? entry.file : "",
          used: false,
        };
  };
  const items = baselineDoc.entries.map(toItem);
  const waivedItems = !isV1 && Array.isArray(baselineDoc.waived) ? baselineDoc.waived.map(toItem) : null;
  const isFree = (item) => {
    const { key, file, ruleId, browser } = item.entry;
    const [keyFile, , keyRule] = isV1 ? key.split("::") : [];
    const rule = isV1 ? /(?:^|::)((?:axe|dsaf)\/[^:]+)/.exec(key)?.[1] ?? keyRule ?? "" : ruleId.trim().toLowerCase();
    return states.stateOf({ file: String(file ?? keyFile ?? ""), ruleId: rule, browser }) === "free";
  };
  // A count match: each finding of `list` without an entry takes an unused one of `from` with its identity, first by the
  // hash of its declaration or tag (absent in old baselines), then by that of its line. `atOwnPlace`: of its path only.
  const claim = (list, from, atOwnPlace) => {
    for (const [field, itemField] of [["pkey", "pkey"], ["key", "key"], ...(atOwnPlace ? [["lkey", "key"]] : [])]) {
      const open = list.filter((cur) => !cur.item && cur[field]);
      if (open.length === 0) continue;
      const buckets = new Map();
      const place = (file, key) => (atOwnPlace ? `${file}\0${key}` : key);
      for (const item of from) {
        if (item.used || !item[itemField]) continue;
        const k = place(item.fileKey, item[itemField]);
        if (buckets.has(k)) buckets.get(k).push(item);
        else buckets.set(k, [item]);
      }
      for (const bucket of buckets.values()) bucket.reverse(); // pop() takes them in the order of the baseline
      for (const cur of open) {
        for (const file of atOwnPlace && !isV1 ? pathsOf(cur.fileKey) : [""]) cur.item ??= buckets.get(place(file, cur[field]))?.pop();
        if (!cur.item) continue;
        cur.item.used = true;
        cur.byOldKey = field === "lkey" && !isV1;
        cur.moved = cur.item.fileKey !== cur.fileKey;
      }
    }
  };
  const old = current.filter((cur) => cur.finding.scope === "pre-existing");
  // What was waived when the baseline was written has no entry. The other waived findings are ones an entry stands for; an
  // old baseline does not say which, so there the active findings of the file come first.
  if (waivedItems) {
    claim(waivedNow, waivedItems, true);
    claim(waivedNow, waivedItems.filter((it) => !it.used && isFree(it)), false);
  }
  const waivedSince = waivedNow.filter((cur) => !cur.item);
  claim(old, items, true);
  if (waivedItems) claim(waivedSince, items, true);
  if (opts.isNewPath && !isV1) claim(old, items.filter((it) => !it.used && opts.isNewPath(it.fileKey)), false);
  claim(current, items, true);
  if (!waivedItems) claim(waivedSince, items, true);
  if (!isV1) {
    const free = items.filter((it) => !it.used && isFree(it));
    claim(old, free, false);
    claim(current, free, false);
  }

  const movedCurrent = current.filter((cur) => cur.item && cur.moved);
  const baselinedFindings = [...current.filter((cur) => cur.item && !cur.moved), ...movedCurrent].map((cur) => cur.finding);
  const movedFindings = movedCurrent.map((cur) => ({
    ruleId: cur.item.entry.ruleId,
    tier: String(cur.finding.tier || cur.item.entry.tier || "reflex").toLowerCase(),
    from: cur.item.fileKey,
    to: cur.fileKey,
    ...(cur.finding.line ? { line: cur.finding.line } : {}),
  }));
  const newFindings = current.filter((cur) => !cur.item).map((cur) => cur.finding);
  const [resolvedBaselineEntries, notJudgedEntries] = [true, false].map((gone) => items.filter((it) => !it.used && isFree(it) === gone).map((it) => it.entry));
  const waivedEntries = waivedSince.filter((cur) => cur.item).map((cur) => cur.item.entry);
  const oldBrowserKeys = current.filter((cur) => cur.byOldKey && cur.browser).length;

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
  const recordedWaived = new Set(waivedItems);
  const rewrite = {
    waived: waivedKnown ? (waivedItems || []).filter((it) => !it.used && !isFree(it)).map((it) => it.entry) : baselineDoc.waived,
    waivedFindings: waivedKnown ? waivedNow.filter((cur) => !cur.item || recordedWaived.has(cur.item)).map((cur) => cur.finding) : null,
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
      if (values.findings !== undefined) {
        const absFindings = assertReadableRegularFile(values.findings, "--findings");
        findingsInput = readJsonFileStrict(absFindings, "--findings");
        assertWholeReport(findingsInput, "--findings");
      } else {
        const pipelineScript = join(dirname(fileURLToPath(import.meta.url)), "audit-pipeline.mjs");
        const pipeArgs = [pipelineScript, absTarget, "--json", "--max-findings-in-summary", "0"]; // a baseline needs every finding, not the capped summary
        if (values.scope !== undefined) {
          const sTrim = String(values.scope || "").trim();
          if (!sTrim || sTrim.startsWith("--") || sTrim === "-h") {
            console.error(`Error: invalid --scope '${escCtl(values.scope)}'.`);
            process.exit(2);
          }
          pipeArgs.push("--scope", sTrim);
        }
        // Same gate as the runs that will compare against this baseline (the pipeline validates both values).
        for (const k of ["profile", "rule-set"]) if (values[k] !== undefined) pipeArgs.push(`--${k}`, String(values[k]));
        const pipeRes = spawnSync(process.execPath, pipeArgs, { encoding: "utf8", maxBuffer: 1024 * 1024 * 1024 });
        if (pipeRes.error) {
          throw Object.assign(new Error(`audit-pipeline failed: ${pipeRes.error.message}`), { exitCode: 3 });
        }
        const [configNotices, pipeStderr] = splitConfigNotices(pipeRes.stderr);
        for (const line of configNotices) console.error(line);
        try {
          findingsInput = JSON.parse((pipeRes.stdout || "").replace(/^\uFEFF/, ""));
        } catch (err) {
          if (pipeRes.status === 0 || pipeRes.status === 1) {
            throw Object.assign(new Error(`audit-pipeline returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`), { exitCode: 3 });
          }
        }
        // Exit 3 with a report is an incomplete run (handled below, from the report's files block, as for exit 1).
        if (![0, 1].includes(pipeRes.status) && !(pipeRes.status === 3 && isPlainObject(findingsInput?.files))) {
          const reason = pipeStderr || findingsInput?.error?.message || (pipeRes.signal ? `ended by ${pipeRes.signal}` : `exit ${pipeRes.status}`);
          throw Object.assign(new Error(`audit-pipeline failed: ${reason}`), { exitCode: pipeRes.status === 2 ? 2 : 3 });
        }
      }
      if (values.scope !== undefined && isPlainObject(findingsInput)) findingsInput.scope ??= slashPath(relative(absTarget, resolve(absTarget, String(values.scope).trim())));
      const incomplete = entryStates(findingsInput, repoRoot).text;

      const resolvedProfile = values.profile !== undefined ? values.profile : findingsInput?.profile;
      const resolvedRuleSet = values["rule-set"] !== undefined ? values["rule-set"] : findingsInput?.ruleSet;
      if (isPrune) {
        // Drops only the entries whose finding is gone. What this run cannot judge is taken over as it is, and so are the
        // entries of findings that are waived now; moved findings get their new path. Always rewritten as v2.
        const pDiff = diffFindingsAgainstBaseline(findingsInput, pruneDoc, { repoRoot, warnMismatch: false });
        const kept = keptOf(pDiff, resolve(outRaw));
        const prunedDoc = writeFindingBaseline(pDiff.baselinedFindings, outRaw, {
          repoRoot,
          rootDir: absTarget,
          outLabel: outFlag,
          run: findingsInput,
          allowIncrease: true, // kept findings are a subset of the old baseline by construction
          keep: { entries: [...kept.entries, ...(pDiff.waivedEntries ?? [])], waived: kept.waived, waivedFindings: pDiff.rewrite.waivedFindings },
          profile: resolvedProfile,
          ruleSet: resolvedRuleSet,
        });
        const result = {
          schema: "dsaf-baseline-prune/1",
          prunedCount: pDiff.resolvedCount,
          keptCount: prunedDoc.entries.length,
          movedCount: pDiff.movedCount,
          notBaselinedCount: pDiff.newCount,
          ...(kept.entries.length > 0 ? { notAnalysedCount: kept.entries.length } : {}), // part of keptCount: entries this run could not judge
          prunedEntries: pDiff.resolvedBaselineEntries,
          baseline: prunedDoc,
        };
        if (values.json) {
          process.stdout.write(JSON.stringify(result, null, 2) + "\n");
        } else {
          console.log(
            `[audit-diff] Pruned ${result.prunedCount} resolved entr${result.prunedCount === 1 ? "y" : "ies"}; kept ${result.keptCount} (${result.movedCount} moved) in ${resolve(outRaw)} (schema: ${prunedDoc.schema}).` +
              (result.notBaselinedCount > 0 ? ` ${result.notBaselinedCount} current finding(s) are not in the baseline and were not added.` : "") +
              (kept.entries.length > 0 ? ` Kept entries of files that this run did not analyse: ${kept.entries.length}.` : "")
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
      const repoRoot = resolveOptionalRepoRoot(values["repo-root"] ?? values.target);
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
      const repoRoot = resolveOptionalRepoRoot(values["repo-root"] ?? values.target);
      const incomplete = entryStates(parsedFindings, repoRoot).text;
      if (incomplete) throw Object.assign(new Error(`${incomplete}. New findings there would be missed, so the report was not compared. ${WAY_OUT}`), { exitCode: 3 });
      const outGitRoot = values.out !== undefined ? findGitRoot(dirname(resolve(values.out))) : null;
      const outGuardRoots = [repoRoot || findGitRoot(dirname(absFindings)) || dirname(absFindings), ...(outGitRoot ? [outGitRoot] : [])];
      if (values.out !== undefined) {
        assertWritableOutputFile(values.out, "--out", { rootDirs: outGuardRoots });
      }
      const bDiff = diffFindingsAgainstBaseline(parsedFindings, parsedBaseline, {
        repoRoot,
        crossOsRatchet: Boolean(values["cross-os-ratchet"]),
        profile: values.profile !== undefined ? values.profile : parsedFindings?.profile,
        ruleSet: values["rule-set"] !== undefined ? values["rule-set"] : parsedFindings?.ruleSet,
      });
      const rendered = values.json ? JSON.stringify(bDiff, null, 2) + "\n" : renderBaselineDiffMarkdown(bDiff);
      if (values.out) {
        writeValidatedOutputFile(values.out, rendered, { label: "--out", rootDirs: outGuardRoots });
      }
      process.stdout.write(rendered);
      if (values["fail-on-new"] && !bDiff.passed) {
        console.error(
          `[audit-diff] Blocked: ${bDiff.newFindings.length} new finding(s) not covered by baseline (${bDiff.baselinedCount} baselined, ${bDiff.resolvedCount} resolved).`
        );
        return exitAfterStdoutFlush(1);
      }
      if (!values.json) {
        console.log(`[audit-diff] PASS (${bDiff.newCount} new, ${bDiff.baselinedCount} baselined, ${bDiff.resolvedCount} resolved).`);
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
