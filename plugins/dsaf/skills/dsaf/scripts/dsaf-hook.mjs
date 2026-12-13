#!/usr/bin/env node
/**
 * DSAF — Edit-Time Agent Design Hook & Floor/Reflex Static Checker.
 * Zero external dependencies. Supports:
 * - `dsaf hook check <file-or-dir> [--tier floor|reflex|all] [--rtl] [--sarif <f>] [--github] [--report-unused-ignores] [--json]`
 * - `dsaf hook stdin [--tier floor|reflex|all] [--rtl] [--gate pre-edit|post-edit] [--ds-css <path>]` (PreToolUse / PostToolUse Edit|Write hook)
 * - `dsaf hook install [--agent claude|cursor|codex] [--gate pre-edit|post-edit|both] [--dir <project>] [--local]`
 */

import { createHash, createHmac, randomBytes } from "node:crypto";
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import vm from "node:vm";
import { threadId } from "node:worker_threads";
import { applyConfigRules, ignoreMatcher, isDsafGeneratedFile, loadConfig, loadEffectiveConfig } from "./config.mjs";
import { parseJobs, startWorkers, workerCount } from "./worker-pool.mjs";
import { escCtl, safeErr } from "./term-safe.mjs";
import { declarationVisitor, elementVisitor, fileScanRuleIds } from "./rule-api.mjs";
import { extractStylesheetDeclarations, onCustomRulesChange, syncCustomRules, withCustomRuleFile } from "./custom-rules.mjs";
import "./rules/index.mjs";
import { extractJsStyleObjectDeclarations } from "./js-style-objects.mjs";
import {
  applyCentralWaivers,
  applyIgnores,
  errorExitCode,
  loadWaivers,
  matchStarWildcard,
  assertWritableOutputFile,
  writeValidatedOutputFile,
  findGitRoot,
  runSafeGit,
  blankCssCustomPropDeclsPreservingLines,
  blankStyledTemplateCustomPropsPreservingLines,
  canStartJsTemplateLiteral,
  CI_REPORT_VERSION,
  cleanStyleBlockTextPreservingLines,
  cleanStyleBlockTextWithMapPreservingLines,
  computeJsOuterStringSpans,
  computeMarkupJsOuterStringSpans,
  endsWithGenericTaggedTemplate,
  exitAfterStdoutFlush,
  extractImportantStyleSurfacePreservingLines,
  extractRealStyleBlocks,
  extractStyledAttrsStyleValueSpans,
  findBalancedDelimEndSimple,
  findCssInJsTemplateRanges,
  findHardcodedColorFunctions,
  findSvelteStyleDirectives,
  findSvgBlockRanges,
  formatDenseOutput,
  formatGithubAnnotations,
  formatSarif,
  isDirectCliEntry,
  isRealOpenTagAttrPos as ciIsRealOpenTagAttrPos,
  isTokenizedColorFn,
  isNonCallHelperDecl,
  isTokenizedTwArbitraryColor,
  isValidJsObjKeyPos,
  maskCssQuotedStringsPreservingLines,
  maskCssUrlsPreservingLines,
  maskProseAndDocStringsPreservingLines,
  maskRangePreservingLines,
  normalizeJsCssQuoteEscapesPreservingOffsets,
  normalizeJsCssQuoteEscapesWithMap,
  unwrapStaticJsPropKey,
  offsetToLine as ciOffsetToLine,
  offsetToLineAndColumn,
  quotedEscLen,
  scanMarkupContexts,
  skipJsRegexInExpr,
  skipJsxElementIfAllowed,
  splitTopLevelCommas,
  stripCommentsPreservingLines,
  stripCssCommentsInTemplatePreservingLines,
  stripRawCssCommentsPreservingLines,
  stripTokenBlocksPreservingLines,
  stripTrailingTsCastEnd as ciStripTrailingTsCastEnd,
  transformStyleJsxCssSpansPreservingJs,
  applyGateProfile,
  assertGateProfile,
  parseRuleSet,
  DEFAULT_GATE_PROFILE,
  assertFailOn,
  failOnBlockingCount,
  parseSarifMaxResults,
  portableTargetPath,
  scanStaticImportsLinear,
  hasSortedSpanAt,
  mergeSortedSpans,
  EXIT_CODES_HELP,
} from "./ci-report.mjs";

const isUnusedOrUnknownIgnore = (f) =>
  Boolean(f && (f.ruleId === "dsaf/unused-ignore" || f.ruleId === "dsaf/waiver-malformed"));

function hasMergedSpanContaining(spans, s, e) {
  if (!spans || spans.length === 0) return false;
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const sp = spans[mid];
    if (s < sp[0]) hi = mid - 1;
    else if (s >= sp[1]) lo = mid + 1;
    else return e <= sp[1];
  }
  return false;
}

function buildIntervalTree(items, depth = 0) {
  if (!items || items.length === 0) return null;
  if (items.length <= 16 || depth >= 32) return { leaf: items };
  const pts = new Array(items.length * 2);
  for (let i = 0; i < items.length; i++) {
    pts[i * 2] = items[i].s;
    pts[i * 2 + 1] = items[i].e;
  }
  pts.sort((a, b) => a - b);
  const mid = pts[pts.length >> 1];
  const left = [];
  const right = [];
  const center = [];
  for (const it of items) {
    if (it.e < mid) left.push(it);
    else if (it.s > mid) right.push(it);
    else center.push(it);
  }
  if (left.length === items.length || right.length === items.length) return { leaf: items };
  return {
    mid,
    byStart: [...center].sort((a, b) => a.s - b.s),
    byEnd: [...center].sort((a, b) => b.e - a.e),
    left: buildIntervalTree(left, depth + 1),
    right: buildIntervalTree(right, depth + 1),
  };
}

function someIntervalContaining(node, sOff, eOff, cb) {
  while (node) {
    if (node.leaf) {
      for (const it of node.leaf) {
        if (sOff >= it.s && eOff <= it.e && cb(it.v)) return true;
      }
      return false;
    }
    if (sOff < node.mid) {
      for (const it of node.byStart) {
        if (it.s > sOff) break;
        if (eOff <= it.e && cb(it.v)) return true;
      }
      if (eOff < node.mid) node = node.left;
      else return false;
    } else {
      for (const it of node.byEnd) {
        if (it.e < eOff) break;
        if (sOff >= it.s && cb(it.v)) return true;
      }
      if (sOff > node.mid) node = node.right;
      else return false;
    }
  }
  return false;
}

function forEachIntervalContaining(node, sOff, eOff, cb) {
  someIntervalContaining(node, sOff, eOff, (v) => {
    cb(v);
    return false;
  });
}

export { maskCssQuotedStringsPreservingLines, scanStaticImportsLinear };

// A7: finding columns (1-based, UTF-16 code units), derived in one place instead of in every emitter.
// Emitters resolve `line` through offsetToLine() right before they push, so this wrapper remembers the last
// (line, column) and a column-tracked findings array stamps it on a pushed finding with that same line.
// Only surfaces as long as the raw file are trusted (the cleaners mask in place; anything else is not offset-true).
// Findings left without a column get the first non-blank character of their line in fillFindingColumns().
// ponytail: module state, valid for one synchronous scan at a time; an emitter that resolves two offsets on one
// line before pushing gets the later one. Pass { line, column } explicitly from that emitter if it ever matters.
let colRawLen = -1;
let colLastLine = 0;
let colLastCol = 0;
function offsetToLine(text, offset) {
  if (text.length === colRawLen && offset >= 0 && offset < colRawLen) {
    const { line, column } = offsetToLineAndColumn(text, offset);
    colLastLine = line;
    colLastCol = column;
    return line;
  }
  colLastLine = 0;
  return ciOffsetToLine(text, offset);
}
function columnTracked(list) {
  Object.defineProperty(list, "push", {
    value(...items) {
      for (const f of items) if (f.column === undefined && f.line === colLastLine) f.column = colLastCol;
      return Array.prototype.push.apply(this, items);
    },
  });
  return list;
}
function fillFindingColumns(raw, lists) {
  let starts = null;
  for (const list of lists) {
    for (const f of list) {
      let col;
      if (Number.isInteger(f.line) && f.line >= 1) {
        if (!starts) {
          starts = [0];
          for (let i = raw.indexOf("\n"); i !== -1; i = raw.indexOf("\n", i + 1)) starts.push(i + 1);
        }
        const ls = starts[f.line - 1];
        if (ls !== undefined) {
          const le = f.line < starts.length ? starts[f.line] - 1 : raw.length;
          let i = Number.isInteger(f.column) && f.column >= 1 ? ls + f.column - 1 : ls;
          while (i < le && raw.charCodeAt(i) <= 32) i++;
          if (i >= le) for (i = ls; i < le && raw.charCodeAt(i) <= 32; ) i++;
          if (i < le) col = i - ls + 1;
        }
      }
      if (col === undefined) delete f.column;
      else f.column = col;
    }
  }
}

const UI_EXTS = new Set([".css", ".scss", ".less", ".pcss", ".postcss", ".html", ".htm", ".tsx", ".jsx", ".ts", ".js", ".vue", ".svelte", ".astro", ".mdx"]);
// UI-looking source types the checker does not parse. They are reported as skipped, never silently "passed".
// `.sass` (indented syntax: no braces or semicolons) and `.styl` need a real parser; the masking scanners assume braces.
const UNSUPPORTED_UI_EXTS = new Set([".sass", ".styl", ".hbs", ".erb", ".php", ".twig", ".cshtml", ".razor", ".xhtml"]);

// Source dialects scanned through an existing path. Each projection keeps every offset (and so every line and column):
// characters are only swapped one for one or blanked to spaces, and newlines are never touched.
// Less is read as SCSS, PostCSS (.pcss, .postcss) as CSS, and MDX as Astro-style markup.
const DIALECT_SCAN_EXT = new Map([
  [".less", ".scss"],
  [".pcss", ".css"],
  [".postcss", ".css"],
  [".mdx", ".astro"],
]);
// At-rules that can be followed by `:` (`@page :first`) or that a Less variable must never shadow. Any other
// `@name` followed by `:` at the start of a statement is a Less variable definition.
const LESS_AT_RULE_NAMES = new Set([
  "media", "import", "supports", "font-face", "keyframes", "-webkit-keyframes", "-moz-keyframes", "-o-keyframes",
  "plugin", "namespace", "charset", "page", "layer", "container",
]);

/**
 * Project Less source onto SCSS with identical offsets: `@name: v` definitions become `$name: v`, `@name` references
 * `$name`, `@{name}` interpolation `#{name}`, and the `~` of `~"..."` escapes a space. Mixin and detached-ruleset calls,
 * statement-level function calls (`each(...)`), `:extend` statements, maps and detached rulesets (`@r: { ... }`),
 * mixin parameter lists and `when` guards are blanked. With `blankVarDefs`, variable definition statements are
 * blanked too (the edit-time scan reads them as definitions, not as usage). `restoreNames(text)` turns projected
 * names in a message back into Less spelling.
 */
export function projectLessAsScss(raw, { blankVarDefs = false } = {}) {
  const src = String(raw || "");
  const c = stripCommentsPreservingLines(src, { isCssOnly: true, allowJsx: false, filePath: "projection.less" });
  const out = src.split("");
  const n = c.length;
  // Only code characters are blanked, so comments (and the dsaf-ignore directives in them) survive.
  const blank = (a, b) => {
    for (let k = Math.max(0, a); k < b && k < n; k++) if (c[k] === src[k] && c[k] !== "\n" && c[k] !== "\r") out[k] = " ";
  };
  const atKeyword = new Set();
  const atRefs = [];
  const varNames = new Set();
  const blocks = [];
  let maskedDepth = 0;
  const skipSpace = (k, end) => {
    while (k < end && /\s/.test(c[k])) k++;
    return k;
  };
  // The matching `)` of the `(` at `open` (strings skipped), or -1.
  const closeParen = (open, end) => {
    let d = 0;
    let q = null;
    for (let k = open; k < end; k++) {
      const ch = c[k];
      if (q) {
        if (ch === "\\") k++;
        else if (ch === q || ch === "\n") q = null;
        continue;
      }
      if (ch === '"' || ch === "'") q = ch;
      else if (ch === "(") d++;
      else if (ch === ")" && --d === 0) return k;
    }
    return -1;
  };
  const handleStmt = (s, e, term) => {
    if (maskedDepth > 0) return false;
    const f = skipSpace(s, e);
    if (f >= e) return false;
    const txt = c.slice(f, e);
    const withTerm = term === ";" ? e + 1 : e;
    if (txt[0] === "@" && txt[1] !== "{" && txt[1] !== "@") {
      const m = /^@([A-Za-z_-][\w-]*)/.exec(txt);
      if (!m) return false;
      const name = m[1].toLowerCase();
      const after = txt.slice(m[0].length);
      if (!LESS_AT_RULE_NAMES.has(name) && /^\s*:/.test(after)) {
        if (term === "{") return true; // map or detached ruleset: blanked whole when its block closes
        varNames.add(m[1]);
        atKeyword.add(f);
        out[f] = "$";
        if (blankVarDefs) blank(f, withTerm);
        return false;
      }
      if (!LESS_AT_RULE_NAMES.has(name) && /^\s*\(/.test(after) && term !== "{") {
        blank(f, withTerm); // detached ruleset call `@r();`
        return false;
      }
      atKeyword.add(f);
      if (name === "import") {
        const p = skipSpace(f + m[0].length, e);
        if (c[p] === "(") {
          const pe = closeParen(p, e);
          if (pe !== -1) blank(p, pe + 1); // `@import (reference) "x";` options
        }
      }
      return false;
    }
    if (term !== "{") {
      // Mixin and namespace calls (`.m();`, `#ns > .m() !important;`), `&:extend(...)`, and statement-level calls
      // (`each(@list, { ... });`) are not declarations.
      if (/^[.#&]/.test(txt) || /^[A-Za-z_-][\w-]*\s*\(/.test(txt)) blank(f, withTerm);
      return false;
    }
    // Ruleset header: blank `when` guards and mixin parameter lists.
    let depth = 0;
    let q = null;
    for (let k = f; k < e; k++) {
      const ch = c[k];
      if (q) {
        if (ch === "\\") k++;
        else if (ch === q) q = null;
        continue;
      }
      if (ch === '"' || ch === "'") q = ch;
      else if (ch === "(") depth++;
      else if (ch === ")") depth = Math.max(0, depth - 1);
      else if (depth === 0 && /\s/.test(ch) && /^\s+when\b/.test(c.slice(k, k + 8))) {
        blank(k, e);
        e = k;
        break;
      }
    }
    for (const pm of c.slice(f, e).matchAll(/(?<!:)[.#][A-Za-z_-][\w-]*\s*\(/g)) {
      const open = f + pm.index + pm[0].length - 1;
      const close = closeParen(open, e);
      if (close !== -1) {
        blank(open, close + 1);
        if (blocks.length > 0) blocks[blocks.length - 1].hasMixinDef = true;
      }
    }
    return false;
  };
  let stmtStart = 0;
  let paren = 0;
  let q = null;
  let closeBraceAt = 0; // next `}` at or after the last lookup (-1: none left), so unclosed `@{` stays linear
  for (let i = 0; i < n; i++) {
    const ch = c[i];
    if (q) {
      if (ch === "\\") i++;
      else if (ch === q || (ch === "\n" && q !== "`")) q = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      if (i > 0 && c[i - 1] === "~") out[i - 1] = " ";
      q = ch;
      continue;
    }
    if (ch === "@") {
      atRefs.push(i);
      if (c[i + 1] === "{") {
        if (closeBraceAt !== -1 && closeBraceAt < i + 2) closeBraceAt = c.indexOf("}", i + 2);
        const close = closeBraceAt;
        if (close !== -1 && close - i < 256 && !/[;{\n]/.test(c.slice(i + 2, close))) i = close;
      }
      continue;
    }
    if (ch === "(") paren++;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    else if (paren === 0 && (ch === ";" || ch === "{" || ch === "}")) {
      if (ch === "}") {
        handleStmt(stmtStart, i, "}");
        const blk = blocks.pop();
        if (blk && blk.masked) {
          maskedDepth--;
          if (maskedDepth === 0) blank(blk.start, i + 1);
        } else if (blk && blk.hasMixinDef && /^#[A-Za-z_-][\w-]*\s*$/.test(c.slice(blk.start, blk.headerEnd))) {
          out[blk.start] = "%"; // a `#namespace { .mixin() { ... } }` emits no CSS: read it as a Sass placeholder, not an id
        }
      } else if (ch === "{") {
        const masked = handleStmt(stmtStart, i, "{");
        blocks.push({ masked: masked || maskedDepth > 0, start: skipSpace(stmtStart, i), headerEnd: i, hasMixinDef: false });
        if (masked || maskedDepth > 0) maskedDepth++;
      } else {
        handleStmt(stmtStart, i, ";");
      }
      stmtStart = i + 1;
    }
  }
  if (q === null) handleStmt(stmtStart, n, "");
  for (const i of atRefs) {
    if (atKeyword.has(i) || out[i] !== "@") continue;
    const next = c[i + 1];
    if (next === "{") out[i] = "#";
    else if (next === "@") out[i] = " ";
    else if (next && /[A-Za-z_-]/.test(next)) {
      out[i] = "$";
      const m = /^[A-Za-z_-][\w-]*/.exec(c.slice(i + 1, i + 200));
      if (m) varNames.add(m[0]);
    }
  }
  const text = out.join("");
  const restoreNames = (msg) =>
    String(msg).replace(/\$([A-Za-z_-][\w-]*)|#\{([A-Za-z_-][\w-]*)\}/g, (all, v, interp) =>
      v !== undefined ? (varNames.has(v) ? `@${v}` : all) : `@{${interp}}`
    );
  return { text, restoreNames };
}

const MDX_VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);

/**
 * Project MDX onto Astro-style markup with identical offsets, keeping the JSX and HTML elements and their prose
 * children and blanking what is Markdown or module code: YAML frontmatter, `import`/`export` blocks, fenced code
 * blocks, indented code blocks outside elements, inline code spans (their text becomes `x`, so an element whose only
 * content is code still has text), the content of `<code>` elements, autolinks (`<https://...>`), backslash escapes,
 * thematic breaks, and an opening `<` right after a word character (a type such as `Promise<object>` in prose, not an
 * element; `<br>` excepted). `{...}` expressions and HTML comments are kept, so `dsaf-ignore` directives written in
 * them still apply.
 */
export function projectMdxAsAstro(raw) {
  const s = String(raw || "");
  const n = s.length;
  const out = s.split("");
  const fill = (a, b, ch = " ") => {
    for (let k = Math.max(0, a); k < b && k < n; k++) if (out[k] !== "\n" && out[k] !== "\r") out[k] = ch;
  };
  const lineEnd = (k) => {
    const e = s.indexOf("\n", k);
    return e === -1 ? n : e;
  };
  // End (exclusive) of a JS expression opened by `{` at `open`, or -1. Scans share one step budget, so a file full of
  // unclosed `{` stays linear (past the budget, a `{` is read as text).
  let exprBudget = 32 * n + 100_000;
  const exprEnd = (open) => {
    let d = 0;
    const stack = [];
    let q = null;
    for (let k = open; k < n; k++) {
      if (--exprBudget < 0) return -1;
      const ch = s[k];
      if (q) {
        if (ch === "\\") k++;
        else if (q === "`" && ch === "$" && s[k + 1] === "{") {
          stack.push(d);
          d++;
          q = null;
          k++;
        } else if (ch === q) q = null;
        continue;
      }
      if (ch === "/" && s[k + 1] === "*") {
        const e = s.indexOf("*/", k + 2);
        if (e === -1) return -1;
        k = e + 1;
        continue;
      }
      if (ch === "/" && s[k + 1] === "/") {
        k = lineEnd(k) - 1;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") q = ch;
      else if (ch === "{") d++;
      else if (ch === "}") {
        d--;
        if (stack.length > 0 && d === stack[stack.length - 1]) {
          stack.pop();
          q = "`";
        } else if (d === 0) return k + 1;
      }
    }
    return -1;
  };
  // End (exclusive) of a tag opened at `open`, with quoted and `{...}` attribute values skipped, or -1.
  const tagEnd = (open) => {
    let q = null;
    for (let k = open + 1; k < n; k++) {
      const ch = s[k];
      if (q) {
        if (ch === q) q = null;
        continue;
      }
      if (ch === '"' || ch === "'") q = ch;
      else if (ch === "{") {
        const e = exprEnd(k);
        if (e === -1) return -1;
        k = e - 1;
      } else if (ch === ">") return k + 1;
      else if (ch === "<") return -1;
      else if (ch === "\n" && /^\n[ \t]*\r?\n/.test(s.slice(k, k + 64))) return -1;
    }
    return -1;
  };
  // Paragraph breaks (blank lines) in order, and a cache of the next backtick run of each length, so code-span lookups
  // stay linear in the file size.
  const breaks = [];
  for (const m of s.matchAll(/\n[ \t]*\r?(?=\n)/g)) breaks.push(m.index);
  let breakIdx = 0;
  const paragraphEnd = (k) => {
    while (breakIdx < breaks.length && breaks[breakIdx] < k) breakIdx++;
    return breakIdx < breaks.length ? breaks[breakIdx] : n;
  };
  const runCache = new Map();
  const nextRun = (run, k) => {
    const c0 = runCache.get(run);
    if (c0 && k >= c0.from && (c0.at === -1 || k <= c0.at)) return c0.at;
    const at = s.indexOf(run, k);
    runCache.set(run, { from: k, at });
    return at;
  };
  let i = 0;
  const fm = /^\uFEFF?---[ \t]*\r?\n/.exec(s);
  if (fm) {
    const close = /\r?\n---[ \t]*(?=\r?\n|$)/.exec(s.slice(fm[0].length));
    if (close) {
      i = fm[0].length + close.index + close[0].length;
      fill(0, i);
    }
  }
  let atLineStart = i === 0 || s[i - 1] === "\n";
  let depth = 0;
  while (i < n) {
    const ch = s[i];
    if (ch === "\n") {
      atLineStart = true;
      i++;
      continue;
    }
    if (atLineStart) {
      atLineStart = false;
      let j = i;
      while (j < n && (s[j] === " " || s[j] === "\t")) j++;
      const fence = /^(`{3,}|~{3,})/.exec(s.slice(j, j + 256));
      if (fence) {
        const mark = fence[1];
        let k = lineEnd(j);
        let end = n;
        while (k < n) {
          const ls = k + 1;
          const le = lineEnd(ls);
          const line = s.slice(ls, le).replace(/\r$/, "");
          if (new RegExp(`^[ \\t]*${mark[0] === "`" ? "`" : "~"}{${mark.length},}[ \\t]*$`).test(line)) {
            end = le;
            break;
          }
          k = le;
        }
        fill(i, end);
        i = end;
        continue;
      }
      if (depth === 0 && j === i && /^(?:import|export)[\s{*]/.test(s.slice(i, i + 7))) {
        const blankLine = /\n[ \t]*\r?\n/.exec(s.slice(i));
        const end = blankLine ? i + blankLine.index : n;
        fill(i, end);
        i = end;
        continue;
      }
      // An indented code block (CommonMark and MDX 1): outside elements, after a blank line, indented 4+ columns.
      if (depth === 0 && (j - i >= 4 || s.slice(i, j).includes("\t")) && j < lineEnd(j) && /(?:^|\n)[ \t]*\r?\n$/.test(s.slice(Math.max(0, i - 256), i))) {
        let end = lineEnd(j);
        while (end < n) {
          const nl = /^\n((?:    |\t)[^\n]*|[ \t]*\r?)(?=\n|$)/.exec(s.slice(end, end + 4096));
          if (!nl) break;
          end += nl[0].length;
        }
        fill(i, end);
        i = end;
        continue;
      }
      if (/^(?:-{3,}|\*{3,}|_{3,}|={3,})[ \t]*\r?$/.test(s.slice(j, lineEnd(j)))) {
        fill(j, lineEnd(j));
        i = lineEnd(j);
        continue;
      }
      i = j;
      continue;
    }
    if (ch === "\\" && i + 1 < n && /[!-/:-@[-`{-~]/.test(s[i + 1])) {
      fill(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === "`") {
      let L = 1;
      while (s[i + L] === "`") L++;
      const run = "`".repeat(L);
      let k = i + L;
      let close = -1;
      const paraEnd = paragraphEnd(i + L);
      while (k < paraEnd) {
        const at = nextRun(run, k);
        if (at === -1 || at >= paraEnd) break; // a code span does not cross a paragraph break
        if (s[at + L] !== "`" && s[at - 1] !== "`") {
          close = at;
          break;
        }
        k = at + L;
        while (s[k] === "`") k++;
      }
      if (close === -1) {
        i += L;
        continue;
      }
      fill(i, i + L);
      fill(i + L, close, "x");
      fill(close, close + L);
      i = close + L;
      continue;
    }
    if (ch === "{") {
      const e = exprEnd(i);
      if (e === -1) fill(i, i + 1);
      i = e === -1 ? i + 1 : e;
      continue;
    }
    if (ch === "<") {
      if (s.startsWith("<!--", i)) {
        const e = s.indexOf("-->", i + 4);
        i = e === -1 ? n : e + 3;
        continue;
      }
      const head = s.slice(i, i + 512);
      const auto = /^<(?:[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*|[^\s<>@/]+@[^\s<>]+)>/.exec(head);
      if (auto) {
        fill(i, i + auto[0].length);
        i += auto[0].length;
        continue;
      }
      const tm = /^<(\/?)([A-Za-z][\w.:-]*)?/.exec(head);
      const prev = i > 0 ? s[i - 1] : "";
      const isTagStart = tm && (tm[2] || s[i + tm[0].length] === ">");
      if (!isTagStart || (/[\w$]/.test(prev) && tm[1] !== "/" && !/^w?br$/i.test(tm[2] || ""))) {
        fill(i, i + 1);
        i++;
        continue;
      }
      const e = tagEnd(i);
      if (e === -1) {
        fill(i, i + 1);
        i++;
        continue;
      }
      const name = (tm[2] || "").toLowerCase();
      const closing = tm[1] === "/";
      const selfClosing = /\/\s*>$/.test(s.slice(i, e)) || MDX_VOID_TAGS.has(name);
      if (closing) depth = Math.max(0, depth - 1);
      else if (!selfClosing) depth++;
      i = e;
      if (name === "code" && !closing && !selfClosing) {
        const cm = /<\/code\s*>/i.exec(s.slice(i));
        if (cm) {
          fill(i, i + cm.index);
          i += cm.index;
        }
      }
      continue;
    }
    i++;
  }
  return out.join("");
}
const cmpPath = (a, b) => (a < b ? -1 : a > b ? 1 : 0); // code-point order: identical on every machine and locale

/**
 * Decode source bytes. UTF-8 (BOM stripped) and UTF-16 LE/BE (by BOM, or by NUL pattern when BOM-less) are decoded;
 * other content with NUL bytes is binary and returns null.
 */
export function decodeSourceBytes(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.toString("utf8", 3);
  const be = (b) => Buffer.from(b).swap16().toString("utf16le");
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.toString("utf16le", 2);
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return be(buf.subarray(2, buf.length - (buf.length % 2)));
  const head = buf.subarray(0, 8192);
  if (!head.includes(0)) return buf.toString("utf8");
  let evenNul = 0;
  let oddNul = 0;
  for (let i = 0; i < head.length; i++) if (head[i] === 0) i % 2 === 0 ? evenNul++ : oddNul++;
  const half = head.length / 2;
  if (oddNul > half * 0.6 && evenNul < half * 0.1) return buf.toString("utf16le");
  if (evenNul > half * 0.6 && oddNul < half * 0.1) return be(buf.subarray(0, buf.length - (buf.length % 2)));
  return null;
}

/** Run a synchronous function under a wall-clock budget (0 = no budget). Throws ERR_SCRIPT_EXECUTION_TIMEOUT. */
function runWithBudget(fn, ms) {
  if (!(ms > 0)) return fn();
  const key = "__dsafBudgetFn";
  globalThis[key] = fn;
  try {
    return vm.runInThisContext(`globalThis.${key}()`, { timeout: ms });
  } finally {
    delete globalThis[key];
  }
}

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
const SKIP_UI_RE_NO_DEMOS =
  /(\.test\.|\.spec\.|__tests__\/|(?:^|\/)(?:tests?|fixtures|__fixtures__|storybook-static|_audit|_vendor|vendor|docs\/status|public\/assets|static\/chunks|demos?|demo\d+|examples?|samples?|ios\/App\/App\/public|android\/app\/src\/main\/assets\/public|src-tauri\/target)\/|\.min\.(?:css|js)$|\.bundle\.(?:css|js|mjs)$)/i;
const SKIP_UI_RE_WITH_DEMOS =
  /(\.test\.|\.spec\.|__tests__\/|(?:^|\/)(?:tests?|fixtures|__fixtures__|storybook-static|_audit|_vendor|vendor|docs\/status|public\/assets|static\/chunks|ios\/App\/App\/public|android\/app\/src\/main\/assets\/public|src-tauri\/target)\/|\.min\.(?:css|js)$|\.bundle\.(?:css|js|mjs)$)/i;

function replaceTopLevelAmpersand(sel, parentSel) {
  const s = String(sel || "");
  let out = "";
  let quote = null;
  let br = 0;
  let replaced = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < s.length) {
        out += s[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
    } else if (ch === "\\" && i + 1 < s.length) {
      out += ch + s[++i];
    } else if (ch === "[") {
      br++;
      out += ch;
    } else if (ch === "]") {
      if (br > 0) br--;
      out += ch;
    } else if (ch === "&" && br === 0) {
      out += parentSel;
      replaced = true;
    } else {
      out += ch;
    }
  }
  return { text: out, replaced };
}

function resolveNestedSelector(parentResolved, rawChildSelector) {
  const child = String(rawChildSelector || "").trim();
  if (!child) return parentResolved || "";
  if (child.startsWith("@")) return parentResolved || "";
  if (!parentResolved) return child;
  const pBranches = splitTopLevelCommas(parentResolved);
  const cBranches = splitTopLevelCommas(child);
  const out = [];
  for (const p of pBranches) {
    for (const c of cBranches) {
      const r = c.includes("&") ? replaceTopLevelAmpersand(c, p) : { text: `${p} ${c}`, replaced: true };
      out.push(r.replaced ? r.text : `${p} ${c}`);
    }
  }
  return out.join(", ");
}

export function extractCssRuleBlocks(cleanedCss) {
  const blocks = [];
  let idx = 0;
  let headerStart = 0;
  let quote = null;
  let interpDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  const stack = [];
  const layerTree = { orderIndex: 0, children: new Map() };
  let anonLayerSeq = 0;
  const registerLayerPath = (segs) => {
    if (!Array.isArray(segs) || segs.length === 0) return [];
    let cur = layerTree;
    for (const seg of segs) {
      let child = cur.children.get(seg);
      if (!child) {
        child = { orderIndex: cur.children.size, children: new Map() };
        cur.children.set(seg, child);
      }
      cur = child;
    }
    return segs;
  };
  const currentLayerPath = () => {
    for (let k = stack.length - 1; k >= 0; k--) {
      if (stack[k].layerPath && stack[k].layerPath.length > 0) return stack[k].layerPath;
    }
    return [];
  };

  while (idx < cleanedCss.length) {
    const ch = cleanedCss[idx];
    if (quote) {
      if (ch === "\\" && idx + 1 < cleanedCss.length) idx++;
      else if (ch === quote || ch === "\n") quote = null;
      idx++;
      continue;
    }
    if (ch === "\\" && idx + 1 < cleanedCss.length) {
      idx += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      idx++;
      continue;
    }
    if (interpDepth === 0 && (ch === "u" || ch === "U") && (idx === 0 || !/[A-Za-z0-9_$-]/.test(cleanedCss[idx - 1])) && /^url\s*\(/i.test(cleanedCss.slice(idx, idx + 16))) {
      const openP = cleanedCss.indexOf("(", idx + 3);
      let uj = openP + 1;
      let ud = 1;
      let uq = null;
      while (uj < cleanedCss.length && ud > 0) {
        const uc = cleanedCss[uj];
        if (uq) {
          if (uc === "\\" && uj + 1 < cleanedCss.length) {
            uj += 2;
            continue;
          }
          if (uc === uq || uc === "\n") uq = null;
          uj++;
          continue;
        }
        if (uc === "\\" && uj + 1 < cleanedCss.length) {
          uj += 2;
          continue;
        }
        if (uc === '"' || uc === "'") {
          uq = uc;
          uj++;
          continue;
        }
        if (uc === "(") ud++;
        else if (uc === ")") ud--;
        uj++;
      }
      if (ud === 0) {
        idx = uj;
        continue;
      }
    }
    if (ch === "(" && interpDepth === 0) {
      parenDepth++;
    } else if (ch === ")" && interpDepth === 0) {
      parenDepth = Math.max(0, parenDepth - 1);
    } else if (ch === "[" && interpDepth === 0) {
      bracketDepth++;
    } else if (ch === "]" && interpDepth === 0) {
      bracketDepth = Math.max(0, bracketDepth - 1);
    } else if (ch === "{") {
      if (interpDepth > 0 || (idx > 0 && (cleanedCss[idx - 1] === "#" || cleanedCss[idx - 1] === "@"))) {
        interpDepth++;
        idx++;
        continue;
      }
      if (parenDepth > 0 || bracketDepth > 0) {
        idx++;
        continue;
      }
      parenDepth = 0;
      bracketDepth = 0;
      const header = cleanedCss.slice(headerStart, idx);
      const selector = header.trim();
      const parent = stack.length > 0 ? stack[stack.length - 1] : null;
      const isKeyframesRule = /^@(?:-webkit-|-moz-)?keyframes\b/i.test(selector);
      const inKeyframes = Boolean(parent?.inKeyframes) || isKeyframesRule;
      const inStartingStyle = Boolean(parent?.inStartingStyle) || /@starting-style\b/i.test(selector);
      const isConditionalRule =
        /^@(?:media|supports|container|document|scope)\b/i.test(selector) &&
        !/^@media\s+(?:all|screen)\s*$/i.test(selector);
      const normCond = selector.replace(/\s+/g, " ").trim().toLowerCase();
      const parentConditions = parent?.conditions || [];
      const conditions = isConditionalRule ? [...parentConditions, normCond] : [...parentConditions];
      const isLayerBlock = /^@layer\b/i.test(selector);
      let layerPath = parent?.layerPath ? [...parent.layerPath] : [];
      let layerName = parent?.layerName || null;
      if (isLayerBlock) {
        const rawLayer = selector.replace(/^@layer\b/i, "").replace(/\s+/g, "").trim();
        const segs = rawLayer
          ? rawLayer.split(".").map((s) => s.trim()).filter(Boolean)
          : [`__anon_${++anonLayerSeq}`];
        const pref = currentLayerPath();
        layerPath = registerLayerPath([...pref, ...(segs.length > 0 ? segs : [`__anon_${++anonLayerSeq}`])]);
        layerName = layerPath.join(".");
      }
      const resolvedSelector = parent?.inKeyframes ? selector : resolveNestedSelector(parent?.resolvedSelector || "", selector);
      stack.push({
        selector,
        resolvedSelector,
        bodyStart: idx + 1,
        selectorStart: headerStart,
        inStartingStyle,
        inKeyframes,
        conditions,
        layerName,
        layerPath,
        nestedSpans: [],
      });
      headerStart = idx + 1;
    } else if (ch === "}") {
      if (interpDepth > 0) {
        interpDepth--;
        idx++;
        continue;
      }
      if (parenDepth > 0 || bracketDepth > 0) {
        idx++;
        continue;
      }
      const top = stack.pop();
      if (top) {
        if (stack.length > 0) {
          stack[stack.length - 1].nestedSpans.push([top.selectorStart, idx + 1]);
        }
        const fullBody = cleanedCss.slice(top.bodyStart, idx);
        let body = fullBody;
        if (top.nestedSpans.length > 0) {
          const chars = fullBody.split("");
          for (const [nStart, nEnd] of top.nestedSpans) {
            const relStart = Math.max(0, nStart - top.bodyStart);
            const relEnd = Math.min(fullBody.length, nEnd - top.bodyStart);
            maskRangePreservingLines(chars, relStart, relEnd);
          }
          body = chars.join("");
        }
        blocks.push({
          selector: top.selector,
          resolvedSelector: top.resolvedSelector || top.selector,
          selectorStart: top.selectorStart,
          bodyStart: top.bodyStart,
          bodyEnd: idx,
          inStartingStyle: top.inStartingStyle,
          inKeyframes: top.inKeyframes,
          conditions: top.conditions,
          layer: top.layerName,
          layerPath: top.layerPath || [],
          layerTree,
          body,
          fullBody,
        });
      }
      headerStart = idx + 1;
      parenDepth = 0;
      bracketDepth = 0;
    } else if (ch === ";") {
      if (interpDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        const stmt = cleanedCss.slice(headerStart, idx).trim();
        if (/^@layer\s+[\s\S]+$/i.test(stmt)) {
          const pref = currentLayerPath();
          for (const rawItem of stmt.replace(/^@layer\s+/i, "").split(",")) {
            const segs = rawItem
              .replace(/\s+/g, "")
              .trim()
              .split(".")
              .map((s) => s.trim())
              .filter(Boolean);
            if (segs.length === 0) continue;
            registerLayerPath([...pref, ...segs]);
          }
        }
        headerStart = idx + 1;
      }
    }
    idx++;
  }
  return blocks;
}

export function extractVideoTags(source, options = {}) {
  const out = [];
  const s = String(source || "");
  const ctx = options.markupCtx || scanMarkupContexts(s, options);
  for (const t of ctx.openTags) {
    const matchTag = options.caseSensitive ? t.rawTag === "video" : t.tag === "video";
    if (!matchTag) continue;
    const nameEnd = t.start + 1 + t.rawTag.length;
    out.push({ start: t.start, end: t.end, attrs: s.slice(nameEnd, t.end - 1) });
  }
  return out;
}

export function stripQuotedAttrValues(attrs) {
  const s = String(attrs || "");
  const chars = s.split("");
  let braceDepth = 0;
  let exprStart = -1;
  let exprQuote = null;
  let lastSig = "";
  const parenStack = [];
  const tplStack = [];
  let attrQuote = null;
  let attrStart = -1;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (attrQuote) {
      if (attrQuote === "`" && ch === "\\" && i + 1 < s.length) {
        if (chars[i + 1] !== "\n") chars[i + 1] = " ";
        chars[i] = " ";
        i++;
        continue;
      }
      if (ch === attrQuote) {
        if (attrStart !== -1) {
          const prefix = s.slice(Math.max(0, attrStart - 32), attrStart);
          const inner = s.slice(attrStart + 1, i).trim();
          if (
            /(?:^|\s)(?:v-bind|bind)?:(?:muted|autoplay)\s*=\s*$/i.test(prefix) &&
            /^(?:true|false|0|null|undefined|''|""|``)$/i.test(inner)
          ) {
            for (let k = attrStart + 1; k < i; k++) chars[k] = s[k];
          }
          attrStart = -1;
        }
        attrQuote = null;
      } else if (ch !== "\n") {
        chars[i] = " ";
      }
      continue;
    }
    if (exprQuote) {
      if (ch === "\\" && i + 1 < s.length) {
        i++;
        continue;
      }
      if (exprQuote === "`" && ch === "$" && i + 1 < s.length && s[i + 1] === "{") {
        tplStack.push(0);
        exprQuote = null;
        lastSig = "{";
        i++;
        continue;
      }
      if (ch === exprQuote || (exprQuote !== "`" && ch === "\n")) {
        exprQuote = null;
        lastSig = ch;
      }
      continue;
    }
    if (braceDepth > 0) {
      const reEnd = skipJsRegexInExpr(s, i, lastSig, exprStart + 1);
      if (reEnd !== -1 && reEnd <= s.length) {
        lastSig = "/";
        i = reEnd - 1;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") exprQuote = ch;
      else if (tplStack.length > 0 && ch === "{") {
        tplStack[tplStack.length - 1]++;
        lastSig = "{";
      } else if (tplStack.length > 0 && ch === "}") {
        if (tplStack[tplStack.length - 1] === 0) {
          tplStack.pop();
          exprQuote = "`";
        } else {
          tplStack[tplStack.length - 1]--;
          lastSig = "}";
        }
      } else if (ch === "{") {
        braceDepth++;
        lastSig = "{";
      } else if (ch === "}") {
        braceDepth--;
        lastSig = "}";
        if (braceDepth === 0 && exprStart !== -1) {
          const inner = s.slice(exprStart + 1, i).trim();
          if (!/^(?:true|false|0|null|undefined|""|''|``|muted|autoplay|playsinline)$/i.test(inner)) {
            for (let k = exprStart + 1; k < i; k++) {
              if (chars[k] !== "\n") chars[k] = " ";
            }
          }
          exprStart = -1;
          parenStack.length = 0;
        }
      } else if (ch === "(") {
        parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(s.slice(Math.max(exprStart + 1, i - 16), i)));
        lastSig = "(";
      } else if (ch === ")") {
        lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
      } else if (!/\s/.test(ch)) {
        lastSig = ch;
      }
      continue;
    }
    if (ch === "{") {
      braceDepth = 1;
      exprStart = i;
      lastSig = "{";
      parenStack.length = 0;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      attrQuote = ch;
      attrStart = i;
    }
  }
  return chars.join("");
}

const FALSY_ATTR_LITERAL_RE = "(?:false|0|null|undefined|''|\"\"|``)";
export function isUnmutedAutoplayVideo(attrs) {
  const cleanAttrs = stripQuotedAttrValues(attrs);
  const autoFalsyRe = new RegExp(
    `(?:^|\\s)(?:(?:(?:v-bind|bind)?:)?autoplay\\s*=\\s*\\{\\s*${FALSY_ATTR_LITERAL_RE}\\s*\\}|(?:v-bind|bind)?:autoplay\\s*=\\s*["']\\s*(?:false|0|null|undefined|''|"")\\s*["'])`,
    "i"
  );
  const mutedFalsyRe = new RegExp(
    `(?:^|\\s)(?:(?:(?:v-bind|bind)?:)?muted\\s*=\\s*\\{\\s*${FALSY_ATTR_LITERAL_RE}\\s*\\}|(?:v-bind|bind)?:muted\\s*=\\s*["']\\s*(?:false|0|null|undefined|''|"")\\s*["'])`,
    "i"
  );
  const hasAuto =
    /(?:^|\s)(?:(?:v-bind|bind)?:)?autoplay(?=\s|=|\/|$)|\{\s*autoplay\s*\}/i.test(cleanAttrs) &&
    !autoFalsyRe.test(cleanAttrs);
  if (!hasAuto) return false;
  if (mutedFalsyRe.test(cleanAttrs)) return true;
  return !/(?:^|\s)(?:(?:(?:v-bind|bind)?:)?muted(?=\s|=|\/|$)|\{\s*muted\s*\})/i.test(cleanAttrs);
}

// B2: autoplaying sound is acceptable (WCAG 1.4.2) when the user can stop it with native `controls`,
// or when every source is capped at 3 s by a media fragment (`video.mp4#t=8,10`).
// Not decidable here, so still reported: custom script-driven controls, and files with no audio track.
function isAutoplayControlledOrShort(source, vt) {
  if (/(?:^|\s)controls(?!\s*=\s*\{\s*(?:false|0|null|undefined)\s*\})(?=\s|=|\/|$)/i.test(stripQuotedAttrValues(vt.attrs))) return true;
  const close = source[vt.end - 2] === "/" ? -1 : source.toLowerCase().indexOf("</video", vt.end);
  const body = source.slice(vt.start, close === -1 ? vt.end : close);
  const srcs = [...body.matchAll(/\ssrc\s*=\s*["']([^"']*)["']/gi)].map((m) => m[1]);
  return (
    srcs.length > 0 &&
    srcs.every((u) => {
      const m = /#t=(?:npt:)?(\d*\.?\d*),(\d+\.?\d*)$/.exec(u.trim());
      return m !== null && Number(m[2]) - Number(m[1] || 0) <= 3;
    })
  );
}

function maskSvgAndStyleTokens(raw, isStyle, markupOpts = null, markupCtx = null, filePath = "", preCleanComments = null) {
  let clean =
    typeof preCleanComments === "string"
      ? preCleanComments
      : stripCommentsPreservingLines(
          raw,
          isStyle ? { allowJsx: false, isCssOnly: true, ...(filePath ? { filePath } : {}) } : markupOpts || {}
        );
  if (isStyle) {
    if (!clean.includes("{")) return clean;
    return stripTokenBlocksPreservingLines(clean);
  }
  const ctx = markupCtx || scanMarkupContexts(clean, markupOpts || {});
  const hasStyleBlock = (clean.includes("<style") || clean.includes("<STYLE")) ? extractRealStyleBlocks(clean, ctx, markupOpts || {}) : [];
  const hasSvg = clean.includes("<svg") || clean.includes("<SVG");
  if (hasStyleBlock.length === 0 && !hasSvg) {
    return clean;
  }
  const chars = clean.split("");
  for (const blk of hasStyleBlock) {
    const strippedStyle = blk.isDangerousHtml
      ? transformStyleJsxCssSpansPreservingJs(blk.text, stripTokenBlocksPreservingLines)
      : stripTokenBlocksPreservingLines(cleanStyleBlockTextPreservingLines(blk.text, blk.isJsxStyle));
    for (let k = 0; k < strippedStyle.length && blk.bodyStart + k < blk.bodyEnd; k++) {
      chars[blk.bodyStart + k] = strippedStyle[k];
    }
  }
  const cleanAfterStyle = hasStyleBlock.length > 0 ? chars.join("") : clean;
  if (hasSvg) {
    const svgCtx = cleanAfterStyle === clean ? ctx : scanMarkupContexts(cleanAfterStyle, markupOpts || {});
    for (const r of findSvgBlockRanges(cleanAfterStyle, { ...(markupOpts || {}), markupCtx: svgCtx })) {
      maskRangePreservingLines(chars, r.start, r.end);
    }
    return chars.join("");
  }
  return cleanAfterStyle;
}

function findAncestorDsCssFiles(startDir, maxLevels = 3, maxFiles = 6, maxBytes = 512 * 1024) {
  const found = [];
  const seen = new Set();
  const isTrustedDir = (dir) => {
    try {
      const lst = lstatSync(dir);
      if (lst.isSymbolicLink() || !lst.isDirectory()) return false;
      if (process.platform === "win32") return true;
      return !(lst.mode & 0o002) && (lst.uid === process.getuid() || lst.uid === 0);
    } catch {
      return false;
    }
  };
  const isRealWithin = (parentDir, childPath) => {
    try {
      const pReal = (realpathSync.native || realpathSync)(parentDir);
      const cReal = (realpathSync.native || realpathSync)(childPath);
      const ci = process.platform === "darwin" || process.platform === "win32";
      const rel = relative(ci ? pReal.toLowerCase() : pReal, ci ? cReal.toLowerCase() : cReal);
      return Boolean(rel) && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
    } catch {
      return false;
    }
  };
  const scanDistCssDir = (distDir, nmDir) => {
    if (!isTrustedDir(distDir) || !isRealWithin(nmDir, distDir)) return;
    let files;
    try {
      files = readdirSync(distDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const f of files) {
      if (found.length >= maxFiles) break;
      if (!f.name.endsWith(".css")) continue;
      const full = join(distDir, f.name);
      if (seen.has(full)) continue;
      try {
        const lst = lstatSync(full);
        if (!lst.isSymbolicLink() && lst.isFile() && lst.size <= maxBytes && isRealWithin(nmDir, full)) {
          seen.add(full);
          found.push(full);
        }
      } catch {
        /* ignore broken symlinks or vanishing files */
      }
    }
  };
  let cur = resolve(startDir || ".");
  for (let lvl = 0; lvl <= maxLevels && found.length < maxFiles; lvl++) {
    const nm = join(cur, "node_modules");
    if (isTrustedDir(cur) && isTrustedDir(nm)) {
      let entries = [];
      try {
        entries = readdirSync(nm, { withFileTypes: true });
      } catch {
        entries = [];
      }
      for (const entry of entries) {
        if (found.length >= maxFiles) break;
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        if (entry.name.startsWith("@")) {
          const scopeDir = join(nm, entry.name);
          if (!isTrustedDir(scopeDir) || !isRealWithin(nm, scopeDir)) continue;
          let pkgs = [];
          try {
            pkgs = readdirSync(scopeDir, { withFileTypes: true });
          } catch {
            continue;
          }
          for (const pkg of pkgs) {
            if (found.length >= maxFiles) break;
            if (!pkg.isDirectory() || pkg.isSymbolicLink()) continue;
            if (!/^(?:design|ui)/i.test(pkg.name)) continue;
            const pkgDir = join(scopeDir, pkg.name);
            if (!isTrustedDir(pkgDir) || !isRealWithin(nm, pkgDir)) continue;
            scanDistCssDir(join(pkgDir, "dist"), nm);
          }
        } else if (/design-system/i.test(entry.name)) {
          const pkgDir = join(nm, entry.name);
          if (!isTrustedDir(pkgDir) || !isRealWithin(nm, pkgDir)) continue;
          scanDistCssDir(join(pkgDir, "dist"), nm);
        }
      }
    }
    if (existsSync(join(cur, ".git"))) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return found;
}

export const OUTLINE_REMOVAL_RE =
  /(?<![a-zA-Z0-9_$@-])(?:outline\s*:\s*(?:none|0(?:px|rem|em)?(?![a-zA-Z0-9_.-])|[^;}\n]*\btransparent\b(?![a-zA-Z0-9_-])|[^;}\n]*\bnone\b(?![a-zA-Z0-9_-])|[^;}\n]*\b0(?:px|rem|em)?(?![a-zA-Z0-9_.-]))|outline-style\s*:\s*(?:none|hidden)(?![a-zA-Z0-9_-])|outline-width\s*:\s*0(?:px|rem|em)?(?![a-zA-Z0-9_-])|outline-color\s*:\s*(?:transparent|none)(?![a-zA-Z0-9_-]))/i;

export function stripCssParens(val) {
  let s = String(val || "").replace(/!\s*important\b/gi, "").trim();
  for (let prev = ""; prev !== s; ) {
    prev = s;
    s = s.replace(/\([^()]*\)/g, " ");
  }
  return s.trim();
}

// `100vw` in any spelling of the same length (`100.0vw`), outside custom property names.
const CSS_100VW_VALUE_RE = /(?:^|[\s,(*/+-])100(?:\.0+)?vw(?=$|[\s,)*/+-]|!\s*important)/i;
export function cssValueHas100vw(val) {
  return CSS_100VW_VALUE_RE.test(String(val || "").replace(/--[a-zA-Z0-9_-]+/g, " "));
}

const CSS_TRANSITION_TIME_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)m?s$/i;
const CSS_TRANSITION_NON_PROPERTY_RE = /^(?:ease|ease-in|ease-out|ease-in-out|linear|step-start|step-end|cubic-bezier|steps|normal|allow-discrete)$/i;
/**
 * True when a transition value targets `all`: the keyword itself, or (shorthand only) a layer such as `200ms ease`
 * that has a non-zero duration and no property name, which CSS defaults to `all`.
 * A layer with any token this cannot classify (var(), Sass, interpolation) is left alone.
 */
export function cssTransitionTargetsAll(val, isShorthand = true) {
  const stripped = stripCssParens(val);
  if (/(?<![a-zA-Z0-9_$-])all(?![a-zA-Z0-9_-])/i.test(stripped)) return true;
  if (!isShorthand) return false;
  return stripped.split(",").some((layer) => {
    const toks = layer.trim().split(/\s+/).filter(Boolean);
    const firstTime = toks.find((t) => CSS_TRANSITION_TIME_RE.test(t));
    return (
      firstTime !== undefined &&
      parseFloat(firstTime) > 0 &&
      toks.every((t) => CSS_TRANSITION_TIME_RE.test(t) || CSS_TRANSITION_NON_PROPERTY_RE.test(t))
    );
  });
}

function stripBalancedCssFns(src, fnNameRe) {
  const s = String(src || "");
  const out = [];
  let i = 0;
  while (i < s.length) {
    fnNameRe.lastIndex = i;
    const m = fnNameRe.exec(s);
    if (!m) {
      out.push(s.slice(i));
      break;
    }
    out.push(s.slice(i, m.index));
    let j = m.index + m[0].length;
    let depth = 1;
    let q = null;
    while (j < s.length && depth > 0) {
      const c = s[j];
      if (q) {
        if (c === "\\" && j + 1 < s.length) {
          j += 2;
          continue;
        }
        if (c === q) q = null;
      } else if (c === '"' || c === "'") {
        q = c;
      } else if (c === "(") {
        depth++;
      } else if (c === ")") {
        depth--;
      }
      j++;
    }
    out.push(" var(--_) ");
    i = j;
  }
  return out.join("");
}

function hasBaseZeroAlphaColor(raw) {
  const s = stripBalancedCssFns(String(raw || ""), /\b(?:var|env)\s*\(/gi);
  if (/(?<![a-zA-Z0-9_-])#(?:[0-9a-f]{3}0|[0-9a-f]{6}00)(?![0-9a-f_-])/i.test(s)) return true;
  const zeroTokRe = /^(?:0(?:\.0+)?%?|\.0+%?|none)$/i;
  const fnRe = /\b(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\s*\(/gi;
  let m;
  while ((m = fnRe.exec(s)) !== null) {
    const fnName = m[1].toLowerCase();
    const openIdx = m.index + m[0].length - 1;
    let depth = 1;
    let i = openIdx + 1;
    const commaPositions = [];
    const slashPositions = [];
    while (i < s.length && depth > 0) {
      const ch = s[i];
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      else if (depth === 1) {
        if (ch === ",") commaPositions.push(i);
        else if (ch === "/") slashPositions.push(i);
      }
      i++;
    }
    if (depth !== 0) continue;
    const closeIdx = i - 1;
    if (slashPositions.length > 0) {
      const lastSlash = slashPositions[slashPositions.length - 1];
      const alphaStr = s.slice(lastSlash + 1, closeIdx).trim();
      if (zeroTokRe.test(alphaStr)) return true;
    }
    if ((fnName === "rgb" || fnName === "rgba" || fnName === "hsl" || fnName === "hsla") && commaPositions.length > 0) {
      const args = [];
      let prev = openIdx + 1;
      for (const cp of commaPositions) {
        args.push(s.slice(prev, cp).trim());
        prev = cp + 1;
      }
      args.push(s.slice(prev, closeIdx).trim());
      const lastArg = args[args.length - 1];
      const hasVarArg = args.slice(0, -1).some((a) => /\bvar\(--_\)/i.test(a));
      if (
        (args.length === 4 ||
          (args.length === 2 && hasVarArg) ||
          (args.length === 3 && hasVarArg && (fnName === "rgba" || fnName === "hsla"))) &&
        zeroTokRe.test(lastArg)
      ) {
        return true;
      }
    }
  }
  return false;
}

function parseOuterZeroAlphaCall(raw) {
  const s = String(raw || "").trim();
  const m = /^(color-mix|light-dark)\s*\(/i.exec(s);
  if (!m) return null;
  const openIdx = s.indexOf("(", m.index);
  let depth = 0;
  let q = null;
  for (let i = openIdx; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === "\\" && i + 1 < s.length) i++;
      else if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'") q = c;
    else if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) {
        return i === s.length - 1 ? { fn: m[1].toLowerCase(), body: s.slice(openIdx + 1, i) } : null;
      }
    }
  }
  return null;
}

function parseColorMixStopZeroAlpha(rawStop) {
  const s = String(rawStop || "").trim();
  if (!s) return { colorPart: "", pct: null };
  const toks = [];
  let cur = "";
  let depth = 0;
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      cur += c;
      if (c === "\\" && i + 1 < s.length) cur += s[++i];
      else if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'") {
      q = c;
      cur += c;
    } else if (c === "(") {
      depth++;
      cur += c;
    } else if (c === ")") {
      depth = Math.max(0, depth - 1);
      cur += c;
    } else if (/\s/.test(c) && depth === 0) {
      if (cur) {
        toks.push(cur);
        cur = "";
      }
    } else {
      cur += c;
    }
  }
  if (cur) toks.push(cur);
  let pct = null;
  const rem = [];
  for (const tok of toks) {
    const pm = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))%$/.exec(tok);
    if (pm && pct === null) {
      pct = Math.max(0, Number.parseFloat(pm[1]));
    } else {
      rem.push(tok);
    }
  }
  const DYN_PCT_RE = /^(?:calc|min|max|clamp|var|env)\s*\(/i;
  if (pct === null && rem.length >= 2) {
    if (DYN_PCT_RE.test(rem[rem.length - 1])) {
      pct = "dynamic";
      rem.pop();
    } else if (DYN_PCT_RE.test(rem[0])) {
      pct = "dynamic";
      rem.shift();
    }
  }
  return { colorPart: rem.join(" ").trim(), pct };
}

function evalZeroAlphaInMode(rawExpr, depth = 0, mode = "light") {
  const t = String(rawExpr || "").replace(/!\s*important\b/gi, "").trim();
  if (!t || depth > 8) return false;
  if (/^transparent$/i.test(t)) return true;
  const outer = parseOuterZeroAlphaCall(t);
  if (outer?.fn === "light-dark") {
    const args = splitTopLevelCommas(outer.body);
    if (args.length === 2) {
      return evalZeroAlphaInMode(mode === "dark" ? args[1] : args[0], depth + 1, mode);
    }
    return false;
  }
  if (outer?.fn === "color-mix") {
    const args = splitTopLevelCommas(outer.body);
    if (args.length === 3) {
      const s1 = parseColorMixStopZeroAlpha(args[1]);
      const s2 = parseColorMixStopZeroAlpha(args[2]);
      let w1;
      let w2;
      if (s1.pct === "dynamic" || s2.pct === "dynamic") {
        w1 = s1.pct === "dynamic" ? 100 : s1.pct ?? 50;
        w2 = s2.pct === "dynamic" ? 100 : s2.pct ?? 50;
      } else if (s1.pct !== null && s2.pct !== null) {
        w1 = s1.pct;
        w2 = s2.pct;
      } else if (s1.pct !== null) {
        w1 = s1.pct;
        w2 = Math.max(0, 100 - s1.pct);
      } else if (s2.pct !== null) {
        w2 = s2.pct;
        w1 = Math.max(0, 100 - s2.pct);
      } else {
        w1 = 50;
        w2 = 50;
      }
      const vis1 = w1 > 0 && Boolean(s1.colorPart) && !evalZeroAlphaInMode(s1.colorPart, depth + 1, mode);
      const vis2 = w2 > 0 && Boolean(s2.colorPart) && !evalZeroAlphaInMode(s2.colorPart, depth + 1, mode);
      return !vis1 && !vis2;
    }
    return false;
  }
  return hasBaseZeroAlphaColor(t);
}

export function hasZeroAlphaColor(raw) {
  const s = String(raw || "");
  const fnRe = /\b(?:var|env|color-mix|light-dark)\s*\(/gi;
  const out = [];
  let i = 0;
  while (i < s.length) {
    fnRe.lastIndex = i;
    const m = fnRe.exec(s);
    if (!m) {
      out.push(s.slice(i));
      break;
    }
    out.push(s.slice(i, m.index));
    let j = m.index + m[0].length;
    let depth = 1;
    let q = null;
    while (j < s.length && depth > 0) {
      const c = s[j];
      if (q) {
        if (c === "\\" && j + 1 < s.length) {
          j += 2;
          continue;
        }
        if (c === q) q = null;
      } else if (c === '"' || c === "'") {
        q = c;
      } else if (c === "(") {
        depth++;
      } else if (c === ")") {
        depth--;
      }
      j++;
    }
    const fnName = m[0].replace(/\s*\($/, "").toLowerCase();
    if (fnName === "color-mix" || fnName === "light-dark") {
      const callText = s.slice(m.index, j);
      if (evalZeroAlphaInMode(callText, 0, "light") || evalZeroAlphaInMode(callText, 0, "dark")) {
        return true;
      }
    }
    out.push(" var(--_) ");
    i = j;
  }
  return hasBaseZeroAlphaColor(out.join(""));
}

function splitCssMathTopLevelArgs(body) {
  const args = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote) {
      if (ch === "\\" && i + 1 < body.length) i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      args.push(body.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = body.slice(start).trim();
  if (tail) args.push(tail);
  return args;
}

const CSS_LEN_UNIT_SRC =
  "(?:svmin|svmax|lvmin|lvmax|dvmin|dvmax|cqmin|cqmax|vmin|vmax|rcap|rem|rex|rch|ric|rlh|svw|svh|svi|svb|lvw|lvh|lvi|lvb|dvw|dvh|dvi|dvb|cqw|cqh|cqi|cqb|cap|px|em|ex|ch|ic|lh|vw|vh|vi|vb|cm|mm|in|pc|pt|q|%)";
const CSS_NUM_LEN_HEAD_RE = new RegExp(`^(?:\\d+(?:\\.\\d+)?|\\.\\d+)(${CSS_LEN_UNIT_SRC}(?![a-zA-Z0-9_-]))?`, "i");
const ZERO_CSS_LEN_SRC = `(?:0+(?:\\.0+)?|\\.0+)${CSS_LEN_UNIT_SRC}?`;
const ZERO_CSS_LEN_RE = new RegExp(`^${ZERO_CSS_LEN_SRC}$`, "i");
const ZERO_CSS_LEN_OR_RESET_RE = new RegExp(`^(?:${ZERO_CSS_LEN_SRC}|initial|inherit|unset)$`, "i");
const ZERO_CSS_LEN_OR_INV_KW_RE = new RegExp(`^(?:${ZERO_CSS_LEN_SRC}|none|hidden|transparent|initial|inherit|unset)$`, "i");
const HAS_ZERO_CSS_LEN_TOK_RE = new RegExp(`(?:^|\\s)${ZERO_CSS_LEN_SRC}(?=$|\\s)`, "i");
const HAS_ZERO_CSS_LEN_OR_NONE_TOK_RE = new RegExp(`(?:^|\\s)(?:${ZERO_CSS_LEN_SRC}|none|hidden)(?=$|\\s)`, "i");
const STATIC_ZERO_CSS_LEN_SIGNED_RE = new RegExp(`^[-+]?${ZERO_CSS_LEN_SRC}$`, "i");
const STATIC_NUM_CSS_LEN_SIGNED_RE = new RegExp(`^[-+]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)${CSS_LEN_UNIT_SRC}?$`, "i");

function evalConstCssLengthExpr(expr, depth = 0) {
  if (depth > 256) return null;
  const s = String(expr || "").trim();
  if (!s) return null;
  let i = 0;
  let localDepth = 0;
  const skipWs = () => {
    while (i < s.length && /\s/.test(s[i])) i++;
  };
  const parseExpr = () => {
    let left = parseTerm();
    if (!left) return null;
    while (true) {
      skipWs();
      const op = s[i];
      if (op !== "+" && op !== "-") break;
      if (op === "-" && i + 1 < s.length && !/\s/.test(s[i + 1]) && i > 0 && !/\s/.test(s[i - 1])) break;
      i++;
      const right = parseTerm();
      if (!right) return null;
      if (left.u === right.u) left = { v: op === "+" ? left.v + right.v : left.v - right.v, u: left.u };
      else if (left.v === 0 && right.v === 0) left = { v: 0, u: left.u || right.u };
      else return null;
    }
    return left;
  };
  const parseTerm = () => {
    let left = parseUnary();
    if (!left) return null;
    while (true) {
      skipWs();
      const op = s[i];
      if (op !== "*" && op !== "/") break;
      i++;
      const right = parseUnary();
      if (!right) return null;
      if (op === "*") {
        if (left.u === "") left = { v: left.v * right.v, u: right.u };
        else if (right.u === "") left = { v: left.v * right.v, u: left.u };
        else return null;
      } else {
        if (right.u === "" && right.v !== 0) left = { v: left.v / right.v, u: left.u };
        else return null;
      }
    }
    return left;
  };
  const parseUnary = () => {
    skipWs();
    if (s[i] === "+" || s[i] === "-") {
      if (depth + localDepth >= 256) return null;
      localDepth++;
      const sign = s[i] === "-" ? -1 : 1;
      i++;
      const inner = parseUnary();
      localDepth--;
      return inner ? { v: sign * inner.v, u: inner.u } : null;
    }
    return parsePrimary();
  };
  const parsePrimary = () => {
    skipWs();
    if (s[i] === "(") {
      if (depth + localDepth >= 256) return null;
      localDepth++;
      i++;
      const inner = parseExpr();
      localDepth--;
      skipWs();
      if (!inner || s[i] !== ")") return null;
      i++;
      return inner;
    }
    const fnM = /^(calc|min|max|clamp)\s*\(/i.exec(s.slice(i));
    if (fnM) {
      const openIdx = i + fnM[0].length - 1;
      let d = 1;
      let q = null;
      let k = openIdx + 1;
      while (k < s.length && d > 0) {
        const c = s[k];
        if (q) {
          if (c === "\\" && k + 1 < s.length) k++;
          else if (c === q) q = null;
        } else if (c === '"' || c === "'") q = c;
        else if (c === "(") d++;
        else if (c === ")") d--;
        k++;
      }
      if (d !== 0) return null;
      const body = s.slice(openIdx + 1, k - 1);
      i = k;
      const fn = fnM[1].toLowerCase();
      if (fn === "calc") return evalConstCssLengthExpr(body, depth + localDepth + 1);
      const rawArgs = splitCssMathTopLevelArgs(body);
      if (rawArgs.length === 0) return null;
      const vals = rawArgs.map((arg) => evalConstCssLengthExpr(arg, depth + localDepth + 1));
      if (vals.some((v) => !v)) return null;
      const units = new Set(vals.filter((v) => v.v !== 0).map((v) => v.u).filter(Boolean));
      if (units.size > 1) return null;
      const unit = units.size === 1 ? [...units][0] : vals.find((v) => v.u)?.u || "";
      if (fn === "min") return { v: Math.min(...vals.map((v) => v.v)), u: unit };
      if (fn === "max") return { v: Math.max(...vals.map((v) => v.v)), u: unit };
      if (vals.length !== 3) return null;
      return { v: Math.max(vals[0].v, Math.min(vals[1].v, vals[2].v)), u: unit };
    }
    const numM = CSS_NUM_LEN_HEAD_RE.exec(s.slice(i));
    if (!numM) return null;
    i += numM[0].length;
    const rawNum = numM[1] ? numM[0].slice(0, -numM[1].length) : numM[0];
    return { v: Number.parseFloat(rawNum), u: (numM[1] || "").toLowerCase() };
  };
  const res = parseExpr();
  skipWs();
  return res && i === s.length ? res : null;
}

function hasProvablyZeroMathLength(raw) {
  const s = String(raw || "");
  let depth = 0;
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === "\\" && i + 1 < s.length) i++;
      else if (ch === q) q = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      continue;
    }
    if (ch === "(") {
      depth++;
      continue;
    }
    if (ch === ")") {
      if (depth > 0) depth--;
      continue;
    }
    if (depth !== 0) continue;
    if (i > 0 && /[a-zA-Z0-9_-]/.test(s[i - 1])) continue;
    const fm = /^(?:calc|min|max|clamp)\s*\(/i.exec(s.slice(i));
    if (!fm) continue;
    const openIdx = i + fm[0].length - 1;
    let d = 1;
    let jq = null;
    let k = openIdx + 1;
    while (k < s.length && d > 0) {
      const jc = s[k];
      if (jq) {
        if (jc === "\\" && k + 1 < s.length) k++;
        else if (jc === jq) jq = null;
      } else if (jc === '"' || jc === "'") jq = jc;
      else if (jc === "(") d++;
      else if (jc === ")") d--;
      k++;
    }
    if (d !== 0) continue;
    const ev = evalConstCssLengthExpr(s.slice(i, k));
    if (ev && Number.isFinite(ev.v) && ev.v <= 0) return true;
    i = k - 1;
  }
  return false;
}

function classifyOutlineDecl(propLower, rawVal) {
  const isImportant = /!\s*important\b/i.test(rawVal);
  const raw = String(rawVal || "");
  const cleaned = stripCssParens(raw);
  const tokens = cleaned ? cleaned.split(/\s+/).filter(Boolean) : [];
  const mathZeroWidth = hasProvablyZeroMathLength(raw);
  if (propLower === "outline-style") {
    const inv = tokens.length === 0 || tokens.some((t) => /^(?:none|hidden|initial|inherit|unset)$/i.test(t));
    return { state: inv ? "invisible" : "visible", isImportant, suppressedProps: inv ? ["style"] : [] };
  }
  if (propLower === "outline-width") {
    const inv =
      mathZeroWidth ||
      tokens.length === 0 ||
      tokens.some((t) => ZERO_CSS_LEN_OR_RESET_RE.test(t));
    return { state: inv ? "invisible" : "visible", isImportant, suppressedProps: inv ? ["width"] : [] };
  }
  if (propLower === "outline-color") {
    const inv = hasZeroAlphaColor(raw) || tokens.length === 0 || tokens.some((t) => /^(?:transparent|none|initial|inherit|unset)$/i.test(t));
    return { state: inv ? "invisible" : "visible", isImportant, suppressedProps: inv ? ["color"] : [] };
  }
  if (tokens.length === 1 && /^revert(?:-layer)?$/i.test(tokens[0])) {
    return { state: "visible", isImportant, suppressedProps: [] };
  }
  const badStyle = tokens.some((t) => /^(?:none|hidden|initial|inherit|unset)$/i.test(t));
  const zeroWidth = mathZeroWidth || tokens.some((t) => ZERO_CSS_LEN_RE.test(t));
  const badColor = hasZeroAlphaColor(raw) || tokens.some((t) => /^(?:transparent|initial|inherit|unset)$/i.test(t));
  const hasVisibleStyleKw = tokens.some((t) => /^(?:solid|dashed|dotted|double|groove|ridge|inset|outset|auto)$/i.test(t));
  const hasDynamicVal = /\bvar\s*\(|#\{|\$[a-zA-Z0-9_-]+/i.test(raw);
  const missingStyle = !hasVisibleStyleKw && !hasDynamicVal;
  const suppressedProps = [];
  if (badStyle || missingStyle || ((zeroWidth || (badColor && !/\bvar\s*\(/i.test(raw))) && !hasVisibleStyleKw)) {
    suppressedProps.push("style");
  }
  if (zeroWidth) suppressedProps.push("width");
  if (badColor) suppressedProps.push("color");
  const inv = tokens.length === 0 || badStyle || zeroWidth || badColor || missingStyle;
  return { state: inv ? "invisible" : "visible", isImportant, suppressedProps };
}

function normalizeOutlineCssProp(propKey) {
  const lk = String(propKey || "").trim().toLowerCase();
  if (lk === "outline") return "outline";
  if (lk === "outlinestyle" || lk === "outline-style") return "outline-style";
  if (lk === "outlinewidth" || lk === "outline-width") return "outline-width";
  if (lk === "outlinecolor" || lk === "outline-color") return "outline-color";
  return null;
}

function classifyBorderDecl(propLower, rawVal) {
  const isImportant = /!\s*important\b/i.test(rawVal);
  const raw = String(rawVal || "");
  const cleaned = stripCssParens(raw);
  const tokens = cleaned ? cleaned.split(/\s+/).filter(Boolean) : [];
  const zeroAlpha = hasZeroAlphaColor(raw);
  const mathZeroWidth = hasProvablyZeroMathLength(raw);
  if (/^border(?:-[a-z-]+)?-style$/.test(propLower)) {
    const inv = tokens.length === 0 || tokens.some((t) => /^(?:none|hidden|initial|inherit|unset)$/i.test(t));
    return { state: inv ? "invisible" : "visible", isImportant, suppressedProps: inv ? ["style"] : [] };
  }
  if (/^border(?:-[a-z-]+)?-width$/.test(propLower)) {
    const inv =
      mathZeroWidth ||
      tokens.length === 0 ||
      tokens.some((t) => ZERO_CSS_LEN_OR_RESET_RE.test(t));
    return { state: inv ? "invisible" : "visible", isImportant, suppressedProps: inv ? ["width"] : [] };
  }
  if (/^border(?:-[a-z-]+)?-color$/.test(propLower)) {
    const inv = zeroAlpha || tokens.length === 0 || tokens.some((t) => /^(?:transparent|none|initial|inherit|unset)$/i.test(t));
    return { state: inv ? "invisible" : "visible", isImportant, suppressedProps: inv ? ["color"] : [] };
  }
  const badStyle = tokens.some((t) => /^(?:none|hidden|initial|inherit|unset)$/i.test(t));
  const zeroWidth = mathZeroWidth || tokens.some((t) => ZERO_CSS_LEN_RE.test(t));
  const badColor = zeroAlpha || tokens.some((t) => /^(?:transparent|initial|inherit|unset)$/i.test(t));
  const hasVisibleStyleKw = tokens.some((t) => /^(?:solid|dashed|dotted|double|groove|ridge|inset|outset)$/i.test(t));
  const hasDynamicVal = /\bvar\s*\(|#\{|\$[a-zA-Z0-9_-]+/i.test(raw);
  const missingStyle = !hasVisibleStyleKw && !hasDynamicVal;
  const suppressedProps = [];
  if (badStyle || missingStyle || ((zeroWidth || (badColor && !/\bvar\s*\(/i.test(raw))) && !hasVisibleStyleKw)) {
    suppressedProps.push("style");
  }
  if (zeroWidth) suppressedProps.push("width");
  if (badColor) suppressedProps.push("color");
  const inv = tokens.length === 0 || badStyle || zeroWidth || badColor || missingStyle;
  return { state: inv ? "invisible" : "visible", isImportant, suppressedProps };
}

export function extractAtApplyStatements(cssStr) {
  const s = String(cssStr || "");
  if (!/@apply\b/i.test(s)) return [];
  const out = [];
  let i = 0;
  let quote = null;
  let interpDepth = 0;
  let brDepth = 0;
  let parenDepth = 0;
  while (i < s.length) {
    const ch = s[i];
    if (quote) {
      if (ch === "\\" && i + 1 < s.length) {
        i += 2;
        continue;
      }
      if (ch === quote || ch === "\n") quote = null;
      i++;
      continue;
    }
    if (ch === "\\" && i + 1 < s.length) {
      i += 2;
      continue;
    }
    if (ch === "/" && s[i + 1] === "*") {
      const ce = s.indexOf("*/", i + 2);
      i = ce === -1 ? s.length : ce + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i++;
      continue;
    }
    if (ch === "$" && s[i + 1] === "{") {
      const endE = findBalancedDelimEndSimple(s, i + 1, "{", "}", true);
      if (endE !== -1) {
        i = endE + 1;
        continue;
      }
    }
    if ((ch === "#" || ch === "@") && s[i + 1] === "{") {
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
    if ((ch === "u" || ch === "U") && (i === 0 || !/[A-Za-z0-9_$-]/.test(s[i - 1])) && /^url\s*\(/i.test(s.slice(i, i + 16))) {
      const openP = s.indexOf("(", i + 3);
      let uj = openP + 1;
      let ud = 1;
      let uq = null;
      while (uj < s.length && ud > 0) {
        const uc = s[uj];
        if (uq) {
          if (uc === "\\" && uj + 1 < s.length) {
            uj += 2;
            continue;
          }
          if (uc === uq || uc === "\n") uq = null;
          uj++;
          continue;
        }
        if (uc === "\\" && uj + 1 < s.length) {
          uj += 2;
          continue;
        }
        if (uc === '"' || uc === "'") {
          uq = uc;
          uj++;
          continue;
        }
        if (uc === "(") ud++;
        else if (uc === ")") ud--;
        uj++;
      }
      if (ud === 0) {
        i = uj;
        continue;
      }
    }
    if (ch === "[") {
      brDepth++;
      i++;
      continue;
    }
    if (ch === "]") {
      brDepth = Math.max(0, brDepth - 1);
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
    if (brDepth === 0 && parenDepth === 0 && ch === "@" && (i === 0 || !/[a-zA-Z0-9_$-]/.test(s[i - 1]))) {
      const m = /^@apply(?=\s)/i.exec(s.slice(i, i + 12));
      if (m) {
        let wsEnd = i + 6;
        while (wsEnd < s.length && /\s/.test(s[wsEnd])) wsEnd++;
        const stmtStart = i;
        const bodyStart = wsEnd;
        let k = wsEnd;
        let sq = null;
        let sInterp = 0;
        let sBr = 0;
        let sPar = 0;
        let bodyEnd = s.length;
        let stmtEnd = s.length;
        while (k < s.length) {
          const kc = s[k];
          if (sq) {
            if (kc === "\\" && k + 1 < s.length) {
              k += 2;
              continue;
            }
            if (kc === sq || kc === "\n") sq = null;
            k++;
            continue;
          }
          if (kc === "\\" && k + 1 < s.length) {
            k += 2;
            continue;
          }
          if (kc === "/" && s[k + 1] === "*") {
            const ce = s.indexOf("*/", k + 2);
            k = ce === -1 ? s.length : ce + 2;
            continue;
          }
          if (kc === '"' || kc === "'") {
            sq = kc;
            k++;
            continue;
          }
          if (kc === "$" && s[k + 1] === "{") {
            const endE = findBalancedDelimEndSimple(s, k + 1, "{", "}", true);
            if (endE !== -1) {
              k = endE + 1;
              continue;
            }
          }
          if ((kc === "#" || kc === "@") && s[k + 1] === "{") {
            sInterp++;
            k += 2;
            continue;
          }
          if (sInterp > 0) {
            if (kc === "{") sInterp++;
            else if (kc === "}") sInterp--;
            k++;
            continue;
          }
          if ((kc === "u" || kc === "U") && (k === 0 || !/[A-Za-z0-9_$-]/.test(s[k - 1])) && /^url\s*\(/i.test(s.slice(k, k + 16))) {
            const openP = s.indexOf("(", k + 3);
            let uj = openP + 1;
            let ud = 1;
            let uq = null;
            while (uj < s.length && ud > 0) {
              const uc = s[uj];
              if (uq) {
                if (uc === "\\" && uj + 1 < s.length) {
                  uj += 2;
                  continue;
                }
                if (uc === uq || uc === "\n") uq = null;
                uj++;
                continue;
              }
              if (uc === "\\" && uj + 1 < s.length) {
                uj += 2;
                continue;
              }
              if (uc === '"' || uc === "'") {
                uq = uc;
                uj++;
                continue;
              }
              if (uc === "(") ud++;
              else if (uc === ")") ud--;
              uj++;
            }
            if (ud === 0) {
              k = uj;
              continue;
            }
          }
          if (kc === "[") {
            sBr++;
            k++;
            continue;
          }
          if (kc === "]") {
            sBr = Math.max(0, sBr - 1);
            k++;
            continue;
          }
          if (kc === "(") {
            sPar++;
            k++;
            continue;
          }
          if (kc === ")") {
            sPar = Math.max(0, sPar - 1);
            k++;
            continue;
          }
          if (sBr === 0 && sPar === 0 && (kc === ";" || kc === "{" || kc === "}")) {
            bodyEnd = k;
            stmtEnd = kc === ";" ? k + 1 : k;
            break;
          }
          k++;
        }
        if (bodyEnd > bodyStart) {
          out.push({ start: stmtStart, end: stmtEnd, bodyStart, bodyEnd, body: s.slice(bodyStart, bodyEnd) });
        }
        i = stmtEnd;
        continue;
      }
    }
    i++;
  }
  return out;
}

export function maskAtApplyDeclsPreservingLines(cssBody) {
  const s = String(cssBody || "");
  const stmts = extractAtApplyStatements(s);
  if (stmts.length === 0) return s;
  const chars = s.split("");
  for (const st of stmts) maskRangePreservingLines(chars, st.start, st.end);
  return chars.join("");
}

export function findOutlineRemovals(body) {
  const masked = maskAtApplyDeclsPreservingLines(maskCssUrlsPreservingLines(maskCssQuotedStringsPreservingLines(body)));
  const out = [];
  for (const m of masked.matchAll(/(?<![a-zA-Z0-9_$@-])(outline|outline-style|outline-width|outline-color)\s*:\s*((?:[^#;{}]|#\{[^{}]*\}|#(?!\{))+)/gi)) {
    const prop = m[1].toLowerCase();
    const rawVal = m[2];
    const info = classifyOutlineDecl(prop, rawVal);
    if (info.state === "invisible") {
      out.push({
        index: m.index,
        end: m.index + m[0].length,
        matchText: m[0].trimEnd(),
        prop,
        value: rawVal.trim(),
        isImportant: info.isImportant,
        suppressedProps: info.suppressedProps,
      });
    }
  }
  return out;
}

export function stripNotPseudo(sel) {
  return memoSelectorCall(stripNotPseudoUncached, sel);
}
function stripNotPseudoUncached(sel) {
  const str = String(sel || "");
  let out = "";
  let i = 0;
  while (i < str.length) {
    if (str.slice(i, i + 5).toLowerCase() === ":not(") {
      let depth = 1;
      let q = null;
      let j = i + 5;
      while (j < str.length && depth > 0) {
        const c = str[j];
        if (q) {
          if (c === "\\" && j + 1 < str.length) j++;
          else if (c === q) q = null;
        } else if (c === '"' || c === "'") {
          q = c;
        } else if (c === "(") {
          depth++;
        } else if (c === ")") {
          depth--;
        }
        j++;
      }
      i = j;
      continue;
    }
    out += str[i];
    i++;
  }
  return out;
}

export function extractSubjectSelector(sel) {
  return memoSelectorCall(extractSubjectSelectorUncached, sel);
}
function extractSubjectSelectorUncached(sel) {
  const str = String(sel || "").trim();
  let paren = 0;
  let br = 0;
  let q = null;
  let lastSplit = -1;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (q) {
      if (ch === "\\" && i + 1 < str.length) {
        i++;
        continue;
      }
      if (ch === q) q = null;
      continue;
    }
    if (ch === '"' || ch === "'") q = ch;
    else if (ch === "(") paren++;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    else if (ch === "[") br++;
    else if (ch === "]") br = Math.max(0, br - 1);
    else if (paren === 0 && br === 0 && /[\s>+~]/.test(ch)) {
      lastSplit = i;
    }
  }
  return str.slice(lastSplit + 1).trim();
}

export const DATA_FOCUS_ATTR_RE = /\[\s*data-(?:focus-visible|focused)(?:\s*=\s*(?:["']?true["']?))?(?:\s+[is])?\s*\]/i;
export const DATA_FOCUS_ATTR_GLOBAL_RE = /\[\s*data-(?:focus-visible|focused)(?:\s*=\s*(?:["']?true["']?))?(?:\s+[is])?\s*\]/gi;
export const DATA_FV_ATTR_RE = /\[\s*data-focus-visible(?:\s*=\s*(?:["']?true["']?))?(?:\s+[is])?\s*\]/i;
export const DATA_FOCUSED_ATTR_RE = /\[\s*data-focused(?:\s*=\s*(?:["']?true["']?))?(?:\s+[is])?\s*\]/i;

const stripNonTrueCssQuotes = (str) =>
  String(str || "").replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, (m) => (/^["']true["']$/i.test(m) ? m : '""'));

function trimTwSelSpaces(str) {
  let s = String(str || "").replace(/^[\s_]+/, "");
  while (s.length > 0 && /[\s_]/.test(s[s.length - 1])) {
    if (s[s.length - 1] === "_") {
      let bs = 0;
      for (let j = s.length - 2; j >= 0 && s[j] === "\\"; j--) bs++;
      if (bs % 2 === 1) break;
    }
    s = s.slice(0, -1);
  }
  return s;
}

function isAmpOnlySelector(str) {
  return trimTwSelSpaces(str).replace(/[&\s]/g, "") === "";
}

function findBalancedParenEnd(str, openIdx) {
  let depth = 1;
  let q = null;
  for (let k = openIdx + 1; k < str.length; k++) {
    const ch = str[k];
    if (q) {
      if (ch === "\\" && k + 1 < str.length) {
        k++;
        continue;
      }
      if (ch === q) q = null;
      continue;
    }
    if (ch === "\\" && k + 1 < str.length) {
      k++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      continue;
    }
    if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0) return k;
    }
  }
  return -1;
}

function stripFocusFromArbitrarySelectorDetailed(rawInner, mode = "focus") {
  const str = String(rawInner || "");
  const focusPseudoRe = /:focus(?:-visible|-within)?(?![a-z-])/iy;
  const attrFocusRe = new RegExp(DATA_FOCUS_ATTR_GLOBAL_RE.source, "iy");
  const stack = [{ type: "root", branches: [], curBuf: "", curMatchedFocus: false, brDepth: 0, parenDepth: 0 }];
  const pushBranch = (frame) => {
    const cleaned = trimTwSelSpaces(frame.curBuf);
    const matched = frame.curMatchedFocus;
    frame.branches.push({
      buf: cleaned,
      matchedFocus: matched,
      isPureFocus: matched && isAmpOnlySelector(cleaned),
    });
    frame.curBuf = "";
    frame.curMatchedFocus = false;
  };
  let q = null;
  for (let i = 0; i < str.length; ) {
    const top = stack[stack.length - 1];
    const ch = str[i];
    if (q) {
      top.curBuf += ch;
      if (ch === "\\" && i + 1 < str.length) {
        top.curBuf += str[i + 1];
        i += 2;
        continue;
      }
      if (ch === q) q = null;
      i++;
      continue;
    }
    if (ch === "\\" && i + 1 < str.length) {
      top.curBuf += ch + str[i + 1];
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      top.curBuf += ch;
      i++;
      continue;
    }
    if (mode === "focus" && top.brDepth === 0 && ch === "[") {
      attrFocusRe.lastIndex = i;
      const afM = attrFocusRe.exec(str);
      if (afM) {
        top.curMatchedFocus = true;
        i += afM[0].length;
        continue;
      }
    }
    if (ch === "[") {
      top.brDepth++;
      top.curBuf += ch;
      i++;
      continue;
    }
    if (ch === "]") {
      if (top.brDepth > 0) top.brDepth--;
      top.curBuf += ch;
      i++;
      continue;
    }
    if (top.brDepth === 0) {
      if (ch === ":") {
        if (/^:not\(/i.test(str.slice(i, i + 5))) {
          const closeIdx = findBalancedParenEnd(str, i + 4);
          if (closeIdx !== -1) {
            top.curBuf += str.slice(i, closeIdx + 1);
            i = closeIdx + 1;
            continue;
          }
        }
        if (/^:has\(/i.test(str.slice(i, i + 5))) {
          const closeIdx = findBalancedParenEnd(str, i + 4);
          if (closeIdx !== -1) {
            const arg = str.slice(i + 5, closeIdx);
            if (
              mode === "has-focus" &&
              /(?<!\\):focus(?:-visible|-within)?(?![a-z-])/i.test(stripNotPseudo(stripNonTrueCssQuotes(arg)))
            ) {
              top.curMatchedFocus = true;
            } else {
              top.curBuf += str.slice(i, closeIdx + 1);
            }
            i = closeIdx + 1;
            continue;
          }
        }
        const wm = /^:(?:is|where)\(/i.exec(str.slice(i, i + 8));
        if (wm) {
          stack.push({
            type: "wrapper",
            prefix: wm[0],
            startIdx: i,
            branches: [],
            curBuf: "",
            curMatchedFocus: false,
            brDepth: 0,
            parenDepth: 0,
          });
          i += wm[0].length;
          continue;
        }
        if (mode === "focus") {
          focusPseudoRe.lastIndex = i;
          const fpM = focusPseudoRe.exec(str);
          if (fpM) {
            top.curMatchedFocus = true;
            i += fpM[0].length;
            continue;
          }
        }
      }
      if (ch === "(") {
        top.parenDepth++;
        top.curBuf += ch;
        i++;
        continue;
      }
      if (ch === "," && top.parenDepth === 0) {
        pushBranch(top);
        i++;
        continue;
      }
      if (ch === ")") {
        if (top.parenDepth > 0) {
          top.parenDepth--;
          top.curBuf += ch;
          i++;
          continue;
        }
        if (top.type === "wrapper") {
          const frame = stack.pop();
          pushBranch(frame);
          const parent = stack[stack.length - 1];
          const anyMatched = frame.branches.some((b) => b.matchedFocus);
          const anyPure = frame.branches.some((b) => b.isPureFocus);
          if (!anyMatched) {
            parent.curBuf += str.slice(frame.startIdx, i + 1);
          } else if (anyPure) {
            parent.curMatchedFocus = true;
          } else {
            parent.curMatchedFocus = true;
            const kept = Array.from(new Set(frame.branches.filter((b) => b.matchedFocus && b.buf).map((b) => b.buf)));
            if (kept.length > 0) {
              parent.curBuf += `${frame.prefix}${kept.join(",")})`;
            }
          }
          i++;
          continue;
        }
      }
    }
    top.curBuf += ch;
    i++;
  }
  if (stack.length > 1) {
    stack[0].curBuf += str.slice(stack[1].startIdx);
    if (stack.slice(1).some((f) => f.curMatchedFocus || f.branches.some((b) => b.matchedFocus))) {
      stack[0].curMatchedFocus = true;
    }
    stack.length = 1;
  }
  const root = stack[0];
  pushBranch(root);
  const anyMatched = root.branches.some((b) => b.matchedFocus);
  const anyPure = root.branches.some((b) => b.isPureFocus);
  if (!anyMatched) {
    return { stripped: trimTwSelSpaces(str), matchedFocus: false, hasPureFocusBranch: false };
  }
  if (anyPure) {
    return { stripped: "", matchedFocus: true, hasPureFocusBranch: true };
  }
  const kept = Array.from(new Set(root.branches.filter((b) => b.matchedFocus && b.buf).map((b) => b.buf)));
  return { stripped: kept.join(","), matchedFocus: true, hasPureFocusBranch: false };
}

export function stripFocusFromArbitrarySelector(rawInner, mode = "focus") {
  const res = stripFocusFromArbitrarySelectorDetailed(rawInner, mode);
  if (!res.matchedFocus || res.hasPureFocusBranch || !res.stripped) return null;
  return `[${res.stripped}]`;
}

function extractTopLevelHasFocusArgs(selStr) {
  const str = String(selStr || "");
  const hasFocusArgs = [];
  const stripSpans = [];
  let q = null;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (q) {
      if (ch === "\\" && i + 1 < str.length) { i++; continue; }
      if (ch === q) q = null;
      continue;
    }
    if (ch === '"' || ch === "'") { q = ch; continue; }
    if (ch === ":" && !(i > 0 && str[i - 1] === "\\") && /^:has\(/i.test(str.slice(i))) {
      const openIdx = i + 4;
      let depth = 1;
      let k = openIdx + 1;
      let nq = null;
      while (k < str.length && depth > 0) {
        const c = str[k];
        if (nq) {
          if (c === "\\" && k + 1 < str.length) { k += 2; continue; }
          if (c === nq) nq = null;
        } else if (c === '"' || c === "'") {
          nq = c;
        } else if (c === "(") {
          depth++;
        } else if (c === ")") {
          depth--;
          if (depth === 0) break;
        }
        k++;
      }
      if (depth === 0) {
        const arg = str.slice(openIdx + 1, k);
        if (/(?<!\\):focus(?:-visible|-within)?(?![a-z-])/i.test(stripNotPseudo(arg))) {
          hasFocusArgs.push(arg);
          stripSpans.push([i, k + 1]);
        }
        i = k;
        continue;
      }
    }
  }
  let outsideHasStr = "";
  let last = 0;
  for (const [s0, e0] of stripSpans) {
    outsideHasStr += str.slice(last, s0);
    last = e0;
  }
  outsideHasStr += str.slice(last);
  return { hasFocusArgs, outsideHasStr };
}

export function splitTailwindVariants(token) {
  const clean = String(token || "").trim().replace(/^!+|!+$/g, "");
  const parts = [];
  let cur = "";
  let br = 0;
  let par = 0;
  let q = null;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (q) {
      cur += ch;
      if (ch === "\\" && i + 1 < clean.length) {
        cur += clean[++i];
        continue;
      }
      if (ch === q) q = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      cur += ch;
    } else if (ch === "[") {
      br++;
      cur += ch;
    } else if (ch === "]") {
      br = Math.max(0, br - 1);
      cur += ch;
    } else if (ch === "(") {
      par++;
      cur += ch;
    } else if (ch === ")") {
      par = Math.max(0, par - 1);
      cur += ch;
    } else if (ch === ":" && br === 0 && par === 0) {
      parts.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  parts.push(cur);
  parts.pop();
  let focusKind = null;
  let hasInner = null;
  let relScope = null;
  let relFocusPrefix = null;
  let selfFocusKind = null;
  const condPrefixes = new Set();
  const targetPrefixes = new Set();
  let isSafeNotFocusVisible = false;
  const stripCssQuotes = (str) => String(str || "").replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, "");
  const isTargetVariant = (v) => {
    if (v === "*" || v === "**") return true;
    if (!(v.startsWith("[") && v.endsWith("]"))) return false;
    const inner = stripCssQuotes(v.slice(1, -1));
    if (inner.trimStart().startsWith("@")) return false;
    let stripped = "";
    let brDepth = 0;
    let parDepth = 0;
    for (let j = 0; j < inner.length; j++) {
      const c = inner[j];
      if (c === "\\" && j + 1 < inner.length) {
        j++;
        continue;
      }
      if (c === "[") brDepth++;
      else if (c === "]") brDepth = Math.max(0, brDepth - 1);
      else if (c === "(") parDepth++;
      else if (c === ")") parDepth = Math.max(0, parDepth - 1);
      else if (brDepth === 0 && parDepth === 0) stripped += c;
    }
    return /(?:_|[>+~]|\s)/.test(stripped);
  };
  const isNotFvVariant = (v) => {
    const lv = v.toLowerCase();
    if (/^not-(?:focus(?:-visible|-within)?|(?:\[\s*:focus(?:-visible|-within)?\s*\]|\(\s*:focus(?:-visible|-within)?\s*\)))$/i.test(lv)) {
      return true;
    }
    if (!(lv.startsWith("[") && lv.endsWith("]")) || isTargetVariant(v)) return false;
    const body = stripCssQuotes(lv.slice(1, -1));
    return /(?<!\\):not\(\s*:focus(?:-visible|-within)?\s*\)/i.test(body) && !/(?<!\\):focus-visible(?![a-z-])/i.test(stripNotPseudo(body));
  };
  const isTargetNotFvGuarded = (v) => {
    const lv = v.toLowerCase();
    if (!(lv.startsWith("[") && lv.endsWith("]"))) return false;
    const subj = extractSubjectSelector(stripCssQuotes(lv.slice(1, -1)).replace(/_/g, " "));
    return /(?<!\\):not\(\s*:focus(?:-visible|-within)?\s*\)/i.test(subj) && !/(?<!\\):focus-visible(?![a-z-])/i.test(stripNotPseudo(subj));
  };
  const splitTargetInnerSuffix = (rawInner) => {
    let br = 0;
    let par = 0;
    let q = null;
    let lastSplit = -1;
    for (let j = 0; j < rawInner.length; j++) {
      const c = rawInner[j];
      if (q) {
        if (c === "\\" && j + 1 < rawInner.length) j++;
        else if (c === q) q = null;
      } else if (c === '"' || c === "'") {
        q = c;
      } else if (c === "[") {
        br++;
      } else if (c === "]") {
        br = Math.max(0, br - 1);
      } else if (c === "(") {
        par++;
      } else if (c === ")") {
        par = Math.max(0, par - 1);
      } else if (br === 0 && par === 0 && /(?:_|[>+~]|\s)/.test(c)) {
        lastSplit = j;
      }
    }
    return {
      prefix: rawInner.slice(0, lastSplit + 1),
      suffix: rawInner.slice(lastSplit + 1),
    };
  };
  const DATA_SELF_FOCUS_RE = /^data-(?:\[\s*(focus-visible|focused)(?:\s*=\s*(?:["']?true["']?))?\s*\]|(focus-visible|focused))$/i;
  let partIdx = -1;
  let selfFocusIdx = -1;
  let selfFocusTargetDepth = 0;
  let fwFocusIdx = -1;
  let hasFocusIdx = -1;
  let hasFocusTargetDepth = 0;
  let targetIdx = -1;
  let targetDepth = 0;
  let embeddedTargetFocus = false;
  let hasRawPrefix = null;
  const isTargetInvariantCond = (condKey) => {
    const raw = String(condKey || "").toLowerCase();
    const base = raw.startsWith("not-") && raw.length > 4 ? raw.slice(4) : raw;
    if (base.startsWith("@")) return true;
    if (base.startsWith("[")) return /^\[@/.test(base);
    return /^(?:dark|light|sm|md|lg|xl|[2-9]xl|(?:min|max)-[a-z0-9_[\]()-]+|motion-(?:safe|reduce)|contrast-(?:more|less)|forced-colors|inverted-colors|any-pointer-[a-z0-9_-]+|pointer-[a-z0-9_-]+|portrait|landscape|print|rtl|ltr|supports-(?:[a-z0-9_-]+|\[[^\]]+\]|\([^)]+\))|scripting-[a-z0-9_-]+)$/i.test(base);
  };
  const addCond = (condKey, depth = targetDepth) => {
    const prefixed = depth > 0 && !isTargetInvariantCond(condKey) ? `__after_target_${depth}:${condKey}` : condKey;
    condPrefixes.add(prefixed);
  };
  const demoteHasFocusToCond = () => {
    if (focusKind === "has-focus" && hasRawPrefix && relScope === null) {
      addCond(hasRawPrefix, hasFocusTargetDepth);
      hasInner = null;
      hasRawPrefix = null;
      hasFocusIdx = -1;
      hasFocusTargetDepth = 0;
      focusKind = null;
    }
  };
  const normalizeTwCondVariantKey = (raw) => {
    const s = String(raw || "");
    if (!s) return "";
    if (s.startsWith("[") && s.endsWith("]")) {
      const inner = s.slice(1, -1).trim();
      return inner.startsWith("@") ? `[${inner.toLowerCase()}]` : `[${normalizeCssSelectorCase(inner, { compact: true })}]`;
    }
    if (s.includes("[") || s.includes("(") || s.includes("/")) return s;
    return s.toLowerCase();
  };
  for (const rawV of parts) {
    partIdx++;
    const v = rawV.replace(/^!+/, "");
    const lv = v.toLowerCase();
    if (/^focus-visible$/i.test(v)) {
      if (relScope !== null) {
        addCond(`__self_${lv}`);
      } else {
        demoteHasFocusToCond();
        selfFocusKind = lv;
        selfFocusTargetDepth = targetDepth;
        focusKind = "focus-visible";
        if (selfFocusIdx === -1) selfFocusIdx = partIdx;
      }
    } else if (/^focus$/i.test(v)) {
      if (relScope !== null) {
        addCond(`__self_${lv}`);
      } else {
        demoteHasFocusToCond();
        if (!selfFocusKind || selfFocusKind === "focus-within") {
          selfFocusKind = lv;
          selfFocusTargetDepth = targetDepth;
        }
        if (!focusKind || focusKind === "focus-within") focusKind = "focus";
        if (selfFocusIdx === -1) selfFocusIdx = partIdx;
      }
    } else if (/^focus-within$/i.test(v)) {
      if (relScope !== null) {
        addCond(`__self_${lv}`);
      } else {
        demoteHasFocusToCond();
        if (!selfFocusKind) {
          selfFocusKind = lv;
          selfFocusTargetDepth = targetDepth;
        }
        if (!focusKind) focusKind = "focus-within";
        if (fwFocusIdx === -1) fwFocusIdx = partIdx;
      }
    } else if (DATA_SELF_FOCUS_RE.test(v)) {
      const dfKind = lv.includes("focus-visible") ? "focus-visible" : "focus";
      if (relScope !== null) {
        addCond(`__self_${dfKind}`);
      } else {
        demoteHasFocusToCond();
        if (dfKind === "focus-visible") {
          selfFocusKind = "focus-visible";
          selfFocusTargetDepth = targetDepth;
          focusKind = "focus-visible";
        } else {
          if (!selfFocusKind || selfFocusKind === "focus-within") {
            selfFocusKind = "focus";
            selfFocusTargetDepth = targetDepth;
          }
          if (!focusKind || focusKind === "focus-within") focusKind = "focus";
        }
        if (selfFocusIdx === -1) selfFocusIdx = partIdx;
        if (!relFocusPrefix) relFocusPrefix = v;
      }
    } else {
      const hasRawM = /^has-(?:\[(.*)\]|\((.*)\))$/i.exec(v);
      const hasM =
        hasRawM && /(?<!\\):focus(?:-visible|-within)?(?![a-z-])/i.test(stripNotPseudo(stripCssQuotes(hasRawM[1] ?? hasRawM[2] ?? "").toLowerCase()))
          ? hasRawM
          : null;
      const hasShorthandM = !hasM ? /^has-(focus(?:-visible|-within)?)$/i.exec(v) : null;
      const relHasNamedM =
        !hasM && !hasShorthandM
          ? /^(group|peer|in)-has-(focus(?:-visible|-within)?)(?:\/([a-zA-Z0-9_-]+))?$/i.exec(v)
          : null;
      const relHasArbM =
        !hasM && !hasShorthandM && !relHasNamedM
          ? /^(group|peer|in)-has-(?:\[(.*)\]|\((.*)\))(?:\/([a-zA-Z0-9_-]+))?$/i.exec(v)
          : null;
      const relNamedM =
        !hasM && !hasShorthandM && !relHasNamedM && !relHasArbM
          ? /^(group|peer|in)-(?:(focus(?:-visible|-within)?)|data-(?:\[\s*(focus-visible|focused)(?:\s*=\s*(?:["']?true["']?))?\s*\]|(focus-visible|focused)))(?:\/([a-zA-Z0-9_-]+))?$/i.exec(v)
          : null;
      const relArbM =
        !hasM && !hasShorthandM && !relHasNamedM && !relHasArbM && !relNamedM
          ? /^(group|peer|in)-\[(.*)\](?:\/([a-zA-Z0-9_-]+))?$/i.exec(v)
          : null;
      if (hasM || hasShorthandM) {
        if (!focusKind) {
          focusKind = "has-focus";
          hasInner = hasM ? (hasM[1] ?? hasM[2]) : `:${hasShorthandM[1].toLowerCase()}`;
          hasRawPrefix = normalizeTwCondVariantKey(v);
          hasFocusIdx = partIdx;
          hasFocusTargetDepth = targetDepth;
        } else {
          addCond(normalizeTwCondVariantKey(v));
        }
      } else if (relHasNamedM) {
        demoteHasFocusToCond();
        if (selfFocusKind) {
          addCond(`__self_${selfFocusKind}`, selfFocusTargetDepth);
          selfFocusKind = null;
        }
        const gp = relHasNamedM[1].toLowerCase();
        const fv = relHasNamedM[2].toLowerCase();
        const nm = relHasNamedM[3] || "";
        focusKind = "has-focus";
        hasInner = `:${fv}`;
        relScope = nm ? `${gp}/${nm}` : gp;
        relFocusPrefix = v;
      } else if (
        relHasArbM &&
        /(?<!\\):focus(?:-visible|-within)?(?![a-z-])/i.test(stripNotPseudo(stripCssQuotes(relHasArbM[2] ?? relHasArbM[3] ?? "").toLowerCase()))
      ) {
        demoteHasFocusToCond();
        if (selfFocusKind) {
          addCond(`__self_${selfFocusKind}`, selfFocusTargetDepth);
          selfFocusKind = null;
        }
        const gp = relHasArbM[1].toLowerCase();
        const nm = relHasArbM[4] || "";
        focusKind = "has-focus";
        hasInner = relHasArbM[2] ?? relHasArbM[3];
        relScope = nm ? `${gp}/${nm}` : gp;
        relFocusPrefix = v;
      } else if (relNamedM) {
        demoteHasFocusToCond();
        if (selfFocusKind) {
          addCond(`__self_${selfFocusKind}`, selfFocusTargetDepth);
          selfFocusKind = null;
        }
        const gp = relNamedM[1].toLowerCase();
        const fvRaw = (relNamedM[2] || relNamedM[3] || relNamedM[4] || "").toLowerCase();
        const fv = fvRaw === "focused" ? "focus" : fvRaw;
        const nm = relNamedM[5] || "";
        if (fv === "focus-visible") focusKind = "focus-visible";
        else if (fv === "focus") {
          focusKind = "focus";
        } else {
          focusKind = "focus-within";
        }
        relScope = nm ? `${gp}/${nm}` : gp;
        relFocusPrefix = v;
      } else if (
        relArbM &&
        !/(?<!\\):(?:hover|active)(?![a-zA-Z0-9_-])/i.test(stripNotPseudo(stripCssQuotes(relArbM[2].toLowerCase()))) &&
        /(?<!\\):focus(?:-visible|-within)?(?![a-z-])/i.test(stripNotPseudo(stripCssQuotes(relArbM[2].toLowerCase())))
      ) {
        demoteHasFocusToCond();
        if (selfFocusKind) {
          addCond(`__self_${selfFocusKind}`, selfFocusTargetDepth);
          selfFocusKind = null;
        }
        const gp = relArbM[1].toLowerCase();
        const arbRaw = relArbM[2];
        const arbNoNot = stripNotPseudo(stripCssQuotes(arbRaw));
        const nm = relArbM[3] || "";
        const arbHasFv = /(?<!\\):focus-visible(?![a-z-])/i.test(arbNoNot);
        const arbHasF = !arbHasFv && /(?<!\\):focus(?![a-z-])/i.test(arbNoNot);
        if (arbHasFv) focusKind = "focus-visible";
        else if (arbHasF) {
          focusKind = "focus";
        } else {
          focusKind = "focus-within";
        }
        relScope = nm ? `${gp}/${nm}` : gp;
        relFocusPrefix = v;
        const strippedArb = stripFocusFromArbitrarySelectorDetailed(arbRaw, "focus");
        const extraPred = strippedArb.hasPureFocusBranch
          ? ""
          : normalizeCssSelectorCase(strippedArb.stripped, { compact: true }).replace(/[&\s,]/g, "");
        if (extraPred) {
          addCond(`${gp}-[${extraPred}]${nm ? `/${nm}` : ""}`);
        }
      } else if (isTargetVariant(v)) {
        if (targetIdx === -1) targetIdx = partIdx;
        targetDepth++;
        const targNotFv = isTargetNotFvGuarded(v);
        isSafeNotFocusVisible = targNotFv;
        if (!targNotFv && v.startsWith("[") && v.endsWith("]") && !v.slice(1, -1).trimStart().startsWith("@")) {
          const { prefix, suffix } = splitTargetInnerSuffix(v.slice(1, -1));
          const sufNoNot = stripNotPseudo(stripNonTrueCssQuotes(suffix));
          const sufHasHoverOrActive = /(?<!\\):(?:hover|active)(?![a-zA-Z0-9_-])/i.test(sufNoNot);
          const sufHasFv = /(?<!\\):focus-visible(?![a-z-])/i.test(sufNoNot) || DATA_FV_ATTR_RE.test(sufNoNot);
          const sufHasF = !sufHasFv && (/(?<!\\):focus(?![a-z-])/i.test(sufNoNot) || DATA_FOCUSED_ATTR_RE.test(sufNoNot));
          const sufHasFw = !sufHasFv && !sufHasF && /(?<!\\):focus-within(?![a-z-])/i.test(sufNoNot);
          if (!sufHasHoverOrActive && (sufHasFv || sufHasF || sufHasFw)) {
            demoteHasFocusToCond();
            if (sufHasFv) focusKind = "focus-visible";
            else if (!focusKind || focusKind === "focus-within") focusKind = sufHasF ? "focus" : "focus-within";
            embeddedTargetFocus = true;
            const strippedSuf = stripFocusFromArbitrarySelectorDetailed(suffix, "focus");
            const cleanSuffix = strippedSuf.hasPureFocusBranch ? "" : strippedSuf.stripped;
            targetPrefixes.add(`[${normalizeCssSelectorCase(`${prefix}${cleanSuffix}`, { compact: true })}]`);
          } else {
            targetPrefixes.add(`[${normalizeCssSelectorCase(v.slice(1, -1), { compact: true })}]`);
          }
        } else {
          targetPrefixes.add(normalizeTwCondVariantKey(v));
        }
      } else if (v.startsWith("[") && v.endsWith("]") && !v.slice(1, -1).trimStart().startsWith("@")) {
        if (isNotFvVariant(v)) isSafeNotFocusVisible = true;
        const inner = v.slice(1, -1).trim();
        const innerNoNot = stripNotPseudo(stripNonTrueCssQuotes(inner));
        const hasExt = extractTopLevelHasFocusArgs(innerNoNot);
        const outsideHasFv = /(?<!\\):focus-visible(?![a-z-])/i.test(hasExt.outsideHasStr);
        const outsideHasF = !outsideHasFv && /(?<!\\):focus(?![a-z-])/i.test(hasExt.outsideHasStr);
        const outsideHasFw = !outsideHasFv && !outsideHasF && /(?<!\\):focus-within(?![a-z-])/i.test(hasExt.outsideHasStr);
        if (hasExt.hasFocusArgs.length > 0 && !outsideHasFv && !outsideHasF && !outsideHasFw) {
          if (!focusKind) {
            focusKind = "has-focus";
            hasInner = hasExt.hasFocusArgs.join(",");
            hasRawPrefix = `[${normalizeCssSelectorCase(inner, { compact: true })}]`;
            hasFocusIdx = partIdx;
            hasFocusTargetDepth = targetDepth;
          } else {
            addCond(`[${normalizeCssSelectorCase(inner, { compact: true })}]`);
          }
          const strippedHas = stripFocusFromArbitrarySelector(inner, "has-focus");
          if (strippedHas) {
            addCond(normalizeTwCondVariantKey(strippedHas));
          }
        } else {
          const innerHasDataFv = DATA_FV_ATTR_RE.test(innerNoNot);
          const innerHasDataF = !innerHasDataFv && DATA_FOCUSED_ATTR_RE.test(innerNoNot);
          const innerHasFv = /(?<!\\):focus-visible(?![a-z-])/i.test(innerNoNot) || innerHasDataFv;
          const innerHasF = !innerHasFv && (/(?<!\\):focus(?![a-z-])/i.test(innerNoNot) || innerHasDataF);
          const innerHasFw = !innerHasFv && !innerHasF && /(?<!\\):focus-within(?![a-z-])/i.test(innerNoNot);
          if (innerHasFv || innerHasF || innerHasFw) {
            demoteHasFocusToCond();
            if (innerHasFv) focusKind = "focus-visible";
            else if (!focusKind || focusKind === "focus-within") focusKind = innerHasF ? "focus" : "focus-within";
            if ((innerHasFv || innerHasF) && relScope === null && selfFocusIdx === -1) selfFocusIdx = partIdx;
            if (innerHasFw && relScope === null && fwFocusIdx === -1) fwFocusIdx = partIdx;
            const strippedFocus = stripFocusFromArbitrarySelectorDetailed(inner, "focus");
            if (!strippedFocus.hasPureFocusBranch) {
              const remKey = strippedFocus.matchedFocus
                ? strippedFocus.stripped
                  ? `[${normalizeCssSelectorCase(strippedFocus.stripped, { compact: true })}]`
                  : null
                : `[${normalizeCssSelectorCase(inner, { compact: true })}]`;
              if (remKey) addCond(remKey);
            } else if ((innerHasDataFv || innerHasDataF) && relScope === null && !relFocusPrefix) {
              relFocusPrefix = v;
            }
          } else {
            addCond(`[${normalizeCssSelectorCase(inner, { compact: true })}]`);
          }
        }
      } else {
        if (isNotFvVariant(v)) isSafeNotFocusVisible = true;
        addCond(normalizeTwCondVariantKey(v));
      }
    }
  }
  const effectiveFocusIdx =
    selfFocusIdx !== -1
      ? selfFocusIdx
      : focusKind === "focus-within"
      ? fwFocusIdx
      : focusKind === "has-focus"
      ? hasFocusIdx
      : -1;
  const focusTargetOrder = embeddedTargetFocus
    ? "after"
    : effectiveFocusIdx !== -1 && targetIdx !== -1
    ? effectiveFocusIdx < targetIdx
      ? "before"
      : "after"
    : null;
  return { focusKind, hasInner, relScope, relFocusPrefix, condPrefixes, targetPrefixes, focusTargetOrder, isSafeNotFocusVisible: isSafeNotFocusVisible && focusKind !== "focus-visible" };
}

const TW_NESTED_BRACKET = "\\[(?:[^\\[\\]\\s`;]|\\[[^\\[\\]\\s`;]*\\])+\\]";
const TW_VAL_BRACKET_INNER = "(?:[^\\[\\]\\s\"'`;]|\\[[^\\[\\]\\s\"'`;]*\\])+";
const TW_VAL_BRACKET = `\\[${TW_VAL_BRACKET_INNER}\\]`;
const TW_NESTED_PAREN = "\\((?:[^()\\s`;]|\\([^()\\s`;]*\\))+\\)";
export const TW_VARIANT_SEG = `(?:(?:\\*{1,2}|@?${TW_NESTED_BRACKET}|@?[a-zA-Z0-9_-]+(?:-(?:${TW_NESTED_BRACKET}|${TW_NESTED_PAREN}))?)(?:/[a-zA-Z0-9_-]+)?):`;
export const TW_TRANS_ALL_CORE = `(?:transition-all|transition-\\[[^\\]\\s\`;]*?(?<![a-zA-Z0-9-])all(?![a-zA-Z0-9-])[^\\]\\s\`;]*\\]|\\[transition(?:-property)?:[^\\]\\s\`;]*?(?<![a-zA-Z0-9-])all(?![a-zA-Z0-9-])[^\\]\\s\`;]*\\])`;
export const TW_VW_CORE = `(?:(?:(?:min-|max-)?w|size)-screen(?![a-zA-Z0-9_-])|(?:min-|max-)?(?:w|size)-\\[[^\\]\\s\`;]*?(?<![a-zA-Z0-9]|[a-zA-Z0-9]-)100(?:\\.0+)?vw(?![a-zA-Z0-9]|-[a-zA-Z])[^\\]\\s\`;]*\\]|\\[(?:min-|max-)?(?:width|inline-size):[^\\]\\s\`;]*?(?<![a-zA-Z0-9]|[a-zA-Z0-9]-)100(?:\\.0+)?vw(?![a-zA-Z0-9]|-[a-zA-Z])[^\\]\\s\`;]*\\])`;
const TW_SHADOW_VIS_BODY = `(?:shadow-${TW_NESTED_BRACKET}|\\[box-shadow:${TW_VAL_BRACKET_INNER}\\])`;
const TW_ZERO_LEN_OR_NONE = `(?:(?:length|color):)?(?:${ZERO_CSS_LEN_SRC}|none|hidden|transparent)`;
const TW_INV_BORDER_SIDE_RE = new RegExp(`^border-(?:t|r|b|l|x|y|s|e)-(?:0|none|hidden|transparent|\\[${TW_ZERO_LEN_OR_NONE}\\])$`, "i");
const TW_INV_ARBITRARY_ZERO_RE = new RegExp(`^(?:(?:inset-)?ring|border|outline)-\\[${TW_ZERO_LEN_OR_NONE}\\]$`, "i");
const TW_ZERO_ALPHA_MOD = "(?:\\/(?:(?:0(?:\\.0+)?|\\.0+)%?|\\[(?:0(?:\\.0+)?|\\.0+)%?\\]))";
const TW_OUTLINE_REM_BODY = `(?:outline-(?:none|0|hidden|transparent|opacity-(?:0+(?:\\.0+)?|\\[(?:0+(?:\\.0+)?|\\.0+)%?\\])|${TW_NESTED_BRACKET}${TW_ZERO_ALPHA_MOD}?|(?!offset-)[^\\s"'\`;/]+${TW_ZERO_ALPHA_MOD})|\\[outline(?:-(?:style|width|color))?:(?:${TW_ZERO_LEN_OR_NONE}|${TW_VAL_BRACKET_INNER})\\])`;
const TW_VAL_CHAR = `(?:[a-zA-Z0-9_/.#%-]|${TW_VAL_BRACKET}|\\([^\\s"'\`;)]+\\))+`;
const TW_ARB_BORDER_SIDE =
  "(?:-(?:inline-start|inline-end|block-start|block-end|top|right|bottom|left|inline|block|[trblxyse]))?";
const TW_ARB_COLOR_RE = new RegExp(
  `(?<=^|[\\s"'\`:!])((?:bg|text|border${TW_ARB_BORDER_SIDE}|divide(?:-[xy])?|fill|stroke|(?:inset-)?ring(?:-offset)?|from|to|via|accent|outline|decoration|(?:drop-|inset-|text-)?shadow|caret|placeholder)-\\[(?:[^\\[\\]\\s]|\\[[^\\[\\]\\s]*\\])+\\]!?|\\[(?:color|background(?:-color|-image)?|border${TW_ARB_BORDER_SIDE}(?:-color)?|outline(?:-color)?|(?:box|text)-shadow|fill|stroke|accent-color|caret-color):(?:[^\\[\\]\\s]|\\[[^\\[\\]\\s]*\\])+\\]!?)`,
  "gi"
);
const TW_ARB_SPACE_RE =
  /(?<=^|[\s"'`:!])(-?(?:p|px|py|pt|pr|pb|pl|ps|pe|m|mx|my|mt|mr|mb|ml|ms|me|gap|gap-x|gap-y|space-x|space-y|rounded(?:-[a-z]+)?|(?:min-|max-)?(?:w|h|size)|inset(?:-[xy])?|top|right|bottom|left|start|end)-\[-?\d+(?:\.\d+)?px\]!?|\[(?:padding|margin|gap|row-gap|column-gap|width|height|min-width|max-width|min-height|max-height|inset|top|right|bottom|left|border-radius)(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?:[\s_]*-?\d+(?:\.\d+)?px\]!?)/gi;
// Arbitrary px font sizes (text-[11px], text-[length:11px], [font-size:11px]); var()/theme references and rem stay allowed, as for spacing.
export const TW_ARB_FONT_SIZE_RE =
  /(?<=^|[\s"'`:!])(text-\[(?:length:)?(?:\d+(?:\.\d+)?|\.\d+)px\](?:\/[^\s"'`;\]]+\]?)?!?|\[font-size:[\s_]*(?:\d+(?:\.\d+)?|\.\d+)px\]!?)/gi;
const REFLEX_HEX_RE = /(?<![&\\#.])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-fA-F_-])/g;
const REFLEX_IMP_RE = /!\s*important\b/gi;
function scanTwHashVariantSpans(src) {
  const spans = [];
  const str = String(src || "");
  if (!str.includes("#") || !str.includes("[")) return spans;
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
// Legacy inline Floor rules of the file scan; module rules (rules/index.mjs) are added from the registry.
const FLOOR_EVALUATED_RULES = [
  "dsaf/no-transition-all",
  "dsaf/no-layout-transition",
  "dsaf/no-100vw",
  "dsaf/no-outline-none-naked",
  "dsaf/no-autoplay-unmuted",
  "dsaf/no-hidden-at-rest",
  "dsaf/no-hover-on-disabled",
  "dsaf/a11y-image-alt",
  "dsaf/a11y-html-has-lang",
  "dsaf/a11y-document-title",
  "dsaf/a11y-label",
  "dsaf/a11y-select-name",
  "dsaf/a11y-click-events-have-key-events",
  "dsaf/a11y-interactive-supports-focus",
  "dsaf/a11y-positive-tabindex",
  "dsaf/a11y-no-autofocus",
  "dsaf/a11y-aria-roles",
  "dsaf/a11y-aria-props",
  "dsaf/a11y-aria-valid-attr-value",
  "dsaf/a11y-aria-required-attr",
  "dsaf/a11y-aria-hidden-focus",
  "dsaf/a11y-media-has-caption",
  "dsaf/a11y-frame-title",
  "dsaf/a11y-no-duplicate-id",
  "dsaf/a11y-nested-interactive",
  "dsaf/a11y-button-name",
  "dsaf/a11y-link-name",
  "dsaf/a11y-anchor-is-valid",
  "dsaf/a11y-autocomplete-valid",
  "dsaf/a11y-table-headers",
  "dsaf/a11y-landmark-unique",
  "dsaf/a11y-heading-order",
  ...fileScanRuleIds("floor"),
];
// (dsaf/a11y-landmark-main is Reflex: see REFLEX rule lists / RULE_CATALOG)
const REFLEX_EVALUATED_RULES_BASE = [
  "dsaf/hardcoded-color",
  "dsaf/important-override",
  "dsaf/tailwind-arbitrary",
  "dsaf/no-unguarded-ime-keydown",
  "dsaf/disabled-cursor",
  "dsaf/no-physical-properties",
  "dsaf/focus-outline-keyboard-only",
  "dsaf/no-classname-clobber",
  "dsaf/no-dark-variant-override",
  "dsaf/no-spectral-tailwind-color",
  "dsaf/token-role-mismatch",
  "dsaf/no-useless-hover",
  "dsaf/no-component-color-override",
  "dsaf/shadow-part-drift",
  "dsaf/a11y-landmark-main",
  ...fileScanRuleIds("reflex"),
];
const REFLEX_EVALUATED_RULES_MOTION = [...REFLEX_EVALUATED_RULES_BASE, "dsaf/motion-raw-timing"];
const ALL_EVALUATED_RULES_BASE = [...FLOOR_EVALUATED_RULES, ...REFLEX_EVALUATED_RULES_BASE];
const ALL_EVALUATED_RULES_MOTION = [...FLOOR_EVALUATED_RULES, ...REFLEX_EVALUATED_RULES_MOTION];
// Project custom rules (dsaf.config.json `customRules`, custom-rules.mjs) join these lists while they are active, so a
// `dsaf-ignore` of one that waives nothing is reported as unused like any built-in rule of the file scan.
{
  const lists = [[FLOOR_EVALUATED_RULES, ["floor"]], [REFLEX_EVALUATED_RULES_BASE, ["reflex"]], [REFLEX_EVALUATED_RULES_MOTION, ["reflex"]], [ALL_EVALUATED_RULES_BASE, ["floor", "reflex"]], [ALL_EVALUATED_RULES_MOTION, ["floor", "reflex"]]].map(([list, tiers]) => ({ list, tiers, base: list.length }));
  onCustomRulesChange((rules) => {
    for (const { list, tiers, base } of lists) {
      list.length = base;
      for (const t of tiers) list.push(...fileScanRuleIds(t, rules));
    }
  });
}
const BORDER_SIDE_WORD_MAP = {
  top: "t",
  right: "r",
  bottom: "b",
  left: "l",
  inline: "x",
  block: "y",
  "inline-start": "s",
  "inline-end": "e",
  "block-start": "t",
  "block-end": "b",
  t: "t",
  r: "r",
  b: "b",
  l: "l",
  x: "x",
  y: "y",
  s: "s",
  e: "e",
};
const TW_BORDER_VIS_BODY =
  `(?:border(?![a-zA-Z0-9_-])|border-(?!none\\b|0\\b|transparent\\b|hidden\\b|collapse\\b|separate\\b|spacing-|opacity-|\\[${TW_ZERO_LEN_OR_NONE}\\])${TW_VAL_CHAR}|\\[border${TW_ARB_BORDER_SIDE}(?:-(?:style|width|color))?:(?!${TW_ZERO_LEN_OR_NONE}\\])(?:${TW_VAL_BRACKET_INNER})\\])`;
const TW_RING_VIS_BODY =
  `(?:(?:inset-)?ring(?![a-zA-Z0-9_-])|(?:inset-)?ring-(?!0\\b|none\\b|transparent\\b|offset-|inset\\b|opacity-|\\[${TW_ZERO_LEN_OR_NONE}\\])${TW_VAL_CHAR})`;
const TW_OUTLINE_VIS_BODY =
  `(?:outline(?![a-zA-Z0-9_-])|outline-(?!none\\b|0\\b|hidden\\b|transparent\\b|offset-|opacity-|\\[${TW_ZERO_LEN_OR_NONE}\\])${TW_VAL_CHAR}|\\[outline(?:-(?:style|width|color))?:(?!${TW_ZERO_LEN_OR_NONE}\\])(?:${TW_VAL_BRACKET_INNER})\\])`;
const TW_ARB_COLOR_PREFIX_RE =
  "(?:bg|text|border(?:-(?:t|r|b|l|x|y|s|e))?|divide|fill|stroke|(?:inset-)?ring(?:-offset)?|from|to|via|accent|outline|decoration|shadow|caret|placeholder)";

function findTwBalancedEnd(s, openIdx, openCh, closeCh) {
  let depth = 1;
  let q = null;
  for (let i = openIdx + 1; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === "\\" && i + 1 < s.length) {
        i++;
        continue;
      }
      if (ch === q) q = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
    } else if (ch === openCh) {
      depth++;
    } else if (ch === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export function scanTwTokensWithOffsets(str) {
  const s = String(str || "");
  const tokens = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && (/\s/.test(s[i]) || s[i] === '"' || s[i] === "'" || s[i] === "`" || s[i] === ";")) {
      i++;
    }
    if (i >= s.length) break;
    const tokStart = i;
    let br = 0;
    let par = 0;
    let q = null;
    while (i < s.length) {
      const ch = s[i];
      if (q) {
        if (ch === "\\" && i + 1 < s.length) {
          i += 2;
          continue;
        }
        if (ch === q || ch === "\n") q = null;
        i++;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        if (br === 0 && par === 0) break;
        q = ch;
        i++;
        continue;
      }
      if (br === 0 && par === 0 && (/\s/.test(ch) || ch === ";")) break;
      if (ch === "[") br++;
      else if (ch === "]") br = Math.max(0, br - 1);
      else if (ch === "(") par++;
      else if (ch === ")") par = Math.max(0, par - 1);
      i++;
    }
    if (i > tokStart) {
      tokens.push({ tok: s.slice(tokStart, i), index: tokStart, end: i });
    }
  }
  return tokens;
}

function isValidTwVariantSegment(seg) {
  if (!seg || /[\s`]/.test(seg)) return false;
  if (seg === "*" || seg === "**") return true;
  let p = seg.startsWith("@") ? 1 : 0;
  if (seg[p] === "[") {
    const endBr = findTwBalancedEnd(seg, p, "[", "]");
    if (endBr <= p + 1) return false;
    p = endBr + 1;
    if (p === seg.length) return true;
    return /^\/[a-zA-Z0-9_-]+$/.test(seg.slice(p));
  }
  const nameM = /^[a-zA-Z0-9_-]+/.exec(seg.slice(p));
  if (!nameM) return false;
  p += nameM[0].length;
  if (p < seg.length && (seg[p] === "[" || seg[p] === "(")) {
    if (seg[p - 1] !== "-") return false;
    const closeCh = seg[p] === "[" ? "]" : ")";
    const endDel = findTwBalancedEnd(seg, p, seg[p], closeCh);
    if (endDel <= p + 1) return false;
    p = endDel + 1;
  }
  if (p === seg.length) return true;
  return /^\/[a-zA-Z0-9_-]+$/.test(seg.slice(p));
}

export function splitTwTokenParts(rawTok) {
  const tok = String(rawTok || "");
  if (!tok || /[\s`]/.test(tok)) {
    return { valid: false, tok, prefix: "", variantCount: 0, core: "", coreStart: 0, coreEnd: 0, leadBang: false, coreBang: false, trailBang: "" };
  }
  let i = 0;
  let leadBang = false;
  if (i < tok.length && tok[i] === "!") {
    leadBang = true;
    i++;
  }
  const bodyStart = i;
  const sepCols = [];
  let br = 0;
  let par = 0;
  let q = null;
  for (let k = bodyStart; k < tok.length; k++) {
    const ch = tok[k];
    if (q) {
      if (ch === "\\" && k + 1 < tok.length) {
        k++;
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
    else if (ch === ":" && br === 0 && par === 0) sepCols.push(k);
  }
  if (br !== 0 || par !== 0 || q !== null) {
    return { valid: false, tok, prefix: "", variantCount: 0, core: "", coreStart: 0, coreEnd: 0, leadBang, coreBang: false, trailBang: "" };
  }
  let prevStart = bodyStart;
  for (const colIdx of sepCols) {
    const seg = tok.slice(prevStart, colIdx);
    if (!isValidTwVariantSegment(seg)) {
      return { valid: false, tok, prefix: "", variantCount: 0, core: "", coreStart: 0, coreEnd: 0, leadBang, coreBang: false, trailBang: "" };
    }
    prevStart = colIdx + 1;
  }
  let coreStart = prevStart;
  let coreBang = false;
  if (sepCols.length > 0 && coreStart < tok.length && tok[coreStart] === "!") {
    coreBang = true;
    coreStart++;
  }
  let coreEnd = tok.length;
  if (coreEnd > coreStart && tok[coreEnd - 1] === "!") coreEnd--;
  const core = tok.slice(coreStart, coreEnd);
  if (!core || core.startsWith("!") || core.endsWith("!")) {
    return { valid: false, tok, prefix: "", variantCount: 0, core: "", coreStart: 0, coreEnd: 0, leadBang, coreBang, trailBang: "" };
  }
  return {
    valid: true,
    tok,
    prefix: tok.slice(0, coreStart),
    variantCount: sepCols.length,
    core,
    coreStart,
    coreEnd,
    leadBang,
    coreBang,
    trailBang: tok.slice(coreEnd),
  };
}

const TW_OUTLINE_REM_CORE_RE = new RegExp(`^${TW_OUTLINE_REM_BODY}$`, "i");
const TW_FOCUS_REP_CORE_RE = new RegExp(`^(?:${TW_RING_VIS_BODY}|${TW_OUTLINE_VIS_BODY}|${TW_BORDER_VIS_BODY}|${TW_SHADOW_VIS_BODY})$`, "i");
const TW_OUTLINE_VIS_CORE_RE = new RegExp(`^${TW_OUTLINE_VIS_BODY}$`, "i");
const TW_RING_BORDER_CORE_RE = new RegExp(
  `^(?:(?:inset-ring|ring|border|outline|shadow)(?:-[^\\s"'\`;]+)?|\\[(?:inset-ring|ring|border${TW_ARB_BORDER_SIDE}|outline|box-shadow)(?:-(?:style|width|color))?:(?:${TW_VAL_BRACKET_INNER})\\])$`,
  "i"
);
const TW_TRANS_ALL_CORE_RE = new RegExp(`^${TW_TRANS_ALL_CORE}$`, "i");
const TW_VW_CORE_RE = new RegExp(`^${TW_VW_CORE}$`, "i");

export function normalizeTwArbitraryCustomProps(core) {
  return String(core || "")
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, "j")
    .replace(/--[a-zA-Z0-9_-]+/g, "--v");
}

export function isTw100vwCore(core) {
  return TW_VW_CORE_RE.test(normalizeTwArbitraryCustomProps(core));
}

export function isTwTransitionAllCore(core) {
  return TW_TRANS_ALL_CORE_RE.test(normalizeTwArbitraryCustomProps(core));
}

// C2: bounded memo for pure string -> value selector helpers. The focus/border coverage checks call them once per
// (rule, candidate rule) pair, so a 1 MB stylesheet re-normalised the same few thousand selectors millions of times.
// Results are shared: callers must not mutate a returned array/object (none do).
// The memo hangs off the (hoisted) function object, so there is no module-evaluation-order hazard.
function memoSelectorCall(fn, key) {
  if (typeof key !== "string") return fn(key);
  const memo = fn.memo || (fn.memo = new Map());
  let v = memo.get(key);
  if (v === undefined && !memo.has(key)) {
    if (memo.size >= 50000) memo.clear();
    memo.set(key, (v = fn(key)));
  }
  return v;
}
function normalizeCssSelectorCaseDefault(sel) {
  return normalizeCssSelectorCaseUncached(sel, {});
}
function normalizeCssSelectorCaseCompact(sel) {
  return normalizeCssSelectorCaseUncached(sel, { compact: true });
}

export function normalizeCssSelectorCase(sel, opts = {}) {
  return memoSelectorCall(opts.compact ? normalizeCssSelectorCaseCompact : normalizeCssSelectorCaseDefault, sel);
}

function normalizeCssSelectorCaseUncached(sel, opts = {}) {
  const compact = Boolean(opts.compact);
  const str = String(sel || "").trim();
  if (!str) return "";
  const branches = splitTopLevelCommas(str);
  if (branches.length > 1) {
    return branches.map((b) => normalizeCssSelectorCase(b, opts)).filter(Boolean).join(compact ? "," : ", ");
  }
  const normalizeAttrBlock = (rawInner) => {
    let opStart = -1;
    let opEnd = -1;
    let q = null;
    for (let k = 0; k < rawInner.length; k++) {
      const c = rawInner[k];
      if (q) {
        if (c === "\\" && k + 1 < rawInner.length) k++;
        else if (c === q) q = null;
        continue;
      }
      if (c === '"' || c === "'") { q = c; continue; }
      if (c === "\\" && k + 1 < rawInner.length) { k++; continue; }
      if (c === "=") { opStart = k; opEnd = k + 1; break; }
      if (/[~|^$*]/.test(c) && rawInner[k + 1] === "=") {
        opStart = k;
        opEnd = k + 2;
        break;
      }
    }
    if (opStart === -1) {
      return `[${rawInner.replace(/\s+/g, " ").trim().toLowerCase()}]`;
    }
    const attrName = rawInner.slice(0, opStart).trim().toLowerCase();
    const op = rawInner.slice(opStart, opEnd);
    const rest = rawInner.slice(opEnd).trim();
    if (!rest) return `[${attrName}${op}]`;
    let valTok = "";
    let flag = "";
    if (rest[0] === '"' || rest[0] === "'") {
      const rq = rest[0];
      let j = 1;
      while (j < rest.length) {
        if (rest[j] === "\\" && j + 1 < rest.length) { j += 2; continue; }
        if (rest[j] === rq) break;
        j++;
      }
      if (j < rest.length) {
        valTok = rest.slice(0, j + 1);
        const rawAfter = rest.slice(j + 1);
        flag = (compact ? rawAfter.replace(/^[\s_]+/, "") : rawAfter).trim().toLowerCase();
      } else {
        valTok = rest;
      }
    } else {
      let sp = -1;
      for (let j = 0; j < rest.length; j++) {
        if (rest[j] === "\\" && j + 1 < rest.length) { j++; continue; }
        if (/\s/.test(rest[j]) || (compact && rest[j] === "_" && j > 0 && /^[is]$/i.test(rest.slice(j + 1).trim()))) {
          sp = j;
          break;
        }
      }
      if (sp === -1) valTok = rest;
      else {
        valTok = rest.slice(0, sp);
        const rawAfter = rest.slice(sp + 1);
        flag = (compact ? rawAfter.replace(/^[\s_]+/, "") : rawAfter).trim().toLowerCase();
      }
    }
    const valOut = flag === "i" ? valTok.toLowerCase() : valTok;
    return `[${attrName}${op}${valOut}${flag ? `${compact ? "_" : " "}${flag}` : ""}]`;
  };
  let out = "";
  let i = 0;
  while (i < str.length) {
    const ch = str[i];
    if (/\s/.test(ch)) {
      while (i < str.length && /\s/.test(str[i])) i++;
      if (out && !/[>+~(\s]$/.test(out) && i < str.length && !/[>+~)]/.test(str[i])) {
        out += " ";
      }
      continue;
    }
    if (ch === ">" || ch === "+" || ch === "~") {
      out = out.replace(/ +$/, "");
      if (compact) {
        out += ch;
        i++;
        while (i < str.length && /\s/.test(str[i])) i++;
      } else {
        out += out ? ` ${ch}` : ch;
        i++;
        while (i < str.length && /\s/.test(str[i])) i++;
        if (i < str.length && str[i] !== ")") out += " ";
      }
      continue;
    }
    if (ch === "\\" && i + 1 < str.length) {
      out += str.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < str.length) {
        if (str[j] === "\\" && j + 1 < str.length) { j += 2; continue; }
        if (str[j] === ch) { j++; break; }
        j++;
      }
      out += str.slice(i, j);
      i = j;
      continue;
    }
    if (ch === "[") {
      let q = null;
      let j = i + 1;
      while (j < str.length) {
        const bc = str[j];
        if (q) {
          if (bc === "\\" && j + 1 < str.length) j++;
          else if (bc === q) q = null;
        } else if (bc === '"' || bc === "'") q = bc;
        else if (bc === "\\" && j + 1 < str.length) j++;
        else if (bc === "]") break;
        j++;
      }
      if (j < str.length && str[j] === "]") {
        out += normalizeAttrBlock(str.slice(i + 1, j));
        i = j + 1;
      } else {
        out += str.slice(i);
        break;
      }
      continue;
    }
    if (ch === "." || ch === "#") {
      out += ch;
      i++;
      while (i < str.length) {
        if (str[i] === "\\" && i + 1 < str.length) {
          out += str.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (str[i] === "_" && compact) break;
        if (/[A-Za-z0-9_-]/.test(str[i]) || str.charCodeAt(i) >= 128) {
          out += str[i++];
          continue;
        }
        break;
      }
      continue;
    }
    if (ch === ":") {
      const colons = str[i + 1] === ":" ? "::" : ":";
      i += colons.length;
      const nmM = /^[a-zA-Z0-9_-]+/.exec(str.slice(i));
      if (!nmM) {
        out += colons;
        continue;
      }
      const pName = nmM[0].toLowerCase();
      i += nmM[0].length;
      out += `${colons}${pName}`;
      if (str[i] === "(") {
        let pd = 1;
        let pq = null;
        let pbr = 0;
        let k = i + 1;
        while (k < str.length && pd > 0) {
          const pc = str[k];
          if (pq) {
            if (pc === "\\" && k + 1 < str.length) k++;
            else if (pc === pq) pq = null;
          } else if (pc === "\\" && k + 1 < str.length) {
            k++;
          } else if (pc === '"' || pc === "'") {
            pq = pc;
          } else if (pc === "[") {
            pbr++;
          } else if (pc === "]" && pbr > 0) {
            pbr--;
          } else if (pbr === 0) {
            if (pc === "(") pd++;
            else if (pc === ")") pd--;
          }
          k++;
        }
        if (pd === 0) {
          const arg = str.slice(i + 1, k - 1);
          if (colons === ":" && (pName === "is" || pName === "where" || pName === "not" || pName === "has")) {
            out += `(${normalizeCssSelectorCase(arg, opts)})`;
          } else if (colons === ":" && (pName === "nth-child" || pName === "nth-last-child")) {
            let iq = null, ibr = 0, ipar = 0, ofPos = -1, ofEnd = -1;
            for (let mIdx = 0; mIdx < arg.length; mIdx++) {
              const mc = arg[mIdx];
              if (iq) {
                if (mc === "\\" && mIdx + 1 < arg.length) mIdx++;
                else if (mc === iq) iq = null;
                continue;
              }
              if (mc === '"' || mc === "'") iq = mc;
              else if (mc === "\\") mIdx++;
              else if (mc === "[") ibr++;
              else if (mc === "]" && ibr > 0) ibr--;
              else if (mc === "(") ipar++;
              else if (mc === ")" && ipar > 0) ipar--;
              else if (ibr === 0 && ipar === 0 && mIdx > 0 && /\s/.test(arg[mIdx - 1])) {
                const ofM = /^of(?=\s)/i.exec(arg.slice(mIdx));
                if (ofM) {
                  ofPos = mIdx;
                  ofEnd = mIdx + 2;
                  break;
                }
              }
            }
            if (ofPos !== -1) {
              const anb = arg.slice(0, ofPos).replace(/\s+/g, " ").trim().toLowerCase();
              const ofSel = normalizeCssSelectorCase(arg.slice(ofEnd), opts);
              out += `(${anb} of ${ofSel})`;
            } else {
              out += `(${arg.replace(/\s+/g, " ").trim().toLowerCase()})`;
            }
          } else if (colons === "::" && pName === "part") {
            out += `(${arg.replace(/\s+/g, " ").trim()})`;
          } else {
            out += `(${arg.replace(/\s+/g, " ").trim().toLowerCase()})`;
          }
          i = k;
        }
      }
      continue;
    }
    if (/[A-Z]/.test(ch)) {
      out += ch.toLowerCase();
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out.trim();
}

function parseSimpleCompoundAtoms(rawSel) {
  return memoSelectorCall(parseSimpleCompoundAtomsUncached, rawSel);
}
function parseSimpleCompoundAtomsUncached(rawSel) {
  const s = normalizeCssSelectorCase(
    String(rawSel || "").replace(/(?<!\\):focus(?:-visible|-within)?(?![a-zA-Z0-9_-])/gi, "")
  );
  if (!s) return [];
  const atoms = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === "*") {
      i++;
      continue;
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
      atoms.push(s.slice(i, k).replace(/\s+/g, " "));
      i = k;
      continue;
    }
    if (ch === "." || ch === "#") {
      const m = /^[.#](?:\\.|[a-z0-9_-])+/i.exec(s.slice(i));
      if (!m) return null;
      atoms.push(m[0]);
      i += m[0].length;
      continue;
    }
    if (ch === ":") {
      if (s[i + 1] === ":") return null;
      const m = /^:[a-z0-9_-]+(?:\([^)]*\))?/i.exec(s.slice(i));
      if (!m) return null;
      if (/^:(?:is|where|not|has)\(/i.test(m[0])) return null;
      atoms.push(m[0]);
      i += m[0].length;
      continue;
    }
    if (/[a-z_-]/i.test(ch) && i === 0) {
      const m = /^[a-z][a-z0-9_-]*/i.exec(s);
      if (!m) return null;
      atoms.push(`tag:${m[0]}`);
      i += m[0].length;
      continue;
    }
    return null;
  }
  return atoms;
}

function selectorCoversSubject(repSubj, remSubj) {
  const repClean = memoSelectorCall(stripFocusAndNormalizeSubject, String(repSubj || ""));
  const remClean = memoSelectorCall(stripFocusAndNormalizeSubject, String(remSubj || ""));
  if (!repClean || repClean === "*") return true;
  if (repClean === remClean) return true;
  const repAtoms = parseSimpleCompoundAtoms(repClean);
  const remAtoms = parseSimpleCompoundAtoms(remClean);
  if (!repAtoms || !remAtoms || repAtoms.length === 0) return false;
  return repAtoms.every((a) => remAtoms.includes(a));
}

function stripFocusAndNormalizeSubject(str) {
  return normalizeCssSelectorCase(str.replace(/(?<!\\):focus(?:-visible|-within)?(?![a-zA-Z0-9_-])/gi, ""));
}

function unwrapOuterIsWhere(sel) {
  return memoSelectorCall(unwrapOuterIsWhereUncached, sel);
}
function unwrapOuterIsWhereUncached(sel) {
  const trS = String(sel || "").trim();
  const m = /^:(is|where)\(/i.exec(trS);
  if (!m) return null;
  let d = 1;
  let q = null;
  let k = m[0].length;
  while (k < trS.length && d > 0) {
    const ch = trS[k];
    if (q) {
      if (ch === "\\" && k + 1 < trS.length) k++;
      else if (ch === q) q = null;
    } else if (ch === '"' || ch === "'") {
      q = ch;
    } else if (ch === "(") {
      d++;
    } else if (ch === ")") {
      d--;
      if (d === 0) break;
    }
    k++;
  }
  if (d !== 0 || k !== trS.length - 1) return null;
  return trS.slice(m[0].length, k);
}

function hasTopLevelCssCombinator(selPart) {
  const str = String(selPart || "").trim();
  let p = 0;
  let b = 0;
  let q = null;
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
    else if (p === 0 && b === 0 && /[\s>+~]/.test(ch)) return true;
  }
  return false;
}

function combineIsWhereBranch(prefix, pt, suffix) {
  if (/^[a-zA-Z]/.test(suffix)) return null;
  const nonCombPrefix = prefix.length > 0 && !/[\s>+~]$/.test(prefix);
  if (!nonCombPrefix) return `${prefix}${pt}${suffix}`;
  if (hasTopLevelCssCombinator(pt)) return null;
  if (pt === "*") return `${prefix}${suffix}`;
  if (/^[.#:\[]/.test(pt)) return `${prefix}${pt}${suffix}`;
  if (pt.startsWith("*")) {
    const ptRest = pt.slice(1);
    return /^[.#:\[]/.test(ptRest) ? `${prefix}${ptRest}${suffix}` : null;
  }
  const ptTagM = /^([a-zA-Z][a-zA-Z0-9_-]*)(.*)$/.exec(pt);
  if (!ptTagM) return null;
  const [, ptTag, ptRest] = ptTagM;
  if (ptRest && !/^[.#:\[]/.test(ptRest)) return null;
  let lastCombEnd = 0;
  let cp = 0;
  let cb = 0;
  let cq = null;
  for (let idx = 0; idx < prefix.length; idx++) {
    const c = prefix[idx];
    if (cq) {
      if (c === "\\" && idx + 1 < prefix.length) {
        idx++;
        continue;
      }
      if (c === cq) cq = null;
      continue;
    }
    if (c === '"' || c === "'") cq = c;
    else if (c === "\\") idx++;
    else if (c === "(") cp++;
    else if (c === ")" && cp > 0) cp--;
    else if (c === "[") cb++;
    else if (c === "]" && cb > 0) cb--;
    else if (cp === 0 && cb === 0 && /[\s>+~]/.test(c)) lastCombEnd = idx + 1;
  }
  const prefixHead = prefix.slice(0, lastCombEnd);
  const prefixTail = prefix.slice(lastCombEnd);
  const preTagM = /^([a-zA-Z][a-zA-Z0-9_-]*)(.*)$/.exec(prefixTail);
  if (preTagM) {
    if (preTagM[1].toLowerCase() !== ptTag.toLowerCase()) return null;
    return `${prefix}${ptRest}${suffix}`;
  }
  const tailNoStar = prefixTail.startsWith("*") ? prefixTail.slice(1) : prefixTail;
  if (tailNoStar && !/^[.#:\[]/.test(tailNoStar)) return null;
  return `${prefixHead}${ptTag}${tailNoStar}${ptRest}${suffix}`;
}

function expandTopLevelIsWhereBranches(sel, maxBranches) {
  return maxBranches === undefined
    ? memoSelectorCall(expandTopLevelIsWhereBranchesUncached, sel)
    : expandTopLevelIsWhereBranchesUncached(sel, maxBranches);
}
function expandTopLevelIsWhereBranchesUncached(sel, maxBranches = 24, depth = 0) {
  const s = String(sel || "");
  if (depth >= 24) return [s];
  if (!/:(?:is|where)\(/i.test(s)) return [s];
  let q = null;
  let brack = 0;
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (q) {
      if (ch === "\\" && i + 1 < s.length) { i += 2; continue; }
      if (ch === q) q = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") { q = ch; i++; continue; }
    if (ch === "\\") { i += 2; continue; }
    if (ch === "[") { brack++; i++; continue; }
    if (ch === "]" && brack > 0) { brack--; i++; continue; }
    if (brack === 0 && ch === ":") {
      const mIs = /^:(is|where)\(/i.exec(s.slice(i));
      if (mIs) {
        const openIdx = i + mIs[0].length - 1;
        let d = 1;
        let pq = null;
        let pbr = 0;
        let k = openIdx + 1;
        while (k < s.length && d > 0) {
          const pc = s[k];
          if (pq) {
            if (pc === "\\" && k + 1 < s.length) k++;
            else if (pc === pq) pq = null;
          } else if (pc === "\\" && k + 1 < s.length) {
            k++;
          } else if (pc === '"' || pc === "'") {
            pq = pc;
          } else if (pc === "[") {
            pbr++;
          } else if (pc === "]" && pbr > 0) {
            pbr--;
          } else if (pbr === 0) {
            if (pc === "(") d++;
            else if (pc === ")") d--;
          }
          k++;
        }
        if (d === 0) {
          const closeIdx = k - 1;
          const inner = s.slice(openIdx + 1, closeIdx);
          const parts = splitTopLevelCommas(inner).map((pt) => pt.trim()).filter(Boolean);
          if (parts.length >= 1 && parts.length <= maxBranches) {
            const prefix = s.slice(0, i);
            const suffix = s.slice(closeIdx + 1);
            const candidates = parts.map((pt) => combineIsWhereBranch(prefix, pt, suffix));
            if (candidates.every((c) => c !== null)) {
              const expanded = [];
              for (const candidate of candidates) {
                const sub = expandTopLevelIsWhereBranchesUncached(candidate, maxBranches - expanded.length, depth + 1);
                for (const item of sub) {
                  expanded.push(item);
                  if (expanded.length > maxBranches) return [s];
                }
              }
              return expanded.length > 0 ? expanded : [s];
            }
          }
          i = closeIdx + 1;
          continue;
        }
        return [s];
      } else {
        const mFn = /^:[a-z-]+\(/i.exec(s.slice(i));
        if (mFn) {
          const openIdx = i + mFn[0].length - 1;
          let d = 1;
          let pq = null;
          let pbr = 0;
          let k = openIdx + 1;
          while (k < s.length && d > 0) {
            const pc = s[k];
            if (pq) {
              if (pc === "\\" && k + 1 < s.length) k++;
              else if (pc === pq) pq = null;
            } else if (pc === "\\" && k + 1 < s.length) {
              k++;
            } else if (pc === '"' || pc === "'") {
              pq = pc;
            } else if (pc === "[") {
              pbr++;
            } else if (pc === "]" && pbr > 0) {
              pbr--;
            } else if (pbr === 0) {
              if (pc === "(") d++;
              else if (pc === ")") d--;
            }
            k++;
          }
          if (d === 0) {
            i = k;
            continue;
          }
          return [s];
        }
      }
    }
    i++;
  }
  return [s];
}

function branchSubjectsCoversTarget(repBranchSubj, remTargetSubj) {
  const tr = memoSelectorCall(stripFocusAndNormalizeSubject, String(repBranchSubj || ""));
  const remTr = memoSelectorCall(stripFocusAndNormalizeSubject, String(remTargetSubj || ""));
  const repInner = unwrapOuterIsWhere(tr);
  if (repInner !== null) {
    return splitTopLevelCommas(repInner).some((ib) => branchSubjectsCoversTarget(extractSubjectSelector(ib.trim()), remTr));
  }
  const remInner = unwrapOuterIsWhere(remTr);
  if (remInner !== null) {
    const remBranches = splitTopLevelCommas(remInner).map((ib) => ib.trim()).filter(Boolean);
    return remBranches.length > 0 && remBranches.every((ib) => branchSubjectsCoversTarget(tr, extractSubjectSelector(ib)));
  }
  const expRep = expandTopLevelIsWhereBranches(tr);
  if (expRep.length > 1 || (expRep.length === 1 && expRep[0] !== tr)) {
    return expRep.some((eb) => branchSubjectsCoversTarget(extractSubjectSelector(eb.trim()), remTr));
  }
  const expRem = expandTopLevelIsWhereBranches(remTr);
  if (expRem.length > 1 || (expRem.length === 1 && expRem[0] !== remTr)) {
    return expRem.every((eb) => branchSubjectsCoversTarget(tr, extractSubjectSelector(eb.trim())));
  }
  return selectorCoversSubject(tr, remTr);
}

function isArbitraryFocusSpecInvisible(utilName, inner) {
  const rawDecoded = String(inner || "").replace(/_/g, " ").trim();
  if (!rawDecoded) return true;
  const hintM = /^([a-z-]+)\s*:\s*([\s\S]+)$/i.exec(rawDecoded);
  const hintKey = hintM ? hintM[1].toLowerCase() : "";
  const valStr = hintM ? hintM[2].trim() : rawDecoded;
  if (hasZeroAlphaColor(valStr)) return true;
  if (!hintKey.endsWith("color") && hasProvablyZeroMathLength(valStr)) return true;
  if (ZERO_CSS_LEN_OR_INV_KW_RE.test(valStr)) {
    return true;
  }
  const lowerProp = String(utilName || "").toLowerCase();
  if (new RegExp(`^(?:outline|border${TW_ARB_BORDER_SIDE}|(?:inset-)?ring)$`).test(lowerProp)) {
    const stripped = stripCssParens(valStr);
    const tokens = stripped ? stripped.split(/\s+/).filter(Boolean) : [];
    if (tokens.some((t) => ZERO_CSS_LEN_OR_INV_KW_RE.test(t))) {
      return true;
    }
  }
  return false;
}

export function getTwUtilityPart(tok) {
  const rawTok = String(tok || "").trim();
  let br = 0;
  let par = 0;
  let q = null;
  let lastColon = -1;
  for (let i = 0; i < rawTok.length; i++) {
    const c = rawTok[i];
    if (q) {
      if (c === "\\" && i + 1 < rawTok.length) i++;
      else if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'") q = c;
    else if (c === "[") br++;
    else if (c === "]") br = Math.max(0, br - 1);
    else if (c === "(") par++;
    else if (c === ")") par = Math.max(0, par - 1);
    else if (c === ":" && br === 0 && par === 0) lastColon = i;
  }
  return (lastColon === -1 ? rawTok : rawTok.slice(lastColon + 1)).replace(/^!+|!+$/g, "");
}

export function isInvisibleTwFocusUtility(tok) {
  const util = getTwUtilityPart(tok);
  if (TW_INV_BORDER_SIDE_RE.test(util)) {
    return true;
  }
  if (/^(?:(?:inset-)?ring|border|outline)-(?:0|none|hidden|transparent)$/i.test(util)) {
    return true;
  }
  if (TW_INV_ARBITRARY_ZERO_RE.test(util)) {
    return true;
  }
  if (/^(?:(?:inset-)?ring|border|outline)-opacity-(?:0+(?:\.0+)?|\[(?:0+(?:\.0+)?|\.0+)%?\])$/i.test(util)) return true;
  if (/\/(?:(?:0(?:\.0+)?|\.0+)%?|\[(?:0(?:\.0+)?|\.0+)%?\])$/.test(util)) return true;
  const arbPropM =
    util.startsWith("[") && findTwBalancedEnd(util, 0, "[", "]") === util.length - 1
      ? new RegExp(`^(outline|border${TW_ARB_BORDER_SIDE}|(?:inset-)?ring)(?:-(style|width|color))?:(.+)$`, "i").exec(util.slice(1, -1))
      : null;
  if (arbPropM) {
    if (arbPropM[2]?.toLowerCase() === "color") return isArbitraryFocusSpecInvisible(arbPropM[1], `color:${arbPropM[3]}`);
    return isArbitraryFocusSpecInvisible(arbPropM[1], arbPropM[3]);
  }
  const propM = new RegExp(`^(outline|border${TW_ARB_BORDER_SIDE}|(?:inset-)?ring)(?=-|$)`, "i").exec(util);
  const utilProp = propM ? propM[1] : "";
  for (let bi = util.indexOf("["); bi !== -1; ) {
    const bEnd = findTwBalancedEnd(util, bi, "[", "]");
    if (bEnd <= bi) break;
    if (isArbitraryFocusSpecInvisible(utilProp, util.slice(bi + 1, bEnd))) return true;
    bi = util.indexOf("[", bEnd + 1);
  }
  if (/^shadow-none$/i.test(util)) return true;
  let rawShadowBracket = null;
  if (/^shadow-\[/i.test(util) && findTwBalancedEnd(util, 7, "[", "]") === util.length - 1) {
    rawShadowBracket = util.slice(8, -1);
  } else if (/^\[box-shadow:/i.test(util) && findTwBalancedEnd(util, 0, "[", "]") === util.length - 1) {
    rawShadowBracket = util.slice(12, -1);
  }
  if (rawShadowBracket !== null) {
    const rawShadow = rawShadowBracket.replace(/_/g, " ").trim();
    if (!rawShadow) return true;
    const layers = splitTopLevelCommas(rawShadow).filter(Boolean);
    return layers.length === 0 || !layers.some((l) => isBoxShadowLayerVisible(l));
  }
  return false;
}

function isTwOutlineRemoval(tok) {
  const util = getTwUtilityPart(tok);
  if (/^outline-offset-/i.test(util)) return false;
  if (/^outline-/i.test(util) || /^\[outline(?:-(?:style|width|color))?:/i.test(util)) {
    return isInvisibleTwFocusUtility(tok);
  }
  return false;
}

function hasArgCoversTargets(hasInner, targetPrefixes) {
  if (!hasInner || !targetPrefixes || targetPrefixes.size === 0) return false;
  const decodeTwUnderscores = (str) =>
    String(str || "").replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|_/g, (m) => (m === "_" ? " " : m));
  const decoded = decodeTwUnderscores(hasInner);
  const hasUniversalStar = targetPrefixes.has("*") || targetPrefixes.has("**");
  const arbSubjects = [...targetPrefixes]
    .filter((tp) => tp.startsWith("[") && tp.endsWith("]"))
    .map((tp) => normalizeCssSelectorCase(extractSubjectSelector(decodeTwUnderscores(tp.slice(1, -1)).replace(/^&+/, ""))))
    .filter(Boolean);
  for (const br of splitTopLevelCommas(decoded)) {
    const cleanBr = stripNotPseudo(br).trim();
    if (/(?<!\\):(?:hover|active)(?![a-zA-Z0-9_-])/i.test(cleanBr)) continue;
    if (!/:focus(?:-visible|-within)?(?![a-zA-Z0-9_-])/i.test(cleanBr)) continue;
    const noFocusRaw = cleanBr
      .replace(/:focus(?:-visible|-within)?(?![a-zA-Z0-9_-])/gi, "")
      .replace(/^&\s*/, "")
      .trim();
    if (/^[+~]/.test(noFocusRaw)) continue;
    const withoutFocus = noFocusRaw.replace(/^[>\s]+/, "").trim();
    if (!withoutFocus || withoutFocus === "*") {
      if (
        noFocusRaw.startsWith(">") &&
        (targetPrefixes.has("**") ||
          [...targetPrefixes].some((tp) => tp.startsWith("[") && !/^\[&?\s*>/.test(tp.replace(/_/g, " "))))
      ) {
        continue;
      }
      return true;
    }
    if (hasUniversalStar) continue;
    const hbSubj = normalizeCssSelectorCase(extractSubjectSelector(withoutFocus));
    if (arbSubjects.length > 0 && arbSubjects.every((as) => branchSubjectsCoversTarget(hbSubj, as))) {
      return true;
    }
  }
  return false;
}

function parseHasFocusBranches(hasInner) {
  if (!hasInner) return [];
  const decoded = String(hasInner).replace(/_/g, " ");
  const out = [];
  for (const br of splitTopLevelCommas(decoded)) {
    const cleanBr = stripNotPseudo(br).trim();
    if (!/(?<!\\):focus(?:-visible|-within)?(?![a-zA-Z0-9_-])/i.test(cleanBr)) continue;
    const hasHover = /(?<!\\):hover(?![a-zA-Z0-9_-])/i.test(cleanBr);
    const hasActive = /(?<!\\):active(?![a-zA-Z0-9_-])/i.test(cleanBr);
    const noFocus = cleanBr
      .replace(/(?<!\\):focus(?:-visible|-within)?(?![a-zA-Z0-9_-])/gi, "")
      .replace(/^&\s*/, "")
      .trim();
    const combM = /^([>+~])\s*(.*)$/.exec(noFocus);
    const leadingComb = combM ? combM[1] : "";
    const body = normalizeCssSelectorCase((combM ? combM[2] : noFocus).replace(/^&\s*/, ""));
    out.push({ hasHover, hasActive, leadingComb, body });
  }
  return out;
}

export function isHasFocusDescendantOnly(hasInner) {
  const branches = parseHasFocusBranches(hasInner);
  return branches.length > 0 && branches.every((b) => b.leadingComb !== "+" && b.leadingComb !== "~");
}

function hasInnerCoversHasInner(repInner, remInner) {
  const repBranches = parseHasFocusBranches(repInner);
  const remBranches = parseHasFocusBranches(remInner);
  if (repBranches.length === 0 || remBranches.length === 0) return false;
  return remBranches.every((remB) =>
    repBranches.some((repB) => {
      if (repB.hasHover && !remB.hasHover) return false;
      if (repB.hasActive && !remB.hasActive) return false;
      const remIsSib = remB.leadingComb === "+" || remB.leadingComb === "~";
      const repIsSib = repB.leadingComb === "+" || repB.leadingComb === "~";
      if (remIsSib !== repIsSib) return false;
      if (remB.leadingComb === "~" && repB.leadingComb !== "~") return false;
      if (remB.leadingComb === "" && repB.leadingComb !== "") return false;
      if (!repB.body || repB.body === "*") return true;
      if (!remB.body || remB.body === "*") return false;
      if (repB.body === remB.body) return true;
      if (!/[\s>+~]/.test(repB.body) && !/[\s>+~]/.test(remB.body)) {
        return branchSubjectsCoversTarget(repB.body, remB.body);
      }
      return false;
    })
  );
}

function stripTrailingTwAlphaModifier(util) {
  const s = String(util || "");
  let br = 0;
  let par = 0;
  let splitIdx = -1;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "[") br++;
    else if (ch === "]") br = Math.max(0, br - 1);
    else if (ch === "(") par++;
    else if (ch === ")") par = Math.max(0, par - 1);
    else if (ch === "/" && br === 0 && par === 0) splitIdx = i;
  }
  if (splitIdx === -1) return { bare: s, alphaMod: "" };
  return { bare: s.slice(0, splitIdx), alphaMod: s.slice(splitIdx + 1) };
}

function classifyTwRingOrBorder(tok) {
  const util = getTwUtilityPart(tok).toLowerCase();
  const isArbitraryProp = /^\[/.test(util);
  if (/^shadow(?:-|$)/.test(util) || /^\[box-shadow:/.test(util)) {
    if (/^shadow-none$/.test(util) || isInvisibleTwFocusUtility(tok)) {
      return { family: "shadow", side: "", isArbitraryProp, killsWidth: true, killsStyle: true, killsColor: true, setsWidth: false, setsStyle: false, setsColor: false };
    }
    if (/^shadow-\[/.test(util) || /^\[box-shadow:/.test(util)) {
      return { family: "shadow", side: "", isArbitraryProp, killsWidth: false, killsStyle: false, killsColor: false, setsWidth: true, setsStyle: true, setsColor: true };
    }
    return null;
  }
  const arbPm =
    util.startsWith("[") && findTwBalancedEnd(util, 0, "[", "]") === util.length - 1
      ? new RegExp(`^(inset-ring|ring|border|outline)(${TW_ARB_BORDER_SIDE})(?:-(style|width|color))?:(.+)$`, "i").exec(util.slice(1, -1))
      : null;
  if (arbPm && arbPm[2] && arbPm[1].toLowerCase() !== "border") return null;
  const pm = arbPm ? [arbPm[0], arbPm[1]] : /^(inset-ring|ring|border|outline)(?:-|$)/.exec(util);
  if (!pm) return null;
  const family = pm[1].toLowerCase();
  const rawSide = arbPm && arbPm[2] ? arbPm[2].slice(1).toLowerCase() : null;
  const sideM = arbPm ? null : family === "border" ? /^border-(t|r|b|l|x|y|s|e)(?=-|$)/.exec(util) : null;
  const side = rawSide ? BORDER_SIDE_WORD_MAP[rawSide] || rawSide : sideM ? sideM[1] : "";
  const subProp = arbPm && arbPm[3] ? arbPm[3].toLowerCase() : null;
  if (!arbPm) {
    if ((family === "ring" || family === "inset-ring") && /^(?:inset-)?ring-(?:offset-|inset\b)/i.test(util)) return null;
    if (family === "border" && /^border-(?:collapse|separate|spacing-)/i.test(util)) return null;
    if (family === "outline" && /^outline-offset-/i.test(util)) return null;
  }
  const hasStyleKeywordToken = (toks, fam = family) =>
    toks.some((t) => /^(?:solid|dashed|dotted|double|groove|ridge|inset|outset)$/i.test(t) || (fam === "outline" && /^auto$/i.test(t)));
  const isWidthKeywordToken = (t) => /^(?:thin|medium|thick)$/i.test(t);
  const isMathFnToken = (innerStr, toks) =>
    /\b(?:calc|min|max|clamp)\s*\(/i.test(innerStr) && toks.some((t) => /^(?:calc|min|max|clamp)$/i.test(t));
  const isTopDynamicToken = (innerStr, toks) =>
    (/\bvar\s*\(/i.test(innerStr) && toks.some((t) => /^var$/i.test(t))) ||
    toks.some((t) => /^(?:#\{|\$[a-zA-Z0-9_-]+)/.test(t));
  const isMathLenKeyword = (hasMathLen, tokStr) => hasMathLen && /^(?:calc|min|max|clamp)$/i.test(tokStr);
  const parseArbShorthandFlags = (innerStr) => {
    const tokens = stripCssParens(innerStr).split(/\s+/).filter(Boolean);
    const hasStyleKw = hasStyleKeywordToken(tokens, family);
    const hasTopDyn = isTopDynamicToken(innerStr, tokens);
    const shorthandKillsStyle = (family === "border" || family === "outline") && !subProp && !hasStyleKw && !hasTopDyn;
    return { tokens, hasStyleKw, hasTopDyn, shorthandKillsStyle };
  };
  if (isInvisibleTwFocusUtility(tok)) {
    if (arbPm) {
      const inner = arbPm[4].replace(/_/g, " ").trim();
      const { shorthandKillsStyle } = parseArbShorthandFlags(inner);
      const hasZeroCol = hasZeroAlphaColor(inner) || /\btransparent\b/i.test(inner);
      const hasNoneKw = /(?:^|\s)(?:none|hidden)(?=$|\s)/i.test(inner);
      const hasZeroLen = hasProvablyZeroMathLength(inner) || HAS_ZERO_CSS_LEN_TOK_RE.test(inner);
      const killsColor = subProp === "color" || (!subProp && hasZeroCol);
      const killsStyle = subProp === "style" || (!subProp && (hasNoneKw || shorthandKillsStyle));
      const killsWidth = subProp === "width" || (!subProp && (hasZeroLen || hasNoneKw || (!hasZeroCol && !hasNoneKw)));
      return { family, side, isArbitraryProp, killsWidth, killsStyle, killsColor, setsWidth: false, setsStyle: false, setsColor: false };
    }
    if (/^(?:(?:inset-)?ring|border|outline)-opacity-/i.test(util)) {
      if (/^(?:(?:inset-)?ring|border|outline)-opacity-(?:0(?:\.0+)?|\.0+|\[(?:0(?:\.0+)?|\.0+)%?\])$/i.test(util)) {
        return { family, side, isArbitraryProp, killsWidth: false, killsStyle: false, killsColor: true, setsWidth: false, setsStyle: false, setsColor: false };
      }
      return null;
    }
    const { bare: noAlphaMod, alphaMod } = stripTrailingTwAlphaModifier(util);
    const hasZeroMod = Boolean(alphaMod) && /^(?:0(?:\.0+)?|\.0+|\[(?:0(?:\.0+)?|\.0+)%?\])$/.test(alphaMod);
    const isTransparentKw = /^(?:(?:inset-)?ring|border|outline)(?:-[trblxyse])?-transparent$/i.test(noAlphaMod);
    const isNoneStyleKw = /^(?:(?:inset-)?ring|border|outline)(?:-[trblxyse])?-(?:none|hidden)$/i.test(noAlphaMod);
    const isZeroWidthKw = /^(?:(?:inset-)?ring|border|outline)(?:-[trblxyse])?-(?:0|none|hidden)$/i.test(noAlphaMod);
    let killsWidth = isZeroWidthKw;
    let killsStyle = isNoneStyleKw;
    let killsColor = isTransparentKw || hasZeroMod;
    const openBrIdx = noAlphaMod.indexOf("[");
    const closeBrIdx = openBrIdx !== -1 ? findTwBalancedEnd(noAlphaMod, openBrIdx, "[", "]") : -1;
    if (closeBrIdx > openBrIdx) {
      const inner = noAlphaMod.slice(openBrIdx + 1, closeBrIdx).replace(/_/g, " ").trim().replace(/^[a-z-]+:\s*/i, "");
      if (hasZeroAlphaColor(inner) || /\btransparent\b/i.test(inner)) killsColor = true;
      if (/(?:^|\s)(?:none|hidden)(?=$|\s)/i.test(inner)) killsStyle = true;
      if (
        hasProvablyZeroMathLength(inner) ||
        HAS_ZERO_CSS_LEN_OR_NONE_TOK_RE.test(inner)
      ) {
        killsWidth = true;
      }
      if (!killsWidth && !killsColor && !killsStyle) killsWidth = true;
    }
    if (!killsWidth && !killsColor && !killsStyle) killsWidth = true;
    return { family, side, isArbitraryProp, killsWidth, killsStyle, killsColor, setsWidth: false, setsStyle: false, setsColor: false };
  }
  if (arbPm) {
    if (subProp === "style") return { family, side, isArbitraryProp, killsWidth: false, killsStyle: false, killsColor: false, setsWidth: false, setsStyle: true, setsColor: false };
    if (subProp === "width") return { family, side, isArbitraryProp, killsWidth: false, killsStyle: false, killsColor: false, setsWidth: true, setsStyle: false, setsColor: false };
    if (subProp === "color") return { family, side, isArbitraryProp, killsWidth: false, killsStyle: false, killsColor: false, setsWidth: false, setsStyle: false, setsColor: true };
    const inner = arbPm[4].replace(/_/g, " ").trim();
    const { tokens, hasStyleKw, hasTopDyn: hasTopDynamicVal, shorthandKillsStyle } = parseArbShorthandFlags(inner);
    const hasMathLen = isMathFnToken(inner, tokens);
    const hasLen = /^length:/i.test(inner) || tokens.some((t) => /^(?:\d|\.\d)/.test(t) || isWidthKeywordToken(t)) || hasMathLen;
    const hasCol =
      /^color:/i.test(inner) ||
      tokens.some((t) => !/^(?:length:|\d|\.\d|thin|medium|thick|solid|dashed|dotted|double|groove|ridge|inset|outset|auto)$/i.test(t) && !isMathLenKeyword(hasMathLen, t));
    return {
      family,
      side,
      isArbitraryProp,
      killsWidth: false,
      killsStyle: shorthandKillsStyle,
      killsColor: false,
      setsWidth: hasLen || ((family === "outline" || family === "border") && hasStyleKw) || hasTopDynamicVal || tokens.length === 0,
      setsStyle: hasStyleKw || hasTopDynamicVal || ((family === "ring" || family === "inset-ring") && hasLen) || (tokens.length === 0 && !shorthandKillsStyle),
      setsColor: hasCol,
    };
  }
  const { bare } = stripTrailingTwAlphaModifier(util);
  let setsWidth = false;
  let setsStyle = false;
  let setsColor = false;
  if (family === "ring" || family === "inset-ring") {
    const ringTail = bare.replace(/^(?:inset-)?ring/, "");
    if (/^(?:-(?:1|2|4|8|\d+))?$/i.test(ringTail) || /^-\(length:--[^)]+\)$/i.test(ringTail)) {
      setsWidth = true;
      setsStyle = true;
    } else if (ringTail.startsWith("-[") && findTwBalancedEnd(ringTail, 1, "[", "]") === ringTail.length - 1) {
      const inner = ringTail.slice(2, -1).replace(/_/g, " ").trim();
      const tokens = stripCssParens(inner).split(/\s+/).filter(Boolean);
      const hasMathLen = isMathFnToken(inner, tokens);
      const hasLen = /^length:/i.test(inner) || tokens.some((t) => /^(?:\d|\.\d)/.test(t)) || hasMathLen;
      const hasCol = /^color:/i.test(inner) || tokens.some((t) => !/^(?:length:|\d|\.\d)/.test(t) && !isMathLenKeyword(hasMathLen, t));
      setsWidth = hasLen || tokens.length === 0;
      setsStyle = setsWidth;
      setsColor = hasCol;
    } else {
      setsColor = true;
    }
  } else if (family === "outline") {
    if (/^outline(?:-\d+)?$/i.test(bare) || /^outline-\(length:--[^)]+\)$/i.test(bare)) {
      setsWidth = true;
      setsStyle = true;
    } else if (/^outline-(?:solid|dashed|dotted|double)$/i.test(bare)) {
      setsStyle = true;
    } else if (bare.startsWith("outline-[") && findTwBalancedEnd(bare, 8, "[", "]") === bare.length - 1) {
      const inner = bare.slice(9, -1).replace(/_/g, " ").trim();
      const tokens = stripCssParens(inner).split(/\s+/).filter(Boolean);
      const hasMathLen = isMathFnToken(inner, tokens);
      const hasLen = /^length:/i.test(inner) || tokens.some((t) => /^(?:\d|\.\d)/.test(t) || isWidthKeywordToken(t)) || hasMathLen;
      const hasStyleKw = tokens.some((t) => /^(?:solid|dashed|dotted|double|auto)$/i.test(t));
      const hasCol =
        /^color:/i.test(inner) ||
        tokens.some((t) => !/^(?:length:|\d|\.\d|thin|medium|thick|solid|dashed|dotted|double|auto)$/i.test(t) && !isMathLenKeyword(hasMathLen, t));
      setsWidth = hasLen || tokens.length === 0;
      setsStyle = hasStyleKw || tokens.length === 0;
      setsColor = hasCol;
    } else {
      setsColor = true;
    }
  } else {
    if (/^border(?:-(?:t|r|b|l|x|y|s|e))?$/i.test(bare) || /^border(?:-(?:t|r|b|l|x|y|s|e))?-\(length:--[^)]+\)$/i.test(bare)) {
      setsWidth = true;
      setsStyle = true;
    } else if (/^border(?:-(?:t|r|b|l|x|y|s|e))?-\d+$/i.test(bare)) {
      setsWidth = true;
    } else if (/^border(?:-(?:t|r|b|l|x|y|s|e))?-(?:solid|dashed|dotted|double)$/i.test(bare)) {
      setsStyle = true;
    } else {
      const bDashBr = bare.indexOf("-[");
      if (/^border(?:-[trblxyse])?-\[/.test(bare) && bDashBr !== -1 && findTwBalancedEnd(bare, bDashBr + 1, "[", "]") === bare.length - 1) {
        const inner = bare.slice(bDashBr + 2, -1).replace(/_/g, " ").trim();
        const tokens = stripCssParens(inner).split(/\s+/).filter(Boolean);
        const hasMathLen = isMathFnToken(inner, tokens);
        const hasLen = /^length:/i.test(inner) || tokens.some((t) => /^(?:\d|\.\d)/.test(t) || isWidthKeywordToken(t)) || hasMathLen;
        const hasStyleKw = tokens.some((t) => /^(?:solid|dashed|dotted|double)$/i.test(t));
        const hasDynamicVal = /\bvar\s*\(|#\{|\$[a-zA-Z0-9_-]+/i.test(inner);
        const hasCol =
          /^color:/i.test(inner) ||
          tokens.some((t) => !/^(?:length:|\d|\.\d|thin|medium|thick|solid|dashed|dotted|double)$/i.test(t) && !isMathLenKeyword(hasMathLen, t));
        if (tokens.length > 1 && !hasStyleKw && !hasDynamicVal) {
          return { family, side, isArbitraryProp, killsWidth: false, killsStyle: true, killsColor: false, setsWidth: false, setsStyle: false, setsColor: hasCol };
        }
        setsWidth = hasLen || tokens.length === 0;
        setsStyle = hasStyleKw || tokens.length === 0;
        setsColor = hasCol;
      } else {
        setsColor = true;
      }
    }
  }
  return { family, side, isArbitraryProp, killsWidth: false, killsStyle: false, killsColor: false, setsWidth, setsStyle, setsColor };
}

export function findAtApplyOutlineRemovals(body) {
  const blkBody = String(body || "");
  if (!blkBody || !/@apply\b/i.test(blkBody)) return [];
  const blkApplies = extractAtApplyStatements(blkBody).map((st) => ({
    rawStmt: st.body,
    baseOffset: st.bodyStart,
  }));
  if (blkApplies.length === 0) return [];
  const out = [];
  for (const { rawStmt, baseOffset } of blkApplies) {
    const safeStmt = maskAtApplyQuotedStringsPreservingLines(
      maskTailwindQuotedContentPreservingLines(rawStmt, "j", false, { preserveBracketQuotes: true }),
      "j",
      { preserveBracketQuotes: true }
    );
    const stmtImp = /\s*!\s*important\s*$/i.test(safeStmt);
    const appNoImp = stmtImp ? safeStmt.replace(/\s*!\s*important\s*$/i, "") : safeStmt;
    for (const { tok, index } of scanTwTokensWithOffsets(appNoImp)) {
      const parts = splitTwTokenParts(tok);
      if (!parts.valid || !TW_OUTLINE_REM_CORE_RE.test(parts.core)) continue;
      if (!isTwOutlineRemoval(tok)) continue;
      const info = splitTailwindVariants(tok);
      if (info.condPrefixes.size > 0 || (info.targetPrefixes && info.targetPrefixes.size > 0)) continue;
      if (info.focusKind !== "focus-visible" && info.focusKind !== "focus" && info.focusKind !== null) continue;
      const rb = classifyTwRingOrBorder(tok);
      const suppressedProps = [];
      if (rb ? rb.killsStyle : true) suppressedProps.push("style");
      if (rb ? rb.killsWidth : true) suppressedProps.push("width");
      if (rb ? rb.killsColor : true) suppressedProps.push("color");
      out.push({
        token: tok,
        index: baseOffset + index,
        focusKind: info.focusKind,
        suppressedProps,
        isImportant: stmtImp || /(?:^|:)!|!$/.test(tok),
      });
    }
  }
  return out;
}

// dsaf/no-outline-none-naked: visible focus indicators other than a ring, outline or border. A focused (or
// roving-focus highlighted) state that changes the background, adds an underline or a box shadow is a visible
// indicator; a text color change alone is not.
const TW_ALT_FOCUS_STATE_COND_RE =
  /^data-(?:\[\s*(?:highlighted|focus|focused|focus-visible)(?:\s*=\s*["']?true["']?)?\s*\]|highlighted|focus|focused|focus-visible)$/i;
const TW_ALT_FOCUS_SHADOW_CORE_RE = /^shadow(?:-(?:2xs|xs|sm|md|lg|xl|2xl|inner))?$/i;

function isTwAltFocusIndicatorCore(core) {
  const c = String(core || "").replace(/^!+|!+$/g, "");
  if (/^underline$/i.test(c) || TW_ALT_FOCUS_SHADOW_CORE_RE.test(c)) return true;
  // Border colours stay with the ring/border analysis above, which checks that a border width is live.
  if (/^bg-(?:transparent|inherit|none|current)(?:\/|$)/i.test(c)) return false;
  if (/^bg-[^\s/]+\/(?:0|\[0(?:\.0+)?%?\])$/i.test(c)) return false;
  return isTwColorUtilityCore(c, new Set(["bg"]));
}

function collectTwAltFocusIndicators(chunks) {
  const out = [];
  for (const chunk of chunks) {
    const str = String(chunk || "");
    if (!str || !/(?:focus|data-)/i.test(str)) continue;
    for (const { tok } of scanTwTokensWithOffsets(str)) {
      const parts = splitTwTokenParts(tok);
      if (!parts.valid || parts.variantCount === 0 || !isTwAltFocusIndicatorCore(parts.core)) continue;
      const info = splitTailwindVariants(tok);
      if (info.relScope !== null || (info.targetPrefixes && info.targetPrefixes.size > 0)) continue;
      const stateConds = [...info.condPrefixes].filter((c) => TW_ALT_FOCUS_STATE_COND_RE.test(c));
      if (info.focusKind === "focus" || info.focusKind === "focus-visible") {
        out.push({ otherConds: [...info.condPrefixes] });
      } else if (info.focusKind === null && stateConds.length === 1) {
        out.push({ otherConds: [...info.condPrefixes].filter((c) => c !== stateConds[0]) });
      }
    }
  }
  return out;
}

/**
 * A focus utility definition (`@utility app-focus { @apply focus-visible:outline-none ring-2 }`, or a single-class
 * rule named `*focus*`/`*ring*` inside `@layer`) whose own `@apply` draws a ring or outline: the block is the
 * replacement indicator that call sites apply under a focus state, so its outline removal is not naked.
 */
function isTwFocusUtilityDefinitionWithRing(effSelector, blk, applyTexts) {
  const sel = String(effSelector || "").trim();
  const utilM = /^@utility\s+([A-Za-z0-9_-]+)\s*$/.exec(sel);
  const layerM = blk && blk.layer != null && !utilM ? /^\.([A-Za-z0-9_-]+)$/.exec(sel) : null;
  const name = (utilM || layerM)?.[1] || "";
  if (!name || !/focus|ring/i.test(name)) return false;
  const visRe = new RegExp(`^(?:${TW_RING_VIS_BODY}|${TW_OUTLINE_VIS_BODY})$`, "i");
  return applyTexts.some((txt) =>
    scanTwTokensWithOffsets(String(txt || "")).some(({ tok }) => {
      const parts = splitTwTokenParts(tok);
      return parts.valid && visRe.test(parts.core) && !isInvisibleTwFocusUtility(tok);
    })
  );
}

function twAltFocusIndicatorCovers(alt, rem) {
  if (rem.relScope !== null || (rem.targetPrefixes && rem.targetPrefixes.size > 0)) return false;
  if (rem.focusKind !== null && rem.focusKind !== "focus" && rem.focusKind !== "focus-visible") return false;
  return alt.otherConds.every((c) => rem.condPrefixes.has(c));
}

export function analyzeTailwindOutline(classes, extraReplacementClasses = "", prevSameRuleClasses = "", options = {}) {
  const s = String(classes || "");
  const forceMainImportant = Boolean(options?.forceMainImportant);
  const removals = [];
  for (const { tok: tokStr, index: tokIdx } of scanTwTokensWithOffsets(s)) {
    const parts = splitTwTokenParts(tokStr);
    if (!parts.valid || !TW_OUTLINE_REM_CORE_RE.test(parts.core)) continue;
    if (!isTwOutlineRemoval(tokStr)) continue;
    removals.push({
      tokStr,
      tokIdx,
      isImportant: forceMainImportant || /(?:^|:)!|!$/.test(tokStr),
      ...splitTailwindVariants(tokStr),
    });
  }
  if (removals.length === 0) return { hasRemoval: false, naked: false, firstRemoval: null, uncovered: [] };
  const SOURCE_RANK = { prev: 0, main: 1, after: 2 };
  const cmpPos = (a, b) => {
    const sr = (SOURCE_RANK[a.fromSource] ?? 1) - (SOURCE_RANK[b.fromSource] ?? 1);
    return sr !== 0 ? sr : a.tokIdx - b.tokIdx;
  };
  const replacements = [];
  const rbEvents = [];
  const collectRepls = (chunk, fromSource) => {
    const chunkStr = String(chunk || "");
    if (!chunkStr) return;
    const impMain = fromSource === "main" && forceMainImportant;
    for (const { tok, index: tokIdx } of scanTwTokensWithOffsets(chunkStr)) {
      const parts = splitTwTokenParts(tok);
      if (!parts.valid) continue;
      const info = splitTailwindVariants(tok);
      if (
        parts.variantCount >= 1 &&
        TW_FOCUS_REP_CORE_RE.test(parts.core) &&
        !isInvisibleTwFocusUtility(tok) &&
        (info.focusKind === "focus" || info.focusKind === "focus-visible" || info.focusKind === "focus-within" || info.focusKind === "has-focus")
      ) {
        replacements.push({
          tokIdx,
          fromSource,
          isImportant: impMain || /(?:^|:)!|!$/.test(tok),
          isOutlineProp: /(?:^|:)!?(?:outline(?:-|$|!)|\[outline(?:-(?:style|width|color))?:)/i.test(tok),
          rbInfo: classifyTwRingOrBorder(tok),
          ...info,
        });
      }
      if (TW_RING_BORDER_CORE_RE.test(parts.core)) {
        const rbInfo = classifyTwRingOrBorder(tok);
        if (rbInfo) {
          rbEvents.push({
            tokIdx,
            fromSource,
            isImportant: impMain || /(?:^|:)!|!$/.test(tok),
            ...rbInfo,
            ...info,
          });
        }
      }
    }
  };
  collectRepls(s, "main");
  collectRepls(prevSameRuleClasses, "prev");
  collectRepls(extraReplacementClasses, "after");
  const sameSet = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));
  const condSubset = (sub, sup) => [...sub].every((c) => sup.has(c));
  const BORDER_SIDE_MAP = {
    "": ["t", "r", "b", "l"],
    x: ["l", "r"],
    y: ["t", "b"],
    t: ["t"],
    r: ["r"],
    b: ["b"],
    l: ["l"],
    s: ["l"],
    e: ["r"],
  };
  const condsConflict = (aConds, bConds) => {
    if (!aConds || !bConds || aConds.size === 0 || bConds.size === 0) return false;
    if ((aConds.has("dark") && bConds.has("light")) || (aConds.has("light") && bConds.has("dark"))) return true;
    const negateCond = (c) => {
      const m = /^(__after_target_\d+:)(.+)$/.exec(c);
      return m ? `${m[1]}not-${m[2]}` : `not-${c}`;
    };
    for (const c of aConds) {
      if (bConds.has(negateCond(c))) return true;
    }
    for (const c of bConds) {
      if (aConds.has(negateCond(c))) return true;
    }
    return false;
  };
  const isRingFamily = (f) => f === "ring" || f === "inset-ring";
  const findConditionalKillers = (rep, rem = null) => {
    const rb = rep.rbInfo;
    if (!rb) return [];
    const reqConds = new Set([...rep.condPrefixes, ...(rem?.condPrefixes || [])]);
    const sameMetaAnyCond = (ev) => {
      const crossShadowKill =
        isRingFamily(rb.family) && ev.family === "shadow" && (ev.killsWidth || ev.killsStyle || ev.killsColor);
      if (ev.family !== rb.family && !crossShadowKill) return false;
      if (!sameSet(ev.targetPrefixes, rep.targetPrefixes)) return false;
      if (ev.focusTargetOrder && rep.focusTargetOrder && ev.focusTargetOrder !== rep.focusTargetOrder) return false;
      if ((ev.relScope !== null || ev.focusKind !== null) && ev.relScope !== rep.relScope) return false;
      if (ev.focusKind === rep.focusKind) return true;
      if (rep.focusKind === "focus" && ev.focusKind === "focus-visible") return true;
      if (rep.focusKind === "focus-visible" && ev.focusKind === "focus") return true;
      if (ev.focusKind === null) return true;
      return false;
    };
    const evsAll = rbEvents.filter(sameMetaAnyCond);
    const beatsCond = (a, b) => {
      if (a.isImportant !== b.isImportant) return a.isImportant;
      const ra = twFocusVariantRank(a.focusKind);
      const rbRank = twFocusVariantRank(b.focusKind);
      if (ra !== rbRank) return ra > rbRank;
      const bMoreSpec = condSubset(a.condPrefixes, b.condPrefixes) && b.condPrefixes.size > a.condPrefixes.size;
      if (bMoreSpec) return false;
      const aMoreSpec = condSubset(b.condPrefixes, a.condPrefixes) && a.condPrefixes.size > b.condPrefixes.size;
      if (aMoreSpec) return true;
      if (b.family === "shadow" && isRingFamily(a.family) && !a.isArbitraryProp) return false;
      return cmpPos(a, b) > 0;
    };
    const setterCoversRep = (ev) =>
      ev.focusKind === rep.focusKind ||
      ev.focusKind === null ||
      (rep.focusKind === "focus" && ev.focusKind === "focus-visible") ||
      (rep.focusKind === "focus-visible" && ev.focusKind === "focus");
    const reqSides = rb.family === "border" ? BORDER_SIDE_MAP[rb.side] || BORDER_SIDE_MAP[""] : [null];
    const extraKillConds = [];
    for (const kEv of evsAll) {
      if (!kEv.killsWidth && !kEv.killsStyle && !kEv.killsColor) continue;
      if (condSubset(kEv.condPrefixes, rep.condPrefixes)) continue;
      if (condsConflict(kEv.condPrefixes, reqConds)) continue;
      const combinedConds = new Set([...reqConds, ...kEv.condPrefixes]);
      if (kEv.family === "shadow" && isRingFamily(rb.family)) {
        const hasShadowRestorer = evsAll.some(
          (se) =>
            ((isRingFamily(se.family) && se.setsWidth && se.setsStyle) ||
              (se.family === "shadow" && se.setsWidth && se.setsStyle && se.setsColor)) &&
            setterCoversRep(se) &&
            condSubset(se.condPrefixes, combinedConds) &&
            beatsCond(se, kEv)
        );
        if (!hasShadowRestorer) extraKillConds.push(combinedConds);
        continue;
      }
      const sideMatches = (ev, sideKey) => !sideKey || (BORDER_SIDE_MAP[ev.side] || BORDER_SIDE_MAP[""]).includes(sideKey);
      let kIsRestored = true;
      for (const sideKey of reqSides) {
        if (!sideMatches(kEv, sideKey)) continue;
        for (const [kFlag, sFlag] of [
          ["killsWidth", "setsWidth"],
          ["killsStyle", "setsStyle"],
          ["killsColor", "setsColor"],
        ]) {
          if (!kEv[kFlag]) continue;
          const hasRestorer = evsAll.some(
            (se) =>
              se.family === rb.family &&
              se[sFlag] &&
              sideMatches(se, sideKey) &&
              setterCoversRep(se) &&
              condSubset(se.condPrefixes, combinedConds) &&
              beatsCond(se, kEv)
          );
          if (!hasRestorer) {
            kIsRestored = false;
            break;
          }
        }
        if (!kIsRestored) break;
      }
      if (!kIsRestored) extraKillConds.push(combinedConds);
    }
    return extraKillConds;
  };
  const isRingBorderRepCancelled = (rep) => {
    const rb = rep.rbInfo;
    if (!rb) return false;
    const sameMeta = (ev) => {
      const crossShadowKill =
        isRingFamily(rb.family) && ev.family === "shadow" && (ev.killsWidth || ev.killsStyle || ev.killsColor);
      if (ev.family !== rb.family && !crossShadowKill) return false;
      if (!sameSet(ev.targetPrefixes, rep.targetPrefixes)) return false;
      if (ev.focusTargetOrder && rep.focusTargetOrder && ev.focusTargetOrder !== rep.focusTargetOrder) return false;
      if (!condSubset(ev.condPrefixes, rep.condPrefixes)) return false;
      if ((ev.relScope !== null || ev.focusKind !== null) && ev.relScope !== rep.relScope) return false;
      if (ev.focusKind === rep.focusKind) return true;
      if (rep.focusKind === "focus" && ev.focusKind === "focus-visible") return true;
      if (rep.focusKind === "focus-visible" && ev.focusKind === "focus") return true;
      if (ev.focusKind === null) return true;
      return false;
    };
    const beats = (a, b) => {
      if (a.isImportant !== b.isImportant) return a.isImportant;
      const ra = twFocusVariantRank(a.focusKind);
      const rbRank = twFocusVariantRank(b.focusKind);
      if (ra !== rbRank) return ra > rbRank;
      const bMoreSpec = condSubset(a.condPrefixes, b.condPrefixes) && b.condPrefixes.size > a.condPrefixes.size;
      if (bMoreSpec) return false;
      const aMoreSpec = condSubset(b.condPrefixes, a.condPrefixes) && a.condPrefixes.size > b.condPrefixes.size;
      if (aMoreSpec) return true;
      if (b.family === "shadow" && isRingFamily(a.family) && !a.isArbitraryProp) return false;
      return cmpPos(a, b) > 0;
    };
    const setterCoversRep = (ev) =>
      ev.focusKind === rep.focusKind ||
      ev.focusKind === null ||
      (rep.focusKind === "focus" && ev.focusKind === "focus-visible") ||
      (rep.focusKind === "focus-visible" && ev.focusKind === "focus");
    const isKillUnrestored = (evsList, killFlag, setFlag, sideKey = null) => {
      const sideOk = (ev) => !sideKey || (BORDER_SIDE_MAP[ev.side] || BORDER_SIDE_MAP[""]).includes(sideKey);
      const killers = evsList.filter((ev) => ev.family === rb.family && ev[killFlag] && sideOk(ev));
      return killers.some(
        (kEv) => !evsList.some((se) => se.family === rb.family && se[setFlag] && sideOk(se) && setterCoversRep(se) && beats(se, kEv))
      );
    };
    const isShadowKillUnrestored = (evsList) => {
      if (!isRingFamily(rb.family)) return false;
      const killers = evsList.filter((ev) => ev.family === "shadow" && (ev.killsWidth || ev.killsStyle || ev.killsColor));
      return killers.some(
        (kEv) =>
          !evsList.some(
            (se) =>
              ((isRingFamily(se.family) && se.setsWidth && se.setsStyle) ||
                (se.family === "shadow" && se.setsWidth && se.setsStyle && se.setsColor)) &&
              setterCoversRep(se) &&
              beats(se, kEv)
          )
      );
    };
    const hasLiveSetter = (evsList, setFlag, killFlag, sideKey = null) => {
      const sideOk = (ev) => !sideKey || (BORDER_SIDE_MAP[ev.side] || BORDER_SIDE_MAP[""]).includes(sideKey);
      return evsList.some(
        (ev) =>
          ev.family === rb.family &&
          ev[setFlag] &&
          sideOk(ev) &&
          setterCoversRep(ev) &&
          !(rep.isImportant && !ev.isImportant && ev.focusKind !== null) &&
          !evsList.some(
            (kEv) =>
              kEv.family === rb.family &&
              kEv[killFlag] &&
              sideOk(kEv) &&
              beats(kEv, ev) &&
              !evsList.some((re) => re.family === rb.family && re[setFlag] && sideOk(re) && setterCoversRep(re) && beats(re, kEv))
          )
      );
    };
    const evs = rbEvents.filter(sameMeta);
    if (rb.family === "border") {
      const reqSides = BORDER_SIDE_MAP[rb.side] || BORDER_SIDE_MAP[""];
      const okAllSides = reqSides.every(
        (sideKey) =>
          hasLiveSetter(evs, "setsWidth", "killsWidth", sideKey) &&
          !isKillUnrestored(evs, "killsWidth", "setsWidth", sideKey) &&
          !isKillUnrestored(evs, "killsStyle", "setsStyle", sideKey) &&
          !isKillUnrestored(evs, "killsColor", "setsColor", sideKey)
      );
      return !okAllSides;
    }
    if (isShadowKillUnrestored(evs)) return true;
    if (isKillUnrestored(evs, "killsWidth", "setsWidth")) return true;
    if (isKillUnrestored(evs, "killsStyle", "setsStyle")) return true;
    if (isKillUnrestored(evs, "killsColor", "setsColor")) return true;
    if (!hasLiveSetter(evs, "setsWidth", "killsWidth")) return true;
    if (rb.family === "outline" && !hasLiveSetter(evs, "setsStyle", "killsStyle")) return true;
    return false;
  };
  const coversRemoval = (rep, rem, depth = 0) => {
    let wrapperMatch = false;
    if (rem.targetPrefixes.size > 0) {
      wrapperMatch =
        rep.targetPrefixes.size === 0 &&
        (rep.focusKind === "focus-within" || (rep.focusKind === "has-focus" && hasArgCoversTargets(rep.hasInner, rem.targetPrefixes)));
      const sameTargetFocusOk =
        rem.focusKind === "has-focus"
          ? (rep.focusKind === "focus-within" && isHasFocusDescendantOnly(rem.hasInner)) ||
            (rep.focusKind === "has-focus" && hasInnerCoversHasInner(rep.hasInner, rem.hasInner))
          : rem.focusKind === "focus-within"
          ? rep.focusKind === "focus-within"
          : rep.focusKind !== "has-focus";
      const sameTargetMatch =
        sameTargetFocusOk &&
        sameSet(rep.targetPrefixes, rem.targetPrefixes) &&
        (rem.focusTargetOrder ? rep.focusTargetOrder === rem.focusTargetOrder : rep.focusTargetOrder !== "before");
      if (!wrapperMatch && !sameTargetMatch) return false;
    } else {
      if (rep.targetPrefixes.size > 0) return false;
      if (rem.focusKind === "has-focus") {
        if (
          !(rep.focusKind === "focus-within" && isHasFocusDescendantOnly(rem.hasInner)) &&
          !(rep.focusKind === "has-focus" && hasInnerCoversHasInner(rep.hasInner, rem.hasInner))
        ) {
          return false;
        }
      } else if (rem.focusKind === "focus-within") {
        if (rep.focusKind !== "focus-within") return false;
      } else if (rep.focusKind === "has-focus") {
        return false;
      }
    }
    if (rep.relScope !== rem.relScope) {
      return false;
    }
    if (rem.focusKind === "focus-visible" && !wrapperMatch && rep.isOutlineProp && rep.focusKind !== "focus-visible") return false;
    if (rep.focusKind !== "focus" && rep.focusKind !== "focus-visible" && rep.focusKind !== "focus-within" && rep.focusKind !== "has-focus") return false;
    if (rem.isImportant && rep.isOutlineProp && !rep.isImportant) return false;
    if (
      !wrapperMatch &&
      rep.isOutlineProp &&
      rep.focusKind === rem.focusKind &&
      !(rep.isImportant && !rem.isImportant) &&
      (rep.fromSource === "prev" || (rep.fromSource === "main" && rep.tokIdx < rem.tokIdx))
    ) {
      return false;
    }
    if (isRingBorderRepCancelled(rep)) return false;
    for (const c of rep.condPrefixes) {
      if (!rem.condPrefixes.has(c)) return false;
    }
    if (!wrapperMatch && rep.rbInfo && depth < 3) {
      const extraCondsList = findConditionalKillers(rep, rem);
      for (const combinedConds of extraCondsList) {
        const subRem = { ...rem, condPrefixes: combinedConds };
        if (!replacements.some((altRep) => altRep !== rep && coversRemoval(altRep, subRem, depth + 1))) {
          return false;
        }
      }
    }
    return true;
  };
  const activeRemovals = removals.filter((rem) => !rem.isSafeNotFocusVisible);
  let uncovered = activeRemovals.filter((rem) => !replacements.some((rep) => coversRemoval(rep, rem)));
  if (uncovered.length > 0) {
    const altIndicators = collectTwAltFocusIndicators([s, prevSameRuleClasses, extraReplacementClasses]);
    if (altIndicators.length > 0) uncovered = uncovered.filter((rem) => !altIndicators.some((alt) => twAltFocusIndicatorCovers(alt, rem)));
  }
  if (uncovered.length > 0 && Array.isArray(options?.siblingAltGroups) && options.siblingAltGroups.length > 0) {
    uncovered = uncovered.filter(
      (u) =>
        !options.siblingAltGroups.some(
          (grp) =>
            Array.isArray(grp) &&
            grp.length >= 2 &&
            grp.every((brCls) => {
              const mergedAfter = [brCls, extraReplacementClasses].filter(Boolean).join(" ");
              const brRes = analyzeTailwindOutline(classes, mergedAfter, prevSameRuleClasses, {
                ...options,
                siblingAltGroups: null,
              });
              return !brRes.uncovered.some((bu) => bu.tokIdx === u.tokIdx && bu.tokStr === u.tokStr);
            })
        )
    );
  }
  return {
    hasRemoval: true,
    naked: uncovered.length > 0,
    firstRemoval: uncovered[0] || removals[0],
    uncovered,
    removals: activeRemovals,
  };
}

function findJsBalancedDelim(srcStr, openIdx, openCh, closeCh, allowRegex = true, nest = 0) {
  if (nest > 64) return -1;
  let depth = 1;
  let q = null;
  let lastSig = openCh;
  const parenStack = [];
  for (let k = openIdx + 1; k < srcStr.length; k++) {
    const c = srcStr[k];
    if (q) {
      if (c === "\\" && k + 1 < srcStr.length) {
        k++;
        continue;
      }
      if (q === "`" && c === "$" && srcStr[k + 1] === "{") {
        const se = findJsBalancedDelim(srcStr, k + 1, "{", "}", true, nest + 1);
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
    if (allowRegex) {
      const reEnd = skipJsRegexInExpr(srcStr, k, lastSig, openIdx + 1);
      if (reEnd !== -1) {
        k = reEnd - 1;
        lastSig = "/";
        continue;
      }
    }
    if (c === '"' || c === "'" || c === "`") q = c;
    else if (c === openCh) depth++;
    else if (c === closeCh) {
      depth--;
      if (depth === 0) return k;
    }
    if (!q) {
      if (c === "(") {
        if (allowRegex) {
          parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(srcStr.slice(Math.max(openIdx + 1, k - 16), k)));
        }
        lastSig = "(";
      } else if (c === ")") {
        lastSig = allowRegex && parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
      } else if (!/\s/.test(c)) {
        lastSig = c;
      }
    }
  }
  return -1;
}

export function extractSvelteClassDirectives(src, markupCtx = null) {
  const s = String(src || "");
  const ctx = markupCtx || scanMarkupContexts(s, { isMarkupSfc: true, braceExprs: true });
  const findInnermostSvelteTag = (idx) => {
    const best = innermostOpenTagAt(ctx.openTags, idx);
    if (!best) return null;
    if (best.attrValueSpans.some(([as, ae]) => idx >= as && idx < ae)) return null;
    if (best.exprSpans.some((ex) => idx >= ex.innerStart && idx < ex.innerEnd)) return null;
    return best;
  };
  const out = [];
  let searchFrom = 0;
  for (const sm of s.matchAll(/(?<![a-zA-Z0-9_-])class:/g)) {
    if (sm.index < searchFrom) continue;
    const enc = findInnermostSvelteTag(sm.index);
    if (!enc) continue;
    const clsStart = sm.index + "class:".length;
    let k = clsStart;
    let brack = 0;
    let q = null;
    while (k < enc.end) {
      const c = s[k];
      if (q) {
        if (c === "\\" && k + 1 < enc.end) { k += 2; continue; }
        if (c === q || c === "\n") q = null;
        k++;
        continue;
      }
      if (brack > 0) {
        if (c === '"' || c === "'") { q = c; k++; continue; }
        if (c === "[") { brack++; k++; continue; }
        if (c === "]") { brack--; k++; continue; }
        if (c === "{") {
          const be = findJsBalancedDelim(s, k, "{", "}");
          if (be === -1 || be >= enc.end) { k = -1; break; }
          k = be + 1;
          continue;
        }
        if (/\s/.test(c)) break;
        k++;
        continue;
      }
      if (c === "[") { brack++; k++; continue; }
      if (c === "/" && (s[k + 1] === ">" || /^\s*>/.test(s.slice(k + 1, enc.end)))) break;
      if (/[\s=>]/.test(c)) break;
      k++;
    }
    if (k <= clsStart || brack !== 0 || q !== null) continue;
    const cls = s.slice(clsStart, k);
    let p = k;
    while (p < enc.end && /\s/.test(s[p])) p++;
    let rhs = "";
    let endPos = k;
    if (s[p] === "=") {
      p++;
      while (p < enc.end && /\s/.test(s[p])) p++;
      if (s[p] !== "{") continue;
      const closeB = findJsBalancedDelim(s, p, "{", "}");
      if (closeB === -1 || closeB >= enc.end) continue;
      rhs = s.slice(p + 1, closeB).trim();
      endPos = closeB + 1;
    }
    out.push({ tag: enc, cls, clsStart, rhs, index: sm.index, end: endPos });
    searchFrom = endPos;
  }
  return out;
}

const TS_GEN_CALL_CACHE = new Map();
const MAX_TS_GEN_CALL_CACHE = 8;

function getTsGenCallFailSet(str, limit) {
  let entry = TS_GEN_CALL_CACHE.get(str);
  if (entry) {
    TS_GEN_CALL_CACHE.delete(str);
    TS_GEN_CALL_CACHE.set(str, entry);
  } else {
    entry = { lastGt: str.lastIndexOf(">"), failByLimit: new Map() };
    if (TS_GEN_CALL_CACHE.size >= MAX_TS_GEN_CALL_CACHE) {
      const oldestKey = TS_GEN_CALL_CACHE.keys().next().value;
      TS_GEN_CALL_CACHE.delete(oldestKey);
    }
    TS_GEN_CALL_CACHE.set(str, entry);
  }
  let failSet = entry.failByLimit.get(limit);
  if (!failSet) {
    failSet = new Set();
    entry.failByLimit.set(limit, failSet);
  }
  return { lastGt: entry.lastGt, failSet };
}

function trySkipTsGenericCallArgsAt(str, idx, limit, prevSig = "") {
  if (idx < 0 || idx >= limit || str[idx] !== "<") return -1;
  if (!prevSig || prevSig === "control)" || !/[A-Za-z0-9_$)\].]$/.test(prevSig)) return -1;
  const { lastGt, failSet } = getTsGenCallFailSet(str, limit);
  if (lastGt === -1 || idx >= lastGt || failSet.has(idx)) return -1;
  const nestedLts = [{ pos: idx, p: 0, b: 0, br: 0 }];
  const failAll = () => {
    for (const ent of nestedLts) failSet.add(ent.pos);
    return -1;
  };
  const dropClosedNestedLts = () => {
    while (
      nestedLts.length > 0 &&
      (nestedLts[nestedLts.length - 1].p > gParen ||
        nestedLts[nestedLts.length - 1].b > gBrack ||
        nestedLts[nestedLts.length - 1].br > gBrace)
    ) {
      failSet.add(nestedLts.pop().pos);
    }
  };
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
    if (gc === "=" && str[gp + 1] === ">") {
      gp += 2;
      continue;
    }
    if (gc === "(") gParen++;
    else if (gc === ")") {
      if (gParen === 0) return failAll();
      gParen--;
      dropClosedNestedLts();
    } else if (gc === "[") gBrack++;
    else if (gc === "]") {
      if (gBrack === 0) return failAll();
      gBrack--;
      dropClosedNestedLts();
    } else if (gc === "{") gBrace++;
    else if (gc === "}") {
      if (gBrace === 0) return failAll();
      gBrace--;
      dropClosedNestedLts();
    } else if (gc === "<") {
      nestedLts.push({ pos: gp, p: gParen, b: gBrack, br: gBrace });
      if (gParen === 0 && gBrack === 0 && gBrace === 0) angle++;
    } else if (gc === ">" && str[gp - 1] !== "=") {
      const top = nestedLts[nestedLts.length - 1];
      if (top && top.p === gParen && top.b === gBrack && top.br === gBrace) nestedLts.pop();
      if (gParen === 0 && gBrack === 0 && gBrace === 0) angle--;
    } else if (gParen === 0 && gBrack === 0 && gBrace === 0) {
      if (
        gc === ";" ||
        gc === "+" ||
        gc === "*" ||
        gc === "%" ||
        gc === "^" ||
        gc === "~" ||
        (gc === "=" && str[gp + 1] !== ">" && str[gp + 1] !== "=") ||
        (gc === "&" && str[gp + 1] === "&") ||
        (gc === "|" && str[gp + 1] === "|") ||
        (gc === "?" && str[gp + 1] === "?") ||
        ((gc === "=" || gc === "!") && str[gp + 1] === "=")
      ) {
        return failAll();
      }
    }
    gp++;
  }
  if (angle !== 0 || gq || tplStack.length > 0 || gParen !== 0 || gBrack !== 0 || gBrace !== 0) return failAll();
  let after = gp;
  while (after < limit && /\s/.test(str[after])) after++;
  if (
    after < limit &&
    (str[after] === "(" || str[after] === "`" || (str[after] === "?" && str[after + 1] === "." && str[after + 2] === "("))
  ) {
    return gp;
  }
  failSet.add(idx);
  return -1;
}

// C2: the innermost open tag strictly containing idx (smallest span, first in array order on ties).
// Sweep-line segment table builds non-overlapping spans once per openTags array in O(M log M), making each query O(log M) even under file-spanning wrappers.
const OPEN_TAG_INDEX_CACHE = new WeakMap();
function innermostOpenTagAt(openTags, idx) {
  if (!Array.isArray(openTags) || openTags.length === 0) return null;
  let ix = OPEN_TAG_INDEX_CACHE.get(openTags);
  if (!ix || ix.len !== openTags.length) {
    const events = [];
    for (let k = 0; k < openTags.length; k++) {
      const t = openTags[k];
      if (t && t.start + 1 < t.end) {
        events.push({ pos: t.start + 1, add: true, k });
        events.push({ pos: t.end, add: false, k });
      }
    }
    events.sort((a, b) => a.pos - b.pos);
    const closed = new Uint8Array(openTags.length);
    const heap = [];
    const cmpTag = (a, b) => {
      const sa = openTags[a].end - openTags[a].start;
      const sb = openTags[b].end - openTags[b].start;
      return sa !== sb ? sa - sb : a - b;
    };
    const heapPush = (k) => {
      let i = heap.length;
      heap.push(k);
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (cmpTag(heap[p], heap[i]) <= 0) break;
        const tmp = heap[p];
        heap[p] = heap[i];
        heap[i] = tmp;
        i = p;
      }
    };
    const heapPop = () => {
      const top = heap[0];
      const last = heap.pop();
      if (heap.length > 0) {
        heap[0] = last;
        let i = 0;
        const n = heap.length;
        for (;;) {
          let smallest = i;
          const l = (i << 1) + 1;
          const r = l + 1;
          if (l < n && cmpTag(heap[l], heap[smallest]) < 0) smallest = l;
          if (r < n && cmpTag(heap[r], heap[smallest]) < 0) smallest = r;
          if (smallest === i) break;
          const tmp = heap[i];
          heap[i] = heap[smallest];
          heap[smallest] = tmp;
          i = smallest;
        }
      }
      return top;
    };
    const segStarts = [];
    const segTags = [];
    let ei = 0;
    let prevTop = null;
    while (ei < events.length) {
      const pos = events[ei].pos;
      while (ei < events.length && events[ei].pos === pos) {
        const ev = events[ei++];
        if (ev.add) heapPush(ev.k);
        else closed[ev.k] = 1;
      }
      while (heap.length > 0 && closed[heap[0]]) heapPop();
      const top = heap.length > 0 ? openTags[heap[0]] : null;
      if (top !== prevTop) {
        segStarts.push(pos);
        segTags.push(top);
        prevTop = top;
      }
    }
    ix = { len: openTags.length, segStarts, segTags };
    OPEN_TAG_INDEX_CACHE.set(openTags, ix);
  }
  const { segStarts, segTags } = ix;
  if (segStarts.length === 0) return null;
  let lo = 0;
  let hi = segStarts.length - 1;
  let hit = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (segStarts[mid] <= idx) {
      hit = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return hit >= 0 ? segTags[hit] : null;
}

// extractClassAttributes helpers: the output and range lists, open-tag lookups, JSX/quote/template/delimiter
// scanners over attrScan.s, top-level span splitting and the operator tests used by the class expression scanner.
function createClassAttrSpanScanners(attrScan) {
  const maskJsCommentsInSpan = (a, b) => {
    if (b <= a) return;
    const rawSub = attrScan.s.slice(a, b);
    if (!rawSub.includes("//") && !rawSub.includes("/*")) return;
    const cleanSub = stripCommentsPreservingLines(rawSub, { allowJsx: false });
    if (cleanSub.length === rawSub.length && cleanSub !== rawSub) {
      attrScan.s = attrScan.s.slice(0, a) + cleanSub + attrScan.s.slice(b);
    }
  };
  const out = [];
  const attrRanges = [];
  const openTagByStart = new Map();
  const openNonSelfClosingTagNames = new Set();
  const proseEndAt = (pos) => {
    let lo = 0;
    let hi = attrScan.proseMerged.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const sp = attrScan.proseMerged[mid];
      if (pos < sp[0]) hi = mid - 1;
      else if (pos >= sp[1]) lo = mid + 1;
      else return sp[1];
    }
    return -1;
  };
  const skipJsxAt = (pos, limit, { skipChildExpr = false } = {}) => {
    if (attrScan.s[pos] === "<") {
      if (openTagByStart.has(pos)) {
        const tEnd = openTagByStart.get(pos).end;
        if (tEnd > pos) return { next: Math.min(limit, tEnd), lastSig: ">" };
      }
      if (attrScan.s.startsWith("<>", pos) && openNonSelfClosingTagNames.has("")) {
        return { next: Math.min(limit, pos + 2), lastSig: ">" };
      }
      if (attrScan.s.startsWith("</>", pos) && openNonSelfClosingTagNames.has("")) {
        return { next: Math.min(limit, pos + 3), lastSig: ">" };
      }
      if (attrScan.s[pos + 1] === "/") {
        const cm = /^<\/([A-Za-z][A-Za-z0-9_.:-]*)\s*>/.exec(attrScan.s.slice(pos, Math.min(limit, pos + 160)));
        if (cm && openNonSelfClosingTagNames.has(cm[1])) {
          return { next: Math.min(limit, pos + cm[0].length), lastSig: ">" };
        }
      }
    }
    if (skipChildExpr && attrScan.s[pos] === "{" && attrScan.ctx?.jsxChildBraceStarts?.has(pos)) {
      const cb = findBalancedDelimEnd(pos, "{", "}");
      if (cb !== -1 && cb < limit) return { next: cb + 1, lastSig: "}" };
    }
    const pe = proseEndAt(pos);
    if (pe !== -1) return { next: Math.max(pos + 1, Math.min(limit, pe)), lastSig: null };
    return null;
  };

  const findQuotedEnd = (openIdx, allowMultiline = false, limit = attrScan.s.length, allowBackslashEscape = true) => {
    const q = attrScan.s[openIdx];
    let i = openIdx + 1;
    const stop = Math.min(limit, attrScan.s.length);
    while (i < stop) {
      const ch = attrScan.s[i];
      if (allowBackslashEscape && ch === "\\" && i + 1 < stop) {
        i += quotedEscLen(attrScan.s, i, stop);
        continue;
      }
      if (ch === q) return i;
      if (ch === "\n" && !allowMultiline) return -1;
      i++;
    }
    return -1;
  };

  const scanTemplateInfo = (openIdx) => {
    let i = openIdx + 1;
    let quasi = "";
    const exprSpans = [];
    let brDepth = 0;
    let parDepth = 0;
    let cssQ = null;
    while (i < attrScan.s.length) {
      const ch = attrScan.s[i];
      if (ch === "\\" && i + 1 < attrScan.s.length) {
        const step = quotedEscLen(attrScan.s, i, attrScan.s.length);
        quasi += attrScan.s.slice(i, i + step);
        if ((brDepth > 0 || parDepth > 0) && (attrScan.s[i + 1] === '"' || attrScan.s[i + 1] === "'")) {
          if (!cssQ) cssQ = attrScan.s[i + 1];
          else if (cssQ === attrScan.s[i + 1]) cssQ = null;
        }
        i += step;
        continue;
      }
      if (ch === "$" && i + 1 < attrScan.s.length && attrScan.s[i + 1] === "{") {
        const exprStart = i + 2;
        const inBracketOrParen = brDepth > 0 || parDepth > 0 || cssQ !== null;
        const fillCh = inBracketOrParen ? "_" : " ";
        let bd = 1;
        let tq = null;
        let lastSig = "{";
        const parenStack = [];
        const tplStack = [];
        let j = exprStart;
        quasi += `${fillCh}${fillCh}`;
        while (j < attrScan.s.length && bd > 0) {
          const tc = attrScan.s[j];
          if (tq) {
            if (tc === "\\" && j + 1 < attrScan.s.length) {
              const step = quotedEscLen(attrScan.s, j, attrScan.s.length);
              for (let sk = 0; sk < step; sk++) quasi += attrScan.s[j + sk] === "\n" ? "\n" : fillCh;
              j += step;
              continue;
            }
            if (tq === "`" && tc === "$" && j + 1 < attrScan.s.length && attrScan.s[j + 1] === "{") {
              tplStack.push({ bd, lastSig });
              bd = 1;
              tq = null;
              lastSig = "{";
              quasi += `${fillCh}${fillCh}`;
              j += 2;
              continue;
            }
            if (tc === tq || (tq !== "`" && tc === "\n")) {
              tq = null;
              lastSig = tc;
            }
            quasi += tc === "\n" ? "\n" : fillCh;
            j++;
            continue;
          }
          const jsxSkip = skipJsxAt(j, attrScan.s.length, { skipChildExpr: true });
          if (jsxSkip) {
            for (let jk = j; jk < jsxSkip.next; jk++) quasi += attrScan.s[jk] === "\n" ? "\n" : fillCh;
            if (jsxSkip.lastSig !== null) lastSig = jsxSkip.lastSig;
            j = jsxSkip.next;
            continue;
          }
          const reEnd = skipJsRegexInExpr(attrScan.s, j, lastSig, exprStart);
          if (reEnd !== -1) {
            for (let rk = j; rk < reEnd; rk++) quasi += attrScan.s[rk] === "\n" ? "\n" : fillCh;
            lastSig = "/";
            j = reEnd;
            continue;
          }
          if (tc === '"' || tc === "'" || tc === "`") tq = tc;
          else if (tc === "{") { bd++; lastSig = "{"; }
          else if (tc === "}") {
            bd--;
            if (bd === 0 && tplStack.length > 0) {
              const prevTpl = tplStack.pop();
              bd = prevTpl.bd;
              lastSig = "}";
              tq = "`";
              quasi += fillCh;
              j++;
              continue;
            }
            lastSig = "}";
          } else if (tc === "(") {
            parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(attrScan.s.slice(Math.max(exprStart, j - 16), j)));
            lastSig = "(";
          } else if (tc === ")") {
            lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
          } else if (!/\s/.test(tc)) {
            lastSig = tc;
          }
          if (bd > 0) quasi += tc === "\n" ? "\n" : fillCh;
          j++;
        }
        if (bd > 0) return { endIdx: -1, quasi: "", exprSpans: [] };
        quasi += fillCh;
        if (!inBracketOrParen) exprSpans.push([exprStart, j - 1]);
        i = j;
        continue;
      }
      if (ch === "`") {
        return { endIdx: i, quasi, exprSpans };
      }
      if (ch === "\n") {
        brDepth = 0;
        parDepth = 0;
        cssQ = null;
      } else if (cssQ !== null) {
        if (ch === cssQ) cssQ = null;
      } else if (ch === "[") {
        brDepth++;
      } else if (ch === "]") {
        brDepth = Math.max(0, brDepth - 1);
      } else if (ch === "(") {
        parDepth++;
      } else if (ch === ")") {
        parDepth = Math.max(0, parDepth - 1);
      } else if ((ch === '"' || ch === "'") && (brDepth > 0 || parDepth > 0)) {
        cssQ = ch;
      }
      quasi += ch;
      i++;
    }
    return { endIdx: -1, quasi: "", exprSpans: [] };
  };

  const twDelimCache = new Map();
  const findBalancedDelimEnd = (openIdx, openCh, closeCh) => {
    let modeMap = null;
    if (openCh !== closeCh && attrScan.s.length >= 256) {
      const modeKey = `${openCh}${closeCh}`;
      modeMap = twDelimCache.get(modeKey);
      if (!modeMap) {
        modeMap = new Map();
        twDelimCache.set(modeKey, modeMap);
      }
      const hit = modeMap.get(openIdx);
      if (hit !== undefined) return hit;
    }
    let depth = 1;
    let q = null;
    let lastSig = openCh;
    const parenStack = [];
    const openStack = modeMap ? [openIdx] : null;
    const failAll = () => {
      if (modeMap && openStack) {
        for (const o of openStack) modeMap.set(o, -1);
      }
      return -1;
    };
    let i = openIdx + 1;
    while (i < attrScan.s.length && depth > 0) {
      const ch = attrScan.s[i];
      if (q) {
        if (ch === "\\" && i + 1 < attrScan.s.length) {
          i += quotedEscLen(attrScan.s, i, attrScan.s.length);
          continue;
        }
        if (q === "`" && ch === "$" && i + 1 < attrScan.s.length && attrScan.s[i + 1] === "{") {
          const subEnd = findBalancedDelimEnd(i + 1, "{", "}");
          if (subEnd === -1) return failAll();
          lastSig = "}";
          i = subEnd + 1;
          continue;
        }
        if (ch === q || (q !== "`" && ch === "\n")) { q = null; lastSig = ch; }
        i++;
        continue;
      }
      const jsxSkip = skipJsxAt(i, attrScan.s.length, { skipChildExpr: true });
      if (jsxSkip) {
        if (jsxSkip.lastSig !== null) lastSig = jsxSkip.lastSig;
        i = jsxSkip.next;
        continue;
      }
      if (ch === "/" && attrScan.s[i + 1] === "/") {
        const nl = attrScan.s.indexOf("\n", i + 2);
        i = nl === -1 ? attrScan.s.length : nl + 1;
        continue;
      }
      if (ch === "/" && attrScan.s[i + 1] === "*") {
        const endC = attrScan.s.indexOf("*/", i + 2);
        if (endC === -1) return failAll();
        i = endC + 2;
        continue;
      }
      const reEnd = skipJsRegexInExpr(attrScan.s, i, lastSig, openIdx + 1);
      if (reEnd !== -1) {
        lastSig = "/";
        i = reEnd;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") q = ch;
      else if (ch === openCh) {
        depth++;
        if (openStack) openStack.push(i);
      } else if (ch === closeCh) {
        depth--;
        if (openStack && openStack.length > 0) {
          const o = openStack.pop();
          if (i - o >= 16) modeMap.set(o, i);
        }
        if (depth === 0) return i;
      }
      if (!q) {
        if (ch === "(") {
          parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(attrScan.s.slice(Math.max(openIdx + 1, i - 16), i)));
          lastSig = "(";
        } else if (ch === ")") {
          lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
        } else if (!/\s/.test(ch)) {
          lastSig = ch;
        }
      }
      i++;
    }
    return failAll();
  };

  const splitTopLevelSpan = (start, end, sepChar) => {
    const parts = [];
    let partStart = start;
    let paren = 0;
    let br = 0;
    let brace = 0;
    let q = null;
    let lastSig = "";
    const parenStack = [];
    let i = start;
    while (i < end) {
      const ch = attrScan.s[i];
      if (q) {
        if (ch === "\\" && i + 1 < end) {
          i += quotedEscLen(attrScan.s, i, end);
          continue;
        }
        if (q === "`" && ch === "$" && i + 1 < end && attrScan.s[i + 1] === "{") {
          const subEnd = findBalancedDelimEnd(i + 1, "{", "}");
          if (subEnd === -1 || subEnd >= end) break;
          lastSig = "}";
          i = subEnd + 1;
          continue;
        }
        if (ch === q || (q !== "`" && ch === "\n")) { q = null; lastSig = ch; }
        i++;
        continue;
      }
      const jsxSkip = skipJsxAt(i, end, { skipChildExpr: true });
      if (jsxSkip) {
        if (jsxSkip.lastSig !== null) lastSig = jsxSkip.lastSig;
        i = jsxSkip.next;
        continue;
      }
      const reEnd = skipJsRegexInExpr(attrScan.s, i, lastSig, start);
      if (reEnd !== -1 && reEnd <= end) {
        lastSig = "/";
        i = reEnd;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") q = ch;
      else if (ch === "(") {
        parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(attrScan.s.slice(Math.max(start, i - 16), i)));
        lastSig = "(";
        paren++;
      } else if (ch === ")") {
        lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
        paren = Math.max(0, paren - 1);
      } else if (ch === "[") { br++; lastSig = ch; }
      else if (ch === "]") { br = Math.max(0, br - 1); lastSig = ch; }
      else if (ch === "{") { brace++; lastSig = ch; }
      else if (ch === "}") { brace = Math.max(0, brace - 1); lastSig = ch; }
      else if (paren === 0 && br === 0 && brace === 0 && ch === sepChar) {
        if (sepChar === "+" && (attrScan.s[i + 1] === "+" || attrScan.s[i + 1] === "=" || attrScan.s[i - 1] === "+")) {
          i += attrScan.s[i + 1] === "+" ? 2 : 1;
          lastSig = "+";
          continue;
        }
        parts.push([partStart, i]);
        partStart = i + 1;
        lastSig = ch;
      } else if (!/\s/.test(ch)) {
        lastSig = ch;
      }
      i++;
    }
    parts.push([partStart, end]);
    return parts;
  };

  const hasPrevEq = (lo, idx) => {
    let k = idx - 1;
    while (k >= lo && /\s/.test(attrScan.s[k])) k--;
    return k - 1 >= lo && attrScan.s[k] === "=" && (attrScan.s[k - 1] === "=" || attrScan.s[k - 1] === "!");
  };
  const hasNextEq = (idx, hi) => {
    let k = idx;
    while (k < hi && /\s/.test(attrScan.s[k])) k++;
    if (k + 1 >= hi || (attrScan.s[k] !== "=" && attrScan.s[k] !== "!") || attrScan.s[k + 1] !== "=") return false;
    const after = k + 2 < hi && attrScan.s[k + 2] === "=" ? k + 3 : k + 2;
    return after >= hi || attrScan.s[after] !== "=";
  };

  const scanFallbackLiterals = (start, end, results, depth = 0) => {
    if (depth > 64) return;
    let i = start;
    let lastSig = "";
    const parenStack = [];
    while (i < end) {
      const ch = attrScan.s[i];
      const jsxSkip = skipJsxAt(i, end, { skipChildExpr: true });
      if (jsxSkip) {
        if (jsxSkip.lastSig !== null) lastSig = jsxSkip.lastSig;
        i = jsxSkip.next;
        continue;
      }
      const reEnd = skipJsRegexInExpr(attrScan.s, i, lastSig, start);
      if (reEnd !== -1 && reEnd <= end) {
        lastSig = "/";
        i = reEnd;
        continue;
      }
      if (ch === "<") {
        const tsGenEnd = trySkipTsGenericCallArgsAt(attrScan.s, i, end, lastSig);
        if (tsGenEnd !== -1) {
          lastSig = ">";
          i = tsGenEnd;
          continue;
        }
      }
      if (ch === '"' || ch === "'") {
        const endQ = findQuotedEnd(i);
        if (endQ === -1 || endQ >= end) break;
        const prevEq = hasPrevEq(start, i);
        const nextEq = hasNextEq(endQ + 1, end);
        if (!prevEq && !nextEq) {
          results.push({
            contentStart: i + 1,
            contentEnd: endQ,
            content: normalizeJsEscapedWsPreservingLen(attrScan.s.slice(i + 1, endQ)),
            quote: ch,
            unconditional: false,
            isJsString: true,
          });
        }
        lastSig = ch;
        i = endQ + 1;
        continue;
      }
      if (ch === "`") {
        const tpl = scanTemplateInfo(i);
        if (tpl.endIdx === -1 || tpl.endIdx >= end) break;
        const prevEq = hasPrevEq(start, i);
        const nextEq = hasNextEq(tpl.endIdx + 1, end);
        if (!prevEq && !nextEq) {
          results.push({
            contentStart: i + 1,
            contentEnd: tpl.endIdx,
            content: normalizeJsEscapedWsPreservingLen(tpl.quasi),
            quote: "`",
            unconditional: false,
            isJsString: true,
          });
        }
        for (const [es, ee] of tpl.exprSpans) {
          scanFallbackLiterals(es, ee, results, depth + 1);
        }
        lastSig = "`";
        i = tpl.endIdx + 1;
        continue;
      }
      if (ch === "(") {
        parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(attrScan.s.slice(Math.max(start, i - 16), i)));
        lastSig = "(";
      } else if (ch === ")") {
        lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
      } else if (!/\s/.test(ch)) {
        lastSig = ch;
      }
      i++;
    }
  };

  const hasTopLevelConditionalOp = (start, end) => {
    let paren = 0;
    let br = 0;
    let brace = 0;
    let q = null;
    let lastSig = "";
    const parenStack = [];
    let i = start;
    while (i < end) {
      const ch = attrScan.s[i];
      if (q) {
        if (ch === "\\" && i + 1 < end) {
          i += quotedEscLen(attrScan.s, i, end);
          continue;
        }
        if (q === "`" && ch === "$" && i + 1 < end && attrScan.s[i + 1] === "{") {
          const subEnd = findBalancedDelimEnd(i + 1, "{", "}");
          if (subEnd === -1 || subEnd >= end) break;
          lastSig = "}";
          i = subEnd + 1;
          continue;
        }
        if (ch === q || (q !== "`" && ch === "\n")) { q = null; lastSig = ch; }
        i++;
        continue;
      }
      const jsxSkip = skipJsxAt(i, end, { skipChildExpr: true });
      if (jsxSkip) {
        if (jsxSkip.lastSig !== null) lastSig = jsxSkip.lastSig;
        i = jsxSkip.next;
        continue;
      }
      const reEnd = skipJsRegexInExpr(attrScan.s, i, lastSig, start);
      if (reEnd !== -1 && reEnd <= end) {
        lastSig = "/";
        i = reEnd;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") q = ch;
      else if (ch === "(") {
        parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(attrScan.s.slice(Math.max(start, i - 16), i)));
        lastSig = "(";
        paren++;
      } else if (ch === ")") {
        lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
        paren = Math.max(0, paren - 1);
      } else if (ch === "[") { br++; lastSig = ch; }
      else if (ch === "]") { br = Math.max(0, br - 1); lastSig = ch; }
      else if (ch === "{") { brace++; lastSig = ch; }
      else if (ch === "}") { brace = Math.max(0, brace - 1); lastSig = ch; }
      else if (paren === 0 && br === 0 && brace === 0) {
        if (ch === "<") {
          const tsGenEnd = trySkipTsGenericCallArgsAt(attrScan.s, i, end, lastSig);
          if (tsGenEnd !== -1) {
            lastSig = ">";
            i = tsGenEnd;
            continue;
          }
        }
        if ((ch === "?" && attrScan.s[i + 1] !== ".") || (ch === "&" && attrScan.s[i + 1] === "&") || (ch === "|" && attrScan.s[i + 1] === "|")) {
          return true;
        }
        if (!/\s/.test(ch)) lastSig = ch;
      } else if (!/\s/.test(ch)) {
        lastSig = ch;
      }
      i++;
    }
    return false;
  };

  const hasComparisonOp = (bs, be) => {
    let p = 0;
    let b = 0;
    let br = 0;
    let q = null;
    let lastSig = "";
    const parenStack = [];
    for (let k = bs; k < be; k++) {
      const c = attrScan.s[k];
      if (q) {
        if (c === "\\" && k + 1 < be) {
          k += quotedEscLen(attrScan.s, k, be) - 1;
          continue;
        }
        if (q === "`" && c === "$" && k + 1 < be && attrScan.s[k + 1] === "{") {
          const subEnd = findBalancedDelimEnd(k + 1, "{", "}");
          if (subEnd === -1 || subEnd >= be) break;
          lastSig = "}";
          k = subEnd;
          continue;
        }
        if (c === q || (q !== "`" && c === "\n")) { q = null; lastSig = c; }
        continue;
      }
      const jsxSkip = skipJsxAt(k, be, { skipChildExpr: true });
      if (jsxSkip) {
        if (jsxSkip.lastSig !== null) lastSig = jsxSkip.lastSig;
        k = jsxSkip.next - 1;
        continue;
      }
      const reEnd = skipJsRegexInExpr(attrScan.s, k, lastSig, bs);
      if (reEnd !== -1 && reEnd <= be) {
        lastSig = "/";
        k = reEnd - 1;
        continue;
      }
      if (c === '"' || c === "'" || c === "`") q = c;
      else if (c === "(") {
        parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(attrScan.s.slice(Math.max(bs, k - 16), k)));
        lastSig = "(";
        p++;
      } else if (c === ")") {
        lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
        p = Math.max(0, p - 1);
      } else if (c === "[") { b++; lastSig = c; }
      else if (c === "]") { b = Math.max(0, b - 1); lastSig = c; }
      else if (c === "{") { br++; lastSig = c; }
      else if (c === "}") { br = Math.max(0, br - 1); lastSig = c; }
      else if (p === 0 && b === 0 && br === 0) {
        if (c === "<") {
          const tsGenEnd = trySkipTsGenericCallArgsAt(attrScan.s, k, be, lastSig);
          if (tsGenEnd !== -1) {
            lastSig = ">";
            k = tsGenEnd - 1;
            continue;
          }
        }
        if ((c === "=" && attrScan.s[k + 1] === "=") || (c === "!" && attrScan.s[k + 1] === "=")) return true;
        if ((c === "<" || c === ">") && !(c === ">" && k > bs && attrScan.s[k - 1] === "=")) return true;
        if (c === "i" && /^\binstanceof\b/.test(attrScan.s.slice(k, Math.min(be, k + 12))) && (k === bs || !/[A-Za-z0-9_$]/.test(attrScan.s[k - 1]))) {
          return true;
        }
        if (!/\s/.test(c)) lastSig = c;
      } else if (!/\s/.test(c)) {
        lastSig = c;
      }
    }
    return false;
  };

  const hasTopLevelAndOp = (bs, be) => {
    let p = 0;
    let b = 0;
    let br = 0;
    let q = null;
    let lastSig = "";
    const parenStack = [];
    for (let k = bs; k < be; k++) {
      const c = attrScan.s[k];
      if (q) {
        if (c === "\\" && k + 1 < be) {
          k += quotedEscLen(attrScan.s, k, be) - 1;
          continue;
        }
        if (q === "`" && c === "$" && k + 1 < be && attrScan.s[k + 1] === "{") {
          const subEnd = findBalancedDelimEnd(k + 1, "{", "}");
          if (subEnd === -1 || subEnd >= be) break;
          lastSig = "}";
          k = subEnd;
          continue;
        }
        if (c === q || (q !== "`" && c === "\n")) { q = null; lastSig = c; }
        continue;
      }
      const jsxSkip = skipJsxAt(k, be, { skipChildExpr: true });
      if (jsxSkip) {
        if (jsxSkip.lastSig !== null) lastSig = jsxSkip.lastSig;
        k = jsxSkip.next - 1;
        continue;
      }
      const reEnd = skipJsRegexInExpr(attrScan.s, k, lastSig, bs);
      if (reEnd !== -1 && reEnd <= be) {
        lastSig = "/";
        k = reEnd - 1;
        continue;
      }
      if (c === '"' || c === "'" || c === "`") q = c;
      else if (c === "(") {
        parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(attrScan.s.slice(Math.max(bs, k - 16), k)));
        lastSig = "(";
        p++;
      } else if (c === ")") {
        lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
        p = Math.max(0, p - 1);
      } else if (c === "[") { b++; lastSig = c; }
      else if (c === "]") { b = Math.max(0, b - 1); lastSig = c; }
      else if (c === "{") { br++; lastSig = c; }
      else if (c === "}") { br = Math.max(0, br - 1); lastSig = c; }
      else if (p === 0 && b === 0 && br === 0 && c === "&" && attrScan.s[k + 1] === "&") {
        return true;
      } else if (!/\s/.test(c)) {
        lastSig = c;
      }
    }
    return false;
  };

  const normalizeJsEscapedWsPreservingLen = (rawStr) => {
    const raw = String(rawStr || "");
    if (!raw.includes("\\")) return raw;
    let out = "";
    for (let i = 0; i < raw.length; ) {
      if (raw[i] === "\\" && i + 1 < raw.length) {
        const nxt = raw[i + 1];
        if (nxt === "\\") {
          out += "\\\\";
          i += 2;
          continue;
        }
        if (nxt === "\r" && raw[i + 2] === "\n") {
          out += "\\\r\n";
          i += 3;
          continue;
        }
        if (nxt === "\n") {
          out += "\\\n";
          i += 2;
          continue;
        }
        if (/[nrtfv]/.test(nxt)) {
          out += "  ";
          i += 2;
          continue;
        }
        const hexEsc = parseJsHexEscapeAt(raw, i);
        if (hexEsc && /\s/.test(hexEsc.ch)) {
          out += " ".repeat(hexEsc.len);
          i += hexEsc.len;
          continue;
        }
      }
      out += raw[i];
      i++;
    }
    return out;
  };

  return { maskJsCommentsInSpan, out, attrRanges, openTagByStart, openNonSelfClosingTagNames, skipJsxAt, findQuotedEnd, scanTemplateInfo, findBalancedDelimEnd, splitTopLevelSpan, scanFallbackLiterals, hasTopLevelConditionalOp, hasComparisonOp, hasTopLevelAndOp, normalizeJsEscapedWsPreservingLen };
}

// extractClassAttributes helper: the class expression scanner (string, template and conditional literals inside
// class/className expressions), optional TS generic skipping and the literal collector built on it.
function createClassExprScanner(attrScan) {
  const { findBalancedDelimEnd, findQuotedEnd, hasComparisonOp, hasTopLevelAndOp, hasTopLevelConditionalOp, normalizeJsEscapedWsPreservingLen, scanFallbackLiterals, scanTemplateInfo, skipJsxAt, splitTopLevelSpan } = attrScan;
  const lastGtInSrc = attrScan.s.lastIndexOf(">");
  const failedOptGenPos = new Set();
  function skipOptionalTsGenericAt(idx) {
    let gp = idx;
    while (gp < attrScan.s.length && /\s/.test(attrScan.s[gp])) gp++;
    if (gp >= attrScan.s.length || attrScan.s[gp] !== "<") return gp;
    if (lastGtInSrc === -1 || gp >= lastGtInSrc || failedOptGenPos.has(gp)) return -1;
    const nestedLts = [{ pos: gp, p: 0, b: 0, br: 0 }];
    const failAll = () => {
      for (const ent of nestedLts) failedOptGenPos.add(ent.pos);
      return -1;
    };
    const dropClosedNestedLts = () => {
      while (
        nestedLts.length > 0 &&
        (nestedLts[nestedLts.length - 1].p > gParen ||
          nestedLts[nestedLts.length - 1].b > gBrack ||
          nestedLts[nestedLts.length - 1].br > gBrace)
      ) {
        failedOptGenPos.add(nestedLts.pop().pos);
      }
    };
    let angle = 1;
    let gq = null;
    let gParen = 0;
    let gBrack = 0;
    let gBrace = 0;
    gp++;
    while (gp < attrScan.s.length && angle > 0) {
      const gc = attrScan.s[gp];
      if (gq) {
        if (gc === "\\" && gp + 1 < attrScan.s.length) {
          gp += quotedEscLen(attrScan.s, gp, attrScan.s.length);
          continue;
        }
        if (gc === gq) gq = null;
        gp++;
        continue;
      }
      if (gc === "=" && attrScan.s[gp + 1] === ">") {
        gp += 2;
        continue;
      }
      if (gc === '"' || gc === "'" || gc === "`") gq = gc;
      else if (gc === "(") gParen++;
      else if (gc === ")") {
        if (gParen === 0) return failAll();
        gParen--;
        dropClosedNestedLts();
      } else if (gc === "[") gBrack++;
      else if (gc === "]") {
        if (gBrack === 0) return failAll();
        gBrack--;
        dropClosedNestedLts();
      } else if (gc === "{") gBrace++;
      else if (gc === "}") {
        if (gBrace === 0) return failAll();
        gBrace--;
        dropClosedNestedLts();
      } else if (gc === "<") {
        nestedLts.push({ pos: gp, p: gParen, b: gBrack, br: gBrace });
        if (gParen === 0 && gBrack === 0 && gBrace === 0) angle++;
      } else if (gc === ">" && attrScan.s[gp - 1] !== "=") {
        const top = nestedLts[nestedLts.length - 1];
        if (top && top.p === gParen && top.b === gBrack && top.br === gBrace) nestedLts.pop();
        if (gParen === 0 && gBrack === 0 && gBrace === 0) angle--;
      } else if (
        gParen === 0 &&
        gBrack === 0 &&
        gBrace === 0 &&
        (gc === ";" ||
          gc === "+" ||
          gc === "*" ||
          gc === "%" ||
          gc === "^" ||
          gc === "~" ||
          (gc === "=" && attrScan.s[gp + 1] !== ">" && attrScan.s[gp + 1] !== "=") ||
          (gc === "&" && attrScan.s[gp + 1] === "&") ||
          (gc === "|" && attrScan.s[gp + 1] === "|") ||
          (gc === "?" && attrScan.s[gp + 1] === "?") ||
          ((gc === "=" || gc === "!") && attrScan.s[gp + 1] === "="))
      ) {
        return failAll();
      }
      gp++;
    }
    if (angle !== 0) return failAll();
    while (gp < attrScan.s.length && /\s/.test(attrScan.s[gp])) gp++;
    return gp;
  }

  const maskedLitText = (x) =>
    x && x.isJsString
      ? decodeJsTwEscapesPerLinePreservingLen(
          maskTailwindQuotedContentPreservingLines(x.content, "j", true, { preserveBracketQuotes: true })
        )
      : x?.content || "";

  const scanExpr = (start, end, isCond, results, altGroupsOut = null, depth = 0) => {
    let l = start;
    let r = end;
    if (depth > 64) {
      scanFallbackLiterals(l, r, results);
      return;
    }
    while (true) {
      while (true) {
        while (l < r && /\s/.test(attrScan.s[l])) l++;
        while (r > l && /\s/.test(attrScan.s[r - 1])) r--;
        if (l < r && attrScan.s[l] === "(" && attrScan.s[r - 1] === ")" && findBalancedDelimEnd(l, "(", ")") === r - 1) {
          l++;
          r--;
          continue;
        }
        break;
      }
      if (l < r && attrScan.s[r - 1] === ")") {
        const tailMatch = /\s*\.\s*(?:filter\s*\(\s*Boolean\s*\)|join\s*\(\s*(?:"\s+"|'\s+'|`\s+`)\s*\)|trim\s*\(\s*\))\s*$/.exec(
          attrScan.s.slice(Math.max(l, r - 256), r)
        );
        if (tailMatch && tailMatch[0].length < r - l) {
          r -= tailMatch[0].length;
          continue;
        }
      }
      const nextR = ciStripTrailingTsCastEnd(attrScan.s, l, r, (s0, oi, oc, cc) => findBalancedDelimEnd(oi, oc, cc));
      if (nextR !== r) {
        r = nextR;
        continue;
      }
      break;
    }
    if (l >= r) return;

    if ((attrScan.s[l] === '"' || attrScan.s[l] === "'") && findQuotedEnd(l) === r - 1) {
      results.push({
        contentStart: l + 1,
        contentEnd: r - 1,
        content: normalizeJsEscapedWsPreservingLen(attrScan.s.slice(l + 1, r - 1)),
        quote: attrScan.s[l],
        unconditional: !isCond,
        isJsString: true,
      });
      return;
    }
    if (attrScan.s[l] === "`") {
      const tpl = scanTemplateInfo(l);
      if (tpl.endIdx === r - 1) {
        results.push({
          contentStart: l + 1,
          contentEnd: tpl.endIdx,
          content: normalizeJsEscapedWsPreservingLen(tpl.quasi),
          quote: "`",
          unconditional: !isCond,
          isJsString: true,
        });
        for (const [es, ee] of tpl.exprSpans) {
          scanExpr(es, ee, isCond, results, altGroupsOut, depth + 1);
        }
        return;
      }
    }
    if (hasTopLevelConditionalOp(l, r)) {
      const splitByPrecedence = () => {
        const findTernaryChain = () => {
          const arms = [];
          let curStart = l;
          let qPos = -1;
          let tDepth = 0;
          let paren = 0;
          let br = 0;
          let brace = 0;
          let q = null;
          let lastSig = "";
          const parenStack = [];
          let k = l;
          while (k < r) {
            const c = attrScan.s[k];
            if (q) {
              if (c === "\\" && k + 1 < r) {
                k += quotedEscLen(attrScan.s, k, r);
                continue;
              }
              if (q === "`" && c === "$" && k + 1 < r && attrScan.s[k + 1] === "{") {
                const subEnd = findBalancedDelimEnd(k + 1, "{", "}");
                if (subEnd === -1 || subEnd >= r) break;
                lastSig = "}";
                k = subEnd + 1;
                continue;
              }
              if (c === q || (q !== "`" && c === "\n")) { q = null; lastSig = c; }
              k++;
              continue;
            }
            const jsxSkip = skipJsxAt(k, r, { skipChildExpr: true });
            if (jsxSkip) {
              if (jsxSkip.lastSig !== null) lastSig = jsxSkip.lastSig;
              k = jsxSkip.next;
              continue;
            }
            const reEnd = skipJsRegexInExpr(attrScan.s, k, lastSig, l);
            if (reEnd !== -1 && reEnd <= r) {
              lastSig = "/";
              k = reEnd;
              continue;
            }
            if (c === '"' || c === "'" || c === "`") q = c;
            else if (c === "(") {
              parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(attrScan.s.slice(Math.max(l, k - 16), k)));
              lastSig = "(";
              paren++;
            } else if (c === ")") {
              lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
              paren = Math.max(0, paren - 1);
            } else if (c === "[") { br++; lastSig = c; }
            else if (c === "]") { br = Math.max(0, br - 1); lastSig = c; }
            else if (c === "{") { brace++; lastSig = c; }
            else if (c === "}") { brace = Math.max(0, brace - 1); lastSig = c; }
            else if (paren === 0 && br === 0 && brace === 0) {
              if (c === "<") {
                const tsGenEnd = trySkipTsGenericCallArgsAt(attrScan.s, k, r, lastSig);
                if (tsGenEnd !== -1) {
                  lastSig = ">";
                  k = tsGenEnd;
                  continue;
                }
              }
              if (c === "?" && attrScan.s[k + 1] !== "?" && attrScan.s[k + 1] !== ".") {
                if (qPos === -1) qPos = k;
                tDepth++;
                lastSig = c;
              } else if (c === ":" && tDepth > 0) {
                tDepth--;
                if (tDepth === 0 && qPos !== -1) {
                  arms.push([qPos + 1, k]);
                  curStart = k + 1;
                  qPos = -1;
                }
                lastSig = c;
              } else if (!/\s/.test(c)) {
                lastSig = c;
              }
            } else if (!/\s/.test(c)) {
              lastSig = c;
            }
            k++;
          }
          if (arms.length > 0) arms.push([curStart, r]);
          return arms;
        };
        const tSpans = findTernaryChain();
        if (tSpans.length >= 2) return { isTernary: true, branches: tSpans };

        const findOps = (mode) => {
          const ops = [];
          let paren = 0;
          let br = 0;
          let brace = 0;
          let q = null;
          let lastSig = "";
          const parenStack = [];
          let k = l;
          while (k < r) {
            const c = attrScan.s[k];
            if (q) {
              if (c === "\\" && k + 1 < r) {
                k += quotedEscLen(attrScan.s, k, r);
                continue;
              }
              if (q === "`" && c === "$" && k + 1 < r && attrScan.s[k + 1] === "{") {
                const subEnd = findBalancedDelimEnd(k + 1, "{", "}");
                if (subEnd === -1 || subEnd >= r) break;
                lastSig = "}";
                k = subEnd + 1;
                continue;
              }
              if (c === q || (q !== "`" && c === "\n")) { q = null; lastSig = c; }
              k++;
              continue;
            }
            const jsxSkip = skipJsxAt(k, r, { skipChildExpr: true });
            if (jsxSkip) {
              if (jsxSkip.lastSig !== null) lastSig = jsxSkip.lastSig;
              k = jsxSkip.next;
              continue;
            }
            const reEnd = skipJsRegexInExpr(attrScan.s, k, lastSig, l);
            if (reEnd !== -1 && reEnd <= r) {
              lastSig = "/";
              k = reEnd;
              continue;
            }
            if (c === '"' || c === "'" || c === "`") q = c;
            else if (c === "(") {
              parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(attrScan.s.slice(Math.max(l, k - 16), k)));
              lastSig = "(";
              paren++;
            } else if (c === ")") {
              lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
              paren = Math.max(0, paren - 1);
            } else if (c === "[") { br++; lastSig = c; }
            else if (c === "]") { br = Math.max(0, br - 1); lastSig = c; }
            else if (c === "{") { brace++; lastSig = c; }
            else if (c === "}") { brace = Math.max(0, brace - 1); lastSig = c; }
            else if (paren === 0 && br === 0 && brace === 0) {
              if (mode === "or" && ((c === "|" && attrScan.s[k + 1] === "|") || (c === "?" && attrScan.s[k + 1] === "?"))) {
                ops.push([k, k + 2]);
                lastSig = c;
                k += 2;
                continue;
              } else if (mode === "and" && c === "&" && attrScan.s[k + 1] === "&") {
                ops.push([k, k + 2]);
                lastSig = c;
                k += 2;
                continue;
              } else if (!/\s/.test(c)) {
                lastSig = c;
              }
            } else if (!/\s/.test(c)) {
              lastSig = c;
            }
            k++;
          }
          return ops;
        };
        for (const mode of ["or", "and"]) {
          const ops = findOps(mode);
          if (ops.length > 0) {
            if (mode === "and") {
              return { isTernary: false, branches: [[ops[ops.length - 1][1], r]] };
            }
            const spans = [];
            let cur = l;
            for (const [os, oe] of ops) {
              if (!hasComparisonOp(cur, os) || hasTopLevelAndOp(cur, os)) spans.push([cur, os]);
              cur = oe;
            }
            if (!hasComparisonOp(cur, r) || hasTopLevelAndOp(cur, r)) spans.push([cur, r]);
            return { isTernary: false, branches: spans };
          }
        }
        return { isTernary: false, branches: [] };
      };
      const { isTernary, branches } = splitByPrecedence();
      if (branches.length > 0) {
        const allBranchLits = [];
        const armVariantLists = [];
        let totalArmVariants = 0;
        let armsExceeded = false;
        for (const [bs, be] of branches) {
          const brLits = [];
          const brAltGroups = [];
          scanExpr(bs, be, false, brLits, brAltGroups, depth + 1);
          const brUncond = brLits.filter((x) => x.unconditional);
          if (brLits.length > 0) {
            for (const lit of brLits) {
              const peers = lit.unconditional ? brUncond.filter((u) => u !== lit) : brUncond;
              const peerStr = peers
                .map((x) => maskedLitText(x))
                .filter(Boolean)
                .join(" ");
              lit.localSiblingClasses = [lit.localSiblingClasses, peerStr].filter(Boolean).join(" ");
              const armAltsForLit = brAltGroups.filter((g) => !lit._ownAltGroups?.has(g));
              if (armAltsForLit.length > 0) {
                lit.localSiblingAltGroups = [...(lit.localSiblingAltGroups || []), ...armAltsForLit];
              }
              lit.unconditional = false;
              results.push(lit);
              allBranchLits.push(lit);
            }
          }
          if (isTernary && altGroupsOut && !isCond && !armsExceeded) {
            const armBase = brUncond.map((x) => maskedLitText(x)).filter(Boolean).join(" ").trim();
            let variants = [armBase];
            for (const grp of brAltGroups) {
              const next = [];
              for (const v of variants) {
                for (const b of grp) {
                  next.push([v, b].filter(Boolean).join(" ").trim());
                  if (totalArmVariants + next.length > 16) {
                    armsExceeded = true;
                    break;
                  }
                }
                if (armsExceeded) break;
              }
              if (armsExceeded) break;
              variants = next;
            }
            if (!armsExceeded) {
              totalArmVariants += variants.length;
              if (totalArmVariants > 16) armsExceeded = true;
              else armVariantLists.push(variants);
            }
          }
        }
        if (isTernary && altGroupsOut && !isCond && !armsExceeded && armVariantLists.length >= 2) {
          const combined = armVariantLists.flat();
          if (combined.length >= 2 && combined.length <= 16 && combined.every((v) => v.trim().length > 0)) {
            altGroupsOut.push(combined);
            for (const lit of allBranchLits) {
              if (!lit._ownAltGroups) lit._ownAltGroups = new Set();
              lit._ownAltGroups.add(combined);
            }
          }
        }
        return;
      }
      scanFallbackLiterals(l, r, results);
      return;
    }
    if (attrScan.s[l] === "[" && findBalancedDelimEnd(l, "[", "]") === r - 1) {
      for (const [ps, pe] of splitTopLevelSpan(l + 1, r - 1, ",")) {
        scanExpr(ps, pe, isCond, results, altGroupsOut, depth + 1);
      }
      return;
    }
    if (attrScan.s[l] === "{" && findBalancedDelimEnd(l, "{", "}") === r - 1) {
      for (const [es, ee] of splitTopLevelSpan(l + 1, r - 1, ",")) {
        let eL = es;
        let eR = ee;
        while (eL < eR && /\s/.test(attrScan.s[eL])) eL++;
        while (eR > eL && /\s/.test(attrScan.s[eR - 1])) eR--;
        if (eL >= eR || attrScan.s.startsWith("...", eL)) continue;
        let colonIdx = -1;
        let p = 0;
        let b = 0;
        let br = 0;
        let kq = null;
        let lastSigObj = "";
        const objParenStack = [];
        for (let k = eL; k < eR; k++) {
          const kc = attrScan.s[k];
          if (kq) {
            if (kq === "`" && kc === "$" && k + 1 < eR && attrScan.s[k + 1] === "{") {
              const se = findBalancedDelimEnd(k + 1, "{", "}");
              if (se === -1 || se >= eR) break;
              lastSigObj = "}";
              k = se;
              continue;
            }
            if (kc === "\\" && k + 1 < eR) {
              k += quotedEscLen(attrScan.s, k, eR) - 1;
              continue;
            }
            if (kc === kq || (kq !== "`" && kc === "\n")) { kq = null; lastSigObj = kc; }
            continue;
          }
          const jsxSkip = skipJsxAt(k, eR, { skipChildExpr: true });
          if (jsxSkip) {
            if (jsxSkip.lastSig !== null) lastSigObj = jsxSkip.lastSig;
            k = jsxSkip.next - 1;
            continue;
          }
          const reEnd = skipJsRegexInExpr(attrScan.s, k, lastSigObj, eL);
          if (reEnd !== -1 && reEnd <= eR) {
            lastSigObj = "/";
            k = reEnd - 1;
            continue;
          }
          if (kc === '"' || kc === "'" || kc === "`") kq = kc;
          else if (kc === "(") {
            objParenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(attrScan.s.slice(Math.max(eL, k - 16), k)));
            lastSigObj = "(";
            p++;
          } else if (kc === ")") {
            lastSigObj = objParenStack.length > 0 && objParenStack.pop() ? "control)" : ")";
            p = Math.max(0, p - 1);
          } else if (kc === "[") { b++; lastSigObj = kc; }
          else if (kc === "]") { b = Math.max(0, b - 1); lastSigObj = kc; }
          else if (kc === "{") { br++; lastSigObj = kc; }
          else if (kc === "}") { br = Math.max(0, br - 1); lastSigObj = kc; }
          else if (kc === ":" && p === 0 && b === 0 && br === 0) {
            colonIdx = k;
            break;
          } else if (!/\s/.test(kc)) {
            lastSigObj = kc;
          }
        }
        if (colonIdx === -1) continue;
        let ks = eL;
        let ke = colonIdx;
        while (ks < ke && /\s/.test(attrScan.s[ks])) ks++;
        while (ke > ks && /\s/.test(attrScan.s[ke - 1])) ke--;
        let vs = colonIdx + 1;
        let ve = eR;
        while (vs < ve && /\s/.test(attrScan.s[vs])) vs++;
        while (ve > vs && /\s/.test(attrScan.s[ve - 1])) ve--;
        const rhsTrim = attrScan.s.slice(vs, ve).trim();
        if (isStaticallyFalsySvelteExpr(rhsTrim)) {
          continue;
        }
        const entryCond = isCond || rhsTrim !== "true";
        if (attrScan.s[ks] === "[" && findBalancedDelimEnd(ks, "[", "]") === ke - 1) {
          scanExpr(ks + 1, ke - 1, entryCond, results, entryCond ? null : altGroupsOut, depth + 1);
        } else if (attrScan.s[ks] === '"' || attrScan.s[ks] === "'" || attrScan.s[ks] === "`") {
          scanExpr(ks, ke, entryCond, results, entryCond ? null : altGroupsOut, depth + 1);
        } else if (ks < ke && /^[A-Za-z0-9_$-]+$/.test(attrScan.s.slice(ks, ke))) {
          results.push({
            contentStart: ks,
            contentEnd: ke,
            content: attrScan.s.slice(ks, ke),
            quote: "",
            unconditional: !entryCond,
          });
        }
      }
      return;
    }
    const helperMatch = /^(?:cn|clsx|cx|twMerge|twJoin|classNames|classnames)\b/.exec(attrScan.s.slice(l, r));
    if (helperMatch) {
      const openP = skipOptionalTsGenericAt(l + helperMatch[0].length);
      if (openP !== -1 && openP < r && attrScan.s[openP] === "(" && findBalancedDelimEnd(openP, "(", ")") === r - 1) {
        for (const [ps, pe] of splitTopLevelSpan(openP + 1, r - 1, ",")) {
          scanExpr(ps, pe, isCond, results, altGroupsOut, depth + 1);
        }
        return;
      }
    }
    const addParts = splitTopLevelSpan(l, r, "+");
    if (addParts.length > 1) {
      for (const [ps, pe] of addParts) {
        scanExpr(ps, pe, isCond, results, altGroupsOut, depth + 1);
      }
      return;
    }
    if (hasComparisonOp(l, r)) return;
    scanFallbackLiterals(l, r, results);
  };

  const collectExprLits = (exprStart, exprEnd) => {
    const exprLits = [];
    const altGroups = [];
    scanExpr(exprStart, exprEnd, false, exprLits, altGroups);
    exprLits.altGroups = altGroups;
    return exprLits;
  };

  return { skipOptionalTsGenericAt, maskedLitText, collectExprLits };
}

// extractClassAttributes helpers: per-tag entry bookkeeping and the emitters that append class entries to out
// (alternative groups, sibling class strings, expression literals), plus the attribute and expression span lookups.
function createClassAttrEmitters(attrScan) {
  const { collectExprLits, maskedLitText, options, out } = attrScan;
  const svelteSiblingsByTag = new Map();
  const entriesByTag = new Map();
  const attrTopAltGroupsByTag = new Map();
  const dedupeAltGroups = (...lists) => {
    const seen = new Set();
    const res = [];
    for (const lst of lists) {
      if (!Array.isArray(lst)) continue;
      for (const g of lst) {
        if (!Array.isArray(g) || g.length < 2 || seen.has(g)) continue;
        seen.add(g);
        res.push(g);
      }
    }
    return res;
  };
  const recordTagAttrAltGroups = (tagObj, groups) => {
    if (!tagObj || !Array.isArray(groups) || groups.length === 0) return;
    let byGroup = attrTopAltGroupsByTag.get(tagObj);
    if (!byGroup) {
      byGroup = new Map();
      attrTopAltGroupsByTag.set(tagObj, byGroup);
    }
    const cur = byGroup.get(attrScan.activeAttrGroupId) || [];
    byGroup.set(attrScan.activeAttrGroupId, dedupeAltGroups(cur, groups));
  };
  const emitEntryToOut = (tagObj, entryObj) => {
    const tagged = { ...entryObj, _attrGroup: attrScan.activeAttrGroupId };
    out.push(tagged);
    if (!tagObj) return;
    let list = entriesByTag.get(tagObj);
    if (!list) {
      list = [];
      entriesByTag.set(tagObj, list);
    }
    list.push(tagged);
  };
  const joinSibs = (...parts) => parts.filter(Boolean).join(" ").trim();

  const REL_SIB_RE =
    /(?:focus|ring|outline|border|bg-|text-|shadow|underline|decoration|dark:|hover:|active:|transition|duration|ease|delay|animate|sr-only|pointer-events|cursor|opacity|appearance|accent-|caret-|fill-|stroke-|divide-|from-|via-|to-|color|placeholder|aria-|data-|group-|peer-)/i;
  const splitSibTokens = (txt) => {
    const res = [];
    let curStart = -1;
    let q = null;
    let br = 0;
    for (let k = 0; k < txt.length; k++) {
      const c = txt[k];
      if (q) {
        if (c === "\\" && k + 1 < txt.length) {
          k++;
          continue;
        }
        if (c === q) q = null;
        continue;
      }
      if (c === '"' || c === "'" || c === "`") {
        if (curStart === -1) curStart = k;
        q = c;
      } else if (c === "[") {
        if (curStart === -1) curStart = k;
        br++;
      } else if (c === "]") {
        if (curStart === -1) curStart = k;
        if (br > 0) br--;
      } else if (br === 0 && /\s/.test(c)) {
        if (curStart !== -1) {
          res.push(txt.slice(curStart, k));
          curStart = -1;
        }
      } else if (curStart === -1) {
        curStart = k;
      }
    }
    if (curStart !== -1) res.push(txt.slice(curStart));
    return res;
  };
  const buildOtherStringsForLarge = (texts, extraStr = "") => {
    const tokFreq = new Map();
    const uniqOrder = [];
    const perItemToks = texts.map((txt) => {
      const toks = [];
      const seenItem = new Set();
      if (txt) {
        for (const t of splitSibTokens(String(txt))) {
          if (!t || seenItem.has(t)) continue;
          seenItem.add(t);
          toks.push(t);
          const prev = tokFreq.get(t) || 0;
          if (prev === 0) uniqOrder.push(t);
          tokFreq.set(t, prev + 1);
        }
      }
      return toks;
    });
    const relPool = uniqOrder.length > 128 ? uniqOrder.filter((t) => REL_SIB_RE.test(t)).slice(0, 128) : uniqOrder;
    const allPooled = relPool.length === 0 && uniqOrder.length > 0 ? uniqOrder.slice(0, 128) : relPool;
    const poolSet = new Set(allPooled);
    const allJoined = joinSibs(allPooled.join(" "), extraStr);
    const sibCache = new Map();
    return {
      allJoined,
      forIndex(idx) {
        const toks = perItemToks[idx];
        let exclKey = "";
        for (const t of toks) {
          if (tokFreq.get(t) === 1 && poolSet.has(t)) {
            exclKey += (exclKey ? "\0" : "") + t;
          }
        }
        if (!exclKey) return allJoined;
        let cached = sibCache.get(exclKey);
        if (cached !== undefined) return cached;
        const exclSet = new Set(exclKey.split("\0"));
        cached = joinSibs(allPooled.filter((t) => !exclSet.has(t)).join(" "), extraStr);
        sibCache.set(exclKey, cached);
        return cached;
      },
    };
  };

  let exprGroupSeq = 0;
  const emitExprLits = (exprLits, extraUncond = "", extraAltGroups = []) => {
    const exprGroup = ++exprGroupSeq;
    const dirSib = attrScan.activeTagForEmit ? (svelteSiblingsByTag.get(attrScan.activeTagForEmit) || []).join(" ") : "";
    const combinedExtra = joinSibs(extraUncond, dirSib);
    const exprAltGroups = Array.isArray(exprLits.altGroups) ? exprLits.altGroups : [];
    recordTagAttrAltGroups(attrScan.activeTagForEmit, exprAltGroups);
    const attrLevelAlts = exprAltGroups.length > 0 || extraAltGroups.length > 0 ? dedupeAltGroups(exprAltGroups, extraAltGroups) : [];
    const uncond = exprLits.filter((x) => x.unconditional);
    const largeOther = uncond.length > 32 ? buildOtherStringsForLarge(uncond.map((u) => maskedLitText(u)), combinedExtra) : null;
    const uncondIdx = largeOther ? new Map(uncond.map((u, idx) => [u, idx])) : null;
    const uncondJoined = largeOther
      ? largeOther.allJoined
      : [
          ...uncond.map((x) => maskedLitText(x)),
          ...(combinedExtra ? [combinedExtra] : []),
        ]
          .filter(Boolean)
          .join(" ");
    const sharedAllAlts = exprAltGroups.length > 0 || extraAltGroups.length > 0 ? attrLevelAlts : [];
    for (const lit of exprLits) {
      let siblingClasses;
      if (lit.unconditional) {
        const baseOthers = largeOther
          ? largeOther.forIndex(uncondIdx.get(lit))
          : [
              ...uncond.filter((u) => u !== lit).map((u) => maskedLitText(u)),
              ...(combinedExtra ? [combinedExtra] : []),
            ]
              .filter(Boolean)
              .join(" ");
        siblingClasses = joinSibs(baseOthers, lit.localSiblingClasses || "");
      } else {
        siblingClasses = joinSibs(uncondJoined, lit.localSiblingClasses || "");
      }
      const hasLitAlts = Array.isArray(lit.localSiblingAltGroups) && lit.localSiblingAltGroups.length > 0;
      const sibAlts =
        exprAltGroups.length === 0 && !hasLitAlts && extraAltGroups.length === 0
          ? []
          : !hasLitAlts && (!lit._ownAltGroups || lit._ownAltGroups.size === 0)
          ? sharedAllAlts
          : dedupeAltGroups(
              lit.localSiblingAltGroups,
              exprAltGroups.filter((g) => !lit._ownAltGroups?.has(g)),
              extraAltGroups
            );
      emitEntryToOut(attrScan.activeTagForEmit, {
        contentStart: lit.contentStart,
        contentEnd: lit.contentEnd,
        content: lit.content,
        quote: lit.quote,
        unconditional: lit.unconditional,
        isJsString: Boolean(lit.isJsString),
        siblingClasses,
        exprGroup,
        ...(sibAlts.length > 0 ? { siblingAltGroups: sibAlts } : {}),
        ...(attrLevelAlts.length > 0 ? { attrAltGroups: attrLevelAlts } : {}),
      });
    }
  };

  const pushExprRange = (exprStart, exprEnd, extraUncond = "") => {
    emitExprLits(collectExprLits(exprStart, exprEnd), extraUncond);
  };

  const findInnermostOpenTag = (idx) => innermostOpenTagAt(attrScan.ctx.openTags, idx);
  const jsStrMerged = mergeSortedSpans(attrScan.ctx.jsStringSpans);
  const openTagAttrValMerged = mergeSortedSpans(attrScan.ctx.openTags.flatMap((t) => t.attrValueSpans || []));
  const tagAttrSpanCache = new WeakMap();
  const getSortedTagAttrSpans = (tag) => {
    let spans = tagAttrSpanCache.get(tag);
    if (!spans) {
      spans = mergeSortedSpans(tag.attrValueSpans || []);
      tagAttrSpanCache.set(tag, spans);
    }
    return spans;
  };
  const tagExprSpanCache = new WeakMap();
  const getSortedTagExprSpans = (tag) => {
    let spans = tagExprSpanCache.get(tag);
    if (!spans) {
      spans = mergeSortedSpans((tag.exprSpans || []).map((ex) => [ex.start, ex.end]));
      tagExprSpanCache.set(tag, spans);
    }
    return spans;
  };
  const isHelperBlockedPos = (idx) =>
    hasSortedSpanAt(attrScan.proseMerged, idx) || hasSortedSpanAt(jsStrMerged, idx) || hasSortedSpanAt(openTagAttrValMerged, idx);

  const isHtmlOnly =
    /\.html?$/i.test(String(options.filePath || "")) ||
    Boolean(options.isMarkupSfc && !options.braceExprs && !options.mustacheExprs);
  const isSvelteQuotedBraceAttr =
    /\.svelte$/i.test(String(options.filePath || "")) ||
    (!options.filePath && Boolean(options.isMarkupSfc && options.braceExprs));
  const classAttrRe = isHtmlOnly
    ? /(?<![a-zA-Z0-9_-])class(?:Name|:list)?\s*=\s*/gi
    : /(?<![a-zA-Z0-9_-])class(?:Name|:list)?\s*=\s*/g;
  return { svelteSiblingsByTag, entriesByTag, attrTopAltGroupsByTag, dedupeAltGroups, recordTagAttrAltGroups, emitEntryToOut, joinSibs, buildOtherStringsForLarge, emitExprLits, pushExprRange, findInnermostOpenTag, getSortedTagAttrSpans, getSortedTagExprSpans, isHelperBlockedPos, isSvelteQuotedBraceAttr, classAttrRe };
}

// extractClassAttributes driver (options.includeHelpers): class strings passed to helper calls such as cn(), clsx(),
// cva() and tv() outside class attributes, appended to out after the attribute entries.
function scanClassHelperCalls(attrScan) {
  const { attrRanges, buildOtherStringsForLarge, collectExprLits, dedupeAltGroups, emitExprLits, findBalancedDelimEnd, findInnermostOpenTag, isHelperBlockedPos, maskedLitText, options, skipJsxAt, skipOptionalTsGenericAt, splitTopLevelSpan } = attrScan;
  if (options.includeHelpers) {
    const attrRangeTree = buildIntervalTree(
      attrRanges.filter((r) => r && r.end > r.start).map((r) => ({ s: r.start, e: r.end, v: r }))
    );
    const insideAttr = (idx) =>
      someIntervalContaining(attrRangeTree, idx, idx + 1, (r) => findInnermostOpenTag(idx) === r.tag);
    const findTopLevelColonInSpan = (l, r) => {
      let p = 0;
      let b = 0;
      let br = 0;
      let q = null;
      let ls = "";
      const pSt = [];
      for (let k = l; k < r; k++) {
        const kc = attrScan.s[k];
        if (q) {
          if (q === "`" && kc === "$" && k + 1 < r && attrScan.s[k + 1] === "{") {
            const se = findBalancedDelimEnd(k + 1, "{", "}");
            if (se === -1 || se >= r) break;
            ls = "}";
            k = se;
            continue;
          }
          if (kc === "\\" && k + 1 < r) {
            k += quotedEscLen(attrScan.s, k, r) - 1;
            continue;
          }
          if (kc === q || (q !== "`" && kc === "\n")) {
            q = null;
            ls = kc;
          }
          continue;
        }
        const jsxSkip = skipJsxAt(k, r, { skipChildExpr: true });
        if (jsxSkip) {
          if (jsxSkip.lastSig !== null) ls = jsxSkip.lastSig;
          k = jsxSkip.next - 1;
          continue;
        }
        const reEnd = skipJsRegexInExpr(attrScan.s, k, ls, l);
        if (reEnd !== -1 && reEnd <= r) {
          ls = "/";
          k = reEnd - 1;
          continue;
        }
        if (kc === '"' || kc === "'" || kc === "`") q = kc;
        else if (kc === "(") {
          pSt.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(attrScan.s.slice(Math.max(l, k - 16), k)));
          ls = "(";
          p++;
        } else if (kc === ")") {
          ls = pSt.length > 0 && pSt.pop() ? "control)" : ")";
          p = Math.max(0, p - 1);
        } else if (kc === "[") {
          b++;
          ls = kc;
        } else if (kc === "]") {
          b = Math.max(0, b - 1);
          ls = kc;
        } else if (kc === "{") {
          br++;
          ls = kc;
        } else if (kc === "}") {
          br = Math.max(0, br - 1);
          ls = kc;
        } else if (kc === ":" && p === 0 && b === 0 && br === 0) {
          return k;
        } else if (!/\s/.test(kc)) {
          ls = kc;
        }
      }
      return -1;
    };
    const scanCompoundArr = (ns, ne, baseSib, baseAltGroups = []) => {
      let cl = ns;
      let cr = ne;
      while (true) {
        while (true) {
          while (cl < cr && /\s/.test(attrScan.s[cl])) cl++;
          while (cr > cl && /\s/.test(attrScan.s[cr - 1])) cr--;
          if (cl < cr && attrScan.s[cl] === "(" && attrScan.s[cr - 1] === ")" && findBalancedDelimEnd(cl, "(", ")") === cr - 1) {
            cl++;
            cr--;
            continue;
          }
          break;
        }
        const nextCr = ciStripTrailingTsCastEnd(attrScan.s, cl, cr, (s0, oi, oc, cc) => findBalancedDelimEnd(oi, oc, cc));
        if (nextCr !== cr) {
          cr = nextCr;
          continue;
        }
        break;
      }
      if (cl >= cr || attrScan.s[cl] !== "[" || findBalancedDelimEnd(cl, "[", "]") !== cr - 1) return;
      for (const [as, ae] of splitTopLevelSpan(cl + 1, cr - 1, ",")) {
        let al = as;
        let ar = ae;
        while (true) {
          while (al < ar && /\s/.test(attrScan.s[al])) al++;
          while (ar > al && /\s/.test(attrScan.s[ar - 1])) ar--;
          const nextAr = ciStripTrailingTsCastEnd(attrScan.s, al, ar, (s0, oi, oc, cc) => findBalancedDelimEnd(oi, oc, cc));
          if (nextAr !== ar) {
            ar = nextAr;
            continue;
          }
          break;
        }
        if (al >= ar || attrScan.s[al] !== "{" || findBalancedDelimEnd(al, "{", "}") !== ar - 1) continue;
        for (const [aes, aee] of splitTopLevelSpan(al + 1, ar - 1, ",")) {
          let aeL = aes;
          let aeR = aee;
          while (aeL < aeR && /\s/.test(attrScan.s[aeL])) aeL++;
          while (aeR > aeL && /\s/.test(attrScan.s[aeR - 1])) aeR--;
          if (aeL >= aeR || attrScan.s.startsWith("...", aeL)) continue;
          const acIdx = findTopLevelColonInSpan(aeL, aeR);
          if (acIdx === -1) continue;
          const aKey = unwrapStaticJsPropKey(attrScan.s.slice(aeL, acIdx));
          if (aKey === "class" || aKey === "className") {
            emitExprLits(collectExprLits(acIdx + 1, aeR), baseSib, baseAltGroups);
          }
        }
      }
    };
    const unwrapCvaSpan = (ns, ne) => {
      let l = ns;
      let r = ne;
      while (true) {
        while (true) {
          while (l < r && /\s/.test(attrScan.s[l])) l++;
          while (r > l && /\s/.test(attrScan.s[r - 1])) r--;
          if (l < r && attrScan.s[l] === "(" && attrScan.s[r - 1] === ")" && findBalancedDelimEnd(l, "(", ")") === r - 1) {
            l++;
            r--;
            continue;
          }
          break;
        }
        const nextR = ciStripTrailingTsCastEnd(attrScan.s, l, r, (s0, oi, oc, cc) => findBalancedDelimEnd(oi, oc, cc));
        if (nextR !== r) {
          r = nextR;
          continue;
        }
        break;
      }
      return [l, r];
    };
    const collectStaticObjEntries = (ol, or) => {
      const ents = [];
      for (const [es, ee] of splitTopLevelSpan(ol + 1, or - 1, ",")) {
        let eL = es;
        let eR = ee;
        while (eL < eR && /\s/.test(attrScan.s[eL])) eL++;
        while (eR > eL && /\s/.test(attrScan.s[eR - 1])) eR--;
        if (eL >= eR || attrScan.s.startsWith("...", eL)) continue;
        const cIdx = findTopLevelColonInSpan(eL, eR);
        if (cIdx === -1) continue;
        ents.push({ rawKey: unwrapStaticJsPropKey(attrScan.s.slice(eL, cIdx)), cIdx, eR });
      }
      return ents;
    };
    const extractTvSlotNames = (slotsEnt) => {
      const slotNames = new Set();
      if (!slotsEnt) return slotNames;
      const [sl, sr] = unwrapCvaSpan(slotsEnt.cIdx + 1, slotsEnt.eR);
      if (sl < sr && attrScan.s[sl] === "{" && findBalancedDelimEnd(sl, "{", "}") === sr - 1) {
        for (const se of collectStaticObjEntries(sl, sr)) {
          if (se.rawKey) slotNames.add(se.rawKey);
        }
      }
      return slotNames;
    };
    const scanCvaVariantArg = (ns, ne, baseSib, isTopConfig = false, mapDepth = 0, tvSlotInfo = null, baseAltGroups = []) => {
      const [l, r] = unwrapCvaSpan(ns, ne);
      if (l >= r) return;
      if (attrScan.s[l] === "{" && findBalancedDelimEnd(l, "{", "}") === r - 1) {
        const ents = collectStaticObjEntries(l, r);
        if (isTopConfig) {
          const slotNames = extractTvSlotNames(ents.find((e) => e.rawKey === "slots"));
          const hasExtend = ents.some((e) => e.rawKey === "extend");
          const nextSlotInfo = tvSlotInfo || (slotNames.size > 0 || hasExtend ? { slotNames, hasExtend } : null);
          for (const ent of ents) {
            if (ent.rawKey === "defaultVariants" || ent.rawKey === "extend") continue;
            if (ent.rawKey === "base") {
              emitExprLits(collectExprLits(ent.cIdx + 1, ent.eR), baseSib, baseAltGroups);
            } else if (ent.rawKey === "compoundVariants" || ent.rawKey === "compoundSlots") {
              scanCompoundArr(ent.cIdx + 1, ent.eR, baseSib, baseAltGroups);
            } else if (ent.rawKey === "slots") {
              scanCvaVariantArg(ent.cIdx + 1, ent.eR, baseSib, false, 1, null, baseAltGroups);
            } else if (ent.rawKey === "variants") {
              scanCvaVariantArg(ent.cIdx + 1, ent.eR, baseSib, false, 2, nextSlotInfo, baseAltGroups);
            } else {
              emitExprLits(collectExprLits(ent.cIdx + 1, ent.eR), baseSib, baseAltGroups);
            }
          }
          return;
        }
        if (mapDepth > 0) {
          for (const ent of ents) {
            scanCvaVariantArg(ent.cIdx + 1, ent.eR, baseSib, false, mapDepth - 1, tvSlotInfo, baseAltGroups);
          }
          return;
        }
        if (tvSlotInfo) {
          const looksLikeSlotMap =
            (tvSlotInfo.slotNames.size > 0 && ents.some((e) => tvSlotInfo.slotNames.has(e.rawKey))) ||
            (tvSlotInfo.hasExtend &&
              ents.some((e) => {
                const v = attrScan.s.slice(e.cIdx + 1, e.eR).trim();
                return /^["'`[]/.test(v) || /^(?:cn|clsx|cx|twMerge|twJoin|classNames|classnames)\b/.test(v);
              }));
          if (looksLikeSlotMap) {
            for (const ent of ents) {
              emitExprLits(collectExprLits(ent.cIdx + 1, ent.eR), baseSib, baseAltGroups);
            }
            return;
          }
        }
      }
      if (attrScan.s[l] === "[" && findBalancedDelimEnd(l, "[", "]") === r - 1) {
        emitExprLits(collectExprLits(l, r), baseSib, baseAltGroups);
        return;
      }
      emitExprLits(collectExprLits(l, r), baseSib, baseAltGroups);
    };
    let helperCursor = 0;
    for (const hm of attrScan.s.matchAll(/(?<![a-zA-Z0-9_$.])(cn|clsx|cx|twMerge|twJoin|classNames|classnames|cva|tv)\b/g)) {
      if (hm.index < helperCursor || insideAttr(hm.index) || isHelperBlockedPos(hm.index)) continue;
      if (/\bfunction\s*\*?\s*$/.test(attrScan.s.slice(Math.max(0, hm.index - 24), hm.index))) continue;
      const openP = skipOptionalTsGenericAt(hm.index + hm[0].length);
      if (openP === -1 || attrScan.s[openP] !== "(") continue;
      const closeP = findBalancedDelimEnd(openP, "(", ")");
      if (closeP === -1) continue;
      if (isNonCallHelperDecl(attrScan.s, hm.index, openP, closeP, (str, oi, oc, cc) => findBalancedDelimEnd(oi, oc, cc))) continue;
      const args = splitTopLevelSpan(openP + 1, closeP, ",");
      const isCva = hm[1] === "cva";
      const isTv = hm[1] === "tv";
      if ((isTv || (isCva && args.length === 1)) && args.length > 0) {
        const [tl, tr] = unwrapCvaSpan(args[0][0], args[0][1]);
        const CVA_CONFIG_KEYS = new Set(["base", "variants", "defaultVariants", "compoundVariants", "compoundSlots", "slots"]);
        if (tl < tr && attrScan.s[tl] === "{" && findBalancedDelimEnd(tl, "{", "}") === tr - 1) {
          const topEnts = collectStaticObjEntries(tl, tr);
          if (isTv || topEnts.some((e) => CVA_CONFIG_KEYS.has(e.rawKey))) {
            const baseEnt = topEnts.find((e) => e.rawKey === "base");
            const baseGroup = baseEnt ? collectExprLits(baseEnt.cIdx + 1, baseEnt.eR) : [];
            const baseUncond = baseGroup.filter((x) => x.unconditional).map((x) => maskedLitText(x)).join(" ").trim();
            const baseAltGroups = Array.isArray(baseGroup.altGroups) ? baseGroup.altGroups : [];
            if (baseGroup.length > 0) emitExprLits(baseGroup, "");
            if (options.includeAllCvaArgs) {
              const slotNames = extractTvSlotNames(topEnts.find((e) => e.rawKey === "slots"));
              const hasExtend = topEnts.some((e) => e.rawKey === "extend");
              const tvSlotInfo = isTv && (slotNames.size > 0 || hasExtend) ? { slotNames, hasExtend } : null;
              for (const ent of topEnts) {
                if (ent.rawKey === "base" || ent.rawKey === "defaultVariants" || ent.rawKey === "extend") continue;
                if (ent.rawKey === "compoundVariants" || ent.rawKey === "compoundSlots") {
                  scanCompoundArr(ent.cIdx + 1, ent.eR, baseUncond, baseAltGroups);
                } else if (ent.rawKey === "slots") {
                  scanCvaVariantArg(ent.cIdx + 1, ent.eR, baseUncond, false, 1, null, baseAltGroups);
                } else if (ent.rawKey === "variants") {
                  scanCvaVariantArg(ent.cIdx + 1, ent.eR, baseUncond, false, 2, tvSlotInfo, baseAltGroups);
                } else {
                  emitExprLits(collectExprLits(ent.cIdx + 1, ent.eR), baseUncond, baseAltGroups);
                }
              }
            }
          } else {
            emitExprLits(collectExprLits(args[0][0], args[0][1]), "");
          }
        } else {
          emitExprLits(collectExprLits(args[0][0], args[0][1]), "");
        }
      } else if (isCva && options.includeAllCvaArgs) {
        const baseGroup = args.length > 0 ? collectExprLits(args[0][0], args[0][1]) : [];
        const baseUncond = baseGroup.filter((x) => x.unconditional).map((x) => maskedLitText(x)).join(" ").trim();
        const baseAltGroups = Array.isArray(baseGroup.altGroups) ? baseGroup.altGroups : [];
        if (baseGroup.length > 0) emitExprLits(baseGroup, "");
        for (const [as, ae] of args.slice(1)) {
          scanCvaVariantArg(as, ae, baseUncond, true, 0, null, baseAltGroups);
        }
      } else {
        const argSlice = isCva ? args.slice(0, 1) : args;
        const argGroups = argSlice.map(([ps, pe]) => collectExprLits(ps, pe));
        if (argGroups.length > 32) {
          const perArgUncond = argGroups.map((g) =>
            g
              .filter((x) => x.unconditional)
              .map((x) => maskedLitText(x))
              .join(" ")
              .trim()
          );
          const otherSibs = buildOtherStringsForLarge(perArgUncond);
          const groupsWithAlts = [];
          for (let i = 0; i < argGroups.length; i++) {
            if (Array.isArray(argGroups[i].altGroups) && argGroups[i].altGroups.length > 0) groupsWithAlts.push(i);
          }
          const allCombinedAlts =
            groupsWithAlts.length > 0
              ? dedupeAltGroups(...groupsWithAlts.slice(0, 64).map((idx) => argGroups[idx].altGroups))
              : [];
          for (let gIdx = 0; gIdx < argGroups.length; gIdx++) {
            const otherArgsUncond = otherSibs.forIndex(gIdx);
            let otherArgsAltGroups = [];
            if (groupsWithAlts.length > 0) {
              const ownHas = Array.isArray(argGroups[gIdx].altGroups) && argGroups[gIdx].altGroups.length > 0;
              otherArgsAltGroups = !ownHas
                ? allCombinedAlts
                : groupsWithAlts.length <= 32
                ? dedupeAltGroups(...groupsWithAlts.filter((idx) => idx !== gIdx).map((idx) => argGroups[idx].altGroups))
                : allCombinedAlts;
            }
            emitExprLits(argGroups[gIdx], otherArgsUncond, otherArgsAltGroups);
          }
        } else {
          for (let gIdx = 0; gIdx < argGroups.length; gIdx++) {
            const otherArgsUncond = argGroups
              .filter((_, idx) => idx !== gIdx)
              .flatMap((g) => g.filter((x) => x.unconditional).map((x) => maskedLitText(x)))
              .join(" ")
              .trim();
            const otherArgsAltGroups = dedupeAltGroups(...argGroups.filter((_, idx) => idx !== gIdx).map((g) => g.altGroups));
            emitExprLits(argGroups[gIdx], otherArgsUncond, otherArgsAltGroups);
          }
        }
      }
      helperCursor = closeP + 1;
    }
  }
}

export function extractClassAttributes(src, options = {}) {
  // Per-call state shared by the helper groups below. These properties are reassigned while scanning (s when a
  // JSX expression's comments are masked, ctx and proseMerged once the markup contexts exist, the active tag and
  // attribute group while emitting), so they are always read through the object, never destructured.
  const attrScan = { options, s: String(src || ""), ctx: null, proseMerged: [], activeTagForEmit: null, attrGroupSeq: 0, activeAttrGroupId: 0 };
  Object.assign(attrScan, createClassAttrSpanScanners(attrScan));
  const { maskJsCommentsInSpan, out, attrRanges, openTagByStart, openNonSelfClosingTagNames, skipJsxAt, findQuotedEnd, scanTemplateInfo, findBalancedDelimEnd, splitTopLevelSpan, scanFallbackLiterals, hasTopLevelConditionalOp, hasComparisonOp, hasTopLevelAndOp, normalizeJsEscapedWsPreservingLen } = attrScan;
  let cursor = 0;
  Object.assign(attrScan, createClassExprScanner(attrScan));
  const { skipOptionalTsGenericAt, maskedLitText, collectExprLits } = attrScan;
  attrScan.ctx = options.markupCtx || scanMarkupContexts(attrScan.s, options);
  attrScan.proseMerged = mergeSortedSpans(attrScan.ctx.proseSpans);
  for (const t of attrScan.ctx.openTags) {
    openTagByStart.set(t.start, t);
    const rawTag = attrScan.s.slice(t.start, t.end);
    if (/^<\s*>$/.test(rawTag)) {
      openNonSelfClosingTagNames.add("");
    } else if (!/\/\s*>$/.test(rawTag)) {
      const nm = /^<\s*([A-Za-z][A-Za-z0-9_.:-]*)/.exec(rawTag);
      if (nm) openNonSelfClosingTagNames.add(nm[1]);
    }
  }
  Object.assign(attrScan, createClassAttrEmitters(attrScan));
  const { svelteSiblingsByTag, entriesByTag, attrTopAltGroupsByTag, dedupeAltGroups, recordTagAttrAltGroups, emitEntryToOut, joinSibs, emitExprLits, pushExprRange, findInnermostOpenTag, getSortedTagAttrSpans, getSortedTagExprSpans, isSvelteQuotedBraceAttr, classAttrRe } = attrScan;
  if (options.isMarkupSfc && options.braceExprs) {
    for (const dir of extractSvelteClassDirectives(attrScan.s, attrScan.ctx)) {
      if (dir.rhs === "" || dir.rhs === "true") {
        let arr = svelteSiblingsByTag.get(dir.tag);
        if (!arr) {
          arr = [];
          svelteSiblingsByTag.set(dir.tag, arr);
        }
        arr.push(dir.cls);
      }
    }
  }
  for (const m of attrScan.s.matchAll(classAttrRe)) {
    if (m.index < cursor) continue;
    const tag = findInnermostOpenTag(m.index);
    if (!tag) continue;
    if (hasSortedSpanAt(getSortedTagAttrSpans(tag), m.index)) continue;
    if (hasSortedSpanAt(getSortedTagExprSpans(tag), m.index)) continue;
    let i = m.index + m[0].length;
    while (i < attrScan.s.length && /\s/.test(attrScan.s[i])) i++;
    const ch = attrScan.s[i];
    const isBoundAttr = m.index > 0 && attrScan.s[m.index - 1] === ":";
    const outerLimit = tag.end;
    const tagDirSibs = (svelteSiblingsByTag.get(tag) || []).join(" ");
    attrScan.activeAttrGroupId = ++attrScan.attrGroupSeq;
    if (ch === '"' || ch === "'") {
      const endQ = findQuotedEnd(i, true, outerLimit, false);
      if (endQ === -1) continue;
      const attrContent = attrScan.s.slice(i + 1, endQ);
      if (isBoundAttr) {
        attrScan.activeTagForEmit = tag;
        maskJsCommentsInSpan(i + 1, endQ);
        pushExprRange(i + 1, endQ);
        attrScan.activeTagForEmit = null;
      } else if (isSvelteQuotedBraceAttr && attrContent.includes("{")) {
        const segs = [];
        const maskedAttrChars = attrContent.split("");
        let segStart = i + 1;
        let k = i + 1;
        let attrBr = 0;
        let attrPar = 0;
        let cssStrQ = null;
        while (k < endQ) {
          const sk = attrScan.s[k];
          if (sk === "\n") {
            cssStrQ = null;
            attrBr = 0;
            attrPar = 0;
            k++;
            continue;
          }
          if (cssStrQ) {
            if (sk === "\\" && k + 1 < endQ) {
              k += quotedEscLen(attrScan.s, k, endQ);
              continue;
            }
            if (sk === cssStrQ) cssStrQ = null;
            k++;
            continue;
          }
          if (sk === '"' || sk === "'") {
            if (attrBr > 0 || attrPar > 0) cssStrQ = sk;
            k++;
            continue;
          }
          if (sk === "[") {
            attrBr++;
            k++;
            continue;
          }
          if (sk === "]") {
            attrBr = Math.max(0, attrBr - 1);
            k++;
            continue;
          }
          if (sk === "(") {
            attrPar++;
            k++;
            continue;
          }
          if (sk === ")") {
            attrPar = Math.max(0, attrPar - 1);
            k++;
            continue;
          }
          if (sk === "{") {
            if (attrBr > 0 || attrPar > 0) {
              const braceEnd = findBalancedDelimEnd(k, "{", "}");
              if (braceEnd !== -1 && braceEnd < endQ) {
                for (let m = k; m <= braceEnd; m++) {
                  if (maskedAttrChars[m - (i + 1)] !== "\n") maskedAttrChars[m - (i + 1)] = "_";
                }
                k = braceEnd + 1;
                continue;
              }
            } else {
              const braceEnd = findBalancedDelimEnd(k, "{", "}");
              if (braceEnd !== -1 && braceEnd < endQ) {
                if (k > segStart) segs.push({ kind: "static", start: segStart, end: k });
                segs.push({ kind: "expr", start: k + 1, end: braceEnd });
                k = braceEnd + 1;
                segStart = k;
                continue;
              }
            }
          }
          k++;
        }
        if (segStart < endQ) segs.push({ kind: "static", start: segStart, end: endQ });
        const maskedAttrContent = maskedAttrChars.join("");
        const hasBalancedExpr = segs.some((seg) => seg.kind === "expr");
        if (!hasBalancedExpr) {
          emitEntryToOut(tag, {
            contentStart: i + 1,
            contentEnd: endQ,
            content: maskedAttrContent,
            quote: ch,
            siblingClasses: tagDirSibs,
          });
        } else {
          const staticSegs = segs
            .filter((seg) => seg.kind === "static")
            .map((seg) => ({ ...seg, content: maskedAttrContent.slice(seg.start - (i + 1), seg.end - (i + 1)) }));
          const allStatic = staticSegs.map((seg) => seg.content).join(" ").trim();
          const exprGroups = segs
            .filter((seg) => seg.kind === "expr")
            .map((seg) => {
              maskJsCommentsInSpan(seg.start, seg.end);
              return { ...seg, lits: collectExprLits(seg.start, seg.end) };
            });
          const allUncondExpr = exprGroups
            .flatMap((g) => g.lits.filter((x) => x.unconditional).map((x) => maskedLitText(x)))
            .join(" ")
            .trim();
          const allExprAltGroups = dedupeAltGroups(...exprGroups.map((g) => g.lits.altGroups));
          recordTagAttrAltGroups(tag, allExprAltGroups);
          for (const st of staticSegs) {
            if (!st.content.trim()) continue;
            const otherStatic = joinSibs(
              staticSegs.filter((x) => x !== st).map((x) => x.content).join(" "),
              allUncondExpr,
              tagDirSibs
            );
            emitEntryToOut(tag, {
              contentStart: st.start,
              contentEnd: st.end,
              content: st.content,
              quote: ch,
              siblingClasses: otherStatic,
              ...(allExprAltGroups.length > 0
                ? { siblingAltGroups: allExprAltGroups, attrAltGroups: allExprAltGroups }
                : {}),
            });
          }
          attrScan.activeTagForEmit = tag;
          for (const eg of exprGroups) {
            const otherExprUncond = exprGroups
              .filter((g) => g !== eg)
              .flatMap((g) => g.lits.filter((x) => x.unconditional).map((x) => maskedLitText(x)))
              .join(" ")
              .trim();
            const otherExprAltGroups = dedupeAltGroups(...exprGroups.filter((g) => g !== eg).map((g) => g.lits.altGroups));
            const combinedExtra = joinSibs(allStatic, otherExprUncond);
            emitExprLits(eg.lits, combinedExtra, otherExprAltGroups);
          }
          attrScan.activeTagForEmit = null;
        }
      } else {
        emitEntryToOut(tag, {
          contentStart: i + 1,
          contentEnd: endQ,
          content: attrContent,
          quote: ch,
          siblingClasses: tagDirSibs,
        });
      }
      cursor = endQ + 1;
      attrRanges.push({ start: i + 1, end: endQ, tag });
      continue;
    }
    if (ch !== "{") continue;
    const exprSpan = tag.exprSpans.find((ex) => ex.start === i);
    const closeBrace = exprSpan ? exprSpan.innerEnd : findBalancedDelimEnd(i, "{", "}");
    if (closeBrace === -1 || closeBrace >= outerLimit) continue;
    attrScan.activeTagForEmit = tag;
    pushExprRange(i + 1, closeBrace);
    attrScan.activeTagForEmit = null;
    attrRanges.push({ start: i + 1, end: closeBrace, tag });
  }
  for (const [tagObj, tagEntries] of entriesByTag.entries()) {
    const attrGroups = new Map();
    for (const e of tagEntries) {
      const gid = e._attrGroup || 0;
      let g = attrGroups.get(gid);
      if (!g) {
        g = [];
        attrGroups.set(gid, g);
      }
      g.push(e);
    }
    if (attrGroups.size > 1) {
      const uncondByGroup = new Map();
      const tagAltsByGroup = attrTopAltGroupsByTag.get(tagObj);
      for (const [gid, g] of attrGroups.entries()) {
        uncondByGroup.set(
          gid,
          g.filter((e) => e.unconditional !== false).map((e) => maskedLitText(e)).filter(Boolean).join(" ")
        );
      }
      for (const [gid, g] of attrGroups.entries()) {
        const otherAttrUncond = [...uncondByGroup.entries()]
          .filter(([ogid, txt]) => ogid !== gid && txt)
          .map(([, txt]) => txt)
          .join(" ");
        const otherAttrAltGroups = tagAltsByGroup
          ? dedupeAltGroups(...[...tagAltsByGroup.entries()].filter(([ogid]) => ogid !== gid).map(([, grps]) => grps))
          : [];
        if (!otherAttrUncond && otherAttrAltGroups.length === 0) continue;
        for (const e of g) {
          if (otherAttrUncond) e.siblingClasses = joinSibs(e.siblingClasses, otherAttrUncond);
          if (otherAttrAltGroups.length > 0) {
            e.siblingAltGroups = dedupeAltGroups(e.siblingAltGroups, otherAttrAltGroups);
            e.attrAltGroups = dedupeAltGroups(e.attrAltGroups, otherAttrAltGroups);
          }
        }
      }
    }
    for (const e of tagEntries) delete e._attrGroup;
  }
  scanClassHelperCalls(attrScan);
  return out;
}

export function extractTailwindClassSpans(src, options = {}) {
  return extractClassAttributes(src, { ...options, includeHelpers: true });
}

function findBalancedSvelteExprEnd(srcStr, openIdx, openCh, closeCh) {
  return findBalancedDelimEndSimple(srcStr, openIdx, openCh, closeCh, false);
}

export function isStaticallyFalsySvelteExpr(rawExpr, depth = 0) {
  if (depth > 48) return false;
  const stripOuter = (str) => {
    const raw = String(str || "").trim();
    let l = 0;
    let r = raw.length;
    while (l < r) {
      while (l < r && /\s/.test(raw[l])) l++;
      while (r > l && /\s/.test(raw[r - 1])) r--;
      if (l >= r) break;
      const cut = ciStripTrailingTsCastEnd(raw, l, r, (src0, oi, oc, cc) => findBalancedDelimEndSimple(src0, oi, oc, cc, false));
      if (cut !== r) {
        r = cut;
        continue;
      }
      if (raw[l] === "(" && findBalancedDelimEndSimple(raw, l, "(", ")", false) === r - 1) {
        l++;
        r--;
        continue;
      }
      break;
    }
    return raw.slice(l, r);
  };
  const e = stripOuter(rawExpr);
  if (!e) return false;
  if (/^(?:false|null|undefined|0|""|''|``|!true|!1|!\s*\[\s*\])$/.test(e)) return true;
  const topOrs = [];
  const topAnds = [];
  let q = null;
  let p = 0;
  let b = 0;
  let br = 0;
  let qPos = -1;
  let colPos = -1;
  let td = 0;
  let lastSig = "";
  let orStart = 0;
  let partStart = 0;
  for (let k = 0; k < e.length; k++) {
    const c = e[k];
    if (q) {
      if (c === "\\" && k + 1 < e.length) {
        k += quotedEscLen(e, k, e.length) - 1;
        continue;
      }
      if (q === "`" && c === "$" && e[k + 1] === "{") {
        const se = findBalancedDelimEndSimple(e, k + 1, "{", "}", false);
        if (se === -1) break;
        k = se;
        continue;
      }
      if (c === q || (q !== "`" && c === "\n")) {
        q = null;
        lastSig = c;
      }
      continue;
    }
    const reEnd = skipJsRegexInExpr(e, k, lastSig, 0);
    if (reEnd !== -1) {
      k = reEnd - 1;
      lastSig = "/";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") q = c;
    else if (c === "(") {
      p++;
      lastSig = c;
    } else if (c === ")") {
      p = Math.max(0, p - 1);
      lastSig = c;
    } else if (c === "[") {
      b++;
      lastSig = c;
    } else if (c === "]") {
      b = Math.max(0, b - 1);
      lastSig = c;
    } else if (c === "{") {
      br++;
      lastSig = c;
    } else if (c === "}") {
      br = Math.max(0, br - 1);
      lastSig = c;
    } else if (p === 0 && b === 0 && br === 0) {
      if (c === "?" && e[k + 1] !== "?" && e[k + 1] !== ".") {
        if (qPos === -1) qPos = k;
        td++;
      } else if (c === ":" && td > 0) {
        td--;
        if (td === 0) colPos = k;
      } else if (((c === "|" && e[k + 1] === "|") || (c === "?" && e[k + 1] === "?")) && td === 0) {
        topOrs.push(e.slice(orStart, k));
        orStart = k + 2;
        k++;
      } else if (c === "&" && e[k + 1] === "&" && td === 0) {
        topAnds.push(e.slice(partStart, k));
        partStart = k + 2;
        k++;
      }
      if (!/\s/.test(c)) lastSig = c;
    } else if (!/\s/.test(c)) lastSig = c;
  }
  if (qPos !== -1 && colPos !== -1) {
    return (
      isStaticallyFalsySvelteExpr(e.slice(qPos + 1, colPos), depth + 1) &&
      isStaticallyFalsySvelteExpr(e.slice(colPos + 1), depth + 1)
    );
  }
  if (topOrs.length > 0) {
    topOrs.push(e.slice(orStart));
    return topOrs.every((seg) => isStaticallyFalsySvelteExpr(seg, depth + 1));
  }
  if (topAnds.length > 0) {
    topAnds.push(e.slice(partStart));
    return topAnds.some((seg) => isStaticallyFalsySvelteExpr(seg, depth + 1));
  }
  return false;
}

function parseJsHexEscapeAt(str, idx) {
  if (idx < 0 || idx + 1 >= str.length || str[idx] !== "\\") return null;
  const kind = str[idx + 1];
  if (kind === "x") {
    const hex = str.slice(idx + 2, idx + 4);
    if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null;
    return { ch: String.fromCodePoint(Number.parseInt(hex, 16)), len: 4 };
  }
  if (kind === "u") {
    if (str[idx + 2] === "{") {
      const closeB = str.indexOf("}", idx + 3);
      if (closeB === -1 || closeB === idx + 3 || closeB - (idx + 3) > 6) return null;
      const hex = str.slice(idx + 3, closeB);
      if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
      const cp = Number.parseInt(hex, 16);
      if (cp > 0x10ffff) return null;
      return { ch: String.fromCodePoint(cp), len: closeB - idx + 1 };
    }
    const hex = str.slice(idx + 2, idx + 6);
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
    const hi = Number.parseInt(hex, 16);
    if (hi >= 0xd800 && hi <= 0xdbff && str[idx + 6] === "\\" && str[idx + 7] === "u") {
      const loHex = str.slice(idx + 8, idx + 12);
      if (/^[0-9a-fA-F]{4}$/.test(loHex)) {
        const lo = Number.parseInt(loHex, 16);
        if (lo >= 0xdc00 && lo <= 0xdfff) {
          const cp = 0x10000 + ((hi - 0xd800) << 10) + (lo - 0xdc00);
          return { ch: String.fromCodePoint(cp), len: 12 };
        }
      }
    }
    return { ch: String.fromCodePoint(hi), len: 6 };
  }
  return null;
}

function decodeJsLiteralEscapes(str) {
  const raw = String(str ?? "");
  if (!raw.includes("\\")) return raw;
  const SIMPLE_ESCS = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v" };
  let out = "";
  for (let i = 0; i < raw.length; ) {
    const ch = raw[i];
    if (ch === "\\" && i + 1 < raw.length) {
      const nxt = raw[i + 1];
      if (nxt === "\r") {
        i += raw[i + 2] === "\n" ? 3 : 2;
        continue;
      }
      if (nxt === "\n" || nxt === "\u2028" || nxt === "\u2029") {
        i += 2;
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(SIMPLE_ESCS, nxt)) {
        out += SIMPLE_ESCS[nxt];
        i += 2;
        continue;
      }
      if (nxt === "0" && (i + 2 >= raw.length || !/[0-9]/.test(raw[i + 2]))) {
        out += "\0";
        i += 2;
        continue;
      }
      if (nxt === "x") {
        const hex = raw.slice(i + 2, i + 4);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          out += String.fromCodePoint(Number.parseInt(hex, 16));
          i += 4;
          continue;
        }
      } else if (nxt === "u") {
        if (raw[i + 2] === "{") {
          const closeB = raw.indexOf("}", i + 3);
          if (closeB > i + 3) {
            const hex = raw.slice(i + 3, closeB);
            if (/^[0-9a-fA-F]+$/.test(hex)) {
              const cp = Number.parseInt(hex, 16);
              if (cp <= 0x10ffff) {
                out += String.fromCodePoint(cp);
                i = closeB + 1;
                continue;
              }
            }
          }
        } else {
          const hex = raw.slice(i + 2, i + 6);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            out += String.fromCharCode(Number.parseInt(hex, 16));
            i += 6;
            continue;
          }
        }
      }
      out += nxt;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function decodeJsTwEscapesWithMap(str) {
  const raw = String(str || "");
  if (!raw.includes("\\")) {
    return { text: raw, rawStarts: null, rawEnds: null };
  }
  let out = "";
  const rawStarts = [];
  const rawEnds = [];
  let deferredSp = 0;
  let deferredNl = 0;
  let inToken = false;
  const flushDeferred = (rawPos) => {
    while (deferredNl > 0) {
      out += "\n";
      rawStarts.push(rawPos);
      rawEnds.push(rawPos);
      deferredNl--;
    }
    while (deferredSp > 0) {
      out += " ";
      rawStarts.push(rawPos);
      rawEnds.push(rawPos);
      deferredSp--;
    }
  };
  for (let i = 0; i < raw.length; ) {
    const ch = raw[i];
    if (ch === "\\" && i + 1 < raw.length) {
      const nxt = raw[i + 1];
      if (nxt === "\n") {
        if (!inToken) {
          flushDeferred(i);
          out += " \n";
          rawStarts.push(i, i);
          rawEnds.push(i + 2, i + 2);
        } else {
          deferredSp += 1;
          deferredNl += 1;
        }
        i += 2;
        continue;
      }
      if (nxt === "\r" && i + 2 < raw.length && raw[i + 2] === "\n") {
        if (!inToken) {
          flushDeferred(i);
          out += "  \n";
          rawStarts.push(i, i, i);
          rawEnds.push(i + 3, i + 3, i + 3);
        } else {
          deferredSp += 2;
          deferredNl += 1;
        }
        i += 3;
        continue;
      }
      const hexEsc = parseJsHexEscapeAt(raw, i);
      if (hexEsc) {
        const isWs = /\s/.test(hexEsc.ch);
        if (isWs) {
          flushDeferred(i);
          inToken = false;
          for (let u = 0; u < hexEsc.len; u++) {
            out += " ";
            rawStarts.push(i);
            rawEnds.push(i + hexEsc.len);
          }
        } else {
          inToken = true;
          out += hexEsc.ch;
          for (let u = 0; u < hexEsc.ch.length; u++) {
            rawStarts.push(i);
            rawEnds.push(i + hexEsc.len);
          }
          deferredSp += hexEsc.len - hexEsc.ch.length;
        }
        i += hexEsc.len;
        continue;
      }
      if (/[nrtfv]/.test(nxt)) {
        flushDeferred(i);
        inToken = false;
        out += "  ";
        rawStarts.push(i, i);
        rawEnds.push(i + 2, i + 2);
        i += 2;
        continue;
      }
      inToken = true;
      out += nxt === "b" ? "\b" : nxt === "0" ? "\0" : nxt;
      rawStarts.push(i);
      rawEnds.push(i + 2);
      deferredSp += 1;
      i += 2;
      continue;
    }
    if (ch === "\n" || ch === " " || ch === "\t" || ch === "\r") {
      flushDeferred(i);
      inToken = false;
      out += ch;
      rawStarts.push(i);
      rawEnds.push(i + 1);
      i++;
      continue;
    }
    inToken = true;
    out += ch;
    rawStarts.push(i);
    rawEnds.push(i + 1);
    i++;
  }
  flushDeferred(raw.length);
  return { text: out, rawStarts, rawEnds };
}

function decodeJsTwEscapesPerLinePreservingLen(str) {
  return decodeJsTwEscapesWithMap(str).text;
}

export function maskTailwindQuotedContentPreservingLines(src, fillChar = "j", isJsString = false, options = {}) {
  const raw = String(src || "");
  if (!raw) return raw;
  const hasEsc = isJsString && raw.includes("\\");
  if (!hasEsc && (!raw.includes("[") || (!raw.includes("'") && !raw.includes('"') && !raw.includes("content-[")))) {
    return raw;
  }
  const qFill = String(fillChar || "j")[0] || "j";
  const preserveBracketQuotes = Boolean(options?.preserveBracketQuotes);
  const chars = raw.split("");
  const dec = [];
  let idx = 0;
  while (idx < raw.length) {
    const ch = raw[idx];
    if (isJsString && ch === "\\" && idx + 1 < raw.length) {
      if (raw[idx + 1] === "\n") {
        idx += 2;
        continue;
      }
      if (raw[idx + 1] === "\r" && idx + 2 < raw.length && raw[idx + 2] === "\n") {
        idx += 3;
        continue;
      }
      const hexEsc = parseJsHexEscapeAt(raw, idx);
      if (hexEsc) {
        const decodedCh = /\s/.test(hexEsc.ch) ? " " : hexEsc.ch;
        for (let u = 0; u < decodedCh.length; u++) {
          dec.push({ ch: decodedCh[u], rawStart: idx, rawEnd: idx + hexEsc.len });
        }
        idx += hexEsc.len;
        continue;
      }
      const nxt = raw[idx + 1];
      const decodedCh =
        nxt === "\\" || nxt === '"' || nxt === "'" || nxt === "`"
          ? nxt
          : /[nrtfv]/.test(nxt)
          ? " "
          : nxt === "b"
          ? "\b"
          : nxt === "0"
          ? "\0"
          : nxt;
      dec.push({ ch: decodedCh, rawStart: idx, rawEnd: idx + 2 });
      idx += 2;
      continue;
    }
    dec.push({ ch, rawStart: idx, rawEnd: idx + 1 });
    idx++;
  }
  const maskDecSpan = (ds, de, chFill) => {
    if (de <= ds) return;
    const r0 = dec[ds].rawStart;
    const r1 = dec[de - 1].rawEnd;
    for (let p = r0; p < r1 && p < chars.length; p++) {
      if (chars[p] !== "\n") chars[p] = chFill;
    }
  };
  let cssQ = null;
  let qStart = -1;
  let brDepth = 0;
  for (let di = 0; di < dec.length; di++) {
    const ch = dec[di].ch;
    if (cssQ) {
      if (ch === "\\" && di + 1 < dec.length) {
        di++;
        continue;
      }
      if (ch === cssQ) {
        if (preserveBracketQuotes) {
          for (let dk = qStart + 1; dk < di; dk++) {
            if (dec[dk].ch !== "\n" && /[\s;`]/.test(dec[dk].ch)) {
              maskDecSpan(dk, dk + 1, "\u001f");
            }
          }
        } else {
          maskDecSpan(qStart, di + 1, qFill);
        }
        cssQ = null;
        qStart = -1;
      } else if (ch === "\n") {
        maskDecSpan(qStart, di, qFill);
        cssQ = null;
        qStart = -1;
        brDepth = 0;
      }
      continue;
    }
    if (ch === "\n") {
      brDepth = 0;
    } else if (ch === "[") {
      brDepth++;
    } else if (ch === "]") {
      brDepth = Math.max(0, brDepth - 1);
    } else if (brDepth > 0 && (ch === '"' || ch === "'")) {
      cssQ = ch;
      qStart = di;
    }
  }
  if (cssQ && qStart !== -1) maskDecSpan(qStart, dec.length, qFill);

  const decStr = dec.map((d) => d.ch).join("");
  const contentRe = /(?<![a-zA-Z0-9_-])!?content-\[/g;
  let searchPos = 0;
  let cm;
  while ((cm = contentRe.exec(decStr)) !== null) {
    if (cm.index < searchPos) continue;
    const openB = cm.index + cm[0].length - 1;
    let brDepth = 1;
    let cq = null;
    let dj = openB + 1;
    while (dj < dec.length && brDepth > 0) {
      const dch = dec[dj].ch;
      if (cq) {
        if (dch === "\\" && dj + 1 < dec.length) {
          dj += 2;
          continue;
        }
        if (dch === cq || dch === "\n") cq = null;
        dj++;
        continue;
      }
      if (dch === '"' || dch === "'") {
        cq = dch;
        dj++;
        continue;
      }
      if (dch === "[") brDepth++;
      else if (dch === "]") brDepth--;
      dj++;
    }
    if (brDepth === 0) {
      maskDecSpan(cm.index, dj, " ");
      searchPos = dj;
      contentRe.lastIndex = dj;
    }
  }
  return chars.join("");
}

export function maskAtApplyQuotedStringsPreservingLines(src, fillChar = "j", options = {}) {
  const s = String(src || "");
  if (!s) return s;
  const qFill = String(fillChar || "j")[0] || "j";
  const preserveBracketQuotes = Boolean(options?.preserveBracketQuotes);
  const chars = s.split("");
  const fillRawSpan = (start, end, chFill) => {
    for (let p = start; p < end && p < chars.length; p++) {
      if (chars[p] !== "\n") chars[p] = chFill;
    }
  };
  let brDepth = 0;
  let cssQ = null;
  let qStart = -1;
  let qInBracket = false;
  let qPreSpace = -1;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (cssQ) {
      if (ch === "\\" && i + 1 < s.length) {
        i++;
        continue;
      }
      if (ch === cssQ) {
        if (preserveBracketQuotes && qInBracket) {
          if (qPreSpace !== -1 && chars[qPreSpace] !== "\n") chars[qPreSpace] = "\u001f";
          for (let k = qStart + 1; k < i; k++) {
            if (chars[k] !== "\n" && /[\s;`]/.test(chars[k])) chars[k] = "\u001f";
          }
        } else {
          if (qPreSpace !== -1 && chars[qPreSpace] !== "\n") chars[qPreSpace] = qFill;
          fillRawSpan(qStart, i + 1, qFill);
        }
        cssQ = null;
        qStart = -1;
        qInBracket = false;
        qPreSpace = -1;
      } else if (ch === "\n") {
        if (qPreSpace !== -1 && chars[qPreSpace] !== "\n") chars[qPreSpace] = qFill;
        fillRawSpan(qStart, i, qFill);
        cssQ = null;
        qStart = -1;
        qInBracket = false;
        qPreSpace = -1;
        brDepth = 0;
      }
      continue;
    }
    if (ch === "\n") {
      brDepth = 0;
    } else if (ch === "[") {
      brDepth++;
    } else if (ch === "]") {
      brDepth = Math.max(0, brDepth - 1);
    } else if (ch === '"' || ch === "'") {
      qInBracket = brDepth > 0;
      qPreSpace = qInBracket && i > 0 && s[i - 1] === " " && (i === 1 || !/\s/.test(s[i - 2])) ? i - 1 : -1;
      qStart = i;
      cssQ = ch;
    }
  }
  if (cssQ && qStart !== -1) {
    if (qPreSpace !== -1 && chars[qPreSpace] !== "\n") chars[qPreSpace] = qFill;
    fillRawSpan(qStart, s.length, qFill);
  }
  return chars.join("");
}

export function buildTailwindScanSurfaceWithMapPreservingLines(surface, isStyle = false, markupOpts = null, styleTagRanges = [], extraOpts = null) {
  const s = String(surface || "");
  const extractApplyOnlyPreservingLines = (cssStr) => {
    if (!cssStr.includes("@apply")) return cssStr.replace(/[^\n]/g, " ");
    const masked = maskAtApplyQuotedStringsPreservingLines(stripRawCssCommentsPreservingLines(cssStr), "j");
    const applyOut = masked.split("").map((c) => (c === "\n" ? "\n" : " "));
    for (const st of extractAtApplyStatements(masked)) {
      for (let k = st.start; k < st.bodyEnd && k < applyOut.length; k++) {
        if (applyOut[k] !== "\n") applyOut[k] = masked[k];
      }
    }
    return applyOut.join("");
  };
  const maskTemplateInterpPreservingLines = (tplStr) => {
    const ts = String(tplStr || "");
    if (!ts.includes("${")) return ts;
    const chars = ts.split("");
    let cssQ = null;
    let brDepth = 0;
    for (let i = 0; i < ts.length; i++) {
      const ch = ts[i];
      if (ch === "\\") {
        let runEnd = i;
        while (runEnd < ts.length && ts[runEnd] === "\\") runEnd++;
        const bs = runEnd - i;
        const nextCh = runEnd < ts.length ? ts[runEnd] : "";
        if ((nextCh === '"' || nextCh === "'") && (bs % 4 === 1 || bs % 4 === 2)) {
          if (cssQ === nextCh) cssQ = null;
          else if (!cssQ) cssQ = nextCh;
          i = runEnd;
          continue;
        }
        if (bs % 2 === 1 && runEnd < ts.length) {
          i = runEnd;
          continue;
        }
        i = runEnd - 1;
        continue;
      }
      if (ch === "$" && ts[i + 1] === "{") {
        const endE = findBalancedDelimEndSimple(ts, i + 1, "{", "}", true);
        if (endE !== -1) {
          const fill = cssQ || brDepth > 0 ? "_" : " ";
          for (let k = i; k <= endE; k++) {
            if (chars[k] !== "\n") chars[k] = fill;
          }
          if (ch === "\n") brDepth = 0;
          i = endE;
          continue;
        }
      }
      if (cssQ) {
        if (ch === cssQ || ch === "\n") {
          cssQ = null;
          if (ch === "\n") brDepth = 0;
        }
        continue;
      }
      if (ch === "\n") brDepth = 0;
      else if (ch === "[") brDepth++;
      else if (ch === "]") brDepth = Math.max(0, brDepth - 1);
      else if (ch === '"' || ch === "'") cssQ = ch;
    }
    return chars.join("");
  };
  let twSurface;
  let twRawStarts = null;
  let twRawEnds = null;
  const ensureTwMap = () => {
    if (!twRawStarts) {
      twRawStarts = new Array(s.length).fill(null);
      twRawEnds = new Array(s.length).fill(null);
    }
  };
  if (isStyle) {
    twSurface = extractApplyOnlyPreservingLines(s);
  } else {
    const opts = markupOpts || {};
    const ctx = extraOpts?.markupCtx || scanMarkupContexts(s, opts);
    const twSpans =
      Array.isArray(extraOpts?.tailwindSpans)
        ? extraOpts.tailwindSpans
        : extractTailwindClassSpans(s, { ...opts, markupCtx: ctx, includeAllCvaArgs: true });
    const svelteDirs = opts.isMarkupSfc && opts.braceExprs ? extractSvelteClassDirectives(s, ctx) : [];
    if ((!styleTagRanges || styleTagRanges.length === 0) && twSpans.length === 0 && svelteDirs.length === 0) {
      return { text: "", rawStarts: null, rawEnds: null };
    }
    const chars = s.split("").map((c) => (c === "\n" ? "\n" : " "));
    const copySlice = (start, end, overrideText = null, allowNlMove = false, segRawStarts = null, segRawEnds = null) => {
      const txt = overrideText !== null ? overrideText : s.slice(start, end);
      const recordMap = (k) => {
        if (segRawStarts && segRawEnds && segRawStarts[k] != null) {
          ensureTwMap();
          twRawStarts[start + k] = start + segRawStarts[k];
          twRawEnds[start + k] = start + segRawEnds[k];
        }
      };
      if (allowNlMove && txt.length === end - start) {
        let origNl = 0;
        let nextNl = 0;
        for (let k = 0; k < txt.length && start + k < chars.length; k++) {
          if (chars[start + k] === "\n") origNl++;
          if (txt[k] === "\n") nextNl++;
        }
        if (origNl === nextNl) {
          for (let k = 0; k < txt.length && start + k < chars.length; k++) {
            if (txt[k] !== " " || chars[start + k] === "\n") {
              chars[start + k] = txt[k];
              recordMap(k);
            }
          }
          return;
        }
      }
      for (let k = 0; k < txt.length && start + k < chars.length; k++) {
        if (chars[start + k] !== "\n" && txt[k] !== " ") {
          chars[start + k] = txt[k];
          recordMap(k);
        }
      }
    };
    for (const rangeEntry of styleTagRanges || []) {
      const [s0, e0, isJsxStyle, isJsEscapedCss, isTemplateCss] = rangeEntry;
      let rawSeg = s.slice(s0, e0);
      let segRawStarts = null;
      let segRawEnds = null;
      if (isJsxStyle) {
        const res = cleanStyleBlockTextWithMapPreservingLines(rawSeg, true);
        rawSeg = res.text;
        segRawStarts = res.rawStarts;
        segRawEnds = res.rawEnds;
      } else if (isJsEscapedCss) {
        const seg = isTemplateCss
          ? maskTemplateInterpPreservingLines(
              stripCssCommentsInTemplatePreservingLines(rawSeg, opts?.filePath ? !/\.m?ts$/i.test(opts.filePath) : true)
            )
          : rawSeg;
        const res = normalizeJsCssQuoteEscapesWithMap(seg);
        rawSeg = res.text;
        segRawStarts = res.rawStarts;
        segRawEnds = res.rawEnds;
      }
      copySlice(s0, e0, extractApplyOnlyPreservingLines(rawSeg), false, segRawStarts, segRawEnds);
    }
    for (const sp of twSpans) {
      if (sp.contentStart >= 0 && sp.contentEnd > sp.contentStart) {
        const baseTxt =
          typeof sp.content === "string" && sp.content.length === sp.contentEnd - sp.contentStart
            ? sp.content
            : s.slice(sp.contentStart, sp.contentEnd);
        const maskedRaw = maskTailwindQuotedContentPreservingLines(baseTxt, "j", Boolean(sp.isJsString));
        if (sp.isJsString) {
          const decRes = decodeJsTwEscapesWithMap(maskedRaw);
          copySlice(sp.contentStart, sp.contentEnd, decRes.text, true, decRes.rawStarts, decRes.rawEnds);
        } else {
          copySlice(sp.contentStart, sp.contentEnd, maskedRaw, false);
        }
      }
    }
    for (const dir of svelteDirs) {
      if (isStaticallyFalsySvelteExpr(dir.rhs)) continue;
      if (dir.clsStart >= 0 && dir.cls) {
        copySlice(dir.clsStart, dir.clsStart + dir.cls.length);
      }
    }
    twSurface = chars.join("");
  }
  return {
    text: maskTailwindQuotedContentPreservingLines(twSurface, "j", false),
    rawStarts: twRawStarts,
    rawEnds: twRawEnds,
  };
}

export function buildTailwindScanSurfacePreservingLines(surface, isStyle = false, markupOpts = null, styleTagRanges = []) {
  return buildTailwindScanSurfaceWithMapPreservingLines(surface, isStyle, markupOpts, styleTagRanges).text;
}

export function buildDynColorRawSource(maskedSurface, commentCleanSrc, isStyle, markupCtx = null, markupOpts = null) {
  if (isStyle || !commentCleanSrc || commentCleanSrc.length !== maskedSurface.length) return maskedSurface;
  const ctx = markupCtx || scanMarkupContexts(commentCleanSrc, markupOpts || {});
  const jsxStyleBlks = extractRealStyleBlocks(commentCleanSrc, ctx, markupOpts || {}).filter((b) => b.isJsxStyle);
  if (jsxStyleBlks.length === 0) return maskedSurface;
  const chars = maskedSurface.split("");
  for (const blk of jsxStyleBlks) {
    const keepTplCss = transformStyleJsxCssSpansPreservingJs(
      commentCleanSrc.slice(blk.bodyStart, blk.bodyEnd),
      (s) => s
    );
    for (let k = 0; k < keepTplCss.length && blk.bodyStart + k < blk.bodyEnd; k++) {
      if (chars[blk.bodyStart + k] === " " && keepTplCss[k] !== " ") {
        chars[blk.bodyStart + k] = keepTplCss[k];
      }
    }
  }
  return chars.join("");
}

function parseStaticJsColorBranchLiteral(branchText) {
  const t = String(branchText || "").trim();
  if (!t) return null;
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    const q = t[0];
    let inner = "";
    for (let i = 1; i < t.length - 1; i++) {
      if (t[i] === "\\" && i + 1 < t.length - 1) {
        const nc = t[i + 1];
        inner += nc === "\n" ? "\n" : nc === "n" ? " " : nc === "r" ? "" : nc === "t" ? "\t" : nc;
        i++;
        continue;
      }
      if (t[i] === q) return null;
      inner += t[i];
    }
    return inner;
  }
  if (t.startsWith("`") && t.endsWith("`")) {
    let hasInterp = false;
    for (let i = 1; i < t.length - 1; i++) {
      if (t[i] === "\\" && i + 1 < t.length - 1) { i++; continue; }
      if (t[i] === "$" && t[i + 1] === "{") { hasInterp = true; break; }
    }
    if (!hasInterp) return t.slice(1, -1);
  }
  return null;
}

function extractJsValueBranches(expr, allowJsx = false) {
  const unwrap = (rawStr) => {
    let cur = stripCommentsPreservingLines(String(rawStr || ""), { allowJsx }).trim();
    while (cur.startsWith("(")) {
      const endP = findBalancedDelimEndSimple(cur, 0, "(", ")", allowJsx);
      if (endP === cur.length - 1) {
        cur = cur.slice(1, -1).trim();
        continue;
      }
      break;
    }
    return cur;
  };
  const collect = (rawStr, out) => {
    const cur = unwrap(rawStr);
    if (!cur) return;
    let p = 0;
    let b = 0;
    let c = 0;
    let q = null;
    let lastSig = "";
    let ternDepth = 0;
    let firstQ = -1;
    let matchColon = -1;
    let lastOr = -1;
    let lastAnd = -1;
    let i = 0;
    while (i < cur.length) {
      const ch = cur[i];
      if (q) {
        if (ch === "\\" && i + 1 < cur.length) { i += 2; continue; }
        if (q === "`" && ch === "$" && cur[i + 1] === "{") {
          const be = findBalancedDelimEndSimple(cur, i + 1, "{", "}", allowJsx);
          if (be !== -1) { i = be + 1; continue; }
        }
        if (ch === q || (q !== "`" && ch === "\n")) {
          q = null;
          lastSig = ch;
        }
        i++;
        continue;
      }
      const reEnd = skipJsRegexInExpr(cur, i, lastSig, 0, true, allowJsx);
      if (reEnd !== -1) {
        lastSig = "/";
        i = reEnd;
        continue;
      }
      if (allowJsx) {
        const jsxEnd = skipJsxElementIfAllowed(cur, i, cur.length, lastSig, 0);
        if (jsxEnd !== -1) {
          lastSig = ">";
          i = jsxEnd;
          continue;
        }
      }
      if (ch === '"' || ch === "'" || ch === "`") { q = ch; i++; continue; }
      if (ch === "(") { p++; lastSig = "("; i++; continue; }
      if (ch === ")") { p = Math.max(0, p - 1); lastSig = ")"; i++; continue; }
      if (ch === "[") { b++; lastSig = "["; i++; continue; }
      if (ch === "]") { b = Math.max(0, b - 1); lastSig = "]"; i++; continue; }
      if (ch === "{") { c++; lastSig = "{"; i++; continue; }
      if (ch === "}") { c = Math.max(0, c - 1); lastSig = "}"; i++; continue; }
      if (p === 0 && b === 0 && c === 0) {
        if (ch === "?" && cur[i + 1] === "?" && cur[i + 2] !== "=") {
          if (ternDepth === 0) lastOr = i;
          lastSig = "?";
          i += 2;
          continue;
        }
        if (ch === "?" && cur[i + 1] === ".") {
          i += 2;
          continue;
        }
        if (ch === "?") {
          if (firstQ === -1) firstQ = i;
          ternDepth++;
          lastSig = "?";
          i++;
          continue;
        }
        if (ch === ":" && ternDepth > 0) {
          if (ternDepth === 1 && matchColon === -1) matchColon = i;
          ternDepth--;
          lastSig = ":";
          i++;
          continue;
        }
        if (ternDepth === 0) {
          if (ch === "|" && cur[i + 1] === "|" && cur[i + 2] !== "=") {
            lastOr = i;
            lastSig = "|";
            i += 2;
            continue;
          }
          if (ch === "&" && cur[i + 1] === "&" && cur[i + 2] !== "=") {
            lastAnd = i;
            lastSig = "&";
            i += 2;
            continue;
          }
        }
      }
      if (!/\s/.test(ch)) lastSig = ch;
      i++;
    }
    if (firstQ !== -1 && matchColon !== -1) {
      collect(cur.slice(firstQ + 1, matchColon), out);
      collect(cur.slice(matchColon + 1), out);
      return;
    }
    if (lastOr !== -1) {
      collect(cur.slice(0, lastOr), out);
      collect(cur.slice(lastOr + 2), out);
      return;
    }
    if (lastAnd !== -1) {
      collect(cur.slice(lastAnd + 2), out);
      return;
    }
    out.push(cur);
  };
  const out = [];
  collect(expr, out);
  return out;
}

function isStaticColorBranchPureTokenized(unq) {
  const txt = String(unq || "").trim();
  if (!isTokenizedColorFn(txt)) return false;
  if (/\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|light-dark)\s*\(/i.test(txt)) return true;
  const noVars = txt.replace(/\bvar\s*\([^()]*\)/gi, " ");
  return !/\d/.test(noVars);
}

function pickWorstCaseColorExprValue(innerExpr, allowJsx = false) {
  const trimmed = String(innerExpr || "").trim();
  if (!trimmed) return "";
  const branches = extractJsValueBranches(trimmed, allowJsx);
  const untokenizedStatic = [];
  const tokenizedStatic = [];
  for (const br of branches) {
    const litStr = parseStaticJsColorBranchLiteral(br);
    if (litStr !== null) {
      if (isStaticColorBranchPureTokenized(litStr)) {
        tokenizedStatic.push(litStr);
      } else if (litStr.trim()) {
        untokenizedStatic.push(litStr);
      }
      continue;
    }
    if (/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)%?$/.test(br)) {
      untokenizedStatic.push(br);
    }
  }
  if (untokenizedStatic.length > 0) {
    const preferred =
      untokenizedStatic.find(
        (u) =>
          /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-fA-F_-])/.test(u) ||
          /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|light-dark)\s*\(/i.test(u) ||
          /^\d+(?:\.\d+)?%?(?:(?:\s*,\s*|\s+)\d+(?:\.\d+)?%?){1,3}/.test(u.trim())
      ) || untokenizedStatic[0];
    return ` ${preferred} `;
  }
  if (tokenizedStatic.length > 0) {
    return ` ${tokenizedStatic[0]} `;
  }
  return " var(--_) ";
}

export function isDynamicColorFnMatchTokenized(m, rawSource, options = {}) {
  if (!m || typeof m.text !== "string") return { tokenized: false, displayText: "" };
  if (options.isStyle || !rawSource || m.index < 0 || m.index + m.text.length > rawSource.length) {
    return { tokenized: isTokenizedColorFn(m.text), displayText: m.text };
  }
  const rawSlice = rawSource.slice(m.index, m.index + m.text.length);
  if (rawSlice === m.text) return { tokenized: isTokenizedColorFn(m.text), displayText: m.text };
  const allowJsx = Boolean(options.allowJsx);
  const isSvelte = Boolean(options.isSvelte);
  let hydrated = "";
  let display = "";
  let i = 0;
  while (i < rawSlice.length) {
    const ch = rawSlice[i];
    const isTplExpr = ch === "$" && rawSlice[i + 1] === "{";
    const isSvelteExpr = isSvelte && ch === "{";
    if (isTplExpr || isSvelteExpr) {
      const openBrace = isTplExpr ? i + 1 : i;
      const closeBrace = findBalancedDelimEndSimple(rawSlice, openBrace, "{", "}", allowJsx);
      if (closeBrace > openBrace) {
        const maskedSlot = m.text.slice(i, closeBrace + 1);
        const rawExpr = rawSlice.slice(i, closeBrace + 1);
        const innerExpr = rawSlice.slice(openBrace + 1, closeBrace).trim();
        hydrated += innerExpr ? pickWorstCaseColorExprValue(innerExpr, allowJsx) : maskedSlot;
        display += rawExpr;
        i = closeBrace + 1;
        continue;
      }
    }
    if ((ch === '"' || ch === "'") && !/\S/.test(m.text[i])) {
      let pd = 0;
      let bd = 0;
      let cd = 0;
      let innerQ = null;
      let reopenIdx = -1;
      let k = i + 1;
      while (k < rawSlice.length) {
        const rc = rawSlice[k];
        if (innerQ) {
          if (rc === "\\" && k + 1 < rawSlice.length) {
            k += k + 2 < rawSlice.length && rawSlice[k + 1] === "\r" && rawSlice[k + 2] === "\n" ? 3 : 2;
            continue;
          }
          if (rc === innerQ || (innerQ !== "`" && rc === "\n")) innerQ = null;
          k++;
          continue;
        }
        if (rc === "/" && rawSlice[k + 1] === "*") {
          const ce = rawSlice.indexOf("*/", k + 2);
          if (ce === -1) break;
          k = ce + 2;
          continue;
        }
        if (rc === "/" && rawSlice[k + 1] === "/") {
          const nl = rawSlice.indexOf("\n", k + 2);
          if (nl === -1) break;
          k = nl + 1;
          continue;
        }
        if (pd === 0 && bd === 0 && cd === 0 && (rc === '"' || rc === "'" || rc === "`")) {
          reopenIdx = k;
          break;
        }
        if (rc === '"' || rc === "'" || rc === "`") {
          innerQ = rc;
        } else if (rc === "(") {
          pd++;
        } else if (rc === ")") {
          if (pd === 0) break;
          pd--;
        } else if (rc === "[") {
          bd++;
        } else if (rc === "]") {
          if (bd === 0) break;
          bd--;
        } else if (rc === "{") {
          cd++;
        } else if (rc === "}") {
          if (cd === 0) break;
          cd--;
        }
        k++;
      }
      if (reopenIdx > i) {
        const between = rawSlice.slice(i + 1, reopenIdx).trim();
        const pm = /^\+(?!\+)([\s\S]+?)(?<!\+)\+$/.exec(between);
        if (pm) {
          const exprBody = pm[1].trim();
          hydrated += exprBody ? pickWorstCaseColorExprValue(exprBody, allowJsx) : m.text.slice(i, reopenIdx + 1);
          display += rawSlice.slice(i, reopenIdx + 1);
          i = reopenIdx + 1;
          continue;
        }
      }
    }
    hydrated += m.text[i];
    display += m.text[i];
    i++;
  }
  return { tokenized: isTokenizedColorFn(hydrated), displayText: display };
}

function isBoxShadowLayerVisible(layer) {
  const tr = String(layer || "").trim();
  if (!tr || /^(?:none|0|initial|inherit|unset)$/i.test(tr) || STATIC_ZERO_CSS_LEN_SIGNED_RE.test(tr)) return false;
  if (hasZeroAlphaColor(tr)) return false;
  if (/\btransparent\b/i.test(stripCssParens(tr))) return false;
  const rawTokens = [];
  let cur = "";
  let pd = 0;
  for (let i = 0; i < tr.length; i++) {
    const ch = tr[i];
    if (ch === "(") {
      pd++;
      cur += ch;
    } else if (ch === ")") {
      pd = Math.max(0, pd - 1);
      cur += ch;
    } else if (/\s/.test(ch) && pd === 0) {
      if (cur) {
        rawTokens.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur) rawTokens.push(cur);
  const isExplicitColorTok = (t) =>
    /^#[0-9a-f]{3,8}$/i.test(t) ||
    /^currentcolor$/i.test(t) ||
    /^(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|light-dark)\s*\(/i.test(t);
  const layerHasExplicitColor = rawTokens.some(isExplicitColorTok);
  const nonColorTokens = rawTokens.filter((t) => {
    if (/^inset$/i.test(t)) return false;
    if (isExplicitColorTok(t)) return false;
    return true;
  });
  const otherVarCount = nonColorTokens.filter((t) => /^var\s*\(/i.test(t) && t !== "var(--_)").length;
  const isStaticZeroLen = (t) => STATIC_ZERO_CSS_LEN_SIGNED_RE.test(t);
  const isStaticNumLen = (t) => STATIC_NUM_CSS_LEN_SIGNED_RE.test(t);
  let maxZeroRun = 0;
  let curZeroRun = 0;
  let lenIdx = 0;
  let sawNonZeroLen = false;
  let sawDynamicLen = false;
  const applyShadowLenValue = (v) => {
    if (v === 0) {
      curZeroRun++;
      if (curZeroRun > maxZeroRun) maxZeroRun = curZeroRun;
      lenIdx++;
      return true;
    }
    if (lenIdx === 2 && v < 0) return false;
    if (lenIdx === 3 && v <= 0) {
      curZeroRun++;
      if (curZeroRun > maxZeroRun) maxZeroRun = curZeroRun;
      lenIdx++;
      return true;
    }
    curZeroRun = 0;
    sawNonZeroLen = true;
    lenIdx++;
    return true;
  };
  for (const t of nonColorTokens) {
    if (isStaticZeroLen(t)) {
      if (!applyShadowLenValue(0)) return false;
    } else if (isStaticNumLen(t)) {
      if (!applyShadowLenValue(Number.parseFloat(t))) return false;
    } else if (/^(?:calc|min|max|clamp)\s*\(/i.test(t)) {
      const ev = evalConstCssLengthExpr(t);
      if (ev) {
        if (!applyShadowLenValue(ev.v)) return false;
      } else {
        curZeroRun = 0;
        sawDynamicLen = true;
        lenIdx++;
      }
    } else if (t === "$_l") {
      if (curZeroRun < 4) sawDynamicLen = true;
      curZeroRun = 0;
      lenIdx++;
    } else if (t === "var(--_)" || t === "$_") {
      if (curZeroRun < 4 && (layerHasExplicitColor || otherVarCount > 0)) {
        sawDynamicLen = true;
      }
      curZeroRun = 0;
      lenIdx++;
    } else if (/^var\s*\(/i.test(t)) {
      if (curZeroRun < 4 && /--[a-z0-9_-]*(?:width|size|spread|blur|radius|offset)\b/i.test(t)) {
        sawDynamicLen = true;
      }
      curZeroRun = 0;
      lenIdx++;
    } else {
      curZeroRun = 0;
      lenIdx = 0;
    }
  }
  if (!sawNonZeroLen && !sawDynamicLen && maxZeroRun >= 1) return false;
  return true;
}

function twFocusVariantRank(fk) {
  if (fk === "focus-visible") return 2;
  if (fk === "focus" || fk === "focus-within" || fk === "has-focus") return 1;
  return 0;
}

function computeSelectorSpecificity(sel) {
  return memoSelectorCall(computeSelectorSpecificityUncached, sel);
}
function computeSelectorSpecificityUncached(sel) {
  const str = String(sel || "").trim();
  let a = 0;
  let b = 0;
  let c = 0;
  const maxSpecOf = (argStr) => {
    let best = [0, 0, 0];
    for (const part of splitTopLevelCommas(argStr)) {
      const sp = computeSelectorSpecificity(part);
      if (compareSpecificity(sp, best) > 0) best = sp;
    }
    return best;
  };
  let i = 0;
  while (i < str.length) {
    const ch = str[i];
    if (/[\s>+~*]/.test(ch) || ch === "&") {
      i++;
      continue;
    }
    if (ch === "[") {
      b++;
      i++;
      let q = null;
      while (i < str.length) {
        const bc = str[i];
        if (q) {
          if (bc === "\\" && i + 1 < str.length) i += 2;
          else {
            if (bc === q) q = null;
            i++;
          }
        } else if (bc === '"' || bc === "'") {
          q = bc;
          i++;
        } else if (bc === "]") {
          i++;
          break;
        } else {
          i++;
        }
      }
      continue;
    }
    if (ch === "#") {
      a++;
      i++;
      while (i < str.length) {
        if (str[i] === "\\" && i + 1 < str.length) { i += 2; continue; }
        if (!/[a-zA-Z0-9_-]/.test(str[i]) && str.charCodeAt(i) < 128) break;
        i++;
      }
      continue;
    }
    if (ch === ".") {
      b++;
      i++;
      while (i < str.length) {
        if (str[i] === "\\" && i + 1 < str.length) { i += 2; continue; }
        if (!/[a-zA-Z0-9_-]/.test(str[i]) && str.charCodeAt(i) < 128) break;
        i++;
      }
      continue;
    }
    if (ch === ":") {
      const isDouble = str[i + 1] === ":";
      i += isDouble ? 2 : 1;
      const nameStart = i;
      while (i < str.length && /[a-zA-Z0-9_-]/.test(str[i])) i++;
      const pname = str.slice(nameStart, i).toLowerCase();
      let arg = null;
      if (str[i] === "(") {
        let d = 1;
        let pq = null;
        const argStart = i + 1;
        i++;
        while (i < str.length && d > 0) {
          const pc = str[i];
          if (pq) {
            if (pc === "\\" && i + 1 < str.length) i += 2;
            else {
              if (pc === pq) pq = null;
              i++;
            }
          } else if (pc === '"' || pc === "'") {
            pq = pc;
            i++;
          } else if (pc === "(") {
            d++;
            i++;
          } else if (pc === ")") {
            d--;
            if (d === 0) break;
            i++;
          } else {
            i++;
          }
        }
        arg = str.slice(argStart, i);
        if (str[i] === ")") i++;
      }
      if (isDouble) {
        c++;
      } else if (pname === "where") {
        // :where(...) always has zero specificity
      } else if ((pname === "is" || pname === "not" || pname === "has") && arg !== null) {
        const best = maxSpecOf(arg);
        a += best[0];
        b += best[1];
        c += best[2];
      } else if ((pname === "nth-child" || pname === "nth-last-child") && arg !== null) {
        b++;
        const ofM = /\bof\s+([\s\S]+)$/i.exec(arg);
        if (ofM) {
          const best = maxSpecOf(ofM[1]);
          a += best[0];
          b += best[1];
          c += best[2];
        }
      } else {
        b++;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < str.length) {
      i += 2;
      continue;
    }
    if (/[a-zA-Z_-]/.test(ch)) {
      c++;
      while (i < str.length) {
        if (str[i] === "\\" && i + 1 < str.length) { i += 2; continue; }
        if (!/[a-zA-Z0-9_|-]/.test(str[i]) && str.charCodeAt(i) < 128) break;
        i++;
      }
      continue;
    }
    i++;
  }
  return [a, b, c];
}

function compareSpecificity(spA, spB) {
  for (let i = 0; i < 3; i++) {
    if ((spA[i] || 0) !== (spB[i] || 0)) return (spA[i] || 0) > (spB[i] || 0) ? 1 : -1;
  }
  return 0;
}

function makeBorderSideState() {
  return {
    style: { state: null, imp: false, offset: -1, candWinsImportant: false },
    width: { state: null, imp: false, offset: -1, candWinsImportant: false },
    color: { state: null, imp: false, offset: -1, candWinsImportant: false },
    styleInvNormalOff: -1,
    widthInvNormalOff: -1,
    colorInvNormalOff: -1,
  };
}

function expandBorderSideChars(side = "") {
  if (side === "x") return ["l", "r"];
  if (side === "y") return ["t", "b"];
  if (side === "s") return ["l"];
  if (side === "e") return ["r"];
  if (side === "t" || side === "r" || side === "b" || side === "l") return [side];
  return ["t", "r", "b", "l"];
}

function collectRingTupleState(initTuple = null) {
  return (
    initTuple || {
      width: { state: null, imp: false, offset: -1, candWinsImportant: false },
      color: { state: null, imp: false, offset: -1, candWinsImportant: false },
      widthInvNormalOff: -1,
      colorInvNormalOff: -1,
      saw: false,
    }
  );
}

function collectBorderTupleState(maskedBody, initTuple = null, baseOffset = 0, impFilter = "all", candMeta = null) {
  const borderTuple = initTuple || {
    style: { state: null, imp: false, offset: -1, candWinsImportant: false },
    width: { state: null, imp: false, offset: -1, candWinsImportant: false },
    color: { state: null, imp: false, offset: -1, candWinsImportant: false },
    styleInvNormalOff: -1,
    widthInvNormalOff: -1,
    colorInvNormalOff: -1,
    sides: {
      t: makeBorderSideState(),
      r: makeBorderSideState(),
      b: makeBorderSideState(),
      l: makeBorderSideState(),
    },
    sawBorder: false,
  };
  if (!borderTuple.sides) {
    borderTuple.sides = {
      t: makeBorderSideState(),
      r: makeBorderSideState(),
      b: makeBorderSideState(),
      l: makeBorderSideState(),
    };
  }
  const setTargetComp = (targetObj, comp, state, imp, off) => {
    if (!imp && state === "invisible") {
      targetObj[`${comp}InvNormalOff`] = Math.max(targetObj[`${comp}InvNormalOff`] ?? -1, off);
    }
    const cur = targetObj[comp];
    if (cur.state !== null && cur.imp && !imp) return;
    targetObj[comp] = {
      state,
      imp,
      offset: off,
      candWinsImportant: candMeta ? Boolean(candMeta.candWinsImportant) : Boolean(cur.candWinsImportant),
    };
  };
  const setBorderComp = (comp, state, imp, off, side = "") => {
    if (!side) setTargetComp(borderTuple, comp, state, imp, off);
    for (const sCh of expandBorderSideChars(side)) {
      setTargetComp(borderTuple.sides[sCh], comp, state, imp, off);
    }
  };
  const SIDE_WORD_MAP = BORDER_SIDE_WORD_MAP;
  for (const bm of String(maskedBody || "").matchAll(/(?<![a-zA-Z0-9_$@-])border(?:-(inline-start|inline-end|block-start|block-end|top|right|bottom|left|inline|block))?(?:-(style|width|color))?\s*:\s*((?:[^#;{}]|#\{[^{}]*\}|#(?!\{))+)/gi)) {
    const side = bm[1] ? SIDE_WORD_MAP[bm[1].toLowerCase()] || "" : "";
    const sub = bm[2] ? bm[2].toLowerCase() : "";
    const bProp = sub ? `border-${sub}` : "border";
    const bInfo = classifyBorderDecl(bProp, bm[3]);
    if (impFilter === "normal-only" && bInfo.isImportant) continue;
    if (impFilter === "important-only" && !bInfo.isImportant) continue;
    borderTuple.sawBorder = true;
    const off = baseOffset + bm.index;
    if (bProp === "border-style") setBorderComp("style", bInfo.state, bInfo.isImportant, off, side);
    else if (bProp === "border-width") setBorderComp("width", bInfo.state, bInfo.isImportant, off, side);
    else if (bProp === "border-color") setBorderComp("color", bInfo.state, bInfo.isImportant, off, side);
    else {
      const bSup = new Set(bInfo.suppressedProps);
      setBorderComp("style", bSup.has("style") ? "invisible" : "visible", bInfo.isImportant, off, side);
      setBorderComp("width", bSup.has("width") ? "invisible" : "visible", bInfo.isImportant, off, side);
      setBorderComp("color", bSup.has("color") ? "invisible" : "visible", bInfo.isImportant, off, side);
    }
  }
  return borderTuple;
}

function collectRuleBorderAndShadowFromRawBody(rawBody, options = {}) {
  const {
    borderTuple = collectBorderTupleState(""),
    ringTuple = collectRingTupleState(),
    insetRingTuple = collectRingTupleState(),
    baseOffset = 0,
    impFilter = "all",
    candWinsImportant = false,
    allowFocusVariants = false,
    treatFocusMatch = false,
    applyKillersOnly = false,
  } = options;
  const rawStr = String(rawBody || "");
  const masked = maskCssQuotedStringsPreservingLines(rawStr);
  const cssDeclOnly = maskAtApplyDeclsPreservingLines(masked);
  const setTargetComp = (targetObj, comp, state, imp, off, spec = 0) => {
    if (impFilter === "normal-only" && imp) return;
    if (impFilter === "important-only" && !imp) return;
    if (!imp && state === "invisible") {
      targetObj[`${comp}InvNormalOff`] = Math.max(targetObj[`${comp}InvNormalOff`] ?? -1, off);
      if (!Array.isArray(targetObj[`${comp}InvNormals`])) targetObj[`${comp}InvNormals`] = [];
      targetObj[`${comp}InvNormals`].push({ offset: off, spec });
    } else if (imp && state === "invisible") {
      if (!Array.isArray(targetObj[`${comp}InvImps`])) targetObj[`${comp}InvImps`] = [];
      targetObj[`${comp}InvImps`].push({ offset: off, spec });
    }
    const cur = targetObj[comp];
    if (cur.state !== null && cur.imp && !imp) return;
    targetObj[comp] = {
      state,
      imp,
      offset: off,
      spec,
      candWinsImportant: candWinsImportant || Boolean(cur.candWinsImportant),
    };
  };
  const setBorderComp = (comp, state, imp, off, side = "", spec = 0) => {
    if (!side) setTargetComp(borderTuple, comp, state, imp, off, spec);
    for (const sCh of expandBorderSideChars(side)) {
      setTargetComp(borderTuple.sides[sCh], comp, state, imp, off, spec);
    }
  };
  const setRingComp = (targetTuple, comp, state, imp, off, spec = 0) => {
    targetTuple.saw = true;
    setTargetComp(targetTuple, comp, state, imp, off, spec);
  };

  const SIDE_WORD_MAP = BORDER_SIDE_WORD_MAP;
  const events = [];
  const cssDeclSpec = treatFocusMatch ? 2 : 0;
  for (const bm of cssDeclOnly.matchAll(/(?<![a-zA-Z0-9_$@-])border(?:-(inline-start|inline-end|block-start|block-end|top|right|bottom|left|inline|block))?(?:-(style|width|color))?\s*:\s*((?:[^#;{}]|#\{[^{}]*\}|#(?!\{))+)/gi)) {
    const side = bm[1] ? SIDE_WORD_MAP[bm[1].toLowerCase()] || "" : "";
    const sub = bm[2] ? bm[2].toLowerCase() : "";
    const bProp = sub ? `border-${sub}` : "border";
    const bInfo = classifyBorderDecl(bProp, bm[3]);
    if (impFilter === "normal-only" && bInfo.isImportant) continue;
    if (impFilter === "important-only" && !bInfo.isImportant) continue;
    events.push({ kind: "css-border", offset: baseOffset + bm.index, side, bProp, bInfo, spec: cssDeclSpec });
  }
  for (const bm of cssDeclOnly.matchAll(/(?<![a-zA-Z0-9_$@-])box-shadow\s*:\s*((?:[^#;{}]|#\{[^{}]*\}|#(?!\{))+)/gi)) {
    const imp = /!\s*important\b/i.test(bm[1]);
    if (impFilter === "normal-only" && imp) continue;
    if (impFilter === "important-only" && !imp) continue;
    const cleanBox = bm[1].replace(/!\s*important\b/gi, "").trim();
    const vis = Boolean(
      cleanBox &&
        !/^(?:none|0|initial|inherit|unset)$/i.test(cleanBox) &&
        splitTopLevelCommas(cleanBox).some((layer) => isBoxShadowLayerVisible(layer))
    );
    events.push({ kind: "box", offset: baseOffset + bm.index, imp, vis, fromRingFamily: null, spec: cssDeclSpec });
  }

  for (const st of extractAtApplyStatements(rawStr)) {
    const appStart = st.bodyStart;
    const rawStmt = maskAtApplyQuotedStringsPreservingLines(st.body, "j", { preserveBracketQuotes: true });
    const stmtImp = /\s*!\s*important\s*$/i.test(rawStmt);
    const appNoImp = stmtImp ? rawStmt.replace(/\s*!\s*important\s*$/i, "") : rawStmt;
    for (const { tok: rawTok, index: tokIdx } of scanTwTokensWithOffsets(appNoImp)) {
      const info = splitTailwindVariants(rawTok);
      if (info.targetPrefixes.size > 0 || info.condPrefixes.size > 0) continue;
      if (info.focusKind !== null && (!allowFocusVariants || (info.focusKind !== "focus" && info.focusKind !== "focus-visible"))) {
        continue;
      }
      if (info.focusKind === null && treatFocusMatch === false && allowFocusVariants === false) {
        continue;
      }
      const rb = classifyTwRingOrBorder(rawTok);
      if (!rb) continue;
      const tokImp = stmtImp || /(?:^|:)!|!$/.test(rawTok);
      if (impFilter === "normal-only" && tokImp) continue;
      if (impFilter === "important-only" && !tokImp) continue;
      const off = baseOffset + appStart + tokIdx;
      const evSpec = treatFocusMatch ? 2 : twFocusVariantRank(info.focusKind);
      if (rb.family === "border") {
        const isKiller = rb.killsWidth || rb.killsStyle || rb.killsColor;
        const isSetter = rb.setsWidth || rb.setsStyle || rb.setsColor;
        if (isKiller || (!applyKillersOnly && isSetter)) {
          events.push({ kind: "tw-border", offset: off, imp: tokImp, rb, isKiller, spec: evSpec });
        }
      } else if (rb.family === "ring" || rb.family === "inset-ring") {
        const isKiller = rb.killsWidth || rb.killsStyle || rb.killsColor;
        const isSetter = rb.setsWidth || rb.setsColor;
        if (isKiller || (!applyKillersOnly && isSetter)) {
          events.push({ kind: "tw-ring", offset: off, imp: tokImp, rb, spec: evSpec });
        }
        if (rb.killsWidth || rb.killsStyle) {
          events.push({ kind: "box", offset: off, imp: tokImp, vis: false, fromRingFamily: rb.family, spec: evSpec });
        }
      } else if (rb.family === "shadow") {
        const isKiller = rb.killsWidth;
        const isSetter = rb.setsWidth && rb.setsStyle && rb.setsColor;
        if (isKiller) {
          events.push({ kind: "box", offset: off, imp: tokImp, vis: false, fromRingFamily: null, spec: evSpec });
        } else if (!applyKillersOnly && isSetter) {
          events.push({ kind: "box", offset: off, imp: tokImp, vis: true, fromRingFamily: null, spec: evSpec });
        }
      }
    }
  }

  events.sort((a, b) => a.offset - b.offset);
  const boxDecls = [];
  for (const ev of events) {
    if (ev.kind === "box") {
      boxDecls.push({ vis: ev.vis, imp: ev.imp, offset: ev.offset, spec: ev.spec ?? 0, candWinsImportant, fromRingFamily: ev.fromRingFamily || null });
      continue;
    }
    if (ev.kind === "css-border") {
      borderTuple.sawBorder = true;
      const { bProp, bInfo, offset, side, spec } = ev;
      if (bProp === "border-style") setBorderComp("style", bInfo.state, bInfo.isImportant, offset, side, spec);
      else if (bProp === "border-width") setBorderComp("width", bInfo.state, bInfo.isImportant, offset, side, spec);
      else if (bProp === "border-color") setBorderComp("color", bInfo.state, bInfo.isImportant, offset, side, spec);
      else {
        const bSup = new Set(bInfo.suppressedProps);
        setBorderComp("style", bSup.has("style") ? "invisible" : "visible", bInfo.isImportant, offset, side, spec);
        setBorderComp("width", bSup.has("width") ? "invisible" : "visible", bInfo.isImportant, offset, side, spec);
        setBorderComp("color", bSup.has("color") ? "invisible" : "visible", bInfo.isImportant, offset, side, spec);
      }
      continue;
    }
    if (ev.kind === "tw-border") {
      borderTuple.sawBorder = true;
      const { rb, imp, offset, spec } = ev;
      if (rb.killsStyle) setBorderComp("style", "invisible", imp, offset, rb.side, spec);
      else if (!applyKillersOnly && rb.setsStyle) setBorderComp("style", "visible", imp, offset, rb.side, spec);
      if (rb.killsWidth) setBorderComp("width", "invisible", imp, offset, rb.side, spec);
      else if (!applyKillersOnly && rb.setsWidth) setBorderComp("width", "visible", imp, offset, rb.side, spec);
      if (rb.killsColor) setBorderComp("color", "invisible", imp, offset, rb.side, spec);
      else if (!applyKillersOnly && rb.setsColor) setBorderComp("color", "visible", imp, offset, rb.side, spec);
      continue;
    }
    if (ev.kind === "tw-ring") {
      const { rb, imp, offset, spec } = ev;
      const tgt = rb.family === "inset-ring" ? insetRingTuple : ringTuple;
      if (rb.killsWidth || rb.killsStyle) setRingComp(tgt, "width", "invisible", imp, offset, spec);
      else if (!applyKillersOnly && rb.setsWidth) setRingComp(tgt, "width", "visible", imp, offset, spec);
      if (rb.killsColor) setRingComp(tgt, "color", "invisible", imp, offset, spec);
      else if (!applyKillersOnly && rb.setsColor) setRingComp(tgt, "color", "visible", imp, offset, spec);
    }
  }
  for (const comp of ["style", "width", "color"]) {
    const sideStates = ["t", "r", "b", "l"].map((sCh) => borderTuple.sides[sCh][comp]);
    if (sideStates.every((st) => st.state === "invisible")) {
      const allImp = sideStates.every((st) => st.imp);
      const maxOff = Math.max(...sideStates.map((st) => st.offset));
      const minSpec = Math.min(...sideStates.map((st) => st.spec ?? 0));
      setTargetComp(borderTuple, comp, "invisible", allImp, maxOff, minSpec);
    }
  }
  return { borderTuple, boxDecls, ringTuple, insetRingTuple };
}

export function hasVisibleFocusIndicator(body, selector = "", options = {}) {
  const rawBody = String(body || "");
  const maskedBody = maskCssQuotedStringsPreservingLines(rawBody);
  const cssDeclBody = maskAtApplyDeclsPreservingLines(maskedBody);
  const selBranches = splitTopLevelCommas(selector).filter(Boolean);
  const isFocusSelector =
    Boolean(options.treatAsFocusSelector) ||
    (selBranches.length > 0 &&
      selBranches.every((b) => {
        const sSubj = stripNotPseudo(extractSubjectSelector(b));
        return /(?<!\\)(?::focus(?:-visible|-within)?\b|:has\([^;]*:focus)/i.test(sSubj) || DATA_FOCUS_ATTR_RE.test(sSubj);
      }));
  const { borderTuple, boxDecls, ringTuple, insetRingTuple } = collectRuleBorderAndShadowFromRawBody(rawBody, {
    allowFocusVariants: true,
    treatFocusMatch: isFocusSelector,
    applyKillersOnly: true,
  });
  let winBox = null;
  for (const bd of boxDecls) {
    if (!winBox || bd.imp || !winBox.imp) {
      winBox = { imp: bd.imp, vis: bd.vis, offset: bd.offset };
    }
  }
  const pureBoxKillers = boxDecls.filter((bd) => !bd.fromRingFamily && !bd.vis);
  const pureBoxImpSup =
    options.pureBoxShadowImportantSuppressed !== undefined
      ? Boolean(options.pureBoxShadowImportantSuppressed)
      : Boolean(options.boxShadowImportantSuppressed);
  const pureBoxUnrecov =
    options.pureBoxShadowUnrecoverable !== undefined
      ? Boolean(options.pureBoxShadowUnrecoverable)
      : Boolean(options.boxShadowUnrecoverable);
  const pureBoxSrcSup =
    options.pureBoxShadowSuppressedBySrc !== undefined
      ? Boolean(options.pureBoxShadowSuppressedBySrc)
      : Boolean(options.boxShadowSuppressedBySrc);
  const extSideImp = options.borderSideImportantSuppressed || {};
  const extSideNorm = options.borderSideSuppressed || {};
  const extSideUnrec = options.borderSideUnrecoverable || {};
  const borderNeedsImp = Boolean(options.requireImportantOnly || (options.requireImportantOutlineOnly && options.borderSuppressedBySrc));
  const checkCssSideBorderVisible = (sCh) => {
    const sBt = borderTuple.sides?.[sCh] || borderTuple;
    if ((options.borderUnrecoverableProps || []).length > 0 || (extSideUnrec[sCh] || []).length > 0) return false;
    const effComp = (comp) => {
      const a = borderTuple[comp];
      const b = sBt[comp];
      if (!b || b.state === null) return a;
      if (!a || a.state === null) return b;
      if (a.imp && !b.imp) return a;
      if (b.imp && !a.imp) return b;
      return b.offset >= a.offset ? b : a;
    };
    const eComps = ["style", "width", "color"].map(effComp);
    if (eComps.some((c) => c.state === "invisible") || !eComps.some((c) => c.state === "visible")) return false;
    const reqNorm = new Set([...(options.borderSuppressedProps || []), ...(extSideNorm[sCh] || [])]);
    const reqImp = new Set([...(options.borderImportantSuppressedProps || []), ...(extSideImp[sCh] || [])]);
    for (const req of reqNorm) {
      if (effComp(req)?.state !== "visible") return false;
    }
    for (const req of reqImp) {
      const ec = effComp(req);
      if (ec?.state !== "visible" || !ec?.imp) return false;
    }
    if (borderNeedsImp && !eComps.some((c) => c.state === "visible" && c.imp)) return false;
    return true;
  };
  if (isFocusSelector) {
    if (winBox) {
      const boxNeedsImp = Boolean(options.requireImportantOnly || (options.requireImportantOutlineOnly && options.boxShadowSuppressedBySrc));
      const boxImpAllowed = !boxNeedsImp || winBox.imp;
      const notBlockedBySup = !options.boxShadowUnrecoverable && (!options.boxShadowImportantSuppressed || winBox.imp);
      if (winBox.vis && boxImpAllowed && notBlockedBySup) {
        return true;
      }
    }
    if (borderTuple.sawBorder) {
      const allSideVisible = ["style", "width", "color"].every((c) => borderTuple[c].state !== "invisible") &&
        ["style", "width", "color"].some((c) => borderTuple[c].state === "visible") &&
        !(options.borderUnrecoverableProps || []).length &&
        !(options.borderSuppressedProps || []).some((req) => borderTuple[req]?.state !== "visible") &&
        !(options.borderImportantSuppressedProps || []).some((req) => borderTuple[req]?.state !== "visible" || !borderTuple[req]?.imp) &&
        (!borderNeedsImp || ["style", "width", "color"].some((c) => borderTuple[c].state === "visible" && borderTuple[c].imp));
      if (allSideVisible || ["t", "r", "b", "l"].some(checkCssSideBorderVisible)) {
        return true;
      }
    }
  }
  const reqConds =
    options.requiredCondPrefixes instanceof Set
      ? options.requiredCondPrefixes
      : new Set(options.requiredCondPrefixes || []);
  const reqRemovalInfo = options.requiredRemovalTok ? splitTailwindVariants(options.requiredRemovalTok) : null;
  const reqHasFocusKind =
    reqRemovalInfo && (reqRemovalInfo.focusKind === "has-focus" || reqRemovalInfo.focusKind === "focus-within")
      ? reqRemovalInfo.focusKind
      : null;
  const condsCovered = (tokConds) => [...tokConds].every((c) => reqConds.has(c));
  const applyMaskedBody = maskAtApplyQuotedStringsPreservingLines(rawBody, "j", { preserveBracketQuotes: true });
  const applyStmts = extractAtApplyStatements(applyMaskedBody);
  const events = [];
  if (applyStmts.length > 0) {
    const nonOutlineEntries = [];
    const extBorderImpSet = new Set(options.borderImportantSuppressedProps || []);
    const extBorderNormSet = new Set(options.borderSuppressedProps || []);
    const borderUnrecoverable = (options.borderUnrecoverableProps || []).length > 0;
    const borderNeedsImpReq = Boolean(options.requireImportantOnly || (options.requireImportantOutlineOnly && options.borderSuppressedBySrc));
    for (const am of applyStmts) {
      const appStart = am.bodyStart;
      const rawStmt = applyMaskedBody.slice(appStart, am.bodyEnd);
      const stmtImp = /\s*!\s*important\s*$/i.test(rawStmt);
      const appNoImp = stmtImp ? rawStmt.replace(/\s*!\s*important\s*$/i, "") : rawStmt;
      for (const { tok: rawTok, index: tokIdx } of scanTwTokensWithOffsets(appNoImp)) {
        const info = splitTailwindVariants(rawTok);
        if (info.targetPrefixes.size > 0) continue;
        if (options.forWrapperChildFocus && (info.focusKind === "focus" || info.focusKind === "focus-visible")) continue;
        const util = getTwUtilityPart(rawTok).toLowerCase();
        if (/^(?:outline(?:-|$)|\[outline(?:-(?:style|width|color))?:)/i.test(util)) continue;
        const candOff = appStart + tokIdx;
        const isKiller = isInvisibleTwFocusUtility(rawTok);
        let tok = isFocusSelector && !info.focusKind ? `focus-visible:${rawTok}` : rawTok;
        if (stmtImp && !/(?:^|:)!|!$/.test(tok)) tok = `!${tok}`;
        const tokHasImp = /(?:^|:)!|!$/.test(tok);
        const rb = classifyTwRingOrBorder(rawTok);
        const isRingOrShadow = rb
          ? rb.family === "ring" || rb.family === "inset-ring" || rb.family === "shadow"
          : /^(?:(?:inset-)?ring|shadow)(?:-|$)/i.test(util);
        const isBorderUtil = rb ? rb.family === "border" : /^border(?:-|$)/i.test(util);
        const isRingFamily = rb ? rb.family === "ring" : /^ring(?:-|$)/i.test(util);
        const isInsetRingFamily = rb ? rb.family === "inset-ring" : /^inset-ring(?:-|$)/i.test(util);
        const isShadowFamily = rb ? rb.family === "shadow" : /^shadow(?:-|$)/i.test(util);
        const tokSpec = isFocusSelector && !info.focusKind ? 2 : twFocusVariantRank(info.focusKind);
        const tokNeedsImp =
          Boolean(options.requireImportantOnly) ||
          (Boolean(options.requireImportantOutlineOnly) &&
            (((isRingFamily && options.ringSuppressedBySrc) ||
              (isInsetRingFamily && options.insetRingSuppressedBySrc) ||
              (isRingOrShadow && pureBoxSrcSup)) ||
              (isBorderUtil && Boolean(options.borderSuppressedBySrc))));
        if (!isKiller && tokNeedsImp && !tokHasImp) continue;
        if (!isKiller && isRingOrShadow) {
          if (pureBoxUnrecov) continue;
          if (pureBoxImpSup && !tokHasImp) continue;
          if (pureBoxKillers.some((bd) => bd.imp && (!tokHasImp || bd.spec > tokSpec || (bd.spec === tokSpec && bd.offset > candOff)))) continue;
          if (!tokHasImp && pureBoxKillers.some((bd) => !bd.imp && (bd.spec > tokSpec || (bd.spec === tokSpec && bd.offset > candOff)))) continue;
          if (isRingFamily && rb) {
            if ((options.ringUnrecoverableProps || []).length > 0) continue;
            nonOutlineEntries.push({ tok, isBorderCand: false, isRingCand: true, appStart: candOff, stmtStart: appStart, tokHasImp, tokSpec, rb });
            continue;
          }
          if (isInsetRingFamily && rb) {
            if ((options.insetRingUnrecoverableProps || []).length > 0) continue;
            nonOutlineEntries.push({ tok, isBorderCand: false, isInsetRingCand: true, appStart: candOff, stmtStart: appStart, tokHasImp, tokSpec, rb });
            continue;
          }
          if (isShadowFamily && rb) {
            nonOutlineEntries.push({ tok, isBorderCand: false, isShadowCand: true, appStart: candOff, stmtStart: appStart, tokHasImp, tokSpec, rb });
            continue;
          }
        }
        const coversFocus =
          isKiller ||
          isFocusSelector ||
          (reqHasFocusKind === null && (info.focusKind === "focus" || info.focusKind === "focus-visible")) ||
          (reqHasFocusKind !== null &&
            ((info.focusKind === reqHasFocusKind &&
              (reqHasFocusKind !== "has-focus" || hasInnerCoversHasInner(info.hasInner, reqRemovalInfo?.hasInner))) ||
              (reqHasFocusKind === "has-focus" &&
                info.focusKind === "focus-within" &&
                isHasFocusDescendantOnly(reqRemovalInfo?.hasInner))));
        if (!coversFocus) continue;
        if (!isKiller && isBorderUtil && rb) {
          if (borderUnrecoverable) continue;
          nonOutlineEntries.push({ tok, isBorderCand: true, appStart: candOff, tokHasImp, tokSpec, rb });
        } else if (isKiller && isShadowFamily) {
          nonOutlineEntries.push({
            tok,
            isBorderCand: false,
            isShadowKiller: true,
            appStart: candOff,
            stmtStart: appStart,
            tokHasImp,
            tokSpec,
            hasCondPrefix: info.condPrefixes.size > 0,
          });
        } else {
          nonOutlineEntries.push({ tok, isBorderCand: false });
        }
      }
      for (const { tok, index: tokIdx } of scanTwTokensWithOffsets(appNoImp)) {
        const parts = splitTwTokenParts(tok);
        if (!parts.valid || !TW_OUTLINE_REM_CORE_RE.test(parts.core)) continue;
        if (!isTwOutlineRemoval(tok)) continue;
        const info = splitTailwindVariants(tok);
        if (condsCovered(info.condPrefixes) && info.targetPrefixes.size === 0 && (reqRemovalInfo?.relScope ? (!info.relScope || info.relScope === reqRemovalInfo.relScope) : !info.relScope) && (isFocusSelector || info.focusKind === null || info.focusKind === "focus" || info.focusKind === "focus-visible" || (reqHasFocusKind !== null && info.focusKind === reqHasFocusKind))) {
          events.push({
            offset: appStart + tokIdx,
            kind: "apply-outline",
            state: "invisible",
            isImportant: stmtImp || /(?:^|:)!|!$/.test(tok),
            spec: twFocusVariantRank(info.focusKind),
            rb: classifyTwRingOrBorder(tok),
          });
        }
      }
      if (!options.ignoreApplyOutline && !options.outlineUnrecoverable) {
        for (const { tok, index: tokIdx } of scanTwTokensWithOffsets(appNoImp)) {
          const parts = splitTwTokenParts(tok);
          if (!parts.valid || !TW_OUTLINE_VIS_CORE_RE.test(parts.core)) continue;
          if (isInvisibleTwFocusUtility(tok)) continue;
          const info = splitTailwindVariants(tok);
          if (options.forWrapperChildFocus && (info.focusKind === "focus" || info.focusKind === "focus-visible")) continue;
          if (
            condsCovered(info.condPrefixes) &&
            info.targetPrefixes.size === 0 &&
            info.relScope === (reqRemovalInfo?.relScope ?? null) &&
            (isFocusSelector ||
              (reqHasFocusKind === null && (info.focusKind === "focus" || info.focusKind === "focus-visible")) ||
              (reqHasFocusKind !== null &&
                ((info.focusKind === reqHasFocusKind &&
                  (reqHasFocusKind !== "has-focus" || hasInnerCoversHasInner(info.hasInner, reqRemovalInfo?.hasInner))) ||
                  (reqHasFocusKind === "has-focus" &&
                    info.focusKind === "focus-within" &&
                    isHasFocusDescendantOnly(reqRemovalInfo?.hasInner)))))
          ) {
            events.push({
              offset: appStart + tokIdx,
              kind: "apply-outline",
              state: "visible",
              isImportant: stmtImp || /(?:^|:)!|!$/.test(tok),
              spec: twFocusVariantRank(info.focusKind),
              rb: classifyTwRingOrBorder(tok),
            });
          }
        }
      }
    }
    const validateRingGroup = (cands, sameTuple, extNormArr, extImpArr, extUnrecArr, needsImpReq) => {
      if (cands.length === 0) return { valid: true, impComps: new Set() };
      if ((extUnrecArr || []).length > 0) return { valid: false, impComps: new Set() };
      const extNormSet = new Set(extNormArr || []);
      const extImpSet = new Set(extImpArr || []);
      const reqImpComps = new Set(extImpArr || []);
      for (const [comp, setFlag] of [
        ["width", "setsWidth"],
        ["color", "setsColor"],
      ]) {
        const extImp = extImpSet.has(comp);
        const extNorm = extNormSet.has(comp);
        const btComp = sameTuple[comp];
        const sameImp = btComp.state === "invisible" && btComp.imp;
        const sameNormOff = sameTuple[`${comp}InvNormalOff`] ?? -1;
        const sameImpKillers = sameTuple[`${comp}InvImps`] || [];
        const sameNormKillers = sameTuple[`${comp}InvNormals`] || [];
        if (sameImp) reqImpComps.add(comp);
        const hasAnySupp = extImp || extNorm || sameImp || sameNormOff >= 0 || (needsImpReq && comp === "width");
        if (!hasAnySupp) continue;
        const twRestored = cands.some((c) => {
          if (!c.rb[setFlag]) return false;
          if ((extImp || needsImpReq) && !c.tokHasImp) return false;
          if (sameImp && (!c.tokHasImp || sameImpKillers.some((k) => k.spec > c.tokSpec || (k.spec === c.tokSpec && k.offset > c.appStart)))) {
            return false;
          }
          if (!sameImp && !c.tokHasImp && sameNormKillers.some((k) => k.spec > c.tokSpec || (k.spec === c.tokSpec && k.offset > c.appStart))) {
            return false;
          }
          return true;
        });
        if (!twRestored) return { valid: false, impComps: reqImpComps };
      }
      return { valid: true, impComps: reqImpComps };
    };
    const ringRes = validateRingGroup(
      nonOutlineEntries.filter((e) => e.isRingCand),
      ringTuple,
      options.ringSuppressedProps,
      options.ringImportantSuppressedProps,
      options.ringUnrecoverableProps,
      Boolean(options.requireImportantOnly || (options.requireImportantOutlineOnly && options.ringSuppressedBySrc))
    );
    const insetRingRes = validateRingGroup(
      nonOutlineEntries.filter((e) => e.isInsetRingCand),
      insetRingTuple,
      options.insetRingSuppressedProps,
      options.insetRingImportantSuppressedProps,
      options.insetRingUnrecoverableProps,
      Boolean(options.requireImportantOnly || (options.requireImportantOutlineOnly && options.insetRingSuppressedBySrc))
    );
    const borderTokenCands = nonOutlineEntries.filter((e) => e.isBorderCand);
    const validBorderSides = new Set();
    if (borderTokenCands.length > 0 && !borderUnrecoverable) {
      const touchedSides = new Set(borderTokenCands.flatMap((c) => expandBorderSideChars(c.rb.side)));
      for (const sCh of touchedSides) {
        if ((extSideUnrec[sCh] || []).length > 0) continue;
        const sideCands = borderTokenCands.filter((c) => expandBorderSideChars(c.rb.side).includes(sCh));
        const sImpSet = new Set([...extBorderImpSet, ...(extSideImp[sCh] || [])]);
        const sNormSet = new Set([...extBorderNormSet, ...(extSideNorm[sCh] || [])]);
        const sBt = borderTuple.sides?.[sCh] || borderTuple;
        let sideOk = true;
        for (const [comp, setFlag] of [
          ["style", "setsStyle"],
          ["width", "setsWidth"],
          ["color", "setsColor"],
        ]) {
          const extImp = sImpSet.has(comp);
          const extNorm = sNormSet.has(comp);
          const allComp = borderTuple[comp];
          const sideComp = sBt[comp];
          const sameImp = (sideComp.state === "invisible" && sideComp.imp) || (allComp.state === "invisible" && allComp.imp);
          const sameNormOff = Math.max(sBt[`${comp}InvNormalOff`] ?? -1, borderTuple[`${comp}InvNormalOff`] ?? -1);
          const sameImpKillers = [...(sBt[`${comp}InvImps`] || []), ...(borderTuple[`${comp}InvImps`] || [])];
          const sameNormKillers = [...(sBt[`${comp}InvNormals`] || []), ...(borderTuple[`${comp}InvNormals`] || [])];
          const hasAnySupp = extImp || extNorm || sameImp || sameNormOff >= 0;
          if (!hasAnySupp) continue;
          const cssRestored =
            isFocusSelector &&
            ((sideComp.state === "visible" && (!extImp || sideComp.imp) && (!borderNeedsImpReq || sideComp.imp)) ||
              (allComp.state === "visible" && sideComp.state !== "invisible" && (!extImp || allComp.imp) && (!borderNeedsImpReq || allComp.imp)));
          if (cssRestored) continue;
          const twRestored = sideCands.some((c) => {
            if (!c.rb[setFlag]) return false;
            if (extImp && !c.tokHasImp) return false;
            if (sameImp && (!c.tokHasImp || sameImpKillers.some((k) => k.spec > c.tokSpec || (k.spec === c.tokSpec && k.offset > c.appStart)))) {
              return false;
            }
            if (!sameImp && !c.tokHasImp && sameNormKillers.some((k) => k.spec > c.tokSpec || (k.spec === c.tokSpec && k.offset > c.appStart))) {
              return false;
            }
            return true;
          });
          if (!twRestored) {
            sideOk = false;
            break;
          }
        }
        if (sideOk) validBorderSides.add(sCh);
      }
    }
    const boxEntryValid = (e) => {
      if (e.isRingCand) {
        if (!ringRes.valid) return false;
        const needsImp =
          (e.rb.setsWidth && ringRes.impComps.has("width")) ||
          (e.rb.setsColor && ringRes.impComps.has("color"));
        return !(needsImp && !e.tokHasImp);
      }
      if (e.isInsetRingCand) {
        if (!insetRingRes.valid) return false;
        const needsImp =
          (e.rb.setsWidth && insetRingRes.impComps.has("width")) ||
          (e.rb.setsColor && insetRingRes.impComps.has("color"));
        return !(needsImp && !e.tokHasImp);
      }
      return Boolean(e.isShadowCand);
    };
    const survivingBoxEntries = nonOutlineEntries.filter((e) => boxEntryValid(e));
    const nonOutlineTwTokens = nonOutlineEntries
      .filter((e) => {
        if (e.isRingCand || e.isInsetRingCand) return boxEntryValid(e);
        if (e.isShadowKiller) {
          if (
            !e.tokHasImp &&
            !e.hasCondPrefix &&
            survivingBoxEntries.some((cand) => (!isFocusSelector && cand.tokSpec > e.tokSpec) || (cand.stmtStart > e.stmtStart && (isFocusSelector || cand.tokSpec >= e.tokSpec))) &&
            !survivingBoxEntries.some((cand) => cand.stmtStart <= e.stmtStart && (isFocusSelector || cand.tokSpec <= e.tokSpec))
          ) {
            return false;
          }
          return true;
        }
        if (!e.isBorderCand) return true;
        const cSides = expandBorderSideChars(e.rb.side);
        if (!cSides.some((sCh) => validBorderSides.has(sCh))) return false;
        const extAnyImp = cSides
          .filter((sCh) => validBorderSides.has(sCh))
          .some((sCh) => {
            const sBt = borderTuple.sides?.[sCh] || borderTuple;
            const sImpSet = new Set([...extBorderImpSet, ...(extSideImp[sCh] || [])]);
            return (
              (e.rb.setsStyle && (sImpSet.has("style") || (sBt.style.state === "invisible" && sBt.style.imp) || (borderTuple.style.state === "invisible" && borderTuple.style.imp))) ||
              (e.rb.setsWidth && (sImpSet.has("width") || (sBt.width.state === "invisible" && sBt.width.imp) || (borderTuple.width.state === "invisible" && borderTuple.width.imp))) ||
              (e.rb.setsColor && (sImpSet.has("color") || (sBt.color.state === "invisible" && sBt.color.imp) || (borderTuple.color.state === "invisible" && borderTuple.color.imp)))
            );
          });
        return !(extAnyImp && !e.tokHasImp);
      })
      .map((e) => e.tok);
    let reqRemovalTok = options.requiredRemovalTok
      ? String(options.requiredRemovalTok).trim()
      : reqConds.size > 0
      ? `${[...reqConds].join(":")}:outline-none`
      : "outline-none";
    if (isFocusSelector && !splitTailwindVariants(reqRemovalTok).focusKind) {
      reqRemovalTok = `focus-visible:${reqRemovalTok}`;
    }
    if (nonOutlineTwTokens.length > 0 && !analyzeTailwindOutline(`${reqRemovalTok} ${nonOutlineTwTokens.join(" ")}`).naked) {
      return true;
    }
  }

  if (options.outlineUnrecoverable || options.extraOutlineUnrecoverable) return false;
  for (const m of cssDeclBody.matchAll(/(?<![a-zA-Z0-9_$@-])(outline|outline-style|outline-width|outline-color)\s*:\s*((?:[^#;{}]|#\{[^{}]*\}|#(?!\{))+)/gi)) {
    const prop = m[1].toLowerCase();
    const info = classifyOutlineDecl(prop, m[2]);
    if (options.applyFocusOnly && info.state === "visible") continue;
    events.push({
      offset: m.index,
      kind: "css-outline",
      prop,
      info,
    });
  }
  events.sort((a, b) => a.offset - b.offset);

  const tuple = {
    style: { state: null, imp: false, spec: 0 },
    width: { state: null, imp: false, spec: 0 },
    color: { state: null, imp: false, spec: 0 },
  };
  const setComp = (comp, state, imp, spec = 0) => {
    const cur = tuple[comp];
    if (cur.state !== null) {
      if (cur.imp && !imp) return;
      if (cur.imp === imp && spec < cur.spec) return;
    }
    tuple[comp] = { state, imp, spec };
  };
  let sawOutline = false;
  for (const ev of events) {
    sawOutline = true;
    if (ev.kind === "apply-outline") {
      if (ev.state === "invisible") {
        if (!ev.rb || ev.rb.killsStyle) setComp("style", "invisible", ev.isImportant, ev.spec);
        if (!ev.rb || ev.rb.killsWidth) setComp("width", "invisible", ev.isImportant, ev.spec);
        if (!ev.rb || ev.rb.killsColor) setComp("color", "invisible", ev.isImportant, ev.spec);
      } else {
        if (!ev.rb || ev.rb.setsStyle) setComp("style", "visible", ev.isImportant, ev.spec);
        if (!ev.rb || ev.rb.setsWidth) setComp("width", "visible", ev.isImportant, ev.spec);
        if (!ev.rb || ev.rb.setsColor) setComp("color", "visible", ev.isImportant, ev.spec);
      }
      continue;
    }
    const { prop, info } = ev;
    if (prop === "outline-style") {
      setComp("style", info.state, info.isImportant, 0);
    } else if (prop === "outline-width") {
      setComp("width", info.state, info.isImportant, 0);
    } else if (prop === "outline-color") {
      setComp("color", info.state, info.isImportant, 0);
    } else {
      const sup = new Set(info.suppressedProps);
      setComp("style", sup.has("style") ? "invisible" : "visible", info.isImportant, 0);
      setComp("width", sup.has("width") ? "invisible" : "visible", info.isImportant, 0);
      setComp("color", sup.has("color") ? "invisible" : "visible", info.isImportant, 0);
    }
  }
  if (!sawOutline) return false;
  const comps = [tuple.style, tuple.width, tuple.color];
  if (comps.some((c) => c.state === "invisible") || !comps.some((c) => c.state === "visible")) {
    return false;
  }
  const effSupProps = [...(options.suppressedProps || []), ...(options.extraOutlineSuppressedProps || [])];
  for (const req of effSupProps) {
    if (tuple[req] && tuple[req].state !== "visible") return false;
  }
  const effImpSupProps = [
    ...(options.importantSuppressedProps || []),
    ...(options.extraOutlineImportantSuppressedProps || []),
  ];
  for (const req of effImpSupProps) {
    if (tuple[req] && (!tuple[req].imp || tuple[req].state !== "visible")) return false;
  }
  if (options.requireImportantOnly || options.requireImportantOutlineOnly) {
    if (!comps.some((c) => c.state === "visible" && c.imp)) return false;
    const reqImpList =
      options.srcSuppressedProps && options.srcSuppressedProps.length > 0
        ? options.srcSuppressedProps
        : effSupProps.length > 0
        ? effSupProps
        : ["style"];
    for (const req of reqImpList) {
      if (!tuple[req] || tuple[req].state !== "visible" || !tuple[req].imp) return false;
    }
  }
  return true;
}

export function discoverExternalDsCss(startDir = ".", explicitPaths = [], extraBaseDirs = []) {
  const paths = [];
  const seen = new Set();
  if (typeof explicitPaths === "string" && !explicitPaths.trim()) {
    throw new Error("External DS CSS file path cannot be empty.");
  }
  for (const rawP of Array.isArray(explicitPaths) ? explicitPaths : explicitPaths ? [explicitPaths] : []) {
    if (typeof rawP !== "string" || !rawP.trim()) {
      throw new Error("External DS CSS file path cannot be empty.");
    }
    const parts = String(rawP).split(",").map((part) => part.trim());
    if (parts.some((p) => !p)) {
      throw new Error(`External DS CSS list contains an empty path: ${rawP}`);
    }
    for (const p of parts) {
      const candidates = [];
      for (const baseD of Array.isArray(extraBaseDirs) ? extraBaseDirs : []) {
        if (typeof baseD === "string" && baseD.trim()) candidates.push(resolve(baseD, p));
      }
      candidates.push(resolve(startDir || ".", p), resolve(p));
      const chosen =
        candidates.find((c) => {
          try {
            return existsSync(c) && statSync(c).isFile();
          } catch {
            return false;
          }
        }) || candidates[0];
      let chosenLst;
      try {
        chosenLst = lstatSync(chosen);
      } catch {
        throw new Error(`External DS CSS file not found: ${p}`);
      }
      if (!existsSync(chosen) || !statSync(chosen).isFile()) {
        throw new Error(`External DS CSS file not found: ${p}`);
      }
      if (chosenLst.isSymbolicLink()) {
        const chosenSt = statSync(chosen);
        if (chosenSt.size > 5_000_000) throw new Error(`External DS CSS file exceeds 5 MB limit: ${chosen}`);
      } else if (chosenLst.size > 5_000_000) {
        throw new Error(`External DS CSS file exceeds 5 MB limit: ${chosen}`);
      }
      if (!seen.has(chosen)) {
        seen.add(chosen);
        paths.push(chosen);
      }
    }
  }
  for (const autoP of findAncestorDsCssFiles(startDir)) {
    if (!seen.has(autoP)) {
      seen.add(autoP);
      paths.push(autoP);
    }
  }

  const focusBlocks = [];
  let extSeq = 0;
  for (const p of paths) {
    let raw = "";
    try {
      const st = statSync(p);
      if (st.size > 5_000_000) continue;
      raw = readFileSync(p, "utf8");
    } catch {
      continue;
    }
    const clean = stripCommentsPreservingLines(raw, { filePath: p, allowJsx: false });
    for (const blk of extractCssRuleBlocks(clean)) {
      const sel = blk.resolvedSelector || blk.selector;
      const hasFocusSel = /(?<!\\)(?::focus(?:-visible|-within)?(?![a-z-])|:has\([^;]*:focus(?:-visible)?\b)/i.test(sel);
      const hasFocusOrSuppDecl =
        /@apply\b/i.test(blk.body) ||
        /(?<![a-zA-Z0-9_$@-])(?:outline(?:-(?:style|width|color))?|border(?:-(?:top|right|bottom|left|inline|block|x|y|s|e)(?:-(?:start|end))?)?(?:-(?:style|width|color))?|box-shadow)\s*:/i.test(
          blk.body
        );
      if (hasFocusSel || hasFocusOrSuppDecl) {
        focusBlocks.push({
          selector: sel,
          resolvedSelector: sel,
          body: blk.body,
          bodyStart: blk.bodyStart,
          docBodyStart: ++extSeq,
          conditions: blk.conditions || [],
          inStartingStyle: Boolean(blk.inStartingStyle),
          inKeyframes: Boolean(blk.inKeyframes),
          layer: blk.layer ?? null,
          layerPath: blk.layerPath ?? null,
          layerTree: blk.layerTree ?? null,
          layerRank: blk.layerRank ?? Infinity,
          layerOrder: blk.layerOrder ?? null,
          source: p,
        });
      }
    }
  }
  return focusBlocks;
}

export function createCascadeLayerComparator(orderedBlocks = []) {
  const mkNode = () => ({ orderIndex: 0, children: new Map(), edges: new Map(), firstSeen: new Map() });
  const mergedTree = mkNode();
  const treeIds = new Map();
  let nextTreeId = 1;
  const canReach = (edges, start, target) => {
    if (start === target) return true;
    const seen = new Set([start]);
    const q = [start];
    while (q.length > 0) {
      const cur = q.shift();
      const nexts = edges.get(cur);
      if (!nexts) continue;
      for (const nxt of nexts) {
        if (nxt === target) return true;
        if (!seen.has(nxt)) {
          seen.add(nxt);
          q.push(nxt);
        }
      }
    }
    return false;
  };
  const addEdge = (node, fromKey, toKey) => {
    if (!fromKey || !toKey || fromKey === toKey) return;
    if (canReach(node.edges, toKey, fromKey)) return;
    let nexts = node.edges.get(fromKey);
    if (!nexts) {
      nexts = new Set();
      node.edges.set(fromKey, nexts);
    }
    nexts.add(toKey);
  };
  const mergeNode = (srcNode, dstNode, treeId) => {
    const entries = [...srcNode.children.entries()].sort((a, b) => a[1].orderIndex - b[1].orderIndex);
    const orderedKeys = [];
    for (const [seg, srcChild] of entries) {
      const mergedKey = seg.startsWith("__anon_") ? `${seg}__t${treeId}` : seg;
      orderedKeys.push(mergedKey);
      let dstChild = dstNode.children.get(mergedKey);
      if (!dstChild) {
        dstChild = mkNode();
        dstNode.children.set(mergedKey, dstChild);
        dstNode.firstSeen.set(mergedKey, dstNode.firstSeen.size);
      }
      mergeNode(srcChild, dstChild, treeId);
    }
    for (let i = 0; i + 1 < orderedKeys.length; i++) {
      addEdge(dstNode, orderedKeys[i], orderedKeys[i + 1]);
    }
  };
  const ensurePath = (lp, treeId = 0) => {
    let cur = mergedTree;
    for (const seg of lp) {
      const key = seg.startsWith("__anon_") && treeId ? `${seg}__t${treeId}` : seg;
      let child = cur.children.get(key);
      if (!child) {
        child = mkNode();
        cur.children.set(key, child);
        cur.firstSeen.set(key, cur.firstSeen.size);
      }
      cur = child;
    }
  };
  for (const b of orderedBlocks) {
    const lt = b?.layerTree;
    let tid = 0;
    if (lt) {
      if (!treeIds.has(lt)) {
        tid = nextTreeId++;
        treeIds.set(lt, tid);
        mergeNode(lt, mergedTree, tid);
      } else {
        tid = treeIds.get(lt);
      }
    }
    const lp =
      Array.isArray(b?.layerPath) && b.layerPath.length > 0
        ? b.layerPath
        : b?.layer
        ? String(b.layer)
            .split(".")
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
    if (lp.length > 0) ensurePath(lp, tid);
  }
  const assignTopoOrder = (node) => {
    const keys = [...node.children.keys()];
    if (keys.length === 0) return;
    const inDeg = new Map();
    for (const k of keys) inDeg.set(k, 0);
    for (const [u, nexts] of node.edges.entries()) {
      if (!node.children.has(u)) continue;
      for (const v of nexts) {
        if (node.children.has(v)) inDeg.set(v, (inDeg.get(v) || 0) + 1);
      }
    }
    const bySeen = (a, b) => (node.firstSeen.get(a) ?? 0) - (node.firstSeen.get(b) ?? 0);
    const ready = keys.filter((k) => inDeg.get(k) === 0).sort(bySeen);
    let idx = 0;
    const placed = new Set();
    while (ready.length > 0) {
      const k = ready.shift();
      placed.add(k);
      node.children.get(k).orderIndex = idx++;
      const nexts = node.edges.get(k);
      if (nexts) {
        for (const v of nexts) {
          if (!inDeg.has(v)) continue;
          const nd = inDeg.get(v) - 1;
          inDeg.set(v, nd);
          if (nd === 0) {
            ready.push(v);
            ready.sort(bySeen);
          }
        }
      }
    }
    for (const k of keys.sort(bySeen)) {
      if (!placed.has(k)) node.children.get(k).orderIndex = idx++;
      assignTopoOrder(node.children.get(k));
    }
  };
  assignTopoOrder(mergedTree);
  const getTuple = (blk) => {
    const lp =
      Array.isArray(blk?.layerPath) && blk.layerPath.length > 0
        ? blk.layerPath
        : blk?.layer
        ? String(blk.layer)
            .split(".")
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
    if (lp.length === 0) return [];
    const tid = blk?.layerTree ? treeIds.get(blk.layerTree) : 0;
    const tuple = [];
    let cur = mergedTree;
    for (const seg of lp) {
      const key = seg.startsWith("__anon_") && tid ? `${seg}__t${tid}` : seg;
      const child = cur?.children.get(key);
      if (!child) {
        tuple.push(-1);
        cur = null;
      } else {
        tuple.push(child.orderIndex);
        cur = child;
      }
    }
    return tuple;
  };
  return (candBlk, refBlk) => {
    const a = getTuple(candBlk);
    const b = getTuple(refBlk);
    const minLen = Math.min(a.length, b.length);
    for (let i = 0; i < minLen; i++) {
      if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
    }
    if (a.length === b.length) return 0;
    return a.length < b.length ? 1 : -1;
  };
}

function splitSelectorChain(sel) {
  return memoSelectorCall(splitSelectorChainUncached, sel);
}
function splitSelectorChainUncached(sel) {
  const segs = [];
  const combs = [];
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
      let comb = " ";
      while (i < str.length && /[\s>+~]/.test(str[i])) {
        if (str[i] === ">" || str[i] === "+" || str[i] === "~") comb = str[i];
        i++;
      }
      if (seg) {
        segs.push(seg);
        combs.push(comb);
      }
      start = i;
      i--;
    }
  }
  const tail = str.slice(start).trim();
  if (tail) segs.push(tail);
  else if (combs.length >= segs.length) combs.pop();
  return { segs, combs };
}

function maskSelectorBrackets(sel) {
  let out = "";
  let br = 0;
  let q = null;
  for (let i = 0; i < sel.length; i++) {
    const ch = sel[i];
    if (q) {
      if (ch === "\\" && i + 1 < sel.length) {
        out += "  ";
        i++;
        continue;
      }
      if (ch === q) q = null;
      out += " ";
      continue;
    }
    if (ch === "\\" && i + 1 < sel.length) {
      out += ch + sel[i + 1];
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      out += " ";
      continue;
    }
    if (ch === "[") br++;
    else if (ch === "]" && br > 0) br--;
    out += br > 0 || ch === "]" ? " " : ch;
  }
  return out;
}

function stripFocusFromCompound(compSel) {
  const stripPureFocusWrappers = (input) => {
    const cur = String(input || "");
    const isPureFocusBranch = ({ buf, hadFocus }) =>
      (buf.trim().length > 0 || hadFocus) &&
      buf.replace(/(?<!\\):focus(?:-visible|-within)?(?![a-zA-Z0-9_-])/gi, "").trim() === "";
    const stack = [{ type: "root", buf: "", hadStrippedFocus: false }];
    const appendToTop = (str) => {
      const top = stack[stack.length - 1];
      if (top.type === "wrapper") top.curBuf += str;
      else top.buf += str;
    };
    const markParentHadFocus = () => {
      const parent = stack[stack.length - 1];
      if (parent.type === "wrapper") parent.curHadFocus = true;
      else parent.hadStrippedFocus = true;
    };
    let br = 0;
    let q = null;
    for (let i = 0; i < cur.length; i++) {
      const ch = cur[i];
      if (q) {
        appendToTop(ch);
        if (ch === "\\" && i + 1 < cur.length) {
          appendToTop(cur[i + 1]);
          i++;
        } else if (ch === q) {
          q = null;
        }
        continue;
      }
      if (ch === "\\" && i + 1 < cur.length) {
        appendToTop(ch + cur[i + 1]);
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        q = ch;
        appendToTop(ch);
        continue;
      }
      if (ch === "[") {
        br++;
        appendToTop(ch);
        continue;
      }
      if (ch === "]" && br > 0) {
        br--;
        appendToTop(ch);
        continue;
      }
      if (br === 0 && ch === ":") {
        const wm = /^:(?:is|where)\(/i.exec(cur.slice(i, i + 8));
        if (wm) {
          stack.push({ type: "wrapper", prefix: wm[0], branches: [], curBuf: "", curHadFocus: false, parenDepth: 0 });
          i += wm[0].length - 1;
          continue;
        }
      }
      const top = stack[stack.length - 1];
      if (top.type === "wrapper" && br === 0) {
        if (ch === "(") {
          top.parenDepth++;
          top.curBuf += ch;
          continue;
        }
        if (ch === "," && top.parenDepth === 0) {
          top.branches.push({ buf: top.curBuf, hadFocus: top.curHadFocus });
          top.curBuf = "";
          top.curHadFocus = false;
          continue;
        }
        if (ch === ")") {
          if (top.parenDepth > 0) {
            top.parenDepth--;
            top.curBuf += ch;
            continue;
          }
          const frame = stack.pop();
          frame.branches.push({ buf: frame.curBuf, hadFocus: frame.curHadFocus });
          if (frame.branches.some(isPureFocusBranch)) {
            markParentHadFocus();
          } else {
            appendToTop(`${frame.prefix}${frame.branches.map((b) => b.buf).join(",")})`);
          }
          continue;
        }
      }
      appendToTop(ch);
    }
    while (stack.length > 1) {
      const frame = stack.pop();
      const allParts = [...frame.branches.map((b) => b.buf), frame.curBuf];
      appendToTop(`${frame.prefix}${allParts.join(",")}`);
    }
    return stack[0].buf;
  };
  const withoutWrappers = stripPureFocusWrappers(compSel);
  const masked = maskSelectorBrackets(withoutWrappers);
  const re = /(?<!\\):focus(?:-visible|-within)?(?![a-zA-Z0-9_-])/gi;
  let out = "";
  let last = 0;
  let m;
  while ((m = re.exec(masked)) !== null) {
    out += withoutWrappers.slice(last, m.index);
    last = m.index + m[0].length;
  }
  out += withoutWrappers.slice(last);
  return out.trim();
}

function joinSelectorChain(segs, combs) {
  if (segs.length === 0) return "";
  let res = segs[0];
  for (let i = 0; i < combs.length && i + 1 < segs.length; i++) {
    const c = combs[i];
    res += (c === " " ? " " : ` ${c} `) + segs[i + 1];
  }
  return res;
}

function splitTopLevelCommasForBranches(selText) {
  return splitTopLevelCommas(selText);
}
function collapseFocusFvUncached(sel) {
  return normalizeCssSelectorCase(sel)
    .replace(/(?<!\\):focus(?=:focus-visible(?![a-z-]))/gi, "")
    .replace(/((?<!\\):focus-visible):focus(?![a-z-])/gi, "$1");
}

/**
 * dsaf/no-outline-none-naked: a focus rule may draw its replacement indicator on its own `::before`/`::after`
 * (`&:focus-visible { outline: none; &::after { content: ""; border: 3px solid ... } }`, nested or written flat).
 * Returns `(selector, blk) => boolean`: true when every comma branch of `selector` has a pseudo-element block
 * (same branch + `::before`/`::after`, under conditions the target block also has) that renders (`content` other than
 * none/normal there or on the same pseudo-element without the focus state, no `display: none`) and draws a visible
 * border, box-shadow or outline.
 */
export function createPseudoFocusIndicatorIndex(cssBlocks) {
  const PSEUDO_RE = /::?(?:before|after)$/i;
  const stripFocus = (sel) => sel.replace(/(?<!\\):focus(?:-visible|-within)?(?![a-z-])/gi, "");
  const contentOf = (body) => {
    let val = null;
    for (const m of String(body || "").matchAll(/(?<![a-zA-Z0-9_$@-])content\s*:\s*((?:"[^"]*"|'[^']*'|[^;{}"'])*)/gi)) val = m[1].trim();
    return val;
  };
  const rendersContent = (val) => val !== null && val !== "" && !/^(?:none|normal)(?:\s*!\s*important)?$/i.test(val);
  const hasDisplayNone = (body) => /(?<![a-zA-Z0-9_$@-])display\s*:\s*none\b/i.test(String(body || ""));
  const contentBases = new Set();
  const candidates = [];
  for (const b of cssBlocks || []) {
    if (!b || b.inKeyframes) continue;
    const sel = b.resolvedSelector || b.selector || "";
    if (!/::?(?:before|after)/i.test(sel)) continue;
    const content = contentOf(b.body);
    for (const raw of splitTopLevelCommas(sel)) {
      const branch = normalizeCssSelectorCase(raw.trim());
      const pm = PSEUDO_RE.exec(branch);
      if (!pm) continue;
      const pseudo = pm[0].replace(/^:+/, "::").toLowerCase();
      const base = branch.slice(0, pm.index);
      if (rendersContent(content)) contentBases.add(`${stripFocus(base)}${pseudo}`);
      candidates.push({ blk: b, base, pseudo, branchSel: `${base}${pseudo}`, content });
    }
  }
  if (candidates.length === 0) return () => false;
  const covered = new Map();
  for (const c of candidates) {
    if (hasDisplayNone(c.blk.body)) continue;
    if (!rendersContent(c.content) && !contentBases.has(`${stripFocus(c.base)}${c.pseudo}`)) continue;
    if (!hasVisibleFocusIndicator(c.blk.body, c.branchSel)) continue;
    if (!covered.has(c.base)) covered.set(c.base, []);
    covered.get(c.base).push(c.blk);
  }
  const condsCover = (cand, target) => {
    const req = Array.isArray(cand?.conditions) ? cand.conditions : [];
    const have = new Set(Array.isArray(target?.conditions) ? target.conditions : []);
    return req.every((x) => have.has(x));
  };
  return (selector, blk) => {
    const branches = splitTopLevelCommas(String(selector || "")).map((s) => normalizeCssSelectorCase(s.trim())).filter(Boolean);
    // Only a focus-state rule qualifies: a pseudo-element border on `.btn::after` is decoration, not a focus indicator.
    return (
      branches.length > 0 &&
      branches.every((br) => /(?<!\\):focus(?:-visible)?(?![a-z-])/i.test(br) && (covered.get(br) || []).some((cand) => condsCover(cand, blk)))
    );
  };
}

// createFocusSafetyChecker helpers: selector normalization and branch memos, block order and outline suppression,
// focus pseudo metadata, box-shadow and outline tuple parsing, and border branch records.
function createFocusSelectorHelpers(focusScan) {
  const { externalBlockSet, externalOrderMap } = focusScan;
  const SKIP_FOCUS_RE =
    /(?:^|[\s,])(?:#(?:main|content|main-content|app)|main|\[tabindex\s*=\s*["']?-1["']?\])(?::focus(?:-visible)?)?$/i;
  const WRAPPER_FOCUS_RE =
    /(?:^|[._-])(?:positioner|popup|listbox|menu-list|combobox-list|select-list|time-picker-list)(?=$|[^A-Za-z0-9_-])/i;
  const hasVisibleBackgroundDecl = (body) => {
    let win = null;
    const maskedBody = maskCssQuotedStringsPreservingLines(String(body || ""));
    for (const m of maskedBody.matchAll(/(?<![a-zA-Z0-9_$@-])(background|background-color)\s*:\s*((?:[^#;{}]|#\{[^{}]*\}|#(?!\{))+)/gi)) {
      const imp = /!\s*important\b/i.test(m[2]);
      if (!win || imp || !win.imp) {
        win = { prop: m[1].toLowerCase(), val: m[2], imp };
      }
    }
    if (!win) return false;
    const raw = win.val.replace(/!\s*important\b/gi, "").trim();
    if (!raw) return false;
    if (/(?:url|gradient)\s*\(/i.test(raw)) return true;
    if (hasZeroAlphaColor(raw)) return false;
    const stripped = stripCssParens(raw);
    const tokens = stripped ? stripped.split(/\s+/).filter(Boolean) : [];
    if (win.prop === "background-color") {
      return tokens.length > 0 && !tokens.every((t) => /^(?:none|transparent|initial|inherit|unset)$/i.test(t));
    }
    return tokens.some((t) => !/^(?:none|transparent|initial|inherit|unset)$/i.test(t));
  };
  const conditionsCover = (candidateBlk, targetBlk) => {
    if (candidateBlk?.inKeyframes) return false;
    if (candidateBlk?.inStartingStyle && !targetBlk?.inStartingStyle) return false;
    const reqConds = Array.isArray(candidateBlk?.conditions) ? candidateBlk.conditions : [];
    if (reqConds.length === 0) return true;
    const targetConds = new Set(Array.isArray(targetBlk?.conditions) ? targetBlk.conditions : []);
    return reqConds.every((c) => targetConds.has(c));
  };
  // C2: memoised per selector text; every caller only iterates the returned array.
  const getBlockBranches = (other) => memoSelectorCall(splitTopLevelCommasForBranches, other.resolvedSelector || other.selector || "");
  const normSel = (sel) => normalizeCssSelectorCase(sel);
  const collapseFocusFv = (sel) => memoSelectorCall(collapseFocusFvUncached, sel);
  const getBlkOutlineSuppression = (blk) => {
    const blkBody = blk?.body || "";
    const removals = findOutlineRemovals(blkBody);
    const supSet = new Set(removals.flatMap((r) => r.suppressedProps));
    const impSupSet = new Set(removals.filter((r) => r.isImportant).flatMap((r) => r.suppressedProps));
    const applyRemovals = findAtApplyOutlineRemovals(blkBody);
    let hasApplyFocusOrFvRemoval = false;
    for (const ar of applyRemovals) {
      if (ar.focusKind === "focus" || ar.focusKind === "focus-visible") {
        hasApplyFocusOrFvRemoval = true;
      }
      for (const sp of ar.suppressedProps) {
        supSet.add(sp);
        if (ar.isImportant) impSupSet.add(sp);
      }
    }
    return {
      suppressedProps: [...supSet],
      importantSuppressedProps: [...impSupSet],
      hasApplyFocusOrFvRemoval,
    };
  };
  const getBlockOrder = (b) => (typeof b?.docBodyStart === "number" ? b.docBodyStart : typeof b?.bodyStart === "number" ? b.bodyStart : null);
  const compareBlockOrder = (a, b) => {
    const aExt = externalBlockSet.has(a);
    const bExt = externalBlockSet.has(b);
    if (aExt !== bExt) return aExt ? -1 : 1;
    const ao = getBlockOrder(a) ?? (aExt ? externalOrderMap.get(a) ?? 0 : 0);
    const bo = getBlockOrder(b) ?? (bExt ? externalOrderMap.get(b) ?? 0 : 0);
    return ao - bo;
  };
  const splitSelectorCompounds = (sel) => splitSelectorChain(sel).segs;
  const selectorCoversBranchChain = (broadBase, narrowBase) => {
    const { segs: bSegs, combs: bCombs } = splitSelectorChain(broadBase);
    const { segs: nSegs, combs: nCombs } = splitSelectorChain(narrowBase);
    if (bSegs.length === 0 || nSegs.length < bSegs.length) return false;
    if (!branchSubjectsCoversTarget(bSegs[bSegs.length - 1], nSegs[nSegs.length - 1])) return false;
    if (bSegs.length === 1) return true;
    const stack = [[bSegs.length - 1, nSegs.length - 1]];
    const seen = new Set();
    while (stack.length > 0) {
      const [bi, ni] = stack.pop();
      if (bi === 0) return true;
      const stateKey = `${bi}:${ni}`;
      if (seen.has(stateKey)) continue;
      seen.add(stateKey);
      const bc = bCombs[bi - 1];
      const bTarget = bSegs[bi - 1];
      if (bc === ">" || bc === "+") {
        if (ni - 1 >= 0 && nCombs[ni - 1] === bc && branchSubjectsCoversTarget(bTarget, nSegs[ni - 1])) {
          stack.push([bi - 1, ni - 1]);
        }
        continue;
      }
      if (bc === "~") {
        for (let k = ni - 1; k >= 0; k--) {
          if (nCombs[k] !== "+" && nCombs[k] !== "~") break;
          if (branchSubjectsCoversTarget(bTarget, nSegs[k])) stack.push([bi - 1, k]);
        }
        continue;
      }
      for (let k = ni - 1; k >= 0; k--) {
        const nc = nCombs[k];
        if ((nc === " " || nc === ">") && branchSubjectsCoversTarget(bTarget, nSegs[k])) {
          stack.push([bi - 1, k]);
        }
      }
    }
    return false;
  };
  const extractNonFocusNotClauses = (sel) => {
    const clauses = new Set();
    const str = String(sel || "");
    let q = null;
    for (let i = 0; i < str.length; i++) {
      const c = str[i];
      if (q) {
        if (c === "\\" && i + 1 < str.length) i++;
        else if (c === q) q = null;
        continue;
      }
      if (c === '"' || c === "'") { q = c; continue; }
      if (c === ":" && !(i > 0 && str[i - 1] === "\\") && str.slice(i, i + 5).toLowerCase() === ":not(") {
        let depth = 1;
        let j = i + 5;
        let nq = null;
        while (j < str.length && depth > 0) {
          const nc = str[j];
          if (nq) {
            if (nc === "\\" && j + 1 < str.length) { j += 2; continue; }
            if (nc === nq) nq = null;
          } else if (nc === '"' || nc === "'") { nq = nc; }
          else if (nc === "(") depth++;
          else if (nc === ")") {
            depth--;
            if (depth === 0) break;
          }
          j++;
        }
        if (depth === 0) {
          const inner = normalizeCssSelectorCase(str.slice(i + 5, j));
          if (!/^:focus(?:-visible|-within)?$/i.test(inner)) {
            clauses.add(`:not(${inner})`);
          }
          i = j;
        }
      }
    }
    return clauses;
  };
  const getTwFocusApplyKinds = (b) => {
    const kinds = new Set();
    const rawBody = String(b?.body || "");
    if (!/@apply\b/i.test(rawBody)) return kinds;
    const masked = maskAtApplyQuotedStringsPreservingLines(rawBody, "j", { preserveBracketQuotes: true });
    for (const am of extractAtApplyStatements(masked)) {
      const stmt = am.body.replace(/\s*!\s*important\s*$/i, "");
      for (const { tok } of scanTwTokensWithOffsets(stmt)) {
        const info = splitTailwindVariants(tok);
        if (info.targetPrefixes.size > 0) continue;
        if (info.focusKind === "focus" || info.focusKind === "focus-visible" || info.focusKind === "focus-within" || info.focusKind === "has-focus") {
          kinds.add(info.focusKind);
        }
      }
    }
    return kinds;
  };
  const hasTwFocusApply = (b) => getTwFocusApplyKinds(b).size > 0;
  const stripFocusPseudosOutsideBrackets = (sel) => {
    const raw = String(sel || "").trim();
    if (!raw) return "";
    const { segs, combs } = splitSelectorChain(raw);
    if (segs.length === 0) return "";
    return joinSelectorChain(
      segs.map((seg) => stripFocusFromCompound(seg) || "*"),
      combs
    );
  };
  const isPureGlobalScopedSelector = (sel) => {
    const { segs } = splitSelectorChain(String(sel || "").trim());
    if (segs.length === 0) return false;
    return segs.every((seg) => {
      const s = seg.trim();
      const m = /^:global\s*\(/i.exec(s);
      if (!m) return false;
      let d = 1;
      let q = null;
      let closeIdx = -1;
      for (let i = m[0].length; i < s.length; i++) {
        const ch = s[i];
        if (q) {
          if (ch === "\\" && i + 1 < s.length) {
            i++;
            continue;
          }
          if (ch === q) q = null;
        } else if (ch === '"' || ch === "'") {
          q = ch;
        } else if (ch === "(") {
          d++;
        } else if (ch === ")") {
          d--;
          if (d === 0) {
            closeIdx = i;
            break;
          }
        }
      }
      if (closeIdx === -1) return false;
      const tail = s.slice(closeIdx + 1).trim();
      return tail === "" || /^(?:::[a-zA-Z0-9_-]+|:[a-zA-Z0-9_-]+(?:\([^()]*\))?)+$/.test(tail);
    });
  };
  const computeScopedSpecificity = (sel, blk = null) => {
    const sp = computeSelectorSpecificity(sel);
    return blk?.isScoped && !isPureGlobalScopedSelector(sel) ? [sp[0], sp[1] + 1, sp[2]] : sp;
  };
  // C2: the result depends only on the selector text and blk.isScoped, and no caller mutates it.
  const focusMetaMemo = [new Map(), new Map()];
  const parseFocusMeta = (branchSel, blk = null) => {
    if (typeof branchSel !== "string") return parseFocusMetaUncached(branchSel, blk);
    const memo = focusMetaMemo[blk?.isScoped ? 1 : 0];
    let v = memo.get(branchSel);
    if (v === undefined) memo.set(branchSel, (v = parseFocusMetaUncached(branchSel, blk)));
    return v;
  };
  const parseFocusMetaUncached = (branchSel, blk = null) => {
    const rawStr = String(branchSel || "");
    const notClauses = extractNonFocusNotClauses(rawStr);
    const noNot = collapseFocusFv(stripNotPseudo(rawStr));
    const outerNoNot = maskSelectorBrackets(noNot);
    const hasFv = /(?<!\\):focus-visible(?![a-z-])/i.test(outerNoNot);
    const hasFocus = /(?<!\\):focus(?![a-z-])/i.test(outerNoNot) && !hasFv;
    const hasFw = /(?<!\\):focus-within(?![a-z-])/i.test(outerNoNot);
    const hasHover = focusScan.isPointerGatedCandidate(outerNoNot, false, true);
    const hasActive = focusScan.isPointerGatedCandidate(outerNoNot, true, false);
    const { segs: rawSegs, combs: rawCombs } = splitSelectorChain(rawStr);
    const base =
      rawSegs.length === 0
        ? ""
        : joinSelectorChain(
            rawSegs.map((seg) => stripFocusFromCompound(collapseFocusFv(stripNotPseudo(seg))) || "*"),
            rawCombs
          );
    const spec = computeScopedSpecificity(branchSel, blk);
    return { noNot, hasFv, hasFocus, hasFw, hasHover, hasActive, base, spec, notClauses };
  };
  const notClausesCover = (broadNot, narrowNot) =>
    !broadNot || broadNot.size === 0 || [...broadNot].every((nc) => narrowNot && narrowNot.has(nc));
  const parseBoxShadowDecls = (candBody) => {
    const out = [];
    for (const bm of candBody.matchAll(/(?<![a-zA-Z0-9_$@-])box-shadow\s*:\s*((?:[^#;{}]|#\{[^{}]*\}|#(?!\{))+)/gi)) {
      const imp = /!\s*important\b/i.test(bm[1]);
      const cleanBox = bm[1].replace(/!\s*important\b/gi, "").trim();
      const vis = Boolean(
        cleanBox &&
          !/^(?:none|0|initial|inherit|unset)$/i.test(cleanBox) &&
          splitTopLevelCommas(cleanBox).some((layer) => isBoxShadowLayerVisible(layer))
      );
      out.push({ vis, imp });
    }
    return out;
  };
  const createOutlineTupleState = () => ({
    style: { state: null, candWinsImportant: false },
    width: { state: null, candWinsImportant: false },
    color: { state: null, candWinsImportant: false },
  });
  const collectOutlineTupleFromRawBody = (rawBody, { outlineTuple, impFilter = "all", candWinsImportant = false }) => {
    const body = String(rawBody || "");
    const maskedBody = maskCssQuotedStringsPreservingLines(body);
    const applyEvents = [];
    const rawNoApply = maskAtApplyDeclsPreservingLines(maskedBody);
    for (const m of rawNoApply.matchAll(/(?<![a-zA-Z0-9_$@-])(outline|outline-style|outline-width|outline-color)\s*:\s*((?:[^#;{}]|#\{[^{}]*\}|#(?!\{))+)/gi)) {
      const prop = m[1].toLowerCase();
      const info = classifyOutlineDecl(prop, m[2]);
      if (impFilter === "normal-only" && info.isImportant) continue;
      if (impFilter === "important-only" && !info.isImportant) continue;
      applyEvents.push({ offset: m.index, kind: "css", prop, info });
    }
    const applyMaskedBody = maskAtApplyQuotedStringsPreservingLines(body, "j", { preserveBracketQuotes: true });
    for (const am of extractAtApplyStatements(applyMaskedBody)) {
      const appStart = am.bodyStart;
      const rawStmt = applyMaskedBody.slice(appStart, am.bodyEnd);
      const stmtImp = /\s*!\s*important\s*$/i.test(rawStmt);
      const appNoImp = stmtImp ? rawStmt.replace(/\s*!\s*important\s*$/i, "") : rawStmt;
      for (const { tok, index: tokPos } of scanTwTokensWithOffsets(appNoImp)) {
        const info = splitTailwindVariants(tok);
        if (info.condPrefixes.size > 0 || (info.targetPrefixes && info.targetPrefixes.size > 0)) continue;
        if (info.focusKind !== null && info.focusKind !== "focus" && info.focusKind !== "focus-visible") continue;
        const isImp = stmtImp || /(?:^|:)!|!$/.test(tok);
        if (impFilter === "normal-only" && isImp) continue;
        if (impFilter === "important-only" && !isImp) continue;
        const rb = classifyTwRingOrBorder(tok);
        if (isTwOutlineRemoval(tok)) {
          applyEvents.push({
            offset: appStart + tokPos,
            kind: "tw",
            state: "invisible",
            styleFlag: rb ? rb.killsStyle : true,
            widthFlag: rb ? rb.killsWidth : true,
            colorFlag: rb ? rb.killsColor : true,
          });
        } else {
          const parts = splitTwTokenParts(tok);
          if (parts.valid && TW_OUTLINE_VIS_CORE_RE.test(parts.core) && !isInvisibleTwFocusUtility(tok)) {
            applyEvents.push({
              offset: appStart + tokPos,
              kind: "tw",
              state: "visible",
              styleFlag: rb ? rb.setsStyle : true,
              widthFlag: rb ? rb.setsWidth : true,
              colorFlag: rb ? rb.setsColor : true,
            });
          }
        }
      }
    }
    applyEvents.sort((a, b) => a.offset - b.offset);
    const setComp = (comp, st) => {
      outlineTuple[comp] = {
        state: st,
        candWinsImportant: st === "invisible" ? Boolean(candWinsImportant) : false,
      };
    };
    for (const ev of applyEvents) {
      if (ev.kind === "tw") {
        if (ev.styleFlag) setComp("style", ev.state);
        if (ev.widthFlag) setComp("width", ev.state);
        if (ev.colorFlag) setComp("color", ev.state);
      } else {
        const { prop, info } = ev;
        if (prop === "outline-style") setComp("style", info.state);
        else if (prop === "outline-width") setComp("width", info.state);
        else if (prop === "outline-color") setComp("color", info.state);
        else {
          const sup = new Set(info.suppressedProps);
          setComp("style", sup.has("style") ? "invisible" : "visible");
          setComp("width", sup.has("width") ? "invisible" : "visible");
          setComp("color", sup.has("color") ? "invisible" : "visible");
        }
      }
    }
  };
  // C2: candidate-branch facts that do not depend on the rule being checked (see getSiblingBranchRecords).
  const borderBranchRecordMemo = [new Map(), new Map()];
  const getBorderBranchRecords = (cand) => {
    const selText = cand.resolvedSelector || cand.selector || "";
    const memo = typeof selText === "string" ? borderBranchRecordMemo[cand?.isScoped ? 1 : 0] : null;
    let recs = memo ? memo.get(selText) : undefined;
    if (!recs) {
      recs = getBlockBranches(cand).map((cbRaw) => ({ cbRaw, subjPseudoEl: null, disabled: null, notFv: null, meta: null }));
      if (memo) memo.set(selText, recs);
    }
    return recs;
  };
  return { SKIP_FOCUS_RE, WRAPPER_FOCUS_RE, hasVisibleBackgroundDecl, conditionsCover, getBlockBranches, normSel, collapseFocusFv, getBlkOutlineSuppression, getBlockOrder, compareBlockOrder, splitSelectorCompounds, selectorCoversBranchChain, getTwFocusApplyKinds, hasTwFocusApply, computeScopedSpecificity, parseFocusMeta, notClausesCover, createOutlineTupleState, collectOutlineTupleFromRawBody, getBorderBranchRecords };
}

// createFocusSafetyChecker helper: whether a later or covering rule replaces a suppressed outline with a visible
// border, box-shadow or background indicator for one selector branch.
function createBorderSuppressionResolver(focusScan) {
  const { collectOutlineTupleFromRawBody, combinedFocusBlocks, compareBlockOrder, compareCascadeLayerOrder, conditionsCover, createOutlineTupleState, getBlkOutlineSuppression, getBlockBranches, getBlockOrder, getBorderBranchRecords, getTwFocusApplyKinds, notClausesCover, parseFocusMeta, selectorCoversBranchChain } = focusScan;
  const getBorderSuppressionForRule = (selBranch, blk = null, srcBlk = null, isSubgroupCheck = false, opts = {}) => {
    const blkMeta = parseFocusMeta(selBranch, blk);
    const base = blkMeta.base;
    const blkOrder = getBlockOrder(blk) ?? 0;
    const blkTwFocusKinds = !blkMeta.hasFv && !blkMeta.hasFocus && !blkMeta.hasFw ? getTwFocusApplyKinds(blk) : new Set();
    const blkHasTwFocusApply = blkTwFocusKinds.size > 0;
    const effBlkSpec = blkHasTwFocusApply ? [blkMeta.spec[0], blkMeta.spec[1] + 1, blkMeta.spec[2]] : blkMeta.spec;
    const blkSubjHasPseudoEl = /(?<!\\)::[a-z-]/i.test(extractSubjectSelector(stripNotPseudo(selBranch)));
    const excludeCandBlk = opts?.excludeCandBlk || null;

    const exactCands = [];
    const narrowerFocusCands = [];
    for (const cand of combinedFocusBlocks) {
      if (!conditionsCover(cand, blk)) continue;
      if (cand === blk || (blk?._origBlk && cand === blk._origBlk)) continue;
      if (excludeCandBlk && (cand === excludeCandBlk || (excludeCandBlk._origBlk && cand === excludeCandBlk._origBlk))) continue;
      const isForcedSrc = Boolean(srcBlk && cand === srcBlk);
      const candOrder = getBlockOrder(cand) ?? 0;
      const layerCmp = compareCascadeLayerOrder(cand, blk);
      const branches = getBorderBranchRecords(cand);
      let bestExact = null;
      let fallbackForced = null;
      const bestNarrowBySubBase = new Map();
      for (const rec of branches) {
        const cbRaw = rec.cbRaw;
        if (
          !blkSubjHasPseudoEl &&
          (rec.subjPseudoEl ?? (rec.subjPseudoEl = /(?<!\\)::[a-z-]/i.test(extractSubjectSelector(stripNotPseudo(cbRaw)))))
        ) {
          continue;
        }
        if (rec.disabled ?? (rec.disabled = /(?:disabled\b|aria-disabled\s*=\s*["']?true)/i.test(cbRaw))) continue;
        if ((blkMeta.hasFv || blkMeta.hasFocus) && (rec.notFv ?? (rec.notFv = /(?<!\\):not\(:focus-visible\)/i.test(cbRaw)))) continue;
        const cbMeta = rec.meta ?? (rec.meta = parseFocusMeta(cbRaw, cand));
        if (!isForcedSrc && focusScan.isPointerGatedCandidate(cbMeta.noNot, blkMeta.hasHover, blkMeta.hasActive)) continue;
        const isBaseRule = !cbMeta.hasFv && !cbMeta.hasFocus && !cbMeta.hasFw;
        const focusCovers =
          (blkMeta.hasFv && (cbMeta.hasFv || cbMeta.hasFocus)) ||
          (blkMeta.hasFocus && (cbMeta.hasFocus || cbMeta.hasFv)) ||
          (blkMeta.hasFw && cbMeta.hasFw) ||
          (blkHasTwFocusApply && (cbMeta.hasFv || cbMeta.hasFocus || (blkTwFocusKinds.has("focus-within") && cbMeta.hasFw)));
        const specCmp = compareSpecificity(cbMeta.spec, effBlkSpec);
        const orderCmp = compareBlockOrder(cand, blk);
        const candWinsNormal = layerCmp > 0 || (layerCmp === 0 && (specCmp > 0 || (specCmp === 0 && orderCmp > 0)));
        const candWinsImportant = layerCmp < 0 || (layerCmp === 0 && (specCmp > 0 || (specCmp === 0 && orderCmp > 0)));
        const item = { cand, cbRaw, cbMeta, candOrder, layerCmp, specCmp, orderCmp, candWinsNormal, candWinsImportant, focusCovers };
        if (
          base &&
          cbMeta.base &&
          (cbMeta.base === base || selectorCoversBranchChain(cbMeta.base, base)) &&
          notClausesCover(cbMeta.notClauses, blkMeta.notClauses) &&
          (isBaseRule || focusCovers)
        ) {
          if (
            !bestExact ||
            item.specCmp > bestExact.specCmp ||
            (item.specCmp === bestExact.specCmp && compareSpecificity(item.cbMeta.spec, bestExact.cbMeta.spec) > 0)
          ) {
            bestExact = item;
          }
        } else if (isForcedSrc && !fallbackForced) {
          fallbackForced = item;
        }
        if (
          !isSubgroupCheck &&
          base &&
          cbMeta.base &&
          cbMeta.base !== base &&
          (focusCovers || isBaseRule) &&
          (candWinsNormal || candWinsImportant) &&
          selectorCoversBranchChain(base, cbMeta.base) &&
          notClausesCover(blkMeta.notClauses, cbMeta.notClauses)
        ) {
          const prev = bestNarrowBySubBase.get(cbMeta.base);
          if (
            !prev ||
            item.specCmp > prev.specCmp ||
            (item.specCmp === prev.specCmp && compareSpecificity(item.cbMeta.spec, prev.cbMeta.spec) > 0)
          ) {
            bestNarrowBySubBase.set(cbMeta.base, item);
          }
        }
      }
      const chosenExact = bestExact || fallbackForced;
      if (chosenExact) exactCands.push(chosenExact);
      for (const nItem of bestNarrowBySubBase.values()) narrowerFocusCands.push(nItem);
    }

    const ascNormalCmp = (a, b) => compareCascadeLayerOrder(a.cand, b.cand) || compareSpecificity(a.cbMeta.spec, b.cbMeta.spec) || compareBlockOrder(a.cand, b.cand);
    const ascImpCmp = (a, b) => -compareCascadeLayerOrder(a.cand, b.cand) || compareSpecificity(a.cbMeta.spec, b.cbMeta.spec) || compareBlockOrder(a.cand, b.cand);

    const inheritedBorder = collectBorderTupleState("");
    const inheritedRing = collectRingTupleState();
    const inheritedInsetRing = collectRingTupleState();
    const inheritedOutline = createOutlineTupleState();
    for (const item of exactCands.filter((x) => !x.candWinsNormal).sort(ascNormalCmp)) {
      collectRuleBorderAndShadowFromRawBody(item.cand.body || "", {
        borderTuple: inheritedBorder,
        ringTuple: inheritedRing,
        insetRingTuple: inheritedInsetRing,
        impFilter: "normal-only",
        allowFocusVariants: true,
        treatFocusMatch: true,
      });
      if (item.cand !== srcBlk) {
        collectOutlineTupleFromRawBody(item.cand.body || "", {
          outlineTuple: inheritedOutline,
          impFilter: "normal-only",
        });
      }
    }

    const overridingBorder = collectBorderTupleState("");
    const overridingRing = collectRingTupleState();
    const overridingInsetRing = collectRingTupleState();
    const overridingOutline = createOutlineTupleState();
    let overridingWinBox = null;
    let overridingPureWinBox = null;
    for (const item of exactCands.filter((x) => x.candWinsNormal).sort(ascNormalCmp)) {
      const { boxDecls } = collectRuleBorderAndShadowFromRawBody(item.cand.body || "", {
        borderTuple: overridingBorder,
        ringTuple: overridingRing,
        insetRingTuple: overridingInsetRing,
        impFilter: "normal-only",
        allowFocusVariants: true,
        treatFocusMatch: true,
      });
      if (item.cand !== srcBlk) {
        collectOutlineTupleFromRawBody(item.cand.body || "", {
          outlineTuple: overridingOutline,
          impFilter: "normal-only",
        });
      }
      for (const bd of boxDecls) {
        if (!bd.imp) overridingWinBox = bd;
        if (!bd.imp && !bd.fromRingFamily) overridingPureWinBox = bd;
      }
    }

    const impBorder = collectBorderTupleState("");
    const impRing = collectRingTupleState();
    const impInsetRing = collectRingTupleState();
    const impOutline = createOutlineTupleState();
    let winBoxImp = null;
    let pureWinBoxImp = null;
    for (const item of [...exactCands].sort(ascImpCmp)) {
      const { boxDecls } = collectRuleBorderAndShadowFromRawBody(item.cand.body || "", {
        borderTuple: impBorder,
        ringTuple: impRing,
        insetRingTuple: impInsetRing,
        impFilter: "important-only",
        candWinsImportant: item.candWinsImportant,
        allowFocusVariants: true,
        treatFocusMatch: true,
      });
      if (item.cand !== srcBlk) {
        collectOutlineTupleFromRawBody(item.cand.body || "", {
          outlineTuple: impOutline,
          impFilter: "important-only",
          candWinsImportant: item.candWinsImportant,
        });
      }
      for (const bd of boxDecls) {
        if (bd.imp) winBoxImp = { ...bd, candWinsImportant: item.candWinsImportant };
        if (bd.imp && !bd.fromRingFamily) pureWinBoxImp = { ...bd, candWinsImportant: item.candWinsImportant };
      }
    }

    const extraOutlineSupSet = new Set(["style", "width", "color"].filter((c) => inheritedOutline[c].state === "invisible"));
    const extraOutlineImpSupSet = new Set(["style", "width", "color"].filter((c) => overridingOutline[c].state === "invisible"));
    let extraOutlineUnrecoverable = false;
    for (const c of ["style", "width", "color"]) {
      if (impOutline[c].state === "invisible") {
        extraOutlineImpSupSet.add(c);
        if (impOutline[c].candWinsImportant) extraOutlineUnrecoverable = true;
      }
    }

    const borderSupSet = new Set(["style", "width", "color"].filter((c) => inheritedBorder[c].state === "invisible"));
    const borderImpSupSet = new Set(["style", "width", "color"].filter((c) => overridingBorder[c].state === "invisible"));
    const borderUnrecovSet = new Set();
    for (const c of ["style", "width", "color"]) {
      if (impBorder[c].state === "invisible") {
        borderImpSupSet.add(c);
        if (impBorder[c].candWinsImportant) borderUnrecovSet.add(c);
      }
    }
    const sideSup = { t: new Set(), r: new Set(), b: new Set(), l: new Set() };
    const sideImpSup = { t: new Set(), r: new Set(), b: new Set(), l: new Set() };
    const sideUnrecov = { t: new Set(), r: new Set(), b: new Set(), l: new Set() };
    for (const sCh of ["t", "r", "b", "l"]) {
      for (const c of ["style", "width", "color"]) {
        if (inheritedBorder.sides[sCh][c].state === "invisible") sideSup[sCh].add(c);
        if (overridingBorder.sides[sCh][c].state === "invisible") sideImpSup[sCh].add(c);
        if (impBorder.sides[sCh][c].state === "invisible") {
          sideImpSup[sCh].add(c);
          if (impBorder.sides[sCh][c].candWinsImportant) sideUnrecov[sCh].add(c);
        }
      }
    }
    const ringSupSet = new Set(["width", "color"].filter((c) => inheritedRing[c].state === "invisible"));
    const ringImpSupSet = new Set(["width", "color"].filter((c) => overridingRing[c].state === "invisible"));
    const ringUnrecovSet = new Set();
    for (const c of ["width", "color"]) {
      if (impRing[c].state === "invisible") {
        ringImpSupSet.add(c);
        if (impRing[c].candWinsImportant) ringUnrecovSet.add(c);
      }
    }
    const insetRingSupSet = new Set(["width", "color"].filter((c) => inheritedInsetRing[c].state === "invisible"));
    const insetRingImpSupSet = new Set(["width", "color"].filter((c) => overridingInsetRing[c].state === "invisible"));
    const insetRingUnrecovSet = new Set();
    for (const c of ["width", "color"]) {
      if (impInsetRing[c].state === "invisible") {
        insetRingImpSupSet.add(c);
        if (impInsetRing[c].candWinsImportant) insetRingUnrecovSet.add(c);
      }
    }
    let boxShadowImportantSuppressed = Boolean((overridingWinBox && !overridingWinBox.vis) || (winBoxImp && !winBoxImp.vis));
    let boxShadowUnrecoverable = Boolean(winBoxImp && !winBoxImp.vis && winBoxImp.candWinsImportant);
    let pureBoxShadowImportantSuppressed = Boolean((overridingPureWinBox && !overridingPureWinBox.vis) || (pureWinBoxImp && !pureWinBoxImp.vis));
    let pureBoxShadowUnrecoverable = Boolean(pureWinBoxImp && !pureWinBoxImp.vis && pureWinBoxImp.candWinsImportant);

    if (!isSubgroupCheck && narrowerFocusCands.length > 0) {
      const refBlk = srcBlk || blk;
      const { suppressedProps: refSupProps, importantSuppressedProps: refImpSupProps } = getBlkOutlineSuppression(refBlk);
      const refHasImpSup = refImpSupProps.length > 0;
      const refOrder = getBlockOrder(refBlk) ?? 0;
      const bySubBase = new Map();
      for (const item of narrowerFocusCands) {
        const list = bySubBase.get(item.cbMeta.base) || [];
        list.push(item);
        bySubBase.set(item.cbMeta.base, list);
      }
      const getRefSpecForSubBase = (subBase) => {
        if (refBlk === blk) return blkMeta.spec;
        let bestSpec = null;
        for (const rb of getBlockBranches(refBlk)) {
          const rbMeta = parseFocusMeta(rb, refBlk);
          if (rbMeta.base && (rbMeta.base === subBase || selectorCoversBranchChain(rbMeta.base, subBase))) {
            if (!bestSpec || compareSpecificity(rbMeta.spec, bestSpec) > 0) bestSpec = rbMeta.spec;
          }
        }
        return bestSpec || blkMeta.spec;
      };
      for (const subItems of bySubBase.values()) {
        const subHasOwnFocus = subItems.some((subItem) => {
          if (!subItem.focusCovers) return false;
          const refLayerCmp = compareCascadeLayerOrder(subItem.cand, refBlk);
          const refSpecCmp = compareSpecificity(subItem.cbMeta.spec, getRefSpecForSubBase(subItem.cbMeta.base));
          const refOrderCmp = compareBlockOrder(subItem.cand, refBlk);
          const subRequireImpOutline = refHasImpSup || refLayerCmp < 0 || (refLayerCmp === 0 && (refSpecCmp < 0 || (refSpecCmp === 0 && refOrderCmp < 0)));
          const subOutlineUnrecov = refHasImpSup && (refLayerCmp > 0 || (refLayerCmp === 0 && (refSpecCmp < 0 || (refSpecCmp === 0 && refOrderCmp <= 0))));
          const subBorderSupp = getBorderSuppressionForRule(subItem.cbRaw, subItem.cand, null, true);
          return hasVisibleFocusIndicator(subItem.cand.body, subItem.cbRaw, {
            ...subBorderSupp,
            srcSuppressedProps: refSupProps,
            suppressedProps: [...new Set([...refSupProps, ...(subBorderSupp.extraOutlineSuppressedProps || [])])],
            importantSuppressedProps: [...new Set([...refImpSupProps, ...(subBorderSupp.extraOutlineImportantSuppressedProps || [])])],
            requireImportantOutlineOnly: subRequireImpOutline,
            outlineUnrecoverable: subOutlineUnrecov || Boolean(subBorderSupp.extraOutlineUnrecoverable),
          });
        });
        if (subHasOwnFocus) continue;

        const subNormBorder = collectBorderTupleState("");
        const subNormRing = collectRingTupleState();
        const subNormInsetRing = collectRingTupleState();
        const subNormOutline = createOutlineTupleState();
        let subNormBox = null;
        let subNormPureBox = null;
        for (const item of [...subItems].sort(ascNormalCmp)) {
          if (!item.candWinsNormal) continue;
          const { boxDecls } = collectRuleBorderAndShadowFromRawBody(item.cand.body || "", {
            borderTuple: subNormBorder,
            ringTuple: subNormRing,
            insetRingTuple: subNormInsetRing,
            impFilter: "normal-only",
            allowFocusVariants: true,
            treatFocusMatch: true,
          });
          if (item.cand !== srcBlk) {
            collectOutlineTupleFromRawBody(item.cand.body || "", {
              outlineTuple: subNormOutline,
              impFilter: "normal-only",
            });
          }
          for (const bd of boxDecls) {
            if (!bd.imp) subNormBox = bd;
            if (!bd.imp && !bd.fromRingFamily) subNormPureBox = bd;
          }
        }
        const subImpBorder = collectBorderTupleState("");
        const subImpRing = collectRingTupleState();
        const subImpInsetRing = collectRingTupleState();
        const subImpOutline = createOutlineTupleState();
        let subImpBox = null;
        let subImpPureBox = null;
        for (const item of [...subItems].sort(ascImpCmp)) {
          const { boxDecls } = collectRuleBorderAndShadowFromRawBody(item.cand.body || "", {
            borderTuple: subImpBorder,
            ringTuple: subImpRing,
            insetRingTuple: subImpInsetRing,
            impFilter: "important-only",
            candWinsImportant: item.candWinsImportant,
            allowFocusVariants: true,
            treatFocusMatch: true,
          });
          if (item.cand !== srcBlk) {
            collectOutlineTupleFromRawBody(item.cand.body || "", {
              outlineTuple: subImpOutline,
              impFilter: "important-only",
              candWinsImportant: item.candWinsImportant,
            });
          }
          for (const bd of boxDecls) {
            if (bd.imp) subImpBox = { ...bd, candWinsImportant: item.candWinsImportant };
            if (bd.imp && !bd.fromRingFamily) subImpPureBox = { ...bd, candWinsImportant: item.candWinsImportant };
          }
        }
        for (const c of ["style", "width", "color"]) {
          if (subNormOutline[c].state === "invisible") extraOutlineImpSupSet.add(c);
          if (subImpOutline[c].state === "invisible") {
            extraOutlineImpSupSet.add(c);
            if (subImpOutline[c].candWinsImportant) extraOutlineUnrecoverable = true;
          }
        }
        for (const c of ["style", "width", "color"]) {
          if (subNormBorder[c].state === "invisible") borderImpSupSet.add(c);
          if (subImpBorder[c].state === "invisible") {
            borderImpSupSet.add(c);
            if (subImpBorder[c].candWinsImportant) borderUnrecovSet.add(c);
          }
          for (const sCh of ["t", "r", "b", "l"]) {
            if (subNormBorder.sides[sCh][c].state === "invisible") sideImpSup[sCh].add(c);
            if (subImpBorder.sides[sCh][c].state === "invisible") {
              sideImpSup[sCh].add(c);
              if (subImpBorder.sides[sCh][c].candWinsImportant) sideUnrecov[sCh].add(c);
            }
          }
        }
        for (const c of ["width", "color"]) {
          if (subNormRing[c].state === "invisible") ringImpSupSet.add(c);
          if (subImpRing[c].state === "invisible") {
            ringImpSupSet.add(c);
            if (subImpRing[c].candWinsImportant) ringUnrecovSet.add(c);
          }
          if (subNormInsetRing[c].state === "invisible") insetRingImpSupSet.add(c);
          if (subImpInsetRing[c].state === "invisible") {
            insetRingImpSupSet.add(c);
            if (subImpInsetRing[c].candWinsImportant) insetRingUnrecovSet.add(c);
          }
        }
        if (subNormBox && !subNormBox.vis) boxShadowImportantSuppressed = true;
        if (subImpBox && !subImpBox.vis) {
          boxShadowImportantSuppressed = true;
          if (subImpBox.candWinsImportant) boxShadowUnrecoverable = true;
        }
        if (subNormPureBox && !subNormPureBox.vis) pureBoxShadowImportantSuppressed = true;
        if (subImpPureBox && !subImpPureBox.vis) {
          pureBoxShadowImportantSuppressed = true;
          if (subImpPureBox.candWinsImportant) pureBoxShadowUnrecoverable = true;
        }
      }
    }

    let boxShadowSuppressedBySrc = false;
    let pureBoxShadowSuppressedBySrc = false;
    let borderSuppressedBySrc = false;
    let ringSuppressedBySrc = false;
    let insetRingSuppressedBySrc = false;
    if (srcBlk && srcBlk !== blk && srcBlk !== blk?._origBlk) {
      const { borderTuple: srcBorder, boxDecls: srcBoxes, ringTuple: srcRing, insetRingTuple: srcInsetRing } = collectRuleBorderAndShadowFromRawBody(srcBlk.body || "", {
        allowFocusVariants: true,
        treatFocusMatch: true,
      });
      borderSuppressedBySrc =
        srcBorder.sawBorder &&
        (["style", "width", "color"].some((c) => srcBorder[c].state === "invisible") ||
          ["t", "r", "b", "l"].some((sCh) => ["style", "width", "color"].some((c) => srcBorder.sides[sCh][c].state === "invisible")));
      let srcWinBox = null;
      let srcPureWinBox = null;
      for (const bd of srcBoxes) {
        if (!srcWinBox || bd.imp || !srcWinBox.imp) srcWinBox = bd;
        if (!bd.fromRingFamily && (!srcPureWinBox || bd.imp || !srcPureWinBox.imp)) srcPureWinBox = bd;
      }
      boxShadowSuppressedBySrc = Boolean(srcWinBox && !srcWinBox.vis);
      pureBoxShadowSuppressedBySrc = Boolean(srcPureWinBox && !srcPureWinBox.vis);
      ringSuppressedBySrc = srcRing.saw && ["width", "color"].some((c) => srcRing[c].state === "invisible");
      insetRingSuppressedBySrc = srcInsetRing.saw && ["width", "color"].some((c) => srcInsetRing[c].state === "invisible");
    }
    return {
      borderSuppressedProps: [...borderSupSet],
      borderImportantSuppressedProps: [...borderImpSupSet],
      borderUnrecoverableProps: [...borderUnrecovSet],
      borderSideSuppressed: { t: [...sideSup.t], r: [...sideSup.r], b: [...sideSup.b], l: [...sideSup.l] },
      borderSideImportantSuppressed: { t: [...sideImpSup.t], r: [...sideImpSup.r], b: [...sideImpSup.b], l: [...sideImpSup.l] },
      borderSideUnrecoverable: { t: [...sideUnrecov.t], r: [...sideUnrecov.r], b: [...sideUnrecov.b], l: [...sideUnrecov.l] },
      ringSuppressedProps: [...ringSupSet],
      ringImportantSuppressedProps: [...ringImpSupSet],
      ringUnrecoverableProps: [...ringUnrecovSet],
      insetRingSuppressedProps: [...insetRingSupSet],
      insetRingImportantSuppressedProps: [...insetRingImpSupSet],
      insetRingUnrecoverableProps: [...insetRingUnrecovSet],
      boxShadowImportantSuppressed,
      boxShadowUnrecoverable,
      boxShadowSuppressedBySrc,
      pureBoxShadowImportantSuppressed,
      pureBoxShadowUnrecoverable,
      pureBoxShadowSuppressedBySrc,
      borderSuppressedBySrc,
      ringSuppressedBySrc,
      insetRingSuppressedBySrc,
      extraOutlineSuppressedProps: [...extraOutlineSupSet],
      extraOutlineImportantSuppressedProps: [...extraOutlineImpSupSet],
      extraOutlineUnrecoverable,
    };
  };
  return { getBorderSuppressionForRule };
}

// createFocusSafetyChecker helpers: :not(:focus-visible) guards, sibling focus-visible rules, item highlight rules,
// ancestor segments and pointer-gated candidates.
function createFocusSiblingRules(focusScan) {
  const { collapseFocusFv, combinedFocusBlocks, compareCascadeLayerOrder, computeScopedSpecificity, conditionsCover, externalBlockSet, getBlkOutlineSuppression, getBlockBranches, getBlockOrder, getBorderSuppressionForRule, hasTwFocusApply, hasVisibleBackgroundDecl, normSel, notClausesCover, parseFocusMeta, selectorCoversBranchChain, splitSelectorCompounds } = focusScan;
  const replaceFocusOutsideNot = (part, repSuffix) => {
    const str = String(part || "");
    let out = "";
    let i = 0, q = null;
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
  const isBranchGuardedNotFocusVisible = (sel) => {
    if (/(?<!\\):focus-visible(?![a-z-])/i.test(stripNotPseudo(sel))) return false;
    const comps = splitSelectorCompounds(sel);
    const focusComps = comps.filter((c) => /(?<!\\):focus(?![a-z-])/i.test(stripNotPseudo(c)));
    if (focusComps.length === 0) return /(?<!\\):not\(\s*:focus(?:-visible|-within)?\s*\)/i.test(extractSubjectSelector(sel));
    return focusComps.every((c) => /(?<!\\):not\(\s*:focus(?:-visible|-within)?\s*\)/i.test(c));
  };
  // C2: per-branch facts about a candidate rule that do not depend on the rule being checked. They were recomputed for
  // every (rule, candidate) pair; now once per selector text (+ scoped flag), with the lazy fields filled on first use.
  const siblingBranchRecordMemo = [new Map(), new Map()];
  const getSiblingBranchRecords = (other) => {
    const selText = other.resolvedSelector || other.selector || "";
    const memo = typeof selText === "string" ? siblingBranchRecordMemo[other?.isScoped ? 1 : 0] : null;
    let recs = memo ? memo.get(selText) : undefined;
    if (!recs) {
      recs = getBlockBranches(other).map((rawOs) => {
        const rawOsTrim = rawOs.trim();
        return {
          rawOsSpec: computeScopedSpecificity(rawOsTrim, other),
          exp: expandTopLevelIsWhereBranches(rawOsTrim).map((os) => {
            const trimSel = os.trim();
            return { trimSel, guarded: isBranchGuardedNotFocusVisible(trimSel), normTrim: null, disabled: null, subjPseudoEl: null, meta: null };
          }),
        };
      });
      if (memo) memo.set(selText, recs);
    }
    return recs;
  };
  const hasBranchSiblingFocusVisible = (p, blk = null, specOverride = null) => {
    const rawSubj = extractSubjectSelector(p);
    const pSubj = stripNotPseudo(rawSubj);
    const pNoNot = stripNotPseudo(p);
    const pMeta = parseFocusMeta(p, blk);
    const subjHasExt = extractTopLevelHasFocusArgs(pSubj);
    const rawSubjHasExt = extractTopLevelHasFocusArgs(rawSubj);
    const hasSubjDescHasFocus =
      subjHasExt.hasFocusArgs.length > 0 &&
      !/(?<!\\):focus(?:-visible|-within)?(?![a-z-])/i.test(subjHasExt.outsideHasStr) &&
      subjHasExt.hasFocusArgs.every((arg) => isHasFocusDescendantOnly(arg));
    const hasSubjFw = /(?<!\\):focus-within(?![a-z-])/i.test(subjHasExt.outsideHasStr);
    const hasFvInBranch = /(?<!\\):focus-visible(?![a-z-])/i.test(pNoNot);
    const hasSubjFv = /(?<!\\):focus-visible(?![a-z-])/i.test(pSubj);
    const hasSubjFocus = /(?<!\\):focus(?![a-z-])/i.test(pSubj) && !hasSubjFv;
    const hasFocusInBranch = /(?<!\\):focus(?![a-z-])/i.test(pNoNot) && !hasFvInBranch;
    const isPlainFocus = hasFocusInBranch;
    const hasAncestorFocus =
      (hasFvInBranch && !hasSubjFv) ||
      (hasFocusInBranch && !/(?<!\\):focus(?![a-z-])/i.test(pSubj)) ||
      /(?<!\\):focus-within(?![a-z-])/i.test(pNoNot) ||
      hasSubjDescHasFocus;
    const allowBaseCoverage = !hasAncestorFocus;
    const pSubjHasPseudoEl = /(?<!\\)::[a-z-]/i.test(pSubj);
    const prefixPart = p.slice(0, p.length - rawSubj.length);
    const targetSel = collapseFocusFv(
      hasFvInBranch
        ? p.trim()
        : hasSubjFocus
        ? `${prefixPart}${rawSubj.replace(/(?<!\\):focus(?![a-z-])/gi, ":focus-visible")}`
        : hasFocusInBranch
        ? `${replaceFocusOutsideNot(prefixPart, ":focus-visible")}${rawSubj}`
        : hasSubjFw
        ? p.trim()
        : `${p.replace(/(?<!\\):focus(?:-visible)?\s*$/i, "").trim()}:focus-visible`
    );
    const targetPlainFocusSel = hasFocusInBranch
      ? collapseFocusFv(p.trim())
      : !hasFvInBranch && !hasSubjFw && !hasSubjDescHasFocus
      ? collapseFocusFv(`${p.replace(/(?<!\\):focus(?:-visible)?\s*$/i, "").trim()}:focus`)
      : hasFvInBranch && hasSubjFv
      ? collapseFocusFv(`${prefixPart}${rawSubj.replace(/(?<!\\):focus-visible(?![a-z-])/gi, ":focus")}`)
      : null;
    const hasAncestorPlainFocus =
      /(?<!\\):focus(?![a-z-])/i.test(stripNotPseudo(prefixPart)) &&
      !/(?<!\\):focus-visible(?![a-z-])/i.test(stripNotPseudo(prefixPart));
    const fwPrefix = hasAncestorPlainFocus ? replaceFocusOutsideNot(prefixPart, ":focus-visible") : prefixPart;
    const targetFocusWithinSel =
      hasSubjDescHasFocus && rawSubjHasExt.outsideHasStr.trim()
        ? collapseFocusFv(`${fwPrefix}${rawSubjHasExt.outsideHasStr.trim()}:focus-within`)
        : null;
    const { suppressedProps, importantSuppressedProps } = getBlkOutlineSuppression(blk);
    const blkHasTwFocusApply = !pMeta.hasFv && !pMeta.hasFocus && !pMeta.hasFw && hasTwFocusApply(blk);
    const effPSpec = specOverride || (blkHasTwFocusApply ? [pMeta.spec[0], pMeta.spec[1] + 1, pMeta.spec[2]] : pMeta.spec);
    const blkOrder = getBlockOrder(blk);
    const blkHasImportantSup = importantSuppressedProps.length > 0;
    const directCovered = combinedFocusBlocks.some((other) => {
      if (other === blk) return false;
      if (!conditionsCover(other, blk)) return false;
      const layerCmp = compareCascadeLayerOrder(other, blk);
      const isOtherExternal = externalBlockSet.has(other);
      const otherOrder = getBlockOrder(other);
      const otherHasTwFocus = allowBaseCoverage && hasTwFocusApply(other);
      const isEarlierOnSameLayer =
        layerCmp === 0 &&
        ((otherOrder !== null && blkOrder !== null && otherOrder <= blkOrder) || isOtherExternal);
      return getSiblingBranchRecords(other).some(({ rawOsSpec, exp }) => {
        return exp.some((rec) => {
          const trimSel = rec.trimSel;
          if (rec.guarded) return false;
          const normTrim = rec.normTrim ?? (rec.normTrim = collapseFocusFv(trimSel));
          let effOtherSpec = null;
          let applyFocusOnly = false;
          let matchedWrapperFw = false;
          if (
            normTrim === targetSel ||
            (targetFocusWithinSel && normTrim === targetFocusWithinSel) ||
            (targetPlainFocusSel && normTrim === targetPlainFocusSel)
          ) {
            effOtherSpec = rawOsSpec;
            matchedWrapperFw = Boolean(
              (targetFocusWithinSel && normTrim === targetFocusWithinSel) ||
              (hasSubjFw && normTrim === targetSel)
            );
          } else if (allowBaseCoverage && pMeta.base) {
            if (rec.disabled ?? (rec.disabled = /(?:disabled\b|aria-disabled\s*=\s*["']?true)/i.test(trimSel))) return false;
            if (
              !pSubjHasPseudoEl &&
              (rec.subjPseudoEl ?? (rec.subjPseudoEl = /(?<!\\)::[a-z-]/i.test(extractSubjectSelector(stripNotPseudo(trimSel)))))
            ) {
              return false;
            }
            const osMeta = rec.meta ?? (rec.meta = parseFocusMeta(trimSel, other));
            if (isPointerGatedCandidate(osMeta.noNot, pMeta.hasHover, pMeta.hasActive)) return false;
            if (
              !osMeta.base ||
              (osMeta.base !== pMeta.base && !selectorCoversBranchChain(osMeta.base, pMeta.base)) ||
              !notClausesCover(osMeta.notClauses, pMeta.notClauses)
            ) {
              return false;
            }
            if (osMeta.hasFv || osMeta.hasFocus) {
              effOtherSpec = rawOsSpec;
            } else if (otherHasTwFocus && !osMeta.hasFv && !osMeta.hasFocus && !osMeta.hasFw) {
              effOtherSpec = [rawOsSpec[0], rawOsSpec[1] + 1, rawOsSpec[2]];
              applyFocusOnly = true;
            } else {
              return false;
            }
          } else {
            return false;
          }
          const specCmp = compareSpecificity(effOtherSpec, effPSpec);
          const otherLosesNormalOutline = layerCmp < 0 || (layerCmp === 0 && (specCmp < 0 || (specCmp === 0 && isEarlierOnSameLayer)));
          const otherLosesImpOutline = layerCmp > 0 || (layerCmp === 0 && (specCmp < 0 || (specCmp === 0 && isEarlierOnSameLayer)));
          const outlineUnrecoverable = blkHasImportantSup && otherLosesImpOutline;
          const requireImportantOutlineOnly = !blkHasImportantSup && otherLosesNormalOutline;
          const bSupp = getBorderSuppressionForRule(trimSel, other, blk);
          return hasVisibleFocusIndicator(other.body, trimSel, {
            ...bSupp,
            srcSuppressedProps: suppressedProps,
            suppressedProps: [...new Set([...suppressedProps, ...(bSupp.extraOutlineSuppressedProps || [])])],
            importantSuppressedProps: [...new Set([...importantSuppressedProps, ...(bSupp.extraOutlineImportantSuppressedProps || [])])],
            requireImportantOutlineOnly,
            outlineUnrecoverable: outlineUnrecoverable || Boolean(bSupp.extraOutlineUnrecoverable),
            ...(matchedWrapperFw ? { forWrapperChildFocus: true } : {}),
            ...(applyFocusOnly ? { applyFocusOnly: true } : {}),
          });
        });
      });
    });
    if (directCovered) return true;
    if (!specOverride) {
      const expandedBranches = expandTopLevelIsWhereBranches(p);
      if (expandedBranches.length > 1 || (expandedBranches.length === 1 && expandedBranches[0] !== p)) {
        return expandedBranches.every((subP) => hasBranchSiblingFocusVisible(subP, blk, effPSpec));
      }
    }
    return false;
  };
  const hasBranchItemHighlightRule = (p, blk = null) => {
    const pSubjNoNot = stripNotPseudo(extractSubjectSelector(p));
    const isSelfDataFocus = DATA_FOCUS_ATTR_RE.test(pSubjNoNot);
    const pNorm = normSel(p);
    const base = p.replace(/(?<!\\):focus(?:-visible)?\s*$/i, "").trim();
    const normBase = base ? normSel(base) : "";
    if (!base && !isSelfDataFocus) return false;
    const baseVariants = normBase ? [normBase] : [];
    const focusRingTargets = new Set(
      baseVariants.flatMap((bv) => [
        `${bv}[data-focus-visible]`,
        `${bv}[data-focus-visible="true"]`,
        `${bv}[data-focus-visible='true']`,
        `${bv}[data-focus-visible=true]`,
      ])
    );
    const itemHighlightTargets = new Set(
      baseVariants.flatMap((bv) => [
        `${bv}[data-highlighted]`,
        `${bv}[data-focused]`,
        `${bv}[data-focused="true"]`,
        `${bv}[data-focused='true']`,
        `${bv}[data-focused=true]`,
        `${bv}[aria-selected="true"]`,
        `${bv}[aria-selected='true']`,
      ])
    );
    const { suppressedProps, importantSuppressedProps } = getBlkOutlineSuppression(blk);
    const effPSpec = computeScopedSpecificity(p, blk);
    const blkOrder = getBlockOrder(blk);
    const blkHasImportantSup = importantSuppressedProps.length > 0;
    return combinedFocusBlocks.some((other) => {
      if (other === blk || !conditionsCover(other, blk)) return false;
      const layerCmp = compareCascadeLayerOrder(other, blk);
      const isOtherExternal = externalBlockSet.has(other);
      const otherOrder = getBlockOrder(other);
      const isEarlierOnSameLayer =
        layerCmp === 0 &&
        ((otherOrder !== null && blkOrder !== null && otherOrder <= blkOrder) || isOtherExternal);
      return getBlockBranches(other).some((os) => {
        const trimSel = os.trim();
        const normTrim = normSel(trimSel);
        const isRingTarget =
          focusRingTargets.has(normTrim) || (isSelfDataFocus && normTrim === pNorm);
        const isItemTarget = itemHighlightTargets.has(normTrim);
        if (!isRingTarget && !isItemTarget) return false;
        const effOtherSpec = computeScopedSpecificity(trimSel, other);
        const specCmp = compareSpecificity(effOtherSpec, effPSpec);
        const otherLosesNormalOutline = layerCmp < 0 || (layerCmp === 0 && (specCmp < 0 || (specCmp === 0 && isEarlierOnSameLayer)));
        const otherLosesImpOutline = layerCmp > 0 || (layerCmp === 0 && (specCmp < 0 || (specCmp === 0 && isEarlierOnSameLayer)));
        const outlineUnrecoverable = blkHasImportantSup && otherLosesImpOutline;
        const requireImportantOutlineOnly = !blkHasImportantSup && otherLosesNormalOutline;
        const bSupp = getBorderSuppressionForRule(trimSel, other, blk);
        const hasFocusVis = hasVisibleFocusIndicator(other.body, isItemTarget ? "" : trimSel, {
          ...(isItemTarget ? { treatAsFocusSelector: true } : {}),
          ...bSupp,
          srcSuppressedProps: suppressedProps,
          suppressedProps: [...new Set([...suppressedProps, ...(bSupp.extraOutlineSuppressedProps || [])])],
          importantSuppressedProps: [...new Set([...importantSuppressedProps, ...(bSupp.extraOutlineImportantSuppressedProps || [])])],
          requireImportantOutlineOnly,
          outlineUnrecoverable: outlineUnrecoverable || Boolean(bSupp.extraOutlineUnrecoverable),
        });
        return hasFocusVis || (isItemTarget && hasVisibleBackgroundDecl(other.body));
      });
    });
  };
  const extractTrueAncestorSegments = (selBranch) => {
    const segs = [];
    const combs = [];
    let paren = 0;
    let br = 0;
    let quote = null;
    let segStart = 0;
    let i = 0;
    const str = String(selBranch || "").trim();
    while (i < str.length) {
      const ch = str[i];
      if (quote) {
        if (ch === "\\" && i + 1 < str.length) i += 2;
        else {
          if (ch === quote) quote = null;
          i++;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        i++;
        continue;
      }
      if (ch === "(") paren++;
      else if (ch === ")") paren = Math.max(0, paren - 1);
      else if (ch === "[") br++;
      else if (ch === "]") br = Math.max(0, br - 1);
      else if (paren === 0 && br === 0 && /[\s>~+]/.test(ch)) {
        const piece = str.slice(segStart, i).trim();
        let comb = " ";
        while (i < str.length && /[\s>~+]/.test(str[i])) {
          if (str[i] === ">" || str[i] === "+" || str[i] === "~") comb = str[i];
          i++;
        }
        if (piece) {
          segs.push(piece);
          combs.push(comb);
        }
        segStart = i;
        continue;
      }
      i++;
    }
    const tail = str.slice(segStart).trim();
    if (tail) segs.push(tail);
    const ancestors = [];
    for (let k = segs.length - 2; k >= 0; k--) {
      if (combs[k] === "+" || combs[k] === "~") continue;
      ancestors.push(segs[k]);
    }
    if (ancestors.length >= 2 && combs.every((c) => c === " " || c === ">")) {
      ancestors.unshift(segs.slice(0, -1).join(" "));
    }
    return ancestors;
  };

  const isPointerGatedCandidate = (cleanS, pHasHover, pHasActive) => {
    const s = String(cleanS || "");
    if (!/(?<!\\):(?:hover|active)(?![a-zA-Z0-9_-])/i.test(s)) return false;
    if (!/:(?:is|where)\(/i.test(s)) {
      return (
        (!pHasHover && /(?<!\\):hover(?![a-zA-Z0-9_-])/i.test(s)) ||
        (!pHasActive && /(?<!\\):active(?![a-zA-Z0-9_-])/i.test(s))
      );
    }
    let outer = "";
    const wrapperInners = [];
    let q = null;
    let br = 0;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (q) {
        outer += ch;
        if (ch === "\\" && i + 1 < s.length) outer += s[++i];
        else if (ch === q) q = null;
        continue;
      }
      if (ch === "\\") {
        outer += ch;
        if (i + 1 < s.length) outer += s[++i];
        continue;
      }
      if (ch === '"' || ch === "'") { q = ch; outer += ch; continue; }
      if (ch === "[") { br++; outer += ch; continue; }
      if (ch === "]" && br > 0) { br--; outer += ch; continue; }
      if (br === 0 && ch === ":") {
        const wm = /^:(?:is|where)\(/i.exec(s.slice(i, i + 8));
        if (wm) {
          const openP = i + wm[0].length - 1;
          let d = 1;
          let pq = null;
          let pbr = 0;
          let k = openP + 1;
          while (k < s.length && d > 0) {
            const pc = s[k];
            if (pq) {
              if (pc === "\\" && k + 1 < s.length) k++;
              else if (pc === pq) pq = null;
            } else if (pc === "\\" && k + 1 < s.length) {
              k++;
            } else if (pc === '"' || pc === "'") {
              pq = pc;
            } else if (pc === "[") {
              pbr++;
            } else if (pc === "]" && pbr > 0) {
              pbr--;
            } else if (pbr === 0) {
              if (pc === "(") d++;
              else if (pc === ")") d--;
            }
            k++;
          }
          if (d === 0) {
            wrapperInners.push(s.slice(openP + 1, k - 1));
            i = k - 1;
            continue;
          }
        }
      }
      outer += ch;
    }
    if (
      (!pHasHover && /(?<!\\):hover(?![a-zA-Z0-9_-])/i.test(outer)) ||
      (!pHasActive && /(?<!\\):active(?![a-zA-Z0-9_-])/i.test(outer))
    ) {
      return true;
    }
    for (const inner of wrapperInners) {
      const branches = splitTopLevelCommas(inner).map((b) => b.trim()).filter(Boolean);
      if (branches.length === 0) continue;
      const focusBranches = branches.filter((b) => /(?<!\\):focus(?:-visible|-within)?(?![a-z-])/i.test(b));
      const checkSet = focusBranches.length > 0 ? focusBranches : branches;
      if (checkSet.every((b) => isPointerGatedCandidate(b, pHasHover, pHasActive))) {
        return true;
      }
    }
    return false;
  };

  return { isBranchGuardedNotFocusVisible, hasBranchSiblingFocusVisible, hasBranchItemHighlightRule, extractTrueAncestorSegments, isPointerGatedCandidate };
}

// createFocusSafetyChecker helpers: parent :focus-within indicators and target-only safe selectors.
function createFocusAncestorRules(focusScan) {
  const { combinedFocusBlocks, compareCascadeLayerOrder, conditionsCover, externalBlocks, extractTrueAncestorSegments, getBlkOutlineSuppression, getBlockBranches, getBlockOrder, getBorderSuppressionForRule, isPointerGatedCandidate, normSel } = focusScan;
  const hasBranchParentFocusWithin = (p, blk = null) => {
    const pClean = stripNotPseudo(p);
    const pHasHover = isPointerGatedCandidate(pClean, false, true);
    const pHasActive = isPointerGatedCandidate(pClean, true, false);
    const extractHasArgs = (selStr) => {
      const args = [];
      let searchPos = 0;
      while (searchPos < selStr.length) {
        const sub = selStr.slice(searchPos);
        const hm = /:has\(/i.exec(sub);
        if (!hm) break;
        const openIdx = searchPos + hm.index + hm[0].length - 1;
        let depth = 1;
        let k = openIdx + 1;
        let q = null;
        while (k < selStr.length && depth > 0) {
          const c = selStr[k];
          if (q) {
            if (c === "\\" && k + 1 < selStr.length) k++;
            else if (c === q) q = null;
          } else if (c === '"' || c === "'") q = c;
          else if (c === "(") depth++;
          else if (c === ")") depth--;
          k++;
        }
        if (depth === 0) args.push(selStr.slice(openIdx + 1, k - 1));
        searchPos = k;
      }
      return args;
    };
    const hasArgCoversSubject = (hasArg, targetSel, allowUniversal = true) => {
      for (const br of splitTopLevelCommas(hasArg)) {
        const trimBr = br.trim();
        if (isPointerGatedCandidate(trimBr, pHasHover, pHasActive)) continue;
        if (!/(?<!\\):focus(?:-visible)?(?![a-zA-Z0-9_-])/i.test(trimBr)) continue;
        const brSubjectRaw = extractSubjectSelector(trimBr);
        if (!/(?<!\\):focus(?:-visible)?(?![a-zA-Z0-9_-])/i.test(brSubjectRaw)) continue;
        const bareFocusBr = trimBr.replace(/(?<!\\):focus(?:-visible)?(?![a-zA-Z0-9_-])/gi, "").trim();
        const withoutComb = bareFocusBr.replace(/^[>+~\s]+/, "").trim();
        if (allowUniversal && (!withoutComb || withoutComb === "*")) return true;
        if (targetSel && withoutComb && withoutComb !== "*") {
          const brSubjNoFocus = normalizeCssSelectorCase(
            brSubjectRaw.replace(/(?<!\\):focus(?:-visible)?(?![a-zA-Z0-9_-])/gi, "")
          );
          if (branchSubjectsCoversTarget(brSubjNoFocus, targetSel)) return true;
        }
      }
      return false;
    };
    const bareBase = normalizeCssSelectorCase(p.replace(/(?<!\\):focus(?:-visible)?\s*$/i, ""));
    if (bareBase && /[.#\[]/.test(bareBase)) {
      if (
        combinedFocusBlocks.some(
          (other) =>
            conditionsCover(other, blk) &&
            getBlockBranches(other).some((rawOs) =>
              expandTopLevelIsWhereBranches(rawOs.trim()).some((os) => {
                const s = os.trim();
                const cleanS = stripNotPseudo(s);
                if (isPointerGatedCandidate(cleanS, pHasHover, pHasActive)) return false;
                const topNoHas = cleanS.replace(/:has\([^;]*\)/gi, "");
                if (isPointerGatedCandidate(topNoHas, pHasHover, pHasActive)) return false;
                const hasArgs = extractHasArgs(extractSubjectSelector(cleanS));
                return (
                  hasArgs.length > 0 &&
                  hasArgs.some((ha) => hasArgCoversSubject(ha, bareBase, false)) &&
                  hasVisibleFocusIndicator(other.body, s, {
                    forWrapperChildFocus: true,
                    ...getBorderSuppressionForRule(s, other, blk),
                  })
                );
              })
            )
        )
      ) {
        return true;
      }
    }
    const ancestors = extractTrueAncestorSegments(p);
    if (ancestors.length === 0) return false;
    const stripWrapperHas = (selStr) => {
      const s0 = String(selStr || "");
      let out = "";
      let si = 0;
      while (si < s0.length) {
        if (s0.slice(si, si + 5).toLowerCase() === ":has(") {
          let d = 1;
          let sq = null;
          let k = si + 5;
          while (k < s0.length && d > 0) {
            const c = s0[k];
            if (sq) {
              if (c === "\\" && k + 1 < s0.length) k++;
              else if (c === sq) sq = null;
            } else if (c === '"' || c === "'") sq = c;
            else if (c === "(") d++;
            else if (c === ")") d--;
            k++;
          }
          if (d === 0) {
            si = k;
            continue;
          }
        }
        out += s0[si];
        si++;
      }
      return out;
    };
    const subjectCore = normalizeCssSelectorCase(
      extractSubjectSelector(p).replace(/(?<!\\):focus(?:-visible)?(?![a-zA-Z0-9_-])/gi, "")
    );
    return combinedFocusBlocks.some(
      (other) =>
        conditionsCover(other, blk) &&
        getBlockBranches(other).some((rawOs) =>
          expandTopLevelIsWhereBranches(rawOs.trim()).some((os) => {
            const s = os.trim();
            const cleanS = stripNotPseudo(s);
            if (isPointerGatedCandidate(cleanS, pHasHover, pHasActive)) return false;
            const cleanSubj = extractSubjectSelector(cleanS);
            const hasFocusWithin = /(?<!\\):focus-within(?![a-zA-Z0-9_-])/i.test(cleanSubj);
            const hasFocusHas = /:has\(/i.test(cleanSubj);
            if (!hasFocusWithin && !hasFocusHas) return false;
            const wrapHostBase = normalizeCssSelectorCase(
              stripWrapperHas(cleanSubj).replace(/(?<!\\):focus(?:-visible|-within)?(?![a-zA-Z0-9_-])/gi, "")
            );
            if (!wrapHostBase || !ancestors.some((anc) => branchSubjectsCoversTarget(wrapHostBase, anc))) {
              return false;
            }
            if (
              !hasVisibleFocusIndicator(other.body, s, {
                forWrapperChildFocus: true,
                ...getBorderSuppressionForRule(s, other, blk),
              })
            ) {
              return false;
            }
            if (hasFocusWithin) return true;
            return extractHasArgs(cleanSubj).some((ha) => hasArgCoversSubject(ha, subjectCore));
          })
        )
    );
  };
  const isBranchTargetOnlySafe = (p, blk = null, allowHasWrapper = true) => {
    const pClean = stripNotPseudo(p);
    const pHasHover = isPointerGatedCandidate(pClean, false, true);
    const pHasActive = isPointerGatedCandidate(pClean, true, false);
    const selfWrapRe = allowHasWrapper
      ? /(?<!\\)(?::focus-within(?![a-z-])|:has\(\s*(?:[>*]\s*)*:focus(?:-visible)?\s*\))/i
      : /(?<!\\):focus-within(?![a-z-])/i;
    if (
      selfWrapRe.test(pClean) &&
      !isPointerGatedCandidate(pClean, pHasHover, pHasActive) &&
      blk &&
      hasVisibleFocusIndicator(blk.body || "", p, {
        ignoreApplyOutline: true,
        forWrapperChildFocus: true,
        ...getBorderSuppressionForRule(p, blk, null),
      })
    ) {
      return true;
    }
    const pSubj = stripNotPseudo(extractSubjectSelector(p));
    const isFocusOrFvSubj = /(?<!\\):focus(?:-visible)?(?![a-z-])/i.test(pSubj);
    const { suppressedProps, importantSuppressedProps, hasApplyFocusOrFvRemoval } = getBlkOutlineSuppression(blk);
    const base = normSel(p.replace(/(?<!\\):focus(?:-visible)?\s*$/i, ""));
    if (!base) return false;
    const escBase = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const wrapPat = allowHasWrapper
      ? `^${escBase}(?::focus-within\\b|:has\\(\\s*(?:[>*]\\s*)*:focus(?:-visible)?\\s*\\))$`
      : `^${escBase}:focus-within\\b$`;
    const wrapRe = new RegExp(wrapPat);
    const blkOrder = getBlockOrder(blk);
    const blkHasImportantSup = importantSuppressedProps.length > 0;
    const externalSet = new Set(Array.isArray(externalBlocks) ? externalBlocks : []);
    return combinedFocusBlocks.some(
      (other) => {
        if (!conditionsCover(other, blk)) return false;
        const layerCmp = compareCascadeLayerOrder(other, blk);
        const isOtherExternal = externalSet.has(other);
        const otherOrder = getBlockOrder(other);
        const sameLayerEarlier =
          layerCmp === 0 &&
          !isOtherExternal &&
          (isFocusOrFvSubj || hasApplyFocusOrFvRemoval) &&
          otherOrder !== null &&
          blkOrder !== null &&
          otherOrder <= blkOrder;
        const outlineUnrecoverable = blkHasImportantSup && (layerCmp > 0 || sameLayerEarlier);
        const requireImportantOutlineOnly = !blkHasImportantSup && (layerCmp < 0 || sameLayerEarlier);
        return getBlockBranches(other).some((rawOs) =>
          expandTopLevelIsWhereBranches(rawOs.trim()).some((os) => {
            const s = os.trim();
            const cleanS = stripNotPseudo(s);
            if (isPointerGatedCandidate(cleanS, pHasHover, pHasActive)) return false;
            return (
              wrapRe.test(normSel(cleanS)) &&
              hasVisibleFocusIndicator(other.body, s, {
                srcSuppressedProps: suppressedProps,
                suppressedProps,
                importantSuppressedProps,
                requireImportantOutlineOnly,
                outlineUnrecoverable,
                forWrapperChildFocus: true,
                ...getBorderSuppressionForRule(s, other, blk),
              })
            );
          })
        );
      }
    );
  };
  return { hasBranchParentFocusWithin, isBranchTargetOnlySafe };
}

export function createFocusSafetyChecker(cssBlocks, externalBlocks = []) {
  const combinedFocusBlocks = [...cssBlocks, ...(Array.isArray(externalBlocks) ? externalBlocks : [])];
  const externalBlockSet = new Set(Array.isArray(externalBlocks) ? externalBlocks : []);
  const externalOrderMap = new Map();
  if (Array.isArray(externalBlocks)) {
    externalBlocks.forEach((b, idx) => externalOrderMap.set(b, idx + 1));
  }
  const compareCascadeLayerOrder = createCascadeLayerComparator([
    ...(Array.isArray(externalBlocks) ? externalBlocks : []),
    ...cssBlocks,
  ]);
  // Per-checker state for the rule-group factories below; every property is set once here or by a factory.
  const focusScan = { cssBlocks, externalBlocks, combinedFocusBlocks, externalBlockSet, externalOrderMap, compareCascadeLayerOrder };
  Object.assign(focusScan, createFocusSelectorHelpers(focusScan));
  const { SKIP_FOCUS_RE, WRAPPER_FOCUS_RE, computeScopedSpecificity } = focusScan;
  Object.assign(focusScan, createBorderSuppressionResolver(focusScan));
  const { getBorderSuppressionForRule } = focusScan;
  Object.assign(focusScan, createFocusSiblingRules(focusScan));
  const { isBranchGuardedNotFocusVisible, hasBranchSiblingFocusVisible, hasBranchItemHighlightRule } = focusScan;
  Object.assign(focusScan, createFocusAncestorRules(focusScan));
  const { hasBranchParentFocusWithin, isBranchTargetOnlySafe } = focusScan;
  const checker = (selStr, blk = null, opts = {}) => {
    const parts = splitTopLevelCommas(selStr);
    if (parts.length === 0) return false;
    if (opts && opts.targetOnly) {
      return parts.every((p) => isBranchTargetOnlySafe(p, blk, true));
    }
    return parts.every((p) => {
      const rawSubj = extractSubjectSelector(p);
      const pSubj = stripNotPseudo(rawSubj);
      const hasDirectFvOnSubj = /(?<!\\):focus-visible(?![a-z-])/i.test(pSubj);
      if (isBranchGuardedNotFocusVisible(p) || SKIP_FOCUS_RE.test(p)) {
        return true;
      }
      if (!hasDirectFvOnSubj && WRAPPER_FOCUS_RE.test(rawSubj)) return true;
      if (!hasDirectFvOnSubj && isBranchTargetOnlySafe(p, blk, false)) return true;
      if (hasBranchSiblingFocusVisible(p, blk)) return true;
      if (hasBranchParentFocusWithin(p, blk)) return true;
      if (hasBranchItemHighlightRule(p, blk)) return true;
      return false;
    });
  };
  checker.getBorderSuppression = (selStr, blk = null, srcBlk = null, opts = {}) => {
    const parts = splitTopLevelCommas(selStr);
    if (parts.length === 0) {
      return {
        borderSuppressedProps: [],
        borderImportantSuppressedProps: [],
        borderUnrecoverableProps: [],
        boxShadowImportantSuppressed: false,
        boxShadowUnrecoverable: false,
        boxShadowSuppressedBySrc: false,
        borderSuppressedBySrc: false,
        extraOutlineSuppressedProps: [],
        extraOutlineImportantSuppressedProps: [],
        extraOutlineUnrecoverable: false,
      };
    }
    const supSet = new Set();
    const impSet = new Set();
    const unrecovSet = new Set();
    const sideSup = { t: new Set(), r: new Set(), b: new Set(), l: new Set() };
    const sideImpSup = { t: new Set(), r: new Set(), b: new Set(), l: new Set() };
    const sideUnrecov = { t: new Set(), r: new Set(), b: new Set(), l: new Set() };
    const ringSup = new Set();
    const ringImpSup = new Set();
    const ringUnrecov = new Set();
    const insetRingSup = new Set();
    const insetRingImpSup = new Set();
    const insetRingUnrecov = new Set();
    const extraOutlineSup = new Set();
    const extraOutlineImpSup = new Set();
    let boxShadowImportantSuppressed = false;
    let boxShadowUnrecoverable = false;
    let boxShadowSuppressedBySrc = false;
    let pureBoxShadowImportantSuppressed = false;
    let pureBoxShadowUnrecoverable = false;
    let pureBoxShadowSuppressedBySrc = false;
    let borderSuppressedBySrc = false;
    let ringSuppressedBySrc = false;
    let insetRingSuppressedBySrc = false;
    let extraOutlineUnrecoverable = false;
    for (const p of parts) {
      const res = getBorderSuppressionForRule(p, blk, srcBlk, false, opts);
      for (const s of res.borderSuppressedProps) supSet.add(s);
      for (const s of res.borderImportantSuppressedProps) impSet.add(s);
      for (const s of res.borderUnrecoverableProps || []) unrecovSet.add(s);
      for (const sCh of ["t", "r", "b", "l"]) {
        for (const s of res.borderSideSuppressed?.[sCh] || []) sideSup[sCh].add(s);
        for (const s of res.borderSideImportantSuppressed?.[sCh] || []) sideImpSup[sCh].add(s);
        for (const s of res.borderSideUnrecoverable?.[sCh] || []) sideUnrecov[sCh].add(s);
      }
      for (const s of res.ringSuppressedProps || []) ringSup.add(s);
      for (const s of res.ringImportantSuppressedProps || []) ringImpSup.add(s);
      for (const s of res.ringUnrecoverableProps || []) ringUnrecov.add(s);
      for (const s of res.insetRingSuppressedProps || []) insetRingSup.add(s);
      for (const s of res.insetRingImportantSuppressedProps || []) insetRingImpSup.add(s);
      for (const s of res.insetRingUnrecoverableProps || []) insetRingUnrecov.add(s);
      for (const s of res.extraOutlineSuppressedProps || []) extraOutlineSup.add(s);
      for (const s of res.extraOutlineImportantSuppressedProps || []) extraOutlineImpSup.add(s);
      if (res.boxShadowImportantSuppressed) boxShadowImportantSuppressed = true;
      if (res.boxShadowUnrecoverable) boxShadowUnrecoverable = true;
      if (res.boxShadowSuppressedBySrc) boxShadowSuppressedBySrc = true;
      if (res.pureBoxShadowImportantSuppressed) pureBoxShadowImportantSuppressed = true;
      if (res.pureBoxShadowUnrecoverable) pureBoxShadowUnrecoverable = true;
      if (res.pureBoxShadowSuppressedBySrc) pureBoxShadowSuppressedBySrc = true;
      if (res.borderSuppressedBySrc) borderSuppressedBySrc = true;
      if (res.ringSuppressedBySrc) ringSuppressedBySrc = true;
      if (res.insetRingSuppressedBySrc) insetRingSuppressedBySrc = true;
      if (res.extraOutlineUnrecoverable) extraOutlineUnrecoverable = true;
    }
    return {
      borderSuppressedProps: [...supSet],
      borderImportantSuppressedProps: [...impSet],
      borderUnrecoverableProps: [...unrecovSet],
      borderSideSuppressed: { t: [...sideSup.t], r: [...sideSup.r], b: [...sideSup.b], l: [...sideSup.l] },
      borderSideImportantSuppressed: { t: [...sideImpSup.t], r: [...sideImpSup.r], b: [...sideImpSup.b], l: [...sideImpSup.l] },
      borderSideUnrecoverable: { t: [...sideUnrecov.t], r: [...sideUnrecov.r], b: [...sideUnrecov.b], l: [...sideUnrecov.l] },
      ringSuppressedProps: [...ringSup],
      ringImportantSuppressedProps: [...ringImpSup],
      ringUnrecoverableProps: [...ringUnrecov],
      insetRingSuppressedProps: [...insetRingSup],
      insetRingImportantSuppressedProps: [...insetRingImpSup],
      insetRingUnrecoverableProps: [...insetRingUnrecov],
      boxShadowImportantSuppressed,
      boxShadowUnrecoverable,
      boxShadowSuppressedBySrc,
      pureBoxShadowImportantSuppressed,
      pureBoxShadowUnrecoverable,
      pureBoxShadowSuppressedBySrc,
      borderSuppressedBySrc,
      ringSuppressedBySrc,
      insetRingSuppressedBySrc,
      extraOutlineSuppressedProps: [...extraOutlineSup],
      extraOutlineImportantSuppressedProps: [...extraOutlineImpSup],
      extraOutlineUnrecoverable,
    };
  };
  checker.compareLayerOrder = compareCascadeLayerOrder;
  checker.computeScopedSpecificity = computeScopedSpecificity;
  checker.compareSpecificity = compareSpecificity;
  return checker;
}

const NON_UI_INTERACTIVE_TAGS = new Set(["div", "span", "p", "section", "article", "h1", "h2", "h3", "h4", "h5", "h6"]);
const DISABLED_CSS_SELECTOR_RE =
  /(?<!\\):disabled(?![a-zA-Z0-9_-])|\[\s*(?:aria-disabled(?:\s*=\s*(?:["']?true["']?))?|disabled(?:\s*=\s*(?:["']?(?:true|disabled|)?["']?)?)?|data-disabled(?:\s*=\s*(?:["']?true["']?)?)?)\s*(?:\s+[is])?\s*\]|\.(?:is-)?disabled(?![a-zA-Z0-9_-])/i;
const CONTROL_CSS_SELECTOR_RE =
  /(?:^|[\s>+~,.#[:])(?:button|input|select|textarea|summary)(?=$|[\s>+~,.#:[\]])|\.(?:[a-z0-9_-]*[-_])?(?:btn|button|cta|control|toggle|switch|checkbox|radio|input|select|textarea|tab|trigger)(?:[-_][a-z0-9_-]+)?(?=$|[\s>+~,.#:[\]])|\[\s*role\s*=\s*["']?(?:button|switch|checkbox|radio|menuitem|tab)["']?\s*\]/i;
const HOVER_DISABLED_GUARD_RE =
  /(?<!\\)(?::not\([^)]*(?::disabled\b|\[\s*(?:disabled|aria-disabled(?:\s*=\s*(?:["']?true["']?)?)?|data-disabled(?:\s*=\s*(?:["']?true["']?)?)?)\s*(?:\s+[is])?\s*\]|\.(?:is-)?disabled(?![a-zA-Z0-9_-]))[^)]*\)|:enabled(?![a-zA-Z0-9_-]))/i;
const TW_SPECTRAL_COLOR_RE =
  /^(?:bg|text|border(?:-[trblxyse])?|divide(?:-[xy])?|ring(?:-offset)?|inset-ring|outline|decoration|accent|caret|fill|stroke|from|via|to|shadow|placeholder)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|mauve|olive|mist|taupe)-(?:50|100|200|300|400|500|600|700|800|900|950)(?:\/(?:[0-9]{1,3}|\[[^\]]+\]))?$/i;
const TW_NON_COLOR_BG_RE =
  /^bg-(?:none|auto|cover|contain|fixed|local|scroll|center|top|bottom|left|right|left-top|left-bottom|right-top|right-bottom|repeat(?:-x|-y|-round|-space)?|no-repeat|clip-(?:border|padding|content|text)|origin-(?:border|padding|content)|blend-[a-z0-9-]+|gradient-to-[a-z]+|linear-(?:to-[a-z]+|\d+)|radial|conic)$/i;
const TW_NON_COLOR_TEXT_RE =
  /^text-(?:xs|sm|base|lg|xl|[2-9]xl|left|center|right|justify|start|end|wrap|nowrap|balance|pretty|ellipsis|clip|shadow(?:-[a-z0-9-]+)?)$/i;
const TW_NON_COLOR_BORDER_RE =
  /^border-(?:0|2|4|8|px|solid|dashed|dotted|double|hidden|none|collapse|separate|spacing(?:-[xy])?-[a-z0-9_[\].-]+|t|r|b|l|x|y|s|e|(?:t|r|b|l|x|y|s|e)-(?:0|2|4|8|px))$/i;
const SEMANTIC_CSS_MARKER_RE =
  /@theme(?:\s+inline)?\b|(?::root|:host|\[data-theme[^\]]*\]|\.dark|\.light)\s*\{[^}]*--(?:color|bg|background|surface|canvas|text|fg|foreground|ink|border|primary|secondary|accent|muted|destructive|card|popover|ring|status|brand|semantic)(?:-[a-z0-9_-]+)?\s*:/i;

/** Split a Tailwind utility token into colon-separated variant/core segments. */
export function splitTwColonSegmentsRaw(tokStr) {
  const s = String(tokStr || "");
  const segs = [];
  let br = 0;
  let par = 0;
  let q = null;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === "\\" && i + 1 < s.length) {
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
      segs.push({ seg: s.slice(start, i), start, end: i });
      start = i + 1;
    }
  }
  segs.push({ seg: s.slice(start), start, end: s.length });
  return segs;
}

export function isDisabledTwVariantSeg(seg) {
  const clean = String(seg || "").replace(/^!+/, "").trim().toLowerCase();
  return /^(?:disabled|aria-disabled|aria-\[\s*disabled\s*=\s*["']?true["']?\s*\]|data-disabled|data-\[\s*disabled(?:\s*=\s*["']?true["']?)?\s*\])$/.test(
    clean
  );
}

export function isEnabledTwGuardSeg(seg) {
  const clean = String(seg || "").replace(/^!+/, "").trim().toLowerCase();
  if (/^(?:enabled|not-disabled|not-\[\s*:disabled\s*\]|not-\[\s*\[(?:disabled|aria-disabled[^\]]*)\]\s*\])$/.test(clean)) {
    return true;
  }
  return /^\[[^\]]*(?::not\(\s*(?::disabled|\[(?:disabled|aria-disabled[^\]]*)\])\s*\)|:enabled(?![a-z-]))[^\]]*\]$/.test(clean);
}

export function isSelfHoverTwSeg(seg) {
  return String(seg || "").replace(/^!+/, "").trim().toLowerCase() === "hover";
}

/**
 * A `group-`/`peer-` prefixed disabled variant (`group-disabled`, `peer-data-[disabled]`, `group-aria-disabled/name`):
 * only used to recognise `*:pointer-events-none`, never to trigger the rule.
 */
function isRelativeDisabledTwVariantSeg(seg) {
  const clean = String(seg || "").replace(/^!+/, "").trim().toLowerCase();
  const m = /^(?:group|peer)-(.+?)(?:\/[a-z0-9_-]+)?$/.exec(clean);
  return Boolean(m) && isDisabledTwVariantSeg(m[1]);
}

/**
 * True for `disabled:pointer-events-none` and its `aria-disabled:`, `data-[disabled]:`, `group-disabled:` and
 * `peer-disabled:` forms: with pointer events off in the disabled state, `:hover` cannot match the disabled control.
 */
function isTwDisabledPointerOffToken(tok) {
  const parts = splitTwTokenParts(tok);
  if (!parts.valid || parts.variantCount === 0) return false;
  const coreLow = parts.core.toLowerCase().replace(/^!+|!+$/g, "");
  if (coreLow !== "pointer-events-none" && !/^\[\s*pointer-events\s*:\s*none\s*\]$/.test(coreLow)) return false;
  const varSegs = splitTwColonSegmentsRaw(String(tok).slice(0, Math.max(0, parts.coreStart - 1)));
  return varSegs.length > 0 && varSegs.every((s) => isDisabledTwVariantSeg(s.seg) || isRelativeDisabledTwVariantSeg(s.seg));
}

/**
 * Check whether a Tailwind utility token list has disabled:* paired with unguarded hover:*.
 * A disabled-state `pointer-events-none` (see isTwDisabledPointerOffToken) counts as a hover guard.
 */
export function analyzeTwHoverDisabledTokens(tokens) {
  let hasDisabled = false;
  let hasHoverGuard = false;
  const unguardedHoverIndexes = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = String(tokens[i] || "");
    const parts = splitTwTokenParts(tok);
    if (!parts.valid || parts.variantCount === 0) continue;
    const varSegs = splitTwColonSegmentsRaw(tok.slice(0, Math.max(0, parts.coreStart - 1)));
    const hasDisSeg = varSegs.some((s) => isDisabledTwVariantSeg(s.seg));
    const hasEnGuard = varSegs.some((s) => isEnabledTwGuardSeg(s.seg));
    const hoverSeg = varSegs.find((s) => isSelfHoverTwSeg(s.seg));
    if (hasDisSeg) hasDisabled = true;
    if (isTwDisabledPointerOffToken(tok)) hasHoverGuard = true;
    if (hoverSeg && (hasDisSeg || hasEnGuard)) {
      hasHoverGuard = true;
    } else if (hoverSeg) {
      unguardedHoverIndexes.push({ tokenIndex: i, hoverSeg });
    }
  }
  return {
    hasDisabled,
    hasHoverGuard,
    unguardedHoverIndexes: hasDisabled && !hasHoverGuard ? unguardedHoverIndexes : [],
  };
}

export function isTwDisabledCursorToken(tok) {
  const parts = splitTwTokenParts(tok);
  if (!parts.valid || parts.variantCount === 0) return false;
  const coreLow = parts.core.toLowerCase();
  if (coreLow !== "cursor-pointer" && coreLow !== "[cursor:pointer]") return false;
  const varSegs = splitTwColonSegmentsRaw(String(tok).slice(0, Math.max(0, parts.coreStart - 1)));
  return varSegs.some((s) => isDisabledTwVariantSeg(s.seg));
}

export function isTwKeyboardOnlyFocusToken(tok, hasFocusVisibleSibling = false) {
  if (hasFocusVisibleSibling) return false;
  const parts = splitTwTokenParts(tok);
  if (!parts.valid || parts.variantCount === 0) return false;
  if (isInvisibleTwFocusUtility(tok)) return false;
  const info = splitTailwindVariants(tok);
  if (info.focusKind !== "focus" || info.relScope !== null) return false;
  return new RegExp(`^(?:${TW_RING_VIS_BODY}|${TW_OUTLINE_VIS_BODY})$`, "i").test(parts.core);
}

export function isCssDisabledSelector(effSelector, requireAllBranches = false) {
  const branches = splitTopLevelCommas(String(effSelector || ""));
  if (branches.length === 0) return false;
  const fn = (br) => DISABLED_CSS_SELECTOR_RE.test(stripNotPseudo(br));
  return requireAllBranches ? branches.every(fn) : branches.some(fn);
}

const DISABLED_CSS_SELECTOR_GLOBAL_RE = new RegExp(DISABLED_CSS_SELECTOR_RE.source, "gi");
const normalizeCssSubjectKey = (sel) =>
  String(sel || "")
    .replace(/\s*([>+~])\s*/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\*$/, "");

/**
 * Subjects whose disabled state turns pointer events off: `.btn:disabled { pointer-events: none }` yields `.btn`
 * (also `[disabled]`, `[aria-disabled="true"]`, `[data-disabled]`, `.is-disabled`); a bare `:disabled` rule yields
 * "" (every subject). `:hover` cannot match those subjects while they are disabled.
 */
export function collectCssDisabledPointerOffSubjects(blocks) {
  const keys = new Set();
  for (const b of blocks || []) {
    if (!b || b.inKeyframes) continue;
    const sel = b.resolvedSelector || b.selector || "";
    if (!isCssDisabledSelector(sel, false)) continue;
    const body = maskCssQuotedStringsPreservingLines(String(b.body || ""));
    if (!/(?<![a-zA-Z0-9_-])pointer-events\s*:\s*none(?![a-zA-Z0-9_-])/i.test(body)) continue;
    for (const br of splitTopLevelCommas(String(sel))) {
      if (!DISABLED_CSS_SELECTOR_RE.test(stripNotPseudo(br))) continue;
      keys.add(normalizeCssSubjectKey(br.replace(DISABLED_CSS_SELECTOR_GLOBAL_RE, "")));
    }
  }
  return keys;
}

export function isCssControlHoverWithoutDisabledGuard(effSelector, docHasDisabledCss, pointerOffSubjects = null) {
  if (!docHasDisabledCss) return false;
  const branches = splitTopLevelCommas(String(effSelector || ""));
  return branches.some((br) => {
    const noNot = stripNotPseudo(br);
    if (!/(?<!\\):hover(?![a-zA-Z0-9_-])/i.test(noNot)) return false;
    if (DISABLED_CSS_SELECTOR_RE.test(noNot)) return false;
    if (!CONTROL_CSS_SELECTOR_RE.test(noNot)) return false;
    if (pointerOffSubjects && pointerOffSubjects.size > 0) {
      const subject = normalizeCssSubjectKey(br.replace(/(?<!\\):hover(?![a-zA-Z0-9_-])/gi, ""));
      if (pointerOffSubjects.has("") || pointerOffSubjects.has(subject)) return false;
    }
    return !HOVER_DISABLED_GUARD_RE.test(br);
  });
}

function isTwColorUtilityCore(core, allowedPrefixes = null) {
  const c = String(core || "");
  const m = /^(bg|text|border)(?:-[^\s/]+)?(?:\/[^\s]+)?$/i.exec(c);
  if (!m) return false;
  const fam = m[1].toLowerCase();
  if (allowedPrefixes && !allowedPrefixes.has(fam)) return false;
  if (fam === "bg") return !TW_NON_COLOR_BG_RE.test(c) && /^bg-/i.test(c);
  if (fam === "text") return !TW_NON_COLOR_TEXT_RE.test(c) && /^text-/i.test(c);
  return !TW_NON_COLOR_BORDER_RE.test(c) && /^border-/i.test(c);
}

// C2: stripping only blanks characters, so a marker literal absent from the raw text cannot appear in the stripped text.
const SEMANTIC_CSS_MARKER_PREFILTER_RE = /@theme|:root|:host|\[data-theme|\.dark|\.light/i;

function hasCssSemanticTokensText(rawText) {
  const rawStr = String(rawText || "");
  if (!SEMANTIC_CSS_MARKER_PREFILTER_RE.test(rawStr)) return false;
  const clean = stripCommentsPreservingLines(rawStr, { allowJsx: false, isCssOnly: true });
  return SEMANTIC_CSS_MARKER_RE.test(clean);
}

function hasExternalSemanticCssFromPaths(startDir, dsCssPaths = [], extraBaseDirs = [], cache = null) {
  const cacheKey = cache ? `${startDir}|${Array.isArray(dsCssPaths) ? dsCssPaths.join(",") : dsCssPaths || ""}` : "";
  if (cache && cache.has(cacheKey)) return cache.get(cacheKey);
  const explicitList = Array.isArray(dsCssPaths) ? dsCssPaths : dsCssPaths ? [dsCssPaths] : [];
  const candidates = [];
  for (const rawP of explicitList) {
    if (typeof rawP !== "string" || !rawP.trim()) continue;
    for (const part of rawP.split(",").map((s) => s.trim()).filter(Boolean)) {
      const tries = [];
      for (const bd of Array.isArray(extraBaseDirs) ? extraBaseDirs : []) {
        if (typeof bd === "string" && bd.trim()) tries.push(resolve(bd, part));
      }
      tries.push(resolve(startDir || ".", part), resolve(part));
      const hit = tries.find((c) => {
        try { return existsSync(c) && statSync(c).isFile() && statSync(c).size <= 5_000_000; } catch { return false; }
      });
      if (hit) candidates.push(hit);
    }
  }
  for (const autoP of findAncestorDsCssFiles(startDir)) {
    candidates.push(autoP);
  }
  let res = false;
  for (const p of candidates) {
    try {
      if (statSync(p).size > 5_000_000) continue;
      const txt = readFileSync(p, "utf8");
      const clean = stripCommentsPreservingLines(txt, { filePath: p, allowJsx: false });
      if (/@theme\b|--[a-zA-Z0-9_-]+\s*:/i.test(clean)) {
        res = true;
        break;
      }
    } catch {}
  }
  if (cache) cache.set(cacheKey, res);
  return res;
}

function hasCssMotionTokensText(rawText) {
  return /(?:^|[\s;{])--(?:motion|duration|ease|timing|transition)-[a-zA-Z0-9_-]+\s*:/i.test(String(rawText || ""));
}

/** Discover repo-level .dsaf/rules.json, RTL/i18n signals, and semantic token markers. */
export function discoverRepoHookContext(startDir, options = {}) {
  const baseDir = resolve(startDir || ".");
  let cur = baseDir;
  let rtlFromRepo = false;
  let hasSemanticTokensFromRepo = false;
  let hasMotionTokensFromRepo = false;
  const componentSources = new Set();
  const seenDirs = new Set();
  const safeRealDir = (d) => {
    try { return (realpathSync.native || realpathSync)(d); } catch { return resolve(d); }
  };
  const isWithinReal = (parentReal, candidate) => {
    try {
      const cReal = (realpathSync.native || realpathSync)(candidate);
      const ci = process.platform === "darwin" || process.platform === "win32";
      const rel = relative(ci ? parentReal.toLowerCase() : parentReal, ci ? cReal.toLowerCase() : cReal);
      return !rel || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
    } catch {
      return false;
    }
  };

  let insideGitRepo = false;
  for (let probe = baseDir, l = 0; l < 14; l++, probe = dirname(probe)) {
    if (existsSync(join(probe, ".git"))) {
      insideGitRepo = true;
      break;
    }
    if (dirname(probe) === probe) break;
  }

  for (let lvl = 0; lvl < 14; lvl++) {
    const realCur = safeRealDir(cur);
    if (seenDirs.has(realCur)) break;
    seenDirs.add(realCur);

    const dsafDir = join(cur, ".dsaf");
    const rulesPath = join(dsafDir, "rules.json");
    if (existsSync(rulesPath)) {
      try {
        if (!lstatSync(dsafDir).isSymbolicLink() && !lstatSync(rulesPath).isSymbolicLink() && isWithinReal(realCur, rulesPath)) {
          const rulesSt = statSync(rulesPath);
          if (rulesSt.isFile() && rulesSt.size <= 2_000_000) {
            const parsed = JSON.parse(readFileSync(rulesPath, "utf8"));
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              if (parsed.rtl === true) rtlFromRepo = true;
              if (Array.isArray(parsed.componentSources)) {
                for (const s of parsed.componentSources) {
                  if (typeof s === "string" && s.trim()) componentSources.add(s.trim());
                }
              }
            }
          }
        }
      } catch {}
    }

    for (const i18nCandidate of ["i18n", "locales", "src/i18n", "src/locales", "i18n.config.ts", "i18n.config.js", "i18n.config.mjs", "next-i18next.config.js", "next-i18next.config.mjs"]) {
      const i18nPath = join(cur, i18nCandidate);
      if (existsSync(i18nPath) && isWithinReal(realCur, i18nPath)) rtlFromRepo = true;
    }
    const pkgPath = join(cur, "package.json");
    if (existsSync(pkgPath) && isWithinReal(realCur, pkgPath)) {
      try {
        if (!lstatSync(pkgPath).isSymbolicLink()) {
          const pkgSt = statSync(pkgPath);
          if (pkgSt.isFile() && pkgSt.size <= 2_000_000) {
            const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
            const allDeps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
            for (const dep of ["i18next", "react-i18next", "next-intl", "react-intl", "vue-i18n", "svelte-i18n", "@lingui/core", "@lingui/react", "tailwindcss-rtl"]) {
              if (Object.prototype.hasOwnProperty.call(allDeps, dep)) rtlFromRepo = true;
            }
          }
        }
      } catch {}
    }

    if (!hasSemanticTokensFromRepo) {
      for (const tokJson of ["tokens.tokens.json", "tokens.json", "design-tokens.json"]) {
        const tp = join(cur, tokJson);
        if (existsSync(tp) && isWithinReal(realCur, tp)) {
          try {
            const st = statSync(tp);
            if (st.isFile() && st.size <= 512 * 1024) {
              const rawTok = readFileSync(tp, "utf8");
              if (/"\$value"\s*:/.test(rawTok)) {
                hasSemanticTokensFromRepo = true;
              }
              if (/"\$type"\s*:\s*"(?:duration|cubicBezier|transition)"/i.test(rawTok)) {
                hasMotionTokensFromRepo = true;
              }
              if (hasSemanticTokensFromRepo && hasMotionTokensFromRepo) break;
            }
          } catch {}
        }
      }
      if (!hasSemanticTokensFromRepo && existsSync(join(cur, "tokens"))) {
        try {
          const tokDir = join(cur, "tokens");
          if (!lstatSync(tokDir).isSymbolicLink() && statSync(tokDir).isDirectory() && isWithinReal(realCur, tokDir)) {
            for (const f of readdirSync(tokDir)) {
              if (!f.endsWith(".json")) continue;
              const fp = join(tokDir, f);
              const fst = lstatSync(fp);
              if (!fst.isSymbolicLink() && fst.isFile() && fst.size <= 512 * 1024 && isWithinReal(realCur, fp)) {
                const fText = readFileSync(fp, "utf8");
                if (/"\$value"\s*:/.test(fText)) hasSemanticTokensFromRepo = true;
                if (/"\$type"\s*:\s*"(?:duration|cubicBezier|transition)"/i.test(fText)) hasMotionTokensFromRepo = true;
              }
            }
          }
        } catch {}
      }
      if (!hasSemanticTokensFromRepo) {
        for (const cssRel of [
          "tokens.css",
          "design-tokens.css",
          "theme.css",
          "globals.css",
          "src/tokens.css",
          "src/index.css",
          "src/styles.css",
          "src/globals.css",
          "src/app.css",
          "app/globals.css",
          "styles/globals.css",
          "styles/tokens.css",
          "styles/theme.css",
        ]) {
          const cp = join(cur, cssRel);
          if (existsSync(cp) && isWithinReal(realCur, cp)) {
            try {
              const st = statSync(cp);
              if (st.isFile() && st.size <= 512 * 1024) {
                const cTxt = readFileSync(cp, "utf8");
                if (hasCssSemanticTokensText(cTxt)) hasSemanticTokensFromRepo = true;
                if (hasCssMotionTokensText(cTxt)) hasMotionTokensFromRepo = true;
              }
            } catch {}
          }
        }
      }
    }

    if (!insideGitRepo || existsSync(join(cur, ".git"))) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  if (!hasSemanticTokensFromRepo && existsSync(baseDir)) {
    const baseReal = safeRealDir(baseDir);
    for (const cssRel of [
      "tokens.css",
      "design-tokens.css",
      "theme.css",
      "globals.css",
      "index.css",
      "styles.css",
      "app.css",
      "styles/theme.css",
      "styles/tokens.css",
      "styles/globals.css",
    ]) {
      const cp = join(baseDir, cssRel);
      if (existsSync(cp)) {
        try {
          const lst = lstatSync(cp);
          if (lst.isSymbolicLink() || !isWithinReal(baseReal, cp)) continue;
          const st = statSync(cp);
          if (st.isFile() && st.size <= 512 * 1024) {
            const cTxt = readFileSync(cp, "utf8");
            if (hasCssSemanticTokensText(cTxt)) hasSemanticTokensFromRepo = true;
            if (hasCssMotionTokensText(cTxt)) hasMotionTokensFromRepo = true;
          }
        } catch {}
      }
    }
  }

  const hasExternalSemantic =
    options.dsCss !== false &&
    hasExternalSemanticCssFromPaths(
      baseDir,
      options.dsCss ?? [],
      options.dsCssBaseDirs || (options.dsCssBaseDir ? [options.dsCssBaseDir] : [])
    );

  return {
    rtlFromRepo,
    hasSemanticTokensFromRepo: hasSemanticTokensFromRepo || hasExternalSemantic,
    hasMotionTokensFromRepo,
    componentSources: [...componentSources],
  };
}

const FILE_RTL_SIGNAL_RE =
  /(?:dir\s*=\s*(?:["']rtl["']|\{\s*["']rtl["']\s*\})|:dir\(\s*rtl\s*\)|\[\s*dir\s*=\s*["']?rtl["']?\s*\]|(?<![a-zA-Z0-9_-])rtl:|(?:^|[^a-zA-Z0-9_$])i18n(?:[A-Z0-9_]|[^a-zA-Z0-9_$])|\b(?:useTranslation|react-i18next|next-intl|react-intl|vue-i18n|@lingui)\b)/;
const IME_TARGET_KEY_CHECK_RE =
  /(?:(?:\b(?:key|code)\b|e(?:vent)?\s*\.\s*(?:key|code))\s*(?:===?|!==?)\s*['"`](?:Enter|Escape|Tab)['"`]|['"`](?:Enter|Escape|Tab)['"`]\s*(?:===?|!==?)\s*(?:[A-Za-z_$][\w$.]*\.)?(?:key|code)\b|case\s+['"`](?:Enter|Escape|Tab)['"`]\s*:|\[\s*(?:['"`][A-Za-z0-9_]+['"`]\s*,\s*)*['"`](?:Enter|Escape|Tab)['"`](?:\s*,\s*['"`][A-Za-z0-9_]+['"`])*\s*\]\s*\.\s*includes\s*\(\s*(?:[A-Za-z_$][\w$.]*\.)?(?:key|code)\b|\b(?:keyCode|which)\b\s*(?:===?|!==?)\s*(?:13|27|9)\b)/;
const IME_GUARD_RE =
  /\bisComposing\b|\b(?:keyCode|which)\b\s*(?:===?|!==?)\s*229\b|\b229\s*(?:===?|!==?)\s*(?:[A-Za-z_$][\w$.]*\.)?(?:keyCode|which)\b/;
const TOKEN_ROLE_MISMATCH_BG_RE =
  /^bg-(?:foreground|(?:[a-z0-9-]+-)?foreground|on-(?:surface|background|primary|secondary|accent|card|muted)|ink(?:-[a-z0-9-]+)?)(?:\/[^\s]+)?$/i;
const TOKEN_ROLE_MISMATCH_TEXT_RE =
  /^text-(?:background|(?:[a-z0-9-]+-)?background|surface(?:-[a-z0-9-]+)?|canvas(?:-[a-z0-9-]+)?|bg(?:-[a-z0-9-]+)?)(?:\/[^\s]+)?$/i;
const TOKEN_ROLE_MISMATCH_BORDER_RE =
  /^border-(?:(?:t|r|b|l|x|y|s|e)-)?(?:foreground|(?:[a-z0-9-]+-)?foreground|[a-z0-9-]+-background)(?:\/[^\s]+)?$/i;
const TW_PHYSICAL_RULES = [
  { re: /^(-?)ml-([a-z0-9_./-]+|\[[^\]]+\])$/i, map: (neg, val) => `${neg}ms-${val}` },
  { re: /^(-?)mr-([a-z0-9_./-]+|\[[^\]]+\])$/i, map: (neg, val) => `${neg}me-${val}` },
  { re: /^pl-([a-z0-9_./-]+|\[[^\]]+\])$/i, map: (val) => `ps-${val}` },
  { re: /^pr-([a-z0-9_./-]+|\[[^\]]+\])$/i, map: (val) => `pe-${val}` },
  { re: /^(-?)left-([a-z0-9_./-]+|\[[^\]]+\])$/i, map: (neg, val) => `${neg}start-${val}` },
  { re: /^(-?)right-([a-z0-9_./-]+|\[[^\]]+\])$/i, map: (neg, val) => `${neg}end-${val}` },
  { re: /^text-left$/i, map: () => "text-start" },
  { re: /^text-right$/i, map: () => "text-end" },
];
const CSS_PHYSICAL_LOGICAL_MAP = {
  "margin-left": "margin-inline-start",
  "margin-right": "margin-inline-end",
  "padding-left": "padding-inline-start",
  "padding-right": "padding-inline-end",
  "border-left": "border-inline-start",
  "border-left-width": "border-inline-start-width",
  "border-left-style": "border-inline-start-style",
  "border-left-color": "border-inline-start-color",
  "border-right": "border-inline-end",
  "border-right-width": "border-inline-end-width",
  "border-right-style": "border-inline-end-style",
  "border-right-color": "border-inline-end-color",
};
const JS_PHYSICAL_LOGICAL_MAP = {
  marginLeft: "marginInlineStart",
  marginRight: "marginInlineEnd",
  paddingLeft: "paddingInlineStart",
  paddingRight: "paddingInlineEnd",
  borderLeft: "borderInlineStart",
  borderLeftWidth: "borderInlineStartWidth",
  borderLeftStyle: "borderInlineStartStyle",
  borderLeftColor: "borderInlineStartColor",
  borderRight: "borderInlineEnd",
  borderRightWidth: "borderInlineEndWidth",
  borderRightStyle: "borderInlineEndStyle",
  borderRightColor: "borderInlineEndColor",
};
const DS_OVERRIDE_STYLE_COLOR_KEYS = new Set([
  "color",
  "background",
  "backgroundcolor",
  "background-color",
  "bordercolor",
  "border-color",
  "bordertopcolor",
  "border-top-color",
  "borderrightcolor",
  "border-right-color",
  "borderbottomcolor",
  "border-bottom-color",
  "borderleftcolor",
  "border-left-color",
  "fill",
  "stroke",
]);

function maskJsQuotedLiteralsPreservingLines(src) {
  const s = String(src || "");
  const chars = s.split("");
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === "\\" && i + 1 < s.length) {
        if (chars[i] !== "\n") chars[i] = " ";
        if (chars[i + 1] !== "\n") chars[i + 1] = " ";
        i++;
        continue;
      }
      if (q === "`" && ch === "$" && i + 1 < s.length && s[i + 1] === "{") {
        q = null;
        i++;
        continue;
      }
      if (ch === q || (q !== "`" && ch === "\n")) {
        q = null;
      } else if (chars[i] !== "\n") {
        chars[i] = " ";
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") q = ch;
  }
  return chars.join("");
}

function createBlockedPosChecker(markupCtx, includeAttrValues = true) {
  let blockedIntervals = null;
  const getBlockedIntervals = () => {
    if (!blockedIntervals) {
      const raw = [...(markupCtx?.proseSpans || []), ...(markupCtx?.jsStringSpans || [])];
      if (includeAttrValues) {
        for (const t of markupCtx?.openTags || []) {
          if (t.attrValueSpans) for (const sp of t.attrValueSpans) raw.push(sp);
        }
      }
      raw.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      const merged = [];
      for (const sp of raw) {
        if (sp[0] >= sp[1]) continue;
        if (merged.length > 0 && sp[0] <= merged[merged.length - 1][1]) {
          if (sp[1] > merged[merged.length - 1][1]) merged[merged.length - 1][1] = sp[1];
        } else {
          merged.push([sp[0], sp[1]]);
        }
      }
      blockedIntervals = merged;
    }
    return blockedIntervals;
  };
  return (idx) => {
    const spans = getBlockedIntervals();
    let lo = 0;
    let hi = spans.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const [a, b] = spans[mid];
      if (idx < a) hi = mid - 1;
      else if (idx >= b) lo = mid + 1;
      else return true;
    }
    return false;
  };
}

function getSortedOpenTags(markupCtx) {
  if (!markupCtx || !Array.isArray(markupCtx.openTags) || markupCtx.openTags.length === 0) return [];
  let sorted = markupCtx.__hookSortedOpenTags;
  if (!sorted || sorted.length !== markupCtx.openTags.length) {
    sorted = [...markupCtx.openTags].sort((a, b) => a.start - b.start || b.end - a.end);
    markupCtx.__hookSortedOpenTags = sorted;
  }
  return sorted;
}

function findEnclosingOpenTagSorted(markupCtx, idx) {
  const sorted = getSortedOpenTags(markupCtx);
  if (sorted.length === 0) return null;
  let parent = markupCtx.__hookOpenTagParent;
  if (!parent || parent.length !== sorted.length) {
    parent = new Int32Array(sorted.length);
    const stk = [];
    for (let k = 0; k < sorted.length; k++) {
      const t = sorted[k];
      while (stk.length > 0 && sorted[stk[stk.length - 1]].end <= t.start) stk.pop();
      parent[k] = stk.length > 0 ? stk[stk.length - 1] : -1;
      stk.push(k);
    }
    markupCtx.__hookOpenTagParent = parent;
  }
  let lo = 0;
  let hi = sorted.length - 1;
  let k = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid].start < idx) {
      k = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  while (k !== -1 && idx >= sorted[k].end) k = parent[k];
  return k !== -1 ? sorted[k] : null;
}

function filterOpenTagsInSpan(markupCtx, bStart, bEnd) {
  const sorted = getSortedOpenTags(markupCtx);
  if (sorted.length === 0) return [];
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid].start < bStart) lo = mid + 1;
    else hi = mid;
  }
  const out = [];
  for (let k = lo; k < sorted.length && sorted[k].start < bEnd; k++) {
    if (sorted[k].end <= bEnd) out.push(sorted[k]);
  }
  return out;
}

function scanImeKeydownFindings(nonStyleClean, cleanComments, markupCtx, allowJsxForFile, filePath, findings) {
  const findBal = (srcStr, openIdx, oCh, cCh) =>
    findBalancedDelimEndSimple(srcStr, openIdx, oCh, cCh, allowJsxForFile, false, false);
  const isBlockedCodePos = createBlockedPosChecker(markupCtx, true);

  const extractFnBodyFromOpenParen = (src, openParenIdx) => {
    const closeParen = findBal(src, openParenIdx, "(", ")");
    if (closeParen === -1) return null;
    let p = closeParen + 1;
    while (p < src.length && /\s/.test(src[p])) p++;
    if (src[p] === ":") {
      p++;
      let tp = 0, tb = 0, tbr = 0, tq = null;
      while (p < src.length) {
        const tc = src[p];
        if (tq) {
          if (tc === "\\" && p + 1 < src.length) { p += 2; continue; }
          if (tc === tq || (tq !== "`" && tc === "\n")) tq = null;
          p++;
          continue;
        }
        if (tc === '"' || tc === "'" || tc === "`") tq = tc;
        else if (tc === "(") tp++;
        else if (tc === ")") tp = Math.max(0, tp - 1);
        else if (tc === "[") tb++;
        else if (tc === "]") tb = Math.max(0, tb - 1);
        else if (tp === 0 && tb === 0 && tbr === 0 && (tc === ";" || tc === "{" || src.startsWith("=>", p))) break;
        else if (tc === "{") tbr++;
        else if (tc === "}") tbr = Math.max(0, tbr - 1);
        p++;
      }
    }
    if (src[p] === ";") return null;
    if (src.startsWith("=>", p)) {
      p += 2;
      while (p < src.length && /\s/.test(src[p])) p++;
    }
    if (src[p] === "{") {
      const endB = findBal(src, p, "{", "}");
      if (endB === -1) return null;
      return src.slice(p + 1, endB);
    }
    let semi = p;
    while (semi < src.length && src[semi] !== ";" && src[semi] !== "\n") semi++;
    return src.slice(p, semi);
  };

  let namedHandlerIndex = null;
  const buildNamedHandlerIndex = () => {
    const map = new Map();
    const fnDeclRe = /(?:^|[;\n{}])\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/g;
    for (const fm of nonStyleClean.matchAll(fnDeclRe)) {
      const name = fm[1];
      if (map.has(name) || isBlockedCodePos(fm.index)) continue;
      const openP = nonStyleClean.indexOf("(", fm.index);
      const body = extractFnBodyFromOpenParen(nonStyleClean, openP);
      if (body !== null) map.set(name, body);
    }
    const varDeclRe = /(?:^|[;\n{}])\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*(?:async\s+)?/g;
    for (const vm of nonStyleClean.matchAll(varDeclRe)) {
      const name = vm[1];
      if (map.has(name) || isBlockedCodePos(vm.index)) continue;
      let p = vm.index + vm[0].length;
      if (nonStyleClean[p] === "(") {
        const body = extractFnBodyFromOpenParen(nonStyleClean, p);
        if (body !== null) map.set(name, body);
      } else {
        const idArrow = /^[A-Za-z_$][\w$]*\s*=>/.exec(nonStyleClean.slice(p, p + 128));
        if (idArrow) {
          p += idArrow[0].length;
          while (p < nonStyleClean.length && /\s/.test(nonStyleClean[p])) p++;
          if (nonStyleClean[p] === "{") {
            const endB = findBal(nonStyleClean, p, "{", "}");
            if (endB !== -1) map.set(name, nonStyleClean.slice(p + 1, endB));
          } else {
            let semi = p;
            while (semi < nonStyleClean.length && nonStyleClean[semi] !== ";" && nonStyleClean[semi] !== "\n") semi++;
            map.set(name, nonStyleClean.slice(p, semi));
          }
        }
      }
    }
    return map;
  };
  const resolveNamedHandlerBody = (identName) => {
    const cleanId = String(identName || "").replace(/^this\./, "").trim();
    if (!/^[A-Za-z_$][\w$]*$/.test(cleanId)) return null;
    if (!namedHandlerIndex) namedHandlerIndex = buildNamedHandlerIndex();
    return namedHandlerIndex.get(cleanId) ?? null;
  };
  const bodyVerdictCache = new Map();
  const isBodyUnguarded = (bodyToCheck, cacheKey = null) => {
    if (!bodyToCheck) return false;
    if (cacheKey && bodyVerdictCache.has(cacheKey)) return bodyVerdictCache.get(cacheKey);
    let result = false;
    if (IME_TARGET_KEY_CHECK_RE.test(bodyToCheck)) {
      const guardScanSurface = maskJsQuotedLiteralsPreservingLines(bodyToCheck);
      result = !IME_GUARD_RE.test(guardScanSurface);
    }
    if (cacheKey) bodyVerdictCache.set(cacheKey, result);
    return result;
  };

  const inspectHandlerExpr = (rawExpr, reportOffset) => {
    const expr = String(rawExpr || "").trim();
    if (!expr) return;
    let bodyToCheck = null;
    let verdictKey = null;
    if (/^(?:async\s+)?(?:\(|[A-Za-z_$][\w$]*\s*=>|function\b)/.test(expr)) {
      if (/^(?:async\s+)?(?:function\b|\()/.test(expr)) {
        const openP = expr.indexOf("(");
        if (openP !== -1) bodyToCheck = extractFnBodyFromOpenParen(expr, openP);
      }
      if (bodyToCheck === null) {
        const arrowIdx = expr.indexOf("=>");
        if (arrowIdx !== -1) bodyToCheck = expr.slice(arrowIdx + 2).trim();
      }
      if (bodyToCheck !== null && !IME_TARGET_KEY_CHECK_RE.test(bodyToCheck)) {
        const fwdM = /^(?:\{\s*(?:return\s+)?)?(?:this\.)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*;?\s*\}?$/.exec(bodyToCheck.trim());
        if (fwdM) {
          const fwdId = fwdM[1].trim();
          const resolved = resolveNamedHandlerBody(fwdId);
          if (resolved !== null) {
            bodyToCheck = resolved;
            verdictKey = `id:${fwdId}`;
          }
        }
      }
    } else if (/^(?:this\.)?[A-Za-z_$][\w$]*$/.test(expr)) {
      const cleanId = expr.replace(/^this\./, "").trim();
      bodyToCheck = resolveNamedHandlerBody(cleanId);
      if (bodyToCheck !== null) verdictKey = `id:${cleanId}`;
    } else {
      bodyToCheck = expr;
    }
    if (!isBodyUnguarded(bodyToCheck, verdictKey)) return;
    const ln = offsetToLine(cleanComments, reportOffset);
    if (seenLines.has(ln)) return;
    seenLines.add(ln);
    findings.push({
      file: filePath,
      line: ln,
      ruleId: "dsaf/no-unguarded-ime-keydown",
      tier: "reflex",
      severity: "warning",
      message: "Keydown handler checks Enter/Escape/Tab without checking `isComposing` or `keyCode === 229` for IME composition.",
    });
  };

  const seenLines = new Set();
  for (const am of nonStyleClean.matchAll(/(?<![a-zA-Z0-9_$.])(?:onKeyDown(?:Capture)?|on:keydown(?:\|[a-zA-Z0-9_]+)*)\s*=\s*\{/g)) {
    if (!ciIsRealOpenTagAttrPos(markupCtx, am.index)) continue;
    const openB = nonStyleClean.indexOf("{", am.index);
    const closeB = findBal(nonStyleClean, openB, "{", "}");
    if (closeB !== -1) inspectHandlerExpr(nonStyleClean.slice(openB + 1, closeB), am.index);
  }
  for (const vm of nonStyleClean.matchAll(/(?:^|\s)(?:(?:@|v-on:)keydown(?:\.[a-zA-Z0-9_-]+)*|onkeydown)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    const attrOff = vm.index + vm[0].search(/[@vo]/i);
    if (!ciIsRealOpenTagAttrPos(markupCtx, attrOff)) continue;
    const val = vm[1] !== undefined ? vm[1] : vm[2];
    inspectHandlerExpr(val, attrOff);
  }
  for (const om of nonStyleClean.matchAll(/(?<![a-zA-Z0-9_$.])onKeyDown(?:Capture)?\s*:\s*/g)) {
    if (isBlockedCodePos(om.index)) continue;
    let p = om.index + om[0].length;
    while (p < nonStyleClean.length && /\s/.test(nonStyleClean[p])) p++;
    let endP = p;
    let pd = 0, bd = 0, kd = 0, q = null;
    while (endP < nonStyleClean.length) {
      const c = nonStyleClean[endP];
      if (q) {
        if (c === "\\" && endP + 1 < nonStyleClean.length) { endP += 2; continue; }
        if (c === q || (q !== "`" && c === "\n")) q = null;
        endP++;
        continue;
      }
      if (c === '"' || c === "'" || c === "`") q = c;
      else if (c === "(") pd++;
      else if (c === ")") { if (pd === 0) break; pd--; }
      else if (c === "[") bd++;
      else if (c === "]") { if (bd === 0) break; bd--; }
      else if (c === "{") kd++;
      else if (c === "}") { if (kd === 0) break; kd--; }
      else if (c === "," && pd === 0 && bd === 0 && kd === 0) break;
      endP++;
    }
    inspectHandlerExpr(nonStyleClean.slice(p, endP), om.index);
  }
  for (const lm of nonStyleClean.matchAll(/(?<![a-zA-Z0-9_$])addEventListener\s*\(\s*(?:"keydown"|'keydown'|`keydown`)\s*,/g)) {
    if (isBlockedCodePos(lm.index)) continue;
    const openP = nonStyleClean.indexOf("(", lm.index);
    const closeP = findBal(nonStyleClean, openP, "(", ")");
    if (closeP === -1) continue;
    let argStart = lm.index + lm[0].length;
    while (argStart < closeP && /\s/.test(nonStyleClean[argStart])) argStart++;
    let cur = argStart;
    let pd = 0, bd = 0, kd = 0, q = null;
    while (cur < closeP) {
      const c = nonStyleClean[cur];
      if (q) {
        if (c === "\\" && cur + 1 < closeP) { cur += 2; continue; }
        if (c === q || (q !== "`" && c === "\n")) q = null;
        cur++;
        continue;
      }
      if (c === '"' || c === "'" || c === "`") q = c;
      else if (c === "(") pd++;
      else if (c === ")") pd = Math.max(0, pd - 1);
      else if (c === "[") bd++;
      else if (c === "]") bd = Math.max(0, bd - 1);
      else if (c === "{") kd++;
      else if (c === "}") kd = Math.max(0, kd - 1);
      else if (c === "," && pd === 0 && bd === 0 && kd === 0) break;
      cur++;
    }
    inspectHandlerExpr(nonStyleClean.slice(argStart, cur), lm.index);
  }
}

function scanClassNameClobberFindings(nonStyleClean, markupCtx, allowJsxForFile, filePath, findings) {
  if (!allowJsxForFile || !markupCtx || markupCtx.openTags.length === 0) return;
  const findBal = (srcStr, openIdx, oCh, cCh) =>
    findBalancedDelimEndSimple(srcStr, openIdx, oCh, cCh, allowJsxForFile, false, false);
  const isBlockedCodePos = createBlockedPosChecker(markupCtx, true);

  const parseComponentParams = (paramsRaw) => {
    const trimmed = String(paramsRaw || "").trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("{")) {
      const closeBrace = findBalancedDelimEndSimple(trimmed, 0, "{", "}", false, false, true);
      if (closeBrace === -1) return null;
      const destruct = trimmed.slice(1, closeBrace);
      const classM = /(?:^|,)\s*className(?:\s*:\s*([A-Za-z_$][\w$]*))?(?=\s*(?:=|,|$))/.exec(destruct);
      const restM = /(?:^|,)\s*\.\.\.([A-Za-z_$][\w$]*)\s*$/.exec(destruct);
      if (!classM && !restM) return null;
      return {
        hasClassNameProp: Boolean(classM),
        classVarName: classM ? classM[1] || "className" : null,
        restVarName: restM ? restM[1] : null,
      };
    }
    const idM = /^([A-Za-z_$][\w$]*)\s*(?::|,|$)/.exec(trimmed);
    if (!idM) return null;
    return { hasClassNameProp: false, classVarName: null, restVarName: idM[1], isBarePropsIdent: true };
  };

  const resolveBodySpanFromArrowOrBlock = (startIdx) => {
    let p = startIdx;
    while (p < nonStyleClean.length && /\s/.test(nonStyleClean[p])) p++;
    if (nonStyleClean[p] === "{") {
      const endB = findBal(nonStyleClean, p, "{", "}");
      return endB === -1 ? null : [p, endB + 1];
    }
    if (nonStyleClean[p] === "(") {
      const endP = findBal(nonStyleClean, p, "(", ")");
      return endP === -1 ? null : [p, endP + 1];
    }
    if (nonStyleClean[p] === "<") {
      const endJ = skipJsxElementIfAllowed(nonStyleClean, p, nonStyleClean.length, "=>", p);
      return endJ === -1 ? null : [p, endJ];
    }
    return null;
  };

  const inspectTagForStaticClassName = (tag) => {
    const tagSlice = nonStyleClean.slice(tag.start, tag.end);
    for (const cm of tagSlice.matchAll(/(?<![a-zA-Z0-9_-])className\s*=\s*/g)) {
      const absKey = tag.start + cm.index;
      if (tag.attrValueSpans.some(([a, b]) => absKey >= a && absKey < b)) continue;
      let p = absKey + cm[0].length;
      while (p < tag.end && /\s/.test(nonStyleClean[p])) p++;
      if (nonStyleClean[p] === '"' || nonStyleClean[p] === "'") {
        return { start: absKey, end: p };
      }
      if (nonStyleClean[p] === "{") {
        const endB = findBal(nonStyleClean, p, "{", "}");
        if (endB !== -1 && endB < tag.end) {
          const inner = nonStyleClean.slice(p + 1, endB).trim();
          if (/^(?:"[^"\n]*"|'[^'\n]*'|`[^`$]*`)$/.test(inner)) {
            return { start: absKey, end: endB + 1 };
          }
        }
      }
    }
    return null;
  };

  const seenLines = new Set();
  const evaluateComponent = (paramsStart, bodyRange) => {
    if (!bodyRange) return;
    const closeP = findBal(nonStyleClean, paramsStart, "(", ")");
    if (closeP === -1) return;
    const paramMeta = parseComponentParams(nonStyleClean.slice(paramsStart + 1, closeP));
    if (!paramMeta) return;
    const [bStart, bEnd] = bodyRange;
    const compTags = filterOpenTagsInSpan(markupCtx, bStart, bEnd);
    if (compTags.length === 0) return;

    if (paramMeta.hasClassNameProp && paramMeta.classVarName) {
      const bodyStr = nonStyleClean.slice(bStart, bEnd);
      const varRe = new RegExp(`\\b${paramMeta.classVarName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
      const hasDynamicClassUsage = compTags.some((t) => {
        const tagSlice = nonStyleClean.slice(t.start, t.end);
        for (const cm of tagSlice.matchAll(/(?<![a-zA-Z0-9_-])className\s*=\s*\{/g)) {
          const openB = t.start + cm.index + cm[0].length - 1;
          const endB = findBal(nonStyleClean, openB, "{", "}");
          if (endB !== -1 && endB < t.end) {
            const inner = nonStyleClean.slice(openB + 1, endB).trim();
            if (!/^(?:"[^"\n]*"|'[^'\n]*'|`[^`$]*`)$/.test(inner)) return true;
          }
        }
        return false;
      });
      if (hasDynamicClassUsage && varRe.test(bodyStr)) return;
      for (const t of compTags) {
        const staticCls = inspectTagForStaticClassName(t);
        if (staticCls) {
          const ln = offsetToLine(nonStyleClean, staticCls.start);
          if (!seenLines.has(ln)) {
            seenLines.add(ln);
            findings.push({
              file: filePath,
              line: ln,
              ruleId: "dsaf/no-classname-clobber",
              tier: "reflex",
              severity: "warning",
              message: `Component accepts \`className\` prop but renders static \`className="..."\` without merging \`${paramMeta.classVarName}\`.`,
            });
          }
          break;
        }
      }
      return;
    }

    if (paramMeta.restVarName) {
      const escRest = paramMeta.restVarName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const spreadRe = new RegExp(`\\{\\s*\\.\\.\\.${escRest}\\s*\\}`);
      const propClsRe = new RegExp(`\\b${escRest}\\s*\\.\\s*className\\b`);
      for (const t of compTags) {
        const tagSlice = nonStyleClean.slice(t.start, t.end);
        if (!spreadRe.test(tagSlice)) continue;
        if (propClsRe.test(tagSlice)) continue;
        const staticCls = inspectTagForStaticClassName(t);
        if (staticCls) {
          const ln = offsetToLine(nonStyleClean, staticCls.start);
          if (!seenLines.has(ln)) {
            seenLines.add(ln);
            findings.push({
              file: filePath,
              line: ln,
              ruleId: "dsaf/no-classname-clobber",
              tier: "reflex",
              severity: "warning",
              message: `Component spreads \`{...${paramMeta.restVarName}}\` with static \`className="..."\` without merging caller \`className\`.`,
            });
          }
        }
      }
    }
  };

  for (const fm of nonStyleClean.matchAll(/(?:^|[;\r\n}])[ \t]*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Z][A-Za-z0-9_$]*|)\s*(?:<[^>{]*>)?\s*\(/g)) {
    if (isBlockedCodePos(fm.index)) continue;
    const fnName = fm[1];
    if (!fnName && !/\bexport\s+default\s+function\b/.test(fm[0])) continue;
    const openP = nonStyleClean.indexOf("(", fm.index);
    const closeP = findBal(nonStyleClean, openP, "(", ")");
    if (closeP === -1) continue;
    let p = closeP + 1;
    while (p < nonStyleClean.length && /\s/.test(nonStyleClean[p])) p++;
    if (nonStyleClean[p] === ":") {
      p++;
      let tp = 0, tb = 0, tbr = 0, tq = null;
      while (p < nonStyleClean.length) {
        const tc = nonStyleClean[p];
        if (tq) { if (tc === "\\" && p + 1 < nonStyleClean.length) { p += 2; continue; } if (tc === tq || (tq !== "`" && tc === "\n")) tq = null; p++; continue; }
        if (tc === '"' || tc === "'" || tc === "`") tq = tc;
        else if (tc === "(") tp++;
        else if (tc === ")") tp = Math.max(0, tp - 1);
        else if (tc === "[") tb++;
        else if (tc === "]") tb = Math.max(0, tb - 1);
        else if (tp === 0 && tb === 0 && tbr === 0 && (tc === ";" || tc === "{")) break;
        else if (tc === "{") tbr++;
        else if (tc === "}") tbr = Math.max(0, tbr - 1);
        p++;
      }
    }
    if (nonStyleClean[p] === "{") {
      const endB = findBal(nonStyleClean, p, "{", "}");
      if (endB !== -1) evaluateComponent(openP, [p, endB + 1]);
    }
  }

  for (const am of nonStyleClean.matchAll(/(?:^|[;\r\n}])[ \t]*(?:export\s+)?(?:const|let|var)\s+([A-Z][A-Za-z0-9_$]*)\s*(?::[^=\n]+)?=\s*(?:(?:React\.)?(?:forwardRef|memo)\s*)?/g)) {
    if (isBlockedCodePos(am.index)) continue;
    let openP = am.index + am[0].length;
    if (/\b(?:forwardRef|memo)\b/.test(am[0])) {
      if (nonStyleClean[openP] === "<") {
        let ang = 0, q = null;
        const limit = Math.min(nonStyleClean.length, openP + 800);
        while (openP < limit) {
          const tc = nonStyleClean[openP];
          if (q) { if (tc === "\\" && openP + 1 < limit) { openP += 2; continue; } if (tc === q || (q !== "`" && tc === "\n")) q = null; openP++; continue; }
          if (tc === '"' || tc === "'" || tc === "`") q = tc;
          else if (tc === "<") ang++;
          else if (tc === ">" && nonStyleClean[openP - 1] !== "=") { ang--; if (ang === 0) { openP++; break; } }
          openP++;
        }
        if (ang !== 0) continue;
      }
      while (openP < nonStyleClean.length && /\s/.test(nonStyleClean[openP])) openP++;
      if (nonStyleClean[openP] !== "(") continue;
      openP++;
    }
    while (openP < nonStyleClean.length && /\s/.test(nonStyleClean[openP])) openP++;
    if (nonStyleClean.startsWith("async", openP) && /\s/.test(nonStyleClean[openP + 5] || "")) {
      openP += 5;
      while (openP < nonStyleClean.length && /\s/.test(nonStyleClean[openP])) openP++;
    }
    if (nonStyleClean[openP] !== "(") {
      const bareArrow = /^([A-Za-z_$][\w$]*)\s*=>/.exec(nonStyleClean.slice(openP, openP + 96));
      if (bareArrow) {
        const bodyRange = resolveBodySpanFromArrowOrBlock(openP + bareArrow[0].length);
        if (bodyRange) {
          const [bStart, bEnd] = bodyRange;
          const compTags = filterOpenTagsInSpan(markupCtx, bStart, bEnd);
          const spreadRe = new RegExp(`\\{\\s*\\.\\.\\.${bareArrow[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\}`);
          const propClsRe = new RegExp(`\\b${bareArrow[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\.\\s*className\\b`);
          for (const t of compTags) {
            const tagSlice = nonStyleClean.slice(t.start, t.end);
            if (!spreadRe.test(tagSlice) || propClsRe.test(tagSlice)) continue;
            const staticCls = inspectTagForStaticClassName(t);
            if (staticCls) {
              const ln = offsetToLine(nonStyleClean, staticCls.start);
              if (!seenLines.has(ln)) {
                seenLines.add(ln);
                findings.push({
                  file: filePath,
                  line: ln,
                  ruleId: "dsaf/no-classname-clobber",
                  tier: "reflex",
                  severity: "warning",
                  message: `Component spreads \`{...${bareArrow[1]}}\` with static \`className="..."\` without merging caller \`className\`.`,
                });
              }
            }
          }
        }
      }
      continue;
    }
    const closeP = findBal(nonStyleClean, openP, "(", ")");
    if (closeP === -1) continue;
    let p = closeP + 1;
    while (p < nonStyleClean.length && /\s/.test(nonStyleClean[p])) p++;
    if (nonStyleClean[p] === ":") {
      p++;
      let tp = 0, tb = 0, tbr = 0, tq = null;
      while (p < nonStyleClean.length) {
        const tc = nonStyleClean[p];
        if (tq) { if (tc === "\\" && p + 1 < nonStyleClean.length) { p += 2; continue; } if (tc === tq || (tq !== "`" && tc === "\n")) tq = null; p++; continue; }
        if (tc === '"' || tc === "'" || tc === "`") tq = tc;
        else if (tc === "(") tp++;
        else if (tc === ")") tp = Math.max(0, tp - 1);
        else if (tc === "[") tb++;
        else if (tc === "]") tb = Math.max(0, tb - 1);
        else if (tc === "{") tbr++;
        else if (tc === "}") tbr = Math.max(0, tbr - 1);
        else if (tp === 0 && tb === 0 && tbr === 0 && (tc === ";" || nonStyleClean.startsWith("=>", p))) break;
        p++;
      }
    }
    if (!nonStyleClean.startsWith("=>", p)) continue;
    evaluateComponent(openP, resolveBodySpanFromArrowOrBlock(p + 2));
  }
}

function scanComponentColorOverrideFindings(nonStyleClean, cleanComments, markupCtx, tailwindSpans, allowJsxForFile, sourcePatterns, filePath, findings) {
  if (!markupCtx || markupCtx.openTags.length === 0) return;
  const patterns = ["@/components/ui/*", ...(Array.isArray(sourcePatterns) ? sourcePatterns : [])].filter(Boolean);
  const matchImportSource = (src) => {
    for (const pat of patterns) {
      const p = String(pat).trim();
      if (!p) continue;
      if (p.endsWith("/*")) {
        const base = p.slice(0, -2);
        if (src === base || src.startsWith(`${base}/`)) return true;
      } else if (p.includes("*")) {
        if (matchStarWildcard(p, src)) return true;
      } else if (src === p || src.startsWith(p.endsWith("/") ? p : `${p}/`)) {
        return true;
      }
    }
    return false;
  };

  const importedComps = new Set();
  const importedNs = new Set();
  const isBlockedPos = createBlockedPosChecker(markupCtx, false);
  for (const hit of scanStaticImportsLinear(cleanComments, { allowSideEffect: false })) {
    if (isBlockedPos(hit.index)) continue;
    const spec = hit.clause.trim();
    if (!spec) continue;
    const src = hit.source.trim();
    if (!matchImportSource(src)) continue;
    const nsM = /\*\s+as\s+([A-Za-z_$][\w$]*)/.exec(spec);
    if (nsM) importedNs.add(nsM[1]);
    const braceM = /\{([^}]*)\}/.exec(spec);
    if (braceM) {
      for (const item of braceM[1].split(",")) {
        const clean = item.trim();
        if (!clean || /^type\s+/.test(clean)) continue;
        const asM = /\bas\s+([A-Za-z_$][\w$]*)$/.exec(clean);
        const name = asM ? asM[1] : clean;
        if (/^[A-Z]/.test(name)) importedComps.add(name);
      }
    }
    const withoutBraces = spec.replace(/\{[^}]*\}/g, "").replace(/\*\s+as\s+[A-Za-z_$][\w$]*/g, "").replace(/,/g, "").trim();
    if (withoutBraces && /^[A-Z][A-Za-z0-9_$]*$/.test(withoutBraces)) {
      importedComps.add(withoutBraces);
    }
  }
  if (importedComps.size === 0 && importedNs.size === 0) return;

  const isDsTag = (rawTag) => {
    if (importedComps.has(rawTag)) return true;
    const dot = rawTag.indexOf(".");
    return dot > 0 && importedNs.has(rawTag.slice(0, dot));
  };
  const findEnclosingTag = (idx) => findEnclosingOpenTagSorted(markupCtx, idx);
  const seenOffsets = new Set();
  for (const span of tailwindSpans) {
    const tag = findEnclosingTag(span.contentStart);
    if (!tag || !isDsTag(tag.rawTag)) continue;
    const masked = maskTailwindQuotedContentPreservingLines(span.content, "j", Boolean(span.isJsString), {
      preserveBracketQuotes: true,
    });
    const decMap = span.isJsString ? decodeJsTwEscapesWithMap(masked) : { text: masked, rawStarts: null, rawEnds: null };
    for (const { tok, index: tokIdx } of scanTwTokensWithOffsets(decMap.text)) {
      const parts = splitTwTokenParts(tok);
      if (!parts.valid || !isTwColorUtilityCore(parts.core)) continue;
      const rawOff = decMap.rawStarts && tokIdx >= 0 && tokIdx < decMap.rawStarts.length ? decMap.rawStarts[tokIdx] : tokIdx;
      const absOff = span.contentStart + rawOff;
      if (seenOffsets.has(absOff)) continue;
      seenOffsets.add(absOff);
      findings.push({
        file: filePath,
        line: offsetToLine(nonStyleClean, absOff),
        ruleId: "dsaf/no-component-color-override",
        tier: "reflex",
        severity: "warning",
        message: `Direct color utility \`${tok.replace(/\u001f/g, " ")}\` overrides imported DS component \`<${tag.rawTag}>\`.`,
      });
    }
  }

  const findBal = (srcStr, openIdx, oCh, cCh) =>
    findBalancedDelimEndSimple(srcStr, openIdx, oCh, cCh, allowJsxForFile, false, false);
  for (const tag of markupCtx.openTags) {
    if (!isDsTag(tag.rawTag)) continue;
    const tagSlice = nonStyleClean.slice(tag.start, tag.end);
    for (const sm of tagSlice.matchAll(/(?<![a-zA-Z0-9_-])style\s*=\s*\{/g)) {
      const absStyle = tag.start + sm.index;
      if (tag.attrValueSpans.some(([a, b]) => absStyle >= a && absStyle < b)) continue;
      const openB = absStyle + sm[0].length - 1;
      const closeB = findBal(nonStyleClean, openB, "{", "}");
      if (closeB === -1 || closeB >= tag.end) continue;
      const styleInner = nonStyleClean.slice(openB + 1, closeB);
      for (const km of styleInner.matchAll(/(?:(['"])([a-zA-Z-]+)\1|(?<![a-zA-Z0-9_$-])([a-zA-Z][a-zA-Z0-9_-]*))\s*:/g)) {
        const keyName = (km[2] || km[3] || "").toLowerCase();
        if (!DS_OVERRIDE_STYLE_COLOR_KEYS.has(keyName)) continue;
        const absOff = openB + 1 + km.index;
        if (seenOffsets.has(absOff)) continue;
        seenOffsets.add(absOff);
        findings.push({
          file: filePath,
          line: offsetToLine(nonStyleClean, absOff),
          ruleId: "dsaf/no-component-color-override",
          tier: "reflex",
          severity: "warning",
          message: `Inline \`style={{ ${km[2] || km[3]} }}\` color override on imported DS component \`<${tag.rawTag}>\`.`,
        });
      }
    }
  }
}

function normalizeCssFocusBranchBase(branch) {
  const norm = normalizeCssSelectorCase(String(branch || ""))
    .replace(/(?<!\\):focus(?=:focus-visible(?![a-z-]))/gi, "")
    .replace(/((?<!\\):focus-visible):focus(?![a-z-])/gi, "$1");
  const { segs, combs } = splitSelectorChain(norm);
  if (segs.length === 0) return norm.trim();
  return joinSelectorChain(
    segs.map((seg) => stripFocusFromCompound(stripNotPseudo(seg)) || "*"),
    combs
  );
}

function hasVisibleCssFocusOutlineOrShadow(body) {
  const rawBody = String(body || "");
  const maskedBody = maskCssQuotedStringsPreservingLines(rawBody);
  const cssDeclBody = maskAtApplyDeclsPreservingLines(maskCssUrlsPreservingLines(maskedBody));

  // Track last-wins outline state cleanly so `outline: none` / `outline-width: 0` does NOT trigger focus-outline-keyboard-only
  let outlineShorthand = null;
  let outlineStyle = null;
  let outlineWidth = null;
  let outlineColor = null;
  for (const m of cssDeclBody.matchAll(/(?<![a-zA-Z0-9_$@-])(outline|outline-style|outline-width|outline-color)\s*:\s*((?:[^#;{}]|#\{[^{}]*\}|#(?!\{))+)/gi)) {
    const prop = m[1].toLowerCase();
    const info = classifyOutlineDecl(prop, m[2]);
    if (prop === "outline") {
      outlineShorthand = { state: info.state, imp: info.isImportant };
      outlineStyle = null;
      outlineWidth = null;
      outlineColor = null;
    } else if (prop === "outline-style") {
      outlineStyle = { state: info.state, imp: info.isImportant };
    } else if (prop === "outline-width") {
      outlineWidth = { state: info.state, imp: info.isImportant };
    } else if (prop === "outline-color") {
      outlineColor = { state: info.state, imp: info.isImportant };
    }
  }
  const hasVisibleOutline = (() => {
    if (outlineStyle?.state === "invisible") return false;
    if (outlineWidth?.state === "invisible") return false;
    if (outlineColor?.state === "invisible") return false;
    if (outlineShorthand?.state === "visible") return true;
    if (outlineStyle?.state === "visible") return true;
    return false;
  })();
  if (hasVisibleOutline) return true;

  let winBox = null;
  for (const bm of cssDeclBody.matchAll(/(?<![a-zA-Z0-9_$@-])box-shadow\s*:\s*((?:[^#;{}]|#\{[^{}]*\}|#(?!\{))+)/gi)) {
    const imp = /!\s*important\b/i.test(bm[1]);
    if (!winBox || imp || !winBox.imp) {
      winBox = { raw: bm[1].replace(/!\s*important\b/gi, "").trim(), imp };
    }
  }
  if (
    winBox &&
    winBox.raw &&
    !/^(?:none|0|initial|inherit|unset)$/i.test(winBox.raw) &&
    splitTopLevelCommas(winBox.raw).some((layer) => isBoxShadowLayerVisible(layer))
  ) {
    return true;
  }

  // Also detect `@apply` visible focus rings/outlines directly inside `:focus` CSS rules
  const applyMasked = maskAtApplyQuotedStringsPreservingLines(rawBody, "j", { preserveBracketQuotes: true });
  const focusVisUtilRe = new RegExp(`^(?:${TW_RING_VIS_BODY}|${TW_OUTLINE_VIS_BODY})$`, "i");
  for (const am of extractAtApplyStatements(applyMasked)) {
    const stmt = applyMasked.slice(am.bodyStart, am.bodyEnd).replace(/\s*!\s*important\s*$/i, "");
    for (const { tok } of scanTwTokensWithOffsets(stmt)) {
      const info = splitTailwindVariants(tok);
      if (info.focusKind === "focus-visible") continue;
      if (isInvisibleTwFocusUtility(tok)) continue;
      const parts = splitTwTokenParts(tok);
      if (parts.valid && focusVisUtilRe.test(parts.core)) return true;
    }
  }
  return false;
}

function collectFocusVisibleSiblingKeys(blocks) {
  const keys = new Set();
  for (const b of blocks || []) {
    if (b?.inKeyframes || b?.inStartingStyle) continue;
    const eff = b.resolvedSelector || b.selector || "";
    for (const br of splitTopLevelCommas(eff)) {
      const outer = maskSelectorBrackets(stripNotPseudo(br));
      const hasFv = /(?<!\\):focus-visible(?![a-zA-Z0-9_-])/i.test(outer);
      const hasNotFv = /(?<!\\):focus(?![a-zA-Z0-9_-])/i.test(outer) && /(?<!\\):not\(\s*:focus-visible\s*\)/i.test(br);
      if (hasFv || hasNotFv) {
        keys.add(normalizeCssFocusBranchBase(br));
      }
    }
  }
  return keys;
}

function scanPhysicalStylePropsForRtl(srcSlice, baseOff, isCssDecl, lineSrc, filePath, findings, seenOffsets) {
  if (isCssDecl) {
    const masked = maskAtApplyDeclsPreservingLines(maskCssUrlsPreservingLines(maskCssQuotedStringsPreservingLines(srcSlice)));
    for (const m of masked.matchAll(/(?<![a-zA-Z0-9_$@-])(margin-left|margin-right|padding-left|padding-right|border-left(?:-(?:width|style|color))?|border-right(?:-(?:width|style|color))?)\s*:\s*([^;{}]+)/gi)) {
      const propLow = m[1].toLowerCase();
      const rep = CSS_PHYSICAL_LOGICAL_MAP[propLow];
      if (!rep) continue;
      const absOff = baseOff + m.index;
      if (seenOffsets.has(absOff)) continue;
      seenOffsets.add(absOff);
      findings.push({
        file: filePath,
        line: offsetToLine(lineSrc, absOff),
        ruleId: "dsaf/no-physical-properties",
        tier: "reflex",
        severity: "warning",
        message: `Physical CSS property \`${propLow}\` under RTL/i18n context; use logical \`${rep}\`.`,
      });
    }
    for (const m of masked.matchAll(/(?<![a-zA-Z0-9_$@-])text-align\s*:\s*(left|right)\b/gi)) {
      const side = m[1].toLowerCase();
      const absOff = baseOff + m.index;
      if (seenOffsets.has(absOff)) continue;
      seenOffsets.add(absOff);
      findings.push({
        file: filePath,
        line: offsetToLine(lineSrc, absOff),
        ruleId: "dsaf/no-physical-properties",
        tier: "reflex",
        severity: "warning",
        message: `Physical \`text-align: ${side}\` under RTL/i18n context; use \`text-align: ${side === "left" ? "start" : "end"}\`.`,
      });
    }
    return;
  }

  // JSX style={{ ... }} object literal scan
  for (const km of srcSlice.matchAll(/(?:(['"])([a-zA-Z-]+)\1|(?<![a-zA-Z0-9_$-])([a-zA-Z][a-zA-Z0-9_-]*))\s*:\s*([^,}\n]+)?/g)) {
    const rawKey = km[2] || km[3] || "";
    const absOff = baseOff + km.index;
    if (seenOffsets.has(absOff)) continue;
    const cssLogical = CSS_PHYSICAL_LOGICAL_MAP[rawKey.toLowerCase()];
    const jsLogical = JS_PHYSICAL_LOGICAL_MAP[rawKey];
    if (cssLogical || jsLogical) {
      seenOffsets.add(absOff);
      findings.push({
        file: filePath,
        line: offsetToLine(lineSrc, absOff),
        ruleId: "dsaf/no-physical-properties",
        tier: "reflex",
        severity: "warning",
        message: `Physical style property \`${rawKey}\` under RTL/i18n context; use logical \`${jsLogical || cssLogical}\`.`,
      });
      continue;
    }
    if (rawKey === "textAlign" || rawKey.toLowerCase() === "text-align") {
      const valM = /^['"`]\s*(left|right)\s*['"`]/i.exec(String(km[4] || "").trim());
      if (valM) {
        const side = valM[1].toLowerCase();
        seenOffsets.add(absOff);
        findings.push({
          file: filePath,
          line: offsetToLine(lineSrc, absOff),
          ruleId: "dsaf/no-physical-properties",
          tier: "reflex",
          severity: "warning",
          message: `Physical \`textAlign: "${side}"\` under RTL/i18n context; use \`"${side === "left" ? "start" : "end"}"\`.`,
        });
      }
    }
  }
}

function mapPhysicalTwCoreToLogical(core) {
  const c = String(core || "");
  for (const rule of TW_PHYSICAL_RULES) {
    const m = rule.re.exec(c);
    if (m) {
      return rule.map(m[1] ?? "", m[2] ?? "");
    }
  }
  return null;
}

function checkCssBlocksWave1({
  parsedSlices,
  allUnscopedDocBlocks,
  allScopedDocBlocks,
  externalBlocks,
  cleanComments,
  filePath,
  findings,
  includeFloor,
  includeReflex,
  rtlEnabled,
  hasSemanticTokens,
  seenPhysOffsets,
  seenCursorOffsets,
  seenFocusOffsets,
}) {
  const allDocBlocks = parsedSlices.flatMap((p) => p.cssBlocks);
  const docHasDisabledCss = allDocBlocks.some((b) => !b.inKeyframes && isCssDisabledSelector(b.resolvedSelector || b.selector, false));
  const pointerOffSubjects =
    includeFloor && docHasDisabledCss ? collectCssDisabledPointerOffSubjects([...allDocBlocks, ...(externalBlocks || [])]) : null;
  const unscopedFvKeys = includeReflex ? collectFocusVisibleSiblingKeys([...allUnscopedDocBlocks, ...externalBlocks]) : null;
  const scopedFvKeys =
    includeReflex && allScopedDocBlocks.length > 0
      ? collectFocusVisibleSiblingKeys([...allScopedDocBlocks, ...allUnscopedDocBlocks, ...externalBlocks])
      : unscopedFvKeys;

  const isHoverGuardSkip = (br) => !/(?<!\\):focus(?:-visible)?(?![a-zA-Z0-9_-])/i.test(maskSelectorBrackets(stripNotPseudo(br)));

  for (const { slice, cssBlocks } of parsedSlices) {
    const fvKeys = !includeReflex
      ? null
      : slice.isBlockIsolatedScope
      ? collectFocusVisibleSiblingKeys([...cssBlocks, ...allUnscopedDocBlocks, ...externalBlocks])
      : slice.isScoped
      ? scopedFvKeys
      : unscopedFvKeys;

    for (const blk of cssBlocks) {
      if (blk.inKeyframes || blk.inStartingStyle) continue;
      const effSelector = blk.resolvedSelector || blk.selector || "";
      const docBodyStart = slice.baseOffset + blk.bodyStart;
      const selStart = typeof blk.selectorStart === "number" ? blk.selectorStart : blk.bodyStart;
      const hdrSnippet = slice.text.slice(selStart, blk.bodyStart);
      const nonWsRel = hdrSnippet.search(/\S/);
      const docHeaderOffset = slice.baseOffset + selStart + (nonWsRel >= 0 ? nonWsRel : 0);

      // 1b (Floor): CSS :hover on button/control lacking :not(:disabled) when disabled styling exists in file
      if (includeFloor && isCssControlHoverWithoutDisabledGuard(effSelector, docHasDisabledCss, pointerOffSubjects)) {
        findings.push({
          file: filePath,
          line: offsetToLine(cleanComments, docHeaderOffset),
          ruleId: "dsaf/no-hover-on-disabled",
          tier: "floor",
          severity: "error",
          message: `CSS \`:hover\` selector \`${effSelector.trim()}\` lacks \`:not(:disabled)\` / \`:not([aria-disabled="true"])\` guard.`,
        });
      }

      const applyMaskedBody = maskAtApplyQuotedStringsPreservingLines(String(blk.body || ""), "j", { preserveBracketQuotes: true });
      const applyStmts = extractAtApplyStatements(applyMaskedBody).map((am) => {
        const stmtRaw = applyMaskedBody.slice(am.bodyStart, am.bodyEnd);
        const stmtClean = stmtRaw.replace(/\s*!\s*important\s*$/i, "");
        return { appBase: slice.baseOffset + blk.bodyStart + am.bodyStart, stmtClean };
      });

      // 1b (Floor): @apply disabled:* paired with unguarded hover:* inside CSS rule body
      if (includeFloor && applyStmts.length > 0) {
        const allBlockTokens = [];
        const tokenMeta = [];
        for (const am of applyStmts) {
          for (const { tok, index: tokIdx } of scanTwTokensWithOffsets(am.stmtClean)) {
            tokenMeta.push({ tok, absOff: am.appBase + tokIdx });
            allBlockTokens.push(tok);
          }
        }
        const hovRes = analyzeTwHoverDisabledTokens(allBlockTokens);
        if (hovRes.unguardedHoverIndexes.length > 0) {
          const firstBad = tokenMeta[hovRes.unguardedHoverIndexes[0].tokenIndex];
          if (firstBad) {
            findings.push({
              file: filePath,
              line: offsetToLine(cleanComments, firstBad.absOff),
              ruleId: "dsaf/no-hover-on-disabled",
              tier: "floor",
              severity: "error",
              message: `\`@apply\` mixes \`disabled:\` with unguarded \`hover:\` utility \`${firstBad.tok}\`; use \`enabled:hover:\` or \`disabled:hover:\`.`,
            });
          }
        }
      }

      if (!includeReflex) continue;

      // 1c (Reflex): CSS :disabled / [aria-disabled="true"] { cursor: pointer; }
      if (isCssDisabledSelector(effSelector, false)) {
        const maskedDeclBody = maskAtApplyDeclsPreservingLines(maskCssUrlsPreservingLines(maskCssQuotedStringsPreservingLines(blk.body)));
        for (const cm of maskedDeclBody.matchAll(/(?<![a-zA-Z0-9_$@-])cursor\s*:\s*([^;{}]+)/gi)) {
          const valClean = stripCssParens(cm[1].replace(/!\s*important\b/gi, "").trim()).trim();
          if (/^pointer$/i.test(valClean)) {
            const absOff = docBodyStart + cm.index;
            if (!seenCursorOffsets.has(absOff)) {
              seenCursorOffsets.add(absOff);
              findings.push({
                file: filePath,
                line: offsetToLine(cleanComments, absOff),
                ruleId: "dsaf/disabled-cursor",
                tier: "reflex",
                severity: "warning",
                message: "Disabled selector declares `cursor: pointer`; use `cursor: default` or `cursor: not-allowed`.",
              });
            }
          }
        }
      }

      // 1c (Reflex): @apply disabled:cursor-pointer
      for (const am of applyStmts) {
        for (const { tok, index: tokIdx } of scanTwTokensWithOffsets(am.stmtClean)) {
          if (isTwDisabledCursorToken(tok)) {
            const absOff = am.appBase + tokIdx;
            if (!seenCursorOffsets.has(absOff)) {
              seenCursorOffsets.add(absOff);
              findings.push({
                file: filePath,
                line: offsetToLine(cleanComments, absOff),
                ruleId: "dsaf/disabled-cursor",
                tier: "reflex",
                severity: "warning",
                message: `Disabled utility \`${tok}\` keeps \`cursor-pointer\`; use \`disabled:cursor-default\` or \`disabled:cursor-not-allowed\`.`,
              });
            }
          }
        }
      }

      // 1d (Reflex, RTL-gated): physical CSS properties inside rule body
      if (rtlEnabled) {
        scanPhysicalStylePropsForRtl(blk.body, docBodyStart, true, cleanComments, filePath, findings, seenPhysOffsets);
      }

      // 1e (Reflex): CSS :focus setting visible outline/box-shadow without :focus-visible sibling
      const focusBranchesNeedingFv = splitTopLevelCommas(effSelector).filter((br) => {
        if (/(?<!\\):not\(\s*:focus-visible\s*\)/i.test(br)) return false;
        const outerNoNot = maskSelectorBrackets(stripNotPseudo(br));
        if (/(?<!\\):focus-visible(?![a-zA-Z0-9_-])/i.test(outerNoNot)) return false;
        if (!/(?<!\\):focus(?![a-zA-Z0-9_-])/i.test(outerNoNot)) return false;
        const baseKey = normalizeCssFocusBranchBase(br);
        return !fvKeys || !fvKeys.has(baseKey);
      });
      if (focusBranchesNeedingFv.length > 0 && hasVisibleCssFocusOutlineOrShadow(blk.body)) {
        const absOff = docHeaderOffset;
        if (!seenFocusOffsets.has(absOff)) {
          seenFocusOffsets.add(absOff);
          findings.push({
            file: filePath,
            line: offsetToLine(cleanComments, absOff),
            ruleId: "dsaf/focus-outline-keyboard-only",
            tier: "reflex",
            severity: "warning",
            message: `CSS \`:focus\` sets visible focus styling on \`${effSelector.trim()}\` without a \`:focus-visible\` sibling.`,
          });
        }
      }

      // 1e (Reflex): @apply focus:ring-* / focus:outline-* inside non-:focus-visible CSS rules
      if (applyStmts.length > 0 && splitTopLevelCommas(effSelector).every(isHoverGuardSkip)) {
        const allBlockTokens = [];
        const tokenMeta = [];
        for (const am of applyStmts) {
          for (const { tok, index: tokIdx } of scanTwTokensWithOffsets(am.stmtClean)) {
            tokenMeta.push({ tok, absOff: am.appBase + tokIdx });
            allBlockTokens.push(tok);
          }
        }
        const hasFvSibling = allBlockTokens.some((t) => splitTailwindVariants(t).focusKind === "focus-visible");
        for (const item of tokenMeta) {
          if (isTwKeyboardOnlyFocusToken(item.tok, hasFvSibling) && !seenFocusOffsets.has(item.absOff)) {
            seenFocusOffsets.add(item.absOff);
            findings.push({
              file: filePath,
              line: offsetToLine(cleanComments, item.absOff),
              ruleId: "dsaf/focus-outline-keyboard-only",
              tier: "reflex",
              severity: "warning",
              message: `\`@apply\` focus utility \`${item.tok}\` triggers on mouse click; use \`focus-visible:*\`.`,
            });
          }
        }
      }
    }
  }

  // Note: dark: / spectral / role-mismatch in @apply are scanned uniformly via `twSurface` in `scanTwSurfaceWave1`
  void hasSemanticTokens;
}

function scanMarkupTwAttrWave1({
  nonStyleClean,
  markupCtx,
  tailwindSpans,
  allowJsxForFile,
  filePath,
  findings,
  includeFloor,
  includeReflex,
  seenCursorOffsets,
  seenFocusOffsets,
}) {
  const findEnclosingTag = (idx) => innermostOpenTagAt(markupCtx?.openTags || [], idx);
  const findBal = (srcStr, openIdx, oCh, cCh) =>
    findBalancedDelimEndSimple(srcStr, openIdx, oCh, cCh, allowJsxForFile, false, false);

  const scanSpanWithMap = (span) => {
    const masked = maskTailwindQuotedContentPreservingLines(span.content, "j", Boolean(span.isJsString), {
      preserveBracketQuotes: true,
    });
    return span.isJsString ? decodeJsTwEscapesWithMap(masked) : { text: masked, rawStarts: null, rawEnds: null };
  };
  const mapRawOff = (decMap, tokIdx) =>
    decMap.rawStarts && tokIdx >= 0 && tokIdx < decMap.rawStarts.length ? decMap.rawStarts[tokIdx] : tokIdx;

  const seenHoverDisabledSpans = new Set();
  const seenUselessHoverTags = new Set();
  const tagInteractiveAttrCache = new WeakMap();
  const hasInteractiveTagAttr = (encTag) => {
    const cached = tagInteractiveAttrCache.get(encTag);
    if (cached !== undefined) return cached;
    const tagSlice = nonStyleClean.slice(encTag.start, encTag.end);
    // Strip quoted attr values before checking attribute names to ignore strings inside unrelated props
    const tagChars = tagSlice.split("");
    for (const [vs, ve] of encTag.attrValueSpans) {
      const rs = Math.max(0, vs - encTag.start);
      const re = Math.min(tagSlice.length, ve - encTag.start);
      for (let k = rs; k < re; k++) if (tagChars[k] !== "\n") tagChars[k] = " ";
    }
    const res = nonInteractiveAttrCheckRe.test(tagChars.join(""));
    tagInteractiveAttrCache.set(encTag, res);
    return res;
  };
  const nonInteractiveAttrCheckRe =
    /(?<![a-zA-Z0-9_$-])(?:onClick(?:Capture)?|onDoubleClick|onKeyDown(?:Capture)?|onKeyUp|onKeyPress|onPointerDown|onMouseDown|on:(?:click|keydown)|(?:@|v-on:)(?:click|keydown)|onclick|onkeydown|role|tabIndex|tabindex|contentEditable|contenteditable)\s*=/;

  for (const attr of tailwindSpans) {
    const decMap = scanSpanWithMap(attr);
    const localToks = scanTwTokensWithOffsets(decMap.text);
    const siblingMasked = maskTailwindQuotedContentPreservingLines(attr.siblingClasses || "", "j", false, {
      preserveBracketQuotes: true,
    });
    const siblingToks = siblingMasked ? scanTwTokensWithOffsets(siblingMasked).map((x) => x.tok) : [];

    // 1b (Floor): disabled:* + unguarded hover:* on same class list
    if (includeFloor && !seenHoverDisabledSpans.has(attr.contentStart)) {
      const localAnalysis = analyzeTwHoverDisabledTokens(localToks.map((x) => x.tok));
      const sibAnalysis = siblingToks.length > 0 ? analyzeTwHoverDisabledTokens(siblingToks) : { hasDisabled: false, hasHoverGuard: false };
      const combinedHasDisabled = localAnalysis.hasDisabled || sibAnalysis.hasDisabled;
      const combinedHasGuard = localAnalysis.hasHoverGuard || sibAnalysis.hasHoverGuard;
      if (combinedHasDisabled && !combinedHasGuard && localToks.length > 0) {
        const unguardedLocal = [];
        for (let i = 0; i < localToks.length; i++) {
          const tok = localToks[i].tok;
          const parts = splitTwTokenParts(tok);
          if (!parts.valid || parts.variantCount === 0) continue;
          const varSegs = splitTwColonSegmentsRaw(tok.slice(0, Math.max(0, parts.coreStart - 1)));
          const hasDis = varSegs.some((s) => isDisabledTwVariantSeg(s.seg));
          const hasEn = varSegs.some((s) => isEnabledTwGuardSeg(s.seg));
          const hasHov = varSegs.some((s) => isSelfHoverTwSeg(s.seg));
          if (hasHov && !hasDis && !hasEn) {
            unguardedLocal.push(localToks[i]);
          }
        }
        if (unguardedLocal.length > 0) {
          seenHoverDisabledSpans.add(attr.contentStart);
          const firstHit = unguardedLocal[0];
          const absOff = attr.contentStart + mapRawOff(decMap, firstHit.index);
          findings.push({
            file: filePath,
            line: offsetToLine(nonStyleClean, absOff),
            ruleId: "dsaf/no-hover-on-disabled",
            tier: "floor",
            severity: "error",
            message: `Tailwind \`disabled:\` utility paired with unguarded \`${firstHit.tok}\`; guard with \`enabled:hover:*\` or \`disabled:hover:*\`.`,
          });
        }
      }
    }

    if (!includeReflex) continue;

    // 1c (Reflex): disabled:cursor-pointer
    for (const item of localToks) {
      if (isTwDisabledCursorToken(item.tok)) {
        const absOff = attr.contentStart + mapRawOff(decMap, item.index);
        if (!seenCursorOffsets.has(absOff)) {
          seenCursorOffsets.add(absOff);
          findings.push({
            file: filePath,
            line: offsetToLine(nonStyleClean, absOff),
            ruleId: "dsaf/disabled-cursor",
            tier: "reflex",
            severity: "warning",
            message: `Disabled utility \`${item.tok}\` sets pointer cursor; use \`disabled:cursor-default\` or \`disabled:cursor-not-allowed\`.`,
          });
        }
      }
    }

    // 1e (Reflex): focus:ring-* / focus:outline-* without focus-visible: sibling (skips outline-none/outline-0)
    const hasFvSibling =
      localToks.some((x) => splitTailwindVariants(x.tok).focusKind === "focus-visible") ||
      siblingToks.some((t) => splitTailwindVariants(t).focusKind === "focus-visible");
    for (const item of localToks) {
      if (isTwKeyboardOnlyFocusToken(item.tok, hasFvSibling)) {
        const absOff = attr.contentStart + mapRawOff(decMap, item.index);
        if (!seenFocusOffsets.has(absOff)) {
          seenFocusOffsets.add(absOff);
          findings.push({
            file: filePath,
            line: offsetToLine(nonStyleClean, absOff),
            ruleId: "dsaf/focus-outline-keyboard-only",
            tier: "reflex",
            severity: "warning",
            message: `Focus utility \`${item.tok}\` triggers on mouse click without \`focus-visible:\` sibling; use \`focus-visible:*\`.`,
          });
        }
      }
    }

    // 1j (Reflex): hover:* on non-interactive tags lacking onClick/onKeyDown/role=/tabIndex/group/peer
    const encTag = findEnclosingTag(attr.contentStart);
    if (encTag && !seenUselessHoverTags.has(encTag.start)) {
      const tagNameLow = String(encTag.tag || encTag.rawTag || "").toLowerCase();
      if (NON_UI_INTERACTIVE_TAGS.has(tagNameLow)) {
        const hasInteractiveAttr = hasInteractiveTagAttr(encTag);
        const hasGroupOrPeer =
          localToks.some((x) => /^(?:group|peer)(?:\/[a-zA-Z0-9_-]+)?$/.test(splitTwTokenParts(x.tok).core)) ||
          siblingToks.some((t) => /^(?:group|peer)(?:\/[a-zA-Z0-9_-]+)?$/.test(splitTwTokenParts(t).core));
        if (!hasInteractiveAttr && !hasGroupOrPeer) {
          const hoverHit = localToks.find((item) => {
            if (isTwOutlineRemoval(item.tok)) return false;
            const info = splitTailwindVariants(item.tok);
            if (info.relScope !== null) return false;
            const parts = splitTwTokenParts(item.tok);
            if (!parts.valid || parts.variantCount === 0) return false;
            const varSegs = splitTwColonSegmentsRaw(item.tok.slice(0, Math.max(0, parts.coreStart - 1)));
            return varSegs.some((s) => isSelfHoverTwSeg(s.seg));
          });
          if (hoverHit) {
            seenUselessHoverTags.add(encTag.start);
            const absOff = attr.contentStart + mapRawOff(decMap, hoverHit.index);
            findings.push({
              file: filePath,
              line: offsetToLine(nonStyleClean, absOff),
              ruleId: "dsaf/no-useless-hover",
              tier: "reflex",
              severity: "warning",
              message: `Hover utility \`${hoverHit.tok}\` on non-interactive \`<${encTag.rawTag}>\` without click/keyboard/role handler.`,
            });
          }
        }
      }
    }
  }
  void findBal;
}

function scanTwSurfaceWave1({
  twSurface,
  twRawStarts,
  filePath,
  findings,
  rtlEnabled,
  hasSemanticTokens,
  seenPhysOffsets,
}) {
  const seenOffsets = new Set();
  const mapOff = (idx) => (twRawStarts && idx >= 0 && idx < twRawStarts.length && twRawStarts[idx] != null ? twRawStarts[idx] : idx);

  for (const { tok, index: tokIdx } of scanTwTokensWithOffsets(twSurface)) {
    const parts = splitTwTokenParts(tok);
    if (!parts.valid) continue;
    const rawOff = mapOff(tokIdx);
    const lineNum = offsetToLine(twSurface, tokIdx);
    const varSegs =
      parts.variantCount > 0 ? splitTwColonSegmentsRaw(tok.slice(0, Math.max(0, parts.coreStart - 1))) : [];

    // 1d (Reflex, RTL-gated): Tailwind physical spacing/position/alignment utilities
    if (rtlEnabled) {
      const logicalRep = mapPhysicalTwCoreToLogical(parts.core);
      if (logicalRep && !seenPhysOffsets.has(rawOff)) {
        seenPhysOffsets.add(rawOff);
        findings.push({
          file: filePath,
          line: lineNum,
          ruleId: "dsaf/no-physical-properties",
          tier: "reflex",
          severity: "warning",
          message: `Physical Tailwind utility \`${tok}\` under RTL/i18n context; use logical \`${tok.slice(0, parts.coreStart)}${logicalRep}\`.`,
        });
      }
    }

    // 1g (Reflex, DS semantic token-gated): dark:bg-* / dark:text-* / dark:border-* local overrides
    if (
      hasSemanticTokens &&
      varSegs.some((s) => s.seg.replace(/^!+/, "").trim().toLowerCase() === "dark") &&
      isTwColorUtilityCore(parts.core, new Set(["bg", "text", "border"]))
    ) {
      const key = `1g:${rawOff}`;
      if (!seenOffsets.has(key)) {
        seenOffsets.add(key);
        findings.push({
          file: filePath,
          line: lineNum,
          ruleId: "dsaf/no-dark-variant-override",
          tier: "reflex",
          severity: "warning",
          message: `Local \`dark:\` color override \`${tok}\` bypasses semantic theme tokens.`,
        });
      }
    }

    // 1h (Reflex, DS semantic token-gated): raw Tailwind spectral colors (bg-red-500, text-blue-600, etc.)
    if (hasSemanticTokens && TW_SPECTRAL_COLOR_RE.test(parts.core)) {
      const key = `1h:${rawOff}`;
      if (!seenOffsets.has(key)) {
        seenOffsets.add(key);
        findings.push({
          file: filePath,
          line: lineNum,
          ruleId: "dsaf/no-spectral-tailwind-color",
          tier: "reflex",
          severity: "warning",
          message: `Raw Tailwind spectral color \`${tok}\`; use semantic design tokens instead.`,
        });
      }
    }

    // 1i (Reflex): semantic token role mismatch (bg-*-foreground, text-*-background, border-*-foreground)
    if (
      TOKEN_ROLE_MISMATCH_BG_RE.test(parts.core) ||
      TOKEN_ROLE_MISMATCH_TEXT_RE.test(parts.core) ||
      TOKEN_ROLE_MISMATCH_BORDER_RE.test(parts.core)
    ) {
      const key = `1i:${rawOff}`;
      if (!seenOffsets.has(key)) {
        seenOffsets.add(key);
        findings.push({
          file: filePath,
          line: lineNum,
          ruleId: "dsaf/token-role-mismatch",
          tier: "reflex",
          severity: "warning",
          message: `Semantic color token role mismatch \`${tok}\`; foreground tokens belong on text/borders and background tokens on surfaces.`,
        });
      }
    }
  }
}

const A11Y_VOID_HTML_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const A11Y_NON_INTERACTIVE_TAGS = new Set([
  "div",
  "span",
  "p",
  "section",
  "article",
  "header",
  "footer",
  "main",
  "aside",
  "nav",
  "li",
  "ul",
  "ol",
  "dl",
  "dt",
  "dd",
  "td",
  "th",
  "tr",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "caption",
  "img",
  "figure",
  "figcaption",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "label",
  "form",
  "fieldset",
  "legend",
  "blockquote",
  "pre",
  "code",
  "strong",
  "em",
  "small",
  "i",
  "b",
  "u",
  "s",
  "time",
  "address",
  "svg",
  "canvas",
]);
// dsaf/a11y-click-events-have-key-events: advice for surfaces a native <button> or <a> cannot replace.
const A11Y_CLICK_KEY_CANVAS_ADVICE =
  "a drawing surface cannot become a `<button>`, so make it focusable (`tabIndex={0}`) and handle the keys that match each pointer action, or provide an equivalent keyboard-operable control next to it.";
const A11Y_CLICK_KEY_CONTAINER_ADVICE = "keep the element and put a native `<button>` or `<a>` inside it, or add a keyboard handler and make it focusable.";
const A11Y_CLICK_KEY_ADVICE = {
  canvas: A11Y_CLICK_KEY_CANVAS_ADVICE,
  li: A11Y_CLICK_KEY_CONTAINER_ADVICE,
  tr: A11Y_CLICK_KEY_CONTAINER_ADVICE,
  td: A11Y_CLICK_KEY_CONTAINER_ADVICE,
  th: A11Y_CLICK_KEY_CONTAINER_ADVICE,
  dt: A11Y_CLICK_KEY_CONTAINER_ADVICE,
  dd: A11Y_CLICK_KEY_CONTAINER_ADVICE,
};

const A11Y_INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "checkbox",
  "radio",
  "slider",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "combobox",
  "option",
  "textbox",
  "spinbutton",
  "searchbox",
  "scrollbar",
  "treeitem",
]);

const A11Y_VALID_ARIA_ROLES = new Set([
  "alert",
  "alertdialog",
  "application",
  "article",
  "banner",
  "blockquote",
  "button",
  "caption",
  "cell",
  "checkbox",
  "code",
  "columnheader",
  "combobox",
  "complementary",
  "comment",
  "contentinfo",
  "definition",
  "deletion",
  "dialog",
  "directory",
  "document",
  "emphasis",
  "feed",
  "figure",
  "form",
  "generic",
  "graphics-document",
  "graphics-object",
  "graphics-symbol",
  "grid",
  "gridcell",
  "group",
  "heading",
  "image",
  "img",
  "insertion",
  "link",
  "list",
  "listbox",
  "listitem",
  "log",
  "main",
  "mark",
  "marquee",
  "math",
  "menu",
  "menubar",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "meter",
  "navigation",
  "none",
  "note",
  "option",
  "paragraph",
  "presentation",
  "progressbar",
  "radio",
  "radiogroup",
  "region",
  "row",
  "rowgroup",
  "rowheader",
  "scrollbar",
  "search",
  "searchbox",
  "separator",
  "slider",
  "spinbutton",
  "status",
  "strong",
  "subscript",
  "suggestion",
  "superscript",
  "switch",
  "tab",
  "table",
  "tablist",
  "tabpanel",
  "term",
  "textbox",
  "time",
  "timer",
  "toolbar",
  "tooltip",
  "tree",
  "treegrid",
  "treeitem",
]);

const A11Y_VALID_ARIA_PROPS = new Set([
  "aria-activedescendant",
  "aria-atomic",
  "aria-autocomplete",
  "aria-braillelabel",
  "aria-brailleroledescription",
  "aria-busy",
  "aria-checked",
  "aria-colcount",
  "aria-colindex",
  "aria-colindextext",
  "aria-colspan",
  "aria-controls",
  "aria-current",
  "aria-describedby",
  "aria-description",
  "aria-details",
  "aria-disabled",
  "aria-dropeffect",
  "aria-errormessage",
  "aria-expanded",
  "aria-flowto",
  "aria-grabbed",
  "aria-haspopup",
  "aria-hidden",
  "aria-invalid",
  "aria-keyshortcuts",
  "aria-label",
  "aria-labelledby",
  "aria-level",
  "aria-live",
  "aria-modal",
  "aria-multiline",
  "aria-multiselectable",
  "aria-orientation",
  "aria-owns",
  "aria-placeholder",
  "aria-posinset",
  "aria-pressed",
  "aria-readonly",
  "aria-relevant",
  "aria-required",
  "aria-roledescription",
  "aria-rowcount",
  "aria-rowindex",
  "aria-rowindextext",
  "aria-rowspan",
  "aria-selected",
  "aria-setsize",
  "aria-sort",
  "aria-valuemax",
  "aria-valuemin",
  "aria-valuenow",
  "aria-valuetext",
]);

const A11Y_ARIA_BOOL_PROPS = new Set([
  "aria-atomic",
  "aria-busy",
  "aria-disabled",
  "aria-grabbed",
  "aria-hidden",
  "aria-modal",
  "aria-multiline",
  "aria-multiselectable",
  "aria-readonly",
  "aria-required",
]);

const A11Y_ARIA_TRISTATE_PROPS = new Set(["aria-checked", "aria-pressed"]);

const A11Y_ARIA_TOKEN_VALUES = new Map([
  ["aria-expanded", new Set(["true", "false", "undefined"])],
  ["aria-selected", new Set(["true", "false", "undefined"])],
  ["aria-invalid", new Set(["true", "false", "grammar", "spelling"])],
  ["aria-current", new Set(["page", "step", "location", "date", "time", "true", "false"])],
  ["aria-autocomplete", new Set(["inline", "list", "both", "none"])],
  ["aria-haspopup", new Set(["true", "false", "menu", "listbox", "tree", "grid", "dialog"])],
  ["aria-live", new Set(["off", "assertive", "polite"])],
  ["aria-orientation", new Set(["horizontal", "vertical", "undefined"])],
  ["aria-sort", new Set(["ascending", "descending", "none", "other"])],
]);

const A11Y_ARIA_TOKEN_LIST_VALUES = new Map([
  ["aria-relevant", new Set(["additions", "removals", "text", "all"])],
  ["aria-dropeffect", new Set(["copy", "execute", "link", "move", "none", "popup"])],
]);

const A11Y_ARIA_NUMBER_PROPS = new Set(["aria-valuemax", "aria-valuemin", "aria-valuenow"]);
// Integer-valued ARIA attributes and their smallest documented value (WAI-ARIA 1.2; -1 means "size unknown").
const A11Y_ARIA_INT_PROPS = new Map([
  ["aria-level", 1],
  ["aria-posinset", 1],
  ["aria-setsize", -1],
  ["aria-colcount", -1],
  ["aria-colindex", 1],
  ["aria-colspan", 1],
  ["aria-rowcount", -1],
  ["aria-rowindex", 1],
  ["aria-rowspan", 0],
]);

// DPUB-ARIA 1.1 and Graphics-ARIA 1.0 role names: valid roles, but no rule here models their semantics.
const A11Y_EXTENSION_ARIA_ROLE_RE =
  /^(?:doc-(?:abstract|acknowledgments|afterword|appendix|backlink|biblioentry|bibliography|biblioref|chapter|colophon|conclusion|cover|credit|credits|dedication|endnote|endnotes|epigraph|epilogue|errata|example|footnote|foreword|glossary|glossref|index|introduction|noteref|notice|pagebreak|pagefooter|pageheader|pagelist|part|preface|prologue|pullquote|qna|subtitle|tip|toc)|graphics-(?:document|object|symbol))$/;

const A11Y_ARIA_REQUIRED_ATTRS = new Map([
  ["checkbox", ["aria-checked"]],
  ["switch", ["aria-checked"]],
  ["menuitemcheckbox", ["aria-checked"]],
  ["menuitemradio", ["aria-checked"]],
  ["radio", ["aria-checked"]],
  ["combobox", ["aria-expanded"]],
  ["slider", ["aria-valuenow"]],
  ["scrollbar", ["aria-valuenow"]],
  ["heading", ["aria-level"]],
  ["meter", ["aria-valuenow"]],
]);

const A11Y_WHATWG_AUTOFILL_FIELDS = new Set([
  "name",
  "honorific-prefix",
  "given-name",
  "additional-name",
  "family-name",
  "honorific-suffix",
  "nickname",
  "username",
  "new-password",
  "current-password",
  "one-time-code",
  "organization-title",
  "organization",
  "street-address",
  "address-line1",
  "address-line2",
  "address-line3",
  "address-level4",
  "address-level3",
  "address-level2",
  "address-level1",
  "country",
  "country-name",
  "postal-code",
  "cc-name",
  "cc-given-name",
  "cc-additional-name",
  "cc-family-name",
  "cc-number",
  "cc-exp",
  "cc-exp-month",
  "cc-exp-year",
  "cc-csc",
  "cc-type",
  "transaction-currency",
  "transaction-amount",
  "language",
  "bday",
  "bday-day",
  "bday-month",
  "bday-year",
  "sex",
  "url",
  "photo",
  "tel",
  "tel-country-code",
  "tel-national",
  "tel-area-code",
  "tel-local",
  "tel-local-prefix",
  "tel-local-suffix",
  "tel-extension",
  "email",
  "impp",
]);

function isValidWhatwgAutocomplete(rawVal) {
  const tokens = String(rawVal || "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return false;
  if (tokens.length === 1 && (tokens[0] === "on" || tokens[0] === "off" || tokens[0] === "webauthn")) {
    return true;
  }
  let idx = 0;
  if (tokens[idx]?.startsWith("section-") && tokens[idx].length > "section-".length) idx++;
  if (tokens[idx] === "shipping" || tokens[idx] === "billing") idx++;
  const hasContactType = /^(?:home|work|mobile|fax|pager)$/.test(tokens[idx] || "");
  if (hasContactType) idx++;
  if (idx >= tokens.length || !A11Y_WHATWG_AUTOFILL_FIELDS.has(tokens[idx])) return false;
  if (hasContactType && !/^(?:tel(?:-.+)?|email|impp)$/.test(tokens[idx])) return false;
  idx++;
  if (idx < tokens.length && tokens[idx] === "webauthn") idx++;
  return idx === tokens.length;
}

function unwrapStaticJsxLiteral(rawExpr) {
  let e = String(rawExpr || "").trim();
  while (e.startsWith("(") && e.endsWith(")")) {
    let depth = 0;
    let q = null;
    let closedAtEnd = false;
    for (let i = 0; i < e.length; i++) {
      const ch = e[i];
      if (q) {
        if (ch === "\\" && i + 1 < e.length) {
          i++;
          continue;
        }
        if (ch === q) q = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") q = ch;
      else if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0) {
          closedAtEnd = i === e.length - 1;
          break;
        }
      }
    }
    if (!closedAtEnd) break;
    e = e.slice(1, -1).trim();
  }
  if (!e) return { isStatic: false };
  if (e === "true") return { isStatic: true, type: "boolean", value: true };
  if (e === "false") return { isStatic: true, type: "boolean", value: false };
  if (e === "null") return { isStatic: true, type: "nullish", value: null };
  if (e === "undefined") return { isStatic: true, type: "nullish", value: undefined };
  if (/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(e)) {
    return { isStatic: true, type: "number", value: Number(e) };
  }
  if ((e.startsWith('"') && e.endsWith('"')) || (e.startsWith("'") && e.endsWith("'"))) {
    const q = e[0];
    let closed = true;
    for (let i = 1; i < e.length - 1; i++) {
      if (e[i] === "\\") {
        i++;
        continue;
      }
      if (e[i] === q) {
        closed = false;
        break;
      }
    }
    if (closed) return { isStatic: true, type: "string", value: e.slice(1, -1) };
  }
  if (e.startsWith("`") && e.endsWith("`") && !e.includes("${")) {
    let closed = true;
    for (let i = 1; i < e.length - 1; i++) {
      if (e[i] === "\\") {
        i++;
        continue;
      }
      if (e[i] === "`") {
        closed = false;
        break;
      }
    }
    if (closed) return { isStatic: true, type: "string", value: e.slice(1, -1) };
  }
  return { isStatic: false };
}

const A11Y_CLOSE_TAG_RE = /<\/([A-Za-z][A-Za-z0-9_.:-]*)?\s*>/g;
const A11Y_NBSP_RE = /&nbsp;|&#160;/gi;
const A11Y_WS_RE = /\s+/g;
const A11Y_DYN_CHILD_RE = /\{[^}]*[A-Za-z0-9_$][^}]*\}/;
const A11Y_EXEMPT_INPUT_TYPE_RE = /^(?:hidden|submit|reset|button)$/;
const A11Y_HEADING_TAG_RE = /^h([1-6])$/;
const A11Y_INT_RE = /^-?\d+$/;
const A11Y_NUM_RE = /^[+-]?\d+$/;
const A11Y_RAW_SCRIPT_LANG_RE = /\blang\s*=\s*["'](?:jsx|tsx)["']/i;
const A11Y_NATIVE_TAG_RE = /^[a-z][a-z0-9]*$/;
const A11Y_HTML_TAG_RE = /^[a-z][a-z0-9-]*$/;
const A11Y_IDENT_EXPR_RE = /^[A-Za-z_:$][A-Za-z0-9_.:$-]*$/;
const A11Y_MUSTACHE_RE = /\{\{([\s\S]*?)\}\}/g;

function isA11yAttrNameStart(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 58 || c === 64;
}

function isA11yAttrNameChar(c) {
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    (c >= 48 && c <= 57) ||
    c === 95 ||
    c === 46 ||
    c === 58 ||
    c === 64 ||
    c === 124 ||
    c === 36 ||
    c === 45
  );
}

function isA11yWsCode(c) {
  return c === 32 || c === 9 || c === 10 || c === 13 || c === 12;
}

const EMPTY_A11Y_ATTRS = Object.freeze({ attrs: Object.freeze([]), byBase: new Map(), hasSpread: false });

function parseA11yTagAttributes(src, tagObj, allowJsx) {
  let pos = tagObj.start + 1 + tagObj.rawTag.length;
  const endLimit = tagObj.end - 1;

  if (pos < endLimit && src[pos] === "<") {
    let angle = 1;
    let q = null;
    let brace = 0;
    let paren = 0;
    pos++;
    while (pos < endLimit && angle > 0) {
      const ch = src[pos];
      if (q) {
        if (ch === "\\" && pos + 1 < endLimit) {
          pos += 2;
          continue;
        }
        if (ch === q) q = null;
        pos++;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") q = ch;
      else if (ch === "{") brace++;
      else if (ch === "}") brace = Math.max(0, brace - 1);
      else if (ch === "(") paren++;
      else if (ch === ")") paren = Math.max(0, paren - 1);
      else if (brace === 0 && paren === 0) {
        if (ch === "<") angle++;
        else if (ch === ">" && src[pos - 1] !== "=") angle--;
      }
      pos++;
    }
  }

  while (pos < endLimit && isA11yWsCode(src.charCodeAt(pos))) pos++;
  if (pos >= endLimit || src[pos] === "/" || src[pos] === ">") return EMPTY_A11Y_ATTRS;

  const attrs = [];
  const byBase = new Map();
  let hasSpread = false;

  while (pos < endLimit) {
    while (pos < endLimit && isA11yWsCode(src.charCodeAt(pos))) pos++;
    if (pos >= endLimit || src[pos] === "/" || src[pos] === ">") break;

    if (src[pos] === "{") {
      const closeB = findBalancedDelimEndSimple(src, pos, "{", "}", allowJsx);
      if (closeB === -1 || closeB >= tagObj.end) break;
      const inner = src.slice(pos + 1, closeB).trim();
      if (inner.startsWith("...")) {
        hasSpread = true;
      } else if (A11Y_IDENT_EXPR_RE.test(inner)) {
        const lowerName = inner.toLowerCase();
        const entry = {
          rawName: inner,
          lowerName,
          baseName: lowerName,
          kind: "expr",
          isDynamic: true,
          isStatic: false,
          staticType: null,
          staticVal: undefined,
          expr: inner,
          offset: pos,
        };
        attrs.push(entry);
        byBase.set(entry.baseName, entry);
      }
      pos = closeB + 1;
      continue;
    }

    if (!isA11yAttrNameStart(src.charCodeAt(pos))) {
      pos++;
      continue;
    }
    const attrOff = pos;
    pos++;
    while (pos < endLimit && isA11yAttrNameChar(src.charCodeAt(pos))) pos++;
    const rawName = src.slice(attrOff, pos);
    const lowerName = rawName.toLowerCase();
    while (pos < endLimit && isA11yWsCode(src.charCodeAt(pos))) pos++;

    let baseName = lowerName;
    let isBoundDirective = false;
    let isEventDirective = false;
    if (lowerName === "v-bind") {
      isBoundDirective = true;
    } else if (lowerName.startsWith("v-bind:")) {
      baseName = lowerName.slice(7);
      isBoundDirective = true;
    } else if (lowerName.startsWith(":")) {
      baseName = lowerName.slice(1);
      isBoundDirective = true;
    } else if (lowerName.startsWith("bind:")) {
      baseName = lowerName.slice(5);
      isBoundDirective = true;
    } else if (lowerName.startsWith("v-on:")) {
      baseName = `on${lowerName.slice(5).split(".")[0]}`;
      isEventDirective = true;
    } else if (lowerName.startsWith("@")) {
      baseName = `on${lowerName.slice(1).split(".")[0]}`;
      isEventDirective = true;
    } else if (lowerName.startsWith("on:")) {
      baseName = `on${lowerName.slice(3).split("|")[0]}`;
      isEventDirective = true;
    }

    let entry;
    if (pos < endLimit && src[pos] === "=") {
      pos++;
      while (pos < endLimit && /\s/.test(src[pos])) pos++;
      if (pos < endLimit && (src[pos] === '"' || src[pos] === "'")) {
        const q = src[pos];
        const qStart = pos + 1;
        pos++;
        while (pos < endLimit && src[pos] !== q) pos++;
        const rawVal = src.slice(qStart, pos);
        if (pos < endLimit && src[pos] === q) pos++;
        if (lowerName === "v-bind") {
          hasSpread = true;
          continue;
        }
        if (isBoundDirective && !isEventDirective) {
          const lit = unwrapStaticJsxLiteral(rawVal);
          entry = {
            rawName,
            lowerName,
            baseName,
            kind: "expr",
            isDynamic: !lit.isStatic,
            isStatic: lit.isStatic,
            staticType: lit.type || null,
            staticVal: lit.value,
            expr: rawVal,
            offset: attrOff,
          };
        } else {
          entry = {
            rawName,
            lowerName,
            baseName,
            kind: "string",
            isDynamic: false,
            isStatic: true,
            staticType: "string",
            staticVal: rawVal,
            expr: rawVal,
            offset: attrOff,
          };
        }
      } else if (pos < endLimit && src[pos] === "{") {
        const closeB = findBalancedDelimEndSimple(src, pos, "{", "}", allowJsx);
        if (closeB === -1 || closeB >= tagObj.end) break;
        const inner = src.slice(pos + 1, closeB).trim();
        pos = closeB + 1;
        const lit = unwrapStaticJsxLiteral(inner);
        entry = {
          rawName,
          lowerName,
          baseName,
          kind: "expr",
          isDynamic: !lit.isStatic,
          isStatic: lit.isStatic,
          staticType: lit.type || null,
          staticVal: lit.value,
          expr: inner,
          offset: attrOff,
        };
      } else {
        const uStart = pos;
        while (pos < endLimit && !/[\s/>]/.test(src[pos])) pos++;
        const rawVal = src.slice(uStart, pos);
        entry = {
          rawName,
          lowerName,
          baseName,
          kind: "string",
          isDynamic: false,
          isStatic: true,
          staticType: "string",
          staticVal: rawVal,
          expr: rawVal,
          offset: attrOff,
        };
      }
    } else {
      entry = {
        rawName,
        lowerName,
        baseName,
        kind: "boolean",
        isDynamic: false,
        isStatic: true,
        staticType: "boolean",
        staticVal: true,
        expr: "",
        offset: attrOff,
      };
    }

    attrs.push(entry);
    byBase.set(entry.baseName, entry);
  }

  return { attrs, byBase, hasSpread };
}

function isAttrExplicitlyFalse(attr) {
  if (!attr) return false;
  if (attr.kind === "boolean") return false;
  if (attr.kind === "string") {
    const t = String(attr.staticVal).trim().toLowerCase();
    return t === "false" || t === "0";
  }
  if (attr.isStatic) {
    if (attr.staticVal === false || attr.staticVal === 0 || attr.staticVal === null || attr.staticVal === undefined) return true;
    if (typeof attr.staticVal === "string") {
      const t = attr.staticVal.trim().toLowerCase();
      return t === "false" || t === "0" || t === "";
    }
  }
  return false;
}

function isAttrAriaTrue(attr) {
  if (!attr) return false;
  if (attr.kind === "boolean") return true;
  if (attr.isStatic) {
    if (attr.staticVal === true) return true;
    if (typeof attr.staticVal === "string") return attr.staticVal.trim().toLowerCase() === "true";
  }
  return false;
}

function hasNonEmptyOrDynamicAttr(attr) {
  if (!attr) return false;
  if (attr.isDynamic) return true;
  if (attr.kind === "boolean") return false;
  if (attr.staticType === "nullish" || attr.staticVal === false) return false;
  return String(attr.staticVal ?? "").trim().length > 0;
}

function getStaticStringAttr(attr) {
  if (!attr || attr.isDynamic) return null;
  if (attr.kind === "boolean") return "";
  if (attr.staticType === "string") return String(attr.staticVal);
  if (attr.staticType === "number" || attr.staticType === "boolean") return String(attr.staticVal);
  return null;
}

function isOffsetInSortedSpans(idx, spans) {
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [a, b] = spans[mid];
    if (idx < a) hi = mid - 1;
    else if (idx >= b) lo = mid + 1;
    else return true;
  }
  return false;
}

function computeJsTopDeclIds(src, markupCtx, openTags) {
  const jsStringSpans = [...(markupCtx.jsStringSpans || [])].sort((a, b) => a[0] - b[0]);
  const proseSpans = [...(markupCtx.proseSpans || [])].sort((a, b) => a[0] - b[0]);
  const tagSpans = openTags.map((t) => [t.start, t.end]);
  const map = new Map();
  let tagCursor = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let declId = 0;
  let sawTopBoundary = true;

  for (let i = 0; i < src.length; i++) {
    while (tagCursor < openTags.length && openTags[tagCursor].start <= i) {
      map.set(openTags[tagCursor].start, declId);
      tagCursor++;
    }
    if (isOffsetInSortedSpans(i, jsStringSpans) || isOffsetInSortedSpans(i, proseSpans) || isOffsetInSortedSpans(i, tagSpans)) {
      continue;
    }
    const ch = src[i];
    if (ch === "{") {
      if (braceDepth === 0 && parenDepth === 0 && sawTopBoundary) {
        declId++;
        sawTopBoundary = false;
      }
      braceDepth++;
    } else if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      if (braceDepth === 0 && parenDepth === 0) sawTopBoundary = true;
    } else if (ch === "(") {
      if (braceDepth === 0 && parenDepth === 0 && sawTopBoundary) {
        // Concise arrow body `const X = () => (...)` after `=>`
        const before = src.slice(Math.max(0, i - 24), i);
        if (/=>\s*$/.test(before)) {
          declId++;
          sawTopBoundary = false;
        }
      }
      parenDepth++;
    } else if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
    } else if (ch === ";" && braceDepth === 0 && parenDepth === 0) {
      sawTopBoundary = true;
    } else if (ch === "=" && src[i + 1] === ">" && braceDepth === 0 && parenDepth === 0 && sawTopBoundary) {
      // Handle `const X = () => <div...>`
      const after = src.slice(i + 2, Math.min(src.length, i + 40));
      if (/^\s*</.test(after)) {
        declId++;
        sawTopBoundary = false;
      }
    }
  }
  while (tagCursor < openTags.length) {
    map.set(openTags[tagCursor].start, declId);
    tagCursor++;
  }
  return map;
}

// B2: what an element's own static attributes say about rendering. `hidden` and inline
// `display:none` / `visibility` only; stylesheet- or script-driven hiding is not decided here.
function a11yInlineRenderState(byBase) {
  const hiddenAttr = byBase.get("hidden");
  const style = (getStaticStringAttr(byBase.get("style")) || "").toLowerCase();
  const vis = /(?:^|;)\s*visibility\s*:\s*(hidden|collapse|visible)\b/.exec(style);
  return {
    displayNone: Boolean(hiddenAttr && !isAttrExplicitlyFalse(hiddenAttr)) || /(?:^|;)\s*display\s*:\s*none\b/.test(style),
    visibility: vis ? (vis[1] === "visible" ? "visible" : "hidden") : null,
  };
}

// B7(b): bounded static following of attribute values. An attribute in A11Y_FOLLOWED_ATTRS whose value is an identifier or
// a dotted member read (`alt={altText}`, `aria-label={labels.close}`, `:title="frameTitle"`) is read as the literal it names
// when that is certain: one `const` with a literal initializer in the same file, or a named import of an `export const`
// from a relative module (one hop, plus at most one `export { x } from`). Everything else stays dynamic = "unknown":
// the rules neither report on it nor count it as judged, and the scan tallies it per rule (`unknownValues`).
const A11Y_FOLLOWED_ATTRS = new Set(["alt", "aria-label", "aria-labelledby", "role", "href", "type", "autocomplete", "lang", "title"]);
const A11Y_SIMPLE_REF_RE = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;
const A11Y_NAME_RULE_BY_TAG = {
  img: "dsaf/a11y-image-alt",
  input: "dsaf/a11y-label",
  textarea: "dsaf/a11y-label",
  select: "dsaf/a11y-select-name",
  button: "dsaf/a11y-button-name",
  a: "dsaf/a11y-link-name",
  iframe: "dsaf/a11y-frame-title",
  nav: "dsaf/a11y-landmark-unique",
};
const A11Y_LITERAL_TOKEN_RE = /^(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`|true|false|[+-]?(?:\d+(?:\.\d+)?|\.\d+))/;
const A11Y_INIT_TAIL_RE = /^[ \t]*(?:as\s+const)?[ \t]*(?:satisfies\s+[^;\n=]+)?(?:;|\r?\n|$)/;

/** One line for stderr / markdown: how many followed attribute values were not judged, and for which rules. */
export function formatUnknownValues(u) {
  const rules = Object.entries(u?.byRule || {}).map(([rid, n]) => `${rid.replace(/^dsaf\//, "")} ${n}`);
  return `${u?.count || 0} attribute value(s) exist only at runtime (props, state, calls, spreads) and were not judged${rules.length ? `: ${rules.join(", ")}` : ""}`;
}

/** Which rule is left without a verdict when `attr` on `<tag>` cannot be read statically (null: no rule reads it there). */
function a11yRuleForUnknownAttr(tag, isNative, attr) {
  if (attr === "role") return "dsaf/a11y-aria-roles";
  if (!isNative) return null;
  if (attr === "href") return tag === "a" ? "dsaf/a11y-anchor-is-valid" : null;
  if (attr === "autocomplete") return tag === "input" || tag === "textarea" || tag === "select" ? "dsaf/a11y-autocomplete-valid" : null;
  if (attr === "type") return tag === "input" ? "dsaf/a11y-label" : null;
  if (attr === "lang") return tag === "html" ? "dsaf/a11y-html-has-lang" : null;
  if (attr === "alt") return tag === "img" ? "dsaf/a11y-image-alt" : null;
  return A11Y_NAME_RULE_BY_TAG[tag] || null; // aria-label, aria-labelledby, title
}

/** `{ a: "x", "b": 'y', c: { d: "z" } }` body -> Map (value null = that key is not a literal); null when the shape is not certain. */
function parseStaticObjectBody(body, depth = 0) {
  const map = new Map();
  let i = 0;
  const skipWs = () => {
    while (i < body.length && /[\s,]/.test(body[i])) i++;
  };
  for (skipWs(); i < body.length; skipWs()) {
    const km = /^(?:([A-Za-z_$][\w$]*)|"([^"\\\n]*)"|'([^'\\\n]*)')\s*:/.exec(body.slice(i, i + 200));
    if (!km) return null; // spread, computed key, shorthand, method, getter
    const key = km[1] ?? km[2] ?? km[3];
    i += km[0].length;
    while (i < body.length && /\s/.test(body[i])) i++;
    const rest = body.slice(i);
    const lit = A11Y_LITERAL_TOKEN_RE.exec(rest);
    if (lit && /^\s*(?:as\s+const\s*)?(?:,|$)/.test(rest.slice(lit[0].length))) {
      const v = unwrapStaticJsxLiteral(lit[0]);
      map.set(key, v.isStatic ? v : null);
      i += lit[0].length;
      while (i < body.length && body[i] !== ",") i++;
      continue;
    }
    if (rest[0] === "{" && depth < 3) {
      const close = findBalancedDelimEndSimple(body, i, "{", "}", false);
      if (close === -1) return null;
      if (/^\s*(?:as\s+const\s*)?(?:,|$)/.test(body.slice(close + 1))) {
        const inner = parseStaticObjectBody(body.slice(i + 1, close), depth + 1);
        map.set(key, inner ? { isStatic: false, object: inner } : null);
        i = close + 1;
        while (i < body.length && body[i] !== ",") i++;
        continue;
      }
    }
    // Any other value: this key is not a literal; skip to the next top-level comma.
    map.set(key, null);
    let d = 0;
    let q = null;
    for (; i < body.length; i++) {
      const ch = body[i];
      if (q) {
        if (ch === "\\") i++;
        else if (ch === q) q = null;
      } else if (ch === '"' || ch === "'" || ch === "`") q = ch;
      else if (ch === "(" || ch === "[" || ch === "{") d++;
      else if (ch === ")" || ch === "]" || ch === "}") d--;
      else if (ch === "," && d === 0) break;
    }
  }
  return map;
}

/** The one `const <name> = <literal | object literal>` of `src`, as a literal descriptor; null when absent, repeated or not literal. */
function readConstLiteralDecl(src, name, { exportedOnly = false, topLevelOnly = false } = {}) {
  const esc = name.replace(/\$/g, "\\$");
  const declRe = new RegExp(`(?<![\\w$.])(export\\s+)?const\\s+${esc}\\s*(?::[^=;\\n]+)?=(?![=>])`, "g");
  const first = declRe.exec(src);
  if (!first || declRe.exec(src)) return null;
  if (exportedOnly && !first[1]) return null;
  if (topLevelOnly && first.index > 0 && src[first.index - 1] !== "\n") return null;
  let i = first.index + first[0].length;
  while (i < src.length && /\s/.test(src[i])) i++;
  if (src[i] === "{") {
    const close = findBalancedDelimEndSimple(src, i, "{", "}", false);
    if (close === -1 || !A11Y_INIT_TAIL_RE.test(src.slice(close + 1, close + 200))) return null;
    const object = parseStaticObjectBody(src.slice(i + 1, close));
    return object ? { isStatic: false, object, declIndex: first.index } : null;
  }
  const lit = A11Y_LITERAL_TOKEN_RE.exec(src.slice(i));
  if (!lit || !A11Y_INIT_TAIL_RE.test(src.slice(i + lit[0].length, i + lit[0].length + 200))) return null;
  const v = unwrapStaticJsxLiteral(lit[0]);
  return v.isStatic ? { ...v, declIndex: first.index } : null;
}

/**
 * Resolver for one scanned file: `resolve(expr)` -> `{ type, value }` or null (unknown). `followed` is set once a name
 * was looked up in another module, so the caller can keep that result out of a per-file cache.
 * ponytail: certainty comes from a textual occurrence check, not a scope analysis: the name must have exactly one binding
 * (the `const`, or one named import) and every other occurrence must be an attribute name or the start of an attribute
 * value. A name also used anywhere else (a call argument, JSX text, a string) is "unknown". An object mutated from a third
 * module is not detected. Upgrade path: a real binding table if the unknown tally shows this is too strict.
 */
function makeStaticRefResolver({ src, tagSpans, fileDir, isMarkupSfc }) {
  const cache = new Map();
  const state = { followed: false };
  const readModule = (abs) => {
    try {
      if (abs.split(/[\\/]/).includes("node_modules")) return null;
      const st = lstatSync(abs);
      if (!st.isFile() || st.size > 256_000) return null;
      return stripCommentsPreservingLines(readFileSync(abs, "utf8"), { filePath: abs });
    } catch {
      return null;
    }
  };
  let repoRoot = null;
  let repoReal = null;
  const ciFs = process.platform === "darwin" || process.platform === "win32";
  const nativeReal = (p) => (realpathSync.native || realpathSync)(p);
  const insideRepo = (abs) => {
    if (repoRoot === null) {
      repoRoot = fileDir;
      for (let cur = fileDir, lvl = 0; lvl < 14; lvl++, cur = dirname(cur)) {
        if (existsSync(join(cur, "package.json")) || existsSync(join(cur, ".git"))) {
          repoRoot = cur;
          break;
        }
        if (dirname(cur) === cur) break;
      }
      try {
        repoReal = nativeReal(repoRoot);
      } catch {
        repoReal = repoRoot;
      }
    }
    const rel = relative(repoRoot, abs);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
    try {
      const candReal = nativeReal(abs);
      const realRel = relative(ciFs ? repoReal.toLowerCase() : repoReal, ciFs ? candReal.toLowerCase() : candReal);
      return Boolean(realRel && realRel !== ".." && !realRel.startsWith(`..${sep}`) && !isAbsolute(realRel));
    } catch {
      return false;
    }
  };
  const resolveModulePath = (fromDir, spec) => {
    if (!/^\.\.?\//.test(spec)) return null;
    const base = resolve(fromDir, spec);
    const stems = [base, base.replace(/\.(?:m?js|jsx)$/i, "")];
    for (const stem of stems) {
      for (const suffix of ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", "/index.ts", "/index.tsx", "/index.js", "/index.jsx", "/index.mjs"]) {
        const cand = stem + suffix;
        if (!/\.(?:m?[jt]s|[jt]sx)$/i.test(cand) || !existsSync(cand)) continue;
        try {
          if (lstatSync(cand).isFile() && insideRepo(cand)) return cand;
        } catch {}
      }
    }
    return null;
  };
  const namedSpecs = (clause) =>
    clause
      .split(",")
      .map((s) => /^\s*(type\s+)?([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*$/.exec(s))
      .filter((m) => m && !m[1])
      .map((m) => ({ imported: m[2], local: m[3] || m[2] }));
  const fromModule = (abs, name, hops) => {
    const text = readModule(abs);
    if (text === null) return null;
    const esc = name.replace(/\$/g, "\\$");
    const decl = readConstLiteralDecl(text, name, { exportedOnly: true });
    if (decl) {
      // An exported object that the module itself writes to (`labels.close = ...`, `Object.assign(labels, ...)`) is not constant.
      if (decl.object && new RegExp(`(?<![\\w$.])${esc}\\s*(?:\\.[\\w$]+|\\[[^\\]]*\\])+\\s*(?:=(?!=)|[-+*/]=|\\+\\+|--)|\\b(?:assign|defineProperty|delete)\\b[\\s(]*${esc}(?![\\w$])`).test(text)) return null;
      return decl;
    }
    if (hops <= 0) return null;
    const reRe = /export\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/g;
    let m;
    let hit = null;
    while ((m = reRe.exec(text)) !== null) {
      for (const sp of namedSpecs(m[1])) {
        if (sp.local !== name) continue;
        if (hit) return null;
        hit = { imported: sp.imported, spec: m[2] };
      }
    }
    if (!hit) return null;
    const next = resolveModulePath(dirname(abs), hit.spec);
    return next ? fromModule(next, hit.imported, hops - 1) : null;
  };
  const resolveRoot = (name) => {
    if (cache.has(name)) return cache.get(name);
    let out = null;
    const esc = name.replace(/\$/g, "\\$");
    // Every occurrence that is not the binding must be an attribute name inside a tag or the start of an attribute value.
    let other = 0;
    // (`/name` and `name-x` are path or kebab text such as the import specifier "./name", never a binding.)
    const occRe = new RegExp(`(?<![\\w$./-])${esc}(?![\\w$-])`, "g");
    let m;
    while ((m = occRe.exec(src)) !== null) {
      const before = src.slice(Math.max(0, m.index - 24), m.index);
      if (/=\s*[{"']\s*$/.test(before)) continue; // attribute value read
      const prev = before.trimEnd().slice(-1);
      if (/^\s*=\s*[{"']/.test(src.slice(m.index + name.length, m.index + name.length + 12)) && !"{,([".includes(prev) && !/\b(?:let|var|const)\s*$/.test(before) && isOffsetInSortedSpans(m.index, tagSpans)) continue; // attribute name
      other++;
      if (other > 1) break;
    }
    if (other === 1) {
      out = readConstLiteralDecl(src, name, { topLevelOnly: !isMarkupSfc });
      if (out && isMarkupSfc && !/(?:^|\n)[ \t]*(?:export\s+)?$/.test(src.slice(Math.max(0, out.declIndex - 40), out.declIndex))) out = null;
      if (!out && fileDir) {
        const impRe = /import\s*(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g;
        let hit = null;
        let dup = false;
        while ((m = impRe.exec(src)) !== null) {
          for (const sp of namedSpecs(m[1])) {
            if (sp.local !== name) continue;
            if (hit) dup = true;
            hit = { imported: sp.imported, spec: m[2] };
          }
        }
        if (hit && !dup && !new RegExp(`(?<![\\w$.])(?:const|let|var|function|class)\\s+${esc}(?![\\w$])`).test(src)) {
          const abs = resolveModulePath(fileDir, hit.spec);
          state.followed = true; // the verdict now depends on another file, found or not
          if (abs) out = fromModule(abs, hit.imported, 1);
        }
      }
    }
    cache.set(name, out);
    return out;
  };
  state.resolve = (expr) => {
    if (!A11Y_SIMPLE_REF_RE.test(expr)) return null;
    const parts = expr.split(".");
    let cur = resolveRoot(parts[0]);
    for (let k = 1; k < parts.length && cur; k++) cur = cur.object ? cur.object.get(parts[k]) || null : null;
    return cur && cur.isStatic ? cur : null;
  };
  return state;
}

// scanStaticA11yFindings driver: the per-element static a11y checks over the node tree, in document order (inline
// rules and rule-module element visitors). Updates prevHeadingScope, prevHeadingLevel and hasMainLandmark on a11yScan.
function checkA11yNodes(a11yScan) {
  const { allowJsxForFile, braceExprs, declScopes, getInnerRawSlice, hasAccessibleChildName, hasAnyDynamicLabelFor, hasDescendant, hasFocusHandler, hasNonEmptyTextOrExpr, isMarkupSfc, labelForDynamicExprs, labelForStaticIds, navNodes, nodes, nonStyleClean, pushA11y, seenIds, unknown, visitRuleElement } = a11yScan;
  for (const nd of nodes) {
    if (nd.inRawScript || nd.tag === "") continue;
    const { tag, byBase, hasSpread, isNative } = nd;
    const ariaHiddenAttr = byBase.get("aria-hidden");
    const isAriaHidden = isAttrAriaTrue(ariaHiddenAttr);
    const roleAttr = byBase.get("role");
    const staticRoleRaw = getStaticStringAttr(roleAttr);
    const roleTokens =
      staticRoleRaw !== null
        ? staticRoleRaw
            .trim()
            .toLowerCase()
            .split(/\s+/)
            .filter(Boolean)
        : [];
    // The explicit role is the first valid (non-abstract) token: `role="searchfield searchbox"` is a searchbox.
    const primaryRole = roleTokens.find((rt) => A11Y_VALID_ARIA_ROLES.has(rt)) || "";
    const notRendered = nd.notRendered;
    const isPresRole = primaryRole === "presentation" || primaryRole === "none";
    // B7(b): a role / input type that only exists at runtime. Rules whose verdict depends on it stay silent.
    const roleUnknown = Boolean(roleAttr && roleAttr.isDynamic);
    const typeUnknown = tag === "input" && Boolean(byBase.get("type")?.isDynamic);
    if (unknown) {
      for (const attr of nd.attrs) {
        if (!attr.isDynamic || !A11Y_FOLLOWED_ATTRS.has(attr.baseName)) continue;
        const rid = a11yRuleForUnknownAttr(tag, isNative, attr.baseName);
        if (rid) unknown[rid] = (unknown[rid] || 0) + 1;
      }
      // A spread can carry any attribute: the element's naming rule is skipped below, so it is tallied as not judged.
      if (hasSpread && isNative && A11Y_NAME_RULE_BY_TAG[tag]) unknown[A11Y_NAME_RULE_BY_TAG[tag]] = (unknown[A11Y_NAME_RULE_BY_TAG[tag]] || 0) + 1;
    }

    // 18. dsaf/a11y-no-duplicate-id
    const idAttr = byBase.get("id");
    const staticId = getStaticStringAttr(idAttr);
    if (staticId !== null && staticId.trim().length > 0) {
      const cleanId = staticId.trim();
      const prevIdNode = seenIds.get(cleanId);
      if (prevIdNode) {
        pushA11y(
          nd,
          "dsaf/a11y-no-duplicate-id",
          `Duplicate static \`id="${cleanId}"\` (first declared at line ${offsetToLine(nonStyleClean, prevIdNode.start)}).`,
          idAttr.offset
        );
      } else {
        seenIds.set(cleanId, nd);
      }
    }

    // 8. dsaf/a11y-positive-tabindex
    const tabIdxAttr = byBase.get("tabindex");
    let parsedTabIndex = null;
    if (tabIdxAttr && !tabIdxAttr.isDynamic) {
      if (tabIdxAttr.staticType === "number" && Number.isFinite(tabIdxAttr.staticVal)) {
        parsedTabIndex = tabIdxAttr.staticVal;
      } else if (tabIdxAttr.staticType === "string") {
        const trimmed = String(tabIdxAttr.staticVal).trim();
        if (/^[+-]?\d+$/.test(trimmed)) parsedTabIndex = Number(trimmed);
      }
      if (parsedTabIndex !== null && parsedTabIndex > 0) {
        pushA11y(
          nd,
          "dsaf/a11y-positive-tabindex",
          `Positive \`tabindex="${parsedTabIndex}"\` disrupts natural keyboard focus order; use \`0\` or \`-1\`.`,
          tabIdxAttr.offset
        );
      }
    }

    // 9. dsaf/a11y-no-autofocus
    const autoFocusAttr = byBase.get("autofocus");
    if (autoFocusAttr && !(isAttrExplicitlyFalse(autoFocusAttr) && !(isMarkupSfc && autoFocusAttr.kind === "string"))) {
      if (!(autoFocusAttr.isDynamic && /^false$/i.test(autoFocusAttr.expr))) {
        pushA11y(
          nd,
          "dsaf/a11y-no-autofocus",
          `Avoid \`${autoFocusAttr.rawName}\` which moves focus unexpectedly on mount.`,
          autoFocusAttr.offset
        );
      }
    }

    // 10. dsaf/a11y-aria-roles
    // An empty role is ignored by browsers; a token list is valid when at least one token is (fallback roles).
    if (roleAttr && staticRoleRaw !== null && !notRendered) {
      if (roleTokens.length > 0 && !primaryRole && !roleTokens.some((rt) => A11Y_EXTENSION_ARIA_ROLE_RE.test(rt))) {
        pushA11y(
          nd,
          "dsaf/a11y-aria-roles",
          `Invalid ARIA \`role="${staticRoleRaw}"\`; use a valid WAI-ARIA 1.2 role.`,
          roleAttr.offset
        );
      }
    }

    // 11 & 12. dsaf/a11y-aria-props & dsaf/a11y-aria-valid-attr-value
    for (const attr of nd.attrs) {
      if (!attr.baseName.startsWith("aria-")) continue;
      if (!A11Y_VALID_ARIA_PROPS.has(attr.baseName)) {
        pushA11y(
          nd,
          "dsaf/a11y-aria-props",
          `Invalid ARIA attribute \`${attr.rawName}\`; verify WAI-ARIA 1.2 attribute spelling.`,
          attr.offset
        );
        continue;
      }
      if (attr.isDynamic) continue;
      // A valueless attribute is "" in HTML-like markup (JSX reads it as true); an empty value means "not set".
      const sval = attr.kind === "boolean" ? (isMarkupSfc ? "" : "true") : getStaticStringAttr(attr);
      if (sval === null) continue;
      const trimmed = sval.trim();
      if (!trimmed) continue;
      const lower = trimmed.toLowerCase();
      if (A11Y_ARIA_BOOL_PROPS.has(attr.baseName)) {
        if (lower !== "true" && lower !== "false") {
          pushA11y(
            nd,
            "dsaf/a11y-aria-valid-attr-value",
            `Invalid value \`"${trimmed}"\` for boolean \`${attr.baseName}\`; expected \`"true"\` or \`"false"\`.`,
            attr.offset
          );
        }
      } else if (A11Y_ARIA_TRISTATE_PROPS.has(attr.baseName)) {
        if (lower !== "true" && lower !== "false" && lower !== "mixed") {
          pushA11y(
            nd,
            "dsaf/a11y-aria-valid-attr-value",
            `Invalid value \`"${trimmed}"\` for tristate \`${attr.baseName}\`; expected \`"true"\`, \`"false"\`, or \`"mixed"\`.`,
            attr.offset
          );
        }
      } else if (A11Y_ARIA_TOKEN_VALUES.has(attr.baseName)) {
        if (!A11Y_ARIA_TOKEN_VALUES.get(attr.baseName).has(lower)) {
          pushA11y(
            nd,
            "dsaf/a11y-aria-valid-attr-value",
            `Invalid token value \`"${trimmed}"\` for \`${attr.baseName}\`.`,
            attr.offset
          );
        }
      } else if (A11Y_ARIA_TOKEN_LIST_VALUES.has(attr.baseName)) {
        const allowedSet = A11Y_ARIA_TOKEN_LIST_VALUES.get(attr.baseName);
        const parts = lower.split(/\s+/).filter(Boolean);
        if (parts.length === 0 || parts.some((p) => !allowedSet.has(p))) {
          pushA11y(
            nd,
            "dsaf/a11y-aria-valid-attr-value",
            `Invalid token list \`"${trimmed}"\` for \`${attr.baseName}\`.`,
            attr.offset
          );
        }
      } else if (A11Y_ARIA_NUMBER_PROPS.has(attr.baseName)) {
        if (!trimmed || !Number.isFinite(Number(trimmed))) {
          pushA11y(
            nd,
            "dsaf/a11y-aria-valid-attr-value",
            `Invalid numeric value \`"${trimmed}"\` for \`${attr.baseName}\`.`,
            attr.offset
          );
        }
      } else if (A11Y_ARIA_INT_PROPS.has(attr.baseName)) {
        const minInt = A11Y_ARIA_INT_PROPS.get(attr.baseName);
        if (!/^-?\d+$/.test(trimmed) || Number(trimmed) < minInt) {
          pushA11y(
            nd,
            "dsaf/a11y-aria-valid-attr-value",
            `Invalid integer value \`"${trimmed}"\` for \`${attr.baseName}\`; expected an integer >= ${minInt}.`,
            attr.offset
          );
        }
      }
    }

    if (!isNative) {
      visitRuleElement(nd); // only rules with `components: true` (project custom rules) see custom components
      continue;
    }

    // 1. dsaf/a11y-image-alt
    if (tag === "img" && !hasSpread && !isAriaHidden && !isPresRole && !roleUnknown && !notRendered) {
      const altAttr = byBase.get("alt");
      const hasAlt = altAttr && altAttr.staticType !== "nullish" && altAttr.staticVal !== false;
      if (
        !hasAlt &&
        !hasNonEmptyOrDynamicAttr(byBase.get("aria-label")) &&
        !hasNonEmptyOrDynamicAttr(byBase.get("aria-labelledby")) &&
        !hasNonEmptyOrDynamicAttr(byBase.get("title"))
      ) {
        pushA11y(nd, "dsaf/a11y-image-alt", "`<img>` element is missing an `alt` attribute.");
      }
    }

    // 2. dsaf/a11y-html-has-lang
    if (tag === "html" && !hasSpread) {
      if (!hasNonEmptyOrDynamicAttr(byBase.get("lang")) && !hasNonEmptyOrDynamicAttr(byBase.get("xml:lang"))) {
        pushA11y(nd, "dsaf/a11y-html-has-lang", "`<html>` element is missing a non-empty `lang` attribute.");
      }
    }

    // 4 & 5. dsaf/a11y-label & dsaf/a11y-select-name & dsaf/a11y-autocomplete-valid
    if ((tag === "input" || tag === "textarea" || tag === "select") && !hasSpread && !isAriaHidden && !isPresRole && !notRendered) {
      const typeAttr = byBase.get("type");
      const staticType = tag === "input" ? (getStaticStringAttr(typeAttr) || "").trim().toLowerCase() : "";
      const isExemptInputType = tag === "input" && (typeUnknown || /^(?:hidden|submit|reset|button)$/.test(staticType));
      if (!isExemptInputType) {
        const hasAriaName =
          hasNonEmptyOrDynamicAttr(byBase.get("aria-label")) ||
          hasNonEmptyOrDynamicAttr(byBase.get("aria-labelledby")) ||
          hasNonEmptyOrDynamicAttr(byBase.get("title")) ||
          // placeholder is the last accessible-name fallback for text fields (HTML-AAM): weak, but a name.
          (tag !== "select" && hasNonEmptyOrDynamicAttr(byBase.get("placeholder"))) ||
          (tag === "input" && staticType === "image" && hasNonEmptyOrDynamicAttr(byBase.get("alt")));
        const hasIdMatch =
          (staticId !== null && staticId.trim() && labelForStaticIds.has(staticId.trim())) ||
          (idAttr && idAttr.isDynamic && (labelForDynamicExprs.has(idAttr.expr.trim()) || hasAnyDynamicLabelFor));
        if (!hasAriaName && !nd.inLabel && !hasIdMatch) {
          if (tag === "select") {
            pushA11y(nd, "dsaf/a11y-select-name", "`<select>` element is missing an accessible label (`<label>`, `aria-label`, or `aria-labelledby`).");
          } else {
            pushA11y(nd, "dsaf/a11y-label", `Form \`<${tag}>\` element lacks an accessible label (\`<label>\`, \`aria-label\`, or \`aria-labelledby\`).`);
          }
        }
      }
      // 23. dsaf/a11y-autocomplete-valid
      const acAttr = byBase.get("autocomplete");
      const staticAc = getStaticStringAttr(acAttr);
      // Not applicable: empty value, disabled control, or an input type with no user-editable value.
      const acNotApplicable =
        staticAc === null ||
        !staticAc.trim() ||
        (byBase.has("disabled") && !isAttrExplicitlyFalse(byBase.get("disabled"))) ||
        isAttrAriaTrue(byBase.get("aria-disabled")) ||
        typeUnknown ||
        /^(?:hidden|button|checkbox|file|image|radio|reset|submit)$/.test(staticType);
      if (acAttr && !acNotApplicable && !isValidWhatwgAutocomplete(staticAc)) {
        pushA11y(
          nd,
          "dsaf/a11y-autocomplete-valid",
          `Invalid \`autocomplete="${staticAc}"\` token; expected a valid WHATWG autofill token.`,
          acAttr.offset
        );
      }
    }

    if (tag === "label" && !hasSpread && !isAriaHidden) {
      const hasFor = hasNonEmptyOrDynamicAttr(byBase.get("for")) || hasNonEmptyOrDynamicAttr(byBase.get("htmlfor"));
      if (!hasFor) {
        const wrapsControl = hasDescendant(
          nd,
          (ch) =>
            ch.isCustomComponent ||
            (ch.isNative && (ch.tag === "input" || ch.tag === "select" || ch.tag === "textarea" || ch.tag === "meter" || ch.tag === "output" || ch.tag === "progress"))
        );
        const innerSlice = getInnerRawSlice(nd);
        const hasDynamicChildren = (braceExprs || allowJsxForFile) && /\{[^}]*[A-Za-z0-9_$][^}]*\}/.test(innerSlice);
        if (!wrapsControl && !hasDynamicChildren) {
          pushA11y(nd, "dsaf/a11y-label", "`<label>` element is not associated with a form control (`for`/`htmlFor` or wrapped control).");
        }
      }
    }

    // 6. dsaf/a11y-click-events-have-key-events
    if (A11Y_NON_INTERACTIVE_TAGS.has(tag) && !hasSpread && !isAriaHidden && !isPresRole) {
      const hasClick = Boolean(byBase.get("onclick"));
      if (hasClick) {
        const hasKey = Boolean(byBase.get("onkeydown") || byBase.get("onkeyup") || byBase.get("onkeypress"));
        if (!hasKey) {
          pushA11y(
            nd,
            "dsaf/a11y-click-events-have-key-events",
            `Clickable \`<${tag}>\` lacks a keyboard handler (\`onKeyDown\`/\`onKeyUp\`); ${A11Y_CLICK_KEY_ADVICE[tag] || "prefer a native `<button>` or `<a>`."}`
          );
        }
      }
    }

    // 7. dsaf/a11y-interactive-supports-focus
    const isNativelyFocusable =
      (tag === "a" && byBase.has("href")) ||
      (tag === "area" && byBase.has("href")) ||
      tag === "button" ||
      tag === "input" ||
      tag === "select" ||
      tag === "textarea" ||
      tag === "summary" ||
      tag === "iframe" ||
      ((tag === "audio" || tag === "video") && byBase.has("controls"));
    if (primaryRole && A11Y_INTERACTIVE_ROLES.has(primaryRole) && !isNativelyFocusable && !hasSpread && !isAriaHidden) {
      const isDisabledEl =
        (byBase.has("disabled") && !isAttrExplicitlyFalse(byBase.get("disabled"))) ||
        isAttrAriaTrue(byBase.get("aria-disabled"));
      const isEditable = byBase.has("contenteditable") && !isAttrExplicitlyFalse(byBase.get("contenteditable"));
      if (!byBase.has("tabindex") && !isDisabledEl && !isEditable) {
        pushA11y(
          nd,
          "dsaf/a11y-interactive-supports-focus",
          `Element with interactive \`role="${primaryRole}"\` must be focusable (add \`tabindex\` or use a native control).`
        );
      }
    }

    // 13. dsaf/a11y-aria-required-attr
    if (primaryRole && A11Y_ARIA_REQUIRED_ATTRS.has(primaryRole) && !hasSpread && !isAriaHidden && !notRendered) {
      const reqs = A11Y_ARIA_REQUIRED_ATTRS.get(primaryRole);
      const inputType = tag === "input" ? (getStaticStringAttr(byBase.get("type")) || "").trim().toLowerCase() : "";
      const nativeSatisfied =
        typeUnknown ||
        (primaryRole === "checkbox" && tag === "input" && inputType === "checkbox") ||
        (primaryRole === "radio" && tag === "input" && inputType === "radio") ||
        (primaryRole === "option" && tag === "option") ||
        (primaryRole === "heading" && /^h[1-6]$/.test(tag)) ||
        (primaryRole === "meter" && tag === "meter");
      if (!nativeSatisfied) {
        const missing = reqs.filter((r) => !byBase.has(r));
        if (missing.length > 0) {
          pushA11y(
            nd,
            "dsaf/a11y-aria-required-attr",
            `Element with \`role="${primaryRole}"\` is missing required ARIA attribute(s): ${missing.map((m) => `\`${m}\``).join(", ")}.`
          );
        }
      }
    }

    // 14. dsaf/a11y-aria-hidden-focus
    const isFocusableCandidate =
      isNativelyFocusable ||
      (byBase.has("tabindex") && parsedTabIndex !== -1 && !(tabIdxAttr?.isDynamic && /-1\b/.test(tabIdxAttr.expr)));
    const isNotDisabled =
      !(byBase.has("disabled") && !isAttrExplicitlyFalse(byBase.get("disabled"))) &&
      !typeUnknown &&
      !(tag === "input" && (getStaticStringAttr(byBase.get("type")) || "").trim().toLowerCase() === "hidden");
    const hasExplicitNegTabIndex = parsedTabIndex === -1;
    if (
      isFocusableCandidate &&
      isNotDisabled &&
      !hasExplicitNegTabIndex &&
      !notRendered &&
      (nd.hasHiddenAncestor || isAriaHidden) &&
      !hasFocusHandler(nd, staticId)
    ) {
      pushA11y(
        nd,
        "dsaf/a11y-aria-hidden-focus",
        `Focusable \`<${tag}>\` element is inside or marked with \`aria-hidden="true"\`.`
      );
    }

    // 15. dsaf/a11y-no-distracting-elements, and every other rule defined through rule-api.mjs (skill/scripts/rules/).
    visitRuleElement(nd);

    // 16. dsaf/a11y-media-has-caption
    if (tag === "video" && !hasSpread && !isAriaHidden && !notRendered) {
      const mutedAttr = byBase.get("muted");
      const isMuted = Boolean(mutedAttr && !isAttrExplicitlyFalse(mutedAttr));
      const controlsAttr = byBase.get("controls");
      const hasControls = Boolean(controlsAttr && !isAttrExplicitlyFalse(controlsAttr));
      const hasSrc = hasNonEmptyOrDynamicAttr(byBase.get("src")) || hasDescendant(nd, (ch) => ch.isNative && ch.tag === "source");
      const autoplayAttr = byBase.get("autoplay");
      const hasAutoplay = Boolean(autoplayAttr && !isAttrExplicitlyFalse(autoplayAttr));
      const hasCaptionsTrack = hasDescendant(nd, (ch) => {
        if (!ch.isNative || ch.tag !== "track") return false;
        if (ch.hasSpread) return true;
        const kindAttr = ch.byBase.get("kind");
        if (!kindAttr) return false;
        if (kindAttr.isDynamic) return true;
        const k = (getStaticStringAttr(kindAttr) || "").trim().toLowerCase();
        return k === "captions" || k === "subtitles";
      });
      if (!isMuted && !hasCaptionsTrack && (hasControls || (hasSrc && !hasAutoplay))) {
        pushA11y(
          nd,
          "dsaf/a11y-media-has-caption",
          "`<video>` element requires a `<track kind=\"captions\">` (or `muted` if decorative/ambient)."
        );
      }
    }

    // 17. dsaf/a11y-frame-title
    // A negative tabindex takes the frame out of the tab order: not applicable (ACT cae760, same as axe).
    if (tag === "iframe" && !hasSpread && !isAriaHidden && !isPresRole && !notRendered && !(parsedTabIndex !== null && parsedTabIndex < 0)) {
      if (
        !hasNonEmptyOrDynamicAttr(byBase.get("title")) &&
        !hasNonEmptyOrDynamicAttr(byBase.get("aria-label")) &&
        !hasNonEmptyOrDynamicAttr(byBase.get("aria-labelledby"))
      ) {
        pushA11y(nd, "dsaf/a11y-frame-title", "`<iframe>` element is missing a non-empty `title` attribute.");
      }
    }

    // 19. dsaf/a11y-nested-interactive
    if (nd.inInteractiveAnchorOrButton && !notRendered) {
      const isInteractiveChild =
        (tag === "a" && byBase.has("href")) ||
        tag === "button" ||
        (tag === "input" && !typeUnknown && (getStaticStringAttr(byBase.get("type")) || "").trim().toLowerCase() !== "hidden") ||
        tag === "select" ||
        tag === "textarea" ||
        (primaryRole && A11Y_INTERACTIVE_ROLES.has(primaryRole));
      if (isInteractiveChild) {
        pushA11y(
          nd,
          "dsaf/a11y-nested-interactive",
          `Interactive \`<${tag}>\` element must not be nested inside another \`<a>\` or \`<button>\`.`
        );
      }
    }

    // 20. dsaf/a11y-button-name
    if (tag === "button" && !hasSpread && !isAriaHidden && !isPresRole && !notRendered) {
      const hasAttrName =
        hasNonEmptyOrDynamicAttr(byBase.get("aria-label")) ||
        hasNonEmptyOrDynamicAttr(byBase.get("aria-labelledby")) ||
        hasNonEmptyOrDynamicAttr(byBase.get("title")) ||
        hasNonEmptyOrDynamicAttr(byBase.get("v-text")) ||
        hasNonEmptyOrDynamicAttr(byBase.get("v-html"));
      if (!hasAttrName && !hasNonEmptyTextOrExpr(nd) && !hasAccessibleChildName(nd)) {
        pushA11y(nd, "dsaf/a11y-button-name", "`<button>` element has no accessible name (add text, `aria-label`, or `aria-labelledby`).");
      }
    }

    // 21 & 22. dsaf/a11y-link-name & dsaf/a11y-anchor-is-valid
    if (tag === "a" && !nd.inSvg && !hasSpread && !isAriaHidden && !isPresRole && !notRendered) {
      const hrefAttr = byBase.get("href");
      const staticHref = getStaticStringAttr(hrefAttr);
      const hasKeyboardHandler = Boolean(byBase.get("onkeydown") || byBase.get("onkeyup") || byBase.get("onkeypress"));
      const isButtonRoleWithKeys = (primaryRole === "button" || roleUnknown) && hasKeyboardHandler;

      if (hrefAttr) {
        if (staticHref !== null) {
          const trimmedHref = staticHref.trim().toLowerCase();
          if ((trimmedHref === "" || trimmedHref === "#" || trimmedHref.startsWith("javascript:")) && !isButtonRoleWithKeys) {
            pushA11y(
              nd,
              "dsaf/a11y-anchor-is-valid",
              `Invalid \`href="${staticHref}"\` on \`<a>\`; use a real URL/fragment or a \`<button type="button">\`.`,
              hrefAttr.offset
            );
          }
        }
        const hasAttrName =
          hasNonEmptyOrDynamicAttr(byBase.get("aria-label")) ||
          hasNonEmptyOrDynamicAttr(byBase.get("aria-labelledby")) ||
          hasNonEmptyOrDynamicAttr(byBase.get("title")) ||
          hasNonEmptyOrDynamicAttr(byBase.get("v-text")) ||
          hasNonEmptyOrDynamicAttr(byBase.get("v-html"));
        if (!hasAttrName && !hasNonEmptyTextOrExpr(nd) && !hasAccessibleChildName(nd)) {
          pushA11y(nd, "dsaf/a11y-link-name", "`<a>` element has no accessible link text (add text or `aria-label`).");
        }
      } else if (!byBase.has("id") && !byBase.has("name") && !isButtonRoleWithKeys) {
        pushA11y(nd, "dsaf/a11y-anchor-is-valid", "`<a>` element is missing a valid `href` attribute; use `<button type=\"button\">` for actions.");
      }
    }

    // 24. dsaf/a11y-table-headers
    if (tag === "table" && !hasSpread && !isAriaHidden && !isPresRole && !notRendered) {
      let tdCount = 0;
      let thCount = 0;
      let hasDynamicTablePart = false;
      const walkTableStack = [nd];
      while (walkTableStack.length > 0) {
        const cur = walkTableStack.pop();
        for (let i = cur.children.length - 1; i >= 0; i--) {
          const ch = cur.children[i];
          if (ch.isCustomComponent) {
            hasDynamicTablePart = true;
            continue;
          }
          if (!ch.isNative) continue;
          if (ch.tag === "table") continue;
          if (ch.tag === "td") tdCount++;
          if (ch.tag === "th") thCount++;
          const chRole = (getStaticStringAttr(ch.byBase.get("role")) || "").trim().toLowerCase();
          if (chRole === "columnheader" || chRole === "rowheader") thCount++;
          if (ch.tag === "thead") {
            const theadInner = getInnerRawSlice(ch);
            if ((braceExprs || allowJsxForFile) && /\{[^}]*[A-Za-z0-9_$][^}]*\}/.test(theadInner)) {
              hasDynamicTablePart = true;
            }
          }
          walkTableStack.push(ch);
        }
      }
      if (tdCount >= 2 && thCount === 0 && !hasDynamicTablePart) {
        pushA11y(
          nd,
          "dsaf/a11y-table-headers",
          "Data `<table>` contains `<td>` cells without any `<th>` (or `columnheader`/`rowheader`) headers."
        );
      }
    }

    // Track landmarks for #25
    if (tag === "main" || primaryRole === "main") a11yScan.hasMainLandmark = true;
    if ((tag === "nav" || primaryRole === "navigation") && !isAriaHidden && !hasSpread) {
      navNodes.push(nd);
    }

    // 26. dsaf/a11y-heading-order
    if (!nd.inSvg && !isAriaHidden) {
      let headingLevel = null;
      if (/^h([1-6])$/.test(tag)) {
        headingLevel = Number(tag[1]);
      } else if (primaryRole === "heading") {
        const lvlStr = getStaticStringAttr(byBase.get("aria-level"));
        if (lvlStr !== null && /^[1-6]$/.test(lvlStr.trim())) headingLevel = Number(lvlStr.trim());
      }
      if (headingLevel !== null) {
        const scopeKey = declScopes ? declScopes.get(nd.start) ?? 0 : 0;
        if (a11yScan.prevHeadingScope !== scopeKey) {
          a11yScan.prevHeadingScope = scopeKey;
          a11yScan.prevHeadingLevel = 0;
        }
        if (a11yScan.prevHeadingLevel > 0 && headingLevel - a11yScan.prevHeadingLevel > 1) {
          pushA11y(
            nd,
            "dsaf/a11y-heading-order",
            `Heading level skipped from \`h${a11yScan.prevHeadingLevel}\` to \`h${headingLevel}\`; avoid skipping heading levels.`
          );
        }
        a11yScan.prevHeadingLevel = headingLevel;
      }
    }
  }
}

// dsaf/a11y-document-title: the framework, not this file, supplies `<title>` when the file exports Next.js App
// Router metadata with a top-level `title` (or `generateMetadata`), when the HTML shell holds a head placeholder
// (`%sveltekit.head%`, Nuxt's `{{ HEAD }}`), or when `<head>` renders a component, a slot or an expression child
// (Remix `<Meta />`, `{children}`) that can carry the title.
// Component names that render an icon, not text: `Icon`, `IconX`, `XIcon`, `x-icon`, `Svg*`.
const A11Y_ICON_COMPONENT_RE = /^(?:[Ii]con(?:[A-Z_-].*)?|.*(?:[a-z0-9]Icon|[-_]icon)|Svg[A-Z].*)$/;
const NEXT_GENERATE_METADATA_RE = /\bexport\s+(?:(?:async\s+)?function\s+generateMetadata\b|(?:const|let|var)\s+generateMetadata\b)/;
const NEXT_METADATA_EXPORT_RE = /\bexport\s+(?:const|let|var)\s+metadata\b(?:\s*:\s*[A-Za-z_$][\w$.<>\s]*)?\s*=\s*\{/;
const HTML_HEAD_PLACEHOLDER_RE = /%sveltekit\.head%|\{\{\s*HEAD\s*\}\}/;

function hasTopLevelTitleKey(src, openIdx) {
  let depth = 0;
  let q = null;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i];
    if (q) {
      if (ch === "\\") i++;
      else if (ch === q) q = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      if (depth === 1 && /^["']title["']\s*:/.test(src.slice(i, i + 12))) return true;
      q = ch;
    } else if (ch === "{" || ch === "[" || ch === "(") depth++;
    else if (ch === "}" || ch === "]" || ch === ")") {
      depth--;
      if (depth === 0) return false;
    } else if (depth === 1 && /[\s,{]/.test(src[i - 1] || " ")) {
      if (/^title\s*[:,}]/.test(src.slice(i, i + 8)) || src.startsWith("...", i)) return true;
    }
  }
  return false;
}

function isDocumentTitleFrameworkSupplied({ docHeadNode, nonStyleClean, isHtmlDocFile, allowJsxForFile, checkStrippedTextOrExpr }) {
  if (isHtmlDocFile) {
    const headSlice =
      docHeadNode && docHeadNode.closeStart > docHeadNode.end ? nonStyleClean.slice(docHeadNode.end, docHeadNode.closeStart) : nonStyleClean;
    return HTML_HEAD_PLACEHOLDER_RE.test(headSlice);
  }
  if (allowJsxForFile) {
    if (NEXT_GENERATE_METADATA_RE.test(nonStyleClean)) return true;
    const metaM = NEXT_METADATA_EXPORT_RE.exec(nonStyleClean);
    if (metaM && hasTopLevelTitleKey(nonStyleClean, metaM.index + metaM[0].length - 1)) return true;
  }
  if (!docHeadNode || docHeadNode.isVoid || docHeadNode.closeStart <= docHeadNode.end) return false;
  if (docHeadNode.children.some((ch) => ch.isCustomComponent || (!ch.isNative && ch.tag !== "") || (ch.isNative && ch.tag === "slot"))) {
    return true;
  }
  const chars = nonStyleClean.slice(docHeadNode.end, docHeadNode.closeStart).split("");
  for (const ch of docHeadNode.children) {
    const a = Math.max(0, ch.start - docHeadNode.end);
    const b = Math.min(chars.length, Math.max(ch.end, ch.closeEnd || 0) - docHeadNode.end);
    for (let i = a; i < b; i++) chars[i] = " ";
  }
  return checkStrippedTextOrExpr(chars.join(""));
}

function scanStaticA11yFindings({ nonStyleClean, markupCtx, allowJsxForFile, filePath, findings, fileDir = null, follow = true, unknown = null }) {
  const rawOpenTags = markupCtx?.openTags || [];
  if (rawOpenTags.length === 0) return;
  let openTags = rawOpenTags;
  for (let i = 1; i < rawOpenTags.length; i++) {
    if (rawOpenTags[i].start < rawOpenTags[i - 1].start) {
      openTags = [...rawOpenTags].sort((a, b) => a.start - b.start);
      break;
    }
  }

  const isHtmlDocFile = /\.html?$/i.test(filePath);
  const isMarkupSfc = /\.(?:html?|vue|svelte|astro)$/i.test(filePath);
  const braceExprs = !/\.(?:html?|vue)$/i.test(filePath);
  const mustacheExprs = /\.vue$/i.test(filePath);
  const rawJsStrings = markupCtx.jsStringSpans || [];
  const jsStringSpans = rawJsStrings.length > 1 ? [...rawJsStrings].sort((a, b) => a[0] - b[0]) : rawJsStrings;
  const attrValSpans = [];
  for (const t of openTags) {
    for (const sp of t.attrValueSpans || []) attrValSpans.push(sp);
  }
  if (attrValSpans.length > 1) attrValSpans.sort((a, b) => a[0] - b[0]);

  const closeTags = [];
  if (nonStyleClean.includes("</")) {
    A11Y_CLOSE_TAG_RE.lastIndex = 0;
    let cm;
    while ((cm = A11Y_CLOSE_TAG_RE.exec(nonStyleClean)) !== null) {
      const cStart = cm.index;
      if (isOffsetInSortedSpans(cStart, jsStringSpans) || isOffsetInSortedSpans(cStart, attrValSpans)) continue;
      closeTags.push({
        start: cStart,
        end: cStart + cm[0].length,
        rawTag: cm[1] || "",
        tag: (cm[1] || "").toLowerCase(),
      });
    }
  }

  // Build element nodes and parent-child relationships
  let headingCandidateCount = 0;
  const nodes = new Array(openTags.length);
  let refResolver = null; // B7(b): built on the first followed attribute that holds a plain reference
  for (let idx = 0; idx < openTags.length; idx++) {
    const t = openTags[idx];
    const isVoid = t.selfClosing || (t.rawTag.charCodeAt(0) >= 97 && t.rawTag.charCodeAt(0) <= 122 && A11Y_VOID_HTML_TAGS.has(t.tag));
    const isNative = t.tag !== "" && (isHtmlDocFile ? A11Y_HTML_TAG_RE.test(t.tag) : t.rawTag === t.tag && A11Y_NATIVE_TAG_RE.test(t.rawTag));
    const isCustomComponent = t.tag !== "" && !isNative;
    const parsed = t.tag === "" ? { attrs: [], byBase: new Map(), hasSpread: false } : parseA11yTagAttributes(nonStyleClean, t, allowJsxForFile);
    if (follow) {
      for (const attr of parsed.attrs) {
        // `{alt}` shorthand (rawName === expr) has the shape of a destructuring pattern, so it is left unknown.
        if (!attr.isDynamic || attr.rawName === attr.expr || !A11Y_FOLLOWED_ATTRS.has(attr.baseName) || !A11Y_SIMPLE_REF_RE.test(attr.expr.trim())) continue;
        refResolver ||= makeStaticRefResolver({ src: nonStyleClean, tagSpans: openTags.map((o) => [o.start, o.end]), fileDir, isMarkupSfc });
        const lit = refResolver.resolve(attr.expr.trim());
        if (!lit) continue;
        attr.isDynamic = false;
        attr.isStatic = true;
        attr.staticType = lit.type;
        attr.staticVal = lit.value;
      }
    }
    if (isNative && (A11Y_HEADING_TAG_RE.test(t.tag) || parsed.byBase.has("role"))) headingCandidateCount++;
    nodes[idx] = {
      idx,
      tagObj: t,
      tag: t.tag,
      rawTag: t.rawTag,
      start: t.start,
      end: t.end,
      isVoid,
      isNative,
      isCustomComponent,
      attrs: parsed.attrs,
      byBase: parsed.byBase,
      hasSpread: parsed.hasSpread,
      parent: null,
      children: [],
      closeStart: t.end,
      closeEnd: t.end,
      inSvg: false,
      inRawScript: false,
      isRawScriptTag: false,
      hasHiddenAncestor: false,
      inLabel: false,
      inInteractiveAnchorOrButton: false,
      displayNone: false,
      visHidden: false,
      notRendered: false,
    };
  }

  // Event sweep: open-start (t.start), open-end (t.end for non-void), close (c.start)
  const events = [];
  for (const nd of nodes) {
    events.push({ pos: nd.start, kind: 1, nd });
    if (!nd.isVoid) events.push({ pos: nd.end, kind: 0, nd });
  }
  for (const ct of closeTags) {
    events.push({ pos: ct.start, kind: 2, ct });
  }
  events.sort((a, b) => a.pos - b.pos || a.kind - b.kind);

  const stack = [];
  for (const ev of events) {
    if (ev.kind === 1) {
      const nd = ev.nd;
      const top = stack.length > 0 ? stack[stack.length - 1] : null;
      if (top && (top.isRawScriptTag || top.inRawScript)) {
        nd.inRawScript = true;
        continue;
      }
      if (nd.isNative && nd.tag === "script" && !A11Y_RAW_SCRIPT_LANG_RE.test(nonStyleClean.slice(nd.start, nd.end))) {
        nd.isRawScriptTag = true;
      }
      // If opening inside an enclosing openTag's own expression prop, it is not a DOM child of that enclosing tag
      const parentEl = top && nd.start >= top.end ? top : null;
      if (parentEl) {
        nd.parent = parentEl;
        parentEl.children.push(nd);
      }
      const selfRender = a11yInlineRenderState(nd.byBase);
      nd.displayNone = selfRender.displayNone || Boolean(top && top.displayNone);
      nd.visHidden = selfRender.visibility ? selfRender.visibility === "hidden" : Boolean(top && top.visHidden);
      nd.notRendered = nd.displayNone || nd.visHidden;
      if (top) {
        nd.inSvg = top.inSvg || (top.isNative && top.tag === "svg");
        nd.inLabel = top.inLabel || (top.isNative && top.tag === "label");
        // An <a> without href has no link role, so it does not make its content "nested interactive".
        nd.inInteractiveAnchorOrButton =
          top.inInteractiveAnchorOrButton || (top.isNative && ((top.tag === "a" && top.byBase.has("href")) || top.tag === "button"));
        nd.hasHiddenAncestor = top.hasHiddenAncestor || isAttrAriaTrue(top.byBase.get("aria-hidden"));
      }
    } else if (ev.kind === 0) {
      if (!ev.nd.inRawScript) stack.push(ev.nd);
    } else {
      const ct = ev.ct;
      const top = stack.length > 0 ? stack[stack.length - 1] : null;
      if (top && (top.isRawScriptTag || top.inRawScript) && ct.tag !== "script") continue;
      if (ct.tag === "") {
        for (let k = stack.length - 1; k >= 0; k--) {
          if (stack[k].tag === "") {
            const popped = stack.splice(k);
            for (const p of popped) {
              p.closeStart = ct.start;
              p.closeEnd = ct.end;
            }
            break;
          }
        }
      } else {
        for (let k = stack.length - 1; k >= 0; k--) {
          const cand = isHtmlDocFile || stack[k].isNative ? stack[k].tag === ct.tag : stack[k].rawTag === ct.rawTag || stack[k].tag === ct.tag;
          if (cand) {
            const popped = stack.splice(k);
            for (const p of popped) {
              p.closeStart = ct.start;
              p.closeEnd = ct.end;
            }
            break;
          }
        }
      }
    }
  }
  for (const unclosed of stack) {
    unclosed.closeStart = nonStyleClean.length;
    unclosed.closeEnd = nonStyleClean.length;
  }

  // Helper: check if subtree has accessible text, dynamic {expr}/{{expr}}, or accessible child
  const getInnerRawSlice = (nd) => (nd.isVoid || nd.closeStart <= nd.end ? "" : nonStyleClean.slice(nd.end, nd.closeStart));

  const checkStrippedTextOrExpr = (stripped) => {
    if (!stripped) return false;
    if (mustacheExprs && stripped.includes("{{")) {
      A11Y_MUSTACHE_RE.lastIndex = 0;
      let mm;
      while ((mm = A11Y_MUSTACHE_RE.exec(stripped)) !== null) {
        if (mm[1].trim().length > 0) return true;
      }
    }
    if ((braceExprs || allowJsxForFile) && stripped.includes("{")) {
      let cur = 0;
      while (cur < stripped.length) {
        const idx = stripped.indexOf("{", cur);
        if (idx === -1) break;
        const closeB = findBalancedDelimEndSimple(stripped, idx, "{", "}", allowJsxForFile);
        if (closeB === -1) break;
        const innerExpr = stripped.slice(idx + 1, closeB).trim();
        if (innerExpr.length > 0) return true;
        cur = closeB + 1;
      }
    }
    for (let i = 0; i < stripped.length; i++) {
      if (!isA11yWsCode(stripped.charCodeAt(i))) {
        const textOnly = stripped.replace(A11Y_NBSP_RE, " ").replace(A11Y_WS_RE, " ").trim();
        return textOnly.length > 0;
      }
    }
    return false;
  };

  const hasNonEmptyTextOrExpr = (nd) => {
    if (nd.isVoid || nd.closeStart <= nd.end) return false;
    if (nd.children.length === 0) {
      return checkStrippedTextOrExpr(nonStyleClean.slice(nd.end, nd.closeStart));
    }
    const inner = nonStyleClean.slice(nd.end, nd.closeStart);
    const chars = inner.split("");
    const base = nd.end;
    const maskLocal = (sAbs, eAbs) => {
      const a = Math.max(0, sAbs - base);
      const b = Math.min(chars.length, eAbs - base);
      for (let i = a; i < b; i++) chars[i] = " ";
    };
    const walkStack = [nd];
    while (walkStack.length > 0) {
      const node = walkStack.pop();
      for (let i = node.children.length - 1; i >= 0; i--) {
        const ch = node.children[i];
        maskLocal(ch.start, ch.end);
        if (!ch.isVoid && ch.closeEnd > ch.closeStart) maskLocal(ch.closeStart, ch.closeEnd);
        if (ch.isNative && isAttrAriaTrue(ch.byBase.get("aria-hidden"))) {
          maskLocal(ch.start, ch.closeEnd);
          continue;
        }
        walkStack.push(ch);
      }
    }
    return checkStrippedTextOrExpr(chars.join(""));
  };

  const hasAccessibleChildName = (nd) => {
    const stack = [];
    for (let i = nd.children.length - 1; i >= 0; i--) stack.push(nd.children[i]);
    while (stack.length > 0) {
      const ch = stack.pop();
      if (isAttrAriaTrue(ch.byBase.get("aria-hidden"))) continue;
      if (ch.hasSpread) return true;
      // A component (`<FormattedMessage id="..." />`, `<Trans>`, a Vue or Svelte component) or a slot can render the
      // text, so the name cannot be judged from this file; an icon component (`<GithubIcon />`, `<Icon name="x" />`)
      // is treated like an unnamed `<svg>`, as is a component marked `aria-hidden` (skipped above).
      if (ch.isNative && ch.tag === "slot") return true;
      if (!ch.isNative && ch.tag !== "" && !A11Y_ICON_COMPONENT_RE.test(String(ch.rawTag || ch.tag).split(/[.:]/).pop())) return true;
      if (ch.isNative && ch.tag === "img") {
        const alt = ch.byBase.get("alt");
        if (hasNonEmptyOrDynamicAttr(alt)) return true;
      }
      if (
        hasNonEmptyOrDynamicAttr(ch.byBase.get("aria-label")) ||
        hasNonEmptyOrDynamicAttr(ch.byBase.get("aria-labelledby")) ||
        hasNonEmptyOrDynamicAttr(ch.byBase.get("title"))
      ) {
        return true;
      }
      if (ch.isNative && ch.tag === "svg") {
        const hasTitleChild = ch.children.some((g) => g.isNative && g.tag === "title" && hasNonEmptyTextOrExpr(g));
        if (hasTitleChild) return true;
      }
      for (let i = ch.children.length - 1; i >= 0; i--) stack.push(ch.children[i]);
    }
    return false;
  };

  const hasDescendant = (nd, pred) => {
    const stack = [];
    for (let i = nd.children.length - 1; i >= 0; i--) stack.push(nd.children[i]);
    while (stack.length > 0) {
      const ch = stack.pop();
      if (pred(ch)) return true;
      for (let i = ch.children.length - 1; i >= 0; i--) stack.push(ch.children[i]);
    }
    return false;
  };

  // Pre-collect <label for/htmlFor> and static IDs across the file
  const labelForStaticIds = new Set();
  const labelForDynamicExprs = new Set();
  let hasAnyDynamicLabelFor = false;
  for (const nd of nodes) {
    if (nd.inRawScript || nd.tag === "") continue;
    if (nd.isNative && nd.tag === "label") {
      const fAttr = nd.byBase.get("for") || nd.byBase.get("htmlfor");
      if (fAttr) {
        const sVal = getStaticStringAttr(fAttr);
        if (sVal !== null && sVal.trim()) labelForStaticIds.add(sVal.trim());
        else if (fAttr.isDynamic) {
          hasAnyDynamicLabelFor = true;
          if (fAttr.expr) labelForDynamicExprs.add(fAttr.expr.trim());
        }
      }
    }
  }

  const pushA11y = (nd, ruleId, message, offset = nd.start) => {
    findings.push({
      file: filePath,
      line: offsetToLine(nonStyleClean, offset),
      ruleId,
      tier: "floor",
      severity: "error",
      message,
    });
  };

  // A focusable element whose own focus event is handled (e.g. a focus sentinel that passes focus on)
  // cannot be judged without running the script, so aria-hidden-focus leaves it unreported.
  let inlineScriptText = null;
  const hasFocusHandler = (nd, staticId) => {
    if (nd.byBase.has("onfocus") || nd.byBase.has("onfocusin")) return true;
    const id = staticId === null ? "" : staticId.trim();
    if (!id) return false;
    if (inlineScriptText === null) {
      inlineScriptText = nodes
        .filter((s) => s.isRawScriptTag)
        .map((s) => nonStyleClean.slice(s.end, s.closeStart))
        .join("\n");
    }
    return (
      /(?:addEventListener\(\s*|\bon\(\s*)["'`]focus(?:in)?["'`]|\.onfocus(?:in)?\s*=/.test(inlineScriptText) &&
      new RegExp("[\"'`#]" + id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "[\"'`]").test(inlineScriptText)
    );
  };

  const visitRuleElement = elementVisitor({ filePath, findings, lineOf: (offset) => offsetToLine(nonStyleClean, offset), hasTextContent: hasNonEmptyTextOrExpr });
  const seenIds = new Map();
  const declScopes = !isMarkupSfc && headingCandidateCount >= 2 ? computeJsTopDeclIds(nonStyleClean, markupCtx, openTags) : null;

  let docHtmlNode = null;
  let docHeadNode = null;
  let docBodyNode = null;
  for (const nd of nodes) {
    if (nd.inRawScript || !nd.isNative) continue;
    if (!docHtmlNode && nd.tag === "html") docHtmlNode = nd;
    else if (!docHeadNode && nd.tag === "head") docHeadNode = nd;
    else if (!docBodyNode && nd.tag === "body") docBodyNode = nd;
  }
  const navNodes = [];
  // State for the per-node rule driver (checkA11yNodes): its inputs, all final at this point, and the three values
  // the driver updates (prevHeadingScope, prevHeadingLevel, hasMainLandmark), which are always read through the object.
  const a11yScan = {
    allowJsxForFile,
    braceExprs,
    declScopes,
    getInnerRawSlice,
    hasAccessibleChildName,
    hasAnyDynamicLabelFor,
    hasDescendant,
    hasFocusHandler,
    hasNonEmptyTextOrExpr,
    isMarkupSfc,
    labelForDynamicExprs,
    labelForStaticIds,
    navNodes,
    nodes,
    nonStyleClean,
    pushA11y,
    seenIds,
    unknown,
    visitRuleElement,
    prevHeadingScope: null,
    prevHeadingLevel: 0,
    hasMainLandmark: false,
  };

  checkA11yNodes(a11yScan);

  // 3. dsaf/a11y-document-title
  if (docHtmlNode || docHeadNode) {
    const titleNodes = nodes.filter((nd) => !nd.inRawScript && !nd.inSvg && nd.isNative && nd.tag === "title");
    const hasValidTitle = titleNodes.some((tn) => tn.hasSpread || hasNonEmptyTextOrExpr(tn));
    if (!hasValidTitle && !isDocumentTitleFrameworkSupplied({ docHeadNode, nonStyleClean, isHtmlDocFile, allowJsxForFile, checkStrippedTextOrExpr })) {
      const targetNode = titleNodes[0] || docHeadNode || docHtmlNode;
      pushA11y(targetNode, "dsaf/a11y-document-title", "HTML document is missing a non-empty `<title>` element.");
    }
  }

  // 25. dsaf/a11y-landmark-unique
  if (docHtmlNode && !docHtmlNode.hasSpread && !a11yScan.hasMainLandmark) {
    const bodyHasDynChildren =
      docBodyNode &&
      ((braceExprs || allowJsxForFile) && /\{[^}]*[A-Za-z0-9_$][^}]*\}/.test(getInnerRawSlice(docBodyNode)) ||
        hasDescendant(docBodyNode, (ch) => ch.isCustomComponent || ch.tag === "slot"));
    if (!bodyHasDynChildren) {
      // B3 (0.19): a missing <main> is advice (axe: best-practice), not a WCAG failure -> Reflex, own rule id.
      findings.push({
        file: filePath,
        line: offsetToLine(nonStyleClean, (docBodyNode || docHtmlNode).start),
        ruleId: "dsaf/a11y-landmark-main",
        tier: "reflex",
        severity: "warning",
        message: "HTML document is missing a `<main>` (or `role=\"main\"`) landmark.",
      });
    }
  }
  if (navNodes.length > 1) {
    const seenNavLabels = new Set();
    let flaggedNav = false;
    for (const nav of navNodes) {
      const lblAttr = nav.byBase.get("aria-label");
      const lblByAttr = nav.byBase.get("aria-labelledby");
      if (lblAttr?.isDynamic || lblByAttr?.isDynamic) continue;
      const lbl = getStaticStringAttr(lblAttr);
      const lblBy = getStaticStringAttr(lblByAttr);
      const nameKey = lbl && lbl.trim() ? `l:${lbl.trim().toLowerCase()}` : lblBy && lblBy.trim() ? `id:${lblBy.trim()}` : "";
      if (!nameKey || seenNavLabels.has(nameKey)) {
        if (!flaggedNav) {
          // Flag the 2nd+ unlabeled/duplicate navigation landmark
          if (!nameKey && seenNavLabels.size === 0 && nav === navNodes[0]) {
            seenNavLabels.add("");
            continue;
          }
          pushA11y(
            nav,
            "dsaf/a11y-landmark-unique",
            "Multiple `<nav>` landmarks require unique `aria-label` or `aria-labelledby` names."
          );
          flaggedNav = true;
        }
      } else {
        seenNavLabels.add(nameKey);
      }
    }
  }
  return Boolean(refResolver && refResolver.followed);
}

// B7: Lit `html\`...\`` templates are markup. Returns one projection per template (nested ones included) in the Vue
// binding dialect the markup scanner already understands, padded with leading newlines so line numbers match the source:
// `attr=${x}`, `?attr=${x}`, `.prop=${x}` -> `:attr="x"`; `@evt=${fn}` -> `@evt="fn"`; `attr="a ${x}"` -> `:attr="\`a ${x}\`"`;
// `<div ${directive}>` -> `v-bind`; child `${x}` -> `{{ x }}`. Expects comment-stripped source.
// ponytail: `html\`` is located by regex, so one inside a string literal is scanned too, and a nested template is scanned
// as its own fragment without its parent. Upgrade path: drive this from the JS lexer if either shows up as noise.
export function projectLitHtmlTemplates(src) {
  const s = String(src || "");
  const MAX_LIT_DEPTH = 64;
  const out = [];
  const countNls = (str) => {
    let c = 0;
    for (let k = str.indexOf("\n"); k !== -1; k = str.indexOf("\n", k + 1)) c++;
    return c;
  };
  const nl = (t) => "\n".repeat(countNls(t));
  const isHtmlTagAt = (bt) => /(?<![\w$.])html$/.test(s.slice(Math.max(0, bt - 5), bt));
  const bindName = (head) => head.replace(/([?.@:]?)([^\s"'<>=/?.@:][^\s"'<>=/]*)\s*=\s*$/, (_m, p, n) => `${p === "@" ? "@" : ":"}${n}=`);
  const skipDeepBalanced = (from, startMode) => {
    const stk = [startMode];
    let i = from;
    while (i < s.length && stk.length > 0) {
      const top = stk[stk.length - 1];
      const c = s[i];
      if (top === "tpl") {
        if (c === "\\" && i + 1 < s.length) {
          i += 2;
          continue;
        }
        if (c === "$" && s[i + 1] === "{") {
          stk.push(0);
          i += 2;
          continue;
        }
        if (c === "`") {
          stk.pop();
          i++;
          continue;
        }
        i++;
        continue;
      }
      if (c === '"' || c === "'") {
        let j = i + 1;
        while (j < s.length && s[j] !== c && s[j] !== "\n") j += s[j] === "\\" ? 2 : 1;
        i = j + 1;
        continue;
      }
      if (c === "`") {
        stk.push("tpl");
        i++;
        continue;
      }
      if (c === "{") stk[stk.length - 1]++;
      else if (c === "}") {
        if (top === 0) stk.pop();
        else stk[stk.length - 1]--;
      }
      i++;
    }
    return i;
  };
  // Walks a `${ ... }` expression from just after `${`; returns the index of its closing brace and its text with
  // nested templates replaced by `0` (those are projected on their own).
  const walkExpr = (from, litDepth) => {
    if (litDepth >= MAX_LIT_DEPTH) {
      const endPos = skipDeepBalanced(from, 0);
      return { end: Math.max(from, endPos - 1), text: "0" + nl(s.slice(from, endPos)) };
    }
    let depth = 0;
    let text = "";
    for (let i = from; i < s.length; i++) {
      const c = s[i];
      if (c === '"' || c === "'") {
        let j = i + 1;
        while (j < s.length && s[j] !== c && s[j] !== "\n") j += s[j] === "\\" ? 2 : 1;
        text += s.slice(i, j + 1);
        i = j;
      } else if (c === "`") {
        const end = walkTemplate(i + 1, isHtmlTagAt(i), litDepth + 1);
        text = `${text.replace(/html$/, "")}0${nl(s.slice(i, end))}`;
        i = end - 1;
      } else if (c === "{") {
        depth++;
        text += c;
      } else if (c === "}") {
        if (depth === 0) return { end: i, text };
        depth--;
        text += c;
      } else text += c;
    }
    return { end: s.length, text };
  };
  // Walks a template body from just after the opening backtick; returns the index after the closing backtick.
  function walkTemplate(from, collect, litDepth = 0) {
    if (litDepth >= MAX_LIT_DEPTH) {
      return skipDeepBalanced(from, "tpl");
    }
    let proj = collect ? "\n".repeat(Math.max(0, ciOffsetToLine(s, from) - 1)) : "";
    let state = "text"; // text | tag | quoted
    let quote = "";
    let valStart = 0;
    let valHasExpr = false;
    let rawTextTag = "";
    let openTagName = "";
    let lastSigInTag = "";
    let i = from;
    for (; i < s.length; i++) {
      const c = s[i];
      if (c === "`") break;
      if (c === "\\") {
        proj += s.slice(i, i + 2);
        i++;
        continue;
      }
      if (c === "$" && s[i + 1] === "{") {
        const ex = walkExpr(i + 2, litDepth);
        const exprText = ex.text.replace(/"/g, "'");
        if (state === "quoted") {
          valHasExpr = true;
          proj += `\${${exprText}}`;
        } else if (state === "tag") {
          proj = /=\s*$/.test(proj) ? `${bindName(proj)}"${exprText.trim() || "0"}"${nl(exprText.replace(/\S[^]*\S/, ""))}` : `${proj} v-bind="0"${nl(exprText)} `;
        } else {
          proj += `${rawTextTag !== "" ? " " : "{{ 0 }}"}${nl(exprText)}`;
        }
        i = ex.end;
        continue;
      }
      if (state === "text") {
        if (rawTextTag !== "") {
          if (c === "<" && s[i + 1] === "/") {
            const closeRawM = /^<\/(style|script)(?=[\s/>])/i.exec(s.slice(i, i + 16));
            if (closeRawM && closeRawM[1].toLowerCase() === rawTextTag) {
              rawTextTag = "";
              state = "tag";
              openTagName = "";
              lastSigInTag = "";
            }
          }
        } else if (c === "<" && /[a-zA-Z/]/.test(s[i + 1] || "")) {
          state = "tag";
          lastSigInTag = "";
          const rawOpenM = /^<(style|script)(?=[\s/>])/i.exec(s.slice(i, i + 16));
          openTagName = rawOpenM ? rawOpenM[1].toLowerCase() : "";
        }
      } else if (state === "tag") {
        if (c === ">") {
          state = "text";
          if (openTagName && lastSigInTag !== "/") rawTextTag = openTagName;
          openTagName = "";
          lastSigInTag = "";
        } else if (c === '"' || c === "'") {
          state = "quoted";
          quote = c;
          valStart = proj.length;
          valHasExpr = false;
          lastSigInTag = c;
        } else if (!/\s/.test(c)) {
          lastSigInTag = c;
        }
      } else if (c === quote) {
        state = "tag";
        lastSigInTag = quote;
        if (valHasExpr) {
          proj = `${bindName(proj.slice(0, valStart))}"\`${proj.slice(valStart + 1).replace(/"/g, "'")}\`"`;
          continue;
        }
      }
      proj += c;
    }
    if (collect) out.push(proj);
    return i + 1;
  }
  const re = /(?<![\w$.])html`/g;
  for (let m; (m = re.exec(s)); ) re.lastIndex = walkTemplate(m.index + m[0].length, true, 0);
  return out;
}

// Modules that define style values rather than use them: tokens.ts, theme/index.ts, colors.js, button.theme.ts ...
const JS_STYLE_DEFINITION_FILE_RE = /(?:^|\/)(?:design-)?(?:tokens?|themes?|palettes?|colou?rs?)(?:\/|[.-][^/]*$)|[.-](?:tokens?|theme)\.[cm]?[jt]sx?$/i;

// Scan a dialect file (DIALECT_SCAN_EXT) through the path of the language it is projected onto, under an alias path
// with that extension appended (so every extension-driven branch takes the right mode), then report the real path.
function scanDialectContent(raw, filePath, options, ext) {
  const less = ext === ".less" ? projectLessAsScss(raw, { blankVarDefs: true }) : null;
  const text = less ? less.text : ext === ".mdx" ? projectMdxAsAstro(raw) : String(raw || "");
  const alias = `${filePath}${DIALECT_SCAN_EXT.get(ext)}`;
  const res = scanUiContent(text, alias, options);
  for (const key of ["active", "waived", "unusedIgnores"]) {
    for (const f of Array.isArray(res[key]) ? res[key] : []) {
      if (!f || typeof f !== "object") continue;
      if (f.file === alias) f.file = filePath;
      if (less && typeof f.message === "string") f.message = less.restoreNames(f.message);
    }
  }
  res.file = filePath;
  return res;
}

// Per-file JS expression helpers used by the scan phases (balanced-delimiter search that honours the file's JSX
// setting, TS generic skipping, top-level operator splitting, attribute expression trimming, block return spans and
// top-level CSS string spans in attribute values). The only per-file input is allowJsxForFile.
function createJsExprScanHelpers(allowJsxForFile) {
  const findBal = (srcStr, openIdx, openCh, closeCh, allowRegex = true) =>
    findBalancedDelimEndSimple(srcStr, openIdx, openCh, closeCh, allowRegex ? allowJsxForFile : false, false, !allowRegex);
  const skipTsGen = (srcStr, startCur) => {
    let cur = startCur;
    while (cur < srcStr.length && /\s/.test(srcStr[cur])) cur++;
    if (cur >= srcStr.length || srcStr[cur] !== "<") return { cur, ok: true };
    let angle = 0;
    let brace = 0;
    let q = null;
    const limit = Math.min(srcStr.length, cur + 800);
    while (cur < limit) {
      const c = srcStr[cur];
      if (q) {
        if (c === "\\" && cur + 1 < limit) {
          cur += cur + 2 < limit && srcStr[cur + 1] === "\r" && srcStr[cur + 2] === "\n" ? 3 : 2;
          continue;
        }
        if (c === q || (q !== "`" && c === "\n")) q = null;
        cur++;
        continue;
      }
      if (c === '"' || c === "'" || c === "`") { q = c; cur++; continue; }
      if (c === "{") brace++;
      else if (c === "}") brace = Math.max(0, brace - 1);
      else if (c === "<" && brace === 0) angle++;
      else if (c === ">" && srcStr[cur - 1] !== "=" && brace === 0) {
        angle--;
        if (angle === 0) { cur++; break; }
      } else if (c === ";" && brace === 0) break;
      cur++;
    }
    if (angle !== 0) return { cur: startCur, ok: false };
    while (cur < srcStr.length && /\s/.test(srcStr[cur])) cur++;
    return { cur, ok: true };
  };
  const stripOuterBalancedParens = (rawExpr) => {
    let e = String(rawExpr || "").trim();
    while (e.startsWith("(") && e.endsWith(")")) {
      let p = 0;
      let q = null;
      let lastSig = "(";
      let closedAtEnd = false;
      for (let k = 0; k < e.length; k++) {
        const c = e[k];
        if (q) {
          if (c === "\\" && k + 1 < e.length) { k++; continue; }
          if (q === "`" && c === "$" && k + 1 < e.length && e[k + 1] === "{") {
            const se = findBal(e, k + 1, "{", "}");
            if (se === -1) break;
            k = se;
            lastSig = "}";
            continue;
          }
          if (c === q || (q !== "`" && c === "\n")) { q = null; lastSig = c; }
          continue;
        }
        const reEnd = skipJsRegexInExpr(e, k, lastSig, 0);
        if (reEnd !== -1 && reEnd <= e.length) { k = reEnd - 1; lastSig = "/"; continue; }
        if (c === '"' || c === "'" || c === "`") q = c;
        else if (c === "(") { p++; lastSig = "("; }
        else if (c === ")") {
          p--;
          lastSig = ")";
          if (p === 0) {
            closedAtEnd = k === e.length - 1;
            break;
          }
        } else if (!/\s/.test(c)) lastSig = c;
      }
      if (!closedAtEnd) break;
      e = e.slice(1, -1).trim();
    }
    return e;
  };
  const stripTrailingTsCastEnd = (str, start, end) =>
    ciStripTrailingTsCastEnd(str, start, end, (s0, oi, oc, cc) => findBal(s0, oi, oc, cc));
  const splitTopLevelLogical = (expr, op) => {
    const parts = [];
    let start = 0;
    let p = 0;
    let b = 0;
    let br = 0;
    let q = null;
    let lastSig = "";
    const parenStack = [];
    for (let k = 0; k < expr.length; k++) {
      const c = expr[k];
      if (q) {
        if (c === "\\" && k + 1 < expr.length) { k++; continue; }
        if (q === "`" && c === "$" && k + 1 < expr.length && expr[k + 1] === "{") {
          const se = findBal(expr, k + 1, "{", "}");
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
      if (c === '"' || c === "'" || c === "`") { q = c; continue; }
      if (c === "(") {
        parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(expr.slice(Math.max(0, k - 16), k)));
        p++;
        lastSig = "(";
      } else if (c === ")") {
        lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
        p = Math.max(0, p - 1);
      } else if (c === "[") { b++; lastSig = c; }
      else if (c === "]") { b = Math.max(0, b - 1); lastSig = c; }
      else if (c === "{") { br++; lastSig = c; }
      else if (c === "}") { br = Math.max(0, br - 1); lastSig = c; }
      else if (p === 0 && b === 0 && br === 0 && expr.startsWith(op, k)) {
        parts.push(expr.slice(start, k));
        start = k + op.length;
        lastSig = op[op.length - 1];
        k += op.length - 1;
      } else if (!/\s/.test(c)) {
        lastSig = c;
      }
    }
    parts.push(expr.slice(start));
    return parts;
  };
  const findTopLevelBoolEq = (expr) => {
    let p = 0;
    let b = 0;
    let br = 0;
    let q = null;
    let lastSig = "";
    const parenStack = [];
    for (let k = 0; k < expr.length; k++) {
      const c = expr[k];
      if (q) {
        if (c === "\\" && k + 1 < expr.length) { k++; continue; }
        if (q === "`" && c === "$" && k + 1 < expr.length && expr[k + 1] === "{") {
          const se = findBal(expr, k + 1, "{", "}");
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
      if (c === '"' || c === "'" || c === "`") { q = c; continue; }
      if (c === "(") {
        parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(expr.slice(Math.max(0, k - 16), k)));
        p++;
        lastSig = "(";
      } else if (c === ")") {
        lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
        p = Math.max(0, p - 1);
      } else if (c === "[") { b++; lastSig = c; }
      else if (c === "]") { b = Math.max(0, b - 1); lastSig = c; }
      else if (c === "{") { br++; lastSig = c; }
      else if (c === "}") { br = Math.max(0, br - 1); lastSig = c; }
      else if (p === 0 && b === 0 && br === 0 && (c === "=" || c === "!") && expr[k + 1] === "=") {
        const opLen = expr[k + 2] === "=" ? 3 : 2;
        const op = expr.slice(k, k + opLen);
        const lhs = expr.slice(0, k).trim();
        const rhs = expr.slice(k + opLen).trim();
        if (rhs === "true" || rhs === "false") {
          return { side: lhs, neg: (op.startsWith("=") && rhs === "false") || (op.startsWith("!") && rhs === "true") };
        }
        if (lhs === "true" || lhs === "false") {
          return { side: rhs, neg: (op.startsWith("=") && lhs === "false") || (op.startsWith("!") && lhs === "true") };
        }
        return null;
      } else if (!/\s/.test(c)) {
        lastSig = c;
      }
    }
    return null;
  };
  const hasTopLevelBinaryOp = (expr) => {
    let p = 0;
    let b = 0;
    let br = 0;
    let q = null;
    let lastSig = "";
    const parenStack = [];
    for (let k = 0; k < expr.length; k++) {
      const c = expr[k];
      if (q) {
        if (c === "\\" && k + 1 < expr.length) { k++; continue; }
        if (q === "`" && c === "$" && k + 1 < expr.length && expr[k + 1] === "{") {
          const se = findBal(expr, k + 1, "{", "}");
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
      if (c === '"' || c === "'" || c === "`") { q = c; continue; }
      if (c === "(") {
        parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(expr.slice(Math.max(0, k - 16), k)));
        p++;
        lastSig = "(";
      } else if (c === ")") {
        lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
        p = Math.max(0, p - 1);
      } else if (c === "[") { b++; lastSig = c; }
      else if (c === "]") { b = Math.max(0, b - 1); lastSig = c; }
      else if (c === "{") { br++; lastSig = c; }
      else if (c === "}") { br = Math.max(0, br - 1); lastSig = c; }
      else if (p === 0 && b === 0 && br === 0) {
        if (k > 0 && ((c === "=" && expr[k + 1] === "=") || (c === "!" && expr[k + 1] === "=") || (c === "?" && expr[k + 1] === "?") || c === "<" || (c === ">" && expr[k - 1] !== "="))) {
          return true;
        }
        if (k > 0 && (c === "i" || c === "a") && /^(?:instanceof|in)\b/.test(expr.slice(k, k + 12)) && !/[A-Za-z0-9_$]/.test(expr[k - 1])) {
          return true;
        }
        if (!/\s/.test(c)) lastSig = c;
      } else if (!/\s/.test(c)) {
        lastSig = c;
      }
    }
    return false;
  };

  const trimAttrExprSpan = (srcStr, a, b) => {
    let l = a;
    let r = b;
    let localParens = null;
    const ensureLocalParens = (startBound, endBound) => {
      if (localParens) return localParens;
      localParens = new Map();
      const stack = [];
      let q = null;
      let lastSig = "";
      const pStack = [];
      for (let k = startBound; k < endBound; k++) {
        const c = srcStr[k];
        if (q) {
          if (c === "\\" && k + 1 < endBound) { k += quotedEscLen(srcStr, k, endBound) - 1; continue; }
          if (q === "`" && c === "$" && k + 1 < endBound && srcStr[k + 1] === "{") {
            const se = findBal(srcStr, k + 1, "{", "}", false);
            if (se === -1 || se >= endBound) break;
            k = se;
            lastSig = "}";
            continue;
          }
          if (c === q || (q !== "`" && c === "\n")) { q = null; lastSig = c; }
          continue;
        }
        const reEnd = skipJsRegexInExpr(srcStr, k, lastSig, startBound);
        if (reEnd !== -1 && reEnd <= endBound) { k = reEnd - 1; lastSig = "/"; continue; }
        if (c === '"' || c === "'" || c === "`") q = c;
        else if (c === "(") {
          pStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(srcStr.slice(Math.max(startBound, k - 16), k)));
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
    while (true) {
      while (l < r && /\s/.test(srcStr[l])) l++;
      while (r > l && /\s/.test(srcStr[r - 1])) r--;
      const nextR = stripTrailingTsCastEnd(srcStr, l, r);
      if (nextR !== r) {
        r = nextR;
        continue;
      }
      if (l < r && srcStr[l] === "(" && srcStr[r - 1] === ")") {
        if (allowJsxForFile && srcStr.slice(l, r).includes("<")) {
          if (findBal(srcStr, l, "(", ")") === r - 1) {
            l++;
            r--;
            continue;
          }
        } else {
          let peeled = false;
          while (l < r && srcStr[l] === "(" && srcStr[r - 1] === ")") {
            const closeAt = ensureLocalParens(l, r).get(l);
            if (closeAt !== r - 1) break;
            l++;
            r--;
            while (l < r && /\s/.test(srcStr[l])) l++;
            while (r > l && /\s/.test(srcStr[r - 1])) r--;
            peeled = true;
          }
          if (peeled) continue;
        }
      }
      break;
    }
    return [l, r];
  };
  const skipNestedFnOrObjAt = (srcStr, k, limit, curLastSig, scopeStart) => {
    const c = srcStr[k];
    if (c === "=" && k + 1 < limit && srcStr[k + 1] === ">") {
      let p = k + 2;
      while (p < limit && /\s/.test(srcStr[p])) p++;
      if (p < limit && srcStr[p] === "{") {
        const endB = findBal(srcStr, p, "{", "}");
        if (endB !== -1 && endB < limit) return { nextK: endB, nextLastSig: "}" };
      }
      return { nextK: k + 1, nextLastSig: "=>" };
    }
    if (c === "f" && srcStr.startsWith("function", k)) {
      const prevCh = k > scopeStart ? srcStr[k - 1] : "";
      const nextCh = srcStr[k + 8] || "";
      if (!/[A-Za-z0-9_$.]/.test(prevCh) && !/[A-Za-z0-9_$]/.test(nextCh)) {
        let p = k + 8;
        while (p < limit && /\s/.test(srcStr[p])) p++;
        if (p < limit && srcStr[p] === "*") {
          p++;
          while (p < limit && /\s/.test(srcStr[p])) p++;
        }
        const idM = /^[A-Za-z_$][\w$]*/.exec(srcStr.slice(p, Math.min(limit, p + 128)));
        if (idM) {
          p += idM[0].length;
          while (p < limit && /\s/.test(srcStr[p])) p++;
        }
        if (p < limit && srcStr[p] === "<") {
          const g = skipTsGen(srcStr, p);
          if (g.ok && g.cur <= limit) {
            p = g.cur;
            while (p < limit && /\s/.test(srcStr[p])) p++;
          }
        }
        if (p < limit && srcStr[p] === "(") {
          const endP = findBal(srcStr, p, "(", ")");
          if (endP !== -1 && endP < limit) {
            p = endP + 1;
            while (p < limit && /\s/.test(srcStr[p])) p++;
            if (p < limit && srcStr[p] === ":") {
              p++;
              let tp = 0, tb = 0, tbr = 0, tq = null;
              while (p < limit) {
                const tc = srcStr[p];
                if (tq) {
                  if (tc === "\\" && p + 1 < limit) { p += 2; continue; }
                  if (tc === tq || (tq !== "`" && tc === "\n")) tq = null;
                  p++;
                  continue;
                }
                if (tc === '"' || tc === "'" || tc === "`") { tq = tc; p++; continue; }
                if (tc === "(") tp++;
                else if (tc === ")") tp = Math.max(0, tp - 1);
                else if (tc === "[") tb++;
                else if (tc === "]") tb = Math.max(0, tb - 1);
                else if (tp === 0 && tb === 0 && tbr === 0 && tc === "{") {
                  const endObj = findBal(srcStr, p, "{", "}");
                  if (endObj === -1 || endObj >= limit) break;
                  let after = endObj + 1;
                  while (after < limit && /\s/.test(srcStr[after])) after++;
                  const afterCh = after < limit ? srcStr[after] : "";
                  if (
                    afterCh === "{" ||
                    afterCh === "|" ||
                    afterCh === "&" ||
                    afterCh === "[" ||
                    afterCh === "?" ||
                    srcStr.startsWith("=>", after) ||
                    /^(?:extends|is|as|satisfies)(?![\w$])/.test(srcStr.slice(after, Math.min(limit, after + 16)))
                  ) {
                    p = endObj + 1;
                    continue;
                  }
                  return { nextK: endObj, nextLastSig: "}" };
                } else if (tc === "{") tbr++;
                else if (tc === "}") tbr = Math.max(0, tbr - 1);
                else if (tc === ";" && tp === 0 && tb === 0 && tbr === 0) break;
                p++;
              }
            } else if (p < limit && srcStr[p] === "{") {
              const endB = findBal(srcStr, p, "{", "}");
              if (endB !== -1 && endB < limit) return { nextK: endB, nextLastSig: "}" };
            }
          }
        }
      }
    }
    if (c === "c" && srcStr.startsWith("class", k)) {
      const prevCh = k > scopeStart ? srcStr[k - 1] : "";
      const nextCh = srcStr[k + 5] || "";
      if (!/[A-Za-z0-9_$.]/.test(prevCh) && !/[A-Za-z0-9_$]/.test(nextCh)) {
        let p = k + 5, cp = 0, cb = 0, cq = null;
        while (p < limit) {
          const cc = srcStr[p];
          if (cq) {
            if (cc === "\\" && p + 1 < limit) { p += 2; continue; }
            if (cc === cq || (cq !== "`" && cc === "\n")) cq = null;
            p++;
            continue;
          }
          if (cc === '"' || cc === "'" || cc === "`") { cq = cc; p++; continue; }
          if (cc === "(") cp++;
          else if (cc === ")") cp = Math.max(0, cp - 1);
          else if (cc === "[") cb++;
          else if (cc === "]") cb = Math.max(0, cb - 1);
          else if (cc === "{" && cp === 0 && cb === 0) {
            const endB = findBal(srcStr, p, "{", "}");
            if (endB !== -1 && endB < limit) return { nextK: endB, nextLastSig: "}" };
            break;
          } else if (cc === ";" && cp === 0 && cb === 0) break;
          p++;
        }
      }
    }
    if (c === "{" && (curLastSig === "=" || curLastSig === "," || curLastSig === "?" || curLastSig === "&" || curLastSig === "|" || curLastSig === "(" || curLastSig === "[")) {
      const endB = findBal(srcStr, k, "{", "}");
      if (endB !== -1 && endB < limit) return { nextK: endB, nextLastSig: "}" };
    }
    return null;
  };
  const extractJsBlockReturnSpans = (srcStr, bStart, bEnd) => {
    const outSpans = [];
    let q = null;
    let lastSig = "";
    let pDepth = 0;
    let bDepth = 0;
    const parenStack = [];
    for (let k = bStart; k < bEnd; k++) {
      const c = srcStr[k];
      if (q) {
        if (c === "\\" && k + 1 < bEnd) { k++; continue; }
        if (q === "`" && c === "$" && k + 1 < bEnd && srcStr[k + 1] === "{") {
          const se = findBal(srcStr, k + 1, "{", "}");
          if (se === -1 || se >= bEnd) break;
          k = se;
          lastSig = "}";
          continue;
        }
        if (c === q || (q !== "`" && c === "\n")) { q = null; lastSig = c; }
        continue;
      }
      const reOuter = skipJsRegexInExpr(srcStr, k, lastSig, bStart);
      if (reOuter !== -1 && reOuter <= bEnd) { k = reOuter - 1; lastSig = "/"; continue; }
      if (c === '"' || c === "'" || c === "`") { q = c; continue; }
      const skipRes = skipNestedFnOrObjAt(srcStr, k, bEnd, lastSig, bStart);
      if (skipRes) {
        k = skipRes.nextK;
        lastSig = skipRes.nextLastSig;
        continue;
      }
      if (c === "(") {
        parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?|switch|catch)\s*$/.test(srcStr.slice(Math.max(bStart, k - 16), k)));
        pDepth++;
        lastSig = "(";
        continue;
      }
      if (c === ")") {
        pDepth = Math.max(0, pDepth - 1);
        lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
        continue;
      }
      if (c === "[") {
        bDepth++;
        lastSig = "[";
        continue;
      }
      if (c === "]") {
        bDepth = Math.max(0, bDepth - 1);
        lastSig = "]";
        continue;
      }
      if (pDepth === 0 && bDepth === 0 && c === "r" && srcStr.startsWith("return", k)) {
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
              if (ec === "\\" && exprE + 1 < bEnd) { exprE += 2; continue; }
              if (rq === "`" && ec === "$" && exprE + 1 < bEnd && srcStr[exprE + 1] === "{") {
                const se = findBal(srcStr, exprE + 1, "{", "}");
                if (se === -1 || se >= bEnd) break;
                exprE = se + 1;
                rLastSig = "}";
                continue;
              }
              if (ec === rq || (rq !== "`" && ec === "\n")) { rq = null; rLastSig = ec; }
              exprE++;
              continue;
            }
            const reInner = skipJsRegexInExpr(srcStr, exprE, rLastSig, exprS);
            if (reInner !== -1 && reInner <= bEnd) { exprE = reInner; rLastSig = "/"; continue; }
            if (ec === '"' || ec === "'" || ec === "`") rq = ec;
            else if (ec === "(") {
              rParenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?|switch|catch)\s*$/.test(srcStr.slice(Math.max(exprS, exprE - 16), exprE)));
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
          if (exprE > exprS) outSpans.push([exprS, exprE]);
          k = exprE;
          lastSig = ";";
          continue;
        }
      }
      if (!/\s/.test(c)) lastSig = c;
    }
    return outSpans;
  };
  const collectTopLevelAttrCssStringSpans = (srcStr, lStart, lEnd) => {
    const out = [];
    const scanSpan = (s0, e0) => {
      let k = s0;
      let lastSig = "";
      const parenStack = [];
      while (k < e0) {
        const c = srcStr[k];
        const reEnd = skipJsRegexInExpr(srcStr, k, lastSig, s0);
        if (reEnd !== -1 && reEnd <= e0) {
          k = reEnd;
          lastSig = "/";
          continue;
        }
        if (c === '"' || c === "'") {
          const q = c;
          let ek = k + 1;
          let closed = false;
          while (ek < e0) {
            if (srcStr[ek] === "\\" && ek + 1 < e0) { ek += 2; continue; }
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
            if (tc === "\\" && ti + 1 < e0) { ti += 2; continue; }
            if (tc === "$" && ti + 1 < e0 && srcStr[ti + 1] === "{") {
              const eEnd = findBal(srcStr, ti + 1, "{", "}");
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
            const isTaggedCss =
              /(?<![A-Za-z0-9_$.])(?:styled(?:\.[A-Za-z0-9_$]+|\[\s*(?:"[^"\n]*"|'[^'\n]*')\s*\]|\([^)]*\))?(?:\.(?:attrs|withConfig)\([^)]*\))*|css|createGlobalStyle|keyframes)\s*$/.test(
                srcStr.slice(Math.max(s0, k - 96), k)
              );
            if (!isComp && !isTaggedCss) {
              out.push({ start: k + 1, end: tEnd, fullStart: k, fullEnd: tEnd + 1, isTemplate: true, exprSpans });
            }
            k = tEnd + 1;
            lastSig = "`";
            continue;
          }
        } else if (c === "{") {
          const endB = findBal(srcStr, k, "{", "}");
          if (endB !== -1 && endB < e0) {
            const isBlockOrFnBody =
              lastSig === "=>" ||
              lastSig === ")" ||
              lastSig === "control)" ||
              /(?:^|[^\w$])(?:else|try|finally|do)\s*$/.test(srcStr.slice(Math.max(s0, k - 16), k));
            if (isBlockOrFnBody) {
              for (const [rs, re] of extractJsBlockReturnSpans(srcStr, k + 1, endB)) {
                scanSpan(rs, re);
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
  };

  return {
    findBal,
    skipTsGen,
    stripOuterBalancedParens,
    stripTrailingTsCastEnd,
    splitTopLevelLogical,
    findTopLevelBoolEq,
    hasTopLevelBinaryOp,
    trimAttrExprSpan,
    skipNestedFnOrObjAt,
    extractJsBlockReturnSpans,
    collectTopLevelAttrCssStringSpans,
  };
}

// Floor checks on the declarations of one CSS rule block (used for stylesheet slices, CSS-in-JS templates and inline
// style attributes). Returns the per-file checker bound to the file's text, path and findings sink.
function createCssDeclsFloorChecker({ cleanComments, filePath, findings }) {
  const checkCssDeclsFloor = (body, baseOff, effSelector, blk, isSelectorSafeForOutlineNone, checkOpts = {}) => {
    const inKeyframes = Boolean(blk?.inKeyframes);
    const focusBody = typeof checkOpts?.focusContextBody === "string" ? checkOpts.focusContextBody : body;
    const maskedBody = maskCssQuotedStringsPreservingLines(body);
    const cssDeclBody = maskAtApplyDeclsPreservingLines(maskCssUrlsPreservingLines(maskedBody));
    // 1 & 2. Floor: transition: all & layout-reflow transitions (width, height, top, left) scoped inside declaration bodies
    for (const m of cssDeclBody.matchAll(/(?<![a-zA-Z0-9_$@-])transition(?:-property)?\s*:\s*((?:[^#;{}]|#\{[^{}]*\}|#(?!\{))*)/gi)) {
      const declOffset = baseOff + m.index;
      const strippedTrans = stripCssParens(m[1]);
      if (cssTransitionTargetsAll(m[1], /^transition\s*:/i.test(m[0]))) {
        findings.push({
          file: filePath,
          line: offsetToLine(cleanComments, declOffset),
          ruleId: "dsaf/no-transition-all",
          tier: "floor",
          severity: "error",
          message: `Disallowed \`transition: ${m[1].trim()}\`; transition explicit composited properties instead.`,
        });
      }
      const layoutHit = /(?<![a-zA-Z0-9_$-])(width|height|top|left)(?![a-zA-Z0-9_-])/i.exec(strippedTrans);
      if (layoutHit) {
        findings.push({
          file: filePath,
          line: offsetToLine(cleanComments, declOffset),
          ruleId: "dsaf/no-layout-transition",
          tier: "floor",
          severity: "error",
          message: `Disallowed layout transition on \`${layoutHit[1]}\`; animate \`transform\` or \`opacity\`.`,
        });
      }
    }

    // 3. Floor: 100vw horizontal overflow trap (width / inline-size & CSS math functions; excludes @media & CSS custom prop names)
    for (const m of cssDeclBody.matchAll(/(?<![a-zA-Z0-9_$@-])((?:min-|max-)?(?:width|inline-size))\s*:\s*((?:[^#;{}]|#\{[^{}]*\}|#(?!\{))+)/gi)) {
      if (cssValueHas100vw(m[2])) {
        findings.push({
          file: filePath,
          line: offsetToLine(cleanComments, baseOff + m.index),
          ruleId: "dsaf/no-100vw",
          tier: "floor",
          severity: "error",
          message: "Disallowed `100vw` width; use `100%` with `overflow-x: clip` to prevent scrollbar overflow.",
        });
      }
    }

    // Tailwind @apply utilities inside CSS/SCSS rule bodies
    const applyMaskedBody = maskAtApplyQuotedStringsPreservingLines(String(body || ""), "j", { preserveBracketQuotes: true });
    const applyMatches = extractAtApplyStatements(applyMaskedBody).map((am) => {
      const appRelStart = am.bodyStart;
      const appText = applyMaskedBody.slice(appRelStart, am.bodyEnd);
      const stmtImp = /\s*!\s*important\s*$/i.test(appText);
      const cleanAppText = stmtImp ? appText.replace(/\s*!\s*important\s*$/i, "") : appText;
      return {
        appBase: baseOff + appRelStart,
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
      const { appBase, cleanAppText, stmtImp } = applyMatches[amIdx];
      const afterApplyText = applyMatches
        .slice(amIdx + 1)
        .map(formatSiblingApply)
        .join(" ");
      const prevApplyText = applyMatches
        .slice(0, amIdx)
        .map(formatSiblingApply)
        .join(" ");
      for (const { tok, index: tokIdx } of scanTwTokensWithOffsets(cleanAppText)) {
        const parts = splitTwTokenParts(tok);
        if (!parts.valid) continue;
        if (isTwTransitionAllCore(parts.core)) {
          findings.push({
            file: filePath,
            line: offsetToLine(cleanComments, appBase + tokIdx),
            ruleId: "dsaf/no-transition-all",
            tier: "floor",
            severity: "error",
            message: `Disallowed Tailwind \`@apply ${tok.replace(/\u001f/g, " ")}\`; use \`transition-colors\` or \`transition-transform\`.`,
          });
        } else if (isTw100vwCore(parts.core)) {
          findings.push({
            file: filePath,
            line: offsetToLine(cleanComments, appBase + tokIdx),
            ruleId: "dsaf/no-100vw",
            tier: "floor",
            severity: "error",
            message: "Disallowed Tailwind `@apply w-[100vw]`; use `w-full`.",
          });
        }
      }
      const appTwOutline = !inKeyframes
        ? analyzeTailwindOutline(cleanAppText, afterApplyText, prevApplyText, { forceMainImportant: stmtImp })
        : { hasRemoval: false, naked: false, uncovered: [] };
      const appUncovered = appTwOutline.uncovered || (appTwOutline.firstRemoval ? [appTwOutline.firstRemoval] : []);
      if (appTwOutline.hasRemoval) {
        if (appTwOutline.naked && appUncovered.length > 0) {
          const ignoreApplyOutline = !/(?<!\\):focus-visible(?![a-z-])/i.test(stripNotPseudo(effSelector));
          const borderSupp = isSelectorSafeForOutlineNone.getBorderSuppression ? isSelectorSafeForOutlineNone.getBorderSuppression(effSelector, blk) : {};
          const selfSafe = isSelectorSafeForOutlineNone(effSelector, blk);
          const targetCovered = isSelectorSafeForOutlineNone(effSelector, blk, { targetOnly: true });
          const effectiveUncovered = appUncovered.filter((u) => {
            if (u.targetPrefixes && u.targetPrefixes.size > 0) return !targetCovered;
            const uCovered =
              selfSafe ||
              hasVisibleFocusIndicator(focusBody, effSelector, {
                ignoreApplyOutline,
                requiredCondPrefixes: u.condPrefixes,
                requiredRemovalTok: u.tokStr,
                ...borderSupp,
              });
            return !uCovered;
          });
          if (effectiveUncovered.length > 0 && isTwFocusUtilityDefinitionWithRing(effSelector, blk, [prevApplyText, cleanAppText, afterApplyText])) {
            effectiveUncovered.length = 0;
          }
          if (effectiveUncovered.length > 0) {
            findings.push({
              file: filePath,
              line: offsetToLine(cleanComments, appBase + effectiveUncovered[0].tokIdx),
              ruleId: "dsaf/no-outline-none-naked",
              tier: "floor",
              severity: "error",
              message: "Tailwind `@apply outline-none`/`outline-0` without paired `focus-visible:ring-*` or focus `outline-*`.",
            });
          }
        } else if (!appTwOutline.naked && appTwOutline.firstRemoval) {
          const borderSupp = isSelectorSafeForOutlineNone.getBorderSuppression ? isSelectorSafeForOutlineNone.getBorderSuppression(effSelector, blk) : {};
          const selfSafe = isSelectorSafeForOutlineNone(effSelector, blk);
          const activeNonTargetRems = (appTwOutline.removals || [appTwOutline.firstRemoval]).filter(
            (r) => r && !(r.targetPrefixes?.size > 0)
          );
          const suppressedRem = activeNonTargetRems.find(
            (rem) =>
              !selfSafe &&
              !hasVisibleFocusIndicator(focusBody, effSelector, {
                ignoreApplyOutline: false,
                requiredCondPrefixes: rem.condPrefixes,
                requiredRemovalTok: rem.tokStr,
                ...borderSupp,
              })
          );
          if (suppressedRem) {
            findings.push({
              file: filePath,
              line: offsetToLine(cleanComments, appBase + suppressedRem.tokIdx),
              ruleId: "dsaf/no-outline-none-naked",
              tier: "floor",
              severity: "error",
              message: "Tailwind `@apply outline-none`/`outline-0` paired ring is suppressed by CSS `box-shadow`/`border` declaration.",
            });
          }
        }
      }
    }

    // 4. Floor: outline: none / 0 / style: none / width: 0 / transparent without visible replacement
    const outRemovals = !inKeyframes ? findOutlineRemovals(cssDeclBody) : [];
    if (outRemovals.length > 0) {
      const outMatch = outRemovals[outRemovals.length - 1];
      const borderSupp = isSelectorSafeForOutlineNone.getBorderSuppression ? isSelectorSafeForOutlineNone.getBorderSuppression(effSelector, blk) : {};
      const hasReplacement =
        hasVisibleFocusIndicator(focusBody, effSelector, borderSupp) ||
        (typeof checkOpts?.pseudoFocusIndicator === "function" && checkOpts.pseudoFocusIndicator(effSelector, blk));
      if (!hasReplacement && !isSelectorSafeForOutlineNone(effSelector, blk)) {
        findings.push({
          file: filePath,
          line: offsetToLine(cleanComments, baseOff + outMatch.index),
          ruleId: "dsaf/no-outline-none-naked",
          tier: "floor",
          severity: "error",
          message: `Focus \`${outMatch.matchText}\` on \`${effSelector || "(rule)"}\` without visible focus ring/border replacement.`,
        });
      }
    }

    // 6. Floor: hidden reveal containers at rest without `.js` gate or `@starting-style`
    if (effSelector) {
      const selectorBranches = splitTopLevelCommas(effSelector);
      const hasUncoveredReveal = selectorBranches.some((b) => {
        const cleanB = stripNotPseudo(b);
        return (
          /(?:\.reveal(?![a-z0-9_-])|\[data-reveal(?:[\]=~|^$*\s]))/i.test(cleanB) &&
          !/\.js(?![a-z0-9_-])/i.test(cleanB)
        );
      });
      if (hasUncoveredReveal && !blk?.inStartingStyle && !inKeyframes) {
        let winOp = null;
        for (const m of cssDeclBody.matchAll(/(?<![a-zA-Z0-9_$@-])opacity\s*:\s*((?:[^#;{}]|#\{[^{}]*\}|#(?!\{))+)/gi)) {
          const valRaw = m[1].trim();
          const isImp = /!\s*important\b/i.test(valRaw);
          const coreVal = valRaw.replace(/!\s*important\b/gi, "").trim();
          const isZero = /^(?:0(?:\.0+)?|\.0+)%?$/i.test(coreVal);
          if (!winOp || isImp || !winOp.isImp) {
            winOp = { isZero, isImp, index: m.index };
          }
        }
        if (winOp && winOp.isZero) {
          findings.push({
            file: filePath,
            line: offsetToLine(cleanComments, baseOff + winOp.index),
            ruleId: "dsaf/no-hidden-at-rest",
            tier: "floor",
            severity: "error",
            message: `Selector \`${effSelector}\` sets \`opacity: 0\` at rest without a \`.js\` scope or \`@starting-style\`.`,
          });
        }
      }
    }
  };
  return checkCssDeclsFloor;
}

// scanUiContent: the static file scan, written as an orchestrator over phase functions.
//
// Preamble (in this function): dialect hand-off, tier/profile resolution, comment stripping, the findings sink,
// per-file helpers (createJsExprScanHelpers, createCssDeclsFloorChecker), <style> extraction and masking
// (nonStyleClean), markup contexts, Tailwind class spans and the design-system signals (semantic/motion tokens, RTL).
// Everything a phase needs is then collected on one per-file context object, `ctx`.
//
// Phases, in order (the order is part of the behaviour: findings order and the dedupe sets depend on it):
//   Floor   scanCssSlicesFloor        rule blocks of the stylesheet slices
//           scanTailwindFloor         Tailwind class spans (markup files); returns helpers stored on ctx
//           scanSvelteClassFloor      Svelte class:* directives
//           scanStyleSurfacesFloor    CSS-in-JS, style="", style={{}}, :style, style:* (may update ctx.nonStyleClean);
//                                     helper factories create* and drivers over its own styleScan state object
//           scanVideoAutoplayFloor    <video autoplay> without muted
//   Reflex  scanReflexChecks          token drift on the masked surface and the markup reflex checks
//   Both    checkCssBlocksWave1       wave-1 checks on CSS rule blocks
//   Reflex  scanCssMotionAndPartReflex  raw motion timing, ::part() overrides
//   Both    scanMarkupWave1AndA11y    wave-1 markup attribute checks and the static a11y scan (sets ctx.followedImports)
//   Reflex  scanJsObjectDeclarationsReflex  rule-api declaration visitors over JS/TS style objects
//   Epilogue finalizeScanResult      Lit template projections, dsaf-ignore waivers, profile/config, tier filter, result
//
// ctx contract: phases read their inputs by destructuring ctx at the top and push findings into ctx.findings.
// ctx is read-mostly; the only properties a phase may replace are nonStyleClean (scanStyleSurfacesFloor),
// followedImports (scanMarkupWave1AndA11y) and the helpers scanTailwindFloor returns (isRealOpenTagAttrPos,
// scanTwFloorSpan, extractedAttrs). A phase that changes shared state writes it back to ctx explicitly.
// A new inline check goes into the phase that already scans the same surface and tier; see docs/writing-a-rule.md.
export function scanUiContent(raw, filePath, options = {}) {
  const dialectExt = extname(String(filePath || "")).toLowerCase();
  if (DIALECT_SCAN_EXT.has(dialectExt)) return scanDialectContent(raw, filePath, options, dialectExt);
  const tier = String(options.tier || "floor").toLowerCase();
  const effectiveProfile = options.profile || options.config?.profile || options.defaultProfile || "strict";
  const reqRuleSet = options.ruleSet !== undefined && options.ruleSet !== null ? parseRuleSet(options.ruleSet) : null;
  const effectiveRuleSet = reqRuleSet || parseRuleSet(options.config?.ruleSet) || null;
  const hasRuleOverrides = Boolean(options.config?.rules && Object.keys(options.config.rules).length > 0);
  const hasPolicyTransform = hasRuleOverrides || effectiveProfile !== "strict" || Boolean(effectiveRuleSet);
  const scanAllForUnused =
    Boolean(options.reportUnusedIgnores) && !options.litProjection && tier !== "all" && String(raw || "").includes("dsaf-ignore");
  const expandTier = scanAllForUnused || (tier !== "all" && hasPolicyTransform);
  const includeFloor = tier !== "reflex" || expandTier;
  const includeReflex = tier === "all" || tier === "reflex" || expandTier;
  const ext = extname(filePath).toLowerCase();
  if (!UI_EXTS.has(ext)) {
    return { file: filePath, active: [], waived: [], unusedIgnores: [], counts: { floor: 0, reflex: 0, finish: 0, waived: 0, unusedIgnores: 0 } };
  }

  const isStyle = ext === ".css" || ext === ".scss";
  const sfcCommentOpts = isStyle
    ? { allowJsx: false, isCssOnly: true, filePath }
    : ext === ".html" || ext === ".htm"
    ? { filePath, isMarkupSfc: true, braceExprs: false }
    : ext === ".vue"
    ? { filePath, isMarkupSfc: true, braceExprs: false, mustacheExprs: true }
    : ext === ".svelte" || ext === ".astro"
    ? { filePath, isMarkupSfc: true, braceExprs: true }
    : { filePath };
  const cleanComments = stripCommentsPreservingLines(raw, sfcCommentOpts);
  const findings = columnTracked([]);
  const unknownByRule = {};
  let followedImports = false;
  colRawLen = raw.length;
  colLastLine = 0;
  const allowJsxForFile =
    !isStyle &&
    !/\.m?ts$/i.test(filePath) &&
    (!sfcCommentOpts.isMarkupSfc || /<script\b[^>]*\blang\s*=\s*["'](?:jsx|tsx)["']/i.test(raw));
  const {
    findBal,
    skipTsGen,
    stripOuterBalancedParens,
    stripTrailingTsCastEnd,
    splitTopLevelLogical,
    findTopLevelBoolEq,
    hasTopLevelBinaryOp,
    trimAttrExprSpan,
    skipNestedFnOrObjAt,
    extractJsBlockReturnSpans,
    collectTopLevelAttrCssStringSpans,
  } = createJsExprScanHelpers(allowJsxForFile);

  // Extract CSS sources: either whole CSS/SCSS file, or `<style>...</style>` blocks inside HTML/Vue/Svelte/Astro
  const markupOpts = isStyle
    ? null
    : {
        filePath,
        isMarkupSfc: /\.(?:html?|vue|svelte|astro)$/i.test(filePath),
        braceExprs: !/\.(?:html?|vue)$/i.test(filePath),
        mustacheExprs: /\.vue$/i.test(filePath),
        isAstro: /\.astro$/i.test(filePath),
      };
  const fullMarkupCtx = !isStyle ? scanMarkupContexts(cleanComments, markupOpts) : null;
  const cssSlices = [];
  const styleRanges = [];
  if (isStyle) {
    cssSlices.push({ text: cleanComments, baseOffset: 0, isScoped: false });
  } else {
    for (const blk of extractRealStyleBlocks(cleanComments, fullMarkupCtx, markupOpts)) {
      cssSlices.push({
        text: cleanStyleBlockTextPreservingLines(blk.text, blk.isJsxStyle),
        baseOffset: blk.bodyStart,
        isScoped: Boolean(blk.isScoped),
        isBlockIsolatedScope: Boolean(blk.isBlockIsolatedScope),
      });
      styleRanges.push([blk.openStart, blk.closeEnd]);
    }
  }
  let nonStyleClean = cleanComments;
  if (!isStyle && styleRanges.length > 0) {
    const nChars = cleanComments.split("");
    for (const [rs, re] of styleRanges) maskRangePreservingLines(nChars, rs, re);
    nonStyleClean = nChars.join("");
  }

  const checkCssDeclsFloor = createCssDeclsFloorChecker({ cleanComments, filePath, findings });

  const parsedSlices = cssSlices.map((slice) => ({
    slice,
    cssBlocks: extractCssRuleBlocks(slice.text).map((b) => ({
      ...b,
      docBodyStart: slice.baseOffset + b.bodyStart,
      isScoped: Boolean(slice.isScoped),
    })),
  }));
  const allUnscopedDocBlocks = parsedSlices.filter((p) => !p.slice.isScoped && !p.slice.isBlockIsolatedScope).flatMap((p) => p.cssBlocks);
  const allScopedDocBlocks = parsedSlices.filter((p) => p.slice.isScoped && !p.slice.isBlockIsolatedScope).flatMap((p) => p.cssBlocks);
  const externalBlocks = Array.isArray(options.externalCssBlocks) ? options.externalCssBlocks : [];
  const markupCtx = !isStyle ? (styleRanges.length > 0 ? scanMarkupContexts(nonStyleClean, markupOpts) : fullMarkupCtx) : null;
  const tailwindSpans = !isStyle ? extractTailwindClassSpans(nonStyleClean, { ...markupOpts, markupCtx, includeAllCvaArgs: true }) : [];
  const repoCtx = options.repoContext || null;
  const rtlEnabled = Boolean(options.rtl) || Boolean(repoCtx?.rtlFromRepo) || FILE_RTL_SIGNAL_RE.test(cleanComments);
  const hasExplicitDsCss =
    (typeof options.dsCss === "string" && options.dsCss.trim().length > 0) ||
    (Array.isArray(options.dsCss) && options.dsCss.length > 0);
  const hasSemanticTokens =
    Boolean(options.hasSemanticTokens) ||
    Boolean(repoCtx?.hasSemanticTokensFromRepo) ||
    // In an HTML document, theme selectors can only live in `<style>` blocks: do not re-lex the whole page as CSS (C2).
    hasCssSemanticTokensText(/\.html?$/i.test(filePath) ? cssSlices.map((c) => c.text).join("\n") : cleanComments) ||
    (options.dsCss !== false &&
      (hasExplicitDsCss || Boolean(options.fileDir)) &&
      hasExternalSemanticCssFromPaths(
        options.fileDir || ".",
        options.dsCss ?? [],
        options.dsCssBaseDirs || (options.dsCssBaseDir ? [options.dsCssBaseDir] : []),
        options.extSemCache
      )) ||
    externalBlocks.some((b) => hasCssSemanticTokensText(b?.rawSelector ? `${b.rawSelector} { ${b.body || ""} }` : b?.body || ""));
  const hasMotionTokens =
    Boolean(options.hasMotionTokens) ||
    Boolean(repoCtx?.hasMotionTokensFromRepo) ||
    hasCssMotionTokensText(cleanComments) ||
    externalBlocks.some((b) => hasCssMotionTokensText(b?.rawSelector ? `${b.rawSelector} { ${b.body || ""} }` : b?.body || ""));
  const componentSources = options.componentSources || repoCtx?.componentSources || [];
  const seenPhysOffsets = new Set();
  const seenCursorOffsets = new Set();
  const seenFocusOffsets = new Set();

  // Per-file scan context handed to every phase function below (see the comment above scanUiContent).
  const ctx = {
    raw,
    filePath,
    options,
    tier,
    effectiveProfile,
    effectiveRuleSet,
    hasPolicyTransform,
    expandTier,
    includeFloor,
    includeReflex,
    ext,
    isStyle,
    sfcCommentOpts,
    cleanComments,
    findings,
    unknownByRule,
    followedImports,
    allowJsxForFile,
    findBal,
    skipTsGen,
    stripOuterBalancedParens,
    stripTrailingTsCastEnd,
    splitTopLevelLogical,
    findTopLevelBoolEq,
    hasTopLevelBinaryOp,
    checkCssDeclsFloor,
    trimAttrExprSpan,
    skipNestedFnOrObjAt,
    extractJsBlockReturnSpans,
    collectTopLevelAttrCssStringSpans,
    markupOpts,
    fullMarkupCtx,
    nonStyleClean,
    parsedSlices,
    allUnscopedDocBlocks,
    allScopedDocBlocks,
    externalBlocks,
    markupCtx,
    tailwindSpans,
    rtlEnabled,
    hasSemanticTokens,
    hasMotionTokens,
    componentSources,
    seenPhysOffsets,
    seenCursorOffsets,
    seenFocusOffsets,
  };

  if (includeFloor) {
    scanCssSlicesFloor(ctx);

    // Non-CSS markup / JSX checks (with <style> blocks masked to prevent duplicate findings on @apply)
    if (!isStyle) {
      Object.assign(ctx, scanTailwindFloor(ctx));
      if (ext === ".svelte") scanSvelteClassFloor(ctx);
      // 5b. CSS-in-JS templates, HTML style="...", JSX/Vue style={{...}} / :style, and Svelte style:* Floor checks
      scanStyleSurfacesFloor(ctx); // may update ctx.nonStyleClean; later phases read it from ctx
      // 5. Floor: <video autoplay> without muted
      scanVideoAutoplayFloor(ctx);
    }
  }

  // Reflex checks (when tier === "reflex" or "all")
  if (includeReflex) scanReflexChecks(ctx);

  checkCssBlocksWave1({
    parsedSlices,
    allUnscopedDocBlocks,
    allScopedDocBlocks,
    externalBlocks,
    cleanComments,
    filePath,
    findings,
    includeFloor,
    includeReflex,
    rtlEnabled,
    hasSemanticTokens,
    seenPhysOffsets,
    seenCursorOffsets,
    seenFocusOffsets,
  });
  scanCssMotionAndPartReflex(ctx);
  scanMarkupWave1AndA11y(ctx);
  scanJsObjectDeclarationsReflex(ctx);

  return finalizeScanResult(ctx);
}

// Floor phase: declaration checks for every rule block of the stylesheet slices (the whole CSS/SCSS file, or the
// <style> blocks of a markup file), with the focus-safety index that matches the slice scope.
function scanCssSlicesFloor(ctx) {
  const { allScopedDocBlocks, allUnscopedDocBlocks, checkCssDeclsFloor, externalBlocks, parsedSlices } = ctx;
  const unscopedChecker = createFocusSafetyChecker(allUnscopedDocBlocks, externalBlocks);
  const scopedChecker =
    allScopedDocBlocks.length > 0
      ? createFocusSafetyChecker([...allScopedDocBlocks, ...allUnscopedDocBlocks], externalBlocks)
      : unscopedChecker;
  for (const { slice, cssBlocks } of parsedSlices) {
    const isSelectorSafeForOutlineNone = slice.isBlockIsolatedScope
      ? createFocusSafetyChecker([...cssBlocks, ...allUnscopedDocBlocks], externalBlocks)
      : slice.isScoped
      ? scopedChecker
      : unscopedChecker;

    const pseudoFocusIndicator = createPseudoFocusIndicatorIndex(cssBlocks);
    for (const blk of cssBlocks) {
      const effSelector = blk.resolvedSelector || blk.selector;
      checkCssDeclsFloor(blk.body, slice.baseOffset + blk.bodyStart, effSelector, blk, isSelectorSafeForOutlineNone, { pseudoFocusIndicator });
    }
  }
}

// Floor phase (markup files only): Tailwind class spans (1b transition-all, 3b 100vw widths, 4b outline removal
// without a visible focus replacement). Returns the helpers the later markup phases reuse; the orchestrator stores
// them on ctx.
function scanTailwindFloor(ctx) {
  const { filePath, findings, markupCtx, nonStyleClean, tailwindSpans } = ctx;
  const inTagSpan = (idx, spans) => spans.some(([ss, se]) => idx >= ss && idx < se);
  const isRealOpenTagAttrPos = (idx) => ciIsRealOpenTagAttrPos(markupCtx, idx);
  const scanTwFloorSpanWithMap = (span) => {
    const masked = maskTailwindQuotedContentPreservingLines(span.content, "j", Boolean(span.isJsString), {
      preserveBracketQuotes: true,
    });
    return span.isJsString ? decodeJsTwEscapesWithMap(masked) : { text: masked, rawStarts: null, rawEnds: null };
  };
  const scanTwFloorSpan = (span) => scanTwFloorSpanWithMap(span).text;
  const mapRawTokOff = (decMap, tokIdx) =>
    decMap.rawStarts && tokIdx >= 0 && tokIdx < decMap.rawStarts.length ? decMap.rawStarts[tokIdx] : tokIdx;
  // 1b. Tailwind transition-all / transition-[all] / [transition:all]
  const twDecMaps = tailwindSpans.length > 0 ? tailwindSpans.map((sp) => scanTwFloorSpanWithMap(sp)) : [];
  const seenTransOffsets = new Set();
  for (let si = 0; si < tailwindSpans.length; si++) {
    const span = tailwindSpans[si];
    const decMap = twDecMaps[si];
    if (!/transition/i.test(decMap.text)) continue;
    for (const { tok, index: tokIdx } of scanTwTokensWithOffsets(decMap.text)) {
      const parts = splitTwTokenParts(tok);
      if (!parts.valid || !isTwTransitionAllCore(parts.core)) continue;
      const absOff = span.contentStart + mapRawTokOff(decMap, tokIdx);
      if (seenTransOffsets.has(absOff)) continue;
      seenTransOffsets.add(absOff);
      findings.push({
        file: filePath,
        line: offsetToLine(nonStyleClean, absOff),
        ruleId: "dsaf/no-transition-all",
        tier: "floor",
        severity: "error",
        message: "Disallowed Tailwind utility `transition-all`; use `transition-colors` or `transition-transform`.",
      });
    }
  }
  // 3b. Tailwind w-[100vw] / math 100vw / [inline-size:100vw]
  const seenVwOffsets = new Set();
  for (let si = 0; si < tailwindSpans.length; si++) {
    const span = tailwindSpans[si];
    const decMap = twDecMaps[si];
    if (!/vw|screen/i.test(decMap.text)) continue;
    for (const { tok, index: tokIdx } of scanTwTokensWithOffsets(decMap.text)) {
      const parts = splitTwTokenParts(tok);
      if (!parts.valid || !isTw100vwCore(parts.core)) continue;
      const absOff = span.contentStart + mapRawTokOff(decMap, tokIdx);
      if (seenVwOffsets.has(absOff)) continue;
      seenVwOffsets.add(absOff);
      findings.push({
        file: filePath,
        line: offsetToLine(nonStyleClean, absOff),
        ruleId: "dsaf/no-100vw",
        tier: "floor",
        severity: "error",
        message: "Disallowed Tailwind `100vw` width utility; use `w-full`.",
      });
    }
  }
  // 4b. Tailwind outline-none / outline-0 / outline-hidden / [outline:none] without visible replacement
  const extractedAttrs = tailwindSpans;
  // A string of the same class expression that is only added while focused (`focus && "ring-2 ..."`, the focus
  // state of a Headless UI render prop) and draws a ring or outline, directly or through a focus utility that the
  // analysed stylesheets define with one, is the replacement indicator.
  const focusUtilityRingCache = new Map();
  const isFocusUtilityWithRing = (name) => {
    if (!/focus/i.test(name)) return false;
    if (focusUtilityRingCache.has(name)) return focusUtilityRingCache.get(name);
    const blocks = [...ctx.parsedSlices.flatMap((p) => p.cssBlocks), ...ctx.externalBlocks];
    const found = blocks.some((b) => {
      const sel = String(b?.resolvedSelector || b?.selector || "").trim();
      if (sel !== `@utility ${name}` && sel !== `.${name}`) return false;
      return isTwFocusUtilityDefinitionWithRing(`@utility ${name}`, b, extractAtApplyStatements(String(b.body || "")).map((st) => st.body));
    });
    focusUtilityRingCache.set(name, found);
    return found;
  };
  const FOCUS_COND_BEFORE_STRING_RE = /(?<![!\w$.])[A-Za-z_$][\w$]*(?:\.[\w$]+)*\s*(?:&&|\?)\s*["'`]$/;
  const twVisibleRingCoreRe = new RegExp(`^(?:${TW_RING_VIS_BODY}|${TW_OUTLINE_VIS_BODY})$`, "i");
  const hasFocusConditionalRingSibling = (attr, uncovered) => {
    if (attr.exprGroup === undefined || !Array.isArray(uncovered) || uncovered.length === 0) return false;
    if (uncovered.some((u) => u.relScope !== null || (u.targetPrefixes && u.targetPrefixes.size > 0))) return false;
    return extractedAttrs.some((other) => {
      if (other === attr || other.exprGroup !== attr.exprGroup || other.unconditional) return false;
      const before = nonStyleClean.slice(Math.max(0, other.contentStart - 80), other.contentStart);
      const condM = FOCUS_COND_BEFORE_STRING_RE.exec(before);
      if (!condM || !/focus/i.test(condM[0].replace(/\s*(?:&&|\?)\s*["'`]$/, "").split(".").pop())) return false;
      return scanTwTokensWithOffsets(scanTwFloorSpan(other)).some(({ tok }) => {
        const parts = splitTwTokenParts(tok);
        if (!parts.valid || isInvisibleTwFocusUtility(tok)) return false;
        return twVisibleRingCoreRe.test(parts.core) || isFocusUtilityWithRing(parts.core);
      });
    });
  };
  for (let si = 0; si < extractedAttrs.length; si++) {
    const attr = extractedAttrs[si];
    const decMap = twDecMaps[si];
    const maskedContent = decMap.text;
    if (!/outline/i.test(maskedContent)) continue;
    const maskedSiblings = maskTailwindQuotedContentPreservingLines(attr.siblingClasses || "", "j", false, {
      preserveBracketQuotes: true,
    });
    const maskedAltGroups = Array.isArray(attr.siblingAltGroups)
      ? attr.siblingAltGroups.map((grp) =>
          grp.map((br) =>
            maskTailwindQuotedContentPreservingLines(br || "", "j", false, { preserveBracketQuotes: true })
          )
        )
      : undefined;
    const twOut = analyzeTailwindOutline(maskedContent, maskedSiblings, "", { siblingAltGroups: maskedAltGroups });
    if (twOut.hasRemoval && twOut.naked && !hasFocusConditionalRingSibling(attr, twOut.uncovered)) {
      findings.push({
        file: filePath,
        line: offsetToLine(nonStyleClean, attr.contentStart + mapRawTokOff(decMap, twOut.firstRemoval.tokIdx)),
        ruleId: "dsaf/no-outline-none-naked",
        tier: "floor",
        severity: "error",
        message: "Tailwind `outline-none`/`outline-0` without paired `focus-visible:ring-*` or focus `outline-*`.",
      });
    }
  }
  return { isRealOpenTagAttrPos, scanTwFloorSpan, extractedAttrs };
}

// Floor phase (Svelte files only): class:* directives combined with the static class list of the same tag
// (outline removal without a focus replacement and related Tailwind floor checks).
function scanSvelteClassFloor(ctx) {
  const { extractedAttrs, filePath, findings, markupCtx, nonStyleClean, scanTwFloorSpan } = ctx;
  const svelteClassDirsByTag = new Map();
  for (const dir of extractSvelteClassDirectives(nonStyleClean, markupCtx)) {
    if (isStaticallyFalsySvelteExpr(dir.rhs)) continue;
    let arr = svelteClassDirsByTag.get(dir.tag);
    if (!arr) {
      arr = [];
      svelteClassDirsByTag.set(dir.tag, arr);
    }
    arr.push({ cls: dir.cls, rhs: dir.rhs, index: dir.index });
  }
  for (const [enc, dirs] of svelteClassDirsByTag.entries()) {
    for (const dir of dirs) {
      if (isTwOutlineRemoval(dir.cls)) {
        const sibAttrClasses = extractedAttrs
          .filter((a) => a.unconditional !== false && a.contentStart > enc.start && a.contentStart < enc.end)
          .map((a) => scanTwFloorSpan(a));
        const sibDirectiveClasses = dirs
          .filter(
            (other) =>
              other !== dir &&
              (other.rhs === "" || other.rhs === "true" || (dir.rhs !== "" && other.rhs === dir.rhs))
          )
          .map((other) => other.cls);
        const sibClasses = [...sibAttrClasses, ...sibDirectiveClasses].filter(Boolean).join(" ");
        const seenAltGrps = new Set();
        const rawAltGrps = [];
        for (const a of extractedAttrs) {
          if (a.contentStart > enc.start && a.contentStart < enc.end && Array.isArray(a.attrAltGroups)) {
            for (const grp of a.attrAltGroups) {
              if (!Array.isArray(grp) || grp.length < 2 || seenAltGrps.has(grp)) continue;
              seenAltGrps.add(grp);
              rawAltGrps.push(
                grp.map((br) =>
                  maskTailwindQuotedContentPreservingLines(br || "", "j", false, { preserveBracketQuotes: true })
                )
              );
            }
          }
        }
        const twOut = analyzeTailwindOutline(dir.cls, sibClasses, "", {
          siblingAltGroups: rawAltGrps.length > 0 ? rawAltGrps : undefined,
        });
        if (twOut.hasRemoval && twOut.naked) {
          findings.push({
            file: filePath,
            line: offsetToLine(nonStyleClean, dir.index),
            ruleId: "dsaf/no-outline-none-naked",
            tier: "floor",
            severity: "error",
            message: "Svelte `class:outline-none`/`outline-0` without paired `focus-visible:ring-*` or focus `outline-*`.",
          });
        }
      } else {
        const dirParts = splitTwTokenParts(String(dir.cls || "").trim());
        if (dirParts.valid && isTwTransitionAllCore(dirParts.core)) {
          findings.push({
            file: filePath,
            line: offsetToLine(nonStyleClean, dir.index),
            ruleId: "dsaf/no-transition-all",
            tier: "floor",
            severity: "error",
            message: "Disallowed Svelte `class:transition-all`; transition explicit composited properties instead.",
          });
        } else if (dirParts.valid && isTw100vwCore(dirParts.core)) {
          findings.push({
            file: filePath,
            line: offsetToLine(nonStyleClean, dir.index),
            ruleId: "dsaf/no-100vw",
            tier: "floor",
            severity: "error",
            message: "Disallowed Svelte `class:w-[100vw]`; use `w-full`.",
          });
        }
      }
    }
  }
}

// Floor phase 5b (markup files only): CSS-in-JS templates and object styles (styled/css/keyframes calls, sx/css props),
// HTML style="...", JSX/Vue style={{...}} / :style, and Svelte style:* checks. The helpers live in the create* factories
// below, which take the per-file styleScan state object and return their functions; later factories and the drivers
// read earlier ones from styleScan, and the few forward references (the call index, scanCssInJsCallArgs) are read as
// styleScan.x at call time. The order of the drivers is the order of the original checks. The Vue :style driver may
// replace styleScan.nonStyleClean; the final text is written back to ctx for the later phases.
function scanStyleSurfacesFloor(ctx) {
  const { allowJsxForFile, checkCssDeclsFloor, cleanComments, collectTopLevelAttrCssStringSpans, extractJsBlockReturnSpans, filePath, findBal, findTopLevelBoolEq, findings, hasTopLevelBinaryOp, isRealOpenTagAttrPos, markupCtx, markupOpts, options, skipNestedFnOrObjAt, skipTsGen, splitTopLevelLogical, stripOuterBalancedParens, stripTrailingTsCastEnd, trimAttrExprSpan } = ctx;
  // Per-file state shared by the helper groups and drivers of this phase. nonStyleClean is read through the object
  // at call time because the Vue :style driver can replace it; the other properties never change.
  const styleScan = {
    allowJsxForFile,
    checkCssDeclsFloor,
    cleanComments,
    collectTopLevelAttrCssStringSpans,
    extractJsBlockReturnSpans,
    filePath,
    findBal,
    findTopLevelBoolEq,
    findings,
    hasTopLevelBinaryOp,
    isRealOpenTagAttrPos,
    markupCtx,
    markupOpts,
    options,
    skipNestedFnOrObjAt,
    skipTsGen,
    splitTopLevelLogical,
    stripOuterBalancedParens,
    stripTrailingTsCastEnd,
    trimAttrExprSpan,
    nonStyleClean: ctx.nonStyleClean,
  };
  Object.assign(styleScan, createStyleValueExtractors(styleScan));
  Object.assign(styleScan, createJsStyleObjectParsers(styleScan));
  Object.assign(styleScan, createCssInJsObjectScanners(styleScan));
  Object.assign(styleScan, createCssTemplateScanner(styleScan));
  Object.assign(styleScan, createCssInJsCallScanner(styleScan));
  Object.assign(styleScan, createStyledCallIndex(styleScan));
  scanStyledCallsFloor(styleScan);
  Object.assign(styleScan, createInlineStyleAttrContext(styleScan));
  scanInlineStyleAttrsFloor(styleScan);
  scanJsxStyleObjectsFloor(styleScan);
  scanVueAndSvelteStyleBindingsFloor(styleScan);
  ctx.nonStyleClean = styleScan.nonStyleClean;
}

// Floor phase 5 (markup files only): <video autoplay> without muted.
// Floor phase 5b helpers: JS style property checks and the value extractor for style expressions (ternaries,
// logical operators, template literals, focus-conditioned outline values).
function createStyleValueExtractors(styleScan) {
  const { cleanComments, filePath, findTopLevelBoolEq, findings, hasTopLevelBinaryOp, splitTopLevelLogical, stripOuterBalancedParens, stripTrailingTsCastEnd } = styleScan;
  const VW_WIDTH_KEYS = new Set([
    "width",
    "minwidth",
    "maxwidth",
    "min-width",
    "max-width",
    "inlinesize",
    "mininlinesize",
    "maxinlinesize",
    "inline-size",
    "min-inline-size",
    "max-inline-size",
  ]);
  const checkJsPropFloor = (propKey, rawVal, valOffset) => {
    const lowerKey = String(propKey || "").toLowerCase();
    if (lowerKey === "transition" || lowerKey === "transitionproperty" || lowerKey === "transition-property") {
      const stripped = stripCssParens(rawVal);
      if (cssTransitionTargetsAll(rawVal, lowerKey === "transition")) {
        findings.push({
          file: filePath,
          line: offsetToLine(cleanComments, valOffset),
          ruleId: "dsaf/no-transition-all",
          tier: "floor",
          severity: "error",
          message: `Disallowed inline style \`transition: ${rawVal.trim()}\`; transition explicit composited properties instead.`,
        });
      }
      const lHit = /(?<![a-zA-Z0-9_$-])(width|height|top|left)(?![a-zA-Z0-9_-])/i.exec(stripped);
      if (lHit) {
        findings.push({
          file: filePath,
          line: offsetToLine(cleanComments, valOffset),
          ruleId: "dsaf/no-layout-transition",
          tier: "floor",
          severity: "error",
          message: `Disallowed layout transition on \`${lHit[1]}\`; animate \`transform\` or \`opacity\`.`,
        });
      }
    } else if (VW_WIDTH_KEYS.has(lowerKey)) {
      if (cssValueHas100vw(rawVal)) {
        findings.push({
          file: filePath,
          line: offsetToLine(cleanComments, valOffset),
          ruleId: "dsaf/no-100vw",
          tier: "floor",
          severity: "error",
          message: "Disallowed `100vw` width; use `100%` with `overflow-x: clip` to prevent scrollbar overflow.",
        });
      }
    } else {
      const cssProp = normalizeOutlineCssProp(lowerKey);
      if (cssProp) {
        const info = classifyOutlineDecl(cssProp, rawVal);
        if (info.state === "invisible") {
          findings.push({
            file: filePath,
            line: offsetToLine(cleanComments, valOffset),
            ruleId: "dsaf/no-outline-none-naked",
            tier: "floor",
            severity: "error",
            message: `Bare \`${cssProp}: ${rawVal.trim()}\` in inline style without visible \`:focus-visible\` replacement.`,
          });
        }
      }
    }
  };
  const FOCUS_COND_RE = /(?:focus|keyboard|showring|ringvisible)/i;
  const classifyFocusCondition = (rawExpr, depth = 0) => {
    if (depth > 16) return "none";
    let cur = String(rawExpr || "").trim();
    while (cur.length > 0) {
      const cutEnd = stripTrailingTsCastEnd(cur, 0, cur.length);
      const next = stripOuterBalancedParens(cur.slice(0, cutEnd));
      if (next === cur) break;
      cur = next;
    }
    if (!cur) return "none";
    const orParts = splitTopLevelLogical(cur, "||");
    if (orParts.length > 1) {
      const kinds = orParts.map((part) => classifyFocusCondition(part, depth + 1));
      if (kinds.includes("positive") && !kinds.includes("negative")) return "positive";
      if (kinds.every((k) => k === "negative")) return "negative";
      return "none";
    }
    const andParts = splitTopLevelLogical(cur, "&&");
    if (andParts.length > 1) {
      const kinds = andParts.map((part) => classifyFocusCondition(part, depth + 1));
      if (kinds.includes("positive") && !kinds.includes("negative")) return "positive";
      if (kinds.includes("negative") && !kinds.includes("positive")) return "negative";
      return "none";
    }
    const eqInfo = findTopLevelBoolEq(cur);
    if (eqInfo) {
      const innerKind = classifyFocusCondition(eqInfo.side, depth + 1);
      if (innerKind === "none") return "none";
      return eqInfo.neg ? (innerKind === "positive" ? "negative" : "positive") : innerKind;
    }
    if (cur.startsWith("!") && !cur.startsWith("!=") && !hasTopLevelBinaryOp(cur.slice(1))) {
      const innerKind = classifyFocusCondition(cur.slice(1), depth + 1);
      if (innerKind === "positive") return "negative";
      if (innerKind === "negative") return "positive";
      return "none";
    }
    return FOCUS_COND_RE.test(cur) ? "positive" : "none";
  };
  const extractJsStyleExprValues = (exprStr, exprOffset, outlineCssProp = null, opts = {}) => {
    const exprDepth = Number(opts._depth || 0);
    if (exprDepth > 48) {
      return { values: [], hasConditionalFalsy: false, hasNonFocusCondFalsy: false, condHasVisibleOutline: false };
    }
    const out = [];
    let condHasVisibleOutline = false;
    let hasConditionalFalsy = false;
    let hasNonFocusCondFalsy = false;
    const isOutlineProp = Boolean(outlineCssProp);
    const forCssBody = Boolean(opts.forCssBody);
    const rawNumeric = Boolean(opts.rawNumeric);
    const findBalLocal = (str, openIdx, openCh, closeCh, limit, nest = 0) => {
      if (nest > 64) return -1;
      let d = 1;
      let q = null;
      let lastSig = openCh;
      const parenStack = [];
      for (let k = openIdx + 1; k < limit; k++) {
        const c = str[k];
        if (q) {
          if (c === "\\" && k + 1 < limit) { k++; continue; }
          if (q === "`" && c === "$" && k + 1 < limit && str[k + 1] === "{") {
            const se = findBalLocal(str, k + 1, "{", "}", limit, nest + 1);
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
        const reEnd = skipJsRegexInExpr(str, k, lastSig, openIdx + 1);
        if (reEnd !== -1 && reEnd <= limit) {
          k = reEnd - 1;
          lastSig = "/";
          continue;
        }
        if (c === '"' || c === "'" || c === "`") q = c;
        else if (c === openCh) d++;
        else if (c === closeCh) { d--; if (d === 0) return k; }
        if (!q) {
          if (c === "(") {
            parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(str.slice(Math.max(openIdx + 1, k - 16), k)));
            lastSig = "(";
          } else if (c === ")") {
            lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
          } else if (!/\s/.test(c)) {
            lastSig = c;
          }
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
      for (let k = 0; k < exprStr.length; k++) {
        const c = exprStr[k];
        if (q) {
          if (c === "\\" && k + 1 < exprStr.length) { k += quotedEscLen(exprStr, k, exprStr.length) - 1; continue; }
          if (q === "`" && c === "$" && k + 1 < exprStr.length && exprStr[k + 1] === "{") {
            const se = findBalLocal(exprStr, k + 1, "{", "}", exprStr.length);
            if (se === -1) break;
            k = se;
            lastSig = "}";
            continue;
          }
          if (c === q || (q !== "`" && c === "\n")) { q = null; lastSig = c; }
          continue;
        }
        const reEnd = skipJsRegexInExpr(exprStr, k, lastSig, 0);
        if (reEnd !== -1 && reEnd <= exprStr.length) { k = reEnd - 1; lastSig = "/"; continue; }
        if (c === '"' || c === "'" || c === "`") q = c;
        else if (c === "(") {
          pStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(exprStr.slice(Math.max(0, k - 16), k)));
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
        while (l < r && /\s/.test(exprStr[l])) l++;
        while (r > l && /\s/.test(exprStr[r - 1])) r--;
        const nextR = stripTrailingTsCastEnd(exprStr, l, r);
        if (nextR !== r) {
          r = nextR;
          continue;
        }
        let peeled = false;
        while (l < r && exprStr[l] === "(" && exprStr[r - 1] === ")") {
          const closeAt = ensureLocalParens().get(l);
          if (closeAt !== r - 1) break;
          l++;
          r--;
          while (l < r && /\s/.test(exprStr[l])) l++;
          while (r > l && /\s/.test(exprStr[r - 1])) r--;
          peeled = true;
        }
        if (peeled) continue;
        break;
      }
      return [l, r];
    };
    const hasTopComp = (bs, be) => {
      let p = 0, b = 0, br = 0, q = null, lastSig = "";
      const parenStack = [];
      for (let k = bs; k < be; k++) {
        const c = exprStr[k];
        if (q) {
          if (c === "\\" && k + 1 < be) { k++; continue; }
          if (q === "`" && c === "$" && k + 1 < be && exprStr[k + 1] === "{") {
            const se = findBalLocal(exprStr, k + 1, "{", "}", be);
            if (se === -1) break;
            k = se;
            lastSig = "}";
            continue;
          }
          if (c === q || (q !== "`" && c === "\n")) { q = null; lastSig = c; }
          continue;
        }
        const reEnd = skipJsRegexInExpr(exprStr, k, lastSig, bs);
        if (reEnd !== -1 && reEnd <= be) { k = reEnd - 1; lastSig = "/"; continue; }
        if (c === '"' || c === "'" || c === "`") q = c;
        else if (c === "(") {
          parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(exprStr.slice(Math.max(bs, k - 16), k)));
          lastSig = "(";
          p++;
        } else if (c === ")") {
          lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
          p = Math.max(0, p - 1);
        } else if (c === "[") { b++; lastSig = c; }
        else if (c === "]") { b = Math.max(0, b - 1); lastSig = c; }
        else if (c === "{") { br++; lastSig = c; }
        else if (c === "}") { br = Math.max(0, br - 1); lastSig = c; }
        else if (p === 0 && b === 0 && br === 0) {
          if (c === "<") {
            const tsGenEnd = trySkipTsGenericCallArgsAt(exprStr, k, be, lastSig);
            if (tsGenEnd !== -1) {
              lastSig = ">";
              k = tsGenEnd - 1;
              continue;
            }
          }
          if ((c === "=" && exprStr[k + 1] === "=") || (c === "!" && exprStr[k + 1] === "=")) return true;
          if ((c === "<" || c === ">") && !(c === ">" && k > bs && exprStr[k - 1] === "=")) return true;
          if (c === "i" && /^instanceof\b/.test(exprStr.slice(k, Math.min(be, k + 12))) && (k === bs || !/[A-Za-z0-9_$]/.test(exprStr[k - 1]))) return true;
          if (!/\s/.test(c)) lastSig = c;
        } else if (!/\s/.test(c)) {
          lastSig = c;
        }
      }
      return false;
    };
    const hasTopAnd = (bs, be) => {
      let p = 0, b = 0, br = 0, q = null, lastSig = "";
      const parenStack = [];
      for (let k = bs; k < be; k++) {
        const c = exprStr[k];
        if (q) {
          if (c === "\\" && k + 1 < be) { k++; continue; }
          if (q === "`" && c === "$" && k + 1 < be && exprStr[k + 1] === "{") {
            const se = findBalLocal(exprStr, k + 1, "{", "}", be);
            if (se === -1) break;
            k = se;
            lastSig = "}";
            continue;
          }
          if (c === q || (q !== "`" && c === "\n")) { q = null; lastSig = c; }
          continue;
        }
        const reEnd = skipJsRegexInExpr(exprStr, k, lastSig, bs);
        if (reEnd !== -1 && reEnd <= be) { k = reEnd - 1; lastSig = "/"; continue; }
        if (c === '"' || c === "'" || c === "`") q = c;
        else if (c === "(") {
          parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(exprStr.slice(Math.max(bs, k - 16), k)));
          lastSig = "(";
          p++;
        } else if (c === ")") {
          lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
          p = Math.max(0, p - 1);
        } else if (c === "[") { b++; lastSig = c; }
        else if (c === "]") { b = Math.max(0, b - 1); lastSig = c; }
        else if (c === "{") { br++; lastSig = c; }
        else if (c === "}") { br = Math.max(0, br - 1); lastSig = c; }
        else if (p === 0 && b === 0 && br === 0 && c === "&" && exprStr[k + 1] === "&") return true;
        else if (!/\s/.test(c)) lastSig = c;
      }
      return false;
    };
    const mergeFocusBranch = (b1, b2) =>
      b1 === "unfocused" || b2 === "unfocused" ? "unfocused" : b1 === "focused" || b2 === "focused" ? "focused" : "none";
    const findTopTernarySpan = (lo, hi) => {
      let qIdx = -1;
      let colIdx = -1;
      let tDepth = 0;
      let p = 0, b = 0, br = 0, q = null, lastSig = "";
      const parenStack = [];
      for (let k = lo; k < hi; k++) {
        const c = exprStr[k];
        if (q) {
          if (c === "\\" && k + 1 < hi) { k++; continue; }
          if (q === "`" && c === "$" && k + 1 < hi && exprStr[k + 1] === "{") {
            const se = findBalLocal(exprStr, k + 1, "{", "}", hi);
            if (se === -1) break;
            k = se;
            lastSig = "}";
            continue;
          }
          if (c === q || (q !== "`" && c === "\n")) { q = null; lastSig = c; }
          continue;
        }
        const reEnd = skipJsRegexInExpr(exprStr, k, lastSig, lo);
        if (reEnd !== -1 && reEnd <= hi) { k = reEnd - 1; lastSig = "/"; continue; }
        if (c === '"' || c === "'" || c === "`") q = c;
        else if (c === "(") {
          parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(exprStr.slice(Math.max(lo, k - 16), k)));
          lastSig = "(";
          p++;
        } else if (c === ")") {
          lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
          p = Math.max(0, p - 1);
        } else if (c === "[") { b++; lastSig = c; }
        else if (c === "]") { b = Math.max(0, b - 1); lastSig = c; }
        else if (c === "{") { br++; lastSig = c; }
        else if (c === "}") { br = Math.max(0, br - 1); lastSig = c; }
        else if (p === 0 && b === 0 && br === 0) {
          if (c === "?" && exprStr[k + 1] !== "?" && exprStr[k + 1] !== ".") {
            if (qIdx === -1) qIdx = k;
            tDepth++;
            lastSig = c;
          } else if (c === ":" && tDepth > 0) {
            tDepth--;
            if (tDepth === 0) { colIdx = k; break; }
            lastSig = c;
          } else if (!/\s/.test(c)) {
            lastSig = c;
          }
        } else if (!/\s/.test(c)) {
          lastSig = c;
        }
      }
      return qIdx !== -1 && colIdx !== -1 ? [qIdx, colIdx] : null;
    };
    const visitExpr = (start, end, underCond, focusBranch = "none", depth = 0) => {
      if (depth > 48) return;
      const [l, r] = trimExpr(start, end);
      if (l >= r) return;
      const firstTern = findTopTernarySpan(l, r);
      if (firstTern) {
        const tArms = [];
        let curL = l;
        let curTern = firstTern;
        let curFocus = focusBranch;
        while (curTern) {
          const [qPos, colonPos] = curTern;
          const focusKind = classifyFocusCondition(exprStr.slice(curL, qPos));
          const isFocusTest = focusKind !== "none";
          const isNegatedFocus = focusKind === "negative";
          const trueBranch = isFocusTest ? (isNegatedFocus ? "unfocused" : "focused") : curFocus;
          const falseBranch = isFocusTest ? (isNegatedFocus ? "focused" : "unfocused") : curFocus;
          tArms.push({ s: qPos + 1, e: colonPos, focus: trueBranch });
          const [nextL, nextR] = trimExpr(colonPos + 1, r);
          curL = nextL;
          curFocus = falseBranch;
          if (nextL >= nextR) {
            curTern = null;
            break;
          }
          curTern = findTopTernarySpan(nextL, nextR);
          if (!curTern) {
            tArms.push({ s: nextL, e: nextR, focus: curFocus });
          }
        }
        const beforeLen = out.length;
        for (const arm of tArms) {
          visitExpr(arm.s, arm.e, true, arm.focus, depth + 1);
        }
        if (isOutlineProp && out.length > beforeLen) {
          for (let oi = beforeLen; oi < out.length; oi++) {
            if (out[oi].focusBranch === "focused" && classifyOutlineDecl(outlineCssProp, out[oi].val).state === "visible") {
              condHasVisibleOutline = true;
              break;
            }
          }
        }
        return;
      }
      const orOps = [];
      const andOps = [];
      {
        let p = 0, b = 0, br = 0, q = null, lastSig = "";
        const parenStack = [];
        for (let k = l; k < r; k++) {
          const c = exprStr[k];
          if (q) {
            if (c === "\\" && k + 1 < r) { k++; continue; }
            if (q === "`" && c === "$" && k + 1 < r && exprStr[k + 1] === "{") {
              const se = findBalLocal(exprStr, k + 1, "{", "}", r);
              if (se === -1) break;
              k = se;
              lastSig = "}";
              continue;
            }
            if (c === q || (q !== "`" && c === "\n")) { q = null; lastSig = c; }
            continue;
          }
          const reEnd = skipJsRegexInExpr(exprStr, k, lastSig, l);
          if (reEnd !== -1 && reEnd <= r) { k = reEnd - 1; lastSig = "/"; continue; }
          if (c === '"' || c === "'" || c === "`") q = c;
          else if (c === "(") {
            parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(exprStr.slice(Math.max(l, k - 16), k)));
            lastSig = "(";
            p++;
          } else if (c === ")") {
            lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
            p = Math.max(0, p - 1);
          } else if (c === "[") { b++; lastSig = c; }
          else if (c === "]") { b = Math.max(0, b - 1); lastSig = c; }
          else if (c === "{") { br++; lastSig = c; }
          else if (c === "}") { br = Math.max(0, br - 1); lastSig = c; }
          else if (p === 0 && b === 0 && br === 0) {
            if ((c === "|" && exprStr[k + 1] === "|") || (c === "?" && exprStr[k + 1] === "?")) {
              orOps.push([k, k + 2]);
              lastSig = c;
              k++;
            } else if (c === "&" && exprStr[k + 1] === "&") {
              andOps.push([k, k + 2]);
              lastSig = c;
              k++;
            } else if (!/\s/.test(c)) {
              lastSig = c;
            }
          } else if (!/\s/.test(c)) {
            lastSig = c;
          }
        }
      }
      if (orOps.length > 0) {
        let cur = l;
        for (const [os, oe] of orOps) {
          if (!hasTopComp(cur, os) || hasTopAnd(cur, os)) visitExpr(cur, os, true, focusBranch, depth + 1);
          cur = oe;
        }
        if (!hasTopComp(cur, r) || hasTopAnd(cur, r)) visitExpr(cur, r, true, focusBranch, depth + 1);
        return;
      }
      if (andOps.length > 0) {
        hasConditionalFalsy = true;
        if (!underCond && andOps.length === 1) {
          const andFocusKind = classifyFocusCondition(exprStr.slice(l, andOps[0][0]));
          if (andFocusKind === "positive") {
            visitExpr(andOps[0][1], r, true, "focused", depth + 1);
            return;
          }
          if (andFocusKind === "negative") {
            hasNonFocusCondFalsy = true;
            visitExpr(andOps[0][1], r, true, "unfocused", depth + 1);
            return;
          }
        }
        if (focusBranch !== "unfocused") hasNonFocusCondFalsy = true;
        visitExpr(andOps[andOps.length - 1][1], r, true, focusBranch, depth + 1);
        return;
      }
      const plusParts = [];
      {
        let p = 0, b = 0, br = 0, q = null, partStart = l, lastSig = "";
        const parenStack = [];
        for (let k = l; k < r; k++) {
          const c = exprStr[k];
          if (q) {
            if (c === "\\" && k + 1 < r) { k++; continue; }
            if (q === "`" && c === "$" && k + 1 < r && exprStr[k + 1] === "{") {
              const se = findBalLocal(exprStr, k + 1, "{", "}", r);
              if (se === -1) break;
              k = se;
              lastSig = "}";
              continue;
            }
            if (c === q || (q !== "`" && c === "\n")) { q = null; lastSig = c; }
            continue;
          }
          const reEnd = skipJsRegexInExpr(exprStr, k, lastSig, l);
          if (reEnd !== -1 && reEnd <= r) { k = reEnd - 1; lastSig = "/"; continue; }
          if (c === '"' || c === "'" || c === "`") q = c;
          else if (c === "(") {
            parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(exprStr.slice(Math.max(l, k - 16), k)));
            lastSig = "(";
            p++;
          } else if (c === ")") {
            lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
            p = Math.max(0, p - 1);
          } else if (c === "[") { b++; lastSig = c; }
          else if (c === "]") { b = Math.max(0, b - 1); lastSig = c; }
          else if (c === "{") { br++; lastSig = c; }
          else if (c === "}") { br = Math.max(0, br - 1); lastSig = c; }
          else if (p === 0 && b === 0 && br === 0 && c === "+" && exprStr[k + 1] !== "+" && exprStr[k - 1] !== "+") {
            plusParts.push([partStart, k]);
            partStart = k + 1;
            lastSig = c;
          } else if (!/\s/.test(c)) {
            lastSig = c;
          }
        }
        if (plusParts.length > 0) plusParts.push([partStart, r]);
      }
      if (plusParts.length > 1) {
        let combos = [{ val: "", offset: exprOffset + l, itemCond: underCond, focusBranch, hasLit: false }];
        for (const [ps, pe] of plusParts) {
          const sub = extractJsStyleExprValues(exprStr.slice(ps, pe), exprOffset + ps, null, {
            forCssBody: true,
            rawNumeric: true,
            _depth: exprDepth + 1,
          });
          const rawPart = exprStr.slice(ps, pe).trim();
          if (sub.values.length === 0) {
            if (sub.hasConditionalFalsy || /^(?:null|undefined|false)$/i.test(rawPart)) continue;
          }
          const alts = [];
          const seenV = new Set();
          if (sub.values.length > 0) {
            for (const sv of sub.values) {
              if (!seenV.has(sv.val)) {
                seenV.add(sv.val);
                alts.push({
                  text: sv.val,
                  offset: sv.offset,
                  underCond: Boolean(sv.underCond),
                  focusBranch: sv.focusBranch || "none",
                  hasLit: true,
                });
                if (alts.length >= 8) break;
              }
            }
          } else {
            alts.push({ text: "var(--_)", offset: exprOffset + ps, underCond: false, focusBranch: "none", hasLit: false });
          }
          const nextCombos = [];
          for (const cb of combos) {
            for (const alt of alts) {
              nextCombos.push({
                val: cb.val + alt.text,
                offset: alts.length > 1 || !cb.hasLit ? alt.offset : cb.offset,
                itemCond: cb.itemCond || alt.underCond,
                focusBranch: mergeFocusBranch(cb.focusBranch, alt.focusBranch),
                hasLit: cb.hasLit || alt.hasLit,
              });
              if (nextCombos.length >= 24) break;
            }
            if (nextCombos.length >= 24) break;
          }
          combos = nextCombos;
        }
        for (const cb of combos) {
          if (!cb.hasLit) continue;
          if (cb.itemCond && !cb.val.trim()) {
            hasConditionalFalsy = true;
            if (cb.focusBranch !== "unfocused") hasNonFocusCondFalsy = true;
          }
          if (isOutlineProp && cb.focusBranch === "focused" && classifyOutlineDecl(outlineCssProp, cb.val).state === "visible") {
            condHasVisibleOutline = true;
          }
          out.push({ val: cb.val, offset: cb.offset, underCond: cb.itemCond, focusBranch: cb.focusBranch });
        }
        return;
      }
      const firstC = exprStr[l];
      if (firstC === '"' || firstC === "'") {
        let k = l + 1;
        while (k < r) {
          if (exprStr[k] === "\\" && k + 1 < r) {
            k += exprStr[k + 1] === "\r" && k + 2 < r && exprStr[k + 2] === "\n" ? 3 : 2;
            continue;
          }
          if (exprStr[k] === firstC) break;
          k++;
        }
        if (k === r - 1) {
          const sVal = decodeJsLiteralEscapes(exprStr.slice(l + 1, k));
          if (underCond && !sVal.trim()) {
            hasConditionalFalsy = true;
            if (focusBranch !== "unfocused") hasNonFocusCondFalsy = true;
          }
          out.push({ val: sVal, offset: exprOffset + l + 1, underCond, focusBranch });
        }
        return;
      }
      if (firstC === "`") {
        let k = l + 1;
        let staticBuf = "";
        let closedOk = false;
        const pieces = [];
        while (k < r) {
          const c = exprStr[k];
          if (c === "\\" && k + 1 < r) {
            if (exprStr[k + 1] === "\r" && k + 2 < r && exprStr[k + 2] === "\n") {
              staticBuf += "\\\r\n";
              k += 3;
            } else {
              staticBuf += c + exprStr[k + 1];
              k += 2;
            }
            continue;
          }
          if (c === "$" && exprStr[k + 1] === "{") {
            const se = findBalLocal(exprStr, k + 1, "{", "}", r);
            if (se === -1) return;
            if (staticBuf) {
              pieces.push({ kind: "str", text: decodeJsLiteralEscapes(staticBuf) });
              staticBuf = "";
            }
            pieces.push({ kind: "slot", inner: exprStr.slice(k + 2, se), offset: exprOffset + k + 2 });
            k = se + 1;
            continue;
          }
          if (c === "`") {
            if (k === r - 1) closedOk = true;
            break;
          }
          staticBuf += c;
          k++;
        }
        if (!closedOk) return;
        if (staticBuf || pieces.length === 0) pieces.push({ kind: "str", text: decodeJsLiteralEscapes(staticBuf) });
        let combos = [{ val: "", offset: exprOffset + l + 1, itemCond: underCond, focusBranch }];
        for (const pc of pieces) {
          if (pc.kind === "str") {
            for (const cb of combos) cb.val += pc.text;
            continue;
          }
          const sub = extractJsStyleExprValues(pc.inner, pc.offset, null, {
            forCssBody: true,
            rawNumeric: true,
            _depth: exprDepth + 1,
          });
          let alts = [];
          if (sub.values.length > 0) {
            const seenV = new Set();
            for (const sv of sub.values) {
              if (!seenV.has(sv.val)) {
                seenV.add(sv.val);
                alts.push({
                  text: sv.val,
                  offset: sv.offset,
                  underCond: Boolean(sv.underCond),
                  focusBranch: sv.focusBranch || "none",
                });
                if (alts.length >= 8) break;
              }
            }
          } else {
            alts = [{ text: "var(--_)", offset: pc.offset, underCond: false, focusBranch: "none" }];
          }
          const nextCombos = [];
          for (const cb of combos) {
            for (const alt of alts) {
              nextCombos.push({
                val: cb.val + alt.text,
                offset: alts.length > 1 || cb.offset === exprOffset + l + 1 ? alt.offset : cb.offset,
                itemCond: cb.itemCond || alt.underCond,
                focusBranch: mergeFocusBranch(cb.focusBranch, alt.focusBranch),
              });
              if (nextCombos.length >= 24) break;
            }
            if (nextCombos.length >= 24) break;
          }
          combos = nextCombos;
        }
        for (const cb of combos) {
          if (cb.itemCond && !cb.val.trim()) {
            hasConditionalFalsy = true;
            if (cb.focusBranch !== "unfocused") hasNonFocusCondFalsy = true;
          }
          if (isOutlineProp && cb.focusBranch === "focused" && classifyOutlineDecl(outlineCssProp, cb.val).state === "visible") {
            condHasVisibleOutline = true;
          }
          out.push({ val: cb.val, offset: cb.offset, underCond: cb.itemCond, focusBranch: cb.focusBranch });
        }
        return;
      }
      const bare = exprStr.slice(l, r).trim();
      if (/^(?:0(?:\.0+)?|\.0+)$/.test(bare)) {
        out.push({ val: bare, offset: exprOffset + l, underCond, focusBranch });
      } else if (rawNumeric && /^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(bare)) {
        out.push({ val: bare, offset: exprOffset + l, underCond, focusBranch });
      } else if (!rawNumeric && (forCssBody || isOutlineProp) && /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(bare) && Number(bare) > 0) {
        const pxVal = `${bare}px`;
        if (isOutlineProp && underCond && focusBranch === "focused" && classifyOutlineDecl(outlineCssProp, pxVal).state === "visible") {
          condHasVisibleOutline = true;
        }
        out.push({ val: pxVal, offset: exprOffset + l, underCond, focusBranch });
      } else if (forCssBody && /^(?:null|undefined|false)$/i.test(bare)) {
        if (underCond) {
          hasConditionalFalsy = true;
          if (focusBranch !== "unfocused") hasNonFocusCondFalsy = true;
        }
      } else if (forCssBody && bare && !hasTopComp(l, r)) {
        out.push({ val: "var(--_)", offset: exprOffset + l, underCond, focusBranch });
      } else if (isOutlineProp && underCond && focusBranch === "focused" && /^[A-Za-z_$][\w$.]*$/.test(bare) && !/^(?:undefined|null|false|true|NaN)$/.test(bare)) {
        condHasVisibleOutline = true;
      }
    };
    visitExpr(0, exprStr.length, false, "none");
    return { values: out, condHasVisibleOutline, hasConditionalFalsy, hasNonFocusCondFalsy };
  };
  return { VW_WIDTH_KEYS, checkJsPropFloor, classifyFocusCondition, extractJsStyleExprValues };
}

// Floor phase 5b helpers: styled-interpolation unwrapping, JS style property checks with expression values, and the
// JS object-literal parsers for style objects (entries, spreads, focus-conditioned ternaries).
function createJsStyleObjectParsers(styleScan) {
  const { allowJsxForFile, checkJsPropFloor, classifyFocusCondition, extractJsStyleExprValues, findBal, skipNestedFnOrObjAt, stripTrailingTsCastEnd } = styleScan;
  const unwrapStyledInterpolationExpr = (exprRaw, baseOff, depth = 0) => {
    if (depth > 8) return [{ expr: exprRaw, offset: baseOff }];
    let l = 0;
    let r = exprRaw.length;
    while (true) {
      while (true) {
        while (l < r && /\s/.test(exprRaw[l])) l++;
        while (r > l && /\s/.test(exprRaw[r - 1])) r--;
        if (l < r && exprRaw[l] === "(" && exprRaw[r - 1] === ")" && findBal(exprRaw, l, "(", ")") === r - 1) {
          l++;
          r--;
          continue;
        }
        break;
      }
      const tsEnd = ciStripTrailingTsCastEnd(exprRaw, l, r);
      if (tsEnd !== r) {
        r = tsEnd;
        continue;
      }
      break;
    }
    if (l >= r) return [];
    const cur = exprRaw.slice(l, r);
    const curOff = baseOff + l;
    let bodyRel = -1;
    let pCur = 0;
    if (/^async\s+(?=[A-Za-z_$(])/.test(cur)) {
      const am = /^async\s+/.exec(cur);
      pCur = am[0].length;
    }
    if (cur[pCur] === "(") {
      const pEnd = findBal(cur, pCur, "(", ")");
      if (pEnd !== -1) {
        let afterP = pEnd + 1;
        while (afterP < cur.length && /\s/.test(cur[afterP])) afterP++;
        if (cur[afterP] === ":") {
          let k = afterP + 1;
          let pq = null, pd = 0, pb = 0, pbr = 0, pa = 0;
          while (k < cur.length) {
            const c = cur[k];
            if (pq) {
              if (c === "\\" && k + 1 < cur.length) { k += 2; continue; }
              if (c === pq || (pq !== "`" && c === "\n")) pq = null;
              k++;
              continue;
            }
            if (c === '"' || c === "'" || c === "`") pq = c;
            else if (c === "(") pd++;
            else if (c === ")") pd = Math.max(0, pd - 1);
            else if (c === "[") pb++;
            else if (c === "]") pb = Math.max(0, pb - 1);
            else if (c === "{") pbr++;
            else if (c === "}") pbr = Math.max(0, pbr - 1);
            else if (c === "<" && pd === 0 && pb === 0 && pbr === 0) pa++;
            else if (c === ">" && cur[k - 1] !== "=" && pd === 0 && pb === 0 && pbr === 0) {
              if (pa > 0) pa--;
              else break;
            } else if (c === "=" && cur[k + 1] === ">" && pd === 0 && pb === 0 && pbr === 0 && pa === 0) {
              bodyRel = k + 2;
              break;
            }
            k++;
          }
        } else if (cur[afterP] === "=" && cur[afterP + 1] === ">") {
          bodyRel = afterP + 2;
        }
      }
    } else {
      const idArrow = /^[A-Za-z_$][\w$]*\s*=>/.exec(cur.slice(pCur));
      if (idArrow) bodyRel = pCur + idArrow[0].length;
    }
    if (bodyRel !== -1) {
      while (bodyRel < cur.length && /\s/.test(cur[bodyRel])) bodyRel++;
      if (cur[bodyRel] === "{") {
        const bEnd = findBal(cur, bodyRel, "{", "}");
        if (bEnd !== -1) {
          const outRets = [];
          let rq = null, rLast = "{", rp = 0, rb = 0, rbr = 0;
          const rPStack = [];
          for (let k = bodyRel + 1; k < bEnd; k++) {
            const c = cur[k];
            if (rq) {
              if (c === "\\" && k + 1 < bEnd) { k++; continue; }
              if (rq === "`" && c === "$" && cur[k + 1] === "{") {
                const se = findBal(cur, k + 1, "{", "}");
                if (se !== -1 && se < bEnd) { k = se; rLast = "}"; continue; }
              }
              if (c === rq || (rq !== "`" && c === "\n")) { rq = null; rLast = c; }
              continue;
            }
            const reE = skipJsRegexInExpr(cur, k, rLast, bodyRel + 1);
            if (reE !== -1 && reE <= bEnd) { k = reE - 1; rLast = "/"; continue; }
            if (c === '"' || c === "'" || c === "`") rq = c;
            else {
              const skipRes = skipNestedFnOrObjAt(cur, k, bEnd, rLast, bodyRel + 1);
              if (skipRes) {
                k = skipRes.nextK;
                rLast = skipRes.nextLastSig;
                continue;
              }
              if (c === "(") { rPStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?|switch|catch)\s*$/.test(cur.slice(Math.max(bodyRel + 1, k - 16), k))); rp++; rLast = "("; }
              else if (c === ")") { rp = Math.max(0, rp - 1); rLast = rPStack.pop() ? "control)" : ")"; }
              else if (c === "[") { rb++; rLast = "["; }
              else if (c === "]") { rb = Math.max(0, rb - 1); rLast = "]"; }
              else if (c === "{") { rbr++; rLast = "{"; }
              else if (c === "}") { rbr = Math.max(0, rbr - 1); rLast = "}"; }
              else if (rp === 0 && rb === 0 && c === "r" && cur.startsWith("return", k)) {
                const prevC = k > bodyRel + 1 ? cur[k - 1] : "";
                const nextC = cur[k + 6] || "";
                if (!/[A-Za-z0-9_$]/.test(prevC) && !/[A-Za-z0-9_$]/.test(nextC)) {
                  let rs = k + 6;
                  while (rs < bEnd && /\s/.test(cur[rs])) rs++;
                  let re = rs, ep = 0, eb = 0, ebr = 0, eq = null, eLast = "return";
                  const ePStack = [];
                  while (re < bEnd) {
                    const ec = cur[re];
                    if (eq) {
                      if (ec === "\\" && re + 1 < bEnd) { re += 2; continue; }
                      if (eq === "`" && ec === "$" && cur[re + 1] === "{") {
                        const se = findBal(cur, re + 1, "{", "}");
                        if (se !== -1 && se < bEnd) { re = se + 1; eLast = "}"; continue; }
                      }
                      if (ec === eq || (eq !== "`" && ec === "\n")) { eq = null; eLast = ec; }
                      re++;
                      continue;
                    }
                    const re2 = skipJsRegexInExpr(cur, re, eLast, rs);
                    if (re2 !== -1 && re2 <= bEnd) { re = re2; eLast = "/"; continue; }
                    if (ec === '"' || ec === "'" || ec === "`") eq = ec;
                    else if (ec === "(") { ePStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?|switch|catch)\s*$/.test(cur.slice(Math.max(rs, re - 16), re))); ep++; eLast = "("; }
                    else if (ec === ")") { if (ep === 0) break; ep--; eLast = ePStack.pop() ? "control)" : ")"; }
                    else if (ec === "[") { eb++; eLast = "["; }
                    else if (ec === "]") { if (eb === 0) break; eb--; eLast = "]"; }
                    else if (ec === "{") { ebr++; eLast = "{"; }
                    else if (ec === "}") { if (ebr === 0) break; ebr--; eLast = "}"; }
                    else if (ec === ";" && ep === 0 && eb === 0 && ebr === 0) break;
                    else if (!/\s/.test(ec)) eLast = ec;
                    re++;
                  }
                  if (re > rs) {
                    outRets.push(...unwrapStyledInterpolationExpr(cur.slice(rs, re), curOff + rs, depth + 1));
                  }
                  k = re;
                  rLast = ";";
                  continue;
                }
              } else if (!/\s/.test(c)) rLast = c;
            }
          }
          return outRets;
        }
      }
      return unwrapStyledInterpolationExpr(cur.slice(bodyRel), curOff + bodyRel, depth + 1);
    }
    return [{ expr: cur, offset: curOff }];
  };
  const extractJsStyleValuesUnwrapped = (rhsStr, valOffset, outlineCssProp, exprOpts = {}) => {
    const allValues = [];
    let condHasVisibleOutline = false;
    let hasConditionalFalsy = false;
    let hasNonFocusCondFalsy = false;
    for (const { expr, offset } of unwrapStyledInterpolationExpr(rhsStr, valOffset)) {
      const r = extractJsStyleExprValues(expr, offset, outlineCssProp, exprOpts);
      allValues.push(...r.values);
      if (r.condHasVisibleOutline) condHasVisibleOutline = true;
      if (r.hasConditionalFalsy) hasConditionalFalsy = true;
      if (r.hasNonFocusCondFalsy) hasNonFocusCondFalsy = true;
    }
    return { values: allValues, condHasVisibleOutline, hasConditionalFalsy, hasNonFocusCondFalsy };
  };
  const checkJsPropWithExpr = (propKey, rhsStr, valOffset, allowCondOutline = true, forceSkipInvisible = false) => {
    const outlineCssProp = normalizeOutlineCssProp(propKey);
    const { values, condHasVisibleOutline } = extractJsStyleValuesUnwrapped(rhsStr, valOffset, outlineCssProp);
    for (const item of values) {
      if (outlineCssProp && (forceSkipInvisible || (allowCondOutline && item.focusBranch === "unfocused" && condHasVisibleOutline))) {
        const info = classifyOutlineDecl(outlineCssProp, item.val);
        if (info.state === "invisible") continue;
      }
      checkJsPropFloor(propKey, item.val, item.offset);
    }
  };
  const tryParseFocusSpreadTernary = (spStart, spEnd, outerCondBranch = false) => {
    const trimSpan = (a, b) => {
      let l = a, r = b;
      while (true) {
        while (true) {
          while (l < r && /\s/.test(styleScan.nonStyleClean[l])) l++;
          while (r > l && /\s/.test(styleScan.nonStyleClean[r - 1])) r--;
          if (l < r && styleScan.nonStyleClean[l] === "(" && styleScan.nonStyleClean[r - 1] === ")" && findBal(styleScan.nonStyleClean, l, "(", ")") === r - 1) {
            l++;
            r--;
            continue;
          }
          break;
        }
        const nextR = stripTrailingTsCastEnd(styleScan.nonStyleClean, l, r);
        if (nextR !== r) {
          r = nextR;
          continue;
        }
        break;
      }
      return [l, r];
    };
    const [sl, sr] = trimSpan(spStart, spEnd);
    if (sl >= sr) return null;
    let qPos = -1, colonPos = -1, tDepth = 0;
    let p = 0, b = 0, br = 0, q = null, lastSig = "";
    const parenStack = [];
    for (let k = sl; k < sr; k++) {
      const c = styleScan.nonStyleClean[k];
      if (q) {
        if (c === "\\" && k + 1 < sr) { k++; continue; }
        if (q === "`" && c === "$" && k + 1 < sr && styleScan.nonStyleClean[k + 1] === "{") {
          const se = findBal(styleScan.nonStyleClean, k + 1, "{", "}");
          if (se === -1 || se >= sr) break;
          k = se;
          lastSig = "}";
          continue;
        }
        if (c === q || (q !== "`" && c === "\n")) { q = null; lastSig = c; }
        continue;
      }
      const reEnd = skipJsRegexInExpr(styleScan.nonStyleClean, k, lastSig, sl);
      if (reEnd !== -1 && reEnd <= sr) { k = reEnd - 1; lastSig = "/"; continue; }
      if (c === '"' || c === "'" || c === "`") q = c;
      else if (c === "(") {
        parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(styleScan.nonStyleClean.slice(Math.max(sl, k - 16), k)));
        lastSig = "(";
        p++;
      } else if (c === ")") {
        lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
        p = Math.max(0, p - 1);
      } else if (c === "[") { b++; lastSig = c; }
      else if (c === "]") { b = Math.max(0, b - 1); lastSig = c; }
      else if (c === "{") { br++; lastSig = c; }
      else if (c === "}") { br = Math.max(0, br - 1); lastSig = c; }
      else if (p === 0 && b === 0 && br === 0) {
        if (c === "?" && styleScan.nonStyleClean[k + 1] !== "?" && styleScan.nonStyleClean[k + 1] !== ".") {
          if (qPos === -1) qPos = k;
          tDepth++;
          lastSig = c;
        } else if (c === ":" && tDepth > 0) {
          tDepth--;
          if (tDepth === 0) { colonPos = k; break; }
          lastSig = c;
        } else if (!/\s/.test(c)) lastSig = c;
      } else if (!/\s/.test(c)) lastSig = c;
    }
    if (qPos === -1 || colonPos === -1) return null;
    const focusKind = classifyFocusCondition(styleScan.nonStyleClean.slice(sl, qPos));
    if (focusKind === "none") return null;
    const isNeg = focusKind === "negative";
    const [fS, fE] = isNeg ? trimSpan(colonPos + 1, sr) : trimSpan(qPos + 1, colonPos);
    const [uS, uE] = isNeg ? trimSpan(qPos + 1, colonPos) : trimSpan(colonPos + 1, sr);
    const extractArmObj = (aS, aE) => {
      const [el, er] = trimSpan(aS, aE);
      if (el < er && styleScan.nonStyleClean[el] === "{" && findBal(styleScan.nonStyleClean, el, "{", "}") === er - 1) {
        return parseJsObjectEntries(el + 1, er - 1);
      }
      return [];
    };
    const fEnts = extractArmObj(fS, fE);
    const uEnts = extractArmObj(uS, uE);
    let focusedHasVisibleOutline = false;
    let focusedHasNonOutlineVisible = false;
    for (const ent of fEnts) {
      const outCss = normalizeOutlineCssProp(ent.key);
      if (outCss) {
        if (
          extractJsStyleExprValues(ent.rhs, ent.rhsStart, outCss).values.some(
            (v) => classifyOutlineDecl(outCss, v.val).state === "visible"
          )
        ) {
          focusedHasVisibleOutline = true;
        }
      } else {
        const kebab = ent.key.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
        if (kebab === "box-shadow" || kebab.startsWith("border")) {
          if (
            extractJsStyleExprValues(ent.rhs, ent.rhsStart, null).values.some((v) =>
              hasVisibleFocusIndicator(`${kebab}: ${v.val};`, "", { treatAsFocusSelector: true })
            )
          ) {
            focusedHasNonOutlineVisible = true;
          }
        }
      }
    }
    const focusedHasVisible = focusedHasVisibleOutline || focusedHasNonOutlineVisible;
    return [
      ...fEnts.map((fe) => ({
        ...fe,
        spreadFocusBranch: outerCondBranch ? "none" : "focused",
        ...(focusedHasNonOutlineVisible && normalizeOutlineCssProp(fe.key) ? { skipInvisibleOutline: true } : {}),
      })),
      ...uEnts.map((ue) => ({
        ...ue,
        spreadFocusBranch: "unfocused",
        ...(focusedHasVisible && normalizeOutlineCssProp(ue.key) ? { skipInvisibleOutline: true } : {}),
      })),
    ];
  };
  let styleObjSeq = 0;
  const parseJsObjectEntries = (spanStart, spanEnd, objId = ++styleObjSeq, inCondBranch = false, spreadFocusBranch = "none") => {
    const entries = [];
    const len = spanEnd;
    let cur = spanStart;
    while (cur < len) {
      while (cur < len && /[\s,]/.test(styleScan.nonStyleClean[cur])) cur++;
      if (cur >= len) break;
      if (styleScan.nonStyleClean[cur] === "." && styleScan.nonStyleClean.startsWith("...", cur)) {
        const spreadStart = cur + 3;
        const nestedObjs = [];
        let lastSigSp = "";
        let pDepthSp = 0;
        let bDepthSp = 0;
        const spParenStack = [];
        let endedWithComma = false;
        while (cur < len) {
          const c = styleScan.nonStyleClean[cur];
          const reEnd = skipJsRegexInExpr(styleScan.nonStyleClean, cur, lastSigSp, spanStart, true, allowJsxForFile);
          if (reEnd !== -1 && reEnd <= len) { lastSigSp = "/"; cur = reEnd; continue; }
          if (allowJsxForFile) {
            const je = skipJsxElementIfAllowed(styleScan.nonStyleClean, cur, len, lastSigSp, spanStart);
            if (je !== -1) { lastSigSp = ">"; cur = je; continue; }
          }
          if (c === '"' || c === "'" || c === "`") {
            const q = c; cur++;
            while (cur < len) {
              if (styleScan.nonStyleClean[cur] === "\\" && cur + 1 < len) { cur += 2; continue; }
              if (q === "`" && styleScan.nonStyleClean[cur] === "$" && cur + 1 < len && styleScan.nonStyleClean[cur + 1] === "{") {
                const se = findBal(styleScan.nonStyleClean, cur + 1, "{", "}");
                if (se !== -1) { cur = se + 1; continue; }
              }
              if (styleScan.nonStyleClean[cur] === q || (q !== "`" && styleScan.nonStyleClean[cur] === "\n")) break;
              cur++;
            }
            lastSigSp = q;
          } else if (c === "{") {
            const b = findBal(styleScan.nonStyleClean, cur, "{", "}");
            if (b !== -1) {
              const isBlockOrFnBody =
                lastSigSp === "=>" ||
                lastSigSp === ")" ||
                lastSigSp === "control)" ||
                /(?:^|[^\w$])(?:else|try|finally|do)\s*$/.test(styleScan.nonStyleClean.slice(Math.max(spanStart, cur - 16), cur));
              if (!isBlockOrFnBody) {
                nestedObjs.push([cur + 1, b]);
              }
              cur = b;
            }
            lastSigSp = "}";
          } else if (c === "(") {
            spParenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(styleScan.nonStyleClean.slice(Math.max(spanStart, cur - 16), cur)));
            pDepthSp++;
            lastSigSp = "(";
          } else if (c === ")") {
            lastSigSp = spParenStack.length > 0 && spParenStack.pop() ? "control)" : ")";
            pDepthSp = Math.max(0, pDepthSp - 1);
          } else if (c === "[") {
            bDepthSp++;
            lastSigSp = "[";
          } else if (c === "]") {
            bDepthSp = Math.max(0, bDepthSp - 1);
            lastSigSp = "]";
          } else if (c === "," && pDepthSp === 0 && bDepthSp === 0) {
            endedWithComma = true;
            break;
          } else if (c === "=" && styleScan.nonStyleClean[cur + 1] === ">") {
            lastSigSp = "=>";
            cur++;
          } else if (!/\s/.test(c)) {
            lastSigSp = c;
          }
          cur++;
        }
        const spreadEnd = cur;
        if (endedWithComma) cur++;
        for (const subEnt of collectStyleSpanEntries(spreadStart, spreadEnd, false, { inCondBranch })) {
          entries.push(subEnt);
        }
        continue;
      }
      let rawKey = "";
      if (styleScan.nonStyleClean[cur] === '"' || styleScan.nonStyleClean[cur] === "'") {
        const q = styleScan.nonStyleClean[cur];
        const kStart = cur + 1;
        cur++;
        while (cur < len) {
          if (styleScan.nonStyleClean[cur] === "\\" && cur + 1 < len) { cur += 2; continue; }
          if (styleScan.nonStyleClean[cur] === q) break;
          cur++;
        }
        rawKey = styleScan.nonStyleClean.slice(kStart, cur);
        if (cur < len && styleScan.nonStyleClean[cur] === q) cur++;
      } else if (styleScan.nonStyleClean[cur] === "[") {
        const kEnd = findBal(styleScan.nonStyleClean, cur, "[", "]");
        if (kEnd === -1 || kEnd >= len) break;
        let innerKey = styleScan.nonStyleClean.slice(cur + 1, kEnd).trim();
        while (innerKey) {
          const cut = stripTrailingTsCastEnd(innerKey, 0, innerKey.length);
          if (cut !== innerKey.length) {
            innerKey = innerKey.slice(0, cut).trim();
            continue;
          }
          if (innerKey.startsWith("(") && findBal(innerKey, 0, "(", ")") === innerKey.length - 1) {
            innerKey = innerKey.slice(1, -1).trim();
            continue;
          }
          break;
        }
        const staticStrM = /^(?:"((?:\\.|[^"\\\n])*)"|'((?:\\.|[^'\\\n])*)'|`((?:\\.|[^`\\$]|\$(?!\{))*)`)$/.exec(innerKey);
        rawKey = staticStrM
          ? (staticStrM[1] ?? staticStrM[2] ?? staticStrM[3] ?? "").replace(/\\(.)/g, "$1")
          : styleScan.nonStyleClean.slice(cur, kEnd + 1);
        cur = kEnd + 1;
      } else {
        const kStart = cur;
        while (cur < len && /[A-Za-z0-9_$-]/.test(styleScan.nonStyleClean[cur])) cur++;
        rawKey = styleScan.nonStyleClean.slice(kStart, cur);
      }
      while (cur < len && /\s/.test(styleScan.nonStyleClean[cur])) cur++;
      if (cur >= len || styleScan.nonStyleClean[cur] !== ":") {
        let lastSigSk = "";
        const skParenStack = [];
        while (cur < len) {
          const c = styleScan.nonStyleClean[cur];
          const reEnd = skipJsRegexInExpr(styleScan.nonStyleClean, cur, lastSigSk, spanStart, true, allowJsxForFile);
          if (reEnd !== -1 && reEnd <= len) { lastSigSk = "/"; cur = reEnd; continue; }
          if (allowJsxForFile) {
            const je = skipJsxElementIfAllowed(styleScan.nonStyleClean, cur, len, lastSigSk, spanStart);
            if (je !== -1) { lastSigSk = ">"; cur = je; continue; }
          }
          if (c === '"' || c === "'" || c === "`") {
            let q = c; cur++;
            while (cur < len) {
              if (styleScan.nonStyleClean[cur] === "\\" && cur + 1 < len) { cur += 2; continue; }
              if (styleScan.nonStyleClean[cur] === q || (q !== "`" && styleScan.nonStyleClean[cur] === "\n")) break;
              cur++;
            }
            lastSigSk = q;
          } else if (c === "{") { const b = findBal(styleScan.nonStyleClean, cur, "{", "}"); if (b !== -1) cur = b; lastSigSk = "}"; }
          else if (c === "(") {
            skParenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(styleScan.nonStyleClean.slice(Math.max(spanStart, cur - 16), cur)));
            const p = findBal(styleScan.nonStyleClean, cur, "(", ")"); if (p !== -1) cur = p;
            lastSigSk = skParenStack.pop() ? "control)" : ")";
          } else if (c === "[") { const a = findBal(styleScan.nonStyleClean, cur, "[", "]"); if (a !== -1) cur = a; lastSigSk = "]"; }
          else if (c === ",") { cur++; break; }
          else if (!/\s/.test(c)) { lastSigSk = c; }
          cur++;
        }
        continue;
      }
      cur++;
      while (cur < len && /\s/.test(styleScan.nonStyleClean[cur])) cur++;
      const rhsStart = cur;
      let pD = 0, bD = 0, kD = 0, q = null, lastSigRhs = ":";
      const rhsParenStack = [];
      while (cur < len) {
        const c = styleScan.nonStyleClean[cur];
        if (q) {
          if (c === "\\" && cur + 1 < len) { cur += 2; continue; }
          if (q === "`" && c === "$" && cur + 1 < len && styleScan.nonStyleClean[cur + 1] === "{") {
            const se = findBal(styleScan.nonStyleClean, cur + 1, "{", "}");
            if (se === -1 || se >= len) break;
            lastSigRhs = "}";
            cur = se + 1;
            continue;
          }
          if (c === q || (q !== "`" && c === "\n")) { q = null; lastSigRhs = c; }
          cur++;
          continue;
        }
        const reEnd = skipJsRegexInExpr(styleScan.nonStyleClean, cur, lastSigRhs, rhsStart, true, allowJsxForFile);
        if (reEnd !== -1 && reEnd <= len) {
          lastSigRhs = "/";
          cur = reEnd;
          continue;
        }
        if (allowJsxForFile) {
          const je = skipJsxElementIfAllowed(styleScan.nonStyleClean, cur, len, lastSigRhs, rhsStart);
          if (je !== -1) {
            lastSigRhs = ">";
            cur = je;
            continue;
          }
        }
        if (c === '"' || c === "'" || c === "`") { q = c; cur++; continue; }
        if (c === "(") {
          rhsParenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(styleScan.nonStyleClean.slice(Math.max(rhsStart, cur - 16), cur)));
          lastSigRhs = "(";
          pD++;
        } else if (c === ")") {
          if (pD === 0) break;
          lastSigRhs = rhsParenStack.length > 0 && rhsParenStack.pop() ? "control)" : ")";
          pD--;
        } else if (c === "[") { bD++; lastSigRhs = c; }
        else if (c === "]") { if (bD === 0) break; bD--; lastSigRhs = c; }
        else if (c === "{") { kD++; lastSigRhs = c; }
        else if (c === "}") { if (kD === 0) break; kD--; lastSigRhs = c; }
        else if (c === "," && pD === 0 && bD === 0 && kD === 0) break;
        else if (!/\s/.test(c)) lastSigRhs = c;
        cur++;
      }
      entries.push({
        key: rawKey,
        rhsStart,
        rhsEnd: cur,
        rhs: styleScan.nonStyleClean.slice(rhsStart, cur).trim(),
        isCondEntry: Boolean(inCondBranch),
        spreadFocusBranch: spreadFocusBranch || "none",
        ownerObjId: objId,
      });
      if (cur < len && styleScan.nonStyleClean[cur] === ",") cur++;
    }
    return entries;
  };
  const collectStyleSpanEntries = (spanStart, spanEnd, allowBareSpanFallback = true, ctxOpts = {}) => {
    const inCondBranch = Boolean(ctxOpts?.inCondBranch);
    const spreadFocusBranch = ctxOpts?.spreadFocusBranch || "none";
    let l = spanStart;
    let r = spanEnd;
    while (true) {
      while (true) {
        while (l < r && /\s/.test(styleScan.nonStyleClean[l])) l++;
        while (r > l && /\s/.test(styleScan.nonStyleClean[r - 1])) r--;
        if (l < r && styleScan.nonStyleClean[l] === "(" && styleScan.nonStyleClean[r - 1] === ")" && findBal(styleScan.nonStyleClean, l, "(", ")") === r - 1) {
          l++;
          r--;
          continue;
        }
        break;
      }
      const nextR = stripTrailingTsCastEnd(styleScan.nonStyleClean, l, r);
      if (nextR !== r) {
        r = nextR;
        continue;
      }
      break;
    }
    if (l >= r) return [];
    if (styleScan.nonStyleClean[l] === "{" && findBal(styleScan.nonStyleClean, l, "{", "}") === r - 1) {
      return parseJsObjectEntries(l + 1, r - 1, ++styleObjSeq, inCondBranch, spreadFocusBranch);
    }
    if (styleScan.nonStyleClean[l] === "[" && findBal(styleScan.nonStyleClean, l, "[", "]") === r - 1) {
      const outEnts = [];
      let elemStart = l + 1;
      let k = l + 1;
      let q = null, p = 0, b = 0, br = 0, lastSigArr = "";
      const arrPStack = [];
      while (k < r - 1) {
        const c = styleScan.nonStyleClean[k];
        if (q) {
          if (c === "\\" && k + 1 < r - 1) { k += 2; continue; }
          if (q === "`" && c === "$" && k + 1 < r - 1 && styleScan.nonStyleClean[k + 1] === "{") {
            const se = findBal(styleScan.nonStyleClean, k + 1, "{", "}");
            if (se !== -1 && se < r - 1) { lastSigArr = "}"; k = se + 1; continue; }
          }
          if (c === q || (q !== "`" && c === "\n")) { q = null; lastSigArr = c; }
          k++;
          continue;
        }
        const reEnd = skipJsRegexInExpr(styleScan.nonStyleClean, k, lastSigArr, elemStart, true, allowJsxForFile);
        if (reEnd !== -1 && reEnd <= r - 1) { lastSigArr = "/"; k = reEnd; continue; }
        if (allowJsxForFile) {
          const je = skipJsxElementIfAllowed(styleScan.nonStyleClean, k, r - 1, lastSigArr, elemStart);
          if (je !== -1) { lastSigArr = ">"; k = je; continue; }
        }
        if (c === '"' || c === "'" || c === "`") q = c;
        else if (c === "(") {
          arrPStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(styleScan.nonStyleClean.slice(Math.max(l + 1, k - 16), k)));
          p++;
          lastSigArr = "(";
        } else if (c === ")") {
          p = Math.max(0, p - 1);
          lastSigArr = arrPStack.length > 0 && arrPStack.pop() ? "control)" : ")";
        } else if (c === "[") { b++; lastSigArr = c; }
        else if (c === "]") { b = Math.max(0, b - 1); lastSigArr = c; }
        else if (c === "{") { br++; lastSigArr = c; }
        else if (c === "}") { br = Math.max(0, br - 1); lastSigArr = c; }
        else if (c === "," && p === 0 && b === 0 && br === 0) {
          outEnts.push(...collectStyleSpanEntries(elemStart, k, false, { inCondBranch }));
          elemStart = k + 1;
          lastSigArr = "";
        } else if (!/\s/.test(c)) {
          lastSigArr = c;
        }
        k++;
      }
      outEnts.push(...collectStyleSpanEntries(elemStart, r - 1, false, { inCondBranch }));
      return outEnts;
    }
    const directTernEnts = tryParseFocusSpreadTernary(l, r, inCondBranch);
    if (directTernEnts) return directTernEnts.map((e) => ({ ...e, isCondEntry: true }));

    // Check top-level outer ternary or logical operators (&& / || / ??) before scanning object literals
    let qPos = -1, colonPos = -1, tDepth = 0;
    const logicSplits = [];
    {
      let p = 0, b = 0, br = 0, q = null, lastSigL = "";
      const lParenStack = [];
      for (let k = l; k < r; k++) {
        const c = styleScan.nonStyleClean[k];
        if (q) {
          if (c === "\\" && k + 1 < r) { k++; continue; }
          if (q === "`" && c === "$" && k + 1 < r && styleScan.nonStyleClean[k + 1] === "{") {
            const se = findBal(styleScan.nonStyleClean, k + 1, "{", "}");
            if (se === -1 || se >= r) break;
            k = se;
            lastSigL = "}";
            continue;
          }
          if (c === q || (q !== "`" && c === "\n")) { q = null; lastSigL = c; }
          continue;
        }
        const reEnd = skipJsRegexInExpr(styleScan.nonStyleClean, k, lastSigL, l, true, allowJsxForFile);
        if (reEnd !== -1 && reEnd <= r) { k = reEnd - 1; lastSigL = "/"; continue; }
        if (allowJsxForFile) {
          const je = skipJsxElementIfAllowed(styleScan.nonStyleClean, k, r, lastSigL, l);
          if (je !== -1) { k = je - 1; lastSigL = ">"; continue; }
        }
        if (c === '"' || c === "'" || c === "`") q = c;
        else if (c === "(") {
          lParenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(styleScan.nonStyleClean.slice(Math.max(l, k - 16), k)));
          p++;
          lastSigL = "(";
        } else if (c === ")") {
          p = Math.max(0, p - 1);
          lastSigL = lParenStack.length > 0 && lParenStack.pop() ? "control)" : ")";
        } else if (c === "[") { b++; lastSigL = c; }
        else if (c === "]") { b = Math.max(0, b - 1); lastSigL = c; }
        else if (c === "{") { br++; lastSigL = c; }
        else if (c === "}") { br = Math.max(0, br - 1); lastSigL = c; }
        else if (p === 0 && b === 0 && br === 0) {
          if (c === "?" && styleScan.nonStyleClean[k + 1] !== "?" && styleScan.nonStyleClean[k + 1] !== ".") {
            if (qPos === -1) qPos = k;
            tDepth++;
            lastSigL = c;
          } else if (c === ":" && tDepth > 0) {
            tDepth--;
            if (tDepth === 0) { colonPos = k; break; }
            lastSigL = c;
          } else if (
            tDepth === 0 &&
            ((c === "&" && styleScan.nonStyleClean[k + 1] === "&") ||
              (c === "|" && styleScan.nonStyleClean[k + 1] === "|") ||
              (c === "?" && styleScan.nonStyleClean[k + 1] === "?"))
          ) {
            logicSplits.push(k);
            lastSigL = c;
            k++;
          } else if (!/\s/.test(c)) lastSigL = c;
        } else if (!/\s/.test(c)) lastSigL = c;
      }
    }
    if (qPos !== -1 && colonPos !== -1) {
      return [
        ...collectStyleSpanEntries(qPos + 1, colonPos, false, { inCondBranch: true }),
        ...collectStyleSpanEntries(colonPos + 1, r, false, { inCondBranch: true }),
      ];
    }
    if (logicSplits.length > 0) {
      const outEnts = [];
      if (
        !inCondBranch &&
        logicSplits.length === 1 &&
        styleScan.nonStyleClean[logicSplits[0]] === "&" &&
        styleScan.nonStyleClean[logicSplits[0] + 1] === "&"
      ) {
        const opIdx = logicSplits[0];
        const focusKind = classifyFocusCondition(styleScan.nonStyleClean.slice(l, opIdx));
        const rhsBranch = focusKind === "positive" ? "focused" : focusKind === "negative" ? "unfocused" : "none";
        outEnts.push(...collectStyleSpanEntries(l, opIdx, false, { inCondBranch: true }));
        outEnts.push(...collectStyleSpanEntries(opIdx + 2, r, false, { inCondBranch: true, spreadFocusBranch: rhsBranch }));
        return outEnts;
      }
      let segS = l;
      for (const opIdx of logicSplits) {
        outEnts.push(...collectStyleSpanEntries(segS, opIdx, false, { inCondBranch: true }));
        segS = opIdx + 2;
      }
      outEnts.push(...collectStyleSpanEntries(segS, r, false, { inCondBranch: true }));
      return outEnts;
    }

    const objRanges = [];
    let k = l;
    let q = null;
    let lastSigObj = "";
    const objSpParenStack = [];
    while (k < r) {
      const c = styleScan.nonStyleClean[k];
      if (q) {
        if (c === "\\" && k + 1 < r) { k += 2; continue; }
        if (q === "`" && c === "$" && k + 1 < r && styleScan.nonStyleClean[k + 1] === "{") {
          const se = findBal(styleScan.nonStyleClean, k + 1, "{", "}");
          if (se !== -1 && se < r) { lastSigObj = "}"; k = se + 1; continue; }
        }
        if (c === q || (q !== "`" && c === "\n")) { q = null; lastSigObj = c; }
        k++;
        continue;
      }
      const reEnd = skipJsRegexInExpr(styleScan.nonStyleClean, k, lastSigObj, l, true, allowJsxForFile);
      if (reEnd !== -1 && reEnd <= r) {
        lastSigObj = "/";
        k = reEnd;
        continue;
      }
      if (allowJsxForFile) {
        const je = skipJsxElementIfAllowed(styleScan.nonStyleClean, k, r, lastSigObj, l);
        if (je !== -1) {
          lastSigObj = ">";
          k = je;
          continue;
        }
      }
      if (c === '"' || c === "'" || c === "`") q = c;
      else if (c === "{") {
        const endB = findBal(styleScan.nonStyleClean, k, "{", "}");
        if (endB !== -1 && endB < r) {
          const isBlockOrFnBody =
            lastSigObj === "=>" ||
            lastSigObj === ")" ||
            lastSigObj === "control)" ||
            /(?:^|[^\w$])(?:else|try|finally|do)\s*$/.test(styleScan.nonStyleClean.slice(Math.max(l, k - 16), k));
          if (!isBlockOrFnBody) {
            objRanges.push([k + 1, endB]);
          }
          lastSigObj = "}";
          k = endB + 1;
          continue;
        }
        lastSigObj = "{";
      } else if (c === "(") {
        objSpParenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(styleScan.nonStyleClean.slice(Math.max(l, k - 16), k)));
        lastSigObj = "(";
      } else if (c === ")") {
        lastSigObj = objSpParenStack.length > 0 && objSpParenStack.pop() ? "control)" : ")";
      } else if (c === "=" && styleScan.nonStyleClean[k + 1] === ">") {
        lastSigObj = "=>";
        k++;
      } else if (!/\s/.test(c)) {
        lastSigObj = c;
      }
      k++;
    }
    if (objRanges.length === 0 && allowBareSpanFallback) objRanges.push([l, r]);
    const outEnts = [];
    for (const [os, oe] of objRanges) {
      outEnts.push(...parseJsObjectEntries(os, oe, ++styleObjSeq, inCondBranch, spreadFocusBranch));
    }
    return outEnts;
  };
  return { unwrapStyledInterpolationExpr, extractJsStyleValuesUnwrapped, checkJsPropWithExpr, parseJsObjectEntries, collectStyleSpanEntries };
}

// Floor phase 5b helpers: JS style objects (style={{...}}, sx) and CSS-in-JS object groups, sibling focus
// indicators, CSS string literals, and the rebasing of styled blocks onto their target selector.
function createCssInJsObjectScanners(styleScan) {
  const { VW_WIDTH_KEYS, allowJsxForFile, checkCssDeclsFloor, checkJsPropFloor, checkJsPropWithExpr, cleanComments, collectStyleSpanEntries, extractJsStyleValuesUnwrapped, filePath, findBal, findings, options, parseJsObjectEntries, stripTrailingTsCastEnd } = styleScan;
  const SIBLING_FOCUS_PROP_SET = new Set([
    "box-shadow",
    "border",
    "border-style",
    "border-width",
    "border-color",
    "outline",
    "outline-style",
    "outline-width",
    "outline-color",
  ]);
  const SIBLING_FOCUS_BORDER_RE =
    /^border(?:-(?:top|right|bottom|left|inline|block|inline-start|inline-end|block-start|block-end))?(?:-(?:style|width|color))?$/;
  const isVisibleFocusStylePropVal = (kebabProp, rawValStr) => {
    if (kebabProp.startsWith("outline")) return classifyOutlineDecl(kebabProp, rawValStr).state === "visible";
    if (kebabProp.startsWith("border")) return classifyBorderDecl(kebabProp, rawValStr).state === "visible";
    return hasVisibleFocusIndicator(`${kebabProp}: ${rawValStr};`, "", { treatAsFocusSelector: true });
  };
  const hasFocusConditionedSiblingIndicator = (entries, ownerEnt = null, borderSupp = {}) => {
    const focusedDecls = [];
    let hasExplicitFocusCond = false;
    for (const other of entries) {
      if (other.skipInvisibleOutline && normalizeOutlineCssProp(other.key)) continue;
      if (other.spreadFocusBranch === "unfocused") continue;
      const sameOwnerCond = ownerEnt?.isCondEntry && ownerEnt.ownerObjId != null && other.ownerObjId === ownerEnt.ownerObjId;
      if (other.isCondEntry && other.spreadFocusBranch !== "focused" && !sameOwnerCond) continue;
      const kebab = other.key.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
      if (!SIBLING_FOCUS_PROP_SET.has(kebab) && !SIBLING_FOCUS_BORDER_RE.test(kebab)) continue;
      const outlineCssProp = normalizeOutlineCssProp(other.key);
      const vals = extractJsStyleValuesUnwrapped(other.rhs, other.rhsStart, outlineCssProp, { forCssBody: true });
      if (other.spreadFocusBranch === "focused") {
        if (vals.hasNonFocusCondFalsy || vals.values.length === 0) continue;
        const fList = vals.values.filter((v) => v.focusBranch !== "unfocused");
        if (fList.length === 0) continue;
        const bad = fList.find((v) => !isVisibleFocusStylePropVal(kebab, v.val));
        const chosen = bad || fList[0];
        focusedDecls.push(`${kebab}: ${chosen.val};`);
        hasExplicitFocusCond = true;
        continue;
      }
      const fList = vals.values.filter((v) => v.focusBranch === "focused");
      if (fList.length > 0) {
        if (vals.hasNonFocusCondFalsy) continue;
        const bad = fList.find((v) => !isVisibleFocusStylePropVal(kebab, v.val));
        const chosen = bad || fList[0];
        focusedDecls.push(`${kebab}: ${chosen.val};`);
        hasExplicitFocusCond = true;
        continue;
      }
      if (!vals.hasConditionalFalsy && vals.values.length > 0) {
        const bad = vals.values.find((v) => !isVisibleFocusStylePropVal(kebab, v.val));
        const chosen = bad || vals.values[0];
        focusedDecls.push(`${kebab}: ${chosen.val};`);
      }
    }
    return (
      hasExplicitFocusCond &&
      hasVisibleFocusIndicator(focusedDecls.join(" "), "", { ...borderSupp, treatAsFocusSelector: true })
    );
  };
  const scanJsStyleObjectSpan = (spanStart, spanEnd) => {
    const entries = collectStyleSpanEntries(spanStart, spanEnd, true);
    if (entries.length === 0) return;
    const entryToOutlineDecl = (ent) => {
      const cssProp = normalizeOutlineCssProp(ent.key);
      if (!cssProp || ent.skipInvisibleOutline) return "";
      const vals = extractJsStyleValuesUnwrapped(styleScan.nonStyleClean.slice(ent.rhsStart, ent.rhsEnd), ent.rhsStart, cssProp, { forCssBody: true });
      if (vals.hasConditionalFalsy) {
        const badBranch = vals.values.find((v) => classifyOutlineDecl(cssProp, v.val).state !== "visible");
        return badBranch ? `${cssProp}: ${badBranch.val};` : "";
      }
      if (vals.values.length === 0) return "";
      if (vals.values.some((v) => v.underCond)) {
        const badBranch = vals.values.find((v) => classifyOutlineDecl(cssProp, v.val).state !== "visible");
        return `${cssProp}: ${(badBranch || vals.values[0]).val};`;
      }
      return `${cssProp}: ${vals.values[0].val};`;
    };
    const entOutlineDecls = entries.map(entryToOutlineDecl);
    for (let idx = 0; idx < entries.length; idx++) {
      const ent = entries[idx];
      const lk = ent.key.toLowerCase();
      if (
        lk === "transition" || lk === "transitionproperty" || lk === "transition-property" ||
        VW_WIDTH_KEYS.has(lk)
      ) {
        checkJsPropWithExpr(ent.key, styleScan.nonStyleClean.slice(ent.rhsStart, ent.rhsEnd), ent.rhsStart, true, Boolean(ent.skipInvisibleOutline));
        continue;
      }
      const cssProp = normalizeOutlineCssProp(ent.key);
      if (!cssProp) continue;
      const { values, condHasVisibleOutline } = extractJsStyleValuesUnwrapped(styleScan.nonStyleClean.slice(ent.rhsStart, ent.rhsEnd), ent.rhsStart, cssProp);
      for (const item of values) {
        if ((ent.skipInvisibleOutline || (item.focusBranch === "unfocused" && condHasVisibleOutline)) && classifyOutlineDecl(cssProp, item.val).state === "invisible") {
          continue;
        }
        if (classifyOutlineDecl(cssProp, item.val).state === "invisible") {
          const cascadeParts = [];
          for (let j = 0; j < entries.length; j++) {
            const other = entries[j];
            const applies = !ent.isCondEntry
              ? !other.isCondEntry
              : !other.isCondEntry || (ent.ownerObjId != null && other.ownerObjId === ent.ownerObjId);
            if (!applies && j !== idx) continue;
            const d = j === idx ? `${cssProp}: ${item.val};` : entOutlineDecls[j];
            if (d) cascadeParts.push(d);
          }
          if (cascadeParts.length > 0 && hasVisibleFocusIndicator(cascadeParts.join(" "), "")) continue;
          if (hasFocusConditionedSiblingIndicator(entries, ent)) continue;
        }
        checkJsPropFloor(ent.key, item.val, item.offset);
      }
    }
  };
  const extractCssInJsObjectGroup = (spanStart, spanEnd, rootInKeyframes = false) => {
    const nodes = [];
    const nestedStyledCalls = [];
    const collectNestedObjSpans = (spanS, spanE, inCondBranch = false) => {
      let l = spanS;
      let r = spanE;
      while (true) {
        while (true) {
          while (l < r && /\s/.test(styleScan.nonStyleClean[l])) l++;
          while (r > l && /\s/.test(styleScan.nonStyleClean[r - 1])) r--;
          if (l < r && styleScan.nonStyleClean[l] === "(" && styleScan.nonStyleClean[r - 1] === ")" && findBal(styleScan.nonStyleClean, l, "(", ")") === r - 1) {
            l++;
            r--;
            continue;
          }
          break;
        }
        const nextR = stripTrailingTsCastEnd(styleScan.nonStyleClean, l, r);
        if (nextR !== r) {
          r = nextR;
          continue;
        }
        break;
      }
      if (l >= r) return [];
      let qPos = -1;
      let colonPos = -1;
      let qDepth = 0;
      let p = 0;
      let b = 0;
      let br = 0;
      let q = null;
      let lastSig = "";
      const parenStack = [];
      const logicSplits = [];
      for (let k = l; k < r; k++) {
        const c = styleScan.nonStyleClean[k];
        if (q) {
          if (c === "\\" && k + 1 < r) { k++; continue; }
          if (q === "`" && c === "$" && k + 1 < r && styleScan.nonStyleClean[k + 1] === "{") {
            const se = findBal(styleScan.nonStyleClean, k + 1, "{", "}");
            if (se !== -1 && se < r) { lastSig = "}"; k = se; continue; }
          }
          if (c === q || (q !== "`" && c === "\n")) { q = null; lastSig = c; }
          continue;
        }
        const reEnd = skipJsRegexInExpr(styleScan.nonStyleClean, k, lastSig, l, true, allowJsxForFile);
        if (reEnd !== -1 && reEnd <= r) { k = reEnd - 1; lastSig = "/"; continue; }
        if (allowJsxForFile) {
          const je = skipJsxElementIfAllowed(styleScan.nonStyleClean, k, r, lastSig, l);
          if (je !== -1) { k = je - 1; lastSig = ">"; continue; }
        }
        if (c === '"' || c === "'" || c === "`") { q = c; continue; }
        if (c === "(") {
          parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(styleScan.nonStyleClean.slice(Math.max(l, k - 16), k)));
          p++;
          lastSig = "(";
          continue;
        }
        if (c === ")") {
          p = Math.max(0, p - 1);
          lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
          continue;
        }
        if (c === "[") { b++; lastSig = "["; continue; }
        if (c === "]") { b = Math.max(0, b - 1); lastSig = "]"; continue; }
        if (c === "{") { br++; lastSig = "{"; continue; }
        if (c === "}") { br = Math.max(0, br - 1); lastSig = "}"; continue; }
        if (p === 0 && b === 0 && br === 0) {
          if (c === "?" && styleScan.nonStyleClean[k + 1] === "?" && k + 1 < r) {
            logicSplits.push(k);
            lastSig = "?";
            k++;
          } else if (c === "?" && styleScan.nonStyleClean[k + 1] !== "?" && styleScan.nonStyleClean[k + 1] !== ".") {
            if (qPos === -1) qPos = k;
            qDepth++;
            lastSig = "?";
          } else if (c === ":" && qDepth > 0) {
            qDepth--;
            if (qDepth === 0) {
              colonPos = k;
              break;
            }
            lastSig = ":";
          } else if (((c === "&" && styleScan.nonStyleClean[k + 1] === "&") || (c === "|" && styleScan.nonStyleClean[k + 1] === "|")) && k + 1 < r) {
            logicSplits.push(k);
            lastSig = c;
            k++;
          } else if (!/\s/.test(c)) {
            lastSig = c;
          }
        } else if (!/\s/.test(c)) {
          lastSig = c;
        }
      }
      if (qPos !== -1 && colonPos !== -1) {
        return [
          ...collectNestedObjSpans(qPos + 1, colonPos, true),
          ...collectNestedObjSpans(colonPos + 1, r, true),
        ];
      }
      if (logicSplits.length > 0) {
        const spans = [];
        let curS = l;
        for (const opIdx of logicSplits) {
          spans.push(...collectNestedObjSpans(curS, opIdx, true));
          curS = opIdx + 2;
        }
        spans.push(...collectNestedObjSpans(curS, r, true));
        return spans;
      }
      if (styleScan.nonStyleClean[l] === "{" && findBal(styleScan.nonStyleClean, l, "{", "}") === r - 1) {
        return [{ start: l + 1, end: r - 1, isCondBranch: inCondBranch }];
      }
      return [];
    };
    const collectObj = (sStart, sEnd, selectorPath, conds, inKeyframes) => {
      const entries = parseJsObjectEntries(sStart, sEnd);
      const decls = [];
      for (const ent of entries) {
        const nestedSpans = collectNestedObjSpans(ent.rhsStart, ent.rhsEnd, false);
        const rawSel = ent.key.trim();
        const isKf = inKeyframes || /^@(?:-webkit-|-moz-)?keyframes\b/i.test(rawSel);
        let pLo = 0;
        let pHi = styleScan.pendingStyledCalls.length;
        while (pLo < pHi) {
          const mid = (pLo + pHi) >>> 1;
          if (styleScan.pendingStyledCalls[mid].callStart < ent.rhsStart) pLo = mid + 1;
          else pHi = mid;
        }
        const callsInEnt = [];
        for (let pi = pLo; pi < styleScan.pendingStyledCalls.length; pi++) {
          const pcItem = styleScan.pendingStyledCalls[pi];
          if (pcItem.callStart > ent.rhsEnd) break;
          if (
            pcItem.callEnd <= ent.rhsEnd &&
            !nestedSpans.some((sp) => pcItem.callStart >= sp.start && pcItem.callEnd <= sp.end)
          ) {
            callsInEnt.push(pcItem);
          }
        }
        let maxCallEnd = -1;
        for (const pcItem of callsInEnt) {
          if (pcItem.callEnd > maxCallEnd) {
            maxCallEnd = pcItem.callEnd;
            nestedStyledCalls.push({ pc: pcItem, inKeyframes: isKf || pcItem.isKeyframesCall });
          }
        }
        if (nestedSpans.length > 0) {
          const isCond = /^@(?:media|supports|container|document|scope)\b/i.test(rawSel) && !/^@media\s+(?:all|screen)\s*$/i.test(rawSel);
          const condWithSpread = ent.isCondEntry ? [...conds, `__dsaf_cond_spread_${ent.ownerObjId ?? ent.rhsStart}`] : conds;
          const baseConds = isCond ? [...condWithSpread, rawSel.replace(/\s+/g, " ").toLowerCase()] : condWithSpread;
          const nextSel = rawSel.startsWith("@") ? selectorPath : resolveNestedSelector(selectorPath || ".dsaf-styled-root", rawSel);
          for (const sp of nestedSpans) {
            const branchConds = sp.isCondBranch ? [...baseConds, `__dsaf_cond_branch_${sp.start}`] : baseConds;
            collectObj(sp.start, sp.end, nextSel, branchConds, isKf);
          }
          continue;
        }
        decls.push(ent);
      }
      nodes.push({ selector: selectorPath || ".dsaf-styled-root", conds, inKeyframes, decls, startOffset: sStart });
    };
    collectObj(spanStart, spanEnd, ".dsaf-styled-root", [], rootInKeyframes);
    const FOCUS_PROP_SET = new Set([
      "box-shadow",
      "border",
      "border-style",
      "border-width",
      "border-color",
      "outline",
      "outline-style",
      "outline-width",
      "outline-color",
    ]);
    const FOCUS_BORDER_PROP_RE =
      /^border(?:-(?:top|right|bottom|left|inline|block|inline-start|inline-end|block-start|block-end))?(?:-(?:style|width|color))?$/;
    const isVisFocusPropVal = (kebabProp, rawValStr) => {
      if (kebabProp.startsWith("outline")) return classifyOutlineDecl(kebabProp, rawValStr).state === "visible";
      if (kebabProp.startsWith("border")) return classifyBorderDecl(kebabProp, rawValStr).state === "visible";
      return hasVisibleFocusIndicator(`${kebabProp}: ${rawValStr};`, "", { treatAsFocusSelector: true });
    };
    const objNodeToCssBody = (decls, allowedCondOwnerId = null) =>
      decls
        .filter((d) => !(d.skipInvisibleOutline && normalizeOutlineCssProp(d.key)))
        .map((d) => {
          const kebab = d.key.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
          const outlineCssProp = normalizeOutlineCssProp(d.key);
          const vals = extractJsStyleValuesUnwrapped(d.rhs, d.rhsStart, outlineCssProp, { forCssBody: true });
          const isCondSpreadDecl = Boolean(d.isCondEntry) && (allowedCondOwnerId == null || d.ownerObjId !== allowedCondOwnerId);
          if (FOCUS_PROP_SET.has(kebab) || FOCUS_BORDER_PROP_RE.test(kebab)) {
            if (vals.hasConditionalFalsy || isCondSpreadDecl) {
              if (kebab.startsWith("outline")) {
                const badBranch = vals.values.find((v) => !isVisFocusPropVal(kebab, v.val));
                return badBranch ? `${kebab}: ${badBranch.val};` : "";
              }
              return "";
            }
            if (vals.values.length === 0) return "";
            if (vals.values.some((v) => v.underCond)) {
              const badBranch = vals.values.find((v) => !isVisFocusPropVal(kebab, v.val));
              return `${kebab}: ${(badBranch || vals.values[0]).val};`;
            }
            return `${kebab}: ${vals.values[0].val};`;
          }
          const valStr = vals.values.map((v) => v.val).join(" ").trim();
          if (!valStr) return "";
          return `${kebab}: ${valStr};`;
        })
        .filter(Boolean)
        .join(" ");
    const objBlocks = nodes.map((node) => ({
      selector: node.selector,
      resolvedSelector: node.selector,
      body: objNodeToCssBody(node.decls),
      bodyStart: node.startOffset,
      conditions: node.conds,
      inKeyframes: node.inKeyframes,
      inStartingStyle: false,
    }));
    return { nodes, objBlocks, nestedStyledCalls, objNodeToCssBody };
  };
  const emitCssInJsObjectGroupFindings = (group, safetyBlocks) => {
    const safeFromTree = createFocusSafetyChecker(
      safetyBlocks,
      Array.isArray(options.externalCssBlocks) ? options.externalCssBlocks : []
    );
    for (let ni = 0; ni < group.nodes.length; ni++) {
      const node = group.nodes[ni];
      const blkObj = group.objBlocks[ni];
      const selfBody = blkObj.body;
      for (const ent of node.decls) {
        const lk = ent.key.toLowerCase();
        if (
          lk === "transition" || lk === "transitionproperty" || lk === "transition-property" ||
          VW_WIDTH_KEYS.has(lk)
        ) {
          checkJsPropWithExpr(ent.key, styleScan.nonStyleClean.slice(ent.rhsStart, ent.rhsEnd), ent.rhsStart, true, Boolean(ent.skipInvisibleOutline));
          continue;
        }
        const cssProp = normalizeOutlineCssProp(ent.key);
        if (cssProp && !node.inKeyframes) {
          const { values, condHasVisibleOutline } = extractJsStyleValuesUnwrapped(styleScan.nonStyleClean.slice(ent.rhsStart, ent.rhsEnd), ent.rhsStart, cssProp);
          for (const item of values) {
            if ((ent.skipInvisibleOutline || (item.focusBranch === "unfocused" && condHasVisibleOutline)) && classifyOutlineDecl(cssProp, item.val).state === "invisible") continue;
            const info = classifyOutlineDecl(cssProp, item.val);
            if (info.state === "invisible") {
              const entSelfBody =
                ent.isCondEntry && ent.ownerObjId != null && typeof group.objNodeToCssBody === "function"
                  ? group.objNodeToCssBody(node.decls, ent.ownerObjId)
                  : selfBody;
              const borderSupp = safeFromTree.getBorderSuppression ? safeFromTree.getBorderSuppression(node.selector, blkObj) : {};
              if (
                hasVisibleFocusIndicator(entSelfBody, node.selector, borderSupp) ||
                safeFromTree(node.selector, blkObj) ||
                hasFocusConditionedSiblingIndicator(node.decls, ent, borderSupp)
              ) {
                continue;
              }
              findings.push({
                file: filePath,
                line: offsetToLine(cleanComments, item.offset),
                ruleId: "dsaf/no-outline-none-naked",
                tier: "floor",
                severity: "error",
                message: `Focus \`${cssProp}: ${item.val.trim()}\` on \`${node.selector}\` without visible focus ring/border replacement.`,
              });
            }
          }
        }
      }
    }
  };
  const scanCssInJsObjectSpan = (spanStart, spanEnd, rootInKeyframes = false) => {
    const grp = extractCssInJsObjectGroup(spanStart, spanEnd, rootInKeyframes);
    emitCssInJsObjectGroupFindings(grp, grp.objBlocks);
  };
  const inheritEnclosingBlockContext = (b, parentBlk) => {
    if (!parentBlk) return b;
    const parentConds = Array.isArray(parentBlk.conditions) ? parentBlk.conditions : [];
    const childConds = Array.isArray(b.conditions) ? b.conditions : [];
    const parentLp =
      Array.isArray(parentBlk.layerPath) && parentBlk.layerPath.length > 0
        ? parentBlk.layerPath
        : parentBlk.layer
        ? String(parentBlk.layer).split(".").map((s) => s.trim()).filter(Boolean)
        : [];
    const childLp =
      Array.isArray(b.layerPath) && b.layerPath.length > 0
        ? b.layerPath
        : b.layer
        ? String(b.layer).split(".").map((s) => s.trim()).filter(Boolean)
        : [];
    const mergedLp = parentLp.length > 0 ? [...parentLp, ...childLp] : childLp;
    const mergedLayer = mergedLp.length > 0 ? mergedLp.join(".") : b.layer ?? parentBlk.layer ?? null;
    const childHasOwnLayers = childLp.length > 0 || (b.layerTree?.children?.size ?? 0) > 0;
    const mergedLayerTree =
      parentLp.length > 0 && !childHasOwnLayers && parentBlk.layerTree
        ? parentBlk.layerTree
        : b.layerTree || parentBlk.layerTree;
    return {
      ...b,
      conditions: parentConds.length > 0 ? [...parentConds, ...childConds] : childConds,
      inKeyframes: Boolean(b.inKeyframes || parentBlk.inKeyframes),
      inStartingStyle: Boolean(b.inStartingStyle || parentBlk.inStartingStyle),
      layer: mergedLayer,
      layerPath: mergedLp,
      layerTree: mergedLayerTree,
    };
  };
  const scanCssStringLiteralFloor = (strStart, strEnd, scanOpts = {}) => {
    if (strEnd <= strStart) return [];
    const allowExternal = scanOpts.allowExternalFocus !== false;
    const extBlocks = allowExternal && Array.isArray(options.externalCssBlocks) ? options.externalCssBlocks : [];
    const extraSafety = Array.isArray(scanOpts.extraSafetyBlocks) ? scanOpts.extraSafetyBlocks : [];
    const rawLit = styleScan.nonStyleClean.slice(strStart, strEnd);
    const normLit = scanOpts.isJsString ? normalizeJsCssQuoteEscapesPreservingOffsets(rawLit) : rawLit;
    const cleanLit = blankCssCustomPropDeclsPreservingLines(stripRawCssCommentsPreservingLines(normLit));
    const encBlk = scanOpts.enclosingBlock || null;
    const rootSel = String(scanOpts.rootSelectorPrefix || encBlk?.resolvedSelector || encBlk?.selector || ".dsaf-styled-root").trim() || ".dsaf-styled-root";
    const WRAP_PRE = `${rootSel}{`;
    const rawCBlocks = extractCssRuleBlocks(`${WRAP_PRE}${cleanLit}}`);
    for (const blk of rawCBlocks) blk.bodyStart += strStart - WRAP_PRE.length;
    const cBlocks = encBlk ? rawCBlocks.map((blk) => inheritEnclosingBlockContext(blk, encBlk)) : rawCBlocks;
    if (scanOpts.inKeyframes) {
      for (const blk of cBlocks) blk.inKeyframes = true;
    }
    if (scanOpts.emitFindings === false) return cBlocks;
    const safetyAll = extraSafety.length > 0 ? [...cBlocks, ...extraSafety.filter((b) => !cBlocks.includes(b))] : cBlocks;
    const safeFocus = createFocusSafetyChecker(safetyAll, extBlocks);
    for (const blk of cBlocks) {
      const effSel = blk.resolvedSelector || blk.selector;
      checkCssDeclsFloor(blk.body, blk.bodyStart, effSel, blk, safeFocus);
    }
    return cBlocks;
  };
  const rebaseStyledBlocksOnto = (blocks, targetSel, parentBlk, interpOrder = null) => {
    const normTarget = String(targetSel || ".dsaf-styled-root").trim() || ".dsaf-styled-root";
    return (blocks || []).map((b) => {
      const origSel = String(b.resolvedSelector || b.selector || ".dsaf-styled-root");
      const rebasedSel =
        normTarget === ".dsaf-styled-root"
          ? origSel
          : origSel.replace(/\.dsaf-styled-root(?![a-zA-Z0-9_-])/g, normTarget);
      const nextBlk = { ...b, selector: rebasedSel, resolvedSelector: rebasedSel };
      if (typeof interpOrder === "number") nextBlk.docBodyStart = interpOrder;
      return inheritEnclosingBlockContext(nextBlk, parentBlk);
    });
  };
  return { scanJsStyleObjectSpan, extractCssInJsObjectGroup, emitCssInJsObjectGroupFindings, scanCssInJsObjectSpan, inheritEnclosingBlockContext, scanCssStringLiteralFloor, rebaseStyledBlocksOnto };
}

// Floor phase 5b helper: one CSS-in-JS tagged template (styled.x`...`, css`...`, keyframes`...`), including its
// interpolations, nested templates and the selectors of the styled component it extends.
function createCssTemplateScanner(styleScan) {
  const { VW_WIDTH_KEYS, allowJsxForFile, checkCssDeclsFloor, cleanComments, extractJsStyleExprValues, filePath, findings, inheritEnclosingBlockContext, options, rebaseStyledBlocksOnto, trimAttrExprSpan, unwrapStyledInterpolationExpr } = styleScan;
  const scanCssTemplateSpanFloor = (tr, scanOpts = {}) => {
    const visitedTpls = scanOpts._visitedTpls instanceof Set ? scanOpts._visitedTpls : new Set();
    if (visitedTpls.has(tr)) return [];
    visitedTpls.add(tr);
    const allowExternal = scanOpts.allowExternalFocus !== false;
    const extBlocks = allowExternal && Array.isArray(options.externalCssBlocks) ? options.externalCssBlocks : [];
    const extraSafety = Array.isArray(scanOpts.extraSafetyBlocks) ? scanOpts.extraSafetyBlocks : Array.isArray(tr.extraSafetyBlocks) ? tr.extraSafetyBlocks : [];
    const commentFreeRaw = stripCssCommentsInTemplatePreservingLines(styleScan.nonStyleClean.slice(tr.start, tr.end), allowJsxForFile);
    const innerChars = commentFreeRaw.split("");
    const tplExprMeta = [];
    const tplSpanRel = (tr.exprSpans || []).map(([s0, e0]) => [s0 - tr.start, e0 - tr.start]);
    const readDeclStaticSuffix = (fromRel) => {
      let k = fromRel;
      const parts = [];
      while (k < commentFreeRaw.length) {
        const c = commentFreeRaw[k];
        if (c === "{" || c === "}" || c === ";") break;
        const nestedSpan = tplSpanRel.find(([spS, spE]) => k === spS && spE > spS && commentFreeRaw[spS] === "$");
        if (nestedSpan) {
          parts.push("var(--_)");
          k = nestedSpan[1];
          continue;
        }
        parts.push(c);
        k++;
      }
      return parts.join("");
    };
    for (const [es, ee] of tr.exprSpans || []) {
      const sRel = es - tr.start;
      const eRel = ee - tr.start;
      if (commentFreeRaw[sRel] !== "$") continue;
      let lastDelim = sRel - 1;
      while (lastDelim >= 0 && innerChars[lastDelim] !== "{" && innerChars[lastDelim] !== "}" && innerChars[lastDelim] !== ";") {
        lastDelim--;
      }
      const segBefore = innerChars.slice(lastDelim + 1, sRel).join("");
      const inDeclVal = /^\s*(?:--[a-zA-Z0-9_-]+|[a-zA-Z][a-zA-Z0-9-]*)\s*:\s*(?!:|hover\b|focus\b|focus-visible\b|focus-within\b|active\b|disabled\b|visited\b|checked\b|has\(|is\(|where\(|not\()/i.test(
        segBefore
      );
      const nlRel = innerChars.indexOf("\n", sRel);
      const segEnd = nlRel === -1 || nlRel > eRel ? eRel : nlRel;
      maskRangePreservingLines(innerChars, sRel, eRel);
      if (inDeclVal) {
        const isBoxShadowDecl = /^\s*box-shadow\s*:/i.test(segBefore);
        const borderDeclM = !isBoxShadowDecl
          ? /^\s*border(?:-(?:inline-start|inline-end|block-start|block-end|top|right|bottom|left|inline|block))?(?:-(style|width|color))?\s*:/i.exec(
              segBefore
            )
          : null;
        const slotLen = segEnd - sRel;
        let tok = slotLen >= 8 ? "var(--_)" : slotLen >= 2 ? "$_" : "";
        if (isBoxShadowDecl || borderDeclM) {
          const rawDeclExpr = styleScan.nonStyleClean.slice(es + 2, ee - 1);
          const colonPos = segBefore.indexOf(":");
          const staticPrefix = colonPos >= 0 ? segBefore.slice(colonPos + 1) : "";
          const staticSuffix = readDeclStaticSuffix(eRel);
          const unitFollows = /^(?:px|rem|em|pt|pc|in|cm|mm|q|vw|vh|vmin|vmax|svw|svh|lvw|lvh|dvw|dvh|ch|ex|cap|ic|lh|rlh|vi|vb|%)(?![a-zA-Z0-9_-])/i.test(
            staticSuffix
          );
          const stItems = [];
          let hasNonFocusFalsy = false;
          for (const { expr, offset } of unwrapStyledInterpolationExpr(rawDeclExpr, es + 2)) {
            const { values, hasNonFocusCondFalsy } = extractJsStyleExprValues(expr, offset, null, { forCssBody: true });
            if (hasNonFocusCondFalsy) hasNonFocusFalsy = true;
            for (const it of values) {
              const tv = String(it.val || "").trim();
              if (tv) stItems.push({ val: tv, focusBranch: it.focusBranch || "none" });
            }
          }
          if (isBoxShadowDecl) {
            const isBsZeroLen = (v) => STATIC_ZERO_CSS_LEN_SIGNED_RE.test(v);
            const isBsNumLen = (v) => STATIC_NUM_CSS_LEN_SIGNED_RE.test(v);
            const isBsValVisible = (v) => {
              const full = `${staticPrefix}${v}${staticSuffix}`.replace(/!\s*important\b/gi, "").trim();
              return Boolean(
                full &&
                  !/^(?:none|0|initial|inherit|unset)$/i.test(full) &&
                  splitTopLevelCommas(full).some((ly) => isBoxShadowLayerVisible(ly))
              );
            };
            const hasFocusedVisBs = stItems.some((it) => it.focusBranch === "focused" && isBsValVisible(it.val));
            const activeItems = hasFocusedVisBs ? stItems.filter((it) => it.focusBranch !== "unfocused") : stItems;
            const activeVals = activeItems.map((it) => it.val);
            const isStandaloneVal = staticPrefix.trim() === "" && staticSuffix.trim() === "";
            const hasCondFalsyActive = hasNonFocusFalsy && !hasFocusedVisBs;
            if (activeVals.length > 0 && activeVals.every(isBsNumLen)) {
              if (hasCondFalsyActive || activeVals.some(isBsZeroLen)) {
                tok = !unitFollows && slotLen >= 3 ? "0px" : slotLen >= 1 ? "0" : "";
              } else {
                tok = !unitFollows && slotLen >= 3 ? "2px" : slotLen >= 1 ? "2" : "";
              }
            } else if (isStandaloneVal && (hasCondFalsyActive || activeVals.some((v) => !isBsValVisible(v)))) {
              tok = slotLen >= 4 ? "none" : !unitFollows && slotLen >= 3 ? "0px" : slotLen >= 1 ? "0" : "";
            } else if (
              hasCondFalsyActive ||
              activeVals.some((v) => isBsZeroLen(v) || !isBsValVisible(v))
            ) {
              if (
                activeVals.some(
                  (v) => /^(?:transparent|none|initial|inherit|unset)$/i.test(v) || hasZeroAlphaColor(v)
                )
              ) {
                tok =
                  slotLen >= 11
                    ? "transparent"
                    : slotLen >= 5
                    ? "#0000"
                    : !unitFollows && slotLen >= 3
                    ? "0px"
                    : slotLen >= 1
                    ? "0"
                    : "";
              } else {
                tok = !unitFollows && slotLen >= 3 ? "0px" : slotLen >= 1 ? "0" : "";
              }
            } else if (/(?:width|size|spread|blur|radius|offset)\b/i.test(rawDeclExpr) && slotLen >= 3) {
              tok = "$_l";
            }
          } else if (borderDeclM) {
            const bPropLower = borderDeclM[1] ? `border-${borderDeclM[1].toLowerCase()}` : "border";
            const isBValVis = (v) =>
              classifyBorderDecl(bPropLower, `${staticPrefix}${v}${staticSuffix}`).state === "visible";
            const hasFocusedVisB = stItems.some((it) => it.focusBranch === "focused" && isBValVis(it.val));
            const activeBItems = hasFocusedVisB ? stItems.filter((it) => it.focusBranch !== "unfocused") : stItems;
            const hasCondFalsyActive = hasNonFocusFalsy && !hasFocusedVisB;
            const hasInvBorder =
              activeBItems.some((it) => !isBValVis(it.val)) || (hasCondFalsyActive && !isBValVis(""));
            if (hasInvBorder) {
              if (bPropLower === "border-width") {
                tok = !unitFollows && slotLen >= 3 ? "0px" : slotLen >= 1 ? "0" : "";
              } else if (bPropLower === "border-color") {
                tok = slotLen >= 11 ? "transparent" : slotLen >= 5 ? "#0000" : slotLen >= 4 ? "none" : "";
              } else {
                tok = slotLen >= 4 ? "none" : slotLen >= 1 ? "0" : "";
              }
            }
          }
        }
        for (let k = 0; k < tok.length; k++) innerChars[sRel + k] = tok[k];
      }
      tplExprMeta.push({ es, ee, sRel, eRel, inDeclVal });
    }
    const encBlk = scanOpts.enclosingBlock || tr.enclosingBlock || null;
    const rootSel = String(scanOpts.rootSelectorPrefix || encBlk?.resolvedSelector || encBlk?.selector || ".dsaf-styled-root").trim() || ".dsaf-styled-root";
    const WRAP_PRE = `${rootSel}{`;
    const commentFreeTpl = normalizeJsCssQuoteEscapesPreservingOffsets(innerChars.join(""));
    const wrapped = `${WRAP_PRE}${commentFreeTpl}}`;
    const rawCBlocks = extractCssRuleBlocks(wrapped);
    for (const blk of rawCBlocks) blk.bodyStart += tr.start - WRAP_PRE.length;
    const cBlocks = encBlk ? rawCBlocks.map((blk) => inheritEnclosingBlockContext(blk, encBlk)) : rawCBlocks;
    if (tr.inKeyframes || scanOpts.inKeyframes) {
      for (const blk of cBlocks) blk.inKeyframes = true;
    }
    const findContainingTplBlock = (sRelPos) => {
      const absPos = tr.start + sRelPos;
      let best = null;
      for (const b of cBlocks) {
        const relBodyEnd = b.bodyStart + b.body.length;
        if (absPos >= b.bodyStart && absPos <= relBodyEnd && (!best || b.body.length <= best.body.length)) {
          best = b;
        }
      }
      return best || cBlocks[0] || inheritEnclosingBlockContext({ selector: rootSel, resolvedSelector: rootSel, body: "", bodyStart: tr.start, inKeyframes: Boolean(tr.inKeyframes || scanOpts.inKeyframes), inStartingStyle: false }, encBlk);
    };
    const interpSafetyBlocks = [];
    for (const meta of tplExprMeta) {
      if (meta.inDeclVal) continue;
      const rawExpr = styleScan.nonStyleClean.slice(meta.es + 2, meta.ee - 1);
      const containingBlk = findContainingTplBlock(meta.sRel);
      const effSel = containingBlk.resolvedSelector || containingBlk.selector;
      const unwrapped = unwrapStyledInterpolationExpr(rawExpr, meta.es + 2);
      if (unwrapped.length !== 1) continue;
      const [ul, ur] = trimAttrExprSpan(styleScan.nonStyleClean, unwrapped[0].offset, unwrapped[0].offset + unwrapped[0].expr.length);
      const identExpr = unwrapped[0].expr.trim();
      const varBinding = /^[A-Za-z_$][\w$]*$/.test(identExpr) ? styleScan.resolveStyledVarBefore(identExpr, tr.outerStart) : null;
      const tplMatchList = styleScan.getTplSearch().byEndPlus1.get(ur);
      const childTr =
        (tplMatchList
          ? tplMatchList.find((r) => r !== tr && r !== scanOpts._skipTpl && !visitedTpls.has(r) && r.outerStart === ul)
          : null) || (varBinding?.tr && varBinding.tr !== tr && varBinding.tr !== scanOpts._skipTpl && !visitedTpls.has(varBinding.tr) ? varBinding.tr : null);
      const computeInterpOrder = () => {
        const absPos = tr.start + meta.sRel;
        const relInBlk = absPos - (containingBlk.bodyStart || tr.start);
        const tailInBlk = relInBlk >= 0 ? (containingBlk.body || "").slice(relInBlk) : "";
        if (/\boutline(?:-(?:style|width|color))?\s*:/i.test(tailInBlk)) {
          const blkBaseOrd = typeof containingBlk.docBodyStart === "number" ? containingBlk.docBodyStart : containingBlk.bodyStart ?? absPos;
          return blkBaseOrd - 1;
        }
        return absPos;
      };
      if (childTr) {
        const childBlocks = scanCssTemplateSpanFloor(childTr, { emitFindings: false, _visitedTpls: visitedTpls, _skipTpl: scanOpts._skipTpl });
        interpSafetyBlocks.push(...rebaseStyledBlocksOnto(childBlocks, effSel, containingBlk, computeInterpOrder()));
        continue;
      }
      const childPc =
        styleScan.getPendingCallsByEnd().get(ur)?.find((pcItem) => pcItem.callStart === ul) ||
        varBinding?.pc ||
        null;
      if (childPc) {
        const callBlocks = styleScan.scanCssInJsCallArgs(
          childPc.argsStart,
          childPc.argsEnd,
          Boolean(tr.inKeyframes || scanOpts.inKeyframes || childPc.isKeyframesCall),
          [],
          allowExternal,
          { emitFindings: false }
        );
        interpSafetyBlocks.push(...rebaseStyledBlocksOnto(callBlocks, effSel, containingBlk, computeInterpOrder()));
        continue;
      }
      if (!/(?<![a-zA-Z0-9_$.])(?:styled(?:\.[a-zA-Z0-9_$]+|\s*\()|css\s*(?:\(|`)|createGlobalStyle\s*(?:\(|`)|keyframes\s*(?:\(|`))/.test(rawExpr)) {
        const { values, hasConditionalFalsy } = extractJsStyleExprValues(unwrapped[0].expr, unwrapped[0].offset, null);
        if (!hasConditionalFalsy && values.length === 1 && !values[0].underCond) {
          const itemVal = values[0];
          if (itemVal.val && (itemVal.val.includes(":") || /@apply\b/i.test(itemVal.val))) {
            const cleanLit = blankCssCustomPropDeclsPreservingLines(
              stripRawCssCommentsPreservingLines(normalizeJsCssQuoteEscapesPreservingOffsets(itemVal.val))
            );
            if (/\{/.test(cleanLit)) {
              const subPre = `${effSel}{`;
              const rawSubBlocks = extractCssRuleBlocks(`${subPre}${cleanLit}}`);
              for (const sb of rawSubBlocks) sb.bodyStart += itemVal.offset - subPre.length;
              interpSafetyBlocks.push(...rawSubBlocks.map((sb) => inheritEnclosingBlockContext(sb, containingBlk)));
            } else {
              interpSafetyBlocks.push({
                ...containingBlk,
                selector: effSel,
                resolvedSelector: effSel,
                body: cleanLit,
                bodyStart: tr.start + meta.sRel,
              });
            }
          }
        }
      }
    }
    const ownAndInterpBlocks = [...cBlocks, ...interpSafetyBlocks];
    if (scanOpts.emitFindings === false) return ownAndInterpBlocks;
    const safetyAll = extraSafety.length > 0 ? [...ownAndInterpBlocks, ...extraSafety.filter((b) => !ownAndInterpBlocks.includes(b))] : ownAndInterpBlocks;
    const safeFocus = createFocusSafetyChecker(safetyAll, extBlocks);
    for (const blk of cBlocks) {
      const effSel = blk.resolvedSelector || blk.selector;
      checkCssDeclsFloor(blk.body, blk.bodyStart, effSel, blk, safeFocus);
    }
    for (const meta of tplExprMeta) {
      const rawExpr = styleScan.nonStyleClean.slice(meta.es + 2, meta.ee - 1);
      const containingBlk = findContainingTplBlock(meta.sRel);
      const effSel = containingBlk.resolvedSelector || containingBlk.selector;
      if (meta.inDeclVal) {
        let declStart = meta.sRel - 1;
        while (declStart >= 0 && commentFreeTpl[declStart] !== "{" && commentFreeTpl[declStart] !== "}" && commentFreeTpl[declStart] !== ";") {
          declStart--;
        }
        let declEnd = meta.eRel;
        while (declEnd < commentFreeTpl.length && commentFreeTpl[declEnd] !== "{" && commentFreeTpl[declEnd] !== "}" && commentFreeTpl[declEnd] !== ";") {
          declEnd++;
        }
        const preDecl = commentFreeTpl.slice(declStart + 1, meta.sRel);
        const colIdx = preDecl.indexOf(":");
        if (colIdx === -1) continue;
        const propName = preDecl.slice(0, colIdx).trim().toLowerCase();
        if (!propName || propName.startsWith("--")) continue;
        const staticPrefix = preDecl.slice(colIdx + 1);
        const staticSuffix = commentFreeTpl.slice(meta.eRel, declEnd);
        const isTransProp = propName === "transition" || propName === "transition-property";
        const isWidthProp = VW_WIDTH_KEYS.has(propName);
        const cssOutlineProp = normalizeOutlineCssProp(propName);
        if (!isTransProp && !isWidthProp && (!cssOutlineProp || containingBlk.inKeyframes)) continue;
        const staticPlaceholderVal = `${staticPrefix} var(--_) ${staticSuffix}`;
        const staticTransAll = isTransProp && cssTransitionTargetsAll(staticPlaceholderVal, propName === "transition");
        const staticLayoutTrans = isTransProp && /(?<![a-zA-Z0-9_$-])(width|height|top|left)(?![a-zA-Z0-9_-])/i.test(stripCssParens(staticPlaceholderVal));
        const static100vw = isWidthProp && cssValueHas100vw(staticPlaceholderVal);
        const staticInvOutline = Boolean(cssOutlineProp) && classifyOutlineDecl(cssOutlineProp, staticPlaceholderVal).state === "invisible";
        for (const { expr, offset } of unwrapStyledInterpolationExpr(rawExpr, meta.es + 2)) {
          const { values, condHasVisibleOutline } = extractJsStyleExprValues(expr, offset, cssOutlineProp);
          const effectiveCondHasVisibleOutline =
            condHasVisibleOutline ||
            (Boolean(cssOutlineProp) &&
              values.some(
                (v) =>
                  v.focusBranch === "focused" &&
                  classifyOutlineDecl(cssOutlineProp, `${staticPrefix}${v.val}${staticSuffix}`).state === "visible"
              ));
          for (const item of values) {
            const composedVal = `${staticPrefix}${item.val}${staticSuffix}`;
            if (isTransProp) {
              const strippedTrans = stripCssParens(composedVal);
              if (!staticTransAll && cssTransitionTargetsAll(composedVal, propName === "transition")) {
                findings.push({
                  file: filePath,
                  line: offsetToLine(cleanComments, item.offset),
                  ruleId: "dsaf/no-transition-all",
                  tier: "floor",
                  severity: "error",
                  message: `Disallowed inline style \`transition: ${composedVal.trim()}\`; transition explicit composited properties instead.`,
                });
              }
              const lHit = !staticLayoutTrans ? /(?<![a-zA-Z0-9_$-])(width|height|top|left)(?![a-zA-Z0-9_-])/i.exec(strippedTrans) : null;
              if (lHit) {
                findings.push({
                  file: filePath,
                  line: offsetToLine(cleanComments, item.offset),
                  ruleId: "dsaf/no-layout-transition",
                  tier: "floor",
                  severity: "error",
                  message: `Disallowed layout transition on \`${lHit[1]}\`; animate \`transform\` or \`opacity\`.`,
                });
              }
            } else if (isWidthProp && !static100vw) {
              if (cssValueHas100vw(composedVal)) {
                findings.push({
                  file: filePath,
                  line: offsetToLine(cleanComments, item.offset),
                  ruleId: "dsaf/no-100vw",
                  tier: "floor",
                  severity: "error",
                  message: "Disallowed `100vw` width; use `100%` with `overflow-x: clip` to prevent scrollbar overflow.",
                });
              }
            } else if (cssOutlineProp && !staticInvOutline) {
              if (item.focusBranch === "unfocused" && effectiveCondHasVisibleOutline && classifyOutlineDecl(cssOutlineProp, composedVal).state === "invisible") {
                continue;
              }
              if (classifyOutlineDecl(cssOutlineProp, composedVal).state === "invisible") {
                const rawBody = containingBlk.body || "";
                const relDeclStart = tr.start + declStart + 1 - (containingBlk.bodyStart || tr.start);
                const relDeclEnd = tr.start + declEnd - (containingBlk.bodyStart || tr.start);
                const evalBody =
                  relDeclStart >= 0 && relDeclEnd <= rawBody.length && relDeclStart <= relDeclEnd
                    ? `${rawBody.slice(0, relDeclStart)}${propName}: ${composedVal}${rawBody.slice(relDeclEnd)}`
                    : `${propName}: ${composedVal};`;
                const evalBlk = { ...containingBlk, body: evalBody };
                const borderSupp = safeFocus.getBorderSuppression ? safeFocus.getBorderSuppression(effSel, evalBlk) : {};
                if (!hasVisibleFocusIndicator(evalBody, effSel, borderSupp) && !safeFocus(effSel, evalBlk)) {
                  findings.push({
                    file: filePath,
                    line: offsetToLine(cleanComments, item.offset),
                    ruleId: "dsaf/no-outline-none-naked",
                    tier: "floor",
                    severity: "error",
                    message: `Focus \`${cssOutlineProp}: ${composedVal.trim()}\` on \`${effSel}\` without visible focus ring/border replacement.`,
                  });
                }
              }
            }
          }
        }
      } else if (!/(?<![a-zA-Z0-9_$.])(?:styled(?:\.[a-zA-Z0-9_$]+|\s*\()|css\s*(?:\(|`)|createGlobalStyle\s*(?:\(|`)|keyframes\s*(?:\(|`))/.test(rawExpr)) {
        for (const { expr, offset } of unwrapStyledInterpolationExpr(rawExpr, meta.es + 2)) {
          const { values } = extractJsStyleExprValues(expr, offset, null);
          for (const item of values) {
            if (!item.val || (!item.val.includes(":") && !/@apply\b/i.test(item.val))) continue;
            const cleanLit = blankCssCustomPropDeclsPreservingLines(
              stripRawCssCommentsPreservingLines(normalizeJsCssQuoteEscapesPreservingOffsets(item.val))
            );
            if (/\{/.test(cleanLit)) {
              const subPre = `${effSel}{`;
              const rawSubBlocks = extractCssRuleBlocks(`${subPre}${cleanLit}}`);
              for (const sb of rawSubBlocks) sb.bodyStart += item.offset - subPre.length;
              const subBlocks = rawSubBlocks.map((sb) => inheritEnclosingBlockContext(sb, containingBlk));
              const subSafeFocus = createFocusSafetyChecker(
                [...safetyAll, ...subBlocks],
                extBlocks
              );
              for (const sb of subBlocks) {
                const sbSel = sb.resolvedSelector || sb.selector;
                checkCssDeclsFloor(sb.body, sb.bodyStart, sbSel, sb, subSafeFocus);
              }
            } else {
              const rawBody = containingBlk.body || "";
              const relStart = tr.start + meta.sRel - (containingBlk.bodyStart ?? tr.start);
              const relEnd = tr.start + meta.eRel - (containingBlk.bodyStart ?? tr.start);
              const evalBody =
                relStart >= 0 && relEnd <= rawBody.length && relStart <= relEnd
                  ? `${rawBody.slice(0, relStart)};\n${cleanLit};\n${rawBody.slice(relEnd)}`
                  : `${rawBody};\n${cleanLit};`;
              const evalBlk = { ...containingBlk, body: evalBody, _origBlk: containingBlk };
              checkCssDeclsFloor(cleanLit, item.offset, effSel, evalBlk, safeFocus, { focusContextBody: evalBody });
            }
          }
        }
      }
    }
    return ownAndInterpBlocks;
  };

  return { scanCssTemplateSpanFloor };
}

// Floor phase 5b helpers: the arguments of styled(...)/css(...) calls (object literals, arrow returns, ternary
// branches, nested templates) and the top-level expression splitters they use.
function createCssInJsCallScanner(styleScan) {
  const { emitCssInJsObjectGroupFindings, extractCssInJsObjectGroup, extractJsBlockReturnSpans, findBal, rebaseStyledBlocksOnto, scanCssInJsObjectSpan, scanCssStringLiteralFloor, scanCssTemplateSpanFloor, stripTrailingTsCastEnd, trimAttrExprSpan } = styleScan;
  const splitCommaTop = (str, lStart, lEnd) => {
    const parts = [];
    let partStart = lStart;
    let p = 0, b = 0, br = 0, q = null, lastSig = "";
    const parenStack = [];
    for (let k = lStart; k < lEnd; k++) {
      const c = str[k];
      if (q) {
        if (c === "\\" && k + 1 < lEnd) { k++; continue; }
        if (q === "`" && c === "$" && k + 1 < lEnd && str[k + 1] === "{") {
          const se = findBal(str, k + 1, "{", "}");
          if (se === -1 || se >= lEnd) break;
          k = se;
          lastSig = "}";
          continue;
        }
        if (c === q || (q !== "`" && c === "\n")) { q = null; lastSig = c; }
        continue;
      }
      const reEnd = skipJsRegexInExpr(str, k, lastSig, lStart);
      if (reEnd !== -1 && reEnd <= lEnd) { k = reEnd - 1; lastSig = "/"; continue; }
      if (c === '"' || c === "'" || c === "`") q = c;
      else if (c === "(") {
        parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(str.slice(Math.max(lStart, k - 16), k)));
        lastSig = "(";
        p++;
      } else if (c === ")") {
        lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
        p = Math.max(0, p - 1);
      } else if (c === "[") { b++; lastSig = c; }
      else if (c === "]") { b = Math.max(0, b - 1); lastSig = c; }
      else if (c === "{") { br++; lastSig = c; }
      else if (c === "}") { br = Math.max(0, br - 1); lastSig = c; }
      else if (c === "," && p === 0 && b === 0 && br === 0) {
        parts.push([partStart, k]);
        partStart = k + 1;
        lastSig = c;
      } else if (!/\s/.test(c)) lastSig = c;
    }
    parts.push([partStart, lEnd]);
    return parts;
  };
  const scanTopObjectLiterals = (str, lStart, lEnd) => {
    let foundObj = false;
    let q = null, lastSig = "";
    const parenStack = [];
    for (let k = lStart; k < lEnd; k++) {
      const c = str[k];
      if (q) {
        if (c === "\\" && k + 1 < lEnd) { k++; continue; }
        if (q === "`" && c === "$" && k + 1 < lEnd && str[k + 1] === "{") {
          const se = findBal(str, k + 1, "{", "}");
          if (se === -1 || se >= lEnd) break;
          k = se;
          lastSig = "}";
          continue;
        }
        if (c === q || (q !== "`" && c === "\n")) { q = null; lastSig = c; }
        continue;
      }
      const reEnd = skipJsRegexInExpr(str, k, lastSig, lStart);
      if (reEnd !== -1 && reEnd <= lEnd) { k = reEnd - 1; lastSig = "/"; continue; }
      if (c === '"' || c === "'" || c === "`") q = c;
      else if (c === "(") {
        parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(str.slice(Math.max(lStart, k - 16), k)));
        lastSig = "(";
      } else if (c === ")") {
        lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
      } else if (c === "{") {
        const closeB = findBal(str, k, "{", "}");
        if (closeB !== -1 && closeB < lEnd) {
          if (
            !styleScan.isAlreadyScannedStyledSpan(k, closeB + 1) &&
            !someIntervalContaining(styleScan.getPendingCallsTree(), k, closeB + 1, () => true)
          ) {
            scanCssInJsObjectSpan(k + 1, closeB);
            foundObj = true;
          }
          k = closeB;
          lastSig = "}";
        } else {
          lastSig = "{";
        }
      } else if (!/\s/.test(c)) lastSig = c;
    }
    return foundObj;
  };
  const findTopLevelTernarySpan = (str, lo, hi) => {
    let p = 0, b = 0, br = 0, td = 0, q = null, lastSig = "";
    let qPos = -1, colPos = -1;
    const parenStack = [];
    for (let k = lo; k < hi; k++) {
      const c = str[k];
      if (q) {
        if (c === "\\" && k + 1 < hi) { k++; continue; }
        if (q === "`" && c === "$" && k + 1 < hi && str[k + 1] === "{") {
          const se = findBal(str, k + 1, "{", "}");
          if (se === -1 || se >= hi) break;
          k = se;
          lastSig = "}";
          continue;
        }
        if (c === q || (q !== "`" && c === "\n")) { q = null; lastSig = c; }
        continue;
      }
      const reEnd = skipJsRegexInExpr(str, k, lastSig, lo);
      if (reEnd !== -1 && reEnd <= hi) { k = reEnd - 1; lastSig = "/"; continue; }
      if (c === '"' || c === "'" || c === "`") q = c;
      else if (c === "(") {
        parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(str.slice(Math.max(lo, k - 16), k)));
        p++;
        lastSig = "(";
      } else if (c === ")") {
        lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
        p = Math.max(0, p - 1);
      } else if (c === "[") { b++; lastSig = c; }
      else if (c === "]") { b = Math.max(0, b - 1); lastSig = c; }
      else if (c === "{") { br++; lastSig = c; }
      else if (c === "}") { br = Math.max(0, br - 1); lastSig = c; }
      else if (p === 0 && b === 0 && br === 0) {
        if (c === "?" && str[k + 1] !== "?" && str[k + 1] !== ".") {
          if (qPos === -1) qPos = k;
          td++;
          lastSig = c;
        } else if (c === ":" && td > 0) {
          td--;
          if (td === 0 && colPos === -1) {
            colPos = k;
            return { qPos, colPos };
          }
          lastSig = c;
        } else if (!/\s/.test(c)) {
          lastSig = c;
        }
      } else if (!/\s/.test(c)) {
        lastSig = c;
      }
    }
    return null;
  };
  const splitTopLevelExprBranches = (str, sStart, sEnd) => {
    let p = 0, b = 0, br = 0, td = 0, q = null, lastSig = "";
    let qPos = -1, colPos = -1;
    const logicSplits = [];
    const parenStack = [];
    for (let k = sStart; k < sEnd; k++) {
      const c = str[k];
      if (q) {
        if (c === "\\" && k + 1 < sEnd) { k++; continue; }
        if (q === "`" && c === "$" && k + 1 < sEnd && str[k + 1] === "{") {
          const se = findBal(str, k + 1, "{", "}");
          if (se === -1 || se >= sEnd) break;
          k = se;
          lastSig = "}";
          continue;
        }
        if (c === q || (q !== "`" && c === "\n")) { q = null; lastSig = c; }
        continue;
      }
      const reEnd = skipJsRegexInExpr(str, k, lastSig, sStart);
      if (reEnd !== -1 && reEnd <= sEnd) { k = reEnd - 1; lastSig = "/"; continue; }
      if (c === '"' || c === "'" || c === "`") q = c;
      else if (c === "(") {
        parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(str.slice(Math.max(sStart, k - 16), k)));
        p++;
        lastSig = "(";
      } else if (c === ")") {
        lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
        p = Math.max(0, p - 1);
      } else if (c === "[") { b++; lastSig = c; }
      else if (c === "]") { b = Math.max(0, b - 1); lastSig = c; }
      else if (c === "{") { br++; lastSig = c; }
      else if (c === "}") { br = Math.max(0, br - 1); lastSig = c; }
      else if (p === 0 && b === 0 && br === 0) {
        if (c === "?" && str[k + 1] !== "?" && str[k + 1] !== ".") {
          if (qPos === -1) qPos = k;
          td++;
          lastSig = c;
        } else if (c === ":" && td > 0) {
          td--;
          if (td === 0 && colPos === -1) colPos = k;
          lastSig = c;
        } else if (td === 0 && ((c === "&" && str[k + 1] === "&") || (c === "|" && str[k + 1] === "|") || (c === "?" && str[k + 1] === "?"))) {
          logicSplits.push(k);
          k++;
          lastSig = c;
        } else if (!/\s/.test(c)) {
          lastSig = c;
        }
      } else if (!/\s/.test(c)) {
        lastSig = c;
      }
    }
    if (qPos !== -1 && colPos !== -1) {
      const tArms = [[qPos + 1, colPos]];
      let tCur = colPos + 1;
      while (tCur < sEnd) {
        while (tCur < sEnd && /\s/.test(str[tCur])) tCur++;
        if (tCur >= sEnd) break;
        const nextT = findTopLevelTernarySpan(str, tCur, sEnd);
        if (!nextT) {
          tArms.push([tCur, sEnd]);
          break;
        }
        tArms.push([nextT.qPos + 1, nextT.colPos]);
        tCur = nextT.colPos + 1;
      }
      return tArms;
    }
    if (logicSplits.length > 0) {
      const segs = [];
      let segS = sStart;
      for (const opIdx of logicSplits) {
        segs.push([segS, opIdx]);
        segS = opIdx + 2;
      }
      segs.push([segS, sEnd]);
      return segs;
    }
    return null;
  };
  const findTopLevelArrowInSpan = (str, sStart, sEnd) => {
    let p = 0, b = 0, br = 0, q = null, lastSig = "";
    const parenStack = [];
    for (let k = sStart; k < sEnd - 1; k++) {
      const c = str[k];
      if (q) {
        if (c === "\\" && k + 1 < sEnd) { k++; continue; }
        if (q === "`" && c === "$" && k + 1 < sEnd && str[k + 1] === "{") {
          const se = findBal(str, k + 1, "{", "}");
          if (se === -1 || se >= sEnd) break;
          k = se;
          lastSig = "}";
          continue;
        }
        if (c === q || (q !== "`" && c === "\n")) { q = null; lastSig = c; }
        continue;
      }
      const reArrow = skipJsRegexInExpr(str, k, lastSig, sStart);
      if (reArrow !== -1 && reArrow <= sEnd) { k = reArrow - 1; lastSig = "/"; continue; }
      if (c === '"' || c === "'" || c === "`") q = c;
      else if (c === "(") {
        parenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(str.slice(Math.max(sStart, k - 16), k)));
        lastSig = "(";
        p++;
      } else if (c === ")") {
        lastSig = parenStack.length > 0 && parenStack.pop() ? "control)" : ")";
        p = Math.max(0, p - 1);
      } else if (c === "[") { b++; lastSig = c; }
      else if (c === "]") { b = Math.max(0, b - 1); lastSig = c; }
      else if (c === "{") { br++; lastSig = c; }
      else if (c === "}") { br = Math.max(0, br - 1); lastSig = c; }
      else if (p === 0 && b === 0 && br === 0 && c === "=" && str[k + 1] === ">") {
        return k;
      } else if (!/\s/.test(c)) lastSig = c;
    }
    return -1;
  };
  const scanCssInJsCallArgs = (argsStart, argsEnd, inKeyframes = false, inheritedSafeBlocks = [], allowExternalFocus = true, scanOpts = {}, depth = 0) => {
    if (depth > 64) return scanOpts.emitFindings === false ? [] : undefined;
    const items = [];
    const subScopes = [];
    const fallbackStyledCalls = [];
    const collectComposedItems = (aStart, aEnd, isUnconditional, itemDepth = 0) => {
      if (itemDepth > 64) return;
      const [l, r] = trimAttrExprSpan(styleScan.nonStyleClean, aStart, aEnd);
      if (l >= r) return;
      const arrowIdx = findTopLevelArrowInSpan(styleScan.nonStyleClean, l, r);
      if (arrowIdx !== -1) {
        let bl = arrowIdx + 2;
        let br = r;
        let bodyWrapped = false;
        while (true) {
          while (true) {
            while (bl < br && /\s/.test(styleScan.nonStyleClean[bl])) bl++;
            while (br > bl && /\s/.test(styleScan.nonStyleClean[br - 1])) br--;
            if (bl < br && styleScan.nonStyleClean[bl] === "(" && styleScan.nonStyleClean[br - 1] === ")" && findBal(styleScan.nonStyleClean, bl, "(", ")") === br - 1) {
              bl++;
              br--;
              bodyWrapped = true;
              continue;
            }
            break;
          }
          const nextR = stripTrailingTsCastEnd(styleScan.nonStyleClean, bl, br);
          if (nextR !== br) { br = nextR; continue; }
          break;
        }
        if (bl < br && styleScan.nonStyleClean[bl] === "{" && findBal(styleScan.nonStyleClean, bl, "{", "}") === br - 1 && !bodyWrapped) {
          for (const [rs, re] of extractJsBlockReturnSpans(styleScan.nonStyleClean, bl + 1, br - 1)) {
            subScopes.push([rs, re]);
          }
        } else {
          collectComposedItems(arrowIdx + 2, r, isUnconditional, itemDepth + 1);
        }
        return;
      }
      const tplExactList = styleScan.getTplSearch().byEndPlus1.get(r);
      const matchedStyledTpl = tplExactList
        ? tplExactList.find((tr) => tr.outerStart >= l && /^\s*$/.test(styleScan.nonStyleClean.slice(l, tr.outerStart)))
        : null;
      if (matchedStyledTpl) {
        items.push({ kind: "styledTpl", tr: matchedStyledTpl, unconditional: isUnconditional });
        return;
      }
      const callExactList = styleScan.getPendingCallsByEnd().get(r);
      const matchedStyledCall = callExactList
        ? callExactList.find((pcItem) => pcItem.callStart >= l && /^\s*$/.test(styleScan.nonStyleClean.slice(l, pcItem.callStart)))
        : null;
      if (matchedStyledCall) {
        if ((scanOpts.emitFindings === false || !styleScan.scannedStyledCalls.has(matchedStyledCall)) && !styleScan.isInsideTemplateStaticCss(matchedStyledCall.callStart, matchedStyledCall.callEnd)) {
          items.push({ kind: "styledCall", pc: matchedStyledCall, unconditional: isUnconditional });
        }
        return;
      }
      if (styleScan.nonStyleClean[l] === "{" && findBal(styleScan.nonStyleClean, l, "{", "}") === r - 1) {
        if (scanOpts.emitFindings === false || !styleScan.isAlreadyScannedStyledSpan(l, r)) {
          items.push({ kind: "obj", start: l + 1, end: r - 1, unconditional: isUnconditional });
        }
        return;
      }
      if (styleScan.nonStyleClean[l] === "[" && findBal(styleScan.nonStyleClean, l, "[", "]") === r - 1) {
        for (const [es, ee] of splitCommaTop(styleScan.nonStyleClean, l + 1, r - 1)) {
          collectComposedItems(es, ee, isUnconditional, itemDepth + 1);
        }
        return;
      }
      if ((styleScan.nonStyleClean[l] === '"' || styleScan.nonStyleClean[l] === "'") && r - l >= 2 && styleScan.nonStyleClean[r - 1] === styleScan.nonStyleClean[l]) {
        let ek = l + 1;
        let closedAtR = false;
        while (ek < r) {
          if (styleScan.nonStyleClean[ek] === "\\" && ek + 1 < r) { ek += 2; continue; }
          if (styleScan.nonStyleClean[ek] === styleScan.nonStyleClean[l]) { closedAtR = ek === r - 1; break; }
          if (styleScan.nonStyleClean[ek] === "\n") break;
          ek++;
        }
        if (closedAtR) {
          items.push({ kind: "cssStr", isTemplate: false, start: l + 1, end: r - 1, exprSpans: [], inKeyframes, unconditional: isUnconditional });
          return;
        }
      }
      if (styleScan.nonStyleClean[l] === "`" && r - l >= 2 && styleScan.nonStyleClean[r - 1] === "`") {
        let ti = l + 1;
        const exprSpans = [];
        let tEnd = -1;
        while (ti < r) {
          const tc = styleScan.nonStyleClean[ti];
          if (tc === "\\" && ti + 1 < r) { ti += 2; continue; }
          if (tc === "$" && ti + 1 < r && styleScan.nonStyleClean[ti + 1] === "{") {
            const eEnd = findBal(styleScan.nonStyleClean, ti + 1, "{", "}");
            if (eEnd === -1 || eEnd >= r) break;
            exprSpans.push([ti, eEnd + 1]);
            ti = eEnd + 1;
            continue;
          }
          if (tc === "`") { tEnd = ti; break; }
          ti++;
        }
        if (tEnd === r - 1) {
          if (!styleScan.isAlreadyScannedStyledSpan(l, r)) {
            items.push({ kind: "cssStr", isTemplate: true, start: l + 1, end: tEnd, exprSpans, inKeyframes, unconditional: isUnconditional });
          }
          return;
        }
      }
      const branches = splitTopLevelExprBranches(styleScan.nonStyleClean, l, r);
      if (branches) {
        for (const [bs, be] of branches) subScopes.push([bs, be]);
        return;
      }
      if (!styleScan.hasStyledObjCallCovering(l, r)) {
        scanTopObjectLiterals(styleScan.nonStyleClean, l, r);
        if (scanOpts.emitFindings !== false) {
          const callsInRange = [];
          let pLo = 0;
          let pHi = styleScan.pendingStyledCalls.length;
          while (pLo < pHi) {
            const mid = (pLo + pHi) >>> 1;
            if (styleScan.pendingStyledCalls[mid].callStart < l) pLo = mid + 1;
            else pHi = mid;
          }
          for (let pi = pLo; pi < styleScan.pendingStyledCalls.length; pi++) {
            const pcItem = styleScan.pendingStyledCalls[pi];
            if (pcItem.callStart > r) break;
            if (
              pcItem.callEnd <= r &&
              !styleScan.scannedStyledCalls.has(pcItem) &&
              !styleScan.isInsideTemplateStaticCss(pcItem.callStart, pcItem.callEnd)
            ) {
              callsInRange.push(pcItem);
            }
          }
          let maxEnd = -1;
          for (const pcItem of callsInRange) {
            if (pcItem.callEnd > maxEnd) {
              maxEnd = pcItem.callEnd;
              fallbackStyledCalls.push(pcItem);
            }
          }
        }
      }
    };

    for (const [as, ae] of splitCommaTop(styleScan.nonStyleClean, argsStart, argsEnd)) {
      collectComposedItems(as, ae, true);
    }

    const encBlk = scanOpts.enclosingBlock || null;
    const encSel = encBlk
      ? String(scanOpts.rootSelectorPrefix || encBlk.resolvedSelector || encBlk.selector || ".dsaf-styled-root").trim() || ".dsaf-styled-root"
      : null;
    const encForwardOpts = encBlk ? { enclosingBlock: encBlk, rootSelectorPrefix: encSel } : {};
    for (const item of items) {
      if (item.kind === "obj") {
        item.grp = extractCssInJsObjectGroup(item.start, item.end, inKeyframes);
        if (encBlk) {
          item.grp.objBlocks = rebaseStyledBlocksOnto(item.grp.objBlocks, encSel, encBlk);
          for (let ni = 0; ni < item.grp.nodes.length; ni++) {
            item.grp.nodes[ni].selector = item.grp.objBlocks[ni].resolvedSelector;
            item.grp.nodes[ni].inKeyframes = item.grp.objBlocks[ni].inKeyframes;
          }
        }
        item.blocks = item.grp.objBlocks;
      } else if (item.kind === "cssStr") {
        item.blocks = item.isTemplate
          ? scanCssTemplateSpanFloor(item, { emitFindings: false, ...encForwardOpts })
          : scanCssStringLiteralFloor(item.start, item.end, { emitFindings: false, inKeyframes, isJsString: true, ...encForwardOpts });
      } else if (item.kind === "styledTpl") {
        item.blocks = scanCssTemplateSpanFloor(item.tr, { emitFindings: false, ...encForwardOpts });
      } else if (item.kind === "styledCall") {
        item.blocks = scanCssInJsCallArgs(
          item.pc.argsStart,
          item.pc.argsEnd,
          inKeyframes || item.pc.isKeyframesCall,
          [],
          allowExternalFocus,
          { emitFindings: false, ...encForwardOpts },
          depth + 1
        );
      }
    }

    const sharedSafeBlocks = [
      ...inheritedSafeBlocks,
      ...items.filter((it) => it.unconditional).flatMap((it) => it.blocks || []),
    ];
    if (scanOpts.emitFindings === false) {
      return sharedSafeBlocks;
    }

    for (const item of items) {
      const itemSafeBlocks = item.unconditional ? sharedSafeBlocks : [...sharedSafeBlocks, ...(item.blocks || [])];
      if (item.kind === "obj") {
        emitCssInJsObjectGroupFindings(item.grp, itemSafeBlocks);
        for (const { pc: npc, inKeyframes: nKf } of item.grp.nestedStyledCalls || []) {
          if (!styleScan.scannedStyledCalls.has(npc) && !styleScan.isInsideTemplateStaticCss(npc.callStart, npc.callEnd)) {
            styleScan.scannedStyledCalls.add(npc);
            scanCssInJsCallArgs(npc.argsStart, npc.argsEnd, nKf, itemSafeBlocks, allowExternalFocus, encForwardOpts, depth + 1);
            styleScan.pushStyledObjCallRange(npc.argsStart - 1, npc.callEnd);
          }
        }
      } else if (item.kind === "cssStr") {
        if (item.isTemplate) {
          scanCssTemplateSpanFloor(item, { allowExternalFocus, extraSafetyBlocks: itemSafeBlocks, ...encForwardOpts });
        } else {
          scanCssStringLiteralFloor(item.start, item.end, { allowExternalFocus, inKeyframes, isJsString: true, extraSafetyBlocks: itemSafeBlocks, ...encForwardOpts });
        }
      } else if (item.kind === "styledTpl") {
        if (!Array.isArray(item.tr.extraSafetyBlocks)) item.tr.extraSafetyBlocks = [];
        item.tr.extraSafetyBlocks.push(...sharedSafeBlocks);
        if (encBlk && !item.tr.enclosingBlock) item.tr.enclosingBlock = encBlk;
      } else if (item.kind === "styledCall") {
        if (!styleScan.scannedStyledCalls.has(item.pc) && !styleScan.isInsideTemplateStaticCss(item.pc.callStart, item.pc.callEnd)) {
          styleScan.scannedStyledCalls.add(item.pc);
          scanCssInJsCallArgs(item.pc.argsStart, item.pc.argsEnd, inKeyframes || item.pc.isKeyframesCall, itemSafeBlocks, allowExternalFocus, encForwardOpts, depth + 1);
          styleScan.pushStyledObjCallRange(item.pc.argsStart - 1, item.pc.callEnd);
        }
      }
    }

    for (const fpc of fallbackStyledCalls) {
      if (!styleScan.scannedStyledCalls.has(fpc) && !styleScan.isInsideTemplateStaticCss(fpc.callStart, fpc.callEnd)) {
        styleScan.scannedStyledCalls.add(fpc);
        scanCssInJsCallArgs(fpc.argsStart, fpc.argsEnd, inKeyframes || fpc.isKeyframesCall, sharedSafeBlocks, allowExternalFocus, encForwardOpts, depth + 1);
        styleScan.pushStyledObjCallRange(fpc.argsStart - 1, fpc.callEnd);
      }
    }

    for (const [ss, se] of subScopes) {
      scanCssInJsCallArgs(ss, se, inKeyframes, sharedSafeBlocks, allowExternalFocus, { ...scanOpts, ...encForwardOpts }, depth + 1);
    }
  };

  // A. CSS-in-JS tagged templates (`styled.div`...``, `styled(Comp).attrs(...)`...``, `css`...``, `createGlobalStyle`...``, `keyframes`...``)
  return { splitCommaTop, splitTopLevelExprBranches, findTopLevelArrowInSpan, scanCssInJsCallArgs };
}

// Floor phase 5b: the per-file index of styled/css/keyframes calls and tagged templates (collected by
// scanStyledCallsFloor) with its lazily built lookup caches, the .attrs() argument scanner, and the resolution of
// styled component variables declared earlier in the file.
function createStyledCallIndex(styleScan) {
  const { collectTopLevelAttrCssStringSpans, extractJsBlockReturnSpans, findBal, findTopLevelArrowInSpan, markupCtx, markupOpts, parseJsObjectEntries, scanCssInJsCallArgs, scanCssStringLiteralFloor, scanCssTemplateSpanFloor, scanJsStyleObjectSpan, splitCommaTop, splitTopLevelExprBranches, stripTrailingTsCastEnd, trimAttrExprSpan } = styleScan;
  const nonCodeProseMerged = mergeSortedSpans(markupCtx.proseSpans);
  const nonCodeJsStrMerged = mergeSortedSpans(markupCtx.jsStringSpans);
  const nonCodeAttrValMerged = mergeSortedSpans(markupCtx.openTags.flatMap((t) => t.attrValueSpans || []));
  const isInNonCodeCssInJsCtx = (idx) =>
    hasSortedSpanAt(nonCodeProseMerged, idx) ||
    hasSortedSpanAt(nonCodeJsStrMerged, idx) ||
    hasSortedSpanAt(nonCodeAttrValMerged, idx);
  const styledRe = /(?<![a-zA-Z0-9_$.])(?:styled\b|\bcss\b|\bcreateGlobalStyle\b|\bkeyframes\b)\s*/g;
  const styledTemplateRanges = [];
  const pendingStyledCalls = [];
  const scannedStyledCalls = new Set();
  const pendingAttrsCalls = [];
  const objCallRuns = [];
  const mergeObjRuns = (a, b) => {
    const res = new Array(a.items.length + b.items.length);
    let i = 0;
    let j = 0;
    let k = 0;
    while (i < a.items.length && j < b.items.length) {
      const ai = a.items[i];
      const bj = b.items[j];
      res[k++] = ai.s < bj.s || (ai.s === bj.s && ai.e >= bj.e) ? a.items[i++] : b.items[j++];
    }
    while (i < a.items.length) res[k++] = a.items[i++];
    while (j < b.items.length) res[k++] = b.items[j++];
    return { items: res, tree: null };
  };
  const pushStyledObjCallRange = (os, oe) => {
    if (!(oe > os)) return;
    let cur = { items: [{ s: os, e: oe, v: [os, oe] }], tree: null };
    while (objCallRuns.length > 0 && objCallRuns[objCallRuns.length - 1].items.length <= cur.items.length) {
      cur = mergeObjRuns(objCallRuns.pop(), cur);
    }
    objCallRuns.push(cur);
  };
  const someStyledObjContaining = (sOff, eOff, pred) => {
    for (const run of objCallRuns) {
      if (!run.tree) run.tree = buildIntervalTree(run.items);
      if (someIntervalContaining(run.tree, sOff, eOff, ([os, oe]) => !pred || pred(os, oe))) return true;
    }
    return false;
  };
  const hasStyledObjCallCovering = (sOff, eOff) => someStyledObjContaining(sOff, eOff, null);
  let tplSearchCache = null;
  let pendingCallsByEndCache = null;
  let pendingCallsTreeCache = null;
  const getPendingCallsTree = () => {
    if (pendingCallsTreeCache && pendingCallsTreeCache.len === pendingStyledCalls.length) return pendingCallsTreeCache.tree;
    const tree = buildIntervalTree(pendingStyledCalls.map((pc) => ({ s: pc.callStart, e: pc.callEnd, v: pc })));
    pendingCallsTreeCache = { len: pendingStyledCalls.length, tree };
    return tree;
  };
  const getTplExprSpans = (r) => {
    if (r._mergedExprSpans === undefined) {
      r._mergedExprSpans = Array.isArray(r.exprSpans) && r.exprSpans.length > 0 ? mergeSortedSpans(r.exprSpans) : [];
    }
    return r._mergedExprSpans;
  };
  const getTplSearch = () => {
    if (tplSearchCache && tplSearchCache.len === styledTemplateRanges.length) return tplSearchCache;
    const tree = buildIntervalTree(styledTemplateRanges.map((r) => ({ s: r.start, e: r.end, v: r })));
    const byEndPlus1 = new Map();
    for (const r of styledTemplateRanges) {
      const key = r.end + 1;
      let list = byEndPlus1.get(key);
      if (!list) {
        list = [];
        byEndPlus1.set(key, list);
      }
      list.push(r);
    }
    tplSearchCache = { len: styledTemplateRanges.length, tree, byEndPlus1 };
    return tplSearchCache;
  };
  const getPendingCallsByEnd = () => {
    if (pendingCallsByEndCache && pendingCallsByEndCache.len === pendingStyledCalls.length) return pendingCallsByEndCache.map;
    const map = new Map();
    for (const pc of pendingStyledCalls) {
      let list = map.get(pc.callEnd);
      if (!list) {
        list = [];
        map.set(pc.callEnd, list);
      }
      list.push(pc);
    }
    pendingCallsByEndCache = { len: pendingStyledCalls.length, map };
    return map;
  };
  const isInsideTemplateStaticCss = (sOff, eOff) => {
    const { tree } = getTplSearch();
    return someIntervalContaining(tree, sOff, eOff, (r) => !hasMergedSpanContaining(getTplExprSpans(r), sOff, eOff));
  };
  const isAlreadyScannedStyledSpan = (sOff, eOff) => {
    const { tree } = getTplSearch();
    const coveringExprTpls = [];
    forEachIntervalContaining(tree, sOff, eOff, (r) => {
      const exprs = getTplExprSpans(r);
      if (exprs.length === 0) return;
      let lo = 0;
      let hi = exprs.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const sp = exprs[mid];
        if (sOff < sp[0]) hi = mid - 1;
        else if (sOff >= sp[1]) lo = mid + 1;
        else {
          if (eOff <= sp[1]) coveringExprTpls.push([r, sp[0]]);
          break;
        }
      }
    });
    const matchedObj =
      coveringExprTpls.length === 0
        ? hasStyledObjCallCovering(sOff, eOff)
        : someStyledObjContaining(
            sOff,
            eOff,
            (os, oe) => !coveringExprTpls.some(([r, es]) => r.start >= os && r.end <= oe && os < es)
          );
    return matchedObj || isInsideTemplateStaticCss(sOff, eOff);
  };
  const scanStyledAttrsArg = (argsStart, argsEnd) => {
    const visit = (aStart, aEnd, depth = 0) => {
      if (depth > 48) return;
      const [l, r] = trimAttrExprSpan(styleScan.nonStyleClean, aStart, aEnd);
      if (l >= r) return;
      const arrowIdx = findTopLevelArrowInSpan(styleScan.nonStyleClean, l, r);
      if (arrowIdx !== -1) {
        let bl = arrowIdx + 2;
        let br = r;
        let bodyWrapped = false;
        while (true) {
          while (true) {
            while (bl < br && /\s/.test(styleScan.nonStyleClean[bl])) bl++;
            while (br > bl && /\s/.test(styleScan.nonStyleClean[br - 1])) br--;
            if (bl < br && styleScan.nonStyleClean[bl] === "(" && styleScan.nonStyleClean[br - 1] === ")" && findBal(styleScan.nonStyleClean, bl, "(", ")") === br - 1) {
              bl++;
              br--;
              bodyWrapped = true;
              continue;
            }
            break;
          }
          const nextR = stripTrailingTsCastEnd(styleScan.nonStyleClean, bl, br);
          if (nextR !== br) { br = nextR; continue; }
          break;
        }
        if (bl < br && styleScan.nonStyleClean[bl] === "{" && findBal(styleScan.nonStyleClean, bl, "{", "}") === br - 1 && !bodyWrapped) {
          for (const [rs, re] of extractJsBlockReturnSpans(styleScan.nonStyleClean, bl + 1, br - 1)) visit(rs, re, depth + 1);
        } else {
          visit(arrowIdx + 2, r, depth + 1);
        }
        return;
      }
      if (styleScan.nonStyleClean[l] === "{" && findBal(styleScan.nonStyleClean, l, "{", "}") === r - 1) {
        for (const ent of parseJsObjectEntries(l + 1, r - 1)) {
          const keyLow = ent.key.toLowerCase();
          if (keyLow === "style") {
            scanJsStyleObjectSpan(ent.rhsStart, ent.rhsEnd);
            for (const sp of collectTopLevelAttrCssStringSpans(styleScan.nonStyleClean, ent.rhsStart, ent.rhsEnd)) {
              if (isAlreadyScannedStyledSpan(sp.fullStart, sp.fullEnd)) continue;
              const afterTok = styleScan.nonStyleClean.slice(sp.fullEnd, Math.min(styleScan.nonStyleClean.length, sp.fullEnd + 8));
              if (/^\s*:/.test(afterTok) && isValidJsObjKeyPos(styleScan.nonStyleClean, sp.fullStart, markupOpts, markupCtx)) continue;
              if (sp.isTemplate) {
                scanCssTemplateSpanFloor(sp, { allowExternalFocus: false });
              } else {
                scanCssStringLiteralFloor(sp.start, sp.end, { allowExternalFocus: false, isJsString: true });
              }
            }
          } else if (keyLow === "sx" || keyLow === "css") {
            scanCssInJsCallArgs(ent.rhsStart, ent.rhsEnd);
          }
        }
        return;
      }
      const branches = splitTopLevelExprBranches(styleScan.nonStyleClean, l, r);
      if (branches) {
        for (const [bs, be] of branches) visit(bs, be, depth + 1);
      }
    };
    for (const [as, ae] of splitCommaTop(styleScan.nonStyleClean, argsStart, argsEnd)) visit(as, ae);
  };
  const findInnermostEnclosingTpl = (sOff, eOff, excludeTr = null) => {
    let best = null;
    forEachIntervalContaining(getTplSearch().tree, sOff, eOff, (r) => {
      if (r === excludeTr) return;
      if (hasMergedSpanContaining(getTplExprSpans(r), sOff, eOff) && (!best || r.end - r.start < best.end - best.start)) {
        best = r;
      }
    });
    return best;
  };

  const findContainingOuterBlock = (blocks, pos) => {
    let best = null;
    for (const b of blocks || []) {
      if (pos >= b.bodyStart && pos <= b.bodyStart + b.body.length && (!best || b.body.length <= best.body.length)) {
        best = b;
      }
    }
    return best;
  };
  const findDeclaredVarNameBefore = (outerStart) => {
    const prefix = styleScan.nonStyleClean.slice(Math.max(0, outerStart - 160), outerStart);
    const vm = /(?:^|[;\r\n}])[ \t]*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)(?:\s*:\s*[^=\n]+)?\s*=\s*$/.exec(prefix);
    return vm ? vm[1] : null;
  };
  const isDeclInScopeBefore = (endPos, beforePos) => {
    let depth = 0;
    let q = null;
    let lastSig = "";
    const braceKinds = [];
    for (let k = endPos; k < beforePos; k++) {
      const ch = styleScan.nonStyleClean[k];
      if (q) {
        if (ch === "\\" && k + 1 < beforePos) {
          k++;
          continue;
        }
        if (q === "`" && ch === "$" && k + 1 < beforePos && styleScan.nonStyleClean[k + 1] === "{") {
          braceKinds.push("tpl");
          q = null;
          lastSig = "{";
          k++;
          continue;
        }
        if (ch === q || (q !== "`" && ch === "\n")) {
          q = null;
          lastSig = ch;
        }
        continue;
      }
      const reEnd = skipJsRegexInExpr(styleScan.nonStyleClean, k, lastSig, endPos);
      if (reEnd !== -1 && reEnd <= beforePos) {
        k = reEnd - 1;
        lastSig = "/";
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") {
        q = ch;
        lastSig = ch;
      } else if (ch === "{") {
        braceKinds.push("block");
        depth++;
        lastSig = "{";
      } else if (ch === "}") {
        const bKind = braceKinds.pop();
        if (bKind === "tpl") {
          q = "`";
        } else {
          depth--;
          if (depth < 0) return false;
        }
        lastSig = "}";
      } else if (!/\s/.test(ch)) {
        lastSig = ch;
      }
    }
    return true;
  };
  const styledVarDefs = [];
  const resolveStyledVarBefore = (ident, beforePos) => {
    let best = null;
    for (const d of styledVarDefs) {
      if (
        d.name === ident &&
        d.pos < beforePos &&
        (!best || d.pos > best.pos) &&
        isDeclInScopeBefore(d.endPos, beforePos)
      ) {
        best = d;
      }
    }
    return best;
  };
  return { isInNonCodeCssInJsCtx, styledRe, styledTemplateRanges, pendingStyledCalls, scannedStyledCalls, pendingAttrsCalls, pushStyledObjCallRange, hasStyledObjCallCovering, getPendingCallsTree, getTplSearch, getPendingCallsByEnd, isInsideTemplateStaticCss, isAlreadyScannedStyledSpan, scanStyledAttrsArg, findInnermostEnclosingTpl, findContainingOuterBlock, findDeclaredVarNameBefore, styledVarDefs, resolveStyledVarBefore };
}

// Floor phase 5b driver: collects the styled/css/keyframes calls and tagged templates of the file into the call
// index, then scans the pending calls, their .attrs() arguments and every collected template.
function scanStyledCallsFloor(styleScan) {
  const { findBal, findContainingOuterBlock, findDeclaredVarNameBefore, findInnermostEnclosingTpl, isInNonCodeCssInJsCtx, isInsideTemplateStaticCss, pendingAttrsCalls, pendingStyledCalls, pushStyledObjCallRange, scanCssInJsCallArgs, scanCssTemplateSpanFloor, scanStyledAttrsArg, scannedStyledCalls, skipTsGen, styledRe, styledTemplateRanges, styledVarDefs } = styleScan;
  for (const m of styleScan.nonStyleClean.matchAll(styledRe)) {
    if (isInNonCodeCssInJsCtx(m.index)) continue;
    const isBareHelper = !/^styled(?:\s|$)/.test(m[0]);
    if (isBareHelper && /\bfunction\s*\*?\s*$/.test(styleScan.nonStyleClean.slice(Math.max(0, m.index - 24), m.index))) continue;
    const isKeyframesCall = /^keyframes\b/.test(m[0]);
    let cur = m.index + m[0].length;
    if (/^styled(?:\s|$)/.test(m[0])) {
      const gPre = skipTsGen(styleScan.nonStyleClean, cur);
      if (!gPre.ok) continue;
      cur = gPre.cur;
      if (styleScan.nonStyleClean[cur] === ".") {
        const memM = /^\.\s*[a-zA-Z0-9_$]+\b\s*/.exec(styleScan.nonStyleClean.slice(cur, cur + 128));
        if (!memM) continue;
        cur += memM[0].length;
      } else if (styleScan.nonStyleClean[cur] === "[") {
        const brkM = /^\[\s*(?:"[^"\n]*"|'[^'\n]*')\s*\]\s*/.exec(styleScan.nonStyleClean.slice(cur, cur + 128));
        if (!brkM) continue;
        cur += brkM[0].length;
      } else if (styleScan.nonStyleClean[cur] === "(") {
        const endStyledArg = findBal(styleScan.nonStyleClean, cur, "(", ")");
        if (endStyledArg === -1) continue;
        cur = endStyledArg + 1;
        while (cur < styleScan.nonStyleClean.length && /\s/.test(styleScan.nonStyleClean[cur])) cur++;
      } else {
        continue;
      }
    }
    const localAttrsCalls = [];
    while (cur < styleScan.nonStyleClean.length) {
      const gInter = skipTsGen(styleScan.nonStyleClean, cur);
      if (!gInter.ok) { cur = -1; break; }
      cur = gInter.cur;
      const chainM = /^\s*\.(?:attrs|withConfig)\b\s*/.exec(styleScan.nonStyleClean.slice(cur, cur + 64));
      if (!chainM) break;
      const isAttrsChain = /^\s*\.attrs\b/.test(chainM[0]);
      cur += chainM[0].length;
      const gC = skipTsGen(styleScan.nonStyleClean, cur);
      if (!gC.ok) { cur = -1; break; }
      cur = gC.cur;
      if (styleScan.nonStyleClean[cur] === "(") {
        const endP = findBal(styleScan.nonStyleClean, cur, "(", ")");
        if (endP === -1) { cur = -1; break; }
        if (isAttrsChain) {
          localAttrsCalls.push({ callStart: cur, argsStart: cur + 1, argsEnd: endP, callEnd: endP + 1 });
        }
        cur = endP + 1;
        while (cur < styleScan.nonStyleClean.length && /\s/.test(styleScan.nonStyleClean[cur])) cur++;
      }
    }
    if (cur === -1) continue;
    const gRes = skipTsGen(styleScan.nonStyleClean, cur);
    if (!gRes.ok) continue;
    cur = gRes.cur;
    if (styleScan.nonStyleClean[cur] === "(") {
      const endObj = findBal(styleScan.nonStyleClean, cur, "(", ")");
      if (endObj !== -1 && !(isBareHelper && isNonCallHelperDecl(styleScan.nonStyleClean, m.index, cur, endObj, findBal))) {
        pendingStyledCalls.push({ callStart: m.index, argsStart: cur + 1, argsEnd: endObj, callEnd: endObj + 1, isKeyframesCall });
        pendingAttrsCalls.push(...localAttrsCalls);
      }
      continue;
    }
    if (styleScan.nonStyleClean[cur] !== "`") continue;
    pendingAttrsCalls.push(...localAttrsCalls);
    const tStart = cur + 1;
    let ti = tStart;
    const exprSpans = [];
    let tEnd = -1;
    while (ti < styleScan.nonStyleClean.length) {
      const c = styleScan.nonStyleClean[ti];
      if (c === "\\" && ti + 1 < styleScan.nonStyleClean.length) { ti += 2; continue; }
      if (c === "$" && styleScan.nonStyleClean[ti + 1] === "{") {
        const eEnd = findBal(styleScan.nonStyleClean, ti + 1, "{", "}");
        if (eEnd === -1) break;
        exprSpans.push([ti, eEnd + 1]);
        ti = eEnd + 1;
        continue;
      }
      if (c === "`") { tEnd = ti; break; }
      ti++;
    }
    if (tEnd !== -1) {
      styledTemplateRanges.push({ start: tStart, end: tEnd, exprSpans, inKeyframes: isKeyframesCall, outerStart: m.index, extraSafetyBlocks: [] });
    }
  }

  for (const r of styledTemplateRanges) {
    const vName = findDeclaredVarNameBefore(r.outerStart);
    if (vName) styledVarDefs.push({ name: vName, pos: r.outerStart, endPos: r.end + 1, tr: r, pc: null });
  }
  for (const pc of pendingStyledCalls) {
    const vName = findDeclaredVarNameBefore(pc.callStart);
    if (vName) styledVarDefs.push({ name: vName, pos: pc.callStart, endPos: pc.callEnd, tr: null, pc });
  }
  for (const pc of pendingStyledCalls) {
    if (scannedStyledCalls.has(pc) || isInsideTemplateStaticCss(pc.callStart, pc.callEnd)) continue;
    const enclosingTpl = findInnermostEnclosingTpl(pc.callStart, pc.callEnd);
    let tplSafety = [];
    let containingOuter = null;
    if (enclosingTpl) {
      const ownOuterBlocks = scanCssTemplateSpanFloor(enclosingTpl, { emitFindings: false });
      tplSafety = [...(enclosingTpl.extraSafetyBlocks || []), ...ownOuterBlocks];
      containingOuter = findContainingOuterBlock(ownOuterBlocks, pc.callStart) || enclosingTpl.enclosingBlock || null;
    }
    scannedStyledCalls.add(pc);
    scanCssInJsCallArgs(
      pc.argsStart,
      pc.argsEnd,
      pc.isKeyframesCall || Boolean(enclosingTpl?.inKeyframes || containingOuter?.inKeyframes),
      tplSafety,
      true,
      containingOuter ? { enclosingBlock: containingOuter, rootSelectorPrefix: containingOuter.resolvedSelector || containingOuter.selector } : {}
    );
    pushStyledObjCallRange(pc.argsStart - 1, pc.callEnd);
  }
  const seenAttrsStarts = new Set();
  for (const ac of pendingAttrsCalls) {
    if (seenAttrsStarts.has(ac.callStart) || isInsideTemplateStaticCss(ac.callStart, ac.callEnd)) continue;
    seenAttrsStarts.add(ac.callStart);
    scanStyledAttrsArg(ac.argsStart, ac.argsEnd);
    pushStyledObjCallRange(ac.callStart, ac.callEnd);
  }

  // Process innermost-safe CSS-in-JS template slices (masking child ${...} spans; inject dynamic value tokens only inside declaration values)
  for (const tr of styledTemplateRanges) {
    const enclosingTpl = findInnermostEnclosingTpl(tr.outerStart, tr.end + 1, tr);
    if (enclosingTpl) {
      const ownOuterBlocks = scanCssTemplateSpanFloor(enclosingTpl, { emitFindings: false, _skipTpl: tr });
      const outerBlocks = [...(enclosingTpl.extraSafetyBlocks || []), ...ownOuterBlocks];
      const containingOuter = findContainingOuterBlock(ownOuterBlocks, tr.outerStart) || tr.enclosingBlock || enclosingTpl.enclosingBlock || null;
      if (containingOuter && !tr.enclosingBlock) tr.enclosingBlock = containingOuter;
      const rootSelectorPrefix = containingOuter ? containingOuter.resolvedSelector || containingOuter.selector : ".dsaf-styled-root";
      const outerInKeyframes = Boolean(enclosingTpl.inKeyframes || containingOuter?.inKeyframes);
      scanCssTemplateSpanFloor(tr, {
        allowExternalFocus: true,
        extraSafetyBlocks: [...(tr.extraSafetyBlocks || []), ...outerBlocks],
        rootSelectorPrefix,
        inKeyframes: outerInKeyframes,
        ...(containingOuter ? { enclosingBlock: containingOuter } : {}),
      });
    } else {
      scanCssTemplateSpanFloor(tr, { allowExternalFocus: true });
    }
  }

  // B. Native HTML/Vue/Svelte inline `style="..."` and `css="..."` attributes
}

// Floor phase 5b: shared inputs of the attribute drivers below (external CSS blocks, the attribute comment stripper,
// and which style/css/sx words the file contains, read before any Vue :style rewrite).
function createInlineStyleAttrContext(styleScan) {
  const { filePath, findBal, options } = styleScan;
  const externalBlocks = Array.isArray(options.externalCssBlocks) ? options.externalCssBlocks : [];
  const noopSafeFocus = () => false;
  const stripInlineAttrCssCommentsPreservingLines = (attrVal, allowBraces) => {
    const sAttr = String(attrVal || "");
    const charsAttr = sAttr.split("");
    let aq = null;
    for (let ai = 0; ai < sAttr.length; ai++) {
      const ac = sAttr[ai];
      if (aq) {
        if (ac === "\\" && ai + 1 < sAttr.length) {
          ai++;
          continue;
        }
        if (allowBraces && ac === "{") {
          const eb = findBal(sAttr, ai, "{", "}");
          if (eb !== -1) {
            ai = eb;
            continue;
          }
        }
        if (ac === aq || ac === "\n") aq = null;
        continue;
      }
      if (ac === "\\" && ai + 1 < sAttr.length) {
        ai++;
        continue;
      }
      if (allowBraces && ac === "{") {
        const eb = findBal(sAttr, ai, "{", "}");
        if (eb !== -1) {
          ai = eb;
          continue;
        }
      }
      if (ac === '"' || ac === "'") {
        aq = ac;
        continue;
      }
      if (ac === "/" && sAttr[ai + 1] === "*") {
        const ce = sAttr.indexOf("*/", ai + 2);
        const stopC = ce === -1 ? sAttr.length : ce + 2;
        maskRangePreservingLines(charsAttr, ai, stopC);
        ai = stopC - 1;
      }
    }
    return charsAttr.join("");
  };
  const isHtmlCaseInsensitiveStyle = /\.(?:html?|htm|vue)$/i.test(String(filePath || ""));
  const hasStyleWord = styleScan.nonStyleClean.includes("style") || (isHtmlCaseInsensitiveStyle && styleScan.nonStyleClean.includes("STYLE"));
  const hasCssWord = styleScan.nonStyleClean.includes("css");
  const hasSxWord = styleScan.nonStyleClean.includes("sx");
  const inlineStyleAttrRe = isHtmlCaseInsensitiveStyle
    ? /(?<![a-zA-Z0-9_:-])style\s*=\s*(?:"([^"]*)"|'([^']*)')/gi
    : /(?<![a-zA-Z0-9_:-])style\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  return { noopSafeFocus, stripInlineAttrCssCommentsPreservingLines, hasStyleWord, hasCssWord, hasSxWord, inlineStyleAttrRe };
}

// Floor phase 5b driver: HTML/JSX string style attributes (style="...") and css="..." attributes.
function scanInlineStyleAttrsFloor(styleScan) {
  const { checkCssDeclsFloor, checkJsPropFloor, checkJsPropWithExpr, extractJsStyleExprValues, extractJsStyleValuesUnwrapped, findBal, hasCssWord, hasStyleWord, inlineStyleAttrRe, isRealOpenTagAttrPos, markupOpts, noopSafeFocus, scanCssStringLiteralFloor, stripInlineAttrCssCommentsPreservingLines } = styleScan;
  if (hasStyleWord) for (const am of styleScan.nonStyleClean.matchAll(inlineStyleAttrRe)) {
    if (!isRealOpenTagAttrPos(am.index)) continue;
    const rawVal = am[1] !== undefined ? am[1] : am[2];
    const qChar = am[1] !== undefined ? '"' : "'";
    const valStart = am.index + am[0].indexOf(qChar) + 1;
    const val = stripInlineAttrCssCommentsPreservingLines(rawVal, Boolean(markupOpts?.braceExprs));
    if (!val.includes("{")) {
      const cleanedDecl = blankCssCustomPropDeclsPreservingLines(val);
      checkCssDeclsFloor(cleanedDecl, valStart, "", { inKeyframes: false, inStartingStyle: false }, noopSafeFocus);
    } else {
      let segStart = 0;
      let bD = 0, pD = 0, q = null;
      const segBounds = [];
      let lastSigS = "";
      const sParenStack = [];
      for (let i = 0; i <= val.length; i++) {
        const ch = i < val.length ? val[i] : ";";
        if (i < val.length && q) {
          if (ch === "\\" && i + 1 < val.length) { i++; continue; }
          if (bD > 0 && q === "`" && ch === "$" && i + 1 < val.length && val[i + 1] === "{") {
            const se = findBal(val, i + 1, "{", "}");
            if (se !== -1) { i = se; lastSigS = "}"; continue; }
          }
          if (ch === q || (q !== "`" && ch === "\n")) { q = null; lastSigS = ch; }
          continue;
        }
        if (i < val.length && bD > 0) {
          const reEnd = skipJsRegexInExpr(val, i, lastSigS, segStart);
          if (reEnd !== -1 && reEnd <= val.length) { lastSigS = "/"; i = reEnd - 1; continue; }
        }
        if (i < val.length && (ch === '"' || ch === "'" || ch === "`")) { q = ch; continue; }
        if (i < val.length && ch === "{") { bD++; lastSigS = "{"; }
        else if (i < val.length && ch === "}") { bD = Math.max(0, bD - 1); lastSigS = "}"; }
        else if (i < val.length && ch === "(") {
          if (bD > 0) sParenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(val.slice(Math.max(segStart, i - 16), i)));
          pD++;
          lastSigS = "(";
        } else if (i < val.length && ch === ")") {
          pD = Math.max(0, pD - 1);
          lastSigS = bD > 0 && sParenStack.length > 0 && sParenStack.pop() ? "control)" : ")";
        } else if (ch === ";" && bD === 0 && pD === 0) {
          segBounds.push([segStart, i]);
          segStart = i + 1;
          lastSigS = "";
        } else if (i < val.length && !/\s/.test(ch)) {
          lastSigS = ch;
        }
      }
      const parsedSegs = [];
      for (const [segStartIdx, segEndIdx] of segBounds) {
        const seg = val.slice(segStartIdx, segEndIdx);
        const colonIdx = seg.indexOf(":");
        if (colonIdx === -1) continue;
        const rawProp = seg.slice(0, colonIdx).trim();
        if (!rawProp || rawProp.startsWith("--")) continue;
        const rhsRaw = seg.slice(colonIdx + 1);
        const outlineProp = normalizeOutlineCssProp(rawProp);
        if (!rhsRaw.includes("{")) {
          parsedSegs.push({
            segStartIdx,
            seg,
            rawProp,
            outlineProp,
            isStatic: true,
            cascadeDecl: outlineProp ? seg.trim() : "",
          });
          continue;
        }
        const segChars = seg.split("");
        const interps = [];
        for (let k = colonIdx + 1; k < seg.length; k++) {
          if (seg[k] === "{") {
            const closeB = findBal(seg, k, "{", "}");
            if (closeB === -1) break;
            interps.push({ start: k, end: closeB + 1, innerExpr: seg.slice(k + 1, closeB) });
            maskRangePreservingLines(segChars, k, closeB + 1);
            const tok = closeB - k >= 7 ? "var(--_)" : closeB - k >= 1 ? "$_" : "";
            for (let r = 0; r < tok.length; r++) segChars[k + r] = tok[r];
            k = closeB;
          }
        }
        const staticSeg = segChars.join("");
        const hasStaticRhs = segChars.slice(colonIdx + 1).join("").replace(/var\(--_\)|\$_/g, "").trim().length > 0;
        let cascadeDecl = "";
        let composedBranches = null;
        if (outlineProp === "outline" && hasStaticRhs && interps.length > 0) {
          composedBranches = [];
          for (const ip of interps) {
            const exprOff = valStart + segStartIdx + ip.start + 1;
            const { values } = extractJsStyleExprValues(ip.innerExpr, exprOff, outlineProp, { rawNumeric: true });
            const buildComposed = (branchVal) => {
              const parts = [];
              let pCur = colonIdx + 1;
              for (const oIp of interps) {
                parts.push(seg.slice(pCur, oIp.start));
                parts.push(oIp === ip ? branchVal : "var(--_)");
                pCur = oIp.end;
              }
              parts.push(seg.slice(pCur));
              return parts.join("");
            };
            const composedItems = values.map((item) => ({
              ...item,
              composedVal: buildComposed(item.val),
            }));
            const composedHasVisibleFocus = composedItems.some(
              (ci) => ci.focusBranch === "focused" && classifyOutlineDecl(outlineProp, ci.composedVal).state === "visible"
            );
            composedBranches.push({ composedItems, composedHasVisibleFocus });
          }
          const firstBad = composedBranches
            .flatMap((cb) =>
              cb.composedItems.filter(
                (ci) =>
                  !(
                    ci.underCond &&
                    cb.composedHasVisibleFocus &&
                    ci.focusBranch !== "focused" &&
                    classifyOutlineDecl(outlineProp, ci.composedVal).state === "invisible"
                  )
              )
            )
            .find((ci) => classifyOutlineDecl("outline", ci.composedVal).state === "invisible");
          if (firstBad) {
            cascadeDecl = `outline: ${firstBad.composedVal}`;
          } else if (classifyOutlineDecl("outline", staticSeg.slice(colonIdx + 1)).state === "visible") {
            cascadeDecl = staticSeg.trim();
          }
        } else if (outlineProp) {
          const interpResults = interps.map((ip) => ({
            ip,
            cssRes: extractJsStyleValuesUnwrapped(ip.innerExpr, valStart + segStartIdx + ip.start + 1, outlineProp),
          }));
          let badVal = null;
          for (const { cssRes } of interpResults) {
            const bad = cssRes.values.find((v) => classifyOutlineDecl(outlineProp, v.val).state === "invisible");
            if (bad) {
              badVal = bad.val;
              break;
            }
          }
          if (badVal !== null) {
            cascadeDecl = `${outlineProp}: ${badVal}`;
          } else if (hasStaticRhs && classifyOutlineDecl(outlineProp, staticSeg.slice(colonIdx + 1)).state === "visible") {
            cascadeDecl = staticSeg.trim();
          } else if (
            !hasStaticRhs &&
            interpResults.length === 1 &&
            interpResults[0].cssRes.values.length > 0 &&
            !interpResults[0].cssRes.hasConditionalFalsy &&
            interpResults[0].cssRes.values.every((v) => classifyOutlineDecl(outlineProp, v.val).state === "visible")
          ) {
            cascadeDecl = `${outlineProp}: ${interpResults[0].cssRes.values[0].val}`;
          }
        }
        parsedSegs.push({
          segStartIdx,
          colonIdx,
          seg,
          rawProp,
          outlineProp,
          isStatic: false,
          interps,
          staticSeg,
          hasStaticRhs,
          composedBranches,
          cascadeDecl,
        });
      }
      const combinedFocusBody = parsedSegs.map((ps) => ps.cascadeDecl).filter(Boolean).join("; ");
      const isDynSegOutlineRestored = (segIdx, cssProp, rawVal) => {
        const parts = [];
        for (let j = 0; j < parsedSegs.length; j++) {
          const d = j === segIdx ? `${cssProp}: ${rawVal}` : parsedSegs[j].cascadeDecl;
          if (d) parts.push(d);
        }
        return hasVisibleFocusIndicator(parts.join("; "), "");
      };
      for (let segIdx = 0; segIdx < parsedSegs.length; segIdx++) {
        const ps = parsedSegs[segIdx];
        if (ps.isStatic) {
          checkCssDeclsFloor(ps.seg, valStart + ps.segStartIdx, "", { inKeyframes: false, inStartingStyle: false }, noopSafeFocus, {
            focusContextBody: combinedFocusBody,
          });
          continue;
        }
        if (ps.outlineProp === "outline" && ps.hasStaticRhs && ps.composedBranches) {
          for (const cb of ps.composedBranches) {
            for (const ci of cb.composedItems) {
              if (
                ci.underCond &&
                cb.composedHasVisibleFocus &&
                ci.focusBranch !== "focused" &&
                classifyOutlineDecl(ps.outlineProp, ci.composedVal).state === "invisible"
              ) {
                continue;
              }
              if (
                classifyOutlineDecl(ps.outlineProp, ci.composedVal).state === "invisible" &&
                isDynSegOutlineRestored(segIdx, ps.outlineProp, ci.composedVal)
              ) {
                continue;
              }
              checkJsPropFloor(ps.rawProp, ci.composedVal, ci.offset);
            }
          }
        } else if (ps.outlineProp) {
          for (const ip of ps.interps) {
            const { values, condHasVisibleOutline } = extractJsStyleValuesUnwrapped(
              ip.innerExpr,
              valStart + ps.segStartIdx + ip.start + 1,
              ps.outlineProp
            );
            for (const item of values) {
              if (item.focusBranch === "unfocused" && condHasVisibleOutline && classifyOutlineDecl(ps.outlineProp, item.val).state === "invisible") {
                continue;
              }
              if (
                classifyOutlineDecl(ps.outlineProp, item.val).state === "invisible" &&
                isDynSegOutlineRestored(segIdx, ps.outlineProp, item.val)
              ) {
                continue;
              }
              checkJsPropFloor(ps.rawProp, item.val, item.offset);
            }
          }
        } else {
          for (const ip of ps.interps) {
            checkJsPropWithExpr(ps.rawProp, ip.innerExpr, valStart + ps.segStartIdx + ip.start + 1, true);
          }
        }
        if (ps.staticSeg.trim()) {
          checkCssDeclsFloor(ps.staticSeg, valStart + ps.segStartIdx, "", { inKeyframes: false, inStartingStyle: false }, noopSafeFocus, {
            focusContextBody: combinedFocusBody,
          });
        }
      }
    }
  }
  if (hasCssWord) for (const am of styleScan.nonStyleClean.matchAll(/(?<![a-zA-Z0-9_:-])css\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    if (!isRealOpenTagAttrPos(am.index)) continue;
    const val = am[1] !== undefined ? am[1] : am[2];
    const qChar = am[1] !== undefined ? '"' : "'";
    const valStart = am.index + am[0].indexOf(qChar) + 1;
    scanCssStringLiteralFloor(valStart, valStart + val.length, { allowExternalFocus: true });
  }

  // C. JSX `style={{...}}`, `sx={{...}}`, `css={{...}}`, `style={`...`}`, `css={`...`}`, Vue `:style="{...}"` / `v-bind:style="{...}"`, and Svelte `style:*={...}`
}

// Floor phase 5b driver: JSX style={...} objects and sx={...} / css={...} props.
function scanJsxStyleObjectsFloor(styleScan) {
  const { collectTopLevelAttrCssStringSpans, findBal, hasCssWord, hasStyleWord, hasSxWord, isAlreadyScannedStyledSpan, isRealOpenTagAttrPos, scanCssInJsCallArgs, scanCssStringLiteralFloor, scanCssTemplateSpanFloor, scanJsStyleObjectSpan } = styleScan;
  if (hasStyleWord) for (const sm of styleScan.nonStyleClean.matchAll(/(?<![a-zA-Z0-9_-])style\s*=\s*\{/g)) {
    if (!isRealOpenTagAttrPos(sm.index)) continue;
    const openBrace = styleScan.nonStyleClean.indexOf("{", sm.index);
    const closeBrace = findBal(styleScan.nonStyleClean, openBrace, "{", "}");
    if (closeBrace !== -1) {
      scanJsStyleObjectSpan(openBrace + 1, closeBrace);
      for (const sp of collectTopLevelAttrCssStringSpans(styleScan.nonStyleClean, openBrace + 1, closeBrace)) {
        if (isAlreadyScannedStyledSpan(sp.fullStart, sp.fullEnd)) continue;
        if (sp.isTemplate) {
          scanCssTemplateSpanFloor(sp, { allowExternalFocus: false });
        } else {
          scanCssStringLiteralFloor(sp.start, sp.end, { allowExternalFocus: false, isJsString: true });
        }
      }
    }
  }
  if (hasSxWord || hasCssWord) for (const sm of styleScan.nonStyleClean.matchAll(/(?<![a-zA-Z0-9_-])(?:sx|css)\s*=\s*\{/g)) {
    if (!isRealOpenTagAttrPos(sm.index)) continue;
    const openBrace = styleScan.nonStyleClean.indexOf("{", sm.index);
    const closeBrace = findBal(styleScan.nonStyleClean, openBrace, "{", "}");
    if (closeBrace !== -1) scanCssInJsCallArgs(openBrace + 1, closeBrace);
  }
}

// Floor phase 5b driver: Vue :style / v-bind:style bindings (may replace styleScan.nonStyleClean when a binding
// contains comments) and Svelte style:* directives.
function scanVueAndSvelteStyleBindingsFloor(styleScan) {
  const { checkJsPropFloor, checkJsPropWithExpr, collectTopLevelAttrCssStringSpans, extractJsStyleExprValues, findBal, hasStyleWord, isAlreadyScannedStyledSpan, isRealOpenTagAttrPos, markupCtx, markupOpts, scanCssStringLiteralFloor, scanCssTemplateSpanFloor, scanJsStyleObjectSpan } = styleScan;
  const vueStyleAttrSpans = [];
  if (hasStyleWord && (styleScan.nonStyleClean.includes(":style") || styleScan.nonStyleClean.includes(":STYLE"))) for (const vm of styleScan.nonStyleClean.matchAll(/(?:^|\s)(?::|v-bind:)style\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    const attrOff = vm.index + vm[0].search(/[:v]/i);
    if (!isRealOpenTagAttrPos(attrOff)) continue;
    const vVal = vm[1] !== undefined ? vm[1] : vm[2];
    const qChar = vm[1] !== undefined ? '"' : "'";
    const vStart = vm.index + vm[0].indexOf(qChar) + 1;
    if (vVal.includes("//") || vVal.includes("/*")) {
      const cleanVal = stripCommentsPreservingLines(vVal, { allowJsx: false });
      if (cleanVal.length === vVal.length && cleanVal !== vVal) {
        styleScan.nonStyleClean = styleScan.nonStyleClean.slice(0, vStart) + cleanVal + styleScan.nonStyleClean.slice(vStart + vVal.length);
      }
    }
    vueStyleAttrSpans.push([vStart, vStart + vVal.length]);
  }
  for (const [vs0, vs1] of vueStyleAttrSpans) {
    scanJsStyleObjectSpan(vs0, vs1);
    for (const sp of collectTopLevelAttrCssStringSpans(styleScan.nonStyleClean, vs0, vs1)) {
      if (isAlreadyScannedStyledSpan(sp.fullStart, sp.fullEnd)) continue;
      const afterTok = styleScan.nonStyleClean.slice(sp.fullEnd, Math.min(styleScan.nonStyleClean.length, sp.fullEnd + 8));
      if (/^\s*:/.test(afterTok) && isValidJsObjKeyPos(styleScan.nonStyleClean, sp.fullStart, markupOpts, markupCtx)) continue;
      if (sp.isTemplate) {
        scanCssTemplateSpanFloor(sp, { allowExternalFocus: false });
      } else {
        scanCssStringLiteralFloor(sp.start, sp.end, { allowExternalFocus: false, isJsString: true });
      }
    }
  }
  if (styleScan.nonStyleClean.includes("style:") || styleScan.nonStyleClean.includes("STYLE:")) for (const dm of styleScan.nonStyleClean.matchAll(/(?<![a-zA-Z0-9_-])style:(transition(?:-property)?|(?:min-|max-)?(?:width|inline-size)|outline(?:-(?:style|width|color))?)(?:\|important)?\s*=\s*(?:"([^"]*)"|'([^']*)'|\{)/gi)) {
    if (!isRealOpenTagAttrPos(dm.index)) continue;
    const rawProp = dm[1];
    if (dm[2] !== undefined || dm[3] !== undefined) {
      const dVal = dm[2] ?? dm[3] ?? "";
      const qChar = dm[2] !== undefined ? '"' : "'";
      const dStart = dm.index + dm[0].indexOf(qChar) + 1;
      if (!dVal.includes("{")) {
        checkJsPropFloor(rawProp, dVal, dStart);
      } else {
        const interps = [];
        for (let k = 0; k < dVal.length; k++) {
          if (dVal[k] === "{") {
            const closeB = findBal(dVal, k, "{", "}");
            if (closeB === -1) break;
            interps.push({ start: k, end: closeB + 1, innerExpr: dVal.slice(k + 1, closeB) });
            k = closeB;
          }
        }
        if (interps.length === 0) {
          checkJsPropFloor(rawProp, dVal, dStart);
        } else if (
          interps.length === 1 &&
          !dVal.slice(0, interps[0].start).trim() &&
          !dVal.slice(interps[0].end).trim()
        ) {
          checkJsPropWithExpr(rawProp, interps[0].innerExpr, dStart + interps[0].start + 1, true);
        } else {
          const outlineProp = normalizeOutlineCssProp(rawProp);
          for (const ip of interps) {
            const { values } = extractJsStyleExprValues(ip.innerExpr, dStart + ip.start + 1, outlineProp, { forCssBody: true, rawNumeric: true });
            const buildComposed = (branchVal) => {
              const parts = [];
              let pCur = 0;
              for (const oIp of interps) {
                parts.push(dVal.slice(pCur, oIp.start));
                parts.push(oIp === ip ? branchVal : "var(--_)");
                pCur = oIp.end;
              }
              parts.push(dVal.slice(pCur));
              return parts.join("");
            };
            const composedItems = values.map((item) => ({
              ...item,
              composedVal: buildComposed(item.val),
            }));
            const composedHasVisibleFocus =
              Boolean(outlineProp) &&
              composedItems.some(
                (ci) => ci.focusBranch === "focused" && classifyOutlineDecl(outlineProp, ci.composedVal).state === "visible"
              );
            for (const ci of composedItems) {
              if (
                outlineProp &&
                ci.underCond &&
                composedHasVisibleFocus &&
                ci.focusBranch !== "focused" &&
                classifyOutlineDecl(outlineProp, ci.composedVal).state === "invisible"
              ) {
                continue;
              }
              checkJsPropFloor(rawProp, ci.composedVal, ci.offset);
            }
          }
        }
      }
    } else {
      const openBrace = dm.index + dm[0].length - 1;
      const closeBrace = findBal(styleScan.nonStyleClean, openBrace, "{", "}");
      if (closeBrace !== -1) {
        checkJsPropWithExpr(rawProp, styleScan.nonStyleClean.slice(openBrace + 1, closeBrace), openBrace + 1, true);
      }
    }
  }
}

function scanVideoAutoplayFloor(ctx) {
  const { filePath, findings, markupCtx, markupOpts, nonStyleClean } = ctx;
  if (nonStyleClean.includes("<video") || nonStyleClean.includes("<VIDEO")) {
  for (const vt of extractVideoTags(nonStyleClean, { ...markupOpts, markupCtx, caseSensitive: !/\.html?$/i.test(filePath) })) {
    if (isUnmutedAutoplayVideo(vt.attrs) && !isAutoplayControlledOrShort(nonStyleClean, vt)) {
      findings.push({
        file: filePath,
        line: offsetToLine(nonStyleClean, vt.start),
        ruleId: "dsaf/no-autoplay-unmuted",
        tier: "floor",
        severity: "error",
        message: "Autoplaying `<video>` must include `muted` (and `playsinline`).",
      });
    }
  }
  }
}

// Reflex phase (tier "reflex" or "all"): token-drift checks on the masked surface (hardcoded colors, !important,
// Tailwind arbitrary values and the wave-1 Tailwind surface), then the markup reflex checks (IME keydown, className
// clobbering, component color overrides, RTL physical properties in inline styles).
function scanReflexChecks(ctx) {
  const { allowJsxForFile, cleanComments, collectTopLevelAttrCssStringSpans, componentSources, ext, filePath, findBal, findings, fullMarkupCtx, hasSemanticTokens, isStyle, markupCtx, markupOpts, nonStyleClean, raw, rtlEnabled, seenPhysOffsets, skipTsGen, tailwindSpans } = ctx;
  const surface = maskSvgAndStyleTokens(raw, isStyle, markupOpts, fullMarkupCtx, filePath, cleanComments);
  const collectReflexRawCssAttrRanges = (baseSrc, surfCtx) => {
    if (!baseSrc.includes("style") && !baseSrc.includes("css") && !baseSrc.includes("sx") && !baseSrc.includes("STYLE") && !baseSrc.includes("CSS") && !baseSrc.includes("SX")) {
      return [];
    }
    const outRanges = [];
    const taggedTplMerged = mergeSortedSpans(
      findCssInJsTemplateRanges(baseSrc, surfCtx, markupOpts).map((tr) => [tr.contentStart, tr.contentEnd])
    );
    if (baseSrc.includes("css")) {
      for (const am of baseSrc.matchAll(/(?<![a-zA-Z0-9_:-])css\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
        if (!ciIsRealOpenTagAttrPos(surfCtx, am.index)) continue;
        const val = am[1] !== undefined ? am[1] : am[2];
        const qChar = am[1] !== undefined ? '"' : "'";
        const valStart = am.index + am[0].indexOf(qChar) + 1;
        if (val.length > 0) outRanges.push({ start: valStart, end: valStart + val.length, isTemplate: false, isJsString: false, exprSpans: [] });
      }
    }
    for (const sm of baseSrc.matchAll(/(?<![a-zA-Z0-9_-])(style|sx|css)\s*=\s*\{/gi)) {
      const attrName = sm[1];
      if (/^(?:style|sx|css)$/i.test(attrName) && attrName !== attrName.toLowerCase()) continue;
      if (!ciIsRealOpenTagAttrPos(surfCtx, sm.index)) continue;
      const openBrace = baseSrc.indexOf("{", sm.index);
      const closeBrace = findBal(baseSrc, openBrace, "{", "}");
      if (closeBrace === -1) continue;
      for (const sp of collectTopLevelAttrCssStringSpans(baseSrc, openBrace + 1, closeBrace)) {
        if (sp.end <= sp.start) continue;
        if (hasMergedSpanContaining(taggedTplMerged, sp.start, sp.end)) continue;
        outRanges.push({ ...sp, isJsString: !sp.isTemplate });
      }
    }
    if (baseSrc.includes(":style") || baseSrc.includes(":STYLE")) {
      for (const vm of baseSrc.matchAll(/(?:^|\s)(?::|v-bind:)style\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
        const attrOff = vm.index + vm[0].search(/[:v]/i);
        if (!ciIsRealOpenTagAttrPos(surfCtx, attrOff)) continue;
        const vVal = vm[1] !== undefined ? vm[1] : vm[2];
        if (!vVal) continue;
        const qChar = vm[1] !== undefined ? '"' : "'";
        const vStart = vm.index + vm[0].indexOf(qChar) + 1;
        for (const sp of collectTopLevelAttrCssStringSpans(baseSrc, vStart, vStart + vVal.length)) {
          if (sp.end <= sp.start) continue;
          if (hasMergedSpanContaining(taggedTplMerged, sp.start, sp.end)) continue;
          const afterTok = baseSrc.slice(sp.fullEnd, Math.min(baseSrc.length, sp.fullEnd + 8));
          if (/^\s*:/.test(afterTok) && isValidJsObjKeyPos(baseSrc, sp.fullStart, markupOpts, surfCtx)) continue;
          outRanges.push({ ...sp, isJsString: !sp.isTemplate });
        }
      }
    }
    return outRanges;
  };
  const collectReflexCssInJsCallRanges = (baseSrc, surfCtx) => {
    if (!baseSrc.includes("styled") && !baseSrc.includes("css") && !baseSrc.includes("createGlobalStyle") && !baseSrc.includes("keyframes")) {
      return [];
    }
    const outCallRanges = [];
    const seenStarts = new Set();
    const taggedTplMerged = mergeSortedSpans(
      findCssInJsTemplateRanges(baseSrc, surfCtx, markupOpts).map((tr) => [tr.contentStart, tr.contentEnd])
    );
    const surfProseMerged = mergeSortedSpans(surfCtx.proseSpans);
    const surfJsStrMerged = mergeSortedSpans(surfCtx.jsStringSpans);
    const surfAttrValMerged = mergeSortedSpans(surfCtx.openTags.flatMap((t) => t.attrValueSpans || []));
    const isInNonCode = (idx) =>
      hasSortedSpanAt(surfProseMerged, idx) ||
      hasSortedSpanAt(surfJsStrMerged, idx) ||
      hasSortedSpanAt(surfAttrValMerged, idx);
    const callRe = /(?<![a-zA-Z0-9_$.])(?:styled\b|\bcss\b|\bcreateGlobalStyle\b|\bkeyframes\b)\s*/g;
    for (const m of baseSrc.matchAll(callRe)) {
      if (isInNonCode(m.index)) continue;
      const isBareHelper = !/^styled(?:\s|$)/.test(m[0]);
      if (isBareHelper && /\bfunction\s*\*?\s*$/.test(baseSrc.slice(Math.max(0, m.index - 24), m.index))) continue;
      let cur = m.index + m[0].length;
      if (!isBareHelper) {
        const gPre = skipTsGen(baseSrc, cur);
        if (!gPre.ok) continue;
        cur = gPre.cur;
        if (baseSrc[cur] === ".") {
          const memM = /^\.\s*[a-zA-Z0-9_$]+\b\s*/.exec(baseSrc.slice(cur, cur + 128));
          if (!memM) continue;
          cur += memM[0].length;
        } else if (baseSrc[cur] === "[") {
          const brkM = /^\[\s*(?:"[^"\n]*"|'[^'\n]*')\s*\]\s*/.exec(baseSrc.slice(cur, cur + 128));
          if (!brkM) continue;
          cur += brkM[0].length;
        } else if (baseSrc[cur] === "(") {
          const endArg = findBal(baseSrc, cur, "(", ")");
          if (endArg === -1) continue;
          cur = endArg + 1;
          while (cur < baseSrc.length && /\s/.test(baseSrc[cur])) cur++;
        } else {
          continue;
        }
      }
      const localChainSpans = [];
      while (cur < baseSrc.length) {
        const gInter = skipTsGen(baseSrc, cur);
        if (!gInter.ok) { cur = -1; break; }
        cur = gInter.cur;
        const chainM = /^\s*\.(?:attrs|withConfig)\b\s*/.exec(baseSrc.slice(cur, cur + 64));
        if (!chainM) break;
        const isAttrsChain = /^\s*\.attrs\b/.test(chainM[0]);
        cur += chainM[0].length;
        const gC = skipTsGen(baseSrc, cur);
        if (!gC.ok) { cur = -1; break; }
        cur = gC.cur;
        if (baseSrc[cur] === "(") {
          const endP = findBal(baseSrc, cur, "(", ")");
          if (endP === -1) { cur = -1; break; }
          if (isAttrsChain) {
            for (const [vs, ve] of extractStyledAttrsStyleValueSpans(baseSrc, cur + 1, endP, allowJsxForFile)) {
              localChainSpans.push([vs, ve]);
            }
          }
          cur = endP + 1;
          while (cur < baseSrc.length && /\s/.test(baseSrc[cur])) cur++;
        }
      }
      if (cur === -1) continue;
      const gRes = skipTsGen(baseSrc, cur);
      if (!gRes.ok) continue;
      cur = gRes.cur;
      const pushSpansFromArgs = (argStart, argEnd) => {
        for (const sp of collectTopLevelAttrCssStringSpans(baseSrc, argStart, argEnd)) {
          if (sp.end <= sp.start || seenStarts.has(sp.start)) continue;
          if (hasMergedSpanContaining(taggedTplMerged, sp.start, sp.end)) continue;
          const afterTok = baseSrc.slice(sp.fullEnd, Math.min(baseSrc.length, sp.fullEnd + 8));
          if (/^\s*:/.test(afterTok) && isValidJsObjKeyPos(baseSrc, sp.fullStart, markupOpts, surfCtx)) continue;
          seenStarts.add(sp.start);
          outCallRanges.push({ start: sp.start, end: sp.end, isTemplate: Boolean(sp.isTemplate), isJsString: !sp.isTemplate, exprSpans: sp.exprSpans || [] });
        }
      };
      if (baseSrc[cur] === "`") {
        for (const [cs, ce] of localChainSpans) pushSpansFromArgs(cs, ce);
        continue;
      }
      if (baseSrc[cur] !== "(") continue;
      const endCall = findBal(baseSrc, cur, "(", ")");
      if (endCall === -1) continue;
      if (isBareHelper && isNonCallHelperDecl(baseSrc, m.index, cur, endCall, findBal)) continue;
      for (const [cs, ce] of localChainSpans) pushSpansFromArgs(cs, ce);
      pushSpansFromArgs(cur + 1, endCall);
    }
    return outCallRanges;
  };
  const maskRawCssAttrCustomPropsAndTokens = (charsOut, srcStr, ar) => {
    const rawSlice = srcStr.slice(ar.start, ar.end);
    const normRaw = ar.isJsString ? normalizeJsCssQuoteEscapesPreservingOffsets(rawSlice) : rawSlice;
    const noCmt = ar.isTemplate
      ? normalizeJsCssQuoteEscapesPreservingOffsets(stripCssCommentsInTemplatePreservingLines(rawSlice, allowJsxForFile))
      : stripRawCssCommentsPreservingLines(normRaw);
    const afterCust = blankCssCustomPropDeclsPreservingLines(noCmt, ar.isTemplate ? { allowTemplateExpr: true, allowJsx: allowJsxForFile } : {});
    for (let k = 0; k < rawSlice.length && ar.start + k < charsOut.length; k++) {
      if (afterCust[k] !== noCmt[k] && charsOut[ar.start + k] !== "\n") {
        charsOut[ar.start + k] = " ";
      }
    }
    if (noCmt.includes("{") && /:\s*(?:root|host)\b|@(?:theme|property)\b|\[data-theme\b|\.(?:dark|light)\b/i.test(noCmt)) {
      const workChars = noCmt.split("");
      if (ar.isTemplate && Array.isArray(ar.exprSpans)) {
        for (const [es, ee] of ar.exprSpans) {
          const sRel = es - ar.start;
          const eRel = ee - ar.start;
          for (let k = Math.max(0, sRel); k < Math.min(workChars.length, eRel); k++) {
            if (workChars[k] !== "\n") workChars[k] = "_";
          }
        }
      }
      const maskedForTok = workChars.join("");
      const strippedTok = stripTokenBlocksPreservingLines(maskedForTok);
      for (let k = 0; k < maskedForTok.length && ar.start + k < charsOut.length; k++) {
        if (strippedTok[k] !== maskedForTok[k] && charsOut[ar.start + k] !== "\n") {
          charsOut[ar.start + k] = " ";
        }
      }
      if (ar.isTemplate && Array.isArray(ar.exprSpans)) {
        for (const [es, ee] of ar.exprSpans) {
          const sRel = es - ar.start;
          const eRel = ee - ar.start;
          let pk = sRel - 1;
          while (pk >= 0 && /\s/.test(maskedForTok[pk])) pk--;
          let nk = eRel;
          while (nk < maskedForTok.length && /\s/.test(maskedForTok[nk])) nk++;
          const prevBlanked = pk >= 0 && strippedTok[pk] !== maskedForTok[pk];
          const nextBlanked = nk < maskedForTok.length && strippedTok[nk] !== maskedForTok[nk];
          if (prevBlanked || nextBlanked) {
            maskRangePreservingLines(charsOut, es, ee);
          }
        }
      }
    }
  };
  let nonVars;
  let reflexSurfCtx = null;
  if (isStyle) {
    nonVars = surface.includes("--") ? blankCssCustomPropDeclsPreservingLines(surface) : surface;
  } else {
    reflexSurfCtx = surface === cleanComments ? fullMarkupCtx : scanMarkupContexts(surface, markupOpts);
    const hasSurfaceStyleBlock = (surface.includes("<style") || surface.includes("<STYLE")) ? extractRealStyleBlocks(surface, reflexSurfCtx, markupOpts) : [];
    const hasSurfaceInlineStyle = surface.includes("style") || (ext === ".html" || ext === ".htm" || ext === ".vue") && surface.includes("STYLE");
    const rawAttrRanges = collectReflexRawCssAttrRanges(surface, reflexSurfCtx);
    const callAttrRanges = collectReflexCssInJsCallRanges(surface, reflexSurfCtx);
    const hasSvelteDir = ext === ".svelte" && surface.includes("style:");
    let nvBase = surface;
    if (hasSurfaceStyleBlock.length > 0 || hasSurfaceInlineStyle || rawAttrRanges.length > 0 || callAttrRanges.length > 0 || hasSvelteDir) {
      const nvChars = surface.split("");
      for (const blk of hasSurfaceStyleBlock) {
        const sliceRep = blk.isDangerousHtml
          ? transformStyleJsxCssSpansPreservingJs(blk.text, blankCssCustomPropDeclsPreservingLines)
          : blankCssCustomPropDeclsPreservingLines(surface.slice(blk.bodyStart, blk.bodyEnd));
        for (let k = 0; k < sliceRep.length && blk.bodyStart + k < blk.bodyEnd; k++) {
          nvChars[blk.bodyStart + k] = sliceRep[k];
        }
      }
      if (hasSurfaceInlineStyle) {
        const isHtmlCaseInsensitiveReflexStyle = /^\.(?:html?|htm|vue)$/i.test(String(ext || ""));
        const reflexInlineStyleAttrRe = isHtmlCaseInsensitiveReflexStyle
          ? /(?<![a-zA-Z0-9_:-])style\s*=\s*(?:"([^"]*)"|'([^']*)')/gi
          : /(?<![a-zA-Z0-9_:-])style\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
        for (const attrMatch of surface.matchAll(reflexInlineStyleAttrRe)) {
          if (!ciIsRealOpenTagAttrPos(reflexSurfCtx, attrMatch.index)) continue;
          const val = attrMatch[1] !== undefined ? attrMatch[1] : attrMatch[2];
          if (!val.includes("--")) continue;
          const qChar = attrMatch[1] !== undefined ? '"' : "'";
          const attrStart = attrMatch.index + attrMatch[0].indexOf(qChar) + 1;
          const attrRep = blankCssCustomPropDeclsPreservingLines(val, { allowBracedExpr: true });
          for (let k = 0; k < attrRep.length && attrStart + k < attrStart + val.length; k++) {
            nvChars[attrStart + k] = attrRep[k];
          }
        }
      }
      for (const ar of rawAttrRanges) {
        maskRawCssAttrCustomPropsAndTokens(nvChars, surface, ar);
      }
      for (const cr of callAttrRanges) {
        maskRawCssAttrCustomPropsAndTokens(nvChars, surface, cr);
      }
      if (hasSvelteDir) {
        for (const sd of findSvelteStyleDirectives(surface)) {
          if (sd.isCustomProp && ciIsRealOpenTagAttrPos(reflexSurfCtx, sd.start)) {
            maskRangePreservingLines(nvChars, sd.valStart, sd.valEnd);
          }
        }
      }
      nvBase = nvChars.join("");
    }
    if (nvBase.includes("--") && (nvBase.includes("styled") || nvBase.includes("css") || nvBase.includes("createGlobalStyle") || nvBase.includes("keyframes"))) {
      nvBase = blankStyledTemplateCustomPropsPreservingLines(nvBase, null, markupOpts);
    }
    if (!nvBase.includes("--")) {
      nonVars = nvBase;
    } else {
      const nvOutChars = nvBase.split("");
      const nvMarkupCtx = markupOpts ? (nvBase === surface ? reflexSurfCtx : scanMarkupContexts(nvBase, markupOpts)) : null;
      const nvOuterStrSpans = computeMarkupJsOuterStringSpans(nvBase, markupOpts, nvMarkupCtx);
      const nvOuterStrMerged = mergeSortedSpans(nvOuterStrSpans.map(([s0, e0]) => [s0 + 1, e0]));
      const isInsideNvStr = (idx) => hasSortedSpanAt(nvOuterStrMerged, idx);
      const blankCustomPropRe = /(?:\[\s*(?:(["'])--[a-zA-Z0-9_-]+\1|`--[a-zA-Z0-9_-]+`)(?:\s+(?:as|satisfies)\s+[^\]\n]+)?\s*\]|(["'])--[a-zA-Z0-9_-]+\2)\s*:/g;
      let cpm;
      while ((cpm = blankCustomPropRe.exec(nvBase)) !== null) {
        if (isInsideNvStr(cpm.index) || !isValidJsObjKeyPos(nvBase, cpm.index, markupOpts, nvMarkupCtx)) continue;
        let j = cpm.index + cpm[0].length;
        let p = 0, b = 0, k = 0, q = null, lastSig = ":";
        const cParenStack = [];
        while (j < nvBase.length) {
          const ch = nvBase[j];
          if (q) {
            if (ch === "\\" && j + 1 < nvBase.length) { j += 2; continue; }
            if (q === "`" && ch === "$" && j + 1 < nvBase.length && nvBase[j + 1] === "{") {
              const se = findBal(nvBase, j + 1, "{", "}");
              if (se !== -1) { j = se + 1; lastSig = "}"; continue; }
            }
            if (ch === q || (q !== "`" && ch === "\n")) { q = null; lastSig = ch; }
            j++;
            continue;
          }
          const reEnd = skipJsRegexInExpr(nvBase, j, lastSig, cpm.index);
          if (reEnd !== -1 && reEnd <= nvBase.length) { lastSig = "/"; j = reEnd; continue; }
          if (ch === '"' || ch === "'" || ch === "`") q = ch;
          else if (ch === "(") {
            cParenStack.push(/(?:^|[^\w$.])(?:if|while|for(?:\s+await)?)\s*$/.test(nvBase.slice(Math.max(cpm.index, j - 16), j)));
            p++; lastSig = "(";
          } else if (ch === ")") {
            if (p === 0 && b === 0 && k === 0) break;
            p--; lastSig = cParenStack.length > 0 && cParenStack.pop() ? "control)" : ")";
          } else if (ch === "[") { b++; lastSig = ch; }
          else if (ch === "]") { if (b === 0 && p === 0 && k === 0) break; b--; lastSig = ch; }
          else if (ch === "{") { k++; lastSig = ch; }
          else if (ch === "}") { if (k === 0 && p === 0 && b === 0) break; k--; lastSig = ch; }
          else if ((ch === "," || ch === ";") && p === 0 && b === 0 && k === 0) { j++; break; }
          else if (ch === "\n" && p === 0 && b === 0 && k === 0) {
            let la = j + 1;
            while (la < nvBase.length && /[ \t\r\n]/.test(nvBase[la])) la++;
            const nextSlice = nvBase.slice(la, la + 2);
            const beforeNl = nvBase.slice(cpm.index + cpm[0].length, j).trimEnd();
            const prevEndsCont =
              beforeNl.length > 0 &&
              (/(?:&&|\|\||\?\?)$/.test(beforeNl) || (/[?:+]$/.test(beforeNl) && !/\+\+$/.test(beforeNl)));
            if (beforeNl.length > 0 && !prevEndsCont && (!/^(?:\?\.|&&|\|\||\?\?|[?:+])/.test(nextSlice) || nextSlice === "?.")) break;
          } else if (!/\s/.test(ch)) lastSig = ch;
          j++;
        }
        maskRangePreservingLines(nvOutChars, cpm.index, j);
        blankCustomPropRe.lastIndex = Math.max(blankCustomPropRe.lastIndex, j);
      }
      nonVars = nvOutChars.join("");
    }
  }
  const styleTagRanges = [];
  if (!isStyle && (surface.includes("<style") || surface.includes("<STYLE") || surface.includes("styled") || surface.includes("css") || surface.includes("createGlobalStyle") || surface.includes("keyframes") || surface.includes("style") || surface.includes("sx"))) {
    const twSurfCtx = reflexSurfCtx || (surface === cleanComments ? fullMarkupCtx : scanMarkupContexts(surface, markupOpts));
    for (const blk of extractRealStyleBlocks(surface, twSurfCtx, markupOpts)) {
      styleTagRanges.push([blk.bodyStart, blk.bodyEnd, Boolean(blk.isJsxStyle)]);
    }
    if (surface.includes("styled") || surface.includes("css") || surface.includes("createGlobalStyle") || surface.includes("keyframes")) {
      for (const tr of findCssInJsTemplateRanges(surface, twSurfCtx, markupOpts)) {
        styleTagRanges.push([tr.contentStart, tr.contentEnd, false, true, true]);
      }
    }
    for (const ar of collectReflexRawCssAttrRanges(surface, twSurfCtx)) {
      styleTagRanges.push([ar.start, ar.end, false, Boolean(ar.isJsString || ar.isTemplate), Boolean(ar.isTemplate)]);
    }
    for (const cr of collectReflexCssInJsCallRanges(surface, twSurfCtx)) {
      styleTagRanges.push([cr.start, cr.end, false, true, Boolean(cr.isTemplate)]);
    }
  }
  let twInput = isStyle ? nonVars : cleanComments;
  if (!isStyle && styleTagRanges.length > 0) {
    const twChars = cleanComments.split("");
    const cleanSvgRanges = cleanComments.includes("<svg") || cleanComments.includes("<SVG")
      ? findSvgBlockRanges(cleanComments, { ...markupOpts, markupCtx: fullMarkupCtx })
      : [];
    const inCleanSvg = (idx) => cleanSvgRanges.some((r) => idx >= r.start && idx < r.end);
    for (const [s0, e0] of styleTagRanges) {
      for (let k = s0; k < e0 && k < twChars.length && k < nonVars.length; k++) {
        if (!inCleanSvg(k)) twChars[k] = nonVars[k];
      }
    }
    twInput = twChars.join("");
  }
  const { text: twSurface, rawStarts: twRawStarts, rawEnds: twRawEnds } =
    isStyle && !twInput.includes("@apply")
      ? { text: "", rawStarts: null, rawEnds: null }
      : buildTailwindScanSurfaceWithMapPreservingLines(
          twInput,
          isStyle,
          markupOpts,
          styleTagRanges,
          !isStyle
            ? {
                markupCtx: twInput === nonStyleClean ? markupCtx : twInput === cleanComments ? fullMarkupCtx : undefined,
                tailwindSpans: twInput === nonStyleClean ? tailwindSpans : undefined,
              }
            : undefined
        );
  const isHardcodedTwArbitraryColor = (tok) => {
    if (isTokenizedTwArbitraryColor(tok)) return false;
    const tokStr = String(tok || "");
    const openBr = tokStr.indexOf("[");
    const closeBr = openBr !== -1 ? findTwBalancedEnd(tokStr, openBr, "[", "]") : -1;
    if (closeBr <= openBr) return false;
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
      const openP = ldm.index + ldm[0].length - 1;
      let depth = 1;
      let quote = null;
      let k = openP + 1;
      while (k < norm.length && depth > 0) {
        const ch = norm[k];
        if (quote) {
          if (ch === "\\" && k + 1 < norm.length) k++;
          else if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") quote = ch;
        else if (ch === "(") depth++;
        else if (ch === ")") depth--;
        k++;
      }
      if (depth === 0 && !isTokenizedColorFn(norm.slice(ldm.index, k))) {
        return true;
      }
    }
    return false;
  };
  let nonTwHex = nonVars;
  if (twSurface && twSurface.includes("[")) {
    const nonTwChars = nonVars.split("");
    TW_ARB_COLOR_RE.lastIndex = 0;
    for (const m of twSurface.matchAll(TW_ARB_COLOR_RE)) {
      if (!isHardcodedTwArbitraryColor(m[1]) && !isTokenizedTwArbitraryColor(m[1])) continue;
      const ms = m.index;
      const me = ms + m[0].length;
      const rawS = twRawStarts && twRawStarts[ms] != null ? Math.min(ms, twRawStarts[ms]) : ms;
      const rawE = twRawEnds && me > ms && twRawEnds[me - 1] != null ? Math.max(me, twRawEnds[me - 1]) : me;
      maskRangePreservingLines(nonTwChars, rawS, rawE);
    }
    for (const [vs, ve] of scanTwHashVariantSpans(twSurface)) {
      const rawS = twRawStarts && twRawStarts[vs] != null ? Math.min(vs, twRawStarts[vs]) : vs;
      const rawE = twRawEnds && ve > vs && twRawEnds[ve - 1] != null ? Math.max(ve, twRawEnds[ve - 1]) : ve;
      maskRangePreservingLines(nonTwChars, rawS, rawE);
    }
    nonTwHex = nonTwChars.join("");
  }
  const maskCssUrlsAndHeaders = (cssStr, maskHeaders = true) => {
    const noUrlCss = maskCssUrlsPreservingLines(cssStr);
    const chars = noUrlCss.split("");
    if (maskHeaders) {
      let hStart = 0;
      let q = null;
      let interpDepth = 0;
      let parenDepth = 0;
      for (let i = 0; i < noUrlCss.length; i++) {
        const c = noUrlCss[i];
        if (q) {
          if (c === "\\" && i + 1 < noUrlCss.length) {
            i += quotedEscLen(noUrlCss, i, noUrlCss.length) - 1;
            continue;
          }
          if (c === q || c === "\n") q = null;
          continue;
        }
        if (c === "\\" && i + 1 < noUrlCss.length) {
          i += quotedEscLen(noUrlCss, i, noUrlCss.length) - 1;
          continue;
        }
        if (c === '"' || c === "'") {
          q = c;
          continue;
        }
        if (c === "{") {
          if (interpDepth > 0 || (i > 0 && noUrlCss[i - 1] === "#")) {
            interpDepth++;
          } else {
            const hdr = noUrlCss.slice(hStart, i);
            const hdrTrim = hdr.trimStart();
            if (/^@supports\b/i.test(hdrTrim)) {
              maskRangePreservingLines(chars, hStart, i);
            } else if (!/^@(?:mixin|function|include|each|if|else\s+if|while|for|container)\b/i.test(hdrTrim) && hdr.includes("#")) {
              maskRangePreservingLines(chars, hStart, i);
            }
            hStart = i + 1;
            parenDepth = 0;
          }
        } else if (c === "(") {
          if (interpDepth === 0) parenDepth++;
        } else if (c === ")") {
          if (interpDepth === 0 && parenDepth > 0) parenDepth--;
        } else if (c === ";") {
          if (interpDepth === 0 && parenDepth === 0) {
            const hdrTrim = noUrlCss.slice(hStart, i).trimStart();
            if (/^@(?:import|charset|namespace)\b/i.test(hdrTrim)) {
              maskRangePreservingLines(chars, hStart, i);
            }
            hStart = i + 1;
          }
        } else if (c === "}") {
          if (interpDepth > 0) interpDepth--;
          else {
            hStart = i + 1;
            parenDepth = 0;
          }
        }
      }
    }
    return chars.join("");
  };
  let declColorSurface = "";
  if (isStyle) {
    declColorSurface = maskCssQuotedStringsPreservingLines(maskCssUrlsAndHeaders(nonTwHex, true));
  } else if (
    nonTwHex.includes("<style") ||
    nonTwHex.includes("<STYLE") ||
    nonTwHex.includes("style") ||
    nonTwHex.includes("STYLE") ||
    nonTwHex.includes("css") ||
    nonTwHex.includes("CSS") ||
    nonTwHex.includes("sx") ||
    nonTwHex.includes("SX") ||
    nonTwHex.includes("styled") ||
    nonTwHex.includes("createGlobalStyle") ||
    nonTwHex.includes("keyframes")
  ) {
    const nonTwCtx = nonTwHex === cleanComments ? fullMarkupCtx : scanMarkupContexts(nonTwHex, markupOpts || {});
    const impStyleOnly = extractImportantStyleSurfacePreservingLines(nonTwHex, false, { ...(markupOpts || {}), markupCtx: nonTwCtx });
    const impChars = maskCssUrlsAndHeaders(impStyleOnly, false).split("");
    for (const sb of extractRealStyleBlocks(nonTwHex, nonTwCtx, markupOpts || {})) {
      const maskedHdrSlice = maskCssUrlsAndHeaders(impStyleOnly.slice(sb.bodyStart, sb.bodyEnd), true);
      for (let k = 0; k < maskedHdrSlice.length && sb.bodyStart + k < sb.bodyEnd; k++) {
        impChars[sb.bodyStart + k] = maskedHdrSlice[k];
      }
    }
    for (const tr of findCssInJsTemplateRanges(nonTwHex, nonTwCtx, markupOpts || {})) {
      const maskedTplHdr = maskCssUrlsAndHeaders(impStyleOnly.slice(tr.contentStart, tr.contentEnd), true);
      for (let k = 0; k < maskedTplHdr.length && tr.contentStart + k < tr.contentEnd; k++) {
        impChars[tr.contentStart + k] = maskedTplHdr[k];
      }
    }
    for (const ar of collectReflexRawCssAttrRanges(nonTwHex, nonTwCtx)) {
      const maskedAttrHdr = maskCssUrlsAndHeaders(impStyleOnly.slice(ar.start, ar.end), true);
      for (let k = 0; k < maskedAttrHdr.length && ar.start + k < ar.end; k++) {
        impChars[ar.start + k] = maskedAttrHdr[k];
      }
    }
    for (const cr of collectReflexCssInJsCallRanges(nonTwHex, nonTwCtx)) {
      const maskedCallHdr = maskCssUrlsAndHeaders(impStyleOnly.slice(cr.start, cr.end), true);
      for (let k = 0; k < maskedCallHdr.length && cr.start + k < cr.end; k++) {
        impChars[cr.start + k] = maskedCallHdr[k];
      }
    }
    declColorSurface = impChars.join("");
  }
  const hexSpansInFile = [];
  if (declColorSurface.includes("#")) {
    REFLEX_HEX_RE.lastIndex = 0;
    for (const m of declColorSurface.matchAll(REFLEX_HEX_RE)) {
      hexSpansInFile.push([m.index, m.index + m[0].length]);
      findings.push({
        file: filePath,
        line: offsetToLine(declColorSurface, m.index),
        ruleId: "dsaf/hardcoded-color",
        tier: "reflex",
        severity: "warning",
        message: `Hardcoded color \`${m[0]}\` outside token block; bind to \`var(--*)\`.`,
      });
    }
  }
  let dynColorRawSource = null;
  const ensureDynColorRawSource = () => {
    if (dynColorRawSource === null) {
      dynColorRawSource = buildDynColorRawSource(nonTwHex, cleanComments, isStyle, fullMarkupCtx, markupOpts);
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
      const closeIdx = findBalancedDelimEndSimple(s, openIdx, "(", ")", false, false, true);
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
  const emitHardcodedColorFns = (sliceText, baseOff, depth = 0) => {
    if (depth > 16 || !sliceText) return;
    for (const m of findHardcodedColorFunctions(sliceText)) {
      const absIndex = baseOff + m.index;
      const absEnd = absIndex + m.text.length;
      const mAbs = { index: absIndex, text: m.text };
      const dynColor = isDynamicColorFnMatchTokenized(mAbs, ensureDynColorRawSource(), {
        isStyle,
        isSvelte: ext === ".svelte",
        allowJsx: allowJsxForFile,
      });
      if (dynColor.tokenized) continue;
      if (hexSpansInFile.some(([hs, he]) => hs >= absIndex && he <= absEnd)) {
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
      findings.push({
        file: filePath,
        line: offsetToLine(declColorSurface, absIndex),
        ruleId: "dsaf/hardcoded-color",
        tier: "reflex",
        severity: "warning",
        message: `Hardcoded functional color \`${dynColor.displayText}\` outside token block; bind to \`var(--*)\`.`,
      });
    }
  };
  if (declColorSurface.includes("(")) emitHardcodedColorFns(declColorSurface, 0, 0);
  if (nonVars.includes("important") || nonVars.includes("IMPORTANT")) {
    const impSurface = maskCssUrlsPreservingLines(extractImportantStyleSurfacePreservingLines(nonVars, isStyle, markupOpts || {}));
    REFLEX_IMP_RE.lastIndex = 0;
    for (const m of impSurface.matchAll(REFLEX_IMP_RE)) {
      findings.push({
        file: filePath,
        line: offsetToLine(surface, m.index),
        ruleId: "dsaf/important-override",
        tier: "reflex",
        severity: "warning",
        message: "Disallowed `!important` override outside spec rules.",
      });
    }
  }
  if (twSurface) {
    if (twSurface.includes("[")) {
      TW_ARB_COLOR_RE.lastIndex = 0;
      for (const m of twSurface.matchAll(TW_ARB_COLOR_RE)) {
        if (!isHardcodedTwArbitraryColor(m[1])) continue;
        findings.push({
          file: filePath,
          line: offsetToLine(twSurface, m.index),
          ruleId: "dsaf/tailwind-arbitrary",
          tier: "reflex",
          severity: "warning",
          message: `Tailwind arbitrary bracket utility \`${m[1]}\`; bind to theme tokens.`,
        });
      }
      TW_ARB_SPACE_RE.lastIndex = 0;
      for (const m of twSurface.matchAll(TW_ARB_SPACE_RE)) {
        findings.push({
          file: filePath,
          line: offsetToLine(twSurface, m.index),
          ruleId: "dsaf/tailwind-arbitrary",
          tier: "reflex",
          severity: "warning",
          message: `Tailwind arbitrary bracket utility \`${m[1]}\`; bind to theme tokens.`,
        });
      }
      for (const m of twSurface.matchAll(TW_ARB_FONT_SIZE_RE)) {
        findings.push({
          file: filePath,
          line: offsetToLine(twSurface, m.index),
          ruleId: "dsaf/tailwind-arbitrary",
          tier: "reflex",
          severity: "warning",
          message: `Tailwind arbitrary bracket utility \`${m[1]}\`; bind to theme tokens.`,
        });
      }
    }
    scanTwSurfaceWave1({
      twSurface,
      twRawStarts,
      filePath,
      findings,
      rtlEnabled,
      hasSemanticTokens,
      seenPhysOffsets,
    });
  }
  if (!isStyle) {
    scanImeKeydownFindings(nonStyleClean, cleanComments, markupCtx, allowJsxForFile, filePath, findings);
    scanClassNameClobberFindings(nonStyleClean, markupCtx, allowJsxForFile, filePath, findings);
    scanComponentColorOverrideFindings(
      nonStyleClean,
      cleanComments,
      markupCtx,
      tailwindSpans,
      allowJsxForFile,
      componentSources,
      filePath,
      findings
    );
    if (rtlEnabled) {
      for (const am of nonStyleClean.matchAll(/(?<![a-zA-Z0-9_:-])style\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
        if (!ciIsRealOpenTagAttrPos(markupCtx, am.index)) continue;
        const val = am[1] !== undefined ? am[1] : am[2];
        const qChar = am[1] !== undefined ? '"' : "'";
        const valStart = am.index + am[0].indexOf(qChar) + 1;
        scanPhysicalStylePropsForRtl(val, valStart, true, nonStyleClean, filePath, findings, seenPhysOffsets);
      }
      for (const sm of nonStyleClean.matchAll(/(?<![a-zA-Z0-9_-])(?:style|sx)\s*=\s*\{/g)) {
        if (!ciIsRealOpenTagAttrPos(markupCtx, sm.index)) continue;
        const openBrace = nonStyleClean.indexOf("{", sm.index);
        const closeBrace = findBal(nonStyleClean, openBrace, "{", "}");
        if (closeBrace === -1) continue;
        let objStart = openBrace + 1;
        while (objStart < closeBrace && /\s/.test(nonStyleClean[objStart])) objStart++;
        if (nonStyleClean[objStart] === "{") {
          const innerClose = findBal(nonStyleClean, objStart, "{", "}");
          if (innerClose !== -1 && innerClose < closeBrace) {
            scanPhysicalStylePropsForRtl(
              nonStyleClean.slice(objStart + 1, innerClose),
              objStart + 1,
              false,
              nonStyleClean,
              filePath,
              findings,
              seenPhysOffsets
            );
          }
        }
      }
    }
  }
}

// Reflex phase on stylesheet rule blocks: raw motion timing when the design system has motion tokens, and untokenized
// Shadow DOM ::part() overrides.
function scanCssMotionAndPartReflex(ctx) {
  const { cleanComments, filePath, findings, hasMotionTokens, hasSemanticTokens, includeReflex, parsedSlices } = ctx;
  if (includeReflex && hasMotionTokens) {
    const seenMotionLines = new Set();
    for (const { slice, cssBlocks } of parsedSlices) {
      for (const blk of cssBlocks) {
        const effSel = String(blk.resolvedSelector || blk.selector || "").trim();
        if (/^(?::root|@theme\b|@property\b)/i.test(effSel)) continue;
        const declSurf = maskAtApplyDeclsPreservingLines(maskCssUrlsPreservingLines(maskCssQuotedStringsPreservingLines(blk.body)));
        for (const m of declSurf.matchAll(/(?<![a-zA-Z0-9_$@-])(transition(?:-duration|-timing-function)?|animation(?:-duration|-timing-function)?)\s*:\s*([^;{}]+)/gi)) {
          const valWithoutVars = m[2].replace(/var\([^)]*\)/gi, " ").trim();
          const durMatch = /(?<![a-zA-Z0-9_$-])(\d+(?:\.\d+)?|\.\d+)(m?s)\b/i.exec(valWithoutVars);
          const durMs = durMatch ? Number(durMatch[1]) * (durMatch[2].toLowerCase() === "s" ? 1000 : 1) : 0;
          const hasNonZeroDur = durMs > 1;
          const hasRawCubic = /cubic-bezier\s*\([^)]+\)/i.test(valWithoutVars);
          if (!hasNonZeroDur && !hasRawCubic) continue;
          const line = offsetToLine(cleanComments, slice.baseOffset + blk.bodyStart + m.index);
          if (seenMotionLines.has(line)) continue;
          seenMotionLines.add(line);
          findings.push({
            file: filePath,
            line,
            ruleId: "dsaf/motion-raw-timing",
            tier: "reflex",
            severity: "warning",
            message: `Raw literal motion timing in \`${m[1]}: ${m[2].trim()}\`; use semantic \`var(--motion-*)\` / \`var(--duration-*)\` tokens.`,
          });
        }
      }
    }
  }
  if (includeReflex && cleanComments.includes("::part")) {
    const seenPartLines = new Set();
    for (const { slice, cssBlocks } of parsedSlices) {
      for (const blk of cssBlocks) {
        const effSel = String(blk.resolvedSelector || blk.selector || "").trim();
        if (!/::part\s*\([^)]+\)/i.test(effSel)) continue;
        const declSurf = maskAtApplyDeclsPreservingLines(maskCssUrlsPreservingLines(maskCssQuotedStringsPreservingLines(blk.body)));
        for (const m of declSurf.matchAll(/(?<![a-zA-Z0-9_$-])([a-zA-Z_-][a-zA-Z0-9_-]*)\s*:\s*([^;{}]+)/gi)) {
          const prop = m[1].toLowerCase();
          if (prop.startsWith("--")) continue;
          const val = m[2];
          let valNoVars = val;
          for (let i = 0; i < 4; i++) {
            const next = valNoVars.replace(/\bvar\s*\(\s*--[a-zA-Z0-9_-]+\s*\)/gi, " ");
            if (next === valNoVars) break;
            valNoVars = next;
          }
          const hasImp = /!\s*important\b/i.test(val);
          const hasRawColor = /#[0-9a-fA-F]{3,8}\b|\b(?:rgb|rgba|hsl|hsla|oklch|oklab|lab|lch|color)\s*\(/i.test(valNoVars);
          const isSpacingOrRadius = /^(?:padding|margin|gap|row-gap|column-gap|border-radius|border-(?:top|right|bottom|left|start|end)-[a-z-]*radius|font-size)$/i.test(prop);
          const hasRawPx =
            hasSemanticTokens &&
            isSpacingOrRadius &&
            /(?<![a-zA-Z0-9_.-])(?:0?\.\d+|[1-9]\d*(?:\.\d+)?)px\b/i.test(valNoVars);
          if (!hasImp && !hasRawColor && !hasRawPx) continue;
          const line = offsetToLine(cleanComments, slice.baseOffset + blk.bodyStart + m.index);
          if (seenPartLines.has(line)) continue;
          seenPartLines.add(line);
          findings.push({
            file: filePath,
            line,
            ruleId: "dsaf/shadow-part-drift",
            tier: "reflex",
            severity: "warning",
            message: `Shadow DOM \`::part()\` override in \`${effSel}\` uses untokenized \`${prop}: ${val.trim()}\`; style \`::part()\` with semantic \`var(--*)\` tokens without \`!important\`.`,
          });
        }
      }
    }
  }
}

// Markup phase (Floor and Reflex): wave-1 Tailwind/markup attribute checks and the static a11y checks (rule modules
// and inline a11y rules). Records on ctx whether the a11y scan followed local imports.
function scanMarkupWave1AndA11y(ctx) {
  const { allowJsxForFile, filePath, findings, includeFloor, includeReflex, isStyle, markupCtx, nonStyleClean, options, seenCursorOffsets, seenFocusOffsets, tailwindSpans, unknownByRule } = ctx;
  let { followedImports } = ctx;
  if (!isStyle) {
    scanMarkupTwAttrWave1({
      nonStyleClean,
      markupCtx,
      tailwindSpans,
      allowJsxForFile,
      filePath,
      findings,
      includeFloor,
      includeReflex,
      seenCursorOffsets,
      seenFocusOffsets,
    });
    if ((includeFloor || includeReflex) && markupCtx && markupCtx.openTags.length > 0) {
      const a11yFindings = columnTracked([]);
      followedImports = scanStaticA11yFindings({
        nonStyleClean,
        markupCtx,
        allowJsxForFile,
        filePath,
        findings: a11yFindings,
        fileDir: options.fileDir || null,
        follow: !options.litProjection, // a Lit projection has lost the script around the template
        unknown: unknownByRule,
      });
      colLastLine = 0;
      findings.push(...a11yFindings.filter((f) => (f.tier === "floor" ? includeFloor : includeReflex)));
    }
  }
  ctx.followedImports = followedImports;
}

// Reflex phase: rule-api declaration visitors over plain JS/TS style objects (see the comment inside).
function scanJsObjectDeclarationsReflex(ctx) {
  const { cleanComments, filePath, findings, fullMarkupCtx, includeReflex, isStyle, options, sfcCommentOpts } = ctx;
  // rule-api `declaration` surface, file-scan side: plain JS/TS style objects (rules that read "js-object" declarations).
  // Token and theme modules define the values; a line that already has a dsaf/hardcoded-color finding (style={{}}, sx,
  // styled, css) is not reported twice.
  if (
    includeReflex &&
    !isStyle &&
    !sfcCommentOpts.isMarkupSfc &&
    !options.litProjection &&
    !/\.d\.[cm]?ts$/i.test(filePath) &&
    !JS_STYLE_DEFINITION_FILE_RE.test(String(filePath).replace(/\\/g, "/"))
  ) {
    const jsDeclFindings = [];
    const visitJsDecl = declarationVisitor({ filePath, findings: jsDeclFindings, lineOf: (o) => offsetToLine(cleanComments, o), sources: ["js-object"] });
    if (visitJsDecl.ruleIds.length > 0 && cleanComments.includes(":")) {
      let objSurface = cleanComments;
      const prose = fullMarkupCtx?.proseSpans || [];
      if (prose.length > 0) {
        const chars = objSurface.split("");
        for (const [a, b] of prose) for (let k = a; k < b && k < chars.length; k++) if (chars[k] !== "\n") chars[k] = " ";
        objSurface = chars.join("");
      }
      for (const d of extractJsStyleObjectDeclarations(objSurface)) {
        visitJsDecl({ property: d.property, rawProperty: d.rawProperty, value: d.value, important: false, start: d.valueStart, line: offsetToLine(cleanComments, d.valueStart), source: "js-object" });
      }
      if (jsDeclFindings.length > 0) {
        const colorLines = new Set(findings.filter((f) => f.ruleId === "dsaf/hardcoded-color").map((f) => f.line));
        for (const f of jsDeclFindings) if (!colorLines.has(f.line)) findings.push(f);
      }
    }
  }
}

// Epilogue: merges the findings of Lit html`` template projections, applies dsaf-ignore waivers (applyIgnores), the
// gate profile / rule set / config overrides and the tier filter, fills columns and builds the result object.
function finalizeScanResult(ctx) {
  const { cleanComments, effectiveProfile, effectiveRuleSet, expandTier, filePath, findings, followedImports, hasMotionTokens, hasPolicyTransform, includeFloor, includeReflex, isStyle, options, raw, sfcCommentOpts, tier, unknownByRule } = ctx;
  const LIT_WAIVER_META = new Set(["dsaf/unused-ignore", "dsaf/waiver-malformed", "dsaf/floor-waiver-rejected", "dsaf/waiver-reason-weak"]);
  const litMetaActive = [];
  const litWaived = [];
  const litUnused = [];
  // B7: scan Lit `html\`...\`` templates as markup. Findings join this file's list, so its dsaf-ignore comments apply.
  if (!isStyle && !sfcCommentOpts.isMarkupSfc && !options.litProjection && /(?<![\w$.])html`/.test(cleanComments)) {
    const litTier = expandTier ? "all" : options.tier;
    for (const proj of projectLitHtmlTemplates(cleanComments)) {
      const inner = scanUiContent(proj, `${filePath}.vue`, { ...options, tier: litTier, litProjection: true, reportUnusedIgnores: Boolean(options.reportUnusedIgnores) });
      colRawLen = raw.length;
      colLastLine = 0;
      for (const f of inner.active) {
        // the projection keeps lines, not offsets: drop its column, fillFindingColumns() gives the line's first token
        if (LIT_WAIVER_META.has(f.ruleId)) {
          litMetaActive.push({ ...f, file: filePath, column: 0 });
        } else if (!findings.some((o) => o.line === f.line && o.ruleId === f.ruleId)) {
          findings.push({ ...f, file: filePath, column: 0 });
        }
      }
      for (const w of inner.waived || []) litWaived.push({ ...w, file: filePath, column: 0 });
      for (const u of inner.unusedIgnores || []) litUnused.push({ ...u, file: filePath, column: 0 });
      for (const [rid, n] of Object.entries(inner.unknownValues || {})) unknownByRule[rid] = (unknownByRule[rid] || 0) + n;
    }
  }
  // B7(b): present only when something was left unjudged, so results of files without such values keep their shape.
  const unknownExtra = { ...(Object.keys(unknownByRule).length > 0 ? { unknownValues: unknownByRule } : {}), ...(followedImports ? { followedImports: true } : {}) };

  if (findings.length === 0 && litMetaActive.length === 0 && litWaived.length === 0 && litUnused.length === 0 && !raw.includes("dsaf-ignore")) {
    return {
      file: filePath,
      active: [],
      waived: [],
      unusedIgnores: [],
      counts: { floor: 0, reflex: 0, finish: 0, waived: 0, unusedIgnores: 0 },
      ...unknownExtra,
    };
  }
  const evaluatedRules = includeFloor
    ? includeReflex
      ? hasMotionTokens
        ? ALL_EVALUATED_RULES_MOTION
        : ALL_EVALUATED_RULES_BASE
      : FLOOR_EVALUATED_RULES
    : includeReflex
    ? hasMotionTokens
      ? REFLEX_EVALUATED_RULES_MOTION
      : REFLEX_EVALUATED_RULES_BASE
    : [];
  const applied = applyIgnores(findings, raw, filePath, {
    reportUnusedIgnores: Boolean(options.reportUnusedIgnores),
    evaluatedRules,
    profile: effectiveProfile,
    ruleSet: effectiveRuleSet,
    config: options.config,
  });
  if (litMetaActive.length > 0 || litWaived.length > 0 || litUnused.length > 0) {
    const metaKey = (x) => `${x.line}:${x.ruleId}:${x.targetRuleId || ""}`;
    const seenAct = new Set(applied.active.filter((x) => LIT_WAIVER_META.has(x.ruleId)).map(metaKey));
    for (const m of litMetaActive) {
      const k = metaKey(m);
      if (seenAct.has(k)) continue;
      seenAct.add(k);
      applied.active.push(m);
    }
    const seenWaived = new Set(applied.waived.map((x) => `${x.line}:${x.ruleId}`));
    for (const w of litWaived) {
      const k = `${w.line}:${w.ruleId}`;
      if (seenWaived.has(k)) continue;
      applied.waived.push(w);
    }
    const seenUnused = new Set(applied.unusedIgnores.map(metaKey));
    for (const u of litUnused) {
      const k = metaKey(u);
      if (seenUnused.has(k)) continue;
      seenUnused.add(k);
      applied.unusedIgnores.push(u);
    }
  }
  if (hasPolicyTransform) {
    if (effectiveProfile !== "strict" || effectiveRuleSet) {
      applied.active = applyGateProfile(applied.active, effectiveProfile, { ruleSet: effectiveRuleSet || null });
      applied.waived = applyGateProfile(applied.waived, effectiveProfile, { ruleSet: effectiveRuleSet || null });
    }
    if (options.config) {
      applied.active = applyConfigRules(applied.active, options.config);
      applied.waived = applyConfigRules(applied.waived, options.config);
      const dropUnusedRule = options.config.rules?.["dsaf/unused-ignore"] === "off";
      const dropMalformedRule = options.config.rules?.["dsaf/waiver-malformed"] === "off";
      if ((dropUnusedRule || dropMalformedRule) && applied.unusedIgnores.length > 0) {
        applied.unusedIgnores = applied.unusedIgnores.filter(
          (u) => !((dropUnusedRule && u?.ruleId === "dsaf/unused-ignore") || (dropMalformedRule && u?.ruleId === "dsaf/waiver-malformed"))
        );
      }
    }
  }
  const applyTierFilter = expandTier;
  if (applyTierFilter) {
    applied.active = applied.active.filter((f) => {
      if (f?.ruleId === "dsaf/waiver-malformed") return true;
      if (options.reportUnusedIgnores && f?.ruleId === "dsaf/unused-ignore") return true;
      return tier === "reflex" ? f.tier === "reflex" : f.tier === "floor";
    });
    applied.waived = applied.waived.filter((x) => (tier === "reflex" ? x.tier === "reflex" : x.tier === "floor"));
  }
  if (applyTierFilter || hasPolicyTransform || litMetaActive.length > 0 || litWaived.length > 0 || litUnused.length > 0) {
    applied.counts = {
      ...applied.counts,
      floor: applied.active.filter((f) => f.tier === "floor").length,
      reflex: applied.active.filter((f) => f.tier === "reflex").length,
      finish: applied.active.filter((f) => f.tier === "finish").length,
      waived: applied.waived.length,
      unusedIgnores: applied.unusedIgnores.length,
    };
  }
  fillFindingColumns(raw, [applied.active, applied.waived, applied.unusedIgnores]);
  return { file: filePath, ...applied, ...unknownExtra };
}

export function checkFile(filePath, options = {}) {
  syncCustomRules(options.config); // the config's custom rules, compiled in this thread (a --jobs worker gets the config as JSON)
  const abs = resolve(filePath);
  let raw;
  if (typeof options.readText === "function") {
    const cached = options.readText(abs, 5_000_000);
    if (typeof cached === "string") raw = cached;
  }
  const maxCheckBytes = options.maxFileBytes > 0 ? options.maxFileBytes : 50_000_000;
  if (raw === undefined) {
    if (!existsSync(abs)) throw new Error(`File not found: ${abs}`);
    const fst = statSync(abs);
    if (!fst.isFile()) throw new Error(`File not found: ${abs}`);
    if (fst.size > maxCheckBytes) throw new Error(`File exceeds ${maxCheckBytes} byte safety limit: ${abs}`);
    raw = readFileSync(abs, "utf8");
  }
  if (raw.includes("\u0000") || raw.charCodeAt(0) === 0xfffd) {
    // Not plain UTF-8 text: decode UTF-16, or refuse binary instead of scanning garbage and reporting "clean".
    const bst = statSync(abs);
    if (!bst.isFile() || bst.size > maxCheckBytes) throw new Error(`File exceeds ${maxCheckBytes} byte safety limit: ${abs}`);
    const decoded = decodeSourceBytes(readFileSync(abs));
    if (decoded === null) throw Object.assign(new Error(`Binary content: ${abs}`), { code: "DSAF_BINARY" });
    raw = decoded;
  } else if (raw.charCodeAt(0) === 0xfeff) {
    raw = raw.slice(1);
  }
  const rel = options.displayPath || filePath;
  const externalCssBlocks =
    Array.isArray(options.externalCssBlocks)
      ? options.externalCssBlocks
      : options.dsCss === false
      ? []
      : discoverExternalDsCss(dirname(abs), options.dsCss ?? [], options.dsCssBaseDir ? [options.dsCssBaseDir] : []);
  const repoContext =
    options.repoContext ||
    discoverRepoHookContext(dirname(abs), {
      dsCss: options.dsCss,
      dsCssBaseDirs: options.dsCssBaseDirs || (options.dsCssBaseDir ? [options.dsCssBaseDir] : []),
    });
  return withCustomRuleFile(abs, () => {
    const res = scanUiContent(raw, rel, { ...options, externalCssBlocks, repoContext, fileDir: dirname(abs) });
    return options.stylesheetCustomRules ? appendCustomStylesheetFindings(res, raw, rel, options) : res;
  });
}

/**
 * `dsaf hook check` / `dsaf hook stdin`: run the project's custom declaration rules that read stylesheets and `<style>`
 * blocks on this one file (the token scan feeds them in `dsaf check` and `dsaf tokens`, so those callers leave
 * `stylesheetCustomRules` unset and nothing is reported twice). Built-in stylesheet rules stay with the token scan.
 */
function appendCustomStylesheetFindings(res, raw, rel, options) {
  const ext = extname(rel).toLowerCase();
  const isSheet = [".css", ".scss", ".less", ".pcss", ".postcss"].includes(ext);
  const hasBlocks = [".html", ".htm", ".vue", ".svelte", ".astro"].includes(ext) && /<style\b/i.test(raw);
  if (!isSheet && !hasBlocks) return res;
  const found = [];
  const visit = declarationVisitor({ filePath: rel, findings: found, lineOf: () => 1, sources: isSheet ? ["stylesheet"] : ["style-block"], ruleFilter: (r) => r.meta.source === "custom" });
  if (visit.ruleIds.length === 0) return res;
  for (const d of extractStylesheetDeclarations(raw, { styleBlocks: !isSheet })) visit(d);
  if (found.length === 0) return res;
  const applied = applyIgnores(found, raw, rel, { reportUnusedIgnores: false, evaluatedRules: [], profile: options.profile, ruleSet: options.ruleSet, config: options.config });
  const own = new Set(visit.ruleIds);
  // A dsaf-ignore this pass waived or rejected is not unused, although the main scan (which lists the custom rule as
  // evaluated but saw no stylesheet finding for it) reported it so; its rejection notice is kept, as in `dsaf check`.
  const rejectNotice = (f) => (f.ruleId === "dsaf/floor-waiver-rejected" || f.ruleId === "dsaf/waiver-reason-weak") && own.has(f.targetRuleId);
  const consumed = new Set([
    ...applied.waived.filter((f) => own.has(f.ruleId)).map((f) => `${f.ruleId}\u0000${f.waiverLine}`),
    ...applied.active.filter(rejectNotice).map((f) => `${f.targetRuleId}\u0000${f.line}`),
  ]);
  const stillUnused = (f) => !(f?.ruleId === "dsaf/unused-ignore" && consumed.has(`${f.targetRuleId}\u0000${f.line}`));
  if (consumed.size > 0 && (res.unusedIgnores || []).some((f) => !stillUnused(f))) {
    res = { ...res, active: res.active.filter(stillUnused), unusedIgnores: res.unusedIgnores.filter(stillUnused) };
    res.counts = { ...(res.counts || {}), finish: res.active.filter((f) => f.tier === "finish").length, unusedIgnores: res.unusedIgnores.length };
  }
  let active = applied.active.filter((f) => own.has(f.ruleId) || rejectNotice(f));
  let waived = applied.waived.filter((f) => own.has(f.ruleId));
  const profile = options.profile || options.config?.profile || "strict";
  if (profile !== "strict" || options.ruleSet) {
    active = applyGateProfile(active, profile, { ruleSet: options.ruleSet || null });
    waived = applyGateProfile(waived, profile, { ruleSet: options.ruleSet || null });
  }
  if (options.config) {
    active = applyConfigRules(active, options.config);
    waived = applyConfigRules(waived, options.config);
  }
  const tier = options.tier || "floor";
  const keep = (f) => tier === "all" || (tier === "floor" ? f.tier === "floor" : f.tier !== "floor");
  active = active.filter(keep);
  waived = waived.filter(keep);
  if (active.length === 0 && waived.length === 0) return res;
  fillFindingColumns(raw, [active, waived]);
  const out = { ...res, active: [...res.active, ...active].sort((a, b) => a.line - b.line), waived: [...res.waived, ...waived] };
  out.counts = {
    ...(res.counts || {}),
    floor: out.active.filter((f) => f.tier === "floor").length,
    reflex: out.active.filter((f) => f.tier === "reflex").length,
    finish: out.active.filter((f) => f.tier === "finish").length,
    waived: out.waived.length,
    unusedIgnores: (res.unusedIgnores || []).length,
  };
  return out;
}

export function collectUiFiles(targetPath, options = {}) {
  const abs = resolve(targetPath);
  if (!existsSync(abs)) throw new Error(`Target not found: ${abs}`);
  const st = statSync(abs);
  // Coverage accounting (A4): callers pass arrays to learn what was left out and why.
  const noteExcluded = (p) => Array.isArray(options.excluded) && options.excluded.push(p);
  const noteSkipped = (p, reason) => Array.isArray(options.skipped) && options.skipped.push({ path: p, reason });
  const noteFailed = (p, reason) => Array.isArray(options.failed) && options.failed.push({ path: p, reason });
  // A file shown to be DSAF output (config.mjs classifyDsafGeneratedFile: the generator marker alone is not enough) is
  // left out, listed in `generated`, and, as this scan has no output directory of its own, also counted as not analysed.
  const isGenerated = (full, rel) =>
    isDsafGeneratedFile(full) && (Array.isArray(options.generated) && options.generated.push(rel), noteSkipped(rel, "dsaf-output"), true);
  if (st.isFile()) {
    const relFile = basename(abs);
    if (!UI_EXTS.has(extname(abs).toLowerCase()) && Array.isArray(options.skipped)) {
      noteSkipped(relFile, "unsupported-extension");
      return [];
    }
    return [{ full: abs, rel: relFile }];
  }
  if (!st.isDirectory()) throw new Error(`Target is not a regular file or directory: ${abs}`);
  const includeDemos = Boolean(options.includeDemos);

  const out = [];
  const ciFs = process.platform === "darwin" || process.platform === "win32";
  const safeReal = (p) => {
    try {
      return (realpathSync.native || realpathSync)(p);
    } catch {
      return null;
    }
  };
  const rootReal = safeReal(abs) || abs;
  const isInsideRoot = (candidateReal) => {
    if (!candidateReal) return false;
    const relPath = relative(ciFs ? rootReal.toLowerCase() : rootReal, ciFs ? candidateReal.toLowerCase() : candidateReal);
    return relPath === "" || (!(relPath === ".." || relPath.startsWith(`..${sep}`)) && !isAbsolute(relPath));
  };
  const skipRe = includeDemos ? SKIP_UI_RE_WITH_DEMOS : SKIP_UI_RE_NO_DEMOS;
  const isExcludedRelPath = (relPath, isDirEntry = false) => {
    const norm = String(relPath || "").replace(/\\/g, "/").replace(/\/+$/, "");
    if (!norm || norm === ".") return false;
    const segs = norm.split("/").filter(Boolean);
    const dirSegs = isDirEntry ? segs : segs.slice(0, -1);
    if (dirSegs.some((seg) => SKIP_DIRS.has(seg) || seg.startsWith("."))) return true;
    return isDirEntry ? skipRe.test(`${norm}/`) : skipRe.test(norm);
  };
  const visitedFiles = new Set();
  const normKey = (p) => (ciFs ? p.toLowerCase() : p);
  if (Array.isArray(options.precollectedFiles)) {
    const symFiles = [];
    const dirRealCache = new Map();
    for (const entry of options.precollectedFiles) {
      const rawPath = typeof entry === "string" ? entry : entry?.abs || entry?.full || entry?.rel || "";
      if (!rawPath) continue;
      const full = isAbsolute(rawPath) ? rawPath : resolve(abs, rawPath);
      const ext = (typeof entry === "object" && entry && typeof entry.ext === "string" ? entry.ext : extname(full)).toLowerCase();
      const rel = relative(abs, full).replace(/\\/g, "/");
      if (!UI_EXTS.has(ext)) {
        if (UNSUPPORTED_UI_EXTS.has(ext) && rel && !rel.startsWith("../") && !isAbsolute(rel) && !isExcludedRelPath(rel, false)) {
          noteSkipped(rel, "unsupported-extension");
        }
        continue;
      }
      if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) continue;
      if (isExcludedRelPath(rel, false)) {
        noteExcluded(rel);
        continue;
      }
      if (isGenerated(full, rel)) continue;
      let isSym = typeof entry === "object" && entry && typeof entry.isSym === "boolean" ? entry.isSym : null;
      if (isSym === null) {
        try {
          isSym = lstatSync(full).isSymbolicLink();
        } catch {
          continue;
        }
      }
      let realFile = typeof entry === "object" && entry && typeof entry.real === "string" ? entry.real : null;
      if (!realFile) {
        if (!isSym) {
          const d = dirname(full);
          let dReal = dirRealCache.get(d);
          if (dReal === undefined) {
            dReal = safeReal(d);
            dirRealCache.set(d, dReal);
          }
          if (dReal && existsSync(full)) realFile = join(dReal, basename(full));
        } else {
          realFile = safeReal(full);
        }
      }
      if (!isInsideRoot(realFile)) continue;
      const realRel = relative(rootReal, realFile).replace(/\\/g, "/");
      if (isExcludedRelPath(realRel, false)) continue;
      const fileKey = normKey(realFile);
      if (isSym) {
        symFiles.push({ full, rel, fileKey });
      } else if (!visitedFiles.has(fileKey)) {
        visitedFiles.add(fileKey);
        out.push({ full, rel });
      }
    }
    for (const sf of symFiles.sort((a, b) => cmpPath(a.rel, b.rel))) {
      if (visitedFiles.has(sf.fileKey)) continue;
      visitedFiles.add(sf.fileKey);
      out.push({ full: sf.full, rel: sf.rel });
    }
    return out.sort((a, b) => cmpPath(a.rel, b.rel));
  }
  const visitedDirs = new Set();
  const queue = [{ dir: abs }];
  const symQueue = [];
  const symFiles = [];
  while (queue.length > 0 || symQueue.length > 0) {
    const { dir } = queue.length > 0 ? queue.shift() : symQueue.shift();
    const realDir = safeReal(dir);
    if (!isInsideRoot(realDir)) continue;
    const visitKey = normKey(realDir);
    if (visitedDirs.has(visitKey)) continue;
    visitedDirs.add(visitKey);
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => cmpPath(a.name, b.name));
    } catch (err) {
      noteFailed(relative(abs, dir).replace(/\\/g, "/") || ".", `unreadable-directory (${err?.code || "error"})`);
      continue;
    }
    for (const e of entries) {
      if (SKIP_DIRS.has(e.name)) {
        if (e.name !== ".git" && e.name !== "node_modules") noteExcluded(`${relative(abs, join(dir, e.name)).replace(/\\/g, "/")}/`);
        continue;
      }
      const full = join(dir, e.name);
      const isSym = e.isSymbolicLink();
      let isDir = e.isDirectory();
      let isFile = e.isFile();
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
        if (e.name.startsWith(".")) continue;
        const dirRel = relative(abs, full).replace(/\\/g, "/");
        if (isExcludedRelPath(dirRel, true)) {
          noteExcluded(`${dirRel}/`);
          continue;
        }
        const realEntryDir = resolvedEntry || safeReal(full);
        if (!isInsideRoot(realEntryDir)) continue;
        const realDirRel = relative(rootReal, realEntryDir).replace(/\\/g, "/");
        if (isExcludedRelPath(realDirRel, true)) continue;
        if (isSym) symQueue.push({ dir: full });
        else queue.push({ dir: full });
        continue;
      }
      if (!isFile) continue;
      if (UI_EXTS.has(extname(e.name).toLowerCase())) {
        const rel = relative(abs, full).replace(/\\/g, "/");
        const realFile = isSym ? resolvedEntry : join(realDir, e.name);
        if (isSym && !isInsideRoot(realFile)) continue;
        const realRel = relative(rootReal, realFile).replace(/\\/g, "/");
        if (isExcludedRelPath(rel, false) || isExcludedRelPath(realRel, false)) noteExcluded(rel);
        else if (!isGenerated(full, rel)) {
          const fileKey = normKey(realFile);
          if (isSym) {
            symFiles.push({ full, rel, fileKey });
          } else if (!visitedFiles.has(fileKey)) {
            visitedFiles.add(fileKey);
            out.push({ full, rel });
          }
        }
      } else if (UNSUPPORTED_UI_EXTS.has(extname(e.name).toLowerCase())) {
        const relU = relative(abs, full).replace(/\\/g, "/");
        if (!isExcludedRelPath(relU, false)) noteSkipped(relU, "unsupported-extension");
      }
    }
  }
  for (const sf of symFiles.sort((a, b) => cmpPath(a.rel, b.rel))) {
    if (visitedFiles.has(sf.fileKey)) continue;
    visitedFiles.add(sf.fileKey);
    out.push({ full: sf.full, rel: sf.rel });
  }
  return out.sort((a, b) => cmpPath(a.rel, b.rel));
}

function resolveLexInsideCwd(absCwd, absTarget) {
  const isWin = process.platform === "win32";
  const isDriveRoot = isWin && absCwd.length === 3 && absCwd[1] === ":";
  const cwdTrim = absCwd.length > 1 && !isDriveRoot && absCwd.endsWith(sep) ? absCwd.slice(0, -1) : absCwd;
  const relExact = relative(absCwd, absTarget);
  if (relExact === "" || (relExact !== ".." && !relExact.startsWith(`..${sep}`) && !isAbsolute(relExact))) {
    return { inside: true, baseStart: absCwd, segs: relExact ? relExact.split(sep).filter((s) => s && s !== ".") : [] };
  }
  if (process.platform === "darwin" || isWin) {
    const lowCwd = cwdTrim.toLowerCase();
    const lowTarget = absTarget.toLowerCase();
    const matchExact = lowTarget === lowCwd;
    const matchPrefix = cwdTrim === sep || isDriveRoot ? lowTarget.startsWith(lowCwd) : lowTarget.startsWith(lowCwd + sep);
    if (matchExact || matchPrefix) {
      const targetPrefix = matchExact ? absTarget : absTarget.slice(0, cwdTrim.length || 1);
      try {
        const stCwd = statSync(absCwd);
        const stPre = statSync(targetPrefix);
        if (stCwd.dev === stPre.dev && stCwd.ino === stPre.ino) {
          const suffix = matchExact ? "" : cwdTrim === sep || isDriveRoot ? absTarget.slice(cwdTrim.length) : absTarget.slice(cwdTrim.length + sep.length);
          return { inside: true, baseStart: targetPrefix, segs: suffix ? suffix.split(sep).filter((s) => s && s !== ".") : [] };
        }
      } catch {}
    }
  }
  return { inside: false, baseStart: absCwd, segs: [] };
}

function validatePreEditTargetPath(filePath, payloadCwd) {
  const realCi = process.platform === "win32";
  const normRealKey = (p) => (realCi ? p.toLowerCase() : p);
  const realOf = (p) => (realpathSync.native || realpathSync)(p);
  const absTarget = resolve(filePath);
  let preLst = null;
  let deepestExistingDir = null;

  if (payloadCwd) {
    const absCwd = resolve(payloadCwd);
    let realCwd;
    try {
      const cwdLst = lstatSync(absCwd);
      if (!cwdLst.isDirectory() && !cwdLst.isSymbolicLink()) {
        return { error: new Error("Workspace cwd is not a directory"), inCwd: true };
      }
      realCwd = realOf(absCwd);
      if (!statSync(realCwd).isDirectory()) {
        return { error: new Error("Workspace cwd does not resolve to a directory"), inCwd: true };
      }
    } catch (err) {
      return { error: err?.code === "ENOENT" ? new Error("Workspace cwd does not exist") : err, inCwd: true };
    }
    const lexCheck = resolveLexInsideCwd(absCwd, absTarget);
    if (lexCheck.inside) {
      const { baseStart, segs } = lexCheck;
      if (segs.length === 0) {
        return { error: new Error("Refusing pre-edit check on symlink or non-regular file"), inCwd: true };
      }
      let cur = baseStart;
      deepestExistingDir = baseStart;
      for (let i = 0; i < segs.length; i++) {
        cur = join(cur, segs[i]);
        const isLast = i === segs.length - 1;
        let st;
        try {
          st = lstatSync(cur);
        } catch (err) {
          if (err?.code === "ENOENT") break;
          return { error: err, inCwd: true };
        }
        if (st.isSymbolicLink() || (isLast && !st.isFile()) || (!isLast && !st.isDirectory())) {
          return {
            error: new Error(
              isLast || st.isSymbolicLink()
                ? "Refusing pre-edit check on symlink or non-regular file"
                : "Refusing pre-edit check on non-directory parent path"
            ),
            inCwd: true,
          };
        }
        if (isLast) preLst = st;
        else deepestExistingDir = cur;
      }
      try {
        const realCheck = realOf(preLst ? absTarget : deepestExistingDir);
        const realRel = relative(normRealKey(realCwd), normRealKey(realCheck));
        if (realRel === ".." || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) {
          return { error: new Error("Refusing pre-edit check on target escaping workspace cwd"), inCwd: true };
        }
      } catch {
        return { error: new Error("Could not resolve realpath of pre-edit target"), inCwd: true };
      }
      return { error: null, preLst, cfgStartDir: deepestExistingDir, inCwd: true };
    }
  }

  let cur = absTarget;
  for (let isTarget = true; ; isTarget = false) {
    const par = dirname(cur);
    if (!isTarget && (cur === par || (process.platform === "darwin" && (cur === "/var" || cur === "/tmp" || cur === "/etc")))) break;
    let st = null;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if (err?.code !== "ENOENT") return { error: err, inCwd: false };
    }
    if (st) {
      if (st.isSymbolicLink()) {
        return { error: new Error("Refusing pre-edit check on symlink or non-regular file"), inCwd: false };
      }
      if (isTarget) {
        if (!st.isFile()) return { error: new Error("Refusing pre-edit check on symlink or non-regular file"), inCwd: false };
        preLst = st;
      } else {
        if (!st.isDirectory()) return { error: new Error("Refusing pre-edit check on non-directory parent path"), inCwd: false };
        if (!deepestExistingDir) deepestExistingDir = cur;
      }
    }
    if (!par || par === cur) break;
    cur = par;
  }
  return { error: null, preLst, cfgStartDir: deepestExistingDir || dirname(absTarget), inCwd: false };
}

export function runHookStdin(rawStdin, options = {}) {
  const optGate = options.gate ? String(options.gate).trim().toLowerCase() : null;
  const fmtOpt = options.format ? String(options.format).trim().toLowerCase() : null;
  let payload = null;
  let parseErr = null;
  if (rawStdin && rawStdin.trim()) {
    try {
      payload = JSON.parse(rawStdin);
    } catch (err) {
      parseErr = err;
      payload = null;
    }
  }
  const rawFilePath = payload?.tool_input?.file_path || payload?.tool_input?.path || payload?.file_path;
  let payloadCwd = null;
  if (typeof payload?.cwd === "string" && payload.cwd.trim()) {
    payloadCwd = resolve(payload.cwd.trim());
  } else if (Array.isArray(payload?.workspace_roots)) {
    const roots = payload.workspace_roots.filter((r) => typeof r === "string" && r.trim()).map((r) => resolve(r.trim()));
    if (roots.length > 0) {
      if (typeof rawFilePath === "string" && rawFilePath.trim() && isAbsolute(rawFilePath.trim())) {
        const absRaw = resolve(rawFilePath.trim());
        payloadCwd = roots.find((r) => resolveLexInsideCwd(r, absRaw).inside) || roots[0];
      } else {
        payloadCwd = roots[0];
      }
    }
  }
  const filePath =
    typeof rawFilePath === "string" && rawFilePath.trim().length > 0
      ? payloadCwd
        ? resolve(payloadCwd, rawFilePath)
        : resolve(rawFilePath)
      : null;
  const payloadHookEvt = String(payload?.hook_event_name || payload?.hookEventName || "").trim();
  const autoGate = !optGate || optGate === "both";
  const isPreEdit = optGate === "pre-edit" || (autoGate && /^(?:PreToolUse|preToolUse|beforeFileEdit)$/i.test(payloadHookEvt));
  const isCursorPayload =
    fmtOpt === "cursor" ||
    (!fmtOpt &&
      (payload?.hook_event_name === "postToolUse" ||
        payload?.hook_event_name === "preToolUse" ||
        payload?.hook_event_name === "afterFileEdit" ||
        payload?.hook_event_name === "beforeFileEdit" ||
        Array.isArray(payload?.workspace_roots)));
  const emitHookAnalysisError = (err, label = filePath ? basename(filePath) : "stdin") => {
    const errMsg = `DSAF hook analysis failed on ${label}: ${escCtl(safeErr(err))}`;
    if (isPreEdit) {
      return isCursorPayload
        ? {
            permission: "deny",
            decision: "deny",
            reason: errMsg,
            additional_context: errMsg,
          }
        : {
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: errMsg,
              additionalContext: errMsg,
            },
          };
    }
    if (isCursorPayload) {
      return { additional_context: errMsg };
    }
    return {
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: errMsg,
      },
    };
  };

  let preTargetCheck = null;
  if (isPreEdit) {
    if (parseErr) return emitHookAnalysisError(parseErr, "stdin");
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return emitHookAnalysisError(new Error("Empty or non-object JSON hook payload"), "stdin");
    }
    if (!filePath) {
      return emitHookAnalysisError(new Error("Missing file_path in pre-edit hook payload"), "stdin");
    }
    preTargetCheck = validatePreEditTargetPath(filePath, payloadCwd);
    if (preTargetCheck.error) return emitHookAnalysisError(preTargetCheck.error);
  }

  const inWorkspaceCwd = Boolean(
    payloadCwd &&
      filePath &&
      (preTargetCheck ? preTargetCheck.inCwd : resolveLexInsideCwd(payloadCwd, filePath).inside)
  );
  const effectiveContextDir =
    payloadCwd && filePath && !inWorkspaceCwd
      ? payloadCwd
      : filePath
      ? dirname(filePath)
      : payloadCwd || process.cwd();

  let preloadedDsCss = null;
  if (
    (typeof options.dsCss === "string" && options.dsCss.trim().length > 0) ||
    (Array.isArray(options.dsCss) && options.dsCss.length > 0)
  ) {
    const baseDirs = [];
    if (payloadCwd) baseDirs.push(payloadCwd);
    if (filePath && (!payloadCwd || inWorkspaceCwd)) baseDirs.push(dirname(filePath));
    preloadedDsCss = discoverExternalDsCss(effectiveContextDir, options.dsCss, baseDirs);
  }
  const hasExplicitConfigPath = options.config === undefined && options.configPath !== undefined && options.configPath !== null;
  if (typeof options.ruleSet === "string" && !options.ruleSet.trim()) {
    throw new Error("Option '--rule-set' cannot be empty. Expected a version such as 2026.12.");
  }
  const reqStdinRuleSet = options.ruleSet !== undefined && options.ruleSet !== null ? parseRuleSet(options.ruleSet) : null;
  const nearestExistingDir = (startD) => {
    let cur = startD;
    for (let i = 0; i < 64; i++) {
      if (cur && existsSync(cur)) {
        try {
          if (lstatSync(cur).isDirectory()) return cur;
        } catch {}
      }
      const par = dirname(cur);
      if (!par || par === cur) break;
      cur = par;
    }
    return payloadCwd && existsSync(payloadCwd) ? payloadCwd : ".";
  };
  const cfgLookupDir =
    payloadCwd && filePath && !inWorkspaceCwd
      ? payloadCwd
      : preTargetCheck
      ? preTargetCheck.cfgStartDir
      : filePath
      ? nearestExistingDir(dirname(filePath))
      : payloadCwd || process.cwd();
  let cfg = options.config !== undefined ? options.config : null;
  let waivers = options.waivers !== undefined ? options.waivers : null;
  if (options.config === undefined) {
    if (hasExplicitConfigPath) {
      cfg = loadEffectiveConfig(cfgLookupDir, {
        configPath: typeof options.configPath === "string" && options.configPath.trim() ? resolve(options.configPath) : options.configPath,
        fallbackDir: payloadCwd || null,
      });
    } else if (filePath || payloadCwd) {
      try {
        cfg = loadConfig(cfgLookupDir) || (payloadCwd ? loadConfig(payloadCwd) : null);
      } catch (err) {
        if (isPreEdit) return emitHookAnalysisError(err, "dsaf.config.json");
        throw err;
      }
    }
  }
  if (cfg?.locked?.includes("profile") && options.profile && options.profile !== cfg.profile) {
    throw new Error(`--profile ${options.profile} conflicts with "profile": "${cfg.profile ?? "unset"}", locked by ${cfg.path || "config"}`);
  }
  if (cfg?.locked?.includes("ruleSet") && reqStdinRuleSet) {
    const reqRs = reqStdinRuleSet.join(".");
    const cfgRs = cfg.ruleSet !== undefined && cfg.ruleSet !== null ? parseRuleSet(cfg.ruleSet)?.join(".") : null;
    if (reqRs !== cfgRs) {
      throw new Error(`--rule-set ${reqRs} conflicts with "ruleSet": "${cfgRs ?? "unset"}", locked by ${cfg.path || "config"}`);
    }
  }
  if (cfg?.locked?.includes("maxFileSize") && options.maxFileBytes !== undefined && options.maxFileBytes !== null && options.maxFileBytes !== cfg.maxFileSize) {
    throw new Error(`--max-file-size ${options.maxFileBytes} conflicts with "maxFileSize": ${cfg.maxFileSize ?? "unset"}, locked by ${cfg.path || "config"}`);
  }
  if (parseErr) {
    return isPreEdit ? emitHookAnalysisError(parseErr, "stdin") : {};
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return isPreEdit ? emitHookAnalysisError(new Error("Empty or non-object JSON hook payload"), "stdin") : {};
  }
  if (!filePath) {
    return isPreEdit ? emitHookAnalysisError(new Error("Missing file_path in pre-edit hook payload"), "stdin") : {};
  }
  if (!UI_EXTS.has(extname(filePath).toLowerCase())) return {};
  if (options.waivers === undefined) {
    try {
      waivers =
        payloadCwd && !inWorkspaceCwd
          ? loadWaivers(payloadCwd)
          : loadWaivers(cfgLookupDir) || (payloadCwd ? loadWaivers(payloadCwd) : null);
    } catch (err) {
      return emitHookAnalysisError(err);
    }
  }
  if (cfg && cfg.ignores && cfg.ignores.length > 0) {
    const cfgDir = cfg.path ? dirname(cfg.path) : (payloadCwd || cfgLookupDir);
    const relFromCfg = relative(cfgDir, filePath).replace(/\\/g, "/");
    if (relFromCfg && relFromCfg !== ".." && !relFromCfg.startsWith("../") && !isAbsolute(relFromCfg) && ignoreMatcher(cfg)(relFromCfg)) {
      return {};
    }
  }
  const envNum = (name, dflt) => {
    const raw = String(process.env[name] ?? "").trim();
    const num = Number(raw);
    return raw !== "" && Number.isFinite(num) && num >= 0 ? num : dflt;
  };
  const maxFileBytes = options.maxFileBytes ?? cfg?.maxFileSize ?? envNum("DSAF_MAX_FILE_BYTES", 1_000_000);
  const stdinProfile = options.profile || cfg?.profile || DEFAULT_GATE_PROFILE;
  const stdinRuleSet = reqStdinRuleSet || parseRuleSet(cfg?.ruleSet);
  const stdinHasRuleOverrides = Boolean(cfg?.rules && Object.keys(cfg.rules).length > 0);
  const stdinHasTierTransform =
    stdinHasRuleOverrides || stdinProfile !== "strict" || Boolean(stdinRuleSet) || Boolean(options.reportUnusedIgnores);
  const stdinScanTier = stdinHasTierTransform ? "all" : (options.tier || "floor");

  const applySingleEdit = (baseStr, oldS, newS, replaceAll = false) => {
    if (typeof newS !== "string") return null;
    if (baseStr === null) return null;
    if (typeof oldS === "string" && oldS.length > 0) {
      if (!baseStr.includes(oldS)) return null;
      return replaceAll ? baseStr.split(oldS).join(newS) : baseStr.replace(oldS, () => newS);
    }
    return null;
  };

  let res;
  let proposedContent = null;
  if (isPreEdit) {
    let diskText = null;
    const preLst = preTargetCheck?.preLst || null;
    if (preLst) {
      if (Number.isFinite(maxFileBytes) && maxFileBytes > 0 && preLst.size > maxFileBytes) {
        return emitHookAnalysisError(new Error(`File exceeds maxFileBytes (${maxFileBytes} bytes)`));
      }
      let fd;
      try {
        fd = openSync(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
        const fst = fstatSync(fd);
        if (!fst.isFile()) {
          return emitHookAnalysisError(new Error("Refusing pre-edit check on symlink or non-regular file"));
        }
        if (Number.isFinite(maxFileBytes) && maxFileBytes > 0 && fst.size > maxFileBytes) {
          return emitHookAnalysisError(new Error(`File exceeds maxFileBytes (${maxFileBytes} bytes)`));
        }
        diskText = readFileSync(fd, "utf8");
      } catch (readErr) {
        return emitHookAnalysisError(readErr);
      } finally {
        if (fd !== undefined) {
          try {
            closeSync(fd);
          } catch {}
        }
      }
    }
    const hasOwnProp = (o, k) => Boolean(o) && Object.prototype.hasOwnProperty.call(o, k);
    const ti = payload?.tool_input && typeof payload.tool_input === "object" ? payload.tool_input : {};
    const malformedPreInput =
      (hasOwnProp(ti, "content") && ti.content !== undefined && typeof ti.content !== "string") ||
      (hasOwnProp(ti, "new_string") && ti.new_string !== undefined && typeof ti.new_string !== "string") ||
      (hasOwnProp(ti, "edits") && ti.edits !== undefined && (!Array.isArray(ti.edits) || ti.edits.length === 0)) ||
      (hasOwnProp(payload, "content") && payload.content !== undefined && typeof payload.content !== "string");
    if (typeof ti.content === "string") {
      proposedContent = ti.content;
    } else if (typeof ti.new_string === "string") {
      const edited = applySingleEdit(diskText, ti.old_string, ti.new_string, Boolean(ti.replace_all));
      proposedContent = edited !== null ? edited : ti.new_string;
    } else if (Array.isArray(ti.edits) && ti.edits.length > 0) {
      let cur = diskText;
      let ok = cur !== null;
      for (const ed of ti.edits) {
        if (!ok || !ed || typeof ed !== "object") {
          ok = false;
          break;
        }
        const nxt = applySingleEdit(cur, ed.old_string, ed.new_string ?? ed.new_content ?? ed.content, Boolean(ed.replace_all));
        if (nxt === null) {
          ok = false;
          break;
        }
        cur = nxt;
      }
      if (ok) {
        proposedContent = cur;
      } else {
        const fallbackParts = ti.edits
          .map((ed) => (ed && typeof ed === "object" ? ed.new_string ?? ed.new_content ?? ed.content : undefined))
          .filter((v) => typeof v === "string");
        proposedContent = fallbackParts.length === ti.edits.length && fallbackParts.length > 0 ? fallbackParts.join("\n") : null;
      }
    } else if (typeof payload?.content === "string") {
      proposedContent = payload.content;
    } else if (!malformedPreInput && diskText !== null) {
      proposedContent = diskText;
    }
    if (typeof proposedContent !== "string") {
      return emitHookAnalysisError(new Error("Missing proposed edit content in pre-edit hook payload"));
    }
    if (Number.isFinite(maxFileBytes) && maxFileBytes > 0 && Buffer.byteLength(proposedContent, "utf8") > maxFileBytes) {
      return emitHookAnalysisError(new Error(`Proposed content exceeds maxFileBytes (${maxFileBytes} bytes)`));
    }
    try {
      const dsDirs = [];
      if (payloadCwd) dsDirs.push(payloadCwd);
      if (!payloadCwd || inWorkspaceCwd) dsDirs.push(dirname(filePath));
      const externalCssBlocks =
        preloadedDsCss ??
        (options.dsCss === false
          ? []
          : discoverExternalDsCss(effectiveContextDir, options.dsCss ?? [], payloadCwd ? [payloadCwd] : []));
      const repoContext = discoverRepoHookContext(effectiveContextDir, {
        dsCss: options.dsCss,
        dsCssBaseDirs: dsDirs,
      });
      // Same custom-rule handling as checkFile on the post-edit branch: the config's rules, scoped by the target's path,
      // plus the stylesheet pass, so pre-edit and post-edit report the same custom findings for the same content.
      syncCustomRules(cfg);
      const preOpts = {
        tier: stdinScanTier,
        reportUnusedIgnores: Boolean(options.reportUnusedIgnores),
        rtl: Boolean(options.rtl),
        externalCssBlocks,
        dsCss: options.dsCss,
        dsCssBaseDirs: dsDirs,
        repoContext,
        fileDir: effectiveContextDir,
        config: cfg,
        profile: stdinProfile,
        ruleSet: stdinRuleSet,
      };
      res = withCustomRuleFile(filePath, () =>
        appendCustomStylesheetFindings(scanUiContent(proposedContent, basename(filePath), preOpts), proposedContent, basename(filePath), preOpts)
      );
    } catch (err) {
      return emitHookAnalysisError(err);
    }
  } else {
    let postLst = null;
    try {
      postLst = lstatSync(filePath);
    } catch {
      return {};
    }
    if (postLst.isSymbolicLink() || !postLst.isFile()) return {};
    if (payloadCwd && inWorkspaceCwd) {
      const realCi = process.platform === "win32";
      try {
        const realCwd = (realpathSync.native || realpathSync)(payloadCwd);
        const realTarget = (realpathSync.native || realpathSync)(filePath);
        const realRel = relative(realCi ? realCwd.toLowerCase() : realCwd, realCi ? realTarget.toLowerCase() : realTarget);
        if (realRel === ".." || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) return {};
      } catch {
        return {};
      }
    }
    if (Number.isFinite(maxFileBytes) && maxFileBytes > 0 && postLst.size > maxFileBytes) return {};

    try {
      const postDsDirs = payloadCwd && !inWorkspaceCwd ? [payloadCwd] : payloadCwd ? [payloadCwd, dirname(filePath)] : [dirname(filePath)];
      const postExternalCss =
        preloadedDsCss ??
        (payloadCwd && !inWorkspaceCwd
          ? options.dsCss === false
            ? []
            : discoverExternalDsCss(payloadCwd, options.dsCss ?? [], [payloadCwd])
          : undefined);
      const postRepoCtx =
        payloadCwd && !inWorkspaceCwd
          ? discoverRepoHookContext(payloadCwd, { dsCss: options.dsCss, dsCssBaseDirs: postDsDirs })
          : undefined;
      res = checkFile(filePath, {
        tier: stdinScanTier,
        displayPath: basename(filePath),
        reportUnusedIgnores: Boolean(options.reportUnusedIgnores),
        rtl: Boolean(options.rtl),
        config: cfg,
        stylesheetCustomRules: true,
        profile: stdinProfile,
        ruleSet: stdinRuleSet,
        ...(postExternalCss !== undefined
          ? { externalCssBlocks: postExternalCss, dsCssBaseDirs: postDsDirs }
          : { dsCss: options.dsCss, dsCssBaseDir: payloadCwd || undefined }),
        ...(postRepoCtx !== undefined ? { repoContext: postRepoCtx } : {}),
      });
    } catch (err) {
      if (err?.code === "ENOENT") return {};
      return emitHookAnalysisError(err);
    }
  }
  let gatedActive = res.active;
  try {
    if (stdinProfile !== "strict" || stdinRuleSet) {
      gatedActive = applyGateProfile(gatedActive, stdinProfile, { ruleSet: stdinRuleSet });
    }
    if (cfg) gatedActive = applyConfigRules(gatedActive, cfg);
    if (waivers) {
      gatedActive = applyCentralWaivers(gatedActive, waivers, {
        allowFloorWaivers: Boolean(cfg?.allowFloorWaivers),
        profile: stdinProfile,
        ruleSet: stdinRuleSet,
        config: cfg,
        absPath: () => filePath,
        readText: (abs) => (proposedContent !== null && abs === filePath ? proposedContent : undefined),
      }).active;
    }
  } catch (err) {
    return emitHookAnalysisError(err);
  }
  const optTier = String(options.tier || "floor").toLowerCase();
  const includeUnusedIgnores = Boolean(options.reportUnusedIgnores);
  const blocking = gatedActive.filter((f) => {
    if (includeUnusedIgnores && isUnusedOrUnknownIgnore(f)) return true;
    return optTier === "all" ? f.tier === "floor" || f.tier === "reflex" : optTier === "reflex" ? f.tier === "reflex" : f.tier === "floor";
  });
  if (blocking.length === 0) return {};

  const lines = blocking.slice(0, 10).map((f) => `- [${f.tier.toUpperCase()}] ${f.ruleId} (line ${f.line}): ${f.message}`);
  const more = blocking.length > 10 ? `\n  (+${blocking.length - 10} more)` : "";
  const hasFloor = blocking.some((f) => f.tier === "floor");
  const hasReflex = blocking.some((f) => f.tier === "reflex");
  const advice = hasFloor
    ? "Fix Floor violations before finishing (inline dsaf-ignore cannot waive Floor rules)."
    : hasReflex
    ? "Resolve or document Reflex warnings with concrete dsaf-ignore rationale."
    : "Remove obsolete dsaf-ignore directives to keep waivers honest.";
  const tierLabel =
    hasFloor || hasReflex
      ? optTier === "all"
        ? "Floor/Reflex"
        : optTier === "reflex"
        ? "Reflex"
        : "Floor"
      : "Unused-Ignore";
  const prefixLabel = isPreEdit && hasFloor ? `DSAF pre-edit ${tierLabel} gate` : `DSAF edit-time ${tierLabel} check`;
  const additionalMsg = `${prefixLabel} on ${basename(filePath)}: ${blocking.length} finding(s).\n${lines.join("\n")}${more}\n${advice}`;
  if (isPreEdit) {
    if (isCursorPayload) {
      return hasFloor
        ? {
            permission: "deny",
            decision: "deny",
            reason: additionalMsg,
            additional_context: additionalMsg,
          }
        : { additional_context: additionalMsg };
    }
    return hasFloor
      ? {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: additionalMsg,
            additionalContext: additionalMsg,
          },
        }
      : {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "allow",
            additionalContext: additionalMsg,
          },
        };
  }
  if (isCursorPayload) {
    return { additional_context: additionalMsg };
  }
  return {
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      additionalContext: additionalMsg,
    },
  };
}

// F5: generated hook commands pin the installed version; `trackLatest` keeps the unpinned `npx -y @cyberskill/dsaf` form.
const DSAF_NPX_HOOK_RE = /@cyberskill\/dsaf(?:@[^\s"']+)? hook/;
export function agentHookCommand(agent = "claude", { trackLatest = false } = {}) {
  const spec = trackLatest ? "@cyberskill/dsaf" : `@cyberskill/dsaf@${CI_REPORT_VERSION}`;
  return `npx -y ${spec} hook stdin${agent === "cursor" ? " --format cursor" : ""}`;
}

export function installAgentHook({ agent = "claude", dir = ".", local = false, gate = "post-edit", trackLatest = false } = {}) {
  const cleanGate = String(gate || "post-edit").trim().toLowerCase();
  if (!["post-edit", "pre-edit", "both"].includes(cleanGate)) {
    throw new Error(`Unsupported hook gate '${gate}'. Expected post-edit, pre-edit, or both.`);
  }
  const wantPost = cleanGate === "post-edit" || cleanGate === "both";
  const wantPre = cleanGate === "pre-edit" || cleanGate === "both";
  const projectDir = resolve(dir);
  const scriptPath = fileURLToPath(import.meta.url);
  const cmd =
    agent === "cursor"
      ? local
        ? `node ${JSON.stringify(scriptPath)} stdin --format cursor`
        : agentHookCommand(agent, { trackLatest })
      : local
      ? `node ${JSON.stringify(scriptPath)} stdin`
      : agentHookCommand(agent, { trackLatest });
  const preCmd = `${cmd} --gate pre-edit`;

  let relTarget;
  if (agent === "claude") relTarget = ".claude/settings.json";
  else if (agent === "cursor") relTarget = ".cursor/hooks.json";
  else if (agent === "codex") relTarget = ".codex/hooks.json";
  else throw new Error(`Unsupported agent '${agent}'. Expected claude, cursor, or codex.`);

  const targetFile = join(projectDir, relTarget);
  assertWritableOutputFile(targetFile, relTarget, { rootDir: projectDir });
  mkdirSync(dirname(targetFile), { recursive: true });
  let cfg = {};
  if (existsSync(targetFile)) {
    const tSt = statSync(targetFile);
    if (!tSt.isFile()) {
      throw new Error(`Existing ${relTarget} is not a regular file.`);
    }
    if (tSt.size > 2_000_000) {
      throw new Error(`Existing ${relTarget} exceeds 2 MB safety limit (${tSt.size} bytes).`);
    }
    const rawCfg = readFileSync(targetFile, "utf8").trim();
    if (rawCfg) {
      try {
        cfg = JSON.parse(rawCfg);
      } catch {
        throw new Error(`Existing ${relTarget} is not valid JSON.`);
      }
      if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
        throw new Error(`Existing ${relTarget} must be a JSON object.`);
      }
    }
  }

  if (agent === "cursor") {
    if (typeof cfg.version !== "number") cfg.version = 1;
    if (!cfg.hooks || typeof cfg.hooks !== "object" || Array.isArray(cfg.hooks)) cfg.hooks = {};

    const isDsafCursorCmd = (str) =>
      typeof str === "string" && (str.includes("dsaf-hook.mjs") || DSAF_NPX_HOOK_RE.test(str));
    const isDsafCursorEntry = (entry) => isDsafCursorCmd(entry?.command);

    for (const legacyKey of ["PostToolUse", "PreToolUse"]) {
      if (Array.isArray(cfg.hooks[legacyKey])) {
        const remaining = cfg.hooks[legacyKey].filter(
          (entry) => !(Array.isArray(entry?.hooks) && entry.hooks.every((h) => isDsafCursorCmd(h?.command)))
        );
        if (remaining.length === 0) delete cfg.hooks[legacyKey];
        else cfg.hooks[legacyKey] = remaining;
      }
    }

    const upsertCursorSlot = (slotKey, slotCmd) => {
      if (!Array.isArray(cfg.hooks[slotKey])) cfg.hooks[slotKey] = [];
      const newCursorEntry = {
        type: "command",
        command: slotCmd,
        matcher: "Write",
        timeout: 5,
      };
      const existingIdx = cfg.hooks[slotKey].findIndex(isDsafCursorEntry);
      if (existingIdx >= 0) cfg.hooks[slotKey][existingIdx] = newCursorEntry;
      else cfg.hooks[slotKey].push(newCursorEntry);
    };
    const removeCursorDsafSlot = (slotKey) => {
      if (!Array.isArray(cfg.hooks[slotKey])) return;
      const remaining = cfg.hooks[slotKey].filter((entry) => !isDsafCursorEntry(entry));
      if (remaining.length === 0) delete cfg.hooks[slotKey];
      else cfg.hooks[slotKey] = remaining;
    };

    if (wantPost) upsertCursorSlot("postToolUse", cmd);
    else removeCursorDsafSlot("postToolUse");

    if (wantPre) upsertCursorSlot("preToolUse", preCmd);
    else removeCursorDsafSlot("preToolUse");
  } else {
    if (!cfg.hooks || typeof cfg.hooks !== "object" || Array.isArray(cfg.hooks)) cfg.hooks = {};

    const isDsafCmd = (command) =>
      typeof command === "string" && (command.includes("dsaf-hook.mjs") || DSAF_NPX_HOOK_RE.test(command));
    const isDsafMatcher = (entry) =>
      Array.isArray(entry?.hooks) && entry.hooks.some((h) => isDsafCmd(h?.command));

    const upsertSlot = (slotKey, slotCmd, statusMessage) => {
      if (!Array.isArray(cfg.hooks[slotKey])) cfg.hooks[slotKey] = [];
      const newDsafHook = {
        type: "command",
        command: slotCmd,
        timeout: 5,
        statusMessage,
      };
      const newEntry = {
        matcher: "Edit|Write",
        hooks: [newDsafHook],
      };
      const existingIdx = cfg.hooks[slotKey].findIndex(isDsafMatcher);
      if (existingIdx >= 0) {
        const existingEntry = cfg.hooks[slotKey][existingIdx];
        if (existingEntry.hooks.every((h) => isDsafCmd(h?.command))) {
          cfg.hooks[slotKey][existingIdx] = newEntry;
        } else {
          let replaced = false;
          const nextHooks = [];
          for (const h of existingEntry.hooks) {
            if (isDsafCmd(h?.command)) {
              if (!replaced) {
                nextHooks.push(newDsafHook);
                replaced = true;
              }
            } else {
              nextHooks.push(h);
            }
          }
          cfg.hooks[slotKey][existingIdx] = { ...existingEntry, hooks: nextHooks };
        }
      } else {
        cfg.hooks[slotKey].push(newEntry);
      }
    };
    const removeDsafSlot = (slotKey) => {
      if (!Array.isArray(cfg.hooks[slotKey])) return;
      const nextEntries = [];
      for (const entry of cfg.hooks[slotKey]) {
        if (!Array.isArray(entry?.hooks)) {
          nextEntries.push(entry);
          continue;
        }
        const kept = entry.hooks.filter((h) => !isDsafCmd(h?.command));
        if (kept.length > 0) nextEntries.push({ ...entry, hooks: kept });
      }
      if (nextEntries.length === 0) delete cfg.hooks[slotKey];
      else cfg.hooks[slotKey] = nextEntries;
    };

    if (wantPost) upsertSlot("PostToolUse", cmd, "DSAF edit-time Floor check");
    else removeDsafSlot("PostToolUse");

    if (wantPre) upsertSlot("PreToolUse", preCmd, "DSAF pre-edit Floor blocking gate");
    else removeDsafSlot("PreToolUse");
  }

  writeValidatedOutputFile(targetFile, JSON.stringify(cfg, null, 2) + "\n", { label: relTarget, rootDir: projectDir });
  return {
    agent,
    file: targetFile,
    command: cleanGate === "pre-edit" ? preCmd : cmd,
    ...(cleanGate !== "post-edit" ? { gate: cleanGate, ...(cleanGate === "both" ? { preCommand: preCmd } : {}) } : {}),
  };
}

// The self-test suite lives in dsaf-hook-selftest.mjs and is loaded only for --self-test, so normal hook runs never parse it.
async function runSelfTest() {
  let selfTest;
  try {
    selfTest = await import("./dsaf-hook-selftest.mjs");
  } catch (err) {
    if (err?.code !== "ERR_MODULE_NOT_FOUND" || !String(err.message).includes("dsaf-hook-selftest.mjs")) throw err;
    console.error("ERROR: dsaf hook --self-test needs dsaf-hook-selftest.mjs, and the self-test suites are not part of the published package. Run them from a repository checkout of cyberskill-official/dsaf.");
    return 2;
  }
  return selfTest.runSelfTest({
    HOOK_MODULE_URL: import.meta.url,
    agentHookCommand,
    analyzeTailwindOutline,
    checkFile,
    checkTarget,
    collectUiFiles,
    createFocusSafetyChecker,
    decodeJsTwEscapesWithMap,
    decodeSourceBytes,
    discoverExternalDsCss,
    DSAF_NPX_HOOK_RE,
    evalConstCssLengthExpr,
    expandTopLevelIsWhereBranches,
    extractClassAttributes,
    extractCssRuleBlocks,
    findAtApplyOutlineRemovals,
    formatUnknownValues,
    hasCssSemanticTokensText,
    hasZeroAlphaColor,
    innermostOpenTagAt,
    installAgentHook,
    isInvisibleTwFocusUtility,
    isStaticallyFalsySvelteExpr,
    isTw100vwCore,
    maskTailwindQuotedContentPreservingLines,
    parseFlagArgs,
    projectLessAsScss,
    projectLitHtmlTemplates,
    projectMdxAsAstro,
    runHookStdin,
    scanUiContent,
    splitTailwindVariants,
  });
}

function parseFlagArgs(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      tier: { type: "string", default: "floor" },
      agent: { type: "string", default: "claude" },
      format: { type: "string" },
      gate: { type: "string", default: "post-edit" },
      dir: { type: "string", default: "." },
      sarif: { type: "string" },
      "ds-css": { type: "string", multiple: true, default: [] },
      rtl: { type: "boolean", default: false },
      local: { type: "boolean", default: false },
      "track-latest": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      github: { type: "boolean", default: false },
      "report-unused-ignores": { type: "boolean", default: false },
      "fail-on-unanalysed": { type: "boolean", default: false },
      "fail-on-unused-ignores": { type: "boolean", default: false },
      "fail-on": { type: "string" },
      "sarif-max-results": { type: "string" },
      jobs: { type: "string" },
      changed: { type: "string" },
      "changed-lines": { type: "string" },
      cache: { type: "boolean", default: false },
      "cache-dir": { type: "string" },
      profile: { type: "string" },
      "rule-set": { type: "string" },
      config: { type: "string" },
      "max-file-size": { type: "string" },
      "self-test": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values["max-file-size"] !== undefined && !/^\d+$/.test(String(values["max-file-size"]))) {
    throw new Error("Option '--max-file-size' requires a whole number of bytes (0 disables the limit).");
  }
  for (const flagName of ["changed", "changed-lines", "cache-dir"]) {
    if (values[flagName] !== undefined && (!String(values[flagName]).trim() || String(values[flagName]).startsWith("-"))) {
      throw new Error(`Option '--${flagName}' requires a value that does not start with '-'.`);
    }
  }
  for (const flagName of ["tier", "agent", "format", "gate", "dir", "sarif"]) {
    if (typeof values[flagName] === "boolean") {
      throw new Error(`Option '--${flagName}' requires a string value.`);
    }
  }
  if (values.format !== undefined && !String(values.format).trim()) {
    throw new Error("Option '--format' requires a non-empty value ('claude', 'cursor', 'codex', or 'dense').");
  }
  const cleanFormat = values.format ? String(values.format).trim().toLowerCase() : null;
  if (cleanFormat && !["claude", "cursor", "codex", "dense"].includes(cleanFormat)) {
    throw new Error(`Unsupported --format '${values.format}'. Expected claude, cursor, codex, or dense.`);
  }
  if (values.gate !== undefined && !String(values.gate).trim()) {
    throw new Error("Option '--gate' requires a non-empty value ('post-edit', 'pre-edit', or 'both').");
  }
  const cleanGate = String(values.gate || "post-edit").trim().toLowerCase();
  if (!["post-edit", "pre-edit", "both"].includes(cleanGate)) {
    throw new Error(`Unsupported --gate '${values.gate}'. Expected post-edit, pre-edit, or both.`);
  }
  const trimmedDir = String(values.dir || "").trim();
  if (!trimmedDir) {
    throw new Error("Option '--dir' requires a non-empty directory path.");
  }
  if (trimmedDir.startsWith("--") || trimmedDir === "-h") {
    throw new Error(`Invalid value '${values.dir}' for '--dir' (looks like a CLI flag; provide an explicit path instead).`);
  }
  if (values.sarif !== undefined && !String(values.sarif).trim()) {
    throw new Error("Option '--sarif' requires a non-empty file path.");
  }
  if (values.tier !== undefined && !String(values.tier).trim()) {
    throw new Error("Option '--tier' requires a non-empty value ('floor', 'reflex', or 'all').");
  }
  const tier = String(values.tier || "floor").toLowerCase();
  if (tier !== "floor" && tier !== "reflex" && tier !== "all") {
    throw new Error(`Invalid --tier '${values.tier}'. Expected 'floor', 'reflex', or 'all'.`);
  }
  if (values.agent !== undefined && !String(values.agent).trim()) {
    throw new Error("Option '--agent' requires a non-empty value ('claude', 'cursor', or 'codex').");
  }
  const cleanAgent = String(values.agent || "claude").toLowerCase();
  if (!["claude", "cursor", "codex"].includes(cleanAgent)) {
    throw new Error(`Unsupported agent '${values.agent}'. Expected claude, cursor, or codex.`);
  }
  const dsCss = [];
  for (const val of values["ds-css"] || []) {
    if (typeof val !== "string" || !val.trim()) {
      throw new Error("Option '--ds-css' requires a non-empty file path.");
    }
    const parts = val.split(",").map((s) => s.trim());
    if (parts.some((s) => !s)) {
      throw new Error("Option '--ds-css' contains an empty file path.");
    }
    dsCss.push(...parts);
  }
  if (values["rule-set"] !== undefined && !String(values["rule-set"]).trim()) {
    throw new Error("Option '--rule-set' cannot be empty. Expected a version such as 2026.12.");
  }
  if (values.config !== undefined && !String(values.config).trim()) {
    throw new Error("Config path must be a non-empty string.");
  }
  return {
    positionals,
    flags: {
      tier,
      agent: cleanAgent,
      format: cleanFormat,
      gate: cleanGate,
      dir: values.dir || ".",
      rtl: Boolean(values.rtl),
      local: Boolean(values.local),
      trackLatest: Boolean(values["track-latest"]),
      json: Boolean(values.json),
      github: Boolean(values.github),
      reportUnusedIgnores: Boolean(values["report-unused-ignores"] || values["fail-on-unused-ignores"]),
      failOnUnusedIgnores: Boolean(values["fail-on-unused-ignores"]),
      failOnUnanalysed: Boolean(values["fail-on-unanalysed"]),
      // A5: with --fail-on the gate is decoupled from --tier, which then only filters what is listed.
      failOn: values["fail-on"] === undefined ? undefined : assertFailOn(values["fail-on"]),
      tierExplicit: argv.some((a) => a === "--tier" || a.startsWith("--tier=")),
      gateExplicit: argv.some((a) => a === "--gate" || a.startsWith("--gate=")),
      sarifMaxResults: parseSarifMaxResults(values["sarif-max-results"]),
      jobs: parseJobs(values.jobs),
      changed: values.changed,
      changedLines: values["changed-lines"],
      cacheDir: values["cache-dir"] || (values.cache ? ".dsaf/cache" : null),
      profile: values.profile === undefined ? undefined : assertGateProfile(String(values.profile)),
      configPath: values.config,
      ruleSet: parseRuleSet(values["rule-set"]),
      maxFileSize: values["max-file-size"] !== undefined ? Number(values["max-file-size"]) : undefined,
      sarif: values.sarif || null,
      dsCss,
      selfTest: Boolean(values["self-test"]),
      help: Boolean(values.help),
    },
  };
}

/**
 * Per-file phase of checkTarget for one file: size cap, time budget, scan. Shared by the sequential loop and the
 * `--jobs` workers so both produce the same outcome: `{ r }`, `{ skipped }` or `{ failed }`.
 */
function scanOneTargetFile(f, ctx, state) {
  const fDir = dirname(f.full);
  let repoContext = state.repoCtxByDir.get(fDir);
  if (!repoContext) {
    repoContext = discoverRepoHookContext(fDir, { dsCss: ctx.dsCss, dsCssBaseDirs: ctx.dsBaseDirs });
    state.repoCtxByDir.set(fDir, repoContext);
  }
  let size;
  try {
    size = statSync(f.full).size;
  } catch (err) {
    return { failed: { path: f.rel, reason: `unreadable (${err?.code || "error"})` } };
  }
  if (ctx.maxFileBytes > 0 && size > ctx.maxFileBytes) {
    return { skipped: { path: f.rel, reason: `too-large (${size} bytes > ${ctx.maxFileBytes})` } };
  }
  // C6: opt-in result cache. The key covers everything the scan reads: the file bytes, its display path, and the
  // per-run and per-directory context (tool build, flags, DS CSS, repo signals). Only completed scans are stored.
  let cacheFile = null;
  let readText = ctx.readText;
  if (ctx.cacheDir && size <= 50_000_000) {
    try {
      const bytes = readFileSync(f.full);
      let dirKey = state.cacheKeyByDir?.get(fDir);
      if (!dirKey) {
        const extSem = ctx.dsCss === false ? false : hasExternalSemanticCssFromPaths(fDir, ctx.dsCss ?? [], ctx.dsBaseDirs, state.extSemCache);
        dirKey = sha256Hex(JSON.stringify([ctx.cacheBase, repoContext, extSem]));
        (state.cacheKeyByDir ||= new Map()).set(fDir, dirKey);
      }
      const key = sha256Hex(`${dirKey}\0${f.rel}\0${sha256Hex(bytes)}`);
      cacheFile = join(ctx.cacheDir, key.slice(0, 2), key);
      if (isSymlink(dirname(cacheFile)) || isSymlink(cacheFile)) {
        cacheFile = null; // a linked entry or bucket is never read or written through
      } else if (existsSync(cacheFile)) {
        const cSt = statSync(cacheFile);
        if (cSt.isFile() && cSt.size <= 20_000_000) {
          const cached = JSON.parse(readFileSync(cacheFile, "utf8"));
          if (isCacheEntry(cached)) return { r: cached };
        }
      }
      readText = () => bytes.toString("utf8");
    } catch {
      cacheFile = null; // unreadable source or damaged entry: scan normally, which reports the real error
    }
  }
  try {
    // The watchdog costs a thread per call, so only files big enough to matter get one.
    const r = runWithBudget(
      () =>
        checkFile(f.full, {
          tier: ctx.tier,
          displayPath: f.rel,
          reportUnusedIgnores: ctx.reportUnusedIgnores,
          externalCssBlocks: ctx.externalCssBlocks,
          rtl: ctx.rtl,
          dsCss: ctx.dsCss,
          dsCssBaseDirs: ctx.dsBaseDirs,
          repoContext,
          readText,
          extSemCache: state.extSemCache,
          profile: ctx.profile,
          ruleSet: ctx.ruleSet,
          config: ctx.config,
          ...(ctx.stylesheetCustomRules ? { stylesheetCustomRules: true } : {}),
        }),
      size > 32_768 ? ctx.fileTimeoutMs : 0
    );
    const out = { active: r.active, waived: r.waived, unusedIgnores: r.unusedIgnores, ...(r.unknownValues ? { unknownValues: r.unknownValues } : {}) };
    // B7(b): a result that read another module is not a function of this file's bytes, so it is not cached.
    if (cacheFile && !r.followedImports) {
      let tmp = null;
      try {
        mkdirSync(dirname(cacheFile), { recursive: true });
        tmp = `${cacheFile}.${process.pid}.${threadId}.${randomBytes(8).toString("hex")}.tmp`;
        const cFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW || 0);
        const fd = openSync(tmp, cFlags, 0o600);
        try {
          writeSync(fd, JSON.stringify(out), undefined, "utf8");
        } finally {
          closeSync(fd);
        }
        renameSync(tmp, cacheFile);
      } catch {
        if (tmp) try { rmSync(tmp, { force: true }); } catch {}
        // a cache that cannot be written is only a slower next run
      }
    }
    return { r: out };
  } catch (err) {
    if (err?.code === "DSAF_BINARY") return { skipped: { path: f.rel, reason: "binary-content" } };
    if (err?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") return { skipped: { path: f.rel, reason: `timeout (> ${ctx.fileTimeoutMs} ms)` } };
    if (["EACCES", "EPERM", "ENOENT", "EISDIR"].includes(err?.code)) return { failed: { path: f.rel, reason: `unreadable (${err.code})` } };
    // C1: the scanners' own nesting limit (ci-report.mjs MAX_MARKUP_NEST_DEPTH); the message is the whole reason.
    if (err?.code === "DSAF_TOO_DEEP") return { failed: { path: f.rel, reason: String(err.message) } };
    return { failed: { path: f.rel, reason: `internal-error (${String(err?.message || err).slice(0, 120)})` } };
  }
}

const sha256Hex = (data) => createHash("sha256").update(data).digest("hex");

const isSymlink = (p) => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

/** A cache entry is used only when it has the shape this tool writes; anything else is rescanned. */
function isCacheEntry(e) {
  const isObj = (x) => Boolean(x) && typeof x === "object" && !Array.isArray(x);
  const isFinding = (x) => isObj(x) && [x.file, x.ruleId, x.tier, x.message].every((v) => typeof v === "string") && Number.isFinite(x.line);
  return (
    isObj(e) &&
    Array.isArray(e.active) &&
    e.active.every(isFinding) &&
    Array.isArray(e.waived) &&
    e.waived.every(isFinding) &&
    Array.isArray(e.unusedIgnores) &&
    e.unusedIgnores.every(isObj) &&
    (e.unknownValues === undefined || (isObj(e.unknownValues) && Object.values(e.unknownValues).every(Number.isFinite)))
  );
}

/**
 * The secret that keys cache entry names. Everything else in a cache key is public (tool build, flags, file bytes), so
 * without it anyone could compute the names and ship forged "no findings" entries with the checkout being audited.
 * DSAF_CACHE_KEY (set it from a CI secret to share a cache between jobs), else a per-user file that is created once.
 * Never stored in the cache directory or the target. No secret available: null, and the cache is not used.
 */
function cacheSecret() {
  if (process.env.DSAF_CACHE_KEY) return process.env.DSAF_CACHE_KEY;
  if (!homedir()) return null;
  const file = join(homedir(), ".dsaf", "cache-key");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const got = readFileSync(file, "utf8").trim();
      if (got.length >= 32) return got;
    } catch {}
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, randomBytes(32).toString("hex") + "\n", { mode: 0o600, flag: "wx" });
    } catch {
      // lost a race with another process (read again) or the home directory is not writable (no cache)
    }
  }
  return null;
}

/** A cache directory inside the working directory or the target must not be reached through a symlink: a committed link would send cache writes elsewhere. */
function assertCacheDirNotLinked(cacheDir, roots) {
  const absCache = resolve(cacheDir);
  if (isSymlink(absCache)) throw new Error(`Refusing cache directory reached through a symlink: ${absCache}`);
  let curUp = dirname(absCache);
  while (true) {
    if (process.platform === "darwin" && (curUp === "/var" || curUp === "/tmp" || curUp === "/etc")) break;
    if (isSymlink(curUp)) throw new Error(`Refusing cache directory reached through a symlink: ${curUp}`);
    const parent = dirname(curUp);
    if (parent === curUp) break;
    curUp = parent;
  }
  for (const root of roots) {
    const rel = relative(root, absCache);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
    let cur = root;
    for (const seg of rel.split(sep)) {
      cur = join(cur, seg);
      if (isSymlink(cur)) throw new Error(`Refusing cache directory reached through a symlink: ${cur}`);
    }
  }
}

/** C6: identity of this tool build for cache keys — version plus size and mtime of every script (alpha builds share a version). */
function toolBuildStamp() {
  const dir = dirname(fileURLToPath(import.meta.url));
  const parts = [CI_REPORT_VERSION];
  for (const sub of ["", "rules"]) {
    let names = [];
    try {
      names = readdirSync(join(dir, sub)).sort();
    } catch {}
    for (const n of names) {
      if (!n.endsWith(".mjs")) continue;
      const st = statSync(join(dir, sub, n));
      parts.push(`${sub}/${n}:${st.size}:${st.mtimeMs}`);
    }
  }
  return parts.join("|");
}

/** C6: UI files changed since `ref` (committed, staged or not) plus untracked ones, as absolute paths under `dir`. */
export function gitChangedFiles(dir, ref) {
  const cleanRef = String(ref ?? "").trim();
  if (!cleanRef || cleanRef.startsWith("-") || cleanRef.includes("\0") || /\s/.test(cleanRef)) {
    throw new Error(`Invalid --changed ref '${escCtl(String(ref ?? ""))}'.`);
  }
  const git = (args) => {
    const res = runSafeGit(dir, args, { maxBuffer: 256 * 1024 * 1024 });
    if (res.error || res.status !== 0) {
      throw new Error(`--changed ${cleanRef}: git ${args[0]} failed (${safeErr(res.error || res.stderr || `exit ${res.status}`)})`);
    }
    return String(res.stdout || "").split("\0").filter(Boolean);
  };
  const names = [...git(["diff", "--name-only", "--relative", "-z", cleanRef, "--", "."]), ...git(["ls-files", "--others", "--exclude-standard", "-z", "--", "."])];
  return new Set(names.map((n) => resolve(dir, n)));
}

/** C5 worker entry (worker-pool.mjs): pull file indexes from the shared cursor until the list is exhausted. */
export function checkTargetFilesWorker({ files, ctx, next }) {
  if (ctx.endWorkerForTest) process.exit(0); // self-test only: a thread that ends without an answer
  const cursor = new Int32Array(next);
  const state = { repoCtxByDir: new Map(), extSemCache: new Map() };
  const out = [];
  for (let i = Atomics.add(cursor, 0, 1); i < files.length; i = Atomics.add(cursor, 0, 1)) out.push([i, scanOneTargetFile(files[i], ctx, state)]);
  return out;
}

export function checkTarget(target, options = {}) {
  return startCheckTarget(target, options)();
}

/**
 * checkTarget in two steps: this call discovers the files and, with `options.jobs` > 1, starts the per-file phase
 * in worker threads; the returned function waits for it (or runs it here when jobs is 1) and builds the result.
 * Whatever the job count, outcomes are merged in discovery order, so the result is the sequential one.
 */
export function startCheckTarget(target, options = {}) {
  const tier = options.tier || "floor";
  const reportUnusedIgnores = Boolean(options.reportUnusedIgnores);
  const absTarget = resolve(target);
  const startDir = existsSync(absTarget) && statSync(absTarget).isFile() ? dirname(absTarget) : absTarget;
  const dsBaseDirs = [startDir, ...(options.dsCssBaseDirs || (options.dsCssBaseDir ? [options.dsCssBaseDir] : []))];
  const externalCssBlocks =
    options.dsCss === false ? [] : discoverExternalDsCss(startDir, options.dsCss ?? [], dsBaseDirs);
  const excluded = [];
  const skipped = [];
  const failed = [];
  const generated = [];
  const files = collectUiFiles(target, {
    includeDemos: Boolean(options.includeDemos),
    precollectedFiles: options.precollectedFiles,
    excluded,
    skipped,
    failed,
    generated,
  });
  // D4: `ignores` from dsaf.config.json, matched against paths relative to the config file's directory.
  const cfg = options.config || null;
  syncCustomRules(cfg); // catalogs and gate of this thread see the config's custom rules (workers compile their own)
  if (cfg && cfg.ignores && cfg.ignores.length > 0) {
    const isIgnored = ignoreMatcher(cfg);
    const cfgDir = cfg.path ? dirname(cfg.path) : options.configBaseDir ? resolve(options.configBaseDir) : startDir;
    for (let i = files.length - 1; i >= 0; i--) {
      const relFromCfg = relative(cfgDir, files[i].full).replace(/\\/g, "/");
      if (relFromCfg && relFromCfg !== ".." && !relFromCfg.startsWith("../") && !isAbsolute(relFromCfg) && isIgnored(relFromCfg)) {
        excluded.push(files[i].rel);
        files.splice(i, 1);
      }
    }
  }
  // C1 per-file guards: one oversized, undecodable or pathological file must not stall or kill the whole run.
  const envNum = (name, dflt) => {
    const raw = String(process.env[name] ?? "").trim();
    const num = Number(raw);
    return raw !== "" && Number.isFinite(num) && num >= 0 ? num : dflt;
  };
  if (cfg?.locked?.includes("maxFileSize") && options.maxFileBytes !== undefined && options.maxFileBytes !== null && options.maxFileBytes !== cfg.maxFileSize) {
    throw new Error(`maxFileSize '${options.maxFileBytes}' conflicts with "maxFileSize": ${cfg.maxFileSize ?? "unset"}, locked by ${cfg.path || "config"}`);
  }
  const maxFileBytes = options.maxFileBytes ?? cfg?.maxFileSize ?? envNum("DSAF_MAX_FILE_BYTES", 1_000_000);
  const fileTimeoutMs = options.fileTimeoutMs ?? envNum("DSAF_FILE_TIMEOUT_MS", 10_000);
  // C6 --changed: the per-file phase runs on these files only; discovery and repo context above still saw the whole target.
  if (options.onlyFiles) {
    for (let i = files.length - 1; i >= 0; i--) if (!options.onlyFiles.has(files[i].full)) files.splice(i, 1);
  }
  if (cfg?.locked?.includes("profile") && options.profile !== undefined && options.profile !== null && options.profile !== cfg.profile) {
    throw new Error(`profile '${options.profile}' conflicts with "profile": "${cfg.profile ?? "unset"}", locked by ${cfg.path || cfg.lockedBy || "config"}`);
  }
  const effectiveProfile = options.profile || cfg?.profile || options.defaultProfile || "strict";
  const reqRuleSet = options.ruleSet !== undefined && options.ruleSet !== null ? parseRuleSet(options.ruleSet) : null;
  if (cfg?.locked?.includes("ruleSet") && reqRuleSet) {
    const reqRs = reqRuleSet.join(".");
    const cfgRs = cfg.ruleSet !== undefined && cfg.ruleSet !== null ? parseRuleSet(cfg.ruleSet)?.join(".") : null;
    if (reqRs !== cfgRs) {
      throw new Error(`ruleSet '${reqRs}' conflicts with "ruleSet": "${cfgRs ?? "unset"}", locked by ${cfg.path || "config"}`);
    }
  }
  const effectiveRuleSet = reqRuleSet || parseRuleSet(cfg?.ruleSet);
  const hasRuleOverrides = Boolean((cfg?.rules && Object.keys(cfg.rules).length > 0) || cfg?.customRules?.length > 0);
  const hasTierTransform =
    hasRuleOverrides || effectiveProfile !== "strict" || Boolean(effectiveRuleSet) || reportUnusedIgnores;
  const scanTier = hasTierTransform ? "all" : tier;
  const ctx = {
    tier: scanTier,
    reportUnusedIgnores,
    externalCssBlocks,
    rtl: Boolean(options.rtl),
    dsCss: options.dsCss,
    dsBaseDirs,
    maxFileBytes,
    fileTimeoutMs,
    profile: effectiveProfile,
    ruleSet: effectiveRuleSet,
    config: cfg,
    ...(options.stylesheetCustomRules && cfg?.customRules?.length > 0 ? { stylesheetCustomRules: true } : {}),
  };
  if (options.endWorkerForTest) ctx.endWorkerForTest = true;
  if (options.cacheDir) {
    const cacheDir = resolve(options.cacheDir); // relative to the working directory, like every other path flag
    assertCacheDirNotLinked(cacheDir, [process.cwd(), startDir]);
    const secret = cacheSecret();
    if (secret) ctx.cacheDir = cacheDir;
    ctx.cacheBase = createHmac("sha256", secret || "").update(
      JSON.stringify([toolBuildStamp(), tier, reportUnusedIgnores, ctx.rtl, options.dsCss ?? null, effectiveProfile, effectiveRuleSet, cfg?.hash || null, externalCssBlocks, ...(ctx.stylesheetCustomRules ? ["stylesheet-custom-rules"] : [])])
    ).digest("hex");
  }
  const jobs = workerCount(options.jobs, files.length); // `auto` is sized by the file count (worker-pool.mjs autoJobs)
  // Workers read from disk themselves: the caller's readText cache is a function and stays in this thread.
  const pool =
    jobs > 1
      ? startWorkers({ moduleUrl: import.meta.url, exportName: "checkTargetFilesWorker", jobs, payload: { files, ctx, next: new SharedArrayBuffer(4) } })
      : null;
  return () => finishCheckTarget({ options, tier, startDir, cfg, effectiveProfile, effectiveRuleSet, files, excluded, skipped, failed, generated, ctx, pool, hasTierTransform });
}

function finishCheckTarget({ options, tier, startDir, cfg, effectiveProfile, effectiveRuleSet, files, excluded, skipped, failed, generated = [], ctx, pool, hasTierTransform }) {
  let analysed = 0;
  let allActive = [];
  let allWaived = [];
  const allUnused = [];
  const unknownByRule = {};
  const merge = (outcome) => {
    if (outcome.skipped) return void skipped.push(outcome.skipped);
    if (outcome.failed) return void failed.push(outcome.failed);
    analysed++;
    allActive.push(...outcome.r.active);
    allWaived.push(...outcome.r.waived);
    allUnused.push(...outcome.r.unusedIgnores);
    for (const [rid, n] of Object.entries(outcome.r.unknownValues || {})) unknownByRule[rid] = (unknownByRule[rid] || 0) + n;
  };
  if (pool) {
    const byIndex = new Array(files.length);
    let parts = null;
    try {
      parts = pool.collect();
    } catch (err) {
      // A lost worker thread (heap limit, crash): scan sequentially instead, like the token scan does.
      if (err?.code !== "DSAF_WORKER_LOST") throw err;
    }
    if (parts) {
      for (const part of parts) for (const [i, outcome] of part) byIndex[i] = outcome;
      for (const outcome of byIndex) merge(outcome);
    } else {
      const state = { repoCtxByDir: new Map(), extSemCache: new Map() };
      const seqCtx = { ...ctx, readText: options.readText };
      for (const f of files) merge(scanOneTargetFile(f, seqCtx, state));
    }
  } else {
    const state = { repoCtxByDir: new Map(), extSemCache: new Map() };
    const seqCtx = { ...ctx, readText: options.readText };
    for (const f of files) merge(scanOneTargetFile(f, seqCtx, state));
  }
  // ponytail: library default stays "strict" (every Floor rule plus axe best-practice rules) so programmatic callers are unchanged; every CLI passes its --profile.
  const profile = effectiveProfile || "strict";
  // Reassigned, not splice(...spread): a spread of > ~125k findings overflows the call stack (20k-file repos).
  if (profile !== "strict" || effectiveRuleSet) {
    allActive = applyGateProfile(allActive, profile, { ruleSet: effectiveRuleSet || null });
    allWaived = applyGateProfile(allWaived, profile, { ruleSet: effectiveRuleSet || null });
  }
  if (cfg) {
    allActive = applyConfigRules(allActive, cfg);
    allWaived = applyConfigRules(allWaived, cfg);
    const dropUnusedRule = cfg.rules?.["dsaf/unused-ignore"] === "off";
    const dropMalformedRule = cfg.rules?.["dsaf/waiver-malformed"] === "off";
    if (dropUnusedRule || dropMalformedRule) {
      for (let i = allUnused.length - 1; i >= 0; i--) {
        const rid = allUnused[i]?.ruleId;
        if ((dropUnusedRule && rid === "dsaf/unused-ignore") || (dropMalformedRule && rid === "dsaf/waiver-malformed")) {
          allUnused.splice(i, 1);
        }
      }
    }
  }
  // D5: central .dsaf/waivers.json, applied last so it sees each finding's final tier (Floor needs policy + approvedBy + expires).
  const fullByRel = new Map(files.map((f) => [f.rel, f.full]));
  const central = applyCentralWaivers(allActive, options.waivers || null, {
    allowFloorWaivers: Boolean(cfg?.allowFloorWaivers),
    profile,
    ruleSet: effectiveRuleSet || null,
    config: cfg,
    reportRoot: startDir,
    absPath: (f) => fullByRel.get(f.file) || resolve(startDir, String(f.file || "")),
  });
  allActive = central.active;
  for (const w of central.waived) allWaived.push(w);
  if (hasTierTransform && tier !== "all") {
    allActive = allActive.filter((x) => {
      if (x.ruleId === "dsaf/waiver-malformed") return true;
      if (ctx.reportUnusedIgnores && x.ruleId === "dsaf/unused-ignore") return true;
      return tier === "floor" ? x.tier === "floor" : x.tier === "reflex";
    });
    allWaived = allWaived.filter((x) => (tier === "floor" ? x.tier === "floor" : x.tier === "reflex"));
  }
  const counts = {
    floor: allActive.filter((x) => x.tier === "floor").length,
    reflex: allActive.filter((x) => x.tier === "reflex").length,
    finish: allActive.filter((x) => x.tier === "finish").length,
    waived: allWaived.length,
    unusedIgnores: allUnused.length,
  };
  const blockingCount = tier === "all" ? counts.floor + counts.reflex : tier === "reflex" ? counts.reflex : counts.floor;
  const CAP = 200;
  const coverage = {
    discovered: files.length,
    analysed,
    excludedCount: excluded.length,
    excluded: excluded.sort(cmpPath).slice(0, CAP),
    skippedCount: skipped.length,
    skipped: skipped.sort((a, b) => cmpPath(a.path, b.path)).slice(0, CAP),
    failedCount: failed.length,
    failed: failed.sort((a, b) => cmpPath(a.path, b.path)).slice(0, CAP),
    // DSAF's own reports found in the target (present only when there are some, so other output stays unchanged).
    ...(generated.length > 0 ? { generatedCount: generated.length, generated: generated.sort(cmpPath).slice(0, CAP) } : {}),
  };
  return {
    filesScanned: files.length,
    files: coverage,
    // Fail closed when an in-scope file could not be analysed at all; policy skips are reported, not failed.
    passed: blockingCount === 0 && failed.length === 0,
    counts,
    waivers: { waived: allWaived.length, expired: central.summary.expired, expiringSoon: central.summary.expiringSoon },
    active: allActive,
    waived: allWaived,
    unusedIgnores: allUnused,
    // B7(b): followed attribute values that only exist at runtime (props, state, calls, spreads), per rule left without a verdict.
    unknownValues: {
      count: Object.values(unknownByRule).reduce((a, b) => a + b, 0),
      byRule: Object.fromEntries(Object.entries(unknownByRule).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    },
  };
}

function readBoundedStdin(maxBytes = 20_000_000) {
  const chunks = [];
  const headChunks = [];
  let headBytes = 0;
  let totalBytes = 0;
  let retries = 0;
  const waitArr = new Int32Array(new SharedArrayBuffer(4));
  const buf = Buffer.allocUnsafe(65536);
  const attachHead = (err) => {
    try {
      err.partialHead = Buffer.concat(headChunks).toString("utf8");
    } catch {}
    return err;
  };
  while (true) {
    let bytesRead = 0;
    try {
      bytesRead = readSync(0, buf, 0, buf.length, null);
      retries = 0;
    } catch (err) {
      if (err?.code === "EAGAIN" || err?.code === "EWOULDBLOCK") {
        if (++retries > 200) throw attachHead(Object.assign(new Error("Stdin read timed out (EAGAIN)."), { code: err.code }));
        Atomics.wait(waitArr, 0, 0, 5);
        continue;
      }
      throw attachHead(err);
    }
    if (bytesRead === 0) break;
    if (headBytes < 4096) {
      const take = Math.min(bytesRead, 4096 - headBytes);
      headChunks.push(Buffer.from(buf.subarray(0, take)));
      headBytes += take;
    }
    totalBytes += bytesRead;
    if (totalBytes > maxBytes) {
      throw attachHead(new Error(`Hook stdin payload exceeds ${(maxBytes / 1_000_000).toFixed(0)} MB safety limit.`));
    }
    chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

let changedLinesModule = null;

function main() {
  const argv = process.argv.slice(2);
  let rawGateArg = null;
  let rawFmtArg = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--gate" && i + 1 < argv.length) rawGateArg = String(argv[++i]).trim().toLowerCase();
    else if (a.startsWith("--gate=")) rawGateArg = a.slice(7).trim().toLowerCase();
    else if (a === "--format" && i + 1 < argv.length) rawFmtArg = String(argv[++i]).trim().toLowerCase();
    else if (a.startsWith("--format=")) rawFmtArg = a.slice(9).trim().toLowerCase();
  }
  const emitPreEditCliDeny = (err, rawText = "", forcedFmt = null) => {
    const msg = `DSAF hook analysis failed on stdin: ${escCtl(safeErr(err))}`;
    const fmtCandidate = forcedFmt || rawFmtArg;
    const validFmt = ["claude", "cursor", "codex"].includes(fmtCandidate) ? fmtCandidate : null;
    const isCursor =
      validFmt === "cursor" ||
      (!validFmt &&
        (/"(?:hook_event_name|hookEventName)"\s*:\s*"(?:preToolUse|postToolUse)"/.test(rawText) ||
          /"(?:hook_event_name|hookEventName)"\s*:\s*"(?:beforeFileEdit|afterFileEdit)"/i.test(rawText) ||
          /"workspace_roots"\s*:/i.test(rawText)));
    return isCursor
      ? { permission: "deny", decision: "deny", reason: msg, additional_context: msg }
      : {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: msg,
            additionalContext: msg,
          },
        };
  };
  const VALUE_FLAGS = new Set([
    "--tier",
    "--agent",
    "--format",
    "--gate",
    "--dir",
    "--sarif",
    "--ds-css",
    "--fail-on",
    "--sarif-max-results",
    "--jobs",
    "--changed",
    "--changed-lines",
    "--cache-dir",
    "--profile",
    "--rule-set",
    "--config",
    "--max-file-size",
  ]);
  let firstPos = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      if (i + 1 < argv.length) firstPos = argv[i + 1];
      break;
    }
    if (a.startsWith("-")) {
      if (!a.includes("=") && VALUE_FLAGS.has(a)) i++;
      continue;
    }
    firstPos = a;
    break;
  }
  const isStdinCmd = firstPos === "stdin";
  const hasCliFlag = (name) => argv.some((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  const tryEmitPreEditArgError = (err, forceStdin = false) => {
    if (!forceStdin && !isStdinCmd) return false;
    const validFmt = ["claude", "cursor", "codex"].includes(rawFmtArg) ? rawFmtArg : null;
    if (rawGateArg === "pre-edit") {
      let rawPeek = "";
      if (!validFmt && !process.stdin.isTTY) {
        try {
          rawPeek = readBoundedStdin();
        } catch (readErr) {
          rawPeek = typeof readErr?.partialHead === "string" ? readErr.partialHead : "";
        }
      }
      process.stdout.write(JSON.stringify(emitPreEditCliDeny(err, rawPeek, validFmt)));
      return exitAfterStdoutFlush(0), true;
    }
    if (rawGateArg !== "post-edit" && !process.stdin.isTTY) {
      let rawPeek = "";
      try {
        rawPeek = readBoundedStdin();
      } catch (readErr) {
        rawPeek = typeof readErr?.partialHead === "string" ? readErr.partialHead : "";
      }
      if (/"(?:hook_event_name|hookEventName)"\s*:\s*"(?:PreToolUse|preToolUse|beforeFileEdit)"/i.test(rawPeek)) {
        process.stdout.write(JSON.stringify(emitPreEditCliDeny(err, rawPeek, validFmt)));
        return exitAfterStdoutFlush(0), true;
      }
    }
    return false;
  };
  let positionals;
  let flags;
  try {
    ({ positionals, flags } = parseFlagArgs(argv));
  } catch (err) {
    if (tryEmitPreEditArgError(err)) return;
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(2);
  }
  if (flags.help || (!flags.selfTest && positionals.length === 0)) {
    console.log(
      [
        `DSAF v${CI_REPORT_VERSION} — Edit-Time Design Hook`,
        "Usage:",
        "  dsaf hook check <file-or-dir> [--tier floor|reflex|all] [--ds-css <path>] [--rtl] [--sarif <file>] [--github] [--format dense] [--report-unused-ignores] [--fail-on-unused-ignores] [--profile wcag22-aa|wcag21-aa|design-system|strict] [--rule-set <version>] [--config <dsaf.config.json>] [--fail-on-unanalysed] [--fail-on floor|reflex|finish|none] [--sarif-max-results <n>] [--jobs <n|auto>] [--changed <git-ref>] [--changed-lines <git-ref>] [--cache] [--cache-dir <dir>] [--max-file-size <bytes>] [--json] [--help]",
        "  dsaf hook stdin [--tier floor|reflex|all] [--ds-css <path>] [--rtl] [--gate post-edit|pre-edit|both] [--format claude|cursor|codex] [--profile wcag22-aa|wcag21-aa|design-system|strict] [--rule-set <version>] [--config <dsaf.config.json>] [--report-unused-ignores] [--max-file-size <bytes>] [--help]",
        "  dsaf hook install [--agent claude|cursor|codex] [--gate post-edit|pre-edit|both] [--dir <project>] [--local] [--track-latest] [--help]",
        "  dsaf hook --self-test",
        `${EXIT_CODES_HELP} (hook check; without --fail-on the gate is the --tier selection, default floor; with it --tier only filters the listing)`,
      ].join("\n")
    );
    return exitAfterStdoutFlush(0);
  }
  if (flags.selfTest) {
    // A failing assertion is rethrown outside the promise chain so it surfaces as an uncaught exception, as before.
    runSelfTest().then((code) => process.exit(code), (err) => process.nextTick(() => { throw err; }));
    return;
  }

  const [sub, ...rest] = positionals;
  if (sub === "stdin") {
    const badStdinFlags = [
      "agent",
      "dir",
      "local",
      "track-latest",
      "sarif",
      "json",
      "github",
      "fail-on-unanalysed",
      "fail-on-unused-ignores",
      "fail-on",
      "sarif-max-results",
      "jobs",
      "changed",
      "changed-lines",
      "cache",
      "cache-dir",
    ].filter(hasCliFlag);
    if (badStdinFlags.length > 0) {
      const msg = `Unsupported option(s) for 'stdin': ${badStdinFlags.map((f) => `--${f}`).join(", ")}.`;
      if (tryEmitPreEditArgError(new Error(msg), true)) return;
      console.error(`ERROR: ${msg}`);
      process.exit(2);
    }
    if (flags.format && !["claude", "cursor", "codex"].includes(flags.format)) {
      const msg = `Unsupported --format '${flags.format}' for 'stdin'. Expected claude, cursor, or codex.`;
      if (tryEmitPreEditArgError(new Error(msg), true)) return;
      console.error(`ERROR: ${msg}`);
      process.exit(2);
    }
    if (rest.length > 0) {
      const msg = `Unexpected extra argument '${rest[0]}' for 'stdin'.`;
      if (tryEmitPreEditArgError(new Error(msg), true)) return;
      console.error(`ERROR: ${msg}`);
      process.exit(2);
    }
    let raw = "";
    let isPreEditCli = flags.gate === "pre-edit";
    try {
      raw = readBoundedStdin();
      if (
        (!flags.gateExplicit || flags.gate === "both") &&
        /"(?:hook_event_name|hookEventName)"\s*:\s*"(?:PreToolUse|preToolUse|beforeFileEdit)"/i.test(raw)
      ) {
        isPreEditCli = true;
      }
      const out = runHookStdin(raw, {
        tier: flags.tier,
        reportUnusedIgnores: flags.reportUnusedIgnores,
        dsCss: flags.dsCss,
        rtl: flags.rtl,
        gate: flags.gateExplicit ? flags.gate : undefined,
        format: flags.format,
        profile: flags.profile,
        ruleSet: flags.ruleSet,
        configPath: flags.configPath,
        ...(flags.maxFileSize !== undefined ? { maxFileBytes: flags.maxFileSize } : {}),
      });
      process.stdout.write(JSON.stringify(out));
      return exitAfterStdoutFlush(0);
    } catch (err) {
      if (
        !isPreEditCli &&
        (!flags.gateExplicit || flags.gate === "both") &&
        typeof err?.partialHead === "string" &&
        /"(?:hook_event_name|hookEventName)"\s*:\s*"(?:PreToolUse|preToolUse|beforeFileEdit)"/i.test(err.partialHead)
      ) {
        isPreEditCli = true;
      }
      if (isPreEditCli) {
        process.stdout.write(JSON.stringify(emitPreEditCliDeny(err, raw || err?.partialHead || "")));
        return exitAfterStdoutFlush(0);
      }
      console.error(`ERROR: ${safeErr(err)}`);
      process.exit(errorExitCode(err));
    }
  }

  if (sub === "install") {
    const badInstallFlags = [
      "tier",
      "ds-css",
      "rtl",
      "sarif",
      "json",
      "github",
      "report-unused-ignores",
      "fail-on-unanalysed",
      "fail-on-unused-ignores",
      "fail-on",
      "sarif-max-results",
      "jobs",
      "changed",
      "changed-lines",
      "cache",
      "cache-dir",
      "profile",
      "rule-set",
      "config",
      "max-file-size",
    ].filter(hasCliFlag);
    if (badInstallFlags.length > 0) {
      console.error(`ERROR: Unsupported option(s) for 'install': ${badInstallFlags.map((f) => `--${f}`).join(", ")}.`);
      process.exit(2);
    }
    if (flags.format && !["claude", "cursor", "codex"].includes(flags.format)) {
      console.error(`ERROR: Unsupported --format '${flags.format}' for 'install'.`);
      process.exit(2);
    }
    if (rest.length > 0) {
      console.error(`ERROR: Unexpected extra argument '${rest[0]}' for 'install'.`);
      process.exit(2);
    }
    try {
      const res = installAgentHook({ agent: flags.agent, dir: flags.dir, local: flags.local, gate: flags.gate, trackLatest: flags.trackLatest });
      console.log(`DSAF_HOOK_INSTALLED: agent=${res.agent} gate=${res.gate || flags.gate} file=${res.file} command=${res.command}`);
      return exitAfterStdoutFlush(0);
    } catch (err) {
      console.error(`ERROR: ${safeErr(err)}`);
      process.exit(errorExitCode(err));
    }
  }

  // --changed-lines: changed-lines.mjs is loaded only when the flag is given, then main() runs again from the top
  // (nothing has been printed or scanned yet), so a plain `hook check` never loads it.
  if (flags.changedLines !== undefined && !changedLinesModule) {
    import("./changed-lines.mjs").then(
      (mod) => {
        changedLinesModule = mod;
        main();
      },
      (err) => {
        console.error(`ERROR: ${safeErr(err)}`);
        process.exit(3);
      }
    );
    return;
  }
  const selectedOutputs = [];
  if (flags.format !== null) selectedOutputs.push(`--format=${flags.format}`);
  if (flags.json) selectedOutputs.push("--json");
  if (flags.github) selectedOutputs.push("--github");
  if (selectedOutputs.length > 1) {
    console.error(`ERROR: conflicting output format flags (${selectedOutputs.join(", ")}). Choose only one stdout format.`);
    process.exit(2);
  }
  if (flags.format && flags.format !== "dense") {
    console.error(`ERROR: Unsupported --format '${flags.format}' for 'check'. Expected dense.`);
    process.exit(2);
  }

  let target;
  if (sub === "check") {
    if (rest.length === 0 || !String(rest[0] || "").trim()) {
      console.error("ERROR: Non-empty <file-or-dir> target is required for 'dsaf hook check'.");
      process.exit(2);
    }
    if (rest.length > 1) {
      console.error(`ERROR: Unexpected extra positional argument '${rest[1]}'. Pass a single <file-or-dir>.`);
      process.exit(2);
    }
    target = rest[0];
  } else {
    if (!String(sub || "").trim()) {
      console.error("ERROR: Non-empty <file-or-dir> target is required.");
      process.exit(2);
    }
    if (rest.length > 0) {
      console.error(`ERROR: Unexpected extra positional argument '${rest[0]}'. Pass a single <file-or-dir>.`);
      process.exit(2);
    }
    target = sub;
  }

  const absTarget = resolve(target);
  if (!existsSync(absTarget)) {
    console.error(`ERROR: Target not found: ${absTarget}`);
    process.exit(2);
  }
  if (flags.sarif) {
    try {
      const targetRoot = statSync(absTarget).isFile() ? dirname(absTarget) : absTarget;
      assertWritableOutputFile(flags.sarif, "--sarif", { rootDir: targetRoot });
    } catch (err) {
      console.error(`ERROR: ${safeErr(err)}`);
      process.exit(2);
    }
  }
  let checkRes;
  let cfg = null;
  let loadedWaivers = null;
  let changedLineMap = null;
  // --fail-on reflex|finish has to see every tier; --tier then says which findings are listed (default: the gated ones).
  const gateNeedsAll = flags.failOn === "reflex" || flags.failOn === "finish";
  const listTier = flags.failOn === undefined || flags.tierExplicit ? flags.tier : gateNeedsAll ? "all" : "floor";
  const analysisTier =
    flags.failOn === undefined && !flags.reportUnusedIgnores
      ? flags.tier
      : gateNeedsAll || flags.reportUnusedIgnores || listTier !== "floor"
      ? "all"
      : "floor";
  try {
    cfg = loadEffectiveConfig(absTarget, { configPath: flags.configPath });
    if (cfg?.locked.includes("profile") && flags.profile && flags.profile !== cfg.profile) {
      throw new Error(`--profile ${flags.profile} conflicts with "profile": "${cfg.profile ?? "unset"}", locked by ${cfg.path}`);
    }
    if (cfg?.locked.includes("ruleSet") && flags.ruleSet) {
      const reqRs = flags.ruleSet.join(".");
      const cfgRs = cfg.ruleSet !== undefined && cfg.ruleSet !== null ? parseRuleSet(cfg.ruleSet)?.join(".") : null;
      if (reqRs !== cfgRs) {
        throw new Error(`--rule-set ${reqRs} conflicts with "ruleSet": "${cfgRs ?? "unset"}", locked by ${cfg.path}`);
      }
    }
    if (cfg?.locked.includes("maxFileSize") && flags.maxFileSize !== undefined && flags.maxFileSize !== cfg.maxFileSize) {
      throw new Error(`--max-file-size ${flags.maxFileSize} conflicts with "maxFileSize": ${cfg.maxFileSize ?? "unset"}, locked by ${cfg.path}`);
    }
    if (cfg?.locked.includes("failOnUnanalysed") && flags.failOnUnanalysed && !cfg.failOnUnanalysed) {
      throw new Error(`--fail-on-unanalysed conflicts with "failOnUnanalysed": false, locked by ${cfg.path}`);
    }
    const explicitProfile = flags.profile;
    flags.profile = explicitProfile || cfg?.profile || DEFAULT_GATE_PROFILE;
    flags.ruleSet = flags.ruleSet || parseRuleSet(cfg?.ruleSet);
    flags.failOnUnanalysed = flags.failOnUnanalysed || Boolean(cfg?.failOnUnanalysed);
    loadedWaivers = loadWaivers(absTarget);
    // --changed-lines: computed before the scan, so a bad ref or a non-git target exits 2 without scanning.
    if (flags.changedLines !== undefined) {
      changedLineMap = changedLinesModule.gitChangedLines(statSync(absTarget).isFile() ? dirname(absTarget) : absTarget, flags.changedLines);
    }
    checkRes = checkTarget(target, {
      config: cfg,
      stylesheetCustomRules: true,
      waivers: loadedWaivers,
      tier: analysisTier,
      reportUnusedIgnores: flags.reportUnusedIgnores,
      dsCss: flags.dsCss,
      rtl: flags.rtl,
      profile: explicitProfile,
      defaultProfile: DEFAULT_GATE_PROFILE,
      ruleSet: flags.ruleSet,
      jobs: flags.jobs,
      cacheDir: flags.cacheDir,
      ...(flags.changed !== undefined ? { onlyFiles: gitChangedFiles(statSync(absTarget).isFile() ? dirname(absTarget) : absTarget, flags.changed) } : {}),
      ...(flags.maxFileSize !== undefined ? { maxFileBytes: flags.maxFileSize } : {}),
    });
  } catch (err) {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(errorExitCode(err));
  }
  const { filesScanned, files: coverage, counts, waived: allWaived, unusedIgnores: allUnused } = checkRes;
  // --changed-lines: mark every finding; pre-existing ones stay listed but are left out of the gate counts.
  let gateCounts = counts;
  let changedLinesSummary = null;
  if (changedLineMap) {
    const baseDir = statSync(absTarget).isFile() ? dirname(absTarget) : absTarget;
    changedLinesModule.classifyFindingsByChangedLines(checkRes.active, changedLineMap, baseDir);
    const pre = changedLinesModule.preExistingTierCounts(checkRes.active);
    gateCounts = { ...counts, floor: counts.floor - pre.floor, reflex: counts.reflex - pre.reflex, finish: counts.finish - pre.finish };
    changedLinesSummary = changedLinesModule.summarizeChangedLines(checkRes.active, changedLineMap);
    changedLinesModule.classifyFindingsByChangedLines(allUnused, changedLineMap, baseDir);
  }
  const allActive =
    listTier === analysisTier
      ? checkRes.active
      : checkRes.active.filter(
          (f) => f.tier === listTier || ((flags.reportUnusedIgnores || gateNeedsAll) && isUnusedOrUnknownIgnore(f))
        );
  const countsReflectAllTiers = gateNeedsAll || (flags.failOn === "floor" && listTier === "reflex");
  const displayWaived =
    listTier === analysisTier || countsReflectAllTiers
      ? allWaived
      : allWaived.filter((f) => f.tier === listTier);
  const displayWaivers =
    listTier === analysisTier || countsReflectAllTiers
      ? checkRes.waivers
      : { ...checkRes.waivers, waived: displayWaived.length };
  const displayCounts =
    listTier === analysisTier || countsReflectAllTiers
      ? counts
      : {
          ...counts,
          floor: allActive.filter((x) => x.tier === "floor").length,
          reflex: allActive.filter((x) => x.tier === "reflex").length,
          finish: allActive.filter((x) => x.tier === "finish").length,
          waived: displayWaived.length,
        };
  // Exit contract: 0 pass, 1 gate findings (or unanalysed/unused-ignores gate failures), 3 analysis incomplete.
  const unanalysed = coverage.analysed === 0 || coverage.skippedCount > 0;
  const coverageStatus = coverage.failedCount > 0 ? "incomplete" : coverage.analysed === 0 ? "no_files" : coverage.skippedCount > 0 ? "partial" : "complete";
  const blocking = flags.failOn !== undefined ? failOnBlockingCount(flags.failOn, gateCounts) : flags.tier === "all" ? gateCounts.floor + gateCounts.reflex : flags.tier === "reflex" ? gateCounts.reflex : gateCounts.floor;
  const gatingUnused = changedLineMap ? allUnused.filter((f) => f.scope !== "pre-existing") : allUnused;
  const gateFailed = blocking > 0 || (flags.failOnUnanalysed && unanalysed) || (flags.failOnUnusedIgnores && gatingUnused.length > 0);
  const passed = !gateFailed && coverage.failedCount === 0;
  const exitCode = gateFailed ? 1 : coverage.failedCount > 0 ? 3 : 0;

  const isFileTarget = existsSync(absTarget) && statSync(absTarget).isFile();
  const repoRoot = isFileTarget ? dirname(absTarget) : absTarget;
  const isCentralWaiverPath = (p) => {
    const n = String(p || "").replace(/\\/g, "/");
    return n === ".dsaf/waivers.json" || n.endsWith("/.dsaf/waivers.json");
  };
  const outputFindings = allActive.map((f) => {
    if (isCentralWaiverPath(f.file)) {
      return { ...f, file: resolve(loadedWaivers?.dir || repoRoot, ".dsaf/waivers.json") };
    }
    return isFileTarget ? { ...f, file: absTarget } : f;
  });

  if (flags.sarif) {
    writeValidatedOutputFile(
      flags.sarif,
      JSON.stringify(formatSarif(outputFindings, { toolVersion: CI_REPORT_VERSION, repoRoot, maxResults: flags.sarifMaxResults }), null, 2) + "\n",
      { label: "--sarif", rootDir: repoRoot }
    );
  }

  if (checkRes.unknownValues.count > 0) {
    console.error(`DSAF_HOOK_UNKNOWN: ${escCtl(formatUnknownValues(checkRes.unknownValues))}`);
  }
  if (flags.github) {
    const ann = formatGithubAnnotations(outputFindings, { repoRoot });
    if (ann) console.log(ann);
  } else if (flags.format === "dense") {
    const densePayload = {
      schema: "dsaf-hook/1",
      target: portableTargetPath(absTarget),
      tier: listTier,
      passed,
      counts: displayCounts,
      active: allActive,
      waived: displayWaived,
      unusedIgnores: allUnused,
      ...(changedLinesSummary ? { changedLines: changedLinesSummary } : {}),
    };
    process.stdout.write(formatDenseOutput(densePayload, { repoRoot }));
    if (coverageStatus !== "complete") console.error(`DSAF_HOOK_COVERAGE: status=${coverageStatus} analysed=${coverage.analysed} skipped=${coverage.skippedCount} failed=${coverage.failedCount}`);
  } else if (flags.json) {
    console.log(JSON.stringify({ schema: "dsaf-hook/1", target: portableTargetPath(absTarget), tier: listTier, ...(flags.changed !== undefined ? { changed: { ref: flags.changed, files: filesScanned } } : {}), ...(flags.failOn !== undefined ? { failOn: flags.failOn } : {}), passed, profile: flags.profile, ...(cfg ? { config: { path: cfg.path, hash: cfg.hash } } : {}), coverageStatus, files: coverage, counts: displayCounts, waivers: displayWaivers, unknownValues: checkRes.unknownValues, active: allActive, findings: allActive, waived: displayWaived, unusedIgnores: allUnused, ...(changedLinesSummary ? { changedLines: changedLinesSummary } : {}) }, null, 2));
  } else {
    console.log(`DSAF_HOOK_CHECK: files=${filesScanned} floor=${displayCounts.floor} reflex=${displayCounts.reflex} waived=${displayCounts.waived} unusedIgnores=${displayCounts.unusedIgnores}`);
    console.log(`DSAF_HOOK_WAIVERS: waived=${displayWaivers.waived} expired=${displayWaivers.expired} expiringWithin30Days=${displayWaivers.expiringSoon}`);
    if (changedLinesSummary) {
      const cl = changedLinesSummary;
      console.log(`DSAF_HOOK_CHANGED_LINES: base=${escCtl(cl.baseRef)} files=${cl.changedFiles} changed=${cl.changedCount} project=${cl.projectCount} preExisting=${cl.preExistingCount} (pre-existing findings are listed but do not gate)`);
    }
    // --changed-lines: gating findings first (stable sort), pre-existing ones after them.
    const textList = changedLinesSummary ? [...allActive].sort((a, b) => (a.scope === "pre-existing") - (b.scope === "pre-existing")) : allActive;
    for (const f of textList.slice(0, 30)) {
      console.log(`  [${escCtl(f.tier).toUpperCase()}] ${escCtl(f.file)}:${escCtl(f.line)} ${escCtl(f.ruleId)} — ${escCtl(f.message)}${f.scope === "pre-existing" ? " (pre-existing)" : ""}`);
    }
    if (coverage.excludedCount > 0) console.log(`DSAF_HOOK_EXCLUDED: ${coverage.excludedCount} path(s) left out by the default ignore patterns (tests, fixtures, vendor, build output) or config "ignores"; list in --json files.excluded`);
    if (coverage.generatedCount > 0) console.log(`DSAF_HOOK_GENERATED: ${coverage.generatedCount} DSAF report file(s) left out (generator marker plus DSAF output layout; counted as not analysed); list in --json files.generated`);
    if (allActive.length > 30) console.log(`  … ${allActive.length - 30} more (use --json, --sarif or --format dense for the full list)`);
    if (coverageStatus !== "complete") {
      console.log(`DSAF_HOOK_COVERAGE: status=${coverageStatus} analysed=${coverage.analysed} skipped=${coverage.skippedCount} failed=${coverage.failedCount}`);
      for (const x of [...coverage.failed, ...coverage.skipped].slice(0, 10)) console.log(`  [NOT ANALYSED] ${escCtl(x.path)} — ${escCtl(x.reason)}`);
    }
    console.log(passed ? "DSAF_HOOK_PASSED" : "DSAF_HOOK_FAILED");
  }

  return exitAfterStdoutFlush(exitCode);
}

if (isDirectCliEntry(import.meta.url)) main();
