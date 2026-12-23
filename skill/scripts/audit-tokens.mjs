#!/usr/bin/env node
/**
 * DSAF — Deterministic W3C DTCG Token Validator & Codebase Drift Scanner.
 * Zero external dependencies. Validates $value/$type/{alias}/$ref tokens, Light/Dark
 * mode parity, token-level WCAG 2.2 contrast, and scans stylesheets/UI
 * components for hardcoded color drift, property-scoped spacing drift, !important
 * overrides, authored orphan CSS variables (excluding Tailwind @theme & JS refs),
 * Tailwind arbitrary/primitive drift, and emits SARIF 2.1.0 / GitHub annotations.
 */

import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { extractTwArbitraryBracket as sharedExtractTwArbitraryBracket, scanTwHashVariantSpans } from "./lib/tailwind-core.mjs";
import { COLOR_PROPERTIES, findBalancedCssParenEnd, LIBRARY_VAR_RE, replaceCssVarCallsWithTokenMarker } from "./lib/css-core.mjs";
import { deterministicNowIso, slashPath } from "./lib/fs-safe.mjs";
import { colorKit } from "./lib/color-kit.mjs";
import { escCtl, safeErr } from "./term-safe.mjs";
import {
  cvdIndistinctMessage,
  evaluateCvdPaletteDistinctness,
  rgbHexString,
} from "./audit-runtime.mjs";
import { blankStyleTemplateTags, buildA11yNodeTree, buildDynColorRawSource, buildTailwindScanSurfaceWithMapPreservingLines, decodeSourceBytes, isDynamicColorFnMatchTokenized, maskAtApplyDeclsPreservingLines, projectLessAsScss, readSource, templateAlternatives, templateConditionRanges, TW_ARB_FONT_SIZE_RE } from "./dsaf-hook.mjs";
import { declarationPropertyFilter, declarationVisitor } from "./rule-api.mjs";
import { legacyRuleIds } from "./rule-registry.mjs";
import { CSS_WIDE_KEYWORD_RE, syncCustomRules, withCustomRuleFile } from "./custom-rules.mjs";
import { TOKEN_FIX_RULES, findOtherTokenUses, tokenFixLiteral, tokenFixPositionVerdicts, tokenFixTokenVerdict } from "./token-fix.mjs";
import {
  assertFlagsRespectLocks,
  errorExitCode,
  applyFileKindDemotion,
  applyVendoredDemotion,
  dropOgTemplateStyleFindings,
  isOgTemplateFile,
  assertFailOn,
  assertGateProfile,
  applyCentralWaivers,
  applyGateProfile,
  collectWaiverCustomRules,
  DEFAULT_GATE_PROFILE,
  detectVendoredFiles,
  EXIT_CODES_HELP,
  exitAfterStdoutFlush,
  computeCiVerdict,
  formatVendoredSummary,
  loadWaivers,
  parseRuleSet,
  portableConfigPath,
  ruleHeldByLock,
  ruleIsNewerThan,
  parseSarifMaxResults,
  portableTargetPath,
  applyIgnores,
  assertWritableOutputFile,
  CI_REPORT_VERSION,
  formatDenseOutput,
  formatGithubAnnotations,
  formatSarif,
  gateNotices,
  formatGithubNotices,
  isDirectCliEntry,
  vendoredFilesSection,
  writeValidatedOutputFile,
  noticeUnknownConfigIds,
} from "./ci-report.mjs";
import {
  blankCssCustomPropDeclsPreservingLines,
  blankStyledTemplateCustomPropsPreservingLines,
  cleanStyleBlockTextPreservingLines,
  cleanStyleBlockTextWithMapPreservingLines,
  computeJsOuterStringSpans,
  computeMarkupJsOuterStringSpans,
  extractImportantStyleSurfacePreservingLines,
  extractRealStyleBlocks,
  extractStyledAttrsStyleValueSpans,
  findBalancedDelimEndSimple,
  findHardcodedColorFunctions,
  findSvelteStyleDirectives,
  findSvgBlockRanges,
  hasSortedSpanAt,
  isCtrlParenAt,
  isNonCallHelperDecl,
  isNonJsxPath,
  isRealOpenTagAttrPos,
  isTokenizedColorFn,
  isTokenizedTwArbitraryColor,
  isValidJsObjKeyPos,
  maskCssQuotedStringsInTemplatePreservingLines,
  maskCssQuotedStringsPreservingLines,
  maskCssUrlsPreservingLines,
  mergeSortedSpans,
  markupFileOptions,
  maskMarkupProsePreservingLines,
  maskProseAndDocStringsPreservingLines,
  maskRangePreservingLines,
  normalizeJsCssQuoteEscapesPreservingOffsets,
  offsetToLine,
  offsetToLineAndColumn,
  quotedEscLen,
  scanMarkupContexts,
  skipJsRegexInExpr,
  skipJsxElementIfAllowed,
  stripCommentsPreservingLines,
  stripCssCommentsInTemplatePreservingLines,
  stripRawCssCommentsPreservingLines,
  stripTokenBlocksPreservingLines,
  stripTrailingTsCastEnd,
  transformStyleJsxCssSpansPreservingJs,
  hardcodedColorExemption,
} from "./lib/source-lexer.mjs";
import { hasDesignTokenEvidence } from "./recon.mjs";
import { applyConfigRules, ignoreMatcher, isDsafGeneratedFile, isDsafOutput, loadEffectiveConfig, policyEffect } from "./config.mjs";
import { defaultExclusions } from "./lib/default-exclusions.mjs";
import { startWorkers, workerCount } from "./worker-pool.mjs";
import { cliUsage } from "./command-manifest.mjs";

// `.less` is read through its SCSS projection (projectLessAsScss), `.pcss`/`.postcss` as CSS.
const STYLE_SHEET_FILE_RE = /\.(?:css|scss|less|pcss|postcss)$/i;
const SCRIPT_CONSUMER_EXT_RE = /(?<!\.d)\.(?:ts|mts|cts|js|mjs|cjs)$/;
export const CODE_EXTS = new Set([".css", ".scss", ".less", ".pcss", ".postcss", ".tsx", ".jsx", ".vue", ".svelte", ".astro", ".mdx", ".html", ".htm"]);

// Custom properties that a stylesheet outside the scanned tree defines or reads: those of the libraries in
// LIBRARY_VAR_RE, plus the config's `externalVarPrefixes`, which scanTarget sets.
let externalVarPrefixes = [];
const isFrameworkInternalVar = (v) => LIBRARY_VAR_RE.test(v) || externalVarPrefixes.some((p) => v.startsWith(p));

// Properties dsaf/off-grid-spacing reads: padding, margin, gap and border radii (a radius off the 4px grid is reported
// here; dsaf/off-scale-radius covers grid-aligned radii that miss the project's radius scale and stays silent on these).
const SPACING_RADIUS_CSS_PROP_RE =
  /^(?:(?:padding|margin|gap|row-gap|column-gap|grid-gap|grid-row-gap|grid-column-gap)(?:-(?:top|right|bottom|left|inline|block|start|end)(?:-[a-z]+)?)?|border(?:-(?:top|bottom)-(?:left|right)|-(?:start|end)-(?:start|end))?-radius)$/i;

const SPACING_RADIUS_JS_PROP_NAMES =
  "(?:padding(?:Top|Right|Bottom|Left|Inline(?:Start|End)?|Block(?:Start|End)?|-top|-right|-bottom|-left|-inline(?:-start|-end)?|-block(?:-start|-end)?)?|margin(?:Top|Right|Bottom|Left|Inline(?:Start|End)?|Block(?:Start|End)?|-top|-right|-bottom|-left|-inline(?:-start|-end)?|-block(?:-start|-end)?)?|gap|rowGap|row-gap|columnGap|column-gap|gridGap|gridRowGap|gridColumnGap|grid-gap|grid-row-gap|grid-column-gap|border(?:TopLeft|TopRight|BottomLeft|BottomRight|StartStart|StartEnd|EndStart|EndEnd)?Radius|border(?:-(?:top|bottom)-(?:left|right)|-(?:start|end)-(?:start|end))?-radius)";
const SPACING_RADIUS_JS_PROP_RE = new RegExp(
  `(?:(['"])${SPACING_RADIUS_JS_PROP_NAMES}\\1|(?<![a-zA-Z0-9_$-])${SPACING_RADIUS_JS_PROP_NAMES})\\s*:\\s*(["'\`]?)([^"'\`,;}\\n]+)\\2`,
  "g"
);

// Spacing lengths the off-grid rule reads: px, and rem at the 16px root (0.8125rem is 13px). em and % depend on context.
const SPACING_LEN_RE = /(?<![\w.])(\d+(?:\.\d+)?|\.\d+)(px|rem)\b/gi;
function spacingLengths(valStr) {
  const out = [];
  const s = String(valStr || "");
  for (const m of s.matchAll(SPACING_LEN_RE)) {
    const v = Number.parseFloat(m[1]);
    const isRem = m[2].toLowerCase() === "rem";
    const px = isRem ? Number((v * 16).toFixed(4)) : v;
    // `px` stays the magnitude (the grid test is symmetric); the label keeps a leading minus (`margin-top: -13px`).
    const sign = s[m.index - 1] === "-" && !/[\w.-]/.test(s[m.index - 2] || "") ? "-" : "";
    out.push({ px, label: isRem ? `${sign}${m[1]}rem` : `${sign}${px}px`, note: isRem ? ` (${sign}${px}px)` : "" });
  }
  return out;
}
const DANGEROUS_OBJ_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const hasOwn = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);

const MAX_EXTENDS_NODES = 100_000;
const MAX_EXTENDS_DEPTH = 64;
// Per-input-entry allowance for the $extends budget. The budget guards against inheritance fan-out, so it must
// grow with the size of the file itself: a plain copy of a large token tree is not fan-out.
const EXTENDS_NODES_PER_INPUT_ENTRY = 16;

// Counts object keys and array items in a JSON-like tree, iteratively, stopping once `cap` is reached.
function countDtcgEntries(root, cap) {
  let n = 0;
  const stack = [root];
  const seen = new Set();
  while (stack.length && n < cap) {
    const cur = stack.pop();
    if (!cur || typeof cur !== "object" || seen.has(cur)) continue;
    seen.add(cur);
    for (const v of Array.isArray(cur) ? cur : Object.values(cur)) {
      n++;
      if (v && typeof v === "object") stack.push(v);
    }
  }
  return n;
}

export function cloneSafeDtcgValue(val, budget = null, depth = 0) {
  if (budget && (budget.exceeded || ++budget.nodes > budget.limit)) {
    budget.exceeded = true;
    return !val || typeof val !== "object" ? null : Array.isArray(val) ? [] : {};
  }
  if (!val || typeof val !== "object") return val;
  if (depth > MAX_EXTENDS_DEPTH) {
    if (budget) budget.exceeded = true;
    return Array.isArray(val) ? [] : {};
  }
  if (Array.isArray(val)) {
    const outArr = [];
    for (const item of val) {
      if (budget && budget.exceeded) break;
      outArr.push(cloneSafeDtcgValue(item, budget, depth + 1));
    }
    return outArr;
  }
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    if (DANGEROUS_OBJ_KEYS.has(k)) continue;
    if (budget && budget.exceeded) break;
    out[k] = cloneSafeDtcgValue(v, budget, depth + 1);
  }
  return out;
}

function getNodeExtModes(node) {
  if (!node || typeof node !== "object" || Array.isArray(node)) return null;
  const ext = hasOwn(node, "$extensions") ? node.$extensions : hasOwn(node, "extensions") ? node.extensions : null;
  if (!ext || typeof ext !== "object" || Array.isArray(ext)) return null;
  let raw = null;
  for (const mk of ["mode", "modes", "com.figma.mode", "com.figma.modes", "org.designtokens.mode"]) {
    if (hasOwn(ext, mk) && ext[mk] !== undefined && ext[mk] !== null) {
      raw = ext[mk];
      break;
    }
  }
  return raw && typeof raw === "object" && !Array.isArray(raw) && Object.keys(raw).length > 0 ? raw : null;
}

function hasNonMetaObjectChild(node) {
  return Object.entries(node).some(
    ([k, v]) =>
      !DANGEROUS_OBJ_KEYS.has(k) &&
      (!k.startsWith("$") || k === "$root") &&
      k !== "type" &&
      k !== "description" &&
      k !== "extensions" &&
      v &&
      typeof v === "object" &&
      !Array.isArray(v)
  );
}

function isW3cDimensionObj(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  if (!hasOwn(obj, "unit") || typeof obj.unit !== "string" || !obj.unit.trim()) return false;
  if (!hasOwn(obj, "value")) return false;
  const numOk =
    (typeof obj.value === "number" && Number.isFinite(obj.value)) ||
    (typeof obj.value === "string" && /^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(obj.value.trim()));
  if (!numOk) return false;
  const allowedKeys = new Set(["value", "unit", "type", "description", "extensions"]);
  return Object.keys(obj).every((k) => k.startsWith("$") || allowedKeys.has(k));
}

function hasNestedTokenDescendant(obj, depth = 0) {
  if (depth > MAX_EXTENDS_DEPTH || !obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  for (const [k, v] of Object.entries(obj)) {
    if (DANGEROUS_OBJ_KEYS.has(k) || (k.startsWith("$") && k !== "$root") || k === "extensions") continue;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      if (
        hasOwn(v, "$value") ||
        (hasOwn(v, "$ref") && typeof v.$ref === "string") ||
        (hasOwn(v, "value") && !isW3cDimensionObj(v)) ||
        (Boolean(getNodeExtModes(v)) && !hasNonMetaObjectChild(v)) ||
        hasNestedTokenDescendant(v, depth + 1)
      ) {
        return true;
      }
    }
  }
  return false;
}

function lookupGroupSegTarget(node, seg) {
  if (DANGEROUS_OBJ_KEYS.has(seg) || !node || typeof node !== "object" || Array.isArray(node) || !hasOwn(node, seg)) {
    return null;
  }
  return node[seg];
}

function parseExtendsRefSegs(rawRef) {
  if (typeof rawRef !== "string") return null;
  const trimmed = rawRef.trim();
  if (/^\{[^}]+\}$/.test(trimmed)) {
    const segs = trimmed.slice(1, -1).trim().split(".").filter(Boolean);
    return segs.length > 0 ? segs : null;
  }
  if (trimmed.startsWith("#/")) {
    const segs = trimmed
      .slice(2)
      .split("/")
      .filter(Boolean)
      .map((p) => p.replaceAll("~1", "/").replaceAll("~0", "~"));
    return segs.length > 0 ? segs : null;
  }
  return null;
}

function isTokenLeafObject(obj) {
  return Boolean(
    obj &&
      typeof obj === "object" &&
      !Array.isArray(obj) &&
      (hasOwn(obj, "$value") ||
        hasOwn(obj, "$ref") ||
        (Boolean(getNodeExtModes(obj)) && !hasNonMetaObjectChild(obj)) ||
        (hasOwn(obj, "value") && !hasNestedTokenDescendant(obj)))
  );
}

function isMetaOnlyTokenOverride(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  const keys = Object.keys(obj);
  if (keys.length === 0) return false;
  const legacyMeta = new Set(["type", "description", "extensions"]);
  return keys.every((k) => (k.startsWith("$") && k !== "$root") || legacyMeta.has(k));
}

function mergeExtensionObjects(baseExt, localExt, budget = null) {
  const safeBase = cloneSafeDtcgValue(baseExt, budget);
  const safeLocal = cloneSafeDtcgValue(localExt, budget);
  if (budget && budget.exceeded) return {};
  const outExt = { ...safeBase, ...safeLocal };
  for (const mk of ["mode", "modes", "com.figma.mode", "com.figma.modes", "org.designtokens.mode"]) {
    const bv = hasOwn(safeBase, mk) ? safeBase[mk] : null;
    const lv = hasOwn(safeLocal, mk) ? safeLocal[mk] : null;
    if (bv && typeof bv === "object" && !Array.isArray(bv) && lv && typeof lv === "object" && !Array.isArray(lv)) {
      outExt[mk] = { ...bv, ...lv };
    }
  }
  return outExt;
}

function mergeResolvedDtcgGroups(baseNode, localNode, budget = null, depth = 0) {
  if (depth > MAX_EXTENDS_DEPTH || (budget && budget.exceeded)) {
    if (budget) budget.exceeded = true;
    return {};
  }
  const out = {};
  for (const [k, v] of Object.entries(baseNode)) {
    if (DANGEROUS_OBJ_KEYS.has(k)) continue;
    if (budget && (budget.exceeded || ++budget.nodes > budget.limit)) {
      budget.exceeded = true;
      return out;
    }
    out[k] = v && typeof v === "object" ? cloneSafeDtcgValue(v, budget) : v;
  }
  for (const [k, v] of Object.entries(localNode)) {
    if (DANGEROUS_OBJ_KEYS.has(k) || k === "$extends") continue;
    if (budget && (budget.exceeded || ++budget.nodes > budget.limit)) {
      budget.exceeded = true;
      return out;
    }
    const baseVal = hasOwn(out, k) ? out[k] : undefined;
    if (
      baseVal &&
      typeof baseVal === "object" &&
      !Array.isArray(baseVal) &&
      v &&
      typeof v === "object" &&
      !Array.isArray(v)
    ) {
      if (isTokenLeafObject(baseVal) && (isTokenLeafObject(v) || isMetaOnlyTokenOverride(v))) {
        const mergedLeaf = { ...cloneSafeDtcgValue(baseVal, budget), ...cloneSafeDtcgValue(v, budget) };
        if (
          hasOwn(baseVal, "$extensions") &&
          baseVal.$extensions &&
          typeof baseVal.$extensions === "object" &&
          !Array.isArray(baseVal.$extensions) &&
          hasOwn(v, "$extensions") &&
          v.$extensions &&
          typeof v.$extensions === "object" &&
          !Array.isArray(v.$extensions)
        ) {
          mergedLeaf.$extensions = mergeExtensionObjects(baseVal.$extensions, v.$extensions, budget);
        }
        if (
          hasOwn(baseVal, "extensions") &&
          baseVal.extensions &&
          typeof baseVal.extensions === "object" &&
          !Array.isArray(baseVal.extensions) &&
          hasOwn(v, "extensions") &&
          v.extensions &&
          typeof v.extensions === "object" &&
          !Array.isArray(v.extensions)
        ) {
          mergedLeaf.extensions = mergeExtensionObjects(baseVal.extensions, v.extensions, budget);
        }
        if (hasOwn(v, "$value")) {
          delete mergedLeaf.$ref;
          delete mergedLeaf.value;
        } else if (hasOwn(v, "value")) {
          delete mergedLeaf.$value;
          delete mergedLeaf.$ref;
        }
        if (hasOwn(v, "$ref")) {
          delete mergedLeaf.$value;
          delete mergedLeaf.value;
        }
        out[k] = mergedLeaf;
      } else if (!isTokenLeafObject(v) && !isTokenLeafObject(baseVal)) {
        out[k] = mergeResolvedDtcgGroups(baseVal, v, budget, depth + 1);
      } else {
        out[k] = cloneSafeDtcgValue(v, budget);
      }
    } else {
      out[k] = v && typeof v === "object" ? cloneSafeDtcgValue(v, budget) : v;
    }
  }
  return out;
}

const DTCG_EXTENDS_ISSUES = Symbol("dtcgExtendsIssues");

export function resolveDtcgExtends(root, issuesOut = null) {
  if (!root || typeof root !== "object" || Array.isArray(root)) return root;
  const memo = new WeakMap();
  const partialInherited = new WeakMap();
  const resolvedExtendsTypes = new WeakMap();
  const seenIssueKeys = new Set();
  const inputEntries = countDtcgEntries(root, 10_000_000);
  const budget = {
    nodes: 0,
    limit: Math.max(MAX_EXTENDS_NODES, inputEntries * EXTENDS_NODES_PER_INPUT_ENTRY),
    exceeded: false,
  };
  const recordExtendsIssue = (type, path, target) => {
    if (!Array.isArray(issuesOut)) return;
    const key = `${type}\0${path}\0${target}`;
    if (seenIssueKeys.has(key)) return;
    seenIssueKeys.add(key);
    issuesOut.push({ type, path, target });
  };
  const getOwnGroupType = (obj) =>
    obj && typeof obj === "object" && !Array.isArray(obj)
      ? Object.prototype.hasOwnProperty.call(obj, "$type") && typeof obj.$type === "string"
        ? obj.$type
        : Object.prototype.hasOwnProperty.call(obj, "type") && typeof obj.type === "string"
        ? obj.type
        : null
      : null;
  const getEffectiveOwnGroupType = (obj) =>
    getOwnGroupType(obj) ??
    (obj && typeof obj === "object" && !Array.isArray(obj) && hasOwn(obj, "$__dsafExtendsType") && typeof obj.$__dsafExtendsType === "string"
      ? obj.$__dsafExtendsType
      : null) ??
    (obj && typeof obj === "object" ? resolvedExtendsTypes.get(obj) ?? null : null);
  const resolveGroupPath = (segs, stack, callerPathSegs = [], depth = 0) => {
    const resolveRawPath = (candSegs) => {
      if (budget.exceeded || depth > MAX_EXTENDS_DEPTH) {
        budget.exceeded = true;
        return null;
      }
      let cur = root;
      let curResolved = false;
      let inheritedCur = null;
      let inheritedType = getOwnGroupType(cur);
      for (let sIdx = 0; sIdx < candSegs.length; sIdx++) {
        if (budget.exceeded) return null;
        const seg = candSegs[sIdx];
        if (!cur || typeof cur !== "object" || Array.isArray(cur)) return null;
        const localCurType = getEffectiveOwnGroupType(cur);
        inheritedType = localCurType ?? inheritedType;
        if (stack.has(cur)) {
          const localChild = lookupGroupSegTarget(cur, seg);
          const ownInherited = partialInherited.get(cur) || null;
          const effectiveInheritedParent =
            inheritedCur && ownInherited && typeof inheritedCur === "object" && typeof ownInherited === "object"
              ? mergeResolvedDtcgGroups(inheritedCur, ownInherited, budget)
              : ownInherited || inheritedCur;
          inheritedType = localCurType ?? getEffectiveOwnGroupType(effectiveInheritedParent) ?? inheritedType;
          const inheritedChild = effectiveInheritedParent ? lookupGroupSegTarget(effectiveInheritedParent, seg) : null;
          if (localChild && stack.has(localChild)) {
            cur = localChild;
            inheritedCur =
              inheritedChild && typeof inheritedChild === "object" && !Array.isArray(inheritedChild)
                ? inheritedChild
                : null;
            curResolved = false;
            continue;
          }
          if (
            localChild &&
            inheritedChild &&
            typeof localChild === "object" &&
            typeof inheritedChild === "object" &&
            !Array.isArray(localChild) &&
            !Array.isArray(inheritedChild)
          ) {
            const resLocal = resolveGroup(localChild, stack, candSegs.slice(0, sIdx + 1), depth + 1);
            if (!isTokenLeafObject(inheritedChild) && !isTokenLeafObject(resLocal)) {
              cur = mergeResolvedDtcgGroups(inheritedChild, resLocal, budget);
            } else if (isTokenLeafObject(inheritedChild) && (isTokenLeafObject(resLocal) || isMetaOnlyTokenOverride(resLocal))) {
              cur = mergeResolvedDtcgGroups({ _: inheritedChild }, { _: resLocal }, budget)._;
            } else {
              cur = resLocal;
            }
            inheritedCur = null;
            curResolved = true;
            continue;
          }
          if (localChild !== null) {
            cur = localChild;
            inheritedCur = null;
            curResolved = false;
          } else if (inheritedChild !== null) {
            cur = inheritedChild;
            inheritedCur = null;
            curResolved = true;
          } else {
            return null;
          }
          continue;
        }
        const resolvedCur = curResolved ? cur : resolveGroup(cur, stack, candSegs.slice(0, sIdx), depth + 1);
        inheritedType = getEffectiveOwnGroupType(resolvedCur) ?? inheritedType;
        inheritedCur = null;
        cur = lookupGroupSegTarget(resolvedCur, seg);
        curResolved = !cur || typeof cur !== "object" || Array.isArray(cur) || !(hasOwn(cur, "$extends") && typeof cur.$extends === "string");
        if (cur === null) return null;
      }
      if (!cur || typeof cur !== "object" || Array.isArray(cur)) return null;
      return { node: curResolved || stack.has(cur) ? cur : resolveGroup(cur, stack, candSegs, depth + 1), segs: candSegs, inheritedType };
    };
    const callerMode =
      callerPathSegs.length > 0 && /^(?:light|dark)$/i.test(callerPathSegs[0]) ? callerPathSegs[0] : null;
    if (callerMode && segs.length > 0 && !/^(?:light|dark)$/i.test(segs[0])) {
      const scopedHit = resolveRawPath([callerMode, ...segs]);
      if (scopedHit) {
        if (!stack.has(scopedHit.node)) return scopedHit;
        const rootFallback = resolveRawPath(segs);
        if (rootFallback) return rootFallback;
        return scopedHit;
      }
    }
    return resolveRawPath(segs);
  };
  const applyFallbackTypeToResolvedGroup = (n, fbType) => {
    const outClone = cloneSafeDtcgValue(n, budget);
    const applyRec = (cur, activeType, recDepth = 0) => {
      if (budget.exceeded || recDepth > MAX_EXTENDS_DEPTH || !cur || typeof cur !== "object" || Array.isArray(cur)) {
        if (recDepth > MAX_EXTENDS_DEPTH) budget.exceeded = true;
        return;
      }
      const ownT = getOwnGroupType(cur);
      const effT = ownT ?? activeType;
      if (isTokenLeafObject(cur)) {
        if (!ownT && effT) cur.$type = effT;
        return;
      }
      for (const [k, v] of Object.entries(cur)) {
        if (DANGEROUS_OBJ_KEYS.has(k)) continue;
        if (budget.exceeded) return;
        if (k === "$root" && v && typeof v === "object" && !Array.isArray(v)) {
          applyRec(v, effT, recDepth + 1);
          continue;
        }
        if (k.startsWith("$") || k === "extensions") continue;
        if ((k === "type" || k === "description") && (v == null || typeof v !== "object")) continue;
        if (v && typeof v === "object" && !Array.isArray(v)) applyRec(v, effT, recDepth + 1);
      }
    };
    applyRec(outClone, fbType, 0);
    return outClone;
  };
  const resolveGroup = (node, stack = new Set(), pathSegs = [], depth = 0) => {
    if (!node || typeof node !== "object" || Array.isArray(node)) return node;
    if (memo.has(node)) return memo.get(node);
    if (budget.exceeded || depth > MAX_EXTENDS_DEPTH || ++budget.nodes > budget.limit) {
      budget.exceeded = true;
      const groupPath = pathSegs.length > 0 ? pathSegs.join(".") : "(root)";
      recordExtendsIssue("extends_budget_exceeded", groupPath, typeof node.$extends === "string" ? node.$extends : "(budget)");
      return {};
    }
    if (stack.has(node)) return node;
    stack.add(node);
    let hitCycle = false;
    let resolvedBase = null;
    if (hasOwn(node, "$extends")) {
      const groupPath = pathSegs.length > 0 ? pathSegs.join(".") : "(root)";
      if (typeof node.$extends !== "string") {
        let rawRef = "";
        try {
          rawRef = JSON.stringify(node.$extends);
        } catch {
          rawRef = String(node.$extends);
        }
        recordExtendsIssue("unresolved_extends", groupPath, rawRef);
      } else {
        const segs = parseExtendsRefSegs(node.$extends);
        if (!segs) {
          recordExtendsIssue("unresolved_extends", groupPath, node.$extends);
        } else {
          const hit = resolveGroupPath(segs, stack, pathSegs, depth + 1);
          if (budget.exceeded) {
            recordExtendsIssue("extends_budget_exceeded", groupPath, node.$extends);
          } else if (!hit) {
            recordExtendsIssue("unresolved_extends", groupPath, node.$extends);
          } else if (stack.has(hit.node)) {
            hitCycle = true;
            recordExtendsIssue("circular_extends", groupPath, node.$extends);
          } else {
            resolvedBase = resolveGroup(hit.node, stack, hit.segs, depth + 1);
            if (budget.exceeded) {
              recordExtendsIssue("extends_budget_exceeded", groupPath, node.$extends);
            } else if (hit.inheritedType && resolvedBase && typeof resolvedBase === "object" && !Array.isArray(resolvedBase) && !getEffectiveOwnGroupType(resolvedBase) && !isTokenLeafObject(resolvedBase)) {
              resolvedBase = { $type: hit.inheritedType, ...resolvedBase };
            }
            partialInherited.set(node, resolvedBase);
          }
        }
      }
    }
    if (budget.exceeded) {
      const groupPath = pathSegs.length > 0 ? pathSegs.join(".") : "(root)";
      recordExtendsIssue("extends_budget_exceeded", groupPath, typeof node.$extends === "string" ? node.$extends : "(budget)");
      partialInherited.delete(node);
      stack.delete(node);
      return {};
    }
    const fallbackType =
      hasOwn(node, "$__dsafFallbackType") && typeof node.$__dsafFallbackType === "string" && node.$__dsafFallbackType
        ? node.$__dsafFallbackType
        : null;
    const extendsType =
      hasOwn(node, "$__dsafExtendsType") && typeof node.$__dsafExtendsType === "string" && node.$__dsafExtendsType
        ? node.$__dsafExtendsType
        : null;
    let localCopy = {};
    for (const [k, v] of Object.entries(node)) {
      if (DANGEROUS_OBJ_KEYS.has(k) || k === "$extends" || k === "$__dsafFallbackType" || k === "$__dsafExtendsType") continue;
      if (budget.exceeded || ++budget.nodes > budget.limit) {
        budget.exceeded = true;
        break;
      }
      localCopy[k] =
        v && typeof v === "object" && !Array.isArray(v) && !k.startsWith("$")
          ? resolveGroup(v, stack, [...pathSegs, k], depth + 1)
          : cloneSafeDtcgValue(v, budget);
    }
    if (!budget.exceeded && resolvedBase) {
      const baseEffectiveType = getEffectiveOwnGroupType(resolvedBase);
      const localOwnType = getOwnGroupType(localCopy);
      const overrideType = extendsType || localOwnType;
      if (baseEffectiveType && overrideType && baseEffectiveType !== overrideType) {
        resolvedBase = applyFallbackTypeToResolvedGroup(resolvedBase, baseEffectiveType);
      }
      if (!budget.exceeded && extendsType) {
        resolvedBase = applyFallbackTypeToResolvedGroup(resolvedBase, extendsType);
        if (resolvedBase && typeof resolvedBase === "object" && !Array.isArray(resolvedBase) && !isTokenLeafObject(resolvedBase)) {
          delete resolvedBase.$type;
          if (typeof resolvedBase.type === "string") delete resolvedBase.type;
        }
      }
      if (!budget.exceeded && hasOwn(node, "$extensions") && typeof node.$extensions === "object" && node.$extensions) {
        localCopy.$extensions = cloneSafeDtcgValue(node.$extensions, budget);
      }
      if (!budget.exceeded && hasOwn(node, "extensions") && typeof node.extensions === "object" && node.extensions) {
        localCopy.extensions = cloneSafeDtcgValue(node.extensions, budget);
      }
      if (!budget.exceeded) {
        localCopy = mergeResolvedDtcgGroups(resolvedBase, localCopy, budget);
      }
      if (!budget.exceeded) {
        if (extendsType && !isTokenLeafObject(localCopy)) {
          resolvedExtendsTypes.set(localCopy, extendsType);
        } else if (!overrideType && baseEffectiveType && !getOwnGroupType(localCopy) && !isTokenLeafObject(localCopy)) {
          localCopy.$type = baseEffectiveType;
        }
      }
    }
    if (budget.exceeded) {
      const groupPath = pathSegs.length > 0 ? pathSegs.join(".") : "(root)";
      recordExtendsIssue("extends_budget_exceeded", groupPath, typeof node.$extends === "string" ? node.$extends : "(budget)");
      partialInherited.delete(node);
      stack.delete(node);
      return {};
    }
    if (!getOwnGroupType(localCopy) && !resolvedExtendsTypes.has(localCopy) && fallbackType && !isTokenLeafObject(localCopy)) {
      localCopy.$type = fallbackType;
    }
    partialInherited.delete(node);
    stack.delete(node);
    if (!hitCycle) {
      memo.set(node, localCopy);
      memo.set(localCopy, localCopy);
    }
    return localCopy;
  };
  return resolveGroup(root, new Set(), [], 0);
}

function prepareFileTreeForMerge(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return json;
  const cloned = cloneSafeDtcgValue(json);
  const getOwnType = (n) =>
    Object.prototype.hasOwnProperty.call(n, "$type") && typeof n.$type === "string"
      ? n.$type
      : Object.prototype.hasOwnProperty.call(n, "type") && typeof n.type === "string"
      ? n.type
      : null;
  const materialize = (node, inheritedType, isRoot = false) => {
    if (!node || typeof node !== "object" || Array.isArray(node)) return;
    const ownType = getOwnType(node);
    const nextType = ownType ?? inheritedType;
    const hasLeaf = isTokenLeafObject(node);
    if (hasLeaf) {
      if (!ownType && nextType != null) node.$type = nextType;
      return;
    }
    const hasExtends = Object.prototype.hasOwnProperty.call(node, "$extends") && typeof node.$extends === "string";
    if (!isRoot && !ownType && !hasExtends && nextType != null) {
      node.$type = nextType;
    }
    if (hasExtends && !ownType && inheritedType != null) {
      node.$__dsafFallbackType = inheritedType;
    }
    if (hasExtends && ownType != null) {
      node.$__dsafExtendsType = ownType;
    }
    const childType = hasExtends ? ownType : nextType;
    for (const [k, v] of Object.entries(node)) {
      if (DANGEROUS_OBJ_KEYS.has(k)) continue;
      if (k === "$root" && v && typeof v === "object" && !Array.isArray(v)) {
        materialize(v, childType, false);
        continue;
      }
      if (k.startsWith("$") || k === "extensions") continue;
      if ((k === "type" || k === "description") && (v == null || typeof v !== "object")) continue;
      if (v && typeof v === "object" && !Array.isArray(v)) {
        materialize(v, childType, false);
      }
    }
    if (hasExtends && ownType != null) {
      delete node.$type;
      if (typeof node.type === "string") delete node.type;
    }
  };
  materialize(cloned, null, true);
  delete cloned.$type;
  if (typeof cloned.type === "string") delete cloned.type;
  return cloned;
}

function mergeRawDtcgTrees(target, incoming) {
  if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) return target;
  for (const [k, v] of Object.entries(incoming)) {
    if (DANGEROUS_OBJ_KEYS.has(k)) continue;
    const hasOwn = Object.prototype.hasOwnProperty.call(target, k);
    const existing = hasOwn ? target[k] : undefined;
    if (
      existing &&
      typeof existing === "object" &&
      !Array.isArray(existing) &&
      v &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      !k.startsWith("$") &&
      k !== "extensions" &&
      !isTokenLeafObject(existing) &&
      !isTokenLeafObject(v)
    ) {
      const exType = Object.prototype.hasOwnProperty.call(existing, "$type")
        ? existing.$type
        : typeof existing.type === "string"
        ? existing.type
        : null;
      const inType = Object.prototype.hasOwnProperty.call(v, "$type")
        ? v.$type
        : typeof v.type === "string"
        ? v.type
        : null;
      if (exType !== inType) {
        delete existing.$type;
        if (typeof existing.type === "string") delete existing.type;
        const cleanV = cloneSafeDtcgValue(v);
        delete cleanV.$type;
        if (typeof cleanV.type === "string") delete cleanV.type;
        mergeRawDtcgTrees(existing, cleanV);
      } else {
        mergeRawDtcgTrees(existing, v);
      }
    } else if (!hasOwn) {
      target[k] = v && typeof v === "object" && !Array.isArray(v) ? cloneSafeDtcgValue(v) : v;
    }
  }
  return target;
}

function flattenTokensFromExpanded(expandedSource, extendsIssues = []) {
  const tokens = [];
  function walk(node, path = [], inheritedType = null, depth = 0) {
    if (depth > MAX_EXTENDS_DEPTH || !node || typeof node !== "object" || Array.isArray(node)) return;
    const hasDollarVal = hasOwn(node, "$value");
    const rawLegacyVal = hasOwn(node, "value") ? node.value : undefined;
    const siblingHasToken = Object.entries(node).some(
      ([k, v]) =>
        !DANGEROUS_OBJ_KEYS.has(k) &&
        k !== "value" &&
        (!k.startsWith("$") || k === "$root") &&
        k !== "extensions" &&
        v &&
        typeof v === "object" &&
        !Array.isArray(v) &&
        (hasOwn(v, "$value") ||
          (hasOwn(v, "$ref") && typeof v.$ref === "string") ||
          (hasOwn(v, "value") && !isW3cDimensionObj(v)) ||
          (Boolean(getNodeExtModes(v)) && !hasNonMetaObjectChild(v)) ||
          hasNestedTokenDescendant(v))
    );
    const hasLegacyLeafVal =
      !siblingHasToken &&
      hasOwn(node, "value") &&
      (rawLegacyVal === null ||
        typeof rawLegacyVal !== "object" ||
        Array.isArray(rawLegacyVal) ||
        isW3cDimensionObj(rawLegacyVal) ||
        (!hasOwn(rawLegacyVal, "$value") &&
          !(hasOwn(rawLegacyVal, "$ref") && typeof rawLegacyVal.$ref === "string") &&
          !hasOwn(rawLegacyVal, "value") &&
          !(Boolean(getNodeExtModes(rawLegacyVal)) && !hasNonMetaObjectChild(rawLegacyVal)) &&
          !hasNestedTokenDescendant(rawLegacyVal)));
    const hasValue = hasDollarVal || hasLegacyLeafVal;
    const hasRef = hasOwn(node, "$ref");
    const hasDollarType = hasOwn(node, "$type") && typeof node.$type === "string";
    const hasLegacyType = hasOwn(node, "type") && typeof node.type === "string";
    const nextType = hasOwn(node, "$type")
      ? (hasDollarType ? node.$type : null)
      : hasLegacyType
      ? node.type
      : inheritedType;
    const hasExtModeLeaf = path.length > 0 && Boolean(getNodeExtModes(node)) && !hasNonMetaObjectChild(node);
    if (hasValue || hasRef || hasExtModeLeaf) {
      // Legacy (pre-DTCG, un-prefixed) keys on this token; dsaf/dtcg-legacy-key reports them in files that also use `$value`.
      const legacyKeys = [
        ...(hasLegacyLeafVal && !hasDollarVal ? ["value"] : []),
        ...(hasLegacyType && !hasOwn(node, "$type") ? ["type"] : []),
      ];
      tokens.push({
        ...(legacyKeys.length > 0 ? { legacyKeys } : {}),
        path: path.join("."),
        type: nextType ?? null,
        value: hasDollarVal ? node.$value : hasLegacyLeafVal ? rawLegacyVal : null,
        ref: hasRef ? node.$ref : null,
        description: hasOwn(node, "$description")
          ? node.$description
          : hasOwn(node, "description") && typeof node.description === "string"
          ? node.description
          : null,
        rawExtensions: hasOwn(node, "$extensions") ? node.$extensions : hasOwn(node, "extensions") ? node.extensions : null,
      });
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      if (DANGEROUS_OBJ_KEYS.has(k)) continue;
      if (k === "$root" && v && typeof v === "object") {
        const parentExt = hasOwn(node, "$extensions") ? node.$extensions : hasOwn(node, "extensions") ? node.extensions : null;
        const rootExt = hasOwn(v, "$extensions") ? v.$extensions : hasOwn(v, "extensions") ? v.extensions : null;
        const mergedRoot =
          parentExt && typeof parentExt === "object" && !Array.isArray(parentExt)
            ? {
                ...cloneSafeDtcgValue(v),
                $extensions:
                  rootExt && typeof rootExt === "object" && !Array.isArray(rootExt)
                    ? mergeExtensionObjects(parentExt, rootExt)
                    : cloneSafeDtcgValue(parentExt),
              }
            : v;
        walk(mergedRoot, [...path], nextType, depth + 1);
        continue;
      }
      if (k.startsWith("$") || k === "extensions") continue;
      if ((k === "type" || k === "description") && (v == null || typeof v !== "object")) continue;
      walk(v, [...path, k], nextType, depth + 1);
    }
  }
  walk(expandedSource, [], null, 0);
  Object.defineProperty(tokens, DTCG_EXTENDS_ISSUES, { value: extendsIssues, enumerable: false, configurable: true });
  return tokens;
}

function flattenTokens(source) {
  const extendsIssues = [];
  const expandedSource = resolveDtcgExtends(source, extendsIssues);
  return flattenTokensFromExpanded(expandedSource, extendsIssues);
}

function aliasTarget(value) {
  if (typeof value !== "string") return null;
  const m = value.trim().match(/^\{([^}]+)\}$/);
  return m ? m[1].trim().replace(/\.\$root$/i, "") : null;
}

function traversePointerSubPath(rootObj, subSegs) {
  let cur = rootObj;
  for (const seg of subSegs) {
    if (cur == null || typeof cur !== "object") return { found: false, value: undefined };
    if (Array.isArray(cur)) {
      if (!/^(?:0|[1-9]\d*)$/.test(seg)) return { found: false, value: undefined };
      const idx = Number(seg);
      if (idx >= cur.length) return { found: false, value: undefined };
      cur = cur[idx];
    } else {
      if (!Object.prototype.hasOwnProperty.call(cur, seg)) return { found: false, value: undefined };
      cur = cur[seg];
    }
  }
  return { found: cur !== undefined, value: cur };
}

function resolveJsonPointerRef(ref, byPath) {
  if (typeof ref !== "string" || !ref.startsWith("#/")) {
    return { valid: typeof ref === "string", path: typeof ref === "string" ? ref : null, subPath: [], extSubPath: null };
  }
  const segs = ref
    .slice(2)
    .split("/")
    .filter(Boolean)
    .map((p) => p.replaceAll("~1", "/").replaceAll("~0", "~"));
  for (let i = segs.length; i > 0; i--) {
    const candidate = segs.slice(0, i).filter((seg) => seg !== "$root").join(".");
    if (!byPath.has(candidate)) continue;
    const tok = byPath.get(candidate);
    const rest = segs.slice(i);
    if (rest.length === 0) {
      return { valid: true, path: candidate, subPath: [], extSubPath: null };
    }
    if (rest[0] === "$value" || rest[0] === "value") {
      const sub = rest.slice(1);
      if (sub.length === 0) return { valid: true, path: candidate, subPath: [], extSubPath: null };
      const trav = traversePointerSubPath(tok?.value, sub);
      return { valid: trav.found, path: candidate, subPath: sub, extSubPath: null };
    }
    if (rest[0] === "$extensions" || rest[0] === "extensions") {
      const sub = rest.slice(1);
      const trav = traversePointerSubPath(tok?.rawExtensions, sub);
      return { valid: trav.found, path: candidate, subPath: [], extSubPath: sub };
    }
    break;
  }
  const cleanSegs = segs.filter((seg, idx) => seg !== "$root" && !(idx === segs.length - 1 && idx > 0 && seg === "$value"));
  return { valid: false, path: cleanSegs.join("."), subPath: [], extSubPath: null };
}

function pointerTarget(ref, byPath) {
  if (typeof ref !== "string" || !ref.startsWith("#/")) return typeof ref === "string" ? ref : null;
  const info = resolveJsonPointerRef(ref, byPath);
  if (info.valid) return info.path;
  const segs = ref
    .slice(2)
    .split("/")
    .filter(Boolean)
    .map((p) => p.replaceAll("~1", "/").replaceAll("~0", "~"));
  const cleanSegs = segs.filter((seg, idx) => seg !== "$root" && !(idx === segs.length - 1 && idx > 0 && (seg === "$value" || seg === "value")));
  return cleanSegs.join(".");
}

function collectRefsWithModeHints(val, byPath, inheritedMode = null, depth = 0) {
  if (depth > MAX_EXTENDS_DEPTH) return [];
  const directRawRef =
    val && typeof val === "object" && typeof val.$ref === "string" && val.$ref.trim().startsWith("#/")
      ? val.$ref.trim()
      : null;
  const direct = aliasTarget(val);
  if (direct) return [{ target: direct, modeKey: inheritedMode, rawRef: directRawRef }];
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (/\{([^{}:;,"'()\r\n]+)\}/.test(trimmed)) {
      const outer = /^light-dark\s*\(/i.test(trimmed) ? parseOuterCssCall(trimmed) : null;
      if (outer?.fn === "light-dark") {
        const args = splitCssTopLevel(outer.body, ",");
        if (args.length === 2) {
          return [
            ...collectRefsWithModeHints(args[0], byPath, "light", depth + 1),
            ...collectRefsWithModeHints(args[1], byPath, "dark", depth + 1),
          ];
        }
      }
      const out = [];
      const parts = [];
      let lastEmit = 0;
      for (let searchPos = 0; ; ) {
        const absStart = findNextLightDarkCall(trimmed, searchPos);
        if (absStart === -1) break;
        const openP = trimmed.indexOf("(", absStart);
        const closeP = findBalancedCssParenEndSkippingComments(trimmed, openP);
        if (closeP === -1) break;
        const innerBody = trimmed.slice(openP + 1, closeP);
        const args = splitCssTopLevel(innerBody, ",");
        if (args.length === 2) {
          out.push(
            ...collectRefsWithModeHints(args[0], byPath, "light", depth + 1),
            ...collectRefsWithModeHints(args[1], byPath, "dark", depth + 1)
          );
        } else {
          for (const arg of args) {
            out.push(...collectRefsWithModeHints(arg, byPath, inheritedMode, depth + 1));
          }
        }
        parts.push(trimmed.slice(lastEmit, absStart), " ".repeat(closeP + 1 - absStart));
        lastEmit = closeP + 1;
        searchPos = closeP + 1;
      }
      const masked = lastEmit === 0 ? trimmed : parts.join("") + trimmed.slice(lastEmit);
      for (const rm of masked.matchAll(/\{([^{}:;,"'()\r\n]+)\}/g)) {
        const clean = rm[1].trim().replace(/\.\$root$/i, "");
        if (clean) out.push({ target: clean, modeKey: inheritedMode, rawRef: null });
      }
      return out;
    }
    return [];
  }
  if (Array.isArray(val)) return val.flatMap((item) => collectRefsWithModeHints(item, byPath, inheritedMode, depth + 1));
  if (val && typeof val === "object") {
    const rawRefStr = typeof val.$ref === "string" && val.$ref.trim().startsWith("#/") ? val.$ref.trim() : null;
    const refT = val.$ref ? pointerTarget(val.$ref, byPath) : null;
    const nested = Object.entries(val)
      .filter(([k]) => k !== "$ref")
      .flatMap(([, item]) => collectRefsWithModeHints(item, byPath, inheritedMode, depth + 1));
    return refT ? [{ target: refT, modeKey: inheritedMode, rawRef: rawRefStr }, ...nested] : nested;
  }
  return [];
}

function collectRefsInValue(val, byPath) {
  return collectRefsWithModeHints(val, byPath, null).map((e) => e.target);
}

const splitCamelDtcg = (str) =>
  String(str || "")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase();
const DTCG_ON_ROLE_RE =
  /(?:^|[._-])on[-_]([a-z0-9-]+?)(?:\.|$)|(?:^|[._-])on(primary|secondary|accent|brand|danger|error|warning|success|info|surface|background|bg|card|panel|inverse|dark|light)(?:\.|$)/;
const DTCG_LEAF_MODE_PARENT_RE =
  /(?:^|[._-])(?:bg|background|surface|canvas|card|panel|text|fg|foreground|ink|border|stroke|outline|ring|divider|shadow|icon|theme|mode)(?:\d+)?(?:$|[._-])/;

function findThemeModeSegIndex(tok, byPath) {
  if (!tok || !tok.path) return -1;
  const parts = String(tok.path).split(".");
  const lowerPaths = getLowerTokenPathSet(byPath);
  return parts.findIndex((seg, sIdx) => {
    const low = seg.toLowerCase();
    if (low !== "light" && low !== "dark") return false;
    if (sIdx < parts.length - 1) return true;
    const tokType = typeof tok.type === "string" ? tok.type.toLowerCase() : "";
    if (NON_THEME_DTCG_LEAF_TYPES.has(tokType)) return false;
    if (typeof tok.value === "string" && /\blight-dark\s*\(/i.test(tok.value)) return false;
    const em = getTokenExtModes(tok);
    if (em && (getModeKey(em, "light") || getModeKey(em, "dark"))) return false;
    const parentPath = splitCamelDtcg(parts.slice(0, sIdx).join("."));
    if (parentPath && !DTCG_LEAF_MODE_PARENT_RE.test(parentPath) && !DTCG_ON_ROLE_RE.test(parentPath)) {
      return false;
    }
    const opp = low === "light" ? "dark" : "light";
    return lowerPaths.has([...parts.slice(0, sIdx), opp].join(".").toLowerCase());
  });
}

// DTCG 2025.10 color spaces (Color module, `colorSpace`), plus the CSS spellings tools commonly emit.
const DTCG_COLOR_SPACES = new Set([
  "srgb", "srgb-linear", "hsl", "hwb", "lab", "lch", "oklab", "oklch",
  "display-p3", "display-p3-linear", "a98-rgb", "prophoto-rgb", "rec2020", "xyz", "xyz-d65", "xyz-d50",
]);
const CSS_LENGTH_RE =
  /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?(?:px|rem|em|%|vh|vw|vmin|vmax|vi|vb|ch|ex|cap|ic|lh|rlh|pt|pc|cm|mm|in|q|dvh|dvw|svh|svw|lvh|lvw|cqw|cqh|cqi|cqb|cqmin|cqmax)$/i;
const fmtDtcgVal = (v) => {
  try {
    const s = JSON.stringify(v);
    if (s !== undefined) return s.length > 120 ? `${s.slice(0, 117)}...` : s;
  } catch {}
  try {
    return String(v);
  } catch {
    return "[object]";
  }
};
const safeScalarStr = (v) =>
  typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" || v == null ? String(v) : fmtDtcgVal(v);
const hasEmbeddedRef = (s) => /\{[^{}]+\}|\bvar\s*\(/i.test(s);

const isDtcgRefObj = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v) && typeof v.$ref === "string");
const DTCG_MODE_EXT_KEYS = new Set(["mode", "modes", "com.figma.mode", "com.figma.modes", "org.designtokens.mode"]);
function inferPointerTargetType(parentTypeRaw, rest) {
  if (!Array.isArray(rest) || rest.length === 0) return { known: true, type: parentTypeRaw ?? null };
  let sub = null;
  if (rest[0] === "$value" || rest[0] === "value") {
    sub = rest.slice(1);
  } else if (rest[0] === "$extensions" || rest[0] === "extensions") {
    const extRest = rest.slice(1);
    if (extRest.length >= 2 && DTCG_MODE_EXT_KEYS.has(extRest[0])) {
      if (extRest.length === 2 || (extRest.length === 3 && (extRest[2] === "$value" || extRest[2] === "value"))) {
        return { known: true, type: parentTypeRaw ?? null };
      }
      sub = extRest[2] === "$value" || extRest[2] === "value" ? extRest.slice(3) : extRest.slice(2);
    } else {
      return { known: false, type: null };
    }
  } else {
    return { known: false, type: null };
  }
  if (sub.length === 0) return { known: true, type: parentTypeRaw ?? null };
  const ptLow = typeof parentTypeRaw === "string" ? parentTypeRaw.trim().toLowerCase() : null;
  if (!ptLow) return { known: false, type: null };
  if (ptLow === "border" && sub.length === 1) {
    if (sub[0] === "color") return { known: true, type: "color" };
    if (sub[0] === "width") return { known: true, type: "dimension" };
    if (sub[0] === "style") return { known: true, type: "strokeStyle" };
  } else if (ptLow === "shadow") {
    const s = /^(?:0|[1-9]\d*)$/.test(sub[0]) ? sub.slice(1) : sub;
    if (s.length === 0) return { known: true, type: "shadow" };
    if (s.length === 1) {
      if (s[0] === "color") return { known: true, type: "color" };
      if (s[0] === "offsetX" || s[0] === "offsetY" || s[0] === "blur" || s[0] === "spread") {
        return { known: true, type: "dimension" };
      }
    }
  } else if (ptLow === "transition" && sub.length === 1) {
    if (sub[0] === "duration" || sub[0] === "delay") return { known: true, type: "duration" };
    if (sub[0] === "timingFunction") return { known: true, type: "cubicBezier" };
  } else if (ptLow === "typography" && sub.length === 1) {
    if (sub[0] === "fontFamily") return { known: true, type: "fontFamily" };
    if (sub[0] === "fontSize" || sub[0] === "letterSpacing") return { known: true, type: "dimension" };
    if (sub[0] === "fontWeight") return { known: true, type: "fontWeight" };
    if (sub[0] === "lineHeight") return { known: true, type: "number" };
  } else if (ptLow === "gradient") {
    const s = /^(?:0|[1-9]\d*)$/.test(sub[0]) ? sub.slice(1) : sub;
    if (s.length === 1) {
      if (s[0] === "color") return { known: true, type: "color" };
      if (s[0] === "position") return { known: true, type: "number" };
    }
  } else if (ptLow === "strokestyle" && sub.length === 2 && sub[0] === "dashArray" && /^(?:0|[1-9]\d*)$/.test(sub[1])) {
    return { known: true, type: "dimension" };
  } else if (ptLow === "color") {
    if (sub.length === 1 && sub[0] === "alpha") return { known: true, type: "number" };
    if (sub.length === 2 && sub[0] === "components" && /^[0-2]$/.test(sub[1])) return { known: true, type: "number" };
    if (sub.length === 1 && sub[0] === "hex") return { known: true, type: "color" };
  } else if ((ptLow === "dimension" || ptLow === "duration") && sub.length === 1 && sub[0] === "value") {
    return { known: true, type: "number" };
  } else if (ptLow === "cubicbezier" && sub.length === 1 && /^[0-3]$/.test(sub[0])) {
    return { known: true, type: "number" };
  }
  return { known: false, type: null };
}

// Component ranges of the DTCG color module, as [min, max] per component. Hue, xyz and the open-ended axes are not limited.
const UNIT_RANGE = [[0, 1], [0, 1], [0, 1]];
const PERCENT_TAIL_RANGE = [null, [0, 100], [0, 100]];
const DTCG_COMPONENT_RANGES = {
  srgb: UNIT_RANGE,
  "srgb-linear": UNIT_RANGE,
  "display-p3": UNIT_RANGE,
  "a98-rgb": UNIT_RANGE,
  "prophoto-rgb": UNIT_RANGE,
  rec2020: UNIT_RANGE,
  hsl: PERCENT_TAIL_RANGE,
  hwb: PERCENT_TAIL_RANGE,
  lab: [[0, 100]],
  lch: [[0, 100], [0, Infinity]],
  oklab: [[0, 1]],
  oklch: [[0, 1], [0, Infinity]],
};

// A color that only the browser knows: a system color, `currentColor`, a CSS-wide keyword, or a value from elsewhere.
const CSS_UNKNOWN_COLOR_RE =
  /^\s*(?:inherit|initial|unset|revert|revert-layer|none)\s*$|\b(?:var|env|attr)\(|\{|(?<![\w-])(?:currentcolor|accentcolor(?:text)?|activetext|button(?:border|face|text)|canvas(?:text)?|field(?:text)?|graytext|highlight(?:text)?|linktext|mark(?:text)?|selecteditem(?:text)?|visitedtext)(?![\w-])/i;

/** Returns null when `val` is a well-formed DTCG color value, otherwise a short reason. Aliases are handled by the caller. */
export function dtcgColorValueProblem(val) {
  if (typeof val === "string") {
    const s = val.trim();
    if (!s) return "empty string";
    if (hasEmbeddedRef(s)) return null;
    if (/^#/.test(s) && !/^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(s)) {
      return /^#[0-9a-f]*$/i.test(s) ? `${s.length - 1}-digit hex; hex colors need 3, 4, 6 or 8 digits` : "hex color with non-hex characters";
    }
    if (!parseCssColorToRgba(s)) return "not a parseable color";
    const fnSrc = s.includes("/*") ? stripCssComments(s).trim() : s;
    const fn = /^(rgba?|hsla?)\s*\(([^()]*)\)$/i.exec(fnSrc);
    if (fn && !/^from\s+/i.test(fn[2].trim())) {
      const parts = stripCssComments(fn[2]).split(/[\s,/]+/).filter(Boolean);
      const isRgb = fn[1].toLowerCase().startsWith("rgb");
      for (let i = 0; i < Math.min(parts.length, 4); i++) {
        const p = parts[i];
        if (p.toLowerCase() === "none") continue;
        const pct = p.endsWith("%");
        const n = Number.parseFloat(p);
        if (!Number.isFinite(n)) continue;
        if (i === 3) {
          if (n < 0 || (pct ? n > 100 : n > 1)) return `alpha ${p} is outside 0-1 / 0%-100%`;
        } else if (isRgb) {
          if (n < 0 || (pct ? n > 100 : n > 255)) return `channel ${p} is outside 0-255 / 0%-100%`;
        } else if (i > 0 && (n < 0 || n > 100)) {
          return `saturation/lightness ${p} is outside 0%-100%`;
        }
      }
    }
    return null;
  }
  if (val && typeof val === "object" && !Array.isArray(val)) {
    if (typeof val.$ref === "string") return null;
    const cs = val.colorSpace;
    if (typeof cs !== "string" || !DTCG_COLOR_SPACES.has(cs.trim().toLowerCase())) {
      return cs === undefined ? "color object without colorSpace" : `unknown colorSpace ${fmtDtcgVal(cs)}`;
    }
    const comps = val.components;
    if (!Array.isArray(comps) || comps.length !== 3) {
      return `components must be an array of 3 numbers (got ${Array.isArray(comps) ? `${comps.length} items` : fmtDtcgVal(comps)})`;
    }
    const badComp = comps.find((c) => !(typeof c === "number" && Number.isFinite(c)) && c !== "none" && !(typeof c === "string" && aliasTarget(c)) && !isDtcgRefObj(c));
    if (badComp !== undefined) return `non-numeric component ${fmtDtcgVal(badComp)}`;
    // A thousandth of slack: converters write 1.0000001 for white.
    const ranges = DTCG_COMPONENT_RANGES[cs.trim().toLowerCase()] || [];
    const over = comps.findIndex((c, i) => typeof c === "number" && ranges[i] && (c < ranges[i][0] - 0.001 || c > ranges[i][1] + 0.001));
    if (over !== -1) {
      const [min, max] = ranges[over];
      return `component ${comps[over]} is ${max === Infinity ? "below 0" : `outside ${min}-${max}`} for ${cs.trim()}`;
    }
    if (hasOwn(val, "alpha") && !(typeof val.alpha === "number" && val.alpha >= 0 && val.alpha <= 1) && !(typeof val.alpha === "string" && aliasTarget(val.alpha)) && !isDtcgRefObj(val.alpha)) {
      return `alpha ${fmtDtcgVal(val.alpha)} must be a number from 0 to 1`;
    }
    if (hasOwn(val, "hex") && !(typeof val.hex === "string" && /^#[0-9a-f]{6}$/i.test(val.hex.trim()))) {
      return `hex ${fmtDtcgVal(val.hex)} must be a 6-digit hex color`;
    }
    return null;
  }
  return `${Array.isArray(val) ? "array" : typeof val} is not a color`;
}

/** Returns null when `val` is a well-formed DTCG dimension value, otherwise a short reason. Aliases are handled by the caller. */
export function dtcgDimensionValueProblem(val) {
  if (typeof val === "number") return val === 0 ? null : "unitless number; a non-zero dimension needs a unit";
  if (typeof val === "string") {
    const s = val.trim();
    if (!s) return "empty string";
    if (s === "0" || hasEmbeddedRef(s) || /^(?:calc|clamp|min|max)\s*\(/i.test(s) || CSS_LENGTH_RE.test(s)) return null;
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(s)) return "unitless number; a non-zero dimension needs a unit";
    return "not a number with a unit";
  }
  if (val && typeof val === "object" && !Array.isArray(val)) {
    if (typeof val.$ref === "string") return null;
    const numOk = (typeof val.value === "number" && Number.isFinite(val.value)) || (typeof val.value === "string" && aliasTarget(val.value)) || isDtcgRefObj(val.value);
    if (!numOk) return `dimension object value ${fmtDtcgVal(val.value)} must be a number`;
    if (val.unit !== "px" && val.unit !== "rem") return `unit ${fmtDtcgVal(val.unit)} must be "px" or "rem"`;
    return null;
  }
  return `${Array.isArray(val) ? "array" : typeof val} is not a dimension`;
}

// DTCG 2025.10 Format module, fontWeight: a number in [1, 1000] or one of these case-sensitive keyword aliases.
const DTCG_FONT_WEIGHT_KEYWORDS = new Map([
  ["thin", 100], ["hairline", 100], ["extra-light", 200], ["ultra-light", 200], ["light", 300],
  ["normal", 400], ["regular", 400], ["book", 400], ["medium", 500], ["semi-bold", 600], ["demi-bold", 600], ["bold", 700],
  ["extra-bold", 800], ["ultra-bold", 800], ["black", 900], ["heavy", 900], ["extra-black", 950], ["ultra-black", 950],
]);
const FONT_WEIGHT_BY_NAME = new Map([...DTCG_FONT_WEIGHT_KEYWORDS].map(([name, weight]) => [name.replace("-", ""), weight]));

/** The number of a font weight given as a number, a numeric string or a name in any spelling ("semi-bold", "SemiBold", "Semi Bold"), else null. */
export function fontWeightNumber(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  if (typeof val !== "string") return null;
  const s = val.trim();
  if (/^(?:\d+\.?\d*|\.\d+)$/.test(s)) return Number(s);
  return FONT_WEIGHT_BY_NAME.get(s.toLowerCase().replace(/[\s_-]+/g, "")) ?? null;
}

const CSS_FAMILY_NAME_RE = /^(?:"[^"]*"|'[^']*'|-?[a-z_\u0080-\uffff][\w\u0080-\uffff-]*(?:\s+-?[a-z_\u0080-\uffff][\w\u0080-\uffff-]*)*|var\(.*\))$/i;
/** A fontFamily value (a name, a comma-separated stack or a list of names) as CSS: a name that CSS cannot read bare ("Exo 2") is quoted. */
export function cssFontFamily(val) {
  const names = Array.isArray(val) ? val.map(safeScalarStr) : splitCssTopLevel(safeScalarStr(val), ",");
  // A name with both kinds of quotes needs an escape, which the exports refuse, as they refuse any backslash.
  const quoted = (name) => (!name.includes('"') ? `"${name}"` : !name.includes("'") ? `'${name}'` : JSON.stringify(name));
  return names
    .map((name) => name.trim())
    .map((name) => (CSS_FAMILY_NAME_RE.test(name) && !(Array.isArray(val) && /^[^"'].*\s/.test(name)) ? name : quoted(name)))
    .join(", ");
}

/** Returns null when `val` is a well-formed DTCG fontWeight value, otherwise a short reason. Aliases are handled by the caller. */
export function dtcgFontWeightValueProblem(val) {
  if (typeof val === "number") {
    if (!Number.isFinite(val)) return "not a finite number";
    return val >= 1 && val <= 1000 ? null : `${val} is outside 1-1000`;
  }
  if (typeof val === "string") {
    const s = val.trim();
    if (!s) return "empty string";
    if (hasEmbeddedRef(s)) return null;
    if (DTCG_FONT_WEIGHT_KEYWORDS.has(s)) return null;
    if (DTCG_FONT_WEIGHT_KEYWORDS.has(s.toLowerCase())) return `keyword ${fmtDtcgVal(s)} must be lowercase`;
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(s)) return "numeric string; a font weight is a number, not a string";
    return "not a font weight keyword";
  }
  return `${Array.isArray(val) ? "array" : typeof val} is not a font weight`;
}

// Properties the DTCG format defines on tokens and groups ($schema and $extends included), plus $root (reserved token name).
const DTCG_DEFINED_PROPS = new Set(["$value", "$type", "$description", "$extensions", "$deprecated", "$ref", "$schema", "$extends", "$root"]);
// Document-root keys written by Tokens Studio exports; tolerated at the root only.
const DTCG_ROOT_TOOL_PROPS = new Set(["$themes", "$metadata"]);

/**
 * Invalid token and group names in a raw DTCG tree (dsaf/dtcg-invalid-name): names containing ".", "{" or "}", and
 * "$"-prefixed keys the format does not define. Does not look inside $value or $extensions, and skips un-prefixed keys
 * inside a token (dsaf/dtcg-legacy-key owns those). Returns [{ segs, key, reason }], segs being the key path from the root.
 */
export function dtcgNameIssues(tree) {
  const out = [];
  const walk = (node, segs, depth) => {
    if (depth > MAX_EXTENDS_DEPTH || !node || typeof node !== "object" || Array.isArray(node)) return;
    const isToken = segs.length > 0 && isTokenLeafObject(node);
    for (const [k, v] of Object.entries(node)) {
      if (DANGEROUS_OBJ_KEYS.has(k)) continue;
      const keySegs = [...segs, k];
      if (k.startsWith("$")) {
        if (DTCG_DEFINED_PROPS.has(k)) {
          if (k === "$root" && v && typeof v === "object" && !Array.isArray(v)) walk(v, keySegs, depth + 1);
          continue;
        }
        if (segs.length === 0 && DTCG_ROOT_TOOL_PROPS.has(k)) continue;
        out.push({ segs: keySegs, key: k, reason: `"${k}" is not a property the DTCG format defines, and names must not begin with "$"` });
        continue;
      }
      if (isToken || k === "extensions") continue;
      const bad = [...new Set([...k].filter((ch) => ch === "." || ch === "{" || ch === "}"))];
      if (bad.length > 0) {
        out.push({ segs: keySegs, key: k, reason: `contains ${bad.map((ch) => `"${ch}"`).join(", ")}, which ${bad.length > 1 ? "are" : "is"} reserved for alias paths` });
      }
      if (v && typeof v === "object" && !Array.isArray(v)) walk(v, keySegs, depth + 1);
    }
  };
  walk(tree, [], 0);
  return out;
}

// Containers nested deeper than this get no key lines: the token walks stop at MAX_EXTENDS_DEPTH objects, so a key
// below this depth can never be the subject of a finding, and callers fall back to line 1 for any path without a line.
const JSON_KEY_LINE_MAX_DEPTH = MAX_EXTENDS_DEPTH * 2;

/**
 * Maps a key path (array of keys from the document root) to the 1-based line of that key in JSON text.
 * Returns a lookup function; unknown paths give null, as do keys nested deeper than JSON_KEY_LINE_MAX_DEPTH containers.
 * Tolerant: stops quietly on malformed input. One pass, no recursion; the key paths are kept as a trie of Maps, so
 * time and memory stay linear in the size of the text however deep it nests.
 */
export function jsonKeyLineIndex(text) {
  const root = new Map(); // key -> { line, kids: Map | null }
  const src = String(text ?? "");
  let i = 0;
  let line = 1;
  const stack = []; // { kind: "obj" | "arr", node: Map | null, entry, idx }
  const readString = () => {
    let s = "";
    i++;
    while (i < src.length && src[i] !== '"') {
      if (src[i] === "\\") {
        const n = src[i + 1];
        if (n === "u") {
          s += String.fromCharCode(Number.parseInt(src.slice(i + 2, i + 6), 16) || 0);
          i += 6;
          continue;
        }
        s += n === "n" ? "\n" : n === "t" ? "\t" : n === "r" ? "\r" : n === "b" ? "\b" : n === "f" ? "\f" : n;
        i += 2;
        continue;
      }
      if (src[i] === "\n") line++;
      s += src[i++];
    }
    i++;
    return s;
  };
  const top = () => stack[stack.length - 1];
  const entryIn = (node, key, keyLine) => {
    let e = node.get(key);
    if (!e) {
      e = { line: keyLine, kids: null };
      node.set(key, e);
    } else if (keyLine != null) {
      // A repeated object key: JSON.parse keeps the last occurrence, so the index must point there too.
      e.line = keyLine;
      e.kids = null;
    }
    return e;
  };
  // The Map that will hold the keys of a container opening at the current position, or null past the depth cap.
  const childNode = () => {
    const t = top();
    if (!t) return root;
    if (!t.node || stack.length >= JSON_KEY_LINE_MAX_DEPTH) return null;
    const e = t.kind === "obj" ? t.entry : entryIn(t.node, String(t.idx), null);
    if (!e) return null;
    e.kids ??= new Map();
    return e.kids;
  };
  let expectKey = false;
  while (i < src.length) {
    const c = src[i];
    if (c === "\n") {
      line++;
      i++;
    } else if (c === "{") {
      stack.push({ kind: "obj", node: childNode(), entry: null, idx: 0 });
      expectKey = true;
      i++;
    } else if (c === "[") {
      stack.push({ kind: "arr", node: childNode(), entry: null, idx: 0 });
      expectKey = false;
      i++;
    } else if (c === "}" || c === "]") {
      stack.pop();
      expectKey = false;
      i++;
    } else if (c === ",") {
      const t = top();
      if (t?.kind === "obj") expectKey = true;
      else if (t) t.idx++;
      i++;
    } else if (c === '"') {
      const keyLine = line;
      const s = readString();
      const t = top();
      if (expectKey && t?.kind === "obj") {
        t.entry = t.node ? entryIn(t.node, s, keyLine) : null;
        expectKey = false;
      }
    } else {
      i++;
    }
  }
  const lookup = (segs) => {
    if (!Array.isArray(segs) || segs.length === 0) return null;
    let node = root;
    let e = null;
    for (const seg of segs) {
      e = node?.get(String(seg));
      if (!e) return null;
      node = e.kids;
    }
    return e.line ?? null;
  };
  // The deepest key of `segs` that has a line (the path itself, else its nearest ancestor), in one walk:
  // { line, depth } (depth = number of keys of that prefix), or null when not even the first key has one.
  lookup.nearest = (segs) => {
    if (!Array.isArray(segs)) return null;
    let node = root;
    let best = null;
    for (let d = 0; d < segs.length; d++) {
      const e = node?.get(String(segs[d]));
      if (!e) break;
      if (e.line != null) best = { line: e.line, depth: d + 1 };
      node = e.kids;
    }
    return best;
  };
  return lookup;
}

const DTCG_STROKE_STYLE_KEYWORDS = new Set(["solid", "dashed", "dotted", "double", "groove", "ridge", "outset", "inset"]);
const DTCG_LINE_CAPS = new Set(["round", "butt", "square"]);

function dtcgDurationValueProblem(val) {
  if (typeof val === "string") {
    const s = val.trim();
    return hasEmbeddedRef(s) || /^(?:\d+\.?\d*|\.\d+)(?:ms|s)$/i.test(s) ? null : "not a duration such as \"200ms\"";
  }
  if (val && typeof val === "object" && !Array.isArray(val)) {
    if (typeof val.$ref === "string") return null;
    if (!(typeof val.value === "number" && Number.isFinite(val.value)) && !(typeof val.value === "string" && aliasTarget(val.value)) && !isDtcgRefObj(val.value)) {
      return `duration object value ${fmtDtcgVal(val.value)} must be a number`;
    }
    return val.unit === "ms" || val.unit === "s" ? null : `unit ${fmtDtcgVal(val.unit)} must be "ms" or "s"`;
  }
  return `${Array.isArray(val) ? "array" : typeof val} is not a duration`;
}

function dtcgCubicBezierValueProblem(val) {
  if (!Array.isArray(val) || val.length !== 4) return "must be an array of 4 numbers";
  for (let i = 0; i < 4; i++) {
    const n = val[i];
    if ((typeof n === "string" && aliasTarget(n)) || isDtcgRefObj(n)) continue;
    if (!(typeof n === "number" && Number.isFinite(n))) return `non-numeric control point ${fmtDtcgVal(n)}`;
    if ((i === 0 || i === 2) && (n < 0 || n > 1)) return `x${i === 0 ? 1 : 2} ${n} is outside 0-1`;
  }
  return null;
}

function dtcgStrokeStyleValueProblem(val) {
  if (typeof val === "string") return DTCG_STROKE_STYLE_KEYWORDS.has(val.trim()) ? null : `${fmtDtcgVal(val)} is not a stroke style keyword`;
  if (val && typeof val === "object" && !Array.isArray(val)) {
    const missing = ["dashArray", "lineCap"].filter((k) => !hasOwn(val, k));
    if (missing.length > 0) return `missing ${missing.join(", ")}`;
    if (!Array.isArray(val.dashArray) || val.dashArray.length === 0) return "dashArray must be a non-empty array of dimensions";
    for (const d of val.dashArray) {
      if ((typeof d === "string" && aliasTarget(d)) || isDtcgRefObj(d)) continue;
      const r = dtcgDimensionValueProblem(d);
      if (r) return `dashArray item ${fmtDtcgVal(d)}: ${r}`;
    }
    if (!((typeof val.lineCap === "string" && aliasTarget(val.lineCap)) || isDtcgRefObj(val.lineCap)) && !DTCG_LINE_CAPS.has(val.lineCap)) {
      return `lineCap ${fmtDtcgVal(val.lineCap)} must be "round", "butt" or "square"`;
    }
    return null;
  }
  return `${Array.isArray(val) ? "array" : typeof val} is not a stroke style`;
}

function dtcgFontFamilyValueProblem(val) {
  if (typeof val === "string") return val.trim() ? null : "empty string";
  if (Array.isArray(val)) {
    if (val.length === 0) return "empty array";
    return val.every((f) => typeof f === "string" && f.trim()) ? null : "array items must be non-empty font names";
  }
  return `${typeof val} is not a font family`;
}

// Sub-value kinds of DTCG composite types: the $type an alias must point at, and the literal check. `fontWeight` only
// checks presence and alias type; its literal value belongs to dsaf/dtcg-invalid-font-weight.
const DTCG_SUB_KINDS = Object.assign(Object.create(null), {
  color: { type: "color", check: dtcgColorValueProblem },
  dimension: { type: "dimension", check: dtcgDimensionValueProblem },
  duration: { type: "duration", check: dtcgDurationValueProblem },
  cubicBezier: { type: "cubicbezier", check: dtcgCubicBezierValueProblem },
  strokeStyle: { type: "strokestyle", check: dtcgStrokeStyleValueProblem },
  fontFamily: { type: "fontfamily", check: dtcgFontFamilyValueProblem },
  fontWeight: { type: "fontweight", check: () => null },
  number: { type: "number", check: (v) => (typeof v === "number" && Number.isFinite(v) ? null : `${fmtDtcgVal(v)} is not a number`) },
  // A gradient stop position outside 0-1 is valid: the DTCG format says to treat it as clamped to that range.
  position: { type: "number", check: (v) => (typeof v === "number" && Number.isFinite(v) ? null : `${fmtDtcgVal(v)} is not a number`) },
});

/** Checks one composite object against { prop: kind }; returns problem strings prefixed with `label`. */
function dtcgCompositeObjectProblems(obj, spec, label, subAliasType) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return [`${label || "value"} is ${Array.isArray(obj) ? "an array" : fmtDtcgVal(obj)}, expected an object with ${Object.keys(spec).join(", ")}`];
  }
  const problems = [];
  const pre = label ? `${label}.` : "";
  for (const [prop, kindName] of Object.entries(spec)) {
    if (!hasOwn(DTCG_SUB_KINDS, kindName)) continue;
    const kind = DTCG_SUB_KINDS[kindName];
    if (!hasOwn(obj, prop)) {
      problems.push(`missing ${pre}${prop}`);
      continue;
    }
    const v = obj[prop];
    if ((typeof v === "string" && aliasTarget(v)) || isDtcgRefObj(v)) {
      const types = subAliasType(v);
      if (types && types.size > 0 && !types.has(kind.type)) {
        problems.push(`${pre}${prop} ${fmtDtcgVal(v)} points at a '${[...types][0]}' token, expected '${kind.type}'`);
      }
      continue;
    }
    const reason = kind.check(v);
    if (reason) problems.push(`${pre}${prop} ${fmtDtcgVal(v)}: ${reason}`);
  }
  return problems;
}

/** Checks a composite that may be one object or an array of objects and aliases (shadow, gradient). */
function dtcgCompositeListProblems(val, spec, aliasType, label, subAliasType, { allowSingle }) {
  if (!Array.isArray(val)) {
    return allowSingle ? dtcgCompositeObjectProblems(val, spec, "", subAliasType) : [`value is ${fmtDtcgVal(val)}, expected an array of ${label} objects`];
  }
  if (val.length === 0) return [`value is an empty array, expected at least one ${label}`];
  const problems = [];
  val.forEach((item, idx) => {
    const itemLabel = `${label}[${idx}]`;
    if ((typeof item === "string" && aliasTarget(item)) || isDtcgRefObj(item)) {
      const types = subAliasType(item);
      if (types && types.size > 0 && !types.has(aliasType)) problems.push(`${itemLabel} ${fmtDtcgVal(item)} points at a '${[...types][0]}' token, expected '${aliasType}'`);
      return;
    }
    problems.push(...dtcgCompositeObjectProblems(item, spec, itemLabel, subAliasType));
  });
  return problems;
}

const DTCG_SHADOW_SPEC = { color: "color", offsetX: "dimension", offsetY: "dimension", blur: "dimension", spread: "dimension" };
const DTCG_GRADIENT_STOP_SPEC = { color: "color", position: "position" };
const withInsetCheck = (val, problems) => {
  const items = Array.isArray(val) ? val.map((v, i) => [v, `shadow[${i}].`]) : [[val, ""]];
  for (const [it, pre] of items) {
    if (it && typeof it === "object" && !Array.isArray(it) && hasOwn(it, "inset") && typeof it.inset !== "boolean") {
      problems.push(`${pre}inset ${fmtDtcgVal(it.inset)}: must be true or false`);
    }
  }
  return problems;
};
// Single-value types without a rule of their own, keyed by lowercase $type: the check a composite runs on the same kind.
const DTCG_SINGLE_KINDS = Object.assign(Object.create(null), { duration: "duration", cubicbezier: "cubicBezier", number: "number", fontfamily: "fontFamily" });
const DTCG_SINGLE_EXPECTED = {
  duration: 'a number with the unit "ms" or "s"',
  cubicbezier: "four numbers, the first and third from 0 to 1",
  number: "a JSON number",
  fontfamily: "a font name or an array of font names",
};
// Keyed by lowercase $type. Each returns a list of problems (empty when the composite is well formed).
const DTCG_COMPOSITE_CHECKS = Object.assign(Object.create(null), {
  shadow: (val, sat) => withInsetCheck(val, dtcgCompositeListProblems(val, DTCG_SHADOW_SPEC, "shadow", "shadow", sat, { allowSingle: true })),
  border: (val, sat) => dtcgCompositeObjectProblems(val, { color: "color", width: "dimension", style: "strokeStyle" }, "", sat),
  transition: (val, sat) => dtcgCompositeObjectProblems(val, { duration: "duration", delay: "duration", timingFunction: "cubicBezier" }, "", sat),
  typography: (val, sat) =>
    dtcgCompositeObjectProblems(val, { fontFamily: "fontFamily", fontSize: "dimension", fontWeight: "fontWeight", letterSpacing: "dimension", lineHeight: "number" }, "", sat),
  gradient: (val, sat) => dtcgCompositeListProblems(val, DTCG_GRADIENT_STOP_SPEC, "gradient", "stop", sat, { allowSingle: false }),
  strokestyle: (val) => {
    const r = dtcgStrokeStyleValueProblem(val);
    return r ? [r] : [];
  },
});

export function validateDtcgTokens(source) {
  const tokens = Array.isArray(source) ? source : flattenTokens(source);
  const byPath = new Map(tokens.map((t) => [t.path, t]));
  const baseRefsByPath = new Map();
  const refsByPath = new Map();
  const modeNames = new Set();
  const extModeRefsByPath = new Map();
  let hasLightModeTokens = false;
  let hasDarkModeTokens = false;
  for (const t of tokens) {
    const tModeIdx = findThemeModeSegIndex(t, byPath);
    if (tModeIdx !== -1) {
      const mSegLow = t.path.split(".")[tModeIdx].toLowerCase();
      if (mSegLow === "light") hasLightModeTokens = true;
      else if (mSegLow === "dark") hasDarkModeTokens = true;
    }
    const valRefs = collectRefsWithModeHints(t.value, byPath, null);
    const refT = t.ref ? pointerTarget(t.ref, byPath) : null;
    const rawTRef = typeof t.ref === "string" && t.ref.trim().startsWith("#/") ? t.ref.trim() : null;
    const baseRefs = refT ? [...valRefs, { target: refT, modeKey: null, rawRef: rawTRef }] : [...valRefs];
    baseRefsByPath.set(t.path, baseRefs);
    const extMode = getTokenExtModes(t);
    const extModeEntries = [];
    if (extMode) {
      for (const [mk, mv] of Object.entries(extMode)) {
        const mkLow = mk.toLowerCase();
        if (mkLow === "light") hasLightModeTokens = true;
        if (mkLow === "dark") hasDarkModeTokens = true;
        modeNames.add(mkLow);
        const modeHint = mkLow === "light" || mkLow === "dark" ? mkLow : null;
        for (const rEntry of collectRefsWithModeHints(mv, byPath, modeHint)) {
          extModeEntries.push({ target: rEntry.target, modeKey: rEntry.modeKey || modeHint, rawRef: rEntry.rawRef || null });
        }
      }
    }
    extModeRefsByPath.set(t.path, extModeEntries);
    refsByPath.set(t.path, [...baseRefs.map((e) => e.target), ...extModeEntries.map((e) => e.target)]);
  }

  const typeByPath = new Map();
  const issues = [...(Array.isArray(tokens[DTCG_EXTENDS_ISSUES]) ? tokens[DTCG_EXTENDS_ISSUES] : [])];
  const circularSeen = new Set();

  const actualModePrefixes = new Set(["light", "dark"]);
  for (const [k, tObj] of byPath.entries()) {
    const kModeIdx = findThemeModeSegIndex(tObj, byPath);
    if (kModeIdx !== -1) actualModePrefixes.add(k.split(".")[kModeIdx]);
  }
  const collectScopedModeHits = (target, modePrefix) => {
    const hits = [];
    const pref = `${modePrefix}.${target}`;
    if (byPath.has(pref)) hits.push(pref);
    for (let dotIdx = target.indexOf("."); dotIdx !== -1; dotIdx = target.indexOf(".", dotIdx + 1)) {
      const mid = `${target.slice(0, dotIdx)}.${modePrefix}.${target.slice(dotIdx + 1)}`;
      if (byPath.has(mid)) hits.push(mid);
    }
    const suf = `${target}.${modePrefix}`;
    if (byPath.has(suf)) hits.push(suf);
    return hits;
  };
  const collectMatchingModes = (target, wantLower) => {
    const seen = new Set();
    const ordered = [...actualModePrefixes].filter((m) => m.toLowerCase() === wantLower);
    const out = [];
    for (const mp of ordered) {
      for (const h of collectScopedModeHits(target, mp)) {
        if (!seen.has(h)) {
          seen.add(h);
          out.push(h);
        }
      }
    }
    return out;
  };
  const getCallerMode = (callerPath = "") => {
    const pStr = String(callerPath || "");
    const callerTok = byPath.get(pStr);
    if (callerTok) {
      const mIdx = findThemeModeSegIndex(callerTok, byPath);
      return mIdx !== -1 ? pStr.split(".")[mIdx] : null;
    }
    const m = /(?:^|\.)(light|dark)(?:\.|$)/i.exec(pStr);
    return m ? m[1] : null;
  };
  const resolveRefTargets = (target, callerPath = "", explicitMode = null, requireFullModeParity = false) => {
    if (!target) return [];
    if (/(?:^|\.)(?:light|dark)\./i.test(target)) {
      return byPath.has(target) ? [target] : [];
    }
    const callerMode = explicitMode || getCallerMode(callerPath);
    if (callerMode) {
      const exactScoped = collectScopedModeHits(target, callerMode);
      const fallbackScoped = collectMatchingModes(target, callerMode.toLowerCase());
      const scoped = [...new Set([...exactScoped, ...fallbackScoped])];
      if (scoped.length > 0) return scoped;
      return byPath.has(target) ? [target] : [];
    }
    if (byPath.has(target)) return [target];
    const lightHits = collectMatchingModes(target, "light");
    const darkHits = collectMatchingModes(target, "dark");
    const needLight = hasLightModeTokens || !hasDarkModeTokens;
    const needDark = hasDarkModeTokens || !hasLightModeTokens;
    if (
      requireFullModeParity &&
      ((needLight && lightHits.length === 0) || (needDark && darkHits.length === 0))
    ) {
      return [];
    }
    return [...new Set([...lightHits, ...darkHits])];
  };
  const resolvePointerTargetEntries = (rawRef, callerPath = "", explicitMode = null, requireFullModeParity = false) => {
    if (typeof rawRef !== "string" || !rawRef.startsWith("#/")) {
      return rawRef ? resolveRefTargets(rawRef, callerPath, explicitMode, requireFullModeParity).map((path) => ({ path, rest: [] })) : [];
    }
    const segs = rawRef
      .slice(2)
      .split("/")
      .filter(Boolean)
      .map((p) => p.replaceAll("~1", "/").replaceAll("~0", "~"));
    const callerOwnMode = getCallerMode(callerPath);
    const callerHasExplicitMode = Boolean(callerOwnMode);
    const effMode = explicitMode || (callerOwnMode ? callerOwnMode.toLowerCase() : null);
    const tokHasSubForMode = (tok, sub, modeName = null) => {
      if (!tok) return false;
      if (modeName) {
        const extModes = getTokenExtModes(tok);
        const mk = getModeKey(extModes, modeName);
        if (mk !== null) {
          const mv = unwrapModeEntry(extModes[mk]);
          if (mv !== undefined && traversePointerSubPath(mv, sub).found) return true;
        }
        return traversePointerSubPath(tok.value, sub).found;
      }
      if (traversePointerSubPath(tok.value, sub).found) return true;
      const extModes = getTokenExtModes(tok);
      if (!extModes) return false;
      return Object.keys(extModes).some((mk) => {
        const mv = unwrapModeEntry(extModes[mk]);
        return mv !== undefined && traversePointerSubPath(mv, sub).found;
      });
    };
    for (let i = segs.length; i > 0; i--) {
      const candidate = segs.slice(0, i).filter((seg) => seg !== "$root").join(".");
      if (!candidate) continue;
      const candTargets = resolveRefTargets(candidate, callerPath, explicitMode, requireFullModeParity);
      if (candTargets.length === 0) continue;
      const rest = segs.slice(i);
      if (rest.length === 0) return candTargets.map((path) => ({ path, rest }));
      if (rest[0] === "$value" || rest[0] === "value") {
        const sub = rest.slice(1);
        if (sub.length === 0) return candTargets.map((path) => ({ path, rest }));
        const matching = candTargets.filter((cp) => tokHasSubForMode(byPath.get(cp), sub, effMode));
        if (requireFullModeParity) {
          const allMatch = matching.length === candTargets.length;
          const unscopedBaseOk =
            Boolean(effMode) ||
            matching.every((cp) => {
              const tObj = byPath.get(cp);
              if (traversePointerSubPath(tObj?.value, sub).found) return true;
              const extModes = getTokenExtModes(tObj);
              if (!extModes) return false;
              const hasThemeExt = Boolean(getModeKey(extModes, "light") || getModeKey(extModes, "dark"));
              if (hasThemeExt) {
                return (
                  (!hasLightModeTokens || tokHasSubForMode(tObj, sub, "light")) &&
                  (!hasDarkModeTokens || tokHasSubForMode(tObj, sub, "dark"))
                );
              }
              return Object.keys(extModes).length > 0;
            });
          const hasNeededModes =
            callerHasExplicitMode ||
            Boolean(explicitMode) ||
            ((!hasLightModeTokens || candTargets.some((cp) => getCallerMode(cp)?.toLowerCase() === "light")) &&
              (!hasDarkModeTokens || candTargets.some((cp) => getCallerMode(cp)?.toLowerCase() === "dark")));
          if (allMatch && (hasNeededModes || (byPath.has(candidate) && unscopedBaseOk))) {
            return matching.map((path) => ({ path, rest }));
          }
          continue;
        }
        if (matching.length > 0) return matching.map((path) => ({ path, rest }));
        continue;
      }
      if (rest[0] === "$extensions" || rest[0] === "extensions") {
        const sub = rest.slice(1);
        const matching = candTargets.filter((cp) => traversePointerSubPath(byPath.get(cp)?.rawExtensions, sub).found);
        if (requireFullModeParity ? matching.length === candTargets.length : matching.length > 0) {
          return matching.map((path) => ({ path, rest }));
        }
      }
    }
    return [];
  };
  const resolvePointerRefTargets = (rawRef, callerPath = "", explicitMode = null, requireFullModeParity = false) =>
    resolvePointerTargetEntries(rawRef, callerPath, explicitMode, requireFullModeParity).map((e) => e.path);
  const resolveEntryTargetsWithMeta = (entry, callerPath = "", explicitMode = null, requireFullModeParity = false) =>
    entry.rawRef
      ? resolvePointerTargetEntries(entry.rawRef, callerPath, explicitMode, requireFullModeParity)
      : resolveRefTargets(entry.target, callerPath, explicitMode, requireFullModeParity).map((path) => ({ path, rest: [] }));
  const resolveEntryTargets = (entry, callerPath = "", explicitMode = null, requireFullModeParity = false) =>
    entry.rawRef
      ? resolvePointerRefTargets(entry.rawRef, callerPath, explicitMode, requireFullModeParity)
      : resolveRefTargets(entry.target, callerPath, explicitMode, requireFullModeParity);

  function resolveType(tok, externalSeen = new Set(), depth = 0) {
    if (!tok) return null;
    if (typeByPath.has(tok.path)) return typeByPath.get(tok.path);
    if (externalSeen.has(tok.path)) return tok.type ?? null;
    const chain = [];
    const seen = new Set(externalSeen);
    let cur = tok;
    let resolved = null;
    while (cur) {
      if (typeByPath.has(cur.path)) {
        resolved = typeByPath.get(cur.path);
        break;
      }
      if (seen.has(cur.path)) {
        resolved = cur.type ?? null;
        break;
      }
      chain.push(cur);
      seen.add(cur.path);
      const rawValRef =
        cur.value && typeof cur.value === "object" && typeof cur.value.$ref === "string" ? cur.value.$ref.trim() : null;
      const rawTokRef = rawValRef || (typeof cur.ref === "string" ? cur.ref.trim() : null);
      if (rawTokRef && rawTokRef.startsWith("#/")) {
        const hitEntries = resolvePointerTargetEntries(rawTokRef, cur.path);
        const subHit = hitEntries.find((e) => !seen.has(e.path) && e.rest && e.rest.length > 0);
        if (subHit && byPath.has(subHit.path)) {
          const parentType = depth < MAX_EXTENDS_DEPTH ? resolveType(byPath.get(subHit.path), seen, depth + 1) : byPath.get(subHit.path)?.type ?? null;
          const inf = inferPointerTargetType(parentType, subHit.rest);
          resolved = inf.known ? inf.type : null;
          break;
        }
      }
      const valRefTarget = rawValRef ? pointerTarget(rawValRef, byPath) : null;
      const target = aliasTarget(cur.value) ?? valRefTarget ?? (cur.ref ? pointerTarget(cur.ref, byPath) : null);
      const targets =
        rawTokRef && rawTokRef.startsWith("#/")
          ? resolvePointerRefTargets(rawTokRef, cur.path)
          : target
          ? resolveRefTargets(target, cur.path)
          : [];
      const nextTarget = targets.find((rt) => !seen.has(rt));
      if (nextTarget && byPath.has(nextTarget)) {
        cur = byPath.get(nextTarget);
        continue;
      }
      if (!nextTarget && cur.type == null && cur.value === null && !cur.ref && depth < MAX_EXTENDS_DEPTH) {
        for (const entry of extModeRefsByPath.get(cur.path) ?? []) {
          const modeTargets = resolveEntryTargets(entry, cur.path, entry.modeKey);
          const mt = modeTargets.find((rt) => rt !== cur.path && !seen.has(rt));
          if (!mt || !byPath.has(mt)) continue;
          const candType = resolveType(byPath.get(mt), seen, depth + 1);
          if (candType) {
            resolved = candType;
            break;
          }
        }
      } else if (
        !nextTarget &&
        cur.type == null &&
        typeof cur.value === "string" &&
        /^(?:light-dark|color-mix)\s*\(/i.test(cur.value.trim()) &&
        depth < MAX_EXTENDS_DEPTH
      ) {
        let hasColorRef = false;
        let hasNonColorRef = false;
        for (const entry of baseRefsByPath.get(cur.path) ?? []) {
          const modeTargets = resolveEntryTargets(entry, cur.path, entry.modeKey);
          for (const mt of modeTargets) {
            if (mt === cur.path || seen.has(mt) || !byPath.has(mt)) continue;
            const candType = resolveType(byPath.get(mt), seen, depth + 1);
            if (candType === "color") hasColorRef = true;
            else if (candType) hasNonColorRef = true;
          }
        }
        if (hasColorRef && !hasNonColorRef) {
          resolved = "color";
        }
      }
      break;
    }
    let carry = resolved ?? null;
    for (let i = chain.length - 1; i >= 0; i--) {
      const ownType = typeof chain[i].type === "string" && chain[i].type ? chain[i].type : null;
      carry = ownType ?? carry ?? null;
      typeByPath.set(chain[i].path, carry);
    }
    return chain.length > 0 ? typeByPath.get(chain[0].path) : resolved;
  }

  for (const t of tokens) resolveType(t);

  const unresolvedSeen = new Set();
  for (const t of tokens) {
    const tExtModes = getTokenExtModes(t);
    const hasExtLight = Boolean(tExtModes && getModeKey(tExtModes, "light") !== null);
    const hasExtDark = Boolean(tExtModes && getModeKey(tExtModes, "dark") !== null);
    const callerMode = getCallerMode(t.path);
    for (const entry of baseRefsByPath.get(t.path) ?? []) {
      let baseMode = entry.modeKey;
      let requireFull = true;
      if (!baseMode && !callerMode) {
        if (hasExtDark && !hasExtLight) {
          baseMode = "light";
          requireFull = false;
        } else if (hasExtLight && !hasExtDark) {
          baseMode = "dark";
          requireFull = false;
        } else if (hasExtLight && hasExtDark) {
          requireFull = false;
        }
      }
      if (resolveEntryTargets(entry, t.path, baseMode, requireFull).length === 0) {
        const uk = `${t.path}\0${entry.target}`;
        if (!unresolvedSeen.has(uk)) {
          unresolvedSeen.add(uk);
          issues.push({ type: "unresolved_reference", path: t.path, target: entry.target });
        }
      }
    }
    for (const entry of extModeRefsByPath.get(t.path) ?? []) {
      if (resolveEntryTargets(entry, t.path, entry.modeKey, false).length === 0) {
        const uk = `${t.path}\0${entry.target}`;
        if (!unresolvedSeen.has(uk)) {
          unresolvedSeen.add(uk);
          issues.push({ type: "unresolved_reference", path: t.path, target: entry.target });
        }
      }
    }
  }

  for (const t of tokens) {
    for (const target of declaredContrastTargets(t)) {
      if (resolveRefTargets(target, t.path).length === 0) issues.push({ type: "unresolved_reference", path: t.path, target });
    }
  }

  function runCycleCheck(graphRefs, activeMode = null, extModeOverridePaths = null) {
    const fullyExplored = new Set();
    const inStack = new Set();
    const stackOrder = [];
    const buildFrame = (path, branchMode) => {
      const stateKey = `${branchMode || ""}\0${path}`;
      const fromExtMode = Boolean(extModeOverridePaths && extModeOverridePaths.has(path));
      const callerOwnModeRaw = getCallerMode(path);
      const callerOwnMode = callerOwnModeRaw ? callerOwnModeRaw.toLowerCase() : null;
      const curMode = fromExtMode ? activeMode : callerOwnMode || branchMode || activeMode;
      const neighbors = [];
      for (const entry of graphRefs.get(path) ?? []) {
        if (entry.modeKey && curMode && entry.modeKey !== curMode) continue;
        const effMode = entry.modeKey || (callerOwnMode ? null : curMode);
        const nextBranchMode = entry.modeKey || callerOwnMode || curMode;
        for (const rt of resolveEntryTargets(entry, path, effMode)) {
          neighbors.push([rt, nextBranchMode]);
        }
      }
      return { path, stateKey, neighbors, idx: 0 };
    };
    function detectCycles(startPath, startBranchMode = null) {
      const frames = [];
      const pushNode = (path, branchMode) => {
        const stateKey = `${branchMode || ""}\0${path}`;
        if (inStack.has(stateKey)) {
          const cycIdx = stackOrder.indexOf(stateKey);
          const cycle = [...stackOrder.slice(cycIdx).map((sk) => sk.slice(sk.indexOf("\0") + 1)), path];
          const key = [...cycle.slice(0, -1)].sort().join(">");
          if (!circularSeen.has(key)) {
            circularSeen.add(key);
            issues.push({ type: "circular_reference", path: cycle[cycle.length - 2] ?? path, target: path, cycle });
          }
          return;
        }
        if (fullyExplored.has(stateKey)) return;
        inStack.add(stateKey);
        stackOrder.push(stateKey);
        frames.push(buildFrame(path, branchMode));
      };
      pushNode(startPath, startBranchMode);
      while (frames.length > 0) {
        const top = frames[frames.length - 1];
        if (top.idx < top.neighbors.length) {
          const [rt, nextBranch] = top.neighbors[top.idx++];
          pushNode(rt, nextBranch);
        } else {
          frames.pop();
          inStack.delete(top.stateKey);
          stackOrder.pop();
          fullyExplored.add(top.stateKey);
        }
      }
    }
    for (const t of tokens) detectCycles(t.path, activeMode);
  }

  runCycleCheck(baseRefsByPath, null);
  for (const modeName of modeNames) {
    const extModeOverridePaths = new Set();
    const modeRefs = new Map(
      tokens.map((t) => {
        const extMode = getTokenExtModes(t);
        if (extMode) {
          const matchedKey = Object.keys(extMode).find((mk) => mk.toLowerCase() === modeName);
          if (matchedKey !== undefined) {
            extModeOverridePaths.add(t.path);
            const mh = modeName === "light" || modeName === "dark" ? modeName : null;
            return [t.path, collectRefsWithModeHints(extMode[matchedKey], byPath, mh)];
          }
        }
        return [t.path, baseRefsByPath.get(t.path) ?? []];
      })
    );
    const modeHint = modeName === "light" || modeName === "dark" ? modeName : null;
    runCycleCheck(modeRefs, modeHint, extModeOverridePaths);
  }
  for (const t of tokens) {
    const resolvedT = typeByPath.get(t.path);
    if (typeof resolvedT !== "string" || !resolvedT) {
      issues.push({ type: "missing_type", path: t.path });
    }
  }

  const aliases = tokens.filter((t) => (refsByPath.get(t.path)?.length ?? 0) > 0);
  const componentScoped = tokens.filter((t) => /(component|button|input|card|dialog|modal|badge|toast|table|nav|tabs)/i.test(t.path));
  const MODERN_SPACE_RE = /^(oklch|oklab|display-p3|display-p3-linear|a98-rgb|prophoto-rgb|rec2020|lab|lch|xyz-d50|xyz-d65)$/i;
  const modernColors = tokens.filter(
    (t) =>
      (typeof t.value === "string" && /(oklch|display-p3|color\(p3|lab\(|oklab\()/i.test(t.value)) ||
      (t.value && typeof t.value === "object" && typeof t.value.colorSpace === "string" && MODERN_SPACE_RE.test(t.value.colorSpace))
  );
  const described = tokens.filter((t) => Boolean(t.description));
  const blockingIssues = issues.filter((i) => i.type !== "missing_type");

  // Value-level validation (dsaf/dtcg-invalid-color, -invalid-dimension, -type-mismatch, -legacy-key). Kept out of
  // blockingIssues so the existing unresolved/circular contract and counts stay unchanged.
  const valueIssues = [];
  const lowType = (ty) => (typeof ty === "string" ? ty.trim().toLowerCase() : null);
  // Un-prefixed `value`/`type` keys are only a defect when mixed into a DTCG set (one that also uses `$value` or `$ref`).
  const usesDollarSyntax = tokens.some((t) => !(Array.isArray(t.legacyKeys) && t.legacyKeys.includes("value")) && (t.value !== null || t.ref));
  for (const t of tokens) {
    if (usesDollarSyntax && Array.isArray(t.legacyKeys) && t.legacyKeys.length > 0) {
      valueIssues.push({ type: "legacy_key", path: t.path, keys: [...t.legacyKeys], value: t.value });
    }
    const validateOneValue = (val, refStr, declaredTypeRaw, literalTypeRaw, refEntries, modeKey = null, modeHint = null, requireParity = true) => {
      const valIsObj = val && typeof val === "object" && !Array.isArray(val);
      const isAlias =
        aliasTarget(val) !== null ||
        (valIsObj && typeof val.$ref === "string") ||
        (val === null && typeof refStr === "string");
      const modeField = modeKey ? { mode: modeKey } : {};
      if (isAlias) {
        const declared = lowType(declaredTypeRaw);
        if (!declared) return;
        const targetTypes = new Map();
        let unresolvedTarget = false;
        for (const entry of refEntries) {
          const rts = resolveEntryTargetsWithMeta(entry, t.path, entry.modeKey ?? modeHint, requireParity);
          if (rts.length === 0) unresolvedTarget = true;
          for (const { path: rt, rest } of rts) {
            const parentType = typeByPath.get(rt);
            if (rest && rest.length > 0) {
              const inf = inferPointerTargetType(parentType, rest);
              if (!inf.known) continue;
              const rty = lowType(inf.type);
              if (!rty) unresolvedTarget = true;
              else targetTypes.set(rty, { target: entry.target, resolvedPath: rt, type: inf.type });
            } else {
              const rty = lowType(parentType);
              if (!rty) unresolvedTarget = true;
              else targetTypes.set(rty, { target: entry.target, resolvedPath: rt, type: parentType });
            }
          }
        }
        if (!unresolvedTarget && targetTypes.size > 0 && !targetTypes.has(declared)) {
          const first = [...targetTypes.values()][0];
          valueIssues.push({
            type: "type_mismatch",
            path: t.path,
            ...modeField,
            target: first.target,
            expectedType: declaredTypeRaw,
            actualType: first.type,
            value: val ?? refStr,
          });
        }
        return;
      }
      if (val === null || val === undefined) return;
      const ty = lowType(literalTypeRaw);
      if (ty === "color") {
        const reason = dtcgColorValueProblem(val);
        if (reason) valueIssues.push({ type: "invalid_color", path: t.path, ...modeField, value: val, reason });
      } else if (ty === "dimension") {
        const reason = dtcgDimensionValueProblem(val);
        if (reason) valueIssues.push({ type: "invalid_dimension", path: t.path, ...modeField, value: val, reason });
      } else if (ty === "fontweight") {
        const reason = dtcgFontWeightValueProblem(val);
        if (reason) valueIssues.push({ type: "invalid_font_weight", path: t.path, ...modeField, value: val, reason });
      } else if (ty && hasOwn(DTCG_SINGLE_KINDS, ty)) {
        const reason = typeof val === "string" && hasEmbeddedRef(val) ? null : DTCG_SUB_KINDS[DTCG_SINGLE_KINDS[ty]].check(val);
        if (reason) valueIssues.push({ type: "invalid_composite", path: t.path, ...modeField, compositeType: literalTypeRaw, value: val, problems: [reason], single: true });
      } else if (ty && hasOwn(DTCG_COMPOSITE_CHECKS, ty)) {
        // dsaf/dtcg-invalid-composite: missing or wrongly typed sub-values; a typography fontWeight that is present but
        // not a font weight is dsaf/dtcg-invalid-font-weight instead, so the two rules never report the same defect.
        const subAliasType = (s) => {
          if (isDtcgRefObj(s)) {
            const rawRef = s.$ref.trim();
            const rts = rawRef.startsWith("#/")
              ? resolvePointerTargetEntries(rawRef, t.path, modeHint)
              : (pointerTarget(rawRef, byPath) ? resolveRefTargets(pointerTarget(rawRef, byPath), t.path, modeHint).map((path) => ({ path, rest: [] })) : []);
            const types = new Set();
            for (const { path: rt, rest } of rts) {
              const parentType = typeByPath.get(rt);
              if (rest && rest.length > 0) {
                const inf = inferPointerTargetType(parentType, rest);
                const rty = inf.known ? lowType(inf.type) : null;
                if (rty) types.add(rty);
              } else {
                const rty = lowType(parentType);
                if (rty) types.add(rty);
              }
            }
            return types;
          }
          const target = aliasTarget(s);
          if (!target) return undefined;
          const types = new Set();
          for (const rt of resolveEntryTargets({ target, modeKey: modeHint, rawRef: null }, t.path, modeHint)) {
            const rty = lowType(typeByPath.get(rt));
            if (rty) types.add(rty);
          }
          return types;
        };
        const problems = DTCG_COMPOSITE_CHECKS[ty](val, subAliasType);
        const weight = ty === "typography" && valIsObj ? val.fontWeight : undefined;
        if (weight !== undefined && aliasTarget(weight) === null && !isDtcgRefObj(weight)) {
          const reason = dtcgFontWeightValueProblem(weight);
          if (reason) valueIssues.push({ type: "invalid_font_weight", path: t.path, ...modeField, value: weight, reason, subValue: "fontWeight" });
        }
        if (problems.length > 0) {
          valueIssues.push({ type: "invalid_composite", path: t.path, ...modeField, compositeType: literalTypeRaw, value: val, problems });
        }
      }
    };

    validateOneValue(t.value, t.ref, t.type, typeByPath.get(t.path), baseRefsByPath.get(t.path) ?? [], null, null, true);

    const extMode = getTokenExtModes(t);
    if (extMode) {
      const effTypeRaw = t.type ?? typeByPath.get(t.path);
      for (const [mk, rawEntry] of Object.entries(extMode)) {
        const mv = unwrapModeEntry(rawEntry);
        if (mv === null || mv === undefined) continue;
        const mkLow = mk.toLowerCase();
        const mHint = mkLow === "light" || mkLow === "dark" ? mkLow : null;
        const mRefs = collectRefsWithModeHints(mv, byPath, mHint);
        validateOneValue(mv, null, effTypeRaw, effTypeRaw, mRefs, mk, mHint, false);
      }
    }
  }

  return {
    tokenCount: tokens.length,
    typedCount: tokens.filter((t) => Boolean(typeByPath.get(t.path))).length,
    describedCount: described.length,
    aliasCount: aliases.length,
    componentScopedCount: componentScoped.length,
    modernColorCount: modernColors.length,
    blockingIssues,
    missingTypeIssues: issues.filter((i) => i.type === "missing_type"),
    valueIssues,
  };
}

function parseHexToRgba(hex) {
  const s = hex.slice(1).toLowerCase();
  if (s.length === 3) {
    return [parseInt(s[0] + s[0], 16), parseInt(s[1] + s[1], 16), parseInt(s[2] + s[2], 16), 1];
  }
  if (s.length === 4) {
    return [
      parseInt(s[0] + s[0], 16),
      parseInt(s[1] + s[1], 16),
      parseInt(s[2] + s[2], 16),
      parseInt(s[3] + s[3], 16) / 255,
    ];
  }
  if (s.length === 6) {
    return [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16), 1];
  }
  if (s.length === 8) {
    return [
      parseInt(s.slice(0, 2), 16),
      parseInt(s.slice(2, 4), 16),
      parseInt(s.slice(4, 6), 16),
      parseInt(s.slice(6, 8), 16) / 255,
    ];
  }
  return null;
}

function parseHexToRgb(hex) {
  const rgba = parseHexToRgba(hex);
  return rgba ? [rgba[0], rgba[1], rgba[2]] : null;
}

function normalizeHexKey(hex) {
  if (typeof hex !== "string" || !hex.startsWith("#")) return null;
  const s = hex.slice(1).toLowerCase();
  if (!/^[0-9a-f]+$/.test(s)) return null;
  if (s.length === 3 || s.length === 4) return `#${s[0]}${s[0]}${s[1]}${s[1]}${s[2]}${s[2]}`;
  if (s.length === 6) return `#${s}`;
  if (s.length === 8) return `#${s.slice(0, 6)}`;
  return null;
}

function getTokenExtModes(tok) {
  const ext = tok?.rawExtensions;
  const raw = ext?.mode ?? ext?.modes ?? ext?.["com.figma.mode"] ?? ext?.["com.figma.modes"] ?? ext?.["org.designtokens.mode"];
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null;
}

function unwrapModeEntry(entry) {
  if (entry && typeof entry === "object" && !Array.isArray(entry)) {
    if (Object.prototype.hasOwnProperty.call(entry, "$value")) return entry.$value;
    if (Object.prototype.hasOwnProperty.call(entry, "value") && typeof entry.unit !== "string") return entry.value;
  }
  return entry;
}

function getModeKey(extModes, modeName) {
  if (!extModes || typeof extModes !== "object" || Array.isArray(extModes)) return null;
  const target = String(modeName || "").toLowerCase();
  for (const k of Object.keys(extModes)) {
    if (k.toLowerCase() === target) return k;
  }
  return null;
}

function resolveTokenModeValue(tTok, mode, hitRef = null) {
  if (!tTok) return null;
  const extModes = getTokenExtModes(tTok);
  const modeKey = mode ? getModeKey(extModes, mode) : null;
  if (modeKey !== null) {
    if (hitRef) hitRef.modeHit = true;
    return unwrapModeEntry(extModes[modeKey]);
  }
  return tTok.value ?? (tTok.ref ? { $ref: tTok.ref } : null);
}

function clamp01(n) {
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

function linearSrgbChannelToSrgb255(c) {
  const clamped = clamp01(c);
  const enc = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
  return Math.round(clamp01(enc) * 255);
}

function oklabToLinSrgb(L, a, b) {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  return [
    +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

// An 8-bit `[r, g, b]` clips a colour outside sRGB (display-p3 red, a saturated oklch green), which is right for a hex
// but changes its luminance. Such a colour carries its linear sRGB channels (below 0 or above 1) under this
// non-enumerable key; contrastRatio and blendOver read them.
const UNCLIPPED = Symbol("unclippedLinearSrgb");
const withUnclipped = (rgb, lin) => (lin ? Object.defineProperty(rgb, UNCLIPPED, { value: lin }) : rgb);

/** Linear sRGB (any range) to 8-bit sRGB, keeping the unclipped channels when the colour is outside the sRGB gamut. */
function linSrgbToRgb255(lin) {
  return withUnclipped(lin.map(linearSrgbChannelToSrgb255), lin.some((c) => c < -0.0005 || c > 1.0005) ? lin : null);
}

/** The same colour on every screen: colours outside sRGB can have the same clipped channels and still differ on a wide-gamut screen. */
function isSameRgb(a, b) {
  const [x, y] = [a[UNCLIPPED], b[UNCLIPPED]];
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && (x || y ? Boolean(x && y) && x.every((c, k) => Math.abs(c - y[k]) < 0.0005) : true);
}
/** `[...rgb, alpha]` that keeps the unclipped channels. */
const withAlpha = (rgb, alpha) => withUnclipped([rgb[0], rgb[1], rgb[2], alpha], rgb[UNCLIPPED]);
/** The `[r, g, b]` of an rgba array, with the unclipped channels. */
const rgbOf = (rgba) => withUnclipped([rgba[0], rgba[1], rgba[2]], rgba[UNCLIPPED]);
const toKit = (rgb, a = 1) => (rgb[UNCLIPPED] ? colorKit.fromLinear(rgb[UNCLIPPED], a) : { r: rgb[0], g: rgb[1], b: rgb[2], a });

/**
 * `fg` at `alpha` over an opaque `bg`. Browsers mix the gamma-encoded channels of the screen's own colour space: sRGB, or
 * display-p3 on the screens that can show a colour outside sRGB.
 */
export function blendOver(fg, alpha, bg) {
  const a = clamp01(alpha ?? 1);
  if (a >= 1) return rgbOf(fg);
  if (!fg[UNCLIPPED] && !bg[UNCLIPPED]) return [0, 1, 2].map((i) => Math.round(fg[i] * a + bg[i] * (1 - a)));
  return linSrgbToRgb255(colorKit.linearOf(colorKit.over(toKit(fg, a), toKit(bg))));
}

/**
 * WCAG contrast of two opaque colours, floored to 2 decimals so that 4.4995 never reads as a passing 4.5. A colour
 * outside sRGB is measured by its real luminance (Y), not by its clipped hex.
 */
export function contrastRatio(a, b) {
  return colorKit.floor2(colorKit.ratio(toKit(a), toKit(b)));
}

function oklabToSrgb(L, a, b) {
  return linSrgbToRgb255(oklabToLinSrgb(L, a, b));
}

function oklchToSrgb(L, C, hueDeg) {
  const cPos = Math.max(0, Number(C));
  const hRad = (Number(hueDeg) * Math.PI) / 180;
  return oklabToSrgb(L, cPos * Math.cos(hRad), cPos * Math.sin(hRad));
}

function hslToSrgbFloat(hDeg, sPct, lPct) {
  const h = (((Number(hDeg) % 360) + 360) % 360) / 360;
  const s = clamp01(Number(sPct));
  const l = clamp01(Number(lPct));
  if (s === 0) return [l, l, l];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue2rgb = (t) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  return [hue2rgb(h + 1 / 3), hue2rgb(h), hue2rgb(h - 1 / 3)];
}

function hslToSrgb(hDeg, sPct, lPct) {
  return hslToSrgbFloat(hDeg, sPct, lPct).map((c) => Math.round(clamp01(c) * 255));
}

function parseCssAngleDeg(tok, vars = null) {
  const s = String(tok || "").trim();
  const nm = /^([-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?)(deg|rad|grad|turn)?$/i.exec(s);
  if (nm) {
    const val = Number.parseFloat(nm[1]);
    const unit = (nm[2] || "deg").toLowerCase();
    if (unit === "rad") return (val * 180) / Math.PI;
    if (unit === "grad") return val * 0.9;
    if (unit === "turn") return val * 360;
    return val;
  }
  if (vars || /^(?:calc|min|max|clamp)\s*\(/i.test(s)) {
    return evalCssNumericExpr(s, null, "angle", vars);
  }
  return null;
}

function parseCssAlpha(tok, vars = null) {
  const s = String(tok || "").trim();
  if (/^none$/i.test(s)) return NaN;
  const am = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?(%?)$/.exec(s);
  if (am) {
    const isPct = am[1] === "%";
    const n = Number.parseFloat(isPct ? s.slice(0, -1) : s);
    return Number.isFinite(n) ? (isPct ? n / 100 : n) : null;
  }
  if (vars || /^(?:calc|min|max|clamp)\s*\(/i.test(s)) {
    return evalCssNumericExpr(s, 1, "scalar", vars);
  }
  return null;
}

function linSrgbChannelToSrgbFloat(c) {
  const s = c < 0 ? -1 : 1;
  const a = Math.abs(c);
  return a > 0.0031308 ? s * (1.055 * Math.pow(a, 1 / 2.4) - 0.055) : 12.92 * c;
}

function linSrgbToXyzD65(lr, lg, lb) {
  return [
    0.4123907992659595 * lr + 0.357584339383878 * lg + 0.1804807884018343 * lb,
    0.21263900587151036 * lr + 0.715168678767756 * lg + 0.07219231536073371 * lb,
    0.01933081871559185 * lr + 0.11919477979462599 * lg + 0.9505321522496607 * lb,
  ];
}

function xyzD65ToLinSrgb(X, Y, Z) {
  return [
    +3.2409699419045213 * X - 1.5373831775700935 * Y - 0.4986107602930033 * Z,
    -0.9692436362808798 * X + 1.8759675015077206 * Y + 0.0415550574071756 * Z,
    +0.0556300796969936 * X - 0.2039769588889765 * Y + 1.0569715142428786 * Z,
  ];
}

function xyzD65ToSrgb(X, Y, Z) {
  return linSrgbToRgb255(xyzD65ToLinSrgb(X, Y, Z));
}

function xyzD50ToD65(X, Y, Z) {
  return [
    +0.9554734527042182 * X - 0.0230985368742614 * Y + 0.0632593086610217 * Z,
    -0.0283697069632081 * X + 1.0099954580058226 * Y + 0.0210413989669430 * Z,
    +0.0123140016883199 * X - 0.0205076964334779 * Y + 1.3303659366080753 * Z,
  ];
}

function linSrgbChannelInv(c) {
  const sgn = c < 0 ? -1 : 1;
  const a = Math.abs(c);
  return a <= 0.04045 ? c / 12.92 : sgn * Math.pow((a + 0.055) / 1.055, 2.4);
}

function labToXyzD65(L, a, b) {
  const kappa = 24389 / 27;
  const epsilon = 216 / 24389;
  const fy = (L + 16) / 116;
  const fx = a / 500 + fy;
  const fz = fy - b / 200;
  const xr = Math.pow(fx, 3) > epsilon ? Math.pow(fx, 3) : (116 * fx - 16) / kappa;
  const yr = L > kappa * epsilon ? Math.pow((L + 16) / 116, 3) : L / kappa;
  const zr = Math.pow(fz, 3) > epsilon ? Math.pow(fz, 3) : (116 * fz - 16) / kappa;
  return xyzD50ToD65(xr * (0.3457 / 0.3585), yr * 1.0, zr * ((1 - 0.3457 - 0.3585) / 0.3585));
}

export function labToSrgb(L, a, b) {
  return xyzD65ToSrgb(...labToXyzD65(L, a, b));
}

function hwbToSrgbFloat(hDeg, wPct, bPct) {
  if (wPct + bPct >= 1) {
    const v = wPct / (wPct + bPct);
    return [v, v, v];
  }
  const base = hslToSrgbFloat(hDeg, 1, 0.5);
  return base.map((c) => c * (1 - wPct - bPct) + wPct);
}

export function hwbToSrgb(hDeg, wPct, bPct) {
  return hwbToSrgbFloat(hDeg, wPct, bPct).map((c) => Math.round(clamp01(c) * 255));
}

function colorSpaceComponentsToXyzD65(csName, c0, c1, c2) {
  const cs = String(csName || "srgb").toLowerCase();
  if (cs === "srgb") {
    return linSrgbToXyzD65(linSrgbChannelInv(c0), linSrgbChannelInv(c1), linSrgbChannelInv(c2));
  }
  if (cs === "srgb-linear") {
    return linSrgbToXyzD65(c0, c1, c2);
  }
  if (cs === "display-p3" || cs === "display-p3-linear") {
    const [r, g, b] = cs === "display-p3-linear" ? [c0, c1, c2] : [linSrgbChannelInv(c0), linSrgbChannelInv(c1), linSrgbChannelInv(c2)];
    if (r === g && g === b) return linSrgbToXyzD65(r, g, b);
    return [
      0.4865709486482162 * r + 0.2656676931690931 * g + 0.1982172852343625 * b,
      0.2289745640697488 * r + 0.6917385218365064 * g + 0.0792869140937450 * b,
      0.0451133818589026 * g + 1.0439443689009760 * b,
    ];
  }
  if (cs === "a98-rgb") {
    const inv = (v) => (v < 0 ? -1 : 1) * Math.pow(Math.abs(v), 563 / 256);
    const [r, g, b] = [inv(c0), inv(c1), inv(c2)];
    if (r === g && g === b) return linSrgbToXyzD65(r, g, b);
    return [
      0.5766690429101305 * r + 0.1855582379065463 * g + 0.1882286462349947 * b,
      0.2973449752505360 * r + 0.6273635662554661 * g + 0.0752914584939979 * b,
      0.0270313613864123 * r + 0.0706888525358272 * g + 0.9913375368376388 * b,
    ];
  }
  if (cs === "prophoto-rgb") {
    const inv = (v) => {
      const s = v < 0 ? -1 : 1;
      const a = Math.abs(v);
      return a <= 16 / 512 ? v / 16 : s * Math.pow(a, 1.8);
    };
    const [r, g, b] = [inv(c0), inv(c1), inv(c2)];
    return xyzD50ToD65(
      0.7977604896723027 * r + 0.1351858371757403 * g + 0.0313493495815248 * b,
      0.2880711282292934 * r + 0.7118432178101014 * g + 0.0000856539606052 * b,
      0.8251046025104601 * b
    );
  }
  if (cs === "rec2020") {
    const alpha = 1.09929682680944;
    const beta = 0.018053968510807;
    const inv = (v) => {
      const s = v < 0 ? -1 : 1;
      const a = Math.abs(v);
      return a < beta * 4.5 ? v / 4.5 : s * Math.pow((a + alpha - 1) / alpha, 1 / 0.45);
    };
    const [r, g, b] = [inv(c0), inv(c1), inv(c2)];
    if (r === g && g === b) return linSrgbToXyzD65(r, g, b);
    return [
      0.6369580483012914 * r + 0.1446169035862083 * g + 0.1688809751641721 * b,
      0.2627002120112671 * r + 0.6779980715188708 * g + 0.0593017164698619 * b,
      0.0280726930490874 * g + 1.0609850577107910 * b,
    ];
  }
  if (cs === "xyz" || cs === "xyz-d65") {
    return [c0, c1, c2];
  }
  if (cs === "xyz-d50") {
    return xyzD50ToD65(c0, c1, c2);
  }
  return null;
}

export function colorSpaceComponentsToLinSrgb(csName, c0, c1, c2) {
  const cs = String(csName || "srgb").toLowerCase();
  if (cs === "srgb-linear") return [c0, c1, c2];
  if (cs === "srgb") return [linSrgbChannelInv(c0), linSrgbChannelInv(c1), linSrgbChannelInv(c2)];
  if (c0 === c1 && c1 === c2) {
    if (cs === "display-p3") {
      const v = linSrgbChannelInv(c0);
      return [v, v, v];
    }
    if (cs === "display-p3-linear") return [c0, c0, c0];
    if (cs === "a98-rgb") {
      const v = (c0 < 0 ? -1 : 1) * Math.pow(Math.abs(c0), 563 / 256);
      return [v, v, v];
    }
    if (cs === "rec2020") {
      const alpha = 1.09929682680944;
      const beta = 0.018053968510807;
      const a = Math.abs(c0);
      const s = c0 < 0 ? -1 : 1;
      const v = a < beta * 4.5 ? c0 / 4.5 : s * Math.pow((a + alpha - 1) / alpha, 1 / 0.45);
      return [v, v, v];
    }
  }
  const xyz = colorSpaceComponentsToXyzD65(cs, c0, c1, c2);
  return xyz ? xyzD65ToLinSrgb(xyz[0], xyz[1], xyz[2]) : null;
}

export function colorSpaceInSrgbGamutToRgba(csName, c0, c1, c2, alpha = 1) {
  const cs = String(csName || "srgb").toLowerCase();
  if ((cs === "display-p3" || cs === "srgb") && c0 === c1 && c1 === c2) {
    if (c0 < -0.005 || c0 > 1.005) return null;
    const ch = Math.round(clamp01(c0) * 255);
    return [ch, ch, ch, alpha];
  }
  const lin = colorSpaceComponentsToLinSrgb(cs, c0, c1, c2);
  if (!lin) return null;
  const [lr, lg, lb] = lin;
  if (lr < -0.005 || lr > 1.005 || lg < -0.005 || lg > 1.005 || lb < -0.005 || lb > 1.005) {
    return null;
  }
  return [linearSrgbChannelToSrgb255(lr), linearSrgbChannelToSrgb255(lg), linearSrgbChannelToSrgb255(lb), alpha];
}

export function wideColorInSrgbGamutToRgba(csName, c0, c1, c2, alpha = 1) {
  const cs = String(csName || "").toLowerCase();
  if (cs === "hwb") {
    const w = c1 / 100;
    const b = c2 / 100;
    let sr, sg, sb;
    if (w + b >= 1) {
      const v = w / (w + b);
      sr = sg = sb = v;
    } else {
      const base = hslToSrgbFloat(c0, 1, 0.5);
      sr = base[0] * (1 - w - b) + w;
      sg = base[1] * (1 - w - b) + w;
      sb = base[2] * (1 - w - b) + w;
    }
    if (sr < -0.005 || sr > 1.005 || sg < -0.005 || sg > 1.005 || sb < -0.005 || sb > 1.005) {
      return null;
    }
    return [
      Math.round(clamp01(sr) * 255),
      Math.round(clamp01(sg) * 255),
      Math.round(clamp01(sb) * 255),
      alpha,
    ];
  }
  if (cs === "lab" || cs === "lch") {
    const xyz =
      cs === "lab"
        ? labToXyzD65(c0, c1, c2)
        : (() => {
            const cPos = Math.max(0, c1);
            const hr = (c2 * Math.PI) / 180;
            return labToXyzD65(c0, cPos * Math.cos(hr), cPos * Math.sin(hr));
          })();
    const [lr, lg, lb] = xyzD65ToLinSrgb(xyz[0], xyz[1], xyz[2]);
    if (lr < -0.005 || lr > 1.005 || lg < -0.005 || lg > 1.005 || lb < -0.005 || lb > 1.005) {
      return null;
    }
    return [linearSrgbChannelToSrgb255(lr), linearSrgbChannelToSrgb255(lg), linearSrgbChannelToSrgb255(lb), alpha];
  }
  return colorSpaceInSrgbGamutToRgba(cs, c0, c1, c2, alpha);
}

export function colorSpaceComponentsToSrgb(csName, c0, c1, c2) {
  const cs = String(csName || "srgb").toLowerCase();
  if ((cs === "srgb" && [c0, c1, c2].every((c) => c >= 0 && c <= 1)) || (cs === "display-p3" && c0 === c1 && c1 === c2)) {
    return [Math.round(clamp01(c0) * 255), Math.round(clamp01(c1) * 255), Math.round(clamp01(c2) * 255)];
  }
  const lin = colorSpaceComponentsToLinSrgb(cs, c0, c1, c2);
  return lin ? linSrgbToRgb255(lin) : null;
}

const CSS_NAMED_COLORS = Object.freeze({
  aliceblue: "f0f8ff", antiquewhite: "faebd7", aqua: "00ffff", aquamarine: "7fffd4", azure: "f0ffff",
  beige: "f5f5dc", bisque: "ffe4c4", black: "000000", blanchedalmond: "ffebcd", blue: "0000ff",
  blueviolet: "8a2be2", brown: "a52a2a", burlywood: "deb887", cadetblue: "5f9ea0", chartreuse: "7fff00",
  chocolate: "d2691e", coral: "ff7f50", cornflowerblue: "6495ed", cornsilk: "fff8dc", crimson: "dc143c",
  cyan: "00ffff", darkblue: "00008b", darkcyan: "008b8b", darkgoldenrod: "b8860b", darkgray: "a9a9a9",
  darkgreen: "006400", darkgrey: "a9a9a9", darkkhaki: "bdb76b", darkmagenta: "8b008b", darkolivegreen: "556b2f",
  darkorange: "ff8c00", darkorchid: "9932cc", darkred: "8b0000", darksalmon: "e9967a", darkseagreen: "8fbc8f",
  darkslateblue: "483d8b", darkslategray: "2f4f4f", darkslategrey: "2f4f4f", darkturquoise: "00ced1", darkviolet: "9400d3",
  deeppink: "ff1493", deepskyblue: "00bfff", dimgray: "696969", dimgrey: "696969", dodgerblue: "1e90ff",
  firebrick: "b22222", floralwhite: "fffaf0", forestgreen: "228b22", fuchsia: "ff00ff", gainsboro: "dcdcdc",
  ghostwhite: "f8f8ff", gold: "ffd700", goldenrod: "daa520", gray: "808080", green: "008000",
  greenyellow: "adff2f", grey: "808080", honeydew: "f0fff0", hotpink: "ff69b4", indianred: "cd5c5c",
  indigo: "4b0082", ivory: "fffff0", khaki: "f0e68c", lavender: "e6e6fa", lavenderblush: "fff0f5",
  lawngreen: "7cfc00", lemonchiffon: "fffacd", lightblue: "add8e6", lightcoral: "f08080", lightcyan: "e0ffff",
  lightgoldenrodyellow: "fafad2", lightgray: "d3d3d3", lightgreen: "90ee90", lightgrey: "d3d3d3", lightpink: "ffb6c1",
  lightsalmon: "ffa07a", lightseagreen: "20b2aa", lightskyblue: "87cefa", lightslategray: "778899", lightslategrey: "778899",
  lightsteelblue: "b0c4de", lightyellow: "ffffe0", lime: "00ff00", limegreen: "32cd32", linen: "faf0e6",
  magenta: "ff00ff", maroon: "800000", mediumaquamarine: "66cdaa", mediumblue: "0000cd", mediumorchid: "ba55d3",
  mediumpurple: "9370db", mediumseagreen: "3cb371", mediumslateblue: "7b68ee", mediumspringgreen: "00fa9a", mediumturquoise: "48d1cc",
  mediumvioletred: "c71585", midnightblue: "191970", mintcream: "f5fffa", mistyrose: "ffe4e1", moccasin: "ffe4b5",
  navajowhite: "ffdead", navy: "000080", oldlace: "fdf5e6", olive: "808000", olivedrab: "6b8e23",
  orange: "ffa500", orangered: "ff4500", orchid: "da70d6", palegoldenrod: "eee8aa", palegreen: "98fb98",
  paleturquoise: "afeeee", palevioletred: "db7093", papayawhip: "ffefd5", peachpuff: "ffdab9", peru: "cd853f",
  pink: "ffc0cb", plum: "dda0dd", powderblue: "b0e0e6", purple: "800080", rebeccapurple: "663399",
  red: "ff0000", rosybrown: "bc8f8f", royalblue: "4169e1", saddlebrown: "8b4513", salmon: "fa8072",
  sandybrown: "f4a460", seagreen: "2e8b57", seashell: "fff5ee", sienna: "a0522d", silver: "c0c0c0",
  skyblue: "87ceeb", slateblue: "6a5acd", slategray: "708090", slategrey: "708090", snow: "fffafa",
  springgreen: "00ff7f", steelblue: "4682b4", tan: "d2b48c", teal: "008080", thistle: "d8bfd8",
  tomato: "ff6347", turquoise: "40e0d0", violet: "ee82ee", wheat: "f5deb3", white: "ffffff",
  whitesmoke: "f5f5f5", yellow: "ffff00", yellowgreen: "9acd32",
});

export function stripCssComments(str) {
  const s = String(str || "");
  if (!s.includes("/*")) return s;
  let out = "";
  let quote = null;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === "\\" && i + 1 < s.length) {
        i += i + 2 < s.length && s[i + 1] === "\r" && s[i + 2] === "\n" ? 2 : 1;
      } else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < s.length) {
      i += i + 2 < s.length && s[i + 1] === "\r" && s[i + 2] === "\n" ? 2 : 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "/" && s[i + 1] === "*") {
      out += s.slice(start, i) + " ";
      const ce = s.indexOf("*/", i + 2);
      if (ce === -1) {
        start = s.length;
        break;
      }
      i = ce + 1;
      start = i + 1;
    }
  }
  return start < s.length ? out + s.slice(start) : out;
}

export function findBalancedCssParenEndSkippingComments(str, openIdx) {
  if (openIdx < 0 || str[openIdx] !== "(") return -1;
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === "\\" && i + 1 < str.length) {
        i += i + 2 < str.length && str[i + 1] === "\r" && str[i + 2] === "\n" ? 2 : 1;
      } else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < str.length) {
      i += i + 2 < str.length && str[i + 1] === "\r" && str[i + 2] === "\n" ? 2 : 1;
      continue;
    }
    if (ch === "/" && str[i + 1] === "*") {
      const ce = str.indexOf("*/", i + 2);
      if (ce === -1) return -1;
      i = ce + 1;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return i;
  }
  return -1;
}

function parseOuterCssCall(str) {
  const s = String(str || "").trim();
  const m = /^([a-z-]+)\s*\(/i.exec(s);
  if (!m) return null;
  const openIdx = s.indexOf("(");
  const closeIdx = s.includes("/*") ? findBalancedCssParenEndSkippingComments(s, openIdx) : findBalancedCssParenEnd(s, openIdx);
  if (closeIdx !== s.length - 1) return null;
  return { fn: m[1].toLowerCase(), body: s.slice(openIdx + 1, closeIdx).trim() };
}

export function splitCssTopLevel(str, sep = ",") {
  const s = String(str || "");
  const parts = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  let end = s.length;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === "\\" && i + 1 < s.length) {
        i += i + 2 < s.length && s[i + 1] === "\r" && s[i + 2] === "\n" ? 2 : 1;
      } else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < s.length) {
      i += i + 2 < s.length && s[i + 1] === "\r" && s[i + 2] === "\n" ? 2 : 1;
      continue;
    }
    if (ch === "/" && s[i + 1] === "*") {
      const ce = s.indexOf("*/", i + 2);
      if (ce === -1) {
        end = i;
        break;
      }
      i = ce + 1;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && ch === sep) {
      parts.push(s.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(s.slice(start, end).trim());
  return parts;
}

export function splitCssTopLevelSpaces(str) {
  const s = String(str || "").trim();
  if (!s) return [];
  const parts = [];
  let depth = 0;
  let quote = null;
  let start = -1;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === "\\" && i + 1 < s.length) {
        i += i + 2 < s.length && s[i + 1] === "\r" && s[i + 2] === "\n" ? 2 : 1;
      } else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < s.length) {
      if (start === -1) start = i;
      i += i + 2 < s.length && s[i + 1] === "\r" && s[i + 2] === "\n" ? 2 : 1;
      continue;
    }
    if (ch === "/" && s[i + 1] === "*") {
      if (depth === 0 && start !== -1) {
        parts.push(s.slice(start, i));
        start = -1;
      }
      const ce = s.indexOf("*/", i + 2);
      i = ce === -1 ? s.length - 1 : ce + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (start === -1) start = i;
      quote = ch;
    } else if (ch === "(") {
      if (start === -1) start = i;
      depth++;
    } else if (ch === ")") {
      if (start === -1) start = i;
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && /\s/.test(ch)) {
      if (start !== -1) {
        parts.push(s.slice(start, i));
        start = -1;
      }
    } else if (start === -1) {
      start = i;
    }
  }
  if (start !== -1) parts.push(s.slice(start));
  return parts;
}

export function evalCssNumericExpr(rawExpr, pctScale = 1, kind = "scalar", vars = null) {
  const s = String(rawExpr || "").trim();
  if (!s || s.length > 4096) return null;
  const MAX_EXPR_DEPTH = 64;
  const angleMul = { deg: 1, rad: 180 / Math.PI, grad: 0.9, turn: 360 };
  if (!vars && kind === "scalar" && !/[()+\-*/]|^(?:calc|min|max|clamp)\b/i.test(s)) {
    const pm = /^([-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?)(%?)$/.exec(s);
    if (!pm) return null;
    const n = Number.parseFloat(pm[1]);
    if (!Number.isFinite(n)) return null;
    if (pm[2] === "%") return pctScale === null ? null : (n / 100) * pctScale;
    return n;
  }
  const tokens = [];
  let i = 0;
  while (i < s.length) {
    if (/\s/.test(s[i])) {
      i++;
      continue;
    }
    const ch = s[i];
    if (ch === "/" && s[i + 1] === "*") {
      const ce = s.indexOf("*/", i + 2);
      i = ce === -1 ? s.length : ce + 2;
      continue;
    }
    if (ch === "(" || ch === ")" || ch === "," || ch === "+" || ch === "-" || ch === "*" || ch === "/") {
      tokens.push({ type: "sym", val: ch });
      i++;
      continue;
    }
    const nm = /^(?:(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?)(?:%|deg|rad|grad|turn)?/i.exec(s.slice(i));
    if (nm && nm[0]) {
      const rawTok = nm[0];
      const lower = rawTok.toLowerCase();
      let v;
      if (lower.endsWith("%")) {
        if (pctScale === null) return null;
        v = (Number.parseFloat(lower.slice(0, -1)) / 100) * pctScale;
      } else {
        const um = /(deg|rad|grad|turn)$/i.exec(lower);
        if (um) {
          if (kind !== "angle") return null;
          v = Number.parseFloat(lower.slice(0, um.index)) * angleMul[um[1].toLowerCase()];
        } else {
          v = Number.parseFloat(lower);
        }
      }
      if (!Number.isFinite(v)) return null;
      tokens.push({ type: "num", val: v });
      i += rawTok.length;
      continue;
    }
    const fm = /^[a-z-]+/i.exec(s.slice(i));
    if (fm) {
      tokens.push({ type: "id", val: fm[0].toLowerCase() });
      i += fm[0].length;
      continue;
    }
    return null;
  }
  let pos = 0;
  const peek = () => tokens[pos] || null;
  const consume = () => tokens[pos++];
  const parseExpr = (depth = 0) => {
    if (depth > MAX_EXPR_DEPTH) return null;
    let left = parseTerm(depth);
    if (left === null) return null;
    while (peek()?.type === "sym" && (peek().val === "+" || peek().val === "-")) {
      const op = consume().val;
      const right = parseTerm(depth);
      if (right === null) return null;
      left = op === "+" ? left + right : left - right;
      if (!Number.isFinite(left)) return null;
    }
    return left;
  };
  const parseTerm = (depth = 0) => {
    if (depth > MAX_EXPR_DEPTH) return null;
    let left = parseFactor(depth);
    if (left === null) return null;
    while (peek()?.type === "sym" && (peek().val === "*" || peek().val === "/")) {
      const op = consume().val;
      const right = parseFactor(depth);
      if (right === null) return null;
      if (op === "/") {
        if (right === 0) return null;
        left /= right;
      } else {
        left *= right;
      }
      if (!Number.isFinite(left)) return null;
    }
    return left;
  };
  const parseFactor = (depth = 0) => {
    if (depth > MAX_EXPR_DEPTH) return null;
    const tk = peek();
    if (!tk) return null;
    if (tk.type === "sym" && (tk.val === "+" || tk.val === "-")) {
      consume();
      const sub = parseFactor(depth + 1);
      return sub === null ? null : tk.val === "-" ? -sub : sub;
    }
    if (tk.type === "num") {
      consume();
      return tk.val;
    }
    if (tk.type === "sym" && tk.val === "(") {
      consume();
      const val = parseExpr(depth + 1);
      if (val === null || peek()?.type !== "sym" || peek().val !== ")") return null;
      consume();
      return val;
    }
    if (tk.type === "id") {
      const fn = consume().val;
      if (vars && Object.hasOwn(vars, fn) && peek()?.val !== "(") return vars[fn];
      if (fn === "e" && peek()?.val !== "(") return Math.E;
      if (fn === "pi" && peek()?.val !== "(") return Math.PI;
      if (peek()?.type !== "sym" || peek().val !== "(") return null;
      consume();
      const args = [];
      while (true) {
        if (args.length >= 64) return null;
        const aVal = parseExpr(depth + 1);
        if (aVal === null) return null;
        args.push(aVal);
        if (peek()?.type === "sym" && peek().val === ",") {
          consume();
          continue;
        }
        if (peek()?.type === "sym" && peek().val === ")") {
          consume();
          break;
        }
        return null;
      }
      if (fn === "calc" && args.length === 1) return args[0];
      if (fn === "min" && args.length >= 1) return args.reduce((a, b) => Math.min(a, b));
      if (fn === "max" && args.length >= 1) return args.reduce((a, b) => Math.max(a, b));
      if (fn === "clamp" && args.length === 3) return Math.max(args[0], Math.min(args[2], args[1]));
      return null;
    }
    return null;
  };
  const out = parseExpr(0);
  return pos === tokens.length && out !== null && Number.isFinite(out) ? out : null;
}

function srgb255ToXyzD65(r255, g255, b255) {
  const lr = linSrgbChannelInv(r255 / 255);
  const lg = linSrgbChannelInv(g255 / 255);
  const lb = linSrgbChannelInv(b255 / 255);
  return [
    0.4123907992659595 * lr + 0.357584339383878 * lg + 0.1804807884018343 * lb,
    0.21263900587151036 * lr + 0.715168678767756 * lg + 0.07219231536073371 * lb,
    0.01933081871559185 * lr + 0.11919477979462599 * lg + 0.9505321522496607 * lb,
  ];
}

function xyzD65ToD50(x, y, z) {
  return [
    1.0479298208405488 * x + 0.022946793341019088 * y - 0.05019222954313557 * z,
    0.029627815688159344 * x + 0.990434484573249 * y - 0.01707382502938514 * z,
    -0.009243058152591178 * x + 0.015055144896577895 * y + 0.7518742899580008 * z,
  ];
}

function spaceToXyzD65(cs, c0, c1, c2) {
  const k0 = Number.isNaN(c0) ? 0 : c0;
  const k1 = Number.isNaN(c1) ? 0 : c1;
  const k2 = Number.isNaN(c2) ? 0 : c2;
  if (cs === "oklab") {
    return linSrgbToXyzD65(...oklabToLinSrgb(k0, k1, k2));
  }
  if (cs === "oklch") {
    const cPos = Math.max(0, k1);
    const hr = (k2 * Math.PI) / 180;
    return linSrgbToXyzD65(...oklabToLinSrgb(k0, cPos * Math.cos(hr), cPos * Math.sin(hr)));
  }
  if (cs === "lab") {
    return labToXyzD65(k0, k1, k2);
  }
  if (cs === "lch") {
    const cPos = Math.max(0, k1);
    const hr = (k2 * Math.PI) / 180;
    return labToXyzD65(k0, cPos * Math.cos(hr), cPos * Math.sin(hr));
  }
  if (cs === "hsl") {
    const [r, g, b] = hslToSrgbFloat(k0, k1 / 100, k2 / 100);
    return colorSpaceComponentsToXyzD65("srgb", r, g, b);
  }
  if (cs === "hwb") {
    const [r, g, b] = hwbToSrgbFloat(k0, k1 / 100, k2 / 100);
    return colorSpaceComponentsToXyzD65("srgb", r, g, b);
  }
  return colorSpaceComponentsToXyzD65(cs, k0, k1, k2);
}

function xyzD65ToSpace(cs, x, y, z) {
  const [lr, lg, lb] = xyzD65ToLinSrgb(x, y, z);
  const [r, g, b] = [linSrgbChannelToSrgbFloat(lr), linSrgbChannelToSrgbFloat(lg), linSrgbChannelToSrgbFloat(lb)];
  if (cs === "srgb") return [r, g, b];
  if (cs === "srgb-linear") return [lr, lg, lb];
  if (cs === "xyz" || cs === "xyz-d65") return [x, y, z];
  if (cs === "xyz-d50") return xyzD65ToD50(x, y, z);
  if (cs === "display-p3" || cs === "display-p3-linear") {
    const enc = (c) => {
      if (cs === "display-p3-linear") return c;
      const s = c < 0 ? -1 : 1;
      const a = Math.abs(c);
      return a > 0.0031308 ? s * (1.055 * Math.pow(a, 1 / 2.4) - 0.055) : 12.92 * c;
    };
    return [
      enc(2.493496911941425 * x - 0.9313836179191239 * y - 0.40271078445071684 * z),
      enc(-0.8294889695615747 * x + 1.7626640603183463 * y + 0.023624685841943577 * z),
      enc(0.03584583024378447 * x - 0.07617238926804182 * y + 0.9568845240076872 * z),
    ];
  }
  if (cs === "a98-rgb") {
    const enc = (c) => (c < 0 ? -1 : 1) * Math.pow(Math.abs(c), 256 / 563);
    return [
      enc(2.0415879038107465 * x - 0.5650069742788596 * y - 0.34473135077832956 * z),
      enc(-0.9692436362808795 * x + 1.8759675015077202 * y + 0.04155505740717557 * z),
      enc(0.013444280632031142 * x - 0.11836239223101838 * y + 1.0151749943912054 * z),
    ];
  }
  if (cs === "prophoto-rgb") {
    const [x50, y50, z50] = xyzD65ToD50(x, y, z);
    const enc = (c) => {
      const s = c < 0 ? -1 : 1;
      const a = Math.abs(c);
      return a >= 1 / 512 ? s * Math.pow(a, 1 / 1.8) : 16 * c;
    };
    return [
      enc(1.3457989731028281 * x50 - 0.25558010007997534 * y50 - 0.05110628506753401 * z50),
      enc(-0.5446224939028347 * x50 + 1.5082327413132781 * y50 + 0.02053603239147973 * z50),
      enc(1.2119675456389454 * z50),
    ];
  }
  if (cs === "rec2020") {
    const alpha = 1.09929682680944;
    const beta = 0.018053968510807;
    const enc = (c) => {
      const s = c < 0 ? -1 : 1;
      const a = Math.abs(c);
      return a > beta ? s * (alpha * Math.pow(a, 0.45) - (alpha - 1)) : 4.5 * c;
    };
    return [
      enc(1.7166511879712674 * x - 0.35567078377639233 * y - 0.25336628137365974 * z),
      enc(-0.6666843518324892 * x + 1.6164812366349395 * y + 0.01576854581391113 * z),
      enc(0.017639857445310783 * x - 0.042770613257808524 * y + 0.9421031212354738 * z),
    ];
  }
  if (cs === "oklab" || cs === "oklch") {
    const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
    const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
    const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
    const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
    const ca = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
    const cb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
    if (cs === "oklab") return [L, ca, cb];
    const C = Math.hypot(ca, cb);
    const h = C <= 1e-6 ? NaN : ((Math.atan2(cb, ca) * 180) / Math.PI + 360) % 360;
    return [L, C, h];
  }
  if (cs === "lab" || cs === "lch") {
    const [x50, y50, z50] = xyzD65ToD50(x, y, z);
    const kappa = 24389 / 27;
    const eps = 216 / 24389;
    const xr = x50 / (0.3457 / 0.3585);
    const yr = y50;
    const zr = z50 / ((1 - 0.3457 - 0.3585) / 0.3585);
    const f = (t) => (t > eps ? Math.cbrt(t) : (kappa * t + 16) / 116);
    const fx = f(xr);
    const fy = f(yr);
    const fz = f(zr);
    const L = 116 * fy - 16;
    const ca = 500 * (fx - fy);
    const cb = 200 * (fy - fz);
    if (cs === "lab") return [L, ca, cb];
    const C = Math.hypot(ca, cb);
    const h = C <= 1e-4 ? NaN : ((Math.atan2(cb, ca) * 180) / Math.PI + 360) % 360;
    return [L, C, h];
  }
  if (cs === "hsl" || cs === "hwb") {
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = max - min;
    let h = NaN;
    if (d > 1e-6) {
      if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
      else if (max === g) h = ((b - r) / d + 2) * 60;
      else h = ((r - g) / d + 4) * 60;
      h = ((h % 360) + 360) % 360;
    }
    if (cs === "hwb") return [h, min * 100, (1 - max) * 100];
    const l = (max + min) / 2;
    const denom = 1 - Math.abs(2 * l - 1);
    const s = d === 0 || denom <= 1e-9 ? 0 : d / denom;
    if (s <= 1e-6 || l <= 1e-6 || l >= 1 - 1e-6) h = NaN;
    return [h, s * 100, l * 100];
  }
  return null;
}

function convertSpaceColor(col, targetCs) {
  if (col.cs === targetCs) return [...col.comps];
  const xyz = spaceToXyzD65(col.cs, col.comps[0], col.comps[1], col.comps[2]);
  if (!xyz) return null;
  const out = xyzD65ToSpace(targetCs, xyz[0], xyz[1], xyz[2]);
  if (!out) return null;
  const ANALOGOUS_CATS = {
    srgb: ["r", "g", "b"],
    "srgb-linear": ["r", "g", "b"],
    "display-p3": ["r", "g", "b"],
    "display-p3-linear": ["r", "g", "b"],
    "a98-rgb": ["r", "g", "b"],
    "prophoto-rgb": ["r", "g", "b"],
    rec2020: ["r", "g", "b"],
    xyz: ["x", "y", "z"],
    "xyz-d50": ["x", "y", "z"],
    "xyz-d65": ["x", "y", "z"],
    lab: ["L", "a", "b_opp"],
    oklab: ["L", "a", "b_opp"],
    lch: ["L", "C", "H"],
    oklch: ["L", "C", "H"],
    hsl: ["H", "C", "L"],
    hwb: ["H", null, null],
  };
  const srcCats = ANALOGOUS_CATS[col.cs];
  const dstCats = ANALOGOUS_CATS[targetCs];
  if (srcCats && dstCats) {
    for (let i = 0; i < 3; i++) {
      const cat = srcCats[i];
      if (!cat || !Number.isNaN(col.comps[i])) continue;
      const dstIdx = dstCats.indexOf(cat);
      if (dstIdx !== -1) out[dstIdx] = NaN;
    }
  }
  return out;
}

function interpolateHue(h1, h2, w1, w2, method = "shorter") {
  if (Number.isNaN(h1) && Number.isNaN(h2)) return NaN;
  if (Number.isNaN(h1)) return h2;
  if (Number.isNaN(h2)) return h1;
  let a = ((h1 % 360) + 360) % 360;
  let b = ((h2 % 360) + 360) % 360;
  if (method === "shorter") {
    if (b - a > 180) a += 360;
    else if (b - a < -180) b += 360;
  } else if (method === "longer") {
    const diff = b - a;
    if (diff > 0 && diff < 180) a += 360;
    else if (diff > -180 && diff <= 0) b += 360;
  } else if (method === "increasing") {
    if (b < a) b += 360;
  } else if (method === "decreasing") {
    if (a < b) a += 360;
  }
  return (((a * w1 + b * w2) % 360) + 360) % 360;
}

const MAX_COLOR_EXPR_LEN = 16_384;
const MAX_COLOR_RESOLVE_DEPTH = 32;
const MAX_COLOR_RESOLVE_STEPS = 2_000;
const COLOR_EXPR_MEMO = new WeakMap();
const COLOR_RGBA_MEMO = new WeakMap();

export function parseCssColorToSpaceColor(trimmed, mode = null, depth = 0) {
  if (depth > MAX_COLOR_RESOLVE_DEPTH) return null;
  const rawTrim = String(trimmed || "").trim();
  if (!rawTrim || rawTrim.length > MAX_COLOR_EXPR_LEN) return null;
  const s = rawTrim.includes("/*") ? stripCssComments(rawTrim).trim() : rawTrim;
  if (!s) return null;
  const normMode = typeof mode === "string" && mode.trim() ? mode.trim().toLowerCase() : null;
  const low = s.toLowerCase();
  if (low === "transparent") return { cs: "srgb", comps: [0, 0, 0], alpha: 0 };
  if (/^#[0-9a-f]+$/i.test(s)) {
    const hx = parseHexToRgba(s);
    return hx ? { cs: "srgb", comps: [hx[0] / 255, hx[1] / 255, hx[2] / 255], alpha: hx[3] } : null;
  }
  if (Object.prototype.hasOwnProperty.call(CSS_NAMED_COLORS, low)) {
    const hx = parseHexToRgba("#" + CSS_NAMED_COLORS[low]);
    return hx ? { cs: "srgb", comps: [hx[0] / 255, hx[1] / 255, hx[2] / 255], alpha: hx[3] } : null;
  }
  const outer = parseOuterCssCall(s);
  if (!outer) return null;
  const { fn, body } = outer;

  if (fn === "light-dark") {
    const args = splitCssTopLevel(body, ",");
    if (args.length !== 2) return null;
    const [used, other] = normMode === "dark" ? [args[1], args[0]] : args;
    // The other color decides too whether a browser takes the value. One that is not known here (`currentColor`, `var()`) may be valid.
    if (!CSS_UNKNOWN_COLOR_RE.test(other) && !parseCssColorToSpaceColor(other, normMode, depth + 1)) return null;
    return parseCssColorToSpaceColor(used, normMode, depth + 1);
  }

  if (fn === "color-mix") {
    const args = splitCssTopLevel(body, ",");
    if (args.length !== 3) return null;
    const methodToks = args[0].toLowerCase().split(/\s+/).filter(Boolean);
    if (methodToks[0] !== "in" || !methodToks[1]) return null;
    const cs = methodToks[1];
    let hueMethod = "shorter";
    if (methodToks.length > 2) {
      if (methodToks.length !== 4 || methodToks[3] !== "hue" || !/^(?:shorter|longer|increasing|decreasing)$/.test(methodToks[2])) {
        return null;
      }
      hueMethod = methodToks[2];
      if (!/^(?:hsl|hwb|lch|oklch)$/.test(cs)) return null;
    }
    const parseMixStop = (stopStr) => {
      const sp = splitCssTopLevelSpaces(stopStr);
      if (sp.length < 1) return null;
      const tryPct = (tok) => {
        const em = evalCssNumericExpr(tok, 100, "scalar");
        return em !== null && (tok.includes("%") || /^(?:calc|min|max|clamp)\s*\(/i.test(tok)) ? em : null;
      };
      let pct = null;
      let colStr = stopStr;
      if (sp.length >= 2) {
        const pLast = tryPct(sp[sp.length - 1]);
        const pFirst = pLast === null ? tryPct(sp[0]) : null;
        if (pLast !== null) {
          pct = pLast;
          colStr = sp.slice(0, -1).join(" ");
        } else if (pFirst !== null) {
          pct = pFirst;
          colStr = sp.slice(1).join(" ");
        }
      }
      const col = parseCssColorToSpaceColor(colStr, normMode, depth + 1);
      return col ? { col, pct } : null;
    };
    const s1 = parseMixStop(args[1]);
    const s2 = parseMixStop(args[2]);
    if (!s1 || !s2) return null;
    let p1 = s1.pct;
    let p2 = s2.pct;
    if (p1 === null && p2 === null) {
      p1 = 50;
      p2 = 50;
    } else if (p1 === null) {
      p1 = 100 - p2;
    } else if (p2 === null) {
      p2 = 100 - p1;
    }
    if (p1 < 0 || p2 < 0 || p1 > 100 || p2 > 100 || p1 + p2 <= 0) return null;
    const pSum = p1 + p2;
    const alphaMult = pSum < 100 ? pSum / 100 : 1;
    const w2 = p2 / pSum;
    const w1 = 1 - w2;
    const v1 = convertSpaceColor(s1.col, cs);
    const v2 = convertSpaceColor(s2.col, cs);
    if (!v1 || !v2) return null;
    let a1 = s1.col.alpha;
    let a2 = s2.col.alpha;
    if (Number.isNaN(a1) && Number.isNaN(a2)) {
      return { cs, comps: [0, 0, 0], alpha: 0 };
    }
    if (Number.isNaN(a1)) a1 = a2;
    if (Number.isNaN(a2)) a2 = a1;
    const aMix = a1 * w1 + a2 * w2;
    if (aMix <= 0) return { cs, comps: [0, 0, 0], alpha: 0 };
    const hueIdx = cs === "oklch" || cs === "lch" ? 2 : cs === "hsl" || cs === "hwb" ? 0 : -1;
    const res = [0, 1, 2].map((idx) => {
      if (idx === hueIdx) return interpolateHue(v1[idx], v2[idx], w1, w2, hueMethod);
      let c1 = v1[idx];
      let c2 = v2[idx];
      if (Number.isNaN(c1) && Number.isNaN(c2)) return NaN;
      if (Number.isNaN(c1)) c1 = c2;
      if (Number.isNaN(c2)) c2 = c1;
      return (c1 * a1 * w1 + c2 * a2 * w2) / aMix;
    });
    return { cs, comps: res, alpha: clamp01(aMix * alphaMult) };
  }

  if (!/^(?:oklch|oklab|rgba?|hsla?|hwb|lab|lch|color)$/.test(fn)) return null;
  const slashParts = splitCssTopLevel(body, "/");
  if (slashParts.length > 2) return null;
  const mainStr = slashParts[0].trim();
  let vars = null;
  let alpha = 1;
  let effectiveParts = null;
  let effectiveColorCs = null;
  if (/^from\s+/i.test(mainStr)) {
    const rcsToks = splitCssTopLevelSpaces(mainStr);
    if (rcsToks.length < 4 || rcsToks[0].toLowerCase() !== "from") return null;
    const originCol = parseCssColorToSpaceColor(rcsToks[1], normMode, depth + 1);
    if (!originCol) return null;
    const origAlpha = Number.isNaN(originCol.alpha) ? 0 : originCol.alpha;
    alpha = originCol.alpha;
    const targetCs =
      fn === "color"
        ? (rcsToks[2] || "").toLowerCase()
        : fn === "rgb" || fn === "rgba"
        ? "srgb"
        : fn === "hsl" || fn === "hsla"
        ? "hsl"
        : fn;
    const exprToks = fn === "color" ? rcsToks.slice(3) : rcsToks.slice(2);
    if (exprToks.length !== 3) return null;
    if (fn === "color" && !colorSpaceComponentsToLinSrgb(targetCs, 0, 0, 0)) return null;
    const origComps = convertSpaceColor(originCol, targetCs);
    if (!origComps) return null;
    const z = (v) => (Number.isNaN(v) ? 0 : v);
    const [o0, o1, o2] = [z(origComps[0]), z(origComps[1]), z(origComps[2])];
    if (fn === "rgb" || fn === "rgba") {
      vars = { r: o0 * 255, g: o1 * 255, b: o2 * 255, alpha: origAlpha };
    } else if (fn === "hsl" || fn === "hsla") {
      vars = { h: o0, s: o1, l: o2, alpha: origAlpha };
    } else if (fn === "hwb") {
      vars = { h: o0, w: o1, b: o2, alpha: origAlpha };
    } else if (fn === "lab" || fn === "oklab") {
      vars = { l: o0, a: o1, b: o2, alpha: origAlpha };
    } else if (fn === "lch" || fn === "oklch") {
      vars = { l: o0, c: o1, h: o2, alpha: origAlpha };
    } else if (targetCs.startsWith("xyz")) {
      vars = { x: o0, y: o1, z: o2, alpha: origAlpha };
    } else {
      vars = { r: o0, g: o1, b: o2, alpha: origAlpha };
    }
    effectiveColorCs = targetCs;
    effectiveParts = exprToks;
  }
  if (slashParts.length === 2) {
    const aVal = parseCssAlpha(slashParts[1], vars);
    if (aVal === null) return null;
    alpha = Number.isNaN(aVal) ? NaN : clamp01(aVal);
  }
  const commaParts = effectiveParts ? [] : splitCssTopLevel(mainStr, ",");
  const hasCommas = !effectiveParts && commaParts.length > 1;
  const parts = effectiveParts || (hasCommas ? commaParts : splitCssTopLevelSpaces(mainStr));
  // One number, percentage, angle or function, or a channel of the origin color: `1+2` is two numbers, `pi` alone is none.
  const isPart = (p) => /^\s*(?:[-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[-+]?\d+)?(?:%|deg|grad|rad|turn)?|none|[a-z-]+\([^]*\))\s*$/i.test(p) || (vars !== null && Object.hasOwn(vars, p.trim().toLowerCase()));
  if (!parts.slice(fn === "color" && !effectiveParts ? 1 : 0).every(isPart)) return null;
  const evalPart = (p, scale, kind, names) => {
    const v = evalCssNumericExpr(p, scale, kind, names);
    if (v === null || !/%[^]*\)/.test(p)) return v;
    // A percentage and a number do not add up (`calc(1% + 2)`): the value must grow with what 100% stands for.
    const twice = evalCssNumericExpr(p, scale * 2, kind, names);
    return twice !== null && Math.abs(twice - 2 * v) <= 1e-9 * Math.max(1, Math.abs(v)) ? v : null;
  };
  if (hasCommas) {
    // The old syntax: only rgb() and hsl(), the alpha after a comma, no `none`, percentages for saturation and lightness, and
    // in rgb() three numbers or three percentages.
    const isPct = parts.slice(0, 3).map((p) => p.includes("%"));
    if (!/^(?:rgb|hsl)a?$/.test(fn) || slashParts.length > 1 || parts.some((p) => /^\s*none\s*$/i.test(p))) return null;
    if (fn.startsWith("hsl") ? !isPct[1] || !isPct[2] : isPct.includes(true) && isPct.includes(false)) return null;
  }
  if (fn === "color") {
    const cs = effectiveColorCs || (parts.length === 4 ? parts[0].toLowerCase() : "");
    const cToks = effectiveColorCs ? parts : parts.slice(1);
    if (!cs || cToks.length !== 3) return null;
    const vals = cToks.map((p) => {
      if (/^none$/i.test(p)) return NaN;
      const v = evalPart(p, 1, "scalar", vars);
      return v !== null && Number.isFinite(v) ? v : null;
    });
    if (vals.some((v) => v === null)) return null;
    if (!colorSpaceComponentsToLinSrgb(cs, 0, 0, 0)) return null;
    return { cs, comps: vals, alpha };
  }
  if (fn === "rgb" || fn === "rgba" || fn === "hsl" || fn === "hsla" || fn === "hwb") {
    if (fn !== "hwb" && hasCommas && parts.length === 4 && slashParts.length === 1) {
      const aVal = parseCssAlpha(parts[3], vars);
      if (aVal === null) return null;
      alpha = Number.isNaN(aVal) ? NaN : clamp01(aVal);
    } else if (parts.length !== 3) {
      return null;
    }
    if (fn === "rgb" || fn === "rgba") {
      const ch = parts.slice(0, 3).map((p) => {
        if (/^none$/i.test(p)) return NaN;
        const v = evalPart(p, 255, "scalar", vars);
        return v !== null && Number.isFinite(v) ? clamp01(v / 255) : null;
      });
      return ch.every((v) => v !== null) ? { cs: "srgb", comps: ch, alpha } : null;
    }
    const h = /^none$/i.test(parts[0]) ? NaN : parseCssAngleDeg(parts[0], vars);
    const p1v = /^none$/i.test(parts[1]) ? NaN : evalPart(parts[1], 100, "scalar", vars);
    const p2v = /^none$/i.test(parts[2]) ? NaN : evalPart(parts[2], 100, "scalar", vars);
    if (h === null || p1v === null || p2v === null || (!Number.isNaN(p1v) && !Number.isFinite(p1v)) || (!Number.isNaN(p2v) && !Number.isFinite(p2v))) {
      return null;
    }
    return { cs: fn === "hwb" ? "hwb" : "hsl", comps: [h, p1v, p2v], alpha };
  }
  if (parts.length !== 3) return null;
  const parseUnitOrPct = (p, pctScale) => {
    if (/^none$/i.test(p)) return NaN;
    const n = evalPart(p, pctScale, "scalar", vars);
    return n !== null && Number.isFinite(n) ? n : null;
  };
  if (fn === "lab" || fn === "lch") {
    const L = parseUnitOrPct(parts[0], 100);
    if (L === null) return null;
    if (fn === "lab") {
      const a = parseUnitOrPct(parts[1], 125);
      const b = parseUnitOrPct(parts[2], 125);
      if (a === null || b === null) return null;
      return { cs: "lab", comps: [L, a, b], alpha };
    }
    const rawC = parseUnitOrPct(parts[1], 150);
    const h = /^none$/i.test(parts[2]) ? NaN : parseCssAngleDeg(parts[2], vars);
    if (rawC === null || h === null) return null;
    return { cs: "lch", comps: [L, Number.isNaN(rawC) ? NaN : Math.max(0, rawC), h], alpha };
  }
  const L = parseUnitOrPct(parts[0], 1);
  if (L === null) return null;
  if (fn === "oklab") {
    const a = parseUnitOrPct(parts[1], 0.4);
    const b = parseUnitOrPct(parts[2], 0.4);
    if (a === null || b === null) return null;
    return { cs: "oklab", comps: [L, a, b], alpha };
  }
  const C = parseUnitOrPct(parts[1], 0.4);
  const h = /^none$/i.test(parts[2]) ? NaN : parseCssAngleDeg(parts[2], vars);
  if (C === null || h === null) return null;
  return { cs: "oklch", comps: [L, Number.isNaN(C) ? NaN : Math.max(0, C), h], alpha };
}

export function parseCssColorToRgba(trimmed, mode = null) {
  const sp = parseCssColorToSpaceColor(trimmed, mode);
  if (!sp) return null;
  const alpha = Number.isNaN(sp.alpha) ? 0 : sp.alpha;
  const c0 = Number.isNaN(sp.comps[0]) ? 0 : sp.comps[0];
  const c1 = Number.isNaN(sp.comps[1]) ? 0 : sp.comps[1];
  const c2 = Number.isNaN(sp.comps[2]) ? 0 : sp.comps[2];
  const cs = sp.cs;
  if (cs === "oklch") return withAlpha(oklchToSrgb(c0, c1, c2), alpha);
  if (cs === "oklab") return withAlpha(oklabToSrgb(c0, c1, c2), alpha);
  if (cs === "lab") return withAlpha(labToSrgb(c0, c1, c2), alpha);
  if (cs === "lch") {
    const hr = (c2 * Math.PI) / 180;
    return withAlpha(labToSrgb(c0, Math.max(0, c1) * Math.cos(hr), Math.max(0, c1) * Math.sin(hr)), alpha);
  }
  if (cs === "hsl") return withAlpha(hslToSrgb(c0, c1 / 100, c2 / 100), alpha);
  if (cs === "hwb") return withAlpha(hwbToSrgb(c0, c1 / 100, c2 / 100), alpha);
  const rgb = colorSpaceComponentsToSrgb(cs, c0, c1, c2);
  return rgb ? withAlpha(rgb, alpha) : null;
}

const modePrefixCache = new WeakMap();
function getModePrefixes(byPath) {
  let cached = modePrefixCache.get(byPath);
  if (cached) return cached;
  const set = new Set(["light", "dark"]);
  for (const k of byPath.keys()) {
    const mm = /(?:^|\.)(light|dark)(?:\.|$)/i.exec(k);
    if (mm) set.add(mm[1]);
  }
  cached = [...set];
  modePrefixCache.set(byPath, cached);
  return cached;
}

function findNextLightDarkCall(str, startPos = 0) {
  let quote = null;
  for (let i = startPos; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === "\\" && i + 1 < str.length) {
        i += i + 2 < str.length && str[i + 1] === "\r" && str[i + 2] === "\n" ? 2 : 1;
      } else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < str.length) {
      i += i + 2 < str.length && str[i + 1] === "\r" && str[i + 2] === "\n" ? 2 : 1;
      continue;
    }
    if (ch === "/" && str[i + 1] === "*") {
      const ce = str.indexOf("*/", i + 2);
      if (ce === -1) return -1;
      i = ce + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (
      (ch === "l" || ch === "L") &&
      (i === 0 || !/[a-zA-Z0-9_-]/.test(str[i - 1])) &&
      str.slice(i, i + 10).toLowerCase() === "light-dark"
    ) {
      let k = i + 10;
      while (k < str.length && /\s/.test(str[k])) k++;
      if (str[k] === "(") return i;
    }
  }
  return -1;
}

function selectLightDarkBranches(cssStr, mode) {
  const normMode = typeof mode === "string" && mode.trim() ? mode.trim().toLowerCase() : null;
  let cur = String(cssStr || "");
  let safety = 0;
  while (safety++ < 32) {
    const foundIdx = findNextLightDarkCall(cur, 0);
    if (foundIdx === -1) return cur;
    const openP = cur.indexOf("(", foundIdx);
    const closeP = findBalancedCssParenEndSkippingComments(cur, openP);
    if (closeP === -1) return null;
    const body = cur.slice(openP + 1, closeP);
    const args = splitCssTopLevel(body, ",");
    if (args.length !== 2) return null;
    const picked = (normMode === "dark" ? args[1] : args[0]).trim();
    cur = `${cur.slice(0, foundIdx)}${picked}${cur.slice(closeP + 1)}`;
  }
  return cur;
}

function resolveModeScopedJsonPointerRef(ref, byPath, pickModeTarget, stack = [], mode = null) {
  if (typeof ref === "string" && ref.startsWith("#/") && typeof pickModeTarget === "function") {
    const segs = ref
      .slice(2)
      .split("/")
      .filter(Boolean)
      .map((p) => p.replaceAll("~1", "/").replaceAll("~0", "~"));
    for (let i = segs.length; i > 0; i--) {
      const rawCandidate = segs.slice(0, i).filter((seg) => seg !== "$root").join(".");
      if (!rawCandidate) continue;
      const modeTarget = pickModeTarget(rawCandidate);
      const candidates = [];
      if (modeTarget) candidates.push(modeTarget);
      if (byPath.has(rawCandidate) && !stack.includes(rawCandidate) && rawCandidate !== modeTarget) {
        candidates.push(rawCandidate);
      }
      for (const cand of candidates) {
        const tok = byPath.get(cand);
        const rest = segs.slice(i);
        if (rest.length === 0) {
          return { valid: true, path: cand, subPath: [], extSubPath: null };
        }
        if (rest[0] === "$value" || rest[0] === "value") {
          const sub = rest.slice(1);
          if (sub.length === 0) return { valid: true, path: cand, subPath: [], extSubPath: null };
          const modeVal = resolveTokenModeValue(tok, mode);
          if ((modeVal !== undefined && traversePointerSubPath(modeVal, sub).found) || traversePointerSubPath(tok?.value, sub).found) {
            return { valid: true, path: cand, subPath: sub, extSubPath: null };
          }
          continue;
        }
        if (rest[0] === "$extensions" || rest[0] === "extensions") {
          const sub = rest.slice(1);
          const trav = traversePointerSubPath(tok?.rawExtensions, sub);
          if (trav.found) return { valid: true, path: cand, subPath: [], extSubPath: sub };
        }
      }
    }
  }
  return resolveJsonPointerRef(ref, byPath);
}

function extractPointerValue(ref, byPath, mode = null, resolvedInfo = null, hitRef = null) {
  const info = resolvedInfo || resolveJsonPointerRef(ref, byPath);
  if (!info.valid || !info.path) return undefined;
  const tTok = byPath.get(info.path);
  if (!tTok) return undefined;
  if (info.extSubPath) {
    const trav = traversePointerSubPath(tTok.rawExtensions, info.extSubPath);
    return trav.found ? unwrapModeEntry(trav.value) : undefined;
  }
  if (info.subPath.length > 0) {
    const subHit = { modeHit: false };
    const modeVal = resolveTokenModeValue(tTok, mode, subHit);
    if (modeVal !== undefined) {
      const travMode = traversePointerSubPath(modeVal, info.subPath);
      if (travMode.found) {
        if (hitRef && subHit.modeHit) hitRef.modeHit = true;
        return travMode.value;
      }
    }
    if (tTok.value != null && tTok.value !== modeVal) {
      const travBase = traversePointerSubPath(tTok.value, info.subPath);
      if (travBase.found) return travBase.value;
    }
    return undefined;
  }
  return resolveTokenModeValue(tTok, mode, hitRef);
}

function pickModeScopedTokenTarget(t, byPath, stack, normMode, budget) {
  if (!t) return null;
  if ((normMode === "light" || normMode === "dark") && !/^(?:light|dark)\./i.test(t)) {
    const prefixes = getModePrefixes(byPath).filter((mp) => mp.toLowerCase() === normMode);
    for (const mp of prefixes) {
      const pref = `${mp}.${t}`;
      if (byPath.has(pref)) {
        if (!stack.includes(pref)) return pref;
        budget.blocked = true;
      }
      for (let dotIdx = t.indexOf("."); dotIdx !== -1; dotIdx = t.indexOf(".", dotIdx + 1)) {
        const mid = `${t.slice(0, dotIdx)}.${mp}.${t.slice(dotIdx + 1)}`;
        if (byPath.has(mid)) {
          if (!stack.includes(mid)) return mid;
          budget.blocked = true;
        }
      }
      const suf = `${t}.${mp}`;
      if (byPath.has(suf)) {
        if (!stack.includes(suf)) return suf;
        budget.blocked = true;
      }
    }
  }
  if (byPath.has(t)) {
    if (!stack.includes(t)) return t;
    budget.blocked = true;
  }
  return null;
}

function resolveInlineRefScalarOrCssExprValue(rawVal, refStack, byPath, normMode, hitRef, budget) {
  if (refStack.length > MAX_COLOR_RESOLVE_DEPTH || budget.steps >= budget.limit) {
    budget.hitLimit = true;
    return null;
  }
  const colorExpr = resolveColorToCssExpr(rawVal, byPath, refStack, normMode, hitRef, budget);
  if (colorExpr) return colorExpr;
  if (typeof rawVal === "number" && Number.isFinite(rawVal)) return String(rawVal);
  const pickTarget = (t) => pickModeScopedTokenTarget(t, byPath, refStack, normMode, budget);
  if (typeof rawVal === "string") {
    const s = rawVal.trim();
    const nestedAlias = aliasTarget(s);
    if (nestedAlias) {
      const np = pickTarget(nestedAlias);
      if (np && !refStack.includes(np)) {
        return resolveInlineRefScalarOrCssExprValue(
          resolveTokenModeValue(byPath.get(np), normMode, hitRef),
          [...refStack, np],
          byPath,
          normMode,
          hitRef,
          budget
        );
      }
    }
    if (/^[-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:%|deg|rad|grad|turn)?$/i.test(s)) return s;
  } else if (isDtcgRefObj(rawVal)) {
    const ptrInfo = resolveModeScopedJsonPointerRef(rawVal.$ref, byPath, pickTarget, refStack, normMode);
    if (ptrInfo.valid && ptrInfo.path && !refStack.includes(ptrInfo.path)) {
      const subVal = extractPointerValue(rawVal.$ref, byPath, normMode, ptrInfo, hitRef);
      if (subVal != null) {
        return resolveInlineRefScalarOrCssExprValue(subVal, [...refStack, ptrInfo.path], byPath, normMode, hitRef, budget);
      }
    }
  }
  return null;
}

function resolveColorToCssExpr(val, byPath, stack = [], mode = null, hitRef = null, budget = null) {
  const b = budget || { steps: 0, limit: MAX_COLOR_RESOLVE_STEPS, hitLimit: false, blocked: false };
  if (stack.length > MAX_COLOR_RESOLVE_DEPTH || ++b.steps > b.limit) {
    b.hitLimit = true;
    return null;
  }
  if (typeof val === "string" && val.length > MAX_COLOR_EXPR_LEN) return null;
  const normMode = typeof mode === "string" && mode.trim() ? mode.trim().toLowerCase() : null;
  const resolveTokenCached = (tokenPath) => {
    let cache = COLOR_EXPR_MEMO.get(byPath);
    if (!cache) {
      cache = new Map();
      COLOR_EXPR_MEMO.set(byPath, cache);
    }
    const mKey = `${normMode || ""}\0${tokenPath}`;
    if (cache.has(mKey)) {
      const entry = cache.get(mKey);
      if (entry.modeHit && hitRef) hitRef.modeHit = true;
      return entry.value;
    }
    const tTok = byPath.get(tokenPath);
    const subHit = { modeHit: false };
    const prevBlocked = b.blocked;
    const prevLimit = b.hitLimit;
    b.blocked = false;
    const v = resolveColorToCssExpr(resolveTokenModeValue(tTok, normMode, subHit), byPath, [...stack, tokenPath], normMode, subHit, b);
    const subBlocked = b.blocked;
    b.blocked = prevBlocked || subBlocked;
    if (subHit.modeHit && hitRef) hitRef.modeHit = true;
    if (!subBlocked && !b.hitLimit && !prevLimit) {
      cache.set(mKey, { value: v, modeHit: subHit.modeHit });
    }
    return v;
  };
  const pickModeTarget = (t) => pickModeScopedTokenTarget(t, byPath, stack, normMode, b);
  const resolveInlineRefScalarOrCssExpr = (refTok, refStack) =>
    resolveInlineRefScalarOrCssExprValue(resolveTokenModeValue(refTok, normMode, hitRef), refStack, byPath, normMode, hitRef, b);
  if (typeof val === "string") {
    const target = aliasTarget(val);
    const picked = pickModeTarget(target);
    if (picked) {
      return resolveTokenCached(picked);
    }
    const trimmed = val.trim();
    const ldCall = /^light-dark\s*\(/i.test(trimmed) ? parseOuterCssCall(trimmed) : null;
    if (ldCall?.fn === "light-dark") {
      const ldArgs = splitCssTopLevel(ldCall.body, ",");
      if (ldArgs.length === 2) {
        return resolveColorToCssExpr(normMode === "dark" ? ldArgs[1] : ldArgs[0], byPath, stack, normMode, hitRef, b);
      }
      return null;
    }
    let expanded = trimmed;
    if (/\blight-dark\s*\(/i.test(expanded)) {
      const ldSelected = selectLightDarkBranches(expanded, normMode);
      if (ldSelected === null) return null;
      expanded = ldSelected;
    }
    if (/\{[^}]+\}/.test(expanded)) {
      let failedRef = false;
      let outLen = expanded.length;
      expanded = expanded.replace(/\{([^}]+)\}/g, (full, inner) => {
        if (failedRef || b.steps >= b.limit) {
          failedRef = true;
          return full;
        }
        const pt = pickModeTarget(inner.trim().replace(/\.\$root$/i, ""));
        if (!pt) {
          failedRef = true;
          return full;
        }
        let expr = resolveTokenCached(pt);
        if (!expr) {
          expr = resolveInlineRefScalarOrCssExpr(byPath.get(pt), [...stack, pt]);
        }
        if (!expr) {
          failedRef = true;
          return full;
        }
        outLen += expr.length - full.length;
        if (outLen > MAX_COLOR_EXPR_LEN) {
          failedRef = true;
          return full;
        }
        return expr;
      });
      if (failedRef || expanded.length > MAX_COLOR_EXPR_LEN) return null;
    }
    return parseCssColorToSpaceColor(expanded, normMode) ? expanded : null;
  }
  if (val && typeof val === "object") {
    if (val.$ref) {
      const ptrInfo = resolveModeScopedJsonPointerRef(val.$ref, byPath, pickModeTarget, stack, normMode);
      if (ptrInfo.valid && ptrInfo.path && !stack.includes(ptrInfo.path)) {
        if (ptrInfo.subPath.length > 0 || ptrInfo.extSubPath) {
          const subVal = extractPointerValue(val.$ref, byPath, normMode, ptrInfo, hitRef);
          return subVal != null ? resolveColorToCssExpr(subVal, byPath, [...stack, ptrInfo.path], normMode, hitRef, b) : null;
        }
        const pt = pickModeTarget(ptrInfo.path);
        if (pt) {
          return resolveTokenCached(pt);
        }
      }
      return null;
    }
    if (Array.isArray(val.components) && val.components.length >= 3) {
      const rawCs = typeof val.colorSpace === "string" ? val.colorSpace.toLowerCase() : val.colorSpace == null ? "srgb" : "";
      const cs = rawCs === "xyz" ? "xyz-d65" : rawCs;
      const resolveCompNum = (rawItem, seenDepth = 0) => {
        if (seenDepth > MAX_COLOR_RESOLVE_DEPTH) return null;
        if (typeof rawItem === "number" && Number.isFinite(rawItem)) return rawItem;
        if (typeof rawItem === "string") {
          const at = aliasTarget(rawItem);
          const pt = at ? pickModeTarget(at) : null;
          if (pt) {
            const s = resolveInlineRefScalarOrCssExpr(byPath.get(pt), [...stack, pt]);
            if (s != null) {
              const n = Number(s);
              if (Number.isFinite(n)) return n;
            }
          }
        } else if (isDtcgRefObj(rawItem)) {
          const ptrInfo = resolveModeScopedJsonPointerRef(rawItem.$ref, byPath, pickModeTarget, stack, normMode);
          if (ptrInfo.valid && ptrInfo.path && !stack.includes(ptrInfo.path)) {
            const subVal = extractPointerValue(rawItem.$ref, byPath, normMode, ptrInfo, hitRef);
            if (subVal != null) {
              if (typeof subVal === "number" && Number.isFinite(subVal)) return subVal;
              if (typeof subVal === "string") {
                if (aliasTarget(subVal)) return resolveCompNum(subVal, seenDepth + 1);
                const n = Number(subVal.trim());
                if (Number.isFinite(n)) return n;
              } else if (isDtcgRefObj(subVal)) {
                return resolveCompNum(subVal, seenDepth + 1);
              }
            }
          }
        }
        return null;
      };
      const hasNoneAlpha = typeof val.alpha === "string" && /^none$/i.test(val.alpha.trim());
      let resolvedAlphaNum = typeof val.alpha === "number" && Number.isFinite(val.alpha) ? val.alpha : null;
      if (!hasNoneAlpha && resolvedAlphaNum === null && val.alpha !== undefined && val.alpha !== null) {
        resolvedAlphaNum = resolveCompNum(val.alpha);
      }
      const alphaStr = hasNoneAlpha
        ? "none"
        : resolvedAlphaNum !== null
        ? String(clamp01(resolvedAlphaNum))
        : "1";
      const fmtNum = (v) => String(Object.is(v, -0) ? 0 : Number(v));
      const compStrs = [];
      const rawNums = [];
      for (const n of val.components.slice(0, 3)) {
        if (typeof n === "string" && /^none$/i.test(n.trim())) {
          compStrs.push("none");
          rawNums.push(0);
        } else {
          const numVal = resolveCompNum(n);
          if (numVal !== null) {
            compStrs.push(fmtNum(numVal));
            rawNums.push(numVal);
          } else {
            return null;
          }
        }
      }
      let expr = null;
      if (cs === "oklch" || cs === "oklab" || cs === "lab" || cs === "lch") {
        expr = `${cs}(${compStrs[0]} ${compStrs[1]} ${compStrs[2]} / ${alphaStr})`;
      } else if (cs === "hsl" || cs === "hwb") {
        const p1 = compStrs[1] === "none" ? "none" : `${compStrs[1]}%`;
        const p2 = compStrs[2] === "none" ? "none" : `${compStrs[2]}%`;
        expr = `${cs}(${compStrs[0]} ${p1} ${p2} / ${alphaStr})`;
      } else if (cs === "srgb") {
        const isLegacy255 =
          rawNums.every((n) => n >= 0 && n <= 255) &&
          (rawNums.some((n) => n > 2) || (rawNums.every((n) => Number.isInteger(n)) && rawNums.some((n) => n > 1)));
        expr = isLegacy255
          ? `rgb(${compStrs[0]} ${compStrs[1]} ${compStrs[2]} / ${alphaStr})`
          : `color(srgb ${compStrs[0]} ${compStrs[1]} ${compStrs[2]} / ${alphaStr})`;
      } else if (colorSpaceComponentsToLinSrgb(cs, 0, 0, 0)) {
        expr = `color(${cs} ${compStrs[0]} ${compStrs[1]} ${compStrs[2]} / ${alphaStr})`;
      } else if (typeof val.hex === "string" && val.hex.trim()) {
        const hexRgba = parseHexToRgba(val.hex.trim()) || parseCssColorToRgba(val.hex.trim());
        if (hexRgba) {
          const effA = hasNoneAlpha ? "none" : typeof val.alpha === "number" && Number.isFinite(val.alpha) ? String(clamp01(val.alpha)) : String(hexRgba[3]);
          expr = `rgb(${hexRgba[0]} ${hexRgba[1]} ${hexRgba[2]} / ${effA})`;
        }
      }
      return expr && parseCssColorToSpaceColor(expr, normMode) ? expr : null;
    }
  }
  return null;
}

function resolveColorRgba(val, byPath, stack = [], mode = null, hitRef = null, budget = null) {
  const b = budget || { steps: 0, limit: MAX_COLOR_RESOLVE_STEPS, hitLimit: false, blocked: false };
  if (stack.length > MAX_COLOR_RESOLVE_DEPTH || ++b.steps > b.limit) {
    b.hitLimit = true;
    return null;
  }
  if (typeof val === "string" && val.length > MAX_COLOR_EXPR_LEN) return null;
  const normMode = typeof mode === "string" && mode.trim() ? mode.trim().toLowerCase() : null;
  const resolveTokenRgbaCached = (tokenPath) => {
    let cache = COLOR_RGBA_MEMO.get(byPath);
    if (!cache) {
      cache = new Map();
      COLOR_RGBA_MEMO.set(byPath, cache);
    }
    const mKey = `${normMode || ""}\0${tokenPath}`;
    if (cache.has(mKey)) {
      const entry = cache.get(mKey);
      if (entry.modeHit && hitRef) hitRef.modeHit = true;
      return entry.value;
    }
    const tTok = byPath.get(tokenPath);
    const subHit = { modeHit: false };
    const prevBlocked = b.blocked;
    const prevLimit = b.hitLimit;
    b.blocked = false;
    const v = resolveColorRgba(resolveTokenModeValue(tTok, normMode, subHit), byPath, [...stack, tokenPath], normMode, subHit, b);
    const subBlocked = b.blocked;
    b.blocked = prevBlocked || subBlocked;
    if (subHit.modeHit && hitRef) hitRef.modeHit = true;
    if (!subBlocked && !b.hitLimit && !prevLimit) {
      cache.set(mKey, { value: v, modeHit: subHit.modeHit });
    }
    return v;
  };
  const resolveTokenExprCachedForRgba = (tokenPath) => {
    let cache = COLOR_EXPR_MEMO.get(byPath);
    if (!cache) {
      cache = new Map();
      COLOR_EXPR_MEMO.set(byPath, cache);
    }
    const mKey = `${normMode || ""}\0${tokenPath}`;
    if (cache.has(mKey)) {
      const entry = cache.get(mKey);
      if (entry.modeHit && hitRef) hitRef.modeHit = true;
      return entry.value;
    }
    return null;
  };
  const pickModeTarget = (t) => pickModeScopedTokenTarget(t, byPath, stack, normMode, b);
  const resolveInlineRefScalarOrCssExpr = (refTok, refStack) =>
    resolveInlineRefScalarOrCssExprValue(resolveTokenModeValue(refTok, normMode, hitRef), refStack, byPath, normMode, hitRef, b);
  if (typeof val === "string") {
    const target = aliasTarget(val);
    const picked = pickModeTarget(target);
    if (picked) {
      return resolveTokenRgbaCached(picked);
    }
    const trimmed = val.trim();
    if (/^#[0-9a-f]+$/i.test(trimmed)) {
      const rgba = parseHexToRgba(trimmed);
      if (rgba) return rgba;
    }
    const ldCall = /^light-dark\s*\(/i.test(trimmed) ? parseOuterCssCall(trimmed) : null;
    if (ldCall?.fn === "light-dark") {
      const ldArgs = splitCssTopLevel(ldCall.body, ",");
      if (ldArgs.length === 2) {
        return resolveColorRgba(normMode === "dark" ? ldArgs[1] : ldArgs[0], byPath, stack, normMode, hitRef, b);
      }
      return null;
    }
    let expanded = trimmed;
    if (/\blight-dark\s*\(/i.test(expanded)) {
      const ldSelected = selectLightDarkBranches(expanded, normMode);
      if (ldSelected === null) return null;
      expanded = ldSelected;
    }
    if (/\{[^}]+\}/.test(expanded)) {
      let failedRef = false;
      let outLen = expanded.length;
      expanded = expanded.replace(/\{([^}]+)\}/g, (full, inner) => {
        if (failedRef || b.steps >= b.limit) {
          failedRef = true;
          return full;
        }
        const pt = pickModeTarget(inner.trim().replace(/\.\$root$/i, ""));
        if (!pt) {
          failedRef = true;
          return full;
        }
        let expr = resolveTokenExprCachedForRgba(pt);
        if (!expr) {
          expr = resolveInlineRefScalarOrCssExpr(byPath.get(pt), [...stack, pt]);
        }
        if (!expr) {
          failedRef = true;
          return full;
        }
        outLen += expr.length - full.length;
        if (outLen > MAX_COLOR_EXPR_LEN) {
          failedRef = true;
          return full;
        }
        return expr;
      });
      if (failedRef || expanded.length > MAX_COLOR_EXPR_LEN) return null;
    }
    return parseCssColorToRgba(expanded, normMode);
  }
  if (val && typeof val === "object") {
    if (val.$ref) {
      const ptrInfo = resolveModeScopedJsonPointerRef(val.$ref, byPath, pickModeTarget, stack, normMode);
      if (ptrInfo.valid && ptrInfo.path && !stack.includes(ptrInfo.path)) {
        if (ptrInfo.subPath.length > 0 || ptrInfo.extSubPath) {
          const subVal = extractPointerValue(val.$ref, byPath, normMode, ptrInfo, hitRef);
          return subVal != null ? resolveColorRgba(subVal, byPath, [...stack, ptrInfo.path], normMode, hitRef, b) : null;
        }
        const pt = pickModeTarget(ptrInfo.path);
        if (pt) {
          return resolveTokenRgbaCached(pt);
        }
      }
      return null;
    }
    if (Array.isArray(val.components) && val.components.length >= 3) {
      const cs = typeof val.colorSpace === "string" ? val.colorSpace.toLowerCase() : val.colorSpace == null ? "srgb" : "";
      const resolveCompNum = (rawItem, seenDepth = 0) => {
        if (seenDepth > MAX_COLOR_RESOLVE_DEPTH) return null;
        if (typeof rawItem === "number" && Number.isFinite(rawItem)) return rawItem;
        if (typeof rawItem === "string") {
          const trimmed = rawItem.trim();
          if (/^none$/i.test(trimmed)) return 0;
          const at = aliasTarget(trimmed);
          const pt = at ? pickModeTarget(at) : null;
          if (pt) {
            const s = resolveInlineRefScalarOrCssExpr(byPath.get(pt), [...stack, pt]);
            if (s != null) {
              const n = Number(s);
              if (Number.isFinite(n)) return n;
            }
          }
        } else if (isDtcgRefObj(rawItem)) {
          const ptrInfo = resolveModeScopedJsonPointerRef(rawItem.$ref, byPath, pickModeTarget, stack, normMode);
          if (ptrInfo.valid && ptrInfo.path && !stack.includes(ptrInfo.path)) {
            const subVal = extractPointerValue(rawItem.$ref, byPath, normMode, ptrInfo, hitRef);
            if (subVal != null) {
              if (typeof subVal === "number" && Number.isFinite(subVal)) return subVal;
              if (typeof subVal === "string") {
                if (aliasTarget(subVal)) return resolveCompNum(subVal, seenDepth + 1);
                const n = Number(subVal.trim());
                if (Number.isFinite(n)) return n;
              } else if (isDtcgRefObj(subVal)) {
                return resolveCompNum(subVal, seenDepth + 1);
              }
            }
          }
        }
        return null;
      };
      const hasAlphaProp = hasOwn(val, "alpha") && val.alpha !== undefined && val.alpha !== null;
      const hasNoneAlpha = typeof val.alpha === "string" && /^none$/i.test(val.alpha.trim());
      let resolvedAlphaNum = null;
      if (hasAlphaProp && !hasNoneAlpha) {
        resolvedAlphaNum = resolveCompNum(val.alpha);
        if (resolvedAlphaNum === null) return null;
      }
      const alpha = hasNoneAlpha ? 0 : resolvedAlphaNum !== null ? clamp01(resolvedAlphaNum) : 1;
      const nums = val.components.slice(0, 3).map((n) => resolveCompNum(n));
      if (!nums.every((n) => typeof n === "number" && Number.isFinite(n))) return null;
      if (cs === "oklch") return withAlpha(oklchToSrgb(nums[0], nums[1], nums[2]), alpha);
      if (cs === "oklab") return withAlpha(oklabToSrgb(nums[0], nums[1], nums[2]), alpha);
      if (cs === "hsl") return withAlpha(hslToSrgb(nums[0], nums[1] / 100, nums[2] / 100), alpha);
      if (cs === "hwb") return withAlpha(hwbToSrgb(nums[0], nums[1] / 100, nums[2] / 100), alpha);
      if (cs === "lab") return withAlpha(labToSrgb(nums[0], nums[1], nums[2]), alpha);
      if (cs === "lch") {
        const cPos = Math.max(0, nums[1]);
        const hr = (nums[2] * Math.PI) / 180;
        return withAlpha(labToSrgb(nums[0], cPos * Math.cos(hr), cPos * Math.sin(hr)), alpha);
      }
      if (cs !== "srgb") {
        const converted = colorSpaceComponentsToSrgb(cs, nums[0], nums[1], nums[2]);
        if (converted) return withAlpha(converted, alpha);
        if (typeof val.hex === "string" && val.hex.trim()) {
          const hexRgba = parseHexToRgba(val.hex.trim()) || parseCssColorToRgba(val.hex.trim());
          if (hexRgba) {
            return [
              hexRgba[0],
              hexRgba[1],
              hexRgba[2],
              hasNoneAlpha ? 0 : resolvedAlphaNum !== null ? clamp01(resolvedAlphaNum) : hexRgba[3],
            ];
          }
        }
        return null;
      }
      const isLegacy255 =
        nums.every((n) => n >= 0 && n <= 255) &&
        (nums.some((n) => n > 2) || (nums.every((n) => Number.isInteger(n)) && nums.some((n) => n > 1)));
      const scale = isLegacy255 ? 1 : 255;
      const clampChan = (n) => Math.max(0, Math.min(255, Math.round(n * scale)));
      return [clampChan(nums[0]), clampChan(nums[1]), clampChan(nums[2]), alpha];
    }
  }
  return null;
}

// dsaf/dtcg-contrast-fail gates a text/surface pair only with evidence that the two are used together; that both exist
// ("text.primary" and "bg.danger") is none. Words that may stand before a text role in the name of text for the page
// ("link.text", "muted-foreground"); any other word there names what the text belongs to ("tooltip.text").
const TEXT_ROLE_WORD_RE = /^(?:text|fg|foreground|ink|title|heading|subtitle|caption|copy)$/;
const PAGE_TEXT_WORDS = new Set(
  ("default base main neutral body paragraph label content primary secondary tertiary quaternary muted subtle subtlest subdued weak faint strong emphasis " +
    "link links hover visited accent brand danger error critical destructive warning warn success positive negative info notice help helper hint placeholder").split(" ")
);
// Words that tie text to another surface than the page wherever they stand ("text.tooltip", "text.white", "text.selected").
const OTHER_SURFACE_TEXT_RE = /^(?:inverse|inversed|inverted|contrast|knockout|white|light|dark|selected)$/;
// The page and its plain surfaces: every other word in a surface name ("primary", "danger", "muted") is a fill of its own.
const PAGE_SURFACE_WORDS = new Set(
  ("bg background surface canvas card panel default base main page body app root screen site content paper " +
    "raised sunken elevated elevation overlay container lowest lower low high higher highest variant dim bright").split(" ")
);
// Words that name one component: a text and a surface sharing one ("text.tooltip" on "bg.tooltip") belong together.
const COMPONENT_WORD_RE =
  /^(?:button|btn|badge|toast|tooltip|popover|dialog|modal|drawer|chip|pill|tag|input|field|select|tab|tabs|menu|dropdown|table|row|nav|navbar|navigation|sidebar|header|footer|banner|alert|callout|code|terminal|hero|avatar|switch|checkbox|radio|slider|progress|calendar|card|panel)$/;
const NAMESPACE_WORDS = new Set(
  "color colors colour colours semantic semantics theme themes token tokens sys system alias aliases core global ui ds ref foundation foundations".split(" ")
);
/** The words of a color name. A number belongs to the word before it: "accent-1", "accent.1" and "accent1" are "accent:1". */
const numberedNameWords = (path) => {
  const words = [];
  for (const w of splitCamelDtcg(path).split(/[^a-z0-9]+/).filter(Boolean)) {
    const [, word, digits] = /^(.*?)(\d*)$/.exec(w);
    if (word) words.push(word);
    if (digits && words.length > 0) words[words.length - 1] += `:${Number(digits)}`;
  }
  return words;
};
const withoutNumbers = (name) => name.replace(/:[^ ]*/g, "");
const colorNameWords = (path) => numberedNameWords(path).map(withoutNumbers);
/** False when both names, equal apart from numbers, have a number at the same place and it differs: "accent:1" and "accent:2". */
const numbersAgree = (a, b) => {
  const other = b.split(" ");
  return a.split(" ").every((w, i) => w === other[i] || !w.includes(":") || !other[i].includes(":"));
};

const STATUS_FILL_RE = /^(?:primary|secondary|accent|brand|danger|error|critical|destructive|warning|warn|success|positive|negative|info|notice)$/;
const FILL_WORDS = new Set(["bg", "background", "surface", "fill"]);

/**
 * True when the names of `fg` and `bg` say they are drawn together without an `on-<role>` name: the same prefix or the
 * same component on both sides, or text for the page on the page or one of its plain surfaces. `namedColors` holds the
 * names of all colours, so that "primary-foreground" next to a "primary" colour is read as text on `primary`.
 */
function isNamedContrastPair(fgPath, bgPath, namedColors) {
  const [fgNumbered, bgNumbered] = [fgPath, bgPath].map(numberedNameWords);
  let [fg, bg] = [fgNumbered, bgNumbered].map((words) => words.map(withoutNumbers));
  const owner = /^(?:foreground|fg)$/.test(fg.at(-1)) ? fg.slice(0, -1) : [];
  const ownsSurface = owner.length > 0 && owner.at(-1) !== "muted" && namedColors.has(owner.join(" "));
  let shared = 0;
  while (shared < fg.length - 1 && shared < bg.length - 1 && fg[shared] === bg[shared]) {
    // "section-1.text" is not drawn on "section-2.bg".
    if (!numbersAgree(fgNumbered[shared], bgNumbered[shared])) return false;
    shared++;
  }
  // Bootstrap: "danger-text-emphasis" is the text of "danger-bg-subtle".
  if (shared > 0 && STATUS_FILL_RE.test(fg[shared - 1]) && TEXT_ROLE_WORD_RE.test(fg[shared]) && FILL_WORDS.has(bg[shared])) return true;
  fg = fg.slice(shared).filter((w) => !NAMESPACE_WORDS.has(w));
  bg = bg.slice(shared).filter((w) => !NAMESPACE_WORDS.has(w));
  if (ownsSurface && fg.length > 1) return false;
  const isInBoth = (w) => bgNumbered.slice(shared).some((b) => withoutNumbers(b) === withoutNumbers(w) && numbersAgree(w, b));
  const inBoth = new Set(fgNumbered.slice(shared).filter(isInBoth).map(withoutNumbers).filter((w) => OTHER_SURFACE_TEXT_RE.test(w) || COMPONENT_WORD_RE.test(w)));
  if (bg.some((w) => !inBoth.has(w) && !PAGE_SURFACE_WORDS.has(w))) return false;
  const roleAt = fg.findIndex((w) => TEXT_ROLE_WORD_RE.test(w));
  return fg.every((w, i) => inBoth.has(w) || (i < roleAt ? PAGE_TEXT_WORDS.has(w) : !OTHER_SURFACE_TEXT_RE.test(w) && !COMPONENT_WORD_RE.test(w)));
}

const FILL_SUFFIXES = new Set([...FILL_WORDS, "default", "base", "main", "solid", "rest"]);
const STATE_WORD_RE = /^(?:hover|active|pressed|focus)$/;
/** A color name without its state, and the state: "button bg hover" and "button hover bg" are "button bg" and "hover". */
const splitState = (name) => {
  const words = name.split(" ").filter((w) => !/^(?:default|rest)$/.test(w));
  return [words.filter((w) => !STATE_WORD_RE.test(w)).join(" "), words.filter((w) => STATE_WORD_RE.test(w)).join(" ")];
};
const TIER_WORDS = new Set("primary secondary tertiary quaternary default base muted subtle strong emphasis".split(" "));
const ownNameWords = (path) => {
  const words = numberedNameWords(path);
  const from = words.findIndex((w) => !NAMESPACE_WORDS.has(w));
  return from > 0 ? words.slice(from) : words;
};
/** The names a fill goes by, with how it says so: "card", "card.DEFAULT" and "palette.card.main" are exactly "card", "background.card" is prefixed, "card-bg" suffixed. */
function namesOfFill(path) {
  const words = ownNameWords(path);
  const names = new Map([[words.join(" "), "exact"]]);
  const [first, last] = [words[0], words.at(-1)].map(withoutNumbers);
  if (words.length > 1 && FILL_WORDS.has(first)) names.set(words.slice(1).join(" "), "prefixed");
  if (words.length > 1 && FILL_SUFFIXES.has(last)) names.set(words.slice(0, -1).join(" "), FILL_WORDS.has(last) ? "suffixed" : "exact");
  return names;
}
/** The names of the fills that a text says it belongs to, best first: "card-foreground", "cardFg", "on-card" and "card.contrastText" name "card", "card-color" and "card-text-hover" name "card-bg" and "card-bg-hover". */
function ownersOfText(path) {
  // The number of "button.text-2" counts the texts, not the buttons.
  const words = ownNameWords(path).map((w) => (/^(?:on|text|fg|foreground|color|content|contrast|variant):/.test(w) ? withoutNumbers(w) : w));
  const on = words.lastIndexOf("on");
  if (on !== -1 && on < words.length - 1) {
    const owner = [...words.slice(0, on).filter((w) => !TEXT_ROLE_WORD_RE.test(w)), ...words.slice(on + 1)];
    // Material's "on-primary-fixed-variant" is a second text on "primary-fixed".
    return [owner.join(" "), ...(owner.length > 1 && owner.at(-1) === "variant" ? [owner.slice(0, -1).join(" ")] : [])];
  }
  const owners = [];
  const at = words.findLastIndex((w, i) => i > 0 && /^(?:text|fg|foreground|color)$/.test(w) && !(w === "color" && words[i - 1] === "fg"));
  if (at !== -1 && (words.slice(at + 1).every((w) => STATE_WORD_RE.test(w)) || words[at] === "color" || COMPONENT_WORD_RE.test(withoutNumbers(words[at - 1])))) {
    owners.push(...["bg", "background"].map((w) => words.with(at, w).join(" ")));
  }
  const m = /^(.+?) (foreground|fg|content|contrast text|contrast|text)$/.exec(words.join(" "));
  // "danger-text" next to "danger" is as often danger-colored text for the page; "badge-text" and "surface-2-text" are not.
  const last = withoutNumbers(m?.[1].split(" ").at(-1) ?? "");
  if (m && (m[2] !== "text" || COMPONENT_WORD_RE.test(last) || /^(?:bg|background|surface)$/.test(last))) owners.push(m[1]);
  // Radix: step 9 is the solid fill that "accent-contrast" is made for.
  if (m?.[2] === "contrast") owners.push(`${m[1]}:9`);
  return owners;
}

/** The surfaces (or texts) a token declares it is drawn with: `"$extensions": { "world.cyberskill.dsaf": { "contrastWith": ["{color.bg.primary}"] } }`. */
function declaredContrastTargets(tok) {
  const ext = tok?.rawExtensions?.["world.cyberskill.dsaf"];
  const raw = ext && typeof ext === "object" ? ext.contrastWith : null;
  return (Array.isArray(raw) ? raw : [raw]).map((r) => (typeof r === "string" ? aliasTarget(r) ?? r.trim() : null)).filter(Boolean);
}

export function analyzeDtcgModesAndContrast(source) {
  const tokens = Array.isArray(source) ? source : flattenTokens(source);
  const byPath = new Map(tokens.map((t) => [t.path, t]));
  const lightKeys = new Set();
  const darkKeys = new Set();
  const resolvedColors = [];
  const invariantTokens = [];

  const splitCamel = (str) =>
    String(str || "")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
      .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
      .toLowerCase();
  const fgBaseRe = /(?:^|[._-])(?:text|fg|foreground|ink|title|heading|subtitle|caption|copy)(?:\d+)?(?:$|[._-])/;
  const bgRe = /(?:^|[._-])(?:bg|background|surface|canvas|card|panel)(?:\d+)?(?:$|[._-])/;
  const onRoleRe =
    /(?:^|[._-])on[-_]([a-z0-9-]+?)(?:\.|$)|(?:^|[._-])on(primary|secondary|accent|brand|danger|error|warning|success|info|surface|background|bg|card|panel|inverse|dark|light)(?:\.|$)/;
  const GENERIC_COMP_NS_RE =
    /^(?:color|colors|colour|colours|semantic|semantics|theme|themes|token|tokens|sys|system|alias|aliases|core|base|global|app|ui|ds|ref|foundation|foundations|light|dark|default)$/i;
  const ROLE_SEG_RE =
    /^(?:bg|background|surface|fill|container|canvas|text|fg|foreground|ink|label|icon|title|heading|subtitle|caption|copy|border|stroke|outline|ring|divider|shadow|placeholder|on[-_].+)(?:\d+)?(?:$|[-_])/i;
  const ROOT_ROLE_SEG_RE =
    /^(?:(?:bg|background|surface|fill|container|canvas|text|fg|foreground|ink|label|icon|title|heading|subtitle|caption|copy|border|stroke|outline|ring|divider|shadow|placeholder)(?:[-_]?\d+|[-_](?:default|base|primary|secondary|tertiary|accent|brand|muted|subtle|soft|strong|inverse|inversed|alt|hover|active|pressed|focus|disabled|light|dark|high|higher|highest|low|lower|lowest|variant|tint|wash|solid|ghost|outline))?|on[-_].+)$/i;
  const extractCompSlug = (rolePath) => {
    const raw = String(rolePath || "");
    const cm = /(?:^|\.)components?\.([a-z0-9_.-]+)$/i.exec(raw);
    if (cm) {
      const segs = cm[1].split(".").filter(Boolean);
      if (segs.length < 2) return null;
      const ri = segs.findIndex((seg, idx) => idx >= 1 && ROLE_SEG_RE.test(seg));
      return (ri >= 1 ? segs.slice(0, ri) : segs.slice(0, -1)).join(".").toLowerCase();
    }
    const rawSegs = raw.split(".").filter(Boolean);
    let start = 0;
    while (start < rawSegs.length && GENERIC_COMP_NS_RE.test(rawSegs[start])) start++;
    const segs = rawSegs.slice(start);
    if (segs.length < 2) return null;
    const firstRoleIdx = segs.findIndex((seg, idx) => (idx === 0 ? ROOT_ROLE_SEG_RE.test(seg) : ROLE_SEG_RE.test(seg)));
    if (firstRoleIdx < 1) return null;
    return segs.slice(0, firstRoleIdx).join(".").toLowerCase();
  };
  const stripCompSlug = (normPath) => {
    const comp = extractCompSlug(normPath);
    if (!comp) return normPath;
    const cm = /(?:^|\.)components?\.([a-z0-9_.-]+)$/i.exec(normPath);
    const haystack = cm ? cm[1] : normPath;
    const normSegs = haystack.split(".").filter(Boolean);
    const compSegs = comp.split(".").filter(Boolean);
    for (let i = 0; i <= normSegs.length - compSegs.length; i++) {
      if (compSegs.every((cs, j) => normSegs[i + j].toLowerCase() === cs)) {
        const rest = normSegs.slice(i + compSegs.length).join(".");
        if (rest) return rest;
      }
    }
    return normPath;
  };
  const extractEffectiveCompSlug = (rolePath, knownSlugs = null) => {
    const direct = extractCompSlug(rolePath);
    if (direct) return direct;
    if (!knownSlugs || knownSlugs.size === 0) return null;
    const rawSegs = String(rolePath || "").split(".").filter(Boolean);
    let start = 0;
    while (start < rawSegs.length && GENERIC_COMP_NS_RE.test(rawSegs[start])) start++;
    const segs = rawSegs.slice(start);
    if (segs.length < 2) return null;
    for (let k = segs.length - 1; k >= 1; k--) {
      const cand = segs.slice(0, k).join(".").toLowerCase();
      if (knownSlugs.has(cand)) return cand;
    }
    return null;
  };
  // "card-color" next to "card-bg" (Bootstrap, Carbon), "success-content" or "accent-contrast" next to the fill it names.
  const fillNames = new Set(tokens.map((t) => ownNameWords(t.path).join(" ")));
  const isTextByItsFill = (p) => {
    const words = ownNameWords(p).map(withoutNumbers);
    return /^(?:.+ color(?: .+)?|.+ (?:content|contrast))$/.test(words.join(" ")) && !FILL_WORDS.has(words[0]) && ownersOfText(p).some((o) => fillNames.has(o));
  };
  const isTextByName = (p) => {
    const roleSlice = stripCompSlug(splitCamel(p));
    return fgBaseRe.test(roleSlice) || onRoleRe.test(roleSlice);
  };
  const fgPathMemo = new Map();
  const isFgPath = (p) => {
    if (!fgPathMemo.has(p)) fgPathMemo.set(p, isTextByName(p) || isTextByItsFill(p));
    return fgPathMemo.get(p);
  };

  const lightColorKeys = new Set();
  const darkColorKeys = new Set();
  const customColorModeKeys = new Map();
  const customModeCandidateSet = new Set();
  for (const tok of tokens) {
    const extModes = getTokenExtModes(tok);
    if (!extModes) continue;
    for (const mk of Object.keys(extModes)) {
      const mkLow = mk.toLowerCase();
      if (mkLow !== "light" && mkLow !== "dark") customModeCandidateSet.add(mkLow);
    }
  }
  const customExplicitResolved = new Map();
  const explicitLightKeys = new Set();
  const explicitDarkKeys = new Set();
  for (const tok of tokens) {
    const em = getTokenExtModes(tok);
    if (em) {
      const hasL = Boolean(getModeKey(em, "light"));
      const hasD = Boolean(getModeKey(em, "dark"));
      if (hasL) explicitLightKeys.add(tok.path);
      if (hasD) explicitDarkKeys.add(tok.path);
      if (hasL || hasD) continue;
    }
    const mIdx = findThemeModeSegIndex(tok, byPath);
    if (mIdx !== -1) {
      const pSegs = tok.path.split(".");
      const mName = pSegs[mIdx].toLowerCase();
      const mKeyPath = [...pSegs.slice(0, mIdx), ...pSegs.slice(mIdx + 1)].join(".");
      if (mName === "light") explicitLightKeys.add(mKeyPath);
      else if (mName === "dark") explicitDarkKeys.add(mKeyPath);
    }
  }
  for (const tok of tokens) {
    const extModes = getTokenExtModes(tok);
    const lightExtKey = getModeKey(extModes, "light");
    const darkExtKey = getModeKey(extModes, "dark");
    const hasThemeExtMode = Boolean(lightExtKey || darkExtKey);
    const parts = tok.path.split(".");
    const modeIdx = findThemeModeSegIndex(tok, byPath);
    const pathModeName = modeIdx !== -1 ? parts[modeIdx].toLowerCase() : null;
    const modeKeyPath = modeIdx !== -1 ? [...parts.slice(0, modeIdx), ...parts.slice(modeIdx + 1)].join(".") : tok.path;
    const pushResolved = (modeName, rgba, isInv, explicitRoleBasePath = null) => {
      if (!rgba) return;
      const roleBasePath =
        explicitRoleBasePath ?? (!isInv && pathModeName && modeName === pathModeName ? modeKeyPath : tok.path);
      resolvedColors.push({ path: tok.path, roleBasePath, mode: modeName, rgb: rgbOf(rgba), alpha: rgba[3], isInvariant: isInv });
    };
    if (extModes) {
      for (const mk of Object.keys(extModes)) {
        const mkLow = mk.toLowerCase();
        if (mkLow === "light" || mkLow === "dark") continue;
        const cVal = unwrapModeEntry(extModes[mk]);
        const cRgba = cVal != null ? resolveColorRgba(cVal, byPath, [tok.path], mkLow) : null;
        if (cRgba) {
          if (!customColorModeKeys.has(mkLow)) customColorModeKeys.set(mkLow, new Set());
          customColorModeKeys.get(mkLow).add(tok.path);
          if (!customExplicitResolved.has(mkLow)) customExplicitResolved.set(mkLow, new Set());
          customExplicitResolved.get(mkLow).add(tok.path);
          pushResolved(mkLow, cRgba, false);
        }
      }
    }
    if (hasThemeExtMode) {
      const lightVal = lightExtKey ? unwrapModeEntry(extModes[lightExtKey]) : tok.value ?? (tok.ref ? { $ref: tok.ref } : null);
      const darkVal = darkExtKey ? unwrapModeEntry(extModes[darkExtKey]) : tok.value ?? (tok.ref ? { $ref: tok.ref } : null);
      const lightRgba = lightVal != null ? resolveColorRgba(lightVal, byPath, [tok.path], "light") : null;
      const darkRgba = darkVal != null ? resolveColorRgba(darkVal, byPath, [tok.path], "dark") : null;
      const sameRgba = Boolean(
        lightRgba &&
          darkRgba &&
          lightRgba[0] === darkRgba[0] &&
          lightRgba[1] === darkRgba[1] &&
          lightRgba[2] === darkRgba[2] &&
          lightRgba[3] === darkRgba[3]
      );
      if (lightExtKey) {
        lightKeys.add(tok.path);
        if (lightRgba) lightColorKeys.add(tok.path);
        pushResolved("light", lightRgba, false);
      } else if (!explicitLightKeys.has(tok.path) && (tok.value != null || tok.ref)) {
        lightKeys.add(tok.path);
        if (lightRgba) lightColorKeys.add(tok.path);
        pushResolved("light", lightRgba, sameRgba);
      }
      if (darkExtKey) {
        darkKeys.add(tok.path);
        if (darkRgba) darkColorKeys.add(tok.path);
        pushResolved("dark", darkRgba, false);
      } else if (!explicitDarkKeys.has(tok.path) && (tok.value != null || tok.ref)) {
        darkKeys.add(tok.path);
        if (darkRgba) darkColorKeys.add(tok.path);
        pushResolved("dark", darkRgba, sameRgba);
      }
      continue;
    }

    let mode = "default";
    if (modeIdx !== -1) {
      mode = pathModeName;
      if (mode === "light") lightKeys.add(modeKeyPath);
      else darkKeys.add(modeKeyPath);
    }

    if (mode === "default") {
      const baseVal = tok.value ?? (tok.ref ? { $ref: tok.ref } : null);
      const lRgba = baseVal != null ? resolveColorRgba(baseVal, byPath, [tok.path], "light") : null;
      const dRgba = baseVal != null ? resolveColorRgba(baseVal, byPath, [tok.path], "dark") : null;
      const differsByMode = Boolean(
        lRgba &&
          dRgba &&
          (lRgba[0] !== dRgba[0] || lRgba[1] !== dRgba[1] || lRgba[2] !== dRgba[2] || lRgba[3] !== dRgba[3])
      );
      const allowLight = !explicitLightKeys.has(tok.path);
      const allowDark = !explicitDarkKeys.has(tok.path);
      if (differsByMode) {
        if (allowLight) {
          lightKeys.add(tok.path);
          lightColorKeys.add(tok.path);
          pushResolved("light", lRgba, false);
        }
        if (allowDark) {
          darkKeys.add(tok.path);
          darkColorKeys.add(tok.path);
          pushResolved("dark", dRgba, false);
        }
      } else if (lRgba && !dRgba) {
        if (allowLight) {
          lightKeys.add(tok.path);
          lightColorKeys.add(tok.path);
          pushResolved("light", lRgba, false);
        }
      } else if (dRgba && !lRgba) {
        if (allowDark) {
          darkKeys.add(tok.path);
          darkColorKeys.add(tok.path);
          pushResolved("dark", dRgba, false);
        }
      } else {
        invariantTokens.push(tok);
      }
    } else {
      const modeRgba = resolveColorRgba(tok.value ?? (tok.ref ? { $ref: tok.ref } : null), byPath, [tok.path], mode);
      if (modeRgba) {
        if (mode === "light") lightColorKeys.add(modeKeyPath);
        else darkColorKeys.add(modeKeyPath);
      }
      pushResolved(mode, modeRgba, false, modeKeyPath);
    }
  }

  const hasModes = lightKeys.size > 0 || darkKeys.size > 0;

  for (const tok of invariantTokens) {
    const baseVal = tok.value ?? (tok.ref ? { $ref: tok.ref } : null);
    const pushResolved = (modeName, rgba, isInv, roleBasePath = tok.path) => {
      if (rgba) resolvedColors.push({ path: tok.path, roleBasePath, mode: modeName, rgb: rgbOf(rgba), alpha: rgba[3], isInvariant: isInv });
    };
    if (hasModes) {
      const inLight = lightKeys.has(tok.path);
      const inDark = darkKeys.has(tok.path);
      if (!inLight && !inDark) {
        const lightRgba = resolveColorRgba(baseVal, byPath, [tok.path], "light");
        const darkRgba = resolveColorRgba(baseVal, byPath, [tok.path], "dark");
        const actuallyInvariant = Boolean(
          lightRgba && darkRgba && lightRgba[0] === darkRgba[0] && lightRgba[1] === darkRgba[1] && lightRgba[2] === darkRgba[2] && lightRgba[3] === darkRgba[3]
        );
        pushResolved("light", lightRgba, actuallyInvariant);
        pushResolved("dark", darkRgba, actuallyInvariant);
      } else {
        if (!inLight) {
          const lFbRgba = resolveColorRgba(baseVal, byPath, [tok.path], "light");
          if (inDark) {
            lightKeys.add(tok.path);
            if (lFbRgba) lightColorKeys.add(tok.path);
          }
          pushResolved("light", lFbRgba, true);
        }
        if (!inDark) {
          const dFbRgba = resolveColorRgba(baseVal, byPath, [tok.path], "dark");
          if (inLight) {
            darkKeys.add(tok.path);
            if (dFbRgba) darkColorKeys.add(tok.path);
          }
          pushResolved("dark", dFbRgba, true);
        }
      }
    } else {
      pushResolved("default", resolveColorRgba(baseVal, byPath, [tok.path], null), true);
    }
  }

  const MAX_CUSTOM_MODES = 32;
  const MAX_CONTRAST_PAIRS = 50_000;
  const sortedCustomColorModes = [...customColorModeKeys.keys()].sort().slice(0, MAX_CUSTOM_MODES);
  for (const cm of sortedCustomColorModes) {
    const explicitSet = customExplicitResolved.get(cm) || new Set();
    const cmKeySet = customColorModeKeys.get(cm);
    for (const tok of tokens) {
      if (explicitSet.has(tok.path) || findThemeModeSegIndex(tok, byPath) !== -1) continue;
      const baseVal = tok.value ?? (tok.ref ? { $ref: tok.ref } : null);
      if (baseVal == null) continue;
      const cmHit = { modeHit: false };
      const cmRgba = resolveColorRgba(baseVal, byPath, [tok.path], cm, cmHit);
      if (!cmRgba) continue;
      const baseRgba = resolveColorRgba(baseVal, byPath, [tok.path], null);
      const differsFromBase = Boolean(
        !baseRgba ||
          cmRgba[0] !== baseRgba[0] ||
          cmRgba[1] !== baseRgba[1] ||
          cmRgba[2] !== baseRgba[2] ||
          cmRgba[3] !== baseRgba[3]
      );
      if (differsFromBase || cmHit.modeHit) cmKeySet.add(tok.path);
      resolvedColors.push({
        path: tok.path,
        roleBasePath: tok.path,
        mode: cm,
        rgb: rgbOf(cmRgba),
        alpha: cmRgba[3],
        isInvariant: !differsFromBase && !cmHit.modeHit,
      });
    }
  }

  const missingInDark = [...lightKeys].filter((k) => !darkKeys.has(k)).sort();
  const missingInLight = [...darkKeys].filter((k) => !lightKeys.has(k)).sort();
  const customModeAllKeys = new Set([...lightColorKeys, ...darkColorKeys]);
  for (const cmSet of customColorModeKeys.values()) {
    for (const k of cmSet) customModeAllKeys.add(k);
  }
  const customModes = sortedCustomColorModes.map((cm) => {
    const ks = customColorModeKeys.get(cm) || new Set();
    return {
      mode: cm,
      count: ks.size,
      missing: [...customModeAllKeys].filter((k) => !ks.has(k)).sort(),
    };
  });
  const inverseSegRe = /(?:^|[._-])invers(?:e|ed)(?:$|[._-])/;
  const nonFillRe = /(?:^|[._-])(?:border|stroke|outline|ring|divider|shadow|icon)(?:\d+)?(?:$|[._-])/;
  const isNonFillPath = (p) => nonFillRe.test(stripCompSlug(splitCamel(p)));
  const primitiveNamespaceRe = /(?:^|\.)(?:primitives?|palettes?|raw|scales?)(?:\.|$)/i;
  const numericScaleStepRe = /(?:^|[._-])(?:25|50|75|[1-9]00|950)(?:$|[._-])/;
  const subRoleRe = /(?:^|[._-])(container|fixed|subtle|soft|muted|tint|wash|lighter|darker|light|dark)(?=$|[._-])/gi;
  const stripModePath = (entry) => splitCamel(entry.roleBasePath ?? entry.path);
  const sameStrSet = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));
  const modeFlags = new Map();
  for (const mName of ["default", "light", "dark", ...sortedCustomColorModes]) {
    const modeCols = resolvedColors.filter((c) => {
      if (c.mode !== mName) return false;
      const np = splitCamel(c.path);
      return !primitiveNamespaceRe.test(c.path) && !numericScaleStepRe.test(np);
    });
    const compFgs = new Set();
    const compBgs = new Set();
    const nonSurfaceBgs = [];
    const dedicatedOnSpecs = [];
    const roleHasNonSurfaceBg = new Set();
    for (const c of modeCols) {
      if (isFgPath(c.path) || isNonFillPath(c.path)) continue;
      const np = splitCamel(c.path);
      if (bgRe.test(np)) continue;
      const rp = stripModePath(c);
      nonSurfaceBgs.push({
        rolePath: rp,
        subRoles: [...rp.matchAll(subRoleRe)].map((mm) => mm[1].toLowerCase()),
      });
    }
    for (const c of modeCols) {
      const rp = stripModePath(c);
      const comp = extractCompSlug(rp);
      if (isFgPath(c.path)) {
        if (comp) compFgs.add(comp);
        const onM = onRoleRe.exec(splitCamel(c.path));
        const rawRole = onM ? (onM[1] || onM[2]).replace(/_/g, "-") : null;
        if (rawRole && !/^(?:surface|background|bg|canvas|light|dark|inverse|inversed)$/.test(rawRole)) {
          const escRole = rawRole.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/-/g, "[._-]");
          const roleRe = new RegExp(`(?:^|[._-])${escRole}(?:$|[._-])`, "i");
          const subRoles = new Set([...rawRole.matchAll(subRoleRe)].map((mm) => mm[1].toLowerCase()));
          const hasNonSurfaceMatch =
            !bgRe.test(rawRole) &&
            nonSurfaceBgs.some((bgEntry) => roleRe.test(bgEntry.rolePath) && bgEntry.subRoles.every((sr) => subRoles.has(sr)));
          const roleKey = `${rawRole}|${[...subRoles].sort().join(",")}`;
          if (hasNonSurfaceMatch) roleHasNonSurfaceBg.add(roleKey);
          dedicatedOnSpecs.push({
            roleRe,
            subRoles,
            hasNonSurfaceMatch,
          });
        }
      } else if (!isNonFillPath(c.path)) {
        if (comp) compBgs.add(comp);
      }
    }
    for (const c of modeCols) {
      if (isFgPath(c.path) || isNonFillPath(c.path)) continue;
      const effComp = extractEffectiveCompSlug(stripModePath(c), compFgs);
      if (effComp) compBgs.add(effComp);
    }
    const compPaired = new Set([...compFgs].filter((x) => compBgs.has(x)));
    const knownCompSlugs = new Set([...compFgs, ...compBgs]);
    modeFlags.set(mName, {
      hasExplicitDark: modeCols.some((c) => bgRe.test(splitCamel(c.path)) && /(?:^|[._-])dark(?:$|[._-])/.test(stripModePath(c))),
      hasExplicitLight: modeCols.some((c) => bgRe.test(splitCamel(c.path)) && /(?:^|[._-])light(?:$|[._-])/.test(stripModePath(c))),
      hasNonDarkBg: modeCols.some((c) => {
        const np = splitCamel(c.path);
        const rp = stripModePath(c);
        return !isFgPath(c.path) && !isNonFillPath(c.path) && bgRe.test(np) && !/(?:^|[._-])dark(?:$|[._-])/.test(rp);
      }),
      hasNonLightBg: modeCols.some((c) => {
        const np = splitCamel(c.path);
        const rp = stripModePath(c);
        return !isFgPath(c.path) && !isNonFillPath(c.path) && bgRe.test(np) && !/(?:^|[._-])light(?:$|[._-])/.test(rp);
      }),
      hasDarkFg: modeCols.some((c) => {
        const rp = stripModePath(c);
        return isFgPath(c.path) && /(?:^|[._-])(?:dark|on[-_]?dark)(?:$|[._-])/.test(rp);
      }),
      hasLightFg: modeCols.some((c) => {
        const rp = stripModePath(c);
        return isFgPath(c.path) && /(?:^|[._-])(?:light|on[-_]?light)(?:$|[._-])/.test(rp);
      }),
      hasOnCard: modeCols.some((c) => isFgPath(c.path) && /(?:^|[._-])on[-_]?card(?:$|[._-])/.test(splitCamel(c.path))),
      hasOnPanel: modeCols.some((c) => isFgPath(c.path) && /(?:^|[._-])on[-_]?panel(?:$|[._-])/.test(splitCamel(c.path))),
      compPaired,
      knownCompSlugs,
      dedicatedOnSpecs,
      roleHasNonSurfaceBg,
    });
  }
  const isSkeletonPath = (np) =>
    /(?:^|[._-])skeleton(?:$|[._-])/.test(np) &&
    !/(?:^|[._-])(?:border|stroke|outline|ring|divider|shadow|icon)(?:\d+)?(?:$|[._-])/.test(np);
  const isSyntaxPunctuationPath = (np) =>
    /(?:^|[._-])(?:syntax|code)(?:[._-]+[a-z0-9]+)*[._-]punctuation(?:$|[._-])/.test(np);
  const resolvedByMode = new Map();
  for (const c of resolvedColors) {
    if (!resolvedByMode.has(c.mode)) resolvedByMode.set(c.mode, []);
    resolvedByMode.get(c.mode).push(c);
  }
  const pairs = [];
  const modeCounts = new Map();
  let contrastPairEvals = 0;
  const namedColors = new Set(resolvedColors.map((c) => colorNameWords(c.roleBasePath ?? c.path).join(" ")));
  const textOwners = new Set(resolvedColors.filter((c) => isFgPath(c.path)).flatMap((c) => ownersOfText(stripModePath(c)).map((o) => splitState(o).join("|"))));
  // "button-text" is also the text of "button-bg-hover", unless that state has a text of its own ("button-text-hover").
  const isOnStateOfItsFill = (fgRole, bgRole) => {
    if (!/hover|active|pressed|focus/.test(bgRole)) return false;
    const fills = [...namesOfFill(bgRole).keys()].map(splitState);
    const hasOwnText = fills.some((fill) => textOwners.has(fill.join("|")));
    const owners = ownersOfText(fgRole).map(splitState);
    return fills.some(([fill, state]) => state && owners.some(([owner, ownState]) => owner === fill && (ownState ? ownState === state : !hasOwnText)));
  };
  // A pair nothing shows to be used is still measured, but marked `possible`: it never counts as a failure.
  const hasPairEvidence = (fg, bg) => {
    const onM = onRoleRe.exec(splitCamel(fg.path));
    const onRole = onM ? (onM[1] || onM[2]).replace(/_/g, "-") : null;
    if (onRole && !/^(?:surface|background|bg|canvas)$/.test(onRole)) return true;
    const [fgRole, bgRole] = [stripModePath(fg), stripModePath(bg)];
    if (!onRole && isTextByName(fg.path) && isOnStateOfItsFill(fgRole, bgRole)) return true;
    // A component's text with a fill of its own ("btn-hover-color", "btn-hover-bg") is not drawn on the other fills.
    if (!onRole && ownersOfText(fgRole).some((o) => COMPONENT_WORD_RE.test(withoutNumbers(o.split(" ")[0])) && exactFills.has(o))) return false;
    if (onRole) return isNamedContrastPair("text", bgRole, namedColors);
    // "success-color" is a text only because "success-bg" is its fill, so it counts on that fill and on no other.
    if (!isTextByName(fg.path)) return false;
    const comp = extractCompSlug(fgRole);
    return Boolean(comp && extractCompSlug(bgRole) === comp) || isNamedContrastPair(fgRole, bgRole, namedColors);
  };
  const addPair = (fg, bg, evidence) => {
    const mCount = modeCounts.get(fg.mode) || 0;
    if (mCount >= 5000) return;
    modeCounts.set(fg.mode, mCount + 1);
    pairs.push(asPair(fg.mode, fg, bg, contrastRatio(blendOver(fg.rgb, fg.alpha, bg.rgb), bg.rgb), evidence));
  };
  const asPair = (mode, fg, bg, wcagRatio, evidence) => ({
    mode,
    fg: fg.path,
    bg: bg.path,
    wcagRatio,
    wcagPassAA: wcagRatio >= 4.5,
    ...(evidence ? {} : { possible: true }),
  });
  const fillNameForms = resolvedColors.filter((c) => !isFgPath(c.path)).flatMap((c) => [...namesOfFill(c.roleBasePath ?? c.path)]);
  const allFills = new Set(fillNameForms.map(([name]) => name));
  const exactFills = new Set(fillNameForms.filter(([, form]) => form === "exact").map(([name]) => name));
  /** Tests if a fill is the one that the name of a text with these `owners` belongs to. */
  const ownFillTest = (owners) => {
    const best = owners.find((o) => exactFills.has(o));
    const names = new Set(best ? [best] : owners.filter((o) => allFills.has(o)));
    // "background.primary" is as often the first page background as the fill "primary".
    return (bg) =>
      [...namesOfFill(bg.roleBasePath ?? bg.path)].some(
        ([name, form]) => names.has(name) && (form === "prefixed" ? !TIER_WORDS.has(withoutNumbers(name.split(" ").at(-1))) : form === "exact" || !best)
      );
  };
  outerFgLoop: for (const fg of resolvedColors) {
    if (!isFgPath(fg.path)) continue;
    if (primitiveNamespaceRe.test(fg.path)) continue;
    if ((fg.alpha ?? 1) <= 0) continue;
    const fgNormPath = splitCamel(fg.path);
    if (isSkeletonPath(fgNormPath) || isSyntaxPunctuationPath(fgNormPath)) continue;
    if (/(?:^|[._-])(?:disabled|inactive|transparent)(?:$|[._-])/.test(fgNormPath)) continue;
    const fgRolePath = stripModePath(fg);
    const fgComp = extractCompSlug(fgRolePath);
    const isOwnFill = ownFillTest(ownersOfText(fg.roleBasePath ?? fg.path));
    if (isNonFillPath(fg.path) || numericScaleStepRe.test(fgNormPath)) continue;
    const onM = onRoleRe.exec(fgNormPath);
    const onRoleRaw = onM ? (onM[1] || onM[2]).replace(/_/g, "-") : null;
    const onSubRoles = new Set(
      onRoleRaw ? [...onRoleRaw.matchAll(subRoleRe)].map((m) => m[1].toLowerCase()) : []
    );
    const fgInverse = inverseSegRe.test(fgNormPath) || Boolean(onRoleRaw && /(?:^|-)invers(?:e|ed)(?:$|-)/.test(onRoleRaw));
    const fgHasDark = /(?:^|[._-])(?:dark|on[-_]?dark)(?:$|[._-])/.test(fgRolePath);
    const fgHasLight = /(?:^|[._-])(?:light|on[-_]?light)(?:$|[._-])/.test(fgRolePath);
    const mFlags = modeFlags.get(fg.mode) || {
      hasExplicitDark: false,
      hasExplicitLight: false,
      hasNonDarkBg: false,
      hasNonLightBg: false,
      hasDarkFg: false,
      hasLightFg: false,
      hasOnCard: false,
      hasOnPanel: false,
      compPaired: new Set(),
      dedicatedOnSpecs: [],
      roleHasNonSurfaceBg: new Set(),
    };
    for (const bg of resolvedByMode.get(fg.mode) || []) {
      if (++contrastPairEvals > MAX_CONTRAST_PAIRS) break outerFgLoop;
      if (fg.path === bg.path || isFgPath(bg.path)) continue;
      if ((bg.alpha ?? 1) < 1) continue;
      if (primitiveNamespaceRe.test(bg.path)) continue;
      const bgNormPath = splitCamel(bg.path);
      if (isNonFillPath(bg.path)) continue;
      if (!numericScaleStepRe.test(bgNormPath) && isOwnFill(bg)) {
        addPair(fg, bg, true);
        continue;
      }
      if (numericScaleStepRe.test(bgNormPath)) {
        const bgStepM = numericScaleStepRe.exec(bgNormPath);
        if (!onRoleRaw || !bgStepM || !onRoleRaw.includes(bgStepM[0].replace(/^[._-]+|[._-]+$/g, ""))) continue;
      }
      const bgRolePath = stripModePath(bg);
      const bgComp = extractEffectiveCompSlug(bgRolePath, mFlags.knownCompSlugs || mFlags.compPaired);
      if (fgComp && bgComp && fgComp !== bgComp) continue;
      if (fgComp && mFlags.compPaired.has(fgComp) && bgComp !== fgComp) continue;
      if (!fgComp && bgComp && mFlags.compPaired.has(bgComp)) continue;
      const bgInverse = inverseSegRe.test(bgNormPath);
      if (fgInverse !== bgInverse && onRoleRaw !== "inverse") continue;
      const bgHasDark = /(?:^|[._-])dark(?:$|[._-])/.test(bgRolePath);
      const bgHasLight = /(?:^|[._-])light(?:$|[._-])/.test(bgRolePath);
      const bgSubRoleSet = new Set([...bgRolePath.matchAll(subRoleRe)].map((m) => m[1].toLowerCase()));
      const hasDedicatedBgFg = () =>
        mFlags.dedicatedOnSpecs.some(
          (spec) =>
            !(spec.hasNonSurfaceMatch && bgRe.test(bgNormPath)) &&
            spec.roleRe.test(bgRolePath) &&
            sameStrSet(bgSubRoleSet, spec.subRoles)
        );
      if (onRoleRaw) {
        if (/^(?:surface|background|bg|canvas)$/.test(onRoleRaw)) {
          if (!bgRe.test(bgNormPath)) continue;
          if (mFlags.hasOnCard && /(?:^|[._-])card(?:$|[._-])/.test(bgRolePath)) continue;
          if (mFlags.hasOnPanel && /(?:^|[._-])panel(?:$|[._-])/.test(bgRolePath)) continue;
          if (hasDedicatedBgFg()) continue;
          if (bgHasDark && !fgHasDark && (mFlags.hasNonDarkBg || mFlags.hasDarkFg)) continue;
          if (bgHasLight && fgHasDark) continue;
          if (bgHasLight && !fgHasLight && bg.mode === "dark" && (mFlags.hasNonLightBg || mFlags.hasLightFg)) continue;
        } else if (onRoleRaw === "light" || onRoleRaw === "dark") {
          if (!bgRe.test(bgNormPath)) continue;
          if (
            onRoleRaw === "light" &&
            (bgHasDark ||
              (bg.mode === "dark" && !bgHasLight && !bg.isInvariant) ||
              ((bg.mode === "default" || bg.isInvariant) && mFlags.hasExplicitLight && !bgHasLight))
          ) {
            continue;
          }
          if (
            onRoleRaw === "dark" &&
            (bgHasLight || ((bg.mode !== "dark" || bg.isInvariant) && !bgHasDark))
          ) {
            continue;
          }
        } else {
          const escRole = onRoleRaw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/-/g, "[._-]");
          const roleRe = new RegExp(`(?:^|[._-])${escRole}(?:$|[._-])`, "i");
          if (!roleRe.test(bgRolePath)) continue;
          const bgSubRoles = [...bgRolePath.matchAll(subRoleRe)].map((m) => m[1].toLowerCase());
          if (bgSubRoles.some((sr) => !onSubRoles.has(sr))) continue;
          const roleKey = `${onRoleRaw}|${[...onSubRoles].sort().join(",")}`;
          if (!bgRe.test(onRoleRaw) && mFlags.roleHasNonSurfaceBg.has(roleKey) && bgRe.test(bgNormPath)) continue;
        }
      } else {
        if (!bgRe.test(bgNormPath)) continue;
        if (hasDedicatedBgFg()) continue;
        if (bgHasDark && !fgHasDark && (mFlags.hasNonDarkBg || mFlags.hasDarkFg)) continue;
        if (bgHasLight && fgHasDark) continue;
        if (bgHasLight && !fgHasLight && bg.mode === "dark" && (mFlags.hasNonLightBg || mFlags.hasLightFg)) continue;
        if (fgHasDark && mFlags.hasExplicitDark && !bgHasDark) continue;
        if (fgHasLight && mFlags.hasExplicitLight && !bgHasLight) continue;
      }
      addPair(fg, bg, hasPairEvidence(fg, bg));
    }
  }

  // Declared pairs count whatever the names say. The declaration may sit on the text or on the surface token.
  for (const tok of tokens) {
    for (const target of declaredContrastTargets(tok)) {
      for (const list of resolvedByMode.values()) {
        const [own, other] = [tok.path, target].map((p) => list.find((c) => c.path === p) ?? list.find((c) => c.roleBasePath === p));
        if (!own || !other || own === other) continue;
        const [fg, bg] = isFgPath(other.path) && !isFgPath(own.path) ? [other, own] : [own, other];
        if ((bg.alpha ?? 1) < 1) continue;
        const pair = asPair(fg.mode, fg, bg, contrastRatio(blendOver(fg.rgb, fg.alpha, bg.rgb), bg.rgb), true);
        const at = pairs.findIndex((p) => p.mode === pair.mode && p.fg === pair.fg && p.bg === pair.bg);
        if (at === -1) pairs.push(pair);
        else pairs[at] = pair;
      }
    }
  }

  const existingPairKeys = new Set(pairs.map((p) => `${p.mode}\0${p.fg}\0${p.bg}`));
  const isBodySurfaceCardPath = (np) => /(?:^|[._-])(?:body|surface|card)(?:\d+)?(?:$|[._-])/.test(np);
  const isCodeSurfacePath = (np) =>
    /(?:^|[._-])(?:code|syntax|editor|pre|terminal)(?:[._-]+[a-z0-9]+)*[._-](?:bg|background|surface|canvas|card|panel|fill)(?:\d+)?(?:$|[._-])|(?:^|[._-])(?:bg|background|surface|canvas)(?:[._-]+[a-z0-9]+)*[._-](?:code|syntax|editor)(?:\d+)?(?:$|[._-])|(?:^|[._-])(?:code|syntax|editor)[._-]?(?:surface|bg|background)(?:\d+)?(?:$|[._-])/.test(
      np
    );
  const isWidgetOnlySurfacePath = (np) =>
    /(?:^|[._-])(?:button|btn|badge|toast|tooltip|popover|dialog|modal|chip|pill|tag|input|select|tab|alert|banner)(?:$|[._-])/.test(np);
  const isBadgeToastStatusPath = (np) => /(?:^|[._-])(?:badge|toast|status)(?:$|[._-])/.test(np);
  const isStatusFillRolePath = (np) =>
    /(?:^|[._-])(?:bg|background|surface|canvas|fill|container|pastel|tint|wash|subtle|soft)(?:\d+)?(?:$|[._-])/.test(np);
  const isTextRoleMutedSubtleSelected = (np) =>
    /(?:^|[._-])(?:muted|subtle|selected)(?:$|[._-])/.test(np) &&
    !isNonFillPath(np) &&
    !/(?:^|[._-])(?:surface|bg|background|canvas|border|stroke|outline|ring|divider|shadow|fill|pastel|tint|wash)(?:\d+)?(?:$|[._-])/.test(
      stripCompSlug(np)
    ) &&
    (isFgPath(np) ||
      /(?:^|[._-])(?:text|fg|foreground|ink|label|caption|subtitle|copy)[._-]/.test(np) ||
      /[._-](?:text|fg|foreground|ink|label|caption|subtitle|copy)(?:$|[._-])/.test(np));
  const extractStatusAndKind = (np) => {
    const kindM = /(?:^|[._-])(badge|toast|status)(?:$|[._-])/.exec(np);
    const statusSemM = /(?:^|[._-])(success|warning|warn|error|danger|critical|info|notice|neutral)(?:$|[._-])/.exec(np);
    const variantSemM = kindM
      ? /(?:^|[._-])(accent|brand|primary|secondary|default)(?:$|[._-])/.exec(np)
      : null;
    const rawSem = statusSemM ? statusSemM[1].toLowerCase() : variantSemM ? variantSemM[1].toLowerCase() : null;
    const status = rawSem === "warn" ? "warning" : rawSem;
    return { kind: kindM ? kindM[1].toLowerCase() : null, status };
  };
  const passesPolarityGuards = (fgEntry, bgEntry, mFlags) => {
    const fgNorm = splitCamel(fgEntry.path);
    const bgNorm = splitCamel(bgEntry.path);
    const fgRp = stripModePath(fgEntry);
    const bgRp = stripModePath(bgEntry);
    const fgInverse = inverseSegRe.test(fgNorm);
    const bgInverse = inverseSegRe.test(bgNorm);
    if (fgInverse !== bgInverse) return false;
    const fgHasDark = /(?:^|[._-])(?:dark|on[-_]?dark)(?:$|[._-])/.test(fgRp);
    const fgHasLight = /(?:^|[._-])(?:light|on[-_]?light)(?:$|[._-])/.test(fgRp);
    const bgHasDark = /(?:^|[._-])dark(?:$|[._-])/.test(bgRp);
    const bgHasLight = /(?:^|[._-])light(?:$|[._-])/.test(bgRp);
    if (bgHasDark && !fgHasDark && (mFlags.hasNonDarkBg || mFlags.hasDarkFg)) return false;
    if (bgHasLight && fgHasDark) return false;
    if (bgHasLight && !fgHasLight && bgEntry.mode === "dark" && (mFlags.hasNonLightBg || mFlags.hasLightFg)) return false;
    if (fgHasDark && mFlags.hasExplicitDark && !bgHasDark) return false;
    if (fgHasLight && mFlags.hasExplicitLight && !bgHasLight) return false;
    return true;
  };

  const skeletonPairs = [];
  const syntaxPairs = [];
  const semanticStatusPairs = [];
  const textRolePairs = [];
  const roleFindings = [];
  const roleFindingKeys = new Set();
  const pushRoleFinding = (f) => {
    const k = `${f.ruleId}\0${f.mode}\0${f.fg}\0${f.bg}`;
    if (roleFindingKeys.has(k)) return;
    roleFindingKeys.add(k);
    roleFindings.push(f);
  };

  for (const [modeName, modeList] of resolvedByMode.entries()) {
    const mFlags = modeFlags.get(modeName) || {
      hasExplicitDark: false,
      hasExplicitLight: false,
      hasNonDarkBg: false,
      hasNonLightBg: false,
      hasDarkFg: false,
      hasLightFg: false,
    };
    const nonPrimList = modeList.filter((c) => !primitiveNamespaceRe.test(c.path) && !numericScaleStepRe.test(splitCamel(c.path)));
    const opaqueSurfaces = nonPrimList.filter(
      (c) => (c.alpha ?? 1) >= 1 && !isFgPath(c.path) && !isNonFillPath(c.path) && !isSkeletonPath(splitCamel(c.path))
    );
    const bodySurfaceCardTargets = opaqueSurfaces.filter((c) => isBodySurfaceCardPath(splitCamel(c.path)));
    const fallbackBgTargets = opaqueSurfaces.filter((c) => bgRe.test(splitCamel(c.path)));
    const skelAllSurfaces = bodySurfaceCardTargets.length > 0 ? bodySurfaceCardTargets : fallbackBgTargets;

    // A. Skeleton tokens (*skeleton* against *body*/*surface*/*card*) @ 0.925 pulse peak >= 1.2:1
    for (const skel of nonPrimList) {
      const skelNorm = splitCamel(skel.path);
      if (!isSkeletonPath(skelNorm) || (skel.alpha ?? 1) <= 0) continue;
      const skelComp = extractCompSlug(stripModePath(skel));
      let targets = skelAllSurfaces.filter((bg) => bg.path !== skel.path && passesPolarityGuards(skel, bg, mFlags));
      if (skelComp && skelComp !== "skeleton" && !skelComp.startsWith("skeleton.")) {
        const scoped = targets.filter((bg) => extractCompSlug(stripModePath(bg)) === skelComp);
        if (scoped.length > 0) targets = scoped;
      }
      for (const surf of targets) {
        const effAlpha = clamp01((skel.alpha ?? 1) * 0.925);
        const effRgb = blendOver(skel.rgb, effAlpha, surf.rgb);
        const wcagRatio = contrastRatio(effRgb, surf.rgb);
        const pass = wcagRatio >= 1.2;
        skeletonPairs.push({
          mode: modeName,
          fg: skel.path,
          bg: surf.path,
          simulatedAlpha: 0.925,
          wcagRatio,
          pass,
        });
        if (!pass) {
          pushRoleFinding({
            ruleId: "dsaf/token-skeleton-contrast",
            tier: "reflex",
            severity: "warning",
            mode: modeName,
            fg: skel.path,
            bg: surf.path,
            simulatedAlpha: 0.925,
            wcagRatio,
            message: `Skeleton contrast fail (${modeName}): ${skel.path} @ 0.925 pulse on ${surf.path} = ${wcagRatio}:1 (< 1.2:1)`,
          });
        }
      }
    }

    // B. Syntax-punctuation tokens (*syntax*punctuation* / *code*punctuation* against code/page surface) >= 4.5:1
    const codeSurfaceTargets = opaqueSurfaces.filter((c) => isCodeSurfacePath(splitCamel(c.path)));
    const pageSurfaceTargets = opaqueSurfaces.filter((c) => {
      const np = splitCamel(c.path);
      return bgRe.test(np) && !isWidgetOnlySurfacePath(np);
    });
    // Without a code surface, code sits on the page: "bg.danger" is no more evidence here than for body text.
    const synBaseTargets =
      codeSurfaceTargets.length > 0
        ? codeSurfaceTargets
        : pageSurfaceTargets.filter((c) => isNamedContrastPair("text", stripModePath(c), namedColors));
    for (const syn of nonPrimList) {
      const synNorm = splitCamel(syn.path);
      if (!isSyntaxPunctuationPath(synNorm) || (syn.alpha ?? 1) <= 0) continue;
      const targets = synBaseTargets.filter((bg) => bg.path !== syn.path && passesPolarityGuards(syn, bg, mFlags));
      for (const surf of targets) {
        const effRgb = blendOver(syn.rgb, syn.alpha ?? 1, surf.rgb);
        const wcagRatio = contrastRatio(effRgb, surf.rgb);
        const pass = wcagRatio >= 4.5;
        syntaxPairs.push({
          mode: modeName,
          fg: syn.path,
          bg: surf.path,
          wcagRatio,
          pass,
        });
        if (!pass) {
          pushRoleFinding({
            ruleId: "dsaf/token-syntax-contrast",
            tier: "floor",
            severity: "error",
            mode: modeName,
            fg: syn.path,
            bg: surf.path,
            wcagRatio,
            message: `Syntax punctuation contrast fail (${modeName}): ${syn.path} on ${surf.path} = ${wcagRatio}:1 (< 4.5:1)`,
          });
        }
      }
    }

    // C. Semantic badge/toast/status foreground pairs on matching status/pastel fills (>= 4.5:1)
    const defaultModeCanvas =
      (pageSurfaceTargets[0] || fallbackBgTargets[0])?.rgb || (modeName === "dark" ? [15, 23, 42] : [255, 255, 255]);
    const statusFgCands = nonPrimList.filter((c) => {
      if ((c.alpha ?? 1) <= 0 || isNonFillPath(c.path)) return false;
      const np = splitCamel(c.path);
      if (/(?:^|[._-])(?:disabled|inactive|transparent)(?:$|[._-])/.test(np)) return false;
      const info = extractStatusAndKind(np);
      const isFgRole = isFgPath(c.path) || /(?:^|[._-])(?:text|fg|foreground|ink|label|title|heading|copy)(?:$|[._-])/.test(np);
      return isFgRole && (Boolean(info.kind) || Boolean(info.status && onRoleRe.test(np)));
    });
    const statusFillCands = nonPrimList.filter((c) => {
      if ((c.alpha ?? 1) <= 0 || isNonFillPath(c.path)) return false;
      const np = splitCamel(c.path);
      if (isFgPath(c.path) || /(?:^|[._-])(?:text|fg|foreground|ink|label|title|heading|copy)(?:$|[._-])/.test(np)) return false;
      const info = extractStatusAndKind(np);
      if (info.kind) return isStatusFillRolePath(np) || Boolean(info.status);
      return Boolean(info.status && /(?:^|[._-])(?:pastel|tint|wash|fill|bg|background|surface|soft|subtle|container)(?:\d+)?(?:$|[._-])/.test(np));
    });
    for (const fg of statusFgCands) {
      const fgNorm = splitCamel(fg.path);
      const fgInfo = extractStatusAndKind(fgNorm);
      const onM = onRoleRe.exec(fgNorm);
      const onRaw = onM ? (onM[1] || onM[2]).toLowerCase() : null;
      const fgSem = fgInfo.status || (onRaw === "warn" ? "warning" : onRaw);
      const exactKindAndSem = statusFillCands.filter((bg) => {
        if (bg.path === fg.path || !passesPolarityGuards(fg, bg, mFlags)) return false;
        const bgNorm = splitCamel(bg.path);
        const bgInfo = extractStatusAndKind(bgNorm);
        if (!fgInfo.kind && !bgInfo.kind && !/(?:^|[._-])pastel(?:$|[._-])/.test(bgNorm)) return false;
        if (fgInfo.kind && bgInfo.kind !== fgInfo.kind) return false;
        if (fgSem) return bgInfo.status === fgSem;
        return !bgInfo.status;
      });
      const fallbackSemFills =
        exactKindAndSem.length > 0 || !fgSem
          ? exactKindAndSem
          : statusFillCands.filter((bg) => {
              if (bg.path === fg.path || !passesPolarityGuards(fg, bg, mFlags)) return false;
              const bgNorm = splitCamel(bg.path);
              const bgInfo = extractStatusAndKind(bgNorm);
              if (!fgInfo.kind && !bgInfo.kind && !/(?:^|[._-])pastel(?:$|[._-])/.test(bgNorm)) return false;
              return bgInfo.status === fgSem && (bgInfo.kind === "status" || bgInfo.kind === null);
            });
      for (const bg of fallbackSemFills) {
        const effBgRgb = (bg.alpha ?? 1) < 1 ? blendOver(bg.rgb, bg.alpha, defaultModeCanvas) : bg.rgb;
        const effFgRgb = blendOver(fg.rgb, fg.alpha ?? 1, effBgRgb);
        const wcagRatio = contrastRatio(effFgRgb, effBgRgb);
        // Same badge/toast/status kind, or an on-<status> text on that status: used together by name.
        const sameKind = Boolean(fgInfo.kind) && extractStatusAndKind(splitCamel(bg.path)).kind === fgInfo.kind;
        const entry = asPair(modeName, fg, bg, wcagRatio, sameKind || hasPairEvidence(fg, bg));
        const wcagPassAA = entry.wcagPassAA;
        semanticStatusPairs.push(entry);
        const pKey = `${modeName}\0${fg.path}\0${bg.path}`;
        if (!existingPairKeys.has(pKey)) {
          existingPairKeys.add(pKey);
          pairs.push(entry);
        }
        if (!wcagPassAA && !entry.possible) {
          pushRoleFinding({
            ruleId: "dsaf/dtcg-contrast-fail",
            tier: "floor",
            severity: "error",
            mode: modeName,
            fg: fg.path,
            bg: bg.path,
            wcagRatio,
            message: `Semantic status contrast fail (${modeName}): ${fg.path} on ${bg.path} = ${wcagRatio}:1 (< 4.5:1)`,
          });
        }
      }
    }

    // D. Muted / subtle / selected text roles (flag < 4.5:1)
    const textRoleCands = nonPrimList.filter((c) => {
      if ((c.alpha ?? 1) <= 0) return false;
      const np = splitCamel(c.path);
      if (/(?:^|[._-])(?:disabled|inactive|transparent)(?:$|[._-])/.test(np)) return false;
      return isTextRoleMutedSubtleSelected(np);
    });
    for (const tr of textRoleCands) {
      const trComp = extractCompSlug(stripModePath(tr));
      const matchedExisting = pairs.filter((p) => p.mode === modeName && p.fg === tr.path);
      if (matchedExisting.length > 0) {
        for (const mp of matchedExisting) {
          textRolePairs.push(mp);
          if (!mp.wcagPassAA && !mp.possible) {
            pushRoleFinding({
              ruleId: "dsaf/dtcg-contrast-fail",
              tier: "floor",
              severity: "error",
              mode: modeName,
              fg: mp.fg,
              bg: mp.bg,
              wcagRatio: mp.wcagRatio,
              message: `Text role contrast fail (${modeName}): ${mp.fg} on ${mp.bg} = ${mp.wcagRatio}:1 (< 4.5:1)`,
            });
          }
        }
        continue;
      }
      const compFills = trComp
        ? nonPrimList.filter(
            (bg) =>
              bg.path !== tr.path &&
              (bg.alpha ?? 1) >= 1 &&
              !isFgPath(bg.path) &&
              !isNonFillPath(bg.path) &&
              extractEffectiveCompSlug(stripModePath(bg), mFlags.knownCompSlugs || mFlags.compPaired) === trComp &&
              passesPolarityGuards(tr, bg, mFlags)
          )
        : [];
      const bgTargets =
        compFills.length > 0
          ? compFills
          : (pageSurfaceTargets.length > 0 ? pageSurfaceTargets : fallbackBgTargets).filter(
              (bg) => bg.path !== tr.path && passesPolarityGuards(tr, bg, mFlags)
            );
      for (const bg of bgTargets) {
        const effFgRgb = blendOver(tr.rgb, tr.alpha ?? 1, bg.rgb);
        const wcagRatio = contrastRatio(effFgRgb, bg.rgb);
        const entry = asPair(modeName, tr, bg, wcagRatio, hasPairEvidence(tr, bg));
        textRolePairs.push(entry);
        const pKey = `${modeName}\0${tr.path}\0${bg.path}`;
        if (!existingPairKeys.has(pKey)) {
          existingPairKeys.add(pKey);
          pairs.push(entry);
        }
        if (!entry.wcagPassAA && !entry.possible) {
          pushRoleFinding({
            ruleId: "dsaf/dtcg-contrast-fail",
            tier: "floor",
            severity: "error",
            mode: modeName,
            fg: tr.path,
            bg: bg.path,
            wcagRatio,
            message: `Text role contrast fail (${modeName}): ${tr.path} on ${bg.path} = ${wcagRatio}:1 (< 4.5:1)`,
          });
        }
      }
    }
  }

  const failingPairs = pairs.filter((p) => !p.wcagPassAA && !p.possible);
  const possiblePairs = pairs.filter((p) => !p.wcagPassAA && p.possible);
  const sortedForSample = [...failingPairs, ...pairs.filter((p) => p.wcagPassAA)];

  // E. Machado 2009 CVD distinctness across semantic status & chart series palettes
  const cvdCandidates = resolvedColors
    .filter((c) => (c.alpha ?? 1) >= 0.85 && !primitiveNamespaceRe.test(c.path) && !numericScaleStepRe.test(splitCamel(c.path)))
    .map((c) => ({ key: c.path, rgb: c.rgb, hex: rgbHexString(c.rgb), mode: c.mode }));
  const cvdDistinctness = evaluateCvdPaletteDistinctness(cvdCandidates);
  for (const cf of cvdDistinctness.failures) {
    pushRoleFinding({
      ruleId: "dsaf/token-cvd-indistinct",
      tier: "reflex",
      severity: "warning",
      mode: cf.mode,
      fg: cf.tokenA,
      bg: cf.tokenB,
      normalDeltaE: cf.normalDeltaE,
      minCvdDeltaE: cf.minCvdDeltaE,
      message: cvdIndistinctMessage(cf),
    });
  }

  // F. USWDS / Material tonal grade step math (grade >= 400/40 -> 3.0:1, grade >= 500/50 -> 4.5:1)
  const tonalGradeChecks = evaluateTonalGradeScale(resolvedColors);
  for (const tv of tonalGradeChecks.violations) {
    pushRoleFinding({
      ruleId: "dsaf/token-grade-contrast",
      tier: "finish",
      severity: "note",
      mode: tv.mode,
      fg: tv.tokenA,
      bg: tv.tokenB,
      wcagRatio: tv.wcagRatio,
      message: `Tonal grade contrast gap (${tv.mode}): '${tv.tokenA}' vs '${tv.tokenB}' (grade diff ${tv.gradeDiff}) = ${tv.wcagRatio}:1 (< ${tv.requiredWcag}:1).`,
    });
  }

  return {
    parity: {
      hasModes,
      lightCount: lightKeys.size,
      darkCount: darkKeys.size,
      missingInDark,
      missingInLight,
      ...(customModes.length > 0 ? { customModes } : {}),
    },
    contrast: {
      pairsEvaluated: pairs.length,
      wcagFailures: failingPairs.length,
      // Deprecated in dsaf-tokens/2: APCA is no longer computed; kept at 0 until the next schema major removes the key.
      apcaWarnings: 0,
      failingPairs,
      possiblePairs,
      samplePairs: sortedForSample.slice(0, 12),
      cvdDistinctness,
      tonalGradeChecks,
      roleMatrix: {
        skeleton: {
          pairsEvaluated: skeletonPairs.length,
          failures: skeletonPairs.filter((p) => !p.pass).length,
          pairs: skeletonPairs,
        },
        syntaxPunctuation: {
          pairsEvaluated: syntaxPairs.length,
          failures: syntaxPairs.filter((p) => !p.pass).length,
          pairs: syntaxPairs,
        },
        semanticStatus: {
          pairsEvaluated: semanticStatusPairs.length,
          failures: semanticStatusPairs.filter((p) => !p.wcagPassAA && !p.possible).length,
          pairs: semanticStatusPairs,
        },
        textRoles: {
          pairsEvaluated: textRolePairs.length,
          failures: textRolePairs.filter((p) => !p.wcagPassAA && !p.possible).length,
          pairs: textRolePairs,
        },
      },
      roleFindings,
    },
  };
}

/**
 * Evaluate USWDS/Material numbered color-grade scales (`50..950` or `5..90`):
 * checks families with >= 4 steps that `gradeDiff >= 500` (`50` on 100-scale)
 * guarantees WCAG `>= 4.5:1` and `gradeDiff >= 400` (`40`) guarantees `>= 3.0:1`.
 */
export function evaluateTonalGradeScale(colorEntries = []) {
  const rawEntries = Array.isArray(colorEntries)
    ? colorEntries
    : Object.entries(colorEntries || {}).map(([k, rgb]) => ({ path: k, mode: "default", rgb }));
  const groups = new Map();
  const GRADE_RE = /^(.*?)[._-](\d{1,3})$/;

  for (const item of rawEntries) {
    if (!item || !Array.isArray(item.rgb) || item.rgb.length < 3 || (item.alpha ?? 1) < 1) continue;
    const p = String(item.path || "");
    const m = GRADE_RE.exec(p);
    if (!m) continue;
    const family = m[1];
    const grade = Number(m[2]);
    if (!family || !Number.isInteger(grade)) continue;
    const is1000 = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950].includes(grade);
    const is100 = [5, 10, 20, 30, 40, 50, 60, 70, 80, 90].includes(grade);
    if (!is1000 && !is100) continue;
    const gKey = `${item.mode || "default"}\0${family}`;
    if (!groups.has(gKey)) groups.set(gKey, []);
    groups.get(gKey).push({ path: p, mode: item.mode || "default", family, grade, rgb: item.rgb });
  }

  let familiesChecked = 0;
  let pairsChecked = 0;
  const violations = [];

  for (const list of groups.values()) {
    const byGrade = new Map();
    for (const it of list) {
      if (!byGrade.has(it.grade)) byGrade.set(it.grade, it);
    }
    const sorted = [...byGrade.values()].sort((a, b) => a.grade - b.grade);
    if (sorted.length < 4) continue;
    const is1000Scale = sorted.some((x) => x.grade >= 100);
    const aaDiff = is1000Scale ? 500 : 50;
    const uiDiff = is1000Scale ? 400 : 40;
    familiesChecked++;

    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        const a = sorted[i];
        const b = sorted[j];
        const diff = b.grade - a.grade;
        if (diff < uiDiff) continue;
        const requiredWcag = diff >= aaDiff ? 4.5 : 3.0;
        pairsChecked++;
        const ratio = contrastRatio(a.rgb, b.rgb);
        if (ratio < requiredWcag) {
          violations.push({
            mode: a.mode,
            family: a.family,
            tokenA: a.path,
            tokenB: b.path,
            gradeA: a.grade,
            gradeB: b.grade,
            gradeDiff: diff,
            wcagRatio: ratio,
            requiredWcag,
          });
        }
      }
    }
  }

  return { familiesChecked, pairsChecked, violations };
}

const findBalancedCssParenEndLegacyUnused = null;

const HEX_COLOR_RE = /(?<=^|[:,\s("'=/_`])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-fA-F_-])/g;
const CSS_DECL_HEX_COLOR_RE = /(?<![&\\#.])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-fA-F_-])/g;

const BAL_IDX_CACHE = new Map();

function getBalIdxEntry(srcStr, limit) {
  let byLim = BAL_IDX_CACHE.get(srcStr);
  if (!byLim) {
    byLim = new Map();
    if (BAL_IDX_CACHE.size >= 8) BAL_IDX_CACHE.delete(BAL_IDX_CACHE.keys().next().value);
    BAL_IDX_CACHE.set(srcStr, byLim);
  } else {
    BAL_IDX_CACHE.delete(srcStr);
    BAL_IDX_CACHE.set(srcStr, byLim);
  }
  let entry = byLim.get(limit);
  if (!entry) {
    entry = { hay: limit < srcStr.length ? srcStr.slice(0, limit) : srcStr, modes: new Map() };
    if (byLim.size >= 32) byLim.delete(byLim.keys().next().value);
    byLim.set(limit, entry);
  } else {
    byLim.delete(limit);
    byLim.set(limit, entry);
  }
  return entry;
}

function getBalIdxBucket(entry, modeKey) {
  let m = entry.modes.get(modeKey);
  if (!m) {
    m = new Map();
    entry.modes.set(modeKey, m);
  }
  return m;
}

function isLikelyTsGenericNotJsx(src, ltIdx, limit) {
  if (ltIdx + 1 >= limit || !/[A-Za-z]/.test(src[ltIdx + 1])) return false;
  let t = ltIdx + 1;
  while (t < limit && /[A-Za-z0-9_.:-]/.test(src[t])) t++;
  let angle = 1;
  let brace = 0;
  let paren = 0;
  let brack = 0;
  let q = null;
  let hasExtends = false;
  const scanEnd = Math.min(limit, ltIdx + 1024);
  while (t < scanEnd && angle > 0) {
    const ch = src[t];
    if (q) {
      if (ch === "\\" && t + 1 < scanEnd) {
        t += quotedEscLen(src, t, scanEnd);
        continue;
      }
      if (ch === q || (q !== "`" && ch === "\n")) q = null;
      t++;
      continue;
    }
    if (brace === 0 && ch === "/" && t + 1 < scanEnd) {
      if (src[t + 1] === "*") {
        const ce = src.indexOf("*/", t + 2);
        if (ce === -1 || ce + 2 > scanEnd) return false;
        t = ce + 2;
        continue;
      }
      if (src[t + 1] === "/") {
        const nl = src.indexOf("\n", t + 2);
        if (nl === -1 || nl >= scanEnd) return false;
        t = nl + 1;
        continue;
      }
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      q = ch;
    } else if (ch === "{") {
      brace++;
    } else if (ch === "}") {
      if (brace === 0) return false;
      brace--;
    } else if (brace === 0) {
      if (ch === "(") paren++;
      else if (ch === ")") {
        if (paren === 0) return false;
        paren--;
      } else if (ch === "[") brack++;
      else if (ch === "]") {
        if (brack === 0) return false;
        brack--;
      } else if (paren === 0 && brack === 0) {
        if (ch === "<") {
          angle++;
        } else if (ch === ">" && (t === 0 || src[t - 1] !== "=")) {
          angle--;
          if (angle === 0) {
            t++;
            break;
          }
        } else if (angle === 1 && (ch === "," || ch === ";")) {
          return ch === ",";
        } else if (
          angle === 1 &&
          ch === "e" &&
          src.startsWith("extends", t) &&
          (t === 0 || !/[A-Za-z0-9_$]/.test(src[t - 1])) &&
          t + 7 < scanEnd &&
          /\s/.test(src[t + 7])
        ) {
          let afterExt = t + 7;
          while (afterExt < scanEnd && /\s/.test(src[afterExt])) afterExt++;
          if (afterExt < scanEnd && !/[=/>]/.test(src[afterExt])) hasExtends = true;
        }
      }
    }
    t++;
  }
  if (angle !== 0) return false;
  if (hasExtends) return true;
  let after = t;
  while (after < limit && /\s/.test(src[after])) after++;
  if (after >= limit || src[after] !== "(") return false;
  let pDepth = 1;
  let pq = null;
  let pk = after + 1;
  const pEnd = Math.min(limit, after + 1024);
  while (pk < pEnd && pDepth > 0) {
    const pc = src[pk];
    if (pq) {
      if (pc === "\\" && pk + 1 < pEnd) {
        pk += quotedEscLen(src, pk, pEnd);
        continue;
      }
      if (pc === pq || (pq !== "`" && pc === "\n")) pq = null;
      pk++;
      continue;
    }
    if (pc === '"' || pc === "'" || pc === "`") pq = pc;
    else if (pc === "(") pDepth++;
    else if (pc === ")") pDepth--;
    pk++;
  }
  if (pDepth !== 0) return false;
  while (pk < limit && /\s/.test(src[pk])) pk++;
  if (src.startsWith("=>", pk)) return true;
  if (src[pk] === ":") {
    let rk = pk + 1;
    let rDepth = 0;
    let rq = null;
    const rEnd = Math.min(limit, pk + 512);
    while (rk < rEnd) {
      const rc = src[rk];
      if (rq) {
        if (rc === "\\" && rk + 1 < rEnd) {
          rk += quotedEscLen(src, rk, rEnd);
          continue;
        }
        if (rc === rq || (rq !== "`" && rc === "\n")) rq = null;
        rk++;
        continue;
      }
      if (rc === '"' || rc === "'" || rc === "`") rq = rc;
      else if (rc === "(" || rc === "{" || rc === "[") rDepth++;
      else if (rc === ")" || rc === "}" || rc === "]") {
        if (rDepth === 0) return false;
        rDepth--;
      } else if (rDepth === 0 && rc === "=" && src[rk + 1] === ">") return true;
      else if (rDepth === 0 && rc === ";") return false;
      rk++;
    }
  }
  return false;
}

function findBalDelimCached(srcStr, openIdx, openCh, closeCh, maxLimit = srcStr.length, cache = null, braceCache = null, allowJsx = false) {
  const limit = Math.min(maxLimit, srcStr.length);
  if (openIdx < 0 || openIdx >= limit || srcStr[openIdx] !== openCh) return -1;
  if (cache) {
    const hit = cache.get(openIdx);
    if (hit !== undefined) return hit;
  }
  const frames = [
    {
      openIdx,
      openCh,
      closeCh,
      restoreQuote: null,
      restoreParenStack: [],
      restoreExprStart: openIdx + 1,
      isCtrl: false,
      cacheMap: cache,
    },
  ];
  const failAll = () => {
    for (const f of frames) if (f.cacheMap) f.cacheMap.set(f.openIdx, -1);
    return -1;
  };
  let curOpenCh = openCh;
  let curCloseCh = closeCh;
  let q = null;
  let lastSig = openCh;
  let parenStack = [];
  let exprStart = openIdx + 1;
  for (let k = openIdx + 1; k < limit; k++) {
    const c = srcStr[k];
    if (q) {
      if (c === "\\" && k + 1 < limit) {
        k += quotedEscLen(srcStr, k, limit) - 1;
        continue;
      }
      if (q === "`" && c === "$" && k + 1 < limit && srcStr[k + 1] === "{") {
        const cachedSub = braceCache ? braceCache.get(k + 1) : undefined;
        if (cachedSub !== undefined) {
          if (cachedSub === -1) return failAll();
          k = cachedSub;
          lastSig = "}";
          continue;
        }
        frames.push({
          openIdx: k + 1,
          openCh: "{",
          closeCh: "}",
          restoreQuote: "`",
          restoreParenStack: parenStack,
          restoreExprStart: exprStart,
          isCtrl: false,
          cacheMap: braceCache,
        });
        curOpenCh = "{";
        curCloseCh = "}";
        q = null;
        lastSig = "{";
        parenStack = [];
        exprStart = k + 2;
        k += 1;
        continue;
      }
      if (c === q || (q !== "`" && c === "\n")) {
        q = null;
        if (!allowJsx || c !== "\n") lastSig = c;
      }
      continue;
    }
    if (allowJsx) {
      if (c === "/" && k + 1 < limit && srcStr[k + 1] === "*") {
        const ce = srcStr.indexOf("*/", k + 2);
        if (ce === -1 || ce + 2 > limit) return failAll();
        k = ce + 1;
        continue;
      }
      if (c === "/" && k + 1 < limit && srcStr[k + 1] === "/") {
        const nl = srcStr.indexOf("\n", k + 2);
        if (nl === -1 || nl >= limit) return failAll();
        k = nl;
        continue;
      }
    }
    const reEnd = skipJsRegexInExpr(srcStr, k, lastSig, exprStart, true, allowJsx);
    if (reEnd !== -1 && reEnd <= limit) {
      k = reEnd - 1;
      lastSig = "/";
      continue;
    }
    if (allowJsx && c === "<") {
      const isJsxPos = (() => {
        if (lastSig === "" || lastSig === "control)" || lastSig === "=>" || /[=([,:;?&|{}]/.test(lastSig)) return true;
        if (lastSig === ">") {
          let p = k - 1;
          while (p >= exprStart && /\s/.test(srcStr[p])) p--;
          const pre = p >= exprStart ? srcStr.slice(Math.max(exprStart, p - 47), p + 1) : "";
          return /(?:=>|(?:^|[^*])\/>|<\/[A-Za-z0-9_.:-]*\s*>)$/.test(pre);
        }
        if (lastSig === "!") {
          let p = k - 1;
          while (p >= exprStart && (/\s/.test(srcStr[p]) || srcStr[p] === "!")) p--;
          return !(p >= exprStart && /[A-Za-z0-9_$)\]}'"`]/.test(srcStr[p]));
        }
        return /(?:^|[^\w$.])(?:return|case|throw|else|default|yield|await|void)\s*$/.test(srcStr.slice(Math.max(exprStart, k - 24), k));
      })();
      if (k + 4 <= limit && srcStr.startsWith("<!--", k) && isJsxPos) {
        const ce = srcStr.indexOf("-->", k + 4);
        if (ce === -1 || ce + 3 > limit) return failAll();
        k = ce + 2;
        continue;
      }
      const je = skipJsxElementIfAllowed(srcStr, k, limit, lastSig, exprStart);
      if (je !== -1 && je <= limit) {
        k = je - 1;
        lastSig = ">";
        continue;
      }
      if (
        isJsxPos &&
        ((k + 2 <= limit && srcStr.startsWith("<>", k)) ||
          (/^<[A-Za-z]/.test(srcStr.slice(k, Math.min(limit, k + 2))) && !isLikelyTsGenericNotJsx(srcStr, k, limit)))
      ) {
        return failAll();
      }
    }
    if (c === '"' || c === "'" || c === "`") {
      q = c;
      continue;
    }
    if (c === "(") {
      const isCtrl = isCtrlParenAt(srcStr, k, exprStart, allowJsx, true, false);
      if (curOpenCh === "(") {
        const frameCache = openCh === "(" ? cache : null;
        if (frameCache) {
          const cachedSub = frameCache.get(k);
          if (cachedSub !== undefined) {
            if (cachedSub === -1) return failAll();
            k = cachedSub;
            lastSig = isCtrl ? "control)" : ")";
            continue;
          }
        }
        frames.push({
          openIdx: k,
          openCh: "(",
          closeCh: ")",
          restoreQuote: null,
          restoreParenStack: parenStack,
          restoreExprStart: exprStart,
          isCtrl,
          cacheMap: frameCache,
        });
        lastSig = "(";
        parenStack = [];
        exprStart = k + 1;
      } else {
        parenStack.push(isCtrl);
        lastSig = "(";
      }
    } else if (c === ")") {
      if (curCloseCh === ")") {
        const closed = frames.pop();
        if (closed.cacheMap) closed.cacheMap.set(closed.openIdx, k);
        if (frames.length === 0) return k;
        const parent = frames[frames.length - 1];
        curOpenCh = parent.openCh;
        curCloseCh = parent.closeCh;
        q = closed.restoreQuote;
        parenStack = closed.restoreParenStack;
        exprStart = closed.restoreExprStart;
        lastSig = closed.isCtrl ? "control)" : ")";
      } else {
        lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
      }
    } else if (c === curOpenCh) {
      const frameCache = curOpenCh === "{" ? braceCache : curOpenCh === openCh ? cache : null;
      if (frameCache) {
        const cachedSub = frameCache.get(k);
        if (cachedSub !== undefined) {
          if (cachedSub === -1) return failAll();
          k = cachedSub;
          lastSig = curCloseCh;
          continue;
        }
      }
      frames.push({
        openIdx: k,
        openCh: curOpenCh,
        closeCh: curCloseCh,
        restoreQuote: null,
        restoreParenStack: parenStack,
        restoreExprStart: exprStart,
        isCtrl: false,
        cacheMap: frameCache,
      });
      lastSig = curOpenCh;
      parenStack = [];
      exprStart = k + 1;
    } else if (c === curCloseCh) {
      const closed = frames.pop();
      if (closed.cacheMap) closed.cacheMap.set(closed.openIdx, k);
      if (frames.length === 0) return k;
      const parent = frames[frames.length - 1];
      curOpenCh = parent.openCh;
      curCloseCh = parent.closeCh;
      q = closed.restoreQuote;
      parenStack = closed.restoreParenStack;
      exprStart = closed.restoreExprStart;
      lastSig = closed.closeCh;
    } else if (!/\s/.test(c)) {
      lastSig = allowJsx && c === ">" && k > exprStart && srcStr[k - 1] === "=" ? "=>" : c;
    }
  }
  return failAll();
}

function findBalIdx(srcStr, openIdx, openCh, closeCh, maxLimit = srcStr.length, allowJsx = false, nest = 0) {
  if (nest > 64) return -1;
  const limit = Math.min(maxLimit, srcStr.length);
  if (openIdx < 0 || openIdx >= limit || srcStr[openIdx] !== openCh) return -1;
  const entry = getBalIdxEntry(srcStr, limit);
  if (allowJsx) {
    const modeCache = getBalIdxBucket(entry, `${openCh}${closeCh}:1`);
    const braceCache = openCh === "{" && closeCh === "}" ? modeCache : getBalIdxBucket(entry, "{}:1");
    return findBalDelimCached(srcStr, openIdx, openCh, closeCh, limit, modeCache, braceCache, true);
  }
  if (openCh === "{" && closeCh === "}") {
    return findBalBraceCached(srcStr, openIdx, limit, getBalIdxBucket(entry, "{}:0"));
  }
  const modeCache = getBalIdxBucket(entry, `${openCh}${closeCh}:0`);
  const braceCache = getBalIdxBucket(entry, "{}:0");
  return findBalDelimCached(srcStr, openIdx, openCh, closeCh, limit, modeCache, braceCache, false);
}

/**
 * Single-pass O(N) stack-based brace matcher with per-slice Map caching so unclosed `{` / `${`
 * loops never degrade to O(N^2) retries.
 */
function findBalBraceCached(srcStr, openIdx, maxLimit = srcStr.length, cache = null) {
  const limit = Math.min(maxLimit, srcStr.length);
  if (openIdx < 0 || openIdx >= limit || srcStr[openIdx] !== "{") return -1;
  if (cache) {
    const hit = cache.get(openIdx);
    if (hit !== undefined) return hit;
  }
  const frames = [{ openIdx, restoreQuote: null, restoreParenStack: [], restoreExprStart: openIdx + 1 }];
  let q = null;
  let lastSig = "{";
  let parenStack = [];
  let exprStart = openIdx + 1;
  for (let k = openIdx + 1; k < limit; k++) {
    const c = srcStr[k];
    if (q) {
      if (c === "\\" && k + 1 < limit) {
        k += quotedEscLen(srcStr, k, limit) - 1;
        continue;
      }
      if (q === "`" && c === "$" && k + 1 < limit && srcStr[k + 1] === "{") {
        const cachedSub = cache ? cache.get(k + 1) : undefined;
        if (cachedSub !== undefined) {
          if (cachedSub === -1) {
            for (const f of frames) cache.set(f.openIdx, -1);
            return -1;
          }
          k = cachedSub;
          lastSig = "}";
          continue;
        }
        frames.push({
          openIdx: k + 1,
          restoreQuote: "`",
          restoreParenStack: parenStack,
          restoreExprStart: exprStart,
        });
        q = null;
        lastSig = "{";
        parenStack = [];
        exprStart = k + 2;
        k += 1;
        continue;
      }
      if (c === q || (q !== "`" && c === "\n")) {
        q = null;
        lastSig = c;
      }
      continue;
    }
    const reEnd = skipJsRegexInExpr(srcStr, k, lastSig, exprStart);
    if (reEnd !== -1 && reEnd <= limit) {
      k = reEnd - 1;
      lastSig = "/";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      q = c;
    } else if (c === "(") {
      parenStack.push(isCtrlParenAt(srcStr, k, exprStart, false, true, false));
      lastSig = "(";
    } else if (c === "{") {
      const cachedSub = cache ? cache.get(k) : undefined;
      if (cachedSub !== undefined) {
        if (cachedSub === -1) {
          for (const f of frames) cache.set(f.openIdx, -1);
          return -1;
        }
        k = cachedSub;
        lastSig = "}";
        continue;
      }
      frames.push({
        openIdx: k,
        restoreQuote: null,
        restoreParenStack: parenStack,
        restoreExprStart: exprStart,
      });
      lastSig = "{";
      parenStack = [];
      exprStart = k + 1;
    } else if (c === "}") {
      const closed = frames.pop();
      if (cache) cache.set(closed.openIdx, k);
      if (frames.length === 0) return k;
      q = closed.restoreQuote;
      lastSig = "}";
      parenStack = closed.restoreParenStack;
      exprStart = closed.restoreExprStart;
    } else if (c === ")") {
      lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
    } else if (!/\s/.test(c)) {
      lastSig = c;
    }
  }
  if (cache) {
    for (const f of frames) cache.set(f.openIdx, -1);
  }
  return -1;
}

function maskCssSelectorHeadersInRange(chars, src, start, end, allowJsx = false, baseOffset = 0) {
  let headerStart = start;
  let quote = null;
  let parenDepth = 0;
  let interpSpans = [];
  let braceCache = null;
  const jsxHay = allowJsx && end < src.length ? src.slice(0, end) : src;
  const inInterp = (idx) => interpSpans.some(([s0, e0]) => idx >= s0 && idx <= e0);
  for (let i = start; i < end; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === "\\" && i + 1 < end) {
        i += quotedEscLen(src, i, end) - 1;
        continue;
      }
      if (ch === quote || ch === "\n") quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < end) {
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "/" && i + 1 < end && src[i + 1] === "*") {
      const ce = src.indexOf("*/", i + 2);
      i = ce === -1 || ce + 2 > end ? end - 1 : ce + 1;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      continue;
    }
    if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }
    if (ch === "{") {
      if (i > start && (src[i - 1] === "#" || src[i - 1] === "$")) {
        const endI = allowJsx
          ? findBalancedDelimEndSimple(jsxHay, i, "{", "}", true)
          : findBalBraceCached(src, i, end, (braceCache ??= new Map()));
        if (endI !== -1) {
          interpSpans.push([i - 1, endI]);
          i = endI;
          continue;
        }
      }
      const hdr = src.slice(headerStart, i);
      const hdrTrim = hdr.trimStart();
      if (!/^@(?:mixin|function|include|each|if|else\s+if|while|for)\b/i.test(hdrTrim)) {
        let shouldMaskHdr = false;
        if (/^@supports\b/i.test(hdrTrim)) {
          shouldMaskHdr = true;
        } else if (/^@container\b/i.test(hdrTrim)) {
          shouldMaskHdr = !/\bstyle\s*\(/i.test(hdrTrim);
        } else {
          for (let k = headerStart; k < i; k++) {
            if (src[k] === "#" && !inInterp(k)) {
              shouldMaskHdr = true;
              break;
            }
          }
        }
        if (shouldMaskHdr && !/^[\s]*$/.test(hdr)) {
          for (let k = headerStart; k < i; k++) {
            if (chars[baseOffset + k] !== "\n" && !inInterp(k)) chars[baseOffset + k] = " ";
          }
        }
      }
      headerStart = i + 1;
      parenDepth = 0;
      interpSpans = [];
    } else if (ch === ";" && parenDepth === 0) {
      const stmtTrim = src.slice(headerStart, i).trimStart();
      if (/^@(?:import|charset|namespace)\b/i.test(stmtTrim)) {
        for (let k = headerStart; k < i; k++) {
          if (chars[baseOffset + k] !== "\n" && !inInterp(k)) chars[baseOffset + k] = " ";
        }
      }
      headerStart = i + 1;
      interpSpans = [];
    } else if (ch === "}") {
      headerStart = i + 1;
      parenDepth = 0;
      interpSpans = [];
    }
  }
}

/**
 * Mask CSS selector headers (outside `{...}` / declarations), SVG/CSS `url(#id)`, and link `#fragment` URLs
 * so `#feed {` ID selectors, `url(#fade)`, and `href="#facade"` are never misread as hex colors.
 */
function maskCssTemplateStringsPreservingLines(src, allowJsx = true) {
  const s = String(src || "");
  const chars = s.split("");
  let quote = null;
  let braceCache = null;
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (quote) {
      if (ch === "\\" && i + 1 < s.length) {
        const step = quotedEscLen(s, i, s.length);
        for (let k = i; k < i + step; k++) {
          if (chars[k] !== "\n") chars[k] = " ";
        }
        i += step;
        continue;
      }
      if (ch === "$" && s[i + 1] === "{") {
        const endE = allowJsx
          ? findBalIdx(s, i + 1, "{", "}", s.length, true)
          : findBalBraceCached(s, i + 1, s.length, (braceCache ??= new Map()));
        if (endE !== -1) {
          maskRangePreservingLines(chars, i, endE + 1);
          i = endE + 1;
          continue;
        }
      }
      if (ch === quote || ch === "\n") {
        if (chars[i] !== "\n") chars[i] = " ";
        quote = null;
        i++;
        continue;
      }
      if (chars[i] !== "\n") chars[i] = " ";
      i++;
      continue;
    }
    if (ch === "$" && s[i + 1] === "{") {
      const endE = allowJsx
        ? findBalIdx(s, i + 1, "{", "}", s.length, true)
        : findBalBraceCached(s, i + 1, s.length, (braceCache ??= new Map()));
      if (endE !== -1) {
        i = endE + 1;
        continue;
      }
    }
    if (ch === "\\" && i + 1 < s.length) {
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      chars[i] = " ";
    }
    i++;
  }
  return chars.join("");
}

function maskNonColorHashContextsPreservingLines(src, isStyle, styleRanges = [], embeddedRanges = [], cssInJsRanges = [], markupOpts = null) {
  if (isStyle) {
    const noUrls = maskCssUrlsPreservingLines(src);
    const chars = noUrls.split("");
    maskCssSelectorHeadersInRange(chars, noUrls, 0, noUrls.length);
    return maskCssQuotedStringsPreservingLines(chars.join(""));
  } else {
    const chars = src.split("");
    const allowJsxHash = !markupOpts?.isMarkupSfc && !isNonJsxPath(markupOpts?.filePath);
    const cssInJsSet = new Set(cssInJsRanges);
    for (const r of styleRanges) {
      if (r.isDangerousHtml) continue;
      const rawSlice = src.slice(r.start, r.end);
      const workSrc = r.isJsString ? normalizeJsCssQuoteEscapesPreservingOffsets(rawSlice) : rawSlice;
      const isTplRange = Boolean(r.isTemplate || cssInJsSet.has(r));
      let urlInput = workSrc;
      if (isTplRange && workSrc.includes("${")) {
        const uChars = workSrc.split("");
        let uq = null;
        for (let p = 0; p < workSrc.length; p++) {
          const uc = workSrc[p];
          if (uq) {
            if (uc === "\\" && p + 1 < workSrc.length) {
              p += quotedEscLen(workSrc, p, workSrc.length) - 1;
              continue;
            }
            if (uc === "$" && p + 1 < workSrc.length && workSrc[p + 1] === "{") {
              const endE = findBalIdx(workSrc, p + 1, "{", "}", workSrc.length, allowJsxHash);
              if (endE !== -1) {
                for (let k = p; k <= endE; k++) if (uChars[k] !== "\n") uChars[k] = "_";
                p = endE;
                continue;
              }
            }
            if (uc === uq || uc === "\n") uq = null;
            continue;
          }
          if (uc === "\\" && p + 1 < workSrc.length) {
            p++;
            continue;
          }
          if (uc === '"' || uc === "'") {
            uq = uc;
            continue;
          }
          if (uc === "$" && p + 1 < workSrc.length && workSrc[p + 1] === "{") {
            const endE = findBalIdx(workSrc, p + 1, "{", "}", workSrc.length, allowJsxHash);
            if (endE !== -1) {
              for (let k = p; k <= endE; k++) if (uChars[k] !== "\n") uChars[k] = "_";
              p = endE;
            }
          }
        }
        urlInput = uChars.join("");
      }
      const noUrlInput = maskCssUrlsPreservingLines(urlInput);
      const noUrlChars = workSrc.split("");
      for (let k = 0; k < noUrlInput.length; k++) {
        if (noUrlInput[k] !== urlInput[k]) {
          if (noUrlChars[k] !== "\n") noUrlChars[k] = " ";
          if (chars[r.start + k] !== "\n") chars[r.start + k] = " ";
          if (r.isJsString) {
            let b = k - 1;
            while (b >= 0 && rawSlice[b] === "\\") {
              if (chars[r.start + b] !== "\n") chars[r.start + b] = " ";
              b--;
            }
          }
        }
      }
      maskCssSelectorHeadersInRange(chars, noUrlChars.join(""), 0, noUrlChars.length, allowJsxHash, r.start);
    }
    for (const r of embeddedRanges) {
      if (r.isDangerousHtml) {
        const maskedDanger = transformStyleJsxCssSpansPreservingJs(chars.slice(r.start, r.end).join(""), (css) => {
          const m = maskCssQuotedStringsPreservingLines(maskCssUrlsPreservingLines(css));
          const arr = m.split("");
          maskCssSelectorHeadersInRange(arr, m, 0, m.length);
          return arr.join("");
        });
        for (let k = 0; k < maskedDanger.length && r.start + k < r.end; k++) chars[r.start + k] = maskedDanger[k];
      } else {
        const maskedCss = maskCssQuotedStringsPreservingLines(chars.slice(r.start, r.end).join(""));
        for (let k = 0; k < maskedCss.length && r.start + k < r.end; k++) chars[r.start + k] = maskedCss[k];
      }
    }
    for (const r of cssInJsRanges) {
      const maskedCss = maskCssTemplateStringsPreservingLines(chars.slice(r.start, r.end).join(""), allowJsxHash);
      for (let k = 0; k < maskedCss.length && r.start + k < r.end; k++) chars[r.start + k] = maskedCss[k];
    }
    for (const m of src.matchAll(/\b(?:href|to|src|action|xlink:href)\s*=\s*(?:\{\s*)?(["'`])[^"'`]*#[^"'`]*\1(?:\s*\})?/gi)) {
      maskRangePreservingLines(chars, m.index, m.index + m[0].length);
    }
    const merged = chars.join("");
    return markupOpts
      ? maskProseAndDocStringsPreservingLines(merged, {
          ...markupOpts,
          excludeSpans: [...embeddedRanges, ...cssInJsRanges].map((r) => [r.start, r.end]),
        })
      : merged;
  }
}

// `facts` (optional Set) receives what the Tailwind v4 theme contract needs beyond the names: `reset:--spacing-*` /
// `reset:--*` / `reset:--spacing` (value `initial`), `set:--spacing`, and `soft:--x` for `@theme inline|reference`.
function extractAtThemeVars(cssText, facts) {
  const vars = new Set();
  const cleaned = maskCssQuotedStringsPreservingLines(
    maskCssUrlsPreservingLines(
      stripCommentsPreservingLines(cssText, { allowJsx: false, isCssOnly: true })
    )
  );
  const re = /@theme(?:\s+(?:inline|static|reference|default))*\s*\{/gi;
  let match;
  while ((match = re.exec(cleaned)) !== null) {
    let idx = match.index + match[0].length;
    let depth = 1;
    const start = idx;
    while (idx < cleaned.length && depth > 0) {
      const ch = cleaned[idx];
      if (ch === "\\" && idx + 1 < cleaned.length) {
        idx += 2;
        continue;
      }
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
      idx++;
    }
    re.lastIndex = idx;
    const block = cleaned.slice(start, Math.max(start, idx - 1));
    for (const m of block.matchAll(/(?<![a-zA-Z0-9_.&-])--([a-zA-Z0-9_-]+)\s*:(?!:)/g)) {
      const name = `--${m[1]}`;
      if (!isFrameworkInternalVar(name)) vars.add(name);
    }
    if (facts) {
      const soft = /\b(?:inline|reference)\b/i.test(match[0]);
      for (const m of block.matchAll(/(?<![a-zA-Z0-9_.&-])--([a-zA-Z0-9_-]*\*?)\s*:(?!:)\s*([^;{}]*)/g)) {
        if (m[1].endsWith("*") || m[1] === "spacing") facts.add(`${m[2].trim() === "initial" ? "reset" : "set"}:--${m[1]}`);
        else if (soft) facts.add(`soft:--${m[1]}`);
      }
    }
  }
  return vars;
}

function extractStyleQueryVarsAndMaskPreludes(maskedCss, usedVars) {
  const s = maskCssUrlsPreservingLines(String(maskedCss || ""));
  const chars = s.split("");
  let lastImportEnd = -1;
  for (const m of s.matchAll(/(?<![a-zA-Z0-9_$-])@(?:import|charset|namespace)\b/gi)) {
    if (m.index < lastImportEnd) continue;
    let j = m.index + m[0].length;
    let pD = 0;
    let q = null;
    while (j < s.length) {
      const c = s[j];
      if (q) {
        if (c === "\\" && j + 1 < s.length) { j += quotedEscLen(s, j, s.length); continue; }
        if (c === q || c === "\n") q = null;
        j++;
        continue;
      }
      if (c === '"' || c === "'") q = c;
      else if (c === "(") pD++;
      else if (c === ")") pD = Math.max(0, pD - 1);
      else if (pD === 0 && (c === ";" || c === "{")) {
        if (c === ";") j++;
        break;
      }
      j++;
    }
    maskRangePreservingLines(chars, m.index, j);
    lastImportEnd = j;
  }
  const sAfterAt = chars.join("");
  let lastAtEnd = -1;
  for (const m of sAfterAt.matchAll(/@(container|supports)\b/gi)) {
    if (m.index < lastAtEnd) continue;
    const kind = m[1].toLowerCase();
    let j = m.index + m[0].length;
    let pD = 0;
    while (j < sAfterAt.length) {
      const c = sAfterAt[j];
      if (c === "(") pD++;
      else if (c === ")") pD = Math.max(0, pD - 1);
      else if ((c === "{" || c === ";") && pD === 0) break;
      j++;
    }
    if (kind === "container") {
      const prelude = sAfterAt.slice(m.index, j);
      let lastStyleEnd = -1;
      for (const sm of prelude.matchAll(/\bstyle\s*\(/gi)) {
        if (sm.index < lastStyleEnd) continue;
        let p = sm.index + sm[0].length;
        let sd = 1;
        while (p < prelude.length && sd > 0) {
          if (prelude[p] === "(") sd++;
          else if (prelude[p] === ")") sd--;
          p++;
        }
        const styleInner = prelude.slice(sm.index + sm[0].length, Math.max(sm.index + sm[0].length, p - 1));
        for (const vm of styleInner.matchAll(/(?<![a-zA-Z0-9_.&-])--([a-zA-Z0-9_-]+)/g)) {
          const name = `--${vm[1]}`;
          if (!isFrameworkInternalVar(name)) usedVars.add(name);
        }
        lastStyleEnd = p;
      }
    }
    maskRangePreservingLines(chars, m.index, j);
    lastAtEnd = j;
  }
  return chars.join("");
}

function findNearDuplicateHexClusters(hexSet) {
  const entries = [...hexSet]
    .map((h) => ({ hex: h, rgb: parseHexToRgb(h) }))
    .filter((e) => e.rgb);
  const visited = new Set();
  const clusters = [];
  for (let i = 0; i < entries.length; i++) {
    if (visited.has(entries[i].hex)) continue;
    const group = [entries[i].hex];
    visited.add(entries[i].hex);
    for (let j = i + 1; j < entries.length; j++) {
      if (visited.has(entries[j].hex)) continue;
      const [r1, g1, b1] = entries[i].rgb;
      const [r2, g2, b2] = entries[j].rgb;
      const dist = Math.hypot(r1 - r2, g1 - g2, b1 - b2);
      if (dist > 0 && dist < 18) {
        group.push(entries[j].hex);
        visited.add(entries[j].hex);
      }
    }
    if (group.length > 1) clusters.push(group.sort());
  }
  return clusters;
}

function isOffGridPxValue(n) {
  if (!Number.isFinite(n) || n <= 4 || n >= 200) return false;
  return n % 4 !== 0 && n !== 6 && n !== 10 && n !== 14;
}

const stripCssVarNames = (v) => String(v || "").replace(/--[a-zA-Z0-9_-]+/g, "");
const stripCssVarsAndFallbacks = (v) => stripCssVarNames(replaceCssVarCallsWithTokenMarker(v).masked);

function extractSpacingValueBranches(rawExpr, { includeUnitlessPx = false, unwrapQuotedStrings = false } = {}) {
  const expr = String(rawExpr || "");
  const out = [];
  const unwrapSingleJsString = (s) => {
    if (!unwrapQuotedStrings || s.length < 2) return s;
    const q = s[0];
    if ((q !== '"' && q !== "'") || s[s.length - 1] !== q) return s;
    let outStr = "";
    let k = 1;
    while (k < s.length - 1) {
      const ch = s[k];
      if (ch === "\\") {
        const el = quotedEscLen(s, k, s.length);
        if (k + el > s.length - 1) return s;
        const escCh = s[k + 1];
        outStr += escCh === q || escCh === "\\" ? escCh : s.slice(k, k + el);
        k += el;
        continue;
      }
      if (ch === q || ch === "\n") return s;
      outStr += ch;
      k++;
    }
    return k === s.length - 1 ? outStr : s;
  };
  const findBalLocal = (s, openIdx, openCh, closeCh, limit, nest = 0) => {
    if (nest > 64) return -1;
    let d = 0;
    let q = null;
    let lastSig = openCh;
    const pStack = [];
    for (let k = openIdx; k < limit; k++) {
      const c = s[k];
      if (q) {
        if (c === "\\" && k + 1 < limit) { k += quotedEscLen(s, k, limit) - 1; continue; }
        if (q === "`" && c === "$" && k + 1 < limit && s[k + 1] === "{") {
          const se = findBalLocal(s, k + 1, "{", "}", limit, nest + 1);
          if (se === -1) return -1;
          k = se;
          lastSig = "}";
          continue;
        }
        if (c === q || (q !== "`" && c === "\n")) { q = null; lastSig = c; }
        continue;
      }
      const reEnd = skipJsRegexInExpr(s, k, lastSig, openIdx + 1);
      if (reEnd !== -1 && reEnd <= limit) { k = reEnd - 1; lastSig = "/"; continue; }
      if (c === '"' || c === "'" || c === "`") q = c;
      else if (c === openCh) {
        if (c === "(") pStack.push(isCtrlParenAt(s, k, openIdx + 1, false, true, false));
        d++;
        lastSig = c;
      } else if (c === closeCh) {
        d--;
        if (d === 0) return k;
        lastSig = closeCh === ")" && pStack.length > 0 && pStack.pop() ? "control)" : closeCh;
      } else if (c === "(") {
        pStack.push(isCtrlParenAt(s, k, openIdx + 1, false, true, false));
        lastSig = "(";
      } else if (c === ")") {
        lastSig = pStack.length > 0 && pStack.pop() ? "control)" : ")";
      } else if (!/\s/.test(c)) {
        lastSig = c;
      }
    }
    return -1;
  };
  let localParens = null;
  const ensureLocalParens = () => {
    if (localParens) return localParens;
    localParens = new Map();
    const stack = [];
    let q = null;
    let lastSig = "";
    const pStack = [];
    for (let k = 0; k < expr.length; k++) {
      const c = expr[k];
      if (q) {
        if (c === "\\" && k + 1 < expr.length) { k += quotedEscLen(expr, k, expr.length) - 1; continue; }
        if (q === "`" && c === "$" && k + 1 < expr.length && expr[k + 1] === "{") {
          const se = findBalLocal(expr, k + 1, "{", "}", expr.length);
          if (se === -1) break;
          k = se;
          lastSig = "}";
          continue;
        }
        if (c === q || (q !== "`" && c === "\n")) { q = null; lastSig = c; }
        continue;
      }
      const reEnd = skipJsRegexInExpr(expr, k, lastSig, 0);
      if (reEnd !== -1 && reEnd <= expr.length) { k = reEnd - 1; lastSig = "/"; continue; }
      if (c === '"' || c === "'" || c === "`") q = c;
      else if (c === "(") {
        pStack.push(isCtrlParenAt(expr, k, 0, false, true, false));
        stack.push(k);
        lastSig = "(";
      } else if (c === ")") {
        if (stack.length > 0) localParens.set(stack.pop(), k);
        lastSig = pStack.length > 0 && pStack.pop() ? "control)" : ")";
      } else if (!/\s/.test(c)) {
        lastSig = c;
      }
    }
    return localParens;
  };
  const trimExpr = (l, r) => {
    while (true) {
      while (l < r && /\s/.test(expr[l])) l++;
      while (r > l && /\s/.test(expr[r - 1])) r--;
      const nextR = stripTrailingTsCastEnd(expr, l, r, findBalLocal);
      if (nextR !== r) {
        r = nextR;
        continue;
      }
      let peeled = false;
      while (l < r && expr[l] === "(" && expr[r - 1] === ")") {
        const closeAt = ensureLocalParens().get(l);
        if (closeAt !== r - 1) break;
        l++;
        r--;
        while (l < r && /\s/.test(expr[l])) l++;
        while (r > l && /\s/.test(expr[r - 1])) r--;
        peeled = true;
      }
      if (peeled) continue;
      break;
    }
    return [l, r];
  };
  const trySkipTsGenericCallArgsAt = (str, idx, limit, prevSig = "") => {
    if (idx < 0 || idx >= limit || str[idx] !== "<") return -1;
    if (!prevSig || prevSig === "control)" || !/[A-Za-z0-9_$)\].]$/.test(prevSig)) return -1;
    let angle = 1;
    let gp = idx + 1;
    let gq = null;
    let gParen = 0;
    let gBrack = 0;
    let gBrace = 0;
    const tplStack = [];
    while (gp < limit && angle > 0) {
      const gc = str[gp];
      if (gq) {
        if (gc === "\\" && gp + 1 < limit) {
          gp += quotedEscLen(str, gp, limit);
          continue;
        }
        if (gq === "`" && gc === "$" && gp + 1 < limit && str[gp + 1] === "{") {
          tplStack.push({ gParen, gBrack, gBrace });
          gParen = 0;
          gBrack = 0;
          gBrace = 1;
          gq = null;
          gp += 2;
          continue;
        }
        if (gc === gq || (gq !== "`" && gc === "\n")) gq = null;
        gp++;
        continue;
      }
      if (gc === '"' || gc === "'" || gc === "`") {
        gq = gc;
        gp++;
        continue;
      }
      if (tplStack.length > 0) {
        if (gc === "{") gBrace++;
        else if (gc === "}") {
          gBrace--;
          if (gBrace === 0) {
            const st = tplStack.pop();
            gParen = st.gParen;
            gBrack = st.gBrack;
            gBrace = st.gBrace;
            gq = "`";
          }
        } else if (gc === "(") gParen++;
        else if (gc === ")" && gParen > 0) gParen--;
        else if (gc === "[") gBrack++;
        else if (gc === "]" && gBrack > 0) gBrack--;
        gp++;
        continue;
      }
      if (gc === "(") gParen++;
      else if (gc === ")") {
        if (gParen === 0) return -1;
        gParen--;
      } else if (gc === "[") gBrack++;
      else if (gc === "]") {
        if (gBrack === 0) return -1;
        gBrack--;
      } else if (gc === "{") gBrace++;
      else if (gc === "}") {
        if (gBrace === 0) return -1;
        gBrace--;
      } else if (gParen === 0 && gBrack === 0 && gBrace === 0) {
        if (gc === "=" && str[gp + 1] === ">") {
          gp += 2;
          continue;
        }
        if (
          gc === ";" ||
          (gc === "&" && str[gp + 1] === "&") ||
          (gc === "|" && str[gp + 1] === "|") ||
          (gc === "?" && str[gp + 1] === "?") ||
          ((gc === "=" || gc === "!") && str[gp + 1] === "=")
        ) {
          return -1;
        }
        if (gc === "<") angle++;
        else if (gc === ">") angle--;
      }
      gp++;
    }
    if (angle !== 0 || gq || tplStack.length > 0 || gParen !== 0 || gBrack !== 0 || gBrace !== 0) return -1;
    let after = gp;
    while (after < limit && /\s/.test(str[after])) after++;
    if (
      after < limit &&
      (str[after] === "(" || str[after] === "`" || (str[after] === "?" && str[after + 1] === "." && str[after + 2] === "("))
    ) {
      return gp;
    }
    return -1;
  };
  const hasTopComp = (bs, be) => {
    let p = 0, b = 0, br = 0, q = null, lastSig = "";
    const pStack = [];
    for (let k = bs; k < be; k++) {
      const c = expr[k];
      if (q) {
        if (c === "\\" && k + 1 < be) { k += quotedEscLen(expr, k, be) - 1; continue; }
        if (q === "`" && c === "$" && k + 1 < be && expr[k + 1] === "{") {
          const se = findBalLocal(expr, k + 1, "{", "}", be);
          if (se === -1) break;
          k = se;
          lastSig = "}";
          continue;
        }
        if (c === q || (q !== "`" && c === "\n")) { q = null; lastSig = c; }
        continue;
      }
      const reEnd = skipJsRegexInExpr(expr, k, lastSig, bs);
      if (reEnd !== -1 && reEnd <= be) { k = reEnd - 1; lastSig = "/"; continue; }
      if (c === '"' || c === "'" || c === "`") q = c;
      else if (c === "(") { pStack.push(isCtrlParenAt(expr, k, bs, false, true, false)); p++; lastSig = "("; }
      else if (c === ")") { p = Math.max(0, p - 1); lastSig = pStack.length > 0 && pStack.pop() ? "control)" : ")"; }
      else if (c === "[") { b++; lastSig = c; }
      else if (c === "]") { b = Math.max(0, b - 1); lastSig = c; }
      else if (c === "{") { br++; lastSig = c; }
      else if (c === "}") { br = Math.max(0, br - 1); lastSig = c; }
      else if (p === 0 && b === 0 && br === 0) {
        if (c === "<") {
          const tsGenEnd = trySkipTsGenericCallArgsAt(expr, k, be, lastSig);
          if (tsGenEnd !== -1) {
            lastSig = ">";
            k = tsGenEnd - 1;
            continue;
          }
        }
        if ((c === "=" && expr[k + 1] === "=") || (c === "!" && expr[k + 1] === "=")) return true;
        if ((c === "<" || c === ">") && !(c === ">" && k > bs && expr[k - 1] === "=")) return true;
        if (c === "i" && /^instanceof\b/.test(expr.slice(k, Math.min(be, k + 12))) && (k === bs || !/[A-Za-z0-9_$]/.test(expr[k - 1]))) return true;
        if (!/\s/.test(c)) lastSig = c;
      } else if (!/\s/.test(c)) lastSig = c;
    }
    return false;
  };
  const hasTopAnd = (bs, be) => {
    let p = 0, b = 0, br = 0, q = null, lastSig = "";
    const pStack = [];
    for (let k = bs; k < be; k++) {
      const c = expr[k];
      if (q) {
        if (c === "\\" && k + 1 < be) { k += quotedEscLen(expr, k, be) - 1; continue; }
        if (q === "`" && c === "$" && k + 1 < be && expr[k + 1] === "{") {
          const se = findBalLocal(expr, k + 1, "{", "}", be);
          if (se === -1) break;
          k = se;
          lastSig = "}";
          continue;
        }
        if (c === q || (q !== "`" && c === "\n")) { q = null; lastSig = c; }
        continue;
      }
      const reEnd = skipJsRegexInExpr(expr, k, lastSig, bs);
      if (reEnd !== -1 && reEnd <= be) { k = reEnd - 1; lastSig = "/"; continue; }
      if (c === '"' || c === "'" || c === "`") q = c;
      else if (c === "(") { pStack.push(isCtrlParenAt(expr, k, bs, false, true, false)); p++; lastSig = "("; }
      else if (c === ")") { p = Math.max(0, p - 1); lastSig = pStack.length > 0 && pStack.pop() ? "control)" : ")"; }
      else if (c === "[") { b++; lastSig = c; }
      else if (c === "]") { b = Math.max(0, b - 1); lastSig = c; }
      else if (c === "{") { br++; lastSig = c; }
      else if (c === "}") { br = Math.max(0, br - 1); lastSig = c; }
      else if (p === 0 && b === 0 && br === 0 && c === "&" && expr[k + 1] === "&") return true;
      else if (!/\s/.test(c)) lastSig = c;
    }
    return false;
  };
  const visit = (start, end, inConcatOrTpl = false, depth = 0) => {
    if (depth > 48) return;
    const [l, r] = trimExpr(start, end);
    if (l >= r) return;
    {
      let p = 0, b = 0, br = 0, q = null, lastSig = "", arrowIdx = -1;
      const pStack = [];
      for (let k = l; k < r - 1; k++) {
        const c = expr[k];
        if (q) {
          if (c === "\\" && k + 1 < r) { k += quotedEscLen(expr, k, r) - 1; continue; }
          if (q === "`" && c === "$" && k + 1 < r && expr[k + 1] === "{") {
            const se = findBalLocal(expr, k + 1, "{", "}", r);
            if (se === -1) break;
            k = se;
            lastSig = "}";
            continue;
          }
          if (c === q || (q !== "`" && c === "\n")) { q = null; lastSig = c; }
          continue;
        }
        const reEnd = skipJsRegexInExpr(expr, k, lastSig, l);
        if (reEnd !== -1 && reEnd <= r) { k = reEnd - 1; lastSig = "/"; continue; }
        if (c === '"' || c === "'" || c === "`") q = c;
        else if (c === "(") { pStack.push(isCtrlParenAt(expr, k, l, false, true, false)); p++; lastSig = "("; }
        else if (c === ")") { p = Math.max(0, p - 1); lastSig = pStack.length > 0 && pStack.pop() ? "control)" : ")"; }
        else if (c === "[") { b++; lastSig = c; }
        else if (c === "]") { b = Math.max(0, b - 1); lastSig = c; }
        else if (c === "{") { br++; lastSig = c; }
        else if (c === "}") { br = Math.max(0, br - 1); lastSig = c; }
        else if (p === 0 && b === 0 && br === 0 && c === "=" && expr[k + 1] === ">") {
          arrowIdx = k;
          break;
        } else if (!/\s/.test(c)) {
          lastSig = c;
        }
      }
      if (arrowIdx !== -1) {
        const [bl, brEnd] = trimExpr(arrowIdx + 2, r);
        if (bl < brEnd && expr[bl] === "{" && findBalLocal(expr, bl, "{", "}", brEnd) === brEnd - 1) {
          let rp = 0, rb = 0, rbr = 0, rq = null, rLastSig = "";
          const rPStack = [];
          for (let rk = bl + 1; rk < brEnd - 1; rk++) {
            const rc = expr[rk];
            if (rq) {
              if (rc === "\\" && rk + 1 < brEnd) { rk += quotedEscLen(expr, rk, brEnd) - 1; continue; }
              if (rq === "`" && rc === "$" && rk + 1 < brEnd && expr[rk + 1] === "{") {
                const se = findBalLocal(expr, rk + 1, "{", "}", brEnd);
                if (se === -1) break;
                rk = se;
                continue;
              }
              if (rc === rq || (rq !== "`" && rc === "\n")) { rq = null; rLastSig = rc; }
              continue;
            }
            const reEnd = skipJsRegexInExpr(expr, rk, rLastSig, bl + 1);
            if (reEnd !== -1 && reEnd <= brEnd) { rk = reEnd - 1; rLastSig = "/"; continue; }
            if (rc === '"' || rc === "'" || rc === "`") rq = rc;
            else if (rc === "(") { rPStack.push(isCtrlParenAt(expr, rk, bl + 1, false, true, false)); rp++; rLastSig = rc; }
            else if (rc === ")") { rp = Math.max(0, rp - 1); rLastSig = rPStack.length > 0 && rPStack.pop() ? "control)" : ")"; }
            else if (rc === "[") { rb++; rLastSig = rc; }
            else if (rc === "]") { rb = Math.max(0, rb - 1); rLastSig = rc; }
            else if (rc === "{") { rbr++; rLastSig = rc; }
            else if (rc === "}") { rbr = Math.max(0, rbr - 1); rLastSig = rc; }
            else if (
              rp === 0 &&
              rb === 0 &&
              rbr === 0 &&
              rc === "r" &&
              expr.startsWith("return", rk) &&
              (rk === bl + 1 || !/[A-Za-z0-9_$]/.test(expr[rk - 1])) &&
              !/[A-Za-z0-9_$]/.test(expr[rk + 6] || "")
            ) {
              const rExprStart = rk + 6;
              let rExprEnd = rExprStart;
              let ep = 0, eb = 0, ebr = 0, eq = null;
              while (rExprEnd < brEnd - 1) {
                const ec = expr[rExprEnd];
                if (eq) {
                  if (ec === "\\" && rExprEnd + 1 < brEnd) { rExprEnd += quotedEscLen(expr, rExprEnd, brEnd); continue; }
                  if (eq === "`" && ec === "$" && rExprEnd + 1 < brEnd && expr[rExprEnd + 1] === "{") {
                    const se = findBalLocal(expr, rExprEnd + 1, "{", "}", brEnd);
                    if (se === -1) break;
                    rExprEnd = se + 1;
                    continue;
                  }
                  if (ec === eq || (eq !== "`" && ec === "\n")) eq = null;
                  rExprEnd++;
                  continue;
                }
                if (ec === '"' || ec === "'" || ec === "`") eq = ec;
                else if (ec === "(") ep++;
                else if (ec === ")") { if (ep === 0) break; ep--; }
                else if (ec === "[") eb++;
                else if (ec === "]") { if (eb === 0) break; eb--; }
                else if (ec === "{") ebr++;
                else if (ec === "}") { if (ebr === 0) break; ebr--; }
                else if (ec === ";" && ep === 0 && eb === 0 && ebr === 0) break;
                rExprEnd++;
              }
              visit(rExprStart, rExprEnd, inConcatOrTpl, depth + 1);
              rk = rExprEnd;
              rLastSig = ";";
            } else if (!/\s/.test(rc)) rLastSig = rc;
          }
          return;
        }
        visit(bl, brEnd, inConcatOrTpl, depth + 1);
        return;
      }
    }
    const findTopTernary = (lo, hi) => {
      let p = 0, b = 0, br = 0, q = null, lastSig = "", qIdx = -1, colIdx = -1, tDepth = 0;
      const pStack = [];
      for (let k = lo; k < hi; k++) {
        const c = expr[k];
        if (q) {
          if (c === "\\" && k + 1 < hi) { k += quotedEscLen(expr, k, hi) - 1; continue; }
          if (q === "`" && c === "$" && k + 1 < hi && expr[k + 1] === "{") {
            const se = findBalLocal(expr, k + 1, "{", "}", hi);
            if (se === -1) break;
            k = se;
            lastSig = "}";
            continue;
          }
          if (c === q || (q !== "`" && c === "\n")) { q = null; lastSig = c; }
          continue;
        }
        const reEnd = skipJsRegexInExpr(expr, k, lastSig, lo);
        if (reEnd !== -1 && reEnd <= hi) { k = reEnd - 1; lastSig = "/"; continue; }
        if (c === '"' || c === "'" || c === "`") q = c;
        else if (c === "(") { pStack.push(isCtrlParenAt(expr, k, lo, false, true, false)); p++; lastSig = "("; }
        else if (c === ")") { p = Math.max(0, p - 1); lastSig = pStack.length > 0 && pStack.pop() ? "control)" : ")"; }
        else if (c === "[") { b++; lastSig = c; }
        else if (c === "]") { b = Math.max(0, b - 1); lastSig = c; }
        else if (c === "{") { br++; lastSig = c; }
        else if (c === "}") { br = Math.max(0, br - 1); lastSig = c; }
        else if (p === 0 && b === 0 && br === 0) {
          if (c === "?" && expr[k + 1] !== "?" && expr[k + 1] !== ".") {
            if (qIdx === -1) qIdx = k;
            tDepth++;
            lastSig = c;
          } else if (c === ":" && tDepth > 0) {
            tDepth--;
            if (tDepth === 0) { colIdx = k; break; }
            lastSig = c;
          } else if (!/\s/.test(c)) lastSig = c;
        } else if (!/\s/.test(c)) lastSig = c;
      }
      return qIdx !== -1 && colIdx !== -1 ? [qIdx, colIdx] : null;
    };
    const firstTernary = findTopTernary(l, r);
    if (firstTernary) {
      const tArms = [[firstTernary[0] + 1, firstTernary[1]]];
      let tCur = firstTernary[1] + 1;
      while (tCur < r) {
        const [al, ar] = trimExpr(tCur, r);
        if (al >= ar) break;
        const nextT = findTopTernary(al, ar);
        if (!nextT) {
          tArms.push([al, ar]);
          break;
        }
        tArms.push([nextT[0] + 1, nextT[1]]);
        tCur = nextT[1] + 1;
      }
      for (const [as, ae] of tArms) visit(as, ae, inConcatOrTpl, depth + 1);
      return;
    }
    const orOps = [], andOps = [];
    {
      let p = 0, b = 0, br = 0, q = null, lastSig = "";
      const pStack = [];
      for (let k = l; k < r; k++) {
        const c = expr[k];
        if (q) {
          if (c === "\\" && k + 1 < r) { k += quotedEscLen(expr, k, r) - 1; continue; }
          if (q === "`" && c === "$" && k + 1 < r && expr[k + 1] === "{") {
            const se = findBalLocal(expr, k + 1, "{", "}", r);
            if (se === -1) break;
            k = se;
            lastSig = "}";
            continue;
          }
          if (c === q || (q !== "`" && c === "\n")) { q = null; lastSig = c; }
          continue;
        }
        const reEnd = skipJsRegexInExpr(expr, k, lastSig, l);
        if (reEnd !== -1 && reEnd <= r) { k = reEnd - 1; lastSig = "/"; continue; }
        if (c === '"' || c === "'" || c === "`") q = c;
        else if (c === "(") { pStack.push(isCtrlParenAt(expr, k, l, false, true, false)); p++; lastSig = "("; }
        else if (c === ")") { p = Math.max(0, p - 1); lastSig = pStack.length > 0 && pStack.pop() ? "control)" : ")"; }
        else if (c === "[") { b++; lastSig = c; }
        else if (c === "]") { b = Math.max(0, b - 1); lastSig = c; }
        else if (c === "{") { br++; lastSig = c; }
        else if (c === "}") { br = Math.max(0, br - 1); lastSig = c; }
        else if (p === 0 && b === 0 && br === 0) {
          if ((c === "|" && expr[k + 1] === "|") || (c === "?" && expr[k + 1] === "?")) {
            orOps.push([k, k + 2]);
            lastSig = c;
            k++;
          } else if (c === "&" && expr[k + 1] === "&") {
            andOps.push([k, k + 2]);
            lastSig = c;
            k++;
          } else if (!/\s/.test(c)) lastSig = c;
        } else if (!/\s/.test(c)) lastSig = c;
      }
    }
    if (orOps.length > 0) {
      let cur = l;
      for (const [os, oe] of orOps) {
        if (!hasTopComp(cur, os) || hasTopAnd(cur, os)) visit(cur, os, inConcatOrTpl, depth + 1);
        cur = oe;
      }
      if (!hasTopComp(cur, r) || hasTopAnd(cur, r)) visit(cur, r, inConcatOrTpl, depth + 1);
      return;
    }
    if (andOps.length > 0) {
      visit(andOps[andOps.length - 1][1], r, inConcatOrTpl, depth + 1);
      return;
    }
    const plusParts = [];
    {
      let p = 0, b = 0, br = 0, q = null, partStart = l, lastSig = "";
      const pStack = [];
      for (let k = l; k < r; k++) {
        const c = expr[k];
        if (q) {
          if (c === "\\" && k + 1 < r) { k += quotedEscLen(expr, k, r) - 1; continue; }
          if (q === "`" && c === "$" && k + 1 < r && expr[k + 1] === "{") {
            const se = findBalLocal(expr, k + 1, "{", "}", r);
            if (se === -1) break;
            k = se;
            lastSig = "}";
            continue;
          }
          if (c === q || (q !== "`" && c === "\n")) { q = null; lastSig = c; }
          continue;
        }
        const reEnd = skipJsRegexInExpr(expr, k, lastSig, l);
        if (reEnd !== -1 && reEnd <= r) { k = reEnd - 1; lastSig = "/"; continue; }
        if (c === '"' || c === "'" || c === "`") q = c;
        else if (c === "(") { pStack.push(isCtrlParenAt(expr, k, l, false, true, false)); p++; lastSig = "("; }
        else if (c === ")") { p = Math.max(0, p - 1); lastSig = pStack.length > 0 && pStack.pop() ? "control)" : ")"; }
        else if (c === "[") { b++; lastSig = c; }
        else if (c === "]") { b = Math.max(0, b - 1); lastSig = c; }
        else if (c === "{") { br++; lastSig = c; }
        else if (c === "}") { br = Math.max(0, br - 1); lastSig = c; }
        else if (p === 0 && b === 0 && br === 0 && c === "+" && expr[k + 1] !== "+" && expr[k - 1] !== "+") {
          plusParts.push([partStart, k]);
          partStart = k + 1;
          lastSig = c;
        } else if (!/\s/.test(c)) lastSig = c;
      }
      if (plusParts.length > 0) plusParts.push([partStart, r]);
    }
    if (plusParts.length > 1) {
      const isPxLitStart = (pl, pr) => {
        let sL = pl;
        let sR = pr;
        while (sL < sR) {
          while (sL < sR && /\s/.test(expr[sL])) sL++;
          while (sR > sL && /\s/.test(expr[sR - 1])) sR--;
          if (sL < sR && expr[sL] === "(" && expr[sR - 1] === ")" && findBalLocal(expr, sL, "(", ")", sR) === sR - 1) {
            sL++;
            sR--;
            continue;
          }
          break;
        }
        if (sR - sL < 3) return false;
        const qC = expr[sL];
        if (qC !== '"' && qC !== "'" && qC !== "`") return false;
        return (
          (expr[sL + 1] === "p" || expr[sL + 1] === "P") &&
          (expr[sL + 2] === "x" || expr[sL + 2] === "X") &&
          (sL + 3 >= sR || !/[a-zA-Z0-9_-]/.test(expr[sL + 3]))
        );
      };
      for (let pi = 0; pi < plusParts.length; pi++) {
        const [ps, pe] = plusParts[pi];
        const beforeLen = out.length;
        visit(ps, pe, true, depth + 1);
        if (pi + 1 < plusParts.length) {
          const [nps, npe] = plusParts[pi + 1];
          if (isPxLitStart(nps, npe)) {
            for (let oi = beforeLen; oi < out.length; oi++) {
              out[oi] = attachPxToBareNumbers(out[oi]);
            }
          }
        }
      }
      return;
    }
    const slice = expr.slice(l, r);
    if (slice.startsWith("`") && slice.endsWith("`")) {
      let tk = l + 1;
      let tStart = tk;
      while (tk < r - 1) {
        if (expr[tk] === "\\" && tk + 1 < r - 1) {
          tk += quotedEscLen(expr, tk, r - 1);
          continue;
        }
        if (expr[tk] === "$" && expr[tk + 1] === "{") {
          const se = findBalLocal(expr, tk + 1, "{", "}", r - 1);
          if (se !== -1) {
            if (tk > tStart) out.push(expr.slice(tStart, tk));
            const beforeLen = out.length;
            visit(tk + 2, se, true, depth + 1);
            if (
              se + 2 < r - 1 &&
              (expr[se + 1] === "p" || expr[se + 1] === "P") &&
              (expr[se + 2] === "x" || expr[se + 2] === "X") &&
              (se + 3 >= r - 1 || !/[a-zA-Z0-9_]/.test(expr[se + 3]))
            ) {
              for (let oi = beforeLen; oi < out.length; oi++) {
                out[oi] = attachPxToBareNumbers(out[oi]);
              }
            }
            tk = se + 1;
            tStart = tk;
            continue;
          }
        }
        tk++;
      }
      if (tStart < r - 1) out.push(expr.slice(tStart, r - 1));
      return;
    }
    if (!hasTopComp(l, r)) {
      const trimmedSlice = slice.trim();
      if (includeUnitlessPx && !inConcatOrTpl && /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmedSlice)) {
        out.push(`${Math.abs(Number.parseFloat(trimmedSlice))}px`);
      } else {
        out.push(unwrapQuotedStrings ? unwrapSingleJsString(slice) : slice);
      }
    }
  };
  visit(0, expr.length);
  return out.join(" ");
}

function attachPxToBareNumbers(str) {
  return String(str || "").replace(/(?<![a-zA-Z0-9_.#$:-])['"]?(\d+(?:\.\d+)?)(?!\d|\.)['"]?(?=$|[\s,)'"])/g, "$1px");
}

function extractHtmlStyleValForSpacing(valStr) {
  const v = String(valStr || "");
  if (!v.includes("{")) return v;
  const parts = [];
  let braceCache = null;
  let i = 0;
  let segStart = 0;
  while (i < v.length) {
    if (v[i] === "{") {
      const endB = findBalBraceCached(v, i, v.length, (braceCache ??= new Map()));
      if (endB !== -1) {
        if (i > segStart) parts.push(v.slice(segStart, i));
        const exprBranches = extractSpacingValueBranches(v.slice(i + 1, endB), { unwrapQuotedStrings: true });
        parts.push(/^px\b/i.test(v.slice(endB + 1)) ? attachPxToBareNumbers(exprBranches) : exprBranches);
        i = endB + 1;
        segStart = i;
        continue;
      }
    }
    i++;
  }
  if (segStart < v.length) parts.push(v.slice(segStart));
  return parts.join(" ");
}

function blankJsCustomPropEntriesPreservingLines(src, scanOptions = null, markupCtx = null) {
  const s = String(src || "");
  const chars = s.split("");
  const effMarkupCtx = markupCtx || (scanOptions ? scanMarkupContexts(s, scanOptions) : null);
  const outerStrSpans = computeMarkupJsOuterStringSpans(s, scanOptions, effMarkupCtx);
  const outerStrMerged = mergeSortedSpans(outerStrSpans.map(([s0, e0]) => [s0 + 1, e0]));
  const isInsideOuterString = (idx) => hasSortedSpanAt(outerStrMerged, idx);
  let braceCache = null;
  let lastMaskedEnd = -1;
  for (const m of s.matchAll(/(?:\[\s*(?:(["'])--[a-zA-Z0-9_-]+\1|`--[a-zA-Z0-9_-]+`)(?:\s+(?:as|satisfies)\s+[^\]\n]+)?\s*\]|(["'])--[a-zA-Z0-9_-]+\2)\s*:/g)) {
    if (m.index < lastMaskedEnd || isInsideOuterString(m.index) || !isValidJsObjKeyPos(s, m.index, scanOptions, effMarkupCtx)) continue;
    let j = m.index + m[0].length;
    let pD = 0;
    let bD = 0;
    let brD = 0;
    let q = null;
    let lastSig = ":";
    const pStack = [];
    while (j < s.length) {
      const c = s[j];
      if (q) {
        if (c === "\\" && j + 1 < s.length) {
          j += quotedEscLen(s, j, s.length);
          continue;
        }
        if (q === "`" && c === "$" && j + 1 < s.length && s[j + 1] === "{") {
          const se = findBalBraceCached(s, j + 1, s.length, (braceCache ??= new Map()));
          if (se !== -1) {
            j = se + 1;
            lastSig = "}";
            continue;
          }
        }
        if (c === q || (q !== "`" && c === "\n")) {
          q = null;
          lastSig = c;
        }
        j++;
        continue;
      }
      const reEnd = skipJsRegexInExpr(s, j, lastSig, m.index + m[0].length);
      if (reEnd !== -1) {
        j = reEnd;
        lastSig = "/";
        continue;
      }
      if (c === '"' || c === "'" || c === "`") q = c;
      else if (c === "(") {
        pStack.push(isCtrlParenAt(s, j, m.index + m[0].length, false, true, false));
        pD++;
        lastSig = "(";
      } else if (c === ")") {
        if (pD === 0 && bD === 0 && brD === 0) break;
        pD--;
        lastSig = pStack.length > 0 && pStack.pop() ? "control)" : ")";
      } else if (c === "[") {
        bD++;
        lastSig = "[";
      } else if (c === "]") {
        if (bD === 0 && pD === 0 && brD === 0) break;
        bD--;
        lastSig = "]";
      } else if (c === "{") {
        brD++;
        lastSig = "{";
      } else if (c === "}") {
        if (brD === 0 && pD === 0 && bD === 0) break;
        brD--;
        lastSig = "}";
      } else if ((c === "," || c === ";") && pD === 0 && bD === 0 && brD === 0) {
        break;
      } else if (c === "\n" && pD === 0 && bD === 0 && brD === 0) {
        let la = j + 1;
        while (la < s.length && /[ \t\r\n]/.test(s[la])) la++;
        const nextSlice = s.slice(la, la + 2);
        const beforeNl = s.slice(m.index + m[0].length, j).trimEnd();
        const prevEndsCont =
          beforeNl.length > 0 &&
          (/(?:&&|\|\||\?\?)$/.test(beforeNl) || (/[?:+]$/.test(beforeNl) && !/\+\+$/.test(beforeNl)));
        if (beforeNl.length > 0 && !prevEndsCont && (!/^(?:\?\.|&&|\|\||\?\?|[?:+])/.test(nextSlice) || nextSlice === "?.")) break;
      } else if (!/\s/.test(c)) {
        lastSig = c;
      }
      j++;
    }
    maskRangePreservingLines(chars, m.index, j);
    lastMaskedEnd = j;
  }
  return chars.join("");
}

function extractCssInJsTemplateRanges(src, markupCtx = null, allowJsx = true) {
  const s = String(src || "");
  const ranges = [];
  const nonCodeMerged = markupCtx
    ? mergeSortedSpans([
        ...(markupCtx.proseSpans || []).map(([a, b]) => [a, b]),
        ...(markupCtx.jsStringSpans || []).map(([a, b]) => [a, b]),
        ...(markupCtx.openTags || []).flatMap((tag) => tag.attrValueSpans || []),
      ])
    : [];
  const skipGen = (curStart) => {
    let cur = curStart;
    while (cur < s.length && /\s/.test(s[cur])) cur++;
    if (s[cur] !== "<") return cur;
    let ang = 1;
    let brace = 0;
    let q = null;
    cur++;
    const limit = Math.min(s.length, cur + 800);
    while (cur < limit && ang > 0) {
      const c = s[cur];
      if (q) {
        if (c === "\\" && cur + 1 < limit) { cur += quotedEscLen(s, cur, limit); continue; }
        if (c === q || (q !== "`" && c === "\n")) q = null;
      } else if (c === '"' || c === "'" || c === "`") q = c;
      else if (c === "{") brace++;
      else if (c === "}") brace = Math.max(0, brace - 1);
      else if (c === "<" && brace === 0) ang++;
      else if (c === ">" && s[cur - 1] !== "=" && brace === 0) ang--;
      cur++;
    }
    if (ang !== 0) return curStart;
    while (cur < s.length && /\s/.test(s[cur])) cur++;
    return cur;
  };
  for (const m of s.matchAll(/(?<![a-zA-Z0-9_$.])(?:styled\b|\bcss\b|\bcreateGlobalStyle\b|\bkeyframes\b)\s*/g)) {
    if (markupCtx && hasSortedSpanAt(nonCodeMerged, m.index)) {
      continue;
    }
    let cur = m.index + m[0].length;
    if (/^styled(?:\s|$)/.test(m[0])) {
      cur = skipGen(cur);
      if (s[cur] === ".") {
        const memM = /^\.\s*[a-zA-Z0-9_$]+\b\s*/.exec(s.slice(cur, cur + 128));
        if (!memM) continue;
        cur += memM[0].length;
      } else if (s[cur] === "[") {
        const brkM = /^\[\s*(?:"[^"\n]*"|'[^'\n]*')\s*\]\s*/.exec(s.slice(cur, cur + 128));
        if (!brkM) continue;
        cur += brkM[0].length;
      } else if (s[cur] === "(") {
        const endP = findBalIdx(s, cur, "(", ")", s.length, allowJsx);
        if (endP === -1) continue;
        cur = endP + 1;
        while (cur < s.length && /\s/.test(s[cur])) cur++;
      } else {
        continue;
      }
    }
    while (cur < s.length) {
      cur = skipGen(cur);
      const cm = /^\s*\.(?:attrs|withConfig)\b\s*/.exec(s.slice(cur, cur + 64));
      if (!cm) break;
      cur = skipGen(cur + cm[0].length);
      if (s[cur] === "(") {
        const endC = findBalIdx(s, cur, "(", ")", s.length, allowJsx);
        if (endC === -1) { cur = -1; break; }
        cur = endC + 1;
        while (cur < s.length && /\s/.test(s[cur])) cur++;
      }
    }
    if (cur === -1) continue;
    cur = skipGen(cur);
    if (s[cur] !== "`") continue;
    let k = cur + 1;
    let qEsc = false;
    while (k < s.length) {
      const c = s[k];
      if (qEsc) { qEsc = false; k++; continue; }
      if (c === "\\") { qEsc = true; k++; continue; }
      if (c === "$" && s[k + 1] === "{") {
        const endE = findBalIdx(s, k + 1, "{", "}", s.length, allowJsx);
        if (endE === -1) break;
        k = endE + 1;
        continue;
      }
      if (c === "`") {
        ranges.push({ start: cur + 1, end: k });
        break;
      }
      k++;
    }
  }
  return ranges;
}

function collectCssInJsCallStyleArgSpans(srcText, markupCtx = null, allowJsx = true) {
  const s = String(srcText || "");
  const outSpans = [];
  const nonCodeMerged = markupCtx
    ? mergeSortedSpans([
        ...(markupCtx.proseSpans || []),
        ...(markupCtx.jsStringSpans || []),
        ...(markupCtx.openTags || []).flatMap((t) => t.attrValueSpans || []),
      ])
    : [];
  const isInNonCode = (idx) => markupCtx && hasSortedSpanAt(nonCodeMerged, idx);
  const skipTsGen = (startCur) => {
    let cur = startCur;
    while (cur < s.length && /\s/.test(s[cur])) cur++;
    if (s[cur] !== "<") return { cur, ok: true };
    let ang = 1;
    let brace = 0;
    let q = null;
    cur++;
    const limit = Math.min(s.length, cur + 800);
    while (cur < limit && ang > 0) {
      const c = s[cur];
      if (q) {
        if (c === "\\" && cur + 1 < limit) { cur += quotedEscLen(s, cur, limit); continue; }
        if (c === q || (q !== "`" && c === "\n")) q = null;
      } else if (c === '"' || c === "'" || c === "`") q = c;
      else if (c === "{") brace++;
      else if (c === "}") brace = Math.max(0, brace - 1);
      else if (c === "<" && brace === 0) ang++;
      else if (c === ">" && s[cur - 1] !== "=" && brace === 0) ang--;
      cur++;
    }
    if (ang !== 0) return { cur: startCur, ok: false };
    while (cur < s.length && /\s/.test(s[cur])) cur++;
    return { cur, ok: true };
  };
  for (const m of s.matchAll(/(?<![a-zA-Z0-9_$.])(?:styled\b|\bcss\b|\bcreateGlobalStyle\b|\bkeyframes\b)\s*/g)) {
    if (isInNonCode(m.index)) continue;
    const isBareHelper = !/^styled(?:\s|$)/.test(m[0]);
    if (isBareHelper && /\bfunction\s*\*?\s*$/.test(s.slice(Math.max(0, m.index - 24), m.index))) continue;
    let cur = m.index + m[0].length;
    if (!isBareHelper) {
      const gPre = skipTsGen(cur);
      if (!gPre.ok) continue;
      cur = gPre.cur;
      if (s[cur] === ".") {
        const memM = /^\.\s*[a-zA-Z0-9_$]+\b\s*/.exec(s.slice(cur, cur + 128));
        if (!memM) continue;
        cur += memM[0].length;
      } else if (s[cur] === "[") {
        const brkM = /^\[\s*(?:"[^"\n]*"|'[^'\n]*')\s*\]\s*/.exec(s.slice(cur, cur + 128));
        if (!brkM) continue;
        cur += brkM[0].length;
      } else if (s[cur] === "(") {
        const endArg = findBalIdx(s, cur, "(", ")", s.length, allowJsx);
        if (endArg === -1) continue;
        cur = endArg + 1;
        while (cur < s.length && /\s/.test(s[cur])) cur++;
      } else {
        continue;
      }
    }
    const localChainSpans = [];
    while (cur < s.length) {
      const gInter = skipTsGen(cur);
      if (!gInter.ok) { cur = -1; break; }
      cur = gInter.cur;
      const chainM = /^\s*\.(?:attrs|withConfig)\b\s*/.exec(s.slice(cur, cur + 64));
      if (!chainM) break;
      const isAttrsChain = /^\s*\.attrs\b/.test(chainM[0]);
      cur += chainM[0].length;
      const gC = skipTsGen(cur);
      if (!gC.ok) { cur = -1; break; }
      cur = gC.cur;
      if (s[cur] === "(") {
        const endP = findBalIdx(s, cur, "(", ")", s.length, allowJsx);
        if (endP === -1) { cur = -1; break; }
        if (isAttrsChain) {
          for (const [vs, ve] of extractStyledAttrsStyleValueSpans(s, cur + 1, endP, allowJsx)) {
            localChainSpans.push([vs, ve]);
          }
        }
        cur = endP + 1;
        while (cur < s.length && /\s/.test(s[cur])) cur++;
      }
    }
    if (cur === -1) continue;
    const gRes = skipTsGen(cur);
    if (!gRes.ok) continue;
    cur = gRes.cur;
    if (s[cur] === "`") {
      for (const sp of localChainSpans) outSpans.push(sp);
      continue;
    }
    if (s[cur] !== "(") continue;
    const endCall = findBalIdx(s, cur, "(", ")", s.length, allowJsx);
    if (endCall === -1) continue;
    if (isBareHelper && isNonCallHelperDecl(s, m.index, cur, endCall)) continue;
    for (const sp of localChainSpans) outSpans.push(sp);
    outSpans.push([cur + 1, endCall]);
  }
  return outSpans;
}

function collectTopLevelJsCssStringSpans(srcStr, lStart, lEnd, allowJsx = true) {
  const out = [];
  const extractBlockReturns = (bStart, bEnd) => {
    const ret = [];
    let q = null;
    let lastSig = "";
    const parenStack = [];
    for (let k = bStart; k < bEnd; k++) {
      const c = srcStr[k];
      if (q) {
        if (c === "\\" && k + 1 < bEnd) { k += quotedEscLen(srcStr, k, bEnd) - 1; continue; }
        if (q === "`" && c === "$" && k + 1 < bEnd && srcStr[k + 1] === "{") {
          const se = findBalIdx(srcStr, k + 1, "{", "}", bEnd, allowJsx);
          if (se === -1 || se >= bEnd) break;
          k = se;
          lastSig = "}";
          continue;
        }
        if (c === q || (q !== "`" && c === "\n")) { q = null; lastSig = c; }
        continue;
      }
      const reOuter = skipJsRegexInExpr(srcStr, k, lastSig, bStart, true, allowJsx);
      if (reOuter !== -1 && reOuter <= bEnd) { k = reOuter - 1; lastSig = "/"; continue; }
      if (allowJsx) {
        const jeOuter = skipJsxElementIfAllowed(srcStr, k, bEnd, lastSig, bStart);
        if (jeOuter !== -1 && jeOuter <= bEnd) { k = jeOuter - 1; lastSig = ">"; continue; }
      }
      if (c === '"' || c === "'" || c === "`") { q = c; continue; }
      if (c === "(") {
        parenStack.push(isCtrlParenAt(srcStr, k, bStart, allowJsx, true, false));
        lastSig = "(";
        continue;
      }
      if (c === ")") {
        lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
        continue;
      }
      if (c === "r" && srcStr.startsWith("return", k)) {
        const prevCh = k > bStart ? srcStr[k - 1] : "";
        const nextCh = srcStr[k + 6] || "";
        if (!/[A-Za-z0-9_$]/.test(prevCh) && !/[A-Za-z0-9_$]/.test(nextCh)) {
          const exprS = k + 6;
          let exprE = exprS;
          let pD = 0, bD = 0, brD = 0, rq = null, rLastSig = "return";
          const rParenStack = [];
          while (exprE < bEnd) {
            const ec = srcStr[exprE];
            if (rq) {
              if (ec === "\\" && exprE + 1 < bEnd) { exprE += quotedEscLen(srcStr, exprE, bEnd); continue; }
              if (rq === "`" && ec === "$" && exprE + 1 < bEnd && srcStr[exprE + 1] === "{") {
                const se = findBalIdx(srcStr, exprE + 1, "{", "}", bEnd, allowJsx);
                if (se === -1 || se >= bEnd) break;
                exprE = se + 1;
                rLastSig = "}";
                continue;
              }
              if (ec === rq || (rq !== "`" && ec === "\n")) { rq = null; rLastSig = ec; }
              exprE++;
              continue;
            }
            const reInner = skipJsRegexInExpr(srcStr, exprE, rLastSig, exprS, true, allowJsx);
            if (reInner !== -1 && reInner <= bEnd) { exprE = reInner; rLastSig = "/"; continue; }
            if (allowJsx) {
              const jeInner = skipJsxElementIfAllowed(srcStr, exprE, bEnd, rLastSig, exprS);
              if (jeInner !== -1 && jeInner <= bEnd) { exprE = jeInner; rLastSig = ">"; continue; }
            }
            if (ec === '"' || ec === "'" || ec === "`") rq = ec;
            else if (ec === "(") {
              rParenStack.push(isCtrlParenAt(srcStr, exprE, exprS, allowJsx, true, false));
              rLastSig = "(";
              pD++;
            } else if (ec === ")") {
              if (pD === 0) break;
              pD--;
              rLastSig = rParenStack.length > 0 && rParenStack.pop() ? "control)" : ")";
            } else if (ec === "[") { bD++; rLastSig = ec; }
            else if (ec === "]") { if (bD === 0) break; bD--; rLastSig = ec; }
            else if (ec === "{") { brD++; rLastSig = ec; }
            else if (ec === "}") { if (brD === 0) break; brD--; rLastSig = ec; }
            else if (ec === ";" && pD === 0 && bD === 0 && brD === 0) break;
            else if (!/\s/.test(ec)) rLastSig = ec;
            exprE++;
          }
          if (exprE > exprS) ret.push([exprS, exprE]);
          k = exprE;
          lastSig = ";";
          continue;
        }
      }
      if (!/\s/.test(c)) lastSig = c;
    }
    return ret;
  };
  const scanSpan = (s0, e0, depth = 0) => {
    if (depth > 48) return;
    let k = s0;
    let lastSig = "";
    const parenStack = [];
    while (k < e0) {
      const c = srcStr[k];
      const reEnd = skipJsRegexInExpr(srcStr, k, lastSig, s0, true, allowJsx);
      if (reEnd !== -1 && reEnd <= e0) {
        k = reEnd;
        lastSig = "/";
        continue;
      }
      if (allowJsx) {
        const jsxEnd = skipJsxElementIfAllowed(srcStr, k, e0, lastSig, s0);
        if (jsxEnd !== -1) {
          k = jsxEnd;
          lastSig = ">";
          continue;
        }
      }
      if (c === '"' || c === "'") {
        const q = c;
        let ek = k + 1;
        let closed = false;
        while (ek < e0) {
          if (srcStr[ek] === "\\" && ek + 1 < e0) { ek += quotedEscLen(srcStr, ek, e0); continue; }
          if (srcStr[ek] === q) { closed = true; break; }
          if (srcStr[ek] === "\n") break;
          ek++;
        }
        if (closed) {
          const isComp =
            /(?:===?|!==?)\s*$/.test(srcStr.slice(Math.max(s0, k - 12), k)) ||
            /^\s*(?:===?|!==?)/.test(srcStr.slice(ek + 1, Math.min(e0, ek + 12)));
          if (!isComp) {
            out.push({ start: k + 1, end: ek, fullStart: k, fullEnd: ek + 1, isTemplate: false, exprSpans: [] });
          }
          k = ek + 1;
          lastSig = q;
          continue;
        }
      } else if (c === "`") {
        let ti = k + 1;
        const exprSpans = [];
        let tEnd = -1;
        while (ti < e0) {
          const tc = srcStr[ti];
          if (tc === "\\" && ti + 1 < e0) { ti += quotedEscLen(srcStr, ti, e0); continue; }
          if (tc === "$" && ti + 1 < e0 && srcStr[ti + 1] === "{") {
            const eEnd = findBalIdx(srcStr, ti + 1, "{", "}", e0, allowJsx);
            if (eEnd === -1 || eEnd >= e0) break;
            exprSpans.push([ti, eEnd + 1]);
            ti = eEnd + 1;
            continue;
          }
          if (tc === "`") { tEnd = ti; break; }
          ti++;
        }
        if (tEnd !== -1) {
          const isComp =
            /(?:===?|!==?)\s*$/.test(srcStr.slice(Math.max(s0, k - 12), k)) ||
            /^\s*(?:===?|!==?)/.test(srcStr.slice(tEnd + 1, Math.min(e0, tEnd + 12)));
          if (!isComp) {
            out.push({ start: k + 1, end: tEnd, fullStart: k, fullEnd: tEnd + 1, isTemplate: true, exprSpans });
          }
          k = tEnd + 1;
          lastSig = "`";
          continue;
        }
      } else if (c === "{") {
        const endB = findBalIdx(srcStr, k, "{", "}", e0, allowJsx);
        if (endB !== -1 && endB < e0) {
          const isBlockOrFnBody =
            lastSig === "=>" ||
            lastSig === ")" ||
            lastSig === "control)" ||
            /(?:^|[^\w$])(?:else|try|finally|do)\s*$/.test(srcStr.slice(Math.max(s0, k - 16), k));
          if (isBlockOrFnBody) {
            for (const [rs, re] of extractBlockReturns(k + 1, endB)) {
              scanSpan(rs, re, depth + 1);
            }
          }
          k = endB + 1;
          lastSig = "}";
          continue;
        }
      } else if (c === "(") {
        parenStack.push(isCtrlParenAt(srcStr, k, s0, allowJsx, true, false));
        lastSig = "(";
      } else if (c === ")") {
        lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
      } else if (c === "=" && srcStr[k + 1] === ">") {
        lastSig = "=>";
        k += 2;
        continue;
      } else if (!/\s/.test(c)) {
        lastSig = c;
      }
      k++;
    }
  };
  scanSpan(lStart, lEnd);
  return out;
}

function extractJsStyleSpacingEntries(src, baseOffset = 0, allowJsx = true) {
  const sStr = String(src || "");
  const innerStrSpans = [];
  {
    let si = 0;
    let lastSigS = "";
    const pStackS = [];
    const scanStrRanges = (startIdx, endIdx, depth = 0) => {
      if (depth > 48) return;
      let k = startIdx;
      let ls = lastSigS;
      while (k < endIdx) {
        const ch = sStr[k];
        const reEnd = skipJsRegexInExpr(sStr, k, ls, startIdx, true, allowJsx);
        if (reEnd !== -1 && reEnd <= endIdx) { k = reEnd; ls = "/"; continue; }
        if (allowJsx) {
          const jsxEnd = skipJsxElementIfAllowed(sStr, k, endIdx, ls, startIdx);
          if (jsxEnd !== -1) { k = jsxEnd; ls = ">"; continue; }
        }
        if (ch === '"' || ch === "'" || (ch === "`")) {
          if (ch === "`") {
            let tk = k + 1;
            let segS = tk;
            while (tk < endIdx) {
              if (sStr[tk] === "\\" && tk + 1 < endIdx) { tk += quotedEscLen(sStr, tk, endIdx); continue; }
              if (sStr[tk] === "$" && tk + 1 < endIdx && sStr[tk + 1] === "{") {
                if (tk > segS) innerStrSpans.push([segS - 1, tk]);
                const endE = findBalIdx(sStr, tk + 1, "{", "}", endIdx, allowJsx);
                if (endE === -1 || endE >= endIdx) { segS = endIdx; tk = endIdx; break; }
                scanStrRanges(tk + 2, endE, depth + 1);
                tk = endE + 1;
                segS = tk;
                continue;
              }
              if (sStr[tk] === "`") {
                if (tk > segS) innerStrSpans.push([segS - 1, tk + 1]);
                tk++;
                break;
              }
              tk++;
            }
            k = tk;
            ls = "`";
            continue;
          }
          let qEnd = k + 1;
          while (qEnd < endIdx) {
            if (sStr[qEnd] === "\\" && qEnd + 1 < endIdx) { qEnd += quotedEscLen(sStr, qEnd, endIdx); continue; }
            if (sStr[qEnd] === ch || sStr[qEnd] === "\n") {
              if (sStr[qEnd] === ch) qEnd++;
              break;
            }
            qEnd++;
          }
          innerStrSpans.push([k, qEnd]);
          k = qEnd;
          ls = ch;
          continue;
        }
        if (ch === "(") {
          pStackS.push(isCtrlParenAt(sStr, k, startIdx, allowJsx, true, false));
          ls = "(";
        } else if (ch === ")") {
          ls = pStackS.length > 0 && pStackS.pop() ? "control)" : ")";
        } else if (!/\s/.test(ch)) {
          ls = ch;
        }
        k++;
      }
    };
    scanStrRanges(si, sStr.length);
  }
  const innerStrMerged = mergeSortedSpans(innerStrSpans.map(([a, b]) => [a + 1, b]));
  const inInnerStrLiteral = (idx) => hasSortedSpanAt(innerStrMerged, idx);
  const entries = [];
  const propRe = new RegExp(
    `(?:(['"])${SPACING_RADIUS_JS_PROP_NAMES}\\1|(?<![a-zA-Z0-9_$-])${SPACING_RADIUS_JS_PROP_NAMES})\\s*:`,
    "g"
  );
  for (const m of sStr.matchAll(propRe)) {
    if (inInnerStrLiteral(m.index)) continue;
    let i = m.index + m[0].length;
    while (i < src.length && /\s/.test(src[i])) i++;
    const valStart = i;
    let pDepth = 0;
    let bDepth = 0;
    let kDepth = 0;
    let quote = null;
    let lastSig = ":";
    const parenStack = [];
    while (i < src.length) {
      const ch = src[i];
      if (quote) {
        if (ch === "\\" && i + 1 < src.length) {
          i += quotedEscLen(src, i, src.length);
          continue;
        }
        if (quote === "`" && ch === "$" && i + 1 < src.length && src[i + 1] === "{") {
          const se = findBalIdx(src, i + 1, "{", "}", src.length, allowJsx);
          if (se !== -1) {
            i = se + 1;
            lastSig = "}";
            continue;
          }
        }
        if (ch === quote || (quote !== "`" && ch === "\n")) {
          quote = null;
          lastSig = ch;
        }
        i++;
        continue;
      }
      const reEnd = skipJsRegexInExpr(src, i, lastSig, valStart, true, allowJsx);
      if (reEnd !== -1) {
        i = reEnd;
        lastSig = "/";
        continue;
      }
      if (allowJsx) {
        const jsxEnd = skipJsxElementIfAllowed(src, i, src.length, lastSig, valStart);
        if (jsxEnd !== -1) {
          i = jsxEnd;
          lastSig = ">";
          continue;
        }
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        let p = i - 1;
        while (p >= valStart && /[ \t\r\n]/.test(src[p])) p--;
        const isExprStartQuote = p < valStart || /[=([,:+?{&|!]/.test(src[p]);
        if (!isExprStartQuote) break;
        quote = ch;
      } else if (ch === "(") {
        parenStack.push(isCtrlParenAt(src, i, valStart, allowJsx, true, false));
        pDepth++;
        lastSig = "(";
      } else if (ch === ")") {
        if (pDepth === 0) break;
        pDepth--;
        lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
      } else if (ch === "[") {
        bDepth++;
        lastSig = "[";
      } else if (ch === "]") {
        if (bDepth === 0) break;
        bDepth--;
        lastSig = "]";
      } else if (ch === "{") {
        kDepth++;
        lastSig = "{";
      } else if (ch === "}") {
        if (kDepth === 0) break;
        kDepth--;
        lastSig = "}";
      } else if ((ch === "," || ch === ";") && pDepth === 0 && bDepth === 0 && kDepth === 0) {
        break;
      } else if (ch === "\n" && pDepth === 0 && bDepth === 0 && kDepth === 0) {
        let la = i + 1;
        while (la < src.length && /[ \t\r\n]/.test(src[la])) la++;
        const nextSlice = src.slice(la, la + 2);
        const beforeNl = src.slice(valStart, i).trimEnd();
        const prevEndsCont =
          beforeNl.length > 0 &&
          (/(?:&&|\|\||\?\?)$/.test(beforeNl) || (/[?:+]$/.test(beforeNl) && !/\+\+$/.test(beforeNl)));
        if (!prevEndsCont && (!/^(?:\?\.|&&|\|\||\?\?|[?:+])/.test(nextSlice) || nextSlice === "?.")) {
          break;
        }
      } else if (!/\s/.test(ch)) {
        lastSig = ch;
      }
      i++;
    }
    const rawExpr = src.slice(valStart, i);
    const cleanedExpr = stripCssVarsAndFallbacks(
      extractSpacingValueBranches(rawExpr, { includeUnitlessPx: true, unwrapQuotedStrings: true })
    );
    if (cleanedExpr.trim()) {
      entries.push({ index: baseOffset + m.index, val: cleanedExpr });
    }
  }
  return entries;
}

function splitCssStyleDecls(attrText) {
  const decls = [];
  const s = String(attrText || "");
  let start = 0;
  let bDepth = 0;
  let kDepth = 0;
  let quote = null;
  let lastExprSig = "";
  const exprParenStack = [];
  let braceCache = null;
  for (let i = 0; i <= s.length; i++) {
    const ch = i < s.length ? s[i] : ";";
    if (i < s.length && quote) {
      if (ch === "\\" && i + 1 < s.length) i += quotedEscLen(s, i, s.length) - 1;
      else if (quote === "`" && ch === "$" && i + 1 < s.length && s[i + 1] === "{") {
        const se = findBalBraceCached(s, i + 1, s.length, (braceCache ??= new Map()));
        if (se !== -1) {
          i = se;
          lastExprSig = "}";
        }
      } else if (ch === quote) {
        quote = null;
        lastExprSig = ch;
      }
      continue;
    }
    if (i < s.length && kDepth > 0) {
      const reEnd = skipJsRegexInExpr(s, i, lastExprSig, start);
      if (reEnd !== -1) {
        i = reEnd - 1;
        lastExprSig = "/";
        continue;
      }
    }
    if (i < s.length && (ch === '"' || ch === "'" || ch === "`")) {
      quote = ch;
    } else if (i < s.length && ch === "(") {
      if (kDepth > 0) exprParenStack.push(isCtrlParenAt(s, i, start, false, true, false));
      bDepth++;
      lastExprSig = "(";
    } else if (i < s.length && ch === ")") {
      bDepth = Math.max(0, bDepth - 1);
      lastExprSig = kDepth > 0 && exprParenStack.length > 0 && exprParenStack.pop() ? "control)" : ")";
    } else if (i < s.length && ch === "{") {
      kDepth++;
      lastExprSig = "{";
    } else if (i < s.length && ch === "}") {
      kDepth = Math.max(0, kDepth - 1);
      lastExprSig = "}";
    } else if (ch === ";" && bDepth === 0 && kDepth === 0) {
      const seg = s.slice(start, i);
      const colon = seg.indexOf(":");
      if (colon !== -1) {
        const leadWs = seg.length - seg.trimStart().length;
        decls.push({ prop: seg.slice(0, colon).trim(), val: seg.slice(colon + 1), offset: start + leadWs });
      }
      start = i + 1;
      lastExprSig = "";
    } else if (i < s.length && !/\s/.test(ch)) {
      lastExprSig = ch;
    }
  }
  return decls;
}

const _lowerTokenPathSetCache = new WeakMap();
function getLowerTokenPathSet(byPath) {
  let cached = _lowerTokenPathSetCache.get(byPath);
  if (!cached) {
    cached = new Set([...byPath.keys()].map((k) => k.toLowerCase()));
    _lowerTokenPathSetCache.set(byPath, cached);
  }
  return cached;
}
const NON_THEME_DTCG_LEAF_TYPES = new Set(["fontweight", "fontfamily", "duration", "cubicbezier"]);

function countColorHitsInSegment(seg, maskSvgRefs = false) {
  let scan = String(seg || "");
  if (maskSvgRefs) {
    scan = maskCssUrlsPreservingLines(scan);
    const chars = scan.split("");
    for (const m of scan.matchAll(/(?:=|:)\s*(?:\{\s*)?(["'`])((?:\\.|(?!\1)[^\\\n])*)\1/g)) {
      const valStart = m.index + m[0].indexOf(m[1]) + 1;
      const maskedVal = maskCssUrlsPreservingLines(m[2]);
      for (let k = 0; k < maskedVal.length; k++) chars[valStart + k] = maskedVal[k];
    }
    for (const m of scan.matchAll(/\b(?:href|to|src|action|xlink:href)\s*=\s*(?:\{\s*)?(["'`])[^"'`]*#[^"'`]*\1(?:\s*\})?/gi)) {
      maskRangePreservingLines(chars, m.index, m.index + m[0].length);
    }
    for (const m of scan.matchAll(/\b(?:href|xlink:href)\s*=\s*#[^\s>]+/gi)) {
      maskRangePreservingLines(chars, m.index, m.index + m[0].length);
    }
    scan = chars.join("");
  }
  const hexSpans = [];
  for (const m of scan.matchAll(HEX_COLOR_RE)) {
    hexSpans.push([m.index, m.index + m[0].length]);
  }
  let fnCount = 0;
  for (const m of findHardcodedColorFunctions(scan)) {
    if (isTokenizedColorFn(m.text)) continue;
    if (hexSpans.some(([hs, he]) => hs >= m.index && he <= m.index + m.text.length)) continue;
    fnCount++;
  }
  return hexSpans.length + fnCount;
}

function stripSvgColorBlocksPreservingLines(src, markupOpts = null, markupCtx = null) {
  let hits = 0;
  const blank = (seg) => {
    hits += countColorHitsInSegment(seg, true);
    return seg.replace(/[^\n]/g, " ");
  };
  const opts = markupOpts || {};
  const ctx = markupCtx || scanMarkupContexts(src, opts);
  const jsStrMerged = mergeSortedSpans(ctx.jsStringSpans || []);
  const inJsStr = (idx) => hasSortedSpanAt(jsStrMerged, idx);
  const initChars = src.split("");
  for (const r of findSvgBlockRanges(src, { ...opts, markupCtx: ctx })) {
    blank(src.slice(r.start, r.end));
    maskRangePreservingLines(initChars, r.start, r.end);
  }
  let masked = initChars.join("");
  const chars = masked.split("");
  const tagRe = /<(?:path|circle|rect|line|polygon|polyline|ellipse|defs|linearGradient|stop)(?=\s|\/?>)/gi;
  let braceCache = null;
  for (const m of masked.matchAll(tagRe)) {
    if (inJsStr(m.index)) continue;
    let i = m.index + m[0].length;
    let quote = null;
    let brace = 0;
    while (i < masked.length) {
      const ch = masked[i];
      if (quote) {
        if (ch === "\\" && i + 1 < masked.length) i += quotedEscLen(masked, i, masked.length);
        else {
          if (ch === quote) quote = null;
          i++;
        }
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") quote = ch;
      else if (ch === "{") {
        const endB = findBalBraceCached(masked, i, masked.length, (braceCache ??= new Map()));
        if (endB !== -1) {
          i = endB + 1;
          continue;
        }
        brace++;
      } else if (ch === "}") brace = Math.max(0, brace - 1);
      else if (ch === ">" && brace === 0) {
        const fullTag = masked.slice(m.index, i + 1);
        const rep = blank(fullTag);
        for (let k = 0; k < rep.length; k++) chars[m.index + k] = rep[k];
        break;
      }
      i++;
    }
  }
  return { masked: chars.join(""), hits };
}

function stripSwatchTablesPreservingLines(src) {
  let hits = 0;
  let lastMaskedEnd = -1;
  let braceCache = null;
  const chars = src.split("");
  const declRe =
    /\b(?:const|let|var)\s+[A-Za-z0-9_]*(?:SWATCH|PALETTE|THEME_COLOR|PRESET_COLOR|COLOR_MAP|COLOR_PRESET|BRAND_PALETTE)[A-Za-z0-9_]*\s*(?::[^=;\n]+)?=\s*(?=[[{])/gi;
  for (const m of src.matchAll(declRe)) {
    const exprStart = m.index + m[0].length;
    if (m.index < lastMaskedEnd) continue;
    let idx = exprStart;
    const open = src[idx];
    const close = open === "[" ? "]" : "}";
    let depth = 0;
    let quote = null;
    let lastSig = "=";
    const pStack = [];
    while (idx < src.length) {
      const ch = src[idx];
      if (quote) {
        if (ch === "\\" && idx + 1 < src.length) {
          idx += quotedEscLen(src, idx, src.length);
          continue;
        }
        if (quote === "`" && ch === "$" && idx + 1 < src.length && src[idx + 1] === "{") {
          const se = findBalBraceCached(src, idx + 1, src.length, (braceCache ??= new Map()));
          if (se !== -1) {
            idx = se + 1;
            lastSig = "}";
            continue;
          }
        }
        if (ch === quote || (quote !== "`" && ch === "\n")) {
          quote = null;
          lastSig = ch;
        }
        idx++;
        continue;
      }
      if (ch === "/" && src[idx + 1] === "/") {
        const nl = src.indexOf("\n", idx + 2);
        idx = nl === -1 ? src.length : nl + 1;
        continue;
      }
      if (ch === "/" && src[idx + 1] === "*") {
        const endC = src.indexOf("*/", idx + 2);
        idx = endC === -1 ? src.length : endC + 2;
        continue;
      }
      const reEnd = skipJsRegexInExpr(src, idx, lastSig, exprStart);
      if (reEnd !== -1) {
        idx = reEnd;
        lastSig = "/";
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        idx++;
        continue;
      }
      if (ch === open) {
        depth++;
      } else if (ch === close) {
        depth--;
        if (depth === 0) {
          idx++;
          break;
        }
      }
      if (ch === "(") {
        pStack.push(isCtrlParenAt(src, idx, exprStart, false, true, false));
        lastSig = "(";
      } else if (ch === ")") {
        lastSig = pStack.length > 0 && pStack.pop() ? "control)" : ")";
      } else if (!/\s/.test(ch)) {
        lastSig = ch;
      }
      idx++;
    }
    const seg = src.slice(m.index, idx);
    hits += countColorHitsInSegment(seg, false);
    maskRangePreservingLines(chars, m.index, idx);
    lastMaskedEnd = Math.max(lastMaskedEnd, idx);
  }
  return { masked: chars.join(""), hits };
}

function srgb255ToOklab(r255, g255, b255) {
  const lr = linSrgbChannelInv(r255 / 255);
  const lg = linSrgbChannelInv(g255 / 255);
  const lb = linSrgbChannelInv(b255 / 255);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

function spaceColorToOklab(sp) {
  if (!sp || !Array.isArray(sp.comps)) return null;
  const cleanSp = {
    cs: sp.cs,
    comps: sp.comps.map((c) => (Number.isNaN(c) ? 0 : c)),
    alpha: Number.isNaN(sp.alpha) ? 0 : sp.alpha ?? 1,
  };
  const lab = convertSpaceColor(cleanSp, "oklab");
  if (lab && lab.every(Number.isFinite)) return lab;
  return null;
}

function oklabDeltaE(lab1, lab2) {
  if (!lab1 || !lab2) return Infinity;
  return Math.hypot(lab1[0] - lab2[0], lab1[1] - lab2[1], lab1[2] - lab2[2]);
}

function parseCssLengthToPx(rawVal) {
  const s = String(rawVal || "").trim();
  if (!s) return null;
  if (/^0(?:\.0+)?$/.test(s)) return { px: 0, rem: 0 };
  const pm = /^([-+]?(?:\d+(?:\.\d+)?|\.\d+))(px|rem)$/i.exec(s);
  if (!pm) return null;
  const n = Number.parseFloat(pm[1]);
  if (!Number.isFinite(n)) return null;
  const unit = pm[2].toLowerCase();
  return unit === "rem" ? { px: n * 16, rem: n } : { px: n, rem: null };
}

function resolveDtcgDimensionPx(val, byPath, stack = [], mode = null) {
  if (typeof val === "number" && Number.isFinite(val)) return { px: val, rem: null };
  if (typeof val === "string") {
    const alias = aliasTarget(val);
    if (alias && byPath.has(alias) && !stack.includes(alias)) {
      const targetTok = byPath.get(alias);
      return resolveDtcgDimensionPx(resolveTokenModeValue(targetTok, mode), byPath, [...stack, alias], mode);
    }
    return parseCssLengthToPx(val);
  }
  if (val && typeof val === "object") {
    if (val.$ref) {
      const ptr = resolveJsonPointerRef(val.$ref, byPath);
      if (ptr.valid && ptr.path && !stack.includes(ptr.path)) {
        const subVal = extractPointerValue(val.$ref, byPath, mode, ptr);
        return subVal != null ? resolveDtcgDimensionPx(subVal, byPath, [...stack, ptr.path], mode) : null;
      }
      return null;
    }
    if (typeof val.value === "number" && Number.isFinite(val.value) && typeof val.unit === "string") {
      const u = val.unit.toLowerCase();
      if (u === "px") return { px: val.value, rem: null };
      if (u === "rem") return { px: val.value * 16, rem: val.value };
    }
  }
  return null;
}

/** True when a `<style>` element does not always apply to the whole page: a media, or a place in a <template> or <noscript>. */
function isLimitedStyle(src, blk) {
  if (/\s(?:media|title|disabled)(?=[\s=>])/i.test(src.slice(blk.openStart, blk.openEnd))) return true;
  const depth = { template: 0, noscript: 0 };
  for (const m of src.slice(0, blk.openStart).matchAll(/<(\/?)(template|noscript)\b/gi)) depth[m[2].toLowerCase()] += m[1] ? -1 : 1;
  return depth.template > 0 || depth.noscript > 0;
}

function extractCssAndScssTokenValues(rawCssText, isScss, cssVarDefs, scssVarDefs, cssVarDefMeta = null, frameworkScaleDefs = null, place = null, isConditionalAt = null) {
  const s = stripRawCssCommentsPreservingLines(String(rawCssText || ""));
  let i = 0;
  let quote = null;
  let pDepth = 0;
  let stmtStart = 0;
  // Enclosing block preludes of each custom-property definition (token fix: theme and scope safety).
  const preludeStack = [];
  const recordStmt = (rawStmt) => {
    const stmt = rawStmt.trim();
    if (!stmt) return;
    if (stmt.startsWith("--")) {
      const colonIdx = stmt.indexOf(":");
      if (colonIdx === -1) return;
      const name = stmt.slice(0, colonIdx).trim();
      if (!/^--[a-zA-Z0-9_-]+$/.test(name)) return;
      if (isFrameworkInternalVar(name)) {
        // The type scale a framework declares at the root (`--mantine-font-size-sm`, `--mantine-scale`) is kept apart
        // for dsaf/off-scale-font-size only: in the framework's own repo it is the project's type scale.
        const fwVal = stmt.slice(colonIdx + 1).replace(/!\s*(?:important|default|global)\s*$/i, "").trim();
        if (frameworkScaleDefs && fwVal && /(?:^|-)(?:font-size|scale)(?:$|-)/i.test(name) && isRootLikeVarScope(preludeStack.join("\u0001"))) {
          if (!frameworkScaleDefs.has(name)) frameworkScaleDefs.set(name, []);
          frameworkScaleDefs.get(name).push(fwVal);
        }
        return;
      }
      const val = stmt.slice(colonIdx + 1).replace(/!\s*(?:important|default|global)\s*$/i, "").trim();
      if (!val) return;
      if (!cssVarDefs.has(name)) cssVarDefs.set(name, []);
      cssVarDefs.get(name).push(val);
      if (cssVarDefMeta) {
        if (!cssVarDefMeta.has(name)) cssVarDefMeta.set(name, []);
        const at = stmtStart + rawStmt.length - rawStmt.trimStart().length;
        cssVarDefMeta.get(name).push({ value: val, scope: preludeStack.join("\u0001"), ...place, ...(isConditionalAt?.(at) ? { isConditional: true } : {}) });
      }
    } else if (isScss && stmt.startsWith("$")) {
      const colonIdx = stmt.indexOf(":");
      if (colonIdx === -1) return;
      const name = stmt.slice(0, colonIdx).trim();
      if (!/^\$[a-zA-Z_][a-zA-Z0-9_-]*$/.test(name)) return;
      const val = stmt.slice(colonIdx + 1).replace(/!\s*(?:important|default|global)\s*$/i, "").trim();
      if (!val) return;
      if (!scssVarDefs.has(name)) scssVarDefs.set(name, []);
      scssVarDefs.get(name).push(val);
    }
  };
  while (i < s.length) {
    const ch = s[i];
    if (quote) {
      if (ch === "\\" && i + 1 < s.length) {
        i += quotedEscLen(s, i, s.length);
        continue;
      }
      if (ch === quote || ch === "\n") quote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i++;
      continue;
    }
    // Interpolation (Sass `#{...}`, projected Less `${...}`) belongs to the statement around it and opens no block.
    if ((ch === "#" || ch === "$" || ch === "@") && s[i + 1] === "{") {
      const close = findBalancedDelimEndSimple(s, i + 1, "{", "}");
      i = close === -1 ? i + 2 : close + 1;
      continue;
    }
    if (ch === "(") {
      pDepth++;
      i++;
      continue;
    }
    if (ch === ")") {
      pDepth = Math.max(0, pDepth - 1);
      i++;
      continue;
    }
    if (pDepth === 0 && (ch === ";" || ch === "{" || ch === "}")) {
      if (ch === ";" || ch === "}") recordStmt(s.slice(stmtStart, i));
      if (ch === "{") preludeStack.push(s.slice(stmtStart, i).replace(/\s+/g, " ").trim());
      else if (ch === "}") preludeStack.pop();
      stmtStart = i + 1;
    }
    i++;
  }
  recordStmt(s.slice(stmtStart));
}

// A type scale written as `calc(0.75rem * var(--app-scale))` (or `calc(var(--app-scale) * 0.75rem)`), where the scale
// factor is a plain number defined once (mantine `--mantine-scale: 1`): the px value of the step at that factor.
function parseScaledCalcLengthToPx(expr, cssVarDefs) {
  const m =
    /^calc\(\s*([-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:px|rem))\s*\*\s*var\(\s*(--[\w-]+)\s*\)\s*\)$/i.exec(String(expr || "").trim()) ||
    /^calc\(\s*var\(\s*(--[\w-]+)\s*\)\s*\*\s*([-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:px|rem))\s*\)$/i.exec(String(expr || "").trim());
  if (!m) return null;
  const [len, varName] = /^var|^--/.test(m[1]) ? [m[2], m[1]] : [m[1], m[2]];
  const defs = [...new Set((cssVarDefs.get(varName) || []).map((v) => String(v).trim()))];
  if (defs.length !== 1 || !/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(defs[0])) return null;
  const factor = Number.parseFloat(defs[0]);
  const dim = parseCssLengthToPx(len);
  if (!dim || !(factor > 0)) return null;
  return { px: dim.px * factor, rem: dim.rem !== null ? dim.rem * factor : null };
}
// Enclosing preludes (joined by \u0001) of a custom-property definition that sits at the document root: every selector
// prelude is root-like (`:root`, `html`, `body`, `:host`, `*`, an attribute selector, a theme class such as `.dark`),
// at-rules (@media, @layer, @supports, @theme) are transparent.
const ROOT_LIKE_BRANCH_RE = /^(?::root|html|body|:host(?:\([^)]*\))?|\*|\.(?:dark|light|theme[\w-]*)|\[[^\]]+\])(?:\[[^\]]+\]|\.(?:dark|light|theme[\w-]*)|:[\w-]+(?:\([^)]*\))?)*$/i;
function isRootLikeVarScope(scope) {
  const preludes = String(scope || "").split("\u0001").map((p) => p.trim()).filter(Boolean);
  return preludes.every((p) => p.startsWith("@") || p.split(",").every((b) => ROOT_LIKE_BRANCH_RE.test(b.trim())));
}

function buildRepoScales(mergedTokens, cssVarDefs, scssVarDefs, extra = {}, cssVarDefMeta = null, frameworkScaleDefs = null) {
  const colors = [];
  const spacing = [];
  const radii = [];
  const fontSizes = [];
  const zIndex = [];
  const seenColorKeys = new Set();
  const seenSpacingKeys = new Set();
  const seenRadiiKeys = new Set();
  const seenFontSizeKeys = new Set();
  const seenZIndexKeys = new Set();
  const fontSizeScopes = new Map(); // font-size entry -> enclosing block preludes of its CSS definition
  // Layer tokens: --z-modal, --z-index-toast, --zindex-popover, $z-dropdown, DTCG z.modal / zIndex.modal, holding an integer.
  const Z_TOKEN_NAME_RE = /(?:^|[-_$.])(?:z|zindex|z-index|zIndex)(?:$|[-_.])/;
  const addZIndexEntry = (name, raw, source) => {
    const s = typeof raw === "number" ? String(raw) : String(raw ?? "").trim();
    if (!/^[-+]?\d+$/.test(s) || !Z_TOKEN_NAME_RE.test(name)) return false;
    const value = Number(s);
    const key = `${name}\0${value}`;
    if (!seenZIndexKeys.has(key)) {
      seenZIndexKeys.add(key);
      zIndex.push({ name, source, value });
    }
    return true;
  };

  const addColorEntry = (name, sp, rgba, source) => {
    if (!sp || !rgba || (rgba[3] ?? 1) <= 0) return;
    const oklab = spaceColorToOklab(sp) || srgb255ToOklab(rgba[0], rgba[1], rgba[2]);
    const hex = normalizeHexKey(
      `#${[rgba[0], rgba[1], rgba[2]].map((c) => Math.max(0, Math.min(255, Math.round(c))).toString(16).padStart(2, "0")).join("")}`
    );
    const key = `${name}\0${rgba[0]},${rgba[1]},${rgba[2]},${Number((rgba[3] ?? 1).toFixed(3))}`;
    if (seenColorKeys.has(key)) return;
    seenColorKeys.add(key);
    colors.push({
      name,
      source,
      hex,
      srgb: rgbOf(rgba),
      alpha: rgba[3] ?? 1,
      oklab,
    });
  };
  const addDimEntry = (bucket, seenSet, name, dim, source) => {
    if (!dim || !Number.isFinite(dim.px)) return;
    const key = `${name}\0${dim.px}`;
    if (seenSet.has(key)) return;
    seenSet.add(key);
    bucket.push({ name, source, px: dim.px, ...(dim.rem !== null ? { rem: dim.rem } : {}) });
  };

  if (Array.isArray(mergedTokens) && mergedTokens.length > 0) {
    const byPath = new Map(mergedTokens.map((t) => [t.path, t]));
    for (const tok of mergedTokens) {
      const extModes = getTokenExtModes(tok);
      const modesToCheck = [null, "light", "dark", ...(extModes ? Object.keys(extModes) : [])];
      const seenModeSet = new Set();
      for (const m of modesToCheck) {
        const mk = m ? m.toLowerCase() : "";
        if (seenModeSet.has(mk)) continue;
        seenModeSet.add(mk);
        const val = m ? resolveTokenModeValue(tok, m) : tok.value ?? (tok.ref ? { $ref: tok.ref } : null);
        if (val == null) continue;
        if ((typeof val === "number" || typeof val === "string") && addZIndexEntry(tok.path, val, "dtcg")) continue;
        const cssExpr = resolveColorToCssExpr(val, byPath, [tok.path], m);
        const rgba = resolveColorRgba(val, byPath, [tok.path], m);
        if (rgba) {
          const sp = cssExpr ? parseCssColorToSpaceColor(cssExpr, m) : null;
          addColorEntry(tok.path, sp || { cs: "srgb", comps: [rgba[0] / 255, rgba[1] / 255, rgba[2] / 255], alpha: rgba[3] }, rgba, "dtcg");
        }
        const dim = resolveDtcgDimensionPx(val, byPath, [tok.path], m);
        if (dim) {
          const np = splitCamelDtcg(tok.path);
          const tType = typeof tok.type === "string" ? tok.type.toLowerCase() : "";
          if (tType === "borderradius" || tType === "radius" || /(?:^|[._-])(?:radius|radii|rounded)(?:$|[._-])/i.test(np)) {
            addDimEntry(radii, seenRadiiKeys, tok.path, dim, "dtcg");
          } else if (
            tType === "fontsize" ||
            tType === "fontsizes" ||
            /(?:^|[._-])(?:font[-_.]?size|text[-_.]?size|type[-_.]?scale|typography[._-]size)(?:$|[._-])/i.test(np)
          ) {
            addDimEntry(fontSizes, seenFontSizeKeys, tok.path, dim, "dtcg");
          } else if (
            tType === "spacing" ||
            tType === "space" ||
            tType === "sizing" ||
            /(?:^|[._-])(?:spac(?:ing|e)|gap|padding|margin|gutter|inset|size)(?:$|[._-])/i.test(np) ||
            (tType === "dimension" && !/(?:breakpoint|duration|z|shadow|border[-_.]?width|stroke)/i.test(np))
          ) {
            addDimEntry(spacing, seenSpacingKeys, tok.path, dim, "dtcg");
          }
        }
      }
    }
  }

  const resolveVarExpr = (rawVal, stack = []) => {
    const s = String(rawVal || "").trim();
    const varM = /^var\(\s*(--[a-zA-Z0-9_-]+)\s*(?:,\s*([^)]+))?\)$/.exec(s);
    if (varM) {
      const target = varM[1];
      if (!stack.includes(target) && cssVarDefs.has(target)) {
        const resolved = resolveVarExpr(cssVarDefs.get(target)[0], [...stack, target]);
        if (resolved) return resolved;
      }
      return varM[2] ? resolveVarExpr(varM[2], stack) : null;
    }
    const scssM = /^(\$[a-zA-Z_][a-zA-Z0-9_-]*)$/.exec(s);
    if (scssM) {
      const target = scssM[1];
      if (!stack.includes(target) && scssVarDefs.has(target)) {
        return resolveVarExpr(scssVarDefs.get(target)[0], [...stack, target]);
      }
      return null;
    }
    return s;
  };

  for (const [varMap, source] of [
    [cssVarDefs, "css"],
    [scssVarDefs, "scss"],
  ]) {
    for (const [name, rawVals] of varMap.entries()) {
      for (const [defIdx, rawVal] of rawVals.entries()) {
        const resolvedExpr = resolveVarExpr(rawVal, [name]);
        if (!resolvedExpr) continue;
        if (addZIndexEntry(name, resolvedExpr, source)) continue;
        if (/\blight-dark\s*\(/i.test(resolvedExpr)) {
          let addedLd = false;
          for (const ldMode of ["light", "dark"]) {
            const sp = parseCssColorToSpaceColor(resolvedExpr, ldMode);
            const rgba = parseCssColorToRgba(resolvedExpr, ldMode);
            if (sp && rgba) {
              addColorEntry(name, sp, rgba, source);
              addedLd = true;
            }
          }
          if (addedLd) continue;
        }
        const sp = parseCssColorToSpaceColor(resolvedExpr, null);
        const rgba = parseCssColorToRgba(resolvedExpr, null);
        if (sp && rgba) {
          addColorEntry(name, sp, rgba, source);
          continue;
        }
        const isFontSizeName =
          /(?:^|[-_$])(?:font-?size|text-?size|fs|type-?size|typography-size)s?[-_.][a-z0-9]/i.test(name) ||
          (/^--text-(?!color|ink|fg|bg|surface|muted|subtle|primary|secondary|accent|shadow)[a-z0-9-]+$/i.test(name) &&
            !/--(?:line-height|letter-spacing)|-(?:font-?size|text-?size|fs|type-?size|line-?height|letter-spacing)$/i.test(name));
        const dim =
          parseCssLengthToPx(resolvedExpr) ||
          (isFontSizeName && !/(?:^|[-_$])(?:radius|radii|rounded)(?:$|[-_])/i.test(name) ? parseScaledCalcLengthToPx(resolvedExpr, cssVarDefs) : null);
        if (dim) {
          if (/(?:^|[-_$])(?:radius|radii|rounded)(?:$|[-_])/i.test(name)) {
            addDimEntry(radii, seenRadiiKeys, name, dim, source);
          } else if (isFontSizeName) {
            const scope = source === "css" ? cssVarDefMeta?.get(name)?.[defIdx]?.scope : undefined;
            const entry = { name, source, px: dim.px, ...(dim.rem !== null ? { rem: dim.rem } : {}) };
            if (scope !== undefined) fontSizeScopes.set(entry, scope);
            const key = `${name}\0${dim.px}`;
            if (!seenFontSizeKeys.has(key)) {
              seenFontSizeKeys.add(key);
              fontSizes.push(entry);
            }
          } else if (/(?:^|[-_$])(?:space|spacing|gap|pad|padding|margin|gutter|inset)(?:$|[-_])/i.test(name)) {
            addDimEntry(spacing, seenSpacingKeys, name, dim, source);
          }
        }
      }
    }
  }

  // dsaf/off-scale-font-size: when the custom properties declared at the root (`:root`, `html`, `:host`, theme
  // attribute or class selectors, at-rules only around them) already form a type scale, the font-size variables a
  // component declares for itself (`.root { --switch-label-font-size-xs: 5px }`) are private sizes, not steps of the
  // project's scale. Without such a root scale every entry is kept, as before.
  if (frameworkScaleDefs && frameworkScaleDefs.size > 0) {
    const factorDefs = new Map([...cssVarDefs, ...frameworkScaleDefs]);
    for (const [name, vals] of frameworkScaleDefs) {
      if (!/(?:^|-)font-?size[-_.][a-z0-9]/i.test(name)) continue;
      const v = String(vals[0] || "").trim();
      const dim = parseCssLengthToPx(v) || parseScaledCalcLengthToPx(v, factorDefs);
      if (!dim) continue;
      const entry = { name, source: "css", px: dim.px, ...(dim.rem !== null ? { rem: dim.rem } : {}) };
      const key = `${name}\0${dim.px}`;
      if (seenFontSizeKeys.has(key)) continue;
      seenFontSizeKeys.add(key);
      fontSizeScopes.set(entry, ":root");
      fontSizes.push(entry);
    }
  }
  const rootFontSizes = fontSizes.filter((e) => !fontSizeScopes.has(e) || isRootLikeVarScope(fontSizeScopes.get(e)));
  if (new Set(rootFontSizes.map((e) => e.px)).size >= 3 && rootFontSizes.length < fontSizes.length) {
    fontSizes.splice(0, fontSizes.length, ...rootFontSizes);
  }

  // Tailwind config theme scales (tailwindConfigScales): `theme.fontSize` / `theme.extend.fontSize`, `borderRadius`, `spacing`.
  for (const e of extra.fontSizes || []) addDimEntry(fontSizes, seenFontSizeKeys, e.name, e, e.source || "tailwind-config");
  for (const e of extra.radii || []) addDimEntry(radii, seenRadiiKeys, e.name, e, e.source || "tailwind-config");
  for (const e of extra.spacing || []) addDimEntry(spacing, seenSpacingKeys, e.name, e, e.source || "tailwind-config");

  return { colors, spacing, radii, fontSizes, zIndex };
}

// Project config files read for theme scales and variable uses: tailwind.config.* and postcss.config.* in the scan root,
// and when the scan root lies inside a git repository, in its parent directories up to the repository root (the nearest
// directory holding .git), stopping at the first directory that has a Tailwind config.
const TAILWIND_CONFIG_NAME_RE = /^tailwind\.config\.(?:js|cjs|mjs|ts|cts|mts)$/;
const POSTCSS_CONFIG_NAME_RE = /^(?:postcss\.config\.(?:js|cjs|mjs|ts|cts|mts)|\.postcssrc(?:\.(?:json|js|cjs|mjs|yml|yaml))?)$/;
export function findProjectConfigFiles(startDir) {
  const out = { tailwind: [], postcss: [] };
  const chain = [];
  let gitRootFound = false;
  for (let dir = resolve(startDir || "."), i = 0; dir && i < 32; i++) {
    chain.push(dir);
    if (existsSync(join(dir, ".git"))) {
      gitRootFound = true;
      break;
    }
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  const ciFsLocal = process.platform === "darwin" || process.platform === "win32";
  const safeRealLocal = (p) => {
    try {
      return (realpathSync.native || realpathSync)(p);
    } catch {
      return null;
    }
  };
  const boundaryDir = gitRootFound ? chain[chain.length - 1] : chain[0];
  const rootReal = safeRealLocal(boundaryDir) || resolve(boundaryDir);
  const isInsideBoundary = (candReal) => {
    if (!candReal) return false;
    const relPath = relative(ciFsLocal ? rootReal.toLowerCase() : rootReal, ciFsLocal ? candReal.toLowerCase() : candReal);
    return relPath === "" || (!(relPath === ".." || relPath.startsWith(`..${sep}`)) && !isAbsolute(relPath));
  };
  for (const dir of gitRootFound ? chain : chain.slice(0, 1)) {
    const dirReal = safeRealLocal(dir);
    if (!isInsideBoundary(dirReal)) continue;
    let names = [];
    try {
      names = readdirSync(dir);
    } catch {
      break;
    }
    for (const n of names.sort()) {
      if (!TAILWIND_CONFIG_NAME_RE.test(n) && !POSTCSS_CONFIG_NAME_RE.test(n)) continue;
      const full = join(dir, n);
      const realFile = safeRealLocal(full);
      if (!isInsideBoundary(realFile)) continue;
      try {
        if (!statSync(full).isFile()) continue;
      } catch {
        continue;
      }
      if (TAILWIND_CONFIG_NAME_RE.test(n)) out.tailwind.push(full);
      else out.postcss.push(full);
    }
    if (out.tailwind.length > 0) break;
  }
  return out;
}

/** Advance `i` across a JS quote, template literal, or `${...}` brace depth; returns end index consumed or -1. */
function stepJsStringOrTpl(str, i, st, limit = str.length) {
  const ch = str[i];
  const top = st.tplStack.length > 0 ? st.tplStack[st.tplStack.length - 1] : null;
  if (top && top.type === "tpl") {
    if (ch === "\\" && i + 1 < limit) return i + quotedEscLen(str, i, limit) - 1;
    if (ch === "$" && i + 1 < limit && str[i + 1] === "{") {
      st.tplStack.push({ type: "expr", depth: 1 });
      return i + 1;
    }
    if (ch === "`") st.tplStack.pop();
    return i;
  }
  if (st.quote) {
    if (ch === "\\" && i + 1 < limit) return i + quotedEscLen(str, i, limit) - 1;
    if (ch === st.quote || ch === "\n") st.quote = null;
    return i;
  }
  if (ch === '"' || ch === "'") {
    st.quote = ch;
    return i;
  }
  if (ch === "`") {
    st.tplStack.push({ type: "tpl" });
    return i;
  }
  if (top && top.type === "expr") {
    if (ch === "{") {
      top.depth++;
      return i;
    }
    if (ch === "}") {
      top.depth--;
      if (top.depth === 0) st.tplStack.pop();
      return i;
    }
  }
  return -1;
}

/** Mask JS regex literals (preserving lines/offsets and respecting division vs regex) in comment-stripped JS. */
function maskJsRegexLiteralsPreservingLines(src) {
  if (!src.includes("/")) return src;
  const chars = src.split("");
  const st = { quote: null, tplStack: [] };
  let parenStack = [];
  let lastSig = "";
  let exprStart = 0;
  const braceStack = [];
  for (let i = 0; i < src.length; i++) {
    const prevTop = st.tplStack.length > 0 ? st.tplStack[st.tplStack.length - 1] : null;
    const wasInQuoteOrTplText = Boolean(st.quote || (prevTop && prevTop.type === "tpl"));
    const consumed = stepJsStringOrTpl(src, i, st, src.length);
    if (consumed !== -1) {
      const c = src[i];
      if (wasInQuoteOrTplText) {
        const curTop = st.tplStack.length > 0 ? st.tplStack[st.tplStack.length - 1] : null;
        if (!st.quote && (!curTop || curTop.type !== "tpl")) {
          if (c === "`") lastSig = "`";
          else if (c === "\n") lastSig = "";
          else if (c === '"' || c === "'") lastSig = c;
        }
        if (prevTop?.type === "tpl" && c === "$" && i + 1 < src.length && src[i + 1] === "{") {
          const newExpr = st.tplStack[st.tplStack.length - 1];
          newExpr.restoreParenStack = parenStack;
          newExpr.restoreExprStart = exprStart;
          parenStack = [];
          exprStart = i + 2;
          lastSig = "{";
        }
      } else if (prevTop?.type === "expr") {
        const curTop = st.tplStack.length > 0 ? st.tplStack[st.tplStack.length - 1] : null;
        if (c === "{") {
          braceStack.push({ restoreParenStack: parenStack, restoreExprStart: exprStart });
          parenStack = [];
          exprStart = i + 1;
          lastSig = "{";
        } else if (c === "}") {
          if (!curTop || curTop.type === "tpl") {
            parenStack = prevTop.restoreParenStack || [];
            exprStart = prevTop.restoreExprStart ?? exprStart;
          } else if (braceStack.length > 0) {
            const bFrame = braceStack.pop();
            parenStack = bFrame.restoreParenStack;
            exprStart = bFrame.restoreExprStart;
          }
          lastSig = "}";
        }
      }
      i = consumed;
      continue;
    }
    const c = src[i];
    if (c === "/") {
      const reEnd = skipJsRegexInExpr(src, i, lastSig, exprStart, true, false);
      if (reEnd !== -1) {
        maskRangePreservingLines(chars, i, reEnd);
        i = reEnd - 1;
        lastSig = "/";
        continue;
      }
      lastSig = "/";
      continue;
    }
    if (c === "(") {
      parenStack.push(isCtrlParenAt(src, i, exprStart, false, true, false));
      lastSig = "(";
    } else if (c === ")") {
      lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
    } else if (c === "{") {
      braceStack.push({ restoreParenStack: parenStack, restoreExprStart: exprStart });
      parenStack = [];
      exprStart = i + 1;
      lastSig = "{";
    } else if (c === "}") {
      if (braceStack.length > 0) {
        const bFrame = braceStack.pop();
        parenStack = bFrame.restoreParenStack;
        exprStart = bFrame.restoreExprStart;
      }
      lastSig = "}";
    } else if (c === "=" && i + 1 < src.length && src[i + 1] === ">") {
      lastSig = "=>";
      i++;
    } else if (!/\s/.test(c)) {
      lastSig = c;
    }
  }
  return chars.join("");
}

function unescapeTwConfigKey(rawKey) {
  return String(rawKey).replace(/\\(?:\r\n|\n)|\\(.)/g, (_, ch) => ch ?? "");
}

/** Index of the brace or bracket closing the one at `open`, skipping strings and comments; -1 when unbalanced. */
function matchJsBracket(src, open) {
  let depth = 0;
  const st = { quote: null, tplStack: [] };
  for (let i = open; i < src.length; i++) {
    const consumed = stepJsStringOrTpl(src, i, st, src.length);
    if (consumed !== -1) {
      i = consumed;
      continue;
    }
    const c = src[i];
    if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end < 0) return -1;
      i = end + 1;
      continue;
    }
    if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") {
      if (st.tplStack.length === 0) {
        depth--;
        if (depth === 0) return i;
      }
    }
  }
  return -1;
}

/** Top-level `key: value` entries of the object literal body `body` (strings, nesting and comments respected). */
function splitJsObjectEntries(body) {
  const parts = [];
  let depth = 0;
  let start = 0;
  const st = { quote: null, tplStack: [] };
  for (let i = 0; i < body.length; i++) {
    const consumed = stepJsStringOrTpl(body, i, st, body.length);
    if (consumed !== -1) {
      i = consumed;
      continue;
    }
    const c = body[i];
    if (c === "/" && body[i + 1] === "/") {
      while (i < body.length && body[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && body[i + 1] === "*") {
      const end = body.indexOf("*/", i + 2);
      i = end < 0 ? body.length : end + 1;
      continue;
    }
    if (c === "{" || c === "[" || c === "(") depth++;
    else if (c === "}" || c === "]" || c === ")") depth--;
    else if (c === "," && depth === 0 && st.tplStack.length === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  const entries = [];
  for (const part of parts) {
    const m =
      /^\s*(?:\/\/[^\n]*\n\s*|\/\*[\s\S]*?\*\/\s*)*(?:(["'])((?:\\(?:\r\n|[\s\S])|(?!\1)[^\\\n])*)\1|(\d+(?:\.\d+)?|[A-Za-z_$][\w$-]*))\s*:\s*([\s\S]*?)\s*$/.exec(
        part
      );
    if (m) entries.push({ key: m[1] ? unescapeTwConfigKey(m[2]) : m[3], value: m[4] });
  }
  return entries;
}

/**
 * Mask JS string and template literal contents while preserving line/index offsets and leaving quoted object
 * property keys (`"colors": { ... }`) intact so `re` / `sectionRe` never match inside string values.
 */
function maskTwConfigStringsForSections(src) {
  const strSpans = computeJsOuterStringSpans(src, { filePath: "tailwind.config.js", allowJsx: false });
  if (strSpans.length === 0) return { scanSrc: src, strSpans };
  const chars = src.split("");
  for (const [a, b] of strSpans) {
    if (src[a] !== "`" && !src.slice(a, b).includes("\n")) {
      let p = b;
      while (p < src.length && /\s/.test(src[p])) p++;
      if (src[p] === ":") {
        p++;
        while (p < src.length && /\s/.test(src[p])) p++;
        if (src[p] === "{" && isValidJsObjKeyPos(src, a)) continue;
      }
    }
    maskRangePreservingLines(chars, a, b);
  }
  return { scanSrc: chars.join(""), strSpans };
}

/**
 * Font-size and border-radius scales of a Tailwind config (`theme.fontSize`, `theme.extend.fontSize`, and the same for
 * `borderRadius`): string values and the `[size, { lineHeight }]` / `[size, lineHeight]` tuple form; px and rem (16px).
 * Values built from functions, variables or spreads are left out.
 */
export function tailwindConfigScales(text, file = "tailwind.config") {
  const src = maskJsRegexLiteralsPreservingLines(
    stripCommentsPreservingLines(String(text || ""), { filePath: "tailwind.config.js", allowJsx: false })
  );
  const { scanSrc, strSpans } = maskTwConfigStringsForSections(src);
  const out = { fontSizes: [], radii: [], spacing: [] };
  for (const [key, bucket] of [
    ["fontSize", out.fontSizes],
    ["borderRadius", out.radii],
    ["spacing", out.spacing],
  ]) {
    const re = new RegExp(String.raw`(?:^|(?<=[\s{,]))(["']?)${key}\1\s*:\s*\{`, "g");
    let m;
    while ((m = re.exec(scanSrc))) {
      const open = m.index + m[0].length - 1;
      if (hasSortedSpanAt(strSpans, open)) continue;
      if (!isValidJsObjKeyPos(src, m.index)) continue;
      const close = matchJsBracket(src, open);
      if (close < 0) break;
      for (const { key: name, value } of splitJsObjectEntries(src.slice(open + 1, close))) {
        const first = /^\[?\s*(["'`])([^"'`$]+)\1/.exec(value);
        if (!first) continue;
        const dim = parseCssLengthToPx(first[2].trim());
        if (!dim || !(dim.px > 0)) continue;
        bucket.push({ name: `${key}.${name}`, px: dim.px, rem: dim.rem, source: "tailwind-config", file });
      }
      re.lastIndex = close;
    }
  }
  return out;
}

// dsaf/semantic-orphan-var: a component from a package reads custom properties in its own stylesheet, which the scan does
// not read. `<Toaster style="--normal-bg: ...">` (Toaster imported from "svelte-sonner") or `--va-card-box-shadow` with
// `<VaCard>` in use hands the property to such a component. A component counts as external when the file imports it from a
// package (a bare specifier, not a relative path or a `$lib` / `@/` / `~` alias), or when a Vue file uses it without any
// import (global registration) and no scanned file carries its name.

/** Local names a file imports: `pkg` from packages, `all` from anywhere. */
function importedLocalNames(src) {
  const out = { pkg: new Set(), all: new Set() };
  for (const m of String(src).matchAll(/\bimport\s+(?:type\s+)?([\w$*{},\s]{1,400}?)\s+from\s+(["'])([^"'\n]+)\2/g)) {
    const fromPkg = !/^(?:\.|\/|\$|~|#|@\/|virtual:)/.test(m[3]);
    const clause = m[1].trim();
    const add = (n) => {
      out.all.add(n);
      if (fromPkg) out.pkg.add(n);
    };
    const def = /^([A-Za-z_$][\w$]*)\s*(?:,|$)/.exec(clause);
    if (def && def[1] !== "type") add(def[1]);
    const ns = /\*\s*as\s+([A-Za-z_$][\w$]*)/.exec(clause);
    if (ns) add(ns[1]);
    const braces = /\{([^}]*)\}/.exec(clause);
    for (const part of braces ? braces[1].split(",") : []) {
      const p = /^\s*(?:type\s+)?([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*$/.exec(part);
      if (p) add(p[2] || p[1]);
    }
  }
  return out;
}

const componentKebab = (name) => name.replace(/([a-z0-9])([A-Z])/g, "$1-$2").replace(/_/g, "-").toLowerCase();

/** `pkg:<kebab>` or `vue:<kebab>` for a component tag that may be external, else null (see the note above). */
function externalComponentKey(tag, imports, isVue) {
  const root = tag.split(".")[0];
  const pascal = root.includes("-") ? root.replace(/(?:^|-)([a-z0-9])/g, (_, c) => c.toUpperCase()) : root;
  if (imports.pkg.has(root) || imports.pkg.has(pascal)) return `pkg:${componentKebab(tag.split(".").pop())}`;
  if (isVue && (/^[A-Z]/.test(root) || root.includes("-")) && !imports.all.has(root) && !imports.all.has(pascal)) return `vue:${componentKebab(root)}`;
  return null;
}

// How far back openTagNameAt looks for the `<` of the open tag. An open tag that sets a custom property is short; a
// bounded window keeps one lookup per custom-property definition from rescanning the file back to a distant `<`.
const OPEN_TAG_LOOKBACK = 2048;

/** The tag name of the open tag `idx` lies in, or null (also when its `<` is more than OPEN_TAG_LOOKBACK chars back). */
function openTagNameAt(src, idx) {
  const floor = Math.max(0, idx - OPEN_TAG_LOOKBACK);
  let lt = Math.min(idx, src.length - 1);
  while (lt >= floor && src[lt] !== "<") lt--;
  if (lt < floor || /(?<!=)>/.test(src.slice(lt + 1, idx))) return null;
  const tag = /^<([A-Za-z_$][\w$.-]*)/.exec(src.slice(lt, lt + 200));
  return tag ? tag[1] : null;
}

const TW_CONFIG_SPACING_PREFIXES = ["p-", "px-", "py-", "pt-", "pr-", "pb-", "pl-", "ps-", "pe-", "m-", "mx-", "my-", "mt-", "mr-", "mb-", "ml-", "ms-", "me-", "gap-", "gap-x-", "gap-y-", "w-", "h-", "min-w-", "max-w-", "min-h-", "max-h-", "size-", "space-x-", "space-y-", "inset-", "inset-x-", "inset-y-", "top-", "right-", "bottom-", "left-", "start-", "end-", "scroll-m-", "scroll-p-", "translate-x-", "translate-y-", "basis-"];
const TW_CONFIG_RADIUS_PREFIXES = ["rounded-", "rounded-t-", "rounded-b-", "rounded-l-", "rounded-r-", "rounded-tl-", "rounded-tr-", "rounded-bl-", "rounded-br-", "rounded-s-", "rounded-e-", "rounded-ss-", "rounded-se-", "rounded-es-", "rounded-ee-"];
/** Utility prefixes a Tailwind config `theme` / `theme.extend` section generates; `null` = the colour utilities. */
const TW_CONFIG_SECTION_PREFIXES = {
  colors: null,
  backgroundColor: ["bg-"],
  textColor: ["text-"],
  borderColor: ["border-", "border-t-", "border-r-", "border-b-", "border-l-", "border-x-", "border-y-", "border-s-", "border-e-"],
  ringColor: ["ring-"],
  ringOffsetColor: ["ring-offset-"],
  outlineColor: ["outline-"],
  divideColor: ["divide-"],
  fill: ["fill-"],
  stroke: ["stroke-"],
  caretColor: ["caret-"],
  accentColor: ["accent-"],
  placeholderColor: ["placeholder-"],
  textDecorationColor: ["decoration-"],
  boxShadowColor: ["shadow-"],
  gradientColorStops: ["from-", "via-", "to-"],
  borderRadius: TW_CONFIG_RADIUS_PREFIXES,
  fontFamily: ["font-"],
  fontWeight: ["font-"],
  fontSize: ["text-"],
  lineHeight: ["leading-"],
  letterSpacing: ["tracking-"],
  spacing: TW_CONFIG_SPACING_PREFIXES,
  width: ["w-", "size-"],
  height: ["h-", "size-"],
  minWidth: ["min-w-"],
  maxWidth: ["max-w-"],
  minHeight: ["min-h-"],
  maxHeight: ["max-h-"],
  boxShadow: ["shadow-"],
  dropShadow: ["drop-shadow-"],
  zIndex: ["z-"],
  opacity: ["opacity-"],
  borderWidth: ["border-", "border-t-", "border-r-", "border-b-", "border-l-", "border-x-", "border-y-"],
  transitionDuration: ["duration-"],
  transitionTimingFunction: ["ease-"],
  backgroundImage: ["bg-"],
};

// Object levels below a theme section that tailwindConfigVarUses reads entry by entry. A Tailwind theme nests two or
// three levels (`colors.primary.DEFAULT`); anything deeper is read as one opaque value whose var() calls all count.
const TW_CONFIG_MAX_NESTING = 8;
const TW_CONFIG_ENTRY_KEY_RE =
  /\s*(?:(["'])((?:\\(?:\r\n|[\s\S])|(?!\1)[^\\\n])*)\1|(\d+(?:\.\d+)?|[A-Za-z_$][\w$-]*))\s*:\s*/y;

/**
 * Custom properties a Tailwind config consumes (dsaf/semantic-orphan-var). An entry of a known `theme` section that maps a
 * name to `var(--x)` (for example `colors.primary.DEFAULT: "hsl(var(--primary))"`) counts as a use of `--x` when a utility
 * of that name (`bg-primary`, `text-primary` ...) is seen. A `var(--x)` anywhere else in the config (keyframes, plugins,
 * a `DEFAULT` that generates a bare utility such as `rounded`) counts as a use outright: DSAF cannot tell what it generates.
 * Each section is read in one pass without recursion; objects nested deeper than TW_CONFIG_MAX_NESTING count every var().
 */
export function tailwindConfigVarUses(text, isUtilitySeen, colorPrefixes) {
  const src = maskJsRegexLiteralsPreservingLines(
    stripCommentsPreservingLines(String(text || ""), { filePath: "tailwind.config.js", allowJsx: false })
  );
  const { scanSrc, strSpans } = maskTwConfigStringsForSections(src);
  const used = new Set();
  const spans = [];
  const sectionRe = new RegExp(
    String.raw`(?:^|(?<=[\s{,]))(["']?)(${Object.keys(TW_CONFIG_SECTION_PREFIXES).join("|")})\1\s*:\s*\{`,
    "g"
  );
  const varNames = (s) => [...s.matchAll(VAR_CALL_RE)].map((m) => `--${m[1]}`);
  // Index of the comma or closing bracket that ends the entry starting at `from` (strings and nesting skipped).
  const entryEnd = (from, limit) => {
    let depth = 0;
    const st = { quote: null, tplStack: [] };
    for (let i = from; i < limit; i++) {
      const consumed = stepJsStringOrTpl(src, i, st, limit);
      if (consumed !== -1) {
        i = consumed;
        continue;
      }
      const c = src[i];
      if (c === "{" || c === "[" || c === "(") depth++;
      else if (c === "}" || c === "]" || c === ")") {
        if (st.tplStack.length === 0) {
          if (depth === 0) return i;
          depth--;
        }
      } else if (c === "," && depth === 0 && st.tplStack.length === 0) return i;
    }
    return limit;
  };
  // Reads the object literal body between `open` and `close` with an explicit stack of the enclosing entry names.
  const scanSection = (open, close, prefixes) => {
    const names = [""];
    let i = open + 1;
    for (;;) {
      const path = names[names.length - 1];
      TW_CONFIG_ENTRY_KEY_RE.lastIndex = i;
      const km = TW_CONFIG_ENTRY_KEY_RE.exec(src);
      let name = null;
      if (km && TW_CONFIG_ENTRY_KEY_RE.lastIndex <= close) {
        const key = km[1] ? unescapeTwConfigKey(km[2]) : km[3];
        name = key === "DEFAULT" ? path : path ? `${path}-${key}` : key;
        i = TW_CONFIG_ENTRY_KEY_RE.lastIndex;
      }
      const deep = src[i] === "{" && names.length > TW_CONFIG_MAX_NESTING;
      if (name !== null && src[i] === "{" && !deep) {
        names.push(name);
        i++;
        continue;
      }
      const end = entryEnd(i, close);
      if (name !== null) {
        const found = varNames(src.slice(i, end));
        if (found.length > 0 && (!name || deep || isUtilitySeen(prefixes, name))) for (const n of found) used.add(n);
      }
      i = end;
      // Past separators and the closing braces of finished objects (and whatever follows such an object in its entry).
      for (;;) {
        if (i >= close) return;
        if (src[i] === ",") {
          i++;
          break;
        }
        names.pop();
        if (names.length === 0) return;
        i = entryEnd(i + 1, close);
      }
    }
  };
  let m;
  while ((m = sectionRe.exec(scanSrc))) {
    const open = m.index + m[0].length - 1;
    if (hasSortedSpanAt(strSpans, open)) continue;
    if (!isValidJsObjKeyPos(src, m.index)) continue;
    const close = matchJsBracket(src, open);
    if (close < 0) break;
    spans.push([open, close]);
    scanSection(open, close, TW_CONFIG_SECTION_PREFIXES[m[2]] || colorPrefixes);
    sectionRe.lastIndex = close;
  }
  // Spans are disjoint and in order, as are the var() calls: one merged walk.
  let si = 0;
  for (const vm of src.matchAll(VAR_CALL_RE)) {
    while (si < spans.length && spans[si][1] <= vm.index) si++;
    if (!(si < spans.length && vm.index > spans[si][0] && vm.index < spans[si][1])) used.add(`--${vm[1]}`);
  }
  return used;
}

function extractColorFromStaticOrRelExpr(rawExpr) {
  const s = String(rawExpr || "").trim();
  if (!s) return null;
  const directSp = parseCssColorToSpaceColor(s, null);
  const directRgba = parseCssColorToRgba(s, null);
  if (directSp && directRgba) return { sp: directSp, rgba: directRgba };
  const hexM = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})\b/.exec(s);
  if (hexM) {
    const sp = parseCssColorToSpaceColor(hexM[0], null);
    const rgba = parseCssColorToRgba(hexM[0], null);
    if (sp && rgba) return { sp, rgba };
  }
  const innerFnM = /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\s*\([^)]+\)/i.exec(s);
  if (innerFnM) {
    const strippedAlpha = innerFnM[0].replace(/,\s*var\([^)]+\)\s*\)$/, ")").replace(/\/\s*var\([^)]+\)\s*\)$/, ")");
    const sp = parseCssColorToSpaceColor(strippedAlpha, null);
    const rgba = parseCssColorToRgba(strippedAlpha, null);
    if (sp && rgba) return { sp, rgba };
  }
  return null;
}

function classifyDriftFindingAgainstScales(finding, meta, repoScales) {
  if (!meta) return "novel";
  if (meta.kind === "color") {
    const parsed = extractColorFromStaticOrRelExpr(meta.expr);
    if (!parsed) {
      finding.scaleClass = "unresolved";
      return "unresolved";
    }
    const lab = spaceColorToOklab(parsed.sp) || srgb255ToOklab(parsed.rgba[0], parsed.rgba[1], parsed.rgba[2]);
    const alpha = parsed.sp.alpha ?? parsed.rgba[3] ?? 1;
    const exactCandidates = [];
    let bestNear = null;
    let bestNearDelta = Infinity;
    for (const c of repoScales.colors) {
      const alphaDiff = Math.abs(alpha - (c.alpha ?? 1));
      const dE = oklabDeltaE(lab, c.oklab);
      const exactRgb = c.srgb && isSameRgb(parsed.rgba, c.srgb);
      if ((dE <= 1e-4 || exactRgb) && alphaDiff <= 0.01) {
        if (!exactCandidates.includes(c.name)) exactCandidates.push(c.name);
      } else if (dE <= 0.04 && alphaDiff <= 0.05 && dE < bestNearDelta) {
        bestNearDelta = dE;
        bestNear = c;
      }
    }
    if (exactCandidates.length > 0) {
      finding.scaleClass = "exact";
      finding.nearestToken = exactCandidates[0];
      finding.scaleCandidates = exactCandidates;
      finding.scaleDistance = 0;
      finding.message = `${finding.message} (exact scale match: ${exactCandidates.slice(0, 3).join(", ")})`;
      return "exact";
    }
    if (bestNear) {
      finding.scaleClass = "near";
      finding.nearestToken = bestNear.name;
      finding.scaleDistance = Number(bestNearDelta.toFixed(4));
      // ΔE_OK names the metric (OKLab distance, lightness 0 to 1): tools that report CIELAB-style ΔE print values about
      // 100 times larger for the same pair of colors, so a bare "ΔE" invites a wrong comparison.
      finding.message = `${finding.message} (near ${bestNear.name}, ΔE_OK=${finding.scaleDistance})`;
      return "near";
    }
    finding.scaleClass = "novel";
    return "novel";
  }

  if (meta.kind === "spacing" || meta.kind === "radius" || meta.kind === "fontSize" || meta.kind === "zIndex") {
    const px = meta.px;
    if (!Number.isFinite(px)) {
      finding.scaleClass = "unresolved";
      return "unresolved";
    }
    const bucket =
      meta.kind === "radius"
        ? repoScales.radii
        : meta.kind === "fontSize"
        ? repoScales.fontSizes || []
        : meta.kind === "zIndex"
        ? repoScales.zIndex || []
        : repoScales.spacing;
    if (meta.kind === "zIndex") {
      // Layers are unitless and compared exactly or within 2 steps; the distance is reported as scaleDistance.
      const exact = bucket.filter((e) => e.value === px).map((e) => e.name);
      if (exact.length > 0) {
        finding.scaleClass = "exact";
        finding.nearestToken = exact[0];
        finding.scaleCandidates = exact;
        finding.scaleDistance = 0;
        finding.message = `${finding.message} (exact scale match: ${exact.slice(0, 3).join(", ")})`;
        return "exact";
      }
      let near = null;
      for (const e of bucket) if (Math.abs(e.value - px) <= 2 && (!near || Math.abs(e.value - px) < Math.abs(near.value - px))) near = e;
      if (near) {
        finding.scaleClass = "near";
        finding.nearestToken = near.name;
        finding.scaleDistance = Math.abs(near.value - px);
        finding.message = `${finding.message} (near ${near.name}, Δ=${finding.scaleDistance})`;
        return "near";
      }
      finding.scaleClass = "novel";
      return "novel";
    }
    const exactCandidates = [];
    let bestNear = null;
    let bestDiff = Infinity;
    for (const entry of bucket) {
      const diff = Math.abs(px - entry.px);
      if (diff <= 0.01) {
        if (!exactCandidates.includes(entry.name)) exactCandidates.push(entry.name);
      } else if (diff <= 2 && diff < bestDiff) {
        bestDiff = diff;
        bestNear = entry;
      }
    }
    if (exactCandidates.length > 0) {
      finding.scaleClass = "exact";
      finding.nearestToken = exactCandidates[0];
      finding.scaleCandidates = exactCandidates;
      finding.scaleDistancePx = 0;
      finding.message = `${finding.message} (exact scale match: ${exactCandidates.slice(0, 3).join(", ")})`;
      return "exact";
    }
    if (bestNear) {
      finding.scaleClass = "near";
      finding.nearestToken = bestNear.name;
      finding.scaleDistancePx = Number(bestDiff.toFixed(2));
      finding.message = `${finding.message} (near ${bestNear.name}, Δ=${finding.scaleDistancePx}px)`;
      return "near";
    }
    finding.scaleClass = "novel";
    return "novel";
  }

  finding.scaleClass = "novel";
  return "novel";
}

/** The blocks of Less rules and mixins with a guard (`:root when (@dark) { … }`), as `[start, end]`. The scan reads them without it. */
function lessGuardRanges(src) {
  const out = [];
  let end = 0;
  for (const m of src.matchAll(/\swhen\s*(?:not\b\s*)?(?:\(|default\b)(?:(?!\*\/)[^{};]){0,300}\{/g)) {
    if (m.index < end) continue;
    const open = m.index + m[0].length - 1;
    const close = findBalancedDelimEndSimple(src, open, "{", "}");
    end = close === -1 ? src.length : close;
    out.push([open, end]);
  }
  return out;
}

/** The `${…}` of a JSX `<style>`: what an expression writes there may be missing. */
function interpolationRanges(text) {
  const out = [];
  for (let at = text.indexOf("${"); at !== -1; at = text.indexOf("${", at)) {
    const close = findBalancedDelimEndSimple(text, at + 1, "{", "}", true);
    out.push([at, close === -1 ? text.length : close]);
    at = out.at(-1)[1];
  }
  return out;
}

// Solid's control flow, and what a parent shows in place of its children.
const CONDITIONAL_PARENT_RE = /^(?:Show|Switch|Match|For|Index)$/;
/**
 * Tells of a `<style>` element whether a component or a template renders it only under a condition or in a loop. The tree of
 * the elements decides, with what the code says about each one around it; what stands before the element does not.
 */
function conditionalStyleTest(src, blocks, file) {
  const chars = src.split("");
  for (const blk of blocks) maskRangePreservingLines(chars, blk.bodyStart, blk.bodyEnd);
  // The code between the `---` of an Astro file is over where the markup starts.
  const frontmatter = /\.astro$/i.test(file) ? /^\s*---[^]*?\n---/.exec(src)?.[0].length : 0;
  if (frontmatter) maskRangePreservingLines(chars, 0, frontmatter);
  const text = chars.join("");
  const opts = markupFileOptions(file);
  const { nodes } = buildA11yNodeTree({ nonStyleClean: text, markupCtx: scanMarkupContexts(text, opts), allowJsxForFile: !opts.isMarkupSfc, filePath: file, follow: false });
  const isConditional = (nd, seen = new Set()) => {
    for (let el = nd; el; el = el.host || el.parent) {
      const { branchGuard, branchGuards = [], flowGuards = [], templateGuards = [], outerLoop } = el;
      if (branchGuard || branchGuards.length > 0 || templateGuards.length > 0 || outerLoop !== undefined || flowGuards.some((g) => g.isSometimes)) return true;
      if (CONDITIONAL_PARENT_RE.test(el.parent?.rawTag) || (el.host && /\sfallback\s*=\s*\{\s*$/.test(text.slice(el.host.start, el.start)))) return true;
      // `const styles = <style>…</style>`, and then `{dark && styles}`.
      const name = el.valueOf?.name;
      if (name && new RegExp(`(?:&&|\\|\\||[?:])\\s*${name.replaceAll("$", "\\$")}(?![\\w$])`).test(text)) return true;
    }
    // `const Theme = () => <style>…</style>`, and then `{dark && <Theme />}`, as far as this file shows it.
    const holder = [...text.slice(0, nd.start).matchAll(/^(?:export\s+(?:default\s+)?)?(?:function|const|let|var)\s+([A-Z][\w$]*)/gm)].at(-1)?.[1];
    const uses = holder && !seen.has(holder) ? nodes.filter((n) => n.rawTag === holder) : [];
    return uses.length > 0 && uses.every((n) => isConditional(n, seen.add(holder)));
  };
  return (blk) => {
    const nd = nodes.find((n) => n.start === blk.openStart);
    // A `{#snippet}` that is still open here is shown only where it is asked for.
    return Boolean(nd) && (isConditional(nd) || (/\.svelte$/i.test(file) && /\{#snippet\b(?![^]*\{\/snippet\s*\})/.test(text.slice(0, nd.start))));
  };
}

function annotateTokenFixes({ fileRecords, driftMetaByFinding, repoScales, cssVarDefMeta, target, themePrefixed, absOfRel, readCodeText }) {
  const isStaticColor = (v) => {
    const val = String(v || "").trim();
    if (!val || /\b(?:var|env|attr|light-dark)\s*\(/i.test(val)) return false;
    return Boolean(parseCssColorToRgba(val, null));
  };
  const sameColor = (a, b) => {
    const [x, y] = [a, b].map((v) => parseCssColorToRgba(String(v).trim(), null));
    return Boolean(x && y) && isSameRgb(x, y) && x[3] === y[3];
  };
  const entriesByName = new Map();
  for (const c of repoScales.colors) {
    if (!entriesByName.has(c.name)) entriesByName.set(c.name, []);
    entriesByName.get(c.name).push(c);
  }
  const sameValue = (a, b) => a.srgb && b.srgb && isSameRgb(a.srgb, b.srgb) && Math.abs((a.alpha ?? 1) - (b.alpha ?? 1)) <= 0.01;
  // A report or preview that DSAF wrote defines no token of the project.
  const outputFiles = new Map();
  const isOutputFile = (rel) => {
    const abs = !outputFiles.has(rel) && /\.html?$/i.test(rel || "") ? absOfRel(rel) : null;
    if (!outputFiles.has(rel)) outputFiles.set(rel, Boolean(abs) && isDsafOutput(rel, readCodeText(abs)));
    return outputFiles.get(rel);
  };
  const defsOf = (name) => (cssVarDefMeta.get(name) || []).filter((def) => !isOutputFile(def.file));
  const pendingByFile = new Map();
  const verdictOf = new Map();
  for (const rec of fileRecords) {
    for (const f of rec.ciFindings) {
      if (!TOKEN_FIX_RULES.has(f.ruleId) || (f.scaleClass !== "exact" && f.scaleClass !== "near")) continue;
      const literal = driftMetaByFinding.get(f)?.expr || tokenFixLiteral(f);
      let names;
      if (f.scaleClass === "exact") {
        names = Array.isArray(f.scaleCandidates) && f.scaleCandidates.length > 0 ? f.scaleCandidates : [f.nearestToken];
      } else {
        const own = entriesByName.get(f.nearestToken) || [];
        names = [f.nearestToken];
        if (own.length === 1) {
          for (const c of repoScales.colors) if (!names.includes(c.name) && sameValue(c, own[0])) names.push(c.name);
        }
      }
      verdictOf.set(f, (style) => tokenFixTokenVerdict({
        style,
        names: names.filter((n) => n && (!cssVarDefMeta.has(n) || defsOf(n).length > 0)),
        literal,
        file: rec.rel,
        defsOf,
        themePrefixed,
        dtcgModesOf: (n) => (entriesByName.get(n) || []).length,
        isStaticColor,
        sameColor,
      }));
      const verdict = verdictOf.get(f)();
      f.tokenFix = {
        match: f.scaleClass,
        literal,
        ...(verdict.token ? { token: verdict.token } : {}),
        ...(f.scaleClass === "near" && typeof f.scaleDistance === "number" ? { deltaE: f.scaleDistance } : {}),
        safe: verdict.safe,
        ...(verdict.safe ? { replacement: verdict.replacement } : { reason: verdict.reason }),
      };
      if (verdict.safe) {
        if (!pendingByFile.has(rec.rel)) pendingByFile.set(rec.rel, []);
        pendingByFile.get(rec.rel).push(f);
      }
    }
  }
  const values = new Map([...pendingByFile.values()].flat().map((f) => [f.tokenFix.token, defsOf(f.tokenFix.token)[0].value]));
  const otherUses = values.size === 0 ? new Map() : findOtherTokenUses(target, values, sameColor);
  for (const [rel, findings] of pendingByFile) {
    const abs = absOfRel(rel);
    let raw = null;
    try {
      raw = abs ? readCodeText(abs) : null;
    } catch {
      raw = null;
    }
    const verdicts = typeof raw === "string" ? tokenFixPositionVerdicts(raw, abs, findings) : null;
    for (const f of findings) {
      const pos = verdicts?.get(f);
      // Only now is it known in which <style> element the literal is.
      const verdict = pos?.safe && pos.style !== undefined ? verdictOf.get(f)(pos.style) : f.tokenFix;
      const otherUse = pos?.safe && otherUses.get(f.tokenFix.token);
      const { replacement: _r, ...rest } = f.tokenFix;
      if (pos?.safe && !otherUse && verdict.safe) f.tokenFix.replacement = verdict.replacement;
      else f.tokenFix = { ...rest, safe: false, reason: otherUse || pos?.reason || verdict.reason || "file could not be re-read" };
    }
  }
}

function createCssCensusAccumulator() {
  return {
    uniqueZIndexes: new Map(),
    zIndexSpikes: [],
    uniqueBoxShadows: new Map(),
    uniqueBorderRadii: new Map(),
    uniqueFontSizes: new Map(),
    uniqueFontFamilies: new Map(),
    uniqueDurations: new Map(),
    uniqueTimingFunctions: new Map(),
    specificitySpikes: [],
    tokenizableDeclarations: 0,
    tokenizedDeclarations: 0,
    unresolvedDynamicDecls: 0,
    // Declarations for the rule-api `declaration` surface, judged after the scan when the repo scale is known.
    declarations: [],
    declFilter: declarationPropertyFilter(TOKEN_SCAN_DECL_SOURCES),
  };
}

const TOKEN_SCAN_DECL_SOURCES = ["stylesheet", "style-block", "css-template"];

// rule-api `css-template` source: declarations of CSS-in-JS tagged templates (styled.x`...`, css`...`), with `${...}`
// interpolations blanked (lines kept). Only the declarations are collected: the census counts, spikes and specificity notes
// stay stylesheet and style-block only.
function collectCssTemplateDeclarations(src, ranges, rel, allowJsx, acc) {
  const filter = declarationPropertyFilter(["css-template"]);
  if (filter && filter.size === 0) return;
  for (const tr of ranges) {
    const clean = stripCssCommentsInTemplatePreservingLines(src.slice(tr.start, tr.end), allowJsx);
    const chars = clean.split("");
    for (let k = 0; k < clean.length; k++) {
      if (clean[k] === "\\" && k + 1 < clean.length) {
        k++;
        continue;
      }
      if (clean[k] === "$" && clean[k + 1] === "{") {
        const end = findBalIdx(clean, k + 1, "{", "}", clean.length, allowJsx);
        if (end === -1) break;
        maskRangePreservingLines(chars, k, end + 1);
        k = end;
      }
    }
    const tplAcc = { ...createCssCensusAccumulator(), declarations: acc.declarations, declFilter: filter };
    // A trailing `;` closes a last declaration written without one; it adds no line.
    analyzeCssCensusChunk(chars.join("") + ";", rel, offsetToLineAndColumn(src, tr.start), false, tplAcc, "css-template");
  }
}

const CENSUS_SINGLE_LENGTH_RE =
  /^[-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:px|rem|em|%|pt|vw|vh|vmin|vmax|vi|vb|svw|svh|lvw|lvh|dvw|dvh|cqw|cqh|cqi|cqb|cqmin|cqmax|ch|ex|cap|ic|lh|rlh)?$/i;
// Linear validator (avoids catastrophic regex backtracking): accepts space-separated literal lengths with at most one `/`.
function isCensusRawLengths(rawVal) {
  const s = String(rawVal || "").trim();
  if (!s || s.length > 256) return false;
  let sawSlash = false;
  let sawToken = false;
  let i = 0;
  while (i < s.length) {
    while (i < s.length && (s[i] === " " || s[i] === "\t" || s[i] === "\n" || s[i] === "\r" || s[i] === "\f")) i++;
    if (i >= s.length) break;
    if (s[i] === "/") {
      if (!sawToken || sawSlash) return false;
      sawSlash = true;
      i++;
      while (i < s.length && (s[i] === " " || s[i] === "\t" || s[i] === "\n" || s[i] === "\r" || s[i] === "\f")) i++;
      if (i >= s.length) return false;
    }
    const start = i;
    while (i < s.length && s[i] !== " " && s[i] !== "\t" && s[i] !== "\n" && s[i] !== "\r" && s[i] !== "\f" && s[i] !== "/") i++;
    if (!CENSUS_SINGLE_LENGTH_RE.test(s.slice(start, i))) return false;
    sawToken = true;
  }
  return sawToken;
}
const CENSUS_COLOR_EXACT_PROPS = new Set([
  "color",
  "background-color",
  "border-color",
  "border-top-color",
  "border-right-color",
  "border-bottom-color",
  "border-left-color",
  "border-inline-color",
  "border-inline-start-color",
  "border-inline-end-color",
  "border-block-color",
  "border-block-start-color",
  "border-block-end-color",
  "outline-color",
  "fill",
  "stroke",
  "caret-color",
  "accent-color",
  "text-decoration-color",
  "column-rule-color",
  "stop-color",
  "flood-color",
  "lighting-color",
]);
const CENSUS_COLOR_SHORTHAND_PROPS = new Set([
  "background",
  "background-image",
  "border",
  "border-top",
  "border-right",
  "border-bottom",
  "border-left",
  "border-inline",
  "border-inline-start",
  "border-inline-end",
  "border-block",
  "border-block-start",
  "border-block-end",
  "outline",
]);
const CENSUS_SPACING_PROPS = new Set([
  "padding",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "padding-inline",
  "padding-inline-start",
  "padding-inline-end",
  "padding-block",
  "padding-block-start",
  "padding-block-end",
  "margin",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "margin-inline",
  "margin-inline-start",
  "margin-inline-end",
  "margin-block",
  "margin-block-start",
  "margin-block-end",
  "gap",
  "row-gap",
  "column-gap",
  "grid-gap",
  "grid-row-gap",
  "grid-column-gap",
]);
const CENSUS_RADIUS_PROPS = new Set([
  "border-radius",
  "border-top-left-radius",
  "border-top-right-radius",
  "border-bottom-left-radius",
  "border-bottom-right-radius",
  "border-start-start-radius",
  "border-start-end-radius",
  "border-end-start-radius",
  "border-end-end-radius",
]);

function hasHardcodedCssColorOutsideVar(maskedVal) {
  const noUrl = maskCssUrlsPreservingLines(String(maskedVal || ""));
  if (/(?<![&\\#.])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-fA-F_-])/.test(noUrl)) {
    return true;
  }
  if (findHardcodedColorFunctions(noUrl).some((fn) => !isTokenizedColorFn(fn.text))) {
    return true;
  }
  for (const w of noUrl.toLowerCase().matchAll(/\b([a-z]{3,20})\b/g)) {
    if (Object.prototype.hasOwnProperty.call(CSS_NAMED_COLORS, w[1])) {
      return true;
    }
  }
  return false;
}

// A theme or direction prefix: one compound made only of `[data-theme...]`, `[data-mode...]`, `[data-color-scheme...]` or
// `[dir...]` attribute selectors and `.dark` / `.light` classes, optionally on `:root` or `html`. It switches the whole page
// between themes or writing directions rather than nesting the element deeper, so it adds no selector depth.
const THEME_PREFIX_COMPOUND_RE =
  /^(?::root|html)?(?:\[\s*(?:data-(?:theme|mode|color-scheme)(?:-[\w-]*)?|dir)\s*(?:[~|^$*]?=\s*(?:"[^"]*"|'[^']*'|[\w-]+)\s*(?:[is]\s*)?)?\]|\.(?:dark|light)(?![\w-]))+$/i;

/** `sel` without a leading theme or direction compound (THEME_PREFIX_COMPOUND_RE) when other compounds follow it. */
export function stripThemePrefixCompound(sel) {
  const s = String(sel || "");
  let k = 0;
  let bracket = 0;
  let paren = 0;
  let q = null;
  for (; k < s.length; k++) {
    const ch = s[k];
    if (q) {
      if (ch === "\\") { k++; continue; }
      if (ch === q) q = null;
      continue;
    }
    if (ch === '"' || ch === "'") { q = ch; continue; }
    if (ch === "[") bracket++;
    else if (ch === "]") bracket = Math.max(0, bracket - 1);
    else if (ch === "(") paren++;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    else if (bracket === 0 && paren === 0 && /[\s>+~]/.test(ch)) break;
  }
  const first = s.slice(0, k);
  const rest = s.slice(k).replace(/^\s*[>+~]?\s*/, "");
  return rest && THEME_PREFIX_COMPOUND_RE.test(first) ? rest : s;
}

const CENSUS_TOKEN_REF_RE = /^(?:var\(\s*--[\w-]+\s*(?:,[\s\S]*)?\)|[$@][\w-]+|theme\([^()]*\)|calc\(\s*var\(\s*--[\w-]+\s*\)\s*\))$/i;
/**
 * `origin`: the line and column of the first character of `rawCssText` in its file. `seen`: the places and texts read before,
 * for a text that is read in each of its template alternatives.
 */
function analyzeCssCensusChunk(rawCssText, rel, origin, isScss, acc, declSource = "stylesheet", seen = null) {
  const isRepeat = (pos, text) => {
    const key = `${pos.line}:${pos.column} ${text}`;
    return Boolean(seen) && (seen.has(key) || !seen.add(key));
  };
  const cleaned = stripRawCssCommentsPreservingLines(String(rawCssText || ""));
  const topRuleFrame = declSource === "css-template" ? { kind: "rule", depth: 0 } : null;
  const normalizeVal = (v) => String(v || "").replace(/\s+/g, " ").trim();
  const posOf = (offset) => {
    const { line, column } = offsetToLineAndColumn(cleaned, offset);
    return { line: origin.line - 1 + line, column: line === 1 ? origin.column - 1 + column : column };
  };
  const addCensusItem = (map, val, file, pos) => {
    const norm = normalizeVal(val);
    if (!norm) return;
    if (!map.has(norm)) map.set(norm, { file, ...pos });
  };
  // The census counts raw literals only (as radius and font-size always did): a value that is just a token reference
  // (`var(--duration-fast)`, `$z-modal`, `@ease`, `theme(...)`) is the scale being used, not a new value.
  const addRawCensusItem = (map, val, file, pos) => {
    if (CENSUS_TOKEN_REF_RE.test(normalizeVal(val))) return;
    addCensusItem(map, val, file, pos);
  };
  const maskAttrAndQuotes = (str) => {
    let out = "";
    let q = null;
    let bDepth = 0;
    for (let k = 0; k < str.length; k++) {
      const ch = str[k];
      if (q) {
        if (ch === "\\" && k + 1 < str.length) { out += "__"; k++; continue; }
        if (ch === q) q = null;
        out += "_";
        continue;
      }
      if (ch === "\\" && k + 1 < str.length) { out += "__"; k++; continue; }
      // Masked with `_`, not spaces: `.A[data-x]:not(...)` stays one compound.
      if (ch === '"' || ch === "'") { q = ch; out += "_"; continue; }
      if (ch === "[") { bDepth++; out += "_"; continue; }
      if (ch === "]") { bDepth = Math.max(0, bDepth - 1); out += "_"; continue; }
      out += bDepth > 0 ? "_" : ch;
    }
    return out;
  };
  // `:global(<selector>)` (Svelte, CSS Modules) compiles to <selector>: `:global(& > code)` is `& > code`.
  const unwrapGlobal = (str) => {
    let cur = String(str || "");
    for (let guard = 0; guard < 32; guard++) {
      const gm = /:global\s*\(/i.exec(cur);
      if (!gm) break;
      const openIdx = gm.index + gm[0].length - 1;
      const closeIdx = findBalancedCssParenEnd(cur, openIdx);
      if (closeIdx === -1) break;
      cur = cur.slice(0, gm.index) + cur.slice(openIdx + 1, closeIdx) + cur.slice(closeIdx + 1);
    }
    return cur;
  };
  const maskParensForCombinators = (str) => {
    let out = "";
    let pDepth = 0;
    for (let k = 0; k < str.length; k++) {
      const ch = str[k];
      if (ch === "(") { pDepth++; out += "_"; continue; }
      if (ch === ")") { pDepth = Math.max(0, pDepth - 1); out += "_"; continue; }
      out += pDepth > 0 ? "_" : ch;
    }
    return out;
  };
  const maskZeroSpecWhere = (str) => {
    const cur = String(str || "");
    const re = /:where\s*\(/gi;
    const parts = [];
    let lastEmit = 0;
    let wm;
    while ((wm = re.exec(cur)) !== null) {
      const start = wm.index;
      const openIdx = cur.indexOf("(", start);
      const closeIdx = findBalancedCssParenEnd(cur, openIdx);
      if (closeIdx === -1) break;
      parts.push(cur.slice(lastEmit, start), " ".repeat(closeIdx + 1 - start));
      lastEmit = closeIdx + 1;
      re.lastIndex = closeIdx + 1;
    }
    return lastEmit === 0 ? cur : parts.join("") + cur.slice(lastEmit);
  };
  const inspectSelectorHeader = (rawHeader, headerOffset, stack) => {
    let parentRule = null;
    for (let k = stack.length - 1; k >= 0; k--) {
      if (stack[k].kind === "rule") {
        parentRule = stack[k];
        break;
      }
    }
    const parentDepth = parentRule ? parentRule.depth : 0;
    const sels = splitCssTopLevel(rawHeader, ",");
    let maxDepth = parentDepth || 1;
    for (const rawSel of sels) {
      const shown = rawSel.trim();
      const sel = stripThemePrefixCompound(unwrapGlobal(shown).trim());
      if (!sel) continue;
      const noAttr = maskAttrAndQuotes(sel);
      const noWhere = maskZeroSpecWhere(noAttr);
      const hasId = /#[a-zA-Z_-][a-zA-Z0-9_-]*/.test(noWhere);
      const flat = maskParensForCombinators(noWhere);
      const allParts = flat.split(/(?:\s*[>+~]\s*|\s+)/).filter(Boolean);
      // SCSS/Less `&`: the compound holding it (`&`, `&-suffix`, `&:hover`, `&.x`, `&::after`) is the parent selector with
      // its last compound extended, so it adds the parent's depth and no compound of its own; the other compounds add one
      // each (`.a { &-b > tr { > th {} } }` is `.a-b > tr > th`, depth 3).
      const parts = allParts.filter((p) => !p.includes("&"));
      const ampParts = allParts.length - parts.length;
      const localDepth = Math.max(1, parts.length);
      const effDepth =
        parentDepth > 0
          ? sel.includes("&")
            ? parentDepth * Math.max(1, ampParts) + parts.length
            : parentDepth + localDepth
          : localDepth;
      if (effDepth > maxDepth) maxDepth = effDepth;
      if ((hasId || effDepth >= 4) && !isRepeat(posOf(headerOffset), shown)) {
        acc.specificitySpikes.push({
          file: rel,
          ...posOf(headerOffset),
          selector: normalizeVal(shown),
          hasId,
          depth: effDepth,
        });
      }
    }
    return maxDepth;
  };
  const inspectDeclaration = (rawDecl, declOffset) => {
    const decl = rawDecl.trim();
    if (!decl || decl.startsWith("@") || decl.startsWith("$") || decl.startsWith("--")) return;
    const colonIdx = decl.indexOf(":");
    if (colonIdx === -1) return;
    const prop = decl.slice(0, colonIdx).trim();
    if (!/^[a-zA-Z-]+$/.test(prop)) return;
    const rawVal = decl.slice(colonIdx + 1).trim();
    if (!rawVal) return;
    const val = rawVal.replace(/!\s*important\s*$/i, "").trim();
    if (!val || CSS_WIDE_KEYWORD_RE.test(val)) return;
    const propLow = prop.toLowerCase();
    const pos = posOf(declOffset);
    if (isRepeat(pos, `${propLow}:${rawVal}`)) return;
    if (acc.declarations && (acc.declFilter === null || acc.declFilter?.has(propLow))) {
      const declRec = {
        file: rel,
        ...pos,
        property: propLow,
        value: val.replace(/\s+/g, " "),
        important: val !== rawVal,
        source: declSource,
      };
      acc.declarations.push(declRec);
      // dsaf/off-scale-radius: the radius declarations of a rule get `boxMinPx`, the smallest literal width or height
      // the same rule sets (filled in when the rule closes), so a pill or circle radius can be told apart.
      let ruleTop = null;
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k].kind === "rule") { ruleTop = stack[k]; break; }
      }
      if (!ruleTop && topRuleFrame) ruleTop = topRuleFrame;
      if (ruleTop && /^border-(?:[a-z]+-){0,2}radius$/.test(propLow)) (ruleTop.radiusDecls ||= []).push(declRec);
    }
    if (/^(?:width|height|inline-size|block-size)$/.test(propLow)) {
      const sizeM = /^(\d+(?:\.\d+)?|\.\d+)(px|rem)$/i.exec(val);
      let ruleTop = null;
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k].kind === "rule") { ruleTop = stack[k]; break; }
      }
      if (!ruleTop && topRuleFrame) ruleTop = topRuleFrame;
      if (sizeM && ruleTop) (ruleTop.boxSizes ||= []).push(Number.parseFloat(sizeM[1]) * (sizeM[2].toLowerCase() === "rem" ? 16 : 1));
    }

    if (propLow === "z-index") {
      if (!/^auto$/i.test(val)) {
        addRawCensusItem(acc.uniqueZIndexes, val, rel, pos);
        if (/^-?\d+(?:\.\d+)?$/.test(val)) {
          const n = Number(val);
          if (Math.abs(n) >= 9999) {
            acc.zIndexSpikes.push({ file: rel, ...pos, value: val, numericValue: n });
          }
        }
      }
      return;
    }
    if (propLow === "box-shadow") {
      if (!/^none$/i.test(val)) addRawCensusItem(acc.uniqueBoxShadows, val, rel, pos);
    } else if (CENSUS_RADIUS_PROPS.has(propLow)) {
      // Raw literals only: a token reference (var(--radius-md), $radius) or a keyword is not proliferation.
      if (isCensusRawLengths(val)) addCensusItem(acc.uniqueBorderRadii, val, rel, pos);
    } else if (propLow === "font-size") {
      if (isCensusRawLengths(val)) addCensusItem(acc.uniqueFontSizes, val, rel, pos);
    } else if (propLow === "font-family") {
      addRawCensusItem(acc.uniqueFontFamilies, val.replace(/'([^']+)'/g, '"$1"'), rel, pos);
    } else if (propLow === "transition-duration" || propLow === "animation-duration") {
      for (const part of splitCssTopLevel(val, ",")) {
        if (part && !CSS_WIDE_KEYWORD_RE.test(part)) addRawCensusItem(acc.uniqueDurations, part, rel, pos);
      }
    } else if (propLow === "transition-timing-function" || propLow === "animation-timing-function") {
      for (const part of splitCssTopLevel(val, ",")) {
        if (part && !CSS_WIDE_KEYWORD_RE.test(part)) addRawCensusItem(acc.uniqueTimingFunctions, part, rel, pos);
      }
    } else if (propLow === "transition" || propLow === "animation") {
      for (const item of splitCssTopLevel(val, ",")) {
        let sawDur = false;
        for (const tok of splitCssTopLevelSpaces(item)) {
          if (
            !sawDur &&
            (/^(?:\d+(?:\.\d+)?|\.\d+)(?:ms|s)$/i.test(tok) || /^var\(--[^)]*(?:duration|time|speed)[^)]*\)$/i.test(tok))
          ) {
            addRawCensusItem(acc.uniqueDurations, tok, rel, pos);
            sawDur = true;
          } else if (
            /^(?:ease(?:-in(?:-out)?|-out)?|linear|step-start|step-end)$/i.test(tok) ||
            /^(?:cubic-bezier|steps)\s*\(/i.test(tok) ||
            /^var\(--[^)]*(?:ease|timing|curve)[^)]*\)$/i.test(tok)
          ) {
            addRawCensusItem(acc.uniqueTimingFunctions, tok, rel, pos);
          }
        }
      }
    }

    // Track opportunity-weighted compliance across color / spacing / radius / font-size / shadow declarations
    const { masked: noVarVal, hasVar } = replaceCssVarCallsWithTokenMarker(val);
    const hasScssToken = isScss && /\$[a-zA-Z_][a-zA-Z0-9_-]*/.test(noVarVal);
    const hasAnyTokenRef = hasVar || hasScssToken;
    const strippedForLengths = isScss ? noVarVal.replace(/\$[a-zA-Z_][a-zA-Z0-9_-]*/g, " __TOKEN__ ") : noVarVal;
    const hasHardcodedLength = /(?<![a-zA-Z0-9_.])(?:0*[1-9]\d*(?:\.\d+)?|0?\.\d+)(?:px|rem|em|pt|ch|ex|vw|vh)\b/i.test(
      strippedForLengths
    );

    if (CENSUS_COLOR_EXACT_PROPS.has(propLow)) {
      if (/^(?:none|transparent|currentcolor)$/i.test(val)) return;
      acc.tokenizableDeclarations++;
      if (hasAnyTokenRef && !hasHardcodedCssColorOutsideVar(strippedForLengths)) {
        acc.tokenizedDeclarations++;
      }
    } else if (CENSUS_COLOR_SHORTHAND_PROPS.has(propLow)) {
      if (/^(?:none|0|0px|transparent|currentcolor)$/i.test(val)) return;
      const hasColorLiteral = hasHardcodedCssColorOutsideVar(strippedForLengths);
      if (!hasAnyTokenRef && !hasColorLiteral) return;
      acc.tokenizableDeclarations++;
      if (hasAnyTokenRef && !hasColorLiteral) {
        acc.tokenizedDeclarations++;
      }
    } else if (CENSUS_SPACING_PROPS.has(propLow)) {
      if (/^(?:0(?:px|rem|em|%)?|auto)(?:\s+(?:0(?:px|rem|em|%)?|auto))*$/i.test(val)) return;
      acc.tokenizableDeclarations++;
      if (hasAnyTokenRef && !hasHardcodedLength) {
        acc.tokenizedDeclarations++;
      }
      if (!hasVar && /\b(?:calc|clamp|min|max)\s*\(/i.test(val) && !hasHardcodedLength) {
        acc.unresolvedDynamicDecls++;
      } else if (hasVar && /\b(?:calc|clamp|min|max)\s*\(/i.test(val)) {
        acc.unresolvedDynamicDecls++;
      }
    } else if (CENSUS_RADIUS_PROPS.has(propLow)) {
      if (/^(?:0(?:px|rem|em|%)?)(?:\s+0(?:px|rem|em|%)?)*$/i.test(val)) return;
      acc.tokenizableDeclarations++;
      if (hasAnyTokenRef && !hasHardcodedLength) {
        acc.tokenizedDeclarations++;
      }
      if (/\b(?:calc|clamp|min|max)\s*\(/i.test(val)) {
        acc.unresolvedDynamicDecls++;
      }
    } else if (propLow === "font-size") {
      acc.tokenizableDeclarations++;
      if (hasAnyTokenRef && !hasHardcodedLength) {
        acc.tokenizedDeclarations++;
      }
      if (/\b(?:calc|clamp|min|max)\s*\(/i.test(val)) {
        acc.unresolvedDynamicDecls++;
      }
    } else if (propLow === "box-shadow" || propLow === "text-shadow") {
      if (/^none$/i.test(val)) return;
      acc.tokenizableDeclarations++;
      if (hasAnyTokenRef && !hasHardcodedCssColorOutsideVar(strippedForLengths) && !hasHardcodedLength) {
        acc.tokenizedDeclarations++;
      }
    }
  };

  const stack = [];
  let quote = null;
  let interpDepth = 0;
  let parenDepth = 0;
  let stmtStart = 0;
  let i = 0;
  const skipHeaderWs = (startIdx) => {
    let k = startIdx;
    while (k < cleaned.length && /\s/.test(cleaned[k])) k++;
    return k;
  };

  while (i < cleaned.length) {
    const ch = cleaned[i];
    if (quote) {
      if (ch === "\\" && i + 1 < cleaned.length) {
        i += quotedEscLen(cleaned, i, cleaned.length);
        continue;
      }
      if (ch === quote || ch === "\n") quote = null;
      i++;
      continue;
    }
    if (ch === "\\" && i + 1 < cleaned.length) {
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i++;
      continue;
    }
    if (ch === "#" && cleaned[i + 1] === "{") {
      interpDepth++;
      i += 2;
      continue;
    }
    if (interpDepth > 0) {
      if (ch === "{") interpDepth++;
      else if (ch === "}") interpDepth--;
      i++;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      i++;
      continue;
    }
    if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      i++;
      continue;
    }
    if (parenDepth === 0 && ch === "{") {
      const hdrStart = skipHeaderWs(stmtStart);
      const hdr = cleaned.slice(hdrStart, i).trim();
      const top = stack.length > 0 ? stack[stack.length - 1] : null;
      if (top && (top.kind === "at-skip" || top.kind === "keyframes")) {
        stack.push({ kind: "at-skip", depth: 0 });
      } else if (/^@(?:theme|property)\b/i.test(hdr)) {
        stack.push({ kind: "at-skip", depth: 0 });
      } else if (/^@font-face\b/i.test(hdr)) {
        stack.push({ kind: "font-face", depth: 0 });
      } else if (/^@(?:-webkit-|-moz-)?keyframes\b/i.test(hdr)) {
        stack.push({ kind: "keyframes", depth: 0 });
      } else if (/^@/.test(hdr)) {
        stack.push({ kind: "at-wrap", depth: 0 });
      } else {
        const maxD = inspectSelectorHeader(hdr, hdrStart, stack);
        stack.push({ kind: "rule", depth: maxD });
      }
      stmtStart = i + 1;
    } else if (parenDepth === 0 && ch === ";") {
      const top = stack.length > 0 ? stack[stack.length - 1] : null;
      if (!top || (top.kind !== "at-skip" && top.kind !== "font-face" && top.kind !== "keyframes")) {
        const dStart = skipHeaderWs(stmtStart);
        inspectDeclaration(cleaned.slice(dStart, i), dStart);
      }
      stmtStart = i + 1;
    } else if (parenDepth === 0 && ch === "}") {
      const top = stack.length > 0 ? stack[stack.length - 1] : null;
      if (!top || (top.kind !== "at-skip" && top.kind !== "font-face" && top.kind !== "keyframes")) {
        const dStart = skipHeaderWs(stmtStart);
        inspectDeclaration(cleaned.slice(dStart, i), dStart);
      }
      const closed = stack.pop();
      if (closed?.radiusDecls && closed.boxSizes) {
        const boxMinPx = Math.min(...closed.boxSizes);
        for (const d of closed.radiusDecls) d.boxMinPx = boxMinPx;
      }
      stmtStart = i + 1;
    }
    i++;
  }
  if (topRuleFrame?.radiusDecls && topRuleFrame.boxSizes) {
    const boxMinPx = Math.min(...topRuleFrame.boxSizes);
    for (const d of topRuleFrame.radiusDecls) d.boxMinPx = boxMinPx;
  }
}

function blankScssVarDeclsPreservingLines(src) {
  const s = String(src || "");
  const chars = s.split("");
  let i = 0;
  let quote = null;
  let pDepth = 0;
  while (i < s.length) {
    const ch = s[i];
    if (quote) {
      if (ch === "\\" && i + 1 < s.length) { i += quotedEscLen(s, i, s.length); continue; }
      if (ch === quote || ch === "\n") quote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; i++; continue; }
    if (ch === "(") { pDepth++; i++; continue; }
    if (ch === ")") { pDepth = Math.max(0, pDepth - 1); i++; continue; }
    if (
      pDepth === 0 &&
      ch === "$" &&
      (i === 0 || /[\s;{}]/.test(s[i - 1])) &&
      /^\$[a-zA-Z_][a-zA-Z0-9_-]*\s*:/.test(s.slice(i))
    ) {
      let j = i;
      let jq = null;
      let jp = 0;
      while (j < s.length) {
        const jc = s[j];
        if (jq) {
          if (jc === "\\" && j + 1 < s.length) { j += quotedEscLen(s, j, s.length); continue; }
          if (jc === jq || jc === "\n") jq = null;
          j++;
          continue;
        }
        if (jc === '"' || jc === "'") { jq = jc; j++; continue; }
        if (jc === "(") { jp++; j++; continue; }
        if (jc === ")") { jp = Math.max(0, jp - 1); j++; continue; }
        if (jp === 0 && (jc === ";" || jc === "}")) {
          if (jc === ";") j++;
          break;
        }
        j++;
      }
      maskRangePreservingLines(chars, i, j);
      i = j;
      continue;
    }
    i++;
  }
  return chars.join("");
}

const TW_ARB_COLOR_RE =
  /(?<=^|[\s"'`:!])((?:bg|text|border(?:-(?:inline-start|inline-end|block-start|block-end|top|right|bottom|left|inline|block|[trblxyse]))?|divide(?:-[xy])?|fill|stroke|(?:inset-)?ring(?:-offset)?|from|to|via|accent|outline|decoration|(?:drop-|inset-|text-)?shadow|caret|placeholder)-\[(?:[^\[\]\s]|\[[^\[\]\s]*\])+\]!?|\[(?:color|background(?:-color|-image)?|border(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?(?:-color)?|outline(?:-color)?|(?:box|text)-shadow|fill|stroke|accent-color|caret-color):(?:[^\[\]\s]|\[[^\[\]\s]*\])+\]!?)/gi;
const TW_ARB_SPACE_RE =
  /(?<=^|[\s"'`:!])(-?(?:p|px|py|pt|pr|pb|pl|ps|pe|m|mx|my|mt|mr|mb|ml|ms|me|gap|gap-x|gap-y|space-x|space-y|rounded(?:-[a-z]+)?|(?:min-|max-)?(?:w|h|size)|inset(?:-[xy])?|top|right|bottom|left|start|end)-\[-?\d+(?:\.\d+)?px\]!?|\[(?:padding|margin|gap|row-gap|column-gap|width|height|min-width|max-width|min-height|max-height|inset|top|right|bottom|left|border-radius)(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?:[\s_]*-?\d+(?:\.\d+)?px\]!?)/gi;
const TW_PRIM_COLOR_RE =
  /(?<=^|[\s"'`:!])(?:bg|text|border|ring)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-(?:50|[1-9]00|950)!?(?![a-zA-Z0-9_-])/g;
const TW_PRIM_PREFIX_HINT_RE = /(?:bg|text|border|ring)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-/;
const TW_UTIL_COUNT_RE = /(?:^|[\s"'`:/!])([a-z]+-[a-zA-Z0-9_-]+)(?=(?:\/[^\s"'`!]+)?(?:$|[\s"'`!]))/g;
const VAR_CALL_RE = /var\(\s*--([a-zA-Z0-9_-]+)/g;

// Token compliance (colorTokenRefs vs hardcodedColorHits): a var() or Tailwind v4 `-(--x)` reference counts as a colour
// token reference only where a colour literal would count as a hardcoded colour: a colour-bearing property (the shared
// COLOR_PROPERTIES list dsaf/named-color and `dsaf fix` use, plus the MUI `sx` colour shorthands) or a Tailwind colour
// utility. `padding: var(--space-2)` uses a spacing token and leaves the colour ratio alone.
const COLOR_BEARING_CSS_PROPS = new Set([...COLOR_PROPERTIES, "bg", "bgcolor", "-webkit-tap-highlight-color"]);
const TW_COLOR_UTILITY_PREFIXES = [
  "bg-", "text-", "border-", "border-t-", "border-r-", "border-b-", "border-l-", "border-x-", "border-y-", "border-s-", "border-e-",
  "divide-", "ring-", "ring-offset-", "inset-ring-", "fill-", "stroke-", "from-", "to-", "via-", "outline-", "accent-",
  "decoration-", "shadow-", "inset-shadow-", "drop-shadow-", "text-shadow-", "caret-", "placeholder-",
];
function isColorBearingCssProp(prop) {
  const p = String(prop || "").trim();
  if (!p) return false;
  const kebab = /[A-Z]/.test(p) ? p.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`).replace(/^(webkit|moz|ms)-/, "-$1-") : p;
  return COLOR_BEARING_CSS_PROPS.has(kebab.toLowerCase());
}
function twUtilityPrefixIsColor(prefix, typeHint) {
  const hint = String(typeHint || "").replace(/:$/, "").toLowerCase();
  if (hint) return hint === "color";
  return TW_COLOR_UTILITY_PREFIXES.includes(String(prefix || "").replace(/^-/, "").toLowerCase());
}
/**
 * The declaration text before a value: walks back from the end of `head` to the `;`, `{` or `}` that opens it. Balanced
 * `${...}` interpolations on the way (`border: ${w}px solid var(--c)`, `linear-gradient(${dir}, var(--a))`) are blanked
 * and crossed, and so is an unclosed `${` the value sits in (`color: ${(p) => (p.ok ? "var(--a)" : "var(--b)")}`): an
 * interpolation is part of the value. So is a balanced Svelte `{w}` / Angular `{{ w }}` expression with no `;` or `{`
 * inside when only value text follows it (`border: {w}px solid var(--c)`). Any other `}` (a rule, a function body, a
 * JSX expression) ends the look-back, so a `color:` written before it (`function f(color: string) { ... }`) never
 * names the value. `cut` is the index of the opener (-1 for none).
 */
function declarationBefore(head) {
  const out = [];
  const done = (cut) => ({ cut, decl: out.reverse().join("") });
  for (let i = head.length - 1; i >= 0; i--) {
    const c = head[i];
    if (c === "}") {
      let d = 0;
      let j = i;
      for (; j >= 0; j--) {
        if (head[j] === "}") d++;
        else if (head[j] === "{" && --d === 0) break;
      }
      if (j >= 1 && head[j - 1] === "$") {
        for (let k = j - 1; k <= i; k++) out.push(" ");
        i = j - 1;
        continue;
      }
      // A template expression inside the value (Svelte `border: {w}px solid`, Angular `{{ w }}px`): a balanced span
      // with no `;` or `{` in it, followed by value text only (no new declaration, attribute or line), is crossed.
      if (j < 0) return done(i);
      let inner = head.slice(j + 1, i);
      if (inner.length >= 2 && inner[0] === "{" && inner[inner.length - 1] === "}") inner = inner.slice(1, -1);
      if (/[;{]/.test(inner) || /[:;=<>"'`\n]/.test(out.join(""))) return done(i);
      for (let k = j; k <= i; k++) out.push(" ");
      i = j;
    } else if (c === "{") {
      if (head[i - 1] !== "$") return done(i);
      out.fill(" ");
      out.push(" ", " ");
      i--;
    } else if (c === ";") {
      return done(i);
    } else {
      out.push(c);
    }
  }
  return done(-1);
}
/**
 * Svelte `style:prop={expr}` (also `style:prop|important={...}` and `style:prop="{...}"`): the property when `head` ends
 * inside the still-open expression, for example in a string branch of `{x ?? "var(--c)"}`, else null. Quoted strings are
 * skipped while braces are counted, so `{fn({ a: 1 }) ?? "var(--c)"}` stays open and `{x} style:padding=...` does not.
 * The property must be a lowercase CSS name (`color`, `--accent`), so a TS annotation `const style:Theme = {` is not one,
 * and the directive must sit inside an open start tag: a `>` outside quotes and braces between the last `<tag` and the
 * directive (`<p>Use style:color={ ...`, a `<script>` body) means it is text, not an attribute. The expression itself may
 * span lines and hold `>` (`n > 5 ? ...`, `() => ...`), so neither stops the scan; the 240-char head is the cap.
 * Tag starts and ends are found outside quotes and braces, so `a<b` and `fn<Bar>` in an expression and `"<b>"` in a value
 * are neither. The directive is an attribute when the last tag start follows the last tag end; with a tag end and no
 * later start it is text (`<p>Use ...`, `</em> use ...`), and with neither (a start tag longer than the head) it counts.
 * An arrow `=>` and a `>` inside `[...]` (Tailwind `[&>svg]:size-4`) do not close the tag.
 */
function svelteStyleDirectiveExprProp(head) {
  let last = null;
  for (const m of head.matchAll(/(?<![\w-])style:(-{0,2}[a-z][a-z0-9-]*)(?:\|important)?\s*=\s*["']?\{/g)) last = m;
  if (!last) return null;
  // One forward pass to the directive: braces, brackets and quotes are tracked with depth clamped at 0, so a head that
  // starts mid-span degrades gracefully (an unmatched `}` discards what came before it). At brace depth 0 outside quotes, a `<letter` is a tag start and a `>` (not `=>`,
  // not inside `[...]`) is a tag end. Quotes open only inside a tag or an expression, so an apostrophe in text does not.
  let lastStart = -1;
  let lastEnd = -1;
  let inTag = true;
  let quoteT = null;
  let depthT = 0;
  let bracketT = 0;
  for (let i = 0; i < last.index; i++) {
    const c = head[i];
    if (quoteT) {
      if (c === "\\") i++;
      else if (c === quoteT) quoteT = null;
    } else if (c === "{") depthT++;
    else if (c === "}" && depthT > 0) depthT--;
    else if (c === "}") {
      // An unmatched `}`: the head started inside an expression, so tag starts and ends seen so far are not markup.
      lastStart = -1;
      lastEnd = -1;
      inTag = true;
    } else if (depthT > 0) {
      if (c === '"' || c === "'" || c === "`") quoteT = c;
    } else if (c === "<" && /[A-Za-z]/.test(head[i + 1] || "")) {
      lastStart = i;
      inTag = true;
      bracketT = 0;
    } else if (!inTag) continue;
    else if (c === '"' || c === "'") quoteT = c;
    else if (c === "[") bracketT++;
    else if (c === "]") bracketT = Math.max(0, bracketT - 1);
    else if (c === ">" && bracketT === 0 && head[i - 1] !== "=") {
      lastEnd = i;
      inTag = false;
    }
  }
  if (!quoteT && lastEnd > lastStart) return null;
  let depth = 1;
  let quote = null;
  for (let i = last.index + last[0].length; i < head.length; i++) {
    const c = head[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return null;
  }
  return last[1];
}
/** The CSS property (or Tailwind utility) that owns the value starting at `idx`, judged from the text before it. */
function valueAtIsColorBearing(surface, idx) {
  const head = String(surface || "").slice(Math.max(0, idx - 240), idx);
  const twArb = /(?:^|[\s"'`:!])(-?[a-z][a-z0-9-]*-)\[([a-z-]+:)?[^[\]\s"'`]*$/i.exec(head);
  if (twArb) return twUtilityPrefixIsColor(twArb[1], twArb[2]);
  const twProp = /\[([a-z-]+):[^[\]\s"'`]*$/i.exec(head);
  if (twProp) return isColorBearingCssProp(twProp[1]);
  const svelteDir = /(?<![\w-])style:([\w-]+)(?:\|important)?\s*=\s*["'{]?[^"'{}=]*$/.exec(head);
  if (svelteDir) return isColorBearingCssProp(svelteDir[1]);
  const svelteExprProp = svelteStyleDirectiveExprProp(head);
  if (svelteExprProp !== null) return isColorBearingCssProp(svelteExprProp);
  const { cut, decl } = declarationBefore(head);
  let prop = null;
  // A ternary's branch before `:` (`color: ok ? primary : "var(--b)"`) is not a property: `? ... :` spans are dropped.
  // Only a ternary `?` counts: optional chaining `?.` and nullish `??` are blanked first (also inside a branch,
  // `ok ? theme?.c : ...`), a `?` inside a quoted string (`url(a.png?v=1)`) is masked, and the span never crosses a `,`
  // into the next declaration (`width: a?.w, color: ...`). Innermost spans go first and repeat until none is left, so
  // a nested ternary (`a ? b ? c : d : e`) is dropped whole.
  let masked = decl
    .replace(/(["'`])(?:(?!\1)[^\\\n]|\\.)*\1/g, (s) => s[0] + " ".repeat(s.length - 2) + s[0])
    .replace(/\?\?|\?\.(?!\d)/g, "  ");
  let declNoTernary = decl;
  for (let m = /\?[^?:;{},]*:/.exec(masked); m; m = /\?[^?:;{},]*:/.exec(masked)) {
    const blank = " ".repeat(m[0].length);
    masked = masked.slice(0, m.index) + blank + masked.slice(m.index + m[0].length);
    declNoTernary = declNoTernary.slice(0, m.index) + blank + declNoTernary.slice(m.index + m[0].length);
  }
  for (const m of declNoTernary.matchAll(/(?<![\w$-])["']?(-?[A-Za-z][\w-]*)["']?\s*:(?![:/])/g)) prop = m[1];
  // A template expression in value position (Svelte `color: {ok ? 'var(--a)' : 'var(--b)'}`): the property precedes the brace.
  if (prop === null && cut >= 0 && head[cut] === "{") prop = /(?<![\w$-])(-?[A-Za-z][\w-]*)\s*:\s*$/.exec(head.slice(0, cut))?.[1] ?? null;
  return isColorBearingCssProp(prop);
}
/** Tailwind v4 `bg-(--x)` / `text-(color:--x)`: colour utility, or a colour type hint. */
function twVarCallIsColor(matchText) {
  const m = /^(-?[a-z][a-z0-9-]*-)\((?:([a-z-]+):)?/i.exec(String(matchText || ""));
  return Boolean(m) && twUtilityPrefixIsColor(m[1], m[2]);
}
// A CSS-in-JS interpolation that reads the theme or a token object (`${({ theme }) => theme.colors.fg}`, `${tokens.color.x}`).
const THEME_TOKEN_EXPR_RE = /(?<![\w$])(?:theme|themeGet|tokens?|vars|colors|palette)(?![\w$])/;

// dsaf/semantic-orphan-var: consumers outside the audited code files.
// 1. Plain script modules (.ts/.js, never audited themselves): `var(--x)` in CSS-in-a-string, Tailwind v4 `w-(--x)`,
//    and a string argument to a reader (`getPropertyValue("--x")`, `getColor("--x", ...)`). An object key that only SETS
//    a variable (`'--x': 'red'`) is not a read. Tool config files (`*.config.js`) are left to tailwindConfigVarUses.
// 2. Names built at runtime: a template or concatenation with a literal prefix (`var(--pill-height-${size})`,
//    `"--color-" + name`) consumes every defined `--pill-height-*`; a helper whose template starts the name with a
//    parameter (`var(--${prefix}-${size})`) consumes `--<literal>-*` for each kebab literal passed to it
//    (`getSize(size, 'pill-height')`). A defined variable that no prefix covers stays an orphan.
// `--` after a word character is a BEM modifier (`Button--color-${c}`), not a custom property name.
const DYN_TEMPLATE_PREFIX_RE = /(?<![\w-])--([a-zA-Z_][a-zA-Z0-9_-]*-)\$\{/g;
const DYN_CONCAT_PREFIX_RE = /["'`](?:var\(\s*)?--([a-zA-Z_][a-zA-Z0-9_-]*-)["'`]\s*\+/g;
const DYN_HELPER_TEMPLATE_RE = /(?<![\w-])--\$\{\s*[A-Za-z_$][\w$]*\s*\}-/g;
const SCRIPT_READER_CALL_RE = /\b(?:get|read|use)[A-Za-z0-9_$]*\(\s*["'`]--([a-zA-Z0-9_-]+)["'`]/g;
const TOOL_CONFIG_FILE_RE = /(?:^|[\\/])[^\\/]*\.config\.[a-z]+$/i;
function enclosingFunctionName(text, idx) {
  const before = text.slice(Math.max(0, idx - 800), idx);
  let name = null;
  for (const m of before.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)\s*[(<]|\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:function\b|\(|[A-Za-z_$][\w$]*\s*=>)/g)) {
    name = m[1] || m[2];
  }
  return name;
}
function markRuntimeCssVarConsumers({ definedVars, usedVars, codeFiles, scriptFiles, readText }) {
  const unread = [...definedVars].filter((v) => !usedVars.has(v));
  if (unread.length === 0) return;
  const prefixes = new Set();
  const helpers = new Set();
  // Keep file metadata instead of full file contents in RAM unless dynamic helper resolution needs a pass 2.
  const scannedFiles = [];
  for (const file of [...codeFiles, ...scriptFiles]) {
    const isScript = SCRIPT_CONSUMER_EXT_RE.test(file.toLowerCase());
    if (isScript && TOOL_CONFIG_FILE_RE.test(file)) continue;
    let raw;
    try {
      raw = readText(file, 2_000_000);
    } catch {
      continue;
    }
    if (typeof raw !== "string") continue;
    if (raw.length > 100_000 && raw.split("\n").length < 5) continue; // minified bundle
    const allowJsx = /\.[jt]sx$/i.test(file);
    scannedFiles.push({ file, allowJsx });
    if (!raw.includes("--")) continue;
    const text = stripCommentsPreservingLines(raw, { filePath: file, allowJsx });
    if (isScript) {
      for (const re of [VAR_CALL_RE, TW_VAR_CALL_RE, GET_SET_PROP_VAR_RE, SCRIPT_READER_CALL_RE]) {
        for (const m of text.matchAll(re)) {
          const name = `--${m[1]}`;
          if (!isFrameworkInternalVar(name)) usedVars.add(name);
        }
      }
    }
    if (!/-\$\{|-["'`]\s*\+/.test(text)) continue;
    for (const re of [DYN_TEMPLATE_PREFIX_RE, DYN_CONCAT_PREFIX_RE]) for (const m of text.matchAll(re)) prefixes.add(m[1]);
    for (const m of text.matchAll(DYN_HELPER_TEMPLATE_RE)) {
      const fn = enclosingFunctionName(text, m.index);
      if (fn) helpers.add(fn);
    }
  }
  if (helpers.size > 0) {
    const helperList = [...helpers];
    const callRe = new RegExp(`\\b(?:${helperList.map((h) => h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\s*\\(`, "g");
    for (const { file, allowJsx } of scannedFiles) {
      let raw;
      try {
        raw = readText(file, 2_000_000);
      } catch {
        continue;
      }
      if (typeof raw !== "string" || !helperList.some((h) => raw.includes(h))) continue;
      const text = raw.includes("--") || raw.includes("/*") || raw.includes("//") || raw.includes("<!--")
        ? stripCommentsPreservingLines(raw, { filePath: file, allowJsx })
        : raw;
      for (const m of text.matchAll(callRe)) {
        // the argument list up to the balancing parenthesis (bounded)
        let depth = 0;
        let end = -1;
        for (let k = m.index + m[0].length - 1; k < Math.min(text.length, m.index + 400); k++) {
          if (text[k] === "(") depth++;
          else if (text[k] === ")" && --depth === 0) {
            end = k;
            break;
          }
        }
        if (end === -1) continue;
        for (const lm of text.slice(m.index + m[0].length, end).matchAll(/["'`]([a-z][a-z0-9]*(?:-[a-z0-9]+)*)["'`]/g)) prefixes.add(`${lm[1]}-`);
      }
    }
  }
  const usable = [...prefixes].filter((p) => p.length >= 3);
  if (usable.length === 0) return;
  for (const name of unread) {
    if (usable.some((p) => name.startsWith(`--${p}`) && name.length > p.length + 2)) usedVars.add(name);
  }
}

const TW_VAR_CALL_RE = /(?<=^|[\s"'`:!])-?[a-z][a-z0-9-]*-\((?:[a-z-]+:)?--([a-zA-Z0-9_-]+)\)/g;
const GET_SET_PROP_VAR_RE = /\b(?:getPropertyValue|setProperty)\(\s*["']--([a-zA-Z0-9_-]+)["']/g;
const PRIMITIVE_VAR_NAME_RE = /^--(gray|slate|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|palette|raw)-?\d+/i;
const CSS_PROP_DEF_RE = /(?<![a-zA-Z0-9_.&-])--([a-zA-Z0-9_-]+)\s*:(?!:)/g;
const IMPORTANT_OVERRIDE_RE = /!\s*important\b/gi;
const IMPORTANT_HINT_RE = /!\s*important\b/i;
const PX_OR_AT_QUERY_HINT_RE = /(?:px|rem)\b|@(?:container|supports)\b/i;
const STYLE_TAG_HINT_RE = /<style\b|dangerouslySetInnerHTML/i;
const INLINE_STYLE_ATTR_HINT_RE = /(?:style|css|sx)\s*[=:]/i;
const SVG_HINT_RE = /<(?:svg|path|circle|rect|line|polygon|polyline|ellipse|defs|linearGradient|stop)(?=\s|\/?>)/i;
const AT_STYLE_QUERY_HINT_RE = /@(?:import|charset|namespace|container|supports)\b/i;
const CSS_COLOR_FN_HINT_RE = /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color(?:-mix)?|light-dark)\s*\(/i;
const SWATCH_HINT_RE = /(?:SWATCH|PALETTE|THEME_COLOR|PRESET_COLOR|COLOR_MAP|COLOR_PRESET|BRAND_PALETTE)/i;
const CSS_IN_JS_HINT_RE = /\b(?:styled|css|createGlobalStyle|keyframes)\b/;
const TOKEN_BLOCK_HEADER_HINT_RE = /@(?:theme|property)\b|:(?:root|host)\b|\[data-(?:uxs-)?theme\b|\.(?:dark|light)\b/i;

function isHardcodedTwArbitraryColor(tok) {
  if (isTokenizedTwArbitraryColor(tok)) return false;
  const innerBracket = sharedExtractTwArbitraryBracket(tok);
  if (!innerBracket) return false;
  const rawInner = innerBracket
    .replace(
      /^(?:color|background(?:-color|-image)?|border(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?(?:-color)?|outline(?:-color)?|(?:box|text)-shadow|fill|stroke|accent-color|caret-color|shadow|image|length):/i,
      ""
    )
    .trim();
  if (!rawInner) return false;
  const noUrl = maskCssUrlsPreservingLines(rawInner);
  const norm = noUrl.replace(/--[a-zA-Z0-9_-]+|_/g, (m) => (m === "_" ? " " : m));
  if (/(?<![&\\#.])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-fA-F_-])/.test(norm)) {
    return true;
  }
  if (findHardcodedColorFunctions(norm).some((fn) => !isTokenizedColorFn(fn.text))) {
    return true;
  }
  for (const ldm of norm.matchAll(/\blight-dark\s*\(/gi)) {
    if (ldm.index > 0 && /[a-zA-Z0-9_-]/.test(norm[ldm.index - 1])) continue;
    const closeLd = findBalancedCssParenEnd(norm, ldm.index + ldm[0].length - 1);
    if (closeLd !== -1 && !isTokenizedColorFn(norm.slice(ldm.index, closeLd + 1))) {
      return true;
    }
  }
  return false;
}

const TW_HASH_VARIANT_SCAN_LOADED = true;

/**
 * C5 worker entry (worker-pool.mjs) for scanTarget's per-file drift loop. `boundedRead` mirrors the audit pipeline's
 * readText (a file over the byte limit, or one that cannot be read, is skipped); without it files are read like
 * scanTarget's own default.
 */
// B7(c) dsaf/tailwind-theme-contract: Tailwind v4 theme-namespace contract, checked against the utilities really used.
// Runs after the scan, only when the sources hold an `@theme` block. Two triggers (both need the class to be found
// in comment-free source, not defined as a CSS class / `@utility`, and no `@plugin` / `@config` / outside `@import`):
//   misplaced  `--x` in a plain `@theme` block (not inline / reference), never read through var(), with a colour or
//              length value, while a utility `<prefix>-x` is used and no other theme variable ends in `-x`
//              (`--gap` + `gap-gap`, `--brand-primary` + `bg-brand-primary`, `--typography-body` + `text-body`).
//   unbacked   a spacing / radius utility used under a variant or in `@apply` (so it is a Tailwind utility for sure)
//              whose named value has no theme variable ending in `-<value>`, or whose number has no base `--spacing`
//              because the theme reset it to `initial` (`md:p-gutter`, `hover:rounded-card`, `sm:p-4` after a reset).
// ponytail: the second pass re-reads every file, but only when the first step found a candidate; move the class
// location into the per-file loop (through the C5 delta) if it ever shows up in a profile.
const TW_CONTRACT_SPACING_RE = /^((?:p|m|scroll-[pm])[xytrblse]?|gap(?:-[xy])?|space-[xy])-(.+)$/;
const TW_CONTRACT_RADIUS_RE = /^rounded(?:-(?:[trblse]|tl|tr|bl|br|ss|se|es|ee))?-(.+)$/;
const TW_CONTRACT_LENGTH_PREFIXES = ["p", "px", "py", "pt", "pr", "pb", "pl", "ps", "pe", "m", "mx", "my", "mt", "mr", "mb", "ml", "ms", "me", "gap", "gap-x", "gap-y", "space-x", "space-y", "w", "h", "size", "min-w", "max-w", "min-h", "max-h", "inset", "top", "right", "bottom", "left"].map((p) => [`${p}-`, "spacing"]).concat([["rounded-", "radius"], ["text-", "text"]]);
const TW_CONTRACT_SYNONYMS = [[/^colors-/, "color"], [/^space-/, "spacing"], [/^(?:radii|rounded)-/, "radius"], [/^(?:typography|font-size)-/, "text"]];
// Names Tailwind already gives a meaning (or that are too generic to judge): never reported.
const TW_CONTRACT_KEYWORD_RE = /^(?:\d.*|\d?x[sl]|sm|md|lg|base|none|full|auto|px|screen|fit|min|max|prose|inherit|current|transparent|black|white|center|left|right|top|bottom|start|end|wrap|nowrap|balance|pretty|ellipsis|clip|justify|fixed|local|scroll|cover|contain|repeat|reverse|inner)$/;
const TW_CONTRACT_NAMESPACE_RE = /^(?:color|font|text|tracking|leading|breakpoint|container|spacing|radius|shadow|inset-shadow|drop-shadow|text-shadow|blur|perspective|aspect|ease|animate|default|background-color|border-color|text-color|padding|margin|width|height|size|inset)-/;
const TW_CONTRACT_COLOR_VALUE_RE = /^(?:#[0-9a-f]{3,8}|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|light-dark)\()/i;
const TW_CONTRACT_MATH_VALUE_RE = /^(?:calc|clamp|min|max)\s*\(/i;

function classifyThemeVarValueKind(rawVal, cssVarDefs, seen = new Set()) {
  const v = String(rawVal || "").trim();
  if (!v) return null;
  const vm = /^var\s*\(\s*(--[a-zA-Z0-9_-]+)\s*(?:,\s*([\s\S]+))?\)$/i.exec(v);
  if (vm) {
    const target = vm[1];
    if (!seen.has(target) && cssVarDefs?.has(target)) {
      const nextSeen = new Set(seen);
      nextSeen.add(target);
      const tVals = (cssVarDefs.get(target) || []).map((x) => classifyThemeVarValueKind(x, cssVarDefs, nextSeen)).filter(Boolean);
      if (tVals.length > 0 && tVals.every((k) => k === tVals[0])) return tVals[0];
    }
    if (vm[2]) return classifyThemeVarValueKind(vm[2], cssVarDefs, seen);
    return null;
  }
  if (TW_CONTRACT_COLOR_VALUE_RE.test(v) || hasOwn(CSS_NAMED_COLORS, v.toLowerCase())) return "color";
  if (v === "0" || CSS_LENGTH_RE.test(v) || TW_CONTRACT_MATH_VALUE_RE.test(v)) return "length";
  return null;
}

function findTailwindThemeContractGaps({ themeVars, themeFacts, usedVars, seenUtilityClasses, cssVarDefs, varDefLocations, files, readText, relOf, colorPrefixes }) {
  // Every dash suffix of every theme variable: `--background-color-brand` backs `brand` as much as `--color-brand` does.
  const backers = new Map();
  for (const tv of themeVars) {
    for (let i = tv.indexOf("-", 2); i !== -1; i = tv.indexOf("-", i + 1)) {
      const suffix = tv.slice(i + 1);
      if (!backers.has(suffix)) backers.set(suffix, tv);
      else if (backers.get(suffix) !== tv) backers.set(suffix, "");
    }
  }
  const backedByOther = (slug, self) => backers.has(slug) && backers.get(slug) !== self;
  const noBaseSpacing = ["reset:--*", "reset:--spacing-*", "reset:--spacing"].some((f) => themeFacts.has(f)) && !themeFacts.has("set:--spacing");

  // Step 1 (sets only): class name -> why it would generate nothing.
  const cands = new Map();
  for (const tv of [...themeVars].sort()) {
    const x = tv.slice(2);
    if (usedVars.has(tv) || themeFacts.has(`soft:${tv}`) || TW_CONTRACT_NAMESPACE_RE.test(x) || x === "spacing") continue;
    const values = cssVarDefs.get(tv) || [];
    const kinds = values.map((v) => classifyThemeVarValueKind(v, cssVarDefs));
    const kind = values.length > 0 && kinds[0] && kinds.every((k) => k === kinds[0]) ? kinds[0] : null;
    if (!kind) continue;
    const synonym = TW_CONTRACT_SYNONYMS.find(([re]) => re.test(x));
    const slugs = synonym ? [[x, null], [x.replace(synonym[0], ""), synonym[1]]] : [[x, null]];
    const prefixes = kind === "color" ? colorPrefixes.map((p) => [p, "color"]) : TW_CONTRACT_LENGTH_PREFIXES;
    for (const [slug, onlyNs] of slugs) {
      if (TW_CONTRACT_KEYWORD_RE.test(slug) || backedByOther(slug, tv)) continue;
      for (const [prefix, ns] of prefixes) {
        const cls = prefix + slug;
        if ((onlyNs && onlyNs !== ns) || !seenUtilityClasses.has(cls) || cands.has(cls)) continue;
        cands.set(cls, { tv, fix: `--${ns}-${slug}` });
      }
    }
  }
  for (const cls of [...seenUtilityClasses].sort()) {
    if (cands.has(cls)) continue;
    const sp = TW_CONTRACT_SPACING_RE.exec(cls);
    const value = sp ? sp[2] : TW_CONTRACT_RADIUS_RE.exec(cls)?.[1];
    if (!value || backers.has(value) || (!sp && /^(?:[trblse]|tl|tr|bl|br|ss|se|es|ee)$/.test(value))) continue;
    if (sp && /^\d+$/.test(value)) {
      if (noBaseSpacing) cands.set(cls, { why: `\`@theme\` resets \`--spacing\` to \`initial\` and declares no \`--spacing-${value}\`` });
    } else if (/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(value) && !TW_CONTRACT_KEYWORD_RE.test(value)) {
      cands.set(cls, { why: `\`@theme\` declares no \`--${sp ? "spacing" : "radius"}-${value}\`` });
    }
  }
  if (cands.size === 0) return [];

  // Step 2: locate the candidates and collect the reasons to stay silent.
  const alt = [...cands.keys()].map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const quickRe = new RegExp(alt);
  const useRe = new RegExp(`(?<![\\w./-])(!?-?(${alt}))(?=!?(?:[\\s"'\`;\\}]|$))`, "g");
  const defRe = new RegExp(`\\.(${alt})(?![\\w-])`, "g");
  const fileSet = new Set(files);
  const defined = new Set();
  const uses = new Map(); // class -> [{ file, line, shown, sure }]
  const twContractStyleFileRe = /\.(?:css|scss|sass|less|pcss|postcss|styl)$/i;
  for (const cf of files) {
    const raw = readText(cf, 5_000_000);
    if (typeof raw !== "string") continue;
    const lower = cf.toLowerCase();
    const isStyleSheet = twContractStyleFileRe.test(lower);
    const markupOpts = isStyleSheet ? null : markupFileOptions(cf);
    const hasCssRegion = isStyleSheet || (markupOpts.isMarkupSfc && /<style\b/i.test(raw));
    const hasCssSignal = hasCssRegion && (/@(?:plugin|config|utility)\b|@import\b/i.test(raw) || quickRe.test(raw));
    const hasUseSignal = quickRe.test(raw);
    if (!hasCssSignal && !hasUseSignal) continue;
    let commentStripped = null;
    const getCommentStripped = () => {
      if (commentStripped !== null) return commentStripped;
      commentStripped = stripCommentsPreservingLines(
        readSource(raw, cf).rendered,
        isStyleSheet ? { filePath: cf, allowJsx: false, isCssOnly: true } : markupOpts
      );
      return commentStripped;
    };
    if (hasCssSignal) {
      const stripped = getCommentStripped();
      const styleRegions = isStyleSheet
        ? [stripped]
        : extractRealStyleBlocks(stripped, null, markupOpts)
            .filter((blk) => !blk.isJsxStyle && !blk.isDangerousHtml)
            .map((blk) => {
              const inner = cleanStyleBlockTextPreservingLines(blk.text, false);
              return blk.isScss
                ? stripCommentsPreservingLines(inner, { filePath: "style.scss", allowJsx: false, isCssOnly: true })
                : stripRawCssCommentsPreservingLines(inner);
            });
      for (const seg of styleRegions) {
        const maskedStyle = maskCssQuotedStringsPreservingLines(seg);
        const maskedNoUrl = maskCssUrlsPreservingLines(maskedStyle);
        if (/@(?:plugin|config)\b/.test(maskedNoUrl)) return [];
        if (maskedStyle.includes("@import") || /@import\b/i.test(maskedStyle)) {
          for (const m of maskedStyle.matchAll(/(?<![a-zA-Z0-9_-])@import\b/gi)) {
            const imp = /^@import\s+(?:url\(\s*(?:(["'])([^"'\r\n]+)\1|([^)\s"'\r\n]+))\s*\)|(["'])([^"'\r\n]+)\4)/i.exec(
              seg.slice(m.index)
            );
            if (!imp) continue;
            const spec = imp[2] ?? imp[3] ?? imp[5];
            if (!spec || /^(?:tailwindcss(?:\/|$)|tw-animate-css$|@fontsource|(?:https?:)?\/\/)/.test(spec)) continue;
            if (!fileSet.has(resolve(dirname(cf), spec)) && !fileSet.has(resolve(dirname(cf), `${spec}.css`))) return [];
          }
        }
        if (maskedNoUrl.includes("@utility")) {
          for (const m of maskedNoUrl.matchAll(/@utility\s+([a-zA-Z0-9_-]+)(-\*)?/g)) {
            for (const cls of cands.keys()) if (cls === m[1] || (m[2] && cls.startsWith(`${m[1]}-`))) defined.add(cls);
          }
        }
        if (quickRe.test(maskedNoUrl)) {
          for (const m of maskedNoUrl.matchAll(defRe)) defined.add(m[1]);
        }
      }
    }
    if (!hasUseSignal) continue;
    const text = getCommentStripped();
    const fileHasApply = text.includes("@apply");
    let applyScanPos = 0;
    let inApplyStmt = false;
    const isApplyActiveAt = (targetP) => {
      if (!fileHasApply) return false;
      if (targetP < applyScanPos) {
        const prevSep = Math.max(text.lastIndexOf(";", targetP), text.lastIndexOf("{", targetP), text.lastIndexOf("}", targetP));
        return /(?:^|[^A-Za-z0-9_-])@apply(?![A-Za-z0-9_-])/.test(text.slice(prevSep + 1, targetP));
      }
      while (applyScanPos < targetP) {
        const ch = text[applyScanPos];
        if (ch === ";" || ch === "{" || ch === "}") {
          inApplyStmt = false;
        } else if (
          ch === "@" &&
          text.startsWith("@apply", applyScanPos) &&
          (applyScanPos === 0 || !/[A-Za-z0-9_-]/.test(text[applyScanPos - 1])) &&
          (applyScanPos + 6 >= text.length || !/[A-Za-z0-9_-]/.test(text[applyScanPos + 6]))
        ) {
          inApplyStmt = true;
          applyScanPos += 6;
          continue;
        }
        applyScanPos++;
      }
      return inApplyStmt;
    };
    for (const m of text.matchAll(useRe)) {
      let p = m.index;
      const minP = Math.max(0, m.index - 256);
      while (p > minP && text[p - 1] === ":") {
        let q = p - 1;
        while (q > minP && /[\w@[\]().=*&>-]/.test(text[q - 1])) q--;
        if (q === p - 1) break;
        p = q;
      }
      if (p > 0 && /[\w./-]/.test(text[p - 1])) continue;
      const prefix = text.slice(p, m.index);
      const shown = text.slice(p, m.index + m[0].length);
      const sure = prefix !== "" || isApplyActiveAt(p);
      if (!uses.has(m[2])) uses.set(m[2], []);
      uses.get(m[2]).push({ file: relOf(cf), ...offsetToLineAndColumn(text, p), shown, sure });
    }
  }

  const out = [];
  const reportedVars = new Set();
  const reportedUses = new Set();
  for (const [cls, c] of cands) {
    if (defined.has(cls)) continue;
    const found = uses.get(cls) || [];
    if (c.tv) {
      const loc = varDefLocations.get(c.tv);
      if (found.length === 0 || !loc || reportedVars.has(c.tv)) continue;
      reportedVars.add(c.tv);
      out.push({ file: loc.file, line: loc.line, column: loc.column, message: `Theme variable \`${c.tv}\` is outside a Tailwind v4 namespace, so the utility \`${cls}\` used in the sources generates no CSS; declare it as \`${c.fix}\`.` });
    } else {
      for (const u of found) {
        if (!u.sure || reportedUses.has(`${u.file}\0${cls}`)) continue;
        reportedUses.add(`${u.file}\0${cls}`);
        out.push({ file: u.file, line: u.line, column: u.column, message: `Tailwind utility \`${u.shown}\` generates no CSS: ${c.why}.` });
      }
    }
  }
  return out;
}

export function scanTargetFilesWorker({ targetPath, scope, files, next, boundedRead, maxFileBytes, lockedMaxFileSizeUnset, customRulesConfig, externalVarPrefixes: prefixes }) {
  // The project's custom rules decide which declarations the census collects (declarationPropertyFilter), so the worker
  // compiles them from the plain-JSON config the caller passed.
  if (customRulesConfig) syncCustomRules(customRulesConfig);
  const readText = (absPath, maxBytes) => {
    try {
      const fst = statSync(absPath);
      if (!fst.isFile() || (maxBytes > 0 && fst.size > maxBytes)) return null;
      const decoded = decodeSourceBytes(readFileSync(absPath));
      return typeof decoded === "string" ? decoded.replace(/^\uFEFF/, "") : null;
    } catch {
      return null;
    }
  };
  return scanTarget(targetPath, {
    scope: scope || undefined,
    __c5Part: { files, next },
    ...(maxFileBytes !== undefined ? { maxFileBytes } : {}),
    config: { externalVarPrefixes: prefixes, ...(lockedMaxFileSizeUnset ? { locked: ["maxFileSize"] } : {}) },
    ...(boundedRead ? { readText } : {}),
  });
}

export function scanTarget(targetPath, options = {}) {
  externalVarPrefixes = Array.isArray(options.config?.externalVarPrefixes) ? options.config.externalVarPrefixes : [];
  if (!options.__c5Part) syncCustomRules(options.config); // project custom rules join the declaration surface
  const cleanScope = options.scope ? String(options.scope).trim() : "";
  const targetRoot = resolve(targetPath);
  if (!existsSync(targetRoot)) throw new Error(`Path not found: ${targetRoot}`);
  // C5: set only inside a `--jobs` worker (scanTargetFilesWorker): run the per-file drift loop on files pulled from
  // the shared cursor and return one delta per file; discovery, DTCG and every whole-repo step stay with the caller.
  const c5Part = options.__c5Part || null;
  const rawEnvMaxBytes = String(process.env.DSAF_MAX_FILE_BYTES ?? "").trim();
  const envMaxCodeBytes = rawEnvMaxBytes !== "" ? Number(rawEnvMaxBytes) : NaN;
  const hasOptMaxBytes = options.maxFileBytes !== undefined && options.maxFileBytes !== null;
  const hasCfgMaxBytes = options.config?.maxFileSize !== undefined && options.config?.maxFileSize !== null;
  const maxSizeLockedUnset = Boolean(options.config?.locked?.includes("maxFileSize")) && !hasCfgMaxBytes;
  const rawMaxCodeBytes = hasOptMaxBytes
    ? options.maxFileBytes
    : hasCfgMaxBytes
    ? options.config.maxFileSize
    : !maxSizeLockedUnset && Number.isFinite(envMaxCodeBytes) && envMaxCodeBytes >= 0
    ? envMaxCodeBytes
    : 0;
  const explicitUnlimited = hasOptMaxBytes
    ? options.maxFileBytes === 0
    : hasCfgMaxBytes
    ? options.config.maxFileSize === 0
    : !maxSizeLockedUnset && rawEnvMaxBytes !== "" && Number.isFinite(envMaxCodeBytes) && envMaxCodeBytes === 0;
  const effectiveMaxCodeBytes =
    typeof rawMaxCodeBytes === "number" && Number.isFinite(rawMaxCodeBytes) && rawMaxCodeBytes >= 0 ? rawMaxCodeBytes : 0;
  const readText = (absPath, maxBytes = 10_000_000) => {
    if (typeof options.readText === "function") {
      let r = options.readText(absPath, maxBytes);
      if (r !== undefined) {
        if (typeof r === "string" && (r.includes("\u0000") || r.charCodeAt(0) === 0xfffd)) {
          try {
            r = decodeSourceBytes(readFileSync(absPath));
          } catch {}
        }
        return typeof r === "string" ? r.replace(/^\uFEFF/, "") : r;
      }
    }
    if (maxBytes > 0) {
      let fst = null;
      try {
        fst = statSync(absPath);
      } catch {
        fst = null;
      }
      if (fst && (!fst.isFile() || fst.size > maxBytes)) return null;
    }
    const decoded = decodeSourceBytes(readFileSync(absPath));
    return typeof decoded === "string" ? decoded.replace(/^\uFEFF/, "") : null;
  };
  const readCodeText = (absPath) => {
    const limit = effectiveMaxCodeBytes > 0 ? effectiveMaxCodeBytes : explicitUnlimited ? 0 : 10_000_000;
    const raw = readText(absPath, limit);
    if (typeof raw !== "string") return null;
    if (effectiveMaxCodeBytes > 0 && Buffer.byteLength(raw, "utf8") > effectiveMaxCodeBytes) return null;
    return raw;
  };
  let resolved = targetRoot;
  if (cleanScope) {
    if (!statSync(targetRoot).isDirectory()) {
      throw new Error(`Target must be a directory when --scope is specified: ${targetRoot}`);
    }
    const scopedAbs = resolve(targetRoot, cleanScope);
    if (!existsSync(scopedAbs)) throw new Error(`Path not found: ${scopedAbs}`);
    const ciScope = process.platform === "darwin" || process.platform === "win32";
    const realRoot = (realpathSync.native || realpathSync)(targetRoot);
    const realScoped = (realpathSync.native || realpathSync)(scopedAbs);
    const relScope = relative(ciScope ? realRoot.toLowerCase() : realRoot, ciScope ? realScoped.toLowerCase() : realScoped);
    if (relScope === ".." || relScope.startsWith(`..${sep}`) || isAbsolute(relScope)) {
      throw new Error(`Audit --scope escapes target root: ${cleanScope}`);
    }
    resolved = scopedAbs;
  }
  const st = statSync(resolved);

  const tokenJsonEntries = [];
  const tokenJsonFiles = [];
  const codeFiles = [];
  // dsaf/semantic-orphan-var: plain script modules (.ts/.js), read only for custom-property consumers, never audited.
  const scriptConsumerFiles = [];
  const demoFilesSkipped = [];
  const invalidTokenFiles = [];
  const describeUnreadableTokenReason = (absPath, maxBytes) => {
    try {
      const fst = statSync(absPath);
      if (!fst.isFile()) return "unreadable (not a regular file)";
      if (fst.size > maxBytes) return `unreadable (exceeds ${maxBytes} byte limit)`;
      if (decodeSourceBytes(readFileSync(absPath)) === null) return "binary-content (non-text NUL bytes)";
      return "unreadable (text decode failed)";
    } catch (readErr) {
      return `unreadable (${readErr?.code || String(readErr?.message || readErr).slice(0, 80)})`;
    }
  };
  const ciFsGlobal = process.platform === "darwin" || process.platform === "win32";
  const safeReal = (p) => {
    try {
      return (realpathSync.native || realpathSync)(p);
    } catch {
      return null;
    }
  };
  const canonClosestPath = (p) => {
    let cur = resolve(p);
    const tail = [];
    while (!existsSync(cur)) {
      const par = dirname(cur);
      if (par === cur) return cur;
      tail.unshift(basename(cur));
      cur = par;
    }
    const r = safeReal(cur) || cur;
    return tail.length ? join(r, ...tail) : r;
  };
  const canonParentPath = (p) => {
    const abs = resolve(p);
    const d = safeReal(dirname(abs));
    return d ? join(d, basename(abs)) : abs;
  };
  const cfgIgnorePred = options.config?.ignores?.length ? ignoreMatcher(options.config) : null;
  const cfgBaseDir = options.config?.path ? dirname(options.config.path) : st.isFile() ? dirname(targetRoot) : targetRoot;
  const cfgBaseDirReal = canonClosestPath(cfgBaseDir);
  const isConfigIgnoredAbs = (absPath) => {
    if (!cfgIgnorePred || !absPath) return false;
    const relCfg = slashPath(relative(cfgBaseDir, absPath));
    if (relCfg && relCfg !== ".." && !relCfg.startsWith("../") && !isAbsolute(relCfg) && cfgIgnorePred(relCfg)) {
      return true;
    }
    const relReal = slashPath(relative(cfgBaseDirReal, canonParentPath(absPath)));
    return Boolean(relReal && relReal !== ".." && !relReal.startsWith("../") && !isAbsolute(relReal) && cfgIgnorePred(relReal));
  };
  const normKey = (p) => (ciFsGlobal ? p.toLowerCase() : p);
  // Files and directories of the target that the scan does not read, for `leftOut` in the report: a baseline comparison
  // must not take their findings for fixed.
  const leftOut = new Set();

  const collectFromDir = (scanBase, { jsonOnly = false } = {}) => {
    const foundTokens = [];
    const foundCode = [];
    const foundScripts = [];
    const foundDemoSkipped = [];
    const rootReal = safeReal(scanBase) || scanBase;
    const isInsideRoot = (candidateReal) => {
      if (!candidateReal) return false;
      const relPath = relative(ciFsGlobal ? rootReal.toLowerCase() : rootReal, ciFsGlobal ? candidateReal.toLowerCase() : candidateReal);
      return relPath === "" || (!(relPath === ".." || relPath.startsWith(`..${sep}`)) && !isAbsolute(relPath));
    };
    const exclusionClass = defaultExclusions(scanBase, { config: options.config });
    const isExcludedTokenRel = (relPath, isDirEntry = false, countDemoSkip = false) => {
      const cls = exclusionClass(relPath, isDirEntry);
      if (cls !== "demo") return cls !== "";
      // Demo directories are walked, and their files counted, so the report can name them.
      if (isDirEntry || options.includeDemos) return false;
      if (countDemoSkip) foundDemoSkipped.push(slashPath(String(relPath)));
      return true;
    };
    const visitedNormalDirs = new Set();
    const visitedDemoDirs = new Set();
    const visitedFiles = new Set();
    const classifyScannedFile = (full, entryName, rel) => {
      if (isDsafGeneratedFile(full)) return; // DSAF's own report or artifact: never a token source
      const lower = entryName.toLowerCase();
      if (lower.endsWith(".json")) {
        const isHardAuthTokenJson =
          /(?:^|[/_.-])(?:auth|oauth|oa|jwt|csrf|session|access|refresh|api|secret|bearer|snooze|reset|verify|invite)[/_.-]?tokens?(?:[._-][^/]*)?\.json$/i.test(
            rel
          ) ||
          /(?:^|[._-])(?:auth|oauth|oa|jwt|csrf|session|access|refresh|api|secret|bearer|snooze|reset|verify|invite)(?:$|[._-]).*tokens?(?:[._-][^/]*)?\.json$/i.test(
            lower
          ) ||
          /(?:^|\/)(?:auth|oauth|oa|jwt|csrf|session|access|refresh|api|secret|bearer)\/.+\.json$/i.test(rel);
        const isSoftAuthWordJson =
          /(?:^|[._-])(?:auth|csrf|jwt|oauth|oa|session|refresh|access|api|secret|bearer|snooze|reset|verify|invite)(?:$|[._-])/.test(lower);
        const isTokenRootDir = /^(?:tokens|design-tokens)$/i.test(basename(scanBase));
        const isInCanonicalTokensDir = isTokenRootDir || /(^|\/)(?:tokens|design-tokens)\/(?:.+\/)?[^/]+\.json$/i.test(rel);
        if (
          (/\.tokens\.json$/.test(lower) ||
            /(?:^|[._-])tokens?(?:[._-][^/]*)?\.json$/.test(lower) ||
            isInCanonicalTokensDir) &&
          !isHardAuthTokenJson &&
          (!isSoftAuthWordJson || isInCanonicalTokensDir) &&
          !/(?:^|\/)(?:package|tsconfig[^/]*|.*schema.*|meta)\.json$/i.test(lower)
        ) {
          try {
            const rawJsonText = readText(full, 2_000_000);
            if (typeof rawJsonText === "string") {
              const cleanJsonText = rawJsonText.replace(/^\uFEFF/, "");
              const ev = hasDesignTokenEvidence(cleanJsonText);
              if (isSoftAuthWordJson ? ev.dtcg : ev.valid) foundTokens.push({ path: full, relForMode: rel });
              else {
                // A4: a token-named file that does not parse is reported, not dropped as "no tokens here".
                try {
                  JSON.parse(cleanJsonText);
                } catch (parseErr) {
                  invalidTokenFiles.push({ path: rel, reason: `invalid-json (${String(parseErr.message).slice(0, 80)})` });
                }
              }
            } else {
              invalidTokenFiles.push({ path: rel, reason: describeUnreadableTokenReason(full, 2_000_000) });
            }
          } catch (readErr) {
            invalidTokenFiles.push({ path: rel, reason: `unreadable (${readErr?.code || String(readErr?.message || readErr).slice(0, 80)})` });
          }
        }
      } else if (!jsonOnly && CODE_EXTS.has(extname(lower))) {
        foundCode.push(full);
      } else if (!jsonOnly && SCRIPT_CONSUMER_EXT_RE.test(lower)) {
        foundScripts.push(full);
      }
    };
    const canUsePrecollected =
      Array.isArray(options.precollectedFiles) &&
      (scanBase === resolved ||
        options.precollectedFiles.some((entry) => {
          const rawPath = typeof entry === "string" ? entry : entry?.abs || entry?.full || entry?.rel || "";
          if (!rawPath) return false;
          const full = isAbsolute(rawPath) ? rawPath : resolve(scanBase, rawPath);
          const relFromResolved = slashPath(relative(resolved, full));
          return relFromResolved === ".." || relFromResolved.startsWith("../") || isAbsolute(relFromResolved);
        }));
    if (canUsePrecollected) {
      const symFiles = [];
      const dirRealCache = new Map();
      for (const entry of options.precollectedFiles) {
        const rawPath = typeof entry === "string" ? entry : entry?.abs || entry?.full || entry?.rel || "";
        if (!rawPath) continue;
        const full = isAbsolute(rawPath) ? rawPath : resolve(scanBase, rawPath);
        const entryName = basename(full);
        const lowerName = entryName.toLowerCase();
        const isCandJson = lowerName.endsWith(".json");
        const isCandCode = !jsonOnly && !isCandJson && (CODE_EXTS.has(extname(lowerName)) || SCRIPT_CONSUMER_EXT_RE.test(lowerName));
        if (!isCandJson && !isCandCode) continue;
        const rel = slashPath(relative(scanBase, full));
        if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) continue;
        let isSym = typeof entry === "object" && entry && typeof entry.isSym === "boolean" ? entry.isSym : null;
        if (isSym === null) {
          try {
            isSym = lstatSync(full).isSymbolicLink();
          } catch {
            isSym = false;
          }
        }
        let realFile = typeof entry === "object" && entry && typeof entry.real === "string" ? entry.real : null;
        if (!realFile) {
          if (!isSym) {
            const parentDir = dirname(full);
            let parentReal = dirRealCache.get(parentDir);
            if (parentReal === undefined) {
              parentReal = safeReal(parentDir);
              dirRealCache.set(parentDir, parentReal);
            }
            if (parentReal) realFile = join(parentReal, entryName);
          } else {
            realFile = safeReal(full);
          }
        }
        if (!isInsideRoot(realFile)) continue;
        if (isConfigIgnoredAbs(full) || isConfigIgnoredAbs(realFile)) continue;
        const realRel = slashPath(relative(rootReal, realFile));
        if (isExcludedTokenRel(rel, false, true) || isExcludedTokenRel(realRel, false, false)) {
          continue;
        }
        const fileKey = normKey(realFile);
        if (isSym) {
          symFiles.push({ full, entryName, rel, fileKey });
        } else if (!visitedFiles.has(fileKey)) {
          visitedFiles.add(fileKey);
          classifyScannedFile(full, entryName, rel);
        }
      }
      for (const sf of symFiles.sort((a, b) => a.rel.localeCompare(b.rel, "en"))) {
        if (visitedFiles.has(sf.fileKey)) continue;
        visitedFiles.add(sf.fileKey);
        classifyScannedFile(sf.full, sf.entryName, sf.rel);
      }
      return { tokenEntries: foundTokens, codeFiles: foundCode, scriptFiles: foundScripts, demoFilesSkipped: foundDemoSkipped };
    }
    const queue = [{ dir: scanBase, inDemoCtx: false }];
    const symQueue = [];
    const symFiles = [];
    while (queue.length > 0 || symQueue.length > 0) {
      const { dir, inDemoCtx } = queue.length > 0 ? queue.shift() : symQueue.shift();
      const realDir = safeReal(dir);
      if (!isInsideRoot(realDir)) continue;
      const visitKey = normKey(realDir);
      const visitedSet = inDemoCtx ? visitedDemoDirs : visitedNormalDirs;
      if (visitedSet.has(visitKey)) continue;
      visitedSet.add(visitKey);
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"));
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.name === ".git" || entry.name === "node_modules") continue;
        const full = join(dir, entry.name);
        const isSym = entry.isSymbolicLink();
        let isDir = entry.isDirectory();
        let isFile = entry.isFile();
        let resolvedEntry = null;
        if (isSym) {
          resolvedEntry = safeReal(full);
          if (!isInsideRoot(resolvedEntry)) {
            leftOut.add(slashPath(relative(scanBase, full)));
            continue;
          }
          try {
            const fst = statSync(full);
            isDir = fst.isDirectory();
            isFile = fst.isFile();
          } catch {
            continue;
          }
        }
        if (isDir) {
          const dirRel = slashPath(relative(scanBase, full));
          if (entry.name.startsWith(".") || isExcludedTokenRel(dirRel, true, false)) {
            leftOut.add(dirRel);
            continue;
          }
          const realEntryDir = resolvedEntry || safeReal(full);
          if (!isInsideRoot(realEntryDir)) continue;
          const realDirRel = slashPath(relative(rootReal, realEntryDir));
          if (isExcludedTokenRel(realDirRel, true, false)) continue;
          const dirIsDemo = !options.includeDemos && exclusionClass(dirRel, true) === "demo";
          const realDirIsDemo = !options.includeDemos && exclusionClass(realDirRel, true) === "demo";
          if (!options.includeDemos && (inDemoCtx || dirIsDemo) && isSym && !realDirIsDemo) {
            continue;
          }
          const nextItem = { dir: full, inDemoCtx: inDemoCtx || dirIsDemo || realDirIsDemo };
          if (isSym) symQueue.push(nextItem);
          else queue.push(nextItem);
          continue;
        }
        if (!isFile) continue;
        const rel = slashPath(relative(scanBase, full));
        const realFile = isSym ? resolvedEntry : join(realDir, entry.name);
        if (isSym && !isInsideRoot(realFile)) continue;
        if (isConfigIgnoredAbs(full) || isConfigIgnoredAbs(realFile)) {
          leftOut.add(rel);
          continue;
        }
        const realRel = slashPath(relative(rootReal, realFile));
        if (!options.includeDemos && inDemoCtx && isSym && exclusionClass(realRel) !== "demo") {
          continue;
        }
        if (isExcludedTokenRel(rel, false, true) || isExcludedTokenRel(realRel, false, false)) {
          leftOut.add(rel);
          continue;
        }
        const fileKey = normKey(realFile);
        if (isSym) {
          symFiles.push({ full, entryName: entry.name, rel, fileKey });
        } else if (!visitedFiles.has(fileKey)) {
          visitedFiles.add(fileKey);
          classifyScannedFile(full, entry.name, rel);
        }
      }
    }
    for (const sf of symFiles.sort((a, b) => a.rel.localeCompare(b.rel, "en"))) {
      if (visitedFiles.has(sf.fileKey)) continue;
      visitedFiles.add(sf.fileKey);
      classifyScannedFile(sf.full, sf.entryName, sf.rel);
    }
    return { tokenEntries: foundTokens, codeFiles: foundCode, scriptFiles: foundScripts, demoFilesSkipped: foundDemoSkipped };
  };

  if (c5Part) {
    // the caller discovered the files; a worker has no token JSON and no --ds-css to read
  } else if (st.isFile()) {
    if (!isConfigIgnoredAbs(resolved)) {
      if (resolved.toLowerCase().endsWith(".json")) {
        tokenJsonFiles.push(resolved);
        tokenJsonEntries.push({ path: resolved, relForMode: basename(resolved) });
      } else if (CODE_EXTS.has(extname(resolved).toLowerCase())) {
        codeFiles.push(resolved);
      }
    }
  } else {
    const primaryRes = collectFromDir(resolved, { jsonOnly: false });
    for (const item of primaryRes.tokenEntries) tokenJsonEntries.push(item);
    for (const item of primaryRes.tokenEntries.map((e) => e.path)) tokenJsonFiles.push(item);
    for (const item of primaryRes.codeFiles) codeFiles.push(item);
    for (const item of primaryRes.scriptFiles) scriptConsumerFiles.push(item);
    for (const item of primaryRes.demoFilesSkipped) demoFilesSkipped.push(item);

    const fbRootRaw = options.fallbackTokenRoot ?? (cleanScope ? targetRoot : null);
    if (cleanScope && tokenJsonFiles.length === 0 && fbRootRaw) {
      const fbRootAbs = resolve(fbRootRaw);
      if (fbRootAbs !== resolved && existsSync(fbRootAbs) && statSync(fbRootAbs).isDirectory()) {
        const isSharedFallbackRel = (relPath) => {
          const norm = slashPath(String(relPath || "")).replace(/^\.\//, "");
          if (!norm || !norm.includes("/")) return true;
          return /^(?:tokens|design-tokens|src\/(?:tokens|design-tokens)|styles\/tokens|(?:packages|libs)\/[^/]*(?:token|design[-_]?system|theme|foundation)[^/]*)\//i.test(
            norm
          );
        };
        const fbRes = collectFromDir(fbRootAbs, { jsonOnly: true });
        for (const te of fbRes.tokenEntries) {
          if (!isSharedFallbackRel(te.relForMode)) continue;
          tokenJsonEntries.push(te);
          tokenJsonFiles.push(te.path);
        }
      }
    }
  }

  // 1. Validate W3C DTCG files (preserving mode from split light.json / dark.json filenames and resolving cross-file $extends)
  const hasDtcgSyntaxHint = (node, depth = 0) => {
    if (depth > MAX_EXTENDS_DEPTH || !node || typeof node !== "object" || Array.isArray(node)) return false;
    for (const [k, v] of Object.entries(node)) {
      if (DANGEROUS_OBJ_KEYS.has(k)) continue;
      if (/^\$(?:value|type|ref|extends|extensions|deprecated|root)$/i.test(k)) return true;
      if (k.startsWith("$") || k === "extensions" || k === "value") continue;
      if (v && typeof v === "object" && !Array.isArray(v) && hasDtcgSyntaxHint(v, depth + 1)) return true;
    }
    return false;
  };
  const hasExtendsDirective = (node, depth = 0) => {
    if (depth > MAX_EXTENDS_DEPTH || !node || typeof node !== "object" || Array.isArray(node)) return false;
    if (hasOwn(node, "$extends")) return true;
    return Object.entries(node).some(([k, v]) => !k.startsWith("$") && v && typeof v === "object" && !Array.isArray(v) && hasExtendsDirective(v, depth + 1));
  };
  const parsedTokenFiles = [];
  const modeLocalPaths = { light: new Set(), dark: new Set() };
  const modeExtendsGroups = { light: new Set(), dark: new Set() };
  const pendingTokenFiles = [];
  const dtcgKeyLineByFile = new Map();
  const dtcgNameIssueList = [];
  const leafOriginByPath = new Map();
  const groupOriginByPath = new Map();
  const extendsOriginByGroup = new Map();
  const combinedTree = {};
  const hasThemeExtModeLeaf = (node) => {
    const extModes = getTokenExtModes(node);
    return Boolean(extModes && Object.keys(extModes).some((mk) => /^(light|dark)$/i.test(mk)));
  };
  for (const tfEntry of tokenJsonEntries.sort((a, b) => a.path.localeCompare(b.path, "en"))) {
    const tf = tfEntry.path;
    const relTf = slashPath((st.isDirectory() ? relative(resolved, tf) : basename(tf)));
    try {
      const rawTokText = readText(tf, 5_000_000);
      if (typeof rawTokText !== "string") {
        if (!invalidTokenFiles.some((x) => x.path === relTf)) {
          invalidTokenFiles.push({ path: relTf, reason: describeUnreadableTokenReason(tf, 5_000_000) });
        }
        continue;
      }
      const cleanTokText = rawTokText.replace(/^\uFEFF/, "");
      const json = JSON.parse(cleanTokText);
      if (!json || typeof json !== "object" || Array.isArray(json)) continue;
      const flat = flattenTokensFromExpanded(json, []);
      if (flat.length === 0 && !hasExtendsDirective(json)) {
        if (hasDtcgSyntaxHint(json)) {
          dtcgKeyLineByFile.set(relTf, jsonKeyLineIndex(rawTokText));
          for (const iss of dtcgNameIssues(json)) dtcgNameIssueList.push({ ...iss, file: relTf });
        }
        continue;
      }
      const modeTarget = slashPath((tfEntry.relForMode || relTf));
      const hasLightSeg = /(?:^|[/_.-])light(?:[/_.-]|\.tokens?\.json$|\.json$)/i.test(modeTarget);
      const hasDarkSeg = /(?:^|[/_.-])dark(?:[/_.-]|\.tokens?\.json$|\.json$)/i.test(modeTarget);
      const hasLeadingRootMode = Object.keys(json).some((k) => /^(light|dark)$/i.test(k));
      const hasInternalModes =
        hasLeadingRootMode ||
        flat.some((tok) => /^(light|dark)$/i.test(tok.path.split(".")[0] || ""));
      const fileMode = hasLightSeg && hasDarkSeg ? null : hasInternalModes ? null : hasLightSeg ? "light" : hasDarkSeg ? "dark" : null;
      const preparedJson = prepareFileTreeForMerge(json);
      const collectFilePaths = (node, segs = [], depth = 0) => {
        if (depth > MAX_EXTENDS_DEPTH || !node || typeof node !== "object" || Array.isArray(node)) return;
        const pStr = segs.join(".");
        const isLeaf = Boolean(pStr && isTokenLeafObject(node));
        if (isLeaf && fileMode && hasThemeExtModeLeaf(node)) return;
        if (pStr && fileMode) {
          if (typeof node.$extends === "string") modeExtendsGroups[fileMode].add(pStr);
          if (!/^(light|dark)(?:\.|$)/i.test(pStr)) modeLocalPaths[fileMode].add(pStr);
        }
        if (isLeaf) return;
        for (const [k, v] of Object.entries(node)) {
          if (k === "$root" && v && typeof v === "object" && !Array.isArray(v)) {
            collectFilePaths(v, segs, depth + 1);
            continue;
          }
          if (k.startsWith("$") || k === "extensions") continue;
          if ((k === "type" || k === "description") && (v == null || typeof v !== "object")) continue;
          if (v && typeof v === "object" && !Array.isArray(v)) collectFilePaths(v, [...segs, k], depth + 1);
        }
      };
      collectFilePaths(preparedJson, []);
      if (fileMode) {
        for (const tok of flat) {
          const segs = tok.path.split(".");
          const hasLeadingMode = /^(light|dark)$/i.test(segs[0] || "");
          const hasExtMode = Boolean(getTokenExtModes(tok));
          if (!hasLeadingMode && !hasExtMode) {
            modeLocalPaths[fileMode].add(tok.path);
          }
        }
      }
      pendingTokenFiles.push({ relTf, fileMode, preparedJson, rawCount: flat.length });
      // dsaf/dtcg-invalid-name is judged per file on the raw tree (merging loses key spelling and position); like
      // dsaf/dtcg-legacy-key it only applies to files that use the $-prefixed DTCG syntax.
      dtcgKeyLineByFile.set(relTf, jsonKeyLineIndex(rawTokText));
      if (flat.some((t) => !(Array.isArray(t.legacyKeys) && t.legacyKeys.includes("value"))) || hasDtcgSyntaxHint(json)) {
        for (const iss of dtcgNameIssues(json)) dtcgNameIssueList.push({ ...iss, file: relTf });
      }
    } catch (err) {
      if (st.isFile()) {
        throw new Error(`Invalid JSON in token file ${tf}: ${err.message}`);
      }
    }
  }

  const isModeLocalTarget = (candPath, fm) => {
    if (!candPath || /^(light|dark)(?:\.|$)/i.test(candPath)) return false;
    const clean = candPath.replace(/\.\$root$/i, "");
    if (modeLocalPaths[fm].has(candPath) || modeLocalPaths[fm].has(clean)) return true;
    const parts = clean.split(".");
    for (let pi = parts.length - 1; pi >= 1; pi--) {
      if (modeExtendsGroups[fm].has(parts.slice(0, pi).join("."))) return true;
    }
    return false;
  };
    const rewriteRefStr = (ref, fm, _localSet) => {
      if (typeof ref !== "string") return ref;
      if (ref.startsWith("#/")) {
        const segs = ref.slice(2).split("/").filter(Boolean).map((p) => p.replaceAll("~1", "/").replaceAll("~0", "~"));
        for (let i = segs.length; i > 0; i--) {
          if (i < segs.length && segs[i] !== "$value" && segs[i] !== "value" && segs[i] !== "$extensions" && segs[i] !== "extensions") continue;
          const cand = segs.slice(0, i).filter((seg) => seg !== "$root").join(".");
          if (isModeLocalTarget(cand, fm)) return `#/${fm}/${ref.slice(2)}`;
        }
        return ref;
      }
      const cleanRef = ref.replace(/\.\$root$/i, "");
      return isModeLocalTarget(cleanRef, fm) || isModeLocalTarget(ref, fm) ? `${fm}.${ref}` : ref;
    };
    const rewriteValRefs = (val, fm, localSet) => {
      if (typeof val === "string") {
        const m = val.trim().match(/^\{([^}]+)\}$/);
        if (m) {
          const inner = m[1].trim();
          if (isModeLocalTarget(inner, fm)) return `{${fm}.${inner}}`;
        } else if (/\{([^{}:;,"'()\r\n]+)\}/.test(val)) {
          return val.replace(/\{([^{}:;,"'()\r\n]+)\}/g, (full, rawInner) => {
            const inner = rawInner.trim();
            return inner && isModeLocalTarget(inner, fm) ? `{${fm}.${inner}}` : full;
          });
        }
        return val;
      }
      if (Array.isArray(val)) return val.map((x) => rewriteValRefs(x, fm, localSet));
      if (val && typeof val === "object") {
        const outObj = {};
        for (const [k, v] of Object.entries(val)) {
          outObj[k] = k === "$ref" ? rewriteRefStr(v, fm, localSet) : rewriteValRefs(v, fm, localSet);
        }
        return outObj;
      }
      return val;
    };
    const isSelfOrAncestorPath = (cand, curPath) => {
      const clean = String(cand || "").replace(/\.\$root$/i, "");
      return Boolean(curPath && clean) && (clean === curPath || curPath.startsWith(`${clean}.`));
    };
    const rewriteExtendsRef = (v, fm, curPath) => {
      const trimmed = v.trim();
      if (trimmed.startsWith("#/")) {
        const segs = trimmed
          .slice(2)
          .split("/")
          .filter(Boolean)
          .map((p) => p.replaceAll("~1", "/").replaceAll("~0", "~"));
        if (segs.length > 0 && segs[segs.length - 1] === "$value") segs.pop();
        const cand = segs.filter((seg) => seg !== "$root").join(".");
        return isSelfOrAncestorPath(cand, curPath) ? v : rewriteRefStr(trimmed, fm, modeLocalPaths[fm]);
      }
      const m = trimmed.match(/^\{([^}]+)\}$/);
      if (m && isSelfOrAncestorPath(m[1].trim(), curPath)) {
        return v;
      }
      return rewriteValRefs(v, fm, modeLocalPaths[fm]);
    };
    const qualifyTreeRefsForFileMode = (node, fm, pathSegs = []) => {
      if (!node || typeof node !== "object") return node;
      if (Array.isArray(node)) return node.map((x) => qualifyTreeRefsForFileMode(x, fm, pathSegs));
      const curPath = pathSegs.join(".");
      const out = {};
      for (const [k, v] of Object.entries(node)) {
        if (k === "$ref" && typeof v === "string") {
          out[k] = rewriteRefStr(v, fm, modeLocalPaths[fm]);
        } else if (k === "$extends" && typeof v === "string") {
          out[k] = rewriteExtendsRef(v, fm, curPath);
        } else if (k === "$value" || k === "value") {
          out[k] = rewriteValRefs(v, fm, modeLocalPaths[fm]);
        } else if (k === "$extensions" || k === "extensions") {
          out[k] = rewriteValRefs(v, fm, modeLocalPaths[fm]);
      } else {
        const nextSegs = k === "$root" ? pathSegs : [...pathSegs, k];
        out[k] = v && typeof v === "object" ? qualifyTreeRefsForFileMode(v, fm, nextSegs) : v;
      }
    }
    return out;
  };

  const splitFileModeExtModeTree = (node) => {
    if (!node || typeof node !== "object" || Array.isArray(node)) return { modeTree: node, rootTree: null };
    if (isTokenLeafObject(node)) {
      return hasThemeExtModeLeaf(node) ? { modeTree: null, rootTree: node } : { modeTree: node, rootTree: null };
    }
    const modeOut = {};
    const rootOut = {};
    let hasModeChild = false;
    let hasRootChild = false;
    for (const [k, v] of Object.entries(node)) {
      if (k === "$root" && v && typeof v === "object" && !Array.isArray(v)) {
        const sub = splitFileModeExtModeTree(v);
        if (sub.modeTree) {
          modeOut[k] = sub.modeTree;
          hasModeChild = true;
        }
        if (sub.rootTree) {
          rootOut[k] = sub.rootTree;
          hasRootChild = true;
        }
      } else if (k.startsWith("$") || k === "extensions" || v == null || typeof v !== "object" || Array.isArray(v)) {
        modeOut[k] = v;
        if (k === "$extends") hasModeChild = true;
        if (k === "$type" || k === "type") rootOut[k] = v;
      } else {
        const sub = splitFileModeExtModeTree(v);
        if (sub.modeTree) {
          modeOut[k] = sub.modeTree;
          hasModeChild = true;
        }
        if (sub.rootTree) {
          rootOut[k] = sub.rootTree;
          hasRootChild = true;
        }
      }
    }
    return {
      modeTree: hasModeChild ? modeOut : null,
      rootTree: hasRootChild ? rootOut : null,
    };
  };

  for (const pf of pendingTokenFiles) {
    const qualifiedTree = pf.fileMode ? qualifyTreeRefsForFileMode(pf.preparedJson, pf.fileMode) : pf.preparedJson;
    let mergeTrees;
    if (pf.fileMode) {
      const splitTrees = splitFileModeExtModeTree(qualifiedTree);
      mergeTrees = [];
      if (splitTrees.modeTree) mergeTrees.push({ tree: { [pf.fileMode]: splitTrees.modeTree }, mode: pf.fileMode });
      if (splitTrees.rootTree) mergeTrees.push({ tree: splitTrees.rootTree, mode: null });
    } else {
      mergeTrees = [{ tree: qualifiedTree, mode: null }];
    }
    for (const { tree, mode: treeMode } of mergeTrees) {
      const originInfo = { relTf: pf.relTf, fileMode: treeMode };
      const recordOrigins = (node, pathSegs = []) => {
        if (!node || typeof node !== "object" || Array.isArray(node)) return;
        const pStr = pathSegs.join(".");
        const extKey = pStr || "(root)";
        if (typeof node.$extends === "string" && !extendsOriginByGroup.has(extKey)) {
          extendsOriginByGroup.set(extKey, originInfo);
        }
        if (pStr && !groupOriginByPath.has(pStr)) {
          groupOriginByPath.set(pStr, originInfo);
        }
        if (pStr && isTokenLeafObject(node)) {
          if (!leafOriginByPath.has(pStr)) leafOriginByPath.set(pStr, originInfo);
          return;
        }
        for (const [k, v] of Object.entries(node)) {
          if (k === "$root" && v && typeof v === "object" && !Array.isArray(v)) {
            if (pStr && !leafOriginByPath.has(pStr)) leafOriginByPath.set(pStr, originInfo);
            continue;
          }
          if (k.startsWith("$") || k === "extensions") continue;
          if ((k === "type" || k === "description") && (v == null || typeof v !== "object")) continue;
          if (v && typeof v === "object" && !Array.isArray(v)) {
            recordOrigins(v, [...pathSegs, k]);
          }
        }
      };
      recordOrigins(tree, []);
      mergeRawDtcgTrees(combinedTree, tree);
    }
    parsedTokenFiles.push({ relTf: pf.relTf, fileMode: pf.fileMode, rawCount: pf.rawCount });
  }

  const findTokenOrigin = (tokPath) => {
    if (leafOriginByPath.has(tokPath)) return leafOriginByPath.get(tokPath);
    const segs = String(tokPath || "").split(".");
    for (let i = segs.length; i >= 1; i--) {
      const pref = segs.slice(0, i).join(".");
      if (extendsOriginByGroup.has(pref)) return extendsOriginByGroup.get(pref);
    }
    for (let i = segs.length; i >= 1; i--) {
      const pref = segs.slice(0, i).join(".");
      if (groupOriginByPath.has(pref)) return groupOriginByPath.get(pref);
    }
    if (extendsOriginByGroup.has("(root)")) return extendsOriginByGroup.get("(root)");
    return { relTf: parsedTokenFiles[0]?.relTf || "tokens.json", fileMode: parsedTokenFiles[0]?.fileMode || null };
  };

  const dtcgReports = [];
  const mergedTokens = [];
  const dtcgFileByPath = new Map();
  let combinedDtcg = null;
  let dtcgModes = null;
  if (parsedTokenFiles.length > 0) {
    const rawExtendsIssues = [];
    const expandedTree = resolveDtcgExtends(combinedTree, rawExtendsIssues);
    const rawMergedTokens = flattenTokensFromExpanded(expandedTree, rawExtendsIssues);
    const enrichedExtendsIssues = rawExtendsIssues.map((iss) => {
      const origin =
        extendsOriginByGroup.get(iss.path) ||
        (iss.path && iss.path !== "(root)" ? findTokenOrigin(iss.path) : { relTf: parsedTokenFiles[0]?.relTf || "tokens.json" });
      return { ...iss, file: origin.relTf };
    });
    for (const tok of rawMergedTokens) {
      const origin = findTokenOrigin(tok.path);
      if (!dtcgFileByPath.has(tok.path)) dtcgFileByPath.set(tok.path, origin.relTf);
      const fm = origin.fileMode;
      const adjustedTok = fm
        ? {
            ...tok,
            value: rewriteValRefs(tok.value, fm, modeLocalPaths[fm]),
            ref: tok.ref ? rewriteRefStr(tok.ref, fm, modeLocalPaths[fm]) : tok.ref,
          }
        : tok;
      mergedTokens.push(adjustedTok);
    }
    Object.defineProperty(mergedTokens, DTCG_EXTENDS_ISSUES, {
      value: enrichedExtendsIssues,
      enumerable: false,
      configurable: true,
    });
    if (mergedTokens.length > 0) {
      combinedDtcg = validateDtcgTokens(mergedTokens);
      dtcgModes = analyzeDtcgModesAndContrast(mergedTokens);
    } else if (enrichedExtendsIssues.length > 0) {
      combinedDtcg = validateDtcgTokens(mergedTokens);
    }
    if (combinedDtcg?.valueIssues?.some((iss) => iss.type === "legacy_key")) {
      // A legacy-only file (Style Dictionary `value`/`type`) next to a DTCG file is not "mixed"; keep legacy_key per file.
      const dollarFiles = new Set(
        mergedTokens
          .filter((t) => !(Array.isArray(t.legacyKeys) && t.legacyKeys.includes("value")) && (t.value !== null || t.ref))
          .map((t) => dtcgFileByPath.get(t.path))
      );
      combinedDtcg.valueIssues = combinedDtcg.valueIssues.filter((iss) => iss.type !== "legacy_key" || dollarFiles.has(dtcgFileByPath.get(iss.path)));
    }
    const tokensByFile = new Map(parsedTokenFiles.map((pf) => [pf.relTf, []]));
    for (const tok of mergedTokens) {
      const ownerRel = dtcgFileByPath.get(tok.path) || parsedTokenFiles[0].relTf;
      if (!tokensByFile.has(ownerRel)) tokensByFile.set(ownerRel, []);
      tokensByFile.get(ownerRel).push(tok);
    }
    for (const pf of parsedTokenFiles) {
      const fileToks = tokensByFile.get(pf.relTf) || [];
      if (parsedTokenFiles.length === 1) {
        dtcgReports.push({ file: pf.relTf, ...(combinedDtcg || validateDtcgTokens(fileToks)) });
      } else {
        const fileExtIssues = enrichedExtendsIssues.filter((iss) => iss.file === pf.relTf);
        const fileLocal = validateDtcgTokens(
          Object.defineProperty([...fileToks], DTCG_EXTENDS_ISSUES, {
            value: fileExtIssues,
            enumerable: false,
            configurable: true,
          })
        );
        const filePathSet = new Set(fileToks.map((t) => t.path));
        const combinedBlockingForFile = (combinedDtcg?.blockingIssues || []).filter(
          (iss) => (iss.file ? iss.file === pf.relTf : dtcgFileByPath.get(iss.path) === pf.relTf)
        );
        const combinedMissingTypesForFile = (combinedDtcg?.missingTypeIssues || []).filter((iss) => filePathSet.has(iss.path));
        const missingTypePathSet = new Set(combinedMissingTypesForFile.map((iss) => iss.path));
        dtcgReports.push({
          file: pf.relTf,
          tokenCount: fileLocal.tokenCount,
          typedCount: fileToks.filter((t) => !missingTypePathSet.has(t.path)).length,
          describedCount: fileLocal.describedCount,
          aliasCount: fileLocal.aliasCount,
          componentScopedCount: fileLocal.componentScopedCount,
          modernColorCount: fileLocal.modernColorCount,
          blockingIssues: combinedBlockingForFile,
          missingTypeIssues: combinedMissingTypesForFile,
          valueIssues: (combinedDtcg?.valueIssues || []).filter((iss) => filePathSet.has(iss.path)),
        });
      }
    }
  }

  // 2. Codebase Drift Scan
  const definedVars = new Set();
  const varDefLocations = new Map();
  // C5: in a worker the loop's `delete(name)` calls are recorded (as members) and replayed by the caller.
  const externalOnlyDsCssVars = c5Part ? new (class extends Set { delete(name) { return Boolean(this.add(name)); } })() : new Set();
  const usedVars = new Set();
  const themeVars = new Set();
  const themeFacts = new Set();
  // dsaf/semantic-orphan-var: components that may be external (`pkg:<kebab>` / `vue:<kebab>`, see externalComponentKey)
  // and the custom properties set on them (`<key>\0--name`).
  const externalComponentTags = new Set();
  const componentVarInputs = new Set();
  const rawDsCssList = Array.isArray(options.dsCss)
    ? options.dsCss
    : typeof options.dsCss === "string" && options.dsCss.trim()
    ? [options.dsCss]
    : [];
  const codeFileRealSet = rawDsCssList.length > 0 ? new Set(codeFiles.map((f) => safeReal(f) || f)) : null;
  const cssVarDefs = new Map();
  const scssVarDefs = new Map();
  // Token fix (token-fix.mjs): scope of every custom-property definition, and definitions set from markup or script.
  const cssVarDefMeta = new Map();
  const frameworkScaleDefs = new Map(); // root-scoped framework font-size steps and scale factors (buildRepoScales)
  const cssCensusAcc = createCssCensusAccumulator();
  const driftMetaByFinding = new WeakMap();
  let unresolvedDynamicCount = 0;
  for (const dsEntry of rawDsCssList) {
    if (typeof dsEntry !== "string" || !dsEntry.trim()) continue;
    for (const part of dsEntry.split(",").map((s) => s.trim()).filter(Boolean)) {
      const cands = [resolve(targetRoot, part), resolve(resolved, part), resolve(part)];
      const chosen = cands.find((c) => {
        try {
          return existsSync(c) && statSync(c).isFile();
        } catch {
          return false;
        }
      });
      if (!chosen) continue;
      const realChosen = safeReal(chosen) || chosen;
      if (codeFileRealSet.has(realChosen)) continue;
      try {
        const dsRaw = readText(chosen, 5_000_000);
        if (typeof dsRaw !== "string") continue;
        const cleanDs = stripCommentsPreservingLines(dsRaw, { filePath: chosen, allowJsx: false });
        for (const tv of extractAtThemeVars(cleanDs, themeFacts)) themeVars.add(tv);
        extractCssAndScssTokenValues(
          chosen.toLowerCase().endsWith(".less") ? projectLessAsScss(cleanDs).text : cleanDs,
          /\.(?:scss|less)$/i.test(chosen),
          cssVarDefs,
          scssVarDefs,
          cssVarDefMeta,
          frameworkScaleDefs
        );
        const maskedDs = extractStyleQueryVarsAndMaskPreludes(maskCssQuotedStringsPreservingLines(cleanDs), new Set());
        for (const m of maskedDs.matchAll(/(?<![a-zA-Z0-9_.&-])--([a-zA-Z0-9_-]+)\s*:(?!:)/g)) {
          const name = `--${m[1]}`;
          if (!isFrameworkInternalVar(name)) {
            if (!definedVars.has(name)) externalOnlyDsCssVars.add(name);
            definedVars.add(name);
          }
        }
      } catch {}
    }
  }
  const seenUtilityClasses = new Set();
  const twUtilityClassCounts = new Map();
  const primitiveVarsUsed = new Set();
  let colorTokenRefs = 0;
  let hardcodedColorHits = 0;
  let svgPaletteHits = 0;
  let swatchPaletteHits = 0;
  let offGridSpacingHits = 0;
  let importantCount = 0;
  let twArbitraryColors = 0;
  let twArbitrarySpacing = 0;
  let twArbitraryFontSizes = 0;
  let twPrimitiveColors = 0;
  const hardcodedHexSet = new Set();
  const serverImageFiles = [];
  const unreadFiles = []; // too large, binary, or a bundle
  const sampleViolations = [];
  const fileRecords = [];
  const ciActive = [];
  const ciWaived = [];
  const ciUnusedIgnores = [];

  // Line of a token in its file, from the key index built once per file (dtcgKeyLineByFile). `members` are tried in
  // order under the token (["$value"], ["$value", "color"], ["type"], ...), then the token key, then its nearest
  // ancestor key (a token inherited through $extends has no key of its own; its group's key is where it comes from).
  // A token path may carry a leading light/dark segment that the file itself does not have (file-mode files are merged
  // under one), so both spellings are tried. Line 1 only when the file has no index or no key of the path is found.
  const dtcgLineOf = (file, tokPath, members = []) => {
    const lineOf = dtcgKeyLineByFile.get(file);
    if (!lineOf) return 1;
    const segs = tokPath === "(root)" ? [] : String(tokPath).split(".");
    const bases = [segs, [...segs, "$root"]];
    if (/^(light|dark)$/i.test(segs[0] || "")) bases.push(segs.slice(1), [...segs.slice(1), "$root"]);
    for (const b of bases) {
      for (const m of members) {
        const hit = lineOf([...b, ...m]);
        if (hit) return hit;
      }
    }
    // One walk per spelling (linear in the path length, however deep): the key itself, else its nearest ancestor. The
    // spelling that reaches deeper wins, so a merged "dark." prefix the file lacks does not stop at a root "dark" key.
    let best = null;
    for (const b of [bases[0], bases[2]].filter(Boolean)) {
      const hit = lineOf.nearest(b);
      if (hit && (!best || hit.depth > best.depth)) best = hit;
    }
    return best?.line ?? 1;
  };
  // Line of a token's $value (or of one sub-value inside it); falls back to the token key as above.
  const dtcgValueLineOf = (file, tokPath, subKey, modeKey = null) =>
    dtcgLineOf(file, tokPath, [
      ...(modeKey
        ? ["mode", "modes", "com.figma.mode", "com.figma.modes", "org.designtokens.mode"].flatMap((mk) => [
            ...(subKey ? [["$extensions", mk, modeKey, subKey], ["$extensions", mk, modeKey, "$value", subKey]] : []),
            ["$extensions", mk, modeKey],
          ])
        : []),
      ...(subKey ? [["$value", subKey]] : []),
      ["$value"],
      ["value"],
      ["$ref"],
    ]);
  if (combinedDtcg) {
    for (const issue of combinedDtcg.blockingIssues) {
      const ruleId =
        issue.type === "circular_reference" || issue.type === "circular_extends" || issue.type === "extends_budget_exceeded"
          ? "dsaf/dtcg-circular-ref"
          : "dsaf/dtcg-unresolved-ref";
      const fileForIssue =
        issue.file ||
        dtcgFileByPath.get(issue.path) ||
        [...dtcgFileByPath.entries()].find(([k]) => k.startsWith(`${issue.path}.`))?.[1] ||
        dtcgReports[0]?.file ||
        "tokens.json";
      // A reference is reported on the line that holds it: the token's $value for an alias, the group's $extends.
      const isExtendsIssue = /_extends$|^extends_/.test(issue.type);
      ciActive.push({
        file: fileForIssue,
        line: isExtendsIssue ? dtcgLineOf(fileForIssue, issue.path, [["$extends"]]) : dtcgValueLineOf(fileForIssue, issue.path),
        ruleId,
        tier: "floor",
        severity: "error",
        message: `${issue.type} on token '${issue.path}' -> '${issue.target}'`,
      });
    }
    // Experimental value-level rules: one finding per token, with the token path, the bad value and what is expected.
    const dtcgFileOf = (p) => dtcgFileByPath.get(p) || dtcgReports[0]?.file || "tokens.json";
    for (const issue of combinedDtcg.missingTypeIssues || []) {
      const file = dtcgFileOf(issue.path);
      ciActive.push({
        file,
        // About the token as a whole (it has no $type): its key.
        line: dtcgLineOf(file, issue.path),
        ruleId: "dsaf/dtcg-missing-type",
        tier: "reflex",
        severity: "warning",
        message: `Token '${issue.path}' has no $type: none is set on the token or any ancestor group, and it is not an alias to a typed token. Expected "$type" on the token or its group (for example "color" or "dimension").`,
      });
    }
    for (const issue of combinedDtcg.valueIssues || []) {
      const shown = fmtDtcgVal(issue.value);
      const modeNote = issue.mode ? ` (mode ${issue.mode})` : "";
      if (issue.type === "invalid_color") {
        const file = dtcgFileOf(issue.path);
        ciActive.push({
          file,
          line: dtcgValueLineOf(file, issue.path, null, issue.mode),
          ruleId: "dsaf/dtcg-invalid-color",
          tier: "floor",
          severity: "error",
          message: `Invalid color on token '${issue.path}'${modeNote}: ${shown} (${issue.reason}). Expected a hex color such as "#1d4ed8", a valid CSS color, or a DTCG color object { "colorSpace": "srgb", "components": [r, g, b], "alpha"?: 0-1, "hex"?: "#rrggbb" }.`,
        });
      } else if (issue.type === "invalid_dimension") {
        const file = dtcgFileOf(issue.path);
        ciActive.push({
          file,
          line: dtcgValueLineOf(file, issue.path, null, issue.mode),
          ruleId: "dsaf/dtcg-invalid-dimension",
          tier: "floor",
          severity: "error",
          message: `Invalid dimension on token '${issue.path}'${modeNote}: ${shown} (${issue.reason}). Expected a number with a unit such as "16px" or "1rem", 0, or a DTCG dimension object { "value": 16, "unit": "px" | "rem" }.`,
        });
      } else if (issue.type === "type_mismatch") {
        const file = dtcgFileOf(issue.path);
        const expT = typeof issue.expectedType === "string" ? issue.expectedType : fmtDtcgVal(issue.expectedType);
        const actT = typeof issue.actualType === "string" ? issue.actualType : fmtDtcgVal(issue.actualType);
        ciActive.push({
          file,
          line: dtcgValueLineOf(file, issue.path, null, issue.mode),
          ruleId: "dsaf/dtcg-type-mismatch",
          tier: "floor",
          severity: "error",
          message: `Alias type mismatch on token '${issue.path}'${modeNote}: it has $type '${expT}' but ${shown} points at a '${actT}' token. Expected an alias to a token of $type '${expT}'.`,
        });
      } else if (issue.type === "legacy_key") {
        const file = dtcgFileOf(issue.path);
        ciActive.push({
          file,
          // The first un-prefixed key itself ("value" / "type"), else the token key.
          line: dtcgLineOf(file, issue.path, issue.keys.map((k) => [k])),
          ruleId: "dsaf/dtcg-legacy-key",
          tier: "reflex",
          severity: "warning",
          defectCount: issue.keys.length,
          message: `Token '${issue.path}' uses legacy key${issue.keys.length > 1 ? "s" : ""} ${issue.keys.map((k) => `"${k}"`).join(", ")} without the $ prefix in a DTCG file. Expected ${issue.keys.map((k) => `"$${k}"`).join(", ")}; DTCG tools ignore un-prefixed keys.`,
        });
      } else if (issue.type === "invalid_font_weight") {
        const file = dtcgFileOf(issue.path);
        ciActive.push({
          file,
          line: dtcgValueLineOf(file, issue.path, issue.subValue, issue.mode),
          ruleId: "dsaf/dtcg-invalid-font-weight",
          tier: "floor",
          severity: "error",
          message: `Invalid font weight on token '${issue.path}'${modeNote}${issue.subValue ? ` (typography ${issue.subValue})` : ""}: ${shown} (${issue.reason}). Expected a number from 1 to 1000 or a DTCG keyword such as "regular", "semi-bold" or "bold".`,
        });
      } else if (issue.type === "invalid_composite") {
        const file = dtcgFileOf(issue.path);
        const shownProblems = issue.problems.slice(0, 6).join("; ") + (issue.problems.length > 6 ? `; and ${issue.problems.length - 6} more` : "");
        ciActive.push({
          file,
          line: dtcgValueLineOf(file, issue.path, null, issue.mode),
          ruleId: "dsaf/dtcg-invalid-composite",
          tier: "floor",
          severity: "error",
          message: issue.single
            ? `Invalid ${issue.compositeType} value on token '${issue.path}'${modeNote}: ${shown} (${issue.problems[0]}). Expected ${DTCG_SINGLE_EXPECTED[String(issue.compositeType).trim().toLowerCase()]}.`
            : `Invalid ${issue.compositeType} composite on token '${issue.path}'${modeNote}: ${shownProblems}. Every required sub-value must be present and be a valid value of its type or an alias to a token of that type.`,
        });
      }
    }
  }
  for (const issue of dtcgNameIssueList) {
    const shownName = issue.segs.join(" > ");
    ciActive.push({
      file: issue.file,
      line: dtcgKeyLineByFile.get(issue.file)?.(issue.segs) ?? 1,
      ruleId: "dsaf/dtcg-invalid-name",
      tier: "reflex",
      severity: "warning",
      message: `Invalid DTCG name '${shownName}': ${issue.reason}. Expected a name without ".", "{" or "}" that does not begin with "$"; DTCG properties are limited to $value, $type, $description, $extensions, $deprecated, $ref, $extends and $schema.`,
    });
  }
  if (dtcgModes?.contrast?.wcagFailures > 0) {
    for (const p of dtcgModes.contrast.failingPairs || []) {
      const file = dtcgFileByPath.get(p.fg) || dtcgReports[0]?.file || "tokens.json";
      ciActive.push({
        file,
        // A pair is reported on its foreground token, the file the finding names.
        line: dtcgValueLineOf(file, p.fg),
        ruleId: "dsaf/dtcg-contrast-fail",
        tier: "floor",
        severity: "error",
        message: `DTCG contrast fail (${p.mode}): ${p.fg} on ${p.bg} = ${p.wcagRatio}:1 (< 4.5:1)`,
      });
    }
  }
  if (Array.isArray(dtcgModes?.contrast?.roleFindings) && dtcgModes.contrast.roleFindings.length > 0) {
    const emittedDtcgKeys = new Set(
      (dtcgModes.contrast.failingPairs || []).map((p) => `dsaf/dtcg-contrast-fail\0${p.mode}\0${p.fg}\0${p.bg}`)
    );
    for (const rf of dtcgModes.contrast.roleFindings) {
      const k = `${rf.ruleId}\0${rf.mode}\0${rf.fg}\0${rf.bg}`;
      if (emittedDtcgKeys.has(k)) continue;
      emittedDtcgKeys.add(k);
      const file = dtcgFileByPath.get(rf.fg) || dtcgReports[0]?.file || "tokens.json";
      ciActive.push({
        file,
        // Skeleton, syntax, status and text-role pairs on their foreground token; CVD and tonal-grade pairs on the first.
        line: dtcgValueLineOf(file, rf.fg),
        ruleId: rf.ruleId,
        tier: rf.tier,
        severity: rf.severity || (rf.tier === "floor" ? "error" : "warning"),
        message: rf.message,
      });
    }
  }

  // dsaf/dtcg-contrast-possible: one note per text token, however many surfaces and modes it fails on.
  const possibleByFg = new Map();
  for (const p of dtcgModes?.contrast?.possiblePairs || []) {
    if (!possibleByFg.has(p.fg)) possibleByFg.set(p.fg, new Map());
    const seenBg = possibleByFg.get(p.fg);
    if (!(seenBg.get(p.bg)?.wcagRatio <= p.wcagRatio)) seenBg.set(p.bg, p);
  }
  for (const [fg, byBg] of possibleByFg) {
    const list = [...byBg.values()].map((p) => `${p.bg}${p.mode === "default" ? "" : ` (${p.mode})`} ${p.wcagRatio}:1`);
    const file = dtcgFileByPath.get(fg) || dtcgReports[0]?.file || "tokens.json";
    ciActive.push({
      file,
      line: dtcgValueLineOf(file, fg),
      ruleId: "dsaf/dtcg-contrast-possible",
      tier: "finish",
      severity: "note",
      message: `Possible contrast pair: ${fg} is below 4.5:1 on ${list.slice(0, 5).join(", ")}${list.length > 5 ? ` and ${list.length - 5} more` : ""}. Nothing shows that these are used together, so this does not gate. Declare a pair that is used: name the text on-<role>, or list the surface under $extensions "world.cyberskill.dsaf".contrastWith.`,
    });
  }

  // C5: the loop below only ever ADDS to the state named here (the one read, `varDefLocations.has`, is first-wins and
  // the sample cap counts files), so a file can be scanned against empty state in a worker and its delta replayed
  // here in file order: same insertion order, same counts, same findings as the sequential loop.
  const c5Sets = [definedVars, usedVars, themeVars, seenUtilityClasses, primitiveVarsUsed, hardcodedHexSet, themeFacts, externalComponentTags, componentVarInputs];
  const c5FirstMaps = [varDefLocations, cssCensusAcc.uniqueZIndexes, cssCensusAcc.uniqueBoxShadows, cssCensusAcc.uniqueBorderRadii, cssCensusAcc.uniqueFontSizes, cssCensusAcc.uniqueFontFamilies, cssCensusAcc.uniqueDurations, cssCensusAcc.uniqueTimingFunctions];
  const c5ListMaps = [cssVarDefs, scssVarDefs, cssVarDefMeta, frameworkScaleDefs];
  const c5Lists = [serverImageFiles, unreadFiles, sampleViolations, fileRecords, cssCensusAcc.zIndexSpikes, cssCensusAcc.specificitySpikes, cssCensusAcc.declarations];
  const c5CensusNums = ["tokenizableDeclarations", "tokenizedDeclarations", "unresolvedDynamicDecls"];
  const c5TakeDelta = () => {
    const d = {
      sets: c5Sets.map((s) => [...s]),
      firstMaps: c5FirstMaps.map((m) => [...m]),
      listMaps: c5ListMaps.map((m) => [...m]),
      lists: c5Lists.map((l) => l.slice()),
      extDeleted: [...externalOnlyDsCssVars],
      twCounts: [...twUtilityClassCounts],
      metas: fileRecords.length > 0 ? fileRecords[0].ciFindings.map((f) => driftMetaByFinding.get(f) || null) : [],
      nums: [unresolvedDynamicCount, colorTokenRefs, hardcodedColorHits, svgPaletteHits, swatchPaletteHits, offGridSpacingHits, importantCount, twArbitraryColors, twArbitrarySpacing, twPrimitiveColors, twArbitraryFontSizes, ...c5CensusNums.map((k) => cssCensusAcc[k])],
    };
    for (const c of [...c5Sets, ...c5FirstMaps, ...c5ListMaps, externalOnlyDsCssVars, twUtilityClassCounts]) c.clear();
    for (const l of c5Lists) l.length = 0;
    unresolvedDynamicCount = colorTokenRefs = hardcodedColorHits = svgPaletteHits = swatchPaletteHits = offGridSpacingHits = importantCount = twArbitraryColors = twArbitrarySpacing = twArbitraryFontSizes = twPrimitiveColors = 0;
    for (const k of c5CensusNums) cssCensusAcc[k] = 0;
    return d;
  };
  const c5ApplyDelta = (d) => {
    c5Sets.forEach((s, k) => d.sets[k].forEach((v) => s.add(v)));
    c5FirstMaps.forEach((m, k) => d.firstMaps[k].forEach(([name, v]) => m.has(name) || m.set(name, v)));
    c5ListMaps.forEach((m, k) => d.listMaps[k].forEach(([name, vals]) => (m.has(name) ? vals.forEach((v) => m.get(name).push(v)) : m.set(name, vals))));
    c5Lists.forEach((l, k) => d.lists[k].forEach((v) => (l !== sampleViolations || l.length < 25) && l.push(v)));
    for (const name of d.extDeleted) externalOnlyDsCssVars.delete(name);
    for (const [util, n] of d.twCounts) twUtilityClassCounts.set(util, (twUtilityClassCounts.get(util) || 0) + n);
    d.metas.forEach((meta, k) => meta && driftMetaByFinding.set(fileRecords[fileRecords.length - 1].ciFindings[k], meta));
    const n = d.nums;
    unresolvedDynamicCount += n[0];
    colorTokenRefs += n[1];
    hardcodedColorHits += n[2];
    svgPaletteHits += n[3];
    swatchPaletteHits += n[4];
    offGridSpacingHits += n[5];
    importantCount += n[6];
    twArbitraryColors += n[7];
    twArbitrarySpacing += n[8];
    twPrimitiveColors += n[9];
    twArbitraryFontSizes += n[10];
    c5CensusNums.forEach((k, j) => (cssCensusAcc[k] += n[11 + j]));
  };
  const c5Files = codeFiles.sort();
  const c5PartOut = [];
  // Worker side: hand out files from the shared cursor; the delta is taken when the loop asks for the next file,
  // i.e. after the body ran to its end or left through one of its `continue`s.
  function* c5PartFiles() {
    const cursor = new Int32Array(c5Part.next);
    for (let i = Atomics.add(cursor, 0, 1); i < c5Part.files.length; i = Atomics.add(cursor, 0, 1)) {
      yield c5Part.files[i];
      c5PartOut.push([i, c5TakeDelta()]);
    }
  }
  let c5Merged = false;
  const c5Jobs = c5Part ? 1 : workerCount(options.jobs, c5Files.length); // `auto` is sized by the file count (worker-pool.mjs autoJobs)
  if (c5Jobs > 1) {
    const c5Pool = startWorkers({
      moduleUrl: import.meta.url,
      exportName: "scanTargetFilesWorker",
      jobs: c5Jobs,
      // Workers read from disk: a caller's readText is a function and cannot cross threads (see the worker entry).
      payload: {
        targetPath: targetRoot,
        scope: cleanScope,
        files: c5Files,
        next: new SharedArrayBuffer(4),
        boundedRead: typeof options.readText === "function",
        externalVarPrefixes,
        ...(effectiveMaxCodeBytes > 0 || explicitUnlimited
          ? { maxFileBytes: effectiveMaxCodeBytes }
          : maxSizeLockedUnset
          ? { lockedMaxFileSizeUnset: true }
          : {}),
        ...(options.config?.customRules?.length > 0 ? { customRulesConfig: { path: options.config.path || null, customRules: options.config.customRules } } : {}),
      },
    });
    if (typeof options.whileWorkersRun === "function") {
      try {
        options.whileWorkersRun();
      } catch (cbErr) {
        try {
          c5Pool.collect();
        } catch {}
        throw cbErr;
      }
    }
    try {
      const parts = c5Pool.collect();
      const byIndex = new Array(c5Files.length);
      for (const part of parts) for (const [i, d] of part) byIndex[i] = d;
      for (const d of byIndex) c5ApplyDelta(d);
      c5Merged = true;
    } catch (err) {
      if (err?.code === "DSAF_WORKER_LOST") throw err;
      // A file that makes a worker throw makes the loop below throw too: run it here so the caller sees that error.
    }
  }
  for (const cf of c5Part ? c5PartFiles() : c5Merged ? [] : c5Files) {
    try {
    let raw = readCodeText(cf);
    if (typeof raw !== "string") {
      unreadFiles.push(st.isDirectory() ? slashPath(relative(resolved, cf)) : basename(cf));
      continue;
    }
    const isMdx = /\.mdx$/i.test(cf);
    const rawBeforeMdx = isMdx ? raw : null;
    const lessGuards = /\.(?:less|vue|svelte|astro)$/i.test(cf) ? lessGuardRanges(raw) : [];
    const source = readSource(raw, cf);
    raw = source.text;
    const rel = st.isDirectory() ? slashPath(relative(resolved, cf)) : basename(cf);
    // Skip single-line compiled/minified bundles even without .min. suffix
    if (raw.length > 100_000 && raw.split("\n").length < 5) {
      unreadFiles.push(rel);
      continue;
    }
    // Skip server-side raster OG/icon generators (e.g. next/og ImageResponse) that cannot read CSS var()
    if (raw.includes("ImageResponse")) {
      const ogRaw = stripCommentsPreservingLines(raw, { filePath: cf, allowJsx: !STYLE_SHEET_FILE_RE.test(cf.toLowerCase()) });
      if (/\bImageResponse\b/.test(ogRaw) && /next\/og|@vercel\/og|satori/i.test(ogRaw)) {
        serverImageFiles.push(rel);
        continue;
      }
    }
    const lowerCf = cf.toLowerCase();
    const isStyle = STYLE_SHEET_FILE_RE.test(lowerCf);
    const markupOpts = isStyle ? null : markupFileOptions(rel);
    const allowJsxFile = !isStyle && !markupOpts?.isMarkupSfc && !isNonJsxPath(rel);
    const hasCommentHint = isStyle
      ? raw.includes("/*") || (/\.(?:scss|less)$/.test(lowerCf) && raw.includes("//"))
      : raw.includes("/*") || raw.includes("//") || raw.includes("<!--");
    const commentFree = hasCommentHint ? stripCommentsPreservingLines(source.rendered, isStyle ? { filePath: rel, allowJsx: false, isCssOnly: true } : markupOpts || {}) : source.rendered;
    const commentFreeRaw = blankStyleTemplateTags(commentFree, cf);
    // A definition between `{% if %}` and `{% endif %}` is not always there. The tags themselves are gone from commentFreeRaw.
    const conditionRanges = /\{%|\{\{|<[%?]/.test(raw) && (isStyle || /\.html?$/.test(lowerCf)) ? templateConditionRanges(source.rendered) : lessGuards;
    const isConditionalAt = (offset) => conditionRanges.some(([from, to]) => offset >= from && offset < to);
    let cachedMarkupSrc = null;
    let cachedMarkupCtx = null;
    const getMarkupCtx = (src) => {
      if (isStyle) return null;
      if (src === cachedMarkupSrc && cachedMarkupCtx !== null) return cachedMarkupCtx;
      cachedMarkupSrc = src;
      cachedMarkupCtx = scanMarkupContexts(src, markupOpts);
      return cachedMarkupCtx;
    };
    // dsaf/semantic-orphan-var: components that may come from a package, and custom properties set on them.
    const isVueFile = lowerCf.endsWith(".vue");
    let cachedImports = null;
    const getImports = () => (cachedImports ??= importedLocalNames(isMdx ? rawBeforeMdx : commentFreeRaw));
    const noteComponentVarInput = (idx, name) => {
      const tag = openTagNameAt(commentFreeRaw, idx);
      const key = tag && externalComponentKey(tag, getImports(), isVueFile);
      if (key) componentVarInputs.add(`${key}\0${name}`);
    };
    if (!isStyle && /\.(?:vue|svelte|tsx|jsx|astro|mdx)$/.test(lowerCf) && commentFreeRaw.includes("<")) {
      for (const tm of commentFreeRaw.matchAll(/<([A-Z][\w$]*(?:\.[A-Z][\w$]*)*|[a-z][a-z0-9]*(?:-[a-z0-9]+)+)(?=[\s/>])/g)) {
        const key = externalComponentKey(tm[1], getImports(), isVueFile);
        if (key) externalComponentTags.add(key);
      }
    }

    const rawStyleRanges = [];
    const rawJsxStyleStarts = new Set();
    let rawCssInJsRanges = [];
    let rawMarkupCtx = null;
    const isScssFile = isStyle && /\.(?:scss|less)$/.test(lowerCf);
    const hasCssCustomPropHint = commentFreeRaw.includes("--");
    const hasScssVarHint = isScssFile && commentFreeRaw.includes("$");
    const hasCssInJsHint = !isStyle && CSS_IN_JS_HINT_RE.test(commentFreeRaw);
    const hasStyleTagHint = !isStyle && STYLE_TAG_HINT_RE.test(commentFreeRaw);
    const hasInlineStyleAttrHint = !isStyle && INLINE_STYLE_ATTR_HINT_RE.test(commentFreeRaw);
    const hasSvgHint = !isStyle && SVG_HINT_RE.test(commentFreeRaw);
    const hasSwatchHint = !isStyle && SWATCH_HINT_RE.test(commentFreeRaw);
    const hasSvelteDirHint = !isStyle && lowerCf.endsWith(".svelte") && commentFreeRaw.includes("style:");
    if (isStyle) {
      if (commentFreeRaw.includes("@theme")) {
        for (const tv of extractAtThemeVars(commentFreeRaw, themeFacts)) themeVars.add(tv);
      }
      if (/@import\b[^;{}]*\bprefix\(/.test(commentFreeRaw)) themeFacts.add("prefix");
      if (commentFreeRaw.includes("@source")) {
        // Tailwind v4 safelist: classes named in `@source inline("...")` are generated, so they count as used.
        // ponytail: brace expansion (`bg-red-{50,100}`) is not expanded; such tokens are skipped.
        for (const m of commentFreeRaw.matchAll(/@source\s+inline\(\s*(["'])([^"']*)\1/g)) {
          for (const tok of m[2].split(/\s+/)) {
            const cls = /^(?:[^\s:{}]+:)*!?-?([a-z]+-[a-zA-Z0-9_-]+)!?$/.exec(tok);
            if (cls) seenUtilityClasses.add(cls[1]);
          }
        }
      }
      if (hasCssCustomPropHint || hasScssVarHint) {
        extractCssAndScssTokenValues(commentFreeRaw, isScssFile, cssVarDefs, scssVarDefs, cssVarDefMeta, frameworkScaleDefs, { file: rel }, isConditionalAt);
      }
      analyzeCssCensusChunk(commentFreeRaw, rel, { line: 1, column: 1 }, isScssFile, cssCensusAcc);
      if (hasCssCustomPropHint || AT_STYLE_QUERY_HINT_RE.test(commentFreeRaw)) {
        const maskedDefsRaw = extractStyleQueryVarsAndMaskPreludes(maskCssQuotedStringsPreservingLines(commentFreeRaw), usedVars);
        if (hasCssCustomPropHint) {
          for (const m of maskedDefsRaw.matchAll(CSS_PROP_DEF_RE)) {
            const name = `--${m[1]}`;
            if (!isFrameworkInternalVar(name)) {
              definedVars.add(name);
              externalOnlyDsCssVars.delete(name);
              if (!varDefLocations.has(name)) varDefLocations.set(name, { file: rel, ...offsetToLineAndColumn(commentFreeRaw, m.index) });
            }
          }
        }
      }
    } else {
      rawMarkupCtx = getMarkupCtx(commentFreeRaw);
      rawCssInJsRanges = hasCssInJsHint ? extractCssInJsTemplateRanges(commentFreeRaw, rawMarkupCtx, allowJsxFile) : [];
      if (rawCssInJsRanges.length > 0) collectCssTemplateDeclarations(commentFreeRaw, rawCssInJsRanges, rel, allowJsxFile, cssCensusAcc);
      if (hasCssCustomPropHint || hasStyleTagHint) {
        for (const tr of rawCssInJsRanges) {
          if (!commentFreeRaw.slice(tr.start, tr.end).includes("--") && !AT_STYLE_QUERY_HINT_RE.test(commentFreeRaw.slice(tr.start, tr.end))) continue;
          const cleanTplCss = stripCssCommentsInTemplatePreservingLines(commentFreeRaw.slice(tr.start, tr.end), allowJsxFile);
          const maskedQuotesTpl = maskCssQuotedStringsInTemplatePreservingLines(cleanTplCss, " ", allowJsxFile);
          const tplChars = maskedQuotesTpl.split("");
          for (let ti = 0; ti < maskedQuotesTpl.length; ti++) {
            if (maskedQuotesTpl[ti] === "\\" && ti + 1 < maskedQuotesTpl.length) {
              ti++;
              continue;
            }
            if (maskedQuotesTpl[ti] === "$" && maskedQuotesTpl[ti + 1] === "{") {
              const endE = findBalIdx(maskedQuotesTpl, ti + 1, "{", "}", maskedQuotesTpl.length, allowJsxFile);
              if (endE !== -1) {
                maskRangePreservingLines(tplChars, ti, endE + 1);
                ti = endE;
              }
            }
          }
          const maskedTplDefs = extractStyleQueryVarsAndMaskPreludes(tplChars.join(""), usedVars);
          for (const m of maskedTplDefs.matchAll(CSS_PROP_DEF_RE)) {
            const name = `--${m[1]}`;
            if (!isFrameworkInternalVar(name)) {
              definedVars.add(name);
              externalOnlyDsCssVars.delete(name);
              if (!varDefLocations.has(name)) varDefLocations.set(name, { file: rel, ...offsetToLineAndColumn(commentFreeRaw, tr.start + m.index) });
            }
          }
        }
      }
      if (hasStyleTagHint) {
        let styleTexts = null;
        const styleBlocks = extractRealStyleBlocks(commentFreeRaw, rawMarkupCtx, markupOpts);
        let isConditionalStyle = null;
        for (const [style, blk] of styleBlocks.entries()) {
          rawStyleRanges.push([blk.bodyStart, blk.bodyEnd]);
          if (blk.isJsxStyle) rawJsxStyleStarts.add(blk.bodyStart);
          const cleanBlkTxt = cleanStyleBlockTextPreservingLines(blk.text, blk.isJsxStyle);
          const interpolated = blk.isJsxStyle ? interpolationRanges(blk.text) : [];
          const rawStarts = interpolated.length > 0 ? cleanStyleBlockTextWithMapPreservingLines(blk.text, true).rawStarts : null;
          // Vue compiles `:root` in a scoped block to `[data-v-...]:root`, which matches nothing: no global definition.
          const defText = blk.isScoped && /\.vue$/i.test(rel) ? `<style scoped>{${cleanBlkTxt}}` : cleanBlkTxt;
          extractCssAndScssTokenValues(defText, false, cssVarDefs, scssVarDefs, cssVarDefMeta, frameworkScaleDefs, { file: rel, style, isLimited: isLimitedStyle(commentFreeRaw, blk), ...(blk.text.includes("--") && (isConditionalStyle ??= conditionalStyleTest(commentFreeRaw, styleBlocks, rel))(blk) ? { isConditional: true } : {}) }, (at) => isConditionalAt(blk.bodyStart + at) || interpolated.some(([from, to]) => (rawStarts?.[at] ?? at) >= from && (rawStarts?.[at] ?? at) < to));
          if (!blk.isJsxStyle && !blk.isDangerousHtml) {
            const texts = (styleTexts ??= templateAlternatives(commentFree, cf));
            const origin = offsetToLineAndColumn(commentFreeRaw, blk.bodyStart);
            if (texts.length === 1) analyzeCssCensusChunk(cleanBlkTxt, rel, origin, false, cssCensusAcc, "style-block");
            else {
              const seen = new Set();
              for (const text of texts) {
                const oneWay = cleanStyleBlockTextPreservingLines(blankStyleTemplateTags(text, cf).slice(blk.bodyStart, blk.bodyEnd), blk.isJsxStyle);
                analyzeCssCensusChunk(oneWay, rel, origin, false, cssCensusAcc, "style-block", seen);
              }
            }
          }
          const maskedStyleInner = extractStyleQueryVarsAndMaskPreludes(maskCssQuotedStringsPreservingLines(cleanBlkTxt), usedVars);
          for (const m of maskedStyleInner.matchAll(CSS_PROP_DEF_RE)) {
            const name = `--${m[1]}`;
            if (!isFrameworkInternalVar(name)) {
              definedVars.add(name);
              if (!varDefLocations.has(name)) varDefLocations.set(name, { file: rel, ...offsetToLineAndColumn(commentFreeRaw, blk.bodyStart + m.index) });
            }
          }
        }
      }
      if (hasCssCustomPropHint) {
        if (hasInlineStyleAttrHint) {
          const defStyleAttrRe = /\.(?:html?|htm|vue)$/i.test(lowerCf)
            ? /(?<![a-zA-Z0-9_:-])style\s*=\s*(["'])([\s\S]*?)\1/gi
            : /(?<![a-zA-Z0-9_:-])style\s*=\s*(["'])([\s\S]*?)\1/g;
          for (const attrMatch of commentFreeRaw.matchAll(defStyleAttrRe)) {
            if (!isRealOpenTagAttrPos(rawMarkupCtx, attrMatch.index)) continue;
            const attrStart = attrMatch.index + attrMatch[0].indexOf(attrMatch[1]) + 1;
            const maskedAttrInner = maskCssQuotedStringsPreservingLines(stripRawCssCommentsPreservingLines(attrMatch[2]));
            for (const m of maskedAttrInner.matchAll(CSS_PROP_DEF_RE)) {
              const name = `--${m[1]}`;
              if (!isFrameworkInternalVar(name)) {
                definedVars.add(name);
                noteComponentVarInput(attrMatch.index, name);
                if (!varDefLocations.has(name)) varDefLocations.set(name, { file: rel, ...offsetToLineAndColumn(commentFreeRaw, attrStart + m.index) });
              }
            }
          }
          for (const attrMatch of commentFreeRaw.matchAll(/(?<![a-zA-Z0-9_:-])css\s*=\s*(["'])([\s\S]*?)\1/g)) {
            if (!isRealOpenTagAttrPos(rawMarkupCtx, attrMatch.index)) continue;
            const attrStart = attrMatch.index + attrMatch[0].indexOf(attrMatch[1]) + 1;
            const cleanCssAttr = stripRawCssCommentsPreservingLines(attrMatch[2]);
            const maskedAttrInner = extractStyleQueryVarsAndMaskPreludes(maskCssQuotedStringsPreservingLines(cleanCssAttr), usedVars);
            for (const m of maskedAttrInner.matchAll(CSS_PROP_DEF_RE)) {
              const name = `--${m[1]}`;
              if (!isFrameworkInternalVar(name)) {
                definedVars.add(name);
                if (!varDefLocations.has(name)) varDefLocations.set(name, { file: rel, ...offsetToLineAndColumn(commentFreeRaw, attrStart + m.index) });
              }
            }
          }
        }
        const rawCssInJsSpans = rawCssInJsRanges.map((tr) => [tr.start, tr.end]);
        const collectRawCssPropDefsFromExpr = (spanS, spanE) => {
          for (const sp of collectTopLevelJsCssStringSpans(commentFreeRaw, spanS, spanE, allowJsxFile)) {
            if (sp.end <= sp.start) continue;
            if (rawCssInJsSpans.some(([ts, te]) => sp.start >= ts && sp.end <= te)) continue;
            const afterTok = commentFreeRaw.slice(sp.fullEnd, Math.min(commentFreeRaw.length, sp.fullEnd + 8));
            if (/^\s*:/.test(afterTok) && isValidJsObjKeyPos(commentFreeRaw, sp.fullStart, markupOpts, rawMarkupCtx)) continue;
            const rawSlice = commentFreeRaw.slice(sp.start, sp.end);
            let work = sp.isTemplate
              ? normalizeJsCssQuoteEscapesPreservingOffsets(stripCssCommentsInTemplatePreservingLines(rawSlice, allowJsxFile))
              : stripRawCssCommentsPreservingLines(normalizeJsCssQuoteEscapesPreservingOffsets(rawSlice));
            if (sp.isTemplate && sp.exprSpans.length > 0) {
              const wChars = work.split("");
              for (const [es, ee] of sp.exprSpans) {
                maskRangePreservingLines(wChars, es - sp.start, ee - sp.start);
              }
              work = wChars.join("");
            }
            const maskedWork = extractStyleQueryVarsAndMaskPreludes(maskCssQuotedStringsPreservingLines(work), usedVars);
            for (const m of maskedWork.matchAll(CSS_PROP_DEF_RE)) {
              const name = `--${m[1]}`;
              if (!isFrameworkInternalVar(name)) {
                definedVars.add(name);
                if (!varDefLocations.has(name)) varDefLocations.set(name, { file: rel, ...offsetToLineAndColumn(commentFreeRaw, sp.start + m.index) });
              }
            }
          }
        };
        if (hasInlineStyleAttrHint) {
          for (const sm of commentFreeRaw.matchAll(/(?<![a-zA-Z0-9_:-])(?:style|css|sx)\s*=\s*\{/g)) {
            if (!isRealOpenTagAttrPos(rawMarkupCtx, sm.index)) continue;
            const openB = commentFreeRaw.indexOf("{", sm.index);
            const closeB = findBalIdx(commentFreeRaw, openB, "{", "}", commentFreeRaw.length, allowJsxFile);
            if (closeB !== -1) collectRawCssPropDefsFromExpr(openB + 1, closeB);
          }
          for (const vm of commentFreeRaw.matchAll(/(?:^|\s)((?::|v-bind:)style)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
            const attrOff = vm.index + vm[0].indexOf(vm[1]);
            if (!isRealOpenTagAttrPos(rawMarkupCtx, attrOff)) continue;
            const qC = vm[2] !== undefined ? '"' : "'";
            const vVal = vm[2] !== undefined ? vm[2] : vm[3];
            const vStart = vm.index + vm[0].indexOf(qC) + 1;
            collectRawCssPropDefsFromExpr(vStart, vStart + vVal.length);
          }
        }
        if (hasCssInJsHint) {
          for (const [cs, ce] of collectCssInJsCallStyleArgSpans(commentFreeRaw, rawMarkupCtx, allowJsxFile)) {
            collectRawCssPropDefsFromExpr(cs, ce);
          }
        }
        if (hasSvelteDirHint) {
          for (const sd of findSvelteStyleDirectives(commentFreeRaw)) {
            if (!sd.isCustomProp || !isRealOpenTagAttrPos(rawMarkupCtx, sd.start)) continue;
            if (!isFrameworkInternalVar(sd.prop)) {
              definedVars.add(sd.prop);
              if (!varDefLocations.has(sd.prop)) {
                varDefLocations.set(sd.prop, { file: rel, ...offsetToLineAndColumn(commentFreeRaw, sd.start) });
              }
            }
          }
        }
        const rawOuterStrSpans = computeMarkupJsOuterStringSpans(commentFreeRaw, markupOpts, rawMarkupCtx);
        const rawOuterStrMerged = mergeSortedSpans(rawOuterStrSpans.map(([s0, e0]) => [s0 + 1, e0]));
        const isInsideRawOuterStr = (idx) => hasSortedSpanAt(rawOuterStrMerged, idx);
        for (const m of commentFreeRaw.matchAll(/(?:\[\s*(?:["']--([a-zA-Z0-9_-]+)["']|`--([a-zA-Z0-9_-]+)`)(?:\s+(?:as|satisfies)\s+[^\]\n]+)?\s*\]|["']--([a-zA-Z0-9_-]+)["'])\s*:/g)) {
          if (isInsideRawOuterStr(m.index) || !isValidJsObjKeyPos(commentFreeRaw, m.index, markupOpts, rawMarkupCtx)) continue;
          const name = `--${m[1] || m[2] || m[3]}`;
          if (!isFrameworkInternalVar(name)) {
            definedVars.add(name);
            externalOnlyDsCssVars.delete(name);
            noteComponentVarInput(m.index, name);
            if (!varDefLocations.has(name)) varDefLocations.set(name, { file: rel, ...offsetToLineAndColumn(commentFreeRaw, m.index) });
          }
        }
      }
    }
    const maskInlineCssAttrsAndCallsForVarScan = !isStyle
      ? (charsArr, baseSrc, mCtx, alreadyMaskedTplSpans) => {
          const maskDiff = (startOff, cleanStr, repStr) => {
            for (let k = 0; k < cleanStr.length && startOff + k < charsArr.length; k++) {
              if (repStr[k] !== cleanStr[k] && charsArr[startOff + k] !== "\n") {
                charsArr[startOff + k] = " ";
              }
            }
          };
          const isHtmlCase = /\.(?:html?|htm|vue)$/i.test(lowerCf);
          const styleAttrRe = isHtmlCase
            ? /(?<![a-zA-Z0-9_:-])style\s*=\s*(?:"([^"]*)"|'([^']*)')/gi
            : /(?<![a-zA-Z0-9_:-])style\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
          for (const am of baseSrc.matchAll(styleAttrRe)) {
            if (am.index > 0 && baseSrc[am.index - 1] === ":") continue;
            if (!isRealOpenTagAttrPos(mCtx, am.index)) continue;
            const val = am[1] !== undefined ? am[1] : am[2];
            if (!val) continue;
            const qChar = am[1] !== undefined ? '"' : "'";
            const valStart = am.index + am[0].indexOf(qChar) + 1;
            if (lowerCf.endsWith(".svelte") && val.includes("{")) {
              let si = 0;
              let cssQ = null;
              let valBraceCache = null;
              while (si < val.length) {
                const ch = val[si];
                if (cssQ) {
                  if (ch === "\\" && si + 1 < val.length) {
                    const step = quotedEscLen(val, si, val.length);
                    maskRangePreservingLines(charsArr, valStart + si, valStart + si + step);
                    si += step;
                    continue;
                  }
                  if (ch === "{") {
                    const eb = findBalBraceCached(val, si, val.length, (valBraceCache ??= new Map()));
                    if (eb !== -1) {
                      si = eb + 1;
                      continue;
                    }
                  }
                  if (charsArr[valStart + si] !== "\n") charsArr[valStart + si] = " ";
                  if (ch === cssQ || ch === "\n") cssQ = null;
                  si++;
                  continue;
                }
                if (ch === "/" && val[si + 1] === "*") {
                  const cEnd = val.indexOf("*/", si + 2);
                  const stop = cEnd === -1 ? val.length : cEnd + 2;
                  maskRangePreservingLines(charsArr, valStart + si, valStart + stop);
                  si = stop;
                  continue;
                }
                if (ch === "{") {
                  const eb = findBalBraceCached(val, si, val.length, (valBraceCache ??= new Map()));
                  if (eb !== -1) {
                    si = eb + 1;
                    continue;
                  }
                }
                if (ch === '"' || ch === "'") {
                  cssQ = ch;
                  if (charsArr[valStart + si] !== "\n") charsArr[valStart + si] = " ";
                  si++;
                  continue;
                }
                si++;
              }
            } else {
              const rep = maskCssQuotedStringsPreservingLines(stripRawCssCommentsPreservingLines(val));
              maskDiff(valStart, val, rep);
            }
          }
          for (const am of baseSrc.matchAll(/(?<![a-zA-Z0-9_:-])css\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
            if (!isRealOpenTagAttrPos(mCtx, am.index)) continue;
            const val = am[1] !== undefined ? am[1] : am[2];
            if (!val) continue;
            const qChar = am[1] !== undefined ? '"' : "'";
            const valStart = am.index + am[0].indexOf(qChar) + 1;
            const rep = maskCssQuotedStringsPreservingLines(stripRawCssCommentsPreservingLines(val));
            maskDiff(valStart, val, rep);
          }
          const maskExprSpans = (spanS, spanE) => {
            for (const sp of collectTopLevelJsCssStringSpans(baseSrc, spanS, spanE, allowJsxFile)) {
              if (sp.end <= sp.start) continue;
              if (alreadyMaskedTplSpans.some(([ts, te]) => sp.start >= ts && sp.end <= te)) continue;
              const afterTok = baseSrc.slice(sp.fullEnd, Math.min(baseSrc.length, sp.fullEnd + 8));
              if (/^\s*:/.test(afterTok) && isValidJsObjKeyPos(baseSrc, sp.fullStart, markupOpts, mCtx)) continue;
              const rawSlice = baseSrc.slice(sp.start, sp.end);
              const normRaw = sp.isTemplate ? rawSlice : normalizeJsCssQuoteEscapesPreservingOffsets(rawSlice);
              const rep = sp.isTemplate
                ? maskCssQuotedStringsInTemplatePreservingLines(
                    stripCssCommentsInTemplatePreservingLines(normRaw, allowJsxFile),
                    " ",
                    allowJsxFile
                  )
                : maskCssQuotedStringsPreservingLines(stripRawCssCommentsPreservingLines(normRaw));
              maskDiff(sp.start, normRaw, rep);
            }
          };
          for (const sm of baseSrc.matchAll(/(?<![a-zA-Z0-9_:-])(?:style|css|sx)\s*=\s*\{/g)) {
            if (!isRealOpenTagAttrPos(mCtx, sm.index)) continue;
            const openB = baseSrc.indexOf("{", sm.index);
            const closeB = findBalIdx(baseSrc, openB, "{", "}", baseSrc.length, allowJsxFile);
            if (closeB !== -1) maskExprSpans(openB + 1, closeB);
          }
          for (const vm of baseSrc.matchAll(/(?:^|\s)((?::|v-bind:)style)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
            const attrOff = vm.index + vm[0].indexOf(vm[1]);
            if (!isRealOpenTagAttrPos(mCtx, attrOff)) continue;
            const qC = vm[2] !== undefined ? '"' : "'";
            const vVal = vm[2] !== undefined ? vm[2] : vm[3];
            const vStart = vm.index + vm[0].indexOf(qC) + 1;
            maskExprSpans(vStart, vStart + vVal.length);
          }
          for (const [cs, ce] of collectCssInJsCallStyleArgSpans(baseSrc, mCtx, allowJsxFile)) {
            maskExprSpans(cs, ce);
          }
        }
      : null;
    let varUsageSurface;
    if (isStyle) {
      varUsageSurface = maskCssQuotedStringsPreservingLines(commentFreeRaw);
    } else {
      const maskedUsage = maskProseAndDocStringsPreservingLines(commentFreeRaw, {
        ...markupOpts,
        markupCtx: rawMarkupCtx,
        excludeSpans:
          rawStyleRanges.length > 0 || rawCssInJsRanges.length > 0
            ? [...rawStyleRanges, ...rawCssInJsRanges.map((r) => [r.start, r.end])]
            : undefined,
      });
      if (rawStyleRanges.length > 0 || rawCssInJsRanges.length > 0 || hasInlineStyleAttrHint || hasCssInJsHint) {
        const usageChars = maskedUsage.split("");
        for (const [s0, e0] of rawStyleRanges) {
          const cleanStyleSeg = cleanStyleBlockTextPreservingLines(commentFreeRaw.slice(s0, e0), rawJsxStyleStarts.has(s0));
          const rep = maskCssQuotedStringsPreservingLines(stripRawCssCommentsPreservingLines(cleanStyleSeg));
          for (let k = 0; k < rep.length && s0 + k < e0; k++) usageChars[s0 + k] = rep[k];
        }
        const rawTplSpans = rawCssInJsRanges.map((r) => [r.start, r.end]);
        for (const r of rawCssInJsRanges) {
          const rep = maskCssQuotedStringsInTemplatePreservingLines(
            stripCssCommentsInTemplatePreservingLines(commentFreeRaw.slice(r.start, r.end), allowJsxFile),
            " ",
            allowJsxFile
          );
          for (let k = 0; k < rep.length && r.start + k < r.end; k++) usageChars[r.start + k] = rep[k];
        }
        if (hasInlineStyleAttrHint || hasCssInJsHint) {
          maskInlineCssAttrsAndCallsForVarScan(usageChars, commentFreeRaw, rawMarkupCtx, rawTplSpans);
        }
        varUsageSurface = usageChars.join("");
      } else {
        varUsageSurface = maskedUsage;
      }
    }
    if (varUsageSurface.includes("--")) {
      for (const m of varUsageSurface.matchAll(VAR_CALL_RE)) {
        const name = `--${m[1]}`;
        if (!isFrameworkInternalVar(name)) usedVars.add(name);
      }
      for (const m of varUsageSurface.matchAll(TW_VAR_CALL_RE)) {
        const name = `--${m[1]}`;
        if (!isFrameworkInternalVar(name)) usedVars.add(name);
      }
      for (const m of varUsageSurface.matchAll(GET_SET_PROP_VAR_RE)) {
        const name = `--${m[1]}`;
        if (!isFrameworkInternalVar(name)) usedVars.add(name);
      }
    }
    for (const m of varUsageSurface.matchAll(/(?:^|[\s"'`:/!])-?([a-z]+-[a-zA-Z0-9_-]+)/g)) {
      seenUtilityClasses.add(m[1]);
    }
    if (varUsageSurface.includes(":")) {
      for (const m of varUsageSurface.matchAll(/(?:^|[\s"'`:/!])@(?:(?:min|max)-)?([a-zA-Z0-9][a-zA-Z0-9_-]*)(?=(?:\/[a-zA-Z0-9_-]+)?:)/g)) {
        seenUtilityClasses.add(`@${m[1]}`);
      }
      for (const m of varUsageSurface.matchAll(/(?:^|[\s"'`:/!])(?:(?:min|max)-)?([a-zA-Z0-9][a-zA-Z0-9_-]*):/g)) {
        seenUtilityClasses.add(`bp:${m[1]}`);
      }
    }

    let linePreservingSurface = isStyle
      ? (!hasCommentHint && !TOKEN_BLOCK_HEADER_HINT_RE.test(commentFreeRaw)
          ? commentFreeRaw
          : stripTokenBlocksPreservingLines(raw))
      : commentFreeRaw;
    let preSvgStyleSurface = linePreservingSurface;
    const embeddedStyleRanges = [];
    if (!isStyle) {
      if (hasStyleTagHint) {
        const surfChars = linePreservingSurface.split("");
        const styleMarkupCtx = getMarkupCtx(linePreservingSurface);
        for (const blk of extractRealStyleBlocks(linePreservingSurface, styleMarkupCtx, markupOpts)) {
          const inner = cleanStyleBlockTextPreservingLines(blk.text, blk.isJsxStyle);
          const isDng = Boolean(blk.isDangerousHtml);
          embeddedStyleRanges.push({ start: blk.bodyStart, end: blk.bodyEnd, isDangerousHtml: isDng, isJsxStyle: Boolean(blk.isJsxStyle) });
          if (inner.includes("@theme")) {
            for (const tv of extractAtThemeVars(inner, themeFacts)) themeVars.add(tv);
          }
          const strippedInner = isDng
            ? transformStyleJsxCssSpansPreservingJs(blk.text, stripTokenBlocksPreservingLines)
            : stripTokenBlocksPreservingLines(inner);
          for (let k = 0; k < strippedInner.length && blk.bodyStart + k < blk.bodyEnd; k++) {
            surfChars[blk.bodyStart + k] = strippedInner[k];
          }
        }
        linePreservingSurface = surfChars.join("");
        preSvgStyleSurface = linePreservingSurface;
      }
      if (hasSvgHint) {
        const svgCtx = getMarkupCtx(linePreservingSurface);
        const svgRes = stripSvgColorBlocksPreservingLines(linePreservingSurface, markupOpts, svgCtx);
        svgPaletteHits += svgRes.hits;
        linePreservingSurface = svgRes.masked;
      }
      if (hasSwatchHint) {
        const swatchRes = stripSwatchTablesPreservingLines(linePreservingSurface);
        swatchPaletteHits += swatchRes.hits;
        linePreservingSurface = swatchRes.masked;
      }
    }
    const cssInJsRanges =
      !isStyle && hasCssInJsHint
        ? extractCssInJsTemplateRanges(linePreservingSurface, markupOpts ? getMarkupCtx(linePreservingSurface) : null, allowJsxFile)
        : [];
    if (!isStyle && cssInJsRanges.length > 0) {
      const cssCmtChars = linePreservingSurface.split("");
      for (const r of cssInJsRanges) {
        const rep = stripCssCommentsInTemplatePreservingLines(linePreservingSurface.slice(r.start, r.end), allowJsxFile);
        for (let k = 0; k < rep.length && r.start + k < r.end; k++) {
          cssCmtChars[r.start + k] = rep[k];
        }
      }
      linePreservingSurface = cssCmtChars.join("");
    }
    let linePreservingNonVar;
    if (isStyle) {
      const nonVarCss = linePreservingSurface.includes("--")
        ? blankCssCustomPropDeclsPreservingLines(linePreservingSurface)
        : linePreservingSurface;
      linePreservingNonVar = isScssFile && nonVarCss.includes("$") ? blankScssVarDeclsPreservingLines(nonVarCss) : nonVarCss;
    } else if (!linePreservingSurface.includes("--")) {
      linePreservingNonVar = linePreservingSurface;
    } else {
      const nvMarkupCtx = getMarkupCtx(linePreservingSurface);
      const nvChars = linePreservingSurface.split("");
      for (const r of embeddedStyleRanges) {
        const seg = linePreservingSurface.slice(r.start, r.end);
        const sliceRep = r.isDangerousHtml
          ? transformStyleJsxCssSpansPreservingJs(seg, blankCssCustomPropDeclsPreservingLines)
          : blankCssCustomPropDeclsPreservingLines(seg);
        for (let k = 0; k < sliceRep.length && r.start + k < r.end; k++) nvChars[r.start + k] = sliceRep[k];
      }
      if (hasInlineStyleAttrHint) {
        const surfStyleAttrRe = /\.(?:html?|htm|vue)$/i.test(lowerCf)
          ? /(?<![a-zA-Z0-9_:-])style\s*=\s*(?:"([^"]*)"|'([^']*)')/gi
          : /(?<![a-zA-Z0-9_:-])style\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
        for (const attrMatch of linePreservingSurface.matchAll(surfStyleAttrRe)) {
          if (!isRealOpenTagAttrPos(nvMarkupCtx, attrMatch.index)) continue;
          const val = attrMatch[1] !== undefined ? attrMatch[1] : attrMatch[2];
          const qChar = attrMatch[1] !== undefined ? '"' : "'";
          const attrStart = attrMatch.index + attrMatch[0].indexOf(qChar) + 1;
          const attrRep = blankCssCustomPropDeclsPreservingLines(val, { allowBracedExpr: true });
          for (let k = 0; k < attrRep.length && attrStart + k < attrStart + val.length; k++) {
            nvChars[attrStart + k] = attrRep[k];
          }
        }
        for (const attrMatch of linePreservingSurface.matchAll(/(?<![a-zA-Z0-9_:-])css\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
          if (!isRealOpenTagAttrPos(nvMarkupCtx, attrMatch.index)) continue;
          const val = attrMatch[1] !== undefined ? attrMatch[1] : attrMatch[2];
          const qChar = attrMatch[1] !== undefined ? '"' : "'";
          const attrStart = attrMatch.index + attrMatch[0].indexOf(qChar) + 1;
          const noCmt = stripRawCssCommentsPreservingLines(val);
          const attrRep = blankCssCustomPropDeclsPreservingLines(noCmt, { allowBracedExpr: true });
          for (let k = 0; k < val.length && attrStart + k < nvChars.length; k++) {
            if (attrRep[k] !== noCmt[k] && nvChars[attrStart + k] !== "\n") {
              nvChars[attrStart + k] = " ";
            }
          }
        }
      }
      const nvCssInJsSpans = cssInJsRanges.map((tr) => [tr.start, tr.end]);
      const blankRawCssPropDeclsFromExpr = (spanS, spanE) => {
        for (const sp of collectTopLevelJsCssStringSpans(linePreservingSurface, spanS, spanE, allowJsxFile)) {
          if (sp.end <= sp.start) continue;
          if (nvCssInJsSpans.some(([ts, te]) => sp.start >= ts && sp.end <= te)) continue;
          const afterTok = linePreservingSurface.slice(sp.fullEnd, Math.min(linePreservingSurface.length, sp.fullEnd + 8));
          if (/^\s*:/.test(afterTok) && isValidJsObjKeyPos(linePreservingSurface, sp.fullStart, markupOpts, nvMarkupCtx)) continue;
          const rawSlice = linePreservingSurface.slice(sp.start, sp.end);
          const noCmt = sp.isTemplate
            ? normalizeJsCssQuoteEscapesPreservingOffsets(stripCssCommentsInTemplatePreservingLines(rawSlice, allowJsxFile))
            : stripRawCssCommentsPreservingLines(normalizeJsCssQuoteEscapesPreservingOffsets(rawSlice));
          const afterCust = blankCssCustomPropDeclsPreservingLines(noCmt, sp.isTemplate ? { allowTemplateExpr: true, allowJsx: allowJsxFile } : {});
          for (let k = 0; k < rawSlice.length && sp.start + k < nvChars.length; k++) {
            if (afterCust[k] !== noCmt[k] && nvChars[sp.start + k] !== "\n") {
              nvChars[sp.start + k] = " ";
            }
          }
        }
      };
      if (hasInlineStyleAttrHint) {
        for (const sm of linePreservingSurface.matchAll(/(?<![a-zA-Z0-9_:-])(?:style|css|sx)\s*=\s*\{/g)) {
          if (!isRealOpenTagAttrPos(nvMarkupCtx, sm.index)) continue;
          const openB = linePreservingSurface.indexOf("{", sm.index);
          const closeB = findBalIdx(linePreservingSurface, openB, "{", "}", linePreservingSurface.length, allowJsxFile);
          if (closeB !== -1) blankRawCssPropDeclsFromExpr(openB + 1, closeB);
        }
        for (const vm of linePreservingSurface.matchAll(/(?:^|\s)((?::|v-bind:)style)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
          const attrOff = vm.index + vm[0].indexOf(vm[1]);
          if (!isRealOpenTagAttrPos(nvMarkupCtx, attrOff)) continue;
          const qC = vm[2] !== undefined ? '"' : "'";
          const vVal = vm[2] !== undefined ? vm[2] : vm[3];
          const vStart = vm.index + vm[0].indexOf(qC) + 1;
          blankRawCssPropDeclsFromExpr(vStart, vStart + vVal.length);
        }
      }
      if (hasCssInJsHint) {
        for (const [cs, ce] of collectCssInJsCallStyleArgSpans(linePreservingSurface, nvMarkupCtx, allowJsxFile)) {
          blankRawCssPropDeclsFromExpr(cs, ce);
        }
      }
      if (hasSvelteDirHint) {
        for (const sd of findSvelteStyleDirectives(linePreservingSurface)) {
          if (!sd.isCustomProp || !isRealOpenTagAttrPos(nvMarkupCtx, sd.start)) continue;
          maskRangePreservingLines(nvChars, sd.valStart, sd.valEnd);
        }
      }
      const nvJoined = nvChars.join("");
      const nvTplBlanked = hasCssInJsHint
        ? blankStyledTemplateCustomPropsPreservingLines(nvJoined, getMarkupCtx(nvJoined), markupOpts)
        : nvJoined;
      linePreservingNonVar = blankJsCustomPropEntriesPreservingLines(nvTplBlanked, markupOpts, getMarkupCtx(nvTplBlanked));
    }
    if (linePreservingNonVar.includes("--")) {
      let varRefSurface;
      if (isStyle) {
        varRefSurface = maskCssQuotedStringsPreservingLines(stripRawCssCommentsPreservingLines(linePreservingNonVar));
      } else {
        const refMarkupCtx = getMarkupCtx(linePreservingNonVar);
        const maskedRefs = maskProseAndDocStringsPreservingLines(linePreservingNonVar, {
          ...markupOpts,
          markupCtx: refMarkupCtx,
          excludeSpans:
            embeddedStyleRanges.length > 0 || cssInJsRanges.length > 0
              ? [...embeddedStyleRanges, ...cssInJsRanges].map((r) => [r.start, r.end])
              : undefined,
        });
        if (embeddedStyleRanges.length > 0 || cssInJsRanges.length > 0 || hasInlineStyleAttrHint || hasCssInJsHint) {
          const refChars = maskedRefs.split("");
          for (const r of embeddedStyleRanges) {
            const seg = linePreservingNonVar.slice(r.start, r.end);
            const rep = r.isDangerousHtml
              ? stripRawCssCommentsPreservingLines(cleanStyleBlockTextPreservingLines(seg, true, true))
              : maskCssQuotedStringsPreservingLines(stripRawCssCommentsPreservingLines(seg));
            for (let k = 0; k < rep.length && r.start + k < r.end; k++) refChars[r.start + k] = rep[k];
          }
          for (const r of cssInJsRanges) {
            const rep = maskCssQuotedStringsInTemplatePreservingLines(linePreservingNonVar.slice(r.start, r.end), " ", allowJsxFile);
            for (let k = 0; k < rep.length && r.start + k < r.end; k++) refChars[r.start + k] = rep[k];
          }
          if (hasInlineStyleAttrHint || hasCssInJsHint) {
            maskInlineCssAttrsAndCallsForVarScan(
              refChars,
              linePreservingNonVar,
              refMarkupCtx,
              cssInJsRanges.map((r) => [r.start, r.end])
            );
          }
          varRefSurface = refChars.join("");
        } else {
          varRefSurface = maskedRefs;
        }
      }
      let varRefsInFile = 0;
      // Property lookback reads the unmasked text (quoted JS keys such as "background-color" survive there).
      const propLookback = linePreservingNonVar.length === varRefSurface.length ? linePreservingNonVar : varRefSurface;
      for (const m of varRefSurface.matchAll(VAR_CALL_RE)) {
        if (valueAtIsColorBearing(propLookback, m.index)) varRefsInFile++;
        const name = `--${m[1]}`;
        if (!isFrameworkInternalVar(name) && PRIMITIVE_VAR_NAME_RE.test(name)) {
          primitiveVarsUsed.add(name);
        }
      }
      for (const m of varRefSurface.matchAll(TW_VAR_CALL_RE)) {
        if (twVarCallIsColor(m[0])) varRefsInFile++;
        const name = `--${m[1]}`;
        if (!isFrameworkInternalVar(name) && PRIMITIVE_VAR_NAME_RE.test(name)) {
          primitiveVarsUsed.add(name);
        }
      }
      colorTokenRefs += varRefsInFile;
    }
    // CSS-in-JS tagged templates: `color: ${({ theme }) => theme.colors.fg};` binds the colour to the theme, the
    // styled-components / emotion equivalent of var(--fg). Custom-property definitions are already blanked here.
    for (const r of cssInJsRanges) {
      const tpl = linePreservingNonVar.slice(r.start, r.end);
      for (let i = tpl.indexOf("${"); i !== -1; ) {
        const close = findBalIdx(tpl, i + 1, "{", "}", tpl.length, allowJsxFile);
        if (close === -1) break;
        if (THEME_TOKEN_EXPR_RE.test(tpl.slice(i + 2, close)) && valueAtIsColorBearing(tpl, i)) colorTokenRefs++;
        i = tpl.indexOf("${", close + 1);
      }
    }

    const rawCssAttrAndCallRanges = [];
    if (!isStyle && (hasInlineStyleAttrHint || hasCssInJsHint)) {
      const nvCtxForRanges = getMarkupCtx(linePreservingNonVar);
      if (hasInlineStyleAttrHint) {
        for (const am of linePreservingNonVar.matchAll(/(?<![a-zA-Z0-9_:-])css\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
          if (!isRealOpenTagAttrPos(nvCtxForRanges, am.index)) continue;
          const val = am[1] !== undefined ? am[1] : am[2];
          const qChar = am[1] !== undefined ? '"' : "'";
          const valStart = am.index + am[0].indexOf(qChar) + 1;
          if (val.length > 0) {
            rawCssAttrAndCallRanges.push({ start: valStart, end: valStart + val.length, isTemplate: false, isJsString: false });
          }
        }
        for (const sm of linePreservingNonVar.matchAll(/(?<![a-zA-Z0-9_:-])(style|sx|css)\s*=\s*\{/gi)) {
          const attrName = sm[1];
          if (/^(?:style|sx|css)$/i.test(attrName) && attrName !== attrName.toLowerCase()) continue;
          if (!isRealOpenTagAttrPos(nvCtxForRanges, sm.index)) continue;
          const openB = linePreservingNonVar.indexOf("{", sm.index);
          const closeB = findBalIdx(linePreservingNonVar, openB, "{", "}", linePreservingNonVar.length, allowJsxFile);
          if (closeB === -1) continue;
          for (const sp of collectTopLevelJsCssStringSpans(linePreservingNonVar, openB + 1, closeB, allowJsxFile)) {
            if (sp.end <= sp.start) continue;
            if (cssInJsRanges.some((tr) => sp.start >= tr.start && sp.end <= tr.end)) continue;
            rawCssAttrAndCallRanges.push({ start: sp.start, end: sp.end, isTemplate: Boolean(sp.isTemplate), isJsString: !sp.isTemplate });
          }
        }
        for (const vm of linePreservingNonVar.matchAll(/(?:^|\s)(?::|v-bind:)style\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
          const attrOff = vm.index + vm[0].search(/[:v]/i);
          if (!isRealOpenTagAttrPos(nvCtxForRanges, attrOff)) continue;
          const vVal = vm[1] !== undefined ? vm[1] : vm[2];
          if (!vVal) continue;
          const qChar = vm[1] !== undefined ? '"' : "'";
          const vStart = vm.index + vm[0].indexOf(qChar) + 1;
          for (const sp of collectTopLevelJsCssStringSpans(linePreservingNonVar, vStart, vStart + vVal.length, allowJsxFile)) {
            if (sp.end <= sp.start) continue;
            if (cssInJsRanges.some((tr) => sp.start >= tr.start && sp.end <= tr.end)) continue;
            const afterTok = linePreservingNonVar.slice(sp.fullEnd, Math.min(linePreservingNonVar.length, sp.fullEnd + 8));
            if (/^\s*:/.test(afterTok) && isValidJsObjKeyPos(linePreservingNonVar, sp.fullStart, markupOpts, nvCtxForRanges)) continue;
            rawCssAttrAndCallRanges.push({ start: sp.start, end: sp.end, isTemplate: Boolean(sp.isTemplate), isJsString: !sp.isTemplate });
          }
        }
      }
      if (hasCssInJsHint) {
        const seenCallSpanStarts = new Set();
        const pushCallSpanIfStyle = (argStart, argEnd) => {
          for (const sp of collectTopLevelJsCssStringSpans(linePreservingNonVar, argStart, argEnd, allowJsxFile)) {
            if (sp.end <= sp.start || seenCallSpanStarts.has(sp.start)) continue;
            if (cssInJsRanges.some((tr) => sp.start >= tr.start && sp.end <= tr.end)) continue;
            const afterTok = linePreservingNonVar.slice(sp.fullEnd, Math.min(linePreservingNonVar.length, sp.fullEnd + 8));
            if (/^\s*:/.test(afterTok) && isValidJsObjKeyPos(linePreservingNonVar, sp.fullStart, markupOpts, nvCtxForRanges)) continue;
            seenCallSpanStarts.add(sp.start);
            rawCssAttrAndCallRanges.push({ start: sp.start, end: sp.end, isTemplate: Boolean(sp.isTemplate), isJsString: !sp.isTemplate });
          }
        };
        for (const [cs, ce] of collectCssInJsCallStyleArgSpans(linePreservingNonVar, nvCtxForRanges, allowJsxFile)) {
          pushCallSpanIfStyle(cs, ce);
        }
      }
    }
    const styleTagRangesForTw = isStyle
      ? []
      : [
          ...embeddedStyleRanges.map((r) => [r.start, r.end, Boolean(r.isDangerousHtml)]),
          ...cssInJsRanges.map((r) => [r.start, r.end, false, true, true]),
          ...rawCssAttrAndCallRanges.map((r) => [r.start, r.end, false, Boolean(r.isJsString || r.isTemplate), Boolean(r.isTemplate)]),
        ];
    let twInputSurface = isStyle
      ? linePreservingNonVar
      : hasSwatchHint
      ? stripSwatchTablesPreservingLines(preSvgStyleSurface).masked
      : preSvgStyleSurface;
    if (!isStyle && styleTagRangesForTw.length > 0) {
      const twInChars = twInputSurface.split("");
      for (const [s0, e0] of styleTagRangesForTw) {
        for (let k = s0; k < e0 && k < twInChars.length && k < linePreservingNonVar.length; k++) {
          twInChars[k] = linePreservingNonVar[k];
        }
      }
      twInputSurface = twInChars.join("");
    }
    const { text: twScanSurface, rawStarts: twRawStarts, rawEnds: twRawEnds } = buildTailwindScanSurfaceWithMapPreservingLines(
      twInputSurface,
      isStyle,
      markupOpts,
      styleTagRangesForTw
    );
    for (const tm of twScanSurface.matchAll(TW_UTIL_COUNT_RE)) {
      const util = tm[1];
      twUtilityClassCounts.set(util, (twUtilityClassCounts.get(util) || 0) + 1);
    }
    const twHasBracket = twScanSurface.includes("[");
    let linePreservingNonTw = linePreservingNonVar;
    if (twHasBracket) {
      const nonTwChars = linePreservingNonVar.split("");
      for (const m of twScanSurface.matchAll(TW_ARB_COLOR_RE)) {
        if (!isHardcodedTwArbitraryColor(m[1]) && !isTokenizedTwArbitraryColor(m[1])) continue;
        const ms = m.index;
        const me = ms + m[0].length;
        const rawS = twRawStarts && twRawStarts[ms] != null ? Math.min(ms, twRawStarts[ms]) : ms;
        const rawE = twRawEnds && me > ms && twRawEnds[me - 1] != null ? Math.max(me, twRawEnds[me - 1]) : me;
        maskRangePreservingLines(nonTwChars, rawS, rawE);
      }
      for (const [vs, ve] of scanTwHashVariantSpans(twScanSurface)) {
        const rawS = twRawStarts && twRawStarts[vs] != null ? Math.min(vs, twRawStarts[vs]) : vs;
        const rawE = twRawEnds && ve > vs && twRawEnds[ve - 1] != null ? Math.max(ve, twRawEnds[ve - 1]) : ve;
        maskRangePreservingLines(nonTwChars, rawS, rawE);
      }
      linePreservingNonTw = nonTwChars.join("");
    }
    const fileCiFindings = [];
    let fileColorDrift = 0;
    if (linePreservingNonTw.includes("#") || linePreservingNonTw.includes("\\") || CSS_COLOR_FN_HINT_RE.test(linePreservingNonTw)) {
      const rawCssTemplateRanges = rawCssAttrAndCallRanges.filter((r) => r.isTemplate);
      const preColorSurface = maskNonColorHashContextsPreservingLines(
        linePreservingNonTw,
        isStyle,
        [...embeddedStyleRanges, ...cssInJsRanges, ...rawCssAttrAndCallRanges],
        embeddedStyleRanges,
        [...cssInJsRanges, ...rawCssTemplateRanges],
        markupOpts
      );
      const colorScanSurface = isStyle
        ? preColorSurface
        : maskCssUrlsPreservingLines(
            extractImportantStyleSurfacePreservingLines(preColorSurface, false, {
              ...(markupOpts || {}),
              markupCtx: getMarkupCtx(preColorSurface),
            })
          );

      let dynColorRawSource = null;
      const ensureDynColorRawSource = () => {
        if (dynColorRawSource === null) {
          dynColorRawSource = buildDynColorRawSource(preColorSurface, commentFreeRaw, isStyle, rawMarkupCtx, markupOpts);
        }
        return dynColorRawSource;
      };
      const maskRealCssVarCallsPreservingLines = (str, baseOff) => {
        const s = String(str || "");
        const chars = s.split("");
        const re = /\bvar\s*\(\s*--/gi;
        let pos = 0;
        let vm;
        while ((vm = re.exec(s)) !== null) {
          if (vm.index < pos) continue;
          if (vm.index > 0 && /[a-zA-Z0-9_-]/.test(s[vm.index - 1])) continue;
          const openIdx = s.indexOf("(", vm.index);
          const closeIdx = findBalancedCssParenEnd(s, openIdx);
          if (closeIdx === -1) continue;
          const rawSrc = ensureDynColorRawSource();
          const absVs = baseOff + vm.index;
          if (!isStyle && rawSrc && absVs < rawSrc.length && !/^var\s*\(/i.test(rawSrc.slice(absVs, absVs + 16))) {
            pos = closeIdx + 1;
            re.lastIndex = pos;
            continue;
          }
          let d = 0;
          let q = null;
          let commaIdx = -1;
          for (let k = openIdx + 1; k < closeIdx; k++) {
            const ch = s[k];
            if (q) {
              if (ch === "\\" && k + 1 < closeIdx) {
                k += k + 2 < closeIdx && s[k + 1] === "\r" && s[k + 2] === "\n" ? 2 : 1;
              } else if (ch === q) q = null;
              continue;
            }
            if (ch === "\\" && k + 1 < closeIdx) {
              k += k + 2 < closeIdx && s[k + 1] === "\r" && s[k + 2] === "\n" ? 2 : 1;
              continue;
            }
            if (ch === '"' || ch === "'") { q = ch; continue; }
            if (ch === "(") d++;
            else if (ch === ")" && d > 0) d--;
            else if (ch === "," && d === 0) { commaIdx = k; break; }
          }
          if (commaIdx !== -1) {
            maskRangePreservingLines(chars, commaIdx, closeIdx);
          }
          pos = closeIdx + 1;
          re.lastIndex = pos;
        }
        return chars.join("");
      };
      const hexSpansInFile = [];
      let colorNoVarSurface = null;
      const isInMaskedCssVarFallback = (idx, endIdx) => {
        if (colorNoVarSurface === null) {
          colorNoVarSurface = /\bvar\s*\(\s*--/i.test(colorScanSurface)
            ? maskRealCssVarCallsPreservingLines(colorScanSurface, 0)
            : colorScanSurface;
        }
        return colorNoVarSurface.slice(idx, endIdx).trim() === "";
      };
      for (const m of colorScanSurface.matchAll(CSS_DECL_HEX_COLOR_RE)) {
        hexSpansInFile.push([m.index, m.index + m[0].length]);
        if (
          hardcodedColorExemption(commentFreeRaw, m.index, m.index + m[0].length, { filePath: cf }) ||
          isInMaskedCssVarFallback(m.index, m.index + m[0].length)
        ) {
          continue;
        }
        fileColorDrift++;
        const norm = normalizeHexKey(m[0]);
        if (norm) hardcodedHexSet.add(norm);
        const finding = {
          file: rel,
          ...offsetToLineAndColumn(colorScanSurface, m.index),
          ruleId: "dsaf/hardcoded-color",
          tier: "reflex",
          severity: "warning",
          message: `Hardcoded hex color \`${m[0]}\` outside token definitions.`,
        };
        driftMetaByFinding.set(finding, { kind: "color", expr: m[0] });
        fileCiFindings.push(finding);
      }
      const hexSpansSorted = [...hexSpansInFile].sort((a, b) => a[0] - b[0]);
      const hasContainedHexSpan = (a, b) => {
        let lo = 0;
        let hi = hexSpansSorted.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (hexSpansSorted[mid][0] < a) lo = mid + 1;
          else hi = mid;
        }
        for (let k = lo; k < hexSpansSorted.length && hexSpansSorted[k][0] < b; k++) {
          if (hexSpansSorted[k][1] <= b) return true;
        }
        return false;
      };
      const emitHardcodedColorFns = (sliceText, baseOff, depth = 0) => {
        if (depth > 16 || !sliceText) return;
        for (const m of findHardcodedColorFunctions(sliceText)) {
          const absIndex = baseOff + m.index;
          const absEnd = absIndex + m.text.length;
          const mAbs = { index: absIndex, text: m.text };
          const dynColor = isDynamicColorFnMatchTokenized(mAbs, ensureDynColorRawSource(), {
            isStyle,
            isSvelte: lowerCf.endsWith(".svelte"),
            allowJsx: allowJsxFile,
            source: commentFreeRaw,
          });
          if (dynColor.tokenized) {
            if (depth === 0) unresolvedDynamicCount++;
            continue;
          }
          if (hasContainedHexSpan(absIndex, absEnd)) {
            const fnHeadM = /^([a-z-]+)\s*\(/i.exec(m.text);
            const fnName = fnHeadM ? fnHeadM[1].toLowerCase() : "";
            if (fnName === "color-mix" || fnName === "light-dark") {
              const openRel = m.text.indexOf("(");
              if (openRel !== -1 && m.text.endsWith(")")) {
                const innerStart = openRel + 1;
                const innerText = m.text.slice(innerStart, -1);
                emitHardcodedColorFns(
                  maskRealCssVarCallsPreservingLines(innerText, absIndex + innerStart),
                  absIndex + innerStart,
                  depth + 1
                );
              }
            }
            continue;
          }
          if (
            hardcodedColorExemption(commentFreeRaw, absIndex, absEnd, { filePath: cf }) ||
            isInMaskedCssVarFallback(absIndex, absEnd)
          ) {
            continue;
          }
          fileColorDrift++;
          const finding = {
            file: rel,
            ...offsetToLineAndColumn(colorScanSurface, absIndex),
            ruleId: "dsaf/hardcoded-color",
            tier: "reflex",
            severity: "warning",
            message: `Hardcoded functional color \`${dynColor.displayText}\` outside token definitions.`,
          };
          driftMetaByFinding.set(finding, { kind: "color", expr: dynColor.displayText });
          fileCiFindings.push(finding);
        }
      };
      if (CSS_COLOR_FN_HINT_RE.test(colorScanSurface)) {
        emitHardcodedColorFns(colorScanSurface, 0, 0);
      }
      hardcodedColorHits += fileColorDrift;
    }

    let fileImportantHits = 0;
    if (IMPORTANT_HINT_RE.test(linePreservingNonVar) || (lowerCf.endsWith(".svelte") && /\|important\b/i.test(linePreservingNonVar))) {
      const impSurface = maskCssUrlsPreservingLines(
        extractImportantStyleSurfacePreservingLines(
          linePreservingNonVar,
          isStyle,
          isStyle ? markupOpts || {} : { ...(markupOpts || {}), markupCtx: getMarkupCtx(linePreservingNonVar) }
        )
      );
      for (const m of impSurface.matchAll(IMPORTANT_OVERRIDE_RE)) {
        fileImportantHits++;
        fileCiFindings.push({
          file: rel,
          ...offsetToLineAndColumn(impSurface, m.index),
          ruleId: "dsaf/important-override",
          tier: "reflex",
          severity: "warning",
          message: "Disallowed `!important` override.",
        });
      }
      importantCount += fileImportantHits;
    }

    let fileOffGrid = 0;
    if (
      isStyle
        ? PX_OR_AT_QUERY_HINT_RE.test(linePreservingNonVar)
        : PX_OR_AT_QUERY_HINT_RE.test(linePreservingNonVar) ||
          hasInlineStyleAttrHint ||
          hasCssInJsHint ||
          hasSvelteDirHint ||
          hasStyleTagHint
    ) {
      const scanCssSpacingSlice = (sliceText, baseOffset) => {
        const maskedSlice = extractStyleQueryVarsAndMaskPreludes(maskCssQuotedStringsPreservingLines(sliceText), usedVars);
        for (const m of maskedSlice.matchAll(/(?<![a-zA-Z0-9_$@:-])([a-zA-Z-]+)\s*:\s*((?:[^#;{}]|#\{[^{}]*\}|#(?!\{))+)/g)) {
          if (!SPACING_RADIUS_CSS_PROP_RE.test(m[1])) continue;
          for (const pxm of spacingLengths(stripCssVarsAndFallbacks(m[2]))) {
            const n = pxm.px;
            if (isOffGridPxValue(n)) {
              fileOffGrid++;
              const finding = {
                file: rel,
                ...offsetToLineAndColumn(linePreservingNonVar, baseOffset + m.index),
                ruleId: "dsaf/off-grid-spacing",
                tier: "reflex",
                severity: "warning",
                message: `Off-grid spacing \`${m[1]}: ${pxm.label}\`${pxm.note}; use 4px/8px grid token.`,
              };
              driftMetaByFinding.set(finding, {
                kind: /radius/i.test(m[1]) ? "radius" : "spacing",
                px: n,
                expr: `${n}px`,
              });
              fileCiFindings.push(finding);
            }
          }
        }
      };
      const scanHtmlStyleAttr = (attrVal, attrStart) => {
        for (const d of splitCssStyleDecls(stripRawCssCommentsPreservingLines(attrVal))) {
          if (!SPACING_RADIUS_CSS_PROP_RE.test(d.prop)) continue;
          const resolvedVal = extractHtmlStyleValForSpacing(d.val);
          for (const pxm of spacingLengths(stripCssVarsAndFallbacks(resolvedVal))) {
            const n = pxm.px;
            if (isOffGridPxValue(n)) {
              fileOffGrid++;
              const finding = {
                file: rel,
                ...offsetToLineAndColumn(linePreservingNonVar, attrStart + d.offset),
                ruleId: "dsaf/off-grid-spacing",
                tier: "reflex",
                severity: "warning",
                message: `Off-grid spacing \`${d.prop}: ${pxm.label}\`${pxm.note}; use 4px/8px grid token.`,
              };
              driftMetaByFinding.set(finding, {
                kind: /radius/i.test(d.prop) ? "radius" : "spacing",
                px: n,
                expr: `${n}px`,
              });
              fileCiFindings.push(finding);
            }
          }
        }
      };
      if (isStyle) {
        scanCssSpacingSlice(
          linePreservingNonVar.includes("@apply") ? maskAtApplyDeclsPreservingLines(linePreservingNonVar) : linePreservingNonVar,
          0
        );
      } else {
        const scanCssTemplateSpacingSlice = (rawTplText, baseOffset) => {
          const cleanTpl = maskAtApplyDeclsPreservingLines(
            normalizeJsCssQuoteEscapesPreservingOffsets(stripCssCommentsInTemplatePreservingLines(rawTplText, allowJsxFile))
          );
          const tplChars = cleanTpl.split("");
          const placeholders = [];
          for (let k = 0; k < cleanTpl.length; k++) {
            if (cleanTpl[k] === "\\" && k + 1 < cleanTpl.length) {
              k++;
              continue;
            }
            if (cleanTpl[k] === "$" && cleanTpl[k + 1] === "{") {
              const endB = findBalIdx(cleanTpl, k + 1, "{", "}", cleanTpl.length, allowJsxFile);
              if (endB === -1) break;
              const expr = cleanTpl.slice(k + 2, endB);
              const resolved = stripCssVarsAndFallbacks(extractSpacingValueBranches(expr, { unwrapQuotedStrings: true }));
              placeholders.push({ start: k, end: endB + 1, val: resolved });
              maskRangePreservingLines(tplChars, k, endB + 1);
              tplChars[k] = "_";
              k = endB;
            }
          }
          const maskedTpl = extractStyleQueryVarsAndMaskPreludes(maskCssQuotedStringsPreservingLines(tplChars.join("")), usedVars);
          for (const m of maskedTpl.matchAll(/(?<![a-zA-Z0-9_$@:-])([a-zA-Z-]+)\s*:\s*((?:[^#;{}]|#\{[^{}]*\}|#(?!\{))+)/g)) {
            if (!SPACING_RADIUS_CSS_PROP_RE.test(m[1])) continue;
            const valStart = m.index + m[0].length - m[2].length;
            const valEnd = m.index + m[0].length;
            const expandedParts = [];
            let cursor = valStart;
            for (const ph of placeholders) {
              if (ph.start >= valStart && ph.start < valEnd && maskedTpl[ph.start] === "_") {
                if (ph.start > cursor) expandedParts.push(m[2].slice(cursor - valStart, ph.start - valStart));
                const pxM = /^px\b/i.exec(maskedTpl.slice(ph.end, valEnd));
                if (pxM) {
                  expandedParts.push(attachPxToBareNumbers(ph.val));
                  cursor = ph.end + pxM[0].length;
                } else {
                  expandedParts.push(ph.val);
                  cursor = ph.end;
                }
              }
            }
            if (cursor < valEnd) expandedParts.push(m[2].slice(cursor - valStart));
            const expandedVal = expandedParts.join("");
            for (const pxm of spacingLengths(stripCssVarsAndFallbacks(expandedVal))) {
              const n = pxm.px;
              if (isOffGridPxValue(n)) {
                fileOffGrid++;
                const finding = {
                  file: rel,
                  ...offsetToLineAndColumn(linePreservingNonVar, baseOffset + m.index),
                  ruleId: "dsaf/off-grid-spacing",
                  tier: "reflex",
                  severity: "warning",
                  message: `Off-grid spacing \`${m[1]}: ${pxm.label}\`${pxm.note}; use 4px/8px grid token.`,
                };
                driftMetaByFinding.set(finding, {
                  kind: /radius/i.test(m[1]) ? "radius" : "spacing",
                  px: n,
                  expr: `${n}px`,
                });
                fileCiFindings.push(finding);
              }
            }
          }
        };
        const hasAnySpacingSurfaceWork =
          embeddedStyleRanges.length > 0 || cssInJsRanges.length > 0 || hasInlineStyleAttrHint || hasCssInJsHint || hasSvelteDirHint;
        if (hasAnySpacingSurfaceWork) {
          const jsChars = linePreservingNonVar.split("");
          for (const r of embeddedStyleRanges) {
            if (r.isJsxStyle || r.isDangerousHtml) {
              const rawBlock = commentFreeRaw.slice(r.start, r.end);
              let innerStart = 0;
              let innerEnd = rawBlock.length;
              while (innerStart < innerEnd && /\s/.test(rawBlock[innerStart])) innerStart++;
              while (innerEnd > innerStart && /\s/.test(rawBlock[innerEnd - 1])) innerEnd--;
              if (!r.isDangerousHtml && rawBlock[innerStart] === "{") {
                const closeB = findBalIdx(rawBlock, innerStart, "{", "}", innerEnd, allowJsxFile);
                if (closeB === innerEnd - 1) {
                  innerStart++;
                  innerEnd--;
                }
              }
              const jsxCssSpans = collectTopLevelJsCssStringSpans(rawBlock, innerStart, innerEnd, allowJsxFile);
              if (jsxCssSpans.length > 0) {
                for (const sp of jsxCssSpans) {
                  if (sp.end <= sp.start) continue;
                  const afterTok = rawBlock.slice(sp.fullEnd, Math.min(rawBlock.length, sp.fullEnd + 8));
                  if (/^\s*:/.test(afterTok) && isValidJsObjKeyPos(rawBlock, sp.fullStart)) continue;
                  const spRaw = rawBlock.slice(sp.start, sp.end);
                  if (sp.isTemplate) {
                    const noCmt = stripCssCommentsInTemplatePreservingLines(spRaw, allowJsxFile);
                    let workTok = noCmt;
                    if (noCmt.includes("{") && /:\s*(?:root|host)\b|@(?:theme|property)\b|\[data-theme\b|\.(?:dark|light)\b/i.test(noCmt)) {
                      const workChars = noCmt.split("");
                      for (const [es, ee] of sp.exprSpans || []) {
                        const sRel = es - sp.start;
                        const eRel = ee - sp.start;
                        for (let k = Math.max(0, sRel); k < Math.min(workChars.length, eRel); k++) {
                          if (workChars[k] !== "\n") workChars[k] = "_";
                        }
                      }
                      const maskedForTok = workChars.join("");
                      const strippedTok = stripTokenBlocksPreservingLines(maskedForTok);
                      const outChars = noCmt.split("");
                      for (let k = 0; k < maskedForTok.length && k < outChars.length; k++) {
                        if (strippedTok[k] !== maskedForTok[k] && outChars[k] !== "\n") outChars[k] = " ";
                      }
                      for (const [es, ee] of sp.exprSpans || []) {
                        const sRel = es - sp.start;
                        const eRel = ee - sp.start;
                        let pk = sRel - 1;
                        while (pk >= 0 && /\s/.test(maskedForTok[pk])) pk--;
                        let nk = eRel;
                        while (nk < maskedForTok.length && /\s/.test(maskedForTok[nk])) nk++;
                        if (
                          (pk >= 0 && strippedTok[pk] !== maskedForTok[pk]) ||
                          (nk < maskedForTok.length && strippedTok[nk] !== maskedForTok[nk])
                        ) {
                          maskRangePreservingLines(outChars, Math.max(0, sRel), Math.min(outChars.length, eRel));
                        }
                      }
                      workTok = outChars.join("");
                    }
                    const cleanTpl = blankCssCustomPropDeclsPreservingLines(workTok, { allowTemplateExpr: true, allowJsx: allowJsxFile });
                    scanCssTemplateSpacingSlice(cleanTpl, r.start + sp.start);
                  } else {
                    const noCmt = stripRawCssCommentsPreservingLines(normalizeJsCssQuoteEscapesPreservingOffsets(spRaw));
                    const cleanStr = blankCssCustomPropDeclsPreservingLines(stripTokenBlocksPreservingLines(noCmt));
                    scanCssSpacingSlice(maskAtApplyDeclsPreservingLines(cleanStr), r.start + sp.start);
                  }
                }
              } else {
                const rawStyleSeg = linePreservingNonVar.slice(r.start, r.end);
                const cssSpacingSeg = r.isDangerousHtml ? cleanStyleBlockTextPreservingLines(rawStyleSeg, true) : rawStyleSeg;
                scanCssSpacingSlice(maskAtApplyDeclsPreservingLines(cssSpacingSeg), r.start);
              }
            } else {
              const rawStyleSeg = linePreservingNonVar.slice(r.start, r.end);
              scanCssSpacingSlice(maskAtApplyDeclsPreservingLines(rawStyleSeg), r.start);
            }
            maskRangePreservingLines(jsChars, r.start, r.end);
          }
          for (const r of cssInJsRanges) {
            scanCssTemplateSpacingSlice(linePreservingNonVar.slice(r.start, r.end), r.start);
            maskRangePreservingLines(jsChars, r.start, r.end);
          }
          const spacingMarkupCtx = getMarkupCtx(linePreservingNonVar);
          if (hasInlineStyleAttrHint) {
            for (const attrMatch of linePreservingNonVar.matchAll(/[a-zA-Z][a-zA-Z0-9_:-]*-style\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
              if (!isRealOpenTagAttrPos(spacingMarkupCtx, attrMatch.index)) continue;
              maskRangePreservingLines(jsChars, attrMatch.index, attrMatch.index + attrMatch[0].length);
            }
          }
          if (hasSvelteDirHint) {
            for (const dirMatch of linePreservingNonVar.matchAll(/(?<![a-zA-Z0-9_-])style:([a-z][a-z0-9-]*)(?:\|important)?\s*=\s*(?:"([^"]*)"|'([^']*)'|\{)/gi)) {
              if (!isRealOpenTagAttrPos(spacingMarkupCtx, dirMatch.index)) continue;
              const propName = dirMatch[1];
              const quotedVal = dirMatch[2] ?? dirMatch[3] ?? null;
              let valText = quotedVal;
              let matchEnd = dirMatch.index + dirMatch[0].length;
              if (valText === null) {
                const openB = dirMatch.index + dirMatch[0].length - 1;
                const endB = findBalIdx(linePreservingNonVar, openB, "{", "}", linePreservingNonVar.length, allowJsxFile);
                const k = endB === -1 ? linePreservingNonVar.length : endB + 1;
                valText = linePreservingNonVar.slice(openB + 1, Math.max(openB + 1, k - 1));
                matchEnd = k;
              }
              if (SPACING_RADIUS_CSS_PROP_RE.test(propName) && valText) {
                const branchVal =
                  quotedVal !== null
                    ? valText.includes("{")
                      ? extractHtmlStyleValForSpacing(valText)
                      : valText
                    : extractSpacingValueBranches(valText, { unwrapQuotedStrings: true });
                for (const pxm of spacingLengths(stripCssVarsAndFallbacks(branchVal))) {
                  const n = pxm.px;
                  if (isOffGridPxValue(n)) {
                    fileOffGrid++;
                    const finding = {
                      file: rel,
                      ...offsetToLineAndColumn(linePreservingNonVar, dirMatch.index),
                      ruleId: "dsaf/off-grid-spacing",
                      tier: "reflex",
                      severity: "warning",
                      message: `Off-grid spacing \`${propName}: ${pxm.label}\`${pxm.note}; use 4px/8px grid token.`,
                    };
                    driftMetaByFinding.set(finding, {
                      kind: /radius/i.test(propName) ? "radius" : "spacing",
                      px: n,
                      expr: `${n}px`,
                    });
                    fileCiFindings.push(finding);
                  }
                }
              }
              maskRangePreservingLines(jsChars, dirMatch.index, matchEnd);
            }
          }
          if (hasInlineStyleAttrHint) {
            const spStyleAttrRe = /\.(?:html?|htm|vue)$/i.test(lowerCf)
              ? /(?<![a-zA-Z0-9_-])style\s*=\s*(?:"([^"]*)"|'([^']*)')/gi
              : /(?<![a-zA-Z0-9_-])style\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
            for (const attrMatch of linePreservingNonVar.matchAll(spStyleAttrRe)) {
              const isBoundStyle = attrMatch.index > 0 && linePreservingNonVar[attrMatch.index - 1] === ":";
              if (isBoundStyle || !isRealOpenTagAttrPos(spacingMarkupCtx, attrMatch.index)) continue;
              const attrVal = attrMatch[1] !== undefined ? attrMatch[1] : attrMatch[2];
              const qChar = attrMatch[1] !== undefined ? '"' : "'";
              const attrStart = attrMatch.index + attrMatch[0].indexOf(qChar) + 1;
              scanHtmlStyleAttr(attrVal, attrStart);
              maskRangePreservingLines(jsChars, attrMatch.index, attrMatch.index + attrMatch[0].length);
            }
            for (const attrMatch of linePreservingNonVar.matchAll(/(?<![a-zA-Z0-9_:-])css\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
              if (!isRealOpenTagAttrPos(spacingMarkupCtx, attrMatch.index)) continue;
              const attrVal = attrMatch[1] !== undefined ? attrMatch[1] : attrMatch[2];
              const qChar = attrMatch[1] !== undefined ? '"' : "'";
              const attrStart = attrMatch.index + attrMatch[0].indexOf(qChar) + 1;
              scanCssSpacingSlice(maskAtApplyDeclsPreservingLines(stripRawCssCommentsPreservingLines(attrVal)), attrStart);
              maskRangePreservingLines(jsChars, attrMatch.index, attrMatch.index + attrMatch[0].length);
            }
          }
          if (hasInlineStyleAttrHint || hasCssInJsHint) {
            const jsSpacingSurface = jsChars.join("");
            const styleSpans = [];
            if (hasInlineStyleAttrHint) {
              for (const sm of jsSpacingSurface.matchAll(/(?<![a-zA-Z0-9_:-])(?:style|sx|css)\s*=\s*\{/g)) {
                if (!isRealOpenTagAttrPos(spacingMarkupCtx, sm.index)) continue;
                const openB = jsSpacingSurface.indexOf("{", sm.index);
                const closeB = findBalIdx(jsSpacingSurface, openB, "{", "}", jsSpacingSurface.length, allowJsxFile);
                if (closeB !== -1) styleSpans.push([openB + 1, closeB]);
              }
              for (const vm of jsSpacingSurface.matchAll(/(?:^|\s)((?::|v-bind:)style)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
                const attrOff = vm.index + vm[0].indexOf(vm[1]);
                if (!isRealOpenTagAttrPos(spacingMarkupCtx, attrOff)) continue;
                const qC = vm[2] !== undefined ? '"' : "'";
                const vVal = vm[2] !== undefined ? vm[2] : vm[3];
                const vStart = vm.index + vm[0].indexOf(qC) + 1;
                styleSpans.push([vStart, vStart + vVal.length]);
              }
            }
            if (hasCssInJsHint) {
              const spJsStrSpans = computeMarkupJsOuterStringSpans(jsSpacingSurface, markupOpts, spacingMarkupCtx);
              const spNonCodeMerged = mergeSortedSpans([
                ...(spacingMarkupCtx.proseSpans || []),
                ...spJsStrSpans.map(([ss, se]) => [ss + 1, se]),
              ]);
              const isSpProseOrStr = (idx) => hasSortedSpanAt(spNonCodeMerged, idx);
              const skipTsGenLocal = (srcStr, curStart) => {
                let cur = curStart;
                while (cur < srcStr.length && /\s/.test(srcStr[cur])) cur++;
                if (cur >= srcStr.length || srcStr[cur] !== "<") return curStart;
                let ang = 1;
                let brace = 0;
                let q = null;
                cur++;
                const limit = Math.min(srcStr.length, cur + 800);
                while (cur < limit && ang > 0) {
                  const c = srcStr[cur];
                  if (q) {
                    if (c === "\\" && cur + 1 < limit) { cur += quotedEscLen(srcStr, cur, limit); continue; }
                    if (c === q || (q !== "`" && c === "\n")) q = null;
                  } else if (c === '"' || c === "'" || c === "`") q = c;
                  else if (c === "{") brace++;
                  else if (c === "}") brace = Math.max(0, brace - 1);
                  else if (c === "<" && brace === 0) ang++;
                  else if (c === ">" && srcStr[cur - 1] !== "=" && brace === 0) ang--;
                  cur++;
                }
                if (ang !== 0) return curStart;
                while (cur < srcStr.length && /\s/.test(srcStr[cur])) cur++;
                return cur;
              };
              for (const cm of jsSpacingSurface.matchAll(/(?<![a-zA-Z0-9_$.])(?:styled\b|\bcss\b|\bcreateGlobalStyle\b|\bkeyframes\b)\s*/g)) {
                if (isSpProseOrStr(cm.index)) continue;
                const isBareHelper = !/^styled(?:\s|$)/.test(cm[0]);
                if (isBareHelper && /\bfunction\s*\*?\s*$/.test(jsSpacingSurface.slice(Math.max(0, cm.index - 24), cm.index))) continue;
                let cur = cm.index + cm[0].length;
                if (/^styled(?:\s|$)/.test(cm[0])) {
                  cur = skipTsGenLocal(jsSpacingSurface, cur);
                  if (jsSpacingSurface[cur] === ".") {
                    const memM = /^\.\s*[a-zA-Z0-9_$]+\b\s*/.exec(jsSpacingSurface.slice(cur, cur + 128));
                    if (!memM) continue;
                    cur += memM[0].length;
                  } else if (jsSpacingSurface[cur] === "[") {
                    const brkM = /^\[\s*(?:"[^"\n]*"|'[^'\n]*')\s*\]\s*/.exec(jsSpacingSurface.slice(cur, cur + 128));
                    if (!brkM) continue;
                    cur += brkM[0].length;
                  } else if (jsSpacingSurface[cur] === "(") {
                    const ep = findBalIdx(jsSpacingSurface, cur, "(", ")", jsSpacingSurface.length, allowJsxFile);
                    if (ep === -1) continue;
                    cur = ep + 1;
                    while (cur < jsSpacingSurface.length && /\s/.test(jsSpacingSurface[cur])) cur++;
                  } else {
                    continue;
                  }
                }
                const localAttrsSpans = [];
                while (cur < jsSpacingSurface.length) {
                  cur = skipTsGenLocal(jsSpacingSurface, cur);
                  const chainM = /^\s*\.(?:attrs|withConfig)\b\s*/.exec(jsSpacingSurface.slice(cur, cur + 64));
                  if (!chainM) break;
                  const isAttrsChain = /^\s*\.attrs\b/.test(chainM[0]);
                  cur = skipTsGenLocal(jsSpacingSurface, cur + chainM[0].length);
                  if (jsSpacingSurface[cur] === "(") {
                    const epC = findBalIdx(jsSpacingSurface, cur, "(", ")", jsSpacingSurface.length, allowJsxFile);
                    if (epC === -1) { cur = -1; break; }
                    if (isAttrsChain) {
                      for (const [vs, ve] of extractStyledAttrsStyleValueSpans(jsSpacingSurface, cur + 1, epC, allowJsxFile)) {
                        localAttrsSpans.push([vs, ve]);
                      }
                    }
                    cur = epC + 1;
                    while (cur < jsSpacingSurface.length && /\s/.test(jsSpacingSurface[cur])) cur++;
                  }
                }
                if (cur === -1) continue;
                cur = skipTsGenLocal(jsSpacingSurface, cur);
                if (jsSpacingSurface[cur] === "`") {
                  for (const as0 of localAttrsSpans) styleSpans.push(as0);
                } else if (jsSpacingSurface[cur] === "(") {
                  const ep = findBalIdx(jsSpacingSurface, cur, "(", ")", jsSpacingSurface.length, allowJsxFile);
                  if (ep !== -1 && !(isBareHelper && isNonCallHelperDecl(jsSpacingSurface, cm.index, cur, ep))) {
                    for (const as0 of localAttrsSpans) styleSpans.push(as0);
                    styleSpans.push([cur + 1, ep]);
                  }
                }
              }
            }
            const seenEntryKeys = new Set();
            const seenCssStrStarts = new Set();
            for (const [spStart, spEnd] of styleSpans) {
              for (const e of extractJsStyleSpacingEntries(jsSpacingSurface.slice(spStart, spEnd), spStart, allowJsxFile)) {
                if (seenEntryKeys.has(e.index)) continue;
                seenEntryKeys.add(e.index);
                for (const pxm of spacingLengths(e.val)) {
                  const n = pxm.px;
                  if (isOffGridPxValue(n)) {
                    fileOffGrid++;
                    const finding = {
                      file: rel,
                      ...offsetToLineAndColumn(linePreservingNonVar, e.index),
                      ruleId: "dsaf/off-grid-spacing",
                      tier: "reflex",
                      severity: "warning",
                      message: `Off-grid inline spacing \`${pxm.label}\`${pxm.note}; use 4px/8px grid token.`,
                    };
                    const propSlice = jsSpacingSurface.slice(e.index, Math.min(jsSpacingSurface.length, e.index + 40));
                    driftMetaByFinding.set(finding, {
                      kind: /radius/i.test(propSlice) ? "radius" : "spacing",
                      px: n,
                      expr: `${n}px`,
                    });
                    fileCiFindings.push(finding);
                  }
                }
              }
              for (const sp of collectTopLevelJsCssStringSpans(jsSpacingSurface, spStart, spEnd, allowJsxFile)) {
                if (sp.end <= sp.start || seenCssStrStarts.has(sp.start)) continue;
                const afterTok = jsSpacingSurface.slice(sp.fullEnd, Math.min(jsSpacingSurface.length, sp.fullEnd + 8));
                if (/^\s*:/.test(afterTok) && isValidJsObjKeyPos(jsSpacingSurface, sp.fullStart, markupOpts, spacingMarkupCtx)) continue;
                seenCssStrStarts.add(sp.start);
                const rawStrSlice = jsSpacingSurface.slice(sp.start, sp.end);
                if (sp.isTemplate) {
                  scanCssTemplateSpacingSlice(rawStrSlice, sp.start);
                } else {
                  const cleanCssStr = stripRawCssCommentsPreservingLines(normalizeJsCssQuoteEscapesPreservingOffsets(rawStrSlice));
                  scanCssSpacingSlice(maskAtApplyDeclsPreservingLines(cleanCssStr), sp.start);
                }
              }
            }
          }
        }
      }
      offGridSpacingHits += fileOffGrid;
    }

    const fileTwArbColorHits = twHasBracket
      ? [...twScanSurface.matchAll(TW_ARB_COLOR_RE)].filter((m) => isHardcodedTwArbitraryColor(m[1]))
      : [];
    const fileTwArbColors = fileTwArbColorHits.length;
    const fileTwArbSpacing = twHasBracket ? (twScanSurface.match(TW_ARB_SPACE_RE) || []).length : 0;
    const fileTwArbFontSize = twHasBracket ? (twScanSurface.match(TW_ARB_FONT_SIZE_RE) || []).length : 0;
    const fileTwPrimColors = TW_PRIM_PREFIX_HINT_RE.test(twScanSurface)
      ? (twScanSurface.match(TW_PRIM_COLOR_RE) || []).length
      : 0;
    twArbitraryColors += fileTwArbColors;
    twArbitrarySpacing += fileTwArbSpacing;
    twArbitraryFontSizes += fileTwArbFontSize;
    twPrimitiveColors += fileTwPrimColors;

    if (twHasBracket) {
      for (const m of twScanSurface.matchAll(TW_ARB_COLOR_RE)) {
        if (isTokenizedTwArbitraryColor(m[1]) && !isHardcodedTwArbitraryColor(m[1])) {
          const innerBr = sharedExtractTwArbitraryBracket(m[1]) || "";
          if (/\b(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color|color-mix|light-dark)\s*\(/i.test(innerBr)) {
            unresolvedDynamicCount++;
          }
        }
      }
      for (const m of fileTwArbColorHits) {
        const extractedInner = sharedExtractTwArbitraryBracket(m[1]);
        const rawColorInner =
          extractedInner !== null
            ? extractedInner
                .replace(
                  /^(?:color|background(?:-color|-image)?|border(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?(?:-color)?|outline(?:-color)?|(?:box|text)-shadow|fill|stroke|accent-color|caret-color|shadow|image|length):/i,
                  ""
                )
                .replace(/--[a-zA-Z0-9_-]+|_/g, (tok) => (tok === "_" ? " " : tok))
                .trim()
            : m[1];
        const finding = {
          file: rel,
          line: offsetToLine(twScanSurface, m.index),
          column: offsetToLineAndColumn(commentFreeRaw, twRawStarts?.[m.index] ?? m.index).column,
          ruleId: "dsaf/tailwind-arbitrary",
          tier: "reflex",
          severity: "warning",
          message: `Tailwind arbitrary bracket utility \`${m[1]}\`.`,
        };
        driftMetaByFinding.set(finding, { kind: "color", expr: rawColorInner });
        fileCiFindings.push(finding);
      }
      for (const m of twScanSurface.matchAll(TW_ARB_FONT_SIZE_RE)) {
        const pxVal = Number.parseFloat(/(\d+(?:\.\d+)?|\.\d+)px\]/i.exec(m[1])[1]);
        const finding = {
          file: rel,
          line: offsetToLine(twScanSurface, m.index),
          column: offsetToLineAndColumn(commentFreeRaw, twRawStarts?.[m.index] ?? m.index).column,
          ruleId: "dsaf/tailwind-arbitrary",
          tier: "reflex",
          severity: "warning",
          message: `Tailwind arbitrary bracket utility \`${m[1]}\`.`,
        };
        driftMetaByFinding.set(finding, { kind: "fontSize", px: pxVal, expr: `${pxVal}px` });
        fileCiFindings.push(finding);
      }
      for (const m of twScanSurface.matchAll(TW_ARB_SPACE_RE)) {
        const pxMatch = /(-?\d+(?:\.\d+)?)px\]!?$/i.exec(m[1]);
        const pxVal = pxMatch ? Number.parseFloat(pxMatch[1]) : NaN;
        const finding = {
          file: rel,
          line: offsetToLine(twScanSurface, m.index),
          column: offsetToLineAndColumn(commentFreeRaw, twRawStarts?.[m.index] ?? m.index).column,
          ruleId: "dsaf/tailwind-arbitrary",
          tier: "reflex",
          severity: "warning",
          message: `Tailwind arbitrary bracket utility \`${m[1]}\`.`,
        };
        driftMetaByFinding.set(finding, {
          kind: /rounded|border-radius/i.test(m[1]) ? "radius" : "spacing",
          px: pxVal,
          expr: `${pxVal}px`,
        });
        fileCiFindings.push(finding);
      }
    }

    fileRecords.push({ rel, raw: raw.includes("dsaf-ignore") || raw.includes("ImageResponse") || isOgTemplateFile(rel) ? raw : "", ciFindings: fileCiFindings });

    if ((fileColorDrift > 0 || fileImportantHits > 0 || fileOffGrid > 0 || fileTwArbColors > 0 || fileTwArbSpacing > 0 || fileTwArbFontSize > 0) && sampleViolations.length < 25) {
      sampleViolations.push({
        file: rel,
        hardcodedColors: fileColorDrift,
        importantOverrides: fileImportantHits,
        offGridPx: fileOffGrid,
        tailwindArbitrary: fileTwArbColors + fileTwArbSpacing + fileTwArbFontSize,
      });
    }
    } catch (err) {
      // A file nested beyond the scanner limit is listed under files.failed by the per-file phase; here it only
      // must not end the whole run.
      if (err?.code !== "DSAF_TOO_DEEP") throw err;
    }
  }
  if (c5Part) return c5PartOut;

  const countedThemeColorUtils = new Set();
  for (const tv of themeVars) {
    if (tv.startsWith("--color-")) {
      const slug = tv.slice(8);
      if (TW_COLOR_UTILITY_PREFIXES.some((p) => seenUtilityClasses.has(p + slug) || twUtilityClassCounts.has(p + slug))) {
        usedVars.add(tv);
      }
      for (const p of TW_COLOR_UTILITY_PREFIXES) {
        const u = p + slug;
        if (!countedThemeColorUtils.has(u) && twUtilityClassCounts.has(u)) {
          countedThemeColorUtils.add(u);
          colorTokenRefs += twUtilityClassCounts.get(u);
        }
      }
    } else if (tv === "--spacing") {
      if (
        [...seenUtilityClasses].some((u) =>
          /^(?:p|px|py|pt|pr|pb|pl|ps|pe|m|mx|my|mt|mr|mb|ml|ms|me|gap|gap-x|gap-y|w|h|min-w|max-w|min-h|max-h|size|space-x|space-y|inset|inset-x|inset-y|top|right|bottom|left|start|end|scroll-m|scroll-p)-(?:\d+(?:\.\d+)?|\d+\/\d+|px)$/.test(
            u
          )
        )
      ) {
        usedVars.add(tv);
      }
    } else if (tv.startsWith("--spacing-")) {
      const slug = tv.slice(10);
      if (
        [
          "p-",
          "px-",
          "py-",
          "pt-",
          "pr-",
          "pb-",
          "pl-",
          "ps-",
          "pe-",
          "m-",
          "mx-",
          "my-",
          "mt-",
          "mr-",
          "mb-",
          "ml-",
          "ms-",
          "me-",
          "gap-",
          "gap-x-",
          "gap-y-",
          "w-",
          "h-",
          "min-w-",
          "max-w-",
          "min-h-",
          "max-h-",
          "size-",
          "space-x-",
          "space-y-",
          "inset-",
          "inset-x-",
          "inset-y-",
          "top-",
          "right-",
          "bottom-",
          "left-",
          "start-",
          "end-",
          "scroll-m-",
          "scroll-p-",
        ].some((p) => seenUtilityClasses.has(p + slug))
      ) {
        usedVars.add(tv);
      }
    } else if (tv.startsWith("--radius-")) {
      const slug = tv.slice(9);
      if (
        [
          "rounded-",
          "rounded-t-",
          "rounded-b-",
          "rounded-l-",
          "rounded-r-",
          "rounded-tl-",
          "rounded-tr-",
          "rounded-bl-",
          "rounded-br-",
          "rounded-s-",
          "rounded-e-",
          "rounded-ss-",
          "rounded-se-",
          "rounded-es-",
          "rounded-ee-",
        ].some((p) => seenUtilityClasses.has(p + slug))
      ) {
        usedVars.add(tv);
      }
    } else if (tv.startsWith("--font-weight-") && seenUtilityClasses.has("font-" + tv.slice(14))) {
      usedVars.add(tv);
    } else if (tv.startsWith("--font-") && seenUtilityClasses.has("font-" + tv.slice(7).split("--")[0])) {
      usedVars.add(tv);
    } else if (tv.startsWith("--tracking-") && seenUtilityClasses.has("tracking-" + tv.slice(11))) {
      usedVars.add(tv);
    } else if (tv.startsWith("--leading-") && seenUtilityClasses.has("leading-" + tv.slice(10))) {
      usedVars.add(tv);
    } else if (tv.startsWith("--inset-shadow-") && seenUtilityClasses.has("inset-shadow-" + tv.slice(15))) {
      usedVars.add(tv);
    } else if (tv.startsWith("--drop-shadow-") && seenUtilityClasses.has("drop-shadow-" + tv.slice(14))) {
      usedVars.add(tv);
    } else if (tv.startsWith("--text-shadow-") && seenUtilityClasses.has("text-shadow-" + tv.slice(14))) {
      usedVars.add(tv);
    } else if (tv.startsWith("--shadow-") && seenUtilityClasses.has("shadow-" + tv.slice(9))) {
      usedVars.add(tv);
    } else if (tv.startsWith("--text-") && seenUtilityClasses.has("text-" + tv.slice(7).split("--")[0])) {
      usedVars.add(tv);
    } else if (tv.startsWith("--blur-") && ["blur-", "backdrop-blur-"].some((p) => seenUtilityClasses.has(p + tv.slice(7)))) {
      usedVars.add(tv);
    } else if (tv.startsWith("--perspective-") && seenUtilityClasses.has("perspective-" + tv.slice(14))) {
      usedVars.add(tv);
    } else if (tv.startsWith("--aspect-") && seenUtilityClasses.has("aspect-" + tv.slice(9))) {
      usedVars.add(tv);
    } else if (tv.startsWith("--container-") && ["max-w-", "w-", "min-w-", "@"].some((p) => seenUtilityClasses.has(p + tv.slice(12)))) {
      usedVars.add(tv);
    } else if (tv.startsWith("--animate-") && seenUtilityClasses.has("animate-" + tv.slice(10))) {
      usedVars.add(tv);
    } else if (tv.startsWith("--ease-") && seenUtilityClasses.has("ease-" + tv.slice(7))) {
      usedVars.add(tv);
    } else if (tv.startsWith("--breakpoint-") && seenUtilityClasses.has("bp:" + tv.slice(13))) {
      usedVars.add(tv);
    }
  }

  const isPaletteScaleVar = (name) =>
    /^--(?:[a-z0-9]{1,8}-)?(?:color-|palette-|primitive-|raw-)?(gray|grey|slate|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|gold|jade|bronze|ivory|ink|surface|space|spacing|size|radius|font-size|text|shadow|z|duration|ease|bp|breakpoint)[_-]?(?:50|[1-9]00|[0-9]{1,3}|2xs|xs|sm|md|lg|xl|2xl|3xl|4xl|phone|tablet|desktop)$/i.test(
      name
    );

  // The project's Tailwind config (read once here, also for its scales below) consumes the variables it maps to utilities.
  const projectConfigFiles = findProjectConfigFiles(st.isDirectory() ? resolved : dirname(resolved));
  const tailwindConfigTexts = [];
  for (const cfgFile of projectConfigFiles.tailwind) {
    const cfgText = readText(cfgFile, 2_000_000);
    if (typeof cfgText !== "string") continue;
    tailwindConfigTexts.push([cfgFile, cfgText]);
    const seenUtil = (prefixes, name) => prefixes.some((p) => seenUtilityClasses.has(p + name) || twUtilityClassCounts.has(p + name));
    for (const name of tailwindConfigVarUses(cfgText, seenUtil, TW_COLOR_UTILITY_PREFIXES)) usedVars.add(name);
  }
  // Custom properties handed to an external component: set on its tag, or named after it (`--va-card-*` with `<VaCard>`;
  // only a component name of two or more words, so `<Button>` does not claim every `--button-*`). A Vue component used
  // without an import is external only when no scanned file carries its name.
  if (externalComponentTags.size > 0) {
    const localComponents = new Set(c5Files.map((f) => componentKebab(basename(f).replace(/\.[^.]+$/, ""))));
    const externalNames = new Set();
    for (const key of externalComponentTags) {
      const kebab = key.slice(4);
      if (key.startsWith("pkg:") || !localComponents.has(kebab)) externalNames.add(kebab);
    }
    for (const entry of componentVarInputs) {
      const [key, name] = entry.split("\0");
      if (externalNames.has(key.slice(4))) usedVars.add(name);
    }
    for (const name of definedVars) {
      if (usedVars.has(name)) continue;
      for (const kebab of externalNames) {
        if (kebab.includes("-") && name.startsWith(`--${kebab}-`)) {
          usedVars.add(name);
          break;
        }
      }
    }
  }

  // Consumers the per-file scan above cannot see: plain script modules, and names built at runtime.
  markRuntimeCssVarConsumers({ definedVars, usedVars, codeFiles: c5Files, scriptFiles: scriptConsumerFiles, readText });
  const orphanCssVars = [...definedVars].filter((v) => !usedVars.has(v) && !externalOnlyDsCssVars.has(v)).sort();
  const semanticOrphans = orphanCssVars.filter((v) => !isPaletteScaleVar(v));
  const paletteScaleUnused = orphanCssVars.filter((v) => isPaletteScaleVar(v));
  let recommendedScope = null;
  if (st.isDirectory()) {
    for (const cand of ["apps/web", "web/src", "app", "src"]) {
      if (existsSync(join(resolved, cand)) && statSync(join(resolved, cand)).isDirectory()) {
        if (demoFilesSkipped.length > 0 || cand === "apps/web" || cand === "web/src" || cand === "src") {
          recommendedScope = cand;
          break;
        }
      }
    }
  }
  const nearDuplicateHexClusters = findNearDuplicateHexClusters(hardcodedHexSet);
  const totalColorDecls = colorTokenRefs + hardcodedColorHits + twArbitraryColors;
  const tokenCompliancePct = totalColorDecls > 0 ? Number(((colorTokenRefs / totalColorDecls) * 100).toFixed(1)) : null;

  const tailwindScaleExtra = { fontSizes: [], radii: [], spacing: [] };
  for (const [cfgFile, cfgText] of tailwindConfigTexts) {
    const sc = tailwindConfigScales(cfgText, basename(cfgFile));
    for (const item of sc.fontSizes) tailwindScaleExtra.fontSizes.push(item);
    for (const item of sc.radii) tailwindScaleExtra.radii.push(item);
    for (const item of sc.spacing) tailwindScaleExtra.spacing.push(item);
  }
  const repoScales = buildRepoScales(mergedTokens, cssVarDefs, scssVarDefs, tailwindScaleExtra, cssVarDefMeta, frameworkScaleDefs);
  const scaleClassification = {
    exact: 0,
    near: 0,
    novel: 0,
    unresolved: unresolvedDynamicCount + cssCensusAcc.unresolvedDynamicDecls,
  };
  const scaleMemo = new Map();
  for (const rec of fileRecords) {
    for (const f of rec.ciFindings) {
      if (!driftMetaByFinding.has(f)) continue;
      // C5: classification reads only (kind, expr | px) and walks the whole scale, so each distinct value is
      // classified once on a probe and the fields it added are copied onto every finding with that value.
      const meta = driftMetaByFinding.get(f);
      const memoKey = `${meta.kind}\0${meta.kind === "color" ? meta.expr : meta.px}`;
      let probe = scaleMemo.get(memoKey);
      if (!probe) {
        const added = { message: "" };
        probe = { cls: classifyDriftFindingAgainstScales(added, meta, repoScales), added };
        scaleMemo.set(memoKey, probe);
      }
      const { message: scaleNote, ...scaleFields } = probe.added;
      Object.assign(f, scaleFields);
      if (scaleFields.scaleCandidates) f.scaleCandidates = [...scaleFields.scaleCandidates];
      if (scaleNote) f.message = `${f.message}${scaleNote}`;
      const cls = probe.cls;
      scaleClassification[cls]++;
    }
  }

  const zIndexValues = [...cssCensusAcc.uniqueZIndexes.keys()].sort((a, b) => {
    const na = Number(a);
    const nb = Number(b);
    return Number.isFinite(na) && Number.isFinite(nb) ? na - nb : a.localeCompare(b, "en");
  });
  const boxShadowValues = [...cssCensusAcc.uniqueBoxShadows.keys()].sort();
  const borderRadiusValues = [...cssCensusAcc.uniqueBorderRadii.keys()].sort();
  const fontSizeValues = [...cssCensusAcc.uniqueFontSizes.keys()].sort();
  const fontFamilyValues = [...cssCensusAcc.uniqueFontFamilies.keys()].sort();
  const durationValues = [...cssCensusAcc.uniqueDurations.keys()].sort();
  const timingFunctionValues = [...cssCensusAcc.uniqueTimingFunctions.keys()].sort();
  const opportunityWeightedCompliancePct =
    cssCensusAcc.tokenizableDeclarations > 0
      ? Number(((cssCensusAcc.tokenizedDeclarations / cssCensusAcc.tokenizableDeclarations) * 100).toFixed(1))
      : null;

  const fileRecordByRel = new Map(fileRecords.map((r) => [r.rel, r]));
  const pushProliferationFinding = ({ file, line, column }, message) => {
    const finding = {
      file,
      line: line || 1,
      column,
      ruleId: "dsaf/css-proliferation",
      tier: "finish",
      severity: "note",
      message,
    };
    const rec = fileRecordByRel.get(file);
    if (rec) rec.ciFindings.push(finding);
    else ciActive.push(finding);
  };
  // z-index spike notes are pushed after the declaration rules ran (pushZIndexSpikeNotes below): a spike line that
  // dsaf/off-scale-z-index reports, with that rule switched on, keeps only that finding.
  const pushZIndexSpikeNotes = () => {
    const pinned =
      options.ruleSet !== undefined && options.ruleSet !== null ? parseRuleSet(options.ruleSet) : parseRuleSet(options.config?.ruleSet);
    const zRuleOn =
      options.config?.rules?.["dsaf/off-scale-z-index"] !== "off" && !(pinned && ruleIsNewerThan("dsaf/off-scale-z-index", pinned) && !ruleHeldByLock("dsaf/off-scale-z-index", options.config));
    for (const zs of cssCensusAcc.zIndexSpikes) {
      const rec = fileRecordByRel.get(zs.file);
      const covered =
        zRuleOn &&
        (rec ? rec.ciFindings : ciActive).some((f) => f.ruleId === "dsaf/off-scale-z-index" && f.file === zs.file && f.line === zs.line && f.column === zs.column);
      if (covered) continue;
      pushProliferationFinding(
        zs,
        `Arbitrary z-index spike \`z-index: ${zs.value}\` (>= 9999); replace with a z-index scale token.`
      );
    }
  };
  if (zIndexValues.length > 10) {
    const firstZ = cssCensusAcc.uniqueZIndexes.values().next().value;
    pushProliferationFinding(
      firstZ,
      `High z-index proliferation: ${zIndexValues.length} unique z-index values (> 10); consolidate into elevation layers.`
    );
  }
  for (const sp of cssCensusAcc.specificitySpikes) {
    pushProliferationFinding(
      sp,
      `High CSS specificity selector \`${sp.selector}\` (${sp.hasId ? "ID selector #id" : `compound depth ${sp.depth} >= 4`}); prefer lower-specificity class or @layer rules.`
    );
  }
  const censusThresholds = [
    [cssCensusAcc.uniqueBoxShadows, 8, "box-shadow", "box-shadow tokens"],
    [cssCensusAcc.uniqueBorderRadii, 8, "border-radius", "border-radius scale tokens"],
    [cssCensusAcc.uniqueFontSizes, 12, "font-size", "typography scale tokens"],
    [cssCensusAcc.uniqueFontFamilies, 5, "font-family", "font-family tokens"],
    [cssCensusAcc.uniqueDurations, 8, "transition/animation duration", "motion duration tokens"],
    [cssCensusAcc.uniqueTimingFunctions, 6, "timing function", "easing tokens"],
  ];
  for (const [valMap, limit, label, hint] of censusThresholds) {
    if (valMap.size > limit) {
      const firstLoc = valMap.values().next().value;
      pushProliferationFinding(
        firstLoc,
        `High ${label} proliferation: ${valMap.size} unique values (> ${limit}); consolidate into ${hint}.`
      );
    }
  }

  const withoutColumn = ({ column, ...spike }) => spike; // for the waivers only
  const cssCensus = {
    uniqueZIndexes: {
      count: zIndexValues.length,
      values: zIndexValues,
      arbitrarySpikes: cssCensusAcc.zIndexSpikes.map(withoutColumn),
    },
    uniqueBoxShadows: { count: boxShadowValues.length, values: boxShadowValues },
    uniqueBorderRadii: { count: borderRadiusValues.length, values: borderRadiusValues },
    uniqueFontSizes: { count: fontSizeValues.length, values: fontSizeValues },
    uniqueFontFamilies: { count: fontFamilyValues.length, values: fontFamilyValues },
    uniqueDurations: { count: durationValues.length, values: durationValues },
    uniqueTimingFunctions: { count: timingFunctionValues.length, values: timingFunctionValues },
    specificitySpikes: { count: cssCensusAcc.specificitySpikes.length, items: cssCensusAcc.specificitySpikes.map(withoutColumn) },
    tokenizableDeclarations: cssCensusAcc.tokenizableDeclarations,
    tokenizedDeclarations: cssCensusAcc.tokenizedDeclarations,
    opportunityWeightedCompliancePct,
  };

  for (const ov of semanticOrphans) {
    const loc = varDefLocations.get(ov);
    if (loc) {
      const finding = {
        file: loc.file,
        line: loc.line,
        column: loc.column,
        ruleId: "dsaf/semantic-orphan-var",
        tier: "finish",
        severity: "note",
        message: `Unused semantic CSS custom property \`${ov}\`.`,
      };
      const rec = fileRecordByRel.get(loc.file);
      if (rec) rec.ciFindings.push(finding);
      else ciActive.push(finding);
    }
  }

  if (themeVars.size > 0) {
    const relOf = (cf) => (st.isDirectory() ? slashPath(relative(resolved, cf)) : basename(cf));
    for (const g of findTailwindThemeContractGaps({
      themeVars,
      themeFacts,
      usedVars,
      seenUtilityClasses,
      cssVarDefs,
      varDefLocations,
      files: c5Files,
      readText: readCodeText,
      relOf,
      colorPrefixes: TW_COLOR_UTILITY_PREFIXES,
    })) {
      const finding = { file: g.file, line: g.line, column: g.column, ruleId: "dsaf/tailwind-theme-contract", tier: "reflex", severity: "warning", message: g.message };
      const rec = fileRecordByRel.get(g.file);
      if (rec) rec.ciFindings.push(finding);
      else ciActive.push(finding);
    }
  }

  // rule-api `declaration` surface: the census collected the declarations; judge them now that the repo scale is known.
  const declMatchScale = (kind, value) => {
    const probe = { message: "" };
    classifyDriftFindingAgainstScales(probe, kind === "color" ? { kind, expr: String(value) } : { kind, px: Number(value) }, repoScales);
    const { message: note, ...fields } = probe;
    return { ...fields, note };
  };
  const declRuleIds = declarationVisitor({ filePath: "", findings: [], lineOf: () => 1, sources: TOKEN_SCAN_DECL_SOURCES }).ruleIds;
  if (cssCensusAcc.declarations.length > 0 && declRuleIds.length > 0) {
    const declsByFile = new Map();
    for (const d of cssCensusAcc.declarations) {
      if (!declsByFile.has(d.file)) declsByFile.set(d.file, []);
      declsByFile.get(d.file).push(d);
    }
    for (const [file, decls] of declsByFile) {
      const rec = fileRecordByRel.get(file);
      // Custom rules scope `files` / `ignores` by the absolute path (relative to their config's directory).
      withCustomRuleFile(st.isDirectory() ? resolve(resolved, file) : resolved, () => {
        const visit = declarationVisitor({
          filePath: file,
          findings: rec ? rec.ciFindings : ciActive,
          lineOf: () => 1,
          sources: TOKEN_SCAN_DECL_SOURCES,
          scales: repoScales,
          matchScale: declMatchScale,
        });
        for (const d of decls) visit(d);
      });
    }
  }
  cssCensusAcc.declarations.length = 0;
  pushZIndexSpikeNotes();

  const absByRel = new Map(c5Files.map((cf) => [st.isDirectory() ? slashPath(relative(resolved, cf)) : basename(cf), cf]));
  const absOfRel = (rel) => absByRel.get(rel) || null;

  // Token fix marker (token-fix.mjs): computed here, where the token match is, so `dsaf check` and `dsaf fix` agree.
  annotateTokenFixes({
    fileRecords,
    driftMetaByFinding,
    repoScales,
    cssVarDefMeta,
    target: targetRoot,
    themePrefixed: themeFacts.has("prefix"),
    absOfRel,
    readCodeText,
  });

  const tokensEvaluatedRules = [...legacyRuleIds("token-scan"), ...declRuleIds];
  const effectivePolicyProfile =
    options.profile || options.config?.profile || options.defaultProfile || (options.applyGatePolicy ? DEFAULT_GATE_PROFILE : undefined);
  for (const rec of fileRecords) {
    if (rec.ciFindings.length === 0 && !rec.raw) continue;
    // Open Graph image templates: the token, spacing, typography and scale rules do not apply (ci-report.mjs).
    const lockedSet = Array.isArray(options.config?.locked) && options.config.locked.length > 0 ? options.config.locked : undefined;
    const recFindings = dropOgTemplateStyleFindings(rec.ciFindings, typeof rec.raw === "string" ? rec.raw : "", rec.rel, lockedSet ? { lockedRules: lockedSet } : undefined);
    // Each finding has its column here: on a long line a waiver covers one declaration only (applyIgnores).
    const ignored = applyIgnores(recFindings, rec.raw, rec.rel, {
      reportUnusedIgnores: Boolean(options.reportUnusedIgnores),
      evaluatedRules: tokensEvaluatedRules,
      profile: effectivePolicyProfile,
      ruleSet: options.ruleSet,
      config: options.config,
      onOff: options.onOff,
    });
    // The scan read a form of the source (readSource): names and columns go back to those of the file.
    const found = [...ignored.active, ...ignored.waived];
    if (found.length > 0 && /\.(?:html?|vue|svelte|astro|[cm]?[jt]s)$/i.test(rec.rel) && absOfRel(rec.rel)) {
      const { restoreNames, columnOf } = readSource(readCodeText(absOfRel(rec.rel)), rec.rel);
      for (const f of found) {
        restoreNames(f);
        if (columnOf && Number.isInteger(f.column)) f.column = columnOf(f.line, f.column);
      }
    }
    for (const item of ignored.active) ciActive.push(item);
    for (const item of ignored.waived) ciWaived.push(item);
    for (const item of ignored.unusedIgnores) ciUnusedIgnores.push(item);
  }
  const unusedOff = options.config?.rules?.["dsaf/unused-ignore"] === "off";
  const malformedOff = options.config?.rules?.["dsaf/waiver-malformed"] === "off";
  if (unusedOff || malformedOff) {
    for (let i = ciUnusedIgnores.length - 1; i >= 0; i--) {
      const rid = ciUnusedIgnores[i]?.ruleId;
      if ((unusedOff && rid === "dsaf/unused-ignore") || (malformedOff && rid === "dsaf/waiver-malformed")) {
        ciUnusedIgnores.splice(i, 1);
      }
    }
  }

  assertFlagsRespectLocks(options.config, { gateVendored: options.gateVendored });
  let finalCiActive = ciActive;
  let finalCiWaived = ciWaived;
  let vendoredMap = null;
  let vendoredMoved = 0;
  if (options.applyGatePolicy) {
    const policyProfile = options.profile || options.config?.profile || options.defaultProfile || DEFAULT_GATE_PROFILE;
    const policyRuleSet =
      options.ruleSet !== undefined && options.ruleSet !== null
        ? parseRuleSet(options.ruleSet)
        : parseRuleSet(options.config?.ruleSet);
    if (policyProfile !== "strict" || policyRuleSet) {
      finalCiActive = applyGateProfile(finalCiActive, policyProfile, { ruleSet: policyRuleSet, config: options.config });
      finalCiWaived = applyGateProfile(finalCiWaived, policyProfile, { ruleSet: policyRuleSet, config: options.config });
    }
    if (options.config) {
      finalCiActive = applyConfigRules(finalCiActive, options.config);
      finalCiWaived = applyConfigRules(finalCiWaived, options.config);
    }
    const gateVendored = options.gateVendored === true || (options.gateVendored === undefined && options.config?.gateVendored === true);
    if (!gateVendored) {
      const analyzedRelSet = new Set(fileRecords.map((r) => r.rel));
      const vendoredCandidates = [];
      for (const cf of c5Files) {
        const r = st.isDirectory() ? slashPath(relative(resolved, cf)) : basename(cf);
        if (analyzedRelSet.has(r)) vendoredCandidates.push({ rel: r, full: canonParentPath(cf) });
      }
      for (const te of tokenJsonEntries) {
        const r = st.isDirectory() ? slashPath(relative(resolved, te.path)) : basename(te.path);
        vendoredCandidates.push({ rel: r, full: canonParentPath(te.path) });
      }
      const vendoredConfig = options.config?.path
        ? { ...options.config, path: canonParentPath(options.config.path) }
        : options.config || null;
      const vendoredConfigBaseRaw = st.isDirectory() ? targetRoot : dirname(targetRoot);
      vendoredMap = detectVendoredFiles(vendoredCandidates, {
        config: vendoredConfig,
        configBaseDir: canonClosestPath(vendoredConfigBaseRaw),
      });
      if (vendoredMap.size > 0) {
        const vendoredRes = applyVendoredDemotion(finalCiActive, vendoredMap, { config: options.config || null });
        finalCiActive = vendoredRes.findings;
        vendoredMoved = vendoredRes.moved;
        const waivedVendoredClone = new Map([...vendoredMap.entries()].map(([k, v]) => [k, { ...v }]));
        finalCiWaived = applyVendoredDemotion(finalCiWaived, waivedVendoredClone, { config: options.config || null }).findings;
      }
    }
    // Story and example files: Reflex findings one level lower, after the profile, config and vendored levels (ci-report.mjs applyFileKindDemotion).
    finalCiActive = applyFileKindDemotion(finalCiActive, { config: options.config || null }).findings;
    finalCiWaived = applyFileKindDemotion(finalCiWaived, { config: options.config || null }).findings;
    if (options.waivers) {
      const baseForRel = st.isDirectory() ? resolved : dirname(resolved);
      const tokCentral = applyCentralWaivers(finalCiActive, options.waivers, {
        allowFloorWaivers: Boolean(options.config?.allowFloorWaivers),
        profile: policyProfile,
        ruleSet: policyRuleSet,
        config: options.config,
        reportRoot: baseForRel,
        readText: (abs) => readText(abs, 10_000_000),
        absPath: (f) => resolve(baseForRel, String(f.file || "")),
      });
      finalCiActive = tokCentral.active;
      if (tokCentral.waived?.length) {
        finalCiWaived = [...finalCiWaived, ...tokCentral.waived];
        if (vendoredMap && vendoredMap.size > 0) {
          for (const wf of tokCentral.waived) {
            if (typeof wf?.demotedBy === "string" && wf.demotedBy.startsWith("vendored:")) {
              vendoredMoved = Math.max(0, vendoredMoved - 1);
              const vEntry = typeof wf.file === "string" ? vendoredMap.get(wf.file) : undefined;
              if (vEntry && vEntry.findings > 0) vEntry.findings--;
            }
          }
        }
      }
    }
  }

  // Findings in Less files name variables in Less spelling, not in the SCSS spelling of the projection they were read from.
  for (const f of [...finalCiActive, ...finalCiWaived]) {
    if (f && typeof f.message === "string" && /\.less$/i.test(String(f.file || "")) && /\$|#\{/.test(f.message)) {
      f.message = f.message.replace(/\$([A-Za-z_-][\w-]*)/g, "@$1").replace(/#\{([A-Za-z_-][\w-]*)\}/g, "@{$1}");
    }
  }
  const ciCounts = {
    floor: finalCiActive.filter((x) => x.tier === "floor").length,
    reflex: finalCiActive.filter((x) => x.tier === "reflex").length,
    finish: finalCiActive.filter((x) => x.tier === "finish").length,
    waived: finalCiWaived.length,
    unusedIgnores: ciUnusedIgnores.length,
  };

  return {
    schema: "dsaf-tokens/2",
    generated: deterministicNowIso(),
    target: resolved,
    filesScanned: { tokenJson: tokenJsonFiles.length, uiAndStyle: codeFiles.length, invalidTokenJson: invalidTokenFiles.length },
    ...(vendoredMap && vendoredMap.size > 0 ? { files: vendoredFilesSection(vendoredMap, vendoredMoved) } : {}),
    invalidTokenFiles,
    // A4: a token file that could not be read or parsed makes the scan incomplete (CLI exit 3), as in check/audit.
    coverageStatus: invalidTokenFiles.length > 0 ? "incomplete" : "complete",
    leftOut: [...leftOut, ...unreadFiles, ...serverImageFiles].sort(),
    dtcg: combinedDtcg,
    dtcgModes,
    dtcgFiles: dtcgReports,
    drift: {
      definedCssVariables: definedVars.size,
      usedCssVariables: usedVars.size,
      orphanCssVariableCount: orphanCssVars.length,
      orphanCssVariablesSample: orphanCssVars.slice(0, 20),
      semanticOrphanCount: semanticOrphans.length,
      semanticOrphansSample: semanticOrphans.slice(0, 20),
      paletteScaleUnusedCount: paletteScaleUnused.length,
      paletteScaleUnusedSample: paletteScaleUnused.slice(0, 20),
      demoFilesSkipped: demoFilesSkipped.sort(),
      recommendedScope,
      colorTokenRefs,
      hardcodedColorHits,
      svgPaletteHits,
      swatchPaletteHits,
      tokenCompliancePct,
      scaleClassification,
      repoScales: {
        colors: repoScales.colors.length,
        spacing: repoScales.spacing.length,
        radii: repoScales.radii.length,
        fontSizes: repoScales.fontSizes.length,
      },
      cssCensus,
      primitiveLeakVariables: [...primitiveVarsUsed].sort(),
      nearDuplicateHexClusters,
      importantOverrides: importantCount,
      offGridSpacingHits,
      serverImageFiles,
      tailwind: {
        arbitraryColors: twArbitraryColors,
        arbitrarySpacing: twArbitrarySpacing,
        arbitraryFontSizes: twArbitraryFontSizes,
        primitiveColors: twPrimitiveColors,
      },
      sampleViolations,
    },
    ciFindings: {
      active: finalCiActive,
      waived: finalCiWaived,
      unusedIgnores: ciUnusedIgnores,
      counts: ciCounts,
    },
  };
}

const EXPORT_FORMATS = new Set(["dtcg", "css", "tailwind-v4", "ios-swift", "android-xml"]);

const SWIFT_RESERVED_KEYWORDS = new Set([
  "associatedtype", "class", "deinit", "enum", "extension", "fileprivate", "func", "import", "init",
  "inout", "internal", "let", "open", "operator", "private", "precedencegroup", "protocol", "public",
  "rethrows", "static", "struct", "subscript", "typealias", "var", "break", "case", "catch", "continue",
  "default", "defer", "do", "else", "fallthrough", "for", "guard", "if", "in", "repeat", "return",
  "switch", "throw", "where", "while", "as", "any", "is", "nil", "self", "Self", "super", "throws",
  "true", "false", "try", "type", "Type", "Protocol",
]);

function escapeXmlText(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** The text of an Android string resource: a quote, an apostrophe, a backslash and a leading `@` or `?` have a meaning there. */
const escapeAndroidString = (str) => escapeXmlText(String(str).replace(/[\\'"]|^[@?]/g, "\\$&"));

function toKebabSlug(pathStr) {
  return String(pathStr || "")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
}

function toTailwindV4VarName(basePath, tokType) {
  let slug = toKebabSlug(basePath) || "token";
  const tLow = typeof tokType === "string" ? tokType.toLowerCase() : "";
  if (tLow === "color") {
    if (slug.startsWith("color-")) return `--${slug}`;
    if (slug.startsWith("colors-")) return `--color-${slug.slice(7) || "token"}`;
    return `--color-${slug}`;
  }
  if (tLow === "spacing" || (tLow === "dimension" && /(?:^|-)(?:spacing|space)(?:-|$)/.test(slug))) {
    if (slug.startsWith("spacing-")) return `--${slug}`;
    if (slug.startsWith("dimension-spacing-")) return `--${slug.slice("dimension-".length)}`;
    if (slug.startsWith("space-")) return `--spacing-${slug.slice(6) || "token"}`;
    return `--spacing-${slug}`;
  }
  if (tLow === "borderradius" || tLow === "border-radius" || tLow === "radius" || (tLow === "dimension" && /(?:^|-)(?:radius|radii|rounded)(?:-|$)/.test(slug))) {
    if (slug.startsWith("radius-")) return `--${slug}`;
    if (slug.startsWith("dimension-radius-")) return `--${slug.slice("dimension-".length)}`;
    if (slug.startsWith("radii-")) return `--radius-${slug.slice(6) || "token"}`;
    if (slug.startsWith("rounded-")) return `--radius-${slug.slice(8) || "token"}`;
    return `--radius-${slug}`;
  }
  if (tLow === "fontfamily" || tLow === "font-family") {
    if (slug.startsWith("font-family-")) return `--font-${slug.slice(12) || "token"}`;
    if (slug.startsWith("typography-font-")) return `--${slug.slice("typography-".length)}`;
    if (slug.startsWith("font-")) return `--${slug}`;
    return `--font-${slug}`;
  }
  if (tLow === "fontsize" || tLow === "font-size") {
    if (slug.startsWith("text-")) return `--${slug}`;
    if (slug.startsWith("font-size-")) return `--text-${slug.slice(10) || "token"}`;
    return `--text-${slug}`;
  }
  if (tLow === "fontweight" || tLow === "font-weight") {
    if (slug.startsWith("font-weight-")) return `--${slug}`;
    return `--font-weight-${slug}`;
  }
  if (tLow === "lineheight" || tLow === "line-height") {
    if (slug.startsWith("leading-")) return `--${slug}`;
    if (slug.startsWith("line-height-")) return `--leading-${slug.slice(12) || "token"}`;
    return `--leading-${slug}`;
  }
  if (tLow === "letterspacing" || tLow === "letter-spacing") {
    if (slug.startsWith("tracking-")) return `--${slug}`;
    if (slug.startsWith("letter-spacing-")) return `--tracking-${slug.slice(15) || "token"}`;
    return `--tracking-${slug}`;
  }
  if (tLow === "shadow" || tLow === "boxshadow" || tLow === "box-shadow") {
    if (slug.startsWith("shadow-")) return `--${slug}`;
    return `--shadow-${slug}`;
  }
  if (tLow === "cubicbezier" || tLow === "cubic-bezier") {
    if (slug.startsWith("ease-")) return `--${slug}`;
    return `--ease-${slug}`;
  }
  // A dimension with no namespace hint in its name (`gap`, `gutter`) goes to `--spacing-*`, the namespace Tailwind v4 builds
  // utilities from (owner decision 2026-12-08). ponytail: name heuristic; widths of lines and breakpoints stay bare, give them a
  // precise $type or name if they need a namespace.
  if (tLow === "dimension" && !/(?:^|-)(?:border|stroke|outline|width|breakpoint|screen|container|blur|size|height)(?:-|$)/.test(slug)) return `--spacing-${slug}`;
  return `--${slug}`;
}

function toSwiftIdentBase(pathStr) {
  const rawParts = String(pathStr || "")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean);
  if (rawParts.length === 0) return "token";
  let ident = rawParts
    .map((p, idx) => (idx === 0 ? p.toLowerCase() : p[0].toUpperCase() + p.slice(1).toLowerCase()))
    .join("");
  if (/^[0-9]/.test(ident)) ident = `token${ident}`;
  return ident || "token";
}

function allocSwiftIdent(pathStr, usedLower) {
  const base = toSwiftIdentBase(pathStr);
  let candidate = base;
  let suffix = 2;
  while (usedLower.has(candidate.toLowerCase())) {
    candidate = `${base}${suffix++}`;
  }
  usedLower.add(candidate.toLowerCase());
  return SWIFT_RESERVED_KEYWORDS.has(candidate) ? `\`${candidate}\`` : candidate;
}

function allocAndroidName(pathStr, usedNames, suffixTag = "") {
  let base = String(pathStr || "")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^a-zA-Z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/_+/g, "_")
    .toLowerCase();
  if (!base) base = "token";
  if (/^[0-9]/.test(base)) base = `token_${base}`;
  if (suffixTag) base = `${base}${suffixTag}`;
  let candidate = base;
  let n = 2;
  while (usedNames.has(candidate)) {
    candidate = `${base}_${n++}`;
  }
  usedNames.add(candidate);
  return candidate;
}

function allocCssVarName(rawVarName, usedVars) {
  const base = rawVarName.startsWith("--") ? rawVarName : `--${rawVarName}`;
  let candidate = base;
  let n = 2;
  while (usedVars.has(candidate)) {
    candidate = `${base}-${n++}`;
  }
  usedVars.add(candidate);
  return candidate;
}

function fmtCleanNum(n, maxDecimals = 4) {
  if (!Number.isFinite(n)) return "0";
  const rounded = Number(n.toFixed(maxDecimals));
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

function fmtSwiftFloat(n) {
  const clamped = clamp01(Number.isFinite(n) ? n : 0);
  const s = fmtCleanNum(clamped, 4);
  return s.includes(".") ? s : `${s}.0`;
}

function fmtSwiftCgFloat(n) {
  const s = fmtCleanNum(Number.isFinite(n) ? n : 0, 4);
  return s.includes(".") ? s : `${s}.0`;
}

function rgbaToAndroidHex(rgba) {
  const toHex2 = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0").toUpperCase();
  const a255 = Math.round(clamp01(Number.isFinite(rgba[3]) ? rgba[3] : 1) * 255);
  return `#${toHex2(a255)}${toHex2(rgba[0])}${toHex2(rgba[1])}${toHex2(rgba[2])}`;
}

function collectDtcgEntriesForExport(absRoot, opts = {}) {
  const st = statSync(absRoot);
  if (st.isFile()) {
    if (st.size > 5_000_000) {
      throw new Error(`Token file ${absRoot} exceeds 5 MB export size limit (${st.size} bytes).`);
    }
    let json;
    try {
      const decoded = decodeSourceBytes(readFileSync(absRoot));
      if (typeof decoded !== "string") {
        throw new Error("Binary or unreadable content.");
      }
      json = JSON.parse(decoded.replace(/^\uFEFF/, ""));
    } catch (err) {
      throw new Error(`Invalid JSON in token file ${absRoot}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!json || typeof json !== "object" || Array.isArray(json)) {
      throw new Error(`Invalid DTCG token file ${absRoot}: expected a JSON object.`);
    }
    return { isSingleFile: true, entries: [{ path: absRoot, relForMode: basename(absRoot), json }] };
  }

  const ciFsGlobal = process.platform === "darwin" || process.platform === "win32";
  const safeReal = (p) => {
    try {
      return (realpathSync.native || realpathSync)(p);
    } catch {
      return null;
    }
  };
  const normKey = (p) => (ciFsGlobal ? p.toLowerCase() : p);
  const rootReal = safeReal(absRoot) || absRoot;
  const isInsideRoot = (cand) => {
    if (!cand) return false;
    const relP = relative(ciFsGlobal ? rootReal.toLowerCase() : rootReal, ciFsGlobal ? cand.toLowerCase() : cand);
    return relP === "" || (!(relP === ".." || relP.startsWith(`..${sep}`)) && !isAbsolute(relP));
  };
  const exclusionClass = defaultExclusions(absRoot, { config: opts.config });
  const isExcluded = (relPath, isDirEntry = false) => {
    const cls = exclusionClass(relPath, isDirEntry);
    return cls === "demo" ? !isDirEntry && !opts.includeDemos : cls !== "";
  };
  const foundTokens = [];
  const visitedDirs = new Set();
  const visitedFiles = new Set();
  const symQueue = [];
  const symFiles = [];
  const queue = [absRoot];
  const classifyFile = (full, entryName, rel) => {
    const lower = entryName.toLowerCase();
    const isHardAuthTokenJson =
      /(?:^|[/_.-])(?:auth|oauth|oa|jwt|csrf|session|access|refresh|api|secret|bearer|snooze|reset|verify|invite)[/_.-]?tokens?(?:[._-][^/]*)?\.json$/i.test(
        rel
      ) ||
      /(?:^|[._-])(?:auth|oauth|oa|jwt|csrf|session|access|refresh|api|secret|bearer|snooze|reset|verify|invite)(?:$|[._-]).*tokens?(?:[._-][^/]*)?\.json$/i.test(
        lower
      ) ||
      /(?:^|\/)(?:auth|oauth|oa|jwt|csrf|session|access|refresh|api|secret|bearer)\/.+\.json$/i.test(rel);
    const isSoftAuthWordJson =
      /(?:^|[._-])(?:auth|csrf|jwt|oauth|oa|session|refresh|access|api|secret|bearer|snooze|reset|verify|invite)(?:$|[._-])/.test(lower);
    const isTokenRootDir = /^(?:tokens|design-tokens)$/i.test(basename(absRoot));
    const isInCanonicalTokensDir = isTokenRootDir || /(^|\/)(?:tokens|design-tokens)\/(?:.+\/)?[^/]+\.json$/i.test(rel);
    if (
      lower.endsWith(".json") &&
      (/\.tokens\.json$/.test(lower) ||
        /(?:^|[._-])tokens?(?:[._-][^/]*)?\.json$/.test(lower) ||
        isInCanonicalTokensDir) &&
      !isHardAuthTokenJson &&
      (!isSoftAuthWordJson || isInCanonicalTokensDir) &&
      !/(?:^|\/)(?:package|tsconfig[^/]*|.*schema.*|meta)\.json$/i.test(lower)
    ) {
      try {
        const fst = statSync(full);
        if (!fst.isFile() || fst.size > 5_000_000) return;
        const decoded = decodeSourceBytes(readFileSync(full));
        if (typeof decoded !== "string") return;
        const rawText = decoded.replace(/^\uFEFF/, "");
        const ev = hasDesignTokenEvidence(rawText);
        if (isSoftAuthWordJson ? ev.dtcg : ev.valid) {
          const parsedJson = JSON.parse(rawText);
          if (parsedJson && typeof parsedJson === "object" && !Array.isArray(parsedJson)) {
            foundTokens.push({ path: full, relForMode: rel, json: parsedJson });
          }
        }
      } catch {}
    }
  };
  while (queue.length > 0 || symQueue.length > 0) {
    const dir = queue.length > 0 ? queue.shift() : symQueue.shift();
    const realDir = safeReal(dir);
    if (!isInsideRoot(realDir)) continue;
    const visitKey = normKey(realDir);
    if (visitedDirs.has(visitKey)) continue;
    visitedDirs.add(visitKey);
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"));
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const full = join(dir, entry.name);
      const isSym = entry.isSymbolicLink();
      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      let resolvedEntry = null;
      if (isSym) {
        resolvedEntry = safeReal(full);
        if (!isInsideRoot(resolvedEntry)) continue;
        try {
          const fst = statSync(full);
          isDir = fst.isDirectory();
          isFile = fst.isFile();
        } catch {
          continue;
        }
      }
      if (isDir) {
        if (entry.name.startsWith(".")) continue;
        const dirRel = slashPath(relative(absRoot, full));
        if (isExcluded(dirRel, true)) continue;
        const realEntryDir = resolvedEntry || safeReal(full);
        if (!isInsideRoot(realEntryDir)) continue;
        const realDirRel = slashPath(relative(rootReal, realEntryDir));
        if (isExcluded(realDirRel, true)) continue;
        if (isSym) symQueue.push(full);
        else queue.push(full);
        continue;
      }
      if (!isFile) continue;
      const rel = slashPath(relative(absRoot, full));
      const realFile = resolvedEntry || safeReal(full);
      if (!isInsideRoot(realFile)) continue;
      const realRel = slashPath(relative(rootReal, realFile));
      if (isExcluded(rel, false) || isExcluded(realRel, false)) continue;
      const fileKey = normKey(realFile);
      if (isSym) symFiles.push({ full, entryName: entry.name, rel, fileKey });
      else if (!visitedFiles.has(fileKey)) {
        visitedFiles.add(fileKey);
        classifyFile(full, entry.name, rel);
      }
    }
  }
  for (const sf of symFiles.sort((a, b) => a.rel.localeCompare(b.rel, "en"))) {
    if (visitedFiles.has(sf.fileKey)) continue;
    visitedFiles.add(sf.fileKey);
    classifyFile(sf.full, sf.entryName, sf.rel);
  }
  if (foundTokens.length === 0) {
    throw new Error(`No W3C DTCG token files found in: ${absRoot}`);
  }
  return { isSingleFile: false, entries: foundTokens };
}

function buildMergedTokensForExport(rawObjOrEntries, isSingleSource) {
  if (isSingleSource) {
    const prepared = prepareFileTreeForMerge(rawObjOrEntries);
    const extendsIssues = [];
    const expanded = resolveDtcgExtends(prepared, extendsIssues);
    return flattenTokensFromExpanded(expanded, extendsIssues);
  }

  const modeLocalPaths = { light: new Set(), dark: new Set() };
  const modeExtendsGroups = { light: new Set(), dark: new Set() };
  const pendingTokenFiles = [];
  const combinedTree = {};
  const hasThemeExtModeLeaf = (node) => {
    const extModes = getTokenExtModes(node);
    return Boolean(extModes && Object.keys(extModes).some((mk) => /^(light|dark)$/i.test(mk)));
  };
  for (const tfEntry of [...rawObjOrEntries].sort((a, b) => a.path.localeCompare(b.path, "en"))) {
    const json = tfEntry.json;
    const flat = flattenTokensFromExpanded(json, []);
    const modeTarget = slashPath((tfEntry.relForMode || tfEntry.path));
    const hasLightSeg = /(?:^|[/_.-])light(?:[/_.-]|\.tokens?\.json$|\.json$)/i.test(modeTarget);
    const hasDarkSeg = /(?:^|[/_.-])dark(?:[/_.-]|\.tokens?\.json$|\.json$)/i.test(modeTarget);
    const hasLeadingRootMode = Object.keys(json).some((k) => /^(light|dark)$/i.test(k));
    const hasInternalModes =
      hasLeadingRootMode || flat.some((tok) => /^(light|dark)$/i.test(tok.path.split(".")[0] || ""));
    const fileMode = hasLightSeg && hasDarkSeg ? null : hasInternalModes ? null : hasLightSeg ? "light" : hasDarkSeg ? "dark" : null;
    const preparedJson = prepareFileTreeForMerge(json);
    const collectFilePaths = (node, segs = []) => {
      if (!node || typeof node !== "object" || Array.isArray(node)) return;
      const pStr = segs.join(".");
      const isLeaf = Boolean(pStr && isTokenLeafObject(node));
      if (isLeaf && fileMode && hasThemeExtModeLeaf(node)) return;
      if (pStr && fileMode) {
        if (typeof node.$extends === "string") modeExtendsGroups[fileMode].add(pStr);
        if (!/^(light|dark)(?:\.|$)/i.test(pStr)) modeLocalPaths[fileMode].add(pStr);
      }
      if (isLeaf) return;
      for (const [k, v] of Object.entries(node)) {
        if (k === "$root" && v && typeof v === "object" && !Array.isArray(v)) {
          collectFilePaths(v, segs);
          continue;
        }
        if (k.startsWith("$") || k === "extensions") continue;
        if ((k === "type" || k === "description") && (v == null || typeof v !== "object")) continue;
        if (v && typeof v === "object" && !Array.isArray(v)) collectFilePaths(v, [...segs, k]);
      }
    };
    collectFilePaths(preparedJson, []);
    if (fileMode) {
      for (const tok of flat) {
        const segs = tok.path.split(".");
        const hasLeadingMode = /^(light|dark)$/i.test(segs[0] || "");
        const hasExtMode = Boolean(getTokenExtModes(tok));
        if (!hasLeadingMode && !hasExtMode) modeLocalPaths[fileMode].add(tok.path);
      }
    }
    pendingTokenFiles.push({ relTf: tfEntry.relForMode, fileMode, preparedJson });
  }
  const isModeLocalTarget = (candPath, fm) => {
    if (!candPath || /^(light|dark)(?:\.|$)/i.test(candPath)) return false;
    const clean = candPath.replace(/\.\$root$/i, "");
    if (modeLocalPaths[fm].has(candPath) || modeLocalPaths[fm].has(clean)) return true;
    const parts = clean.split(".");
    for (let pi = parts.length - 1; pi >= 1; pi--) {
      if (modeExtendsGroups[fm].has(parts.slice(0, pi).join("."))) return true;
    }
    return false;
  };
  const rewriteRefStr = (ref, fm) => {
    if (typeof ref !== "string") return ref;
    if (ref.startsWith("#/")) {
      const segs = ref.slice(2).split("/").filter(Boolean).map((p) => p.replaceAll("~1", "/").replaceAll("~0", "~"));
      for (let i = segs.length; i > 0; i--) {
        if (i < segs.length && segs[i] !== "$value" && segs[i] !== "value" && segs[i] !== "$extensions" && segs[i] !== "extensions") continue;
        const cand = segs.slice(0, i).filter((seg) => seg !== "$root").join(".");
        if (isModeLocalTarget(cand, fm)) return `#/${fm}/${ref.slice(2)}`;
      }
      return ref;
    }
    const cleanRef = ref.replace(/\.\$root$/i, "");
    return isModeLocalTarget(cleanRef, fm) || isModeLocalTarget(ref, fm) ? `${fm}.${ref}` : ref;
  };
  const rewriteValRefs = (val, fm) => {
    if (typeof val === "string") {
      const m = val.trim().match(/^\{([^}]+)\}$/);
      if (m) {
        const inner = m[1].trim();
        if (isModeLocalTarget(inner, fm)) return `{${fm}.${inner}}`;
      } else if (/\{([^{}:;,"'()\r\n]+)\}/.test(val)) {
        return val.replace(/\{([^{}:;,"'()\r\n]+)\}/g, (full, rawInner) => {
          const inner = rawInner.trim();
          return inner && isModeLocalTarget(inner, fm) ? `{${fm}.${inner}}` : full;
        });
      }
      return val;
    }
    if (Array.isArray(val)) return val.map((x) => rewriteValRefs(x, fm));
    if (val && typeof val === "object") {
      const outObj = {};
      for (const [k, v] of Object.entries(val)) {
        outObj[k] = k === "$ref" ? rewriteRefStr(v, fm) : rewriteValRefs(v, fm);
      }
      return outObj;
    }
    return val;
  };
  const isSelfOrAncestorPath = (cand, curPath) => {
    const clean = String(cand || "").replace(/\.\$root$/i, "");
    return Boolean(curPath && clean) && (clean === curPath || curPath.startsWith(`${clean}.`));
  };
  const rewriteExtendsRef = (v, fm, curPath) => {
    const trimmed = v.trim();
    if (trimmed.startsWith("#/")) {
      const segs = trimmed.slice(2).split("/").filter(Boolean).map((p) => p.replaceAll("~1", "/").replaceAll("~0", "~"));
      if (segs.length > 0 && segs[segs.length - 1] === "$value") segs.pop();
      const cand = segs.filter((seg) => seg !== "$root").join(".");
      return isSelfOrAncestorPath(cand, curPath) ? v : rewriteRefStr(trimmed, fm);
    }
    const m = trimmed.match(/^\{([^}]+)\}$/);
    if (m && isSelfOrAncestorPath(m[1].trim(), curPath)) return v;
    return rewriteValRefs(v, fm);
  };
  const qualifyTree = (node, fm, pathSegs = []) => {
    if (!node || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map((x) => qualifyTree(x, fm, pathSegs));
    const curPath = pathSegs.join(".");
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === "$ref" && typeof v === "string") out[k] = rewriteRefStr(v, fm);
      else if (k === "$extends" && typeof v === "string") out[k] = rewriteExtendsRef(v, fm, curPath);
      else if (k === "$value" || k === "value" || k === "$extensions" || k === "extensions") out[k] = rewriteValRefs(v, fm);
      else {
        const nextSegs = k === "$root" ? pathSegs : [...pathSegs, k];
        out[k] = v && typeof v === "object" ? qualifyTree(v, fm, nextSegs) : v;
      }
    }
    return out;
  };
  const splitExtMode = (node) => {
    if (!node || typeof node !== "object" || Array.isArray(node)) return { modeTree: node, rootTree: null };
    if (isTokenLeafObject(node)) {
      return hasThemeExtModeLeaf(node) ? { modeTree: null, rootTree: node } : { modeTree: node, rootTree: null };
    }
    const modeOut = {};
    const rootOut = {};
    let hasModeChild = false;
    let hasRootChild = false;
    for (const [k, v] of Object.entries(node)) {
      if (k === "$root" && v && typeof v === "object" && !Array.isArray(v)) {
        const sub = splitExtMode(v);
        if (sub.modeTree) { modeOut[k] = sub.modeTree; hasModeChild = true; }
        if (sub.rootTree) { rootOut[k] = sub.rootTree; hasRootChild = true; }
      } else if (k.startsWith("$") || k === "extensions" || v == null || typeof v !== "object" || Array.isArray(v)) {
        modeOut[k] = v;
        if (k === "$extends") hasModeChild = true;
        if (k === "$type" || k === "type") rootOut[k] = v;
      } else {
        const sub = splitExtMode(v);
        if (sub.modeTree) { modeOut[k] = sub.modeTree; hasModeChild = true; }
        if (sub.rootTree) { rootOut[k] = sub.rootTree; hasRootChild = true; }
      }
    }
    return { modeTree: hasModeChild ? modeOut : null, rootTree: hasRootChild ? rootOut : null };
  };
  for (const pf of pendingTokenFiles) {
    const qualified = pf.fileMode ? qualifyTree(pf.preparedJson, pf.fileMode) : pf.preparedJson;
    if (pf.fileMode) {
      const sp = splitExtMode(qualified);
      if (sp.modeTree) mergeRawDtcgTrees(combinedTree, { [pf.fileMode]: sp.modeTree });
      if (sp.rootTree) mergeRawDtcgTrees(combinedTree, sp.rootTree);
    } else {
      mergeRawDtcgTrees(combinedTree, qualified);
    }
  }
  const extendsIssues = [];
  const expanded = resolveDtcgExtends(combinedTree, extendsIssues);
  return flattenTokensFromExpanded(expanded, extendsIssues);
}

/** Text line for a token file that could not be read: the path and the parser message come from the repository. */
export const notAnalysedLine = (bad) => `  [NOT ANALYSED] ${escCtl(bad.path)} — ${escCtl(bad.reason)}`;

/**
 * Compile W3C DTCG tokens into `dtcg`, `css`, `tailwind-v4`, `ios-swift`, or `android-xml`.
 * Resolves `$extends`, `$type` inheritance, `{alias.path}` & `$ref` chains, Light/Dark modes,
 * and W3C DTCG 2025.10 structured objects. Fails closed on unresolved/circular references or invalid format.
 * A color that is not usable is left out; exportDtcgTokensDetailed names it.
 */
export function exportDtcgTokens(targetOrObj, format = "dtcg", opts = {}) {
  return exportDtcgTokensDetailed(targetOrObj, format, opts).content;
}

/**
 * `exportDtcgTokens` as `{ content, skipped, invalid, renamed }`: `skipped` lists each token left out as `{ path, value, reason }`,
 * `invalid` the paths of the others with a value that the audit reports, and `renamed` the tokens whose name in this format was
 * taken, as `{ path, name }`.
 */
export function exportDtcgTokensDetailed(targetOrObj, format = "dtcg", opts = {}) {
  const cleanFmt = String(format ?? "dtcg").trim().toLowerCase();
  if (!EXPORT_FORMATS.has(cleanFmt)) {
    throw new Error(`Unsupported token export format '${format}'. Expected dtcg|css|tailwind-v4|ios-swift|android-xml.`);
  }

  let tokens;
  if (opts?.tokens && typeof opts.tokens === "object") {
    if (Array.isArray(opts.tokens)) throw new Error("Invalid DTCG tokens object: expected a non-array JSON object.");
    tokens = buildMergedTokensForExport(opts.tokens, true);
  } else if (targetOrObj && typeof targetOrObj === "object") {
    if (Array.isArray(targetOrObj)) throw new Error("Invalid DTCG tokens object: expected a non-array JSON object.");
    tokens = buildMergedTokensForExport(targetOrObj, true);
  } else if (typeof targetOrObj === "string" && targetOrObj.trim()) {
    const absTarget = resolve(targetOrObj.trim());
    if (!existsSync(absTarget)) {
      throw new Error(`Target not found: ${absTarget}`);
    }
    const collected = collectDtcgEntriesForExport(absTarget, opts);
    if (collected.isSingleFile) {
      tokens = buildMergedTokensForExport(collected.entries[0].json, true);
    } else {
      tokens = buildMergedTokensForExport(collected.entries, false);
    }
  } else {
    throw new Error("Valid DTCG token object, file path, or directory path is required.");
  }

  if (!Array.isArray(tokens) || (tokens.length === 0 && !(tokens[DTCG_EXTENDS_ISSUES]?.length > 0))) {
    throw new Error("No W3C DTCG tokens found to export.");
  }

  const validation = validateDtcgTokens(tokens);
  if (validation.blockingIssues.length > 0) {
    const summary = validation.blockingIssues
      .slice(0, 5)
      .map((iss) => `${iss.type} on '${iss.path}' -> '${iss.target}'`)
      .join("; ");
    throw new Error(`Cannot export DTCG tokens with unresolved or circular references: ${summary}`);
  }

  const byPath = new Map(tokens.map((t) => [t.path, t]));
  const modePrefixes = getModePrefixes(byPath);

  const pickTarget = (target, mode = null, stack = []) => {
    if (!target) return null;
    const normMode = typeof mode === "string" && mode.trim() ? mode.trim().toLowerCase() : null;
    if ((normMode === "light" || normMode === "dark") && !/^(?:light|dark)\./i.test(target)) {
      const prefixes = modePrefixes.filter((mp) => mp.toLowerCase() === normMode);
      for (const mp of prefixes) {
        const pref = `${mp}.${target}`;
        if (byPath.has(pref) && !stack.includes(pref)) return pref;
        for (let dotIdx = target.indexOf("."); dotIdx !== -1; dotIdx = target.indexOf(".", dotIdx + 1)) {
          const mid = `${target.slice(0, dotIdx)}.${mp}.${target.slice(dotIdx + 1)}`;
          if (byPath.has(mid) && !stack.includes(mid)) return mid;
        }
        const suf = `${target}.${mp}`;
        if (byPath.has(suf) && !stack.includes(suf)) return suf;
      }
    }
    return byPath.has(target) ? target : null;
  };

  const formatCssVal = (val, tokType = null, mode = null) => {
    if (val == null) return "";
    if (isW3cDimensionObj(val)) {
      return `${Number(val.value)}${val.unit.trim()}`;
    }
    if (val && typeof val === "object" && Array.isArray(val.components)) {
      const cssColor = resolveColorToCssExpr(val, byPath, [], mode);
      if (cssColor) return cssColor;
      if (typeof val.hex === "string" && val.hex.trim()) return val.hex.trim();
    }
    if (Array.isArray(val)) {
      const tLow = typeof tokType === "string" ? tokType.toLowerCase() : "";
      if (tLow === "cubicbezier" || tLow === "cubic-bezier") {
        return `cubic-bezier(${val.map(safeScalarStr).join(", ")})`;
      }
      if (tLow === "shadow" || tLow === "boxshadow" || tLow === "box-shadow") {
        return val.map((layer) => formatCssVal(layer, "shadow", mode)).filter(Boolean).join(", ");
      }
      // A DTCG gradient has stops but no kind or direction, so it becomes a stop list: `linear-gradient(90deg, var(--x))`.
      if (val.length > 0 && val.every((stop) => stop && typeof stop === "object" && hasOwn(stop, "color") && hasOwn(stop, "position"))) {
        const percent = (pos) => (typeof pos === "number" ? `${fmtCleanNum(clamp01(pos) * 100, 4)}%` : safeScalarStr(pos));
        return val.map((stop) => `${formatCssVal(stop.color, "color", mode)} ${percent(stop.position)}`).join(", ");
      }
      return val.map((item) => (typeof item === "string" && /\s/.test(item) && !/^["']/.test(item) ? JSON.stringify(item) : safeScalarStr(item))).join(", ");
    }
    if (val && typeof val === "object") {
      if (Object.prototype.hasOwnProperty.call(val, "offsetX") || Object.prototype.hasOwnProperty.call(val, "blur")) {
        const parts = [];
        if (val.inset) parts.push("inset");
        if (val.offsetX !== undefined) parts.push(formatCssVal(val.offsetX, "dimension", mode));
        if (val.offsetY !== undefined) parts.push(formatCssVal(val.offsetY, "dimension", mode));
        if (val.blur !== undefined) parts.push(formatCssVal(val.blur, "dimension", mode));
        if (val.spread !== undefined) parts.push(formatCssVal(val.spread, "dimension", mode));
        if (val.color !== undefined) parts.push(formatCssVal(val.color, "color", mode));
        return parts.filter(Boolean).join(" ");
      }
      if (Object.prototype.hasOwnProperty.call(val, "width") && Object.prototype.hasOwnProperty.call(val, "color")) {
        return [
          formatCssVal(val.width, "dimension", mode),
          typeof val.style === "string" ? (val.style || "solid") : val.style == null ? "solid" : formatCssVal(val.style, "strokeStyle", mode),
          formatCssVal(val.color, "color", mode),
        ]
          .filter(Boolean)
          .join(" ");
      }
      if (hasOwn(val, "timingFunction")) {
        return [formatCssVal(val.duration, "duration", mode), formatCssVal(val.timingFunction, "cubicBezier", mode), formatCssVal(val.delay, "duration", mode)].filter(Boolean).join(" ");
      }
      // CSS has no custom dash pattern; `dashed` is the nearest style.
      if (Array.isArray(val.dashArray)) return "dashed";
      return JSON.stringify(val);
    }
    return safeScalarStr(val);
  };

  // A line-oriented export (CSS, XML) holds one value per line: a control character in any part of a value (a string, a
  // border style, a cubic-bezier item, a mode value) would start a line of its own in the file and in the log it is printed to.
  const lineSafeVal = (ent, mode) => {
    const str = formatCssVal(ent.value, ent.type, mode);
    if (escCtl(str) !== str) {
      throw new Error(`Cannot export token '${escCtl(ent.basePath)}': its value contains a control character (${escCtl(str).slice(0, 80)}). Remove it from the token file.`);
    }
    return str;
  };
  const cssSafeVal = (ent, mode) => {
    const isFamily = /^font-?family$/i.test(ent.type || "") && (typeof ent.value === "string" || Array.isArray(ent.value));
    const str = lineSafeVal(isFamily ? { ...ent, value: cssFontFamily(ent.value) } : ent, mode);
    if (/[;{}\\]|\/\*|\*\//.test(str)) {
      throw new Error(`Cannot export CSS token '${escCtl(ent.basePath)}': its value contains unsafe CSS delimiters (${escCtl(str).slice(0, 80)}). Remove them from the token file.`);
    }
    return str;
  };

  const exportMemo = new Map();
  let exportSteps = 0;
  const MAX_EXPORT_DEPTH = 32;
  const MAX_EXPORT_STEPS = 10_000;
  const MAX_EXPORT_STR_LEN = 32_768;

  const resolveValue = (rawVal, mode = null, stack = [], callerPath = "", exprDepth = 0) => {
    if (rawVal == null) return null;
    // The step budget bounds alias fan-out for one exported token, so each top-level resolution starts afresh.
    if (exprDepth === 0) exportSteps = 0;
    if (stack.length > MAX_EXPORT_DEPTH || exprDepth > MAX_EXPORT_DEPTH * 2) {
      throw new Error(`Token alias nesting depth exceeded (${MAX_EXPORT_DEPTH}) near '${callerPath}'`);
    }
    if (++exportSteps > MAX_EXPORT_STEPS) {
      throw new Error(`Token alias expansion budget exceeded (${MAX_EXPORT_STEPS}) near '${callerPath}'`);
    }
    const resolveMemoToken = (pt) => {
      const mKey = `${mode || ""}\0${pt}`;
      if (exportMemo.has(mKey)) return exportMemo.get(mKey);
      const tVal = resolveTokenModeValue(byPath.get(pt), mode);
      const val = resolveValue(tVal, mode, [...stack, pt], pt, exprDepth + 1);
      if (typeof val === "string" && val.length > MAX_EXPORT_STR_LEN) {
        throw new Error(`Expanded token value exceeded ${MAX_EXPORT_STR_LEN} bytes at '${pt}'`);
      }
      exportMemo.set(mKey, val);
      return val;
    };
    if (typeof rawVal === "string") {
      const target = aliasTarget(rawVal);
      if (target) {
        const pt = pickTarget(target, mode, stack);
        if (!pt) throw new Error(`Unresolved token reference '{${target}}' in '${callerPath}'`);
        if (stack.includes(pt)) throw new Error(`Circular token reference: ${[...stack, pt].join(" -> ")}`);
        return resolveMemoToken(pt);
      }
      const trimmed = rawVal.trim();
      if (trimmed.length > MAX_EXPORT_STR_LEN) {
        throw new Error(`Token expression exceeded ${MAX_EXPORT_STR_LEN} bytes near '${callerPath}'`);
      }
      const ldCall = /^light-dark\s*\(/i.test(trimmed) ? parseOuterCssCall(trimmed) : null;
      if (ldCall?.fn === "light-dark") {
        const ldArgs = splitCssTopLevel(ldCall.body, ",");
        if (ldArgs.length !== 2) throw new Error(`Invalid light-dark() expression in '${callerPath}': ${trimmed}`);
        return resolveValue(mode === "dark" ? ldArgs[1] : ldArgs[0], mode, stack, callerPath, exprDepth + 1);
      }
      let expanded = trimmed;
      if (/\blight-dark\s*\(/i.test(expanded)) {
        const sel = selectLightDarkBranches(expanded, mode);
        if (sel === null) throw new Error(`Invalid inline light-dark() expression in '${callerPath}': ${trimmed}`);
        expanded = sel;
      }
      if (/\{[^}]+\}/.test(expanded)) {
        let outLen = expanded.length;
        expanded = expanded.replace(/\{([^}]+)\}/g, (_full, inner) => {
          const refKey = inner.trim().replace(/\.\$root$/i, "");
          const pt = pickTarget(refKey, mode, stack);
          if (!pt) throw new Error(`Unresolved inline reference '{${refKey}}' in '${callerPath}'`);
          if (stack.includes(pt)) throw new Error(`Circular inline reference: ${[...stack, pt].join(" -> ")}`);
          const resolvedSub = resolveMemoToken(pt);
          const formatted = formatCssVal(resolvedSub, null, mode);
          outLen += String(formatted).length - _full.length;
          if (outLen > MAX_EXPORT_STR_LEN) {
            throw new Error(`Expanded token value exceeded ${MAX_EXPORT_STR_LEN} bytes in '${callerPath}'`);
          }
          return formatted;
        });
      }
      return expanded;
    }
    if (typeof rawVal === "number" || typeof rawVal === "boolean") return rawVal;
    if (Array.isArray(rawVal)) {
      return rawVal.map((item) => resolveValue(item, mode, stack, callerPath, exprDepth + 1));
    }
    if (rawVal && typeof rawVal === "object") {
      if (typeof rawVal.$ref === "string") {
        const ptrInfo = resolveModeScopedJsonPointerRef(rawVal.$ref, byPath, (t) => pickTarget(t, mode, stack), stack, mode);
        if (!ptrInfo.valid || !ptrInfo.path) {
          throw new Error(`Unresolved JSON pointer '${rawVal.$ref}' in '${callerPath}'`);
        }
        if (stack.includes(ptrInfo.path)) {
          throw new Error(`Circular JSON pointer reference: ${[...stack, ptrInfo.path].join(" -> ")}`);
        }
        const extracted =
          ptrInfo.subPath.length > 0 || ptrInfo.extSubPath
            ? extractPointerValue(rawVal.$ref, byPath, mode, ptrInfo)
            : resolveTokenModeValue(byPath.get(ptrInfo.path), mode);
        return resolveValue(extracted, mode, [...stack, ptrInfo.path], ptrInfo.path, exprDepth + 1);
      }
      if (isW3cDimensionObj(rawVal)) {
        return { value: Number(rawVal.value), unit: rawVal.unit.trim() };
      }
      if (Array.isArray(rawVal.components)) {
        const outCol = cloneSafeDtcgValue(rawVal);
        const isRefOrAlias = (x) => (typeof x === "string" && /^\{.+\}$/.test(x.trim())) || isDtcgRefObj(x);
        outCol.components = outCol.components.map((c) => (isRefOrAlias(c) ? resolveValue(c, mode, stack, callerPath, exprDepth + 1) : c));
        if (hasOwn(outCol, "alpha") && isRefOrAlias(outCol.alpha)) {
          outCol.alpha = resolveValue(outCol.alpha, mode, stack, callerPath, exprDepth + 1);
        }
        return outCol;
      }
      const outObj = {};
      for (const [k, v] of Object.entries(rawVal)) {
        if (DANGEROUS_OBJ_KEYS.has(k)) continue;
        outObj[k] = resolveValue(v, mode, stack, callerPath, exprDepth + 1);
      }
      return outObj;
    }
    return rawVal;
  };

  const resolvedTypes = new Map();
  const resolveTokenType = (tok, externalSeen = new Set(), depth = 0) => {
    if (!tok) return null;
    if (resolvedTypes.has(tok.path)) return resolvedTypes.get(tok.path);
    if (externalSeen.has(tok.path)) return tok.type ?? null;
    const chain = [];
    const seen = new Set(externalSeen);
    let cur = tok;
    let t = null;
    while (cur) {
      if (resolvedTypes.has(cur.path)) {
        t = resolvedTypes.get(cur.path);
        break;
      }
      if (seen.has(cur.path)) {
        t = cur.type ?? null;
        break;
      }
      chain.push(cur);
      seen.add(cur.path);
      if (typeof cur.type === "string" && cur.type) {
        t = cur.type;
        break;
      }
      const rawValRef = cur.value && typeof cur.value === "object" && typeof cur.value.$ref === "string" ? cur.value.$ref.trim() : null;
      const rawTokRef = rawValRef || (typeof cur.ref === "string" ? cur.ref.trim() : null);
      if (rawTokRef && rawTokRef.startsWith("#/")) {
        const curModeIdx = findThemeModeSegIndex(cur, byPath);
        const curMode = curModeIdx !== -1 ? cur.path.split(".")[curModeIdx].toLowerCase() : null;
        const pickTypeTarget = (cand) =>
          pickTarget(cand, curMode, [...seen]) ||
          pickTarget(cand, "light", [...seen]) ||
          pickTarget(cand, "dark", [...seen]);
        const ptrInfo = resolveModeScopedJsonPointerRef(rawTokRef, byPath, pickTypeTarget, [...seen], curMode);
        if (ptrInfo.valid && ptrInfo.path && !seen.has(ptrInfo.path) && (ptrInfo.subPath.length > 0 || ptrInfo.extSubPath)) {
          const rest = ptrInfo.extSubPath ? ["$extensions", ...ptrInfo.extSubPath] : ["$value", ...ptrInfo.subPath];
          const parentType =
            depth < MAX_EXPORT_DEPTH ? resolveTokenType(byPath.get(ptrInfo.path), seen, depth + 1) : byPath.get(ptrInfo.path)?.type ?? null;
          const inf = inferPointerTargetType(parentType, rest);
          if (inf.known) {
            t = inf.type;
          }
          break;
        }
      }
      const valRefTarget = rawValRef ? pointerTarget(rawValRef, byPath) : null;
      const target = aliasTarget(cur.value) ?? valRefTarget ?? (cur.ref ? pointerTarget(cur.ref, byPath) : null);
      const pt = target ? pickTarget(target, null, [...seen]) : null;
      if (pt && !seen.has(pt) && byPath.has(pt)) {
        cur = byPath.get(pt);
        continue;
      }
      if (depth < MAX_EXPORT_DEPTH) {
        const em = getTokenExtModes(cur);
        if (em) {
          for (const mk of Object.keys(em)) {
            const mv = unwrapModeEntry(em[mk]);
            const mTarget = aliasTarget(mv);
            if (mTarget) {
              const mPt = pickTarget(mTarget, mk.toLowerCase(), [...seen]);
              if (mPt && !seen.has(mPt) && byPath.has(mPt)) {
                t = resolveTokenType(byPath.get(mPt), seen, depth + 1);
                if (t) break;
              }
            }
          }
        }
      }
      if (!t && depth === 0) {
        const sampleVal = resolveValue(cur.value ?? (cur.ref ? { $ref: cur.ref } : null), "light", [cur.path], cur.path);
        if (isW3cDimensionObj(sampleVal)) {
          t = /^(?:ms|s)$/i.test(sampleVal.unit) ? "duration" : "dimension";
        } else if (sampleVal && typeof sampleVal === "object" && Array.isArray(sampleVal.components)) {
          t = "color";
        } else if (typeof sampleVal === "string") {
          const s = sampleVal.trim();
          if (parseCssColorToSpaceColor(s) !== null) t = "color";
          else if (/^-?(?:\d+(?:\.\d+)?|\.\d+)(?:px|rem|em|dp|sp|pt)$/i.test(s)) t = "dimension";
          else if (/^-?(?:\d+(?:\.\d+)?|\.\d+)(?:ms|s)$/i.test(s)) t = "duration";
        } else if (typeof sampleVal === "number") {
          t = "number";
        }
      }
      break;
    }
    let carry = typeof t === "string" && t ? t : null;
    for (let i = chain.length - 1; i >= 0; i--) {
      const ownType = typeof chain[i].type === "string" && chain[i].type ? chain[i].type : null;
      carry = ownType ?? carry ?? null;
      resolvedTypes.set(chain[i].path, carry);
    }
    return chain.length > 0 ? resolvedTypes.get(chain[0].path) : t;
  };
  for (const tok of tokens) resolveTokenType(tok);

  // Build ordered light/base & dark token maps
  const lightEntries = new Map();
  const darkEntries = new Map();
  const dtcgOutRecords = [];

  for (const tok of tokens) {
    const tType = resolvedTypes.get(tok.path) || null;
    const extModes = getTokenExtModes(tok);
    const lightExtKey = getModeKey(extModes, "light");
    const darkExtKey = getModeKey(extModes, "dark");
    const modeIdx = findThemeModeSegIndex(tok, byPath);
    const baseValInput = tok.value ?? (tok.ref ? { $ref: tok.ref } : null);

    if (modeIdx !== -1) {
      const parts = tok.path.split(".");
      const mName = parts[modeIdx].toLowerCase();
      const basePath = [...parts.slice(0, modeIdx), ...parts.slice(modeIdx + 1)].join(".");
      const resVal = resolveValue(baseValInput, mName, [tok.path], tok.path);
      const entry = { basePath, origPath: tok.path, type: tType, value: resVal, description: tok.description };
      if (mName === "light") lightEntries.set(basePath, entry);
      else darkEntries.set(basePath, entry);
      dtcgOutRecords.push({ path: tok.path, type: tType, value: resVal, description: tok.description, extModes: null });
      continue;
    }

    if (lightExtKey || darkExtKey) {
      const lRaw = lightExtKey ? unwrapModeEntry(extModes[lightExtKey]) : baseValInput;
      const dRaw = darkExtKey ? unwrapModeEntry(extModes[darkExtKey]) : baseValInput;
      const lVal = lRaw != null ? resolveValue(lRaw, "light", [tok.path], tok.path) : null;
      const dVal = dRaw != null ? resolveValue(dRaw, "dark", [tok.path], tok.path) : null;
      if (lVal != null) lightEntries.set(tok.path, { basePath: tok.path, origPath: tok.path, type: tType, value: lVal, description: tok.description });
      if (dVal != null) darkEntries.set(tok.path, { basePath: tok.path, origPath: tok.path, type: tType, value: dVal, description: tok.description });
      const outModes = {};
      if (lVal != null) outModes.light = lVal;
      if (dVal != null) outModes.dark = dVal;
      dtcgOutRecords.push({
        path: tok.path,
        type: tType,
        value: lVal ?? dVal,
        description: tok.description,
        extModes: Object.keys(outModes).length > 0 ? outModes : null,
      });
      continue;
    }

    const lVal = resolveValue(baseValInput, "light", [tok.path], tok.path);
    const dVal = resolveValue(baseValInput, "dark", [tok.path], tok.path);
    const differsByMode = JSON.stringify(lVal) !== JSON.stringify(dVal);
    lightEntries.set(tok.path, { basePath: tok.path, origPath: tok.path, type: tType, value: lVal, description: tok.description });
    if (differsByMode) {
      darkEntries.set(tok.path, { basePath: tok.path, origPath: tok.path, type: tType, value: dVal, description: tok.description });
      dtcgOutRecords.push({
        path: tok.path,
        type: tType,
        value: lVal,
        description: tok.description,
        extModes: { light: lVal, dark: dVal },
      });
    } else {
      dtcgOutRecords.push({ path: tok.path, type: tType, value: lVal, description: tok.description, extModes: null });
    }
  }

  // A color that no browser can read must not reach a build, alone or in a shadow, border or gradient.
  const isObj = (val) => Boolean(val) && typeof val === "object";
  const unusableColor = (val, type) => {
    if (Array.isArray(val)) return val.map((item) => unusableColor(item, type)).find(Boolean) ?? null;
    if (isObj(val) && hasOwn(val, "color") && !hasOwn(val, "components")) return unusableColor(val.color, "color");
    if (String(type).toLowerCase() !== "color" || val == null) return null;
    const isUsable = isObj(val)
      ? resolveColorRgba(val, byPath, [], null) || (typeof val.hex === "string" && parseCssColorToRgba(val.hex.trim()))
      : typeof val === "string" && (CSS_UNKNOWN_COLOR_RE.test(val) || parseCssColorToRgba(val.trim()));
    return isUsable ? null : dtcgColorValueProblem(val) || "not a parseable color";
  };
  const skipped = [];
  for (const [mode, entries] of [["light", lightEntries], ["dark", darkEntries]]) {
    for (const ent of entries.values()) {
      const reason = unusableColor(ent.value, ent.type);
      if (!reason) continue;
      // A value that is left out still stops the export when it is unsafe.
      if (cleanFmt === "css" || cleanFmt === "tailwind-v4") {
        if (typeof ent.value === "string") cssSafeVal(ent, mode);
      } else if (cleanFmt !== "dtcg") lineSafeVal(ent, mode);
      if (!skipped.some((sk) => sk.path === ent.origPath)) skipped.push({ path: ent.origPath, value: fmtDtcgVal(ent.value), reason });
    }
  }
  const skippedPaths = new Set(skipped.map((sk) => sk.path));
  for (const entries of [lightEntries, darkEntries]) for (const [key, ent] of entries) if (skippedPaths.has(ent.origPath)) entries.delete(key);
  const invalid = [...new Set(validation.valueIssues.filter((iss) => iss.type !== "legacy_key" && !skippedPaths.has(iss.path)).map((iss) => iss.path))];
  const renamed = [];
  const done = (content) => ({ content, skipped, invalid, renamed });

  // Format: DTCG JSON
  if (cleanFmt === "dtcg") {
    const rootTree = {};
    const setNestedLeaf = (dotPath, leafObj) => {
      const segs = String(dotPath || "").split(".").filter((s) => s && !DANGEROUS_OBJ_KEYS.has(s));
      if (segs.length === 0) return;
      let cur = rootTree;
      for (let i = 0; i < segs.length - 1; i++) {
        const s = segs[i];
        if (!hasOwn(cur, s) || !cur[s] || typeof cur[s] !== "object" || Array.isArray(cur[s])) {
          cur[s] = {};
        } else if (hasOwn(cur[s], "$value") || hasOwn(cur[s], "$ref")) {
          cur[s] = { $root: cur[s] };
        }
        cur = cur[s];
      }
      const last = segs[segs.length - 1];
      if (
        hasOwn(cur, last) &&
        cur[last] &&
        typeof cur[last] === "object" &&
        !Array.isArray(cur[last]) &&
        !hasOwn(cur[last], "$value") &&
        !hasOwn(cur[last], "$ref")
      ) {
        cur[last].$root = leafObj;
      } else {
        cur[last] = leafObj;
      }
    };
    for (const rec of dtcgOutRecords) {
      if (skippedPaths.has(rec.path)) continue;
      const leaf = {};
      if (typeof rec.type === "string" && rec.type) leaf.$type = rec.type;
      leaf.$value = rec.value;
      if (rec.description) leaf.$description = rec.description;
      if (rec.extModes) leaf.$extensions = { mode: rec.extModes };
      setNestedLeaf(rec.path, leaf);
    }
    return done(JSON.stringify(rootTree, null, 2) + "\n");
  }

  // Expand composite typography objects into leaf entries for non-DTCG targets
  const expandEntriesForFlatTargets = (entriesMap) => {
    const out = [];
    for (const ent of entriesMap.values()) {
      const tLow = typeof ent.type === "string" ? ent.type.toLowerCase() : "";
      if (tLow === "typography" && ent.value && typeof ent.value === "object" && !Array.isArray(ent.value) && !isW3cDimensionObj(ent.value)) {
        const subTypeMap = {
          fontFamily: "fontFamily",
          fontSize: "fontSize",
          fontWeight: "fontWeight",
          lineHeight: "lineHeight",
          letterSpacing: "letterSpacing",
        };
        for (const [k, v] of Object.entries(ent.value)) {
          if (DANGEROUS_OBJ_KEYS.has(k) || v == null) continue;
          out.push({ ...ent, basePath: `${ent.basePath}.${k}`, type: hasOwn(subTypeMap, k) ? subTypeMap[k] : ent.type, value: v });
        }
      } else {
        out.push(ent);
      }
    }
    // Only DTCG knows the weight names ("semi-bold"); CSS, Swift and Android need the number.
    return out.map((ent) => (/^font-?weight$/i.test(ent.type || "") ? { ...ent, value: fontWeightNumber(ent.value) ?? ent.value } : ent));
  };

  const flatLight = expandEntriesForFlatTargets(lightEntries);
  const flatDark = expandEntriesForFlatTargets(darkEntries);

  // Format: CSS / Tailwind v4
  if (cleanFmt === "css" || cleanFmt === "tailwind-v4") {
    const usedBaseVars = new Set();
    const baseVarByPath = new Map();
    const baseLines = [];
    for (const ent of flatLight) {
      const rawVar = cleanFmt === "tailwind-v4" ? toTailwindV4VarName(ent.basePath, ent.type) : `--${toKebabSlug(ent.basePath) || "token"}`;
      const varName = allocCssVarName(rawVar, usedBaseVars);
      if (varName !== rawVar) renamed.push({ path: ent.basePath, name: varName });
      baseVarByPath.set(ent.basePath, varName);
      baseLines.push(`  ${varName}: ${cssSafeVal(ent, "light")};`);
    }
    const usedDarkVars = new Set();
    const darkLines = [];
    for (const ent of flatDark) {
      const rawVar =
        baseVarByPath.get(ent.basePath) ||
        (cleanFmt === "tailwind-v4" ? toTailwindV4VarName(ent.basePath, ent.type) : `--${toKebabSlug(ent.basePath) || "token"}`);
      const varName = allocCssVarName(rawVar, usedDarkVars);
      darkLines.push(`  ${varName}: ${cssSafeVal(ent, "dark")};`);
    }
    const lines = [
      cleanFmt === "tailwind-v4"
        ? `/* Generated from DTCG tokens for Tailwind CSS v4 by DSAF */`
        : `/* Generated from DTCG tokens by DSAF */`,
      cleanFmt === "tailwind-v4" ? "@theme {" : ":root {",
      ...baseLines,
      "}",
    ];
    if (darkLines.length > 0) {
      lines.push("", '[data-theme="dark"], .dark {', ...darkLines, "}");
    }
    return done(lines.join("\n") + "\n");
  }

  // Helper: extract numeric dimension in points (16px base for rem/em)
  const parseDimensionPts = (val) => {
    if (isW3cDimensionObj(val)) {
      const n = Number(val.value);
      const u = val.unit.trim().toLowerCase();
      if (u === "rem" || u === "em") return n * 16;
      if (u === "px" || u === "dp" || u === "sp" || u === "pt") return n;
      return null;
    }
    if (typeof val === "string") {
      const m = /^(-?(?:\d+(?:\.\d+)?|\.\d+))\s*(px|rem|em|dp|sp|pt)?$/i.exec(val.trim());
      if (m) {
        const n = Number.parseFloat(m[1]);
        const u = (m[2] || "px").toLowerCase();
        if (u === "rem" || u === "em") return n * 16;
        return n;
      }
    }
    if (typeof val === "number" && Number.isFinite(val)) return val;
    return null;
  };

  const parseDurationSec = (val) => {
    if (isW3cDimensionObj(val)) {
      const n = Number(val.value);
      const u = val.unit.trim().toLowerCase();
      if (u === "ms") return n / 1000;
      if (u === "s") return n;
      return null;
    }
    if (typeof val === "string") {
      const m = /^(-?(?:\d+(?:\.\d+)?|\.\d+))\s*(ms|s)$/i.exec(val.trim());
      if (m) {
        const n = Number.parseFloat(m[1]);
        return m[2].toLowerCase() === "ms" ? n / 1000 : n;
      }
    }
    return null;
  };

  const resolveToColorRgba = (val, mode) => {
    if (val && typeof val === "object" && Array.isArray(val.components)) {
      return resolveColorRgba(val, byPath, [], mode);
    }
    if (typeof val === "string") {
      return resolveColorRgba(val, byPath, [], mode);
    }
    return null;
  };

  const resolveToSwiftChannels = (val, mode) => {
    if (val && typeof val === "object" && Array.isArray(val.components) && val.components.length >= 3) {
      const cs = typeof val.colorSpace === "string" ? val.colorSpace.toLowerCase() : val.colorSpace == null ? "srgb" : "";
      const alpha =
        typeof val.alpha === "string" && /^none$/i.test(val.alpha.trim())
          ? 0
          : typeof val.alpha === "number" && Number.isFinite(val.alpha)
          ? clamp01(val.alpha)
          : 1;
      const nums = val.components.slice(0, 3).map((n) => (typeof n === "string" && /^none$/i.test(n.trim()) ? 0 : n));
      if (cs === "srgb" && nums.every((n) => typeof n === "number" && Number.isFinite(n))) {
        const isLegacy255 =
          nums.every((n) => n >= 0 && n <= 255) &&
          (nums.some((n) => n > 2) || (nums.every((n) => Number.isInteger(n)) && nums.some((n) => n > 1)));
        return isLegacy255
          ? [clamp01(nums[0] / 255), clamp01(nums[1] / 255), clamp01(nums[2] / 255), alpha]
          : [clamp01(nums[0]), clamp01(nums[1]), clamp01(nums[2]), alpha];
      }
    }
    const rgba = resolveToColorRgba(val, mode);
    if (!rgba) return null;
    return [clamp01(rgba[0] / 255), clamp01(rgba[1] / 255), clamp01(rgba[2] / 255), clamp01(rgba[3] ?? 1)];
  };

  // Format: iOS Swift
  if (cleanFmt === "ios-swift") {
    const quoteSwiftString = (str) =>
      JSON.stringify(str).replace(/(\\+)u([0-9a-fA-F]{4})/g, (m, slashes, hex) =>
        slashes.length % 2 === 1 ? `${slashes.slice(0, -1)}\\u{${hex.toUpperCase()}}` : m
      );
    const swiftNames = new Map(); // path -> name: a token has the same name in `Dark`
    const emitSwiftDecl = (ent, mode, usedLower, indent = "    ") => {
      const lightName = mode === "dark" ? swiftNames.get(ent.basePath) : undefined;
      const ident = lightName ?? allocSwiftIdent(ent.basePath, usedLower);
      if (!lightName && ident.replaceAll("`", "") !== toSwiftIdentBase(ent.basePath)) renamed.push({ path: ent.basePath, name: ident });
      if (mode !== "dark") swiftNames.set(ent.basePath, ident);
      const tLow = typeof ent.type === "string" ? ent.type.toLowerCase() : "";
      if (tLow === "color" || (ent.value && typeof ent.value === "object" && Array.isArray(ent.value.components))) {
        const ch = resolveToSwiftChannels(ent.value, mode);
        if (ch) {
          return `${indent}public static let ${ident} = UIColor(red: ${fmtSwiftFloat(ch[0])}, green: ${fmtSwiftFloat(ch[1])}, blue: ${fmtSwiftFloat(ch[2])}, alpha: ${fmtSwiftFloat(ch[3])})`;
        }
      }
      if (
        tLow === "dimension" ||
        tLow === "spacing" ||
        tLow === "borderradius" ||
        tLow === "border-radius" ||
        tLow === "radius" ||
        tLow === "borderwidth" ||
        tLow === "border-width" ||
        tLow === "fontsize" ||
        tLow === "font-size" ||
        tLow === "letterspacing" ||
        tLow === "letter-spacing" ||
        tLow === "lineheight" ||
        tLow === "line-height" ||
        isW3cDimensionObj(ent.value)
      ) {
        if (tLow === "duration" || (isW3cDimensionObj(ent.value) && /^(?:ms|s)$/i.test(ent.value.unit))) {
          const sec = parseDurationSec(ent.value);
          if (sec !== null) return `${indent}public static let ${ident}: TimeInterval = ${fmtSwiftCgFloat(sec)}`;
        }
        const pts = parseDimensionPts(ent.value);
        if (pts !== null) {
          return `${indent}public static let ${ident}: CGFloat = ${fmtSwiftCgFloat(pts)}`;
        }
      }
      if (tLow === "duration") {
        const sec = parseDurationSec(ent.value);
        if (sec !== null) return `${indent}public static let ${ident}: TimeInterval = ${fmtSwiftCgFloat(sec)}`;
      }
      if ((tLow === "fontweight" || tLow === "font-weight") && typeof ent.value === "number" && Number.isInteger(ent.value)) {
        return `${indent}public static let ${ident}: Int = ${ent.value}`;
      }
      if ((tLow === "number" || tLow === "opacity" || tLow === "fontweight" || tLow === "font-weight") && typeof ent.value === "number" && Number.isFinite(ent.value)) {
        return `${indent}public static let ${ident}: Double = ${fmtSwiftCgFloat(ent.value)}`;
      }
      const strVal = lineSafeVal(ent, mode);
      return `${indent}public static let ${ident}: String = ${quoteSwiftString(strVal)}`;
    };

    const usedSwift = new Set();
    const lines = ["import UIKit", "", "public enum Tokens {"];
    for (const ent of flatLight) {
      lines.push(emitSwiftDecl(ent, "light", usedSwift, "    "));
    }
    if (flatDark.length > 0) {
      lines.push("", "    public enum Dark {");
      for (const ent of flatDark) {
        lines.push(emitSwiftDecl(ent, "dark", usedSwift, "        "));
      }
      lines.push("    }");
    }
    lines.push("}");
    return done(lines.join("\n") + "\n");
  }

  // Format: Android XML
  const isFontSizeDimension = (ent) => {
    const tLow = typeof ent.type === "string" ? ent.type.toLowerCase() : "";
    if (tLow === "fontsize" || tLow === "font-size") return true;
    const normPath = String(ent.basePath || "");
    return /(?:^|[._-])(?:font[-_]?size|text[-_]?size|type[-_]?scale|scale[-_](?:display|heading|body|caption)|(?:^|\.)text\.(?:xs|sm|base|md|lg|[2-9]?xl)|fs[-_])/i.test(
      normPath
    ) || /(?:^|\.)typography\..*size/i.test(normPath);
  };
  const usedAndroidNames = new Set();
  const androidNames = new Map(); // path -> name: the dark value of a token has its name with `_dark`
  const emitAndroidLine = (ent, mode, suffixTag = "") => {
    const plainName = allocAndroidName(ent.basePath, new Set(), suffixTag);
    const lightName = androidNames.get(ent.basePath);
    const resName = suffixTag && lightName ? allocAndroidName(lightName, usedAndroidNames, suffixTag) : allocAndroidName(ent.basePath, usedAndroidNames, suffixTag);
    if (!suffixTag) androidNames.set(ent.basePath, resName);
    if (resName !== plainName && !renamed.some((x) => x.path === ent.basePath)) renamed.push({ path: ent.basePath, name: resName });
    const tLow = typeof ent.type === "string" ? ent.type.toLowerCase() : "";
    if (tLow === "color" || (ent.value && typeof ent.value === "object" && Array.isArray(ent.value.components))) {
      const rgba = resolveToColorRgba(ent.value, mode);
      if (rgba) {
        return `  <color name="${resName}">${rgbaToAndroidHex(rgba)}</color>`;
      }
    }
    const isDimType =
      tLow === "dimension" ||
      tLow === "spacing" ||
      tLow === "borderradius" ||
      tLow === "border-radius" ||
      tLow === "radius" ||
      tLow === "borderwidth" ||
      tLow === "border-width" ||
      tLow === "fontsize" ||
      tLow === "font-size" ||
      tLow === "letterspacing" ||
      tLow === "letter-spacing" ||
      isW3cDimensionObj(ent.value);
    if (isDimType && !(isW3cDimensionObj(ent.value) && /^(?:ms|s)$/i.test(ent.value.unit))) {
      const pts = parseDimensionPts(ent.value);
      if (pts !== null) {
        const unit = isFontSizeDimension(ent) ? "sp" : "dp";
        return `  <dimen name="${resName}">${fmtCleanNum(pts, 4)}${unit}</dimen>`;
      }
    }
    if ((tLow === "fontweight" || tLow === "font-weight") && typeof ent.value === "number" && Number.isInteger(ent.value)) {
      return `  <integer name="${resName}">${ent.value}</integer>`;
    }
    const strVal = lineSafeVal(ent, mode);
    return `  <string name="${resName}">${escapeAndroidString(strVal)}</string>`;
  };

  const xmlLines = ['<?xml version="1.0" encoding="utf-8"?>', "<resources>"];
  for (const ent of flatLight) {
    xmlLines.push(emitAndroidLine(ent, "light", ""));
  }
  if (flatDark.length > 0) {
    xmlLines.push("  <!-- Dark mode tokens -->");
    for (const ent of flatDark) {
      xmlLines.push(emitAndroidLine(ent, "dark", "_dark"));
    }
  }
  xmlLines.push("</resources>");
  return done(xmlLines.join("\n") + "\n");
}

/** Writes an export to `out` or to stdout, tells on stderr what is not as in the token files, and ends the process: 1 when a color is left out. */
function runExportCli(target, format, out, rootDir) {
  try {
    const { content, skipped, invalid, renamed } = exportDtcgTokensDetailed(target, format);
    if (out) writeValidatedOutputFile(out, content, { label: "--out", rootDir });
    else process.stdout.write(content); // with --out the file is the output: nothing from the token files reaches the log
    const some = (list) => list.slice(0, 5).map((x) => escCtl(x)).join(", ") + (list.length > 5 ? ` and ${list.length - 5} more` : "");
    if (renamed.length > 0) console.error(`Note: another token has the same name in this format, so the name got a number: ${some(renamed.map((x) => `${x.path} is ${x.name}`))}.`);
    if (invalid.length > 0) console.error(`Note: exported as written, but \`dsaf tokens\` reports the value: ${some(invalid)}.`);
    for (const sk of skipped) console.error(`Error: not exported: ${escCtl(sk.path)} = ${escCtl(sk.value)} (${escCtl(sk.reason)}).`);
    process.exit(skipped.length > 0 ? 1 : 0);
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(errorExitCode(err));
  }
}

// The self-test suite lives in audit-tokens-selftest.mjs and is loaded only for --self-test, so normal tokens runs never parse it.
async function runSelfTest() {
  let selfTest;
  try {
    selfTest = await import("./audit-tokens-selftest.mjs");
  } catch (err) {
    if (err?.code !== "ERR_MODULE_NOT_FOUND" || !String(err.message).includes("audit-tokens-selftest.mjs")) throw err;
    console.error("ERROR: dsaf tokens --self-test needs audit-tokens-selftest.mjs, and the self-test suites are not part of the published package. Run them from a repository checkout of cyberskill-official/dsaf.");
    return 2;
  }
  return selfTest.runSelfTest({
    TOKENS_MODULE_URL: import.meta.url,
    analyzeDtcgModesAndContrast,
    colorSpaceComponentsToSrgb,
    countColorHitsInSegment,
    dtcgColorValueProblem,
    dtcgDimensionValueProblem,
    dtcgFontWeightValueProblem,
    dtcgNameIssues,
    jsonKeyLineIndex,
    evalCssNumericExpr,
    evaluateTonalGradeScale,
    exportDtcgTokens,
    exportDtcgTokensDetailed,
    fontWeightNumber,
    extractAtThemeVars,
    extractSpacingValueBranches,
    findBalIdx,
    flattenTokens,
    findProjectConfigFiles,
    notAnalysedLine,
    parseCssColorToRgba,
    parseCssColorToSpaceColor,
    prepareFileTreeForMerge,
    resolveColorRgba,
    resolveDtcgExtends,
    scanTarget,
    splitCssTopLevel,
    splitCssTopLevelSpaces,
    tailwindConfigScales,
    tailwindConfigVarUses,
    toTailwindV4VarName,
    validateDtcgTokens,
    wideColorInSrgbGamutToRgba,
  });
}

function canonOutputPath(rawPath) {
  const ci = process.platform === "darwin" || process.platform === "win32";
  const normCase = (p) => (ci ? p.toLowerCase() : p);
  const abs = resolve(rawPath);
  const tail = [];
  let probe = abs;
  while (true) {
    try {
      const rp = (realpathSync.native || realpathSync)(probe);
      return normCase(tail.length > 0 ? join(rp, ...tail) : rp);
    } catch {
      const parent = dirname(probe);
      if (parent === probe) return normCase(abs);
      tail.unshift(basename(probe));
      probe = parent;
    }
  }
}

function main() {
  const argv = process.argv.slice(2);
  const assertNotFlagValue = (val, flagName) => {
    const trimmed = String(val ?? "").trim();
    if (!trimmed || trimmed.startsWith("--") || trimmed === "-h") {
      console.error(`Error: invalid value '${escCtl(val)}' for ${escCtl(flagName)} (looks like a CLI flag; provide an explicit value instead).`);
      process.exit(2);
    }
  };

  if (argv[0] === "export") {
    let values;
    let positionals;
    try {
      ({ values, positionals } = parseArgs({
        args: argv.slice(1),
        allowPositionals: true,
        options: {
          format: { type: "string" },
          out: { type: "string" },
          export: { type: "string" },
          json: { type: "boolean", default: false },
          sarif: { type: "string" },
          github: { type: "boolean", default: false },
          "report-unused-ignores": { type: "boolean", default: false },
          "include-demos": { type: "boolean", default: false },
          scope: { type: "string" },
          "self-test": { type: "boolean", default: false },
          help: { type: "boolean", short: "h", default: false },
        },
      }));
    } catch (err) {
      console.error(`ERROR: ${safeErr(err)}`);
      process.exit(2);
    }
    if (values.help) {
      console.log(cliUsage(
        "Usage:\n  node skill/scripts/audit-tokens.mjs <dir-or-tokens-json> [--scope <subdir>] [--include-demos] [--json] [--out <file>] [--sarif <file>] [--format json|sarif|dense] [--github] [--report-unused-ignores] [--profile wcag22-aa|wcag21-aa|design-system|strict] [--rule-set <version>] [--config <dsaf.config.json>] [--max-file-size <bytes>] [--fail-on floor|reflex|finish|none] [--sarif-max-results <n>] [--self-test] [--help]\n  node skill/scripts/audit-tokens.mjs <dir-or-tokens-json> --export <dtcg|css|tailwind-v4|ios-swift|android-xml> [--out <file>]\n  node skill/scripts/audit-tokens.mjs export [dir-or-tokens-json] [--format <dtcg|css|tailwind-v4|ios-swift|android-xml>] [--out <file>]\n" +
          EXIT_CODES_HELP + " (tokens: default --fail-on none; 3 also when a token file is unreadable or invalid JSON)"
      ));
      process.exit(0);
    }
    const badSubFlags = [];
    if (values.json) badSubFlags.push("--json");
    if (values.sarif !== undefined) badSubFlags.push("--sarif");
    if (values.github) badSubFlags.push("--github");
    if (values.export !== undefined) badSubFlags.push("--export");
    if (values.scope !== undefined) badSubFlags.push("--scope");
    if (values["include-demos"]) badSubFlags.push("--include-demos");
    if (values["report-unused-ignores"]) badSubFlags.push("--report-unused-ignores");
    if (values["self-test"]) badSubFlags.push("--self-test");
    if (badSubFlags.length > 0) {
      console.error(`Error: incompatible flags for 'tokens export': ${badSubFlags.join(", ")}. Only --format and --out are supported.`);
      process.exit(2);
    }
    if (positionals.length > 1) {
      console.error(`Error: unexpected extra positional argument '${escCtl(positionals[1])}'. Pass at most one [dir-or-tokens-json].`);
      process.exit(2);
    }
    const target = positionals[0] ?? ".";
    if (values.format !== undefined) assertNotFlagValue(values.format, "--format");
    if (values.out !== undefined) assertNotFlagValue(values.out, "--out");
    assertNotFlagValue(target, "<target>");
    const exportFmt = String(values.format ?? "dtcg").trim().toLowerCase();
    if (!EXPORT_FORMATS.has(exportFmt)) {
      console.error(`Error: invalid export --format '${escCtl(values.format)}'. Expected dtcg|css|tailwind-v4|ios-swift|android-xml.`);
      process.exit(2);
    }
    const absCliTarget = resolve(target);
    if (!existsSync(absCliTarget)) {
      console.error(`Error: Path not found: ${escCtl(absCliTarget)}`);
      process.exit(2);
    }
    const targetRoot = statSync(absCliTarget).isDirectory() ? absCliTarget : dirname(absCliTarget);
    if (values.out !== undefined) {
      try {
        assertWritableOutputFile(values.out, "--out", { rootDir: targetRoot });
      } catch (err) {
        console.error(`Error: ${safeErr(err)}`);
        process.exit(2);
      }
    }
    runExportCli(target, exportFmt, values.out, targetRoot);
  }

  let values;
  let positionals;
  let failOn;
  let sarifMaxResults;
  try {
    ({ values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        json: { type: "boolean", default: false },
        format: { type: "string" },
        export: { type: "string" },
        out: { type: "string" },
        sarif: { type: "string" },
        github: { type: "boolean", default: false },
        "report-unused-ignores": { type: "boolean", default: false },
        "include-demos": { type: "boolean", default: false },
        scope: { type: "string" },
        "fail-on": { type: "string" },
        "sarif-max-results": { type: "string" },
        profile: { type: "string" },
        "rule-set": { type: "string" },
        config: { type: "string" },
        "max-file-size": { type: "string" },
        "gate-vendored": { type: "boolean", default: false },
        "self-test": { type: "boolean", default: false },
        ...(process.argv.includes("--self-test") ? { filter: { type: "string" } } : {}), // read by sections-selftest.mjs
        help: { type: "boolean", short: "h", default: false },
      },
    }));
    // ponytail: `tokens` defaults --fail-on none for standalone informational drift runs unless the caller sets --fail-on.
    failOn = values["fail-on"] === undefined ? "none" : assertFailOn(values["fail-on"]);
    sarifMaxResults = parseSarifMaxResults(values["sarif-max-results"]);
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(2);
  }

  if (values.help) {
    console.log(cliUsage(
      "Usage:\n  node skill/scripts/audit-tokens.mjs <dir-or-tokens-json> [--scope <subdir>] [--include-demos] [--json] [--out <file>] [--sarif <file>] [--format json|sarif|dense] [--github] [--report-unused-ignores] [--profile wcag22-aa|wcag21-aa|design-system|strict] [--rule-set <version>] [--config <dsaf.config.json>] [--max-file-size <bytes>] [--gate-vendored] [--fail-on floor|reflex|finish|none] [--sarif-max-results <n>] [--self-test] [--help]\n  node skill/scripts/audit-tokens.mjs <dir-or-tokens-json> --export <dtcg|css|tailwind-v4|ios-swift|android-xml> [--out <file>]\n  node skill/scripts/audit-tokens.mjs export [dir-or-tokens-json] [--format <dtcg|css|tailwind-v4|ios-swift|android-xml>] [--out <file>]\n" +
        EXIT_CODES_HELP + " (tokens: default --fail-on none; 3 also when a token file is unreadable or invalid JSON)"
    ));
    process.exit(0);
  }
  if (values["self-test"]) {
    // Asynchronous only because the suite file is imported on demand; main() stays synchronous (no top-level await).
    runSelfTest().then((code) => process.exit(code), (err) => process.nextTick(() => { throw err; }));
    return;
  }
  if (values.export !== undefined) {
    assertNotFlagValue(values.export, "--export");
    const incompatible = [];
    if (values.format !== undefined) incompatible.push(`--format=${escCtl(values.format)}`);
    if (values.json) incompatible.push("--json");
    if (values.sarif !== undefined) incompatible.push("--sarif");
    if (values.github) incompatible.push("--github");
    if (values.scope !== undefined) incompatible.push("--scope");
    if (values["include-demos"]) incompatible.push("--include-demos");
    if (values["report-unused-ignores"]) incompatible.push("--report-unused-ignores");
    if (values.profile !== undefined) incompatible.push("--profile");
    if (values["rule-set"] !== undefined) incompatible.push("--rule-set");
    if (values.config !== undefined) incompatible.push("--config");
    if (values["max-file-size"] !== undefined) incompatible.push("--max-file-size");
    if (values["gate-vendored"]) incompatible.push("--gate-vendored");
    if (values["fail-on"] !== undefined) incompatible.push(`--fail-on=${escCtl(values["fail-on"])}`);
    if (values["sarif-max-results"] !== undefined) incompatible.push(`--sarif-max-results=${escCtl(values["sarif-max-results"])}`);
    if (incompatible.length > 0) {
      console.error(`Error: cannot combine --export with ${incompatible.join(", ")}.`);
      process.exit(2);
    }
    const exportFmt = String(values.export).trim().toLowerCase();
    if (!EXPORT_FORMATS.has(exportFmt)) {
      console.error(`Error: invalid --export format '${escCtl(values.export)}'. Expected dtcg|css|tailwind-v4|ios-swift|android-xml.`);
      process.exit(2);
    }
    if (positionals.length > 1) {
      console.error(`Error: unexpected extra positional argument '${escCtl(positionals[1])}'. Pass a single <dir-or-tokens-json>.`);
      process.exit(2);
    }
    const target = positionals[0];
    if (!target || !target.trim()) {
      console.error("Error: non-empty <dir-or-tokens-json> is required with --export.");
      process.exit(2);
    }
    assertNotFlagValue(target, "<target>");
    if (values.out !== undefined) assertNotFlagValue(values.out, "--out");
    const absCliTarget = resolve(target);
    if (!existsSync(absCliTarget)) {
      console.error(`Error: Path not found: ${escCtl(absCliTarget)}`);
      process.exit(2);
    }
    const targetRoot = statSync(absCliTarget).isDirectory() ? absCliTarget : dirname(absCliTarget);
    if (values.out !== undefined) {
      try {
        assertWritableOutputFile(values.out, "--out", { rootDir: targetRoot });
      } catch (err) {
        console.error(`Error: ${safeErr(err)}`);
        process.exit(2);
      }
    }
    runExportCli(target, exportFmt, values.out, targetRoot);
  }
  const selectedOutputs = [];
  if (values.format !== undefined) selectedOutputs.push(`--format=${escCtl(values.format)}`);
  if (values.json) selectedOutputs.push("--json");
  if (values.github) selectedOutputs.push("--github");
  if (selectedOutputs.length > 1) {
    console.error(`Error: conflicting output format flags (${selectedOutputs.join(", ")}). Choose only one stdout format.`);
    process.exit(2);
  }
  const cleanFmt = values.format !== undefined ? String(values.format).toLowerCase() : null;
  if (cleanFmt !== null && cleanFmt !== "json" && cleanFmt !== "sarif" && cleanFmt !== "dense") {
    console.error(`Error: invalid --format '${escCtl(values.format)}'. Expected json|sarif|dense.`);
    process.exit(2);
  }
  if (positionals.length > 1) {
    console.error(`Error: unexpected extra positional argument '${escCtl(positionals[1])}'. Pass a single <dir-or-tokens-json>.`);
    process.exit(2);
  }
  const target = positionals[0];
  if (!target || !target.trim()) {
    console.error("Error: non-empty <dir-or-tokens-json> is required unless --self-test is passed.");
    process.exit(2);
  }
  for (const [k, flag] of [
    ["out", "--out"],
    ["sarif", "--sarif"],
    ["scope", "--scope"],
    ["format", "--format"],
    ["profile", "--profile"],
    ["rule-set", "--rule-set"],
    ["config", "--config"],
    ["max-file-size", "--max-file-size"],
  ]) {
    if (values[k] !== undefined) assertNotFlagValue(values[k], flag);
  }
  if (values["max-file-size"] !== undefined && !/^\d+$/.test(String(values["max-file-size"]))) {
    console.error("Error: Option '--max-file-size' requires a whole number of bytes (0 disables the limit).");
    process.exit(2);
  }
  assertNotFlagValue(target, "<target>");
  const absCliTarget = resolve(target);
  if (!existsSync(absCliTarget)) {
    console.error(`Error: Path not found: ${escCtl(absCliTarget)}`);
    process.exit(2);
  }
  const targetRoot = statSync(absCliTarget).isDirectory() ? absCliTarget : dirname(absCliTarget);
  for (const [val, flagName] of [
    [values.out, "--out"],
    [values.sarif, "--sarif"],
  ]) {
    if (val === undefined) continue;
    try {
      assertWritableOutputFile(val, flagName, { rootDir: targetRoot });
    } catch (err) {
      console.error(`Error: ${safeErr(err)}`);
      process.exit(2);
    }
  }
  if (values.out && values.sarif && canonOutputPath(values.out) === canonOutputPath(values.sarif)) {
    console.error("Error: --out and --sarif cannot resolve to the same file.");
    process.exit(2);
  }
  let resolvedScopeReal = null;
  if (values.scope !== undefined) {
    if (!values.scope.trim()) {
      console.error("Error: --scope <subdir> cannot be empty or whitespace-only.");
      process.exit(2);
    }
    if (!statSync(absCliTarget).isDirectory()) {
      console.error(`Error: Target must be a directory when --scope is specified: ${escCtl(absCliTarget)}`);
      process.exit(2);
    }
    const scopedAbs = resolve(absCliTarget, values.scope.trim());
    if (!existsSync(scopedAbs) || !statSync(scopedAbs).isDirectory()) {
      console.error(`Error: Audit --scope directory not found: ${escCtl(scopedAbs)}`);
      process.exit(2);
    }
    const realRoot = (realpathSync.native || realpathSync)(absCliTarget);
    const realScope = (realpathSync.native || realpathSync)(scopedAbs);
    const ci = process.platform === "darwin" || process.platform === "win32";
    const relScope = relative(ci ? realRoot.toLowerCase() : realRoot, ci ? realScope.toLowerCase() : realScope);
    if (relScope === ".." || relScope.startsWith(`..${sep}`) || isAbsolute(relScope)) {
      console.error(`Error: Audit --scope escapes target root: ${escCtl(values.scope)}`);
      process.exit(2);
    }
    resolvedScopeReal = realScope;
  }

  try {
    const cleanCliScope = values.scope !== undefined ? values.scope.trim() : undefined;
    const realTargetRoot = (realpathSync.native || realpathSync)(targetRoot);
    const configTarget = resolvedScopeReal || realTargetRoot;
    const cfg = loadEffectiveConfig(configTarget, {
      configPath: values.config !== undefined ? resolve(values.config) : null,
      fallbackDir: realTargetRoot,
    });
    noticeUnknownConfigIds(cfg);
    const waiverCustomRules = collectWaiverCustomRules([configTarget, realTargetRoot], cfg?.customRules);
    const waiverOpts = waiverCustomRules.length > 0 ? { customRules: waiverCustomRules } : {};
    syncCustomRules(cfg);
    const waivers = loadWaivers(configTarget, waiverOpts) || (configTarget !== realTargetRoot ? loadWaivers(realTargetRoot, waiverOpts) : null);
    const reqProfile = values.profile !== undefined ? assertGateProfile(String(values.profile)) : undefined;
    const reqRuleSet = values["rule-set"] !== undefined ? parseRuleSet(String(values["rule-set"])) : null;
    const reqMaxBytes = values["max-file-size"] !== undefined ? Number(values["max-file-size"]) : undefined;
    assertFlagsRespectLocks(cfg, { profile: reqProfile, ruleSet: reqRuleSet, maxFileSize: reqMaxBytes, gateVendored: values["gate-vendored"] || undefined }, "cli");
    const effProfile = reqProfile || cfg?.profile || DEFAULT_GATE_PROFILE;
    const effRuleSet = reqRuleSet || parseRuleSet(cfg?.ruleSet);
    const scanned = scanTarget(target, {
      includeDemos: values["include-demos"],
      scope: cleanCliScope,
      reportUnusedIgnores: values["report-unused-ignores"],
      applyGatePolicy: true,
      config: cfg,
      waivers,
      profile: effProfile,
      ruleSet: effRuleSet,
      ...(values["gate-vendored"] ? { gateVendored: true } : {}),
      ...(reqMaxBytes !== undefined ? { maxFileBytes: reqMaxBytes } : {}),
    });
    // A6: no machine path in the document — the target is given from the git root ("." outside a checkout).
    const result = { ...scanned, target: portableTargetPath(scanned.target), profile: effProfile, ...(effRuleSet ? { ruleSet: effRuleSet.join(".") } : {}), ...(cfg ? { config: { path: portableConfigPath(cfg.path, targetRoot), hash: cfg.hash, ...policyEffect(cfg) } } : {}) };
    const outJson = JSON.stringify(result, null, 2) + "\n";
    if (values.out) {
      writeValidatedOutputFile(values.out, outJson, { label: "--out", rootDir: targetRoot });
    }

    const repoRoot = statSync(resolve(target)).isDirectory() ? resolve(target) : dirname(resolve(target));
    const baseTarget = cleanCliScope ? resolve(repoRoot, cleanCliScope) : repoRoot;
    const isCentralWaiverPath = (p) => {
      const n = slashPath(String(p || ""));
      return n === ".dsaf/waivers.json" || n.endsWith("/.dsaf/waivers.json");
    };
    const sarifFindings = (result.ciFindings.active || []).map((f) => ({
      ...f,
      file: isCentralWaiverPath(f.file)
        ? resolve(waivers?.dir || repoRoot, ".dsaf/waivers.json")
        : f.file
        ? (isAbsolute(f.file) ? f.file : join(baseTarget, f.file))
        : f.file,
    }));
    // A token file that could not be read makes the run incomplete (exit 3); --fail-on defaults to none here.
    const { floor: floorCount, reflex: reflexCount, finish: finishCount } = result.ciFindings.counts;
    const files = { failed: result.invalidTokenFiles, failedCount: result.invalidTokenFiles.length };
    const verdict = computeCiVerdict({ floorCount, reflexCount, finishCount, failOn, files });
    const { exitCode } = verdict;
    const notices = gateNotices(verdict, { files });
    const sarifObj = formatSarif(sarifFindings, { toolVersion: CI_REPORT_VERSION, repoRoot, maxResults: sarifMaxResults, notices, exitCode });
    if (values.sarif) {
      writeValidatedOutputFile(values.sarif, JSON.stringify(sarifObj, null, 2) + "\n", { label: "--sarif", rootDir: targetRoot });
    }

    if (cleanFmt === "sarif") {
      process.stdout.write(JSON.stringify(sarifObj, null, 2) + "\n");
    } else if (cleanFmt === "dense") {
      process.stdout.write(formatDenseOutput(result, { repoRoot: baseTarget, notices }));
    } else if (values.github) {
      const lines = [formatGithubNotices(verdict, { files }), formatGithubAnnotations(sarifFindings, { repoRoot })].filter(Boolean);
      if (lines.length > 0) process.stdout.write(lines.join("\n") + "\n");
    } else if (values.json || cleanFmt === "json") {
      process.stdout.write(outJson);
    } else {
      const d = result.drift;
      const cf = result.ciFindings.counts;
      console.log(`Target: ${escCtl(result.target)}`);
      console.log(`Files scanned: tokenJson=${result.filesScanned.tokenJson}, ui/style=${result.filesScanned.uiAndStyle}`);
      if (result.dtcg) {
        const m = result.dtcgModes;
        console.log(
          `DTCG Tokens: ${result.dtcg.tokenCount} (typed=${result.dtcg.typedCount}, aliases=${result.dtcg.aliasCount}, component=${result.dtcg.componentScopedCount}, modernColor=${result.dtcg.modernColorCount}, blockingIssues=${result.dtcg.blockingIssues.length})`
        );
        if (m) {
          console.log(
            `DTCG Modes/Contrast: hasModes=${m.parity.hasModes} (L=${m.parity.lightCount}/D=${m.parity.darkCount}, missD=${m.parity.missingInDark.length}, missL=${m.parity.missingInLight.length}) | pairs=${m.contrast.pairsEvaluated} wcagFail=${m.contrast.wcagFailures}`
          );
        }
        const dtcgFindings = (result.ciFindings.active || []).filter((f) => String(f.ruleId).startsWith("dsaf/dtcg-"));
        if (dtcgFindings.length > 0) {
          console.log(`DTCG Findings: ${dtcgFindings.length}`);
          for (const f of dtcgFindings) {
            console.log(`  [${String(f.tier).toUpperCase()}] ${f.ruleId} ${escCtl(f.file)}: ${escCtl(f.message)}`);
          }
        }
      } else {
        console.log("DTCG Tokens: none detected");
      }
      const ogNote = d.serverImageFiles.length > 0 ? ` | serverImageSkipped=${d.serverImageFiles.length}` : "";
      const demoNote = d.demoFilesSkipped.length > 0 ? ` | demoSkipped=${d.demoFilesSkipped.length}` : "";
      const scopeNote = d.recommendedScope ? ` | scopeHint=${escCtl(d.recommendedScope)}` : "";
      console.log(
        `CSS Drift: compliance=${d.tokenCompliancePct == null ? "N/A" : `${d.tokenCompliancePct}%`} (varRefs=${d.colorTokenRefs} vs hardcoded=${d.hardcodedColorHits}; svgPalette=${d.svgPaletteHits}, swatchTables=${d.swatchPaletteHits}) | orphans=${d.orphanCssVariableCount} (semantic=${d.semanticOrphanCount}, scale=${d.paletteScaleUnusedCount}) | !important=${d.importantOverrides} | offGridPx=${d.offGridSpacingHits} | nearDupHexClusters=${d.nearDuplicateHexClusters.length} | twArbColor=${d.tailwind.arbitraryColors} twArbPx=${d.tailwind.arbitrarySpacing} twPrim=${d.tailwind.primitiveColors}${ogNote}${demoNote}${scopeNote}`
      );
      console.log(
        `CI Gate Tiers: floor=${cf.floor} reflex=${cf.reflex} finish=${cf.finish} waived=${cf.waived} unusedIgnores=${cf.unusedIgnores}`
      );
      const vendLine = formatVendoredSummary(result.files);
      if (vendLine) console.log(vendLine);
      for (const bad of result.invalidTokenFiles) console.log(notAnalysedLine(bad));
    }
    return exitAfterStdoutFlush(exitCode);
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(errorExitCode(err));
  }
}

if (isDirectCliEntry(import.meta.url)) main();
