#!/usr/bin/env node
/**
 * DSAF — Static Visual-Impact Diff Classifier (`classify-visual-diff`).
 * Pure zero-dependency unified `git diff` parser across CSS/SCSS/SASS/LESS,
 * Tailwind, CSS-in-JS, StyleX, JSX/TSX, Vue, Svelte, HTML, DESIGN.md & DTCG tokens.
 * Classifies PR/branch diffs into `"logic-only"`, `"appearance-only"`, or
 * `"interaction-affecting"` to scope heavy browser runtime probes cleanly.
 */

import { existsSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { assertSafeGitRef, assertWritableOutputFile, errorExitCode, escMdProseCell, escMdProseInline, formatMdCodeSpan, isDirectCliEntry, resolveGitRef, runSafeGit, writeValidatedOutputFile } from "./ci-report.mjs";
import { skipJsRegexInExpr } from "./lib/source-lexer.mjs";
import { decodeSourceBytes, slashPath } from "./lib/fs-safe.mjs";
import { escCtl, safeErr } from "./term-safe.mjs";
import { cliUsage } from "./command-manifest.mjs";
import { DSAF_VERSION } from "./version.mjs";

export const CLASSIFIER_VERSION = DSAF_VERSION;

export const INTERACTION_AFFECTING_PROPERTIES = new Set([
  "pointer-events",
  "cursor",
  "overflow",
  "overflow-x",
  "overflow-y",
  "position",
  "z-index",
  "display",
  "touch-action",
  "visibility",
  "inset",
  "top",
  "left",
  "right",
  "bottom",
  "tabindex",
  "disabled",
  "aria-hidden",
]);

export const APPEARANCE_ONLY_PROPERTIES = new Set([
  "color",
  "background",
  "background-color",
  "background-image",
  "background-position",
  "background-size",
  "background-repeat",
  "background-clip",
  "background-origin",
  "background-blend-mode",
  "border",
  "border-color",
  "border-radius",
  "border-width",
  "border-style",
  "border-top",
  "border-right",
  "border-bottom",
  "border-left",
  "border-top-color",
  "border-right-color",
  "border-bottom-color",
  "border-left-color",
  "border-top-width",
  "border-right-width",
  "border-bottom-width",
  "border-left-width",
  "border-top-style",
  "border-right-style",
  "border-bottom-style",
  "border-left-style",
  "border-top-left-radius",
  "border-top-right-radius",
  "border-bottom-left-radius",
  "border-bottom-right-radius",
  "border-inline",
  "border-inline-color",
  "border-inline-width",
  "border-inline-style",
  "border-block",
  "border-block-color",
  "border-block-width",
  "border-block-style",
  "border-start-start-radius",
  "border-start-end-radius",
  "border-end-start-radius",
  "border-end-end-radius",
  "opacity",
  "box-shadow",
  "text-shadow",
  "filter",
  "backdrop-filter",
  "mix-blend-mode",
  "font",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "font-variant",
  "font-stretch",
  "font-optical-sizing",
  "font-feature-settings",
  "font-display",
  "line-height",
  "letter-spacing",
  "word-spacing",
  "text-align",
  "text-decoration",
  "text-decoration-color",
  "text-decoration-line",
  "text-decoration-style",
  "text-transform",
  "text-overflow",
  "text-wrap",
  "white-space",
  "word-break",
  "overflow-wrap",
  "fill",
  "stroke",
  "stroke-width",
  "stroke-linecap",
  "stroke-linejoin",
  "accent-color",
  "caret-color",
  "outline",
  "outline-color",
  "outline-offset",
  "outline-style",
  "outline-width",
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
  "width",
  "height",
  "min-width",
  "max-width",
  "min-height",
  "max-height",
  "inline-size",
  "block-size",
  "min-inline-size",
  "max-inline-size",
  "min-block-size",
  "max-block-size",
  "aspect-ratio",
  "flex",
  "flex-direction",
  "flex-wrap",
  "flex-flow",
  "flex-grow",
  "flex-shrink",
  "flex-basis",
  "grid",
  "grid-template",
  "grid-template-columns",
  "grid-template-rows",
  "grid-template-areas",
  "grid-column",
  "grid-row",
  "grid-area",
  "grid-auto-columns",
  "grid-auto-rows",
  "grid-auto-flow",
  "align-items",
  "align-content",
  "align-self",
  "justify-items",
  "justify-content",
  "justify-self",
  "place-items",
  "place-content",
  "place-self",
  "order",
  "transform",
  "transform-origin",
  "transition",
  "transition-property",
  "transition-duration",
  "transition-timing-function",
  "transition-delay",
  "animation",
  "animation-name",
  "animation-duration",
  "animation-timing-function",
  "animation-delay",
  "animation-iteration-count",
  "animation-direction",
  "animation-fill-mode",
  "will-change",
  "content",
  "list-style",
  "list-style-type",
  "object-fit",
  "object-position",
  "vertical-align",
  "box-sizing",
  "appearance",
  "user-select",
  "resize",
  "scroll-behavior",
  "scroll-padding",
  "scroll-padding-top",
  "scroll-padding-bottom",
  "scroll-margin",
  "color-scheme",
]);

const APPEARANCE_PREFIX_RE =
  /^(?:font|background|border|outline|text|margin|padding|gap|grid|flex|align|justify|place|transition|animation|scroll|stroke|fill|backdrop|box|list|mask|clip|shape|column)-/i;

const CSS_PSEUDO_SELECTOR_NAMES = new Set([
  "hover",
  "focus",
  "focus-visible",
  "focus-within",
  "active",
  "visited",
  "link",
  "checked",
  "disabled",
  "enabled",
  "indeterminate",
  "required",
  "optional",
  "valid",
  "invalid",
  "read-only",
  "read-write",
  "placeholder-shown",
  "default",
  "empty",
  "root",
  "first-child",
  "last-child",
  "only-child",
  "first-of-type",
  "last-of-type",
  "nth-child",
  "nth-last-child",
  "nth-of-type",
  "not",
  "where",
  "is",
  "has",
  "before",
  "after",
  "placeholder",
  "selection",
  "marker",
  "host",
  "host-context",
  "slotted",
  "part",
  "target",
]);

const TS_TYPE_VALUE_RE =
  /^(?:string|number|boolean|void|null|undefined|never|any|unknown|object|symbol|bigint|React\.[A-Za-z0-9_.<>[\]]+|Record<[^>]+>|Array<[^>]+>|Partial<[^>]+>)(?:\s*\[\s*\])*(?:\s*\|\s*(?:string|number|boolean|null|undefined)(?:\s*\[\s*\])*)*\s*;?$/;

function scanTsDelims(str, start, end, onTop) {
  let pDepth = 0;
  let bDepth = 0;
  let brDepth = 0;
  let aDepth = 0;
  let quote = null;
  for (let i = start; i < end; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === "\\" && i + 1 < end) i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "=" && i + 1 < end && str[i + 1] === ">") {
      if (pDepth === 0 && bDepth === 0 && brDepth === 0 && aDepth === 0) {
        const res = onTop(str, i, "=>");
        if (res !== undefined) return res;
      }
      i++;
      continue;
    }
    if (pDepth === 0 && bDepth === 0 && brDepth === 0 && aDepth === 0) {
      const res = onTop(str, i, ch);
      if (res !== undefined) return res;
    }
    if (ch === "(") pDepth++;
    else if (ch === ")") {
      if (pDepth === 0) return null;
      pDepth--;
    } else if (ch === "{") bDepth++;
    else if (ch === "}") {
      if (bDepth === 0) return null;
      bDepth--;
    } else if (ch === "[") brDepth++;
    else if (ch === "]") {
      if (brDepth === 0) return null;
      brDepth--;
    } else if (ch === "<") aDepth++;
    else if (ch === ">" && aDepth > 0) aDepth--;
  }
  return quote || pDepth !== 0 || bDepth !== 0 || brDepth !== 0 || aDepth !== 0 ? null : true;
}

function skipTsBalancedAngle(str, openIdx, limit = str.length) {
  if (openIdx < 0 || openIdx >= limit || str[openIdx] !== "<") return -1;
  const res = scanTsDelims(str, openIdx + 1, limit, (_s, i, tok) => (tok === ">" ? i : undefined));
  return typeof res === "number" ? res : -1;
}

const TS_PRIM_HEAD_RE =
  /^(?:string|number|boolean|void|null|undefined|never|any|unknown|object|symbol|bigint)\b/;
const TS_GENERIC_HEAD_RE =
  /^(?:Record|Array|Partial|Readonly|Required|Pick|Omit|NonNullable|Extract|Exclude|ReturnType|Parameters|Awaited|ReadonlyArray|Map|Set|WeakMap|WeakSet|Promise)(?=\s*<)/;

const SVG_CSS_STYLE_VALUE_KEYWORDS = new Set([
  "currentColor",
  "visiblePainted",
  "visibleFill",
  "visibleStroke",
  "crispEdges",
  "geometricPrecision",
  "optimizeSpeed",
  "optimizeLegibility",
  "optimizeQuality",
  "sRGB",
  "linearRGB",
]);

function isTsTypeValue(rawVal, allowGenericUpper = false, allowQuoted = false, depth = 0) {
  if (depth > 16) return false;
  let s = String(rawVal || "").trim();
  if (depth === 0 && s.endsWith(";")) s = s.slice(0, -1).trim();
  if (!s) return false;
  if (depth === 0 && TS_TYPE_VALUE_RE.test(s)) return true;

  const parts = [];
  let start = 0;
  let hasTopArrow = false;
  const splitRes = scanTsDelims(s, 0, s.length, (str, i, tok) => {
    if (tok === "=>") {
      hasTopArrow = true;
      return true;
    }
    if (tok === "|" || tok === "&") {
      if (str[i + 1] === tok) return false;
      parts.push(str.slice(start, i).trim());
      start = i + 1;
    }
    return undefined;
  });
  if (splitRes === null || splitRes === false) return false;
  if (hasTopArrow) return allowGenericUpper || depth > 0;
  parts.push(s.slice(start).trim());
  if (parts.length > 1) {
    return parts.every((part) => Boolean(part) && isTsTypeValue(part, allowGenericUpper, true, depth + 1));
  }

  let atom = parts[0];
  if (/^readonly\s+/.test(atom)) {
    atom = atom.replace(/^readonly\s+/, "").trim();
    if (!atom) return false;
  }

  let rest = "";
  if (atom.startsWith("(")) {
    const closeP = scanTsDelims(atom, 1, atom.length, (_s, i, tok) => (tok === ")" ? i : undefined));
    if (typeof closeP !== "number") return false;
    if (!isTsTypeValue(atom.slice(1, closeP), allowGenericUpper, allowQuoted, depth + 1)) return false;
    rest = atom.slice(closeP + 1).trim();
  } else if (atom.startsWith("[")) {
    const elems = [];
    let elStart = 1;
    const closeBr = scanTsDelims(atom, 1, atom.length, (str, i, tok) => {
      if (tok === ",") {
        elems.push(str.slice(elStart, i));
        elStart = i + 1;
      } else if (tok === "]") {
        elems.push(str.slice(elStart, i));
        return i;
      }
      return undefined;
    });
    if (typeof closeBr !== "number") return false;
    if (elems.length > 1 || elems[0].trim() !== "") {
      for (let ei = 0; ei < elems.length; ei++) {
        let el = elems[ei].trim();
        if (!el) {
          if (ei === elems.length - 1 && elems.length > 1) continue;
          return false;
        }
        if (el.startsWith("...")) el = el.slice(3).trim();
        const colonIdx = scanTsDelims(el, 0, el.length, (_s, j, tok) => (tok === ":" ? j : undefined));
        if (typeof colonIdx === "number" && colonIdx > 0 && /^[A-Za-z_$][A-Za-z0-9_$]*\??$/.test(el.slice(0, colonIdx).trim())) {
          el = el.slice(colonIdx + 1).trim();
        }
        if (el.endsWith("?")) el = el.slice(0, -1).trim();
        if (!isTsTypeValue(el, allowGenericUpper, allowQuoted, depth + 1)) return false;
      }
    }
    rest = atom.slice(closeBr + 1).trim();
  } else if (allowQuoted && (atom.startsWith('"') || atom.startsWith("'"))) {
    const qc = atom[0];
    let qEnd = -1;
    for (let i = 1; i < atom.length; i++) {
      if (atom[i] === "\\" && i + 1 < atom.length) i++;
      else if (atom[i] === qc) {
        qEnd = i;
        break;
      }
    }
    if (qEnd === -1) return false;
    rest = atom.slice(qEnd + 1).trim();
  } else {
    const reactM = /^React\.[A-Za-z0-9_.]+/.exec(atom);
    const primM = !reactM ? TS_PRIM_HEAD_RE.exec(atom) : null;
    const genM = !reactM && !primM ? TS_GENERIC_HEAD_RE.exec(atom) : null;
    const customM =
      !reactM && !primM && !genM && allowGenericUpper
        ? (/^(?:[A-Z_$][A-Za-z0-9_$.]*|[a-z][A-Za-z0-9_$.]*(?:[A-Z_$.][A-Za-z0-9_$.]*))/.exec(atom) ||
          /^[a-z][A-Za-z0-9_]*(?=\s*(?:<|\[))/.exec(atom))
        : null;
    const upperM =
      customM && !(atom === customM[0] && SVG_CSS_STYLE_VALUE_KEYWORDS.has(customM[0])) ? customM : null;
    const hm = reactM || primM || genM || upperM;
    if (!hm) return false;
    let pos = hm[0].length;
    while (pos < atom.length && /\s/.test(atom[pos])) pos++;
    if (pos < atom.length && atom[pos] === "<") {
      const endAng = skipTsBalancedAngle(atom, pos, atom.length);
      if (endAng === -1) return false;
      pos = endAng + 1;
    } else if (genM) {
      return false;
    }
    rest = atom.slice(pos).trim();
  }

  return allowGenericUpper ? /^(?:\s*\[[^\]]*\])*$/.test(rest) : /^(?:\s*\[\s*\])*$/.test(rest);
}

const TEST_OR_SPEC_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const NON_UI_DOC_OR_META_RE = /\.(?:md|mdx|txt|yml|yaml|lock|toml|ini|cfg|conf|sh|bash|zsh|ps1|py|rb|go|rs|java|kt|c|cpp|h|hpp|d\.ts|map)$/i;
const NON_TOKEN_JSON_RE = /\.json$/i;
const CONFIG_FILE_RE = /(?:^|\/)(?:package(?:-lock)?|tsconfig(?:\.[^/]*)?|jsconfig|eslint\.config|prettier\.config|vitest\.config|jest\.config|playwright\.config|vite\.config|webpack\.config|rollup\.config|babel\.config|postcss\.config)\.[^/]+$/i;

/* ---------- Path & Unified Diff Parsing Helpers ---------- */

function normalizePosixPath(rawPath) {
  return slashPath(rawPath || "")
    .replace(/^(?:\.\/)+/, "")
    .trim();
}

function unquoteGitPath(raw) {
  const s = String(raw || "").trim();
  if (!(s.startsWith('"') && s.endsWith('"') && s.length >= 2)) {
    return s;
  }
  const inner = s.slice(1, -1);
  const bytes = [];
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch !== "\\") {
      bytes.push(...Buffer.from(ch, "utf8"));
      continue;
    }
    if (i + 1 >= inner.length) {
      bytes.push(0x5c);
      break;
    }
    const next = inner[i + 1];
    if (/^[0-7]{3}$/.test(inner.slice(i + 1, i + 4))) {
      bytes.push(parseInt(inner.slice(i + 1, i + 4), 8));
      i += 3;
      continue;
    }
    const escMap = { n: 10, r: 13, t: 9, b: 8, f: 12, a: 7, v: 11, '"': 34, "\\": 92 };
    if (Object.prototype.hasOwnProperty.call(escMap, next)) {
      bytes.push(escMap[next]);
    } else {
      bytes.push(...Buffer.from(next, "utf8"));
    }
    i++;
  }
  return Buffer.from(bytes).toString("utf8");
}

function stripDiffPrefix(rawPath, expectedPrefix = null, side = null) {
  const clean = normalizePosixPath(rawPath);
  if (!clean || clean === "/dev/null") return clean;
  if (expectedPrefix) {
    if (clean.startsWith(`${expectedPrefix}/`)) {
      return clean.slice(expectedPrefix.length + 1);
    }
  } else if (expectedPrefix === null) {
    if (side === "old" && /^[aico]\//.test(clean)) {
      return clean.slice(2);
    }
    if (side === "new" && /^[bw]\//.test(clean)) {
      return clean.slice(2);
    }
  }
  if (expectedPrefix !== "" && /^[ab]\//.test(clean)) {
    return clean.slice(2);
  }
  return clean;
}

function parseDiffGitLine(line) {
  const rest = line.slice("diff --git ".length).trim();
  if (!rest) return { oldPath: "", newPath: "", oldPrefix: null, newPrefix: null };
  const splitPrefixedPair = (rawOld, rawNew) => {
    const cleanOld = normalizePosixPath(rawOld);
    const cleanNew = normalizePosixPath(rawNew);
    const oldM = /^(a|i|c|o)\/(.+)$/.exec(cleanOld);
    const newM = /^(b|w|i|c|o)\/(.+)$/.exec(cleanNew);
    if (oldM && newM && oldM[1] !== newM[1]) {
      return {
        oldPath: normalizePosixPath(oldM[2]),
        newPath: normalizePosixPath(newM[2]),
        oldPrefix: oldM[1],
        newPrefix: newM[1],
      };
    }
    if (cleanOld === cleanNew) {
      return { oldPath: cleanOld, newPath: cleanNew, oldPrefix: "", newPrefix: "" };
    }
    return {
      oldPath: stripDiffPrefix(cleanOld, null, "old"),
      newPath: stripDiffPrefix(cleanNew, null, "new"),
      oldPrefix: /^[aico]\//.test(cleanOld) ? cleanOld[0] : "",
      newPrefix: /^[bw]\//.test(cleanNew) ? cleanNew[0] : "",
    };
  };
  const readQuoted = (str, start) => {
    let end = start + 1;
    while (end < str.length) {
      if (str[end] === "\\") {
        end += 2;
        continue;
      }
      if (str[end] === '"') {
        end++;
        break;
      }
      end++;
    }
    return { token: unquoteGitPath(str.slice(start, end)), nextIdx: end };
  };
  if (rest.includes('"')) {
    const tokens = [];
    let i = 0;
    while (i < rest.length && tokens.length < 2) {
      while (i < rest.length && rest[i] === " ") i++;
      if (i >= rest.length) break;
      if (rest[i] === '"') {
        const q = readQuoted(rest, i);
        tokens.push(q.token);
        i = q.nextIdx;
      } else if (tokens.length === 0) {
        const nextQ = rest.slice(i).search(/\s+"/);
        if (nextQ !== -1) {
          tokens.push(rest.slice(i, i + nextQ).trim());
          i += nextQ;
        } else {
          break;
        }
      } else {
        tokens.push(rest.slice(i).trim());
        i = rest.length;
      }
    }
    if (tokens.length === 2) {
      return splitPrefixedPair(tokens[0], tokens[1]);
    }
  }
  if (rest.length % 2 === 1) {
    const half = (rest.length - 1) >> 1;
    if (rest[half] === " " && rest.slice(0, half) === rest.slice(half + 1)) {
      const p = normalizePosixPath(rest.slice(0, half));
      return { oldPath: p, newPath: p, oldPrefix: "", newPrefix: "" };
    }
  }
  const midMatch = /^(a|i|c|o)\/(.+?)\s+(b|w|i|c|o)\/\2$/.exec(rest);
  if (midMatch && midMatch[1] !== midMatch[3]) {
    const p = normalizePosixPath(midMatch[2]);
    return { oldPath: p, newPath: p, oldPrefix: midMatch[1], newPrefix: midMatch[3] };
  }
  const twoDiffMatch = /^(a|i|c|o)\/(.+?)\s+(b|w|i|c|o)\/(.+)$/.exec(rest);
  if (twoDiffMatch && twoDiffMatch[1] !== twoDiffMatch[3]) {
    return {
      oldPath: normalizePosixPath(twoDiffMatch[2]),
      newPath: normalizePosixPath(twoDiffMatch[4]),
      oldPrefix: twoDiffMatch[1],
      newPrefix: twoDiffMatch[3],
    };
  }
  const sp = rest.split(/\s+/);
  if (sp.length >= 2) {
    return splitPrefixedPair(sp[0], sp[sp.length - 1]);
  }
  return { oldPath: stripDiffPrefix(rest), newPath: stripDiffPrefix(rest), oldPrefix: null, newPrefix: null };
}

function stripDiffHeaderTimestamp(rawHeaderPath) {
  const s = String(rawHeaderPath || "").trim();
  if (s.startsWith('"')) {
    let end = 1;
    while (end < s.length) {
      if (s[end] === "\\") {
        end += 2;
        continue;
      }
      if (s[end] === '"') {
        return unquoteGitPath(s.slice(0, end + 1));
      }
      end++;
    }
    return unquoteGitPath(s);
  }
  const tabIdx = s.indexOf("\t");
  return tabIdx === -1 ? s : s.slice(0, tabIdx).trim();
}

export function parseUnifiedDiff(diffText) {
  const text = String(diffText || "").replace(/^\uFEFF/, "");
  if (!text.trim()) return [];
  const lines = text.split(/\r?\n/);
  const files = [];
  let currentFile = null;
  let currentHunk = null;
  let currentHasHeaders = false;
  let currentOldPrefix = null;
  let currentNewPrefix = null;
  let oldLineNo = 0;
  let newLineNo = 0;
  let oldRemaining = 0;
  let newRemaining = 0;

  const ensureFile = (fallbackOld = "", fallbackNew = "") => {
    if (!currentFile) {
      currentFile = {
        path: fallbackNew || fallbackOld,
        oldPath: fallbackOld || fallbackNew,
        status: "modified",
        isBinary: false,
        hunks: [],
      };
      currentHasHeaders = false;
      currentOldPrefix = null;
      currentNewPrefix = null;
      files.push(currentFile);
    }
    return currentFile;
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (line.startsWith("diff --git ")) {
      const { oldPath, newPath, oldPrefix, newPrefix } = parseDiffGitLine(line);
      currentFile = {
        path: newPath || oldPath,
        oldPath: oldPath || newPath,
        status: "modified",
        isBinary: false,
        hunks: [],
      };
      currentHasHeaders = false;
      currentOldPrefix = oldPrefix;
      currentNewPrefix = newPrefix;
      files.push(currentFile);
      currentHunk = null;
      oldRemaining = 0;
      newRemaining = 0;
      continue;
    }

    const hunkMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
    if (hunkMatch) {
      const fileObj = ensureFile();
      oldLineNo = Number(hunkMatch[1]);
      oldRemaining = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1;
      newLineNo = Number(hunkMatch[3]);
      newRemaining = hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1;
      currentHunk = {
        header: line,
        oldStart: oldLineNo,
        newStart: newLineNo,
        context: hunkMatch[5].trim(),
        lines: [],
        added: [],
        removed: [],
      };
      fileObj.hunks.push(currentHunk);
      continue;
    }

    if (currentHunk) {
      if (line.startsWith("\\ No newline at end of file")) {
        continue;
      }
      const hasPendingLines = oldRemaining > 0 || newRemaining > 0;
      if (hasPendingLines || (!line.startsWith("--- ") && !line.startsWith("+++ "))) {
        if (line.startsWith("+")) {
          const entry = { kind: "+", line: newLineNo++, text: line.slice(1) };
          currentHunk.lines.push(entry);
          currentHunk.added.push({ line: entry.line, text: entry.text });
          newRemaining = Math.max(0, newRemaining - 1);
          continue;
        }
        if (line.startsWith("-")) {
          const entry = { kind: "-", line: oldLineNo++, text: line.slice(1) };
          currentHunk.lines.push(entry);
          currentHunk.removed.push({ line: entry.line, text: entry.text });
          oldRemaining = Math.max(0, oldRemaining - 1);
          continue;
        }
        if (line.startsWith(" ") || line === "") {
          const content = line.startsWith(" ") ? line.slice(1) : "";
          currentHunk.lines.push({ kind: " ", oldLine: oldLineNo++, newLine: newLineNo++, text: content });
          oldRemaining = Math.max(0, oldRemaining - 1);
          newRemaining = Math.max(0, newRemaining - 1);
          continue;
        }
      }
      currentHunk = null;
    }

    if (line.startsWith("--- ")) {
      const rawOld = stripDiffHeaderTimestamp(line.slice(4));
      const nextLine = idx + 1 < lines.length ? lines[idx + 1] : "";
      if (
        (!currentFile || (!currentHunk && (currentFile.hunks.length > 0 || currentHasHeaders))) &&
        nextLine.startsWith("+++ ")
      ) {
        currentFile = {
          path: "",
          oldPath: rawOld === "/dev/null" ? "" : stripDiffPrefix(rawOld, null, "old"),
          status: rawOld === "/dev/null" ? "added" : "modified",
          isBinary: false,
          hunks: [],
        };
        currentHasHeaders = false;
        currentOldPrefix = null;
        currentNewPrefix = null;
        files.push(currentFile);
      } else if (currentFile) {
        if (rawOld === "/dev/null") {
          currentFile.status = "added";
        } else {
          currentFile.oldPath = stripDiffPrefix(rawOld, currentOldPrefix, "old");
        }
      }
      continue;
    }

    if (line.startsWith("+++ ")) {
      const rawNew = stripDiffHeaderTimestamp(line.slice(4));
      const fileObj = ensureFile();
      currentHasHeaders = true;
      if (rawNew === "/dev/null") {
        fileObj.status = "deleted";
        if (fileObj.oldPath) fileObj.path = fileObj.oldPath;
      } else {
        const cleanNew = stripDiffPrefix(rawNew, currentNewPrefix, "new");
        if (cleanNew) fileObj.path = cleanNew;
      }
      continue;
    }

    if (currentFile) {
      if (line.startsWith("new file mode ")) currentFile.status = "added";
      else if (line.startsWith("deleted file mode ")) currentFile.status = "deleted";
      else if (line.startsWith("rename from ")) currentFile.oldPath = normalizePosixPath(unquoteGitPath(line.slice("rename from ".length)));
      else if (line.startsWith("rename to ")) {
        currentFile.path = normalizePosixPath(unquoteGitPath(line.slice("rename to ".length)));
        currentFile.status = "renamed";
      } else if (line.startsWith("copy to ")) {
        currentFile.path = normalizePosixPath(unquoteGitPath(line.slice("copy to ".length)));
        currentFile.status = "copied";
      } else if (line.startsWith("Binary files ") || line === "GIT binary patch") {
        currentFile.isBinary = true;
      }
      const mode = /^(?:new file mode|deleted file mode|new mode|index [0-9a-f]+\.\.[0-9a-f]+) (120000|160000)$/.exec(line);
      if (mode) currentFile.pointsTo = mode[1] === "120000" ? "symbolic link" : "submodule";
    }
  }

  return files.filter((f) => f.path);
}

export function extractChangedFiles(diffText) {
  const seen = new Set();
  const out = [];
  for (const f of parseUnifiedDiff(diffText)) {
    const clean = normalizePosixPath(f.path);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

export function runGitDiff(repoRoot = ".", baseRef = "HEAD") {
  const rootAbs = resolve(String(repoRoot || "."));
  if (!existsSync(rootAbs) || !statSync(rootAbs).isDirectory()) {
    throw new Error(`Target repository directory not found: ${rootAbs}`);
  }
  const ref = assertSafeGitRef(String(baseRef || "HEAD"), "git base");
  // --ignore-submodules=dirty: a submodule that moved is listed (classifyVisualDiff); git starts nothing inside it.
  const res = runSafeGit(rootAbs, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--ignore-submodules=dirty", "--unified=3", resolveGitRef(rootAbs, ref, "git base") || ref, "--"], {
    maxBuffer: 50 * 1024 * 1024,
  });
  if (res.error) {
    throw new Error(`Failed to execute git diff: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(`git diff failed for ref '${ref}': ${(res.stderr || res.stdout || "").trim()}`);
  }
  return res.stdout || "";
}

/* ---------- File Classification & Filtering ---------- */

function compileUserPattern(pat) {
  if (pat instanceof RegExp) return pat;
  const raw = normalizePosixPath(String(pat || "").replace(/\\/g, "/"));
  if (!raw) return null;
  const dirOnly = raw.endsWith("/");
  const trimmed = raw.replace(/\/+$/, "");
  if (!trimmed) return null;
  if (!/[*?]/.test(trimmed)) {
    const esc = trimmed.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    return new RegExp(dirOnly ? `(?:^|/)${esc}/` : `(?:^|/)${esc}(?:/|$)`, "i");
  }
  const lowerPat = (dirOnly ? `${trimmed}/` : trimmed).toLowerCase();
  const ops = [];
  for (let i = 0; i < lowerPat.length; i++) {
    const ch = lowerPat[i];
    if (ch === "*") {
      if (lowerPat[i + 1] === "*") {
        while (lowerPat[i + 1] === "*") i++;
        if (lowerPat[i + 1] === "/") {
          if (i + 2 === lowerPat.length) {
            ops.push({ kind: "starAny" });
          } else {
            ops.push({ kind: "dirEntry" }, { kind: "dirLoop" });
          }
          i++;
        } else {
          ops.push({ kind: "starAny" });
        }
      } else {
        ops.push({ kind: "starSeg" });
      }
    } else if (ch === "?") {
      ops.push({ kind: "anySeg" });
    } else {
      ops.push({ kind: "lit", ch });
    }
  }
  if (ops.length > 0 && ops[ops.length - 1].kind === "lit" && ops[ops.length - 1].ch === "/") {
    ops.push({ kind: "starAny" });
  }
  const m = ops.length;
  const close = (arr) => {
    for (let s = 0; s < m; s++) {
      if (!arr[s]) continue;
      const k = ops[s].kind;
      if (k === "starSeg" || k === "starAny") arr[s + 1] = 1;
      else if (k === "dirEntry") {
        arr[s + 1] = 1;
        arr[s + 2] = 1;
      }
    }
  };
  return {
    test(input) {
      const text = normalizePosixPath(String(input || "")).toLowerCase();
      let states = new Uint8Array(m + 1);
      let next = new Uint8Array(m + 1);
      states[0] = 1;
      close(states);
      for (let i = 0; i < text.length; i++) {
        if (i > 0 && text[i - 1] === "/") {
          states[0] = 1;
          close(states);
        }
        next.fill(0);
        const ch = text[i];
        for (let s = 0; s < m; s++) {
          if (!states[s]) continue;
          const op = ops[s];
          if (op.kind === "lit") {
            if (ch === op.ch) next[s + 1] = 1;
          } else if (op.kind === "anySeg") {
            if (ch !== "/") next[s + 1] = 1;
          } else if (op.kind === "starSeg") {
            if (ch !== "/") next[s] = 1;
          } else if (op.kind === "starAny") {
            next[s] = 1;
          } else if (op.kind === "dirLoop") {
            next[s] = 1;
            if (ch === "/") next[s + 1] = 1;
          }
        }
        close(next);
        const tmp = states;
        states = next;
        next = tmp;
      }
      if (text.length === 0 || text[text.length - 1] === "/") {
        states[0] = 1;
        close(states);
      }
      return states[m] === 1;
    },
  };
}

function matchesAnyPattern(relPath, patterns) {
  return patterns.some((rx) => {
    if (rx instanceof RegExp) rx.lastIndex = 0;
    return rx.test(relPath);
  });
}

function classifyFileMetadata(relPath, opts = {}) {
  const clean = normalizePosixPath(relPath);
  const base = basename(clean);
  const includePatterns = (Array.isArray(opts.includePatterns) ? opts.includePatterns : Array.isArray(opts.include) ? opts.include : [])
    .map(compileUserPattern)
    .filter(Boolean);
  const extraIgnorePatterns = (Array.isArray(opts.ignorePatterns) ? opts.ignorePatterns : Array.isArray(opts.ignore) ? opts.ignore : [])
    .map(compileUserPattern)
    .filter(Boolean);

  const isDesignMd = /^DESIGN\.md$/i.test(base);
  const isTokenJson = /\.tokens\.json$/i.test(clean) || /(?:^|\/)tokens\/.*\.json$/i.test(clean);
  const isInTokensDir = /(?:^|\/)tokens\/.+/i.test(clean);
  const isStylesheet = /\.(?:css|scss|sass|less)$/i.test(clean);
  const isStylexFile = /\.stylex\.[cm]?[jt]sx?$/i.test(clean);
  const isVanillaExtractFile = /\.css\.[cm]?[jt]sx?$/i.test(clean);
  const isStylesModuleFile = /\.styles?\.[cm]?[jt]sx?$/i.test(clean);
  const isMarkupFile = /\.(?:jsx|tsx|vue|svelte|html|htm|astro)$/i.test(clean);
  const isAstroFile = /\.astro$/i.test(clean);
  const isVueFile = /\.vue$/i.test(clean);
  const isSvelteFile = /\.svelte$/i.test(clean);
  const isJsLikeFile = /\.(?:[cm]?[jt]sx?)$/i.test(clean);
  const isSassIndented = /\.sass$/i.test(clean);

  const explicitlyIncluded = matchesAnyPattern(clean, includePatterns);
  let ignoredReason = null;

  if (matchesAnyPattern(clean, extraIgnorePatterns) && !explicitlyIncluded) {
    ignoredReason = "custom-ignore";
  } else if (!explicitlyIncluded) {
    if (/^(?:\.github|\.circleci|\.gitlab|\.husky|\.vscode|\.idea|\.dsaf|\.storybook|node_modules|\.git|dist|build|out|\.next|\.nuxt|\.svelte-kit|coverage)\//i.test(clean)) {
      ignoredReason = "ci-or-tooling-dir";
    } else if (!opts.includeScripts && /(?:^|\/)(?:scripts|tools)\//i.test(clean)) {
      ignoredReason = "scripts-dir";
    } else if (!opts.includeTests && (TEST_OR_SPEC_FILE_RE.test(clean) || /(?:^|\/)(?:__tests__|__mocks__|tests?|e2e|cypress|playwright)\//i.test(clean))) {
      ignoredReason = "test-file";
    } else if (CONFIG_FILE_RE.test(clean)) {
      ignoredReason = "tooling-config";
    } else if (!isDesignMd && NON_UI_DOC_OR_META_RE.test(clean)) {
      ignoredReason = "non-ui-doc-or-asset";
    } else if (!isTokenJson && !isInTokensDir && NON_TOKEN_JSON_RE.test(clean)) {
      ignoredReason = "non-token-json";
    } else if (
      !isDesignMd &&
      !isTokenJson &&
      !isInTokensDir &&
      !isStylesheet &&
      !isStylexFile &&
      !isVanillaExtractFile &&
      !isStylesModuleFile &&
      !isMarkupFile &&
      !isJsLikeFile
    ) {
      ignoredReason = "non-ui-extension";
    }
  }

  const isStyleSurface =
    !ignoredReason &&
    (isStylesheet || isStylexFile || isVanillaExtractFile || isInTokensDir || isTokenJson || isDesignMd);

  return {
    path: clean,
    base,
    ignored: Boolean(ignoredReason),
    ignoredReason,
    isDesignMd,
    isTokenJson,
    isInTokensDir,
    isStylesheet,
    isSassIndented,
    isStylexFile,
    isVanillaExtractFile,
    isStylesModuleFile,
    isMarkupFile,
    isAstroFile,
    isVueFile,
    isSvelteFile,
    isJsLikeFile,
    isStyleSurface,
  };
}

/* ---------- Comment Stripping & Style/Markup Analysis ---------- */

const STYLE_TAG_CLOSE_Y = /<\/style\s*>/iy;

function stripLineComments(rawLine, state, isCssMode, inStyledCssTpl = false, initialTplStack = null, allowJsx = true, opts = null) {
  const s = String(rawLine || "");
  let out = "";
  const tplStack = toCowStack(initialTplStack);
  let quote =
    inStyledCssTpl && tplStack.isEmpty()
      ? (opts?.initialCssQuote ?? null)
      : (opts?.initialAttrQuote ?? null);
  let urlDepth = 0;
  let allowStyleTagClose = Boolean(opts?.allowStyleTagClose);
  const allowInlineStyleTags = Boolean(opts?.allowInlineStyleTags);
  let inScriptMode = Boolean(opts?.inScriptTag);
  let lastSig = "";
  let lastIdent = "";
  let prevIdent = "";
  let lastIdentIsMember = false;
  const pStack = [];
  let lastSlash = -2;
  const failedBracketSpans = [];
  let openTagCache = null;
  let htmlTagEndScanner = null;
  const getHtmlOpenTagEnd = (tagStart) => (htmlTagEndScanner ??= createHtmlOpenTagEndScanner(s))(tagStart);
  const resetIdent = () => {
    lastIdent = "";
    prevIdent = "";
    lastIdentIsMember = false;
  };

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (state.inBlockComment) {
      if (ch === "*" && s[i + 1] === "/") {
        state.inBlockComment = false;
        out += "  ";
        i++;
      } else {
        out += " ";
      }
      continue;
    }
    if (state.inMarkupComment) {
      if (state.markupCommentKind === "html" && ch === "-" && s.slice(i, i + 3) === "-->") {
        state.inMarkupComment = false;
        state.markupCommentKind = null;
        out += "   ";
        i += 2;
      } else if (state.markupCommentKind === "jsx" && ch === "*" && s.slice(i, i + 2) === "*/") {
        state.inMarkupComment = false;
        state.markupCommentKind = null;
        out += "  ";
        i += 2;
        while (i < s.length && /\s/.test(s[i])) {
          out += " ";
          i++;
        }
        if (i < s.length && s[i] === "}") {
          out += " ";
        } else {
          i--;
        }
      } else {
        out += " ";
      }
      continue;
    }

    const top = tplStack.top();
    if (top && top.type === "tpl") {
      out += ch;
      if (ch === "\\" && i + 1 < s.length) {
        out += s[++i];
        continue;
      }
      if (ch === "$" && s[i + 1] === "{") {
        tplStack.push({ type: "expr", depth: 1 });
        lastSig = "{";
        resetIdent();
        out += "{";
        i++;
        continue;
      }
      if (ch === "`") {
        tplStack.pop();
        lastSig = "`";
        resetIdent();
      }
      continue;
    }

    const inOuterCss = isCssMode && !(top && top.type === "expr");
    if (inStyledCssTpl && !(top && top.type === "expr") && ch === "\\" && i + 1 < s.length) {
      out += ch + s[++i];
      continue;
    }
    if (inStyledCssTpl && !(top && top.type === "expr") && ch === "$" && s[i + 1] === "{") {
      tplStack.push({ type: "expr", depth: 1, savedCssQuote: quote });
      quote = null;
      lastSig = "{";
      resetIdent();
      out += "${";
      i++;
      continue;
    }

    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < s.length) {
        out += s[++i];
        continue;
      }
      if (ch === quote) {
        quote = null;
        lastSig = ch;
        resetIdent();
        if (allowInlineStyleTags && state.pendingOpenTag) {
          state.pendingTagLastNonWs = ch;
        }
      }
      continue;
    }

    if (inStyledCssTpl && !(top && top.type === "expr") && ch === "`") {
      inStyledCssTpl = false;
      isCssMode = false;
      urlDepth = 0;
      lastSig = "`";
      resetIdent();
      pStack.length = 0;
      lastSlash = -2;
      failedBracketSpans.length = 0;
      out += ch;
      continue;
    }

    if (allowStyleTagClose && inOuterCss && ch === "<") {
      STYLE_TAG_CLOSE_Y.lastIndex = i;
      const sm = STYLE_TAG_CLOSE_Y.exec(s);
      if (sm) {
        isCssMode = false;
        allowStyleTagClose = false;
        urlDepth = 0;
        lastSig = "";
        resetIdent();
        pStack.length = 0;
        lastSlash = -2;
        failedBracketSpans.length = 0;
        out += sm[0];
        i += sm[0].length - 1;
        continue;
      }
    }

    if (allowInlineStyleTags && !inOuterCss && state.pendingOpenTag && !(top && top.type === "expr")) {
      if (state.pendingTagBraceDepth === 0) {
        if (ch === "{" && s.slice(i, i + 3) === "{/*") {
          state.inMarkupComment = true;
          state.markupCommentKind = "jsx";
          out += "   ";
          i += 2;
          continue;
        }
        if (ch === "{") {
          state.pendingTagBraceDepth = 1;
          state.pendingTagLastNonWs = "{";
          lastSig = "{";
          resetIdent();
          out += ch;
          continue;
        }
        if (ch === ">") {
          const kind = state.pendingOpenTag;
          const isJsxStyle = Boolean(state.pendingTagIsJsx);
          const isSelfClosing = i > 0 && s[i - 1] === "/";
          state.pendingOpenTag = null;
          state.pendingTagIsJsx = false;
          state.pendingTagLastNonWs = "";
          state.pendingTagBraceDepth = 0;
          if (kind === "script" && !isSelfClosing) {
            inScriptMode = true;
            lastSig = "";
            resetIdent();
          } else if (kind === "style" && !isJsxStyle && !isSelfClosing) {
            isCssMode = true;
            allowStyleTagClose = true;
            urlDepth = 0;
            quote = null;
            lastSig = "";
            resetIdent();
          }
          out += ch;
          continue;
        }
        if (state.pendingOpenTag === "style" && !state.pendingTagIsJsx && !/\s/.test(ch) && ch !== "/") {
          if (
            (i === 0 || /\s/.test(s[i - 1])) &&
            state.pendingTagLastNonWs !== "=" &&
            /^jsx(?=$|[\s/>])/i.test(s.slice(i, i + 4))
          ) {
            state.pendingTagIsJsx = true;
          }
        }
        if (!/\s/.test(ch)) state.pendingTagLastNonWs = ch;
      } else {
        if (ch === "{") {
          state.pendingTagBraceDepth++;
          lastSig = "{";
          resetIdent();
          out += ch;
          continue;
        }
        if (ch === "}") {
          state.pendingTagBraceDepth--;
          lastSig = "}";
          resetIdent();
          out += ch;
          continue;
        }
      }
    }

    if (allowInlineStyleTags && !inOuterCss && !state.pendingOpenTag && ch === "<") {
      if (inScriptMode) {
        if (s[i + 1] === "/") {
          SCRIPT_TAG_CLOSE_Y.lastIndex = i;
          const scm = SCRIPT_TAG_CLOSE_Y.exec(s);
          if (scm) {
            inScriptMode = false;
            lastSig = "";
            resetIdent();
            out += scm[0];
            i += scm[0].length - 1;
            continue;
          }
        }
      } else {
        SCRIPT_TAG_OPEN_Y.lastIndex = i;
        const sco = SCRIPT_TAG_OPEN_Y.exec(s);
        if (sco) {
          const tagEnd = getHtmlOpenTagEnd(i);
          if (tagEnd <= s.length && s[tagEnd - 1] === ">") {
            const braceIdx = s.indexOf("{", i);
            if (braceIdx === -1 || braceIdx >= tagEnd) {
              const header = s.slice(i, tagEnd);
              if (!/\/>\s*$/.test(header)) {
                inScriptMode = true;
                lastSig = "";
                resetIdent();
              }
              out += header;
              i = tagEnd - 1;
              continue;
            }
          }
          state.pendingOpenTag = "script";
          state.pendingTagIsJsx = false;
          state.pendingTagLastNonWs = "";
          state.pendingTagBraceDepth = 0;
          out += sco[0];
          i += sco[0].length - 1;
          continue;
        }
        STYLE_TAG_OPEN_Y.lastIndex = i;
        const sm = STYLE_TAG_OPEN_Y.exec(s);
        if (sm) {
          const tagEnd = getHtmlOpenTagEnd(i);
          if (tagEnd <= s.length && s[tagEnd - 1] === ">") {
            const braceIdx = s.indexOf("{", i);
            if (braceIdx === -1 || braceIdx >= tagEnd) {
              const header = s.slice(i, tagEnd);
              if (!/^<style\s+jsx\b/i.test(header) && !/\/>\s*$/.test(header)) {
                isCssMode = true;
                allowStyleTagClose = true;
                urlDepth = 0;
                quote = null;
                lastSig = "";
                resetIdent();
              }
              out += header;
              i = tagEnd - 1;
              continue;
            }
          }
          state.pendingOpenTag = "style";
          state.pendingTagIsJsx = false;
          state.pendingTagLastNonWs = "";
          state.pendingTagBraceDepth = 0;
          out += sm[0];
          i += sm[0].length - 1;
          continue;
        }
      }
    }

    if (
      inOuterCss &&
      urlDepth === 0 &&
      ch === "(" &&
      /(?:^|[\s:,(])url\s*\($/i.test(s.slice(Math.max(0, i - 6), i + 1))
    ) {
      urlDepth = 1;
      out += ch;
      continue;
    }

    if (ch === '"' || ch === "'") {
      if (
        !inOuterCss &&
        ch === "'" &&
        i > 0 &&
        /[A-Za-z0-9_$]/.test(s[i - 1]) &&
        lastSig === "id" &&
        lastIdent !== "from"
      ) {
        lastSig = "'";
        resetIdent();
        out += ch;
        continue;
      }
      quote = ch;
      out += ch;
      continue;
    }

    if (urlDepth > 0 && !(top && top.type === "expr")) {
      out += ch;
      if (ch === "(") urlDepth++;
      else if (ch === ")") urlDepth--;
      continue;
    }

    if (!inOuterCss && ch === "`") {
      tplStack.push({ type: "tpl" });
      out += ch;
      continue;
    }

    if (top && top.type === "expr") {
      if (ch === "{") {
        tplStack.mutableTop().depth++;
        lastSig = "{";
        resetIdent();
        out += ch;
        continue;
      }
      if (ch === "}") {
        const mTop = tplStack.mutableTop();
        mTop.depth--;
        if (mTop.depth === 0) {
          quote = mTop.savedCssQuote ?? null;
          tplStack.pop();
        }
        lastSig = "}";
        resetIdent();
        out += ch;
        continue;
      }
    }

    const inPendingAttrHeader = Boolean(
      allowInlineStyleTags && state.pendingOpenTag && state.pendingTagBraceDepth === 0 && !(top && top.type === "expr")
    );
    if (!inPendingAttrHeader && ch === "/" && s[i + 1] === "*") {
      state.inBlockComment = true;
      out += "  ";
      i++;
      continue;
    }
    if (!inPendingAttrHeader && ch === "/" && s[i + 1] === "/") {
      out += " ".repeat(s.length - i);
      break;
    }
    if (!inOuterCss && !inPendingAttrHeader && ch === "/") {
      if (lastSlash === -2) lastSlash = s.lastIndexOf("/");
      let reEnd = -1;
      if (i < lastSlash && !shouldSkipFailedBracketRegex(s, i, failedBracketSpans)) {
        const ltCtx = getRegexLtContext(s, i, 0, allowJsx, s.length, (openTagCache ??= { openTagOffsets: null }));
        if (ltCtx.ok) {
          reEnd = skipJsRegexInExpr(s, i, lastSig, ltCtx.effMinStart, false, allowJsx);
          if (reEnd === -1) {
            recordFailedBracketSpans(s, i, lastSig, failedBracketSpans);
          }
        }
      }
      if (reEnd !== -1) {
        out += s.slice(i, reEnd);
        lastSig = "/";
        resetIdent();
        i = reEnd - 1;
        continue;
      }
    }
    if (!isCssMode && !state.pendingOpenTag && ch === "<" && s.slice(i, i + 4) === "<!--") {
      state.inMarkupComment = true;
      state.markupCommentKind = "html";
      out += "    ";
      i += 3;
      continue;
    }
    if (!isCssMode && !state.pendingOpenTag && ch === "{" && s.slice(i, i + 3) === "{/*") {
      state.inMarkupComment = true;
      state.markupCommentKind = "jsx";
      out += "   ";
      i += 2;
      continue;
    }

    if (!inOuterCss) {
      if (/[A-Za-z0-9_$]/.test(ch)) {
        const isMember = lastSig === "." || lastSig === "#";
        let wEnd = i + 1;
        while (wEnd < s.length && /[A-Za-z0-9_$]/.test(s[wEnd])) wEnd++;
        const word = s.slice(i, wEnd);
        prevIdent = lastIdentIsMember ? "" : lastIdent;
        lastIdent = word;
        lastIdentIsMember = isMember;
        lastSig =
          !isMember && /^(?:return|case|default|throw|typeof|void|delete|in|of|instanceof|new|yield|await|else|do)$/.test(word)
            ? "kw"
            : "id";
        out += word;
        i = wEnd - 1;
        continue;
      }
      if (ch === "(") {
        const isCtrl =
          !lastIdentIsMember &&
          (/^(?:if|while|for|with|catch|switch)$/.test(lastIdent) || (lastIdent === "await" && prevIdent === "for"));
        pStack.push(isCtrl);
        lastSig = "(";
        resetIdent();
      } else if (ch === ")") {
        lastSig = pStack.length > 0 && pStack.pop() ? "control)" : ")";
        resetIdent();
      } else if (ch === "=" && s[i + 1] === ">") {
        lastSig = "=>";
        resetIdent();
        out += "=>";
        i++;
        continue;
      } else if ((ch === "+" || ch === "-") && s[i + 1] === ch) {
        const isPost = lastSig === "id" || lastSig === ")" || lastSig === "]" || lastSig === "tsNonNull";
        lastSig = isPost ? "postIncDec" : ch;
        resetIdent();
        out += ch + ch;
        i++;
        continue;
      } else if (ch === "!") {
        if (s[i + 1] === "=") {
          lastSig = "=";
        } else if (lastSig === "id" || lastSig === ")" || lastSig === "]" || lastSig === "tsNonNull") {
          lastSig = "tsNonNull";
        } else {
          lastSig = "!";
        }
        resetIdent();
      } else if (!/\s/.test(ch)) {
        lastSig = ch;
        resetIdent();
      }
    }

    out += ch;
  }
  return out;
}

function camelToKebab(prop) {
  const k = String(prop || "")
    .trim()
    .replace(/^O(?=[A-Z])/, "O-")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .replace(/^(?:webkit|moz|ms|o)-/, "-$&");
  if (k === "tab-index") return "tabindex";
  if (k === "bgcolor") return "background-color";
  return k;
}

function isKnownCssPropertyName(prop) {
  if (!prop) return false;
  if (prop.startsWith("--")) return true;
  if (INTERACTION_AFFECTING_PROPERTIES.has(prop)) return true;
  if (APPEARANCE_ONLY_PROPERTIES.has(prop)) return true;
  if (APPEARANCE_PREFIX_RE.test(prop)) return true;
  if (/^-(?:webkit|moz|ms|o)-/i.test(prop)) return true;
  return false;
}

const _regexScanMetaCache = [];

function isPossibleRegexStartSig(lastSig) {
  return (
    lastSig === "" ||
    lastSig === "control)" ||
    lastSig === "=>" ||
    lastSig === "kw" ||
    (lastSig.length === 1 && "=([,:;!&|?{}~+-*%^<>".includes(lastSig))
  );
}

function findFailedSpanAt(spans, idx) {
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const sp = spans[mid];
    if (idx < sp.start) hi = mid - 1;
    else if (idx >= sp.end) lo = mid + 1;
    else return sp;
  }
  return null;
}

function insertFailedSpan(spans, start, end) {
  if (spans.length === 0) {
    spans.push({ start, end });
    return;
  }
  const last = spans[spans.length - 1];
  if (start > last.end) {
    spans.push({ start, end });
    return;
  }
  if (start <= last.end && end >= last.start) {
    last.start = Math.min(last.start, start);
    last.end = Math.max(last.end, end);
    return;
  }
  spans.push({ start, end });
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [spans[0]];
  for (let i = 1; i < spans.length; i++) {
    const cur = spans[i];
    const prev = merged[merged.length - 1];
    if (cur.start <= prev.end) {
      if (cur.end > prev.end) prev.end = cur.end;
    } else {
      merged.push(cur);
    }
  }
  spans.length = 0;
  for (const item of merged) spans.push(item);
}

function shouldSkipFailedBracketRegex(str, idx, spans, scanLimit = str.length) {
  if (!spans || spans.length === 0) return false;
  const maxEnd = spans[spans.length - 1].end;
  if (idx >= maxEnd) return false;
  const end = Math.min(scanLimit, maxEnd);
  for (let k = idx + 1; k < end; k++) {
    const ch = str[k];
    if (ch === "\n") break;
    if (ch === "\\" && k + 1 < end && str[k + 1] !== "\n") {
      k++;
      continue;
    }
    if (ch === "/") break;
    if (ch === "<" && str[k + 1] === "/" && /^<\/(?:[A-Za-z][A-Za-z0-9_.:-]*\s*>|>)/.test(str.slice(k, k + 48))) {
      break;
    }
    if (ch === "[") {
      return findFailedSpanAt(spans, k) !== null;
    }
  }
  return false;
}

function recordFailedBracketSpans(str, idx, lastSig, spans) {
  if (!isPossibleRegexStartSig(lastSig)) return;
  let k = idx + 1;
  while (k < str.length && str[k] !== "\n") {
    const ch = str[k];
    if (ch === "\\" && k + 1 < str.length && str[k + 1] !== "\n") {
      k += 2;
      continue;
    }
    if (ch === "[") {
      const existing = findFailedSpanAt(spans, k);
      if (existing) {
        if (existing.end >= str.length || str[existing.end] !== "]") break;
        k = existing.end + 1;
        continue;
      }
      const bStart = k;
      k++;
      while (k < str.length && str[k] !== "\n") {
        if (str[k] === "\\" && k + 1 < str.length && str[k + 1] !== "\n") {
          k += 2;
          continue;
        }
        if (str[k] === "]") break;
        k++;
      }
      const bEnd = k < str.length && str[k] === "]" ? k : str.length;
      insertFailedSpan(spans, bStart, bEnd);
      if (bEnd >= str.length || str[bEnd] !== "]") break;
      k = bEnd + 1;
      continue;
    }
    if (ch === "<" && str[k + 1] === "/" && /^<\/(?:[A-Za-z][A-Za-z0-9_.:-]*\s*>|>)/.test(str.slice(k, k + 48))) {
      break;
    }
    if (ch === "/") break;
    k++;
  }
}

function getRegexScanMeta(str) {
  for (let k = 0; k < _regexScanMetaCache.length; k++) {
    if (_regexScanMetaCache[k].str === str) return _regexScanMetaCache[k];
  }
  const meta = {
    str,
    lastSlash: -2,
    failedBracketSpans: [],
    openTagOffsets: null,
  };
  _regexScanMetaCache.unshift(meta);
  if (_regexScanMetaCache.length > 2) _regexScanMetaCache.pop();
  return meta;
}

class CowStack {
  constructor(head = null, base = null, topOwned = true) {
    this.head = head;
    this.base = base;
    this.topOwned = topOwned;
  }

  get length() {
    if (this.head === this.base) return 0;
    return this.head.len - (this.base ? this.base.len : 0);
  }

  isEmpty() {
    return this.head === this.base;
  }

  top() {
    return this.head !== this.base ? this.head.val : null;
  }

  root() {
    if (this.head === this.base) return null;
    if (!this.base) return this.head.rootNode.val;
    return null;
  }

  push(val) {
    const prev = this.head;
    const len = prev ? prev.len + 1 : 1;
    const node = { val, prev, len, rootNode: null };
    node.rootNode = prev ? prev.rootNode : node;
    this.head = node;
    this.topOwned = true;
    return len - (this.base ? this.base.len : 0);
  }

  pop() {
    if (this.head === this.base) return undefined;
    const val = this.head.val;
    this.head = this.head.prev;
    this.topOwned = false;
    return val;
  }

  mutableTop() {
    if (this.head === this.base) return null;
    if (!this.topOwned) {
      const h = this.head;
      const orig = h.val;
      const clonedVal =
        orig && typeof orig === "object"
          ? orig.lex
            ? { ...orig, lex: cloneJsLexState(orig.lex) }
            : { ...orig }
          : orig;
      const node = {
        val: clonedVal,
        prev: h.prev,
        len: h.len,
        rootNode: h.len === 1 ? null : h.rootNode,
      };
      if (node.rootNode === null) node.rootNode = node;
      this.head = node;
      this.topOwned = true;
    }
    return this.head.val;
  }

  clone() {
    this.topOwned = false;
    return new CowStack(this.head, this.base, false);
  }

  sliceFrom1() {
    if (this.head === this.base || this.head.len <= 1 || this.base !== null) {
      return new CowStack();
    }
    this.topOwned = false;
    return new CowStack(this.head, this.head.rootNode, false);
  }

  clear() {
    this.head = this.base;
    this.topOwned = true;
  }
}

function toCowStack(src) {
  if (src instanceof CowStack) return src.clone();
  const st = new CowStack();
  if (Array.isArray(src)) {
    for (let i = 0; i < src.length; i++) {
      const f = src[i];
      st.push(f && typeof f === "object" ? (f.lex ? { ...f, lex: cloneJsLexState(f.lex) } : { ...f }) : f);
    }
  }
  return st;
}

function buildOpenTagOffsets(str) {
  const map = new Map();
  if (!str.includes("<")) return map;
  const re = /<([A-Za-z][A-Za-z0-9_.:-]*)(?=[\s/>])/g;
  let m;
  while ((m = re.exec(str)) !== null) {
    const tag = m[1];
    let list = map.get(tag);
    if (!list) {
      list = [];
      map.set(tag, list);
    }
    list.push(m.index);
  }
  return map;
}

function hasOpenTagInRange(openTagOffsets, tagName, minStart, endExclusive) {
  const list = openTagOffsets.get(tagName);
  if (!list || list.length === 0) return false;
  const maxPos = endExclusive - tagName.length - 2;
  if (maxPos < minStart) return false;
  if (list[0] >= minStart) return list[0] <= maxPos;
  let lo = 0;
  let hi = list.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid] < minStart) lo = mid + 1;
    else hi = mid - 1;
  }
  return lo < list.length && list[lo] <= maxPos;
}

function getRegexLtContext(str, idx, minStart, allowJsx, limit = str.length, openTagCache = null) {
  if (idx <= minStart || str[idx - 1] !== "<") {
    return { ok: true, effMinStart: minStart };
  }
  const nx = idx + 1 < limit ? str[idx + 1] : "";
  if (!nx || nx === ">" || /\s/.test(nx)) {
    return { ok: false, effMinStart: minStart };
  }
  if (allowJsx) {
    const closeM = /^([A-Za-z][A-Za-z0-9_.:-]*)\s*>(\/)?/.exec(str.slice(idx + 1, Math.min(limit, idx + 48)));
    if (closeM) {
      if (!closeM[2]) {
        return { ok: false, effMinStart: minStart };
      }
      const cache = openTagCache || getRegexScanMeta(str);
      const offsets = (cache.openTagOffsets ??= buildOpenTagOffsets(str));
      if (hasOpenTagInRange(offsets, closeM[1], minStart, idx - 1)) {
        return { ok: false, effMinStart: minStart };
      }
    }
  }
  return { ok: true, effMinStart: idx };
}

function trySkipJsRegexFast(str, idx, lastSig, minStart = 0, limit = str.length, allowJsx = true) {
  if (idx < minStart || idx >= limit || str[idx] !== "/") return -1;
  const nx = idx + 1 < limit ? str[idx + 1] : "";
  if (!nx || nx === "/" || nx === "*" || nx === ">") return -1;
  const meta = getRegexScanMeta(str);
  if (meta.lastSlash === -2) meta.lastSlash = str.lastIndexOf("/");
  if (idx >= meta.lastSlash) return -1;
  if (limit < str.length) {
    const nsLim = str.indexOf("/", idx + 1);
    if (nsLim === -1 || nsLim >= limit) return -1;
  }
  const ltCtx = getRegexLtContext(str, idx, minStart, allowJsx, limit, meta);
  if (!ltCtx.ok) return -1;
  if (shouldSkipFailedBracketRegex(str, idx, meta.failedBracketSpans)) {
    return -1;
  }
  const reEnd = skipJsRegexInExpr(str, idx, lastSig, ltCtx.effMinStart, false, allowJsx);
  if (reEnd === -1) {
    recordFailedBracketSpans(str, idx, lastSig, meta.failedBracketSpans);
    return -1;
  }
  return reEnd <= limit ? reEnd : -1;
}

function createJsLexState(tplStack = null) {
  return {
    quote: null,
    tplStack: toCowStack(tplStack),
    lastSig: "",
    lastIdent: "",
    prevIdent: "",
    lastIdentIsMember: false,
    pStack: new CowStack(),
    identEnd: -1,
    arrowGtIdx: -1,
    incEnd: -1,
  };
}

function resetJsLexIdent(st) {
  st.lastIdent = "";
  st.prevIdent = "";
  st.lastIdentIsMember = false;
}

function resetJsLexLineOffsets(st) {
  if (!st) return;
  st.identEnd = -1;
  st.arrowGtIdx = -1;
  st.incEnd = -1;
}

const JS_EXPR_KW_RE = /^(?:return|case|default|throw|typeof|void|delete|in|of|instanceof|new|yield|await|else|do)$/;

function updateJsLexSigAt(str, i, st, limit = str.length) {
  if (st.identEnd !== undefined && i < st.identEnd) return;
  if (st.arrowGtIdx === i) return;
  if (st.incEnd !== undefined && i < st.incEnd) return;
  const ch = str[i];
  if (/[A-Za-z0-9_$]/.test(ch)) {
    const isMember = st.lastSig === "." || st.lastSig === "#";
    let wEnd = i + 1;
    while (wEnd < limit && /[A-Za-z0-9_$]/.test(str[wEnd])) wEnd++;
    const word = str.slice(i, wEnd);
    st.prevIdent = st.lastIdentIsMember ? "" : (st.lastIdent || "");
    st.lastIdent = word;
    st.lastIdentIsMember = isMember;
    st.lastSig = !isMember && JS_EXPR_KW_RE.test(word) ? "kw" : "id";
    st.identEnd = wEnd;
    return;
  }
  if (ch === "(") {
    const isCtrl =
      !st.lastIdentIsMember &&
      (/^(?:if|while|for|with|catch|switch)$/.test(st.lastIdent || "") || (st.lastIdent === "await" && st.prevIdent === "for"));
    if (!st.pStack) st.pStack = new CowStack();
    st.pStack.push(isCtrl);
    st.lastSig = "(";
    resetJsLexIdent(st);
    return;
  }
  if (ch === ")") {
    st.lastSig = st.pStack && !st.pStack.isEmpty() && st.pStack.pop() ? "control)" : ")";
    resetJsLexIdent(st);
    return;
  }
  if (ch === "=" && i + 1 < limit && str[i + 1] === ">") {
    st.lastSig = "=>";
    st.arrowGtIdx = i + 1;
    resetJsLexIdent(st);
    return;
  }
  if ((ch === "+" || ch === "-") && i + 1 < limit && str[i + 1] === ch) {
    const isPost = st.lastSig === "id" || st.lastSig === ")" || st.lastSig === "]" || st.lastSig === "tsNonNull";
    st.lastSig = isPost ? "postIncDec" : ch;
    st.incEnd = i + 2;
    resetJsLexIdent(st);
    return;
  }
  if (ch === "!") {
    if (i + 1 < limit && str[i + 1] === "=") st.lastSig = "=";
    else if (st.lastSig === "id" || st.lastSig === ")" || st.lastSig === "]" || st.lastSig === "tsNonNull") st.lastSig = "tsNonNull";
    else st.lastSig = "!";
    resetJsLexIdent(st);
    return;
  }
  if (!/\s/.test(ch)) {
    st.lastSig = ch;
    resetJsLexIdent(st);
  }
}

function cloneJsLexState(st) {
  if (!st) return null;
  return {
    quote: st.quote ?? null,
    tplStack: toCowStack(st.tplStack),
    lastSig: st.lastSig || "",
    lastIdent: st.lastIdent || "",
    prevIdent: st.prevIdent || "",
    lastIdentIsMember: Boolean(st.lastIdentIsMember),
    pStack: toCowStack(st.pStack),
    identEnd: -1,
    arrowGtIdx: -1,
    incEnd: -1,
  };
}

function splitTopLevelByChar(str, sepChar, initialLex = null) {
  const parts = [];
  let cur = "";
  const st = cloneJsLexState(initialLex) || createJsLexState();
  let pDepth = 0;
  let bDepth = 0;
  let brDepth = 0;
  for (let i = 0; i < str.length; i++) {
    const consumed = stepJsStringOrTpl(str, i, st);
    if (consumed !== -1) {
      cur += str.slice(i, consumed + 1);
      i = consumed;
      continue;
    }
    const ch = str[i];
    if (ch === "(") {
      pDepth++;
      cur += ch;
    } else if (ch === ")") {
      pDepth = Math.max(0, pDepth - 1);
      cur += ch;
    } else if (ch === "{") {
      bDepth++;
      cur += ch;
    } else if (ch === "}") {
      bDepth = Math.max(0, bDepth - 1);
      cur += ch;
    } else if (ch === "[") {
      brDepth++;
      cur += ch;
    } else if (ch === "]") {
      brDepth = Math.max(0, brDepth - 1);
      cur += ch;
    } else if (ch === sepChar && pDepth === 0 && bDepth === 0 && brDepth === 0) {
      parts.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

function extractCssDeclsFromCssText(rawCssText, allowMissingSemicolon = false) {
  const out = [];
  const s = String(rawCssText || "").trim();
  if (!s) return out;

  const candidates = [];
  let cur = "";
  let quote = null;
  let pDepth = 0;
  let interpDepth = 0;
  const interpTplStack = [];

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (interpDepth > 0) {
      cur += ch;
      const top = interpTplStack.length > 0 ? interpTplStack[interpTplStack.length - 1] : null;
      if (top && top.type === "tpl") {
        if (ch === "\\" && i + 1 < s.length) {
          cur += s[++i];
          continue;
        }
        if (ch === "$" && s[i + 1] === "{") {
          interpTplStack.push({ type: "expr", depth: 1 });
          cur += "{";
          i++;
          continue;
        }
        if (ch === "`") interpTplStack.pop();
        continue;
      }
      if (quote) {
        if (ch === "\\" && i + 1 < s.length) {
          cur += s[++i];
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === "`") {
        interpTplStack.push({ type: "tpl" });
        continue;
      }
      if (top && top.type === "expr") {
        if (ch === "{") top.depth++;
        else if (ch === "}") {
          top.depth--;
          if (top.depth === 0) interpTplStack.pop();
        }
        continue;
      }
      if (ch === "{") interpDepth++;
      else if (ch === "}") interpDepth--;
      continue;
    }
    if (quote) {
      cur += ch;
      if (ch === "\\" && i + 1 < s.length) {
        cur += s[++i];
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if ((ch === "#" || ch === "$") && s[i + 1] === "{") {
      interpDepth++;
      cur += `${ch}{`;
      i++;
      continue;
    }
    if (ch === "(") {
      pDepth++;
      cur += ch;
      continue;
    }
    if (ch === ")") {
      pDepth = Math.max(0, pDepth - 1);
      cur += ch;
      continue;
    }
    if (pDepth === 0 && ch === "{") {
      // Discard selector / at-rule header preceding `{`
      cur = "";
      continue;
    }
    if (pDepth === 0 && (ch === ";" || ch === "}")) {
      if (cur.trim()) candidates.push({ text: cur.trim(), terminated: true });
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) {
    candidates.push({ text: cur.trim(), terminated: false });
  }

  for (const cand of candidates) {
    const seg = cand.text;
    if (!seg || seg.startsWith("@") || seg.startsWith("$")) continue;
    const colonIdx = seg.indexOf(":");
    if (colonIdx <= 0) continue;
    const rawProp = seg.slice(0, colonIdx).trim();
    const rawVal = seg.slice(colonIdx + 1).trim();
    if (!/^(?:--[A-Za-z0-9_-]+|-(?:webkit|moz|ms|o)-[A-Za-z0-9-]+|[A-Za-z][A-Za-z0-9-]*)$/i.test(rawProp)) continue;
    const prop = rawProp.toLowerCase();
    if (CSS_PSEUDO_SELECTOR_NAMES.has(prop)) continue;
    if (!rawVal) {
      if (isKnownCssPropertyName(prop)) {
        out.push({ prop, value: "" });
      }
      continue;
    }
    if (isTsTypeValue(rawVal)) continue;
    const pseudoHead = rawVal.split("(")[0].trim().toLowerCase();
    if (
      !isKnownCssPropertyName(prop) &&
      (CSS_PSEUDO_SELECTOR_NAMES.has(pseudoHead) ||
        (allowMissingSemicolon && !cand.terminated && !/^\s/.test(seg.slice(colonIdx + 1))))
    ) {
      continue;
    }
    if (!cand.terminated && !allowMissingSemicolon && !isKnownCssPropertyName(prop)) continue;
    out.push({ prop, value: rawVal });
  }
  return out;
}

function skipTsReturnTypeToArrow(str, startIdx, scanEnd) {
  const st = createJsLexState();
  let pDepth = 0;
  let bDepth = 0;
  let brDepth = 0;
  let aDepth = 0;
  for (let i = startIdx; i < scanEnd; i++) {
    const consumed = stepJsStringOrTpl(str, i, st, startIdx, scanEnd, true);
    if (consumed !== -1) {
      i = consumed;
      continue;
    }
    const ch = str[i];
    if (ch === "=" && i + 1 < scanEnd && str[i + 1] === ">") {
      if (pDepth === 0 && bDepth === 0 && brDepth === 0 && aDepth === 0) return i;
      i++;
      continue;
    }
    if ((ch === "," || ch === ";") && pDepth === 0 && bDepth === 0 && brDepth === 0 && aDepth === 0) return -1;
    if (ch === "(") pDepth++;
    else if (ch === ")") {
      if (pDepth === 0) return -1;
      pDepth--;
    } else if (ch === "{") bDepth++;
    else if (ch === "}") {
      if (bDepth === 0) return -1;
      bDepth--;
    } else if (ch === "[") brDepth++;
    else if (ch === "]") {
      if (brDepth === 0) return -1;
      brDepth--;
    } else if (ch === "<") aDepth++;
    else if (ch === ">") {
      if (aDepth === 0) return -1;
      aDepth--;
    }
  }
  return -1;
}

function matchStyleArrowBraceIdx(str, startIdx, scanEnd) {
  let p = startIdx;
  while (p < scanEnd && /\s/.test(str[p])) p++;
  if (p >= scanEnd) return -1;
  if (str[p] === "{") return p;
  let afterParams = -1;
  if (str[p] === "(") {
    const endArrow = extractBalancedDelim(str, p, "(", ")", scanEnd);
    if (endArrow !== -1 && endArrow < scanEnd) {
      afterParams = endArrow + 1;
    }
  } else if (/[A-Za-z_$]/.test(str[p])) {
    let k = p + 1;
    while (k < scanEnd && /[A-Za-z0-9_$]/.test(str[k])) k++;
    afterParams = k;
  }
  if (afterParams === -1) return -1;
  let k = afterParams;
  while (k < scanEnd && /\s/.test(str[k])) k++;
  if (k < scanEnd && str[k] === ":" && str[p] === "(") {
    const arrowAt = skipTsReturnTypeToArrow(str, k + 1, scanEnd);
    if (arrowAt === -1) return -1;
    k = arrowAt;
  }
  if (k + 1 < scanEnd && str[k] === "=" && str[k + 1] === ">") {
    k += 2;
    while (k < scanEnd && /\s/.test(str[k])) k++;
    while (k < scanEnd && str[k] === "(") {
      k++;
      while (k < scanEnd && /\s/.test(str[k])) k++;
    }
    if (k < scanEnd && str[k] === "{") return k;
  }
  return -1;
}

function isCallParenBefore(str, parenIdx, minStart = 0) {
  let k = parenIdx - 1;
  while (k >= minStart && /\s/.test(str[k])) k--;
  if (k < minStart) return false;
  if (str[k] === ")" || str[k] === "]") return true;
  if (!/[A-Za-z0-9_$]/.test(str[k])) return false;
  let wStart = k;
  while (wStart > minStart && /[A-Za-z0-9_$]/.test(str[wStart - 1])) wStart--;
  return !JS_EXPR_KW_RE.test(str.slice(wStart, k + 1));
}

function extractArrayStyleObjectSpans(text, arrStart, arrEnd) {
  const spans = [];
  const st = createJsLexState();
  const parenKindStack = [];
  let callDepth = 0;
  let bDepth = 0;
  for (let i = arrStart + 1; i < arrEnd; i++) {
    const consumed = stepJsStringOrTpl(text, i, st, arrStart + 1, arrEnd, true);
    if (consumed !== -1) {
      i = consumed;
      continue;
    }
    const ch = text[i];
    if (ch === "(") {
      const isCall = isCallParenBefore(text, i, arrStart + 1);
      parenKindStack.push(isCall);
      if (isCall) callDepth++;
    } else if (ch === ")") {
      if (parenKindStack.length > 0 && parenKindStack.pop()) callDepth--;
    } else if (ch === "{") {
      if (callDepth === 0 && bDepth === 0) {
        const closeObj = extractBalancedDelim(text, i, "{", "}", arrEnd);
        const end = closeObj !== -1 && closeObj <= arrEnd ? closeObj : arrEnd;
        spans.push({ start: i + 1, end, unclosed: closeObj === -1 });
        if (closeObj === -1 || closeObj >= arrEnd) break;
        st.lastSig = "}";
        resetJsLexIdent(st);
        i = closeObj;
        continue;
      }
      bDepth++;
    } else if (ch === "}" && bDepth > 0) {
      bDepth--;
    }
  }
  return spans;
}

function findClosingAttrQuote(str, valStart, attrQuote) {
  for (let i = valStart; i < str.length; i++) {
    if (str[i] === "\\" && i + 1 < str.length) {
      i++;
      continue;
    }
    if (str[i] === attrQuote) return i;
  }
  return -1;
}

function extractInlineStyleObjectSpans(text, nonCodeMask = null) {
  const spans = [];
  const re = /(?:\b(style|sx|css)[ \t]*=[ \t]*\{|(?::|v-bind:)style[ \t]*=[ \t]*(["']))/gi;
  let lastEnd = 0;
  for (const m of text.matchAll(re)) {
    if (m.index < lastEnd) continue;
    if (nonCodeMask && nonCodeMask[m.index]) continue;
    if (m[1]) {
      const attrOpen = m.index + m[0].length - 1;
      const attrClose = extractBalancedDelim(text, attrOpen, "{", "}");
      const scanEnd = attrClose !== -1 ? attrClose : text.length;
      let p = attrOpen + 1;
      while (p < scanEnd && /\s/.test(text[p])) p++;
      let objBrace = -1;
      let arrSpans = null;
      if (p < scanEnd && text[p] === "{") {
        objBrace = p;
      } else if (/^(?:sx|css)$/i.test(m[1])) {
        if (text[p] === "[") {
          const closeArr = extractBalancedDelim(text, p, "[", "]", scanEnd);
          const arrEnd = closeArr !== -1 && closeArr <= scanEnd ? closeArr : scanEnd;
          arrSpans = extractArrayStyleObjectSpans(text, p, arrEnd);
        } else {
          objBrace = matchStyleArrowBraceIdx(text, p, scanEnd);
        }
      }
      if (objBrace !== -1) {
        const closeObj = extractBalancedDelim(text, objBrace, "{", "}", scanEnd);
        if (closeObj === -1 || closeObj > scanEnd) {
          spans.push({ start: objBrace + 1, end: scanEnd });
          if (attrClose === -1) break;
          lastEnd = attrClose + 1;
        } else {
          spans.push({ start: objBrace + 1, end: closeObj });
          lastEnd = (attrClose !== -1 ? attrClose : closeObj) + 1;
        }
      } else if (arrSpans !== null) {
        for (const item of arrSpans) spans.push(item);
        if (attrClose === -1) break;
        lastEnd = attrClose + 1;
      } else if (attrClose !== -1) {
        lastEnd = attrClose + 1;
      } else {
        break;
      }
    } else if (m[2]) {
      const attrQuote = m[2];
      const valStart = m.index + m[0].length;
      const attrCloseQuote = findClosingAttrQuote(text, valStart, attrQuote);
      const scanEnd = attrCloseQuote !== -1 ? attrCloseQuote : text.length;
      let p = valStart;
      while (p < scanEnd && /\s/.test(text[p])) p++;
      if (p < scanEnd && text[p] === "{") {
        const closeObj = extractBalancedDelim(text, p, "{", "}", scanEnd);
        const end = closeObj !== -1 && closeObj <= scanEnd ? closeObj : scanEnd;
        spans.push({ start: p + 1, end });
      } else if (p < scanEnd && text[p] === "[") {
        const closeArr = extractBalancedDelim(text, p, "[", "]", scanEnd);
        const arrEnd = closeArr !== -1 && closeArr <= scanEnd ? closeArr : scanEnd;
        for (const item of extractArrayStyleObjectSpans(text, p, arrEnd)) spans.push(item);
      }
      if (attrCloseQuote === -1) break;
      lastEnd = attrCloseQuote + 1;
    }
  }
  return spans;
}

function findStyleCallArgSpans(code, callOpenParenIdx) {
  const closeCall = extractBalancedDelim(code, callOpenParenIdx, "(", ")");
  const scanEnd = closeCall !== -1 ? closeCall : code.length;
  const spans = [];
  const pushExprSpan = (start, end, fallbackArrayScan) => {
    const bIdx = matchStyleArrowBraceIdx(code, start, end);
    if (bIdx !== -1) {
      const closeB = extractBalancedDelim(code, bIdx, "{", "}", end);
      spans.push({
        start: bIdx + 1,
        end: closeB !== -1 && closeB <= end ? closeB : end,
        unclosed: closeB === -1,
      });
    } else if (fallbackArrayScan) {
      for (const sp of extractArrayStyleObjectSpans(code, start - 1, end)) {
        spans.push(sp);
      }
    }
  };
  let argStart = callOpenParenIdx + 1;
  while (argStart < scanEnd) {
    const commaIdx = findTopLevelComma(code, argStart, scanEnd);
    const argEnd = commaIdx !== -1 ? commaIdx : scanEnd;
    let p = argStart;
    while (p < argEnd && /\s/.test(code[p])) p++;
    if (p < argEnd) {
      if (code[p] === "[") {
        const closeArr = extractBalancedDelim(code, p, "[", "]", argEnd);
        const arrEnd = closeArr !== -1 && closeArr <= argEnd ? closeArr : argEnd;
        let elStart = p + 1;
        while (elStart < arrEnd) {
          const elComma = findTopLevelComma(code, elStart, arrEnd);
          const elEnd = elComma !== -1 ? elComma : arrEnd;
          let ep = elStart;
          while (ep < elEnd && /\s/.test(code[ep])) ep++;
          if (ep < elEnd) pushExprSpan(ep, elEnd, true);
          if (elComma === -1) break;
          elStart = elComma + 1;
        }
      } else {
        pushExprSpan(p, argEnd, false);
      }
    }
    if (commaIdx === -1) break;
    argStart = commaIdx + 1;
  }
  return { spans, closeCall };
}

function extractStyleCallObjectSpans(text, isVanillaExtract = false, scanAngles = null, extraCallOpenParens = null, nonCodeMask = null) {
  const spans = [];
  const seenOpenParens = new Set();
  const handleCall = (pos) => {
    if (seenOpenParens.has(pos)) return null;
    seenOpenParens.add(pos);
    const { spans: callSpans, closeCall } = findStyleCallArgSpans(text, pos);
    for (const sp of callSpans) {
      spans.push({ start: sp.start, end: sp.end });
    }
    if (closeCall === -1) return { stop: true };
    return { nextEnd: closeCall + 1 };
  };
  if (Array.isArray(extraCallOpenParens)) {
    for (const pos of extraCallOpenParens) {
      if (typeof pos === "number" && pos >= 0) handleCall(pos);
    }
  }
  iterStyleCallArgOpenParens(text, isVanillaExtract, handleCall, scanAngles, nonCodeMask);
  return spans;
}

function stripStyleFactoryPrefix(text, isVanillaExtract = false, scanAngles = null) {
  const spans = extractStyleCallObjectSpans(text, isVanillaExtract, scanAngles);
  if (spans.length === 0) return text;
  return text.slice(spans[0].start, spans[0].end);
}

function stepJsStringOrTpl(str, i, st, minStart = 0, limit = str.length, allowJsx = true) {
  const ch = str[i];
  const top = st.tplStack.top();
  if (top && top.type === "tpl") {
    if (ch === "\\" && i + 1 < limit) return i + 1;
    if (ch === "$" && i + 1 < limit && str[i + 1] === "{") {
      st.tplStack.push({ type: "expr", depth: 1 });
      st.lastSig = "{";
      resetJsLexIdent(st);
      return i + 1;
    }
    if (ch === "`") {
      st.tplStack.pop();
      st.lastSig = "`";
      resetJsLexIdent(st);
    }
    return i;
  }
  if (st.quote) {
    if (ch === "\\" && i + 1 < limit) return i + 1;
    if (ch === st.quote) {
      st.lastSig = st.quote;
      st.quote = null;
      resetJsLexIdent(st);
    }
    return i;
  }
  if (ch === '"' || ch === "'") {
    if (
      ch === "'" &&
      i > minStart &&
      /[A-Za-z0-9_$]/.test(str[i - 1]) &&
      st.lastSig === "id" &&
      st.lastIdent !== "from"
    ) {
      updateJsLexSigAt(str, i, st, limit);
      return -1;
    }
    st.quote = ch;
    return i;
  }
  if (ch === "`") {
    st.tplStack.push({ type: "tpl" });
    return i;
  }
  if (top && top.type === "expr") {
    if (ch === "{") {
      st.tplStack.mutableTop().depth++;
      st.lastSig = "{";
      resetJsLexIdent(st);
      return i;
    }
    if (ch === "}") {
      const mTop = st.tplStack.mutableTop();
      mTop.depth--;
      if (mTop.depth === 0) st.tplStack.pop();
      st.lastSig = "}";
      resetJsLexIdent(st);
      return i;
    }
  }
  if (ch === "/") {
    const reEnd = trySkipJsRegexFast(str, i, st.lastSig || "", minStart, limit, allowJsx);
    if (reEnd !== -1) {
      st.lastSig = "/";
      resetJsLexIdent(st);
      return reEnd - 1;
    }
  }
  updateJsLexSigAt(str, i, st, limit);
  return -1;
}

function truncateAtUnmatchedCloseBraceInfo(str, initialLex = null, initialDepth = 0) {
  const st = cloneJsLexState(initialLex) || createJsLexState();
  let bDepth = initialDepth;
  for (let i = 0; i < str.length; i++) {
    const consumed = stepJsStringOrTpl(str, i, st);
    if (consumed !== -1) {
      i = consumed;
      continue;
    }
    if (str[i] === "{") {
      bDepth++;
    } else if (str[i] === "}") {
      if (bDepth === 0) return { text: str.slice(0, i), endDepth: 0, truncated: true };
      bDepth--;
    }
  }
  return { text: str, endDepth: bDepth, truncated: false };
}

function truncateAtUnmatchedCloseBrace(str, initialLex = null, initialDepth = 0) {
  return truncateAtUnmatchedCloseBraceInfo(str, initialLex, initialDepth).text;
}

function stripUnmatchedBraces(rawEntry, initialLex = null) {
  let s = rawEntry.trim().replace(/^\{+/, "").trim();
  let open = 0;
  let close = 0;
  const st = cloneJsLexState(initialLex) || createJsLexState();
  for (let i = 0; i < s.length; i++) {
    const consumed = stepJsStringOrTpl(s, i, st);
    if (consumed !== -1) {
      i = consumed;
      continue;
    }
    const ch = s[i];
    if (ch === "{") open++;
    else if (ch === "}") close++;
  }
  while (close > open && s.endsWith("}")) {
    s = s.slice(0, -1).trim();
    close--;
  }
  return s;
}

function findTopLevelColon(entry, initialLex = null) {
  const st = cloneJsLexState(initialLex) || createJsLexState();
  let pDepth = 0;
  let bDepth = 0;
  for (let i = 0; i < entry.length; i++) {
    const consumed = stepJsStringOrTpl(entry, i, st);
    if (consumed !== -1) {
      i = consumed;
      continue;
    }
    const ch = entry[i];
    if (ch === "(") pDepth++;
    else if (ch === ")") pDepth = Math.max(0, pDepth - 1);
    else if (ch === "{") bDepth++;
    else if (ch === "}") bDepth = Math.max(0, bDepth - 1);
    else if (ch === ":" && pDepth === 0 && bDepth === 0) return i;
  }
  return -1;
}

function extractReturnStyleObjectDecls(stmt, depth, isVanillaExtract) {
  const out = [];
  if (depth > 8 || !/\breturn\b/.test(stmt)) return out;
  const st = createJsLexState();
  let bDepth = 0;
  let lastArrow = false;
  const fnBraceDepths = [];
  for (let i = 0; i < stmt.length; i++) {
    const consumed = stepJsStringOrTpl(stmt, i, st);
    if (consumed !== -1) {
      lastArrow = false;
      i = consumed;
      continue;
    }
    const ch = stmt[i];
    if (ch === "=" && stmt[i + 1] === ">") {
      lastArrow = true;
      i++;
      continue;
    }
    if (ch === "{") {
      if (lastArrow) fnBraceDepths.push(bDepth);
      bDepth++;
      lastArrow = false;
      continue;
    }
    if (ch === "}") {
      if (bDepth > 0) bDepth--;
      if (fnBraceDepths.length > 0 && fnBraceDepths[fnBraceDepths.length - 1] === bDepth) {
        fnBraceDepths.pop();
      }
      lastArrow = false;
      continue;
    }
    if (!/\s/.test(ch) && ch !== "(") lastArrow = false;
    if (
      fnBraceDepths.length === 0 &&
      ch === "r" &&
      stmt.startsWith("return", i) &&
      (i === 0 || !/[A-Za-z0-9_$.]/.test(stmt[i - 1])) &&
      (i + 6 >= stmt.length || !/[A-Za-z0-9_$]/.test(stmt[i + 6]))
    ) {
      let j = i + 6;
      while (j < stmt.length && /\s/.test(stmt[j])) j++;
      if (stmt[j] === "(") {
        j++;
        while (j < stmt.length && /\s/.test(stmt[j])) j++;
      }
      if (stmt[j] === "{") {
        const closeB = extractBalancedDelim(stmt, j, "{", "}");
        const inner = stmt.slice(j + 1, closeB !== -1 ? closeB : stmt.length).trim();
        if (inner) for (const item of extractCssDeclsFromJsStyleObjText(inner, depth, isVanillaExtract)) out.push(item);
        i = closeB !== -1 ? closeB : stmt.length - 1;
        if (closeB !== -1) {
          st.lastSig = "}";
          resetJsLexIdent(st);
        }
        continue;
      }
    }
  }
  return out;
}

function isStylexConditionKey(rawKey) {
  return rawKey === "default" || rawKey.startsWith(":") || rawKey.startsWith("@");
}

const TS_TYPE_OR_IFACE_DECL_RE =
  /^\s*(?:export\s+(?:default\s+)?)?(?:declare\s+(?:const|let|var|function|(?:abstract\s+)?class|namespace|module|global)\b|(?:declare\s+)?(?:interface\s+[A-Za-z_$]|type\s+[A-Za-z_$][A-Za-z0-9_$]*\s*(?:$|=|<)))/;
const TS_CLASS_HEADER_RE = /^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\b/;

function createStyleObjKeyTracker() {
  return {
    ...createJsLexState(),
    braceDepth: 0,
    keyStack: [],
    keyBuf: "",
    keyBufHasWs: false,
    sawColon: false,
    pendingTsType: false,
    pendingTsIsAlias: false,
    pendingTsNeedEq: false,
    pendingTsIsClassHeader: false,
    pendingTsSawImplements: false,
    pendingTsAngle: 0,
    pendingTsParen: 0,
    pendingTsBracket: 0,
    pendingTsExtends: false,
    pendingTsCont: false,
    tsTypeBaseDepth: 0,
    tsTypeDepth: -1,
    tsTypeIsAlias: false,
    strStart: -1,
  };
}

function clearPendingTsType(tracker) {
  tracker.pendingTsType = false;
  tracker.pendingTsIsAlias = false;
  tracker.pendingTsNeedEq = false;
  tracker.pendingTsIsClassHeader = false;
  tracker.pendingTsSawImplements = false;
  tracker.pendingTsAngle = 0;
  tracker.pendingTsParen = 0;
  tracker.pendingTsBracket = 0;
  tracker.pendingTsExtends = false;
  tracker.pendingTsCont = false;
}

function isTsTypeContinuingOnLine(tracker, line) {
  if (!tracker.pendingTsType) return false;
  if (tracker.quote || !tracker.tplStack.isEmpty()) return true;
  if (/^\s*$/.test(line)) return true;
  if (
    tracker.pendingTsCont ||
    tracker.pendingTsAngle > 0 ||
    tracker.pendingTsParen > 0 ||
    tracker.pendingTsBracket > 0
  ) {
    return true;
  }
  return /^\s*(?:\||&|\{|\}|extends\b|implements\b|<|>|\)|\]|\?|:|\.|=>|\[|=)/.test(line);
}

function isTsPendingDeclActive(tracker, line) {
  if (!tracker.pendingTsType) return false;
  if (tracker.pendingTsIsClassHeader && tracker.pendingTsAngle === 0 && !tracker.pendingTsSawImplements) {
    return false;
  }
  return isTsTypeContinuingOnLine(tracker, line);
}

function getEnclosingStyleCssProp(tracker) {
  if (!tracker || tracker.tsTypeDepth !== -1) return null;
  for (let i = tracker.keyStack.length - 1; i >= 0; i--) {
    const f = tracker.keyStack[i];
    if (f.isCondition) continue;
    return f.prop || null;
  }
  return null;
}

function advanceStyleObjKeyTracker(line, tracker) {
  resetJsLexLineOffsets(tracker);
  tracker.strStart = -1;
  if (tracker.pendingTsType && !isTsTypeContinuingOnLine(tracker, line)) {
    clearPendingTsType(tracker);
  }
  if (
    tracker.tsTypeDepth === -1 &&
    !tracker.quote &&
    tracker.tplStack.isEmpty()
  ) {
    if (TS_TYPE_OR_IFACE_DECL_RE.test(line)) {
      const isNeedEq = /^\s*(?:export\s+(?:default\s+)?)?(?:declare\s+)?type\b/.test(line);
      const isAlias = isNeedEq || /^\s*(?:export\s+(?:default\s+)?)?declare\s+(?:const|let|var|function)\b/.test(line);
      tracker.pendingTsType = true;
      tracker.pendingTsIsAlias = isAlias;
      tracker.pendingTsNeedEq = isNeedEq;
      tracker.pendingTsIsClassHeader = false;
      tracker.pendingTsSawImplements = false;
      tracker.pendingTsAngle = 0;
      tracker.pendingTsParen = 0;
      tracker.pendingTsBracket = 0;
      tracker.pendingTsExtends = false;
      tracker.pendingTsCont = false;
      tracker.tsTypeBaseDepth = tracker.braceDepth;
    } else if (TS_CLASS_HEADER_RE.test(line)) {
      tracker.pendingTsType = true;
      tracker.pendingTsIsAlias = false;
      tracker.pendingTsNeedEq = false;
      tracker.pendingTsIsClassHeader = true;
      tracker.pendingTsSawImplements = false;
      tracker.pendingTsAngle = 0;
      tracker.pendingTsParen = 0;
      tracker.pendingTsBracket = 0;
      tracker.pendingTsExtends = false;
      tracker.pendingTsCont = false;
      tracker.tsTypeBaseDepth = tracker.braceDepth;
    }
  }
  const n = line.length;
  for (let i = 0; i < n; i++) {
    const wasInStr =
      Boolean(tracker.quote) ||
      (!tracker.tplStack.isEmpty() && tracker.tplStack.top().type === "tpl");
    const consumed = stepJsStringOrTpl(line, i, tracker, 0, n, true);
    if (consumed !== -1) {
      const nowInStr =
        Boolean(tracker.quote) ||
        (!tracker.tplStack.isEmpty() && tracker.tplStack.top().type === "tpl");
      if (!wasInStr && nowInStr && (line[i] === '"' || line[i] === "'") && tracker.tplStack.isEmpty()) {
        tracker.strStart = i;
      } else if (wasInStr && !nowInStr && tracker.strStart !== -1 && !tracker.sawColon && tracker.tplStack.isEmpty()) {
        tracker.keyBuf = tracker.keyBuf.trim() === "" ? line.slice(tracker.strStart, i + 1) : "";
        tracker.keyBufHasWs = false;
        tracker.strStart = -1;
      } else if (!wasInStr && !nowInStr) {
        tracker.keyBuf = "";
        tracker.keyBufHasWs = false;
        tracker.strStart = -1;
      }
      i = consumed;
      continue;
    }
    const ch = line[i];
    if (tracker.pendingTsType) {
      if (ch === "<") tracker.pendingTsAngle++;
      else if (ch === ">" && tracker.arrowGtIdx !== i && tracker.pendingTsAngle > 0) tracker.pendingTsAngle--;
      else if (ch === "(") tracker.pendingTsParen++;
      else if (ch === ")" && tracker.pendingTsParen > 0) tracker.pendingTsParen--;
      else if (ch === "[") tracker.pendingTsBracket++;
      else if (ch === "]" && tracker.pendingTsBracket > 0) tracker.pendingTsBracket--;
      else if (
        ch === "=" &&
        tracker.pendingTsNeedEq &&
        tracker.pendingTsAngle === 0 &&
        tracker.pendingTsParen === 0 &&
        tracker.pendingTsBracket === 0 &&
        tracker.braceDepth <= tracker.tsTypeBaseDepth &&
        line[i + 1] !== ">" &&
        line[i + 1] !== "="
      ) {
        tracker.pendingTsNeedEq = false;
      } else if (
        ch === "e" &&
        line.startsWith("extends", i) &&
        (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1])) &&
        (i + 7 >= n || !/[A-Za-z0-9_$]/.test(line[i + 7]))
      ) {
        tracker.pendingTsExtends = true;
      } else if (
        ch === "i" &&
        tracker.pendingTsIsClassHeader &&
        line.startsWith("implements", i) &&
        (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1])) &&
        (i + 10 >= n || !/[A-Za-z0-9_$]/.test(line[i + 10]))
      ) {
        tracker.pendingTsSawImplements = true;
      }
    }
    if (ch === "{") {
      if (
        tracker.pendingTsType &&
        tracker.pendingTsAngle === 0 &&
        tracker.pendingTsParen === 0 &&
        tracker.pendingTsBracket === 0 &&
        !tracker.pendingTsNeedEq
      ) {
        if (tracker.pendingTsIsClassHeader) {
          clearPendingTsType(tracker);
        } else {
          tracker.tsTypeDepth = tracker.braceDepth;
          tracker.tsTypeIsAlias = tracker.pendingTsIsAlias;
          clearPendingTsType(tracker);
        }
      }
      tracker.braceDepth++;
      let rawK = tracker.sawColon ? tracker.keyBuf.trim() : "";
      if ((rawK.startsWith('"') && rawK.endsWith('"')) || (rawK.startsWith("'") && rawK.endsWith("'"))) {
        rawK = rawK.slice(1, -1).trim();
      }
      const isCond = Boolean(rawK && isStylexConditionKey(rawK));
      let prop = null;
      if (!isCond && rawK && /^--[A-Za-z0-9_-]+$|^[A-Za-z_$][A-Za-z0-9_$-]*$/.test(rawK)) {
        const kebab = rawK.startsWith("--") ? rawK.toLowerCase() : camelToKebab(rawK);
        if (isKnownCssPropertyName(kebab)) prop = kebab;
      }
      tracker.keyStack.push({ depth: tracker.braceDepth, key: rawK, prop, isCondition: isCond });
      tracker.keyBuf = "";
      tracker.keyBufHasWs = false;
      tracker.sawColon = false;
    } else if (ch === "}") {
      if (tracker.braceDepth > 0) tracker.braceDepth--;
      while (tracker.keyStack.length > 0 && tracker.keyStack[tracker.keyStack.length - 1].depth > tracker.braceDepth) {
        tracker.keyStack.pop();
      }
      if (tracker.tsTypeDepth !== -1 && tracker.braceDepth <= tracker.tsTypeDepth) {
        const wasAlias = tracker.tsTypeIsAlias;
        tracker.tsTypeDepth = -1;
        tracker.tsTypeIsAlias = false;
        if (wasAlias) {
          tracker.pendingTsType = true;
          tracker.pendingTsIsAlias = true;
          tracker.pendingTsNeedEq = false;
          tracker.pendingTsAngle = 0;
          tracker.pendingTsParen = 0;
          tracker.pendingTsBracket = 0;
          tracker.pendingTsExtends = false;
          tracker.pendingTsCont = false;
          tracker.tsTypeBaseDepth = tracker.braceDepth;
        }
      }
      tracker.keyBuf = "";
      tracker.keyBufHasWs = false;
      tracker.sawColon = false;
    } else if (ch === ":" && !tracker.sawColon) {
      if (tracker.keyBuf.trim()) tracker.sawColon = true;
      else {
        tracker.keyBuf = "";
        tracker.keyBufHasWs = false;
      }
    } else if (
      ch === "," ||
      ch === ";" ||
      ch === "(" ||
      ch === ")" ||
      ch === "[" ||
      ch === "]" ||
      ch === "=" ||
      ch === "?" ||
      ch === "&" ||
      ch === "|"
    ) {
      if (tracker.pendingTsType) {
        if (
          (ch === ";" &&
            tracker.pendingTsAngle === 0 &&
            tracker.pendingTsParen === 0 &&
            tracker.pendingTsBracket === 0 &&
            tracker.braceDepth <= tracker.tsTypeBaseDepth) ||
          (ch === "," &&
            tracker.pendingTsAngle === 0 &&
            tracker.pendingTsParen === 0 &&
            tracker.pendingTsBracket === 0 &&
            !tracker.pendingTsExtends &&
            !tracker.pendingTsSawImplements &&
            tracker.braceDepth <= tracker.tsTypeBaseDepth)
        ) {
          clearPendingTsType(tracker);
        }
      }
      tracker.keyBuf = "";
      tracker.keyBufHasWs = false;
      tracker.sawColon = false;
    } else if (tracker.sawColon) {
      if (!/\s/.test(ch)) {
        tracker.keyBuf = "";
        tracker.keyBufHasWs = false;
      }
    } else if (!/\s/.test(ch)) {
      if (tracker.keyBufHasWs) {
        tracker.keyBuf = "";
        tracker.keyBufHasWs = false;
      } else {
        tracker.keyBuf += ch;
      }
    } else if (tracker.keyBuf.length > 0 && !tracker.keyBufHasWs) {
      tracker.keyBuf += " ";
      tracker.keyBufHasWs = true;
    }
  }
  if (tracker.pendingTsType) {
    const trimmedEnd = line.trimEnd();
    if (trimmedEnd.length > 0) {
      tracker.pendingTsCont =
        tracker.pendingTsAngle > 0 ||
        tracker.pendingTsParen > 0 ||
        tracker.pendingTsBracket > 0 ||
        /(?:[=|&<(\[,?:]|=>)\s*$|\b(?:extends|implements)\s*$/.test(trimmedEnd) ||
        /^\s*(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:interface|(?:abstract\s+)?class|namespace|module)\s+[A-Za-z0-9_.$\s"']+$/.test(trimmedEnd);
    }
  }
}

function extractCssDeclsFromJsStyleObjText(
  rawObjLine,
  depth = 0,
  isVanillaExtract = false,
  scanAngles = null,
  extraCallOpenParens = null,
  continuingOpenStyleObj = false,
  extraDirectSpans = null,
  nonCodeMask = null,
  enclosingCssProp = null,
  continuingLexState = null,
  continuingOuterBraceDepth = 0
) {
  if (depth > 8) return [];
  const out = [];
  const rawText = String(rawObjLine || "");
  if (!rawText.trim()) return out;

  let text = rawText;
  if (depth === 0) {
    const spans = [];
    if (Array.isArray(extraDirectSpans) && extraDirectSpans.length > 0) {
      for (const item of extraDirectSpans) spans.push(item);
    }
    if (rawText.includes("{")) {
      for (const item of extractInlineStyleObjectSpans(rawText, nonCodeMask)) spans.push(item);
      for (const item of extractStyleCallObjectSpans(rawText, isVanillaExtract, scanAngles, extraCallOpenParens, nonCodeMask)) spans.push(item);
    }
    if (spans.length > 0) {
      spans.sort((a, b) => a.start - b.start || b.end - a.end);
      const nonOverlapping = [];
      let prevEnd = -1;
      for (const sp of spans) {
        if (sp.start < prevEnd) continue;
        nonOverlapping.push(sp);
        prevEnd = sp.end;
      }
      if (continuingOpenStyleObj) {
        let cursor = 0;
        let outerStillOpen = true;
        let remDepth = continuingOuterBraceDepth;
        for (let k = 0; k <= nonOverlapping.length; k++) {
          const sp = k < nonOverlapping.length ? nonOverlapping[k] : null;
          const gap = sp ? rawText.slice(cursor, sp.start) : rawText.slice(cursor);
          if (outerStillOpen && gap) {
            const gapLex = k === 0 ? continuingLexState : null;
            const tRes = truncateAtUnmatchedCloseBraceInfo(gap, gapLex, remDepth);
            remDepth = tRes.endDepth;
            if (tRes.truncated) outerStillOpen = false;
            const cleanGap = tRes.text.trim();
            if (cleanGap) {
              out.push(
                ...extractCssDeclsFromJsStyleObjText(
                  cleanGap,
                  1,
                  isVanillaExtract,
                  scanAngles,
                  null,
                  false,
                  null,
                  null,
                  enclosingCssProp,
                  gapLex
                )
              );
            }
          }
          if (sp) {
            const slice = rawText.slice(sp.start, sp.end).trim();
            if (slice) {
              for (const item of extractCssDeclsFromJsStyleObjText(slice, 1, isVanillaExtract, scanAngles)) out.push(item);
            }
            const endCh = rawText[sp.end];
            if ((sp.start === 0 && endCh === "}") || endCh === '"' || endCh === "'") {
              outerStillOpen = false;
            }
            cursor = sp.end < rawText.length && endCh === "}" ? sp.end + 1 : sp.end;
          }
        }
        return out;
      }
      for (const sp of nonOverlapping) {
        const slice = rawText.slice(sp.start, sp.end).trim();
        if (slice) {
          for (const item of extractCssDeclsFromJsStyleObjText(slice, 1, isVanillaExtract, scanAngles)) out.push(item);
        }
      }
      return out;
    }
    text = rawText.trim();
    if (text.includes("}")) {
      text = truncateAtUnmatchedCloseBrace(text, continuingLexState, continuingOuterBraceDepth);
    }
    text = text.trim();
  } else {
    text = rawText.trim();
  }

  if (!text) return out;
  const entries = splitTopLevelByChar(text, ",", depth <= 1 ? continuingLexState : null);
  let entryIdx = 0;
  for (const rawEntry of entries) {
    const entryLex = entryIdx === 0 && depth <= 1 ? continuingLexState : null;
    entryIdx++;
    const stmts = splitTopLevelByChar(rawEntry, ";", entryLex);
    let stmtIdx = 0;
    for (const rawStmt of stmts) {
      const stmtLex = stmtIdx === 0 ? entryLex : null;
      stmtIdx++;
      const entry = stripUnmatchedBraces(rawStmt, stmtLex);
      if (!entry || entry.startsWith("...")) continue;
      const colonIdx = findTopLevelColon(entry, stmtLex);
      if (colonIdx <= 0) {
        for (const item of extractReturnStyleObjectDecls(entry, depth + 1, isVanillaExtract)) out.push(item);
        continue;
      }
      let rawKey = entry.slice(0, colonIdx).trim();
      let rawVal = entry.slice(colonIdx + 1).trim();
      if (depth === 0 && rawVal.includes("}")) {
        rawVal = truncateAtUnmatchedCloseBrace(rawVal).trim();
      }
      if ((rawKey.startsWith('"') && rawKey.endsWith('"')) || (rawKey.startsWith("'") && rawKey.endsWith("'"))) {
        rawKey = rawKey.slice(1, -1).trim();
      }
      const validKey = /^--[A-Za-z0-9_-]+$|^[A-Za-z_$][A-Za-z0-9_$-]*$/.test(rawKey);
      const condKey = isStylexConditionKey(rawKey);
      if (!validKey) {
        if (rawVal.startsWith("{")) {
          const closeB = extractBalancedDelim(rawVal, 0, "{", "}");
          if (closeB !== -1 && /^\s*=>/.test(rawVal.slice(closeB + 1))) {
            const afterArrow = rawVal.slice(closeB + 1).replace(/^\s*=>\s*/, "");
            if (afterArrow.startsWith("(")) {
              const pClose = extractBalancedDelim(afterArrow, 0, "(", ")");
              const body = (pClose !== -1 ? afterArrow.slice(1, pClose) : afterArrow.slice(1)).trim();
              if (body.startsWith("{")) {
                const bClose = extractBalancedDelim(body, 0, "{", "}");
                const innerBody = bClose !== -1 ? body.slice(1, bClose).trim() : body.slice(1).trim();
                if (innerBody) for (const item of extractCssDeclsFromJsStyleObjText(innerBody, depth + 1, isVanillaExtract)) out.push(item);
              }
            } else {
              for (const item of extractReturnStyleObjectDecls(afterArrow, depth + 1, isVanillaExtract)) out.push(item);
            }
          } else {
            const inner = closeB !== -1 ? rawVal.slice(1, closeB).trim() : rawVal.slice(1).trim();
            if (inner) {
              out.push(
                ...extractCssDeclsFromJsStyleObjText(
                  inner,
                  depth + 1,
                  isVanillaExtract,
                  null,
                  null,
                  false,
                  null,
                  null,
                  condKey ? enclosingCssProp : null
                )
              );
            }
          }
        } else {
          const arrowBraceIdx = matchStyleArrowBraceIdx(rawVal, 0, rawVal.length);
          if (arrowBraceIdx !== -1) {
            const bClose = extractBalancedDelim(rawVal, arrowBraceIdx, "{", "}");
            const innerBody = (bClose !== -1 ? rawVal.slice(arrowBraceIdx + 1, bClose) : rawVal.slice(arrowBraceIdx + 1)).trim();
            if (innerBody) {
              out.push(
                ...extractCssDeclsFromJsStyleObjText(
                  innerBody,
                  depth + 1,
                  isVanillaExtract,
                  null,
                  null,
                  false,
                  null,
                  null,
                  condKey ? enclosingCssProp : null
                )
              );
            }
          } else if (condKey && enclosingCssProp && rawVal && !isTsTypeValue(rawVal)) {
            out.push({ prop: enclosingCssProp, value: rawVal });
          } else {
            for (const item of extractReturnStyleObjectDecls(entry, depth + 1, isVanillaExtract)) out.push(item);
          }
        }
        continue;
      }
      const arrowBraceIdx = rawVal.startsWith("{") ? 0 : matchStyleArrowBraceIdx(rawVal, 0, rawVal.length);
      if (arrowBraceIdx !== -1) {
        const prop = rawKey.startsWith("--") ? rawKey.toLowerCase() : camelToKebab(rawKey);
        const closeB = extractBalancedDelim(rawVal, arrowBraceIdx, "{", "}");
        const inner = (closeB !== -1 ? rawVal.slice(arrowBraceIdx + 1, closeB) : rawVal.slice(arrowBraceIdx + 1)).trim();
        const nextEnclosing = condKey
          ? enclosingCssProp
          : prop &&
            isKnownCssPropertyName(prop) &&
            (INTERACTION_AFFECTING_PROPERTIES.has(prop) || APPEARANCE_ONLY_PROPERTIES.has(prop))
          ? prop
          : null;
        const innerDecls = inner
          ? extractCssDeclsFromJsStyleObjText(inner, depth + 1, isVanillaExtract, null, null, false, null, null, nextEnclosing)
          : [];
        if (innerDecls.length > 0) {
          for (const item of innerDecls) out.push(item);
        } else if (
          prop &&
          isKnownCssPropertyName(prop) &&
          (INTERACTION_AFFECTING_PROPERTIES.has(prop) || APPEARANCE_ONLY_PROPERTIES.has(prop))
        ) {
          if (!isTsTypeValue(rawVal)) {
            out.push({ prop, value: rawVal });
          }
        } else if (condKey && enclosingCssProp && !isTsTypeValue(rawVal)) {
          out.push({ prop: enclosingCssProp, value: rawVal });
        }
        continue;
      }
      const prop = rawKey.startsWith("--") ? rawKey.toLowerCase() : camelToKebab(rawKey);
      if (!isKnownCssPropertyName(prop)) {
        if (condKey && enclosingCssProp && rawVal && !isTsTypeValue(rawVal)) {
          out.push({ prop: enclosingCssProp, value: rawVal });
        }
        continue;
      }
      if (!rawVal || isTsTypeValue(rawVal)) continue;
      out.push({ prop, value: rawVal });
    }
  }
  return out;
}

function extractInlineHtmlStyleDecls(line, nonCodeMask = null) {
  const out = [];
  const styleAttrRe = /(?:^|\s)style\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  for (const m of line.matchAll(styleAttrRe)) {
    const attrStart = m.index + (m[0][0] === "s" || m[0][0] === "S" ? 0 : 1);
    if (nonCodeMask && nonCodeMask[attrStart]) continue;
    const cssSlice = m[1] ?? m[2] ?? "";
    for (const d of extractCssDeclsFromCssText(cssSlice, true)) {
      out.push(d);
    }
  }
  const svelteStyleRe = /\bstyle:([A-Za-z0-9_-]+)(?:\|[a-z]+)?(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|(\{)))?/g;
  let lastSvelteEnd = -1;
  for (const m of line.matchAll(svelteStyleRe)) {
    if (m.index < lastSvelteEnd) continue;
    if (nonCodeMask && nonCodeMask[m.index]) continue;
    const prop = m[1].toLowerCase();
    let val = "";
    if (m[4]) {
      const openBrace = m.index + m[0].length - 1;
      const closeBrace = extractBalancedDelim(line, openBrace, "{", "}");
      if (closeBrace !== -1) {
        val = line.slice(openBrace + 1, closeBrace).trim();
        lastSvelteEnd = closeBrace + 1;
      } else {
        val = line.slice(openBrace + 1).trim();
        lastSvelteEnd = line.length;
      }
    } else {
      val = (m[2] ?? m[3] ?? "").trim();
    }
    out.push({ prop, value: val });
  }
  return out;
}

function computeClosedQuotedMask(str) {
  const n = str.length;
  const mask = new Uint8Array(n);
  let quote = null;
  let quoteStart = -1;
  const tplStack = [];
  for (let i = 0; i < n; i++) {
    const ch = str[i];
    const top = tplStack.length > 0 ? tplStack[tplStack.length - 1] : null;
    if (top && top.type === "tpl") {
      if (ch === "\\" && i + 1 < n) {
        i++;
        continue;
      }
      if (ch === "$" && str[i + 1] === "{") {
        top.segs.push([top.segStart, i]);
        tplStack.push({ type: "expr", depth: 1 });
        i++;
        continue;
      }
      if (ch === "`") {
        top.segs.push([top.segStart, i]);
        for (const [a, b] of top.segs) {
          if (b > a) mask.fill(1, a, b);
        }
        tplStack.pop();
      }
      continue;
    }
    if (quote) {
      if (ch === "\\" && i + 1 < n) {
        i++;
        continue;
      }
      if (ch === quote) {
        if (i > quoteStart + 1) mask.fill(1, quoteStart + 1, i);
        quote = null;
        quoteStart = -1;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      quoteStart = i;
      continue;
    }
    if (ch === "`") {
      tplStack.push({ type: "tpl", segStart: i + 1, segs: [] });
      continue;
    }
    if (top && top.type === "expr") {
      if (ch === "{") top.depth++;
      else if (ch === "}") {
        top.depth--;
        if (top.depth === 0) {
          tplStack.pop();
          const nextTop = tplStack.length > 0 ? tplStack[tplStack.length - 1] : null;
          if (nextTop && nextTop.type === "tpl") nextTop.segStart = i + 1;
        }
      }
    }
  }
  return mask;
}

function findTokenRefsOnLine(line, fileMeta) {
  const refs = [];
  for (const m of line.matchAll(/\bvar\(\s*(--[A-Za-z0-9_-]+)\s*(?:,|\))/g)) {
    refs.push(m[1]);
  }
  for (const m of line.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*Vars\.[A-Za-z0-9_.$]+)/g)) {
    refs.push(m[1]);
  }
  const braceRefRe = /\{((?:colors|tokens|typography|rounded|spacing|radius|fonts?|sizes?|shadows?|borders?|space|color)\.[A-Za-z0-9_.-]+)\}/gi;
  const allowBare = fileMeta.isDesignMd || fileMeta.isTokenJson || fileMeta.isInTokensDir || fileMeta.isStylesheet;
  let quotedMask = null;
  for (const m of line.matchAll(braceRefRe)) {
    if (allowBare) {
      refs.push(`{${m[1]}}`);
    } else {
      // In JS/TS/JSX, require the alias to sit inside quotes to avoid `{colors.map}` expressions
      if (quotedMask === null) quotedMask = computeClosedQuotedMask(line);
      if (quotedMask[m.index] === 1) {
        refs.push(`{${m[1]}}`);
      }
    }
  }
  return refs;
}

function classifyTailwindToken(rawTok) {
  const tok = String(rawTok || "").trim();
  if (!tok) return null;
  // Strip variant prefixes outside [...] like hover:, focus-visible:, md:, dark:, [&:hover]:, and leading/trailing !
  let bracketDepth = 0;
  let lastTopColon = -1;
  for (let i = 0; i < tok.length; i++) {
    const ch = tok[i];
    if (ch === "[") bracketDepth++;
    else if (ch === "]" && bracketDepth > 0) bracketDepth--;
    else if (ch === ":" && bracketDepth === 0) lastTopColon = i;
  }
  let core = lastTopColon !== -1 ? tok.slice(lastTopColon + 1) : tok;
  if (core.startsWith("!")) core = core.slice(1);
  else if (core.endsWith("!")) core = core.slice(0, -1);
  if (!core) return null;

  const arbProp = /^\[([a-z-]+)\s*:\s*([^\]]+)\]$/i.exec(core);
  if (arbProp) {
    const prop = arbProp[1].toLowerCase();
    return INTERACTION_AFFECTING_PROPERTIES.has(prop) ? { token: tok, property: prop } : null;
  }

  if (/^pointer-events-(?:none|auto)$/.test(core)) return { token: tok, property: "pointer-events" };
  if (/^cursor-(?:[a-z-]+|\[[^\]]+\])$/.test(core)) return { token: tok, property: "cursor" };
  if (/^overflow-(?:auto|hidden|clip|visible|scroll)$/.test(core)) return { token: tok, property: "overflow" };
  if (/^overflow-x-(?:auto|hidden|clip|visible|scroll)$/.test(core)) return { token: tok, property: "overflow-x" };
  if (/^overflow-y-(?:auto|hidden|clip|visible|scroll)$/.test(core)) return { token: tok, property: "overflow-y" };
  if (/^(?:static|fixed|absolute|relative|sticky)$/.test(core)) return { token: tok, property: "position" };
  if (/^-?z-(?:\d+|auto|\[[^\]]+\])$/.test(core)) return { token: tok, property: "z-index" };
  if (
    /^(?:block|inline-block|inline|flex|inline-flex|table|inline-table|table-caption|table-cell|table-column|table-column-group|table-footer-group|table-header-group|table-row-group|table-row|flow-root|grid|inline-grid|contents|list-item|hidden)$/.test(
      core
    )
  ) {
    return { token: tok, property: "display" };
  }
  if (/^touch-(?:auto|none|pan-x|pan-left|pan-right|pan-y|pan-up|pan-down|pinch-zoom|manipulation)$/.test(core)) {
    return { token: tok, property: "touch-action" };
  }
  if (/^(?:visible|invisible|collapse)$/.test(core)) return { token: tok, property: "visibility" };
  if (/^-?(?:inset)(?:-[xy])?-(?:\d+(?:\.\d+)?|px|auto|full|\d+\/\d+|\[[^\]]+\])$/.test(core)) {
    return { token: tok, property: "inset" };
  }
  if (/^-?(top|left|right|bottom)-(?:\d+(?:\.\d+)?|px|auto|full|\d+\/\d+|\[[^\]]+\])$/.test(core)) {
    const m = /^-?(top|left|right|bottom)-/.exec(core);
    return { token: tok, property: m[1] };
  }
  return null;
}

function extractBalancedDelim(str, openIdx, openCh, closeCh, maxEnd = str.length) {
  const limit = Math.min(str.length, maxEnd);
  const st = createJsLexState();
  let depth = 0;
  for (let i = openIdx; i < limit; i++) {
    const consumed = stepJsStringOrTpl(str, i, st, openIdx, limit, true);
    if (consumed !== -1) {
      i = consumed;
      continue;
    }
    const ch = str[i];
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function createDelimScanner(str, openCh, closeCh) {
  const lastClose = str.lastIndexOf(closeCh);
  const match = new Map();
  return (openIdx) => {
    if (str[openIdx] !== openCh) return -1;
    if (lastClose === -1 || openIdx >= lastClose) return -1;
    if (match.has(openIdx)) return match.get(openIdx);
    const stack = [openIdx];
    const st = createJsLexState();
    st.lastSig = openCh;
    for (let i = openIdx + 1; i <= lastClose; i++) {
      const consumed = stepJsStringOrTpl(str, i, st, openIdx, lastClose + 1, true);
      if (consumed !== -1) {
        i = consumed;
        continue;
      }
      const ch = str[i];
      if (ch === openCh) {
        const known = match.get(i);
        if (known !== undefined) {
          if (known === -1) {
            while (stack.length > 0) match.set(stack.pop(), -1);
            return -1;
          }
          st.lastSig = closeCh;
          resetJsLexIdent(st);
          i = known;
          continue;
        }
        stack.push(i);
      } else if (ch === closeCh) {
        const top = stack.pop();
        match.set(top, i);
        if (stack.length === 0) return i;
      }
    }
    while (stack.length > 0) match.set(stack.pop(), -1);
    return -1;
  };
}

function advanceClassExprDelimState(line, startIdx, endIdx, st, mode = "brace", initialDepth = 0) {
  resetJsLexLineOffsets(st);
  st.delimStack = toCowStack(st.delimStack);
  let depth = initialDepth;
  const n = Math.min(line.length, endIdx);
  for (let i = startIdx; i < n; i++) {
    const prevTop = st.tplStack.top();
    const prevTplLen = st.tplStack.length;
    const wasInStr = Boolean(st.quote) || (prevTop !== null && prevTop.type === "tpl");
    const wasInExpr = !st.quote && prevTop !== null && prevTop.type === "expr";
    const prevLastSig = st.lastSig;
    const consumed = stepJsStringOrTpl(line, i, st, startIdx, n, true);
    if (consumed !== -1) {
      if (wasInExpr) {
        if (line[i] === "{" && st.tplStack.length === prevTplLen) {
          st.delimStack.push(
            prevLastSig === "=>" || prevLastSig === "control)" ? { kind: "block" } : { kind: "obj", expectKey: true }
          );
        } else if (line[i] === "}" && st.tplStack.length === prevTplLen && !st.delimStack.isEmpty()) {
          const topD = st.delimStack.top();
          if (topD.kind === "obj" || topD.kind === "block") st.delimStack.pop();
        }
      } else if (mode === "brace" && !wasInStr && st.tplStack.isEmpty() && !st.quote && line[i] === "}") {
        depth--;
        if (depth <= 0) {
          st.depth = 0;
          return { depth: 0, closedAt: i };
        }
      }
      i = consumed;
      continue;
    }
    const ch = line[i];
    if (ch === "{") {
      if (mode === "brace") depth++;
      st.delimStack.push(st.lastSig === "=>" || st.lastSig === "control)" ? { kind: "block" } : { kind: "obj", expectKey: true });
    } else if (ch === "}") {
      if (!st.delimStack.isEmpty()) {
        const topD = st.delimStack.top();
        if (topD.kind === "obj" || topD.kind === "block") st.delimStack.pop();
      }
      if (mode === "brace") {
        depth--;
        if (depth <= 0) {
          st.depth = 0;
          return { depth: 0, closedAt: i };
        }
      }
    } else if (ch === "(") {
      st.delimStack.push({ kind: "paren" });
    } else if (ch === ")") {
      if (!st.delimStack.isEmpty() && st.delimStack.top().kind === "paren") st.delimStack.pop();
    } else if (ch === "[") {
      st.delimStack.push({ kind: "bracket" });
    } else if (ch === "]") {
      if (!st.delimStack.isEmpty() && st.delimStack.top().kind === "bracket") st.delimStack.pop();
    } else if (ch === ",") {
      if (!st.delimStack.isEmpty() && st.delimStack.top().kind === "obj") {
        st.delimStack.mutableTop().expectKey = true;
      }
    } else if (ch === ":") {
      if (!st.delimStack.isEmpty() && st.delimStack.top().kind === "obj") {
        st.delimStack.mutableTop().expectKey = false;
      }
    }
  }
  if (mode === "brace") st.depth = depth;
  return { depth, closedAt: -1 };
}

function extractTailwindClassTokens(
  line,
  inClassAttr,
  classAttrEndIdx = line.length,
  classInitState = null,
  inVueExprAttr = false,
  nonCodeMask = null,
  isTsNonJsx = false,
  isAstroFile = false
) {
  const tokens = [];
  const directiveSpans = [];
  let continuedSpan = null;
  const pushTokensFromText = (txt) => {
    for (const tok of txt.split(/\s+/)) if (tok) tokens.push(tok);
  };
  const pushFromStringExpr = (expr, initState = null) => {
    const stack = toCowStack(initState?.tplStack);
    const lex = cloneJsLexState(initState) || createJsLexState();
    const delimStack = toCowStack(initState?.delimStack);
    let quote = initState?.quote || null;
    for (let i = 0; i < expr.length; i++) {
      const ch = expr[i];
      if (quote) {
        let j = i;
        while (j < expr.length && expr[j] !== quote) {
          if (expr[j] === "\\" && j + 1 < expr.length) j += 2;
          else j++;
        }
        pushTokensFromText(expr.slice(i, j));
        if (j >= expr.length) break;
        lex.lastSig = quote;
        resetJsLexIdent(lex);
        quote = null;
        i = j;
        continue;
      }
      const top = stack.top();
      if (top && top.type === "tpl") {
        if (ch === "\\" && i + 1 < expr.length) {
          i++;
          continue;
        }
        if (ch === "$" && expr[i + 1] === "{") {
          pushTokensFromText(expr.slice(top.segStart ?? 0, i));
          stack.push({ type: "expr", depth: 1 });
          lex.lastSig = "{";
          resetJsLexIdent(lex);
          i++;
          continue;
        }
        if (ch === "`") {
          pushTokensFromText(expr.slice(top.segStart ?? 0, i));
          stack.pop();
          lex.lastSig = "`";
          resetJsLexIdent(lex);
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        let j = i + 1;
        while (j < expr.length && expr[j] !== ch) {
          if (expr[j] === "\\" && j + 1 < expr.length) j += 2;
          else j++;
        }
        pushTokensFromText(expr.slice(i + 1, j));
        lex.lastSig = ch;
        resetJsLexIdent(lex);
        i = j;
        continue;
      }
      if (ch === "`") {
        stack.push({ type: "tpl", segStart: i + 1 });
        continue;
      }
      if (top && top.type === "expr") {
        if (ch === "{") {
          stack.mutableTop().depth++;
          delimStack.push(lex.lastSig === "=>" || lex.lastSig === "control)" ? { kind: "block" } : { kind: "obj", expectKey: true });
          lex.lastSig = "{";
          resetJsLexIdent(lex);
          continue;
        }
        if (ch === "}") {
          const mTop = stack.mutableTop();
          mTop.depth--;
          if (mTop.depth > 0 && !delimStack.isEmpty()) {
            const topD = delimStack.top();
            if (topD.kind === "obj" || topD.kind === "block") delimStack.pop();
          }
          lex.lastSig = "}";
          resetJsLexIdent(lex);
          if (mTop.depth === 0) {
            stack.pop();
            const newTop = stack.top();
            if (newTop && newTop.type === "tpl") stack.mutableTop().segStart = i + 1;
          }
          continue;
        }
      }
      if (ch === "{") {
        delimStack.push(lex.lastSig === "=>" || lex.lastSig === "control)" ? { kind: "block" } : { kind: "obj", expectKey: true });
      } else if (ch === "}") {
        if (!delimStack.isEmpty()) {
          const topD = delimStack.top();
          if (topD.kind === "obj" || topD.kind === "block") delimStack.pop();
        }
      } else if (ch === "(") {
        delimStack.push({ kind: "paren" });
      } else if (ch === ")") {
        if (!delimStack.isEmpty() && delimStack.top().kind === "paren") delimStack.pop();
      } else if (ch === "[") {
        delimStack.push({ kind: "bracket" });
      } else if (ch === "]") {
        if (!delimStack.isEmpty() && delimStack.top().kind === "bracket") delimStack.pop();
      } else if (ch === ",") {
        if (!delimStack.isEmpty() && delimStack.top().kind === "obj") {
          delimStack.mutableTop().expectKey = true;
        }
      } else if (ch === ":") {
        if (!delimStack.isEmpty() && delimStack.top().kind === "obj") {
          delimStack.mutableTop().expectKey = false;
        }
      } else if (ch === "/") {
        const reEnd = trySkipJsRegexFast(expr, i, lex.lastSig, 0, expr.length, true);
        if (reEnd !== -1) {
          lex.lastSig = "/";
          resetJsLexIdent(lex);
          i = reEnd - 1;
          continue;
        }
      } else if (
        /[A-Za-z_$]/.test(ch) &&
        !delimStack.isEmpty() &&
        delimStack.top().kind === "obj" &&
        delimStack.top().expectKey
      ) {
        let wEnd = i + 1;
        while (wEnd < expr.length && /[A-Za-z0-9_$]/.test(expr[wEnd])) wEnd++;
        let p = wEnd;
        while (p < expr.length && /\s/.test(expr[p])) p++;
        if (expr[p] === ":" && expr[p + 1] !== ":") {
          tokens.push(expr.slice(i, wEnd));
        }
        updateJsLexSigAt(expr, i, lex, expr.length);
        i = wEnd - 1;
        continue;
      }
      updateJsLexSigAt(expr, i, lex, expr.length);
    }
    const tailTop = stack.top();
    if (tailTop && tailTop.type === "tpl") {
      pushTokensFromText(expr.slice(tailTop.segStart ?? 0));
    }
  };

  // Match className="..." / class="..." / :class="..." / class:list={...} / className={...} (with balanced braces)
  const attrHeadRe = isAstroFile
    ? /(?:^|[\s<])(?:(?:(className|class)|(:class|v-bind:class))\s*=\s*|class:list\s*=\s*(?=\{))/g
    : /(?:^|[\s<])(?:(?:(className|class)|(:class|v-bind:class))\s*=\s*)/g;
  const scannedAttrBraceSpans = [];
  const scannedAttrSpans = [];
  let lastAttrEnd = -1;
  if (!isTsNonJsx) {
    for (const m of line.matchAll(attrHeadRe)) {
      if (m.index < lastAttrEnd) continue;
      let attrStart = m.index;
      while (attrStart < m.index + m[0].length && /[\s<]/.test(line[attrStart])) attrStart++;
      if (nonCodeMask && nonCodeMask[attrStart]) continue;
      const isVueBound = Boolean(m[2]);
      const valStart = m.index + m[0].length;
      const ch = line[valStart];
      if (ch === '"' || ch === "'") {
        const endQ = isVueBound ? findClosingAttrQuote(line, valStart + 1, ch) : line.indexOf(ch, valStart + 1);
        const spanEnd = endQ !== -1 ? endQ + 1 : line.length;
        scannedAttrSpans.push({ start: valStart, end: spanEnd });
        const raw = endQ !== -1 ? line.slice(valStart + 1, endQ) : line.slice(valStart + 1);
        if (isVueBound) {
          scannedAttrBraceSpans.push({ start: valStart, end: spanEnd });
          pushFromStringExpr(raw);
        } else {
          for (const tok of raw.split(/\s+/)) if (tok) tokens.push(tok);
        }
        if (endQ === -1) break;
        lastAttrEnd = endQ + 1;
      } else if (ch === "{") {
        const closeIdx = extractBalancedDelim(line, valStart, "{", "}");
        const spanEnd = closeIdx !== -1 ? closeIdx + 1 : line.length;
        scannedAttrBraceSpans.push({ start: valStart, end: spanEnd });
        scannedAttrSpans.push({ start: valStart, end: spanEnd });
        const innerExpr = closeIdx !== -1 ? line.slice(valStart + 1, closeIdx) : line.slice(valStart + 1);
        pushFromStringExpr(innerExpr);
        if (closeIdx === -1) break;
        lastAttrEnd = closeIdx + 1;
      }
    }
  }

  const helperRe = /\b(?:cn|clsx|classnames|twMerge|cva)\s*\(/g;
  const helperSpans = [];
  let lastHelperEnd = -1;
  let braceSpanPtr = 0;
  for (const m of line.matchAll(helperRe)) {
    if (m.index < lastHelperEnd) continue;
    if (nonCodeMask && nonCodeMask[m.index]) continue;
    while (braceSpanPtr < scannedAttrBraceSpans.length && scannedAttrBraceSpans[braceSpanPtr].end <= m.index) {
      braceSpanPtr++;
    }
    if (braceSpanPtr < scannedAttrBraceSpans.length && m.index >= scannedAttrBraceSpans[braceSpanPtr].start) continue;
    const openParen = m.index + m[0].length - 1;
    const closeParen = extractBalancedDelim(line, openParen, "(", ")");
    const spanEnd = closeParen !== -1 ? closeParen + 1 : line.length;
    helperSpans.push({ start: m.index, end: spanEnd });
    const innerArgs = closeParen !== -1 ? line.slice(openParen + 1, closeParen) : line.slice(openParen + 1);
    pushFromStringExpr(innerArgs);
    if (closeParen === -1) break;
    lastHelperEnd = closeParen + 1;
  }

  const applyRe = /@apply\s+([^;{}]+)/g;
  for (const m of line.matchAll(applyRe)) {
    if (nonCodeMask && nonCodeMask[m.index]) continue;
    for (const tok of m[1].split(/\s+/)) if (tok && !tok.startsWith("!")) tokens.push(tok);
  }
  if (!isTsNonJsx) {
    const svelteClassDirRe = isAstroFile ? /\bclass:(?!list\s*=)([^\s=/>]+)/g : /\bclass:([^\s=/>]+)/g;
    for (const m of line.matchAll(svelteClassDirRe)) {
      if (nonCodeMask && nonCodeMask[m.index]) continue;
      tokens.push(m[1]);
      directiveSpans.push({ start: m.index + m[0].length - m[1].length, end: m.index + m[0].length });
    }
  }
  if (inClassAttr) {
    const scanEnd = Math.max(0, Math.min(line.length, classAttrEndIdx));
    continuedSpan = { start: 0, end: scanEnd };
    const covered = [...scannedAttrSpans, ...helperSpans].sort((a, b) => a.start - b.start || b.end - a.end);
    let cursor = 0;
    let passedFirstUncovered = false;
    for (const sp of covered) {
      if (sp.start >= scanEnd) break;
      if (sp.start > cursor) {
        pushFromStringExpr(line.slice(cursor, Math.min(sp.start, scanEnd)), !passedFirstUncovered ? classInitState : null);
        passedFirstUncovered = true;
      }
      cursor = Math.max(cursor, sp.end);
    }
    if (cursor < scanEnd) {
      pushFromStringExpr(line.slice(cursor, scanEnd), !passedFirstUncovered ? classInitState : null);
    }
    if (tokens.length === 0 && !inVueExprAttr) {
      const clean = line.slice(0, scanEnd).trim().replace(/^["'`]+|["'`,]+$/g, "");
      if (clean && !/[=<>(){};]/.test(clean)) {
        for (const tok of clean.split(/\s+/)) if (tok) tokens.push(tok);
      }
    }
  }
  // Audit r13-9: where on the line class tokens can sit, so assignUtilityTagOrdinals locates each one as a whole token
  // inside a class value rather than as a substring anywhere (`hidden` in `overflow-hidden` or in text).
  tokens.classSpans = [...(continuedSpan ? [continuedSpan] : []), ...scannedAttrSpans, ...helperSpans, ...directiveSpans].sort(
    (a, b) => a.start - b.start || a.end - b.end
  );
  return tokens;
}

const EXTENDS_AT_RE = /\s+extends\b/y;

function testStickyAt(stickyRe, str, idx) {
  stickyRe.lastIndex = idx;
  return stickyRe.test(str);
}

function createAngleScanner(str) {
  const n = str.length;
  const lastGt = str.lastIndexOf(">");
  const match = new Map();
  const quoteClose = Object.create(null);

  const getQuoteClose = (qChar, startIdx) => {
    let arr = quoteClose[qChar];
    if (!arr) {
      arr = new Int32Array(n + 1);
      arr[n] = n;
      for (let i = n - 1; i >= 0; i--) {
        const ch = str[i];
        if (ch === qChar) {
          arr[i] = i + 1;
        } else if (ch === "\\" && i + 1 < n) {
          arr[i] = arr[i + 2];
        } else {
          arr[i] = arr[i + 1];
        }
      }
      quoteClose[qChar] = arr;
    }
    return arr[startIdx];
  };

  return (openIdx) => {
    if (str[openIdx] !== "<") return -1;
    if (lastGt === -1 || openIdx >= lastGt) return -1;
    if (str[openIdx + 1] === "=") return -1;
    if (match.has(openIdx)) return match.get(openIdx);

    const stack = [{ idx: openIdx, p: 0, b: 0, br: 0 }];
    let pDepth = 0;
    let bDepth = 0;
    let brDepth = 0;
    let i = openIdx + 1;
    const failStack = () => {
      while (stack.length > 0) match.set(stack.pop().idx, -1);
      return -1;
    };
    while (i <= lastGt && stack.length > 0) {
      const ch = str[i];
      if (ch === '"' || ch === "'" || ch === "`") {
        i = getQuoteClose(ch, i + 1);
        continue;
      }
      if (ch === "=" && str[i + 1] === ">") {
        i += 2;
        continue;
      }
      if (ch === "(") {
        pDepth++;
        i++;
        continue;
      }
      if (ch === ")") {
        if (pDepth === 0) return failStack();
        pDepth--;
        i++;
        continue;
      }
      if (ch === "{") {
        bDepth++;
        i++;
        continue;
      }
      if (ch === "}") {
        if (bDepth === 0) return failStack();
        bDepth--;
        i++;
        continue;
      }
      if (ch === "[") {
        brDepth++;
        i++;
        continue;
      }
      if (ch === "]") {
        if (brDepth === 0) return failStack();
        brDepth--;
        i++;
        continue;
      }
      if (pDepth === 0 && bDepth === 0 && brDepth === 0) {
        if (
          ch === ";" ||
          (ch === "&" && str[i + 1] === "&") ||
          (ch === "|" && str[i + 1] === "|") ||
          (ch === "=" && str[i + 1] === "=") ||
          (ch === "!" && str[i + 1] === "=") ||
          (ch === "<" && str[i + 1] === "=") ||
          (ch === ">" && str[i + 1] === "=")
        ) {
          return failStack();
        }
      }
      if (ch === "<") {
        if (pDepth === 0 && bDepth === 0 && brDepth === 0 && match.has(i)) {
          const endKnown = match.get(i);
          if (endKnown === -1) return failStack();
          i = endKnown + 1;
          continue;
        }
        stack.push({ idx: i, p: pDepth, b: bDepth, br: brDepth });
        i++;
        continue;
      }
      if (ch === ">") {
        const top = stack[stack.length - 1];
        if (pDepth === top.p && bDepth === top.b && brDepth === top.br) {
          stack.pop();
          match.set(top.idx, i);
          if (stack.length === 0) return i;
        }
        i++;
        continue;
      }
      i++;
    }
    return failStack() ?? match.get(openIdx) ?? -1;
  };
}

function skipBalancedAngles(str, openIdx) {
  return createAngleScanner(str)(openIdx);
}

function createTsReturnSigChecker(str, nonCodeMask = null, startOffset = 0) {
  const hasCloseTagSeq = str.includes("</");
  let closeTagLastIdx = null;
  const memoDepth0 = new Map();
  let scanCalls = 0;
  let scannedChars = 0;
  let fullSolver = null;
  let rawSolver = null;

  const hasClosingTagAfter = (colonIdx, tagName) => {
    if (!tagName || !hasCloseTagSeq) return false;
    if (closeTagLastIdx === null) {
      closeTagLastIdx = new Map();
      const closeRe = /<\/([a-z][a-z0-9-]*|[A-Z][A-Za-z0-9_.]*)\s*>/g;
      let m;
      while ((m = closeRe.exec(str)) !== null) {
        if (nonCodeMask && (nonCodeMask[m.index] || nonCodeMask[m.index + 1])) continue;
        closeTagLastIdx.set(m[1], m.index);
      }
    }
    const lastIdx = closeTagLastIdx.get(tagName);
    return lastIdx !== undefined && lastIdx > colonIdx;
  };

  const buildFullSolver = (raw = false) => {
    const n = str.length;
    const st = raw ? null : createJsLexState();
    const events = [];
    let pDepth = 0;
    let bDepth = 0;
    let brDepth = 0;
    let aDepth = 0;
    const begin = raw ? 0 : startOffset;
    for (let i = begin; i < n; i++) {
      if (!raw) {
        const consumed = stepJsStringOrTpl(str, i, st, begin, n, true);
        if (consumed !== -1) {
          i = consumed;
          continue;
        }
      }
      const ch = str[i];
      if (ch === ":") {
        events.push({ type: ":", pos: i, p: pDepth, b: bDepth, br: brDepth, a: aDepth });
      } else if (ch === "<" && str[i + 1] === "/") {
        events.push({ type: "</", pos: i });
        aDepth++;
      } else if (ch === "=" && i + 1 < n && str[i + 1] === ">") {
        events.push({ type: "term", pos: i, p: pDepth, b: bDepth, br: brDepth, a: aDepth });
        i++;
      } else if (ch === ";" || ch === ",") {
        events.push({ type: "term", pos: i, p: pDepth, b: bDepth, br: brDepth, a: aDepth });
      } else if (ch === "}") {
        events.push({ type: "term", pos: i, p: pDepth, b: bDepth, br: brDepth, a: aDepth });
        bDepth--;
      } else if (ch === "{") {
        bDepth++;
      } else if (ch === "(") {
        pDepth++;
      } else if (ch === ")") {
        events.push({ type: ")", pos: i, pBefore: pDepth });
        pDepth--;
      } else if (ch === "[") {
        brDepth++;
      } else if (ch === "]") {
        events.push({ type: "]", pos: i, brBefore: brDepth });
        brDepth--;
      } else if (ch === "<") {
        aDepth++;
      } else if (ch === ">") {
        events.push({ type: ">", pos: i, aBefore: aDepth });
        aDepth--;
      }
    }
    const results = new Map();
    let nextCloseSlash = Infinity;
    const nextCloseP = new Map();
    const nextCloseBr = new Map();
    const nextCloseA = new Map();
    const latestTerm = new Map();
    for (let k = events.length - 1; k >= 0; k--) {
      const e = events[k];
      if (e.type === "</") {
        nextCloseSlash = e.pos;
      } else if (e.type === ")") {
        nextCloseP.set(e.pBefore, e.pos);
      } else if (e.type === "]") {
        nextCloseBr.set(e.brBefore, e.pos);
      } else if (e.type === ">") {
        nextCloseA.set(e.aBefore, e.pos);
      } else if (e.type === "term") {
        latestTerm.set(`${e.p},${e.b},${e.br},${e.a}`, e.pos);
      } else if (e.type === ":") {
        const failIdx = Math.min(
          nextCloseSlash,
          nextCloseP.get(e.p) ?? Infinity,
          nextCloseBr.get(e.br) ?? Infinity,
          nextCloseA.get(e.a) ?? Infinity
        );
        const passIdx = latestTerm.get(`${e.p},${e.b},${e.br},${e.a}`) ?? Infinity;
        results.set(e.pos, passIdx <= failIdx);
      }
    }
    return results;
  };

  const check = (colonIdx, tagName = "") => {
    if (hasClosingTagAfter(colonIdx, tagName)) return false;
    if (memoDepth0.has(colonIdx)) return memoDepth0.get(colonIdx);
    if (fullSolver !== null) {
      if (fullSolver.has(colonIdx)) return fullSolver.get(colonIdx);
      rawSolver ??= buildFullSolver(true);
      if (rawSolver.has(colonIdx)) return rawSolver.get(colonIdx);
    } else if (scanCalls >= 2 && scannedChars > 256) {
      fullSolver = buildFullSolver(false);
      if (fullSolver.has(colonIdx)) return fullSolver.get(colonIdx);
      rawSolver ??= buildFullSolver(true);
      if (rawSolver.has(colonIdx)) return rawSolver.get(colonIdx);
    }

    scanCalls++;
    const st = createJsLexState();
    let pDepth = 0;
    let bDepth = 0;
    let brDepth = 0;
    let aDepth = 0;
    const depth0Colons = [];
    let result = true;
    let i = colonIdx + 1;
    for (; i < str.length; i++) {
      const consumed = stepJsStringOrTpl(str, i, st, colonIdx + 1, str.length, true);
      if (consumed !== -1) {
        i = consumed;
        continue;
      }
      const ch = str[i];
      if (ch === "<" && str[i + 1] === "/") {
        result = false;
        break;
      }
      if (ch === "=" && i + 1 < str.length && str[i + 1] === ">") {
        if (pDepth === 0 && bDepth === 0 && brDepth === 0 && aDepth === 0) {
          result = true;
          break;
        }
        i++;
        continue;
      }
      if ((ch === ";" || ch === "}" || ch === ",") && pDepth === 0 && bDepth === 0 && brDepth === 0 && aDepth === 0) {
        result = true;
        break;
      }
      if (ch === ":" && pDepth === 0 && bDepth === 0 && brDepth === 0 && aDepth === 0) {
        depth0Colons.push(i);
      }
      if (ch === "(") pDepth++;
      else if (ch === ")") {
        if (pDepth === 0) {
          result = false;
          break;
        }
        pDepth--;
      } else if (ch === "{") bDepth++;
      else if (ch === "}") {
        bDepth--;
      } else if (ch === "[") brDepth++;
      else if (ch === "]") {
        if (brDepth === 0) {
          result = false;
          break;
        }
        brDepth--;
      } else if (ch === "<") aDepth++;
      else if (ch === ">") {
        if (aDepth === 0) {
          result = false;
          break;
        }
        aDepth--;
      }
    }
    scannedChars += i - colonIdx;
    memoDepth0.set(colonIdx, result);
    for (const c of depth0Colons) memoDepth0.set(c, result);
    return result;
  };
  check.hasClosingTagAfter = hasClosingTagAfter;
  return check;
}

function isTsReturnTypeOrCallSigAt(str, colonIdx, tagName, checkReturnSig = null) {
  if (checkReturnSig) return checkReturnSig(colonIdx, tagName);
  return createTsReturnSigChecker(str)(colonIdx, tagName);
}

function isTsGenericArrowAt(str, tagStart, afterTagIdx, getAngles, tagName = "", getParens = null, checkReturnSig = null) {
  if (testStickyAt(EXTENDS_AT_RE, str, afterTagIdx)) {
    return { isArrow: true, skipTo: afterTagIdx };
  }
  const genEnd = getAngles(tagStart);
  if (genEnd === -1) {
    if (tagName === "const" && /^\s+[A-Za-z_$][A-Za-z0-9_$]*\s*(?:,|\s+extends\b)/.test(str.slice(afterTagIdx))) {
      return { isArrow: true, skipTo: afterTagIdx };
    }
    return { isArrow: false, skipTo: -1 };
  }
  let p = genEnd + 1;
  while (p < str.length && /\s/.test(str[p])) p++;
  if (str[p] !== "(") return { isArrow: false, skipTo: -1 };
  const endParen = getParens ? getParens(p) : extractBalancedDelim(str, p, "(", ")");
  if (endParen !== -1) {
    let k = endParen + 1;
    while (k < str.length && /\s/.test(str[k])) k++;
    if (str[k] === ":") {
      if (isTsReturnTypeOrCallSigAt(str, k, tagName, checkReturnSig)) return { isArrow: true, skipTo: genEnd + 1 };
    } else if (str[k] === "=" && str[k + 1] === ">") {
      return { isArrow: true, skipTo: genEnd + 1 };
    }
    return { isArrow: false, skipTo: -1 };
  }
  const inner = str.slice(tagStart + 1, genEnd).trim();
  if (/^(?:const\s+[A-Za-z_$][A-Za-z0-9_$]*|[A-Z][A-Za-z0-9_$]*\s*(?:,|=|\s+extends\b)|[A-Z])$/.test(inner)) {
    return { isArrow: true, skipTo: genEnd + 1 };
  }
  return { isArrow: false, skipTo: -1 };
}

const _tsAttrEqCache = [];

function getTsAttrEqSpans(str) {
  for (let k = 0; k < _tsAttrEqCache.length; k++) {
    if (_tsAttrEqCache[k].str === str) return _tsAttrEqCache[k].spans;
  }
  const spans = [];
  if (str.includes("=")) {
    const re = /\s[a-z][A-Za-z0-9-]*\s*=/g;
    let m;
    while ((m = re.exec(str)) !== null) {
      spans.push([m.index, m.index + m[0].length - 1]);
    }
  }
  _tsAttrEqCache.unshift({ str, spans });
  if (_tsAttrEqCache.length > 2) _tsAttrEqCache.pop();
  return spans;
}

function hasTsAttrEqInRange(str, lo, hi) {
  const spans = getTsAttrEqSpans(str);
  if (spans.length === 0) return false;
  let left = 0;
  let right = spans.length;
  while (left < right) {
    const mid = (left + right) >> 1;
    if (spans[mid][0] < lo) left = mid + 1;
    else right = mid;
  }
  return left < spans.length && spans[left][1] < hi;
}

function isTsTypeAssertionAt(str, tagStart, afterIdx, tagName, getAngles, checkReturnSig = null) {
  const endAng = getAngles(tagStart);
  if (endAng === -1) return false;
  let innerStart = tagStart + 1;
  while (innerStart < endAng && /\s/.test(str[innerStart])) innerStart++;
  if (hasTsAttrEqInRange(str, innerStart, endAng)) return false;
  const isPrimOrUpper =
    /^[A-Z]/.test(tagName) ||
    /^(?:const|string|number|boolean|void|null|undefined|never|any|unknown|object|symbol|bigint|typeof|keyof|readonly)$/.test(
      tagName
    );
  let looksTypeBody = endAng === afterIdx;
  if (!looksTypeBody) {
    let b = afterIdx;
    while (b < endAng && /\s/.test(str[b])) b++;
    if (b < endAng) {
      const ch = str[b];
      if (ch === "|" || ch === "&" || ch === "," || ch === "[") {
        looksTypeBody = true;
      } else if (
        (ch === "e" && str.startsWith("extends", b) && (b + 7 >= endAng || !/\w/.test(str[b + 7]))) ||
        (ch === "k" && str.startsWith("keyof", b) && (b + 5 >= endAng || !/\w/.test(str[b + 5]))) ||
        (ch === "t" && str.startsWith("typeof", b) && (b + 6 >= endAng || !/\w/.test(str[b + 6])))
      ) {
        looksTypeBody = true;
      }
    }
  }
  if (!isPrimOrUpper && !looksTypeBody) return false;
  if (checkReturnSig && typeof checkReturnSig.hasClosingTagAfter === "function") {
    if (checkReturnSig.hasClosingTagAfter(endAng, tagName)) return false;
  } else if (str.includes(`</${tagName}`)) {
    const closeRe = new RegExp(`</${tagName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*>`);
    if (closeRe.test(str.slice(endAng + 1))) return false;
  }
  let p = endAng + 1;
  while (p < str.length && /\s/.test(str[p])) p++;
  return p === str.length || /[A-Za-z0-9_$"'`(\[{+\-!~<]/.test(str[p]);
}

function hasStructuralMarkupTagDiff(line, scanAngles = null, scanParens = null, nonCodeMask = null, isTsNonJsx = false, checkReturnSig = null) {
  const closeFragRe = /<\/\s*>/g;
  for (const m of line.matchAll(closeFragRe)) {
    if (!nonCodeMask || !nonCodeMask[m.index]) return true;
  }
  if (!isTsNonJsx) {
    const openFragRe = /(?:^|[\s(=:?,\[{!>&|])(<>)/g;
    for (const m of line.matchAll(openFragRe)) {
      const tagStart = m.index + m[0].length - m[1].length;
      if (!nonCodeMask || !nonCodeMask[tagStart]) return true;
    }
  }
  const closeTagRe = /<\/(?:[a-z][a-z0-9-]*|[A-Z][A-Za-z0-9_.]*)(?=[ \t]*(?:>|$))/g;
  for (const m of line.matchAll(closeTagRe)) {
    if (!nonCodeMask || (!nonCodeMask[m.index] && !nonCodeMask[m.index + 1])) return true;
  }
  const getAngles = scanAngles || createAngleScanner(line);
  let lazyParens = scanParens;
  const getParens = (idx) => (lazyParens ??= createDelimScanner(line, "(", ")"))(idx);
  let lazyReturnSig = checkReturnSig;
  const getReturnSig = (colonIdx, tagName) => (lazyReturnSig ??= createTsReturnSigChecker(line, nonCodeMask))(colonIdx, tagName);
  getReturnSig.hasClosingTagAfter = (idx, tagName) =>
    (lazyReturnSig ??= createTsReturnSigChecker(line, nonCodeMask)).hasClosingTagAfter(idx, tagName);
  const openTagRe = /(?<=^|[\s(=:?,\[{!>&|])(<(?:[a-z][a-z0-9-]*|[A-Z][A-Za-z0-9_.]*))/g;
  let m;
  while ((m = openTagRe.exec(line)) !== null) {
    const tagToken = m[1];
    const tagName = tagToken.slice(1);
    const tagStart = m.index;
    if (nonCodeMask && nonCodeMask[tagStart]) continue;
    let afterIdx = tagStart + tagToken.length;
    const isUpper = /^<[A-Z]/.test(tagToken);
    const isTsGenCand = isUpper || (tagToken === "<const" && testStickyAt(/\s+[A-Za-z_$]/y, line, afterIdx));
    if (isTsGenCand && line[afterIdx] === "<") {
      const endAng = getAngles(afterIdx);
      if (endAng === -1) continue;
      afterIdx = endAng + 1;
    }
    if (afterIdx < line.length && !/[\s/>]/.test(line[afterIdx])) continue;
    // Reject TypeScript generic arrows/call signatures like `<T extends Foo>`, `<const T,>(x: T) =>`, `interface I { <T>(x: T): void; }`
    if (isTsGenCand && isTsGenericArrowAt(line, tagStart, afterIdx, getAngles, tagName, getParens, getReturnSig).isArrow) continue;
    if (isTsNonJsx && isTsTypeAssertionAt(line, tagStart, afterIdx, tagName, getAngles, getReturnSig)) {
      const endAng = getAngles(tagStart);
      if (endAng !== -1) openTagRe.lastIndex = endAng + 1;
      continue;
    }
    return true;
  }
  return false;
}

function hasClassEditSignal(line, nonCodeMask = null, isTsNonJsx = false, isAstroFile = false) {
  if (!isTsNonJsx) {
    const attrHeadRe = isAstroFile
      ? /(?:^|[\s<])(?:(?:className|class|:class|v-bind:class)\s*=|class:list\s*=\s*\{)/g
      : /(?:^|[\s<])(?:className|class|:class|v-bind:class)\s*=/g;
    for (const m of line.matchAll(attrHeadRe)) {
      let attrStart = m.index;
      while (attrStart < m.index + m[0].length && /[\s<]/.test(line[attrStart])) attrStart++;
      if (!nonCodeMask || !nonCodeMask[attrStart]) return true;
    }
    const svelteClassDirRe = isAstroFile ? /\bclass:(?!list\s*=)[^\s=/>]+/g : /\bclass:[^\s=/>]+/g;
    for (const m of line.matchAll(svelteClassDirRe)) {
      if (!nonCodeMask || !nonCodeMask[m.index]) return true;
    }
  }
  for (const m of line.matchAll(/\b(?:cn|clsx|classnames|twMerge|cva)\s*\(/g)) {
    if (!nonCodeMask || !nonCodeMask[m.index]) return true;
  }
  for (const m of line.matchAll(/@apply\s+/g)) {
    if (!nonCodeMask || !nonCodeMask[m.index]) return true;
  }
  return false;
}

/** Markup attributes whose addition, removal, value change or move the classifier reports (with event handlers). */
// Audit r13-10: React Aria / Chakra-style props (isDisabled, isReadOnly, isInert), lower-cased like every name here.
const INTERACTION_ATTR_NAMES = new Set([
  "disabled",
  "aria-disabled",
  "aria-hidden",
  "aria-readonly",
  "tabindex",
  "inert",
  "hidden",
  "isdisabled",
  "isreadonly",
  "isinert",
]);
const LOWERCASE_DOM_EVENT_RE =
  /^(?:click|dblclick|auxclick|contextmenu|(?:mouse|pointer)(?:down|up|over|out|enter|leave|move|cancel)|key(?:down|up|press)|focus|focusin|focusout|blur|input|beforeinput|change|submit|reset|invalid|select|touch(?:start|end|move|cancel)|wheel|scroll|scrollend|drag|drag(?:start|end|enter|leave|over)|drop|toggle|beforetoggle)$/;

/**
 * Event name of an event-handler attribute (lower-cased, modifiers kept), or null: JSX `onClick` / `onPointerDown`,
 * HTML `onclick`, Vue `@click.prevent` / `v-on:click`, Svelte `on:click`. Lower-case `on...` names count only for
 * known DOM events, so `open`, `once` or `online` are not handlers.
 */
function interactionHandlerEvent(rawName) {
  const n = String(rawName || "");
  let m = /^(?:@|v-on:|on:)([\w.:|-]+)$/i.exec(n);
  if (m) return m[1].toLowerCase();
  m = /^on([A-Z][A-Za-z]*)$/.exec(n);
  if (m) return m[1].toLowerCase();
  m = /^on([a-z]+)$/.exec(n);
  if (m && LOWERCASE_DOM_EVENT_RE.test(m[1])) return m[1];
  return null;
}

function scanJsxOpenTagLine(code, state, collectAttrs = false, scanAngles = null, scanParens = null, nonCodeMask = null, isTsNonJsx = false, checkReturnSig = null, isJsLike = true) {
  const attrs = collectAttrs ? [] : null;
  const s = String(code || "");
  const getAngles = scanAngles || createAngleScanner(s);
  let lazyParens = scanParens;
  const getParens = (idx) => (lazyParens ??= createDelimScanner(s, "(", ")"))(idx);
  let lazyReturnSig = checkReturnSig;
  let lazyLocalReturnSig = null;
  let curNonCodeMask = state.inOpenTag ? null : nonCodeMask;
  let lazyTailMaskFrom = -1;
  const getReturnSig = (colonIdx, tagName) => {
    if (lazyTailMaskFrom !== -1) {
      return (lazyLocalReturnSig ??= createTsReturnSigChecker(s, curNonCodeMask, lazyTailMaskFrom))(colonIdx, tagName);
    }
    return (lazyReturnSig ??= createTsReturnSigChecker(s, curNonCodeMask))(colonIdx, tagName);
  };
  getReturnSig.hasClosingTagAfter = (idx, tagName) => {
    if (lazyTailMaskFrom !== -1) {
      return (lazyLocalReturnSig ??= createTsReturnSigChecker(s, curNonCodeMask, lazyTailMaskFrom)).hasClosingTagAfter(idx, tagName);
    }
    return (lazyReturnSig ??= createTsReturnSigChecker(s, curNonCodeMask)).hasClosingTagAfter(idx, tagName);
  };
  const openTagRe = /(?<=^|[\s(=:?,\[{!>&|])(<(?:[a-z][a-z0-9-]*|[A-Z][A-Za-z0-9_.]*))/g;
  let i = 0;
  let activeExprAttr = null;
  resetJsLexLineOffsets(state);
  state.exprMinStart = 0;

  // Ordinal of the element on this line that the attribute belongs to: 0 for the line's first tag or for a tag opened on
  // an earlier line (the line's owner either way, so a Prettier reflow keeps it), 1+ for later tags on the line. An
  // attribute moved between two elements written on one line is then a change (audit r13-7).
  let tagOrdinal = state.inOpenTag ? 0 : -1;
  // Stripped identity of each element by ordinal ("^" for the opener continued from an earlier line), so the keys can
  // pair a line's elements across the two sides by identity rather than by position (audit r13-8).
  const tagIdents = state.inOpenTag ? ["^"] : [];
  if (attrs) attrs.tagIdents = tagIdents;
  const pushAttr = (normName, rawVal, rawName = normName) => {
    if (!collectAttrs) return;
    if (INTERACTION_ATTR_NAMES.has(normName)) {
      attrs.push({ property: normName, raw: `${normName}=${rawVal}`, value: rawVal, tag: Math.max(0, tagOrdinal) });
      return;
    }
    const event = interactionHandlerEvent(rawName);
    // A handler added, removed or moved alters interaction; a changed handler value (onClick={a} -> onClick={b}) does not
    // count, so the key leaves the value out.
    if (event) attrs.push({ property: `on:${event}`, raw: `on:${event}`, value: rawVal, tag: Math.max(0, tagOrdinal) });
  };

  while (i < s.length) {
    if (!state.inOpenTag) {
      openTagRe.lastIndex = i;
      const m = openTagRe.exec(s);
      if (!m) break;
      const tagStart = m.index;
      const tagToken = m[1];
      const tagName = tagToken.slice(1);
      if (lazyTailMaskFrom !== -1 && curNonCodeMask === null && nonCodeMask) {
        curNonCodeMask = isJsLike ? computeJsNonCodeMask(s, lazyTailMaskFrom) : nonCodeMask;
      }
      if (curNonCodeMask && curNonCodeMask[tagStart]) {
        i = tagStart + tagToken.length;
        continue;
      }
      let afterIdx = tagStart + tagToken.length;
      const isUpper = /^<[A-Z]/.test(tagToken);
      const isTsGenCand = isUpper || (tagToken === "<const" && /^\s+[A-Za-z_$]/.test(s.slice(afterIdx)));
      if (isTsGenCand && s[afterIdx] === "<") {
        const endAng = getAngles(afterIdx);
        if (endAng === -1) {
          i = afterIdx + 1;
          continue;
        }
        afterIdx = endAng + 1;
      }
      if (afterIdx < s.length && !/[\s/>]/.test(s[afterIdx])) {
        i = tagStart + tagToken.length;
        continue;
      }
      if (isTsGenCand) {
        const tsGen = isTsGenericArrowAt(s, tagStart, afterIdx, getAngles, tagName, getParens, getReturnSig);
        if (tsGen.isArrow) {
          i = tsGen.skipTo > tagStart + tagToken.length ? tsGen.skipTo : tagStart + tagToken.length;
          continue;
        }
      }
      if (isTsNonJsx && isTsTypeAssertionAt(s, tagStart, afterIdx, tagName, getAngles, getReturnSig)) {
        const endCast = getAngles(tagStart);
        i = endCast !== -1 ? endCast + 1 : tagStart + tagToken.length;
        continue;
      }
      state.inOpenTag = true;
      state.braceDepth = 0;
      state.quote = null;
      state.quoteAttrName = null;
      state.tplStack = new CowStack();
      tagOrdinal++;
      if (collectAttrs) tagIdents.push(markupTagIdentityAt(s, tagStart));
      i = afterIdx;
      continue;
    }

    if (state.braceDepth > 0) {
      const consumed = stepJsStringOrTpl(s, i, state, state.exprMinStart || 0, s.length, true);
      if (consumed !== -1) {
        i = consumed + 1;
        continue;
      }
      const ch = s[i];
      if (ch === "{") {
        state.braceDepth++;
      } else if (ch === "}") {
        state.braceDepth--;
        if (state.braceDepth === 0 && activeExprAttr) {
          pushAttr(activeExprAttr.normName, s.slice(activeExprAttr.valStart, i).trim(), activeExprAttr.rawName);
          activeExprAttr = null;
        }
      }
      i++;
      continue;
    }

    if (state.quote) {
      const ch = s[i];
      if (ch === "\\" && i + 1 < s.length) {
        i += 2;
        continue;
      }
      if (ch === state.quote) {
        state.quote = null;
        state.quoteAttrName = null;
      }
      i++;
      continue;
    }

    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;

    if (s[i] === ">" || (s[i] === "/" && s[i + 1] === ">")) {
      state.inOpenTag = false;
      state.braceDepth = 0;
      state.quote = null;
      state.quoteAttrName = null;
      state.tplStack = new CowStack();
      i += s[i] === "/" ? 2 : 1;
      if (curNonCodeMask === null && nonCodeMask) lazyTailMaskFrom = i;
      continue;
    }

    if (s[i] === "{") {
      state.braceDepth = 1;
      state.quote = null;
      state.quoteAttrName = null;
      state.tplStack = new CowStack();
      state.exprMinStart = i + 1;
      state.lastSig = "{";
      state.pStack = new CowStack();
      resetJsLexIdent(state);
      resetJsLexLineOffsets(state);
      i++;
      continue;
    }

    if (!/[A-Za-z_:@]/.test(s[i])) {
      i++;
      continue;
    }

    const nameStart = i;
    i++;
    while (i < s.length && /[A-Za-z0-9_.:-]/.test(s[i])) i++;
    const rawAttrName = s.slice(nameStart, i);
    const normName = rawAttrName.replace(/^(?::|v-bind:)/, "").toLowerCase();

    let wsPos = i;
    while (wsPos < s.length && /\s/.test(s[wsPos])) wsPos++;
    if (wsPos < s.length && s[wsPos] === "=") {
      let valPos = wsPos + 1;
      while (valPos < s.length && /\s/.test(s[valPos])) valPos++;
      const vc = s[valPos];
      if (vc === '"' || vc === "'") {
        let endQ = valPos + 1;
        while (endQ < s.length && s[endQ] !== vc) {
          if (s[endQ] === "\\" && endQ + 1 < s.length) endQ += 2;
          else endQ++;
        }
        pushAttr(normName, s.slice(valPos + 1, endQ), rawAttrName);
        if (endQ >= s.length) {
          state.quote = vc;
          state.quoteAttrName = rawAttrName.toLowerCase();
          i = s.length;
        } else {
          i = endQ + 1;
        }
      } else if (vc === "{") {
        state.braceDepth = 1;
        state.quote = null;
        state.quoteAttrName = null;
        state.tplStack = new CowStack();
        state.exprMinStart = valPos + 1;
        state.lastSig = "{";
        state.pStack = new CowStack();
        resetJsLexIdent(state);
        resetJsLexLineOffsets(state);
        activeExprAttr = collectAttrs ? { normName, rawName: rawAttrName, valStart: valPos + 1 } : null;
        i = valPos + 1;
      } else {
        const bareStart = valPos;
        while (valPos < s.length && !/[\s/>]/.test(s[valPos])) valPos++;
        pushAttr(normName, s.slice(bareStart, valPos), rawAttrName);
        i = valPos;
      }
    } else {
      pushAttr(normName, "true", rawAttrName);
      i = wsPos;
    }
  }
  if (activeExprAttr) {
    pushAttr(activeExprAttr.normName, s.slice(activeExprAttr.valStart).trim(), activeExprAttr.rawName);
  }
  return attrs || [];
}

function extractInteractionAttrsOnTag(line, stateSnapshot, scanAngles = null, scanParens = null, nonCodeMask = null, isTsNonJsx = false, checkReturnSig = null, isJsLike = true) {
  const clone = {
    ...(cloneJsLexState(stateSnapshot) || createJsLexState()),
    inOpenTag: Boolean(stateSnapshot?.inOpenTag),
    braceDepth: Number(stateSnapshot?.braceDepth || 0),
    quoteAttrName: stateSnapshot?.quoteAttrName ?? null,
    exprMinStart: 0,
  };
  return scanJsxOpenTagLine(line, clone, true, scanAngles, scanParens, nonCodeMask, isTsNonJsx, checkReturnSig, isJsLike);
}

function countBraceDelta(line) {
  const st = createJsLexState();
  let delta = 0;
  for (let i = 0; i < line.length; i++) {
    const consumed = stepJsStringOrTpl(line, i, st);
    if (consumed !== -1) {
      i = consumed;
      continue;
    }
    if (line[i] === "{") delta++;
    else if (line[i] === "}") delta--;
  }
  return delta;
}

function advanceBraceDepthToZero(line, startIdx, initialDepth, persistentState = null) {
  const st = persistentState || createJsLexState();
  if (persistentState) resetJsLexLineOffsets(st);
  let depth = initialDepth;
  for (let i = startIdx; i < line.length; i++) {
    const consumed = stepJsStringOrTpl(line, i, st, startIdx, line.length, true);
    if (consumed !== -1) {
      i = consumed;
      continue;
    }
    if (line[i] === "{") {
      depth++;
    } else if (line[i] === "}") {
      depth--;
      if (depth <= 0) {
        if (persistentState) persistentState.depth = 0;
        return { depth: 0, closedAt: i };
      }
    }
  }
  if (persistentState) persistentState.depth = depth;
  return { depth, closedAt: -1 };
}

function advanceTemplateState(line, tplStack, opts = {}) {
  const isCssTpl = Boolean(opts.isCssTpl);
  const stopAtRootClose = opts.stopAtRootClose !== false;
  let quote = null;
  let inCssComment = false;
  const rootLex = createJsLexState();
  const initTop = tplStack.top();
  if (initTop && initTop.type === "expr" && initTop.lex) {
    const il = initTop.lex;
    if (il.identEnd !== -1 || il.arrowGtIdx !== -1 || il.incEnd !== -1) {
      resetJsLexLineOffsets(tplStack.mutableTop().lex);
    }
  }
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    const top = tplStack.top();
    if (top && top.type === "tpl") {
      if (top.isCss) {
        if (inCssComment) {
          if (ch === "*" && line[i + 1] === "/") {
            inCssComment = false;
            i++;
          }
          continue;
        }
        if (ch === "\\" && i + 1 < line.length) {
          i++;
          continue;
        }
        if (ch === "$" && line[i + 1] === "{") {
          const savedCssQuote = top.cssQuote ?? null;
          tplStack.mutableTop().cssQuote = null;
          tplStack.push({ type: "expr", depth: 1, savedCssQuote, lex: createJsLexState() });
          i++;
          continue;
        }
        if (top.cssQuote) {
          if (ch === top.cssQuote) tplStack.mutableTop().cssQuote = null;
          continue;
        }
        if (ch === "/" && line[i + 1] === "*") {
          inCssComment = true;
          i++;
          continue;
        }
        if (ch === '"' || ch === "'") {
          tplStack.mutableTop().cssQuote = ch;
          continue;
        }
      } else {
        if (ch === "\\" && i + 1 < line.length) {
          i++;
          continue;
        }
        if (ch === "$" && line[i + 1] === "{") {
          tplStack.push({ type: "expr", depth: 1, lex: createJsLexState() });
          i++;
          continue;
        }
      }
      if (ch === "`") {
        tplStack.pop();
        if (stopAtRootClose && tplStack.isEmpty()) {
          rootLex.lastSig = "`";
          resetJsLexIdent(rootLex);
          return { inTemplate: false, closedAt: i };
        }
        const pTop = tplStack.top();
        if (pTop && pTop.type === "expr") {
          const parentLex = (tplStack.mutableTop().lex ??= createJsLexState());
          resetJsLexLineOffsets(parentLex);
          parentLex.lastSig = "`";
          resetJsLexIdent(parentLex);
        } else {
          rootLex.lastSig = "`";
          resetJsLexIdent(rootLex);
        }
      }
      continue;
    }
    const mTop = top && top.type === "expr" ? tplStack.mutableTop() : null;
    const lex = mTop ? (mTop.lex ??= createJsLexState()) : rootLex;
    if (quote) {
      if (ch === "\\" && i + 1 < line.length) {
        i++;
        continue;
      }
      if (ch === quote) {
        lex.lastSig = quote;
        resetJsLexIdent(lex);
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "`") {
      tplStack.push({ type: "tpl", isCss: isCssTpl && tplStack.isEmpty(), cssQuote: null });
    } else if (mTop && ch === "{") {
      mTop.depth++;
      lex.lastSig = "{";
      resetJsLexIdent(lex);
    } else if (mTop && ch === "}") {
      mTop.depth--;
      if (mTop.depth === 0) {
        const restoredCssQuote = mTop.savedCssQuote ?? null;
        tplStack.pop();
        const newTop = tplStack.top();
        if (newTop && newTop.isCss) {
          tplStack.mutableTop().cssQuote = restoredCssQuote;
        } else if (newTop && newTop.type === "expr") {
          const mNew = tplStack.mutableTop();
          const newLex = (mNew.lex ??= createJsLexState());
          resetJsLexLineOffsets(newLex);
          newLex.lastSig = "}";
          resetJsLexIdent(newLex);
        }
      } else {
        lex.lastSig = "}";
        resetJsLexIdent(lex);
      }
    } else if (ch === "/") {
      const reEnd = trySkipJsRegexFast(line, i, lex.lastSig, 0, line.length, true);
      if (reEnd !== -1) {
        lex.lastSig = "/";
        resetJsLexIdent(lex);
        i = reEnd - 1;
        continue;
      }
      updateJsLexSigAt(line, i, lex, line.length);
    } else {
      updateJsLexSigAt(line, i, lex, line.length);
    }
  }
  const rootFrame = tplStack.root();
  return {
    inTemplate: Boolean(rootFrame && rootFrame.type === "tpl"),
    closedAt: -1,
  };
}

function advanceJsxOpenTagState(code, state, scanAngles = null, scanParens = null, nonCodeMask = null, isTsNonJsx = false, checkReturnSig = null, isJsLike = true) {
  scanJsxOpenTagLine(code, state, false, scanAngles, scanParens, nonCodeMask, isTsNonJsx, checkReturnSig, isJsLike);
}

const STYLE_CALL_HEAD_RE = /\b(?:stylex\.create|css|makeStyles|createStyles|styleVariants|globalStyle|styled(?:\.[A-Za-z0-9_$]+)?)\s*(?=[(<])/g;
const STYLE_CALL_HEAD_VE_RE = /\b(?:stylex\.create|css|makeStyles|createStyles|styleVariants|globalStyle|style|styled(?:\.[A-Za-z0-9_$]+)?)\s*(?=[(<])/g;
const GENERIC_STYLE_HEAD_Y = /(?:stylex\.create|css|makeStyles|createStyles|styleVariants|globalStyle|createGlobalStyle|keyframes|injectGlobal|styled(?:\.[A-Za-z0-9_$]+)?)\b/y;
const GENERIC_STYLE_HEAD_VE_Y = /(?:stylex\.create|css|makeStyles|createStyles|styleVariants|globalStyle|createGlobalStyle|keyframes|injectGlobal|style|styled(?:\.[A-Za-z0-9_$]+)?)\b/y;

function skipOptionalAngles(str, startIdx, scanAngles = null) {
  let i = startIdx;
  while (i < str.length && /\s/.test(str[i])) i++;
  if (str[i] !== "<") return startIdx;
  const endAng = scanAngles ? scanAngles(i) : skipBalancedAngles(str, i);
  return endAng === -1 ? -1 : endAng + 1;
}

function skipStyledBaseParenEnd(str, startIdx) {
  let i = startIdx;
  while (i < str.length && (str[i] === " " || str[i] === "\t")) i++;
  if (str[i] !== "(") return -1;
  return extractBalancedDelim(str, i, "(", ")");
}

const JSX_STYLE_Y = /<style\s+jsx(?:\s+global)?\s*>\s*\{\s*`/y;
const STYLED_TPL_HEAD_Y = /(?:styled(?:\.[A-Za-z0-9_$]+)?|css|createGlobalStyle|keyframes|injectGlobal)\b/y;

function findTopLevelComma(str, startIdx, endIdx) {
  const st = createJsLexState();
  let pDepth = 0;
  let bDepth = 0;
  let brDepth = 0;
  for (let i = startIdx; i < endIdx; i++) {
    const consumed = stepJsStringOrTpl(str, i, st, startIdx, endIdx, true);
    if (consumed !== -1) {
      i = consumed;
      continue;
    }
    const ch = str[i];
    if (ch === "(") pDepth++;
    else if (ch === ")" && pDepth > 0) pDepth--;
    else if (ch === "{") bDepth++;
    else if (ch === "}" && bDepth > 0) bDepth--;
    else if (ch === "[") brDepth++;
    else if (ch === "]" && brDepth > 0) brDepth--;
    else if (ch === "," && pDepth === 0 && bDepth === 0 && brDepth === 0) return i;
  }
  return -1;
}

function computeJsNonCodeMaskWithState(str, initLexState = null, startIdx = 0, allowJsx = true) {
  const n = str.length;
  const mask = new Uint8Array(n);
  const st = cloneJsLexState(initLexState) || createJsLexState();
  resetJsLexLineOffsets(st);
  for (let i = startIdx; i < n; i++) {
    const wasInStrOrTpl =
      Boolean(st.quote) || (!st.tplStack.isEmpty() && st.tplStack.top().type === "tpl");
    const consumed = stepJsStringOrTpl(str, i, st, startIdx, n, allowJsx);
    if (consumed !== -1) {
      const nowInStrOrTpl =
        Boolean(st.quote) || (!st.tplStack.isEmpty() && st.tplStack.top().type === "tpl");
      const isRegex = !wasInStrOrTpl && !nowInStrOrTpl && str[i] === "/";
      if (wasInStrOrTpl || nowInStrOrTpl || isRegex) {
        mask.fill(1, i, consumed + 1);
      }
      i = consumed;
    }
  }
  return { mask, endState: st };
}

function computeJsNonCodeMask(str, startIdx = 0) {
  return computeJsNonCodeMaskWithState(str, null, startIdx, true).mask;
}

function iterStyleCallArgOpenParens(code, isVanillaExtract, onCall, scanAngles = null, nonCodeMask = null) {
  if (!code) return;
  const mask = nonCodeMask || computeJsNonCodeMask(code);
  const getAngles = scanAngles || createAngleScanner(code);
  const re = isVanillaExtract ? STYLE_CALL_HEAD_VE_RE : STYLE_CALL_HEAD_RE;
  re.lastIndex = 0;
  let lastEnd = -1;
  for (const m of code.matchAll(re)) {
    if (m.index < lastEnd || mask[m.index]) continue;
    const head = m[0];
    let pos = skipOptionalAngles(code, m.index + head.length, getAngles);
    if (pos === -1) continue;
    if (/^styled\s*$/.test(head)) {
      const afterStyled = skipStyledBaseParenEnd(code, pos);
      if (afterStyled !== -1) {
        lastEnd = Math.max(lastEnd, afterStyled + 1);
        pos = skipOptionalAngles(code, afterStyled + 1, getAngles);
        if (pos === -1) continue;
      } else {
        let k = pos;
        while (k < code.length && (code[k] === " " || code[k] === "\t")) k++;
        if (code[k] === "(") break;
      }
    }
    while (pos < code.length && /\s/.test(code[pos])) pos++;
    if (code[pos] !== "(") continue;
    lastEnd = pos;
    const res = onCall(pos);
    if (res?.stop) break;
    if (typeof res?.nextEnd === "number") lastEnd = Math.max(lastEnd, res.nextEnd);
  }
}

function hasStyleCallHeader(text, isVanillaExtract) {
  let hit = false;
  iterStyleCallArgOpenParens(text, isVanillaExtract, () => {
    hit = true;
    return { stop: true };
  });
  return hit;
}

function findStyleCallObjectOpenIdx(code, isVanillaExtract, scanAngles = null, minPos = 0, nonCodeMask = null) {
  let foundIdx = -1;
  iterStyleCallArgOpenParens(code, isVanillaExtract, (pos) => {
    if (pos < minPos) return null;
    const { spans, closeCall } = findStyleCallArgSpans(code, pos);
    if (spans.length > 0) {
      foundIdx = pos;
      return { stop: true };
    }
    if (closeCall === -1) return { stop: true };
    return { nextEnd: closeCall + 1 };
  }, scanAngles, nonCodeMask);
  return foundIdx;
}

function hasStyleCallObject(code, isVanillaExtract, scanAngles = null) {
  return findStyleCallObjectOpenIdx(code, isVanillaExtract, scanAngles) !== -1;
}

function matchStyledTemplateAt(code, afterHeadIdx, isBareStyled, scanAngles, getParenClose = null) {
  let pos = skipOptionalAngles(code, afterHeadIdx, scanAngles);
  if (pos === -1) return { bt: -1, unclosedStyledParen: false, endStyled: -1 };
  let endStyled = -1;
  if (isBareStyled) {
    while (pos < code.length && /\s/.test(code[pos])) pos++;
    if (code[pos] === "(") {
      endStyled = getParenClose ? getParenClose(pos) : extractBalancedDelim(code, pos, "(", ")");
      if (endStyled === -1) return { bt: -1, unclosedStyledParen: true, endStyled: -1 };
      pos = skipOptionalAngles(code, endStyled + 1, scanAngles);
      if (pos === -1) return { bt: -1, unclosedStyledParen: false, endStyled };
    }
  }
  while (pos < code.length && /\s/.test(code[pos])) pos++;
  if (code[pos] === "`") return { bt: pos, unclosedStyledParen: false, endStyled };
  return { bt: -1, unclosedStyledParen: false, endStyled };
}

function findStyledTemplateStart(code, scanAngles = null, startFrom = 0, nonCodeMask = null) {
  if (!code || startFrom >= code.length) return -1;
  const mask = nonCodeMask || computeJsNonCodeMask(code);
  let jsxBt = -1;
  const jsxStyleRe = /<style\s+jsx(?:\s+global)?\s*>\s*\{\s*`/g;
  jsxStyleRe.lastIndex = startFrom;
  let jm;
  while ((jm = jsxStyleRe.exec(code)) !== null) {
    if (!mask[jm.index]) {
      jsxBt = jm.index + jm[0].length - 1;
      break;
    }
  }
  const getAngles = scanAngles || createAngleScanner(code);
  const headRe = /\b(?:styled(?:\.[A-Za-z0-9_$]+)?|css|createGlobalStyle|keyframes|injectGlobal)\b/g;
  headRe.lastIndex = startFrom;
  let lastStyledEnd = -1;
  let m;
  while ((m = headRe.exec(code)) !== null) {
    if (jsxBt !== -1 && m.index >= jsxBt) break;
    if (m.index < lastStyledEnd || mask[m.index]) continue;
    const res = matchStyledTemplateAt(code, m.index + m[0].length, m[0] === "styled", getAngles);
    if (res.unclosedStyledParen) break;
    if (res.endStyled !== -1) lastStyledEnd = Math.max(lastStyledEnd, res.endStyled + 1);
    if (res.bt !== -1) return res.bt;
  }
  return jsxBt;
}

function sliceStyledTemplateTextInfo(code, scanAngles = null, knownBtStart = -1, nonCodeMask = null) {
  const btStart = knownBtStart !== -1 ? knownBtStart : findStyledTemplateStart(code, scanAngles);
  if (btStart === -1) return null;
  if (nonCodeMask) nonCodeMask[btStart] = 1;
  const stack = [{ type: "tpl", isCss: true, cssQuote: null }];
  let quote = null;
  let inCssComment = false;
  let i = btStart + 1;
  for (; i < code.length; i++) {
    const ch = code[i];
    const top = stack[stack.length - 1];
    if (top && top.type === "tpl") {
      if (nonCodeMask) nonCodeMask[i] = 1;
      if (top.isCss) {
        if (inCssComment) {
          if (ch === "*" && code[i + 1] === "/") {
            inCssComment = false;
            i++;
            if (nonCodeMask && i < code.length) nonCodeMask[i] = 1;
          }
          continue;
        }
        if (ch === "\\" && i + 1 < code.length) {
          i++;
          if (nonCodeMask && i < code.length) nonCodeMask[i] = 1;
          continue;
        }
        if (ch === "$" && code[i + 1] === "{") {
          stack.push({ type: "expr", depth: 1, savedCssQuote: top.cssQuote ?? null, lex: createJsLexState() });
          top.cssQuote = null;
          i++;
          if (nonCodeMask && i < code.length) nonCodeMask[i] = 1;
          continue;
        }
        if (top.cssQuote) {
          if (ch === top.cssQuote) top.cssQuote = null;
          continue;
        }
        if (ch === "/" && code[i + 1] === "*") {
          inCssComment = true;
          i++;
          if (nonCodeMask && i < code.length) nonCodeMask[i] = 1;
          continue;
        }
        if (ch === '"' || ch === "'") {
          top.cssQuote = ch;
          continue;
        }
      } else {
        if (ch === "\\" && i + 1 < code.length) {
          i++;
          if (nonCodeMask && i < code.length) nonCodeMask[i] = 1;
          continue;
        }
        if (ch === "$" && code[i + 1] === "{") {
          stack.push({ type: "expr", depth: 1, lex: createJsLexState() });
          i++;
          if (nonCodeMask && i < code.length) nonCodeMask[i] = 1;
          continue;
        }
      }
      if (ch === "`") {
        stack.pop();
        if (stack.length === 0) {
          return { btStart, text: code.slice(btStart + 1, i), endIdx: i, closed: true };
        }
        const pTop = stack[stack.length - 1];
        if (pTop && pTop.type === "expr" && pTop.lex) {
          pTop.lex.lastSig = "`";
          resetJsLexIdent(pTop.lex);
        }
      }
      continue;
    }
    const lex = top && top.type === "expr" ? top.lex : null;
    if (quote) {
      if (nonCodeMask) nonCodeMask[i] = 1;
      if (ch === "\\" && i + 1 < code.length) {
        i++;
        if (nonCodeMask && i < code.length) nonCodeMask[i] = 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        if (lex) {
          lex.lastSig = ch;
          resetJsLexIdent(lex);
        }
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      if (nonCodeMask) nonCodeMask[i] = 1;
    } else if (ch === "`") {
      stack.push({ type: "tpl", isCss: false });
      if (nonCodeMask) nonCodeMask[i] = 1;
    } else if (top && top.type === "expr") {
      if (ch === "{") {
        top.depth++;
        if (lex) {
          lex.lastSig = "{";
          resetJsLexIdent(lex);
        }
      } else if (ch === "}") {
        top.depth--;
        if (top.depth === 0) {
          if (nonCodeMask) nonCodeMask[i] = 1;
          const restoredCssQuote = top.savedCssQuote ?? null;
          stack.pop();
          const newTop = stack.length > 0 ? stack[stack.length - 1] : null;
          if (newTop && newTop.isCss) newTop.cssQuote = restoredCssQuote;
          else if (newTop && newTop.type === "expr" && newTop.lex) {
            newTop.lex.lastSig = "}";
            resetJsLexIdent(newTop.lex);
          }
        } else if (lex) {
          lex.lastSig = "}";
          resetJsLexIdent(lex);
        }
      } else if (ch === "/" && lex) {
        const reEnd = trySkipJsRegexFast(code, i, lex.lastSig, btStart + 1, code.length, true);
        if (reEnd !== -1) {
          if (nonCodeMask) nonCodeMask.fill(1, i, reEnd);
          lex.lastSig = "/";
          resetJsLexIdent(lex);
          i = reEnd - 1;
          continue;
        }
        updateJsLexSigAt(code, i, lex, code.length);
      } else if (lex) {
        updateJsLexSigAt(code, i, lex, code.length);
      }
    }
  }
  return { btStart, text: code.slice(btStart + 1), endIdx: code.length, closed: false };
}

function scanLineJsMaskAndStyledTemplates(code, startFrom, scanAngles, preResolvedBt = -1, initLexState = null, allowJsx = true) {
  const n = code.length;
  const mask = new Uint8Array(n);
  const templates = [];
  if (!code || startFrom >= n) {
    return {
      mask,
      templates,
      hasUnclosedQuote: false,
      endState: cloneJsLexState(initLexState) || createJsLexState(),
    };
  }

  const getParenClose = code.includes("(") ? createDelimScanner(code, "(", ")") : null;
  const st = cloneJsLexState(initLexState) || createJsLexState();
  resetJsLexLineOffsets(st);
  let abortStyledHead = false;

  for (let i = startFrom; i < n; i++) {
    const wasInStrOrTpl = Boolean(st.quote) || (!st.tplStack.isEmpty() && st.tplStack.top().type === "tpl");
    if (!wasInStrOrTpl) {
      let bt = -1;
      if (i === preResolvedBt && code[i] === "`") {
        bt = i;
      } else if (code[i] === "<" && st.tplStack.isEmpty()) {
        JSX_STYLE_Y.lastIndex = i;
        const jm = JSX_STYLE_Y.exec(code);
        if (jm) bt = i + jm[0].length - 1;
      } else if (
        !abortStyledHead &&
        (code[i] === "s" || code[i] === "c" || code[i] === "k" || code[i] === "i") &&
        (i === startFrom || !/[A-Za-z0-9_$]/.test(code[i - 1]))
      ) {
        STYLED_TPL_HEAD_Y.lastIndex = i;
        const sm = STYLED_TPL_HEAD_Y.exec(code);
        if (sm) {
          const res = matchStyledTemplateAt(code, i + sm[0].length, sm[0] === "styled", scanAngles, getParenClose);
          if (res.unclosedStyledParen) abortStyledHead = true;
          else if (res.bt !== -1) bt = res.bt;
        }
      }
      if (bt !== -1) {
        const info = sliceStyledTemplateTextInfo(code, scanAngles, bt, mask);
        if (info) {
          templates.push(info);
          if (!info.closed) {
            st.lastSig = "`";
            resetJsLexIdent(st);
            break;
          }
          st.lastSig = "`";
          resetJsLexIdent(st);
          i = info.endIdx;
          continue;
        }
      }
    }

    const consumed = stepJsStringOrTpl(code, i, st, startFrom, n, allowJsx);
    if (consumed !== -1) {
      const nowInStrOrTpl = Boolean(st.quote) || (!st.tplStack.isEmpty() && st.tplStack.top().type === "tpl");
      const isRegex = !wasInStrOrTpl && !nowInStrOrTpl && code[i] === "/";
      if (wasInStrOrTpl || nowInStrOrTpl || isRegex) {
        mask.fill(1, i, consumed + 1);
      }
      i = consumed;
    }
  }
  return {
    mask,
    templates,
    hasUnclosedQuote: Boolean(st.quote) && !code.trimEnd().endsWith("\\"),
    endState: st,
  };
}

function sliceStyledTemplateText(code, scanAngles = null, knownBtStart = -1) {
  const info = sliceStyledTemplateTextInfo(code, scanAngles, knownBtStart);
  return info ? info.text : code;
}

function hasStyledTemplateLiteral(code, scanAngles = null) {
  return findStyledTemplateStart(code, scanAngles) !== -1;
}

function advanceStyleGenericOnLine(code, st, startIdx = 0, isVanillaExtract = false, skipSelfAtStart = false) {
  let sawTopNonWs = false;
  const headRe = isVanillaExtract ? GENERIC_STYLE_HEAD_VE_Y : GENERIC_STYLE_HEAD_Y;
  resetJsLexLineOffsets(st);
  for (let i = startIdx; i < code.length; i++) {
    const consumed = stepJsStringOrTpl(code, i, st, startIdx, code.length, true);
    if (consumed !== -1) {
      if (st.braceDepth === 0 && st.parenDepth === 0 && st.bracketDepth === 0) sawTopNonWs = true;
      i = consumed;
      continue;
    }
    const ch = code[i];
    const atTop = st.braceDepth === 0 && st.parenDepth === 0 && st.bracketDepth === 0;
    if (atTop && !/\s/.test(ch)) {
      if (!sawTopNonWs) sawTopNonWs = true;
      if (
        (i === 0 || !/[A-Za-z0-9_$]/.test(code[i - 1])) &&
        /^(?:const|let|var|export|import|function|return|if|else|for|while|switch)\b/.test(code.slice(i, i + 10))
      ) {
        return { status: "aborted", idx: i };
      }
      if (
        (!skipSelfAtStart || i > startIdx) &&
        (ch === "c" || ch === "s" || ch === "g" || ch === "k" || ch === "m" || ch === "i") &&
        (i === 0 || !/[A-Za-z0-9_$]/.test(code[i - 1]))
      ) {
        headRe.lastIndex = i;
        const hm = headRe.exec(code);
        if (hm) {
          let afterH = i + hm[0].length;
          while (afterH < code.length && /\s/.test(code[afterH])) afterH++;
          if (code[afterH] === "<") {
            return { status: "aborted", idx: i };
          }
        }
      }
    }
    if (ch === "=" && code[i + 1] === ">") {
      i++;
      continue;
    }
    if (
      atTop &&
      (ch === ";" ||
        (ch === "&" && code[i + 1] === "&") ||
        (ch === "|" && code[i + 1] === "|") ||
        (ch === "=" && code[i + 1] === "=") ||
        (ch === "!" && code[i + 1] === "=") ||
        (ch === "<" && code[i + 1] === "=") ||
        (ch === ">" && code[i + 1] === "="))
    ) {
      return { status: "aborted", idx: i };
    }
    if (ch === "(") st.parenDepth++;
    else if (ch === ")") {
      if (st.parenDepth === 0) return { status: "aborted", idx: i };
      st.parenDepth--;
    } else if (ch === "{") st.braceDepth++;
    else if (ch === "}") {
      if (st.braceDepth === 0) return { status: "aborted", idx: i };
      st.braceDepth--;
    } else if (ch === "[") st.bracketDepth++;
    else if (ch === "]") {
      if (st.bracketDepth === 0) return { status: "aborted", idx: i };
      st.bracketDepth--;
    } else if (ch === "<") {
      st.angleDepth++;
    } else if (ch === ">") {
      st.angleDepth--;
      if (st.angleDepth === 0) return { status: "closed", idx: i };
    }
  }
  return { status: "pending", idx: code.length };
}

function advancePostStyleGenericOnLine(code, st, startIdx, isVanillaExtract, scanAngles) {
  const getAngles = scanAngles || createAngleScanner(code);
  let pos = startIdx;
  while (pos < code.length && /\s/.test(code[pos])) pos++;
  if (pos >= code.length) {
    return { status: "pending", idx: code.length };
  }
  if (st.isBareStyled && !st.sawBase && code[pos] === "(") {
    const endBase = extractBalancedDelim(code, pos, "(", ")");
    if (endBase === -1) {
      return { status: "aborted", idx: pos };
    }
    st.sawBase = true;
    pos = endBase + 1;
    while (pos < code.length && /\s/.test(code[pos])) pos++;
    if (pos >= code.length) {
      return { status: "pending", idx: code.length };
    }
    if (code[pos] === "<") {
      const endAng2 = getAngles(pos);
      if (endAng2 === -1) {
        st.phase = "angles";
        st.angleDepth = 0;
        st.parenDepth = 0;
        st.braceDepth = 0;
        st.bracketDepth = 0;
        Object.assign(st, createJsLexState());
        const res2 = advanceStyleGenericOnLine(code, st, pos, isVanillaExtract, true);
        if (res2.status === "pending") return { status: "pending", idx: code.length };
        if (res2.status === "aborted") return { status: "aborted", idx: res2.idx };
        return advancePostStyleGenericOnLine(code, st, res2.idx + 1, isVanillaExtract, getAngles);
      }
      pos = endAng2 + 1;
      while (pos < code.length && /\s/.test(code[pos])) pos++;
      if (pos >= code.length) {
        return { status: "pending", idx: code.length };
      }
    }
  }
  if ((st.kind === "tpl" || st.kind === "both") && code[pos] === "`") {
    return { status: "tpl", btIdx: pos };
  }
  if ((st.kind === "call" || st.kind === "both") && code[pos] === "(") {
    return { status: "call", parenIdx: pos };
  }
  return { status: "aborted", idx: pos };
}

function detectPendingStyleGeneric(code, isVanillaExtract, scanAngles, startFrom = 0, initLexState = null) {
  if (!code || !code.includes("<")) return null;
  const headRe = isVanillaExtract ? GENERIC_STYLE_HEAD_VE_Y : GENERIC_STYLE_HEAD_Y;
  const getAngles = scanAngles || createAngleScanner(code);
  const scanSt = cloneJsLexState(initLexState) || createJsLexState();
  resetJsLexLineOffsets(scanSt);

  for (let i = 0; i < code.length; i++) {
    const consumed = stepJsStringOrTpl(code, i, scanSt);
    if (consumed !== -1) {
      i = consumed;
      continue;
    }

    if (i < startFrom) continue;
    if (i > 0 && /[A-Za-z0-9_$]/.test(code[i - 1])) continue;
    const ch = code[i];
    if (ch !== "c" && ch !== "s" && ch !== "g" && ch !== "k" && ch !== "m" && ch !== "i") continue;

    headRe.lastIndex = i;
    const hm = headRe.exec(code);
    if (!hm) continue;
    const head = hm[0];
    const isBareStyled = head === "styled";
    const kind =
      head === "createGlobalStyle" || head === "keyframes" || head === "injectGlobal"
        ? "tpl"
        : head === "css" || isBareStyled || head.startsWith("styled.")
        ? "both"
        : "call";

    const makeState = (phase = "angles", sawBase = false) => ({
      kind,
      isBareStyled,
      sawBase,
      phase,
      angleDepth: 0,
      parenDepth: 0,
      braceDepth: 0,
      bracketDepth: 0,
      ...createJsLexState(),
    });

    const tryPendingAt = (ltIdx, sawBase) => {
      const st = makeState("angles", sawBase);
      return { st, res: advanceStyleGenericOnLine(code, st, ltIdx, isVanillaExtract, true) };
    };

    let p = i + head.length;
    while (p < code.length && /\s/.test(code[p])) p++;
    let sawFirstGeneric = false;
    if (code[p] === "<") {
      const endAng = getAngles(p);
      if (endAng === -1) {
        const { st, res } = tryPendingAt(p, false);
        if (res.status === "pending") return st;
        if (res.status === "aborted") {
          i = Math.max(i, res.idx - 1);
          continue;
        }
      } else {
        sawFirstGeneric = true;
        p = endAng + 1;
        while (p < code.length && /\s/.test(code[p])) p++;
      }
    }
    let sawBase = false;
    let sawSecondGeneric = false;
    if (isBareStyled && code[p] === "(") {
      const endStyled = extractBalancedDelim(code, p, "(", ")");
      if (endStyled === -1) return null;
      sawBase = true;
      p = endStyled + 1;
      while (p < code.length && /\s/.test(code[p])) p++;
      if (code[p] === "<") {
        const endAng = getAngles(p);
        if (endAng === -1) {
          const { st, res } = tryPendingAt(p, true);
          if (res.status === "pending") return st;
          if (res.status === "aborted") {
            i = Math.max(i, res.idx - 1);
            continue;
          }
        } else {
          sawSecondGeneric = true;
          p = endAng + 1;
          while (p < code.length && /\s/.test(code[p])) p++;
        }
      }
    }
    if ((sawFirstGeneric || sawSecondGeneric) && p >= code.length) {
      return makeState("postAngles", sawBase);
    }
    i = Math.max(i, p - 1);
  }
  return null;
}

function createPendingStyleCallbackState(closeChar) {
  return {
    closeChar,
    parenDepth: closeChar === ")" ? 1 : 0,
    braceDepth: closeChar === "}" ? 1 : 0,
    bracketDepth: 0,
    angleDepth: 0,
    arrayDepths: [],
    ...createJsLexState(),
    stage: "argStart",
  };
}

function popStyleCallbackBracket(st) {
  if (st.arrayDepths && st.arrayDepths.length > 0 && st.bracketDepth === st.arrayDepths[st.arrayDepths.length - 1]) {
    st.arrayDepths.pop();
    if (st.bracketDepth > 0) st.bracketDepth--;
    return true;
  }
  if (st.bracketDepth > 0) st.bracketDepth--;
  return false;
}

function advancePendingStyleCallbackOnLine(code, st, startIdx = 0) {
  const baseParen = st.closeChar === ")" ? 1 : 0;
  const baseBrace = st.closeChar === "}" ? 1 : 0;
  resetJsLexLineOffsets(st);
  for (let i = startIdx; i < code.length; i++) {
    const consumed = stepJsStringOrTpl(code, i, st, startIdx, code.length, true);
    if (consumed !== -1) {
      if (st.stage === "argStart" || st.stage === "afterIdent" || st.stage === "afterParams" || st.stage === "afterArrow") {
        st.stage = "other";
      }
      i = consumed;
      continue;
    }
    const ch = code[i];
    const atBase =
      st.parenDepth === baseParen &&
      st.braceDepth === baseBrace &&
      st.bracketDepth === 0 &&
      st.angleDepth === 0;
    const atArgLevel =
      st.parenDepth === baseParen &&
      st.braceDepth === baseBrace &&
      st.angleDepth === 0 &&
      (st.bracketDepth === 0 || (st.arrayDepths.length > 0 && st.bracketDepth === st.arrayDepths[st.arrayDepths.length - 1]));

    if (atBase && ch === st.closeChar) {
      if (st.closeChar === ")") st.parenDepth--;
      else st.braceDepth--;
      return { status: "closed", idx: i };
    }

    if (st.stage === "inReturnType") {
      if (ch === "=" && code[i + 1] === ">") {
        if (atArgLevel) {
          st.stage = "afterArrow";
          i++;
          continue;
        }
        i++;
        continue;
      }
      if (atArgLevel && (ch === "," || ch === ";")) {
        st.stage = ch === "," ? "argStart" : "other";
        continue;
      }
      if (ch === "(") st.parenDepth++;
      else if (ch === ")") {
        if (st.parenDepth > baseParen) st.parenDepth--;
        else st.stage = "other";
      } else if (ch === "{") st.braceDepth++;
      else if (ch === "}") {
        if (st.braceDepth > baseBrace) st.braceDepth--;
        else st.stage = "other";
      } else if (ch === "[") st.bracketDepth++;
      else if (ch === "]") {
        if (popStyleCallbackBracket(st)) st.stage = "other";
      } else if (ch === "<") st.angleDepth++;
      else if (ch === ">") {
        if (st.angleDepth > 0) st.angleDepth--;
      }
      continue;
    }

    if (st.stage === "inParamParens") {
      if (ch === "(") st.parenDepth++;
      else if (ch === ")") {
        st.parenDepth--;
        if (
          st.parenDepth === baseParen &&
          st.braceDepth === baseBrace &&
          (st.bracketDepth === 0 || (st.arrayDepths.length > 0 && st.bracketDepth === st.arrayDepths[st.arrayDepths.length - 1]))
        ) {
          st.stage = "afterParams";
        }
      } else if (ch === "{") st.braceDepth++;
      else if (ch === "}") {
        if (st.braceDepth > baseBrace) st.braceDepth--;
      } else if (ch === "[") st.bracketDepth++;
      else if (ch === "]") popStyleCallbackBracket(st);
      continue;
    }

    if (st.stage === "other") {
      if (atArgLevel && ch === ",") {
        st.stage = "argStart";
        continue;
      }
      if (ch === "(") st.parenDepth++;
      else if (ch === ")") {
        if (st.parenDepth > baseParen) st.parenDepth--;
      } else if (ch === "{") st.braceDepth++;
      else if (ch === "}") {
        if (st.braceDepth > baseBrace) st.braceDepth--;
      } else if (ch === "[") st.bracketDepth++;
      else if (ch === "]") popStyleCallbackBracket(st);
      continue;
    }

    if (/\s/.test(ch)) continue;

    if (st.stage === "argStart") {
      if (ch === "{") {
        st.braceDepth++;
        st.stage = "other";
        return { status: "found", braceIdx: i };
      }
      if (ch === "[") {
        st.bracketDepth++;
        st.arrayDepths.push(st.bracketDepth);
        continue;
      }
      if (ch === "]") {
        if (popStyleCallbackBracket(st)) st.stage = "other";
        continue;
      }
      if (ch === ",") continue;
      if (ch === "(") {
        st.parenDepth++;
        st.stage = "inParamParens";
        continue;
      }
      if (/[A-Za-z_$]/.test(ch)) {
        let k = i + 1;
        while (k < code.length && /[A-Za-z0-9_$]/.test(code[k])) k++;
        i = k - 1;
        st.stage = "afterIdent";
        continue;
      }
      st.stage = "other";
      continue;
    }

    if (st.stage === "afterIdent") {
      if (ch === "=" && code[i + 1] === ">") {
        st.stage = "afterArrow";
        i++;
        continue;
      }
      if (ch === ",") {
        st.stage = "argStart";
        continue;
      }
      if (ch === "(") st.parenDepth++;
      else if (ch === "{") st.braceDepth++;
      else if (ch === "[") st.bracketDepth++;
      else if (ch === "]") popStyleCallbackBracket(st);
      st.stage = "other";
      continue;
    }

    if (st.stage === "afterParams") {
      if (ch === ":") {
        st.stage = "inReturnType";
        st.angleDepth = 0;
        continue;
      }
      if (ch === "=" && code[i + 1] === ">") {
        st.stage = "afterArrow";
        i++;
        continue;
      }
      if (ch === ",") {
        st.stage = "argStart";
        continue;
      }
      if (ch === "(") st.parenDepth++;
      else if (ch === "{") st.braceDepth++;
      else if (ch === "[") st.bracketDepth++;
      else if (ch === "]") popStyleCallbackBracket(st);
      st.stage = "other";
      continue;
    }

    if (st.stage === "afterArrow") {
      if (ch === "(") {
        st.parenDepth++;
        continue;
      }
      if (ch === "{") {
        st.braceDepth++;
        st.stage = "other";
        return { status: "found", braceIdx: i };
      }
      if (ch === ")") {
        if (st.parenDepth > baseParen) {
          st.parenDepth--;
          if (st.parenDepth === baseParen) st.stage = "other";
        }
        continue;
      }
      if (ch === "[") st.bracketDepth++;
      else if (ch === "]") popStyleCallbackBracket(st);
      st.stage = "other";
    }
  }
  return { status: "pending", idx: code.length };
}

function consumePendingStyleCallbacksOnLine(code, st, extraDirectSpans, startIdx = 0) {
  let pos = startIdx;
  let closedAt = -1;
  let unclosedBraceIdx = -1;
  const baseBrace = st.closeChar === "}" ? 1 : 0;
  while (pos < code.length) {
    const cbRes = advancePendingStyleCallbackOnLine(code, st, pos);
    if (cbRes.status === "found") {
      const braceIdx = cbRes.braceIdx;
      const closeB = extractBalancedDelim(code, braceIdx, "{", "}");
      if (closeB !== -1) {
        extraDirectSpans.push({ start: braceIdx + 1, end: closeB });
        if (st.braceDepth > baseBrace) st.braceDepth--;
        st.lastSig = "}";
        resetJsLexIdent(st);
        pos = closeB + 1;
        continue;
      }
      extraDirectSpans.push({ start: braceIdx + 1, end: code.length });
      unclosedBraceIdx = braceIdx;
      const tailRes = advancePendingStyleCallbackOnLine(code, st, braceIdx + 1);
      if (tailRes.status === "closed") closedAt = tailRes.idx;
      break;
    }
    if (cbRes.status === "closed") {
      closedAt = cbRes.idx;
    }
    break;
  }
  return { closedAt, unclosedBraceIdx };
}

function advanceVueStyleAttrOnLine(code, vst, startIdx = 0) {
  const spans = [];
  let openObjStart = vst.bDepth > 0 && vst.inTopObj ? 0 : -1;
  const jsSt = (vst.jsLexState ??= createJsLexState());
  resetJsLexLineOffsets(jsSt);
  vst.parenStack ??= [];
  vst.callDepth ??= 0;
  let lastCallTarget = Boolean(vst.lastCallTarget);
  let lastWord = "";
  for (let i = startIdx; i < code.length; i++) {
    const ch = code[i];
    if (ch === "\\" && i + 1 < code.length) {
      i++;
      continue;
    }
    if (ch === vst.attrQuote) {
      if (openObjStart !== -1) {
        spans.push({ start: openObjStart + (code[openObjStart] === "{" ? 1 : 0), end: i });
        openObjStart = -1;
      }
      return { closedAt: i, spans, bDepthAtEol: 0 };
    }
    const consumed = stepJsStringOrTpl(code, i, jsSt, startIdx, code.length, true);
    if (consumed !== -1) {
      lastCallTarget = false;
      lastWord = "";
      i = consumed;
      continue;
    }
    if (ch === "(") {
      const isCall = lastCallTarget && !JS_EXPR_KW_RE.test(lastWord);
      vst.parenStack.push(isCall);
      if (isCall) vst.callDepth++;
      lastCallTarget = false;
      lastWord = "";
    } else if (ch === ")") {
      if (vst.parenStack.length > 0 && vst.parenStack.pop()) vst.callDepth--;
      lastCallTarget = true;
      lastWord = "";
    } else if (ch === "{") {
      if (vst.callDepth === 0 && vst.bDepth === 0) {
        openObjStart = i;
        vst.inTopObj = true;
      }
      vst.bDepth++;
      lastCallTarget = false;
      lastWord = "";
    } else if (ch === "}") {
      if (vst.bDepth > 0) {
        vst.bDepth--;
        if (vst.callDepth === 0 && vst.bDepth === 0 && vst.inTopObj) {
          if (openObjStart !== -1) {
            const start = code[openObjStart] === "{" ? openObjStart + 1 : openObjStart;
            spans.push({ start, end: i });
            openObjStart = -1;
          }
          vst.inTopObj = false;
        }
      }
      lastCallTarget = false;
      lastWord = "";
    } else if (/[A-Za-z0-9_$]/.test(ch)) {
      let wEnd = i + 1;
      while (wEnd < code.length && /[A-Za-z0-9_$]/.test(code[wEnd])) wEnd++;
      lastWord = code.slice(i, wEnd);
      lastCallTarget = true;
      i = wEnd - 1;
    } else if (ch === "]") {
      lastCallTarget = true;
      lastWord = "";
    } else if (!/\s/.test(ch)) {
      lastCallTarget = false;
      lastWord = "";
    }
  }
  vst.lastCallTarget = lastCallTarget;
  if (openObjStart !== -1) {
    const start = code[openObjStart] === "{" ? openObjStart + 1 : openObjStart;
    spans.push({ start, end: code.length });
  }
  return { closedAt: -1, spans, bDepthAtEol: vst.inTopObj ? vst.bDepth : 0 };
}

function sliceActiveStyledCssOnLine(code, styledTplStack) {
  const tmpStack = styledTplStack.clone();
  let cssStart = 0;
  if (tmpStack.length > 1) {
    let quote = null;
    let exitedAt = -1;
    let inCssComment = false;
    const initTop = tmpStack.top();
    if (initTop && initTop.type === "expr" && initTop.lex) {
      const il = initTop.lex;
      if (il.identEnd !== -1 || il.arrowGtIdx !== -1 || il.incEnd !== -1) {
        resetJsLexLineOffsets(tmpStack.mutableTop().lex);
      }
    }
    for (let i = 0; i < code.length; i++) {
      const ch = code[i];
      const top = tmpStack.top();
      if (top && top.type === "tpl") {
        if (top.isCss) {
          if (inCssComment) {
            if (ch === "*" && code[i + 1] === "/") {
              inCssComment = false;
              i++;
            }
            continue;
          }
          if (ch === "\\" && i + 1 < code.length) {
            i++;
            continue;
          }
          if (ch === "$" && code[i + 1] === "{") {
            const savedCssQuote = top.cssQuote ?? null;
            tmpStack.mutableTop().cssQuote = null;
            tmpStack.push({ type: "expr", depth: 1, savedCssQuote, lex: createJsLexState() });
            i++;
            continue;
          }
          if (top.cssQuote) {
            if (ch === top.cssQuote) tmpStack.mutableTop().cssQuote = null;
            continue;
          }
          if (ch === "/" && code[i + 1] === "*") {
            inCssComment = true;
            i++;
            continue;
          }
          if (ch === '"' || ch === "'") {
            tmpStack.mutableTop().cssQuote = ch;
            continue;
          }
        } else {
          if (ch === "\\" && i + 1 < code.length) {
            i++;
            continue;
          }
          if (ch === "$" && code[i + 1] === "{") {
            tmpStack.push({ type: "expr", depth: 1, lex: createJsLexState() });
            i++;
            continue;
          }
        }
        if (ch === "`") {
          tmpStack.pop();
          const pTop = tmpStack.top();
          if (pTop && pTop.type === "expr") {
            const pLex = (tmpStack.mutableTop().lex ??= createJsLexState());
            resetJsLexLineOffsets(pLex);
            pLex.lastSig = "`";
            resetJsLexIdent(pLex);
          }
        }
        continue;
      }
      const mTop = top && top.type === "expr" ? tmpStack.mutableTop() : null;
      const lex = mTop ? (mTop.lex ??= createJsLexState()) : null;
      if (quote) {
        if (ch === "\\" && i + 1 < code.length) {
          i++;
          continue;
        }
        if (ch === quote) {
          quote = null;
          if (lex) {
            lex.lastSig = ch;
            resetJsLexIdent(lex);
          }
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "`") {
        tmpStack.push({ type: "tpl", isCss: false });
      } else if (mTop && ch === "{") {
        mTop.depth++;
        if (lex) {
          lex.lastSig = "{";
          resetJsLexIdent(lex);
        }
      } else if (mTop && ch === "}") {
        mTop.depth--;
        if (mTop.depth === 0) {
          const restoredCssQuote = mTop.savedCssQuote ?? null;
          tmpStack.pop();
          if (tmpStack.length === 1) {
            if (tmpStack.top()?.isCss) tmpStack.mutableTop().cssQuote = restoredCssQuote;
            exitedAt = i;
            break;
          }
          const newTop = tmpStack.top();
          if (newTop && newTop.type === "expr") {
            const mNew = tmpStack.mutableTop();
            const newLex = (mNew.lex ??= createJsLexState());
            resetJsLexLineOffsets(newLex);
            newLex.lastSig = "}";
            resetJsLexIdent(newLex);
          }
        } else if (lex) {
          lex.lastSig = "}";
          resetJsLexIdent(lex);
        }
      } else if (ch === "/" && lex) {
        const reEnd = trySkipJsRegexFast(code, i, lex.lastSig, 0, code.length, true);
        if (reEnd !== -1) {
          lex.lastSig = "/";
          resetJsLexIdent(lex);
          i = reEnd - 1;
          continue;
        }
        updateJsLexSigAt(code, i, lex, code.length);
      } else if (lex) {
        updateJsLexSigAt(code, i, lex, code.length);
      }
    }
    if (exitedAt === -1) return { cssSlice: "", closedAt: -1 };
    cssStart = exitedAt + 1;
  }
  const adv = advanceTemplateState(code.slice(cssStart), tmpStack, { isCssTpl: true, stopAtRootClose: true });
  const cssEnd = adv.closedAt !== -1 ? cssStart + adv.closedAt : code.length;
  return {
    cssSlice: code.slice(cssStart, cssEnd),
    closedAt: adv.closedAt !== -1 ? cssStart + adv.closedAt : -1,
  };
}

const SCRIPT_TAG_OPEN_Y = /<script\b/iy;
const SCRIPT_TAG_CLOSE_Y = /<\/script\s*>/iy;
const STYLE_TAG_OPEN_Y = /<style\b/iy;

function findStyleCloseOutsideQuotes(code, startIdx = 0) {
  let quote = null;
  for (let i = startIdx; i < code.length; i++) {
    const ch = code[i];
    if (quote) {
      if (ch === "\\" && i + 1 < code.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "<" && code[i + 1] === "/") {
      STYLE_TAG_CLOSE_Y.lastIndex = i;
      const m = STYLE_TAG_CLOSE_Y.exec(code);
      if (m) return { index: m.index, length: m[0].length };
    }
  }
  return null;
}

function findHtmlOpenTagEnd(code, tagStart) {
  let quote = null;
  for (let i = tagStart + 1; i < code.length; i++) {
    const ch = code[i];
    if (quote) {
      if (ch === "\\" && i + 1 < code.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ">") return i + 1;
  }
  return code.length;
}

function createHtmlOpenTagEndScanner(code) {
  let lastGt = -2;
  let scanCalls = 0;
  let scannedChars = 0;
  let memo0 = null;
  let memoQ1 = null;
  let memoQ2 = null;

  return (tagStart) => {
    if (tagStart + 1 >= code.length) return code.length;
    if (lastGt === -2) lastGt = code.lastIndexOf(">");
    if (lastGt < tagStart + 1) return code.length;
    if (memo0 && memo0[tagStart + 1] !== 0) {
      return memo0[tagStart + 1] - 1;
    }
    if (scanCalls >= 1 && scannedChars > 256) {
      if (!memo0) {
        const len = code.length + 1;
        memo0 = new Int32Array(len);
        memoQ1 = new Int32Array(len);
        memoQ2 = new Int32Array(len);
      }
      const pathPos = [];
      const pathQ = [];
      let q = 0;
      let i = tagStart + 1;
      let res = code.length;
      while (i < code.length) {
        const curMemo = q === 0 ? memo0 : q === 1 ? memoQ1 : memoQ2;
        if (curMemo[i] !== 0) {
          res = curMemo[i] - 1;
          break;
        }
        pathPos.push(i);
        pathQ.push(q);
        const ch = code[i];
        if (q !== 0) {
          if (ch === "\\" && i + 1 < code.length) {
            i += 2;
            continue;
          }
          if ((q === 1 && ch === '"') || (q === 2 && ch === "'")) {
            q = 0;
          }
          i++;
          continue;
        }
        if (ch === '"') {
          q = 1;
          i++;
          continue;
        }
        if (ch === "'") {
          q = 2;
          i++;
          continue;
        }
        if (ch === ">") {
          res = i + 1;
          break;
        }
        i++;
      }
      const encoded = res + 1;
      for (let k = 0; k < pathPos.length; k++) {
        const pq = pathQ[k];
        const m = pq === 0 ? memo0 : pq === 1 ? memoQ1 : memoQ2;
        m[pathPos[k]] = encoded;
      }
      scanCalls++;
      return res;
    }
    scanCalls++;
    const res = findHtmlOpenTagEnd(code, tagStart);
    scannedChars += res - tagStart;
    return res;
  };
}

function findScriptCloseOutsideQuotes(code, startIdx = 0, initLexState = null) {
  const st = initLexState ? cloneJsLexState(initLexState) : createJsLexState();
  if (initLexState) resetJsLexLineOffsets(st);
  for (let i = startIdx; i < code.length; i++) {
    const consumed = stepJsStringOrTpl(code, i, st, startIdx, code.length, false);
    if (consumed !== -1) {
      i = consumed;
      continue;
    }
    if (code[i] === "<" && code[i + 1] === "/") {
      SCRIPT_TAG_CLOSE_Y.lastIndex = i;
      const m = SCRIPT_TAG_CLOSE_Y.exec(code);
      if (m) return { index: m.index, length: m[0].length };
    }
  }
  return null;
}

function scanMarkupStyleAndScriptTags(code, fileMeta, state, initScriptLex = null) {
  if (!fileMeta.isMarkupFile) {
    return {
      inStyleTagForEval: state.inStyleTag,
      closedStyleTagOnLine: false,
      closedPendingStyleOpenTag: false,
      styleTagCssSlices: [code],
      styleMaskedCode: code,
      styleRanges: [],
      scriptRanges: [],
      jsScanMinStart: 0,
    };
  }
  const styleRanges = [];
  const scriptRanges = [];
  const styleTagCssSlices = [];
  let closedStyleTagOnLine = false;
  let closedPendingStyleOpenTag = false;
  let curStyle = Boolean(state.inStyleTag);
  let curScript = Boolean(state.inScriptTag);
  let inTag = Boolean(state.inOpenTag);
  let openTagKind = state.openTagKind || null;
  let openTagIsJsxStyle = Boolean(state.openTagIsJsxStyle);
  let openTagLastNonWs = state.openTagLastNonWs || "";
  let attrQuote = state.attrQuote || null;
  let exprDepth = Number(state.exprDepth || 0);
  let exprLex = exprDepth > 0 && state.exprLex ? cloneJsLexState(state.exprLex) : null;
  let exprMinStart = 0;
  let startedStyleFromPending = inTag && openTagKind === "style";
  const isExprBraceLang = Boolean(
    fileMeta.isAstroFile || fileMeta.isSvelteFile || (fileMeta.path && /\.(?:astro|svelte)$/i.test(fileMeta.path))
  );
  let pos = 0;

  while (pos < code.length) {
    if (curStyle) {
      const closeM = findStyleCloseOutsideQuotes(code, pos);
      if (!closeM) {
        styleTagCssSlices.push(code.slice(pos));
        styleRanges.push([pos, code.length]);
        pos = code.length;
      } else {
        styleTagCssSlices.push(code.slice(pos, closeM.index));
        const cEnd = closeM.index + closeM.length;
        styleRanges.push([pos, cEnd]);
        closedStyleTagOnLine = true;
        curStyle = false;
        pos = cEnd;
      }
      continue;
    }
    if (curScript) {
      const closeS = findScriptCloseOutsideQuotes(code, pos, pos === 0 && state.inScriptTag ? initScriptLex : null);
      if (!closeS) {
        if (code.length > pos) scriptRanges.push([pos, code.length]);
        pos = code.length;
      } else {
        if (closeS.index > pos) scriptRanges.push([pos, closeS.index]);
        curScript = false;
        pos = closeS.index + closeS.length;
      }
      continue;
    }
    if (fileMeta.isJsLikeFile) {
      pos = code.length;
      continue;
    }
    let openTagStartOnLine = pos;
    let switched = false;
    for (let i = pos; i < code.length; i++) {
      if (exprDepth > 0) {
        if (!exprLex) exprLex = createJsLexState();
        const consumed = stepJsStringOrTpl(code, i, exprLex, exprMinStart, code.length, isExprBraceLang);
        if (consumed !== -1) {
          i = consumed;
          continue;
        }
        const ch = code[i];
        if (ch === "{") {
          exprDepth++;
        } else if (ch === "}") {
          exprDepth--;
          if (exprDepth === 0) exprLex = null;
        }
        continue;
      }
      const ch = code[i];
      if (attrQuote) {
        if (ch === "\\" && i + 1 < code.length) {
          i++;
          continue;
        }
        if (ch === attrQuote) attrQuote = null;
        continue;
      }
      if (inTag) {
        if (ch === '"' || ch === "'") {
          attrQuote = ch;
          openTagLastNonWs = ch;
          continue;
        }
        if (ch === "{") {
          exprDepth = 1;
          exprLex = createJsLexState();
          exprLex.lastSig = "{";
          exprMinStart = i + 1;
          openTagLastNonWs = "{";
          continue;
        }
        if (ch === ">") {
          const isSelfClosing = i > openTagStartOnLine && code[i - 1] === "/";
          const kind = openTagKind;
          const wasJsxStyle = openTagIsJsxStyle;
          inTag = false;
          openTagKind = null;
          openTagIsJsxStyle = false;
          openTagLastNonWs = "";
          if (kind === "style") {
            if (!wasJsxStyle && !isSelfClosing) {
              if (startedStyleFromPending) closedPendingStyleOpenTag = true;
              startedStyleFromPending = false;
              styleRanges.push([openTagStartOnLine, i + 1]);
              curStyle = true;
              curScript = false;
              pos = i + 1;
              switched = true;
              break;
            }
            startedStyleFromPending = false;
          } else if (kind === "script") {
            if (!isSelfClosing) {
              curScript = true;
              curStyle = false;
              pos = i + 1;
              switched = true;
              break;
            }
          }
          continue;
        }
        if (openTagKind === "style" && !openTagIsJsxStyle && !/\s/.test(ch) && ch !== "/") {
          if (
            (i === 0 || /\s/.test(code[i - 1])) &&
            openTagLastNonWs !== "=" &&
            /^jsx(?=$|[\s/>])/i.test(code.slice(i, i + 4))
          ) {
            openTagIsJsxStyle = true;
          }
        }
        if (!/\s/.test(ch)) openTagLastNonWs = ch;
        continue;
      }
      if (ch === "{") {
        if (fileMeta.isVueFile && code[i + 1] === "{") {
          exprDepth = 2;
          exprLex = createJsLexState();
          exprLex.lastSig = "{";
          exprMinStart = i + 2;
          i++;
          continue;
        }
        if (isExprBraceLang) {
          exprDepth = 1;
          exprLex = createJsLexState();
          exprLex.lastSig = "{";
          exprMinStart = i + 1;
          continue;
        }
      }
      if (ch === "<") {
        STYLE_TAG_OPEN_Y.lastIndex = i;
        const sm = STYLE_TAG_OPEN_Y.exec(code);
        if (sm) {
          openTagStartOnLine = i;
          inTag = true;
          openTagKind = "style";
          openTagIsJsxStyle = false;
          openTagLastNonWs = "";
          startedStyleFromPending = false;
          i += sm[0].length - 1;
          continue;
        }
        SCRIPT_TAG_OPEN_Y.lastIndex = i;
        const scm = SCRIPT_TAG_OPEN_Y.exec(code);
        if (scm) {
          openTagStartOnLine = i;
          inTag = true;
          openTagKind = "script";
          openTagIsJsxStyle = false;
          openTagLastNonWs = "";
          startedStyleFromPending = false;
          i += scm[0].length - 1;
          continue;
        }
        if (i + 1 < code.length && /[A-Za-z!/]/.test(code[i + 1])) {
          openTagStartOnLine = i;
          inTag = true;
          openTagKind = null;
          openTagIsJsxStyle = false;
          openTagLastNonWs = "";
        }
      }
    }
    if (!switched) pos = code.length;
  }

  state.inStyleTag = curStyle;
  state.inScriptTag = curScript;
  state.inOpenTag = !curStyle && !curScript && inTag;
  state.openTagKind = state.inOpenTag ? openTagKind : null;
  state.openTagIsJsxStyle = state.inOpenTag ? openTagIsJsxStyle : false;
  state.openTagLastNonWs = state.inOpenTag ? openTagLastNonWs : "";
  state.attrQuote = state.inOpenTag && exprDepth === 0 ? attrQuote : null;
  state.exprDepth = !curStyle && !curScript ? exprDepth : 0;
  if (state.exprDepth > 0 && exprLex) {
    if (!code.trimEnd().endsWith("\\")) exprLex.quote = null;
    state.exprLex = exprLex;
  } else {
    state.exprLex = null;
  }

  let styleMaskedCode = code;
  if (styleRanges.length > 0) {
    let masked = "";
    let last = 0;
    for (const [s, e] of styleRanges) {
      if (s > last) masked += code.slice(last, s);
      masked += " ".repeat(e - s);
      last = e;
    }
    if (last < code.length) masked += code.slice(last);
    styleMaskedCode = masked;
  }

  const inStyleTagForEval = curStyle && styleMaskedCode.trim().length === 0;
  let jsScanMinStart = 0;
  if (styleRanges.length > 0 && code.slice(0, styleRanges[0][0]).trim().length === 0) {
    jsScanMinStart = styleRanges[0][1];
  }

  return {
    inStyleTagForEval,
    closedStyleTagOnLine,
    closedPendingStyleOpenTag,
    styleTagCssSlices,
    styleMaskedCode,
    styleRanges,
    scriptRanges,
    jsScanMinStart,
  };
}

function detectAstroInitialFrontmatter(streamLines) {
  if (!streamLines || streamLines.length === 0 || streamLines[0].line <= 1) return false;
  const dashIdxs = [];
  for (let si = 0; si < streamLines.length; si++) {
    if (/^\s*---\s*$/.test(streamLines[si].text)) dashIdxs.push(si);
  }
  if (dashIdxs.length !== 1 || dashIdxs[0] <= 0) return false;
  for (let si = 0; si < dashIdxs[0]; si++) {
    if (/^\s*<(?:[A-Za-z!]|\/)/.test(streamLines[si].text)) return false;
  }
  return true;
}

function scanOpenExprAttrMaskInPlace(code, startIdx, mask, st, minStart = startIdx, limit = code.length) {
  resetJsLexLineOffsets(st);
  const end = Math.min(code.length, limit);
  for (let qi = startIdx; qi < end; qi++) {
    const wasInStrOrTpl =
      Boolean(st.quote) || (!st.tplStack.isEmpty() && st.tplStack.top().type === "tpl");
    const consumed = stepJsStringOrTpl(code, qi, st, minStart, end, true);
    if (consumed !== -1) {
      const nowInStrOrTpl =
        Boolean(st.quote) || (!st.tplStack.isEmpty() && st.tplStack.top().type === "tpl");
      const isRegex = !wasInStrOrTpl && !nowInStrOrTpl && code[qi] === "/";
      if (wasInStrOrTpl || nowInStrOrTpl || isRegex) {
        mask.fill(1, qi, consumed + 1);
      }
      qi = consumed;
      continue;
    }
    if (code[qi] === "{") {
      st.braceDepth++;
    } else if (code[qi] === "}") {
      st.braceDepth--;
      if (st.braceDepth <= 0 && !st.quote && st.tplStack.isEmpty()) {
        return qi;
      }
    }
  }
  return -1;
}

function scanOpenExprAttrMask(code, startIdx, mask, initLexState, initialBraceDepth) {
  const st = { ...(cloneJsLexState(initLexState) || createJsLexState()), braceDepth: initialBraceDepth };
  return scanOpenExprAttrMaskInPlace(code, startIdx, mask, st, startIdx, code.length);
}

function computeOpenJsxAttrMask(code, jsxTagState) {
  if (jsxTagState.quote && !jsxTagState.braceDepth && jsxTagState.tplStack.isEmpty()) {
    const qClose = findClosingAttrQuote(code, 0, jsxTagState.quote);
    if (qClose === -1) return new Uint8Array(code.length).fill(1);
    const mask = computeJsNonCodeMask(code, qClose + 1);
    mask.fill(1, 0, qClose + 1);
    return mask;
  }
  const mask = new Uint8Array(code.length);
  const exprClosedAt = scanOpenExprAttrMask(code, 0, mask, jsxTagState, jsxTagState.braceDepth);
  if (exprClosedAt !== -1 && exprClosedAt + 1 < code.length) {
    const tailMask = computeJsNonCodeMask(code, exprClosedAt + 1);
    mask.set(tailMask.subarray(exprClosedAt + 1), exprClosedAt + 1);
  }
  return mask;
}

function computeOpenMarkupTagMask(code, jsxTagState, scriptRanges = null, fileMeta = null, markupExprState = null) {
  const n = code.length;
  const mask = new Uint8Array(n);
  const isVue = Boolean(fileMeta?.isVueFile || (fileMeta?.path && /\.vue$/i.test(fileMeta.path)));
  const isExprBraceLang = Boolean(
    fileMeta?.isAstroFile || fileMeta?.isSvelteFile || (fileMeta?.path && /\.(?:astro|svelte)$/i.test(fileMeta.path))
  );
  const exprSt =
    (isVue || isExprBraceLang) && markupExprState
      ? { ...cloneJsLexState(markupExprState), braceDepth: Number(markupExprState.braceDepth || 0), exprMinStart: 0 }
      : null;
  if (n === 0) return { mask, nextMarkupExprState: exprSt };
  let i = 0;
  let inTag = false;
  const scRanges = Array.isArray(scriptRanges) ? scriptRanges : [];
  let srIdx = 0;

  if (jsxTagState.inOpenTag) {
    if (jsxTagState.quote && !jsxTagState.braceDepth && jsxTagState.tplStack.isEmpty()) {
      const qClose = findClosingAttrQuote(code, 0, jsxTagState.quote);
      if (qClose === -1) return { mask: mask.fill(1), nextMarkupExprState: exprSt };
      mask.fill(1, 0, qClose + 1);
      i = qClose + 1;
      inTag = true;
    } else if (jsxTagState.braceDepth > 0 || !jsxTagState.tplStack.isEmpty()) {
      const exprClosedAt = scanOpenExprAttrMask(code, 0, mask, jsxTagState, jsxTagState.braceDepth);
      if (exprClosedAt === -1) return { mask, nextMarkupExprState: exprSt };
      i = exprClosedAt + 1;
      inTag = true;
    } else {
      inTag = true;
    }
  }

  while (i < n) {
    while (srIdx < scRanges.length && scRanges[srIdx][1] <= i) srIdx++;
    if (srIdx < scRanges.length && i >= scRanges[srIdx][0] && i < scRanges[srIdx][1]) {
      i = scRanges[srIdx][1];
      inTag = false;
      continue;
    }
    if (!inTag && exprSt && exprSt.braceDepth > 0) {
      const scanLimit = srIdx < scRanges.length ? scRanges[srIdx][0] : n;
      const exprClosedAt = scanOpenExprAttrMaskInPlace(code, i, mask, exprSt, exprSt.exprMinStart, scanLimit);
      if (exprClosedAt === -1) {
        i = scanLimit;
        continue;
      }
      i = exprClosedAt + 1;
      continue;
    }
    const ch = code[i];
    if (!inTag) {
      if (ch === "<" && i + 1 < n && /[A-Za-z]/.test(code[i + 1]) && (i === 0 || /[\s(=:?,\[{!>&|]/.test(code[i - 1]))) {
        inTag = true;
        i++;
        continue;
      }
      if (ch === "{") {
        if (isVue && code[i + 1] === "{") {
          const scanLimit = srIdx < scRanges.length ? scRanges[srIdx][0] : n;
          if (exprSt) {
            exprSt.braceDepth = 2;
            exprSt.quote = null;
            exprSt.tplStack = new CowStack();
            exprSt.pStack = new CowStack();
            exprSt.lastSig = "{";
            resetJsLexIdent(exprSt);
            exprSt.exprMinStart = i + 2;
            const exprClosedAt = scanOpenExprAttrMaskInPlace(code, i + 2, mask, exprSt, i + 2, scanLimit);
            i = exprClosedAt !== -1 ? exprClosedAt + 1 : scanLimit;
          } else {
            const exprInit = createJsLexState();
            exprInit.lastSig = "{";
            const exprClosedAt = scanOpenExprAttrMask(code, i + 2, mask, exprInit, 2);
            i = exprClosedAt !== -1 ? exprClosedAt + 1 : n;
          }
          continue;
        }
        if (isExprBraceLang) {
          const scanLimit = srIdx < scRanges.length ? scRanges[srIdx][0] : n;
          if (exprSt) {
            exprSt.braceDepth = 1;
            exprSt.quote = null;
            exprSt.tplStack = new CowStack();
            exprSt.pStack = new CowStack();
            exprSt.lastSig = "{";
            resetJsLexIdent(exprSt);
            exprSt.exprMinStart = i + 1;
            const exprClosedAt = scanOpenExprAttrMaskInPlace(code, i + 1, mask, exprSt, i + 1, scanLimit);
            i = exprClosedAt !== -1 ? exprClosedAt + 1 : scanLimit;
          } else {
            const exprInit = createJsLexState();
            exprInit.lastSig = "{";
            const exprClosedAt = scanOpenExprAttrMask(code, i + 1, mask, exprInit, 1);
            i = exprClosedAt !== -1 ? exprClosedAt + 1 : n;
          }
          continue;
        }
      }
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const qClose = findClosingAttrQuote(code, i + 1, ch);
      const end = qClose !== -1 ? qClose + 1 : n;
      mask.fill(1, i, end);
      i = end;
      continue;
    }
    if (ch === "{") {
      const exprInit = createJsLexState();
      exprInit.lastSig = "{";
      const exprClosedAt = scanOpenExprAttrMask(code, i + 1, mask, exprInit, 1);
      i = exprClosedAt !== -1 ? exprClosedAt + 1 : n;
      continue;
    }
    if (ch === ">") {
      inTag = false;
    }
    i++;
  }
  return { mask, nextMarkupExprState: exprSt };
}

function isHunkHeaderInStyleTag(hunkContext) {
  if (!hunkContext || !/style/i.test(hunkContext)) return false;
  const stripped = stripLineComments(
    hunkContext,
    { inBlockComment: false, inMarkupComment: false, markupCommentKind: null },
    false,
    false,
    null,
    true,
    { allowInlineStyleTags: true }
  );
  const mask = computeJsNonCodeMask(stripped);
  const getHtmlOpenTagEnd = createHtmlOpenTagEndScanner(stripped);
  let lastOpen = -1;
  for (const m of stripped.matchAll(/<style\b/gi)) {
    if (mask[m.index]) continue;
    const tagEnd = getHtmlOpenTagEnd(m.index);
    const header = stripped.slice(m.index, tagEnd);
    if (/^<style\s+jsx\b/i.test(header) || /\/>\s*$/.test(header)) continue;
    lastOpen = m.index;
  }
  let lastClose = -1;
  for (const m of stripped.matchAll(/<\/style\s*>/gi)) {
    if (mask[m.index]) continue;
    lastClose = m.index;
  }
  return lastOpen !== -1 && lastOpen > lastClose;
}

function analyzeStream(streamLines, fileMeta, hunkContext) {
  const commentState = {
    inBlockComment: false,
    inMarkupComment: false,
    markupCommentKind: null,
    pendingOpenTag: null,
    pendingTagIsJsx: false,
    pendingTagLastNonWs: "",
    pendingTagBraceDepth: 0,
  };
  const tagBoundaryState = {
    inStyleTag:
      fileMeta.isStylesheet ||
      (fileMeta.isMarkupFile && !fileMeta.isJsLikeFile && isHunkHeaderInStyleTag(hunkContext)),
    inScriptTag: false,
    inOpenTag: false,
    openTagKind: null,
    openTagIsJsxStyle: false,
    openTagLastNonWs: "",
    attrQuote: null,
    exprDepth: 0,
    exprLex: null,
  };
  let inStyleTag = tagBoundaryState.inStyleTag;
  let inScriptTag = tagBoundaryState.inScriptTag;
  let inAstroFrontmatter = fileMeta.isAstroFile ? detectAstroInitialFrontmatter(streamLines) : false;
  let astroFrontmatterDone = false;
  let astroFrontmatterLex = createJsLexState();
  let jsTplLex = createJsLexState();
  let scriptTplLex = createJsLexState();
  let markupExprState = { braceDepth: 0, ...createJsLexState(), exprMinStart: 0 };
  let inDesignMdCssFence = false;
  let inInlineStyleObjDepth = 0;
  let inStyleCallObjDepth = 0;
  const inlineStyleObjLex = createJsLexState();
  const styleCallObjLex = createJsLexState();
  const styleObjTrack = createStyleObjKeyTracker();
  let inStyledTemplate = false;
  const styledTplStack = new CowStack();
  let pendingStyleGeneric = null;
  let pendingStyleCallParen = null;
  let pendingInlineStyleCallback = null;
  let pendingVueStyleAttr = null;
  let pendingVueClassAttr = null;
  const jsxTagState = { inOpenTag: false, braceDepth: 0, ...createJsLexState(), quoteAttrName: null, exprMinStart: 0 };
  const classAttrState = { depth: 0, ...createJsLexState(), delimStack: new CowStack() };

  const hunkHeaderStyleCall = hasStyleCallHeader(hunkContext, fileMeta.isVanillaExtractFile);
  const isTsNonJsx = Boolean(fileMeta.isJsLikeFile && !fileMeta.isMarkupFile && /\.[cm]?ts$/i.test(fileMeta.path));

  const lineEvents = [];

  for (const item of streamLines) {
    const raw = item.text;
    const isChanged = item.kind === "+" || item.kind === "-";

    if (fileMeta.isDesignMd) {
      const trimmed = raw.trim();
      if (/^```(?:css|scss|sass|less)\b/i.test(trimmed)) {
        inDesignMdCssFence = true;
        continue;
      }
      if (inDesignMdCssFence && /^```/.test(trimmed)) {
        inDesignMdCssFence = false;
        continue;
      }
      if (isChanged && (inDesignMdCssFence || trimmed)) {
        const tokenRefs = findTokenRefsOnLine(raw, fileMeta);
        const cssDecls = inDesignMdCssFence ? extractCssDeclsFromCssText(raw, false) : [];
        if (tokenRefs.length > 0 || cssDecls.length > 0) {
          lineEvents.push({
            kind: item.kind,
            line: item.line,
            rawTrimmed: trimmed,
            cssDecls,
            tokenRefs,
            hasStructuralOrTw: false,
            interactionTw: [],
            interactionAttrs: [],
          });
        }
      }
      continue;
    }

    if (fileMeta.isTokenJson) {
      if (isChanged) {
        const tokenRefs = findTokenRefsOnLine(raw, fileMeta);
        if (tokenRefs.length === 0) {
          const valMatch = /(?:^|[{,\s])"(\$?value)"\s*:/.exec(raw);
          if (valMatch) tokenRefs.push(valMatch[1]);
        }
        if (tokenRefs.length > 0) {
          lineEvents.push({
            kind: item.kind,
            line: item.line,
            rawTrimmed: raw.trim(),
            cssDecls: [],
            tokenRefs,
            hasStructuralOrTw: false,
            interactionTw: [],
            interactionAttrs: [],
          });
        }
      }
      continue;
    }

    if (
      fileMeta.isAstroFile &&
      !inAstroFrontmatter &&
      !astroFrontmatterDone &&
      !commentState.inBlockComment &&
      !commentState.inMarkupComment &&
      /^\s*---\s*$/.test(raw)
    ) {
      inAstroFrontmatter = true;
      continue;
    }

    const isCssCommentMode = fileMeta.isStylesheet || (!inAstroFrontmatter && inStyleTag) || inStyledTemplate;
    const initTplFrames = inAstroFrontmatter
      ? astroFrontmatterLex.tplStack
      : inStyledTemplate
      ? styledTplStack.sliceFrom1()
      : fileMeta.isJsLikeFile && !jsTplLex.tplStack.isEmpty()
      ? jsTplLex.tplStack
      : inScriptTag && !scriptTplLex.tplStack.isEmpty()
      ? scriptTplLex.tplStack
      : !inAstroFrontmatter && !inStyleTag && !inScriptTag && fileMeta.isMarkupFile && !fileMeta.isJsLikeFile
      ? (jsxTagState.inOpenTag && !jsxTagState.tplStack.isEmpty()
          ? jsxTagState.tplStack
          : markupExprState.braceDepth > 0 && !markupExprState.tplStack.isEmpty()
          ? markupExprState.tplStack
          : null)
      : null;
    const initCssQuote = inStyledTemplate && styledTplStack.length === 1 ? (styledTplStack.top()?.cssQuote ?? null) : null;
    const initAttrQuote =
      !inAstroFrontmatter &&
      !inStyleTag &&
      !inScriptTag &&
      !inStyledTemplate &&
      !fileMeta.isStylesheet &&
      jsxTagState.inOpenTag &&
      jsxTagState.quote &&
      jsxTagState.braceDepth === 0 &&
      jsxTagState.tplStack.isEmpty()
        ? jsxTagState.quote
        : null;
    const code = stripLineComments(raw, commentState, isCssCommentMode, inStyledTemplate, initTplFrames, true, {
      initialCssQuote: initCssQuote,
      initialAttrQuote: initAttrQuote,
      allowStyleTagClose: !inAstroFrontmatter && inStyleTag && !fileMeta.isStylesheet && !inStyledTemplate,
      allowInlineStyleTags:
        !inAstroFrontmatter && fileMeta.isMarkupFile && !fileMeta.isJsLikeFile && !fileMeta.isStylesheet && !inStyledTemplate,
      inScriptTag,
    });
    if (
      inAstroFrontmatter &&
      !commentState.inBlockComment &&
      !astroFrontmatterLex.quote &&
      astroFrontmatterLex.tplStack.isEmpty() &&
      /^\s*---\s*$/.test(code)
    ) {
      inAstroFrontmatter = false;
      astroFrontmatterDone = true;
      astroFrontmatterLex = createJsLexState();
      Object.assign(styleObjTrack, createStyleObjKeyTracker());
      continue;
    }
    const isLineTsNonJsx = isTsNonJsx || inAstroFrontmatter;
    const scanAngles = createAngleScanner(code);
    let lazyLineParens = null;
    const scanParens = (idx) => (lazyLineParens ??= createDelimScanner(code, "(", ")"))(idx);

    // Styled template exit point (needed before computing JS non-code masks when a multi-line template closes mid-line)
    let openTplCssSlice = "";
    let openTplClosedAt = -1;
    if (inStyledTemplate) {
      const activeRes = sliceActiveStyledCssOnLine(code, styledTplStack);
      openTplCssSlice = activeRes.cssSlice;
      openTplClosedAt = activeRes.closedAt;
    }
    let jsScanStart = inStyledTemplate ? (openTplClosedAt !== -1 ? openTplClosedAt + 1 : code.length) : 0;

    // Track Vue/Svelte/HTML <style> & <script> boundaries (quote-aware, supports same-line <style>...</style>)
    const wasInScriptTag = inScriptTag;
    let tagBoundary;
    if (inAstroFrontmatter) {
      tagBoundary = {
        inStyleTagForEval: false,
        closedStyleTagOnLine: false,
        closedPendingStyleOpenTag: false,
        styleTagCssSlices: [code],
        styleMaskedCode: code,
        styleRanges: [],
        scriptRanges: [],
        jsScanMinStart: 0,
      };
    } else {
      tagBoundary = scanMarkupStyleAndScriptTags(
        code,
        fileMeta,
        tagBoundaryState,
        wasInScriptTag && !scriptTplLex.tplStack.isEmpty() ? scriptTplLex : null
      );
      inStyleTag = tagBoundaryState.inStyleTag;
      inScriptTag = tagBoundaryState.inScriptTag;
      if (tagBoundary.closedPendingStyleOpenTag) {
        Object.assign(jsxTagState, {
          inOpenTag: false,
          braceDepth: 0,
          ...createJsLexState(),
          quoteAttrName: null,
          exprMinStart: 0,
        });
      }
    }
    const inStyleTagForEval = tagBoundary.inStyleTagForEval;
    const closedStyleTagOnLine = tagBoundary.closedStyleTagOnLine;
    const styleTagCssSlices = tagBoundary.styleTagCssSlices;
    const styleTagCssSlice = styleTagCssSlices.join("\n");
    const markupCodeForCheck = tagBoundary.styleMaskedCode;
    jsScanStart = Math.max(jsScanStart, tagBoundary.jsScanMinStart);

    let resolvedStyleCallOpenIdx = -1;
    let resolvedStyledTplStartIdx = -1;
    let detectGenericFromIdx = 0;
    if (pendingStyleGeneric) {
      let genOutcome = null;
      if (pendingStyleGeneric.phase === "postAngles") {
        genOutcome = advancePostStyleGenericOnLine(code, pendingStyleGeneric, 0, fileMeta.isVanillaExtractFile, scanAngles);
        detectGenericFromIdx = genOutcome.status === "aborted" ? genOutcome.idx : code.length;
      } else {
        const genRes = advanceStyleGenericOnLine(code, pendingStyleGeneric, 0, fileMeta.isVanillaExtractFile, false);
        if (genRes.status === "closed") {
          genOutcome = advancePostStyleGenericOnLine(code, pendingStyleGeneric, genRes.idx + 1, fileMeta.isVanillaExtractFile, scanAngles);
          detectGenericFromIdx = genOutcome.status === "aborted" ? genOutcome.idx : genRes.idx + 1;
        } else if (genRes.status === "aborted") {
          pendingStyleGeneric = null;
          detectGenericFromIdx = genRes.idx;
        }
      }
      if (genOutcome) {
        if (genOutcome.status === "tpl") {
          resolvedStyledTplStartIdx = genOutcome.btIdx;
          pendingStyleGeneric = null;
        } else if (genOutcome.status === "call") {
          resolvedStyleCallOpenIdx = genOutcome.parenIdx;
          pendingStyleGeneric = null;
        } else if (genOutcome.status === "aborted") {
          pendingStyleGeneric = null;
        } else if (genOutcome.status === "pending") {
          pendingStyleGeneric.phase = "postAngles";
        }
      }
    }

    // Single-pass JS non-code mask & styled template literal detection
    let tplSearchMask = new Uint8Array(code.length);
    let newTemplates = [];
    let hasUnclosedJsQuote = false;
    let nextAstroFrontmatterLex = astroFrontmatterLex;
    let nextJsTplLex = jsTplLex;
    let nextScriptTplLex = wasInScriptTag ? scriptTplLex : createJsLexState();
    const hasFullLineScript =
      !fileMeta.isJsLikeFile &&
      tagBoundary.scriptRanges.length === 1 &&
      tagBoundary.scriptRanges[0][0] === 0 &&
      tagBoundary.scriptRanges[0][1] === code.length;
    let pendingGenericMinStart = detectGenericFromIdx;
    let skipPendingGenericForAttrQuote = false;
    if (inAstroFrontmatter) {
      const fmMaskRes = computeJsNonCodeMaskWithState(code, astroFrontmatterLex, 0, false);
      tplSearchMask = fmMaskRes.mask;
      nextAstroFrontmatterLex = fmMaskRes.endState;
    } else if (jsScanStart < code.length) {
      const scanStart = Math.min(jsScanStart, resolvedStyledTplStartIdx !== -1 ? resolvedStyledTplStartIdx : jsScanStart);
      if (
        fileMeta.isJsLikeFile &&
        jsxTagState.inOpenTag &&
        jsxTagState.quote &&
        !jsxTagState.braceDepth &&
        jsxTagState.tplStack.isEmpty()
      ) {
        const qClose = findClosingAttrQuote(code, scanStart, jsxTagState.quote);
        if (qClose === -1) {
          tplSearchMask.fill(1, scanStart);
          nextJsTplLex = createJsLexState();
          skipPendingGenericForAttrQuote = true;
        } else {
          const tailStart = qClose + 1;
          pendingGenericMinStart = Math.max(pendingGenericMinStart, tailStart);
          if (tailStart < code.length) {
            const effBt = resolvedStyledTplStartIdx >= tailStart ? resolvedStyledTplStartIdx : -1;
            const tailInitLex = createJsLexState();
            tailInitLex.lastSig = jsxTagState.quote;
            const scanned = scanLineJsMaskAndStyledTemplates(
              code,
              tailStart,
              scanAngles,
              effBt,
              tailInitLex,
              true
            );
            tplSearchMask = scanned.mask;
            newTemplates = scanned.templates;
            hasUnclosedJsQuote = scanned.hasUnclosedQuote;
            nextJsTplLex = scanned.endState;
          } else {
            nextJsTplLex = createJsLexState();
          }
          tplSearchMask.fill(1, scanStart, tailStart);
        }
      } else {
        let initScanLex = null;
        if (fileMeta.isJsLikeFile) {
          if (jsxTagState.inOpenTag && !inStyledTemplate && (jsxTagState.braceDepth > 0 || !jsxTagState.tplStack.isEmpty())) {
            initScanLex = !jsTplLex.tplStack.isEmpty() ? cloneJsLexState(jsTplLex) : createJsLexState();
            if (jsxTagState.quote) initScanLex.quote = jsxTagState.quote;
            if (initScanLex.tplStack.isEmpty() && !jsxTagState.tplStack.isEmpty()) {
              initScanLex.tplStack = toCowStack(jsxTagState.tplStack);
            }
          } else if (!jsTplLex.tplStack.isEmpty()) {
            initScanLex = jsTplLex;
          }
        } else if (hasFullLineScript && wasInScriptTag && !scriptTplLex.tplStack.isEmpty()) {
          initScanLex = scriptTplLex;
        }
        const scanned = scanLineJsMaskAndStyledTemplates(
          code,
          scanStart,
          scanAngles,
          resolvedStyledTplStartIdx,
          initScanLex,
          !hasFullLineScript
        );
        tplSearchMask = scanned.mask;
        newTemplates = scanned.templates;
        hasUnclosedJsQuote = scanned.hasUnclosedQuote;
        if (fileMeta.isJsLikeFile) nextJsTplLex = scanned.endState;
        else if (hasFullLineScript) nextScriptTplLex = scanned.endState;
      }
    }
    for (const [srStart, srEnd] of tagBoundary.styleRanges) {
      tplSearchMask.fill(1, srStart, srEnd);
    }
    const newTplSlices = [];
    let lastNewTplClosed = true;
    let lastNewTplBtIdx = -1;
    let lastTplCommentState = null;
    for (const info of newTemplates) {
      const cState = { inBlockComment: false, inMarkupComment: false, markupCommentKind: null };
      newTplSlices.push(stripLineComments(info.text, cState, true, true));
      lastNewTplClosed = info.closed;
      lastNewTplBtIdx = info.btStart;
      lastTplCommentState = cState;
    }
    const opensStyledTpl = newTplSlices.length > 0;

    let markupNonCodeMask = null;
    let nextMarkupExprState = null;
    if (inAstroFrontmatter) {
      markupNonCodeMask = tplSearchMask;
    } else if (fileMeta.isJsLikeFile) {
      if (
        jsxTagState.inOpenTag &&
        ((jsxTagState.quote && !jsxTagState.braceDepth && jsxTagState.tplStack.isEmpty()) ||
          jsxTagState.braceDepth > 0 ||
          !jsxTagState.tplStack.isEmpty())
      ) {
        markupNonCodeMask = computeOpenJsxAttrMask(code, jsxTagState);
      } else {
        markupNonCodeMask = tplSearchMask;
      }
    } else if (hasFullLineScript) {
      markupNonCodeMask = tplSearchMask;
    } else {
      if (fileMeta.isMarkupFile && !fileMeta.isStylesheet && !inStyleTagForEval) {
        const mkRes = computeOpenMarkupTagMask(
          markupCodeForCheck,
          jsxTagState,
          tagBoundary.scriptRanges,
          fileMeta,
          markupExprState
        );
        markupNonCodeMask = mkRes.mask;
        nextMarkupExprState = mkRes.nextMarkupExprState;
      }
      if (tagBoundary.scriptRanges.length > 0) {
        if (!markupNonCodeMask) markupNonCodeMask = new Uint8Array(code.length);
        for (let sri = 0; sri < tagBoundary.scriptRanges.length; sri++) {
          const [srStart, srEnd] = tagBoundary.scriptRanges[sri];
          const initLex =
            sri === 0 && srStart === 0 && wasInScriptTag && !scriptTplLex.tplStack.isEmpty()
              ? scriptTplLex
              : null;
          const subRes = computeJsNonCodeMaskWithState(code.slice(srStart, srEnd), initLex, 0, false);
          nextScriptTplLex = subRes.endState;
          markupNonCodeMask.set(subRes.mask, srStart);
          tplSearchMask.set(subRes.mask, srStart);
        }
      }
    }
    const evalNonCodeMask = markupNonCodeMask || tplSearchMask;

    // Track explicit JS/Vue inline style & style-call contexts on current line
    const extraDirectSpans = [];
    let resolvedInlineUnclosedBraceIdx = -1;
    let resolvedInlineClosedAt = -1;
    if (pendingInlineStyleCallback) {
      const cbRes = consumePendingStyleCallbacksOnLine(code, pendingInlineStyleCallback, extraDirectSpans, 0);
      resolvedInlineUnclosedBraceIdx = cbRes.unclosedBraceIdx;
      resolvedInlineClosedAt = cbRes.closedAt;
      if (cbRes.closedAt !== -1) pendingInlineStyleCallback = null;
    }

    let vueInlineScanFrom = 0;
    let vueAttrWasOpen = false;
    let vueAttrEndDepth = 0;
    let vueAttrHadObj = false;
    if (pendingVueStyleAttr) {
      vueAttrWasOpen = true;
      const vAdv = advanceVueStyleAttrOnLine(code, pendingVueStyleAttr, 0);
      if (vAdv.spans.length > 0) {
        for (const item of vAdv.spans) extraDirectSpans.push(item);
        vueAttrHadObj = true;
      }
      if (vAdv.closedAt !== -1) {
        pendingVueStyleAttr = null;
        vueAttrEndDepth = 0;
        vueInlineScanFrom = vAdv.closedAt + 1;
      } else {
        vueAttrEndDepth = vAdv.bDepthAtEol;
        vueInlineScanFrom = code.length;
      }
    }

    const inlineMinStart = Math.max(vueInlineScanFrom, jsScanStart, resolvedInlineClosedAt !== -1 ? resolvedInlineClosedAt + 1 : 0);
    const inlineStyleSpans =
      !inAstroFrontmatter && inlineMinStart < code.length
        ? extractInlineStyleObjectSpans(code, evalNonCodeMask).filter((sp) => sp.start >= inlineMinStart)
        : [];
    const opensInlineStyleObj = extraDirectSpans.length > 0 || vueAttrHadObj || inlineStyleSpans.length > 0;

    let resolvedCallUnclosedBraceIdx = -1;
    let resolvedCallClosedAt = -1;
    let resolvedCallHadSpan = false;
    if (pendingStyleCallParen) {
      const beforeLen = extraDirectSpans.length;
      const cbRes = consumePendingStyleCallbacksOnLine(code, pendingStyleCallParen, extraDirectSpans, 0);
      resolvedCallHadSpan = extraDirectSpans.length > beforeLen;
      resolvedCallUnclosedBraceIdx = cbRes.unclosedBraceIdx;
      resolvedCallClosedAt = cbRes.closedAt;
      if (cbRes.closedAt !== -1) pendingStyleCallParen = null;
    }

    let styleCallOpenIdx = resolvedStyleCallOpenIdx;
    if (styleCallOpenIdx !== -1) {
      const { spans } = findStyleCallArgSpans(code, styleCallOpenIdx);
      if (spans.length === 0) styleCallOpenIdx = -1;
    }
    if (styleCallOpenIdx === -1 && jsScanStart < code.length) {
      styleCallOpenIdx = findStyleCallObjectOpenIdx(code, fileMeta.isVanillaExtractFile, scanAngles, jsScanStart, evalNonCodeMask);
    }
    const opensStyleCallObj = resolvedCallHadSpan || styleCallOpenIdx !== -1;

    let lazyReturnSig = null;
    const checkReturnSig = (colonIdx, tagName) => (lazyReturnSig ??= createTsReturnSigChecker(code, markupNonCodeMask))(colonIdx, tagName);
    checkReturnSig.hasClosingTagAfter = (idx, tagName) =>
      (lazyReturnSig ??= createTsReturnSigChecker(code, markupNonCodeMask)).hasClosingTagAfter(idx, tagName);
    const isLineOpeningTag =
      !inStyleTagForEval &&
      !fileMeta.isStylesheet &&
      hasStructuralMarkupTagDiff(markupCodeForCheck, scanAngles, scanParens, markupNonCodeMask, isLineTsNonJsx, checkReturnSig);
    const inTagForLine =
      (jsxTagState.inOpenTag && jsxTagState.braceDepth === 0 && !jsxTagState.quote && jsxTagState.tplStack.isEmpty()) ||
      isLineOpeningTag;

    const isTopTplFrame = (st) => Boolean(st && !st.tplStack.isEmpty() && st.tplStack.top().type === "tpl");
    const inTplFrameForLine = Boolean(
      isTopTplFrame(jsTplLex) ||
        isTopTplFrame(astroFrontmatterLex) ||
        isTopTplFrame(scriptTplLex) ||
        isTopTplFrame(markupExprState) ||
        (jsxTagState.inOpenTag && isTopTplFrame(jsxTagState))
    );
    const isOpenStyleAttrQuote = Boolean(
      jsxTagState.inOpenTag &&
        jsxTagState.quote &&
        jsxTagState.braceDepth === 0 &&
        jsxTagState.tplStack.isEmpty() &&
        jsxTagState.quoteAttrName === "style"
    );
    const isOpenNonStyleAttrQuote = Boolean(
      jsxTagState.inOpenTag &&
        jsxTagState.quote &&
        jsxTagState.quoteAttrName !== "style"
    );
    const isOpenMarkupExpr = Boolean(
      !isOpenStyleAttrQuote &&
        (markupExprState.braceDepth > 0 || (jsxTagState.inOpenTag && jsxTagState.braceDepth > 0))
    );

    const hasOpenStyleTagCss = inStyleTagForEval || (closedStyleTagOnLine && styleTagCssSlice.trim().length > 0);
    const cssModeForLine =
      fileMeta.isStylesheet ||
      hasOpenStyleTagCss ||
      (inStyledTemplate && openTplCssSlice.length > 0) ||
      opensStyledTpl ||
      (fileMeta.isMarkupFile &&
        !fileMeta.isJsLikeFile &&
        !inAstroFrontmatter &&
        !inScriptTag &&
        !inTagForLine &&
        !inTplFrameForLine &&
        !isOpenNonStyleAttrQuote &&
        !isOpenMarkupExpr &&
        /^\s*(?:--[A-Za-z0-9_-]+|[a-z]+(?:-[a-z]+)*)\s*:\s*[^;{}]+;\s*$/.test(code));

    const continuingOpenStyleObj = inInlineStyleObjDepth > 0 || inStyleCallObjDepth > 0;
    const continuingOuterBraceDepth = continuingOpenStyleObj
      ? Math.max(0, (inInlineStyleObjDepth > 0 ? inInlineStyleObjDepth : inStyleCallObjDepth) - 1)
      : 0;
    const inTsTypeDeclForLine = Boolean(
      styleObjTrack.tsTypeDepth !== -1 ||
        isTsPendingDeclActive(styleObjTrack, code) ||
        TS_TYPE_OR_IFACE_DECL_RE.test(code)
    );
    const objStyleModeForLine =
      inInlineStyleObjDepth > 0 ||
      opensInlineStyleObj ||
      inStyleCallObjDepth > 0 ||
      opensStyleCallObj ||
      hunkHeaderStyleCall ||
      ((fileMeta.isStylexFile || fileMeta.isVanillaExtractFile) &&
        !inTsTypeDeclForLine &&
        !/^\s*import\b/.test(code));

    const cssDeclMatch = /^\s*(--[A-Za-z0-9_-]+|[a-z]+(?:-[a-z]+)*)\s*:\s*([^;{}]+);\s*$/.exec(code);
    const cssDeclLookahead = Boolean(
      !cssModeForLine &&
        !objStyleModeForLine &&
        !fileMeta.isStylesheet &&
        !inTsTypeDeclForLine &&
        !inTplFrameForLine &&
        !isOpenNonStyleAttrQuote &&
        !isOpenMarkupExpr &&
        cssDeclMatch &&
        isKnownCssPropertyName(cssDeclMatch[1].toLowerCase()) &&
        !isTsTypeValue(cssDeclMatch[2].trim(), true, true) &&
        !/^["']|^(?:typeof|keyof|readonly)\s+|[|&]|=>/.test(cssDeclMatch[2].trim())
    );

    const wasInClassAttr = classAttrState.depth > 0 && !inStyleTagForEval && !fileMeta.isStylesheet;
    const wasInVueClassAttr = pendingVueClassAttr !== null && !inStyleTagForEval && !fileMeta.isStylesheet;
    let classInitSnap = null;
    let classAttrEndIdx = code.length;
    if (wasInVueClassAttr) {
      classInitSnap = {
        ...cloneJsLexState(pendingVueClassAttr),
        delimStack: toCowStack(pendingVueClassAttr.delimStack),
      };
      const closeQ = findClosingAttrQuote(code, 0, pendingVueClassAttr.attrQuote);
      if (closeQ !== -1) classAttrEndIdx = closeQ;
    } else if (wasInClassAttr) {
      classInitSnap = {
        ...cloneJsLexState(classAttrState),
        delimStack: toCowStack(classAttrState.delimStack),
      };
      const classSnap = {
        ...cloneJsLexState(classAttrState),
        depth: classAttrState.depth,
        delimStack: toCowStack(classAttrState.delimStack),
      };
      const classCloseRes = advanceClassExprDelimState(code, 0, code.length, classSnap, "brace", classAttrState.depth);
      if (classCloseRes.closedAt !== -1) classAttrEndIdx = classCloseRes.closedAt;
    }

    const enclosingCssProp = objStyleModeForLine ? getEnclosingStyleCssProp(styleObjTrack) : null;
    const continuingStyleLex =
      inInlineStyleObjDepth > 0 && (inlineStyleObjLex.quote || !inlineStyleObjLex.tplStack.isEmpty())
        ? inlineStyleObjLex
        : inStyleCallObjDepth > 0 && (styleCallObjLex.quote || !styleCallObjLex.tplStack.isEmpty())
        ? styleCallObjLex
        : null;

    if (isChanged && code.trim()) {
      const cssDecls = [];
      if (cssModeForLine || cssDeclLookahead) {
        if (fileMeta.isStylesheet || hasOpenStyleTagCss) {
          for (const sl of styleTagCssSlices) {
            if (sl) for (const item of extractCssDeclsFromCssText(sl, fileMeta.isSassIndented)) cssDecls.push(item);
          }
        }
        if (!fileMeta.isStylesheet && !inStyleTagForEval && (inStyledTemplate || opensStyledTpl)) {
          if (inStyledTemplate && openTplCssSlice.length > 0) {
            for (const item of extractCssDeclsFromCssText(openTplCssSlice, fileMeta.isSassIndented)) cssDecls.push(item);
          }
          for (const sl of newTplSlices) {
            for (const item of extractCssDeclsFromCssText(sl, fileMeta.isSassIndented)) cssDecls.push(item);
          }
        } else if (!fileMeta.isStylesheet && !hasOpenStyleTagCss) {
          for (const item of extractCssDeclsFromCssText(code, fileMeta.isSassIndented)) cssDecls.push(item);
        }
      }
      if (objStyleModeForLine) {
        const extraCallParens = resolvedStyleCallOpenIdx !== -1 ? [resolvedStyleCallOpenIdx] : null;
        cssDecls.push(
          ...extractCssDeclsFromJsStyleObjText(
            code,
            0,
            fileMeta.isVanillaExtractFile,
            scanAngles,
            extraCallParens,
            continuingOpenStyleObj,
            extraDirectSpans.length > 0 ? extraDirectSpans : null,
            evalNonCodeMask,
            enclosingCssProp,
            continuingStyleLex,
            continuingOuterBraceDepth
          )
        );
      }
      if (!fileMeta.isStylesheet && !inStyleTagForEval && !isLineTsNonJsx) {
        for (const item of extractInlineHtmlStyleDecls(markupCodeForCheck, markupNonCodeMask)) cssDecls.push(item);
      }

      const tokenRefs = findTokenRefsOnLine(code, fileMeta);
      const classInputLine = !inStyleTagForEval && tagBoundary.styleRanges.length > 0 ? markupCodeForCheck : code;
      const inOpenCrossLineJsxAttr =
        jsxTagState.inOpenTag &&
        (Boolean(jsxTagState.quote) || jsxTagState.braceDepth > 0 || !jsxTagState.tplStack.isEmpty());
      let classMask = markupNonCodeMask;
      if (wasInClassAttr || wasInVueClassAttr) {
        if (markupNonCodeMask && classAttrEndIdx > 0) {
          if (classAttrEndIdx >= markupNonCodeMask.length) {
            classMask = null;
          } else {
            classMask = markupNonCodeMask.slice();
            classMask.fill(0, 0, classAttrEndIdx);
          }
        }
      } else if (
        fileMeta.isMarkupFile &&
        fileMeta.isJsLikeFile &&
        hasUnclosedJsQuote &&
        !inOpenCrossLineJsxAttr
      ) {
        classMask = null;
      }
      const classSignal = hasClassEditSignal(classInputLine, classMask, isLineTsNonJsx, fileMeta.isAstroFile) || wasInClassAttr || wasInVueClassAttr;
      const twTokens = classSignal
        ? extractTailwindClassTokens(classInputLine, wasInClassAttr || wasInVueClassAttr, classAttrEndIdx, classInitSnap, wasInVueClassAttr, classMask, isLineTsNonJsx, fileMeta.isAstroFile)
        : [];
      if (hasOpenStyleTagCss && /@apply\s+/.test(styleTagCssSlice)) {
        for (const m of styleTagCssSlice.matchAll(/@apply\s+([^;{}]+)/g)) {
          for (const tok of m[1].split(/\s+/)) if (tok && !tok.startsWith("!")) twTokens.push(tok);
        }
      }
      const interactionTw = twTokens.map(classifyTailwindToken).filter(Boolean);
      if (interactionTw.length > 0) assignUtilityTagOrdinals(interactionTw, code, jsxTagState.inOpenTag, twTokens.classSpans);
      const interactionAttrs =
        !fileMeta.isStylesheet && !inStyleTagForEval && !inAstroFrontmatter && (jsxTagState.inOpenTag || isLineOpeningTag)
          ? extractInteractionAttrsOnTag(
              markupCodeForCheck,
              jsxTagState,
              scanAngles,
              scanParens,
              markupNonCodeMask,
              isLineTsNonJsx,
              checkReturnSig,
              fileMeta.isJsLikeFile
            )
          : [];
      const hasStructuralOrTw = Boolean(
        (!fileMeta.isStylesheet && !inStyleTagForEval && (isLineOpeningTag || classSignal)) ||
          ((fileMeta.isStylesheet || hasOpenStyleTagCss) && /@apply\s+/.test(styleTagCssSlice))
      );

      if (cssDecls.length > 0 || tokenRefs.length > 0 || hasStructuralOrTw || interactionTw.length > 0 || interactionAttrs.length > 0) {
        lineEvents.push({
          kind: item.kind,
          line: item.line,
          rawTrimmed: code.trim(),
          cssDecls,
          tokenRefs,
          hasStructuralOrTw,
          interactionTw,
          interactionAttrs,
        });
      }
    }

    // Update multi-line state AFTER evaluating the current line
    // 1. Inline style={{...}} / sx={...} / css={...} / Vue :style="..."
    {
      let inlineFrom = jsScanStart;
      if (vueAttrWasOpen) {
        inInlineStyleObjDepth = vueAttrEndDepth;
        if (inInlineStyleObjDepth === 0) Object.assign(inlineStyleObjLex, createJsLexState());
        inlineFrom = Math.max(vueInlineScanFrom, jsScanStart);
      } else {
        if (inInlineStyleObjDepth > 0) {
          const dRes = advanceBraceDepthToZero(code, 0, inInlineStyleObjDepth, inlineStyleObjLex);
          if (dRes.closedAt === -1) {
            inInlineStyleObjDepth = dRes.depth;
            inlineFrom = code.length;
          } else {
            inInlineStyleObjDepth = 0;
            Object.assign(inlineStyleObjLex, createJsLexState());
            inlineFrom = Math.max(dRes.closedAt + 1, jsScanStart);
          }
        }
        if (resolvedInlineUnclosedBraceIdx !== -1 && resolvedInlineUnclosedBraceIdx >= inlineFrom) {
          Object.assign(inlineStyleObjLex, createJsLexState());
          const dRes = advanceBraceDepthToZero(code, resolvedInlineUnclosedBraceIdx, 0, inlineStyleObjLex);
          inInlineStyleObjDepth = dRes.depth;
          if (inInlineStyleObjDepth === 0) Object.assign(inlineStyleObjLex, createJsLexState());
          inlineFrom = dRes.closedAt !== -1 ? dRes.closedAt + 1 : code.length;
        }
        if (resolvedInlineClosedAt !== -1) {
          inlineFrom = Math.max(inlineFrom, resolvedInlineClosedAt + 1);
        }
      }
      if (!inAstroFrontmatter && inlineFrom < code.length && !pendingInlineStyleCallback && !pendingVueStyleAttr) {
        const inlineAttrRe = /(?:\b(style|sx|css)[ \t]*=[ \t]*\{|(?::|v-bind:)style[ \t]*=[ \t]*(["']))/gi;
        inlineAttrRe.lastIndex = inlineFrom;
        let m;
        while ((m = inlineAttrRe.exec(code)) !== null) {
          if (m.index < inlineFrom) continue;
          if (evalNonCodeMask[m.index]) continue;
          if (m[1]) {
            const attrOpen = m.index + m[0].length - 1;
            const attrClose = extractBalancedDelim(code, attrOpen, "{", "}");
            if (attrClose !== -1) {
              inInlineStyleObjDepth = 0;
              Object.assign(inlineStyleObjLex, createJsLexState());
              inlineFrom = attrClose + 1;
              inlineAttrRe.lastIndex = inlineFrom;
              continue;
            }
            let p = attrOpen + 1;
            while (p < code.length && /\s/.test(code[p])) p++;
            let objBrace = -1;
            if (p < code.length && code[p] === "{") objBrace = p;
            else if (/^(?:sx|css)$/i.test(m[1])) objBrace = matchStyleArrowBraceIdx(code, p, code.length);
            if (objBrace !== -1) {
              Object.assign(inlineStyleObjLex, createJsLexState());
              inInlineStyleObjDepth = advanceBraceDepthToZero(code, objBrace, 0, inlineStyleObjLex).depth;
              break;
            }
            if (/^(?:sx|css)$/i.test(m[1]) || p >= code.length || code[p] === "[") {
              const st = createPendingStyleCallbackState("}");
              const cbRes = consumePendingStyleCallbacksOnLine(code, st, [], attrOpen + 1);
              if (cbRes.unclosedBraceIdx !== -1) {
                Object.assign(inlineStyleObjLex, createJsLexState());
                inInlineStyleObjDepth = advanceBraceDepthToZero(code, cbRes.unclosedBraceIdx, 0, inlineStyleObjLex).depth;
              }
              if (cbRes.closedAt === -1) pendingInlineStyleCallback = st;
            }
            break;
          } else if (m[2]) {
            const attrQuote = m[2];
            const valStart = m.index + m[0].length;
            const attrCloseQuote = findClosingAttrQuote(code, valStart, attrQuote);
            if (attrCloseQuote !== -1) {
              inInlineStyleObjDepth = 0;
              Object.assign(inlineStyleObjLex, createJsLexState());
              inlineFrom = attrCloseQuote + 1;
              inlineAttrRe.lastIndex = inlineFrom;
              continue;
            }
            let p = valStart;
            while (p < code.length && /\s/.test(code[p])) p++;
            if (p >= code.length || code[p] === "{" || code[p] === "[") {
              const vst = { attrQuote, bDepth: 0, inTopObj: false, parenStack: [], callDepth: 0, lastCallTarget: false, jsLexState: createJsLexState() };
              const vRes = advanceVueStyleAttrOnLine(code, vst, valStart);
              if (vRes.closedAt === -1) {
                pendingVueStyleAttr = vst;
                inInlineStyleObjDepth = vRes.bDepthAtEol;
              }
            }
            break;
          }
        }
      }
    }

    // 2. Style-call objects (styled("div")(...), css(...), makeStyles(...), style(...))
    {
      let callDepthFrom = jsScanStart;
      if (inStyleCallObjDepth > 0) {
        const dRes = advanceBraceDepthToZero(code, 0, inStyleCallObjDepth, styleCallObjLex);
        if (dRes.closedAt === -1) {
          inStyleCallObjDepth = dRes.depth;
          callDepthFrom = code.length;
        } else {
          inStyleCallObjDepth = 0;
          Object.assign(styleCallObjLex, createJsLexState());
          callDepthFrom = Math.max(dRes.closedAt + 1, jsScanStart);
        }
      }
      if (resolvedCallUnclosedBraceIdx !== -1 && resolvedCallUnclosedBraceIdx >= callDepthFrom) {
        Object.assign(styleCallObjLex, createJsLexState());
        const dRes = advanceBraceDepthToZero(code, resolvedCallUnclosedBraceIdx, 0, styleCallObjLex);
        inStyleCallObjDepth = dRes.depth;
        if (inStyleCallObjDepth === 0) Object.assign(styleCallObjLex, createJsLexState());
        callDepthFrom = dRes.closedAt !== -1 ? dRes.closedAt + 1 : code.length;
      }
      if (resolvedCallClosedAt !== -1) {
        callDepthFrom = Math.max(callDepthFrom, resolvedCallClosedAt + 1);
      }
      if (callDepthFrom < code.length && !pendingStyleCallParen) {
        const checkCallOpenParen = (pos) => {
          if (pos < callDepthFrom) return null;
          const closeCall = extractBalancedDelim(code, pos, "(", ")");
          if (closeCall === -1) {
            const st = createPendingStyleCallbackState(")");
            const cbRes = consumePendingStyleCallbacksOnLine(code, st, [], pos + 1);
            if (cbRes.unclosedBraceIdx !== -1) {
              Object.assign(styleCallObjLex, createJsLexState());
              inStyleCallObjDepth = advanceBraceDepthToZero(code, cbRes.unclosedBraceIdx, 0, styleCallObjLex).depth;
            }
            if (cbRes.closedAt === -1) pendingStyleCallParen = st;
            return { stop: true };
          }
          return { nextEnd: closeCall + 1 };
        };
        let stopped = false;
        if (resolvedStyleCallOpenIdx !== -1 && resolvedStyleCallOpenIdx >= callDepthFrom) {
          const r = checkCallOpenParen(resolvedStyleCallOpenIdx);
          if (r?.stop) stopped = true;
          else if (typeof r?.nextEnd === "number") callDepthFrom = Math.max(callDepthFrom, r.nextEnd);
        }
        if (!stopped) {
          iterStyleCallArgOpenParens(code, fileMeta.isVanillaExtractFile, checkCallOpenParen, scanAngles, evalNonCodeMask);
        }
      }
    }

    // Track open JS style-object property keys across brace depths for multi-line conditional values (StyleX)
    if (
      !fileMeta.isStylesheet &&
      !inStyleTagForEval &&
      !inStyledTemplate &&
      !(jsxTagState.inOpenTag && jsxTagState.quote) &&
      (objStyleModeForLine ||
        fileMeta.isJsLikeFile ||
        inAstroFrontmatter ||
        inScriptTag ||
        fileMeta.isStylexFile ||
        fileMeta.isVanillaExtractFile ||
        inInlineStyleObjDepth > 0 ||
        inStyleCallObjDepth > 0 ||
        styleObjTrack.keyStack.length > 0 ||
        styleObjTrack.braceDepth > 0 ||
        styleObjTrack.pendingTsType)
    ) {
      advanceStyleObjKeyTracker(code, styleObjTrack);
      if (!code.trimEnd().endsWith("\\")) styleObjTrack.quote = null;
    } else if (
      !fileMeta.isStylexFile &&
      !fileMeta.isVanillaExtractFile &&
      !hunkHeaderStyleCall &&
      inInlineStyleObjDepth === 0 &&
      inStyleCallObjDepth === 0
    ) {
      Object.assign(styleObjTrack, createStyleObjKeyTracker());
    }

    // 3. Styled template state
    if (inStyledTemplate || styledTplStack.length > 0) {
      const adv = advanceTemplateState(code, styledTplStack, { isCssTpl: true, stopAtRootClose: true });
      if (adv.inTemplate) {
        inStyledTemplate = true;
      } else if (opensStyledTpl && !lastNewTplClosed && lastNewTplBtIdx !== -1) {
        styledTplStack.clear();
        inStyledTemplate = advanceTemplateState(code.slice(lastNewTplBtIdx), styledTplStack, {
          isCssTpl: true,
          stopAtRootClose: true,
        }).inTemplate;
        if (inStyledTemplate && lastTplCommentState?.inBlockComment) {
          commentState.inBlockComment = true;
        }
      } else {
        inStyledTemplate = false;
        styledTplStack.clear();
      }
    } else if (opensStyledTpl) {
      if (!lastNewTplClosed && lastNewTplBtIdx !== -1) {
        styledTplStack.clear();
        inStyledTemplate = advanceTemplateState(code.slice(lastNewTplBtIdx), styledTplStack, {
          isCssTpl: true,
          stopAtRootClose: true,
        }).inTemplate;
        if (inStyledTemplate && lastTplCommentState?.inBlockComment) {
          commentState.inBlockComment = true;
        }
      } else {
        inStyledTemplate = false;
        styledTplStack.clear();
      }
    }

    // 4. Bounded className={...} & Vue :class="..." / v-bind:class="..." state
    if (!inStyleTagForEval && !fileMeta.isStylesheet && !inAstroFrontmatter) {
      let classFrom = jsScanStart;
      if (wasInVueClassAttr) {
        const closeQ = findClosingAttrQuote(code, 0, pendingVueClassAttr.attrQuote);
        if (closeQ === -1) {
          advanceClassExprDelimState(code, 0, code.length, pendingVueClassAttr, "attrQuote");
          classFrom = code.length;
        } else {
          pendingVueClassAttr = null;
          classFrom = Math.max(closeQ + 1, jsScanStart);
        }
      } else if (wasInClassAttr) {
        const dRes = advanceClassExprDelimState(code, 0, code.length, classAttrState, "brace", classAttrState.depth);
        if (dRes.closedAt === -1) {
          classFrom = code.length;
        } else {
          Object.assign(classAttrState, { depth: 0, ...createJsLexState(), delimStack: new CowStack() });
          classFrom = Math.max(dRes.closedAt + 1, jsScanStart);
        }
      }
      if (classFrom < code.length) {
        const classAttrRe = fileMeta.isAstroFile
          ? /(?:^|[\s<])(?:(?:className|class|class:list)\s*=\s*\{|(:class|v-bind:class)\s*=\s*(?:(\{)|(["'])))/g
          : /(?:^|[\s<])(?:(?:className|class)\s*=\s*\{|(:class|v-bind:class)\s*=\s*(?:(\{)|(["'])))/g;
        classAttrRe.lastIndex = classFrom;
        let cm;
        while ((cm = classAttrRe.exec(code)) !== null) {
          if (cm[3]) {
            if (!fileMeta.isMarkupFile || evalNonCodeMask[cm.index]) continue;
            const attrQuote = cm[3];
            const valStart = cm.index + cm[0].length;
            const closeQ = findClosingAttrQuote(code, valStart, attrQuote);
            if (closeQ !== -1) {
              pendingVueClassAttr = null;
              classFrom = closeQ + 1;
              classAttrRe.lastIndex = classFrom;
              continue;
            }
            pendingVueClassAttr = { attrQuote, ...createJsLexState(), delimStack: new CowStack() };
            advanceClassExprDelimState(code, valStart, code.length, pendingVueClassAttr, "attrQuote");
            break;
          }
          const openBrace = cm.index + cm[0].length - 1;
          if (evalNonCodeMask[openBrace]) continue;
          const closeBrace = extractBalancedDelim(code, openBrace, "{", "}");
          if (closeBrace !== -1) {
            Object.assign(classAttrState, { depth: 0, ...createJsLexState(), delimStack: new CowStack() });
            classFrom = closeBrace + 1;
            classAttrRe.lastIndex = classFrom;
            continue;
          }
          Object.assign(classAttrState, { depth: 1, ...createJsLexState(), lastSig: "{", delimStack: new CowStack() });
          advanceClassExprDelimState(code, openBrace + 1, code.length, classAttrState, "brace", 1);
          break;
        }
      }
    } else {
      pendingVueClassAttr = null;
      Object.assign(classAttrState, { depth: 0, ...createJsLexState(), delimStack: new CowStack() });
    }

    if (inAstroFrontmatter) {
      astroFrontmatterLex = nextAstroFrontmatterLex;
      markupExprState = { braceDepth: 0, ...createJsLexState(), exprMinStart: 0 };
    } else if (fileMeta.isMarkupFile || fileMeta.isJsLikeFile) {
      if (!inStyleTagForEval && !fileMeta.isStylesheet) {
        advanceJsxOpenTagState(
          markupCodeForCheck,
          jsxTagState,
          scanAngles,
          scanParens,
          markupNonCodeMask,
          isLineTsNonJsx,
          checkReturnSig,
          fileMeta.isJsLikeFile
        );
        if (!fileMeta.isJsLikeFile && !inScriptTag && nextMarkupExprState && nextMarkupExprState.braceDepth > 0) {
          markupExprState = nextMarkupExprState;
          markupExprState.quote = null;
          markupExprState.exprMinStart = 0;
        } else {
          markupExprState = { braceDepth: 0, ...createJsLexState(), exprMinStart: 0 };
        }
      } else {
        markupExprState = { braceDepth: 0, ...createJsLexState(), exprMinStart: 0 };
      }
    }

    if (
      !skipPendingGenericForAttrQuote &&
      !pendingStyleGeneric &&
      !pendingStyleCallParen &&
      !pendingInlineStyleCallback &&
      !pendingVueStyleAttr &&
      !fileMeta.isStylesheet &&
      !inStyleTag &&
      !inStyledTemplate &&
      inInlineStyleObjDepth === 0 &&
      inStyleCallObjDepth === 0
    ) {
      pendingStyleGeneric = detectPendingStyleGeneric(
        code,
        fileMeta.isVanillaExtractFile,
        scanAngles,
        pendingGenericMinStart,
        fileMeta.isJsLikeFile && !jsTplLex.tplStack.isEmpty() ? jsTplLex : null
      );
    }

    if (fileMeta.isJsLikeFile) {
      if (nextJsTplLex && !nextJsTplLex.tplStack.isEmpty()) {
        jsTplLex = nextJsTplLex;
        jsTplLex.quote = null;
      } else {
        jsTplLex = createJsLexState();
      }
    } else if (inScriptTag && nextScriptTplLex && !nextScriptTplLex.tplStack.isEmpty()) {
      scriptTplLex = nextScriptTplLex;
      scriptTplLex.quote = null;
    } else {
      scriptTplLex = createJsLexState();
    }
  }

  return lineEvents;
}

function multisetSymmetricDiff(removedItems, addedItems, keyFn) {
  const counts = new Map();
  for (const item of removedItems) {
    const k = keyFn(item);
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  const netAdded = [];
  for (const item of addedItems) {
    const k = keyFn(item);
    const rem = counts.get(k) || 0;
    if (rem > 0) {
      counts.set(k, rem - 1);
    } else {
      netAdded.push(item);
    }
  }
  const netRemoved = [];
  const remCopy = new Map(counts);
  for (const item of removedItems) {
    const k = keyFn(item);
    const rem = remCopy.get(k) || 0;
    if (rem > 0) {
      remCopy.set(k, rem - 1);
      netRemoved.push(item);
    }
  }
  return { netRemoved, netAdded };
}

/*
 * Owner identity of changed lines (audit r13-4). Each side of a hunk is parsed into a tree of owners: CSS/JS blocks
 * (a line ending in `{`), markup elements (a line whose first tag opens one), and single-line rules (`.b { ... }`).
 * Context and changed lines both drive the tree. A block closes on a line starting with `}`; an element closes on its
 * closing tag, on `/>`, or on the `>` that ends a multi-line opener when its closing tag follows on that line. Every
 * changed line is owned by the element it starts or by the innermost open owner, so a declaration or attribute moved
 * out of `&:hover { }`, an `@media` block or a sibling element changes owner, while a reorder inside one rule or one
 * element does not.
 *
 * The two trees are then matched owner by owner (see matchOwnerChildren): same-kind siblings pair first by their text
 * with interaction attributes and utilities stripped when that text is unique on both sides, then by position when
 * both sides have the same number left. A markup element still unpaired after that whose whole subtree (full opener
 * text with interaction attributes, every owned line and every descendant, whitespace normalised) is unique and
 * unchanged among the unpaired elements of the other side was moved or re-nested as is (wrapped in a new container),
 * so the two pair (audits r13-5, r13-6). Anything left unpaired gets an
 * identity that matches nothing on the other side, so an ambiguous move fails toward interaction-affecting: a false
 * positive only runs extra runtime checks, a false negative skips them. Matching is iterative (no recursion), so a hunk
 * thousands of owners deep (unclosed `<li>` or `<td>`) cannot overflow the stack.
 */
const OWNER_TAG_RE = /(?<=^|[\s(=:?,\[{!>&|])<([a-z][a-z0-9-]*|[A-Z][A-Za-z0-9_.]*)/g;
const OWNER_VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
// Stripped from an element's identity text: the markup attributes the classifier reports (INTERACTION_ATTR_NAMES:
// disabled, aria-disabled, aria-hidden, aria-readonly, tabindex, inert, hidden; any added, removed or moved one, or a
// changed value), event handlers (JSX onX, HTML onclick, Vue @x / v-on:x, Svelte on:x; reported when added, removed or
// moved, not when only the handler expression changes), plus readonly and inline style/sx/css, whose interaction
// declarations are reported as CSS properties.
const OWNER_STRIP_ATTR_RE =
  /(^|\s)(?:(?:v-bind:|bind:|:)?(?:disabled|aria-disabled|aria-hidden|aria-readonly|tabindex|inert|hidden|readonly|isdisabled|isreadonly|isinert|style|sx|css)|(?:v-on:|on:|@)[\w.:-]+|on[A-Za-z]+(?=\s*=))(?:\s*=\s*(?:"[^"]*"|'[^']*'|\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}|[^\s>]+))?(?=[\s/>]|$)/gi;

/**
 * Audit r13-7 / r13-8: tags each interaction utility with the ordinal of its element on the line (0 = the line's first
 * tag, or the opener continued from an earlier line when `inOpenTag`, as for attributes) and records each ordinal's
 * stripped identity on `utilities.tagIdents`, so a utility moved between two elements written on one line is a change
 * while a sibling inserted before them is not. Repeated tokens are located left to right.
 */
function assignUtilityTagOrdinals(utilities, lineText, inOpenTag = false, classSpans = null) {
  const text = String(lineText || "");
  const tagStarts = markupTagsOnLine(text).map((m) => m.index);
  utilities.tagIdents = [...(inOpenTag ? ["^"] : []), ...tagStarts.map((st) => markupTagIdentityAt(text, st))];
  const spans = Array.isArray(classSpans) ? classSpans : [];
  // Audit r13-9: a whole token inside a class value: bounded by the span's edges, whitespace, quotes, braces, parens
  // or commas, so `hidden` is not found in `overflow-hidden`, `group-hover:hidden` or the element's text.
  const isEdge = (ch) => ch === undefined || /[\s"'`{}(),]/.test(ch);
  const findInSpans = (tok, fromPos) => {
    // Spans are sorted by start and do not nest (attribute values, helper calls), so the first one ending after
    // fromPos is found by binary search: a line with thousands of class attributes stays linear.
    let lo = 0;
    let hi = spans.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (spans[mid].end <= fromPos) lo = mid + 1;
      else hi = mid;
    }
    for (let si = lo; si < spans.length; si++) {
      const sp = spans[si];
      if (sp.end <= fromPos) continue;
      let p = text.indexOf(tok, Math.max(fromPos, sp.start));
      while (p !== -1 && p + tok.length <= sp.end) {
        const before = p === sp.start ? undefined : text[p - 1];
        const after = p + tok.length === sp.end ? undefined : text[p + tok.length];
        if (isEdge(before) && isEdge(after)) return p;
        p = text.indexOf(tok, p + 1);
      }
    }
    return -1;
  };
  const from = new Map();
  for (const u of utilities) {
    const tok = String(u.token || "");
    if (!tok) continue;
    let pos = -1;
    if (spans.length > 0) {
      pos = findInSpans(tok, from.get(tok) || 0);
      if (pos === -1) pos = findInSpans(tok, 0);
    }
    // Not inside a scanned class value (@apply in a <style> block, a token rebuilt from an expression): the old
    // left-to-right substring search.
    if (pos === -1) pos = text.indexOf(tok, from.get(tok) || 0);
    if (pos === -1) pos = text.indexOf(tok);
    if (pos === -1) continue;
    from.set(tok, pos + tok.length);
    let lo = 0;
    let hi = tagStarts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tagStarts[mid] < pos) lo = mid + 1;
      else hi = mid;
    }
    u.tag = Math.max(0, lo - (inOpenTag ? 0 : 1));
  }
}

/**
 * Audit r13-8: the stripped identity of the element whose opener starts at `start`: its opener (to the `>` outside
 * quotes and braces) plus the text before the next tag, without interaction attributes and utilities.
 */
function markupTagIdentityAt(lineText, start) {
  const s = String(lineText || "");
  let depth = 0;
  let quote = null;
  // Bounded, so a line of thousands of nested tags stays linear: a longer opener is identified by its first 256 chars.
  const end = Math.min(s.length, start + 256);
  let i = start + 1;
  for (; i < end; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "{") depth++;
    else if (ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === ">" && depth === 0 && s[i - 1] !== "=") break;
  }
  const textEnd = Math.min(s.length, i + 1 + 256);
  const next = s.indexOf("<", i + 1);
  return stripInteractionForIdentity(s.slice(start, next === -1 || next > textEnd ? textEnd : next));
}

/**
 * Audit r13-8: gives every item a `slot` naming its element within the owner. The owner element itself ("self": a
 * line's first tag, the opener continued from an earlier line, or a line with no tag) and the later elements of the
 * owner's lines are paired across the two sides by stripped identity, in order among identical ones (the ordinal only
 * breaks those ties), so a sibling inserted before them shifts nothing. Then the two selves pair (the owner match
 * already says they are one element), then the rest by tag name when both sides hold as many of that name. Anything
 * still unpaired gets a slot of its own, so its items are reported (fail-safe).
 */
function assignTagSlots(oldItems, newItems) {
  const byOwner = new Map();
  const nameOf = (ident) => (/^<([^\s/>]*)/.exec(ident) || [, ident])[1];
  const collect = (items, side) => {
    for (const it of items) {
      let o = byOwner.get(it.owner);
      if (!o) byOwner.set(it.owner, (o = { old: new Map(), new: new Map() }));
      const m = o[side];
      const idents = it.tagIdents || [];
      // Every element of the line takes part, not only those carrying items: `disabled` moved between two identical
      // siblings must not pair the one that had it with the one that has it.
      const count = Math.max(idents.length, (it.tag ?? 0) + 1);
      // Each line's elements are registered once (a line can carry thousands of items).
      const lineKey = `${it.line}\u0000${count}`;
      (o.lines ||= { old: new Set(), new: new Set() });
      const firstVisit = !o.lines[side].has(lineKey);
      o.lines[side].add(lineKey);
      for (let j = firstVisit ? 0 : count; j < count; j++) {
        const real = idents[j] && idents[j] !== "^" ? idents[j] : null;
        const key = j === 0 ? "self" : `${it.line}\u0000${j}`;
        let inst = m.get(key);
        if (!inst) {
          const ctx = it.ownerCtx ? (j === 0 ? it.ownerCtx.self : it.ownerCtx.inner) : null;
          m.set(key, (inst = { self: j === 0, line: j === 0 ? -Infinity : it.line, k: j, ident: real || (j === 0 ? "^" : "?"), ctx, items: [] }));
        }
        else if (j === 0 && real && inst.ident === "^") inst.ident = real;
      }
      const k = it.tag ?? 0;
      m.get(k === 0 ? "self" : `${it.line}\u0000${k}`).items.push(it);
    }
  };
  collect(oldItems, "old");
  collect(newItems, "new");
  let n = 0;
  const order = (m) => [...m.values()].sort((a, b) => a.line - b.line || a.k - b.k);
  const pairBy = (olds, news, keyOf, requireEqual) => {
    const og = new Map();
    const ng = new Map();
    const add = (g, t) => {
      const key = keyOf(t);
      if (key === null) return;
      if (!g.has(key)) g.set(key, []);
      g.get(key).push(t);
    };
    for (const x of olds) if (!x.slot) add(og, x);
    for (const y of news) if (!y.slot) add(ng, y);
    for (const [key, xs] of og) {
      const ys = ng.get(key);
      if (!ys || (requireEqual && xs.length !== ys.length)) continue;
      for (let i = 0; i < Math.min(xs.length, ys.length); i++) xs[i].slot = ys[i].slot = `p${++n}`;
    }
  };
  const realIdent = (t) => (t.ident === "?" || t.ident === "^" ? null : t.ident);
  const sorted = [];
  for (const [owner, o] of byOwner) {
    const olds = order(o.old);
    const news = order(o.new);
    pairBy(olds, news, realIdent, false);
    pairBy(olds, news, (t) => (t.self ? "self" : null), false);
    pairBy(olds, news, (t) => (t.self || t.ident === "?" ? null : nameOf(t.ident)), true);
    sorted.push({ owner, olds, news, oneSided: o.old.size === 0 || o.new.size === 0 });
  }
  // Audit r13-9: an element written on its parent's line (`<li><button onClick={go}>A</button></li>`) is a later
  // element of the parent's owner there, but its own owner once Prettier moves it to a line of its own (and the reverse
  // on a join; an `<Icon />` prepended before a top-level element does the same). Its owner then exists on one side
  // only. Such leftovers pair across owners, an owner's own element with a later element of another owner's line, by
  // stripped identity and then by tag name when both sides hold as many; the pair shares one key, so only a real
  // attribute or utility difference between them is reported. Everything else keeps its owner-scoped (fail-safe) key.
  const crossOld = [];
  const crossNew = [];
  for (const s of sorted) {
    if (!s.oneSided) continue;
    for (const t of s.olds) if (!t.slot) crossOld.push(t);
    for (const t of s.news) if (!t.slot) crossNew.push(t);
  }
  if (crossOld.length > 0 && crossNew.length > 0) {
    const crossPair = (keyOf, requireEqual) => {
      for (const selfOld of [true, false]) {
        const olds = crossOld.filter((t) => t.self === selfOld);
        const news = crossNew.filter((t) => t.self !== selfOld);
        const before = n;
        pairBy(olds, news, keyOf, requireEqual);
        for (const t of [...olds, ...news]) if (t.slot && Number(t.slot.slice(1)) > before) t.cross = true;
      }
    };
    // Only within one interaction context: an element moved into an inert or disabled container is not a reflow.
    const inCtx = (keyOf) => (t) => {
      const k = keyOf(t);
      return k === null || t.ctx === null ? null : `${t.ctx}\u0002${k}`;
    };
    crossPair(inCtx(realIdent), false);
    crossPair(inCtx((t) => (realIdent(t) === null ? null : nameOf(t.ident))), true);
  }
  for (const s of sorted) {
    for (const t of [...s.olds, ...s.news]) {
      if (!t.slot) t.slot = `u${++n}`;
      const key = t.cross ? `\u0005${t.slot}` : `${s.owner}\u0000${t.slot}`;
      for (const it of t.items) {
        it.slot = t.slot;
        it.slotKey = key;
      }
    }
  }
}

function escapeOwnerRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Line text with interaction attributes and interaction utilities removed, whitespace collapsed. */
function stripInteractionForIdentity(text) {
  let s = String(text || "").replace(OWNER_STRIP_ATTR_RE, "$1");
  s = s.replace(/[^\s"'`{}<>=]+/g, (tok) => (classifyTailwindToken(tok) ? "" : tok));
  s = s.replace(/(^|\s)(?::class|class|className)\s*=\s*(?:""|''|\{\s*(?:""|''|``)?\s*\})/g, "$1");
  return normalizeOwnerText(s);
}

/** Whitespace-normalised line text, as the identity strings use it. */
function normalizeOwnerText(text) {
  return String(text || "").replace(/\s+/g, " ").replace(/\s+(?=\/?>)/g, "").trim();
}

function markupTagsOnLine(t) {
  OWNER_TAG_RE.lastIndex = 0;
  return [...t.matchAll(OWNER_TAG_RE)];
}

/** The last markup tag on the line is left open (`<button` with its attributes on the following lines). */
function isUnclosedMarkupOpener(t) {
  const opens = markupTagsOnLine(t);
  if (opens.length === 0) return false;
  const last = opens[opens.length - 1];
  return !/>/.test(t.slice(last.index + last[0].length).replace(/=>/g, ""));
}

/** The line's first tag opens an element whose children follow on later lines (`<div>`, not `<br>` or `<a>x</a>`). */
function opensMarkupContainer(t, match) {
  const name = match[1];
  if (OWNER_VOID_TAGS.has(name.toLowerCase())) return false;
  const body = t.slice(match.index + match[0].length).replace(/=>/g, "  ");
  const gt = body.indexOf(">");
  if (gt === -1 || body[gt - 1] === "/") return false;
  return !new RegExp(`</\\s*${escapeOwnerRe(name)}\\s*>`).test(body.slice(gt));
}

function buildOwnerTree(stream, hunkContext) {
  const root = { kind: "root", group: "", text: "", children: [], id: String(hunkContext || "").trim() };
  const newNode = (parent, fields) => {
    const node = { children: [], text: "", parent, ...fields };
    parent.children.push(node);
    return node;
  };
  // A hunk can start inside a block or element whose opener is above it: closing that leaves the context owner, so
  // the root holds numbered segments and a closer with nothing open starts the next one.
  const stack = [root, newNode(root, { kind: "segment", group: "segment" })];
  const top = () => stack[stack.length - 1];
  const nextSegment = () => {
    stack.length = 1;
    stack.push(newNode(root, { kind: "segment", group: "segment" }));
  };
  const lineOwners = new Map();
  for (const l of stream) {
    const t = String(l.text ?? "").trim();
    // 1. Closers at the start of the line close their block before the line is attributed.
    const braceRun = /^\}+/.exec(t);
    if (braceRun) {
      for (let i = 0; i < braceRun[0].length; i++) {
        if (top().kind === "brace") stack.pop();
        else if (top().kind === "segment") nextSegment();
        else break;
      }
    }
    const closeTag = /^<\/\s*([A-Za-z][\w.:-]*)/.exec(t);
    if (closeTag) {
      let j = stack.length - 1;
      while (j > 1 && !(stack[j].kind === "markup" && stack[j].closeTag === closeTag[1])) j--;
      if (j > 1) stack.length = j;
      else nextSegment();
    }
    // 2. The line's owner: the element it starts, its own single-line rule, or the innermost open owner.
    const tags = markupTagsOnLine(t);
    const first = tags[0];
    let owner = top();
    let elem = null;
    if (first) {
      elem = newNode(top(), { kind: "markup", line: l.line, changed: l.kind !== " ", group: `<${first[1]}`, text: stripInteractionForIdentity(t), full: normalizeOwnerText(t), ctxFull: normalizeOwnerText(t), closeTag: null, inOpener: false });
      owner = elem;
    } else if (!(top().kind === "markup" && top().inOpener) && /^[^{}<>]+\{[^{}]*\}\s*;?$/.test(t)) {
      // Not inside a multi-line opener: there `disabled={busy}` is an attribute, not a single-line rule (audit r13-7).
      owner = newNode(top(), { kind: "rule", group: `{${t.slice(0, t.indexOf("{")).trim()}` });
    } else if (top().kind === "markup" && top().inOpener && t) {
      // Re-collapse after joining: a stripped attribute line must leave no trace (an extra space) in the identity.
      top().text = normalizeOwnerText(`${top().text} ${stripInteractionForIdentity(t)}`);
      top().full = normalizeOwnerText(`${top().full} ${t}`);
      top().ctxFull = normalizeOwnerText(`${top().ctxFull} ${t}`);
    } else if (top().kind === "brace" && top().attrHost && t) {
      // Audit r13-11: a multi-line attribute object (`style={{` ... `}}>`) inside an opener: its lines belong to the
      // brace, but the element's interaction context must read them (`pointerEvents: 'none'`).
      top().attrHost.ctxFull = normalizeOwnerText(`${top().attrHost.ctxFull} ${t}`);
    }
    lineOwners.set(l.line, owner);
    (owner.owned ||= []).push(normalizeOwnerText(t));
    // 3. What the line leaves open for the following lines.
    const cur = top();
    if (!elem && cur.kind === "markup" && cur.inOpener) {
      const body = t.replace(/=>/g, "  ");
      const gt = body.indexOf(">");
      if (gt !== -1) {
        if (body[gt - 1] === "/" || new RegExp(`</\\s*${escapeOwnerRe(cur.closeTag)}\\s*>`).test(body.slice(gt))) stack.pop();
        else cur.inOpener = false;
      }
    }
    if (elem) {
      if (isUnclosedMarkupOpener(t)) {
        elem.inOpener = true;
        elem.closeTag = tags[tags.length - 1][1];
        stack.push(elem);
      } else if (opensMarkupContainer(t, first)) {
        elem.closeTag = first[1];
        stack.push(elem);
      }
    }
    if (/\{\s*$/.test(t)) {
      const host = top().kind === "markup" && top().inOpener ? top() : top().kind === "brace" ? top().attrHost : null;
      stack.push(newNode(top(), { kind: "brace", group: `{${t}`, attrHost: host || null }));
    }
  }
  return { root, lineOwners };
}

/** Gives a subtree identities that match nothing on the other side; `pool` collects its markup elements for re-pairing. */
function assignUnmatchedOwnerIds(node, nextId, side, pool) {
  const work = [node];
  while (work.length > 0) {
    const n = work.pop();
    n.id = `${side}\u0002${nextId()}`;
    n.unpaired = true;
    if (n.kind === "markup" && pool) pool.push(n);
    for (let i = n.children.length - 1; i >= 0; i--) work.push(n.children[i]);
  }
}

/**
 * Pairs the children of two matched owners and gives each pair one identity; see the comment above OWNER_TAG_RE.
 * Iterative: `work` holds the [oldKids, newKids] lists still to match. Unpaired elements land in `pools`.
 */
function matchOwnerChildren(oldKids, newKids, nextId, pools) {
  const work = [[oldKids, newKids]];
  while (work.length > 0) {
    const [oKids, nKids] = work.pop();
    const groups = new Map();
    const groupOf = (g) => {
      if (!groups.has(g)) groups.set(g, { o: [], n: [] });
      return groups.get(g);
    };
    for (const c of oKids) groupOf(c.group).o.push(c);
    for (const c of nKids) groupOf(c.group).n.push(c);
    for (const { o, n } of groups.values()) {
      const countBy = (list) => {
        const m = new Map();
        for (const c of list) m.set(c.text, (m.get(c.text) || 0) + 1);
        return m;
      };
      const oc = countBy(o);
      const nc = countBy(n);
      const nByText = new Map();
      for (const c of n) if (nc.get(c.text) === 1) nByText.set(c.text, c);
      const pairs = [];
      const nUsed = new Set();
      const oLeft = [];
      for (const x of o) {
        if (oc.get(x.text) === 1 && nc.get(x.text) === 1) {
          const y = nByText.get(x.text);
          nUsed.add(y);
          pairs.push([x, y]);
        } else {
          oLeft.push(x);
        }
      }
      const nLeft = n.filter((c) => !nUsed.has(c));
      if (oLeft.length === nLeft.length) {
        oLeft.forEach((x, i) => pairs.push([x, nLeft[i]]));
      } else {
        for (const x of oLeft) assignUnmatchedOwnerIds(x, nextId, "old", pools?.old);
        for (const y of nLeft) assignUnmatchedOwnerIds(y, nextId, "new", pools?.new);
      }
      for (const [x, y] of pairs) {
        const id = `\u0003${nextId()}`;
        x.id = id;
        y.id = id;
        x.unpaired = false;
        y.unpaired = false;
        work.push([x.children, y.children]);
      }
    }
  }
}

/**
 * Deep signature of every node of `roots`, as small integers interned in `table` (shared by both sides, so equal
 * subtrees get equal numbers): the normalised opener text, every line the node owns, and its children's signatures.
 * Post-order and iterative, and each key holds only the node's own lines and child numbers, so the cost is linear.
 */
function assignDeepSignatures(roots, table) {
  const work = roots.map((n) => [n, false]);
  while (work.length > 0) {
    const [n, done] = work.pop();
    if (!done) {
      if (n.sig !== undefined) continue;
      work.push([n, true]);
      for (const c of n.children) work.push([c, false]);
      continue;
    }
    const key = `${n.kind}\u0001${n.full ?? ""}\u0001${(n.owned || []).join("\u0002")}\u0001${n.children.map((c) => c.sig).join(",")}`;
    if (!table.has(key)) table.set(key, table.size + 1);
    n.sig = table.get(key);
  }
}

/**
 * Audit r13-5: an element left unpaired on both sides whose whole subtree is unchanged (same deep signature: opener with
 * interaction attributes, every owned line, every descendant) was moved or wrapped as is, so it keeps one identity and
 * its children are matched under it. Only a signature unique among the unpaired elements of both sides pairs; anything
 * else keeps its fail-safe identity, and so does one whose stripped opener (interaction attributes removed) is shared by
 * another unpaired element on either side, which could be the same element with an attribute changed. Matching the opener alone is not enough (audit r13-6): with `<button disabled>Save`
 * deleted and `<button>Cancel` gaining `disabled`, the two `<button disabled>` openers would pair and hide the change.
 */
// Ancestor attributes that change what a descendant can do: a disabled fieldset, inert, aria-hidden, hidden, and inline
// style (pointer-events, visibility, display).
const OWNER_CONTEXT_ATTR_RE =
  /(^|\s)(?:v-bind:|bind:|:)?(?:disabled|aria-disabled|aria-hidden|inert|hidden|isdisabled|isinert|style|sx|css)(?:\s*=\s*(?:"[^"]*"|'[^']*'|\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}|[^\s>]+))?(?=[\s/>]|$)/gi;

/**
 * Audit r13-7: the interaction attributes and utilities of an element's markup ancestors inside the hunk, as one sorted
 * set (so a plain wrapper added or removed changes nothing, while a move into an `inert`, `aria-hidden`, `hidden`,
 * disabled-fieldset, `pointer-events-none` or `invisible` container does).
 */
/**
 * Audit r13-10: a utility that changes what an element's descendants can do (pointer-events-none, invisible / collapse,
 * hidden, any variant or arbitrary form). Layout utilities (flex, grid, relative, absolute, z-10, overflow-hidden) are
 * not a context: moving a link from a flex row into a grid column, or wrapping it in a relative div, is not a move
 * between interaction contexts.
 */
function isContextUtility(tok) {
  const c = classifyTailwindToken(tok);
  if (!c || !["pointer-events", "visibility", "display"].includes(c.property)) return false;
  return /(?:pointer-events-none|invisible|collapse|hidden|none)\]?!?$/.test(tok);
}

// Audit r13-10 / r13-11: an inline style that takes interaction away from descendants, as CSS (`pointer-events: none`)
// or a JSX / Vue style object (`pointerEvents: "none"`, `'pointer-events': 'none'`): pointer-events none, visibility
// hidden or collapse, display none. The keyword may sit anywhere in the value up to the next top-level `,`, `;` or `}`,
// so a ternary (`busy ? 'none' : 'auto'`) or a breakpoint object (`{ xs: 'none', md: 'block' }`) counts.
const CONTEXT_STYLE_KEY_RE = /(?<![\w-])(pointer-?events|visibility|display)['"]?\s*:/gi;
/**
 * Audit r13-12: the context declarations of a style value (`display: open ? 'block' : 'none'`), normalised, so the
 * context token names only them and a color or padding edit beside them leaves the context unchanged.
 */
function styleContextDecls(value) {
  const out = [];
  const v = String(value);
  CONTEXT_STYLE_KEY_RE.lastIndex = 0;
  for (const m of v.matchAll(CONTEXT_STYLE_KEY_RE)) {
    let depth = 0;
    let quote = null;
    let i = m.index + m[0].length;
    for (; i < v.length; i++) {
      const ch = v[i];
      if (quote) {
        if (ch === "\\") i++;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
      else if (ch === "{" || ch === "(" || ch === "[") depth++;
      else if (ch === "}" || ch === ")" || ch === "]") {
        if (depth === 0) break;
        depth--;
      } else if ((ch === "," || ch === ";") && depth === 0) break;
    }
    const val = v.slice(m.index + m[0].length, i);
    const re = /^visibility$/i.test(m[1]) ? /\b(?:hidden|collapse)\b/i : /\bnone\b/i;
    if (re.test(val)) out.push(`${m[1].toLowerCase().replace("-", "")}: ${normalizeOwnerText(val).replace(/["'`]/g, "'")}`);
  }
  return out;
}

/**
 * The value of the attribute whose `=` is at or after `from` in `s`: a quoted string, a balanced `{...}` expression or a
 * bare word. `complete` is false when the value runs past the text (a multi-line object cut at the line's end).
 */
function attrValueAt(s, from) {
  let i = s.indexOf("=", from);
  if (i === -1) return { value: "", complete: true };
  i++;
  while (i < s.length && /\s/.test(s[i])) i++;
  const start = i;
  const ch = s[i];
  if (ch === '"' || ch === "'") {
    const close = s.indexOf(ch, i + 1);
    return close === -1 ? { value: s.slice(start), complete: false } : { value: s.slice(start, close + 1), complete: true };
  }
  if (ch === "{") {
    let depth = 0;
    let quote = null;
    for (; i < s.length; i++) {
      const c = s[i];
      if (quote) {
        if (c === "\\") i++;
        else if (c === quote) quote = null;
      } else if (c === '"' || c === "'" || c === "`") quote = c;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) return { value: s.slice(start, i + 1), complete: true };
    }
    return { value: s.slice(start), complete: false };
  }
  const m = /^[^\s>]*/.exec(s.slice(i));
  return { value: m[0], complete: true };
}

/**
 * The context attribute tokens of `text`: a style / sx / css attribute counts only when its value holds a context
 * declaration (styleContextDecls), or when the value is cut short or empty here (fail-safe: its body is not visible).
 */
function contextAttrTokens(text, push) {
  const s = String(text);
  OWNER_CONTEXT_ATTR_RE.lastIndex = 0;
  for (const m of s.matchAll(OWNER_CONTEXT_ATTR_RE)) {
    const raw = m[0].trim();
    const styleAttr = /^((?:v-bind:|bind:|:)?(?:style|sx|css))\b/i.exec(raw);
    if (styleAttr) {
      const at = m.index + m[1].length + styleAttr[1].length;
      if (!/^\s*=/.test(s.slice(at))) continue;
      const { value, complete } = attrValueAt(s, at);
      const blank = /^\{[\s{}]*\}$/.test(value);
      const decls = complete && !blank ? styleContextDecls(value) : null;
      if (decls && decls.length === 0) continue;
      // Only the context declarations name the token; a value cut short or empty here keeps its whole text (fail-safe).
      push(`a:${decls ? `${styleAttr[1]}={${[...new Set(decls)].sort().join("; ")}}` : normalizeOwnerText(`${styleAttr[1]}=${value}`)}`.toLowerCase());
      continue;
    }
    push(`a:${normalizeOwnerText(m[0]).toLowerCase()}`);
  }
}

function ancestorInteractionContext(node) {
  return ancestorContextList(node).join("\u0001");
}

/** The interaction tokens one markup element gives its descendants: its context attributes and utilities. */
function ownContextTokens(a) {
  if (a.ownCtx) return a.ownCtx;
  const toks = [];
  if (a.kind === "markup" && a.full) {
    const full = a.ctxFull ?? a.full;
    contextAttrTokens(full, (t) => toks.push(t));
    for (const tok of full.match(/[^\s"'`{}<>=]+/g) || []) if (isContextUtility(tok)) toks.push(`t:${tok}`);
  }
  a.ownCtx = toks;
  return toks;
}

/**
 * Audit r13-11: the sorted context tokens of a node's ancestors, memoized per node (`actx`), so deep nesting (thousands
 * of unclosed openers) costs one pass over the tree instead of one walk to the root per element.
 */
function ancestorContextList(node) {
  if (node.actx) return node.actx;
  const chain = [];
  let a = node;
  for (; a && !a.actx; a = a.parent) chain.push(a);
  let acc = a ? a.actx : [];
  for (let k = chain.length - 1; k >= 0; k--) {
    const n = chain[k];
    const p = n.parent;
    const own = p ? ownContextTokens(p) : [];
    n.actx = own.length === 0 || own.every((t) => acc.includes(t)) ? acc : [...new Set([...acc, ...own])].sort();
    acc = n.actx;
  }
  return node.actx;
}

/** Index of the `>` that ends the opener starting at `start` (outside quotes and braces), or the text's length. */
function openerEndAt(s, start) {
  let depth = 0;
  let quote = null;
  let i = start + 1;
  for (; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "{") depth++;
    else if (ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === ">" && depth === 0 && s[i - 1] !== "=") break;
  }
  return Math.min(i, s.length);
}

/** The interaction-context tokens one opener gives its children, as ancestorInteractionContext encodes them. */
function openerContextTokens(opener) {
  const toks = [];
  contextAttrTokens(opener, (t) => toks.push(t));
  for (const tok of opener.match(/[^\s"'`{}<>=]+/g) || []) if (isContextUtility(tok)) toks.push(`t:${tok}`);
  return toks;
}

/**
 * Audit r13-9: the interaction context `node` and its ancestors give their children, read from each element's own
 * opener only (a line's later siblings and text do not count), as a sorted token list. Memoised on the nodes, so a
 * hunk thousands of owners deep stays linear.
 */
function openerContextList(node) {
  if (!node) return [];
  if (node.octx) return node.octx;
  const chain = [];
  let a = node;
  for (; a && !a.octx; a = a.parent) chain.push(a);
  let acc = a ? a.octx : [];
  for (let k = chain.length - 1; k >= 0; k--) {
    const n = chain[k];
    let own = [];
    if (n.kind === "markup" && n.full) {
      const full = n.ctxFull ?? n.full;
      const st = full.indexOf("<");
      if (st !== -1) own = openerContextTokens(full.slice(st, openerEndAt(full, st) + 1));
    }
    n.octx = own.length === 0 ? acc : [...new Set([...acc, ...own])].sort();
    acc = n.octx;
  }
  return node.octx;
}

function openerInteractionContext(node) {
  return openerContextList(node).join("\u0001");
}

/**
 * Audit r13-9: every element opened on a changed line of one side, with its tag name, stripped identity and the
 * interaction context its ancestors give it: the line's own element takes its parent's, a later element on the line
 * adds the openers on that line still open before it (`<p inert><button>`).
 */
/**
 * Audit r13-12 (fail-safe): the classifier works from the diff text alone (it never reads the work tree or a git blob),
 * so a hunk that starts inside a multi-line `style={{` / `sx={{` / `:style="{` object cannot see the attribute that owns
 * its lines. A side whose braces close below the hunk's start, on a line that ends such an object (`}}`, `}}>` or a Vue
 * `}"`), before any markup opener, began inside one: a changed line above that close setting display, visibility or
 * pointer-events is reported, whatever its value.
 * Audit r13-13: only a key at the object's top level, or nested only under selector-like keys (`'&:hover'`, `':focus'`,
 * `'@media ...'`), counts; `grid: { display: false }` in an inline Chart.js `options={{` object is not a style.
 */
function styleObjectAboveHunk(stream) {
  let depth = 0;
  // One entry per `{` opened inside the hunk: whether its key is selector-like (`'&:hover': {`, `'@media (x)': {`).
  const stack = [];
  let plain = 0; // entries of `stack` that are not selector-like
  const changed = [];
  const keyRe = /(?:^|[\s{,'"])(pointer-?events|visibility|display)['"]?\s*:/gi;
  for (const l of stream) {
    const t = String(l.text ?? "").trim();
    if (/^<[A-Za-z]/.test(t)) return null;
    const keyAt = new Map();
    if (l.kind !== " ") for (const m of t.matchAll(keyRe)) keyAt.set(m.index + m[0].indexOf(m[1]), m[1]);
    let quote = null;
    for (let i = 0; i <= t.length; i++) {
      if (plain === 0 && keyAt.has(i)) {
        changed.push({ line: l.line, side: l.kind === "-" ? "removed" : "added", property: keyAt.get(i), text: t });
        keyAt.clear();
      }
      if (i === t.length) break;
      const ch = t[i];
      if (quote) {
        if (ch === "\\") i++;
        else if (ch === quote) quote = null;
      } else if (ch === "'" || ch === "`" || (ch === '"' && !/^\}"/.test(t.slice(i - 1)))) quote = ch;
      else if (ch === "{") {
        depth++;
        // A bounded look-back keeps a line of many braces linear.
        // A computed key (`[theme.breakpoints.up('md')]: {`) is a breakpoint and counts as selector-like.
        const before = t.slice(Math.max(0, i - 200), i);
        const key = /(?:^|[\s{,])(?:(['"`])([^'"`]*)\1|([\w$-]+)|(\[.*\]))\s*:\s*$/.exec(before);
        const name = key ? (key[2] ?? key[3] ?? key[4]) : "";
        // Audit r13-14: a keyless conditional object (`...(open && {`, `cond ? {`, `: {`) merges into its parent, so it
        // is transparent like a selector. A bare call argument (`setStyle({`) is not.
        const sel =
          (!key && /(?:\?|&&|\|\||:)\s*$/.test(before)) || /^\s*(?:&|:|@|\.|#|\[|>|~|\+)/.test(name) || name.includes("&");
        stack.push(sel);
        if (!sel) plain++;
      } else if (ch === "}") {
        depth--;
        if (stack.length && !stack.pop()) plain--;
      }
    }
    if (depth < 0) {
      if (!/^\}(?:\}|\s*["'])(?=[\s/>]|$)/.test(t)) return null;
      return changed[0] || null;
    }
  }
  return null;
}

function changedLineElements(stream, tree) {
  const out = [];
  const tagRe = /<(\/?)([A-Za-z][\w.:-]*)/g;
  // Audit r13-20: an unpaired owner's nearest paired ancestor (cached per node, so linear); a paired owner is its own.
  const anchorOf = (n) => {
    const path = [];
    let a = n;
    while (a && a.unpaired && a.anchor === undefined) {
      path.push(a);
      a = a.parent;
    }
    const top = a?.unpaired ? a.anchor : a;
    for (const p of path) p.anchor = top;
    return n?.unpaired ? n.anchor : n;
  };
  for (const l of stream) {
    if (l.kind === " ") continue;
    const t = String(l.text ?? "").trim();
    const node = tree.lineOwners.get(l.line);
    if (!node || node.kind !== "markup" || node.line !== l.line) continue;
    const openStarts = new Set(markupTagsOnLine(t).map((m) => m.index));
    const base = openerContextList(node.parent);
    const stack = [];
    let ctx = base;
    tagRe.lastIndex = 0;
    let m;
    while ((m = tagRe.exec(t))) {
      if (m[1]) {
        const j = stack.map((e) => e.name).lastIndexOf(m[2]);
        if (j !== -1) {
          stack.length = j;
          ctx = stack.length ? stack[stack.length - 1].ctx : base;
        }
        continue;
      }
      if (!openStarts.has(m.index)) continue;
      const end = openerEndAt(t, m.index);
      // A multi-line opener continues past the line: its whole text is the owner's (the line's first element).
      let opener = t.slice(m.index, end + 1);
      if (end >= t.length && node.full) {
        const full = node.ctxFull ?? node.full;
        const st = full.indexOf("<");
        if (st !== -1) opener = full.slice(st, openerEndAt(full, st) + 1);
      }
      const ident = markupTagIdentityAt(t, m.index);
      // Audit r13-11: the identity without its tag name, so `<a href="/x">Go` and `<Link href="/x">Go` match.
      const sident = ident.replace(/^<[A-Za-z][\w.:-]*/, "<");
      const fp = stack.length && stack[0].owner ? node : node.parent;
      // Audit r13-20: for the text-flip backstop only, the flip parent when it paired across the sides, else (`u`) its
      // nearest paired ancestor: a renamed wrapper or an `<li>` beside an added one leaves its children no shared parent.
      // An unpaired parent with no paired markup ancestor keeps its own (one-sided) identity. `aqid` adds the parent's
      // own line without its tag name, which tells apart unpaired siblings renamed alike (many `div` -> `Box`).
      const anchored = fp?.unpaired && anchorOf(fp)?.kind === "markup";
      const apid = anchored ? `u${anchorOf(fp).id}` : `p${fp?.id ?? ""}`;
      const aqid = anchored ? `${apid}\u0001${String(fp.text).replace(/^<[A-Za-z][\w.:-]*/, "<")}` : apid;
      out.push({
        name: m[2],
        ident,
        sident,
        ctx: ctx.join("\u0001"),
        line: l.line,
        interactive: elementInteractivity(m[2], opener),
        editable: CONTENT_EDITABLE_RE.test(opener),
        // Audit r13-12: the owner identity of the line's parent, shared across the sides when the parent paired.
        pid: node.parent?.id ?? "",
        // Audit r13-19: for the text-flip backstop only, an element written inside the line owner's still-open opener
        // (`<footer><span>Save</span>`) sits in the owner, not in the owner's parent.
        fpid: fp?.id ?? "",
        apid,
        aqid,
      });
      const selfClosing = t[end - 1] === "/" || OWNER_VOID_TAGS.has(m[2].toLowerCase());
      if (!selfClosing) {
        const own = openerContextTokens(t.slice(m.index, end + 1));
        const next = own.length === 0 ? ctx : [...new Set([...ctx, ...own])].sort();
        stack.push({ name: m[2], ctx: next, owner: stack.length === 0 && m.index === 0 });
        ctx = next;
      }
      tagRe.lastIndex = Math.max(tagRe.lastIndex, end);
    }
  }
  return out;
}

/**
 * Audit r13-9 (fail-safe): an element whose opener was removed on one side and added on the other, with its class or
 * text edited too or written inline on another element's line, escapes the owner pairing. Elements of the changed
 * lines pair first by stripped identity in one context, then by tag name in one context (a reflow, a wrap without an
 * interaction attribute, a class rename). A leftover is a move into another interaction context when the other side
 * holds leftovers of its tag name only in other contexts; with no leftover counterpart, it is compared against every
 * changed element of that name on the other side, and reported unless all of them share its context.
 */
/**
 * Audit r13-10 / r13-11: whether an element is interactive by itself: true for button, a[href] (or xlink:href), area[href],
 * input, select, textarea, summary, details, label, video / audio with controls, a contenteditable element or any element
 * with an event handler or tabindex; false for another lower-case HTML tag; null for a component (`Button`, `Link`),
 * whose behaviour is unknown.
 */
const INTERACTIVE_TAGS = new Set(["button", "input", "select", "textarea", "summary", "details", "label"]);
const CONTENT_EDITABLE_RE = /(?:^|\s)(?::|v-bind:)?content[Ee]ditable(?!\s*=\s*(?:["']false["']|\{\s*false\s*\}|false\b))(?=[\s=/>]|$)/;
// Audit r13-12: tags whose built-in interactivity turns on an attribute's presence (href, controls).
const ATTR_INTERACTIVE_TAGS = new Set(["a", "area", "video", "audio"]);
const HREF_ATTR_RE = /(?:^|\s)(?::|v-bind:)?(?:xlink:href|xlinkHref|href)\b/;
function elementInteractivity(name, opener) {
  const o = String(opener || "");
  if (/(?:^|[\s<])(?:on[A-Z][A-Za-z]*|onclick|onkeydown|onkeyup|onchange|oninput|onsubmit|@[\w.:-]+|v-on:[\w.:-]+|on:[\w.:-]+|tabindex|tabIndex)\s*=/.test(o)) return true;
  if (CONTENT_EDITABLE_RE.test(o)) return true;
  if (!/^[a-z]/.test(name) || name.includes("-")) return null;
  const n = name.toLowerCase();
  if (INTERACTIVE_TAGS.has(n)) return true;
  if (n === "a" || n === "area") return HREF_ATTR_RE.test(o);
  if (n === "video" || n === "audio") return /(?:^|\s)(?::|v-bind:)?controls\b/.test(o);
  return false;
}

function changedElementContextMoves(oldStream, newStream, oldTree, newTree, reported) {
  const olds = changedLineElements(oldStream, oldTree);
  const news = changedLineElements(newStream, newTree);
  if (olds.length === 0 || news.length === 0) return [];
  const moves = pairChangedElements(olds, news, reported);
  for (const item of interactivityTextFlips(olds, news, reported)) moves.push(item);
  return moves;
}

/**
 * Audit r13-12 (fail-safe backstop, after every pairing pass): the changed elements of each side by their text content
 * (the identity's text, interaction attributes already stripped) to their built-in interactivity. A text present on both
 * sides that only interactive elements carried on one side and only non-interactive ones on the other flipped, however
 * the passes above paired it: `href` moved from one link to its sibling, a button and a div that swapped, a link turned
 * span while a same-text span is deleted elsewhere. Components (unknown) count for neither; an empty text is skipped.
 * Reported once per text, unless a role change already names both of its lines.
 */
function interactivityTextFlips(olds, news, reported) {
  const textOf = (x) => {
    const gt = x.sident.indexOf(">");
    return gt === -1 ? "" : normalizeOwnerText(x.sident.slice(gt + 1).replace(/<[^>]*>/g, " ")).trim();
  };
  const roleOf = (x) => (x.editable ? true : x.interactive);
  const index = (list) => {
    const m = new Map();
    // Audit r13-22: each parent's ordinal among the parents of the changed elements under its anchor, in source order,
    // so unpaired sibling wrappers (or own-line list items) can be matched across the sides by position.
    const ord = (m.ord = new Map());
    for (const x of list) {
      if (!ord.has(x.apid)) ord.set(x.apid, new Map());
      const o = ord.get(x.apid);
      if (!o.has(String(x.fpid))) o.set(String(x.fpid), o.size);
    }
    for (const x of list) {
      const t = textOf(x);
      const r = roleOf(x);
      if (t === "") continue;
      if (!m.has(t)) m.set(t, { on: null, off: null, unknown: 0 });
      const e = m.get(t);
      // Audit r13-13: a component (`<Button>`, `<Link>`) carrying the text may keep its interactivity, so the text
      // cannot be said to flip (`<button>` -> `<Button>` beside a restyled same-text heading).
      // Audit r13-14: counted per side; only a component that appears or disappears can absorb the role, so a restyled
      // same-text `<Tooltip>` on both sides does not hide a link that turned span.
      if (r === null) {
        e.unknown++;
        continue;
      }
      if (r) {
        e.on ||= x;
        // Audit r13-19: every interactive element of the text, so one relabelled button does not exempt another that flipped.
        (e.ons ||= []).push(x);
      } else {
        e.off ||= x;
        // Audit r13-16: every non-interactive element of the text by tag and parent, counted.
        const k = `${x.name}\u0002${x.fpid}`;
        (e.offs ||= new Map()).set(k, (e.offs.get(k) || 0) + 1);
        // Audit r13-17: the parents holding a non-interactive element of the text (read only as the other side).
        (e.offPids ||= new Set()).add(String(x.fpid));
        // Audit r13-20: the same counts by tag and anchored parent, for the last two relabel keys.
        const ak = `${x.name}\u0002${x.apid}`;
        (e.aoffs ||= new Map()).set(ak, (e.aoffs.get(ak) || 0) + 1);
        const qk = `${x.name}\u0002${x.aqid}`;
        (e.qoffs ||= new Map()).set(qk, (e.qoffs.get(qk) || 0) + 1);
        const ap = (e.aParents ||= new Map());
        if (!ap.has(x.apid)) ap.set(x.apid, new Set());
        ap.get(x.apid).add(ord.get(x.apid).get(String(x.fpid)));
      }
    }
    return m;
  };
  const om = index(olds);
  const nm = index(news);
  // Audit r13-13: when the interactive side also holds a same-text non-interactive element, the text flipped only if
  // the side's count of interactive changed elements differs (a button relabelled to a restyled paragraph's text has not).
  // Audit r13-14: a relabel, not a global count: an old and a new interactive element with one tag, parent and opener
  // but different text. An unrelated button added elsewhere no longer balances a button that turned div.
  const opener = (x) => x.sident.slice(0, x.sident.indexOf(">") + 1);
  // Audit r13-20: the keys tried in order, each only when the one before found no counterpart on the other side. The
  // parent is the flip parent first, then the line's parent (an inline element's owner is itself changed, and a changed
  // owner such as an `<li>` beside an added one, or a renamed wrapper, does not always pair across the sides). Last, by
  // tag and parent without the opener (a relabel that also edited the class), only with as many interactive elements
  // of that key on each side and every same-text non-interactive element of the other side in place.
  const KEYS = [
    { key: (x) => `${x.name}\u0002${x.fpid}\u0002${opener(x)}`, pid: (x) => x.fpid },
    { key: (x) => `${x.name}\u0002${x.pid}\u0002${opener(x)}`, pid: (x) => x.pid },
    { key: (x) => `${x.name}\u0002${x.fpid}`, pid: (x) => x.fpid, strict: true },
    { key: (x) => `${x.name}\u0002${x.pid}`, pid: (x) => x.pid, strict: true },
    // Audit r13-20: last, tag, opener and anchored parent, so the children of a parent left unpaired on both sides (a
    // wrapper renamed `div` -> `Box`, an `<li>` beside an added one, either written on its own lines) still meet. Never
    // pairs a paired parent with an unpaired one. Since unpaired siblings share an anchor, only one interactive element
    // of the key on each side, and the stay-in-place count by the same parent key. First with the parent's own line
    // (wrappers renamed alike), then without it (a wrapper whose attributes changed too).
    {
      key: (x) => `${x.name}\u0002${x.aqid}\u0002${opener(x)}`,
      pid: (x) => x.aqid,
      strict: true,
      one: true,
      offs: "qoffs",
    },
    {
      key: (x) => `${x.name}\u0002${x.apid}\u0002${opener(x)}`,
      pid: (x) => x.apid,
      strict: true,
      one: true,
      offs: "aoffs",
    },
  ];
  // Audit r13-15: per element, not per diff: one relabel elsewhere no longer exempts every text. Per key, the count of
  // interactive changed elements and their texts on each side.
  const live = (list) =>
    KEYS.map(({ key }) => {
      const m = new Map();
      for (const x of list) {
        if (roleOf(x) !== true) continue;
        const k = key(x);
        if (!m.has(k)) m.set(k, { count: 0, texts: new Set() });
        const e = m.get(k);
        e.count++;
        e.el = x;
        e.texts.add(textOf(x));
      }
      return m;
    });
  const oldLive = live(olds);
  const newLive = live(news);
  // `x` was relabelled: the other side holds interactive elements under its key, none with its text, and either as many
  // of them or (audit r13-16) every same-text non-interactive element on the other side stayed in place (same tag and
  // parent, counted), so the text has no new non-interactive element for `x` to have turned into. A relabel beside an
  // added or deleted identical-opener sibling no longer reads as a flip into a restyled same-text heading.
  const stayed = (mineOffs, theirOffs) => {
    if (!theirOffs) return true;
    if (!mineOffs) return false;
    for (const [k, c] of theirOffs) if ((mineOffs.get(k) || 0) < c) return false;
    return true;
  };
  // Audit r13-20: depends only on the text and the direction, so computed once per text (linear overall).
  const stayedMemo = new Map();
  const stayedFor = (t, dir, mineIdx, theirIdx, offs = "offs") => {
    const k = `${offs}\u0002${dir}\u0002${t}`;
    if (!stayedMemo.has(k)) stayedMemo.set(k, stayed(mineIdx.get(t)[offs], theirIdx.get(t)[offs]));
    return stayedMemo.get(k);
  };
  // Audit r13-22: the ordinal sets of the same-text non-interactive elements under an anchor, compared once per text
  // and anchor pair (old against new, so symmetric in direction).
  const posMemo = new Map();
  const samePositions = (t, ap, bp) => {
    const k = `${t}\u0002${ap}\u0002${bp}`;
    if (!posMemo.has(k)) {
      const sa = om.get(t)?.aParents?.get(ap);
      const sb = nm.get(t)?.aParents?.get(bp);
      let eq = (sa?.size || 0) === (sb?.size || 0);
      if (eq && sa) for (const v of sa) if (!sb.has(v)) { eq = false; break; }
      posMemo.set(k, eq);
    }
    return posMemo.get(k);
  };
  const relabelled = (x, mine, theirs, mineIdx, theirIdx) => {
    const t = textOf(x);
    const dir = mine === oldLive ? "o" : "n";
    for (let i = 0; i < KEYS.length; i++) {
      const k = KEYS[i].key(x);
      const a = mine[i].get(k);
      const b = theirs[i].get(k);
      if (!a || !b) continue;
      if (b.texts.has(t)) return false;
      if (KEYS[i].strict) {
        if (a.count !== b.count || (KEYS[i].one && a.count !== 1)) return false;
        // Audit r13-21: unpaired siblings share an anchor, so a span that moved between two renamed wrappers (or
        // own-line list items) did not stay in place.
        // Audit r13-22: matched by parent ordinal under the anchor, not by parent: x and its counterpart sit at one
        // position, and the same-text non-interactive elements occupy the same positions on both sides, so a same-text
        // heading that stayed in a sibling wrapper no longer blocks the relabel.
        if (KEYS[i].one) {
          const pos = (idx, z) => idx.ord.get(z.apid)?.get(String(z.fpid));
          if (pos(mineIdx, x) !== pos(theirIdx, b.el)) return false;
          if (!(dir === "o" ? samePositions(t, x.apid, b.el.apid) : samePositions(t, b.el.apid, x.apid))) return false;
          // Audit r13-23: positions alone only for wrappers renamed alike (the parent's own line matches). A wrapper whose
          // own line changed keeps the r13-21 rule, so a card that lost its button while a new card is added in front
          // is still a flip.
          if (KEYS[i].offs !== "qoffs") {
            const only = (idx, z) => { const s = idx.get(t).aParents?.get(z.apid); return !s || (s.size === 1 && s.has(pos(idx, z))); };
            if (!only(mineIdx, x) || !only(theirIdx, b.el)) return false;
          }
        }
        return stayedFor(t, dir, mineIdx, theirIdx, KEYS[i].offs);
      }
      if (a.count === b.count) return true;
      // Audit r13-17: a same-text non-interactive element in x's own parent on the other side may be x itself turned
      // inert while a sibling of that text was deleted or added, so the counted stay-in-place test does not apply.
      // Audit r13-18: the other side only. One on x's own side is never x, so a deleted same-text hint beside x does not
      // make a flip into an element in another parent any likelier than the plain relabel control.
      if (theirIdx.get(t).offPids?.has(String(KEYS[i].pid(x)))) return false;
      return stayedFor(t, dir, mineIdx, theirIdx);
    }
    return false;
  };
  const out = [];
  for (const [t, o] of om) {
    const n = nm.get(t);
    if (!n || o.unknown !== n.unknown) continue;
    let mv = null;
    // Audit r13-19: the text is exempt only when every interactive element of it was relabelled (each checked once);
    // the first one that was not is the one reported.
    let x;
    if (o.on && !n.on && n.off && (x = o.off ? o.ons.find((e) => !relabelled(e, oldLive, newLive, om, nm)) : o.on))
      mv = { oldLine: x.line, newLine: n.off.line, gains: false, fromTag: x.name, toTag: n.off.name };
    else if (n.on && !o.on && o.off && (x = n.off ? n.ons.find((e) => !relabelled(e, newLive, oldLive, nm, om)) : n.on))
      mv = { oldLine: o.off.line, newLine: x.line, gains: true, fromTag: o.off.name, toTag: x.name };
    if (!mv || (reported.has(`o${mv.oldLine}`) && reported.has(`n${mv.newLine}`))) continue;
    reported.add(`o${mv.oldLine}`).add(`n${mv.newLine}`);
    out.push({ ...mv, role: true, flip: true, text: t.length > 60 ? `${t.slice(0, 57)}...` : t });
  }
  return out;
}

function pairChangedElements(olds, news, reported) {
  const anyCtx = [...olds, ...news].some((e) => e.ctx !== "");
  const cancel = (keyOf) => {
    const pool = new Map();
    for (const e of olds) {
      if (e.done) continue;
      const k = keyOf(e);
      if (!pool.has(k)) pool.set(k, []);
      pool.get(k).push(e);
    }
    for (const e of news) {
      if (e.done) continue;
      const list = pool.get(keyOf(e));
      if (list && list.length) {
        list.shift().done = true;
        e.done = true;
      }
    }
  };
  // Audit r13-11 / r13-12: an `<a>` or `<area>` that gains or loses its href, a `<video>` / `<audio>` that gains or loses
  // controls, or any element that becomes or stops being contenteditable is not the same element by identity or name.
  const roleKey = (e) => `${ATTR_INTERACTIVE_TAGS.has(e.name.toLowerCase()) ? e.interactive : ""}\u0000${e.editable}`;
  cancel((e) => `${e.ident}\u0000${e.ctx}\u0000${roleKey(e)}`);
  cancel((e) => `${e.name}\u0000${e.ctx}\u0000${roleKey(e)}`);
  const moves = [];
  // Audit r13-10 / r13-11: an element whose tag changed in one context, between an interactive one (button, a[href],
  // input, a handler or tabindex) and a non-interactive HTML tag (div, span), or an `<a>` that gained or lost its href.
  // Leftovers in one context pair first by identity without the tag name, then in order up to the shorter side; a
  // component (`Link`, interactivity unknown) takes part, so `a` -> `Link` consumes the `a`, but is not reported. An
  // element deleted or added when the other side has no leftover in its context is not a tag change.
  {
    const groupByCtx = (list) => {
      const m = new Map();
      for (const x of list) {
        if (x.done) continue;
        if (!m.has(x.ctx)) m.set(x.ctx, []);
        m.get(x.ctx).push(x);
      }
      return m;
    };
    const oG = groupByCtx(olds);
    const nG = groupByCtx(news);
    // An element whose tag-less identity appears on the other side in any context is that element (moved or renamed),
    // so the in-order pairing below must not hand it to an unrelated element.
    const oS = new Set(olds.filter((x) => !x.done).map((x) => x.sident));
    const nS = new Set(news.filter((x) => !x.done).map((x) => x.sident));
    const pair = (o, e) => {
      o.done = true;
      e.done = true;
      report(o, e);
    };
    // Whether pairing `o` with `e` changes built-in interactivity (contenteditable counts even on a component).
    const changes = (o, e) =>
      o.editable !== e.editable || (o.interactive !== null && e.interactive !== null && o.interactive !== e.interactive);
    const report = (o, e, gains) => {
      if (gains === undefined) {
        if (!changes(o, e)) return;
        gains = o.editable !== e.editable ? e.editable : e.interactive;
      }
      if (reported.has(`o${o.line}`) && reported.has(`n${e.line}`)) return;
      reported.add(`o${o.line}`).add(`n${e.line}`);
      moves.push({ oldLine: o.line, newLine: e.line, role: true, gains, fromTag: o.name, toTag: e.name });
    };
    for (const [ctx, ol] of oG) {
      const nl = nG.get(ctx);
      if (!nl) continue;
      const pool = new Map();
      for (const o of ol) {
        if (!pool.has(o.sident)) pool.set(o.sident, { list: [], at: 0 });
        pool.get(o.sident).list.push(o);
      }
      // Leftovers by parent and role, each with a cursor past taken ones, so the fail-safe lookup below stays linear.
      const byRole = (list) => {
        const m = new Map();
        for (const x of list) {
          const k = `${x.pid}\u0000${x.interactive}\u0000${x.editable}`;
          if (!m.has(k)) m.set(k, { list: [], at: 0 });
          m.get(k).list.push(x);
        }
        return m;
      };
      const oR = byRole(ol);
      const nR = byRole(nl);
      const changing = (idx, pid, ref) => {
        for (const interactive of [true, false, null]) {
          for (const editable of [false, true]) {
            if (!changes(ref, { interactive, editable })) continue;
            const b = idx.get(`${pid}\u0000${interactive}\u0000${editable}`);
            if (!b) continue;
            while (b.at < b.list.length && b.list[b.at].done) b.at++;
            if (b.at < b.list.length) return b.list[b.at];
          }
        }
        return null;
      };
      for (const e of nl) {
        if (e.done) continue;
        const b = pool.get(e.sident);
        if (!b) continue;
        while (b.at < b.list.length && b.list[b.at].done) b.at++;
        if (b.at >= b.list.length) continue;
        const o = b.list[b.at];
        // Audit r13-12 (fail-safe): an identity match across two parents loses to a leftover in the same parent whose
        // pairing changes interactivity (a button turned div while a copy of the div's text is deleted elsewhere).
        if (o.pid !== e.pid && !changes(o, e)) {
          const o2 = changing(oR, e.pid, e);
          if (o2) {
            pair(o2, e);
            continue;
          }
          const e2 = changing(nR, o.pid, o);
          if (e2) {
            pair(o, e2);
            continue;
          }
        }
        pair(o, e);
      }
      const ro = ol.filter((x) => !x.done && !nS.has(x.sident));
      const rn = nl.filter((x) => !x.done && !oS.has(x.sident));
      const k0 = Math.min(ro.length, rn.length);
      for (let k = 0; k < k0; k++) pair(ro[k], rn[k]);
      // Audit r13-12 (fail-safe): past the in-order pairs, an interactive leftover on the longer side reports the
      // interactivity its context lost or gained (two buttons replaced by one div, a link by two spans).
      if (k0 > 0 && ro.length !== rn.length) {
        const live = (list) => list.reduce((c, x) => c + (x.interactive === true ? 1 : 0), 0);
        const lost = live(ol) > live(nl);
        if (ro.length > rn.length) {
          if (lost) for (const x of ro.slice(k0)) if (x.interactive === true) report(x, rn[k0 - 1], false);
        } else if (!lost && live(nl) > live(ol)) for (const x of rn.slice(k0)) if (x.interactive === true) report(ro[k0 - 1], x, true);
      }
    }
  }
  // Nothing in the hunk sets an interaction context: no element can have moved between two.
  if (!anyCtx) return moves;
  const byName = (list) => {
    const m = new Map();
    for (const e of list) {
      if (!m.has(e.name)) m.set(e.name, []);
      m.get(e.name).push(e);
    }
    return m;
  };
  const oldAll = byName(olds);
  const newAll = byName(news);
  const oldLeft = byName(olds.filter((e) => !e.done));
  const newLeft = byName(news.filter((e) => !e.done));
  const cursor = new Map();
  const otherCtx = new Map();
  const check = (mine, theirLeft, theirAll, mineIsNew) => {
    const theirLeftAll = [...theirLeft.values()].flat();
    // Audit r13-11: the other side's leftovers by identity without the tag name, each with a cursor past taken ones.
    const bySident = new Map();
    for (const c of theirLeftAll) {
      if (!bySident.has(c.sident)) bySident.set(c.sident, { list: [], at: 0 });
      bySident.get(c.sident).list.push(c);
    }
    // With exactly one leftover on each side, those two pair when they share their text or their attributes.
    const lone =
      mine.reduce((k, x) => k + (x.done ? 0 : 1), 0) === 1 && theirLeftAll.reduce((k, x) => k + (x.done ? 0 : 1), 0) === 1;
    const parts = (x) => {
      const gt = x.sident.indexOf(">");
      return gt === -1 ? { attrs: x.sident.trim(), text: "" } : { attrs: x.sident.slice(0, gt).trim(), text: x.sident.slice(gt + 1).trim() };
    };
    for (const e of mine) {
      if (e.done) continue;
      // A cursor per name skips leftovers already taken, so thousands of same-name elements stay linear.
      const left = theirLeft.get(e.name) || [];
      let at = cursor.get(left) || 0;
      while (at < left.length && left[at].done) at++;
      cursor.set(left, at);
      let other = left[at] || null;
      if (!other) {
        const all = theirAll.get(e.name) || [];
        if (all.length === 0) {
          // Audit r13-10 / r13-11: no element of this tag name on the other side (`a` -> `Link`, `button` -> `Button`):
          // its counterpart is the other side's leftover with the same identity without the tag name, or the lone
          // leftover sharing its text or attributes. One in this element's context is a rename in place; with no
          // counterpart the element was deleted or added, not moved.
          const b = bySident.get(e.sident);
          if (b) while (b.at < b.list.length && b.list[b.at].done) b.at++;
          other = b && b.at < b.list.length ? b.list[b.at] : null;
          if (!other && lone) {
            const c = theirLeftAll.find((x) => !x.done);
            const pe = parts(e);
            const pc = c ? parts(c) : null;
            if (pc && ((pe.text !== "" && pe.text === pc.text) || (/\s/.test(pe.attrs) && pe.attrs === pc.attrs))) other = c;
          }
          if (!other) continue;
          other.done = true;
          e.done = true;
          if (other.ctx === e.ctx) continue;
          const mv = mineIsNew
            ? { oldLine: other.line, newLine: e.line, from: other.ctx, to: e.ctx }
            : { oldLine: e.line, newLine: other.line, from: e.ctx, to: other.ctx };
          if (reported.has(`o${mv.oldLine}`) && reported.has(`n${mv.newLine}`)) continue;
          reported.add(`o${mv.oldLine}`).add(`n${mv.newLine}`);
          moves.push(mv);
          continue;
        }
        if (!otherCtx.has(all)) otherCtx.set(all, new Map());
        const firstByCtx = otherCtx.get(all);
        if (firstByCtx.size === 0) for (const c of all) if (!firstByCtx.has(c.ctx)) firstByCtx.set(c.ctx, c);
        other = [...firstByCtx.entries()].find(([ctx]) => ctx !== e.ctx)?.[1] || null;
        if (!other) continue;
      } else {
        other.done = true;
      }
      e.done = true;
      const mv = mineIsNew
        ? { oldLine: other.line, newLine: e.line, from: other.ctx, to: e.ctx }
        : { oldLine: e.line, newLine: other.line, from: e.ctx, to: other.ctx };
      if (reported.has(`o${mv.oldLine}`) && reported.has(`n${mv.newLine}`)) continue;
      reported.add(`o${mv.oldLine}`).add(`n${mv.newLine}`);
      moves.push(mv);
    }
  };
  check(news, oldLeft, oldAll, true);
  check(olds, newLeft, newAll, false);
  return moves;
}

function pairUnchangedMovedOwners(pools, nextId) {
  const contextMoves = [];
  const table = new Map();
  assignDeepSignatures(pools.old, table);
  assignDeepSignatures(pools.new, table);
  const countBy = (list, keyOf) => {
    const m = new Map();
    for (const c of list) m.set(keyOf(c), (m.get(keyOf(c)) || 0) + 1);
    return m;
  };
  const oc = countBy(pools.old, (c) => c.sig);
  const nc = countBy(pools.new, (c) => c.sig);
  const ot = countBy(pools.old, (c) => c.text);
  const nt = countBy(pools.new, (c) => c.text);
  const nBySig = new Map();
  for (const c of pools.new) if (nc.get(c.sig) === 1) nBySig.set(c.sig, c);
  for (const x of pools.old) {
    if (!x.unpaired || oc.get(x.sig) !== 1 || nc.get(x.sig) !== 1) continue;
    // Another unpaired element with the same stripped opener could be this one with an interaction attribute changed.
    if (ot.get(x.text) !== 1 || nt.get(x.text) !== 1) continue;
    const y = nBySig.get(x.sig);
    if (!y || !y.unpaired) continue;
    // Moved unchanged into or out of an interaction-changing container: keep the fail-safe identities and report it,
    // since the element's own lines may carry nothing to report. Only an element whose opener was removed on one side
    // and added on the other moved; one on context lines on both sides stayed where it was (the parse of a string or
    // comment that looks like a tag can re-nest it), and a wrapper added around it reports its own attributes.
    const ctxOld = ancestorInteractionContext(x);
    const ctxNew = ancestorInteractionContext(y);
    if (ctxOld !== ctxNew && x.changed && y.changed) {
      contextMoves.push({ oldLine: x.line, newLine: y.line, from: ctxOld, to: ctxNew });
      continue;
    }
    const id = `\u0004${nextId()}`;
    x.id = id;
    y.id = id;
    x.unpaired = false;
    y.unpaired = false;
    matchOwnerChildren(x.children, y.children, nextId, null);
  }
  // Audit r13-8 / r13-9: an element that could not be paired because identical copies exist (`<li>Item</li>` twice) is
  // still a move when the number of its unpaired copies in one interaction context grows while another context loses
  // as many, and the opener of a copy involved changed on that side. Counts, not presence: one of two links moved into
  // an inert container that already holds a copy is a move too. A copy added or removed with no matching loss or gain
  // elsewhere is an addition or removal, which its own lines report.
  const reported = new Set(contextMoves.flatMap((mv) => [`o${mv.oldLine}`, `n${mv.newLine}`]));
  const leftover = (pool) => pool.filter((c) => c.unpaired && c.kind === "markup");
  const ctxOf = (c) => (c.ctx ??= ancestorInteractionContext(c));
  const byText = new Map();
  const group = (list, side) => {
    for (const c of list) {
      if (!byText.has(c.text)) byText.set(c.text, { old: new Map(), new: new Map() });
      const m = byText.get(c.text)[side];
      const ctx = ctxOf(c);
      if (!m.has(ctx)) m.set(ctx, []);
      m.get(ctx).push(c);
    }
  };
  group(leftover(pools.old), "old");
  group(leftover(pools.new), "new");
  // Changed copies first, so the reported lines are the ones the diff touched.
  const take = (list, side) => {
    const free = list.filter((c) => !reported.has(`${side}${c.line}`));
    return free.find((c) => c.changed) || free[0] || null;
  };
  for (const g of byText.values()) {
    if (g.old.size === 0 || g.new.size === 0) continue;
    const ctxs = new Set([...g.old.keys(), ...g.new.keys()]);
    const gains = [];
    const losses = [];
    for (const ctx of ctxs) {
      const d = (g.new.get(ctx)?.length || 0) - (g.old.get(ctx)?.length || 0);
      if (d > 0) gains.push({ ctx, left: d });
      else if (d < 0) losses.push({ ctx, left: -d });
    }
    let li = 0;
    for (const gain of gains) {
      while (gain.left > 0 && li < losses.length) {
        const loss = losses[li];
        const y = take(g.new.get(gain.ctx), "n");
        const x = take(g.old.get(loss.ctx), "o");
        gain.left--;
        loss.left--;
        if (loss.left === 0) li++;
        if (!x || !y || !(x.changed || y.changed)) continue;
        reported.add(`o${x.line}`).add(`n${y.line}`);
        contextMoves.push({ oldLine: x.line, newLine: y.line, from: loss.ctx, to: gain.ctx });
      }
    }
  }
  return contextMoves;
}

function annotateChangedLineOwners(oldStream, newStream, hunkContext) {
  const oldTree = buildOwnerTree(oldStream, hunkContext);
  const newTree = buildOwnerTree(newStream, hunkContext);
  let counter = 0;
  const nextId = () => ++counter;
  const pools = { old: [], new: [] };
  matchOwnerChildren(oldTree.root.children, newTree.root.children, nextId, pools);
  const contextMoves = pairUnchangedMovedOwners(pools, nextId);
  const reportedLines = new Set(contextMoves.flatMap((mv) => [`o${mv.oldLine}`, `n${mv.newLine}`]));
  for (const item of changedElementContextMoves(oldStream, newStream, oldTree, newTree, reportedLines)) contextMoves.push(item);
  const idOf = (tree) => (line) => tree.lineOwners.get(line)?.id ?? tree.root.id;
  // Audit r13-9: the interaction context of a line's owner element ("self", its ancestors) and of the elements written
  // inside it on its lines ("inner", the owner itself included), so elements paired across owners stay in one context.
  const ctxOf = (tree) => {
    const cache = new Map();
    return (line) => {
      const node = tree.lineOwners.get(line) || tree.root;
      let c = cache.get(node);
      if (!c) cache.set(node, (c = { self: openerInteractionContext(node.parent), inner: openerInteractionContext(node) }));
      return c;
    };
  };
  return { oldOwnerId: idOf(oldTree), newOwnerId: idOf(newTree), oldOwnerCtx: ctxOf(oldTree), newOwnerCtx: ctxOf(newTree), contextMoves };
}

/* ---------- Main Classifier Engine ---------- */

export function classifyVisualDiff(diffText, opts = {}) {
  const parsedFiles = parseUnifiedDiff(diffText);
  const changedFiles = [];
  const seenChanged = new Set();
  for (const f of parsedFiles) {
    if (!seenChanged.has(f.path)) {
      seenChanged.add(f.path);
      changedFiles.push(f.path);
    }
  }

  const scannedFiles = [];
  const ignoredFiles = [];
  const styleSurfaceFiles = [];
  const cssPropertyHits = [];
  const appearancePropertiesSet = new Set();
  const interactionProperties = [];
  const interactionAffectingReasons = [];
  const designTokenRefs = [];
  const structuralOrTailwindHits = [];
  let hunksAnalyzed = 0;

  for (const fileEntry of parsedFiles) {
    const fileMeta = classifyFileMetadata(fileEntry.path, opts);
    if (fileEntry.pointsTo) {
      interactionAffectingReasons.push(`${fileMeta.path}: a ${fileEntry.pointsTo} changed; what it now leads to is not in the diff (fail-safe)`);
    }
    if (fileMeta.ignored) {
      ignoredFiles.push({ path: fileMeta.path, reason: fileMeta.ignoredReason });
      continue;
    }
    scannedFiles.push(fileMeta.path);
    let fileHasActiveSignal = Boolean(fileEntry.isBinary || fileEntry.status === "added" || fileEntry.status === "deleted");

    for (const hunk of fileEntry.hunks) {
      hunksAnalyzed++;
      const oldStream = hunk.lines
        .filter((l) => l.kind === " " || l.kind === "-")
        .map((l) => ({ kind: l.kind, line: l.kind === "-" ? l.line : l.oldLine, text: l.text }));
      const newStream = hunk.lines
        .filter((l) => l.kind === " " || l.kind === "+")
        .map((l) => ({ kind: l.kind, line: l.kind === "+" ? l.line : l.newLine, text: l.text }));

      // Audit r13-12 (fail-safe): see styleObjectAboveHunk.
      if (fileMeta.isJsLikeFile || fileMeta.isMarkupFile || fileMeta.isVueFile || fileMeta.isSvelteFile) {
        const hit = styleObjectAboveHunk(oldStream) || styleObjectAboveHunk(newStream);
        if (hit) {
          interactionProperties.push({ file: fileMeta.path, line: hit.line, side: hit.side, kind: "style-object", property: hit.property, value: hit.text });
          interactionAffectingReasons.push(
            `${fileMeta.path}:${hit.line} '${hit.property}' changed inside a style object whose opener is above the hunk (fail-safe)`
          );
          fileHasActiveSignal = true;
        }
      }
      // One identity per owning rule, block or element, matched across the two sides (see buildOwnerTree).
      const { oldOwnerId, newOwnerId, oldOwnerCtx, newOwnerCtx, contextMoves } = annotateChangedLineOwners(oldStream, newStream, hunk.context);
      // Audit r13-7: an unchanged element moved into or out of an inert / aria-hidden / hidden / disabled /
      // pointer-events-none / invisible container changes what it can do even though none of its own lines does.
      for (const mv of contextMoves) {
        if (mv.role) {
          interactionProperties.push({
            file: fileMeta.path,
            line: mv.newLine,
            side: "added",
            kind: "element-role",
            property: "element-role",
            value: `${mv.fromTag} -> ${mv.toTag}`,
          });
          interactionAffectingReasons.push(
            mv.flip
              ? `${fileMeta.path}:${mv.newLine} the element with text "${mv.text}" ${mv.gains ? "gained" : "lost"} built-in interactivity (<${
                  mv.fromTag
                }> on line ${mv.oldLine} -> <${mv.toTag}>)`
              : `${fileMeta.path}:${mv.newLine} element changed from <${mv.fromTag}> (line ${mv.oldLine}) to <${mv.toTag}>, ${
                  mv.gains ? "gaining" : "losing"
                } built-in interactivity`
          );
          fileHasActiveSignal = true;
          continue;
        }
        const show = (ctx) => (ctx ? ctx.split("\u0001").map((t) => t.slice(2)).join(", ") : "none");
        interactionProperties.push({
          file: fileMeta.path,
          line: mv.newLine,
          side: "added",
          kind: "ancestor-context",
          property: "ancestor-context",
          value: show(mv.to),
        });
        interactionAffectingReasons.push(
          `${fileMeta.path}:${mv.newLine} element moved from line ${mv.oldLine} into a different interaction context (ancestors: ${show(mv.from)} -> ${show(mv.to)})`
        );
        fileHasActiveSignal = true;
      }
      const withOwner = (ev, ownerId, ownerCtx) => {
        const id = ownerId(ev.line);
        return { ...ev, ownerAnchor: id, ownerElement: id, ownerCtx: ownerCtx(ev.line) };
      };
      const oldEvents = analyzeStream(oldStream, fileMeta, hunk.context).map((ev) => withOwner(ev, oldOwnerId, oldOwnerCtx));
      const newEvents = analyzeStream(newStream, fileMeta, hunk.context).map((ev) => withOwner(ev, newOwnerId, newOwnerCtx));

      // Cancel lines that are whitespace-only moves inside the same owner (selector / block / context line) of the hunk.
      // A line moved under a different owner is a real change: `pointer-events: none` moved to another selector.
      const moveKey = (ev) => `${ev.ownerAnchor}\u0000${ev.rawTrimmed}`;
      const removedTrimmedCounts = new Map();
      for (const ev of oldEvents) {
        removedTrimmedCounts.set(moveKey(ev), (removedTrimmedCounts.get(moveKey(ev)) || 0) + 1);
      }
      const filteredNewEvents = [];
      const canceledTrimmed = new Map();
      for (const ev of newEvents) {
        const remCount = removedTrimmedCounts.get(moveKey(ev)) || 0;
        if (remCount > 0) {
          removedTrimmedCounts.set(moveKey(ev), remCount - 1);
          canceledTrimmed.set(moveKey(ev), (canceledTrimmed.get(moveKey(ev)) || 0) + 1);
        } else {
          filteredNewEvents.push(ev);
        }
      }
      const filteredOldEvents = [];
      for (const ev of oldEvents) {
        const canCount = canceledTrimmed.get(moveKey(ev)) || 0;
        if (canCount > 0) {
          canceledTrimmed.set(moveKey(ev), canCount - 1);
        } else {
          filteredOldEvents.push(ev);
        }
      }

      const activeEvents = [
        ...filteredOldEvents.map((e) => ({ ...e, side: "removed" })),
        ...filteredNewEvents.map((e) => ({ ...e, side: "added" })),
      ];

      for (const ev of activeEvents) {
        if (ev.cssDecls.length > 0 || ev.tokenRefs.length > 0 || ev.hasStructuralOrTw || ev.interactionTw.length > 0 || ev.interactionAttrs.length > 0) {
          fileHasActiveSignal = true;
        }
        if (ev.cssDecls.length > 0) {
          cssPropertyHits.push({
            file: fileMeta.path,
            line: ev.line,
            side: ev.side,
            properties: ev.cssDecls.map((d) => d.prop),
          });
          for (const decl of ev.cssDecls) {
            if (!INTERACTION_AFFECTING_PROPERTIES.has(decl.prop)) {
              appearancePropertiesSet.add(decl.prop);
            }
          }
        }

        if (ev.tokenRefs.length > 0) {
          for (const ref of ev.tokenRefs) {
            designTokenRefs.push({
              file: fileMeta.path,
              line: ev.line,
              side: ev.side,
              ref,
            });
          }
        }

        if (ev.hasStructuralOrTw) {
          structuralOrTailwindHits.push({
            file: fileMeta.path,
            line: ev.line,
            side: ev.side,
          });
        }
      }

      // Compute symmetric difference for interaction-affecting CSS decls, Tailwind utilities & markup attrs
      const oldCssInter = filteredOldEvents.flatMap((e) =>
        e.cssDecls.filter((d) => INTERACTION_AFFECTING_PROPERTIES.has(d.prop)).map((d) => ({ ...d, line: e.line, owner: e.ownerAnchor }))
      );
      const newCssInter = filteredNewEvents.flatMap((e) =>
        e.cssDecls.filter((d) => INTERACTION_AFFECTING_PROPERTIES.has(d.prop)).map((d) => ({ ...d, line: e.line, owner: e.ownerAnchor }))
      );
      // Keyed by owning selector/block too: the same declaration moved to another rule is an interaction change.
      const cssInterDiff = multisetSymmetricDiff(oldCssInter, newCssInter, (d) => `${d.owner}\u0000${d.prop}:${d.value}`);
      for (const decl of cssInterDiff.netRemoved) {
        interactionProperties.push({
          file: fileMeta.path,
          line: decl.line,
          side: "removed",
          kind: "css-property",
          property: decl.prop,
          value: decl.value,
        });
        interactionAffectingReasons.push(
          `${fileMeta.path}:${decl.line} CSS property '${decl.prop}' removed${decl.value ? ` (${decl.value})` : ""}`
        );
      }
      for (const decl of cssInterDiff.netAdded) {
        interactionProperties.push({
          file: fileMeta.path,
          line: decl.line,
          side: "added",
          kind: "css-property",
          property: decl.prop,
          value: decl.value,
        });
        interactionAffectingReasons.push(
          `${fileMeta.path}:${decl.line} CSS property '${decl.prop}' added${decl.value ? ` (${decl.value})` : ""}`
        );
      }

      // Compute symmetric difference for Tailwind interaction utilities & HTML/JSX interaction attrs
      // Keyed by element: the owner, then the element within the owner's lines (assignTagSlots, audit r13-8).
      const withTagIdents = (e, list) =>
        list.map((t) => ({ ...t, line: e.line, owner: e.ownerElement, ownerCtx: e.ownerCtx, tagIdents: list.tagIdents }));
      const oldTw = filteredOldEvents.flatMap((e) => withTagIdents(e, e.interactionTw));
      const newTw = filteredNewEvents.flatMap((e) => withTagIdents(e, e.interactionTw));
      assignTagSlots(oldTw, newTw);
      const twDiff = multisetSymmetricDiff(oldTw, newTw, (t) => `${t.slotKey}\u0000${t.property}:${t.token}`);
      for (const t of twDiff.netRemoved) {
        interactionProperties.push({
          file: fileMeta.path,
          line: t.line,
          side: "removed",
          kind: "tailwind-utility",
          property: t.property,
          value: t.token,
        });
        interactionAffectingReasons.push(
          `${fileMeta.path}:${t.line} Tailwind utility '${t.token}' (${t.property}) removed`
        );
      }
      for (const t of twDiff.netAdded) {
        interactionProperties.push({
          file: fileMeta.path,
          line: t.line,
          side: "added",
          kind: "tailwind-utility",
          property: t.property,
          value: t.token,
        });
        interactionAffectingReasons.push(
          `${fileMeta.path}:${t.line} Tailwind utility '${t.token}' (${t.property}) added`
        );
      }

      // Keyed by element identity: `disabled` moved from one <button> to its sibling is a change.
      const oldAttrs = filteredOldEvents.flatMap((e) => withTagIdents(e, e.interactionAttrs));
      const newAttrs = filteredNewEvents.flatMap((e) => withTagIdents(e, e.interactionAttrs));
      assignTagSlots(oldAttrs, newAttrs);
      const attrDiff = multisetSymmetricDiff(oldAttrs, newAttrs, (a) => `${a.slotKey}\u0000${a.raw}`);
      for (const a of attrDiff.netRemoved) {
        interactionProperties.push({
          file: fileMeta.path,
          line: a.line,
          side: "removed",
          kind: "markup-attribute",
          property: a.property,
          value: a.value,
        });
        interactionAffectingReasons.push(
          `${fileMeta.path}:${a.line} attribute '${a.property}' removed (${a.value})`
        );
      }
      for (const a of attrDiff.netAdded) {
        interactionProperties.push({
          file: fileMeta.path,
          line: a.line,
          side: "added",
          kind: "markup-attribute",
          property: a.property,
          value: a.value,
        });
        interactionAffectingReasons.push(
          `${fileMeta.path}:${a.line} attribute '${a.property}' added (${a.value})`
        );
      }
      if (cssInterDiff.netRemoved.length > 0 || cssInterDiff.netAdded.length > 0 || twDiff.netRemoved.length > 0 || twDiff.netAdded.length > 0 || attrDiff.netRemoved.length > 0 || attrDiff.netAdded.length > 0) {
        fileHasActiveSignal = true;
      }
    }
    if (fileMeta.isStyleSurface && fileHasActiveSignal) {
      styleSurfaceFiles.push(fileMeta.path);
    }
  }

  const cssPropCount = cssPropertyHits.length;
  const tokenRefCount = designTokenRefs.length;
  const styleSurfaceCount = styleSurfaceFiles.length;
  const structuralCount = structuralOrTailwindHits.length;

  const signals = {
    cssPropertyLines: { count: cssPropCount, weight: 3, score: cssPropCount * 3 },
    designTokenRefs: { count: tokenRefCount, weight: 2, score: tokenRefCount * 2 },
    styleSurfaceFiles: { count: styleSurfaceCount, weight: 3, score: styleSurfaceCount * 3 },
    structuralOrTailwindEdits: {
      count: structuralCount,
      weight: 1,
      cap: 10,
      score: Math.min(10, structuralCount),
    },
  };

  const score =
    signals.cssPropertyLines.score +
    signals.designTokenRefs.score +
    signals.styleSurfaceFiles.score +
    signals.structuralOrTailwindEdits.score;

  let bucket;
  if (interactionAffectingReasons.length > 0) {
    bucket = "interaction-affecting";
  } else if (score > 0) {
    bucket = "appearance-only";
  } else {
    bucket = "logic-only";
  }

  const appearanceOnly = bucket === "appearance-only";

  const recommendedChecks =
    bucket === "logic-only"
      ? ["skip-browser-runtime"]
      : bucket === "appearance-only"
      ? ["tokens", "design-md", "contrast", "visual-diff"]
      : ["tokens", "design-md", "contrast", "visual-diff", "runtime", "keyboard", "disabled-hover-cursor", "modal-stack", "hit-targets"];

  return {
    schema: "dsaf-diff-classifier/1",
    version: CLASSIFIER_VERSION,
    bucket,
    score,
    appearanceOnly,
    signals,
    interactionAffectingReasons,
    recommendedChecks,
    changedFiles,
    evidence: {
      scannedFiles,
      ignoredFiles,
      styleSurfaceFiles,
      cssPropertyHits,
      appearanceProperties: [...appearancePropertiesSet],
      interactionProperties,
      designTokenRefs,
      structuralOrTailwindHits,
      hunksAnalyzed,
    },
  };
}

export function renderClassifierMarkdown(report) {
  const lines = [
    `# DSAF Visual-Impact Diff Classification (v${report.version})`,
    "",
    `- **Bucket:** ${formatMdCodeSpan(report.bucket)}`,
    `- **Score:** ${report.score}`,
    `- **Appearance Only:** ${report.appearanceOnly ? "yes" : "no"}`,
    `- **Recommended Checks:** ${report.recommendedChecks.map((c) => formatMdCodeSpan(c)).join(", ")}`,
    `- **Changed Files:** ${report.changedFiles.length} (${report.evidence.scannedFiles.length} UI scanned, ${report.evidence.ignoredFiles.length} ignored)`,
    "",
    "| Signal | Count | Weight | Score |",
    "| --- | ---: | ---: | ---: |",
    `| CSS property lines (style context) | ${report.signals.cssPropertyLines.count} | ×${report.signals.cssPropertyLines.weight} | ${report.signals.cssPropertyLines.score} |`,
    `| Design token references | ${report.signals.designTokenRefs.count} | ×${report.signals.designTokenRefs.weight} | ${report.signals.designTokenRefs.score} |`,
    `| Style-surface files touched | ${report.signals.styleSurfaceFiles.count} | ×${report.signals.styleSurfaceFiles.weight} | ${report.signals.styleSurfaceFiles.score} |`,
    `| Structural tags / Tailwind edits (cap ${report.signals.structuralOrTailwindEdits.cap}) | ${report.signals.structuralOrTailwindEdits.count} | ×${report.signals.structuralOrTailwindEdits.weight} | ${report.signals.structuralOrTailwindEdits.score} |`,
  ];

  if (report.interactionAffectingReasons.length > 0) {
    lines.push("", "## Interaction-Affecting Reasons", "");
    for (const reason of report.interactionAffectingReasons) {
      lines.push(`- ${escMdProseInline(reason)}`);
    }
  }
  if (report.evidence.ignoredFiles.length > 0) {
    lines.push("", "## Ignored Non-UI Files", "", "| File | Reason |", "| --- | --- |");
    for (const ig of report.evidence.ignoredFiles) {
      lines.push(`| ${formatMdCodeSpan(ig.path, true)} | ${escMdProseCell(ig.reason)} |`);
    }
  }
  return lines.join("\n") + "\n";
}

/* ---------- Self-Test Suite ---------- */

// The self-test suite lives in classify-visual-diff-selftest.mjs and is loaded only for --self-test, so normal classify-diff runs never parse it.
async function runSelfTest() {
  let selfTest;
  try {
    selfTest = await import("./classify-visual-diff-selftest.mjs");
  } catch (err) {
    if (err?.code !== "ERR_MODULE_NOT_FOUND" || !String(err.message).includes("classify-visual-diff-selftest.mjs")) throw err;
    console.error("ERROR: dsaf classify-diff --self-test needs classify-visual-diff-selftest.mjs, and the self-test suites are not part of the published package. Run them from a repository checkout of cyberskill-official/dsaf.");
    return 2;
  }
  return selfTest.runSelfTest({
    CLASSIFY_MODULE_URL: import.meta.url,
    CLASSIFIER_VERSION,
    classifyVisualDiff,
    extractChangedFiles,
    runGitDiff,
  });
}

/* ---------- CLI Entry Point ---------- */

function printUsage() {
  console.log(cliUsage(
    "Usage: node skill/scripts/classify-visual-diff.mjs [--base <ref>] [--diff <file>] [--target <dir>] [--json] [--out <file>] [--self-test] [--help|-h]"
  ));
}

function assertNonFlagValue(val, flagName) {
  const s = String(val ?? "").trim();
  if (!s || (s !== "-" && (s.startsWith("--") || s === "-h"))) {
    throw new Error(`Invalid value '${val}' for ${flagName}.`);
  }
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({
      strict: true,
      allowPositionals: false,
      options: {
        base: { type: "string" },
        diff: { type: "string" },
        target: { type: "string" },
        json: { type: "boolean", default: false },
        out: { type: "string" },
        "self-test": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(2);
  }

  if (values.help) {
    printUsage();
    process.exit(0);
  }
  if (values["self-test"]) {
    process.exit(await runSelfTest());
  }

  try {
    if (values.base !== undefined && values.diff !== undefined) {
      throw new Error("Options '--base' and '--diff' are mutually exclusive.");
    }
    if (values.base !== undefined) assertNonFlagValue(values.base, "--base");
    if (values.diff !== undefined) assertNonFlagValue(values.diff, "--diff");
    if (values.target !== undefined) assertNonFlagValue(values.target, "--target");
    if (values.out !== undefined) assertNonFlagValue(values.out, "--out");
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(2);
  }

  const targetDir = resolve(values.target || ".");
  if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
    console.error(`ERROR: Target directory not found: ${escCtl(targetDir)}`);
    process.exit(2);
  }

  if (values.out !== undefined) {
    try {
      assertWritableOutputFile(values.out, "--out", { rootDir: targetDir });
    } catch (err) {
      console.error(`ERROR: ${safeErr(err)}`);
      process.exit(2);
    }
  }

  let diffText = "";
  try {
    if (values.diff !== undefined) {
      if (values.diff === "-") {
        const chunks = [];
        let totalBytes = 0;
        const buf = Buffer.allocUnsafe(65536);
        const eagainWait = new Int32Array(new SharedArrayBuffer(4));
        let eagainRetries = 0;
        while (true) {
          let bytesRead = 0;
          try {
            bytesRead = readSync(0, buf, 0, buf.length, null);
            eagainRetries = 0;
          } catch (err) {
            if (err?.code === "EAGAIN" || err?.code === "EWOULDBLOCK") {
              if (++eagainRetries > 200) throw err;
              Atomics.wait(eagainWait, 0, 0, 5);
              continue;
            }
            throw err;
          }
          if (bytesRead === 0) break;
          totalBytes += bytesRead;
          if (totalBytes > 20_000_000) {
            throw new Error("Stdin diff input exceeds 20 MB safety limit.");
          }
          chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
        }
        const rawBuf = Buffer.concat(chunks);
        const decoded = decodeSourceBytes(rawBuf);
        if (decoded === null) {
          throw new Error("Binary stdin diff input is not supported.");
        }
        diffText = decoded;
      } else {
        const diffAbs = resolve(values.diff);
        if (!existsSync(diffAbs)) {
          throw new Error(`Diff file not found: ${diffAbs}`);
        }
        const diffSt = statSync(diffAbs);
        if (!diffSt.isFile()) {
          throw new Error(`Diff path is not a regular file: ${diffAbs}`);
        }
        if (diffSt.size > 20_000_000) {
          throw new Error(`Diff file exceeds 20 MB safety limit (${diffSt.size} bytes): ${diffAbs}`);
        }
        const rawBuf = readFileSync(diffAbs);
        const decoded = decodeSourceBytes(rawBuf);
        if (decoded === null) {
          throw new Error(`Binary diff file is not supported: ${diffAbs}`);
        }
        diffText = decoded;
      }
    } else {
      diffText = runGitDiff(targetDir, values.base || "HEAD");
    }
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(2);
  }

  const report = classifyVisualDiff(diffText);
  const output = values.json ? JSON.stringify(report, null, 2) + "\n" : renderClassifierMarkdown(report);
  if (values.out !== undefined) {
    try {
      writeValidatedOutputFile(values.out, output, { label: "--out", rootDir: targetDir });
    } catch (err) {
      console.error(`ERROR: ${safeErr(err)}`);
      process.exit(errorExitCode(err));
    }
  }
  process.stdout.write(output);
  process.exit(0);
}

// main() is async only so --self-test can load its suite on demand; a top-level await would make this module
// asynchronous, and `require()` of an ES module fails for asynchronous modules.
if (isDirectCliEntry(import.meta.url)) main().catch((err) => process.nextTick(() => { throw err; }));
