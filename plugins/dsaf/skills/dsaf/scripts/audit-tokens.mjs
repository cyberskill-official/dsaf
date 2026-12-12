#!/usr/bin/env node
/**
 * DSAF — Deterministic W3C DTCG Token Validator & Codebase Drift Scanner.
 * Zero external dependencies. Validates $value/$type/{alias}/$ref tokens, Light/Dark
 * mode parity, token-level WCAG 2.2 + APCA-W3 contrast, and scans stylesheets/UI
 * components for hardcoded color drift, property-scoped spacing drift, !important
 * overrides, authored orphan CSS variables (excluding Tailwind @theme & JS refs),
 * Tailwind arbitrary/primitive drift, and emits SARIF 2.1.0 / GitHub annotations.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { escCtl, safeErr } from "./term-safe.mjs";
import {
  apcaContrast,
  evaluateCvdPaletteDistinctness,
  wcagContrast,
} from "./audit-runtime.mjs";
import { buildDynColorRawSource, buildTailwindScanSurfaceWithMapPreservingLines, isDynamicColorFnMatchTokenized, maskAtApplyDeclsPreservingLines, projectLessAsScss, TW_ARB_FONT_SIZE_RE } from "./dsaf-hook.mjs";
import { declarationPropertyFilter, declarationVisitor } from "./rule-api.mjs";
import { syncCustomRules, withCustomRuleFile } from "./custom-rules.mjs";
import { TOKEN_FIX_RULES, tokenFixLiteral, tokenFixPositionVerdicts, tokenFixTokenVerdict } from "./token-fix.mjs";
import { errorExitCode,
  assertFailOn,
  assertGateProfile,
  applyCentralWaivers,
  applyGateProfile,
  DEFAULT_GATE_PROFILE,
  EXIT_CODES_HELP,
  exitAfterStdoutFlush,
  failOnBlockingCount,
  loadWaivers,
  parseRuleSet,
  parseSarifMaxResults,
  portableTargetPath,
  applyIgnores,
  assertWritableOutputFile,
  blankCssCustomPropDeclsPreservingLines,
  blankStyledTemplateCustomPropsPreservingLines,
  CI_REPORT_VERSION,
  cleanStyleBlockTextPreservingLines,
  computeJsOuterStringSpans,
  computeMarkupJsOuterStringSpans,
  extractImportantStyleSurfacePreservingLines,
  extractRealStyleBlocks,
  extractStyledAttrsStyleValueSpans,
  findBalancedDelimEndSimple,
  findHardcodedColorFunctions,
  findSvelteStyleDirectives,
  findSvgBlockRanges,
  formatDenseOutput,
  formatGithubAnnotations,
  formatSarif,
  hasSortedSpanAt,
  isDirectCliEntry,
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
  maskMarkupProsePreservingLines,
  maskProseAndDocStringsPreservingLines,
  maskRangePreservingLines,
  normalizeJsCssQuoteEscapesPreservingOffsets,
  offsetToLine,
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
  writeValidatedOutputFile,
} from "./ci-report.mjs";
import { hasDesignTokenEvidence } from "./recon.mjs";
import { applyConfigRules, ignoreMatcher, isDsafGeneratedFile, loadConfig, loadEffectiveConfig } from "./config.mjs";
import { startWorkers, workerCount } from "./worker-pool.mjs";
import { cliUsage } from "./command-manifest.mjs";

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

// `.less` is read through its SCSS projection (projectLessAsScss), `.pcss`/`.postcss` as CSS.
const STYLE_SHEET_FILE_RE = /\.(?:css|scss|less|pcss|postcss)$/i;
const CODE_EXTS = new Set([".css", ".scss", ".less", ".pcss", ".postcss", ".tsx", ".jsx", ".vue", ".svelte", ".astro", ".html", ".htm"]);

const isFrameworkInternalVar = (v) =>
  /^--(tw|radix|next|vite|sb|storybook|chakra|mui|mantine|antd|wp|_+)-?|^--[a-z]{1,2}_/i.test(v);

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
  for (const m of String(valStr || "").matchAll(SPACING_LEN_RE)) {
    const v = Number.parseFloat(m[1]);
    const isRem = m[2].toLowerCase() === "rem";
    const px = isRem ? Number((v * 16).toFixed(4)) : v;
    out.push({ px, label: isRem ? `${m[1]}rem` : `${px}px`, note: isRem ? ` (${px}px)` : "" });
  }
  return out;
}
const DANGEROUS_OBJ_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const hasOwn = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);

const MAX_EXTENDS_NODES = 100_000;
const MAX_EXTENDS_DEPTH = 64;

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
  const budget = { nodes: 0, limit: MAX_EXTENDS_NODES, exceeded: false };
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
    const hasDollarType = hasOwn(node, "$type");
    const hasLegacyType = hasOwn(node, "type") && typeof node.type === "string";
    const nextType = hasDollarType ? node.$type : hasLegacyType ? node.type : inheritedType;
    const hasExtModeLeaf = path.length > 0 && Boolean(getNodeExtModes(node)) && !hasNonMetaObjectChild(node);
    if (hasValue || hasRef || hasExtModeLeaf) {
      // Legacy (pre-DTCG, un-prefixed) keys on this token; dsaf/dtcg-legacy-key reports them in files that also use `$value`.
      const legacyKeys = [
        ...(hasLegacyLeafVal && !hasDollarVal ? ["value"] : []),
        ...(hasLegacyType && !hasDollarType ? ["type"] : []),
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
      const ldRe = /\blight-dark\s*\(/gi;
      const parts = [];
      let lastEmit = 0;
      let lm;
      while ((lm = ldRe.exec(trimmed)) !== null) {
        const absStart = lm.index;
        if (absStart > 0 && /[a-zA-Z0-9_-]/.test(trimmed[absStart - 1])) continue;
        const openP = trimmed.indexOf("(", absStart);
        const closeP = findBalancedCssParenEnd(trimmed, openP);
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
        ldRe.lastIndex = closeP + 1;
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
    const tokType = String(tok.type || "").toLowerCase();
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
    return s === undefined ? String(v) : s.length > 120 ? `${s.slice(0, 117)}...` : s;
  } catch {
    return String(v);
  }
};
const hasEmbeddedRef = (s) => /\{[^{}]+\}|\bvar\s*\(/i.test(s);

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
    const fn = /^(rgba?|hsla?)\s*\(([^()]*)\)$/i.exec(s);
    if (fn) {
      const parts = fn[2].split(/[\s,/]+/).filter(Boolean);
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
    const badComp = comps.find((c) => !(typeof c === "number" && Number.isFinite(c)) && c !== "none" && !(typeof c === "string" && aliasTarget(c)));
    if (badComp !== undefined) return `non-numeric component ${fmtDtcgVal(badComp)}`;
    if (hasOwn(val, "alpha") && !(typeof val.alpha === "number" && val.alpha >= 0 && val.alpha <= 1) && !(typeof val.alpha === "string" && aliasTarget(val.alpha))) {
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
    const numOk = (typeof val.value === "number" && Number.isFinite(val.value)) || (typeof val.value === "string" && aliasTarget(val.value));
    if (!numOk) return `dimension object value ${fmtDtcgVal(val.value)} must be a number`;
    if (val.unit !== "px" && val.unit !== "rem") return `unit ${fmtDtcgVal(val.unit)} must be "px" or "rem"`;
    return null;
  }
  return `${Array.isArray(val) ? "array" : typeof val} is not a dimension`;
}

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
  const resolvePointerRefTargets = (rawRef, callerPath = "", explicitMode = null, requireFullModeParity = false) => {
    if (typeof rawRef !== "string" || !rawRef.startsWith("#/")) {
      return rawRef ? resolveRefTargets(rawRef, callerPath, explicitMode, requireFullModeParity) : [];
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
      if (rest.length === 0) return candTargets;
      if (rest[0] === "$value" || rest[0] === "value") {
        const sub = rest.slice(1);
        if (sub.length === 0) return candTargets;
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
          if (allMatch && (hasNeededModes || (byPath.has(candidate) && unscopedBaseOk))) return matching;
          continue;
        }
        if (matching.length > 0) return matching;
        continue;
      }
      if (rest[0] === "$extensions" || rest[0] === "extensions") {
        const sub = rest.slice(1);
        const matching = candTargets.filter((cp) => traversePointerSubPath(byPath.get(cp)?.rawExtensions, sub).found);
        if (requireFullModeParity ? matching.length === candTargets.length : matching.length > 0) return matching;
      }
    }
    return [];
  };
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
      carry = chain[i].type ?? carry ?? null;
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
    if (!typeByPath.get(t.path)) {
      issues.push({ type: "missing_type", path: t.path });
    }
  }

  const aliases = tokens.filter((t) => (refsByPath.get(t.path)?.length ?? 0) > 0);
  const componentScoped = tokens.filter((t) => /(component|button|input|card|dialog|modal|badge|toast|table|nav|tabs)/i.test(t.path));
  const MODERN_SPACE_RE = /^(oklch|oklab|display-p3|display-p3-linear|a98-rgb|prophoto-rgb|rec2020|lab|lch|xyz-d50|xyz-d65)$/i;
  const modernColors = tokens.filter(
    (t) =>
      (typeof t.value === "string" && /(oklch|display-p3|color\(p3|lab\(|oklab\()/i.test(t.value)) ||
      (t.value && typeof t.value === "object" && MODERN_SPACE_RE.test(String(t.value.colorSpace || "")))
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
    const valIsObj = t.value && typeof t.value === "object" && !Array.isArray(t.value);
    const isAlias =
      aliasTarget(t.value) !== null ||
      (valIsObj && typeof t.value.$ref === "string") ||
      (t.value === null && typeof t.ref === "string");
    if (isAlias) {
      const declared = lowType(t.type);
      if (!declared) continue;
      const targetTypes = new Map();
      let unresolvedTarget = false;
      for (const entry of baseRefsByPath.get(t.path) ?? []) {
        const rts = resolveEntryTargets(entry, t.path, entry.modeKey);
        if (rts.length === 0) unresolvedTarget = true;
        for (const rt of rts) {
          const rty = lowType(typeByPath.get(rt));
          if (!rty) unresolvedTarget = true;
          else targetTypes.set(rty, { target: entry.target, resolvedPath: rt, type: typeByPath.get(rt) });
        }
      }
      if (!unresolvedTarget && targetTypes.size > 0 && !targetTypes.has(declared)) {
        const first = [...targetTypes.values()][0];
        valueIssues.push({
          type: "type_mismatch",
          path: t.path,
          target: first.target,
          expectedType: t.type,
          actualType: first.type,
          value: t.value ?? t.ref,
        });
      }
      continue;
    }
    if (t.value === null || t.value === undefined) continue;
    const ty = lowType(typeByPath.get(t.path));
    if (ty === "color") {
      const reason = dtcgColorValueProblem(t.value);
      if (reason) valueIssues.push({ type: "invalid_color", path: t.path, value: t.value, reason });
    } else if (ty === "dimension") {
      const reason = dtcgDimensionValueProblem(t.value);
      if (reason) valueIssues.push({ type: "invalid_dimension", path: t.path, value: t.value, reason });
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

function oklabToSrgb(L, a, b) {
  const [lr, lg, lb] = oklabToLinSrgb(L, a, b);
  return [linearSrgbChannelToSrgb255(lr), linearSrgbChannelToSrgb255(lg), linearSrgbChannelToSrgb255(lb)];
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

function parseCssAngleDeg(tok) {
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
  if (/^(?:calc|min|max|clamp)\s*\(/i.test(s)) {
    return evalCssNumericExpr(s, null, "angle");
  }
  return null;
}

function parseCssAlpha(tok) {
  const s = String(tok || "").trim();
  if (/^none$/i.test(s)) return NaN;
  const am = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?(%?)$/.exec(s);
  if (am) {
    const isPct = am[1] === "%";
    const n = Number.parseFloat(isPct ? s.slice(0, -1) : s);
    return Number.isFinite(n) ? (isPct ? n / 100 : n) : null;
  }
  if (/^(?:calc|min|max|clamp)\s*\(/i.test(s)) {
    return evalCssNumericExpr(s, 1, "scalar");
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
  const [lr, lg, lb] = xyzD65ToLinSrgb(X, Y, Z);
  return [linearSrgbChannelToSrgb255(lr), linearSrgbChannelToSrgb255(lg), linearSrgbChannelToSrgb255(lb)];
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
  if (cs === "srgb" || (cs === "display-p3" && c0 === c1 && c1 === c2)) {
    return [Math.round(clamp01(c0) * 255), Math.round(clamp01(c1) * 255), Math.round(clamp01(c2) * 255)];
  }
  const lin = colorSpaceComponentsToLinSrgb(cs, c0, c1, c2);
  return lin ? [linearSrgbChannelToSrgb255(lin[0]), linearSrgbChannelToSrgb255(lin[1]), linearSrgbChannelToSrgb255(lin[2])] : null;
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

function parseOuterCssCall(str) {
  const s = String(str || "").trim();
  const m = /^([a-z-]+)\s*\(/i.exec(s);
  if (!m) return null;
  const openIdx = s.indexOf("(");
  let depth = 0;
  for (let i = openIdx; i < s.length; i++) {
    if (s[i] === "(") depth++;
    else if (s[i] === ")") {
      depth--;
      if (depth === 0) {
        if (i !== s.length - 1) return null;
        return { fn: m[1].toLowerCase(), body: s.slice(openIdx + 1, i).trim() };
      }
    }
  }
  return null;
}

export function splitCssTopLevel(str, sep = ",") {
  const s = String(str || "");
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "(") depth++;
    else if (s[i] === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && s[i] === sep) {
      parts.push(s.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(s.slice(start).trim());
  return parts;
}

export function splitCssTopLevelSpaces(str) {
  const s = String(str || "").trim();
  if (!s) return [];
  const parts = [];
  let depth = 0;
  let start = -1;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "(") {
      if (start === -1) start = i;
      depth++;
    } else if (ch === ")") {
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

export function evalCssNumericExpr(rawExpr, pctScale = 1, kind = "scalar") {
  const s = String(rawExpr || "").trim();
  if (!s || s.length > 4096) return null;
  const MAX_EXPR_DEPTH = 64;
  const angleMul = { deg: 1, rad: 180 / Math.PI, grad: 0.9, turn: 360 };
  if (kind === "scalar" && !/[()+\-*/]|^(?:calc|min|max|clamp)\b/i.test(s)) {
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
      if (fn === "min" && args.length >= 1) return Math.min(...args);
      if (fn === "max" && args.length >= 1) return Math.max(...args);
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
  const s = String(trimmed || "").trim();
  if (!s || s.length > MAX_COLOR_EXPR_LEN) return null;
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
    return parseCssColorToSpaceColor(normMode === "dark" ? args[1] : args[0], normMode, depth + 1);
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
    if (p1 < 0 || p2 < 0 || p1 + p2 <= 0) return null;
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
  let mainStr = slashParts[0];
  let alpha = 1;
  if (slashParts.length === 2) {
    const aVal = parseCssAlpha(slashParts[1]);
    if (aVal === null) return null;
    alpha = Number.isNaN(aVal) ? NaN : clamp01(aVal);
  }
  const commaParts = splitCssTopLevel(mainStr, ",");
  const hasCommas = commaParts.length > 1;
  const parts = hasCommas ? commaParts : splitCssTopLevelSpaces(mainStr);
  if (fn === "color") {
    if (parts.length !== 4) return null;
    const cs = parts[0].toLowerCase();
    const vals = parts.slice(1).map((p) => {
      if (/^none$/i.test(p)) return NaN;
      const v = evalCssNumericExpr(p, 1, "scalar");
      return v !== null && Number.isFinite(v) ? v : null;
    });
    if (vals.some((v) => v === null)) return null;
    if (!colorSpaceComponentsToLinSrgb(cs, 0, 0, 0)) return null;
    return { cs, comps: vals, alpha };
  }
  if (fn === "rgb" || fn === "rgba" || fn === "hsl" || fn === "hsla" || fn === "hwb") {
    if (fn !== "hwb" && hasCommas && parts.length === 4 && slashParts.length === 1) {
      const aVal = parseCssAlpha(parts[3]);
      if (aVal === null) return null;
      alpha = Number.isNaN(aVal) ? NaN : clamp01(aVal);
    } else if (parts.length !== 3) {
      return null;
    }
    if (fn === "rgb" || fn === "rgba") {
      const ch = parts.slice(0, 3).map((p) => {
        if (/^none$/i.test(p)) return NaN;
        const v = evalCssNumericExpr(p, 255, "scalar");
        return v !== null && Number.isFinite(v) ? clamp01(v / 255) : null;
      });
      return ch.every((v) => v !== null) ? { cs: "srgb", comps: ch, alpha } : null;
    }
    const h = /^none$/i.test(parts[0]) ? NaN : parseCssAngleDeg(parts[0]);
    const p1v = /^none$/i.test(parts[1]) ? NaN : evalCssNumericExpr(parts[1], 100, "scalar");
    const p2v = /^none$/i.test(parts[2]) ? NaN : evalCssNumericExpr(parts[2], 100, "scalar");
    if (h === null || p1v === null || p2v === null || (!Number.isNaN(p1v) && !Number.isFinite(p1v)) || (!Number.isNaN(p2v) && !Number.isFinite(p2v))) {
      return null;
    }
    return { cs: fn === "hwb" ? "hwb" : "hsl", comps: [h, p1v, p2v], alpha };
  }
  if (parts.length !== 3) return null;
  const parseUnitOrPct = (p, pctScale) => {
    if (/^none$/i.test(p)) return NaN;
    const n = evalCssNumericExpr(p, pctScale, "scalar");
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
    const h = /^none$/i.test(parts[2]) ? NaN : parseCssAngleDeg(parts[2]);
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
  const h = /^none$/i.test(parts[2]) ? NaN : parseCssAngleDeg(parts[2]);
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
  if (cs === "srgb") {
    return [Math.round(clamp01(c0) * 255), Math.round(clamp01(c1) * 255), Math.round(clamp01(c2) * 255), alpha];
  }
  if (cs === "oklch") return [...oklchToSrgb(c0, c1, c2), alpha];
  if (cs === "oklab") return [...oklabToSrgb(c0, c1, c2), alpha];
  if (cs === "lab") return [...labToSrgb(c0, c1, c2), alpha];
  if (cs === "lch") {
    const hr = (c2 * Math.PI) / 180;
    return [...labToSrgb(c0, Math.max(0, c1) * Math.cos(hr), Math.max(0, c1) * Math.sin(hr)), alpha];
  }
  if (cs === "hsl") return [...hslToSrgb(c0, c1 / 100, c2 / 100), alpha];
  if (cs === "hwb") return [...hwbToSrgb(c0, c1 / 100, c2 / 100), alpha];
  const rgb = colorSpaceComponentsToSrgb(cs, c0, c1, c2);
  return rgb ? [...rgb, alpha] : null;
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

function selectLightDarkBranches(cssStr, mode) {
  const normMode = typeof mode === "string" && mode.trim() ? mode.trim().toLowerCase() : null;
  let cur = String(cssStr || "");
  let safety = 0;
  while (safety++ < 32) {
    let foundIdx = -1;
    let searchPos = 0;
    while (searchPos < cur.length) {
      const m = /\blight-dark\s*\(/i.exec(cur.slice(searchPos));
      if (!m) break;
      const cand = searchPos + m.index;
      if (cand > 0 && /[a-zA-Z0-9_-]/.test(cur[cand - 1])) {
        searchPos = cand + m[0].length;
        continue;
      }
      foundIdx = cand;
      break;
    }
    if (foundIdx === -1) return cur;
    const openP = cur.indexOf("(", foundIdx);
    const closeP = findBalancedCssParenEnd(cur, openP);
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
  const pickModeTarget = (t) => {
    if (!t) return null;
    if ((normMode === "light" || normMode === "dark") && !/^(?:light|dark)\./i.test(t)) {
      const prefixes = getModePrefixes(byPath).filter((mp) => mp.toLowerCase() === normMode);
      for (const mp of prefixes) {
        const pref = `${mp}.${t}`;
        if (byPath.has(pref)) {
          if (!stack.includes(pref)) return pref;
          b.blocked = true;
        }
        for (let dotIdx = t.indexOf("."); dotIdx !== -1; dotIdx = t.indexOf(".", dotIdx + 1)) {
          const mid = `${t.slice(0, dotIdx)}.${mp}.${t.slice(dotIdx + 1)}`;
          if (byPath.has(mid)) {
            if (!stack.includes(mid)) return mid;
            b.blocked = true;
          }
        }
        const suf = `${t}.${mp}`;
        if (byPath.has(suf)) {
          if (!stack.includes(suf)) return suf;
          b.blocked = true;
        }
      }
    }
    if (byPath.has(t)) {
      if (!stack.includes(t)) return t;
      b.blocked = true;
    }
    return null;
  };
  const resolveInlineRefScalarOrCssExpr = (refTok, refStack) => {
    if (refStack.length > MAX_COLOR_RESOLVE_DEPTH || b.steps >= b.limit) {
      b.hitLimit = true;
      return null;
    }
    const rawVal = resolveTokenModeValue(refTok, normMode, hitRef);
    const colorExpr = resolveColorToCssExpr(rawVal, byPath, refStack, normMode, hitRef, b);
    if (colorExpr) return colorExpr;
    if (typeof rawVal === "number" && Number.isFinite(rawVal)) return String(rawVal);
    if (typeof rawVal === "string") {
      const s = rawVal.trim();
      const nestedAlias = aliasTarget(s);
      if (nestedAlias) {
        const np = pickModeTarget(nestedAlias);
        if (np && !refStack.includes(np)) {
          return resolveInlineRefScalarOrCssExpr(byPath.get(np), [...refStack, np]);
        }
      }
      if (/^[-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:%|deg|rad|grad|turn)?$/i.test(s)) return s;
    }
    return null;
  };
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
      const rawCs = String(val.colorSpace || "srgb").toLowerCase();
      const cs = rawCs === "xyz" ? "xyz-d65" : rawCs;
      const hasNoneAlpha = typeof val.alpha === "string" && /^none$/i.test(val.alpha.trim());
      const alphaStr = hasNoneAlpha
        ? "none"
        : typeof val.alpha === "number" && Number.isFinite(val.alpha)
        ? String(clamp01(val.alpha))
        : "1";
      const fmtNum = (v) => String(Object.is(v, -0) ? 0 : Number(v));
      const compStrs = [];
      const rawNums = [];
      for (const n of val.components.slice(0, 3)) {
        if (typeof n === "string" && /^none$/i.test(n.trim())) {
          compStrs.push("none");
          rawNums.push(0);
        } else if (typeof n === "number" && Number.isFinite(n)) {
          compStrs.push(fmtNum(n));
          rawNums.push(n);
        } else {
          return null;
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
  const pickModeTarget = (t) => {
    if (!t) return null;
    if ((normMode === "light" || normMode === "dark") && !/^(?:light|dark)\./i.test(t)) {
      const prefixes = getModePrefixes(byPath).filter((mp) => mp.toLowerCase() === normMode);
      for (const mp of prefixes) {
        const pref = `${mp}.${t}`;
        if (byPath.has(pref)) {
          if (!stack.includes(pref)) return pref;
          b.blocked = true;
        }
        for (let dotIdx = t.indexOf("."); dotIdx !== -1; dotIdx = t.indexOf(".", dotIdx + 1)) {
          const mid = `${t.slice(0, dotIdx)}.${mp}.${t.slice(dotIdx + 1)}`;
          if (byPath.has(mid)) {
            if (!stack.includes(mid)) return mid;
            b.blocked = true;
          }
        }
        const suf = `${t}.${mp}`;
        if (byPath.has(suf)) {
          if (!stack.includes(suf)) return suf;
          b.blocked = true;
        }
      }
    }
    if (byPath.has(t)) {
      if (!stack.includes(t)) return t;
      b.blocked = true;
    }
    return null;
  };
  const resolveInlineRefScalarOrCssExpr = (refTok, refStack) => {
    if (refStack.length > MAX_COLOR_RESOLVE_DEPTH || b.steps >= b.limit) {
      b.hitLimit = true;
      return null;
    }
    const rawVal = resolveTokenModeValue(refTok, normMode, hitRef);
    const colorExpr = resolveColorToCssExpr(rawVal, byPath, refStack, normMode, hitRef, b);
    if (colorExpr) return colorExpr;
    if (typeof rawVal === "number" && Number.isFinite(rawVal)) return String(rawVal);
    if (typeof rawVal === "string") {
      const s = rawVal.trim();
      const nestedAlias = aliasTarget(s);
      if (nestedAlias) {
        const np = pickModeTarget(nestedAlias);
        if (np && !refStack.includes(np)) {
          return resolveInlineRefScalarOrCssExpr(byPath.get(np), [...refStack, np]);
        }
      }
      if (/^[-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:%|deg|rad|grad|turn)?$/i.test(s)) return s;
    }
    return null;
  };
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
      const cs = String(val.colorSpace || "srgb").toLowerCase();
      const hasNoneAlpha = typeof val.alpha === "string" && /^none$/i.test(val.alpha.trim());
      const alpha = hasNoneAlpha
        ? 0
        : typeof val.alpha === "number" && Number.isFinite(val.alpha)
        ? clamp01(val.alpha)
        : 1;
      const nums = val.components.slice(0, 3).map((n) => (typeof n === "string" && /^none$/i.test(n.trim()) ? 0 : n));
      if (!nums.every((n) => typeof n === "number" && Number.isFinite(n))) return null;
      if (cs === "oklch") return [...oklchToSrgb(nums[0], nums[1], nums[2]), alpha];
      if (cs === "oklab") return [...oklabToSrgb(nums[0], nums[1], nums[2]), alpha];
      if (cs === "hsl") return [...hslToSrgb(nums[0], nums[1] / 100, nums[2] / 100), alpha];
      if (cs === "hwb") return [...hwbToSrgb(nums[0], nums[1] / 100, nums[2] / 100), alpha];
      if (cs === "lab") return [...labToSrgb(nums[0], nums[1], nums[2]), alpha];
      if (cs === "lch") {
        const cPos = Math.max(0, nums[1]);
        const hr = (nums[2] * Math.PI) / 180;
        return [...labToSrgb(nums[0], cPos * Math.cos(hr), cPos * Math.sin(hr)), alpha];
      }
      if (cs !== "srgb") {
        const converted = colorSpaceComponentsToSrgb(cs, nums[0], nums[1], nums[2]);
        if (converted) return [...converted, alpha];
        if (typeof val.hex === "string" && val.hex.trim()) {
          const hexRgba = parseHexToRgba(val.hex.trim()) || parseCssColorToRgba(val.hex.trim());
          if (hexRgba) {
            return [
              hexRgba[0],
              hexRgba[1],
              hexRgba[2],
              hasNoneAlpha ? 0 : typeof val.alpha === "number" && Number.isFinite(val.alpha) ? clamp01(val.alpha) : hexRgba[3],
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
  const isFgPath = (p) => {
    const roleSlice = stripCompSlug(splitCamel(p));
    return fgBaseRe.test(roleSlice) || onRoleRe.test(roleSlice);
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
      resolvedColors.push({ path: tok.path, roleBasePath, mode: modeName, rgb: [rgba[0], rgba[1], rgba[2]], alpha: rgba[3], isInvariant: isInv });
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
      if (rgba) resolvedColors.push({ path: tok.path, roleBasePath, mode: modeName, rgb: [rgba[0], rgba[1], rgba[2]], alpha: rgba[3], isInvariant: isInv });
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
        rgb: [cmRgba[0], cmRgba[1], cmRgba[2]],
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
  const subRoleRe = /(?:^|[._-])(container|subtle|soft|muted|tint|wash|lighter|darker|light|dark)(?=$|[._-])/gi;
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
  outerFgLoop: for (const fg of resolvedColors) {
    if (!isFgPath(fg.path)) continue;
    if (primitiveNamespaceRe.test(fg.path)) continue;
    if ((fg.alpha ?? 1) <= 0) continue;
    const fgNormPath = splitCamel(fg.path);
    if (isSkeletonPath(fgNormPath) || isSyntaxPunctuationPath(fgNormPath)) continue;
    if (/(?:^|[._-])(?:disabled|inactive|transparent)(?:$|[._-])/.test(fgNormPath)) continue;
    const fgRolePath = stripModePath(fg);
    const fgComp = extractCompSlug(fgRolePath);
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
      const mCount = modeCounts.get(fg.mode) || 0;
      if (mCount >= 5000) continue;
      modeCounts.set(fg.mode, mCount + 1);
      const fgAlpha = fg.alpha ?? 1;
      const effFgRgb =
        fgAlpha >= 1
          ? fg.rgb
          : [
              Math.round(fg.rgb[0] * fgAlpha + bg.rgb[0] * (1 - fgAlpha)),
              Math.round(fg.rgb[1] * fgAlpha + bg.rgb[1] * (1 - fgAlpha)),
              Math.round(fg.rgb[2] * fgAlpha + bg.rgb[2] * (1 - fgAlpha)),
            ];
      const wcagRatio = Math.floor(wcagContrast(effFgRgb, bg.rgb) * 100 + 1e-9) / 100;
      const apcaLc = apcaContrast(effFgRgb, bg.rgb);
      pairs.push({
        mode: fg.mode,
        fg: fg.path,
        bg: bg.path,
        wcagRatio,
        apcaLc,
        wcagPassAA: wcagRatio >= 4.5,
        apcaPassBody: Math.abs(apcaLc) >= 60,
      });
    }
  }

  const existingPairKeys = new Set(pairs.map((p) => `${p.mode}\0${p.fg}\0${p.bg}`));
  const blendOverRgb = (fgRgb, fgAlpha, bgRgb) => {
    const a = clamp01(fgAlpha ?? 1);
    return a >= 1
      ? fgRgb
      : [
          Math.round(fgRgb[0] * a + bgRgb[0] * (1 - a)),
          Math.round(fgRgb[1] * a + bgRgb[1] * (1 - a)),
          Math.round(fgRgb[2] * a + bgRgb[2] * (1 - a)),
        ];
  };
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
        const effRgb = blendOverRgb(skel.rgb, effAlpha, surf.rgb);
        const wcagRatio = Math.floor(wcagContrast(effRgb, surf.rgb) * 100 + 1e-9) / 100;
        const apcaLc = apcaContrast(effRgb, surf.rgb);
        const pass = wcagRatio >= 1.2;
        skeletonPairs.push({
          mode: modeName,
          fg: skel.path,
          bg: surf.path,
          simulatedAlpha: 0.925,
          wcagRatio,
          apcaLc,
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
            apcaLc,
            message: `Skeleton contrast fail (${modeName}): ${skel.path} @ 0.925 pulse on ${surf.path} = ${wcagRatio}:1 (< 1.2:1, Lc ${apcaLc})`,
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
    const synBaseTargets =
      codeSurfaceTargets.length > 0
        ? codeSurfaceTargets
        : pageSurfaceTargets.length > 0
        ? pageSurfaceTargets
        : fallbackBgTargets;
    for (const syn of nonPrimList) {
      const synNorm = splitCamel(syn.path);
      if (!isSyntaxPunctuationPath(synNorm) || (syn.alpha ?? 1) <= 0) continue;
      const targets = synBaseTargets.filter((bg) => bg.path !== syn.path && passesPolarityGuards(syn, bg, mFlags));
      for (const surf of targets) {
        const effRgb = blendOverRgb(syn.rgb, syn.alpha ?? 1, surf.rgb);
        const wcagRatio = Math.floor(wcagContrast(effRgb, surf.rgb) * 100 + 1e-9) / 100;
        const apcaLc = apcaContrast(effRgb, surf.rgb);
        const pass = wcagRatio >= 4.5;
        syntaxPairs.push({
          mode: modeName,
          fg: syn.path,
          bg: surf.path,
          wcagRatio,
          apcaLc,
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
            apcaLc,
            message: `Syntax punctuation contrast fail (${modeName}): ${syn.path} on ${surf.path} = ${wcagRatio}:1 (< 4.5:1, Lc ${apcaLc})`,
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
        const effBgRgb = (bg.alpha ?? 1) < 1 ? blendOverRgb(bg.rgb, bg.alpha, defaultModeCanvas) : bg.rgb;
        const effFgRgb = blendOverRgb(fg.rgb, fg.alpha ?? 1, effBgRgb);
        const wcagRatio = Math.floor(wcagContrast(effFgRgb, effBgRgb) * 100 + 1e-9) / 100;
        const apcaLc = apcaContrast(effFgRgb, effBgRgb);
        const wcagPassAA = wcagRatio >= 4.5;
        const apcaPassBody = Math.abs(apcaLc) >= 60;
        const entry = {
          mode: modeName,
          fg: fg.path,
          bg: bg.path,
          wcagRatio,
          apcaLc,
          wcagPassAA,
          apcaPassBody,
        };
        semanticStatusPairs.push(entry);
        const pKey = `${modeName}\0${fg.path}\0${bg.path}`;
        if (!existingPairKeys.has(pKey)) {
          existingPairKeys.add(pKey);
          pairs.push(entry);
        }
        if (!wcagPassAA) {
          pushRoleFinding({
            ruleId: "dsaf/dtcg-contrast-fail",
            tier: "floor",
            severity: "error",
            mode: modeName,
            fg: fg.path,
            bg: bg.path,
            wcagRatio,
            apcaLc,
            message: `Semantic status contrast fail (${modeName}): ${fg.path} on ${bg.path} = ${wcagRatio}:1 (< 4.5:1, Lc ${apcaLc})`,
          });
        }
      }
    }

    // D. Muted / subtle / selected text roles (flag < 4.5:1 + record APCA Lc)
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
          if (!mp.wcagPassAA) {
            pushRoleFinding({
              ruleId: "dsaf/dtcg-contrast-fail",
              tier: "floor",
              severity: "error",
              mode: modeName,
              fg: mp.fg,
              bg: mp.bg,
              wcagRatio: mp.wcagRatio,
              apcaLc: mp.apcaLc,
              message: `Text role contrast fail (${modeName}): ${mp.fg} on ${mp.bg} = ${mp.wcagRatio}:1 (< 4.5:1, Lc ${mp.apcaLc})`,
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
        const effFgRgb = blendOverRgb(tr.rgb, tr.alpha ?? 1, bg.rgb);
        const wcagRatio = Math.floor(wcagContrast(effFgRgb, bg.rgb) * 100 + 1e-9) / 100;
        const apcaLc = apcaContrast(effFgRgb, bg.rgb);
        const wcagPassAA = wcagRatio >= 4.5;
        const apcaPassBody = Math.abs(apcaLc) >= 60;
        const entry = {
          mode: modeName,
          fg: tr.path,
          bg: bg.path,
          wcagRatio,
          apcaLc,
          wcagPassAA,
          apcaPassBody,
        };
        textRolePairs.push(entry);
        const pKey = `${modeName}\0${tr.path}\0${bg.path}`;
        if (!existingPairKeys.has(pKey)) {
          existingPairKeys.add(pKey);
          pairs.push(entry);
        }
        if (!wcagPassAA) {
          pushRoleFinding({
            ruleId: "dsaf/dtcg-contrast-fail",
            tier: "floor",
            severity: "error",
            mode: modeName,
            fg: tr.path,
            bg: bg.path,
            wcagRatio,
            apcaLc,
            message: `Text role contrast fail (${modeName}): ${tr.path} on ${bg.path} = ${wcagRatio}:1 (< 4.5:1, Lc ${apcaLc})`,
          });
        }
      }
    }
  }

  const failingPairs = pairs.filter((p) => !p.wcagPassAA);
  const sortedForSample = [...failingPairs, ...pairs.filter((p) => p.wcagPassAA)];

  // E. Machado 2009 CVD distinctness across semantic status & chart series palettes
  const cvdCandidates = resolvedColors
    .filter((c) => (c.alpha ?? 1) >= 0.85 && !primitiveNamespaceRe.test(c.path) && !numericScaleStepRe.test(splitCamel(c.path)))
    .map((c) => ({ key: c.path, rgb: c.rgb, mode: c.mode }));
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
      message: `CVD palette distinction fail (${cf.mode}): '${cf.tokenA}' vs '${cf.tokenB}' min Machado ΔE=${cf.minCvdDeltaE} (< 8, normal ΔE=${cf.normalDeltaE}).`,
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
      apcaWarnings: pairs.filter((p) => !p.apcaPassBody).length,
      failingPairs,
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
          failures: semanticStatusPairs.filter((p) => !p.wcagPassAA).length,
          pairs: semanticStatusPairs,
        },
        textRoles: {
          pairsEvaluated: textRolePairs.length,
          failures: textRolePairs.filter((p) => !p.wcagPassAA).length,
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
        const ratio = Math.floor(wcagContrast(a.rgb, b.rgb) * 100 + 1e-9) / 100;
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

function findBalancedCssParenEnd(str, openIdx) {
  let depth = 0;
  let quote = null;
  for (let k = openIdx; k < str.length; k++) {
    const ch = str[k];
    if (quote) {
      if (ch === "\\" && k + 1 < str.length) {
        k += quotedEscLen(str, k, str.length) - 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0) return k;
    }
  }
  return -1;
}

const HEX_COLOR_RE = /(?<=^|[:,\s("'=/_`])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-fA-F_-])/g;
const CSS_DECL_HEX_COLOR_RE = /(?<![&\\#.])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-fA-F_-])/g;

function findBalIdx(srcStr, openIdx, openCh, closeCh, maxLimit = srcStr.length, allowJsx = false, nest = 0) {
  if (nest > 64) return -1;
  if (allowJsx) {
    const hay = maxLimit < srcStr.length ? srcStr.slice(0, maxLimit) : srcStr;
    return findBalancedDelimEndSimple(hay, openIdx, openCh, closeCh, true);
  }
  let depth = 1;
  let q = null;
  let lastSig = openCh;
  const parenStack = [];
  const limit = Math.min(maxLimit, srcStr.length);
  for (let k = openIdx + 1; k < limit; k++) {
    const c = srcStr[k];
    if (q) {
      if (c === "\\" && k + 1 < limit) {
        k += quotedEscLen(srcStr, k, limit) - 1;
        continue;
      }
      if (q === "`" && c === "$" && k + 1 < limit && srcStr[k + 1] === "{") {
        const se = findBalIdx(srcStr, k + 1, "{", "}", limit, false, nest + 1);
        if (se === -1) return -1;
        k = se;
        lastSig = "}";
        continue;
      }
      if (c === q || (q !== "`" && c === "\n")) {
        q = null;
        lastSig = c;
      }
      continue;
    }
    const reEnd = skipJsRegexInExpr(srcStr, k, lastSig, openIdx + 1);
    if (reEnd !== -1 && reEnd <= limit) {
      k = reEnd - 1;
      lastSig = "/";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") q = c;
    else {
      if (c === "(") {
        parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(srcStr.slice(Math.max(openIdx + 1, k - 16), k)));
      }
      if (c === openCh) {
        depth++;
      } else if (c === closeCh) {
        depth--;
        if (depth === 0) return k;
      }
      if (c === ")") {
        lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
      } else if (!/\s/.test(c)) {
        lastSig = c;
      }
    }
  }
  return -1;
}

function maskCssSelectorHeadersInRange(chars, src, start, end, allowJsx = false, baseOffset = 0) {
  let headerStart = start;
  let quote = null;
  let parenDepth = 0;
  let interpSpans = [];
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
        const endI = findBalIdx(src, i, "{", "}", end, allowJsx);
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
        const endE = findBalIdx(s, i + 1, "{", "}", s.length, allowJsx);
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
      const endE = findBalIdx(s, i + 1, "{", "}", s.length, allowJsx);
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
  const cleaned = stripCommentsPreservingLines(cssText, { allowJsx: false, isCssOnly: true });
  const re = /@theme(?:\s+(?:inline|static|reference|default))*\s*\{/gi;
  let match;
  while ((match = re.exec(cleaned)) !== null) {
    let idx = match.index + match[0].length;
    let depth = 1;
    let quote = null;
    const start = idx;
    while (idx < cleaned.length && depth > 0) {
      const ch = cleaned[idx];
      if (quote) {
        if (ch === "\\" && idx + 1 < cleaned.length) {
          idx += quotedEscLen(cleaned, idx, cleaned.length);
          continue;
        }
        if (ch === quote || ch === "\n") quote = null;
        idx++;
        continue;
      }
      if (ch === "\\" && idx + 1 < cleaned.length) {
        idx += 2;
        continue;
      }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === "{") depth++;
      else if (ch === "}") depth--;
      idx++;
    }
    const block = maskCssQuotedStringsPreservingLines(cleaned.slice(start, Math.max(start, idx - 1)));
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
  for (const m of s.matchAll(/(?<![a-zA-Z0-9_$-])@(?:import|charset|namespace)\b/gi)) {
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
  }
  const sAfterAt = chars.join("");
  for (const m of sAfterAt.matchAll(/@(container|supports)\b/gi)) {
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
      for (const sm of prelude.matchAll(/\bstyle\s*\(/gi)) {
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
      }
    }
    maskRangePreservingLines(chars, m.index, j);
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

function extractSpacingValueBranches(rawExpr, { includeUnitlessPx = false } = {}) {
  const expr = String(rawExpr || "");
  const out = [];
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
        if (c === "(") pStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(s.slice(Math.max(openIdx + 1, k - 16), k)));
        d++;
        lastSig = c;
      } else if (c === closeCh) {
        d--;
        if (d === 0) return k;
        lastSig = closeCh === ")" && pStack.length > 0 && pStack.pop() ? "control)" : closeCh;
      } else if (c === "(") {
        pStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(s.slice(Math.max(openIdx + 1, k - 16), k)));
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
        pStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(expr.slice(Math.max(0, k - 16), k)));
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
      else if (c === "(") { pStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(expr.slice(Math.max(bs, k - 16), k))); p++; lastSig = "("; }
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
      else if (c === "(") { pStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(expr.slice(Math.max(bs, k - 16), k))); p++; lastSig = "("; }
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
        else if (c === "(") { pStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(expr.slice(Math.max(l, k - 16), k))); p++; lastSig = "("; }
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
            else if (rc === "(") { rp++; rLastSig = rc; }
            else if (rc === ")") { rp = Math.max(0, rp - 1); rLastSig = rc; }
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
        else if (c === "(") { pStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(expr.slice(Math.max(lo, k - 16), k))); p++; lastSig = "("; }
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
        else if (c === "(") { pStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(expr.slice(Math.max(l, k - 16), k))); p++; lastSig = "("; }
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
        else if (c === "(") { pStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(expr.slice(Math.max(l, k - 16), k))); p++; lastSig = "("; }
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
        out.push(slice);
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
  let i = 0;
  let segStart = 0;
  while (i < v.length) {
    if (v[i] === "{") {
      const endB = findBalIdx(v, i, "{", "}");
      if (endB !== -1) {
        if (i > segStart) parts.push(v.slice(segStart, i));
        const exprBranches = extractSpacingValueBranches(v.slice(i + 1, endB));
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
  for (const m of s.matchAll(/(?:\[\s*(?:(["'])--[a-zA-Z0-9_-]+\1|`--[a-zA-Z0-9_-]+`)(?:\s+(?:as|satisfies)\s+[^\]\n]+)?\s*\]|(["'])--[a-zA-Z0-9_-]+\2)\s*:/g)) {
    if (isInsideOuterString(m.index) || !isValidJsObjKeyPos(s, m.index, scanOptions, effMarkupCtx)) continue;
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
          const se = findBalIdx(s, j + 1, "{", "}");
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
        pStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(s.slice(Math.max(m.index + m[0].length, j - 16), j)));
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
        parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(srcStr.slice(Math.max(bStart, k - 16), k)));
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
              rParenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(srcStr.slice(Math.max(exprS, exprE - 16), exprE)));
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
        parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(srcStr.slice(Math.max(s0, k - 16), k)));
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
          pStackS.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(sStr.slice(Math.max(startIdx, k - 16), k)));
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
        parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(src.slice(Math.max(valStart, i - 16), i)));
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
    const cleanedExpr = stripCssVarNames(extractSpacingValueBranches(rawExpr, { includeUnitlessPx: true }));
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
  for (let i = 0; i <= s.length; i++) {
    const ch = i < s.length ? s[i] : ";";
    if (i < s.length && quote) {
      if (ch === "\\" && i + 1 < s.length) i += quotedEscLen(s, i, s.length) - 1;
      else if (quote === "`" && ch === "$" && i + 1 < s.length && s[i + 1] === "{") {
        const se = findBalIdx(s, i + 1, "{", "}");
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
      if (kDepth > 0) exprParenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(s.slice(Math.max(start, i - 16), i)));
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

function countOffGridSpacing(text, isStyleFile) {
  let hits = 0;
  const scanValue = (valStr) => {
    for (const { px: n } of spacingLengths(stripCssVarNames(valStr))) {
      if (isOffGridPxValue(n)) hits++;
    }
  };
  if (isStyleFile) {
    for (const m of maskCssQuotedStringsPreservingLines(text).matchAll(/(?<![a-zA-Z0-9_$:-])([a-zA-Z-]+)\s*:\s*((?:[^#;{}]|#\{[^{}]*\}|#(?!\{))+)/g)) {
      if (SPACING_RADIUS_CSS_PROP_RE.test(m[1])) scanValue(m[2]);
    }
  } else {
    for (const sd of findSvelteStyleDirectives(text)) {
      if (!sd.isCustomProp && SPACING_RADIUS_CSS_PROP_RE.test(sd.prop)) {
        scanValue(sd.isExpr ? extractSpacingValueBranches(sd.value) : sd.value);
      }
    }
    for (const m of text.matchAll(/(?<![a-zA-Z0-9_-])style\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
      if (m.index > 0 && text[m.index - 1] === ":") continue;
      for (const d of splitCssStyleDecls(m[1] ?? m[2] ?? "")) {
        if (SPACING_RADIUS_CSS_PROP_RE.test(d.prop)) scanValue(extractHtmlStyleValForSpacing(d.val));
      }
    }
    for (const e of extractJsStyleSpacingEntries(text)) {
      scanValue(e.val);
    }
  }
  return hits;
}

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
  const inJsStr = (idx) => ctx.jsStringSpans.some(([a, b]) => idx >= a && idx < b);
  const initChars = src.split("");
  for (const r of findSvgBlockRanges(src, { ...opts, markupCtx: ctx })) {
    blank(src.slice(r.start, r.end));
    maskRangePreservingLines(initChars, r.start, r.end);
  }
  let masked = initChars.join("");
  const chars = masked.split("");
  const tagRe = /<(?:path|circle|rect|line|polygon|polyline|ellipse|defs|linearGradient|stop)(?=\s|\/?>)/gi;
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
        const endB = findBalIdx(masked, i, "{", "}");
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
          const se = findBalIdx(src, idx + 1, "{", "}");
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
        pStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(src.slice(Math.max(exprStart, idx - 16), idx)));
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

function extractCssAndScssTokenValues(rawCssText, isScss, cssVarDefs, scssVarDefs, cssVarDefMeta = null) {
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
      if (!/^--[a-zA-Z0-9_-]+$/.test(name) || isFrameworkInternalVar(name)) return;
      const val = stmt.slice(colonIdx + 1).replace(/!\s*(?:important|default|global)\s*$/i, "").trim();
      if (!val) return;
      if (!cssVarDefs.has(name)) cssVarDefs.set(name, []);
      cssVarDefs.get(name).push(val);
      if (cssVarDefMeta) {
        if (!cssVarDefMeta.has(name)) cssVarDefMeta.set(name, []);
        cssVarDefMeta.get(name).push({ value: val, scope: preludeStack.join("\u0001") });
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

function buildRepoScales(mergedTokens, cssVarDefs, scssVarDefs) {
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
      srgb: [rgba[0], rgba[1], rgba[2]],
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
          const tType = String(tok.type || "").toLowerCase();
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
      for (const rawVal of rawVals) {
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
        const dim = parseCssLengthToPx(resolvedExpr);
        if (dim) {
          if (/(?:^|[-_$])(?:radius|radii|rounded)(?:$|[-_])/i.test(name)) {
            addDimEntry(radii, seenRadiiKeys, name, dim, source);
          } else if (
            /(?:^|[-_$])(?:font-size|text-size|fs|type-size)(?:$|[-_])/i.test(name) ||
            (/^--text-(?!color|ink|fg|bg|surface|muted|subtle|primary|secondary|accent|shadow)[a-z0-9-]+$/i.test(name) &&
              !/--(?:line-height|letter-spacing)$/i.test(name))
          ) {
            addDimEntry(fontSizes, seenFontSizeKeys, name, dim, source);
          } else if (/(?:^|[-_$])(?:space|spacing|gap|pad|padding|margin|gutter|inset)(?:$|[-_])/i.test(name)) {
            addDimEntry(spacing, seenSpacingKeys, name, dim, source);
          }
        }
      }
    }
  }

  return { colors, spacing, radii, fontSizes, zIndex };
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
      const exactRgb =
        c.srgb && parsed.rgba[0] === c.srgb[0] && parsed.rgba[1] === c.srgb[1] && parsed.rgba[2] === c.srgb[2];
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

function annotateTokenFixes({ fileRecords, driftMetaByFinding, repoScales, cssVarDefMeta, scriptVarDefs, absOfRel, readCodeText }) {
  const isStaticColor = (v) => {
    const val = String(v || "").trim();
    if (!val || /\b(?:var|env|attr|light-dark)\s*\(/i.test(val)) return false;
    return Boolean(parseCssColorToRgba(val, null));
  };
  const entriesByName = new Map();
  for (const c of repoScales.colors) {
    if (!entriesByName.has(c.name)) entriesByName.set(c.name, []);
    entriesByName.get(c.name).push(c);
  }
  const sameValue = (a, b) => a.srgb && b.srgb && a.srgb.every((x, k) => x === b.srgb[k]) && Math.abs((a.alpha ?? 1) - (b.alpha ?? 1)) <= 0.01;
  const pendingByFile = new Map();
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
      const verdict = tokenFixTokenVerdict({
        names: names.filter(Boolean),
        defsOf: (n) => cssVarDefMeta.get(n) || [],
        scriptDefsOf: (n) => (scriptVarDefs.get(n) || []).length,
        dtcgModesOf: (n) => (entriesByName.get(n) || []).length,
        isStaticColor,
      });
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
      if (pos?.safe) continue;
      const { replacement: _r, ...rest } = f.tokenFix;
      f.tokenFix = { ...rest, safe: false, reason: pos?.reason || "file could not be re-read" };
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

const TOKEN_SCAN_DECL_SOURCES = ["stylesheet", "style-block"];

const CENSUS_GLOBAL_KW_RE = /^(?:inherit|initial|unset|revert(?:-layer)?)$/i;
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

function replaceCssVarCallsWithTokenMarker(valStr) {
  const s = String(valStr || "");
  let out = "";
  let i = 0;
  let hasVar = false;
  while (i < s.length) {
    if (
      (i === 0 || !/[a-zA-Z0-9_-]/.test(s[i - 1])) &&
      /^var\s*\(/i.test(s.slice(i))
    ) {
      const openIdx = s.indexOf("(", i);
      const closeIdx = findBalancedCssParenEnd(s, openIdx);
      if (closeIdx !== -1) {
        hasVar = true;
        out += " __TOKEN__ ";
        i = closeIdx + 1;
        continue;
      }
    }
    out += s[i];
    i++;
  }
  return { masked: out, hasVar };
}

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

function analyzeCssCensusChunk(rawCssText, rel, lineOffset, isScss, acc, declSource = "stylesheet") {
  const cleaned = stripRawCssCommentsPreservingLines(String(rawCssText || ""));
  const normalizeVal = (v) => String(v || "").replace(/\s+/g, " ").trim();
  const addCensusItem = (map, val, file, line) => {
    const norm = normalizeVal(val);
    if (!norm) return;
    if (!map.has(norm)) map.set(norm, { file, line });
  };
  const maskAttrAndQuotes = (str) => {
    let out = "";
    let q = null;
    let bDepth = 0;
    for (let k = 0; k < str.length; k++) {
      const ch = str[k];
      if (q) {
        if (ch === "\\" && k + 1 < str.length) { out += "  "; k++; continue; }
        if (ch === q) q = null;
        out += " ";
        continue;
      }
      if (ch === '"' || ch === "'") { q = ch; out += " "; continue; }
      if (ch === "[") { bDepth++; out += " "; continue; }
      if (ch === "]") { bDepth = Math.max(0, bDepth - 1); out += " "; continue; }
      out += bDepth > 0 ? " " : ch;
    }
    return out;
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
    const parentRule = [...stack].reverse().find((fr) => fr.kind === "rule");
    const parentDepth = parentRule ? parentRule.depth : 0;
    const sels = splitCssTopLevel(rawHeader, ",");
    let maxDepth = parentDepth || 1;
    for (const rawSel of sels) {
      const sel = rawSel.trim();
      if (!sel) continue;
      const noAttr = maskAttrAndQuotes(sel);
      const noWhere = maskZeroSpecWhere(noAttr);
      const hasId = /#[a-zA-Z_-][a-zA-Z0-9_-]*/.test(noWhere);
      const flat = maskParensForCombinators(noAttr);
      const parts = flat.split(/(?:\s*[>+~]\s*|\s+)/).filter((p) => Boolean(p) && p !== "&");
      const localDepth = Math.max(1, parts.length);
      const effDepth =
        parentDepth > 0
          ? sel.includes("&")
            ? parentDepth + parts.length
            : parentDepth + localDepth
          : localDepth;
      if (effDepth > maxDepth) maxDepth = effDepth;
      if (hasId || effDepth >= 4) {
        acc.specificitySpikes.push({
          file: rel,
          line: lineOffset + offsetToLine(cleaned, headerOffset),
          selector: normalizeVal(sel),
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
    if (!val || CENSUS_GLOBAL_KW_RE.test(val)) return;
    const propLow = prop.toLowerCase();
    const line = lineOffset + offsetToLine(cleaned, declOffset);
    if (acc.declarations && (acc.declFilter === null || acc.declFilter?.has(propLow))) {
      acc.declarations.push({
        file: rel,
        line,
        property: propLow,
        value: val.replace(/\s+/g, " "),
        important: val !== rawVal,
        source: declSource,
      });
    }

    if (propLow === "z-index") {
      if (!/^auto$/i.test(val)) {
        addCensusItem(acc.uniqueZIndexes, val, rel, line);
        if (/^-?\d+(?:\.\d+)?$/.test(val)) {
          const n = Number(val);
          if (Math.abs(n) >= 9999) {
            acc.zIndexSpikes.push({ file: rel, line, value: val, numericValue: n });
          }
        }
      }
      return;
    }
    if (propLow === "box-shadow") {
      if (!/^none$/i.test(val)) addCensusItem(acc.uniqueBoxShadows, val, rel, line);
    } else if (CENSUS_RADIUS_PROPS.has(propLow)) {
      addCensusItem(acc.uniqueBorderRadii, val, rel, line);
    } else if (propLow === "font-size") {
      addCensusItem(acc.uniqueFontSizes, val, rel, line);
    } else if (propLow === "font-family") {
      addCensusItem(acc.uniqueFontFamilies, val.replace(/'([^']+)'/g, '"$1"'), rel, line);
    } else if (propLow === "transition-duration" || propLow === "animation-duration") {
      for (const part of splitCssTopLevel(val, ",")) {
        if (part && !CENSUS_GLOBAL_KW_RE.test(part)) addCensusItem(acc.uniqueDurations, part, rel, line);
      }
    } else if (propLow === "transition-timing-function" || propLow === "animation-timing-function") {
      for (const part of splitCssTopLevel(val, ",")) {
        if (part && !CENSUS_GLOBAL_KW_RE.test(part)) addCensusItem(acc.uniqueTimingFunctions, part, rel, line);
      }
    } else if (propLow === "transition" || propLow === "animation") {
      for (const item of splitCssTopLevel(val, ",")) {
        let sawDur = false;
        for (const tok of splitCssTopLevelSpaces(item)) {
          if (
            !sawDur &&
            (/^(?:\d+(?:\.\d+)?|\.\d+)(?:ms|s)$/i.test(tok) || /^var\(--[^)]*(?:duration|time|speed)[^)]*\)$/i.test(tok))
          ) {
            addCensusItem(acc.uniqueDurations, tok, rel, line);
            sawDur = true;
          } else if (
            /^(?:ease(?:-in(?:-out)?|-out)?|linear|step-start|step-end)$/i.test(tok) ||
            /^(?:cubic-bezier|steps)\s*\(/i.test(tok) ||
            /^var\(--[^)]*(?:ease|timing|curve)[^)]*\)$/i.test(tok)
          ) {
            addCensusItem(acc.uniqueTimingFunctions, tok, rel, line);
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
      stack.pop();
      stmtStart = i + 1;
    }
    i++;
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
  const tokStr = String(tok || "");
  const openBr = tokStr.indexOf("[");
  if (openBr === -1) return false;
  let brDepth = 0;
  let closeBr = -1;
  for (let bi = openBr; bi < tokStr.length; bi++) {
    if (tokStr[bi] === "[") brDepth++;
    else if (tokStr[bi] === "]") {
      brDepth--;
      if (brDepth === 0) { closeBr = bi; break; }
    }
  }
  if (closeBr === -1) return false;
  const rawInner = tokStr
    .slice(openBr + 1, closeBr)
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

function scanTwHashVariantSpans(src) {
  const spans = [];
  const str = String(src || "");
  for (let i = 0; i < str.length; i++) {
    if (i > 0 && !/[\s"'`:!]/.test(str[i - 1])) continue;
    let p = i;
    if (str[p] === "@") p++;
    while (p < str.length && /[a-z0-9_-]/i.test(str[p])) p++;
    if (p >= str.length || str[p] !== "[") continue;
    let depth = 1;
    let k = p + 1;
    let q = null;
    let hasHash = false;
    let valid = true;
    while (k < str.length && depth > 0) {
      const ch = str[k];
      if (ch === "\n" || ch === "\r" || ch === "`") {
        valid = false;
        break;
      }
      if (ch === "#") hasHash = true;
      if (q) {
        if (ch === "\\" && k + 1 < str.length) {
          k += 2;
          continue;
        }
        if (ch === q) q = null;
        k++;
        continue;
      }
      if (ch === "\\" && k + 1 < str.length) {
        if (str[k + 1] === "\n" || str[k + 1] === "\r") {
          valid = false;
          break;
        }
        k += 2;
        continue;
      }
      if (ch === '"' || ch === "'") {
        q = ch;
        k++;
        continue;
      }
      if (ch === " " || ch === "\t") {
        valid = false;
        break;
      }
      if (ch === "[") depth++;
      else if (ch === "]") {
        depth--;
        if (depth === 0) break;
      }
      k++;
    }
    if (!valid || depth !== 0 || !hasHash) continue;
    let end = k + 1;
    if (end < str.length && str[end] === "/") {
      end++;
      while (end < str.length && /[a-z0-9_-]/i.test(str[end])) end++;
    }
    if (end < str.length && str[end] === ":") {
      spans.push([i, end + 1]);
      i = end;
    }
  }
  return spans;
}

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
const TW_CONTRACT_LENGTH_VALUE_RE = /^-?(?:\d+\.?\d*|\.\d+)(?:px|rem|em)$/i;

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
    const kind = values.length === 0 ? null : values.every((v) => TW_CONTRACT_COLOR_VALUE_RE.test(v)) ? "color" : values.every((v) => TW_CONTRACT_LENGTH_VALUE_RE.test(v)) ? "length" : null;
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
  const useRe = new RegExp(`(?<![\\w./-])(!?-?(${alt}))(?=!?(?:[\\s"'\`;]|$))`, "g");
  const defRe = new RegExp(`\\.(${alt})(?![\\w-])`, "g");
  const fileSet = new Set(files);
  const defined = new Set();
  const uses = new Map(); // class -> [{ file, line, shown, sure }]
  for (const cf of files) {
    const raw = readText(cf, 5_000_000);
    if (typeof raw !== "string") continue;
    if (/@(?:plugin|config)\b/.test(raw)) return [];
    if (raw.includes("@import")) {
      for (const m of raw.matchAll(/@import\s+(?:url\(\s*)?["']([^"']+)["']/g)) {
        const spec = m[1];
        if (/^(?:tailwindcss(?:\/|$)|tw-animate-css$|@fontsource|(?:https?:)?\/\/)/.test(spec)) continue;
        if (!fileSet.has(resolve(dirname(cf), spec)) && !fileSet.has(resolve(dirname(cf), `${spec}.css`))) return [];
      }
    }
    for (const m of raw.matchAll(/@utility\s+([a-zA-Z0-9_-]+)(-\*)?/g)) {
      for (const cls of cands.keys()) if (cls === m[1] || (m[2] && cls.startsWith(`${m[1]}-`))) defined.add(cls);
    }
    if (!quickRe.test(raw)) continue;
    const lower = cf.toLowerCase();
    const text = stripCommentsPreservingLines(
      raw,
      STYLE_SHEET_FILE_RE.test(lower)
        ? { filePath: cf, allowJsx: false, isCssOnly: true }
        : { filePath: cf, isMarkupSfc: /\.(?:html?|vue|svelte|astro)$/.test(lower), braceExprs: !/\.(?:html?|vue)$/.test(lower), mustacheExprs: lower.endsWith(".vue"), isAstro: lower.endsWith(".astro") }
    );
    for (const m of text.matchAll(defRe)) defined.add(m[1]);
    const fileHasApply = text.includes("@apply");
    let applyScanPos = 0;
    let inApplyStmt = false;
    const isApplyActiveAt = (targetP) => {
      if (!fileHasApply) return false;
      if (targetP < applyScanPos) {
        const lineStart = text.lastIndexOf("\n", targetP) + 1;
        return /@apply\b[^;{}]*$/.test(text.slice(lineStart, targetP));
      }
      while (applyScanPos < targetP) {
        const ch = text[applyScanPos];
        if (ch === "\n" || ch === ";" || ch === "{" || ch === "}") {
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
      uses.get(m[2]).push({ file: relOf(cf), line: offsetToLine(text, p), shown, sure });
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
      out.push({ file: loc.file, line: loc.line, message: `Theme variable \`${c.tv}\` is outside a Tailwind v4 namespace, so the utility \`${cls}\` used in the sources generates no CSS; declare it as \`${c.fix}\`.` });
    } else {
      for (const u of found) {
        if (!u.sure || reportedUses.has(`${u.file}\0${cls}`)) continue;
        reportedUses.add(`${u.file}\0${cls}`);
        out.push({ file: u.file, line: u.line, message: `Tailwind utility \`${u.shown}\` generates no CSS: ${c.why}.` });
      }
    }
  }
  return out;
}

export function scanTargetFilesWorker({ targetPath, scope, files, next, boundedRead, maxFileBytes, customRulesConfig }) {
  // The project's custom rules decide which declarations the census collects (declarationPropertyFilter), so the worker
  // compiles them from the plain-JSON config the caller passed.
  if (customRulesConfig) syncCustomRules(customRulesConfig);
  const readText = (absPath, maxBytes) => {
    try {
      const fst = statSync(absPath);
      return fst.isFile() && (maxBytes <= 0 || fst.size <= maxBytes) ? readFileSync(absPath, "utf8") : null;
    } catch {
      return null;
    }
  };
  return scanTarget(targetPath, { scope: scope || undefined, __c5Part: { files, next }, ...(maxFileBytes !== undefined ? { maxFileBytes } : {}), ...(boundedRead ? { readText } : {}) });
}

export function scanTarget(targetPath, options = {}) {
  if (!options.__c5Part) syncCustomRules(options.config); // project custom rules join the declaration surface
  const cleanScope = options.scope ? String(options.scope).trim() : "";
  const targetRoot = resolve(targetPath);
  if (!existsSync(targetRoot)) throw new Error(`Path not found: ${targetRoot}`);
  // C5: set only inside a `--jobs` worker (scanTargetFilesWorker): run the per-file drift loop on files pulled from
  // the shared cursor and return one delta per file; discovery, DTCG and every whole-repo step stay with the caller.
  const c5Part = options.__c5Part || null;
  const rawEnvMaxBytes = String(process.env.DSAF_MAX_FILE_BYTES ?? "").trim();
  const envMaxCodeBytes = rawEnvMaxBytes !== "" ? Number(rawEnvMaxBytes) : NaN;
  const rawMaxCodeBytes =
    options.maxFileBytes !== undefined && options.maxFileBytes !== null
      ? options.maxFileBytes
      : options.config?.maxFileSize !== undefined && options.config?.maxFileSize !== null
      ? options.config.maxFileSize
      : Number.isFinite(envMaxCodeBytes) && envMaxCodeBytes >= 0
      ? envMaxCodeBytes
      : 0;
  const explicitUnlimited =
    options.maxFileBytes === 0 ||
    options.config?.maxFileSize === 0 ||
    (rawEnvMaxBytes !== "" && Number.isFinite(envMaxCodeBytes) && envMaxCodeBytes === 0);
  const effectiveMaxCodeBytes =
    typeof rawMaxCodeBytes === "number" && Number.isFinite(rawMaxCodeBytes) && rawMaxCodeBytes >= 0 ? rawMaxCodeBytes : 0;
  const readText = (absPath, maxBytes = 10_000_000) => {
    if (typeof options.readText === "function") {
      return options.readText(absPath, maxBytes);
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
    return readFileSync(absPath, "utf8");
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
  const demoFilesSkipped = [];
  const invalidTokenFiles = [];
  const ciFsGlobal = process.platform === "darwin" || process.platform === "win32";
  const safeReal = (p) => {
    try {
      return (realpathSync.native || realpathSync)(p);
    } catch {
      return null;
    }
  };
  const cfgIgnorePred = options.config?.ignores?.length ? ignoreMatcher(options.config) : null;
  const cfgBaseDir = options.config?.path ? dirname(options.config.path) : st.isFile() ? dirname(targetRoot) : targetRoot;
  const isConfigIgnoredAbs = (absPath) => {
    if (!cfgIgnorePred || !absPath) return false;
    const relCfg = relative(cfgBaseDir, absPath).replace(/\\/g, "/");
    return Boolean(relCfg && relCfg !== ".." && !relCfg.startsWith("../") && !isAbsolute(relCfg) && cfgIgnorePred(relCfg));
  };
  const normKey = (p) => (ciFsGlobal ? p.toLowerCase() : p);

  const collectFromDir = (scanBase, { jsonOnly = false } = {}) => {
    const foundTokens = [];
    const foundCode = [];
    const foundDemoSkipped = [];
    const rootReal = safeReal(scanBase) || scanBase;
    const isInsideRoot = (candidateReal) => {
      if (!candidateReal) return false;
      const relPath = relative(ciFsGlobal ? rootReal.toLowerCase() : rootReal, ciFsGlobal ? candidateReal.toLowerCase() : candidateReal);
      return relPath === "" || (!(relPath === ".." || relPath.startsWith(`..${sep}`)) && !isAbsolute(relPath));
    };
    const testVendorSkipRe =
      /(\.test\.|\.spec\.|__tests__\/|(^|\/)(?:tests?|fixtures|__fixtures__|_audit|_vendor|storybook-static|src-tauri\/target)\/|\.min\.(css|js)$|\.bundle\.(css|js|mjs)$|(^|\/)(public\/assets|static\/chunks|vendor|ios\/App\/App\/public|android\/app\/src\/main\/assets\/public)\/)/i;
    const demoSkipRe = /(^|\/)(?:demos?|demo\d+|examples?|samples?|docs\/status)\//i;
    const isExcludedTokenRel = (relPath, isDirEntry = false, countDemoSkip = false) => {
      const norm = String(relPath || "").replace(/\\/g, "/").replace(/\/+$/, "");
      if (!norm || norm === ".") return false;
      const segs = norm.split("/").filter(Boolean);
      const dirSegs = isDirEntry ? segs : segs.slice(0, -1);
      if (dirSegs.some((seg) => SKIP_DIRS.has(seg) || seg.startsWith("."))) return true;
      const probe = isDirEntry ? `${norm}/` : norm;
      if (testVendorSkipRe.test(probe)) return true;
      if (!isDirEntry && !options.includeDemos && demoSkipRe.test(probe)) {
        if (countDemoSkip) foundDemoSkipped.push(norm);
        return true;
      }
      return false;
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
              const ev = hasDesignTokenEvidence(rawJsonText);
              if (isSoftAuthWordJson ? ev.dtcg : ev.valid) foundTokens.push({ path: full, relForMode: rel });
              else {
                // A4: a token-named file that does not parse is reported, not dropped as "no tokens here".
                try {
                  JSON.parse(rawJsonText);
                } catch (parseErr) {
                  invalidTokenFiles.push({ path: rel, reason: `invalid-json (${String(parseErr.message).slice(0, 80)})` });
                }
              }
            }
          } catch (readErr) {
            invalidTokenFiles.push({ path: rel, reason: `unreadable (${readErr?.code || String(readErr?.message || readErr).slice(0, 80)})` });
          }
        }
      } else if (!jsonOnly && CODE_EXTS.has(extname(lower))) {
        foundCode.push(full);
      }
    };
    const canUsePrecollected =
      Array.isArray(options.precollectedFiles) &&
      (scanBase === resolved ||
        options.precollectedFiles.some((entry) => {
          const rawPath = typeof entry === "string" ? entry : entry?.abs || entry?.full || entry?.rel || "";
          if (!rawPath) return false;
          const full = isAbsolute(rawPath) ? rawPath : resolve(scanBase, rawPath);
          const relFromResolved = relative(resolved, full).replace(/\\/g, "/");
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
        const isCandCode = !jsonOnly && !isCandJson && CODE_EXTS.has(extname(lowerName));
        if (!isCandJson && !isCandCode) continue;
        const rel = relative(scanBase, full).replace(/\\/g, "/");
        if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) continue;
        if (SKIP_DIRS.has(entryName)) continue;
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
        const realRel = relative(rootReal, realFile).replace(/\\/g, "/");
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
      return { tokenEntries: foundTokens, codeFiles: foundCode, demoFilesSkipped: foundDemoSkipped };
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
        if (SKIP_DIRS.has(entry.name)) continue;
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
          const dirRel = relative(scanBase, full).replace(/\\/g, "/");
          if (isExcludedTokenRel(dirRel, true, false)) continue;
          const realEntryDir = resolvedEntry || safeReal(full);
          if (!isInsideRoot(realEntryDir)) continue;
          const realDirRel = relative(rootReal, realEntryDir).replace(/\\/g, "/");
          if (isExcludedTokenRel(realDirRel, true, false)) continue;
          const dirIsDemo = !options.includeDemos && demoSkipRe.test(`${dirRel.replace(/\/+$/, "")}/`);
          const realDirIsDemo = !options.includeDemos && demoSkipRe.test(`${realDirRel.replace(/\/+$/, "")}/`);
          if (!options.includeDemos && (inDemoCtx || dirIsDemo) && isSym && !realDirIsDemo) {
            continue;
          }
          const nextItem = { dir: full, inDemoCtx: inDemoCtx || dirIsDemo || realDirIsDemo };
          if (isSym) symQueue.push(nextItem);
          else queue.push(nextItem);
          continue;
        }
        if (!isFile) continue;
        const rel = relative(scanBase, full).replace(/\\/g, "/");
        const realFile = isSym ? resolvedEntry : join(realDir, entry.name);
        if (isSym && !isInsideRoot(realFile)) continue;
        if (isConfigIgnoredAbs(full) || isConfigIgnoredAbs(realFile)) continue;
        const realRel = relative(rootReal, realFile).replace(/\\/g, "/");
        if (!options.includeDemos && inDemoCtx && isSym && !demoSkipRe.test(realRel)) {
          continue;
        }
        if (isExcludedTokenRel(rel, false, true) || isExcludedTokenRel(realRel, false, false)) {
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
    return { tokenEntries: foundTokens, codeFiles: foundCode, demoFilesSkipped: foundDemoSkipped };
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
    tokenJsonEntries.push(...primaryRes.tokenEntries);
    tokenJsonFiles.push(...primaryRes.tokenEntries.map((e) => e.path));
    codeFiles.push(...primaryRes.codeFiles);
    demoFilesSkipped.push(...primaryRes.demoFilesSkipped);

    const fbRootRaw = options.fallbackTokenRoot ?? (cleanScope ? targetRoot : null);
    if (cleanScope && tokenJsonFiles.length === 0 && fbRootRaw) {
      const fbRootAbs = resolve(fbRootRaw);
      if (fbRootAbs !== resolved && existsSync(fbRootAbs) && statSync(fbRootAbs).isDirectory()) {
        const isSharedFallbackRel = (relPath) => {
          const norm = String(relPath || "").replace(/\\/g, "/").replace(/^\.\//, "");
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
  const hasExtendsDirective = (node, depth = 0) => {
    if (depth > MAX_EXTENDS_DEPTH || !node || typeof node !== "object" || Array.isArray(node)) return false;
    if (hasOwn(node, "$extends")) return true;
    return Object.entries(node).some(([k, v]) => !k.startsWith("$") && v && typeof v === "object" && !Array.isArray(v) && hasExtendsDirective(v, depth + 1));
  };
  const parsedTokenFiles = [];
  const modeLocalPaths = { light: new Set(), dark: new Set() };
  const modeExtendsGroups = { light: new Set(), dark: new Set() };
  const pendingTokenFiles = [];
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
    try {
      const rawTokText = readText(tf, 5_000_000);
      if (typeof rawTokText !== "string") continue;
      const json = JSON.parse(rawTokText);
      if (!json || typeof json !== "object" || Array.isArray(json)) continue;
      const flat = flattenTokensFromExpanded(json, []);
      if (flat.length === 0 && !hasExtendsDirective(json)) continue;
      const relTf = (st.isDirectory() ? relative(resolved, tf) : basename(tf)).replace(/\\/g, "/");
      const modeTarget = (tfEntry.relForMode || relTf).replace(/\\/g, "/");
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
  const scriptVarDefs = new Map();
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
          cssVarDefMeta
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
  let twPrimitiveColors = 0;
  const hardcodedHexSet = new Set();
  const serverImageFiles = [];
  const sampleViolations = [];
  const fileRecords = [];
  const ciActive = [];
  const ciWaived = [];
  const ciUnusedIgnores = [];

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
      ciActive.push({
        file: fileForIssue,
        line: 1,
        ruleId,
        tier: "floor",
        severity: "error",
        message: `${issue.type} on token '${issue.path}' -> '${issue.target}'`,
      });
    }
    // Experimental value-level rules: one finding per token, with the token path, the bad value and what is expected.
    const dtcgFileOf = (p) => dtcgFileByPath.get(p) || dtcgReports[0]?.file || "tokens.json";
    for (const issue of combinedDtcg.missingTypeIssues || []) {
      ciActive.push({
        file: dtcgFileOf(issue.path),
        line: 1,
        ruleId: "dsaf/dtcg-missing-type",
        tier: "reflex",
        severity: "warning",
        message: `Token '${issue.path}' has no $type: none is set on the token or any ancestor group, and it is not an alias to a typed token. Expected "$type" on the token or its group (for example "color" or "dimension").`,
      });
    }
    for (const issue of combinedDtcg.valueIssues || []) {
      const shown = fmtDtcgVal(issue.value);
      if (issue.type === "invalid_color") {
        ciActive.push({
          file: dtcgFileOf(issue.path),
          line: 1,
          ruleId: "dsaf/dtcg-invalid-color",
          tier: "floor",
          severity: "error",
          message: `Invalid color on token '${issue.path}': ${shown} (${issue.reason}). Expected a hex color such as "#1d4ed8", a valid CSS color, or a DTCG color object { "colorSpace": "srgb", "components": [r, g, b], "alpha"?: 0-1, "hex"?: "#rrggbb" }.`,
        });
      } else if (issue.type === "invalid_dimension") {
        ciActive.push({
          file: dtcgFileOf(issue.path),
          line: 1,
          ruleId: "dsaf/dtcg-invalid-dimension",
          tier: "floor",
          severity: "error",
          message: `Invalid dimension on token '${issue.path}': ${shown} (${issue.reason}). Expected a number with a unit such as "16px" or "1rem", 0, or a DTCG dimension object { "value": 16, "unit": "px" | "rem" }.`,
        });
      } else if (issue.type === "type_mismatch") {
        ciActive.push({
          file: dtcgFileOf(issue.path),
          line: 1,
          ruleId: "dsaf/dtcg-type-mismatch",
          tier: "floor",
          severity: "error",
          message: `Alias type mismatch on token '${issue.path}': it has $type '${issue.expectedType}' but ${shown} points at a '${issue.actualType}' token. Expected an alias to a token of $type '${issue.expectedType}'.`,
        });
      } else if (issue.type === "legacy_key") {
        ciActive.push({
          file: dtcgFileOf(issue.path),
          line: 1,
          ruleId: "dsaf/dtcg-legacy-key",
          tier: "reflex",
          severity: "warning",
          message: `Token '${issue.path}' uses legacy key${issue.keys.length > 1 ? "s" : ""} ${issue.keys.map((k) => `"${k}"`).join(", ")} without the $ prefix in a DTCG file. Expected ${issue.keys.map((k) => `"$${k}"`).join(", ")}; DTCG tools ignore un-prefixed keys.`,
        });
      }
    }
  }
  if (dtcgModes?.contrast?.wcagFailures > 0) {
    for (const p of dtcgModes.contrast.failingPairs || []) {
      ciActive.push({
        file: dtcgFileByPath.get(p.fg) || dtcgReports[0]?.file || "tokens.json",
        line: 1,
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
      ciActive.push({
        file: dtcgFileByPath.get(rf.fg) || dtcgReports[0]?.file || "tokens.json",
        line: 1,
        ruleId: rf.ruleId,
        tier: rf.tier,
        severity: rf.severity || (rf.tier === "floor" ? "error" : "warning"),
        message: rf.message,
      });
    }
  }

  // C5: the loop below only ever ADDS to the state named here (the one read, `varDefLocations.has`, is first-wins and
  // the sample cap counts files), so a file can be scanned against empty state in a worker and its delta replayed
  // here in file order: same insertion order, same counts, same findings as the sequential loop.
  const c5Sets = [definedVars, usedVars, themeVars, seenUtilityClasses, primitiveVarsUsed, hardcodedHexSet, themeFacts];
  const c5FirstMaps = [varDefLocations, cssCensusAcc.uniqueZIndexes, cssCensusAcc.uniqueBoxShadows, cssCensusAcc.uniqueBorderRadii, cssCensusAcc.uniqueFontSizes, cssCensusAcc.uniqueFontFamilies, cssCensusAcc.uniqueDurations, cssCensusAcc.uniqueTimingFunctions];
  const c5ListMaps = [cssVarDefs, scssVarDefs, cssVarDefMeta, scriptVarDefs];
  const c5Lists = [serverImageFiles, sampleViolations, fileRecords, cssCensusAcc.zIndexSpikes, cssCensusAcc.specificitySpikes, cssCensusAcc.declarations];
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
      nums: [unresolvedDynamicCount, colorTokenRefs, hardcodedColorHits, svgPaletteHits, swatchPaletteHits, offGridSpacingHits, importantCount, twArbitraryColors, twArbitrarySpacing, twPrimitiveColors, ...c5CensusNums.map((k) => cssCensusAcc[k])],
    };
    for (const c of [...c5Sets, ...c5FirstMaps, ...c5ListMaps, externalOnlyDsCssVars, twUtilityClassCounts]) c.clear();
    for (const l of c5Lists) l.length = 0;
    unresolvedDynamicCount = colorTokenRefs = hardcodedColorHits = svgPaletteHits = swatchPaletteHits = offGridSpacingHits = importantCount = twArbitraryColors = twArbitrarySpacing = twPrimitiveColors = 0;
    for (const k of c5CensusNums) cssCensusAcc[k] = 0;
    return d;
  };
  const c5ApplyDelta = (d) => {
    c5Sets.forEach((s, k) => d.sets[k].forEach((v) => s.add(v)));
    c5FirstMaps.forEach((m, k) => d.firstMaps[k].forEach(([name, v]) => m.has(name) || m.set(name, v)));
    c5ListMaps.forEach((m, k) => d.listMaps[k].forEach(([name, vals]) => (m.has(name) ? m.get(name).push(...vals) : m.set(name, vals))));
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
    c5CensusNums.forEach((k, j) => (cssCensusAcc[k] += n[10 + j]));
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
        maxFileBytes: effectiveMaxCodeBytes,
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
    if (typeof raw !== "string") continue;
    // Less is scanned as its SCSS projection: same offsets, `@name` variables read as `$name`.
    if (/\.less$/i.test(cf)) raw = projectLessAsScss(raw).text;
    const rel = st.isDirectory() ? relative(resolved, cf).replace(/\\/g, "/") : basename(cf);
    // Skip single-line compiled/minified bundles even without .min. suffix
    if (raw.length > 100_000 && raw.split("\n").length < 5) continue;
    // Skip server-side raster OG/icon generators (e.g. next/og ImageResponse) that cannot read CSS var()
    if (/\bImageResponse\b/.test(raw) && /next\/og|@vercel\/og|satori/i.test(raw)) {
      serverImageFiles.push(rel);
      continue;
    }
    const lowerCf = cf.toLowerCase();
    const isStyle = STYLE_SHEET_FILE_RE.test(lowerCf);
    const markupOpts = isStyle
      ? null
      : {
          filePath: rel,
          isMarkupSfc: /\.(?:html?|vue|svelte|astro)$/i.test(lowerCf),
          braceExprs: !/\.(?:html?|vue)$/i.test(lowerCf),
          mustacheExprs: /\.vue$/i.test(lowerCf),
          isAstro: /\.astro$/i.test(lowerCf),
        };
    const allowJsxFile = !isStyle && !markupOpts?.isMarkupSfc && !isNonJsxPath(rel);
    const hasCommentHint = isStyle
      ? raw.includes("/*") || (/\.(?:scss|less)$/.test(lowerCf) && raw.includes("//"))
      : raw.includes("/*") || raw.includes("//") || raw.includes("<!--");
    const commentFreeRaw = hasCommentHint
      ? stripCommentsPreservingLines(raw, isStyle ? { filePath: rel, allowJsx: false, isCssOnly: true } : markupOpts || {})
      : raw;
    let cachedMarkupSrc = null;
    let cachedMarkupCtx = null;
    const getMarkupCtx = (src) => {
      if (isStyle) return null;
      if (src === cachedMarkupSrc && cachedMarkupCtx !== null) return cachedMarkupCtx;
      cachedMarkupSrc = src;
      cachedMarkupCtx = scanMarkupContexts(src, markupOpts);
      return cachedMarkupCtx;
    };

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
        extractCssAndScssTokenValues(commentFreeRaw, isScssFile, cssVarDefs, scssVarDefs, cssVarDefMeta);
      }
      analyzeCssCensusChunk(commentFreeRaw, rel, 0, isScssFile, cssCensusAcc);
      if (hasCssCustomPropHint || AT_STYLE_QUERY_HINT_RE.test(commentFreeRaw)) {
        const maskedDefsRaw = extractStyleQueryVarsAndMaskPreludes(maskCssQuotedStringsPreservingLines(commentFreeRaw), usedVars);
        if (hasCssCustomPropHint) {
          for (const m of maskedDefsRaw.matchAll(CSS_PROP_DEF_RE)) {
            const name = `--${m[1]}`;
            if (!isFrameworkInternalVar(name)) {
              definedVars.add(name);
              externalOnlyDsCssVars.delete(name);
              if (!varDefLocations.has(name)) varDefLocations.set(name, { file: rel, line: offsetToLine(commentFreeRaw, m.index) });
            }
          }
        }
      }
    } else {
      rawMarkupCtx = getMarkupCtx(commentFreeRaw);
      rawCssInJsRanges = hasCssInJsHint ? extractCssInJsTemplateRanges(commentFreeRaw, rawMarkupCtx, allowJsxFile) : [];
      if (commentFreeRaw.includes("--")) {
        // Token fix (token-fix.mjs): a custom property set from markup or script (CSS-in-JS template, inline style,
        // style object key, setProperty, Svelte style: directive) is a second definition the token may take.
        const noteScriptDef = (name) => {
          if (isFrameworkInternalVar(name)) return;
          if (!scriptVarDefs.has(name)) scriptVarDefs.set(name, []);
          scriptVarDefs.get(name).push(rel);
        };
        for (const tr of rawCssInJsRanges) {
          for (const m of commentFreeRaw.slice(tr.start, tr.end).matchAll(/(?<![\w-])(--[a-zA-Z0-9_-]+)\s*:(?!:)/g)) noteScriptDef(m[1]);
        }
        for (const m of commentFreeRaw.matchAll(/(["'`])(--[a-zA-Z0-9_-]+)\1\s*:|setProperty\(\s*["'`](--[a-zA-Z0-9_-]+)|\bstyle:(--[a-zA-Z0-9_-]+)/g)) {
          noteScriptDef(m[2] || m[3] || m[4]);
        }
        for (const m of commentFreeRaw.matchAll(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
          for (const d of String(m[1] ?? m[2] ?? "").matchAll(/(?<![\w-])(--[a-zA-Z0-9_-]+)\s*:/g)) noteScriptDef(d[1]);
        }
      }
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
              if (!varDefLocations.has(name)) varDefLocations.set(name, { file: rel, line: offsetToLine(commentFreeRaw, tr.start + m.index) });
            }
          }
        }
      }
      if (hasStyleTagHint) {
        for (const blk of extractRealStyleBlocks(commentFreeRaw, rawMarkupCtx, markupOpts)) {
          rawStyleRanges.push([blk.bodyStart, blk.bodyEnd]);
          if (blk.isJsxStyle) rawJsxStyleStarts.add(blk.bodyStart);
          const cleanBlkTxt = cleanStyleBlockTextPreservingLines(blk.text, blk.isJsxStyle);
          extractCssAndScssTokenValues(cleanBlkTxt, false, cssVarDefs, scssVarDefs, cssVarDefMeta);
          if (!blk.isJsxStyle && !blk.isDangerousHtml) {
            analyzeCssCensusChunk(
              cleanBlkTxt,
              rel,
              offsetToLine(commentFreeRaw, blk.bodyStart) - 1,
              false,
              cssCensusAcc,
              "style-block"
            );
          }
          const maskedStyleInner = extractStyleQueryVarsAndMaskPreludes(maskCssQuotedStringsPreservingLines(cleanBlkTxt), usedVars);
          for (const m of maskedStyleInner.matchAll(CSS_PROP_DEF_RE)) {
            const name = `--${m[1]}`;
            if (!isFrameworkInternalVar(name)) {
              definedVars.add(name);
              if (!varDefLocations.has(name)) varDefLocations.set(name, { file: rel, line: offsetToLine(commentFreeRaw, blk.bodyStart + m.index) });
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
                if (!varDefLocations.has(name)) varDefLocations.set(name, { file: rel, line: offsetToLine(commentFreeRaw, attrStart + m.index) });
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
                if (!varDefLocations.has(name)) varDefLocations.set(name, { file: rel, line: offsetToLine(commentFreeRaw, attrStart + m.index) });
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
                if (!varDefLocations.has(name)) varDefLocations.set(name, { file: rel, line: offsetToLine(commentFreeRaw, sp.start + m.index) });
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
                varDefLocations.set(sd.prop, { file: rel, line: offsetToLine(commentFreeRaw, sd.start) });
              }
            }
          }
        }
        const rawOuterStrSpans = computeMarkupJsOuterStringSpans(commentFreeRaw, markupOpts, rawMarkupCtx);
        const isInsideRawOuterStr = (idx) => rawOuterStrSpans.some(([s0, e0]) => idx > s0 && idx < e0);
        for (const m of commentFreeRaw.matchAll(/(?:\[\s*(?:["']--([a-zA-Z0-9_-]+)["']|`--([a-zA-Z0-9_-]+)`)(?:\s+(?:as|satisfies)\s+[^\]\n]+)?\s*\]|["']--([a-zA-Z0-9_-]+)["'])\s*:/g)) {
          if (isInsideRawOuterStr(m.index) || !isValidJsObjKeyPos(commentFreeRaw, m.index, markupOpts, rawMarkupCtx)) continue;
          const name = `--${m[1] || m[2] || m[3]}`;
          if (!isFrameworkInternalVar(name)) {
            definedVars.add(name);
            externalOnlyDsCssVars.delete(name);
            if (!varDefLocations.has(name)) varDefLocations.set(name, { file: rel, line: offsetToLine(commentFreeRaw, m.index) });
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
                    const eb = findBalIdx(val, si, "{", "}", val.length, false);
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
                  const eb = findBalIdx(val, si, "{", "}", val.length, false);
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
      for (const m of varRefSurface.matchAll(VAR_CALL_RE)) {
        varRefsInFile++;
        const name = `--${m[1]}`;
        if (!isFrameworkInternalVar(name) && PRIMITIVE_VAR_NAME_RE.test(name)) {
          primitiveVarsUsed.add(name);
        }
      }
      for (const m of varRefSurface.matchAll(TW_VAR_CALL_RE)) {
        varRefsInFile++;
        const name = `--${m[1]}`;
        if (!isFrameworkInternalVar(name) && PRIMITIVE_VAR_NAME_RE.test(name)) {
          primitiveVarsUsed.add(name);
        }
      }
      colorTokenRefs += varRefsInFile;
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

      const hexSpansInFile = [];
      for (const m of colorScanSurface.matchAll(CSS_DECL_HEX_COLOR_RE)) {
        fileColorDrift++;
        hexSpansInFile.push([m.index, m.index + m[0].length]);
        const norm = normalizeHexKey(m[0]);
        if (norm) hardcodedHexSet.add(norm);
        const finding = {
          file: rel,
          line: offsetToLine(colorScanSurface, m.index),
          ruleId: "dsaf/hardcoded-color",
          tier: "reflex",
          severity: "warning",
          message: `Hardcoded hex color \`${m[0]}\` outside token definitions.`,
        };
        driftMetaByFinding.set(finding, { kind: "color", expr: m[0] });
        fileCiFindings.push(finding);
      }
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
              if (ch === "\\" && k + 1 < closeIdx) k++;
              else if (ch === q) q = null;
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
          fileColorDrift++;
          const finding = {
            file: rel,
            line: offsetToLine(colorScanSurface, absIndex),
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
          line: offsetToLine(impSurface, m.index),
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
          for (const pxm of spacingLengths(stripCssVarNames(m[2]))) {
            const n = pxm.px;
            if (isOffGridPxValue(n)) {
              fileOffGrid++;
              const finding = {
                file: rel,
                line: offsetToLine(linePreservingNonVar, baseOffset + m.index),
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
          for (const pxm of spacingLengths(stripCssVarNames(resolvedVal))) {
            const n = pxm.px;
            if (isOffGridPxValue(n)) {
              fileOffGrid++;
              const finding = {
                file: rel,
                line: offsetToLine(linePreservingNonVar, attrStart + d.offset),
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
              const resolved = stripCssVarNames(extractSpacingValueBranches(expr));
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
            const expandedParts = [m[2]];
            for (const ph of placeholders) {
              if (ph.start >= valStart && ph.start < valEnd && maskedTpl[ph.start] === "_") {
                const hasTrailingPx = /^px\b/i.test(maskedTpl.slice(ph.end, valEnd));
                expandedParts.push(hasTrailingPx ? attachPxToBareNumbers(ph.val) : ph.val);
              }
            }
            const expandedVal = expandedParts.join(" ");
            for (const pxm of spacingLengths(stripCssVarNames(expandedVal))) {
              const n = pxm.px;
              if (isOffGridPxValue(n)) {
                fileOffGrid++;
                const finding = {
                  file: rel,
                  line: offsetToLine(linePreservingNonVar, baseOffset + m.index),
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
                    : extractSpacingValueBranches(valText);
                for (const pxm of spacingLengths(stripCssVarNames(branchVal))) {
                  const n = pxm.px;
                  if (isOffGridPxValue(n)) {
                    fileOffGrid++;
                    const finding = {
                      file: rel,
                      line: offsetToLine(linePreservingNonVar, dirMatch.index),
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
              const isSpProseOrStr = (idx) =>
                spacingMarkupCtx.proseSpans?.some(([ps, pe]) => idx >= ps && idx < pe) ||
                spJsStrSpans.some(([ss, se]) => idx > ss && idx < se);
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
                      line: offsetToLine(linePreservingNonVar, e.index),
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
    const fileTwPrimColors = TW_PRIM_PREFIX_HINT_RE.test(twScanSurface)
      ? (twScanSurface.match(TW_PRIM_COLOR_RE) || []).length
      : 0;
    twArbitraryColors += fileTwArbColors;
    twArbitrarySpacing += fileTwArbSpacing;
    twPrimitiveColors += fileTwPrimColors;

    if (twHasBracket) {
      for (const m of twScanSurface.matchAll(TW_ARB_COLOR_RE)) {
        if (isTokenizedTwArbitraryColor(m[1]) && !isHardcodedTwArbitraryColor(m[1])) {
          const innerBr = m[1].slice(m[1].indexOf("[") + 1, -1);
          if (/\b(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color|color-mix|light-dark)\s*\(/i.test(innerBr)) {
            unresolvedDynamicCount++;
          }
        }
      }
      for (const m of fileTwArbColorHits) {
        const openBr = m[1].indexOf("[");
        const closeBr = m[1].lastIndexOf("]");
        const rawColorInner =
          openBr !== -1 && closeBr > openBr
            ? m[1]
                .slice(openBr + 1, closeBr)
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

    fileRecords.push({ rel, raw: raw.includes("dsaf-ignore") ? raw : "", ciFindings: fileCiFindings });

    if ((fileColorDrift > 0 || fileImportantHits > 0 || fileOffGrid > 0 || fileTwArbColors > 0 || fileTwArbSpacing > 0) && sampleViolations.length < 25) {
      sampleViolations.push({
        file: rel,
        hardcodedColors: fileColorDrift,
        importantOverrides: fileImportantHits,
        offGridPx: fileOffGrid,
        tailwindArbitrary: fileTwArbColors + fileTwArbSpacing,
      });
    }
    } catch (err) {
      // A file nested beyond the scanner limit is listed under files.failed by the per-file phase; here it only
      // must not end the whole run.
      if (err?.code !== "DSAF_TOO_DEEP") throw err;
    }
  }
  if (c5Part) return c5PartOut;

  const TW_COLOR_UTILITY_PREFIXES = [
    "bg-",
    "text-",
    "border-",
    "border-t-",
    "border-r-",
    "border-b-",
    "border-l-",
    "border-x-",
    "border-y-",
    "border-s-",
    "border-e-",
    "divide-",
    "ring-",
    "ring-offset-",
    "inset-ring-",
    "fill-",
    "stroke-",
    "from-",
    "to-",
    "via-",
    "outline-",
    "accent-",
    "decoration-",
    "shadow-",
    "inset-shadow-",
    "drop-shadow-",
    "text-shadow-",
    "caret-",
    "placeholder-",
  ];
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

  const repoScales = buildRepoScales(mergedTokens, cssVarDefs, scssVarDefs);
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
  const pushProliferationFinding = (file, line, message) => {
    const finding = {
      file,
      line: line || 1,
      ruleId: "dsaf/css-proliferation",
      tier: "finish",
      severity: "note",
      message,
    };
    const rec = fileRecordByRel.get(file);
    if (rec) rec.ciFindings.push(finding);
    else ciActive.push(finding);
  };
  for (const zs of cssCensusAcc.zIndexSpikes) {
    // With a z-index scale, an off-scale spike is reported at Reflex by dsaf/off-scale-z-index; skip the Finish duplicate.
    const zScale = repoScales.zIndex || [];
    if (zScale.length > 0 && !zScale.some((t) => t.value === zs.numericValue)) continue;
    pushProliferationFinding(
      zs.file,
      zs.line,
      `Arbitrary z-index spike \`z-index: ${zs.value}\` (>= 9999); replace with a z-index scale token.`
    );
  }
  if (zIndexValues.length > 10) {
    const firstZ = cssCensusAcc.uniqueZIndexes.values().next().value;
    pushProliferationFinding(
      firstZ.file,
      firstZ.line,
      `High z-index proliferation: ${zIndexValues.length} unique z-index values (> 10); consolidate into elevation layers.`
    );
  }
  for (const sp of cssCensusAcc.specificitySpikes) {
    pushProliferationFinding(
      sp.file,
      sp.line,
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
        firstLoc.file,
        firstLoc.line,
        `High ${label} proliferation: ${valMap.size} unique values (> ${limit}); consolidate into ${hint}.`
      );
    }
  }

  const cssCensus = {
    uniqueZIndexes: {
      count: zIndexValues.length,
      values: zIndexValues,
      arbitrarySpikes: cssCensusAcc.zIndexSpikes,
    },
    uniqueBoxShadows: { count: boxShadowValues.length, values: boxShadowValues },
    uniqueBorderRadii: { count: borderRadiusValues.length, values: borderRadiusValues },
    uniqueFontSizes: { count: fontSizeValues.length, values: fontSizeValues },
    uniqueFontFamilies: { count: fontFamilyValues.length, values: fontFamilyValues },
    uniqueDurations: { count: durationValues.length, values: durationValues },
    uniqueTimingFunctions: { count: timingFunctionValues.length, values: timingFunctionValues },
    specificitySpikes: { count: cssCensusAcc.specificitySpikes.length, items: cssCensusAcc.specificitySpikes },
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
    const relOf = (cf) => (st.isDirectory() ? relative(resolved, cf).replace(/\\/g, "/") : basename(cf));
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
      const finding = { file: g.file, line: g.line, ruleId: "dsaf/tailwind-theme-contract", tier: "reflex", severity: "warning", message: g.message };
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

  // Token fix marker (token-fix.mjs): computed here, where the token match is, so `dsaf check` and `dsaf fix` agree.
  annotateTokenFixes({
    fileRecords,
    driftMetaByFinding,
    repoScales,
    cssVarDefMeta,
    scriptVarDefs,
    absOfRel: (() => {
      const m = new Map();
      for (const cf of c5Files) m.set(st.isDirectory() ? relative(resolved, cf).replace(/\\/g, "/") : basename(cf), cf);
      return (rel) => m.get(rel) || null;
    })(),
    readCodeText,
  });

  const tokensEvaluatedRules = [
    "dsaf/hardcoded-color",
    "dsaf/important-override",
    "dsaf/off-grid-spacing",
    "dsaf/tailwind-arbitrary",
    "dsaf/semantic-orphan-var",
    "dsaf/css-proliferation",
    "dsaf/tailwind-theme-contract",
    ...declRuleIds,
  ];
  const effectivePolicyProfile =
    options.profile || options.config?.profile || options.defaultProfile || (options.applyGatePolicy ? DEFAULT_GATE_PROFILE : undefined);
  for (const rec of fileRecords) {
    if (rec.ciFindings.length === 0 && !rec.raw) continue;
    const ignored = applyIgnores(rec.ciFindings, rec.raw, rec.rel, {
      reportUnusedIgnores: Boolean(options.reportUnusedIgnores),
      evaluatedRules: tokensEvaluatedRules,
      profile: effectivePolicyProfile,
      ruleSet: options.ruleSet,
      config: options.config,
    });
    ciActive.push(...ignored.active);
    ciWaived.push(...ignored.waived);
    ciUnusedIgnores.push(...ignored.unusedIgnores);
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

  let finalCiActive = ciActive;
  let finalCiWaived = ciWaived;
  if (options.applyGatePolicy) {
    const policyProfile = options.profile || options.config?.profile || options.defaultProfile || DEFAULT_GATE_PROFILE;
    const policyRuleSet =
      options.ruleSet !== undefined && options.ruleSet !== null
        ? parseRuleSet(options.ruleSet)
        : parseRuleSet(options.config?.ruleSet);
    if (policyProfile !== "strict" || policyRuleSet) {
      finalCiActive = applyGateProfile(finalCiActive, policyProfile, { ruleSet: policyRuleSet });
      finalCiWaived = applyGateProfile(finalCiWaived, policyProfile, { ruleSet: policyRuleSet });
    }
    if (options.config) {
      finalCiActive = applyConfigRules(finalCiActive, options.config);
      finalCiWaived = applyConfigRules(finalCiWaived, options.config);
    }
    if (options.waivers) {
      const baseForRel = st.isDirectory() ? resolved : dirname(resolved);
      const tokCentral = applyCentralWaivers(finalCiActive, options.waivers, {
        allowFloorWaivers: Boolean(options.config?.allowFloorWaivers),
        profile: policyProfile,
        ruleSet: policyRuleSet,
        config: options.config,
        reportRoot: baseForRel,
        absPath: (f) => resolve(baseForRel, String(f.file || "")),
      });
      finalCiActive = tokCentral.active;
      if (tokCentral.waived?.length) finalCiWaived = [...finalCiWaived, ...tokCentral.waived];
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
    generated: new Date(process.env.SOURCE_DATE_EPOCH ? Number(process.env.SOURCE_DATE_EPOCH) * 1000 : Date.now()).toISOString(),
    target: resolved,
    filesScanned: { tokenJson: tokenJsonFiles.length, uiAndStyle: codeFiles.length, invalidTokenJson: invalidTokenFiles.length },
    invalidTokenFiles,
    // A4: a token file that could not be read or parsed makes the scan incomplete (CLI exit 3), as in check/audit.
    coverageStatus: invalidTokenFiles.length > 0 ? "incomplete" : "complete",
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
  const tLow = String(tokType || "").toLowerCase();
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
      json = JSON.parse(readFileSync(absRoot, "utf8"));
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
  const testVendorSkipRe =
    /(\.test\.|\.spec\.|__tests__\/|(^|\/)(?:tests?|fixtures|__fixtures__|_audit|_vendor|storybook-static|src-tauri\/target)\/|\.min\.(css|js)$|\.bundle\.(css|js|mjs)$|(^|\/)(public\/assets|static\/chunks|vendor|ios\/App\/App\/public|android\/app\/src\/main\/assets\/public)\/)/i;
  const demoSkipRe = /(^|\/)(?:demos?|demo\d+|examples?|samples?|docs\/status)\//i;
  const isExcluded = (relPath, isDirEntry = false) => {
    const norm = String(relPath || "").replace(/\\/g, "/").replace(/\/+$/, "");
    if (!norm || norm === ".") return false;
    const segs = norm.split("/").filter(Boolean);
    const dirSegs = isDirEntry ? segs : segs.slice(0, -1);
    if (dirSegs.some((seg) => SKIP_DIRS.has(seg) || seg.startsWith("."))) return true;
    const probe = isDirEntry ? `${norm}/` : norm;
    if (testVendorSkipRe.test(probe)) return true;
    if (!isDirEntry && !opts.includeDemos && demoSkipRe.test(probe)) return true;
    return false;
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
        const rawText = readFileSync(full, "utf8");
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
      if (SKIP_DIRS.has(entry.name)) continue;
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
        const dirRel = relative(absRoot, full).replace(/\\/g, "/");
        if (isExcluded(dirRel, true)) continue;
        const realEntryDir = resolvedEntry || safeReal(full);
        if (!isInsideRoot(realEntryDir)) continue;
        const realDirRel = relative(rootReal, realEntryDir).replace(/\\/g, "/");
        if (isExcluded(realDirRel, true)) continue;
        if (isSym) symQueue.push(full);
        else queue.push(full);
        continue;
      }
      if (!isFile) continue;
      const rel = relative(absRoot, full).replace(/\\/g, "/");
      const realFile = resolvedEntry || safeReal(full);
      if (!isInsideRoot(realFile)) continue;
      const realRel = relative(rootReal, realFile).replace(/\\/g, "/");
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
    const modeTarget = (tfEntry.relForMode || tfEntry.path).replace(/\\/g, "/");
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

/**
 * Compile W3C DTCG tokens into `dtcg`, `css`, `tailwind-v4`, `ios-swift`, or `android-xml`.
 * Resolves `$extends`, `$type` inheritance, `{alias.path}` & `$ref` chains, Light/Dark modes,
 * and W3C DTCG 2025.10 structured objects. Fails closed on unresolved/circular references or invalid format.
 */
/** Text line for a token file that could not be read: the path and the parser message come from the repository. */
export const notAnalysedLine = (bad) => `  [NOT ANALYSED] ${escCtl(bad.path)} — ${escCtl(bad.reason)}`;

export function exportDtcgTokens(targetOrObj, format = "dtcg", opts = {}) {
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
      const tLow = String(tokType || "").toLowerCase();
      if (tLow === "cubicbezier" || tLow === "cubic-bezier") {
        return `cubic-bezier(${val.join(", ")})`;
      }
      if (tLow === "shadow" || tLow === "boxshadow" || tLow === "box-shadow") {
        return val.map((layer) => formatCssVal(layer, "shadow", mode)).filter(Boolean).join(", ");
      }
      return val.map((item) => (typeof item === "string" && /\s/.test(item) && !/^["']/.test(item) ? JSON.stringify(item) : String(item))).join(", ");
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
          val.style ? String(val.style) : "solid",
          formatCssVal(val.color, "color", mode),
        ]
          .filter(Boolean)
          .join(" ");
      }
      return JSON.stringify(val);
    }
    return String(val);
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
    const str = lineSafeVal(ent, mode);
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
        outCol.components = outCol.components.map((c) => (typeof c === "string" && /^\{.+\}$/.test(c.trim()) ? resolveValue(c, mode, stack, callerPath, exprDepth + 1) : c));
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
      if (cur.type != null) {
        t = cur.type;
        break;
      }
      const rawValRef = cur.value && typeof cur.value === "object" && typeof cur.value.$ref === "string" ? cur.value.$ref.trim() : null;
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
    let carry = t ?? null;
    for (let i = chain.length - 1; i >= 0; i--) {
      carry = chain[i].type ?? carry ?? null;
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

  // Format: DTCG JSON
  if (cleanFmt === "dtcg") {
    const rootTree = {};
    const setNestedLeaf = (dotPath, leafObj) => {
      const segs = String(dotPath || "").split(".").filter((s) => s && !DANGEROUS_OBJ_KEYS.has(s));
      if (segs.length === 0) return;
      let cur = rootTree;
      for (let i = 0; i < segs.length - 1; i++) {
        const s = segs[i];
        if (!hasOwn(cur, s) || !cur[s] || typeof cur[s] !== "object" || hasOwn(cur[s], "$value")) {
          cur[s] = {};
        }
        cur = cur[s];
      }
      cur[segs[segs.length - 1]] = leafObj;
    };
    for (const rec of dtcgOutRecords) {
      const leaf = {};
      if (rec.type) leaf.$type = rec.type;
      leaf.$value = rec.value;
      if (rec.description) leaf.$description = rec.description;
      if (rec.extModes) leaf.$extensions = { mode: rec.extModes };
      setNestedLeaf(rec.path, leaf);
    }
    return JSON.stringify(rootTree, null, 2) + "\n";
  }

  // Expand composite typography objects into leaf entries for non-DTCG targets
  const expandEntriesForFlatTargets = (entriesMap) => {
    const out = [];
    for (const ent of entriesMap.values()) {
      const tLow = String(ent.type || "").toLowerCase();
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
          out.push({ ...ent, basePath: `${ent.basePath}.${k}`, type: subTypeMap[k] || ent.type, value: v });
        }
      } else {
        out.push(ent);
      }
    }
    return out;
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
    return lines.join("\n") + "\n";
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
      const cs = String(val.colorSpace || "srgb").toLowerCase();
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
    const emitSwiftDecl = (ent, mode, usedLower, indent = "    ") => {
      const ident = allocSwiftIdent(ent.basePath, usedLower);
      const tLow = String(ent.type || "").toLowerCase();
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
      if ((tLow === "number" || tLow === "opacity") && typeof ent.value === "number" && Number.isFinite(ent.value)) {
        return `${indent}public static let ${ident}: Double = ${fmtSwiftCgFloat(ent.value)}`;
      }
      const strVal = formatCssVal(ent.value, ent.type, mode);
      return `${indent}public static let ${ident}: String = ${JSON.stringify(strVal)}`;
    };

    const usedLightSwift = new Set();
    const lines = ["import UIKit", "", "public enum Tokens {"];
    for (const ent of flatLight) {
      lines.push(emitSwiftDecl(ent, "light", usedLightSwift, "    "));
    }
    if (flatDark.length > 0) {
      const usedDarkSwift = new Set();
      lines.push("", "    public enum Dark {");
      for (const ent of flatDark) {
        lines.push(emitSwiftDecl(ent, "dark", usedDarkSwift, "        "));
      }
      lines.push("    }");
    }
    lines.push("}");
    return lines.join("\n") + "\n";
  }

  // Format: Android XML
  const isFontSizeDimension = (ent) => {
    const tLow = String(ent.type || "").toLowerCase();
    if (tLow === "fontsize" || tLow === "font-size") return true;
    const normPath = String(ent.basePath || "");
    return /(?:^|[._-])(?:font[-_]?size|text[-_]?size|type[-_]?scale|scale[-_](?:display|heading|body|caption)|(?:^|\.)text\.(?:xs|sm|base|md|lg|[2-9]?xl)|fs[-_])/i.test(
      normPath
    ) || /(?:^|\.)typography\..*size/i.test(normPath);
  };
  const usedAndroidNames = new Set();
  const emitAndroidLine = (ent, mode, suffixTag = "") => {
    const resName = allocAndroidName(ent.basePath, usedAndroidNames, suffixTag);
    const tLow = String(ent.type || "").toLowerCase();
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
    return `  <string name="${resName}">${escapeXmlText(strVal)}</string>`;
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
  return xmlLines.join("\n") + "\n";
}

function runSelfTest() {
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-tokens-test-"));
  try {
    // 1. Clean DTCG tokens
    const valid = validateDtcgTokens({
      primitive: { blue: { $type: "color", $value: "oklch(0.55 0.18 250)" } },
      semantic: { action: { primary: { $type: "color", $value: "{primitive.blue}", $description: "Primary CTA fill" } } },
    });
    assert.equal(valid.tokenCount, 2);
    assert.equal(valid.blockingIssues.length, 0);
    assert.equal(valid.modernColorCount, 1);

    // A4: any token-named JSON that does not parse is reported (coverage "incomplete"), and the CLI exits 3 / gates on --fail-on.
    {
      const badDir = join(scratch, "a4-invalid-tokens");
      mkdirSync(join(badDir, "src"), { recursive: true });
      writeFileSync(join(badDir, "brand.tokens.json"), '{ "color": ');
      writeFileSync(join(badDir, "src", "theme-tokens.json"), "{ nope");
      writeFileSync(join(badDir, "src", "a.css"), "a { margin: 0; }\n");
      const badRes = scanTarget(badDir);
      assert.deepEqual(badRes.invalidTokenFiles.map((x) => x.path).sort(), ["brand.tokens.json", "src/theme-tokens.json"]);
      assert.equal(badRes.coverageStatus, "incomplete");
      const tokSelf = fileURLToPath(import.meta.url);
      const badCli = spawnSync(process.execPath, [tokSelf, badDir, "--json"], { encoding: "utf8" });
      assert.equal(badCli.status, 3, "invalid token JSON must exit 3");
      assert.equal(JSON.parse(badCli.stdout).target, ".", "A6: no absolute target in tokens JSON");
      assert.equal(spawnSync(process.execPath, [tokSelf, badDir, "--fail-on", "all"], { encoding: "utf8" }).status, 2);
    }

    // Less and PostCSS files are scanned (Less through its SCSS projection): Less variable definitions are
    // definitions, values built from `@name` are tokenized, and drift keeps its line and column.
    {
      const lessDir = join(scratch, "less-dialect");
      mkdirSync(lessDir, { recursive: true });
      writeFileSync(join(lessDir, "tokens.less"), "// tokens\n@color-primary: #1d4ed8;\n@danger: darken(#b91c1c, 5%);\n@gap: 8px;\n@map: { accent: #123456; }\n");
      writeFileSync(
        join(lessDir, "button.less"),
        [
          "@import (reference) \"./tokens.less\";",
          ".mixin(@c; @w: 2px) when (iscolor(@c)) { border: @w solid @c; }",
          ".btn {",
          "  .mixin(@color-primary; 4px) !important;",
          "  color: fade(@color-primary, 50%);",
          "  padding: (@gap / 2);",
          "  width: ~\"calc(100% - @{gap})\";",
          "  background: #9a3412;",
          "}",
          "",
        ].join("\n")
      );
      writeFileSync(join(lessDir, "card.pcss"), ".card {\n  & .title { color: #0f0f0f; }\n}\n");
      const lessRes = scanTarget(lessDir);
      assert.equal(lessRes.filesScanned.uiAndStyle, 3, "Less and PostCSS files are scanned");
      const colorHits = lessRes.ciFindings.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").map((f) => `${f.file}:${f.line}`);
      assert.deepEqual(colorHits.sort(), ["button.less:8", "card.pcss:2"], `Less drift only, on its line: ${JSON.stringify(colorHits)}`);
      assert.ok(
        !lessRes.ciFindings.active.some((f) => f.file === "tokens.less" || (f.file === "button.less" && f.line !== 8)),
        `no finding on Less definitions or variable-built values: ${JSON.stringify(lessRes.ciFindings.active.map((f) => [f.file, f.line, f.ruleId]))}`
      );
    }

    // 2. Broken / circular DTCG detection
    const broken = validateDtcgTokens({
      a: { $value: "{b}" },
      b: { $value: "{a}" },
      c: { $type: "color", $value: "{missing.token}" },
    });
    assert.ok(broken.blockingIssues.some((i) => i.type === "circular_reference"), "Must detect circular ref");
    assert.ok(broken.blockingIssues.some((i) => i.type === "unresolved_reference"), "Must detect unresolved ref");

    // 3. Light/Dark DTCG parity + token-level WCAG & APCA contrast
    const themed = analyzeDtcgModesAndContrast({
      light: {
        surface: { default: { $type: "color", $value: "#ffffff" } },
        text: {
          primary: { $type: "color", $value: "#111827" },
          muted: { $type: "color", $value: "#a3a3a3" },
        },
      },
      dark: {
        surface: { default: { $type: "color", $value: "#0b0f19" } },
        text: { primary: { $type: "color", $value: "#f8fafc" } },
      },
    });
    assert.equal(themed.parity.hasModes, true);
    assert.deepEqual(themed.parity.missingInDark, ["text.muted"]);
    assert.ok(themed.contrast.pairsEvaluated >= 3);
    assert.equal(themed.contrast.wcagFailures, 1, "Must fail #a3a3a3 on #ffffff");

    // 4. Scoped CSS + Tailwind drift (excludes --tw-*, max-width/font-size, minified public/assets)
    const appDir = join(scratch, "app");
    mkdirSync(join(appDir, "public/assets"), { recursive: true });
    writeFileSync(join(appDir, "public/assets/app.min.css"), ".x{color:#111;padding:13px;}");
    writeFileSync(
      join(appDir, "styles.css"),
      `:root { --brand: #1d4ed8; --unused-orphan: #999999; --tw-ring-color: rgba(0,0,0,.5); --radix-open: 1; }
       .btn { color: var(--brand); background: #2563eb; border-color: #2461e8; max-width: 1140px; font-size: 13px; padding: 13px !important; }`
    );
    writeFileSync(
      join(appDir, "Card.tsx"),
      `export const Card = () => <div className="bg-[#ef4444] p-[13px] text-slate-500" style={{ margin: "17px" }} />;`
    );
    const drift = scanTarget(appDir);
    assert.equal(drift.filesScanned.uiAndStyle, 2, "Must skip public/assets/*.min.css");
    assert.equal(drift.drift.orphanCssVariableCount, 1, "Must detect only --unused-orphan, ignoring --tw-* and --radix-*");
    assert.equal(drift.drift.importantOverrides, 1, "Must detect !important");
    assert.equal(drift.drift.hardcodedColorHits, 2, "Must exclude :root and count only non-token colors");
    assert.equal(drift.drift.offGridSpacingHits, 2, "Must count padding: 13px + margin: 17px, NOT max-width/font-size");
    assert.equal(drift.drift.nearDuplicateHexClusters.length, 1, "Must cluster #2563eb and #2461e8");
    assert.equal(drift.drift.tailwind.arbitraryColors, 1);
    assert.equal(drift.drift.tailwind.arbitrarySpacing, 1);
    assert.equal(drift.drift.tailwind.primitiveColors, 1);

    // 5. Tailwind v4 @theme utility consumption, JS var lookup, & Capacitor mobile bundle exclusion
    const twDir = join(scratch, "tw-app");
    mkdirSync(join(twDir, "ios/App/App/public/assets"), { recursive: true });
    mkdirSync(join(twDir, "src"), { recursive: true });
    writeFileSync(join(twDir, "ios/App/App/public/assets/vendor-design.css"), ":root { --mobile-bundle-var: #123456; }");
    writeFileSync(
      join(twDir, "src/theme.css"),
      `@theme inline {
        --color-brand-accent: #1d4ed8;
        --radius-card: 12px;
        --color-unused-orphan: #ef4444;
      }
      :root { --js-consumed: 10px; }`
    );
    writeFileSync(
      join(twDir, "src/App.tsx"),
      `export const App = () => {
        const v = getComputedStyle(document.documentElement).getPropertyValue("--js-consumed");
        return <div data-v={v} className="bg-brand-accent rounded-card" />;
      };`
    );
    const twScan = scanTarget(twDir);
    assert.equal(twScan.filesScanned.uiAndStyle, 2, "Must skip ios/App/App/public/assets mobile bundle");
    assert.equal(twScan.drift.orphanCssVariableCount, 1, "Must detect only --color-unused-orphan");
    assert.deepEqual(twScan.drift.orphanCssVariablesSample, ["--color-unused-orphan"]);

    // 6. Fixture HTML & Server ImageResponse OG exclusion (FB-20261126-007)
    const ogRoot = join(scratch, "og-root");
    mkdirSync(join(ogRoot, "crawler/fixtures"), { recursive: true });
    mkdirSync(join(ogRoot, "app"), { recursive: true });
    writeFileSync(join(ogRoot, "crawler/fixtures/sample.html"), `<div style="color:#ff0000;padding:13px;">snapshot</div>`);
    writeFileSync(
      join(ogRoot, "app/opengraph-image.tsx"),
      `import { ImageResponse } from "next/og";\nexport default function Og() { return new ImageResponse(<div style={{ background: "#0b0f19", padding: "13px" }} />); }`
    );
    writeFileSync(join(ogRoot, "app/page.tsx"), `export default function Page() { return <main className="card" />; }`);
    const ogScan = scanTarget(ogRoot);
    assert.equal(ogScan.filesScanned.uiAndStyle, 2, "Must exclude crawler/fixtures/*.html");
    assert.equal(ogScan.drift.hardcodedColorHits, 0, "Must exclude server ImageResponse OG hex colors");
    assert.equal(ogScan.drift.offGridSpacingHits, 0, "Must exclude server ImageResponse OG padding");
    assert.deepEqual(ogScan.drift.serverImageFiles, ["app/opengraph-image.tsx"]);

    // 7. Monorepo demo skipping + semantic vs palette/scale orphans (FB-20261126-010)
    const monoRoot = join(scratch, "mono-root");
    mkdirSync(join(monoRoot, "demo"), { recursive: true });
    mkdirSync(join(monoRoot, "src"), { recursive: true });
    writeFileSync(join(monoRoot, "demo/prototype.html"), `<div style="color:#ff0000;padding:13px !important;">demo</div>`);
    writeFileSync(join(monoRoot, "src/tokens.css"), `:root { --gray-100: #f3f4f6; --space-400: 16px; --brand-banner-bg: #1d4ed8; }`);
    const monoDefault = scanTarget(monoRoot);
    assert.deepEqual(monoDefault.drift.demoFilesSkipped, ["demo/prototype.html"]);
    assert.equal(monoDefault.drift.hardcodedColorHits, 0, "Default scan must skip demo/ prototypes");
    assert.equal(monoDefault.drift.paletteScaleUnusedCount, 2);
    assert.equal(monoDefault.drift.semanticOrphanCount, 1);
    assert.deepEqual(monoDefault.drift.semanticOrphansSample, ["--brand-banner-bg"]);
    assert.equal(monoDefault.drift.recommendedScope, "src");
    const monoWithDemos = scanTarget(monoRoot, { includeDemos: true });
    assert.ok(monoWithDemos.drift.hardcodedColorHits >= 1, "--include-demos must scan demo/ files");

    // 8. Inline reflex waiver + unused-ignore + SARIF 2.1.0 + GitHub annotation checks (v0.4.0)
    const ciRoot = join(scratch, "ci-root");
    mkdirSync(ciRoot, { recursive: true });
    writeFileSync(
      join(ciRoot, "styles.css"),
      [
        ":root { --brand: #1d4ed8; }",
        "/* dsaf-ignore dsaf/hardcoded-color -- brand gradient fallback for legacy canvas */",
        ".legacy { color: #ff00aa; }",
        "/* dsaf-ignore dsaf/important-override -- stale waiver after cleanup */",
        ".clean { color: var(--brand); }",
      ].join("\n")
    );
    const ciRes = scanTarget(ciRoot, { reportUnusedIgnores: true });
    assert.equal(ciRes.ciFindings.counts.waived, 1, "Concrete reflex waiver must waive hardcoded color");
    assert.equal(ciRes.ciFindings.counts.unusedIgnores, 1, "Must detect stale dsaf-ignore");
    assert.ok(ciRes.ciFindings.active.some((f) => f.ruleId === "dsaf/unused-ignore"), "Must emit unused-ignore finding");
    const sarifDoc = formatSarif(ciRes.ciFindings.active, { toolVersion: CI_REPORT_VERSION });
    assert.equal(sarifDoc.version, "2.1.0");
    assert.match(formatGithubAnnotations(ciRes.ciFindings.active), /^::warning .*dsaf\/unused-ignore/m);

    // 7. Exclude _audit/ and storybook-static/ (no DTCG double-count) + resolve @theme animate/ease + prefixed breakpoint scale vars
    const cleanRoot = join(scratch, "clean-ds");
    mkdirSync(join(cleanRoot, "tokens"), { recursive: true });
    mkdirSync(join(cleanRoot, "storybook-static/tokens"), { recursive: true });
    mkdirSync(join(cleanRoot, "_audit"), { recursive: true });
    mkdirSync(join(cleanRoot, "src"), { recursive: true });
    const dtcgSample = JSON.stringify({ color: { brand: { $type: "color", $value: "#1d4ed8" } } });
    writeFileSync(join(cleanRoot, "tokens/tokens.dtcg.json"), dtcgSample);
    writeFileSync(join(cleanRoot, "storybook-static/tokens/tokens.dtcg.json"), dtcgSample);
    writeFileSync(join(cleanRoot, "_audit/probe.html"), `<div style="color:#ff00aa;padding:13px;">probe</div>`);
    writeFileSync(join(cleanRoot, "src/styles.css"), `@theme { --animate-fade-in: fade 200ms; --ds-breakpoint-sm: 640px; }\n.ok { color: #1d4ed8; }\n`);
    writeFileSync(join(cleanRoot, "src/App.tsx"), `<div className="animate-fade-in" />`);
    const dsScan = scanTarget(cleanRoot);
    assert.equal(dsScan.filesScanned.tokenJson, 1, "Must exclude storybook-static DTCG duplicate");
    assert.equal(dsScan.dtcg.tokenCount, 1);
    assert.equal(dsScan.drift.offGridSpacingHits, 0, "Must exclude _audit verification HTML");
    assert.ok(!dsScan.drift.semanticOrphansSample.includes("--animate-fade-in"), "Must resolve @theme --animate-* utility classes");
    assert.ok(!dsScan.drift.semanticOrphansSample.includes("--ds-breakpoint-sm"), "Must treat prefixed breakpoint vars as scale tokens");

    // 8. Inline <svg> colors & theme swatch table separation vs inline style={}
    const svgSwatchDir = join(scratch, "svg-swatch");
    mkdirSync(svgSwatchDir, { recursive: true });
    writeFileSync(
      join(svgSwatchDir, "Swatches.tsx"),
      [
        `const THEME_SWATCHES = ["#FFFDF8", "#45210E", "#F4BA17"];`,
        `export function Logo() {`,
        `  return (`,
        `    <div>`,
        `      <svg viewBox="0 0 24 24"><path d="M0 0" fill="#F4BA17" stroke="#45210E" /></svg>`,
        `      <span style={{ color: "#e11d48" }}>Alert</span>`,
        `    </div>`,
        `  );`,
        `}`,
      ].join("\n")
    );
    const svgScan = scanTarget(svgSwatchDir);
    assert.equal(svgScan.drift.svgPaletteHits, 2, "Must count <svg> color literals separately");
    assert.equal(svgScan.drift.swatchPaletteHits, 3, "Must count swatch table literals separately");
    assert.equal(svgScan.drift.hardcodedColorHits, 1, "Must still enforce inline style={} hardcoded hexes");
    assert.equal(svgScan.ciFindings.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 1);

    // Monorepo tokens/color.json + tokens/foundations.json discovery
    const monoTokDir = join(scratch, "mono-tokens/packages/design/tokens");
    mkdirSync(monoTokDir, { recursive: true });
    writeFileSync(join(monoTokDir, "color.json"), JSON.stringify({ light: { bg: { $type: "color", $value: "#F7F8FA" } }, dark: { bg: { $type: "color", $value: "#0A111D" } } }));
    writeFileSync(join(monoTokDir, "meta.json"), JSON.stringify({ title: "ignore non-dtcg" }));
    const monoTokScan = scanTarget(join(scratch, "mono-tokens"));
    assert.equal(monoTokScan.dtcg.tokenCount, 2, "Must discover DTCG tokens inside packages/*/tokens/color.json");

    // Round 1 regressions: >12 contrast pair failures, self-contrast, non-sRGB oklch object, `description` key name,
    // CSS ID #feed / decimal 0.5px / rgba(var(--...)) false positives, hover:bg-[#ef4444], [data-theme="dark"] .card, nested swatches
    const regDir = join(scratch, "reg-dir");
    mkdirSync(join(regDir, "tokens/semantic"), { recursive: true });
    const manyBg = {};
    for (let i = 1; i <= 6; i++) manyBg[`bg${i}`] = { $type: "color", $value: "#ffffff" };
    writeFileSync(
      join(regDir, "tokens/semantic/color.json"),
      JSON.stringify({
        light: {
          surface: manyBg,
          card: { text: { $type: "color", $value: "#111827" } },
          text: {
            description: { $type: "color", $value: "#111827" },
            primary: { $type: "color", $value: "#111827" },
            secondary: { $type: "color", $value: "#222222" },
            bad: { $type: "color", $value: "#cccccc" },
            oklchText: { $type: "color", $value: { colorSpace: "oklch", components: [0.2, 0.02, 250] } },
          },
          bgOklch: { surface: { $type: "color", $value: { colorSpace: "oklch", components: [0.98, 0.01, 250] } } },
        },
        dark: {
          surface: manyBg,
          card: { text: { $type: "color", $value: "#f8fafc" } },
          text: {
            description: { $type: "color", $value: "#f8fafc" },
            primary: { $type: "color", $value: "#f8fafc" },
            secondary: { $type: "color", $value: "#e5e7eb" },
            bad: { $type: "color", $value: "#111111" },
          },
        },
      })
    );
    writeFileSync(
      join(regDir, "view.css"),
      [
        ":root { --brand-rgb: 29, 78, 216; --ink: #111827; }",
        "#feed { display: grid; }",
        ".ok { color: rgba(var(--brand-rgb), 0.5); padding: 0.5px; }",
        ".btn--primary:hover { color: var(--ink); }",
        `[data-theme="dark"] .card { color: #ff00aa !important; }`,
      ].join("\n")
    );
    writeFileSync(
      join(regDir, "Comp.tsx"),
      [
        `const BRAND_PALETTE = { light: { bg: "#ffffff" }, dark: { bg: "#0a111d" } };`,
        `export const Comp = () => <a href="#facade" style="margin: 0; font-size: 13px;" className="hover:bg-[#ef4444] bg-slate-950" />;`,
      ].join("\n")
    );
    const regScan = scanTarget(regDir);
    assert.ok(regScan.dtcg.tokenCount >= 22, "Must count nested semantic DTCG tokens incl. `description`");
    assert.equal(regScan.ciFindings.counts.floor, regScan.dtcgModes.contrast.wcagFailures, "Must emit Floor findings for ALL failing DTCG pairs even past pair #12");
    assert.ok(!regScan.dtcgModes.contrast.failingPairs.some((p) => p.fg === "light.card.text" && p.bg === "light.card.text"), "Must never pair token against itself");
    assert.equal(regScan.drift.hardcodedColorHits, 1, "Only [data-theme=dark] .card #ff00aa should be hardcoded color drift (not #feed, #facade, rgba(var), swatch, or hover:bg-[#ef4444])");
    assert.equal(regScan.drift.importantOverrides, 1, "Must detect [data-theme=dark] .card !important");
    assert.equal(regScan.drift.offGridSpacingHits, 0, "Decimal 0.5px and inline font-size: 13px after margin: 0 must NOT trigger offGridSpacingHits");
    assert.equal(regScan.drift.orphanCssVariableCount, 0, "BEM selector .btn--primary:hover must NOT register --primary as orphan CSS variable");
    assert.equal(regScan.drift.tailwind.arbitraryColors, 1, "Must catch hover:bg-[#ef4444]");
    assert.equal(regScan.drift.tailwind.primitiveColors, 1, "Must catch bg-slate-950");

    // Round 2 regressions: waivable semantic-orphan-var, multiline leading newline line numbers, <style> in .html + url(#id),
    // nested DTCG group named `value`, `"none"` sRGB channel, --scope same-name nested subdir SARIF URI
    const r2Dir = join(scratch, "r2-tokens");
    mkdirSync(join(r2Dir, "app/app"), { recursive: true });
    writeFileSync(
      join(r2Dir, "app/app/page.html"),
      [
        "<style>",
        "#feed { display: grid; }",
        ".icon { clip-path: url(#fade); }",
        ".card { padding-top: 13px; border-radius: 7px; }",
        "</style>",
        `<div style="padding-left: 11px;">`,
        `<div className="\nbg-[#ef4444]\np-[15px]\n" />`,
        `</div>`,
      ].join("\n")
    );
    writeFileSync(
      join(r2Dir, "app/app/tokens.css"),
      [
        "/* dsaf-ignore dsaf/semantic-orphan-var -- public theme hook consumed by host shell */",
        ":root { --host-hook-color: #1d4ed8; }",
      ].join("\n")
    );
    const r2Scan = scanTarget(r2Dir, { scope: "app", reportUnusedIgnores: true });
    assert.equal(r2Scan.drift.hardcodedColorHits, 0, "HTML <style> #feed selector and url(#fade) must NOT trigger hardcodedColorHits");
    assert.equal(r2Scan.drift.offGridSpacingHits, 3, "Must detect padding-top: 13px, border-radius: 7px in <style> + padding-left: 11px in style attr");
    assert.equal(r2Scan.ciFindings.counts.unusedIgnores, 0, "dsaf-ignore dsaf/semantic-orphan-var must waive cleanly without unused-ignore");
    assert.ok(!r2Scan.ciFindings.active.some((f) => f.ruleId === "dsaf/semantic-orphan-var"));
    const twBgFinding = r2Scan.ciFindings.active.find((f) => f.ruleId === "dsaf/tailwind-arbitrary" && f.message.includes("bg-[#ef4444]"));
    assert.equal(twBgFinding?.line, 8, "Tailwind class after leading newline must report exact line 8");

    const valGroup = validateDtcgTokens({
      metric: {
        value: { positive: { $type: "color", $value: "#16a34a" } },
        label: { $type: "color", $value: "#111827" },
      },
    });
    assert.equal(valGroup.tokenCount, 2, "Nested group named `value` must not be swallowed as legacy leaf");
    const noneColor = analyzeDtcgModesAndContrast({
      light: {
        surface: { default: { $type: "color", $value: "#ffffff" } },
        text: { primary: { $type: "color", $value: { colorSpace: "srgb", components: [0.05, "none", 0.05] } } },
      },
      dark: {
        surface: { default: { $type: "color", $value: "#0b0f19" } },
        text: { primary: { $type: "color", $value: "#f8fafc" } },
      },
    });
    assert.equal(noneColor.contrast.wcagFailures, 0, 'DTCG "none" color component must resolve cleanly without NaN');

    // Round 3 regressions: translucent 4/8 hex & DTCG alpha<1, broken JSON pointer prefix, nested $value.$ref,
    // &--primary modifier, quoted {/; in selector header, url("#fade") & href={"#facade"}
    const r3Tok = analyzeDtcgModesAndContrast({
      light: {
        surface: {
          default: { $type: "color", $value: "#ffffff" },
          scrim4: { $type: "color", $value: "#0004" },
          scrim8: { $type: "color", $value: "#00000014" },
          overlay: { $type: "color", $value: { colorSpace: "srgb", components: [0, 0, 0], alpha: 0.08 } },
        },
        text: { primary: { $type: "color", $value: "#111827" } },
      },
    });
    assert.equal(r3Tok.contrast.wcagFailures, 0, "Translucent hex/sRGB overlays must not fail text contrast");
    const r3BrokenPtr = validateDtcgTokens({
      primitive: { blue: { $type: "color", $value: "#1d4ed8" } },
      broken: { $ref: "#/primitive/blue/nonexistent" },
    });
    assert.equal(r3BrokenPtr.blockingIssues.length, 1, "Broken JSON pointer suffix must trigger unresolved_reference");
    const r3NestedRef = validateDtcgTokens({
      primitive: { blue: { $type: "color", $value: "#1d4ed8" } },
      nested: { $value: { $ref: "#/primitive/blue" } },
    });
    assert.equal(r3NestedRef.blockingIssues.length, 0);
    assert.equal(r3NestedRef.aliasCount, 1, "Nested $value.$ref must count toward aliasCount");
    assert.equal(r3NestedRef.missingTypeIssues.length, 0, "Nested $value.$ref must inherit resolved $type");

    const r3Dir = join(scratch, "r3-tokens");
    mkdirSync(join(r3Dir, "src"), { recursive: true });
    mkdirSync(join(r3Dir, "dsaf-audit-output"), { recursive: true });
    writeFileSync(join(r3Dir, "dsaf-audit-output/ignore.css"), ".x { color: #ff00aa; }\n");
    writeFileSync(
      join(r3Dir, "src/styles.scss"),
      [
        '.btn { &--primary:hover { color: #ff00aa; padding: 13px; } }',
        '.icon { clip-path: url("#fade"); filter: url(\'#beef\'); }',
        '.quoted-brace { background: #123456 url("icon-{1}.png"); }',
        '#feed[data-x="a;b"] { color: var(--ink); }',
      ].join("\n")
    );
    writeFileSync(
      join(r3Dir, "src/Link.tsx"),
      `<><a href="/#facade">A</a><a href={"#facade"}>B</a></>\n`
    );
    const r3Scan = scanTarget(r3Dir);
    assert.equal(r3Scan.drift.hardcodedColorHits, 2, "Must detect #ff00aa in &--primary and #123456 with url({), ignoring url(#fade), #feed[data-x=a;b], href=#facade, and dsaf-audit-output");
    assert.equal(r3Scan.drift.orphanCssVariableCount, 0, "&--primary must not register --primary as orphan CSS var");

    // Round 4 regressions: dark.text.light mode priority, @theme static + quoted braces, url("/icons/#fade"), multiline style attr
    const r4Modes = analyzeDtcgModesAndContrast({
      light: {
        surface: { default: { $type: "color", $value: "#ffffff" } },
        text: { light: { $type: "color", $value: "#374151" } },
      },
      dark: {
        surface: { default: { $type: "color", $value: "#0b0f19" } },
        text: { light: { $type: "color", $value: "#d1d5db" } },
      },
    });
    assert.equal(r4Modes.parity.missingInDark.length, 0, "dark.text.light must classify as dark mode");
    assert.equal(r4Modes.contrast.wcagFailures, 0, "dark.text.light must pair against dark surface");

    const r4Dir = join(scratch, "r4-tokens");
    mkdirSync(join(r4Dir, "src"), { recursive: true });
    writeFileSync(
      join(r4Dir, "src/theme.css"),
      [
        '@theme static {',
        '  --open-quote: "{";',
        '  --shadow-card: 0 2px 8px rgba(0, 0, 0, 0.12);',
        '  --color-brand: #1d4ed8;',
        '}',
        '.icon { background: url("/icons/#fade"); }',
      ].join("\n")
    );
    writeFileSync(
      join(r4Dir, "src/Panel.html"),
      `<div class="bg-brand shadow-card" style="padding-top: 13px;\n  border-radius: 7px;">Hi</div>\n`
    );
    const r4Scan = scanTarget(r4Dir);
    assert.equal(r4Scan.drift.hardcodedColorHits, 0, "@theme static with quoted '{' and url('/icons/#fade') must yield 0 hardcodedColorHits");
    assert.equal(r4Scan.drift.offGridSpacingHits, 2, "Multiline HTML style= must catch both 13px and 7px off-grid spacing");

    // Round 5 regressions: multi-file light.json + dark.json, on-<role> inverted foreground pairing, auth-token.json exclusion,
    // Tailwind !/negative spacing & @theme usage, SCSS $padding exclusion, multiline CSS custom properties
    const r5Modes = analyzeDtcgModesAndContrast({
      light: {
        surface: { default: { $type: "color", $value: "#ffffff" } },
        brand: { primary: { $type: "color", $value: "#1d4ed8" } },
        text: { "on-primary": { $type: "color", $value: "#ffffff" } },
      },
      dark: {
        surface: { default: { $type: "color", $value: "#0b0f19" } },
        brand: { primary: { $type: "color", $value: "#93c5fd" } },
        text: { "on-primary": { $type: "color", $value: "#0b0f19" } },
      },
    });
    assert.equal(r5Modes.contrast.wcagFailures, 0, "on-primary must pair with primary, not neutral surface");

    const r5Dir = join(scratch, "r5-tokens");
    mkdirSync(join(r5Dir, "tokens"), { recursive: true });
    mkdirSync(join(r5Dir, "config"), { recursive: true });
    mkdirSync(join(r5Dir, "src"), { recursive: true });
    writeFileSync(
      join(r5Dir, "tokens/light.json"),
      JSON.stringify({
        surface: { default: { $type: "color", $value: "#ffffff" } },
        text: { primary: { $type: "color", $value: "#111827" } },
      })
    );
    writeFileSync(
      join(r5Dir, "tokens/dark.json"),
      JSON.stringify({
        surface: { default: { $type: "color", $value: "#0b0f19" } },
        text: { primary: { $type: "color", $value: "#f8fafc" } },
      })
    );
    writeFileSync(join(r5Dir, "config/oauth-token.json"), JSON.stringify({ access: { value: "{env.SECRET}" } }));
    writeFileSync(
      join(r5Dir, "src/comp.scss"),
      [
        "@theme { --color-brand-accent: #1d4ed8; }",
        ".card {",
        "  $padding: 13px;",
        "  --card-shadow:",
        "    0 2px 8px #111111;",
        "  box-shadow: var(--card-shadow);",
        "}",
      ].join("\n")
    );
    writeFileSync(
      join(r5Dir, "src/App.tsx"),
      `<div className="!bg-[#ef4444] !p-[13px] !text-slate-500 !bg-brand-accent -mt-[13px]" />\n`
    );
    const r5Scan = scanTarget(r5Dir);
    assert.equal(r5Scan.dtcgModes.parity.hasModes, true, "Split light.json + dark.json must establish light/dark parity");
    assert.equal(r5Scan.dtcgModes.contrast.wcagFailures, 0, "Split light.json + dark.json must not cross-pair modes");
    assert.equal(r5Scan.ciFindings.counts.floor, 0, "Auth/OAuth token JSON must not emit unresolved DTCG ref");
    assert.equal(r5Scan.drift.hardcodedColorHits, 0, "Multiline custom property #111111 and [!#...] TW must not emit CSS hardcodedColorHits");
    assert.equal(r5Scan.drift.offGridSpacingHits, 0, "SCSS $padding: 13px must not emit offGridSpacingHits");
    assert.equal(r5Scan.drift.tailwind.arbitraryColors, 1);
    assert.equal(r5Scan.drift.tailwind.arbitrarySpacing, 2);
    assert.equal(r5Scan.drift.tailwind.primitiveColors, 1);
    assert.equal(r5Scan.drift.orphanCssVariableCount, 0, "!bg-brand-accent must credit @theme --color-brand-accent");

    // Round 6 regressions: $extensions.mode alias resolution, symmetric inverse pairing, on-brand-primary, split light.json text.light,
    // single-file dark-app/ path guard, JS --retries ternary not registering orphan or erasing hex
    const r6ExtModes = analyzeDtcgModesAndContrast({
      surface: {
        base: { $type: "color", $value: "#ffffff", $extensions: { mode: { light: "#ffffff", dark: "#0b0f19" } } },
        card: { $type: "color", $value: "{surface.base}" },
        inverse: { $type: "color", $value: "#111827", $extensions: { mode: { light: "#111827", dark: "#ffffff" } } },
      },
      brand: {
        primary: { $type: "color", $value: "#1d4ed8", $extensions: { mode: { light: "#1d4ed8", dark: "#93c5fd" } } },
      },
      text: {
        primary: { $type: "color", $value: "#111827", $extensions: { mode: { light: "#111827", dark: "#f8fafc" } } },
        "on-surface": { $type: "color", $value: "#111827", $extensions: { mode: { light: "#111827", dark: "#f8fafc" } } },
        "on-brand-primary": { $type: "color", $value: "#ffffff", $extensions: { mode: { light: "#ffffff", dark: "#0b0f19" } } },
      },
      "text-bad": {
        "on-brand-primary": { $type: "color", $value: "#93c5fd", $extensions: { mode: { light: "#93c5fd", dark: "#1d4ed8" } } },
      },
    });
    assert.ok(r6ExtModes.contrast.failingPairs.some((p) => p.fg === "text-bad.on-brand-primary"), "Hyphenated on-brand-primary must evaluate contrast");
    assert.ok(
      !r6ExtModes.contrast.failingPairs.some((p) => p.bg === "surface.inverse" && (p.fg === "text.primary" || p.fg === "text.on-surface")),
      "Non-inverse text/on-surface must not pair against surface.inverse"
    );
    const r6CardAlias = analyzeDtcgModesAndContrast({
      surface: {
        default: { $type: "color", $value: "#ffffff", $extensions: { mode: { light: "#ffffff", dark: "#0b0f19" } } },
        card: { $type: "color", $value: "#ffffff", $extensions: { mode: { light: "{surface.default}", dark: "{surface.default}" } } },
      },
      text: { primary: { $type: "color", $value: "#111827", $extensions: { mode: { light: "#111827", dark: "#f8fafc" } } } },
    });
    assert.equal(r6CardAlias.contrast.wcagFailures, 0, "$extensions.mode aliases must resolve using active mode");

    const r6SplitDir = join(scratch, "r6-split/tokens");
    mkdirSync(r6SplitDir, { recursive: true });
    writeFileSync(
      join(r6SplitDir, "light.json"),
      JSON.stringify({ surface: { default: { $type: "color", $value: "#ffffff" } }, text: { light: { $type: "color", $value: "#374151" } } })
    );
    writeFileSync(
      join(r6SplitDir, "dark.json"),
      JSON.stringify({ surface: { default: { $type: "color", $value: "#0b0f19" } }, text: { light: { $type: "color", $value: "#d1d5db" } } })
    );
    const r6SplitScan = scanTarget(join(scratch, "r6-split"));
    assert.equal(r6SplitScan.dtcgModes.parity.hasModes, true);
    assert.equal(r6SplitScan.dtcgModes.contrast.wcagFailures, 0, "Split light.json/dark.json leaf text.light must prefix cleanly without collision");

    const darkAppDir = join(scratch, "dark-app");
    mkdirSync(darkAppDir, { recursive: true });
    const singleFileTok = join(darkAppDir, "tokens.json");
    writeFileSync(
      singleFileTok,
      JSON.stringify({
        light: { surface: { default: { $type: "color", $value: "#ffffff" } }, text: { primary: { $type: "color", $value: "#111827" } } },
        dark: { surface: { default: { $type: "color", $value: "#0b0f19" } }, text: { primary: { $type: "color", $value: "#f8fafc" } } },
      })
    );
    const singleDarkScan = scanTarget(singleFileTok);
    assert.equal(singleDarkScan.dtcgModes.parity.missingInLight.length, 0, "Ancestor dir named dark-app must not alter single-file mode detection");

    const r6JsScss = join(scratch, "r6-js-scss");
    mkdirSync(r6JsScss, { recursive: true });
    writeFileSync(
      join(r6JsScss, "grad.scss"),
      `.grad { background: linear-gradient(#ff00aa, #{$end}); }\n`
    );
    writeFileSync(
      join(r6JsScss, "Retries.tsx"),
      [
        `export const X = ({ flag, retries }: { flag: boolean; retries: number }) => (`,
        `  <span style={{ color: flag ? String(--retries) : "#ff00aa" }} />`,
        `);`,
      ].join("\n")
    );
    const r6JsScssScan = scanTarget(r6JsScss);
    assert.equal(r6JsScssScan.drift.orphanCssVariableCount, 0, "JS --retries decrement must not register CSS custom prop");
    assert.equal(r6JsScssScan.drift.hardcodedColorHits, 2, "SCSS #{...} #ff00aa and JS ternary #ff00aa must both be flagged");

    // Round 7 regressions: $extensions.mode broken/circular refs, missing light fallback + mode-invariant base tokens,
    // on-surface-inverse pairing, nested-paren custom prop, scoped !important, nested quotes in style="...", >50 orphans
    const r7ModeIssue = validateDtcgTokens({
      surface: { default: { $type: "color", $value: "#ffffff" } },
      text: {
        a: { $type: "color", $value: "#111827", $extensions: { mode: { light: "{text.missing}", dark: "{text.b}" } } },
        b: { $type: "color", $value: "#ffffff", $extensions: { mode: { light: "#ffffff", dark: "{text.a}" } } },
      },
    });
    assert.ok(r7ModeIssue.blockingIssues.some((i) => i.type === "unresolved_reference"), "$extensions.mode unresolved ref must fail");
    assert.ok(r7ModeIssue.blockingIssues.some((i) => i.type === "circular_reference"), "$extensions.mode circular ref must fail");

    const r7InvModes = analyzeDtcgModesAndContrast({
      surface: {
        default: { $type: "color", $value: "#ffffff" },
        inverse: { $type: "color", $value: "#111827" },
      },
      text: {
        primary: { $type: "color", $value: "#f8fafc", $extensions: { mode: { dark: "#f1f5f9" } } },
        "on-surface-inverse": { $type: "color", $value: "#ffffff" },
      },
    });
    assert.equal(r7InvModes.parity.missingInLight.length, 0, "Base $value acts as light mode when $extensions.mode omits light");
    assert.ok(r7InvModes.contrast.failingPairs.some((p) => p.fg === "text.primary" && p.mode === "light"), "Invariant surface.default must pair in light mode");
    assert.ok(r7InvModes.contrast.failingPairs.some((p) => p.fg === "text.primary" && p.mode === "dark"), "Invariant surface.default must pair in dark mode");
    assert.ok(
      !r7InvModes.contrast.failingPairs.some((p) => p.fg === "text.on-surface-inverse" && p.bg === "surface.default"),
      "text.on-surface-inverse must skip surface.default and pair with surface.inverse"
    );

    const r7Dir = join(scratch, "r7-tokens-fixes");
    mkdirSync(r7Dir, { recursive: true });
    const fiftyFiveOrphans = Array.from({ length: 55 }, (_, i) => `  --semantic-orphan-${String(i + 1).padStart(2, "0")}: ${i + 1}px;`).join("\n");
    writeFileSync(
      join(r7Dir, "orphans.css"),
      [
        ":root {",
        fiftyFiveOrphans,
        "  --sh: 0 2px color-mix(in srgb, #123456 50%, var(--a, rgb(1,2,3))) !important;",
        "}",
        "/* dsaf-ignore dsaf/semantic-orphan-var -- intentional token kept for downstream consumer */",
        ".card { color: var(--semantic-orphan-55, #000000); }",
      ].join("\n")
    );
    writeFileSync(
      join(r7Dir, "App.tsx"),
      [
        "export function App(important: boolean) {",
        "  if (!important) return <div style=\"font-family: 'Inter', sans-serif; margin: 13px\">hi</div>;",
        "  return <div style={{ color: 'red !important' }}>ok</div>;",
        "}",
      ].join("\n")
    );
    const r7Scan = scanTarget(r7Dir, { reportUnusedIgnores: true });
    assert.equal(r7Scan.drift.importantOverrides, 1, "Only JSX style={{...}} !important must count (not CSS var or JS !important)");
    assert.equal(r7Scan.drift.offGridSpacingHits, 1, "Nested single quote inside HTML style=\"...\" must not hide 13px");
    assert.ok(r7Scan.drift.semanticOrphanCount >= 54);
    assert.equal(
      r7Scan.ciFindings.active.filter((f) => f.ruleId === "dsaf/semantic-orphan-var").length,
      r7Scan.drift.semanticOrphanCount,
      "Must emit all >50 semantic orphan findings without truncation"
    );

    // Round 8 regressions: base.json + dark.json no shadow/missingInLight, cross-mode acyclic swap,
    // camelCase onBrandPrimary/onSurfaceInverse + surface.inverseSurface, non-theme $extensions.mode, nested auth token JSON
    const r8BaseDark = analyzeDtcgModesAndContrast({
      base: {
        surface: { canvas: { $type: "color", $value: "#ffffff" } },
        text: { primary: { $type: "color", $value: "#111827" } },
      },
      dark: {
        base: {
          surface: { canvas: { $type: "color", $value: "#0f172a" } },
          text: { primary: { $type: "color", $value: "#f8fafc" } },
        },
      },
    });
    assert.equal(r8BaseDark.parity.missingInLight.length, 0, "Base tokens overridden in dark must fill light without missingInLight");
    assert.equal(r8BaseDark.parity.missingInDark.length, 0);
    assert.equal(r8BaseDark.contrast.failingPairs.length, 0, "Light #111827 on dark #0f172a must NOT pair cleanly");

    const r8CrossSwap = validateDtcgTokens({
      a: { $type: "color", $value: "#ffffff", $extensions: { mode: { light: "{b}", dark: "#ffffff" } } },
      b: { $type: "color", $value: "#111827", $extensions: { mode: { light: "#111827", dark: "{a}" } } },
    });
    assert.equal(
      r8CrossSwap.blockingIssues.filter((i) => i.type === "circular_reference").length,
      0,
      "Acyclic cross-mode token swap must not report circular_reference"
    );

    const r8Camel = analyzeDtcgModesAndContrast({
      brand: { primary: { $type: "color", $value: "#1d4ed8" } },
      surface: {
        default: { $type: "color", $value: "#ffffff" },
        inverseSurface: { $type: "color", $value: "#0f172a" },
      },
      text: {
        onBrandPrimary: { $type: "color", $value: "#ffffff" },
        onSurfaceInverse: { $type: "color", $value: "#ffffff" },
      },
    });
    assert.ok(
      r8Camel.contrast.samplePairs.some((p) => p.fg === "text.onBrandPrimary" && p.bg === "brand.primary"),
      "camelCase onBrandPrimary must match brand.primary"
    );
    assert.ok(
      !r8Camel.contrast.samplePairs.some((p) => p.fg === "text.onSurfaceInverse" && p.bg === "surface.default"),
      "camelCase onSurfaceInverse must not pair with light surface.default"
    );
    assert.ok(
      r8Camel.contrast.samplePairs.some((p) => p.fg === "text.onSurfaceInverse" && p.bg === "surface.inverseSurface"),
      "camelCase onSurfaceInverse must pair with surface.inverseSurface"
    );

    const r8Density = analyzeDtcgModesAndContrast({
      spacing: { gap: { $type: "dimension", $value: "8px", $extensions: { mode: { compact: "4px", comfortable: "12px" } } } },
    });
    assert.equal(r8Density.parity.hasModes, false, "Non-theme density modes must not trigger dark mode parity errors");
    assert.equal(r8Density.parity.missingInDark.length, 0);

    const r8AuthDir = join(scratch, "r8-auth-json");
    mkdirSync(join(r8AuthDir, "config"), { recursive: true });
    mkdirSync(join(r8AuthDir, "tokens"), { recursive: true });
    writeFileSync(join(r8AuthDir, "config/github-access-token.json"), JSON.stringify({ token: "secret" }));
    writeFileSync(join(r8AuthDir, "google-oauth-tokens.json"), JSON.stringify({ token: "secret" }));
    writeFileSync(join(r8AuthDir, "stripe-api-token.json"), JSON.stringify({ token: "secret" }));
    writeFileSync(join(r8AuthDir, "tokens/color-tokens.json"), JSON.stringify({ bg: { $type: "color", $value: "#ffffff" } }));
    const r8AuthScan = scanTarget(r8AuthDir);
    assert.equal(r8AuthScan.filesScanned.tokenJson, 1, "Auth token files with hyphenated prefixes must be excluded");

    // Round 9 regressions (R9-A2-04, R9-A2-05, R9-A2-06, R9-A2-12): light-dark merged filename, on-light/on-dark & border exclusion,
    // Vue :style off-grid spacing, data-style exclusions, auth/tokens.json & tokenizer.json exclusions
    const r9Dir = join(scratch, "r9-tok-dir");
    mkdirSync(join(r9Dir, "tokens"), { recursive: true });
    mkdirSync(join(r9Dir, "auth"), { recursive: true });
    mkdirSync(join(r9Dir, "src"), { recursive: true });
    writeFileSync(
      join(r9Dir, "tokens/light-dark.tokens.json"),
      JSON.stringify({
        primitive: { blue: { $type: "color", $value: "#1d4ed8" }, darkBlue: { $type: "color", $value: "#93c5fd" } },
        light: { brand: { $type: "color", $value: "{primitive.blue}" }, surface: { default: { $type: "color", $value: "#ffffff" } }, text: { primary: { $type: "color", $value: "#111827" } } },
        dark: { brand: { $type: "color", $value: "{primitive.darkBlue}" }, surface: { default: { $type: "color", $value: "#0b0f19" } }, text: { primary: { $type: "color", $value: "#f8fafc" } } },
      })
    );
    writeFileSync(join(r9Dir, "auth/tokens.json"), JSON.stringify({ access: { $value: "{env.SECRET}" } }));
    writeFileSync(join(r9Dir, "tokenizer.json"), JSON.stringify({ model: { vocab: { a: 0 } } }));
    writeFileSync(join(r9Dir, "src/VueSpacing.vue"), `<template><div :style="{ padding: '13px', marginTop: '17px' }" data-style="padding: 13px; color: red !important">Hi</div></template>\n`);
    const r9Scan = scanTarget(r9Dir);
    assert.equal(r9Scan.filesScanned.tokenJson, 1, "Only tokens/light-dark.tokens.json must count; auth/tokens.json and tokenizer.json excluded");
    assert.equal(r9Scan.dtcg.blockingIssues.length, 0, "Shared primitives in light-dark.tokens.json must resolve cleanly");
    assert.equal(r9Scan.dtcgModes.parity.missingInDark.length, 0);
    assert.equal(r9Scan.dtcgModes.contrast.wcagFailures, 0);
    assert.equal(r9Scan.drift.offGridSpacingHits, 2, "Vue :style off-grid spacing must hit 2 while data-style hits 0");
    assert.equal(r9Scan.drift.importantOverrides, 0, "data-style !important must not trigger");

    const r9OnLightDark = analyzeDtcgModesAndContrast({
      light: {
        surface: { default: { $type: "color", $value: "#ffffff" } },
        accent: { primary: { $type: "color", $value: "#1d4ed8" } },
        text: { "on-light": { $type: "color", $value: "#111827" } },
      },
      dark: {
        surface: { default: { $type: "color", $value: "#0b0f19" } },
        accent: { primary: { $type: "color", $value: "#93c5fd" } },
        text: { "on-dark": { $type: "color", $value: "#f8fafc" } },
      },
    });
    assert.equal(r9OnLightDark.contrast.wcagFailures, 0, "on-light/on-dark must not pair with accent colors");

    const r9BorderRole = analyzeDtcgModesAndContrast({
      brand: { primary: { $type: "color", $value: "#1d4ed8" } },
      border: { primary: { $type: "color", $value: "#e2e8f0" } },
      text: { "on-primary": { $type: "color", $value: "#ffffff" } },
    });
    assert.equal(r9BorderRole.contrast.wcagFailures, 0, "text.on-primary must never pair against border.primary");

    // Round 10 regressions (R10-A2-08, R10-A2-13, R10-A2-14, R10-A2-15, R10-A2-17, R10-A2-19):
    // parity-complete light/dark with on-light & on-dark, capitalized $extensions.mode Light/Dark,
    // snake_case text.on_primary, .astro files, nested auth/google/tokens.json exclusion, Vue quoted kebab :style keys
    const r10ParityOnLightDark = analyzeDtcgModesAndContrast({
      light: {
        surface: { default: { $type: "color", $value: "#ffffff" } },
        text: {
          "on-light": { $type: "color", $value: "#111827" },
          "on-dark": { $type: "color", $value: "#f8fafc" },
        },
      },
      dark: {
        surface: { default: { $type: "color", $value: "#0b0f19" } },
        text: {
          "on-light": { $type: "color", $value: "#111827" },
          "on-dark": { $type: "color", $value: "#f8fafc" },
        },
      },
    });
    assert.equal(r10ParityOnLightDark.parity.missingInDark.length, 0);
    assert.equal(r10ParityOnLightDark.contrast.wcagFailures, 0, "on-light/on-dark in parity-complete themed set must respect mode polarity");

    const r10CapExt = analyzeDtcgModesAndContrast({
      surface: { default: { $type: "color", $value: "#ffffff", $extensions: { mode: { Light: "#ffffff", Dark: "#0b0f19" } } } },
      text: { primary: { $type: "color", $value: "#111827", $extensions: { mode: { Light: "#111827", Dark: "#111827" } } } },
    });
    assert.equal(r10CapExt.parity.hasModes, true, "Capitalized Light/Dark $extensions.mode must be detected");
    assert.equal(r10CapExt.contrast.wcagFailures, 1, "Failing capitalized Dark contrast pair must be caught");

    const r10SnakeRole = analyzeDtcgModesAndContrast({
      surface: { default: { $type: "color", $value: "#ffffff" } },
      brand: { primary: { $type: "color", $value: "#1d4ed8" } },
      text: { on_primary: { $type: "color", $value: "#ffffff" } },
    });
    assert.equal(r10SnakeRole.contrast.wcagFailures, 0, "Snake_case text.on_primary must pair with brand.primary, not surface.default");

    const r10Dir = join(scratch, "r10-tok-dir");
    mkdirSync(join(r10Dir, "auth/google"), { recursive: true });
    mkdirSync(join(r10Dir, "src/components"), { recursive: true });
    writeFileSync(join(r10Dir, "auth/google/tokens.json"), JSON.stringify({ access: { $type: "color", $value: "#ff00aa" } }));
    writeFileSync(join(r10Dir, "src/components/Card.astro"), "<style>.box { color: #ff00aa; }</style>\n<div class='p-4'>Hi</div>\n");
    writeFileSync(
      join(r10Dir, "src/components/VueQuoted.vue"),
      `<template><div :style="{ 'padding-top': '13px', 'border-radius': '7px', 'margin': '17px' }">Hi</div></template>\n`
    );
    const r10Scan = scanTarget(r10Dir);
    assert.equal(r10Scan.filesScanned.tokenJson, 0, "Nested auth/google/tokens.json must be excluded");
    assert.equal(r10Scan.filesScanned.uiAndStyle, 2, "Both .astro and .vue files must be scanned");
    assert.equal(r10Scan.drift.hardcodedColorHits, 1, ".astro <style> hex must be detected");
    assert.equal(r10Scan.drift.offGridSpacingHits, 3, "Vue quoted kebab :style keys must flag all 3 off-grid px values");

    // Round 11 regressions (R11-A2-06, R11-A2-07, R11-A2-14, R11-A2-15, R11-A2-22):
    const r11DtcgDir = join(scratch, "r11-dtcg");
    mkdirSync(join(r11DtcgDir, "tokens"), { recursive: true });
    writeFileSync(
      join(r11DtcgDir, "tokens/tokens.json"),
      JSON.stringify({
        font: { weight: { light: { $type: "fontWeight", $value: 300 }, bold: { $type: "fontWeight", $value: 700 } } },
        color: { "surface-default": { $type: "color", $value: "#ffffff" }, "text-primary": { $type: "color", $value: "#ffffff" } },
      })
    );
    const r11Res = scanTarget(r11DtcgDir);
    assert.equal(r11Res.dtcgModes.parity.hasModes, false, "font.weight.light must not trigger false light/dark mode parity");
    assert.equal(r11Res.dtcgModes.contrast.wcagFailures, 1, "Kebab-case color.text-primary on color.surface-default must detect 1:1 Floor contrast failure");
    assert.equal(
      analyzeDtcgModesAndContrast({
        color: {
          primary: { $type: "color", $value: "#ffffff" },
          onprimary: { $type: "color", $value: "#ffffff" },
        },
      }).contrast.wcagFailures,
      1,
      "Collapsed color.onprimary on color.primary must detect 1:1 Floor contrast failure"
    );

    const r11CycleDir = join(scratch, "r11-cycle");
    mkdirSync(join(r11CycleDir, "tokens"), { recursive: true });
    writeFileSync(
      join(r11CycleDir, "tokens/cycle.json"),
      JSON.stringify({
        a: { $type: "color", $value: "#ffffff", $extensions: { mode: { Dark: "{b}" } } },
        b: { $type: "color", $value: "#000000", $extensions: { mode: { dark: "{a}" } } },
      })
    );
    const r11CycleRes = scanTarget(r11CycleDir);
    assert.equal(
      r11CycleRes.dtcg.blockingIssues.some((i) => i.type === "circular_reference"),
      true,
      "Mixed-case Dark/dark $extensions.mode cycle must be caught"
    );

    const r11UiDir = join(scratch, "r11-ui");
    mkdirSync(join(r11UiDir, "src"), { recursive: true });
    writeFileSync(
      join(r11UiDir, "src/App.css"),
      ".card { color: oklch(calc(0.55 + 0.1) 0.18 var(--brand-hue)); padding: var(--space-13px); border-top-left-radius: 7px; }\n"
    );
    writeFileSync(
      join(r11UiDir, "src/Comp.tsx"),
      [
        'export const Comp = ({ ok }: { ok: boolean }) => <div style={{ padding: ok ? "13px" : "17px" }} />;',
        "export const StyledBox = styled.div`padding: 13px;`;",
      ].join("\n") + "\n"
    );
    writeFileSync(
      join(r11UiDir, "src/View.svelte"),
      `<div style="padding: {compact ? '13px' : '17px'}" style:margin="11px">Hi</div>\n`
    );
    const r11UiRes = scanTarget(r11UiDir);
    assert.equal(r11UiRes.drift.hardcodedColorHits, 0, "Nested calc() inside oklch(... var(--brand-hue)) must stay tokenized");
    assert.equal(r11UiRes.drift.offGridSpacingHits, 7, "Off-grid px must ignore --space-13px and catch border-top-left-radius, ternary JSX, styled.div, and Svelte style/style:");

    // Round 12 regressions (R12-A2-07, R12-A2-08, R12-A2-15..18):
    const bigSurfaces = {};
    for (let si = 1; si <= 8; si++) bigSurfaces[`s${si}`] = { $type: "color", $value: "#ffffff" };
    const bigTexts = {};
    for (let ti = 1; ti <= 5; ti++) bigTexts[`t${ti}`] = { $type: "color", $value: "#111827" };
    bigTexts.broken = { $type: "color", $value: "#cccccc" };
    const r12BigContrast = analyzeDtcgModesAndContrast({ surface: bigSurfaces, text: bigTexts });
    assert.equal(r12BigContrast.contrast.pairsEvaluated, 48, "Must evaluate > 36 contrast pairs without truncating");
    assert.equal(r12BigContrast.contrast.wcagFailures, 8, "Must catch all 8 failing pairs past pair #36");

    assert.equal(
      analyzeDtcgModesAndContrast({
        surface: { default: { $type: "color", $value: "#ffffff" }, dark: { $type: "color", $value: "#0b0f19" } },
        text: {
          primary: { $type: "color", $value: "#111827" },
          "on-dark": { $type: "color", $value: "#ffffff" },
          border: { $type: "color", $value: "#cbd5e1" },
          icon: { $type: "color", $value: "#94a3b8" },
        },
      }).contrast.wcagFailures,
      0,
      "Non-text text.border/text.icon and single-theme surface.dark + text.on-dark must produce 0 false contrast failures"
    );

    const r12UiDir = join(scratch, "r12-ui");
    mkdirSync(join(r12UiDir, "src"), { recursive: true });
    writeFileSync(
      join(r12UiDir, "src/Box.tsx"),
      [
        "const Box = styled.div`padding: 16px`;",
        "const Heading = styled.h1`font-size: 13px`;",
        '<div className="border-b-[#ff00aa] divide-[#123456] shadow-[#112233] caret-[#445566] -mt-gutter divide-divider" />',
      ].join("\n") + "\n"
    );
    writeFileSync(join(r12UiDir, "src/theme.css"), "@theme { --spacing-gutter: 12px; --color-divider: #e2e8f0; }\n");
    writeFileSync(join(r12UiDir, "src/V.vue"), "<template><div :style=\"{ color: flag ? --retries : '#ff00aa' }\" /></template>\n");
    writeFileSync(join(r12UiDir, "src/S.svelte"), '<div style:--brand="#1d4ed8" style="color: var(--brand)">Hi</div>\n');
    symlinkSync(join(r12UiDir, "src/nonexistent.css"), join(r12UiDir, "src/broken.css"));
    const r12Scan = scanTarget(r12UiDir);
    assert.equal(r12Scan.drift.offGridSpacingHits, 0, "Single-line styled.div closing backtick must not bleed font-size: 13px into padding:");
    assert.equal(r12Scan.drift.tailwind.arbitraryColors, 4, "Must count border-b, divide, shadow, caret arbitrary colors");
    assert.equal(r12Scan.drift.hardcodedColorHits, 1, "Must count Vue :style #ff00aa and skip Svelte style:--brand");
    assert.equal(r12Scan.drift.orphanCssVariableCount, 0, "Must consume --spacing-gutter via -mt-gutter and --color-divider via divide-divider, and ignore Vue --retries");

    // Round 13 regressions (R13-A2-06, R13-A2-15, R13-A2-16, R13-A2-21):
    assert.equal(
      analyzeDtcgModesAndContrast({
        primitive: {
          ink: { 50: { $type: "color", $value: "#f8fafc" }, 900: { $type: "color", $value: "#0f172a" } },
          surface: { 50: { $type: "color", $value: "#ffffff" }, 900: { $type: "color", $value: "#0b0f19" } },
        },
        light: {
          surface: { default: { $type: "color", $value: "{primitive.surface.50}" } },
          text: { primary: { $type: "color", $value: "{primitive.ink.900}" } },
        },
        dark: {
          surface: { default: { $type: "color", $value: "{primitive.surface.900}" } },
          text: { primary: { $type: "color", $value: "{primitive.ink.50}" } },
        },
      }).contrast.wcagFailures,
      0,
      "2-tier primitive + semantic light/dark DTCG tokens must have 0 contrast failures"
    );
    assert.equal(
      analyzeDtcgModesAndContrast({
        color: {
          primary: { $type: "color", $value: "#1d4ed8" },
          primaryContainer: { $type: "color", $value: "#dbeafe" },
          onPrimary: { $type: "color", $value: "#ffffff" },
          onPrimaryContainer: { $type: "color", $value: "#1e3a8a" },
        },
      }).contrast.wcagFailures,
      0,
      "onPrimary must not cross-pair against primaryContainer"
    );

    const r13TokDir = join(scratch, "r13-tok");
    mkdirSync(join(r13TokDir, "src"), { recursive: true });
    writeFileSync(join(r13TokDir, "src/tokens.css"), ":root { --brand-surface: #ffffff; --brand-ink: #111827; }\n");
    writeFileSync(join(r13TokDir, "src/esc.css"), ".before\\:content-\\[\\'\\*\\'\\] { color: #ff00aa; }\n.btn { color: var(--brand-ink); }\n");
    writeFileSync(
      join(r13TokDir, "src/Card.tsx"),
      [
        'export const Card = () => <div className="bg-(--brand-surface) text-(color:--brand-ink)" />;',
        'export const Dot = ({ onSelect }: { onSelect: () => void }) => <circle cx="12" cy="12" r="6" onClick={() => onSelect()} fill="#F4BA17" />;',
      ].join("\n") + "\n"
    );
    const r13TokScan = scanTarget(r13TokDir);
    assert.equal(r13TokScan.drift.hardcodedColorHits, 1, "Escaped selector quote must not hide #ff00aa while <circle onClick={() => ...}> masks SVG fill");
    assert.equal(r13TokScan.drift.svgPaletteHits, 1, "Standalone SVG <circle> with arrow fn onClick must count as svgPaletteHits");
    assert.equal(r13TokScan.drift.orphanCssVariableCount, 0, "Tailwind v4 bg-(--var) and text-(color:--var) must count as usedVars");
    assert.equal(r13TokScan.drift.colorTokenRefs, 3, "Tailwind v4 var utilities must increment colorTokenRefs alongside var()");

    // Round 14 regressions (R14-A2-13, R14-A2-15, R14-A2-16, R14-A2-18):
    const r14SubRoleAnalysis = analyzeDtcgModesAndContrast({
      color: {
        primaryLight: { $type: "color", $value: "#1d4ed8" },
        primaryLightSubtle: { $type: "color", $value: "#eff6ff" },
        onPrimaryLight: { $type: "color", $value: "#ffffff" },
      },
    });
    assert.equal(r14SubRoleAnalysis.contrast.wcagFailures, 0, "Adjacent camelCase sub-roles (primaryLightSubtle vs onPrimaryLight) must not cross-pair");

    const r14TokDir = join(scratch, "r14-tokens");
    mkdirSync(r14TokDir, { recursive: true });
    writeFileSync(
      join(r14TokDir, "styles.css"),
      ':root { --drawer-offset: 24px; }\n.tip::after { content: "--mode: dark"; }\n'
    );
    writeFileSync(
      join(r14TokDir, "Drawer.tsx"),
      [
        'export const Drawer = ({ compact }: { compact: boolean }) => (',
        '  <div',
        '    className="-mt-(--drawer-offset) -translate-x-(--drawer-offset)"',
        '    style={{',
        '      padding: compact',
        '        ? "13px"',
        '        : "17px",',
        '    }}',
        '  />',
        ');',
      ].join("\n") + "\n"
    );
    const r14TokScan = scanTarget(r14TokDir);
    assert.equal(r14TokScan.drift.orphanCssVariableCount, 0, 'Quoted "--mode: dark" must not become an orphan and negative -mt-(--drawer-offset) must resolve usedVars');
    assert.equal(r14TokScan.drift.colorTokenRefs >= 2, true, "Negative Tailwind v4 var utilities must count in colorTokenRefs");
    assert.equal(r14TokScan.drift.offGridSpacingHits, 2, "Multiline ternary JSX style spacing must flag both 13px and 17px");

    // Round 15 regressions (R15-A2-08, R15-A2-09, R15-A2-12):
    const r15BaseDarkDir = join(scratch, "r15-dtcg-split/tokens");
    mkdirSync(r15BaseDarkDir, { recursive: true });
    writeFileSync(
      join(r15BaseDarkDir, "base.json"),
      JSON.stringify({
        surface: { default: { $type: "color", $value: "#ffffff" }, card: { $type: "color", $value: "{surface.default}" } },
        text: { primary: { $type: "color", $value: "#111827" } },
      })
    );
    writeFileSync(
      join(r15BaseDarkDir, "dark.json"),
      JSON.stringify({
        surface: { default: { $type: "color", $value: "#0b0f19" } },
        text: { primary: { $type: "color", $value: "#f8fafc" } },
      })
    );
    const r15SplitScan = scanTarget(join(scratch, "r15-dtcg-split"));
    assert.equal(r15SplitScan.dtcgModes.contrast.wcagFailures, 0, "Dark mode alias surface.card -> {surface.default} must resolve dark.surface.default override");

    const r15SingleTheme = analyzeDtcgModesAndContrast({
      color: {
        primary: { light: { $type: "color", $value: "#93c5fd" }, dark: { $type: "color", $value: "#1e3a8a" } },
        surface: { default: { $type: "color", $value: "#ffffff" }, dark: { $type: "color", $value: "#0b0f19" } },
        text: { primary: { $type: "color", $value: "#111827" }, onDark: { $type: "color", $value: "#ffffff" } },
      },
    });
    assert.equal(r15SingleTheme.parity.hasModes, false, "Single-theme color.primary.light/dark shade pair must not force hasModes");
    assert.equal(r15SingleTheme.contrast.wcagFailures, 0, "Single-theme palette with surface.dark and onDark must have 0 WCAG contrast failures");

    const r15CssDir = join(scratch, "r15-css");
    mkdirSync(r15CssDir, { recursive: true });
    writeFileSync(
      join(r15CssDir, "styles.css"),
      [
        ":root { --card-variant: elevated; --shadow-md: 0 4px 12px var(--shadow-c); --shadow-c: var(--ink); --ink: #111827; }",
        "@supports ( --brand-primary: #ff00aa ) {",
        "  .card { color: #123456 !important; padding:\n    13px 17px; margin: 8px\n    11px; }",
        "}",
        "@container style(--card-variant: elevated) {",
        "  .card { box-shadow: var(--shadow-md); color: var(--ink); }",
        "}",
      ].join("\n") + "\n"
    );
    writeFileSync(
      join(r15CssDir, "Card.tsx"),
      'export const Card = ({ gap }: { gap: string }) => <div style={{ padding: gap === "13px" ? "16px" : "8px" }} />;\n'
    );
    const r15CssScan = scanTarget(r15CssDir);
    assert.equal(r15CssScan.drift.hardcodedColorHits, 1, "@supports ( --brand-primary: #ff00aa ) must preserve #123456 !important inside block");
    assert.equal(r15CssScan.drift.importantOverrides, 1);
    assert.equal(r15CssScan.drift.semanticOrphanCount, 0, "@container style(--card-variant: elevated) must count --card-variant as used");
    assert.equal(r15CssScan.drift.offGridSpacingHits, 3, "Multiline CSS spacing must catch 13px, 17px, and 11px while excluding gap === '13px' comparison");

    // Round 16 regressions (R16-A2-01, R16-A2-08, R16-A2-09, R16-A2-12, R16-A2-15, R16-A2-16, R16-A2-18):
    const r16Dir = join(scratch, "r16-tokens");
    mkdirSync(join(r16Dir, "tokens"), { recursive: true });
    writeFileSync(
      join(r16Dir, "tokens/base.json"),
      JSON.stringify({
        surface: { default: { $type: "color", $value: "#ffffff" }, card: { $type: "color", $value: "{surface.default}" } },
        text: { primary: { $type: "color", $value: "#111827" }, "on-light": { $type: "color", $value: "#111827" }, "on-dark": { $type: "color", $value: "#f8fafc" } },
      })
    );
    writeFileSync(
      join(r16Dir, "tokens/dark.json"),
      JSON.stringify({
        surface: { default: { $type: "color", $value: "#0b0f19" } },
        text: { primary: { $type: "color", $value: "#f8fafc" } },
      })
    );
    assert.equal(scanTarget(r16Dir).dtcgModes.contrast.wcagFailures, 0, "Split base+dark alias surface.card must not mark isInvariant: true");

    assert.equal(
      analyzeDtcgModesAndContrast({
        color: {
          surface: { $type: "color", $value: "#ffffff" },
          card: { $type: "color", $value: "#0f172a" },
          onSurface: { $type: "color", $value: "#111827" },
          onCard: { $type: "color", $value: "#ffffff" },
        },
      }).contrast.wcagFailures,
      0,
      "onCard/onSurface must pair with card/surface rather than cross-pairing"
    );
    assert.equal(
      analyzeDtcgModesAndContrast({
        color: { UISurface: { $type: "color", $value: "#ffffff" }, UIText: { $type: "color", $value: "#ffffff" } },
      }).contrast.wcagFailures,
      1,
      "Acronym PascalCase tokens (UISurface / UIText) must pair and catch #fff on #fff fail"
    );

    const r16DriftDir = join(scratch, "r16-drift");
    mkdirSync(r16DriftDir, { recursive: true });
    writeFileSync(
      join(r16DriftDir, "Chart.tsx"),
      [
        "export function Chart() {",
        "  return (",
        "    <div>",
        '      <svg ref={chartRef} className="w-full h-64" />',
        '      <div className="bg-[#ef4444] p-[13px]" style={{ color: "#ff00aa", padding: "13px", margin: "17px !important" }}>Drift!</div>',
        '      <svg viewBox="0 0 24 24"><path d="M0 0" /></svg>',
        "    </div>",
        "  );",
        "}",
      ].join("\n") + "\n"
    );
    writeFileSync(join(r16DriftDir, "Imp.svelte"), '<div style:padding|important="13px" style="padding: {gap === \'13px\' ? \'16px\' : \'8px\'}">Hi</div>\n');
    writeFileSync(
      join(r16DriftDir, "Supports.css"),
      [
        "@supports (--brand-bg: rgb(255, 0, 0)) { .card { color: var(--brand); } }",
        "@container style(--theme-bg: oklch(0.5 0.2 250)) { .card { color: var(--brand); } }",
        "@supports (color: oklch(0.5 0.2 250)) { .card { color: var(--brand); } }",
        "@supports (--brand-primary: #ff00aa !important) { .card { color: var(--brand); } }",
        '@property --brand-glow { syntax: "<color>"; inherits: false; initial-value: #1d4ed8; }',
      ].join("\n") + "\n"
    );
    writeFileSync(
      join(r16DriftDir, "JsxFalsePos.tsx"),
      [
        'export const C = ({ gap }: { gap: string }) => <div style={{ padding: `${gap === "13px" ? "16px" : "8px"}` }} />;',
        'export const R = ({ active }: { active: boolean }) => <div style={{ "--ring": active ? "rgba(29, 78, 216, 0.5)" : "rgba(0, 0, 0, 0.1)" }} />;',
        "const G = createGlobalStyle`\n  #feed { display: grid; }\n  #cafe { margin: 0; }\n`;",
      ].join("\n") + "\n"
    );
    const r16DriftScan = scanTarget(r16DriftDir);
    assert.equal(r16DriftScan.drift.hardcodedColorHits, 1, "Only Chart.tsx #ff00aa should be flagged; @supports/@property/custom-prop ternary/createGlobalStyle #id must be exempt");
    assert.equal(r16DriftScan.drift.offGridSpacingHits, 3, "Chart.tsx (13px, 17px) + Imp.svelte style:padding|important (13px), excluding gap === '13px'");
    assert.equal(r16DriftScan.drift.svgPaletteHits, 0);
    assert.equal(r16DriftScan.drift.tailwind.arbitraryColors, 1);
    assert.equal(r16DriftScan.drift.tailwind.arbitrarySpacing, 1);

    // Round 17 regressions (T1-T7 & R17-A4-01 OKLCH/component scoping):
    const r17SplitDir = join(scratch, "r17-split");
    mkdirSync(r17SplitDir, { recursive: true });
    writeFileSync(
      join(r17SplitDir, "base.tokens.json"),
      JSON.stringify({ surface: { card: { $type: "color", $value: "{surface.default}" } } })
    );
    writeFileSync(
      join(r17SplitDir, "light.tokens.json"),
      JSON.stringify({
        surface: { default: { $type: "color", $value: "#ffffff" } },
        text: { primary: { $type: "color", $value: "#111111" } },
      })
    );
    writeFileSync(
      join(r17SplitDir, "dark.tokens.json"),
      JSON.stringify({
        surface: { default: { $type: "color", $value: "#111111" } },
        text: { primary: { $type: "color", $value: "#ffffff" } },
      })
    );
    const r17SplitScan = scanTarget(r17SplitDir);
    assert.deepEqual(r17SplitScan.dtcg.blockingIssues, [], "T1: split light/dark refs from base must not be unresolved");

    assert.equal(
      analyzeDtcgModesAndContrast({
        surface: {
          default: { $type: "color", $value: "#ffffff", $extensions: { mode: { light: "#ffffff", dark: "#111111" } } },
          dark: { $type: "color", $value: "#111111", $extensions: { mode: { light: "#111111", dark: "#050505" } } },
        },
        text: {
          primary: { $type: "color", $value: "#111111", $extensions: { mode: { light: "#111111", dark: "#ffffff" } } },
        },
      }).contrast.wcagFailures,
      0,
      "T2: static surface.dark must be skipped under $extensions.mode light"
    );

    assert.equal(
      analyzeDtcgModesAndContrast({
        bg: { default: { $type: "color", $value: "#ffffff" }, primary: { $type: "color", $value: "#2563eb" } },
        surface: { default: { $type: "color", $value: "#ffffff" }, brand: { $type: "color", $value: "#2563eb" } },
        text: {
          default: { $type: "color", $value: "#111111" },
          onPrimary: { $type: "color", $value: "#ffffff" },
          onSurface: { $type: "color", $value: "#111111" },
          onSurfaceBrand: { $type: "color", $value: "#ffffff" },
        },
      }).contrast.wcagFailures,
      0,
      "T3: generic text.default / onSurface must skip surfaces covered by dedicated onPrimary / onSurfaceBrand"
    );

    assert.equal(
      analyzeDtcgModesAndContrast({
        color: {
          semantic: {
            surfacePage: { $type: "color", $value: "#ffffff" },
            textDefault: { $type: "color", $value: "oklch(0.18 0.02 255)" },
            actionPrimary: { $type: "color", $value: "oklch(0.55 0.19 255)" },
          },
          component: {
            button: {
              bg: { $type: "color", $value: "{color.semantic.actionPrimary}" },
              ink: { $type: "color", $value: "#ffffff" },
            },
          },
        },
      }).contrast.wcagFailures,
      0,
      "R17-A4-01: OKLCH colors & component-scoped tokens must pass contrast without cross-pairing"
    );

    const r17DriftDir = join(scratch, "r17-drift");
    mkdirSync(r17DriftDir, { recursive: true });
    writeFileSync(
      join(r17DriftDir, "Spaces.css"),
      ".a { color: lch(52% 40 20); background: hwb(194 0% 0%); border-color: color(display-p3 1 0.5 0); }\n"
    );
    writeFileSync(
      join(r17DriftDir, "Mixin.tsx"),
      'const Box = styled.div`${borderMixin("#ff00aa")}\n&:hover { color: var(--fg); }`;\n'
    );
    writeFileSync(
      join(r17DriftDir, "FalsePosSpacing.tsx"),
      'export const C = () => <div title="margin: 13px" data-style={{ padding: "13px" }}><p>padding: 17px;</p></div>;\n'
    );
    writeFileSync(
      join(r17DriftDir, "MultiLineSpacing.tsx"),
      'export const D = ({ compact }: any) => <div style={{ padding: compact ?\n  "13px" :\n  "17px", margin: compact &&\n  "13px" }} />;\n'
    );
    writeFileSync(
      join(r17DriftDir, "StyledSpacing.tsx"),
      'const S = styled.div`padding: ${gap === "13px" ? "16px" : "8px"};`;\n'
    );
    writeFileSync(
      join(r17DriftDir, "SvelteSpacing.svelte"),
      `<div style:padding="{gap === '13px' ? '16px' : '8px'}" />\n`
    );
    const r17DriftScan = scanTarget(r17DriftDir);
    assert.equal(r17DriftScan.drift.hardcodedColorHits, 4, "T4 + T5: lch/hwb/color(display-p3) + styled interpolation #ff00aa must all count");
    assert.equal(r17DriftScan.drift.offGridSpacingHits, 3, "T6 + T7: multiline trailing-op style={{...}} catches 3 off-grid hits while ignoring non-style attrs/text & comparison operands");

    // Round 18 regressions (R18-A2-01, R18-A2-08, R18-A2-10, R18-A2-11, R18-A2-12, R18-A2-13):
    const r18TokDir = join(scratch, "r18-tok-dir");
    mkdirSync(r18TokDir, { recursive: true });
    writeFileSync(
      join(r18TokDir, "ReDoSAndFps.tsx"),
      [
        `export const A = () => <p>Choose color(${"a".repeat(60)}</p>;`,
        `export const B = ({ theme, x }: any) => <div style={{ padding: /"/.test(x) ? "13px" : "16px", margin: "17px" }}>{theme.color("primary")} Choose color(s)</div>;`,
        `const S1 = styled.div<Props>({ padding: "13px" });`,
        `const S2 = styled.div.attrs(() => ({}))({ padding: "13px" });`,
        `const S3 = styled.div\`\n  \${({ x }: any) => /"/.test(x) ? "color: var(--a);" : ""}\n  #feed { display: grid; }\n\`;`,
      ].join("\n")
    );
    writeFileSync(
      join(r18TokDir, "NestedAndContent.css"),
      '.tip::after { content: "#ff00aa rgb(255, 0, 0) !important"; }\n.x { color: oklch(calc(min(0.6, 0.5)) 0.2 250); }\n'
    );
    writeFileSync(
      join(r18TokDir, "RegSvelte.svelte"),
      `<div style="color: {/'/.test(x) ? 'red' : 'blue'}; padding: 13px;" />\n`
    );
    const t0Ms = Date.now();
    const r18Scan = scanTarget(r18TokDir);
    assert.ok(Date.now() - t0Ms < 2000, "Linear balanced-paren color scanner must not suffer ReDoS");
    assert.equal(r18Scan.drift.hardcodedColorHits, 1, "Only nested oklch(calc(min(...))) should trigger hardcoded color; prose/JS color() and CSS content strings must not");
    assert.equal(r18Scan.drift.importantOverrides, 0, "CSS content !important must not trigger importantOverrides");
    assert.equal(r18Scan.drift.offGridSpacingHits, 5, "Regex quote skips + generics + .attrs() + Svelte style regex must catch all 5 off-grid hits");

    assert.equal(
      validateDtcgTokens({
        light: { bg: { $type: "color", $value: "{onlydark.bg}" } },
        dark: { onlydark: { bg: { $type: "color", $value: "#000000" } } },
      }).blockingIssues.length,
      1,
      "light.* ref to dark-only key must be flagged as unresolved_reference"
    );
    assert.equal(
      analyzeDtcgModesAndContrast({
        color: {
          component: {
            button: {
              primary: { bg: { $type: "color", $value: "#1d4ed8" }, text: { $type: "color", $value: "#ffffff" } },
              secondary: { bg: { $type: "color", $value: "#ffffff" }, text: { $type: "color", $value: "#111827" } },
            },
          },
        },
      }).contrast.wcagFailures,
      0,
      "Component variants button.primary vs button.secondary must not cross-pair"
    );
    assert.equal(
      analyzeDtcgModesAndContrast({
        color: {
          semantic: { surfacePage: { $type: "color", $value: "#ffffff" }, textDefault: { $type: "color", $value: "#111827" } },
          component: { card: { bg: { $type: "color", $value: "#0f172a" }, title: { $type: "color", $value: "#f8fafc" } } },
        },
      }).contrast.wcagFailures,
      0,
      "Component foreground card.title pairs with dark card.bg and excludes semantic textDefault"
    );

    // Round 19 regressions (R19-A2-02,11,12,15):
    assert.equal(
      analyzeDtcgModesAndContrast({
        color: {
          semantic: { surface: { page: { $type: "color", $value: "#ffffff" } }, text: { default: { $type: "color", $value: "#111827" } } },
          component: { button: { bg: { default: { $type: "color", $value: "#1d4ed8" } }, text: { default: { $type: "color", $value: "#ffffff" } } } },
        },
      }).contrast.wcagFailures,
      0,
      "R19 #2: multi-level component.button.bg.default / text.default must isolate by component slug"
    );
    assert.equal(
      validateDtcgTokens({
        color: {
          light: { bg: { $type: "color", $value: "{color.onlydark.bg}" } },
          dark: { onlydark: { bg: { $type: "color", $value: "#000000" } } },
        },
      }).blockingIssues.length,
      1,
      "R19 #15: mid-path light ref to dark-only token must fail validation"
    );
    const r19TokDir = join(scratch, "r19-tokens-reg");
    mkdirSync(r19TokDir, { recursive: true });
    writeFileSync(
      join(r19TokDir, "RegexAndContent.tsx"),
      [
        'export const A = () => <div style={{ padding: /"/.test(x) && gap === "13px" ? "16px" : "8px" }} />;',
        'export const B = () => <div style={{ margin: /"/.test(x) ? "a == b" : "13px" }} />;',
        'export const C = () => <div style={{ "--x": /"/.test(x) ? "a" : "b", color: "#ff00aa", padding: "13px" }} />;',
        'export const D = () => <circle cx="12" cy="12" onClick={() => /"/.test(x)} fill="#F4BA17" />;',
        'const E = styled.div`&::after { content: "#ff00aa rgb(255, 0, 0)"; }`;',
        'const F = styled.div({ "&::after": { content: "\'padding: 13px\'" } });',
      ].join("\n")
    );
    writeFileSync(
      join(r19TokDir, "HtmlRx.svelte"),
      '<div style="padding: {/\'/.test(x) && gap === \'13px\' ? \'16px\' : \'8px\'}" />\n'
    );
    const r19Scan = scanTarget(r19TokDir);
    assert.equal(r19Scan.drift.hardcodedColorHits, 1, "R19 #11/#12: only real color: #ff00aa (not SVG /\"/ or styled content string) must count");
    assert.equal(r19Scan.drift.offGridSpacingHits, 2, "R19 #11/#12: only B (13px) and C (13px) must count (no /\"/ FP or content string FP)");

    // Round 20 regressions (R20-A2-H6, R20-A2-H7, R20-A2-M11, R20-A2-M12, R20-A2-L14):
    const r20TokDir = join(scratch, "r20-tok");
    mkdirSync(r20TokDir, { recursive: true });
    writeFileSync(
      join(r20TokDir, "Cmp.tsx"),
      [
        'const E = styled.div`&::after { content: "${x ? "#ff00aa" : "var(--a)"}"; }`;',
        'const G = styled.div`&::after { content: "x ${y ? \'a"b\' : \'c\'}"; color: #112233; }`;',
        'const B = styled.div`--custom: #ff00aa !important; color: var(--custom);`;',
        'export const Str = () => <div title=\'Use "--x": val\' style={{ color: "#778899", padding: "13px" }} />;',
      ].join("\n")
    );
    const r20Scan = scanTarget(r20TokDir);
    assert.equal(r20Scan.drift.hardcodedColorHits, 2, "R20: #112233 and #778899 must count; interpolated content & styled --custom must not");
    assert.equal(r20Scan.drift.offGridSpacingHits, 1, "R20: 13px after title=\"--x\" must count");
    assert.equal(r20Scan.drift.importantOverrides, 0, "R20: styled --custom: !important must not count");
    assert.equal(r20Scan.drift.semanticOrphanCount, 0, "R20: quoted '--x': inside JSX title must not create orphan var");

    const r20TextFieldRes = analyzeDtcgModesAndContrast({
      color: {
        semantic: { surface: { dark: { $type: "color", $value: "#0f172a" } } },
        component: {
          textField: {
            bg: { $type: "color", $value: "#ffffff" },
            text: { $type: "color", $value: "#111827" },
          },
        },
      },
    });
    assert.equal(r20TextFieldRes.contrast.wcagFailures, 0, "R20 M11: component slug textField.bg must not be treated as foreground");

    const r20MultiDotContrast = analyzeDtcgModesAndContrast({
      tokens: {
        semantic: {
          light: { surface: { $type: "color", $value: "#ffffff" }, ink: { $type: "color", $value: "#111827" } },
          dark: { surface: { $type: "color", $value: "#0f172a" }, ink: { $type: "color", $value: "#f8fafc" } },
        },
      },
      card: {
        surface: { $type: "color", $value: "{tokens.semantic.surface}" },
        text: { $type: "color", $value: "{tokens.semantic.ink}" },
      },
    });
    assert.equal(r20MultiDotContrast.contrast.pairsEvaluated >= 2, true, "R20 M12: multi-dot mode resolution must resolve light/dark card pair");
    assert.equal(r20MultiDotContrast.contrast.wcagFailures, 0);

    const r20LeafShade = validateDtcgTokens({
      light: { color: { primary: { light: { $type: "color", $value: "#93c5fd" } } } },
      dark: { color: { primary: { light: { $type: "color", $value: "#60a5fa" } } } },
      card: { bg: { $type: "color", $value: "{color.primary.light}" } },
    });
    assert.equal(r20LeafShade.blockingIssues.length, 0, "R20 M12: split leaf shade .light must resolve light/dark.color.primary.light");

    // Round 21 regressions (R21-A2-M2, R21-A2-M4, R21-A2-M5, R21-A2-L2..L4):
    const r21OrphanDir = join(scratch, "r21-orphan");
    mkdirSync(r21OrphanDir, { recursive: true });
    writeFileSync(
      join(r21OrphanDir, "R21Orphan.tsx"),
      [
        'const fn = () => `"--fake-var": "#ff00aa !important"`;',
        'const q = gql<User>`\n  "--gql-var": "#112233"\n`;',
        'export const P = () => <p>CSS var syntax "--fake-orphan": #ff00aa;</p>;',
      ].join("\n")
    );
    const r21OrphanScan = scanTarget(r21OrphanDir);
    assert.equal(r21OrphanScan.drift.semanticOrphanCount, 0, "R21 M2/L4: arrow fn, gql<User>, and JSX prose must not register orphan vars");

    const r21Dir = join(scratch, "r21-tok");
    mkdirSync(r21Dir, { recursive: true });
    writeFileSync(
      join(r21Dir, "R21Space.tsx"),
      [
        'const S1 = styled.div`padding: ${"13px"};`;',
        'const S2 = styled.div`margin: ${v || "17px"};`;',
      ].join("\n")
    );
    writeFileSync(
      join(r21Dir, "R21.svelte"),
      `<div style="--x: {active ? '#ff00aa !important' : '#112233'}; color: var(--x);" />\n`
    );
    const r21Scan = scanTarget(r21Dir);
    assert.equal(r21Scan.drift.offGridSpacingHits, 2, "R21 M4: short styled expressions must preserve offGridSpacingHits");
    assert.equal(r21Scan.drift.hardcodedColorHits, 0, "R21 M5: Svelte style --x: {...} must stay blanked");
    assert.equal(r21Scan.drift.importantOverrides, 0, "R21 M5: Svelte style --x: {...} must not leak !important");

    const r21DarkCycle = validateDtcgTokens({
      a: { $type: "color", $value: "#ffffff" },
      b: { $type: "color", $value: "#ffffff" },
      dark: { a: { $type: "color", $value: "{b}" }, b: { $type: "color", $value: "{a}" } },
    });
    assert.equal(r21DarkCycle.blockingIssues.some((i) => i.type === "circular_reference"), true, "R21 L2: dark cycle must not be masked by unscoped base");

    const r21IconBtn = analyzeDtcgModesAndContrast({
      color: {
        component: {
          iconButton: {
            bg: { $type: "color", $value: "#ffffff" },
            text: { $type: "color", $value: "#ffffff" },
          },
        },
      },
    });
    assert.equal(r21IconBtn.contrast.wcagFailures >= 1, true, "R21 L3: iconButton component slug must not trigger nonFillRe skip");

    // Round 22 regressions (R22-A2-M2, R22-A2-M6, R22-A2-L2):
    const r22SvelteDir = join(scratch, "r22-svelte");
    mkdirSync(r22SvelteDir, { recursive: true });
    writeFileSync(
      join(r22SvelteDir, "R22.svelte"),
      '<div style:--x={fn({ a: 1 }) || "#ff00aa"} style="color: var(--x);" />\n<div style:padding={fn({ a: 1 }) ? "13px" : "8px"} />\n'
    );
    const r22SvScan = scanTarget(r22SvelteDir);
    assert.equal(r22SvScan.drift.semanticOrphanCount, 0, "R22 M6: style:--x={...} with style=\"color: var(--x)\" must match");
    assert.equal(r22SvScan.drift.hardcodedColorHits, 0, "R22 M6: Svelte style:--x={fn({ a: 1 }) || \"#ff00aa\"} must mask nested-brace value");
    assert.equal(r22SvScan.drift.offGridSpacingHits, 1, "R22 M6: Svelte style:padding={fn({ a: 1 }) ? \"13px\" : \"8px\"} must measure nested-brace value");

    const r22ProseDir = join(scratch, "r22-prose");
    mkdirSync(r22ProseDir, { recursive: true });
    writeFileSync(
      join(r22ProseDir, "R22Prose.tsx"),
      'export const P = () => <p>Example, "--fake-a": <span style={{ color: "#ff00aa" }} /></p>;\nexport const Q = () => <p>Syntax; "--fake-b": <span style={{ color: "#112233 !important" }} /></p>;\n'
    );
    const r22ProseScan = scanTarget(r22ProseDir);
    assert.equal(r22ProseScan.drift.semanticOrphanCount, 0, "R22 M2: JSX prose comma/semicolon must not create orphan vars");
    assert.equal(r22ProseScan.drift.importantOverrides, 1, "R22 M2: JSX prose semicolon before '--fake-b' must not swallow real !important");
    assert.equal(r22ProseScan.drift.hardcodedColorHits, 2, "R22 M2: JSX prose comma before '--fake-a' must not suppress #ff00aa or #112233");

    const r22CapCycle = validateDtcgTokens({
      a: { $type: "color", $value: "#ffffff" },
      b: { $type: "color", $value: "#ffffff" },
      Dark: { a: { $value: "{b}" }, b: { $value: "{a}" } },
    });
    assert.equal(
      r22CapCycle.blockingIssues.some((i) => i.type === "circular_reference"),
      true,
      "R22 L2: capitalized Dark mode cycle must not be masked by lowercased prefix lookup"
    );

    const tokSelfPath = fileURLToPath(import.meta.url);
    assert.equal(spawnSync(process.execPath, [tokSelfPath, "--unknown-flag"], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [tokSelfPath, scratch, "--format", "bogus", "--json"], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [tokSelfPath, scratch, "--out", "   "], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [tokSelfPath, scratch, "--sarif", "   "], { encoding: "utf8" }).status, 2);

    // Round 23 regressions (#19, #20, #24, #26, #27, #43)
    const r23ModeContrast = analyzeDtcgModesAndContrast({
      Light: { p1: { $type: "color", $value: "#ffffff" }, p2: { $type: "color", $value: "#111111" } },
      Dark: { p1: { $type: "color", $value: "#ffffff" }, p2: { $type: "color", $value: "#eeeeee" } },
      semantic: { bg: { $type: "color", $value: "{p1}" }, fg: { $type: "color", $value: "{p2}" } },
    });
    assert.equal(r23ModeContrast.contrast.pairsEvaluated >= 2, true);
    assert.equal(r23ModeContrast.contrast.wcagFailures >= 1, true);

    const r23NoiseDir = join(scratch, "r23-noise");
    mkdirSync(join(r23NoiseDir, "src"), { recursive: true });
    writeFileSync(join(r23NoiseDir, "src/auth-vars.tokens.json"), '{"CSRFToken":{"value":"{env.CSRF}"},"accessToken":{"duration":"10s"}}');
    writeFileSync(join(r23NoiseDir, "src/Comp.tsx"), 'export const A = () => <><p>Issue #123 and Order #404 use rgb(255, 0, 0)</p><div style={{ padding: (gap === "13px" ? "16px" : "8px") as string }} /></>;\nconst B = styled.div<{ gap?: string }>`padding: ${(p) => (p.gap === "13px" ? "16px" : "8px")};`;\n');
    writeFileSync(join(r23NoiseDir, "src/a.css"), '.a::before { content: "p-[12px] bg-[#ff00aa]"; }\n');
    const r23NoiseScan = scanTarget(r23NoiseDir);
    assert.equal(r23NoiseScan.dtcg, null);
    assert.equal(r23NoiseScan.drift.offGridSpacingHits, 0);
    assert.equal(r23NoiseScan.drift.tailwind.arbitraryColors, 0);
    assert.equal(r23NoiseScan.drift.tailwind.arbitrarySpacing, 0);
    assert.equal(r23NoiseScan.drift.hardcodedColorHits, 0);

    for (const badTokCli of [
      [r23NoiseDir, "extra"],
      [r23NoiseDir, "--scope", join(scratch, "missing-scope-dir")],
      [r23NoiseDir, "--out", r23NoiseDir],
    ]) {
      assert.equal(spawnSync(process.execPath, [tokSelfPath, ...badTokCli], { encoding: "utf8" }).status, 2);
    }

    // Round 24 regressions (A2-H5 $extensions.modes & translucent fg compositing, A2-M3 doc/prose JS strings)
    const r24AlphaModes = analyzeDtcgModesAndContrast({
      surface: {
        default: {
          $type: "color",
          $value: "#ffffff",
          $extensions: { modes: { light: "#ffffff", dark: "#0b0f19" } },
        },
      },
      text: {
        muted: {
          $type: "color",
          $value: "rgba(17, 24, 39, 0.35)",
          $extensions: { modes: { light: "rgba(17, 24, 39, 0.35)", dark: "rgba(248, 250, 252, 0.35)" } },
        },
      },
    });
    assert.equal(r24AlphaModes.parity.lightCount, 2, "R24 A2-H5: $extensions.modes plural must register light modes");
    assert.equal(r24AlphaModes.parity.darkCount, 2, "R24 A2-H5: $extensions.modes plural must register dark modes");
    assert.equal(r24AlphaModes.contrast.wcagFailures, 2, "R24 A2-H5: low-alpha fg composited over opaque bg must fail WCAG AA in both modes");

    const r24DocDir = join(scratch, "r24-doc");
    mkdirSync(join(r24DocDir, "src"), { recursive: true });
    writeFileSync(
      join(r24DocDir, "src/Docs.tsx"),
      [
        'export const Docs = () => (<><button title={"Example: p-[12px] bg-[#ff00aa]"}>Tip</button><code>{"<div className=\\"p-[12px] bg-[#ff00aa]\\">"}</code><p>p-[12px] bg-[#ff00aa]</p></>);',
        'const guide = \'Avoid style="color: #ff00aa" and bg-[#ff00aa]\';',
        'export const Real = () => <span style={{ color: true ? "x" : "#ff00aa" }} />;',
      ].join("\n") + "\n"
    );
    const r24DocScan = scanTarget(r24DocDir);
    assert.equal(r24DocScan.drift.tailwind.arbitraryColors, 0, "R24 A2-M3: doc/prose bg-[#ff00aa] must not count");
    assert.equal(r24DocScan.drift.tailwind.arbitrarySpacing, 0, "R24 A2-M3: doc/prose p-[12px] must not count");
    assert.equal(r24DocScan.drift.hardcodedColorHits, 1, "R24 A2-M3: only standalone real #ff00aa must count");

    // Round 25 regressions (A2-H5 <style> in string, A2-M3 static doc attrs + prose style=, A4-H1 live leaf symlink, A4-L1 isDirectCliEntry)
    const r25TokDir = join(scratch, "r25-tok");
    mkdirSync(join(r25TokDir, "src"), { recursive: true });
    writeFileSync(
      join(r25TokDir, "src/App.tsx"),
      [
        'const ex = "<style>.a { color: #ff00aa !important; }</style>";',
        'export const P = () => <><img alt="#112233" aria-label="#445566" /><p>style="color: #778899 !important"</p></>;',
      ].join("\n") + "\n"
    );
    const r25TokScan = scanTarget(r25TokDir);
    assert.equal(r25TokScan.drift.hardcodedColorHits, 0, "R25 A2-M3/H5: fake <style> and static doc attrs must produce 0 hardcoded color hits");
    assert.equal(r25TokScan.drift.importantOverrides, 0, "R25 A2-M3: prose style= must produce 0 !important overrides");
    const r25LiveSecret = join(scratch, "tok-secret.json");
    const r25LiveSymOut = join(scratch, "tok-live-sym.json");
    writeFileSync(r25LiveSecret, "{}");
    symlinkSync(r25LiveSecret, r25LiveSymOut);
    assert.equal(spawnSync(process.execPath, [tokSelfPath, r25TokDir, "--out", r25LiveSymOut], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [tokSelfPath, r25TokDir, "--sarif", r25LiveSymOut], { encoding: "utf8" }).status, 2);
    const r25CliSym = join(scratch, "tok-cli-sym.mjs");
    symlinkSync(tokSelfPath, r25CliSym);
    assert.equal(spawnSync(process.execPath, [r25CliSym, "--help"], { encoding: "utf8" }).status, 0);

    // Round 26 regressions (A2-H3 com.figma.mode/{$value}, A2-M10 content-[...], A2-M11 Vue :style '--x', A2-M12 fake <style>/prose spacing, A2-M13 paddingInlineStart)
    const r26Modes = analyzeDtcgModesAndContrast({
      color: {
        bg: { $type: "color", $value: "#ffffff", $extensions: { "com.figma.mode": { light: { $value: "#ffffff" }, dark: { $value: "#111111" } } } },
        text: { $type: "color", $value: "#111111", $extensions: { "com.figma.mode": { light: { $value: "#dddddd" }, dark: { $value: "#f8fafc" } } } },
      },
    });
    assert.equal(r26Modes.parity.hasModes, true);
    assert.equal(r26Modes.contrast.pairsEvaluated, 2);
    assert.equal(r26Modes.contrast.wcagFailures, 1);

    const r26CodeDir = join(scratch, "r26-code");
    mkdirSync(join(r26CodeDir, "src"), { recursive: true });
    writeFileSync(
      join(r26CodeDir, "src/App.tsx"),
      [
        'const ex1 = `<style>:root { --fake-var: 1px; }</style>`;',
        'export const Guide = () => <p>Avoid style="margin: 17px"</p>;',
        'export const Tw = () => <button className="before:content-[\'bg-[#ff00aa]\'] after:content-[\'p-[13px]\']" />;',
        'export const Real = () => <div style={{ paddingInlineStart: "13px" }} />;',
      ].join("\n") + "\n"
    );
    writeFileSync(
      join(r26CodeDir, "src/Card.vue"),
      '<template><div :style="{ \'--x\': \'#ff00aa !important\' }" /></template>\n<style scoped>.card { color: var(--x); }</style>\n'
    );
    const r26CodeScan = scanTarget(r26CodeDir);
    assert.equal(r26CodeScan.drift.definedCssVariables, 1, "R26 A2-M12: fake <style> in string must not define --fake-var");
    assert.equal(r26CodeScan.drift.semanticOrphanCount, 0, "R26 A2-M12: fake <style> in string must not emit semantic orphan var");
    assert.equal(r26CodeScan.drift.offGridSpacingHits, 1, "R26 A2-M12/M13: only real paddingInlineStart 13px counts, not prose margin: 17px");
    assert.equal(r26CodeScan.drift.tailwind.arbitraryColors, 0, "R26 A2-M10: content-['bg-[#ff00aa]'] must not count");
    assert.equal(r26CodeScan.drift.tailwind.arbitrarySpacing, 0, "R26 A2-M10: content-['p-[13px]'] must not count");
    assert.equal(r26CodeScan.drift.hardcodedColorHits, 0, "R26 A2-M11: Vue :style '--x' must not count");
    assert.equal(r26CodeScan.drift.importantOverrides, 0, "R26 A2-M11: Vue :style '--x' !important must not count");

    // Round 27 regressions (A2-H3 CSS-in-JS comments & waivers, A2-H7 non-class Tailwind attrs/comparisons, A2-H8 canonical --scope path)
    const r27Dir = join(scratch, "r27-tokens");
    mkdirSync(join(r27Dir, "src/sub"), { recursive: true });
    writeFileSync(
      join(r27Dir, "src/sub/Box.tsx"),
      [
        "const Box = styled.div`",
        "  /* color: #ff00aa !important; padding: 13px; */",
        "  color: var(--fg);",
        "`;",
        "const Waived = styled.div`",
        "  /* dsaf-ignore dsaf/important-override -- needed to override third-party specificity */",
        "  color: var(--fg) !important;",
        "`;",
        'export const Safe = () => <a href="https://example.com/?q=bg-[#ff00aa]" data-testid="bg-[#ff00aa] p-[13px] bg-red-500">x</a>;',
        'const isDark = theme === "bg-[#111111]";',
      ].join("\n") + "\n"
    );
    const r27Scan = scanTarget(r27Dir);
    assert.equal(r27Scan.drift.hardcodedColorHits, 0, "R27 A2-H3: commented CSS-in-JS hex must not count");
    assert.equal(r27Scan.drift.importantOverrides, 1, "R27 A2-H3: only the un-commented waived CSS-in-JS !important counts in raw drift, not the commented one");
    assert.equal(r27Scan.drift.offGridSpacingHits, 0, "R27 A2-H3: commented CSS-in-JS 13px must not count");
    assert.equal(r27Scan.drift.tailwind.arbitraryColors, 0, "R27 A2-H7: non-class attrs & comparisons must not count");
    assert.equal(r27Scan.drift.tailwind.arbitrarySpacing, 0);
    assert.equal(r27Scan.drift.tailwind.primitiveColors, 0);
    assert.equal(r27Scan.ciFindings.counts.reflex, 0, "R27 A2-H3: CSS-in-JS dsaf-ignore waiver must waive !important cleanly");
    assert.equal(r27Scan.ciFindings.counts.waived, 1);
    const r27ScopeRun = spawnSync(
      process.execPath,
      [fileURLToPath(import.meta.url), r27Dir, "--scope", join(realpathSync(r27Dir), "src/sub"), "--format", "sarif"],
      { encoding: "utf8" }
    );
    assert.equal(r27ScopeRun.status, 0, `R27 A2-H8: canonical --scope path must succeed: ${r27ScopeRun.stderr}`);

    // Round 28 regressions (A2-M1 whitespace --scope trim, A2-M2 --sarif rootDir symlink confinement)
    const r28TokRun = spawnSync(
      process.execPath,
      [fileURLToPath(import.meta.url), r27Dir, "--scope", " src/sub ", "--json"],
      { encoding: "utf8" }
    );
    assert.equal(r28TokRun.status, 0, `R28 A2-M1: trimmed --scope must succeed: ${r28TokRun.stderr}`);
    const r28TokOutDir = join(scratch, "r28-tok-outside");
    mkdirSync(r28TokOutDir, { recursive: true });
    mkdirSync(join(r27Dir, "out"), { recursive: true });
    symlinkSync(r28TokOutDir, join(r27Dir, "out/sym"));
    assert.equal(
      spawnSync(process.execPath, [fileURLToPath(import.meta.url), r27Dir, "--sarif", join(r27Dir, "out/sym/evil.sarif"), "--json"], { encoding: "utf8" }).status,
      2,
      "R28 A2-M2: audit-tokens --sarif must reject symlink dir escape out of target root"
    );
    assert.equal(existsSync(join(r28TokOutDir, "evil.sarif")), false);

    // Round 29 (A2-M7 & A2-H2): Reflex ! important / !IMPORTANT variants and Svelte chained modifiers
    const r29TokDir = join(scratch, "r29-tok-dir");
    mkdirSync(r29TokDir, { recursive: true });
    writeFileSync(join(r29TokDir, "imp.css"), ".a { color: var(--fg) ! important; background: var(--bg) !IMPORTANT; }\n");
    writeFileSync(join(r29TokDir, "Btn.svelte"), '<button on:click|preventDefault|stopPropagation={go} class="p-[13px] text-[#abcdef]" style="padding: 13px; color: #112233">Go</button>\n');
    const r29TokScan = scanTarget(r29TokDir);
    assert.equal(r29TokScan.drift.importantOverrides, 2, "R29 A2-M7: audit-tokens must detect ! important and !IMPORTANT overrides");
    assert.equal(r29TokScan.drift.tailwind.arbitraryColors, 1, "R29 A2-H2: Svelte chained modifiers must still scan Tailwind class");
    assert.equal(r29TokScan.drift.tailwind.arbitrarySpacing, 1);
    assert.equal(r29TokScan.drift.offGridSpacingHits, 1, "R29 A2-H2: Svelte chained modifiers must still scan inline style spacing");
    assert.equal(r29TokScan.drift.hardcodedColorHits, 1);

    // Round 30 (A2-H1 & A2-M2): <svg> string literals and function-body JSX // prose must not hide hardcoded color hits
    const r30TokDir = join(scratch, "r30-tok-dir");
    mkdirSync(r30TokDir, { recursive: true });
    writeFileSync(
      join(r30TokDir, "SvgStr.tsx"),
      'const open = "<svg>";\nexport const C = () => <div style={{ color: "#ff00aa" }} />;\nconst close = "</svg>";\n'
    );
    writeFileSync(
      join(r30TokDir, "FnJsx.tsx"),
      'export function Panel() {\n  return (\n    <div>\n      // Route A\n      <span style={{ color: "#123456" }} />\n    </div>\n  );\n}\n'
    );
    const r30TokScan = scanTarget(r30TokDir);
    assert.equal(r30TokScan.drift.hardcodedColorHits, 2, "R30 A2-H1/M2: both #ff00aa and #123456 must count as hardcoded colors");

    // Round 31 (A2-M10): SCSS #{} interpolation before px spacing must not truncate declaration scan
    const r31TokDir = join(scratch, "r31-tok-dir");
    mkdirSync(r31TokDir, { recursive: true });
    writeFileSync(
      join(r31TokDir, "interp.scss"),
      ".a { padding: #{$gap} 13px; margin: #{$top} #{$right} 15px; }\n"
    );
    const r31TokScan = scanTarget(r31TokDir);
    assert.equal(r31TokScan.drift.offGridSpacingHits, 2, "R31 A2-M10: SCSS #{...} before 13px/15px must not mask off-grid spacing");
    assert.equal(
      r31TokScan.ciFindings.active.filter((f) => f.ruleId === "dsaf/off-grid-spacing").length,
      2,
      "R31 A2-M10: ciFindings must include both 13px and 15px after #{...}"
    );

    // Round 32 (A2-M5): prose, JS doc strings, and fake style:--* inside JSX prose/strings must not count as token usage or definitions
    const r32TokDir = join(scratch, "r32-tok-prose");
    mkdirSync(r32TokDir, { recursive: true });
    writeFileSync(join(r32TokDir, "tokens.css"), ":root { --brand-primary: #112233; }\n");
    writeFileSync(
      join(r32TokDir, "Docs.tsx"),
      [
        'const doc = "Do not use var(--brand-primary) in raw code";',
        'const snippet = "style:--fake-token={x}";',
        'const fakeInline = "style=\\"--prose-inline: #ffffff\\"";',
        'export function Docs() { return <p>Example: var(--brand-primary) and bg-(--brand-primary) and style:--prose-var="red"</p>; }',
      ].join("\n") + "\n"
    );
    const r32TokScan = scanTarget(r32TokDir);
    assert.equal(r32TokScan.drift.usedCssVariables, 0, "R32 A2-M5: prose/doc var(--brand-primary) must not count as used");
    assert.equal(r32TokScan.drift.semanticOrphanCount, 1, "R32 A2-M5: unused --brand-primary must stay orphan, fake style:--* must not register");
    assert.equal(r32TokScan.drift.colorTokenRefs, 0, "R32 A2-M5: prose/doc var() must not inflate colorTokenRefs");
    assert.equal(r32TokScan.drift.definedCssVariables, 1, "R32 A2-M5: only :root --brand-primary counts as defined CSS var");

    // Round 33 (A2-M4 & A2-M7): DTCG $root tokens, display-p3 .hex fallback, and extended Tailwind arbitrary color/sizing/property utilities
    const r33Dtcg = {
      surface: {
        $root: { $type: "color", $value: "#ffffff" },
        subtle: { $type: "color", $value: "{surface.$root}" },
      },
      text: {
        primary: {
          $type: "color",
          $value: { colorSpace: "display-p3", components: [0.07, 0.09, 0.14], hex: "#111827" },
        },
        muted: { $type: "color", $value: "#b3b3b3" },
        refPtr: { $type: "color", $ref: "#/surface/$root/$value" },
      },
    };
    const r33Flat = flattenTokens(r33Dtcg);
    assert.ok(r33Flat.some((t) => t.path === "surface" && t.value === "#ffffff"), "R33 A2-M4: $root token must flatten at group path 'surface'");
    const r33Val = validateDtcgTokens(r33Dtcg);
    assert.deepEqual(r33Val.blockingIssues, [], `R33 A2-M4: {surface.$root} and #/surface/$root/$value must resolve, got ${JSON.stringify(r33Val.blockingIssues)}`);
    const r33Modes = analyzeDtcgModesAndContrast(r33Dtcg);
    assert.ok(r33Modes.contrast.pairsEvaluated >= 2, "R33 A2-M4: display-p3 .hex text.primary and $root surface must produce contrast pairs");
    assert.ok(r33Modes.contrast.failingPairs.some((p) => p.fg === "text.muted"), "R33 A2-M4: #b3b3b3 must fail contrast against #ffffff");
    assert.ok(!r33Modes.contrast.failingPairs.some((p) => p.fg === "text.primary"), "R33 A2-M4: display-p3 .hex #111827 must pass contrast");

    const r33TwDir = join(scratch, "r33-tw-arb");
    mkdirSync(r33TwDir, { recursive: true });
    writeFileSync(
      join(r33TwDir, "Card.tsx"),
      '<div className="bg-[oklch(0.6_0.2_250)] text-[rgb(255,0,0)] [color:#112233] w-[317px] min-h-[53px] inset-x-[13px] [padding-inline:15px] [width:200px]" />\n'
    );
    const r33TwScan = scanTarget(r33TwDir);
    assert.equal(r33TwScan.drift.tailwind.arbitraryColors, 3, "R33 A2-M7: must count bg-[oklch(...)], text-[rgb(...)], and [color:#...]");
    assert.equal(r33TwScan.drift.tailwind.arbitrarySpacing, 5, "R33 A2-M7: must count w-[317px], min-h-[53px], inset-x-[13px], [padding-inline:15px], [width:200px]");
    assert.equal(r33TwScan.drift.hardcodedColorHits, 0, "R33 A2-M7: Tailwind arbitrary colors must not double-count as hardcodedColorHits");

    // Round 34 (A2-M7 DTCG 2025.10/CSS4 color spaces, A2-M8 $extends, A2-M9 @apply spacing no double-count, A2-L10 @theme modifier vars, A2-L11 composite aliasCount):
    const r34ColorModes = analyzeDtcgModesAndContrast({
      color: {
        bg: { default: { $type: "color", $value: "#ffffff" } },
        fg: {
          objP3: { $type: "color", $value: { colorSpace: "display-p3", components: [0.99, 0.99, 0.99] } },
          objSrgbLin: { $type: "color", $value: { colorSpace: "srgb-linear", components: [0.99, 0.99, 0.99] } },
          cssP3: { $type: "color", $value: "color(display-p3 0.99 0.99 0.99)" },
          cssHwb: { $type: "color", $value: "hwb(0 98% 2%)" },
          cssLab: { $type: "color", $value: "lab(97 0 0)" },
        },
      },
    });
    assert.ok(r34ColorModes.contrast.wcagFailures >= 5, `R34 A2-M7: DTCG P3/srgb-linear and CSS4 color()/hwb()/lab() low-contrast tokens must fail WCAG, got ${r34ColorModes.contrast.wcagFailures}`);

    const r34ExtendsVal = validateDtcgTokens({
      base: { $type: "color", bg: { $value: "#ffffff" }, fg: { $value: "#111111" } },
      dark: { $extends: "{base}", bg: { $value: "#09090b" } },
      shadow: {
        card: { $type: "shadow", $value: { color: "{base.fg}", offsetX: "0px", offsetY: "2px", blur: "4px", spread: "0px" } },
      },
    });
    assert.deepEqual(r34ExtendsVal.missingTypeIssues, [], "R34 A2-M8: $extends must inherit $type and sibling members");
    assert.equal(r34ExtendsVal.tokenCount, 5, "R34 A2-M8: base(2) + dark(2 inherited+overridden) + shadow.card(1)");
    assert.equal(r34ExtendsVal.typedCount, 5);
    assert.equal(r34ExtendsVal.aliasCount, 1, "R34 A2-L11: nested composite {base.fg} alias must increment aliasCount");

    const r34ApplyThemeDir = join(scratch, "r34-apply-theme");
    mkdirSync(r34ApplyThemeDir, { recursive: true });
    writeFileSync(
      join(r34ApplyThemeDir, "styles.css"),
      "@theme { --text-sm: 0.875rem; --text-sm--line-height: 1.25rem; }\n.card { @apply [padding:13px]; }\n"
    );
    writeFileSync(join(r34ApplyThemeDir, "View.tsx"), 'export const View = () => <p className="text-sm">Hi</p>;\n');
    const r34Scan = scanTarget(r34ApplyThemeDir);
    assert.equal(r34Scan.drift.offGridSpacingHits, 0, "R34 A2-M9: @apply [padding:13px] must not double-count as offGridSpacingHits");
    assert.equal(r34Scan.drift.tailwind.arbitrarySpacing, 1, "R34 A2-M9: @apply [padding:13px] must count once as tailwind.arbitrarySpacing");
    assert.equal(r34Scan.drift.semanticOrphanCount, 0, "R34 A2-L10: --text-sm--line-height must resolve via text-sm usage");

    // Round 36 (R35-A2-H6 out-of-gamut srgb DTCG color objects scale by 255 + clamp):
    const r36GamutPass = analyzeDtcgModesAndContrast({
      color: {
        bg: { default: { $type: "color", $value: { colorSpace: "srgb", components: [1.093, -0.226, -0.15] } } },
        fg: { default: { $type: "color", $value: "#000000" } },
      },
    });
    assert.equal(r36GamutPass.contrast.wcagFailures, 0, "R36 A2-H6: #000000 on out-of-gamut srgb red [1.093,-0.226,-0.15] (~#ff0000, 5.25:1) must PASS");
    const r36GamutFail = analyzeDtcgModesAndContrast({
      color: {
        bg: { default: { $type: "color", $value: { colorSpace: "srgb", components: [1.093, -0.226, -0.15] } } },
        fg: { default: { $type: "color", $value: "#ffffff" } },
      },
    });
    assert.equal(r36GamutFail.contrast.wcagFailures, 1, "R36 A2-H6: #ffffff on out-of-gamut srgb red [1.093,-0.226,-0.15] (~#ff0000, 4.00:1) must FAIL");

    // Round 37 (R36-A2-L2 / none alpha + R36-A2-M1 SFC <script> cast):
    assert.deepEqual(parseCssColorToRgba("rgb(0 0 0 / none)"), [0, 0, 0, 0], "R37 A2-L2: rgb(0 0 0 / none) must parse alpha 0");
    const r37OkNone = parseCssColorToRgba("oklch(0.6 0.2 30 / none)");
    assert.ok(Array.isArray(r37OkNone) && r37OkNone[3] === 0, "R37 A2-L2: oklch(... / none) must parse alpha 0");
    const r37NoneContrast = analyzeDtcgModesAndContrast({
      surface: { bg: { $type: "color", $value: "#ffffff" } },
      text: {
        noneChannel: { $type: "color", $value: "rgb(none 0 0 / 0.8)" },
        noneAlpha: { $type: "color", $value: "rgb(0 0 0 / none)" },
        disabled: { $type: "color", $value: "#9ca3af" },
        inactive: { $type: "color", $value: "#a3a3a3" },
        transparent: { $type: "color", $value: "#00000000" },
      },
    });
    assert.equal(r37NoneContrast.contrast.pairsEvaluated, 1, "R37 A2-L2 / R57 A2-H1: only non-exempt noneChannel token must be evaluated in contrast check");
    assert.equal(r37NoneContrast.contrast.wcagFailures, 0, "R57 A2-H1: zero-alpha and disabled/inactive/transparent tokens must not fail contrast");
    const r37AppVueDir = join(scratch, "r37-app-vue");
    mkdirSync(r37AppVueDir, { recursive: true });
    writeFileSync(
      join(r37AppVueDir, "App.vue"),
      [
        '<script setup lang="ts">',
        'const el = <HTMLElement>document.getElementById("x");',
        "const B = styled.button`color: #ff00aa;`;",
        "</script>",
        '<template><div style="color: #112233">ok</div></template>',
      ].join("\n")
    );
    const r37TokVue = scanTarget(r37AppVueDir);
    assert.equal(r37TokVue.drift.hardcodedColorHits, 2, "R37 A2-M1: audit-tokens must detect #ff00aa after TS cast in App.vue <script>");

    // Round 38 (R37-A2-M3 leaf .light/.dark aliases + R37-A2-L1 $extensions.mode scoping + R37-A2-L2 legacy value override):
    const r38LeafDoc = {
      color: {
        $type: "color",
        bg: { light: { $value: "#ffffff" }, dark: { $value: "#111111" } },
        cardText: { light: { $value: "{color.bg}" }, dark: { $value: "{color.bg}" } },
        fg: { light: { $value: "#111111" }, dark: { $value: "#ffffff" } },
      },
    };
    assert.equal(validateDtcgTokens(r38LeafDoc).blockingIssues.length, 0, "R38 A2-M3: leaf .light/.dark alias targets must validate without unresolved_reference");
    assert.ok(analyzeDtcgModesAndContrast(r38LeafDoc).contrast.pairsEvaluated >= 2, "R38 A2-M3: leaf .light/.dark alias targets must resolve colors for contrast");

    const r38ExtModeDoc = {
      dark: { secret: { $type: "color", $value: "#111111" } },
      light: { bg: { $type: "color", $value: "#ffffff" } },
      card: { $type: "color", $value: "#ffffff", $extensions: { mode: { light: "{secret}", dark: "{secret}" } } },
    };
    assert.ok(
      validateDtcgTokens(r38ExtModeDoc).blockingIssues.some((iss) => iss.type === "unresolved_reference" && iss.path === "card" && iss.target === "secret"),
      "R38 A2-L1: $extensions.mode.light reference missing light.secret must fail even when dark.secret exists"
    );

    const r38ExtLegacy = resolveDtcgExtends({
      base: { fg: { $type: "color", $value: "#000000" }, link: { $type: "color", $ref: "#/base/fg" } },
      text: { $extends: "{base}", fg: { value: "#ffffff" }, link: { value: "#ffffff" } },
    });
    assert.equal(validateDtcgTokens({ surface: { bg: { $type: "color", $value: "#000000" } }, ...r38ExtLegacy }).blockingIssues.length, 0);
    const r38ExtC = analyzeDtcgModesAndContrast({ surface: { bg: { $type: "color", $value: "#000000" } }, ...r38ExtLegacy });
    assert.ok(r38ExtC.contrast.pairsEvaluated >= 2, "R38 A2-L2: text.fg and text.link must evaluate in contrast check");
    assert.equal(
      r38ExtC.contrast.failingPairs.filter((p) => p.fg.startsWith("text.")).length,
      0,
      "R38 A2-L2: child legacy value override must clear inherited $value and $ref"
    );

    // Round 39 (R38-A2-M2 mode-scoped runCycleCheck + R38-A2-L1 spacing after paren/comma + R38-A2-L2 CSS-in-JS ${expr}px):
    const r39CycleFp = {
      light: { x: { $type: "color", $value: "{a.bg}" } },
      dark: { x: { $type: "color", $value: "#000000" } },
      a: { bg: { $type: "color", $value: "#ffffff", $extensions: { mode: { dark: "{x}" } } } },
    };
    assert.equal(
      validateDtcgTokens(r39CycleFp).blockingIssues.filter((i) => i.type === "circular_reference").length,
      0,
      "R39 A2-M2: dark $extensions.mode ref must resolve dark.x without false circular_reference via light.x"
    );
    const r39CycleFn = {
      color: { x: { $type: "color", $value: "#111111" } },
      dark: { color: { x: { $type: "color", $value: "{a.bg}" } } },
      a: { bg: { $type: "color", $value: "#ffffff", $extensions: { mode: { dark: "{color.x}" } } } },
    };
    assert.equal(
      validateDtcgTokens(r39CycleFn).blockingIssues.filter((i) => i.type === "circular_reference").length,
      1,
      "R39 A2-M2: dark $extensions.mode ref must resolve dark.color.x and catch dark-mode cycle"
    );
    const r39CrossMode = {
      light: { a: { $type: "color", $value: "{b}" } },
      dark: { b: { $type: "color", $value: "{light.a}" } },
      c: { $type: "color", $value: "#ffffff", $extensions: { mode: { dark: "{dark.b}" } } },
    };
    assert.equal(
      validateDtcgTokens(r39CrossMode).blockingIssues.filter((i) => i.type === "circular_reference").length,
      0,
      "R39 A2-M2: light.a -> {b} with dark.b -> {light.a} must not create false cycle in dark mode"
    );

    const r39SpacingDir = join(scratch, "r39-spacing");
    mkdirSync(r39SpacingDir, { recursive: true });
    writeFileSync(join(r39SpacingDir, "a.css"), "@supports (gap: 13px) { .a { padding: 13px; gap: 4px; } }\n");
    writeFileSync(
      join(r39SpacingDir, "Card.tsx"),
      [
        'import styled from "styled-components";',
        "export const Bad = styled.div`padding: ${isBig ? 13 : 8}px;`;",
        "export const Ok = styled.div`padding: ${isBig ? 8 : 4}px;`;",
      ].join("\n") + "\n"
    );
    const r39SpRes = scanTarget(r39SpacingDir);
    assert.equal(r39SpRes.drift.offGridSpacingHits, 2, "R39/R56: must mask @supports prelude while detecting body padding: 13px and styled.div `${isBig ? 13 : 8}px`");

    // Round 40 (R39-A2-M6 $extensions.mode-only tokens + R39-A2-L8 leading-dot fractional px like .5px):
    const r40ExtOnlyDoc = {
      color: {
        $type: "color",
        surface: { $extensions: { mode: { light: "#ffffff", dark: "#000000" } } },
        text: { $extensions: { mode: { dark: "#111111" } } },
        groupWithExt: {
          $extensions: { mode: { light: "#eeeeee" } },
          nested: { $value: "#1d4ed8" },
        },
      },
    };
    const r40ExtVal = validateDtcgTokens(r40ExtOnlyDoc);
    assert.equal(r40ExtVal.tokenCount, 3, "R40 A2-M6: $extensions.mode-only tokens + nested children must all flatten (3 tokens)");
    const r40ExtModes = analyzeDtcgModesAndContrast(r40ExtOnlyDoc);
    assert.equal(r40ExtModes.parity.hasModes, true, "R40 A2-M6: $extensions.mode-only tokens must report hasModes=true");
    assert.equal(r40ExtModes.parity.lightCount, 1);
    assert.equal(r40ExtModes.parity.darkCount, 2);
    assert.deepEqual(r40ExtModes.parity.missingInLight, ["color.text"]);

    const r40SubPxDir = join(scratch, "r40-subpx");
    mkdirSync(r40SubPxDir, { recursive: true });
    writeFileSync(join(r40SubPxDir, "a.css"), ".a { padding: .5px; border-radius: .25px; margin: -.5px; }\n");
    writeFileSync(join(r40SubPxDir, "b.tsx"), 'export const B = () => <div style={{ margin: ".5px", padding: "foo5px" }} />;\n');
    writeFileSync(join(r40SubPxDir, "c.svelte"), '<div style="padding: .5px;" style:margin={".25px"}>ok</div>\n');
    writeFileSync(
      join(r40SubPxDir, "d.tsx"),
      'import styled from "styled-components";\nexport const D = styled.div`padding: ${ok ? .5 : 0.25}px;`;\n'
    );
    const r40SubPxRes = scanTarget(r40SubPxDir);
    assert.equal(r40SubPxRes.drift.offGridSpacingHits, 0, "R40 A2-L8: leading-dot .5px/.25px/-0.5px must not trigger offGridSpacingHits");

    // Round 41 (R40-A2-H4 transitive $extends subgroup & mode-only leaf merge; R40-A2-M3 on-primary vs surface.primary; R40-A2-M4 fractional >4px & unitless JS numeric spacing):
    const r41ExtDoc = {
      b: {
        sub: {
          c: { $type: "color", $value: "#ffffff" },
          keepType: { $type: "dimension", $value: "16px" },
        },
      },
      a: {
        $extends: "{b}",
        sub: {
          c: { $extensions: { mode: { dark: "#000000" } } },
        },
      },
      d: { $extends: "{a.sub}" },
    };
    const r41ExtRes = resolveDtcgExtends(r41ExtDoc);
    assert.equal(r41ExtRes.d?.c?.$value, "#ffffff", "R41 A2-H4: mode-only leaf merge must preserve inherited $value");
    assert.equal(r41ExtRes.d?.c?.$type, "color", "R41 A2-H4: mode-only leaf merge must preserve inherited $type");
    assert.equal(r41ExtRes.d?.c?.$extensions?.mode?.dark, "#000000", "R41 A2-H4: mode-only leaf merge must apply dark override");
    assert.equal(r41ExtRes.d?.keepType?.$value, "16px", "R41 A2-H4: c extends {a.sub} must inherit transitive b.sub members");

    const r41RoleContrast = analyzeDtcgModesAndContrast({
      color: {
        brand: { primary: { $type: "color", $value: "#1d4ed8" } },
        surface: { primary: { $type: "color", $value: "#ffffff" } },
        text: {
          primary: { $type: "color", $value: "#111827" },
          "on-primary": { $type: "color", $value: "#ffffff" },
        },
      },
    });
    assert.equal(r41RoleContrast.contrast.wcagFailures, 0, "R41 A2-M3: text.on-primary must pair with brand.primary rather than neutral surface.primary");
    assert.ok(r41RoleContrast.contrast.pairsEvaluated >= 2, "R41 A2-M3: both on-primary/brand.primary and text.primary/surface.primary must pair");

    const r41SpaceDir = join(scratch, "r41-spacing");
    mkdirSync(r41SpaceDir, { recursive: true });
    writeFileSync(join(r41SpaceDir, "a.css"), ".a { padding: 7.5px; margin: 13.5px; gap: 1.5px; }\n");
    writeFileSync(
      join(r41SpaceDir, "Card.tsx"),
      [
        "export const C = ({ count = 2, big = false }: { count?: number; big?: boolean }) => (",
        "  <div style={{ padding: 5, gap: 9, borderRadius: 7, marginTop: big ? 13 : 8, paddingLeft: count + 5 }} />",
        ");",
      ].join("\n") + "\n"
    );
    const r41SpRes = scanTarget(r41SpaceDir);
    assert.equal(r41SpRes.drift.offGridSpacingHits, 6, "R41 A2-M4: must flag 7.5px, 13.5px, and unitless JS spacing 5/9/7/13 while ignoring 1.5px & count + 5");

    // Round 42 (R41-A2-H1 symmetric dark fallback, R41-A2-M5 intra-parent $extends, R41-A2-M6 metadata-only leaf override):
    const r42DarkFirstContrast = analyzeDtcgModesAndContrast({
      surface: {
        default: { $type: "color", $value: "#0f172a", $extensions: { modes: { light: "#ffffff" } } },
      },
      text: {
        primary: { $type: "color", $value: "#0f172a", $extensions: { modes: { light: "#111827" } } },
      },
    });
    assert.equal(r42DarkFirstContrast.parity.missingInDark.length, 0, "R42 A2-H1: dark-first base $value acts as dark mode when modes omits dark");
    assert.ok(
      r42DarkFirstContrast.contrast.failingPairs.some((p) => p.mode === "dark" && p.fg === "text.primary"),
      "R42 A2-H1: dark-first token contrast failure (#0f172a on #0f172a) must be caught"
    );

    const r42ExtDoc = {
      shared: {
        base: {
          primary: { $type: "color", $value: "#1d4ed8", $description: "Shared" },
        },
      },
      themes: {
        $extends: "{shared}",
        base: {
          secondary: { $type: "color", $value: "#0f172a" },
        },
        dark: {
          $extends: "{themes.base}",
          primary: { $description: "Brand primary" },
        },
      },
    };
    const r42ExtRes = resolveDtcgExtends(r42ExtDoc);
    assert.equal(r42ExtRes.themes?.dark?.primary?.$value, "#1d4ed8", "R42 A2-M5/M6: metadata-only override must keep inherited $value from intra-parent $extends");
    assert.equal(r42ExtRes.themes?.dark?.primary?.$type, "color", "R42 A2-M6: metadata-only override must keep inherited $type");
    assert.equal(r42ExtRes.themes?.dark?.primary?.$description, "Brand primary", "R42 A2-M6: metadata-only override must apply new $description");
    assert.equal(r42ExtRes.themes?.dark?.secondary?.$value, "#0f172a", "R42 A2-M5: local sibling additions inside themes.base must also merge into themes.dark");

    // Round 43 (R42-A2-H1 multi-level stacked $extends, R42-A2-M6 cyclic/unresolved $extends, R42-A2-H2 CSS Color 4/5 + named + calc + light-dark + color-mix, R42-A2-M7 dynamic ext mode invariant, R42-A2-M8 split $root):
    const r43DeepExtDoc = {
      base: {
        sub: {
          deep: {
            primary: { $type: "color", $value: "#1d4ed8" },
          },
        },
      },
      themes: {
        $extends: "{base}",
        sub: {
          localOnly: { $type: "color", $value: "#0f172a" },
          dark: { $extends: "{themes.sub.deep}" },
        },
      },
    };
    const r43DeepRes = resolveDtcgExtends(r43DeepExtDoc);
    assert.equal(r43DeepRes.themes?.sub?.dark?.primary?.$value, "#1d4ed8", "R43 A2-H1: stacked multi-level $extends must preserve inheritedCur through local ancestor groups");

    const r43ExtIssueDir = join(scratch, "r43-ext-issues");
    mkdirSync(r43ExtIssueDir, { recursive: true });
    writeFileSync(
      join(r43ExtIssueDir, "tokens.tokens.json"),
      JSON.stringify({
        a: { $extends: "{b}", x: { $type: "color", $value: "#ffffff" } },
        b: { $extends: "{a}" },
        c: { $extends: "{missing.group}" },
      })
    );
    const r43ExtScan = scanTarget(r43ExtIssueDir);
    assert.ok(r43ExtScan.ciFindings.active.some((f) => f.ruleId === "dsaf/dtcg-circular-ref"), "R43 A2-M6: cyclic $extends must emit dsaf/dtcg-circular-ref");
    assert.ok(r43ExtScan.ciFindings.active.some((f) => f.ruleId === "dsaf/dtcg-unresolved-ref"), "R43 A2-M6: unresolved $extends must emit dsaf/dtcg-unresolved-ref");

    assert.deepEqual(parseCssColorToRgba("rebeccapurple"), [102, 51, 153, 1], "R43 A2-H2: named CSS Color 4 rebeccapurple");
    const r43CalcRgb = parseCssColorToRgba("rgb(calc(100% - 20%) min(100, 128) clamp(0, 64, 255))");
    assert.deepEqual(r43CalcRgb, [204, 100, 64, 1], "R43 A2-H2: calc()/min()/clamp() inside rgb()");
    const r43Mix = parseCssColorToRgba("color-mix(in srgb, red 40%, blue)");
    assert.deepEqual(r43Mix, [102, 0, 153, 1], "R43 A2-H2: color-mix(in srgb, red 40%, blue)");
    const r43OklchMix = parseCssColorToRgba("color-mix(in oklch, #1d4ed8 75%, white)");
    assert.ok(r43OklchMix && r43OklchMix[0] > 29 && r43OklchMix[2] > 216, "R43 A2-H2: color-mix(in oklch, ...)");
    assert.deepEqual(parseCssColorToRgba("light-dark(#111827, #f8fafc)", "light"), [17, 24, 39, 1]);
    assert.deepEqual(parseCssColorToRgba("light-dark(#111827, #f8fafc)", "dark"), [248, 250, 252, 1]);

    const r43LightDarkContrast = analyzeDtcgModesAndContrast({
      surface: { bg: { $type: "color", $value: "light-dark(#ffffff, #0f172a)" } },
      text: { fg: { $type: "color", $value: "light-dark(#111827, #0f172a)" } },
    });
    assert.ok(
      r43LightDarkContrast.contrast.failingPairs.some((p) => p.mode === "dark" && p.fg === "text.fg"),
      "R43 A2-H2: light-dark() contrast failure in dark mode must be detected"
    );

    const r43ExtDynContrast = analyzeDtcgModesAndContrast({
      palette: {
        ink: { $type: "color", $value: "#ffffff", $extensions: { modes: { dark: "#f8fafc" } } },
      },
      components: {
        card: {
          bg: { $type: "color", $value: "#ffffff", $extensions: { modes: { dark: "#0f172a" } } },
          light: {
            text: { $type: "color", $value: "{palette.ink}", $extensions: { modes: { dark: "#e2e8f0" } } },
          },
        },
      },
    });
    assert.ok(
      r43ExtDynContrast.contrast.failingPairs.some((p) => p.mode === "light" && p.fg === "components.card.light.text" && p.bg === "components.card.bg"),
      "R43 A2-M7: fallback alias resolving differently in light vs dark must set isInvariant=false so component mode segs strip and pair"
    );

    const r43SplitRootDir = join(scratch, "r43-split-root");
    mkdirSync(join(r43SplitRootDir, "tokens"), { recursive: true });
    writeFileSync(
      join(r43SplitRootDir, "tokens/light.tokens.json"),
      JSON.stringify({
        brand: { $type: "color", $root: { $value: "#1d4ed8" } },
        bg: { $type: "color", $value: "#ffffff" },
        fg: { $type: "color", $value: "{brand.$root}" },
        ptr: { $type: "color", $ref: "#/brand/$root" },
      })
    );
    writeFileSync(
      join(r43SplitRootDir, "tokens/dark.tokens.json"),
      JSON.stringify({
        brand: { $type: "color", $root: { $value: "#93c5fd" } },
        bg: { $type: "color", $value: "#0f172a" },
        fg: { $type: "color", $value: "{brand.$root}" },
        ptr: { $type: "color", $ref: "#/brand/$root" },
      })
    );
    const r43SplitScan = scanTarget(r43SplitRootDir);
    assert.equal(
      r43SplitScan.ciFindings.active.filter((f) => f.ruleId === "dsaf/dtcg-unresolved-ref").length,
      0,
      "R43 A2-M8: split light/dark $root alias & $ref pointers must rewrite cleanly without unresolved_reference"
    );

    // Round 44 (R43-A2-H1 embedded CSS function refs, R43-A2-M2 cross-file $extends, R43-A2-M3 default alias to dark-only, R43-A2-M4 wide-gamut color-mix):
    const r44EmbeddedVal = validateDtcgTokens({
      color: {
        a: { $type: "color", $value: "color-mix(in srgb, {color.b} 50%, #ffffff)" },
        b: { $type: "color", $value: "{color.a}" },
        c: { $type: "color", $value: "light-dark({color.missingLight}, #000000)" },
      },
    });
    assert.ok(
      r44EmbeddedVal.blockingIssues.some((i) => i.type === "circular_reference"),
      "R44 A2-H1: circular reference through color-mix({ref}) must be detected"
    );
    assert.ok(
      r44EmbeddedVal.blockingIssues.some((i) => i.type === "unresolved_reference" && i.target === "color.missingLight"),
      "R44 A2-H1: missing ref inside light-dark({ref}, ...) must be flagged as unresolved_reference"
    );

    const r44CrossExtDir = join(scratch, "r44-cross-extends");
    mkdirSync(join(r44CrossExtDir, "tokens"), { recursive: true });
    writeFileSync(
      join(r44CrossExtDir, "tokens/base.tokens.json"),
      JSON.stringify({
        base: {
          card: {
            bg: { $type: "color", $value: "#ffffff" },
            fg: { $type: "color", $value: "#111111" },
          },
        },
      })
    );
    writeFileSync(
      join(r44CrossExtDir, "tokens/theme.tokens.json"),
      JSON.stringify({
        card: { $extends: "{base.card}" },
        alias: { $type: "color", $value: "{card.fg}" },
      })
    );
    writeFileSync(
      join(r44CrossExtDir, "tokens/dark.tokens.json"),
      JSON.stringify({
        card: { $extends: "{base.card}", bg: { $value: "#0f172a" }, fg: { $value: "#f8fafc" } },
      })
    );
    const r44CrossScan = scanTarget(r44CrossExtDir);
    assert.equal(
      r44CrossScan.ciFindings.active.filter((f) => f.ruleId === "dsaf/dtcg-unresolved-ref").length,
      0,
      "R44 A2-M2: cross-file $extends across base/theme/split-dark files must resolve without dsaf/dtcg-unresolved-ref"
    );

    const r44DarkOnlyDoc = {
      light: { color: { bg: { $type: "color", $value: "#ffffff" } } },
      dark: {
        color: {
          bg: { $type: "color", $value: "#000000" },
          accentDarkOnly: { $type: "color", $value: "#111111" },
        },
      },
      color: {
        text: { $type: "color", $value: "{color.accentDarkOnly}" },
      },
    };
    const r44DarkOnlyVal = validateDtcgTokens(r44DarkOnlyDoc);
    assert.ok(
      r44DarkOnlyVal.blockingIssues.some((i) => i.type === "unresolved_reference" && i.path === "color.text"),
      "R44 A2-M3: unscoped default token aliasing single-mode-only token must fail validation"
    );
    const r44DarkOnlyModes = analyzeDtcgModesAndContrast(r44DarkOnlyDoc);
    assert.ok(
      r44DarkOnlyModes.parity.missingInLight.includes("color.text"),
      "R44 A2-M3: unscoped default token resolving only in dark mode must report missingInLight"
    );

    for (const sp of ["a98-rgb", "prophoto-rgb", "rec2020", "display-p3-linear"]) {
      const mixed = parseCssColorToRgba(`color-mix(in ${sp}, #ff0000 50%, #0000ff)`);
      assert.ok(Array.isArray(mixed) && mixed.length === 4, `R44 A2-M4: color-mix(in ${sp}, ...) must parse cleanly`);
      const sameMix = parseCssColorToRgba(`color-mix(in ${sp}, #1d4ed8 50%, #1d4ed8)`);
      assert.ok(
        sameMix && Math.abs(sameMix[0] - 0x1d) <= 1 && Math.abs(sameMix[1] - 0x4e) <= 1 && Math.abs(sameMix[2] - 0xd8) <= 1,
        `R44 A2-M4: color-mix(in ${sp}, #1d4ed8 50%, #1d4ed8) must round-trip within 1 LSB`
      );
    }

    // Round 45 (composite non-fn refs, nested light-dark inside color-mix, negative chroma C<0 clamping):
    const r45CompVal = validateDtcgTokens({
      border: { card: { $type: "border", $value: "1px solid {missing.color}" } },
      a: { $type: "shadow", $value: "0 2px 4px {b}" },
      b: { $type: "shadow", $value: "{a}" },
    });
    assert.ok(r45CompVal.blockingIssues.some((i) => i.type === "unresolved_reference" && i.path === "border.card"), "R45 A2-M1: embedded ref in border string must validate");
    assert.ok(r45CompVal.blockingIssues.some((i) => i.type === "circular_reference"), "R45 A2-M1: cycle through composite shadow string must be caught");

    const r45NestedLdDoc = {
      light: { a: { $type: "color", $value: "#111111" }, surface: { bg: { $type: "color", $value: "#ffffff" } } },
      dark: { b: { $type: "color", $value: "#ffffff" }, surface: { bg: { $type: "color", $value: "#0f172a" } } },
      text: { fg: { $type: "color", $value: "color-mix(in srgb, light-dark({a}, {b}) 90%, {surface.bg})" } },
    };
    const r45NestedVal = validateDtcgTokens(r45NestedLdDoc);
    assert.equal(r45NestedVal.blockingIssues.length, 0, "R45 A2-M2: light-dark({a},{b}) inside color-mix(...) must resolve both mode branches cleanly");
    const r45NestedContrast = analyzeDtcgModesAndContrast(r45NestedLdDoc);
    assert.ok(r45NestedContrast.contrast.pairsEvaluated >= 2, "R45 A2-M2: light-dark inside color-mix contrast must evaluate in both light and dark modes");
    assert.equal(r45NestedContrast.contrast.wcagFailures, 0);

    assert.deepEqual(parseCssColorToRgba("oklch(0.6 -0.15 30)"), parseCssColorToRgba("oklch(0.6 0 30)"), "R45 A2-L1: oklch negative C must clamp to 0");
    assert.deepEqual(parseCssColorToRgba("lch(60 -50 30)"), parseCssColorToRgba("lch(60 0 30)"), "R45 A2-L1: lch negative C must clamp to 0");
    const r45NegChromaContrast = analyzeDtcgModesAndContrast({
      surface: { bg: { $type: "color", $value: "#000000" } },
      text: {
        ok: { $type: "color", $value: { colorSpace: "oklch", components: [0.6, -0.15, 30] } },
        okZero: { $type: "color", $value: { colorSpace: "oklch", components: [0.6, 0, 30] } },
        lchNeg: { $type: "color", $value: { colorSpace: "lch", components: [60, -50, 30] } },
        lchZero: { $type: "color", $value: { colorSpace: "lch", components: [60, 0, 30] } },
      },
    });
    const r45Pairs = Object.fromEntries(r45NegChromaContrast.contrast.samplePairs.map((p) => [`${p.fg} vs ${p.bg}`, p.wcagRatio]));
    assert.ok(Number.isFinite(r45Pairs["text.ok vs surface.bg"]), "R45 A2-L1: text.ok pair must be finite");
    assert.equal(r45Pairs["text.ok vs surface.bg"], r45Pairs["text.okZero vs surface.bg"], "R45 A2-L1: W3C oklch negative C must match C=0");
    assert.ok(Number.isFinite(r45Pairs["text.lchNeg vs surface.bg"]), "R45 A2-L1: text.lchNeg pair must be finite");
    assert.equal(r45Pairs["text.lchNeg vs surface.bg"], r45Pairs["text.lchZero vs surface.bg"], "R45 A2-L1: W3C lch negative C must match C=0");

    // Round 46 (A2-M2 cross-file root $type isolation, A2-M3 TW arb color()/color-mix/light-dark, A2-M4 @theme v4 namespaces, A2-L8 display-p3-linear):
    const r46RootTypeDir = join(scratch, "r46-roottype");
    mkdirSync(r46RootTypeDir, { recursive: true });
    writeFileSync(join(r46RootTypeDir, "01-colors.tokens.json"), JSON.stringify({ $type: "color", brand: { primary: { $value: "#1d4ed8" } } }));
    writeFileSync(join(r46RootTypeDir, "02-spacing.tokens.json"), JSON.stringify({ $type: "dimension", space: { sm: { $value: "8px" } } }));
    const r46RootTypeScan = scanTarget(r46RootTypeDir);
    assert.equal(r46RootTypeScan.dtcg.blockingIssues.length, 0, "R46 A2-M2: 02-spacing root $type must not be dropped by 01-colors");
    assert.equal(r46RootTypeScan.dtcg.missingTypeIssues.length, 0);

    const r46BleedDir = join(scratch, "r46-bleed");
    mkdirSync(r46BleedDir, { recursive: true });
    writeFileSync(join(r46BleedDir, "01-untyped.tokens.json"), JSON.stringify({ space: { sm: { $value: "8px" } } }));
    writeFileSync(join(r46BleedDir, "02-colors.tokens.json"), JSON.stringify({ $type: "color", brand: { primary: { $value: "#1d4ed8" } } }));
    const r46BleedScan = scanTarget(r46BleedDir);
    assert.ok(r46BleedScan.dtcg.missingTypeIssues.some((iss) => iss.path === "space.sm"), "R46 A2-M2: 02-colors root $type must not bleed backward into 01-untyped");

    const r46TwDir = join(scratch, "r46-tw");
    mkdirSync(r46TwDir, { recursive: true });
    writeFileSync(
      join(r46TwDir, "Comp.tsx"),
      '<div className="bg-[color(display-p3_1_0.2_0.1)] bg-[color-mix(in_srgb,#ef4444_50%,#1d4ed8)] bg-[color-mix(in_srgb,red_50%,blue)] bg-[light-dark(red,blue)] font-semibold tracking-tight leading-snug blur-brand drop-shadow-card aspect-hero" />\n'
    );
    writeFileSync(
      join(r46TwDir, "tokens.css"),
      "@theme {\n  --font-weight-semibold: 600;\n  --tracking-tight: -0.02em;\n  --leading-snug: 1.375;\n  --blur-brand: 12px;\n  --drop-shadow-card: 0 2px 6px rgb(0 0 0 / 0.1);\n  --aspect-hero: 16 / 9;\n}\n.p3 { color: color(display-p3-linear 1 0 0); }\n"
    );
    const r46TwScan = scanTarget(r46TwDir);
    assert.equal(r46TwScan.drift.tailwind.arbitraryColors, 4, "R46 A2-M3: color()/color-mix()/light-dark() TW arb classes must count 4");
    assert.equal(r46TwScan.drift.hardcodedColorHits, 1, "R46 A2-M3 + L8: hex inside bg-[color-mix(...)] must not double-count, only display-p3-linear counts");
    assert.equal(r46TwScan.drift.semanticOrphanCount, 0, "R46 A2-M4: @theme v4 namespaces must resolve used utilities cleanly");

    // Round 47 (A2-M4 float color-mix with none hue & wide-gamut display-p3, A2-L8 @<slug> container queries, A2-L9 $extensions.mode-only $type):
    const r47NoneMix = parseCssColorToRgba("color-mix(in oklch, oklch(0.7 0.2 none) 50%, oklch(0.5 0.2 120) 50%)");
    const r47NoneExp = parseCssColorToRgba("oklch(0.6 0.2 120)");
    assert.ok(
      r47NoneMix && r47NoneExp && [0, 1, 2].every((idx) => Math.abs(r47NoneMix[idx] - r47NoneExp[idx]) <= 1),
      "R47 A2-M4: color-mix(in oklch) must carry forward missing hue 'none' without resolving to 0deg"
    );
    const r47P3Mix = parseCssColorToRgba("color-mix(in display-p3, color(display-p3 1 0 0) 50%, color(display-p3 0 0 1) 50%)");
    const r47P3Exp = parseCssColorToRgba("color(display-p3 0.5 0 0.5)");
    assert.ok(
      r47P3Mix && r47P3Exp && [0, 1, 2].every((idx) => Math.abs(r47P3Mix[idx] - r47P3Exp[idx]) <= 1),
      "R47 A2-M4: color-mix(in display-p3) must mix wide-gamut stops without 8-bit sRGB pre-clamping"
    );
    const r47ContDir = join(scratch, "r47-container");
    mkdirSync(r47ContDir, { recursive: true });
    writeFileSync(join(r47ContDir, "theme.css"), "@theme {\n  --container-sidebar: 18rem;\n}\n");
    writeFileSync(join(r47ContDir, "Layout.tsx"), 'export const Layout = () => <aside className="@sidebar:w-72 @max-sidebar:hidden" />;\n');
    const r47ContScan = scanTarget(r47ContDir);
    assert.equal(r47ContScan.drift.semanticOrphanCount, 0, "R47 A2-L8: @sidebar container variant must mark --container-sidebar used");

    const r47ModeOnlyDoc = {
      color: {
        white: { $type: "color", $value: "#ffffff" },
        black: { $type: "color", $value: "#000000" },
        surface: { $extensions: { mode: { light: "{color.white}", dark: "{color.black}" } } },
      },
    };
    const r47ModeOnlyVal = validateDtcgTokens(r47ModeOnlyDoc);
    assert.equal(r47ModeOnlyVal.missingTypeIssues.length, 0, "R47 A2-L9: $extensions.mode-only alias leaf must inherit $type cleanly");

    // Round 48 (A1-M1 symlink escape containment, A2-M2 color-mix & inset-ring, A2-M3 @theme --spacing/--breakpoint/shadow, A2-L1 analogous none propagation):
    const r48OutDir = join(scratch, "r48-outside");
    const r48RepoDir = join(scratch, "r48-repo");
    mkdirSync(join(r48OutDir, "nested"), { recursive: true });
    mkdirSync(join(r48RepoDir, "src"), { recursive: true });
    writeFileSync(join(r48OutDir, "secret.tokens.json"), JSON.stringify({ $type: "color", secret: { $value: "#ff00aa" } }));
    writeFileSync(join(r48OutDir, "secret.css"), ".bad { color: #ff00aa; }\n");
    writeFileSync(join(r48OutDir, "nested/sub.css"), ".bad2 { color: #123456; }\n");
    writeFileSync(join(r48RepoDir, "src/ok.css"), ".ok { color: var(--fg); }\n");
    symlinkSync(join(r48OutDir, "secret.tokens.json"), join(r48RepoDir, "secret.tokens.json"));
    symlinkSync(join(r48OutDir, "secret.css"), join(r48RepoDir, "src/secret.css"));
    symlinkSync(join(r48OutDir, "nested"), join(r48RepoDir, "src/ext-nested"));
    const r48SymScan = scanTarget(r48RepoDir);
    assert.equal(r48SymScan.filesScanned.tokenJson, 0, "R48 A1-M1: escaping token symlink must be skipped");
    assert.equal(r48SymScan.filesScanned.uiAndStyle, 1, "R48 A1-M1: escaping file & dir symlinks must be skipped");
    assert.equal(r48SymScan.drift.hardcodedColorHits, 0);

    const r48MixDir = join(scratch, "r48-color-mix");
    mkdirSync(r48MixDir, { recursive: true });
    writeFileSync(
      join(r48MixDir, "styles.css"),
      [
        ".a { color: color-mix(in srgb, red 50%, blue); }",
        ".b { color: color-mix(in oklch, #1d4ed8 70%, white); }",
        ".c { color: color-mix(in srgb, var(--brand) 80%, white); }",
      ].join("\n") + "\n"
    );
    writeFileSync(
      join(r48MixDir, "Comp.tsx"),
      '<div className="inset-ring-[#ff00aa] inset-ring-offset-[#123456]" />\n'
    );
    const r48MixScan = scanTarget(r48MixDir);
    assert.equal(r48MixScan.drift.hardcodedColorHits, 2, "R48 A2-M2: bare color-mix() + hex color-mix() count without double-counting; var() skipped");
    assert.equal(r48MixScan.drift.tailwind.arbitraryColors, 2, "R48 A2-M2: inset-ring-[...] and inset-ring-offset-[...] must count as TW arb colors");

    const r48ThemeDir = join(scratch, "r48-theme");
    mkdirSync(r48ThemeDir, { recursive: true });
    writeFileSync(
      join(r48ThemeDir, "theme.css"),
      [
        "@theme {",
        "  --spacing: 0.25rem;",
        "  --breakpoint-laptop: 64rem;",
        "  --color-brand: #1d4ed8;",
        "}",
      ].join("\n") + "\n"
    );
    writeFileSync(
      join(r48ThemeDir, "App.tsx"),
      '<div className="p-4 min-laptop:gap-6 inset-ring-brand inset-shadow-brand drop-shadow-brand text-shadow-brand" />\n'
    );
    const r48ThemeScan = scanTarget(r48ThemeDir);
    assert.equal(r48ThemeScan.drift.semanticOrphanCount, 0, "R48 A2-M3: @theme --spacing, --breakpoint-*, and inset-ring/shadow/drop-shadow/text-shadow colors must be marked used");

    const r48MixL = parseCssColorToRgba("color-mix(in oklch, lab(none 0 0) 50%, oklch(0.8 0 0) 50%)");
    const r48MixLExp = parseCssColorToRgba("oklch(0.8 0 0)");
    assert.ok(
      r48MixL && r48MixLExp && [0, 1, 2].every((idx) => Math.abs(r48MixL[idx] - r48MixLExp[idx]) <= 1),
      "R48 A2-L1: missing Lightness 'none' in lab() must carry forward analogously into oklch"
    );
    const r48MixR = parseCssColorToRgba("color-mix(in display-p3, rgb(none 0 0) 50%, color(display-p3 1 0 0) 50%)");
    const r48MixRExp = parseCssColorToRgba("color(display-p3 1 0 0)");
    assert.ok(
      r48MixR && r48MixRExp && [0, 1, 2].every((idx) => Math.abs(r48MixR[idx] - r48MixRExp[idx]) <= 1),
      "R48 A2-L1: missing Red 'none' in rgb() must carry forward analogously into display-p3"
    );

    // Round 49 (A2-L1 CSS <hue> percentages inside calc() must be rejected):
    assert.equal(parseCssColorToRgba("oklch(0.6 0.15 calc(50%))"), null, "R49 A2-L1: calc(50%) hue must be rejected");
    assert.equal(parseCssColorToRgba("hsl(calc(50%) 100% 50%)"), null, "R49 A2-L1: hsl calc(50%) hue must be rejected");
    assert.equal(parseCssColorToRgba("oklch(0.6 0.15 calc(90deg + 50%))"), null, "R49 A2-L1: mixed deg + % in hue must be rejected");
    assert.deepEqual(parseCssColorToRgba("hsl(calc(90deg + 0.25turn) 100% 50%)"), [0, 255, 255, 1], "R49 A2-L1: valid angle addition in hue must still resolve");

    // Round 51 (R51-A2-M2 DTCG alpha:"none" zero-alpha exemption per R57 A2-H1 + R51-A2-L2 scanTarget scope containment):
    const r51Contrast = analyzeDtcgModesAndContrast({
      bg: { $type: "color", $value: { colorSpace: "srgb", components: [0.06, 0.09, 0.16] } },
      fgNone: { $type: "color", $value: { colorSpace: "srgb", components: [1, 1, 1], alpha: "none" } },
      fgOklchNone: { $type: "color", $value: { colorSpace: "oklch", components: [0.98, 0.01, 250], alpha: "none" } },
      fgZero: { $type: "color", $value: { colorSpace: "srgb", components: [1, 1, 1], alpha: 0 } },
    });
    assert.equal(r51Contrast.contrast.pairsEvaluated, 0, "R51 A2-M2 / R57 A2-H1: alpha:'none' (0) and alpha:0 tokens must skip contrast evaluation");
    assert.equal(r51Contrast.contrast.wcagFailures, 0, "R57 A2-H1: zero-alpha tokens must never produce unwaivable Floor failures");

    const r51SemiContrast = analyzeDtcgModesAndContrast({
      bg: { $type: "color", $value: { colorSpace: "srgb", components: [0.06, 0.09, 0.16] } },
      fgNone: { $type: "color", $value: { colorSpace: "srgb", components: [1, 1, 1], alpha: "none" } },
      fgSemi: { $type: "color", $value: { colorSpace: "srgb", components: [1, 1, 1], alpha: 0.2 } },
    });
    assert.equal(r51SemiContrast.contrast.pairsEvaluated, 1, "R51 A2-M2 / R57 A2-H1: only semi-transparent alpha>0 token evaluates");
    assert.equal(r51SemiContrast.contrast.wcagFailures, 1, "R51 A2-M2: semi-transparent low-contrast foreground still fails WCAG");

    const r51ScopeBase = join(scratch, "r51-scope-base");
    const r51ScopeSub = join(r51ScopeBase, "sub");
    const r51ScopeIn = join(r51ScopeSub, "in");
    mkdirSync(r51ScopeIn, { recursive: true });
    symlinkSync(r51ScopeBase, join(r51ScopeSub, "escape-link"));
    assert.throws(() => scanTarget(r51ScopeSub, { scope: ".." }), /escapes target root/i, "R51 A2-L2: escaping relative scope must throw");
    assert.throws(() => scanTarget(r51ScopeSub, { scope: "escape-link" }), /escapes target root/i, "R51 A2-L2: escaping symlink scope must throw");
    assert.equal(scanTarget(r51ScopeSub, { scope: "in" }).target, r51ScopeIn, "R51 A2-L2: in-root scope must succeed");

    // Round 52 (R52-A2-L1 neutral wide-gamut grays must not shift asymmetrically):
    assert.deepEqual(colorSpaceComponentsToSrgb("display-p3", 0.5, 0.5, 0.5), [128, 128, 128]);
    assert.deepEqual(colorSpaceComponentsToSrgb("display-p3", 0.3, 0.3, 0.3), [77, 77, 77]);
    assert.deepEqual(colorSpaceComponentsToSrgb("display-p3", 0.9, 0.9, 0.9), [230, 230, 230]);
    const r52A98 = colorSpaceComponentsToSrgb("a98-rgb", 0.5, 0.5, 0.5);
    const r52Rec = colorSpaceComponentsToSrgb("rec2020", 0.5, 0.5, 0.5);
    assert.ok(r52A98 && r52A98[0] === r52A98[1] && r52A98[1] === r52A98[2], "R52 A2-L1: a98-rgb neutral gray must preserve equal channels");
    assert.ok(r52Rec && r52Rec[0] === r52Rec[1] && r52Rec[1] === r52Rec[2], "R52 A2-L1: rec2020 neutral gray must preserve equal channels");

    // Round 54 (#3, #6, #8):
    const r54PureExtDir = join(scratch, "r54-pure-ext");
    mkdirSync(r54PureExtDir, { recursive: true });
    writeFileSync(
      join(r54PureExtDir, "base.tokens.json"),
      JSON.stringify({ palette: { a: { $type: "color", $value: "#ffffff" }, b: { $type: "color", $value: "#0f172a" } }, baseBtn: { $type: "color", bg: { $value: "#1d4ed8" } } })
    );
    writeFileSync(join(r54PureExtDir, "ext.tokens.json"), JSON.stringify({ btn: { $extends: "{baseBtn}" } }));
    writeFileSync(join(r54PureExtDir, "ref.tokens.json"), JSON.stringify({ brand: { $type: "color", $ref: "#/palette/a" } }));
    writeFileSync(join(r54PureExtDir, "modes.tokens.json"), JSON.stringify({ bg: { $type: "color", $extensions: { mode: { light: "{palette.a}", dark: "{palette.b}" } } } }));
    const r54PureExtRes = scanTarget(r54PureExtDir);
    assert.equal(r54PureExtRes.filesScanned.tokenJson, 4, "R54 #3: pure $extends, typed $ref, and alias-only $extensions.mode files must all load");
    assert.equal(r54PureExtRes.dtcg.blockingIssues.length, 0);

    const r54CrossModeDir = join(scratch, "r54-cross-mode");
    mkdirSync(r54CrossModeDir, { recursive: true });
    writeFileSync(
      join(r54CrossModeDir, "light.tokens.json"),
      JSON.stringify({ card: { bg: { $type: "color", $value: "#ffffff" }, fg: { $type: "color", $value: "{card.bg}" } } })
    );
    writeFileSync(
      join(r54CrossModeDir, "dark.tokens.json"),
      JSON.stringify({ card: { bg: { $type: "color", $value: "#111111" } }, darkPanel: { $extends: "{light.card}" } })
    );
    writeFileSync(join(r54CrossModeDir, "tokens.json"), JSON.stringify({ neutralPanel: { $extends: "{light.card}" } }));
    const r54CrossRes = scanTarget(r54CrossModeDir);
    assert.equal(r54CrossRes.dtcg.blockingIssues.length, 0, "R54 #6: neutral/opposite $extends from light mode must not create unresolved refs");
    const r54LightCard = r54CrossRes.dtcgFiles.find((f) => f.file.includes("light.tokens.json"));
    assert.ok(r54LightCard, "R54 #6: light.tokens.json report present");

    const r54StrDir = join(scratch, "r54-css-str");
    mkdirSync(r54StrDir, { recursive: true });
    writeFileSync(
      join(r54StrDir, "styles.css"),
      [
        "@theme { --color-brandPrimary: #1d4ed8; --spacing-cardGap: 16px; }",
        ":root { --unused-css: #ff0000; }",
        '.badge::before { content: "var(--unused-css)"; }',
      ].join("\n") + "\n"
    );
    writeFileSync(
      join(r54StrDir, "Card.tsx"),
      [
        'import styled from "styled-components";',
        'const Box = styled.div`/* var(--unused-css) */ .x::before { content: "var(--unused-css)"; }`;',
        'export const Card = () => <div className="bg-brandPrimary gap-cardGap" />;',
      ].join("\n") + "\n"
    );
    const r54StrRes = scanTarget(r54StrDir);
    assert.equal(r54StrRes.drift.colorTokenRefs, 1, "R54 #8: only the real bg-brandPrimary @theme ref may count in colorTokenRefs (strings/comments contribute 0)");
    assert.ok(r54StrRes.drift.semanticOrphansSample.includes("--unused-css"), "R54 #8: --unused-css only referenced in strings/comments must be reported orphan");
    assert.ok(!r54StrRes.drift.semanticOrphansSample.includes("--color-brandPrimary"), "R54 #8: mixed-case @theme bg-brandPrimary must be marked used");
    assert.ok(!r54StrRes.drift.semanticOrphansSample.includes("--spacing-cardGap"), "R54 #8: mixed-case @theme gap-cardGap must be marked used");

    const r54StrNoTwDir = join(scratch, "r54-css-str-notw");
    mkdirSync(r54StrNoTwDir, { recursive: true });
    writeFileSync(
      join(r54StrNoTwDir, "styles.css"),
      [
        "@theme { --color-brandPrimary: #1d4ed8; --spacing-cardGap: 16px; }",
        ":root { --unused-css: #ff0000; }",
        '.badge::before { content: "var(--unused-css)"; }',
      ].join("\n") + "\n"
    );
    writeFileSync(
      join(r54StrNoTwDir, "Card.tsx"),
      [
        'import styled from "styled-components";',
        'const Box = styled.div`/* var(--unused-css) */ .x::before { content: "var(--unused-css)"; }`;',
        'export const Card = () => <div className="gap-cardGap" />;',
      ].join("\n") + "\n"
    );
    assert.equal(scanTarget(r54StrNoTwDir).drift.colorTokenRefs, 0, "R54 #8: content:'var(...)' and CSS-in-JS comment/string must not boost colorTokenRefs");

    // Round 55 (#4 numeric-suffixed tokens + #5 mode $extends neutral + #7 TSX braceExprs + #8 uppercase CSS/TW):
    const r55NumContrast = analyzeDtcgModesAndContrast({
      light: {
        surface: {
          bg: { $type: "color", $value: "#ffffff" },
          text: { $type: "color", $value: "#111111" },
          text2: { $type: "color", $value: "#555555" },
          fg1: { $type: "color", $value: "#666666" },
          border2: { $type: "color", $value: "#dddddd" },
        },
      },
      dark: {
        surface: {
          bg: { $type: "color", $value: "#111111" },
          text: { $type: "color", $value: "#ffffff" },
          text2: { $type: "color", $value: "#aaaaaa" },
          fg1: { $type: "color", $value: "#999999" },
          border2: { $type: "color", $value: "#333333" },
        },
      },
    });
    assert.equal(r55NumContrast.contrast.pairsEvaluated, 6, "R55 #4: surface.text2/fg1 must pair only with surface.bg across light/dark");
    assert.equal(r55NumContrast.contrast.wcagFailures, 0, "R55 #4: numeric-suffixed fg/non-fill tokens must not trigger false Floor contrast failures");

    const r55SingleExtIssues = [];
    const r55SingleExt = resolveDtcgExtends(
      { card: { bg: { $type: "color", $value: "#ffffff" }, fg: { $type: "color", $value: "#111111" } }, dark: { card: { $extends: "{card}", fg: { $value: "#eeeeee" } } } },
      r55SingleExtIssues
    );
    assert.equal(r55SingleExtIssues.length, 0, "R55 #5: single-file dark.card extending neutral {card} must not fail circular_extends");
    assert.equal(r55SingleExt.dark.card.bg.$value, "#ffffff", "R55 #5: inherited root card.bg present in dark.card");

    const r55MultiExtDir = join(scratch, "r55-multi-ext");
    mkdirSync(r55MultiExtDir, { recursive: true });
    writeFileSync(
      join(r55MultiExtDir, "tokens.base.json"),
      JSON.stringify({ card: { bg: { $type: "color", $value: "#ffffff" }, fg: { $type: "color", $value: "#111111" } } })
    );
    writeFileSync(
      join(r55MultiExtDir, "tokens.dark.json"),
      JSON.stringify({ card: { $extends: "{card}", fg: { $value: "#eeeeee" } }, panel: { $extends: "#/card", bg: { $value: "#000000" } } })
    );
    const r55MultiExtScan = scanTarget(r55MultiExtDir);
    assert.equal(r55MultiExtScan.dtcg.blockingIssues.length, 0, "R55 #5: multi-file dark.card extending {card} / #/card must not fail circular_extends");

    const r55RealCycleDir = join(scratch, "r55-real-cycle");
    mkdirSync(r55RealCycleDir, { recursive: true });
    writeFileSync(join(r55RealCycleDir, "tokens.dark.json"), JSON.stringify({ card: { $extends: "{card}", bg: { $value: "#111111" } } }));
    const r55RealCycleScan = scanTarget(r55RealCycleDir);
    assert.ok(r55RealCycleScan.dtcg.blockingIssues.some((iss) => /circular_extends/i.test(iss.type)), "R55 #5: genuine self-cycle without base must still fail");

    const r55TsxCaseDir = join(scratch, "r55-tsx-case");
    mkdirSync(r55TsxCaseDir, { recursive: true });
    writeFileSync(
      join(r55TsxCaseDir, "App.tsx"),
      [
        "export const App = () => (",
        "  <><p>/* note</p>",
        '  <div className="p-[13PX] bg-[OKLCH(0.6_0.2_250)] [Color:#ff0000]" style={{ color: "#ff00aa", padding: "13PX" }} />',
        "  <p>*/</p></>",
        ");",
      ].join("\n") + "\n"
    );
    const r55TsxCaseScan = scanTarget(r55TsxCaseDir);
    assert.equal(r55TsxCaseScan.drift.hardcodedColorHits, 1, "R55 #7/#8: TSX /* in JSX text must not blind hardcoded color check");
    assert.equal(r55TsxCaseScan.drift.offGridSpacingHits, 1, "R55 #7/#8: uppercase 13PX in TSX style must count off-grid spacing");
    assert.equal(r55TsxCaseScan.drift.tailwind.arbitraryColors, 2, "R55 #8: uppercase OKLCH/[Color:...] must count twArbitraryColors=2");
    assert.equal(r55TsxCaseScan.drift.tailwind.arbitrarySpacing, 1, "R55 #8: uppercase p-[13PX] must count twArbitrarySpacing=1");

    // R56 A2-M4: multiline custom property value in JSX style object
    const r56M4Dir = join(scratch, "r56-m4-multiline-var");
    mkdirSync(r56M4Dir, { recursive: true });
    writeFileSync(
      join(r56M4Dir, "App.tsx"),
      "export const Vars = () => <div style={{\n  '--brand':\n    '#ff00aa',\n  color: '#00aa11',\n}} />;\n",
    );
    const r56M4Scan = scanTarget(r56M4Dir);
    assert.equal(r56M4Scan.drift.hardcodedColorHits, 1, "R56 A2-M4: multiline '--brand' custom prop skips while real color property counts 1");

    // R56 A2-M5: tokenized Tailwind arbitrary colors must count token refs and not drift
    const r56M5Dir = join(scratch, "r56-m5-tw-tokenized");
    mkdirSync(r56M5Dir, { recursive: true });
    writeFileSync(
      join(r56M5Dir, "App.tsx"),
      '<button className="bg-[hsl(var(--primary))] text-[oklch(var(--fg))] border-[color-mix(in_srgb,var(--a),transparent)]">Ok</button>\n',
    );
    const r56M5Scan = scanTarget(r56M5Dir);
    assert.ok(r56M5Scan.drift.colorTokenRefs >= 1, "R56 A2-M5: tokenized arbitrary color must increment colorTokenRefs");
    assert.equal(r56M5Scan.drift.tailwind.arbitraryColors, 0, "R56 A2-M5: tokenized arbitrary colors must not count twArbitraryColors");
    assert.equal(r56M5Scan.drift.tokenCompliancePct, 100, "R56 A2-M5: tokenized arbitrary colors preserve tokenCompliancePct === 100");
    assert.equal(
      r56M5Scan.ciFindings.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length,
      0,
      "R56 A2-M5: tokenized arbitrary colors must not emit dsaf/tailwind-arbitrary CI finding",
    );

    // R56 A2-M6: subgroup $extends inherits ancestor $type through extension chain
    const r56M6Dir = join(scratch, "r56-m6-extends-type");
    mkdirSync(r56M6Dir, { recursive: true });
    writeFileSync(
      join(r56M6Dir, "tokens.json"),
      JSON.stringify({
        color: {
          $type: "color",
          base: { bg: { $value: "#ffffff" }, fg: { $value: "#111111" } },
        },
        dark: {
          color: { $extends: "{color.base}", accent: { $value: "#222222" } },
        },
      }),
    );
    const r56M6Scan = scanTarget(r56M6Dir);
    assert.equal(r56M6Scan.dtcg.blockingIssues.length, 0, "R56 A2-M6: subgroup $extends chain must inherit ancestor $type without blocking issues");
    assert.equal(r56M6Scan.dtcg.missingTypeIssues.length, 0, "R56 A2-M6: extended group siblings must inherit ancestor $type");
    assert.equal(r56M6Scan.dtcg.typedCount, r56M6Scan.dtcg.tokenCount, "R56 A2-M6: all tokens including extended group inherit $type");

    // R56 A2-M7: @supports / @container spacing preludes masked out of off-grid spacing scan
    const r56M7Dir = join(scratch, "r56-m7-supports-spacing");
    mkdirSync(r56M7Dir, { recursive: true });
    writeFileSync(
      join(r56M7Dir, "styles.css"),
      "@supports (gap: 13px) {\n  .a { gap: 16px; }\n}\n@container (min-width: 391px) {\n  .b { padding: 16px; }\n}\n",
    );
    writeFileSync(
      join(r56M7Dir, "Card.tsx"),
      "import styled from 'styled-components';\nexport const Card = styled.div`\n  @supports (gap: 13px) { gap: 16px; }\n  @container (min-width: 391px) { padding: 16px; }\n`;\n",
    );
    const r56M7Scan = scanTarget(r56M7Dir);
    assert.equal(r56M7Scan.drift.offGridSpacingHits, 0, "R56 A2-M7: @supports/@container preludes in CSS and styled-components must not emit off-grid spacing hits");

    // R56 A2-L1: cross-file alias typedCount reflects combined merged resolution
    const r56L1Dir = join(scratch, "r56-l1-crossfile-type");
    mkdirSync(r56L1Dir, { recursive: true });
    writeFileSync(
      join(r56L1Dir, "tokens.base.json"),
      JSON.stringify({ color: { $type: "color", primary: { $value: "#111111" } } }),
    );
    writeFileSync(
      join(r56L1Dir, "tokens.semantic.json"),
      JSON.stringify({ btn: { bg: { $value: "{color.primary}" } } }),
    );
    const r56L1Scan = scanTarget(r56L1Dir);
    assert.equal(r56L1Scan.dtcg.tokenCount, 2, "R56 A2-L1: 2 total tokens across files");
    assert.equal(r56L1Scan.dtcg.typedCount, 2, "R56 A2-L1: cross-file alias token inherits $type in combined typedCount");
    assert.equal(r56L1Scan.dtcg.missingTypeIssues.length, 0, "R56 A2-L1: no missingTypeIssues when combined alias resolves $type");

    // R56 A2-L2: createGlobalStyle custom properties register in definedVars & orphan checks; ${...} interpolations do not
    const r56L2Dir = join(scratch, "r56-l2-global-style");
    mkdirSync(r56L2Dir, { recursive: true });
    writeFileSync(
      join(r56L2Dir, "global.tsx"),
      "import { createGlobalStyle, styled } from 'styled-components';\nexport const Global = createGlobalStyle`\n  :root { --brand-used: #111111; --brand-orphan: #222222; }\n  body { color: var(--brand-used); }\n`;\nexport const Fake = styled.div`content: \"${x ? '--fake: 1' : ''}\"; color: var(--brand-used);`;\n",
    );
    const r56L2Scan = scanTarget(r56L2Dir);
    assert.equal(r56L2Scan.drift.definedCssVariables, 2, "R56 A2-L2: createGlobalStyle --brand-used/--brand-orphan register without counting ${...} --fake");
    assert.equal(r56L2Scan.drift.semanticOrphanCount, 1, "R56 A2-L2: only --brand-orphan counts as orphan (not ${...} --fake)");
    assert.ok(!r56L2Scan.drift.semanticOrphansSample.includes("--fake"), "R56 A2-L2 negative: ${...} interpolation must not emit --fake orphan");

    // R57 (A2-H1 zero-alpha/exempt tokens, A2-L2 light-dark/color-mix $type inference, A2-L3 non-style JS color exclusion, A4-H3 .ts cast):
    const r57L2 = validateDtcgTokens({
      brand: {
        lightBg: { $type: "color", $value: "#ffffff" },
        darkBg: { $type: "color", $value: "#111111" },
        autoBg: { $value: "light-dark({brand.lightBg}, {brand.darkBg})" },
        mixed: { $value: "color-mix(in oklch, {brand.lightBg} 70%, {brand.darkBg})" },
      },
    });
    assert.equal(r57L2.missingTypeIssues.length, 0, "R57 A2-L2: light-dark()/color-mix() referencing color aliases must infer $type='color'");
    assert.equal(r57L2.typedCount, 4, "R57 A2-L2: all 4 tokens must have inferred color type");

    const r57UiDir = join(scratch, "r57-ui-color");
    mkdirSync(r57UiDir, { recursive: true });
    writeFileSync(
      join(r57UiDir, "Data.tsx"),
      [
        'const paletteConfig = { accent: "#112233", bg: "rgb(1, 2, 3)" };',
        'export const Card = () => <div className="p-4">{paletteConfig.accent}</div>;',
      ].join("\n") + "\n"
    );
    writeFileSync(
      join(r57UiDir, "Comp.svelte"),
      [
        "<script>",
        'const themeHex = "#445566";',
        "</script>",
        '<div style="color: var(--fg)">{themeHex}</div>',
      ].join("\n") + "\n"
    );
    writeFileSync(
      join(r57UiDir, "Cast.ts"),
      [
        "export const castFn = (raw: unknown) => {",
        '  const el = <HTMLElement>raw; // dsaf-ignore dsaf/important-override -- intentional dom cast comment',
        '  const y = <Record<string, any>>raw;',
        '  const s = "color: #abcdef !important";',
        "  return { el, y, s };",
        "};",
      ].join("\n") + "\n"
    );
    writeFileSync(
      join(r57UiDir, "StyleHit.tsx"),
      [
        'import styled from "styled-components";',
        "const Box = styled.div`${borderMixin('#ff00aa')} color: #223344;`;",
        'export const Inline = () => <div style={{ color: "#334455" }} />;',
      ].join("\n") + "\n"
    );
    const r57UiScan = scanTarget(r57UiDir);
    assert.equal(r57UiScan.drift.hardcodedColorHits, 3, "R57 A2-L3: non-style JS/script hex must be ignored while styled.div + inline style count cleanly (3)");
    assert.equal(r57UiScan.drift.importantOverrides, 0, "R57 A4-H3: .ts cast <HTMLElement> must not expose JS string !important");

    // R58 (A2-M light-dark quoted parens, A2-M multi-token twArbColorRe, A2-L multiline style attr offset, A2-L Less @padding var):
    {
      const r58LdTree = {
        dark: { secret: { $type: "color", $value: "#111111" } },
        light: { pub: { $type: "color", $value: "#ffffff" } },
        x: { $type: "color", $value: 'light-dark(var(--x, "a)b"), {secret})' },
      };
      assert.equal(validateDtcgTokens(r58LdTree).blockingIssues.length, 0, "R58 A2-M: quoted ')' in light-dark first branch must keep dark mode hint");
      const r58ContrastTree = {
        surface: { $type: "color", bg: { $value: "#ffffff" } },
        text: { $type: "color", primary: { $value: 'light-dark(var(--a, "x)y"), #000000)' } },
      };
      assert.equal(analyzeDtcgModesAndContrast(r58ContrastTree).contrast.pairsEvaluated, 1, "R58 A2-M: quoted ')' in light-dark must still evaluate dark contrast pair");

      const r58ScanDir = join(scratch, "r58-scan");
      mkdirSync(r58ScanDir, { recursive: true });
      writeFileSync(
        join(r58ScanDir, "Tw.tsx"),
        'export const X = () => <div className="shadow-[0_2px_8px_#123456] border-[2px_solid_#ef4444] bg-[linear-gradient(90deg,#1d4ed8,#dc2626)] text-[14px] bg-[url(\'#grad\')] border-[2px_solid_var(--b)]" />;\n'
      );
      writeFileSync(join(r58ScanDir, "tw.css"), ".card { @apply shadow-[0_2px_8px_#123456]; }\n");
      writeFileSync(join(r58ScanDir, "ml.html"), '<div style="color: #1d4ed8;\n  padding: 13px;\n">Hi</div>\n');
      writeFileSync(
        join(r58ScanDir, "Less.vue"),
        '<template><div class="a">Hi</div></template>\n<style lang="less">\n.a:focus {\n  @padding: 13px;\n  @width: 100vw;\n  @outline: none;\n  @transition: all 0.2s;\n}\n</style>\n'
      );

      const twTsxRes = scanTarget(join(r58ScanDir, "Tw.tsx"));
      assert.equal(twTsxRes.drift.tailwind.arbitraryColors, 3, "R58 A2-M: multi-token Tailwind arbitrary colors must all be flagged");
      assert.equal(twTsxRes.drift.hardcodedColorHits, 0, "R58 A2-M: multi-token Tailwind arbitrary colors must not double-count as CSS hardcodedColorHits");

      const twCssRes = scanTarget(join(r58ScanDir, "tw.css"));
      assert.equal(twCssRes.drift.tailwind.arbitraryColors, 1, "R58 A2-M: CSS @apply multi-token shadow-[#123456] must flag once");
      assert.equal(twCssRes.drift.hardcodedColorHits, 0, "R58 A2-M: @apply shadow-[..._#123456] must not double-count in hardcodedColorHits");

      const mlRes = scanTarget(join(r58ScanDir, "ml.html")).ciFindings.active.map((f) => `${f.ruleId}@${f.line}`);
      assert.deepEqual(mlRes, ["dsaf/hardcoded-color@1", "dsaf/off-grid-spacing@2"], "R58 A2-L: multiline style attr must report off-grid-spacing on line 2");

      const lessRes = scanTarget(join(r58ScanDir, "Less.vue")).ciFindings.active;
      assert.equal(lessRes.length, 0, "R58 A2-L: Less @padding variable definition must not trigger off-grid-spacing");
    }

    // R59 #4 (group with child named 'value' across merge), #5 ($extensions['com.figma.modes']), #7 (partial-var color-mix):
    {
      const r59ValGroupDir = join(scratch, "r59-value-child-group");
      mkdirSync(r59ValGroupDir, { recursive: true });
      writeFileSync(
        join(r59ValGroupDir, "base.tokens.json"),
        JSON.stringify({ color: { $type: "color", metric: { value: { $value: "#ff0000" }, delta: { $value: "#00ff00" } } } })
      );
      writeFileSync(
        join(r59ValGroupDir, "ext.tokens.json"),
        JSON.stringify({ color: { metric: { gamma: { $value: "#0000ff" } } } })
      );
      const r59ValGroupRes = scanTarget(r59ValGroupDir);
      assert.equal(r59ValGroupRes.dtcg.tokenCount, 3, "R59 #4: all 3 tokens under metric group must be counted");
      assert.equal(r59ValGroupRes.dtcg.typedCount, 2, "R59 #4: metric group with 'value' child must inherit $type='color' for value and delta across merge");
      assert.deepEqual(
        r59ValGroupRes.dtcg.missingTypeIssues.map((i) => i.path),
        ["color.metric.gamma"],
        "R59 #4: only untyped gamma from ext.tokens.json may report missing_type",
      );

      const r59FigmaModesDir = join(scratch, "r59-com-figma-modes");
      mkdirSync(r59FigmaModesDir, { recursive: true });
      writeFileSync(
        join(r59FigmaModesDir, "tokens.tokens.json"),
        JSON.stringify({
          color: {
            $type: "color",
            surface: { $value: "#ffffff", $extensions: { "com.figma.modes": { dark: "#0f172a" } } },
            text: { $value: "#111111", $extensions: { "com.figma.modes": { dark: "#1e293b" } } },
          },
        })
      );
      const r59ModesRes = scanTarget(r59FigmaModesDir);
      assert.equal(r59ModesRes.dtcgModes.parity.hasModes, true, "R59 #5: $extensions['com.figma.modes'] must enable mode parity");
      assert.equal(r59ModesRes.dtcgModes.parity.darkCount, 2, "R59 #5: dark mode count must be 2");
      assert.ok(r59ModesRes.dtcgModes.contrast.wcagFailures > 0, "R59 #5: low-contrast dark mode pair must fail WCAG check");

      const r59MixDir = join(scratch, "r59-partial-var-colormix");
      mkdirSync(r59MixDir, { recursive: true });
      writeFileSync(join(r59MixDir, "x.css"), ':root { --a: #1d4ed8; }\n.x { color: color-mix(in srgb, var(--a) 50%, oklch(0.6 0.2 30)); }\n');
      writeFileSync(join(r59MixDir, "X.tsx"), '<div className="text-[color-mix(in_srgb,var(--a),oklch(0.6_0.2_30))]" />\n');
      writeFileSync(join(r59MixDir, "Ok.tsx"), '<div className="border-[color-mix(in_srgb,var(--a),transparent)]" />\n');
      writeFileSync(join(r59MixDir, "ok.css"), ':root { --a: #1d4ed8; }\n.ok { color: color-mix(in srgb, var(--a), transparent); }\n');
      const r59MixActive = scanTarget(r59MixDir).ciFindings.active.filter((f) => f.tier === "reflex");
      assert.equal(r59MixActive.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 1, "R59 #7: CSS partial-var color-mix must emit 1 hardcoded-color");
      assert.equal(r59MixActive.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length, 1, "R59 #7: TW partial-var color-mix must emit 1 tailwind-arbitrary");
      assert.equal(r59MixActive.length, 2, "R59 #7: tokenized Ok.tsx/ok.css must stay clean");
    }

    // R60 #3 (<style jsx>), #4 (legacy value: { value, unit }), #9 (.css --icon-hint: <svg>), #10 (var-alpha color fns):
    {
      const r60DimDir = join(scratch, "r60-dim-obj");
      mkdirSync(r60DimDir, { recursive: true });
      writeFileSync(
        join(r60DimDir, "sd.tokens.json"),
        JSON.stringify({
          spacing: {
            sm: { type: "dimension", value: "8px" },
            md: { type: "dimension", value: { value: 16, unit: "px" } },
          },
          comp: { pad: { type: "dimension", value: "{spacing.md}" } },
        })
      );
      const r60DimRes = scanTarget(r60DimDir);
      assert.equal(r60DimRes.dtcg.tokenCount, 3, "R60 #4: dimension { value, unit } leaf and alias must total 3 tokens");
      assert.equal(r60DimRes.dtcg.blockingIssues.length, 0, "R60 #4: {spacing.md} alias to { value, unit } leaf must resolve");
      assert.equal(r60DimRes.ciFindings.counts.floor, 0, "R60 #4: zero dsaf/dtcg-unresolved-ref Floor findings expected");
      assert.equal(r60DimRes.dtcg.valueIssues.length, 0, "R60 #4: a legacy-only (Style Dictionary) file is not a mixed DTCG file");

      // DTCG value validation (dsaf/dtcg-invalid-color, -invalid-dimension, -type-mismatch, -missing-type, -legacy-key):
      // one finding per defect, both value syntaxes clean when well-formed.
      const dvDir = join(scratch, "dtcg-value-validation");
      mkdirSync(dvDir, { recursive: true });
      writeFileSync(
        join(dvDir, "tokens.json"),
        JSON.stringify({
          color: {
            $type: "color",
            blue: { 600: { $value: "#1d4ed8" }, bad: { $value: "#1d4ed" } },
            obj: { $value: { colorSpace: "srgb", components: [0.11, 0.31, 0.85], alpha: 1, hex: "#1d4ed8" } },
            badObj: { $value: { colorSpace: "cmyk", components: [0, 0, 0] } },
            legacy: { value: "#1d4ed8", type: "color" },
          },
          space: {
            $type: "dimension",
            zero: { $value: 0 },
            px: { $value: "16px" },
            obj: { $value: { value: 1, unit: "rem" } },
            sm: { $value: "sixteen" },
            badUnit: { $value: { value: 16, unit: "em" } },
            md: { $value: "{color.blue.600}" },
            lg: { $value: "{space.obj}" },
          },
          untyped: { $value: "#ffffff" },
        })
      );
      const dvRes = scanTarget(dvDir);
      const dvIds = (id) => dvRes.ciFindings.active.filter((f) => f.ruleId === id).map((f) => f.message);
      assert.equal(dvIds("dsaf/dtcg-invalid-color").length, 2, `DTCG value: 5-digit hex + unknown colorSpace: ${JSON.stringify(dvIds("dsaf/dtcg-invalid-color"))}`);
      assert.match(dvIds("dsaf/dtcg-invalid-color").join("\n"), /'color\.blue\.bad': "#1d4ed" \(5-digit hex/);
      assert.equal(dvIds("dsaf/dtcg-invalid-dimension").length, 2, `DTCG value: "sixteen" + unit em: ${JSON.stringify(dvIds("dsaf/dtcg-invalid-dimension"))}`);
      assert.deepEqual(dvIds("dsaf/dtcg-type-mismatch").length, 1);
      assert.match(dvIds("dsaf/dtcg-type-mismatch")[0], /'space\.md'.*'dimension'.*\{color\.blue\.600\}.*'color'/);
      assert.equal(dvIds("dsaf/dtcg-missing-type").length, 1);
      assert.match(dvIds("dsaf/dtcg-missing-type")[0], /'untyped'/);
      assert.equal(dvIds("dsaf/dtcg-legacy-key").length, 1);
      assert.match(dvIds("dsaf/dtcg-legacy-key")[0], /'color\.legacy'.*"value", "type"/);
      assert.equal(dvRes.dtcg.blockingIssues.length, 0, "DTCG value issues must not leak into blockingIssues");
      assert.equal(dtcgColorValueProblem("rgb(300 0 0)") !== null, true, "rgb() channel above 255 is invalid");
      assert.equal(dtcgColorValueProblem("#12") !== null && dtcgColorValueProblem("#ggg") !== null && dtcgColorValueProblem("") !== null, true);
      assert.equal(dtcgColorValueProblem({ colorSpace: "srgb", components: [1, 1] }) !== null, true, "2 components are invalid");
      assert.equal(dtcgColorValueProblem({ colorSpace: "srgb", components: [1, "x", 1] }) !== null, true, "non-numeric component is invalid");
      assert.equal(dtcgColorValueProblem("color-mix(in srgb, {color.blue.600} 50%, white)"), null, "embedded aliases are not judged");
      assert.equal(dtcgDimensionValueProblem({ value: "16", unit: "px" }) !== null, true, "string dimension value is invalid");

      const r60JsxStyleDir = join(scratch, "r60-style-jsx");
      mkdirSync(r60JsxStyleDir, { recursive: true });
      writeFileSync(
        join(r60JsxStyleDir, "Hero.tsx"),
        [
          "export function Hero() {",
          "  return (",
          "    <div>",
          "      <style jsx>{`",
          "        /* .dead { transition: all 200ms; outline: none; color: red !important; } */",
          "        /* dsaf-ignore dsaf/important-override -- intentional styled-jsx override */",
          "        .btn { color: var(--brand) !important; }",
          "      `}</style>",
          "    </div>",
          "  );",
          "}",
        ].join("\n") + "\n"
      );
      const r60JsxRes = scanTarget(r60JsxStyleDir);
      assert.equal(r60JsxRes.ciFindings.active.length, 0, "R60 #3: <style jsx> comment must be stripped and dsaf-ignore waiver honored");
      assert.equal(r60JsxRes.ciFindings.counts.waived, 1, "R60 #3: 1 waived important-override inside <style jsx>");

      const r60CssSvgDir = join(scratch, "r60-css-svg-allowjsx");
      mkdirSync(r60CssSvgDir, { recursive: true });
      writeFileSync(
        join(r60CssSvgDir, "app.css"),
        [
          ":root { --icon-hint: <svg>; }",
          "/* .bad { transition: all 200ms; color: #ff00aa; } */",
          "/* dsaf-ignore dsaf/important-override -- intentional modal override */",
          ".btn { content: var(--icon-hint); color: var(--fg) !important; }",
        ].join("\n") + "\n"
      );
      const r60CssSvgRes = scanTarget(r60CssSvgDir);
      assert.equal(r60CssSvgRes.ciFindings.active.length, 0, "R60 #9: --icon-hint: <svg>; in CSS must not trap comments or drop waiver");
      assert.equal(r60CssSvgRes.ciFindings.counts.waived, 1);

      const r60AlphaDir = join(scratch, "r60-var-alpha-colors");
      mkdirSync(r60AlphaDir, { recursive: true });
      writeFileSync(
        join(r60AlphaDir, "bad.css"),
        [
          ".a { color: rgba(255, 0, 170, var(--alpha)); }",
          ".b { color: oklch(0.6 0.2 30 / var(--alpha)); }",
          ".c { color: rgb(from #ff00aa r g b / var(--alpha)); }",
          ".d { color: hsl(var(--primary) / 0.5); border-color: oklch(from var(--brand) l c h / 0.5); }",
        ].join("\n") + "\n"
      );
      writeFileSync(
        join(r60AlphaDir, "Bad.tsx"),
        '<div className="bg-[rgba(255,0,170,var(--alpha))] bg-[oklch(0.6_0.2_30/var(--alpha))] bg-[rgb(from_#ff00aa_r_g_b/var(--alpha))] text-[hsl(var(--primary)/0.5)]" />\n'
      );
      const r60AlphaActive = scanTarget(r60AlphaDir).ciFindings.active.filter((f) => f.tier === "reflex");
      assert.ok(
        r60AlphaActive.some((f) => f.file === "bad.css" && f.line === 1 && f.ruleId === "dsaf/hardcoded-color") &&
          r60AlphaActive.some((f) => f.file === "bad.css" && f.line === 2 && f.ruleId === "dsaf/hardcoded-color") &&
          r60AlphaActive.some((f) => f.file === "bad.css" && f.line === 3 && f.ruleId === "dsaf/hardcoded-color") &&
          !r60AlphaActive.some((f) => f.file === "bad.css" && f.line === 4),
        "R60 #10: CSS rgba/oklch/rgb-from-hex with only var(--alpha) must trigger hardcoded-color while tokenized line 4 stays clean",
      );
      const r60TwAlpha = r60AlphaActive.filter((f) => f.file === "Bad.tsx");
      assert.equal(r60TwAlpha.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length, 3, "R60 #10: TW rgba/oklch/rgb-from-hex var-alpha must emit 3 tailwind-arbitrary");
      assert.equal(r60TwAlpha.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 0);

      // R61 (#7/#10/#13/#14/#16/#17/#18/#24):
      const r61RelDir = join(scratch, "r61-rel-color");
      mkdirSync(r61RelDir, { recursive: true });
      writeFileSync(
        join(r61RelDir, "app.css"),
        ".a { color: rgb(from #ff00aa r g b / 0.5); }\n.b { color: oklch(from #1d4ed8 l c h / var(--alpha)); }\n"
      );
      const r61RelRes = scanTarget(r61RelDir);
      assert.equal(r61RelRes.drift.hardcodedColorHits, 2, "R61 #13: relative color functions enclosing hex must not double-count");
      assert.equal(r61RelRes.ciFindings.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 2);

      const r61CssInJsDir = join(scratch, "r61-styled-generics");
      mkdirSync(r61CssInJsDir, { recursive: true });
      writeFileSync(
        join(r61CssInJsDir, "Comp.tsx"),
        [
          "const A = styled<Props>(Btn)`",
          "  --local-bg: #ffffff;",
          "  #feed { display: grid; }",
          "  padding: 13px;",
          "`;",
          "const B = styled<Props>.div({ padding: 17 });",
          "const C = styled<Props>(Btn)({ margin: 11 });",
          'const D = styled["div"]({ gap: 15 });',
          'export const Card = () => <div sx={{ padding: 13 }} css={{ margin: 17 }} style={{ ["--tok" as string]: "#112233", [`--tok2`]: "#445566" }} />;',
        ].join("\n") + "\n"
      );
      const r61StyledRes = scanTarget(r61CssInJsDir);
      assert.equal(r61StyledRes.drift.definedCssVariables, 3, "R61 #14/#10: styled<Props>(Btn) --local-bg plus computed/template --tok/--tok2 keys must count");
      assert.equal(r61StyledRes.drift.offGridSpacingHits, 6, "R61 #14/#18: 4 styled spacing + sx + css={{ margin: 17 }} must total 6");
      assert.equal(r61StyledRes.drift.hardcodedColorHits, 0, "R61 #14/#10: #feed in styled<Props>(Btn) and computed --tok/--tok2 must not FP");

      const r61PrimDir = join(scratch, "r61-prim-leak");
      mkdirSync(r61PrimDir, { recursive: true });
      writeFileSync(
        join(r61PrimDir, "tokens.css"),
        ":root {\n  --blue-500: #1d4ed8;\n  --brand: var(--blue-500);\n}\n.btn { color: var(--brand); }\n"
      );
      assert.deepEqual(scanTarget(r61PrimDir).drift.primitiveLeakVariables, [], "R61 #16: semantic alias --brand referencing --blue-500 in :root must not leak");
      writeFileSync(join(r61PrimDir, "btn.css"), ".raw { color: var(--blue-500); }\n");
      assert.deepEqual(scanTarget(r61PrimDir).drift.primitiveLeakVariables, ["--blue-500"], "R61 #16: direct component consumption of --blue-500 must still report");

      const r61TwSvgDir = join(scratch, "r61-tw-shadows-svg");
      mkdirSync(r61TwSvgDir, { recursive: true });
      writeFileSync(
        join(r61TwSvgDir, "Shadows.tsx"),
        [
          'export const S = () => <svg className="shadow-[#111111] drop-shadow-[#222222] inset-shadow-[#ff00aa] text-shadow-[#00ff00]"><foreignObject><div className="bg-[#112233]" /></foreignObject></svg>;',
        ].join("\n") + "\n"
      );
      const r61ShadRes = scanTarget(r61TwSvgDir);
      assert.equal(r61ShadRes.drift.tailwind.arbitraryColors, 5, "R61 #17/#7: inset-shadow/text-shadow and <svg>/<foreignObject> TW colors must count");
      assert.equal(r61ShadRes.drift.hardcodedColorHits, 0);

      const r61LdDir = join(scratch, "r61-ld-var-fb");
      mkdirSync(r61LdDir, { recursive: true });
      writeFileSync(join(r61LdDir, "ld.css"), ".c { color: light-dark(var(--light, rgb(255, 255, 255)), var(--dark, rgb(0, 0, 0))); }\n");
      assert.equal(scanTarget(r61LdDir).drift.hardcodedColorHits, 0, "R61 #24: light-dark var() fallbacks must not emit hardcoded-color");

      // R62 #9 & #10: srgb [2, 2, 2] integer 0..255 scaling + $root DTCG directory discovery
      assert.deepEqual(
        resolveColorRgba({ colorSpace: "srgb", components: [2, 2, 2] }),
        [2, 2, 2, 1],
        "R62 #10: integer [2, 2, 2] in srgb must resolve as 0..255 near-black, not #ffffff"
      );
      assert.deepEqual(
        resolveColorRgba({ colorSpace: "srgb", components: [1, 1, 1] }),
        [255, 255, 255, 1],
        "R62 #10: [1, 1, 1] in srgb must still resolve as 0..1 white"
      );
      assert.deepEqual(
        resolveColorRgba({ colorSpace: "srgb", components: [1.5, 0.2, 0.1] }),
        [255, 51, 26, 1],
        "R62 #10: fractional [1.5, 0.2, 0.1] in srgb must scale in 0..1 space"
      );
      const r62RootDir = join(scratch, "r62-root-dtcg-dir");
      mkdirSync(r62RootDir, { recursive: true });
      writeFileSync(
        join(r62RootDir, "tokens.json"),
        JSON.stringify({ button: { primary: { $root: { $type: "color", $value: "#0055aa" } } } })
      );
      const r62RootAudit = scanTarget(r62RootDir);
      assert.equal(r62RootAudit.filesScanned.tokenJson, 1, "R62 #9: scanTarget directory scan must discover $root-only DTCG file");
      assert.equal(r62RootAudit.dtcg.tokenCount, 1, "R62 #9: scanTarget directory scan must audit $root-only DTCG tokens");
    }

    // R63 #7 ($root + value sibling, singleValueGroup.value.$root, metric.value.$ref), #9 (direct tokens/ root dir), #11 (findTokenOrigin i=segs.length):
    {
      const r63ShapesDir = join(scratch, "r63-shapes");
      mkdirSync(r63ShapesDir, { recursive: true });
      writeFileSync(
        join(r63ShapesDir, "tokens.json"),
        JSON.stringify({
          palette: { brand: { $type: "color", $value: "#1d4ed8" } },
          card: { value: 12, primary: { $root: { $type: "color", $value: "#2563eb" } } },
          singleValueGroup: { value: { $root: { $type: "color", $value: "#0f172a" } } },
          metric: { value: { $ref: "#/palette/brand/$value" } },
        })
      );
      const r63ShapesRes = scanTarget(r63ShapesDir);
      assert.equal(r63ShapesRes.dtcg.tokenCount, 4, "R63 #7: card.primary.$root, singleValueGroup.value.$root, and metric.value.$ref must all count");
      assert.equal(r63ShapesRes.dtcg.aliasCount, 1, "R63 #7: metric.value.$ref must resolve as alias");
      assert.equal(r63ShapesRes.dtcg.blockingIssues.length, 0);

      const r63TokRoot = join(scratch, "r63-dir", "tokens");
      mkdirSync(r63TokRoot, { recursive: true });
      writeFileSync(join(r63TokRoot, "colors.json"), JSON.stringify({ color: { brand: { $type: "color", $value: "#1d4ed8" } } }));
      const r63DirRes = scanTarget(r63TokRoot);
      assert.equal(r63DirRes.filesScanned.tokenJson, 1, "R63 #9: direct tokens/ target must discover plain colors.json");
      assert.equal(r63DirRes.dtcg.tokenCount, 1);

      const r63OriginDir = join(scratch, "r63-origin");
      mkdirSync(r63OriginDir, { recursive: true });
      writeFileSync(
        join(r63OriginDir, "base.tokens.json"),
        JSON.stringify({ card: { $root: { $type: "color", $value: "#ffffff" }, border: { $type: "color", $value: "#cccccc" } } })
      );
      writeFileSync(
        join(r63OriginDir, "dark.tokens.json"),
        JSON.stringify({ dark: { card: { $extends: "{card}", $root: { $value: "#111111" }, border: { $value: "#333333" } } } })
      );
      const r63OriginRes = scanTarget(r63OriginDir);
      const darkReport = (r63OriginRes.dtcgFiles || []).find((f) => f.file === "dark.tokens.json");
      assert.ok(darkReport, "R63 #11: dark.tokens.json report must exist");
      assert.equal(darkReport.tokenCount, 2, "R63 #11: $extends-inherited $root token dark.card must attribute to dark.tokens.json");

      // R64 #6 ($extends must prefer target base $type over enclosing group $type, falling back lexical only when base lacks $type):
      const r64ExtDir = join(scratch, "r64-extends-type-order");
      mkdirSync(r64ExtDir, { recursive: true });
      writeFileSync(
        join(r64ExtDir, "tokens.tokens.json"),
        JSON.stringify({
          $type: "fontWeight",
          palette: { $type: "color", base: { fallback: { $value: "#888888" } } },
          surface: { $extends: "{palette.base}", light: { $value: "#ffffff" }, dark: { $value: "#000000" } },
        })
      );
      const r64ExtRes = scanTarget(r64ExtDir);
      assert.equal(r64ExtRes.dtcgModes.parity.hasModes, true, "R64 #6: surface modes under $extends color group must activate mode parity");
      assert.equal(r64ExtRes.dtcgModes.parity.lightCount, 1);
      assert.equal(r64ExtRes.dtcgModes.parity.darkCount, 1);
      assert.equal(r64ExtRes.dtcg.missingTypeIssues.length, 0);

      const r64CrossDir = join(scratch, "r64-cross-extends-fallback");
      mkdirSync(r64CrossDir, { recursive: true });
      writeFileSync(
        join(r64CrossDir, "01-base.tokens.json"),
        JSON.stringify({ base: { sm: { $value: 4 } } })
      );
      writeFileSync(
        join(r64CrossDir, "02-scale.tokens.json"),
        JSON.stringify({ $type: "dimension", spacing: { $extends: "{base}", md: { $value: 8 } } })
      );
      const r64CrossRes = scanTarget(r64CrossDir);
      assert.equal(r64CrossRes.dtcg.tokenCount, 3, "R64 #6: cross-file $extends fallback expected 3 tokens");
      assert.equal(r64CrossRes.dtcg.typedCount, 2, "R64 #6: spacing.sm and spacing.md must fall back to 02-scale $type='dimension'");
      assert.deepEqual(
        r64CrossRes.dtcg.missingTypeIssues.map((i) => i.path),
        ["base.sm"],
        "R64 #6: only untyped source token base.sm should report missing_type"
      );
    }

    // Round 65 (#4 @supports vs @container/@include, #9 JSON pointer sub-path exactness, #13 custom modes parity & contrast)
    {
      const r65CssSupDir = join(scratch, "r65-css-sup");
      mkdirSync(r65CssSupDir, { recursive: true });
      writeFileSync(join(r65CssSupDir, "ok.css"), "@supports (color: #ff00aa) { .a { color: var(--fg); } }\n");
      assert.equal(scanTarget(r65CssSupDir).drift.hardcodedColorHits, 0, "R65 #4: @supports color prelude must stay clean");

      const r65CssBadDir = join(scratch, "r65-css-bad");
      mkdirSync(r65CssBadDir, { recursive: true });
      writeFileSync(
        join(r65CssBadDir, "bad.scss"),
        "@container style(color: #ff00aa) { .a { color: var(--fg); } }\n@include chip(#ff00aa) { color: var(--fg); }\n"
      );
      assert.ok(
        scanTarget(r65CssBadDir).drift.hardcodedColorHits >= 2,
        "R65 #4: @container style() and @include block preludes with hex colors must be flagged"
      );

      const r65PtrContrast = analyzeDtcgModesAndContrast({
        palette: {
          accent: { $type: "color", $value: "#ffffff", $extensions: { modes: { dark: "#000000" } } },
        },
        surface: {
          bg: { $type: "color", $ref: "#/palette/accent/$extensions/modes/dark" },
          badPtr: { $type: "color", $ref: "#/palette/accent/$extensions/modes/missing" },
        },
        text: {
          fg: { $type: "color", $value: "#ffffff" },
        },
      });
      const r65BgPairs = r65PtrContrast.contrast.samplePairs.filter((p) => p.bg === "surface.bg");
      assert.equal(
        r65BgPairs.length,
        2,
        "R65 #9: valid JSON pointer to $extensions.modes.dark must evaluate in light and dark modes"
      );
      assert.ok(
        r65BgPairs.every((p) => p.wcagRatio === 21),
        "R65 #9: resolved pointer must equal #000000 against #ffffff (21:1)"
      );
      assert.equal(
        r65PtrContrast.contrast.samplePairs.filter((p) => p.bg === "surface.badPtr").length,
        0,
        "R65 #9: missing pointer sub-path must return null rather than falling back to base #ffffff"
      );

      const r65CustomModes = analyzeDtcgModesAndContrast({
        surface: {
          bg: { $type: "color", $value: "#ffffff", $extensions: { modes: { dark: "#0f172a", "high-contrast": "#000000" } } },
          panel: { $type: "color", $value: "{surface.bg}" },
        },
        text: {
          primary: { $type: "color", $value: "#111827", $extensions: { modes: { dark: "#f8fafc", "high-contrast": "#ffffff" } } },
          subtle: { $type: "color", $value: "#334155", $extensions: { modes: { dark: "#cbd5e1" } } },
        },
      });
      assert.equal(r65CustomModes.parity.hasModes, true);
      assert.ok(Array.isArray(r65CustomModes.parity.customModes), "R65 #13: customModes parity report must exist");
      const hcMeta = r65CustomModes.parity.customModes.find((m) => m.mode === "high-contrast");
      assert.ok(hcMeta, "R65 #13: high-contrast custom mode must be tracked");
      assert.ok(hcMeta.missing.includes("text.subtle"), "R65 #13: token lacking high-contrast override must appear in missing");
      assert.ok(
        r65CustomModes.contrast.failingPairs.some((p) => p.mode === "high-contrast" && p.fg === "text.subtle" && p.bg === "surface.panel"),
        "R65 #13: high-contrast contrast failure through transitive alias must be detected"
      );
    }

    // Round 66 (#11 hwb neutral gray precision, #12 split-file $extensions/modes pointers, #2/#3/#5 url & text-shadow parity)
    {
      assert.deepEqual(wideColorInSrgbGamutToRgba("hwb", 0, 50, 50, 1), [128, 128, 128, 1], "R66 #11: hwb(0 50% 50%) must stay neutral [128,128,128]");
      assert.deepEqual(wideColorInSrgbGamutToRgba("hwb", 0, 90, 10, 1), [230, 230, 230, 1], "R66 #11: hwb(0 90% 10%) must stay neutral [230,230,230]");
      assert.equal(wideColorInSrgbGamutToRgba("hwb", 0, -20, 0, 1), null, "R66 #11: out-of-gamut hwb must still return null");

      const r66SplitDir = join(scratch, "r66-split-ext");
      mkdirSync(r66SplitDir, { recursive: true });
      writeFileSync(
        join(r66SplitDir, "light.tokens.json"),
        JSON.stringify({
          color: {
            brand: { $type: "color", $value: "#1d4ed8", $extensions: { modes: { hc: "#0000ff" } } },
            hcAlias: { $type: "color", $ref: "#/color/brand/$extensions/modes/hc" },
          },
        })
      );
      writeFileSync(
        join(r66SplitDir, "dark.tokens.json"),
        JSON.stringify({
          color: {
            brand: { $type: "color", $value: "#60a5fa", $extensions: { modes: { hc: "#93c5fd" } } },
            onHc: { $type: "color", $ref: "#/color/brand/$extensions/modes/hc" },
          },
        })
      );
      const r66SplitScan = scanTarget(r66SplitDir);
      assert.equal(r66SplitScan.dtcg.blockingIssues.length, 0, "R66 #12: split-file $extensions/modes pointers must resolve without unresolved_reference");
      assert.equal(r66SplitScan.dtcg.missingTypeIssues.length, 0, "R66 #12: split-file $extensions/modes pointers must inherit type cleanly");

      const r66ParityDir = join(scratch, "r66-parity");
      mkdirSync(r66ParityDir, { recursive: true });
      writeFileSync(join(r66ParityDir, "url.css"), ".a { background: url(/img?c=rgb(1,2,3)&fb=#ff00aa); }\n");
      writeFileSync(join(r66ParityDir, "tw.tsx"), 'export const A = () => <div className="bg-[url(/img?c=rgb(1,2,3)_#ff00aa)] [text-shadow:0_2px_4px_#ff00aa]" />;\n');
      const r66ParityScan = scanTarget(r66ParityDir);
      assert.equal(r66ParityScan.drift.hardcodedColorHits, 0, "R66 parity: url() with nested parens must not leak #ff00aa");
      assert.equal(r66ParityScan.drift.tailwind.arbitraryColors, 1, "R66 parity: [text-shadow:...] flagged while url(rgb()) TW arbitrary skipped");
    }

    // Round 67 (#6 unquoted url() without # & quoted url() inside inline style, #1 escaped content-[...] parity)
    {
      const r67Dir = join(scratch, "r67-url-clean");
      mkdirSync(r67Dir, { recursive: true });
      writeFileSync(join(r67Dir, "og.css"), "body { background-image: url(/api/og?c=rgb(1,2,3)); }\n");
      writeFileSync(join(r67Dir, "inline.html"), '<div style="background: url(#ff00aa); mask-image: url(/api?c=rgb(1,2,3))"></div>\n');
      writeFileSync(join(r67Dir, "inline.tsx"), 'export const A = () => <div style={{ maskImage: "url(#ff00aa)", backgroundImage: "url(/api?c=rgb(1,2,3))" }} />;\n');
      writeFileSync(join(r67Dir, "escTw.tsx"), 'export const B = () => <div className={"before:content-[\\"[1] bg-[#ff00aa]\\"]"} />;\n');
      const r67CleanScan = scanTarget(r67Dir);
      assert.equal(r67CleanScan.drift.hardcodedColorHits, 0, "R67 #6: url() without # and quoted url() inside inline style must stay clean");
      assert.equal(r67CleanScan.drift.tailwind.arbitraryColors, 0, "R67 #1 parity: escaped quotes inside TW content-[...] must stay clean");

      const r67RealDir = join(scratch, "r67-url-real");
      mkdirSync(r67RealDir, { recursive: true });
      writeFileSync(join(r67RealDir, "real.tsx"), 'export const R = () => <div style={{ color: "#ff00aa" }} />;\n');
      const r67RealScan = scanTarget(r67RealDir);
      assert.equal(r67RealScan.drift.hardcodedColorHits, 1, "R67 #6: real inline style hardcoded color must still report");
    }

    // Round 68 (#6 CSS Color 4 negative whiteness/blackness hwb() precision, #3 symlink exclusion parity, #4 url(!important) parity)
    {
      assert.deepEqual(
        parseCssColorToRgba("hwb(30 -20% 50%)"),
        [127, 38, 0, 1],
        "R68 #6: hwb(30 -20% 50%) must not prematurely clamp negative whiteness"
      );
      assert.deepEqual(
        parseCssColorToRgba("hwb(30 50% -30%)"),
        [255, 230, 128, 1],
        "R68 #6: hwb(30 50% -30%) must not prematurely clamp negative blackness"
      );
      assert.deepEqual(
        parseCssColorToRgba("color-mix(in srgb, hwb(0 -20% 0%) 50%, rgb(50% 50% 50%))"),
        [191, 38, 38, 1],
        "R68 #6: color-mix with negative-whiteness hwb() must interpolate unclipped channel"
      );
      assert.deepEqual(
        parseCssColorToRgba("color-mix(in srgb, hwb(0 -20% -20%) 50%, rgb(50% 50% 50%))"),
        [217, 38, 38, 1],
        "R68 #6: color-mix with negative whiteness and blackness hwb() must resolve [217,38,38,1]"
      );

      const r68Dir = join(scratch, "r68-parity");
      mkdirSync(join(r68Dir, "node_modules/pkg"), { recursive: true });
      mkdirSync(join(r68Dir, "src"), { recursive: true });
      writeFileSync(join(r68Dir, "node_modules/pkg/ui.css"), ".bad { color: #ff00aa !important; }\n");
      symlinkSync(join(r68Dir, "node_modules/pkg"), join(r68Dir, "src/vendor-link"));
      writeFileSync(join(r68Dir, "src/ok.css"), ".a { background: url(/img?x=!important); }\n");
      writeFileSync(join(r68Dir, "src/ok.tsx"), 'export const A = () => <div style={{ background: "url(/img?x=!important)" }} />;\n');
      const r68Scan = scanTarget(r68Dir);
      assert.equal(r68Scan.filesScanned.uiAndStyle, 2, "R68 #3 parity: internal symlink into node_modules must be excluded");
      assert.equal(r68Scan.drift.hardcodedColorHits, 0);
      assert.equal(r68Scan.drift.importantOverrides, 0, "R68 #4 parity: url(/img?x=!important) must not count as importantOverride");

      // Round 69 (#6 unclipped wide-gamut CSS color expression preservation inside embedded {token} color-mix())
      const inlineWideMixRgba = parseCssColorToRgba("color-mix(in oklch, oklch(0.73 0.35 145) 60%, #222222 40%)");
      assert.ok(inlineWideMixRgba, "inline wide-gamut color-mix must parse cleanly");
      const r69TokTree = {
        color: {
          wide: { $type: "color", $value: "oklch(0.73 0.35 145)" },
          wideObj: { $type: "color", $value: { colorSpace: "oklch", components: [0.73, 0.35, 145] } },
          cyc: { $type: "color", $value: "color-mix(in oklch, {color.cyc} 50%, #000000 50%)" },
        },
        surface: {
          bg: { $type: "color", $value: "color-mix(in oklch, {color.wide} 60%, #222222 40%)" },
          bgObj: { $type: "color", $value: "color-mix(in oklch, {color.wideObj} 60%, #222222 40%)" },
        },
        text: {
          fg: { $type: "color", $value: "#ffffff" },
        },
      };
      const r69Flat = flattenTokens(r69TokTree);
      const r69Map = new Map(r69Flat.map((t) => [t.path, t]));
      assert.deepEqual(
        resolveColorRgba(r69Map.get("surface.bg").value, r69Map),
        inlineWideMixRgba,
        "R69 #6: {color.wide} inside color-mix must resolve without premature 8-bit gamut clamping"
      );
      assert.deepEqual(
        resolveColorRgba(r69Map.get("surface.bgObj").value, r69Map),
        inlineWideMixRgba,
        "R69 #6: {color.wideObj} DTCG object inside color-mix must resolve without premature clamping"
      );
      assert.equal(resolveColorRgba(r69Map.get("color.cyc").value, r69Map), null, "R69 #6: cyclic embedded alias must return null");
      const r69WideDtcg = analyzeDtcgModesAndContrast(r69TokTree);
      assert.equal(r69WideDtcg.contrast.failingPairs.length, 0, "R69 #6: unclipped wide-gamut color-mix must not trigger false contrast failure");
      const r69Pair = r69WideDtcg.contrast.samplePairs.find((p) => p.fg === "text.fg" && p.bg === "surface.bg");
      assert.ok(r69Pair && r69Pair.wcagRatio >= 4.5, "R69 #6: text.fg on surface.bg must pass WCAG AA (>= 4.5)");

      // Round 70 (#4 resolveRawPath own $type precedence on stack, #5 demo symlink isolation in walk)
      const r70ExtDim = resolveDtcgExtends({
        base: { $type: "color", bg: { $value: "#ffffff" } },
        theme: {
          $extends: "{base}",
          $type: "dimension",
          sub: { pad: { $value: { value: 8, unit: "px" } } },
          derived: { $extends: "{theme.sub}", margin: { $value: { value: 16, unit: "px" } } },
        },
      });
      assert.equal(r70ExtDim.theme.derived.$type, "dimension", "R70 #4: local overriding $type must win over inherited $extends $type");

      const r70ExtCol = resolveDtcgExtends({
        base: { $type: "fontWeight", bg: { $value: "#ffffff" } },
        theme: {
          $extends: "{base}",
          $type: "color",
          sub: { fg: { $value: "#000000" } },
          derived: { $extends: "{theme.sub}" },
        },
      });
      assert.equal(r70ExtCol.theme.derived.$type, "color", "R70 #4: color overriding fontWeight must persist on stacked child extends");

      const r70ExtInherit = resolveDtcgExtends({
        base: { $type: "color", bg: { $value: "#ffffff" } },
        theme: {
          $extends: "{base}",
          sub: { fg: { $value: "#000000" } },
          derived: { $extends: "{theme.sub}" },
        },
      });
      assert.equal(r70ExtInherit.theme.derived.$type, "color", "R70 #4 control: without own $type, inherited base $type still propagates");

      const r70DemoSymDir = join(scratch, "r70-demo-sym");
      mkdirSync(join(r70DemoSymDir, "src"), { recursive: true });
      mkdirSync(join(r70DemoSymDir, "demos"), { recursive: true });
      writeFileSync(
        join(r70DemoSymDir, "src/tokens.tokens.json"),
        JSON.stringify({ color: { brand: { $type: "color", $value: "#1d4ed8" } } })
      );
      writeFileSync(join(r70DemoSymDir, "src/Button.tsx"), 'export const B = () => <div style={{ color: "#ff00aa" }} />;\n');
      writeFileSync(join(r70DemoSymDir, "demos/prototype.html"), '<div style="color: #ff00aa">demo</div>\n');
      symlinkSync(join(r70DemoSymDir, "src"), join(r70DemoSymDir, "demos/app"));
      const r70DemoScan = scanTarget(r70DemoSymDir);
      assert.equal(r70DemoScan.filesScanned.tokenJson, 1, "R70 #5: demos/app symlink must not poison visitedNormalDirs for src/");
      assert.equal(r70DemoScan.filesScanned.uiAndStyle, 1);
      assert.equal(r70DemoScan.drift.hardcodedColorHits, 1);
      assert.equal(r70DemoScan.drift.demoFilesSkipped.includes("demos/prototype.html"), true);
      assert.equal(
        r70DemoScan.drift.demoFilesSkipped.some((p) => p.startsWith("demos/app/")),
        false,
        "R70 #5: symlinked production files inside demos/ must not appear in demoFilesSkipped"
      );

      // Round 71 (#2 React <style dangerouslySetInnerHTML>, #3/#4 CSS block comments in custom props and inline styles):
      const r71Dir = join(scratch, "r71-danger-style");
      mkdirSync(r71Dir, { recursive: true });
      writeFileSync(
        join(r71Dir, "tokens.tokens.json"),
        JSON.stringify({ color: { brand: { $type: "color", $value: "#1d4ed8" } } })
      );
      writeFileSync(
        join(r71Dir, "StyleCard.tsx"),
        [
          "export const StyleCard = () => (",
          "  <>",
          "    <style",
          "      dangerouslySetInnerHTML={{",
          "        __html: `",
          "          :root { --brand: #112233; }",
          "          /* #999999 !important */",
          '          #hero { background: url(https://example.com/#aaa); content: "#bbb !important"; --local: #223344; color: #ff0000 !important; border-color: var(--brand); }',
          "        `,",
          "      }}",
          "    />",
          '    <div style="/* --x: */ color: #00ff00;" />',
          '    <div style="--x: /* ; */ #123456; /* #abcdef !important */ color: var(--brand);" />',
          "  </>",
          ");",
        ].join("\n") + "\n"
      );
      const r71Scan = scanTarget(r71Dir);
      assert.equal(r71Scan.drift.hardcodedColorHits, 2, "R71 #2-#4: only #ff0000 inside dangerouslySetInnerHTML and #00ff00 after /* --x: */ must report");
      assert.equal(r71Scan.drift.importantOverrides, 1, "R71 #2/#4: only real !important inside dangerouslySetInnerHTML must report");

      // Round 72 (#3 mode-scoped JSON Pointer $ref tokens must resolve during Light/Dark contrast analysis):
      const r72SplitDir = join(scratch, "r72-ptr-modes");
      mkdirSync(join(r72SplitDir, "tokens"), { recursive: true });
      writeFileSync(
        join(r72SplitDir, "tokens/light.tokens.json"),
        JSON.stringify({ palette: { bg: { $type: "color", $value: "#ffffff" }, fg: { $type: "color", $value: "#111111" } } })
      );
      writeFileSync(
        join(r72SplitDir, "tokens/dark.tokens.json"),
        JSON.stringify({ palette: { bg: { $type: "color", $value: "#09090b" }, fg: { $type: "color", $value: "#18181b" } } })
      );
      writeFileSync(
        join(r72SplitDir, "tokens/semantic.tokens.json"),
        JSON.stringify({
          surface: {
            bg: { $type: "color", $ref: "#/palette/bg" },
            tint: { $type: "color", $value: "color-mix(in oklch, {surface.bg} 80%, #000000 20%)" },
          },
          text: { fg: { $type: "color", $value: { $ref: "#/palette/fg/$value" } } },
        })
      );
      const r72Scan = scanTarget(r72SplitDir);
      assert.ok(r72Scan.dtcgModes.contrast.pairsEvaluated >= 2, "R72 #3: mode-scoped $ref tokens must evaluate contrast pairs");
      assert.ok(r72Scan.dtcgModes.contrast.wcagFailures >= 1, "R72 #3: dark-mode #18181b on #09090b via $ref must fail WCAG");
      assert.ok(
        r72Scan.ciFindings.active.some((f) => f.ruleId === "dsaf/dtcg-contrast-fail"),
        "R72 #3: mode-scoped $ref contrast fail must emit dsaf/dtcg-contrast-fail Floor finding"
      );

      const r72SingleTree = {
        light: {
          palette: {
            bg: { $type: "color", $value: { colorSpace: "srgb", components: [1, 1, 1], hex: "#ffffff" } },
            fg: { $type: "color", $value: "#111111" },
          },
        },
        dark: {
          palette: {
            bg: { $type: "color", $value: { colorSpace: "srgb", components: [0.035, 0.035, 0.043], hex: "#09090b" } },
            fg: { $type: "color", $value: "#18181b" },
          },
        },
        surface: { bg: { $type: "color", $ref: "#/palette/bg/$value/hex" } },
        text: { fg: { $type: "color", $ref: "#/palette/fg" } },
        loop: { a: { $type: "color", $ref: "#/loop/b" }, b: { $type: "color", $ref: "#/loop/a" } },
      };
      const r72SingleModes = analyzeDtcgModesAndContrast(r72SingleTree);
      assert.ok(r72SingleModes.contrast.pairsEvaluated >= 2);
      assert.ok(r72SingleModes.contrast.wcagFailures >= 1, "R72 #3: single-file mode-scoped $ref with $value/hex must catch dark contrast fail");
      const r72Map = new Map(flattenTokens(r72SingleTree).map((t) => [t.path, t]));
      assert.equal(resolveColorRgba({ $ref: "#/loop/a" }, r72Map, ["loop.a"], "dark"), null, "R72 #3: cyclic $ref must terminate cleanly with null");

      // Round 73 (#2 mode-scoped $value/$extensions pointer $ref validation, #3 cross-branch light-dark() cycle check)
      const r73PtrTree = {
        light: {
          palette: {
            bg: {
              $type: "color",
              $value: { colorSpace: "srgb", components: [1, 1, 1], hex: "#ffffff" },
              $extensions: { modes: { hc: "#f8fafc" } },
            },
            fg: { $type: "color", $value: "#111111" },
          },
        },
        dark: {
          palette: {
            bg: {
              $type: "color",
              $value: { colorSpace: "srgb", components: [0.035, 0.035, 0.043], hex: "#09090b" },
              $extensions: { modes: { hc: "#020617" } },
            },
            fg: { $type: "color", $value: "#f4f4f5" },
          },
        },
        surface: {
          bg: { $type: "color", $ref: "#/palette/bg/$value/hex" },
          bgUntyped: { $ref: "#/palette/bg/$value/hex" },
          bgHc: { $type: "color", $ref: "#/palette/bg/$extensions/modes/hc" },
        },
        text: { fg: { $type: "color", $ref: "#/palette/fg" } },
      };
      const r73PtrVal = validateDtcgTokens(r73PtrTree);
      assert.deepEqual(
        r73PtrVal.blockingIssues,
        [],
        "R73 A3 #2: mode-scoped $ref with $value/hex and $extensions sub-paths must pass validateDtcgTokens"
      );
      assert.deepEqual(
        r73PtrVal.missingTypeIssues,
        [],
        "R73 A3 #2: untyped mode-scoped $ref with $value/hex must inherit color $type"
      );

      const r73PtrBad = validateDtcgTokens({
        light: { palette: { bg: { $type: "color", $value: { hex: "#ffffff" } } } },
        dark: { palette: { bg: { $type: "color", $value: { hex: "#09090b" } } } },
        surface: { bg: { $type: "color", $ref: "#/palette/bg/$value/missing" } },
      });
      assert.equal(
        r73PtrBad.blockingIssues.some((i) => i.type === "unresolved_reference" && i.path === "surface.bg"),
        true,
        "R73 A3 #2 negative: nonexistent sub-path must still emit unresolved_reference"
      );

      const r73CrossBranchTree = {
        a: { $type: "color", $value: "light-dark({b}, #000000)" },
        b: { $type: "color", $value: "light-dark(#ffffff, {a})" },
      };
      const r73CrossVal = validateDtcgTokens(r73CrossBranchTree);
      assert.deepEqual(
        r73CrossVal.blockingIssues,
        [],
        "R73 A3 #3: acyclic cross-branch light-dark({b}, #000000) / light-dark(#ffffff, {a}) must not emit circular_reference"
      );
      const r73CrossModes = analyzeDtcgModesAndContrast(r73CrossBranchTree);
      assert.equal(r73CrossModes.parity.lightCount, 2);
      assert.equal(r73CrossModes.parity.darkCount, 2);

      const r73SameBranchCycle = validateDtcgTokens({
        a: { $type: "color", $value: "light-dark({b}, #000000)" },
        b: { $type: "color", $value: "light-dark({a}, #ffffff)" },
      });
      assert.equal(
        r73SameBranchCycle.blockingIssues.some((i) => i.type === "circular_reference"),
        true,
        "R73 A3 #3 negative: true same-branch light-dark() cycle must still emit circular_reference"
      );

      // Round 74 (A3 #2 SVG url(#...)/href="#...", A3 #3 enclosing color-mix deduplication, [padding:_13px] parity):
      const r74Dir = join(scratch, "r74-svg-swatch-tw");
      mkdirSync(r74Dir, { recursive: true });
      const r74SvgRefFile = join(r74Dir, "Icon.tsx");
      writeFileSync(
        r74SvgRefFile,
        'export function Icon() {\n  return (\n    <svg viewBox="0 0 24 24">\n      <use href="#abc" fill="url(#dead)" />\n    </svg>\n  );\n}\n'
      );
      const r74SvgRefScan = scanTarget(r74SvgRefFile);
      assert.equal(r74SvgRefScan.drift.svgPaletteHits, 0, "R74 A3 #2: href=#abc and url(#dead) inside <svg> must not hit svgPaletteHits");
      assert.equal(r74SvgRefScan.drift.hardcodedColorHits, 0);

      const r74DedupFile = join(r74Dir, "Palette.tsx");
      writeFileSync(
        r74DedupFile,
        [
          'const PALETTE = { tint: "color-mix(in srgb, #123456 50%, white)" };',
          "export const Svg = () => (",
          '  <svg viewBox="0 0 10 10">',
          '    <rect fill="color-mix(in srgb, #123456 50%, white)" />',
          "  </svg>",
          ");",
          "",
        ].join("\n")
      );
      const r74DedupScan = scanTarget(r74DedupFile);
      assert.equal(r74DedupScan.drift.swatchPaletteHits, 1, "R74 A3 #3: color-mix(#123456) in swatch table must count as 1 hit");
      assert.equal(r74DedupScan.drift.svgPaletteHits, 1, "R74 A3 #3: color-mix(#123456) in <svg> must count as 1 hit");

      const r74TwFile = join(r74Dir, "TwSpace.tsx");
      writeFileSync(r74TwFile, 'export const A = () => <div className="[padding:_13px]" />;\n');
      const r74TwScan = scanTarget(r74TwFile);
      assert.equal(r74TwScan.drift.tailwind.arbitrarySpacing, 1, "R74 parity: [padding:_13px] must count as arbitrarySpacing=1");

      // Round 75 A3 #1: suffix-mode caller path ending in .light/.dark (e.g., accent.light) must match callerHasExplicitMode
      const r75SuffixOk = validateDtcgTokens({
        shadow: {
          card: {
            light: { $type: "shadow", $value: { color: "#112233", offsetX: "0px", offsetY: "2px", blur: "4px" } },
            dark: { $type: "shadow", $value: { color: "#aabbcc", offsetX: "0px", offsetY: "2px", blur: "4px" } },
          },
        },
        accent: {
          light: { $type: "color", $ref: "#/shadow/card/$value/color" },
          dark: { $type: "color", $ref: "#/shadow/card/$value/color" },
        },
      });
      assert.deepEqual(
        r75SuffixOk.blockingIssues,
        [],
        "R75 A3 #1: suffix-mode caller accent.light with pointer $ref must resolve against shadow.card.light"
      );

      const r75SuffixBad = validateDtcgTokens({
        shadow: {
          card: {
            dark: { $type: "shadow", $value: { color: "#aabbcc", offsetX: "0px", offsetY: "2px", blur: "4px" } },
          },
        },
        accent: {
          light: { $type: "color", $ref: "#/shadow/card/$value/color" },
        },
      });
      assert.equal(
        r75SuffixBad.blockingIssues.some((i) => i.type === "unresolved_reference" && i.path === "accent.light"),
        true,
        "R75 A3 #1 negative: accent.light with missing shadow.card.light must still emit unresolved_reference"
      );

      // Round 76 #4: group-level unprefixed `extensions` metadata bag must be skipped during DTCG flattening
      const r76ExtRes = validateDtcgTokens({
        color: {
          $type: "color",
          extensions: { "com.figma": { value: "{missing.vendorRef}" } },
          primary: { $value: "#2563eb" },
        },
      });
      assert.equal(r76ExtRes.tokenCount, 1, "R76 #4: group-level extensions bag must not emit phantom child token");
      assert.deepEqual(r76ExtRes.blockingIssues, []);

      // Round 78 #6: extractPointerValue must resolve $extensions.mode overrides for sub-property JSON pointers
      const r78PtrRes = analyzeDtcgModesAndContrast({
        brand: {
          $type: "color",
          $value: { colorSpace: "srgb", components: [0.0667, 0.0667, 0.0667], hex: "#111111" },
          $extensions: {
            mode: { dark: { colorSpace: "srgb", components: [1, 1, 1], hex: "#ffffff" } },
          },
        },
        surface: {
          bg: { $type: "color", $value: "#ffffff", $extensions: { mode: { dark: "#111111" } } },
        },
        text: {
          primary: { $type: "color", $ref: "#/brand/$value/hex" },
        },
      });
      assert.equal(r78PtrRes.parity.lightCount, 3, `R78 #6: expected lightCount=3, got ${JSON.stringify(r78PtrRes.parity)}`);
      assert.equal(r78PtrRes.parity.darkCount, 3, `R78 #6: expected darkCount=3, got ${JSON.stringify(r78PtrRes.parity)}`);
      assert.deepEqual(r78PtrRes.contrast.failingPairs, [], `R78 #6: dark $ref sub-property must pass contrast, got ${JSON.stringify(r78PtrRes.contrast.failingPairs)}`);

      // Round 79 #5: non-color multi-mode tokens (e.g. dimension) must not appear in customModes[].missing
      const r79ExtDimRes = analyzeDtcgModesAndContrast({
        color: {
          bg: {
            $type: "color",
            $value: "#ffffff",
            $extensions: { mode: { light: "#ffffff", dark: "#0f172a", "high-contrast": "#000000" } },
          },
          text: {
            $type: "color",
            $value: "#000000",
            $extensions: { mode: { light: "#000000", dark: "#ffffff", "high-contrast": "#ffffff" } },
          },
        },
        space: {
          md: {
            $type: "dimension",
            $value: "16px",
            $extensions: { mode: { light: "16px", dark: "16px", "high-contrast": "20px" } },
          },
        },
      });
      assert.equal(r79ExtDimRes.parity.lightCount, 3);
      assert.equal(r79ExtDimRes.parity.darkCount, 3);
      const r79HcExt = r79ExtDimRes.parity.customModes.find((m) => m.mode === "high-contrast");
      assert.ok(r79HcExt, "R79 #5: high-contrast customMode must exist");
      assert.equal(r79HcExt.count, 2);
      assert.deepEqual(r79HcExt.missing, [], `R79 #5: non-color space.md must not appear in missing, got ${JSON.stringify(r79HcExt.missing)}`);

      const r79ScopedDimRes = analyzeDtcgModesAndContrast({
        color: {
          bg: {
            $type: "color",
            $value: "#ffffff",
            $extensions: { mode: { light: "#ffffff", dark: "#0f172a", "high-contrast": "#000000" } },
          },
          text: {
            $type: "color",
            $value: "#000000",
            $extensions: { mode: { light: "#000000", dark: "#ffffff", "high-contrast": "#ffffff" } },
          },
          muted: {
            $type: "color",
            $value: "#475569",
            $extensions: { mode: { light: "#475569", dark: "#94a3b8" } },
          },
        },
        light: { space: { md: { $type: "dimension", $value: "16px" } } },
        dark: { space: { md: { $type: "dimension", $value: "16px" } } },
      });
      const r79HcScoped = r79ScopedDimRes.parity.customModes.find((m) => m.mode === "high-contrast");
      assert.deepEqual(r79HcScoped.missing, ["color.muted"], `R79 #5: expected only missing color token color.muted, got ${JSON.stringify(r79HcScoped.missing)}`);

      // Round 82 #2: dangerouslySetInnerHTML spacing check must unwrap JS quotes/templates + extractAtThemeVars must set isCssOnly
      const r82Dir = join(scratch, "r82-dangerous-spacing");
      mkdirSync(r82Dir, { recursive: true });
      const r82DblFile = join(r82Dir, "DangerDouble.tsx");
      writeFileSync(
        r82DblFile,
        'export function C() { return <style dangerouslySetInnerHTML={{ __html: ".card { padding: 13px; color: #ff0000 !important; }" }} />; }\n'
      );
      const r82DblScan = scanTarget(r82DblFile);
      assert.equal(r82DblScan.drift.offGridSpacingHits, 1, "R82 #2: double-quoted dangerouslySetInnerHTML off-grid spacing must trigger");
      assert.equal(
        r82DblScan.ciFindings.active.some((f) => f.ruleId === "dsaf/off-grid-spacing" && f.line === 1),
        true,
        `R82 #2: expected dsaf/off-grid-spacing at line 1, got ${JSON.stringify(r82DblScan.ciFindings.active)}`
      );
      assert.equal(r82DblScan.drift.importantOverrides, 1);
      assert.equal(r82DblScan.drift.hardcodedColorHits, 1);

      const r82SglFile = join(r82Dir, "DangerSingle.tsx");
      writeFileSync(
        r82SglFile,
        `export function C() { return <style dangerouslySetInnerHTML={{ __html: '.card { padding: 13px; content: "13px"; }' }} />; }\n`
      );
      const r82SglScan = scanTarget(r82SglFile);
      assert.equal(
        r82SglScan.drift.offGridSpacingHits,
        1,
        "R82 #2: single-quoted dangerouslySetInnerHTML must flag padding:13px once and ignore CSS string content:\"13px\""
      );

      const r82TplFile = join(r82Dir, "DangerTpl.tsx");
      writeFileSync(
        r82TplFile,
        'export function C({ dense }) { return <style dangerouslySetInnerHTML={{ __html: `.c { padding: ${dense ? "13px" : "8px"}; }` }} />; }\n'
      );
      const r82TplScan = scanTarget(r82TplFile);
      assert.equal(
        r82TplScan.drift.offGridSpacingHits,
        1,
        "R82 #2: template interpolation inside dangerouslySetInnerHTML must preserve 13px spacing hit"
      );

      const r82CleanFile = join(r82Dir, "DangerClean.tsx");
      writeFileSync(
        r82CleanFile,
        'export function C() { return <style dangerouslySetInnerHTML={{ __html: ":root { --gap: 13px; } .card { --inner: 13px; padding: 8px; margin: var(--gap); }" }} />; }\n'
      );
      const r82CleanScan = scanTarget(r82CleanFile);
      assert.equal(
        r82CleanScan.drift.offGridSpacingHits,
        0,
        "R82 #2 negative: on-grid and custom-prop dangerouslySetInnerHTML must have 0 off-grid hits"
      );

      const r82ThemeCss = '.a { content: "a" \'90s /* icons\'; }\n@theme { --color-r82-brand: #112233; }\n.b { color: var(--color-r82-brand); }\n';
      assert.equal(
        extractAtThemeVars(r82ThemeCss).has("--color-r82-brand"),
        true,
        "R82 sibling: extractAtThemeVars must use isCssOnly so CSS quotes do not swallow @theme"
      );
      const r82ScssTheme = ".card { font: #{$x} / 1.5 'a/ /*'; }\n@theme { --color-r82-scss: #223344; }\n";
      assert.equal(
        extractAtThemeVars(r82ScssTheme).has("--color-r82-scss"),
        true,
        "R82 sibling: extractAtThemeVars must not open JS regex on SCSS #{} slash"
      );

      // Round 83 #4: customModes parity must credit mode-neutral aliases resolving through target's custom mode
      const r83CmPos = analyzeDtcgModesAndContrast({
        surface: {
          bg: {
            $type: "color",
            $value: "#ffffff",
            $extensions: { mode: { light: "#ffffff", dark: "#0b111b", "high-contrast": "#ffffff" } },
          },
          card: { $type: "color", $value: "{surface.bg}" },
        },
        text: {
          primary: {
            $type: "color",
            $value: "#111111",
            $extensions: { mode: { light: "#111111", dark: "#f5f5f5", "high-contrast": "#000000" } },
          },
        },
      });
      assert.deepEqual(
        r83CmPos.parity.customModes,
        [{ mode: "high-contrast", count: 3, missing: [] }],
        `R83 #4: mode-neutral alias matching base must resolve in high-contrast, got ${JSON.stringify(r83CmPos.parity.customModes)}`
      );
      const r83CmNeg = analyzeDtcgModesAndContrast({
        surface: {
          bg: {
            $type: "color",
            $value: "#ffffff",
            $extensions: { mode: { light: "#ffffff", dark: "#0b111b", "high-contrast": "#ffffff" } },
          },
        },
        color: {
          muted: { $type: "color", $value: "#666666", $extensions: { mode: { light: "#666666", dark: "#999999" } } },
          caption: { $type: "color", $value: "{color.muted}" },
        },
        text: {
          primary: {
            $type: "color",
            $value: "#111111",
            $extensions: { mode: { light: "#111111", dark: "#f5f5f5", "high-contrast": "#000000" } },
          },
        },
      });
      assert.deepEqual(
        r83CmNeg.parity.customModes,
        [{ mode: "high-contrast", count: 2, missing: ["color.caption", "color.muted"] }],
        `R83 #4 negative: missing custom-mode chain must stay reported, got ${JSON.stringify(r83CmNeg.parity.customModes)}`
      );

      // Round 83 #5: $extensions.mode + $root group must descend into $root and preserve $type/$value & modes
      const r83RootTree = {
        color: {
          accent: {
            $extensions: { mode: { light: "#111111", dark: "#eeeeee" } },
            $root: { $type: "color", $value: "#111111" },
          },
        },
      };
      const r83RootVal = validateDtcgTokens(r83RootTree);
      assert.equal(r83RootVal.tokenCount, 1);
      assert.equal(r83RootVal.typedCount, 1);
      assert.deepEqual(r83RootVal.missingTypeIssues, []);
      const r83RootModes = analyzeDtcgModesAndContrast(r83RootTree);
      assert.equal(r83RootModes.parity.lightCount, 1);
      assert.equal(r83RootModes.parity.darkCount, 1);

      // Round 83 #6, #7, #3 sibling: JSX braced style strings, .htm scanning, and styled<T>.attrs(...) chaining
      const r83CodeDir = join(scratch, "r83-braced-htm-gen");
      mkdirSync(r83CodeDir, { recursive: true });
      const r83BracedTpl = join(r83CodeDir, "BracedTpl.tsx");
      writeFileSync(r83BracedTpl, "export const C = () => <div style={`--accent: #123456; padding: 13px; color: var(--accent);`} />;\n");
      const r83BracedTplScan = scanTarget(r83BracedTpl);
      assert.equal(r83BracedTplScan.drift.hardcodedColorHits, 0);
      assert.equal(r83BracedTplScan.drift.orphanCssVariableCount, 0);
      assert.equal(r83BracedTplScan.drift.offGridSpacingHits, 1);
      assert.equal(r83BracedTplScan.ciFindings.active.some((f) => f.ruleId === "dsaf/off-grid-spacing"), true);

      const r83BracedStr = join(r83CodeDir, "BracedStr.tsx");
      writeFileSync(r83BracedStr, 'export const C = () => <div style={"--accent: #123456; padding: 13px; color: var(--accent);"} />;\n');
      const r83BracedStrScan = scanTarget(r83BracedStr);
      assert.equal(r83BracedStrScan.drift.hardcodedColorHits, 0);
      assert.equal(r83BracedStrScan.drift.orphanCssVariableCount, 0);
      assert.equal(r83BracedStrScan.drift.offGridSpacingHits, 1);

      const r83BracedNeg = join(r83CodeDir, "BracedNeg.tsx");
      writeFileSync(r83BracedNeg, "export const C = () => <div style={`--gap: 13px; padding: var(--gap); color: #ff00aa;`} />;\n");
      const r83BracedNegScan = scanTarget(r83BracedNeg);
      assert.equal(r83BracedNegScan.drift.hardcodedColorHits, 1);
      assert.equal(r83BracedNegScan.drift.offGridSpacingHits, 0);

      const r83ObjNoDup = join(r83CodeDir, "ObjNoDup.tsx");
      writeFileSync(r83ObjNoDup, 'export const C = () => <div style={{ padding: "13px" }} />;\n');
      assert.equal(scanTarget(r83ObjNoDup).drift.offGridSpacingHits, 1);

      const r83HtmFile = join(r83CodeDir, "Page.htm");
      writeFileSync(r83HtmFile, '<div style="color: #ff00aa; padding: 13px;">hi</div>\n');
      const r83HtmScan = scanTarget(r83HtmFile);
      assert.equal(r83HtmScan.filesScanned.uiAndStyle, 1);
      assert.equal(r83HtmScan.drift.hardcodedColorHits, 1);
      assert.equal(r83HtmScan.drift.offGridSpacingHits, 1);

      const r83StyledGenFile = join(r83CodeDir, "StyledGen.tsx");
      writeFileSync(
        r83StyledGenFile,
        'import styled from "styled-components";\nexport const B = styled.div<{ $big?: boolean }>.attrs({ id: "x" })`padding: 13px; color: #ff00aa !important;`;\n'
      );
      const r83StyledGenScan = scanTarget(r83StyledGenFile);
      assert.equal(r83StyledGenScan.drift.offGridSpacingHits, 1);
      assert.equal(r83StyledGenScan.drift.hardcodedColorHits, 1);
      assert.equal(r83StyledGenScan.drift.importantOverrides, 1);

      // Round 84 #8: resolvePointerRefTargets must resolve mode-only $extensions.mode / com.figma.mode subpaths
      const r84ExtPtrPos = {
        border: {
          subtle: {
            $type: "border",
            $extensions: {
              mode: {
                light: { color: "#dddddd", width: "1px", style: "solid" },
                dark: { color: "#333333", width: "1px", style: "solid" },
              },
            },
          },
          figma: {
            $type: "border",
            $extensions: {
              "com.figma.mode": {
                light: { color: "#cccccc", width: "1px", style: "solid" },
                dark: { color: "#444444", width: "1px", style: "solid" },
              },
            },
          },
        },
        card: {
          unscoped: { $type: "color", $value: { $ref: "#/border/subtle/$value/color" } },
          figma: { $type: "color", $value: { $ref: "#/border/figma/$value/color" } },
          lightOnly: { $type: "color", $extensions: { mode: { light: { $ref: "#/border/subtle/$value/color" } } } },
        },
      };
      assert.deepEqual(validateDtcgTokens(r84ExtPtrPos).blockingIssues, []);

      const r84ExtPtrNeg = {
        theme: {
          bg: {
            light: { $type: "color", $value: "#ffffff" },
            dark: { $type: "color", $value: "#111111" },
          },
        },
        border: {
          onlyLight: {
            $type: "border",
            $extensions: { mode: { light: { color: "#dddddd", width: "1px", style: "solid" } } },
          },
        },
        card: {
          broken: { $type: "color", $value: { $ref: "#/border/onlyLight/$value/color" } },
          badSub: { $type: "color", $value: { $ref: "#/border/onlyLight/$value/missing" } },
        },
      };
      assert.equal(
        validateDtcgTokens(r84ExtPtrNeg).blockingIssues.filter((i) => i.type === "unresolved_reference").length,
        2
      );

      // Round 84 #9: fontWeight.dark / shadow.dark must not misclassify single-theme tokens as light/dark modes
      const r84SingleNonTheme = {
        color: {
          base: { $type: "color", $value: "#112233" },
          alias: { $type: "color", $value: "{color.base}" },
        },
        fontWeight: {
          regular: { $type: "fontWeight", $value: 400 },
          dark: { $type: "fontWeight", $value: 800 },
        },
        shadow: {
          dark: { $type: "shadow", $value: { color: "#00000040", offsetX: "0px", offsetY: "2px", blur: "4px" } },
        },
      };
      assert.deepEqual(validateDtcgTokens(r84SingleNonTheme).blockingIssues, []);
      assert.equal(analyzeDtcgModesAndContrast(r84SingleNonTheme).parity.darkCount, 0);

      const r84DualWithFw = {
        fontWeight: {
          light: { $type: "fontWeight", $value: 300 },
          dark: { $type: "fontWeight", $value: 800 },
        },
        surface: {
          bg: { light: { $type: "color", $value: "#ffffff" }, dark: { $type: "color", $value: "#111111" } },
          fg: { light: { $type: "color", $value: "#111111" }, dark: { $type: "color", $value: "#ffffff" } },
        },
      };
      assert.deepEqual(validateDtcgTokens(r84DualWithFw).blockingIssues, []);
      const r84DualModes = analyzeDtcgModesAndContrast(r84DualWithFw);
      assert.equal(r84DualModes.parity.lightCount, 2);
      assert.equal(r84DualModes.parity.darkCount, 2);

      // Round 84 #1 sibling & #2 integration
      const r84BoxFile = join(r83CodeDir, "Box.tsx");
      writeFileSync(
        r84BoxFile,
        "import styled from 'styled-components';\nexport const Box = styled.div`${() => <span>Don't</span>}\n  --priv: #123456;\n  padding: 13px;\n  color: #ff00aa;\n`;\n"
      );
      const r84BoxScan = scanTarget(r84BoxFile);
      assert.equal(r84BoxScan.drift.hardcodedColorHits, 1);
      assert.equal(r84BoxScan.drift.offGridSpacingHits, 1);
      assert.equal(r84BoxScan.drift.orphanCssVariableCount, 1);

      const r84SxFile = join(r83CodeDir, "Sx.tsx");
      writeFileSync(r84SxFile, 'export const Sx = () => <div sx={{ icon: <span>Don\'t</span>, padding: "13px" }} />;\n');
      const r84SxScan = scanTarget(r84SxFile);
      assert.equal(r84SxScan.drift.offGridSpacingHits, 1);
      assert.equal(r84SxScan.drift.hardcodedColorHits, 0);

      const r84WaiveFile = join(r83CodeDir, "R84Waive.tsx");
      writeFileSync(
        r84WaiveFile,
        [
          'export const A = () => <style jsx>{"/* dsaf-ignore dsaf/hardcoded-color -- brand hero exception */\\n.a { color: #ff00aa; }"}</style>;',
          'export const B = () => <style dangerouslySetInnerHTML={{ __html: "/* dsaf-ignore dsaf/hardcoded-color -- brand hero exception */\\n.b { color: #112233; }" }} />;',
          "",
        ].join("\n")
      );
      const r84WaiveScan = scanTarget(r84WaiveFile);
      assert.equal(r84WaiveScan.ciFindings.active.length, 0);
      assert.equal(r84WaiveScan.ciFindings.waived.length, 2);

      // Round 85 #2 & #4 regression tests
      const r85CustFile = join(r83CodeDir, "R85Cust.tsx");
      writeFileSync(
        r85CustFile,
        [
          'import styled from "styled-components";',
          'export const A = styled.div`${(p) => p.on ? `--tok: #123456 !important;` : ""}`;',
          'export const B = () => <div style={`${on ? "--tok: #123456 !important;" : ""}`} />;',
          "",
        ].join("\n")
      );
      const r85CustScan = scanTarget(r85CustFile);
      assert.equal(r85CustScan.drift.hardcodedColorHits, 0);
      assert.equal(r85CustScan.drift.importantOverrides, 0);

      const r85VueFile = join(r83CodeDir, "R85Badge.vue");
      writeFileSync(
        r85VueFile,
        [
          "<template>",
          '  <div :class="[',
          "    /* dsaf-ignore dsaf/tailwind-arbitrary -- active badge color from theme */",
          "    on && 'bg-[#ff00aa]'",
          '  ]">hi</div>',
          "</template>",
          "",
        ].join("\n")
      );
      const r85VueScan = scanTarget(r85VueFile);
      assert.equal(r85VueScan.ciFindings.active.length, 0);
      assert.equal(r85VueScan.ciFindings.waived.length, 1);

      // Round 86 A2 MEDIUM-1/2/3 + A4 MEDIUM-1 regression checks
      const r86Dir = mkdtempSync(join(tmpdir(), "dsaf-r86-"));
      try {
        const r86Css = join(r86Dir, "r86.css");
        writeFileSync(
          r86Css,
          [
            '@import url(https://cdn.example.com/a.css?x=--fake-prop&w=13px) supports(--fake-prop: 1);',
            '@import "theme.css" supports(--also-fake: 1);',
            ":root {",
            "  --fake-prop: var(--fg);",
            "  --real-q: 1;",
            "}",
            "@container style(--real-q: 1) { .card { color: var(--fake-prop); } }",
            "",
          ].join("\n"),
          "utf8"
        );
        const r86CssScan = scanTarget(r86Css);
        assert.equal(r86CssScan.drift.offGridSpacingHits, 0, "A2 MEDIUM-1: @import url(...w=13px) prelude must be masked");
        assert.equal(r86CssScan.drift.semanticOrphanCount, 0, "sanity check before unreferenced orphan");

        const r86OrphanCss = join(r86Dir, "r86-orphan.css");
        writeFileSync(
          r86OrphanCss,
          [
            '@import url(https://cdn.example.com/a.css?x=--fake-prop) supports(--fake-prop: 1);',
            '@import "theme.css" supports(--also-fake: 1);',
            ":root {",
            "  --fake-prop: 1rem;",
            "  --also-fake: 1rem;",
            "}",
            "",
          ].join("\n"),
          "utf8"
        );
        const r86OrphanScan = scanTarget(r86OrphanCss);
        assert.equal(
          r86OrphanScan.drift.semanticOrphanCount,
          2,
          "A2 MEDIUM-1: @import supports(--var) and url(--var) must not count as style query usage"
        );

        const r86Tsx = join(r86Dir, "r86-cssinjs.tsx");
        writeFileSync(
          r86Tsx,
          [
            'import styled, { css, createGlobalStyle, keyframes } from "styled-components";',
            'export const S1 = styled.div`@apply bg-[#ff00aa]; #facade { color: var(--fg); }`;',
            'export const S2 = styled("div")(`--tok: #123456 !important; @apply bg-[#aa00bb];`);',
            'export const S3 = css(`--tok: #123456 !important; @apply bg-[#bb00cc]; #facade { color: var(--fg); }`);',
            'export const S4 = css("--tok: #123456 !important; @apply bg-[#cc00dd]; #facade { color: var(--fg); }");',
            'export const S5 = createGlobalStyle(`--tok: #123456 !important; #facade { color: var(--fg); }`);',
            'export const S6 = keyframes(`from { --tok: #123456 !important; color: var(--fg); }`);',
            'export function Card() {',
            '  return (<>',
            '    <div css="#facade { color: var(--fg); }" />',
            '    <div css={`--tok: #123456 !important; @apply bg-[#dd00ee]; #facade { color: var(--fg); }`} />',
            '  </>);',
            '}',
            "",
          ].join("\n"),
          "utf8"
        );
        const r86TsxScan = scanTarget(r86Tsx);
        const r86Colors = r86TsxScan.ciFindings.active.filter((f) => f.ruleId === "dsaf/hardcoded-color");
        const r86Tw = r86TsxScan.ciFindings.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary");
        const r86Imp = r86TsxScan.ciFindings.active.filter((f) => f.ruleId === "dsaf/important-override");
        assert.equal(r86Colors.length, 0, `A2 MEDIUM-2/3 + A4: unexpected hardcoded colors: ${JSON.stringify(r86Colors)}`);
        assert.equal(r86Imp.length, 0, `A4 MEDIUM-1: unexpected !important: ${JSON.stringify(r86Imp)}`);
        assert.equal(r86Tw.length, 5, `A2 MEDIUM-2: expected 5 @apply arbitrary findings, got ${JSON.stringify(r86Tw)}`);
      } finally {
        rmSync(r86Dir, { recursive: true, force: true });
      }

      // Round 87 A2 MEDIUM-1/2, A2 LOW-3, A4 LOW-3 regression checks
      const r87Dir = mkdtempSync(join(tmpdir(), "dsaf-r87-"));
      try {
        const r87BlockA = join(r87Dir, "r87-block-a.tsx");
        writeFileSync(
          r87BlockA,
          'export const A = () => <div style={(() => { return "--accent: #ff0000; color: var(--accent);"; })()} />;\n',
          "utf8"
        );
        const r87ScanA = scanTarget(r87BlockA);
        assert.equal(r87ScanA.ciFindings.active.length, 0, `A2 MEDIUM-1 input A: unexpected findings ${JSON.stringify(r87ScanA.ciFindings.active)}`);
        assert.equal(r87ScanA.drift.semanticOrphanCount, 0);

        const r87BlockB = join(r87Dir, "r87-block-b.tsx");
        writeFileSync(
          r87BlockB,
          [
            'import styled from "styled-components";',
            "export const Box = styled.div((p) => {",
            "  return `",
            "    #facade { color: var(--fg); }",
            "    @apply bg-[#ff0000];",
            "    padding: 13px;",
            "  `;",
            "});",
            "",
          ].join("\n"),
          "utf8"
        );
        const r87ScanB = scanTarget(r87BlockB);
        assert.equal(r87ScanB.ciFindings.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 0);
        assert.equal(r87ScanB.ciFindings.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length, 1);
        assert.equal(r87ScanB.ciFindings.active.filter((f) => f.ruleId === "dsaf/off-grid-spacing").length, 1);

        const r87OrphCall = join(r87Dir, "r87-orphan-call.tsx");
        writeFileSync(
          r87OrphCall,
          [
            'import styled from "styled-components";',
            "export const Card = styled.div(() => `",
            "  --unused-card-token: 12px;",
            "  color: var(--fg);",
            "`);",
            "",
          ].join("\n"),
          "utf8"
        );
        const r87OrphScan = scanTarget(r87OrphCall);
        assert.equal(r87OrphScan.drift.semanticOrphanCount, 1, "A2 MEDIUM-2: custom prop in styled() call must be tracked as definedVar/orphan");

        const r87ImportCss = join(r87Dir, "r87-import.css");
        writeFileSync(
          r87ImportCss,
          [
            '@import "./wide-gamut.css" supports(color: oklch(0.7 0.2 240));',
            '@import "./hex.css" supports(color: #ff0000);',
            "",
          ].join("\n"),
          "utf8"
        );
        const r87ImportScan = scanTarget(r87ImportCss);
        assert.equal(r87ImportScan.ciFindings.active.length, 0, `A2 LOW-3: unexpected findings on @import supports(): ${JSON.stringify(r87ImportScan.ciFindings.active)}`);

        const r87CustomStyle = join(r87Dir, "r87-custom-style.tsx");
        writeFileSync(
          r87CustomStyle,
          'export const C = () => <Custom Style={{ color: "#dead00 !important" }} Style="padding: 13px; color: #dead00 !important" />;\n',
          "utf8"
        );
        const r87CustomScan = scanTarget(r87CustomStyle);
        assert.equal(r87CustomScan.ciFindings.active.length, 0, `A4 LOW-3: Custom Style prop leaked: ${JSON.stringify(r87CustomScan.ciFindings.active)}`);
      } finally {
        rmSync(r87Dir, { recursive: true, force: true });
      }
    }

    // Round 88 regressions: unclosed url() outside styles, quoted css="...", /* { */ before color, non-call css() spacing guard
    {
      const r88Dir = mkdtempSync(join(scratch, "r88-"));
      try {
        const r88UrlTsx = join(r88Dir, "r88-url.tsx");
        writeFileSync(
          r88UrlTsx,
          [
            "const hint = `Enter url(foo`;",
            'export const El = () => <div style={{ color: "#ff0000" }} />;',
            "const end = `);`;",
            "",
          ].join("\n"),
          "utf8"
        );
        const r88UrlTsxRes = scanTarget(r88UrlTsx);
        const r88TsxColors = r88UrlTsxRes.ciFindings.active.filter((f) => f.ruleId === "dsaf/hardcoded-color");
        assert.equal(r88TsxColors.length, 1, `R88 F1 TSX: expected 1 color finding, got ${JSON.stringify(r88UrlTsxRes.ciFindings.active)}`);
        assert.equal(r88TsxColors[0].line, 2);

        const r88UrlHtml = join(r88Dir, "r88-url.html");
        writeFileSync(
          r88UrlHtml,
          [
            "<p>See url(foo</p>",
            '<div style="color: #ff0000">x</div>',
            "<p>)</p>",
            "",
          ].join("\n"),
          "utf8"
        );
        const r88UrlHtmlRes = scanTarget(r88UrlHtml);
        const r88HtmlColors = r88UrlHtmlRes.ciFindings.active.filter((f) => f.ruleId === "dsaf/hardcoded-color");
        assert.equal(r88HtmlColors.length, 1, `R88 F1 HTML: expected 1 color finding, got ${JSON.stringify(r88UrlHtmlRes.ciFindings.active)}`);
        assert.equal(r88HtmlColors[0].line, 2);

        const r88QuotedCss = join(r88Dir, "r88-quoted-css.tsx");
        writeFileSync(
          r88QuotedCss,
          'export const C = () => <div css="--accent: #ff0000; --pad: 13px !important; color: var(--accent); padding: 13px;" />;\n',
          "utf8"
        );
        const r88QuotedRes = scanTarget(r88QuotedCss);
        assert.equal(r88QuotedRes.ciFindings.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 0);
        assert.equal(r88QuotedRes.ciFindings.active.filter((f) => f.ruleId === "dsaf/important-override").length, 0);
        assert.equal(r88QuotedRes.ciFindings.active.filter((f) => f.ruleId === "dsaf/off-grid-spacing").length, 1);
        assert.equal(r88QuotedRes.drift.semanticOrphanCount, 1);

        const r88CommentBrace = join(r88Dir, "r88-comment-brace.tsx");
        writeFileSync(
          r88CommentBrace,
          [
            'const s = css("color: #ff0000 /* { */;");',
            'export const D = () => <div css="color: #00ff00 /* { */;" />;',
            "",
          ].join("\n"),
          "utf8"
        );
        const r88BraceRes = scanTarget(r88CommentBrace);
        assert.equal(r88BraceRes.ciFindings.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 2);

        const r88EscUrl = join(r88Dir, "r88-esc-url.tsx");
        writeFileSync(r88EscUrl, 'const u = css("background: url(\\"foo)bar\\"); color: #123456;");\n', "utf8");
        const r88EscUrlRes = scanTarget(r88EscUrl);
        const r88EscColors = r88EscUrlRes.ciFindings.active.filter((f) => f.ruleId === "dsaf/hardcoded-color");
        assert.equal(r88EscColors.length, 1);
        assert.ok(r88EscColors[0].message.includes("#123456"));

        const r88FnCss = join(r88Dir, "r88-fn-css.tsx");
        writeFileSync(
          r88FnCss,
          [
            "export function css(opts = { padding: 13 }) { return opts; }",
            'interface Api { css(opts: { margin: "13px" }): void; }',
            "",
          ].join("\n"),
          "utf8"
        );
        const r88FnRes = scanTarget(r88FnCss);
        assert.equal(r88FnRes.ciFindings.active.length, 0, `R88 F4: expected 0 findings, got ${JSON.stringify(r88FnRes.ciFindings.active)}`);
      } finally {
        rmSync(r88Dir, { recursive: true, force: true });
      }
    }

    // Round 89 regressions: CSS /* ... */ comments in HTML style="..." spacing + color(from ...) end-to-end
    {
      const r89Dir = mkdtempSync(join(scratch, "r89-"));
      try {
        for (const [name, body] of [
          ["card.html", '<div style="padding: 8px /* 13px */;">hi</div>\n<div style="padding: 8px /* ; margin: 13px; */">hi</div>\n'],
          ["Card.vue", '<template><div style="padding: 8px /* 13px */;">hi</div><div style="padding: 8px /* ; margin: 13px; */">hi</div></template>\n'],
        ]) {
          const p = join(r89Dir, name);
          writeFileSync(p, body, "utf8");
          const res = scanTarget(p);
          assert.equal(
            res.ciFindings.active.filter((f) => f.ruleId === "dsaf/off-grid-spacing").length,
            0,
            `R89 A2-L1 (${name}): expected 0 off-grid findings, got ${JSON.stringify(res.ciFindings.active)}`
          );
        }

        const r89RealSp = join(r89Dir, "real-spacing.html");
        writeFileSync(r89RealSp, '<div style="padding: 13px /* ok */;">hi</div>\n', "utf8");
        assert.equal(scanTarget(r89RealSp).ciFindings.active.filter((f) => f.ruleId === "dsaf/off-grid-spacing").length, 1);

        const r89RelCss = join(r89Dir, "rel-color.css");
        writeFileSync(
          r89RelCss,
          ".btn { background: color(from rgb(255, 0, 128) srgb r g b / 0.5); color: color(from var(--brand) srgb r g b / 0.5); }\n",
          "utf8"
        );
        const r89RelRes = scanTarget(r89RelCss);
        assert.equal(
          r89RelRes.ciFindings.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length,
          1,
          `R89 A4-M1 end-to-end: expected 1 hardcoded-color finding, got ${JSON.stringify(r89RelRes.ciFindings.active)}`
        );
      } finally {
        rmSync(r89Dir, { recursive: true, force: true });
      }
    }

    // Round 90 regressions: DTCG shadowed base aliases/ext-mode parity, attrs/call custom-prop & TW tokenized arbitrary, style/css comment & quoted string masking, and <style jsx> template spacing
    {
      // R90 A2-H1: shadowed default-mode alias must NOT emit phantom dark contrast failure when dark override exists
      const r90ShadowTok = {
        palette: {
          bright: { $type: "color", $value: "#ffffff", $extensions: { mode: { light: "#ffffff", dark: "#fef08a" } } },
        },
        surface: {
          card: { $type: "color", $value: "{palette.bright}" },
        },
        dark: {
          surface: {
            card: { $type: "color", $value: "#1e293b" },
          },
          text: {
            primary: { $type: "color", $value: "#f8fafc" },
          },
        },
        light: {
          text: {
            primary: { $type: "color", $value: "#0f172a" },
          },
        },
      };
      const r90ShadowModes = analyzeDtcgModesAndContrast(r90ShadowTok);
      assert.equal(r90ShadowModes.contrast.wcagFailures, 0, `R90 A2-H1: expected 0 WCAG failures, got ${JSON.stringify(r90ShadowModes.contrast)}`);

      const r90BadDark = {
        ...r90ShadowTok,
        dark: {
          ...r90ShadowTok.dark,
          surface: { card: { $type: "color", $value: "#e2e8f0" } },
        },
      };
      assert.ok(analyzeDtcgModesAndContrast(r90BadDark).contrast.wcagFailures > 0, "R90 A2-H1: genuine low-contrast dark override must still fail");

      // R90 A2-L7: DTCG $value referencing light-only token when $extensions.mode.dark explicitly overrides
      const r90ModeRefOk = {
        light: { accent: { $type: "color", $value: "#2563eb" } },
        dark: { accentDark: { $type: "color", $value: "#60a5fa" } },
        btn: {
          bg: {
            $type: "color",
            $value: "{accent}",
            $extensions: { mode: { dark: "{accentDark}" } },
          },
        },
      };
      assert.deepEqual(validateDtcgTokens(r90ModeRefOk).blockingIssues, [], "R90 A2-L7: light fallback with explicit dark ext override must pass");

      const r90ModeRefBad = {
        light: { accent: { $type: "color", $value: "#2563eb" } },
        dark: { accentDark: { $type: "color", $value: "#60a5fa" } },
        btn: {
          missing: { $type: "color", $value: "{missing}", $extensions: { mode: { dark: "{accentDark}" } } },
          wrongMode: { $type: "color", $value: "{accentDark}", $extensions: { mode: { dark: "{accentDark}" } } },
        },
      };
      assert.equal(
        validateDtcgTokens(r90ModeRefBad).blockingIssues.filter((i) => i.type === "unresolved_reference").length,
        2,
        "R90 A2-L7: missing or dark-only fallback target must still report unresolved_reference"
      );

      const r90Dir = mkdtempSync(join(scratch, "r90-"));
      try {
        // R90 A2-M3: styled.div.attrs(...) custom-prop blanking & spacing
        const r90AttrsOk = join(r90Dir, "attrs-ok.tsx");
        writeFileSync(
          r90AttrsOk,
          [
            'import styled from "styled-components";',
            'export const A = styled.div.attrs({ style: "--tok: #112233; color: var(--tok); padding: 13px;" })`color: var(--tok);`;',
            'export const B = styled.div.attrs({ style: { padding: "13px" } })`color: var(--tok);`;',
            "",
          ].join("\n"),
          "utf8"
        );
        const r90AttrsOkRes = scanTarget(r90AttrsOk);
        assert.equal(r90AttrsOkRes.drift.hardcodedColorHits, 0, `R90 A2-M3: expected 0 hardcoded colors, got ${r90AttrsOkRes.drift.hardcodedColorHits}`);
        assert.equal(r90AttrsOkRes.drift.offGridSpacingHits, 2, `R90 A2-M3: expected 2 off-grid hits, got ${r90AttrsOkRes.drift.offGridSpacingHits}`);

        const r90AttrsBad = join(r90Dir, "attrs-bad.tsx");
        writeFileSync(
          r90AttrsBad,
          'import styled from "styled-components";\nexport const C = styled.div.attrs({ style: "color: #112233;" })`display: block;`;\n',
          "utf8"
        );
        assert.equal(scanTarget(r90AttrsBad).drift.hardcodedColorHits, 1, "R90 A2-M3: real hex in attrs string must still fail");

        // R90 A2-M4: varUsageSurface & varRefSurface ignore CSS comments & CSS quoted strings inside style="", css(), and Svelte style=""
        const r90VarDir = join(r90Dir, "var-mask-proj");
        mkdirSync(r90VarDir, { recursive: true });
        writeFileSync(
          join(r90VarDir, "vars.css"),
          ":root { --ghost1: red; --ghost2: blue; --ghost3: green; --ghost4: gold; --real: #111; }\n",
          "utf8"
        );
        writeFileSync(
          join(r90VarDir, "var-mask.tsx"),
          [
            'import { css } from "@emotion/react";',
            'export const X = css("/* color: var(--ghost1); */ content: \'var(--ghost2)\'; color: var(--real);");',
            'export const Y = () => <div style="/* color: var(--ghost3); */ content: \'var(--ghost4)\'; color: var(--real);" />;',
            "",
          ].join("\n"),
          "utf8"
        );
        const r90VarMaskRes = scanTarget(r90VarDir);
        assert.equal(r90VarMaskRes.drift.colorTokenRefs, 2, `R90 A2-M4: expected 2 real var refs, got ${r90VarMaskRes.drift.colorTokenRefs}`);
        assert.equal(r90VarMaskRes.drift.orphanCssVariableCount, 4, `R90 A2-M4: --ghost1..4 must be orphans, got ${JSON.stringify(r90VarMaskRes.drift)}`);

        const r90SvelteMask = join(r90Dir, "var-mask.svelte");
        writeFileSync(
          r90SvelteMask,
          [
            "<style>:root { --ghost5: red; --real: #111; --real2: #222; }</style>",
            '<div style="/* var(--ghost5) */ content: \'var(--ghost5)\'; color: {ok ? \'var(--real)\' : \'var(--real2)\'};">x</div>',
            "",
          ].join("\n"),
          "utf8"
        );
        const r90SvelteRes = scanTarget(r90SvelteMask);
        assert.equal(r90SvelteRes.drift.colorTokenRefs, 2, `R90 A2-M4 Svelte: expected 2 real var refs, got ${r90SvelteRes.drift.colorTokenRefs}`);
        assert.equal(r90SvelteRes.drift.orphanCssVariableCount, 1);

        // R90 A2-M5: tokenized TW arbitrary color classes with #fallback inside var(...)
        const r90TwTok = join(r90Dir, "tw-tok.tsx");
        writeFileSync(
          r90TwTok,
          'export const Ok = () => <div className="bg-[var(--a,#ff00aa)] text-[hsl(var(--primary,#ff00aa))]" />;\n',
          "utf8"
        );
        const r90TwTokRes = scanTarget(r90TwTok);
        assert.equal(r90TwTokRes.drift.tailwind.arbitraryColors, 0, "R90 A2-M5: tokenized arbitrary color must not fail");
        assert.equal(r90TwTokRes.drift.hardcodedColorHits, 0);

        const r90TwBad = join(r90Dir, "tw-bad.tsx");
        writeFileSync(r90TwBad, 'export const Bad = () => <div className="bg-[linear-gradient(var(--a),#ff00aa)]" />;\n', "utf8");
        assert.equal(scanTarget(r90TwBad).drift.tailwind.arbitraryColors, 1);

        // R90 A2-L6: <style jsx> and dangerouslySetInnerHTML template ${...}px spacing
        const r90JsxSp = join(r90Dir, "jsx-spacing.tsx");
        writeFileSync(
          r90JsxSp,
          [
            "export const A = ({ big }: any) => (<style jsx>{`:root { --s: ${13}px; } .btn { padding: ${big ? 13 : 8}px; }`}</style>);",
            "export const B = ({ big }: any) => (<style dangerouslySetInnerHTML={{ __html: `.btn { gap: ${big ? 13 : 8}px; }` }} />);",
            "",
          ].join("\n"),
          "utf8"
        );
        const r90JsxSpRes = scanTarget(r90JsxSp);
        assert.equal(r90JsxSpRes.drift.offGridSpacingHits, 2, `R90 A2-L6: expected 2 off-grid hits (jsx + dangerouslySetInnerHTML), got ${r90JsxSpRes.drift.offGridSpacingHits}`);

        // R92 A2-M1: non-dangerous <style jsx> must not re-run cleanStyleBlockTextPreservingLines in varRefSurface
        const r92Dir = join(r90Dir, "r92-jsx-vars");
        mkdirSync(r92Dir, { recursive: true });
        writeFileSync(join(r92Dir, "vars.css"), ":root { --brand: #1d4ed8; --ghost: #ef4444; }\n", "utf8");
        writeFileSync(
          join(r92Dir, "Comp.tsx"),
          [
            "export const Card = () => (",
            "  <>",
            '    <style jsx>{`.btn::before { content: "var(--ghost)"; color: var(--brand); }`}</style>',
            '    <style jsx>{".alt::before { content: \\"var(--ghost)\\"; color: var(--brand); }"}</style>',
            '    <style dangerouslySetInnerHTML={{ __html: \'.dng::before { content: "var(--ghost)"; color: var(--brand); }\' }} />',
            "  </>",
            ");",
            "",
          ].join("\n"),
          "utf8"
        );
        const r92Res = scanTarget(r92Dir);
        assert.equal(
          r92Res.drift.colorTokenRefs,
          3,
          `R92 A2-M1: expected 3 real var(--brand) refs across template/string/dangerous <style jsx>, got ${r92Res.drift.colorTokenRefs}`
        );
        assert.equal(
          r92Res.drift.orphanCssVariableCount,
          1,
          `R92 A2-M1: --ghost inside CSS content string must stay masked (orphan), got ${JSON.stringify(r92Res.drift)}`
        );

        // R94 A3-M1: dynamic tokenized functional color expressions must not false-positive in audit-tokens
        const r94OkDir = join(r90Dir, "r94-dyn-ok");
        mkdirSync(r94OkDir, { recursive: true });
        writeFileSync(
          join(r94OkDir, "DynOk.tsx"),
          [
            "export const A = styled.div`background: rgba(${themeToken}, 0.5);`;",
            "export const B = styled.div`color: oklch(${lchToken} / 0.5);`;",
            "export const C = styled.div`border-color: color-mix(in srgb, ${tok}, transparent);`;",
            "export const D = () => <style jsx>{`.card { background: rgba(${tok}, 0.5); }`}</style>;",
            "export const E = () => <div style={{ color: `rgba(${tok}, 0.5)` }} />;",
            "export const F = styled.div(() => ({ color: `rgba(${tok}, 0.5)` }));",
            "",
          ].join("\n"),
          "utf8"
        );
        writeFileSync(join(r94OkDir, "DynSvelte.svelte"), '<div style="color: rgba({tok}, 0.5)"></div>\n', "utf8");
        const r94OkRes = scanTarget(r94OkDir);
        assert.equal(
          r94OkRes.drift.hardcodedColorHits,
          0,
          `R94 A3-M1 ok: expected 0 hardcodedColorHits, got ${JSON.stringify(r94OkRes.ciFindings.active)}`
        );

        const r94BadDir = join(r90Dir, "r94-dyn-bad");
        mkdirSync(r94BadDir, { recursive: true });
        writeFileSync(
          join(r94BadDir, "DynBad.tsx"),
          [
            "export const X1 = styled.div`background: rgba(255, 0, 0, ${alpha});`;",
            'export const X2 = styled.div`background: rgba(${"255, 0, 0"}, 0.5);`;',
            "export const X3 = styled.div`background: rgba(${255}, 0, 0, 0.5);`;",
            "export const X4 = styled.div`background: color-mix(in srgb, ${tok}, rgb(255, 0, 0));`;",
            "",
          ].join("\n"),
          "utf8"
        );
        const r94BadRes = scanTarget(r94BadDir);
        assert.equal(
          r94BadRes.drift.hardcodedColorHits,
          4,
          `R94 A3-M1 bad: expected 4 hardcodedColorHits, got ${JSON.stringify(r94BadRes.ciFindings.active)}`
        );
        const r94AlphaMsg = r94BadRes.ciFindings.active.find((f) => f.ruleId === "dsaf/hardcoded-color")?.message || "";
        assert.ok(
          r94AlphaMsg.includes("rgba(255, 0, 0, ${alpha})"),
          `R94 A3-M1 message: expected 'rgba(255, 0, 0, \${alpha})' in '${r94AlphaMsg}'`
        );

        // R95 A3-H2 parity: nested bracket TW arbitrary utilities (e.g. theme(colors.blue[500]))
        const r95TwDir = join(r90Dir, "r95-tw-nested");
        mkdirSync(r95TwDir, { recursive: true });
        writeFileSync(
          join(r95TwDir, "TwNested.tsx"),
          [
            'export const Bad1 = () => <div className="bg-[linear-gradient(theme(colors.blue[500]),#ff0000)]" />;',
            'export const Bad2 = () => <div className="bg-[linear-gradient(#ff0000,theme(colors.blue[500]))]" />;',
            'export const Ok = () => <div className="bg-[theme(colors.blue[500])]" />;',
            "",
          ].join("\n"),
          "utf8"
        );
        const r95TwRes = scanTarget(r95TwDir);
        assert.equal(
          r95TwRes.drift.tailwind.arbitraryColors,
          2,
          `R95 A3-H2: expected 2 nested-bracket arbitraryColors, got ${JSON.stringify(r95TwRes.drift.tailwind)}`
        );
        assert.equal(
          r95TwRes.drift.hardcodedColorHits,
          0,
          `R95 A3-H2: nested TW arbitrary color #ff0000 must stay masked from raw hex drift, got ${r95TwRes.drift.hardcodedColorHits}`
        );
      } finally {
        rmSync(r90Dir, { recursive: true, force: true });
      }
    }

    // R99 A2-L2: template-literal hex colors (`#rrggbb`) in swatches, SVGs, and JS/JSX expressions
    {
      assert.equal(countColorHitsInSegment("const palette = [`#ff0000`, `#00ff00`];"), 2, "R99 A2-L2: template-literal swatch hex hits");
      assert.equal(countColorHitsInSegment("<svg><path fill={`#123456`} /></svg>", true), 1, "R99 A2-L2: template-literal SVG fill hex hit");
      assert.equal(countColorHitsInSegment('<a href={`#123456`}>Jump</a>', true), 0, "R99 A2-L2: template-literal href fragment must stay masked");

      const r99Dir = join(scratch, "r99-backtick-hex");
      mkdirSync(r99Dir, { recursive: true });
      writeFileSync(
        join(r99Dir, "SwatchSvg.tsx"),
        [
          "export const SWATCH_PALETTE = [`#ff0000`, `#00ff00`];",
          "export const Icon = () => <svg viewBox=\"0 0 10 10\"><path fill={`#123456`} /></svg>;",
          "export const Card = () => <div style={{ color: `#abcdef` }} />;",
          "",
        ].join("\n"),
        "utf8"
      );
      const r99Res = scanTarget(r99Dir);
      assert.equal(r99Res.drift.swatchPaletteHits, 2, `R99 A2-L2: expected 2 swatchPaletteHits, got ${JSON.stringify(r99Res.drift)}`);
      assert.equal(r99Res.drift.svgPaletteHits, 1, `R99 A2-L2: expected 1 svgPaletteHits, got ${JSON.stringify(r99Res.drift)}`);
      assert.equal(r99Res.drift.hardcodedColorHits, 1, `R99 A2-L2: expected 1 hardcodedColorHits for template style, got ${JSON.stringify(r99Res.drift)}`);
    }

    // R100 A2-M1/M2/L1 & A3-M2 parity: Svelte use:style/use:css exclusion, --out/--sarif collision, CLI flag-value/conflict validation, '+'-concat parity
    {
      const r100Dir = join(scratch, "r100-parity");
      mkdirSync(r100Dir, { recursive: true });
      writeFileSync(
        join(r100Dir, "UseDirective.svelte"),
        '<div use:style={{ padding: "13px" }} use:css={{ margin: "13px" }}>hi</div>\n',
        "utf8"
      );
      const r100UseRes = scanTarget(r100Dir);
      assert.equal(r100UseRes.drift.offGridSpacingHits, 0, `R100 A2-M1: use:style/use:css must not trigger offGridSpacingHits: ${JSON.stringify(r100UseRes.ciFindings.active)}`);

      writeFileSync(join(r100Dir, "RealStyle.svelte"), '<div style={{ padding: "13px" }}>hi</div>\n', "utf8");
      const r100RealRes = scanTarget(r100Dir);
      assert.equal(r100RealRes.drift.offGridSpacingHits, 1, `R100 A2-M1: real braced style={{ padding: "13px" }} must flag: ${JSON.stringify(r100RealRes.drift)}`);

      const r100ConcatDir = join(scratch, "r100-concat");
      mkdirSync(r100ConcatDir, { recursive: true });
      writeFileSync(
        join(r100ConcatDir, "Concat.tsx"),
        [
          'export const Ok = ({ r }: any) => <div style={{ color: "rgb(" + r + ", 0, 0)" }} />;',
          'export const Bad1 = () => <div style={{ color: "rgb(255, " + "0, 0)" }} />;',
          'export const Bad2 = ({ alpha }: any) => <div style={{ color: "rgba(255, 0, 0, " + alpha + ")" }} />;',
          "",
        ].join("\n"),
        "utf8"
      );
      const r100ConcatRes = scanTarget(r100ConcatDir);
      assert.equal(
        r100ConcatRes.drift.hardcodedColorHits,
        2,
        `R100 concat parity: expected 2 hardcodedColorHits, got ${JSON.stringify(r100ConcatRes.ciFindings.active)}`
      );

      const tokSelfPath = fileURLToPath(import.meta.url);
      const colFile = join(r100Dir, "collision.json");
      const colRes = spawnSync(process.execPath, [tokSelfPath, r100Dir, "--out", colFile, "--sarif", colFile], { encoding: "utf8" });
      assert.equal(colRes.status, 2, `R100 A2-M2: --out/--sarif same path must exit 2: ${colRes.stderr}`);
      assert.equal(existsSync(colFile), false, "R100 A2-M2: failing collision check must not write output");

      const colAlias = join(r100Dir, "sub/../collision.json");
      const colAliasRes = spawnSync(process.execPath, [tokSelfPath, r100Dir, "--out", colFile, "--sarif", colAlias], { encoding: "utf8" });
      assert.equal(colAliasRes.status, 2, "R100 A2-M2: normalized --out/--sarif alias must exit 2");

      if (process.platform === "darwin" || process.platform === "win32") {
        const colCase = join(r100Dir, "COLLISION.JSON");
        const colCaseRes = spawnSync(process.execPath, [tokSelfPath, r100Dir, "--out", colFile, "--sarif", colCase], { encoding: "utf8" });
        assert.equal(colCaseRes.status, 2, "R100 A2-M2: case-variant --out/--sarif collision must exit 2");
      }

      for (const badCliArgs of [
        [r100Dir, "--out=--json"],
        [r100Dir, "--out=-h"],
        [r100Dir, "--sarif=--json"],
        [r100Dir, "--scope=--json"],
        [r100Dir, "--format=--json"],
        ["--json"],
        [r100Dir, "--json", "--github"],
        [r100Dir, "--format", "sarif", "--json"],
        [r100Dir, "--format", "json", "--github"],
      ]) {
        const res = spawnSync(process.execPath, [tokSelfPath, ...badCliArgs], { encoding: "utf8" });
        assert.equal(res.status, 2, `R100 A2-L1: '${badCliArgs.join(" ")}' must exit 2`);
      }
      assert.equal(existsSync(resolve("--json")), false, "R100 A2-L1: --out=--json must not create literal '--json' file");
      assert.equal(existsSync(resolve("-h")), false, "R100 A2-L1: --out=-h must not create literal '-h' file");
    }

    // R101 A2-M1: DTCG __proto__ / constructor / prototype keys must never pollute Object.prototype
    {
      const r101ProtoDir = join(scratch, "r101-proto");
      mkdirSync(r101ProtoDir, { recursive: true });
      writeFileSync(
        join(r101ProtoDir, "tokens.json"),
        '{"__proto__": {"dsafPolluted": "pwned", "$extends": "#/nonexistent"}, "color": {"__proto__": {"nestedPolluted": 1}, "brand": {"$type": "color", "$value": "#112233"}}}\n',
        "utf8"
      );
      const r101ProtoRes = scanTarget(r101ProtoDir);
      assert.equal(({}).dsafPolluted, undefined, "R101 A2-M1: top-level __proto__ must not pollute Object.prototype");
      assert.equal(({}).nestedPolluted, undefined, "R101 A2-M1: nested __proto__ must not pollute Object.prototype");
      assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, "dsafPolluted"), false);
      assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, "$extends"), false);
      assert.equal(r101ProtoRes.dtcg.blockingIssues.length, 0, `R101 A2-M1: expected 0 blockingIssues, got ${JSON.stringify(r101ProtoRes.dtcg.blockingIssues)}`);
    }

    // R103 A2-M1: CRLF line continuations in JS/TSX/CSS-in-JS/Svelte quoted strings
    {
      const r103CrlfDir = join(scratch, "r103-crlf");
      mkdirSync(r103CrlfDir, { recursive: true });
      const crlfCont = "\\" + "\r\n";
      const customPropSrc = `export const Demo = () => <div style={{ "--brand": "a ${crlfCont}, hello", color: "#00ff00" }} />;\n`;
      const tplContentSrc = `import styled from "styled-components";\nexport const Box = styled.div\`content: "line1 ${crlfCont} #ff0000";\`;\n`;
      const spacingTernSrc = `export const Pad = ({ label }) => <div style={{ paddingTop: label === "a ${crlfCont}}" ? "13px" : "8px" }} />;\n`;
      const svelteStyleSrc = `<div style="font-family: 'a${crlfCont}{x}'; padding: 13px;" />\n`;
      writeFileSync(join(r103CrlfDir, "a.tsx"), customPropSrc, "utf8");
      writeFileSync(join(r103CrlfDir, "b.tsx"), tplContentSrc, "utf8");
      writeFileSync(join(r103CrlfDir, "c.tsx"), spacingTernSrc, "utf8");
      writeFileSync(join(r103CrlfDir, "d.svelte"), svelteStyleSrc, "utf8");
      const r103Res = scanTarget(r103CrlfDir);
      const activeRules = (f) => r103Res.ciFindings.active.filter((x) => x.file === f).map((x) => x.ruleId);
      assert.equal(activeRules("a.tsx").includes("dsaf/hardcoded-color"), true, "R103 A2-M1: CRLF continuation inside custom prop string must still flag sibling #00ff00");
      assert.deepEqual(activeRules("b.tsx"), [], "R103 A2-M1: CRLF continuation inside CSS-in-JS content string must stay masked");
      assert.deepEqual(activeRules("c.tsx"), ["dsaf/off-grid-spacing"], "R103 A2-M1: CRLF continuation with } in condition must still flag 13px off-grid spacing");
      assert.deepEqual(activeRules("d.svelte"), ["dsaf/off-grid-spacing"], "R103 A2-M1: CRLF continuation inside Svelte style='...' must not corrupt quoted brace parity");
    }

    // R104 A2-M2: direct calls to resolveDtcgExtends / validateDtcgTokens / analyzeDtcgModesAndContrast with raw __proto__ keys must never pollute or inherit Object.prototype
    {
      const protoPayload = JSON.parse(
        '{"__proto__":{"dsafPollutedExt":true},"base":{"$type":"color","a":{"$value":"#112233","$extensions":{"__proto__":{"extProto":1},"mode":{"dark":"#445566"}}}},"ext":{"$extends":"{base}","__proto__":{"x":1},"b":{"$value":"#778899"}}}'
      );
      const resolvedExt = resolveDtcgExtends(protoPayload);
      assert.equal(Object.getPrototypeOf(resolvedExt), Object.prototype, "R104 A2-M2: resolved root prototype must stay Object.prototype");
      assert.equal(({}).dsafPollutedExt, undefined, "R104 A2-M2: Object.prototype must not be polluted");
      assert.equal(resolvedExt.dsafPollutedExt, undefined, "R104 A2-M2: __proto__ payload must not attach properties to resolved root");
      assert.equal(Object.prototype.hasOwnProperty.call(resolvedExt, "__proto__"), false);
      assert.equal(resolvedExt.ext?.x, undefined, "R104 A2-M2: group __proto__ must be stripped");
      assert.equal(resolvedExt.ext?.a?.$value, "#112233", "R104 A2-M2: inherited leaf $value preserved");
      assert.equal(resolvedExt.ext?.a?.$extensions?.mode?.dark, "#445566", "R104 A2-M2: inherited $extensions.mode preserved");
      assert.equal(resolvedExt.ext?.a?.$extensions?.extProto, undefined, "R104 A2-M2: nested __proto__ in $extensions stripped");

      const valPayload = JSON.parse(
        '{"__proto__":{"pollutedVal":1},"light":{"bg":{"$type":"color","$value":"#ffffff"},"fg":{"$type":"color","$value":"#111827"}},"dark":{"bg":{"$type":"color","$value":"#0f172a"},"fg":{"$type":"color","$value":"#f8fafc"}},"sem":{"$extends":"{light}","__proto__":{"leak":1},"text":{"primary":{"$type":"color","$value":"{fg}","$extensions":{"__proto__":{"extLeak":1},"mode":{"dark":"{dark.fg}"}}}}}}'
      );
      const valRes = validateDtcgTokens(valPayload);
      const modeRes = analyzeDtcgModesAndContrast(valPayload);
      assert.equal(valRes.blockingIssues.length, 0, `R104 A2-M2 validateDtcgTokens blockingIssues: ${JSON.stringify(valRes.blockingIssues)}`);
      assert.equal(({}).pollutedVal, undefined);
      assert.equal(({}).leak, undefined);
      assert.equal(({}).extLeak, undefined);
      assert.ok(modeRes.parity.lightCount >= 2 && modeRes.parity.darkCount >= 2, "R104 A2-M2 analyzeDtcgModesAndContrast must count modes cleanly");
    }

    // Round 145: + "px" spacing concatenation, swatch regex/template interp handling, standalone .light leaf mode parity, and canonical symlink deduplication
    {
      const r145Dir = join(scratch, "r145");
      mkdirSync(join(r145Dir, "spacing"), { recursive: true });
      writeFileSync(
        join(r145Dir, "spacing/App.tsx"),
        [
          'import styled from "styled-components";',
          'export const Box = styled.div`padding: ${(cond ? 13 : 8) + \'px\'};`;',
          'export const Demo = ({ cond }: { cond: boolean }) => (',
          '  <div style={{ padding: 13 + "px", marginTop: (cond ? 11 : 8) + "px", gap: 13 + 7, left: 13 + "rem" }} />',
          ');',
        ].join("\n") + "\n"
      );
      const spacingRes = scanTarget(join(r145Dir, "spacing"));
      assert.equal(spacingRes.drift.offGridSpacingHits, 3, `R145 #1 expected 3 off-grid px hits (13+13+11), got ${JSON.stringify(spacingRes.drift)}`);
      const spacingOffGrid = spacingRes.ciFindings.active.filter((x) => x.ruleId === "dsaf/off-grid-spacing");
      assert.equal(spacingOffGrid.length, 3);

      mkdirSync(join(r145Dir, "swatch"), { recursive: true });
      writeFileSync(
        join(r145Dir, "swatch/Card.tsx"),
        [
          "const COLOR_PALETTE = {",
          "  re: /^#['\"]/,",
          "  re2: /\\{/,",
          '  tpl: `${sep === "`" ? "#111111" : "#222222"}`,',
          '  swatch: "#333333",',
          "};",
          "export function Button() {",
          '  return <button style={{ color: "#ff0000" }}>Buy</button>;',
          "}",
        ].join("\n") + "\n"
      );
      const swatchRes = scanTarget(join(r145Dir, "swatch"));
      assert.equal(swatchRes.drift.hardcodedColorHits, 1, `R145 #2 expected #ff0000 after swatch regex/template, got ${JSON.stringify(swatchRes.drift)}`);
      const btnColor = swatchRes.ciFindings.active.filter((x) => x.ruleId === "dsaf/hardcoded-color");
      assert.equal(btnColor.length, 1);
      assert.equal(btnColor[0].line, 8);

      const leafMismatchVal = validateDtcgTokens({
        tokens: {
          light: { accent: { $type: "color", $value: "#ffffff" } },
          dark: { primary: { $type: "color", $value: "#000000" } },
        },
        palette: {
          light: { $type: "color", $value: "{tokens.accent}" },
        },
      });
      assert.ok(
        leafMismatchVal.blockingIssues.some((i) => i.type === "unresolved_reference" && i.path === "palette.light" && i.target === "tokens.accent"),
        `R145 #3 expected unresolved_reference for standalone palette.light: ${JSON.stringify(leafMismatchVal.blockingIssues)}`
      );
      const leafPairedVal = validateDtcgTokens({
        tokens: {
          light: { accent: { $type: "color", $value: "#ffffff" } },
          dark: { primary: { $type: "color", $value: "#000000" } },
        },
        color: {
          bg: {
            light: { $type: "color", $value: "{tokens.accent}" },
            dark: { $type: "color", $value: "{tokens.primary}" },
          },
        },
      });
      assert.equal(leafPairedVal.blockingIssues.length, 0, `R145 #3 paired leaf .light/.dark expected 0 issues: ${JSON.stringify(leafPairedVal.blockingIssues)}`);

      mkdirSync(join(r145Dir, "sym/src"), { recursive: true });
      writeFileSync(join(r145Dir, "sym/src/bad.css"), ".a { color: #ff0000; }\n");
      let symOk = true;
      try {
        symlinkSync("bad.css", join(r145Dir, "sym/src/a-alias.css"));
        symlinkSync("src", join(r145Dir, "sym/a-dir"));
      } catch {
        symOk = false;
      }
      if (symOk) {
        const symScan = scanTarget(join(r145Dir, "sym"));
        assert.equal(symScan.filesScanned.uiAndStyle, 1, `R145 scanTarget symlink dedupe expected 1 file: ${JSON.stringify(symScan.filesScanned)}`);
        assert.equal(symScan.drift.hardcodedColorHits, 1, `R145 scanTarget symlink dedupe expected 1 color hit: ${JSON.stringify(symScan.drift)}`);
      }
    }

    // Round 146: markup-aware custom-property blanking across Vue :style and JSX prose apostrophes
    {
      const r146Dir = join(scratch, "r146");
      mkdirSync(r146Dir, { recursive: true });
      writeFileSync(
        join(r146Dir, "Comp.vue"),
        '<template><div :style="{ color: \'red\', \'--x\': \'#222\', \'--y\': \'1px !important\' }" /></template>\n'
      );
      writeFileSync(
        join(r146Dir, "Page.tsx"),
        'export const Page = () => <><p>Users\' guide</p><div style={{ color: "red", "--x": "#222", "--y": "1px !important" }} /></>;\n'
      );
      const r146Res = scanTarget(r146Dir);
      assert.equal(r146Res.drift.hardcodedColorHits, 0, `R146 expected 0 hardcodedColorHits: ${JSON.stringify(r146Res.drift)}`);
      assert.equal(r146Res.drift.importantOverrides, 0, `R146 expected 0 importantOverrides: ${JSON.stringify(r146Res.drift)}`);

      writeFileSync(join(r146Dir, "Neg.tsx"), 'export const Neg = () => <div style={{ "--x": "#222", color: "#ff0000" }} />;\n');
      const r146Neg = scanTarget(r146Dir);
      assert.equal(r146Neg.drift.hardcodedColorHits, 1, `R146 expected 1 hardcodedColorHit for #ff0000: ${JSON.stringify(r146Neg.drift)}`);
    }

    // Round 147: multi-file root $extends origin attribution (blocking issues, competing roots, valid inheritance)
    {
      const r147Dir = join(scratch, "r147");
      const caseA = join(r147Dir, "unresolved-root");
      mkdirSync(caseA, { recursive: true });
      writeFileSync(join(caseA, "alpha.tokens.json"), JSON.stringify({ color: { bg: { $type: "color", $value: "#ffffff" } } }));
      writeFileSync(join(caseA, "zeta.tokens.json"), JSON.stringify({ $extends: "{missing.base}" }));
      const resA = scanTarget(caseA);
      assert.equal(
        resA.dtcg.blockingIssues.some(
          (iss) => iss.type === "unresolved_extends" && iss.path === "(root)" && iss.file === "zeta.tokens.json"
        ),
        true,
        `R147 caseA expected root unresolved_extends on zeta.tokens.json: ${JSON.stringify(resA.dtcg.blockingIssues)}`
      );
      assert.equal(
        resA.ciFindings.active.some(
          (f) => f.ruleId === "dsaf/dtcg-unresolved-ref" && f.file === "zeta.tokens.json" && /\(root\)/.test(f.message)
        ),
        true,
        `R147 caseA ciFindings expected zeta.tokens.json: ${JSON.stringify(resA.ciFindings.active)}`
      );
      assert.equal(
        resA.ciFindings.active.some((f) => f.ruleId === "dsaf/dtcg-unresolved-ref" && f.file === "alpha.tokens.json"),
        false,
        `R147 caseA alpha.tokens.json must not receive zeta root error`
      );

      const caseB = join(r147Dir, "competing-root");
      mkdirSync(caseB, { recursive: true });
      writeFileSync(join(caseB, "alpha.tokens.json"), JSON.stringify({ color: { bg: { $type: "color", $value: "#ffffff" } } }));
      writeFileSync(join(caseB, "beta.tokens.json"), JSON.stringify({ $extends: "{missing.first}" }));
      writeFileSync(join(caseB, "zeta.tokens.json"), JSON.stringify({ $extends: "{missing.second}" }));
      const resB = scanTarget(caseB);
      const rootIssB = resB.dtcg.blockingIssues.find((iss) => iss.path === "(root)");
      assert.ok(rootIssB, `R147 caseB expected root blocking issue: ${JSON.stringify(resB.dtcg.blockingIssues)}`);
      assert.equal(rootIssB.target, "{missing.first}", "R147 caseB first non-mode root $extends survives merge");
      assert.equal(rootIssB.file, "beta.tokens.json", "R147 caseB origin must match surviving beta.tokens.json");

      const caseC = join(r147Dir, "valid-root");
      mkdirSync(caseC, { recursive: true });
      writeFileSync(join(caseC, "alpha.tokens.json"), JSON.stringify({ base: { accent: { $type: "color", $value: "#2563eb" } } }));
      writeFileSync(join(caseC, "zeta.tokens.json"), JSON.stringify({ $extends: "{base}" }));
      const resC = scanTarget(caseC);
      assert.equal(resC.dtcg.blockingIssues.length, 0, `R147 caseC expected 0 blockingIssues: ${JSON.stringify(resC.dtcg.blockingIssues)}`);
      const zetaRep = resC.dtcgFiles.find((r) => r.file === "zeta.tokens.json");
      const alphaRep = resC.dtcgFiles.find((r) => r.file === "alpha.tokens.json");
      assert.equal(zetaRep?.tokenCount, 1, `R147 caseC expected inherited root token attributed to zeta.tokens.json: ${JSON.stringify(resC.dtcgFiles)}`);
      assert.equal(alphaRep?.tokenCount, 1, `R147 caseC expected base token attributed to alpha.tokens.json: ${JSON.stringify(resC.dtcgFiles)}`);
    }

    // Round 148: markup-aware isValidJsObjKeyPos in definedVars/CSS scanning + unspaced hex parity
    {
      const r148Dir = join(scratch, "r148");
      const vueCase = join(r148Dir, "vue-var");
      mkdirSync(vueCase, { recursive: true });
      writeFileSync(
        join(vueCase, "App.vue"),
        "<template>\n  <div :style=\"{ color: '#ff0000', '--v2': '#112233' }\" />\n</template>\n"
      );
      const vueRes = scanTarget(vueCase);
      assert.equal(vueRes.drift.definedCssVariables, 1, `R148 vue expected definedCssVariables=1: ${JSON.stringify(vueRes.drift)}`);
      assert.equal(vueRes.drift.orphanCssVariableCount, 1);
      assert.equal(vueRes.drift.orphanCssVariablesSample.includes("--v2"), true);
      assert.equal(vueRes.drift.hardcodedColorHits, 1);
      assert.equal(
        vueRes.ciFindings.active.some((f) => f.ruleId === "dsaf/semantic-orphan-var" && f.message.includes("--v2")),
        true,
        `R148 vue expected semantic-orphan-var for --v2: ${JSON.stringify(vueRes.ciFindings.active)}`
      );

      const tsxCase = join(r148Dir, "tsx-var");
      mkdirSync(tsxCase, { recursive: true });
      writeFileSync(
        join(tsxCase, "Page.tsx"),
        'export const P = () => <><p>Users\' guide</p><div style={{ color: "red", "--v3": "#112233" }} /></>;\n'
      );
      const tsxRes = scanTarget(tsxCase);
      assert.equal(tsxRes.drift.definedCssVariables, 1, `R148 tsx expected definedCssVariables=1: ${JSON.stringify(tsxRes.drift)}`);
      assert.equal(tsxRes.drift.orphanCssVariableCount, 1);

      const hexCase = join(r148Dir, "unspaced-hex");
      mkdirSync(hexCase, { recursive: true });
      writeFileSync(
        join(hexCase, "a.scss"),
        ".a { background: #{#abcdef}; border: 1px solid#ff0000; outline: calc(1 * 1px)#123456; }\n"
      );
      const hexRes = scanTarget(hexCase);
      assert.equal(hexRes.drift.hardcodedColorHits, 3, `R148 scss expected 3 hardcodedColorHits: ${JSON.stringify(hexRes.drift)}`);

      const jsxTwCase = join(r148Dir, "jsx-tw-hex");
      mkdirSync(jsxTwCase, { recursive: true });
      writeFileSync(
        join(jsxTwCase, "Comp.tsx"),
        'export const A = () => <div style={{ border: "1px solid#ff0000" }} className="border-[1px_solid#223344]" />;\n'
      );
      const jsxTwRes = scanTarget(jsxTwCase);
      assert.equal(jsxTwRes.drift.hardcodedColorHits, 1, `R148 jsx expected 1 hardcodedColorHit: ${JSON.stringify(jsxTwRes.drift)}`);
      assert.equal(jsxTwRes.drift.tailwind.arbitraryColors, 1, `R148 tw expected 1 arbitraryColor: ${JSON.stringify(jsxTwRes.drift.tailwind)}`);

      const negCase = join(r148Dir, "neg-hex");
      mkdirSync(negCase, { recursive: true });
      writeFileSync(join(negCase, "entity.html"), '<div style="padding: 8px;&#160;color: var(--fg)" />\n');
      writeFileSync(
        join(negCase, "priv.tsx"),
        'class X { #abc = "var(--fg)"; render() { return <div style={{ color: this.#abc }} />; } }\n'
      );
      const negRes = scanTarget(negCase);
      assert.equal(negRes.drift.hardcodedColorHits, 0, `R148 neg controls expected 0 hardcodedColorHits: ${JSON.stringify(negRes.drift)}`);
    }

    // Round 149: Tailwind hash-variant masking inside @apply + recursive color-mix/light-dark functional colors
    {
      const r149Dir = join(scratch, "r149");
      const varDir = join(r149Dir, "tw-hash-variant");
      mkdirSync(varDir, { recursive: true });
      writeFileSync(join(varDir, "a.css"), ".btn { @apply [&>#abcdef]:p-4; }\n");
      writeFileSync(join(varDir, "Comp.vue"), "<template><button /></template>\n<style>.btn { @apply [&>#123456]:p-4; }</style>\n");
      writeFileSync(join(varDir, "Styled.tsx"), "export const B = styled.div`@apply [&>#654321]:p-4;`;\n");
      const varRes = scanTarget(varDir);
      assert.equal(varRes.drift.hardcodedColorHits, 0, `R149 tw-hash-variant expected 0 hardcodedColorHits: ${JSON.stringify(varRes.drift)}`);
      assert.equal(varRes.ciFindings.active.length, 0, `R149 tw-hash-variant expected 0 active findings: ${JSON.stringify(varRes.ciFindings.active)}`);

      const mixedVarDir = join(r149Dir, "tw-hash-mixed");
      mkdirSync(mixedVarDir, { recursive: true });
      writeFileSync(join(mixedVarDir, "mix.css"), ".btn { @apply [&>#abcdef]:bg-[#123456]; color: #ff0000; }\n");
      const mixedRes = scanTarget(mixedVarDir);
      assert.equal(mixedRes.drift.hardcodedColorHits, 1, `R149 mixed expected 1 hardcodedColorHit (#ff0000): ${JSON.stringify(mixedRes.drift)}`);
      assert.equal(mixedRes.drift.tailwind.arbitraryColors, 1, `R149 mixed expected 1 tw arbitraryColor: ${JSON.stringify(mixedRes.drift.tailwind)}`);

      const mixFnDir = join(r149Dir, "color-mix");
      mkdirSync(mixFnDir, { recursive: true });
      writeFileSync(
        join(mixFnDir, "mix.css"),
        ".a {\n  color: color-mix(\n    in srgb,\n    #123456 50%,\n    rgb(10, 20, 30)\n  );\n}\n"
      );
      const mixFnRes = scanTarget(mixFnDir);
      assert.equal(mixFnRes.drift.hardcodedColorHits, 2, `R149 color-mix expected 2 hardcodedColorHits: ${JSON.stringify(mixFnRes.drift)}`);

      const ldFnDir = join(r149Dir, "light-dark-fn");
      mkdirSync(ldFnDir, { recursive: true });
      writeFileSync(join(ldFnDir, "ld.css"), ".x { color: light-dark(#ffffff, oklch(0.6 0.2 250)); }\n");
      const ldFnRes = scanTarget(ldFnDir);
      assert.equal(ldFnRes.drift.hardcodedColorHits, 2, `R149 light-dark expected 2 hardcodedColorHits: ${JSON.stringify(ldFnRes.drift)}`);

      const fbOkDir = join(r149Dir, "var-fb-ok");
      mkdirSync(fbOkDir, { recursive: true });
      writeFileSync(join(fbOkDir, "ok.css"), ".y { color: color-mix(in srgb, #123456 50%, var(--fg, rgb(10, 20, 30))); }\n");
      const fbOkRes = scanTarget(fbOkDir);
      assert.equal(fbOkRes.drift.hardcodedColorHits, 1, `R149 var fallback expected 1 hardcodedColorHit (#123456 only): ${JSON.stringify(fbOkRes.drift)}`);
    }

    // Round 150: preserve semantic .dark/.light role segments in DTCG contrast pairing
    {
      const ldRoleRes = analyzeDtcgModesAndContrast({
        surface: {
          default: { $type: "color", $value: "light-dark(#ffffff, #111827)" },
          dark: { $type: "color", $value: "light-dark(#0f172a, #f8fafc)" },
        },
        text: {
          primary: { $type: "color", $value: "light-dark(#0f172a, #f8fafc)" },
          dark: { $type: "color", $value: "light-dark(#f8fafc, #0f172a)" },
        },
      });
      assert.equal(
        ldRoleRes.contrast.wcagFailures,
        0,
        `R150 light-dark semantic .dark expected 0 wcagFailures: ${JSON.stringify(ldRoleRes.contrast.failingPairs)}`
      );
      assert.equal(ldRoleRes.contrast.pairsEvaluated, 4, `R150 light-dark expected 4 intra-polarity pairs`);

      const extRoleRes = analyzeDtcgModesAndContrast({
        surface: {
          default: { $type: "color", $value: "#ffffff", $extensions: { modes: { light: "#ffffff", dark: "#111827" } } },
          dark: { $type: "color", $value: "#0f172a", $extensions: { modes: { light: "#0f172a", dark: "#f8fafc" } } },
        },
        text: {
          primary: { $type: "color", $value: "#0f172a", $extensions: { modes: { light: "#0f172a", dark: "#f8fafc" } } },
          dark: { $type: "color", $value: "#f8fafc", $extensions: { modes: { light: "#f8fafc", dark: "#0f172a" } } },
        },
      });
      assert.equal(
        extRoleRes.contrast.wcagFailures,
        0,
        `R150 $extensions.modes semantic .dark expected 0 wcagFailures: ${JSON.stringify(extRoleRes.contrast.failingPairs)}`
      );
      assert.equal(extRoleRes.contrast.pairsEvaluated, 4, `R150 $extensions.modes expected 4 intra-polarity pairs`);

      const dualRoleRes = analyzeDtcgModesAndContrast({
        surface: {
          light: { $type: "color", $value: "light-dark(#ffffff, #1e293b)" },
          dark: { $type: "color", $value: "light-dark(#0f172a, #f8fafc)" },
        },
        text: {
          light: { $type: "color", $value: "light-dark(#0f172a, #f8fafc)" },
          dark: { $type: "color", $value: "light-dark(#f8fafc, #0f172a)" },
        },
      });
      assert.equal(
        dualRoleRes.contrast.wcagFailures,
        0,
        `R150 dual semantic .light+.dark light-dark expected 0 wcagFailures: ${JSON.stringify(dualRoleRes.contrast.failingPairs)}`
      );
      assert.equal(dualRoleRes.contrast.pairsEvaluated, 4, `R150 dual semantic .light+.dark expected 4 pairs`);

      const prefixRoleRes = analyzeDtcgModesAndContrast({
        light: {
          surface: {
            default: { $type: "color", $value: "#ffffff" },
            dark: { $type: "color", $value: "#0f172a" },
          },
          text: {
            primary: { $type: "color", $value: "#0f172a" },
            dark: { $type: "color", $value: "#f8fafc" },
          },
        },
        dark: {
          surface: {
            default: { $type: "color", $value: "#111827" },
            dark: { $type: "color", $value: "#f8fafc" },
          },
          text: {
            primary: { $type: "color", $value: "#f8fafc" },
            dark: { $type: "color", $value: "#0f172a" },
          },
        },
      });
      assert.equal(
        prefixRoleRes.contrast.wcagFailures,
        0,
        `R150 dark.surface.dark prefix mode expected 0 wcagFailures: ${JSON.stringify(prefixRoleRes.contrast.failingPairs)}`
      );
      assert.equal(prefixRoleRes.contrast.pairsEvaluated, 4, `R150 dark.surface.dark prefix mode expected 4 pairs`);
    }

    // Round 152: preserve root $extends $type without cross-file leaks & skip TS generics in hasTopComp
    {
      const r152Dir = join(scratch, "r152");
      const rootExtDir = join(r152Dir, "root-ext");
      mkdirSync(rootExtDir, { recursive: true });
      writeFileSync(
        join(rootExtDir, "base.tokens.json"),
        JSON.stringify({
          base: { accent: { $value: "#ff0000" }, pad: { $type: "dimension", $value: "8px" } },
          other: { gap: { $value: "8px" } },
        })
      );
      writeFileSync(
        join(rootExtDir, "theme.tokens.json"),
        JSON.stringify({ $extends: "{base}", $type: "color" })
      );
      const rootExtRes = scanTarget(rootExtDir);
      const themeRep = rootExtRes.dtcgFiles.find((f) => f.file.endsWith("theme.tokens.json"));
      assert.ok(themeRep, "R152 theme.tokens.json report must exist");
      assert.equal(themeRep.typedCount, 2, `R152 root $extends+$type expected typedCount=2: ${JSON.stringify(themeRep)}`);
      assert.equal(themeRep.missingTypeIssues.length, 0, `R152 root $extends+$type expected 0 missingTypeIssues: ${JSON.stringify(themeRep.missingTypeIssues)}`);
      assert.equal(
        rootExtRes.dtcg.missingTypeIssues.some((m) => m.path === "accent" || m.path === "pad"),
        false,
        `R152 inherited accent/pad must be typed: ${JSON.stringify(rootExtRes.dtcg.missingTypeIssues)}`
      );
      const extMergedFlat = flattenTokens({
        base: { accent: { $value: "#ff0000" }, pad: { $type: "dimension", $value: "8px" } },
        ...prepareFileTreeForMerge({ $extends: "{base}", $type: "color" }),
      });
      assert.equal(extMergedFlat.find((t) => t.path === "accent")?.type, "color");
      assert.equal(extMergedFlat.find((t) => t.path === "pad")?.type, "dimension");
      assert.ok(
        rootExtRes.dtcg.missingTypeIssues.some((m) => m.path === "other.gap"),
        `R152 base other.gap must still report missing_type (zero cross-file leak): ${JSON.stringify(rootExtRes.dtcg.missingTypeIssues)}`
      );

      const modeExtDir = join(r152Dir, "mode-ext");
      mkdirSync(modeExtDir, { recursive: true });
      writeFileSync(
        join(modeExtDir, "base.tokens.json"),
        JSON.stringify({ base: { accent: { $value: "#ff0000" } } })
      );
      writeFileSync(
        join(modeExtDir, "light.tokens.json"),
        JSON.stringify({ $extends: "{base}", $type: "color" })
      );
      writeFileSync(
        join(modeExtDir, "light-other.tokens.json"),
        JSON.stringify({ gap: { $value: "8px" } })
      );
      const modeExtRes = scanTarget(modeExtDir);
      assert.equal(
        modeExtRes.dtcg.missingTypeIssues.some((m) => m.path === "light.accent"),
        false,
        `R152 light.tokens.json root $extends+$type must type light.accent: ${JSON.stringify(modeExtRes.dtcg.missingTypeIssues)}`
      );
      assert.equal(
        modeExtRes.dtcg.missingTypeIssues.some((m) => m.path === "light.gap"),
        true,
        `R152 light-other.tokens.json light.gap must keep missing_type (zero leak): ${JSON.stringify(modeExtRes.dtcg.missingTypeIssues)}`
      );

      const tsGapDir = join(r152Dir, "ts-generic-spacing");
      mkdirSync(tsGapDir, { recursive: true });
      writeFileSync(
        join(tsGapDir, "Comp.tsx"),
        'export const X = () => <div style={{ padding: (getSpace<Props>("x") ? "13px" : "8px") || "16px" }} />;\n'
      );
      const tsGapRes = scanTarget(tsGapDir);
      assert.equal(tsGapRes.drift.offGridSpacingHits, 1, `R152 TS generic spacing expected 1 offGridSpacingHit: ${JSON.stringify(tsGapRes.drift)}`);
    }

    // R154: non-root subgroup $extends+$type across multi-file merge + preserving var(--*) inside color-mix/light-dark recursion
    {
      const r154Dir = join(scratch, "r154");
      mkdirSync(r154Dir, { recursive: true });
      for (const [label, fileA, fileB] of [
        ["order-ab", "01-a.tokens.json", "02-b.tokens.json"],
        ["order-ba", "02-a.tokens.json", "01-b.tokens.json"],
      ]) {
        const subDir = join(r154Dir, label);
        mkdirSync(subDir, { recursive: true });
        writeFileSync(
          join(subDir, fileA),
          JSON.stringify({
            base: { fg: { $value: "#111111" } },
            comp: { $extends: "{base}", $type: "color", bg: { $value: "#ffffff" } },
          })
        );
        writeFileSync(
          join(subDir, fileB),
          JSON.stringify({
            comp: { pad: { $type: "dimension", $value: "12px" }, note: { $value: "hello" } },
          })
        );
        const res = scanTarget(subDir);
        assert.equal(res.dtcg.typedCount, 3, `R154 ${label} expected typedCount=3: ${JSON.stringify(res.dtcg)}`);
        const missPaths = new Set(res.dtcg.missingTypeIssues.map((m) => m.path));
        assert.equal(missPaths.has("comp.fg"), false, `R154 ${label} comp.fg must keep inherited color $type`);
        assert.equal(missPaths.has("base.fg"), true, `R154 ${label} base.fg must report missing_type`);
        assert.equal(missPaths.has("comp.note"), true, `R154 ${label} comp.note must not leak $extends $type from sibling file`);
      }

      const colorDir = join(r154Dir, "color-mix-var");
      mkdirSync(colorDir, { recursive: true });
      writeFileSync(
        join(colorDir, "a.css"),
        [
          ".a { color: light-dark(rgb(var(--a) / 0.5), #ff0000); }",
          ".b { color: color-mix(in srgb, oklch(from var(--brand) l c h), #ff0000 /* dsaf-ignore dsaf/hardcoded-color -- fallback dark contrast */); }",
          ".c { color: color-mix(in srgb, rgba(var(--rgb, 10, 20, 30), 0.5), #ff0000 /* dsaf-ignore dsaf/hardcoded-color -- fallback dark contrast */); }",
          ".d { color: color-mix(in srgb, color(from var(--brand) display-p3 r g b), #ff0000 /* dsaf-ignore dsaf/hardcoded-color -- fallback dark contrast */); }",
          ".e { color: color-mix(in srgb, var(--accent, rgb(1, 2, 3)), #ff0000 /* dsaf-ignore dsaf/hardcoded-color -- fallback dark contrast */); }",
        ].join("\n") + "\n"
      );
      const colorScan = scanTarget(colorDir);
      assert.equal(colorScan.drift.hardcodedColorHits, 5, `R154 color-mix/light-dark var preservation expected 5 raw hex hits (0 functional): ${JSON.stringify(colorScan.drift)}`);
      assert.equal(colorScan.ciFindings.counts.reflex, 1, `R154 expected 1 unwaived reflex finding: ${JSON.stringify(colorScan.ciFindings)}`);
      assert.equal(colorScan.ciFindings.counts.waived, 4, `R154 expected 4 waived hex findings: ${JSON.stringify(colorScan.ciFindings)}`);

      const negDir = join(r154Dir, "color-mix-neg");
      mkdirSync(negDir, { recursive: true });
      writeFileSync(
        join(negDir, "neg.css"),
        ".bad { color: color-mix(in srgb, #ff0000, rgb(1, 2, 3)); }\n"
      );
      const negScan = scanTarget(negDir);
      assert.equal(negScan.drift.hardcodedColorHits, 2, `R154 color-mix unwaived sibling rgb(1,2,3) expected 2 hits: ${JSON.stringify(negScan.drift)}`);
    }

    // R156: (1) multi-level $extends $type propagation, (2) direct resolveDtcgExtends preserves base $type when child overrides $type,
    // (3) CSS-in-JS escaped @apply Tailwind utilities do not double-count as hardcodedColorHits
    {
      const r156Dir = join(scratch, "r156");
      mkdirSync(r156Dir, { recursive: true });

      const chainDir = join(r156Dir, "extends-chain");
      mkdirSync(chainDir, { recursive: true });
      writeFileSync(
        join(chainDir, "tokens.tokens.json"),
        JSON.stringify({
          base: { w0: { $value: 400 } },
          mid: { $extends: "{base}", $type: "fontWeight", w1: { $value: 700 } },
          leaf: { $extends: "{mid}", w2: { $value: "black" } },
          subleaf: { $extends: "{leaf}", w3: { $value: "bold" } },
        })
      );
      const chainRes = scanTarget(chainDir);
      const chainMiss = new Set(chainRes.dtcg.missingTypeIssues.map((m) => m.path));
      assert.equal(chainMiss.has("base.w0"), true);
      assert.equal(chainMiss.has("mid.w1"), false);
      assert.equal(chainMiss.has("leaf.w2"), false, `R156 leaf.w2 must inherit mid.$type: ${JSON.stringify(chainRes.dtcg.missingTypeIssues)}`);
      assert.equal(chainMiss.has("subleaf.w3"), false, `R156 subleaf.w3 must inherit mid.$type transitively: ${JSON.stringify(chainRes.dtcg.missingTypeIssues)}`);

      const directRes = resolveDtcgExtends({
        base: { $type: "fontWeight", heavy: { $value: "black" } },
        btn: { $extends: "{base}", $type: "dimension", pad: { $value: "8px" } },
      });
      assert.equal(directRes.btn.heavy.$type, "fontWeight", `R156 direct resolveDtcgExtends must preserve base heavy $type: ${JSON.stringify(directRes)}`);
      assert.equal(directRes.btn.$type, "dimension");

      const escTwDir = join(r156Dir, "esc-tw");
      mkdirSync(escTwDir, { recursive: true });
      writeFileSync(
        join(escTwDir, "Comp.tsx"),
        [
          'export const A = () => <style jsx>{\`@apply bg\\u002d\\u005b#ff00aa\\u005d;\`}</style>;',
          'const B = styled.div\`color: \\u0023112233; @apply bg\\u002d\\u005b#445566\\u005d;\`;',
        ].join("\n") + "\n"
      );
      const escTwRes = scanTarget(escTwDir);
      assert.equal(escTwRes.drift.tailwind.arbitraryColors, 2, `R156 escaped @apply TW count expected 2: ${JSON.stringify(escTwRes.drift)}`);
      assert.equal(escTwRes.drift.hardcodedColorHits, 1, `R156 escaped @apply TW must not double-count as hardcodedColorHits: ${JSON.stringify(escTwRes.drift)}`);
    }

    // Round 158: Sibling surface scoping outside .components., tokens/auth*.json DTCG gating, @theme color utility refs, non-string $extends
    {
      const r158Dir = join(scratch, "r158");

      const compScopeDir = join(r158Dir, "comp-scope");
      mkdirSync(join(compScopeDir, "tokens"), { recursive: true });
      writeFileSync(
        join(compScopeDir, "tokens/tokens.json"),
        JSON.stringify({
          color: {
            $type: "color",
            card: { bg: { $value: "#ffffff" }, fg: { $value: "#111111" } },
            tooltip: { bg: { $value: "#111111" }, fg: { $value: "#ffffff" } },
          },
        })
      );
      const compScopeRes = scanTarget(compScopeDir);
      assert.equal(compScopeRes.dtcgModes.contrast.wcagFailures, 0, `R158 sibling surface groups must not cross-pair: ${JSON.stringify(compScopeRes.dtcgModes.contrast)}`);

      const compBadDir = join(r158Dir, "comp-bad");
      mkdirSync(join(compBadDir, "tokens"), { recursive: true });
      writeFileSync(
        join(compBadDir, "tokens/tokens.json"),
        JSON.stringify({
          color: {
            $type: "color",
            card: { bg: { $value: "#ffffff" }, fg: { $value: "#fafafa" } },
            tooltip: { bg: { $value: "#111111" }, fg: { $value: "#ffffff" } },
          },
        })
      );
      assert.equal(scanTarget(compBadDir).dtcgModes.contrast.wcagFailures, 1, "R158 same-group card.fg vs card.bg must still fail");

      const pageElevDir = join(r158Dir, "page-elev");
      mkdirSync(join(pageElevDir, "tokens"), { recursive: true });
      writeFileSync(
        join(pageElevDir, "tokens/tokens.json"),
        JSON.stringify({
          color: {
            $type: "color",
            surface: { base: { $value: "#ffffff" }, elevated: { bg: { $value: "#ffffff" } } },
            text: { primary: { $value: "#fafafa" } },
          },
        })
      );
      assert.equal(scanTarget(pageElevDir).dtcgModes.contrast.wcagFailures, 2, "R158 page-level surface.base & surface.elevated.bg must pair with page text.primary");

      const unpairDir = join(r158Dir, "unpaired-container");
      mkdirSync(join(unpairDir, "tokens"), { recursive: true });
      writeFileSync(
        join(unpairDir, "tokens/tokens.json"),
        JSON.stringify({
          color: {
            $type: "color",
            bg: { $value: "#ffffff" },
            text: { $value: "#111111" },
            tooltip: { bg: { $value: "#111111" } },
          },
        })
      );
      assert.equal(scanTarget(unpairDir).dtcgModes.contrast.wcagFailures, 1, "R158 unpaired container bg without container fg must still pair with page text");

      const authDtcgDir = join(r158Dir, "auth-dtcg");
      mkdirSync(join(authDtcgDir, "tokens"), { recursive: true });
      mkdirSync(join(authDtcgDir, "auth"), { recursive: true });
      writeFileSync(
        join(authDtcgDir, "tokens/auth.json"),
        JSON.stringify({ color: { $type: "color", fg: { $value: "#fafafa" }, bg: { $value: "#ffffff" } } })
      );
      writeFileSync(
        join(authDtcgDir, "tokens/auth-tokens.json"),
        JSON.stringify({ secret: { $type: "color", $value: "#ff0000" } })
      );
      writeFileSync(
        join(authDtcgDir, "auth/tokens.json"),
        JSON.stringify({ secret: { $type: "color", $value: "#ff0000" } })
      );
      const authDtcgRes = scanTarget(authDtcgDir);
      assert.equal(authDtcgRes.filesScanned.tokenJson, 1, "R158 tokens/auth.json DTCG scanned; auth-tokens.json & auth/tokens.json still excluded");
      assert.equal(authDtcgRes.dtcgModes.contrast.wcagFailures, 1, "R158 tokens/auth.json contrast failure must be reported");

      const authCredDir = join(r158Dir, "auth-cred");
      mkdirSync(join(authCredDir, "tokens"), { recursive: true });
      writeFileSync(
        join(authCredDir, "tokens/auth.json"),
        JSON.stringify({ access_token: "secret-abc", expires_in: 3600, color: "#111111" })
      );
      const authCredRes = scanTarget(authCredDir);
      assert.equal(authCredRes.filesScanned.tokenJson, 0, "R158 non-DTCG tokens/auth.json must stay excluded");

      const themeTwDir = join(r158Dir, "theme-tw");
      mkdirSync(join(themeTwDir, "src"), { recursive: true });
      writeFileSync(join(themeTwDir, "src/theme.css"), "@theme { --color-brand: #0055ff; --color-ink: #111111; }\n");
      writeFileSync(
        join(themeTwDir, "src/Card.tsx"),
        'export function Card() { return <div className="bg-brand hover:text-ink/80" style={{ color: "#123456" }}>Hi</div>; }\n'
      );
      const themeTwRes = scanTarget(themeTwDir);
      assert.equal(themeTwRes.drift.colorTokenRefs, 2, `R158 @theme color utilities must count in colorTokenRefs: ${JSON.stringify(themeTwRes.drift)}`);
      assert.equal(themeTwRes.drift.hardcodedColorHits, 1);
      assert.equal(themeTwRes.drift.tokenCompliancePct, 66.7, `R158 @theme compliance expected 66.7: ${JSON.stringify(themeTwRes.drift)}`);

      const badExtDir = join(r158Dir, "bad-ext");
      mkdirSync(join(badExtDir, "tokens"), { recursive: true });
      writeFileSync(
        join(badExtDir, "tokens/tokens.json"),
        JSON.stringify({ base: { $type: "color", bg: { $value: "#ffffff" } }, badArrExt: { $extends: ["{nonexistent}"] } })
      );
      const badExtRes = scanTarget(badExtDir);
      assert.ok(
        badExtRes.dtcg.blockingIssues.some((iss) => iss.type === "unresolved_extends" && iss.path === "badArrExt"),
        `R158 non-string $extends must report unresolved_extends: ${JSON.stringify(badExtRes.dtcg.blockingIssues)}`
      );
    }

    // Round 160: mode-scoped file + $extensions.mode hoisting, flat component slug stripping/container pairing, space-containing DTCG refs, and --ds-css/--scope support
    {
      const r160Dir = join(scratch, "r160");
      const modeMixDir = join(r160Dir, "mode-ext-mix");
      mkdirSync(join(modeMixDir, "tokens"), { recursive: true });
      writeFileSync(
        join(modeMixDir, "tokens/base.tokens.json"),
        JSON.stringify({ color: { bg: { $type: "color", $value: "#ffffff" }, fg: { $type: "color", $value: "#111111" } } })
      );
      writeFileSync(
        join(modeMixDir, "tokens/dark.tokens.json"),
        JSON.stringify({
          color: {
            bg: { $type: "color", $value: "#111111" },
            fg: { $type: "color", $value: "#f8fafc" },
            darkOnlyCard: { $type: "color", $value: "#1a1a1a" },
            hybrid: {
              $type: "color",
              $value: "#eeeeee",
              $extensions: { mode: { light: "#eeeeee", dark: "#222222" } },
            },
          },
        })
      );
      const mmRes = scanTarget(modeMixDir);
      assert.equal(mmRes.dtcg.blockingIssues.length, 0, `R160 mode+extMode mix blockingIssues: ${JSON.stringify(mmRes.dtcg.blockingIssues)}`);
      assert.equal(mmRes.dtcgModes.parity.missingInLight.includes("color.darkOnlyCard"), true, "darkOnlyCard must stay dark-scoped");
      assert.equal(mmRes.dtcgModes.parity.missingInDark.includes("color.darkOnlyCard"), false);
      assert.equal(mmRes.dtcgModes.contrast.wcagFailures > 0, false, `R160 mode+extMode expected 0 contrast failures: ${JSON.stringify(mmRes.dtcgModes.contrast)}`);

      const flatCompToks = [
        { path: "text-field.bg", mode: "default", type: "color", value: "#ffffff", rawValue: "#ffffff", rgba: [255, 255, 255, 1], alpha: 1 },
        { path: "text-field.text", mode: "default", type: "color", value: "#111111", rawValue: "#111111", rgba: [17, 17, 17, 1], alpha: 1 },
        { path: "icon-button.surface", mode: "default", type: "color", value: "#ffffff", rawValue: "#ffffff", rgba: [255, 255, 255, 1], alpha: 1 },
        { path: "icon-button.text", mode: "default", type: "color", value: "#111111", rawValue: "#111111", rgba: [17, 17, 17, 1], alpha: 1 },
        { path: "button.surface", mode: "default", type: "color", value: "#ffffff", rawValue: "#ffffff", rgba: [255, 255, 255, 1], alpha: 1 },
        { path: "button.onSurface", mode: "default", type: "color", value: "#111111", rawValue: "#111111", rgba: [17, 17, 17, 1], alpha: 1 },
        { path: "button.primary", mode: "default", type: "color", value: "#ffffff", rawValue: "#ffffff", rgba: [255, 255, 255, 1], alpha: 1 },
        { path: "button.onPrimary", mode: "default", type: "color", value: "#dddddd", rawValue: "#dddddd", rgba: [221, 221, 221, 1], alpha: 1 },
      ];
      const flatModeRes = analyzeDtcgModesAndContrast(flatCompToks);
      assert.ok(
        flatModeRes.contrast.failingPairs.some((p) => p.fg === "button.onPrimary" && p.bg === "button.primary"),
        `R160 button.onPrimary must pair against button.primary: ${JSON.stringify(flatModeRes.contrast)}`
      );
      assert.equal(flatModeRes.contrast.pairsEvaluated >= 4, true, `R160 flat text-field/icon-button must pair cleanly: ${JSON.stringify(flatModeRes.contrast)}`);

      const spaceRefDir = join(r160Dir, "space-ref");
      mkdirSync(join(spaceRefDir, "tokens"), { recursive: true });
      writeFileSync(
        join(spaceRefDir, "tokens/tokens.json"),
        JSON.stringify({
          "brand blue": { $type: "color", $value: "#1d4ed8" },
          surfaceTint: { $type: "color", $value: "color-mix(in srgb, {brand blue} 80%, #ffffff)" },
          text: { $type: "color", $value: "#111111" },
          bg: { $type: "color", $value: "#ffffff" },
        })
      );
      const spRefRes = scanTarget(spaceRefDir);
      assert.equal(spRefRes.dtcg.blockingIssues.length, 0, `R160 space ref must resolve cleanly: ${JSON.stringify(spRefRes.dtcg.blockingIssues)}`);

      const scopedDsDir = join(r160Dir, "scoped-dscss");
      mkdirSync(join(scopedDsDir, "tokens"), { recursive: true });
      mkdirSync(join(scopedDsDir, "styles"), { recursive: true });
      mkdirSync(join(scopedDsDir, "apps/web/src"), { recursive: true });
      writeFileSync(join(scopedDsDir, "tokens/color.tokens.json"), JSON.stringify({ bg: { $type: "color", $value: "#ffffff" } }));
      writeFileSync(join(scopedDsDir, "styles/ds.css"), "@theme { --color-brand: #0055ff; }\n:root { --ds-ink: #111111; --ds-unused: #999999; }\n");
      writeFileSync(join(scopedDsDir, "apps/web/src/Card.tsx"), 'export const Card = () => <div className="bg-brand" style={{ color: "var(--ds-ink)" }} />;\n');
      const scDsRes = scanTarget(scopedDsDir, { scope: "apps/web", dsCss: ["styles/ds.css"] });
      assert.equal(scDsRes.filesScanned.tokenJson, 1, "R160 fallbackTokenRoot must pick up root DTCG tokens under --scope");
      assert.equal(scDsRes.drift.colorTokenRefs, 2, `R160 external --ds-css vars + @theme utils must count: ${JSON.stringify(scDsRes.drift)}`);
      assert.equal(scDsRes.drift.semanticOrphanCount, 0, "Unused vars in external --ds-css must not flag scoped consumer as orphan");
    }

    // Wave 1B: Scale-Aware Drift Classification, Wide-Gamut light-dark(), Role Contrast Matrix & CSS Proliferation Census
    {
      const w1bDir = join(scratch, "wave1b");
      mkdirSync(w1bDir, { recursive: true });

      // A. Scale-aware token drift classification (DTCG + CSS + @theme + SCSS -> exact, near, novel, unresolved)
      const scaleDir = join(w1bDir, "scale-drift");
      mkdirSync(join(scaleDir, "tokens"), { recursive: true });
      mkdirSync(join(scaleDir, "src"), { recursive: true });
      writeFileSync(
        join(scaleDir, "tokens/scale.tokens.json"),
        JSON.stringify({
          color: {
            brand: { $type: "color", $value: "#1d4ed8" },
            surface: { $type: "color", $value: "#ffffff" },
            text: { $type: "color", $value: "#111827" },
          },
          spacing: {
            md: { $type: "dimension", $value: "16px" },
          },
          radius: {
            card: { $type: "dimension", $value: "12px" },
          },
          fontSize: {
            body: { $type: "dimension", $value: "1rem" },
          },
        })
      );
      writeFileSync(
        join(scaleDir, "src/theme.scss"),
        [
          "$scss-accent: #16a34a;",
          "$space-tight: 8px;",
          "@theme { --color-tw-brand: #7c3aed; --text-lead: 1.25rem; }",
          ":root { --surface-alt: #f8fafc; --radius-pill: 24px; }",
          ".exact-hit { color: #1d4ed8; background: #16a34a; }",
          ".near-hit { color: #1e4ed9; padding: 17px; border-radius: 13px; }",
          ".novel-hit { color: #f43f5e; margin: 29px; }",
          ".dyn-unresolved { color: oklch(from var(--surface-alt) l c h); padding: calc(var(--space-tight, 8px) + 4px); }",
        ].join("\n") + "\n"
      );
      writeFileSync(
        join(scaleDir, "src/Card.tsx"),
        'export const Card = () => <div className="bg-[#7c3aed] p-[15px] text-tw-brand" />;\n'
      );
      const scaleRes = scanTarget(scaleDir);
      assert.equal(scaleRes.drift.repoScales.colors >= 5, true, `Expected >=5 scale colors: ${JSON.stringify(scaleRes.drift.repoScales)}`);
      assert.equal(scaleRes.drift.repoScales.spacing >= 2, true);
      assert.equal(scaleRes.drift.repoScales.radii >= 2, true);
      assert.equal(scaleRes.drift.repoScales.fontSizes >= 2, true);
      assert.equal(scaleRes.drift.scaleClassification.exact, 3, `Expected 3 exact scale matches (#1d4ed8, #16a34a, bg-[#7c3aed]): ${JSON.stringify(scaleRes.drift.scaleClassification)}`);
      assert.equal(scaleRes.drift.scaleClassification.near, 4, `Expected 4 near matches (#1e4ed9, 17px, 13px, p-[15px]): ${JSON.stringify(scaleRes.drift.scaleClassification)}`);
      assert.equal(scaleRes.drift.scaleClassification.novel, 2, `Expected 2 novel matches (#f43f5e, 29px): ${JSON.stringify(scaleRes.drift.scaleClassification)}`);
      assert.equal(scaleRes.drift.scaleClassification.unresolved >= 2, true, `Expected >=2 unresolved dynamic expressions: ${JSON.stringify(scaleRes.drift.scaleClassification)}`);
      const exactHexFinding = scaleRes.ciFindings.active.find(
        (f) => f.ruleId === "dsaf/hardcoded-color" && f.message.includes("#1d4ed8")
      );
      assert.equal(exactHexFinding?.scaleClass, "exact");
      assert.equal(exactHexFinding?.nearestToken, "color.brand");
      const nearColorFinding = scaleRes.ciFindings.active.find(
        (f) => f.ruleId === "dsaf/hardcoded-color" && f.message.includes("#1e4ed9")
      );
      assert.equal(nearColorFinding?.scaleClass, "near");
      assert.equal(nearColorFinding?.nearestToken, "color.brand");
      const nearRadiusFinding = scaleRes.ciFindings.active.find(
        (f) => f.ruleId === "dsaf/off-grid-spacing" && f.message.includes("border-radius: 13px")
      );
      assert.equal(nearRadiusFinding?.scaleClass, "near");
      assert.equal(nearRadiusFinding?.nearestToken, "radius.card");
      const novelColorFinding = scaleRes.ciFindings.active.find(
        (f) => f.ruleId === "dsaf/hardcoded-color" && f.message.includes("#f43f5e")
      );
      assert.equal(novelColorFinding?.scaleClass, "novel");
      assert.equal(novelColorFinding?.nearestToken, undefined);

      // B. Wide-gamut & CSS light-dark() resolution in parseCssColorToRgba & analyzeDtcgModesAndContrast
      const ldLightRgba = parseCssColorToRgba("light-dark(oklch(0.98 0.01 250), color(display-p3 0.06 0.08 0.14))", "light");
      const ldDarkRgba = parseCssColorToRgba("light-dark(oklch(0.98 0.01 250), color(display-p3 0.06 0.08 0.14))", "DARK");
      assert.ok(ldLightRgba && ldLightRgba[0] > 235 && ldLightRgba[1] > 235 && ldLightRgba[2] > 235, `Expected light oklch near-white: ${JSON.stringify(ldLightRgba)}`);
      assert.ok(ldDarkRgba && ldDarkRgba[0] < 30 && ldDarkRgba[1] < 35 && ldDarkRgba[2] < 50, `Expected dark P3 near-black: ${JSON.stringify(ldDarkRgba)}`);

      const ldWideDtcg = analyzeDtcgModesAndContrast({
        primitives: {
          lightBg: { $type: "color", $value: "oklch(0.99 0.005 240)" },
          darkBg: { $type: "color", $value: "color(display-p3 0.05 0.07 0.12)" },
          lightInk: { $type: "color", $value: "oklch(0.2 0.02 240)" },
          darkInk: { $type: "color", $value: "color(display-p3 0.95 0.96 0.99)" },
          darkBadInk: { $type: "color", $value: "oklch(0.22 0.02 240)" },
        },
        surface: {
          page: { $type: "color", $value: "light-dark({primitives.lightBg}, {primitives.darkBg})" },
        },
        text: {
          primary: { $type: "color", $value: "light-dark({primitives.lightInk}, {primitives.darkInk})" },
          darkFailing: { $type: "color", $value: "light-dark({primitives.lightInk}, {primitives.darkBadInk})" },
        },
      });
      assert.equal(ldWideDtcg.parity.hasModes, true);
      assert.equal(ldWideDtcg.contrast.wcagFailures, 1, `Expected only dark mode darkFailing to fail: ${JSON.stringify(ldWideDtcg.contrast.failingPairs)}`);
      assert.equal(ldWideDtcg.contrast.failingPairs[0].mode, "dark");
      assert.equal(ldWideDtcg.contrast.failingPairs[0].fg, "text.darkFailing");

      // C. Role-specific contrast matrix (skeleton 0.925 >= 1.2:1, syntax-punctuation >= 4.5:1, badge/toast/status & muted/subtle/selected)
      const roleMatrixDtcgDir = join(w1bDir, "role-matrix");
      mkdirSync(join(roleMatrixDtcgDir, "tokens"), { recursive: true });
      writeFileSync(
        join(roleMatrixDtcgDir, "tokens/roles.tokens.json"),
        JSON.stringify({
          light: {
            surface: {
              body: { $type: "color", $value: "#ffffff" },
            },
            code: {
              bg: { $type: "color", $value: "#f8fafc" },
            },
            skeleton: {
              ok: { $type: "color", $value: "#cbd5e1" },
              faint: { $type: "color", $value: "#f3f4f6" },
            },
            syntax: {
              punctuation: { $type: "color", $value: "#94a3b8" },
            },
            badge: {
              success: {
                pastel: { $type: "color", $value: "#dcfce7" },
                text: { $type: "color", $value: "#166534" },
              },
              warning: {
                pastel: { $type: "color", $value: "#fef3c7" },
                text: { $type: "color", $value: "#f59e0b" },
              },
            },
            toast: {
              info: {
                tint: { $type: "color", $value: "rgba(37, 99, 235, 0.1)" },
                label: { $type: "color", $value: "#1e40af" },
              },
            },
            text: {
              primary: { $type: "color", $value: "#0f172a" },
              muted: { $type: "color", $value: "#94a3b8" },
              selected: { $type: "color", $value: "#1d4ed8" },
            },
          },
          dark: {
            surface: {
              body: { $type: "color", $value: "#0b0f19" },
            },
            code: {
              bg: { $type: "color", $value: "#0f172a" },
            },
            skeleton: {
              ok: { $type: "color", $value: "rgba(255, 255, 255, 0.16)" },
              faint: { $type: "color", $value: "rgba(255, 255, 255, 0.04)" },
            },
            syntax: {
              punctuation: { $type: "color", $value: "#cbd5e1" },
            },
            badge: {
              success: {
                pastel: { $type: "color", $value: "#052e16" },
                text: { $type: "color", $value: "#86efac" },
              },
              warning: {
                pastel: { $type: "color", $value: "#451a03" },
                text: { $type: "color", $value: "#fbbf24" },
              },
            },
            toast: {
              info: {
                tint: { $type: "color", $value: "rgba(96, 165, 250, 0.16)" },
                label: { $type: "color", $value: "#dbeafe" },
              },
            },
            text: {
              primary: { $type: "color", $value: "#f8fafc" },
              muted: { $type: "color", $value: "#94a3b8" },
              selected: { $type: "color", $value: "#93c5fd" },
            },
          },
        })
      );
      const roleScan = scanTarget(roleMatrixDtcgDir);
      const rm = roleScan.dtcgModes.contrast.roleMatrix;
      assert.equal(rm.skeleton.pairsEvaluated, 4, `Expected 4 skeleton pairs (2 tokens x 2 modes): ${JSON.stringify(rm.skeleton)}`);
      assert.equal(rm.skeleton.failures, 2, `Expected 2 skeleton.faint failures (light & dark @ 0.925 < 1.2:1): ${JSON.stringify(rm.skeleton)}`);
      assert.equal(rm.syntaxPunctuation.pairsEvaluated, 2, `Expected 2 syntaxPunctuation pairs against surface.code: ${JSON.stringify(rm.syntaxPunctuation)}`);
      assert.equal(rm.syntaxPunctuation.failures, 1, `Expected light syntax.punctuation to fail < 4.5:1: ${JSON.stringify(rm.syntaxPunctuation)}`);
      assert.ok(rm.semanticStatus.pairsEvaluated >= 6, `Expected >=6 badge/toast status pairs: ${JSON.stringify(rm.semanticStatus)}`);
      assert.equal(rm.semanticStatus.failures, 1, `Expected light badge.warning.text on pastel to fail: ${JSON.stringify(rm.semanticStatus)}`);
      assert.ok(rm.semanticStatus.pairs.every((p) => Number.isFinite(p.apcaLc)), "semanticStatus pairs must record APCA Lc");
      assert.ok(rm.textRoles.pairs.some((p) => p.fg === "light.text.muted" && !p.wcagPassAA && Number.isFinite(p.apcaLc)));
      assert.ok(rm.textRoles.pairs.some((p) => p.fg === "light.text.selected" && p.wcagPassAA && Number.isFinite(p.apcaLc)));
      const skelFindings = roleScan.ciFindings.active.filter((f) => f.ruleId === "dsaf/token-skeleton-contrast");
      assert.equal(skelFindings.length, 2);
      assert.equal(skelFindings.every((f) => f.tier === "reflex"), true);
      const synFindings = roleScan.ciFindings.active.filter((f) => f.ruleId === "dsaf/token-syntax-contrast");
      assert.equal(synFindings.length, 1);
      assert.equal(synFindings[0].tier, "floor");

      // D. CSS Proliferation & Complexity Census (drift.cssCensus + dsaf/css-proliferation tier: finish)
      const censusDir = join(w1bDir, "css-census");
      mkdirSync(censusDir, { recursive: true });
      writeFileSync(
        join(censusDir, "styles.css"),
        [
          ":root { --ink: #111827; --space-4: 16px; --radius-md: 8px; --fs-base: 16px; --sh-sm: 0 1px 2px rgba(0,0,0,0.08); }",
          '.attr-only[href="#not-id"] { color: var(--ink); padding: var(--space-4); }',
          "#hero-banner { z-index: 9999; font-size: 18px; font-family: Georgia, serif; box-shadow: 0 4px 10px rgba(0,0,0,0.2); border-radius: 6px; transition: opacity 250ms cubic-bezier(0.2, 0.8, 0.2, 1); }",
          ".nav > ul > li > a { padding: 12px; color: #ff00aa; }",
          ".tok-card { color: var(--ink); padding: var(--space-4); border-radius: var(--radius-md); font-size: var(--fs-base); box-shadow: var(--sh-sm); }",
          ".z1 { z-index: 1; } .z2 { z-index: 2; } .z3 { z-index: 3; } .z4 { z-index: 4; } .z5 { z-index: 5; }",
          ".z6 { z-index: 6; } .z7 { z-index: 7; } .z8 { z-index: 8; } .z9 { z-index: 9; } .z10 { z-index: 10; }",
        ].join("\n") + "\n"
      );
      const censusRes = scanTarget(censusDir);
      const cc = censusRes.drift.cssCensus;
      assert.equal(cc.uniqueZIndexes.count, 11, `Expected 11 unique z-indexes: ${JSON.stringify(cc.uniqueZIndexes)}`);
      assert.equal(cc.uniqueZIndexes.arbitrarySpikes.length, 1);
      assert.equal(cc.uniqueZIndexes.arbitrarySpikes[0].numericValue, 9999);
      assert.equal(cc.uniqueBoxShadows.count, 2);
      assert.equal(cc.uniqueBorderRadii.count, 2);
      assert.equal(cc.uniqueFontSizes.count, 2);
      assert.equal(cc.uniqueFontFamilies.count, 1);
      assert.equal(cc.uniqueDurations.count, 1);
      assert.equal(cc.uniqueTimingFunctions.count, 1);
      assert.equal(cc.specificitySpikes.count, 2, `Expected 2 specificity spikes (#hero-banner and depth>=4): ${JSON.stringify(cc.specificitySpikes)}`);
      assert.ok(cc.specificitySpikes.items.some((i) => i.hasId && i.selector === "#hero-banner"));
      assert.ok(cc.specificitySpikes.items.some((i) => !i.hasId && i.depth === 4));
      // Tokenizable decls:
      // .attr-only: color(T), padding(T) -> 2/2
      // #hero-banner: font-size(U), box-shadow(U), border-radius(U) -> 0/3
      // .nav > ul > li > a: padding(U), color(U) -> 0/2
      // .tok-card: color(T), padding(T), border-radius(T), font-size(T), box-shadow(T) -> 5/5
      // Total: 7/12 = 58.3%
      assert.equal(cc.tokenizableDeclarations, 12, `Expected 12 tokenizable decls: ${JSON.stringify(cc)}`);
      assert.equal(cc.tokenizedDeclarations, 7, `Expected 7 tokenized decls: ${JSON.stringify(cc)}`);
      assert.equal(cc.opportunityWeightedCompliancePct, 58.3);
      assert.equal(censusRes.drift.tokenCompliancePct, 77.8, "Existing color-only tokenCompliancePct (7/9) must remain preserved");
      const prolifFindings = censusRes.ciFindings.active.filter((f) => f.ruleId === "dsaf/css-proliferation");
      assert.ok(prolifFindings.length >= 4, `Expected >=4 dsaf/css-proliferation findings (z>=9999, >10 z-indexes, 2 specificity spikes): ${JSON.stringify(prolifFindings)}`);
      assert.equal(prolifFindings.every((f) => f.tier === "finish"), true);

      // E. Inline waiver on dsaf/css-proliferation + syntax-punctuation fallback to page surface + status/subtle roles
      const waiveProlifDir = join(w1bDir, "waive-prolif");
      mkdirSync(waiveProlifDir, { recursive: true });
      writeFileSync(
        join(waiveProlifDir, "legacy.css"),
        [
          "/* dsaf-ignore dsaf/css-proliferation -- legacy modal overlay z-index required by host iframe */",
          ".modal { z-index: 9999; }",
        ].join("\n") + "\n"
      );
      const waiveProlifRes = scanTarget(waiveProlifDir, { reportUnusedIgnores: true });
      assert.equal(waiveProlifRes.ciFindings.counts.waived, 1, "dsaf/css-proliferation Finish finding must waive cleanly");
      assert.equal(waiveProlifRes.ciFindings.counts.unusedIgnores, 0);

      const pageFallbackRoles = analyzeDtcgModesAndContrast({
        light: {
          surface: { default: { $type: "color", $value: "#ffffff" } },
          codePunctuation: { $type: "color", $value: "#94a3b8" },
          status: {
            error: {
              fill: { $type: "color", $value: "#fee2e2" },
              fg: { $type: "color", $value: "#dc2626" },
            },
          },
          text: {
            subtle: { $type: "color", $value: "#94a3b8" },
          },
        },
        dark: {
          surface: { default: { $type: "color", $value: "#0b0f19" } },
          codePunctuation: { $type: "color", $value: "#cbd5e1" },
          status: {
            error: {
              fill: { $type: "color", $value: "#450a0a" },
              fg: { $type: "color", $value: "#fca5a5" },
            },
          },
          text: {
            subtle: { $type: "color", $value: "#cbd5e1" },
          },
        },
      });
      assert.equal(pageFallbackRoles.contrast.roleMatrix.syntaxPunctuation.failures, 1);
      assert.equal(pageFallbackRoles.contrast.roleMatrix.semanticStatus.failures, 1, "light status.error.fg (#dc2626 on #fee2e2 < 4.5:1) must fail");
      assert.equal(pageFallbackRoles.contrast.roleMatrix.textRoles.failures, 1, "light text.subtle must fail < 4.5:1");
      assert.ok(pageFallbackRoles.contrast.roleFindings.some((f) => f.ruleId === "dsaf/token-syntax-contrast" && f.tier === "floor"));
    }

    // Wave 4: --format dense lossless compression CLI test
    {
      const denseTokDir = join(scratch, "w4-dense-tokens");
      mkdirSync(join(denseTokDir, "src"), { recursive: true });
      writeFileSync(
        join(denseTokDir, "tokens.tokens.json"),
        JSON.stringify({ color: { bg: { $type: "color", $value: "#ffffff" }, fg: { $type: "color", $value: "#0f172a" } } })
      );
      writeFileSync(
        join(denseTokDir, "src/app.css"),
        ".a { color: #ff00aa; margin: 13px; padding: 17px !important; }\n.b { background: #123456; }\n"
      );
      const tokSelf = fileURLToPath(import.meta.url);
      const tokJsonCli = spawnSync(process.execPath, [tokSelf, denseTokDir, "--json"], { encoding: "utf8" });
      assert.equal(tokJsonCli.status, 0, `--json failed: ${tokJsonCli.stderr}`);
      const tokDenseCli = spawnSync(process.execPath, [tokSelf, denseTokDir, "--format", "dense"], { encoding: "utf8" });
      assert.equal(tokDenseCli.status, 0, `--format dense failed: ${tokDenseCli.stderr}`);
      assert.ok(
        tokDenseCli.stdout.length <= tokJsonCli.stdout.length * 0.5,
        `audit-tokens --format dense (${tokDenseCli.stdout.length}B) must cut JSON (${tokJsonCli.stdout.length}B) >= 50%`
      );
      assert.match(tokDenseCli.stdout, /dsaf\/hardcoded-color/);
      assert.match(tokDenseCli.stdout, /dsaf\/off-grid-spacing/);
      assert.match(tokDenseCli.stdout, /src\/app\.css:1/);
      assert.match(tokDenseCli.stdout, /TOKENS\|/);
    }

    // Wave 5: Machado 2009 CVD distinctness & USWDS/Material tonal grade scale math
    {
      const cvdAnalysis = analyzeDtcgModesAndContrast({
        light: {
          surface: { default: { $type: "color", $value: "#ffffff" } },
          status: {
            error: { $type: "color", $value: "#dc2626" },
            success: { $type: "color", $value: "#16a34a" },
          },
        },
        dark: {
          surface: { default: { $type: "color", $value: "#0b1120" } },
          status: {
            error: { $type: "color", $value: "#f87171" },
            success: { $type: "color", $value: "#2dd4bf" },
          },
        },
      });
      assert.equal(cvdAnalysis.contrast.cvdDistinctness.failures.length, 1, "Light red/green fails Machado deuteranopia; dark #f87171/#2dd4bf passes");
      assert.equal(cvdAnalysis.contrast.cvdDistinctness.failures[0].mode, "light");
      assert.ok(cvdAnalysis.contrast.roleFindings.some((f) => f.ruleId === "dsaf/token-cvd-indistinct" && f.tier === "reflex"));

      const gradeBad = evaluateTonalGradeScale([
        { path: "blue.100", mode: "light", rgb: [219, 234, 254] },
        { path: "blue.300", mode: "light", rgb: [191, 219, 254] },
        { path: "blue.500", mode: "light", rgb: [147, 197, 253] },
        { path: "blue.600", mode: "light", rgb: [125, 180, 250] },
      ]);
      assert.equal(gradeBad.familiesChecked, 1);
      assert.ok(gradeBad.violations.length >= 1, "Compressed blue.100..600 (diff 500 < 4.5:1) must fail tonal grade math");

      const gradeGood = evaluateTonalGradeScale([
        { path: "slate.50", mode: "light", rgb: [248, 250, 252] },
        { path: "slate.200", mode: "light", rgb: [226, 232, 240] },
        { path: "slate.500", mode: "light", rgb: [71, 85, 105] },
        { path: "slate.700", mode: "light", rgb: [30, 41, 59] },
      ]);
      assert.equal(gradeGood.familiesChecked, 1);
      assert.equal(gradeGood.violations.length, 0, `Well-calibrated tonal scale must pass: ${JSON.stringify(gradeGood.violations)}`);
    }

    // R4.2 & R3.2: Multi-platform token export (dtcg, css, tailwind-v4, ios-swift, android-xml) + CLI + precollectedFiles/readText hook
    {
      const exportTree = {
        primitive: {
          $type: "color",
          blue: { $value: "#1d4ed8" },
          slate: { $value: "#0f172a" },
          white: { $value: "#ffffff" },
          wideOklch: { $value: { colorSpace: "oklch", components: [0.7, 0.35, 150], alpha: 0.9 } },
          outSrgb: { $value: { colorSpace: "srgb", components: [1.25, -0.1, 0.5], alpha: 1 } },
        },
        baseButton: {
          $type: "color",
          bg: { $value: "{primitive.blue}" },
        },
        color: {
          $type: "color",
          brand: { $value: "{primitive.blue}" },
          surface: {
            $value: "{primitive.white}",
            $extensions: { mode: { light: "{primitive.white}", dark: "{primitive.slate}" } },
          },
          "brand-primary": { $value: "#2563eb" },
          "brand_primary": { $value: "#3b82f6" },
        },
        button: {
          $extends: "{baseButton}",
          fg: { $value: "{primitive.white}" },
        },
        spacing: {
          $type: "dimension",
          md: { $value: { value: 16, unit: "px" } },
          lg: { $value: { value: 1.5, unit: "rem" } },
        },
        radius: {
          $type: "dimension",
          md: { $value: "8px" },
        },
        font: {
          sans: { $type: "fontFamily", $value: ["Inter & Co", "system-ui", "sans-serif"] },
        },
        typography: {
          fontSize: {
            body: { $type: "fontSize", $value: { value: 1, unit: "rem" } },
          },
        },
        default: { $type: "dimension", $value: "12px" },
        class: { $type: "color", $value: "#112233" },
        "2xl": { $type: "dimension", $value: "2rem" },
      };

      // 1. DTCG export
      const dtcgOut = exportDtcgTokens(exportTree, "dtcg");
      const dtcgParsed = JSON.parse(dtcgOut);
      assert.equal(dtcgParsed.button.bg.$value, "#1d4ed8", "R4.2 dtcg must resolve $extends + alias");
      assert.equal(dtcgParsed.button.fg.$type, "color", "R4.2 dtcg must inherit $type from $extends base");
      assert.equal(dtcgParsed.color.surface.$extensions.mode.dark, "#0f172a");
      assert.deepEqual(dtcgParsed.spacing.md.$value, { value: 16, unit: "px" });
      assert.equal(validateDtcgTokens(dtcgParsed).blockingIssues.length, 0);

      // 2. CSS export (Light/Dark + structured DTCG objects)
      const cssOut = exportDtcgTokens(exportTree, "css");
      assert.match(cssOut, /:root\s*\{/);
      assert.match(cssOut, /--color-surface:\s*#ffffff;/);
      assert.match(cssOut, /\[data-theme="dark"\],\s*\.dark\s*\{[\s\S]*--color-surface:\s*#0f172a;/);
      assert.match(cssOut, /--spacing-md:\s*16px;/);
      assert.match(cssOut, /--spacing-lg:\s*1\.5rem;/);
      assert.match(cssOut, /--primitive-wide-oklch:\s*oklch\(/);

      // 3. Tailwind v4 export (no double-prefixing)
      const twOut = exportDtcgTokens(exportTree, "tailwind-v4");
      assert.match(twOut, /@theme\s*\{/);
      assert.match(twOut, /--color-brand:\s*#1d4ed8;/);
      assert.doesNotMatch(twOut, /--color-color-/);
      assert.match(twOut, /--spacing-md:\s*16px;/);
      assert.doesNotMatch(twOut, /--spacing-spacing-/);
      assert.equal(toTailwindV4VarName("gap", "dimension"), "--spacing-gap", "untyped dimension goes to the spacing namespace");
      assert.equal(toTailwindV4VarName("border.width.thin", "dimension"), "--border-width-thin", "a line width is not spacing");
      assert.match(twOut, /--radius-md:\s*8px;/);
      assert.doesNotMatch(twOut, /--radius-radius-/);
      assert.match(twOut, /--font-sans:\s*"Inter & Co"/);
      assert.doesNotMatch(twOut, /--font-font-/);

      // 4. iOS Swift export (keywords, numeric-leading, dedup, rem->pt, sRGB clamping, Dark enum)
      const swiftOut = exportDtcgTokens(exportTree, "ios-swift");
      assert.match(swiftOut, /^import UIKit\s+public enum Tokens \{/);
      assert.match(swiftOut, /public static let `default`: CGFloat = 12\.0/);
      assert.match(swiftOut, /public static let `class` = UIColor\(/);
      assert.match(swiftOut, /public static let token2xl: CGFloat = 32\.0/);
      assert.match(swiftOut, /public static let spacingLg: CGFloat = 24\.0/);
      assert.match(swiftOut, /public static let colorBrandPrimary = UIColor\(/);
      assert.match(swiftOut, /public static let colorBrandPrimary2 = UIColor\(/);
      assert.match(swiftOut, /public static let primitiveOutSrgb = UIColor\(red: 1\.0, green: 0\.0, blue: 0\.5, alpha: 1\.0\)/);
      assert.match(swiftOut, /public enum Dark \{[\s\S]*public static let colorSurface = UIColor\(/);

      // 5. Android XML export (sp vs dp, #AARRGGBB, XML escape, leading digit, dedup)
      const xmlOut = exportDtcgTokens(exportTree, "android-xml");
      assert.match(xmlOut, /^<\?xml version="1\.0" encoding="utf-8"\?>\s*<resources>/);
      assert.match(xmlOut, /<color name="color_brand">#FF1D4ED8<\/color>/);
      assert.match(xmlOut, /<color name="color_brand_primary">#FF2563EB<\/color>/);
      assert.match(xmlOut, /<color name="color_brand_primary_2">#FF3B82F6<\/color>/);
      assert.match(xmlOut, /<color name="color_surface_dark">#FF0F172A<\/color>/);
      assert.match(xmlOut, /<dimen name="spacing_md">16dp<\/dimen>/);
      assert.match(xmlOut, /<dimen name="spacing_lg">24dp<\/dimen>/);
      assert.match(xmlOut, /<dimen name="typography_font_size_body">16sp<\/dimen>/);
      assert.match(xmlOut, /<dimen name="token_2xl">32dp<\/dimen>/);
      assert.match(xmlOut, /<string name="font_sans">&quot;Inter &amp; Co&quot;, system-ui, sans-serif<\/string>/);

      // 6. Fail-closed checks (unresolved, circular, invalid format)
      assert.throws(() => exportDtcgTokens({ a: { $type: "color", $value: "{missing.x}" } }, "css"), /unresolved/i);
      assert.throws(() => exportDtcgTokens({ a: { $type: "color", $value: "{b}" }, b: { $type: "color", $value: "{a}" } }, "ios-swift"), /circular/i);
      assert.throws(() => exportDtcgTokens(exportTree, "kotlin-compose"), /Unsupported token export format/i);

      // 7. Directory / split light+dark files + CLI (--export & export subcommand + invalid flags) + scanTarget cache hook
      const expDir = join(scratch, "export-dir");
      mkdirSync(join(expDir, "tokens"), { recursive: true });
      mkdirSync(join(expDir, "src"), { recursive: true });
      writeFileSync(
        join(expDir, "tokens/light.tokens.json"),
        JSON.stringify({ color: { bg: { $type: "color", $value: "#ffffff" }, text: { $type: "color", $value: "#111827" } } })
      );
      writeFileSync(
        join(expDir, "tokens/dark.tokens.json"),
        JSON.stringify({ color: { bg: { $type: "color", $value: "#0f172a" }, text: { $type: "color", $value: "#f8fafc" } } })
      );
      writeFileSync(join(expDir, "src/app.css"), ".btn { color: #ff00aa; }\n");

      const dirSwift = exportDtcgTokens(expDir, "ios-swift");
      assert.match(dirSwift, /public enum Dark \{[\s\S]*colorBg = UIColor/);

      const tokSelf = fileURLToPath(import.meta.url);
      const outSwiftPath = join(scratch, "Tokens.swift");
      const cliExp1 = spawnSync(process.execPath, [tokSelf, expDir, "--export", "ios-swift", "--out", outSwiftPath], { encoding: "utf8" });
      assert.equal(cliExp1.status, 0, `--export ios-swift failed: ${cliExp1.stderr}`);
      assert.equal(readFileSync(outSwiftPath, "utf8"), dirSwift);

      assert.equal(cliExp1.stdout, "", "--out writes the file only; the export is not echoed to stdout");
      {
        // Control characters in a token value (string, border style, cubic-bezier item, mode value) or key never reach an exported line or the error text.
        const nl = String.fromCharCode(10);
        const esc = String.fromCharCode(27);
        const ctlRe = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;
        const brand = { $type: "color", $value: "#ff0000" };
        const evilValues = [
          { $type: "fontFamily", $value: "a" + nl + "::error::INJ " + esc + "[31mRED" },
          { $type: "border", $value: { width: "1px", style: "solid" + nl + "::error::INJ", color: "#000000" } },
          { $type: "cubicBezier", $value: [0, 0, 1, "1)" + nl + "::error::INJ"] },
          { $type: "color", $value: "#000000", $extensions: { mode: { dark: "#fff" + nl + "::error::INJ" } } },
        ];
        for (const evilTok of evilValues) {
          for (const fmt of ["css", "tailwind-v4", "android-xml"]) {
            assert.throws(() => exportDtcgTokens({ color: { brand }, misc: { note: evilTok } }, fmt), (err) => /contains a control character/.test(err.message) && !ctlRe.test(err.message) && !err.message.includes(nl), `${fmt} export refuses ${evilTok.$type} with a control character`);
          }
          const swift = exportDtcgTokens({ color: { brand }, misc: { note: evilTok } }, "ios-swift");
          assert.ok(!ctlRe.test(swift) && !/^::error::/m.test(swift), "swift export quotes the value");
        }
        const evilDir = join(scratch, "export-ctl");
        mkdirSync(evilDir, { recursive: true });
        writeFileSync(join(evilDir, "tokens.json"), JSON.stringify({ color: { brand, ["x" + nl + "::error::KEY"]: { $type: "color", $value: "{nope.missing}" } } }));
        const evilCli = spawnSync(process.execPath, [tokSelf, evilDir, "--export", "css"], { encoding: "utf8" });
        assert.equal(evilCli.status, 2);
        assert.ok(evilCli.stderr.includes("x\\x0a::error::KEY") && !/^::error::/m.test(evilCli.stderr) && evilCli.stdout === "", `export error text is escaped: ${JSON.stringify(evilCli.stderr)}`);
        assert.equal(notAnalysedLine({ path: "d" + nl + "::error::P/tokens.json", reason: "invalid-json (x" + esc + "]0;T)" }), "  [NOT ANALYSED] d\\x0a::error::P/tokens.json — invalid-json (x\\x1b]0;T)");
        assert.equal(notAnalysedLine({ path: "src/tokens.json", reason: "invalid-json (Unexpected end)" }), "  [NOT ANALYSED] src/tokens.json — invalid-json (Unexpected end)");
      }

      const cliExp2 = spawnSync(process.execPath, [tokSelf, "export", expDir, "--format", "android-xml"], { encoding: "utf8" });
      assert.equal(cliExp2.status, 0, `export subcommand failed: ${cliExp2.stderr}`);
      assert.match(cliExp2.stdout, /<color name="color_bg_dark">#FF0F172A<\/color>/);

      const cliExpDefault = spawnSync(process.execPath, [tokSelf, "export"], { cwd: expDir, encoding: "utf8" });
      assert.equal(cliExpDefault.status, 0, `export default . dtcg failed: ${cliExpDefault.stderr}`);
      assert.equal(validateDtcgTokens(JSON.parse(cliExpDefault.stdout)).blockingIssues.length, 0);

      // Invalid flag combinations must exit non-zero
      for (const badArgs of [
        [expDir, "--export", "css", "--json"],
        [expDir, "--export", "css", "--sarif", join(scratch, "out.sarif")],
        [expDir, "--export", "css", "--github"],
        [expDir, "--export", "css", "--format", "dense"],
        [expDir, "--export", "unknown-fmt"],
        ["export", expDir, "--format", "sarif"],
        ["export", expDir, "--json"],
      ]) {
        const badRes = spawnSync(process.execPath, [tokSelf, ...badArgs], { encoding: "utf8" });
        assert.notEqual(badRes.status, 0, `Expected non-zero exit for invalid args: ${badArgs.join(" ")}`);
      }

      // R3.2 scanTarget precollectedFiles & readText hook parity
      const baselineScan = scanTarget(expDir);
      const precollected = ["tokens/light.tokens.json", "tokens/dark.tokens.json", "src/app.css"].map((rel) => ({
        full: join(expDir, rel),
        abs: join(expDir, rel),
        rel,
        isSym: false,
      }));
      const readHits = new Map();
      const cachedScan = scanTarget(expDir, {
        precollectedFiles: precollected,
        readText: (absP) => {
          readHits.set(absP, (readHits.get(absP) || 0) + 1);
          return readFileSync(absP, "utf8");
        },
      });
      assert.deepEqual(cachedScan.filesScanned, baselineScan.filesScanned);
      assert.deepEqual(cachedScan.dtcg, baselineScan.dtcg);
      assert.deepEqual(cachedScan.drift, baselineScan.drift);
      assert.deepEqual(cachedScan.ciFindings.counts, baselineScan.ciFindings.counts);
      assert.ok(readHits.size >= 3, "scanTarget readText cache hook must be invoked");
    }

    // C5: the per-file drift loop in worker threads gives the sequential result, key for key and in the same order.
    {
      const c5Dir = mkdtempSync(join(scratch, "c5-"));
      writeFileSync(join(c5Dir, "tokens.css"), ":root { --brand: #2563eb; --space-2: 8px; --unused-a: #111827; }\n@theme { --color-accent: #2563eb; }\n");
      writeFileSync(join(c5Dir, "og.tsx"), 'import { ImageResponse } from "next/og";\nexport default () => new ImageResponse(<div style={{ color: "#fff" }} />);\n');
      for (let i = 0; i < 30; i++) {
        writeFileSync(
          join(c5Dir, `a${String(i).padStart(2, "0")}.css`),
          `.c${i} { --brand: #2563eb; --local-${i % 4}: ${i}px; color: #2563e${i % 10}; padding: ${5 + (i % 7)}px; z-index: ${i % 3 ? 2 : 99999}; margin: 0 !important; border-radius: ${i % 5}px; }\n` +
            (i % 6 === 0 ? `/* dsaf-ignore dsaf/hardcoded-color -- sample swatch ${i} kept for the legacy canvas */\n.w${i} { color: #abcde${i % 10}; background: var(--brand); }\n` : `.u${i} { color: var(--local-${i % 4}); }\n`)
        );
        writeFileSync(join(c5Dir, `v${String(i).padStart(2, "0")}.tsx`), `export const V${i} = () => <div className="p-[${(i % 5) + 6}px] bg-[#12345${i % 10}] text-red-500 rounded-[${i % 4}px]" style={{ color: "#fe${i % 10}" }} />;\n`);
      }
      const strip = (r) => ({ ...r, generated: null });
      const c5Seq = strip(scanTarget(c5Dir));
      assert.ok(c5Seq.ciFindings.active.length > 60 && c5Seq.ciFindings.waived.length > 0 && c5Seq.drift.sampleViolations.length === 25 && c5Seq.drift.serverImageFiles.length === 1, JSON.stringify(c5Seq.ciFindings.counts));
      let c5Waited = 0;
      assert.deepEqual(strip(scanTarget(c5Dir, { jobs: 3, whileWorkersRun: () => c5Waited++ })), c5Seq, "C5: scanTarget jobs=3 must equal jobs=1");
      assert.equal(c5Waited, 1, "C5: whileWorkersRun runs once, while the workers scan");
      const c5Bounded = { readText: (absP, maxBytes) => (statSync(absP).size > maxBytes ? null : readFileSync(absP, "utf8")) };
      assert.deepEqual(strip(scanTarget(c5Dir, { ...c5Bounded, jobs: 4 })), strip(scanTarget(c5Dir, c5Bounded)), "C5: same with a caller readText");
      // every finding with one value gets the classification of the first (memo), including its own candidates array
      const c5Exact = c5Seq.ciFindings.active.filter((f) => f.scaleClass === "exact" && f.message.includes("--space-2"));
      assert.ok(c5Exact.length >= 2 && c5Exact.every((f) => f.scaleDistancePx === 0 && f.message.endsWith(")")) && c5Exact[0].scaleCandidates !== c5Exact[1].scaleCandidates, JSON.stringify(c5Exact.slice(0, 2)));
      // a file that makes the workers throw surfaces the sequential loop's own error
      const c5Ghost = { precollectedFiles: [join(c5Dir, "a00.css"), join(c5Dir, "a01.css"), join(c5Dir, "ghost.css")] };
      assert.throws(() => scanTarget(c5Dir, { ...c5Ghost, jobs: 2 }), (err) => err.code === "ENOENT");
      assert.throws(
        () =>
          scanTarget(c5Dir, {
            jobs: 2,
            whileWorkersRun: () => {
              throw new Error("whileWorkersRun boom");
            },
          }),
        /whileWorkersRun boom/,
        "scanTarget must rethrow whileWorkersRun errors without leaking the worker pool"
      );
      assert.deepEqual(strip(scanTarget(c5Dir, { jobs: 2 })), c5Seq, "Worker pool remains healthy after whileWorkersRun error");
    }

    // B7(c): Tailwind v4 theme-namespace contract (dsaf/tailwind-theme-contract), same result in workers.
    {
      const twcDir = mkdtempSync(join(scratch, "twc-"));
      const twcOf = (opts) => scanTarget(twcDir, opts).ciFindings.active.filter((f) => f.ruleId === "dsaf/tailwind-theme-contract").map((f) => `${f.file}:${f.line} ${f.message}`);
      writeFileSync(join(twcDir, "theme.css"), '@theme {\n  --spacing-*: initial;\n  --spacing-sm: 8px;\n  --gap: 8px;\n  --header: 64px;\n}\n@theme inline { --soft: 4px; }\n@source inline("gap-gap p-soft");\n.bar { height: var(--header); }\n');
      // reported: md:p-4 (numeric, base reset), md:p-wide (named, no variable). Silent: p-button / p-2 (no variant), md:p-sm (backed), h-header (read with var()).
      writeFileSync(join(twcDir, "a.tsx"), 'export const A = () => <div className="md:p-4 p-2 md:p-sm md:p-wide p-button h-header">{/* md:p-nope */}</div>;\n');
      const twcSeq = twcOf();
      assert.deepEqual(
        twcSeq.map((m) => m.replace(/ generates no CSS.*| is outside.*/, "")),
        ["a.tsx:1 Tailwind utility `md:p-4`", "a.tsx:1 Tailwind utility `md:p-wide`", "theme.css:4 Theme variable `--gap`"],
        JSON.stringify(twcSeq)
      );
      assert.deepEqual(twcOf({ jobs: 2 }), twcSeq, "B7(c): jobs=2 must equal jobs=1");
      writeFileSync(join(twcDir, "plugin.css"), '@plugin "./p.js";\n');
      assert.deepEqual(twcOf(), [], "B7(c): a Tailwind plugin may define any utility, so nothing is reported");

      // Round 4 ReDoS regression: hyphenated token names must validate without exponential backtracking
      const redosTokDir = mkdtempSync(join(scratch, "r4-redos-tok-"));
      writeFileSync(
        join(redosTokDir, "tokens.tokens.json"),
        JSON.stringify({
          color: {
            [`code${"-a".repeat(30)}x`]: { $type: "color", $value: "#1d4ed8" },
            [`syntax${"-a".repeat(30)}x`]: { $type: "color", $value: "#ffffff" },
          },
        })
      );
      const t0 = Date.now();
      scanTarget(redosTokDir);
      assert.ok(Date.now() - t0 < 5000, "token path classifiers must run without ReDoS");

      // R7-SEC-H1: Billion Laughs diamond/exponential color-mix & export alias DAGs must complete linearly
      const expandDosDir = mkdtempSync(join(scratch, "r7-expand-dos-"));
      const dag = { c0: { $type: "color", $value: "#1d4ed8" } };
      for (let i = 1; i <= 26; i++) {
        dag[`c${i}`] = { $type: "color", $value: `color-mix(in srgb, {c${i - 1}} 50%, {c${i - 1}} 50%)` };
      }
      writeFileSync(join(expandDosDir, "tokens.tokens.json"), JSON.stringify(dag));
      const tDag0 = performance.now();
      const dagScan = scanTarget(expandDosDir);
      assert.ok(dagScan.dtcg.tokenCount === 27);
      assert.ok(performance.now() - tDag0 < 5000, "R7-SEC-H1: 26-level color-mix DAG must resolve in bounded time");

      const expBombs = { e0: { $type: "color", $value: "#0f172a" } };
      for (let i = 1; i <= 10; i++) {
        expBombs[`e${i}`] = { $type: "dimension", $value: Array.from({ length: 10 }, () => `{e${i - 1}}`).join(" ") };
      }
      const expBombsPath = join(expandDosDir, "bomb.tokens.json");
      writeFileSync(expBombsPath, JSON.stringify(expBombs));
      const tExp0 = performance.now();
      assert.throws(() => exportDtcgTokens(expBombsPath, "css"), /exceeded/i, "R7-SEC-H1: exportDtcgTokens must bound string expansion bombs");
      assert.ok(performance.now() - tExp0 < 2500, "R7-SEC-H1: export expansion bomb must abort immediately");

      // R8-SEC-H1: Exponential $extends (Billion Laughs) cloning DoS must abort linearly within budget
      const extBombDoc = {
        l0: { leaf: { $type: "color", $value: "#1d4ed8" } },
      };
      for (let lvl = 1; lvl <= 8; lvl++) {
        const grp = {};
        for (let k = 0; k < 10; k++) {
          grp[`k${k}`] = { $extends: `{l${lvl - 1}}` };
        }
        extBombDoc[`l${lvl}`] = grp;
      }
      const extIssues = [];
      const tExt0 = performance.now();
      resolveDtcgExtends(extBombDoc, extIssues);
      assert.ok(performance.now() - tExt0 < 5000, "R8-SEC-H1: exponential $extends DAG must abort in <5000ms");
      assert.ok(extIssues.some((iss) => iss.type === "extends_budget_exceeded"), "R8-SEC-H1: must report extends_budget_exceeded");
      assert.throws(() => exportDtcgTokens(extBombDoc, "css"), /extends_budget_exceeded/, "R8-SEC-H1: exportDtcgTokens must reject $extends bombs");

      // R8-SEC-H2: Deeply nested CSS expressions must return null cleanly without throwing stack overflow
      assert.equal(evalCssNumericExpr("(".repeat(4000) + "1" + ")".repeat(4000)), null, "R8-SEC-H2: deep parens must return null");
      assert.equal(evalCssNumericExpr("-".repeat(4000) + "1"), null, "R8-SEC-H2: deep unary operators must return null");
      assert.equal(parseCssColorToSpaceColor(`rgb(${"(".repeat(4000)}1${")".repeat(4000)} 0 0)`), null, "R8-SEC-H2: deep nested rgb() expression must return null without throwing");

      // R9-SEC-H1: Primitive array fan-out in $extends must be bounded by clone budget
      const primBomb = { base: { a: { $type: "number", $value: Array.from({ length: 50000 }, (_, i) => i) } }, l1: {}, l2: {}, l3: {} };
      for (let i = 0; i < 10; i++) {
        primBomb.l1[`a${i}`] = { $extends: "{base}" };
        primBomb.l2[`b${i}`] = { $extends: "{l1}" };
        primBomb.l3[`c${i}`] = { $extends: "{l2}" };
      }
      const primIssues = [];
      const tPrim0 = performance.now();
      resolveDtcgExtends(primBomb, primIssues);
      assert.ok(performance.now() - tPrim0 < 5000, "R9-SEC-H1: primitive array $extends bomb must abort in <5000ms");
      assert.ok(primIssues.some((iss) => iss.type === "extends_budget_exceeded"), "R9-SEC-H1: must report extends_budget_exceeded on primitive fan-out");

      // R9-SEC-H4: Deep light-dark() & 15,000-node alias chains must not trigger RangeError
      const deepLdVal = { a: { $type: "color", $value: "#ffffff" }, b: { $type: "color", $value: "light-dark(".repeat(4000) + "{a}" + ", #000000)".repeat(4000) } };
      const deepLdRes = validateDtcgTokens(flattenTokens(deepLdVal));
      assert.equal(typeof deepLdRes.tokenCount, "number");
      const chainDoc = {};
      for (let i = 0; i < 14999; i++) chainDoc[`c${i}`] = { $value: `{c${i + 1}}` };
      chainDoc.c14999 = { $type: "color", $value: "#1d4ed8" };
      const chainVal = validateDtcgTokens(flattenTokens(chainDoc));
      assert.equal(chainVal.blockingIssues.length, 0, "R9-SEC-H4: 15,000-token linear chain must validate iteratively without RangeError");
      assert.throws(() => exportDtcgTokens(chainDoc, "dtcg"), /depth exceeded/i, "R9-SEC-H4: exportDtcgTokens on deep chain throws depth Error cleanly instead of RangeError");

      // R9-ENG-M4 & R9-ENG-M7: tokens CLI honors --config / --profile / --rule-set / --max-file-size / locked policy & ..bad.css safety
      const polTokDir = join(scratch, "r9-tok-policy");
      mkdirSync(join(polTokDir, ".dsaf"), { recursive: true });
      writeFileSync(join(polTokDir, "..bad.css"), ".bad { color: #ff00aa; }\n");
      writeFileSync(join(polTokDir, "dsaf.config.json"), JSON.stringify({
        profile: "strict",
        rules: { "dsaf/hardcoded-color": "error" },
        ignores: ["ignored/**"],
        locked: ["profile"],
      }));
      const cliBase = spawnSync(process.execPath, [fileURLToPath(import.meta.url), polTokDir, "--json", "--fail-on", "floor"], { encoding: "utf8" });
      assert.equal(cliBase.status, 1, "R9-ENG-M4: ..bad.css color raised to floor via config.rules must trigger floor gate on CLI");
      const cliBaseJson = JSON.parse(cliBase.stdout);
      assert.equal(cliBaseJson.ciFindings.counts.floor, 1);
      const cliLocked = spawnSync(process.execPath, [fileURLToPath(import.meta.url), polTokDir, "--profile", "wcag22-aa", "--json"], { encoding: "utf8" });
      assert.equal(cliLocked.status, 2, "R9-ENG-M4: --profile overriding locked config.profile must exit 2");
      const cliCap = spawnSync(process.execPath, [fileURLToPath(import.meta.url), polTokDir, "--max-file-size", "8", "--json"], { encoding: "utf8" });
      assert.equal(cliCap.status, 0);
      assert.equal(JSON.parse(cliCap.stdout).ciFindings.counts.floor, 0, "R9-ENG-M7: --max-file-size 8 must skip oversized ..bad.css");
      writeFileSync(
        join(polTokDir, ".dsaf/waivers.json"),
        JSON.stringify({ waivers: [{ rule: "dsaf/hardcoded-color", files: ["..bad.css"], owner: "team-ui", reason: "Scheduled token migration" }] })
      );
      writeFileSync(join(polTokDir, "dsaf.config.json"), JSON.stringify({ profile: "wcag22-aa", ignores: ["ignored/**"] }));
      const cliWaived = spawnSync(process.execPath, [fileURLToPath(import.meta.url), polTokDir, "--json"], { encoding: "utf8" });
      assert.equal(cliWaived.status, 0);
      assert.equal(JSON.parse(cliWaived.stdout).ciFindings.counts.waived, 1, "R9-ENG-M4: tokens CLI must apply central waivers & config profile");

      // R10-SEC-H2/H3/M10 & R10-ENG-H2/M2: custom-mode contrast bucket/cap, unbalanced light-dark(, deep JSON, maxFileBytes: 0, single-file ignores, --scope waivers
      const r10Dir = join(scratch, "r10-tok");
      mkdirSync(join(r10Dir, "sub/.dsaf"), { recursive: true });
      const bigModesObj = {};
      for (let m = 0; m < 40; m++) {
        bigModesObj[`m${m}`] = {
          text: { $type: "color", $value: "#111111" },
          surface: { $type: "color", $value: "#ffffff" },
          card: { $type: "color", $value: "#f8fafc" },
        };
      }
      const modeBomb = {
        fg: { $type: "color", $value: "#111111" },
        bg: { $type: "color", $value: "#ffffff" },
        onPrimary: { $type: "color", $value: "#111111", $extensions: { "com.figma.modes": Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`m${i}`, "#111111"])) } },
        surface: { $type: "color", $value: "#ffffff", $extensions: { "com.figma.modes": Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`m${i}`, "#ffffff"])) } },
        ...bigModesObj,
      };
      const tModes0 = performance.now();
      const modeRes = validateDtcgTokens(flattenTokens(modeBomb));
      assert.ok(performance.now() - tModes0 < 5000, "R10-SEC-H2: many-mode contrast check must stay <5000ms");
      assert.ok(modeRes.tokenCount > 0);

      const unbalLd = {
        a: { $type: "color", $value: "#ffffff" },
        b: { $type: "color", $value: "light-dark(".repeat(20_000) + "{a}" },
      };
      const tUnbal0 = performance.now();
      validateDtcgTokens(flattenTokens(unbalLd));
      assert.ok(performance.now() - tUnbal0 < 2500, "R10-SEC-H3: unbalanced light-dark( calls must finish in <2500ms");

      let deepJson = { $type: "color", $value: "#111111" };
      for (let i = 0; i < 6000; i++) deepJson = { n: deepJson };
      mkdirSync(join(r10Dir, "deep-only"), { recursive: true });
      const deepJsonText = '{"n":'.repeat(6000) + '{"$type":"color","$value":"#111111"}' + "}".repeat(6000);
      writeFileSync(join(r10Dir, "deep-only/deep.tokens.json"), deepJsonText);
      assert.doesNotThrow(() => scanTarget(join(r10Dir, "deep-only")), "R10-SEC-H3: deeply nested JSON must not throw RangeError in scanTarget");
      assert.throws(
        () => exportDtcgTokens(deepJson, "dtcg"),
        /extends_budget_exceeded/i,
        "R10-SEC-H3: deeply nested JSON must reject cleanly via extends_budget_exceeded, not RangeError"
      );

      const css6m = join(r10Dir, "sub/large.css");
      writeFileSync(css6m, `.a { color: #123456; }\n${"/* pad */\n".repeat(600_000)}`);
      const prevEnvMax = process.env.DSAF_MAX_FILE_BYTES;
      process.env.DSAF_MAX_FILE_BYTES = "10";
      try {
        const resJ1 = scanTarget(join(r10Dir, "sub/large.css"), { maxFileBytes: 0, jobs: 1 });
        const resJ2 = scanTarget(join(r10Dir, "sub"), { maxFileBytes: 0, jobs: 2 });
        assert.equal(resJ1.drift.hardcodedColorHits, 1, "R10-ENG-H2: explicit maxFileBytes: 0 must allow >5MB file");
        assert.equal(resJ2.drift.hardcodedColorHits, 1, "R10-ENG-H2: worker --jobs 2 with maxFileBytes: 0 must match single-threaded result under DSAF_MAX_FILE_BYTES=10");
        assert.ok(!isAbsolute(resJ1.ciFindings.active[0].file), "R10-ENG-M2: single-file finding must not leak raw absolute path");
      } finally {
        if (prevEnvMax === undefined) delete process.env.DSAF_MAX_FILE_BYTES;
        else process.env.DSAF_MAX_FILE_BYTES = prevEnvMax;
      }

      const ignoredSingle = join(r10Dir, "sub/ignored.css");
      writeFileSync(ignoredSingle, ".ign { color: #ff0099; }\n");
      writeFileSync(join(r10Dir, "dsaf.config.json"), JSON.stringify({ ignores: ["sub/ignored.css"] }));
      const ignSingleRes = scanTarget(ignoredSingle, { config: { path: join(r10Dir, "dsaf.config.json"), ignores: ["sub/ignored.css"] } });
      assert.equal(ignSingleRes.filesScanned.uiAndStyle, 0, "R10-ENG-M2: single-file target matching config.ignores must be skipped");

      writeFileSync(join(r10Dir, "sub/scoped.css"), ".s { color: #ab12cd; }\n");
      writeFileSync(
        join(r10Dir, "sub/.dsaf/waivers.json"),
        JSON.stringify({ waivers: [{ rule: "dsaf/hardcoded-color", files: ["scoped.css"], owner: "team-ui", reason: "Scoped waiver check" }] })
      );
      const cliScopedWaived = spawnSync(process.execPath, [fileURLToPath(import.meta.url), r10Dir, "--scope", "sub", "--max-file-size", "200000", "--json"], { encoding: "utf8" });
      assert.equal(cliScopedWaived.status, 0, `R10-ENG-M2: --scope waivers check failed: ${cliScopedWaived.stderr}`);
      assert.ok(JSON.parse(cliScopedWaived.stdout).ciFindings.counts.waived >= 1, "R10-ENG-M2: CLI --scope must load sub/.dsaf/waivers.json");

      // R11-ENG-H1 & R11-ENG-M7: explicit --config respects locks & --scope SARIF preserves root .dsaf/waivers.json
      const r11TokRepo = join(scratch, "r11-tok-sarif");
      mkdirSync(join(r11TokRepo, ".dsaf"), { recursive: true });
      mkdirSync(join(r11TokRepo, "sub"), { recursive: true });
      writeFileSync(join(r11TokRepo, "dsaf.config.json"), JSON.stringify({ profile: "strict", locked: ["profile"], rules: { "dsaf/hardcoded-color": "error" } }));
      writeFileSync(join(r11TokRepo, "lax.json"), JSON.stringify({ profile: "wcag22-aa" }));
      writeFileSync(join(r11TokRepo, "sub/a.css"), ".a { color: #112233; }\n");
      writeFileSync(
        join(r11TokRepo, ".dsaf/waivers.json"),
        JSON.stringify({ waivers: [{ rule: "dsaf/hardcoded-color", files: ["sub/a.css"], owner: "team-ui", reason: "Rejected floor waiver in root" }] })
      );
      const tokLockCli = spawnSync(process.execPath, [fileURLToPath(import.meta.url), r11TokRepo, "--config", join(r11TokRepo, "lax.json"), "--json"], { encoding: "utf8" });
      assert.equal(tokLockCli.status, 2, "R11-ENG-H1: dsaf tokens --config must not weaken locked workspace config");
      const tokScopedSarif = spawnSync(process.execPath, [fileURLToPath(import.meta.url), r11TokRepo, "--scope", "sub", "--format", "sarif"], { encoding: "utf8" });
      const tokSarifJson = JSON.parse(tokScopedSarif.stdout);
      const wUri = tokSarifJson.runs[0].results.map((r) => r.locations?.[0]?.physicalLocation?.artifactLocation?.uri).find((u) => u && u.includes("waivers.json"));
      assert.equal(wUri, ".dsaf/waivers.json", "R11-ENG-M7: --scope SARIF must keep root .dsaf/waivers.json path");

      // R12-ENG-H1 & R12-ENG-L11: git subdir check keeps root waiver in %SRCROOT% & symlinked --scope uses realpath for config extends
      const r12TokGit = join(scratch, "r12-tok-git");
      mkdirSync(join(r12TokGit, ".git"), { recursive: true });
      mkdirSync(join(r12TokGit, ".dsaf"), { recursive: true });
      mkdirSync(join(r12TokGit, "apps/web"), { recursive: true });
      writeFileSync(join(r12TokGit, "dsaf.config.json"), JSON.stringify({ rules: { "dsaf/hardcoded-color": "error" } }));
      writeFileSync(join(r12TokGit, "apps/web/a.css"), ".a { color: #112233; }\n");
      writeFileSync(
        join(r12TokGit, ".dsaf/waivers.json"),
        JSON.stringify({ waivers: [{ rule: "dsaf/hardcoded-color", files: ["apps/web/**"], owner: "team-ui", reason: "Rejected waiver in git root" }] })
      );
      const subTokSarif = spawnSync(process.execPath, [fileURLToPath(import.meta.url), join(r12TokGit, "apps/web"), "--format", "sarif"], { encoding: "utf8" });
      const subTokUri = JSON.parse(subTokSarif.stdout).runs[0].results.find((r) => r.ruleId === "dsaf/floor-waiver-rejected")?.locations?.[0]?.physicalLocation?.artifactLocation?.uri;
      assert.equal(subTokUri, ".dsaf/waivers.json", "R12-ENG-H1: subdir dsaf tokens must keep root .dsaf/waivers.json inside %SRCROOT%");
      const symTargetDir = join(r12TokGit, "packages/real-ui");
      mkdirSync(symTargetDir, { recursive: true });
      writeFileSync(join(r12TokGit, "packages/base.json"), JSON.stringify({ profile: "strict", rules: { "dsaf/hardcoded-color": "off" } }));
      writeFileSync(join(symTargetDir, "dsaf.config.json"), JSON.stringify({ extends: "../base.json" }));
      writeFileSync(join(symTargetDir, "b.css"), ".b { color: #112233; }\n");
      symlinkSync(symTargetDir, join(r12TokGit, "alias-ui"));
      const symTokCli = spawnSync(process.execPath, [fileURLToPath(import.meta.url), r12TokGit, "--scope", "alias-ui", "--json"], { encoding: "utf8" });
      assert.equal(symTokCli.status, 0, `R12-ENG-L11: symlinked --scope must resolve relative extends cleanly: ${symTokCli.stderr}`);

      // R14-ENG-H1 & R14-ENG-M4: inline dsaf/floor-waiver-rejected keeps source path; dsaf/unused-ignore: off clears ciFindings.unusedIgnores
      const r14TokSub = join(r12TokGit, "r14-inline");
      mkdirSync(r14TokSub, { recursive: true });
      const r14InlineTokCss = join(r14TokSub, "inline.css");
      writeFileSync(r14InlineTokCss, "/* dsaf-ignore dsaf/hardcoded-color -- attempt inline floor */\n.a { color: #112233; }\n");
      const r14InlineTokSarif = spawnSync(
        process.execPath,
        [fileURLToPath(import.meta.url), r12TokGit, "--scope", "r14-inline", "--format", "sarif"],
        { encoding: "utf8" }
      );
      const r14TokUri = JSON.parse(r14InlineTokSarif.stdout).runs[0].results.find((r) => r.ruleId === "dsaf/floor-waiver-rejected")?.locations?.[0]?.physicalLocation?.artifactLocation?.uri;
      assert.equal(r14TokUri, "r14-inline/inline.css", "R14-ENG-H1: inline dsaf/floor-waiver-rejected must keep CSS file path in SARIF");
      const r14UnusedScan = scanTarget(r14TokSub, {
        reportUnusedIgnores: true,
        config: { rules: { "dsaf/unused-ignore": "off" } },
      });
      assert.equal(r14UnusedScan.ciFindings.unusedIgnores.length, 0, "R14-ENG-M4: dsaf/unused-ignore: off must clear ciFindings.unusedIgnores");
      assert.equal(r14UnusedScan.ciFindings.active.some((f) => f.ruleId === "dsaf/unused-ignore"), false, "R15-ENG-M2: dsaf/unused-ignore: off must clear active findings even without applyGatePolicy");
      assert.equal(r14UnusedScan.ciFindings.counts.finish, 0, "R15-ENG-M2: counts.finish must be 0 when dsaf/unused-ignore is off");

      // R16-ENG-L1: scanTarget honors defaultProfile when applyGatePolicy=true & profile/config.profile omitted, with precedence profile > config.profile > defaultProfile
      const r16TokDefDir = join(scratch, "r16-tok-def-profile");
      mkdirSync(r16TokDefDir, { recursive: true });
      writeFileSync(
        join(r16TokDefDir, "tokens.json"),
        JSON.stringify({ color: { brand: { $type: "color", $value: "{color.missing}" } } })
      );
      const r16TokDefWcag = scanTarget(r16TokDefDir, { applyGatePolicy: true, defaultProfile: "wcag22-aa" });
      assert.equal(
        r16TokDefWcag.ciFindings.active.find((f) => f.ruleId === "dsaf/dtcg-unresolved-ref")?.tier,
        "reflex",
        "R16-ENG-L1: scanTarget defaultProfile='wcag22-aa' must demote design-system Floor rule"
      );
      const r16TokCfgDs = scanTarget(r16TokDefDir, {
        applyGatePolicy: true,
        defaultProfile: "wcag22-aa",
        config: { profile: "design-system" },
      });
      assert.equal(
        r16TokCfgDs.ciFindings.active.find((f) => f.ruleId === "dsaf/dtcg-unresolved-ref")?.tier,
        "floor",
        "R16-ENG-L1: config.profile must override defaultProfile in scanTarget"
      );
      const r16TokExpDs = scanTarget(r16TokDefDir, {
        applyGatePolicy: true,
        defaultProfile: "wcag22-aa",
        config: { profile: "wcag21-aa" },
        profile: "design-system",
      });
      assert.equal(
        r16TokExpDs.ciFindings.active.find((f) => f.ruleId === "dsaf/dtcg-unresolved-ref")?.tier,
        "floor",
        "R16-ENG-L1: explicit profile must override config.profile and defaultProfile in scanTarget"
      );

      // R17-SEC-H1 & R17-SEC-M2: linear Tailwind @theme contract scan, :where(...) masking, light-dark(...), and deep paren peeling
      const r17TwDir = join(scratch, "r17-tw-redos");
      mkdirSync(r17TwDir, { recursive: true });
      writeFileSync(join(r17TwDir, "theme.css"), "@theme {\n  --spacing-*: initial;\n  --spacing-sm: 8px;\n}\n");
      writeFileSync(join(r17TwDir, "page.tsx"), `export const C = () => <div className="${"@".repeat(32_000)} md:p-wide" />;\n`);
      const tTw0 = performance.now();
      const r17TwRes = scanTarget(r17TwDir, { applyGatePolicy: true });
      assert.ok(performance.now() - tTw0 < 2500, "R17-SEC-H1: Tailwind @theme contract scan must avoid ReDoS on 32k @");
      assert.ok(r17TwRes.ciFindings.active.some((f) => f.ruleId === "dsaf/tailwind-theme-contract" && f.message.includes("md:p-wide")), "R17-SEC-H1: still detects md:p-wide");

      const r17CssWhere = join(r17TwDir, "where.css");
      writeFileSync(r17CssWhere, `.card ${":where(a)".repeat(8_000)} { color: #112233; }\n`);
      const tWhere0 = performance.now();
      scanTarget(r17CssWhere);
      assert.ok(performance.now() - tWhere0 < 2500, "R17-SEC-M2: 8k :where() selector masking must finish in <2500ms");

      const r17LdDir = join(scratch, "r17-ld");
      mkdirSync(r17LdDir, { recursive: true });
      writeFileSync(
        join(r17LdDir, "tokens.json"),
        JSON.stringify({ color: { bg: { $type: "color", $value: "light-dark(a,b) ".repeat(8_000) } } })
      );
      const tLd0 = performance.now();
      scanTarget(r17LdDir);
      assert.ok(performance.now() - tLd0 < 2500, "R17-SEC-M2: 8k light-dark() refs must finish in <2500ms");

      const r17ParenExpr = `${"(".repeat(4_000)}'13px' as const${")".repeat(4_000)}`;
      const tParen0 = performance.now();
      const r17SpRes = extractSpacingValueBranches(r17ParenExpr, { includeUnitlessPx: true });
      assert.ok(performance.now() - tParen0 < 2500, "R17-SEC-M2: 4k nested paren trimming must finish in <2500ms");
      assert.equal(r17SpRes.trim(), "'13px'", "R17-SEC-M2: 4k nested paren still extracts 13px");

      // R18-SEC-M1 + R18-SEC-M2 + R18-ENG-M3 regressions
      const r18LdDir = join(scratch, "r18-ld-1arg");
      mkdirSync(r18LdDir, { recursive: true });
      writeFileSync(
        join(r18LdDir, "tokens.json"),
        JSON.stringify({
          color: {
            base: { $type: "color", $value: "#112233" },
            bad: { $type: "color", $value: "light-dark(".repeat(8000) + "{color.base}" + ")".repeat(8000) },
          },
        })
      );
      const tR18Ld = performance.now();
      scanTarget(r18LdDir);
      assert.ok(performance.now() - tR18Ld < 2500, "R18-SEC-M1: 8k 1-arg light-dark( must finish in <2500ms");

      const r18ApplyDir = join(scratch, "r18-tw-apply");
      mkdirSync(r18ApplyDir, { recursive: true });
      writeFileSync(join(r18ApplyDir, "theme.css"), "@theme {\n  --spacing-*: initial;\n  --spacing-sm: 8px;\n}\n");
      writeFileSync(join(r18ApplyDir, "many.tsx"), `//1\n//2\n//3\n//4\n<div className="${"p-wide ".repeat(32_000)}" />\n`);
      const tR18Tw = performance.now();
      scanTarget(r18ApplyDir);
      assert.ok(performance.now() - tR18Tw < 2500, "R18-SEC-M2: 32k prefixless utilities in multiline file must finish in <2500ms");

      const r18MalOffCss = join(r18ApplyDir, "mal.css");
      writeFileSync(r18MalOffCss, "/* dsaf-ignore dsaf/no-such-rule -- typo */\n.ok { color: inherit; }\n");
      const r18MalScan = scanTarget(r18MalOffCss, { config: { rules: { "dsaf/waiver-malformed": "off" } }, applyGatePolicy: true });
      assert.equal(r18MalScan.ciFindings.active.some((f) => f.ruleId === "dsaf/waiver-malformed"), false, "R18-ENG-M3: dsaf/waiver-malformed: off must clear active");
      assert.equal(r18MalScan.ciFindings.unusedIgnores.length, 0, "R18-ENG-M3: dsaf/waiver-malformed: off must clear unusedIgnores");

      // R19-ENG-L2: --export rejects --fail-on and --sarif-max-results with exit 2
      const r19ExpTok = join(r18ApplyDir, "export-tokens.json");
      writeFileSync(r19ExpTok, JSON.stringify({ color: { brand: { $type: "color", $value: "#112233" } } }));
      for (const badExtra of [["--fail-on", "floor"], ["--sarif-max-results", "5"]]) {
        const expRej = spawnSync(
          process.execPath,
          [fileURLToPath(import.meta.url), r19ExpTok, "--export", "dtcg", ...badExtra],
          { encoding: "utf8" }
        );
        assert.equal(expRej.status, 2, `R19-ENG-L2: --export ${badExtra.join(" ")} must exit 2`);
      }

      // R20-SEC-M2 / R20-ENG-M1: deep ternary spacing + nested paren px concatenation + applyGatePolicy waived re-tiering
      const r20TokDir = join(scratch, "r20-tok-perf");
      mkdirSync(r20TokDir, { recursive: true });
      const deepSpacingTern = Array.from({ length: 1800 }, (_, i) => `c${i} ? "${(i % 5) * 4}px"`).join(" : ") + ' : "8px"';
      const deepParenPx = `${"(".repeat(400)}"px"${")".repeat(400)}`;
      const tR20Tok = performance.now();
      const extracted = extractSpacingValueBranches(`${deepSpacingTern} + (n + ${deepParenPx})`);
      assert.ok(performance.now() - tR20Tok < 5000, "R20-SEC-M2: 1800-arm ternary spacing + 400 nested parens must extract in <5000ms");
      assert.ok(extracted.includes("0px") && extracted.includes("8px"), "R20-SEC-M2: flattened ternary arms still extract spacing values");

      const rawCss = Array.from({ length: 120 }, () => "{ const fn = () => { return ").join("") + "'8px'" + " }; }".repeat(120);
      const r21CssDir = join(r20TokDir, "r21-deep-span");
      mkdirSync(r21CssDir, { recursive: true });
      writeFileSync(join(r21CssDir, "deep.tsx"), `const x = ${rawCss};\n`);
      const tR21Span = performance.now();
      scanTarget(r21CssDir);
      assert.ok(performance.now() - tR21Span < 2500, "R21-SEC-M1: 120-deep JS return block chain must be bounded and finish in <2500ms");

      const r21DeepTernParens = Array.from({ length: 400 }, (_, i) => `${"(".repeat(4)}c${i} ? "${(i % 4) * 4}px" : "8px"${")".repeat(4)}`).join(" + ");
      const tR21Parens = performance.now();
      extractSpacingValueBranches(r21DeepTernParens);
      assert.ok(performance.now() - tR21Parens < 2500, "R21-SEC-M3: hoisted localParens avoids repeated expr scans in trimExpr");

      const r21WaiverDir = join(r20TokDir, "r21-central-waiver");
      mkdirSync(join(r21WaiverDir, ".dsaf"), { recursive: true });
      writeFileSync(join(r21WaiverDir, "bad.css"), ".btn { color: #ff00aa !important; }\n");
      writeFileSync(
        join(r21WaiverDir, ".dsaf/waivers.json"),
        JSON.stringify({
          waivers: [
            { rule: "dsaf/hardcoded-color", files: ["bad.css"], owner: "eng", reason: "Attempt floor waiver" },
            { rule: "dsaf/important-override", files: ["bad.css"], owner: "eng", reason: "Expired reflex waiver", expires: "2020-01-01" },
          ],
        })
      );
      const r21LoadedWaivers = loadWaivers(r21WaiverDir);
      const r21TokCentralBase = scanTarget(r21WaiverDir, {
        applyGatePolicy: true,
        config: { rules: { "dsaf/hardcoded-color": "error" } },
        waivers: r21LoadedWaivers,
      });
      assert.equal(
        r21TokCentralBase.ciFindings.active.some((f) => f.ruleId === "dsaf/floor-waiver-rejected"),
        true,
        "R21-ENG-M1: baseline central floor waiver must emit dsaf/floor-waiver-rejected"
      );
      assert.equal(
        r21TokCentralBase.ciFindings.active.some((f) => f.ruleId === "dsaf/waiver-expired"),
        true,
        "R21-ENG-M1: baseline expired central waiver must emit dsaf/waiver-expired"
      );
      const r21TokCentralOff = scanTarget(r21WaiverDir, {
        applyGatePolicy: true,
        config: { rules: { "dsaf/hardcoded-color": "error", "dsaf/floor-waiver-rejected": "off", "dsaf/waiver-expired": "off" } },
        waivers: r21LoadedWaivers,
      });
      assert.equal(
        r21TokCentralOff.ciFindings.active.some((f) => f.ruleId === "dsaf/floor-waiver-rejected" || f.ruleId === "dsaf/waiver-expired"),
        false,
        "R21-ENG-M1: audit-tokens applyGatePolicy config rules 'off' must suppress central waiver meta-findings"
      );

      const r20WaivedCss = join(r20TokDir, "waived-important.css");
      writeFileSync(r20WaivedCss, "/* dsaf-ignore dsaf/important-override -- third-party reset */\n.btn { color: #ff00aa !important; }\n");
      const r20ScanRuleSet = scanTarget(r20WaivedCss, {
        applyGatePolicy: true,
        ruleSet: "2020.1",
      });
      const r20DemotedImp = r20ScanRuleSet.ciFindings.waived.find((w) => w.ruleId === "dsaf/important-override");
      assert.equal(r20DemotedImp?.tier, "finish", "R20-ENG-M1: applyGatePolicy ruleSet pin must stamp demoted tier on ciFindings.waived");
      const r20ScanOff = scanTarget(r20WaivedCss, {
        applyGatePolicy: true,
        config: { rules: { "dsaf/important-override": "off" } },
      });
      assert.equal(r20ScanOff.ciFindings.waived.length, 0, "R20-ENG-M1: config rule 'off' must drop waived finding");
      assert.equal(r20ScanOff.ciFindings.counts.waived, 0, "R20-ENG-M1: counts.waived must match ciFindings.waived");
      const r20ScanFloor = scanTarget(r20WaivedCss, {
        applyGatePolicy: true,
        config: { rules: { "dsaf/important-override": "error" } },
      });
      assert.equal(r20ScanFloor.ciFindings.waived.length, 0, "R20-ENG-M1: promoted floor rule must reject inline waiver");
      assert.equal(
        r20ScanFloor.ciFindings.active.some((f) => f.ruleId === "dsaf/floor-waiver-rejected"),
        true,
        "R20-ENG-M1: promoted floor rule emits dsaf/floor-waiver-rejected"
      );
    }

    console.log("AUDIT_TOKENS_SELF_TEST_PASSED (DTCG + scoped CSS/@theme/Tailwind + fixture/OG + SVG/swatch + SARIF/waivers + dense format + CVD/grade + export)");
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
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
      console.error(`Error: invalid value '${val}' for ${flagName} (looks like a CLI flag; provide an explicit value instead).`);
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
      console.error(`Error: unexpected extra positional argument '${positionals[1]}'. Pass at most one [dir-or-tokens-json].`);
      process.exit(2);
    }
    const target = positionals[0] ?? ".";
    if (values.format !== undefined) assertNotFlagValue(values.format, "--format");
    if (values.out !== undefined) assertNotFlagValue(values.out, "--out");
    assertNotFlagValue(target, "<target>");
    const exportFmt = String(values.format ?? "dtcg").trim().toLowerCase();
    if (!EXPORT_FORMATS.has(exportFmt)) {
      console.error(`Error: invalid export --format '${values.format}'. Expected dtcg|css|tailwind-v4|ios-swift|android-xml.`);
      process.exit(2);
    }
    const absCliTarget = resolve(target);
    if (!existsSync(absCliTarget)) {
      console.error(`Error: Path not found: ${absCliTarget}`);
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
    try {
      const exported = exportDtcgTokens(target, exportFmt);
      if (values.out) {
        writeValidatedOutputFile(values.out, exported, { label: "--out", rootDir: targetRoot });
      } else process.stdout.write(exported); // with --out the file is the output: nothing from the token files reaches the log
      process.exit(0);
    } catch (err) {
      console.error(`ERROR: ${safeErr(err)}`);
      process.exit(errorExitCode(err));
    }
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
        "self-test": { type: "boolean", default: false },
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
      "Usage:\n  node skill/scripts/audit-tokens.mjs <dir-or-tokens-json> [--scope <subdir>] [--include-demos] [--json] [--out <file>] [--sarif <file>] [--format json|sarif|dense] [--github] [--report-unused-ignores] [--profile wcag22-aa|wcag21-aa|design-system|strict] [--rule-set <version>] [--config <dsaf.config.json>] [--max-file-size <bytes>] [--fail-on floor|reflex|finish|none] [--sarif-max-results <n>] [--self-test] [--help]\n  node skill/scripts/audit-tokens.mjs <dir-or-tokens-json> --export <dtcg|css|tailwind-v4|ios-swift|android-xml> [--out <file>]\n  node skill/scripts/audit-tokens.mjs export [dir-or-tokens-json] [--format <dtcg|css|tailwind-v4|ios-swift|android-xml>] [--out <file>]\n" +
        EXIT_CODES_HELP + " (tokens: default --fail-on none; 3 also when a token file is unreadable or invalid JSON)"
    ));
    process.exit(0);
  }
  if (values["self-test"]) {
    process.exit(runSelfTest());
  }
  if (values.export !== undefined) {
    assertNotFlagValue(values.export, "--export");
    const incompatible = [];
    if (values.format !== undefined) incompatible.push(`--format=${values.format}`);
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
    if (values["fail-on"] !== undefined) incompatible.push(`--fail-on=${values["fail-on"]}`);
    if (values["sarif-max-results"] !== undefined) incompatible.push(`--sarif-max-results=${values["sarif-max-results"]}`);
    if (incompatible.length > 0) {
      console.error(`Error: cannot combine --export with ${incompatible.join(", ")}.`);
      process.exit(2);
    }
    const exportFmt = String(values.export).trim().toLowerCase();
    if (!EXPORT_FORMATS.has(exportFmt)) {
      console.error(`Error: invalid --export format '${values.export}'. Expected dtcg|css|tailwind-v4|ios-swift|android-xml.`);
      process.exit(2);
    }
    if (positionals.length > 1) {
      console.error(`Error: unexpected extra positional argument '${positionals[1]}'. Pass a single <dir-or-tokens-json>.`);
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
      console.error(`Error: Path not found: ${absCliTarget}`);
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
    try {
      const exported = exportDtcgTokens(target, exportFmt);
      if (values.out) {
        writeValidatedOutputFile(values.out, exported, { label: "--out", rootDir: targetRoot });
      } else process.stdout.write(exported); // with --out the file is the output: nothing from the token files reaches the log
      process.exit(0);
    } catch (err) {
      console.error(`ERROR: ${safeErr(err)}`);
      process.exit(errorExitCode(err));
    }
  }
  const selectedOutputs = [];
  if (values.format !== undefined) selectedOutputs.push(`--format=${values.format}`);
  if (values.json) selectedOutputs.push("--json");
  if (values.github) selectedOutputs.push("--github");
  if (selectedOutputs.length > 1) {
    console.error(`Error: conflicting output format flags (${selectedOutputs.join(", ")}). Choose only one stdout format.`);
    process.exit(2);
  }
  const cleanFmt = values.format !== undefined ? String(values.format).toLowerCase() : null;
  if (cleanFmt !== null && cleanFmt !== "json" && cleanFmt !== "sarif" && cleanFmt !== "dense") {
    console.error(`Error: invalid --format '${values.format}'. Expected json|sarif|dense.`);
    process.exit(2);
  }
  if (positionals.length > 1) {
    console.error(`Error: unexpected extra positional argument '${positionals[1]}'. Pass a single <dir-or-tokens-json>.`);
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
    console.error(`Error: Path not found: ${absCliTarget}`);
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
      console.error(`Error: Target must be a directory when --scope is specified: ${absCliTarget}`);
      process.exit(2);
    }
    const scopedAbs = resolve(absCliTarget, values.scope.trim());
    if (!existsSync(scopedAbs) || !statSync(scopedAbs).isDirectory()) {
      console.error(`Error: Audit --scope directory not found: ${scopedAbs}`);
      process.exit(2);
    }
    const realRoot = (realpathSync.native || realpathSync)(absCliTarget);
    const realScope = (realpathSync.native || realpathSync)(scopedAbs);
    const ci = process.platform === "darwin" || process.platform === "win32";
    const relScope = relative(ci ? realRoot.toLowerCase() : realRoot, ci ? realScope.toLowerCase() : realScope);
    if (relScope === ".." || relScope.startsWith(`..${sep}`) || isAbsolute(relScope)) {
      console.error(`Error: Audit --scope escapes target root: ${values.scope}`);
      process.exit(2);
    }
    resolvedScopeReal = realScope;
  }

  try {
    const cleanCliScope = values.scope !== undefined ? values.scope.trim() : undefined;
    const configTarget = resolvedScopeReal || targetRoot;
    const cfg = loadEffectiveConfig(configTarget, {
      configPath: values.config !== undefined ? resolve(values.config) : null,
      fallbackDir: targetRoot,
    });
    const waivers = loadWaivers(configTarget) || (configTarget !== targetRoot ? loadWaivers(targetRoot) : null);
    const reqProfile = values.profile !== undefined ? assertGateProfile(String(values.profile)) : undefined;
    const reqRuleSet = values["rule-set"] !== undefined ? parseRuleSet(String(values["rule-set"])) : null;
    const reqMaxBytes = values["max-file-size"] !== undefined ? Number(values["max-file-size"]) : undefined;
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
    if (cfg?.locked?.includes("maxFileSize") && reqMaxBytes !== undefined && reqMaxBytes !== cfg.maxFileSize) {
      throw new Error(`--max-file-size ${reqMaxBytes} conflicts with "maxFileSize": ${cfg.maxFileSize ?? "unset"}, locked by ${cfg.path || "config"}`);
    }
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
      ...(reqMaxBytes !== undefined ? { maxFileBytes: reqMaxBytes } : {}),
    });
    // A6: no machine path in the document — the target is given from the git root ("." outside a checkout).
    const result = { ...scanned, target: portableTargetPath(scanned.target) };
    const outJson = JSON.stringify(result, null, 2) + "\n";
    if (values.out) {
      writeValidatedOutputFile(values.out, outJson, { label: "--out", rootDir: targetRoot });
    }

    const repoRoot = statSync(resolve(target)).isDirectory() ? resolve(target) : dirname(resolve(target));
    const baseTarget = cleanCliScope ? resolve(repoRoot, cleanCliScope) : repoRoot;
    const isCentralWaiverPath = (p) => {
      const n = String(p || "").replace(/\\/g, "/");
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
    const sarifObj = formatSarif(sarifFindings, { toolVersion: CI_REPORT_VERSION, repoRoot, maxResults: sarifMaxResults });
    if (values.sarif) {
      writeValidatedOutputFile(values.sarif, JSON.stringify(sarifObj, null, 2) + "\n", { label: "--sarif", rootDir: targetRoot });
    }

    if (cleanFmt === "sarif") {
      process.stdout.write(JSON.stringify(sarifObj, null, 2) + "\n");
    } else if (cleanFmt === "dense") {
      process.stdout.write(formatDenseOutput(result, { repoRoot: baseTarget }));
    } else if (values.github) {
      const ann = formatGithubAnnotations(sarifFindings, { repoRoot });
      if (ann) process.stdout.write(ann + "\n");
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
            `DTCG Modes/Contrast: hasModes=${m.parity.hasModes} (L=${m.parity.lightCount}/D=${m.parity.darkCount}, missD=${m.parity.missingInDark.length}, missL=${m.parity.missingInLight.length}) | pairs=${m.contrast.pairsEvaluated} wcagFail=${m.contrast.wcagFailures} apcaWarn=${m.contrast.apcaWarnings}`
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
      const scopeNote = d.recommendedScope ? ` | scopeHint=${d.recommendedScope}` : "";
      console.log(
        `CSS Drift: compliance=${d.tokenCompliancePct == null ? "N/A" : `${d.tokenCompliancePct}%`} (varRefs=${d.colorTokenRefs} vs hardcoded=${d.hardcodedColorHits}; svgPalette=${d.svgPaletteHits}, swatchTables=${d.swatchPaletteHits}) | orphans=${d.orphanCssVariableCount} (semantic=${d.semanticOrphanCount}, scale=${d.paletteScaleUnusedCount}) | !important=${d.importantOverrides} | offGridPx=${d.offGridSpacingHits} | nearDupHexClusters=${d.nearDuplicateHexClusters.length} | twArbColor=${d.tailwind.arbitraryColors} twArbPx=${d.tailwind.arbitrarySpacing} twPrim=${d.tailwind.primitiveColors}${ogNote}${demoNote}${scopeNote}`
      );
      console.log(
        `CI Gate Tiers: floor=${cf.floor} reflex=${cf.reflex} finish=${cf.finish} waived=${cf.waived} unusedIgnores=${cf.unusedIgnores}`
      );
      for (const bad of result.invalidTokenFiles) console.log(notAnalysedLine(bad));
    }
    // Exit contract: 1 gate findings (--fail-on), 3 a token file could not be analysed, else 0.
    return exitAfterStdoutFlush(failOnBlockingCount(failOn, result.ciFindings.counts) > 0 ? 1 : result.invalidTokenFiles.length > 0 ? 3 : 0);
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(errorExitCode(err));
  }
}

if (isDirectCliEntry(import.meta.url)) main();
