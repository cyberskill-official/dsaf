#!/usr/bin/env node
/**
 * DSAF — No-Silent-Regression Gate, Churn-Proof Baselines & Receipt Verifier (`audit-diff`).
 * Compares two `dsaf-scores/2` JSON files across system, usability, or visual audits,
 * manages rename/format-proof `dsaf-finding-baseline/2` finding baselines (legacy `dsaf-baseline/1` still read), and verifies SHA-256 evidence receipts.
 * Exits 1 on any unapproved per-criterion score regression or new baselined finding violation.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, posix, relative, resolve, sep, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { escCtl, safeErr } from "./term-safe.mjs";
import { assertGateProfile, assertWritableOutputFile, errorExitCode, escMdProseCell, escMdProseInline, exitAfterStdoutFlush, EXIT_CODES_HELP, findGitRoot, formatMdCodeSpan, isDirectCliEntry, parseRuleSet, writeValidatedOutputFile } from "./ci-report.mjs";
import { compute } from "./compute-scorecard.mjs";
import { cliUsage } from "./command-manifest.mjs";
import { DSAF_VERSION } from "./version.mjs";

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
  return readFileSync(absPath, "utf8");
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
  if (baseProf && curProf && baseProf !== curProf) {
    throw new Error(`Cannot compare differing weight profiles: ${baseProf} vs ${curProf}`);
  }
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
  if (baseWeights && curWeights) {
    const bKeys = Object.keys(baseWeights).sort();
    const cKeys = Object.keys(curWeights).sort();
    const sameWeights =
      bKeys.length === cKeys.length &&
      bKeys.every((k, idx) => k === cKeys[idx] && Math.abs(baseWeights[k] - curWeights[k]) <= 1e-6);
    if (!sameWeights) {
      throw new Error("Cannot compare scorecards with differing pillar weights.");
    }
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

  const scoreTolerance = opts?.crossOsRatchet
    ? 0.5
    : Number.isFinite(opts?.ratchetTolerance) && opts.ratchetTolerance > 0
    ? Number(opts.ratchetTolerance)
    : 0;
  const rawScoreDrop =
    baseTotal != null && curTotal != null ? normZero(Number(Math.max(0, baseTotal - curTotal).toFixed(2))) : 0;
  const hasAnyBlockerOrCap =
    newBlockers.length > 0 || (!baseProseOnly && curCapped);
  const toleratedRegressions = [];
  let effectiveRegressions = regressions;
  if (scoreTolerance > 0 && !hasAnyBlockerOrCap && rawScoreDrop <= scoreTolerance && regressions.length > 0) {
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
      enabled: scoreTolerance > 0,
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
    const date = new Date().toISOString().slice(0, 10);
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

function normalizeRelPosixPath(rawFile, repoRoot) {
  const raw = typeof rawFile === "string" ? rawFile.trim() : "";
  if (!raw) return "unknown";
  const slashRaw = raw.replace(/\\/g, "/");
  if (repoRoot && typeof repoRoot === "string" && repoRoot.trim()) {
    const absRoot = resolve(repoRoot);
    const realRoot = safeResolveReal(absRoot);
    if (isAbsolute(raw) || /^[A-Za-z]:\//.test(slashRaw)) {
      const absFile = resolve(raw);
      const realFile = resolveWithExistingAncestor(absFile);
      if (isWithinDir(realRoot, realFile)) {
        const rel = relative(realRoot, realFile).replace(/\\/g, "/");
        return rel ? posix.normalize(rel).replace(/^(?:\.\/)+/, "") || "." : ".";
      }
      if (isWithinDir(absRoot, absFile)) {
        const rel = relative(absRoot, absFile).replace(/\\/g, "/");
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
  const rawRuleId = finding.ruleId ?? finding.rule ?? finding.id ?? "unknown";
  const normRuleId = String(rawRuleId).trim().toLowerCase() || "unknown";
  const relPosixPath = normalizeRelPosixPath(finding.file ?? finding.path, repoRoot);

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

function sourceSnippetAt(src, line) {
  const ls = src.lineStarts[line - 1];
  if (ls === undefined) return "";
  const lineText = src.text.slice(ls, (src.lineStarts[line] ?? src.text.length + 1) - 1);
  if (!lineText.trim()) return "";
  const a = ls + lineText.length - lineText.trimStart().length;
  const b = ls + lineText.trimEnd().length;
  const hit = src.units
    .filter((u) => u.start < b && u.end > a)
    .map((u) => normalizeSnippet(src.text.slice(u.start, u.end)))
    .filter(Boolean);
  return hit.length > 0 ? hit.join(";") : normalizeSnippet(lineText);
}

/**
 * Column-precise snippet: the one unit under a 1-based UTF-16 `column`. Empty (= "use the line snippet only") when the
 * line touches fewer than 2 units (the unit IS the line snippet) or the column is the line's first non-blank character
 * (the hook's "offset unknown" fallback, which says nothing about which unit the finding belongs to).
 */
function preciseSnippetAt(src, line, column) {
  const ls = src.lineStarts[line - 1];
  if (ls === undefined) return "";
  const lineText = src.text.slice(ls, (src.lineStarts[line] ?? src.text.length + 1) - 1);
  const a = ls + lineText.length - lineText.trimStart().length;
  const b = ls + lineText.trimEnd().length;
  const off = ls + column - 1;
  if (off <= a || off >= b) return "";
  const hit = src.units.filter((u) => u.start < b && u.end > a);
  if (hit.length < 2) return "";
  const unit = hit.filter((u) => u.start <= off && off < u.end).pop(); // innermost when tags nest in JSX braces
  return unit ? normalizeSnippet(src.text.slice(unit.start, unit.end)) : "";
}

function cmpCodePoint(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Build v2 identity records (`{ ruleId, tier, file, snippetHash, occurrence, preciseHash? }` + the source `finding`). */
function buildV2Records(list, repoRoot) {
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
        const text = readFileSync(absReal, "utf8").replace(/\r\n?/g, "\n");
        const lineStarts = [0];
        for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) lineStarts.push(i + 1);
        src = { text, lineStarts, units: scanSnippetUnits(text, CSS_LIKE_FILE_RE.test(rel)) };
      }
    } catch {
      src = null;
    }
    sources.set(rel, src);
    return src;
  };
  const seen = new Map();
  return list.map((finding) => {
    if (!isPlainObject(finding)) throw new Error("Invalid finding: expected a plain object.");
    const ruleId = String(finding.ruleId ?? finding.rule ?? finding.id ?? "unknown").trim().toLowerCase() || "unknown";
    const tier = typeof finding.tier === "string" && finding.tier.trim() ? finding.tier.trim().toLowerCase() : "reflex";
    const rawFile = String(finding.file ?? finding.path ?? "").trim();
    const fileIsUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(rawFile);
    const rel = fileIsUrl ? "unknown" : normalizeRelPosixPath(rawFile, repoRoot);
    const hasStr = (v) => typeof v === "string" && v.trim().length > 0;
    const isRuntime =
      fileIsUrl || rel === "runtime" || hasStr(finding.storyId) || hasStr(finding.route) || hasStr(finding.url) || (rel === "unknown" && hasStr(finding.selector));
    let file;
    let snippet;
    let precise = "";
    if (isRuntime) {
      // Runtime findings have no source line: the selector stands in for the snippet, the route/component for the file.
      file = extractComponentOrRoute(fileIsUrl && !hasStr(finding.url) ? { ...finding, url: rawFile } : finding, rel, repoRoot);
      snippet = normalizeSnippet(finding.selector ?? finding.storyId ?? "");
    } else {
      file = isAbsolute(rel) || /^[A-Za-z]:\//.test(rel) ? posix.basename(rel) : rel; // never store absolute paths
      const src = Number.isInteger(finding.line) && finding.line > 0 ? loadSource(rel) : null;
      // Source unreadable (findings JSON without the repo): fall back to the finding's own prop/value/snippet fields, never the message.
      snippet = (src && sourceSnippetAt(src, finding.line)) || normalizeSnippet(extractNormalizedFindingValue(finding, false));
      if (src && Number.isInteger(finding.column) && finding.column >= 1) precise = preciseSnippetAt(src, finding.line, finding.column);
    }
    const snippetHash = createHash("sha256").update(snippet).digest("hex").slice(0, 16);
    const seenKey = `${file}\0${ruleId}\0${snippetHash}`;
    const occurrence = seen.get(seenKey) ?? 0;
    seen.set(seenKey, occurrence + 1);
    // `occurrence` counts within the line hash only; precise matching is by bucket count, so it needs no index of its own.
    const preciseHash = precise ? createHash("sha256").update(precise).digest("hex").slice(0, 16) : undefined;
    return { ruleId, tier, file, snippetHash, occurrence, ...(preciseHash ? { preciseHash } : {}), finding };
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
  const rawRuleId = finding.ruleId ?? finding.rule ?? finding.id ?? "unknown";
  const ruleId = String(rawRuleId).trim().toLowerCase() || "unknown";
  const tier = typeof finding.tier === "string" && finding.tier.trim() ? finding.tier.trim().toLowerCase() : "reflex";
  const relPosixPath = normalizeRelPosixPath(finding.file ?? finding.path, repoRoot);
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
 */
export function writeFindingBaseline(findings, outPath, opts = {}) {
  const guardRoot = opts.rootDir || opts.repoRoot || null;
  const absOut = assertWritableOutputFile(
    outPath,
    opts.outLabel || "--write-baseline",
    guardRoot ? { rootDir: guardRoot } : {}
  );
  const list = extractFindingsList(findings);
  if (!opts.allowIncrease && existsSync(absOut)) {
    const prevStat = statSync(absOut);
    if (!prevStat.isFile()) {
      throw new Error(`--write-baseline path is not a regular file: ${absOut}`);
    }
    if (prevStat.size > MAX_DIFF_JSON_BYTES) {
      throw new Error(`Existing baseline ${absOut} exceeds ${(MAX_DIFF_JSON_BYTES / 1_000_000).toFixed(0)} MB safety limit (${prevStat.size} bytes).`);
    }
    let prev = null;
    try {
      prev = JSON.parse(readFileSync(absOut, "utf8"));
    } catch {
      prev = null;
    }
    if (isFindingBaselineDoc(prev)) {
      const grow = diffFindingsAgainstBaseline(list, prev, { repoRoot: opts.repoRoot, warnMismatch: false });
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
  const entries = buildV2Records(list, opts.repoRoot)
    .map(({ ruleId, tier, file, snippetHash, occurrence, preciseHash }) => ({ ruleId, tier, file, snippetHash, occurrence, ...(preciseHash ? { preciseHash } : {}) }))
    .sort(
      (a, b) =>
        cmpCodePoint(a.file, b.file) ||
        cmpCodePoint(a.ruleId, b.ruleId) ||
        cmpCodePoint(a.snippetHash, b.snippetHash) ||
        a.occurrence - b.occurrence
    );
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
    generated: new Date(process.env.SOURCE_DATE_EPOCH ? Number(process.env.SOURCE_DATE_EPOCH) * 1000 : Date.now()).toISOString(),
    totalEntries: entries.length,
    summary: countByTier(entries),
    entries,
  };
  writeValidatedOutputFile(absOut, JSON.stringify(doc, null, 2) + "\n", {
    label: opts.outLabel || "--write-baseline",
    rootDir: opts.rootDir || opts.repoRoot,
  });
  return doc;
}

/**
 * Diff active findings against a finding baseline. `dsaf-finding-baseline/2` uses identity v2 (rename/format/message
 * proof, reports `moved`); legacy `dsaf-baseline/1` is still matched by its message-based key and flagged in `notice`.
 * `baselinedCount` includes moved findings; `baselinedByTier` uses the CURRENT tier of each suppressed finding.
 */
export function diffFindingsAgainstBaseline(findings, baselineDoc, opts = {}) {
  if (!isFindingBaselineDoc(baselineDoc)) {
    throw new Error(`Invalid finding baseline: expected ${BASELINE_SCHEMA_V2} (or legacy ${BASELINE_SCHEMA_V1}) object with an 'entries' array.`);
  }
  const isV1 = baselineDoc.schema === BASELINE_SCHEMA_V1;
  const currentList = extractFindingsList(findings);
  const current = isV1
    ? currentList.map((finding) => ({ finding, key: buildFindingKey(finding, opts.repoRoot), fileKey: "" }))
    : buildV2Records(currentList, opts.repoRoot).map((r) => ({
        finding: r.finding,
        key: `${r.ruleId}\0${r.snippetHash}`,
        pkey: r.preciseHash ? `${r.ruleId}\0${r.preciseHash}` : "",
        fileKey: r.file,
      }));

  // Pass 1 buckets: same path + same identity. Pass 2 buckets (v2 only): same identity under any path -> moved.
  const items = baselineDoc.entries.map((entry, idx) => {
    const ok = isPlainObject(entry) && (isV1 ? typeof entry.key === "string" && entry.key.trim() : typeof entry.ruleId === "string" && typeof entry.snippetHash === "string");
    if (!ok) {
      throw new Error(
        `Invalid baseline entry at index ${idx}: expected object with ${isV1 ? "non-empty string 'key'" : "string 'ruleId' and 'snippetHash'"}.`
      );
    }
    return isV1
      ? { entry, key: entry.key, fileKey: "", used: false }
      : {
          entry,
          key: `${String(entry.ruleId).trim().toLowerCase()}\0${entry.snippetHash}`,
          // Optional column-precise hash (absent in baselines written before 0.19 -> those match exactly as before).
          pkey: typeof entry.preciseHash === "string" && entry.preciseHash ? `${String(entry.ruleId).trim().toLowerCase()}\0${entry.preciseHash}` : "",
          fileKey: String(entry.file ?? ""),
          used: false,
        };
  });
  const bucketOf = (map, k) => map.get(k) ?? map.set(k, []).get(k);
  const byPath = new Map();
  const byIdentity = new Map();
  const byPathPrecise = new Map();
  const byIdentityPrecise = new Map();
  for (const item of items) {
    bucketOf(byPath, `${item.fileKey}\0${item.key}`).push(item);
    bucketOf(byIdentity, item.key).push(item);
    if (item.pkey) {
      bucketOf(byPathPrecise, `${item.fileKey}\0${item.pkey}`).push(item);
      bucketOf(byIdentityPrecise, item.pkey).push(item);
    }
  }
  const take = (bucket) => {
    const item = bucket?.find((it) => !it.used);
    if (item) item.used = true;
    return item;
  };
  // Four passes over the still-unmatched findings, each a count match inside one hash kind (an entry is consumed once,
  // whichever kind matched it): same path + precise, same path + line, then any path (-> moved) + precise, + line.
  // A finding or entry without a precise hash skips the precise passes, so old baselines run the two line passes only.
  const matchPass = (map, field, moved) => {
    for (const cur of current) {
      if (cur.item || !cur[field]) continue;
      cur.item = take(map.get(moved ? cur[field] : `${cur.fileKey}\0${cur[field]}`));
      cur.moved = Boolean(cur.item) && moved;
    }
  };
  matchPass(byPathPrecise, "pkey", false);
  matchPass(byPath, "key", false);
  if (!isV1) {
    matchPass(byIdentityPrecise, "pkey", true);
    matchPass(byIdentity, "key", true);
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
  const resolvedBaselineEntries = items.filter((it) => !it.used).map((it) => it.entry);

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

  return {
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
    ratchet: {
      enabled: newAllowed > 0,
      newAllowed,
      toleratedCount: toleratedAdvisoryCount,
      fixedCount: resolvedBaselineEntries.length,
    },
  };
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
        `| ${escMdProseCell(f.tier || "reflex")} | ${formatMdCodeSpan(f.ruleId || f.rule || "unknown", true)} | ${formatMdCodeSpan(f.file || "unknown", true)} | ${escMdProseCell(f.message || f.snippet || f.value || "")} |`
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

function runSelfTest() {
  const makeDoc = (scores, ver = DIFF_VERSION, blockers = []) => ({
    schema: "dsaf-scores/2",
    engine_version: ver,
    type: "system",
    phases: { before: { total: 80, grade: "L4", hard_floor_blockers: blockers } },
    criteria: { before: scores },
  });
  const base = makeDoc({ DS01: { score: 2, volatility: "FIXED" }, DS02: { score: 1, volatility: "DYNAMIC" } });
  const improved = makeDoc({ DS01: { score: 2, volatility: "FIXED" }, DS02: { score: 2, volatility: "DYNAMIC" } });
  const regressed = makeDoc({ DS01: { score: 1, volatility: "FIXED" }, DS02: { score: 2, volatility: "DYNAMIC" } });

  const dOk = diffScorecards(base, improved);
  assert.equal(dOk.engine_version, DIFF_VERSION);
  assert.equal(dOk.improvements.length, 1);
  assert.equal(dOk.regressions.length, 0);

  const dBad = diffScorecards(base, regressed);
  assert.equal(dBad.regressions.length, 1);
  const badMd = renderDiffMarkdown(dBad);
  assert.match(badMd, /UNRESOLVED/);
  assert.match(badMd, /\| -1 \|/, "Must render signed negative delta");

  // Round 1 regressions: invalid --phase throws, numeric->N/A fails, new blocker fails, majorMismatch banner
  assert.throws(() => diffScorecards(base, improved, "after_track_a"));
  const naReg = diffScorecards(base, makeDoc({ DS01: { score: "N/A", volatility: "FIXED" }, DS02: { score: 1, volatility: "DYNAMIC" } }));
  assert.equal(naReg.regressions.length, 1);
  const blkReg = diffScorecards(base, makeDoc({ DS01: { score: 2, volatility: "FIXED" }, DS02: { score: 1, volatility: "DYNAMIC" } }, "0.8.0", ["F-NEW"]));
  assert.equal(blkReg.regressions.length, 1);
  assert.equal(blkReg.majorMismatch, true);
  assert.match(renderDiffMarkdown(blkReg), /Engine Version Mismatch/);

  // Round 7 regressions: prototype phase name ('toString') & malformed non-numeric score rejection
  assert.throws(() => diffScorecards(base, improved, "toString"), /does not exist/);
  assert.throws(
    () => diffScorecards(base, makeDoc({ DS01: { score: "bad", volatility: "FIXED" }, DS02: { score: 2, volatility: "DYNAMIC" } })),
    /Invalid current score/
  );
  assert.throws(
    () => diffScorecards(makeDoc({ DS01: { score: null, volatility: "FIXED" }, DS02: { score: 2, volatility: "DYNAMIC" } }), improved),
    /Invalid baseline score/
  );

  // Round 8 regressions: null/malformed omitted baseline entry & prototype key 'toString'
  assert.throws(
    () => diffScorecards(makeDoc({ DS01: null, DS02: { score: 2, volatility: "DYNAMIC" } }), improved),
    /Invalid baseline entry/
  );
  assert.throws(
    () => diffScorecards(makeDoc({ DS01: { score: 2, volatility: "FIXED" }, EXTRA: { score: "bad", volatility: "FIXED" } }), improved),
    /Invalid baseline score/
  );
  const protoOmit = diffScorecards(
    makeDoc({ DS01: { score: 2, volatility: "FIXED" }, DS02: { score: 2, volatility: "DYNAMIC" }, toString: { score: 2, volatility: "FIXED" } }),
    improved
  );
  assert.ok(protoOmit.regressions.some((r) => r.id === "toString"), "Omitted 'toString' criterion must still record regression");

  // Round 10 regressions (R10-A3-07): reject array/primitive criteria.before, null baseline, and array/null loadScores
  assert.throws(() => diffScorecards(makeDoc([]), regressed), /Invalid baseline scorecard/);
  assert.throws(() => diffScorecards(makeDoc(123), regressed), /Invalid baseline scorecard/);
  assert.throws(() => diffScorecards(null, improved), /Invalid baseline scorecard/);
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-diff-test-"));
  try {
    const nullJsonPath = join(scratch, "null.json");
    writeFileSync(nullJsonPath, "null", "utf8");
    assert.throws(() => loadScores(nullJsonPath), /not a valid dsaf-scores\/2 scorecard/);
    assert.throws(() => diffScorecards(improved, { ...improved, schema: "wrong" }, "before"), /dsaf-scores\/2/);
    assert.throws(() => diffScorecards({ ...improved, schema: "wrong" }, improved, "before"), /dsaf-scores\/2/);
    const fixedLock = diffScorecards(
      {
        schema: "dsaf-scores/2",
        type: "system",
        engine_version: DIFF_VERSION,
        phases: { before: { total: 80, grade: "L4" } },
        criteria: { before: { DS01: { score: 2, volatility: "FIXED" } } },
      },
      {
        schema: "dsaf-scores/2",
        type: "system",
        engine_version: DIFF_VERSION,
        phases: { before: { total: 70, grade: "L3" } },
        criteria: { before: { DS01: { score: 1, volatility: "DYNAMIC" } } },
      },
      "before"
    );
    assert.equal(fixedLock.regressions[0].volatility, "FIXED", "Baseline FIXED volatility must not be downgraded to DYNAMIC");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  const diffSelfPath = fileURLToPath(import.meta.url);
  assert.equal(spawnSync(process.execPath, [diffSelfPath, "--alow-regressions"], { encoding: "utf8" }).status, 2);
  assert.equal(spawnSync(process.execPath, [diffSelfPath, "--baseline", "a.json", "--current", "b.json", "--phase", "bogus"], { encoding: "utf8" }).status, 2);
  assert.equal(spawnSync(process.execPath, [diffSelfPath, "--baseline", "   ", "--current", "b.json"], { encoding: "utf8" }).status, 2);
  assert.equal(spawnSync(process.execPath, [diffSelfPath, "--baseline", "a.json", "--current", "b.json", "--out", "   "], { encoding: "utf8" }).status, 2);

  // Round 24 regressions (A4-H1 missing/dir inputs & symlink --out, A4-M9 uppercase --phase)
  const cliTmp = mkdtempSync(join(tmpdir(), "dsaf-diff-cli-"));
  try {
    const validScore = join(cliTmp, "score.json");
    writeFileSync(
      validScore,
      JSON.stringify({
        schema: "dsaf-scores/2",
        type: "system",
        engine_version: DIFF_VERSION,
        phases: { before: { total: 80, grade: "L3" } },
        criteria: { before: { DS01: { score: 2, volatility: "FIXED" } } },
      })
    );
    const outSym = join(cliTmp, "out-sym.md");
    symlinkSync(join(cliTmp, "missing-out.md"), outSym);
    assert.equal(spawnSync(process.execPath, [diffSelfPath, "--baseline", join(cliTmp, "missing.json"), "--current", validScore], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [diffSelfPath, "--baseline", validScore, "--current", cliTmp], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [diffSelfPath, "--baseline", validScore, "--current", validScore, "--out", outSym], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [diffSelfPath, "--baseline", validScore, "--current", validScore, "--out", cliTmp], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [diffSelfPath, "--baseline", validScore, "--current", validScore, "--phase", " BEFORE "], { encoding: "utf8" }).status, 0);
  } finally {
    rmSync(cliTmp, { recursive: true, force: true });
  }

  // Round 28 (A4-L4): hard_floor_blockers sanitization & Markdown pipe/newline escaping
  const r28Diff = diffScorecards(
    makeDoc({ DS01: { score: 2, volatility: "FIXED" } }, DIFF_VERSION, []),
    makeDoc({ DS01: { score: 2, volatility: "FIXED" } }, DIFF_VERSION, ["", null, "F-1", "F-1", "F-2 | pipe\nbreak"]),
    "before"
  );
  assert.deepEqual(r28Diff.newBlockers, ["F-1", "F-2 | pipe\nbreak"], "R28 A4-L4: empty/null/duplicate blockers must be filtered and deduplicated");
  assert.equal(r28Diff.regressions.length, 2);
  const r28Md = renderDiffMarkdown(r28Diff);
  assert.ok(r28Md.includes("\\| pipe break"), "R28 A4-L4: pipe and newline in blocker note must be escaped");
  assert.ok(!r28Md.includes("\nbreak"), "R28 A4-L4: raw newline inside table row must not split row");

  // Round 32 (A4-L1): non-finite baselineTotal/currentTotal rejected by diffScorecards + total escaped in renderDiffMarkdown
  const r32BadTotalBase = {
    schema: "dsaf-scores/2",
    type: "system",
    engine_version: DIFF_VERSION,
    phases: { before: { total: "80 | evil\n| broken", grade: "L3" } },
    criteria: { before: { DS01: { score: 2, volatility: "FIXED" } } },
  };
  const r32GoodCur = makeDoc({ DS01: { score: 2, volatility: "FIXED" } }, DIFF_VERSION, []);
  assert.throws(() => diffScorecards(r32BadTotalBase, r32GoodCur, "before"), /Invalid baseline phase total/i);
  assert.throws(() => diffScorecards(r32GoodCur, { ...r32GoodCur, phases: { before: { total: Infinity, grade: "L3" } } }, "before"), /Invalid current phase total/i);
  const r32EscMd = renderDiffMarkdown({
    ...r28Diff,
    baselineTotal: "80 | evil\n| broken",
    currentTotal: "90 | ok",
  });
  const totalRow = r32EscMd.split("\n").find((l) => l.startsWith("| Total Score |"));
  assert.ok(totalRow && !totalRow.includes("\n"), "R32 A4-L1: Total Score row must not split across lines");
  assert.match(totalRow, /80 \\\| evil \\\| broken \| 90 \\\| ok/, "R32 A4-L1: pipes in totals must be escaped");

  // Round 33 (A4-L3 lowercase dynamic volatility normalization & A4-L4 profile/weights mismatch rejection)
  const r33VolDiff = diffScorecards(
    makeDoc({ DS01: { score: 2, volatility: " dynamic " } }, DIFF_VERSION, []),
    makeDoc({ DS01: { score: 1, volatility: "Dynamic" } }, DIFF_VERSION, []),
    "before"
  );
  assert.equal(r33VolDiff.regressions[0].volatility, "DYNAMIC", "R33 A4-L3: lowercase/padded volatility must normalize to DYNAMIC");
  assert.ok(renderDiffMarkdown(r33VolDiff).includes("DYNAMIC: `rubric-tightened`"));

  assert.throws(
    () =>
      diffScorecards(
        { ...makeDoc({ DS01: { score: 2 } }), profile: "balanced" },
        { ...makeDoc({ DS01: { score: 2 } }), profile: "strict" },
        "before"
      ),
    /profile/i,
    "R33 A4-L4: differing weight profiles must reject"
  );
  assert.throws(
    () =>
      diffScorecards(
        { ...makeDoc({ DS01: { score: 2 } }), weights: { P1: 40, P2: 20, P3: 20, P4: 20 } },
        { ...makeDoc({ DS01: { score: 2 } }), weights: { P1: 25, P2: 25, P3: 25, P4: 25 } },
        "before"
      ),
    /weights/i,
    "R33 A4-L4: differing pillar weights must reject"
  );

  // Round 34 (A4-L3 whitespace volatility normalization & A4-L4 non-array hard_floor_blockers rejection):
  const r34WsVol = diffScorecards(
    makeDoc({ DS01: { score: 2, volatility: "   " } }, DIFF_VERSION, []),
    makeDoc({ DS01: { score: 1, volatility: "DYNAMIC" } }, DIFF_VERSION, []),
    "before"
  );
  assert.equal(r34WsVol.regressions[0].volatility, "FIXED", "R34 A4-L3: whitespace-only baseline volatility must normalize to FIXED");

  assert.throws(
    () =>
      diffScorecards(
        makeDoc({ DS01: { score: 2 } }, DIFF_VERSION, []),
        { ...makeDoc({ DS01: { score: 2 } }, DIFF_VERSION, []), phases: { before: { total: 80, grade: "L4", hard_floor_blockers: "F-NEW" } } },
        "before"
      ),
    /Invalid current hard_floor_blockers/i,
    "R34 A4-L4: malformed string hard_floor_blockers must throw"
  );
  assert.throws(
    () =>
      diffScorecards(
        { ...makeDoc({ DS01: { score: 2 } }, DIFF_VERSION, []), phases: { before: { total: 80, grade: "L4", hard_floor_blockers: {} } } },
        makeDoc({ DS01: { score: 2 } }, DIFF_VERSION, []),
        "before"
      ),
    /Invalid baseline hard_floor_blockers/i,
    "R34 A4-L4: malformed object hard_floor_blockers must throw"
  );

  // Round 36 (R35-A4-M2 invalid type/weights/profile, R35-A4-L1 out-of-range scores, extra curCriteria validation, zero-to-N/A delta):
  assert.throws(
    () => diffScorecards({ ...makeDoc({ DS01: { score: 2 } }), type: undefined }, { ...makeDoc({ DS01: { score: 2 } }), type: undefined }),
    /Invalid baseline audit type/i
  );
  assert.throws(
    () => diffScorecards({ ...makeDoc({ DS01: { score: 2 } }), weights: { P1: 100 } }, { ...makeDoc({ DS01: { score: 2 } }), weights: [] }),
    /Invalid current weights/i
  );
  assert.throws(
    () => diffScorecards({ ...makeDoc({ DS01: { score: 2 } }), profile: ["balanced"] }, makeDoc({ DS01: { score: 2 } })),
    /Invalid baseline profile/i
  );
  for (const badScore of [-5, 99, 1.5]) {
    assert.throws(() => diffScorecards(makeDoc({ DS01: { score: badScore } }), makeDoc({ DS01: { score: 2 } })), /Invalid baseline score/i);
  }
  assert.throws(
    () => diffScorecards(makeDoc({ DS01: { score: 2 } }), makeDoc({ DS01: { score: 2 }, EXTRA: null })),
    /Invalid current score/i
  );
  const zeroToNa = diffScorecards(makeDoc({ DS01: { score: 0 } }), makeDoc({ DS01: { score: "N/A" } }));
  assert.ok(Object.is(zeroToNa.regressions[0].delta, 0), "R36 A4-L1: 0 -> N/A regression delta must be signed +0 rather than -0");

  // Round 39 (R38-A4-L2 reject invalid volatility strings and non-strings while keeping whitespace->FIXED):
  for (const badVol of ["BOGUS", "maybe", 123, {}]) {
    assert.throws(
      () => diffScorecards(makeDoc({ DS01: { score: 2, volatility: badVol } }), makeDoc({ DS01: { score: 1 } })),
      /Invalid baseline volatility/i
    );
    assert.throws(
      () => diffScorecards(makeDoc({ DS01: { score: 2, volatility: "FIXED" } }), makeDoc({ DS01: { score: 1, volatility: badVol } })),
      /Invalid current volatility/i
    );
  }

  // Round 40 (R39-A4-M2 Markdown backslash-before-pipe, standalone CR, and multi-backtick code-span fencing):
  const r40Md = renderDiffMarkdown({
    ...r28Diff,
    type: "system`test",
    baselineGrade: "A\\|B\rNext",
    currentGrade: "C\\|D\r\nRow",
    improvements: [{ id: "U`01\\|x\rline", pre: "0", post: "2", delta: 1.5 }],
    regressions: [{ id: "DS``02\\|y\rrow", pre: "2", post: "1", delta: -1, volatility: "DYNAMIC" }],
  });
  for (const line of r40Md.split("\n").filter((l) => l.startsWith("|"))) {
    assert.equal(line.includes("\r"), false, "Table rows must not contain raw carriage returns");
  }
  const r40ImpRow = r40Md.split("\n").find((l) => l.includes("U`01"));
  assert.ok(r40ImpRow && r40ImpRow.includes("``U`01\\\\\\|x line``"), `Improvement ID must use multi-backtick fence and escaped \\\\|: ${r40ImpRow}`);
  const r40RegRow = r40Md.split("\n").find((l) => l.includes("DS``02"));
  assert.ok(r40RegRow && r40RegRow.includes("```DS``02\\\\\\|y row```"), `Regression ID must use 3-backtick fence and escaped \\\\|: ${r40RegRow}`);
  const r40GradeRow = r40Md.split("\n").find((l) => l.startsWith("| Grade / Maturity |"));
  assert.ok(r40GradeRow && r40GradeRow.includes("A\\\\\\|B Next") && r40GradeRow.includes("C\\\\\\|D Row"), `Grade row must escape \\| and CR: ${r40GradeRow}`);

  // Round 41 (R40-A4-L3 -0 normalization + R40-A4-L4 whitespace current volatility inherits baseline DYNAMIC):
  const r41NegDiff = diffScorecards(
    { ...makeDoc({ DS01: { score: -0 }, DS02: { score: 2 }, DS03: { score: 1, volatility: "DYNAMIC" } }, DIFF_VERSION, []), phases: { before: { total: -0, grade: "L1", hard_floor_blockers: [] } } },
    { ...makeDoc({ DS01: { score: "N/A" }, DS02: { score: -0 }, DS03: { score: 0, volatility: "   " } }, DIFF_VERSION, []), phases: { before: { total: -0, grade: "L1", hard_floor_blockers: [] } } },
    "before"
  );
  assert.ok(Object.is(r41NegDiff.baselineTotal, 0) && Object.is(r41NegDiff.currentTotal, 0), "R41 A4-L3: -0 phase totals must normalize to +0");
  assert.ok(Object.is(r41NegDiff.regressions.find((r) => r.id === "DS01").pre, 0), "R41 A4-L3: -0 pre score must normalize to +0");
  assert.ok(Object.is(r41NegDiff.regressions.find((r) => r.id === "DS02").post, 0), "R41 A4-L3: -0 post score must normalize to +0");
  assert.equal(r41NegDiff.regressions.find((r) => r.id === "DS03").volatility, "DYNAMIC", "R41 A4-L4: whitespace current volatility must inherit baseline DYNAMIC");

  // Round 46 (R45 A4-H1 prose_only_capped regression across phase totals/grades):
  const dsIds = Array.from({ length: 12 }, (_, idx) => `DS${String(idx + 1).padStart(2, "0")}`);
  const r46BaseSys = compute({
    type: "system",
    before: Object.fromEntries(
      dsIds.map((c) => [c, { score: 1, findings: ["F-01"], bands: { prose: 20, artifacts: 20, verification: 5 } }])
    ),
  });
  const r46CapSys = compute({
    type: "system",
    before: Object.fromEntries(
      dsIds.map((c) => [c, { score: 1, findings: ["F-01"], bands: { prose: 40, artifacts: 0, verification: 0 } }])
    ),
  });
  const r46CapDiff = diffScorecards(r46BaseSys, r46CapSys, "before");
  assert.equal(r46CapDiff.regressions.length, 1, "R46 A4-H1: regression to prose_only_capped must record regression");
  assert.equal(r46CapDiff.regressions[0].id, "CAP:prose-only");
  assert.equal(r46CapDiff.regressions[0].delta, -10.1);

  const r46Tmp = mkdtempSync(join(tmpdir(), "dsaf-diff-r46-"));
  try {
    const baseFile = join(r46Tmp, "base.json");
    const capFile = join(r46Tmp, "cap.json");
    writeFileSync(baseFile, JSON.stringify(r46BaseSys));
    writeFileSync(capFile, JSON.stringify(r46CapSys));
    const scriptPath = fileURLToPath(import.meta.url);
    assert.equal(
      spawnSync(process.execPath, [scriptPath, "--baseline", baseFile, "--current", capFile], { encoding: "utf8" }).status,
      1,
      "R46 A4-H1: CLI must exit 1 on prose-only cap regression without --allow-regressions"
    );
    assert.equal(
      spawnSync(process.execPath, [scriptPath, "--baseline", baseFile, "--current", capFile, "--allow-regressions"], { encoding: "utf8" }).status,
      0,
      "R46 A4-H1: CLI with --allow-regressions must exit 0"
    );
  } finally {
    rmSync(r46Tmp, { recursive: true, force: true });
  }

  // Round 47 (A4-L4 handle undefined total without emitting 'undefined (<grade>)'):
  const r47UndefBase = structuredClone(r46BaseSys);
  delete r47UndefBase.phases.before.total;
  const r47UndefDiff = diffScorecards(r47UndefBase, r46CapSys, "before");
  const r47CapRow = r47UndefDiff.regressions.find((r) => r.id === "CAP:prose-only");
  assert.ok(r47CapRow, "R47 A4-L4: CAP:prose-only row must exist");
  assert.ok(!String(r47CapRow.pre).includes("undefined"), "R47 A4-L4: pre must not emit literal 'undefined'");
  assert.equal(r47CapRow.delta, -1, "R47 A4-L4: undefined baseTotal must yield delta -1");

  // R57 A4-H1: pure score improvement on two prose-only phases (before below cap, after capped) must NOT emit CAP:prose-only regression
  const r57ProseBase = compute({
    type: "system",
    before: Object.fromEntries(
      dsIds.map((c, idx) => [
        c,
        { score: idx < 4 ? 1 : 0, findings: ["F-01"], bands: { prose: 25, artifacts: 0, verification: 0 } },
      ])
    ),
  });
  const r57ProseCur = compute({
    type: "system",
    before: Object.fromEntries(
      dsIds.map((c) => [c, { score: 1, findings: ["F-01"], bands: { prose: 40, artifacts: 0, verification: 0 } }])
    ),
  });
  assert.equal(r57ProseBase.phases.before.prose_only, true);
  assert.equal(r57ProseBase.phases.before.prose_only_capped, undefined);
  assert.equal(r57ProseCur.phases.before.prose_only_capped, true);
  const r57ProseDiff = diffScorecards(r57ProseBase, r57ProseCur, "before");
  assert.equal(
    r57ProseDiff.regressions.some((r) => r.id === "CAP:prose-only"),
    false,
    "R57 A4-H1: before prose_only=true rising into cap must not trigger false CAP:prose-only regression"
  );

  // R59 #9: corrupt JSON / schema errors / missing --phase must exit 2 even with --allow-regressions
  const r59Tmp = mkdtempSync(join(tmpdir(), "dsaf-diff-r59-"));
  try {
    const validFile = join(r59Tmp, "valid.json");
    const badJsonFile = join(r59Tmp, "bad.json");
    writeFileSync(validFile, JSON.stringify(r46BaseSys));
    writeFileSync(badJsonFile, "{bad json");
    const scriptPath = fileURLToPath(import.meta.url);
    assert.equal(
      spawnSync(process.execPath, [scriptPath, "--baseline", validFile, "--current", badJsonFile, "--allow-regressions"], { encoding: "utf8" }).status,
      2,
      "R59 #9: corrupt JSON must exit 2 even with --allow-regressions"
    );
    assert.equal(
      spawnSync(process.execPath, [scriptPath, "--baseline", validFile, "--current", validFile, "--phase", "after_track_a", "--allow-regressions"], { encoding: "utf8" }).status,
      2,
      "R59 #9: missing phase must exit 2 even with --allow-regressions"
    );
  } finally {
    rmSync(r59Tmp, { recursive: true, force: true });
  }

  // Wave 3B: Churn-proof finding baselines & cryptographic SHA-256 receipts
  const w3Tmp = mkdtempSync(join(tmpdir(), "dsaf-diff-w3b-"));
  try {
    const repoDir = join(w3Tmp, "repo");
    const outsideDir = join(w3Tmp, "outside");
    mkdirSync(join(repoDir, "src/components"), { recursive: true });
    mkdirSync(join(repoDir, ".dsaf"), { recursive: true });
    mkdirSync(join(outsideDir, "sub"), { recursive: true });
    writeFileSync(join(repoDir, "src/components/Button.tsx"), "export const Button = () => <button style={{ color: '#ff00aa' }} />;\n");
    writeFileSync(join(repoDir, "src/app.css"), ".card { color: #112233; }\n");
    writeFileSync(join(outsideDir, "secret.txt"), "top-secret-outside\n");
    writeFileSync(join(outsideDir, "sub/leak.css"), ".leak { color: red; }\n");
    symlinkSync(join(outsideDir, "secret.txt"), join(repoDir, "src/escape-file.txt"));
    symlinkSync(join(outsideDir, "sub"), join(repoDir, "src/escape-dir"));
    symlinkSync(join(outsideDir, "missing-target.css"), join(repoDir, "src/broken-escape.css"));
    symlinkSync(join(repoDir, "src/app.css"), join(repoDir, "src/app-link.css"));

    // 1. Line-shift & whitespace/formatting invariance
    const fOrig = {
      file: join(repoDir, "src/components/Button.tsx"),
      line: 10,
      ruleId: "dsaf/hardcoded-color",
      tier: "reflex",
      prop: "color",
      value: "#ff00aa",
      snippet: ".btn {\n  color: #ff00aa;\n}",
    };
    const fShiftedAndFormatted = {
      file: "./src\\components\\Button.tsx",
      line: 84,
      ruleId: "DSAF/HARDCODED-COLOR",
      tier: "reflex",
      prop: "color",
      value: "  #ff00aa ",
      snippet: ".btn   {  color :   #ff00aa  }",
    };
    const kOrig = buildFindingKey(fOrig, repoDir);
    const kShifted = buildFindingKey(fShiftedAndFormatted, repoDir);
    assert.equal(kOrig, kShifted, "Line shift, path separator, and CSS formatting changes must keep identical key");
    assert.ok(!kOrig.includes(":10") && !kOrig.includes(":84"), "Key must never embed line numbers");
    assert.ok(kOrig.startsWith("src/components/Button.tsx::dsaf/hardcoded-color::"));

    // Message-only fallback strips line refs without corrupting contrast ratios like 4.5:1
    const msgA = buildFindingKey({
      file: "DESIGN.md",
      line: 4,
      ruleId: "dsaf/design-md-contrast-fail",
      message: "DESIGN.md:4 contrast pair ink on canvas = 3.2:1 (< 4.5:1) at line 4",
    });
    const msgB = buildFindingKey({
      file: "DESIGN.md",
      line: 29,
      ruleId: "dsaf/design-md-contrast-fail",
      message: "DESIGN.md:29 contrast pair ink on canvas = 3.2:1 (< 4.5:1) at line 29",
    });
    assert.equal(msgA, msgB, "Line references in messages must be stripped cleanly");
    assert.ok(msgA.includes("3.2:1") && msgA.includes("4.5:1"), "Contrast ratios must remain intact");

    // 2. Runtime / Storybook / URL finding keys
    const rtStoryA = buildFindingKey({
      ruleId: "dsaf/runtime-contrast",
      component: "Button",
      storyId: "button--primary",
      line: 1,
    });
    const rtStoryB = buildFindingKey({
      ruleId: "dsaf/runtime-contrast",
      component: "Button",
      storyId: "button--primary",
      line: 99,
    });
    assert.equal(rtStoryA, "Button::button--primary::dsaf/runtime-contrast");
    assert.equal(rtStoryA, rtStoryB);

    const rtUrlLocal = buildFindingKey({
      ruleId: "dsaf/runtime-a11y",
      url: "http://localhost:3000/checkout/",
    });
    const rtUrlCi = buildFindingKey({
      ruleId: "dsaf/runtime-a11y",
      url: "http://127.0.0.1:4199/checkout",
    });
    assert.equal(rtUrlLocal, "/checkout::page::dsaf/runtime-a11y");
    assert.equal(rtUrlLocal, rtUrlCi, "Runtime URL keys must be host/port invariant");

    const rtRoute = buildFindingKey({
      ruleId: "dsaf/runtime-focus-obscured",
      route: "/settings/profile",
    });
    assert.equal(rtRoute, "/settings/profile::page::dsaf/runtime-focus-obscured");

    const rtStorybookUrl = buildFindingKey({
      ruleId: "dsaf/runtime-contrast",
      storyId: "button--primary",
      url: "http://localhost:6006/iframe.html?id=button--primary&viewMode=story",
    });
    assert.equal(rtStorybookUrl, "button::button--primary::dsaf/runtime-contrast");

    // 3. writeFindingBaseline & diffFindingsAgainstBaseline
    const baselinePath = join(repoDir, ".dsaf/baseline.json");
    const fToResolve = {
      file: "src/app.css",
      line: 1,
      ruleId: "dsaf/hardcoded-color",
      tier: "reflex",
      prop: "color",
      value: "#112233",
    };
    const written = writeFindingBaseline([fOrig, fToResolve], baselinePath, { repoRoot: repoDir });
    assert.equal(written.schema, BASELINE_SCHEMA_V2);
    assert.equal(written.engine_version, DIFF_VERSION);
    assert.equal(written.entries.length, 2);

    // Same findings shifted/reformatted -> passes with 0 new, 0 resolved
    const diffSame = diffFindingsAgainstBaseline([fShiftedAndFormatted, { ...fToResolve, line: 50 }], written, { repoRoot: repoDir });
    assert.equal(diffSame.schema, "dsaf-baseline-diff/1");
    assert.equal(diffSame.passed, true);
    assert.equal(diffSame.newCount, 0);
    assert.equal(diffSame.baselinedCount, 2);
    assert.equal(diffSame.resolvedCount, 0);

    // Fix fToResolve and add one genuinely new finding -> catches new + reports resolvedBaselineEntries
    const fNew = {
      file: "src/app.css",
      line: 12,
      ruleId: "dsaf/off-grid-spacing",
      tier: "reflex",
      prop: "margin",
      value: "13px",
    };
    const diffMixed = diffFindingsAgainstBaseline([fShiftedAndFormatted, fNew], written, { repoRoot: repoDir });
    assert.equal(diffMixed.passed, false);
    assert.equal(diffMixed.newCount, 1);
    assert.equal(diffMixed.newFindings[0].ruleId, "dsaf/off-grid-spacing");
    assert.equal(diffMixed.baselinedCount, 1);
    assert.equal(diffMixed.resolvedCount, 1);
    assert.equal(diffMixed.resolvedBaselineEntries[0].file, "src/app.css");

    // Adding a second occurrence with an identical key in the same file must still be caught as new
    const diffDupAdd = diffFindingsAgainstBaseline(
      [fShiftedAndFormatted, { ...fShiftedAndFormatted, line: 120 }, { ...fToResolve, line: 50 }],
      written,
      { repoRoot: repoDir }
    );
    assert.equal(diffDupAdd.passed, false);
    assert.equal(diffDupAdd.newCount, 1);
    assert.equal(diffDupAdd.baselinedCount, 2);

    // Reject symlinked --write-baseline path
    const symBaselineOut = join(repoDir, ".dsaf/sym-baseline.json");
    symlinkSync(join(outsideDir, "secret.txt"), symBaselineOut);
    assert.throws(() => writeFindingBaseline([fOrig], symBaselineOut, { repoRoot: repoDir }), /Refusing symlinked output path/);

    // 4. CLI flags: --write-baseline, --finding-baseline, --fail-on-new, --json, --out
    const scriptPath = fileURLToPath(import.meta.url);
    const summaryJsonPath = join(w3Tmp, "audit-summary.json");
    writeFileSync(
      summaryJsonPath,
      JSON.stringify({
        schema: "dsaf-audit/1",
        target: repoDir,
        ciFindings: [fOrig, fToResolve],
      })
    );
    const cliBaselineOut = join(repoDir, ".dsaf/cli-baseline.json");
    const writeCliRes = spawnSync(
      process.execPath,
      [scriptPath, "--write-baseline", cliBaselineOut, "--findings", summaryJsonPath, "--repo-root", repoDir, "--json"],
      { encoding: "utf8" }
    );
    assert.equal(writeCliRes.status, 0, `--write-baseline CLI failed: ${writeCliRes.stderr}`);
    const parsedCliBaseline = JSON.parse(writeCliRes.stdout);
    assert.equal(parsedCliBaseline.schema, BASELINE_SCHEMA_V2);
    assert.equal(parsedCliBaseline.entries.length, 2);

    // Shifted findings pass with --fail-on-new
    const shiftedFindingsPath = join(w3Tmp, "shifted-active.json");
    writeFileSync(shiftedFindingsPath, JSON.stringify({ active: [fShiftedAndFormatted, { ...fToResolve, line: 90 }] }));
    const passCliRes = spawnSync(
      process.execPath,
      [scriptPath, "--finding-baseline", cliBaselineOut, "--findings", shiftedFindingsPath, "--repo-root", repoDir, "--fail-on-new", "--json"],
      { encoding: "utf8" }
    );
    assert.equal(passCliRes.status, 0, `--finding-baseline shifted pass failed: ${passCliRes.stderr}`);
    assert.equal(JSON.parse(passCliRes.stdout).passed, true);

    // New finding + resolved finding exits 1 under --fail-on-new and reports resolvedBaselineEntries
    const mixedFindingsPath = join(w3Tmp, "mixed-findings.json");
    const mdOutPath = join(w3Tmp, "baseline-diff.md");
    writeFileSync(mixedFindingsPath, JSON.stringify([fShiftedAndFormatted, fNew]));
    const failCliRes = spawnSync(
      process.execPath,
      [scriptPath, "--finding-baseline", cliBaselineOut, "--findings", mixedFindingsPath, "--repo-root", repoDir, "--fail-on-new", "--json"],
      { encoding: "utf8" }
    );
    assert.equal(failCliRes.status, 1, "--fail-on-new must exit 1 when newFindings.length > 0");
    const failParsed = JSON.parse(failCliRes.stdout);
    assert.equal(failParsed.passed, false);
    assert.equal(failParsed.newCount, 1);
    assert.equal(failParsed.resolvedCount, 1);
    assert.equal(failParsed.resolvedBaselineEntries.length, 1);

    const mdCliRes = spawnSync(
      process.execPath,
      [scriptPath, "--finding-baseline", cliBaselineOut, "--findings", mixedFindingsPath, "--repo-root", repoDir, "--out", mdOutPath],
      { encoding: "utf8" }
    );
    assert.equal(mdCliRes.status, 0, "Without --fail-on-new, --finding-baseline exits 0 and writes markdown --out");
    assert.match(readFileSync(mdOutPath, "utf8"), /Resolved Baseline Entries/);

    // `write <dir>` subcommand (used by `dsaf baseline write`) generates .dsaf/baseline.json out-of-the-box without --findings
    const writeSubRepo = join(w3Tmp, "write-sub-repo");
    mkdirSync(join(writeSubRepo, "src"), { recursive: true });
    writeFileSync(join(writeSubRepo, "package.json"), JSON.stringify({ name: "write-sub-app" }));
    writeFileSync(join(writeSubRepo, "src/app.css"), ".bad { color: #ff00aa; }\n");
    const writeSubOut = join(writeSubRepo, ".dsaf/custom-baseline.json");
    const writeSubCli = spawnSync(
      process.execPath,
      [scriptPath, "write", writeSubRepo, "--out", writeSubOut, "--json"],
      { encoding: "utf8" }
    );
    assert.equal(writeSubCli.status, 0, `write subcommand failed: ${writeSubCli.stderr}`);
    const writeSubDoc = JSON.parse(writeSubCli.stdout);
    assert.equal(writeSubDoc.schema, BASELINE_SCHEMA_V2);
    assert.ok(writeSubDoc.entries.some((e) => e.ruleId === "dsaf/hardcoded-color"), "write subcommand must capture repo findings automatically");
    assert.ok(existsSync(writeSubOut));

    // Invalid flag combinations exit 2
    assert.equal(
      spawnSync(process.execPath, [scriptPath, "--write-baseline", cliBaselineOut], { encoding: "utf8" }).status,
      2,
      "--write-baseline without --findings must exit 2"
    );
    assert.equal(
      spawnSync(process.execPath, [scriptPath, "--baseline", summaryJsonPath, "--current", summaryJsonPath, "--finding-baseline", cliBaselineOut], { encoding: "utf8" }).status,
      2,
      "Mixing scorecard and finding-baseline modes must exit 2"
    );

    // 5. Cryptographic SHA-256 receipts & containment
    const btnHash = computeFileReceipt(repoDir, "src/components/Button.tsx");
    const appHash = computeFileReceipt(repoDir, "src/app.css");
    const linkHash = computeFileReceipt(repoDir, "src/app-link.css");
    assert.match(btnHash || "", /^sha256:[0-9a-f]{64}$/);
    assert.equal(appHash, linkHash, "Intra-repo symlink must resolve cleanly");
    assert.equal(computeFileReceipt(repoDir, "src/does-not-exist.css"), null);

    const vPass = verifyReceiptMap(repoDir, {
      "src/components/Button.tsx": btnHash,
      "src/app.css": appHash,
    });
    assert.equal(vPass.checked, 2);
    assert.equal(vPass.valid, true);
    assert.equal(vPass.changed.length, 0);
    assert.equal(vPass.missing.length, 0);
    assert.equal(vPass.malformed.length, 0);

    // Mutate file bytes -> triggers changed
    writeFileSync(join(repoDir, "src/app.css"), ".card { color: #112234; }\n");
    const vMixed = verifyReceiptMap(repoDir, {
      "src/components/Button.tsx": btnHash,
      "src/app.css": appHash,
      "src/missing.css": appHash,
      "src/components/Button.tsx:bad": "not-a-sha",
      "src/escape-file.txt": btnHash,
    });
    assert.equal(vMixed.checked, 5);
    assert.equal(vMixed.valid, false);
    assert.equal(vMixed.changed.length, 1);
    assert.equal(vMixed.changed[0].path, "src/app.css");
    assert.equal(vMixed.missing.length, 1);
    assert.equal(vMixed.missing[0].path, "src/missing.css");
    assert.equal(vMixed.malformed.length, 2);

    // Path traversal & symlink escapes must throw in computeFileReceipt
    for (const badPath of [
      "/etc/passwd",
      "../outside/secret.txt",
      "src/../../outside/secret.txt",
      "C:\\Windows\\win.ini",
      "src/escape-file.txt",
      "src/escape-dir/leak.css",
      "src/escape-dir/nonexistent.css",
      "src/broken-escape.css",
      ".",
      "",
    ]) {
      assert.throws(() => computeFileReceipt(repoDir, badPath), Error, `Must reject unsafe receipt path: ${JSON.stringify(badPath)}`);
    }
  } finally {
    rmSync(w3Tmp, { recursive: true, force: true });
  }

  // Wave 5: Cross-OS advisory ratchet tolerance (never tolerates Floor or blockers)
  {
    const rBase = makeDoc({ DS01: { score: 2, volatility: "DYNAMIC" }, DS02: { score: 2, volatility: "FIXED" } });
    const rDynCur = {
      ...makeDoc({ DS01: { score: 1, volatility: "DYNAMIC" }, DS02: { score: 2, volatility: "FIXED" } }),
      phases: { before: { total: 79.6, grade: "L4", hard_floor_blockers: [] } },
    };
    assert.equal(diffScorecards(rBase, rDynCur, "before").regressions.length, 1, "Strict default catches dynamic drop");
    const rTol = diffScorecards(rBase, rDynCur, "before", { crossOsRatchet: true });
    assert.equal(rTol.regressions.length, 0, "Cross-OS ratchet tolerates <= 0.5pt dynamic score jitter");
    assert.equal(rTol.toleratedRegressions.length, 1);

    const rFloorBlk = {
      ...rDynCur,
      phases: { before: { total: 79.6, grade: "L4", hard_floor_blockers: ["F-NEW"] } },
    };
    assert.ok(diffScorecards(rBase, rFloorBlk, "before", { crossOsRatchet: true }).regressions.length >= 1, "Floor blocker is never tolerated");

    const baseDoc = {
      schema: "dsaf-baseline/1",
      engine_version: DIFF_VERSION,
      entries: [],
    };
    const advNew = diffFindingsAgainstBaseline(
      [{ ruleId: "dsaf/hardcoded-color", tier: "reflex", file: "src/a.css", line: 1, message: "#112233" }],
      baseDoc,
      { crossOsRatchet: true, totalEvaluated: 100 }
    );
    assert.equal(advNew.passed, true, "1 non-floor jitter finding within newAllowed=2 passes cross-OS ratchet");
    const floorNew = diffFindingsAgainstBaseline(
      [{ ruleId: "dsaf/no-100vw", tier: "floor", file: "src/a.css", line: 1, message: "100vw" }],
      baseDoc,
      { crossOsRatchet: true, totalEvaluated: 100 }
    );
    assert.equal(floorNew.passed, false, "New Floor finding must NEVER be tolerated by ratchet");
  }

  // D6 baseline v2: snippet identity, moved detection, v1 compatibility, ratchet-only-down, prune, runtime selectors
  const d6Tmp = mkdtempSync(join(tmpdir(), "dsaf-diff-d6-"));
  try {
    assert.equal(normalizeSnippet("transition:all   0.3s   ease ;"), normalizeSnippet("transition: all .3s ease"));
    assert.equal(normalizeSnippet("color: #FF00AA;"), "color:#ff00aa");
    assert.equal(normalizeSnippet("margin: 0px 1.50em 0.0rem"), "margin:0 1.5em 0");
    assert.equal(normalizeSnippet("<div\n  style={{\n    color: '#123456',\n  }}\n>"), normalizeSnippet('<div style={{ color: "#123456" }}>'));
    assert.notEqual(normalizeSnippet("color: #ff00aa"), normalizeSnippet("color: #00ff00"));

    const repoA = join(d6Tmp, "a/repo");
    mkdirSync(join(repoA, "src"), { recursive: true });
    writeFileSync(join(repoA, "src/s.css"), ".card { transition: all 0.3s ease; }\n.badge { color: #ff00aa; }\n");
    writeFileSync(join(repoA, "src/App.tsx"), "export const A = () => (\n  <button type=\"button\"></button>\n);\n");
    const fT = { file: "src/s.css", line: 1, ruleId: "dsaf/no-transition-all", tier: "reflex", message: "Disallowed `transition: all 0.3s ease`." };
    const fC = { file: "src/s.css", line: 2, ruleId: "dsaf/hardcoded-color", tier: "reflex", message: "Hardcoded hex color `#ff00aa`." };
    const fB = { file: join(repoA, "src/App.tsx"), line: 2, ruleId: "dsaf/a11y-button-name", tier: "floor", message: "`<button>` has no accessible name." };
    const d6Base = join(d6Tmp, "base.json");
    const d6Doc = writeFindingBaseline({ profile: "strict", ciFindings: [fT, fC, fB] }, d6Base, { repoRoot: repoA });
    assert.equal(d6Doc.schema, BASELINE_SCHEMA_V2);
    assert.equal(d6Doc.version, 2);
    assert.equal(d6Doc.profile, "strict");
    assert.deepEqual(d6Doc.summary, { total: 3, floor: 1, reflex: 2, finish: 0 });
    assert.deepEqual(d6Doc.entries.map((e) => `${e.file}|${e.ruleId}|${e.occurrence}`), [
      "src/App.tsx|dsaf/a11y-button-name|0",
      "src/s.css|dsaf/hardcoded-color|0",
      "src/s.css|dsaf/no-transition-all|0",
    ]);
    assert.ok(!readFileSync(d6Base, "utf8").includes(d6Tmp), "v2 baseline must not contain absolute paths");
    assert.ok(d6Doc.entries.every((e) => !("key" in e) && !("normalizedValue" in e) && /^[0-9a-f]{16}$/.test(e.snippetHash)));

    // D6 leftover: the baseline records what wrote it; a run with another minor version / profile / rule set warns once
    // on stderr and reports `baselineMismatch`, with the same counts and verdict; a baseline without the fields is silent.
    {
      assert.equal(d6Doc.ruleSet, effectiveRuleSet());
      assert.equal(effectiveRuleSet(), /^\d+\.\d+/.exec(DIFF_VERSION)[0]);
      assert.equal(effectiveRuleSet([2026, 11]), "2026.11");
      assert.equal(effectiveRuleSet([2026, 12, 1]), "2026.12");
      assert.equal(writeFindingBaseline({ profile: "strict", ruleSet: "2026.11", ciFindings: [fT] }, join(d6Tmp, "pinned.json"), { repoRoot: repoA }).ruleSet, "2026.11");
      assert.equal(d6Doc.engine_version, DIFF_VERSION);
      const stderrLines = [];
      const origError = console.error;
      console.error = (...a) => stderrLines.push(a.join(" "));
      try {
        const cur = [fT, fC, fB];
        const same = diffFindingsAgainstBaseline({ profile: "strict", ciFindings: cur }, d6Doc, { repoRoot: repoA });
        assert.equal("baselineMismatch" in same, false);
        const patch = DIFF_VERSION.replace(/^(\d+\.\d+)\..*$/, "$1.999");
        assert.equal(baselineMismatchOf({ ...d6Doc, engine_version: patch }, "strict"), null, "same major.minor is not a mismatch");
        const { profile: _p, ruleSet: _r, engine_version: _v, ...oldDoc } = d6Doc;
        assert.equal("baselineMismatch" in diffFindingsAgainstBaseline(cur, oldDoc, { repoRoot: repoA, profile: "wcag22-aa" }), false);
        assert.equal("baselineMismatch" in diffFindingsAgainstBaseline(cur, d6Doc, { repoRoot: repoA }), false, "run profile unknown");
        assert.deepEqual(stderrLines, [], "no warning without a mismatch or for a baseline without the fields");
        const other = diffFindingsAgainstBaseline(cur, { ...d6Doc, engine_version: "0.1.5" }, { repoRoot: repoA, profile: "wcag22-aa", ruleSet: "2026.11" });
        assert.deepEqual(other.baselineMismatch, {
          toolVersion: { baseline: "0.1.5", current: DIFF_VERSION },
          profile: { baseline: "strict", current: "wcag22-aa" },
          ruleSet: { baseline: effectiveRuleSet(), current: "2026.11" },
        });
        assert.equal(stderrLines.length, 1);
        assert.match(stderrLines[0], /Warning: the finding baseline was written with another DSAF version \(0\.1\.5; this run: .*gate profile \(strict; this run: wcag22-aa\), rule set/);
        const { baselineMismatch: _m, ...otherRest } = other;
        assert.deepEqual(otherRest, same, "a mismatch changes no count and no verdict");
      } finally {
        console.error = origError;
      }
    }

    // Same code in another checkout path, renamed dir + file, reflowed + respelled values, reworded messages (other engine): 0 new
    const repoB = join(d6Tmp, "b/elsewhere/checkout");
    mkdirSync(join(repoB, "app/ui"), { recursive: true });
    writeFileSync(join(repoB, "app/theme.css"), "\n\n.badge { color:#FF00AA }\n.card {\n  transition:\n    all\n    .3s\n    ease;\n}\n");
    writeFileSync(join(repoB, "app/ui/App.tsx"), "export const A = () => (\n  <button\n    type='button'\n  ></button>\n);\n");
    const curB = [
      { file: "app/theme.css", line: 5, ruleId: "dsaf/no-transition-all", tier: "floor", message: "reworded by another engine" },
      { file: "app/theme.css", line: 3, ruleId: "dsaf/hardcoded-color", tier: "reflex", message: "Hardcoded color outside token block" },
      { file: "app/ui/App.tsx", line: 2, ruleId: "dsaf/a11y-button-name", tier: "floor", message: "button needs a name" },
    ];
    const d6Moved = diffFindingsAgainstBaseline(curB, d6Doc, { repoRoot: repoB });
    assert.equal(d6Moved.newCount, 0, `rename + reformat + reword must yield 0 new: ${JSON.stringify(d6Moved.newFindings)}`);
    assert.equal(d6Moved.movedCount, 3);
    assert.equal(d6Moved.resolvedCount, 0);
    assert.equal(d6Moved.baselinedCount, 3);
    assert.deepEqual(d6Moved.baselinedByTier, { total: 3, floor: 2, reflex: 1, finish: 0 }, "baselinedByTier uses the current tier");
    assert.deepEqual(d6Moved.movedFindings.map((m) => `${m.from}>${m.to}`).sort(), ["src/App.tsx>app/ui/App.tsx", "src/s.css>app/theme.css", "src/s.css>app/theme.css"]);
    assert.equal(d6Moved.passed, true);
    assert.match(renderBaselineDiffMarkdown(d6Moved), /Baselined by Tier \| Floor 2 /);

    // A different value on a new line, and a second identical occurrence, are both new
    writeFileSync(join(repoA, "src/s.css"), ".card { transition: all 0.3s ease; }\n.badge { color: #ff00aa; }\n.n { color: #00ff00; }\n.b2 { color: #ff00aa; }\n");
    const d6New = diffFindingsAgainstBaseline([fT, fC, fB, { ...fC, line: 3 }, { ...fC, line: 4 }], d6Doc, { repoRoot: repoA });
    assert.equal(d6New.newCount, 2);
    assert.deepEqual(d6New.newFindings.map((f) => f.line), [3, 4]);
    assert.equal(d6New.passed, false);

    // Ratchet only goes down: rewriting with an extra finding refuses (CLI exit 2) unless --allow-increase; shrinking is fine
    const d6Script = fileURLToPath(import.meta.url);
    const d6Grow = join(d6Tmp, "grow.json");
    writeFileSync(d6Grow, JSON.stringify({ target: repoA, ciFindings: [fT, fC, fB, { ...fC, line: 3 }] }));
    const d6Before = readFileSync(d6Base, "utf8");
    assert.throws(() => writeFindingBaseline([fT, fC, fB, { ...fC, line: 3 }], d6Base, { repoRoot: repoA }), /Refusing to grow finding baseline/);
    assert.throws(
      () => writeFindingBaseline([fT, fC, fB, { ...fC, file: "n" + String.fromCharCode(10) + "::error::F" + String.fromCharCode(27) + "[2J.css", line: 3 }], d6Base, { repoRoot: repoA }),
      (err) => /Refusing to grow finding baseline/.test(err.message) && err.message.includes("n\\x0a::error::F\\x1b[2J.css") && !/[\u0000-\u001f\u007f-\u009f]/.test(err.message),
      "a finding's file name is escaped in the ratchet error"
    );
    const d6GrowCli = spawnSync(process.execPath, [d6Script, "--write-baseline", d6Base, "--findings", d6Grow, "--repo-root", repoA], { encoding: "utf8" });
    assert.equal(d6GrowCli.status, 2, "growing a baseline must exit 2");
    assert.match(d6GrowCli.stderr, /--allow-increase/);
    assert.equal(readFileSync(d6Base, "utf8"), d6Before, "refused write must leave the baseline untouched");
    const d6Scratch = join(d6Tmp, "grow-base.json");
    writeFileSync(d6Scratch, d6Before);
    assert.equal(spawnSync(process.execPath, [d6Script, "--write-baseline", d6Scratch, "--findings", d6Grow, "--repo-root", repoA, "--allow-increase"], { encoding: "utf8" }).status, 0);
    assert.equal(JSON.parse(readFileSync(d6Scratch, "utf8")).entries.length, 4);
    assert.equal(writeFindingBaseline([fT, fB], d6Scratch, { repoRoot: repoA }).entries.length, 2, "shrinking never needs --allow-increase");

    // Deterministic bytes under SOURCE_DATE_EPOCH regardless of input order
    const d6Det = (list, name) =>
      spawnSync(process.execPath, [d6Script, "--write-baseline", join(d6Tmp, name), "--findings", list, "--repo-root", repoA], { encoding: "utf8", env: { ...process.env, SOURCE_DATE_EPOCH: "1700000000" } }).status;
    const d6Rev = join(d6Tmp, "rev.json");
    writeFileSync(d6Rev, JSON.stringify([fB, fC, fT]));
    writeFileSync(join(d6Tmp, "fwd.json"), JSON.stringify([fT, fC, fB]));
    assert.equal(d6Det(d6Rev, "det1.json"), 0);
    assert.equal(d6Det(join(d6Tmp, "fwd.json"), "det2.json"), 0);
    assert.equal(readFileSync(join(d6Tmp, "det1.json"), "utf8"), readFileSync(join(d6Tmp, "det2.json"), "utf8"));

    // Prune: drop resolved entries (here the colour is fixed), keep the rest, exit 0
    const d6PruneFindings = join(d6Tmp, "prune-findings.json");
    writeFileSync(d6PruneFindings, JSON.stringify({ ciFindings: [fT, fB] }));
    const d6PruneCli = spawnSync(process.execPath, [d6Script, "prune", repoA, "--finding-baseline", d6Base, "--findings", d6PruneFindings, "--json"], { encoding: "utf8" });
    assert.equal(d6PruneCli.status, 0, `prune failed: ${d6PruneCli.stderr}`);
    const d6Pruned = JSON.parse(d6PruneCli.stdout);
    assert.equal(d6Pruned.prunedCount, 1);
    assert.equal(d6Pruned.keptCount, 2);
    assert.equal(d6Pruned.prunedEntries[0].ruleId, "dsaf/hardcoded-color");
    assert.equal(JSON.parse(readFileSync(d6Base, "utf8")).entries.length, 2);
    assert.equal(spawnSync(process.execPath, [d6Script, "prune", repoA], { encoding: "utf8" }).status, 2, "prune without --finding-baseline must exit 2");

    // v1 baselines still read (old message identity), carry a rewrite notice, and can be rewritten in place as v2
    const d6V1Path = join(d6Tmp, "v1.json");
    const d6V1 = {
      schema: BASELINE_SCHEMA_V1,
      engine_version: "0.18.0",
      entries: [fT, fC, fB].map((f) => ({ key: buildFindingKey(f, repoA), ruleId: f.ruleId, tier: f.tier, file: "x" })),
    };
    writeFileSync(d6V1Path, JSON.stringify(d6V1));
    const d6V1Diff = diffFindingsAgainstBaseline([fT, fC, fB], d6V1, { repoRoot: repoA });
    assert.equal(d6V1Diff.newCount, 0);
    assert.equal(d6V1Diff.baselinedCount, 3);
    assert.equal(d6V1Diff.baselinedByTier.floor, 1);
    assert.equal(d6V1Diff.movedCount, 0);
    assert.equal(d6V1Diff.baselineSchema, BASELINE_SCHEMA_V1);
    assert.match(d6V1Diff.notice, /baseline write/);
    assert.equal(d6Moved.notice, undefined);
    assert.equal(writeFindingBaseline([fT, fC, fB], d6V1Path, { repoRoot: repoA }).schema, BASELINE_SCHEMA_V2, "v1 -> v2 rewrite of unchanged findings passes the ratchet");
    assert.throws(() => diffFindingsAgainstBaseline([], { schema: BASELINE_SCHEMA_V2, entries: [{ ruleId: "x" }] }), /Invalid baseline entry at index 0/);
    assert.throws(() => diffFindingsAgainstBaseline([], { schema: "dsaf-baseline/9", entries: [] }), /Invalid finding baseline/);

    // Runtime findings: selector replaces the snippet; host/port and message never matter; a route change is `moved`
    const rt = (url, selector, message = "m") => ({ file: url, ruleId: "dsaf/runtime-contrast", tier: "floor", selector, message });
    const d6RtBase = writeFindingBaseline([rt("http://localhost:3000/checkout", "#pay > button"), { file: "runtime", ruleId: "dsaf/runtime-focus", selector: ".nav a" }], join(d6Tmp, "rt.json"));
    assert.deepEqual(d6RtBase.entries.map((e) => e.file).sort(), ["/checkout", "runtime"]);
    const d6Rt = diffFindingsAgainstBaseline(
      [rt("http://127.0.0.1:4199/checkout/", "#pay  >  button", "reworded"), { file: "runtime", ruleId: "dsaf/runtime-focus", selector: ".nav  a" }, rt("http://127.0.0.1:4199/checkout", "#other")],
      d6RtBase
    );
    assert.equal(d6Rt.newCount, 1);
    assert.equal(d6Rt.newFindings[0].selector, "#other");
    assert.equal(d6Rt.baselinedCount, 2);
    assert.equal(diffFindingsAgainstBaseline([rt("http://x/cart", "#pay > button")], d6RtBase).movedCount, 1);

    // Column-precise hash: two findings of one rule on one line; editing the first declaration must not re-key the second
    const repoC = join(d6Tmp, "c/repo");
    mkdirSync(join(repoC, "src"), { recursive: true });
    const colCss = (first, file = "src/m.css") => writeFileSync(join(repoC, file), `.a{color:${first}; background:#0f0}\n  margin: 0; color: #abc;\n`);
    const colF = (column, file = "src/m.css", line = 1) => ({ file, line, ...(column ? { column } : {}), ruleId: "dsaf/hardcoded-color", tier: "reflex", message: "m" });
    const counts = (d) => [d.baselinedCount, d.newCount, d.resolvedCount, d.movedCount];
    colCss("#f00");
    writeFileSync(join(repoC, "src/s.css"), ".x{}\n.badge { color: #ff00aa; }\n");
    const colBase = join(d6Tmp, "col.json");
    // line 2: column 3 is the first non-blank character (the hook's "offset unknown" fallback) -> no precise hash
    const colDoc = writeFindingBaseline([colF(10), colF(27), colF(3, "src/m.css", 2), colF(10, "src/s.css", 2)], colBase, { repoRoot: repoC });
    const colM = colDoc.entries.filter((e) => e.file === "src/m.css");
    assert.deepEqual(colM.map((e) => [e.occurrence, typeof e.preciseHash]), [[0, "undefined"], [0, "string"], [1, "string"]], "precise hash only on 2+ unit lines with a real column");
    assert.equal(colM[1].snippetHash, colM[2].snippetHash);
    assert.notEqual(colM[1].preciseHash, colM[2].preciseHash);
    assert.ok(!("preciseHash" in colDoc.entries.find((e) => e.file === "src/s.css")), "a single-unit line needs no precise hash");
    const colLegacyDoc = { ...colDoc, entries: colDoc.entries.map(({ preciseHash, ...e }) => e) }; // what 0.19.0-alpha.1 and older wrote
    const colCur = [colF(10), colF(27), colF(3, "src/m.css", 2)];
    assert.deepEqual(counts(diffFindingsAgainstBaseline(colCur, colDoc, { repoRoot: repoC })), [3, 0, 1, 0]);
    colCss("#00f");
    const colEdit = diffFindingsAgainstBaseline(colCur, colDoc, { repoRoot: repoC });
    assert.deepEqual(counts(colEdit), [2, 1, 2, 0], "edited declaration: 1 new + 1 resolved (+ the removed s.css entry); its line neighbour stays baselined");
    assert.equal(colEdit.newFindings[0].column, 10);
    assert.deepEqual(counts(diffFindingsAgainstBaseline(colCur, colLegacyDoc, { repoRoot: repoC })), [1, 2, 3, 0], "a baseline without precise hashes matches by line hash, as before");
    assert.deepEqual(counts(diffFindingsAgainstBaseline(colCur.map(({ column, ...f }) => f), colDoc, { repoRoot: repoC })), [1, 2, 3, 0], "findings without a column match by line hash");
    assert.throws(() => writeFindingBaseline(colCur, colBase, { repoRoot: repoC }), /Refusing to grow finding baseline .*1 finding\(s\)/, "ratchet counts the one re-keyed finding");
    assert.equal(writeFindingBaseline(colEdit.baselinedFindings, join(d6Tmp, "col-pruned.json"), { repoRoot: repoC }).entries.length, 2, "prune keeps the neighbour");
    // renamed file + the same edit: the neighbour is found by its precise hash under the new path -> moved
    colCss("#00f", "src/n.css");
    assert.deepEqual(counts(diffFindingsAgainstBaseline([colF(10, "src/n.css"), colF(27, "src/n.css")], colDoc, { repoRoot: repoC })), [1, 1, 3, 1]);
    // unchanged code: old-format and new-format baselines, with and without columns, all give 0 new
    colCss("#f00");
    for (const doc of [colDoc, colLegacyDoc]) {
      for (const cur of [colCur, colCur.map(({ column, ...f }) => f)]) assert.deepEqual(counts(diffFindingsAgainstBaseline(cur, doc, { repoRoot: repoC })), [3, 0, 1, 0]);
    }

    // Round 1 audit regressions: profile/ruleSet forwarded on CLI --write-baseline/--finding-baseline & --ratchet-tolerance rejected outside scorecard diff
    const r1BaseIn = join(d6Tmp, "r1-findings.json");
    const r1BaseOut = join(d6Tmp, "r1-base.json");
    writeFileSync(r1BaseIn, JSON.stringify({ schema: "dsaf-audit/1", profile: "wcag22-aa", ruleSet: "2026.12", ciFindings: colCur }));
    const r1DiffSelf = fileURLToPath(import.meta.url);
    assert.equal(
      spawnSync(process.execPath, [r1DiffSelf, "--write-baseline", r1BaseOut, "--findings", r1BaseIn, "--profile", "strict", "--rule-set", "2026.12", "--json"], { encoding: "utf8" }).status,
      0
    );
    const r1Written = JSON.parse(readFileSync(r1BaseOut, "utf8"));
    assert.equal(r1Written.profile, "strict");
    assert.equal(r1Written.ruleSet, "2026.12");
    assert.equal(
      spawnSync(process.execPath, [r1DiffSelf, "--finding-baseline", r1BaseOut, "--findings", r1BaseIn, "--ratchet-tolerance", "1"], { encoding: "utf8" }).status,
      2,
      "--ratchet-tolerance in finding-baseline mode must exit 2"
    );
    assert.equal(
      spawnSync(process.execPath, [r1DiffSelf, "--write-baseline", join(d6Tmp, "badp.json"), "--findings", r1BaseIn, "--profile", "BOGUS_PROF"], { encoding: "utf8" }).status,
      2,
      "--profile BOGUS_PROF with --findings must exit 2"
    );
    assert.equal(
      spawnSync(process.execPath, [r1DiffSelf, "write", d6Tmp, "--findings", r1BaseIn, "--rule-set", "BAD_VER", "--out", join(d6Tmp, "badrs.json")], { encoding: "utf8" }).status,
      2,
      "--rule-set BAD_VER with --findings must exit 2"
    );

    // Round 4 security regressions: --write-baseline enforces repo containment before reading existing baseline and fallback root on array inputs
    const r4SecRepo = join(d6Tmp, "r4-sec-repo");
    const r4SecOut = join(d6Tmp, "r4-sec-outside");
    mkdirSync(r4SecRepo, { recursive: true });
    mkdirSync(r4SecOut, { recursive: true });
    const r4ExtBase = join(r4SecOut, "secret-base.json");
    writeFileSync(r4ExtBase, JSON.stringify({ schema: BASELINE_SCHEMA_V2, version: 2, entries: [{ ruleId: "dsaf/secret-leak", file: "secret.css", tier: "floor", snippetHash: "abcd", occurrence: 1 }] }));
    writeFileSync(join(r4SecRepo, "arr-findings.json"), JSON.stringify([{ ruleId: "dsaf/hardcoded-color", file: "a.css", line: 1, tier: "reflex", prop: "color", value: "#ff0000" }]));
    let r4SymMade = true;
    try {
      symlinkSync(r4SecOut, join(r4SecRepo, "sym"));
    } catch {
      r4SymMade = false;
    }
    if (r4SymMade) {
      assert.throws(
        () => writeFindingBaseline([{ ruleId: "dsaf/new-secret", file: "a.css", line: 1 }], join(r4SecRepo, "sym/secret-base.json"), { repoRoot: r4SecRepo }),
        (err) => !String(err.message || "").includes("dsaf/new-secret") && /escapes|symlink/i.test(String(err.message || ""))
      );
      const r4CliRej = spawnSync(
        process.execPath,
        [r1DiffSelf, "--write-baseline", join(r4SecRepo, "sym/pwn.json"), "--findings", join(r4SecRepo, "arr-findings.json")],
        { encoding: "utf8" }
      );
      assert.equal(r4CliRej.status, 2, "--write-baseline via symlink on array findings without --repo-root must exit 2");
      assert.equal(existsSync(join(r4SecOut, "pwn.json")), false);
    }

    // R8-SEC-M1: loadSource must NEVER read host files when repoRoot is omitted (line-hash oracle defense)
    {
      const hostSecret = join(d6Tmp, "host-secret.css");
      writeFileSync(hostSecret, ".secret-class { color: #123456; }\n");
      const noRootBase = writeFindingBaseline(
        [{ ruleId: "dsaf/hardcoded-color", tier: "reflex", file: hostSecret, line: 1, value: "fallback-val" }],
        join(r4SecRepo, "no-root-base.json")
      );
      const expectedFallbackHash = createHash("sha256").update("fallback-val").digest("hex").slice(0, 16);
      assert.equal(noRootBase.entries[0].snippetHash, expectedFallbackHash, "R8-SEC-M1: buildV2Records without repoRoot must not read host files");

      // R9-SEC-M1: Untrusted parsedFindings.target must not supply repoRoot or outGuardRoot on CLI when --repo-root/--target omitted
      const victimDir = join(d6Tmp, "r9-victim");
      const attackerDir = join(d6Tmp, "r9-attacker");
      mkdirSync(victimDir, { recursive: true });
      mkdirSync(attackerDir, { recursive: true });
      writeFileSync(join(victimDir, "secret.css"), ".victim-token { color: #abcdef; }\n");
      const poisonFindings = join(attackerDir, "findings.json");
      writeFileSync(
        poisonFindings,
        JSON.stringify({
          target: victimDir,
          findings: [{ ruleId: "dsaf/hardcoded-color", tier: "reflex", file: "secret.css", line: 1, value: "fallback-nonmatching" }],
        })
      );
      const cliNoRootRes = spawnSync(
        process.execPath,
        [r1DiffSelf, "--write-baseline", join(attackerDir, "b1.json"), "--findings", poisonFindings, "--json"],
        { encoding: "utf8" }
      );
      assert.equal(cliNoRootRes.status, 0, `R9-SEC-M1: ${cliNoRootRes.stderr}`);
      const cliNoRootDoc = JSON.parse(cliNoRootRes.stdout);
      const expectedNonMatching = createHash("sha256").update("fallback-nonmatching").digest("hex").slice(0, 16);
      assert.equal(cliNoRootDoc.entries[0].snippetHash, expectedNonMatching, "R9-SEC-M1: untrusted findings.target must not be used as repoRoot");
    }

    // R8-SEC-M2: Markdown renderers must escape HTML/links/@mentions/backticks in prose/notes/reasons
    {
      const injScoreDiffMd = renderDiffMarkdown({
        type: "system",
        baselineTotal: "10 <img src=x>",
        currentTotal: "9 [pwn](https://evil)",
        baselineGrade: "L1 @team",
        currentGrade: "L1 `code`",
        majorMismatch: false,
        improvements: [],
        regressions: [{ id: "DS01", pre: "2", post: "1", delta: -1, volatility: "FIXED", reason: "<script> [x](u) @ops `cmd`" }],
      });
      assert.doesNotMatch(injScoreDiffMd, /<img|<script>|\[pwn\]|\[x\]|@team|@ops|`cmd`/, "R8-SEC-M2: renderDiffMarkdown must prose-escape untrusted cells and reasons");

      const injBaseDiffMd = renderBaselineDiffMarkdown({
        passed: false,
        totalCurrent: 1,
        baselinedCount: 0,
        baselinedByTier: { floor: 0, reflex: 0, finish: 0 },
        movedCount: 0,
        newCount: 1,
        resolvedCount: 0,
        notice: "notice <svg/onload=1> [lnk](https://evil) @admin `code`",
        newFindings: [{ tier: "reflex", ruleId: "dsaf/hardcoded-color", file: "a.css", message: "bad <img src=x> [e](https://evil) @sec `hex`" }],
        resolvedBaselineEntries: [],
      });
      assert.doesNotMatch(injBaseDiffMd, /<svg|<img|\[lnk\]|\[e\]|@admin|@sec|`code`|`hex`/, "R8-SEC-M2: renderBaselineDiffMarkdown must prose-escape notice and message");

      // R18-ENG-L2: empty/whitespace --ratchet-tolerance must exit 2 instead of coercing to 0
      const emptyTolBase = join(d6Tmp, "empty-tol-base.json");
      const emptyTolCurr = join(d6Tmp, "empty-tol-curr.json");
      writeFileSync(emptyTolBase, JSON.stringify({ phase: "before", profile: "strict", totalScore: 90, pillars: [] }));
      writeFileSync(emptyTolCurr, JSON.stringify({ phase: "before", profile: "strict", totalScore: 90, pillars: [] }));
      for (const badTol of ["", "   "]) {
        const emptyTolRes = spawnSync(
          process.execPath,
          [r1DiffSelf, "--baseline", emptyTolBase, "--current", emptyTolCurr, "--ratchet-tolerance", badTol],
          { encoding: "utf8" }
        );
        assert.equal(emptyTolRes.status, 2, `R18-ENG-L2: --ratchet-tolerance ${JSON.stringify(badTol)} must exit 2`);
      }

      // R19-ENG-L3 + R19-SEC-L2: invalid/empty/nonexistent --repo-root exits 2 and >20 MB JSON files are rejected cleanly
      const r19FindingsPath = join(d6Tmp, "r19-findings.json");
      const r19BaselinePath = join(d6Tmp, "r19-baseline.json");
      writeFileSync(r19FindingsPath, JSON.stringify({ findings: [] }));
      for (const badRoot of ["", "   ", join(d6Tmp, "missing-repo-dir")]) {
        const badRootRes = spawnSync(
          process.execPath,
          [r1DiffSelf, "--write-baseline", r19BaselinePath, "--findings", r19FindingsPath, "--repo-root", badRoot],
          { encoding: "utf8" }
        );
        assert.equal(badRootRes.status, 2, `R19-ENG-L3: --repo-root ${JSON.stringify(badRoot)} must exit 2`);
      }
      const hugeJsonPath = join(d6Tmp, "r19-huge.json");
      writeFileSync(hugeJsonPath, `{"pad":"${"x".repeat(20_050_000)}"}`);
      assert.throws(
        () => loadScores(hugeJsonPath),
        /20 MB safety limit/i,
        "R19-SEC-L2: >20 MB scorecard must throw safety limit error"
      );
      assert.throws(
        () => readJsonFileStrict(hugeJsonPath, "--findings"),
        /20 MB safety limit/i,
        "R19-SEC-L2: >20 MB findings JSON must throw safety limit error"
      );

      // R20-ENG-L2: write without --findings validates --repo-root before spawning audit-pipeline
      const r20BadRepoDir = join(d6Tmp, "r20-bad-repo-empty");
      mkdirSync(r20BadRepoDir, { recursive: true });
      const r20BadRepoRes = spawnSync(
        process.execPath,
        [r1DiffSelf, "write", r20BadRepoDir, "--out", join(d6Tmp, "r20-out.json"), "--repo-root", join(d6Tmp, "missing-repo-root")],
        { encoding: "utf8" }
      );
      assert.equal(r20BadRepoRes.status, 2, "R20-ENG-L2: invalid --repo-root must exit 2 before running pipeline");
    }
  } finally {
    rmSync(d6Tmp, { recursive: true, force: true });
  }

  console.log("AUDIT_DIFF_SELF_TEST_PASSED (improvements + regression lock + override log + churn-proof baseline + sha256 receipts + ratchet)");
  return 0;
}

function assertReadableRegularFile(rawPath, flagName) {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed || trimmed.startsWith("--") || trimmed === "-h") {
    throw new Error(`Invalid ${flagName} path: ${JSON.stringify(rawPath)}`);
  }
  const abs = resolve(trimmed);
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    throw new Error(`${flagName} file not found: ${abs}`);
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

function main() {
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
    if (values["self-test"]) process.exit(runSelfTest());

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
        console.error(`Error: unexpected positional argument '${positionals[0]}'. Use 'write [target-dir]', 'prune [target-dir]' or named flags.`);
        process.exit(2);
      }
      if (positionals.length > 2) {
        console.error(`Error: unexpected extra positional argument '${positionals[2]}'.`);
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
        console.error(`Error: invalid target directory '${rawTarget}'.`);
        process.exit(2);
      }
      const absTarget = resolve(trimmedTarget);
      if (!existsSync(absTarget) || !statSync(absTarget).isDirectory()) {
        console.error(`Error: target directory not found: ${absTarget}`);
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
      } else {
        const pipelineScript = join(dirname(fileURLToPath(import.meta.url)), "audit-pipeline.mjs");
        const pipeArgs = [pipelineScript, absTarget, "--json", "--max-findings-in-summary", "0"]; // a baseline needs every finding, not the capped summary
        if (values.scope !== undefined) {
          const sTrim = String(values.scope || "").trim();
          if (!sTrim || sTrim.startsWith("--") || sTrim === "-h") {
            console.error(`Error: invalid --scope '${values.scope}'.`);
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
        if (pipeRes.status !== 0 && pipeRes.status !== 1) {
          throw Object.assign(new Error(`audit-pipeline failed: ${(pipeRes.stderr || pipeRes.stdout || `exit ${pipeRes.status}`).trim()}`), {
            exitCode: pipeRes.status === 3 ? 3 : 2,
          });
        }
        try {
          findingsInput = JSON.parse(pipeRes.stdout || "");
        } catch (err) {
          throw Object.assign(new Error(`audit-pipeline returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`), { exitCode: 3 });
        }
      }

      const resolvedProfile = values.profile !== undefined ? values.profile : findingsInput?.profile;
      const resolvedRuleSet = values["rule-set"] !== undefined ? values["rule-set"] : findingsInput?.ruleSet;
      if (isPrune) {
        // Keep only entries that still match a current finding (moved ones get their new path); always rewritten as v2.
        const pDiff = diffFindingsAgainstBaseline(findingsInput, pruneDoc, {
          repoRoot,
          warnMismatch: false,
          profile: resolvedProfile,
          ruleSet: resolvedRuleSet,
        }); // prune rewrites it
        const prunedDoc = writeFindingBaseline(pDiff.baselinedFindings, outRaw, {
          repoRoot,
          rootDir: absTarget,
          outLabel: outFlag,
          allowIncrease: true, // kept findings are a subset of the old baseline by construction
          profile: resolvedProfile,
          ruleSet: resolvedRuleSet,
        });
        const result = {
          schema: "dsaf-baseline-prune/1",
          prunedCount: pDiff.resolvedCount,
          keptCount: prunedDoc.entries.length,
          movedCount: pDiff.movedCount,
          notBaselinedCount: pDiff.newCount,
          prunedEntries: pDiff.resolvedBaselineEntries,
          baseline: prunedDoc,
        };
        if (values.json) {
          process.stdout.write(JSON.stringify(result, null, 2) + "\n");
        } else {
          console.log(
            `[audit-diff] Pruned ${result.prunedCount} resolved entr${result.prunedCount === 1 ? "y" : "ies"}; kept ${result.keptCount} (${result.movedCount} moved) in ${resolve(outRaw)} (schema: ${prunedDoc.schema}).` +
              (result.notBaselinedCount > 0 ? ` ${result.notBaselinedCount} current finding(s) are not in the baseline and were not added.` : "")
          );
        }
        return exitAfterStdoutFlush(0);
      }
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
      const repoRoot = resolveOptionalRepoRoot(values["repo-root"] ?? values.target);
      const outGuardRoot = repoRoot || findGitRoot(dirname(absFindings)) || dirname(absFindings);
      const baselineDoc = writeFindingBaseline(parsedFindings, values["write-baseline"], {
        repoRoot,
        rootDir: outGuardRoot,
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
      const repoRoot = resolveOptionalRepoRoot(values["repo-root"] ?? values.target);
      const outGuardRoot = repoRoot || findGitRoot(dirname(absFindings)) || dirname(absFindings);
      if (values.out !== undefined) {
        assertWritableOutputFile(values.out, "--out", { rootDir: outGuardRoot });
      }
      const bDiff = diffFindingsAgainstBaseline(parsedFindings, parsedBaseline, {
        repoRoot,
        crossOsRatchet: Boolean(values["cross-os-ratchet"]),
        profile: values.profile !== undefined ? values.profile : parsedFindings?.profile,
        ruleSet: values["rule-set"] !== undefined ? values["rule-set"] : parsedFindings?.ruleSet,
      });
      const rendered = values.json ? JSON.stringify(bDiff, null, 2) + "\n" : renderBaselineDiffMarkdown(bDiff);
      if (values.out) {
        writeValidatedOutputFile(values.out, rendered, { label: "--out", rootDir: outGuardRoot });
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
      console.error(`Error: invalid --phase '${values.phase}'. Expected before|after_track_a|after_track_b.`);
      process.exit(2);
    }
    if (!values.baseline && !values.current && process.env.DSAF_CLI_COMMAND === "baseline") {
      const msg = "Baseline command requires a subcommand ('write' or 'prune') or '--write-baseline' / '--finding-baseline'. Usage: dsaf baseline write [dir] [--out <file>] | dsaf baseline prune [dir] --finding-baseline <file>.";
      if (values.json) {
        console.log(JSON.stringify({ schema: "dsaf-error/1", error: { code: "invalid_args", message: msg, exitCode: 2 } }, null, 2));
      }
      console.error(`Error: ${msg}`);
      process.exit(2);
    }
    if (!values.baseline || !values.baseline.trim() || !values.current || !values.current.trim()) {
      console.error("Error: non-empty --baseline and --current are required.");
      process.exit(2);
    }
    const assertReadableScoreFile = (rawPath, flagName) => {
      const abs = resolve(rawPath);
      if (!existsSync(abs) || !statSync(abs).isFile()) {
        console.error(`Error: ${flagName} file not found: ${abs}`);
        process.exit(2);
      }
      return abs;
    };
    const absBaseline = assertReadableScoreFile(values.baseline, "--baseline");
    const absCurrent = assertReadableScoreFile(values.current, "--current");
    const scGuardRoot = findGitRoot(dirname(absCurrent)) || findGitRoot(dirname(absBaseline)) || dirname(absCurrent);
    if (values.out !== undefined) {
      try {
        assertWritableOutputFile(values.out, "--out", { rootDir: scGuardRoot });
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
        console.error(`Error: invalid --ratchet-tolerance '${values["ratchet-tolerance"]}'. Expected non-negative number.`);
        process.exit(2);
      }
    }
    const diff = diffScorecards(loadScores(absBaseline), loadScores(absCurrent), cleanPhase, {
      ratchetTolerance: ratchetToleranceVal,
      crossOsRatchet: Boolean(values["cross-os-ratchet"]),
    });
    const output = values.json ? JSON.stringify(diff, null, 2) + "\n" : renderDiffMarkdown(diff);
    if (values.out) {
      writeValidatedOutputFile(values.out, output, { label: "--out", rootDir: scGuardRoot });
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

if (isDirectCliEntry(import.meta.url)) main();
