#!/usr/bin/env node
/**
 * DSAF — Deterministic Weighted Scorecard Calculator & Validator (Node ESM).
 * Zero external dependencies. Supports three audit types under schema `dsaf-scores/2`:
 * - `usability` (U01..U18, 6 pillars, Hard Floor)
 * - `visual`    (V01..V11, 6 pillars, Hard Floor)
 * - `system`    (DS01..DS12, 4 pillars, 3-band prose cap <= 40%, Maturity L0-L5, FIXED/DYNAMIC)
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { errorExitCode, escMdProseCell, escMdProseInline, formatMdCodeSpan, isBoilerplateReason, isDirectCliEntry, RULE_CATALOG } from "./ci-report.mjs";
import { escCtl, safeErr } from "./term-safe.mjs";
import { cliUsage } from "./command-manifest.mjs";
import { DSAF_VERSION } from "./version.mjs";
import { decodeSourceBytes, deterministicNowIso } from "./lib/fs-safe.mjs";

export const ENGINE_VERSION = DSAF_VERSION;

const USABILITY_PILLARS = [
  ["P1", "Onboarding & Value Clarity", ["U01", "U02", "U03"]],
  ["P2", "IA, Navigation & Mental Model", ["U04", "U05", "U06"]],
  ["P3", "Efficiency & Laws of UX", ["U07", "U08", "U09"]],
  ["P4", "Feedback, Errors & Recovery", ["U10", "U11", "U12", "U13"]],
  ["P5", "Consistency, Content & Trust", ["U14", "U15", "U16", "U17"]],
  ["P6", "WCAG 2.2 AA Accessibility (Hard Floor)", ["U18"]],
];

const VISUAL_PILLARS = [
  ["P1", "Hierarchy & 3-Second Focal Clarity", ["V01", "V02"]],
  ["P2", "Typography & Reading Rhythm", ["V03"]],
  ["P3", "Color & WCAG (Hard Floor)", ["V04", "V05"]],
  ["P4", "Grid, Spacing & Alignment", ["V06", "V07"]],
  ["P5", "Brand Craft, Anti-Slop & Motion", ["V08", "V09"]],
  ["P6", "3-Tier Design System & Resilience", ["V10", "V11"]],
];

const SYSTEM_PILLARS = [
  ["P1", "Foundations & Token Architecture", ["DS01", "DS02", "DS03"]],
  ["P2", "Component Architecture & Accessibility", ["DS04", "DS05", "DS06"]],
  ["P3", "Product Conformance & Drift", ["DS07", "DS08", "DS09"]],
  ["P4", "Governance, DX & AI Readiness", ["DS10", "DS11", "DS12"]],
];

const SYSTEM_VOLATILITY = {
  DS01: "FIXED",
  DS02: "DYNAMIC",
  DS03: "DYNAMIC",
  DS04: "FIXED",
  DS05: "FIXED",
  DS06: "FIXED",
  DS07: "FIXED",
  DS08: "FIXED",
  DS09: "FIXED",
  DS10: "FIXED",
  DS11: "FIXED",
  DS12: "DYNAMIC",
};

const SYSTEM_CHECK_TYPE = {
  DS01: "AUTO",
  DS02: "AUTO",
  DS03: "AUTO",
  DS04: "AUTO",
  DS05: "AUTO",
  DS06: "AUTO",
  DS07: "AUTO",
  DS08: "AUTO",
  DS09: "AUTO+MANUAL",
  DS10: "AUTO",
  DS11: "AUTO+MANUAL",
  DS12: "AUTO",
};

const WEIGHT_PRESETS = {
  usability: {
    dev_b2b: { P1: 10, P2: 20, P3: 25, P4: 20, P5: 10, P6: 15 },
    consumer_mobile: { P1: 20, P2: 15, P3: 20, P4: 15, P5: 15, P6: 15 },
    commerce_forms: { P1: 15, P2: 15, P3: 20, P4: 25, P5: 10, P6: 15 },
    content_docs: { P1: 15, P2: 25, P3: 15, P4: 10, P5: 20, P6: 15 },
    balanced: { P1: 15, P2: 18, P3: 20, P4: 18, P5: 14, P6: 15 },
  },
  visual: {
    dev_b2b: { P1: 20, P2: 20, P3: 18, P4: 20, P5: 10, P6: 12 },
    consumer_brand: { P1: 20, P2: 15, P3: 18, P4: 17, P5: 20, P6: 10 },
    content_docs: { P1: 18, P2: 27, P3: 18, P4: 15, P5: 10, P6: 12 },
    balanced: { P1: 18, P2: 18, P3: 18, P4: 18, P5: 14, P6: 14 },
  },
  system: {
    ds_core: { P1: 30, P2: 30, P3: 20, P4: 20 },
    product_conformance: { P1: 20, P2: 25, P3: 35, P4: 20 },
    balanced: { P1: 25, P2: 25, P3: 25, P4: 25 },
  },
};

const ALLOWED_SEVERITIES = new Set(["blocker", "major", "moderate", "minor"]);

const BOILERPLATE_NA_REASON_EXTRA_RE =
  /^(?:not\s+applicable|out\s+of\s+scope|skipped|deferred|excluded|same\s+as\s+above|see\s+above|pending\s+review|not\s+tested|untested)\.?$/i;

const BOILERPLATE_NA_IDENTITY_RE =
  /^(?:na|n\/a|none|nil|null|undefined|unknown|tbd|tba|todo|fixme|pending|placeholder|owner|verifiedby|verified\s*by|verifier|self|me|auto|other|misc|temp|temporary|test|testing|ok|okay|same|[-–—.?]+)$/i;

function isBoilerplateNaReason(reason) {
  if (isBoilerplateReason(reason)) return true;
  return BOILERPLATE_NA_REASON_EXTRA_RE.test(String(reason || "").trim());
}

function isValidNaIdentity(val) {
  if (typeof val !== "string") return false;
  const trimmed = val.trim();
  if (trimmed.length < 2) return false;
  if (BOILERPLATE_NA_IDENTITY_RE.test(trimmed)) return false;
  return /[A-Za-z0-9\p{L}]/u.test(trimmed);
}

function parseNaJustifications(raw, validIds) {
  const map = Object.create(null);
  const out = {};
  if (raw === undefined || raw === null) return { map, out };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ScorecardError("'na_justifications' must be an object mapping criterion IDs to { reason, owner, verifiedBy, coversRemainderOnly? }.");
  }
  const validSet = new Set(validIds);
  for (const [rawCid, entry] of Object.entries(raw)) {
    const cid = String(rawCid).trim();
    if (!cid || !validSet.has(cid)) {
      throw new ScorecardError(`'na_justifications' contains unknown criterion ID '${cid}'.`);
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new ScorecardError(`na_justifications.${cid} must be an object with { reason, owner, verifiedBy, coversRemainderOnly? }.`);
    }
    if (typeof entry.reason !== "string" || !entry.reason.trim()) {
      throw new ScorecardError(`na_justifications.${cid}.reason must be a non-empty string.`);
    }
    if (entry.owner !== undefined && entry.owner !== null && typeof entry.owner !== "string") {
      throw new ScorecardError(`na_justifications.${cid}.owner must be a string.`);
    }
    if (entry.verifiedBy !== undefined && entry.verifiedBy !== null && typeof entry.verifiedBy !== "string") {
      throw new ScorecardError(`na_justifications.${cid}.verifiedBy must be a string.`);
    }
    if (
      entry.coversRemainderOnly !== undefined &&
      entry.coversRemainderOnly !== null &&
      typeof entry.coversRemainderOnly !== "boolean"
    ) {
      throw new ScorecardError(`na_justifications.${cid}.coversRemainderOnly must be a boolean.`);
    }
    const normalized = {
      reason: entry.reason.trim(),
      owner: typeof entry.owner === "string" ? entry.owner.trim() : "",
      verifiedBy: typeof entry.verifiedBy === "string" ? entry.verifiedBy.trim() : "",
      ...(typeof entry.coversRemainderOnly === "boolean" ? { coversRemainderOnly: entry.coversRemainderOnly } : {}),
    };
    map[cid] = normalized;
    out[cid] = { ...normalized };
  }
  return { map, out };
}

function evaluateNaOwnership(mergedScores, validIds, naMap, strictNa) {
  const warnings = [];
  for (const cid of validIds) {
    const naPhases = [];
    for (const phaseName of ["before", "after_track_a", "after_track_b"]) {
      const entry = mergedScores[phaseName]?.[cid];
      if (entry && entry.score === "N/A") naPhases.push(phaseName);
    }
    if (naPhases.length === 0) continue;

    const firstPhase = naPhases[0];
    const firstEntry = mergedScores[firstPhase][cid];
    const just = naMap[cid] || null;
    const missing = [];
    if (!just) {
      if (isBoilerplateNaReason(firstEntry.reason)) missing.push("reason");
      missing.push("owner", "verifiedBy");
    } else {
      if (isBoilerplateNaReason(just.reason)) missing.push("reason");
      if (!isValidNaIdentity(just.owner)) missing.push("owner");
      if (!isValidNaIdentity(just.verifiedBy)) missing.push("verifiedBy");
    }

    if (missing.length > 0) {
      const msg = `${firstPhase}.${cid} is 'N/A' without non-boilerplate FR5 ownership metadata in na_justifications.${cid} { reason, owner, verifiedBy } (missing/boilerplate: ${missing.join(", ")}).`;
      if (strictNa) {
        throw Object.assign(new ScorecardError(msg), { code: "STRICT_NA_UNOWNED" });
      }
      warnings.push({
        criterion: cid,
        phase: firstPhase,
        phases: naPhases,
        missing,
        message: msg,
      });
    }
  }
  return warnings;
}

export class ScorecardError extends Error {}

export function getSchema(auditType) {
  if (auditType === "usability") return { pillars: USABILITY_PILLARS, presets: WEIGHT_PRESETS.usability };
  if (auditType === "visual") return { pillars: VISUAL_PILLARS, presets: WEIGHT_PRESETS.visual };
  if (auditType === "system") return { pillars: SYSTEM_PILLARS, presets: WEIGHT_PRESETS.system };
  throw new ScorecardError(`Invalid audit type '${auditType}'. Expected 'usability', 'visual', or 'system'.`);
}

function resolveWeights(pillars, presets, profile, customWeights) {
  const hasCustom = customWeights !== undefined && customWeights !== null;
  if (hasCustom) {
    if (typeof customWeights !== "object" || Array.isArray(customWeights)) {
      throw new ScorecardError("custom_weights must be an object mapping pillar IDs to numbers.");
    }
    for (const [k, v] of Object.entries(customWeights)) {
      if (typeof v !== "number" || !Number.isFinite(v)) {
        throw new ScorecardError(`Custom weight for '${k}' must be a finite number; got ${JSON.stringify(v)}.`);
      }
    }
  }
  if (profile !== undefined && profile !== null) {
    if (typeof profile !== "string" || !profile.trim()) {
      throw new ScorecardError("Invalid profile: expected a non-empty string.");
    }
  }
  const trimmedProfile = typeof profile === "string" ? profile.trim() : "";
  const name = hasCustom ? trimmedProfile || "custom" : trimmedProfile || "balanced";
  const hasPreset = !customWeights && Object.prototype.hasOwnProperty.call(presets, name);
  const normZero = (v) => (typeof v === "number" && v === 0 ? 0 : v);
  const weights = customWeights
    ? Object.fromEntries(Object.entries(customWeights).map(([k, v]) => [k, normZero(v)]))
    : hasPreset
    ? { ...presets[name] }
    : {};
  if (!customWeights && !hasPreset) {
    throw new ScorecardError(`Unknown weight profile '${name}'. Available: ${Object.keys(presets).sort().join(", ")}`);
  }
  const expected = new Set(pillars.map(([pid]) => pid));
  const actual = new Set(Object.keys(weights));
  if (expected.size !== actual.size || [...expected].some((k) => !actual.has(k))) {
    throw new ScorecardError(`Weights must define exact pillars ${[...expected].join(", ")}; got ${[...actual].join(", ")}`);
  }
  const sum = Object.values(weights).reduce((a, b) => a + b, 0);
  if (Math.abs(sum - 100) > 1e-6) throw new ScorecardError(`Pillar weights must sum strictly to 100; got ${sum}`);
  if (Object.values(weights).some((v) => !Number.isFinite(v) || v < 0)) throw new ScorecardError("Pillar weights must be non-negative numbers.");
  // custom_weights under a preset's name: report "custom" unless the weights equal that preset, so the label never
  // claims preset weights that were not used (audit-diff compares profile names).
  if (hasCustom && Object.prototype.hasOwnProperty.call(presets, name)) {
    const preset = presets[name];
    const samePreset = [...expected].every((k) => Math.abs(weights[k] - preset[k]) <= 1e-6);
    if (!samePreset) return { profileName: "custom", weights };
  }
  return { profileName: name, weights };
}

function parseFindingSeverities(raw) {
  if (raw == null) return Object.create(null);
  if (typeof raw !== "object" || Array.isArray(raw)) throw new ScorecardError("'finding_severities' must map Finding ID -> severity.");
  const out = Object.create(null);
  for (const [fid, sev] of Object.entries(raw)) {
    const id = String(fid).trim();
    if (!id) throw new ScorecardError("Finding IDs in 'finding_severities' must be non-empty.");
    if (typeof sev !== "string") {
      throw new ScorecardError(`Invalid severity for ${id}: expected string, got ${JSON.stringify(sev)}.`);
    }
    const s = sev.trim().toLowerCase();
    if (!ALLOWED_SEVERITIES.has(s)) throw new ScorecardError(`Invalid severity '${sev}' for ${id}.`);
    out[id] = s;
  }
  return out;
}

function validateBands(phaseName, cid, bands, score) {
  if (bands == null) return null;
  if (typeof bands !== "object" || Array.isArray(bands)) throw new ScorecardError(`${phaseName}.${cid}.bands must be an object.`);
  const rawProse = bands.prose ?? 0;
  const rawArt = bands.artifacts ?? 0;
  const rawVer = bands.verification ?? 0;
  if (typeof rawProse !== "number" || typeof rawArt !== "number" || typeof rawVer !== "number") {
    throw new ScorecardError(`${phaseName}.${cid}.bands values must be numbers.`);
  }
  if (!Number.isFinite(rawProse) || !Number.isFinite(rawArt) || !Number.isFinite(rawVer)) {
    throw new ScorecardError(`${phaseName}.${cid}.bands values must be finite numbers.`);
  }
  if (rawProse < 0 || rawProse > 40 || rawArt < 0 || rawArt > 40 || rawVer < 0 || rawVer > 20) {
    throw new ScorecardError(`${phaseName}.${cid}.bands out of bounds (prose<=40, artifacts<=40, verification<=20).`);
  }
  if (score === 2 && rawArt === 0 && rawVer === 0) {
    throw new ScorecardError(`${phaseName}.${cid} has score 2 from prose alone (artifacts=0, verification=0). 3-band cap restricts prose-only evidence to <= 1.`);
  }
  const normZero = (v) => (typeof v === "number" && v === 0 ? 0 : v);
  return { prose: normZero(rawProse), artifacts: normZero(rawArt), verification: normZero(rawVer) };
}

function validateCriterionSeverityConstraints(phaseName, cid, score, findings, secondary, findingSeverities, phaseBlockerIds) {
  if (score === "N/A") return;
  const effectiveSeverity = (fid) =>
    phaseBlockerIds && phaseBlockerIds.has(fid) ? "blocker" : findingSeverities[fid];
  if (score === 2) {
    const disqualifyingHits = findings.filter((fid) =>
      ["blocker", "major", "moderate"].includes(effectiveSeverity(fid))
    );
    if (disqualifyingHits.length > 0) {
      throw new ScorecardError(
        `${phaseName}.${cid} has score 2 (Pass) with disqualifying ${disqualifyingHits.map((fid) => `${fid}(${effectiveSeverity(fid)})`).join(", ")}.`
      );
    }
  } else if (score > 0 && !secondary) {
    const blockerHits = findings.filter((fid) => effectiveSeverity(fid) === "blocker");
    if (blockerHits.length > 0) {
      throw new ScorecardError(
        `${phaseName}.${cid} links Blocker ${blockerHits.join(", ")} with score ${score} (> 0) without 'secondary_impact: true'.`
      );
    }
  }
}

function validatePhaseScores(auditType, phaseName, scores, validIds, findingSeverities, requireAll, phaseBlockerIds = null, naMap = null) {
  if (!scores || typeof scores !== "object" || Array.isArray(scores)) {
    throw new ScorecardError(`Phase '${phaseName}' must be a criterion score object.`);
  }
  const validSet = new Set(validIds);
  const unknown = Object.keys(scores).filter((k) => !validSet.has(k));
  if (unknown.length > 0) throw new ScorecardError(`Phase '${phaseName}' contains unknown criterion IDs: ${unknown.join(", ")}`);
  if (requireAll) {
    const missing = validIds.filter((k) => !(k in scores));
    if (missing.length > 0) throw new ScorecardError(`Phase '${phaseName}' is missing criteria: ${missing.join(", ")}`);
  }

  const normalized = {};
  for (const [cid, entry] of Object.entries(scores)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || !("score" in entry)) {
      throw new ScorecardError(`${phaseName}.${cid} must be an object with 'score'.`);
    }
    const raw = entry.score;
    let volatility =
      auditType === "system" && SYSTEM_VOLATILITY[cid]
        ? SYSTEM_VOLATILITY[cid]
        : SYSTEM_VOLATILITY[cid] || "FIXED";
    if (entry.volatility !== undefined && entry.volatility !== null) {
      if (typeof entry.volatility !== "string") {
        throw new ScorecardError(`${phaseName}.${cid}.volatility must be 'FIXED' or 'DYNAMIC'; got ${JSON.stringify(entry.volatility)}.`);
      }
      const normV = entry.volatility.trim().toUpperCase();
      if (normV !== "FIXED" && normV !== "DYNAMIC") {
        throw new ScorecardError(`${phaseName}.${cid}.volatility must be 'FIXED' or 'DYNAMIC'; got ${JSON.stringify(entry.volatility)}.`);
      }
      if (!(auditType === "system" && SYSTEM_VOLATILITY[cid])) volatility = normV;
    }
    let checkType = auditType === "system" ? SYSTEM_CHECK_TYPE[cid] || null : null;
    if (entry.check_type !== undefined && entry.check_type !== null) {
      if (typeof entry.check_type !== "string" || !entry.check_type.trim()) {
        throw new ScorecardError(`${phaseName}.${cid}.check_type must be a non-empty string.`);
      }
      const normCt = entry.check_type.trim().toUpperCase();
      if (auditType === "system" && SYSTEM_CHECK_TYPE[cid] && normCt !== SYSTEM_CHECK_TYPE[cid]) {
        throw new ScorecardError(
          `${phaseName}.${cid}.check_type must be '${SYSTEM_CHECK_TYPE[cid]}'; got ${JSON.stringify(entry.check_type)}.`
        );
      }
      checkType = auditType === "system" ? SYSTEM_CHECK_TYPE[cid] || normCt : entry.check_type.trim();
    }
    if (typeof raw === "string" && raw.trim().toUpperCase() === "N/A") {
      if (entry.reason !== undefined && entry.reason !== null && typeof entry.reason !== "string") {
        throw new ScorecardError(`${phaseName}.${cid} is 'N/A' without a non-empty string 'reason'.`);
      }
      const inlineReason = typeof entry.reason === "string" ? entry.reason.trim() : "";
      const naJust = naMap ? naMap[cid] : null;
      const reason = inlineReason || naJust?.reason || "";
      if (!reason) {
        throw new ScorecardError(`${phaseName}.${cid} is 'N/A' without a non-empty string 'reason'.`);
      }
      normalized[cid] = {
        score: "N/A",
        findings: [],
        reason,
        secondary_impact: false,
        volatility,
        bands: null,
        check_type: checkType,
      };
      continue;
    }
    if (typeof raw === "boolean" || (raw !== 0 && raw !== 1 && raw !== 2)) {
      throw new ScorecardError(`${phaseName}.${cid} score must be 0, 1, 2, or 'N/A'; got ${JSON.stringify(raw)}`);
    }
    const rawFindings = entry.findings;
    if (!Array.isArray(rawFindings) || !rawFindings.every((x) => typeof x === "string" && x.trim().length > 0)) {
      throw new ScorecardError(`${phaseName}.${cid}.findings must be an array of non-empty strings.`);
    }
    const findings = rawFindings.map((x) => x.trim());
    if (raw < 2 && findings.length === 0) {
      throw new ScorecardError(`${phaseName}.${cid} has score ${raw} (< 2) without linked Finding IDs.`);
    }
    if (entry.secondary_impact !== undefined && typeof entry.secondary_impact !== "boolean") {
      throw new ScorecardError(`${phaseName}.${cid}.secondary_impact must be a boolean.`);
    }
    const secondary = entry.secondary_impact === true;
    const score = raw === 0 ? 0 : raw;
    if (secondary && score !== 1) {
      throw new ScorecardError(
        `${phaseName}.${cid} cannot set 'secondary_impact: true' with score ${score === 2 ? "2 (Pass)" : "0 (Fail)"}; score must be 1 (Partial).`
      );
    }
    validateCriterionSeverityConstraints(phaseName, cid, score, findings, secondary, findingSeverities, phaseBlockerIds);
    const bands = auditType === "system" ? validateBands(phaseName, cid, entry.bands, score) : null;
    if (entry.reason !== undefined && entry.reason !== null && typeof entry.reason !== "string") {
      throw new ScorecardError(`${phaseName}.${cid}.reason must be a string.`);
    }
    normalized[cid] = {
      score,
      findings,
      reason: typeof entry.reason === "string" ? entry.reason.trim() : "",
      secondary_impact: secondary,
      volatility,
      bands,
      check_type: checkType,
    };
  }
  return normalized;
}

function validateMergedSystemBands(auditType, phaseName, scores, { requireAllPositiveIfBands = false, beforeScores = null, beforeHasBands = false } = {}) {
  if (auditType !== "system") return;
  const entries = Object.entries(scores);
  if (beforeHasBands && beforeScores) {
    const droppedBands = entries
      .filter(([cid, e]) => e && e.score !== "N/A" && e.score > 0 && e.bands === null && beforeScores[cid]?.bands !== null)
      .map(([cid]) => cid);
    if (droppedBands.length > 0) {
      throw new ScorecardError(
        `Phase '${phaseName}' omits 3-band 'bands' on positive system criterion(s) that had bands in 'before': ${droppedBands.join(", ")}.`
      );
    }
    const positiveEntries = entries.filter(([, e]) => e && e.score !== "N/A" && e.score > 0);
    if (positiveEntries.length > 0 && !positiveEntries.some(([, e]) => e.bands !== null)) {
      throw new ScorecardError(
        `Phase '${phaseName}' removes all 3-band 'bands' evidence from a banded 'before' system audit (missing bands on: ${positiveEntries.map(([cid]) => cid).join(", ")}).`
      );
    }
  }
  const anyBands = entries.some(([, e]) => e && e.score !== "N/A" && e.score > 0 && e.bands !== null);
  if (!anyBands) return;
  const missingPassBands = entries
    .filter(([, e]) => e && e.score === 2 && e.bands === null)
    .map(([cid]) => cid);
  if (missingPassBands.length > 0) {
    throw new ScorecardError(
      `Phase '${phaseName}' has score 2 without 3-band 'bands' evidence on system criterion(s): ${missingPassBands.join(", ")}.`
    );
  }
  if (requireAllPositiveIfBands) {
    const missingPosBands = entries
      .filter(([, e]) => e && e.score !== "N/A" && e.score > 0 && e.bands === null)
      .map(([cid]) => cid);
    if (missingPosBands.length > 0) {
      throw new ScorecardError(
        `Phase '${phaseName}' introduces 3-band 'bands' on an audit whose 'before' phase had no bands, leaving positive criterion(s) without bands: ${missingPosBands.join(", ")}.`
      );
    }
  }
}

function validateCrossPhaseConsistency(phaseName, beforeScores, afterScores, allowedNewFindings) {
  const beforeFids = new Set(Object.values(beforeScores).flatMap((e) => e.findings));
  const afterFids = new Set(Object.values(afterScores).flatMap((e) => e.findings));
  const invented = [...afterFids].filter((fid) => !beforeFids.has(fid) && !allowedNewFindings.has(fid));
  if (invented.length > 0) {
    throw new ScorecardError(`${phaseName} cites unknown Finding ID(s) ${invented.join(", ")} absent from 'before' (and not in 'new_findings').`);
  }
  for (const fid of [...afterFids].filter((x) => beforeFids.has(x))) {
    for (const [cid, be] of Object.entries(beforeScores)) {
      if (!be.findings.includes(fid)) continue;
      const ae = afterScores[cid];
      if (ae.score !== "N/A" && !ae.findings.includes(fid) && !ae.reason) {
        throw new ScorecardError(`${phaseName}.${cid} silently dropped unfixed '${fid}' without resolving it or supplying a 'reason'.`);
      }
    }
  }
}

function gradeFor(auditType, total, blockers) {
  if (total == null) return "Insufficient Data";
  if (blockers.length > 0) return `Hard Floor Capped — Remediation Required (${blockers.join(", ")})`;
  if (auditType === "system") {
    if (total >= 90) return "L5 — Optimizing & Agent-Ready (External verification required for public L4/L5)";
    if (total >= 75) return "L4 — Measured & Enforced (Caps at L3 for unverified self-audits)";
    if (total >= 60) return "L3 — Built & Shipped";
    if (total >= 40) return "L2 — Defined Baseline";
    if (total >= 20) return "L1 — Documented / Mentioned";
    return "L0 — Ad-Hoc";
  }
  if (total >= 90) return "Grade A — Excellent / Production-Ready";
  if (total >= 75) return "Grade B — Good / Targeted Upgrades";
  if (total >= 60) return "Grade C — Fair / Noticeable Friction";
  if (total >= 40) return "Grade D — Weak / Needs Restructuring";
  return "Grade F — Critical / Redesign Recommended";
}

function evaluatePhase(auditType, pillars, weights, scores, blockers) {
  const normZero = (v) => (typeof v === "number" && v === 0 ? 0 : v);
  const pillarResults = [];
  let scoredWeightSum = 0;
  let weightedPointsSum = 0;

  for (const [pid, name, cids] of pillars) {
    const w = normZero(weights[pid]);
    const numeric = cids.map((cid) => scores[cid].score).filter((s) => s !== "N/A");
    const maxRaw = 2 * numeric.length;
    const rawSum = numeric.reduce((a, b) => a + b, 0);
    const pct = maxRaw > 0 ? normZero(Number(((rawSum / maxRaw) * 100).toFixed(2))) : null;
    const contrib = maxRaw > 0 ? normZero(Number(((rawSum / maxRaw) * w).toFixed(2))) : null;
    if (maxRaw > 0) {
      scoredWeightSum += w;
      weightedPointsSum += (rawSum / maxRaw) * w;
    }
    pillarResults.push({ id: pid, name, weight: w, scored_criteria: numeric.length, total_criteria: cids.length, raw_sum: rawSum, max_raw: maxRaw, pct, weighted_points: contrib });
  }

  const normFactor = scoredWeightSum > 0 ? 100 / scoredWeightSum : 0;
  const criterionUnitPoints = {};
  for (let i = 0; i < pillars.length; i++) {
    const [, , cids] = pillars[i];
    const p = pillarResults[i];
    const rawExactStep = p.max_raw > 0 ? (p.weight / p.max_raw) * normFactor : null;
    const exactStep = normZero(rawExactStep);
    const ptsPerStep = exactStep != null ? normZero(Number(exactStep.toFixed(2))) : null;
    p.pts_per_step = ptsPerStep;
    for (const cid of cids) {
      criterionUnitPoints[cid] =
        scores[cid].score === "N/A"
          ? { exact_step: null, pts_per_step: null, max_pts: null }
          : { exact_step: exactStep, pts_per_step: ptsPerStep, max_pts: normZero(Number((2 * exactStep).toFixed(2))) };
    }
  }

  const uncappedTotal = scoredWeightSum > 0 ? normZero(Number((weightedPointsSum * normFactor).toFixed(2))) : null;
  let total = uncappedTotal;
  let proseOnly = false;
  let proseOnlyCapped = false;
  if (auditType === "system" && total !== null) {
    const positiveEntries = Object.values(scores).filter((e) => e && e.score !== "N/A" && e.score > 0);
    const hasAnyBands = positiveEntries.some((e) => e.bands !== null);
    const hasProseCapTrigger =
      hasAnyBands &&
      positiveEntries.length > 0 &&
      positiveEntries.every((e) => e.bands === null || (e.bands.artifacts === 0 && e.bands.verification === 0));
    if (hasProseCapTrigger) {
      proseOnly = true;
      if (total > 39.9) {
        proseOnlyCapped = true;
        total = 39.9;
      }
    }
  }
  const phaseRes = {
    pillars: pillarResults,
    scored_weight_sum: Number(scoredWeightSum.toFixed(2)),
    total,
    ...(proseOnly ? { prose_only: true } : {}),
    ...(proseOnlyCapped ? { prose_only_capped: true } : {}),
    hard_floor_blockers: blockers,
    grade: gradeFor(auditType, total, blockers),
    criterion_unit_points: criterionUnitPoints,
  };
  if (uncappedTotal !== null) {
    Object.defineProperty(phaseRes, "_uncappedTotal", { value: uncappedTotal, enumerable: false });
  }
  return phaseRes;
}

function validateWaivers(rawWaivers) {
  if (rawWaivers == null) return [];
  if (!Array.isArray(rawWaivers)) throw new ScorecardError("'waivers' must be an array of { id, tier, reason, guard } entries.");
  const out = [];
  for (const w of rawWaivers) {
    if (!w || typeof w !== "object" || Array.isArray(w)) throw new ScorecardError("Each waiver entry must be an object.");
    const rawId = w.id ?? w.ruleId;
    if (typeof rawId !== "string" || !rawId.trim()) {
      throw new ScorecardError("Waiver entry missing 'id' / 'ruleId'.");
    }
    const id = rawId.trim();
    const normId = id.toLowerCase();
    if (w.tier !== undefined && w.tier !== null && (typeof w.tier !== "string" || !w.tier.trim())) {
      throw new ScorecardError(`Waiver '${id}' has invalid tier. Expected 'reflex' or 'finish'.`);
    }
    const tier = typeof w.tier === "string" ? w.tier.trim().toLowerCase() : "reflex";
    if (typeof w.reason !== "string") {
      throw new ScorecardError(`Waiver '${id}' rejected: Reflex waiver requires a concrete reason (>= 12 chars, non-boilerplate).`);
    }
    const reason = w.reason.trim();
    if (w.guard !== undefined && w.guard !== null && typeof w.guard !== "string") {
      throw new ScorecardError(`Waiver '${id}' has non-string 'guard'.`);
    }
    if (tier !== "floor" && tier !== "reflex" && tier !== "finish") {
      throw new ScorecardError(`Waiver '${id}' has unsupported tier '${tier}'. Expected 'reflex' or 'finish'.`);
    }
    const catalogKey = normId.includes("/") ? normId : `dsaf/${normId}`;
    const catalogEntry = Object.prototype.hasOwnProperty.call(RULE_CATALOG, normId)
      ? RULE_CATALOG[normId]
      : Object.prototype.hasOwnProperty.call(RULE_CATALOG, catalogKey)
      ? RULE_CATALOG[catalogKey]
      : null;
    if (tier === "floor" || catalogEntry?.tier === "floor") {
      throw new ScorecardError(`Waiver '${id}' rejected: Floor rules are never waivable in scorecard waivers.`);
    }
    if (isBoilerplateReason(reason)) {
      throw new ScorecardError(`Waiver '${id}' rejected: Reflex waiver requires a concrete reason (>= 12 chars, non-boilerplate).`);
    }
    out.push({ id, tier, reason, guard: typeof w.guard === "string" ? w.guard.trim() || null : null });
  }
  return out;
}

function validateProvenance(raw) {
  if (raw == null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new ScorecardError("'review_provenance' must be an object.");
  if (typeof raw.method !== "string") {
    throw new ScorecardError("'review_provenance.method' must be 'dual-agent' or 'single-context'.");
  }
  const method = raw.method.trim().toLowerCase();
  if (method !== "dual-agent" && method !== "single-context") {
    throw new ScorecardError("'review_provenance.method' must be 'dual-agent' or 'single-context'.");
  }
  if (raw.reason !== undefined && raw.reason !== null && typeof raw.reason !== "string") {
    throw new ScorecardError("'review_provenance.reason' must be a string.");
  }
  for (const field of ["agent_a", "agent_b"]) {
    if (raw[field] !== undefined && raw[field] !== null && typeof raw[field] !== "string") {
      throw new ScorecardError(`'review_provenance.${field}' must be a string.`);
    }
  }
  const reason = typeof raw.reason === "string" ? raw.reason.trim() || null : null;
  if (method === "single-context" && !reason) {
    throw new ScorecardError("'single-context' review_provenance requires a non-empty 'reason'.");
  }
  return {
    method,
    reason,
    agent_a: typeof raw.agent_a === "string" ? raw.agent_a.trim() || null : null,
    agent_b: typeof raw.agent_b === "string" ? raw.agent_b.trim() || null : null,
  };
}

function parseHardFloorBlockers(raw) {
  if (raw == null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ScorecardError("hard_floor_blockers must be an object keyed by phase (before, after_track_a, after_track_b).");
  }
  const allowedPhases = new Set(["before", "after_track_a", "after_track_b"]);
  const out = {};
  for (const [phase, list] of Object.entries(raw)) {
    if (!allowedPhases.has(phase)) {
      throw new ScorecardError(`hard_floor_blockers contains unknown phase key '${phase}'.`);
    }
    if (!Array.isArray(list) || !list.every((item) => typeof item === "string")) {
      throw new ScorecardError(`hard_floor_blockers.${phase} must be an array of string finding IDs.`);
    }
    out[phase] = list.map((x) => x.trim()).filter(Boolean);
  }
  return out;
}

const HARD_FLOOR_CRITERIA = {
  usability: ["U18"],
  visual: ["V05"],
  system: ["DS06", "DS02"],
};

function deriveHardFloorBlockers(auditType, scores, findingSeverities, explicitBlockers = []) {
  const out = [];
  const seen = new Set();
  for (const b of explicitBlockers) {
    if (b && !seen.has(b)) {
      seen.add(b);
      out.push(b);
    }
  }
  for (const cid of HARD_FLOOR_CRITERIA[auditType] || []) {
    const entry = scores[cid];
    if (!entry || entry.score === "N/A" || entry.score === 2) continue;
    for (const fid of entry.findings || []) {
      if (findingSeverities[fid] === "blocker" && !seen.has(fid)) {
        seen.add(fid);
        out.push(fid);
      }
    }
  }
  return out;
}

export function compute(payload, options = {}) {
  const strictNa = Boolean(options?.strictNa);
  const auditType = payload?.type;
  const { pillars, presets } = getSchema(auditType);
  const validIds = pillars.flatMap(([, , cids]) => cids);
  const { profileName, weights } = resolveWeights(pillars, presets, payload.profile, payload.custom_weights);
  const findingSeverities = parseFindingSeverities(payload.finding_severities);
  const waivers = validateWaivers(payload.waivers);
  const { map: naMap, out: naJustificationsOut } = parseNaJustifications(payload.na_justifications, validIds);
  const reviewProvenance = validateProvenance(payload.review_provenance);
  if (
    payload.new_findings !== undefined &&
    payload.new_findings !== null &&
    (!Array.isArray(payload.new_findings) ||
      !payload.new_findings.every((x) => typeof x === "string" && x.trim().length > 0))
  ) {
    throw new ScorecardError("new_findings must be an array of non-empty strings.");
  }
  const allowedNewFindings = new Set((payload.new_findings || []).map((x) => x.trim()));
  if (!payload.before) throw new ScorecardError("Input JSON must include 'before'.");

  const blockersMap = parseHardFloorBlockers(payload.hard_floor_blockers);
  const getBlockers = (k) => blockersMap[k] || [];
  const beforeExplicitBlockerSet = new Set(getBlockers("before"));

  const beforeScores = validatePhaseScores(
    auditType,
    "before",
    payload.before,
    validIds,
    findingSeverities,
    true,
    beforeExplicitBlockerSet,
    naMap
  );
  validateMergedSystemBands(auditType, "before", beforeScores);
  const beforeHasBands = Object.values(beforeScores).some((e) => e && e.score !== "N/A" && e.score > 0 && e.bands !== null);
  const beforeBlockers = deriveHardFloorBlockers(auditType, beforeScores, findingSeverities, getBlockers("before"));
  const beforeFids = new Set(Object.values(beforeScores).flatMap((e) => e.findings));

  const phases = { before: evaluatePhase(auditType, pillars, weights, beforeScores, beforeBlockers) };
  const mergedScores = { before: beforeScores };

  for (const key of ["after_track_a", "after_track_b"]) {
    const phaseVal = payload[key];
    if (phaseVal !== undefined && phaseVal !== null) {
      if (typeof phaseVal !== "object" || Array.isArray(phaseVal)) {
        throw new ScorecardError(`'${key}' must be an object mapping criterion IDs to entries.`);
      }
      if (Object.keys(phaseVal).length > 0) {
      const hasExplicitPhaseBlockers = Object.prototype.hasOwnProperty.call(blockersMap, key);
      const phaseInputBlockerSet = new Set(hasExplicitPhaseBlockers ? getBlockers(key) : beforeBlockers);
      const overrides = validatePhaseScores(auditType, key, payload[key], validIds, findingSeverities, false, phaseInputBlockerSet, naMap);
      const merged = { ...beforeScores, ...overrides };
      for (const cid of validIds) {
        if (Object.prototype.hasOwnProperty.call(overrides, cid)) continue;
        const mEntry = merged[cid];
        if (mEntry) {
          validateCriterionSeverityConstraints(
            key,
            cid,
            mEntry.score,
            mEntry.findings,
            mEntry.secondary_impact,
            findingSeverities,
            phaseInputBlockerSet
          );
        }
      }
      validateMergedSystemBands(auditType, key, merged, {
        requireAllPositiveIfBands: !beforeHasBands,
        beforeScores,
        beforeHasBands,
      });
      const beforeBlockerSet = new Set(beforeBlockers);
      const hardFloorSet = new Set(HARD_FLOOR_CRITERIA[auditType] || []);
      for (const cid of validIds) {
        const be = beforeScores[cid];
        if (!be || be.score === "N/A" || merged[cid]?.score !== "N/A") continue;
        const hasBeforeBlocker =
          Array.isArray(be.findings) &&
          be.findings.some(
            (fid) => beforeBlockerSet.has(fid) || (hardFloorSet.has(cid) && be.score !== 2 && findingSeverities[fid] === "blocker")
          );
        if (hasBeforeBlocker) {
          throw new ScorecardError(
            `${key}.${cid} cannot convert baseline Hard Floor blocker criterion to 'N/A'; remediate the blocker instead.`
          );
        }
      }
      validateCrossPhaseConsistency(key, beforeScores, merged, allowedNewFindings);
      const afterFids = new Set(Object.values(merged).flatMap((e) => e.findings));
      let phaseBlockers;
      if (!Object.prototype.hasOwnProperty.call(blockersMap, key)) {
        phaseBlockers = deriveHardFloorBlockers(
          auditType,
          merged,
          findingSeverities,
          beforeBlockers.filter((b) => afterFids.has(b) || !beforeFids.has(b))
        );
      } else {
        const explicitPhaseBlockers = getBlockers(key);
        const missing = beforeBlockers.filter((b) => afterFids.has(b) && !explicitPhaseBlockers.includes(b));
        if (missing.length > 0) {
          throw new ScorecardError(
            `${key}: hard_floor_blockers omits unresolved baseline blocker(s): ${missing.join(", ")}`
          );
        }
        phaseBlockers = deriveHardFloorBlockers(auditType, merged, findingSeverities, explicitPhaseBlockers);
      }
      mergedScores[key] = merged;
      phases[key] = evaluatePhase(auditType, pillars, weights, merged, phaseBlockers);
      }
    }
  }

  const deltas = {};
  const criterionDeltas = {};
  const baseTotal = phases.before.total;
  const beforeUnits = phases.before.criterion_unit_points;
  const beforeCapScale =
    phases.before.prose_only_capped && phases.before._uncappedTotal > 0
      ? phases.before.total / phases.before._uncappedTotal
      : 1;
  for (const key of ["after_track_a", "after_track_b"]) {
    if (phases[key] && baseTotal != null && phases[key].total != null) {
      deltas[key] = Number((phases[key].total - baseTotal).toFixed(2));
      const cmap = {};
      const afterUnits = phases[key].criterion_unit_points;
      const afterCapScale =
        phases[key].prose_only_capped && phases[key]._uncappedTotal > 0
          ? phases[key].total / phases[key]._uncappedTotal
          : 1;
      for (const cid of validIds) {
        const bs = beforeScores[cid].score;
        const as = mergedScores[key][cid].score;
        const bExact = beforeUnits[cid]?.exact_step;
        const aExact = afterUnits[cid]?.exact_step;
        const rawDelta =
          bs === "N/A" || as === "N/A" || bExact == null || aExact == null
            ? null
            : Number((as * aExact * afterCapScale - bs * bExact * beforeCapScale).toFixed(2));
        cmap[cid] = rawDelta === 0 ? 0 : rawDelta;
      }
      criterionDeltas[key] = cmap;
    }
  }

  const naWarnings = evaluateNaOwnership(mergedScores, validIds, naMap, strictNa);

  return {
    schema: "dsaf-scores/2",
    engine_version: ENGINE_VERSION,
    generated: deterministicNowIso(),
    type: auditType,
    profile: profileName,
    weights,
    review_provenance: reviewProvenance,
    waivers,
    na_justifications: naJustificationsOut,
    naWarnings,
    phases,
    deltas,
    criterion_deltas: criterionDeltas,
    criteria: mergedScores,
  };
}

export function renderMarkdown(res) {
  const hasA = Boolean(res.phases.after_track_a);
  const hasB = Boolean(res.phases.after_track_b);
  const lines = [
    `### Deterministic Weighted Scorecard (${escMdProseInline(res.type.toUpperCase())} · Profile: ${formatMdCodeSpan(res.profile, false)})`,
    "",
  ];
  if (res.review_provenance) {
    const p = res.review_provenance;
    if (p.method === "single-context") {
      lines.push(`> ⚠️ DEGRADED: single-context (${escMdProseInline(p.reason)})`, "");
    } else {
      lines.push(
        `> Method: dual-agent${p.agent_a || p.agent_b ? ` (A: ${escMdProseInline(p.agent_a || "visual")} · B: ${escMdProseInline(p.agent_b || "probes")})` : ""}`,
        ""
      );
    }
  }
  const hdr = ["Pillar", "Weight", "Pts/Step (+1)", "Before"];
  if (hasA) hdr.push("Track A (Pragmatic)");
  if (hasB) hdr.push("Track B (North-Star)");
  lines.push(`| ${hdr.join(" | ")} |`, `|${hdr.map(() => "---").join("|")}|`);

  const fmtWeight = (w) => (Number.isInteger(w) ? String(w) : Number(w.toFixed(2)).toString());
  const fmtP = (p) => (p.pct == null ? "N/A" : `${p.weighted_points.toFixed(2)} / ${fmtWeight(p.weight)} (${p.pct.toFixed(1)}%)`);
  res.phases.before.pillars.forEach((bp, idx) => {
    const row = [`**${bp.id} — ${bp.name}**`, `${fmtWeight(bp.weight)}%`, bp.pts_per_step != null ? `+${bp.pts_per_step.toFixed(2)}` : "N/A", fmtP(bp)];
    if (hasA) row.push(fmtP(res.phases.after_track_a.pillars[idx]));
    if (hasB) row.push(fmtP(res.phases.after_track_b.pillars[idx]));
    lines.push(`| ${row.join(" | ")} |`);
  });

  const presentPhases = [res.phases.before, res.phases.after_track_a, res.phases.after_track_b].filter(Boolean);
  const posSums = presentPhases.map((ph) => ph.scored_weight_sum).filter((x) => x != null && x > 0);
  const uniformPartialSum =
    posSums.length === presentPhases.length && new Set(posSums.map(fmtWeight)).size === 1 && posSums[0] < 100
      ? posSums[0]
      : null;
  const weightCell = uniformPartialSum != null ? `**100%** (norm from ${fmtWeight(uniformPartialSum)}%)` : "**100%**";
  const fmtDelta = (d) => (d == null ? "N/A" : `${d >= 0 ? "+" : ""}${d.toFixed(2)}`);
  const normSuffix = (ph) =>
    uniformPartialSum == null && ph?.scored_weight_sum != null && ph.scored_weight_sum > 0 && ph.scored_weight_sum < 100
      ? ` (norm from ${fmtWeight(ph.scored_weight_sum)}%)`
      : "";
  const totRow = [
    "**TOTAL (0–100)**",
    weightCell,
    "—",
    `**${res.phases.before.total != null ? res.phases.before.total.toFixed(2) : "N/A"}**${normSuffix(res.phases.before)}`,
  ];
  if (hasA) {
    const tA = res.phases.after_track_a.total != null ? res.phases.after_track_a.total.toFixed(2) : "N/A";
    totRow.push(
      (res.deltas.after_track_a != null ? `**${tA}** (${fmtDelta(res.deltas.after_track_a)})` : `**${tA}**`) +
        normSuffix(res.phases.after_track_a)
    );
  }
  if (hasB) {
    const tB = res.phases.after_track_b.total != null ? res.phases.after_track_b.total.toFixed(2) : "N/A";
    totRow.push(
      (res.deltas.after_track_b != null ? `**${tB}** (${fmtDelta(res.deltas.after_track_b)})` : `**${tB}**`) +
        normSuffix(res.phases.after_track_b)
    );
  }
  lines.push(`| ${totRow.join(" | ")} |`);

  const gradeRow = ["**Grade / Maturity**", "—", "—", escMdProseCell(res.phases.before.grade)];
  if (hasA) gradeRow.push(escMdProseCell(res.phases.after_track_a.grade));
  if (hasB) gradeRow.push(escMdProseCell(res.phases.after_track_b.grade));
  lines.push(`| ${gradeRow.join(" | ")} |`, "");
  if (Array.isArray(res.naWarnings) && res.naWarnings.length > 0) {
    lines.push(
      `> ⚠️ N/A Ownership Warnings (${res.naWarnings.length}): ${res.naWarnings.map((w) => escMdProseInline(w.criterion)).join(", ")} lack full FR5 { reason, owner, verifiedBy } metadata (pass --strict-na to enforce).`,
      ""
    );
  }
  return lines.join("\n") + "\n";
}

// The self-test suite lives in compute-scorecard-selftest.mjs and is loaded only for --self-test, so normal scorecard runs never parse it.
async function runSelfTest() {
  let selfTest;
  try {
    selfTest = await import("./compute-scorecard-selftest.mjs");
  } catch (err) {
    if (err?.code !== "ERR_MODULE_NOT_FOUND" || !String(err.message).includes("compute-scorecard-selftest.mjs")) throw err;
    console.error("ERROR: dsaf scorecard --self-test needs compute-scorecard-selftest.mjs, and the self-test suites are not part of the published package. Run them from a repository checkout of cyberskill-official/dsaf.");
    return 2;
  }
  return selfTest.runSelfTest({
    SCORECARD_MODULE_URL: import.meta.url,
    compute,
    ENGINE_VERSION,
    getSchema,
    renderMarkdown,
    ScorecardError,
    SYSTEM_VOLATILITY,
  });
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        input: { type: "string" },
        format: { type: "string", default: "markdown" },
        json: { type: "boolean", default: false },
        "strict-na": { type: "boolean", default: false },
        "self-test": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(2);
  }
  if (values.help) {
    console.log(cliUsage("Usage: node skill/scripts/compute-scorecard.mjs --input <scorecard-input.json> [--format markdown|json] [--json] [--strict-na] [--self-test] [--help]"));
    process.exit(0);
  }
  if (values["self-test"]) process.exit(await runSelfTest());
  if (!values.input || !values.input.trim()) {
    console.error("Error: non-empty --input <scorecard-input.json> is required unless --self-test is passed.");
    process.exit(2);
  }
  const rawFmt = String(values.format || "").toLowerCase();
  if (rawFmt !== "markdown" && rawFmt !== "json") {
    console.error(`Error: invalid --format '${escCtl(values.format)}'. Expected markdown|json.`);
    process.exit(2);
  }
  const cleanFmt = values.json ? "json" : rawFmt;
  const absInput = resolve(values.input);
  if (!existsSync(absInput)) {
    console.error(`Error: --input file not found: ${escCtl(absInput)}`);
    process.exit(2);
  }
  const inputSt = statSync(absInput);
  if (!inputSt.isFile()) {
    console.error(`Error: --input is not a regular file: ${escCtl(absInput)}`);
    process.exit(2);
  }
  if (inputSt.size > 20_000_000) {
    console.error(`Error: --input exceeds 20 MB safety limit (${inputSt.size} bytes): ${escCtl(absInput)}`);
    process.exit(2);
  }
  try {
    const rawInput = decodeSourceBytes(readFileSync(absInput));
    if (rawInput === null) {
      throw new ScorecardError(`--input contains binary or undecodable bytes: ${absInput}`);
    }
    const payload = JSON.parse(rawInput.replace(/^\uFEFF/, ""));
    const result = compute(payload, { strictNa: Boolean(values["strict-na"]) });
    process.stdout.write(cleanFmt === "json" ? JSON.stringify(result, null, 2) + "\n" : renderMarkdown(result));
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    if (err?.code === "STRICT_NA_UNOWNED") process.exit(1);
    if (err instanceof SyntaxError || err instanceof ScorecardError) process.exit(2);
    process.exit(errorExitCode(err));
  }
}

// main() is async only so --self-test can load its suite on demand; a top-level await would make this module
// asynchronous, and `require()` of an ES module fails for asynchronous modules.
if (isDirectCliEntry(import.meta.url)) main().catch((err) => process.nextTick(() => { throw err; }));
