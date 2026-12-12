#!/usr/bin/env node
/**
 * DSAF — Unified Tier 0 Read-Only One-Click Audit Pipeline (Node ESM).
 * Chains `recon` (incl. Surface Mode), `tokens`, `adoption`, `design-md`, `personas` impact mapping,
 * optional PR diff `classify-visual-diff`, optional live/Storybook/CDP `runtime`,
 * optional 2/3/4-vertex `figma-diff`, optional `audit-diff` (scorecard + churn-proof `--finding-baseline`),
 * and `--html` report into `audit-summary.json` + Markdown + SARIF 2.1.0.
 * Strictly Tier 0 Read-Only on target repos; writes only inside explicit `--out` / `--sarif` / `--html`.
 */

import assert from "node:assert/strict";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { spawnSync } from "node:child_process";
import { chmodSync, closeSync, constants as fsConstants, cpSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, realpathSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { scanAdoption } from "./audit-adoption.mjs";
import { scanTarget } from "./audit-tokens.mjs";
import { findingFixPlannable } from "./token-fix.mjs";
import { auditDesignMd, readDesignMdBounded, resolveDesignMdTarget } from "./audit-design-md.mjs";
import { compareDefinedToShipped, compareVertices, renderMarkdown as renderFigmaMarkdown } from "./audit-figma-diff.mjs";
import { checkTarget, discoverExternalDsCss, formatUnknownValues, startCheckTarget } from "./dsaf-hook.mjs";
import { parseJobs, wantsWorkers } from "./worker-pool.mjs";
import { applyConfigRules, ignoreMatcher, isDsafGeneratedFile, loadConfig, loadEffectiveConfig } from "./config.mjs";
import { applyCentralWaivers, loadWaivers, applyGateProfile, assertFailOn, assertGateProfile, errorExitCode, EXIT_CODES_HELP, parseRuleSet, parseSarifMaxResults, portableTargetPath, DEFAULT_GATE_PROFILE, assertWritableOutputDir, assertWritableOutputFile, writeValidatedOutputFile, CI_REPORT_VERSION, computeCiVerdict, escMdCell, escMdInline, escMdProseCell, exitAfterStdoutFlush, formatDenseOutput, formatGithubAnnotations, formatMdCodeSpan, formatSarif, findGitRoot, isDirectCliEntry } from "./ci-report.mjs";
import { escCtl, safeErr } from "./term-safe.mjs";
import { RULE_DOCS_URL, RULE_METADATA } from "./rule-metadata.mjs";
import { MODULE_RULES } from "./rule-registry.mjs";
import { activeCustomRules } from "./custom-rules.mjs";
import { RULE_PERSONA_GROUPS } from "./rule-api.mjs";
import { renderReportFile } from "./report-formats.mjs";
import { expandRouteTargets, parseArgs as parseRuntimeArgs, splitMaskSelectors } from "./audit-runtime.mjs";
import { classifyVisualDiff, gitChangedLines, parseAddedLines, runGitDiff } from "./classify-visual-diff.mjs";
import { generatePersonas } from "./generate-personas.mjs";
import { renderHtmlReport } from "./generate-html-report.mjs";
import { diffFindingsAgainstBaseline, diffScorecards, isFindingBaselineDoc, writeFindingBaseline } from "./audit-diff.mjs";
import { auditBilingualParity, auditComponentParity, checkLlmsTxt } from "./ds-manifest.mjs";
import { analyzeDirectory } from "./recon.mjs";
import { integrityFindings } from "./doctor.mjs";
import { cliUsage } from "./command-manifest.mjs";
import { DSAF_VERSION } from "./version.mjs";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PIPELINE_VERSION = DSAF_VERSION;
const TIER_RANK = { floor: 0, reflex: 1, finish: 2 };

function readBoundedUtf8(absPath, maxBytes, label) {
  const st = statSync(absPath);
  if (!st.isFile()) {
    throw new Error(`${label} is not a regular file: ${absPath}`);
  }
  if (st.size > maxBytes) {
    throw new Error(`${label} exceeds ${(maxBytes / 1_000_000).toFixed(0)} MB safety limit (${st.size} bytes): ${absPath}`);
  }
  return readFileSync(absPath, "utf8");
}

export function resolveScopedDir(target, rawScope) {
  if (rawScope === undefined || rawScope === null) {
    return { normScope: "", scopedDir: target };
  }
  if (typeof rawScope !== "string" || rawScope.trim().length === 0) {
    throw new Error("Parameter '--scope' must be a non-empty relative path.");
  }
  const cleaned = rawScope.trim().replace(/\\/g, "/");
  const segs = cleaned.split("/").filter(Boolean);
  if (!cleaned.startsWith("/") && segs.length > 0 && segs.every((s) => s === ".")) {
    return { normScope: "", scopedDir: target };
  }
  const scopedPath = resolve(target, cleaned);
  if (!existsSync(scopedPath)) {
    throw new Error(`Audit scope not found: ${scopedPath}`);
  }
  if (!statSync(scopedPath).isDirectory()) {
    throw new Error(`Audit scope is not a directory: ${scopedPath}`);
  }
  const nativeReal = (p) => (realpathSync.native ? realpathSync.native(p) : realpathSync(p));
  const normCase = (p) => (process.platform === "darwin" || process.platform === "win32" ? p.toLowerCase() : p);
  const realTarget = nativeReal(target);
  const realScoped = nativeReal(scopedPath);
  const relScope = relative(normCase(realTarget), normCase(realScoped));
  if (relScope === ".." || relScope.startsWith(`..${sep}`) || isAbsolute(relScope)) {
    throw new Error(`Audit scope escapes target root: ${rawScope}`);
  }
  if (!relScope) {
    return { normScope: "", scopedDir: target };
  }
  const canonicalRel = relative(realTarget, realScoped).replace(/\\/g, "/");
  const safeRel =
    canonicalRel === ".." || canonicalRel.startsWith("../") || isAbsolute(canonicalRel)
      ? relScope.replace(/\\/g, "/")
      : canonicalRel;
  if (!safeRel) {
    return { normScope: "", scopedDir: target };
  }
  return { normScope: safeRel, scopedDir: join(target, safeRel) };
}

// `isRunOutput(absPath)` names this run's own output files; they and every file carrying DSAF's generator marker
// (config.mjs isDsafGeneratedFile) are left out of discovery and listed, by path relative to the root, in `__generated`.
function walkWorkspace(absRoot, { isRunOutput = () => false } = {}) {
  const ciFs = process.platform === "darwin" || process.platform === "win32";
  const normCmp = (p) => (ciFs ? p.toLowerCase() : p);
  const safeReal = (p) => {
    try {
      return (realpathSync.native || realpathSync)(p);
    } catch {
      return null;
    }
  };
  const rootReal = safeReal(absRoot) || absRoot;
  const isWithinRoot = (candReal) => {
    if (!candReal) return false;
    const r = relative(normCmp(rootReal), normCmp(candReal));
    return r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r));
  };
  const visitedDirs = new Set([normCmp(rootReal)]);
  const queue = [{ full: absRoot, real: rootReal, dirRel: "" }];
  const symQueue = [];
  const files = [];
  const symFiles = [];
  const failed = [];
  const generated = [];

  while (queue.length > 0 || symQueue.length > 0) {
    let dir;
    let dirReal;
    let dirRel;
    if (queue.length > 0) {
      ({ full: dir, real: dirReal, dirRel } = queue.shift());
    } else {
      const symItem = symQueue.shift();
      const dKey = normCmp(symItem.real);
      if (visitedDirs.has(dKey)) continue;
      visitedDirs.add(dKey);
      dir = symItem.full;
      dirReal = symItem.real;
      dirRel = symItem.dirRel;
    }
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"));
    } catch {
      failed.push({ path: dirRel || ".", reason: "unreadable-directory" });
      continue;
    }
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const full = join(dir, entry.name);
      const isSym = entry.isSymbolicLink();
      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      let resolvedReal = null;
      const rel = dirRel ? `${dirRel}/${entry.name}` : entry.name;
      if (isSym) {
        resolvedReal = safeReal(full);
        if (!isWithinRoot(resolvedReal)) continue;
        try {
          const st = statSync(full);
          isDir = st.isDirectory();
          isFile = st.isFile();
        } catch {
          failed.push({ path: rel, reason: "symlink-stat-failed" });
          continue;
        }
      }
      if (isDir) {
        const subReal = resolvedReal || join(dirReal, entry.name);
        if (!isWithinRoot(subReal)) continue;
        const dKey = normCmp(subReal);
        if (isSym) {
          if (!visitedDirs.has(dKey)) symQueue.push({ full, real: subReal, dirRel: rel });
        } else if (!visitedDirs.has(dKey)) {
          visitedDirs.add(dKey);
          queue.push({ full, real: subReal, dirRel: rel });
        }
        continue;
      }
      if (!isFile) continue;
      const fileReal = resolvedReal || join(dirReal, entry.name);
      if (!isWithinRoot(fileReal)) continue;
      if (isRunOutput(full, fileReal) || isDsafGeneratedFile(full)) {
        generated.push(rel);
        continue;
      }
      const ext = extname(entry.name).toLowerCase();
      const item = { abs: full, full, rel, ext, real: fileReal, isSym, isSymlink: isSym };
      if (isSym) symFiles.push(item);
      else files.push(item);
    }
  }
  const combined = files.concat(symFiles);
  Object.defineProperty(combined, "__failed", { value: failed, enumerable: false });
  Object.defineProperty(combined, "__generated", { value: generated, enumerable: false });
  return combined;
}

// C3: V8 lets garbage pile up to a multiple of the live heap before a full collection, which is most of the peak RSS on
// big repos. Every 256 file reads, collect when the heap grew more than GC_SLACK_BYTES since the last collection.
// ponytail: a soft ceiling (no out-of-memory failure mode); a hard --max-old-space-size is the next step if needed.
const GC_SLACK_BYTES = 128 * 1024 * 1024;
let gcFn;
let gcReads = 0;
let gcFloor = 0;
function collectIfHeapGrew() {
  if (++gcReads % 256 !== 0) return;
  const used = process.memoryUsage().heapUsed;
  if (used - gcFloor < GC_SLACK_BYTES) return;
  if (gcFn === undefined) {
    try {
      setFlagsFromString("--expose-gc");
      gcFn = runInNewContext("gc");
    } catch {
      gcFn = null;
    }
  }
  if (!gcFn) return;
  gcFn();
  gcFloor = process.memoryUsage().heapUsed;
}

function createBoundedReadTextCache({ maxFileBytes = 2_000_000, maxTotalBytes = 16 * 1024 * 1024 } = {}) {
  const textCache = new Map();
  const sizeCache = new Map();
  let cachedBytes = 0;

  const readText = (absPath, maxBytes = 5_000_000) => {
    const key = isAbsolute(absPath) ? absPath : resolve(absPath);
    const limit = typeof maxBytes === "number" && Number.isFinite(maxBytes) ? maxBytes : Infinity;
    const hit = textCache.get(key);
    if (hit !== undefined) {
      if (hit.bytes > limit) return null;
      return hit.text;
    }
    let knownSize = sizeCache.get(key);
    if (knownSize === undefined) {
      try {
        const st = statSync(key);
        knownSize = st.isFile() ? st.size : null;
      } catch {
        knownSize = null;
      }
      sizeCache.set(key, knownSize);
    }
    if (knownSize === null || knownSize > limit) return null;
    let text;
    try {
      text = readFileSync(key, "utf8");
    } catch {
      sizeCache.set(key, null);
      return null;
    }
    collectIfHeapGrew();
    if (knownSize <= maxFileBytes && maxTotalBytes > 0) {
      while (cachedBytes + knownSize > maxTotalBytes && textCache.size > 0) {
        const oldestKey = textCache.keys().next().value;
        const oldestVal = textCache.get(oldestKey);
        textCache.delete(oldestKey);
        cachedBytes -= oldestVal ? oldestVal.bytes : 0;
      }
      if (cachedBytes + knownSize <= maxTotalBytes) {
        textCache.set(key, { text, bytes: knownSize });
        cachedBytes += knownSize;
      }
    }
    return text;
  };

  const clear = () => {
    textCache.clear();
    sizeCache.clear();
    cachedBytes = 0;
  };

  return { readText, clear };
}

function runSubScript(scriptName, args) {
  return spawnSync(process.execPath, [join(SCRIPT_DIR, scriptName), ...args], {
    encoding: "utf8",
    maxBuffer: 50 * 1024 * 1024,
  });
}

function loadOrGeneratePersonas(target, recon) {
  const dsafDir = join(target, ".dsaf");
  let dsafLst = null;
  try {
    dsafLst = lstatSync(dsafDir);
  } catch (err) {
    if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") throw err;
  }
  if (dsafLst) {
    if (dsafLst.isSymbolicLink()) {
      throw new Error("Invalid .dsaf directory: symlinks are not allowed.");
    }
    if (!statSync(dsafDir).isDirectory()) {
      throw new Error("Invalid .dsaf path: expected a directory.");
    }
  }
  const existingPath = join(dsafDir, "personas.json");
  let lst = null;
  try {
    lst = lstatSync(existingPath);
  } catch (err) {
    if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") throw err;
  }
  if (lst) {
    if (lst.isSymbolicLink()) {
      throw new Error("Invalid .dsaf/personas.json: symlinks are not allowed.");
    }
    if (!statSync(existingPath).isFile()) {
      throw new Error("Invalid .dsaf/personas.json: expected a regular file.");
    }
    const realRoot = realpathSync(resolve(target));
    const realFile = realpathSync(existingPath);
    const rootPref = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
    if (!realFile.startsWith(rootPref)) {
      throw new Error(`Invalid .dsaf/personas.json: resolves outside target root '${target}'.`);
    }
    let parsed;
    try {
      parsed = JSON.parse(readBoundedUtf8(existingPath, 2_000_000, ".dsaf/personas.json"));
    } catch (err) {
      throw new Error(`Invalid .dsaf/personas.json: ${safeErr(err)}`); // the parser message can quote the file's bytes
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.personas)) {
      throw new Error("Invalid .dsaf/personas.json: expected object with 'personas' array.");
    }
    if (
      parsed.personas.some(
        (p) =>
          !p ||
          typeof p !== "object" ||
          Array.isArray(p) ||
          typeof p.id !== "string" ||
          p.id.trim().length === 0 ||
          (p.expectations !== undefined && (!Array.isArray(p.expectations) || p.expectations.some((e) => typeof e !== "string"))) ||
          (p.failureModes !== undefined && (!Array.isArray(p.failureModes) || p.failureModes.some((e) => typeof e !== "string")))
      )
    ) {
      throw new Error("Invalid .dsaf/personas.json: every persona entry must have a non-empty 'id' and optional string arrays for 'expectations'/'failureModes'.");
    }
    if (parsed.personas.length > 0) {
      return { source: ".dsaf/personas.json", list: parsed.personas };
    }
  }
  const gen = generatePersonas(target, { depth: "auto", recon, relativeTarget: "." });
  return { source: "generated:auto", list: gen.personas || [] };
}

/**
 * Persona groups as [name, rule-id pattern, persona-text pattern], in the order the rule-id patterns are tried (names:
 * RULE_PERSONA_GROUPS in rule-api.mjs). A built-in module rule that sets `meta.personaGroup` takes that group instead.
 */
export const PERSONA_GROUP_PATTERNS = [
  ["runtime", /(runtime-check|runtime-disabled-hover|runtime-disabled-cursor|runtime-modal-stack|runtime-forced-colors|runtime-focus-obscured|runtime-label-in-name|runtime-pointer-cancellation|runtime-wai-aria-fail|runtime-broken-image|runtime-script-error|runtime-focus-pixel-fail|runtime-text-spacing-clip|runtime-zoom-200-clip|runtime-reflow-400-overflow|runtime-ios-input-zoom|runtime-invalid-disabled-distinction|runtime-zero-js-fail)/, /keyboard|focus|screen reader|aria|navigation|onboarding|conformance|mobile|390|responsive|contrast|low-vision|dark|motion/],
  ["tables", /(runtime-table-headers|a11y-table-headers)/, /screen reader|aria|conformance|table|dense|international|keyboard|focus|navigation|cognitive|motor/],
  ["language", /a11y-html-has-lang/, /screen reader|aria|international|localization|rtl|diacritic|conformance|onboarding|cognitive/],
  ["motion-media", /a11y-media-has-caption/, /motion|low-vision|screen reader|aria|conformance|caption|media|resilience|visitor|cognitive/],
  ["zoom", null, /low-vision|mobile|390|responsive|zoom|screen reader|conformance/],
  ["forms", /(a11y-label|a11y-select-name|a11y-autocomplete-valid)/, /keyboard|focus|screen reader|aria|navigation|onboarding|conformance|form|autofill|label|mobile|390|cognitive|motor/],
  ["a11y", /a11y-/, /keyboard|focus|screen reader|aria|navigation|onboarding|conformance|cognitive|motor|low-vision|visitor/],
  ["theme-runtime", /(runtime-dark-light-patch|runtime-theme-scope-leak)/, /contrast|dark|token|conformance|low-vision|theme/],
  ["i18n-text", /runtime-diacritic-clip|bilingual-parity-gap/, /international|localization|rtl|diacritic|typography|conformance/],
  ["regression", /regression-detected/, /maintainer|governance|conformance|consumer|visual|keyboard/],
  ["brand", /(design-md-contrast-fail|design-md-broken-ref|brand-drift-fail)/, /contrast|low-vision|dark|token|conformance|theme|governance|maintainer|visual/],
  ["craft", /(craft-|slop-ai-tell|multipage-inconsistency)/, /visual|token|conformance|consumer|contrast|low-vision|typography|governance|maintainer/],
  ["design-md-contract", /(design-md-incomplete|design-md-section-order|design-md-orphan-token|design-md-token-like-ignored|design-md-missing-primary|llms-txt-missing)/, /maintainer|governance|conformance|motion|rtl|focus|contrast/],
  ["keyboard", /(outline-none|positive-tabindex|unnamed-control|floor-waiver-rejected|focus-outline-keyboard-only|no-hover-on-disabled|disabled-cursor|no-unguarded-ime-keydown)/, /keyboard|focus|screen reader|aria|navigation|onboarding|conformance/],
  ["overflow", /no-100vw/, /mobile|390|responsive|table|overflow|hybrid/],
  ["rtl", /no-physical-properties/, /international|localization|rtl|diacritic|conformance/],
  ["color-token", /(hardcoded-color|dtcg-contrast|token-syntax-contrast|token-skeleton-contrast|token-cvd-indistinct|token-grade-contrast|dark)/, /contrast|dark|token|conformance|low-vision|theme/],
  ["adoption", /(adoption-low|deprecated-prop-used|manifest-coverage-gap|rsc-barrel-use-client|registry-schema-invalid|optional-peer-leak|duplicate-animation-lib|bundle-gzip-budget)/, /adoption|consumer|conformance|drift|maintainer|governance|token/],
  ["stories", /(story-coverage-gap|component-parity-gap)/, /docs|reference|storybook|maintainer|governance|conformance|adoption|baseline/],
  ["governance", /(waiver-receipt-drift|new-drift-finding|ci-soft-skip|provenance-stale)/, /maintainer|governance|conformance|drift|consumer|compliance|baseline/],
  ["token-drift", /(important|off-grid|off-scale-|dtcg-|tailwind-|semantic-orphan-var|waiver-reason-weak|waiver-malformed|waiver-expired|unused-ignore|css-proliferation|no-dark-variant|no-spectral|token-role|no-classname|no-component-color|no-useless-hover|shadow-part-drift)/, /token|conformance|drift|consumer|visual|maintainer|governance/],
  ["motion", /(transition|layout-transition|autoplay|hidden-at-rest|motion)/, /motion|low-vision|keyboard|visitor|resilience/],
];
const PERSONA_TEXT_BY_GROUP = new Map(PERSONA_GROUP_PATTERNS.map(([name, , textRe]) => [name, textRe]));
// Keyed by the rule name without its namespace, so `dsaf/<name>` and the same name from another engine route alike.
const MODULE_PERSONA_GROUP = new Map(MODULE_RULES.filter((r) => r.meta.personaGroup).map((r) => [r.meta.id.slice(r.meta.id.indexOf("/") + 1), r.meta.personaGroup]));

/** Persona group of a rule id: the module rule's `meta.personaGroup`, else the first group whose rule-id pattern matches; or null. */
export function personaGroupOf(ruleId) {
  const rule = String(ruleId || "").toLowerCase();
  // An active project custom rule routes by its own full id (its name may repeat a built-in rule's name).
  const custom = activeCustomRules().find((r) => r.meta.id === rule);
  if (custom) return custom.meta.personaGroup;
  return MODULE_PERSONA_GROUP.get(rule.slice(rule.lastIndexOf("/") + 1)) ?? PERSONA_GROUP_PATTERNS.find(([, ruleRe]) => ruleRe && ruleRe.test(rule))?.[0] ?? null;
}

export function mapFindingToPersonas(finding, personas = []) {
  const group = personaGroupOf(finding?.ruleId);
  const textRe = group ? PERSONA_TEXT_BY_GROUP.get(group) : null;
  const matchedIds = [];
  if (!textRe) return matchedIds;
  for (const p of personas) {
    const text = `${p.axis || ""} ${p.name || ""} ${(Array.isArray(p.expectations) ? p.expectations : []).join(" ")} ${(Array.isArray(p.failureModes) ? p.failureModes : []).join(" ")} ${p.source || ""}`.toLowerCase();
    if (textRe.test(text)) matchedIds.push(p.id);
  }
  return matchedIds;
}

export const DEFAULT_ACCENT_BUDGET_BY_SURFACE = Object.freeze({
  operate: 0.05,
  read: 0.08,
  persuade: 0.12,
  experience: 0.12,
});

export function resolveAccentBudget(surfaceMode, explicitMaxAccentArea = null) {
  if (explicitMaxAccentArea !== undefined && explicitMaxAccentArea !== null) {
    const n = Number(explicitMaxAccentArea);
    if (Number.isFinite(n) && n > 0 && n <= 1) return n;
  }
  const key = String(surfaceMode || "").trim().toLowerCase();
  return DEFAULT_ACCENT_BUDGET_BY_SURFACE[key] ?? 0.1;
}

export function buildRuntimeArgs(opts = {}, rtPath = null) {
  const rtArgs = [];
  const urlVal = opts.url ? String(opts.url).trim() : "";
  const cdpVal = opts.cdp ? String(opts.cdp).trim() : "";
  const sbVal = opts.storybook ? String(opts.storybook).trim() : "";
  const brandVal = opts.brandPath ?? opts.brand;
  if (/^https?:\/\//i.test(urlVal)) rtArgs.push("--live");
  if (cdpVal) rtArgs.push("--cdp", cdpVal);
  if (opts.cdpTarget) rtArgs.push("--target", opts.cdpTarget);
  if (opts.extendedViewports) rtArgs.push("--extended-viewports");
  const rtProfile = opts.profile || opts.config?.profile || opts.defaultProfile;
  if (rtProfile) rtArgs.push("--profile", rtProfile);
  if (opts.ruleSet) rtArgs.push("--rule-set", String(opts.ruleSet));
  if (opts.noHideOverlays) rtArgs.push("--no-hide-overlays");
  if (sbVal) rtArgs.push("--storybook", sbVal);
  if (opts.routes) rtArgs.push("--routes", opts.routes);
  if (opts.axePath) rtArgs.push("--axe", opts.axePath);
  if (opts.executablePath) rtArgs.push("--executable-path", opts.executablePath);
  if (opts.themeToggle) rtArgs.push("--theme-toggle", opts.themeToggle);
  if (brandVal) rtArgs.push("--brand", String(brandVal).trim());
  if (opts.mask) rtArgs.push("--mask", String(opts.mask).trim());
  if (opts.browser) rtArgs.push("--browser", String(opts.browser).trim().toLowerCase());
  if (opts.lighthouse) rtArgs.push("--lighthouse");
  if (opts.zeroJs) rtArgs.push("--zero-js");
  if (opts.focusAaa) rtArgs.push("--focus-aaa");
  if (opts.reflow400) rtArgs.push("--reflow-400");
  if (opts.maxAccentArea !== undefined && opts.maxAccentArea !== null) {
    rtArgs.push("--max-accent-area", String(opts.maxAccentArea));
  } else if (opts.surfaceMode) {
    rtArgs.push("--max-accent-area", String(resolveAccentBudget(opts.surfaceMode)));
  }
  if (opts.annotateFailures) rtArgs.push("--annotate-failures");
  if (opts.rootDir) rtArgs.push("--root-dir", opts.rootDir);
  if (rtPath) {
    rtArgs.push("--out", rtPath);
  } else {
    rtArgs.push("--json");
  }
  if (urlVal) rtArgs.push("--", urlVal);
  return rtArgs;
}

// --changed-lines: findings about the project rather than a source line. They are never demoted to pre-existing.
const CHANGED_LINES_PROJECT_RULES = new Set([
  "dsaf/new-drift-finding",
  "dsaf/regression-detected",
  "dsaf/ci-soft-skip",
  "dsaf/runtime-check-failed",
  "dsaf/waiver-receipt-drift",
  "dsaf/provenance-stale",
  "dsaf/manifest-coverage-gap",
]);

/**
 * --changed-lines: sets `scope` on every finding, in place. "changed": on an added or modified line, or a file-level
 * finding in a new or edited file; "pre-existing": anywhere else in a file that exists; "project": not tied to a source
 * line (project-level rules, runtime findings, central waivers, paths that are not a file under the target).
 * File-level findings: no line, or line 1 of a .json file (DTCG token findings carry no real line).
 * Returns per-scope counts by tier.
 */
export function classifyFindingsByChangedLines(findings, changed, target, { isProjectFinding = () => false } = {}) {
  const counts = { changed: 0, preExisting: 0, project: 0, preExistingByTier: { floor: 0, reflex: 0, finish: 0 } };
  const isFileCache = new Map();
  const isFile = (abs) => {
    if (!isFileCache.has(abs)) {
      let ok = false;
      try {
        ok = statSync(abs).isFile();
      } catch {}
      isFileCache.set(abs, ok);
    }
    return isFileCache.get(abs);
  };
  for (const f of findings) {
    const raw = String(f.file || "").replace(/\\/g, "/");
    const abs = raw ? resolve(target, raw) : "";
    const rel = abs ? relative(target, abs).replace(/\\/g, "/") : "";
    let scope;
    if (
      CHANGED_LINES_PROJECT_RULES.has(f.ruleId) ||
      isProjectFinding(f) ||
      !rel ||
      rel === ".." ||
      rel.startsWith("../") ||
      isAbsolute(rel) ||
      rel === ".dsaf/waivers.json" ||
      !isFile(abs)
    ) {
      scope = "project";
    } else {
      const entry = changed.files.get(rel);
      const line = Number(f.line);
      const fileLevel = !Number.isInteger(line) || line < 1 || (line === 1 && /\.json$/i.test(rel));
      if (!entry) scope = "pre-existing";
      else if (entry.lines === "all") scope = "changed";
      else if (fileLevel) scope = entry.lines.size > 0 ? "changed" : "pre-existing";
      else scope = entry.lines.has(line) ? "changed" : "pre-existing";
    }
    f.scope = scope;
    if (scope === "pre-existing") {
      counts.preExisting++;
      if (Object.hasOwn(counts.preExistingByTier, f.tier)) counts.preExistingByTier[f.tier]++;
    } else if (scope === "changed") counts.changed++;
    else counts.project++;
  }
  return counts;
}

export function runAuditPipeline(optsArg = {}) {
  const opts = optsArg ?? {};
  if (typeof opts !== "object" || Array.isArray(opts)) {
    throw new Error("Audit options must be an object or null.");
  }
  if (typeof (opts.target ?? ".") !== "string" || String(opts.target ?? ".").trim().length === 0) {
    throw new Error("Audit <target> directory must be a non-empty path.");
  }
  const target = resolve(opts.target || ".");
  if (!existsSync(target)) throw new Error(`Audit target not found: ${target}`);
  if (!statSync(target).isDirectory()) {
    throw new Error(
      `Audit target is not a directory: ${target} (pass a project directory, or use 'dsaf tokens' / 'dsaf hook check' for single files)`
    );
  }
  const optStringChecks = [
    ["figmaPath", "--figma"],
    ["designMdPath", "--design-md"],
    ["codeConnectDir", "--code-connect"],
    ["baselinePath", "--baseline"],
    ["currentPath", "--current"],
    ["url", "--url"],
    ["routes", "--routes"],
    ["cdp", "--cdp"],
    ["cdpTarget", "--target"],
    ["storybook", "--storybook"],
    ["prefix", "--prefix"],
    ["axePath", "--axe"],
    ["executablePath", "--executable-path"],
    ["themeToggle", "--theme-toggle"],
    ["previewHref", "--preview-href"],
    ["brandPath", "--brand"],
    ["mask", "--mask"],
    ["browser", "--browser"],
    ["findingBaselinePath", "--finding-baseline"],
    ["changed", "--changed"],
    ["changedLines", "--changed-lines"],
  ];
  for (const [prop, flag] of optStringChecks) {
    const val = opts[prop];
    if (val !== undefined && val !== null && (typeof val !== "string" || val.trim().length === 0)) {
      throw new Error(`Parameter '${flag}' must be a non-empty string.`);
    }
  }
  if ((opts.baselinePath && !opts.currentPath) || (!opts.baselinePath && opts.currentPath)) {
    throw new Error("Both --baseline and --current are required together for regression diff.");
  }
  if (opts.ratchetTolerance !== undefined && opts.ratchetTolerance !== null) {
    if (typeof opts.ratchetTolerance !== "number" || !Number.isFinite(opts.ratchetTolerance) || opts.ratchetTolerance < 0) {
      throw new Error(`Invalid --ratchet-tolerance '${opts.ratchetTolerance}'. Expected non-negative number.`);
    }
    if (!opts.baselinePath || !opts.currentPath) {
      throw new Error("--ratchet-tolerance is only supported when both --baseline and --current are provided.");
    }
  }
  const canonicalizeOutputPath = (absPath) => {
    const resolved = resolve(absPath);
    const tail = [];
    let cur = resolved;
    while (true) {
      try {
        const real = (realpathSync.native || realpathSync)(cur);
        return tail.length ? join(real, ...tail.reverse()) : real;
      } catch {
        const parent = dirname(cur);
        if (parent === cur) return resolved;
        tail.push(basename(cur));
        cur = parent;
      }
    }
  };
  const rawOptPath = (val, label) => {
    if (val === undefined || val === null) return null;
    if (typeof val !== "string" || val.trim().length === 0) {
      throw new Error(`Parameter '${label}' must be a non-empty path.`);
    }
    return resolve(val);
  };
  const outDir = rawOptPath(opts.outDir, "--out");
  const absSarif = rawOptPath(opts.sarifPath, "--sarif");
  const absHtml = rawOptPath(opts.htmlPath, "--html");
  const canonOutDir = outDir ? canonicalizeOutputPath(outDir) : null;
  const canonSarif = absSarif ? canonicalizeOutputPath(absSarif) : null;
  const canonHtml = absHtml ? canonicalizeOutputPath(absHtml) : null;
  const normCmpPath = (p) => (process.platform === "darwin" || process.platform === "win32" ? p.toLowerCase() : p);
  const isSameOrUnder = (parentDir, childPath) => {
    const rel = relative(normCmpPath(parentDir), normCmpPath(childPath));
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  };
  const OUT_RESERVED_FILES = new Set([
    "recon.json",
    "tokens.json",
    "runtime.json",
    "figma-diff.json",
    "figma-diff.md",
    "audit-diff.md",
    "audit-summary.json",
    "audit-summary.md",
  ]);
  const isOutFileCollision = (dirPath, filePath) => {
    if (isSameOrUnder(filePath, dirPath)) return true;
    if (!isSameOrUnder(dirPath, filePath)) return false;
    const rel = relative(normCmpPath(dirPath), normCmpPath(filePath));
    const firstSeg = rel.split(/[\\/]/)[0];
    return Boolean(firstSeg && OUT_RESERVED_FILES.has(firstSeg));
  };
  if (canonOutDir && canonSarif && isOutFileCollision(canonOutDir, canonSarif)) {
    throw new Error(`Output path collision between --out and --sarif: ${absSarif}`);
  }
  if (canonOutDir && canonHtml && isOutFileCollision(canonOutDir, canonHtml)) {
    throw new Error(`Output path collision between --out and --html: ${absHtml}`);
  }
  if (canonSarif && canonHtml && (isSameOrUnder(canonSarif, canonHtml) || isSameOrUnder(canonHtml, canonSarif))) {
    throw new Error(`Output path collision between --sarif and --html: ${absSarif}`);
  }
  if (outDir && existsSync(outDir)) {
    for (const reserved of OUT_RESERVED_FILES) {
      const resPath = join(outDir, reserved);
      if (existsSync(resPath)) {
        const canonRes = canonicalizeOutputPath(resPath);
        if (canonSarif && (isSameOrUnder(canonRes, canonSarif) || isSameOrUnder(canonSarif, canonRes))) {
          throw new Error(`Output path collision between --out/${reserved} and --sarif: ${resPath}`);
        }
        if (canonHtml && (isSameOrUnder(canonRes, canonHtml) || isSameOrUnder(canonHtml, canonRes))) {
          throw new Error(`Output path collision between --out/${reserved} and --html: ${resPath}`);
        }
      }
    }
  }
  // Outputs are confined against the audit target and against the repository that holds it: with a subdirectory target,
  // a path elsewhere in the repository must not leave it through a committed symlink (reports -> /somewhere/else).
  const outRepoRoot = findGitRoot(target);
  const outGuardRoots = outRepoRoot && resolve(outRepoRoot) !== resolve(target) ? [target, outRepoRoot] : [target];
  const guardOutput = (assertFn, path, label, extra = {}) => outGuardRoots.forEach((rootDir) => assertFn(path, label, { rootDir, ...extra }));
  if (outDir) guardOutput(assertWritableOutputDir, opts.outDir, "--out", { allowEqualRoot: true });
  if (absSarif) guardOutput(assertWritableOutputFile, opts.sarifPath, "--sarif");
  if (absHtml) guardOutput(assertWritableOutputFile, opts.htmlPath, "--html");
  // D7: extra report files follow the --sarif output-path rules.
  const extraReports = [
    ["junit", "junitPath", "--junit"],
    ["gitlab", "gitlabCodeQualityPath", "--gitlab-codequality"],
    ["metrics", "metricsPath", "--metrics"],
    ["wcag", "wcagSummaryPath", "--wcag-summary"],
    ["ndjson", "findingsNdjsonPath", "--findings-ndjson"],
  ]
    .map(([kind, key, label]) => ({ kind, key, label, abs: rawOptPath(opts[key], label) }))
    .filter((r) => r.abs);
  const takenReportPaths = [canonSarif, canonHtml].filter(Boolean);
  for (const r of extraReports) {
    const canonReport = canonicalizeOutputPath(r.abs);
    if (
      (canonOutDir && isOutFileCollision(canonOutDir, canonReport)) ||
      takenReportPaths.some((p) => isSameOrUnder(p, canonReport) || isSameOrUnder(canonReport, p))
    ) {
      throw new Error(`Output path collision between ${r.label} and another output: ${r.abs}`);
    }
    takenReportPaths.push(canonReport);
    guardOutput(assertWritableOutputFile, opts[r.key], r.label);
  }
  if (outDir && existsSync(outDir)) {
    for (const reserved of OUT_RESERVED_FILES) {
      guardOutput(assertWritableOutputFile, join(outDir, reserved), `--out/${reserved}`);
    }
    if (opts.annotateFailures) {
      guardOutput(assertWritableOutputFile, join(outDir, "annotated-1.png"), "--out/annotated-1.png");
      for (const entryName of readdirSync(outDir)) {
        if (/^annotated-.*\.png$/i.test(entryName)) {
          guardOutput(assertWritableOutputFile, join(outDir, entryName), `--out/${entryName}`);
        }
      }
    }
  }
  const rawScopeVal = typeof opts.scope === "string" ? opts.scope.trim() : "";
  const scopeIsNewKeyword = rawScopeVal.toLowerCase() === "new";
  const scopeNew = Boolean(opts.scopeNew || scopeIsNewKeyword);
  const dirScopeArg = scopeIsNewKeyword ? undefined : opts.scope;
  const { normScope, scopedDir } = resolveScopedDir(target, dirScopeArg);
  if ((scopeNew || opts.failOnNew) && !opts.findingBaselinePath) {
    throw new Error("Options '--scope new' / '--scope-new' and '--fail-on-new' require '--finding-baseline <path>'.");
  }
  const normalizedDsCss =
    opts.dsCss === undefined || opts.dsCss === null ? [] : Array.isArray(opts.dsCss) ? opts.dsCss : [opts.dsCss];
  if (normalizedDsCss.some((entry) => typeof entry !== "string" || entry.trim().length === 0 || entry.split(",").some((p) => p.trim().length === 0))) {
    throw new Error("Parameter '--ds-css' must be a non-empty file path.");
  }
  if (normalizedDsCss.length > 0) {
    discoverExternalDsCss(scopedDir, normalizedDsCss, [target]);
  }
  const isPlainObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
  let findingBaselineDoc = null;
  if (opts.findingBaselinePath) {
    const absFb = resolve(opts.findingBaselinePath);
    let fbLst = null;
    try {
      fbLst = lstatSync(absFb);
    } catch (err) {
      if (err?.code === "ENOTDIR") {
        throw new Error(`--finding-baseline parent is not a directory: ${dirname(absFb)}`);
      }
      if (err?.code !== "ENOENT") throw err;
    }
    if (fbLst?.isSymbolicLink() && !existsSync(absFb)) {
      throw new Error(`--finding-baseline file is a broken symlink: ${absFb}`);
    }
    if (!existsSync(absFb) || !statSync(absFb).isFile()) {
      throw new Error(`--finding-baseline file not found or not a regular file: ${absFb}`);
    }
    try {
      findingBaselineDoc = JSON.parse(readBoundedUtf8(absFb, 50_000_000, "--finding-baseline"));
    } catch (err) {
      throw new Error(`--finding-baseline invalid JSON in ${absFb}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!isFindingBaselineDoc(findingBaselineDoc)) {
      throw new Error(`--finding-baseline ${absFb} is not a valid dsaf-finding-baseline/2 (or legacy dsaf-baseline/1) file.`);
    }
  }
  let diffClassification = null;
  if (opts.changed) {
    const baseRef = String(opts.changed).trim();
    const diffText = runGitDiff(target, baseRef);
    const classified = classifyVisualDiff(diffText);
    diffClassification = {
      schema: classified.schema,
      baseRef,
      bucket: classified.bucket,
      score: classified.score,
      appearanceOnly: classified.appearanceOnly,
      signals: classified.signals,
      interactionAffectingReasons: classified.interactionAffectingReasons,
      recommendedChecks: classified.recommendedChecks,
      changedFiles: classified.changedFiles,
    };
  }
  // --changed-lines: computed before any scan, so a bad ref or a non-git target fails fast (exit 2), never gates nothing.
  const changedLineMap = opts.changedLines ? gitChangedLines(target, String(opts.changedLines).trim()) : null;
  if (opts.baselinePath && opts.currentPath) {
    const scoreDocs = [];
    for (const [bPath, bLabel] of [
      [opts.baselinePath, "--baseline"],
      [opts.currentPath, "--current"],
    ]) {
      const absScore = resolve(bPath);
      let sLst = null;
      try {
        sLst = lstatSync(absScore);
      } catch (err) {
        if (err?.code === "ENOTDIR") {
          throw new Error(`${bLabel} parent is not a directory: ${dirname(absScore)}`);
        }
        if (err?.code !== "ENOENT") throw err;
      }
      if (sLst?.isSymbolicLink() && !existsSync(absScore)) {
        throw new Error(`${bLabel} file is a broken symlink: ${absScore}`);
      }
      if (!existsSync(absScore) || !statSync(absScore).isFile()) {
        throw new Error(`${bLabel} file not found or not a regular file: ${absScore}`);
      }
      let parsedScore;
      try {
        parsedScore = JSON.parse(readBoundedUtf8(absScore, 20_000_000, bLabel));
      } catch (err) {
        throw new Error(`${bLabel} invalid JSON in ${absScore}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (
        !isPlainObj(parsedScore) ||
        parsedScore.schema !== "dsaf-scores/2" ||
        !isPlainObj(parsedScore.criteria?.before) ||
        !isPlainObj(parsedScore.phases?.before)
      ) {
        throw new Error(`${bLabel} ${absScore} is not a valid dsaf-scores/2 scorecard output.`);
      }
      scoreDocs.push(parsedScore);
    }
    diffScorecards(scoreDocs[0], scoreDocs[1], "before");
  }
  const trimmedUrl = opts.url ? String(opts.url).trim() : null;
  const trimmedStorybook = opts.storybook ? String(opts.storybook).trim() : null;
  const trimmedCdp = opts.cdp ? String(opts.cdp).trim() : null;
  if (trimmedCdp && (trimmedUrl || trimmedStorybook)) {
    throw new Error("Cannot combine '--cdp' with '--url' or '--storybook'.");
  }
  if (opts.routes !== undefined && opts.routes !== null) {
    if (!trimmedUrl || !/^https?:\/\//i.test(trimmedUrl)) {
      throw new Error("Parameter '--routes' requires an http(s):// '--url' target.");
    }
    let routeBaseUrl;
    try {
      routeBaseUrl = new URL(trimmedUrl);
    } catch {
      throw new Error(`Invalid runtime --url: ${opts.url}`);
    }
    if ((routeBaseUrl.protocol !== "http:" && routeBaseUrl.protocol !== "https:") || !routeBaseUrl.hostname) {
      throw new Error(`Invalid runtime --url (hostname required): ${opts.url}`);
    }
    if (String(opts.routes).split(",").some((s) => !s.trim())) {
      throw new Error(`Parameter '--routes' must contain non-empty comma-separated route paths (got '${opts.routes}').`);
    }
    expandRouteTargets([trimmedUrl], opts.routes);
  }
  if (trimmedUrl) {
    if (/^data:/i.test(trimmedUrl)) {
      if (!/^data:[^,]*,/i.test(trimmedUrl)) {
        throw new Error(`Invalid data: URL for --url: ${opts.url}`);
      }
    } else if (/^file:/i.test(trimmedUrl)) {
      let fsUrlPath;
      try {
        const fu = new URL(trimmedUrl);
        if (fu.protocol !== "file:") throw new Error("not file");
        fsUrlPath = fileURLToPath(fu);
      } catch {
        throw new Error(`Invalid file:// URL for --url: ${opts.url}`);
      }
      if (!existsSync(fsUrlPath) || !statSync(fsUrlPath).isFile()) {
        throw new Error(`Runtime --url file target not found or not a file: ${fsUrlPath}`);
      }
    } else if (/^https?:/i.test(trimmedUrl)) {
      if (!/^https?:\/\//i.test(trimmedUrl)) {
        throw new Error(`Invalid runtime --url (must start with http:// or https://): ${opts.url}`);
      }
      let u;
      try {
        u = new URL(trimmedUrl);
      } catch {
        throw new Error(`Invalid runtime --url: ${opts.url}`);
      }
      if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname) {
        throw new Error(`Invalid runtime --url (hostname required): ${opts.url}`);
      }
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(trimmedUrl) && !/^[a-z]:[\\/]/i.test(trimmedUrl)) {
      throw new Error(`Unsupported runtime --url scheme: ${opts.url}`);
    } else {
      const absUrl = resolve(trimmedUrl);
      let uLst = null;
      try {
        uLst = lstatSync(absUrl);
      } catch (err) {
        if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") throw err;
      }
      if (uLst?.isSymbolicLink() && !existsSync(absUrl)) {
        throw new Error(`Runtime --url target is a broken symlink: ${absUrl}`);
      }
      if (!existsSync(absUrl)) {
        throw new Error(`Runtime --url target not found: ${absUrl}`);
      }
      const stUrl = statSync(absUrl);
      if (stUrl.isDirectory()) {
        const nativeRealUrl = (realpathSync.native || realpathSync)(absUrl);
        const ciUrl = process.platform === "darwin" || process.platform === "win32";
        let hasHtml = false;
        for (const name of readdirSync(absUrl)) {
          if (!/\.html?$/i.test(name)) continue;
          try {
            const realEntry = (realpathSync.native || realpathSync)(join(absUrl, name));
            const relEntry = relative(ciUrl ? nativeRealUrl.toLowerCase() : nativeRealUrl, ciUrl ? realEntry.toLowerCase() : realEntry);
            if (relEntry === ".." || relEntry.startsWith(`..${sep}`) || isAbsolute(relEntry)) continue;
            if (statSync(realEntry).isFile()) {
              hasHtml = true;
              break;
            }
          } catch {}
        }
        if (!hasHtml) {
          throw new Error(`Runtime --url directory contains no HTML files: ${absUrl}`);
        }
      } else if (!stUrl.isFile()) {
        throw new Error(`Runtime --url target is not a file or directory: ${absUrl}`);
      }
    }
  }
  if (trimmedStorybook) {
    let localSbCandidate = null;
    if (/^https?:/i.test(trimmedStorybook)) {
      if (!/^https?:\/\//i.test(trimmedStorybook)) {
        throw new Error(`Invalid --storybook URL (must start with http:// or https://): ${opts.storybook}`);
      }
      let su;
      try {
        su = new URL(trimmedStorybook);
      } catch {
        throw new Error(`Invalid --storybook URL: ${opts.storybook}`);
      }
      if ((su.protocol !== "http:" && su.protocol !== "https:") || !su.hostname) {
        throw new Error(`Invalid --storybook URL (hostname required): ${opts.storybook}`);
      }
    } else if (/^file:/i.test(trimmedStorybook)) {
      try {
        const su = new URL(trimmedStorybook);
        if (su.protocol !== "file:") throw new Error("not file");
        localSbCandidate = fileURLToPath(su);
      } catch {
        throw new Error(`Invalid file:// URL for --storybook: ${opts.storybook}`);
      }
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(trimmedStorybook) && !/^[a-z]:[\\/]/i.test(trimmedStorybook)) {
      throw new Error(`Unsupported --storybook URL scheme: ${opts.storybook}`);
    } else {
      localSbCandidate = trimmedStorybook;
    }
    if (localSbCandidate !== null) {
      const absSb = resolve(localSbCandidate);
      let sbLst = null;
      try {
        sbLst = lstatSync(absSb);
      } catch (err) {
        if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") throw err;
      }
      if (sbLst?.isSymbolicLink() && !existsSync(absSb)) {
        throw new Error(`Storybook path is a broken symlink: ${absSb}`);
      }
      if (!existsSync(absSb) || !statSync(absSb).isFile()) {
        throw new Error(`Storybook path not found or not a file: ${absSb}`);
      }
      let sbParsed;
      try {
        sbParsed = JSON.parse(readBoundedUtf8(absSb, 20_000_000, "Storybook index"));
      } catch (err) {
        throw new Error(`Invalid Storybook JSON in ${absSb}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (!isPlainObj(sbParsed) || (!isPlainObj(sbParsed.entries) && !isPlainObj(sbParsed.stories))) {
        throw new Error(`Invalid Storybook index in ${absSb}: expected JSON object with 'entries' or 'stories'.`);
      }
      const siblingIframe = join(dirname(absSb), "iframe.html");
      if (!existsSync(siblingIframe) || !statSync(siblingIframe).isFile()) {
        throw new Error(`Local Storybook index requires sibling iframe.html next to ${absSb}`);
      }
      const storyEntries = Object.values(sbParsed.entries || sbParsed.stories || {}).filter(
        (e) => e && typeof e === "object" && (e.type || "story") === "story" && typeof e.id === "string" && e.id.trim().length > 0
      );
      if (!trimmedUrl && storyEntries.length === 0) {
        throw new Error(`Local Storybook index contains no story entries: ${absSb}`);
      }
    }
  }
  if (trimmedCdp) {
    const rawCdp = trimmedCdp;
    if (/^\d+$/.test(rawCdp)) {
      const port = Number(rawCdp);
      if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
        throw new Error(`Invalid --cdp port: ${opts.cdp}`);
      }
    } else {
      if (!/^(?:https?|wss?):\/\//i.test(rawCdp)) {
        throw new Error(`Invalid --cdp endpoint (must start with http(s):// or ws(s)://): ${opts.cdp}`);
      }
      let cu;
      try {
        cu = new URL(rawCdp);
      } catch {
        throw new Error(`Invalid --cdp endpoint: ${opts.cdp}`);
      }
      if (!["http:", "https:", "ws:", "wss:"].includes(cu.protocol) || !cu.hostname) {
        throw new Error(`Invalid --cdp endpoint (valid http/ws URL with hostname required): ${opts.cdp}`);
      }
    }
  }
  if (opts.axePath) {
    const absAxe = resolve(opts.axePath);
    if (!existsSync(absAxe) || !statSync(absAxe).isFile()) {
      throw new Error(`Axe script file not found: ${absAxe}`);
    }
  }
  if (opts.browser !== undefined && opts.browser !== null) {
    const normBrowser = String(opts.browser).trim().toLowerCase();
    if (normBrowser !== "chromium" && normBrowser !== "firefox" && normBrowser !== "webkit") {
      throw new Error(`Invalid --browser '${opts.browser}'. Expected 'chromium', 'firefox', or 'webkit'.`);
    }
    if (trimmedCdp && (normBrowser === "webkit" || normBrowser === "firefox")) {
      throw new Error(`Cannot combine '--cdp' with '--browser ${normBrowser}' (CDP requires Chromium).`);
    }
  }
  if (opts.maxAccentArea !== undefined && opts.maxAccentArea !== null) {
    const ma = Number(opts.maxAccentArea);
    if (!Number.isFinite(ma) || ma <= 0 || ma > 1) {
      throw new Error(`Invalid --max-accent-area '${opts.maxAccentArea}'. Expected a finite number > 0 and <= 1.`);
    }
  }
  if (opts.mask !== undefined && opts.mask !== null) {
    const maskParts = splitMaskSelectors(opts.mask);
    if (maskParts.length === 0 || maskParts.some((s) => !s)) {
      throw new Error(`Invalid --mask '${opts.mask}'. Expected comma-separated non-empty CSS selectors.`);
    }
  }
  const findSymlinkRoot = (dirPath) => {
    let cur = resolve(dirPath);
    let symRoot = null;
    while (true) {
      const par = dirname(cur);
      if (par === cur) break;
      try {
        if (dirname(par) !== par && lstatSync(cur).isSymbolicLink()) symRoot = par;
      } catch {}
      cur = par;
    }
    return symRoot;
  };
  const targetGitRoot = findGitRoot(target) || target;
  const rawBrandOpt = opts.brandPath ?? opts.brand;
  let resolvedBrandPath = null;
  if (rawBrandOpt) {
    const absBrand = resolve(rawBrandOpt);
    if (!existsSync(absBrand) || !statSync(absBrand).isFile()) {
      throw new Error(`DESIGN.md file not found for --brand: ${absBrand}`);
    }
    let brandLst = null;
    try {
      brandLst = lstatSync(absBrand);
    } catch {}
    const brandParentSymRoot = findSymlinkRoot(dirname(absBrand));
    const brandLexInsideTargetRoot = isSameOrUnder(resolve(targetGitRoot), absBrand);
    if (brandLexInsideTargetRoot || brandLst?.isSymbolicLink() || brandParentSymRoot) {
      const brandContainmentRoot = brandLexInsideTargetRoot
        ? targetGitRoot
        : brandParentSymRoot
        ? findGitRoot(brandParentSymRoot) || brandParentSymRoot
        : findGitRoot(dirname(absBrand)) || dirname(absBrand);
      resolveDesignMdTarget(absBrand, { containmentRoot: brandContainmentRoot });
    }
    readDesignMdBounded(absBrand);
    resolvedBrandPath = absBrand;
  }
  if (opts.executablePath) {
    const absExe = resolve(opts.executablePath);
    if (!existsSync(absExe) || !statSync(absExe).isFile()) {
      throw new Error(`Browser executable file not found: ${absExe}`);
    }
  }
  if (opts.figmaPath) {
    const absFigma = resolve(opts.figmaPath);
    let figLst;
    try {
      figLst = lstatSync(absFigma);
    } catch {
      throw new Error(`Figma variables file not found: ${absFigma}`);
    }
    if (figLst.isSymbolicLink()) {
      throw new Error(`Figma variables file must not be a symlink: ${absFigma}`);
    }
    if (!figLst.isFile()) {
      throw new Error(`Figma variables file not found (not a regular file): ${absFigma}`);
    }
    if (figLst.size > 10_000_000) {
      throw new Error(`Figma variables file exceeds 10 MB limit (${figLst.size} bytes): ${absFigma}`);
    }
    let figmaParsed;
    try {
      figmaParsed = JSON.parse(readFileSync(absFigma, "utf8"));
    } catch (err) {
      throw new Error(`Invalid Figma variables JSON in ${absFigma}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!figmaParsed || typeof figmaParsed !== "object" || Array.isArray(figmaParsed)) {
      throw new Error(`Invalid Figma variables JSON in ${absFigma}: expected a JSON object.`);
    }
  }
  if (opts.codeConnectDir) {
    const absCc = resolve(opts.codeConnectDir);
    if (!existsSync(absCc) || !statSync(absCc).isDirectory()) {
      throw new Error(`Code Connect directory not found: ${absCc}`);
    }
  }
  let resolvedDesignMdPath = null;
  let designMdContainmentRoot = null;
  if (opts.designMdPath) {
    const absDm = resolve(opts.designMdPath);
    let dmLst = null;
    try {
      dmLst = lstatSync(absDm);
    } catch (err) {
      if (err?.code === "ENOTDIR") {
        throw new Error(`DESIGN.md parent is not a directory: ${dirname(absDm)}`);
      }
      if (err?.code !== "ENOENT") throw err;
    }
    if (dmLst?.isSymbolicLink() && !existsSync(absDm)) {
      throw new Error(`DESIGN.md file is a broken symlink: ${absDm}`);
    }
    if (!existsSync(absDm)) {
      throw new Error(`DESIGN.md target not found: ${absDm}`);
    }
    const lexInsideTargetRoot = isSameOrUnder(resolve(targetGitRoot), absDm);
    if (statSync(absDm).isDirectory()) {
      const dmInDir = join(absDm, "DESIGN.md");
      if (!existsSync(dmInDir) || !statSync(dmInDir).isFile()) {
        throw new Error(`No DESIGN.md found in directory: ${absDm}`);
      }
      resolvedDesignMdPath = dmInDir;
      const dmSymRoot = findSymlinkRoot(absDm);
      designMdContainmentRoot = lexInsideTargetRoot
        ? targetGitRoot
        : dmSymRoot
        ? findGitRoot(dmSymRoot) || dmSymRoot
        : findGitRoot(absDm) || absDm;
      resolveDesignMdTarget(resolvedDesignMdPath, { containmentRoot: designMdContainmentRoot });
    } else if (statSync(absDm).isFile()) {
      resolvedDesignMdPath = absDm;
      const parentSymRoot = findSymlinkRoot(dirname(absDm));
      if (lexInsideTargetRoot || dmLst?.isSymbolicLink() || parentSymRoot) {
        designMdContainmentRoot = lexInsideTargetRoot
          ? targetGitRoot
          : parentSymRoot
          ? findGitRoot(parentSymRoot) || parentSymRoot
          : findGitRoot(dirname(absDm)) || dirname(absDm);
        resolveDesignMdTarget(resolvedDesignMdPath, { containmentRoot: designMdContainmentRoot });
      }
    } else {
      throw new Error(`DESIGN.md target is not a file: ${absDm}`);
    }
  } else {
    const autoCandidates = normScope ? [join(scopedDir, "DESIGN.md"), join(target, "DESIGN.md")] : [join(target, "DESIGN.md")];
    const nativeReal = (p) => (realpathSync.native ? realpathSync.native(p) : realpathSync(p));
    const rootReal = nativeReal(target);
    for (const cand of autoCandidates) {
      if (!existsSync(cand)) continue;
      try {
        if (!statSync(cand).isFile()) continue;
        const candReal = nativeReal(cand);
        if (isSameOrUnder(rootReal, candReal)) {
          resolvedDesignMdPath = cand;
          break;
        }
      } catch {}
    }
  }
  let tempRtDir = null;
  let finishHookWorkers = null;
  const textCacheHandle = createBoundedReadTextCache();
  const { readText } = textCacheHandle;

  try {
    // 1. Step 0 Read-Only Recon (in-memory first so failed persona validation never writes partial artifacts)
    // This run's own outputs (the files it writes into --out, every explicit report path, a dedicated cache directory)
    // never count as project files, even before a first run has stamped them; earlier runs are caught by their marker.
    const runOutputFiles = new Set();
    const runOutputDirs = [];
    const outDirKeys = new Set();
    const addRunOutputPath = (p, into) => {
      for (const v of new Set([resolve(p), canonicalizeOutputPath(resolve(p))])) into(v);
    };
    if (outDir) {
      addRunOutputPath(outDir, (v) => outDirKeys.add(normCmpPath(v)));
      for (const reserved of OUT_RESERVED_FILES) addRunOutputPath(join(outDir, reserved), (v) => runOutputFiles.add(normCmpPath(v)));
    }
    for (const p of [absSarif, absHtml, ...extraReports.map((r) => r.abs)]) {
      if (p) addRunOutputPath(p, (v) => runOutputFiles.add(normCmpPath(v)));
    }
    if (opts.cacheDir && !isSameOrUnder(resolve(opts.cacheDir), target)) addRunOutputPath(opts.cacheDir, (v) => runOutputDirs.push(v));
    const isRunOutput = (full, real) =>
      [full, real].some(
        (p) =>
          Boolean(p) &&
          (runOutputFiles.has(normCmpPath(p)) ||
            runOutputDirs.some((d) => isSameOrUnder(d, p)) ||
            (outDirKeys.has(normCmpPath(dirname(p))) && /^annotated-.*\.png$/i.test(basename(p))))
      );
    const workspaceFiles = walkWorkspace(target, { isRunOutput });
    const recon = analyzeDirectory(scopedDir, { precollectedFiles: workspaceFiles, readText });
    let rootRecon = null;
    if (normScope) {
      try {
        rootRecon = analyzeDirectory(target, { precollectedFiles: workspaceFiles, readText });
        const mergedPkgs = [
          ...new Set([...(recon.stack?.designSystemPackages || []), ...(rootRecon.stack?.designSystemPackages || [])]),
        ];
        recon.stack = {
          ...(recon.stack || {}),
          designSystemPackages: mergedPkgs,
          hasDtcgTokens: Boolean(recon.stack?.hasDtcgTokens || rootRecon.stack?.hasDtcgTokens),
          hasTailwindTheme: Boolean(recon.stack?.hasTailwindTheme || rootRecon.stack?.hasTailwindTheme),
          hasShadcnMarkers: Boolean(recon.stack?.hasShadcnMarkers || rootRecon.stack?.hasShadcnMarkers),
        };
        if (
          recon.recommendedMode === "P" &&
          (mergedPkgs.length > 0 || recon.stack.hasDtcgTokens || recon.stack.hasTailwindTheme || recon.stack.hasShadcnMarkers)
        ) {
          recon.recommendedMode = "C";
          recon.topologyLabel = "Mode C — Product-on-DS Conformance & Drift";
        }
      } catch {}
    }
    const personaLoaded = loadOrGeneratePersonas(target, recon);

    if (outDir) {
      writeValidatedOutputFile(join(outDir, "recon.json"), JSON.stringify(recon, null, 2) + "\n", { label: "--out/recon.json", rootDirs: outGuardRoots });
    }

    const hookTarget = scopedDir;
    const reportUnused = Boolean(opts.reportUnusedIgnores || opts.failOnUnusedIgnores);
    const earlyProfile = opts.profile || opts.config?.profile || opts.defaultProfile || "strict";
    if (typeof opts.ruleSet === "string" && !opts.ruleSet.trim()) {
      throw new Error("Option '--rule-set' cannot be empty. Omit the flag or pass a version such as 2026.12.");
    }
    const reqRuleSetEarly = opts.ruleSet !== undefined && opts.ruleSet !== null ? parseRuleSet(opts.ruleSet) : null;
    if (opts.config?.locked?.includes("profile") && opts.profile && opts.profile !== opts.config.profile) {
      throw new Error(`profile '${opts.profile}' conflicts with "profile": "${opts.config.profile ?? "unset"}", locked by ${opts.config.path || opts.config.lockedBy || "config"}`);
    }
    if (opts.config?.locked?.includes("ruleSet") && reqRuleSetEarly) {
      const reqRs = reqRuleSetEarly.join(".");
      const cfgRs = opts.config.ruleSet !== undefined && opts.config.ruleSet !== null ? parseRuleSet(opts.config.ruleSet)?.join(".") : null;
      if (reqRs !== cfgRs) {
        throw new Error(`ruleSet '${reqRs}' conflicts with "ruleSet": "${cfgRs ?? "unset"}", locked by ${opts.config.path || opts.config.lockedBy || "config"}`);
      }
    }
    const reqMaxBytesEarly = opts.maxFileBytes ?? opts.maxFileSize;
    if (opts.config?.locked?.includes("maxFileSize") && reqMaxBytesEarly !== undefined && reqMaxBytesEarly !== null && reqMaxBytesEarly !== opts.config.maxFileSize) {
      throw new Error(`maxFileSize '${reqMaxBytesEarly}' conflicts with "maxFileSize": ${opts.config.maxFileSize ?? "unset"}, locked by ${opts.config.path || opts.config.lockedBy || "config"}`);
    }
    if (opts.config?.locked?.includes("failOnUnanalysed") && opts.failOnUnanalysed !== undefined && opts.failOnUnanalysed !== null && Boolean(opts.failOnUnanalysed) !== Boolean(opts.config.failOnUnanalysed)) {
      throw new Error(`failOnUnanalysed '${Boolean(opts.failOnUnanalysed)}' conflicts with "failOnUnanalysed": ${Boolean(opts.config.failOnUnanalysed)}, locked by ${opts.config.path || opts.config.lockedBy || "config"}`);
    }
    const earlyRuleSet = reqRuleSetEarly || parseRuleSet(opts.config?.ruleSet);
    const cfgIgnoredEarly = ignoreMatcher(opts.config || null);
    const cfgDirEarly = opts.config?.path ? dirname(opts.config.path) : target;
    const isCfgIgnoredRelTarget = (fileOrRel) => {
      if (!opts.config?.ignores?.length || !fileOrRel) return false;
      const relCfg = relative(cfgDirEarly, resolve(target, String(fileOrRel))).replace(/\\/g, "/");
      return Boolean(relCfg && relCfg !== ".." && !relCfg.startsWith("../") && !isAbsolute(relCfg) && cfgIgnoredEarly(relCfg));
    };
    const subScanFiles = workspaceFiles.filter((wf) => !isCfgIgnoredRelTarget(wf.abs || wf.full || wf.rel));
    if (Array.isArray(workspaceFiles.__failed)) subScanFiles.__failed = workspaceFiles.__failed;
    const hookOptions = {
      tier: "all",
      dsCss: normalizedDsCss,
      dsCssBaseDir: target,
      configBaseDir: target,
      includeDemos: Boolean(opts.includeDemos),
      reportUnusedIgnores: reportUnused,
      rtl: Boolean(opts.rtl),
      precollectedFiles: workspaceFiles,
      readText,
      config: opts.config || null,
      profile: opts.profile,
      defaultProfile: earlyProfile,
      ruleSet: earlyRuleSet,
      jobs: opts.jobs,
      cacheDir: opts.cacheDir || null,
      ...(reqMaxBytesEarly !== undefined && reqMaxBytesEarly !== null ? { maxFileBytes: reqMaxBytesEarly } : {}),
    };
    // C5: with --jobs > 1 the per-file hook phase starts now in worker threads and runs while this thread does the
    // whole-repo phases (tokens, adoption, parity, ...); it is collected where the sequential scan used to run.
    finishHookWorkers = wantsWorkers(opts.jobs) ? startCheckTarget(hookTarget, hookOptions) : null;

    // 2. Token & Drift Audit + Component Adoption Scan
    // C5: with --jobs > 1 the token scan's per-file loop runs in workers too and the adoption scan (independent of
    // it, no side effects) uses that wait; its result or error is taken where the sequential call stands.
    let adoptionEarly = null;
    const runAdoption = () =>
      scanAdoption(target, {
        ...(normScope ? { scope: normScope } : {}),
        mode: recon.recommendedMode,
        recon: rootRecon || recon,
        precollectedFiles: subScanFiles,
        readText,
        config: opts.config || null,
        profile: opts.profile,
        defaultProfile: earlyProfile,
        ruleSet: earlyRuleSet,
        reportUnusedIgnores: Boolean(opts.reportUnusedIgnores || opts.failOnUnusedIgnores),
        ...(reqMaxBytesEarly !== undefined && reqMaxBytesEarly !== null ? { maxFileBytes: reqMaxBytesEarly } : {}),
      });
    const tokens = scanTarget(target, {
      includeDemos: Boolean(opts.includeDemos),
      scope: normScope || undefined,
      reportUnusedIgnores: Boolean(opts.reportUnusedIgnores || opts.failOnUnusedIgnores),
      dsCss: normalizedDsCss,
      fallbackTokenRoot: normScope ? target : undefined,
      precollectedFiles: subScanFiles,
      readText,
      config: opts.config || null,
      profile: opts.profile,
      defaultProfile: earlyProfile,
      ruleSet: earlyRuleSet,
      jobs: opts.jobs,
      ...(reqMaxBytesEarly !== undefined && reqMaxBytesEarly !== null ? { maxFileBytes: reqMaxBytesEarly } : {}),
      whileWorkersRun: () => {
        try {
          adoptionEarly = { value: runAdoption() };
        } catch (error) {
          adoptionEarly = { error };
        }
      },
    });
    const tokensPath = outDir ? join(outDir, "tokens.json") : null;
    if (tokensPath) writeValidatedOutputFile(tokensPath, JSON.stringify(tokens, null, 2) + "\n", { label: "--out/tokens.json", rootDirs: outGuardRoots });

    if (adoptionEarly?.error) throw adoptionEarly.error;
    const adoption = adoptionEarly ? adoptionEarly.value : runAdoption();
    const compParity = auditComponentParity(hookTarget, {
      mode: adoption.mode || recon.recommendedMode,
      recon: normScope ? recon : rootRecon || recon,
      precollectedFiles: subScanFiles,
      readText,
    });
    const bilingualParity = auditBilingualParity(hookTarget);
    const llmsTxtCheck = checkLlmsTxt(hookTarget, {
      mode: adoption.mode || recon.recommendedMode,
      recon: normScope ? recon : rootRecon || recon,
      precollectedFiles: subScanFiles,
      readText,
    });

    // 3. Optional Runtime Audit (skipped when --changed classifies PR as logic-only unless URL/Storybook/CDP forced)
    const runtimeExplicitlyForced = Boolean(trimmedUrl || trimmedStorybook || trimmedCdp);
    const runtimeSkippedByDiff = Boolean(diffClassification && diffClassification.bucket === "logic-only" && !runtimeExplicitlyForced);
    const skippedChecks = Array.isArray(opts.skippedChecks) ? [...opts.skippedChecks] : [];
    let runtime = null;
    let runtimePassed = true;
    let runtimeFileForDiff = null;
    if (runtimeExplicitlyForced && !runtimeSkippedByDiff) {
      const rtPath = outDir ? join(outDir, "runtime.json") : null;
      if (rtPath) {
        if (existsSync(rtPath)) rmSync(rtPath, { force: true });
        runtimeFileForDiff = rtPath;
      }
      const rtArgs = buildRuntimeArgs({
        ...opts,
        profile: opts.profile,
      defaultProfile: earlyProfile,
        ruleSet: earlyRuleSet ? earlyRuleSet.join(".") : undefined,
        rootDir: target,
        surfaceMode: recon.surfaceMode,
        brandPath: resolvedBrandPath || opts.brandPath || opts.brand,
        url: trimmedUrl,
        storybook: trimmedStorybook,
        cdp: trimmedCdp,
      }, rtPath);
      const execSubScript = typeof opts._runSubScriptForTest === "function" ? opts._runSubScriptForTest : runSubScript;
      const rtRes = execSubScript("audit-runtime.mjs", rtArgs);
      runtimePassed = rtRes.status === 0;
      if (rtRes.error) {
        throw Object.assign(new Error(`runtime audit failed: ${rtRes.error.message}`), { exitCode: 3 });
      }
      let rawRt;
      try {
        rawRt = rtPath && existsSync(rtPath) ? readBoundedUtf8(rtPath, 50_000_000, "runtime audit output") : rtRes.stdout;
      } catch (err) {
        throw Object.assign(new Error(`runtime audit output unreadable: ${err instanceof Error ? err.message : String(err)}`), { exitCode: 3 });
      }
      // With --json the runtime script reports a failure to start as a dsaf-error/1 envelope on stdout: that is not a report.
      const rtErrorEnvelope = !runtimePassed && /^\s*\{\s*"schema":\s*"dsaf-error\/1"/.test(rawRt || "");
      if (rawRt && rawRt.trim().startsWith("{") && !rtErrorEnvelope) {
        try {
          runtime = JSON.parse(rawRt);
        } catch (err) {
          throw Object.assign(new Error(`runtime audit returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`), { exitCode: 3 });
        }
        if (!runtimeFileForDiff && (opts.figmaPath || resolvedDesignMdPath)) {
          tempRtDir = mkdtempSync(join(tmpdir(), "dsaf-rt-diff-"));
          runtimeFileForDiff = join(tempRtDir, "runtime.json");
          writeFileSync(runtimeFileForDiff, rawRt, "utf8");
        }
      } else if (!runtimePassed) {
        const missingPlaywright = /Playwright not found|Executable doesn't exist|browserType\.launch/i.test(`${rtRes.stderr || ""}\n${rtErrorEnvelope ? rawRt : ""}`);
        if (missingPlaywright && opts.allowSoftSkip) {
          runtimePassed = true;
          skippedChecks.push({ check: "runtime", reason: "Playwright/browser unavailable" });
        } else {
          const rtErr = new Error(
            `runtime audit failed: ${(rtRes.stderr || rtRes.stdout || "unknown runtime error").trim()}${missingPlaywright && !opts.allowSoftSkip ? " (pass --allow-soft-skip to continue without the browser checks)" : ""}`
          );
          if (rtRes.status === 3 || rtRes.status === null) rtErr.exitCode = 3;
          throw rtErr;
        }
      }
    }
    // A logic-only diff with no --url/--storybook/--cdp skips nothing: no runtime scan was asked for.

    // 4. Optional DESIGN.md Audit & 2/3/4-Vertex Triangulation
    let designMdReport = null;
    if (resolvedDesignMdPath) {
      const dmOpts = opts.designMdPath
        ? (designMdContainmentRoot ? { containmentRoot: designMdContainmentRoot } : {})
        : { rootDir: target };
      designMdReport = auditDesignMd(resolvedDesignMdPath, dmOpts);
    }

    let figmaDiff = null;
    if (opts.figmaPath) {
      figmaDiff = compareVertices({
        figmaPath: opts.figmaPath,
        tokensArg: scopedDir,
        fallbackTokenRoot: normScope ? target : null,
        codeConnectDir: opts.codeConnectDir || null,
        runtimePath: runtimeFileForDiff,
        prefix: opts.prefix || null,
        designMdPath: resolvedDesignMdPath,
      });
      if (outDir) {
        writeValidatedOutputFile(join(outDir, "figma-diff.json"), JSON.stringify(figmaDiff, null, 2) + "\n", { label: "--out/figma-diff.json", rootDirs: outGuardRoots });
        writeValidatedOutputFile(join(outDir, "figma-diff.md"), renderFigmaMarkdown(figmaDiff), { label: "--out/figma-diff.md", rootDirs: outGuardRoots });
      }
    } else if (runtimeFileForDiff && resolvedDesignMdPath) {
      figmaDiff = compareDefinedToShipped({
        tokensArg: scopedDir,
        fallbackTokenRoot: normScope ? target : null,
        codeConnectDir: opts.codeConnectDir || null,
        runtimePath: runtimeFileForDiff,
        prefix: opts.prefix || null,
        designMdPath: resolvedDesignMdPath,
      });
      if (outDir) {
        writeValidatedOutputFile(join(outDir, "figma-diff.json"), JSON.stringify(figmaDiff, null, 2) + "\n", { label: "--out/figma-diff.json", rootDirs: outGuardRoots });
        writeValidatedOutputFile(join(outDir, "figma-diff.md"), renderFigmaMarkdown(figmaDiff), { label: "--out/figma-diff.md", rootDirs: outGuardRoots });
      }
    }

    // 5. Optional Regression Diff (pair completeness validated up front before writes)
    let regressionDiff = null;
    let regressionPassed = true;
    if (opts.baselinePath && opts.currentPath) {
      const diffArgs = ["--baseline", resolve(opts.baselinePath), "--current", resolve(opts.currentPath)];
      if (opts.crossOsRatchet) diffArgs.push("--cross-os-ratchet");
      else if (opts.ratchetTolerance !== undefined && opts.ratchetTolerance !== null) diffArgs.push("--ratchet-tolerance", String(opts.ratchetTolerance));
      const diffOutPath = outDir ? join(outDir, "audit-diff.md") : null;
      if (diffOutPath) {
        if (existsSync(diffOutPath)) rmSync(diffOutPath, { force: true });
        diffArgs.push("--out", diffOutPath);
      }
      const execDiffScript = typeof opts._runSubScriptForTest === "function" ? opts._runSubScriptForTest : runSubScript;
      const diffRes = execDiffScript("audit-diff.mjs", diffArgs);
      if (diffRes.error) {
        throw Object.assign(new Error(`audit-diff failed: ${diffRes.error.message}`), { exitCode: 3 });
      }
      if (diffRes.status !== 0 && diffRes.status !== 1) {
        const errDetail = String(diffRes.stderr || diffRes.stdout || `exit code ${diffRes.status ?? "null"}`).trim();
        const diffErr = new Error(`audit-diff failed fatally: ${errDetail}`);
        if (diffRes.status === 3 || diffRes.status === null) diffErr.exitCode = 3;
        throw diffErr;
      }
      regressionPassed = diffRes.status === 0;
      const diffStderr = String(diffRes.stderr || "").trim();
      const diffStdout = String(diffRes.stdout || "").trim();
      const diffOutput = [diffStdout, diffStderr].filter(Boolean).join("\n");
      const stderrLines = diffStderr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const stdoutLines = diffStdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const diffSummary =
        stderrLines.find((l) => l.startsWith("[audit-diff]")) ||
        stderrLines[0] ||
        stdoutLines.find((l) => l.startsWith("[audit-diff]")) ||
        stdoutLines.find((l) => !/^#+\s/.test(l)) ||
        "Scorecard regression detected against baseline.";
      regressionDiff = {
        passed: regressionPassed,
        summary: diffSummary,
        output: diffOutput,
        reportFile: diffOutPath && existsSync(diffOutPath) ? diffOutPath : null,
      };
    }

    const hookRes = finishHookWorkers ? finishHookWorkers() : checkTarget(hookTarget, hookOptions);
    finishHookWorkers = null;
    for (const badDir of workspaceFiles.__failed || []) {
      const relStr = String(badDir.path || ".").replace(/\\/g, "/");
      if (!normScope || relStr === "." || relStr === normScope || relStr.startsWith(`${normScope}/`)) {
        hookRes.files.failed.push(badDir);
        hookRes.files.failedCount++;
      }
    }
    for (const bad of tokens.invalidTokenFiles || []) {
      hookRes.files.failed.push(bad);
      hookRes.files.failedCount++;
    }
    // DSAF's own outputs left out of discovery are counted under their own reason, not as analysed or excluded files.
    const generatedInScope = (workspaceFiles.__generated || [])
      .filter((rel) => !normScope || rel.startsWith(`${normScope}/`))
      .map((rel) => (normScope ? rel.slice(normScope.length + 1) : rel)); // relative to the scanned directory, like files.excluded
    if (generatedInScope.length > 0) {
      const allGenerated = [...(hookRes.files.generated || []), ...generatedInScope].sort((a, b) => a.localeCompare(b, "en"));
      hookRes.files.generatedCount = (hookRes.files.generatedCount || 0) + generatedInScope.length;
      hookRes.files.generated = allGenerated.slice(0, 200);
    }
    textCacheHandle.clear();
    workspaceFiles.length = 0;
    const relScopedFile = (f) => {
      const s = String(f || "");
      if (!s) return "";
      const abs = isAbsolute(s) ? s : resolve(hookTarget, s);
      return relative(target, abs).replace(/\\/g, "/");
    };
    const tokenActive = (tokens.ciFindings?.active || [])
      .filter((f) => reportUnused || f.ruleId !== "dsaf/unused-ignore")
      .map((f) => ({ ...f, file: relScopedFile(f.file) }));
    const tokenWaived = (tokens.ciFindings?.waived || []).map((w) => ({ ...w, file: relScopedFile(w.file) }));
    const hookWaived = (hookRes.waived || []).map((w) => ({ ...w, file: relScopedFile(w.file) }));

    const REJECTED_WAIVER_RULES = new Set(["dsaf/floor-waiver-rejected", "dsaf/waiver-reason-weak"]);
    const rejectedTarget = (f) => f.targetRuleId || f.message?.match(/'(dsaf\/[^']+)'/)?.[1] || "";
    const tokenHandledLocs = new Set([
      ...tokenWaived.map((w) => `${w.file}:${w.waiverLine || w.line}:${w.ruleId}`),
      ...tokenActive.filter((f) => REJECTED_WAIVER_RULES.has(f.ruleId)).map((f) => `${f.file}:${f.line}:${rejectedTarget(f)}`),
    ]);
    const hookActive = (hookRes.active || [])
      .filter((f) => reportUnused || f.ruleId !== "dsaf/unused-ignore")
      .map((hf) => ({ ...hf, file: relScopedFile(hf.file) }));
    // C3: the scanners' own lists are not read again; release them so large runs do not hold every finding twice.
    if (tokens.ciFindings) tokens.ciFindings.active = [];
    hookRes.active = [];
    const hookHandledLocs = new Set([
      ...hookWaived.map((w) => `${w.file}:${w.waiverLine || w.line}:${w.ruleId}`),
      ...hookActive.filter((f) => REJECTED_WAIVER_RULES.has(f.ruleId)).map((f) => `${f.file}:${f.line}:${rejectedTarget(f)}`),
    ]);

    const rawFindings = [];
    const tokenKeyCounts = new Map();
    const dedupKey = (f) =>
      f.ruleId === "dsaf/unused-ignore" || f.ruleId === "dsaf/waiver-malformed" || REJECTED_WAIVER_RULES.has(f.ruleId)
        ? `${f.file}:${f.line}:${f.ruleId}:${rejectedTarget(f)}`
        : `${f.file}:${f.line}:${f.ruleId}`;
    const tokenByKey = new Map();
    for (const tf of tokenActive) {
      if (tf.ruleId === "dsaf/unused-ignore" && hookHandledLocs.has(`${tf.file}:${tf.line}:${tf.targetRuleId || ""}`)) {
        continue;
      }
      const k = dedupKey(tf);
      tokenKeyCounts.set(k, (tokenKeyCounts.get(k) || 0) + 1);
      if (tokenByKey.has(k)) tokenByKey.get(k).push(tf);
      else tokenByKey.set(k, [tf]);
      rawFindings.push(tf);
    }

    for (const hf of hookActive) {
      if (hf.ruleId === "dsaf/unused-ignore" && tokenHandledLocs.has(`${hf.file}:${hf.line}:${hf.targetRuleId || ""}`)) {
        continue;
      }
      const key = dedupKey(hf);
      const rem = tokenKeyCounts.get(key) || 0;
      if (rem > 0) {
        tokenKeyCounts.set(key, rem - 1);
        // A7: the token scanner has no column; the hook finding it shadows does. Same key, same order on the line.
        const twin = tokenByKey.get(key)[tokenByKey.get(key).length - rem];
        if (hf.column !== undefined && twin.column === undefined) twin.column = hf.column;
        continue;
      }
      rawFindings.push(hf);
    }

    const tokenWaivedCounts = new Map();
    for (const w of tokenWaived) {
      if (isCfgIgnoredRelTarget(w.file)) continue;
      const k = `${w.file}:${w.line}:${w.ruleId}`;
      tokenWaivedCounts.set(k, (tokenWaivedCounts.get(k) || 0) + 1);
    }
    const hookWaivedCounts = new Map();
    for (const w of hookWaived) {
      const k = `${w.file}:${w.line}:${w.ruleId}`;
      hookWaivedCounts.set(k, (hookWaivedCounts.get(k) || 0) + 1);
    }
    let waivedTotal = 0;
    for (const k of new Set([...tokenWaivedCounts.keys(), ...hookWaivedCounts.keys()])) {
      waivedTotal += Math.max(tokenWaivedCounts.get(k) || 0, hookWaivedCounts.get(k) || 0);
    }
    if (adoption) {
      const mapAdoptionFile = (f) => (f === (normScope || ".") ? f : relScopedFile(f) || f || ".");
      waivedTotal += (adoption.waivedFindings || []).filter((w) => !isCfgIgnoredRelTarget(w?.file ? mapAdoptionFile(w.file) : "")).length;
      const emittedRawKeys = new Set(rawFindings.map(dedupKey));
      for (const af of adoption.findings || []) {
        if (!af || !af.ruleId) continue;
        if (!reportUnused && af.ruleId === "dsaf/unused-ignore") continue;
        const mapped = {
          ...af,
          file: mapAdoptionFile(af.file),
          line: Number.isInteger(af.line) && af.line >= 1 ? af.line : 1,
        };
        const k = dedupKey(mapped);
        if (emittedRawKeys.has(k)) continue;
        rawFindings.push(mapped);
      }
    }

    let rtRawFindings = [];
    if (runtime) {
      const rtFileByLabel = new Map();
      for (const rf of runtime.files || []) {
        let rtFile = rf.file || "runtime";
        if (rf.sourcePath) {
          const relSrc = relative(target, rf.sourcePath).replace(/\\/g, "/");
          if (relSrc === "") rtFile = ".";
          else if (relSrc !== ".." && !relSrc.startsWith("../") && !isAbsolute(relSrc)) rtFile = relSrc;
        }
        if (rf.file) rtFileByLabel.set(rf.file, rtFile);
      }
      const floorFilesCovered = new Set();
      for (const rtf of runtime.findings || []) {
        if (!rtf || !rtf.ruleId) continue;
        const mappedFile = rtFileByLabel.get(rtf.file) || rtf.file || "runtime";
        if (rtf.tier === "floor") floorFilesCovered.add(rtf.file || mappedFile);
        const mappedRtf = {
          ...rtf,
          file: mappedFile,
          line: Number.isInteger(rtf.line) && rtf.line >= 1 ? rtf.line : 1,
        };
        rtRawFindings.push(mappedRtf);
        rawFindings.push(mappedRtf);
      }
      if (!runtime.allPassed) {
        for (const rf of runtime.files || []) {
          if (rf.passed) continue;
          const rtFile = rtFileByLabel.get(rf.file) || rf.file || "runtime";
          if (floorFilesCovered.has(rf.file) || floorFilesCovered.has(rtFile)) continue;
          const failF = {
            ruleId: "dsaf/runtime-check-failed",
            tier: "floor",
            severity: "error",
            file: rtFile,
            line: 1,
            message: `Runtime verification failed (${rf.pageErrors?.length || 0} pageErrors, checks failed)`,
          };
          rtRawFindings.push(failF);
          rawFindings.push(failF);
        }
        if ((runtime.files || []).every((rf) => rf.passed) && floorFilesCovered.size === 0) {
          const genFailF = {
            ruleId: "dsaf/runtime-check-failed",
            tier: "floor",
            severity: "error",
            file: "runtime",
            line: 1,
            message: "Runtime wiring or screenshot diff check failed",
          };
          rtRawFindings.push(genFailF);
          rawFindings.push(genFailF);
        }
      }
    }
    if (regressionDiff && !regressionPassed) {
      const regMsg = String(regressionDiff.summary || "")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean);
      let regFile = "audit-diff.md";
      if (regressionDiff.reportFile) {
        const relReg = relative(target, regressionDiff.reportFile).replace(/\\/g, "/");
        if (relReg && relReg !== ".." && !relReg.startsWith("../") && !isAbsolute(relReg)) {
          regFile = relReg;
        }
      }
      rawFindings.push({
        ruleId: "dsaf/regression-detected",
        tier: "floor",
        severity: "error",
        file: regFile,
        line: 1,
        message: regMsg ? regMsg.slice(0, 240) : "Scorecard regression detected against baseline.",
      });
    }
    if (designMdReport) {
      const dmRel = relative(target, resolvedDesignMdPath).replace(/\\/g, "/");
      const dmFileDisplay = dmRel && dmRel !== ".." && !dmRel.startsWith("../") && !isAbsolute(dmRel) ? dmRel : designMdReport.file;
      for (const df of designMdReport.findings || []) {
        rawFindings.push({
          ...df,
          file: dmFileDisplay,
        });
      }
    }

    if (skippedChecks.length > 0) {
      for (const sc of skippedChecks) {
        rawFindings.push({
          ruleId: "dsaf/ci-soft-skip",
          tier: "reflex",
          severity: "warning",
          file: "ci",
          line: 1,
          message: `Skipped check '${typeof sc === "string" ? sc : sc.check || "unknown"}': ${typeof sc === "string" ? "soft-skip" : sc.reason || "soft-skip"}.`,
        });
      }
    }
    for (const pf of [
      ...(compParity.findings || []),
      ...(bilingualParity.findings || []),
      ...(llmsTxtCheck.findings || []),
    ]) {
      rawFindings.push({
        ...pf,
        file: pf.file ? (relScopedFile(pf.file) || pf.file) : ".",
        line: Number.isInteger(pf.line) && pf.line >= 1 ? pf.line : 1,
      });
    }

    // Receipt drift, stale provenance, manifest coverage: doctor's checks as findings (nothing when their files are absent).
    rawFindings.push(...integrityFindings(target, { scope: normScope || undefined, config: opts.config || null }));

    // ponytail: library default "strict" (every Floor rule plus axe best-practice rules); the CLI passes --profile (default wcag22-aa).
    const cfg = opts.config || null;
    const gateProfile = opts.profile || cfg?.profile || opts.defaultProfile || "strict";
    const cfgIgnored = ignoreMatcher(cfg);
    const cfgDir = cfg?.path ? dirname(cfg.path) : target;
    const profiled = applyConfigRules(
      applyGateProfile(rawFindings, gateProfile, { ruleSet: earlyRuleSet }),
      cfg
    ).filter((f) => {
      if (!f.file || !cfg?.ignores?.length) return true;
      const relCfg = relative(cfgDir, resolve(target, String(f.file))).replace(/\\/g, "/");
      return !(relCfg && relCfg !== ".." && !relCfg.startsWith("../") && !isAbsolute(relCfg) && cfgIgnored(relCfg));
    });
    // D5: central .dsaf/waivers.json over the merged findings of every scanner (final tiers, after profile and config).
    const centralWaivers = applyCentralWaivers(profiled, opts.waivers || null, {
      allowFloorWaivers: Boolean(cfg?.allowFloorWaivers),
      profile: gateProfile,
      ruleSet: earlyRuleSet || null,
      config: cfg,
      reportRoot: target,
      absPath: (f) => resolve(target, String(f.file || "")),
    });
    waivedTotal += centralWaivers.waived.length;
    const ciFindingsList = [...centralWaivers.active].sort((a, b) => {
      const ra = TIER_RANK[a.tier] ?? 9;
      const rb = TIER_RANK[b.tier] ?? 9;
      if (ra !== rb) return ra - rb;
      const fc = String(a.file || "").localeCompare(String(b.file || ""), "en");
      if (fc !== 0) return fc;
      return (a.line || 0) - (b.line || 0);
    });

    // C3: every element is an object this function created above, so personaIds is set in place (no third copy of 300k+ findings).
    for (const f of ciFindingsList) f.personaIds = mapFindingToPersonas(f, personaLoaded.list);
    const rawFindingsWithPersonas = ciFindingsList;

    // --changed-lines: mark every finding; only "pre-existing" ones are left out of the gate below.
    if (changedLineMap) {
      const rtKey = (f) => `${f.ruleId}\0${f.file || ""}\0${f.line || 0}\0${f.message || ""}`;
      const rtKeys = new Set(rtRawFindings.map(rtKey));
      classifyFindingsByChangedLines(rawFindingsWithPersonas, changedLineMap, target, {
        isProjectFinding: (f) => rtKeys.has(rtKey(f)),
      });
    }
    const isGating = (f) => f.scope !== "pre-existing";

    let findingBaselineDiff = null;
    let effectiveFindings = rawFindingsWithPersonas;
    if (findingBaselineDoc) {
      const bDiff = diffFindingsAgainstBaseline(rawFindingsWithPersonas, findingBaselineDoc, {
        repoRoot: target,
        crossOsRatchet: Boolean(opts.crossOsRatchet),
        profile: gateProfile,
        ruleSet: opts.ruleSet || cfg?.ruleSet,
      });
      findingBaselineDiff = {
        schema: bDiff.schema,
        baselineFile: opts.findingBaselinePath,
        scopeNew,
        passed: bDiff.passed,
        totalCurrent: bDiff.totalCurrent,
        baselineSchema: bDiff.baselineSchema,
        ...(bDiff.notice ? { notice: bDiff.notice } : {}),
        ...(bDiff.baselineMismatch ? { baselineMismatch: bDiff.baselineMismatch } : {}),
        baselinedCount: bDiff.baselinedCount,
        baselinedByTier: bDiff.baselinedByTier,
        newCount: bDiff.newCount,
        resolvedCount: bDiff.resolvedCount,
        movedCount: bDiff.movedCount,
        newFindings: bDiff.newFindings,
        movedFindings: bDiff.movedFindings,
        resolvedBaselineEntries: bDiff.resolvedBaselineEntries,
        ...(bDiff.ratchet ? { ratchet: bDiff.ratchet } : {}),
      };
      // --changed-lines + baseline: a finding gates only when it is both not baselined and not pre-existing, so
      // --fail-on-new is re-decided over the new findings that gate (same rule and ratchet tolerance as the diff).
      if (changedLineMap) {
        const newGating = bDiff.newFindings.filter(isGating);
        const newFloor = newGating.filter((f) => String(f.tier || "").toLowerCase() === "floor").length;
        const newAdvisory = newGating.length - newFloor;
        const allowed = bDiff.ratchet?.newAllowed ?? 0;
        findingBaselineDiff.passed = newFloor === 0 && (newAdvisory === 0 || (allowed > 0 && newAdvisory <= allowed));
        findingBaselineDiff.newOnChangedLinesCount = newGating.length;
      }
      if (scopeNew) {
        effectiveFindings = bDiff.newFindings;
      }
      // dsaf/new-drift-finding: one Reflex summary per run for the new Floor/Reflex findings. It is added after the diff,
      // so a baseline can neither hide it nor match it; any gate it could fail is already failed by the findings it counts.
      const drift = bDiff.newFindings.filter((f) => (f.tier === "floor" || f.tier === "reflex") && isGating(f));
      if (drift.length > 0) {
        const fbRel = relative(target, resolve(opts.findingBaselinePath)).replace(/\\/g, "/");
        const [driftSummary] = applyConfigRules(
          applyGateProfile(
            [
              {
                ruleId: "dsaf/new-drift-finding",
                tier: "reflex",
                severity: "warning",
                file: fbRel && fbRel !== ".." && !fbRel.startsWith("../") && !isAbsolute(fbRel) ? fbRel : basename(fbRel),
                line: 1,
                message:
                  `${drift.length} new Floor/Reflex finding(s) not in the finding baseline: ` +
                  drift.slice(0, 3).map((f) => `${f.ruleId} at ${f.file}:${f.line || 1}`).join("; ") +
                  (drift.length > 3 ? ` (+${drift.length - 3} more)` : "") +
                  ". Fix them, or review and update the baseline.",
              },
            ],
            gateProfile,
            { ruleSet: earlyRuleSet }
          ),
          cfg
        );
        if (driftSummary) {
          driftSummary.personaIds = mapFindingToPersonas(driftSummary, personaLoaded.list);
          if (changedLineMap) driftSummary.scope = "project";
          const rank = TIER_RANK[driftSummary.tier] ?? 9;
          const at = effectiveFindings.findIndex((f) => (TIER_RANK[f.tier] ?? 9) >= rank);
          effectiveFindings = [...effectiveFindings.slice(0, at === -1 ? effectiveFindings.length : at), driftSummary, ...effectiveFindings.slice(at === -1 ? effectiveFindings.length : at)];
        }
      }
    }

    const effFailOn = opts.failOn || "floor";
    const blocksByFailOn = (tier) =>
      effFailOn === "none"
        ? false
        : effFailOn === "finish"
        ? tier === "floor" || tier === "reflex" || tier === "finish"
        : effFailOn === "reflex"
        ? tier === "floor" || tier === "reflex"
        : tier === "floor";
    if (runtime) {
      const rtOriginKey = (f) => `${f.ruleId}\0${f.file || ""}\0${f.line || 0}\0${f.message || ""}`;
      const rtOriginKeys = new Set(rtRawFindings.map(rtOriginKey));
      const rtBlocking = effectiveFindings.some((f) => rtOriginKeys.has(rtOriginKey(f)) && blocksByFailOn(f.tier));
      const rtUnstructuredFail = runtime.allPassed === false && rtRawFindings.length === 0 && effFailOn !== "none";
      runtimePassed = !rtBlocking && !rtUnstructuredFail;
    }
    const regressionGatePassed =
      !regressionDiff ||
      regressionPassed ||
      !effectiveFindings.some((f) => f.ruleId === "dsaf/regression-detected" && blocksByFailOn(f.tier));

    // --changed-lines: pre-existing findings stay in every output but are left out of the gate counts.
    const gatingFindings = changedLineMap ? effectiveFindings.filter(isGating) : effectiveFindings;
    let changedLines = null;
    if (changedLineMap) {
      const byScope = { changed: 0, "pre-existing": 0, project: 0 };
      const preExistingByTier = { floor: 0, reflex: 0, finish: 0 };
      for (const f of effectiveFindings) {
        byScope[f.scope] = (byScope[f.scope] || 0) + 1;
        if (f.scope === "pre-existing" && Object.hasOwn(preExistingByTier, f.tier)) preExistingByTier[f.tier]++;
      }
      changedLines = {
        baseRef: changedLineMap.baseRef,
        mergeBase: changedLineMap.mergeBase,
        changedFiles: changedLineMap.files.size,
        changedCount: byScope.changed,
        preExistingCount: byScope["pre-existing"],
        projectCount: byScope.project,
        preExistingByTier,
      };
    }
    const ciGate = {
      floor: gatingFindings.filter((f) => f.tier === "floor").length,
      reflex: gatingFindings.filter((f) => f.tier === "reflex").length,
      finish: gatingFindings.filter((f) => f.tier === "finish").length,
      waived: waivedTotal,
      waiversExpired: centralWaivers.summary.expired,
      waiversExpiringSoon: centralWaivers.summary.expiringSoon,
      unusedIgnores: gatingFindings.filter(
        (f) => f.ruleId === "dsaf/unused-ignore" || (f.ruleId === "dsaf/waiver-malformed" && Boolean(f.targetRuleId))
      ).length,
      // Debt hidden by --finding-baseline stays visible to reviewers (Floor included), whatever --scope-new filters out.
      ...(findingBaselineDiff ? { baselined: findingBaselineDiff.baselinedByTier } : {}),
      ...(changedLines ? { preExisting: changedLines.preExistingByTier } : {}),
    };
    const isProtectedBranch =
      opts.isProtectedBranch !== undefined
        ? Boolean(opts.isProtectedBranch)
        : process.env.GITHUB_REF_PROTECTED === "true" ||
          /^(?:main|master|release\/.+)$/i.test(String(process.env.GITHUB_REF_NAME || ""));
    const ciVerdict = computeCiVerdict({
      floorCount: ciGate.floor,
      reflexCount: ciGate.reflex,
      finishCount: ciGate.finish,
      skippedChecks,
      isProtectedBranch,
      failOnSoftSkip: Boolean(opts.failOnSoftSkip),
      files: hookRes.files,
      failOnUnanalysed:
        opts.failOnUnanalysed !== undefined && opts.failOnUnanalysed !== null
          ? Boolean(opts.failOnUnanalysed)
          : Boolean(opts.config?.failOnUnanalysed),
      failOn: effFailOn,
      gateFailures: [
        !runtimePassed && "runtime",
        !regressionGatePassed && "regression",
        opts.failOnNew && findingBaselineDiff && !findingBaselineDiff.passed && "fail-on-new",
        opts.failOnUnusedIgnores && ciGate.unusedIgnores > 0 && "unused-ignores",
      ],
    });
    if (absSarif) {
      writeValidatedOutputFile(
        absSarif,
        JSON.stringify(formatSarif(effectiveFindings, { toolVersion: CI_REPORT_VERSION, repoRoot: target, maxResults: opts.sarifMaxResults }), null, 2) + "\n",
        { label: "--sarif", rootDirs: outGuardRoots }
      );
    }

    const personaSummaryItems = personaLoaded.list.map((p) => {
      const impacted = effectiveFindings.filter((f) => f.personaIds.includes(p.id));
      return {
        id: p.id,
        name: p.name,
        axis: p.axis,
        viewport: p.viewport,
        source: p.source || "signal",
        impactedCount: impacted.length,
        findingRules: [...new Set(impacted.map((f) => f.ruleId))],
      };
    });

    const failOnNewPassed = !opts.failOnNew || !findingBaselineDiff || findingBaselineDiff.passed;
    const summary = {
      schema: "dsaf-audit/1",
      engine_version: PIPELINE_VERSION,
      generated: new Date(process.env.SOURCE_DATE_EPOCH ? Number(process.env.SOURCE_DATE_EPOCH) * 1000 : Date.now()).toISOString(),
      dataTier: "tier_0_readonly",
      target,
      passed: runtimePassed && regressionGatePassed && failOnNewPassed && ciVerdict.passed,
      ciGate,
      ciVerdict,
      profile: gateProfile,
      ...(earlyRuleSet ? { ruleSet: earlyRuleSet.join(".") } : {}),
      ...(opts.waivers ? { waivers: { ...centralWaivers.summary, waived: waivedTotal, findings: centralWaivers.waived } } : {}),
      ...(cfg ? { config: { path: cfg.path || "inline", hash: cfg.hash || "inline" } } : {}),
      files: hookRes.files,
      unknownValues: hookRes.unknownValues,
      recon: {
        recommendedMode: recon.recommendedMode,
        topologyLabel: recon.topologyLabel,
        surfaceMode: recon.surfaceMode || "persuade",
        estimatedMaturity: recon.estimatedMaturity,
        filesScanned: recon.filesScanned,
        t2MockRequired: recon.t2MockRequired,
        frameworks: recon.stack?.frameworks || [],
        designSystemPackages: recon.stack?.designSystemPackages || [],
      },
      tokens: {
        target: tokens.target,
        filesScanned: tokens.filesScanned,
        dtcgTokenCount: tokens.dtcg?.tokenCount ?? 0,
        drift: tokens.drift,
      },
      personas: {
        count: personaSummaryItems.length,
        source: personaLoaded.source,
        items: personaSummaryItems,
      },
      runtime: runtime
        ? {
            allPassed: Boolean(runtime.allPassed),
            browser: runtime.browser || (opts.browser ? String(opts.browser).trim().toLowerCase() : "chromium"),
            axeLoaded: Boolean(runtime.axeLoaded),
            filesCount: runtime.files?.length ?? 0,
            computedVarsSampled: runtime.files?.[0]?.computedVars ? Object.keys(runtime.files[0].computedVars).length : 0,
            ...(runtime.slopScore !== undefined ? { slopScore: runtime.slopScore } : {}),
            ...(runtime.craftQuality !== undefined ? { craftQuality: runtime.craftQuality } : {}),
            ...(runtime.brandDrift !== undefined ? { brandDrift: runtime.brandDrift } : {}),
            ...(runtime.multiPageConsistency !== undefined ? { multiPageConsistency: runtime.multiPageConsistency } : {}),
            ...(runtime.disabledAudit !== undefined ? { disabledAudit: runtime.disabledAudit } : {}),
            ...(runtime.forcedColors !== undefined ? { forcedColors: runtime.forcedColors } : {}),
            ...(runtime.wcag22Probes !== undefined ? { wcag22Probes: runtime.wcag22Probes } : {}),
            ...(runtime.modalEscapeStack !== undefined ? { modalEscapeStack: runtime.modalEscapeStack } : {}),
            ...(runtime.forensicResilience !== undefined ? { forensicResilience: runtime.forensicResilience } : {}),
            ...(Array.isArray(runtime.annotatedScreenshots) && runtime.annotatedScreenshots.length > 0
              ? { annotatedScreenshots: runtime.annotatedScreenshots }
              : {}),
            ...(runtime.lighthouse !== undefined ? { lighthouse: runtime.lighthouse } : {}),
          }
        : null,
      figmaDiff: figmaDiff
        ? {
            triangulationStatus: figmaDiff.triangulationStatus,
            summary: figmaDiff.summary,
            codeConnect: figmaDiff.codeConnect
              ? {
                  files: figmaDiff.codeConnect.codeConnectFiles,
                  mappedComponentsCount: figmaDiff.codeConnect.mappedComponentsCount,
                }
              : null,
            shippedSummary: figmaDiff.shippedSummary,
            ...(figmaDiff.designMdDrift ? { designMdDrift: figmaDiff.designMdDrift } : {}),
          }
        : null,
      designMd: designMdReport
        ? {
            file: (() => {
              const dmRel = relative(target, resolvedDesignMdPath).replace(/\\/g, "/");
              return dmRel && dmRel !== ".." && !dmRel.startsWith("../") && !isAbsolute(dmRel) ? dmRel : designMdReport.file;
            })(),
            format: designMdReport.designMdFormat,
            passed: designMdReport.passed,
            name: designMdReport.metadata?.name || null,
            version: designMdReport.metadata?.version || null,
            pairsEvaluated: designMdReport.contrast.pairsEvaluated,
            contrastFailures: designMdReport.summary.contrastFailures,
            completenessGaps: designMdReport.summary.completenessGaps,
            completenessScorePct: designMdReport.completeness.scorePct,
            unresolvedAliases: designMdReport.summary.unresolvedAliases,
            circularAliases: designMdReport.summary.circularAliases,
          }
        : null,
      regressionDiff,
      adoption: {
        schema: adoption.schema,
        mode: adoption.mode,
        componentAdoptionPct: adoption.componentAdoptionPct,
        dsInstances: adoption.dsInstances,
        rawHtmlInstances: adoption.rawHtmlInstances,
        totalOpportunities: adoption.totalOpportunities,
        propsSpreadCount: adoption.propsSpreadCount,
        inlineStyleOverrides: adoption.inlineStyleOverrides,
        classNameColorSpacingOverrides: adoption.classNameColorSpacingOverrides,
        deprecatedPropHits: adoption.deprecatedPropHits,
        storyCoverageApplicable: Boolean(adoption.storyCoverage?.applicable),
        storyCoveragePct: adoption.storyCoveragePct,
        exportedComponentsCount: adoption.exportedComponentsCount,
        coveredComponentsCount: adoption.coveredComponentsCount,
        missingStories: adoption.missingStories,
        components: adoption.components,
        rawHtmlBreakdown: adoption.rawHtmlBreakdown,
        filesScanned: adoption.filesScanned,
        summary: adoption.summary,
      },
      ...(diffClassification ? { diffClassification } : {}),
      ...(findingBaselineDiff ? { findingBaselineDiff } : {}),
      ...(changedLines ? { changedLines } : {}),
      parity: {
        componentParity: compParity.applicable
          ? { totalComponents: compParity.totalComponents, fullParityCount: compParity.fullParityCount, passed: compParity.allPassed }
          : null,
        bilingualParity: bilingualParity.applicable
          ? { locales: bilingualParity.locales, totalKeys: bilingualParity.totalKeys, passed: bilingualParity.allPassed }
          : null,
        llmsTxt: llmsTxtCheck.applicable
          ? { present: llmsTxtCheck.present, path: llmsTxtCheck.path }
          : null,
      },
      ciFindings: effectiveFindings,
    };

    for (const r of extraReports) {
      if (r.kind === "ndjson") writeFindingsNdjson(r.abs, effectiveFindings, outGuardRoots);
      else writeValidatedOutputFile(r.abs, renderReportFile(r.kind, r.abs, summary, effectiveFindings, target), { label: r.label, rootDirs: outGuardRoots });
    }
    if (outDir) {
      writeValidatedOutputFile(join(outDir, "audit-summary.json"), JSON.stringify(capSummaryFindings(summary, opts.maxFindingsInSummary), null, 2) + "\n", { label: "--out/audit-summary.json", rootDirs: outGuardRoots });
      writeValidatedOutputFile(join(outDir, "audit-summary.md"), renderAuditMarkdown(summary), { label: "--out/audit-summary.md", rootDirs: outGuardRoots });
    }
    if (absHtml) {
      writeValidatedOutputFile(
        absHtml,
        renderHtmlReport(summary, {
          previewHref: opts.previewHref,
          inlineScreenshots: Boolean(opts.inlineScreenshots),
          baseDir: outDir || target,
        }),
        { label: "--html", rootDirs: outGuardRoots }
      );
    }
    return summary;
  } finally {
    if (finishHookWorkers) {
      try {
        finishHookWorkers();
      } catch {}
      finishHookWorkers = null;
    }
    textCacheHandle.clear();
    if (tempRtDir) rmSync(tempRtDir, { recursive: true, force: true });
  }
}

// C3: the complete finding list, one JSON object per line, written in batches (never one giant string).
export function writeFindingsNdjson(absPath, findings, guardRoots = null) {
  const opts = Array.isArray(guardRoots) && guardRoots.length > 0 ? { rootDirs: guardRoots } : {};
  assertWritableOutputFile(absPath, "--findings-ndjson", opts);
  mkdirSync(dirname(absPath), { recursive: true });
  assertWritableOutputFile(absPath, "--findings-ndjson", opts);
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = openSync(absPath, flags, 0o666);
  } catch (err) {
    if (err?.code === "ELOOP") throw new Error(`Refusing symlinked output path '--findings-ndjson': ${absPath}`);
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`Output path '--findings-ndjson' is not a regular file: ${absPath}`);
    for (let i = 0; i < findings.length; i += 1000) {
      writeSync(fd, findings.slice(i, i + 1000).map((f) => JSON.stringify(f) + "\n").join(""));
    }
  } finally {
    closeSync(fd);
  }
}

// C3: a serialized summary carries at most `cap` findings (they are sorted Floor first) and says so in `truncated`.
// At or below the cap the summary object is returned untouched, so small runs serialize byte for byte as before.
export const MAX_FINDINGS_IN_SUMMARY_DEFAULT = 1000;
export function capSummaryFindings(summary, cap = MAX_FINDINGS_IN_SUMMARY_DEFAULT) {
  const limit = cap === undefined || cap === null ? MAX_FINDINGS_IN_SUMMARY_DEFAULT : cap;
  const total = Array.isArray(summary?.ciFindings) ? summary.ciFindings.length : 0;
  if (limit === 0) return summary;
  // Per-component / per-value file lists grow with the repository too: the same cap applies to every list under
  // `adoption` and `tokens`, each one named in `truncated.lists` by its path.
  const lists = {};
  const capLists = (node, path) => {
    if (Array.isArray(node)) {
      const kept = node.length > limit ? node.slice(0, limit) : node;
      if (kept !== node) lists[path] = { total: node.length, included: limit };
      const mapped = kept.map((item, i) => capLists(item, `${path}[${i}]`));
      return kept === node && mapped.every((m, i) => m === node[i]) ? node : mapped;
    }
    if (node && typeof node === "object") {
      let copy = node;
      for (const [k, v] of Object.entries(node)) {
        const next = capLists(v, `${path}.${k}`);
        if (next !== v) (copy === node ? (copy = { ...node }) : copy)[k] = next;
      }
      return copy;
    }
    return node;
  };
  const adoption = capLists(summary?.adoption, "adoption");
  const tokens = capLists(summary?.tokens, "tokens");
  const hasLists = Object.keys(lists).length > 0;
  if (total <= limit && !hasLists) return summary;
  return {
    ...summary,
    ...(hasLists ? { adoption, tokens } : {}),
    ciFindings: total > limit ? summary.ciFindings.slice(0, limit) : summary.ciFindings,
    truncated: { total, included: Math.min(total, limit), ...(hasLists ? { lists } : {}) },
  };
}

const CHECK_SUMMARY_TOP_FINDINGS = 5;
const CHECK_SUMMARY_MESSAGE_MAX = 140;

/** A finding message on one line: whitespace runs collapsed, cut at a word boundary with "..." past the limit. */
function oneLineMessage(message, max = CHECK_SUMMARY_MESSAGE_MAX) {
  const flat = String(message ?? "").replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 3);
  const atSpace = cut.lastIndexOf(" ");
  return `${(atSpace > max * 0.6 ? cut.slice(0, atSpace) : cut).replace(/[\s,;:.]+$/, "")}...`;
}

/** The target as the user would type it in a follow-up command: `.` for the working directory, else a relative or absolute path, quoted when needed. */
function checkSummaryTargetArg(target) {
  if (!target) return ".";
  const abs = resolve(String(target));
  const rel = relative(process.cwd(), abs);
  const shown = rel === "" ? "." : rel.startsWith("..") || isAbsolute(rel) ? abs : rel;
  return /^[A-Za-z0-9._/\\:@+-]+$/.test(shown) ? shown : `'${shown.replace(/'/g, `'\\''`)}'`;
}

export function renderCheckSummary(summary) {
  const cg = summary.ciGate || { floor: 0, reflex: 0 };
  const r = summary.recon || {};
  const d = summary.tokens?.drift || {};
  const status = summary.passed ? "PASS" : "FAIL";
  const complianceStr = d.tokenCompliancePct == null ? "N/A" : `${d.tokenCompliancePct}%`;
  const adoptPart =
    summary.adoption?.componentAdoptionPct != null ? ` · Adoption: ${summary.adoption.componentAdoptionPct}%` : "";
  const diffPart = summary.diffClassification?.bucket
    ? ` · Diff: ${summary.diffClassification.bucket} (${summary.diffClassification.score})`
    : "";
  const basePart = summary.findingBaselineDiff
    ? ` · Baseline: ${summary.findingBaselineDiff.newCount} new / ${summary.findingBaselineDiff.baselinedCount} baselined (${summary.findingBaselineDiff.baselinedByTier?.floor ?? 0} Floor) / ${summary.findingBaselineDiff.movedCount ?? 0} moved / ${summary.findingBaselineDiff.resolvedCount} resolved`
    : "";
  const lines = [
    `DSAF Check (${status}) — Mode ${r.recommendedMode || "P"} (${r.surfaceMode || "persuade"}) · Compliance: ${complianceStr}${adoptPart}${diffPart}${basePart}`,
    `Floor blockers: ${cg.floor} · Reflex warnings: ${cg.reflex} · Personas checked: ${summary.personas?.count ?? 0}`,
  ];
  const cl = summary.changedLines;
  if (cl) {
    lines.push(
      `Changed lines since ${cl.baseRef}: ${cl.changedCount} finding(s) on changed lines · ${cl.projectCount} project-level (always gate) · ${cl.preExistingCount} pre-existing, not gated (${cl.preExistingByTier?.floor ?? 0} Floor)`
    );
  }
  const cov = summary.files;
  if (cov) {
    const notAnalysed = [...(cov.failed || []), ...(cov.skipped || [])];
    lines.push(
      `Files: ${cov.analysed} analysed · ${cov.skippedCount} skipped · ${cov.failedCount} failed · ${cov.excludedCount} excluded by default patterns` +
        (cov.generatedCount > 0 ? ` · ${cov.generatedCount} DSAF report file${cov.generatedCount === 1 ? "" : "s"} ignored` : "") +
        (cov.analysed === 0 ? " — NO UI FILES WERE ANALYSED; this is not a pass on your code" : "")
    );
    for (const x of notAnalysed.slice(0, 5)) lines.push(`  - not analysed: ${x.path} (${x.reason})`);
    if (notAnalysed.length > 5) lines.push(`  - … ${notAnalysed.length - 5} more in --json files`);
  }
  if (summary.unknownValues?.count > 0) lines.push(`Unknown values: ${formatUnknownValues(summary.unknownValues)}`);
  const findings = summary.ciFindings || [];
  // --changed-lines: gating findings first (stable), pre-existing ones after them.
  const topPool = cl ? [...findings.filter((f) => f.scope !== "pre-existing"), ...findings.filter((f) => f.scope === "pre-existing")] : findings;
  const top = topPool.slice(0, CHECK_SUMMARY_TOP_FINDINGS);
  const targetArg = checkSummaryTargetArg(summary.target);
  if (top.length > 0) {
    lines.push("Top findings:");
    for (const f of top) {
      const pTag = f.personaIds?.length ? ` [${f.personaIds.slice(0, 3).join(",")}]` : "";
      const msg = oneLineMessage(f.message);
      const scopeTag = f.scope === "pre-existing" ? " (pre-existing)" : "";
      lines.push(`  - [${f.tier}] ${f.ruleId} at ${f.file}:${f.line || 1}${scopeTag}${pTag}${msg ? ` — ${msg}` : ""}`);
    }
    const total = Math.max(findings.length, summary.truncated?.total ?? 0);
    if (total > top.length) {
      lines.push(`  - … ${total - top.length} more not shown. List all ${total} with messages: \`npx @cyberskill/dsaf check ${targetArg} --format dense\``);
    }
  }
  // `fix --dry-run` is suggested only when a reported finding would be planned by it: its rule has an automatic fix
  // (rule-metadata.mjs `fixable`) and, like fix-floor.mjs, the finding is Floor or was not demoted by the profile or
  // config. For rules whose findings tell their own fixable form (a hardcoded color's `tokenFix` marker, a
  // focus-outline-keyboard-only Tailwind ring token versus a CSS `:focus` rule), the finding-level predicate
  // fix-floor.mjs plans with decides (token-fix.mjs `findingFixPlannable`). The planner itself does not run here, so
  // `check` stays as fast as before.
  const fixableCount = findings.filter((f) => {
    const own = findingFixPlannable(f);
    if (own === false) return false;
    if (own === true) return f.tier === "floor" || !f.demotedBy;
    return RULE_METADATA[f?.ruleId]?.fixable === true && (f.tier === "floor" || !f.demotedBy);
  }).length;
  if (fixableCount > 0) {
    const profileArg = summary.profile && summary.profile !== DEFAULT_GATE_PROFILE ? ` --profile ${summary.profile}` : "";
    lines.push(`Next: run \`npx @cyberskill/dsaf fix ${targetArg} --dry-run${profileArg}\` to preview safe automatic fixes (${fixableCount} reported finding${fixableCount === 1 ? " has" : "s have"} one).`);
  } else if (cg.floor > 0) {
    lines.push(`Next: no reported rule has an automatic fix. How to fix each rule: ${RULE_DOCS_URL}`);
  } else {
    lines.push("Next: run `npx @cyberskill/dsaf audit . --html audit-output/report.html --out ./audit-output` for an offline HTML report.");
  }
  // Every line is one log line: a file name, rule id or persona id from the repository must not start a line of its own
  // (GitHub workflow commands) or carry a terminal sequence.
  return lines.map(escCtl).join("\n") + "\n";
}

export function renderAuditMarkdown(summary) {
  const d = summary.tokens.drift;
  const r = summary.recon;
  const cg = summary.ciGate || { floor: 0, reflex: 0, finish: 0, waived: 0, unusedIgnores: 0 };
  const escCell = escMdCell;
  const lines = [
    `# DSAF Unified Audit Summary (\`v${PIPELINE_VERSION}\` · Tier 0 Read-Only)`,
    "",
    `- **Target:** ${formatMdCodeSpan(portableTargetPath(summary.target), false)}`,
    `- **Topology / Surface / Maturity:** \`Mode ${escCell(r.recommendedMode)}\` (${escCell(String(r.topologyLabel || "").replace(/^Mode\s+[SCP]\s+[—-]\s+/i, ""))}) | Surface: ${formatMdCodeSpan(r.surfaceMode || "persuade", false)} | ${formatMdCodeSpan(r.estimatedMaturity, false)} | \`T2-Mock required: ${Boolean(r.t2MockRequired)}\``,
    `- **Pipeline Status:** ${summary.passed ? "PASS" : "FAIL"}`,
    ...(summary.unknownValues?.count > 0 ? [`- **Unknown values:** ${formatUnknownValues(summary.unknownValues)}`] : []),
    `- **CI Gate & Waivers:** Floor=${cg.floor} · Reflex=${cg.reflex} · Finish=${cg.finish} · Waived=${cg.waived} (expired waivers=${cg.waiversExpired ?? 0}, expiring within 30 days=${cg.waiversExpiringSoon ?? 0}) · Unused Ignores=${cg.unusedIgnores}`,
    "",
    "## Codebase Tokens & Drift",
    "",
    `| Metric | Value |`,
    `|---|---|`,
    `| Scanned UI/Style Files | ${summary.tokens.filesScanned.uiAndStyle} (DTCG JSON: ${summary.tokens.filesScanned.tokenJson}, Demo skipped: ${d.demoFilesSkipped.length}, Server OG skipped: ${d.serverImageFiles.length}) |`,
    `| Color Token Compliance | ${d.tokenCompliancePct == null ? "N/A" : `${d.tokenCompliancePct}%`} (\`var()\`=${d.colorTokenRefs} vs hardcoded=${d.hardcodedColorHits}) |`,
    `| CSS Orphans | ${d.orphanCssVariableCount} (semantic=${d.semanticOrphanCount}, palette/scale=${d.paletteScaleUnusedCount}) |`,
    `| \`!important\` / Off-Grid Spacing | ${d.importantOverrides} / ${d.offGridSpacingHits} |`,
    `| Tailwind Arbitrary / Primitive | colors=${d.tailwind.arbitraryColors}, spacing=${d.tailwind.arbitrarySpacing}, primitive=${d.tailwind.primitiveColors} |`,
  ];
  if (d.recommendedScope) lines.push(`| Recommended App Scope | ${formatMdCodeSpan(d.recommendedScope, true)} |`);
  lines.push("");

  if (summary.personas?.items?.length > 0) {
    lines.push(
      `## Persona Impact Matrix (${summary.personas.count} Personas · ${formatMdCodeSpan(summary.personas.source, false)})`,
      "",
      "| ID | Persona | Axis | Impacted Findings | Rules |",
      "|---|---|---|---|---|"
    );
    for (const p of summary.personas.items) {
      lines.push(
        `| ${formatMdCodeSpan(p.id, true)} | ${escMdProseCell(p.name)} | ${escMdProseCell(p.axis)} | ${p.impactedCount} | ${p.findingRules.slice(0, 3).map((x) => formatMdCodeSpan(x, true)).join(", ") || "—"} |`
      );
    }
    lines.push("");
  }

  if (summary.runtime) {
    lines.push(
      "## Live Runtime Verification",
      "",
      `- **Status:** ${summary.runtime.allPassed ? "PASS" : "FAIL"} | Pages: ${summary.runtime.filesCount} | \`axe-core\`: ${summary.runtime.axeLoaded} | Computed Root Vars: ${summary.runtime.computedVarsSampled}`,
      ""
    );
  }
  if (summary.figmaDiff) {
    const fs = summary.figmaDiff.summary;
    const covStr = fs.triangulationCoveragePct == null ? "N/A" : `${fs.triangulationCoveragePct}%`;
    const driftSummary = summary.figmaDiff.designMdDrift
      ? ` | DESIGN.md Mismatches: ${summary.figmaDiff.designMdDrift.valueMismatches.length}`
      : "";
    lines.push(
      `## ${summary.figmaDiff.designMdDrift ? "4-Vertex Figma & DESIGN.md Triangulation" : "3-Vertex Figma Triangulation"}`,
      "",
      `- **Coverage:** ${covStr} (${fs.matchedCount}/${fs.figmaVariables}) | Value Drift: ${fs.valueDriftCount} | Design-Only: ${fs.designOnlyCount} | Code-Only: ${fs.codeOnlyCount}${driftSummary}`,
      ""
    );
  }
  if (summary.designMd) {
    const dm = summary.designMd;
    lines.push(
      "## DESIGN.md Specification Audit",
      "",
      `- **File:** ${formatMdCodeSpan(dm.file, false)} (${formatMdCodeSpan(dm.format, false)}) | **Status:** ${dm.passed ? "PASS" : "FAIL"} | Contrast Pairs: ${dm.pairsEvaluated} (Failures: ${dm.contrastFailures}) | Completeness: ${dm.completenessScorePct}% (Gaps: ${dm.completenessGaps})`,
      ""
    );
  }
  if (summary.regressionDiff) {
    lines.push(
      "## No-Silent-Regression Diff",
      "",
      `- **Status:** ${summary.regressionDiff.passed ? "PASS" : "FAIL"}`,
      ""
    );
  }
  if (summary.adoption) {
    const ad = summary.adoption;
    const adoptStr = ad.componentAdoptionPct == null ? "N/A" : `${ad.componentAdoptionPct}%`;
    const storyStr = ad.storyCoveragePct == null ? "N/A" : `${ad.storyCoveragePct}%`;
    lines.push(
      "## Component Adoption & Story Coverage",
      "",
      `- **Component Adoption:** ${adoptStr} (${ad.dsInstances}/${ad.totalOpportunities} opportunities; ${ad.rawHtmlInstances} raw HTML elements)`,
      `- **Overrides & Deprecated Props:** \`{...props}\`=${ad.propsSpreadCount} · \`style\`=${ad.inlineStyleOverrides} · \`className\`=${ad.classNameColorSpacingOverrides} · deprecated=${ad.deprecatedPropHits}`,
      `- **Mode S Story Coverage:** ${storyStr} (${ad.coveredComponentsCount}/${ad.exportedComponentsCount})`,
      ""
    );
  }
  if (summary.diffClassification) {
    const dc = summary.diffClassification;
    lines.push(
      "## Visual-Impact Diff Classification",
      "",
      `- **Bucket:** \`${escCell(dc.bucket)}\` (score=${dc.score}, base=${formatMdCodeSpan(dc.baseRef, false)})`,
      `- **Recommended Checks:** ${(dc.recommendedChecks || []).map((c) => formatMdCodeSpan(c, false)).join(", ") || "none"}`,
      ""
    );
  }
  if (summary.findingBaselineDiff) {
    const fb = summary.findingBaselineDiff;
    lines.push(
      "## Churn-Proof Finding Baseline Diff",
      "",
      `- **Summary:** New=${fb.newCount} · Baselined=${fb.baselinedCount} (Floor=${fb.baselinedByTier?.floor ?? 0} · Reflex=${fb.baselinedByTier?.reflex ?? 0} · Finish=${fb.baselinedByTier?.finish ?? 0}) · Moved=${fb.movedCount ?? 0} · Resolved=${fb.resolvedCount} (scope=${fb.scopeNew ? "new" : "all"})`,
      ...(fb.notice ? [`- **Note:** ${escMdInline(fb.notice)}`] : []),
      ""
    );
  }
  if (summary.changedLines) {
    const cl = summary.changedLines;
    lines.push(
      "## Changed lines",
      "",
      `- **Base:** ${formatMdCodeSpan(cl.baseRef, false)} (merge base ${formatMdCodeSpan(String(cl.mergeBase || "").slice(0, 12), false)}, ${cl.changedFiles} changed file(s))`,
      `- **Summary:** On changed lines=${cl.changedCount} · Project-level (always gate)=${cl.projectCount} · Pre-existing (not gated)=${cl.preExistingCount} (Floor=${cl.preExistingByTier?.floor ?? 0} · Reflex=${cl.preExistingByTier?.reflex ?? 0} · Finish=${cl.preExistingByTier?.finish ?? 0})`,
      ""
    );
  }
  return lines.join("\n");
}

function runSelfTest() {
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-pipeline-test-"));
  try {
    const repoDir = join(scratch, "demo-ds-app");
    const outDir = join(scratch, "audit-out");
    mkdirSync(join(repoDir, "src"), { recursive: true });
    mkdirSync(join(repoDir, "demo"), { recursive: true });
    writeFileSync(
      join(repoDir, "package.json"),
      JSON.stringify({ name: "demo-app", dependencies: { react: "^19.0.0", tailwindcss: "^4.0.0" } })
    );
    writeFileSync(
      join(repoDir, "src/tokens.css"),
      `:root { --brand-primary: #1d4ed8; --gray-100: #f3f4f6; }\n.cta { color: var(--brand-primary); }\n`
    );
    writeFileSync(
      join(repoDir, "demo/old-prototype.html"),
      `<div style="color:#ff00aa;padding:13px !important;">demo</div>`
    );
    const figmaPath = join(scratch, "figma.json");
    writeFileSync(figmaPath, JSON.stringify({ "brand/primary": "#1d4ed8" }));

    const sarifOut = join(outDir, "dsaf.sarif");
    const htmlOut = join(outDir, "report.html");
    const summary = runAuditPipeline({
      target: repoDir,
      figmaPath,
      outDir,
      sarifPath: sarifOut,
      htmlPath: htmlOut,
    });
    assert.equal(summary.schema, "dsaf-audit/1");
    assert.equal(summary.engine_version, PIPELINE_VERSION);
    assert.equal(summary.passed, true);
    assert.ok(summary.personas.count >= 5);
    assert.equal(summary.tokens.drift.hardcodedColorHits, 0);
    assert.deepEqual(summary.tokens.drift.demoFilesSkipped, ["demo/old-prototype.html"]);
    assert.equal(summary.figmaDiff.summary.matchedCount, 1);
    assert.ok(existsSync(sarifOut));
    assert.ok(existsSync(htmlOut));
    assert.equal(JSON.parse(readFileSync(sarifOut, "utf8")).version, "2.1.0");
    assert.ok(existsSync(join(outDir, "audit-summary.json")));
    assert.ok(existsSync(join(outDir, "audit-summary.md")));
    assert.ok(existsSync(join(outDir, "recon.json")));
    assert.ok(existsSync(join(outDir, "tokens.json")));
    assert.ok(existsSync(join(outDir, "figma-diff.json")));

    // Floor findings from dsaf-hook (e.g. transition: all) + Reflex + severity sort must propagate into ciGate + SARIF + personas
    const floorApp = join(scratch, "floor-app");
    mkdirSync(join(floorApp, "src"), { recursive: true });
    writeFileSync(join(floorApp, "package.json"), JSON.stringify({ name: "floor-app", dependencies: { react: "^19.0.0" } }));
    writeFileSync(join(floorApp, "src/app.css"), `:root { --accent: #1d4ed8; }\n.warn { color: #ff00aa; }\n.card { transition: all 200ms ease; }\n`);
    const floorSummary = runAuditPipeline({ target: floorApp, outDir: join(scratch, "floor-out") });
    assert.equal(floorSummary.passed, false, "Active Floor rule must fail pipeline passed check");
    assert.ok(floorSummary.ciGate.floor >= 1, "Hook Floor finding must propagate into ciGate.floor");
    assert.equal(floorSummary.ciFindings[0].tier, "floor", "Floor findings must sort before Reflex findings");
    const trFinding = floorSummary.ciFindings.find((f) => f.ruleId === "dsaf/no-transition-all");
    assert.ok(trFinding && trFinding.personaIds.length >= 1, "Must map finding to impacted personas");
    assert.match(renderCheckSummary(floorSummary), /Floor blockers: 1/);
    {
      // The check summary shows each listed finding's message on its line, says how many findings it hides and how to
      // list them, and suggests `fix --dry-run` only when a reported finding has an automatic fix.
      const floorText = renderCheckSummary(floorSummary);
      assert.match(floorText, /dsaf\/no-transition-all at src\/app\.css:3 \[[^\]]*\] — Disallowed `transition: all 200ms ease`/);
      assert.match(floorText, /Next: run `npx @cyberskill\/dsaf fix \S+ --dry-run(?: --profile \S+)?` to preview safe automatic fixes \(1 reported finding has one\)\./);
      const manyFindings = Array.from({ length: 8 }, (_, i) => ({
        tier: "floor",
        ruleId: "dsaf/a11y-image-alt",
        file: `src/c${i}.tsx`,
        line: 1,
        message: `\`<img>\` element is missing an \`alt\` attribute.${i === 0 ? ` ${"x".repeat(300)}\nsecond line` : ""}`,
      }));
      const noFixText = renderCheckSummary({ ...floorSummary, target: process.cwd(), ciFindings: manyFindings });
      assert.match(noFixText, /^ {2}- … 3 more not shown\. List all 8 with messages: `npx @cyberskill\/dsaf check \. --format dense`$/m);
      assert.match(noFixText, /^Next: no reported rule has an automatic fix\. How to fix each rule: https:\/\/\S+$/m);
      assert.doesNotMatch(noFixText, /fix \S+ --dry-run/, "no dead-end fix hint when nothing is fixable");
      const longLine = noFixText.split("\n").find((l) => l.includes("src/c0.tsx"));
      assert.ok(longLine.endsWith("...") && longLine.length < 260 && !longLine.includes("second line"), `long message is cut to one line: ${longLine}`);
      const demoted = renderCheckSummary({ ...floorSummary, ciFindings: [{ ...trFinding, tier: "reflex", demotedBy: "profile:wcag22-aa" }] });
      assert.doesNotMatch(demoted, /--dry-run/, "a fixable rule demoted by the profile is not planned by fix, so no fix hint");
      // Token fix: a color finding counts only when its own tokenFix marker is plannable (token-fix.mjs predicate).
      const colorF = { tier: "reflex", ruleId: "dsaf/hardcoded-color", file: "src/a.css", line: 2, message: "Hardcoded hex color `#1d4ed8` outside token definitions." };
      const safeExact = { ...colorF, tokenFix: { match: "exact", literal: "#1d4ed8", token: "--brand", safe: true, replacement: "var(--brand)" } };
      const hintFor = (fs) => renderCheckSummary({ ...floorSummary, ciGate: { floor: 0, reflex: fs.length }, ciFindings: fs });
      assert.match(hintFor([safeExact]), /fix \S+ --dry-run.*\(1 reported finding has one\)/, "a safe exact token match is planned, so the hint is shown");
      assert.doesNotMatch(hintFor([colorF]), /--dry-run/, "a color finding without a marker is not planned");
      assert.doesNotMatch(hintFor([{ ...safeExact, tokenFix: { ...safeExact.tokenFix, match: "near" } }]), /--dry-run/, "near matches need --allow-near");
      assert.doesNotMatch(hintFor([{ ...colorF, tokenFix: { match: "exact", safe: false, reason: "ambiguous" } }]), /--dry-run/, "a skipped token match is not counted");
      // focus-outline-keyboard-only: only the Tailwind/@apply ring forms fix-floor.mjs patches are counted.
      const focF = (message) => ({ tier: "reflex", ruleId: "dsaf/focus-outline-keyboard-only", file: "src/a.tsx", line: 1, message });
      const focCss = focF("CSS `:focus` sets visible focus styling on `.btn:focus` without a `:focus-visible` sibling.");
      const focOutline = focF("Focus utility `focus:outline-2` triggers on mouse click without `focus-visible:` sibling; use `focus-visible:*`.");
      const focRing = focF("Focus utility `focus:ring-2` triggers on mouse click without `focus-visible:` sibling; use `focus-visible:*`.");
      const focApply = focF("`@apply` focus utility `focus:ring-blue-500` triggers on mouse click; use `focus-visible:*`.");
      assert.doesNotMatch(hintFor([focCss, focOutline]), /--dry-run/, "CSS :focus rules and focus:outline-* tokens are manual, so no fix hint");
      assert.match(hintFor([focCss, focOutline, focRing, focApply]), /fix \S+ --dry-run.*\(2 reported findings have one\)/, "only ring tokens are counted");
      assert.doesNotMatch(hintFor([{ ...focRing, demotedBy: "profile:wcag22-aa" }]), /--dry-run/, "a demoted ring finding is not counted");
    }
    {
      // DSAF never rescans its own output: scan, audit with --html into a non-default directory, scan again.
      const selfApp = join(scratch, "self-output-app");
      mkdirSync(join(selfApp, "src"), { recursive: true });
      writeFileSync(join(selfApp, "package.json"), JSON.stringify({ name: "self-output-app", dependencies: { react: "^19.0.0" } }));
      writeFileSync(join(selfApp, "src/tokens.css"), ":root { --color-primary: #1e4ed8; --space-2: 8px; }\n");
      writeFileSync(join(selfApp, "src/button.css"), ".btn { color: #1e4ed9; }\n.alt { color: #654321; margin: 13px; }\n");
      writeFileSync(join(selfApp, "src/Card.tsx"), 'export const Card = () => <img src="a.png" />;\n');
      const pick = (s) => ({
        discovered: s.files.discovered,
        analysed: s.files.analysed,
        findings: s.ciFindings.map(({ file, line, ruleId, message, scaleClass, nearestToken }) => ({ file, line, ruleId, message, scaleClass, nearestToken })),
        definedVars: s.tokens.drift.definedCssVariables,
      });
      const first = runAuditPipeline({ target: selfApp });
      const reportsDir = join(selfApp, "reports-x");
      runAuditPipeline({ target: selfApp, outDir: reportsDir, htmlPath: join(reportsDir, "report.html"), sarifPath: join(selfApp, "dsaf.sarif") });
      assert.ok(readFileSync(join(reportsDir, "report.html"), "utf8").includes('<meta name="generator" content="dsaf '), "report carries the generator marker");
      mkdirSync(join(selfApp, "old"), { recursive: true });
      cpSync(join(reportsDir, "report.html"), join(selfApp, "old/previous.html"));
      cpSync(join(reportsDir, "tokens.json"), join(selfApp, "old/tokens.json"));
      const second = runAuditPipeline({ target: selfApp });
      assert.deepEqual(pick(second), pick(first), "an earlier report anywhere in the target must not change discovery, findings or the token set");
      assert.equal(first.files.generatedCount, undefined, "no generatedCount when nothing was left out");
      assert.equal(second.files.generatedCount, 6);
      assert.deepEqual(second.files.generated, ["old/previous.html", "old/tokens.json", "reports-x/audit-summary.json", "reports-x/recon.json", "reports-x/report.html", "reports-x/tokens.json"]);
      assert.match(renderCheckSummary(second), / · 6 DSAF report files ignored/);
      // The same command again: its own output paths are left out as well (the SARIF file has no in-band marker).
      const again = runAuditPipeline({ target: selfApp, outDir: reportsDir, htmlPath: join(reportsDir, "report.html"), sarifPath: join(selfApp, "dsaf.sarif") });
      assert.deepEqual(pick(again), pick(first));
      assert.ok(again.files.generated.includes("dsaf.sarif") && again.files.generated.includes("reports-x/audit-summary.md"));
    }
    {
      // Repository strings in the check summary and in fatal errors are escaped; clean output is unchanged.
      const nl = String.fromCharCode(10);
      const esc = String.fromCharCode(27);
      const ctlRe = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;
      const evilName = "src/a" + nl + "::warning title=X::INJ" + nl + "b" + esc + "]0;T" + String.fromCharCode(7) + ".css";
      const evilCheck = renderCheckSummary({
        ...floorSummary,
        ciFindings: [{ ...floorSummary.ciFindings[0], file: evilName, personaIds: ["p" + nl + "::error::P"] }],
        files: { analysed: 1, skippedCount: 0, failedCount: 1, excludedCount: 0, failed: [{ path: evilName, reason: "r" + esc + "[2J" }], skipped: [] },
      });
      assert.ok(!ctlRe.test(evilCheck) && !/^::/m.test(evilCheck), `check summary escapes repository strings: ${JSON.stringify(evilCheck)}`);
      assert.match(evilCheck, /at src\/a\\x0a::warning title=X::INJ\\x0ab\\x1b\]0;T\\x07\.css:/);
      assert.match(evilCheck, /not analysed: src\/a\\x0a::warning/);
      const escApp = join(scratch, "esc-fatal-app");
      mkdirSync(join(escApp, "src"), { recursive: true });
      mkdirSync(join(escApp, ".dsaf"), { recursive: true });
      writeFileSync(join(escApp, "src/a.css"), ".a { color: red; }\n");
      writeFileSync(join(escApp, ".dsaf/personas.json"), "x" + nl + "::error::PERSONAS" + esc + "[2J");
      const escRun = spawnSync(process.execPath, [fileURLToPath(import.meta.url), escApp, "--out", join(scratch, "esc-fatal-out")], { encoding: "utf8" });
      assert.equal(escRun.status, 2);
      assert.ok(/ERROR: Invalid \.dsaf\/personas\.json/.test(escRun.stderr) && !ctlRe.test(escRun.stderr) && !/^::error::/m.test(escRun.stderr), `fatal error text is escaped: ${JSON.stringify(escRun.stderr)}`);

      // An output path inside the repository does not leave it through a committed directory symlink when the target is a subdirectory.
      const symRepo = join(scratch, "sym-out-repo");
      const symOutside = join(scratch, "sym-out-outside");
      mkdirSync(join(symRepo, ".git"), { recursive: true });
      mkdirSync(join(symRepo, "packages/web/src"), { recursive: true });
      mkdirSync(symOutside, { recursive: true });
      writeFileSync(join(symRepo, "packages/web/src/a.css"), ".a { color: red; }\n");
      writeFileSync(join(symOutside, "KEEP"), "keep");
      symlinkSync(symOutside, join(symRepo, "reports"), "dir");
      const symTarget = join(symRepo, "packages/web");
      assert.throws(() => runAuditPipeline({ target: symTarget, outDir: join(symRepo, "reports/dsaf") }), /escapes repository root/);
      assert.throws(() => runAuditPipeline({ target: symTarget, sarifPath: join(symRepo, "reports/x.sarif") }), /escapes repository root/);
      assert.throws(() => runAuditPipeline({ target: symTarget, sarifPath: join(symRepo, "reports/KEEP") }), /escapes repository root/);
      assert.deepEqual([readdirSync(symOutside), readFileSync(join(symOutside, "KEEP"), "utf8")], [["KEEP"], "keep"], "nothing was written through the symlink");
      runAuditPipeline({ target: symTarget, outDir: join(symRepo, "out/dsaf"), sarifPath: join(symRepo, "out/x.sarif") });
      assert.ok(existsSync(join(symRepo, "out/dsaf/audit-summary.json")) && existsSync(join(symRepo, "out/x.sarif")), "a plain repository directory outside the target is still a valid output place");
    }

    // Round 2 regressions: --scope packages/web dedup + waived dedup + JSX off-grid waiver without unused-ignore leak + SARIF scoped URIs
    const scopedRepo = join(scratch, "scoped-repo");
    mkdirSync(join(scopedRepo, "packages/web/src"), { recursive: true });
    writeFileSync(join(scopedRepo, "package.json"), JSON.stringify({ name: "mono", private: true }));
    writeFileSync(
      join(scopedRepo, "packages/web/src/app.css"),
      [
        "/* dsaf-ignore dsaf/important-override -- third-party tooltip z-index */",
        ".tip { z-index: 99 !important; }",
        ".drift { color: #ff00aa; }",
      ].join("\n")
    );
    writeFileSync(
      join(scopedRepo, "packages/web/src/Card.tsx"),
      [
        "// dsaf-ignore dsaf/off-grid-spacing -- 1px optical icon alignment nudge",
        `export const Card = () => <div style={{ margin: "13px" }} />;`,
      ].join("\n")
    );
    const scopedSarif = join(scratch, "scoped.sarif");
    const scopedSum = runAuditPipeline({ target: scopedRepo, scope: "packages/web", sarifPath: scopedSarif });
    assert.equal(scopedSum.ciGate.reflex, 1, "Duplicate reflex findings across scanners under --scope must be deduplicated");
    assert.equal(scopedSum.ciGate.waived, 2, "Shared waived rule + JSX off-grid waiver must count once each (total 2)");
    assert.equal(scopedSum.ciGate.unusedIgnores, 0, "Disabled reportUnusedIgnores must never leak JSX off-grid waiver as unused-ignore");
    assert.equal(scopedSum.ciFindings[0].file, "packages/web/src/app.css");
    assert.equal(
      JSON.parse(readFileSync(scopedSarif, "utf8")).runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
      "packages/web/src/app.css"
    );
    const diffErrOut = join(scratch, "diff-err-out");
    assert.throws(
      () => runAuditPipeline({ target: repoDir, baselinePath: join(scratch, "missing-base.json"), currentPath: join(scratch, "missing-cur.json"), outDir: diffErrOut }),
      /--baseline file not found/
    );
    assert.equal(existsSync(diffErrOut), false, "Missing --baseline must abort before creating outDir");

    // Round 3 regression: multiple distinct DTCG Floor errors at line 1 must not self-deduplicate
    const multiDtcg = join(scratch, "multi-dtcg");
    mkdirSync(join(multiDtcg, "tokens"), { recursive: true });
    writeFileSync(
      join(multiDtcg, "tokens/color.json"),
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
    const multiSum = runAuditPipeline({ target: multiDtcg });
    assert.equal(multiSum.passed, false);
    assert.equal(multiSum.ciGate.floor, 3, "All 3 DTCG contrast failures on line 1 must be preserved");
    assert.equal(multiSum.ciFindings.filter((f) => f.ruleId === "dsaf/dtcg-contrast-fail").length, 3);

    // Round 5 regression: valid waiver + stale ignore on SAME line preserves unusedIgnores=1
    const sameLineDir = join(scratch, "same-line-unused");
    mkdirSync(join(sameLineDir, "src"), { recursive: true });
    writeFileSync(
      join(sameLineDir, "src/dual.css"),
      ".x { color: #ff00aa; } /* dsaf-ignore dsaf/hardcoded-color -- brand gradient fallback */ /* dsaf-ignore dsaf/off-grid-spacing -- stale unused comment */\n"
    );
    const sameLineSum = runAuditPipeline({ target: sameLineDir, reportUnusedIgnores: true });
    assert.equal(sameLineSum.ciGate.waived, 1);
    assert.equal(sameLineSum.ciGate.unusedIgnores, 1, "Stale ignore sharing a line with a handled waiver must stay unused");

    // D5: central .dsaf/waivers.json reaches the audit gate — in-date waiver counted, expired waiver warns with its owner.
    mkdirSync(join(sameLineDir, ".dsaf"), { recursive: true });
    const d5Entry = { rule: "dsaf/off-grid-spacing", files: "src/**", reason: "Optical alignment measured against the icon grid", owner: "web-platform", ticket: "WEB-42" };
    writeFileSync(join(sameLineDir, "src/grid.css"), ".y { padding: 13px; }\n");
    const d5Audit = (expires) => {
      writeFileSync(join(sameLineDir, ".dsaf/waivers.json"), JSON.stringify({ waivers: [{ ...d5Entry, expires }] }));
      return runAuditPipeline({ target: sameLineDir, waivers: loadWaivers(sameLineDir) });
    };
    const d5SavedEpoch = process.env.SOURCE_DATE_EPOCH;
    process.env.SOURCE_DATE_EPOCH = "1781481600"; // 2026-06-15
    try {
      const d5Live = d5Audit("2026-07-01");
      assert.equal(d5Live.ciGate.waived, 2, "D5: inline waiver + central waiver");
      assert.deepEqual([d5Live.ciGate.waiversExpired, d5Live.ciGate.waiversExpiringSoon], [0, 1]);
      assert.deepEqual(d5Live.waivers.findings.map((w) => [w.ruleId, w.owner, w.expires, w.ticket]), [["dsaf/off-grid-spacing", "web-platform", "2026-07-01", "WEB-42"]]);
      assert.match(renderAuditMarkdown(d5Live), /Waived=2 \(expired waivers=0, expiring within 30 days=1\)/);
      const d5Dead = d5Audit("2026-06-01");
      assert.equal(d5Dead.passed, true, "D5: an expired waiver on a Reflex finding warns, it does not fail the audit by itself");
      assert.equal(d5Dead.ciFindings.find((f) => f.ruleId === "dsaf/waiver-expired").tier, "reflex");
      assert.equal(d5Dead.ciGate.waiversExpired, 1);
      assert.match(d5Dead.ciFindings.find((f) => f.ruleId === "dsaf/waiver-expired").message, /owner web-platform, ticket WEB-42/);
      assert.ok(d5Dead.ciFindings.some((f) => f.ruleId === "dsaf/off-grid-spacing"), "D5: the finding behind an expired waiver is active again");
    } finally {
      if (d5SavedEpoch === undefined) delete process.env.SOURCE_DATE_EPOCH;
      else process.env.SOURCE_DATE_EPOCH = d5SavedEpoch;
      rmSync(join(sameLineDir, ".dsaf"), { recursive: true, force: true });
      rmSync(join(sameLineDir, "src/grid.css"));
    }

    // Round 7 regressions: lone --baseline & malformed .dsaf/personas.custom.json validate BEFORE creating outDir/SARIF files
    const loneBaseOut = join(scratch, "r7-lone-base-out");
    assert.throws(
      () => runAuditPipeline({ target: sameLineDir, baselinePath: join(scratch, "b.json"), outDir: loneBaseOut }),
      /Both --baseline and --current are required/
    );
    assert.equal(existsSync(loneBaseOut), false, "Lone --baseline error must not create outDir");

    const badPersonasDir = join(scratch, "r7-bad-personas");
    mkdirSync(join(badPersonasDir, ".dsaf"), { recursive: true });
    mkdirSync(join(badPersonasDir, "src"), { recursive: true });
    writeFileSync(join(badPersonasDir, "src/app.css"), ".x { color: #ff00aa; }\n");
    writeFileSync(join(badPersonasDir, ".dsaf/personas.custom.json"), "{ invalid-json");
    const badPersonasOut = join(scratch, "r7-bad-personas-out");
    const badPersonasSarif = join(scratch, "r7-bad-personas.sarif");
    assert.throws(
      () => runAuditPipeline({ target: badPersonasDir, outDir: badPersonasOut, sarifPath: badPersonasSarif }),
      SyntaxError
    );
    assert.equal(existsSync(join(badPersonasOut, "tokens.json")), false, "Malformed personas.custom.json must not write partial tokens.json");
    assert.equal(existsSync(badPersonasSarif), false, "Malformed personas.custom.json must not write partial dsaf.sarif");

    // Round 8 regressions: nonexistent --scope / --figma / --code-connect must fail BEFORE creating outDir
    const r8BadScopeOut = join(scratch, "r8-bad-scope-out");
    assert.throws(
      () => runAuditPipeline({ target: sameLineDir, scope: "missing-sub", outDir: r8BadScopeOut }),
      /Audit scope not found/
    );
    assert.equal(existsSync(r8BadScopeOut), false, "Nonexistent --scope must not create outDir");

    const r8BadFigmaOut = join(scratch, "r8-bad-figma-out");
    assert.throws(
      () => runAuditPipeline({ target: sameLineDir, figmaPath: join(scratch, "missing-figma.json"), outDir: r8BadFigmaOut }),
      /Figma variables file not found/
    );
    assert.equal(existsSync(r8BadFigmaOut), false, "Nonexistent --figma must not create outDir");

    const r8BadCcOut = join(scratch, "r8-bad-cc-out");
    assert.throws(
      () => runAuditPipeline({ target: sameLineDir, codeConnectDir: join(scratch, "missing-cc"), outDir: r8BadCcOut }),
      /Code Connect directory not found/
    );
    assert.equal(existsSync(r8BadCcOut), false, "Nonexistent --code-connect must not create outDir");

    // Round 10 regression (R10-A1-03): --scope must reject parent traversal, escaping symlinks, and regular files before creating outDir
    const r10Outside = join(scratch, "r10-outside");
    mkdirSync(r10Outside, { recursive: true });
    symlinkSync(r10Outside, join(sameLineDir, "escape-link"));
    const r10EscOut = join(scratch, "r10-esc-out");
    assert.throws(
      () => runAuditPipeline({ target: join(sameLineDir, "src"), scope: "..", outDir: r10EscOut }),
      /escapes target root/
    );
    assert.throws(
      () => runAuditPipeline({ target: sameLineDir, scope: "escape-link", outDir: r10EscOut }),
      /escapes target root/
    );
    assert.throws(
      () => runAuditPipeline({ target: sameLineDir, scope: "src/dual.css", outDir: r10EscOut }),
      /not a directory/
    );
    assert.equal(existsSync(r10EscOut), false, "Rejected --scope must not create outDir");

    // Round 11 regression (R11-A1-01/04): --scope "/" must reject escape; intra-repo absolute path must resolve cleanly
    assert.throws(
      () => runAuditPipeline({ target: sameLineDir, scope: "/", outDir: r10EscOut }),
      /escapes target root/
    );
    assert.equal(existsSync(r10EscOut), false, "Rejected root --scope '/' must not create outDir");
    const r11AbsSum = runAuditPipeline({ target: scopedRepo, scope: join(scopedRepo, "packages/web") });
    assert.equal(r11AbsSum.ciGate.reflex, 1, "Intra-repo absolute --scope must scan packages/web identically to relative scope");
    assert.equal(r11AbsSum.ciGate.waived, 2, "Intra-repo absolute --scope must preserve waived count from relative scope");
    assert.equal(r11AbsSum.ciFindings[0].file, "packages/web/src/app.css");

    // Round 12 regression (R12-A1-01 & R12-A1-05): symlinked target + canonical realpath --scope must not emit ../ URIs; file target must throw clean directory error
    const r12RepoLink = join(scratch, "r12-repo-link");
    symlinkSync(scopedRepo, r12RepoLink);
    const r12RealWeb = realpathSync(join(scopedRepo, "packages/web"));
    const r12Out = join(scratch, "r12-out");
    const r12Sarif = join(r12Out, "r12.sarif");
    const r12Sum = runAuditPipeline({ target: r12RepoLink, scope: r12RealWeb, outDir: r12Out, sarifPath: r12Sarif });
    assert.equal(r12Sum.ciFindings[0].file, "packages/web/src/app.css");
    const r12SarifJson = JSON.parse(readFileSync(r12Sarif, "utf8"));
    assert.equal(
      r12SarifJson.runs[0].results.every((r) => !r.locations[0].physicalLocation.artifactLocation.uri.startsWith("../")),
      true,
      "SARIF artifact URIs must not contain ../ traversal under symlinked target + canonical scope"
    );
    const r12RootSum = runAuditPipeline({ target: r12RepoLink, scope: realpathSync(scopedRepo) });
    assert.equal(r12RootSum.ciFindings.every((f) => !f.file.startsWith("../")), true);
    assert.throws(() => runAuditPipeline({ target: join(scopedRepo, "packages/web/src/app.css") }), /not a directory/);

    // Round 15 regression (R15-A1-05): directory passed to --figma must fail before creating outDir
    const r15BadFigmaOut = join(scratch, "r15-bad-figma-out");
    assert.throws(
      () => runAuditPipeline({ target: sameLineDir, figmaPath: join(sameLineDir, "src"), outDir: r15BadFigmaOut }),
      /Figma variables file not found/
    );
    assert.equal(existsSync(r15BadFigmaOut), false, "Directory --figma must reject upfront without creating outDir");

    // Round 16 regression (R16-A1-02): empty/whitespace output paths and wrong-kind --out/--sarif/--html reject upfront
    for (const badVal of ["", "   "]) {
      assert.throws(() => runAuditPipeline({ target: sameLineDir, outDir: badVal }), /Parameter '--out' must be a non-empty path/);
      assert.throws(() => runAuditPipeline({ target: sameLineDir, sarifPath: badVal }), /Parameter '--sarif' must be a non-empty path/);
      assert.throws(() => runAuditPipeline({ target: sameLineDir, htmlPath: badVal }), /Parameter '--html' must be a non-empty path/);
    }
    const r16OutFile = join(scratch, "r16-not-dir.txt");
    writeFileSync(r16OutFile, "not a dir\n");
    assert.throws(() => runAuditPipeline({ target: sameLineDir, outDir: r16OutFile }), /not a directory/);
    const r16NoOutDir = join(scratch, "r16-should-not-exist");
    assert.throws(() => runAuditPipeline({ target: sameLineDir, outDir: r16NoOutDir, sarifPath: join(sameLineDir, "src") }), /is a directory/);
    assert.equal(existsSync(r16NoOutDir), false, "Directory --sarif must fail before creating outDir");
    assert.throws(() => runAuditPipeline({ target: sameLineDir, outDir: r16NoOutDir, htmlPath: join(sameLineDir, "src") }), /is a directory/);
    assert.equal(existsSync(r16NoOutDir), false, "Directory --html must fail before creating outDir");
    const pipeSelfPath = fileURLToPath(import.meta.url);
    assert.equal(spawnSync(process.execPath, [pipeSelfPath, sameLineDir, "--out", ""], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [pipeSelfPath, sameLineDir, "--sarif", "   "], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [pipeSelfPath, sameLineDir, "--html", ""], { encoding: "utf8" }).status, 2);

    // Round 17 regressions (R17-A1-07, R17-A1-08, R17-A1-12):
    const r17NoOut = join(scratch, "r17-no-out");
    assert.throws(() => runAuditPipeline({ target: sameLineDir, scope: "   ", outDir: r17NoOut }), /non-empty/);
    assert.equal(existsSync(r17NoOut), false, "Whitespace --scope must fail before creating --out");
    assert.throws(() => runAuditPipeline({ target: sameLineDir, dsCss: [join(scratch, "missing-ds.css")], outDir: r17NoOut }), /not found/);
    assert.equal(existsSync(r17NoOut), false, "Missing --ds-css must fail before writing recon.json/tokens.json");
    const r17BadFigmaJson = join(scratch, "r17-bad-figma.json");
    writeFileSync(r17BadFigmaJson, "{ broken-json");
    assert.throws(() => runAuditPipeline({ target: sameLineDir, figmaPath: r17BadFigmaJson, outDir: r17NoOut }), /Invalid Figma variables JSON/);
    assert.equal(existsSync(r17NoOut), false, "Malformed --figma JSON must fail before writing recon.json/tokens.json");
    assert.throws(() => runAuditPipeline({ target: sameLineDir, sarifPath: join(r16OutFile, "child.sarif"), outDir: r17NoOut }), /parent is not a (valid )?directory/);
    assert.equal(existsSync(r17NoOut), false, "Regular-file parent for --sarif must fail before writing recon.json/tokens.json");
    assert.throws(() => runAuditPipeline({ target: sameLineDir, htmlPath: join(r16OutFile, "child.html"), outDir: r17NoOut }), /parent is not a (valid )?directory/);
    assert.equal(existsSync(r17NoOut), false, "Regular-file parent for --html must fail before writing recon.json/tokens.json");
    for (const cliBadFlag of [
      ["--figma", ""],
      ["--code-connect", ""],
      ["--baseline", "", "--current", join(scratch, "cur.json")],
      ["--ds-css", ""],
      ["--scope", "   "],
    ]) {
      assert.equal(spawnSync(process.execPath, [pipeSelfPath, sameLineDir, ...cliBadFlag], { encoding: "utf8" }).status, 2);
    }

    // Round 18 regressions (R18-A1-04, R18-A1-05, R18-A1-11):
    // 1. String dsCss passed programmatically must reach checkTarget()
    const r18DsDir = join(scratch, "r18-str-dscss");
    mkdirSync(join(r18DsDir, "src"), { recursive: true });
    writeFileSync(join(r18DsDir, "src/btn.css"), ".btn:focus { outline: none; }\n");
    const r18ExtCss = join(scratch, "r18-ext-ds.css");
    writeFileSync(r18ExtCss, ".btn:focus-within { box-shadow: 0 0 0 2px #000000; }\n");
    assert.equal(runAuditPipeline({ target: r18DsDir }).ciGate.floor, 1);
    assert.equal(runAuditPipeline({ target: r18DsDir, dsCss: r18ExtCss }).ciGate.floor, 0);

    // 2. [null] personas.json, --out/--sarif collision, invalid --url/--storybook/--axe fail upfront without writing partial files
    mkdirSync(join(r18DsDir, ".dsaf"), { recursive: true });
    writeFileSync(join(r18DsDir, ".dsaf/personas.json"), JSON.stringify({ personas: [null] }));
    const r18NoOut = join(scratch, "r18-no-partial-out");
    const r18NoSarif = join(scratch, "r18-no-partial.sarif");
    assert.throws(() => runAuditPipeline({ target: r18DsDir, outDir: r18NoOut, sarifPath: r18NoSarif }), /Invalid \.dsaf\/personas\.json/);
    assert.equal(existsSync(r18NoOut), false);
    assert.equal(existsSync(r18NoSarif), false);
    assert.throws(() => runAuditPipeline({ target: sameLineDir, outDir: r18NoOut, sarifPath: r18NoOut }), /Output path collision/);
    assert.equal(existsSync(r18NoOut), false);
    assert.throws(() => runAuditPipeline({ target: sameLineDir, url: "not-a-url", outDir: r18NoOut }), /not found/);
    assert.equal(existsSync(r18NoOut), false);
    assert.throws(() => runAuditPipeline({ target: sameLineDir, storybook: join(scratch, "missing-sb"), outDir: r18NoOut }), /Storybook path not found/);
    assert.equal(existsSync(r18NoOut), false);
    assert.throws(() => runAuditPipeline({ target: sameLineDir, url: "https://example.com", axePath: join(scratch, "missing-axe.js"), outDir: r18NoOut }), /Axe script file not found/);
    assert.equal(existsSync(r18NoOut), false);
    assert.equal(spawnSync(process.execPath, [pipeSelfPath, sameLineDir, sameLineDir], { encoding: "utf8" }).status, 2);

    // Round 19 regressions (R19-A1-03, R19-A1-04): non-array persona expectations & nested --sarif/--html collisions abort before partial writes
    writeFileSync(join(r18DsDir, ".dsaf/personas.json"), JSON.stringify({ personas: [{ id: "P01", name: "Ops", expectations: "clear labels" }] }));
    assert.throws(() => runAuditPipeline({ target: r18DsDir, outDir: r18NoOut, sarifPath: r18NoSarif }), /Invalid \.dsaf\/personas\.json/);
    assert.equal(existsSync(r18NoOut), false);
    assert.equal(existsSync(r18NoSarif), false);
    const r19Nest = join(scratch, "r19-sarif-html-col");
    assert.throws(() => runAuditPipeline({ target: sameLineDir, sarifPath: r19Nest, htmlPath: join(r19Nest, "report.html") }), /Output path collision/);
    assert.throws(() => runAuditPipeline({ target: sameLineDir, outDir: join(r19Nest, "sub"), sarifPath: r19Nest }), /Output path collision/);
    assert.throws(() => runAuditPipeline({ target: sameLineDir, outDir: r19Nest, sarifPath: join(r19Nest, "audit-summary.json") }), /Output path collision/);
    assert.equal(existsSync(r19Nest), false);

    // Round 20 regressions (R20-A1-M2, R20-A4-L4): symlink-aliased output paths must not bypass collision checks & N/A compliance must omit '%'
    const r20Real = join(scratch, "r20-real");
    const r20Link = join(scratch, "r20-link");
    mkdirSync(r20Real, { recursive: true });
    symlinkSync(r20Real, r20Link);
    assert.throws(
      () => runAuditPipeline({ target: sameLineDir, outDir: r20Link, sarifPath: join(r20Real, "audit-summary.json") }),
      /Output path collision/
    );
    assert.throws(
      () => runAuditPipeline({ target: sameLineDir, sarifPath: join(r20Link, "rep.out"), htmlPath: join(r20Real, "rep.out") }),
      /Output path collision/
    );
    assert.throws(
      () => runAuditPipeline({ target: sameLineDir, outDir: join(r20Link, "sub"), sarifPath: join(r20Real, "sub") }),
      /Output path collision/
    );
    assert.equal(existsSync(join(r20Real, "sub")), false, "Symlink parent collision with non-existent child must abort before creating sub");
    assert.doesNotMatch(
      renderCheckSummary({
        passed: true,
        recon: { recommendedMode: "S", surfaceMode: "read" },
        tokens: { drift: { tokenCompliancePct: null } },
        ciGate: { floor: 0, reflex: 0 },
        personas: { count: 0 },
        ciFindings: [],
      }),
      /N\/A%/
    );

    // Round 21 regressions (R21-A1-L2, R21-A1-L3, R21-A4-M1, R21-A4-L2): Coverage N/A without '%', Usage runtime flags, and --format validation before --json
    const emptyFigmaPath = join(scratch, "r21-empty-figma.json");
    writeFileSync(emptyFigmaPath, "{}\n");
    const r21FigmaPipe = runAuditPipeline({ target: sameLineDir, figmaPath: emptyFigmaPath });
    assert.equal(r21FigmaPipe.figmaDiff.summary.triangulationCoveragePct, null);
    const r21Md = renderAuditMarkdown(r21FigmaPipe);
    assert.match(r21Md, /\*\*Coverage:\*\* N\/A \(0\/0\)/);
    assert.doesNotMatch(r21Md, /N\/A%/);
    const r21HelpOut = spawnSync(process.execPath, [pipeSelfPath, "--help"], { encoding: "utf8" });
    assert.equal(r21HelpOut.status, 0);
    for (const flg of ["--cdp", "--target", "--extended-viewports", "--no-hide-overlays"]) {
      assert.ok(r21HelpOut.stdout.includes(flg), `Usage must document ${flg}`);
    }
    assert.equal(
      spawnSync(process.execPath, [pipeSelfPath, sameLineDir, "--format", "bogus", "--json"], { encoding: "utf8" }).status,
      2
    );

    // Round 22 regression (R22-A1-07): directory at .dsaf/personas.json raises contextual error instead of raw EISDIR
    const r22PersonasDirRepo = join(scratch, "r22-personas-dir");
    mkdirSync(join(r22PersonasDirRepo, ".dsaf/personas.json"), { recursive: true });
    writeFileSync(join(r22PersonasDirRepo, "app.css"), ".ok { opacity: 1; }\n");
    assert.throws(
      () => runAuditPipeline({ target: r22PersonasDirRepo }),
      /expected a regular file/
    );

    // Round 23 regressions (#8, #46): nested outDir reserved collisions & pre-existing dir abort cleanly; case-insensitive --format
    const r23OutCol = join(scratch, "r23-out-col");
    const r23App = join(scratch, "r23-app");
    mkdirSync(r23App, { recursive: true });
    writeFileSync(join(r23App, "index.html"), '<html lang="en"><head><title>OK</title></head><body><main>ok</main></body></html>');
    assert.throws(() => runAuditPipeline({ target: r23App, outDir: r23OutCol, sarifPath: join(r23OutCol, "recon.json/sub.sarif") }));
    assert.equal(existsSync(join(r23OutCol, "recon.json")), false);
    const r23PreDir = join(scratch, "r23-out-predir");
    mkdirSync(join(r23PreDir, "tokens.json"), { recursive: true });
    assert.throws(() => runAuditPipeline({ target: r23App, outDir: r23PreDir }));
    assert.equal(existsSync(join(r23PreDir, "recon.json")), false);
    assert.equal(
      spawnSync(process.execPath, [fileURLToPath(import.meta.url), r23App, "--format", "JSON"], { encoding: "utf8" }).status,
      0
    );

    // Round 24 regressions (A1 H1, A1 M5, A4 H2):
    // 1. Refuse symlinks on --out, --sarif, --html, --out/<reserved>, and symlinked reserved collision + upfront --storybook <dir> / --url <emptyDir> / --baseline <dir>
    const r24OutsideDir = join(scratch, "r24-outside");
    mkdirSync(r24OutsideDir, { recursive: true });
    const r24Secret = join(r24OutsideDir, "secret.txt");
    writeFileSync(r24Secret, "KEEP_ME\n");
    const r24OutLink = join(r23App, "out-sym");
    symlinkSync(r24OutsideDir, r24OutLink);
    assert.throws(() => runAuditPipeline({ target: r23App, outDir: r24OutLink }), /symlinked output path/i);
    assert.equal(existsSync(join(r24OutsideDir, "recon.json")), false);

    const r24SarifLink = join(r23App, "sym.sarif");
    symlinkSync(r24Secret, r24SarifLink);
    assert.throws(() => runAuditPipeline({ target: r23App, sarifPath: r24SarifLink }), /symlinked output path/i);
    assert.equal(readFileSync(r24Secret, "utf8"), "KEEP_ME\n");

    const r24OutWithSymFile = join(scratch, "r24-out-res-sym");
    mkdirSync(r24OutWithSymFile, { recursive: true });
    symlinkSync(r24Secret, join(r24OutWithSymFile, "recon.json"));
    assert.throws(() => runAuditPipeline({ target: r23App, outDir: r24OutWithSymFile }), /symlinked output path/i);
    assert.equal(readFileSync(r24Secret, "utf8"), "KEEP_ME\n");

    const r24ColDir = join(scratch, "r24-res-col");
    mkdirSync(r24ColDir, { recursive: true });
    const r24TargetSarif = join(scratch, "r24-col.sarif");
    writeFileSync(r24TargetSarif, "sarif\n");
    symlinkSync(r24TargetSarif, join(r24ColDir, "audit-summary.json"));
    assert.throws(
      () => runAuditPipeline({ target: r23App, outDir: r24ColDir, sarifPath: r24TargetSarif }),
      /Output path collision/
    );

    const r24SbDir = join(scratch, "r24-sb-dir");
    const r24EmptyUrlDir = join(scratch, "r24-empty-url-dir");
    const r24AbortOut = join(scratch, "r24-abort-out");
    mkdirSync(r24SbDir, { recursive: true });
    mkdirSync(r24EmptyUrlDir, { recursive: true });
    assert.throws(() => runAuditPipeline({ target: r23App, storybook: r24SbDir, outDir: r24AbortOut }), /not a file/);
    assert.throws(() => runAuditPipeline({ target: r23App, url: r24EmptyUrlDir, outDir: r24AbortOut }), /no HTML files/i);
    assert.throws(() => runAuditPipeline({ target: r23App, baselinePath: r24SbDir, currentPath: join(scratch, "r24-empty.json"), outDir: r24AbortOut }), /not found|not a regular file/);
    assert.equal(existsSync(r24AbortOut), false, "Failed upfront checks must not create --out");

    // Round 25 regressions (A1-M1..M2 upfront --baseline/--routes/--url/--storybook/--cdp validation before mkdirSync, A4-H1/L1)
    const r25PipeSelf = fileURLToPath(import.meta.url);
    const r25BadBase = join(scratch, "r25-bad-base.json");
    const r25GoodUsability = join(scratch, "r25-good-usab.json");
    const r25GoodVisual = join(scratch, "r25-good-vis.json");
    writeFileSync(r25BadBase, JSON.stringify({ schema: "wrong/1", type: "usability", criteria: { before: {} }, phases: { before: {} } }));
    writeFileSync(r25GoodUsability, JSON.stringify({ schema: "dsaf-scores/2", type: "usability", criteria: { before: {} }, phases: { before: {} } }));
    writeFileSync(r25GoodVisual, JSON.stringify({ schema: "dsaf-scores/2", type: "visual", criteria: { before: {} }, phases: { before: {} } }));
    assert.equal(
      spawnSync(process.execPath, [r25PipeSelf, r23App, "--baseline", r25BadBase, "--current", r25GoodUsability, "--out", r24AbortOut], { encoding: "utf8" }).status,
      2
    );
    assert.equal(
      spawnSync(process.execPath, [r25PipeSelf, r23App, "--baseline", r25GoodUsability, "--current", r25GoodVisual, "--out", r24AbortOut], { encoding: "utf8" }).status,
      2
    );
    assert.equal(
      spawnSync(process.execPath, [r25PipeSelf, r23App, "--routes", "/a,,/b", "--url", "https://example.com", "--out", r24AbortOut], { encoding: "utf8" }).status,
      2
    );
    assert.equal(
      spawnSync(process.execPath, [r25PipeSelf, r23App, "--routes", "/", "--out", r24AbortOut], { encoding: "utf8" }).status,
      2
    );
    assert.equal(
      spawnSync(process.execPath, [r25PipeSelf, r23App, "--url", pathToFileURL(join(scratch, "nonexistent-dsaf-r25.html")).href, "--out", r24AbortOut], { encoding: "utf8" }).status,
      2
    );
    assert.equal(
      spawnSync(process.execPath, [r25PipeSelf, r23App, "--url", "data:no-comma", "--out", r24AbortOut], { encoding: "utf8" }).status,
      2
    );
    assert.equal(
      spawnSync(process.execPath, [r25PipeSelf, r23App, "--cdp", "http://", "--out", r24AbortOut], { encoding: "utf8" }).status,
      2
    );
    const r25SbNoIframe = join(scratch, "r25-sb-no-iframe");
    mkdirSync(r25SbNoIframe, { recursive: true });
    writeFileSync(join(r25SbNoIframe, "index.json"), JSON.stringify({ entries: {} }));
    assert.equal(
      spawnSync(process.execPath, [r25PipeSelf, r23App, "--storybook", join(r25SbNoIframe, "index.json"), "--out", r24AbortOut], { encoding: "utf8" }).status,
      2
    );
    const r25SbBadSchema = join(scratch, "r25-sb-bad-schema");
    mkdirSync(r25SbBadSchema, { recursive: true });
    writeFileSync(join(r25SbBadSchema, "index.json"), "{}");
    writeFileSync(join(r25SbBadSchema, "iframe.html"), "<html></html>");
    assert.equal(
      spawnSync(process.execPath, [r25PipeSelf, r23App, "--storybook", join(r25SbBadSchema, "index.json"), "--out", r24AbortOut], { encoding: "utf8" }).status,
      2
    );
    assert.equal(existsSync(r24AbortOut), false, "R25 invalid upfront params must exit 2 without creating --out");

    const r25HtmlLink = join(r23App, "sym.html");
    symlinkSync(r24Secret, r25HtmlLink);
    assert.throws(() => runAuditPipeline({ target: r23App, htmlPath: r25HtmlLink }), /symlinked output path/i);
    assert.equal(readFileSync(r24Secret, "utf8"), "KEEP_ME\n");

    const r25PipeCliSym = join(scratch, "r25-pipe-cli-sym.mjs");
    symlinkSync(r25PipeSelf, r25PipeCliSym);
    assert.equal(spawnSync(process.execPath, [r25PipeCliSym, "--help"], { encoding: "utf8" }).status, 0);

    // Round 27 (A1-M1): --url <dir> accepts only top-level regular .html/.htm files (matching audit-runtime) and aborts before creating --out
    const r27SubHtml = join(scratch, "r27-sub-html");
    const r27TxtOnly = join(scratch, "r27-txt-only");
    const r27BrokenUrlDir = join(scratch, "r27-broken-html-dir");
    const r27AbortOut = join(scratch, "r27-abort-out");
    mkdirSync(join(r27SubHtml, "sub"), { recursive: true });
    mkdirSync(r27TxtOnly, { recursive: true });
    mkdirSync(r27BrokenUrlDir, { recursive: true });
    writeFileSync(join(r27SubHtml, "sub/index.html"), "<html><body>sub</body></html>");
    writeFileSync(join(r27TxtOnly, "notes.txt"), "not html");
    symlinkSync(join(scratch, "missing-r27.html"), join(r27BrokenUrlDir, "broken.html"));
    for (const badUrlDir of [r27SubHtml, r27TxtOnly, r27BrokenUrlDir]) {
      const r27Run = spawnSync(
        process.execPath,
        [r25PipeSelf, r23App, "--url", badUrlDir, "--out", r27AbortOut],
        { encoding: "utf8" }
      );
      assert.equal(r27Run.status, 2, `R27 A1-M1: ${badUrlDir} must exit 2 before pipeline runs`);
    }
    assert.equal(existsSync(r27AbortOut), false, "R27 A1-M1: failed --url dir check must not create --out");

    // R30 (A1-L3) & R57 (A3-M6): buildRuntimeArgs must place '--' before opts.url, and only pass --live for http(s) URLs
    {
      const r30RtArgs = buildRuntimeArgs({ url: "-page.html", routes: "/a" }, null);
      assert.deepEqual(r30RtArgs.slice(-2), ["--", "-page.html"]);
      const r30Parsed = parseRuntimeArgs(r30RtArgs);
      assert.deepEqual(r30Parsed.targets, ["-page.html"]);
      assert.equal(r30Parsed.live, false, "R57 A3-M6: local file -page.html must not enable --live");
      const r57LiveParsed = parseRuntimeArgs(buildRuntimeArgs({ url: "https://example.com", routes: "/a" }, null));
      assert.equal(r57LiveParsed.live, true, "R57 A3-M6: https:// URL must enable --live");
    }

    // R31 (A1-L2, A1-L4): renderAuditMarkdown table escaping and whitespace-padded URL/Storybook handling
    {
      const r31Md = renderAuditMarkdown({
        target: r23App,
        passed: true,
        recon: { recommendedMode: "P", topologyLabel: "Product", surfaceMode: "operate", estimatedMaturity: "tier_2_baseline", t2MockRequired: false },
        tokens: {
          filesScanned: { uiAndStyle: 1, tokenJson: 0 },
          drift: {
            demoFilesSkipped: [],
            serverImageFiles: [],
            tokenCompliancePct: 100,
            colorTokenRefs: 1,
            hardcodedColorHits: 0,
            orphanCssVariableCount: 0,
            semanticOrphanCount: 0,
            paletteScaleUnusedCount: 0,
            importantOverrides: 0,
            offGridSpacingHits: 0,
            tailwind: { arbitraryColors: 0, arbitrarySpacing: 0, primitiveColors: 0 },
          },
        },
        ciGate: { floor: 0, reflex: 0, finish: 0, waived: 0, unusedIgnores: 0 },
        personas: {
          count: 1,
          source: "custom|source",
          items: [
            {
              id: "id|1`bad",
              name: "Alice | Admin\nLine2",
              axis: "kb|motion",
              impactedCount: 2,
              findingRules: ["dsaf/rule|a`1"],
            },
          ],
        },
      });
      const pRow = r31Md.split("\n").find((l) => l.startsWith("| ``id"));
      assert.ok(pRow, "R31 A1-L2: escaped persona row must exist");
      assert.ok(!/\n/.test(pRow));
      assert.equal(pRow.match(/(?<!\\)\|/g)?.length, 6, "R31 A1-L2: persona row must have exactly 6 unescaped pipes");
      assert.match(pRow, /\\\|/, "R31 A1-L2: pipes inside cells must be escaped");
      assert.ok(pRow.includes("``id\\|1`bad``") && pRow.includes("``dsaf/rule\\|a`1``"), "R31 A1-L2: backticks inside code cells must use CommonMark multi-backtick fences");

      const r31TrimArgs = buildRuntimeArgs(
        { url: "  https://example.com  ", storybook: "  https://example.com/index.json  ", cdp: " 9222 " },
        null
      );
      assert.deepEqual(r31TrimArgs, [
        "--live",
        "--cdp",
        "9222",
        "--storybook",
        "https://example.com/index.json",
        "--json",
        "--",
        "https://example.com",
      ]);
      assert.throws(() => runAuditPipeline({ target: r23App, url: "  ftp://bad.example  " }), /Unsupported runtime --url scheme/i);
      assert.throws(() => runAuditPipeline({ target: r23App, url: "  https://[::1  " }), /Invalid runtime --url/i);
      assert.throws(() => runAuditPipeline({ target: r23App, storybook: "  ftp://bad.example/index.json  " }), /Unsupported --storybook URL scheme/i);
      assert.throws(() => runAuditPipeline({ target: r23App, storybook: "  https://[::1/index.json  " }), /Invalid --storybook URL/i);
      assert.throws(() => runAuditPipeline({ target: r23App, url: "http:127.0.0.1:19999" }), /must start with http:\/\/ or https:\/\//i);
      assert.throws(() => runAuditPipeline({ target: r23App, storybook: "http:127.0.0.1:19999" }), /must start with http:\/\/ or https:\/\//i);

      // R33 A1-M2: reject escaping symlinks on .dsaf/personas.json and .dsaf/
      const r33ExtJson = join(scratch, "r33-secret-personas.json");
      writeFileSync(r33ExtJson, JSON.stringify({ personas: [{ id: "P01", name: "Leaked" }] }));
      const r33SymFileRepo = join(scratch, "r33-sym-personas-file");
      mkdirSync(join(r33SymFileRepo, ".dsaf"), { recursive: true });
      writeFileSync(join(r33SymFileRepo, "index.html"), "<main><h1>Ok</h1></main>\n");
      symlinkSync(r33ExtJson, join(r33SymFileRepo, ".dsaf/personas.json"));
      assert.throws(
        () => runAuditPipeline({ target: r33SymFileRepo }),
        /symlinks are not allowed|outside target root/i,
        "R33 A1-M2: escaping .dsaf/personas.json symlink must be rejected"
      );
      const r33ExtDir = join(scratch, "r33-ext-dsaf-dir");
      mkdirSync(r33ExtDir, { recursive: true });
      writeFileSync(join(r33ExtDir, "personas.json"), JSON.stringify({ personas: [{ id: "P01", name: "LeakedDir" }] }));
      const r33SymDirRepo = join(scratch, "r33-sym-personas-dir");
      mkdirSync(r33SymDirRepo, { recursive: true });
      writeFileSync(join(r33SymDirRepo, "index.html"), "<main><h1>Ok</h1></main>\n");
      symlinkSync(r33ExtDir, join(r33SymDirRepo, ".dsaf"));
      assert.throws(
        () => runAuditPipeline({ target: r33SymDirRepo }),
        /symlinks are not allowed|outside target root/i,
        "R33 A1-M2: symlinked .dsaf directory must be rejected"
      );

      // R37 (R36-A1-L1): invalid scorecard type or weight mismatch must fail upfront with exit 2 before mkdirSync
      const r37AbortOut = join(scratch, "r37-abort-out");
      const r37BogusA = join(scratch, "r37-bogus-a.json");
      const r37BogusB = join(scratch, "r37-bogus-b.json");
      writeFileSync(r37BogusA, JSON.stringify({ schema: "dsaf-scores/2", type: "bogus", criteria: { before: {} }, phases: { before: { total: 50 } } }));
      writeFileSync(r37BogusB, JSON.stringify({ schema: "dsaf-scores/2", type: "bogus", criteria: { before: {} }, phases: { before: { total: 60 } } }));
      assert.equal(
        spawnSync(process.execPath, [r25PipeSelf, r23App, "--baseline", r37BogusA, "--current", r37BogusB, "--out", r37AbortOut], { encoding: "utf8" }).status,
        2,
        "R36 A1-L1: bogus audit type on both scorecards must fail upfront with exit 2"
      );
      assert.equal(existsSync(r37AbortOut), false, "R36 A1-L1: bogus audit type must not create --out");

      const r37WeightA = join(scratch, "r37-weight-a.json");
      const r37WeightB = join(scratch, "r37-weight-b.json");
      writeFileSync(r37WeightA, JSON.stringify({ schema: "dsaf-scores/2", type: "usability", weights: { a: 0.5, b: 0.5 }, criteria: { before: {} }, phases: { before: { total: 50 } } }));
      writeFileSync(r37WeightB, JSON.stringify({ schema: "dsaf-scores/2", type: "usability", weights: { a: 0.8, b: 0.2 }, criteria: { before: {} }, phases: { before: { total: 60 } } }));
      assert.equal(
        spawnSync(process.execPath, [r25PipeSelf, r23App, "--baseline", r37WeightA, "--current", r37WeightB, "--out", r37AbortOut], { encoding: "utf8" }).status,
        2,
        "R36 A1-L1: mismatched pillar weights must fail upfront with exit 2"
      );
      assert.equal(existsSync(r37AbortOut), false, "R36 A1-L1: mismatched weights must not create --out");

      // Persona groups: the pattern table names exactly RULE_PERSONA_GROUPS (the values meta.personaGroup accepts), in order,
      // and module rules route by meta.personaGroup (dsaf/a11y-meta-viewport matches no rule-id pattern).
      {
        assert.deepEqual(PERSONA_GROUP_PATTERNS.map(([name]) => name), [...RULE_PERSONA_GROUPS]);
        assert.equal(personaGroupOf("dsaf/a11y-meta-viewport"), "zoom");
        assert.equal(personaGroupOf("DSAF/Named-Color"), "color-token");
        assert.equal(personaGroupOf("dsaf/a11y-area-alt"), "a11y", "a module rule without personaGroup routes by its id");
      }
      // Round 42 (R41-A3-M4 mapFindingToPersonas coverage for guardrail & waiver rules):
      const r42Personas = [
        { id: "P01", name: "Checkout Flow Visitor", axis: "layout", expectations: ["responsive layout"] },
        { id: "P02", name: "Design System Conformance Maintainer", axis: "conformance", expectations: ["token governance", "aria keyboard focus"] },
      ];
      for (const rId of [
        "dsaf/tailwind-arbitrary",
        "dsaf/semantic-orphan-var",
        "dsaf/floor-waiver-rejected",
        "dsaf/waiver-reason-weak",
        "dsaf/unused-ignore",
      ]) {
        assert.deepEqual(
          mapFindingToPersonas({ ruleId: rId }, r42Personas),
          ["P02"],
          `R42 A3-M4: ${rId} must map to conformance/governance persona rather than unrelated personas[0]`
        );
      }

      // Round 43 (R42-A3-H11 regression finding + SARIF, R42-A3-M12 scope recon & includeDemos, R42-A3-M13 mapFindingToPersonas, R42-A3-M14 routes/cdp validation):
      assert.throws(
        () => runAuditPipeline({ target: r23App, url: "index.html", routes: "/about" }),
        /--routes.*http/,
        "R43 A3-M14: --routes with non-http URL must reject upfront"
      );
      assert.throws(
        () => runAuditPipeline({ target: r23App, cdp: "9222", url: "https://example.com" }),
        /Cannot combine '--cdp'/,
        "R43 A3-M14: --cdp + --url must reject upfront"
      );
      assert.throws(
        () => runAuditPipeline({ target: r23App, cdp: "9222", storybook: "https://example.com/index.json" }),
        /Cannot combine '--cdp'/,
        "R43 A3-M14: --cdp + --storybook must reject upfront"
      );

      assert.deepEqual(
        mapFindingToPersonas({ ruleId: "dsaf/no-100vw" }, [{ id: "PX", name: "OnlyContrast", axis: "contrast", expectations: [] }]),
        [],
        "R43 A3-M13: unmatched custom persona list must return [] rather than personas[0]"
      );
      assert.deepEqual(
        mapFindingToPersonas({ ruleId: "dsaf/runtime-check-failed" }, [
          { id: "P_LOW", name: "Low Vision Reader", axis: "contrast", expectations: ["high contrast"] },
        ]),
        ["P_LOW"],
        "R43 A3-M13: runtime-check-failed must map to contrast/mobile/motion personas"
      );
      assert.deepEqual(
        mapFindingToPersonas({ ruleId: "dsaf/regression-detected" }, r42Personas),
        ["P02"],
        "R43 A3-M13: regression-detected must map to conformance/maintainer personas"
      );

      const r43PipeDir = join(scratch, "r43-pipe");
      mkdirSync(join(r43PipeDir, "src"), { recursive: true });
      mkdirSync(join(r43PipeDir, "demos"), { recursive: true });
      writeFileSync(join(r43PipeDir, "src/ok.css"), ".ok { color: var(--brand, #1d4ed8); }\n");
      writeFileSync(join(r43PipeDir, "demos/bad.css"), ".bad:focus { outline: none; }\n");
      const r43NoDemo = runAuditPipeline({ target: r43PipeDir });
      assert.equal(r43NoDemo.ciGate.floor, 0, "R43 A3-M12: default pipeline skips demos/");
      const r43WithDemo = runAuditPipeline({ target: r43PipeDir, includeDemos: true });
      assert.equal(r43WithDemo.ciGate.floor, 1, "R43 A3-M12: includeDemos reaches checkTarget and scans demos/");
      const r43ScopedRes = runAuditPipeline({ target: r43PipeDir, scope: "src" });
      assert.ok(r43ScopedRes.recon.filesScanned <= 2, "R43 A3-M12: recon runs within --scope");

      const r43RegBase = join(scratch, "r43-reg-base.json");
      const r43RegCur = join(scratch, "r43-reg-cur.json");
      const r43RegSarif = join(scratch, "r43-reg.sarif.json");
      const r43RegHtml = join(scratch, "r43-reg.html");
      const mkSc = (s) => ({
        schema: "dsaf-scores/2",
        type: "visual",
        criteria: { before: Object.fromEntries(Array.from({ length: 14 }, (_, k) => [`V${String(k + 1).padStart(2, "0")}`, { score: s, findings: s < 2 ? ["F-1"] : [] }])) },
        phases: { before: { total: s === 2 ? 100 : 0 } },
      });
      writeFileSync(r43RegBase, JSON.stringify(mkSc(2)));
      writeFileSync(r43RegCur, JSON.stringify(mkSc(0)));
      const r43RegPipe = runAuditPipeline({
        target: r43PipeDir,
        baselinePath: r43RegBase,
        currentPath: r43RegCur,
        sarifPath: r43RegSarif,
        htmlPath: r43RegHtml,
      });
      assert.equal(r43RegPipe.passed, false);
      assert.ok(r43RegPipe.ciGate.floor >= 1, "R43 A3-H11: regression must increment ciGate.floor");
      const r43RegFinding = r43RegPipe.ciFindings.find((f) => f.ruleId === "dsaf/regression-detected" && f.tier === "floor");
      assert.ok(r43RegFinding, "R43 A3-H11: dsaf/regression-detected finding must be emitted");
      assert.match(r43RegFinding.message, /\[audit-diff\] Blocked:/, "R59 #11: dsaf/regression-detected message must surface [audit-diff] summary");
      assert.doesNotMatch(r43RegFinding.message, /^#\s*DSAF No-Silent-Regression Diff/, "R59 #11: dsaf/regression-detected message must not be Markdown H1");
      const r43SarifDoc = JSON.parse(readFileSync(r43RegSarif, "utf8"));
      assert.ok(r43SarifDoc.runs[0].results.some((r) => r.ruleId === "dsaf/regression-detected"));
      const r43HtmlStr = readFileSync(r43RegHtml, "utf8");
      assert.match(r43HtmlStr, /Regression Diff/);
      assert.match(r43HtmlStr, /\[audit-diff\] Blocked:/, "R59 #11: HTML Regression Diff banner must surface [audit-diff] summary");

      // Round 44 (R43-A3-M7 external --out SARIF URI, R43-A3-L8 diff operational error, R43-A3-L9 Windows drive paths, R43-A3-L10 stdout flag conflicts):
      const r44ExtOut = join(scratch, "r44-external-out");
      const r44ExtSarif = join(scratch, "r44-ext-reg.sarif.json");
      const r44ExtPipe = runAuditPipeline({
        target: r43PipeDir,
        outDir: r44ExtOut,
        baselinePath: r43RegBase,
        currentPath: r43RegCur,
        sarifPath: r44ExtSarif,
      });
      const r44RegFinding = r44ExtPipe.ciFindings.find((f) => f.ruleId === "dsaf/regression-detected");
      assert.equal(r44RegFinding?.file, "audit-diff.md", "R44 A3-M7: regression finding must not emit escaping '../' URI when --out is outside target");
      const r44ExtSarifDoc = JSON.parse(readFileSync(r44ExtSarif, "utf8"));
      const r44SarifUri = r44ExtSarifDoc.runs[0].results.find((r) => r.ruleId === "dsaf/regression-detected")?.locations?.[0]?.physicalLocation?.artifactLocation?.uri;
      assert.ok(r44SarifUri && !r44SarifUri.startsWith(".."), "R44 A3-M7: SARIF URI must not escape target root");

      const r44BadJson = join(scratch, "r44-bad-base.json");
      writeFileSync(r44BadJson, "{ invalid-json");
      assert.throws(
        () => runAuditPipeline({ target: r43PipeDir, baselinePath: r44BadJson, currentPath: r43RegCur }),
        /invalid JSON/i,
        "R44 A3-L8: malformed baseline JSON must throw fatal error rather than logging dsaf/regression-detected"
      );
      const r44MismatchBase = join(scratch, "r44-mismatch-base.json");
      writeFileSync(r44MismatchBase, JSON.stringify({ ...mkSc(2), type: "usability" }));
      assert.throws(
        () => runAuditPipeline({ target: r43PipeDir, baselinePath: r44MismatchBase, currentPath: r43RegCur }),
        /differing audit types/i,
        "R44 A3-L8: mismatched scorecard audit type must throw fatal error rather than logging dsaf/regression-detected"
      );

      assert.throws(
        () => runAuditPipeline({ target: r43PipeDir, url: "C:\\missing-r44\\index.html" }),
        /not found/i,
        "R44 A3-L9: Windows drive-letter --url must not fail as unsupported URL scheme"
      );
      assert.throws(
        () => runAuditPipeline({ target: r43PipeDir, storybook: "D:/missing-r44/index.json" }),
        /not found/i,
        "R44 A3-L9: Windows drive-letter --storybook must not fail as unsupported URL scheme"
      );
      assert.throws(
        () => runAuditPipeline({ target: r43PipeDir, storybook: pathToFileURL(join(scratch, "missing-r45-sb/index.json")).href }),
        /not found/i,
        "R45 A3-M4: file:// URL for --storybook must resolve to path check rather than unsupported scheme"
      );

      const pipeSelfPath = fileURLToPath(import.meta.url);
      for (const badFlags of [
        ["--format", "sarif", "--json"],
        ["--github", "--compact"],
        ["--format", "json", "--github"],
      ]) {
        const resConflict = spawnSync(process.execPath, [pipeSelfPath, r43PipeDir, ...badFlags], { encoding: "utf8" });
        assert.equal(resConflict.status, 2, `R44 A3-L10: conflicting flags (${badFlags.join(" ")}) must exit 2`);
      }

      // Round 56 (A3-M7 & A3-L3: upfront routes origin check, empty storybook stories, and malformed --cdp scheme before --out creation):
      const r56BadOut1 = join(scratch, "r56-never-out-1");
      assert.throws(
        () => runAuditPipeline({ target: r43PipeDir, url: "https://example.com", routes: "https://evil.com/x", outDir: r56BadOut1 }),
        /escapes target origin/i,
        "R56 A3-M7: cross-origin --routes must fail upfront"
      );
      assert.equal(existsSync(r56BadOut1), false, "R56 A3-M7: failed --routes must not create --out");

      const r56SbEmptyDir = join(scratch, "r56-sb-empty");
      mkdirSync(r56SbEmptyDir, { recursive: true });
      writeFileSync(join(r56SbEmptyDir, "index.json"), JSON.stringify({ entries: {} }));
      writeFileSync(join(r56SbEmptyDir, "iframe.html"), "<html><body></body></html>");
      const r56BadOut2 = join(scratch, "r56-never-out-2");
      assert.throws(
        () => runAuditPipeline({ target: r43PipeDir, storybook: join(r56SbEmptyDir, "index.json"), outDir: r56BadOut2 }),
        /no story entries/i,
        "R56 A3-M7: local Storybook with 0 stories must fail upfront"
      );
      assert.equal(existsSync(r56BadOut2), false, "R56 A3-M7: failed empty --storybook must not create --out");

      const r56BadOut3 = join(scratch, "r56-never-out-3");
      assert.throws(
        () => runAuditPipeline({ target: r43PipeDir, cdp: "http:127.0.0.1:9222", outDir: r56BadOut3 }),
        /http\(s\):\/\/ or ws\(s\):\/\//i,
        "R56 A3-L3: schemeless http: --cdp must fail upfront"
      );
      assert.equal(existsSync(r56BadOut3), false, "R56 A3-L3: failed --cdp must not create --out");
    }

    // R57 (A3-M7 flag-shaped option values & A3-L2 .htm URL directory detection):
    {
      const plSelfPath = fileURLToPath(import.meta.url);
      for (const badCliArgs of [
        [r23App, "--out", "--json"],
        [r23App, "--url", "--scope"],
        [r23App, "--ds-css", "--compact"],
        [r23App, "--format", "-h"],
        ["--out"],
      ]) {
        const res = spawnSync(process.execPath, [plSelfPath, ...badCliArgs], { encoding: "utf8" });
        assert.equal(res.status, 2, `R57 A3-M7: '${badCliArgs.join(" ")}' must exit 2`);
      }
      const r57NoHtmlDir = join(scratch, "r57-no-html-dir");
      mkdirSync(r57NoHtmlDir, { recursive: true });
      writeFileSync(join(r57NoHtmlDir, "notes.txt"), "not html\n");
      assert.throws(
        () => runAuditPipeline({ target: r23App, url: r57NoHtmlDir, storybook: join(scratch, "r57-missing-sb.json") }),
        /contains no HTML files/i,
        "R57 A3-L2: --url directory without .html/.htm must fail HTML check"
      );
      const r57HtmDir = join(scratch, "r57-htm-dir");
      mkdirSync(r57HtmDir, { recursive: true });
      writeFileSync(join(r57HtmDir, "page.HTM"), "<!doctype html><html><body>ok</body></html>");
      assert.throws(
        () => runAuditPipeline({ target: r23App, url: r57HtmDir, storybook: join(scratch, "r57-missing-sb.json") }),
        /Storybook path not found/i,
        "R57 A3-L2: .HTM file in --url directory must pass HTML check and reach --storybook validation"
      );
    }

    // R58 (A3-L2: --scope + repo-root-relative --ds-css resolved against <target> from external cwd):
    {
      const r58Repo = join(scratch, "r58-scoped-dscss");
      const r58Cwd = join(scratch, "r58-other-cwd");
      mkdirSync(join(r58Repo, "styles"), { recursive: true });
      mkdirSync(join(r58Repo, "apps/web/src"), { recursive: true });
      mkdirSync(r58Cwd, { recursive: true });
      writeFileSync(join(r58Repo, "package.json"), JSON.stringify({ name: "r58-mono", dependencies: { react: "^19.0.0" } }));
      writeFileSync(join(r58Repo, "styles/custom-focus.css"), ".btn:focus-visible { outline: 2px solid #1d4ed8; }\n");
      writeFileSync(join(r58Repo, "apps/web/tokens.json"), JSON.stringify({ color: { primary: { $type: "color", $value: "#1d4ed8" } } }));
      writeFileSync(join(r58Repo, "apps/web/src/Btn.tsx"), 'export const Btn = () => <button className="btn">Save</button>;\n');
      const r58Res = spawnSync(
        process.execPath,
        [fileURLToPath(import.meta.url), r58Repo, "--scope", "apps/web", "--ds-css", "styles/custom-focus.css", "--json"],
        { cwd: r58Cwd, encoding: "utf8" }
      );
      assert.equal(r58Res.status, 0, `R58 A3-L2: repo-root-relative --ds-css with --scope must succeed from external cwd: ${r58Res.stderr}`);
      const r58Parsed = JSON.parse(r58Res.stdout);
      assert.equal(r58Parsed.schema, "dsaf-audit/1");
      assert.equal(r58Parsed.passed, true);
      assert.equal(r58Parsed.ciGate.floor, 0);
    }

    // R99 A2-L1: --prefix=--ds- must be accepted while empty/flag-shaped values exit 2
    {
      const plSelfPath = fileURLToPath(import.meta.url);
      for (const okArgs of [
        [r23App, "--prefix=--ds-", "--json"],
        [r23App, "--prefix=--uxs-", "--json"],
      ]) {
        const res = spawnSync(process.execPath, [plSelfPath, ...okArgs], { encoding: "utf8" });
        assert.equal(res.status, 0, `R99 A2-L1: '${okArgs.join(" ")}' must succeed: ${res.stderr}`);
        assert.equal(JSON.parse(res.stdout).schema, "dsaf-audit/1");
      }
      for (const badArgs of [
        [r23App, "--prefix", "   "],
        [r23App, "--prefix", "--json"],
        [r23App, "--prefix=--format"],
        [r23App, "--prefix=-h"],
        [r23App, "--prefix=--"],
      ]) {
        const res = spawnSync(process.execPath, [plSelfPath, ...badArgs], { encoding: "utf8" });
        assert.equal(res.status, 2, `R99 A2-L1 negative: '${badArgs.join(" ")}' must exit 2: ${res.stderr}`);
      }
    }

    // R149: multiset deduplication for active & waived findings on the same line
    {
      const r149Dir = join(scratch, "r149-multiset");
      mkdirSync(r149Dir, { recursive: true });
      writeFileSync(join(r149Dir, "tokens.css"), ":root { --ok: #000000; }\n");
      writeFileSync(
        join(r149Dir, "a.css"),
        [
          "/* dsaf-ignore dsaf/hardcoded-color -- approved multi-swatch palette */",
          ".a { color: #112233; background: #445566; }",
          ".c { color: color-mix(in srgb, #123456 50%, rgb(10, 20, 30)); }",
          "",
        ].join("\n")
      );
      const pipRes = runAuditPipeline({ target: r149Dir });
      assert.equal(pipRes.ciGate.waived, 2, `R149 expected waived=2 for two same-line waived hits: ${JSON.stringify(pipRes.ciGate)}`);
      assert.equal(pipRes.ciGate.reflex, 2, `R149 expected reflex=2 for color-mix hex+rgb: ${JSON.stringify(pipRes.ciGate)}`);
    }

    // R155: --url directory preflight must reject directories containing only escaping HTML symlinks
    {
      const r155Root = join(scratch, "r155-url-sym");
      const repoDir = join(r155Root, "repo");
      const distDir = join(repoDir, "dist");
      const outDir = join(r155Root, "outside");
      mkdirSync(distDir, { recursive: true });
      mkdirSync(outDir, { recursive: true });
      writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "r155-app" }));
      const outsideHtml = join(outDir, "secret.html");
      writeFileSync(outsideHtml, "<!doctype html><html><body>secret</body></html>\n");
      let linked = true;
      try {
        symlinkSync(outsideHtml, join(distDir, "escape.html"));
      } catch {
        linked = false;
      }
      if (linked) {
        assert.throws(
          () => runAuditPipeline({ target: repoDir, url: distDir }),
          /Runtime --url directory contains no HTML files/,
          "R155 pipeline --url dir with only escaping symlink must reject before Playwright"
        );
      }
    }

    // R158: --scope must let compareVertices fall back to repo root DTCG tokens without pulling sibling app CSS
    {
      const r158Mono = join(scratch, "r158-monorepo");
      mkdirSync(join(r158Mono, "tokens"), { recursive: true });
      mkdirSync(join(r158Mono, "apps/web/src"), { recursive: true });
      mkdirSync(join(r158Mono, "apps/admin/src"), { recursive: true });
      writeFileSync(join(r158Mono, "package.json"), JSON.stringify({ name: "r158-mono" }));
      writeFileSync(
        join(r158Mono, "tokens/tokens.json"),
        JSON.stringify({ color: { $type: "color", bg: { $value: "#ffffff" } } })
      );
      writeFileSync(join(r158Mono, "apps/web/src/a.css"), ".a { color: var(--color-bg); }\n");
      writeFileSync(join(r158Mono, "apps/admin/src/admin.css"), ":root { --admin-only: #123456; }\n");
      const r158Figma = join(scratch, "r158-figma.json");
      writeFileSync(r158Figma, JSON.stringify({ color: { bg: { $type: "color", $value: "#ffffff" } } }));
      const pipMono = runAuditPipeline({ target: r158Mono, scope: "apps/web", figmaPath: r158Figma });
      assert.equal(pipMono.figmaDiff?.summary?.matchedCount, 1, `R158 scoped pipeline must align root DTCG tokens with figma: ${JSON.stringify(pipMono.figmaDiff)}`);
      assert.equal(pipMono.figmaDiff?.summary?.designOnlyCount, 0);
      assert.equal(pipMono.figmaDiff?.summary?.codeOnlyCount, 0, `R158 scoped pipeline must not leak sibling app CSS vars: ${JSON.stringify(pipMono.figmaDiff?.codeOnlyTokens)}`);
    }

    // R160: --scope inherits root DS/tokens in recon+scanTarget and forwards --ds-css into token scan
    {
      const r160Mono = join(scratch, "r160-scoped-ds");
      mkdirSync(join(r160Mono, "tokens"), { recursive: true });
      mkdirSync(join(r160Mono, "styles"), { recursive: true });
      mkdirSync(join(r160Mono, "apps/web/src"), { recursive: true });
      writeFileSync(
        join(r160Mono, "package.json"),
        JSON.stringify({ name: "r160-mono", dependencies: { "@mui/material": "^6.0.0" } })
      );
      writeFileSync(
        join(r160Mono, "tokens/color.tokens.json"),
        JSON.stringify({ color: { $type: "color", accent: { $value: "#1d4ed8" }, text: { $value: "#111111" }, bg: { $value: "#ffffff" } } })
      );
      writeFileSync(join(r160Mono, "styles/ds.css"), "@theme { --color-brand: #1d4ed8; }\n:root { --ds-accent: #1d4ed8; }\n.btn:focus-visible { outline: 2px solid #1d4ed8; }\n");
      writeFileSync(join(r160Mono, "apps/web/src/Card.tsx"), 'export const Card = () => <button className="outline-none bg-brand" style={{ color: "var(--ds-accent)" }}>Go</button>;\n');
      const pip160 = runAuditPipeline({ target: r160Mono, scope: "apps/web", dsCss: ["styles/ds.css"] });
      assert.equal(pip160.recon.recommendedMode, "C", `R160 scoped pipeline must inherit root Mode C: ${JSON.stringify(pip160.recon)}`);
      assert.equal(pip160.recon.designSystemPackages.includes("@mui/material"), true);
      assert.equal(pip160.tokens.filesScanned.tokenJson, 1, "R160 scoped pipeline must discover root DTCG tokens");
      assert.equal(pip160.tokens.drift.colorTokenRefs, 2, `R160 scoped pipeline must forward --ds-css into scanTarget: ${JSON.stringify(pip160.tokens.drift)}`);
    }

    // Wave 1 Integration: DESIGN.md auto-discovery, --design-md, 4-vertex figmaDiff forwarding, HTML & Floor ciGate merge
    {
      const dmPipeDir = join(scratch, "dm-pipeline");
      mkdirSync(join(dmPipeDir, "tokens"), { recursive: true });
      mkdirSync(join(dmPipeDir, "src"), { recursive: true });
      writeFileSync(join(dmPipeDir, "package.json"), JSON.stringify({ name: "dm-pipe-app" }));
      writeFileSync(
        join(dmPipeDir, "tokens/design.tokens.json"),
        JSON.stringify({
          color: {
            canvas: { $type: "color", $value: "#ffffff" },
            primary: { $type: "color", $value: "#1d4ed8" },
          },
        })
      );
      writeFileSync(join(dmPipeDir, "src/app.css"), ".btn { color: var(--color-primary); }\n");
      const dmPipeFigma = join(scratch, "dm-pipe-figma.json");
      writeFileSync(dmPipeFigma, JSON.stringify({ "color/canvas": "#ffffff", "color/primary": "#1d4ed8" }));
      writeFileSync(
        join(dmPipeDir, "DESIGN.md"),
        `---
version: "2026.12.5"
name: "Bad Spec"
colors:
  canvas: "#ffffff"
  ink: "#cbd5e1"
  primary: "#2563eb"
  on-primary: "#ffffff"
---
# Bad Spec
`
      );
      const dmHtmlOut = join(scratch, "dm-report.html");
      const dmOutDir = join(scratch, "dm-out");
      const dmSum = runAuditPipeline({
        target: dmPipeDir,
        figmaPath: dmPipeFigma,
        outDir: dmOutDir,
        htmlPath: dmHtmlOut,
      });
      assert.equal(dmSum.passed, false, "Failing DESIGN.md contrast must fail pipeline");
      assert.ok(dmSum.designMd && dmSum.designMd.contrastFailures >= 1);
      assert.ok(dmSum.ciFindings.some((f) => f.ruleId === "dsaf/design-md-contrast-fail" && f.tier === "floor"));
      assert.ok(dmSum.ciFindings.some((f) => f.ruleId === "dsaf/design-md-incomplete" && f.tier === "finish"));
      assert.ok(dmSum.ciGate.floor >= 1);
      assert.ok(dmSum.ciGate.finish >= 1);
      assert.equal(dmSum.figmaDiff?.designMdDrift?.valueMismatches?.length, 1);
      assert.match(readFileSync(dmHtmlOut, "utf8"), /DESIGN\.md/);

      // Explicit --design-md CLI forwarding and external symlink auto-ignore
      const dmExtSpec = join(scratch, "dm-external-good.md");
      writeFileSync(
        dmExtSpec,
        `---
version: "2026.12.5"
name: "Good External Spec"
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
# Good External Spec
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
      const plSelf = fileURLToPath(import.meta.url);
      const cliDmGood = spawnSync(process.execPath, [plSelf, dmPipeDir, "--design-md", dmExtSpec, "--json"], { encoding: "utf8" });
      assert.equal(cliDmGood.status, 0, `CLI --design-md pass failed: ${cliDmGood.stderr}`);
      const cliDmJson = JSON.parse(cliDmGood.stdout);
      assert.equal(cliDmJson.designMd.passed, true);
      assert.equal(cliDmJson.designMd.completenessGaps, 0);

      const cliDmMissing = spawnSync(process.execPath, [plSelf, dmPipeDir, "--design-md", join(scratch, "missing-dm.md")], { encoding: "utf8" });
      assert.equal(cliDmMissing.status, 2);

      // Wave 2 Integration: --brand, --mask, --browser, --lighthouse forwarding & validation
      const w2RtArgs = buildRuntimeArgs({
        url: "https://example.com",
        brandPath: dmExtSpec,
        mask: ".clock, [data-ts]",
        browser: "webkit",
        lighthouse: true,
      });
      const parsedW2Rt = parseRuntimeArgs(w2RtArgs);
      assert.equal(parsedW2Rt.brand, dmExtSpec);
      assert.equal(parsedW2Rt.mask, ".clock, [data-ts]");
      assert.equal(parsedW2Rt.browser, "webkit");
      assert.equal(parsedW2Rt.lighthouse, true);
      assert.throws(() => runAuditPipeline({ target: dmPipeDir, browser: "bogus" }), /Expected 'chromium', 'firefox', or 'webkit'/);
      const w6RtArgs = buildRuntimeArgs({
        url: "https://example.com",
        browser: "firefox",
        zeroJs: true,
        focusAaa: true,
        maxAccentArea: 0.08,
        annotateFailures: true,
      }, null);
      const parsedW6Rt = parseRuntimeArgs(w6RtArgs);
      assert.equal(parsedW6Rt.browser, "firefox");
      assert.equal(parsedW6Rt.zeroJs, true);
      assert.equal(parsedW6Rt.focusAaa, true);
      assert.equal(parsedW6Rt.maxAccentArea, 0.08);
      assert.equal(parsedW6Rt.annotateFailures, true);
      assert.equal(resolveAccentBudget("operate"), 0.05);
      assert.equal(resolveAccentBudget("read"), 0.08);
      assert.equal(resolveAccentBudget("persuade"), 0.12);
      assert.equal(resolveAccentBudget("experience"), 0.12);
      assert.equal(resolveAccentBudget("operate", 0.09), 0.09);
      assert.equal(parseRuntimeArgs(buildRuntimeArgs({ url: "https://example.com", surfaceMode: "operate" }, null)).maxAccentArea, 0.05);
      assert.equal(parseRuntimeArgs(buildRuntimeArgs({ url: "https://example.com", surfaceMode: "read", reflow400: true }, null)).maxAccentArea, 0.08);
      assert.throws(() => runAuditPipeline({ target: dmPipeDir, maxAccentArea: 2 }), /Invalid --max-accent-area/);
      assert.throws(() => runAuditPipeline({ target: dmPipeDir, brandPath: join(scratch, "missing-brand.md") }), /--brand/);
      const w2PersonaIds = mapFindingToPersonas(
        { ruleId: "dsaf/runtime-disabled-hover" },
        [{ id: "P02", axis: "Keyboard & Focus", name: "Keyboard User", expectations: [], failureModes: [] }]
      );
      assert.deepEqual(w2PersonaIds, ["P02"]);
      assert.deepEqual(
        mapFindingToPersonas(
          { ruleId: "dsaf/runtime-dark-light-patch" },
          [{ id: "P04", axis: "Dark Mode & Contrast", name: "Dark Theme Reviewer", expectations: [], failureModes: [] }]
        ),
        ["P04"]
      );
      assert.deepEqual(
        mapFindingToPersonas(
          { ruleId: "dsaf/runtime-diacritic-clip" },
          [{ id: "P09", axis: "Internationalization & RTL", name: "Vietnamese Diacritic Checker", expectations: [], failureModes: [] }]
        ),
        ["P09"]
      );
      assert.deepEqual(
        mapFindingToPersonas(
          { ruleId: "dsaf/craft-accent-area-budget" },
          [{ id: "P11", axis: "Visual Craft", name: "Surface & Hue Lead", expectations: [], failureModes: [] }]
        ),
        ["P11"]
      );
      assert.deepEqual(
        mapFindingToPersonas(
          { ruleId: "dsaf/runtime-table-headers" },
          [
            { id: "P01", axis: "ARIA & Screen Reader", name: "Screen Reader User", expectations: [], failureModes: [] },
            { id: "P02", axis: "Visual Craft", name: "Hue Lead", expectations: [], failureModes: [] },
          ]
        ),
        ["P01"]
      );
      assert.deepEqual(
        mapFindingToPersonas(
          { ruleId: "dsaf/a11y-label" },
          [
            { id: "P03", axis: "Form Validation & Autofill", name: "Keyboard Form User", expectations: [], failureModes: [] },
            { id: "P04", axis: "Visual Craft", name: "Hue Lead", expectations: [], failureModes: [] },
          ]
        ),
        ["P03"]
      );
      assert.deepEqual(
        mapFindingToPersonas(
          { ruleId: "dsaf/a11y-no-autofocus" },
          [{ id: "P05", axis: "Cognitive & Motor Accessibility", name: "Motor User", expectations: [], failureModes: [] }]
        ),
        ["P05"]
      );
      assert.deepEqual(
        mapFindingToPersonas(
          { ruleId: "dsaf/a11y-html-has-lang" },
          [{ id: "P06", axis: "Localization & RTL", name: "Screen Reader International User", expectations: [], failureModes: [] }]
        ),
        ["P06"]
      );
      assert.deepEqual(
        mapFindingToPersonas(
          { ruleId: "dsaf/a11y-media-has-caption" },
          [{ id: "P07", axis: "Motion & Low-Vision", name: "Caption Reader", expectations: [], failureModes: [] }]
        ),
        ["P07"]
      );
      assert.deepEqual(
        mapFindingToPersonas(
          { ruleId: "dsaf/a11y-table-headers" },
          [{ id: "P08", axis: "Dense Table Analysis", name: "Table Analyst", expectations: [], failureModes: [] }]
        ),
        ["P08"]
      );
    }

    // Wave 3 Integration: adoption census, --changed PR classifier, --finding-baseline + --scope new + --fail-on-new
    {
      const w3Pipe = join(scratch, "w3-pipe");
      mkdirSync(join(w3Pipe, ".dsaf"), { recursive: true });
      mkdirSync(join(w3Pipe, "src/components/ui"), { recursive: true });
      writeFileSync(join(w3Pipe, "package.json"), JSON.stringify({ name: "w3-app", dependencies: { react: "^19.0.0" } }));
      writeFileSync(join(w3Pipe, ".dsaf/rules.json"), JSON.stringify({ deprecatedProps: { Button: ["isPrimary"] } }));
      writeFileSync(join(w3Pipe, "src/components/ui/Button.tsx"), "export function Button(props: any) { return <button {...props} />; }\n");
      writeFileSync(
        join(w3Pipe, "src/Page.tsx"),
        [
          "import { Button } from '@/components/ui/Button';",
          "export function Page() {",
          "  return <div><Button isPrimary>Save</Button><input aria-label=\"Name\" /><select aria-label=\"Role\" /></div>;",
          "}",
        ].join("\n")
      );
      writeFileSync(join(w3Pipe, "src/app.css"), ".card { color: #ff00aa; }\n");

      const initGit = (args) =>
        spawnSync("git", ["-C", w3Pipe, "-c", "user.name=DSAF Test", "-c", "user.email=test@example.com", ...args], {
          encoding: "utf8",
        });
      assert.equal(initGit(["init"]).status, 0);
      assert.equal(initGit(["add", "."]).status, 0);
      assert.equal(initGit(["commit", "--no-gpg-sign", "-m", "init"]).status, 0);

      // Logic-only edit -> --changed HEAD classifies logic-only
      writeFileSync(join(w3Pipe, "src/math.ts"), "export const sum = (a: number, b: number) => a + b;\n");
      assert.equal(initGit(["add", "src/math.ts"]).status, 0);

      const plSelf = fileURLToPath(import.meta.url);
      const w3Summary = runAuditPipeline({ target: w3Pipe, changed: "HEAD" });
      assert.equal(w3Summary.engine_version, PIPELINE_VERSION);
      assert.ok(w3Summary.adoption && w3Summary.adoption.dsInstances === 1 && w3Summary.adoption.rawHtmlInstances === 2);
      assert.equal(w3Summary.adoption.deprecatedPropHits, 1);
      assert.ok(w3Summary.ciFindings.some((f) => f.ruleId === "dsaf/deprecated-prop-used"));
      assert.equal(w3Summary.diffClassification?.bucket, "logic-only");
      assert.equal(w3Summary.runtime, null);

      // Write baseline via audit-diff.mjs write, shift lines, verify --finding-baseline --scope new --fail-on-new passes
      const diffScript = join(SCRIPT_DIR, "audit-diff.mjs");
      const baselineFile = join(w3Pipe, ".dsaf/baseline.json");
      const writeB = spawnSync(process.execPath, [diffScript, "write", w3Pipe, "--out", baselineFile, "--json"], { encoding: "utf8" });
      assert.equal(writeB.status, 0, `baseline write failed: ${writeB.stderr}`);

      writeFileSync(join(w3Pipe, "src/app.css"), "\n\n\n.card { color: #ff00aa; }\n");
      const shiftedPass = spawnSync(
        process.execPath,
        [plSelf, w3Pipe, "--finding-baseline", baselineFile, "--scope", "new", "--fail-on-new", "--json"],
        { encoding: "utf8" }
      );
      assert.equal(shiftedPass.status, 0, `Shifted baseline should pass: ${shiftedPass.stderr}`);
      const shiftedJson = JSON.parse(shiftedPass.stdout);
      assert.equal(shiftedJson.passed, true);
      assert.equal(shiftedJson.findingBaselineDiff?.newCount, 0);
      assert.equal(shiftedJson.ciFindings.length, 0, "--scope new must suppress baselined findings");

      // D5 / C6: a stale dsaf-ignore fails only under --fail-on-unused-ignores; a warm --cache-dir run prints the same JSON.
      const staleDir = mkdtempSync(join(tmpdir(), "dsaf-stale-ignore-"));
      try {
        writeFileSync(join(staleDir, "a.css"), "/* dsaf-ignore dsaf/no-transition-all -- legacy widget kept until the redesign lands */\n.a { color: red; }\n");
        const runCli = (...extra) => spawnSync(process.execPath, [plSelf, staleDir, "--json", ...extra], { encoding: "utf8", env: { ...process.env, SOURCE_DATE_EPOCH: "1781481600" } });
        assert.equal(runCli().status, 0, "a stale dsaf-ignore alone must not fail the gate");
        assert.equal(runCli("--fail-on-unused-ignores").status, 1, "--fail-on-unused-ignores must exit 1 on a stale dsaf-ignore");
        assert.equal(runAuditPipeline({ target: staleDir, failOnUnusedIgnores: true }).passed, false, "API: failOnUnusedIgnores alone must fail on a stale dsaf-ignore");
        const cacheDir = mkdtempSync(join(tmpdir(), "dsaf-pipe-cache-"));
        const cold = runCli("--cache-dir", cacheDir);
        assert.equal(runCli("--cache-dir", cacheDir).stdout, cold.stdout, "warm --cache-dir run must print identical JSON");
        assert.equal(cold.stdout, runCli().stdout, "--cache-dir must not change the output");
        rmSync(cacheDir, { recursive: true, force: true });
        // A7: token findings take the column of the hook finding they shadow (two colours on one line stay distinct).
        writeFileSync(join(staleDir, "two.css"), ".a{color:#f00; background:#0f0}\n");
        const twoCols = JSON.parse(runCli("--profile", "strict").stdout).ciFindings.filter((x) => x.file === "two.css" && x.ruleId === "dsaf/hardcoded-color").map((x) => x.column);
        assert.deepEqual(twoCols, [10, 27], "hardcoded-color findings on one line must carry distinct columns");
        // C1: a file nested past the scanner limit is one failed file (exit 3), not an aborted run (exit 2).
        writeFileSync(join(staleDir, "deep.tsx"), "export const X = () => (" + "<a b={".repeat(300) + "1" + "}/>".repeat(300) + ");\n");
        const deepRun = runCli();
        assert.equal(deepRun.status, 3, "a too-deeply-nested file must end the run incomplete, not abort it");
        assert.deepEqual(JSON.parse(deepRun.stdout).files.failed, [{ path: "deep.tsx", reason: "too-deeply-nested (> 256 levels)" }]);
      } finally {
        rmSync(staleDir, { recursive: true, force: true });
      }

      // Introduce a genuinely new finding + resolve deprecated prop -> fails --fail-on-new (exit 1) and reports resolvedBaselineEntries
      writeFileSync(
        join(w3Pipe, "src/Page.tsx"),
        [
          "import { Button } from '@/components/ui/Button';",
          "export function Page() {",
          "  return <div><Button>Save</Button><input aria-label=\"Name\" /><select aria-label=\"Role\" /></div>;",
          "}",
        ].join("\n")
      );
      writeFileSync(join(w3Pipe, "src/app.css"), "\n\n\n.card { color: #ff00aa; }\n.pad { margin: 13px; }\n");
      const w3HtmlOut = join(scratch, "w3-report.html");
      const failNewCli = spawnSync(
        process.execPath,
        [plSelf, w3Pipe, "--finding-baseline", baselineFile, "--scope", "new", "--fail-on-new", "--changed", "HEAD", "--html", w3HtmlOut, "--json"],
        { encoding: "utf8" }
      );
      assert.equal(failNewCli.status, 1, "--fail-on-new must exit 1 on new finding");
      const failNewJson = JSON.parse(failNewCli.stdout);
      assert.equal(failNewJson.passed, false);
      assert.equal(failNewJson.findingBaselineDiff?.newCount, 1);
      assert.equal(failNewJson.findingBaselineDiff?.resolvedCount, 1);
      const driftSummaries = failNewJson.ciFindings.filter((f) => f.ruleId === "dsaf/new-drift-finding");
      assert.equal(driftSummaries.length, 1, "one dsaf/new-drift-finding summary per run");
      assert.equal(driftSummaries[0].tier, "reflex");
      assert.match(driftSummaries[0].message, /^1 new Floor\/Reflex finding\(s\) not in the finding baseline: dsaf\//);
      assert.equal(failNewJson.ciFindings.length, 2, "the new finding plus its summary");
      assert.equal(failNewJson.findingBaselineDiff?.resolvedBaselineEntries[0].ruleId, "dsaf/deprecated-prop-used");
      assert.equal(failNewJson.diffClassification?.bucket, "appearance-only");
      const w3HtmlText = readFileSync(w3HtmlOut, "utf8");
      assert.match(w3HtmlText, /DS Component Adoption/);
      assert.match(w3HtmlText, /Visual-Impact PR Diff/);
      assert.match(w3HtmlText, /Finding Baseline Diff/);

      // --scope new without --finding-baseline must exit 2
      assert.equal(
        spawnSync(process.execPath, [plSelf, w3Pipe, "--scope", "new"], { encoding: "utf8" }).status,
        2
      );

      // D6 baseline v2 (benchmark R-05): 13 mutations against one baseline, real engine findings, expected new-count each.
      {
        const blRoot = join(scratch, "d6-bl");
        const blProj = join(blRoot, "proj");
        const cssOne = ".card { transition: all 0.3s ease; }\n";
        mkdirSync(join(blProj, "src"), { recursive: true });
        writeFileSync(join(blProj, "package.json"), JSON.stringify({ name: "d6-bl", dependencies: { react: "^19.0.0" } }));
        writeFileSync(
          join(blProj, "src/App.tsx"),
          'import React from "react";\nexport function App() {\n  return (\n    <main>\n      <h1>Title</h1>\n      <button type="button"></button>\n      <img src="/a.png" />\n      <div style={{ color: "#123456" }}>text</div>\n    </main>\n  );\n}\n'
        );
        writeFileSync(join(blProj, "src/Card.tsx"), 'export const Card = ({ children }: { children: React.ReactNode }) => (\n  <div className="card" onClick={() => {}}>{children}</div>\n);\n');
        writeFileSync(
          join(blProj, "src/styles.css"),
          `:root { --fg: #111111; --bg: #ffffff; --space-2: 8px; }\nbody { color: var(--fg); background: var(--bg); margin: 0; }\n${cssOne}.badge { color: #ff00aa; }\n.x { color: red !important; }\n`
        );
        const blBase = join(blRoot, "base.json");
        const blDoc = writeFindingBaseline(runAuditPipeline({ target: blProj }), blBase, { repoRoot: blProj });
        assert.equal(blDoc.schema, "dsaf-finding-baseline/2");
        assert.ok(blDoc.entries.length >= 7, `D6 fixture must yield >= 7 findings, got ${blDoc.entries.length}`);
        assert.ok(blDoc.summary.floor >= 3, "D6 fixture must contain Floor findings");
        assert.ok(!readFileSync(blBase, "utf8").includes(scratch), "D6: baseline file must not contain absolute paths");
        assert.deepEqual(Object.keys(blDoc.entries[0]), ["ruleId", "tier", "file", "snippetHash", "occurrence"]);

        const blRun = (name, mutate) => {
          const dir = join(blRoot, `m-${name}`);
          cpSync(blProj, dir, { recursive: true });
          const ed = (f, fn) => writeFileSync(join(dir, f), fn(readFileSync(join(dir, f), "utf8")));
          mutate(dir, ed);
          const res = runAuditPipeline({ target: dir, findingBaselinePath: blBase, scopeNew: true, failOnNew: true });
          return { ...res.findingBaselineDiff, ciGate: res.ciGate, summaryPassed: res.passed, markdown: renderAuditMarkdown(res) };
        };
        const mustReplace = (s, from, to) => {
          assert.ok(s.includes(from), `D6 fixture drift: ${from}`);
          return s.replace(from, to);
        };
        const blCases = [
          ["unchanged", 0, () => {}],
          ["line-shift-blank-top", 0, (d, ed) => ["src/App.tsx", "src/Card.tsx", "src/styles.css"].forEach((f) => ed(f, (s) => "\n\n\n" + s))],
          ["reformat-css-whitespace", 0, (d, ed) => ed("src/styles.css", (s) => mustReplace(mustReplace(s, "transition: all 0.3s ease;", "transition:all   0.3s   ease ;"), "color: #ff00aa;", "color:#ff00aa;"))],
          ["reformat-css-multiline", 0, (d, ed) => ed("src/styles.css", (s) => mustReplace(s, cssOne, ".card {\n  transition:\n    all\n    0.3s\n    ease;\n}\n"))],
          ["reformat-css-value-equiv", 0, (d, ed) => ed("src/styles.css", (s) => mustReplace(mustReplace(s, "0.3s ease", ".3s ease"), "#ff00aa", "#FF00AA"))],
          ["reformat-tsx-prettier", 0, (d, ed) => ed("src/App.tsx", (s) => mustReplace(s, '<div style={{ color: "#123456" }}>text</div>', "<div\n        style={{\n          color: '#123456',\n        }}\n      >\n        text\n      </div>"))],
          ["rename-file", 0, (d) => { mkdirSync(join(d, "src/components")); renameSync(join(d, "src/Card.tsx"), join(d, "src/components/Card.tsx")); }],
          ["rename-dir", 0, (d) => renameSync(join(d, "src"), join(d, "app"))],
          ["duplicate-same-file", 2, (d, ed) => ed("src/styles.css", (s) => s + ".card2 { transition: all 0.3s ease; }\n.badge2 { color: #ff00aa; }\n")],
          ["duplicate-button", 2, (d, ed) => ed("src/App.tsx", (s) => mustReplace(s, "<h1>Title</h1>", '<h1>Title</h1>\n      <button type="button"></button>\n      <img src="/b.png" />'))],
          ["new-different", 1, (d, ed) => ed("src/styles.css", (s) => s + ".new { color: #00ff00; }\n")],
          ["fix-one", 0, (d, ed) => ed("src/styles.css", (s) => mustReplace(s, cssOne, ""))],
          ["move-violation-other-file", 0, (d, ed) => { ed("src/styles.css", (s) => mustReplace(s, cssOne, "")); writeFileSync(join(d, "src/other.css"), cssOne); }],
        ];
        const blOut = {};
        for (const [name, expectNew, mutate] of blCases) {
          const r = (blOut[name] = blRun(name, mutate));
          assert.equal(r.newCount, expectNew, `D6 ${name}: expected ${expectNew} new, got ${r.newCount} (${JSON.stringify(r.newFindings.map((f) => `${f.file}:${f.line} ${f.ruleId}`))})`);
          assert.equal(r.passed, expectNew === 0, `D6 ${name}: --fail-on-new gate`);
          assert.equal(r.summaryPassed, expectNew === 0, `D6 ${name}: summary.passed must follow --fail-on-new`);
          assert.equal(r.baselinedCount + r.newCount, r.totalCurrent);
        }
        assert.equal(blOut["rename-file"].movedCount, 1);
        assert.equal(blOut["rename-file"].movedFindings[0].to, "src/components/Card.tsx");
        assert.equal(blOut["rename-dir"].movedCount, blDoc.entries.length, "D6: directory rename moves every entry, none new");
        assert.equal(blOut["rename-dir"].resolvedCount, 0);
        assert.equal(blOut["move-violation-other-file"].movedCount, 1);
        assert.equal(blOut["fix-one"].resolvedCount, 1);
        assert.equal(blOut["unchanged"].movedCount, 0);
        // Gate visibility: --scope-new zeroes ciGate.floor, but the baselined Floor debt stays on the gate + in the report.
        assert.equal(blOut["unchanged"].ciGate.floor, 0);
        assert.equal(blOut["unchanged"].ciGate.baselined.floor, blDoc.summary.floor, "D6: baselined Floor count must be visible in ciGate");
        assert.equal(blOut["unchanged"].ciGate.baselined.total, blDoc.entries.length);
        assert.match(blOut["unchanged"].markdown, new RegExp(`Baselined=${blDoc.entries.length} \\(Floor=${blDoc.summary.floor} `));
        // Portability: the same baseline works for a checkout under a different absolute path, and exits 1 via CLI on a new defect.
        const blElsewhere = join(scratch, "d6-elsewhere/deep/checkout");
        mkdirSync(dirname(blElsewhere), { recursive: true });
        cpSync(blProj, blElsewhere, { recursive: true });
        const blPort = runAuditPipeline({ target: blElsewhere, findingBaselinePath: blBase, scopeNew: true, failOnNew: true });
        assert.equal(blPort.findingBaselineDiff.newCount, 0, "D6: baseline must be portable across absolute paths");
        assert.equal(blPort.findingBaselineDiff.movedCount, 0);
        assert.equal(
          spawnSync(process.execPath, [plSelf, join(blRoot, "m-new-different"), "--finding-baseline", blBase, "--scope-new", "--fail-on-new", "--json"], { encoding: "utf8" }).status,
          1,
          "D6: a genuinely new defect must exit 1 under --fail-on-new"
        );

        // A5 --fail-on is the one gate rule; A5 JSON error envelope; A6 byte-identical JSON from any working directory.
        const gateDir = join(blRoot, "m-new-different");
        const gateRun = (extra, cwd) =>
          spawnSync(process.execPath, [plSelf, gateDir, "--json", ...extra], { encoding: "utf8", cwd, env: { ...process.env, SOURCE_DATE_EPOCH: "1700000000" } });
        const gateNone = gateRun(["--fail-on", "none"], scratch);
        assert.equal(gateNone.status, 0, `--fail-on none must not exit 1 on findings: ${gateNone.stderr}`);
        const gateJson = JSON.parse(gateNone.stdout);
        assert.equal(gateJson.ciVerdict.failOn, "none");
        assert.ok(gateJson.ciGate.floor + gateJson.ciGate.reflex + gateJson.ciGate.finish > 0, "fixture must carry findings");
        assert.equal(isAbsolute(gateJson.target), false, "A6: JSON target must not be absolute");
        assert.equal(isAbsolute(gateJson.tokens.target), false);
        assert.equal(gateRun([], scratch).status, gateJson.ciGate.floor > 0 ? 1 : 0, "default gate is --fail-on floor");
        assert.equal(gateRun(["--fail-on", "finish"], scratch).status, 1, "--fail-on finish blocks on any active finding");
        assert.equal(gateRun(["--fail-on", "none"], blRoot).stdout, gateNone.stdout, "A6: same bytes from another working directory");
        const gateErr = gateRun(["--fail-on", "all"], scratch);
        assert.equal(gateErr.status, 2);
        assert.deepEqual(JSON.parse(gateErr.stdout).error.exitCode, 2, "A5: --json errors are a dsaf-error/1 envelope on stdout");
        assert.equal(JSON.parse(gateErr.stdout).schema, "dsaf-error/1");
        assert.match(gateErr.stderr, /Invalid --fail-on/);
        // hook check: with --fail-on the gate sees every tier and --tier only filters the listing.
        const hookSelf = join(dirname(plSelf), "dsaf-hook.mjs");
        const hookRun = (extra) => spawnSync(process.execPath, [hookSelf, "check", gateDir, "--json", ...extra], { encoding: "utf8", cwd: scratch });
        const hookReflex = hookRun(["--fail-on", "reflex"]);
        const hookJson = JSON.parse(hookReflex.stdout);
        assert.equal(hookJson.tier, "all");
        assert.equal(hookReflex.status, hookJson.counts.floor + hookJson.counts.reflex > 0 ? 1 : 0);
        const hookListed = hookRun(["--tier", "reflex", "--fail-on", "floor"]);
        assert.equal(hookListed.status, hookJson.counts.floor > 0 ? 1 : 0, "--tier must not hide Floor findings from the --fail-on gate");
        assert.ok(JSON.parse(hookListed.stdout).findings.every((f) => f.tier === "reflex"));
        assert.equal(hookRun(["--tier", "all", "--fail-on", "none"]).status, 0);
      }

      // Wave 4: --format dense lossless compression check
      const denseCli = spawnSync(process.execPath, [plSelf, w3Pipe, "--changed", "HEAD", "--format", "dense"], { encoding: "utf8" });
      assert.equal(denseCli.status, 0, `--format dense failed (status=${denseCli.status}): ${denseCli.stderr}`);
      const jsonCli = spawnSync(process.execPath, [plSelf, w3Pipe, "--changed", "HEAD", "--json"], { encoding: "utf8" });
      assert.equal(jsonCli.status, 0);
      assert.ok(
        denseCli.stdout.length <= jsonCli.stdout.length * 0.5,
        `audit-pipeline --format dense (${denseCli.stdout.length}B) must cut pretty JSON (${jsonCli.stdout.length}B) >= 50%`
      );
      assert.match(denseCli.stdout, /dsaf\/hardcoded-color/);
      assert.match(denseCli.stdout, /src\/app\.css:\d+/);
      assert.match(denseCli.stdout, /floor=0\|reflex=/);

      // Wave 5: CI Honesty Verdict fail-closed on protected branch when check soft-skipped
      const honestSoft = runAuditPipeline({
        target: w3Pipe,
        skippedChecks: [{ check: "runtime", reason: "playwright missing in CI container" }],
        isProtectedBranch: false,
      });
      assert.equal(honestSoft.ciVerdict.status, "soft_skip");
      assert.equal(honestSoft.passed, true);
      const honestFail = runAuditPipeline({
        target: w3Pipe,
        skippedChecks: [{ check: "runtime", reason: "playwright missing in CI container" }],
        failOnSoftSkip: true,
      });
      assert.equal(honestFail.ciVerdict.status, "hard_fail");
      assert.equal(honestFail.ciVerdict.softSkipOnProtected, true);
      assert.equal(honestFail.passed, false);

      // R3.2 Cache Isolation: successive in-process runAuditPipeline calls must observe disk mutations (no stale readText cache)
      const cacheTestDir = join(scratch, "r32-cache-isolation");
      mkdirSync(join(cacheTestDir, "src"), { recursive: true });
      writeFileSync(join(cacheTestDir, "package.json"), JSON.stringify({ name: "cache-test", dependencies: { react: "^19.0.0" } }));
      writeFileSync(join(cacheTestDir, "src/card.css"), ".card { color: #ff00aa; }\n");
      const firstPass = runAuditPipeline({ target: cacheTestDir });
      assert.equal(firstPass.ciGate.floor, 0);
      assert.equal(firstPass.passed, true);
      writeFileSync(join(cacheTestDir, "src/card.css"), ".card:focus { outline: none; }\n");
      const secondPass = runAuditPipeline({ target: cacheTestDir });
      assert.equal(secondPass.ciGate.floor >= 1, true);
      assert.equal(secondPass.passed, false);

      // Round 5: --allow-soft-skip --fail-on-soft-skip with missing Playwright runs static checks and exits 1 (hard_fail)
      const softSkipRes = spawnSync(
        process.execPath,
        [plSelf, w3Pipe, "--url", "https://example.com", "--allow-soft-skip", "--fail-on-soft-skip", "--json"],
        { encoding: "utf8", env: { ...process.env, NODE_PATH: "", DSAF_NO_TARGET_PEERS: "1", DSAF_PROFILE: "wcag22-aa" } }
      );
      if (/Playwright not found|Executable doesn't exist|browserType\.launch/i.test(softSkipRes.stderr || "") || softSkipRes.status === 1) {
        assert.equal(softSkipRes.status, 1, `--allow-soft-skip --fail-on-soft-skip must exit 1: ${softSkipRes.stderr}`);
        const softJson = JSON.parse(softSkipRes.stdout);
        assert.equal(softJson.ciVerdict?.status, "hard_fail");
        assert.equal(softJson.ciVerdict?.softSkipOnProtected, true);
      }
    }

    {
      // C3: --findings-ndjson carries every finding; the JSON summary is capped only above --max-findings-in-summary.
      const c3Dir = join(scratch, "c3-stream");
      mkdirSync(join(c3Dir, "src"), { recursive: true });
      writeFileSync(join(c3Dir, "package.json"), JSON.stringify({ name: "c3-stream" }));
      writeFileSync(join(c3Dir, "src/a.css"), ".a:focus { outline: none; }\n.b:focus { outline: none; }\n.c:focus { outline: none; }\n");
      const c3Out = join(scratch, "c3-out");
      const c3Nd = join(scratch, "c3-findings.ndjson");
      const c3 = runAuditPipeline({ target: c3Dir, profile: "strict", outDir: c3Out, findingsNdjsonPath: c3Nd, maxFindingsInSummary: 2 });
      assert.ok(c3.ciFindings.length >= 3, "C3 fixture needs at least 3 findings");
      const c3Lines = readFileSync(c3Nd, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l));
      assert.deepEqual(c3Lines, JSON.parse(JSON.stringify(c3.ciFindings)), "C3: NDJSON must hold every finding in summary order");
      const c3Disk = JSON.parse(readFileSync(join(c3Out, "audit-summary.json"), "utf8"));
      assert.equal(c3Disk.ciFindings.length, 2);
      assert.deepEqual(c3Disk.truncated, { total: c3.ciFindings.length, included: 2 });
      assert.deepEqual(c3Disk.ciGate, JSON.parse(JSON.stringify(c3.ciGate)), "C3: counts stay complete when the list is capped");
      assert.equal(capSummaryFindings(c3), c3, "C3: at or below the cap the summary object is untouched (byte-identical output)");
      assert.equal(capSummaryFindings(c3, 0), c3, "C3: 0 disables the cap");
      const c3Long = capSummaryFindings({ ...c3, adoption: { components: [{ name: "Button", files: ["a", "b", "c"] }], n: 1 } }, 2);
      assert.deepEqual(c3Long.adoption, { components: [{ name: "Button", files: ["a", "b"] }], n: 1 }, "C3: long lists under adoption/tokens are capped too");
      assert.deepEqual(c3Long.truncated.lists, { "adoption.components[0].files": { total: 3, included: 2 } });
      // C5: --jobs runs the per-file hook phase in workers while the whole-repo phases run here; same findings.
      writeFileSync(join(c3Dir, "src/b.tsx"), 'export const B = () => <img src="x.png" className="p-[13px]" />;\n');
      const c5Seq = runAuditPipeline({ target: c3Dir, profile: "strict" });
      const c5Par = runAuditPipeline({ target: c3Dir, profile: "strict", jobs: 3 });
      assert.ok(c5Seq.ciFindings.length > c3.ciFindings.length);
      assert.deepEqual(c5Par.ciFindings, c5Seq.ciFindings, "C5: check --jobs 3 must equal the sequential run finding for finding");
      assert.deepEqual(c5Par.files, c5Seq.files);
      assert.deepEqual({ ...c5Par.tokens, generated: null }, { ...c5Seq.tokens, generated: null }, "C5: token scan in workers equals the sequential scan");
      assert.deepEqual(c5Par.adoption, c5Seq.adoption, "C5: the adoption scan run during the workers' wait equals the sequential one");
      const c3Self = fileURLToPath(import.meta.url);
      const c3Cli = spawnSync(process.execPath, [c3Self, c3Dir, "--json", "--profile", "strict", "--max-findings-in-summary", "1"], { encoding: "utf8" });
      assert.deepEqual(JSON.parse(c3Cli.stdout).truncated, { total: c5Seq.ciFindings.length, included: 1 });
      assert.equal(spawnSync(process.execPath, [c3Self, c3Dir, "--max-findings-in-summary", "x"], { encoding: "utf8" }).status, 2);
    }

    {
      const r1EdgeDir = join(scratch, "r1-edge-app");
      mkdirSync(join(r1EdgeDir, "src/locked"), { recursive: true });
      writeFileSync(join(r1EdgeDir, "src/locked/app.css"), ".a:focus-visible { outline: 2px solid var(--accent); }\n");
      const prevCwd = process.cwd();
      process.chdir(r1EdgeDir);
      try {
        assert.equal(runAuditPipeline(null).schema, "dsaf-audit/1");
      } finally {
        process.chdir(prevCwd);
      }
      assert.throws(() => runAuditPipeline({ target: r1EdgeDir, url: "http://[bad", routes: "/a" }), /Invalid runtime --url/);
      const mdInj = renderAuditMarkdown({
        schema: "dsaf-audit/1",
        engine_version: PIPELINE_VERSION,
        target: r1EdgeDir,
        passed: true,
        profile: "wcag22-aa",
        recon: { recommendedMode: "P", surfaceMode: "operate", estimatedMaturity: "low", t2MockRequired: false },
        tokens: { filesScanned: { uiAndStyle: 0, tokenJson: 0 }, dtcgTokenCount: 0, drift: { demoFilesSkipped: [], serverImageFiles: [], tailwind: {} } },
        ciGate: { floor: 0, reflex: 0, finish: 0, waived: 0, unusedIgnores: 0 },
        personas: { count: 1, source: "built-in", items: [{ id: "P1", name: "@alice <script>[x]`y`", axis: "@team <b>axis</b>", impactedCount: 0, findingRules: [] }] },
        findingBaselineDiff: { newCount: 0, baselinedCount: 0, resolvedCount: 0, scopeNew: false, notice: "warn <tag>\nnext" },
        ciFindings: [],
      });
      assert.match(mdInj, /&#64;alice &lt;script&gt;&#91;x&#93;&#96;y&#96;/);
      assert.match(mdInj, /&#64;team &lt;b&gt;axis&lt;\/b&gt;/);
      assert.doesNotMatch(mdInj, /\nnext/);

      assert.equal(spawnSync(process.execPath, [fileURLToPath(import.meta.url), r1EdgeDir, "--config", "   "], { encoding: "utf8" }).status, 2);
      assert.equal(spawnSync(process.execPath, [fileURLToPath(import.meta.url), r1EdgeDir, "--cache-dir", ""], { encoding: "utf8" }).status, 2);
      // R8-ENG-M1: scoped adoption waivedFindings must remap through mapAdoptionFile before isCfgIgnoredRelTarget
      {
        const r8ScopeRepo = join(scratch, "r8-eng-m1-scope");
        mkdirSync(join(r8ScopeRepo, "packages/web/src/ignored"), { recursive: true });
        writeFileSync(join(r8ScopeRepo, "package.json"), JSON.stringify({ name: "r8-monorepo", private: true }));
        writeFileSync(join(r8ScopeRepo, "packages/web/package.json"), JSON.stringify({ name: "@ds/web", dependencies: { react: "^19.0.0", "@acme/ui": "^1.0.0" } }));
        writeFileSync(join(r8ScopeRepo, "packages/web/src/Card.tsx"), 'export function Card({ foo }) { return <div />; }\n');
        writeFileSync(
          join(r8ScopeRepo, "packages/web/src/ignored/Legacy.tsx"),
          [
            'import { Button } from "@acme/ui";',
            "export function Legacy() {",
            "  return (",
            "    <>",
            "      {/* dsaf-ignore dsaf/deprecated-prop-used -- legacy wrapper pending migration */}",
            '      <Button oldProp="1">Go</Button>',
            "    </>",
            "  );",
            "}",
          ].join("\n") + "\n"
        );
        mkdirSync(join(r8ScopeRepo, ".dsaf"), { recursive: true });
        writeFileSync(
          join(r8ScopeRepo, ".dsaf/rules.json"),
          JSON.stringify({ deprecatedProps: { Button: ["oldProp"] } })
        );
        const r8ScopeNoIgn = runAuditPipeline({ target: r8ScopeRepo, scope: "packages/web" });
        assert.ok(r8ScopeNoIgn.ciGate.waived >= 1, "R8-ENG-M1 setup: scoped adoption waiver must register when not ignored");
        writeFileSync(
          join(r8ScopeRepo, "dsaf.config.json"),
          JSON.stringify({ ignores: ["packages/web/src/ignored/**"] })
        );
        const r8ScopeSum = runAuditPipeline({ target: r8ScopeRepo, scope: "packages/web", config: loadConfig(r8ScopeRepo) });
        assert.equal(r8ScopeSum.ciGate.waived, 0, "R8-ENG-M1: waived adoption finding under config-ignored subdir in --scope must not be counted in ciGate.waived");

        // R9-ENG-M1, R9-ENG-M2, R9-ENG-M7: scoped Mode S + scoped manifest + maxFileSize + ..bad filename in audit-pipeline
        const r9PipeRepo = join(scratch, "r9-pipe-scope");
        mkdirSync(join(r9PipeRepo, "components"), { recursive: true });
        mkdirSync(join(r9PipeRepo, "packages/ds/src"), { recursive: true });
        mkdirSync(join(r9PipeRepo, "packages/ds/components"), { recursive: true });
        writeFileSync(join(r9PipeRepo, "_ds_manifest.json"), JSON.stringify({ components: [] }));
        writeFileSync(join(r9PipeRepo, "components/Outside.tsx"), "export function Outside() { return <button />; }\n");
        writeFileSync(join(r9PipeRepo, "packages/ds/registry.json"), JSON.stringify({ items: [] }));
        writeFileSync(join(r9PipeRepo, "packages/ds/_ds_manifest.json"), JSON.stringify({ components: [] }));
        writeFileSync(join(r9PipeRepo, "packages/ds/components/Inside.tsx"), "export function Inside() { return <button />; }\n");
        writeFileSync(join(r9PipeRepo, "packages/ds/src/..bad.css"), ".x { color: #123456; }\n");
        const r9PipeScoped = runAuditPipeline({ target: r9PipeRepo, scope: "packages/ds", mode: "S" });
        const pipeFiles = new Set((r9PipeScoped.ciFindings || []).map((f) => f.file));
        assert.ok(pipeFiles.has("packages/ds/registry.json"), "scoped registry.json finding must resolve to packages/ds/registry.json");
        assert.ok(pipeFiles.has("packages/ds/components/Inside.tsx"), "scoped manifest coverage must include Inside.tsx");
        assert.ok(!pipeFiles.has("components/Outside.tsx"), "unscoped root manifest gap must not leak into --scope");
        assert.ok(pipeFiles.has("packages/ds/src/..bad.css"), "..bad.css inside target must not be dropped as traversal");
        const r9PipeSmall = runAuditPipeline({
          target: r9PipeRepo,
          scope: "packages/ds",
          config: { ignores: ["ignored/**"], maxFileSize: 8 },
        });
        assert.ok(
          !r9PipeSmall.ciFindings.some((f) => f.file === "packages/ds/src/..bad.css"),
          "maxFileSize must be forwarded to scanTarget/scanAdoption"
        );

        // R10-ENG-H4/M6 & R10-DOC-M5: --scope excludes root locales/ & never double-prefixes; --max-file-size CLI; Markdown topologyLabel dedup
        const r10PipeRoot = join(scratch, "r10-pipe-scope");
        mkdirSync(join(r10PipeRoot, "locales"), { recursive: true });
        mkdirSync(join(r10PipeRoot, "packages/web/locales"), { recursive: true });
        mkdirSync(join(r10PipeRoot, "packages/web/src"), { recursive: true });
        writeFileSync(join(r10PipeRoot, "package.json"), JSON.stringify({ name: "root-app", workspaces: ["packages/*"] }));
        writeFileSync(join(r10PipeRoot, "locales/en.json"), JSON.stringify({ rootOnlyKey: "Root" }));
        writeFileSync(join(r10PipeRoot, "locales/es.json"), JSON.stringify({}));
        writeFileSync(join(r10PipeRoot, "packages/web/package.json"), JSON.stringify({ name: "web-app", exports: "./src/index.ts", dependencies: { "@acme/ds": "1.0.0" } }));
        writeFileSync(join(r10PipeRoot, "packages/web/locales/en.json"), JSON.stringify({ ok: "Ok" }));
        writeFileSync(join(r10PipeRoot, "packages/web/locales/fr.json"), JSON.stringify({ ok: "Oui" }));
        writeFileSync(join(r10PipeRoot, "packages/web/src/App.tsx"), "export const App = () => <div>Hi</div>;\n");
        const scopedPipeRes = runAuditPipeline({ target: r10PipeRoot, scope: "packages/web" });
        assert.ok(!scopedPipeRes.ciFindings.some((f) => String(f.file).includes("locales")), `R10-ENG-H4: --scope must not pull root locales or fabricate packages/web/locales: ${JSON.stringify(scopedPipeRes.ciFindings)}`);

        const cliMaxSzRes = spawnSync(process.execPath, [fileURLToPath(import.meta.url), r9PipeRepo, "--max-file-size", "8", "--json"], { encoding: "utf8" });
        assert.equal(cliMaxSzRes.status, 0, `R10-ENG-M6: --max-file-size CLI flag failed: ${cliMaxSzRes.stderr}`);
        assert.ok(!JSON.parse(cliMaxSzRes.stdout).ciFindings.some((f) => f.file === "packages/ds/src/..bad.css"), "R10-ENG-M6: --max-file-size CLI flag must skip oversized file");

        const dedupMd = renderAuditMarkdown({
          ...scopedPipeRes,
          recon: { ...scopedPipeRes.recon, recommendedMode: "C", topologyLabel: "Mode C — Product-on-DS Conformance & Drift" },
        });
        assert.ok(!dedupMd.includes("`Mode C` (Mode C — "), `R10-DOC-M5: Markdown must strip redundant 'Mode C — ' prefix: ${dedupMd}`);

        // R11-ENG-H1/M3 & R11-DOC-M3: --junit flag consumption check + scoped package config/waivers + explicit --config lock
        const badJunitCli = spawnSync(process.execPath, [fileURLToPath(import.meta.url), r10PipeRoot, "--junit", "--sarif", join(r10PipeRoot, "x.sarif")], { encoding: "utf8" });
        assert.equal(badJunitCli.status, 2, "R11-DOC-M3: --junit --sarif must fail fast on flag-like output path");
        writeFileSync(join(r10PipeRoot, "packages/web/dsaf.config.json"), JSON.stringify({ profile: "strict", locked: ["profile"] }));
        writeFileSync(join(r10PipeRoot, "lax.json"), JSON.stringify({ profile: "wcag22-aa" }));
        const scopedLockCli = spawnSync(process.execPath, [fileURLToPath(import.meta.url), r10PipeRoot, "--scope", "packages/web", "--config", join(r10PipeRoot, "lax.json"), "--json"], { encoding: "utf8" });
        assert.equal(scopedLockCli.status, 2, "R11-ENG-H1/M3: audit --scope must enforce packages/web locked config against explicit --config");

        // R12-ENG-H1/M5/M6: scoped waiver SARIF/annotation path, NEW case-insensitivity, failOnUnanalysed lock
        mkdirSync(join(r10PipeRoot, "packages/web/.dsaf"), { recursive: true });
        writeFileSync(join(r10PipeRoot, "packages/web/src/bad.css"), ".bad { transition: all 0.2s; }\n");
        writeFileSync(
          join(r10PipeRoot, "packages/web/dsaf.config.json"),
          JSON.stringify({ profile: "strict", failOnUnanalysed: false, locked: ["profile", "failOnUnanalysed"], rules: { "dsaf/no-transition-all": "error" } })
        );
        writeFileSync(
          join(r10PipeRoot, "packages/web/.dsaf/waivers.json"),
          JSON.stringify({ waivers: [{ rule: "dsaf/no-transition-all", files: ["src/**"], owner: "web-team", reason: "Rejected floor waiver inside scoped package" }] })
        );
        const scopedWaiverSarif = spawnSync(process.execPath, [fileURLToPath(import.meta.url), r10PipeRoot, "--scope", "packages/web", "--format", "sarif"], { encoding: "utf8" });
        const scopedWaiverJson = JSON.parse(scopedWaiverSarif.stdout);
        assert.ok(
          scopedWaiverJson.runs[0].results.some((r) => r.ruleId === "dsaf/floor-waiver-rejected" && r.locations?.[0]?.physicalLocation?.artifactLocation?.uri === "packages/web/.dsaf/waivers.json"),
          "R12-ENG-H1: --scope SARIF must emit scoped package .dsaf/waivers.json path"
        );
        const fbNewCase = join(r10PipeRoot, "fb-new.json");
        writeFileSync(fbNewCase, JSON.stringify({ schema: "dsaf-finding-baseline/2", entries: [] }));
        const newCaseCli = spawnSync(process.execPath, [fileURLToPath(import.meta.url), r10PipeRoot, "--scope", "NEW", "--finding-baseline", fbNewCase, "--json"], { encoding: "utf8" });
        assert.notEqual(newCaseCli.status, 2, `R12-ENG-M6: --scope NEW must be handled case-insensitively: ${newCaseCli.stderr}`);
        const failUnanalysedLockCli = spawnSync(process.execPath, [fileURLToPath(import.meta.url), r10PipeRoot, "--scope", "packages/web", "--fail-on-unanalysed", "--json"], { encoding: "utf8" });
        assert.equal(failUnanalysedLockCli.status, 2, "R12-ENG-M5: --fail-on-unanalysed must respect locked failOnUnanalysed: false");

        // R14-SEC-M3: regular DESIGN.md under symlinked repo directory must be rejected
        const r14OutDmDir = join(scratch, "r14-pipe-out-dm");
        mkdirSync(r14OutDmDir, { recursive: true });
        writeFileSync(join(r14OutDmDir, "DESIGN.md"), "---\ncolors:\n  bg: \"#f8fafc\"\n  ink: \"#0f172a\"\n---\n# Escaped\n");
        const r14SymDmDir = join(r10PipeRoot, "sym-dm-dir");
        symlinkSync(r14OutDmDir, r14SymDmDir);
        assert.throws(
          () => runAuditPipeline({ target: r10PipeRoot, designMdPath: join(r14SymDmDir, "DESIGN.md") }),
          /Refusing DESIGN\.md outside workspace root/,
          "R14-SEC-M3: runAuditPipeline must reject regular DESIGN.md inside symlinked subdir escaping repo"
        );

        // R15-SEC-L2: symlinked external dir containing its own .git must also be rejected
        const r15ExtGitDm = join(scratch, "r15-ext-git-dm");
        mkdirSync(join(r15ExtGitDm, ".git"), { recursive: true });
        writeFileSync(join(r15ExtGitDm, "DESIGN.md"), "---\ncolors:\n  bg: \"#f8fafc\"\n  ink: \"#0f172a\"\n---\n# ExtGit\n");
        const r15ExtGitLink = join(scratch, "r15-host", "sym-ext-git");
        mkdirSync(join(scratch, "r15-host"), { recursive: true });
        symlinkSync(r15ExtGitDm, r15ExtGitLink);
        assert.throws(
          () => runAuditPipeline({ target: r10PipeRoot, designMdPath: r15ExtGitLink }),
          /Refusing DESIGN\.md outside workspace root/,
          "R15-SEC-L2: symlinked dir with own .git must be rejected when escaping non-symlink ancestor"
        );

        // R15-ENG-M2: locking "profile" with profile unset allows default audit CLI while rejecting explicit --profile
        const r15PipeLockDir = join(scratch, "r15-pipe-lock-unset");
        mkdirSync(r15PipeLockDir, { recursive: true });
        writeFileSync(join(r15PipeLockDir, "dsaf.config.json"), JSON.stringify({ locked: ["profile"] }));
        writeFileSync(join(r15PipeLockDir, "ok.css"), ".ok { color: inherit; }\n");
        const r15PipeCliDef = spawnSync(process.execPath, [fileURLToPath(import.meta.url), r15PipeLockDir, "--json"], { encoding: "utf8" });
        assert.notEqual(r15PipeCliDef.status, 2, `R15-ENG-M2: default audit CLI must succeed with locked unset profile: ${r15PipeCliDef.stderr}`);
        const r15PipeCliExp = spawnSync(process.execPath, [fileURLToPath(import.meta.url), r15PipeLockDir, "--profile", "wcag22-aa", "--json"], { encoding: "utf8" });
        assert.equal(r15PipeCliExp.status, 2, "R15-ENG-M2: explicit --profile must reject when profile is locked unset");
      }

      if (process.platform !== "win32" && (typeof process.getuid !== "function" || process.getuid() !== 0)) {
        chmodSync(join(r1EdgeDir, "src/locked"), 0o000);
        try {
          const unreadRes = spawnSync(process.execPath, [fileURLToPath(import.meta.url), r1EdgeDir, "--json"], { encoding: "utf8" });
          assert.equal(unreadRes.status, 3, `Unreadable subdir must exit 3: ${unreadRes.stdout}\n${unreadRes.stderr}`);
          assert.equal(JSON.parse(unreadRes.stdout).ciVerdict.coverageStatus, "incomplete");
        } finally {
          chmodSync(join(r1EdgeDir, "src/locked"), 0o755);
        }
      }
      // R16-ENG-M2: scorecard regression respects --fail-on, config rule suppression, and finding baseline
      const r16RegDir = join(scratch, "r16-reg-dir");
      mkdirSync(join(r16RegDir, "src"), { recursive: true });
      writeFileSync(join(r16RegDir, "src/ok.css"), ".ok { color: inherit; }\n");
      const r16BaseSc = join(r16RegDir, "baseline-scorecard.json");
      const r16CurrSc = join(r16RegDir, "current-scorecard.json");
      const r16MakeSc = (u01) => JSON.stringify({
        schema: "dsaf-scores/2",
        type: "usability",
        criteria: { before: { U01: { score: u01, volatility: "FIXED" } } },
        phases: { before: { total: u01 === 2 ? 100 : 0 } },
      });
      writeFileSync(r16BaseSc, r16MakeSc(2));
      writeFileSync(r16CurrSc, r16MakeSc(0));
      const r16RegDefault = runAuditPipeline({ target: r16RegDir, baselinePath: r16BaseSc, currentPath: r16CurrSc });
      assert.equal(r16RegDefault.passed, false, "R16-ENG-M2: scorecard regression fails by default");
      assert.equal(r16RegDefault.regressionDiff?.passed, false);
      const r16RegNone = runAuditPipeline({ target: r16RegDir, baselinePath: r16BaseSc, currentPath: r16CurrSc, failOn: "none" });
      assert.equal(r16RegNone.passed, true, "R16-ENG-M2: --fail-on none allows scorecard regression to pass gate");
      assert.equal(r16RegNone.regressionDiff?.passed, false, "R16-ENG-M2: regressionDiff.passed reflects raw diff");
      const r16RegOff = runAuditPipeline({
        target: r16RegDir,
        baselinePath: r16BaseSc,
        currentPath: r16CurrSc,
        config: { rules: { "dsaf/regression-detected": "off" } },
      });
      assert.equal(r16RegOff.passed, true, "R16-ENG-M2: config dsaf/regression-detected off passes regression gate");
      const r16RegFbPath = join(r16RegDir, "finding-baseline.json");
      const regFinding = r16RegDefault.ciFindings.find((f) => f.ruleId === "dsaf/regression-detected");
      assert.ok(regFinding, "R16-ENG-M2: expected dsaf/regression-detected finding");
      writeFindingBaseline([regFinding], r16RegFbPath, { repoRoot: r16RegDir, profile: r16RegDefault.profile });
      const r16RegBaselined = runAuditPipeline({
        target: r16RegDir,
        baselinePath: r16BaseSc,
        currentPath: r16CurrSc,
        findingBaselinePath: r16RegFbPath,
        scopeNew: true,
        failOnNew: true,
      });
      assert.equal(r16RegBaselined.passed, true, "R16-ENG-M2: baselined dsaf/regression-detected with scopeNew passes");

      // R16-ENG-L2: --brand symlink containment & 5 MB bounded read
      const r16BrandOutDir = join(scratch, "r16-brand-outside");
      mkdirSync(r16BrandOutDir, { recursive: true });
      const r16BrandOutside = join(r16BrandOutDir, "secret-brand.md");
      writeFileSync(r16BrandOutside, "---\ncolors:\n  bg: \"#ffffff\"\n  ink: \"#111111\"\n---\n# Brand\n");
      const r16BrandSym = join(r16RegDir, "brand-link.md");
      let r16BrandSymMade = false;
      try {
        symlinkSync(r16BrandOutside, r16BrandSym);
        r16BrandSymMade = true;
      } catch {}
      if (r16BrandSymMade) {
        assert.throws(
          () => runAuditPipeline({ target: r16RegDir, brandPath: r16BrandSym }),
          /outside|Refusing DESIGN\.md/i,
          "R16-ENG-L2: --brand symlink escaping target must be rejected"
        );
      }
      const r16HugeBrand = join(r16RegDir, "huge-brand.md");
      writeFileSync(r16HugeBrand, "# Big\n" + "x".repeat(5_100_000));
      assert.throws(
        () => runAuditPipeline({ target: r16RegDir, brandPath: r16HugeBrand }),
        /exceeds 5 MB/i,
        "R16-ENG-L2: --brand > 5 MB must be rejected"
      );

      // R17-ENG-H2: unknown-rule dsaf/waiver-malformed counts toward ciGate.unusedIgnores and fails --fail-on-unused-ignores
      const r17TypoDir = join(scratch, "r17-typo-unused");
      mkdirSync(join(r17TypoDir, "src"), { recursive: true });
      writeFileSync(join(r17TypoDir, "src/ok.css"), "/* dsaf-ignore dsaf/no-such-rule -- typo rule */\n.ok { color: inherit; }\n");
      const r17TypoSum = runAuditPipeline({ target: r17TypoDir, failOnUnusedIgnores: true });
      assert.equal(r17TypoSum.ciGate.unusedIgnores, 1, "R17-ENG-H2: unknown-rule waiver-malformed must count toward ciGate.unusedIgnores");
      assert.equal(r17TypoSum.passed, false, "R17-ENG-H2: unknown-rule waiver-malformed must fail failOnUnusedIgnores");
      const r17TypoCli = spawnSync(process.execPath, [fileURLToPath(import.meta.url), r17TypoDir, "--fail-on-unused-ignores", "--json"], { encoding: "utf8" });
      assert.equal(r17TypoCli.status, 1, "R17-ENG-H2: CLI --fail-on-unused-ignores must exit 1 on unknown-rule dsaf-ignore");

      // R17-ENG-L1: --ratchet-tolerance without --baseline/--current is rejected with exit 2
      assert.throws(
        () => runAuditPipeline({ target: r17TypoDir, ratchetTolerance: 1 }),
        /--baseline and --current/,
        "R17-ENG-L1: ratchetTolerance without baseline/current must throw"
      );
      assert.equal(
        spawnSync(process.execPath, [fileURLToPath(import.meta.url), r17TypoDir, "--ratchet-tolerance", "1"], { encoding: "utf8" }).status,
        2,
        "R17-ENG-L1: CLI --ratchet-tolerance without --baseline/--current must exit 2"
      );

      // R17-ENG-M3: child audit-runtime.mjs / audit-diff.mjs exit 3 is preserved (not downgraded to 2)
      assert.throws(
        () =>
          runAuditPipeline({
            target: r17TypoDir,
            url: "http://127.0.0.1:9",
            _runSubScriptForTest: () => ({ status: 3, stdout: "", stderr: "runtime incomplete", error: null }),
          }),
        (err) => err?.exitCode === 3,
        "R17-ENG-M3: child audit-runtime status 3 must preserve exitCode 3"
      );
      assert.throws(
        () =>
          runAuditPipeline({
            target: r17TypoDir,
            baselinePath: r16BaseSc,
            currentPath: r16CurrSc,
            _runSubScriptForTest: () => ({ status: 3, stdout: "", stderr: "diff fatal", error: null }),
          }),
        (err) => err?.exitCode === 3,
        "R17-ENG-M3: child audit-diff status 3 must preserve exitCode 3"
      );

      // R18-ENG-M4 + R18-ENG-L1 regressions
      const r18NullTolSum = runAuditPipeline({
        target: r17TypoDir,
        baselinePath: r16BaseSc,
        currentPath: r16BaseSc,
        ratchetTolerance: null,
      });
      assert.equal(r18NullTolSum.passed, true, "R18-ENG-M4: ratchetTolerance: null must not forward '--ratchet-tolerance null'");

      assert.throws(
        () =>
          runAuditPipeline({
            target: r17TypoDir,
            url: "http://127.0.0.1:9",
            _runSubScriptForTest: () => ({ status: 3, stdout: '{"broken', stderr: "", error: null }),
          }),
        (err) => err?.exitCode === 3,
        "R18-ENG-L1: truncated runtime JSON with status 3 must preserve exitCode 3"
      );

      // R18-ENG-M2: malformed waiver reported by both hook & adoption on the same file/line is deduplicated once
      const r18AdpDedupDir = join(scratch, "r18-adoption-malformed-dedup");
      mkdirSync(join(r18AdpDedupDir, ".dsaf"), { recursive: true });
      mkdirSync(join(r18AdpDedupDir, "src/components"), { recursive: true });
      writeFileSync(join(r18AdpDedupDir, ".dsaf/rules.json"), JSON.stringify({ deprecatedProps: { Button: ["oldProp"] } }));
      writeFileSync(
        join(r18AdpDedupDir, "src/components/Button.tsx"),
        'export function Button({ children }) { return <button type="button">{children}</button>; }\n'
      );
      writeFileSync(
        join(r18AdpDedupDir, "src/Page.tsx"),
        '/* dsaf-ignore dsaf/no-such-rule -- typo rule */\nimport { Button } from "./components/Button";\nexport function Page() { return <Button oldProp="1">Go</Button>; }\n'
      );
      const r18AdpSum = runAuditPipeline({ target: r18AdpDedupDir, failOnUnusedIgnores: true });
      assert.equal(
        r18AdpSum.ciFindings.filter((f) => f.ruleId === "dsaf/waiver-malformed").length,
        1,
        "R18-ENG-M2: hook + adoption dsaf/waiver-malformed on same location must deduplicate to 1 finding"
      );
      assert.equal(r18AdpSum.ciGate.unusedIgnores, 1, "R18-ENG-M2: ciGate.unusedIgnores must count deduplicated waiver-malformed once");

      // R19-ENG-H1: distinct adoption findings sharing (file, line, ruleId) must not self-deduplicate
      const r19AdpDupDir = join(scratch, "r19-adoption-same-line-multi");
      mkdirSync(join(r19AdpDupDir, ".dsaf"), { recursive: true });
      mkdirSync(join(r19AdpDupDir, "src"), { recursive: true });
      writeFileSync(join(r19AdpDupDir, "package.json"), JSON.stringify({ name: "web-app", dependencies: { "@acme/ui": "^1.0.0" } }));
      writeFileSync(join(r19AdpDupDir, ".dsaf/rules.json"), JSON.stringify({ componentSources: ["@acme/ui"], deprecatedProps: { Button: ["oldProp", "legacyProp"] } }));
      writeFileSync(
        join(r19AdpDupDir, "src/Multi.tsx"),
        'import { Button } from "@acme/ui";\nexport function Multi() { return <Button oldProp="1" legacyProp="2">Go</Button>; }\n'
      );
      const r19AdpSum = runAuditPipeline({ target: r19AdpDupDir });
      assert.equal(
        r19AdpSum.ciFindings.filter((f) => f.ruleId === "dsaf/deprecated-prop-used").length,
        2,
        "R19-ENG-H1: two deprecated props on the same line must both appear in ciFindings"
      );

      // R20-ENG-M2: stale dsaf-ignore dsaf/deprecated-prop-used in adoption surface must fail failOnUnusedIgnores
      const r20PipeAdpDir = join(scratch, "r20-pipe-stale-adp");
      mkdirSync(join(r20PipeAdpDir, "src"), { recursive: true });
      writeFileSync(join(r20PipeAdpDir, "package.json"), JSON.stringify({ name: "web-app", dependencies: { "@acme/ui": "^1.0.0" } }));
      writeFileSync(
        join(r20PipeAdpDir, "src/Stale.tsx"),
        "// dsaf-ignore dsaf/deprecated-prop-used -- old prop\nexport const Stale = () => <main>ok</main>;\n"
      );
      const r20PipeAdpSum = runAuditPipeline({ target: r20PipeAdpDir, failOnUnusedIgnores: true });
      assert.equal(r20PipeAdpSum.ciGate.unusedIgnores, 1, "R20-ENG-M2: stale adoption ignore must count toward ciGate.unusedIgnores");
      assert.equal(r20PipeAdpSum.passed, false, "R20-ENG-M2: stale adoption ignore must fail failOnUnusedIgnores");

      // R21-ENG-M1: central waiver meta-findings in pipeline obey config rules 'off'
      const r21PipeDir = join(scratch, "r21-pipe-waiver-policy");
      mkdirSync(join(r21PipeDir, ".dsaf"), { recursive: true });
      writeFileSync(join(r21PipeDir, "styles.css"), ".hero { width: 100vw; color: var(--brand) !important; }\n");
      writeFileSync(
        join(r21PipeDir, ".dsaf/waivers.json"),
        JSON.stringify({
          waivers: [
            { rule: "dsaf/no-100vw", files: ["styles.css"], owner: "eng", reason: "Attempt floor waiver" },
            { rule: "dsaf/important-override", files: ["styles.css"], owner: "eng", reason: "Expired reflex waiver", expires: "2020-01-01" },
          ],
        })
      );
      const r21LoadedWaivers = loadWaivers(r21PipeDir);
      const r21PipeBase = runAuditPipeline({ target: r21PipeDir, waivers: r21LoadedWaivers });
      assert.equal(
        r21PipeBase.ciFindings.some((f) => f.ruleId === "dsaf/floor-waiver-rejected"),
        true,
        "R21-ENG-M1: pipeline baseline must emit dsaf/floor-waiver-rejected"
      );
      assert.equal(
        r21PipeBase.ciFindings.some((f) => f.ruleId === "dsaf/waiver-expired"),
        true,
        "R21-ENG-M1: pipeline baseline must emit dsaf/waiver-expired"
      );
      writeFileSync(join(r21PipeDir, "dsaf.config.json"), JSON.stringify({ rules: { "dsaf/floor-waiver-rejected": "off", "dsaf/waiver-expired": "off" } }));
      const r21PipeOff = runAuditPipeline({ target: r21PipeDir, waivers: r21LoadedWaivers, config: loadEffectiveConfig(r21PipeDir) });
      assert.equal(
        r21PipeOff.ciFindings.some((f) => f.ruleId === "dsaf/floor-waiver-rejected" || f.ruleId === "dsaf/waiver-expired"),
        false,
        "R21-ENG-M1: pipeline config rules 'off' must suppress central waiver meta-findings"
      );
    }

    selfTestChangedLines(scratch);

    console.log("AUDIT_PIPELINE_SELF_TEST_PASSED (recon + scoped tokens + adoption + DESIGN.md + personas + html + figma-diff + SARIF + Wave 2 + Wave 3 + Wave 5 + changed-lines)");
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** --changed-lines: a throwaway git repository with committed, renamed, unstaged and untracked changes. */
function selfTestChangedLines(scratch) {
  // Hunk parsing: counted bodies (a "+++ b/x" content line is not a header), CRLF, quoted paths, pure deletions.
  const parsed = parseAddedLines(
    [
      "diff --git a/a.tsx b/a.tsx",
      "--- a/a.tsx",
      "+++ b/a.tsx",
      "@@ -4 +4 @@\r",
      "-old\r",
      "+++ b/fake.tsx\r",
      "@@ -9,2 +8,0 @@",
      "-x",
      "-y",
      "@@ -20,0 +20,2 @@",
      "+a",
      "+b",
      'diff --git "a/sp ace\\303\\251.tsx" "b/sp ace\\303\\251.tsx"',
      '+++ "b/sp ace\\303\\251.tsx"',
      "@@ -1 +1 @@",
      "-q",
      "+r",
    ].join("\n")
  );
  assert.deepEqual([...parsed.keys()], ["a.tsx", "sp aceé.tsx"]);
  assert.deepEqual([...parsed.get("a.tsx")], [4, 20, 21], "a pure deletion adds no line; a body line that looks like a header is skipped");
  assert.deepEqual([...parsed.get("sp aceé.tsx")], [1]);

  const plSelf = fileURLToPath(import.meta.url);
  const repo = join(scratch, "changed-lines-repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  const git = (...args) => {
    const res = spawnSync("git", ["-C", repo, "-c", "user.name=DSAF Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });
    assert.equal(res.status, 0, `git ${args.join(" ")}: ${res.stderr}`);
    return res.stdout;
  };
  const img = (src, alt = false) => `    <img src="${src}"${alt ? ' alt=""' : ""} />`;
  const page = (mid) => ["export function A() {", "  return <div>", img("a.png"), mid, img("b.png"), "  </div>;", "}", ""].join("\n");
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "cl-app", dependencies: { react: "^19.0.0" } }));
  writeFileSync(join(repo, "src/A.tsx"), page("    <p>ok</p>"));
  writeFileSync(join(repo, "src/Keep.tsx"), ["export const K = () => (", "  <div>", img("k.png"), "  </div>", ");", ""].join("\r\n"));
  git("init", "-q");
  git("checkout", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  git("checkout", "-q", "-b", "feature");
  // Committed on the branch: line 4 gains a third finding; Keep.tsx is renamed unchanged (git mv).
  writeFileSync(join(repo, "src/A.tsx"), page(img("c.png")));
  git("mv", "src/Keep.tsx", "src/Kept.tsx");
  git("commit", "-q", "-am", "feature");
  // Untracked: a new file with a space and a non-ASCII letter in its name (fourth finding).
  const newFile = "src/B new é.tsx";
  writeFileSync(join(repo, newFile), `export const B = () => <img src="d.png" />;\n`);

  const run = (...extra) => spawnSync(process.execPath, [plSelf, repo, "--json", ...extra], { encoding: "utf8" });
  const imgFindings = (doc) => doc.ciFindings.filter((f) => f.ruleId === "dsaf/a11y-image-alt");

  const plain = run();
  assert.equal(plain.status, 1);
  const plainJson = JSON.parse(plain.stdout);
  assert.equal(plainJson.ciGate.floor, 5, "without --changed-lines every finding gates as before");
  assert.equal(plainJson.changedLines, undefined);
  assert.equal(plainJson.ciFindings.some((f) => "scope" in f), false, "no scope field without --changed-lines");

  const ndjsonPath = join(scratch, "cl-findings.ndjson");
  const sarifPath = join(scratch, "cl.sarif");
  const junitPath = join(scratch, "cl-junit.xml");
  const scoped = run("--changed-lines", "main", "--findings-ndjson", ndjsonPath, "--sarif", sarifPath, "--junit", junitPath);
  assert.equal(scoped.status, 1, scoped.stderr);
  const scopedJson = JSON.parse(scoped.stdout);
  const scopeOf = (doc) => Object.fromEntries(imgFindings(doc).map((f) => [`${f.file}:${f.line}`, f.scope]));
  assert.deepEqual(scopeOf(scopedJson), {
    "src/A.tsx:3": "pre-existing",
    "src/A.tsx:4": "changed",
    "src/A.tsx:5": "pre-existing",
    [`${newFile}:1`]: "changed",
    "src/Kept.tsx:3": "pre-existing",
  });
  assert.equal(scopedJson.ciGate.floor, 2, "only the two findings on changed lines gate");
  assert.deepEqual(scopedJson.ciGate.preExisting, { floor: 3, reflex: 0, finish: 0 });
  assert.equal(scopedJson.changedLines.baseRef, "main");
  assert.equal(scopedJson.changedLines.changedCount, 2);
  assert.equal(scopedJson.changedLines.preExistingCount, 3);
  assert.match(scopedJson.changedLines.mergeBase, /^[0-9a-f]{40,64}$/);
  const ndjson = readFileSync(ndjsonPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(ndjson.filter((f) => f.scope === "pre-existing").length, 3);
  assert.equal(ndjson.filter((f) => f.scope === "changed").length, 2);
  const sarifResults = JSON.parse(readFileSync(sarifPath, "utf8")).runs[0].results;
  assert.equal(sarifResults.filter((r) => r.baselineState === "unchanged" && r.properties.scope === "pre-existing").length, 3);
  assert.equal(sarifResults.filter((r) => r.baselineState === "new").length, sarifResults.length - 3);
  const junit = readFileSync(junitPath, "utf8");
  assert.match(junit, /<testsuites name="DSAF" tests="\d+" failures="2">/, "pre-existing Floor findings are not JUnit failures");
  assert.match(junit, /\[floor, pre-existing\]/);
  const compact = spawnSync(process.execPath, [plSelf, repo, "--compact", "--changed-lines", "main"], { encoding: "utf8" });
  assert.match(compact.stdout, /Changed lines since main: 2 finding\(s\) on changed lines · 0 project-level \(always gate\) · 3 pre-existing, not gated \(3 Floor\)/);
  assert.match(compact.stdout, /src\/A\.tsx:3 \(pre-existing\)/);
  const dense = spawnSync(process.execPath, [plSelf, repo, "--format", "dense", "--changed-lines", "main"], { encoding: "utf8" });
  assert.match(dense.stdout, /^CHANGED_LINES\|base=main\|files=3\|changed=2\|project=0\|preExisting=3\|preExistingFloor=3$/m);
  assert.match(dense.stdout, /src\/A\.tsx:3\|scope=pre-existing/);

  // Fixing only the new findings passes the gate; the old ones are still reported.
  writeFileSync(join(repo, "src/A.tsx"), page(img("c.png", true)));
  writeFileSync(join(repo, newFile), `export const B = () => <img src="d.png" alt="" />;\n`);
  const fixedRun = run("--changed-lines", "main");
  assert.equal(fixedRun.status, 0, "only pre-existing findings left: exit 0");
  const fixedJson = JSON.parse(fixedRun.stdout);
  assert.equal(fixedJson.passed, true);
  assert.equal(imgFindings(fixedJson).length, 3);
  assert.equal(run().status, 1, "the same tree without the flag still fails on the old findings");

  // Uncommitted (unstaged) edit of a committed line: it gates against HEAD too.
  writeFileSync(join(repo, "src/A.tsx"), page(img("c.png", true)).replace(img("b.png"), img("e.png")));
  const dirty = JSON.parse(run("--changed-lines", "HEAD").stdout);
  assert.deepEqual(
    imgFindings(dirty).filter((f) => f.scope === "changed").map((f) => `${f.file}:${f.line}`),
    ["src/A.tsx:5"],
    "against HEAD: the unstaged line 5 edit is changed; the committed rename and the committed line 4 are not"
  );
  assert.equal(dirty.ciGate.floor, 1);

  // Errors: unknown ref, a directory outside git, an invalid ref. All exit 2 with a clear message, before any scan.
  const unknown = run("--changed-lines", "no-such-branch");
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /--changed-lines no-such-branch: unknown git ref/);
  const noGit = mkdtempSync(join(tmpdir(), "dsaf-cl-nogit-"));
  try {
    writeFileSync(join(noGit, "a.tsx"), `export const A = () => <img src="a.png" />;\n`);
    const outside = spawnSync(process.execPath, [plSelf, noGit, "--json", "--changed-lines", "main"], { encoding: "utf8", env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(noGit) } });
    assert.equal(outside.status, 2);
    assert.match(outside.stderr, /not inside a git work tree/);
  } finally {
    rmSync(noGit, { recursive: true, force: true });
  }
  assert.throws(() => runAuditPipeline({ target: repo, changedLines: "--evil" }), /Invalid --changed-lines ref/);

  // Baseline combination: a finding gates only when it is on a changed line and not baselined.
  writeFileSync(join(repo, "src/A.tsx"), page(img("c.png")));
  writeFileSync(join(repo, newFile), `export const B = () => <img src="d.png" />;\n`);
  const baselineFile = join(scratch, "cl-baseline.json");
  git("stash", "-q", "--include-untracked");
  git("checkout", "-q", "main");
  const writeB = spawnSync(process.execPath, [join(SCRIPT_DIR, "audit-diff.mjs"), "write", repo, "--out", baselineFile, "--json"], { encoding: "utf8" });
  assert.equal(writeB.status, 0, writeB.stderr);
  git("checkout", "-q", "feature");
  git("stash", "pop", "-q");
  const blArgs = ["--finding-baseline", baselineFile, "--scope-new", "--fail-on-new"];
  // Against main: c.png (line 4) and d.png (new file) are new and on changed lines -> fail-on-new fails.
  const blMain = run(...blArgs, "--changed-lines", "main");
  assert.equal(blMain.status, 1);
  const blMainJson = JSON.parse(blMain.stdout);
  assert.equal(blMainJson.findingBaselineDiff.newOnChangedLinesCount, 2);
  assert.ok(blMainJson.ciVerdict.gateFailures.includes("fail-on-new"));
  // Against HEAD with the new file fixed: c.png is new to the baseline but committed (pre-existing vs HEAD) -> passes.
  writeFileSync(join(repo, newFile), `export const B = () => <img src="d.png" alt="" />;\n`);
  const blHead = run(...blArgs, "--changed-lines", "HEAD");
  assert.equal(blHead.status, 0, blHead.stdout.slice(0, 400));
  const blHeadJson = JSON.parse(blHead.stdout);
  assert.equal(blHeadJson.findingBaselineDiff.newCount, 1, "the baseline still counts c.png as new");
  assert.equal(blHeadJson.findingBaselineDiff.newOnChangedLinesCount, 0);
  assert.equal(blHeadJson.findingBaselineDiff.passed, true);
  assert.equal(imgFindings(blHeadJson).map((f) => f.scope).join(), "pre-existing", "--scope-new keeps only the unbaselined finding, marked pre-existing");
  assert.equal(run(...blArgs).status, 1, "without --changed-lines the baseline gate fails on c.png as before");
}

const PIPELINE_CLI_OPTIONS = {
  url: { type: "string" },
  routes: { type: "string" },
  cdp: { type: "string" },
  target: { type: "string" },
  "extended-viewports": { type: "boolean", default: false },
  "no-hide-overlays": { type: "boolean", default: false },
  figma: { type: "string" },
  "design-md": { type: "string" },
  "code-connect": { type: "string" },
  prefix: { type: "string" },
  storybook: { type: "string" },
  baseline: { type: "string" },
  current: { type: "string" },
  axe: { type: "string" },
  "executable-path": { type: "string" },
  "theme-toggle": { type: "string" },
  brand: { type: "string" },
  mask: { type: "string" },
  browser: { type: "string" },
  lighthouse: { type: "boolean", default: false },
  "zero-js": { type: "boolean", default: false },
  "focus-aaa": { type: "boolean", default: false },
  "reflow-400": { type: "boolean", default: false },
  "max-accent-area": { type: "string" },
  "annotate-failures": { type: "boolean", default: false },
  "inline-screenshots": { type: "boolean", default: false },
  "ds-css": { type: "string", multiple: true, default: [] },
  "include-demos": { type: "boolean", default: false },
  "report-unused-ignores": { type: "boolean", default: false },
  rtl: { type: "boolean", default: false },
  sarif: { type: "string" },
  junit: { type: "string" },
  "gitlab-codequality": { type: "string" },
  metrics: { type: "string" },
  "wcag-summary": { type: "string" },
  github: { type: "boolean", default: false },
  scope: { type: "string" },
  "scope-new": { type: "boolean", default: false },
  "finding-baseline": { type: "string" },
  "fail-on-new": { type: "boolean", default: false },
  "fail-on-soft-skip": { type: "boolean", default: false },
  "fail-on-unanalysed": { type: "boolean", default: false },
  "fail-on-unused-ignores": { type: "boolean", default: false },
  cache: { type: "boolean", default: false },
  "cache-dir": { type: "string" },
  "fail-on": { type: "string" },
  "sarif-max-results": { type: "string" },
  "findings-ndjson": { type: "string" },
  jobs: { type: "string" },
  "max-findings-in-summary": { type: "string" },
  profile: { type: "string" },
  "rule-set": { type: "string" },
  config: { type: "string" },
  "allow-soft-skip": { type: "boolean", default: false },
  "ratchet-tolerance": { type: "string" },
  "cross-os-ratchet": { type: "boolean", default: false },
  "max-file-size": { type: "string" },
  changed: { type: "string" },
  "changed-lines": { type: "string" },
  out: { type: "string" },
  html: { type: "string" },
  "preview-href": { type: "string" },
  compact: { type: "boolean", default: false },
  json: { type: "boolean", default: false },
  format: { type: "string" },
  "self-test": { type: "boolean", default: false },
  help: { type: "boolean", short: "h", default: false },
};
const PIPELINE_CLI_FLAGS = new Set(["-h", ...Object.keys(PIPELINE_CLI_OPTIONS).map((k) => `--${k}`)]);

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: PIPELINE_CLI_OPTIONS,
  });

  if (values.help) {
    console.log(cliUsage(
      "Usage: node skill/scripts/audit-pipeline.mjs <target> [--url <url>] [--routes /,/about] [--cdp <port|url>] [--target <match>] [--browser chromium|firefox|webkit] [--brand <DESIGN.md>] [--mask <selectors>] [--lighthouse] [--zero-js] [--focus-aaa] [--reflow-400] [--max-accent-area 0.10] [--annotate-failures] [--inline-screenshots] [--extended-viewports] [--no-hide-overlays] [--figma <vars.json>] [--design-md <file>] [--code-connect <dir>] [--prefix <str>] [--storybook <url|index.json>] [--baseline <a.json> --current <b.json>] [--finding-baseline <baseline.json>] [--scope-new|--scope new] [--fail-on-new] [--allow-soft-skip] [--fail-on-soft-skip] [--fail-on-unanalysed] [--profile wcag22-aa|wcag21-aa|design-system|strict] [--rule-set <version>] [--max-file-size <bytes>] [--config <file>] [--cross-os-ratchet] [--ratchet-tolerance <n>] [--changed <baseRef>] [--changed-lines <git-ref>] [--axe <path>] [--executable-path <path>] [--theme-toggle <sel>] [--ds-css <path>] [--include-demos] [--rtl] [--scope <subdir>] [--sarif <file>] [--junit <file>] [--gitlab-codequality <file>] [--metrics <file>] [--wcag-summary <file.json|file.md>] [--html <report.html> [--preview-href <href>]] [--compact] [--json] [--github] [--report-unused-ignores] [--fail-on-unused-ignores] [--out <dir>] [--format markdown|json|sarif|dense] [--fail-on floor|reflex|finish|none] [--sarif-max-results <n>] [--findings-ndjson <file>] [--max-findings-in-summary <n>] [--jobs <n|auto>] [--cache | --cache-dir <dir>] [--self-test] [--help]\n" +
        "--findings-ndjson writes every finding, one JSON object per line. JSON summaries (--json, --out) list the first 1000 findings (Floor first) and add `truncated: {total, included}` beyond that; --max-findings-in-summary <n> moves the cap, 0 disables it.\n" +
        "--changed-lines <git-ref> gates only findings on lines added or modified since the merge base of <git-ref> and HEAD (working tree and untracked files included); other findings stay in every output as scope \"pre-existing\" and do not fail the run.\n" +
        "--jobs <n|auto> scans files in n worker threads (auto = one per 200 files, at most 4 and at most cores - 1; default 1); findings are identical to the sequential run.\n" +
        EXIT_CODES_HELP + " (--fail-on-new, --fail-on-soft-skip, --fail-on-unanalysed and --fail-on-unused-ignores add their own exit-1 conditions; default --fail-on floor)"
    ));
    process.exit(0);
  }
  if (values["self-test"]) process.exit(runSelfTest());
  let failOn;
  let sarifMaxResults;
  let maxFindingsInSummary;
  let jobs;
  let cliMaxFileBytes;
  try {
    jobs = parseJobs(values.jobs);
    if (values["max-findings-in-summary"] !== undefined) {
      if (!/^\d+$/.test(String(values["max-findings-in-summary"]).trim())) throw new Error(`Invalid --max-findings-in-summary '${values["max-findings-in-summary"]}'. Expected a whole number (0 disables the cap).`);
      maxFindingsInSummary = Number(values["max-findings-in-summary"]);
    }
    if (values["max-file-size"] !== undefined) {
      if (!/^\d+$/.test(String(values["max-file-size"]).trim())) {
        throw new Error(`Invalid --max-file-size '${values["max-file-size"]}'. Expected a non-negative integer.`);
      }
      cliMaxFileBytes = Number(values["max-file-size"]);
    }
    failOn = values["fail-on"] === undefined ? "floor" : assertFailOn(values["fail-on"]);
    sarifMaxResults = parseSarifMaxResults(values["sarif-max-results"]);
    if (values.profile !== undefined) assertGateProfile(String(values.profile));
    if (values["rule-set"] !== undefined && !String(values["rule-set"]).trim()) {
      throw new Error("Option '--rule-set' cannot be empty. Expected a version such as 2026.12.");
    }
    parseRuleSet(values["rule-set"]);
  } catch (err) {
    console.error(`Error: ${safeErr(err)}`);
    process.exit(2);
  }

  const selectedOutputs = [];
  if (values.format !== undefined) selectedOutputs.push(`--format=${values.format}`);
  if (values.json) selectedOutputs.push("--json");
  if (values.github) selectedOutputs.push("--github");
  if (values.compact) selectedOutputs.push("--compact");
  if (selectedOutputs.length > 1) {
    console.error(`Error: conflicting output format flags (${selectedOutputs.join(", ")}). Choose only one stdout format.`);
    process.exit(2);
  }
  const cleanFormat = String(values.format ?? "markdown").toLowerCase();
  if (!["markdown", "json", "sarif", "dense"].includes(cleanFormat)) {
    console.error(`Unsupported --format '${values.format}'. Expected markdown|json|sarif|dense.`);
    process.exit(2);
  }
  const format = values.json ? "json" : cleanFormat;

  if (positionals.length > 1) {
    console.error(`Error: unexpected extra positional argument '${positionals[1]}'. Pass a single <target> directory.`);
    process.exit(2);
  }
  const target = positionals[0];
  if (!target || target.trim().length === 0) {
    console.error("Error: non-empty <target> directory is required unless --self-test is passed.");
    process.exit(2);
  }
  const assertNotFlagValue = (val, flagName) => {
    const trimmed = String(val ?? "").trim();
    if (!trimmed || trimmed.startsWith("--") || trimmed === "-h") {
      console.error(`Error: invalid value '${val}' for ${flagName} (looks like a CLI flag; provide an explicit value instead).`);
      process.exit(2);
    }
  };
  for (const [k, flag] of [
    ["url", "--url"],
    ["routes", "--routes"],
    ["cdp", "--cdp"],
    ["target", "--target"],
    ["figma", "--figma"],
    ["design-md", "--design-md"],
    ["code-connect", "--code-connect"],
    ["storybook", "--storybook"],
    ["baseline", "--baseline"],
    ["current", "--current"],
    ["axe", "--axe"],
    ["executable-path", "--executable-path"],
    ["theme-toggle", "--theme-toggle"],
    ["brand", "--brand"],
    ["mask", "--mask"],
    ["browser", "--browser"],
    ["max-accent-area", "--max-accent-area"],
    ["sarif", "--sarif"],
    ["junit", "--junit"],
    ["gitlab-codequality", "--gitlab-codequality"],
    ["metrics", "--metrics"],
    ["wcag-summary", "--wcag-summary"],
    ["findings-ndjson", "--findings-ndjson"],
    ["scope", "--scope"],
    ["finding-baseline", "--finding-baseline"],
    ["ratchet-tolerance", "--ratchet-tolerance"],
    ["changed", "--changed"],
    ["changed-lines", "--changed-lines"],
    ["cache-dir", "--cache-dir"],
    ["config", "--config"],
    ["out", "--out"],
    ["html", "--html"],
    ["preview-href", "--preview-href"],
    ["format", "--format"],
  ]) {
    if (values[k] !== undefined) assertNotFlagValue(values[k], flag);
  }
  if (values["ratchet-tolerance"] !== undefined) {
    const rtNum = Number(values["ratchet-tolerance"]);
    if (!Number.isFinite(rtNum) || rtNum < 0) {
      console.error(`Error: invalid --ratchet-tolerance '${values["ratchet-tolerance"]}'. Expected non-negative number.`);
      process.exit(2);
    }
  }
  if (values["max-accent-area"] !== undefined) {
    const maNum = Number(values["max-accent-area"]);
    if (!Number.isFinite(maNum) || maNum <= 0 || maNum > 1) {
      console.error(`Error: invalid --max-accent-area '${values["max-accent-area"]}'. Expected a finite number > 0 and <= 1.`);
      process.exit(2);
    }
  }
  for (const cssPath of values["ds-css"] || []) {
    assertNotFlagValue(cssPath, "--ds-css");
  }
  assertNotFlagValue(target, "<target>");
  if (values.prefix !== undefined) {
    const trimmedPrefix = String(values.prefix).trim();
    if (!trimmedPrefix) {
      console.error("Error: --prefix <str> cannot be empty or whitespace-only.");
      process.exit(2);
    }
    const flagHead = trimmedPrefix.split("=")[0];
    if (PIPELINE_CLI_FLAGS.has(flagHead) || trimmedPrefix === "--") {
      console.error(`Error: invalid value '${values.prefix}' for --prefix (looks like a CLI flag; provide an explicit value instead).`);
      process.exit(2);
    }
  }

  let cliConfig = null;
  let cliWaivers = null;
  try {
    const cliTargetAbs = resolve(positionals[0] || ".");
    const cfgLookupDir =
      values.scope !== undefined && values.scope.trim().toLowerCase() !== "new" && existsSync(cliTargetAbs) && statSync(cliTargetAbs).isDirectory()
        ? resolveScopedDir(cliTargetAbs, values.scope).scopedDir
        : cliTargetAbs;
    cliConfig = loadEffectiveConfig(cfgLookupDir, { configPath: values.config, fallbackDir: cliTargetAbs });
    cliWaivers = loadWaivers(cfgLookupDir) || (cfgLookupDir !== cliTargetAbs ? loadWaivers(cliTargetAbs) : null);
    if (cliConfig?.locked.includes("profile") && values.profile && values.profile !== cliConfig.profile) {
      throw new Error(`--profile ${values.profile} conflicts with "profile": "${cliConfig.profile ?? "unset"}", locked by ${cliConfig.path}`);
    }
    if (cliConfig?.locked.includes("ruleSet") && values["rule-set"] !== undefined) {
      const reqRs = parseRuleSet(values["rule-set"])?.join(".");
      const cfgRs = cliConfig.ruleSet !== undefined && cliConfig.ruleSet !== null ? parseRuleSet(cliConfig.ruleSet)?.join(".") : null;
      if (reqRs && reqRs !== cfgRs) {
        throw new Error(`--rule-set ${reqRs} conflicts with "ruleSet": "${cfgRs ?? "unset"}", locked by ${cliConfig.path}`);
      }
    }
    if (cliConfig?.locked.includes("maxFileSize") && cliMaxFileBytes !== undefined && cliMaxFileBytes !== cliConfig.maxFileSize) {
      throw new Error(`--max-file-size ${cliMaxFileBytes} conflicts with "maxFileSize": ${cliConfig.maxFileSize ?? "unset"}, locked by ${cliConfig.path}`);
    }
    if (cliConfig?.locked.includes("failOnUnanalysed") && values["fail-on-unanalysed"] && !cliConfig.failOnUnanalysed) {
      throw new Error(`--fail-on-unanalysed conflicts with "failOnUnanalysed": false, locked by ${cliConfig.path}`);
    }
  } catch (err) {
    console.error(`Error: ${safeErr(err)}`);
    process.exit(2);
  }
  const summary = runAuditPipeline({
    target,
    url: values.url,
    routes: values.routes,
    cdp: values.cdp,
    cdpTarget: values.target,
    extendedViewports: values["extended-viewports"],
    noHideOverlays: values["no-hide-overlays"],
    figmaPath: values.figma,
    designMdPath: values["design-md"],
    codeConnectDir: values["code-connect"],
    prefix: values.prefix,
    storybook: values.storybook,
    baselinePath: values.baseline,
    currentPath: values.current,
    axePath: values.axe,
    executablePath: values["executable-path"],
    themeToggle: values["theme-toggle"],
    brandPath: values.brand,
    mask: values.mask,
    browser: values.browser,
    lighthouse: values.lighthouse,
    zeroJs: values["zero-js"],
    focusAaa: values["focus-aaa"],
    reflow400: values["reflow-400"],
    maxAccentArea: values["max-accent-area"] !== undefined ? Number(values["max-accent-area"]) : undefined,
    annotateFailures: values["annotate-failures"],
    inlineScreenshots: values["inline-screenshots"],
    dsCss: values["ds-css"],
    includeDemos: values["include-demos"],
    reportUnusedIgnores: values["report-unused-ignores"] || values["fail-on-unused-ignores"],
    failOnUnusedIgnores: values["fail-on-unused-ignores"],
    // C6: per-file results of the hook phase only; token, adoption and runtime phases always run.
    cacheDir: values["cache-dir"] || (values.cache ? ".dsaf/cache" : null),
    rtl: values.rtl,
    sarifPath: values.sarif,
    junitPath: values.junit,
    gitlabCodeQualityPath: values["gitlab-codequality"],
    metricsPath: values.metrics,
    wcagSummaryPath: values["wcag-summary"],
    htmlPath: values.html,
    previewHref: values["preview-href"],
    scope: values.scope,
    scopeNew: values["scope-new"],
    findingBaselinePath: values["finding-baseline"],
    failOnNew: values["fail-on-new"],
    failOnSoftSkip: values["fail-on-soft-skip"],
    failOnUnanalysed: values["fail-on-unanalysed"] ? true : undefined,
    failOn,
    sarifMaxResults,
    findingsNdjsonPath: values["findings-ndjson"],
    maxFindingsInSummary,
    jobs,
    profile: values.profile,
    defaultProfile: DEFAULT_GATE_PROFILE,
    ruleSet: values["rule-set"] ?? cliConfig?.ruleSet,
    config: cliConfig,
    waivers: cliWaivers,
    allowSoftSkip: values["allow-soft-skip"],
    ratchetTolerance: values["ratchet-tolerance"] !== undefined ? Number(values["ratchet-tolerance"]) : undefined,
    crossOsRatchet: values["cross-os-ratchet"],
    ...(cliMaxFileBytes !== undefined ? { maxFileBytes: cliMaxFileBytes } : {}),
    changed: values.changed,
    changedLines: values["changed-lines"],
    outDir: values.out,
  });

  if (format === "sarif") {
    const sarifDoc = formatSarif(summary.ciFindings || [], { toolVersion: CI_REPORT_VERSION, repoRoot: summary.target, maxResults: sarifMaxResults });
    process.stdout.write(JSON.stringify(sarifDoc, null, 2) + "\n");
  } else if (format === "dense") {
    process.stdout.write(formatDenseOutput(summary, { repoRoot: summary.target }));
  } else if (format === "json") {
    // A6: no machine path in the JSON document — the target is given from the git root ("." outside a checkout).
    const portable = portableTargetPath(summary.target);
    process.stdout.write(JSON.stringify({ ...capSummaryFindings(summary, maxFindingsInSummary), target: portable, tokens: summary.tokens ? { ...summary.tokens, target: portableTargetPath(summary.tokens.target) } : summary.tokens }, null, 2) + "\n");
  } else if (values.github) {
    const ann = formatGithubAnnotations(summary.ciFindings || [], { repoRoot: summary.target });
    if (ann) process.stdout.write(ann + "\n");
  } else if (values.compact) {
    process.stdout.write(renderCheckSummary(summary));
  } else {
    process.stdout.write(renderAuditMarkdown(summary));
  }
  // Exit contract: 0 pass, 1 gate findings, 3 analysis incomplete (ciVerdict carries the distinction).
  return exitAfterStdoutFlush(summary.passed ? 0 : summary.ciVerdict?.exitCode || 1);
}

if (isDirectCliEntry(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error("ERROR:", safeErr(err));
    process.exit(err?.code === "DSAF_WORKER_LOST" || err?.exitCode === 3 ? 3 : errorExitCode(err)); // a --jobs thread that ended (worker-pool.mjs) or child exit 3: tool could not finish
  }
}
