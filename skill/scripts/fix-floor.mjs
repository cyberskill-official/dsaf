#!/usr/bin/env node
/**
 * DSAF — Safe, Bounded Floor Auto-Remediator (`dsaf fix`).
 * Deterministically patches verified Floor/auto-remediable defects
 * (`dsaf/no-transition-all`, `dsaf/no-outline-none-naked`,
 * `dsaf/no-autoplay-unmuted`, `dsaf/no-hover-on-disabled`, `dsaf/disabled-cursor`,
 * `dsaf/focus-outline-keyboard-only`, `dsaf/design-md-section-order`,
 * `dsaf/a11y-no-autofocus`, `dsaf/a11y-positive-tabindex`, `dsaf/a11y-html-has-lang` with `--lang`) and replaces hardcoded colors
 * with their token (`dsaf/hardcoded-color`, `dsaf/named-color`; safety rules in token-fix.mjs)
 * while respecting `.dsaf/rules.json` protectedFiles, config/profile locks, and dry-run previews.
 * Zero external dependencies.
 */

import { closeSync, constants as fsConstants, copyFileSync, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, resolve, relative, sep } from "node:path";
import { parseArgs } from "node:util";
import { auditDesignMd, fixSectionOrderDetailed } from "./audit-design-md.mjs";
import { compileLinearGlob, applyConfigRules, ignoreMatcher, loadEffectiveConfig } from "./config.mjs";
import { syncCustomRules } from "./custom-rules.mjs";
import { escCtl, safeErr } from "./term-safe.mjs";
import { canonPathSimple, decodeSourceBytes, isWithinDirCaseSafe, slashPath } from "./lib/fs-safe.mjs";
import {
  applyCentralWaivers,
  applyGateProfile,
  applyVendoredDemotion,
  assertFlagsRespectLocks,
  assertGateProfile,
  collectWaiverCustomRules,
  DEFAULT_GATE_PROFILE,
  errorExitCode,
  exitAfterStdoutFlush,
  isDirectCliEntry,
  loadWaivers,
  parseRuleSet,
  writeValidatedOutputFile,
  noticeUnknownConfigIds,
} from "./ci-report.mjs";
import {
  cleanStyleBlockTextPreservingLines,
  cleanStyleBlockTextWithMapPreservingLines,
  extractRealStyleBlocks,
  findBalancedDelimEndSimple,
  findStyleJsxSingleLineStringSpans,
  markupFileOptions,
  maskCssUrlsPreservingLines,
  maskRangePreservingLines,
  normalizeJsCssQuoteEscapesPreservingOffsets,
  offsetToLine,
  scanMarkupContexts,
  splitTopLevelCommas,
  stripCommentsPreservingLines,
  stripCssCommentsInTemplatePreservingLines,
} from "./lib/source-lexer.mjs";
import {
  collectTransientSurfaceTagStarts,
  createHoverDisabledCoverage,
  cssTransitionNarrowedLater,
  DATA_FOCUS_ATTR_GLOBAL_RE,
  DATA_FOCUS_ATTR_RE,
  analyzeTailwindOutline,
  analyzeTwHoverDisabledTokens,
  buildA11yNodeTree,
  checkTarget,
  collectUiFiles,
  createCascadeLayerComparator,
  createFocusSafetyChecker,
  decodeJsTwEscapesWithMap,
  discoverExternalDsCss,
  extractAtApplyStatements,
  extractClassAttributes,
  extractCssRuleBlocks,
  extractSubjectSelector,
  extractTailwindClassSpans,
  extractVideoTags,
  findAtApplyOutlineRemovals,
  findOutlineRemovals,
  getTwUtilityPart,
  hasFocusBackgroundIndicator,
  hasVisibleFocusIndicator,
  collectCssDisabledPointerOffSubjects,
  isCssControlHoverWithoutDisabledGuard,
  isCssDisabledSelector,
  isDisabledTwVariantSeg,
  isEnabledTwGuardSeg,
  isHasFocusDescendantOnly,
  isInvisibleTwFocusUtility,
  isSelfHoverTwSeg,
  isTwDisabledCursorToken,
  isTwKeyboardOnlyFocusToken,
  isTwTransitionAllCore,
  isUnmutedAutoplayVideo,
  maskAtApplyDeclsPreservingLines,
  maskAtApplyQuotedStringsPreservingLines,
  maskCssQuotedStringsPreservingLines,
  maskTailwindQuotedContentPreservingLines,
  HOVER_GUARD,
  normalizeCssSelectorCase,
  parseA11yTagAttributes,
  stripHoverGuard,
  scanTwTokensWithOffsets,
  scanUiContent,
  splitTailwindVariants,
  splitTwColonSegmentsRaw,
  splitTwTokenParts,
  stripCssParens,
  cssTransitionTargetsAll,
  stripFocusFromArbitrarySelector,
  stripNotPseudo,
  stripQuotedAttrValues,
  topLevelCssDeclText,
} from "./dsaf-hook.mjs";
import { parseCssColorToRgba, scanTarget } from "./audit-tokens.mjs";
import { buildTokenFixEdits, visitProjectTexts, extractStyleOpenTagLang, findingFixPlannable, TOKEN_FIX_NEAR_FLAG, TOKEN_FIX_RULES } from "./token-fix.mjs";
import { DSAF_VERSION } from "./version.mjs";

export const FIX_VERSION = DSAF_VERSION;

// A guessed language would make a screen reader read the page with the wrong speech rules, and the finding would be gone.
const HTML_LANG_REASON = "the language of the page is not known; pass --lang <tag> (for example --lang vi) or set lang by hand";
/** The `lang` option as a well-formed BCP 47 tag, undefined when it is not set. */
function resolveLangOption(lang) {
  if (lang === undefined || lang === null) return undefined;
  try {
    return Intl.getCanonicalLocales(String(lang).trim())[0];
  } catch {
    throw new Error(`Invalid --lang '${lang}'. Expected a BCP 47 language tag such as en, vi or pt-BR.`);
  }
}

const ALLOWED_FIXED_RULES = new Set([
  "dsaf/no-transition-all",
  "dsaf/no-100vw", // Listed only, see VW_ADVICE.
  "dsaf/no-outline-none-naked",
  "dsaf/no-autoplay-unmuted",
  "dsaf/no-hover-on-disabled",
  "dsaf/disabled-cursor",
  "dsaf/focus-outline-keyboard-only",
  "dsaf/design-md-section-order",
  "dsaf/a11y-no-autofocus",
  "dsaf/a11y-positive-tabindex",
  "dsaf/a11y-html-has-lang",
  "dsaf/hardcoded-color",
  "dsaf/named-color",
]);

function findRulesContexts(startDir, boundaryDir = null) {
  const contexts = [];
  const seen = new Set();
  let cur = resolve(startDir || ".");
  let insideGitRepo = false;
  for (let probe = cur; ; probe = dirname(probe)) {
    if (existsSync(join(probe, ".git"))) {
      insideGitRepo = true;
      break;
    }
    if (dirname(probe) === probe) break;
  }
  const boundaryReal = !insideGitRepo ? canonPathSimple(boundaryDir || cur) : null;
  const ciFs = process.platform === "darwin" || process.platform === "win32";
  const samePath = (a, b) => (ciFs ? a.toLowerCase() === b.toLowerCase() : a === b);
  while (true) {
    const realCur = canonPathSimple(cur);
    if (boundaryReal && !isWithinRootDir(boundaryReal, realCur)) break;
    const dsafDir = join(cur, ".dsaf");
    const candidate = join(dsafDir, "rules.json");
    if (existsSync(candidate) && !seen.has(cur)) {
      let dsafSym = false;
      try {
        dsafSym = lstatSync(dsafDir).isSymbolicLink() || lstatSync(candidate).isSymbolicLink();
      } catch {
        dsafSym = true;
      }
      if (dsafSym || !isWithinRootDir(cur, candidate)) {
        throw new Error(`Refusing external or symlinked rules context: ${candidate}`);
      }
      seen.add(cur);
      let parsed;
      try {
        const candSt = statSync(candidate);
        if (!candSt.isFile() || candSt.size > 2_000_000) {
          throw new Error(`Refusing oversized or non-regular .dsaf/rules.json (> 2 MB): ${candidate}`);
        }
        const decodedRules = decodeSourceBytes(readFileSync(candidate));
        if (decodedRules === null) {
          throw new Error("binary or invalid byte sequence");
        }
        parsed = JSON.parse(decodedRules.replace(/^\uFEFF/, ""));
      } catch (err) {
        throw new Error(
          err?.message?.includes("2 MB") ? err.message : `Invalid JSON in ${candidate}: ${escCtl(err?.message || err)}`
        );
      }
      if (parsed && Object.prototype.hasOwnProperty.call(parsed, "protectedFiles")) {
        if (!Array.isArray(parsed.protectedFiles) || parsed.protectedFiles.some((x) => typeof x !== "string")) {
          throw new Error(`Invalid .dsaf/rules.json in ${candidate}: protectedFiles must be an array of strings.`);
        }
      }
      contexts.push({ rootDir: cur, rules: parsed });
    }
    if (existsSync(join(cur, ".git"))) break;
    if (boundaryReal && samePath(realCur, boundaryReal)) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return contexts;
}

function globToMatcher(pattern) {
  const norm = String(pattern || "").replace(/\\/g, "/");
  return compileLinearGlob(norm, { exact: true, caseInsensitive: true });
}

function isWithinRootDir(rootDir, candidatePath) {
  return isWithinDirCaseSafe(canonPathSimple(rootDir), canonPathSimple(candidatePath));
}

function isProtectedPath(absFile, rulesCtx) {
  if (!rulesCtx?.rules?.protectedFiles) return false;
  if (!Array.isArray(rulesCtx.rules.protectedFiles) || rulesCtx.rules.protectedFiles.some((x) => typeof x !== "string")) {
    throw new Error(`Invalid .dsaf/rules.json in ${rulesCtx.rootDir}: protectedFiles must be an array of strings.`);
  }
  const candidates = [];
  const rawRel = slashPath(relative(rulesCtx.rootDir, absFile));
  candidates.push(rawRel);
  const realRel = slashPath(relative(canonPathSimple(rulesCtx.rootDir), canonPathSimple(absFile)));
  if (realRel !== rawRel) candidates.push(realRel);
  for (const pat of rulesCtx.rules.protectedFiles) {
    const cleanPat = pat.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!cleanPat) continue;
    for (const relFromRoot of candidates) {
      if (relFromRoot === ".." || relFromRoot.startsWith("../") || isAbsolute(relFromRoot)) continue;
      const base = basename(relFromRoot);
      const isCiFs = process.platform === "darwin" || process.platform === "win32";
      const relCmp = isCiFs ? relFromRoot.toLowerCase() : relFromRoot;
      const patCmp = isCiFs ? cleanPat.toLowerCase() : cleanPat;
      if (relCmp === patCmp || relCmp.startsWith(`${patCmp.replace(/\/+$/, "")}/`)) return true;
      if (globToMatcher(cleanPat)(relFromRoot)) return true;
      if (!cleanPat.includes("/") && (base.toLowerCase() === cleanPat.toLowerCase() || globToMatcher(cleanPat)(base))) return true;
    }
  }
  return false;
}

function maskCommentPositions(raw, options = {}) {
  return stripCommentsPreservingLines(raw, options);
}

function splitTwColonSegments(tokStr, rawTokStr, sliceRawSeg = null) {
  const segs = [];
  let br = 0;
  let par = 0;
  let q = null;
  let start = 0;
  for (let i = 0; i < tokStr.length; i++) {
    const ch = tokStr[i];
    if (q) {
      if (ch === "\\" && i + 1 < tokStr.length) {
        i++;
        continue;
      }
      if (ch === q) q = null;
      continue;
    }
    if (ch === '"' || ch === "'") q = ch;
    else if (ch === "[") br++;
    else if (ch === "]") br = Math.max(0, br - 1);
    else if (ch === "(") par++;
    else if (ch === ")") par = Math.max(0, par - 1);
    else if (ch === ":" && br === 0 && par === 0) {
      segs.push({
        masked: tokStr.slice(start, i),
        raw: sliceRawSeg ? sliceRawSeg(start, i) : rawTokStr.slice(start, i),
        segStart: start,
        segEnd: i,
      });
      start = i + 1;
    }
  }
  return segs;
}

function stripRawCondFromFocusArbitrary(cleanRaw, focusKind) {
  const relM = /^(group|peer|in)-\[(.*)\](?:\/([a-zA-Z0-9_-]+))?$/i.exec(cleanRaw);
  let prefix = "";
  let inner = "";
  let suffix = "";
  if (relM) {
    prefix = `${relM[1].toLowerCase()}-`;
    inner = relM[2];
    suffix = relM[3] ? `/${relM[3]}` : "";
  } else if (cleanRaw.startsWith("[") && cleanRaw.endsWith("]")) {
    inner = cleanRaw.slice(1, -1);
  } else {
    return null;
  }
  const hasUnescaped = (str, q) => {
    for (let i = 0; i < str.length; i++) {
      if (str[i] === "\\" && i + 1 < str.length) {
        i++;
        continue;
      }
      if (str[i] === q) return true;
    }
    return false;
  };
  const usedEscDouble = !hasUnescaped(inner, '"') && inner.includes('\\"');
  const usedEscSingle = !hasUnescaped(inner, "'") && inner.includes("\\'");
  let cssInner = inner;
  if (usedEscDouble) cssInner = cssInner.replace(/(^|[^\\])((?:\\\\)*)\\"/g, '$1$2"');
  if (usedEscSingle) cssInner = cssInner.replace(/(^|[^\\])((?:\\\\)*)\\'/g, "$1$2'");
  const strippedRes = stripFocusFromArbitrarySelector(cssInner, focusKind === "has-focus" ? "has-focus" : "focus");
  if (!strippedRes) return null;
  let finalInner = strippedRes.slice(1, -1);
  if (relM) {
    let compacted = "";
    let q = null;
    for (let i = 0; i < finalInner.length; i++) {
      const ch = finalInner[i];
      if (q) {
        compacted += ch;
        if (ch === "\\" && i + 1 < finalInner.length) {
          compacted += finalInner[i + 1];
          i++;
          continue;
        }
        if (ch === q) q = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        q = ch;
        compacted += ch;
        continue;
      }
      if (ch === "\\" && i + 1 < finalInner.length) {
        compacted += ch + finalInner[i + 1];
        i++;
        continue;
      }
      if (ch === "&" || ch === "," || /\s/.test(ch)) continue;
      compacted += ch;
    }
    if (!compacted) return null;
    finalInner = compacted;
  }
  if (usedEscDouble) finalInner = finalInner.replace(/"/g, '\\"');
  if (usedEscSingle) finalInner = finalInner.replace(/'/g, "\\'");
  return `${prefix}[${finalInner}]${suffix}`;
}

function buildOrderedFocusRingPrefix(tokStr, rawTokStr, focusSeg, remInfo, sliceRawSeg = null) {
  const segs = splitTwColonSegments(tokStr, rawTokStr, sliceRawSeg);
  const orderedNonFocus = [];
  let firstTargetSegIdx = -1;
  let firstFocusSegIdx = -1;
  let firstTargetOutIdx = -1;
  for (let idx = 0; idx < segs.length; idx++) {
    const cleanMasked = segs[idx].masked.replace(/^!+/, "");
    const bangCount = segs[idx].masked.length - cleanMasked.length;
    const cleanRaw = sliceRawSeg
      ? sliceRawSeg(segs[idx].segStart + bangCount, segs[idx].segEnd)
      : segs[idx].raw.replace(/^!+/, "");
    if (!cleanMasked || !cleanRaw) continue;
    const info = splitTailwindVariants(`${cleanMasked}:outline-none`);
    if (info.targetPrefixes.size > 0 && firstTargetSegIdx === -1) {
      firstTargetSegIdx = idx;
    }
    if (info.focusKind !== null) {
      if (firstFocusSegIdx === -1) firstFocusSegIdx = idx;
      if (info.targetPrefixes.size > 0) {
        if (firstTargetOutIdx === -1) firstTargetOutIdx = orderedNonFocus.length;
        for (const tp of info.targetPrefixes) orderedNonFocus.push(tp);
      }
      if (info.condPrefixes.size > 0 && focusSeg !== cleanRaw) {
        const rawCond = stripRawCondFromFocusArbitrary(cleanRaw, info.focusKind);
        if (rawCond) {
          orderedNonFocus.push(rawCond);
        } else {
          for (const cp of info.condPrefixes) {
            const cleanCp = cp.replace(/^__after_target_\d+:/, "").replace(/\u001f/g, " ");
            if (!cleanCp.startsWith("__self_")) orderedNonFocus.push(cleanCp);
          }
        }
      }
      continue;
    }
    if (info.targetPrefixes.size > 0 && firstTargetOutIdx === -1) {
      firstTargetOutIdx = orderedNonFocus.length;
    }
    orderedNonFocus.push(cleanRaw);
  }
  const focusBeforeTarget =
    remInfo?.focusTargetOrder === "before" ||
    (firstFocusSegIdx !== -1 && firstTargetSegIdx !== -1 && firstFocusSegIdx < firstTargetSegIdx);
  const finalSegs =
    focusBeforeTarget && firstTargetOutIdx !== -1
      ? [...orderedNonFocus.slice(0, firstTargetOutIdx), focusSeg, ...orderedNonFocus.slice(firstTargetOutIdx)]
      : [...orderedNonFocus, focusSeg];
  return `${finalSegs.join(":")}:`;
}

function extractUnmaskedFocusSeg(tokStr, rawTokStr, remInfo, sliceRawSeg = null) {
  const isWrapperFocus = remInfo.focusKind === "has-focus" || remInfo.focusKind === "focus-within";
  if (!remInfo.relFocusPrefix) {
    if (remInfo.focusKind === "has-focus" && !isHasFocusDescendantOnly(remInfo.hasInner)) {
      for (const seg of splitTwColonSegments(tokStr, rawTokStr, sliceRawSeg)) {
        const cleanMasked = seg.masked.replace(/^!+/, "");
        const bangCount = seg.masked.length - cleanMasked.length;
        if (!cleanMasked) continue;
        if (splitTailwindVariants(`${cleanMasked}:outline-none`).focusKind === "has-focus") {
          const cleanRaw = sliceRawSeg
            ? sliceRawSeg(seg.segStart + bangCount, seg.segEnd)
            : seg.raw.replace(/^!+/, "");
          if (cleanRaw) return cleanRaw;
        }
      }
    }
    return isWrapperFocus ? "focus-within" : "focus-visible";
  }
  for (const seg of splitTwColonSegments(tokStr, rawTokStr, sliceRawSeg)) {
    const cleanMasked = seg.masked.replace(/^!+/, "");
    if (cleanMasked !== remInfo.relFocusPrefix && seg.masked !== remInfo.relFocusPrefix) continue;
    const bangCount = seg.masked.length - cleanMasked.length;
    const cleanRaw = sliceRawSeg
      ? sliceRawSeg(seg.segStart + bangCount, seg.segEnd)
      : seg.raw.replace(/^!+/, "");
    if (cleanRaw) return cleanRaw;
  }
  const idx = tokStr.indexOf(remInfo.relFocusPrefix);
  if (idx !== -1 && idx + remInfo.relFocusPrefix.length <= tokStr.length) {
    if (sliceRawSeg) return sliceRawSeg(idx, idx + remInfo.relFocusPrefix.length);
    if (idx + remInfo.relFocusPrefix.length <= rawTokStr.length) {
      return rawTokStr.slice(idx, idx + remInfo.relFocusPrefix.length);
    }
  }
  return remInfo.relFocusPrefix;
}

// The heading title of a dsaf/design-md-section-order finding, taken from its message
// ("DESIGN.md section '## <title>' appears out of canonical order.").
function sectionOrderTitle(finding) {
  const msg = String(finding?.message ?? "");
  const m = /section '## (.*)' appears out of canonical order\.?$/.exec(msg);
  return m ? m[1] : msg;
}

function applyReplacements(src, edits) {
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  const nonOverlapping = [];
  const droppedOverlap = [];
  let lastStart = Infinity;
  for (const ed of sorted) {
    if (ed.end <= lastStart) {
      nonOverlapping.push(ed);
      lastStart = ed.start;
    } else {
      droppedOverlap.push(ed);
    }
  }
  const applied = nonOverlapping.reverse();
  let content = "";
  let from = 0;
  for (const ed of applied) {
    content += src.slice(from, ed.start) + ed.replacement;
    from = ed.end;
  }
  return { content: content + src.slice(from), applied, droppedOverlap: droppedOverlap.reverse() };
}

// ---- What a `transition: all` animates, read from the rules that change the element's state -------------------------

// Properties whose change is not a visible transition.
const UNTRANSITIONED_PROP_RE = /^(?:-(?:webkit|moz|ms)-)?(?:transition|animation|cursor|content|pointer-events|user-select|will-change)(?:-|$)/;
// What usually changes in a state. Always part of the list, because a script or a page can add a state that no rule shows.
const USUAL_STATE_PROPS = ["color", "background-color", "border-color", "box-shadow", "opacity", "transform"];
// What Tailwind's `transition` utility animates.
const TW_DEFAULT_PROPS = new Set([...USUAL_STATE_PROPS, "background", "text-decoration", "text-decoration-color", "fill", "stroke", "translate", "scale", "rotate", "filter", "backdrop-filter"]);

const DSAF_RING_RE = /outline: 2px solid (?:currentColor|var\(--focus, currentColor\))(?: !important)?; outline-offset: 2px;?/;
const isDsafRing = (body) => DSAF_RING_RE.test(body) && !body.replace(DSAF_RING_RE, "").trim();
/**
 * What a rule body sets: `{ props, custom, ring, isOpaque }`. `isOpaque`: also something that is not named (a mixin,
 * `@apply`). `ring`: what an earlier run added with a focus ring. It decides nothing, or this run would decide otherwise.
 */
function declaredCssProps(body) {
  const unquoted = maskCssUrlsPreservingLines(maskCssQuotedStringsPreservingLines(body));
  const text = topLevelCssDeclText(unquoted);
  const out = { props: [], custom: [], ring: [], isOpaque: /[#$@]\{/.test(unquoted) || /@(?:apply|include|extend)\b/.test(text) };
  for (const decl of text.split(";")) {
    const m = /^\s*([\w-]+)\s*:([^]*)/.exec(decl);
    if (!m) continue;
    const prop = m[1].toLowerCase();
    if (prop.startsWith("--")) out.custom.push([m[1], m[2].trim()]);
    else if (prop === "all") out.isOpaque = true;
    else if (!UNTRANSITIONED_PROP_RE.test(prop)) out.props.push(prop);
  }
  if (DSAF_RING_RE.test(text)) {
    out.ring = isDsafRing(text) ? ["outline", "outline-offset"] : ["outline-offset"];
    out.props = out.props.filter((p) => !out.ring.includes(p));
  }
  return out;
}

const PSEUDO_ELEMENT_RE = /::[\w-]+(?:\([^()]*\))?|:(?:before|after|first-line|first-letter)\b/gi;
const CSS_NAME_SRC = String.raw`(?:[\w-]|\\.|[^\x00-\x7f])+`;
// Stands for a part of a selector that only a compiler knows (`#{$n}`, `@{n}`, `$(n)`), and for the `*` of `@utility tab-*`.
const UNKNOWN_PART = "\u{E000}";
const SIMPLE_SELECTOR_RE = new RegExp(String.raw`[.#%]${CSS_NAME_SRC}|(?:[\w-]*${UNKNOWN_PART}[\w-]*)+|\[\s*${CSS_NAME_SRC}[^\]]*\]|:([\w-]+)|(?<![\w-])[a-z][\w-]*`, "giy");
/**
 * What the last compound of a selector branch asks of its element: `simples` (`.card`, `#nav`, `[aria-expanded]` without
 * its value, `button`), `any` (for each `:is()`, `:where()` and the like its alternatives, of which one must hold) and
 * the pseudo-element. `:root` is `html`, and `:host` a name of its own. Other pseudo-classes, `:not()` too, are left out: the
 * element may match them or not.
 */
function selectorSubject(branch) {
  // `::slotted(.a)` and `:deep(.a)` name another element than what stands before them, and `::part(a)` one with that attribute.
  const subject = extractSubjectSelector(branch.trim())
    .replace(/^[^(]*?::?(?:v-)?(?:slotted|deep)\(/i, ":is(")
    .replace(/^[^(]*::part\([^()]*\)/i, "[part]");
  const pseudoElement = (subject.match(PSEUDO_ELEMENT_RE) || []).join("").replace(/^:(?!:)/, "::");
  // Without the namespace of `svg|a`.
  const text = subject.replace(PSEUDO_ELEMENT_RE, "").replace(/(?<![\w[-])(?:[\w-]+|\*)?\|(?=[\w*])/g, "");
  const [simples, any] = [[], []];
  for (let at = 0; at < text.length; ) {
    SIMPLE_SELECTOR_RE.lastIndex = at;
    const m = SIMPLE_SELECTOR_RE.exec(text);
    at = m ? SIMPLE_SELECTOR_RE.lastIndex : at + 1;
    if (!m) continue;
    if (m[1]) {
      if (/^(?:root|active-view-transition(?:-type)?)$/i.test(m[1])) simples.push("html");
      if (/^host(?:-context)?$/i.test(m[1])) simples.push(":host");
      const close = text[at] === "(" ? findBalancedDelimEndSimple(text, at, "(", ")") : -1;
      if (close !== -1 && /^(?:is|where|matches|-webkit-any|-moz-any|global|local|deep|slotted|host)$/i.test(m[1])) any.push(splitTopLevelCommas(text.slice(at + 1, close)).map(selectorSubject));
      if (close !== -1) at = close + 1;
    } else if (m[0][0] === "[") simples.push(`[${/[^\s\]=~|^$*]+/.exec(m[0].slice(1).trim())[0].toLowerCase()}]`);
    else simples.push(/^[.#%]/.test(m[0]) ? m[0].replace(/\\(.)/g, "$1") : m[0].toLowerCase());
  }
  // `:where(.card)` asks for the same as `.card`.
  for (const [alt] of any.filter((group) => group.length === 1 && !group[0].pseudoElement)) {
    simples.push(...alt.simples);
    any.push(...alt.any);
  }
  return { simples, any: any.filter((group) => group.length > 1 || group[0]?.pseudoElement), pseudoElement };
}

const NESTED_PROP_RE = /(^|\s)[a-z-]+:(?:\s[^,]*)?(?=,|$)/gi;
const normSelector = (sel) => sel.trim().replace(/\s+/g, " ");
/**
 * The last compound of every branch of a rule's selector, with the branch itself. `:scope` is what `@scope` says, or the root;
 * `@utility card` is the class; and what a mixin or a Less `.m()` says of `&` is for `%mixin`, which no element is.
 */
function cssSubjectsOf(blk) {
  const nameOf = (rule) => rule?.replace(/^@mixin\b[^]*/i, "%mixin").replace(/^@utility\s+([\w-]+)(\*?)[^]*/i, (m, name, any) => `.${name}${any && UNKNOWN_PART}`);
  const outer = nameOf(blk.atRules.findLast((r) => /^@(?:mixin|utility)\b/i.test(r)));
  const scope = blk.conditions.findLast((c) => /^@scope\b/i.test(c));
  const open = scope ? scope.indexOf("(") : -1;
  const scopeRoot = open !== -1 ? `:is${scope.slice(open, findBalancedDelimEndSimple(scope, open, "(", ")") + 1)}` : scope ? "" : ":root";
  const selector = stripHoverGuard(blk.resolvedSelector || blk.selector || "")
    .replace(/\\([\da-f]{1,6})\s?/gi, (m, hex) => `\\${String.fromCodePoint(Math.min(parseInt(hex, 16), 0x10ffff))}`)
    // `margin: { left: 1px }` (Sass) is for the element of the rule around it.
    .replace(NESTED_PROP_RE, "$1")
    .replace(/[#@$]\{(?:[^{}]|\{[^{}]*\})*\}|\$(?:\([\w-]+\)|[\w-]+)/g, UNKNOWN_PART)
    .replace(/^\s*@(?:mixin|utility)\b[^]*/i, outer);
  return splitTopLevelCommas(selector).map((branch) => {
    const text = (outer ? branch.replaceAll("&", outer) : branch).replace(/^[.#][\w-]+\s*\((?:[^()]|\([^()]*\))*\)/, "%mixin").replace(/\s+when\s+(?:(?:not|and|or|default)?\s*\((?:[^()]|\([^()]*\))*\)\s*)+/i, "");
    return { text: normSelector(text).replaceAll(UNKNOWN_PART, "#{…}"), ...selectorSubject(text.replace(/:scope(?![\w-])|&/gi, scopeRoot)) };
  });
}

// Blocks whose declarations are for no element: the exports of a CSS module, descriptors, the options of a function. Another
// at-rule outside of every rule (`@theme`, `@media` alone) has none for an element either.
const NO_ELEMENT_BLOCK_RE = /^\s*(?::(?:export|import)\b|@(?:page|font-face|property|counter-style|font-palette-values|font-feature-values|view-transition|position-try|color-profile|(?:-\w+-)?viewport|function)\b)/i;
const isElementBlock = (blk) => !blk.inKeyframes && !NO_ELEMENT_BLOCK_RE.test(blk.selector || "") && !/^\s*@(?!\{|(?:utility|mixin)\s)/i.test(blk.resolvedSelector || blk.selector || "");
// At-rules around a declaration that do not depend on a state of the page. In every other one (`@variant hover`, `@include
// on-hover`, `@container style(...)`, one that is not known) a rule can start to apply. A change of the window is no state.
const STATIC_AT_RULE_RE = /^@(?:media|supports|layer|scope|document|at-root|nest|utility|mixin|if|else|each|for|while|screen|responsive|variant\s+(?:(?:max-|min-)?(?:sm|md|lg|xl|2xl|3xl)|print|portrait|landscape|rtl|ltr|motion-(?:safe|reduce)|contrast-(?:more|less))\s*$|container\b(?![^]*(?:style|scroll-state)\())(?![\w-])/i;

// Pseudo-classes and attributes that do not change while a page is open. Every other one is a state.
const STATIC_PSEUDO_RE = /^(?:root|host|host-context|is|where|not|matches|global|local|deep|slotted|-webkit-any|-moz-any|first-child|last-child|only-child|first-of-type|last-of-type|only-of-type|nth-.*|link|any-link|lang|dir|scope|defined|before|after|first-line|first-letter)$/i;
const STATIC_ATTR_RE = /^(?:type|href|src|name|id|class|rel|target|role|lang|dir|for|alt|title|part|slot|data-v-.*|data-astro-.*)$/i;
const STATE_CLASS_RE =
  /\.(?:(?:is|has|was)-[\w-]+|(?:[\w-]*[-_])?(?:open(?:ed)?|closed?|(?:in)?active|show(?:n|ing)?|visible|invisible|hid(?:e|den)|expanded|collaps(?:e|ed|ing)|selected|checked|disabled|enabled|current|pressed|toggled|dragging|loading|loaded|enter(?:ing|ed)?|exit(?:ing|ed)?|leav(?:e|ing)|(?:enter|leave|exit|appear)-(?:from|to|start|end|done)|in|out|on|off|scrolled|sticky|stuck|hover(?:ed)?|focus(?:ed)?|dark|light|error|success))(?![\w-])/i;

/** True when a rule can start or stop to apply: a state in any part of its selector, or a class that something switches. */
function isStateRule(text, block, isSwitched) {
  if (block.inStartingStyle || block.atRules.some((r) => !STATIC_AT_RULE_RE.test(r) || (/^@scope\b/.test(r) && isStateRule(r, { atRules: [] }, isSwitched)))) return true;
  // `.btn-#{$n}` is a name; `.btn#{$n}` and `#{$n}` can be a state.
  const bare = maskCssQuotedStringsPreservingLines(text).replace(/(?<=\w[-_]+)#\{…\}|#\{…\}(?=[-_]+\w)/g, "x");
  if (bare.includes("#{…}") || STATE_CLASS_RE.test(bare)) return true;
  if ([...bare.matchAll(/(?<![:\\]):([\w-]+)/g)].some((m) => !STATIC_PSEUDO_RE.test(m[1]))) return true;
  if ([...bare.matchAll(/\[\s*([\w-]+)/g)].some((m) => !STATIC_ATTR_RE.test(m[1]))) return true;
  return [...bare.matchAll(new RegExp(String.raw`\.${CSS_NAME_SRC}`, "g"))].some((m) => isSwitched(m[0].replace(/\\(.)/g, "$1")));
}

const isSameGroup = (a, b) => a.length === b.length && a.every((x, k) => x.simples.join() === b[k].simples.join() && x.pseudoElement === b[k].pseudoElement && x.any.length === b[k].any.length && x.any.every((g, i) => isSameGroup(g, b[k].any[i])));
const allSimples = (c) => [...c.simples, ...c.any.flat().flatMap(allSimples)];
const isTagName = (simple) => /^[a-z][\w-]*$/i.test(simple);
const isVariantOf = (simple, name) => name[0] === "." && simple.startsWith(name) && /^(?:-|_(?!_))/.test(simple.slice(name.length));
/**
 * Whether a rule with the last compound `c` can match the element of `subject`: 0 no, 1 perhaps, 2 yes. `el` is what the
 * markup shows of the element; when no markup was read, the element can have every class and attribute, and a rule
 * matches it for sure when it names the same thing (`.card:hover`) or a variant of it (`.card--open`).
 */
function matchOf(c, subject, el, css) {
  let match = 2;
  const known = (x) => subject.simples.includes(x) || el.has.has(x);
  for (const x of c.simples) {
    if (known(x)) continue;
    // A tag never changes, and a mixin or placeholder counts where it is included. Everything else needs a proof in the markup.
    const isTagKnown = el.isSeen || subject.simples.some(isTagName);
    if (x[0] === "%" || (isTagName(x) ? isTagKnown : x === ":host" ? isTagKnown && !css.canBeHost(subject, el) : el.isSeen && !css.canGet(x, el))) return 0;
    match = 1;
  }
  for (const group of c.any) {
    if (subject.any.some((other) => isSameGroup(group, other))) continue;
    const best = Math.max(...group.map((alt) => (alt.pseudoElement ? 0 : matchOf(alt, subject, el, css))));
    if (best === 0) return 0;
    match = Math.min(match, best);
  }
  if (el.isSeen || match === 2 || subject.simples.length === 0) return match;
  const all = allSimples(c);
  return subject.simples.every((x) => all.includes(x)) || all.some((x) => subject.simples.some((name) => isVariantOf(x, name))) ? 2 : 1;
}

/** The Sass or Less mixin or extended selector that adds declarations to a rule, or nothing. */
const mixinIn = (block) =>
  /^\s*@include\b[^{]*/.exec(block.selector || "")?.[0].trim() || /@(?:include|extend)\b[^;{}]*|(?<=^\s*|[;{}]\s*)(?:&:extend\([^;{}]*|composes\s*:[^;{}]*|[.#@][\w-]+(?:\s*>?\s*[.#][\w-]+)*\s*(?:\([^;{}]*\)\s*)?(?=;|$))/.exec(maskCssQuotedStringsPreservingLines(block.body))?.[0].trim();
const BY_HAND = "list the properties by hand";
// Properties that change at once, with or without a transition.
const DISCRETE_PROP_RE = /^(?:display|position|overflow(?:-.*)?|content-visibility|float|clear|white-space|text-align|text-transform|font-style|font-family|list-style.*|object-fit|resize|touch-action|contain|isolation|appearance|direction|color-scheme)$/;
// What an element takes over from the elements above it, `color` apart, which is always in the list.
const INHERITED_PROP_RE = /^(?:font(?:-size|-weight|-stretch|-width|-size-adjust|-variation-settings|-palette)?|letter-spacing|line-height|word-spacing|text-indent|text-shadow|text-emphasis(?:-color)?|text-underline-offset|visibility|fill(?:-opacity)?|stroke(?:-.*)?|border-spacing|caret-color|accent-color|scrollbar-color|tab-size|-webkit-text-(?:stroke.*|fill-color))$/;
const COLOR_HOLDER_RE = /^(?:border(?:-(?:top|right|bottom|left|block|inline)(?:-(?:start|end))?)?(?:-color)?|background(?:-image)?)$/;
/** True for the value of a custom property that can only be a color: `#fff`, `var(--red-500)`, `210 40% 98%`, `12 34 56`. */
const isColorValue = (v) => Boolean(parseCssColorToRgba(v, null)) || /^(?:var|rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|light-dark)\([^]*\)$/i.test(v) || /^\d+(?:\.\d+)?(?:deg)?[\s,]+\d+(?:\.\d+)?%?[\s,]+\d+(?:\.\d+)?%?$/.test(v);

const TIMING_PROP_RE = /^(?:-webkit-)?transition-(?:duration|delay|timing-function)$/;
const TW_THEME_TIMINGS = { duration: "--transition-duration", delay: "--transition-delay", ease: "--ease" };
/** The duration, delay or easing that a Tailwind class gives, as CSS. A name (`duration-slow`) is a variable of the theme. */
function twTimingValue(tok) {
  const core = splitTwTokenParts(tok).core.replace(/^!|!$/g, "");
  const m = /^(?:(duration|delay|ease)-(.+)|\[(?:-webkit-)?transition-(?:duration|delay|timing-function):(.*)\])$/.exec(core);
  if (!m) return /^transition(?:-|$)/.test(core) ? "var(--default-transition-duration) var(--default-transition-timing-function)" : "";
  const value = m[3] ?? (/^[[(]/.test(m[2]) ? m[2].slice(1, -1) : `var(${TW_THEME_TIMINGS[m[1]]}-${m[2]})`);
  return value.replaceAll("_", " ");
}
const VAR_NAME_RE = /--[\w-]+|[$@][\w-]+/g;
/** True for a value with more than one part between commas, also in a fallback or in one of the variables `lists` that it uses. */
const isTimingList = (value, lists) =>
  splitTopLevelCommas(value).length > 1 ||
  [...value.matchAll(VAR_NAME_RE)].some(([name]) => lists.has(name)) ||
  [...value.matchAll(/\bvar(?=\()/g)].some((m) => splitTopLevelCommas(value.slice(m.index + 4, findBalancedDelimEndSimple(value, m.index + 3, "(", ")"))).length > 2);

/**
 * The properties that change in the states of the elements of `subjects`, as `{ props }`, or `{ reason }` when it is not
 * proven what `transition: all` animates. Proven means: each rule of the project that can match the element in a state
 * (`.card:hover`, `:is(.card, .link):focus`, `[aria-expanded]`, `.nav:hover .card`, `@starting-style`, a class that the
 * markup or a script switches) is known and in the list, and no state changes something that the element takes over from
 * an element above it, or a custom property that it uses. `own`: the one element, when the class attribute is the subject.
 * ponytail: reads the project and the design system CSS; the CSS of a package or a page outside of it is not seen, and a
 * class without markup counts as a state only by its name or when a script switches it.
 */
function cssStateProps(subjects, css, own = null) {
  if (css.unread) return { reason: `${css.unread}, so what the transition animates is not known; ${BY_HAND}` };
  const props = new Set();
  const ringProps = new Set();
  let hasState = false;
  const decls = own ? [...own.fixed].map((t) => [twCoreProp(splitTwTokenParts(t).core), t]) : [];
  const classes = own ? [...own.fixed, ...own.switched] : [];
  const fixedValues = new Set();
  // A state rule that may match one of the elements and changes a property that `isListed` does not know.
  const perhaps = [];
  // Without a class that has rules, those of the tag or an attribute (`button:hover`) are still there.
  for (const subject of subjects.length > 0 ? subjects : [{ text: "", simples: [], any: [], pseudoElement: "" }]) {
    const el = own || css.elementOf(subject);
    if (el.open) return { reason: `${el.open}, so what the transition animates is not known; ${BY_HAND}` };
    if (subject.simples.some((x) => x[0] === "%")) return { reason: `the rules that use this mixin or placeholder may change more; ${BY_HAND}` };
    const applied = [];
    perhaps.push((p) => css.stateRules().get(p)?.find((e) => e.pseudoElement === subject.pseudoElement && matchOf(e, subject, el, css) > 0));
    for (const e of css.rulesNaming(subject, el)) {
      const match = e.pseudoElement === subject.pseudoElement ? matchOf(e, subject, el, css) : 0;
      // The rules that match perhaps are in stateRules().
      if (match < 2) continue;
      const isOwn = e.text === subject.text;
      const isState = e.isState || (!el.isSeen && !isOwn && !subject.simples.some(isTagName) && (e.simples.length > subject.simples.length || e.simples.some((x) => /--/.test(x) && !subject.simples.includes(x))));
      // A mixin can add a state rule of its own (`@include hover { ... }`).
      const mixin = mixinIn(e.block);
      if (mixin) return { reason: `${mixin} may change what the transition animates; ${BY_HAND}` };
      if (isState && e.declared.isOpaque) return { reason: `${e.text} sets something that is not written out, so what the transition animates is not known; ${BY_HAND}` };
      // `.toolbar .card`: the same element in another place, which may be a state or not. In the list, but no evidence.
      const isPlace = !isOwn && /[\s>+~]/.test(e.text) && subject.simples.length > 0 && subject.simples.every((x) => e.simples.includes(x));
      for (const p of e.declared.ring) ringProps.add(p);
      hasState ||= isState && e.declared.props.length > 0;
      if (isState || isPlace) for (const p of e.declared.props) props.add(p);
      const body = topLevelCssDeclText(e.block.body);
      for (const m of body.matchAll(/(?:^|[;\s])([a-z-]+)\s*:([^;]*)/g)) {
        decls.push([m[1], m[2]]);
        if (isOwn && /^\s*(?:-?[\d.]+(?:px|rem)?|[a-z]+)\s*$/.test(m[2]) && !/inherit|unset|revert|normal|bolder|lighter/.test(m[2])) fixedValues.add(m[1]);
      }
      if (!isState) applied.push(...[...body.matchAll(/@apply\s+([^;]*)/g)].flatMap((m) => m[1].split(/\s+/)));
    }
    decls.push(...applied.map((t) => [twCoreProp(splitTwTokenParts(t).core), t]), ...[...el.style].map((d) => [d.slice(0, d.indexOf(":")), d.slice(d.indexOf(":") + 1)]));
    classes.push(...applied, ...(own ? [] : [...el.fixed, ...el.switched]));
    // Tailwind classes of the same element (`class="card hover:blur-sm"`), or of an `@apply` in its rules.
    if (!own) {
      const isStyled = (c) => css.index.has(`.${c}`);
      const tw = twStateProps("", [...el.fixed, ...applied].filter((c) => !isStyled(c)), [...el.switched].filter((c) => !isStyled(c)));
      if (tw.reason) return { reason: `${tw.reason}; ${BY_HAND}` };
      hasState ||= tw.props.size > 0;
      for (const p of tw.props) props.add(p);
    }
  }
  if (decls.some(([, v]) => /\ballow-discrete\b/.test(v)) || classes.some((t) => splitTwTokenParts(t).core === "transition-discrete")) return { reason: `allow-discrete also animates display and overlay, which no list of the usual properties contains; ${BY_HAND}` };
  // `transition-duration: .3s, 1s` goes over the property list in turn: with one name in it, only the first value counts.
  const timings = [...decls.filter(([p]) => TIMING_PROP_RE.test(p)), ...classes.map((t) => [t, twTimingValue(t)])];
  const perProperty = timings.find(([, value]) => isTimingList(value, css.listVars()))?.[0];
  if (perProperty) return { reason: `${perProperty} has more than one value, which would go to the listed properties in turn; ${BY_HAND}` };
  const layoutProp = [...props].find((p) => /^(?:width|height|top|left)$/.test(p));
  if (layoutProp) return { reason: `a state rule changes ${layoutProp}, which should not be animated; fix by hand` };
  const covered = new Set([...(own ? TW_DEFAULT_PROPS : transitionPropList(props)), ...props, "background", "background-color"]);
  const isListed = (p) => p === "" || (p !== null && ( covered.has(p) || DISCRETE_PROP_RE.test(p) || /^border-(?:.+-)?color$/.test(p)));
  const closed = decls.find(([p, v]) => /^(?:(?:max-)?(?:height|width)|grid-template-rows)$/.test(p) && !isListed(p) && /^\s*0(?:px|fr)?\s*$/.test(v));
  if (closed) return { reason: `${closed[0]}: 0 looks like a closed state, and no rule shows the open one; ${BY_HAND}` };
  for (const p of css.stateRules().keys()) {
    const e = !isListed(p) && perhaps.map((find) => find(p)).find(Boolean);
    const unseen = e && e.simples.find(css.isUnseen);
    if (e) return { reason: `${e.text} may match this element and changes ${p || "something that is not written out"}${unseen ? ` (no markup shows ${unseen}, so what sets it is not known)` : ""}; ${BY_HAND}` };
  }
  const bound = decls.find(([p, v]) => !isListed(p) && /\bv-bind\(/.test(v));
  if (bound) return { reason: `${bound[0]} gets its value from the component; ${BY_HAND}` };
  const inherited = [...css.stateRules().keys()].filter((p) => p && !isListed(p) && !fixedValues.has(p) && (INHERITED_PROP_RE.test(p) || decls.some(([d, v]) => d === p && /\binherit\b/.test(v))));
  for (const p of inherited) {
    const e = css.stateRules().get(p).find((x) => !x.pseudoElement);
    if (e) return { reason: `${e.text} changes ${p}, which an element inside takes over; ${BY_HAND}` };
  }
  const inheritedClass = css.inheritedTwStates().find((t) => !own?.fixed.has(t.tok) && !isListed(t.prop));
  if (inheritedClass) return { reason: `${inheritedClass.tok} (${inheritedClass.at}) changes text, which an element inside takes over; ${BY_HAND}` };
  for (const [prop, value] of decls) {
    if (isListed(prop)) continue;
    for (const [name] of value.matchAll(/--[\w-]+/g)) {
      const isColor = css.changedVars().get(name);
      if (isColor !== undefined && !(isColor && COLOR_HOLDER_RE.test(prop || ""))) return { reason: `a state changes ${name}, which this element uses for ${prop || value.trim()}; ${BY_HAND}` };
    }
  }
  const uses = (name) => decls.some(([p, value]) => !isListed(p) && value.includes(name));
  const written = css.scriptStyles.find((w) => (w.prop?.startsWith("--") ? uses(w.prop) : !w.prop || !isListed(w.prop)));
  if (written) return { reason: `a script sets ${written.prop ? written.prop.replace(/^--(?:.*-)?$/, "a custom property") : "a style"} (${written.at}), perhaps on this element; ${BY_HAND}` };
  for (const p of ringProps) props.add(p);
  if (!hasState) return { props, reason: `no state rule shows what the transition animates; ${BY_HAND}` };
  return { props };
}

/** The usual properties and those the state rules change, without a longhand that a shorthand in the list covers. */
function transitionPropList(props) {
  const names = [...new Set([...USUAL_STATE_PROPS, ...props])];
  return names.filter((n) => !["background", "border"].some((short) => n === `${short}-color` && props.has(short)));
}

// ---- The classes of an element, as far as the markup shows them -----------------------------------------------------

/** Splits `text` at the operators that `opRe` (sticky) matches outside quotes and brackets: `{ parts, ops }`. */
function splitTopLevelOps(text, opRe) {
  const parts = [];
  const ops = [];
  let [start, depth, quote] = [0, 0, null];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") i++;
    else if (quote) quote = ch === quote ? null : quote;
    else if (/["'`]/.test(ch)) quote = ch;
    else if (/[([{]/.test(ch)) depth++;
    else if (/[)\]}]/.test(ch)) depth--;
    else if (depth === 0) {
      opRe.lastIndex = i;
      const op = opRe.exec(text)?.[0];
      if (!op) continue;
      parts.push(text.slice(start, i));
      ops.push(op);
      i += op.length - 1;
      start = i + 1;
    }
  }
  return { parts: [...parts, text.slice(start)], ops };
}

const CLASS_HELPER_RE = /^(?:cn|cx|clsx|classNames|classnames|twMerge|twJoin)\s*(?:<[^()]*>\s*)?(?=\()/;
const classWords = (text) => text.split(/\s+/).filter(Boolean);

/**
 * The classes that a class expression can give, as `{ fixed, switched }` (always there, or under a condition), or null
 * when a part of it is not written here: a prop, a variable, `cva()`. `isModule` tells an imported CSS module by name.
 */
function classExprNames(expr, isModule) {
  const e = expr.trim();
  const read = (x) => classExprNames(x, isModule);
  const merge = (list) => (list.includes(null) ? null : { fixed: list.flatMap((x) => x.fixed), switched: list.flatMap((x) => x.switched) });
  const underCondition = (list) => {
    const m = merge(list);
    return m && { fixed: [], switched: [...m.fixed, ...m.switched] };
  };
  const fixed = (names) => ({ fixed: names, switched: [] });
  const isWrappedIn = (open, close, at = 0) => e[at] === open && findBalancedDelimEndSimple(e, at, open, close) === e.length - 1;
  const items = (text) => splitTopLevelOps(text, /,/y).parts.filter((x) => x.trim());
  if (/^(?:|undefined|null|false|true)$/.test(e)) return fixed([]);
  const words = (text) => classWords(text.includes("\\") ? decodeJsTwEscapesWithMap(text).text : text);
  const literal = /^(["'])((?:\\[^]|(?!\1)[^\\])*)\1$/.exec(e);
  if (literal) return fixed(words(literal[2]));
  if (/^`(?:\\[^]|[^`\\])*`$/.test(e)) {
    const parts = [];
    let from = 1;
    for (let at = e.indexOf("${"); at !== -1; at = e.indexOf("${", from)) {
      const close = findBalancedDelimEndSimple(e, at + 1, "{", "}");
      // `btn-${size}`: the name itself is put together.
      if (close === -1 || /[^\s`]/.test(e[at - 1]) || /[^\s`]/.test(e[close + 1])) return null;
      parts.push(fixed(words(e.slice(from, at))), read(e.slice(at + 2, close)));
      from = close + 1;
    }
    return merge([...parts, fixed(words(e.slice(from, -1)))]);
  }
  if (isWrappedIn("(", ")")) return read(e.slice(1, -1));
  if (isWrappedIn("[", "]")) return merge(items(e.slice(1, -1)).map(read));
  if (isWrappedIn("{", "}")) {
    return underCondition(
      items(e.slice(1, -1)).map((entry) => {
        const key = splitTopLevelOps(entry, /:/y).parts[0].trim();
        if (/^\[[^]*\]$/.test(key)) return read(key.slice(1, -1));
        return /^[\w$-]+$/.test(key) ? fixed([key]) : /^["']/.test(key) ? read(key) : null;
      })
    );
  }
  const helper = CLASS_HELPER_RE.exec(e);
  if (helper && isWrappedIn("(", ")", helper[0].length)) return merge(items(e.slice(helper[0].length + 1, -1)).map(read));
  const member = /^([\w$]+)(?:\.([\w$]+)|\[\s*["']([\w-]+)["']\s*\])$/.exec(e);
  if (member) return isModule(member[1], member[2] || member[3]) ? fixed([member[2] || member[3]]) : null;
  const ternary = splitTopLevelOps(e, /\?\?|\?\.|\?|:/y);
  const q = ternary.ops.indexOf("?");
  if (q !== -1) {
    let depth = 1;
    let c = q + 1;
    for (; c < ternary.ops.length; c++) if (ternary.ops[c] === "?") depth++;
      else if (ternary.ops[c] === ":" && --depth === 0) break;
    const rebuild = (a, b) => ternary.parts.slice(a, b + 1).map((x, k) => x + (a + k < b ? ternary.ops[a + k] : "")).join("");
    return c < ternary.ops.length ? underCondition([read(rebuild(q + 1, c)), read(rebuild(c + 1, ternary.parts.length - 1))]) : null;
  }
  const either = splitTopLevelOps(e, /\|\||\?\?/y).parts;
  if (either.length > 1) return underCondition(either.map(read));
  const and = splitTopLevelOps(e, /&&/y).parts;
  if (and.length > 1) return underCondition([read(and.at(-1))]);
  return null;
}

const STYLE_LIB_RE = /\b(?:gsap|TweenMax|TweenLite|Velocity|anime)\b|\bdataset\b|\.(?:slideToggle|slideUp|slideDown|attr|prop|setAttribute|toggleAttribute)\(/;
const MARKUP_EXT_RE = /\.(?:html?|vue|svelte|astro|mdx|[cm]?[jt]sx?)$/i;
const NO_SCRIPT_EXT_RE = /\.(?:css|scss|sass|less|styl|pcss|postcss|json|ya?ml|txt|lock|svg|csv|map|snap|sh|toml)$/i;
const TEST_FILE_RE = /(?:^|\/)(?:__tests__|__mocks__|tests?|specs?|e2e|cypress)\/|\.(?:test|spec|stories|cy)\./i;
const STYLE_WRITER_RE = /\bclassList\b|\.className\b|\.style\b|\.animate\(|\.css\(|\b(?:add|remove|toggle)Class\b/;
const SIZE_STYLE_RE = /(?:^|[;\s])(?:max-|min-)?(?:width|height|top|left|right|bottom)\s*:|[{<]/;

/**
 * The classes of one element of the markup: `{ fixed, switched, named, has, style, open }`. `has` holds all that a selector can
 * ask for: `.card`, `#nav`, `[aria-expanded]`, `button`. `named` holds every word of a class
 * expression that is not resolved, some of which are classes. `open` says why not all of them are known (an
 * expression that is not resolved, a component, a spread), or that something else sets the style of the element.
 */
function elementClasses(node, isModule, scriptNames = new Set()) {
  const el = { fixed: new Set(), switched: new Set(), named: new Set(), has: new Set([node.tag]), style: new Set(), open: null, isSeen: true };
  const isOpen = (why) => (el.open ??= why);
  const add = (names, text) => {
    if (!names) for (const w of text.match(/[\w-]+/g) || []) el.named.add(w);
    if (!names) return isOpen(`the class expression of <${node.rawTag}> is not fully known`);
    for (const c of names.fixed) el.fixed.add(c);
    for (const c of names.switched) el.switched.add(c);
  };
  if (!node.isNative) isOpen(`<${node.rawTag}> is a component, which may add classes`);
  if (node.hasSpread) isOpen(`<${node.rawTag}> takes attributes from an expression`);
  for (const a of node.attrs) {
    const name = a.baseName;
    el.has.add(`[${name}]`);
    if (name === "id") el.has.add(a.kind === "string" && !a.isDynamic ? `#${a.expr.trim()}` : "#");
    if (/^(?:class|classname|class:list|ngclass)$/.test(name)) {
      if (a.kind !== "string") add(classExprNames(a.expr, isModule), a.expr);
      // `@if(...)`: a Blade directive.
      else if (a.isDynamic || /(?:^|\s)@\w+\s*\(/.test(a.expr)) add(null, a.expr);
      else {
        // Svelte: class="card {open ? 'wide' : ''}"
        const parts = node.hasBraces ? a.expr.split(/\{([^{}]*)\}/) : [a.expr];
        const isGlued = parts.some((x, k) => k % 2 === 1 && (/\S$/.test(parts[k - 1]) || /^\S/.test(parts[k + 1])));
        if (isGlued || (parts.length > 1 && /[{}]/.test(parts.filter((_, k) => k % 2 === 0).join("")))) add(null, a.expr);
        parts.forEach((x, k) => add(k % 2 ? classExprNames(x, isModule) : { fixed: classWords(x), switched: [] }, x));
      }
    } else if (/^class[:.]./.test(name)) el.switched.add(a.rawName.replace(/^\[?class[:.]|\]$/g, ""));
    else if (name === "routerlinkactive") add(a.kind === "string" ? { fixed: [], switched: classWords(a.expr) } : null, a.expr);
    else if (/^(?:style|ngstyle)$/.test(name) ? a.kind !== "string" || a.isDynamic || SIZE_STYLE_RE.test(a.expr) : /^(?:style[:.]|x-transition)/.test(name)) isOpen("a style set at run time may change too");
    else if (name === "style") for (const m of a.expr.matchAll(/(?:^|[;\s])([a-z-]+)\s*:([^;]*)/gi)) el.style.add(`${m[1].toLowerCase()}:${m[2]}`);
    else if (/^(?:ng-class|ng-style|ng-attr-class|css|sx|tw|xstyle)$/.test(name)) isOpen("a style set at run time may change too");
    else if (/^(?:hx-)?on/.test(name) && STYLE_WRITER_RE.test(a.expr)) isOpen("a script changes the element");
    else if (/^(?:ref|this|x-ref)$/.test(name) && scriptNames.size > 0) isOpen("a script may change the element");
    else if (name === "id" && a.kind === "string" && (/^[\w-]+$/.test(a.expr) ? scriptNames.has(a.expr) : scriptNames.size > 0)) isOpen("a script may change the element");
  }
  for (const c of [...el.fixed, ...el.switched]) el.has.add(`.${c}`);
  return el;
}

/** The imported CSS modules of a file, as a test: `s.card` is a class when `s` is one and `.card` has a rule. */
function cssModuleTest(text, index) {
  const idents = new Set(["$style", ...[...text.matchAll(/\bimport\s+(?:\*\s+as\s+)?([\w$]+)\s+from\s+["'][^"']+\.(?:css|scss|sass|less|pcss)["']/g)].map((m) => m[1])]);
  return (ident, name) => idents.has(ident) && index.has(`.${name}`);
}

const elementsOf = (text, file) => {
  const opts = markupFileOptions(file);
  const { nodes } = buildA11yNodeTree({ nonStyleClean: text, markupCtx: scanMarkupContexts(text, opts), allowJsxForFile: !opts.isMarkupSfc, filePath: file, follow: false });
  if (/\.svelte$/i.test(file)) for (const n of nodes) n.hasBraces = true;
  return nodes;
};

// A script that sets a style: `el.style.height =`, `el.style[x]`, jQuery `.css()`, an animation library.
const STYLE_SET_RE =
  /\.style\s*(?:\?\.|\.)\s*(?:setProperty\(\s*["'`](--[\w-]*|[\w-]+["'`])|(?:cssText|setProperty)\b|([a-zA-Z]+)\s*[-+*/]?=(?!=))|\.style\s*\[|\bObject\.assign\(\s*[\w.$]+\.style\b|\.(?:setAttribute|attr)\(\s*["']style["']\s*,|\.css\(\s*(?:["']([\w-]+)["']\s*,|[[{\w$])|\.(?:animate|slideToggle|slideUp|slideDown)\(|\b(?:gsap|TweenMax|TweenLite|Velocity|anime)\b\s*(?:\.\s*\w+\s*)?\(/g;
// The element is named right there. `<html>` and `<body>` are no matter; the class or id of another one marks it in `elementOf`.
const STYLE_TARGET_BEFORE_RE = /(?:\bdocument\s*\.\s*(?:body|documentElement)|\bgetElementById\(\s*["'`][\w-]+["'`]\s*\)|(?:\bquerySelector|\$)\(\s*["'`](?:[^"'`]*[\s>+~])?[\w-]*[.#][\w-]+["'`]\s*\))\s*[!?]?$/;
// A class that a script takes from a variable can be any class.
const ANY_CLASS_RE = /\bclassList\s*\.\s*(?:add|remove|toggle|replace)\(\s*([^)]*)|\.className\s*\+?=(?!=)\s*([^;\n]*)|\b(?:add|toggle)Class\(\s*([^)]*)/g;
const kebab = (name) => name.replace(/^css(?=Float$)/, "").replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
/**
 * The properties that scripts set on an element they do not name, as `{ prop, at }`; `prop` is null when not known. A
 * custom property counts on every element, because it is inherited; of `--${name}`, `prop` is the start.
 */
function scriptStylesIn(text, rel) {
  const found = new Map();
  for (const m of text.matchAll(STYLE_SET_RE)) {
    const name = (m[1] || m[2] || m[3])?.replace(/["'`]$/, "");
    const prop = !name || name.startsWith("--") ? name || null : kebab(name);
    if (!prop?.startsWith("--") && STYLE_TARGET_BEFORE_RE.test(text.slice(Math.max(0, m.index - 200), m.index))) continue;
    if (prop && (DISCRETE_PROP_RE.test(prop) || UNTRANSITIONED_PROP_RE.test(prop))) continue;
    if (!found.has(prop)) found.set(prop, { prop, at: `${rel}:${offsetToLine(text, m.index)}` });
  }
  const anyClass = [...text.matchAll(ANY_CLASS_RE)].find((m) => !/["'`]/.test(m[1] ?? m[2] ?? m[3]));
  if (anyClass && !found.has(null)) found.set(null, { prop: null, at: `${rel}:${offsetToLine(text, anyClass.index)}` });
  return [...found.values()];
}

/**
 * What the files of the project show: their CSS rules by branch (`entries`), what those name (`index`), what the markup
 * says about an element (`elementOf`) and the classes that scripts switch (`toggled`). `planned`: the new text of the files
 * that this run changes, by real path.
 */
function readTargetCss(uiFiles, externalCssBlocks, maxFileBytes, target, planned = new Map()) {
  const textOf = (full, raw) => (planned.size > 0 && planned.get(canonPathSimple(full))) || raw;
  const blocks = planned.size === 0 ? [...externalCssBlocks] : externalCssBlocks.filter((b) => !planned.has(canonPathSimple(b.source)));
  const markup = [];
  const scriptStyles = [];
  const seen = new Set();
  let unread = null;
  // `$d: .1s, .4s` (Sass), `@d: .1s, .4s` (Less) and what a script or a style attribute gives to a custom property.
  const variables = [];
  const readCss = (css) => {
    blocks.push(...extractCssRuleBlocks(css));
    for (const m of css.matchAll(/(?<![\w-])([$@][\w-]+)\s*:([^;{}]*)/g)) variables.push([m[1], m[2]]);
  };
  const read = (full, raw, rel) => {
    seen.add(full);
    if (/\.(?:css|scss|pcss|postcss|less)$/i.test(full)) {
      readCss(blankCdo(maskCommentPositions(raw, { filePath: full, allowJsx: false, isCssOnly: true })));
      return;
    }
    const opts = markupFileOptions(full);
    let text = maskCommentPositions(raw, opts);
    if (STYLE_WRITER_RE.test(raw) || STYLE_LIB_RE.test(raw)) scriptStyles.push(...(TEST_FILE_RE.test(rel) ? [] : scriptStylesIn(text, rel)));
    if (/<style\b/i.test(raw)) {
      const chars = text.split("");
      for (const blk of extractRealStyleBlocks(text, null, opts)) {
        if (/\slang\s*=\s*["']?(?:sass|styl)/i.test(raw.slice(blk.openStart, blk.openEnd))) unread ??= `a <style> of ${rel} is not read`;
        readCss(blankCdo(cleanStyleBlockTextWithMapPreservingLines(blk.text, blk.isJsxStyle).text));
        maskRangePreservingLines(chars, blk.bodyStart, blk.bodyEnd);
      }
      text = chars.join("");
    }
    markup.push({ full, text, isOther: !MARKUP_EXT_RE.test(full) });
  };
  const incomplete = visitProjectTexts(target, (full, raw, rel) => {
    if (/\.(?:sass|styl|stylus)$/i.test(rel)) unread ??= `${rel} is not read`;
    if (!NO_SCRIPT_EXT_RE.test(rel) || /\.(?:css|scss|pcss|postcss|less)$/i.test(rel)) if (!TEST_FILE_RE.test(rel)) read(full, textOf(full, raw), rel);
  });
  unread ??= incomplete;
  for (const { full } of uiFiles) {
    try {
      if (seen.has(full) || (maxFileBytes > 0 && statSync(full).size > maxFileBytes)) continue;
      const raw = decodeSourceBytes(readFileSync(full));
      if (raw !== null) read(full, textOf(full, raw), full);
    } catch {
      // The scan reports a file that cannot be read.
    }
  }
  const entries = blocks.filter(isElementBlock).flatMap((block, order) => {
    const declared = memo(() => ({ ...declaredCssProps(block.body), ...(/^[a-z-]+:(?:\s|$)/i.test(block.selector) && { isOpaque: true }) }));
    return cssSubjectsOf(block).map((subject) => ({ ...subject, block, order, get declared() { return declared(); } }));
  });
  const index = new Set(entries.flatMap(allSimples));
  const toggled = new Set();
  const scripts = markup.map(({ full, text }) => (/\.(?:html?|vue|svelte|astro)$/i.test(full) ? [...text.matchAll(/<script\b[^>]*>([^]*?)<\/script/gi)].map((m) => m[1]).join("\n") : text));
  const scriptText = scripts.filter((t) => STYLE_WRITER_RE.test(t)).join("\n");
  const scriptNames = new Set([...scriptText.matchAll(/["'`#]([\w-]+)/g)].map((m) => m[1]));
  for (const m of scriptText.matchAll(/(?:(?<!\bdocument\s*\.\s*(?:body|documentElement)\s*\.\s*)\bclassList\s*\.\s*(?:add|remove|toggle|replace)|\b(?:add|remove|toggle)Class)\s*\(([^)]*)\)|\.className\s*\+?=\s*([^;\n]*)/g)) {
    for (const lit of (m[1] ?? m[2]).matchAll(/["'`]([^"'`]*)["'`]/g)) for (const c of classWords(lit[1])) toggled.add(`.${c}`);
  }
  const elements = new Map();
  // The classes and attributes that the markup shows on some element, and the classes in the strings of scripts.
  const shown = new Set();
  const inStrings = new Set();
  const newElement = (isSeen) => ({ fixed: new Set(), switched: new Set(), has: new Set(), style: new Set(), open: null, isSeen });
  const entry = (key) => elements.get(key) || elements.set(key, newElement(true)).get(key);
  // Also the classes of <html> and <body>, which are above every element.
  const switchable = new Set(toggled);
  for (const m of scriptText.matchAll(ANY_CLASS_RE)) for (const lit of (m[1] ?? m[2] ?? m[3]).matchAll(/["'`]([^"'`]*)["'`]/g)) for (const c of classWords(lit[1])) switchable.add(`.${c}`);
  const switchedUtilities = new Map();
  markup.forEach(({ full, text, isOther }, k) => {
    const isModule = cssModuleTest(text, index);
    let outside = /\.(?:html?|vue|svelte|astro)$/i.test(full) ? scripts[k] : text;
    for (const node of /<[a-z]/i.test(text) && !isOther ? elementsOf(text, full) : []) {
      if (node.inRawScript) continue;
      const el = elementClasses(node, isModule, scriptNames);
      for (const c of [...el.switched, ...el.named]) switchable.add(`.${c}`);
      for (const x of [...el.has, ...[...el.named].map((c) => `.${c}`)]) shown.add(x);
      // `hover:card` gives the class `@utility card` in a state only.
      for (const c of [...el.fixed, ...el.switched]) if (c.includes(":") && index.has(`.${c.slice(c.lastIndexOf(":") + 1)}`)) entry(`.${c.slice(c.lastIndexOf(":") + 1)}`).open ??= `the markup has ${c}`;
      for (const c of el.switched) if (!index.has(`.${c}`)) switchedUtilities.set(c, `${full.slice(full.lastIndexOf("/") + 1)}:${offsetToLine(text, node.start)}`);
      const ids = (node.attrs.find((a) => a.baseName === "id" && a.kind === "string")?.expr || "").trim();
      for (const key of [...[...el.fixed, ...el.switched, ...el.named].map((c) => `.${c}`).filter((c) => index.has(c)), node.tag, ...(ids ? [`#${ids}`] : [])]) {
        const known = entry(key);
        for (const c of el.fixed) known.fixed.add(c);
        for (const c of el.switched) known.switched.add(c);
        for (const x of el.has) known.has.add(x);
        for (const d of el.style) known.style.add(d);
        known.open ??= el.open;
      }
    }
    // A class name in a string of a script: a constant, `cva()`, `querySelector(".card")`.
    if (outside === text) {
      const chars = text.split("");
      for (const t of scanMarkupContexts(text, markupFileOptions(full))?.openTags || []) maskRangePreservingLines(chars, t.start, t.end);
      outside = chars.join("");
    }
    for (const m of outside.matchAll(/(["'])((?:\\.|(?!\1)[^\\\n])*)\1|`([^`]*)`/g)) {
      const str = m[2] ?? m[3];
      // A string with CSS (`createGlobalStyle`) names a class as `.card:hover{`.
      for (const w of str.includes("{") ? str.split(/[^\w.-]+|(?=\.)/) : str.split(/[\s,>+~]+/)) {
        const cls = w.startsWith(".") ? w : `.${w}`;
        if (w && index.has(cls)) inStrings.add(cls);
        if (w && index.has(cls) && !toggled.has(cls)) entry(cls).open ??= `a script uses the class ${cls}`;
      }
    }
  });
  const unseen = newElement(false);
  // A class that no markup shows is there only when something sets it: a library, a framework, a server.
  const isUnseen = (c) => c[0] === "." && shown.size > 0 && !shown.has(c) && !switchable.has(c);
  const isSwitched = (c) => switchable.has(c) || isUnseen(c);
  for (const e of entries) e.isState = isStateRule(e.text, e.block, isSwitched);
  /** The state rules by each property that they change; under null those that set something that is not written out. */
  const stateRules = memo(() => {
    const out = new Map();
    for (const e of entries) {
      if (!e.isState) continue;
      for (const p of new Set([...e.declared.props, ...(e.declared.isOpaque || mixinIn(e.block) ? [null] : [])])) {
        if (!out.has(p)) out.set(p, []);
        out.get(p).push(e);
      }
    }
    return out;
  });
  const byName = new Map();
  for (const e of entries) {
    const names = new Set(allSimples(e));
    // `.card--open` is also found under `.card`.
    for (const x of [...names]) if (x[0] === ".") for (const m of x.matchAll(/[\w](?=-|_(?!_))/g)) names.add(x.slice(0, m.index + 1));
    for (const x of names.size > 0 ? names : [""]) {
      if (!byName.has(x)) byName.set(x, []);
      byName.get(x).push(e);
    }
  }
  /** The rules that can match an element for sure: those that name something it has, in the order of the files. */
  const rulesNaming = (subject, el) => [...new Set(["", ...allSimples(subject), ...el.has].flatMap((x) => byName.get(x) || []))].sort((a, b) => a.order - b.order);
  const allScripts = memo(() => scripts.join("\n"));
  const patterns = new Map();
  const patternOf = (x) => {
    const [start, ...rest] = x.split(UNKNOWN_PART);
    const re = new RegExp(`^${start ? "" : "[.#]?"}${[start, ...rest].map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\w-]*")}$`);
    return { re, isPossible: ![...shown].some((c) => re.test(c)) || [...toggled, ...inStrings].some((c) => re.test(c)) };
  };
  /**
   * False when the markup proves that an element does not get the class, id or attribute `x`: another element has it there,
   * its name is not that of a state, and no script names it. A framework, a library or a server may set what nothing shows.
   */
  const canGet = (x, el) => {
    if (x[0] === "#" && !x.includes(UNKNOWN_PART)) return el.has.has("#");
    const isState = STATE_CLASS_RE.test(x.replaceAll(UNKNOWN_PART, "x"));
    if (x.includes(UNKNOWN_PART)) {
      if (isState || x[0] === "[" || !/\w/.test(x)) return true;
      if (!patterns.has(x)) patterns.set(x, patternOf(x));
      return patterns.get(x).isPossible || [...el.has].some((c) => patterns.get(x).re.test(c));
    }
    if (x[0] === ".") return isState || !shown.has(x) || toggled.has(x) || inStrings.has(x);
    const name = x.slice(1, -1);
    if (name === "open") return el.has.has("details") || el.has.has("dialog");
    const isNamed = () => new RegExp(`["'\`]${name}["'\`]|\\.${name}\\s*=(?!=)${name.startsWith("data-") ? "|\\bdataset\\b" : ""}`).test(allScripts());
    if (STATIC_ATTR_RE.test(name)) return isNamed();
    return !name.startsWith("data-") || !shown.has(x) || /state$/.test(name) || STATE_CLASS_RE.test(`.${name}`) || isNamed();
  };
  /** Whether `:host` can be the element: a custom element, and in a project that gives other tags a component, each one. */
  const anyHost = memo(() => /\bselector\s*:\s*["'`][^"'`]*\[|(?<!\bthis)\.attachShadow\(/.test(allScripts()));
  const canBeHost = (subject, el) => anyHost() || [...subject.simples, ...el.has].some((n) => /^[a-z]\w*-/.test(n));
  const customProps = memo(() => [
    ...entries.flatMap((e) => e.declared.custom.map(([name, value]) => ({ name, value, isState: e.isState }))),
    // `@theme` and `@property` too: a value at rest.
    ...blocks.filter((b) => !isElementBlock(b)).flatMap((b) => [...declaredCssProps(b.body).custom, ...(/^\s*@property\s/i.test(b.selector) ? [[b.selector.trim().split(/\s+/)[1], /initial-value\s*:([^;]*)/i.exec(b.body)?.[1] ?? ""]] : [])].map(([name, value]) => ({ name, value, isState: false }))),
  ]);
  /** The custom properties that a state gives a value, with those that are made from them, each with "is a color". */
  const changedVars = memo(() => {
    const out = new Map();
    const add = (name, value) => out.set(name, out.get(name) !== false && isColorValue(value));
    const custom = customProps();
    const byState = new Set(custom.filter((c) => c.isState).map((c) => c.name));
    for (const c of custom) if (byState.has(c.name)) add(c.name, c.value);
    // Without a value at rest, the whole declaration that uses it starts to apply.
    for (const name of byState) if (!custom.some((c) => c.name === name && !c.isState)) add(name, "");
    for (const { tok } of twStateTokens()) for (const m of tok.matchAll(/\[(--[\w-]+):([^\]]*)\]/g)) add(m[1], m[2]);
    for (let size = -1; size !== out.size; ) {
      size = out.size;
      for (const c of custom) if (!out.has(c.name) && [...c.value.matchAll(/--[\w-]+/g)].some((m) => out.has(m[0]))) add(c.name, c.value);
    }
    return out;
  });
  /** The variables with more than one value between commas (`--d: .2s, .3s`), also through another one. */
  const listVars = memo(() => {
    const all = [...customProps().map(({ name, value }) => [name, value]), ...variables];
    for (const { text } of markup) {
      // `style="--d: .1s, .4s"`, `[--d:.1s,.4s]`, `{ "--d": ".1s, .4s" }`.
      for (const m of text.matchAll(/(--[\w-]+)["'`]?\s*[:=]\s*["'`{]*([^"'`;\]}\n]*)/g)) all.push([m[1], m[2]]);
      // The theme of a `tailwind.config.js`.
      for (const m of text.matchAll(/\btransition(Duration|Delay|TimingFunction)["']?\s*:\s*\{([^{}]*)\}/g)) {
        const [theme, base] = { Duration: ["--transition-duration", "--default-transition-duration"], Delay: ["--transition-delay", ""], TimingFunction: ["--ease", "--default-transition-timing-function"] }[m[1]];
        for (const e of m[2].matchAll(/["']?([\w.-]+)["']?\s*:\s*(["'`])((?:(?!\2)[^])*)\2/g)) all.push([e[1] === "DEFAULT" ? base : `${theme}-${e[1]}`, e[3]]);
      }
    }
    const out = new Set();
    for (let size = -1; size !== out.size; ) {
      size = out.size;
      for (const [name, value] of all) if (isTimingList(value, out)) out.add(name);
    }
    return out;
  });
  /** The Tailwind classes of any element, also in a constant, that count in a state only. */
  const twStateTokens = memo(() => {
    const out = new Map(switchedUtilities);
    for (const { full, text } of markup) {
      for (const m of text.matchAll(/(?<=[\s"'`])(?:[\w@*-]+(?:\[[^\]\s]*\])?(?:\/[\w-]+)?:)+!?-?(?:[a-z][\w./%()-]*(?:\[[^\]\s]*\])?|\[[^\]\s]*\])(?=[\s"'`])/g)) {
        if (!out.has(m[0]) && isTwStateToken(m[0])) out.set(m[0], `${full.slice(full.lastIndexOf("/") + 1)}:${offsetToLine(text, m.index)}`);
      }
    }
    return [...out].map(([tok, at]) => ({ tok, at }));
  });
  return {
    index,
    unread,
    toggled,
    scriptNames,
    scriptStyles,
    canGet,
    canBeHost,
    isUnseen,
    changedVars,
    listVars,
    stateRules,
    rulesNaming,
    inheritedTwStates: memo(() => twStateTokens().flatMap((t) => (twInheritedProp(t.tok) ? [{ ...t, prop: twInheritedProp(t.tok) }] : []))),
    /** What the markup shows about the elements that the last compound of a selector names. */
    elementOf({ simples }) {
      const known = simples.map((x) => elements.get(x)).filter(Boolean);
      if (known.length === 0) return unseen;
      if (known.length === 1) return known[0];
      return {
        fixed: new Set(known.flatMap((x) => [...x.fixed])),
        switched: new Set(known.flatMap((x) => [...x.switched])),
        has: new Set(known.flatMap((x) => [...x.has])),
        style: new Set(known.flatMap((x) => [...x.style])),
        open: known.map((x) => x.open).find(Boolean) || null,
        isSeen: true,
      };
    },
  };
}

/**
 * True when the target defines `--focus` and every definition is an opaque color. An outline whose color is a shadow or
 * `210 50% 40%` is invalid and paints nothing, and the fallback of `var()` does not help, because the variable is set.
 */
function isFocusVarColor(uiFiles, externalCssBlocks, maxFileBytes) {
  const texts = externalCssBlocks.map((b) => b.body);
  for (const { full } of uiFiles) {
    try {
      if (maxFileBytes > 0 && statSync(full).size > maxFileBytes) return false;
      texts.push(decodeSourceBytes(readFileSync(full)) || "");
    } catch {
      return false;
    }
  }
  const all = texts.filter((t) => t.includes("--focus")).join("\n;");
  if (/["'`]--focus["'`]\s*[,\])]|["'`]--(?:\$\{|["']\s*\+)|--#\{/.test(all)) return false;
  const values = [...all.matchAll(/(?<![\w-])--focus["'`]?\s*:(?!:)\s*([^;{}\n]*)/g)].map((m) => m[1].replace(/!\s*important\s*$/i, "").trim());
  return values.length > 0 && values.every((v) => (parseCssColorToRgba(v, null)?.[3] ?? 0) === 1);
}

/** Appends the comments of `rawSlice` that `replacement` lost. */
const keepComments = (rawSlice, replacement) => [replacement, ...(rawSlice.match(/\/\*[^]*?\*\//g) || [])].join(" ");

const TW_NON_STATE_VARIANT_RE = /^(?:(?:max-|min-)?(?:sm|md|lg|xl|2xl|3xl)|(?:min|max)-\[.*|@.*|supports-.*|print|portrait|landscape|rtl|ltr|motion-(?:safe|reduce)|contrast-(?:more|less))$/i;
// Variants that style something else than the element: a pseudo-element or a descendant.
const TW_TARGET_VARIANT_RE = /^(?:before|after|placeholder|file|marker|selection|first-letter|first-line|backdrop|details-content|\*{1,2})$|^\[&(?:_|\s|>|\+|~|:?:(?:before|after))/i;
const TW_IGNORED_CORE_RE = /^(?:transition|duration|ease|delay|animate|cursor|pointer-events|select|will-change|underline|no-underline|outline-none|outline-hidden)(?:-|$)/;
const TW_COLOR_PREFIX_PROPS = { bg: "background-color", text: "color", border: "border-color", decoration: "text-decoration-color", fill: "fill", stroke: "stroke" };
// Values of those prefixes that are a size, a side, a style, an alignment or an image, not a color.
const TW_NON_COLOR_VALUE_RE =
  /^(?:\d.*|(?:x|y|t|r|b|l|s|e)(?:-.*)?|xs|sm|base|lg|\d?xl|left|center|right|justify|start|end|wrap|nowrap|balance|pretty|ellipsis|clip.*|solid|dashed|dotted|double|wavy|hidden|none|auto|cover|contain|fixed|local|scroll|top|bottom|(?:no-)?repeat.*|origin-.*|blend-.*|gradient-.*|linear-.*|radial.*|conic.*|spacing-.*|collapse|separate|from-font|opacity-.*)$/i;

/** The CSS property a Tailwind utility changes; "" when it does not matter to a transition, null when not known. */
function twCoreProp(core) {
  const c = core.replace(/^!|!$/g, "").replace(/^-/, "");
  if (TW_IGNORED_CORE_RE.test(c)) return "";
  const arb = /^\[([a-z-]+):/.exec(c);
  if (arb) return arb[1].startsWith("--") ? null : UNTRANSITIONED_PROP_RE.test(arb[1]) ? "" : arb[1];
  if (/^text-shadow(?:-|$)/.test(c)) return "text-shadow";
  if (/^bg-(?:size|position)-/.test(c)) return null;
  const colored = /^(bg|text|border|decoration|fill|stroke)-(.+)$/.exec(c);
  if (colored) {
    const isColor = /^[[(]/.test(colored[2]) ? /^[[(](?:color:|#|(?:rgb|hsl|hwb|lab|lch|oklab|oklch|color)a?\()/i.test(colored[2]) : !TW_NON_COLOR_VALUE_RE.test(colored[2]);
    return isColor ? TW_COLOR_PREFIX_PROPS[colored[1]] : null;
  }
  if (/^opacity-/.test(c)) return "opacity";
  if (/^(?:shadow|ring)(?:-|$)/.test(c)) return "box-shadow";
  const moved = /^(translate|scale|rotate|skew)-/.exec(c);
  if (moved) return moved[1] === "skew" ? "transform" : moved[1];
  if (/^(?:blur|brightness|contrast|grayscale|hue-rotate|invert|saturate|sepia|drop-shadow)(?:-|$)/.test(c)) return "filter";
  return /^backdrop-/.test(c) ? "backdrop-filter" : null;
}

/** The segments of a Tailwind class before its utility: `dark`, `hover` for `dark:hover:p-1`. */
const twVariantsOf = (tok) => {
  const parts = splitTwTokenParts(tok);
  return parts.variantCount > 0 ? splitTwColonSegmentsRaw(tok.slice(0, Math.max(0, parts.coreStart - 1))) : [];
};
const isTwStateToken = (tok) => twVariantsOf(tok).some((v) => !TW_NON_STATE_VARIANT_RE.test(v.seg) && !TW_TARGET_VARIANT_RE.test(v.seg));
/** The property of a Tailwind class that the elements inside take over, or "". A color is always animated. */
function twInheritedProp(tok) {
  const core = splitTwTokenParts(tok).core.replace(/^!|!$/g, "").replace(/^-/, "");
  const prop = /^(fill|stroke)-/.exec(core)?.[1] || /^\[([a-z-]+):/.exec(core)?.[1];
  if (prop) return INHERITED_PROP_RE.test(prop) ? prop : "";
  if (/^text-(?:xs|sm|base|lg|\d?xl|[[(](?:length:|\d|clamp|calc))/.test(core)) return "font-size";
  return /^(?:font-(?!sans$|serif$|mono$)|tracking-|leading-|indent-|text-shadow|visible$|invisible$)/.test(core) ? core : "";
}

/**
 * The properties that Tailwind classes change in a state of the element, as `{ props }`, or `{ reason }`. `fixed` are
 * the classes the element always has, of which only the state variants (`hover:`) count; `switched` those that a
 * condition turns on, so each of them counts. Only classes with the target of `transitionToken` (`before:`) count.
 */
function twStateProps(transitionToken, fixed, switched) {
  const props = new Set();
  const targetOf = (tok) => twVariantsOf(tok).flatMap((v) => (TW_TARGET_VARIANT_RE.test(v.seg) ? [v.seg] : [])).join(":");
  const target = targetOf(transitionToken);
  for (const tok of [...fixed.filter(isTwStateToken), ...switched]) {
    if (targetOf(tok) !== target) continue;
    const prop = twCoreProp(splitTwTokenParts(tok).core);
    if (prop === null) return { reason: `${tok} may change what the transition animates` };
    if (prop) props.add(prop);
  }
  return { props };
}

/** The Tailwind utility that animates what the states change, as `{ utility }`, or `{ reason }`. `cssProps`: from CSS rules. */
function twTransitionUtility(transitionToken, fixed, switched = [], cssProps = []) {
  const { props, reason } = twStateProps(transitionToken, fixed, switched);
  if (reason) return { reason: `${reason}; replace transition-all by hand` };
  for (const p of cssProps) props.add(p);
  if (props.size === 0) return { reason: "no state variant (hover:, data-[state]: ...) shows what the transition animates; replace transition-all by hand" };
  const other = [...props].find((p) => !TW_DEFAULT_PROPS.has(p));
  return other ? { reason: `a state changes ${other}, which the transition utility does not animate; list the properties by hand` } : { utility: "transition" };
}

// Whether `100%` can replace `100vw` depends on every ancestor of the box (a flex row, a track, an element that is
// moved or takes its width from its content), and those can be in other files. So this rule is listed, never edited.
const VW_ADVICE = "dsaf fix does not edit 100vw, because the right width depends on the ancestors of the box: use width: 100% (w-full) where the box fills its parent; keep a full-bleed box or a slide and set overflow-x: clip on the page";

function isSimpleFocusSelector(rawSel) {
  const sel = stripHoverGuard(rawSel || "");
  if (!sel || sel.includes("{") || sel.includes("}") || sel.includes("#{") || sel.startsWith("@")) return false;
  if (/["']/.test(sel)) return false;
  if (/&|::|(?<!\\):(?:before|after|first-line|first-letter)\b/i.test(sel)) return false;
  if (/(?<!\\):focus-within\b/i.test(sel)) return false;
  const withoutFocusNot = sel.replace(/(?<!\\)(?::focus(?:-within)?)?:not\(\s*:focus(?:-visible|-within)?\s*\)/gi, ":focus");
  if (/(?<!\\):(?:is|where|not|has)\(/i.test(withoutFocusNot)) return false;
  return true;
}

function isDirectFocusVisibleBranch(sel) {
  const noNot = stripNotPseudo(sel);
  return /(?<!\\):focus-visible(?![a-z-])/i.test(noNot) || DATA_FOCUS_ATTR_RE.test(noNot);
}

function findCssDeclEnd(body, startIdx) {
  let q = null;
  let p = 0;
  for (let i = startIdx; i < body.length; i++) {
    const ch = body[i];
    if (q) {
      if (ch === "\\" && i + 1 < body.length) {
        i++;
        continue;
      }
      if (ch === q || ch === "\n") q = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
    } else if (ch === "(") {
      p++;
    } else if (ch === ")") {
      p = Math.max(0, p - 1);
    } else if (ch === ";" && p === 0) {
      return i + 1;
    }
  }
  return -1;
}

function normFocusBaseKey(sel) {
  return normalizeCssSelectorCase(
    String(sel || "").replace(/(?<!\\):focus(?:-visible|-within)?(?![a-z-])/gi, "")
  );
}

function focusCondCovers(otherBlk, targetBlk) {
  if (otherBlk?.inStartingStyle && !targetBlk?.inStartingStyle) return false;
  const reqConds = Array.isArray(otherBlk?.conditions) ? otherBlk.conditions : [];
  if (reqConds.length === 0) return true;
  const targetConds = new Set(Array.isArray(targetBlk?.conditions) ? targetBlk.conditions : []);
  return reqConds.every((c) => targetConds.has(c));
}

function hasAnyImportantOutlineRemoval(body) {
  return findOutlineRemovals(body).some((om) => om.isImportant) || findAtApplyOutlineRemovals(body).some((om) => om.isImportant);
}

function createFocusReplacementState(sharedEdits = null, readOnlyParentState = null) {
  return {
    directPatchedFvBody: new Map(),
    directPatchedCoveredLines: new Map(),
    directPatchedEdit: new Map(),
    scheduledFvEntries: [],
    scheduledByTarget: new Map(),
    sharedEdits: Array.isArray(sharedEdits) ? sharedEdits : null,
    readOnlyParentState: readOnlyParentState || null,
    preScanned: false,
  };
}

function getFocusSafetyMemo(focusState, isSelectorSafeForOutlineNone) {
  let memo;
  if (focusState && focusState._safetyMemoChecker === isSelectorSafeForOutlineNone && focusState._safetyMemo instanceof Map) {
    memo = focusState._safetyMemo;
  } else {
    memo = new Map();
    if (focusState) {
      focusState._safetyMemoChecker = isSelectorSafeForOutlineNone;
      focusState._safetyMemo = memo;
    }
  }
  const getEntry = (blk) => {
    let entry = memo.get(blk);
    if (!entry) {
      entry = {};
      memo.set(blk, entry);
    }
    return entry;
  };
  const getBorderSuppression = (sel, blk) => {
    if (!isSelectorSafeForOutlineNone.getBorderSuppression) return {};
    if (!blk) return isSelectorSafeForOutlineNone.getBorderSuppression(sel, blk);
    const selKey = sel || "";
    const entry = getEntry(blk);
    if (!entry.hasSupp || entry.suppSel !== selKey) {
      entry.suppSel = selKey;
      entry.supp = isSelectorSafeForOutlineNone.getBorderSuppression(sel, blk);
      entry.hasSupp = true;
    }
    return entry.supp;
  };
  const isSafe = (sel, blk) => {
    if (!blk) return isSelectorSafeForOutlineNone(sel, blk);
    const selKey = sel || "";
    const entry = getEntry(blk);
    if (!entry.hasSafe || entry.safeSel !== selKey) {
      entry.safeSel = selKey;
      entry.safe = isSelectorSafeForOutlineNone(sel, blk);
      entry.hasSafe = true;
    }
    return entry.safe;
  };
  return { getBorderSuppression, isSafe };
}

function mapSliceRangeToRaw(sliceMeta, relStart, relEnd) {
  const baseOffset = Number(sliceMeta?.baseOffset || 0);
  const rawStarts = sliceMeta?.rawStarts || null;
  const rawEnds = sliceMeta?.rawEnds || null;
  if (!rawStarts || !rawEnds) return [baseOffset + relStart, baseOffset + relEnd];
  const mapPoint = (pt, preferEnd = false) => {
    if (pt <= 0) return pt;
    if (pt >= rawStarts.length) {
      for (let i = rawStarts.length - 1; i >= 0; i--) {
        if (rawEnds[i] != null) return rawEnds[i] + (pt - (i + 1));
      }
      return pt;
    }
    if (!preferEnd) {
      if (rawStarts[pt] != null) return rawStarts[pt];
      for (let i = pt - 1; i >= 0; i--) {
        if (rawEnds[i] != null) return rawEnds[i] + (pt - (i + 1));
      }
      for (let i = pt + 1; i < rawStarts.length; i++) {
        if (rawStarts[i] != null) return rawStarts[i];
      }
      return pt;
    }
    if (rawEnds[pt - 1] != null) return rawEnds[pt - 1];
    for (let i = pt - 2; i >= 0; i--) {
      if (rawEnds[i] != null) return rawEnds[i] + (pt - (i + 1));
    }
    if (rawStarts[pt] != null) return rawStarts[pt];
    return pt;
  };
  const rStart = mapPoint(relStart, false);
  const rEnd = relEnd <= relStart ? rStart : mapPoint(relEnd, true);
  return [baseOffset + rStart, baseOffset + Math.max(rStart, rEnd)];
}

function hasJsxSelectorDynamicInterp(raw, baseOffset, blk, leadingWs = 0, jsStringSpans = [], sliceMeta = null) {
  const localMeta = sliceMeta ? { ...sliceMeta, baseOffset: 0 } : null;
  const [selLocalStart, bodyEndLocal] = localMeta
    ? mapSliceRangeToRaw(localMeta, blk.selectorStart + leadingWs, blk.bodyEnd)
    : [blk.selectorStart + leadingWs, blk.bodyEnd];
  if (Array.isArray(jsStringSpans) && jsStringSpans.some(([s0, e0]) => selLocalStart >= s0 && bodyEndLocal <= e0)) {
    return false;
  }
  const spanStart = blk.selectorStart;
  const spanEnd = blk.bodyStart - 1;
  if (spanEnd <= spanStart) return false;
  const [rawSpanStart, rawSpanEnd] = mapSliceRangeToRaw(sliceMeta || { baseOffset }, spanStart, spanEnd);
  const relRawSpanStart = rawSpanStart - baseOffset;
  const chars = raw.slice(rawSpanStart, rawSpanEnd).split("");
  if (Array.isArray(jsStringSpans) && jsStringSpans.length > 0) {
    for (const [s0, e0] of jsStringSpans) {
      const qStart = Math.max(0, s0 - 1 - relRawSpanStart);
      const qEnd = Math.min(chars.length, e0 + 1 - relRawSpanStart);
      if (qEnd > qStart) maskRangePreservingLines(chars, qStart, qEnd);
    }
  }
  return /\$\{/.test(stripCssCommentsInTemplatePreservingLines(chars.join("")));
}

function preScanDirectPatchedFvBlocks({
  sliceText,
  raw,
  baseOffset,
  activeOutlineLines,
  cleanComments,
  blocks,
  allCandidateBlocks,
  isSelectorSafeForOutlineNone,
  isJsxStyle = false,
  jsStringSpans = [],
  sliceMeta = null,
  directPatchedFvBody,
  focusState = null,
  hasAnyBgDeclInBlocks = blocks.some((b) => /background/i.test(b.body || "")),
}) {
  const effMeta = sliceMeta || { baseOffset, rawStarts: null, rawEnds: null };
  const { getBorderSuppression, isSafe } = getFocusSafetyMemo(focusState, isSelectorSafeForOutlineNone);
  for (const preBlk of blocks) {
    if (preBlk.inKeyframes) continue;
    const preMatches = findOutlineRemovals(preBlk.body);
    if (preMatches.length === 0) continue;
    const preLines = preMatches.map((m) =>
      offsetToLine(
        cleanComments,
        mapSliceRangeToRaw(effMeta, preBlk.bodyStart + m.index, preBlk.bodyStart + m.index + (m.matchText?.length || 0))[0]
      )
    );
    if (!preLines.some((ln) => activeOutlineLines.has(ln))) continue;
    const preEffSel = preBlk.resolvedSelector || preBlk.selector || "";
    const preResBrs = splitTopLevelCommas(preEffSel).map((rb) => rb.trim()).filter(Boolean);
    if (preResBrs.length === 0 || !preResBrs.every(isDirectFocusVisibleBranch)) continue;
    const preSpan = sliceText.slice(preBlk.selectorStart, preBlk.bodyStart - 1);
    const preLeadingWs = preSpan.length - preSpan.trimStart().length;
    const preTrailingWs = preSpan.length - preSpan.trimEnd().length;
    const [preSelStart, preSelEnd] = mapSliceRangeToRaw(effMeta, preBlk.selectorStart + preLeadingWs, preBlk.bodyStart - 1 - preTrailingWs);
    const preRawSel = raw.slice(preSelStart, preSelEnd);
    if (/\/\*|\/\//.test(preRawSel)) continue;
    if (isJsxStyle && (/\\["']/.test(preRawSel) || hasJsxSelectorDynamicInterp(raw, baseOffset, preBlk, preLeadingWs, jsStringSpans, effMeta))) continue;
    const preRawBrs = splitTopLevelCommas(preSpan.trim()).map((rb) => rb.trim()).filter(Boolean);
    if (preRawBrs.length === 0 || preRawBrs.some((b) => !isSimpleFocusSelector(b))) continue;
    const preSupp = getBorderSuppression(preEffSel, preBlk);
    if (
      hasVisibleFocusIndicator(preBlk.body, preEffSel, preSupp) ||
      (hasAnyBgDeclInBlocks && hasFocusBackgroundIndicator(preBlk.body, preEffSel, blocks, preBlk)) ||
      isSafe(preEffSel, preBlk)
    ) {
      continue;
    }
    const hasDynOutline =
      isJsxStyle &&
      preMatches.some((om) => {
        const dEnd = findCssDeclEnd(preBlk.body, om.index);
        const relEnd =
          dEnd !== -1
            ? preBlk.bodyStart + dEnd
            : preBlk.bodyStart + om.index + om.matchText.length + preBlk.body.slice(om.index + om.matchText.length).trimEnd().length;
        const [mAbs, rEnd] = mapSliceRangeToRaw(effMeta, preBlk.bodyStart + om.index, relEnd);
        return /\$\{/.test(raw.slice(mAbs, rEnd));
      });
    if (hasDynOutline) continue;
    const preResBases = new Set(
      preResBrs
        .flatMap((b) =>
          DATA_FOCUS_ATTR_RE.test(stripNotPseudo(b))
            ? [normFocusBaseKey(b), normFocusBaseKey(b.replace(DATA_FOCUS_ATTR_GLOBAL_RE, ""))]
            : [normFocusBaseKey(b)]
        )
        .filter(Boolean)
    );
    const needsImp =
      preMatches.some((om) => om.isImportant) ||
      allCandidateBlocks.some((other) => {
        if (other === preBlk || !focusCondCovers(other, preBlk)) return false;
        if (!hasAnyImportantOutlineRemoval(other.body)) return false;
        return splitTopLevelCommas(other.resolvedSelector || other.selector || "").some(
          (ob) => !/(?<!\\):not\(\s*:focus(?:-visible|-within)?\s*\)/i.test(ob) && preResBases.has(normFocusBaseKey(ob))
        );
      });
    directPatchedFvBody.set(
      preBlk,
      needsImp
        ? "outline: 2px solid var(--focus, currentColor) !important; outline-offset: 2px;"
        : "outline: 2px solid var(--focus, currentColor); outline-offset: 2px;"
    );
  }
}

function extractFocusOverrideBranchInfo(selStr, stripFocusWrappers, normBaseKeyWithWrappers) {
  let hasWildcard = false;
  const bases = new Set();
  const atoms = new Set();
  for (const br of splitTopLevelCommas(stripHoverGuard(selStr))) {
    const unwrapped = stripFocusWrappers(br, true);
    const base = normBaseKeyWithWrappers(br, true);
    const noFocusNot = unwrapped.replace(/(?<!\\):not\(\s*:focus(?:-visible|-within)?\s*\)/gi, "");
    if (!base || base === "*" || /(?<!\\):(?:is|where|not|has|matches|any)\(/i.test(noFocusNot) || /(?<!\\)::/i.test(br)) {
      hasWildcard = true;
      continue;
    }
    bases.add(base);
    const subj = extractSubjectSelector(base).trim();
    const s = normalizeCssSelectorCase(
      String(subj || "").replace(/(?<!\\):focus(?:-visible|-within)?(?![a-zA-Z0-9_-])/gi, "")
    );
    if (!s || s === "*") {
      hasWildcard = true;
      continue;
    }
    let i = 0;
    let parsedAtoms = 0;
    let ok = true;
    while (i < s.length) {
      const ch = s[i];
      if (ch === "*") {
        ok = false;
        break;
      }
      if (ch === "[") {
        let q = null;
        let k = i + 1;
        while (k < s.length) {
          const bc = s[k];
          if (q) {
            if (bc === "\\" && k + 1 < s.length) k++;
            else if (bc === q) q = null;
          } else if (bc === '"' || bc === "'") q = bc;
          else if (bc === "]") {
            k++;
            break;
          }
          k++;
        }
        atoms.add(s.slice(i, k).replace(/\s+/g, " "));
        parsedAtoms++;
        i = k;
        continue;
      }
      if (ch === "." || ch === "#") {
        const m = /^[.#](?:\\.|[a-z0-9_-])+/i.exec(s.slice(i));
        if (!m) {
          ok = false;
          break;
        }
        atoms.add(m[0]);
        parsedAtoms++;
        i += m[0].length;
        continue;
      }
      if (ch === ":") {
        if (s[i + 1] === ":") {
          ok = false;
          break;
        }
        const m = /^:[a-z0-9_-]+(?:\([^)]*\))?/i.exec(s.slice(i));
        if (!m || /^:(?:is|where|not|has|matches|any)\(/i.test(m[0])) {
          ok = false;
          break;
        }
        atoms.add(m[0]);
        parsedAtoms++;
        i += m[0].length;
        continue;
      }
      if (i === 0) {
        const m = /^[a-z][a-z0-9_|-]*/i.exec(s);
        if (!m) {
          ok = false;
          break;
        }
        atoms.add(m[0]);
        parsedAtoms++;
        i += m[0].length;
        continue;
      }
      ok = false;
      break;
    }
    if (!ok || parsedAtoms === 0) hasWildcard = true;
  }
  return { hasWildcard, bases, atoms };
}

function buildFocusReplacementEdits(sliceText, raw, baseOffset, activeOutlineLines, cleanComments, externalCssBlocks = [], opts = {}) {
  const edits = [];
  const skipped = [];
  const blocks = Array.isArray(opts.blocks) ? opts.blocks : extractCssRuleBlocks(sliceText);
  const docCandidateBlocks = Array.isArray(opts.docBlocks) ? opts.docBlocks : blocks;
  const extBlocksArr = Array.isArray(externalCssBlocks) ? externalCssBlocks : [];
  const allCandidateBlocks = extBlocksArr.length > 0 ? [...new Set([...docCandidateBlocks, ...extBlocksArr])] : docCandidateBlocks;
  const isSelectorSafeForOutlineNone = typeof opts.checker === "function" ? opts.checker : createFocusSafetyChecker(blocks, externalCssBlocks);
  const getBlockOrder = (b) => (typeof b?.docBodyStart === "number" ? b.docBodyStart : typeof b?.bodyStart === "number" ? b.bodyStart : null);
  const normBaseKey = normFocusBaseKey;
  const condCovers = focusCondCovers;
  const externalBlockSet = new Set(extBlocksArr);
  const focusState = opts.focusState || createFocusReplacementState();
  const { directPatchedFvBody, directPatchedCoveredLines, directPatchedEdit, scheduledFvEntries } = focusState;
  const scheduledByTarget = focusState.scheduledByTarget instanceof Map ? focusState.scheduledByTarget : (focusState.scheduledByTarget = new Map());
  const addScheduledEntryTargets = (entry) => {
    for (const tn of entry.normTargets) {
      let arr = scheduledByTarget.get(tn);
      if (!arr) scheduledByTarget.set(tn, [entry]);
      else if (!arr.includes(entry)) arr.push(entry);
    }
  };
  const removeScheduledEntryTargets = (entry) => {
    for (const tn of entry.normTargets) {
      const arr = scheduledByTarget.get(tn);
      if (!arr) continue;
      const idx = arr.indexOf(entry);
      if (idx !== -1) arr.splice(idx, 1);
      if (arr.length === 0) scheduledByTarget.delete(tn);
    }
  };
  const parentFocusState = focusState.readOnlyParentState || null;
  const sharedEdits = Array.isArray(focusState.sharedEdits) ? focusState.sharedEdits : null;
  const hasDirectPatched = (b) => directPatchedFvBody.has(b) || Boolean(parentFocusState?.directPatchedFvBody.has(b));
  const getDirectPatchedBody = (b) => directPatchedFvBody.get(b) ?? parentFocusState?.directPatchedFvBody.get(b);
  const recordDirectCoveredLine = (targetBlk, ln) => {
    const owner = directPatchedFvBody.has(targetBlk)
      ? focusState
      : parentFocusState?.directPatchedFvBody.has(targetBlk)
      ? parentFocusState
      : focusState;
    if (owner.directPatchedEdit.has(targetBlk)) {
      const ed = owner.directPatchedEdit.get(targetBlk);
      if (!Array.isArray(ed.coveredLines)) ed.coveredLines = [ed.line];
      ed.coveredLines.push(ln);
      ed.findingCount = ed.coveredLines.length;
    } else {
      if (!owner.directPatchedCoveredLines.has(targetBlk)) owner.directPatchedCoveredLines.set(targetBlk, []);
      owner.directPatchedCoveredLines.get(targetBlk).push(ln);
    }
  };
  const sliceMeta = opts.sliceMeta || { baseOffset, rawStarts: null, rawEnds: null };
  const hasAnyBgDeclInBlocks =
    typeof opts.hasAnyBgDeclInBlocks === "boolean"
      ? opts.hasAnyBgDeclInBlocks
      : blocks.some((b) => /background/i.test(b.body || ""));
  const { getBorderSuppression: getCachedBorderSuppression, isSafe: isCachedSafeForOutlineNone } = getFocusSafetyMemo(
    focusState,
    isSelectorSafeForOutlineNone
  );
  if (!focusState.preScanned) {
    preScanDirectPatchedFvBlocks({
      sliceText,
      raw,
      baseOffset,
      activeOutlineLines,
      cleanComments,
      blocks,
      allCandidateBlocks,
      isSelectorSafeForOutlineNone,
      isJsxStyle: Boolean(opts.isJsxStyle),
      jsStringSpans: opts.jsStringSpans || [],
      sliceMeta,
      directPatchedFvBody,
      focusState,
      hasAnyBgDeclInBlocks,
    });
  }

  const normSel = (s) => normalizeCssSelectorCase(s);
  const collapseFocusFv = (s) =>
    normSel(s)
      .replace(/(?<!\\):focus(?=:focus-visible(?![a-z-]))/gi, "")
      .replace(/((?<!\\):focus-visible):focus(?![a-z-])/gi, "$1");
  const candidateBlocksByCollapsedSel = new Map();
  for (const other of allCandidateBlocks) {
    for (const os of splitTopLevelCommas(other.resolvedSelector || other.selector || "")) {
      const key = collapseFocusFv(os.trim());
      if (!key) continue;
      let arr = candidateBlocksByCollapsedSel.get(key);
      if (!arr) candidateBlocksByCollapsedSel.set(key, [other]);
      else if (arr[arr.length - 1] !== other) arr.push(other);
    }
  }
  const hasFocusOutsideNot = (sel) => /(?<!\\):focus(?![a-z-])/i.test(stripNotPseudo(sel));
  const countFocusOutsideNot = (sel) => (stripNotPseudo(sel).match(/(?<!\\):focus(?![a-z-])/gi) || []).length;
  const splitSelectorCompounds = (sel) => {
    const comps = [];
    let p = 0, b = 0, q = null, start = 0;
    const str = String(sel || "").trim();
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (q) {
        if (ch === "\\" && i + 1 < str.length) { i++; continue; }
        if (ch === q) q = null;
        continue;
      }
      if (ch === '"' || ch === "'") q = ch;
      else if (ch === "(") p++;
      else if (ch === ")") p = Math.max(0, p - 1);
      else if (ch === "[") b++;
      else if (ch === "]") b = Math.max(0, b - 1);
      else if (p === 0 && b === 0 && /[\s>+~]/.test(ch)) {
        const seg = str.slice(start, i).trim();
        if (seg) comps.push(seg);
        while (i + 1 < str.length && /[\s>+~]/.test(str[i + 1])) i++;
        start = i + 1;
      }
    }
    const tail = str.slice(start).trim();
    if (tail) comps.push(tail);
    return comps;
  };
  const isGuardedFocusBranch = (br) => {
    if (/(?<!\\):focus-visible(?![a-z-])/i.test(stripNotPseudo(br))) return false;
    const comps = splitSelectorCompounds(br);
    const focusComps = comps.filter((c) => hasFocusOutsideNot(c));
    if (focusComps.length === 0) return /(?<!\\):not\(\s*:focus(?:-visible|-within)?\s*\)/i.test(extractSubjectSelector(br));
    return focusComps.every((c) => /(?<!\\):not\(\s*:focus(?:-visible|-within)?\s*\)/i.test(c));
  };
  const stripFocusWrappers = (sel, includeWhere = false) =>
    String(sel || "").replace(
      includeWhere ? /(?<!\\):(?:is|where)\(\s*([^()]*?)\s*\)/gi : /(?<!\\):is\(\s*([^()]*?)\s*\)/gi,
      (full, inner) => {
        const parts = splitTopLevelCommas(inner).map((p) => p.trim()).filter(Boolean);
        if (parts.length > 0 && parts.some((p) => /(?<!\\):focus(?:-visible|-within)?(?![a-z-])/i.test(p))) {
          return "";
        }
        return full;
      }
    );
  const normBaseKeyWithWrappers = (sel, includeWhere = false) => normBaseKey(stripFocusWrappers(sel, includeWhere));
  const conditionsCover = condCovers;
  const compareCascadeLayerOrder =
    typeof isSelectorSafeForOutlineNone.compareLayerOrder === "function"
      ? isSelectorSafeForOutlineNone.compareLayerOrder
      : createCascadeLayerComparator([
          ...(Array.isArray(externalCssBlocks) ? externalCssBlocks : []),
          ...allCandidateBlocks,
        ]);
  const computeScopedSpec =
    typeof isSelectorSafeForOutlineNone.computeScopedSpecificity === "function"
      ? isSelectorSafeForOutlineNone.computeScopedSpecificity
      : null;
  const cmpSpec =
    typeof isSelectorSafeForOutlineNone.compareSpecificity === "function"
      ? isSelectorSafeForOutlineNone.compareSpecificity
      : null;
  const sliceBlkSet = new Set(blocks);
  const unfixedAtApplySet = opts.unfixedAtApplyBlocks instanceof Set ? opts.unfixedAtApplyBlocks : null;
  const blockSliceMeta = opts.blockSliceMeta instanceof Map ? opts.blockSliceMeta : null;
  const isBlockUnfixableOutlineRemoval = (other) => {
    if (!other || other.inKeyframes || hasDirectPatched(other)) return false;
    const oRem = findOutlineRemovals(other.body);
    const oApp = findAtApplyOutlineRemovals(other.body);
    if (oRem.length === 0 && oApp.length === 0) return false;
    const oEff = other.resolvedSelector || other.selector || "";
    const oSupp = getCachedBorderSuppression(oEff, other);
    if (hasVisibleFocusIndicator(other.body, oEff, oSupp) || isCachedSafeForOutlineNone(oEff, other)) return false;
    if (externalBlockSet.has(other)) return true;
    if (unfixedAtApplySet?.has(other)) return true;
    if (oRem.length === 0 && oApp.length > 0) {
      return oApp.some((o) => o.isImportant) || !sliceBlkSet.has(other);
    }
    const oMeta = sliceBlkSet.has(other) ? sliceMeta : blockSliceMeta?.get(other) || null;
    const oRawBrs = splitTopLevelCommas(
      oMeta ? oMeta.sliceText.slice(other.selectorStart, other.bodyStart - 1).trim() : String(other.selector || "").trim()
    )
      .map((rb) => rb.trim())
      .filter(Boolean);
    if (oRawBrs.length === 0 || oRawBrs.some((b) => !isSimpleFocusSelector(b))) return true;
    if (!oMeta) return oRem.some((o) => o.isImportant);
    const [oBodyStartAbs, oBodyEndAbs] = mapSliceRangeToRaw(oMeta, other.bodyStart, other.bodyEnd);
    const oCleanSpan = oMeta.sliceText.slice(other.selectorStart, other.bodyStart - 1);
    const oLead = oCleanSpan.length - oCleanSpan.trimStart().length;
    const oTrail = oCleanSpan.length - oCleanSpan.trimEnd().length;
    const [oRawSelStart, oRawSelEnd] = mapSliceRangeToRaw(oMeta, other.selectorStart + oLead, other.bodyStart - 1 - oTrail);
    const oRawSel = raw.slice(oRawSelStart, oRawSelEnd);
    if (/\/\*|\/\//.test(oRawSel)) return true;
    if (
      oMeta.isJsxStyle &&
      (hasJsxSelectorDynamicInterp(raw, oMeta.baseOffset, other, oLead, oMeta.jsStringSpans, oMeta) || /\\["']/.test(oRawSel))
    ) {
      return true;
    }
    const oResBrs = splitTopLevelCommas(oEff).map((rb) => rb.trim()).filter(Boolean);
    if (oResBrs.length > 0 && oResBrs.every(isDirectFocusVisibleBranch)) {
      // Fixable direct :focus-visible rules are already recorded in directPatchedFvBody
      // by preScanDirectPatchedFvBlocks (and return false above via hasDirectPatched(other)).
      return true;
    }
    const oSumRes = oResBrs.reduce((acc, rb) => acc + countFocusOutsideNot(rb), 0);
    const oSumRaw = oRawBrs.reduce((acc, rb) => acc + countFocusOutsideNot(rb), 0);
    if (
      Boolean(other.resolvedSelector && other.resolvedSelector !== other.selector) &&
      oResBrs.length > 0 &&
      oSumRes * oRawBrs.length > oSumRaw * oResBrs.length
    ) {
      return true;
    }
    if (oRawBrs.some((br) => /(?<!\\):focus-visible(?![a-z-])/i.test(stripNotPseudo(br))) || oRawBrs.every(isGuardedFocusBranch)) {
      return true;
    }
    const oBodyChars = other.body.split("");
    for (const om of oRem) {
      const dEnd = findCssDeclEnd(other.body, om.index);
      const stop = dEnd !== -1 ? dEnd : other.body.length;
      for (let k = om.index; k < stop; k++) {
        if (oBodyChars[k] !== "\n") oBodyChars[k] = " ";
      }
    }
    const oHasDyn = oMeta.isJsxStyle && /\$\{/.test(raw.slice(oBodyStartAbs, oBodyEndAbs));
    const oHasOther =
      oBodyChars.join("").trim().length > 0 || (typeof other.fullBody === "string" && other.fullBody !== other.body) || oHasDyn;
    if ((oRem.some((o) => o.isImportant) || oApp.some((o) => o.isImportant)) && (oHasOther || oRawBrs.some((b) => !hasFocusOutsideNot(b)))) {
      return true;
    }
    return false;
  };
  const isBlockPersistentOutlineOverride = (other) => {
    if (!other || other.inKeyframes || hasDirectPatched(other)) return false;
    const oRem = findOutlineRemovals(other.body);
    const oApp = findAtApplyOutlineRemovals(other.body);
    if (oRem.length === 0 && oApp.length === 0) return false;
    const oEff = other.resolvedSelector || other.selector || "";
    const oSupp = getCachedBorderSuppression(oEff, other);
    if (hasVisibleFocusIndicator(other.body, oEff, oSupp) || isCachedSafeForOutlineNone(oEff, other)) {
      return true;
    }
    // `.btn:focus { outline: 0; background: #eee }` is not reported, so its outline removal stays and wins over an added rule.
    if (/background/i.test(other.body) && hasFocusBackgroundIndicator(other.body, oEff, sliceBlkSet.has(other) ? blocks : allCandidateBlocks, other)) return true;
    return isBlockUnfixableOutlineRemoval(other);
  };
  const persistentOverrideCache =
    focusState._persistentOverrideChecker === isSelectorSafeForOutlineNone && focusState._persistentOverrideCache instanceof Map
      ? focusState._persistentOverrideCache
      : new Map();
  focusState._persistentOverrideChecker = isSelectorSafeForOutlineNone;
  focusState._persistentOverrideCache = persistentOverrideCache;
  const persistentOverrideCandidates = [];
  const importantOutlineRemovalBlocks = [];
  for (const other of allCandidateBlocks) {
    if (!hasDirectPatched(other) && hasAnyImportantOutlineRemoval(other.body)) {
      importantOutlineRemovalBlocks.push(other);
    }
    if (hasDirectPatched(other)) continue;
    const isUnfixedAtApply = Boolean(unfixedAtApplySet?.has(other));
    const inSlice = sliceBlkSet.has(other);
    let cached = persistentOverrideCache.get(other);
    if (
      !cached ||
      (isUnfixedAtApply && !cached.wasUnfixedAtApply) ||
      (cached.hasAtApplyOnly && cached.inSlice !== inSlice)
    ) {
      const oRem = findOutlineRemovals(other.body);
      const oApp = findAtApplyOutlineRemovals(other.body);
      cached = {
        val: isBlockPersistentOutlineOverride(other),
        wasUnfixedAtApply: isUnfixedAtApply,
        hasAtApplyOnly: oRem.length === 0 && oApp.length > 0,
        inSlice,
      };
      persistentOverrideCache.set(other, cached);
    }
    if (cached.val) persistentOverrideCandidates.push(other);
  }
  const EMPTY_PERSISTENT_SET = new Set();
  const persistentOverrideIndex = (() => {
    if (persistentOverrideCandidates.length === 0) return null;
    const wildcards = [];
    const byBase = new Map();
    const byAtom = new Map();
    const pushMap = (map, key, blkItem) => {
      let arr = map.get(key);
      if (!arr) {
        arr = [blkItem];
        map.set(key, arr);
      } else if (arr[arr.length - 1] !== blkItem) {
        arr.push(blkItem);
      }
    };
    for (const other of persistentOverrideCandidates) {
      const oSel = other.resolvedSelector || other.selector || "";
      const info = extractFocusOverrideBranchInfo(oSel, stripFocusWrappers, normBaseKeyWithWrappers);
      if (info.hasWildcard) wildcards.push(other);
      for (const bKey of info.bases) pushMap(byBase, bKey, other);
      for (const atom of info.atoms) pushMap(byAtom, atom, other);
    }
    return { wildcards, byBase, byAtom };
  })();

  for (const blk of blocks) {
    if (blk.inKeyframes) continue;
    const outMatches = findOutlineRemovals(blk.body);
    if (outMatches.length === 0) continue;
    const matchedLines = outMatches.map((m) =>
      offsetToLine(
        cleanComments,
        mapSliceRangeToRaw(sliceMeta, blk.bodyStart + m.index, blk.bodyStart + m.index + (m.matchText?.length || 0))[0]
      )
    );
    if (!matchedLines.some((ln) => activeOutlineLines.has(ln))) continue;
    const ruleLine = [...matchedLines].reverse().find((ln) => activeOutlineLines.has(ln)) ?? matchedLines[matchedLines.length - 1];
    const effSel = blk.resolvedSelector || blk.selector || "";
    const borderSupp = getCachedBorderSuppression(effSel, blk);
    if (
      hasVisibleFocusIndicator(blk.body, effSel, borderSupp) ||
      (hasAnyBgDeclInBlocks && hasFocusBackgroundIndicator(blk.body, effSel, blocks, blk)) ||
      isCachedSafeForOutlineNone(effSel, blk)
    ) {
      continue;
    }

    const [bodyStartAbs, bodyEndAbs] = mapSliceRangeToRaw(sliceMeta, blk.bodyStart, blk.bodyEnd);
    const cleanSpan = sliceText.slice(blk.selectorStart, blk.bodyStart - 1);
    const leadingWs = cleanSpan.length - cleanSpan.trimStart().length;
    const trailingWs = cleanSpan.length - cleanSpan.trimEnd().length;
    const [selStartAbs, selEndAbs] = mapSliceRangeToRaw(sliceMeta, blk.selectorStart + leadingWs, blk.bodyStart - 1 - trailingWs);
    const rawSelSlice = raw.slice(selStartAbs, selEndAbs);
    if (/\/\*|\/\//.test(rawSelSlice)) {
      skipped.push({ line: ruleLine, ruleId: "dsaf/no-outline-none-naked", reason: "selector contains inline comment — review manually" });
      continue;
    }
    if (opts.isJsxStyle && hasJsxSelectorDynamicInterp(raw, baseOffset, blk, leadingWs, opts.jsStringSpans, sliceMeta)) {
      skipped.push({ line: ruleLine, ruleId: "dsaf/no-outline-none-naked", reason: "dynamic template interpolation in selector — review manually" });
      continue;
    }
    if (opts.isJsxStyle && /\\["']/.test(rawSelSlice)) {
      skipped.push({ line: ruleLine, ruleId: "dsaf/no-outline-none-naked", reason: "JS-escaped quote in selector — review manually" });
      continue;
    }
    const rawSelector = cleanSpan.trim();
    const branches = splitTopLevelCommas(rawSelector);
    if (branches.length === 0 || branches.some((b) => !isSimpleFocusSelector(b))) {
      skipped.push({ line: ruleLine, ruleId: "dsaf/no-outline-none-naked", reason: "complex selector — review manually" });
      continue;
    }

    const [, blockEndAbs] = mapSliceRangeToRaw(sliceMeta, blk.bodyEnd, blk.bodyEnd + 1);
    const replaceFocusOutsideNot = (sel, repSuffix) => {
      const str = String(sel || "");
      let out = "";
      let i = 0;
      let q = null;
      while (i < str.length) {
        const ch = str[i];
        if (q) {
          out += ch;
          if (ch === "\\" && i + 1 < str.length) { out += str[i + 1]; i += 2; continue; }
          if (ch === q) q = null;
          i++;
          continue;
        }
        if (ch === '"' || ch === "'") { q = ch; out += ch; i++; continue; }
        if (str.slice(i, i + 5).toLowerCase() === ":not(") {
          let depth = 1, nq = null, j = i + 5;
          while (j < str.length && depth > 0) {
            const c = str[j];
            if (nq) {
              if (c === "\\" && j + 1 < str.length) j++;
              else if (c === nq) nq = null;
            } else if (c === '"' || c === "'") nq = c;
            else if (c === "(") depth++;
            else if (c === ")") depth--;
            j++;
          }
          out += str.slice(i, j);
          i = j;
          continue;
        }
        if (str[i] === ":" && !(i > 0 && str[i - 1] === "\\") && /^:focus(?![a-z-])/i.test(str.slice(i))) {
          out += repSuffix;
          i += 6;
          continue;
        }
        out += ch;
        i++;
      }
      return out;
    };
    const replaceBranchFocus = (br, repSuffix) => replaceFocusOutsideNot(br, repSuffix);
    const resBranches = splitTopLevelCommas(blk.resolvedSelector || blk.selector || "").map((rb) => rb.trim()).filter(Boolean);
    const rawBranches = branches.map((rb) => rb.trim()).filter(Boolean);
    const isDirectFocusVisible = resBranches.length > 0 && resBranches.every(isDirectFocusVisibleBranch);

    if (isDirectFocusVisible) {
      const hasDynOutline =
        Boolean(opts.isJsxStyle) &&
        outMatches.some((om) => {
          const declEndRel = findCssDeclEnd(blk.body, om.index);
          const relEnd =
            declEndRel !== -1
              ? blk.bodyStart + declEndRel
              : blk.bodyStart + om.index + om.matchText.length + blk.body.slice(om.index + om.matchText.length).trimEnd().length;
          const [mAbsStart, repEnd] = mapSliceRangeToRaw(sliceMeta, blk.bodyStart + om.index, relEnd);
          return /\$\{/.test(raw.slice(mAbsStart, repEnd));
        });
      if (hasDynOutline) {
        skipped.push({
          line: ruleLine,
          ruleId: "dsaf/no-outline-none-naked",
          reason: "dynamic template interpolation in outline — review manually",
        });
        continue;
      }
      const patchedDecl = directPatchedFvBody.get(blk) || "outline: 2px solid var(--focus, currentColor); outline-offset: 2px;";
      for (let idx = 0; idx < outMatches.length; idx++) {
        const om = outMatches[idx];
        const declEndRel = findCssDeclEnd(blk.body, om.index);
        const relEnd =
          declEndRel !== -1
            ? blk.bodyStart + declEndRel
            : blk.bodyStart + om.index + om.matchText.length + blk.body.slice(om.index + om.matchText.length).trimEnd().length;
        const [mAbsStart, repEnd] = mapSliceRangeToRaw(sliceMeta, blk.bodyStart + om.index, relEnd);
        const isLast = idx === outMatches.length - 1;
        if (isLast) {
          const editLine = offsetToLine(cleanComments, mAbsStart);
          const extraLines = directPatchedCoveredLines.get(blk) || [];
          const coveredLines = [editLine, ...extraLines];
          const ed = {
            start: mAbsStart,
            end: repEnd,
            replacement: patchedDecl,
            ruleId: "dsaf/no-outline-none-naked",
            line: editLine,
            findingCount: coveredLines.length,
            coveredLines,
            summary: "Replace bare outline removal on :focus-visible with visible ring",
          };
          edits.push(ed);
          directPatchedEdit.set(blk, ed);
        } else {
          edits.push({
            start: mAbsStart,
            end: repEnd,
            replacement: "",
            ruleId: "dsaf/no-outline-none-naked",
            line: offsetToLine(cleanComments, mAbsStart),
            findingCount: 0,
            summary: "Remove duplicate bare outline removal",
          });
        }
      }
      continue;
    }

    const sumResFocus = resBranches.reduce((acc, rb) => acc + countFocusOutsideNot(rb), 0);
    const sumRawFocus = rawBranches.reduce((acc, rb) => acc + countFocusOutsideNot(rb), 0);
    const hasFocusAncestor =
      Boolean(blk.resolvedSelector && blk.resolvedSelector !== blk.selector) &&
      rawBranches.length > 0 &&
      resBranches.length > 0 &&
      sumResFocus * rawBranches.length > sumRawFocus * resBranches.length;
    if (hasFocusAncestor) {
      skipped.push({
        line: ruleLine,
        ruleId: "dsaf/no-outline-none-naked",
        reason: "nested rule inside :focus ancestor — review manually",
      });
      continue;
    }

    const focusVisibleSelectors = [];
    const plainFocusFvTargets = new Set();
    const nonRewrittenFv = new Set();
    const rewrittenBranches = [];
    let abort = false;
    for (const br of branches) {
      if (isGuardedFocusBranch(br)) {
        rewrittenBranches.push(br);
      } else if (hasFocusOutsideNot(br)) {
        if (/(?<!\\):focus-visible(?![a-z-])/i.test(stripNotPseudo(br))) {
          abort = true;
          break;
        }
        const targetFv = replaceBranchFocus(br, ":focus-visible");
        rewrittenBranches.push(replaceBranchFocus(br, ":focus:not(:focus-visible)"));
        focusVisibleSelectors.push(targetFv);
        plainFocusFvTargets.add(targetFv);
      } else if (!/(?<!\\):focus-visible(?![a-z-])/i.test(stripNotPseudo(br))) {
        rewrittenBranches.push(br);
        const targetFv = `${br}:focus-visible`;
        focusVisibleSelectors.push(targetFv);
        nonRewrittenFv.add(targetFv);
      } else {
        abort = true;
      }
    }

    if (abort || focusVisibleSelectors.length === 0) {
      skipped.push({ line: ruleLine, ruleId: "dsaf/no-outline-none-naked", reason: "ambiguous focus selector — review manually" });
      continue;
    }

    const bodyChars = blk.body.split("");
    for (const om of outMatches) {
      const declEndRel = findCssDeclEnd(blk.body, om.index);
      const stop = declEndRel !== -1 ? declEndRel : blk.body.length;
      for (let k = om.index; k < stop; k++) {
        if (bodyChars[k] !== "\n") bodyChars[k] = " ";
      }
    }
    const bodyWithoutOutline = bodyChars.join("").trim();
    const hasJsxDynamicBody = Boolean(opts.isJsxStyle) && /\$\{/.test(raw.slice(bodyStartAbs, bodyEndAbs));
    const hasOtherStylesOrNested =
      bodyWithoutOutline.length > 0 || (typeof blk.fullBody === "string" && blk.fullBody !== blk.body) || hasJsxDynamicBody;
    const hasImportantOutline = outMatches.some((o) => o.isImportant);
    const hasNonFocusBranch = branches.some((b) => !hasFocusOutsideNot(b));
    if (hasImportantOutline && (hasOtherStylesOrNested || hasNonFocusBranch)) {
      skipped.push({
        line: ruleLine,
        ruleId: "dsaf/no-outline-none-naked",
        reason: "!important outline reset cannot be overridden cleanly — review manually",
      });
      continue;
    }

    const uniqueFv = [...new Set(focusVisibleSelectors)];
    const indentMatch = raw.slice(0, selStartAbs).match(/(?:^|\n)([ \t]*)$/);
    const indent = indentMatch ? indentMatch[1] : "";

    const newSel = rewrittenBranches.join(", ");
    const rewriteBranchToFv = (br) =>
      hasFocusOutsideNot(br) ? replaceBranchFocus(br, ":focus-visible") : `${br}:focus-visible`;
    const resolvedTargetsForFv = (fvSel) => {
      if (!blk.resolvedSelector || blk.resolvedSelector === blk.selector) return [fvSel];
      if (resBranches.length === rawBranches.length) {
        const matched = [];
        for (let bi = 0; bi < rawBranches.length; bi++) {
          if (normSel(rewriteBranchToFv(rawBranches[bi])) === normSel(fvSel)) {
            matched.push(rewriteBranchToFv(resBranches[bi]));
          }
        }
        if (matched.length > 0) return matched;
      }
      const fvCleanTail = normSel(fvSel.replace(/^&+/, ""));
      const tailMatches = resBranches.map(rewriteBranchToFv).filter((rf) => normSel(rf).endsWith(fvCleanTail));
      return tailMatches.length > 0 ? tailMatches : [fvSel];
    };
    const supSet = new Set();
    const impSupSet = new Set();
    for (const om of outMatches) {
      for (const sp of om.suppressedProps || []) {
        supSet.add(sp);
        if (om.isImportant) impSupSet.add(sp);
      }
    }
    const suppressedProps = [...supSet];
    const importantSuppressedProps = [...impSupSet];
    const canRewriteSelector = !hasOtherStylesOrNested && newSel !== rawSelector;
    const hasApplyFocusRemoval = outMatches.some((om) => om.fromApplyFocus);
    const blkOrder = getBlockOrder(blk);
    const coveringDirectBlks = [];
    const coveringScheduledEntries = [];
    const hasExistingFv = (fvSel) => {
      const targets = resolvedTargetsForFv(fvSel).map(collapseFocusFv);
      const keepsPlainFocus = !canRewriteSelector || nonRewrittenFv.has(fvSel);
      const mustFollowBlk = !canRewriteSelector && (plainFocusFvTargets.has(fvSel) || hasApplyFocusRemoval);
      const visOpts = keepsPlainFocus ? { suppressedProps, importantSuppressedProps } : {};
      const getBlkMaxSpecForTarget = (tNorm) => {
        if (!computeScopedSpec || !cmpSpec) return null;
        const matching = resBranches.filter((rb) => collapseFocusFv(rewriteBranchToFv(rb)) === tNorm);
        const candidates = matching.length > 0 ? matching : resBranches;
        let best = null;
        for (const rb of candidates) {
          const baseSp = computeScopedSpec(rb, blk);
          const sp = hasApplyFocusRemoval && !hasFocusOutsideNot(rb) ? [baseSp[0], baseSp[1] + 1, baseSp[2]] : baseSp;
          if (!best || cmpSpec(sp, best) > 0) best = sp;
        }
        return best || computeScopedSpec(tNorm, blk);
      };
      const matchedDirectBlks = [];
      const coveredByExisting = targets.every((tNorm) => {
        const blkSpec = keepsPlainFocus && computeScopedSpec && cmpSpec ? getBlkMaxSpecForTarget(tNorm) : null;
        const candList = candidateBlocksByCollapsedSel.get(tNorm);
        if (!candList) return false;
        return candList.some((other) => {
          if (other === blk || !conditionsCover(other, blk)) return false;
          const layerCmp = compareCascadeLayerOrder(other, blk);
          const isOtherExternal = externalBlockSet.has(other);
          const otherOrder = getBlockOrder(other);
          const sameLayerEarlier =
            mustFollowBlk &&
            layerCmp === 0 &&
            !isOtherExternal &&
            otherOrder !== null &&
            blkOrder !== null &&
            otherOrder <= blkOrder;
          const outlineUnrecoverable = importantSuppressedProps.length > 0 && (layerCmp > 0 || sameLayerEarlier);
          const requireImportantOutlineOnly =
            (importantSuppressedProps.length === 0 && (layerCmp < 0 || sameLayerEarlier)) ||
            (isOtherExternal && mustFollowBlk && layerCmp === 0);
          return splitTopLevelCommas(other.resolvedSelector || other.selector || "").some((os) => {
            const trimOs = os.trim();
            if (collapseFocusFv(trimOs) !== tNorm) return false;
            let outlineUnrecov = outlineUnrecoverable;
            let reqImpOnly = requireImportantOutlineOnly;
            if (keepsPlainFocus && computeScopedSpec && cmpSpec) {
              const otherSpec = computeScopedSpec(trimOs, other);
              const specCmp = cmpSpec(otherSpec, blkSpec);
              const isEarlierSameLayer =
                layerCmp === 0 &&
                (isOtherExternal || (otherOrder !== null && blkOrder !== null && otherOrder <= blkOrder));
              const otherLosesNormal =
                layerCmp < 0 || (layerCmp === 0 && (specCmp < 0 || (specCmp === 0 && isEarlierSameLayer)));
              const otherLosesImp =
                layerCmp > 0 || (layerCmp === 0 && (specCmp < 0 || (specCmp === 0 && isEarlierSameLayer)));
              outlineUnrecov = importantSuppressedProps.length > 0 && otherLosesImp;
              reqImpOnly = importantSuppressedProps.length === 0 && otherLosesNormal;
            }
            const otherBorderSupp = isSelectorSafeForOutlineNone.getBorderSuppression
              ? isSelectorSafeForOutlineNone.getBorderSuppression(
                  trimOs,
                  other,
                  keepsPlainFocus ? blk : null,
                  keepsPlainFocus ? {} : { excludeCandBlk: blk }
                )
              : {};
            const effOtherBody = getDirectPatchedBody(other) ?? other.body;
            const isVis = hasVisibleFocusIndicator(effOtherBody, trimOs, {
              ...visOpts,
              requireImportantOutlineOnly: reqImpOnly,
              outlineUnrecoverable: outlineUnrecov,
              ...otherBorderSupp,
            });
            if (isVis && hasDirectPatched(other)) matchedDirectBlks.push(other);
            return isVis;
          });
        });
      });
      if (coveredByExisting) {
        if (matchedDirectBlks.length > 0) coveringDirectBlks.push(matchedDirectBlks[0]);
        return true;
      }
      let matchedScheduled = null;
      const parentScheduledByTarget = parentFocusState?.scheduledByTarget instanceof Map ? parentFocusState.scheduledByTarget : null;
      const coveredByScheduled = targets.every((tNorm) => {
        const blkSpec = keepsPlainFocus && computeScopedSpec && cmpSpec ? getBlkMaxSpecForTarget(tNorm) : null;
        const parentMatches = parentScheduledByTarget ? parentScheduledByTarget.get(tNorm) : parentFocusState?.scheduledFvEntries;
        const ownMatches = scheduledByTarget.get(tNorm);
        const candidates =
          parentMatches && ownMatches
            ? [...parentMatches, ...ownMatches]
            : parentMatches || ownMatches;
        if (!candidates || candidates.length === 0) return false;
        return candidates.some((entry) => {
          if (!entry.normTargets.has(tNorm) || !conditionsCover(entry.blk, blk)) return false;
          const layerCmp = compareCascadeLayerOrder(entry.blk, blk);
          if (importantSuppressedProps.length > 0 && (layerCmp > 0 || layerCmp === 0)) return false;
          if (layerCmp < 0) return false;
          if (keepsPlainFocus && layerCmp === 0 && computeScopedSpec && cmpSpec) {
            const specCmp = cmpSpec(computeScopedSpec(tNorm, entry.blk), blkSpec);
            if (specCmp < 0) return false;
            if (specCmp === 0 && (entry.blkOrder === null || blkOrder === null || entry.blkOrder <= blkOrder)) return false;
          } else if (mustFollowBlk && layerCmp === 0 && (entry.blkOrder === null || blkOrder === null || entry.blkOrder <= blkOrder)) {
            return false;
          }
          matchedScheduled = entry;
          return true;
        });
      });
      if (coveredByScheduled && matchedScheduled) {
        coveringScheduledEntries.push(matchedScheduled);
      }
      return coveredByScheduled;
    };
    const missingFv = uniqueFv.filter((fvSel) => !hasExistingFv(fvSel));
    if (!canRewriteSelector && missingFv.length === 0) {
      if (coveringDirectBlks.length > 0) {
        recordDirectCoveredLine(coveringDirectBlks[0], ruleLine);
      } else if (coveringScheduledEntries.length > 0) {
        const ed = coveringScheduledEntries[0].edit;
        if (!Array.isArray(ed.coveredLines)) ed.coveredLines = [ed.line];
        ed.coveredLines.push(ruleLine);
        ed.findingCount = ed.coveredLines.length;
      }
    }
    const isBlockedByCascadeImportant =
      !canRewriteSelector &&
      importantOutlineRemovalBlocks.length > 0 &&
      missingFv.some((fvSel) => {
        const fvBases = new Set(resolvedTargetsForFv(fvSel).map((t) => normBaseKeyWithWrappers(t, true)).filter(Boolean));
        return importantOutlineRemovalBlocks.some((other) => {
          if (other === blk || !conditionsCover(other, blk)) return false;
          return splitTopLevelCommas(other.resolvedSelector || other.selector || "").some(
            (ob) => !/(?<!\\):not\([^)]*:focus-visible[^)]*\)/i.test(ob) && fvBases.has(normBaseKeyWithWrappers(ob, true))
          );
        });
      });
    if (isBlockedByCascadeImportant) {
      skipped.push({
        line: ruleLine,
        ruleId: "dsaf/no-outline-none-naked",
        reason: "!important outline reset in cascade cannot be overridden cleanly without !important — review manually",
      });
      continue;
    }
    let persistentOverrideSet = persistentOverrideCandidates.length === 0 ? EMPTY_PERSISTENT_SET : null;
    const getPersistentOverrideSet = () => {
      if (persistentOverrideSet) return persistentOverrideSet;
      const matched = [];
      for (const other of persistentOverrideCandidates) {
        if (other !== blk && conditionsCover(other, blk)) matched.push(other);
      }
      persistentOverrideSet = matched.length === 0 ? EMPTY_PERSISTENT_SET : new Set(matched);
      return persistentOverrideSet;
    };
    const mayHaveMatchingOverride = (fvTarget) => {
      if (!persistentOverrideIndex) return false;
      const matchesOther = (other) => other !== blk && conditionsCover(other, blk);
      const info = extractFocusOverrideBranchInfo(fvTarget, stripFocusWrappers, normBaseKeyWithWrappers);
      if (info.hasWildcard) return persistentOverrideCandidates.some(matchesOther);
      if (persistentOverrideIndex.wildcards.some(matchesOther)) return true;
      for (const bKey of info.bases) {
        const arr = persistentOverrideIndex.byBase.get(bKey);
        if (arr && arr.some(matchesOther)) return true;
      }
      for (const atom of info.atoms) {
        const arr = persistentOverrideIndex.byAtom.get(atom);
        if (arr && arr.some(matchesOther)) return true;
      }
      return false;
    };
    const getSynthOverrideChecker = (synthBlk, pSet) => {
      const mappedDoc = docCandidateBlocks.map((b) => {
        if (b === blk) return b;
        if (hasDirectPatched(b)) return { ...b, body: getDirectPatchedBody(b) };
        if (pSet.has(b)) return b;
        const bEff = b.resolvedSelector || b.selector || "";
        return hasVisibleFocusIndicator(b.body, bEff) ? b : { ...b, body: "" };
      });
      mappedDoc.push(synthBlk);
      return createFocusSafetyChecker(mappedDoc, extBlocksArr);
    };
    const isFvBlockedByUnfixableOverride = (fvSel) => {
      if (persistentOverrideCandidates.length === 0) return false;
      const synthOrder = blkOrder !== null ? blkOrder + 0.5 : 0.5;
      const synthBody = "outline: 2px solid var(--focus, currentColor); outline-offset: 2px;";
      for (const fvTarget of resolvedTargetsForFv(fvSel)) {
        if (!mayHaveMatchingOverride(fvTarget)) continue;
        const pSet = getPersistentOverrideSet();
        if (pSet.size === 0) return false;
        const synthBlk = {
          ...blk,
          selector: fvTarget,
          resolvedSelector: fvTarget,
          body: synthBody,
          fullBody: synthBody,
          docBodyStart: synthOrder,
          bodyStart: synthOrder,
        };
        delete synthBlk._origBlk;
        const synthChecker = getSynthOverrideChecker(synthBlk, pSet);
        const synthSupp = synthChecker.getBorderSuppression
          ? synthChecker.getBorderSuppression(fvTarget, synthBlk, blk)
          : {};
        const synthVis = hasVisibleFocusIndicator(synthBody, fvTarget, {
          ...synthSupp,
          suppressedProps: synthSupp.extraOutlineSuppressedProps || [],
          importantSuppressedProps: synthSupp.extraOutlineImportantSuppressedProps || [],
          outlineUnrecoverable: Boolean(synthSupp.extraOutlineUnrecoverable),
        });
        if (!synthVis) return true;
      }
      return false;
    };
    // An earlier run wrote this ring and the rule is still reported, so another rule hides it. One more would not help.
    const hasDsafRing = (fvSel) => resolvedTargetsForFv(fvSel).every((t) => (candidateBlocksByCollapsedSel.get(collapseFocusFv(t)) || []).some((other) => conditionsCover(other, blk) && isDsafRing(other.body)));
    const unblockedMissingFv = missingFv.filter((fvSel) => !hasDsafRing(fvSel) && !isFvBlockedByUnfixableOverride(fvSel));
    if (!canRewriteSelector && missingFv.length > 0 && unblockedMissingFv.length < missingFv.length) {
      skipped.push({
        line: ruleLine,
        ruleId: "dsaf/no-outline-none-naked",
        reason: "overridden by later unfixable focus outline reset — review manually",
      });
      continue;
    }
    const effectiveMissingFv = canRewriteSelector ? unblockedMissingFv : missingFv;
    const localEnd = mapSliceRangeToRaw({ baseOffset: 0, rawStarts: sliceMeta.rawStarts, rawEnds: sliceMeta.rawEnds }, blk.bodyEnd, blk.bodyEnd + 1)[1];
    const inSingleLineJsStr =
      Boolean(opts.isSingleLineJsString) ||
      (Array.isArray(opts.jsStringSpans) && opts.jsStringSpans.some(([s0, e0]) => localEnd >= s0 && localEnd <= e0));
    const fileEol = raw.includes("\r\n") ? "\r\n" : "\n";
    const fvSep = inSingleLineJsStr ? " " : `${fileEol}${indent}`;
    const fvRule = `${fvSep}${effectiveMissingFv.join(", ")} { outline: 2px solid var(--focus, currentColor); outline-offset: 2px; }`;
    if (canRewriteSelector) {
      edits.push({
        start: selStartAbs,
        end: selEndAbs,
        replacement: newSel,
        ruleId: "dsaf/no-outline-none-naked",
        line: ruleLine,
        findingCount: 1,
        summary:
          effectiveMissingFv.length === 0
            ? `Scope outline suppression to :focus:not(:focus-visible) (existing ${uniqueFv.join(", ")} preserved)`
            : effectiveMissingFv.length < uniqueFv.length
            ? `Scope outline suppression to :focus:not(:focus-visible) and add ${effectiveMissingFv.join(", ")}`
            : `Scope outline suppression to :focus:not(:focus-visible) and add ${uniqueFv.join(", ")}`,
      });
    }
    if (effectiveMissingFv.length > 0) {
      let inheritedFindings = 0;
      const inheritedLines = [];
      const missingNormTargets = new Set(effectiveMissingFv.flatMap((fv) => resolvedTargetsForFv(fv).map(collapseFocusFv)));
      const candidateEntries = new Set();
      for (const tn of missingNormTargets) {
        const arr = scheduledByTarget.get(tn);
        if (arr) for (const ent of arr) candidateEntries.add(ent);
      }
      if (candidateEntries.size > 0) {
        const candidateIndexes = [...candidateEntries]
          .map((ent) => scheduledFvEntries.indexOf(ent))
          .filter((si) => si !== -1)
          .sort((a, b) => b - a);
        for (const si of candidateIndexes) {
          const entry = scheduledFvEntries[si];
          if (
            entry.blockEndAbs < blockEndAbs &&
            conditionsCover(blk, entry.blk) &&
            conditionsCover(entry.blk, blk) &&
            compareCascadeLayerOrder(blk, entry.blk) === 0
          ) {
            const keptSelectors = entry.selectors.filter(
              (s) => !entry.resolvedFor(s).some((tn) => missingNormTargets.has(tn))
            );
            if (keptSelectors.length < entry.selectors.length) {
              if (keptSelectors.length === 0) {
                const eIdx = edits.indexOf(entry.edit);
                if (eIdx !== -1) edits.splice(eIdx, 1);
                else if (sharedEdits) {
                  const sIdx = sharedEdits.indexOf(entry.edit);
                  if (sIdx !== -1) sharedEdits.splice(sIdx, 1);
                }
                inheritedFindings += entry.edit.findingCount;
                if (Array.isArray(entry.edit.coveredLines) && entry.edit.coveredLines.length > 0) {
                  for (const item of entry.edit.coveredLines) inheritedLines.push(item);
                } else if (entry.edit.findingCount > 0) {
                  for (let k = 0; k < entry.edit.findingCount; k++) inheritedLines.push(entry.edit.line);
                }
                removeScheduledEntryTargets(entry);
                scheduledFvEntries.splice(si, 1);
              } else {
                removeScheduledEntryTargets(entry);
                entry.selectors = keptSelectors;
                entry.normTargets = new Set(keptSelectors.flatMap((s) => entry.resolvedFor(s)));
                addScheduledEntryTargets(entry);
                entry.edit.replacement = `${entry.fvSep ?? `${raw.includes("\r\n") ? "\r\n" : "\n"}${entry.indent}`}${keptSelectors.join(", ")} { outline: 2px solid var(--focus, currentColor); outline-offset: 2px; }`;
                entry.edit.summary = `Insert visible :focus-visible fallback for ${keptSelectors.join(", ")}`;
              }
            }
          }
        }
      }
      const ownCovered = canRewriteSelector ? [] : [ruleLine];
      const insertEdit = {
        start: blockEndAbs,
        end: blockEndAbs,
        replacement: fvRule,
        ruleId: "dsaf/no-outline-none-naked",
        line: ruleLine,
        findingCount: (canRewriteSelector ? 0 : 1) + inheritedFindings,
        coveredLines: [...ownCovered, ...inheritedLines],
        summary: `Insert visible :focus-visible fallback for ${effectiveMissingFv.join(", ")}`,
      };
      edits.push(insertEdit);
      const newScheduledEntry = {
        edit: insertEdit,
        selectors: [...effectiveMissingFv],
        resolvedFor: (s) => resolvedTargetsForFv(s).map(collapseFocusFv),
        normTargets: missingNormTargets,
        blk,
        blockEndAbs,
        blkOrder,
        indent,
        fvSep,
      };
      scheduledFvEntries.push(newScheduledEntry);
      addScheduledEntryTargets(newScheduledEntry);
    }
  }
  return { edits, skipped };
}

const HOVER_DISABLED_GUARD_RE =
  /(?<!\\)(?::not\([^)]*(?::disabled\b|\[\s*(?:disabled|aria-disabled(?:\s*=\s*(?:["']?true["']?)?)?|data-disabled(?:\s*=\s*(?:["']?true["']?)?)?)\s*(?:\s+[is])?\s*\]|\.(?:is-)?disabled(?![a-zA-Z0-9_-]))[^)]*\)|:enabled(?![a-zA-Z0-9_-]))/i;

function splitSelectorBranchesWithOffsets(selStr) {
  const branches = [];
  let p = 0;
  let br = 0;
  let q = null;
  let start = 0;
  for (let i = 0; i < selStr.length; i++) {
    const ch = selStr[i];
    if (q) {
      if (ch === "\\" && i + 1 < selStr.length) {
        i++;
        continue;
      }
      if (ch === q) q = null;
      continue;
    }
    if (ch === "\\" && i + 1 < selStr.length) {
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") q = ch;
    else if (ch === "(") p++;
    else if (ch === ")") p = Math.max(0, p - 1);
    else if (ch === "[") br++;
    else if (ch === "]") br = Math.max(0, br - 1);
    else if (ch === "," && p === 0 && br === 0) {
      branches.push({ text: selStr.slice(start, i), start, end: i });
      start = i + 1;
    }
  }
  branches.push({ text: selStr.slice(start), start, end: selStr.length });
  return branches;
}

// `:where()` in HOVER_GUARD adds no specificity, so `.btn:active`, `.btn.selected` and `.btn-danger:hover` win as they did before.
const HOVER_GUARD_SUMMARY = `Guard CSS :hover selector with ${HOVER_GUARD}`;

/** True when the guard belongs on the hovered element: it is the control, and the rule styles it or something inside it. */
function isHoverOnControl(branch) {
  const compounds = splitTopLevelOps(branch.trim(), /\s*[\s>+~]\s*/y).parts.filter(Boolean);
  const isControl = (compound) => isCssControlHoverWithoutDisabledGuard(compound, true);
  const hovered = compounds.filter((c) => /(?<!\\):hover(?![\w-])/i.test(stripNotPseudo(c)));
  const subject = compounds.at(-1);
  return hovered.every(isControl) && (hovered.includes(subject) || !isControl(`${subject}:hover`));
}

const DISABLEABLE_TAG_RE = /^(?:button|input|select|textarea|option|optgroup|fieldset)$/;
/**
 * Why `enabled:` must not be added to the `hover:` classes of an element, or null. `:enabled` never matches a link, so
 * the element must be a control. The variant also raises the specificity, so no other state may set the same property.
 */
function hoverGuardBlocker({ node, el }, hoverTokens, hasCssRules) {
  if (el.open) return `${el.open}, so it is not known what enabled:hover: changes; guard the hover classes by hand`;
  if (!DISABLEABLE_TAG_RE.test(node.tag)) return `<${node.rawTag}> cannot be disabled and enabled:hover: would turn its hover style off; remove the disabled: classes or guard by hand`;
  if (hasCssRules) return "CSS rules style the element too, and enabled: raises the specificity of its hover classes; guard by hand";
  const read = (tok) => {
    const { core, coreStart, variantCount } = splitTwTokenParts(tok);
    const variants = variantCount > 0 ? splitTwColonSegmentsRaw(tok.slice(0, Math.max(0, coreStart - 1))).map((v) => v.seg) : [];
    return { tok, core, variants, prop: twCoreProp(core), word: /^-?\[?([a-z]+)/.exec(core)?.[1] };
  };
  // What a class sets is not always known (`p-8`, `size-8`); then it may be the same property under another name. So may
  // a shorthand (`[background:blue]`), and `""`, a property that no transition animates, next to a written-out one.
  const family = (x) => x.prop?.split("-")[0] ?? null;
  const maySameProp = (a, b) => [a, b].some((x) => family(x) === null) || family(a) === family(b) || ([a, b].some((x) => x.prop === "") && [a, b].some((x) => x.core.startsWith("[")));
  const isSameProp = (a, b) => maySameProp(a, b) && a.word === b.word;
  const stateOf = (x) => x.variants.filter((v) => !/^hover$/i.test(v)).sort().join(":");
  const hovers = hoverTokens.map(read);
  for (const tok of [...el.fixed, ...el.switched]) {
    if (hoverTokens.includes(tok)) continue;
    const other = read(tok);
    if (other.variants.every((v) => TW_NON_STATE_VARIANT_RE.test(v)) || other.variants.some((v) => isDisabledTwVariantSeg(v))) continue;
    if (hovers.some((h) => maySameProp(h, other)) && !hovers.some((h) => isSameProp(h, other) && stateOf(h) === stateOf(other))) {
      return `enabled: raises the specificity of the hover classes above ${tok}; guard by hand`;
    }
  }
  return null;
}

function guardHoverInCssBranch(br, escapeDoubleQuotes = false) {
  if (isCssDisabledSelector(br, false) || HOVER_DISABLED_GUARD_RE.test(br)) {
    return { changed: false, text: br, offsets: [] };
  }
  if (!/(?<!\\):hover(?![a-zA-Z0-9_-])/i.test(stripNotPseudo(br))) {
    return { changed: false, text: br, offsets: [] };
  }
  const offsets = [];
  let out = "";
  let i = 0;
  let q = null;
  let brack = 0;
  while (i < br.length) {
    const ch = br[i];
    if (q) {
      out += ch;
      if (ch === "\\" && i + 1 < br.length) {
        out += br[i + 1];
        i += 2;
        continue;
      }
      if (ch === q) q = null;
      i++;
      continue;
    }
    if (ch === "\\" && i + 1 < br.length) {
      out += ch + br[i + 1];
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === "[") {
      brack++;
      out += ch;
      i++;
      continue;
    }
    if (ch === "]") {
      brack = Math.max(0, brack - 1);
      out += ch;
      i++;
      continue;
    }
    if (brack === 0 && br.slice(i, i + 5).toLowerCase() === ":not(") {
      let depth = 1;
      let nq = null;
      let j = i + 5;
      while (j < br.length && depth > 0) {
        const c = br[j];
        if (nq) {
          if (c === "\\" && j + 1 < br.length) j++;
          else if (c === nq) nq = null;
        } else if (c === '"' || c === "'") {
          nq = c;
        } else if (c === "(") {
          depth++;
        } else if (c === ")") {
          depth--;
        }
        j++;
      }
      out += br.slice(i, j);
      i = j;
      continue;
    }
    if (brack === 0 && ch === ":" && !(i > 0 && br[i - 1] === "\\") && /^:hover(?![a-zA-Z0-9_-])/i.test(br.slice(i))) {
      const insAt = i + 6;
      offsets.push(insAt);
      out += br.slice(i, insAt) + (escapeDoubleQuotes ? HOVER_GUARD.replaceAll('"', '\\"') : HOVER_GUARD);
      i = insAt;
      continue;
    }
    out += ch;
    i++;
  }
  return { changed: offsets.length > 0, text: out, offsets };
}

function computeAttrRemovalSpan(raw, attrStart, attrEnd) {
  let wsLeftStart = attrStart;
  while (wsLeftStart > 0 && (raw[wsLeftStart - 1] === " " || raw[wsLeftStart - 1] === "\t")) {
    wsLeftStart--;
  }
  const isLineStart = wsLeftStart === 0 || raw[wsLeftStart - 1] === "\n";
  let wsRightEnd = attrEnd;
  while (wsRightEnd < raw.length && (raw[wsRightEnd] === " " || raw[wsRightEnd] === "\t")) {
    wsRightEnd++;
  }
  const nextCh = raw[wsRightEnd] || "";
  if (isLineStart) {
    if (wsLeftStart > 0 && (nextCh === "\r" || nextCh === "\n" || wsRightEnd === raw.length)) {
      const lineBreakStart = raw[wsLeftStart - 2] === "\r" ? wsLeftStart - 2 : wsLeftStart - 1;
      return [lineBreakStart, wsRightEnd];
    }
    return [attrStart, wsRightEnd];
  }
  // Of `type=text autofocus/>` and `a autofocus={true}b` the space stays: what follows must not become a part of what is before.
  if (wsLeftStart < attrStart && /[\s>]/.test(raw[attrEnd] ?? " ")) {
    return [wsLeftStart, attrEnd];
  }
  return [attrStart, wsRightEnd];
}

const memo = (make) => {
  let value;
  return () => (value ??= make());
};

const EDITED_STYLE_LANGS = ["css", "scss", "postcss", "pcss"];
const styleLangOf = (raw, blk, markupOpts) => (blk.isJsxStyle || blk.isDangerousHtml ? "css" : extractStyleOpenTagLang(raw.slice(blk.openStart, blk.openEnd), markupOpts));

/** A `<style>` block as the text that the CSS readers get, with the map back to the file. */
/** The CSS with `<!--` and `-->` before a selector as spaces: in a style sheet these two mean nothing. */
const blankCdo = (css) => (/<!--|-->/.test(css) ? css.replace(/(^|[;}])((?:\s*(?:<!--|-->))+)/g, (all, end, marks) => end + marks.replace(/[^\s]/g, " ")) : css);

function styleSliceOf(blk) {
  const jsxStyleTrim = blk.isJsxStyle ? blk.text.replace(/^\s*\{\s*/, "") : "";
  const cleanedMap = cleanStyleBlockTextWithMapPreservingLines(blk.text, blk.isJsxStyle);
  return {
    text: blankCdo(cleanedMap.text),
    rawStarts: cleanedMap.rawStarts,
    rawEnds: cleanedMap.rawEnds,
    baseOffset: blk.bodyStart,
    isScoped: Boolean(blk.isScoped),
    isBlockIsolatedScope: Boolean(blk.isBlockIsolatedScope),
    isJsxStyle: Boolean(blk.isJsxStyle),
    isSingleLineJsString: Boolean(blk.isJsxStyle && (jsxStyleTrim.startsWith('"') || jsxStyleTrim.startsWith("'"))),
    jsStringSpans: blk.isJsxStyle ? findStyleJsxSingleLineStringSpans(blk.text) : [],
  };
}

// ---- The check before a file is written: the plan keeps every rule and declaration that it does not name ------------

/** Comment-free CSS as `[{ kind, text, start, end }]`: a statement (`;`), the head of a block (`{`) or its end (`}`). */
function cssItems(css) {
  const items = [];
  let [start, parens, braces, quote] = [0, 0, 0, null];
  const push = (kind, end) => {
    const text = css.slice(start, end);
    const lead = text.length - text.trimStart().length;
    if (kind === "{" || text.trim()) items.push({ kind, text: text.trim().replace(/\s+/g, " "), start: start + lead, end: start + lead + text.trim().length });
    start = end + 1;
  };
  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    UNQUOTED_URL_RE.lastIndex = i;
    if (ch === "\\") i++;
    else if (quote) quote = ch === quote || ch === "\n" ? null : quote;
    else if (ch === '"' || ch === "'") quote = ch;
    else if (/u/i.test(ch) && UNQUOTED_URL_RE.test(css)) i = UNQUOTED_URL_RE.lastIndex - 1;
    else if (ch === "(") parens++;
    else if (ch === ")") parens = Math.max(0, parens - 1);
    else if (ch === "{" && (braces > 0 || /[#$@]/.test(css[i - 1] ?? ""))) braces++;
    else if (ch === "}" && braces > 0) braces--;
    else if (braces > 0 || (parens > 0 && ch === ";")) continue;
    else if (/[;{}]/.test(ch)) {
      push(ch === "}" ? ";" : ch, i);
      if (ch === "}") items.push({ kind: "}", text: "", start: i, end: i + 1 });
      parens = 0;
    }
  }
  push(";", css.length);
  return items;
}

const UNQUOTED_URL_RE = /url\(\s*(?!["'\s])[^)\n]*\)/iy;
/** The branches of a selector without what DSAF inserts, with the names of pseudo-classes in one spelling (`:FOCUS`). */
const plainBranches = (sel) =>
  splitTopLevelCommas(stripHoverGuard(sel).replace(/(?<!\\):[\w-]+/g, (name) => name.toLowerCase()).replace(/(?<!\\):focus:not\(:focus-visible\)/g, ":focus")).map(normSelector);
const focusKey = (branch) => branch.replace(/(?<!\\):focus(?:-visible)?(?![\w-])/g, "");
const declPropOf = (item) => /^[\w-]+(?=\s*:)/.exec(item.text)?.[0].toLowerCase() ?? "";

/**
 * True when the CSS `after` has the rules of `before` in the same order, each with the same selector branches (apart from
 * the forms that DSAF writes: the hover guard, `:focus:not(:focus-visible)`), and every declaration that no patch
 * targets. Only a rule that draws a focus ring for the rule before it may be new (`rings`: the selectors of those).
 */
function keepsCssRules(before, after, isTargeted, rings) {
  const [old, now] = [cssItems(before), cssItems(after)];
  const open = [];
  let closed = null;
  let [i, j] = [0, 0];
  const readRun = (items, at) => {
    let end = at;
    while (items[end]?.kind === ";") end++;
    return items.slice(at, end);
  };
  while (i < old.length || j < now.length) {
    const [o, n] = [old[i], now[j]];
    const ring = n?.kind === "{" && closed ? readRun(now, j + 1) : [];
    if (ring.length > 0 && ring.every((d) => /^outline(?:-offset)?$/.test(declPropOf(d))) && now[j + 1 + ring.length]?.kind === "}") {
      const branches = plainBranches(n.text);
      const ringAt = rings.indexOf(branches.join());
      const keys = new Set(plainBranches(closed.text).map(focusKey));
      if (ringAt !== -1 && branches.every((b) => /:focus-visible(?![\w-])/.test(b) && keys.has(focusKey(b)))) {
        rings.splice(ringAt, 1);
        j += ring.length + 2;
        continue;
      }
    }
    if (o?.kind === ";" || n?.kind === ";") {
      const [oldRun, newRun] = [readRun(old, i), readRun(now, j)];
      const kept = oldRun.filter((d) => !isTargeted(d));
      let at = 0;
      for (const d of newRun) if (d.text === kept[at]?.text) at++;
      const isWritten = (prop) => newRun.some((d) => declPropOf(d) === prop || declPropOf(d).startsWith(`${prop}-`));
      if (at < kept.length || (kept.length === oldRun.length && newRun.length !== oldRun.length)) return false;
      if (oldRun.some((d) => isTargeted(d) && !/^outline/.test(declPropOf(d)) && !isWritten(declPropOf(d)))) return false;
      i += oldRun.length;
      j += newRun.length;
      continue;
    }
    if (o?.kind !== n?.kind) return false;
    if (o.kind === "{") {
      if (o.text !== n.text && !(o.text.startsWith("@") ? n.text.startsWith("@") && isTargeted(o) : JSON.stringify(plainBranches(o.text)) === JSON.stringify(plainBranches(n.text)))) return false;
      open.push(o);
      closed = null;
    } else closed = open.pop() ?? null;
    i++;
    j++;
  }
  return true;
}

/** True when the words next to each edit outside the styles (class names, attributes) stay words of their own. */
function keepsWords(raw, edits) {
  const isJoined = (left, right) => [left, right].every((ch) => ch !== undefined && !/[\s"'`;,{}()<>=]/.test(ch));
  return edits.every(({ start, end, replacement }) => {
    if (start === end && (!replacement || replacement.endsWith(":"))) return true; // A Tailwind variant goes before its class.
    const [before, after] = [raw[start - 1], raw[end]];
    const wasJoined = [start < end && isJoined(before, raw[start]), start < end && isJoined(raw[end - 1], after)];
    return (wasJoined[0] || !isJoined(before, replacement[0] ?? after)) && (wasJoined[1] || !isJoined(replacement.at(-1) ?? before, after));
  });
}

const ATTRIBUTE_FIX_RULES = new Set(["dsaf/no-autoplay-unmuted", "dsaf/a11y-no-autofocus", "dsaf/a11y-positive-tabindex", "dsaf/a11y-html-has-lang"]);
/**
 * True when each tag of the planned text has the attributes that it had, with the edits made to that list: a covered
 * attribute is gone, an inserted one is there, a changed value is changed. `tagsOf` reads the tags of a text.
 */
function keepsTags(raw, planned, edits, tagsOf) {
  const [old, now] = [tagsOf(raw), tagsOf(planned)];
  let first = 0;
  return (
    old.length === now.length &&
    old.every((tag, k) => {
      while (first < edits.length && edits[first].end < tag.start) first++;
      let at = first;
      const expected = [tag.name];
      // A class in a spread (`{...{ className: "a" }}`) is no attribute; keepsWords() has checked it.
      const insert = (ed) => ATTRIBUTE_FIX_RULES.has(ed.ruleId) && expected.push(...ed.replacement.split(/\s+/).filter(Boolean));
      for (const attr of tag.attrs) {
        while (edits[at]?.end <= attr.start) insert(edits[at++]);
        let text = "";
        let from = attr.start;
        for (; edits[at]?.start < attr.end; at++) {
          text += tag.text.slice(from - tag.start, Math.max(from, edits[at].start) - tag.start) + edits[at].replacement;
          from = Math.max(from, edits[at].end);
        }
        text += tag.text.slice(from - tag.start, attr.end - tag.start);
        if (text) expected.push(text);
      }
      while (edits[at]?.start <= tag.end) insert(edits[at++]);
      return JSON.stringify(expected) === JSON.stringify([now[k].name, ...now[k].attrs.map((a) => now[k].text.slice(a.start - now[k].start, a.end - now[k].start))]);
    })
  );
}

const BROKEN_PLAN_REASON = "the planned text would lose or change a rule that no patch names, so nothing in this file is changed; fix by hand";
/** Whether the planned text differs from the file only where its patches say. `slicesOf` reads the styles of a text, `tagsOf` its tags. */
function isFaithfulPlan(raw, planned, applied, slicesOf, tagsOf = () => []) {
  const [old, now] = [slicesOf(raw), slicesOf(planned)];
  const inStyle = new Set();
  return (
    old.length === now.length &&
    old.every((slice, k) => {
      const at = (item) => mapSliceRangeToRaw(slice, item.start, item.end);
      const [from, to] = at({ start: 0, end: slice.text.length });
      const own = applied.filter((ed) => ed.start >= from && ed.end <= to && inStyle.add(ed) && (ed.end > ed.start || ed.replacement));
      return keepsCssRules(slice.text, now[k].text, (item) => {
        const [start, end] = at(item);
        return own.some((ed) => (ed.end > ed.start ? ed.start <= end && ed.end > start : ed.start >= start && ed.start <= end));
      }, own.filter((ed) => ed.replacement.includes("{")).map((ed) => plainBranches(ed.replacement.split("{")[0]).join()));
    }) &&
    keepsWords(raw, applied.filter((ed) => !inStyle.has(ed) && !ATTRIBUTE_FIX_RULES.has(ed.ruleId))) &&
    (!applied.some((ed) => ATTRIBUTE_FIX_RULES.has(ed.ruleId)) || keepsTags(raw, planned, applied, tagsOf))
  );
}

function buildFileFixPlan(absFile, relDisplay, activeFindings, ruleFilter, externalCssBlocks = [], maxFileBytes = 10_000_000, fixOpts = {}) {
  const fileCap = maxFileBytes === 0 ? Infinity : typeof maxFileBytes === "number" && Number.isFinite(maxFileBytes) && maxFileBytes > 0 ? maxFileBytes : 10_000_000;
  const fileSt = statSync(absFile);
  if (!fileSt.isFile() || fileSt.size > fileCap) return null;
  const wantedFindings = activeFindings.filter((f) => ALLOWED_FIXED_RULES.has(f.ruleId) && (!ruleFilter || ruleFilter.has(f.ruleId)));
  if (wantedFindings.length === 0) {
    return null;
  }
  const rawBuf = readFileSync(absFile);
  const hasUtf16Bom = rawBuf.length >= 2 && ((rawBuf[0] === 0xff && rawBuf[1] === 0xfe) || (rawBuf[0] === 0xfe && rawBuf[1] === 0xff));
  const hasNulHead = rawBuf.subarray(0, 8192).includes(0);
  const decodedRaw = decodeSourceBytes(rawBuf);
  if (decodedRaw === null || hasUtf16Bom || hasNulHead) {
    const skippedEnc = wantedFindings.map((f) => ({
      line: f.line,
      ruleId: f.ruleId,
      reason: "binary or UTF-16 encoded file — review manually",
    }));
    return { file: absFile, rel: relDisplay, patchCount: 0, patches: [], skipped: skippedEnc, changed: false, newContent: null };
  }
  const hasUtf8Bom = rawBuf.length >= 3 && rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf;
  const rawNoBom = hasUtf8Bom ? rawBuf.subarray(3) : rawBuf;
  if (Buffer.compare(Buffer.from(decodedRaw, "utf8"), rawNoBom) !== 0) {
    const skippedEnc = wantedFindings.map((f) => ({
      line: f.line,
      ruleId: f.ruleId,
      reason: "non-UTF-8 byte sequence — review manually",
    }));
    return { file: absFile, rel: relDisplay, patchCount: 0, patches: [], skipped: skippedEnc, changed: false, newContent: null };
  }
  const raw = decodedRaw;
  const ext = extname(absFile).toLowerCase();
  const isStyle = ext === ".css" || ext === ".scss" || ext === ".pcss" || ext === ".postcss";
  const markupOpts = isStyle ? null : markupFileOptions(absFile);
  const cleanComments = maskCommentPositions(raw, isStyle ? { filePath: absFile, allowJsx: false, isCssOnly: true } : markupOpts || {});

  // Less and MDX are checked through a projection (Less as SCSS, MDX as Astro markup) but never edited.
  if (ext === ".less" || ext === ".mdx") {
    const reason = `dsaf fix does not edit ${ext} files; fix by hand`;
    const skippedAll = wantedFindings.map((f) => ({ line: f.line, ruleId: f.ruleId, reason: TOKEN_FIX_RULES.has(f.ruleId) ? `token fix: ${reason}` : reason }));
    return { file: absFile, rel: relDisplay, patchCount: 0, patches: [], skipped: skippedAll, changed: false, newContent: raw };
  }

  const lineSet = (ruleId) => new Set(wantedFindings.filter((f) => f.ruleId === ruleId).map((f) => f.line));
  const edits = [];
  const skipped = [];

  // Token replacement (token-fix.mjs): hardcoded colors whose finding carries a safe `tokenFix` marker. Its skips are
  // kept apart so the Floor re-scan below (which cannot see token findings) does not drop them.
  const tokenFindings = wantedFindings.filter((f) => TOKEN_FIX_RULES.has(f.ruleId));
  const tokenSkipped = [];
  if (tokenFindings.length > 0) {
    const tok = buildTokenFixEdits(raw, absFile, tokenFindings, { allowNear: Boolean(fixOpts.allowNear) });
    for (const item of tok.edits) edits.push(item);
    for (const item of tok.skipped) tokenSkipped.push(item);
    if (ruleFilter) {
      for (const f of tokenFindings) {
        if (f.tokenFix) continue;
        tokenSkipped.push({
          line: f.line,
          ruleId: f.ruleId,
          reason: f.scaleClass === "unresolved" ? "token fix: the value is not a static color" : "token fix: no token has this value",
        });
      }
    }
  }

  const cssSlices = [];
  const styleRanges = [];
  if (isStyle) {
    cssSlices.push({ text: blankCdo(cleanComments), baseOffset: 0, isScoped: false });
  } else {
    for (const blk of extractRealStyleBlocks(cleanComments, null, markupOpts)) {
      const styleLang = styleLangOf(raw, blk, markupOpts);
      if (!EDITED_STYLE_LANGS.includes(styleLang)) {
        // As with .less files: this fixer reads CSS and SCSS only.
        const [from, to] = [offsetToLine(raw, blk.bodyStart), offsetToLine(raw, blk.bodyEnd)];
        for (const f of wantedFindings) {
          if (f.line < from || f.line > to || TOKEN_FIX_RULES.has(f.ruleId)) continue;
          skipped.push({ line: f.line, ruleId: f.ruleId, reason: `dsaf fix does not edit <style lang="${styleLang}">; fix by hand` });
        }
        styleRanges.push([blk.openStart, blk.closeEnd]);
        continue;
      }
      cssSlices.push(styleSliceOf(blk));
      styleRanges.push([blk.openStart, blk.closeEnd]);
    }
  }
  let nonStyleClean = cleanComments;
  if (!isStyle && styleRanges.length > 0) {
    const nChars = cleanComments.split("");
    for (const [rs, re] of styleRanges) maskRangePreservingLines(nChars, rs, re);
    nonStyleClean = nChars.join("");
  }

  const allowsJsx = !isStyle && !/\.m?ts$/i.test(absFile) && (!markupOpts.isMarkupSfc || /<script\b[^>]*\blang\s*=\s*["'](?:jsx|tsx)["']/i.test(raw));
  const transLines = lineSet("dsaf/no-transition-all");
  const outLines = lineSet("dsaf/no-outline-none-naked");
  const videoLines = lineSet("dsaf/no-autoplay-unmuted");
  const hoverDisLines = lineSet("dsaf/no-hover-on-disabled");
  const disCurLines = lineSet("dsaf/disabled-cursor");
  // Only the finding forms `findingFixPlannable` accepts (Tailwind/`@apply` ring tokens), the same predicate the
  // `check` hint counts with; CSS `:focus` rules stay in the manual list.
  const focKeyLines = new Set(
    wantedFindings.filter((f) => f.ruleId === "dsaf/focus-outline-keyboard-only" && findingFixPlannable(f) === true).map((f) => f.line)
  );
  const autoFocusLines = lineSet("dsaf/a11y-no-autofocus");
  const posTabLines = lineSet("dsaf/a11y-positive-tabindex");
  const htmlLangLines = lineSet("dsaf/a11y-html-has-lang");

  const parsedSlices = cssSlices.map((slice) => ({
    slice,
    cssBlocks: extractCssRuleBlocks(slice.text).map((b) => ({
      ...b,
      docBodyStart: mapSliceRangeToRaw(slice, b.bodyStart, b.bodyEnd)[0],
      isScoped: Boolean(slice.isScoped),
    })),
  }));
  const allDocBlocks = parsedSlices.flatMap((p) => p.cssBlocks);
  const { targetCss } = fixOpts;
  const docHasDisabledCss =
    hoverDisLines.size > 0 &&
    parsedSlices.some((p) => p.cssBlocks.some((b) => !b.inKeyframes && isCssDisabledSelector(b.resolvedSelector || b.selector, false)));
  const hoverDisabledCoverage = docHasDisabledCss ? createHoverDisabledCoverage(allDocBlocks) : null;
  const hoverPointerOffSubjects = docHasDisabledCss
    ? collectCssDisabledPointerOffSubjects([...parsedSlices.flatMap((p) => p.cssBlocks), ...(externalCssBlocks || [])])
    : null;
  const allUnscopedDocBlocks = parsedSlices.filter((p) => !p.slice.isScoped && !p.slice.isBlockIsolatedScope).flatMap((p) => p.cssBlocks);
  const allScopedDocBlocks = parsedSlices.filter((p) => p.slice.isScoped && !p.slice.isBlockIsolatedScope).flatMap((p) => p.cssBlocks);
  const unscopedChecker = createFocusSafetyChecker(allUnscopedDocBlocks, externalCssBlocks);
  const scopedChecker =
    allScopedDocBlocks.length > 0
      ? createFocusSafetyChecker([...allScopedDocBlocks, ...allUnscopedDocBlocks], externalCssBlocks)
      : unscopedChecker;
  const unscopedFocusState = createFocusReplacementState(edits, null);
  const scopedFocusState = createFocusReplacementState(edits, unscopedFocusState);
  unscopedFocusState.preScanned = true;
  scopedFocusState.preScanned = true;
  const isolatedSliceCtx = new Map();
  const blockSliceMeta = new Map();
  for (const { slice, cssBlocks } of parsedSlices) {
    const meta = {
      sliceText: slice.text,
      rawStarts: slice.rawStarts || null,
      rawEnds: slice.rawEnds || null,
      baseOffset: slice.baseOffset,
      isJsxStyle: Boolean(slice.isJsxStyle),
      jsStringSpans: slice.jsStringSpans || [],
    };
    for (const b of cssBlocks) blockSliceMeta.set(b, meta);
    if (slice.isBlockIsolatedScope) {
      const isoDocBlocks = [...cssBlocks, ...allUnscopedDocBlocks];
      const isoFocusState = createFocusReplacementState(edits, unscopedFocusState);
      isoFocusState.preScanned = true;
      isolatedSliceCtx.set(slice, {
        checker: createFocusSafetyChecker(isoDocBlocks, externalCssBlocks),
        docBlocks: isoDocBlocks,
        focusState: isoFocusState,
      });
    }
  }
  const sliceHasBgDecl = new Map();
  if (outLines.size > 0) {
    for (const { slice, cssBlocks } of parsedSlices) {
      const isoCtx = slice.isBlockIsolatedScope ? isolatedSliceCtx.get(slice) : null;
      const targetState = isoCtx ? isoCtx.focusState : slice.isScoped ? scopedFocusState : unscopedFocusState;
      const targetChecker = isoCtx ? isoCtx.checker : slice.isScoped ? scopedChecker : unscopedChecker;
      const hasAnyBgDeclInBlocks = cssBlocks.some((b) => /background/i.test(b.body || ""));
      sliceHasBgDecl.set(slice, hasAnyBgDeclInBlocks);
      const docCandidateBlocks = isoCtx
        ? isoCtx.docBlocks
        : slice.isScoped
        ? [...allScopedDocBlocks, ...allUnscopedDocBlocks]
        : allUnscopedDocBlocks;
      const allCandidateBlocks =
        externalCssBlocks.length > 0 ? [...new Set([...docCandidateBlocks, ...externalCssBlocks])] : docCandidateBlocks;
      preScanDirectPatchedFvBlocks({
        sliceText: slice.text,
        raw,
        baseOffset: slice.baseOffset,
        activeOutlineLines: outLines,
        cleanComments,
        blocks: cssBlocks,
        allCandidateBlocks,
        isSelectorSafeForOutlineNone: targetChecker,
        isJsxStyle: Boolean(slice.isJsxStyle),
        jsStringSpans: slice.jsStringSpans || [],
        sliceMeta: blockSliceMeta.get(cssBlocks[0]) || {
          sliceText: slice.text,
          rawStarts: slice.rawStarts || null,
          rawEnds: slice.rawEnds || null,
          baseOffset: slice.baseOffset,
          isJsxStyle: Boolean(slice.isJsxStyle),
          jsStringSpans: slice.jsStringSpans || [],
        },
        directPatchedFvBody: targetState.directPatchedFvBody,
        focusState: targetState,
        hasAnyBgDeclInBlocks,
      });
    }
  }

  for (const { slice, cssBlocks } of parsedSlices) {
    const isoCtx = slice.isBlockIsolatedScope ? isolatedSliceCtx.get(slice) : null;
    const isSelectorSafeForOutlineNone = isoCtx ? isoCtx.checker : slice.isScoped ? scopedChecker : unscopedChecker;
    const targetFocusState = isoCtx ? isoCtx.focusState : slice.isScoped ? scopedFocusState : unscopedFocusState;
    const { getBorderSuppression: getCachedBorderSuppression, isSafe: isCachedSafeForOutlineNone } = getFocusSafetyMemo(
      targetFocusState,
      isSelectorSafeForOutlineNone
    );
    const unfixedAtApplyBlocks = new Set();

    for (const blk of cssBlocks) {
      const effSel = blk.resolvedSelector || blk.selector;
      const bodyRelBase = blk.bodyStart;
      const maskedBody = maskCssQuotedStringsPreservingLines(blk.body);
      const cssDeclBody = maskAtApplyDeclsPreservingLines(maskCssUrlsPreservingLines(maskedBody));

      if (transLines.size > 0) {
        for (const m of cssDeclBody.matchAll(/(?<![a-zA-Z0-9_$@-])(transition(?:-property)?)\s*:\s*((?:[^#\n{};]|#\{[^{}\n]*\}|#(?!\{))*)/gi)) {
          if (!cssTransitionTargetsAll(m[2], m[1].toLowerCase() === "transition")) continue;
          if (cssTransitionNarrowedLater(cssDeclBody, m.index)) continue;
          const [mAbsStart, mAbsEndFull] = mapSliceRangeToRaw(slice, bodyRelBase + m.index, bodyRelBase + m.index + m[0].length);
          const [, mAbsTrimEnd] = mapSliceRangeToRaw(slice, bodyRelBase + m.index, bodyRelBase + m.index + m[0].trimEnd().length);
          const ln = offsetToLine(cleanComments, mAbsStart);
          if (!transLines.has(ln)) continue;
          // Skip multiline declarations cleanly instead of rewriting only the first line.
          const restInBody = cssDeclBody.slice(m.index + m[0].length);
          const nextNonWs = /^\s*(\S?)/.exec(restInBody)?.[1] || "";
          const terminatedHere = nextNonWs === ";" || nextNonWs === "";
          const prop = m[1].toLowerCase();
          const rawMatchSlice = raw.slice(mAbsStart, mAbsEndFull);
          const hasDynamicInterp = Boolean(slice.isJsxStyle) && /\$\{/.test(rawMatchSlice);
          const val = blk.body.slice(m.index + m[0].indexOf(m[2]), m.index + m[0].length).trim();
          let replacement = null;
          let stateReason = null;
          if (!hasDynamicInterp && terminatedHere) {
            const impM = /\s*!\s*important$/i.exec(val);
            const imp = impM ? " !important" : "";
            const cleanVal = (impM ? val.slice(0, impM.index) : val).trim();
            const states = cssStateProps(cssSubjectsOf(blk), targetCss());
            stateReason = states.reason || null;
            const names = transitionPropList(states.props || new Set());
            if (stateReason) {
              // Listed as manual below.
            } else if (prop === "transition-property" && /^all$/i.test(cleanVal)) {
              replacement = `${m[1]}: ${names.join(", ")}${imp}`;
            } else if (prop === "transition") {
              // Implicit all (`transition: 0.2s ease`, no property named) is the same defect: the scanner flags it too.
              const allMatch = /^all(?:\s+(.+))?$/i.exec(cleanVal) || (!/(?<![a-zA-Z0-9_$-])all(?![a-zA-Z0-9_-])/i.test(stripCssParens(cleanVal)) ? [cleanVal, cleanVal] : null);
              if (allMatch) {
                const rest = allMatch[1] ? allMatch[1].trim().replace(/\s+/g, " ") : "";
                if (!rest) {
                  replacement = `transition-property: ${names.join(", ")}${imp}`;
                } else if (splitTopLevelCommas(rest).length === 1) {
                  replacement = `transition: ${names.map((n) => `${n} ${rest}`).join(", ")}${imp}`;
                }
              }
            }
          }
          if (replacement) {
            edits.push({
              start: mAbsStart,
              end: mAbsTrimEnd,
              replacement: keepComments(raw.slice(mAbsStart, mAbsTrimEnd), replacement),
              ruleId: "dsaf/no-transition-all",
              line: ln,
              summary: "Replace transition all with the usual properties and those its state rules change",
            });
          } else {
            skipped.push({
              line: ln,
              ruleId: "dsaf/no-transition-all",
              reason: hasDynamicInterp
                ? "dynamic template interpolation in transition — review manually"
                : stateReason
                ? stateReason
                : terminatedHere
                ? "multi-value transition shorthand"
                : "multiline transition declaration — review manually",
            });
          }
        }
      }

      if (disCurLines.size > 0 && isCssDisabledSelector(effSel, false)) {
        const allDisabled = isCssDisabledSelector(effSel, true);
        for (const cm of cssDeclBody.matchAll(/(?<![a-zA-Z0-9_$@-])cursor\s*:\s*([^;{}]+)/gi)) {
          const valRaw = cm[1];
          const valClean = stripCssParens(valRaw.replace(/!\s*important\b/gi, "").trim()).trim();
          if (!/^pointer$/i.test(valClean)) continue;
          const [cAbsStart, cAbsEnd] = mapSliceRangeToRaw(slice, bodyRelBase + cm.index, bodyRelBase + cm.index + cm[0].length);
          const ln = offsetToLine(cleanComments, cAbsStart);
          if (!disCurLines.has(ln)) continue;
          if (!allDisabled) {
            skipped.push({
              line: ln,
              ruleId: "dsaf/disabled-cursor",
              reason: "mixed selector includes non-disabled branch — separate :disabled cursor rule manually",
            });
            continue;
          }
          const ptrRel = cm[0].search(/pointer/i);
          if (ptrRel !== -1) {
            const [pStart, pEnd] = mapSliceRangeToRaw(
              slice,
              bodyRelBase + cm.index + ptrRel,
              bodyRelBase + cm.index + ptrRel + 7
            );
            const rawSlice = raw.slice(pStart, pEnd);
            if (/^pointer$/i.test(rawSlice) && !/\$\{/.test(raw.slice(cAbsStart, cAbsEnd))) {
              edits.push({
                start: pStart,
                end: pEnd,
                replacement: "default",
                ruleId: "dsaf/disabled-cursor",
                line: ln,
                summary: "Replace cursor: pointer with cursor: default on :disabled selector",
              });
            }
          }
        }
      }

      if (transLines.size > 0 || outLines.size > 0 || hoverDisLines.size > 0 || disCurLines.size > 0 || focKeyLines.size > 0) {
        const applyMatches = extractAtApplyStatements(String(blk.body || "")).map((st) => {
          const sanAppText = st.body;
          const appRelBase = bodyRelBase + st.bodyStart;
          const [rawAppStart, rawAppEnd] = mapSliceRangeToRaw(slice, appRelBase, appRelBase + sanAppText.length);
          const rawAppText = raw.slice(rawAppStart, rawAppEnd);
          const appText = maskAtApplyQuotedStringsPreservingLines(sanAppText, "j", { preserveBracketQuotes: true });
          const stmtImp = /\s*!\s*important\s*$/i.test(appText);
          const cleanAppText = stmtImp ? appText.replace(/\s*!\s*important\s*$/i, "") : appText;
          return {
            appRelBase,
            appBase: rawAppStart,
            rawAppText,
            sanAppText,
            appText,
            cleanAppText,
            stmtImp,
          };
        });
        const formatSiblingApply = (entry) => {
          if (!entry.stmtImp) return entry.cleanAppText;
          return scanTwTokensWithOffsets(entry.cleanAppText)
            .map(({ tok }) => (/(?:^|:)!|!$/.test(tok) ? tok : `!${tok}`))
            .join(" ");
        };
        for (let amIdx = 0; amIdx < applyMatches.length; amIdx++) {
          const { appRelBase, rawAppText, sanAppText, appText, cleanAppText, stmtImp } = applyMatches[amIdx];
          const mapAppRange = (rS, rE) => mapSliceRangeToRaw(slice, appRelBase + rS, appRelBase + rE);
          const prevApplyText = applyMatches
            .slice(0, amIdx)
            .map(formatSiblingApply)
            .join(" ");
          const afterApplyText = applyMatches
            .slice(amIdx + 1)
            .map(formatSiblingApply)
            .join(" ");
          const appTokens =
            transLines.size > 0 || hoverDisLines.size > 0 || disCurLines.size > 0 || focKeyLines.size > 0
              ? scanTwTokensWithOffsets(appText)
              : [];
          if (transLines.size > 0) {
            for (const { tok, index, end } of appTokens) {
              const parts = splitTwTokenParts(tok);
              if (!parts.valid || !isTwTransitionAllCore(parts.core)) continue;
              const [tokStart, tokEnd] = mapAppRange(index, end);
              const ln = offsetToLine(cleanComments, tokStart);
              if (!transLines.has(ln)) continue;
              const [rpS, rpE] = mapAppRange(index, index + parts.coreStart);
              const [rcS, rcE] = mapAppRange(index + parts.coreStart, index + parts.coreEnd);
              const [rsS, rsE] = mapAppRange(index + parts.coreEnd, end);
              const rawPref = raw.slice(rpS, rpE);
              const rawCore = raw.slice(rcS, rcE);
              const rawSuf = raw.slice(rsS, rsE);
              if (/^(?:transition-all|transition-\[all\]|\[transition(?:-property)?:all\])$/i.test(rawCore)) {
                const states = cssStateProps(cssSubjectsOf(blk), targetCss());
                const applied = scanTwTokensWithOffsets(`${prevApplyText} ${appText} ${afterApplyText}`).map((x) => x.tok);
                const { utility, reason } = states.reason && !states.props ? states : twTransitionUtility(tok, applied, [], states.props);
                if (!utility) {
                  skipped.push({ line: ln, ruleId: "dsaf/no-transition-all", reason });
                  continue;
                }
                edits.push({
                  start: tokStart,
                  end: tokEnd,
                  replacement: `${rawPref}${utility}${rawSuf}`,
                  ruleId: "dsaf/no-transition-all",
                  line: ln,
                  summary: `Replace @apply ${rawCore} with ${utility}`,
                });
              } else {
                skipped.push({
                  line: ln,
                  ruleId: "dsaf/no-transition-all",
                  reason: `arbitrary @apply transition (${rawPref}${rawCore}${rawSuf}) — review manually`,
                });
              }
            }
          }
          if (disCurLines.size > 0) {
            for (const { tok, index, end } of appTokens) {
              if (!isTwDisabledCursorToken(tok)) continue;
              const parts = splitTwTokenParts(tok);
              if (!parts.valid) continue;
              const [coreStart, coreEnd] = mapAppRange(index + parts.coreStart, index + parts.coreEnd);
              const ln = offsetToLine(cleanComments, coreStart);
              if (!disCurLines.has(ln)) continue;
              const coreLower = parts.core.toLowerCase();
              const nextCore = coreLower === "[cursor:pointer]" ? "[cursor:default]" : "cursor-default";
              if (raw.slice(coreStart, coreEnd).toLowerCase() === coreLower) {
                edits.push({
                  start: coreStart,
                  end: coreEnd,
                  replacement: nextCore,
                  ruleId: "dsaf/disabled-cursor",
                  line: ln,
                  summary: `Replace @apply ${tok} cursor with ${nextCore}`,
                });
              }
            }
          }
          if (focKeyLines.size > 0 && !blk.inKeyframes) {
            const allBlockTokens = applyMatches.flatMap((entry) => scanTwTokensWithOffsets(entry.appText).map((x) => x.tok));
            const hasFvSib = allBlockTokens.some((t) => splitTailwindVariants(t).focusKind === "focus-visible");
            if (!hasFvSib) {
              for (const { tok, index } of appTokens) {
                if (!isTwKeyboardOnlyFocusToken(tok, false)) continue;
                const parts = splitTwTokenParts(tok);
                if (!parts.valid || !/^(?:inset-)?ring(?:-|$)/i.test(parts.core)) continue;
                const varSegs = splitTwColonSegmentsRaw(tok.slice(0, Math.max(0, parts.coreStart - 1)));
                const focSeg = varSegs.find((s) => s.seg.replace(/^!+/, "").toLowerCase() === "focus");
                if (!focSeg) continue;
                const fRel = focSeg.seg.search(/focus/i);
                const [fStart, fEnd] = mapAppRange(index + focSeg.start + fRel, index + focSeg.start + fRel + 5);
                const ln = offsetToLine(cleanComments, fStart);
                if (!focKeyLines.has(ln)) continue;
                if (raw.slice(fStart, fEnd).toLowerCase() === "focus") {
                  edits.push({
                    start: fStart,
                    end: fEnd,
                    replacement: "focus-visible",
                    ruleId: "dsaf/focus-outline-keyboard-only",
                    line: ln,
                    summary: `Replace @apply ${tok} focus: with focus-visible:`,
                  });
                }
              }
            }
          }
          if (hoverDisLines.size > 0) {
            const allBlkTokenItems = [];
            for (const am of applyMatches) {
              for (const t of scanTwTokensWithOffsets(am.appText)) {
                const [tStart] = mapSliceRangeToRaw(slice, am.appRelBase + t.index, am.appRelBase + t.end);
                allBlkTokenItems.push({ ...t, am, absStart: tStart, line: offsetToLine(cleanComments, tStart) });
              }
            }
            const hovRes = analyzeTwHoverDisabledTokens(allBlkTokenItems.map((x) => x.tok));
            if (hovRes.unguardedHoverIndexes.length > 0 && amIdx === 0) {
              const firstBad = allBlkTokenItems[hovRes.unguardedHoverIndexes[0].tokenIndex];
              if (firstBad && hoverDisLines.has(firstBad.line)) {
                skipped.push({
                  line: firstBad.line,
                  ruleId: "dsaf/no-hover-on-disabled",
                  reason: "a class with @apply can be used on a link, where enabled:hover: never applies; guard the hover classes by hand",
                });
              }
            }
          }
          if (outLines.size > 0 && !blk.inKeyframes) {
            const appOut = analyzeTailwindOutline(cleanAppText, afterApplyText, prevApplyText, { forceMainImportant: stmtImp });
            const appUncovered = appOut.uncovered || (appOut.firstRemoval ? [appOut.firstRemoval] : []);
            const appRelStart = appRelBase - bodyRelBase;
            const appRelEnd = appRelStart + sanAppText.length;
            const testCandidateRepl = (remItem, sanReplStr, { checkParentCss = true } = {}) => {
              const insOff = remItem.tokIdx + remItem.tokStr.length;
              const maskedReplStr = maskAtApplyQuotedStringsPreservingLines(sanReplStr, "j", { preserveBracketQuotes: true });
              const candAppText = cleanAppText.slice(0, insOff) + maskedReplStr + cleanAppText.slice(insOff);
              const candOut = analyzeTailwindOutline(candAppText, afterApplyText, prevApplyText, { forceMainImportant: stmtImp });
              if (candOut.uncovered.some((u) => u.tokIdx === remItem.tokIdx)) return false;
              if (!checkParentCss) return true;
              const candStmt = sanAppText.slice(0, insOff) + maskedReplStr + sanAppText.slice(insOff);
              const candBody = String(blk.body || "").slice(0, appRelStart) + candStmt + String(blk.body || "").slice(appRelEnd);
              const candBlk = { ...blk, body: candBody, _origBlk: blk };
              const candBorderSupp = isSelectorSafeForOutlineNone.getBorderSuppression
                ? isSelectorSafeForOutlineNone.getBorderSuppression(effSel, candBlk)
                : applyBorderSupp;
              return (
                hasVisibleFocusIndicator(candBody, effSel, {
                  ignoreApplyOutline: false,
                  requiredCondPrefixes: remItem?.condPrefixes,
                  requiredRemovalTok: remItem?.tokStr,
                  ...candBorderSupp,
                }) || isSelectorSafeForOutlineNone(effSel, candBlk)
              );
            };
            const applyBorderSupp = getCachedBorderSuppression(effSel, blk);
            if (appOut.hasRemoval) {
              const allApplyRems = appOut.removals || (appOut.firstRemoval ? [appOut.firstRemoval] : []);
              const anyApplyRemInOutLines = allApplyRems.some((r) => outLines.has(offsetToLine(cleanComments, mapAppRange(r.tokIdx, r.tokIdx + r.tokStr.length)[0])));
              const selfSafe = isCachedSafeForOutlineNone(effSel, blk);
              const uncoveredTokIdxs = new Set();
              if (appOut.naked && appUncovered.length > 0) {
                for (const u of appUncovered) uncoveredTokIdxs.add(u.tokIdx);
                const firstLn = offsetToLine(cleanComments, mapAppRange(appOut.firstRemoval.tokIdx, appOut.firstRemoval.tokIdx + appOut.firstRemoval.tokStr.length)[0]);
                const anyInOutLines = anyApplyRemInOutLines || outLines.has(firstLn);
                const ignoreApplyOutline = !/(?<!\\):focus-visible(?![a-z-])/i.test(stripNotPseudo(effSel));
                const targetCovered = isSelectorSafeForOutlineNone(effSel, blk, { targetOnly: true });
                const effectiveUncovered = anyInOutLines
                  ? appUncovered.filter((u) => {
                      if (u.targetPrefixes && u.targetPrefixes.size > 0) return !targetCovered;
                      const uCovered =
                        selfSafe ||
                        hasVisibleFocusIndicator(blk.body, effSel, {
                          ignoreApplyOutline,
                          requiredCondPrefixes: u.condPrefixes,
                          requiredRemovalTok: u.tokStr,
                          ...applyBorderSupp,
                        });
                      return !uCovered;
                    })
                  : [];
                if (effectiveUncovered.length > 0) {
                  const seenTargetPrefs = new Set();
                  for (const rem of effectiveUncovered) {
                    const [rawTokAbsStart, rawTokAbsEnd] = mapAppRange(rem.tokIdx, rem.tokIdx + rem.tokStr.length);
                    const uLn = offsetToLine(cleanComments, rawTokAbsStart);
                    const rawTokStr = raw.slice(rawTokAbsStart, rawTokAbsEnd);
                    const sanTokStr = sanAppText.slice(rem.tokIdx, rem.tokIdx + rem.tokStr.length);
                    const sliceRawAppSeg = (a, b) => {
                      const [rs, re] = mapAppRange(rem.tokIdx + a, rem.tokIdx + b);
                      return raw.slice(rs, re);
                    };
                    const remInfo = splitTailwindVariants(rem.tokStr);
                    if (remInfo.targetPrefixes.size > 0 && [...remInfo.targetPrefixes].some((tp) => tp.startsWith("["))) {
                      unfixedAtApplyBlocks.add(blk);
                      skipped.push({
                        line: uLn,
                        ruleId: "dsaf/no-outline-none-naked",
                        reason: `arbitrary descendant/child outline removal (${rawTokStr}) — review focus ring manually`,
                      });
                      continue;
                    }
                    const hasTargetPref = remInfo.targetPrefixes.size > 0;
                    const focusSeg = extractUnmaskedFocusSeg(rem.tokStr, rawTokStr, remInfo, sliceRawAppSeg);
                    const rawRingPrefix = buildOrderedFocusRingPrefix(rem.tokStr, rawTokStr, focusSeg, remInfo, sliceRawAppSeg);
                    const sanFocusSeg = extractUnmaskedFocusSeg(rem.tokStr, sanTokStr, remInfo);
                    const sanRingPrefix = buildOrderedFocusRingPrefix(rem.tokStr, sanTokStr, sanFocusSeg, remInfo);
                    const prefKey = rawRingPrefix;
                    if (seenTargetPrefs.has(prefKey)) continue;
                    const isFocusRule =
                      /(?<!\\):focus(?:-visible)?(?![a-z-])/i.test(stripNotPseudo(effSel)) ||
                      DATA_FOCUS_ATTR_RE.test(stripNotPseudo(effSel));
                    const allApplyToks = applyMatches.flatMap((am) =>
                      am.cleanAppText
                        .trim()
                        .split(/\s+/)
                        .filter(Boolean)
                        .map((tok) => (am.stmtImp && !/(?:^|:)!|!$/.test(tok) ? `!${tok}` : tok))
                    );
                    const conflictingRingTok = allApplyToks.find((tok) => {
                      const util = getTwUtilityPart(tok).toLowerCase();
                      const isRingKiller = /^ring(?:-|$)/i.test(util) && !/^ring-(?:offset-|inset\b)/i.test(util);
                      const isShadowKiller = /^shadow-none$/i.test(util) || /^shadow-\[|^\[box-shadow:/i.test(util);
                      if (!isRingKiller && !isShadowKiller) return false;
                      if (!isInvisibleTwFocusUtility(tok)) return false;
                      const info = splitTailwindVariants(tok);
                      if (info.relScope && info.relScope !== remInfo.relScope) return false;
                      const tokHasImp = /(?:^|:)!|!$/.test(tok);
                      const isRingWidthOnly = /^ring-(?:0|\[0(?:px|rem|em)?\])$/i.test(util);
                      if (isShadowKiller) {
                        const killsFocus =
                          (remInfo.focusKind !== null && info.focusKind === remInfo.focusKind) ||
                          info.focusKind === "focus" ||
                          info.focusKind === "focus-visible" ||
                          (isFocusRule && info.focusKind === null) ||
                          (info.focusKind === null && tokHasImp && !rem.isImportant);
                        if (!killsFocus) return false;
                      } else if (
                        (remInfo.focusKind === null || info.focusKind !== remInfo.focusKind) &&
                        info.focusKind !== "focus" &&
                        info.focusKind !== "focus-visible" &&
                        !isFocusRule &&
                        !(info.focusKind === null && (tokHasImp || !isRingWidthOnly))
                      ) {
                        return false;
                      }
                      if (info.targetPrefixes.size !== remInfo.targetPrefixes.size || ![...info.targetPrefixes].every((x) => remInfo.targetPrefixes.has(x))) {
                        return false;
                      }
                      if (info.focusTargetOrder && remInfo.focusTargetOrder && info.focusTargetOrder !== remInfo.focusTargetOrder) {
                        return false;
                      }
                      const aCond = info.condPrefixes;
                      const bCond = remInfo.condPrefixes;
                      const negateCond = (c) => {
                        const m = /^(__after_target_\d+:)(.+)$/.exec(c);
                        return m ? `${m[1]}not-${m[2]}` : `not-${c}`;
                      };
                      if ((aCond.has("dark") && bCond.has("light")) || (aCond.has("light") && bCond.has("dark"))) return false;
                      for (const c of aCond) {
                        if (bCond.has(negateCond(c))) return false;
                      }
                      for (const c of bCond) {
                        if (aCond.has(negateCond(c))) return false;
                      }
                      return true;
                    });
                    if (conflictingRingTok) {
                      const conflictingIsShadow = /^(?:shadow-none|shadow-\[|\[box-shadow:)/i.test(getTwUtilityPart(conflictingRingTok));
                      unfixedAtApplyBlocks.add(blk);
                      skipped.push({
                        line: uLn,
                        ruleId: "dsaf/no-outline-none-naked",
                        reason: `conflicting @apply focus ${conflictingIsShadow ? "shadow" : "ring"} suppression (${conflictingRingTok.replace(/\u001f/g, " ")}) — review focus ring manually`,
                      });
                      continue;
                    }
                    const ringDesc = `${rawRingPrefix}ring-2 ${rawRingPrefix}ring-offset-2`;
                    const ringRepl = ` ${ringDesc}`;
                    const sanRingRepl = ` ${sanRingPrefix}ring-2 ${sanRingPrefix}ring-offset-2`;
                    let chosenDesc = ringDesc;
                    let chosenRepl = ringRepl;
                    if (!testCandidateRepl(rem, sanRingRepl, { checkParentCss: !hasTargetPref })) {
                      const usesV4TrailingImp = !stmtImp && rem.isImportant && /!$/.test(rawTokStr);
                      const impBefore = !stmtImp && rem.isImportant && !usesV4TrailingImp ? "!" : "";
                      const impAfter = usesV4TrailingImp ? "!" : "";
                      const outlineDesc = `${rawRingPrefix}${impBefore}outline-2${impAfter} ${rawRingPrefix}${impBefore}outline-offset-2${impAfter}`;
                      const outlineRepl = ` ${outlineDesc}`;
                      const sanOutlineRepl = ` ${sanRingPrefix}${impBefore}outline-2${impAfter} ${sanRingPrefix}${impBefore}outline-offset-2${impAfter}`;
                      if (testCandidateRepl(rem, sanOutlineRepl, { checkParentCss: !hasTargetPref })) {
                        chosenDesc = outlineDesc;
                        chosenRepl = outlineRepl;
                      } else {
                        unfixedAtApplyBlocks.add(blk);
                        skipped.push({
                          line: uLn,
                          ruleId: "dsaf/no-outline-none-naked",
                          reason: hasTargetPref
                            ? `@apply ${rawTokStr} focus indicator would remain suppressed — review focus ring manually`
                            : `@apply ${rawTokStr} focus indicator is suppressed by CSS declarations — review focus ring manually`,
                        });
                        continue;
                      }
                    }
                    seenTargetPrefs.add(prefKey);
                    const insertPos = rawTokAbsEnd;
                    edits.push({
                      start: insertPos,
                      end: insertPos,
                      replacement: chosenRepl,
                      ruleId: "dsaf/no-outline-none-naked",
                      line: uLn,
                      summary: `Pair @apply ${rawTokStr} with ${chosenDesc}`,
                    });
                  }
                }
              }
              if (anyApplyRemInOutLines && !selfSafe) {
                const pairedNonTargetRems = allApplyRems.filter(
                  (r) => r && !(r.targetPrefixes?.size > 0) && !uncoveredTokIdxs.has(r.tokIdx)
                );
                const suppressedRems = pairedNonTargetRems.filter(
                  (r) =>
                    !hasVisibleFocusIndicator(blk.body, effSel, {
                      ignoreApplyOutline: false,
                      requiredCondPrefixes: r.condPrefixes,
                      requiredRemovalTok: r.tokStr,
                      ...applyBorderSupp,
                    })
                );
                const seenSuppressedPrefs = new Set();
                for (const rem of suppressedRems) {
                  const [rawTokAbsStart, rawTokAbsEnd] = mapAppRange(rem.tokIdx, rem.tokIdx + rem.tokStr.length);
                  const remLn = offsetToLine(cleanComments, rawTokAbsStart);
                  const rawTokStr = raw.slice(rawTokAbsStart, rawTokAbsEnd);
                  const sanTokStr = sanAppText.slice(rem.tokIdx, rem.tokIdx + rem.tokStr.length);
                  const sliceRawAppSeg = (a, b) => {
                    const [rs, re] = mapAppRange(rem.tokIdx + a, rem.tokIdx + b);
                    return raw.slice(rs, re);
                  };
                  const remInfo = splitTailwindVariants(rem.tokStr);
                  const focusSeg = extractUnmaskedFocusSeg(rem.tokStr, rawTokStr, remInfo, sliceRawAppSeg);
                  const rawRingPrefix = buildOrderedFocusRingPrefix(rem.tokStr, rawTokStr, focusSeg, remInfo, sliceRawAppSeg);
                  const sanFocusSeg = extractUnmaskedFocusSeg(rem.tokStr, sanTokStr, remInfo);
                  const sanRingPrefix = buildOrderedFocusRingPrefix(rem.tokStr, sanTokStr, sanFocusSeg, remInfo);
                  const usesV4TrailingImp = !stmtImp && rem.isImportant && /!$/.test(rawTokStr);
                  const impBefore = !stmtImp && rem.isImportant && !usesV4TrailingImp ? "!" : "";
                  const impAfter = usesV4TrailingImp ? "!" : "";
                  const supPrefKey = `${rawRingPrefix}|${impBefore}|${impAfter}`;
                  if (seenSuppressedPrefs.has(supPrefKey)) continue;
                  const candidates = [
                    {
                      raw: `${rawRingPrefix}${impBefore}outline-2${impAfter} ${rawRingPrefix}${impBefore}outline-offset-2${impAfter}`,
                      san: `${sanRingPrefix}${impBefore}outline-2${impAfter} ${sanRingPrefix}${impBefore}outline-offset-2${impAfter}`,
                    },
                    {
                      raw: `${rawRingPrefix}ring-2 ${rawRingPrefix}ring-offset-2`,
                      san: `${sanRingPrefix}ring-2 ${sanRingPrefix}ring-offset-2`,
                    },
                  ];
                  const winningCand = candidates.find((cand) => testCandidateRepl(rem, ` ${cand.san}`));
                  if (winningCand) {
                    const winningDesc = winningCand.raw;
                    seenSuppressedPrefs.add(supPrefKey);
                    const insertPos = rawTokAbsEnd;
                    edits.push({
                      start: insertPos,
                      end: insertPos,
                      replacement: ` ${winningDesc}`,
                      ruleId: "dsaf/no-outline-none-naked",
                      line: remLn,
                      summary: `Pair @apply ${rawTokStr} with ${winningDesc}`,
                    });
                  } else {
                    unfixedAtApplyBlocks.add(blk);
                    skipped.push({
                      line: remLn,
                      ruleId: "dsaf/no-outline-none-naked",
                      reason: `@apply ${rawTokStr} paired indicator is suppressed by CSS declarations — review focus ring manually`,
                    });
                  }
                }
              }
            }
          }
        }
      }
    }

    if (outLines.size > 0) {
      const fPlan = buildFocusReplacementEdits(slice.text, raw, slice.baseOffset, outLines, cleanComments, externalCssBlocks, {
        blocks: cssBlocks,
        docBlocks: isoCtx
          ? isoCtx.docBlocks
          : slice.isScoped
          ? [...allScopedDocBlocks, ...allUnscopedDocBlocks]
          : allUnscopedDocBlocks,
        checker: isSelectorSafeForOutlineNone,
        focusState: targetFocusState,
        isSingleLineJsString: Boolean(slice.isSingleLineJsString),
        jsStringSpans: slice.jsStringSpans || [],
        isJsxStyle: Boolean(slice.isJsxStyle),
        sliceMeta: blockSliceMeta.get(cssBlocks[0]) || {
          sliceText: slice.text,
          rawStarts: slice.rawStarts || null,
          rawEnds: slice.rawEnds || null,
          baseOffset: slice.baseOffset,
          isJsxStyle: Boolean(slice.isJsxStyle),
          jsStringSpans: slice.jsStringSpans || [],
        },
        unfixedAtApplyBlocks,
        blockSliceMeta,
        hasAnyBgDeclInBlocks: sliceHasBgDecl.get(slice),
      });
      for (const item of fPlan.edits) edits.push(item);
      for (const item of fPlan.skipped) skipped.push(item);
    }

    if (hoverDisLines.size > 0 && docHasDisabledCss) {
      for (const blk of cssBlocks) {
        if (blk.inKeyframes || blk.inStartingStyle) continue;
        const effSel = blk.resolvedSelector || blk.selector || "";
        if (!isCssControlHoverWithoutDisabledGuard(effSel, docHasDisabledCss, hoverPointerOffSubjects) || hoverDisabledCoverage?.(blk, effSel)) continue;
        const cleanSpan = slice.text.slice(blk.selectorStart, blk.bodyStart - 1);
        const leadingWs = cleanSpan.length - cleanSpan.trimStart().length;
        const trailingWs = cleanSpan.length - cleanSpan.trimEnd().length;
        const [selStartAbs, selEndAbs] = mapSliceRangeToRaw(
          slice,
          blk.selectorStart + leadingWs,
          blk.bodyStart - 1 - trailingWs
        );
        const hdrLine = offsetToLine(cleanComments, selStartAbs);
        if (!hoverDisLines.has(hdrLine)) continue;
        const rawSelSlice = raw.slice(selStartAbs, selEndAbs);
        if (splitTopLevelCommas(stripHoverGuard(effSel)).some((b) => isCssControlHoverWithoutDisabledGuard(b, true) && !isHoverOnControl(b))) {
          skipped.push({
            line: hdrLine,
            ruleId: "dsaf/no-hover-on-disabled",
            reason: "the hovered element is not the control that the rule styles; add :not(:disabled) to the control by hand",
          });
          continue;
        }
        if (/\/\*|\/\//.test(rawSelSlice)) {
          skipped.push({
            line: hdrLine,
            ruleId: "dsaf/no-hover-on-disabled",
            reason: "selector contains inline comment — review manually",
          });
          continue;
        }
        if (
          (slice.isJsxStyle &&
            (hasJsxSelectorDynamicInterp(raw, slice.baseOffset, blk, leadingWs, slice.jsStringSpans, slice) ||
              /\\["']/.test(rawSelSlice))) ||
          /\$\{/.test(rawSelSlice)
        ) {
          skipped.push({
            line: hdrLine,
            ruleId: "dsaf/no-hover-on-disabled",
            reason: "dynamic template interpolation in selector — review manually",
          });
          continue;
        }
        const inDoubleJsString = (absPos) => {
          if (!slice.isJsxStyle) return false;
          const relPos = absPos - slice.baseOffset;
          if (Array.isArray(slice.jsStringSpans)) {
            for (const [s0, e0] of slice.jsStringSpans) {
              if (relPos >= s0 && relPos <= e0) {
                return raw[slice.baseOffset + s0 - 1] === '"';
              }
            }
          }
          return false;
        };
        const guardSiblingOutlineInsertEdit = () => {
          const [, blockEndAbs] = mapSliceRangeToRaw(slice, blk.bodyEnd, blk.bodyEnd + 1);
          const siblingInsertEdit = edits.find(
            (ed) =>
              ed.ruleId === "dsaf/no-outline-none-naked" &&
              ed.start === blockEndAbs &&
              ed.end === blockEndAbs &&
              typeof ed.replacement === "string" &&
              ed.replacement.includes("{")
          );
          if (siblingInsertEdit) {
            const braceIdx = siblingInsertEdit.replacement.indexOf("{");
            const selPart = siblingInsertEdit.replacement.slice(0, braceIdx);
            const bodyPart = siblingInsertEdit.replacement.slice(braceIdx);
            const escDq = inDoubleJsString(siblingInsertEdit.start);
            siblingInsertEdit.replacement =
              splitSelectorBranchesWithOffsets(selPart)
                .map((b) => guardHoverInCssBranch(b.text, escDq).text)
                .join(",") + bodyPart;
          }
        };
        const existingSelEdit = edits.find((ed) => ed.start === selStartAbs && ed.end === selEndAbs);
        if (existingSelEdit) {
          const escDq = inDoubleJsString(existingSelEdit.start);
          const rewritten = splitSelectorBranchesWithOffsets(existingSelEdit.replacement)
            .map((b) => guardHoverInCssBranch(b.text, escDq).text)
            .join(",");
          if (rewritten !== existingSelEdit.replacement) {
            existingSelEdit.replacement = rewritten;
            guardSiblingOutlineInsertEdit();
            edits.push({
              start: selStartAbs,
              end: selStartAbs,
              replacement: "",
              ruleId: "dsaf/no-hover-on-disabled",
              line: hdrLine,
              summary: HOVER_GUARD_SUMMARY,
            });
          }
          continue;
        }
        const insAbsList = [];
        for (const br of splitSelectorBranchesWithOffsets(cleanSpan)) {
          const gRes = guardHoverInCssBranch(br.text);
          for (const offInBr of gRes.offsets) {
            const relPos = blk.selectorStart + br.start + offInBr;
            const [insAbs] = mapSliceRangeToRaw(slice, relPos, relPos);
            if (insAbs >= selStartAbs && insAbs <= selEndAbs) {
              insAbsList.push(insAbs);
            }
          }
        }
        const uniqueIns = [...new Set(insAbsList)].sort((a, b) => a - b);
        if (uniqueIns.length === 0) continue;
        let rebuilt = "";
        let cursor = 0;
        for (const absPos of uniqueIns) {
          const rel = absPos - selStartAbs;
          const guardIns = inDoubleJsString(absPos)
            ? HOVER_GUARD.replaceAll('"', '\\"')
            : HOVER_GUARD;
          rebuilt += rawSelSlice.slice(cursor, rel) + guardIns;
          cursor = rel;
        }
        rebuilt += rawSelSlice.slice(cursor);
        if (rebuilt !== rawSelSlice) {
          guardSiblingOutlineInsertEdit();
          edits.push({
            start: selStartAbs,
            end: selEndAbs,
            replacement: rebuilt,
            ruleId: "dsaf/no-hover-on-disabled",
            line: hdrLine,
            summary: HOVER_GUARD_SUMMARY,
          });
        }
      }
    }
  }

  if (!isStyle) {
    const decodeTwSpan = (content, isJsString) => {
      const masked = maskTailwindQuotedContentPreservingLines(content, "j", Boolean(isJsString), { preserveBracketQuotes: true });
      return isJsString ? decodeJsTwEscapesWithMap(masked) : { text: masked, rawStarts: null, rawEnds: null };
    };
    const mapDecRange = (decMap, decStart, decEnd) => {
      if (!decMap.rawStarts) return [decStart, decEnd];
      if (decStart >= decEnd) {
        const pos = decStart < decMap.rawStarts.length ? decMap.rawStarts[decStart] : decMap.text.length;
        return [pos, pos];
      }
      return [decMap.rawStarts[decStart], decMap.rawEnds[decEnd - 1]];
    };
    const tailwindSpans =
      transLines.size > 0 || hoverDisLines.size > 0 || disCurLines.size > 0 || focKeyLines.size > 0
        ? extractTailwindClassSpans(nonStyleClean, { ...markupOpts, includeAllCvaArgs: true })
        : [];
    // The elements of this file, and the one whose class attribute holds a position.
    const markupNodes = memo(() => elementsOf(nonStyleClean, absFile));
    const isModule = memo(() => cssModuleTest(nonStyleClean, targetCss().index));
    const elementAt = (pos, tok) => {
      const nodes = markupNodes();
      let [lo, hi] = [0, nodes.length];
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (nodes[mid].start < pos) lo = mid + 1;
        else hi = mid;
      }
      while (--lo >= 0 && nodes[lo].end <= pos);
      const node = nodes[lo];
      const el = node && (node.classes ??= elementClasses(node, isModule(), targetCss().scriptNames));
      if (el?.fixed.has(tok) || el?.switched.has(tok)) return { node, el };
      const open = el?.open || "the class string is not written on an element (a constant, cva(), a prop)";
      return { node: null, el: { fixed: new Set(), switched: new Set(), style: new Set(), open, isSeen: true } };
    };
    // The classes of an element that have CSS rules, as subjects; without one, a subject that stands for the element.
    const cssClassesOf = (el) => {
      const isStyled = (x) => targetCss().index.has(`.${x}`);
      const always = [...el.fixed].filter(isStyled).map((x) => ({ text: `.${x}`, simples: [`.${x}`], any: [], pseudoElement: "" }));
      return always.length > 0 || ![...el.switched].some(isStyled) ? always : [{ text: "", simples: [], any: [], pseudoElement: "" }];
    };
    if (transLines.size > 0) {
      const seenTrans = new Set();
      const isUtility = (c) => !targetCss().index.has(`.${c}`);
      const switchedByScript = memo(() => [...targetCss().toggled].map((c) => c.slice(1)).filter((c) => c.includes("-") && isUtility(c)));
      for (const span of tailwindSpans) {
        const decMap = decodeTwSpan(span.content, span.isJsString);
        const spanToks = scanTwTokensWithOffsets(decMap.text);
        for (const { tok, index, end } of spanToks) {
          const parts = splitTwTokenParts(tok);
          if (!parts.valid || !isTwTransitionAllCore(parts.core)) continue;
          const [rawTokStart, rawTokEnd] = mapDecRange(decMap, index, end);
          const absOff = span.contentStart + rawTokStart;
          const absEnd = span.contentStart + rawTokEnd;
          if (seenTrans.has(absOff)) continue;
          const ln = offsetToLine(nonStyleClean, absOff);
          if (!transLines.has(ln)) continue;
          seenTrans.add(absOff);
          const [rawPrefStart, rawPrefEnd] = mapDecRange(decMap, index, index + parts.coreStart);
          const [rawCoreStart, rawCoreEnd] = mapDecRange(decMap, index + parts.coreStart, index + parts.coreEnd);
          const [rawSufStart, rawSufEnd] = mapDecRange(decMap, index + parts.coreEnd, end);
          const rawPref = raw.slice(span.contentStart + rawPrefStart, span.contentStart + rawPrefEnd);
          const rawCore = raw.slice(span.contentStart + rawCoreStart, span.contentStart + rawCoreEnd);
          const rawSuf = raw.slice(span.contentStart + rawSufStart, span.contentStart + rawSufEnd);
          if (/^(?:transition-all|transition-\[all\]|\[transition(?:-property)?:all\])$/i.test(parts.core)) {
            const { el } = elementAt(absOff, tok);
            const states = el.open ? { reason: `${el.open}, so what the transition animates is not known; replace transition-all by hand` } : cssStateProps(cssClassesOf(el), targetCss(), el);
            const { utility, reason } = states.reason && !states.props
              ? states
              : twTransitionUtility(tok, [...el.fixed].filter(isUtility), [...el.switched].filter(isUtility).concat(switchedByScript()).filter((c) => c !== tok), states.props);
            if (!utility) {
              skipped.push({ line: ln, ruleId: "dsaf/no-transition-all", reason });
              continue;
            }
            edits.push({
              start: absOff,
              end: absEnd,
              replacement: `${rawPref}${utility}${rawSuf}`,
              ruleId: "dsaf/no-transition-all",
              line: ln,
              summary: `Replace Tailwind ${rawPref}${rawCore}${rawSuf} with ${rawPref}${utility}${rawSuf}`,
            });
          } else {
            skipped.push({
              line: ln,
              ruleId: "dsaf/no-transition-all",
              reason: `arbitrary Tailwind transition (${rawPref}${rawCore}${rawSuf}) — review manually`,
            });
          }
        }
      }
    }

    if (hoverDisLines.size > 0) {
      const seenHoverIns = new Set();
      for (const span of tailwindSpans) {
        const decMap = decodeTwSpan(span.content, span.isJsString);
        const localToks = scanTwTokensWithOffsets(decMap.text);
        const sibMasked = maskTailwindQuotedContentPreservingLines(span.siblingClasses || "", "j", false, {
          preserveBracketQuotes: true,
        });
        const sibToks = sibMasked ? scanTwTokensWithOffsets(sibMasked).map((x) => x.tok) : [];
        const localAn = analyzeTwHoverDisabledTokens(localToks.map((x) => x.tok));
        const sibAn = sibToks.length > 0 ? analyzeTwHoverDisabledTokens(sibToks) : { hasDisabled: false, hasHoverGuard: false };
        if (!(localAn.hasDisabled || sibAn.hasDisabled) || localAn.hasHoverGuard || sibAn.hasHoverGuard) continue;

        const unguardedItems = [];
        for (const item of localToks) {
          const parts = splitTwTokenParts(item.tok);
          if (!parts.valid || parts.variantCount === 0) continue;
          const varSegs = splitTwColonSegmentsRaw(item.tok.slice(0, Math.max(0, parts.coreStart - 1)));
          const hasDis = varSegs.some((s) => isDisabledTwVariantSeg(s.seg));
          const hasEn = varSegs.some((s) => isEnabledTwGuardSeg(s.seg));
          const hoverSeg = varSegs.find((s) => isSelfHoverTwSeg(s.seg));
          if (hoverSeg && !hasDis && !hasEn) {
            unguardedItems.push({ item, hoverSeg });
          }
        }
        if (unguardedItems.length === 0) continue;
        const firstTokPos = span.contentStart + mapDecRange(decMap, unguardedItems[0].item.index, unguardedItems[0].item.end)[0];
        const firstLn = offsetToLine(nonStyleClean, firstTokPos);
        if (!hoverDisLines.has(firstLn)) continue;
        const place = elementAt(firstTokPos, unguardedItems[0].item.tok);
        const blocker = hoverGuardBlocker(place, unguardedItems.map((x) => x.item.tok), cssClassesOf(place.el).length > 0);
        if (blocker) {
          if (!seenHoverIns.has(firstTokPos)) skipped.push({ line: firstLn, ruleId: "dsaf/no-hover-on-disabled", reason: blocker });
          seenHoverIns.add(firstTokPos);
          continue;
        }
        unguardedItems.forEach(({ item, hoverSeg }, k) => {
          const hRel = hoverSeg.seg.search(/hover/i);
          if (hRel < 0) return;
          const relIns = item.index + hoverSeg.start + hRel;
          const [rawIns] = mapDecRange(decMap, relIns, relIns);
          const absIns = span.contentStart + rawIns;
          if (seenHoverIns.has(absIns)) return;
          seenHoverIns.add(absIns);
          const ln = offsetToLine(nonStyleClean, absIns);
          edits.push({
            start: absIns,
            end: absIns,
            replacement: "enabled:",
            ruleId: "dsaf/no-hover-on-disabled",
            line: ln,
            coveredLines: k === 0 ? [firstLn] : [],
            findingCount: k === 0 ? 1 : 0,
            summary: `Guard Tailwind ${item.tok} with enabled:hover: when disabled: is present`,
          });
        });
      }
    }

    if (disCurLines.size > 0) {
      const seenDisCur = new Set();
      for (const span of tailwindSpans) {
        const decMap = decodeTwSpan(span.content, span.isJsString);
        for (const { tok, index } of scanTwTokensWithOffsets(decMap.text)) {
          if (!isTwDisabledCursorToken(tok)) continue;
          const parts = splitTwTokenParts(tok);
          if (!parts.valid) continue;
          const [rawCStart, rawCEnd] = mapDecRange(decMap, index + parts.coreStart, index + parts.coreEnd);
          const absStart = span.contentStart + rawCStart;
          const absEnd = span.contentStart + rawCEnd;
          if (seenDisCur.has(absStart)) continue;
          const ln = offsetToLine(nonStyleClean, absStart);
          if (!disCurLines.has(ln)) continue;
          seenDisCur.add(absStart);
          const coreLow = parts.core.toLowerCase();
          const nextCore = coreLow === "[cursor:pointer]" ? "[cursor:default]" : "cursor-default";
          edits.push({
            start: absStart,
            end: absEnd,
            replacement: nextCore,
            ruleId: "dsaf/disabled-cursor",
            line: ln,
            summary: `Replace ${tok} cursor with ${nextCore}`,
          });
        }
      }
    }

    if (focKeyLines.size > 0) {
      const seenFocKey = new Set();
      for (const span of tailwindSpans) {
        const decMap = decodeTwSpan(span.content, span.isJsString);
        const localToks = scanTwTokensWithOffsets(decMap.text);
        const sibMasked = maskTailwindQuotedContentPreservingLines(span.siblingClasses || "", "j", false, {
          preserveBracketQuotes: true,
        });
        const sibToks = sibMasked ? scanTwTokensWithOffsets(sibMasked).map((x) => x.tok) : [];
        const hasFvSib =
          localToks.some((x) => splitTailwindVariants(x.tok).focusKind === "focus-visible") ||
          sibToks.some((t) => splitTailwindVariants(t).focusKind === "focus-visible");
        if (hasFvSib) continue;
        for (const { tok, index } of localToks) {
          if (!isTwKeyboardOnlyFocusToken(tok, false)) continue;
          const parts = splitTwTokenParts(tok);
          if (!parts.valid || !/^(?:inset-)?ring(?:-|$)/i.test(parts.core)) continue;
          const varSegs = splitTwColonSegmentsRaw(tok.slice(0, Math.max(0, parts.coreStart - 1)));
          const focSeg = varSegs.find((s) => s.seg.replace(/^!+/, "").toLowerCase() === "focus");
          if (!focSeg) continue;
          const fRel = focSeg.seg.search(/focus/i);
          if (fRel < 0) continue;
          const [rawFStart, rawFEnd] = mapDecRange(decMap, index + focSeg.start + fRel, index + focSeg.start + fRel + 5);
          const absFStart = span.contentStart + rawFStart;
          const absFEnd = span.contentStart + rawFEnd;
          if (seenFocKey.has(absFStart)) continue;
          const ln = offsetToLine(nonStyleClean, absFStart);
          if (!focKeyLines.has(ln)) continue;
          if (raw.slice(absFStart, absFEnd).toLowerCase() !== "focus") continue;
          seenFocKey.add(absFStart);
          edits.push({
            start: absFStart,
            end: absFEnd,
            replacement: "focus-visible",
            ruleId: "dsaf/focus-outline-keyboard-only",
            line: ln,
            summary: `Replace ${tok} focus: with focus-visible:`,
          });
        }
      }
    }

    if (outLines.size > 0) {
      const lineStarts = [0];
      for (let li = nonStyleClean.indexOf("\n"); li !== -1; li = nonStyleClean.indexOf("\n", li + 1)) {
        lineStarts.push(li + 1);
      }
      const outColOffsets = [];
      const outFallbackLines = new Set();
      for (const f of wantedFindings) {
        if (f.ruleId !== "dsaf/no-outline-none-naked") continue;
        if (Number.isInteger(f.column) && f.column >= 1 && Number.isInteger(f.line) && f.line >= 1 && f.line <= lineStarts.length) {
          outColOffsets.push(lineStarts[f.line - 1] + f.column - 1);
        } else if (Number.isInteger(f.line)) {
          outFallbackLines.add(f.line);
        }
      }
      for (const attr of extractTailwindClassSpans(nonStyleClean, { ...markupOpts, includeAllCvaArgs: true })) {
        const decMap = decodeTwSpan(attr.content, attr.isJsString);
        const maskedContent = decMap.text;
        const maskedSiblings = maskTailwindQuotedContentPreservingLines(attr.siblingClasses || "", "j", false, { preserveBracketQuotes: true });
        const maskedAltGroups = Array.isArray(attr.siblingAltGroups)
          ? attr.siblingAltGroups.map((grp) =>
              grp.map((br) => maskTailwindQuotedContentPreservingLines(br || "", "j", false, { preserveBracketQuotes: true }))
            )
          : undefined;
        const twOut = analyzeTailwindOutline(maskedContent, maskedSiblings, "", { siblingAltGroups: maskedAltGroups });
        const twUncovered = twOut.uncovered || (twOut.firstRemoval ? [twOut.firstRemoval] : []);
        if (!twOut.hasRemoval || !twOut.naked || twUncovered.length === 0) continue;
        const spanStart = attr.contentStart;
        const spanEnd = typeof attr.contentEnd === "number" ? attr.contentEnd : attr.contentStart + attr.content.length;
        const firstLn = offsetToLine(nonStyleClean, attr.contentStart + mapDecRange(decMap, twOut.firstRemoval.tokIdx, twOut.firstRemoval.tokIdx)[0]);
        const matchesCol = outColOffsets.some(
          (fOff) =>
            fOff >= spanStart &&
            fOff <= spanEnd &&
            (attr.quote !== "`" || fOff >= spanEnd || attr.content[fOff - spanStart] !== " ")
        );
        const matchesFallback =
          outFallbackLines.size > 0 &&
          (twUncovered.some((u) => outFallbackLines.has(offsetToLine(nonStyleClean, attr.contentStart + mapDecRange(decMap, u.tokIdx, u.tokIdx)[0]))) ||
            outFallbackLines.has(firstLn));
        if (!matchesCol && !matchesFallback) continue;
        const seenTargetPrefs = new Set();
        for (const rem of twUncovered) {
          const { tokStr, tokIdx } = rem;
          const [rawTokStart, rawTokEnd] = mapDecRange(decMap, tokIdx, tokIdx + tokStr.length);
          const start = attr.contentStart + rawTokStart;
          const end = attr.contentStart + rawTokEnd;
          const origTokStr = raw.slice(start, end);
          const sanOrigTokStr = attr.content.slice(rawTokStart, rawTokEnd);
          const sliceRawSeg = (a, b) => {
            const [rs, re] = mapDecRange(decMap, tokIdx + a, tokIdx + b);
            return raw.slice(attr.contentStart + rs, attr.contentStart + re);
          };
          const sliceSanSeg = (a, b) => {
            const [rs, re] = mapDecRange(decMap, tokIdx + a, tokIdx + b);
            return attr.content.slice(rs, re);
          };
          const ln = offsetToLine(nonStyleClean, start);
          const remInfo = splitTailwindVariants(tokStr);
          if (remInfo.targetPrefixes.size > 0 && [...remInfo.targetPrefixes].some((tp) => tp.startsWith("["))) {
            skipped.push({
              line: ln,
              ruleId: "dsaf/no-outline-none-naked",
              reason: `arbitrary descendant/child outline removal (${origTokStr}) — review focus ring manually`,
            });
            continue;
          }
          const focusSeg = extractUnmaskedFocusSeg(tokStr, origTokStr, remInfo, sliceRawSeg);
          const rawRingPrefix = buildOrderedFocusRingPrefix(tokStr, origTokStr, focusSeg, remInfo, sliceRawSeg);
          const prefKey = rawRingPrefix;
          if (seenTargetPrefs.has(prefKey)) continue;
          const allAttrToks = `${maskedContent} ${maskedSiblings}`.trim().split(/\s+/).filter(Boolean);
          const conflictingRingTok = allAttrToks.find((tok) => {
            const util = getTwUtilityPart(tok).toLowerCase();
            const isRingKiller = /^ring(?:-|$)/i.test(util) && !/^ring-(?:offset-|inset\b)/i.test(util);
            const isShadowKiller = /^shadow-none$/i.test(util) || /^shadow-\[|^\[box-shadow:/i.test(util);
            if (!isRingKiller && !isShadowKiller) return false;
            if (!isInvisibleTwFocusUtility(tok)) return false;
            const info = splitTailwindVariants(tok);
            if (info.relScope && info.relScope !== remInfo.relScope) return false;
            const tokHasImp = /(?:^|:)!|!$/.test(tok);
            const isRingWidthOnly = /^ring-(?:0|\[0(?:px|rem|em)?\])$/i.test(util);
            if (isShadowKiller) {
              const killsFocus =
                (remInfo.focusKind !== null && info.focusKind === remInfo.focusKind) ||
                info.focusKind === "focus" ||
                info.focusKind === "focus-visible" ||
                (info.focusKind === null && tokHasImp);
              if (!killsFocus) return false;
            } else if (
              (remInfo.focusKind === null || info.focusKind !== remInfo.focusKind) &&
              info.focusKind !== "focus" &&
              info.focusKind !== "focus-visible" &&
              !(info.focusKind === null && (tokHasImp || !isRingWidthOnly))
            ) {
              return false;
            }
            if (info.targetPrefixes.size !== remInfo.targetPrefixes.size || ![...info.targetPrefixes].every((x) => remInfo.targetPrefixes.has(x))) {
              return false;
            }
            if (info.focusTargetOrder && remInfo.focusTargetOrder && info.focusTargetOrder !== remInfo.focusTargetOrder) {
              return false;
            }
            const aCond = info.condPrefixes;
            const bCond = remInfo.condPrefixes;
            const negateCond = (c) => {
              const m = /^(__after_target_\d+:)(.+)$/.exec(c);
              return m ? `${m[1]}not-${m[2]}` : `not-${c}`;
            };
            if ((aCond.has("dark") && bCond.has("light")) || (aCond.has("light") && bCond.has("dark"))) return false;
            for (const c of aCond) {
              if (bCond.has(negateCond(c))) return false;
            }
            for (const c of bCond) {
              if (aCond.has(negateCond(c))) return false;
            }
            return true;
          });
          if (conflictingRingTok) {
            const conflictingIsShadow = /^(?:shadow-none|shadow-\[|\[box-shadow:)/i.test(getTwUtilityPart(conflictingRingTok));
            skipped.push({
              line: ln,
              ruleId: "dsaf/no-outline-none-naked",
              reason: `conflicting focus ${conflictingIsShadow ? "shadow" : "ring"} suppression (${conflictingRingTok.replace(/\u001f/g, " ")}) — review focus ring manually`,
            });
            continue;
          }
          const candRingPair = `${rawRingPrefix}ring-2 ${rawRingPrefix}ring-offset-2`;
          const candReplText = `${origTokStr} ${candRingPair}`;
          const sanFocusSeg = extractUnmaskedFocusSeg(tokStr, sanOrigTokStr, remInfo, sliceSanSeg);
          const sanRingPrefix = buildOrderedFocusRingPrefix(tokStr, sanOrigTokStr, sanFocusSeg, remInfo, sliceSanSeg);
          const sanCandReplText = `${sanOrigTokStr} ${sanRingPrefix}ring-2 ${sanRingPrefix}ring-offset-2`;
          const maskedCandRepl = decodeTwSpan(sanCandReplText, attr.isJsString).text;
          const candMasked = maskedContent.slice(0, tokIdx) + maskedCandRepl + maskedContent.slice(tokIdx + tokStr.length);
          const candOut = analyzeTailwindOutline(candMasked, maskedSiblings, "", { siblingAltGroups: maskedAltGroups });
          if (candOut.uncovered.some((u) => u.tokIdx === tokIdx)) {
            skipped.push({
              line: ln,
              ruleId: "dsaf/no-outline-none-naked",
              reason: `paired focus ring for ${origTokStr} would remain suppressed — review focus ring manually`,
            });
            continue;
          }
          seenTargetPrefs.add(prefKey);
          edits.push({
            start,
            end,
            replacement: candReplText,
            ruleId: "dsaf/no-outline-none-naked",
            line: ln,
            summary: `Pair Tailwind ${origTokStr} with ${candRingPair}`,
          });
        }
      }
    }

    if (videoLines.size > 0) {
      const isJsxFile = ext === ".tsx" || ext === ".jsx" || ext === ".js" || ext === ".mdx" || ext === ".mjs";
      const playsAttr = isJsxFile ? "playsInline" : "playsinline";
      for (const vt of extractVideoTags(nonStyleClean, { ...markupOpts, caseSensitive: !/^\.html?$/i.test(ext) })) {
        const ln = offsetToLine(nonStyleClean, vt.start);
        if (!videoLines.has(ln)) continue;
        if (isUnmutedAutoplayVideo(vt.attrs)) {
          const cleanAttrs = stripQuotedAttrValues(vt.attrs);
          if (/(?:^|\s)(?:(?:(?:v-bind|bind)?:)?muted\s*=\s*\{|(?:v-bind|bind)?:muted(?=\s|=|\/|$)|\{\s*muted\s*\})/i.test(cleanAttrs)) {
            skipped.push({ line: ln, ruleId: "dsaf/no-autoplay-unmuted", reason: "reactive muted expression — update manually" });
            continue;
          }
          const insertAt = vt.start + "<video".length;
          const extra = /(?:^|\s)(?:(?:(?:v-bind|bind)?:)?playsinline(?=\s|=|\/|$)|\{\s*playsinline\s*\})/i.test(cleanAttrs)
            ? " muted"
            : ` muted ${playsAttr}`;
          edits.push({
            start: insertAt,
            end: insertAt,
            replacement: extra,
            ruleId: "dsaf/no-autoplay-unmuted",
            line: ln,
            summary: extra === " muted" ? "Add muted to autoplaying <video>" : `Add muted ${playsAttr} to autoplaying <video>`,
          });
        }
      }
    }

    if (autoFocusLines.size > 0 || posTabLines.size > 0 || htmlLangLines.size > 0) {
      const isHtmlDocFile = /\.html?$/i.test(absFile);
      const a11yMarkupCtx = scanMarkupContexts(nonStyleClean, markupOpts);
      const openTagsSorted = [...(a11yMarkupCtx?.openTags || [])].sort((a, b) => a.start - b.start);
      const transientTagStarts =
        autoFocusLines.size > 0 ? collectTransientSurfaceTagStarts(nonStyleClean, a11yMarkupCtx, absFile, allowsJsx) : null;
      const rawScriptRanges = [];
      for (const ot of openTagsSorted) {
        if (ot.tag === "script" && !ot.selfClosing && !/\blang\s*=\s*["'](?:jsx|tsx)["']/i.test(nonStyleClean.slice(ot.start, ot.end))) {
          const closeRel = nonStyleClean.slice(ot.end).search(/<\/script\b/i);
          if (closeRel !== -1) {
            rawScriptRanges.push([ot.end, ot.end + closeRel]);
          }
        }
      }
      const inRawScript = (pos) => rawScriptRanges.some(([s, e]) => pos >= s && pos < e);
      for (const tagObj of openTagsSorted) {
        if (tagObj.tag === "" || inRawScript(tagObj.start)) continue;
        const parsed = parseA11yTagAttributes(nonStyleClean, tagObj, allowsJsx);

        if (autoFocusLines.size > 0 && !transientTagStarts?.has(tagObj.start)) {
          // Every copy, also on another line than the finding: with one of two left, the control still takes the focus.
          let [removedEnd, isCounted] = [0, false];
          const copies = parsed.attrs.filter((x) => x.baseName === "autofocus").map((attr) => ({ autoFocusAttr: attr, afLine: offsetToLine(nonStyleClean, attr.offset) }));
          for (const { autoFocusAttr, afLine } of copies.some((c) => autoFocusLines.has(c.afLine)) ? copies : []) {
            const isExplicitlyFalse =
              (!markupOpts.isMarkupSfc && autoFocusAttr.kind === "string" && /^(?:false|0)$/i.test(String(autoFocusAttr.staticVal).trim())) ||
              (autoFocusAttr.isStatic && (autoFocusAttr.staticVal === false || autoFocusAttr.staticVal === 0 || autoFocusAttr.staticVal === null || autoFocusAttr.staticVal === undefined));
            if (isExplicitlyFalse) continue;
            if (autoFocusAttr.isDynamic || /^(?:v-bind:|:|bind:)/.test(autoFocusAttr.lowerName)) {
              skipped.push({
                line: afLine,
                ruleId: "dsaf/a11y-no-autofocus",
                reason: `dynamic autofocus binding (${autoFocusAttr.rawName}) — review manually`,
              });
              continue;
            }
            const [delStart, delEnd] = computeAttrRemovalSpan(raw, autoFocusAttr.attrStart, autoFocusAttr.attrEnd);
            edits.push({
              start: Math.max(delStart, removedEnd),
              end: delEnd,
              replacement: "",
              ruleId: "dsaf/a11y-no-autofocus",
              line: afLine,
              ...(isCounted || !autoFocusLines.has(afLine) ? { findingCount: 0 } : {}),
              summary: `Remove ${autoFocusAttr.rawName} attribute`,
            });
            isCounted ||= autoFocusLines.has(afLine);
            removedEnd = delEnd;
          }
        }

        if (posTabLines.size > 0) {
          // Every copy: HTML reads the first of two, JSX the last.
          let isCounted = false;
          const copies = parsed.attrs.filter((x) => x.baseName === "tabindex" && !x.isDynamic).map((attr) => ({ tabIdxAttr: attr, tiLine: offsetToLine(nonStyleClean, attr.offset) }));
          for (const { tabIdxAttr, tiLine } of copies.some((c) => posTabLines.has(c.tiLine)) ? copies : []) {
            let parsedTab = null;
            if (tabIdxAttr.staticType === "number" && Number.isFinite(tabIdxAttr.staticVal)) {
              parsedTab = tabIdxAttr.staticVal;
            } else if (tabIdxAttr.staticType === "string") {
              const trimmed = String(tabIdxAttr.staticVal).trim();
              if (/^[+-]?\d+$/.test(trimmed)) parsedTab = Number(trimmed);
            }
            if (!(parsedTab > 0) || tabIdxAttr.valStart === null) continue;
            edits.push({
              start: tabIdxAttr.valStart,
              end: tabIdxAttr.valEnd,
              replacement: "0",
              ruleId: "dsaf/a11y-positive-tabindex",
              line: tiLine,
              ...(isCounted || !posTabLines.has(tiLine) ? { findingCount: 0 } : {}),
              summary: `Replace positive ${tabIdxAttr.rawName}=${parsedTab} with 0`,
            });
            isCounted ||= posTabLines.has(tiLine);
          }
        }

        const isNative = isHtmlDocFile
          ? /^[a-z][a-z0-9-]*$/.test(tagObj.tag)
          : tagObj.rawTag === tagObj.tag && /^[a-z][a-z0-9]*$/.test(tagObj.rawTag);
        if (htmlLangLines.size > 0 && isNative && tagObj.tag === "html" && !parsed.hasSpread) {
          const htmlLine = offsetToLine(nonStyleClean, tagObj.start);
          if (htmlLangLines.has(htmlLine)) {
            const langAttr = parsed.byBase.get("lang");
            const xmlLangAttr = parsed.byBase.get("xml:lang");
            const hasVal = (a) =>
              a &&
              (a.isDynamic ||
                (a.kind !== "boolean" &&
                  a.staticType !== "nullish" &&
                  a.staticVal !== false &&
                  String(a.staticVal ?? "").trim().length > 0));
            const lang = fixOpts.lang;
            if (!hasVal(langAttr) && !hasVal(xmlLangAttr)) {
              if (!lang) {
                skipped.push({ line: htmlLine, ruleId: "dsaf/a11y-html-has-lang", reason: HTML_LANG_REASON });
              } else if (langAttr && !langAttr.isDynamic) {
                if (langAttr.kind === "boolean") {
                  edits.push({
                    start: langAttr.attrStart,
                    end: langAttr.attrEnd,
                    replacement: `lang="${lang}"`,
                    ruleId: "dsaf/a11y-html-has-lang",
                    line: htmlLine,
                    summary: `Replace bare lang attribute on <html> with lang="${lang}"`,
                  });
                } else if (langAttr.kind === "string" && langAttr.valStart !== null) {
                  edits.push({
                    start: langAttr.valStart,
                    end: langAttr.valEnd,
                    replacement: lang,
                    ruleId: "dsaf/a11y-html-has-lang",
                    line: htmlLine,
                    summary: `Fill empty lang attribute on <html> with "${lang}"`,
                  });
                } else if (langAttr.kind === "expr" && langAttr.valStart !== null) {
                  const outerQuote = raw[langAttr.valStart - 1];
                  const exprReplacement = outerQuote === '"' ? `'${lang}'` : `"${lang}"`;
                  edits.push({
                    start: langAttr.valStart,
                    end: langAttr.valEnd,
                    replacement: exprReplacement,
                    ruleId: "dsaf/a11y-html-has-lang",
                    line: htmlLine,
                    summary: `Replace empty lang expression on <html> with "${lang}"`,
                  });
                }
              } else if (!langAttr) {
                const insPos = tagObj.start + 1 + tagObj.rawTag.length;
                edits.push({
                  start: insPos,
                  end: insPos,
                  replacement: ` lang="${lang}"`,
                  ruleId: "dsaf/a11y-html-has-lang",
                  line: htmlLine,
                  summary: `Add lang="${lang}" to <html>`,
                });
              }
            }
          }
        }
      }
    }
  }

  const patchedCounts = new Map();
  for (const e of edits) {
    if (Array.isArray(e.coveredLines) && e.coveredLines.length > 0) {
      for (const cl of e.coveredLines) {
        const key = `${e.ruleId}:${cl}`;
        patchedCounts.set(key, (patchedCounts.get(key) || 0) + 1);
      }
      continue;
    }
    const key = `${e.ruleId}:${e.line}`;
    const weight = typeof e.findingCount === "number" ? e.findingCount : 1;
    if (weight > 0) {
      patchedCounts.set(key, (patchedCounts.get(key) || 0) + weight);
    }
  }
  const skippedCounts = new Map();
  for (const s of skipped) {
    const key = `${s.ruleId}:${s.line}`;
    skippedCounts.set(key, (skippedCounts.get(key) || 0) + 1);
  }
  const findingCounts = new Map();
  for (const f of wantedFindings) {
    if (TOKEN_FIX_RULES.has(f.ruleId)) continue;
    if (f.tier === "reflex" && !ruleFilter) continue;
    const key = `${f.ruleId}:${f.line}`;
    findingCounts.set(key, (findingCounts.get(key) || 0) + 1);
  }
  for (const [key, totalCount] of findingCounts.entries()) {
    const covered = (patchedCounts.get(key) || 0) + (skippedCounts.get(key) || 0);
    if (totalCount > covered) {
      const f = wantedFindings.find((item) => `${item.ruleId}:${item.line}` === key);
      for (let extra = 0; extra < totalCount - covered; extra++) {
        skipped.push({
          ruleId: f.ruleId,
          line: f.line,
          reason: f.ruleId === "dsaf/no-100vw" ? VW_ADVICE : "requires manual remediation (inline style, CSS-in-JS, or non-autofixable pattern)",
        });
      }
    }
  }

  if (edits.length === 0 && skipped.length === 0 && tokenSkipped.length === 0) return null;
  if (!fixOpts.focusVarIsColor?.()) {
    for (const ed of edits) {
      if (ed.ruleId === "dsaf/no-outline-none-naked") ed.replacement = ed.replacement.replaceAll("outline: 2px solid var(--focus, currentColor)", "outline: 2px solid currentColor");
    }
  }
  // The token scan leaves out a bundle of a few long lines (audit-tokens.mjs). It must still be one after this run.
  if (raw.length > 100_000 && raw.split("\n").length < 5) for (const ed of edits) ed.replacement = ed.replacement.replace(/\s*\n\s*/g, " ");
  const { content: newContent, applied, droppedOverlap } = applyReplacements(raw, edits);
  const slicesOf = (text) => {
    const clean = maskCommentPositions(text, isStyle ? { filePath: absFile, allowJsx: false, isCssOnly: true } : markupOpts);
    if (isStyle) return [{ text: blankCdo(clean), baseOffset: 0 }];
    return extractRealStyleBlocks(clean, null, markupOpts).filter((blk) => EDITED_STYLE_LANGS.includes(styleLangOf(text, blk, markupOpts))).map(styleSliceOf);
  };
  const tagsOf = (text) => {
    const clean = maskCommentPositions(text, markupOpts || {});
    const chars = clean.split("");
    for (const blk of extractRealStyleBlocks(clean, null, markupOpts)) maskRangePreservingLines(chars, blk.openStart, blk.closeEnd);
    const markup = chars.join("");
    return [...(scanMarkupContexts(markup, markupOpts)?.openTags || [])]
      .sort((a, b) => a.start - b.start)
      .map((t) => ({
        start: t.start,
        end: t.end,
        name: t.rawTag,
        text: markup.slice(t.start, t.end),
        attrs: parseA11yTagAttributes(markup, t, allowsJsx).attrs.map((a) => ({ start: a.attrStart, end: a.attrEnd })),
      }));
  };
  if (!isFaithfulPlan(raw, newContent, applied, slicesOf, tagsOf)) {
    const dropped = applied.map(({ ruleId, line }) => ({ ruleId, line, reason: BROKEN_PLAN_REASON }));
    return { file: absFile, rel: relDisplay, patchCount: 0, patches: [], skipped: [...skipped, ...dropped, ...tokenSkipped], changed: false, newContent: raw };
  }
  for (const dropEd of droppedOverlap) {
    skipped.push({
      line: dropEd.line,
      ruleId: dropEd.ruleId,
      reason: "overlapping edit in same span — re-run dsaf fix or review manually",
    });
  }
  if (newContent !== raw && skipped.length > 0) {
    const remaining = scanUiContent(newContent, relDisplay, {
      tier: "all",
      externalCssBlocks,
      ...(fixOpts.companionIndex ? { companionIndex: fixOpts.companionIndex } : {}),
      ...(fixOpts.config ? { config: fixOpts.config } : {}),
      ...(fixOpts.profile !== undefined ? { profile: fixOpts.profile } : {}),
      ...(fixOpts.ruleSet !== undefined ? { ruleSet: fixOpts.ruleSet } : {}),
      ...(fixOpts.rtl ? { rtl: true } : {}),
    }).active.filter(
      (f) => ALLOWED_FIXED_RULES.has(f.ruleId) && (!ruleFilter || ruleFilter.has(f.ruleId))
    );
    if (remaining.length === 0) {
      skipped.length = 0;
    } else {
      const lineBounds = (lineNum) => {
        let start = 0;
        let ln = 1;
        if (lineNum > 1) {
          start = raw.length;
          for (let k = 0; k < raw.length; k++) {
            if (raw[k] === "\n") {
              ln++;
              if (ln === lineNum) {
                start = k + 1;
                break;
              }
            }
          }
        }
        let end = raw.indexOf("\n", start);
        if (end === -1) end = raw.length;
        return { start, end };
      };
      const shiftedRangeAt = (origLine) => {
        const { start: lineStart, end: lineEnd } = lineBounds(origLine);
        let deltaBefore = 0;
        let minSame = 0;
        let maxSame = 0;
        for (const ed of applied) {
          const d = (ed.replacement.split("\n").length - 1) - (raw.slice(ed.start, ed.end).split("\n").length - 1);
          if (ed.end <= lineStart) {
            deltaBefore += d;
          } else if (ed.start <= lineEnd) {
            const spanRemovedBefore = ed.start < lineStart ? raw.slice(ed.start, lineStart).split("\n").length - 1 : 0;
            const localDelta = d + spanRemovedBefore;
            minSame += Math.min(0, d);
            maxSame += Math.max(0, ed.start < lineStart ? localDelta : d);
          }
        }
        return { low: origLine + deltaBefore + minSame, high: origLine + deltaBefore + maxSame };
      };
      const remPool = remaining.slice();
      const keptSkipped = [];
      for (const sk of skipped) {
        const { low, high } = shiftedRangeAt(sk.line);
        let remIdx = remPool.findIndex((f) => f.ruleId === sk.ruleId && f.line === low);
        if (remIdx === -1) {
          remIdx = remPool.findIndex((f) => f.ruleId === sk.ruleId && f.line >= low && f.line <= high);
        }
        if (remIdx !== -1) {
          const matched = remPool[remIdx];
          remPool.splice(remIdx, 1);
          Object.defineProperty(sk, Symbol.for("dsaf.fixFloor.postLine"), {
            value: matched.line,
            enumerable: false,
            configurable: true,
            writable: true,
          });
          keptSkipped.push(sk);
        }
      }
      skipped.length = 0;
      for (const item of keptSkipped) skipped.push(item);
    }
  }
  for (const item of tokenSkipped) skipped.push(item);
  const changed = newContent !== raw;
  return {
    file: absFile,
    rel: relDisplay,
    patchCount: applied.length,
    patches: applied.map(({ ruleId, line, summary }) => ({ ruleId, line, summary })),
    skipped,
    changed,
    newContent: changed && hasUtf8Bom ? "\ufeff" + newContent : newContent,
    ...plannedFrom(rawBuf),
  };
}

// Every other entry the run could not fix (a refused DESIGN.md reorder, a binary file, the maxFiles budget), one line
// each with its reason; token-fix skips have their own summary below.
function printManualSkips(manualSkipped) {
  const other = (manualSkipped || []).filter((m) => !String(m.reason || "").startsWith("token fix: "));
  if (other.length === 0) return;
  console.log(`  skipped: ${other.length}`);
  for (const m of other) console.log(`    - ${escCtl(m.file)}:L${m.line} [${escCtl(m.ruleId)}] ${escCtl(String(m.reason || ""))}`);
}

// Token-fix candidates that were not planned: counts by reason, then up to 20 entries (near matches first, since a
// flag applies them). The full list is in --json `manualSkipped`.
function printTokenFixSkips(manualSkipped) {
  const tok = (manualSkipped || []).filter((m) => String(m.reason || "").startsWith("token fix: "));
  if (tok.length === 0) return;
  const byReason = new Map();
  for (const m of tok) {
    const r = String(m.reason)
      .slice("token fix: ".length)
      .replace(/\(.*$/, "")
      .replace(/--[\w-]+/g, "<token>")
      .replace(/\d+ (times|tokens)/, "N $1")
      .trim();
    byReason.set(r, (byReason.get(r) || 0) + 1);
  }
  console.log(`  token fix skipped: ${tok.length}`);
  for (const [r, n] of [...byReason].sort((a, b) => b[1] - a[1])) console.log(`    ${n} x ${escCtl(r)}`);
  const shown = [...tok].sort((a, b) => Number(!/near match/.test(a.reason)) - Number(!/near match/.test(b.reason))).slice(0, 20);
  for (const m of shown) console.log(`    - ${escCtl(m.file)}:L${m.line} [${m.ruleId}] ${escCtl(m.reason.slice("token fix: ".length))}`);
  if (tok.length > shown.length) console.log(`    - ... ${tok.length - shown.length} more in --json manualSkipped`);
}

function isGateProfileDemotion(demotedBy) {
  return typeof demotedBy === "string" && demotedBy.startsWith("profile:") && !demotedBy.startsWith("profile:config");
}

function hasSymlinkSegmentWithinRoot(rootDir, candidatePath) {
  const ciFs = process.platform === "darwin" || process.platform === "win32";
  const absRoot = resolve(rootDir);
  const absCand = resolve(candidatePath);
  const relRaw = relative(ciFs ? absRoot.toLowerCase() : absRoot, ciFs ? absCand.toLowerCase() : absCand);
  const relNorm = slashPath(relRaw);
  if (!relNorm || relNorm === ".." || relNorm.startsWith("../") || isAbsolute(relNorm)) return false;
  const relSegCount = relRaw.split(sep).filter(Boolean).length;
  if (relSegCount === 0) return false;
  const actualSegs = absCand.split(sep).filter(Boolean).slice(-relSegCount);
  let cur = absRoot;
  for (const seg of actualSegs) {
    cur = join(cur, seg);
    try {
      if (lstatSync(cur).isSymbolicLink()) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function canonicalizeSingleFileLeafCase(absPath) {
  if (!(process.platform === "darwin" || process.platform === "win32")) return absPath;
  if (!existsSync(absPath)) return absPath;
  try {
    if (!statSync(absPath).isFile()) return absPath;
    const parent = dirname(absPath);
    const leaf = basename(absPath);
    const entries = readdirSync(parent);
    if (entries.includes(leaf)) return absPath;
    const leafLow = leaf.toLowerCase();
    const ciMatch = entries.find((n) => n.toLowerCase() === leafLow);
    return ciMatch ? join(parent, ciMatch) : absPath;
  } catch {
    return absPath;
  }
}

function resolveFloorMaxFileBytes(options = {}) {
  const rawEnvMax = String(process.env.DSAF_MAX_FILE_BYTES ?? "").trim();
  const envMax = rawEnvMax !== "" && Number.isFinite(Number(rawEnvMax)) && Number(rawEnvMax) >= 0 ? Number(rawEnvMax) : undefined;
  const maxSizeLockedUnset =
    Boolean(options.config?.locked?.includes("maxFileSize")) &&
    (options.config?.maxFileSize === undefined || options.config?.maxFileSize === null);
  return options.maxFileBytes !== undefined && options.maxFileBytes !== null
    ? options.maxFileBytes
    : options.config?.maxFileSize ?? (maxSizeLockedUnset ? undefined : envMax);
}

function evaluateDesignMdOrderState(absTarget, startDir, targetIsDir, rootCheckBase, rootContexts, getRulesContextsForDir, reqMaxFileBytes, options) {
  if (options.config?.rules?.["dsaf/design-md-section-order"] === "off") return null;
  const dmIgnorePred = options.config?.ignores?.length ? ignoreMatcher(options.config) : null;
  const dmCfgDir = canonPathSimple(options.config?.path ? dirname(options.config.path) : startDir);
  let dmCandidates = [];
  if (targetIsDir) {
    let dirEntries = null;
    try {
      dirEntries = readdirSync(absTarget);
    } catch {
      dirEntries = null;
    }
    if (dirEntries) {
      const exactUpper = dirEntries.filter((n) => n === "DESIGN.md");
      const exactLower = dirEntries.filter((n) => n === "design.md");
      const otherCase = dirEntries
        .filter((n) => n !== "DESIGN.md" && n !== "design.md" && n.toLowerCase() === "design.md")
        .sort((a, b) => a.localeCompare(b, "en"));
      dmCandidates = [...exactUpper, ...exactLower, ...otherCase].map((n) => join(absTarget, n));
    } else {
      dmCandidates = [join(absTarget, "DESIGN.md"), join(absTarget, "design.md")];
    }
  } else if (/(?:^|[\\/])design\.md$/i.test(absTarget)) {
    dmCandidates = [canonicalizeSingleFileLeafCase(absTarget)];
  }
  const seenDmCanon = new Set();
  const dmCi = process.platform === "darwin" || process.platform === "win32";
  for (const dmAbs of dmCandidates) {
    if (!existsSync(dmAbs) || !statSync(dmAbs).isFile()) continue;
    const dmReal = canonPathSimple(dmAbs);
    const dmKey = dmCi ? dmReal.toLowerCase() : dmReal;
    if (seenDmCanon.has(dmKey)) continue;
    seenDmCanon.add(dmKey);
    if (dmIgnorePred) {
      const relCfg = slashPath(relative(dmCfgDir, dmReal));
      if (relCfg && relCfg !== ".." && !relCfg.startsWith("../") && !isAbsolute(relCfg) && dmIgnorePred(relCfg)) continue;
    }
    const dmLst = lstatSync(dmAbs);
    const dmRel = targetIsDir ? slashPath(relative(absTarget, dmAbs)) : basename(dmAbs);
    const escapes = targetIsDir && !isWithinRootDir(rootCheckBase, dmReal);
    const sym = dmLst.isSymbolicLink() || (targetIsDir && hasSymlinkSegmentWithinRoot(rootCheckBase, dmAbs));
    if (escapes || sym) {
      return { dmAbs, dmRel, unsafe: true, isProtected: false, oversized: false, orderFindings: [], origDm: null };
    }
    const checkDmProt = (c) =>
      !options.ignoreProtected &&
      [...rootContexts, ...getRulesContextsForDir(dirname(c))].some((ctx) => isProtectedPath(c, ctx));
    const isProtected = checkDmProt(dmAbs) || checkDmProt(dmReal);
    const dmMaxCap =
      typeof reqMaxFileBytes === "number" && Number.isFinite(reqMaxFileBytes) && reqMaxFileBytes > 0
        ? Math.min(reqMaxFileBytes, 5_000_000)
        : 5_000_000;
    if (dmLst.size > dmMaxCap) {
      return { dmAbs, dmRel, unsafe: false, isProtected, oversized: true, dmMaxCap, orderFindings: [], origDm: null };
    }
    const rawDm = readFileSync(dmAbs);
    const hasUtf16Bom = rawDm.length >= 2 && ((rawDm[0] === 0xff && rawDm[1] === 0xfe) || (rawDm[0] === 0xfe && rawDm[1] === 0xff));
    const hasNulHead = rawDm.subarray(0, 8192).includes(0);
    const decodedDm = decodeSourceBytes(rawDm);
    let origDm = null;
    let skipReason = null;
    if (decodedDm === null || hasUtf16Bom || hasNulHead) {
      skipReason = "binary or UTF-16 encoded file — review manually";
    } else {
      const hasUtf8Bom = rawDm.length >= 3 && rawDm[0] === 0xef && rawDm[1] === 0xbb && rawDm[2] === 0xbf;
      const rawNoBom = hasUtf8Bom ? rawDm.subarray(3) : rawDm;
      if (Buffer.compare(Buffer.from(decodedDm, "utf8"), rawNoBom) !== 0) {
        skipReason = "non-UTF-8 byte sequence — review manually";
      } else {
        origDm = hasUtf8Bom ? `\uFEFF${decodedDm}` : decodedDm;
      }
    }
    let dmReport = null;
    try {
      dmReport = auditDesignMd(dmAbs, { ...(targetIsDir ? { rootDir: absTarget } : {}), skipExternalRefs: true });
    } catch {}
    let orderFindings = (dmReport?.findings || []).filter((f) => f.ruleId === "dsaf/design-md-section-order");
    const dmProfile = options.profile || options.config?.profile || options.defaultProfile || DEFAULT_GATE_PROFILE;
    const dmRuleSet =
      options.ruleSet !== undefined && options.ruleSet !== null ? parseRuleSet(options.ruleSet) : parseRuleSet(options.config?.ruleSet);
    if (dmProfile !== "strict" || dmRuleSet) {
      orderFindings = applyGateProfile(orderFindings, dmProfile, { ruleSet: dmRuleSet, config: options.config });
    }
    if (options.config) {
      orderFindings = applyConfigRules(orderFindings, options.config);
    }
    if (options.waivers) {
      orderFindings = applyCentralWaivers(orderFindings, options.waivers, {
        allowFloorWaivers: Boolean(options.config?.allowFloorWaivers),
        profile: dmProfile,
        ruleSet: dmRuleSet,
        config: options.config,
        reportRoot: dmCfgDir,
        absPath: () => dmAbs,
      }).active;
    }
    orderFindings = orderFindings.filter((f) => f.ruleId === "dsaf/design-md-section-order");
    return { dmAbs, dmRel, unsafe: false, isProtected, oversized: false, orderFindings, origDm, skipReason, unreadable: decodedDm === null };
  }
  return null;
}

function isCentralWaiverRel(p) {
  const n = slashPath(String(p || ""));
  return n === ".dsaf/waivers.json" || n.endsWith("/.dsaf/waivers.json");
}

const FLOOR_DEDUP_WAIVER_RULES = new Set(["dsaf/floor-waiver-rejected", "dsaf/waiver-reason-weak"]);
function floorDedupKey(f) {
  if (f.ruleId === "dsaf/unused-ignore" || f.ruleId === "dsaf/waiver-malformed" || FLOOR_DEDUP_WAIVER_RULES.has(f.ruleId)) {
    const targetRule = f.targetRuleId || f.message?.match(/'(dsaf\/[^']+)'/)?.[1] || "";
    return `${f.file}:${f.line}:${f.ruleId}:${targetRule}`;
  }
  return `${f.file}:${f.line}:${f.ruleId}`;
}

function countExtraScanTargetFloor(scanActive, checkActive, floorFiles = null) {
  const checkFloorCounts = new Map();
  for (const f of checkActive || []) {
    if (!f || f.tier !== "floor" || isCentralWaiverRel(f.file)) continue;
    const k = floorDedupKey(f);
    checkFloorCounts.set(k, (checkFloorCounts.get(k) || 0) + 1);
  }
  let extra = 0;
  for (const sf of scanActive || []) {
    if (!sf || sf.tier !== "floor" || isCentralWaiverRel(sf.file)) continue;
    const k = floorDedupKey(sf);
    const rem = checkFloorCounts.get(k) || 0;
    if (rem > 0) {
      checkFloorCounts.set(k, rem - 1);
      continue;
    }
    extra++;
    if (floorFiles && sf.file) floorFiles.add(sf.file);
  }
  return extra;
}

function resolveFloorOptions(absTarget, options = {}) {
  if (!existsSync(absTarget)) return options;
  let effectiveConfig = options.config;
  if (effectiveConfig === undefined) {
    effectiveConfig = loadEffectiveConfig(absTarget);
  }
  syncCustomRules(effectiveConfig ?? null);
  let effectiveWaivers = options.waivers;
  if (effectiveWaivers === undefined) {
    const waiverCustomRules = collectWaiverCustomRules([absTarget], effectiveConfig?.customRules);
    effectiveWaivers = loadWaivers(
      absTarget,
      waiverCustomRules.length > 0 ? { customRules: waiverCustomRules } : undefined
    );
  }
  if (effectiveConfig === options.config && effectiveWaivers === options.waivers) {
    return options;
  }
  return {
    ...options,
    config: effectiveConfig,
    waivers: effectiveWaivers,
  };
}

const HARDLINK_SKIP_REASON = "hardlinked file: writing it would change its other names too; fix by hand";

// The bytes a plan was made from, for writeFilePlans. Under a symbol, so that a dry run's JSON does not carry them.
const PLANNED_FROM = Symbol("plannedFrom");
const plannedFrom = (buf) => ({ [PLANNED_FROM]: buf });

export function planFloorFixes(target = ".", options = {}) {
  const rawAbsTarget = resolve(target);
  const absTarget = canonicalizeSingleFileLeafCase(rawAbsTarget);
  const effectiveTarget = absTarget !== rawAbsTarget ? absTarget : target;
  const effOptions = resolveFloorOptions(absTarget, options);
  options = effOptions;
  const startDir = existsSync(absTarget) && statSync(absTarget).isFile() ? dirname(absTarget) : absTarget;
  const rootContexts = options.ignoreProtected ? [] : findRulesContexts(startDir, startDir);
  const dirRulesCache = new Map();
  const getRulesContextsForDir = (dir) => {
    if (dirRulesCache.has(dir)) return dirRulesCache.get(dir);
    const ctxs = findRulesContexts(dir, startDir);
    dirRulesCache.set(dir, ctxs);
    return ctxs;
  };
  const lang = resolveLangOption(options.lang);
  const normalizedRules = [];
  if (Array.isArray(options.rules)) {
    for (const r of options.rules) {
      const rawR = String(r ?? "").trim().toLowerCase();
      if (!rawR) {
        throw new Error(`Invalid --rule '${r}'. Expected one of: ${[...ALLOWED_FIXED_RULES].join(", ")}`);
      }
      const norm = rawR.includes("/") ? rawR : `dsaf/${rawR}`;
      if (!ALLOWED_FIXED_RULES.has(norm)) {
        throw new Error(`Unknown --rule '${r}'. Expected one of: ${[...ALLOWED_FIXED_RULES].join(", ")}`);
      }
      normalizedRules.push(norm);
    }
  }
  const ruleFilter = normalizedRules.length > 0 ? new Set(normalizedRules) : null;
  let maxFiles = Infinity;
  if (options.maxFiles !== undefined) {
    if (typeof options.maxFiles !== "number" || (options.maxFiles !== Infinity && (!Number.isInteger(options.maxFiles) || options.maxFiles < 0))) {
      throw new Error(`Invalid maxFiles budget '${options.maxFiles}'. Expected a non-negative integer.`);
    }
    maxFiles = options.maxFiles;
  }

  const reqMaxFileBytes = resolveFloorMaxFileBytes(options);
  const externalCssBlocks = options.dsCss === false ? [] : discoverExternalDsCss(startDir, options.dsCss ?? []);
  const baseline = checkTarget(effectiveTarget, {
    tier: "all",
    dsCss: options.dsCss,
    config: options.config,
    waivers: options.waivers,
    profile: options.profile,
    defaultProfile: options.defaultProfile,
    ruleSet: options.ruleSet,
    ...(options.gateVendored !== undefined ? { gateVendored: options.gateVendored } : {}),
    ...(options.rtl ? { rtl: true } : {}),
    ...(reqMaxFileBytes !== undefined && reqMaxFileBytes !== null ? { maxFileBytes: reqMaxFileBytes } : {}),
    ...(options.fileTimeoutMs !== undefined ? { fileTimeoutMs: options.fileTimeoutMs } : {}),
  });
  const uiFiles = collectUiFiles(effectiveTarget, { config: options.config });
  const absByRel = new Map(uiFiles.map((f) => [f.rel, f.full]));

  const floorFiles = new Set();
  const findingsByFile = new Map();
  for (const f of baseline.active) {
    if (isCentralWaiverRel(f.file)) continue;
    if (f.tier === "floor") floorFiles.add(f.file);
    if (TOKEN_FIX_RULES.has(f.ruleId)) continue; // token findings come from the token scan below
    const downgradedByConfig = options.config?.rules?.[f.ruleId] === "warn";
    // A rule named with --rule is planned even when the gate profile reports it at Reflex (for example
    // a11y-positive-tabindex under wcag22-aa): naming it is the request. A config or rule-set demotion still excludes it.
    const namedDespiteProfile = Boolean(ruleFilter?.has(f.ruleId) && isGateProfileDemotion(f.demotedBy));
    const keepForFix =
      f.tier === "floor" ||
      ((!f.demotedBy || namedDespiteProfile) && !downgradedByConfig && ALLOWED_FIXED_RULES.has(f.ruleId) && (!ruleFilter || ruleFilter.has(f.ruleId)));
    if (!keepForFix) continue;
    if (!findingsByFile.has(f.file)) findingsByFile.set(f.file, []);
    findingsByFile.get(f.file).push(f);
  }

  // Token replacement: hardcoded-color and named-color findings come from the token scan, which computes the
  // `tokenFix` marker (token-fix.mjs). They are Reflex by nature, so a config "warn" does not exclude them; a profile
  // or rule-set demotion, a config "off" and waivers do. Also run scanTarget unconditionally for Floor-promoted
  // scanTarget-only findings (e.g. dsaf/named-color at "error") so beforeFloor and filesWithFloor stay accurate.
  const tokenRulesWanted = [...TOKEN_FIX_RULES].filter((r) => !ruleFilter || ruleFilter.has(r));
  const tokenScan = scanTarget(effectiveTarget, {
    dsCss: options.dsCss === false ? [] : options.dsCss,
    config: options.config || null,
    profile: options.profile,
    defaultProfile: options.defaultProfile,
    ruleSet: options.ruleSet,
    applyGatePolicy: true,
    ...(options.gateVendored !== undefined ? { gateVendored: options.gateVendored } : {}),
    ...(options.waivers ? { waivers: options.waivers } : {}),
    ...(options.rtl ? { rtl: true } : {}),
    ...(reqMaxFileBytes !== undefined && reqMaxFileBytes !== null ? { maxFileBytes: reqMaxFileBytes } : {}),
  });
  const effectiveGateVendored = options.gateVendored !== undefined ? Boolean(options.gateVendored) : options.config?.gateVendored === true;
  let scanActive = tokenScan?.ciFindings?.active || [];
  if (!effectiveGateVendored && baseline.vendoredFiles?.size > 0 && scanActive.length > 0) {
    const vendClone = new Map([...baseline.vendoredFiles.entries()].map(([k, v]) => [k, { ...v }]));
    scanActive = applyVendoredDemotion(scanActive, vendClone, { config: options.config || null }).findings;
  }
  const extraTokenFloorCount = countExtraScanTargetFloor(scanActive, baseline.active || [], floorFiles);
  if (tokenRulesWanted.length > 0) {
    const tokenFindings = scanActive.filter((f) => tokenRulesWanted.includes(f.ruleId));
    for (const f of tokenFindings) {
      if (f.demotedBy || isCentralWaiverRel(f.file) || !absByRel.has(f.file)) continue;
      if (!f.tokenFix && !ruleFilter) continue;
      if (!findingsByFile.has(f.file)) findingsByFile.set(f.file, []);
      findingsByFile.get(f.file).push(f);
    }
  }

  const focusVarIsColor = memo(() => isFocusVarColor(uiFiles, externalCssBlocks, reqMaxFileBytes ?? 10_000_000));
  let filePlans;
  let protectedSkipped;
  let manualSkipped;

  const targetIsDir = existsSync(absTarget) && statSync(absTarget).isDirectory();
  const rootCheckBase = targetIsDir ? absTarget : dirname(absTarget);

  // What a transition animates depends on the other rules, also on those that this run changes. So the plan is made again
  // with the planned texts until they stay the same: a second run then reads the same rules and decides the same.
  const planByFile = new Map();
  const planFiles = (planned) => {
    const targetCss = memo(() => readTargetCss(uiFiles, externalCssBlocks, reqMaxFileBytes ?? 10_000_000, absTarget, planned));
    filePlans = [];
    protectedSkipped = [];
    manualSkipped = [];
    for (const [relOrPath, findings] of findingsByFile.entries()) {
      const absFile = absByRel.get(relOrPath) || resolve(relOrPath);
      let lst = null;
      try {
        lst = lstatSync(absFile);
      } catch {
        continue;
      }
      if (!existsSync(absFile) || !statSync(absFile).isFile()) continue;
      const realFile = canonPathSimple(absFile);
      const escapesTargetRoot = targetIsDir && !isWithinRootDir(rootCheckBase, realFile);
      const traversesSymlink = lst.isSymbolicLink() || (targetIsDir && hasSymlinkSegmentWithinRoot(rootCheckBase, absFile));
      const checkProtect = (cand) =>
        !options.ignoreProtected &&
        [...rootContexts, ...getRulesContextsForDir(dirname(cand))].some((ctx) => isProtectedPath(cand, ctx));
      const isProtected = checkProtect(absFile) || checkProtect(realFile);
      if (isProtected || escapesTargetRoot || traversesSymlink) {
        const reason = isProtected
          ? "protectedFiles match in .dsaf/rules.json"
          : escapesTargetRoot
          ? "symlink target escapes target root"
          : "refusing to modify file via symlink";
        protectedSkipped.push({ file: relOrPath, findingsCount: findings.length, reason });
        continue;
      }
      if (targetIsDir && !isWithinRootDir(absTarget, absFile)) {
        protectedSkipped.push({ file: relOrPath, findingsCount: findings.length, reason: "path escapes target root" });
        continue;
      }
      const isFinal = planByFile.has(relOrPath) && !findings.some((f) => f.ruleId === "dsaf/no-transition-all");
      const plan = isFinal ? planByFile.get(relOrPath) : buildFileFixPlan(absFile, relOrPath, findings, ruleFilter, externalCssBlocks, reqMaxFileBytes, {
        allowNear: Boolean(options.allowNear),
        lang,
        companionIndex: baseline.companionIndex,
        config: options.config,
        profile: options.profile,
        ruleSet: options.ruleSet,
        rtl: Boolean(options.rtl),
        targetCss,
        focusVarIsColor,
      });
      planByFile.set(relOrPath, plan);
      if (!plan) continue;
      if (plan.changed && lst.nlink > 1) {
        for (const p of plan.patches) manualSkipped.push({ file: relOrPath, line: p.line, ruleId: p.ruleId, reason: HARDLINK_SKIP_REASON });
        continue;
      }
      if (plan.skipped.length > 0) {
        const postLineSym = Symbol.for("dsaf.fixFloor.postLine");
        for (const s of plan.skipped) {
          const entry = { file: relOrPath, ...s };
          if (typeof s[postLineSym] === "number") {
            Object.defineProperty(entry, postLineSym, {
              value: s[postLineSym],
              enumerable: false,
              configurable: true,
              writable: true,
            });
          }
          manualSkipped.push(entry);
        }
      }
      if (plan.changed) {
        if (filePlans.length < maxFiles) {
          filePlans.push(plan);
        } else {
          manualSkipped.push({ file: relOrPath, ruleId: "budget", line: 0, reason: `exceeded maxFiles=${maxFiles} cap` });
        }
      }
    }
  };
  const plannedTexts = () => new Map(filePlans.map((p) => [canonPathSimple(p.file), p.newContent.replace(/^\ufeff/, "")]));
  planFiles(new Map());
  if ([...findingsByFile.values()].flat().some((f) => f.ruleId === "dsaf/no-transition-all" && (!ruleFilter || ruleFilter.has(f.ruleId)))) {
    let texts = new Map();
    for (let round = 0; round < 4; round++) {
      const now = plannedTexts();
      if (now.size === texts.size && [...now].every(([file, text]) => texts.get(file) === text)) break;
      texts = now;
      planFiles(texts);
    }
  }

  // Optional DESIGN.md section-order deterministic auto-fix & Floor/requested accounting
  const dmState = evaluateDesignMdOrderState(absTarget, startDir, targetIsDir, rootCheckBase, rootContexts, getRulesContextsForDir, reqMaxFileBytes, options);
  const dmFloorFindings = dmState ? dmState.orderFindings.filter((f) => f.tier === "floor") : [];
  if (dmFloorFindings.length > 0 && dmState) {
    floorFiles.add(dmState.dmRel);
  }
  if (dmState && (!ruleFilter || ruleFilter.has("dsaf/design-md-section-order"))) {
    const plannableOrder = dmState.orderFindings.filter((f) => {
      const downgradedByConfig = options.config?.rules?.[f.ruleId] === "warn";
      const namedDespiteProfile = Boolean(ruleFilter?.has(f.ruleId) && isGateProfileDemotion(f.demotedBy));
      return (
        f.tier === "floor" ||
        ((!f.demotedBy || namedDespiteProfile) && !downgradedByConfig && ALLOWED_FIXED_RULES.has(f.ruleId) && (!ruleFilter || ruleFilter.has(f.ruleId)))
      );
    });
    if (dmState.unsafe) {
      protectedSkipped.push({ file: dmState.dmRel, findingsCount: 1, reason: "protectedFiles or symlink safety" });
    } else if (dmState.isProtected) {
      if (plannableOrder.length > 0 || dmState.oversized || dmState.unreadable) {
        protectedSkipped.push({ file: dmState.dmRel, findingsCount: plannableOrder.length || 1, reason: "protectedFiles match in .dsaf/rules.json" });
      }
    } else if (dmState.oversized) {
      manualSkipped.push({
        file: dmState.dmRel,
        ruleId: "size",
        line: 0,
        reason: `exceeded maxFileBytes=${dmState.dmMaxCap}`,
      });
    } else if (plannableOrder.length > 0) {
      if (dmState.origDm === null) {
        for (const of of plannableOrder) {
          manualSkipped.push({
            file: dmState.dmRel,
            ruleId: of.ruleId,
            line: of.line || 1,
            reason: dmState.skipReason || "binary or UTF-16 encoded file — review manually",
          });
        }
      } else {
        const reorderRes = fixSectionOrderDetailed(dmState.origDm);
        const reorderedDm = reorderRes.text;
        if (reorderRes.refused) {
          for (const of of plannableOrder) {
            manualSkipped.push({
              file: dmState.dmRel,
              ruleId: of.ruleId,
              line: of.line || 1,
              reason: `section reorder refused: ${reorderRes.reason} would hide or swallow later sections; reorder by hand`,
            });
          }
        }
        const fixedDm =
          dmState.origDm.startsWith("\uFEFF") && !reorderedDm.startsWith("\uFEFF")
            ? `\uFEFF${reorderedDm}`
            : reorderedDm;
        if (!reorderRes.refused && fixedDm !== dmState.origDm) {
          if (lstatSync(dmState.dmAbs).nlink > 1) {
            for (const of of plannableOrder) manualSkipped.push({ file: dmState.dmRel, ruleId: of.ruleId, line: of.line || 1, reason: HARDLINK_SKIP_REASON });
          } else if (filePlans.length < maxFiles) {
            filePlans.push({
              ...plannedFrom(Buffer.from(dmState.origDm, "utf8")),
              file: dmState.dmAbs,
              rel: dmState.dmRel,
              changed: true,
              patchCount: plannableOrder.length,
              patches: plannableOrder.map((of) => ({
                ruleId: "dsaf/design-md-section-order",
                line: of.line || 1,
                summary: `Reordered section '## ${sectionOrderTitle(of)}' to canonical DESIGN.md order`,
              })),
              skipped: [],
              newContent: fixedDm,
            });
          } else {
            manualSkipped.push({ file: dmState.dmRel, ruleId: "budget", line: 0, reason: `exceeded maxFiles=${maxFiles} cap` });
          }
        }
      }
    } else if (
      dmState.origDm === null &&
      dmState.unreadable &&
      options.config?.rules?.["dsaf/design-md-section-order"] !== "warn" &&
      options.config?.rules?.["dsaf/design-md-section-order"] !== "off"
    ) {
      manualSkipped.push({
        file: dmState.dmRel,
        ruleId: "dsaf/design-md-section-order",
        line: 0,
        reason: dmState.skipReason || "binary or UTF-16 encoded file — review manually",
      });
    }
  }

  return {
    version: FIX_VERSION,
    target: absTarget,
    dryRun: true,
    beforeFloor: baseline.counts.floor + dmFloorFindings.length + extraTokenFloorCount,
    filesWithFloor: floorFiles.size,
    filesPlanned: filePlans.length,
    patchesPlanned: filePlans.reduce((n, f) => n + f.patchCount, 0),
    protectedSkipped,
    manualSkipped,
    files: filePlans,
  };
}

/**
 * Writes the files of a plan. A file whose bytes are no longer the ones the plan was made from (an editor saved it in
 * the meantime) is left alone and returned in `stale`: writing the planned text would drop that edit.
 */
export function writeFilePlans(plan, { backup = false } = {}) {
  const modified = [];
  const backups = [];
  const stale = [];
  const failed = [];
  const pathExistsAnyType = (p) => {
    try {
      lstatSync(p);
      return true;
    } catch (err) {
      if (err?.code === "ENOENT") return false;
      throw err;
    }
  };
  const targetIsDir = existsSync(plan.target) && statSync(plan.target).isDirectory();
  const rootCheckBase = targetIsDir ? plan.target : dirname(plan.target);
  const unwritten = (fp, reason) => fp.patches.map((p) => ({ file: fp.rel, ruleId: p.ruleId, line: p.line, reason }));
  const staleEntries = (fp, what) => unwritten(fp, `${what} since planning; run dsaf fix again`);
  // Preflight all targets for symlinks/hardlinks before creating any backup or mutating earlier files
  const present = plan.files.filter((fp) => {
    if (!pathExistsAnyType(fp.file)) {
      for (const item of staleEntries(fp, "file removed")) stale.push(item);
      return false;
    }
    const fpLst = lstatSync(fp.file);
    if (fpLst.isSymbolicLink() || hasSymlinkSegmentWithinRoot(rootCheckBase, fp.file)) {
      throw new Error(`Refusing to overwrite symlinked file: ${fp.file}`);
    }
    if (fpLst.nlink > 1) {
      throw new Error(`Refusing to overwrite hardlinked file: ${fp.file}`);
    }
    return true;
  });
  const writeOne = (fp) => {
    let origBuf;
    let origMode = 0o644;
    const bFd = openSync(fp.file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
    try {
      const bSt = fstatSync(bFd);
      if (!bSt.isFile()) throw new Error(`Refusing to overwrite non-regular file: ${fp.file}`);
      if (bSt.nlink > 1) throw new Error(`Refusing to overwrite hardlinked file: ${fp.file}`);
      origMode = bSt.mode & 0o777;
      origBuf = readFileSync(bFd);
    } finally {
      closeSync(bFd);
    }
    if (!origBuf.equals(fp[PLANNED_FROM])) {
      for (const item of staleEntries(fp, "file changed")) stale.push(item);
      return;
    }
    let bakPath = null;
    if (backup) {
      bakPath = `${fp.file}.dsaf.bak`;
      if (pathExistsAnyType(bakPath)) {
        const stamp = Date.now();
        let n = 0;
        do {
          bakPath = `${fp.file}.dsaf.${stamp}${n > 0 ? `-${n}` : ""}.bak`;
          n++;
        } while (pathExistsAnyType(bakPath));
      }
      writeFileSync(bakPath, origBuf, { flag: "wx", mode: origMode });
    }
    try {
      writeValidatedOutputFile(fp.file, fp.newContent, { label: fp.rel, rootDir: rootCheckBase });
    } catch (err) {
      if (bakPath) rmSync(bakPath, { force: true }); // A copy of a file that did not change.
      throw err;
    }
    if (bakPath) backups.push(bakPath);
    modified.push({ file: fp.rel, patchesApplied: fp.patchCount, patches: fp.patches });
  };
  // A file that cannot be written (read-only directory, full disk) must not hide which files were, nor stop the rest.
  for (const fp of present) {
    try {
      writeOne(fp);
    } catch (err) {
      failed.push(...unwritten(fp, `not written: ${err?.code || safeErr(err)}${backup ? " (the file or its backup)" : ""}`));
    }
  }
  return { modified, backups, stale, failed };
}

export function applyFloorFixes(target = ".", options = {}) {
  const rawAbsTarget = resolve(target);
  const absTarget = canonicalizeSingleFileLeafCase(rawAbsTarget);
  const effectiveTarget = absTarget !== rawAbsTarget ? absTarget : target;
  const effOptions = resolveFloorOptions(absTarget, options);
  options = effOptions;
  const plan = planFloorFixes(effectiveTarget, options);
  if (options.dryRun) return plan;

  const { modified, backups, stale, failed } = writeFilePlans(plan, { backup: options.backup });
  const targetIsDir = existsSync(plan.target) && statSync(plan.target).isDirectory();
  const rootCheckBase = targetIsDir ? plan.target : dirname(plan.target);

  const postLineSym = Symbol.for("dsaf.fixFloor.postLine");
  const modifiedSet = new Set(modified.map((m) => m.file));
  const postManualSkipped = [...plan.manualSkipped, ...stale, ...failed].map((m) => ({
    ...m,
    line: modifiedSet.has(m.file) ? m[postLineSym] ?? m.line : m.line,
  }));

  const postRules = Array.isArray(options.rules) && options.rules.length > 0
    ? new Set(
        options.rules.map((r) => {
          const s = String(r ?? "").trim().toLowerCase();
          return s.includes("/") ? s : `dsaf/${s}`;
        })
      )
    : null;
  const post = checkTarget(effectiveTarget, {
    tier: postRules ? "all" : "floor",
    dsCss: options.dsCss,
    config: options.config,
    waivers: options.waivers,
    profile: options.profile,
    defaultProfile: options.defaultProfile,
    ruleSet: options.ruleSet,
    ...(options.gateVendored !== undefined ? { gateVendored: options.gateVendored } : {}),
    ...(options.rtl ? { rtl: true } : {}),
    ...(options.maxFileBytes !== undefined ? { maxFileBytes: options.maxFileBytes } : {}),
    ...(options.fileTimeoutMs !== undefined ? { fileTimeoutMs: options.fileTimeoutMs } : {}),
  });
  const reqMaxFileBytes = resolveFloorMaxFileBytes(options);
  const startDir = existsSync(plan.target) && statSync(plan.target).isFile() ? dirname(plan.target) : plan.target;
  const rootContexts = options.ignoreProtected ? [] : findRulesContexts(startDir, startDir);
  const dirRulesCache = new Map();
  const getRulesContextsForDir = (dir) => {
    if (dirRulesCache.has(dir)) return dirRulesCache.get(dir);
    const ctxs = findRulesContexts(dir, startDir);
    dirRulesCache.set(dir, ctxs);
    return ctxs;
  };
  const postDmState = evaluateDesignMdOrderState(plan.target, startDir, targetIsDir, rootCheckBase, rootContexts, getRulesContextsForDir, reqMaxFileBytes, options);
  const postDmFloor = postDmState ? postDmState.orderFindings.filter((f) => f.tier === "floor").length : 0;

  const postTokScan = scanTarget(effectiveTarget, {
    dsCss: options.dsCss === false ? [] : options.dsCss,
    config: options.config || null,
    profile: options.profile,
    defaultProfile: options.defaultProfile,
    ruleSet: options.ruleSet,
    applyGatePolicy: true,
    ...(options.gateVendored !== undefined ? { gateVendored: options.gateVendored } : {}),
    ...(options.waivers ? { waivers: options.waivers } : {}),
    ...(options.rtl ? { rtl: true } : {}),
    ...(reqMaxFileBytes !== undefined && reqMaxFileBytes !== null ? { maxFileBytes: reqMaxFileBytes } : {}),
  });
  const effectiveGateVendored = options.gateVendored !== undefined ? Boolean(options.gateVendored) : options.config?.gateVendored === true;
  let postScanActive = postTokScan?.ciFindings?.active || [];
  if (!effectiveGateVendored && post.vendoredFiles?.size > 0 && postScanActive.length > 0) {
    const postVendClone = new Map([...post.vendoredFiles.entries()].map(([k, v]) => [k, { ...v }]));
    postScanActive = applyVendoredDemotion(postScanActive, postVendClone, { config: options.config || null }).findings;
  }
  const postExtraTokenFloor = countExtraScanTargetFloor(postScanActive, post.active || []);

  let requestedRemaining;
  if (postRules) {
    const hookRemList = (post.active || []).filter((f) => {
      if (!postRules.has(f.ruleId) || f.tier === "finish") return false;
      if (TOKEN_FIX_RULES.has(f.ruleId)) return false;
      if (f.tier === "floor") return true;
      const downgradedByConfig = options.config?.rules?.[f.ruleId] === "warn";
      const namedDespiteProfile = isGateProfileDemotion(f.demotedBy);
      return (!f.demotedBy || namedDespiteProfile) && !downgradedByConfig;
    });
    requestedRemaining = hookRemList.length;
    if ([...postRules].some((r) => TOKEN_FIX_RULES.has(r))) {
      const tokRem = postScanActive.filter((f) => postRules.has(f.ruleId) && !f.demotedBy);
      requestedRemaining += tokRem.length;
    }
    if (postRules.has("dsaf/design-md-section-order") && postDmState) {
      const dmRem = postDmState.orderFindings.filter((f) => {
        if (f.tier === "finish") return false;
        if (f.tier === "floor") return true;
        const downgradedByConfig = options.config?.rules?.[f.ruleId] === "warn";
        const namedDespiteProfile = isGateProfileDemotion(f.demotedBy);
        return (!f.demotedBy || namedDespiteProfile) && !downgradedByConfig;
      });
      requestedRemaining += dmRem.length;
    }
  }
  const resObj = {
    version: FIX_VERSION,
    target: plan.target,
    dryRun: false,
    beforeFloor: plan.beforeFloor,
    afterFloor: post.counts.floor + postDmFloor + postExtraTokenFloor,
    filesModified: modified.length,
    patchesApplied: modified.reduce((n, f) => n + f.patchesApplied, 0),
    backups,
    protectedSkipped: plan.protectedSkipped,
    manualSkipped: postManualSkipped,
    files: modified,
  };
  if (failed.length > 0) resObj.filesNotWritten = [...new Set(failed.map((f) => f.file))];
  if (typeof requestedRemaining === "number") {
    Object.defineProperty(resObj, "requestedRemaining", { value: requestedRemaining, enumerable: false });
  }
  return resObj;
}

// The self-test suite lives in fix-floor-selftest.mjs and is loaded only for --self-test, so normal fix runs never parse it.
async function runSelfTest() {
  let selfTest;
  try {
    selfTest = await import("./fix-floor-selftest.mjs");
  } catch (err) {
    if (err?.code !== "ERR_MODULE_NOT_FOUND" || !String(err.message).includes("fix-floor-selftest.mjs")) throw err;
    console.error("ERROR: dsaf fix --self-test needs fix-floor-selftest.mjs, and the self-test suites are not part of the published package. Run them from a repository checkout of cyberskill-official/dsaf.");
    return 2;
  }
  return selfTest.runSelfTest({
    FIX_MODULE_URL: import.meta.url,
    applyFloorFixes,
    buildOrderedFocusRingPrefix,
    hasSymlinkSegmentWithinRoot,
    isFaithfulPlan,
    isWithinRootDir,
    planFloorFixes,
    stripRawCondFromFocusArbitrary,
    writeFilePlans,
  });
}

// The CLI body is an async function, not a module-level block: a top-level await here would make this module
// asynchronous, and `require()` of an ES module fails for asynchronous modules.
async function runCli() {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        "dry-run": { type: "boolean", default: false },
        apply: { type: "boolean", default: false },
        backup: { type: "boolean", default: false },
        rule: { type: "string", multiple: true, default: [] },
        "max-files": { type: "string" },
        "ignore-protected": { type: "boolean", default: false },
        "allow-near": { type: "boolean", default: false },
        lang: { type: "string" },
        "ds-css": { type: "string", multiple: true, default: [] },
        profile: { type: "string" },
        "rule-set": { type: "string" },
        "max-file-size": { type: "string" },
        config: { type: "string" },
        json: { type: "boolean", default: false },
        "self-test": { type: "boolean", default: false },
        ...(process.argv.includes("--self-test") ? { filter: { type: "string" } } : {}), // read by sections-selftest.mjs
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(2);
  }

  if (values.help) {
    console.log(
      [
        `DSAF v${FIX_VERSION} — Safe Floor Auto-Remediator`,
        "Usage:",
        "  dsaf fix <target> [--dry-run] [--apply] [--backup] [--rule <id>] [--allow-near] [--lang <tag>] [--max-files <n>] [--max-file-size <bytes>] [--ignore-protected] [--ds-css <path>] [--profile wcag22-aa|wcag21-aa|design-system|strict] [--rule-set <version>] [--config <dsaf.config.json>] [--json] [--help]",
        "  dsaf fix --self-test",
        "",
        "Plans Floor fixes, every non-demoted finding of a fixable rule, and token replacements: a hardcoded color",
        "(dsaf/hardcoded-color, dsaf/named-color) in a stylesheet or a .vue/.svelte/.html <style> block becomes",
        "var(--token) when exactly one CSS custom property, defined at :root (or Tailwind @theme) to a static color,",
        "has the same value, nothing else in the project may give it another one, and the literal is a plain property",
        "value (not a string, comment, url(), var() fallback, token or theme block, or Sass/Less function argument).",
        "Skipped candidates are listed with the reason.",
        "  --rule <id>     Plan only this rule (repeatable), e.g. --rule hardcoded-color. A named rule is planned even",
        "                  when the gate profile reports it at Reflex.",
        `  ${TOKEN_FIX_NEAR_FLAG}    Also replace near color matches (the color changes slightly to the token's value).`,
        "  --lang <tag>    The language of the pages (en, vi, pt-BR ...): <html> without a lang gets it. Without this",
        "                  option dsaf/a11y-html-has-lang is listed as manual.",
      ].join("\n")
    );
    process.exit(0);
  }

  if (values["self-test"]) {
    process.exit(await runSelfTest());
  }

  if (positionals.length > 1) {
    console.error(`ERROR: Unexpected extra positional argument '${escCtl(positionals[1])}'. Pass a single <target>.`);
    process.exit(2);
  }
  const target = positionals[0];
  if (!target || !target.trim()) {
    console.error("ERROR: Non-empty <target> file or directory is required unless --self-test is passed.");
    process.exit(2);
  }
  const absCliTarget = canonicalizeSingleFileLeafCase(resolve(target));
  if (!existsSync(absCliTarget)) {
    console.error(`ERROR: Target not found: ${escCtl(absCliTarget)}`);
    process.exit(2);
  }
  for (const val of values["ds-css"] || []) {
    if (typeof val !== "string" || !val.trim() || val.split(",").some((s) => !s.trim())) {
      console.error("ERROR: Option '--ds-css' requires non-empty file path(s).");
      process.exit(2);
    }
    const trimmedVal = val.trim();
    if (trimmedVal.startsWith("--") || trimmedVal === "-h") {
      console.error(`ERROR: Invalid value '${escCtl(val)}' for --ds-css (looks like a CLI flag; provide an explicit path instead).`);
      process.exit(2);
    }
  }
  if ((values["ds-css"] || []).length > 0) {
    try {
      const dsBase = statSync(absCliTarget).isDirectory() ? absCliTarget : dirname(absCliTarget);
      discoverExternalDsCss(dsBase, values["ds-css"]);
    } catch (err) {
      console.error(`ERROR: ${safeErr(err)}`);
      process.exit(2);
    }
  }
  for (const r of values.rule || []) {
    const rawR = String(r ?? "").trim().toLowerCase();
    const norm = rawR && !rawR.includes("/") ? `dsaf/${rawR}` : rawR;
    if (!rawR || !ALLOWED_FIXED_RULES.has(norm)) {
      console.error(`ERROR: Invalid --rule '${escCtl(r)}'. Expected one of: ${[...ALLOWED_FIXED_RULES].join(", ")}`);
      process.exit(2);
    }
  }
  let maxFiles = Infinity;
  if (values["max-files"] !== undefined) {
    if (!/^\d+$/.test(values["max-files"].trim())) {
      console.error(`ERROR: Invalid --max-files '${escCtl(values["max-files"])}'. Expected a non-negative integer.`);
      process.exit(2);
    }
    maxFiles = Number.parseInt(values["max-files"].trim(), 10);
  }

  try {
    if (values.profile !== undefined) assertGateProfile(values.profile);
    if (values["rule-set"] !== undefined) {
      if (!values["rule-set"].trim()) throw new Error("Option '--rule-set' cannot be empty. Expected a version such as 2026.12.");
      parseRuleSet(values["rule-set"]);
    }
    if (values.config !== undefined && (!values.config.trim() || values.config.trim().startsWith("--") || values.config.trim() === "-h")) {
      throw new Error(`Invalid --config value '${values.config}'.`);
    }
    const cfg = loadEffectiveConfig(absCliTarget, values.config !== undefined ? { configPath: resolve(values.config) } : undefined);
    noticeUnknownConfigIds(cfg);
    let reqMaxFileBytes;
    if (values["max-file-size"] !== undefined) {
      if (!/^\d+$/.test(values["max-file-size"].trim())) {
        throw new Error(`Invalid --max-file-size '${values["max-file-size"]}'. Expected a non-negative integer.`);
      }
      reqMaxFileBytes = Number.parseInt(values["max-file-size"].trim(), 10);
    }
    assertFlagsRespectLocks(cfg, { profile: values.profile, ruleSet: values["rule-set"], maxFileSize: reqMaxFileBytes }, "cli");
    if (values.apply && values["dry-run"]) {
      throw new Error("Options '--apply' and '--dry-run' cannot be used together.");
    }
    syncCustomRules(cfg ?? null);
    const waiverCustomRules = collectWaiverCustomRules([absCliTarget], cfg?.customRules);
    const waivers = loadWaivers(absCliTarget, waiverCustomRules.length > 0 ? { customRules: waiverCustomRules } : undefined);
    const cliRuleSet = values["rule-set"] !== undefined ? values["rule-set"] : cfg?.ruleSet;
    const doApply = Boolean(values.apply);

    const out = doApply
      ? applyFloorFixes(target, {
          dryRun: false,
          backup: values.backup,
          rules: values.rule,
          allowNear: values["allow-near"],
          lang: values.lang,
          maxFiles,
          ...(reqMaxFileBytes !== undefined ? { maxFileBytes: reqMaxFileBytes } : {}),
          ignoreProtected: values["ignore-protected"],
          dsCss: values["ds-css"],
          config: cfg,
          waivers,
          profile: values.profile,
          defaultProfile: DEFAULT_GATE_PROFILE,
          ruleSet: cliRuleSet,
        })
      : planFloorFixes(target, {
          rules: values.rule,
          allowNear: values["allow-near"],
          lang: values.lang,
          maxFiles,
          ...(reqMaxFileBytes !== undefined ? { maxFileBytes: reqMaxFileBytes } : {}),
          ignoreProtected: values["ignore-protected"],
          dsCss: values["ds-css"],
          config: cfg,
          waivers,
          profile: values.profile,
          defaultProfile: DEFAULT_GATE_PROFILE,
          ruleSet: cliRuleSet,
        });

    if (values.json) {
      console.log(JSON.stringify(out, null, 2));
    } else if (out.dryRun) {
      console.log(`DSAF_FIX v${FIX_VERSION} (DRY-RUN): beforeFloor=${out.beforeFloor} plannedFiles=${out.filesPlanned} plannedPatches=${out.patchesPlanned} protectedSkipped=${out.protectedSkipped.length}`);
      for (const f of out.files) {
        console.log(`  ${escCtl(f.rel)} (${f.patchCount} patch(es))`);
        for (const p of f.patches) console.log(`    - L${p.line} [${p.ruleId}] ${escCtl(p.summary)}`);
      }
      printManualSkips(out.manualSkipped);
      printTokenFixSkips(out.manualSkipped);
    } else {
      console.log(`DSAF_FIX v${FIX_VERSION} (APPLIED): beforeFloor=${out.beforeFloor} afterFloor=${out.afterFloor} filesModified=${out.filesModified} patchesApplied=${out.patchesApplied}`);
      printManualSkips(out.manualSkipped);
      printTokenFixSkips(out.manualSkipped);
    }
    if (out.filesNotWritten) {
      console.error(`ERROR: ${out.filesNotWritten.length} file(s) could not be written: ${escCtl(out.filesNotWritten.join(", "))}. The other fixes were applied.`);
      exitAfterStdoutFlush(3);
      return;
    }
    const exitFailCount = values.rule?.length > 0 && typeof out.requestedRemaining === "number" ? out.requestedRemaining : out.afterFloor;
    exitAfterStdoutFlush(out.dryRun || exitFailCount === 0 ? 0 : 1);
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(errorExitCode(err));
  }
}

if (isDirectCliEntry(import.meta.url)) {
  runCli().catch((err) => process.nextTick(() => { throw err; }));
}
