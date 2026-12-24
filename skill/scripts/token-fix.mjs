/**
 * DSAF token-replacement autofix: shared safety rules for `dsaf fix` and the `dsaf check` hint.
 *
 * A hardcoded color (`dsaf/hardcoded-color`, `dsaf/named-color`) is replaced with `var(--token)` only when:
 *   1. the literal equals the token's value (`scaleClass: "exact"`); `near` matches change the rendered color and
 *      are applied only with `--allow-near`;
 *   2. exactly one token has that value (no guessing between tokens that share it);
 *   3. the token is a CSS custom property defined at global scope (`:root`, `html`, `:host`, Tailwind `@theme`) to a
 *      static color, and its name occurs nowhere else in the project, in any type of text file that DSAF did not write,
 *      except where it is read or gets the same value (`findOtherTokenUses`). Every other occurrence (a theme block, a template, a script, an
 *      inline style, `@property`, a class) and every generated name that can match (`--#{$name}`, `--${name}`) may give
 *      it another value in some theme or state. A token of another file or `<style>` element is written as
 *      `var(--token, <literal>)`, since that one may not apply on the same page, and a `:host` token only counts
 *      in the stylesheet or element that defines it; an `@theme` token always keeps the literal as fallback, and is not used under a
 *      Tailwind `prefix()`. A `:root` in a Vue `<style scoped>` matches nothing and does not count;
 *   4. the literal is a value component of a real property declaration in a stylesheet or a `<style>` block, outside
 *      strings, comments, `url()`, `var()` fallbacks, token or theme blocks, and arguments of functions other than
 *      CSS gradients, `color-mix()`, `light-dark()` and `drop-shadow()` (Sass/Less functions such as `darken()`,
 *      `rgba(#fff, .5)` or `color.adjust()` need a literal at compile time).
 * `audit-tokens.mjs` computes rules 1 to 4 where it computes the token match and stores the result on the finding as
 * `tokenFix`; with `--rule` for the finding, `fix-floor.mjs` plans exactly the findings `isTokenFixPlannable` accepts and
 * re-checks the position on the file it is about to write, with the same functions. `findingFixPlannable` says it for a
 * plain `dsaf fix`, also for the rules of which only some findings are patched.
 * Zero external dependencies.
 */

import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { isDsafOutput } from "./config.mjs";
import { defaultExclusions } from "./lib/default-exclusions.mjs";
import { decodeSourceBytes } from "./lib/fs-safe.mjs";
import { extractRealStyleBlocks, hasSortedSpanAt, isCtrlParenAt, markupFileOptions, mergeSortedSpans, skipJsRegexInExpr, splitTopLevelCommas, stripCommentsPreservingLines } from "./lib/source-lexer.mjs";
import { COLOR_PROPERTIES, NAMED_COLORS } from "./rules/named-color.mjs";
import { extractSubjectSelector, isCssControlHoverWithoutDisabledGuard, splitTwColonSegmentsRaw, splitTwTokenParts, stripHoverGuard, stripNotPseudo } from "./dsaf-hook.mjs";

export const TOKEN_FIX_RULES = new Set(["dsaf/hardcoded-color", "dsaf/named-color"]);
export const TOKEN_FIX_NEAR_FLAG = "--allow-near";

const COLOR_PROPERTY_SET = new Set(COLOR_PROPERTIES);
const SAFE_WRAPPER_FN_RE = /^(?:-webkit-|-moz-|-o-)?(?:repeating-)?(?:linear|radial|conic)-gradient$|^(?:color-mix|light-dark|drop-shadow)$/;
const COLOR_FN_RE = /^(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)$/;
// At-rules whose declarations apply to matched elements like a top-level rule does.
const TRANSPARENT_AT_RULE_RE = /^@(?:media|supports|layer|container|scope|starting-style|document)\b/i;
const STYLE_FILE_RE = /\.(?:css|scss|pcss|postcss)$/i;
const MARKUP_FILE_RE = /\.(?:vue|svelte|html?)$/i;

/** True when `dsaf fix` with `--rule` for this finding replaces the color. */
export function isTokenFixPlannable(finding, { allowNear = false } = {}) {
  const tf = finding?.tokenFix;
  return Boolean(
    finding &&
      TOKEN_FIX_RULES.has(finding.ruleId) &&
      tf &&
      tf.safe === true &&
      typeof tf.replacement === "string" &&
      (tf.match === "exact" || (allowNear && tf.match === "near"))
  );
}

// Rules whose findings say, on their own, whether `dsaf fix` patches them (a rule-level `fixable` flag cannot):
// `dsaf/focus-outline-keyboard-only` and `dsaf/no-hover-on-disabled` through the form their message reports. Token
// findings are false: a plain `dsaf fix` lists them, and replaces only with `--rule`.
export const FOCUS_KEYBOARD_ONLY_RULE = "dsaf/focus-outline-keyboard-only";
export const HOVER_DISABLED_RULE = "dsaf/no-hover-on-disabled";
export const FINDING_LEVEL_FIX_RULES = new Set([...TOKEN_FIX_RULES, FOCUS_KEYBOARD_ONLY_RULE, HOVER_DISABLED_RULE]);

/**
 * True when `dsaf fix` patches this `dsaf/focus-outline-keyboard-only` finding: a Tailwind class or `@apply` token
 * whose utility is a ring (`focus:ring-2` becomes `focus-visible:ring-2`). CSS `:focus` rules and `focus:outline-*`
 * tokens are manual.
 */
export function isFocusKeyboardOnlyFixPlannable(finding) {
  if (finding?.ruleId !== FOCUS_KEYBOARD_ONLY_RULE) return false;
  const m = /utility `([^`\n]{1,300})` triggers on mouse click/.exec(String(finding.message || ""));
  if (!m) return false;
  const tok = m[1];
  const parts = splitTwTokenParts(tok);
  if (!parts.valid || !/^(?:inset-)?ring(?:-|$)/i.test(parts.core)) return false;
  const segs = splitTwColonSegmentsRaw(tok.slice(0, Math.max(0, parts.coreStart - 1)));
  return segs.some((s) => s.seg.replace(/^!+/, "").toLowerCase() === "focus");
}

/**
 * True when every flagged branch of the selector styles the hovered control itself. With `button:hover .tip`,
 * `button:hover + .tip`, `button:hover::after` or `:has(button:hover)` a rule styles something else, such as the text that
 * says why the control is disabled.
 */
export function stylesHoveredControl(selector) {
  const hovers = (text) => (text.match(/(?<!\\):hover(?![\w-])/gi) || []).length;
  return splitTopLevelCommas(stripHoverGuard(selector)).every((branch) => {
    if (!isCssControlHoverWithoutDisabledGuard(branch, true)) return true;
    const read = stripNotPseudo(branch);
    let subject = extractSubjectSelector(read);
    if (/::|(?<!\\):(?:before|after)(?![\w-])/i.test(subject) || !isCssControlHoverWithoutDisabledGuard(subject, true)) return false;
    // `:is(:hover, :focus)` is read as its list; what else is in parentheses, such as `:has(…)`, can be another element.
    subject = subject.replace(/:(?:is|where)\(((?:[^()\s>+~]|\s*,\s*)*)\)/gi, "$1");
    for (let prev = ""; prev !== subject; ) subject = (prev = subject).replace(/\([^()]*\)/g, "");
    return hovers(read) === hovers(subject);
  });
}

/**
 * Finding-level fix predicate shared by the `dsaf check` hint and the `dsaf fix` planner: true or false for the rules
 * in FINDING_LEVEL_FIX_RULES, null for other rules (only their rule-level `fixable` flag decides).
 */
export function findingFixPlannable(finding) {
  const id = finding?.ruleId;
  if (TOKEN_FIX_RULES.has(id)) return false;
  if (id === FOCUS_KEYBOARD_ONLY_RULE) return isFocusKeyboardOnlyFixPlannable(finding);
  if (id === HOVER_DISABLED_RULE) {
    const selector = /^CSS `:hover` selector `([^]*)` lacks `/.exec(String(finding.message || ""))?.[1];
    return selector !== undefined && stylesHoveredControl(selector); // Tailwind `hover:` classes are listed, never edited.
  }
  return null;
}

/** The literal a color finding reports: the first backticked span of its message. */
export function tokenFixLiteral(finding) {
  const m = /`([^`]{1,600})`/.exec(String(finding?.message || ""));
  return m ? m[1] : null;
}

const REGEX_PREFIX_KEYWORDS = new Set([
  "return", "case", "default", "throw", "typeof", "void", "delete",
  "in", "of", "instanceof", "new", "yield", "await", "else", "do",
]);

function hasFailedRegexPrefix(s, idx, failState) {
  const { failArr, base, lineEnd } = failState;
  if (!failArr) return false;
  let k = idx + 1;
  let inClass = false;
  while (k < lineEnd) {
    if (k >= base && (failArr[k - base] & (inClass ? 2 : 1))) return true;
    const rc = s[k];
    if (rc === "\\" && k + 1 < lineEnd) {
      k += 2;
      continue;
    }
    if (rc === "[") inClass = true;
    else if (rc === "]" && inClass) inClass = false;
    else if (!inClass && (rc === "/" || (rc === "<" && s[k + 1] === "/"))) break;
    k++;
  }
  return false;
}

function recordFailedRegexPrefix(s, idx, failState) {
  const { base, lineEnd } = failState;
  if (!failState.failArr) failState.failArr = new Uint8Array(Math.max(0, lineEnd - base));
  const failArr = failState.failArr;
  let k = idx + 1;
  let inClass = false;
  while (k < lineEnd) {
    const bit = inClass ? 2 : 1;
    if (k >= base) {
      if (failArr[k - base] & bit) break;
      failArr[k - base] |= bit;
    }
    const rc = s[k];
    if (rc === "\\" && k + 1 < lineEnd) {
      k += 2;
      continue;
    }
    if (rc === "[") inClass = true;
    else if (rc === "]" && inClass) inClass = false;
    else if (!inClass && (rc === "/" || (rc === "<" && /^<\/(?:[A-Za-z][A-Za-z0-9_.:-]*\s*>|>)/.test(s.slice(k, k + 48))))) {
      break;
    }
    k++;
  }
}

function skipBraceExprInTag(s, openIdx) {
  let depth = 0;
  let q = null;
  let lastSig = "{";
  let lastWord = "";
  const tplStack = [];
  const pStack = [];
  let failState = { base: openIdx, lineEnd: -1, failArr: null };
  for (let i = openIdx; i < s.length; ) {
    const ch = s[i];
    if (q) {
      if (ch === "\\" && i + 1 < s.length) {
        i += s[i + 1] === "\r" && s[i + 2] === "\n" ? 3 : 2;
        continue;
      }
      if (q === "`" && ch === "$" && s[i + 1] === "{") {
        tplStack.push(depth);
        q = null;
        depth++;
        lastSig = "{";
        lastWord = "";
        i += 2;
        continue;
      }
      if (ch === q || (q !== "`" && ch === "\n")) {
        q = null;
        if (ch !== "\n") {
          lastSig = ch;
          lastWord = "";
        }
      }
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      q = ch;
      i++;
      continue;
    }
    if (ch === "/" && s[i + 1] === "*") {
      const ce = s.indexOf("*/", i + 2);
      i = ce === -1 ? s.length : ce + 2;
      continue;
    }
    if (ch === "/" && s[i + 1] === "/") {
      const nl = s.indexOf("\n", i + 2);
      i = nl === -1 ? s.length : nl + 1;
      continue;
    }
    if (ch === "/") {
      const next = i + 1 < s.length ? s[i + 1] : "";
      if (next && next !== "/" && next !== "*" && next !== ">") {
        if (i >= failState.lineEnd) {
          const nl = s.indexOf("\n", i);
          failState = { base: i, lineEnd: nl === -1 ? s.length : nl, failArr: null };
        }
        if (!hasFailedRegexPrefix(s, i, failState)) {
          const reEnd = skipJsRegexInExpr(s, i, lastSig, openIdx + 1, true, false);
          if (reEnd !== -1) {
            lastSig = "/";
            lastWord = "";
            i = reEnd;
            continue;
          }
          const mayBeRegexStart =
            lastSig === "" ||
            lastSig === "control)" ||
            lastSig === "=>" ||
            (lastSig.length === 1 && /[=([,:;!&|?{}~+\-*%^<>]/.test(lastSig)) ||
            REGEX_PREFIX_KEYWORDS.has(lastWord);
          if (mayBeRegexStart) recordFailedRegexPrefix(s, i, failState);
        }
      }
      lastSig = "/";
      lastWord = "";
      i++;
      continue;
    }
    if (ch === "(") {
      pStack.push(isCtrlParenAt(s, i, openIdx + 1, false, true, false));
      lastSig = "(";
      lastWord = "";
      i++;
      continue;
    }
    if (ch === ")") {
      lastSig = pStack.length > 0 && pStack.pop() ? "control)" : ")";
      lastWord = "";
      i++;
      continue;
    }
    if (ch === "{") {
      depth++;
      lastSig = "{";
      lastWord = "";
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return i + 1;
      if (tplStack.length > 0 && depth === tplStack[tplStack.length - 1]) {
        tplStack.pop();
        q = "`";
        lastSig = "`";
        lastWord = "";
        i++;
        continue;
      }
      lastSig = "}";
      lastWord = "";
    } else if (/[A-Za-z_$]/.test(ch)) {
      let wEnd = i + 1;
      while (wEnd < s.length && /[\w$]/.test(s[wEnd])) wEnd++;
      lastWord = s.slice(i, wEnd);
      lastSig = s[wEnd - 1];
      i = wEnd;
      continue;
    } else if (!/\s/.test(ch)) {
      lastSig = ch === ">" && i > openIdx && s[i - 1] === "=" ? "=>" : ch;
      lastWord = "";
    }
    i++;
  }
  return s.length;
}

export function extractStyleOpenTagLang(openTag, { braceExprs = false, mustacheExprs = false } = {}) {
  const s = String(openTag || "");
  let i = 0;
  while (i < s.length && s[i] !== "<") i++;
  if (i < s.length && s[i] === "<") i++;
  while (i < s.length && !/[\s/>]/.test(s[i])) i++;
  let lang = null;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length || s[i] === ">") break;
    if (s[i] === "/") {
      i++;
      continue;
    }
    if ((braceExprs && s[i] === "{") || (mustacheExprs && s[i] === "{" && s[i + 1] === "{")) {
      i = skipBraceExprInTag(s, i);
      continue;
    }
    const nameStart = i;
    while (i < s.length && !/[\s=/>"']/.test(s[i]) && !((braceExprs || mustacheExprs) && s[i] === "{")) i++;
    if (i === nameStart) {
      i++;
      continue;
    }
    const attrName = s.slice(nameStart, i).toLowerCase();
    while (i < s.length && /\s/.test(s[i])) i++;
    let attrVal = "";
    if (i < s.length && s[i] === "=") {
      i++;
      while (i < s.length && /\s/.test(s[i])) i++;
      if (i < s.length && (s[i] === '"' || s[i] === "'")) {
        const q = s[i++];
        const valStart = i;
        while (i < s.length && s[i] !== q) i++;
        attrVal = s.slice(valStart, i);
        if (i < s.length && s[i] === q) i++;
      } else if ((braceExprs && s[i] === "{") || (mustacheExprs && s[i] === "{" && s[i + 1] === "{")) {
        const exprEnd = skipBraceExprInTag(s, i);
        attrVal = s.slice(i, exprEnd);
        i = exprEnd;
      } else {
        const valStart = i;
        while (i < s.length && !/[\s>]/.test(s[i])) i++;
        attrVal = s.slice(valStart, i);
      }
    }
    if (attrName === "lang" && lang === null) {
      lang = attrVal.trim().toLowerCase();
    }
  }
  return lang === null ? "css" : lang;
}

/** Stylesheet regions of a file the token fix may edit, or `unsupported` with a reason. */
export function tokenFixStyleRegions(raw, filePath) {
  const fp = String(filePath || "");
  if (/\.less$/i.test(fp)) {
    // Less is checked (through its SCSS projection) but never edited: variables, operations, guards and mixin
    // arguments make a literal swap unsafe without a Less parser.
    return { regions: [], unsupported: "Less files are not edited by the token fix; replace the literal by hand" };
  }
  if (STYLE_FILE_RE.test(fp)) {
    return { regions: [{ start: 0, end: raw.length, dialect: /\.scss$/i.test(fp) ? "scss" : "css" }] };
  }
  if (!MARKUP_FILE_RE.test(fp)) {
    return { regions: [], unsupported: "file type not covered by the token fix (stylesheets and <style> blocks in .vue, .svelte and .html only)" };
  }
  const markupOpts = {
    filePath: fp,
    isMarkupSfc: true,
    braceExprs: !/\.(?:html?|vue)$/i.test(fp),
    mustacheExprs: /\.vue$/i.test(fp),
    isAstro: false,
  };
  const clean = stripCommentsPreservingLines(raw, markupOpts);
  const regions = [];
  for (const [style, blk] of extractRealStyleBlocks(clean, null, markupOpts).entries()) {
    if (blk.isJsxStyle || blk.isDangerousHtml) continue;
    const openTag = raw.slice(blk.openStart, blk.openEnd);
    const lang = extractStyleOpenTagLang(openTag, markupOpts);
    if (!["css", "scss", "postcss", "pcss"].includes(lang)) continue;
    regions.push({ start: blk.bodyStart, end: blk.bodyEnd, dialect: lang === "scss" ? "scss" : "css", style });
  }
  return { regions };
}

function cssEscLen(text, i, end) {
  if (i + 2 < end && text[i + 1] === "\r" && text[i + 2] === "\n") return 3;
  return i + 1 < end ? 2 : 1;
}

function skipString(text, i, end) {
  const q = text[i];
  let k = i + 1;
  while (k < end && text[k] !== q && text[k] !== "\n") {
    k += text[k] === "\\" ? cssEscLen(text, k, end) : 1;
  }
  return Math.min(end, k + 1);
}

const SCSS_URL_SCHEME_RE =
  /(?:^|[^a-zA-Z0-9_$-])(?:https?|ftp|sftp|ftps|file|ws|wss|mailto|data|blob|chrome(?:-extension)?|moz-extension|edge|safari|about|app|vscode|capacitor|tauri|ionic|s3|gs|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|ssh|git|npm|yarn|pnpm|docker|oci|ircs?|ldaps?):$/i;

function isScssLineCommentStart(text, idx, endLimit = text.length) {
  if (idx + 1 >= endLimit || text[idx] !== "/" || text[idx + 1] !== "/") return false;
  if (idx > 0 && text[idx - 1] === ":") {
    const beforeColon = text.slice(Math.max(0, idx - 32), idx);
    if (SCSS_URL_SCHEME_RE.test(beforeColon) && idx + 2 < endLimit && /[A-Za-z0-9/[._~$-]/.test(text[idx + 2])) {
      return false;
    }
  }
  return true;
}

function stripCssOrScssFragment(str, dialect = "css", { maskStrings = false } = {}) {
  const out = [];
  for (let i = 0; i < str.length; ) {
    const c = str[i];
    if (c === "\\") {
      const e = i + cssEscLen(str, i, str.length);
      out.push(str.slice(i, e));
      i = e;
      continue;
    }
    if (c === '"' || c === "'") {
      const e = skipString(str, i, str.length);
      out.push(maskStrings ? " " : str.slice(i, e));
      i = e;
      continue;
    }
    if (c === "/" && str[i + 1] === "*") {
      const ce = str.indexOf("*/", i + 2);
      const e = ce === -1 ? str.length : ce + 2;
      out.push(" ");
      i = e;
      continue;
    }
    if (dialect === "scss" && isScssLineCommentStart(str, i, str.length)) {
      const nl = str.indexOf("\n", i);
      const e = nl === -1 ? str.length : nl;
      out.push(" ");
      i = e;
      continue;
    }
    if (
      maskStrings &&
      (c === "u" || c === "U") &&
      (str[i + 1] === "r" || str[i + 1] === "R") &&
      (str[i + 2] === "l" || str[i + 2] === "L") &&
      (i === 0 || !/[a-zA-Z0-9_-]/.test(str[i - 1]))
    ) {
      let k = i + 3;
      while (k < str.length && (str[k] === " " || str[k] === "\t")) k++;
      if (str[k] === "(") {
        const e = skipBalanced(str, k, str.length, "css");
        out.push(" ");
        i = e;
        continue;
      }
    }
    out.push(c);
    i++;
  }
  return out.join("");
}

const COLOR_FN_DISQUALIFY_RE = /[$#@]|var\s*\(|env\s*\(|\bfrom\b/i;

function buildColorFnParenMap(text, vs, ve, dialect) {
  const map = new Map();
  const stack = [];
  for (let k = vs; k < ve; ) {
    const c = text[k];
    if (c === "\\") {
      k += cssEscLen(text, k, ve);
      continue;
    }
    if (c === '"' || c === "'") {
      const e = skipString(text, k, ve);
      if (stack.length > 0 && !stack[stack.length - 1].hasDisq && COLOR_FN_DISQUALIFY_RE.test(text.slice(k, e))) {
        stack[stack.length - 1].hasDisq = true;
      }
      k = e;
      continue;
    }
    if (c === "/" && text[k + 1] === "*") {
      const ce = text.indexOf("*/", k + 2);
      const e = ce === -1 || ce >= ve ? ve : ce + 2;
      if (stack.length > 0 && !stack[stack.length - 1].hasDisq && COLOR_FN_DISQUALIFY_RE.test(text.slice(k, e))) {
        stack[stack.length - 1].hasDisq = true;
      }
      k = e;
      continue;
    }
    if (dialect === "scss" && isScssLineCommentStart(text, k, ve)) {
      const nl = text.indexOf("\n", k);
      const e = nl === -1 || nl >= ve ? ve : nl;
      if (stack.length > 0 && !stack[stack.length - 1].hasDisq && COLOR_FN_DISQUALIFY_RE.test(text.slice(k, e))) {
        stack[stack.length - 1].hasDisq = true;
      }
      k = e;
      continue;
    }
    if (c === "(") {
      stack.push({ openIdx: k, hasDisq: false });
      k++;
      continue;
    }
    if (c === ")") {
      if (stack.length > 0) {
        const frame = stack.pop();
        map.set(frame.openIdx, { close: k + 1, hasDisq: frame.hasDisq });
        if (frame.hasDisq && stack.length > 0) stack[stack.length - 1].hasDisq = true;
      }
      k++;
      continue;
    }
    if (c === "$" || c === "#" || c === "@") {
      if (stack.length > 0) stack[stack.length - 1].hasDisq = true;
      k++;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let wEnd = k + 1;
      while (wEnd < ve && /\w/.test(text[wEnd])) wEnd++;
      if (stack.length > 0) {
        const low = text.slice(k, wEnd).toLowerCase();
        if (low === "from" && (k === vs || !/\w/.test(text[k - 1]))) {
          stack[stack.length - 1].hasDisq = true;
        } else if (low.endsWith("var") || low.endsWith("env")) {
          let sp = wEnd;
          while (sp < ve && /\s/.test(text[sp])) sp++;
          if (text[sp] === "(") stack[stack.length - 1].hasDisq = true;
        }
      }
      k = wEnd;
      continue;
    }
    k++;
  }
  return map;
}

function skipBalanced(text, open, end, dialect) {
  const openCh = text[open];
  const closeCh = openCh === "{" ? "}" : openCh === "[" ? "]" : ")";
  let depth = 0;
  for (let k = open; k < end; k++) {
    const c = text[k];
    if (c === "\\") {
      k += cssEscLen(text, k, end) - 1;
    } else if (c === '"' || c === "'") {
      k = skipString(text, k, end) - 1;
    } else if (c === "/" && text[k + 1] === "*") {
      const ce = text.indexOf("*/", k + 2);
      k = ce === -1 || ce >= end ? end : ce + 1;
    } else if (dialect === "scss" && isScssLineCommentStart(text, k, end)) {
      const nl = text.indexOf("\n", k);
      k = nl === -1 || nl >= end ? end : nl;
    } else if (c === openCh) depth++;
    else if (c === closeCh && --depth === 0) return k + 1;
  }
  return end;
}

// ---- Values that a browser certainly keeps --------------------------------------------------------------------------
// A browser drops `background: -moz-linear-gradient(top, #05c, #222)` and shows the line before it, but it never drops
// a value with a `var()`. So a token may only replace a color in a value that is kept as it is: one of the forms below.
// The forms use a short notation: ~c color, ~l length, ~d negative length, ~p percentage, ~a angle, ~n number,
// ~0 zero, ~u image, ~f filter function, ~x anything else.
const formOf = (src) => new RegExp(`^(?:${src.replaceAll(" , ", " ?, ?").replaceAll("LP", "~[ldp0]").replaceAll("OFFSET", "~[ld0]").replaceAll("LEN", "~[l0]").replaceAll("ANGLE", "~[a0]")})$`);
const threeOf = (a, b = a, c = b) => `${a} ${b} ${c}(?: ?/ ?~[n0p])?`;
const threeWithCommas = (a, b = a, c = b) => `${threeOf(a, b, c)}|${a} , ${b} , ${c}(?: , ~[n0p])?`;
const PLACE = "(?:(?:left|right|center|LP)(?: (?:top|bottom|center|LP))?|(?:top|bottom)(?: (?:left|right|center))?)";
const COLOR_SPACE = "(?:srgb|srgb-linear|display-p3|a98-rgb|prophoto-rgb|rec2020|xyz|xyz-d50|xyz-d65)";
const gradientOf = (first, at) => formOf(`(?:(?:${first}) , )?~c(?: ${at}){0,2}(?: , (?:${at} , )?~c(?: ${at}){0,2})+`);
const KEPT_FUNCTIONS = [
  [/^rgba?$/, "~c", formOf(`${threeWithCommas("~[n0]")}|${threeWithCommas("~p")}`)],
  [/^hsla?$/, "~c", formOf(threeWithCommas("~[n0a]", "~p"))],
  [/^hwb$/, "~c", formOf(threeOf("~[n0a]", "~p"))],
  [/^(?:ok)?(?:lab|lch)$/, "~c", formOf(threeOf("~[n0p]", "~[n0p]", "~[n0pa]"))],
  [/^color$/, "~c", formOf(`${COLOR_SPACE} ${threeOf("~[n0p]")}`)],
  [/^color-mix$/, "~c", formOf(`in (?:${COLOR_SPACE}|(?:ok)?lab|(?:hsl|hwb|(?:ok)?lch)(?: (?:shorter|longer|increasing|decreasing) hue)?) , ~c(?: ~p)? , ~c(?: ~p)?`)],
  [/^light-dark$/, "~c", formOf("~c , ~c")],
  [/^(?:repeating-)?linear-gradient$/, "~u", gradientOf("ANGLE|to (?:(?:top|bottom)(?: left| right)?|(?:left|right)(?: top| bottom)?)", "LP")],
  [/^(?:repeating-)?radial-gradient$/, "~u", gradientOf(`(?:circle|ellipse)(?: (?:closest|farthest)-(?:side|corner))?(?: at ${PLACE})?|circle LEN(?: at ${PLACE})?|at ${PLACE}`, "LP")],
  [/^(?:repeating-)?conic-gradient$/, "~u", gradientOf(`from ANGLE(?: at ${PLACE})?|at ${PLACE}`, "~[ap0]")],
  [/^drop-shadow$/, "~f", formOf("(?:~c )?OFFSET OFFSET(?: LEN)?|OFFSET OFFSET(?: LEN)? ~c")],
  [/^(?:brightness|contrast|grayscale|invert|opacity|saturate|sepia)$/, "~f", formOf("~[n0p]")],
  [/^blur$/, "~f", formOf("LEN")],
  [/^(?:calc|min|max|clamp)$/, "~l", /^[^]*$/],
];
const KIND_OF_WORD = new Map(
  Object.entries({
    c: "~c", l: "~l ~0", d: "~d", p: "~p", u: "~u", f: "~f", "/": "/",
    t: "thin medium thick", s: "dotted dashed solid double", g: "groove ridge outset", y: "hidden", w: "wavy", i: "inset", n: "none",
    h: "left right", v: "top bottom", m: "center", r: "repeat no-repeat", x: "repeat-x repeat-y", o: "scroll fixed local", b: "border-box padding-box content-box", a: "auto", z: "cover contain",
    1: "underline", 2: "overline", 3: "line-through",
  }).flatMap(([kind, words]) => words.split(" ").map((word) => [word, kind]))
);
const PLACE_KINDS = "(?:[hmldp][vmldp]?|v[hm]?|[hv][ldp][hv][ldp])(?:\\/(?:z|[alp]{1,2}))?";
const layerOf = (more) => new RegExp(`^(?!.*(?:c.*c|[un].*[un]|o.*o|b.*b.*b|x.*[xr]|r.*x|r.*[^r].*r|rrr))[${more}unrxb]*(?:${PLACE_KINDS})?[${more}unrxb]*$`);
const once = (kinds) => new RegExp(`^(?!.*(.).*\\1)${kinds}+$`);
// The kinds of the words in a value, by property without `-webkit-`; in KEPT_LAYERS for each layer of the value.
const KEPT_VALUES = [
  [/^border-color$/, /^c{1,4}$/],
  [/^border-(?:inline|block)-color$/, /^cc?$/],
  [/^scrollbar-color$/, /^cc$/],
  [/(?:^|-)color$|^(?:fill|stroke)$/, /^c$/],
  [/^(?:border(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?|column-rule)$/, once("(?!.*[lt].*[lt]|.*[sgyin].*[sgyin])[cltsgyin]")],
  [/^outline$/, once("(?!.*[lt].*[lt]|.*[sgin].*[sgin])[cltsgin]")],
  [/^text-decoration$/, once("(?!.*[sw].*[sw]|.*[123][^123]+[123])[clsw123]")],
  [/^text-stroke$/, /^(?:c[lt]?|[lt]c?)$/],
  [/^(?:backdrop-)?filter$/, /^f+$/],
  [/^list-style-image$|^border-image-source$/, /^u$/],
];
const KEPT_LAYERS = [
  [/^box-shadow$/, /^(?:i?(?:c[ld]{2}(?:l[ld]?)?|[ld]{2}(?:l[ld]?)?c?)|(?:c[ld]{2}(?:l[ld]?)?|[ld]{2}(?:l[ld]?)?c?)i)$/],
  [/^text-shadow$/, /^(?:c[ld]{2}l?|[ld]{2}l?c?)$/],
  [/^(?:background|mask)-image$/, /^[un]$/],
  [/^background$/, layerOf("co")],
  [/^mask$/, layerOf("")],
];

/** True when every browser that knows `var()` keeps `property: value`; `value` is without comments. */
function isKeptValue(property, value) {
  let rest = value.toLowerCase().replace(/\s+/g, " ").trim().replace(/ ?! ?important$/, "");
  if (/["'~\\]/.test(rest.replace(/url\(\s*(?:"[^"\\]*"|'[^'\\]*'|[^"'()\\\s]*)\s*\)/g, ""))) return false;
  if (/(?<![\w-])var\(/.test(rest)) return true; // Kept already.
  rest = rest
    .replace(/url\((?:\s*"[^"]*"|\s*'[^']*'|[^)]*)\s*\)/g, "~u")
    .replace(/#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{3,4})(?![\w-])/g, "~c")
    .replace(/(?<![\w~#.-])[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?(%|[a-z]+)?(?![\w-])/g, (num, unit) => (unit === "%" ? (num.startsWith("-") ? "~x" : "~p") : !unit ? (Number(num) === 0 ? "~0" : "~n") : /^(?:deg|turn|g?rad)$/.test(unit) ? "~a" : /^(?:px|r?em|r?ex|r?ch|r?cap|r?ic|r?lh|[sld]?v(?:w|h|i|b|min|max)|cq(?:w|h|i|b|min|max)|cm|mm|q|in|pt|pc)$/.test(unit) ? (num.startsWith("-") ? "~d" : "~l") : "~x"))
    .replace(/(?<![\w~#-])[a-z]+(?![\w(-])/g, (word) => (NAMED_COLORS.has(word) || word === "transparent" || word === "currentcolor" ? "~c" : word));
  for (let depth = 0; rest.includes("("); depth++) {
    if (depth > 8) return false;
    const next = rest.replace(/([\w-]*)\( ?([^()]*?) ?\)/g, (_all, name, args) => KEPT_FUNCTIONS.find(([fn, , form]) => fn.test(name) && form.test(args))?.[1] ?? "~x");
    if (next === rest) return false;
    rest = next;
  }
  const layers = rest.split(",").map((layer) => layer.replace(/\//g, " / ").trim().split(/ +/).map((word) => KIND_OF_WORD.get(word) ?? "?").join(""));
  const name = property.replace(/^-webkit-/, "");
  const formIn = (table) => table.find(([prop]) => prop.test(name))?.[1];
  if (name === "background" && layers.slice(0, -1).some((layer) => layer.includes("c"))) return false;
  return layers.length === 1 && formIn(KEPT_VALUES) ? formIn(KEPT_VALUES).test(layers[0]) : layers.every((layer) => layer !== "" && formIn(KEPT_LAYERS)?.test(layer));
}

/**
 * Walk one stylesheet region and return every color literal in a declaration value, with its safety verdict, plus
 * the spans the scanner never reads (strings, comments, url(), custom-property and Sass-variable values).
 */
export function collectColorLiteralSites(text, start = 0, end = text.length, dialect = "css") {
  const sites = [];
  const ignored = [];
  const blocks = [];
  const stack = [];
  let stmtIgnored = [];
  let stmtStart = start;
  let depth = 0;

  const flushStmtIgnored = (predicate = null) => {
    for (const sp of stmtIgnored) {
      if (!predicate || predicate(sp)) ignored.push([sp.start, sp.end]);
    }
    stmtIgnored = [];
  };

  const addSite = (site, block) => {
    site.block = block;
    sites.push(site);
  };

  const contextReason = () => {
    if (stack.length === 0) return "not inside a style rule";
    for (const b of stack) {
      if (b.prelude.startsWith("@") && !TRANSPARENT_AT_RULE_RE.test(b.prelude)) {
        return `inside ${b.prelude.split(/[\s({]/)[0]}`;
      }
      // CSS Modules: JavaScript receives these values as text and cannot use a var().
      const icss = /^:(?:export|import)\b/i.exec(b.prelude);
      if (icss) return `inside ${icss[0]}, whose values JavaScript reads`;
    }
    if (!stack.some((b) => !b.prelude.startsWith("@"))) return "not inside a style rule";
    if (/:\s*$/.test(stack[stack.length - 1].prelude)) return "Sass nested property";
    return null;
  };

  const analyzeValue = (vs, ve, property, ctxReason, block) => {
    const fnStack = [];
    const pushFn = (name) => {
      const prevBlocking = fnStack.length > 0 ? fnStack[fnStack.length - 1].blockingReason : null;
      fnStack.push({ name, blockingReason: prevBlocking || fnBlockingReason(name) });
    };
    let colorParenMap = null;
    for (let j = vs; j < ve; ) {
      const c = text[j];
      if (c === "\\") {
        j += cssEscLen(text, j, ve);
        continue;
      }
      if (c === '"' || c === "'") {
        const e = skipString(text, j, ve);
        ignored.push([j, e]);
        j = e;
        continue;
      }
      if (c === "/" && text[j + 1] === "*") {
        const ce = text.indexOf("*/", j + 2);
        const e = ce === -1 || ce >= ve ? ve : ce + 2;
        ignored.push([j, e]);
        j = e;
        continue;
      }
      if (dialect === "scss" && isScssLineCommentStart(text, j, ve)) {
        const nl = text.indexOf("\n", j);
        const e = nl === -1 || nl >= ve ? ve : nl;
        ignored.push([j, e]);
        j = e;
        continue;
      }
      if (c === "(") {
        pushFn("");
        j++;
        continue;
      }
      if (c === ")") {
        fnStack.pop();
        j++;
        continue;
      }
      if (c === "#") {
        const m = /^#([0-9a-fA-F]+)(?![\w-])/.exec(text.slice(j, Math.min(ve, j + 12)));
        const prev = j > vs ? text[j - 1] : " ";
        if (m && [3, 4, 6, 8].includes(m[1].length) && !/[\w&]/.test(prev)) {
          addSite({ kind: "hex", start: j, end: j + m[0].length, property, reason: siteReason(ctxReason, fnStack) }, block);
          j += m[0].length;
          continue;
        }
        j++;
        continue;
      }
      if (/[A-Za-z_]/.test(c) || (c === "-" && /[A-Za-z_-]/.test(text[j + 1] || ""))) {
        let k = j + 1;
        while (k < ve && (/[\w-]/.test(text[k]) || (text[k] === "." && /[A-Za-z_]/.test(text[k + 1] || "")))) k++;
        const word = text.slice(j, k);
        const prev = j > vs ? text[j - 1] : " ";
        let n = k;
        while (n < ve && (text[n] === " " || text[n] === "\t")) n++;
        if (text[n] === "(") {
          const name = word.toLowerCase();
          if (name === "url") {
            const close = skipBalanced(text, n, ve, "css");
            ignored.push([j, close]);
            j = close;
            continue;
          }
          if (COLOR_FN_RE.test(name)) {
            colorParenMap ??= buildColorFnParenMap(text, vs, ve, dialect);
            const info = colorParenMap.get(n);
            if (info && !info.hasDisq) {
              addSite({ kind: "function", start: j, end: info.close, property, reason: siteReason(ctxReason, fnStack) }, block);
              j = info.close;
              continue;
            }
          }
          pushFn(name);
          j = n + 1;
          continue;
        }
        if (!/[$@.#\w-]/.test(prev) && NAMED_COLORS.has(word.toLowerCase())) {
          const reason = siteReason(ctxReason, fnStack) || (COLOR_PROPERTY_SET.has(property) ? null : `named color in non-color property \`${property}\``);
          addSite({ kind: "named", start: j, end: k, property, reason }, block);
        }
        j = k;
        continue;
      }
      j++;
    }
  };

  const handleStatement = (s, e) => {
    let i = s;
    for (;;) {
      while (i < e && /\s/.test(text[i])) i++;
      if (text[i] === "/" && text[i + 1] === "*") {
        const ce = text.indexOf("*/", i + 2);
        i = ce === -1 || ce >= e ? e : ce + 2;
      } else if (dialect === "scss" && text[i] === "/" && text[i + 1] === "/") {
        const nl = text.indexOf("\n", i);
        i = nl === -1 || nl >= e ? e : nl;
      } else break;
    }
    if (i >= e) {
      flushStmtIgnored();
      return;
    }
    // first top-level colon
    let colon = -1;
    for (let k = i; k < e; k++) {
      const c = text[k];
      if (c === "\\") {
        k += cssEscLen(text, k, e) - 1;
        continue;
      }
      if (c === "/" && text[k + 1] === "*") {
        const ce = text.indexOf("*/", k + 2);
        k = ce === -1 || ce >= e ? e : ce + 1;
        continue;
      }
      if (dialect === "scss" && isScssLineCommentStart(text, k, e)) {
        const nl = text.indexOf("\n", k);
        k = nl === -1 || nl >= e ? e : nl;
        continue;
      }
      if (c === '"' || c === "'") {
        k = skipString(text, k, e) - 1;
        continue;
      }
      if (c === "(") {
        k = skipBalanced(text, k, e, dialect) - 1;
        continue;
      }
      if (c === "#" && k + 1 < e && text[k + 1] === "{") {
        k = skipBalanced(text, k + 1, e, dialect) - 1;
        continue;
      }
      if (c === ":") {
        colon = k;
        break;
      }
    }
    const block = stack.length > 0 ? stack[stack.length - 1] : null;
    if (colon === -1) {
      const isAtStmt = text[i] === "@";
      flushStmtIgnored((sp) => !sp.isInterp || !isAtStmt);
      if (isAtStmt) analyzeValue(i, e, "", `inside ${text.slice(i).split(/[\s(;{]/)[0]} arguments`, block);
      return;
    }
    const name = stripCssOrScssFragment(text.slice(i, colon), dialect).trim();
    if (name.startsWith("--") || name.startsWith("$") || name.startsWith("@")) {
      flushStmtIgnored((sp) => sp.start < colon);
      if (name.startsWith("--") && block) block.definesCustomProps = true;
      ignored.push([colon + 1, e]);
      return;
    }
    flushStmtIgnored((sp) => !sp.isInterp || sp.start < colon);
    const property = name.toLowerCase();
    let ctxReason = contextReason();
    if (!ctxReason && !/^-?[a-z][a-z0-9-]*$/.test(property)) ctxReason = "not a plain property declaration";
    const value = text.slice(colon + 1, e);
    const valueNoComments = stripCssOrScssFragment(value, dialect);
    const valueCodeOnly = stripCssOrScssFragment(value, dialect, { maskStrings: true });
    if (!ctxReason && valueNoComments.includes("#{")) ctxReason = "Sass interpolation in the value";
    if (!ctxReason && dialect === "scss" && (/\$/.test(valueCodeOnly) || /\s[+*%]\s/.test(valueCodeOnly))) ctxReason = "value is a Sass expression";
    const first = sites.length;
    analyzeValue(colon + 1, e, property, ctxReason, block);
    if (block) block.setProps.set(property, (block.setProps.get(property) || 0) + 1);
    if (sites.slice(first).some((site) => !site.reason) && !isKeptValue(property, valueNoComments)) {
      for (const site of sites.slice(first)) site.reason ||= "a browser may ignore this value, and a token would make it count";
    }
  };

  for (let i = start; i < end; ) {
    const c = text[i];
    if (c === "\\") {
      i += cssEscLen(text, i, end);
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const ce = text.indexOf("*/", i + 2);
      const e = ce === -1 || ce >= end ? end : ce + 2;
      ignored.push([i, e]);
      i = e;
      continue;
    }
    if (dialect === "scss" && isScssLineCommentStart(text, i, end)) {
      const nl = text.indexOf("\n", i);
      const e = nl === -1 || nl >= end ? end : nl;
      ignored.push([i, e]);
      i = e;
      continue;
    }
    if ((c === "u" || c === "U") && (text[i + 1] === "r" || text[i + 1] === "R") && (text[i + 2] === "l" || text[i + 2] === "L")) {
      const prevCh = i > start ? text[i - 1] : " ";
      if (!/[a-zA-Z0-9_-]/.test(prevCh)) {
        let k = i + 3;
        while (k < end && (text[k] === " " || text[k] === "\t")) k++;
        if (text[k] === "(") {
          const nextIdx = skipBalanced(text, k, end, "css");
          stmtIgnored.push({ start: i, end: nextIdx, isInterp: false });
          i = nextIdx;
          continue;
        }
      }
    }
    if (c === '"' || c === "'") {
      const nextIdx = skipString(text, i, end);
      stmtIgnored.push({ start: i, end: nextIdx, isInterp: false });
      i = nextIdx;
      continue;
    }
    if (c === "#" && i + 1 < end && text[i + 1] === "{") {
      const nextIdx = skipBalanced(text, i + 1, end, dialect);
      stmtIgnored.push({ start: i, end: nextIdx, isInterp: true });
      i = nextIdx;
      continue;
    }
    if (c === "(") {
      depth++;
      i++;
      continue;
    }
    if (c === ")") {
      depth = Math.max(0, depth - 1);
      i++;
      continue;
    }
    if (depth === 0 && c === "{") {
      flushStmtIgnored();
      const b = { prelude: stripCssOrScssFragment(text.slice(stmtStart, i), dialect).trim(), definesCustomProps: false, setProps: new Map() };
      blocks.push(b);
      stack.push(b);
      stmtStart = i + 1;
      i++;
      continue;
    }
    if (depth === 0 && (c === ";" || c === "}")) {
      handleStatement(stmtStart, i);
      if (c === "}") stack.pop();
      stmtStart = i + 1;
      i++;
      continue;
    }
    i++;
  }
  handleStatement(stmtStart, end);

  for (const site of sites) {
    if (!site.reason && site.block?.definesCustomProps) {
      site.reason = "declaration sits in a block that defines custom properties (token or theme block)";
    }
    if (!site.reason && site.block?.setProps.get(site.property) > 1) site.reason = `the block sets ${site.property} more than once, so one of the values may be a fallback`;
    delete site.block;
  }
  return { sites, ignored };
}

function fnBlockingReason(name) {
  if (name === "var") return "fallback of var()";
  if (name === "") return "inside parentheses (Sass or Less expression)";
  if (!SAFE_WRAPPER_FN_RE.test(name)) return `argument of ${name}()`;
  return null;
}

function siteReason(ctxReason, fnStack) {
  if (ctxReason) return ctxReason;
  return fnStack.length > 0 ? fnStack[fnStack.length - 1].blockingReason : null;
}

function lineStartOffsets(raw) {
  const starts = [0];
  for (let i = 0; i < raw.length; i++) if (raw[i] === "\n") starts.push(i + 1);
  return starts;
}

function literalOccurrencesOnHay(hay, lineStart, needle) {
  const out = [];
  if (!needle) return out;
  const isHex = needle.startsWith("#");
  const checkAfter = !needle.endsWith(")");
  for (let k = hay.indexOf(needle); k !== -1; k = hay.indexOf(needle, k + 1)) {
    const before = k > 0 ? hay[k - 1] : " ";
    const after = hay[k + needle.length] ?? " ";
    if (isHex ? /[\w&]/.test(before) : /[\w$@.#-]/.test(before)) continue;
    if (checkAfter && /[\w-]/.test(after)) continue;
    out.push(lineStart + k);
  }
  return out;
}

function findSingleBalancedParenTailEnd(needle, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < needle.length; i++) {
    if (needle[i] === "(") depth++;
    else if (needle[i] === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function indexLineLiteralOccurrences(hay, lineStart, lineGroups) {
  const wantedHex = new Set();
  const wantedWord = new Set();
  const wantedFnByPrefix = new Map();
  const fallbackNeedles = new Set();
  for (const g of lineGroups) {
    const needle = String(g.literal || "").toLowerCase();
    if (!needle) continue;
    if (/^#[\w-]+$/.test(needle)) {
      wantedHex.add(needle);
    } else if (/^[\w-]+$/.test(needle)) {
      wantedWord.add(needle);
    } else {
      const fm = /^([\w-]+)\s*\(/.exec(needle);
      if (fm && findSingleBalancedParenTailEnd(needle, fm[0].length - 1) === needle.length - 1) {
        let info = wantedFnByPrefix.get(fm[1]);
        if (!info) {
          info = { set: new Set(), lengths: new Set() };
          wantedFnByPrefix.set(fm[1], info);
        }
        info.set.add(needle);
        info.lengths.add(needle.length);
      } else {
        fallbackNeedles.add(needle);
      }
    }
  }
  const occByNeedle = new Map();
  const pushOcc = (needle, pos) => {
    let arr = occByNeedle.get(needle);
    if (!arr) {
      arr = [];
      occByNeedle.set(needle, arr);
    }
    arr.push(pos);
  };
  let parenClose = null;
  const getParenClose = () => {
    if (parenClose) return parenClose;
    parenClose = new Int32Array(hay.length).fill(-1);
    const st = [];
    for (let p = 0; p < hay.length; p++) {
      if (hay[p] === "(") st.push(p);
      else if (hay[p] === ")" && st.length > 0) parenClose[st.pop()] = p;
    }
    return parenClose;
  };
  const scanWords = wantedWord.size > 0 || wantedFnByPrefix.size > 0;
  for (let k = 0; k < hay.length; ) {
    const ch = hay[k];
    if (ch === "#") {
      if (wantedHex.size > 0) {
        const before = k > 0 ? hay[k - 1] : " ";
        if (!/[\w&]/.test(before)) {
          let end = k + 1;
          while (end < hay.length && /[\w-]/.test(hay[end])) end++;
          const cand = hay.slice(k, end);
          if (wantedHex.has(cand)) pushOcc(cand, lineStart + k);
          k = end;
          continue;
        }
      }
      k++;
      continue;
    }
    if (scanWords && /[\w-]/.test(ch)) {
      const before = k > 0 ? hay[k - 1] : " ";
      let wordEnd = k + 1;
      while (wordEnd < hay.length && /[\w-]/.test(hay[wordEnd])) wordEnd++;
      if (!/[\w$@.#-]/.test(before)) {
        const word = hay.slice(k, wordEnd);
        if (wantedWord.has(word)) pushOcc(word, lineStart + k);
        const fnInfo = wantedFnByPrefix.get(word);
        if (fnInfo) {
          let sp = wordEnd;
          while (sp < hay.length && /\s/.test(hay[sp])) sp++;
          if (hay[sp] === "(") {
            if (fnInfo.lengths.size <= 64) {
              for (const len of fnInfo.lengths) {
                if (k + len <= hay.length && hay[k + len - 1] === ")") {
                  const cand = hay.slice(k, k + len);
                  if (fnInfo.set.has(cand)) {
                    pushOcc(cand, lineStart + k);
                    break;
                  }
                }
              }
            } else {
              const closeIdx = getParenClose()[sp];
              if (closeIdx !== -1) {
                const cand = hay.slice(k, closeIdx + 1);
                if (fnInfo.set.has(cand)) pushOcc(cand, lineStart + k);
              }
            }
          }
        }
      }
      k = wordEnd;
      continue;
    }
    k++;
  }
  for (const needle of fallbackNeedles) {
    occByNeedle.set(needle, literalOccurrencesOnHay(hay, lineStart, needle));
  }
  return occByNeedle;
}

/**
 * Position verdicts for the color findings of one file. Returns a Map finding -> { safe, reason?, start?, end? }.
 * A literal is pinpointed when the findings with that literal on a line are exactly as many as its occurrences there
 * (outside strings, comments, url() and token definitions); otherwise the verdict is a skip.
 */
export function tokenFixPositionVerdicts(raw, filePath, findings) {
  const out = new Map();
  const { regions, unsupported } = tokenFixStyleRegions(raw, filePath);
  if (unsupported) {
    for (const f of findings) out.set(f, { safe: false, reason: unsupported });
    return out;
  }
  const sites = [];
  const ignored = [];
  for (const r of regions) {
    const res = collectColorLiteralSites(raw, r.start, r.end, r.dialect);
    for (const item of res.sites) sites.push(item);
    for (const item of res.ignored) ignored.push(item);
  }
  const siteByStart = new Map(sites.map((s) => [s.start, s]));
  const mergedIgnored = mergeSortedSpans(ignored);
  const inIgnored = (pos) => hasSortedSpanAt(mergedIgnored, pos);
  const regionSpans = mergeSortedSpans(regions.map((r) => [r.start, r.end]));
  const inRegion = (pos) => hasSortedSpanAt(regionSpans, pos);
  const starts = lineStartOffsets(raw);
  const groups = new Map();
  for (const f of findings) {
    const literal = f.tokenFix?.literal || tokenFixLiteral(f);
    const key = `${f.line}\0${String(literal || "").toLowerCase()}`;
    if (!groups.has(key)) groups.set(key, { line: f.line, literal, findings: [] });
    groups.get(key).findings.push(f);
  }
  const groupsByLine = new Map();
  for (const g of groups.values()) {
    const lineIdx = (Number(g.line) || 1) - 1;
    if (!g.literal || lineIdx < 0 || lineIdx >= starts.length) {
      for (const f of g.findings) out.set(f, { safe: false, reason: "could not locate the literal" });
      continue;
    }
    let list = groupsByLine.get(lineIdx);
    if (!list) {
      list = [];
      groupsByLine.set(lineIdx, list);
    }
    list.push(g);
  }
  const lowerLineCache = new Map();
  const getLowerLine = (lineIdx) => {
    let hay = lowerLineCache.get(lineIdx);
    if (hay === undefined) {
      const lineStart = starts[lineIdx];
      const lineEnd = lineIdx + 1 < starts.length ? starts[lineIdx + 1] - 1 : raw.length;
      hay = raw.slice(lineStart, lineEnd).toLowerCase();
      lowerLineCache.set(lineIdx, hay);
    }
    return hay;
  };
  for (const [lineIdx, lineGroups] of groupsByLine) {
    const lineStart = starts[lineIdx];
    const firstLineEnd = lineIdx + 1 < starts.length ? starts[lineIdx + 1] - 1 : raw.length;
    const singleLineGroups = lineGroups.filter((g) => !String(g.literal).includes("\n"));
    const hay = singleLineGroups.length > 0 ? getLowerLine(lineIdx) : null;
    const occByNeedle = singleLineGroups.length > 1 ? indexLineLiteralOccurrences(hay, lineStart, singleLineGroups) : null;
    for (const g of lineGroups) {
      const needle = String(g.literal).toLowerCase();
      const nlCount = needle.includes("\n") ? needle.split("\n").length - 1 : 0;
      let rawOcc;
      if (nlCount > 0) {
        const endLineIdx = Math.min(starts.length - 1, lineIdx + nlCount);
        const multiEnd = endLineIdx + 1 < starts.length ? starts[endLineIdx + 1] - 1 : raw.length;
        const multiHay = raw.slice(lineStart, multiEnd).toLowerCase();
        rawOcc = literalOccurrencesOnHay(multiHay, lineStart, needle).filter((p) => p <= firstLineEnd);
      } else {
        rawOcc = occByNeedle ? occByNeedle.get(needle) || [] : literalOccurrencesOnHay(hay, lineStart, needle);
      }
      const allOcc = rawOcc.filter((p) => !inIgnored(p));
      const occ =
        allOcc.length === g.findings.length
          ? allOcc
          : allOcc.filter((p) => siteByStart.get(p)?.reason !== "fallback of var()");
      if (occ.length !== g.findings.length) {
        for (const f of g.findings) out.set(f, { safe: false, reason: "could not pinpoint the literal on its line" });
        continue;
      }
      g.findings.forEach((f, idx) => {
        const pos = occ[idx];
        const site = siteByStart.get(pos);
        if (!site || site.end - site.start !== g.literal.length) {
          out.set(f, { safe: false, reason: inRegion(pos) ? "not a property value" : "not inside a stylesheet or <style> block (inline style, markup or script)" });
        } else if (site.reason) {
          out.set(f, { safe: false, reason: site.reason });
        } else {
          out.set(f, { safe: true, start: site.start, end: site.end, style: regions.find((r) => pos >= r.start && pos < r.end)?.style });
        }
      });
    }
  }
  return out;
}

/**
 * Token-level verdict (rules 1 to 3) for one color finding.
 *   names:       token names with the finding's value (exact candidates, or the near token and its equal-valued twins)
 *   literal, file, style                the literal to replace, the file it is in and the number of its <style> element
 *                                       (undefined in a stylesheet, or before the position is known)
 *   defsOf(name) -> [{ value, scope, file, style, isLimited }]  CSS custom-property definitions found in stylesheets and
 *                                       <style> elements (`isLimited`: the element has a media or is in a <template>,
 *                                       `isConditional`: a template or a component writes it only under a condition)
 *   dtcgModesOf(path) -> number         distinct values a DTCG token has across modes
 *   isStaticColor(value) -> boolean, sameColor(a, b) -> boolean
 *   themePrefixed                       a Tailwind v4 `prefix(tw)` renames the `@theme` variables
 */
export function tokenFixTokenVerdict({ names, literal, file, style, defsOf, dtcgModesOf, isStaticColor, sameColor, themePrefixed = false }) {
  const cssNames = new Map();
  const cssByLower = new Map();
  const others = [];
  const canon = (n) => (n.startsWith("--") ? n : n.startsWith("$") ? n : `--${n.replace(/[.\s/]+/g, "-")}`);
  for (const n of names || []) {
    if (n.startsWith("--")) {
      cssNames.set(n, n);
      const low = n.toLowerCase();
      if (!cssByLower.has(low)) cssByLower.set(low, []);
      cssByLower.get(low).push(n);
    }
  }
  for (const n of names || []) {
    if (n.startsWith("--")) continue;
    const matches = !n.startsWith("$") ? cssByLower.get(canon(n).toLowerCase()) : null;
    if (matches && matches.length === 1) {
      if ((dtcgModesOf?.(n) ?? 1) > 1) {
        return { safe: false, token: matches[0], reason: `token ${n} has more than one mode value (theme-dependent)` };
      }
      continue;
    }
    others.push(n);
  }
  const distinct = [...cssNames.values(), ...others];
  if (distinct.length === 0) return { safe: false, reason: "no token has this value" };
  if (distinct.length > 1) {
    const shown = distinct.slice(0, 4).join(", ") + (distinct.length > 4 ? ", ..." : "");
    return { safe: false, reason: `ambiguous: ${distinct.length} tokens share this value (${shown})` };
  }
  const token = distinct[0];
  if (token.startsWith("$")) return { safe: false, token, reason: `${token} is a Sass variable; the fix writes only var(--token)` };
  if (!token.startsWith("--")) return { safe: false, token, reason: `${token} is defined only as a design token file entry; its CSS custom property name is not known` };
  const defs = defsOf(token) || [];
  const other = defs.find((d) => !sameColor(d.value, defs[0].value));
  if (defs.length === 0 || other) {
    return { safe: false, token, reason: `${token} is defined ${defs.length} times with different values; replacing could change another theme` };
  }
  // Equal definitions: take the one that reaches this file best.
  const verdicts = [...defs].sort((a, b) => Number(b.file === file && b.style === style) - Number(a.file === file && a.style === style)).map((def) => tokenDefinitionVerdict({ token, literal, isSamePlace: def.file === file && (style === undefined || def.style === style), def, isStaticColor, themePrefixed }));
  return verdicts.find((v) => v.safe) || verdicts[0];
}

/** Whether one definition reaches the literal, and what the literal becomes. `isSamePlace`: same stylesheet or <style> element. */
function tokenDefinitionVerdict({ token, literal, isSamePlace, def, isStaticColor, themePrefixed }) {
  if (!isGlobalTokenScope(def.scope)) {
    const shownScope = String(def.scope || "").split("\u0001").join(" > ") || "(top level)";
    return { safe: false, token, reason: `${token} is defined only under \`${shownScope}\`, not :root` };
  }
  if (def.isConditional) return { safe: false, token, reason: `${token} is defined only under a condition in ${def.file || "a template"}, so it may not be there` };
  // Svelte adds its scoping class to `html`, so the rule matches nothing; it leaves `:root` alone.
  if (/\.svelte$/i.test(def.file || "") && /(?:^|[,\u0001])\s*html\s*(?:,|$)/i.test(def.scope)) {
    return { safe: false, token, reason: `${token} is defined under html in a Svelte style block, which does not reach the page` };
  }
  if (!isStaticColor(def.value)) {
    return { safe: false, token, reason: `${token} is not a static color (${String(def.value).slice(0, 40)})` };
  }
  // Tailwind decides whether and under which name an `@theme` variable reaches the page.
  const inTheme = /(?:^|\u0001)\s*@theme\b/i.test(def.scope);
  if (inTheme && themePrefixed) return { safe: false, token, reason: `${token} is a Tailwind theme variable and prefix() changes its name` };
  const hosts = def.scope.split("\u0001").at(-1).split(",").filter((sel) => /^\s*:host\s*$/i.test(sel));
  if (isSamePlace && !inTheme && (!def.isLimited || hosts.length > 0)) return { safe: true, token, replacement: `var(${token})` };
  // Another file or <style>: nothing shows that both apply on a page (two bundles, media="print"), so the literal stays
  // as the fallback. A `:host` token exists only inside its own shadow tree.
  if (!isSamePlace && hosts.length === def.scope.split("\u0001").at(-1).split(",").length) {
    return { safe: false, token, reason: `${token} is defined under :host in ${def.file || "another file"}, so only that component can read it` };
  }
  return { safe: true, token, replacement: `var(${token}, ${literal})` };
}

const BINARY_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|ico|icns|bmp|tiff?|psd|sketch|fig|woff2?|ttf|otf|eot|mp[34]|m4[av]|mov|webm|ogg|wav|flac|pdf|zip|gz|tgz|bz2|xz|7z|rar|jar|wasm|exe|dll|so|dylib|node|bin|dat|db|sqlite3?|pyc|class|docx?|xlsx?|pptx?)$/i;
const MARKDOWN_EXT_RE = /\.(?:md|markdown|mdx)$/i;
const MAX_PROJECT_FILES = 50_000;
const MAX_PROJECT_FILE_BYTES = 20_000_000;

/** The project that holds `target`: its git repository, because another package can set a token of this one; without git, the outermost directory with a package.json, else the target's own directory. */
function projectRootOf(target) {
  const abs = resolve(target);
  const start = existsSync(abs) && statSync(abs).isDirectory() ? abs : dirname(abs);
  let root = start;
  for (let dir = start; dir !== homedir() && dirname(dir) !== dir; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (existsSync(join(dir, "package.json"))) root = dir;
  }
  return root;
}

/**
 * Calls `visit(absPath, text)` for each text file of the project that holds `target`, also tests, samples and what the
 * config ignores, without dependencies, build output and what DSAF wrote. Of Markdown it gives what a page is made of
 * (`markdownSource`). Returns why it is not complete, or null: then nothing can be said about what the project does not
 * contain.
 */
function visitProjectTexts(target, visit) {
  const root = projectRootOf(target);
  const classify = defaultExclusions(root, { keepDirs: [".storybook", ".vitepress", ".vuepress"] });
  let count = 0;
  const queue = [""];
  while (queue.length > 0) {
    const relDir = queue.pop();
    let entries;
    try {
      entries = readdirSync(join(root, relDir), { withFileTypes: true });
    } catch {
      return `${relDir || "the project directory"} cannot be read`;
    }
    for (const e of entries) {
      const rel = relDir ? `${relDir}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (classify(rel, true) !== "output") queue.push(rel);
        continue;
      }
      if (!e.isFile() || BINARY_EXT_RE.test(e.name)) continue;
      if (++count > MAX_PROJECT_FILES) return `the project has more than ${MAX_PROJECT_FILES} files`;
      try {
        const full = join(root, rel);
        if (statSync(full).size > MAX_PROJECT_FILE_BYTES) return `${rel} is too large to read`;
        const text = decodeSourceBytes(readFileSync(full));
        if (text !== null && !isDsafOutput(rel, text)) visit(full, MARKDOWN_EXT_RE.test(rel) ? markdownSource(text, rel) : text, rel);
      } catch {
        return `${rel} cannot be read`;
      }
    }
  }
  return null;
}

const blankOut = (text) => text.replace(/[^\r\n]/g, " ");
/**
 * The part of a Markdown page that reaches the browser as written, at the same place: front matter, tags, <style> and
 * <script>; of MDX all but the code samples. The prose and the code samples only talk about a token.
 */
function markdownSource(text, rel) {
  const page = text.replace(/^([ \t>]*)(`{3,}|~{3,})[^]*?(?:^[ \t>]*\2[`~]*[ \t]*$|(?![^]))|(`+)(?!`)[^]{0,2000}?[^`]\3(?!`)/gm, (code, _i, fence) => (fence || !/\n\s*\n/.test(code) ? blankOut(code) : code)).replace(/<!--(?:[^]*?-->|[^]*)/g, blankOut);
  if (/\.mdx$/i.test(rel)) return page;
  let out = "";
  let from = 0;
  for (const m of page.matchAll(/^\ufeff?(?:---[ \t]*\r?\n[^]*?\n---|\+\+\+[ \t]*\r?\n[^]*?\n\+\+\+)[ \t]*(?=\r?\n|$)|<(style|script)\b(?:[^]*?<\/\1\s*>|[^]*)|<[a-z][^<>]*>/gi)) {
    out += blankOut(page.slice(from, m.index)) + m[0];
    from = m.index + m[0].length;
  }
  return out + blankOut(page.slice(from));
}

/** The text without its comments, for the file types whose comments the scanner knows; else the text as it is. */
function withoutComments(raw, file) {
  if (STYLE_FILE_RE.test(file) || /\.less$/i.test(file)) return stripCommentsPreservingLines(raw, { filePath: file, allowJsx: false, isCssOnly: true });
  if (/\.(?:[cm]?ts|[cm]js)$/i.test(file)) return stripCommentsPreservingLines(raw, { filePath: file, allowJsx: false });
  if (!/\.(?:[jt]sx|js|vue|svelte|astro|mdx|html?)$/i.test(file)) return raw;
  return stripCommentsPreservingLines(raw, markupFileOptions(file));
}

const TS_FILE_RE = /\.[cm]?tsx?$/i;
const TYPE_STATEMENT_RE = /(?<![\w$.])(?:(declare\s+(?:module\s+["'][^"'\n]*["']|global|(?:module|namespace)\s+[\w.$]+)\s*|(?:declare\s+)?interface\s+[\w$]+[^{};=]{0,500})(?=\{)|(?:declare\s+)?type\s+[\w$]+\s*(?:<(?:[^={}]|=(?!>)){0,500}?>\s*)?=|declare\s+(?:abstract\s+)?(?:const|let|var|function|class|enum)\b)/g;
/** The end of the type that starts at `at`: a `;` or the end of a line that the next one does not continue. `at` when there is none. */
function typeEnd(text, at) {
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    const ch = text[i];
    if (/["'`]/.test(ch)) i = skipString(text, i, text.length) - 1;
    else if (/[([{<]/.test(ch)) depth++;
    else if (/[)\]}>]/.test(ch) && text[i - 1] !== "=") {
      if (--depth < 0) return i;
    } else if (depth === 0 && ch === ";") return i;
    else if (depth === 0 && ch === "\n" && !/[=|&?:,<(]\s*$/.test(text.slice(Math.max(at, i - 80), i)) && !/^\s*(?:[|&?:{]|extends\b)/.test(text.slice(i, i + 80))) return i;
  }
  return depth === 0 ? text.length : at;
}
const STRING_SRC = String.raw`(?:"[^"\\\n]*"|'[^'\\\n]*'|\x60[^\x60\\\n]*\x60)`;
// The operands before the last one of a union: `"--a" | Foo[] |`, also with a `|` in front of the first.
const UNION_HEAD_RE = new RegExp(String.raw`(?:(?:${STRING_SRC}|[\w$.]+)(?:\[\])*\s*)?[|&]$`);
const UNION_TAIL_RE = new RegExp(String.raw`^(?:\[\])*\s*[|&]\s*(?:${STRING_SRC}|[\w$.]+)`);
// What only stands before a type: `x as`, `x satisfies`, `<T extends`, `let x:`, `x?:`, `[key:`, `[K in`, `(x:`, `(a: A, x:`, `({ a }:`.
const TYPE_BEFORE_RE =
  /(?:(?<![\w$.])(?:as|satisfies|extends)|(?<![\w$.])(?:const|let|var)\s+[\w$]+\s*!?\s*:|[\w$"'`\]]\s*\?\s*:|\[\s*[\w$]+\s*(?::|\sin)|\(\s*(?:[^(){}?"'`]*,\s*)?(?:(?:public|private|protected|readonly)\s+)*[\w$]+\s*:|\(\s*\{[^{}()?"'`]*\}\s*:)$/;
const TYPE_MEMBER_RE = /(?:[{;,]|(?:^|[{;,])\s*(?:readonly\s+)?(?:[\w$]+|"[^"\n]*"|'[^'\n]*'|\[[^[\]]*\])\s*\??\s*:)$/;
/** True when the text `before` something shows that it is a type: what stands before a type only, or a member of a type `{ … }`. */
function isTypePosition(before) {
  let text = before.trimEnd();
  for (let depth = 0; depth < 4; depth++) {
    for (let head; (head = UNION_HEAD_RE.exec(text)) && !/(?:\|\||&&)$/.test(text); ) text = text.slice(0, head.index).trimEnd();
    if (TYPE_BEFORE_RE.test(text) || (depth > 0 && /[\w$]<$/.test(text))) return true;
    if (!TYPE_MEMBER_RE.test(text)) return false;
    let open = 0;
    let at = text.length - 1;
    for (; at >= 0 && open >= 0; at--) if (/[)\]}]/.test(text[at])) open++;
      else if (/[([{]/.test(text[at])) open--;
    if (open >= 0 || text[at + 1] !== "{") return false;
    text = text.slice(0, at + 1).trimEnd();
  }
  return false;
}
/**
 * True for a `"--x"` or `` `--${k}` `` that is part of a type. Only what stands around a type counts (an annotation, `as`, a
 * type argument, a member of an object type), not how the text after it looks. In doubt it is a value.
 */
function isTypeLiteral(text, start, end) {
  const before = text.slice(Math.max(0, start - 400), start);
  let after = text.slice(end, end + 200).trimStart();
  // `"--a"?: string`
  if (/^\]?\s*\?\s*:/.test(after)) return true;
  for (let tail; (tail = UNION_TAIL_RE.exec(after)); ) after = after.slice(tail[0].length).trimStart();
  // The name of a key or an argument that is only cast: `[k as "--a"]: v`, `set(k as "--a", v)`.
  if (/\bas\s*$/.test(before) && /^(?:\]\s*:|,)/.test(after)) return false;
  // `f(): "--a" {`, `(): "--a" =>`
  if (/\)\s*:\s*$/.test(before) && /^(?:=>|\{)/.test(after)) return true;
  // `Record<"--a", string>`, `Map<K, "--a">`, but not `a < b, "--a"`.
  if (/[\w$]<(?:[^<>=(){}?]*,)?\s*$/.test(before.replace(new RegExp(String.raw`(?:${STRING_SRC}\s*[|&]\s*)+$`), "")) && /^(?:,[^;(){}=]*)?>/.test(after)) return true;
  return isTypePosition(before);
}
/** The text without its TypeScript types, at the same places: a type names a custom property but gives it no value. */
function withoutTypes(text, file) {
  if (/\.d\.(?:[\w-]+\.)?[cm]?ts$/i.test(file)) return blankOut(text);
  if (/\.(?:vue|svelte|astro)$/i.test(file)) {
    return text.replace(/^(\s*---[ \t]*\r?\n)([^]*?)(?=\n---)|(<script\b[^>]*>)([^]*?)(?=<\/script)/gi, (all, fence, front, tag, script) =>
      fence !== undefined && /\.astro$/i.test(file) ? fence + withoutTypes(front, "x.ts") : tag && (/\blang\s*=\s*["']?ts\b/i.test(tag) || /\.astro$/i.test(file)) ? tag + withoutTypes(script, "x.ts") : all
    );
  }
  if (!TS_FILE_RE.test(file)) return text;
  let out = "";
  let from = 0;
  for (const m of text.matchAll(TYPE_STATEMENT_RE)) {
    let prev = m.index - 1;
    while (prev >= 0 && /[^\S\n]/.test(text[prev])) prev--;
    if (m.index < from || (prev >= 0 && !/[;{}\n]/.test(text[prev]) && !/\bexport$/.test(text.slice(Math.max(0, prev - 6), prev + 1)))) continue;
    const at = m.index + m[0].length;
    const end = m[1] ? skipBalanced(text, at, text.length, "css") : typeEnd(text, at);
    if (m[1] ? text[end - 1] !== "}" : end === at) break; // It has no end, so nothing after it is taken for a type.
    out += text.slice(from, m.index) + blankOut(text.slice(m.index, end));
    from = end;
  }
  out += text.slice(from);
  return out.replace(/(["'`])--(?:\$\{[^{}\n]*\}|[^"'`\\\n$])*\1/g, (literal, _q, at) => (isTypeLiteral(out, at, at + literal.length) ? blankOut(literal) : literal));
}

const COLOR_VALUE_SRC = String.raw`(#[0-9a-fA-F]+|[a-zA-Z-]+\([^(){}]*\)|[a-zA-Z]+)`;
// `--x: #05c;`, `"--x": "#05c",`, `style="--x:#05c"`, `setProperty("--x", "#05c")`: the value, when it is all there is.
const VALUE_AFTER_NAME_RE = new RegExp(
  String.raw`^["'\x60]?\]?\s*(?:[:=]\s*(?:(["'\x60])${COLOR_VALUE_SRC}\1\s*(?:[,;})\]>/\r\n]|$)|${COLOR_VALUE_SRC}\s*(?:!\s*(?:important|default)\s*)?(?:["'\x60;})\],<\r\n]|$))|,\s*["'\x60]${COLOR_VALUE_SRC}["'\x60]\s*[)\]])`
);
// `--x` is only read: `var(--x)`, `theme(--x)`, Tailwind `bg-(--x)` and `bg-[--x]`, `getPropertyValue("--x")`.
const READ_BEFORE_RE = /(?:\b(?:var|theme)\(\s*|-[([](?:[a-z-]+:)?|\bgetPropertyValue\(\s*["'`])$/;
const INTERPOLATION_SRC = String.raw`(?:[#$@%]?\{[^{}]*\}|\{\{[^{}]*\}\}|\{%[^%]*%\}|<%[^%]*%>|<\?[^?]*\?>|\$\w+|%(?:\d+\$)?s)`;
// What puts a name together: `--color-#{$k}`, `--${k}-bg`, `--{{ k }}`, `"--color-" + k`, `"--".concat(k)`, `["--", k].join("")`,
// `k.replace(/^/, "--")`, and in PHP `'--' . $k`.
const NAME_PART_RE = new RegExp(
  String.raw`(?<![\w&!-])--([\w-]*)(?:${INTERPOLATION_SRC}([\w-]*)(${INTERPOLATION_SRC})?|([#$@%]?\{|<[%?])|["'\x60]\s*(?:(\+(?!\+)|\.\s*concat\s*\()|(\.)(?!\.)|,[^\]\r\n]{0,200}\]\s*\.\s*join\(\s*["'\x60]-?["'\x60]|(?<=\.replace\(\s*\/\^(?:\\.|[^/\\$\r\n]){0,60}\/\w*\s*,\s*["'\x60]--[\w-]*["'\x60])\)))`,
  "g"
);
// `const PREFIX = "--app-"`: a part of a name when `PREFIX + k` or `${PREFIX}${k}` follows somewhere.
const PREFIX_NAME_RE = /([\w$]+)\s*(?::\s*string\s*)?[=:]\s*(["'`])(--[\w-]*)\2/g;
const DOT_JOINS_EXT_RE = /\.(?:php\d?|phtml|inc|pl|pm)$/i;
const STYLE_TEXT_RE = /setProperty|cssText|\bstyles?\b|:root/i;
// Here `--x` is rather an option of a command.
const COMMAND_TEXT_RE = /\bchild_process\b|\bprocess\.argv\b|\bexeca\b|(?<!\.)\b(?:spawn|exec)(?:File)?(?:Sync)?\(|\bcommander\b|\byargs\b|\bparseArgs\b|\bargparse\b|\bsubprocess\b/;
const COMMAND_EXT_RE = /(?:\.(?:sh|bash|zsh|fish|ps1|bat|cmd|ya?ml|json|toml|mk)|(?:^|\/)(?:Dockerfile|Makefile|Justfile)[\w.-]*)$/i;
const STYLESHEET_EXT_RE = /\.(?:css|scss|sass|less|styl|pcss|postcss)$/i;
const ANY_NAME_RE = /(?<![\w&-])--[\w-]+/g;

/**
 * The custom property names that a file puts together, as `[{ at, start, end }]`: any name with that start and end. Only
 * a `--` literal that is joined to something counts, and only where the result is a name: in a stylesheet, before a
 * value (`--${k}: ${v};`), as a key (`vars["--" + k] = v`), or alone in its string in a file about styles.
 */
function generatedNames(text, rel) {
  const out = [];
  const isStylesheet = STYLESHEET_EXT_RE.test(rel);
  const isAboutStyles = STYLE_TEXT_RE.test(text);
  const mayBeAlone = isAboutStyles && !COMMAND_EXT_RE.test(rel) && !COMMAND_TEXT_RE.test(text);
  for (const m of text.matchAll(NAME_PART_RE)) {
    const [, start, end = "", second, open, plus, dot] = m;
    if (dot && !DOT_JOINS_EXT_RE.test(rel)) continue;
    const before = text.slice(Math.max(0, m.index - 12), m.index);
    if (/\bvar\(\s*$/.test(before)) continue;
    const line = /^[^\r\n]*/.exec(text.slice(m.index + m[0].length, m.index + m[0].length + 400))[0];
    const isJoin = plus || dot;
    // The colon after the name, not that of `${block}--${modifier}:hover`.
    const value = (isJoin ? /["'`][\w-]*\s*:(?!:)(.*)/ : new RegExp(String.raw`^(?:${INTERPOLATION_SRC}|[\w-])*\s*:(?!:)${/[})]$/.test(before) ? "(?=[\\s$#{<\"'`])" : ""}(.*)`)).exec(line)?.[1];
    const isValue = value !== undefined && (isAboutStyles || value.replace(/[\s;)\],}]+$/, "").includes(";"));
    const isKey = (isJoin ? /^[^\]"'`]*\]\s*[:=](?!=)/ : /^["'`]\s*\]\s*[:=](?!=)/).test(line);
    const isAlone = /["'`]$/.test(before) && (open || isJoin || /["'`]/.test(m[0]) || /^(?:[\w-]|[#$@%]?\{[^{}]*\})*["'`]/.test(line));
    if (isValue || isKey || (isStylesheet ? !/[})]$/.test(before) : mayBeAlone && isAlone)) out.push({ at: m.index, start: `--${start}`, end: second ? "" : end });
  }
  const isJoined = new Map();
  for (const m of mayBeAlone ? text.matchAll(PREFIX_NAME_RE) : []) {
    if (!isJoined.has(m[1])) {
      const id = m[1].replace(/\$/g, "\\$");
      isJoined.set(m[1], new RegExp(String.raw`\{\s*(?:[\w$]+\.)*${id}\s*\}(?:[\w-]|[#$]?\{)|(?<![\w$])${id}\s*(?:\+(?!\+|\s*["'\x60][^\w-])|\.\s*concat\()${DOT_JOINS_EXT_RE.test(rel) ? `|${id}\\s*\\.` : ""}`).test(text));
    }
    if (isJoined.get(m[1])) out.push({ at: m.index, start: m[3], end: "" });
  }
  return out;
}

/**
 * The tokens that may have another value than their definition, as Map(name -> reason). `values` maps each token to its
 * color. Every occurrence of the name in the project counts, except a read and a definition with the same color.
 * ponytail: text only, so a name that arrives from outside the project (an API, a package) is not seen.
 */
export function findOtherTokenUses(target, values, sameColor) {
  const found = new Map();
  const usesIn = (text, full, rel) => {
    const uses = new Map();
    const names = [...values.keys()].filter((n) => !found.has(n));
    const note = (name, at, reason) => {
      if (!uses.has(name)) uses.set(name, reason(`${rel}:${text.slice(0, at).split("\n").length}`));
    };
    for (const m of text.matchAll(ANY_NAME_RE)) {
      const name = m[0];
      if (!values.has(name) || found.has(name) || uses.has(name)) continue;
      if (READ_BEFORE_RE.test(text.slice(Math.max(0, m.index - 40), m.index))) continue;
      const set = VALUE_AFTER_NAME_RE.exec(text.slice(m.index + name.length, m.index + name.length + 200));
      if (set && sameColor(set[2] || set[3] || set[4], values.get(name))) continue;
      note(name, m.index, (at) => `${name} also occurs in ${at}, where it may get another value`);
    }
    for (const { at: pos, start, end } of generatedNames(text, rel)) {
      for (const name of names) {
        if (name.length > start.length + end.length && name.startsWith(start) && name.endsWith(end)) note(name, pos, (at) => `a name that is put together in ${at} may be ${name}`);
      }
    }
    // The name comes from somewhere else (an object, a request, a helper), so it can be any.
    const setAny = /(?<!\bSystem)\.setProperty\(\s*(?!["'`\s])/.exec(text);
    if (setAny) for (const name of names) note(name, setAny.index, (at) => `setProperty() in ${at} gets its name from a variable, which may be ${name}`);
    // Astro: define:vars={{ brand }} sets --brand, and define:vars={vars} any name.
    for (const m of text.matchAll(/define:vars=\{(?:\{([^}]*)\})?/g)) {
      const keys = m[1] && new Set([...m[1].matchAll(/(?:^|,)\s*["']?([\w-]+)/g)].map((k) => `--${k[1]}`));
      for (const name of names) if (!keys || keys.has(name)) note(name, m.index, (at) => `define:vars in ${at} may set ${name}`);
    }
    return uses;
  };
  const incomplete = visitProjectTexts(target, (full, raw, rel) => {
    if (!/--|define:vars|setProperty/.test(raw)) return;
    // A name in a comment does not count. Comments are taken out only when there is something to check, because that costs more.
    if (usesIn(raw, full, rel).size > 0) for (const [name, reason] of usesIn(withoutTypes(withoutComments(raw, full), rel), full, rel)) found.set(name, reason);
  });
  if (incomplete) for (const name of values.keys()) if (!found.has(name)) found.set(name, `${incomplete}, so nothing shows that ${name} has one value`);
  return found;
}

/** `:root`, `html`, `:host` (also inside `@layer`) or Tailwind `@theme` / `@theme static`. */
export function isGlobalTokenScope(scope) {
  const parts = String(scope ?? "").split("\u0001").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return false;
  const inner = parts[parts.length - 1];
  for (const p of parts.slice(0, -1)) {
    if (!/^@layer\b/i.test(p)) return false;
  }
  if (/^@theme(?:\s+static)?$/i.test(inner)) return true;
  return inner.split(",").every((sel) => /^(?::root|html|:host)$/i.test(sel.trim()));
}

/** Patches for one file: `findings` already carry `tokenFix`; positions are re-checked on `raw`. */
export function buildTokenFixEdits(raw, filePath, findings, { allowNear = false } = {}) {
  const edits = [];
  const skipped = [];
  const verdicts = tokenFixPositionVerdicts(raw, filePath, findings);
  for (const f of findings) {
    const tf = f.tokenFix;
    const pos = verdicts.get(f);
    if (!tf) {
      continue;
    }
    if (!tf.safe) {
      skipped.push({ line: f.line, ruleId: f.ruleId, reason: `token fix: ${tf.reason}` });
      continue;
    }
    if (tf.match === "near" && !allowNear) {
      skipped.push({
        line: f.line,
        ruleId: f.ruleId,
        reason: `token fix: near match (${tf.literal} -> ${tf.token}${tf.deltaE !== undefined ? `, deltaE=${tf.deltaE}` : ""}) changes the rendered color; pass --rule ${f.ruleId.slice(5)} ${TOKEN_FIX_NEAR_FLAG} to apply`,
      });
      continue;
    }
    if (!pos?.safe) {
      skipped.push({ line: f.line, ruleId: f.ruleId, reason: `token fix: ${pos?.reason || "could not locate the literal"}` });
      continue;
    }
    edits.push({
      start: pos.start,
      end: pos.end,
      replacement: tf.replacement,
      ruleId: f.ruleId,
      line: f.line,
      summary: `Replace ${raw.slice(pos.start, pos.end)} with ${tf.replacement} (${tf.match} token match)`,
    });
  }
  return { edits, skipped };
}
