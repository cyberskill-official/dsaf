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
import { assertWritableOutputFile, errorExitCode, escMdProseCell, escMdProseInline, formatMdCodeSpan, isDirectCliEntry, runSafeGit, skipJsRegexInExpr, writeValidatedOutputFile } from "./ci-report.mjs";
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
  /^(?:string|number|boolean|void|null|undefined|never|any|unknown|object|symbol|bigint|React\.[A-Za-z0-9_.<>[\]]+|Record<[^>]+>|Array<[^>]+>|Partial<[^>]+>)(?:\s*\|\s*(?:string|number|boolean|null|undefined))*\s*;?$/;

const TEST_OR_SPEC_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const NON_UI_DOC_OR_META_RE = /\.(?:md|mdx|txt|yml|yaml|lock|toml|ini|cfg|conf|sh|bash|zsh|ps1|py|rb|go|rs|java|kt|c|cpp|h|hpp|d\.ts|map)$/i;
const NON_TOKEN_JSON_RE = /\.json$/i;
const CONFIG_FILE_RE = /(?:^|\/)(?:package(?:-lock)?|tsconfig(?:\.[^/]*)?|jsconfig|eslint\.config|prettier\.config|vitest\.config|jest\.config|playwright\.config|vite\.config|webpack\.config|rollup\.config|babel\.config|postcss\.config)\.[^/]+$/i;

/* ---------- Path & Unified Diff Parsing Helpers ---------- */

function normalizePosixPath(rawPath) {
  return String(rawPath || "")
    .replace(/\\/g, "/")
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

function stripDiffPrefix(rawPath, expectedPrefix = null) {
  const clean = normalizePosixPath(rawPath);
  if (!clean || clean === "/dev/null") return clean;
  if (expectedPrefix && clean.startsWith(`${expectedPrefix}/`)) {
    return clean.slice(expectedPrefix.length + 1);
  }
  if (/^[ab]\//.test(clean)) {
    return clean.slice(2);
  }
  return clean;
}

function parseDiffGitLine(line) {
  const rest = line.slice("diff --git ".length).trim();
  if (!rest) return { oldPath: "", newPath: "" };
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
      return {
        oldPath: stripDiffPrefix(tokens[0], "a"),
        newPath: stripDiffPrefix(tokens[1], "b"),
      };
    }
  }
  const midMatch = /^(a|i|c|o)\/(.+?)\s+(b|w)\/\2$/.exec(rest);
  if (midMatch) {
    const p = normalizePosixPath(midMatch[2]);
    return { oldPath: p, newPath: p };
  }
  const twoDiffMatch = /^(?:a|i|c|o)\/(.+?)\s+(?:b|w)\/(.+)$/.exec(rest);
  if (twoDiffMatch) {
    return {
      oldPath: normalizePosixPath(twoDiffMatch[1]),
      newPath: normalizePosixPath(twoDiffMatch[2]),
    };
  }
  const sp = rest.split(/\s+/);
  if (sp.length >= 2) {
    return {
      oldPath: stripDiffPrefix(sp[0]),
      newPath: stripDiffPrefix(sp[sp.length - 1]),
    };
  }
  return { oldPath: stripDiffPrefix(rest), newPath: stripDiffPrefix(rest) };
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
  const text = String(diffText || "");
  if (!text.trim()) return [];
  const lines = text.split(/\r?\n/);
  const files = [];
  let currentFile = null;
  let currentHunk = null;
  let currentHasHeaders = false;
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
      files.push(currentFile);
    }
    return currentFile;
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (line.startsWith("diff --git ")) {
      const { oldPath, newPath } = parseDiffGitLine(line);
      currentFile = {
        path: newPath || oldPath,
        oldPath: oldPath || newPath,
        status: "modified",
        isBinary: false,
        hunks: [],
      };
      currentHasHeaders = false;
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
          oldPath: rawOld === "/dev/null" ? "" : stripDiffPrefix(rawOld, "a"),
          status: rawOld === "/dev/null" ? "added" : "modified",
          isBinary: false,
          hunks: [],
        };
        currentHasHeaders = false;
        currentHasHeaders = false;
      files.push(currentFile);
      } else if (currentFile) {
        if (rawOld === "/dev/null") {
          currentFile.status = "added";
        } else {
          currentFile.oldPath = stripDiffPrefix(rawOld, "a");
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
        const cleanNew = stripDiffPrefix(rawNew, "b");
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
  const ref = String(baseRef || "HEAD").trim();
  if (!ref || ref.startsWith("-") || ref.includes("\0") || /\s/.test(ref)) {
    throw new Error(`Invalid git base ref: ${JSON.stringify(baseRef)}`);
  }
  const res = runSafeGit(rootAbs, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--unified=3", ref, "--"], {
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
  const raw = normalizePosixPath(String(pat || ""));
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
    isJsLikeFile,
    isStyleSurface,
  };
}

/* ---------- Comment Stripping & Style/Markup Analysis ---------- */

function stripLineComments(rawLine, state, isCssMode, inStyledCssTpl = false, initialTplStack = null, allowJsx = true) {
  const s = String(rawLine || "");
  let out = "";
  let quote = null;
  let urlDepth = 0;
  const tplStack = Array.isArray(initialTplStack) && initialTplStack.length > 0 ? initialTplStack.map((f) => ({ ...f })) : [];
  let lastSig = "";
  let lastIdent = "";
  let prevIdent = "";
  let lastIdentIsMember = false;
  const pStack = [];
  let failedRegexOnce = false;
  let lastSlash = -2;
  let lastRBracket = -2;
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

    const top = tplStack.length > 0 ? tplStack[tplStack.length - 1] : null;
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
      tplStack.push({ type: "expr", depth: 1, savedQuote: quote });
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
      }
      continue;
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
        top.depth++;
        lastSig = "{";
        resetIdent();
        out += ch;
        continue;
      }
      if (ch === "}") {
        top.depth--;
        if (top.depth === 0) {
          quote = top.savedQuote ?? null;
          tplStack.pop();
        }
        lastSig = "}";
        resetIdent();
        out += ch;
        continue;
      }
    }

    if (ch === "/" && s[i + 1] === "*") {
      state.inBlockComment = true;
      out += "  ";
      i++;
      continue;
    }
    if (ch === "/" && s[i + 1] === "/") {
      out += " ".repeat(s.length - i);
      break;
    }
    if (!inOuterCss && ch === "/") {
      if (lastSlash === -2) lastSlash = s.lastIndexOf("/");
      let reEnd = -1;
      if (i < lastSlash) {
        let skipScan = false;
        if (failedRegexOnce && lastRBracket < i) {
          const ns = s.indexOf("/", i + 1);
          const nb = s.indexOf("[", i + 1);
          if (ns === -1 || (nb !== -1 && nb < ns && s[nb - 1] !== "\\")) skipScan = true;
        }
        if (!skipScan) {
          reEnd = skipJsRegexInExpr(s, i, lastSig, 0, false, allowJsx);
          if (reEnd === -1) {
            failedRegexOnce = true;
            if (lastRBracket === -2) lastRBracket = s.lastIndexOf("]");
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
    if (!isCssMode && ch === "<" && s.slice(i, i + 4) === "<!--") {
      state.inMarkupComment = true;
      state.markupCommentKind = "html";
      out += "    ";
      i += 3;
      continue;
    }
    if (!isCssMode && ch === "{" && s.slice(i, i + 3) === "{/*") {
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

function splitTopLevelByChar(str, sepChar) {
  const parts = [];
  let cur = "";
  const st = { quote: null, tplStack: [] };
  let pDepth = 0;
  let bDepth = 0;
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
    } else if (ch === sepChar && pDepth === 0 && bDepth === 0) {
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
    if (TS_TYPE_VALUE_RE.test(rawVal)) continue;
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
  const st = { quote: null, tplStack: [] };
  let pDepth = 0;
  let bDepth = 0;
  let brDepth = 0;
  let aDepth = 0;
  for (let i = startIdx; i < scanEnd; i++) {
    const consumed = stepJsStringOrTpl(str, i, st);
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
    const endArrow = extractBalancedDelim(str, p, "(", ")");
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

function extractVueArrayStyleObjectSpans(text, arrStart, arrEnd) {
  const spans = [];
  const st = { quote: null, tplStack: [] };
  let pDepth = 0;
  let bDepth = 0;
  for (let i = arrStart + 1; i < arrEnd; i++) {
    const consumed = stepJsStringOrTpl(text, i, st);
    if (consumed !== -1) {
      i = consumed;
      continue;
    }
    const ch = text[i];
    if (ch === "(") pDepth++;
    else if (ch === ")" && pDepth > 0) pDepth--;
    else if (ch === "{") {
      if (pDepth === 0 && bDepth === 0) {
        const closeObj = extractBalancedDelim(text, i, "{", "}");
        const end = closeObj !== -1 && closeObj <= arrEnd ? closeObj : arrEnd;
        spans.push({ start: i + 1, end });
        if (closeObj === -1 || closeObj >= arrEnd) break;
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

function extractInlineStyleObjectSpans(text) {
  const spans = [];
  const re = /(?:\b(style|sx|css)[ \t]*=[ \t]*\{|(?::|v-bind:)style[ \t]*=[ \t]*(["']))/gi;
  let lastEnd = 0;
  for (const m of text.matchAll(re)) {
    if (m.index < lastEnd) continue;
    if (m[1]) {
      const attrOpen = m.index + m[0].length - 1;
      const attrClose = extractBalancedDelim(text, attrOpen, "{", "}");
      const scanEnd = attrClose !== -1 ? attrClose : text.length;
      let p = attrOpen + 1;
      while (p < scanEnd && /\s/.test(text[p])) p++;
      let objBrace = -1;
      if (p < scanEnd && text[p] === "{") {
        objBrace = p;
      } else if (/^(?:sx|css)$/i.test(m[1])) {
        objBrace = matchStyleArrowBraceIdx(text, p, scanEnd);
      }
      if (objBrace !== -1) {
        const closeObj = extractBalancedDelim(text, objBrace, "{", "}");
        if (closeObj === -1 || closeObj > scanEnd) {
          spans.push({ start: objBrace + 1, end: scanEnd });
          if (attrClose === -1) break;
          lastEnd = attrClose + 1;
        } else {
          spans.push({ start: objBrace + 1, end: closeObj });
          lastEnd = (attrClose !== -1 ? attrClose : closeObj) + 1;
        }
      } else if (attrClose !== -1) {
        lastEnd = attrClose + 1;
      }
    } else if (m[2]) {
      const attrQuote = m[2];
      const valStart = m.index + m[0].length;
      const attrCloseQuote = findClosingAttrQuote(text, valStart, attrQuote);
      const scanEnd = attrCloseQuote !== -1 ? attrCloseQuote : text.length;
      let p = valStart;
      while (p < scanEnd && /\s/.test(text[p])) p++;
      if (p < scanEnd && text[p] === "{") {
        const closeObj = extractBalancedDelim(text, p, "{", "}");
        const end = closeObj !== -1 && closeObj <= scanEnd ? closeObj : scanEnd;
        spans.push({ start: p + 1, end });
      } else if (p < scanEnd && text[p] === "[") {
        const closeArr = extractBalancedDelim(text, p, "[", "]");
        const arrEnd = closeArr !== -1 && closeArr <= scanEnd ? closeArr : scanEnd;
        spans.push(...extractVueArrayStyleObjectSpans(text, p, arrEnd));
      }
      if (attrCloseQuote === -1) break;
      lastEnd = attrCloseQuote + 1;
    }
  }
  return spans;
}

function extractStyleCallObjectSpans(text, isVanillaExtract = false, scanAngles = null, extraCallOpenParens = null, nonCodeMask = null) {
  const spans = [];
  const seenOpenParens = new Set();
  const handleCall = (pos) => {
    if (seenOpenParens.has(pos)) return null;
    seenOpenParens.add(pos);
    const { braceIdx, closeCall } = findStyleCallObjectBraceIdx(text, pos);
    if (braceIdx === -1) {
      if (closeCall === -1) return { stop: true };
      return { nextEnd: closeCall + 1 };
    }
    const closeBrace = extractBalancedDelim(text, braceIdx, "{", "}");
    if (closeBrace === -1) {
      spans.push({ start: braceIdx + 1, end: text.length });
      return { stop: true };
    }
    spans.push({ start: braceIdx + 1, end: closeBrace });
    const nextPos = closeCall !== -1 ? Math.max(closeBrace + 1, closeCall + 1) : closeBrace + 1;
    return { nextEnd: nextPos };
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

function stepJsStringOrTpl(str, i, st) {
  const ch = str[i];
  const top = st.tplStack.length > 0 ? st.tplStack[st.tplStack.length - 1] : null;
  if (top && top.type === "tpl") {
    if (ch === "\\" && i + 1 < str.length) return i + 1;
    if (ch === "$" && str[i + 1] === "{") {
      st.tplStack.push({ type: "expr", depth: 1 });
      return i + 1;
    }
    if (ch === "`") st.tplStack.pop();
    return i;
  }
  if (st.quote) {
    if (ch === "\\" && i + 1 < str.length) return i + 1;
    if (ch === st.quote) st.quote = null;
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

function truncateAtUnmatchedCloseBrace(str) {
  const st = { quote: null, tplStack: [] };
  let bDepth = 0;
  for (let i = 0; i < str.length; i++) {
    const consumed = stepJsStringOrTpl(str, i, st);
    if (consumed !== -1) {
      i = consumed;
      continue;
    }
    if (str[i] === "{") {
      bDepth++;
    } else if (str[i] === "}") {
      if (bDepth === 0) return str.slice(0, i);
      bDepth--;
    }
  }
  return str;
}

function stripUnmatchedBraces(rawEntry) {
  let s = rawEntry.trim().replace(/^\{+/, "").trim();
  let open = 0;
  let close = 0;
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === "\\" && i + 1 < s.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "{") open++;
    else if (ch === "}") close++;
  }
  while (close > open && s.endsWith("}")) {
    s = s.slice(0, -1).trim();
    close--;
  }
  return s;
}

function findTopLevelColon(entry) {
  const st = { quote: null, tplStack: [] };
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
  const st = { quote: null, tplStack: [] };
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
        if (inner) out.push(...extractCssDeclsFromJsStyleObjText(inner, depth, isVanillaExtract));
        i = closeB !== -1 ? closeB : stmt.length - 1;
        continue;
      }
    }
  }
  return out;
}

function extractCssDeclsFromJsStyleObjText(
  rawObjLine,
  depth = 0,
  isVanillaExtract = false,
  scanAngles = null,
  extraCallOpenParens = null,
  continuingOpenStyleObj = false,
  extraDirectSpans = null,
  nonCodeMask = null
) {
  if (depth > 8) return [];
  const out = [];
  let text = String(rawObjLine || "").trim();
  if (!text) return out;

  if (depth === 0) {
    const spans = [];
    if (Array.isArray(extraDirectSpans) && extraDirectSpans.length > 0) {
      spans.push(...extraDirectSpans);
    }
    if (text.includes("{")) {
      spans.push(...extractInlineStyleObjectSpans(text));
      spans.push(...extractStyleCallObjectSpans(text, isVanillaExtract, scanAngles, extraCallOpenParens, nonCodeMask));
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
        const beforeFirst = text.slice(0, nonOverlapping[0].start);
        const truncatedPrefix = truncateAtUnmatchedCloseBrace(beforeFirst);
        if (truncatedPrefix.length < beforeFirst.length) {
          const prefix = truncatedPrefix.trim();
          if (prefix) {
            out.push(...extractCssDeclsFromJsStyleObjText(prefix, 1, isVanillaExtract, scanAngles));
          }
        }
      }
      for (const sp of nonOverlapping) {
        const slice = text.slice(sp.start, sp.end).trim();
        if (slice) {
          out.push(...extractCssDeclsFromJsStyleObjText(slice, 1, isVanillaExtract, scanAngles));
        }
      }
      return out;
    }
    if (text.includes("}")) {
      text = truncateAtUnmatchedCloseBrace(text);
    }
    text = text.trim();
  }

  if (!text) return out;
  const entries = splitTopLevelByChar(text, ",");
  for (const rawEntry of entries) {
    const stmts = splitTopLevelByChar(rawEntry, ";");
    for (const rawStmt of stmts) {
      const entry = stripUnmatchedBraces(rawStmt);
      if (!entry || entry.startsWith("...")) continue;
      const colonIdx = findTopLevelColon(entry);
      if (colonIdx <= 0) {
        out.push(...extractReturnStyleObjectDecls(entry, depth + 1, isVanillaExtract));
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
      if (!validKey) {
        out.push(...extractReturnStyleObjectDecls(entry, depth + 1, isVanillaExtract));
        continue;
      }
      if (rawVal.startsWith("{")) {
        const prop = rawKey.startsWith("--") ? rawKey.toLowerCase() : camelToKebab(rawKey);
        const inner = rawVal.endsWith("}") ? rawVal.slice(1, -1).trim() : rawVal.slice(1).trim();
        const innerDecls = inner ? extractCssDeclsFromJsStyleObjText(inner, depth + 1, isVanillaExtract) : [];
        if (innerDecls.length > 0) {
          out.push(...innerDecls);
        } else if (prop && isKnownCssPropertyName(prop) && (INTERACTION_AFFECTING_PROPERTIES.has(prop) || APPEARANCE_ONLY_PROPERTIES.has(prop))) {
          if (!TS_TYPE_VALUE_RE.test(rawVal)) {
            out.push({ prop, value: rawVal });
          }
        }
        continue;
      }
      const prop = rawKey.startsWith("--") ? rawKey.toLowerCase() : camelToKebab(rawKey);
      if (!isKnownCssPropertyName(prop)) continue;
      if (!rawVal || TS_TYPE_VALUE_RE.test(rawVal)) continue;
      out.push({ prop, value: rawVal });
    }
  }
  return out;
}

function extractInlineHtmlStyleDecls(line) {
  const out = [];
  const styleAttrRe = /(?:^|\s)style\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  for (const m of line.matchAll(styleAttrRe)) {
    const cssSlice = m[1] ?? m[2] ?? "";
    for (const d of extractCssDeclsFromCssText(cssSlice, true)) {
      out.push(d);
    }
  }
  const svelteStyleRe = /\bstyle:([A-Za-z0-9_-]+)(?:\|[a-z]+)?(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|(\{)))?/g;
  let lastSvelteEnd = -1;
  for (const m of line.matchAll(svelteStyleRe)) {
    if (m.index < lastSvelteEnd) continue;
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

function extractBalancedDelim(str, openIdx, openCh, closeCh) {
  let depth = 0;
  let quote = null;
  const tplStack = [];
  for (let i = openIdx; i < str.length; i++) {
    const ch = str[i];
    const top = tplStack.length > 0 ? tplStack[tplStack.length - 1] : null;
    if (top && top.type === "tpl") {
      if (ch === "\\" && i + 1 < str.length) {
        i++;
        continue;
      }
      if (ch === "$" && str[i + 1] === "{") {
        tplStack.push({ type: "expr", depth: 1 });
        i++;
        continue;
      }
      if (ch === "`") tplStack.pop();
      continue;
    }
    if (quote) {
      if (ch === "\\" && i + 1 < str.length) {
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
    if (ch === "`") {
      tplStack.push({ type: "tpl" });
      continue;
    }
    if (top && top.type === "expr") {
      if (ch === "{") {
        top.depth++;
        continue;
      }
      if (ch === "}") {
        top.depth--;
        if (top.depth === 0) tplStack.pop();
        continue;
      }
    }
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function extractTailwindClassTokens(line, inClassAttr) {
  const tokens = [];
  const pushTokensFromText = (txt) => {
    for (const tok of txt.split(/\s+/)) if (tok) tokens.push(tok);
  };
  const pushFromStringExpr = (expr) => {
    const stack = [];
    for (let i = 0; i < expr.length; i++) {
      const ch = expr[i];
      const top = stack.length > 0 ? stack[stack.length - 1] : null;
      if (top && top.type === "tpl") {
        if (ch === "\\" && i + 1 < expr.length) {
          i++;
          continue;
        }
        if (ch === "$" && expr[i + 1] === "{") {
          pushTokensFromText(expr.slice(top.segStart, i));
          stack.push({ type: "expr", depth: 1 });
          i++;
          continue;
        }
        if (ch === "`") {
          pushTokensFromText(expr.slice(top.segStart, i));
          stack.pop();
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
        i = j;
        continue;
      }
      if (ch === "`") {
        stack.push({ type: "tpl", segStart: i + 1 });
        continue;
      }
      if (top && top.type === "expr") {
        if (ch === "{") top.depth++;
        else if (ch === "}") {
          top.depth--;
          if (top.depth === 0) {
            stack.pop();
            const newTop = stack.length > 0 ? stack[stack.length - 1] : null;
            if (newTop && newTop.type === "tpl") newTop.segStart = i + 1;
          }
        }
      }
    }
    const tailTop = stack.length > 0 ? stack[stack.length - 1] : null;
    if (tailTop && tailTop.type === "tpl") {
      pushTokensFromText(expr.slice(tailTop.segStart));
    }
  };

  // Match className="..." / class="..." / :class="..." / className={...} (with balanced braces)
  const attrHeadRe = /(?:^|[\s<])(?:className|class|:class|v-bind:class)\s*=\s*/g;
  const scannedAttrBraceSpans = [];
  let lastAttrEnd = -1;
  for (const m of line.matchAll(attrHeadRe)) {
    if (m.index < lastAttrEnd) continue;
    const valStart = m.index + m[0].length;
    const ch = line[valStart];
    if (ch === '"' || ch === "'") {
      const endQ = line.indexOf(ch, valStart + 1);
      const raw = endQ !== -1 ? line.slice(valStart + 1, endQ) : line.slice(valStart + 1);
      for (const tok of raw.split(/\s+/)) if (tok) tokens.push(tok);
      if (endQ === -1) break;
      lastAttrEnd = endQ + 1;
    } else if (ch === "{") {
      const closeIdx = extractBalancedDelim(line, valStart, "{", "}");
      const spanEnd = closeIdx !== -1 ? closeIdx + 1 : line.length;
      scannedAttrBraceSpans.push({ start: valStart, end: spanEnd });
      const innerExpr = closeIdx !== -1 ? line.slice(valStart + 1, closeIdx) : line.slice(valStart + 1);
      pushFromStringExpr(innerExpr);
      if (closeIdx === -1) break;
      lastAttrEnd = closeIdx + 1;
    }
  }

  const helperRe = /\b(?:cn|clsx|classnames|twMerge|cva)\s*\(/g;
  let lastHelperEnd = -1;
  for (const m of line.matchAll(helperRe)) {
    if (m.index < lastHelperEnd) continue;
    if (scannedAttrBraceSpans.some((sp) => m.index >= sp.start && m.index < sp.end)) continue;
    const openParen = m.index + m[0].length - 1;
    const closeParen = extractBalancedDelim(line, openParen, "(", ")");
    const innerArgs = closeParen !== -1 ? line.slice(openParen + 1, closeParen) : line.slice(openParen + 1);
    pushFromStringExpr(innerArgs);
    if (closeParen === -1) break;
    lastHelperEnd = closeParen + 1;
  }

  const applyRe = /@apply\s+([^;{}]+)/g;
  for (const m of line.matchAll(applyRe)) {
    for (const tok of m[1].split(/\s+/)) if (tok && !tok.startsWith("!")) tokens.push(tok);
  }
  for (const m of line.matchAll(/\bclass:([^\s=/>]+)/g)) {
    tokens.push(m[1]);
  }
  if (inClassAttr && tokens.length === 0) {
    pushFromStringExpr(line);
    if (tokens.length === 0) {
      const clean = line.trim().replace(/^["'`]+|["'`,]+$/g, "");
      if (clean && !/[=<>(){};]/.test(clean)) {
        for (const tok of clean.split(/\s+/)) if (tok) tokens.push(tok);
      }
    }
  }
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

function isTsGenericArrowAt(str, tagStart, afterTagIdx, getAngles) {
  if (testStickyAt(EXTENDS_AT_RE, str, afterTagIdx)) {
    return { isArrow: true, skipTo: afterTagIdx };
  }
  const genEnd = getAngles(tagStart);
  if (genEnd === -1) return { isArrow: false, skipTo: -1 };
  let p = genEnd + 1;
  while (p < str.length && /\s/.test(str[p])) p++;
  if (str[p] !== "(") return { isArrow: false, skipTo: -1 };
  const endParen = extractBalancedDelim(str, p, "(", ")");
  if (endParen !== -1) {
    let k = endParen + 1;
    while (k < str.length && /\s/.test(str[k])) k++;
    if (str[k] === ":") {
      const arrowAt = skipTsReturnTypeToArrow(str, k + 1, str.length);
      if (arrowAt !== -1) return { isArrow: true, skipTo: genEnd + 1 };
    } else if (str[k] === "=" && str[k + 1] === ">") {
      return { isArrow: true, skipTo: genEnd + 1 };
    }
    return { isArrow: false, skipTo: -1 };
  }
  const inner = str.slice(tagStart + 1, genEnd).trim();
  if (/^(?:const\s+)?[A-Z][A-Za-z0-9_$]*\s*(?:,|=|\s+extends\b)|^[A-Z]$/.test(inner)) {
    return { isArrow: true, skipTo: genEnd + 1 };
  }
  return { isArrow: false, skipTo: -1 };
}

function hasStructuralMarkupTagDiff(line, scanAngles = null) {
  if (/(?:^|[\s(=:?,\[{!>&|])<\/?>/.test(line)) return true;
  if (/(?:^|[\s(=:?,\[{!>&|])<\/(?:[a-z][a-z0-9-]*|[A-Z][A-Za-z0-9_.]*)(?=[\s/>]|$)/.test(line)) return true;
  const getAngles = scanAngles || createAngleScanner(line);
  const openTagRe = /(?:^|[\s(=:?,\[{!>&|])(<(?:[a-z][a-z0-9-]*|[A-Z][A-Za-z0-9_.]*))/g;
  for (const m of line.matchAll(openTagRe)) {
    const tagToken = m[1];
    const tagStart = m.index + m[0].length - tagToken.length;
    let afterIdx = m.index + m[0].length;
    const isUpper = /^<[A-Z]/.test(tagToken);
    if (isUpper && line[afterIdx] === "<") {
      const endAng = getAngles(afterIdx);
      if (endAng === -1) continue;
      afterIdx = endAng + 1;
    }
    if (afterIdx < line.length && !/[\s/>]/.test(line[afterIdx])) continue;
    // Reject TypeScript generic arrows like `<T extends Foo>`, `<T = string>(x: T) =>`, `<T>(x: T) =>`, or `<Array<string>>(x)`
    if (isUpper && isTsGenericArrowAt(line, tagStart, afterIdx, getAngles).isArrow) continue;
    return true;
  }
  return false;
}

function hasClassEditSignal(line) {
  return (
    /(?:^|[\s<])(?:className|class|:class|v-bind:class)\s*=/.test(line) ||
    /\bclass:[^\s=/>]+/.test(line) ||
    /\b(?:cn|clsx|classnames|twMerge|cva)\s*\(/.test(line) ||
    /@apply\s+/.test(line)
  );
}

function scanJsxOpenTagLine(code, state, collectAttrs = false, scanAngles = null) {
  const attrs = collectAttrs ? [] : null;
  const s = String(code || "");
  const getAngles = scanAngles || createAngleScanner(s);
  const openTagRe = /(?<=^|[\s(=:?,\[{!>&|])(<(?:[a-z][a-z0-9-]*|[A-Z][A-Za-z0-9_.]*))/g;
  let i = 0;
  let activeExprAttr = null;

  const pushAttr = (normName, rawVal) => {
    if (!collectAttrs) return;
    if (normName === "disabled" || normName === "tabindex" || normName === "aria-hidden") {
      attrs.push({ property: normName, raw: `${normName}=${rawVal}`, value: rawVal });
    }
  };

  while (i < s.length) {
    if (!state.inOpenTag) {
      openTagRe.lastIndex = i;
      const m = openTagRe.exec(s);
      if (!m) break;
      const tagStart = m.index;
      const tagToken = m[1];
      let afterIdx = tagStart + tagToken.length;
      const isUpper = /^<[A-Z]/.test(tagToken);
      if (isUpper && s[afterIdx] === "<") {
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
      if (isUpper) {
        const tsGen = isTsGenericArrowAt(s, tagStart, afterIdx, getAngles);
        if (tsGen.isArrow) {
          i = tsGen.skipTo > tagStart + tagToken.length ? tsGen.skipTo : tagStart + tagToken.length;
          continue;
        }
      }
      state.inOpenTag = true;
      state.braceDepth = 0;
      state.quote = null;
      state.tplStack = [];
      i = afterIdx;
      continue;
    }

    if (state.braceDepth > 0) {
      const ch = s[i];
      if (state.quote) {
        if (ch === "\\" && i + 1 < s.length) {
          i += 2;
          continue;
        }
        if (ch === state.quote) state.quote = null;
        i++;
        continue;
      }
      const top = state.tplStack.length > 0 ? state.tplStack[state.tplStack.length - 1] : null;
      if (top && top.type === "tpl") {
        if (ch === "\\" && i + 1 < s.length) {
          i += 2;
          continue;
        }
        if (ch === "$" && s[i + 1] === "{") {
          state.tplStack.push({ type: "expr", depth: 1 });
          i += 2;
          continue;
        }
        if (ch === "`") {
          state.tplStack.pop();
        }
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        state.quote = ch;
        i++;
        continue;
      }
      if (ch === "`") {
        state.tplStack.push({ type: "tpl" });
        i++;
        continue;
      }
      if (top && top.type === "expr") {
        if (ch === "{") top.depth++;
        else if (ch === "}") {
          top.depth--;
          if (top.depth === 0) state.tplStack.pop();
        }
        i++;
        continue;
      }
      if (ch === "{") {
        state.braceDepth++;
      } else if (ch === "}") {
        state.braceDepth--;
        if (state.braceDepth === 0 && activeExprAttr) {
          pushAttr(activeExprAttr.normName, s.slice(activeExprAttr.valStart, i).trim());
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
      if (ch === state.quote) state.quote = null;
      i++;
      continue;
    }

    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;

    if (s[i] === ">" || (s[i] === "/" && s[i + 1] === ">")) {
      state.inOpenTag = false;
      state.braceDepth = 0;
      state.quote = null;
      state.tplStack = [];
      i += s[i] === "/" ? 2 : 1;
      continue;
    }

    if (s[i] === "{") {
      state.braceDepth = 1;
      state.quote = null;
      state.tplStack = [];
      i++;
      continue;
    }

    if (!/[A-Za-z_:]/.test(s[i])) {
      i++;
      continue;
    }

    const nameStart = i;
    while (i < s.length && /[A-Za-z0-9_.:-]/.test(s[i])) i++;
    const normName = s.slice(nameStart, i).replace(/^(?::|v-bind:)/, "").toLowerCase();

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
        pushAttr(normName, s.slice(valPos + 1, endQ));
        if (endQ >= s.length) {
          state.quote = vc;
          i = s.length;
        } else {
          i = endQ + 1;
        }
      } else if (vc === "{") {
        state.braceDepth = 1;
        state.quote = null;
        state.tplStack = [];
        activeExprAttr = collectAttrs ? { normName, valStart: valPos + 1 } : null;
        i = valPos + 1;
      } else {
        const bareStart = valPos;
        while (valPos < s.length && !/[\s/>]/.test(s[valPos])) valPos++;
        pushAttr(normName, s.slice(bareStart, valPos));
        i = valPos;
      }
    } else {
      pushAttr(normName, "true");
      i = wsPos;
    }
  }
  if (activeExprAttr) {
    pushAttr(activeExprAttr.normName, s.slice(activeExprAttr.valStart).trim());
  }
  return attrs || [];
}

function extractInteractionAttrsOnTag(line, stateSnapshot, scanAngles = null) {
  const clone = {
    inOpenTag: Boolean(stateSnapshot?.inOpenTag),
    braceDepth: Number(stateSnapshot?.braceDepth || 0),
    quote: stateSnapshot?.quote || null,
    tplStack: Array.isArray(stateSnapshot?.tplStack) ? stateSnapshot.tplStack.map((f) => ({ ...f })) : [],
  };
  return scanJsxOpenTagLine(line, clone, true, scanAngles);
}

function countBraceDelta(line) {
  const st = { quote: null, tplStack: [] };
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

function advanceBraceDepthToZero(line, startIdx, initialDepth) {
  const st = { quote: null, tplStack: [] };
  let depth = initialDepth;
  for (let i = startIdx; i < line.length; i++) {
    const consumed = stepJsStringOrTpl(line, i, st);
    if (consumed !== -1) {
      i = consumed;
      continue;
    }
    if (line[i] === "{") {
      depth++;
    } else if (line[i] === "}") {
      depth--;
      if (depth <= 0) return { depth: 0, closedAt: i };
    }
  }
  return { depth, closedAt: -1 };
}

function advanceTemplateState(line, tplStack, opts = {}) {
  const isCssTpl = Boolean(opts.isCssTpl);
  const stopAtRootClose = opts.stopAtRootClose !== false;
  let quote = null;
  let cssQuote = null;
  let inCssComment = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    const top = tplStack.length > 0 ? tplStack[tplStack.length - 1] : null;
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
          tplStack.push({ type: "expr", depth: 1, savedCssQuote: cssQuote });
          cssQuote = null;
          i++;
          continue;
        }
        if (cssQuote) {
          if (ch === cssQuote) cssQuote = null;
          continue;
        }
        if (ch === "/" && line[i + 1] === "*") {
          inCssComment = true;
          i++;
          continue;
        }
        if (ch === '"' || ch === "'") {
          cssQuote = ch;
          continue;
        }
      } else {
        if (ch === "\\" && i + 1 < line.length) {
          i++;
          continue;
        }
        if (ch === "$" && line[i + 1] === "{") {
          tplStack.push({ type: "expr", depth: 1 });
          i++;
          continue;
        }
      }
      if (ch === "`") {
        tplStack.pop();
        if (stopAtRootClose && tplStack.length === 0) {
          return { inTemplate: false, closedAt: i };
        }
      }
      continue;
    }
    if (quote) {
      if (ch === "\\" && i + 1 < line.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "`") {
      tplStack.push({ type: "tpl", isCss: isCssTpl && tplStack.length === 0 });
    } else if (top && top.type === "expr") {
      if (ch === "{") top.depth++;
      else if (ch === "}") {
        top.depth--;
        if (top.depth === 0) {
          const restoredCssQuote = top.savedCssQuote ?? null;
          tplStack.pop();
          const newTop = tplStack.length > 0 ? tplStack[tplStack.length - 1] : null;
          if (newTop && newTop.isCss) cssQuote = restoredCssQuote;
        }
      }
    }
  }
  return {
    inTemplate: tplStack.length > 0 && tplStack[0].type === "tpl",
    closedAt: -1,
  };
}

function advanceJsxOpenTagState(code, state, scanAngles = null) {
  scanJsxOpenTagLine(code, state, false, scanAngles);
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

function findTopLevelComma(str, startIdx, endIdx) {
  let quote = null;
  let pDepth = 0;
  let bDepth = 0;
  for (let i = startIdx; i < endIdx; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === "\\" && i + 1 < endIdx) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "(") pDepth++;
    else if (ch === ")" && pDepth > 0) pDepth--;
    else if (ch === "{") bDepth++;
    else if (ch === "}" && bDepth > 0) bDepth--;
    else if (ch === "," && pDepth === 0 && bDepth === 0) return i;
  }
  return -1;
}

function computeJsNonCodeMask(str, startIdx = 0) {
  const n = str.length;
  const mask = new Uint8Array(n);
  const st = { quote: null, tplStack: [] };
  for (let i = startIdx; i < n; i++) {
    const wasInStrOrTpl = Boolean(st.quote) || (st.tplStack.length > 0 && st.tplStack[st.tplStack.length - 1].type === "tpl");
    const consumed = stepJsStringOrTpl(str, i, st);
    if (consumed !== -1) {
      const nowInStrOrTpl = Boolean(st.quote) || (st.tplStack.length > 0 && st.tplStack[st.tplStack.length - 1].type === "tpl");
      if (wasInStrOrTpl || nowInStrOrTpl) {
        for (let j = i; j <= consumed; j++) mask[j] = 1;
      }
      i = consumed;
    }
  }
  return mask;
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
        if (code[k] === "(") continue;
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

function findStyleCallObjectBraceIdx(code, callOpenParenIdx) {
  const closeCall = extractBalancedDelim(code, callOpenParenIdx, "(", ")");
  const scanEnd = closeCall !== -1 ? closeCall : code.length;
  let p = callOpenParenIdx + 1;
  while (p < scanEnd && /\s/.test(code[p])) p++;

  let braceIdx = matchStyleArrowBraceIdx(code, p, scanEnd);
  if (braceIdx === -1) {
    const commaIdx = findTopLevelComma(code, p, scanEnd);
    if (commaIdx !== -1) {
      braceIdx = matchStyleArrowBraceIdx(code, commaIdx + 1, scanEnd);
    }
  }
  return { braceIdx, closeCall };
}

function findStyleCallObjectOpenIdx(code, isVanillaExtract, scanAngles = null, minPos = 0, nonCodeMask = null) {
  let foundIdx = -1;
  iterStyleCallArgOpenParens(code, isVanillaExtract, (pos) => {
    if (pos < minPos) return null;
    const { braceIdx, closeCall } = findStyleCallObjectBraceIdx(code, pos);
    if (braceIdx !== -1) {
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

function findStyledTemplateStart(code, scanAngles = null, startFrom = 0, nonCodeMask = null) {
  if (!code || startFrom >= code.length) return -1;
  const mask = nonCodeMask || computeJsNonCodeMask(code);
  const jsxStyleRe = /<style\s+jsx(?:\s+global)?\s*>\s*\{\s*`/g;
  for (const jm of code.matchAll(jsxStyleRe)) {
    if (jm.index < startFrom || mask[jm.index]) continue;
    return jm.index + jm[0].length - 1;
  }
  const getAngles = scanAngles || createAngleScanner(code);
  let lastStyledEnd = -1;
  for (const m of code.matchAll(/\b(?:styled(?:\.[A-Za-z0-9_$]+)?|css|createGlobalStyle|keyframes|injectGlobal)\b/g)) {
    if (m.index < startFrom || m.index < lastStyledEnd || mask[m.index]) continue;
    let pos = skipOptionalAngles(code, m.index + m[0].length, getAngles);
    if (pos === -1) continue;
    if (m[0] === "styled") {
      while (pos < code.length && /\s/.test(code[pos])) pos++;
      if (code[pos] === "(") {
        const endStyled = extractBalancedDelim(code, pos, "(", ")");
        if (endStyled === -1) continue;
        lastStyledEnd = Math.max(lastStyledEnd, endStyled + 1);
        pos = skipOptionalAngles(code, endStyled + 1, getAngles);
        if (pos === -1) continue;
      }
    }
    while (pos < code.length && /\s/.test(code[pos])) pos++;
    if (code[pos] === "`") return pos;
  }
  return -1;
}

function sliceStyledTemplateTextInfo(code, scanAngles = null, knownBtStart = -1) {
  const btStart = knownBtStart !== -1 ? knownBtStart : findStyledTemplateStart(code, scanAngles);
  if (btStart === -1) return null;
  const stack = [{ type: "tpl", isCss: true }];
  let quote = null;
  let cssQuote = null;
  let inCssComment = false;
  let i = btStart + 1;
  for (; i < code.length; i++) {
    const ch = code[i];
    const top = stack[stack.length - 1];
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
          stack.push({ type: "expr", depth: 1, savedCssQuote: cssQuote });
          cssQuote = null;
          i++;
          continue;
        }
        if (cssQuote) {
          if (ch === cssQuote) cssQuote = null;
          continue;
        }
        if (ch === "/" && code[i + 1] === "*") {
          inCssComment = true;
          i++;
          continue;
        }
        if (ch === '"' || ch === "'") {
          cssQuote = ch;
          continue;
        }
      } else {
        if (ch === "\\" && i + 1 < code.length) {
          i++;
          continue;
        }
        if (ch === "$" && code[i + 1] === "{") {
          stack.push({ type: "expr", depth: 1 });
          i++;
          continue;
        }
      }
      if (ch === "`") {
        stack.pop();
        if (stack.length === 0) {
          return { btStart, text: code.slice(btStart + 1, i), endIdx: i, closed: true };
        }
      }
      continue;
    }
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
    } else if (ch === "`") {
      stack.push({ type: "tpl", isCss: false });
    } else if (top && top.type === "expr") {
      if (ch === "{") top.depth++;
      else if (ch === "}") {
        top.depth--;
        if (top.depth === 0) {
          const restoredCssQuote = top.savedCssQuote ?? null;
          stack.pop();
          const newTop = stack.length > 0 ? stack[stack.length - 1] : null;
          if (newTop && newTop.isCss) cssQuote = restoredCssQuote;
        }
      }
    }
  }
  return { btStart, text: code.slice(btStart + 1), endIdx: code.length, closed: false };
}

function sliceStyledTemplateText(code, scanAngles = null, knownBtStart = -1) {
  const info = sliceStyledTemplateTextInfo(code, scanAngles, knownBtStart);
  return info ? info.text : code;
}

function hasStyledTemplateLiteral(code, scanAngles = null) {
  return findStyledTemplateStart(code, scanAngles) !== -1;
}

function advanceStyleGenericOnLine(code, st, startIdx = 0, isVanillaExtract = false) {
  let sawTopNonWs = false;
  const headRe = isVanillaExtract ? GENERIC_STYLE_HEAD_VE_Y : GENERIC_STYLE_HEAD_Y;
  for (let i = startIdx; i < code.length; i++) {
    const consumed = stepJsStringOrTpl(code, i, st);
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
        i > startIdx &&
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
        st.quote = null;
        st.tplStack = [];
        const res2 = advanceStyleGenericOnLine(code, st, pos, isVanillaExtract);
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

function detectPendingStyleGeneric(code, isVanillaExtract, scanAngles, startFrom = 0) {
  if (!code || !code.includes("<")) return null;
  const headRe = isVanillaExtract ? GENERIC_STYLE_HEAD_VE_Y : GENERIC_STYLE_HEAD_Y;
  const getAngles = scanAngles || createAngleScanner(code);
  const scanSt = { quote: null, tplStack: [] };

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
      quote: null,
      tplStack: [],
    });

    const tryPendingAt = (ltIdx, sawBase) => {
      const st = makeState("angles", sawBase);
      return { st, res: advanceStyleGenericOnLine(code, st, ltIdx, isVanillaExtract) };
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
    quote: null,
    tplStack: [],
    stage: "argStart",
  };
}

function advancePendingStyleCallbackOnLine(code, st, startIdx = 0) {
  const baseParen = st.closeChar === ")" ? 1 : 0;
  const baseBrace = st.closeChar === "}" ? 1 : 0;
  for (let i = startIdx; i < code.length; i++) {
    const consumed = stepJsStringOrTpl(code, i, st);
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

    if (atBase && ch === st.closeChar) {
      if (st.closeChar === ")") st.parenDepth--;
      else st.braceDepth--;
      return { status: "closed", idx: i };
    }

    if (st.stage === "inReturnType") {
      if (ch === "=" && code[i + 1] === ">") {
        if (atBase) {
          st.stage = "afterArrow";
          i++;
          continue;
        }
        i++;
        continue;
      }
      if (atBase && (ch === "," || ch === ";")) {
        st.stage = ch === "," ? "argStart" : "other";
        continue;
      }
      if (ch === "(") st.parenDepth++;
      else if (ch === ")") {
        if (st.parenDepth <= baseParen) return { status: "closed", idx: i };
        st.parenDepth--;
      } else if (ch === "{") st.braceDepth++;
      else if (ch === "}") {
        if (st.braceDepth <= baseBrace) return { status: "closed", idx: i };
        st.braceDepth--;
      } else if (ch === "[") st.bracketDepth++;
      else if (ch === "]") {
        if (st.bracketDepth === 0) return { status: "closed", idx: i };
        st.bracketDepth--;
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
        if (st.parenDepth === baseParen && st.braceDepth === baseBrace && st.bracketDepth === 0) {
          st.stage = "afterParams";
        }
      } else if (ch === "{") st.braceDepth++;
      else if (ch === "}") {
        if (st.braceDepth > baseBrace) st.braceDepth--;
      } else if (ch === "[") st.bracketDepth++;
      else if (ch === "]") {
        if (st.bracketDepth > 0) st.bracketDepth--;
      }
      continue;
    }

    if (st.stage === "other") {
      if (atBase && ch === ",") {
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
      else if (ch === "]") {
        if (st.bracketDepth > 0) st.bracketDepth--;
      }
      continue;
    }

    if (/\s/.test(ch)) continue;

    if (st.stage === "argStart") {
      if (ch === "{") return { status: "found", braceIdx: i };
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
      if (ch === "[") st.bracketDepth++;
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
      st.stage = "other";
      continue;
    }

    if (st.stage === "afterArrow") {
      if (ch === "(") {
        st.parenDepth++;
        continue;
      }
      if (ch === "{") {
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
      st.stage = "other";
    }
  }
  return { status: "pending", idx: code.length };
}

function advanceVueStyleAttrOnLine(code, vst, startIdx = 0) {
  const spans = [];
  let openObjStart = vst.bDepth > 0 && vst.inTopObj ? 0 : -1;
  const jsSt = { quote: null, tplStack: [] };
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
    const consumed = stepJsStringOrTpl(code, i, jsSt);
    if (consumed !== -1) {
      i = consumed;
      continue;
    }
    if (ch === "(") vst.pDepth++;
    else if (ch === ")" && vst.pDepth > 0) vst.pDepth--;
    else if (ch === "{") {
      if (vst.pDepth === 0 && vst.bDepth === 0) {
        openObjStart = i;
        vst.inTopObj = true;
      }
      vst.bDepth++;
    } else if (ch === "}") {
      if (vst.bDepth > 0) {
        vst.bDepth--;
        if (vst.pDepth === 0 && vst.bDepth === 0) {
          if (openObjStart !== -1) {
            const start = code[openObjStart] === "{" ? openObjStart + 1 : openObjStart;
            spans.push({ start, end: i });
            openObjStart = -1;
          }
          vst.inTopObj = false;
        }
      }
    }
  }
  if (openObjStart !== -1) {
    const start = code[openObjStart] === "{" ? openObjStart + 1 : openObjStart;
    spans.push({ start, end: code.length });
  }
  return { closedAt: -1, spans, bDepthAtEol: vst.bDepth };
}

function sliceActiveStyledCssOnLine(code, styledTplStack) {
  const tmpStack = styledTplStack.map((f) => ({ ...f }));
  let cssStart = 0;
  if (tmpStack.length > 1) {
    const st = { quote: null };
    let exitedAt = -1;
    let cssQuote = null;
    let inCssComment = false;
    for (let i = 0; i < code.length; i++) {
      const ch = code[i];
      const top = tmpStack[tmpStack.length - 1];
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
            tmpStack.push({ type: "expr", depth: 1, savedCssQuote: cssQuote });
            cssQuote = null;
            i++;
            continue;
          }
          if (cssQuote) {
            if (ch === cssQuote) cssQuote = null;
            continue;
          }
          if (ch === "/" && code[i + 1] === "*") {
            inCssComment = true;
            i++;
            continue;
          }
          if (ch === '"' || ch === "'") {
            cssQuote = ch;
            continue;
          }
        } else {
          if (ch === "\\" && i + 1 < code.length) {
            i++;
            continue;
          }
          if (ch === "$" && code[i + 1] === "{") {
            tmpStack.push({ type: "expr", depth: 1 });
            i++;
            continue;
          }
        }
        if (ch === "`") tmpStack.pop();
        continue;
      }
      if (st.quote) {
        if (ch === "\\" && i + 1 < code.length) {
          i++;
          continue;
        }
        if (ch === st.quote) st.quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        st.quote = ch;
      } else if (ch === "`") {
        tmpStack.push({ type: "tpl", isCss: false });
      } else if (top && top.type === "expr") {
        if (ch === "{") top.depth++;
        else if (ch === "}") {
          top.depth--;
          if (top.depth === 0) {
            tmpStack.pop();
            if (tmpStack.length === 1) {
              exitedAt = i;
              break;
            }
          }
        }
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

function analyzeStream(streamLines, fileMeta, hunkContext) {
  const commentState = { inBlockComment: false, inMarkupComment: false, markupCommentKind: null };
  let inStyleTag = fileMeta.isStylesheet || (fileMeta.isMarkupFile && /<style\b/i.test(hunkContext));
  let inScriptTag = false;
  let inDesignMdCssFence = false;
  let inInlineStyleObjDepth = 0;
  let inStyleCallObjDepth = 0;
  let inStyledTemplate = false;
  const styledTplStack = [];
  let pendingStyleGeneric = null;
  let pendingStyleCallParen = null;
  let pendingInlineStyleCallback = null;
  let pendingVueStyleAttr = null;
  const jsxTagState = { inOpenTag: false, braceDepth: 0, quote: null, tplStack: [] };
  let inClassAttrBraceDepth = 0;

  const hunkHeaderStyleCall = hasStyleCallHeader(hunkContext, fileMeta.isVanillaExtractFile);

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

    const isCssCommentMode = fileMeta.isStylesheet || inStyleTag || inStyledTemplate;
    const initTplFrames = inStyledTemplate ? styledTplStack.slice(1) : null;
    const code = stripLineComments(raw, commentState, isCssCommentMode, inStyledTemplate, initTplFrames, true);
    const scanAngles = createAngleScanner(code);

    // Styled template exit point (needed before computing JS non-code masks when a multi-line template closes mid-line)
    let openTplCssSlice = "";
    let openTplClosedAt = -1;
    if (inStyledTemplate) {
      const activeRes = sliceActiveStyledCssOnLine(code, styledTplStack);
      openTplCssSlice = activeRes.cssSlice;
      openTplClosedAt = activeRes.closedAt;
    }
    const jsScanStart = inStyledTemplate ? (openTplClosedAt !== -1 ? openTplClosedAt + 1 : code.length) : 0;
    const nonCodeMask = computeJsNonCodeMask(code, jsScanStart);

    // Track Vue/Svelte/HTML <style> & <script> boundaries
    if (fileMeta.isMarkupFile) {
      if (/<style\b[^>]*>/i.test(code) && !/<style\s+jsx\b/i.test(code)) {
        inStyleTag = true;
        inScriptTag = false;
      }
      if (/<script\b[^>]*>/i.test(code)) {
        inScriptTag = true;
        inStyleTag = false;
      }
    }

    let resolvedStyleCallOpenIdx = -1;
    let resolvedStyledTplStartIdx = -1;
    let detectGenericFromIdx = 0;
    if (pendingStyleGeneric) {
      let genOutcome = null;
      if (pendingStyleGeneric.phase === "postAngles") {
        genOutcome = advancePostStyleGenericOnLine(code, pendingStyleGeneric, 0, fileMeta.isVanillaExtractFile, scanAngles);
        detectGenericFromIdx = genOutcome.status === "aborted" ? genOutcome.idx : code.length;
      } else {
        const genRes = advanceStyleGenericOnLine(code, pendingStyleGeneric, 0, fileMeta.isVanillaExtractFile);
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

    // Track explicit JS/Vue inline style & style-call contexts on current line
    const extraDirectSpans = [];
    let resolvedInlineBraceIdx = -1;
    let resolvedInlinePreBraceDepth = 0;
    if (pendingInlineStyleCallback) {
      const cbRes = advancePendingStyleCallbackOnLine(code, pendingInlineStyleCallback, 0);
      if (cbRes.status === "found") {
        resolvedInlineBraceIdx = cbRes.braceIdx;
        resolvedInlinePreBraceDepth = pendingInlineStyleCallback.braceDepth;
        const closeB = extractBalancedDelim(code, cbRes.braceIdx, "{", "}");
        extraDirectSpans.push({ start: cbRes.braceIdx + 1, end: closeB !== -1 ? closeB : code.length });
        pendingInlineStyleCallback = null;
      } else if (cbRes.status === "closed") {
        pendingInlineStyleCallback = null;
      }
    }

    let vueInlineScanFrom = 0;
    let vueAttrWasOpen = false;
    let vueAttrEndDepth = 0;
    let vueAttrHadObj = false;
    if (pendingVueStyleAttr) {
      vueAttrWasOpen = true;
      const vAdv = advanceVueStyleAttrOnLine(code, pendingVueStyleAttr, 0);
      if (vAdv.spans.length > 0) {
        extraDirectSpans.push(...vAdv.spans);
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

    const inlineStyleSpans =
      vueInlineScanFrom < code.length && jsScanStart < code.length
        ? extractInlineStyleObjectSpans(code).filter((sp) => sp.start >= Math.max(vueInlineScanFrom, jsScanStart))
        : [];
    const opensInlineStyleObj = resolvedInlineBraceIdx !== -1 || vueAttrHadObj || inlineStyleSpans.length > 0;

    let resolvedCallBraceIdx = -1;
    if (pendingStyleCallParen) {
      const cbRes = advancePendingStyleCallbackOnLine(code, pendingStyleCallParen, 0);
      if (cbRes.status === "found") {
        resolvedCallBraceIdx = cbRes.braceIdx;
        const closeB = extractBalancedDelim(code, cbRes.braceIdx, "{", "}");
        extraDirectSpans.push({ start: cbRes.braceIdx + 1, end: closeB !== -1 ? closeB : code.length });
        pendingStyleCallParen = null;
      } else if (cbRes.status === "closed") {
        pendingStyleCallParen = null;
      }
    }

    // Styled template literals (including multi-line CSS/expr splits and multiple single-line templates)
    let tplSearchMask = nonCodeMask;
    const newTplSlices = [];
    let lastNewTplClosed = true;
    let lastNewTplBtIdx = -1;
    let lastTplCommentState = null;
    if (!inStyledTemplate || openTplClosedAt !== -1) {
      let nextTplFrom = openTplClosedAt !== -1 ? openTplClosedAt + 1 : 0;
      let bt =
        resolvedStyledTplStartIdx !== -1 && resolvedStyledTplStartIdx >= nextTplFrom
          ? resolvedStyledTplStartIdx
          : findStyledTemplateStart(code, scanAngles, nextTplFrom, tplSearchMask);
      while (bt !== -1) {
        const info = sliceStyledTemplateTextInfo(code, scanAngles, bt);
        if (!info) break;
        const cState = { inBlockComment: false, inMarkupComment: false, markupCommentKind: null };
        newTplSlices.push(stripLineComments(info.text, cState, true, true));
        lastNewTplClosed = info.closed;
        lastNewTplBtIdx = info.btStart;
        lastTplCommentState = cState;
        if (!info.closed) break;
        nextTplFrom = info.endIdx + 1;
        if (info.text.includes("/*") && nextTplFrom < code.length) {
          const nextMask = computeJsNonCodeMask(code, nextTplFrom);
          nextMask.set(tplSearchMask.subarray(0, nextTplFrom));
          tplSearchMask = nextMask;
        }
        bt = findStyledTemplateStart(code, scanAngles, nextTplFrom, tplSearchMask);
      }
    }
    const opensStyledTpl = newTplSlices.length > 0;

    let styleCallOpenIdx = resolvedStyleCallOpenIdx;
    if (styleCallOpenIdx !== -1) {
      const { braceIdx } = findStyleCallObjectBraceIdx(code, styleCallOpenIdx);
      if (braceIdx === -1) styleCallOpenIdx = -1;
    }
    if (styleCallOpenIdx === -1 && jsScanStart < code.length) {
      styleCallOpenIdx = findStyleCallObjectOpenIdx(code, fileMeta.isVanillaExtractFile, scanAngles, jsScanStart, tplSearchMask);
    }
    const opensStyleCallObj = resolvedCallBraceIdx !== -1 || styleCallOpenIdx !== -1;

    const opensClassAttr = !inStyleTag && !fileMeta.isStylesheet && /\b(?:className|class|:class)\s*=\s*\{/.test(code);
    const isLineOpeningTag = !inStyleTag && !fileMeta.isStylesheet && hasStructuralMarkupTagDiff(code, scanAngles);
    const inTagForLine =
      (jsxTagState.inOpenTag && jsxTagState.braceDepth === 0 && !jsxTagState.quote && jsxTagState.tplStack.length === 0) ||
      isLineOpeningTag;

    const cssModeForLine =
      fileMeta.isStylesheet ||
      inStyleTag ||
      (inStyledTemplate && openTplCssSlice.length > 0) ||
      opensStyledTpl ||
      (fileMeta.isMarkupFile &&
        !fileMeta.isJsLikeFile &&
        !inScriptTag &&
        !inTagForLine &&
        /^\s*(?:--[A-Za-z0-9_-]+|[a-z]+(?:-[a-z]+)*)\s*:\s*[^;{}]+;\s*$/.test(code));

    const continuingOpenStyleObj = inInlineStyleObjDepth > 0 || inStyleCallObjDepth > 0;
    const objStyleModeForLine =
      inInlineStyleObjDepth > 0 ||
      opensInlineStyleObj ||
      inStyleCallObjDepth > 0 ||
      opensStyleCallObj ||
      hunkHeaderStyleCall ||
      ((fileMeta.isStylexFile || fileMeta.isVanillaExtractFile) && !/^\s*(?:import|export\s+type|interface|type)\b/.test(code));

    const cssDeclMatch = /^\s*(--[A-Za-z0-9_-]+|[a-z]+(?:-[a-z]+)*)\s*:\s*([^;{}]+);\s*$/.exec(code);
    const cssDeclLookahead = Boolean(
      !cssModeForLine &&
        !objStyleModeForLine &&
        !fileMeta.isStylesheet &&
        cssDeclMatch &&
        isKnownCssPropertyName(cssDeclMatch[1].toLowerCase()) &&
        !TS_TYPE_VALUE_RE.test(cssDeclMatch[2].trim()) &&
        !/^["']|^(?:typeof|keyof|readonly)\s+|^(?:[A-Z][A-Za-z0-9_.]*(?:<[^>]+>|\[[^\]]*\])*)$|[|&]|=>/.test(cssDeclMatch[2].trim())
    );

    if (isChanged && code.trim()) {
      const cssDecls = [];
      if (cssModeForLine || cssDeclLookahead) {
        if (fileMeta.isStylesheet || inStyleTag) {
          cssDecls.push(...extractCssDeclsFromCssText(code, fileMeta.isSassIndented));
        } else if (inStyledTemplate || opensStyledTpl) {
          if (inStyledTemplate && openTplCssSlice.length > 0) {
            cssDecls.push(...extractCssDeclsFromCssText(openTplCssSlice, fileMeta.isSassIndented));
          }
          for (const sl of newTplSlices) {
            cssDecls.push(...extractCssDeclsFromCssText(sl, fileMeta.isSassIndented));
          }
        } else {
          cssDecls.push(...extractCssDeclsFromCssText(code, fileMeta.isSassIndented));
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
            tplSearchMask
          )
        );
      }
      if (!fileMeta.isStylesheet && !inStyleTag) {
        cssDecls.push(...extractInlineHtmlStyleDecls(code));
      }

      const tokenRefs = findTokenRefsOnLine(code, fileMeta);
      const classSignal = hasClassEditSignal(code) || inClassAttrBraceDepth > 0;
      const twTokens = classSignal ? extractTailwindClassTokens(code, inClassAttrBraceDepth > 0) : [];
      const interactionTw = twTokens.map(classifyTailwindToken).filter(Boolean);
      const interactionAttrs =
        !fileMeta.isStylesheet && !inStyleTag && (jsxTagState.inOpenTag || isLineOpeningTag)
          ? extractInteractionAttrsOnTag(code, jsxTagState, scanAngles)
          : [];
      const hasStructuralOrTw = Boolean(
        (!fileMeta.isStylesheet && !inStyleTag && (isLineOpeningTag || classSignal)) ||
          (fileMeta.isStylesheet && /@apply\s+/.test(code))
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
    const bDelta = countBraceDelta(code);

    // 1. Inline style={{...}} / sx={...} / css={...} / Vue :style="..."
    {
      let inlineFrom = jsScanStart;
      if (vueAttrWasOpen) {
        inInlineStyleObjDepth = vueAttrEndDepth;
        inlineFrom = Math.max(vueInlineScanFrom, jsScanStart);
      } else {
        if (inInlineStyleObjDepth > 0) {
          const dRes = advanceBraceDepthToZero(code, 0, inInlineStyleObjDepth);
          if (dRes.closedAt === -1) {
            inInlineStyleObjDepth = dRes.depth;
            inlineFrom = code.length;
          } else {
            inInlineStyleObjDepth = 0;
            inlineFrom = Math.max(dRes.closedAt + 1, jsScanStart);
          }
        }
        if (resolvedInlineBraceIdx !== -1 && resolvedInlineBraceIdx >= inlineFrom) {
          const dRes = advanceBraceDepthToZero(code, resolvedInlineBraceIdx, resolvedInlinePreBraceDepth);
          inInlineStyleObjDepth = dRes.depth;
          inlineFrom = dRes.closedAt !== -1 ? dRes.closedAt + 1 : code.length;
        }
      }
      if (inlineFrom < code.length && !pendingInlineStyleCallback && !pendingVueStyleAttr) {
        const inlineAttrRe = /(?:\b(style|sx|css)[ \t]*=[ \t]*\{|(?::|v-bind:)style[ \t]*=[ \t]*(["']))/gi;
        inlineAttrRe.lastIndex = inlineFrom;
        let m;
        while ((m = inlineAttrRe.exec(code)) !== null) {
          if (m.index < inlineFrom) continue;
          if (m[1]) {
            const attrOpen = m.index + m[0].length - 1;
            const attrClose = extractBalancedDelim(code, attrOpen, "{", "}");
            if (attrClose !== -1) {
              inInlineStyleObjDepth = 0;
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
              inInlineStyleObjDepth = Math.max(0, countBraceDelta(code.slice(attrOpen)));
              break;
            }
            if (/^(?:sx|css)$/i.test(m[1])) {
              const st = createPendingStyleCallbackState("}");
              const cbRes = advancePendingStyleCallbackOnLine(code, st, attrOpen + 1);
              if (cbRes.status === "pending") {
                pendingInlineStyleCallback = st;
                break;
              }
            }
          } else if (m[2]) {
            const attrQuote = m[2];
            const valStart = m.index + m[0].length;
            const attrCloseQuote = findClosingAttrQuote(code, valStart, attrQuote);
            if (attrCloseQuote !== -1) {
              inInlineStyleObjDepth = 0;
              inlineFrom = attrCloseQuote + 1;
              inlineAttrRe.lastIndex = inlineFrom;
              continue;
            }
            let p = valStart;
            while (p < code.length && /\s/.test(code[p])) p++;
            if (code[p] === "{" || code[p] === "[") {
              const vst = { attrQuote, pDepth: 0, bDepth: 0, inTopObj: false };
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
        const dRes = advanceBraceDepthToZero(code, 0, inStyleCallObjDepth);
        if (dRes.closedAt === -1) {
          inStyleCallObjDepth = dRes.depth;
          callDepthFrom = code.length;
        } else {
          inStyleCallObjDepth = 0;
          callDepthFrom = Math.max(dRes.closedAt + 1, jsScanStart);
        }
      }
      if (resolvedCallBraceIdx !== -1 && resolvedCallBraceIdx >= callDepthFrom) {
        const closeB = extractBalancedDelim(code, resolvedCallBraceIdx, "{", "}");
        if (closeB !== -1) {
          inStyleCallObjDepth = 0;
          callDepthFrom = closeB + 1;
        } else {
          inStyleCallObjDepth = Math.max(0, countBraceDelta(code.slice(resolvedCallBraceIdx)));
          callDepthFrom = code.length;
        }
      }
      if (callDepthFrom < code.length && !pendingStyleCallParen) {
        const checkCallOpenParen = (pos) => {
          if (pos < callDepthFrom) return null;
          const { braceIdx, closeCall } = findStyleCallObjectBraceIdx(code, pos);
          if (braceIdx !== -1) {
            const closeB = extractBalancedDelim(code, braceIdx, "{", "}");
            if (closeB !== -1) {
              const nextEnd = closeCall !== -1 ? Math.max(closeB, closeCall) + 1 : closeB + 1;
              return { nextEnd };
            }
            inStyleCallObjDepth = Math.max(0, countBraceDelta(code.slice(braceIdx)));
            return { stop: true };
          }
          if (closeCall === -1) {
            const st = createPendingStyleCallbackState(")");
            const cbRes = advancePendingStyleCallbackOnLine(code, st, pos + 1);
            if (cbRes.status === "pending") pendingStyleCallParen = st;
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
          iterStyleCallArgOpenParens(code, fileMeta.isVanillaExtractFile, checkCallOpenParen, scanAngles, tplSearchMask);
        }
      }
    }

    // 3. Styled template state
    if (inStyledTemplate || styledTplStack.length > 0) {
      const adv = advanceTemplateState(code, styledTplStack, { isCssTpl: true, stopAtRootClose: true });
      if (adv.inTemplate) {
        inStyledTemplate = true;
      } else if (opensStyledTpl && !lastNewTplClosed && lastNewTplBtIdx !== -1) {
        styledTplStack.length = 0;
        inStyledTemplate = advanceTemplateState(code.slice(lastNewTplBtIdx), styledTplStack, {
          isCssTpl: true,
          stopAtRootClose: true,
        }).inTemplate;
        if (inStyledTemplate && lastTplCommentState?.inBlockComment) {
          commentState.inBlockComment = true;
        }
      } else {
        inStyledTemplate = false;
        styledTplStack.length = 0;
      }
    } else if (opensStyledTpl) {
      if (!lastNewTplClosed && lastNewTplBtIdx !== -1) {
        styledTplStack.length = 0;
        inStyledTemplate = advanceTemplateState(code.slice(lastNewTplBtIdx), styledTplStack, {
          isCssTpl: true,
          stopAtRootClose: true,
        }).inTemplate;
        if (inStyledTemplate && lastTplCommentState?.inBlockComment) {
          commentState.inBlockComment = true;
        }
      } else {
        inStyledTemplate = false;
        styledTplStack.length = 0;
      }
    }

    if (opensClassAttr) {
      const cIdx = code.search(/\b(?:className|class|:class)\s*=\s*\{/);
      inClassAttrBraceDepth = Math.max(0, inClassAttrBraceDepth + countBraceDelta(code.slice(cIdx)));
    } else if (inClassAttrBraceDepth > 0) {
      inClassAttrBraceDepth = Math.max(0, inClassAttrBraceDepth + bDelta);
    }

    if (fileMeta.isMarkupFile || fileMeta.isJsLikeFile) {
      if (!inStyleTag && !fileMeta.isStylesheet) {
        advanceJsxOpenTagState(code, jsxTagState, scanAngles);
      }
    }

    if (fileMeta.isMarkupFile) {
      if (/<\/style>/i.test(code)) inStyleTag = false;
      if (/<\/script>/i.test(code)) inScriptTag = false;
    }

    if (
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
      pendingStyleGeneric = detectPendingStyleGeneric(code, fileMeta.isVanillaExtractFile, scanAngles, detectGenericFromIdx);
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

      const oldEvents = analyzeStream(oldStream, fileMeta, hunk.context);
      const newEvents = analyzeStream(newStream, fileMeta, hunk.context);

      // Cancel lines that are whitespace-only moves inside the same hunk
      const removedTrimmedCounts = new Map();
      for (const ev of oldEvents) {
        removedTrimmedCounts.set(ev.rawTrimmed, (removedTrimmedCounts.get(ev.rawTrimmed) || 0) + 1);
      }
      const filteredNewEvents = [];
      const canceledTrimmed = new Map();
      for (const ev of newEvents) {
        const remCount = removedTrimmedCounts.get(ev.rawTrimmed) || 0;
        if (remCount > 0) {
          removedTrimmedCounts.set(ev.rawTrimmed, remCount - 1);
          canceledTrimmed.set(ev.rawTrimmed, (canceledTrimmed.get(ev.rawTrimmed) || 0) + 1);
        } else {
          filteredNewEvents.push(ev);
        }
      }
      const filteredOldEvents = [];
      for (const ev of oldEvents) {
        const canCount = canceledTrimmed.get(ev.rawTrimmed) || 0;
        if (canCount > 0) {
          canceledTrimmed.set(ev.rawTrimmed, canCount - 1);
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
        e.cssDecls.filter((d) => INTERACTION_AFFECTING_PROPERTIES.has(d.prop)).map((d) => ({ ...d, line: e.line }))
      );
      const newCssInter = filteredNewEvents.flatMap((e) =>
        e.cssDecls.filter((d) => INTERACTION_AFFECTING_PROPERTIES.has(d.prop)).map((d) => ({ ...d, line: e.line }))
      );
      const cssInterDiff = multisetSymmetricDiff(oldCssInter, newCssInter, (d) => `${d.prop}:${d.value}`);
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
      const oldTw = filteredOldEvents.flatMap((e) => e.interactionTw.map((t) => ({ ...t, line: e.line })));
      const newTw = filteredNewEvents.flatMap((e) => e.interactionTw.map((t) => ({ ...t, line: e.line })));
      const twDiff = multisetSymmetricDiff(oldTw, newTw, (t) => `${t.property}:${t.token}`);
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

      const oldAttrs = filteredOldEvents.flatMap((e) => e.interactionAttrs.map((a) => ({ ...a, line: e.line })));
      const newAttrs = filteredNewEvents.flatMap((e) => e.interactionAttrs.map((a) => ({ ...a, line: e.line })));
      const attrDiff = multisetSymmetricDiff(oldAttrs, newAttrs, (a) => a.raw);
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
        diffText = Buffer.concat(chunks).toString("utf8");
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
        diffText = readFileSync(diffAbs, "utf8");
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
