#!/usr/bin/env node
/**
 * DSAF — Unified Tier 0 Read-Only One-Click Audit Pipeline (Node ESM).
 * Chains `recon` (incl. Surface Mode), `tokens`, `adoption`, `design-md`, `personas` impact mapping,
 * optional PR diff `classify-visual-diff`, optional live/Storybook/CDP `runtime`,
 * optional 2/3/4-vertex `figma-diff`, optional `audit-diff` (scorecard + churn-proof `--finding-baseline`),
 * and `--html` report into `audit-summary.json` + Markdown + SARIF 2.1.0.
 * Strictly Tier 0 Read-Only on target repos; writes only inside explicit `--out` / `--sarif` / `--html`.
 */

import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { spawnSync } from "node:child_process";
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, realpathSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { scanAdoption } from "./audit-adoption.mjs";
import { scanTarget } from "./audit-tokens.mjs";
import { findingFixPlannable } from "./token-fix.mjs";
import { auditDesignMd, readDesignMdBounded, resolveDesignMdTarget } from "./audit-design-md.mjs";
import { compareDefinedToShipped, compareVertices, renderMarkdown as renderFigmaMarkdown } from "./audit-figma-diff.mjs";
import { checkTarget, decodeSourceBytes, discoverExternalDsCss, formatUnknownValues, startCheckTarget } from "./dsaf-hook.mjs";
import { parseJobs, wantsWorkers } from "./worker-pool.mjs";
import { applyConfigRules, classifyDsafGeneratedFile, ignoreMatcher, loadEffectiveConfig, policyEffect } from "./config.mjs";
import { baselineRestText, noticeUnknownConfigIds, agentConfigDirIn, applyCentralWaivers, assertEnvPolicy, assertFlagsRespectLocks, resolveUnanalysedMode, unanalysedWayOut, verdictLabel, formatExcluded, gateNotices, formatGithubNotices, cmpSkipped, portableConfigPath, collectWaiverCustomRules, loadWaivers, applyGateProfile, applyVendoredDemotion, applyFileKindDemotion, fileKindFilesSection, formatFileKindSummary, formatVendoredSummary, markVendoredInDiff, vendoredFilesSection, assertFailOn, assertGateProfile, errorExitCode, EXIT_CODES_HELP, parseRuleSet, parseSarifMaxResults, parseTargetTimeout, portableTargetPath, DEFAULT_GATE_PROFILE, assertWritableOutputDir, assertWritableOutputFile, writeValidatedOutputFile, CI_REPORT_VERSION, computeCiVerdict, escMdCell, escMdInline, escMdProseCell, exitAfterStdoutFlush, formatDenseOutput, formatGithubAnnotations, formatMdCodeSpan, formatSarif, findGitRoot, isDirectCliEntry } from "./ci-report.mjs";
import { escCtl, safeErr } from "./term-safe.mjs";
import { RULE_DOCS_URL, RULE_METADATA } from "./rule-metadata.mjs";
import { personaGroupsByRuleName } from "./rule-registry.mjs";
import { activeCustomRules, syncCustomRules } from "./custom-rules.mjs";
import { RULE_PERSONA_GROUPS } from "./rule-api.mjs";
import { defaultExclusions } from "./lib/default-exclusions.mjs";
import { renderReportFile } from "./report-formats.mjs";
import { expandRouteTargets, splitMaskSelectors } from "./audit-runtime.mjs";
import { classifyVisualDiff, runGitDiff } from "./classify-visual-diff.mjs";
import { classifyFindingsByChangedLines, confirmPreExisting, gitChangedLines, policyChangeFindings, summarizeChangedLines } from "./changed-lines.mjs";
import { generatePersonas } from "./generate-personas.mjs";
import { renderHtmlReport } from "./generate-html-report.mjs";
import { diffFindingsAgainstBaseline, diffScorecards, isFindingBaselineDoc, needsWholeRun, withoutOverruled } from "./audit-diff.mjs";
import { auditBilingualParity, auditComponentParity, checkLlmsTxt } from "./ds-manifest.mjs";
import { analyzeDirectory } from "./recon.mjs";
import { integrityFindings } from "./doctor.mjs";
import { cliUsage } from "./command-manifest.mjs";
import { DSAF_VERSION } from "./version.mjs";
import { deterministicNowIso, writeFileAtomicSafe, slashPath } from "./lib/fs-safe.mjs";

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
  const text = decodeSourceBytes(readFileSync(absPath));
  if (text === null) {
    throw new Error(`${label} contains binary or undecodable bytes: ${absPath}`);
  }
  return text.replace(/^\uFEFF/, "");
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
  const canonicalRel = slashPath(relative(realTarget, realScoped));
  const safeRel =
    canonicalRel === ".." || canonicalRel.startsWith("../") || isAbsolute(canonicalRel)
      ? slashPath(relScope)
      : canonicalRel;
  if (!safeRel) {
    return { normScope: "", scopedDir: target };
  }
  return { normScope: safeRel, scopedDir: join(target, safeRel) };
}

// `isRunOutput(absPath)` names this run's own output files; they and every file config.mjs classifyDsafGeneratedFile shows
// to be DSAF output (`outDirs` are this run's output directories) are left out of discovery and listed, by path relative
// to the root, in `__generated`. Those of them not under this run's output (`__generatedUnanalysed`) count as not analysed.
// `__links`: symbolic links to a directory, out of the root or to nothing (`real` null); collectUiFiles (dsaf-hook.mjs)
// decides which of them are missing coverage.
function walkWorkspace(absRoot, { isRunOutput = () => false, outDirs = [] } = {}) {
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
  const generatedUnanalysed = [];
  const links = [];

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
        try {
          const st = statSync(full);
          isDir = st.isDirectory();
          isFile = st.isFile();
        } catch {
          resolvedReal = null;
        }
        const inside = isWithinRoot(resolvedReal);
        if (isDir || !inside) links.push({ full, real: resolvedReal, isDir });
        if (!inside) continue;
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
      if (isRunOutput(full, fileReal)) {
        generated.push(rel);
        continue;
      }
      const dsafOutput = classifyDsafGeneratedFile(full, { outDirs });
      if (dsafOutput) {
        generated.push(rel);
        if (!dsafOutput.underRunOutput) generatedUnanalysed.push(rel);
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
  Object.defineProperty(combined, "__links", { value: links, enumerable: false });
  Object.defineProperty(combined, "__generated", { value: generated, enumerable: false });
  Object.defineProperty(combined, "__generatedUnanalysed", { value: generatedUnanalysed, enumerable: false });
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
    // 0 means "no limit", as in --max-file-size 0 (audit-tokens passes 0 for an explicitly unlimited read).
    const limit = typeof maxBytes === "number" && Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : Infinity;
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
      text = decodeSourceBytes(readFileSync(key));
    } catch {
      sizeCache.set(key, null);
      return null;
    }
    if (text === null) {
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

const SUB_SCRIPT_TIMEOUT_MS = 30 * 60 * 1000;

function runSubScript(scriptName, args) {
  const raw = String(process.env.DSAF_RUNTIME_TIMEOUT_MS ?? "").trim(); // validated by assertEnvPolicy; 0 turns it off
  const timeout = raw === "" ? SUB_SCRIPT_TIMEOUT_MS : Math.min(Math.ceil(Number(raw)), Number.MAX_SAFE_INTEGER); // spawnSync takes whole numbers only
  const res = spawnSync(process.execPath, ["--import", `${pathToFileURL(join(SCRIPT_DIR, "lib/parent-watch.mjs")).href}?parent=${process.pid}`, join(SCRIPT_DIR, scriptName), ...args], {
    encoding: "utf8",
    maxBuffer: 50 * 1024 * 1024,
    ...(timeout > 0 ? { timeout, killSignal: "SIGKILL" } : {}), // SIGKILL: a script that hangs may not run its SIGTERM handler
  });
  if (res.error?.code === "ETIMEDOUT") res.error = new Error(`${scriptName} did not finish within ${timeout} ms (DSAF_RUNTIME_TIMEOUT_MS)`);
  return res;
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
 * The persona text that each persona group matches (names: RULE_PERSONA_GROUPS in rule-api.mjs). A rule names its group in its
 * record (`personaGroup` in legacy-rules.mjs, `meta.personaGroup` of a module rule).
 */
export const PERSONA_TEXT_BY_GROUP = new Map([
  ["runtime", /keyboard|focus|screen reader|aria|navigation|onboarding|conformance|mobile|390|responsive|contrast|low-vision|dark|motion/],
  ["tables", /screen reader|aria|conformance|table|dense|international|keyboard|focus|navigation|cognitive|motor/],
  ["language", /screen reader|aria|international|localization|rtl|diacritic|conformance|onboarding|cognitive/],
  ["motion-media", /motion|low-vision|screen reader|aria|conformance|caption|media|resilience|visitor|cognitive/],
  ["zoom", /low-vision|mobile|390|responsive|zoom|screen reader|conformance/],
  ["forms", /keyboard|focus|screen reader|aria|navigation|onboarding|conformance|form|autofill|label|mobile|390|cognitive|motor/],
  ["a11y", /keyboard|focus|screen reader|aria|navigation|onboarding|conformance|cognitive|motor|low-vision|visitor/],
  ["theme-runtime", /contrast|dark|token|conformance|low-vision|theme/],
  ["i18n-text", /international|localization|rtl|diacritic|typography|conformance/],
  ["regression", /maintainer|governance|conformance|consumer|visual|keyboard/],
  ["brand", /contrast|low-vision|dark|token|conformance|theme|governance|maintainer|visual/],
  ["craft", /visual|token|conformance|consumer|contrast|low-vision|typography|governance|maintainer/],
  ["design-md-contract", /maintainer|governance|conformance|motion|rtl|focus|contrast/],
  ["keyboard", /keyboard|focus|screen reader|aria|navigation|onboarding|conformance/],
  ["overflow", /mobile|390|responsive|table|overflow|hybrid/],
  ["rtl", /international|localization|rtl|diacritic|conformance/],
  ["color-token", /contrast|dark|token|conformance|low-vision|theme/],
  ["adoption", /adoption|consumer|conformance|drift|maintainer|governance|token/],
  ["stories", /docs|reference|storybook|maintainer|governance|conformance|adoption|baseline/],
  ["governance", /maintainer|governance|conformance|drift|consumer|compliance|baseline/],
  ["token-drift", /token|conformance|drift|consumer|visual|maintainer|governance/],
  ["motion", /motion|low-vision|keyboard|visitor|resilience/],
]);
const PERSONA_GROUP_BY_RULE = personaGroupsByRuleName();

/** Persona group of a rule id, or null when no rule has that name. */
export function personaGroupOf(ruleId) {
  const rule = String(ruleId || "").toLowerCase();
  // An active project custom rule routes by its own full id (its name may repeat a built-in rule's name).
  const custom = activeCustomRules().find((r) => r.meta.id === rule);
  if (custom) return custom.meta.personaGroup;
  return PERSONA_GROUP_BY_RULE.get(rule.slice(rule.lastIndexOf("/") + 1)) ?? null;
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
  const targetTimeout = parseTargetTimeout(opts.targetTimeout);
  if (targetTimeout !== null) rtArgs.push("--target-timeout", String(targetTimeout));
  if (opts.rootDir) rtArgs.push("--root-dir", opts.rootDir);
  if (opts.config?.path) rtArgs.push("--config", opts.config.path);
  if (rtPath) {
    rtArgs.push("--out", rtPath);
  } else {
    rtArgs.push("--json");
  }
  if (urlVal) rtArgs.push("--", urlVal);
  return rtArgs;
}

export { classifyFindingsByChangedLines } from "./changed-lines.mjs";

function canonicalizeOutputPath(absPath) {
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
}

export function runAuditPipeline(optsArg = {}) {
  assertEnvPolicy();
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
  // Outputs are confined against the audit target, the repository holding it, and process.cwd() so committed symlinks
  // cannot redirect writes outside the checkout even for URL targets or subdirectory scans.
  const outGuardSet = new Set([resolve(target)]);
  const addOutGuardRoot = (d) => {
    if (d) outGuardSet.add(resolve(d));
  };
  addOutGuardRoot(findGitRoot(target));
  addOutGuardRoot(process.cwd());
  addOutGuardRoot(findGitRoot(process.cwd()));
  const outGuardRoots = [...outGuardSet];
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
  parseTargetTimeout(opts.targetTimeout);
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
      const figmaText = decodeSourceBytes(readFileSync(absFigma));
      if (figmaText === null) {
        throw new Error("contains binary or undecodable bytes");
      }
      figmaParsed = JSON.parse(figmaText.replace(/^\uFEFF/, ""));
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
  if (typeof opts.ruleSet === "string" && !opts.ruleSet.trim()) {
    throw new Error("Option '--rule-set' cannot be empty. Omit the flag or pass a version such as 2026.12.");
  }
  const reqRuleSetEarly = opts.ruleSet !== undefined && opts.ruleSet !== null ? parseRuleSet(opts.ruleSet) : null;
  assertFlagsRespectLocks(opts.config, opts);
  const reqMaxBytesEarly = opts.maxFileBytes ?? opts.maxFileSize;
  const unanalysedMode = resolveUnanalysedMode(opts.failOnUnanalysed, opts.config);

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
    const workspaceFiles = walkWorkspace(target, { isRunOutput, outDirs: outDir ? [resolve(outDir), canonicalizeOutputPath(resolve(outDir))] : [] });
    const recon = analyzeDirectory(scopedDir, { precollectedFiles: workspaceFiles, readText, config: opts.config });
    let rootRecon = null;
    if (normScope) {
      try {
        rootRecon = analyzeDirectory(target, { precollectedFiles: workspaceFiles, readText, config: opts.config });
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
    const personaLoaded = opts.onlyFiles ? { source: "", list: [] } : loadOrGeneratePersonas(target, recon); // they label findings, they make none

    if (outDir) {
      writeValidatedOutputFile(join(outDir, "recon.json"), JSON.stringify(recon, null, 2) + "\n", { label: "--out/recon.json", rootDirs: outGuardRoots });
    }

    const hookTarget = scopedDir;
    const reportUnused = Boolean(opts.reportUnusedIgnores || opts.failOnUnusedIgnores);
    const earlyProfile = opts.profile || opts.config?.profile || opts.defaultProfile || "strict";
    // Vendored and generated files: findings reported at Finish unless --gate-vendored / config "gateVendored": true.
    const gateVendored = opts.gateVendored !== undefined && opts.gateVendored !== null ? Boolean(opts.gateVendored) : opts.config?.gateVendored === true;
    const earlyRuleSet = reqRuleSetEarly || parseRuleSet(opts.config?.ruleSet);
    const cfgIgnoredEarly = ignoreMatcher(opts.config || null);
    const cfgDirEarly = opts.config?.path ? dirname(opts.config.path) : target;
    const isCfgIgnoredRelTarget = (fileOrRel) => {
      if (!opts.config?.ignores?.length || !fileOrRel) return false;
      const relCfg = slashPath(relative(cfgDirEarly, resolve(target, String(fileOrRel))));
      return Boolean(relCfg && relCfg !== ".." && !relCfg.startsWith("../") && !isAbsolute(relCfg) && cfgIgnoredEarly(relCfg));
    };
    const subScanIgnored = new Set(workspaceFiles.filter((wf) => isCfgIgnoredRelTarget(wf.abs || wf.full || wf.rel)));
    const subScanFiles = workspaceFiles.filter((wf) => !subScanIgnored.has(wf));
    if (Array.isArray(workspaceFiles.__failed)) subScanFiles.__failed = workspaceFiles.__failed;
    const offFindings = []; // what config "off" removed in the token and adoption scans (the hook lists its own)
    const onOff = (f) => offFindings.push(f);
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
      // The hook phase only detects vendored files; their findings are demoted below, over every scanner's findings.
      gateVendored,
      vendoredDetectOnly: true,
      ...(reqMaxBytesEarly !== undefined && reqMaxBytesEarly !== null ? { maxFileBytes: reqMaxBytesEarly } : {}),
      ...(opts.onlyFiles ? { onlyFiles: opts.onlyFiles } : {}), // the scan of the merge base below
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
        onOff,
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
      onOff,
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
      config: opts.config,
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
    let runtimeExitStatus = null;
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
      runtimeExitStatus = rtRes.status;
      if (rtRes.error) {
        throw Object.assign(new Error(`runtime audit failed: ${rtRes.error.message}`), { exitCode: 3 });
      }
      let rawRt;
      try {
        rawRt = rtPath && existsSync(rtPath) ? readBoundedUtf8(rtPath, 50_000_000, "runtime audit output") : rtRes.stdout;
        if (typeof rawRt === "string") rawRt = rawRt.replace(/^\uFEFF/, "");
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
        // Only an environment without a usable browser: a browser that starts and crashes is a failed check, not a skipped one.
        const missingPlaywright = /Playwright not found|Executable doesn't exist|Chromium distribution '[^']*' is not found|Host system is missing dependencies/i.test(`${rtRes.stderr || ""}\n${rtErrorEnvelope ? rawRt : ""}`);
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
      if (opts.ratchetTolerance !== undefined && opts.ratchetTolerance !== null) diffArgs.push("--ratchet-tolerance", String(opts.ratchetTolerance));
      if (opts.crossOsRatchet) diffArgs.push("--cross-os-ratchet");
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
    const defaultExclusionOf = defaultExclusions(target, { config: opts.config });
    for (const badDir of workspaceFiles.__failed || []) {
      const relStr = slashPath(String(badDir.path || "."));
      if (defaultExclusionOf(relStr, true) || isCfgIgnoredRelTarget(relStr) || isCfgIgnoredRelTarget(`${relStr}/`)) continue; // out of scope anyway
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
    // A file shown to be DSAF output but not under this run's output directory was still not analysed: it is listed in
    // files.skipped (reason `dsaf-output`), so coverage is partial and --fail-on-unanalysed fails on it.
    const generatedUnanalysedInScope = (workspaceFiles.__generatedUnanalysed || [])
      .filter((rel) => !normScope || rel.startsWith(`${normScope}/`))
      .map((rel) => (normScope ? rel.slice(normScope.length + 1) : rel));
    if (generatedUnanalysedInScope.length > 0) {
      const skippedNow = Array.isArray(hookRes.files.skipped) ? hookRes.files.skipped : [];
      const known = new Set(skippedNow.map((x) => x && x.path));
      const added = generatedUnanalysedInScope.filter((rel) => !known.has(rel)).map((rel) => ({ path: rel, reason: "dsaf-output" }));
      hookRes.files.skipped = [...skippedNow, ...added].sort(cmpSkipped).slice(0, 200);
      hookRes.files.skippedCount = (hookRes.files.skippedCount || 0) + added.length;
      hookRes.files.generatedUnanalysedCount = generatedUnanalysedInScope.length;
    }
    // Token and document files that "ignores" covers: the file scan above does not look at them, so it does not list them.
    const alreadyExcluded = new Set(hookRes.leftOut?.excluded);
    const ignoredDocs = [...subScanIgnored]
      .map((wf) => slashPath(relative(scopedDir, wf.abs || wf.full || resolve(target, wf.rel))))
      .filter((rel) => /\.(?:json\w*|mdx?)$/i.test(rel) && !rel.startsWith("../") && !alreadyExcluded.has(rel))
      .sort((a, b) => a.localeCompare(b, "en"));
    if (ignoredDocs.length > 0) {
      hookRes.files.excluded = [...hookRes.files.excluded, ...ignoredDocs].slice(0, 200);
      hookRes.files.excludedCount += ignoredDocs.length;
      hookRes.files.ignoredCount = (hookRes.files.ignoredCount || 0) + ignoredDocs.length;
    }
    // files.excluded, .skipped, .failed and .generated list the first 200; here every file that this run did not judge.
    const byPath = (...lists) => [...new Map(lists.flatMap((l) => l || []).map((x) => [typeof x === "string" ? x : x.path, x])).values()];
    const moreLeftOut = { excluded: ignoredDocs, generated: generatedInScope, skipped: generatedUnanalysedInScope.map((path) => ({ path, reason: "dsaf-output" })) };
    const allFiles = { ...hookRes.files };
    for (const k of ["excluded", "skipped", "failed", "generated"]) if (allFiles[k]) allFiles[k] = byPath(allFiles[k], hookRes.leftOut?.[k], moreLeftOut[k]);
    textCacheHandle.clear();
    workspaceFiles.length = 0;
    const relScopedFile = (f) => {
      const s = String(f || "");
      if (!s) return "";
      const abs = isAbsolute(s) ? s : resolve(hookTarget, s);
      return slashPath(relative(target, abs));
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

    const hookOnly = new Set(); // findings of the per-file rules that no other phase has reported
    for (const hf of hookActive) {
      if (hf.ruleId === "dsaf/unused-ignore" && tokenHandledLocs.has(`${hf.file}:${hf.line}:${hf.targetRuleId || ""}`)) {
        continue;
      }
      const key = dedupKey(hf);
      const rem = tokenKeyCounts.get(key) || 0;
      if (rem > 0) {
        tokenKeyCounts.set(key, rem - 1);
        // A7: a token finding without a column takes that of the hook finding it shadows. Same key, same order on the line.
        const twin = tokenByKey.get(key)[tokenByKey.get(key).length - rem];
        if (hf.column !== undefined && twin.column === undefined) twin.column = hf.column;
        continue;
      }
      rawFindings.push(hf);
      hookOnly.add(hf);
    }

    const waivedFindings = []; // every waived finding once, as the counts below
    let waivedFloor = 0;
    const isFloor = (f) => String(f?.tier || "").toLowerCase() === "floor";
    const floorWaivedKeys = new Set();
    const tokenWaivedCounts = new Map();
    for (const w of tokenWaived) {
      if (isCfgIgnoredRelTarget(w.file)) continue;
      const k = `${w.file}:${w.line}:${w.ruleId}`;
      if (isFloor(w)) floorWaivedKeys.add(k);
      tokenWaivedCounts.set(k, (tokenWaivedCounts.get(k) || 0) + 1);
    }
    const hookWaivedCounts = new Map();
    for (const w of hookWaived) {
      const k = `${w.file}:${w.line}:${w.ruleId}`;
      if (isFloor(w)) floorWaivedKeys.add(k);
      hookWaivedCounts.set(k, (hookWaivedCounts.get(k) || 0) + 1);
    }
    let waivedTotal = 0;
    const waivedKeys = new Map();
    for (const k of new Set([...tokenWaivedCounts.keys(), ...hookWaivedCounts.keys()])) {
      const [nToken, nHook] = [tokenWaivedCounts.get(k) || 0, hookWaivedCounts.get(k) || 0];
      const n = Math.max(nToken, nHook);
      waivedTotal += n;
      waivedKeys.set(k, nToken > nHook); // the scanner that saw more of them; the hook knows the column
      if (floorWaivedKeys.has(k)) waivedFloor += n;
    }
    for (const [list, isToken] of [[hookWaived, false], [tokenWaived, true]]) {
      for (const w of list) if (waivedKeys.get(`${w.file}:${w.line}:${w.ruleId}`) === isToken) waivedFindings.push(w);
    }
    if (adoption) {
      const mapAdoptionFile = (f) => (f === (normScope || ".") ? f : relScopedFile(f) || f || ".");
      const adoptionWaived = (adoption.waivedFindings || []).filter((w) => !isCfgIgnoredRelTarget(w?.file ? mapAdoptionFile(w.file) : ""));
      waivedTotal += adoptionWaived.length;
      waivedFindings.push(...adoptionWaived.map((w) => ({ ...w, file: mapAdoptionFile(w.file) })));
      waivedFloor += adoptionWaived.filter(isFloor).length;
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
    let runtimeNeedsReview = [];
    const runtimePages = []; // the pages the browser opened, as their findings name them
    // `allPassed: false` that only says "a target was not analysed" is coverage (exit 3 below), not a failed check:
    // no page failed, no Floor finding, no failed wiring or screenshot diff.
    const runtimeFailedOnlyByUnanalysed = Boolean(
      runtime &&
        runtime.allPassed === false &&
        Array.isArray(runtime.unanalysedTargets) &&
        runtime.unanalysedTargets.some((u) => u && typeof u === "object") &&
        (runtime.files || []).every((rf) => rf && rf.passed) &&
        !(runtime.findings || []).some((f) => f && f.tier === "floor") &&
        !(runtime.wiringDiff && runtime.wiringDiff.passed === false) &&
        !(runtime.screenshotDiff && runtime.screenshotDiff.passed === false)
    );
    if (runtime) {
      const rtFileByLabel = new Map();
      for (const rf of runtime.files || []) {
        let rtFile = rf.file || "runtime";
        if (rf.sourcePath) {
          const relSrc = slashPath(relative(target, rf.sourcePath));
          if (relSrc === "") rtFile = ".";
          else if (relSrc !== ".." && !relSrc.startsWith("../") && !isAbsolute(relSrc)) rtFile = relSrc;
        }
        if (rf.file) rtFileByLabel.set(rf.file, rtFile);
        runtimePages.push(rtFile);
      }
      if (Array.isArray(runtime.needsReview)) runtimeNeedsReview = runtime.needsReview.map((n) => (rtFileByLabel.has(n?.file) ? { ...n, file: rtFileByLabel.get(n.file) } : n));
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
      if (!runtime.allPassed && !runtimeFailedOnlyByUnanalysed) {
        for (const rf of runtime.files || []) {
          if (rf.passed) continue;
          const rtFile = rtFileByLabel.get(rf.file) || rf.file || "runtime";
          if (floorFilesCovered.has(rf.file) || floorFilesCovered.has(rtFile)) continue;
          const failF = {
            ruleId: "dsaf/runtime-check-failed",
            tier: "floor",
            severity: "error",
            engine: "dsaf",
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
      const count = Number(/(\d+) unresolved regression/.exec(regMsg)?.[1]); // the comparison is a run of its own
      let regFile = "audit-diff.md";
      if (regressionDiff.reportFile) {
        const relReg = slashPath(relative(target, regressionDiff.reportFile));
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
        ...(count > 0 ? { defectCount: count } : {}),
        message: regMsg ? regMsg.slice(0, 240) : "Scorecard regression detected against baseline.",
      });
    }
    const dmRel = designMdReport ? slashPath(relative(target, resolvedDesignMdPath)) : "";
    const dmFileDisplay = dmRel && dmRel !== ".." && !dmRel.startsWith("../") && !isAbsolute(dmRel) ? dmRel : designMdReport?.file;
    if (designMdReport) {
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

    const phaseKey = (f) => `${f.ruleId}\0${f.file}\0${f.line}`;
    const otherPhaseKeys = changedLineMap ? new Set(rawFindings.filter((f) => !hookOnly.has(f)).map(phaseKey)) : null;

    // ponytail: library default "strict" (every Floor rule plus axe best-practice rules); the CLI passes --profile (default wcag22-aa).
    const cfg = opts.config || null;
    const gateProfile = opts.profile || cfg?.profile || opts.defaultProfile || "strict";
    const cfgIgnored = ignoreMatcher(cfg);
    const cfgDir = cfg?.path ? dirname(cfg.path) : target;
    // What config "off" removed. Two scanners can report one finding: count it once, by the key the merge above uses.
    const offKeys = new Set([...offFindings, ...hookRes.offFindings].map((f) => dedupKey({ ...f, file: relScopedFile(f.file) || f.file })));
    let profiled = applyConfigRules(
      applyGateProfile(rawFindings, gateProfile, { ruleSet: earlyRuleSet, config: cfg }),
      cfg,
      (f) => offKeys.add(dedupKey(f))
    ).filter((f) => {
      if (!f.file || !cfg?.ignores?.length) return true;
      const relCfg = slashPath(relative(cfgDir, resolve(target, String(f.file))));
      return !(relCfg && relCfg !== ".." && !relCfg.startsWith("../") && !isAbsolute(relCfg) && cfgIgnored(relCfg));
    });
    // Vendored and generated files (found by the hook phase, keyed relative to the scanned directory): every scanner's
    // findings in them move to Finish after the profile and config levels; --changed-lines keeps a changed file that
    // had no marker at the merge base gating, and a locked config setting holds the findings it covers. The files are
    // listed in files.vendored.
    const vendored = new Map();
    for (const [rel, entry] of hookRes.vendoredFiles || []) {
      const key = relScopedFile(rel);
      vendored.set(key, { ...entry, path: key });
    }
    if (changedLineMap) markVendoredInDiff(vendored, changedLineMap);
    const vendoredDemotion = applyVendoredDemotion(profiled, vendored, { config: cfg });
    profiled = vendoredDemotion.findings;
    Object.assign(hookRes.files, vendoredFilesSection(vendored, vendoredDemotion.moved));
    // Story and example files (ci-report.mjs fileKindOf): every scanner's Reflex findings in them one level lower (Floor
    // too only with config lowerStoryFloor), after the profile, config and vendored levels and before central waivers.
    const fileKindDemotion = applyFileKindDemotion(profiled, { config: cfg });
    profiled = fileKindDemotion.findings;
    Object.assign(hookRes.files, fileKindFilesSection(fileKindDemotion));
    // D5: central .dsaf/waivers.json over the merged findings of every scanner (final tiers, after profile and config).
    const waiverOptions = {
      allowFloorWaivers: Boolean(cfg?.allowFloorWaivers),
      profile: gateProfile,
      ruleSet: earlyRuleSet || null,
      config: cfg,
      reportRoot: target,
      absPath: (f) => resolve(target, String(f.file || "")),
    };
    const centralWaivers = applyCentralWaivers(profiled, opts.waivers || null, waiverOptions);
    waivedTotal += centralWaivers.waived.length;
    waivedFindings.push(...centralWaivers.waived);
    waivedFloor += centralWaivers.waived.filter(isFloor).length;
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

    // For another run in this one.
    const sameOptions = {
      target,
      config: cfg,
      profile: opts.profile,
      defaultProfile: opts.defaultProfile,
      ruleSet: opts.ruleSet,
      maxFileBytes: opts.maxFileBytes,
      maxFileSize: opts.maxFileSize,
      gateVendored: opts.gateVendored,
      reportUnusedIgnores: reportUnused,
      includeDemos: opts.includeDemos,
      rtl: opts.rtl,
    };
    let mergeBase = null;
    // --changed-lines: mark every finding; only "pre-existing" ones are left out of the gate below.
    if (changedLineMap) {
      const rtKey = (f) => `${f.ruleId}\0${f.file || ""}\0${f.line || 0}\0${f.message || ""}`;
      const rtKeys = new Set(rtRawFindings.map(rtKey));
      classifyFindingsByChangedLines(rawFindingsWithPersonas, changedLineMap, target, {
        isProjectFinding: (f) => rtKeys.has(rtKey(f)),
      });
      mergeBase = confirmPreExisting(changedLineMap, target, [rawFindingsWithPersonas], ({ files, was, wanted }) => {
        const dsCss = normalizedDsCss.flatMap((p) => p.split(",")).map((p) => was(p) || was(resolve(scopedDir, p.trim()))).filter(Boolean);
        const dir = files.every((name) => isSameOrUnder(scopedDir, resolve(target, name))) ? scopedDir : target; // a file moved into --scope
        // Most findings come from the per-file rules alone. Then the phases that read the whole repository stay out of it.
        // (An unused ignore is reported when no phase uses it, so it needs them all.)
        if (!wanted.some((f) => f.ruleId === "dsaf/unused-ignore" || otherPhaseKeys.has(phaseKey(f)))) {
          const { precollectedFiles: _walk, readText: _cache, ...options } = hookOptions;
          const old = checkTarget(dir, { ...options, dsCss, onlyFiles: files, jobs: 1, cacheDir: null, vendoredDetectOnly: false });
          const fromTarget = (list) => list.map((x) => ({ ...x, ...(x.file ? { file: slashPath(relative(target, resolve(dir, String(x.file)))) } : { path: slashPath(relative(target, resolve(dir, String(x.path)))) }) }));
          return Object.assign([fromTarget(old.active)], { waived: fromTarget(old.waived), files: Object.fromEntries(["failed", "skipped", "excluded", "generated"].map((kind) => [kind, fromTarget(old.files?.[kind] ?? [])])) });
        }
        const designMdPath = opts.designMdPath && was(resolvedDesignMdPath); // the file, also when the option names its directory
        const old = runAuditPipeline({
          ...sameOptions,
          jobs: 1,
          dsCss,
          ...(designMdPath ? { designMdPath } : {}),
          ...(dir === target ? {} : { scope: normScope }),
          onlyFiles: files,
        });
        return Object.assign([old.ciFindings], { waived: old.waivedFindings, files: old.files });
      }, findingBaselineDoc ? { waived: waivedFindings, scope: normScope, baseline: resolve(opts.findingBaselinePath) } : {});
      // The scan of the merge base does not read central waivers. Those of now count there too.
      if (mergeBase && opts.waivers) {
        const { active, waived } = mergeBase.view(() => applyCentralWaivers(mergeBase.findings, opts.waivers, waiverOptions));
        const isActive = new Set(active);
        mergeBase.findings = mergeBase.findings.filter((f) => isActive.has(f));
        mergeBase.waived.push(...waived);
      }
    }
    const isGating = (f) => f.scope !== "pre-existing";

    const saysItRan = { optionalChecks: [...(reportUnused ? ["report-unused-ignores"] : []), ...(opts.rtl ? ["rtl"] : [])] };
    let findingBaselineDiff = null;
    let effectiveFindings = rawFindingsWithPersonas;
    if (findingBaselineDoc) {
      const run = {
        schema: "dsaf-audit/1",
        files: allFiles,
        waivedFindings,
        scope: normScope,
        ...saysItRan,
        config: cfg && policyEffect(cfg),
        designMd: designMdReport && { file: dmFileDisplay },
        runtime: runtime && { pages: runtimePages, options: runtime.options, needsReview: runtimeNeedsReview },
        regressionDiff,
        findingBaselineDiff: true,
        changedLines: Boolean(changedLineMap),
        waivers: opts.waivers,
        tokens: { leftOut: tokens.leftOut },
        recon: { recommendedMode: recon.recommendedMode, projectMode: rootRecon?.recommendedMode },
        adoption: { storyCoverageApplicable: Boolean(adoption.storyCoverage?.applicable) },
        ciFindings: rawFindingsWithPersonas,
      };
      const compare = (run, warnMismatch, whole) =>
        diffFindingsAgainstBaseline(run.ciFindings, findingBaselineDoc, {
          repoRoot: target,
          baselinePath: opts.findingBaselinePath,
          whole,
          crossOsRatchet: Boolean(opts.crossOsRatchet),
          profile: gateProfile,
          ruleSet: opts.ruleSet || cfg?.ruleSet,
          run,
          warnMismatch,
          base: mergeBase,
        });
      let bDiff = compare(run);
      // A new finding that can come from what --scope leaves out, such as a use of a token in another package, or an entry that
      // can have left the scope: the project decides.
      if (normScope && needsWholeRun(bDiff)) {
        const { changedLines, waivers, dsCss, jobs } = opts;
        const whole = runAuditPipeline({ ...sameOptions, changedLines, waivers, dsCss, jobs, maxFindingsInSummary: 0 });
        bDiff = compare(withoutOverruled(run, whole, target), false, whole);
      }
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
        ...(bDiff.notJudgedCount ? { notJudgedCount: bDiff.notJudgedCount } : {}),
        ...(bDiff.waivedCount ? { waivedCount: bDiff.waivedCount } : {}),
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
        const fbRel = slashPath(relative(target, resolve(opts.findingBaselinePath)));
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
            { ruleSet: earlyRuleSet, config: cfg }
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

    // --changed-lines: a policy file changed by the same diff is always reported, first, so no cut list drops it.
    const policyChanges = changedLineMap
      ? policyChangeFindings(changedLineMap, target, { config: cfg, paths: [opts.waivers?.path, opts.findingBaselinePath] })
      : [];
    for (const f of policyChanges) f.personaIds = []; // for the reviewer, not a persona's experience of the page
    if (policyChanges.length > 0) effectiveFindings = [...policyChanges, ...effectiveFindings];

    const effFailOn = opts.failOn !== undefined && opts.failOn !== null ? assertFailOn(String(opts.failOn)) : "floor";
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
      const rtUnstructuredFail = runtime.allPassed === false && !runtimeFailedOnlyByUnanalysed && rtRawFindings.length === 0 && effFailOn !== "none";
      runtimePassed = !rtBlocking && !rtUnstructuredFail;
    }
    const regressionGatePassed =
      !regressionDiff ||
      regressionPassed ||
      !effectiveFindings.some((f) => f.ruleId === "dsaf/regression-detected" && blocksByFailOn(f.tier));

    // --changed-lines: pre-existing findings stay in every output but are left out of the gate counts.
    const gatingFindings = changedLineMap ? effectiveFindings.filter(isGating) : effectiveFindings;
    const changedLines = changedLineMap ? summarizeChangedLines(effectiveFindings, changedLineMap) : null;
    const ciGate = {
      floor: gatingFindings.filter((f) => f.tier === "floor").length,
      reflex: gatingFindings.filter((f) => f.tier === "reflex").length,
      finish: gatingFindings.filter((f) => f.tier === "finish").length,
      waived: waivedTotal,
      ...(waivedFloor > 0 ? { waivedFloor } : {}),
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
          // On a pull request GITHUB_REF_NAME is "<number>/merge"; GITHUB_BASE_REF is the branch it would merge into.
          [process.env.GITHUB_REF_NAME, process.env.GITHUB_BASE_REF].some((ref) => /^(?:main|master|release\/.+)$/i.test(String(ref || "")));
    // A runtime target that could not be loaded (audit-runtime exit 3 with its report, `unanalysedTargets`) makes the
    // whole run incomplete. Every report is still written.
    const runtimeUnanalysed = runtime && Array.isArray(runtime.unanalysedTargets) ? runtime.unanalysedTargets.filter((u) => u && typeof u === "object") : [];
    const runtimeCoverageStatus = runtime
      ? runtimeUnanalysed.length > 0 || runtime.coverageStatus === "incomplete" || runtimeExitStatus === 3
        ? "incomplete"
        : typeof runtime.coverageStatus === "string"
        ? runtime.coverageStatus
        : null
      : null;
    const ciVerdict = computeCiVerdict({
      floorCount: ciGate.floor,
      reflexCount: ciGate.reflex,
      finishCount: ciGate.finish,
      skippedChecks,
      isProtectedBranch,
      failOnSoftSkip: Boolean(opts.failOnSoftSkip),
      files: hookRes.files,
      failOnUnanalysed: unanalysedMode,
      failOn: effFailOn,
      runtimeIncomplete: runtimeCoverageStatus === "incomplete",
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
        JSON.stringify(formatSarif(effectiveFindings, { toolVersion: CI_REPORT_VERSION, repoRoot: target, maxResults: opts.sarifMaxResults, notices: gateNotices(ciVerdict, { files: hookRes.files, unanalysedTargets: runtimeUnanalysed }), exitCode: ciVerdict.exitCode }), null, 2) + "\n",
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

    const summary = {
      schema: "dsaf-audit/1",
      engine_version: PIPELINE_VERSION,
      generated: deterministicNowIso(),
      dataTier: "tier_0_readonly",
      target,
      ...(normScope ? { scope: normScope } : {}),
      passed: ciVerdict.passed,
      ciGate,
      ciVerdict,
      profile: gateProfile,
      ...(earlyRuleSet ? { ruleSet: earlyRuleSet.join(".") } : {}),
      ...(opts.waivers ? { waivers: { ...centralWaivers.summary, waived: waivedTotal, findings: centralWaivers.waived } } : {}),
      ...(cfg ? { config: { path: portableConfigPath(cfg.path, target), hash: cfg.hash || "inline", ...policyEffect(cfg, offKeys.size) } } : {}),
      // Where the waived findings are, for a comparison with a baseline ("waivers.findings" has the reasons of central ones).
      ...(waivedFindings.length > 0 ? { waivedFindings: waivedFindings.map(whereOf) } : {}),
      ...saysItRan,
      files: opts.maxFindingsInSummary === 0 ? allFiles : hookRes.files,
      unknownValues: hookRes.unknownValues,
      recon: {
        recommendedMode: recon.recommendedMode,
        ...(rootRecon ? { projectMode: rootRecon.recommendedMode } : {}),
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
        // What the token scan did not read, for a comparison with a baseline.
        leftOutCount: tokens.leftOut.length,
        ...(opts.maxFindingsInSummary === 0 || tokens.leftOut.length <= 200 ? { leftOut: tokens.leftOut } : {}),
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
            pages: runtimePages,
            ...(runtime.options ? { options: runtime.options } : {}),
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
            ...(runtimeCoverageStatus ? { coverageStatus: runtimeCoverageStatus } : {}),
            unanalysedTargets: runtimeUnanalysed,
            needsReview: runtimeNeedsReview,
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
            file: dmFileDisplay,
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
      else writeValidatedOutputFile(r.abs, renderReportFile(r.kind, r.abs, summary, effectiveFindings, target, { failOn: effFailOn }), { label: r.label, rootDirs: outGuardRoots });
    }
    if (outDir) {
      writeValidatedOutputFile(join(outDir, "audit-summary.json"), JSON.stringify(capSummaryFindings(summary, opts.maxFindingsInSummary), null, 2) + "\n", { label: "--out/audit-summary.json", rootDirs: outGuardRoots });
      writeValidatedOutputFile(join(outDir, "audit-summary.md"), renderAuditMarkdown(summary), { label: "--out/audit-summary.md", rootDirs: outGuardRoots });
    }
    if (absHtml) {
      const htmlBaseDirs = outDir ? [outDir, target] : [target, process.cwd()];
      writeValidatedOutputFile(
        absHtml,
        renderHtmlReport(summary, {
          previewHref: opts.previewHref,
          inlineScreenshots: Boolean(opts.inlineScreenshots),
          baseDir: outDir || target,
          baseDirs: htmlBaseDirs,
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
  writeFileAtomicSafe(
    absPath,
    (fd) => {
      for (let i = 0; i < findings.length; i += 1000) {
        const buf = Buffer.from(findings.slice(i, i + 1000).map((f) => JSON.stringify(f) + "\n").join(""), "utf8");
        let off = 0;
        while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
      }
    },
    {
      label: "--findings-ndjson",
      assertPathFn: (dest) => assertWritableOutputFile(dest, "--findings-ndjson", opts),
    }
  );
}

/** What identifies a finding: its rule and its place. */
const whereOf = (f) => Object.fromEntries(["ruleId", "tier", "file", "line", "column", "message", "engine", "selector", "url", "route", "storyId", "component", "pattern", "kind", "tell", "dimension", "category", "label", "visibleLabel", "accessibleName"].filter((k) => f[k] !== undefined && f[k] !== null).map((k) => [k, f[k]]));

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
  const waivedFindings = capLists(summary?.waivedFindings, "waivedFindings");
  const hasLists = Object.keys(lists).length > 0;
  if (total <= limit && !hasLists) return summary;
  return {
    ...summary,
    ...(hasLists ? { adoption, tokens, ...(waivedFindings ? { waivedFindings } : {}) } : {}),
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
  const status = verdictLabel(summary.ciVerdict, summary.passed);
  const complianceStr = d.tokenCompliancePct == null ? "N/A" : `${d.tokenCompliancePct}%`;
  const adoptPart =
    summary.adoption?.componentAdoptionPct != null ? ` · Adoption: ${summary.adoption.componentAdoptionPct}%` : "";
  const diffPart = summary.diffClassification?.bucket
    ? ` · Diff: ${summary.diffClassification.bucket} (${summary.diffClassification.score})`
    : "";
  const basePart = summary.findingBaselineDiff
    ? ` · Baseline: ${summary.findingBaselineDiff.newCount} new / ${summary.findingBaselineDiff.baselinedCount} baselined (${summary.findingBaselineDiff.baselinedByTier?.floor ?? 0} Floor) / ${summary.findingBaselineDiff.movedCount ?? 0} moved / ${summary.findingBaselineDiff.resolvedCount} resolved${baselineRestText(summary.findingBaselineDiff, " / ")}`
    : "";
  const lines = [
    `DSAF Check (${status}) — Mode ${r.recommendedMode || "P"} (${r.surfaceMode || "persuade"}) · Compliance: ${complianceStr}${adoptPart}${diffPart}${basePart}`,
    `Floor blockers: ${cg.floor} · Reflex warnings: ${cg.reflex} · Personas checked: ${summary.personas?.count ?? 0}`,
  ];
  if (summary.findingBaselineDiff?.notice) lines.push(`Baseline: ${summary.findingBaselineDiff.notice}`);
  if (policyLine(summary)) lines.push(`Policy: ${policyLine(summary)}`);
  if (changedPolicyFiles(summary).length > 0) lines.push(`Policy changed in this diff: ${changedPolicyFiles(summary).join(", ")} — review it: it decides what this gate reports`);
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
      `Files: ${cov.analysed} analysed · ${cov.skippedCount} skipped · ${cov.failedCount} failed · ${formatExcluded(cov)}` +
        (cov.generatedCount > 0
          ? ` · ${cov.generatedCount} DSAF report file${cov.generatedCount === 1 ? "" : "s"} ignored` +
            (cov.generatedUnanalysedCount > 0 ? ` (${cov.generatedUnanalysedCount} outside this run's output, counted as not analysed)` : "")
          : "") +
        (cov.analysed === 0 ? " — NO UI FILES WERE ANALYSED; this is not a pass on your code" : "")
    );
    for (const x of notAnalysed.slice(0, 5)) lines.push(`  - not analysed: ${x.path} (${x.reason})`);
    if (notAnalysed.length > 5) lines.push(`  - … ${notAnalysed.length - 5} more in --json files`);
    for (const line of unanalysedWayOut(cov, unanalysedModeOf(summary))) lines.push(`  ${line}`);
    // Vendored and generated files: one line, so moving their findings to Finish is never silent.
    if (cov.vendoredCount > 0) lines.push(formatVendoredSummary(cov));
    if (formatFileKindSummary(cov)) lines.push(formatFileKindSummary(cov));
  }
  const rtUnanalysed = summary.runtime?.unanalysedTargets || [];
  if (rtUnanalysed.length > 0) {
    lines.push(`Runtime: ${rtUnanalysed.length} target(s) not analysed, so the run is incomplete (exit 3)`);
    for (const u of rtUnanalysed.slice(0, 5)) lines.push(`  - not analysed: ${String(u.target ?? "")} (${String(u.reason ?? "")})`);
    if (rtUnanalysed.length > 5) lines.push(`  - … ${rtUnanalysed.length - 5} more in --json runtime.unanalysedTargets`);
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
  // config. For rules whose findings tell their own fixable form (a
  // focus-outline-keyboard-only Tailwind ring token versus a CSS `:focus` rule; a color is only listed without --rule), the finding-level predicate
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

/** The one line that says what the project's policy took out of this result, or null when it took out nothing. */
function policyLine(summary) {
  const c = summary.config || {};
  const waived = summary.ciGate?.waived || 0;
  const parts = [
    c.rulesOff && `${c.rulesOff.length} rule(s) off (${c.rulesOff.slice(0, 5).join(", ")}${c.rulesOff.length > 5 ? ", …" : ""}; ${c.offFindingsCount} finding(s) removed)`,
    c.ignoreGlobs && `${c.ignoreGlobs} ignore glob(s) (${summary.files?.ignoredCount || 0} path(s) left out)`,
    waived > 0 && `${waived} finding(s) waived (${summary.ciGate.waivedFloor || 0} Floor)`,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** Paths of the policy files that the diff of a --changed-lines run touches (dsaf/policy-changed). */
const changedPolicyFiles = (summary) => (summary.ciFindings || []).filter((f) => f.ruleId === "dsaf/policy-changed").map((f) => f.file);

/** The mode unanalysedWayOut takes: false when the run accepts unanalysed files (--no-fail-on-unanalysed). */
const unanalysedModeOf = (summary) => (summary.ciVerdict?.unanalysedPolicy === "off" ? false : undefined);

/** Markdown bullets for the files the run did not judge, and the way out; none when every file in scope was analysed. */
function unanalysedMarkdown(summary) {
  const cov = summary.files;
  if (!cov) return [];
  const listed = [...(cov.failed || []), ...(cov.skipped || [])];
  const total = (cov.failedCount || 0) + (cov.skippedCount || 0);
  if (total === 0) return cov.analysed === 0 ? ["- **Files:** no UI file was analysed; this is not a pass on your code."] : [];
  const shown = listed.slice(0, 10);
  return [
    `- **Files not analysed:** ${total} (${cov.analysed} analysed, ${cov.skippedCount || 0} skipped, ${cov.failedCount || 0} failed)`,
    ...shown.map((x) => `  - ${formatMdCodeSpan(String(x.path ?? ""), false)} (${escMdInline(String(x.reason ?? ""))})`),
    ...(total > shown.length ? [`  - and ${total - shown.length} more; \`files\` in audit-summary.json lists them`] : []),
    ...unanalysedWayOut(cov, unanalysedModeOf(summary)).map((line) => `- **Way out:** ${escMdInline(line)}`),
  ];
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
    `- **Pipeline Status:** ${verdictLabel(summary.ciVerdict, summary.passed)}`,
    ...(summary.runtime?.unanalysedTargets?.length > 0
      ? [`- **Runtime targets not analysed:** ${summary.runtime.unanalysedTargets.map((u) => `${formatMdCodeSpan(String(u.target ?? ""), false)} (${escMdInline(String(u.reason ?? ""))})`).join(", ")}`]
      : []),
    ...unanalysedMarkdown(summary),
    ...(summary.unknownValues?.count > 0 ? [`- **Unknown values:** ${formatUnknownValues(summary.unknownValues)}`] : []),
    `- **CI Gate & Waivers:** Floor=${cg.floor} · Reflex=${cg.reflex} · Finish=${cg.finish} · Waived=${cg.waived} (expired waivers=${cg.waiversExpired ?? 0}, expiring within 30 days=${cg.waiversExpiringSoon ?? 0}) · Unused Ignores=${cg.unusedIgnores}`,
    ...(policyLine(summary) ? [`- **Policy:** ${escMdInline(policyLine(summary))}`] : []),
    ...(changedPolicyFiles(summary).length > 0
      ? [`- **Policy changed in this diff:** ${changedPolicyFiles(summary).map((p) => formatMdCodeSpan(p, false)).join(", ")}. Review it: it decides what this gate reports.`]
      : []),
    ...(summary.files?.vendoredCount > 0 ? [`- **Vendored files:** ${escMdInline(formatVendoredSummary(summary.files).replace(/^Vendored: /, ""))}`] : []),
    ...(formatFileKindSummary(summary.files) ? [`- **Story and example files:** ${escMdInline(formatFileKindSummary(summary.files).replace(/^Story and example files: /, ""))}`] : []),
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
      `- **Summary:** New=${fb.newCount} · Baselined=${fb.baselinedCount} (Floor=${fb.baselinedByTier?.floor ?? 0} · Reflex=${fb.baselinedByTier?.reflex ?? 0} · Finish=${fb.baselinedByTier?.finish ?? 0}) · Moved=${fb.movedCount ?? 0} · Resolved=${fb.resolvedCount}${fb.notJudgedCount > 0 ? ` · Not judged=${fb.notJudgedCount}` : ""}${fb.waivedCount > 0 ? ` · Waived=${fb.waivedCount}` : ""} (scope=${fb.scopeNew ? "new" : "all"})`,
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

// The self-test suite lives in audit-pipeline-selftest.mjs and is loaded only for --self-test, so normal audit and check runs never parse it.
async function runSelfTest() {
  let selfTest;
  try {
    selfTest = await import("./audit-pipeline-selftest.mjs");
  } catch (err) {
    if (err?.code !== "ERR_MODULE_NOT_FOUND" || !String(err.message).includes("audit-pipeline-selftest.mjs")) throw err;
    console.error("ERROR: dsaf audit --self-test needs audit-pipeline-selftest.mjs, and the self-test suites are not part of the published package. Run them from a repository checkout of cyberskill-official/dsaf.");
    return 2;
  }
  return selfTest.runSelfTest({
    PIPELINE_MODULE_URL: import.meta.url,
    buildRuntimeArgs,
    capSummaryFindings,
    mapFindingToPersonas,
    PERSONA_TEXT_BY_GROUP,
    personaGroupOf,
    PIPELINE_VERSION,
    renderAuditMarkdown,
    renderCheckSummary,
    resolveAccentBudget,
    runAuditPipeline,
    SCRIPT_DIR,
  });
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
  "target-timeout": { type: "string" },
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
  "no-fail-on-unanalysed": { type: "boolean", default: false },
  "gate-vendored": { type: "boolean", default: false },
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
      "Usage: node skill/scripts/audit-pipeline.mjs <target> [--url <url>] [--routes /,/about] [--cdp <port|url>] [--target <match>] [--browser chromium|firefox|webkit] [--brand <DESIGN.md>] [--mask <selectors>] [--lighthouse] [--zero-js] [--focus-aaa] [--reflow-400] [--max-accent-area 0.10] [--target-timeout <seconds>] [--annotate-failures] [--inline-screenshots] [--extended-viewports] [--no-hide-overlays] [--figma <vars.json>] [--design-md <file>] [--code-connect <dir>] [--prefix <str>] [--storybook <url|index.json>] [--baseline <a.json> --current <b.json>] [--finding-baseline <baseline.json>] [--scope-new|--scope new] [--fail-on-new] [--allow-soft-skip] [--fail-on-soft-skip] [--fail-on-unanalysed | --no-fail-on-unanalysed] [--gate-vendored] [--profile wcag22-aa|wcag21-aa|design-system|strict] [--rule-set <version>] [--max-file-size <bytes>] [--config <file>] [--cross-os-ratchet] [--ratchet-tolerance <n>] [--changed <baseRef>] [--changed-lines <git-ref>] [--axe <path>] [--executable-path <path>] [--theme-toggle <sel>] [--ds-css <path>] [--include-demos] [--rtl] [--scope <subdir>] [--sarif <file>] [--junit <file>] [--gitlab-codequality <file>] [--metrics <file>] [--wcag-summary <file.json|file.md>] [--html <report.html> [--preview-href <href>]] [--compact] [--json] [--github] [--report-unused-ignores] [--fail-on-unused-ignores] [--out <dir>] [--format markdown|json|sarif|dense] [--fail-on floor|reflex|finish|none] [--sarif-max-results <n>] [--findings-ndjson <file>] [--max-findings-in-summary <n>] [--jobs <n|auto>] [--cache | --cache-dir <dir>] [--self-test] [--help]\n" +
        "--findings-ndjson writes every finding, one JSON object per line. JSON summaries (--json, --out) list the first 1000 findings (Floor first) and add `truncated: {total, included}` beyond that; --max-findings-in-summary <n> moves the cap, 0 disables it.\n" +
        "--changed-lines <git-ref> gates only findings that the changes since the merge base of <git-ref> and HEAD touch or cause, deletions included (working tree and untracked files included); findings the merge base had too stay in every output as scope \"pre-existing\" and do not fail the run.\n" +
        "--jobs <n|auto> scans files in n worker threads (auto = one per 200 files, at most 4 and at most cores - 1; default 1); findings are identical to the sequential run.\n" +
        EXIT_CODES_HELP + " (--fail-on-new, --fail-on-soft-skip, --fail-on-unanalysed and --fail-on-unused-ignores add their own exit-1 conditions; default --fail-on floor)"
    ));
    process.exit(0);
  }
  if (values["self-test"]) {
    // The suite is loaded on demand, so it settles asynchronously; a failure goes to the same handler as a
    // synchronous error thrown by main(). main() itself stays synchronous so its callers' try/catch keeps working.
    runSelfTest().then((code) => process.exit(code), exitOnCliError);
    return undefined;
  }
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
    console.error(`Error: conflicting output format flags (${selectedOutputs.map((s) => escCtl(s)).join(", ")}). Choose only one stdout format.`);
    process.exit(2);
  }
  const cleanFormat = String(values.format ?? "markdown").toLowerCase();
  if (!["markdown", "json", "sarif", "dense"].includes(cleanFormat)) {
    console.error(`Unsupported --format '${escCtl(values.format)}'. Expected markdown|json|sarif|dense.`);
    process.exit(2);
  }
  const format = values.json ? "json" : cleanFormat;

  if (positionals.length > 1) {
    console.error(`Error: unexpected extra positional argument '${escCtl(positionals[1])}'. Pass a single <target> directory.`);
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
      console.error(`Error: invalid value '${escCtl(val)}' for ${flagName} (looks like a CLI flag; provide an explicit value instead).`);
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
    ["target-timeout", "--target-timeout"],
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
      console.error(`Error: invalid --ratchet-tolerance '${escCtl(values["ratchet-tolerance"])}'. Expected non-negative number.`);
      process.exit(2);
    }
  }
  if (values["max-accent-area"] !== undefined) {
    const maNum = Number(values["max-accent-area"]);
    if (!Number.isFinite(maNum) || maNum <= 0 || maNum > 1) {
      console.error(`Error: invalid --max-accent-area '${escCtl(values["max-accent-area"])}'. Expected a finite number > 0 and <= 1.`);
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
      console.error(`Error: invalid value '${escCtl(values.prefix)}' for --prefix (looks like a CLI flag; provide an explicit value instead).`);
      process.exit(2);
    }
  }

  let cliConfig = null;
  let cliWaivers = null;
  const cliUnanalysed = values["fail-on-unanalysed"] ? true : values["no-fail-on-unanalysed"] ? false : undefined;
  try {
    const cliTargetAbs = resolve(positionals[0] || ".");
    const cfgLookupDir =
      values.scope !== undefined && values.scope.trim().toLowerCase() !== "new" && existsSync(cliTargetAbs) && statSync(cliTargetAbs).isDirectory()
        ? resolveScopedDir(cliTargetAbs, values.scope).scopedDir
        : cliTargetAbs;
    cliConfig = loadEffectiveConfig(cfgLookupDir, { configPath: values.config, fallbackDir: cliTargetAbs });
    noticeUnknownConfigIds(cliConfig);
    syncCustomRules(cliConfig ?? null);
    const waiverCustomRules = collectWaiverCustomRules([cfgLookupDir, cliTargetAbs], cliConfig?.customRules);
    const cliWaiverOpts = waiverCustomRules.length > 0 ? { customRules: waiverCustomRules } : {};
    cliWaivers = loadWaivers(cfgLookupDir, cliWaiverOpts) || (cfgLookupDir !== cliTargetAbs ? loadWaivers(cliTargetAbs, cliWaiverOpts) : null);
    if (values["fail-on-unanalysed"] && values["no-fail-on-unanalysed"]) throw new Error("--fail-on-unanalysed and --no-fail-on-unanalysed are opposites: pass one of them.");
    assertFlagsRespectLocks(cliConfig, { profile: values.profile, ruleSet: values["rule-set"], maxFileSize: cliMaxFileBytes, failOnUnanalysed: cliUnanalysed, gateVendored: values["gate-vendored"] || undefined }, "cli");
  } catch (err) {
    console.error(`Error: ${safeErr(err)}`);
    process.exit(2);
  }
  // A report inside an agent or editor configuration directory could later be loaded as instructions. The person who
  // typed the path chose it, so the CLI warns and writes; the MCP server, where a model picks the path, refuses.
  for (const [flag, p, isDir] of [["--out", values.out, true], ["--sarif", values.sarif], ["--html", values.html], ["--junit", values.junit], ["--gitlab-codequality", values["gitlab-codequality"]], ["--metrics", values.metrics], ["--wcag-summary", values["wcag-summary"]], ["--findings-ndjson", values["findings-ndjson"]]]) {
    if (typeof p !== "string" || !p.trim()) continue;
    const abs = resolve(p);
    const checkDir = isDir ? abs : dirname(abs);
    let agentDir = agentConfigDirIn(checkDir);
    if (!agentDir) {
      agentDir = agentConfigDirIn(canonicalizeOutputPath(checkDir));
    }
    if (agentDir) console.error(`Warning: ${flag} ${escCtl(p)} is inside '${escCtl(agentDir)}', a directory coding agents or editors load instructions or settings from; the report quotes the audited repository. Prefer a plain reports directory.`);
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
    targetTimeout: values["target-timeout"],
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
    failOnUnanalysed: cliUnanalysed,
    gateVendored: values["gate-vendored"] ? true : undefined,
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
    const sarifDoc = formatSarif(summary.ciFindings || [], { toolVersion: CI_REPORT_VERSION, repoRoot: summary.target, maxResults: sarifMaxResults, notices: gateNotices(summary.ciVerdict, { files: summary.files, unanalysedTargets: summary.runtime?.unanalysedTargets }), exitCode: summary.ciVerdict?.exitCode });
    process.stdout.write(JSON.stringify(sarifDoc, null, 2) + "\n");
  } else if (format === "dense") {
    process.stdout.write(formatDenseOutput(summary, { repoRoot: summary.target, notices: gateNotices(summary.ciVerdict, { files: summary.files, unanalysedTargets: summary.runtime?.unanalysedTargets }) }));
  } else if (format === "json") {
    // A6: no machine path in the JSON document — the target is given from the git root ("." outside a checkout).
    const portable = portableTargetPath(summary.target);
    process.stdout.write(JSON.stringify({ ...capSummaryFindings(summary, maxFindingsInSummary), target: portable, tokens: summary.tokens ? { ...summary.tokens, target: portableTargetPath(summary.tokens.target) } : summary.tokens }, null, 2) + "\n");
  } else if (values.github) {
    // The reasons first: GitHub shows a limited number of annotations per step.
    const notices = formatGithubNotices(summary.ciVerdict, { files: summary.files, unanalysedTargets: summary.runtime?.unanalysedTargets, mode: unanalysedModeOf(summary) });
    const ann = formatGithubAnnotations(summary.ciFindings || [], { repoRoot: summary.target });
    if (notices || ann) process.stdout.write([notices, ann].filter(Boolean).join("\n") + "\n");
  } else if (values.compact) {
    process.stdout.write(renderCheckSummary(summary));
  } else {
    process.stdout.write(renderAuditMarkdown(summary));
  }
  // Exit contract: 0 pass, 1 gate findings, 3 analysis incomplete (ciVerdict carries the distinction).
  return exitAfterStdoutFlush(summary.ciVerdict.exitCode);
}

function exitOnCliError(err) {
  console.error("ERROR:", safeErr(err));
  process.exit(err?.code === "DSAF_WORKER_LOST" || err?.exitCode === 3 ? 3 : errorExitCode(err)); // a --jobs thread that ended (worker-pool.mjs) or child exit 3: tool could not finish
}

if (isDirectCliEntry(import.meta.url)) {
  try {
    main();
  } catch (err) {
    exitOnCliError(err);
  }
}
