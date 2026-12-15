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
import { assertWritableOutputFile, errorExitCode, escMdProseCell, escMdProseInline, formatMdCodeSpan, isDirectCliEntry, runSafeGit, writeValidatedOutputFile } from "./ci-report.mjs";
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

function stripLineComments(rawLine, state, isCssMode, inStyledCssTpl = false) {
  const s = String(rawLine || "");
  let out = "";
  let quote = null;
  let urlDepth = 0;
  const tplStack = [];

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
        out += "{";
        i++;
        continue;
      }
      if (ch === "`") tplStack.pop();
      continue;
    }

    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < s.length) {
        out += s[++i];
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }

    if (inStyledCssTpl && ch === "$" && s[i + 1] === "{") {
      tplStack.push({ type: "expr", depth: 1 });
      out += "${";
      i++;
      continue;
    }

    if (
      isCssMode &&
      !(top && top.type === "expr") &&
      urlDepth === 0 &&
      ch === "(" &&
      /(?:^|[\s:,(])url\s*\($/i.test(s.slice(Math.max(0, i - 6), i + 1))
    ) {
      urlDepth = 1;
      out += ch;
      continue;
    }
    if (urlDepth > 0 && !(top && top.type === "expr")) {
      out += ch;
      if (ch === "(") urlDepth++;
      else if (ch === ")") urlDepth--;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    if ((!isCssMode || (top && top.type === "expr")) && ch === "`") {
      tplStack.push({ type: "tpl" });
      out += ch;
      continue;
    }

    if (top && top.type === "expr") {
      if (ch === "{") {
        top.depth++;
        out += ch;
        continue;
      }
      if (ch === "}") {
        top.depth--;
        if (top.depth === 0) tplStack.pop();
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
  let quote = null;
  let pDepth = 0;
  let bDepth = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      cur += ch;
      if (ch === "\\" && i + 1 < str.length) {
        cur += str[++i];
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      cur += ch;
    } else if (ch === "(") {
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

function extractInlineStyleObjectSpans(text) {
  const spans = [];
  const re = /(?:\b(?:style|sx|css)[ \t]*=[ \t]*\{[ \t]*\{|:style[ \t]*=[ \t]*["'][ \t]*\{)/gi;
  let lastEnd = 0;
  for (const m of text.matchAll(re)) {
    if (m.index < lastEnd) continue;
    const openBrace = m.index + m[0].length - 1;
    const closeBrace = extractBalancedDelim(text, openBrace, "{", "}");
    if (closeBrace === -1) {
      spans.push({ start: openBrace + 1, end: text.length });
      break;
    }
    spans.push({ start: openBrace + 1, end: closeBrace });
    lastEnd = closeBrace + 1;
  }
  return spans;
}

function extractStyleCallObjectSpans(text, isVanillaExtract = false, scanAngles = null, extraCallOpenParens = null) {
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
  iterStyleCallArgOpenParens(text, isVanillaExtract, handleCall, scanAngles);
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
  let quote = null;
  let pDepth = 0;
  let bDepth = 0;
  for (let i = 0; i < entry.length; i++) {
    const ch = entry[i];
    if (quote) {
      if (ch === "\\" && i + 1 < entry.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "(") pDepth++;
    else if (ch === ")") pDepth = Math.max(0, pDepth - 1);
    else if (ch === "{") bDepth++;
    else if (ch === "}") bDepth = Math.max(0, bDepth - 1);
    else if (ch === ":" && pDepth === 0 && bDepth === 0) return i;
  }
  return -1;
}

function extractCssDeclsFromJsStyleObjText(
  rawObjLine,
  depth = 0,
  isVanillaExtract = false,
  scanAngles = null,
  extraCallOpenParens = null
) {
  if (depth > 8) return [];
  const out = [];
  let text = String(rawObjLine || "").trim();
  if (!text) return out;

  if (depth === 0) {
    const spans = [];
    if (text.includes("{")) {
      spans.push(...extractInlineStyleObjectSpans(text));
      spans.push(...extractStyleCallObjectSpans(text, isVanillaExtract, scanAngles, extraCallOpenParens));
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
      for (const sp of nonOverlapping) {
        const slice = text.slice(sp.start, sp.end).trim();
        if (slice) {
          out.push(...extractCssDeclsFromJsStyleObjText(slice, 1, isVanillaExtract, scanAngles));
        }
      }
      return out;
    }
    if (text.includes("}")) {
      text = text
        .replace(/\}[ \t]*\}[ \t]*(?:\/?>[^\n]*)?$/, "")
        .replace(/\}[ \t]*\)[ \t]*;?[ \t]*$/, "");
    }
    text = text.trim();
  }

  if (!text) return out;
  const entries = splitTopLevelByChar(text, ",");
  for (const rawEntry of entries) {
    const entry = stripUnmatchedBraces(rawEntry);
    if (!entry || entry.startsWith("...")) continue;
    const colonIdx = findTopLevelColon(entry);
    if (colonIdx <= 0) continue;
    let rawKey = entry.slice(0, colonIdx).trim();
    let rawVal = entry.slice(colonIdx + 1).trim();
    if (depth === 0 && rawVal.includes("}")) {
      rawVal = truncateAtUnmatchedCloseBrace(rawVal).trim();
    }
    if ((rawKey.startsWith('"') && rawKey.endsWith('"')) || (rawKey.startsWith("'") && rawKey.endsWith("'"))) {
      rawKey = rawKey.slice(1, -1).trim();
    }
    if (rawVal.startsWith("{")) {
      const validKey = /^--[A-Za-z0-9_-]+$|^[A-Za-z_$][A-Za-z0-9_$-]*$/.test(rawKey);
      const prop = validKey ? (rawKey.startsWith("--") ? rawKey.toLowerCase() : camelToKebab(rawKey)) : "";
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
    if (!/^--[A-Za-z0-9_-]+$|^[A-Za-z_$][A-Za-z0-9_$-]*$/.test(rawKey)) continue;
    const prop = rawKey.startsWith("--") ? rawKey.toLowerCase() : camelToKebab(rawKey);
    if (!isKnownCssPropertyName(prop)) continue;
    if (!rawVal || TS_TYPE_VALUE_RE.test(rawVal)) continue;
    out.push({ prop, value: rawVal });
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
  const svelteStyleRe = /\bstyle:([A-Za-z0-9_-]+)(?:\|[a-z]+)?(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|\{([^}]*)\}))?/g;
  for (const m of line.matchAll(svelteStyleRe)) {
    const prop = m[1].toLowerCase();
    const val = (m[2] ?? m[3] ?? m[4] ?? "").trim();
    out.push({ prop, value: val });
  }
  return out;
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
  for (const m of line.matchAll(braceRefRe)) {
    if (fileMeta.isDesignMd || fileMeta.isTokenJson || fileMeta.isInTokensDir || fileMeta.isStylesheet) {
      refs.push(`{${m[1]}}`);
    } else {
      // In JS/TS/JSX, require the alias to sit inside quotes to avoid `{colors.map}` expressions
      const before = line.slice(0, m.index);
      const after = line.slice(m.index + m[0].length);
      if (/["'`][^"'`]*$/.test(before) && /^[^"'`]*["'`]/.test(after)) {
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
const GENERIC_ARROW_AT_RE = />\s*\(/y;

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
    if (match.has(openIdx)) return match.get(openIdx);

    const stack = [openIdx];
    let i = openIdx + 1;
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
      if (ch === "<") {
        if (match.has(i)) {
          const endKnown = match.get(i);
          if (endKnown === -1) {
            while (stack.length > 0) match.set(stack.pop(), -1);
            return -1;
          }
          i = endKnown + 1;
          continue;
        }
        stack.push(i);
        i++;
        continue;
      }
      if (ch === ">") {
        const top = stack.pop();
        match.set(top, i);
        if (stack.length === 0) return i;
        i++;
        continue;
      }
      i++;
    }
    while (stack.length > 0) match.set(stack.pop(), -1);
    return match.get(openIdx) ?? -1;
  };
}

function skipBalancedAngles(str, openIdx) {
  return createAngleScanner(str)(openIdx);
}

function hasStructuralMarkupTagDiff(line, scanAngles = null) {
  if (/(?:^|[\s(=:?,\[{!>&|])<\/?>/.test(line)) return true;
  if (/(?:^|[\s(=:?,\[{!>&|])<\/(?:[a-z][a-z0-9-]*|[A-Z][A-Za-z0-9_.]*)(?=[\s/>]|$)/.test(line)) return true;
  const getAngles = scanAngles || createAngleScanner(line);
  const openTagRe = /(?:^|[\s(=:?,\[{!>&|])(<(?:[a-z][a-z0-9-]*|[A-Z][A-Za-z0-9_.]*))/g;
  for (const m of line.matchAll(openTagRe)) {
    const tagToken = m[1];
    let afterIdx = m.index + m[0].length;
    const isUpper = /^<[A-Z]/.test(tagToken);
    if (isUpper && line[afterIdx] === "<") {
      const endAng = getAngles(afterIdx);
      if (endAng === -1) continue;
      afterIdx = endAng + 1;
    }
    if (afterIdx < line.length && !/[\s/>]/.test(line[afterIdx])) continue;
    // Reject TypeScript generic arrows like `<T extends Foo>`, `<T>(x: T) =>`, or `<Array<string>>(x)`
    if (isUpper && (testStickyAt(EXTENDS_AT_RE, line, afterIdx) || testStickyAt(GENERIC_ARROW_AT_RE, line, afterIdx))) continue;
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
      if (
        (afterIdx < s.length && !/[\s/>]/.test(s[afterIdx])) ||
        (isUpper && (testStickyAt(EXTENDS_AT_RE, s, afterIdx) || testStickyAt(GENERIC_ARROW_AT_RE, s, afterIdx)))
      ) {
        i = tagStart + tagToken.length;
        continue;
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
  let delta = 0;
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\" && i + 1 < line.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "{") delta++;
    else if (ch === "}") delta--;
  }
  return delta;
}

function advanceTemplateState(line, tplStack) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    const top = tplStack.length > 0 ? tplStack[tplStack.length - 1] : null;
    if (top && top.type === "tpl") {
      if (ch === "\\" && i + 1 < line.length) {
        i++;
        continue;
      }
      if (ch === "$" && line[i + 1] === "{") {
        tplStack.push({ type: "expr", depth: 1 });
        i++;
        continue;
      }
      if (ch === "`") {
        tplStack.pop();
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
      tplStack.push({ type: "tpl" });
    } else if (top && top.type === "expr") {
      if (ch === "{") top.depth++;
      else if (ch === "}") {
        top.depth--;
        if (top.depth === 0) tplStack.pop();
      }
    }
  }
  return tplStack.some((f) => f.type === "tpl");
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

function iterStyleCallArgOpenParens(code, isVanillaExtract, onCall, scanAngles = null) {
  if (!code) return;
  const getAngles = scanAngles || createAngleScanner(code);
  const re = isVanillaExtract ? STYLE_CALL_HEAD_VE_RE : STYLE_CALL_HEAD_RE;
  re.lastIndex = 0;
  let lastEnd = -1;
  for (const m of code.matchAll(re)) {
    if (m.index < lastEnd) continue;
    const head = m[0];
    let pos = skipOptionalAngles(code, m.index + head.length, getAngles);
    if (pos === -1) continue;
    if (/^styled\s*$/.test(head)) {
      const afterStyled = skipStyledBaseParenEnd(code, pos);
      if (afterStyled !== -1) {
        pos = skipOptionalAngles(code, afterStyled + 1, getAngles);
        if (pos === -1) continue;
      } else {
        let k = pos;
        while (k < code.length && (code[k] === " " || code[k] === "\t")) k++;
        if (code[k] === "(") break;
      }
    }
    while (pos < code.length && /\s/.test(code[pos])) pos++;
    lastEnd = pos;
    if (code[pos] !== "(") continue;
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

  const matchObjOrArrow = (startIdx) => {
    if (startIdx >= scanEnd) return -1;
    if (code[startIdx] === "{") return startIdx;
    let afterParams = -1;
    if (code[startIdx] === "(") {
      const endArrow = extractBalancedDelim(code, startIdx, "(", ")");
      if (endArrow !== -1 && endArrow < scanEnd) {
        afterParams = endArrow + 1;
      }
    } else if (/[A-Za-z_$]/.test(code[startIdx])) {
      let k = startIdx + 1;
      while (k < scanEnd && /[A-Za-z0-9_$]/.test(code[k])) k++;
      afterParams = k;
    }
    if (afterParams !== -1) {
      let k = afterParams;
      while (k < scanEnd && /\s/.test(code[k])) k++;
      if (code[k] === "=" && code[k + 1] === ">") {
        k += 2;
        while (k < scanEnd && /\s/.test(code[k])) k++;
        if (k < scanEnd && code[k] === "(") {
          k++;
          while (k < scanEnd && /\s/.test(code[k])) k++;
        }
        if (k < scanEnd && code[k] === "{") return k;
      }
    }
    return -1;
  };

  let braceIdx = matchObjOrArrow(p);
  if (braceIdx === -1) {
    const commaIdx = findTopLevelComma(code, p, scanEnd);
    if (commaIdx !== -1) {
      let q = commaIdx + 1;
      while (q < scanEnd && /\s/.test(code[q])) q++;
      braceIdx = matchObjOrArrow(q);
    }
  }
  return { braceIdx, closeCall };
}

function findStyleCallObjectOpenIdx(code, isVanillaExtract, scanAngles = null) {
  let foundIdx = -1;
  iterStyleCallArgOpenParens(code, isVanillaExtract, (pos) => {
    const { braceIdx, closeCall } = findStyleCallObjectBraceIdx(code, pos);
    if (braceIdx !== -1) {
      foundIdx = pos;
      return { stop: true };
    }
    if (closeCall === -1) return { stop: true };
    return { nextEnd: closeCall + 1 };
  }, scanAngles);
  return foundIdx;
}

function hasStyleCallObject(code, isVanillaExtract, scanAngles = null) {
  return findStyleCallObjectOpenIdx(code, isVanillaExtract, scanAngles) !== -1;
}

function findStyledTemplateStart(code, scanAngles = null) {
  if (!code) return -1;
  const jsxStyleMatch = /<style\s+jsx(?:\s+global)?\s*>\s*\{\s*`/.exec(code);
  if (jsxStyleMatch) return jsxStyleMatch.index + jsxStyleMatch[0].length - 1;
  const getAngles = scanAngles || createAngleScanner(code);
  let lastStyledEnd = -1;
  for (const m of code.matchAll(/\b(?:styled(?:\.[A-Za-z0-9_$]+)?|css|createGlobalStyle|keyframes|injectGlobal)\b/g)) {
    if (m.index < lastStyledEnd) continue;
    let pos = skipOptionalAngles(code, m.index + m[0].length, getAngles);
    if (pos === -1) continue;
    if (m[0] === "styled") {
      while (pos < code.length && /\s/.test(code[pos])) pos++;
      if (code[pos] === "(") {
        const endStyled = extractBalancedDelim(code, pos, "(", ")");
        if (endStyled === -1) break;
        pos = skipOptionalAngles(code, endStyled + 1, getAngles);
        if (pos === -1) continue;
      }
    }
    while (pos < code.length && /\s/.test(code[pos])) pos++;
    if (pos > m.index + m[0].length) lastStyledEnd = pos;
    if (code[pos] === "`") return pos;
  }
  return -1;
}

function sliceStyledTemplateText(code, scanAngles = null, knownBtStart = -1) {
  const btStart = knownBtStart !== -1 ? knownBtStart : findStyledTemplateStart(code, scanAngles);
  if (btStart === -1) return code;
  const stack = [{ type: "tpl" }];
  let quote = null;
  let i = btStart + 1;
  for (; i < code.length; i++) {
    const ch = code[i];
    const top = stack[stack.length - 1];
    if (top && top.type === "tpl") {
      if (ch === "\\" && i + 1 < code.length) {
        i++;
        continue;
      }
      if (ch === "$" && code[i + 1] === "{") {
        stack.push({ type: "expr", depth: 1 });
        i++;
        continue;
      }
      if (ch === "`") {
        stack.pop();
        if (stack.length === 0) break;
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
      stack.push({ type: "tpl" });
    } else if (top && top.type === "expr") {
      if (ch === "{") top.depth++;
      else if (ch === "}") {
        top.depth--;
        if (top.depth === 0) stack.pop();
      }
    }
  }
  return code.slice(btStart + 1, i);
}

function hasStyledTemplateLiteral(code, scanAngles = null) {
  return findStyledTemplateStart(code, scanAngles) !== -1;
}

function advanceStyleGenericOnLine(code, st, startIdx = 0) {
  let sawTopNonWs = false;
  for (let i = startIdx; i < code.length; i++) {
    const consumed = stepJsStringOrTpl(code, i, st);
    if (consumed !== -1) {
      if (st.braceDepth === 0 && st.parenDepth === 0 && st.bracketDepth === 0) sawTopNonWs = true;
      i = consumed;
      continue;
    }
    const ch = code[i];
    const atTop = st.braceDepth === 0 && st.parenDepth === 0 && st.bracketDepth === 0;
    if (atTop && !sawTopNonWs && !/\s/.test(ch)) {
      sawTopNonWs = true;
      if (/^(?:const|let|var|export|import|function|return)\b/.test(code.slice(i, i + 10))) {
        return { status: "aborted", idx: i };
      }
    }
    if (ch === "=" && code[i + 1] === ">") {
      i++;
      continue;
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
    } else if (ch === ";" && atTop) {
      return { status: "aborted", idx: i };
    } else if (ch === "<") {
      st.angleDepth++;
    } else if (ch === ">") {
      st.angleDepth--;
      if (st.angleDepth === 0) return { status: "closed", idx: i };
    }
  }
  return { status: "pending", idx: code.length };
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
    const kind =
      head === "createGlobalStyle" || head === "keyframes" || head === "injectGlobal"
        ? "tpl"
        : head === "css" || head === "styled" || head.startsWith("styled.")
        ? "both"
        : "call";

    const tryPendingAt = (ltIdx) => {
      const st = { kind, angleDepth: 0, parenDepth: 0, braceDepth: 0, bracketDepth: 0, quote: null, tplStack: [] };
      return { st, res: advanceStyleGenericOnLine(code, st, ltIdx) };
    };

    let p = i + head.length;
    while (p < code.length && /\s/.test(code[p])) p++;
    if (code[p] === "<") {
      const endAng = getAngles(p);
      if (endAng === -1) {
        const { st, res } = tryPendingAt(p);
        if (res.status === "pending") return st;
        if (res.status === "aborted") {
          i = res.idx;
          continue;
        }
      } else {
        p = endAng + 1;
        while (p < code.length && /\s/.test(code[p])) p++;
      }
    }
    if (head === "styled" && code[p] === "(") {
      const endStyled = extractBalancedDelim(code, p, "(", ")");
      if (endStyled === -1) return null;
      p = endStyled + 1;
      while (p < code.length && /\s/.test(code[p])) p++;
      if (code[p] === "<") {
        const endAng = getAngles(p);
        if (endAng === -1) {
          const { st, res } = tryPendingAt(p);
          if (res.status === "pending") return st;
          if (res.status === "aborted") {
            i = res.idx;
            continue;
          }
        } else {
          i = endAng;
          continue;
        }
      }
    }
    i = Math.max(i, p - 1);
  }
  return null;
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

    const inStyledExpr = inStyledTemplate && styledTplStack[styledTplStack.length - 1]?.type === "expr";
    const isCssCommentMode = fileMeta.isStylesheet || inStyleTag || (inStyledTemplate && !inStyledExpr);
    const code = stripLineComments(raw, commentState, isCssCommentMode, inStyledTemplate && !inStyledExpr);
    const scanAngles = createAngleScanner(code);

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
      const genRes = advanceStyleGenericOnLine(code, pendingStyleGeneric, 0);
      if (genRes.status === "closed") {
        const closedKind = pendingStyleGeneric.kind;
        pendingStyleGeneric = null;
        let pos = genRes.idx + 1;
        while (pos < code.length && /\s/.test(code[pos])) pos++;
        if ((closedKind === "tpl" || closedKind === "both") && code[pos] === "`") {
          resolvedStyledTplStartIdx = pos;
        } else if ((closedKind === "call" || closedKind === "both") && code[pos] === "(") {
          const { braceIdx } = findStyleCallObjectBraceIdx(code, pos);
          if (braceIdx !== -1) resolvedStyleCallOpenIdx = pos;
        }
        detectGenericFromIdx = genRes.idx + 1;
      } else if (genRes.status === "aborted") {
        pendingStyleGeneric = null;
        detectGenericFromIdx = genRes.idx + 1;
      }
    }

    // Track explicit JS style contexts on current line
    const opensInlineStyleObj = /\b(?:style|sx|css)\s*=\s*\{\s*\{/.test(code) || /:style\s*=\s*["']\s*\{/.test(code);
    const styleCallOpenIdx =
      resolvedStyleCallOpenIdx !== -1
        ? resolvedStyleCallOpenIdx
        : findStyleCallObjectOpenIdx(code, fileMeta.isVanillaExtractFile, scanAngles);
    const opensStyleCallObj = styleCallOpenIdx !== -1;
    const btIdxForLine = resolvedStyledTplStartIdx !== -1 ? resolvedStyledTplStartIdx : findStyledTemplateStart(code, scanAngles);
    const opensStyledTpl = btIdxForLine !== -1;

    let tplCommentState = null;
    let strippedTplCss = code;
    if (opensStyledTpl && !inStyledTemplate) {
      const rawTplBody = sliceStyledTemplateText(code, scanAngles, btIdxForLine);
      tplCommentState = { inBlockComment: false, inMarkupComment: false, markupCommentKind: null };
      strippedTplCss = stripLineComments(rawTplBody, tplCommentState, true, true);
    }

    const opensClassAttr = !inStyleTag && !fileMeta.isStylesheet && /\b(?:className|class|:class)\s*=\s*\{/.test(code);
    const isLineOpeningTag = !inStyleTag && !fileMeta.isStylesheet && hasStructuralMarkupTagDiff(code, scanAngles);
    const inTagForLine =
      (jsxTagState.inOpenTag && jsxTagState.braceDepth === 0 && !jsxTagState.quote && jsxTagState.tplStack.length === 0) ||
      isLineOpeningTag;

    const cssModeForLine =
      fileMeta.isStylesheet ||
      inStyleTag ||
      inStyledTemplate ||
      opensStyledTpl ||
      (fileMeta.isMarkupFile &&
        !inScriptTag &&
        !inTagForLine &&
        /^\s*(?:--[A-Za-z0-9_-]+|[a-z]+(?:-[a-z]+)*)\s*:\s*[^;{}]+;\s*$/.test(code));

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
        !/^["']|^(?:[A-Z][A-Za-z0-9_]*)$|[|&]|=>/.test(cssDeclMatch[2].trim())
    );

    if (isChanged && code.trim()) {
      const cssDecls = [];
      if (cssModeForLine || cssDeclLookahead) {
        const cssSlice = opensStyledTpl && !inStyledTemplate ? strippedTplCss : code;
        cssDecls.push(...extractCssDeclsFromCssText(cssSlice, fileMeta.isSassIndented));
      }
      if (objStyleModeForLine) {
        const extraCallParens = resolvedStyleCallOpenIdx !== -1 ? [resolvedStyleCallOpenIdx] : null;
        cssDecls.push(...extractCssDeclsFromJsStyleObjText(code, 0, fileMeta.isVanillaExtractFile, scanAngles, extraCallParens));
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
    if (opensInlineStyleObj) {
      // Inline style={{ ... }} might open & close on the same line
      const inlineObjMatch = /\b(?:style|sx|css)\s*=\s*\{\s*\{|:style\s*=\s*["']\s*\{/.exec(code);
      const subIdx = inlineObjMatch ? code.indexOf("{", inlineObjMatch.index) : -1;
      const subDelta = subIdx !== -1 ? countBraceDelta(code.slice(subIdx)) : bDelta;
      inInlineStyleObjDepth = Math.max(0, inInlineStyleObjDepth + subDelta);
    } else if (inInlineStyleObjDepth > 0) {
      inInlineStyleObjDepth = Math.max(0, inInlineStyleObjDepth + bDelta);
    }

    if (opensStyleCallObj) {
      const subIdx = styleCallOpenIdx;
      const subDelta = subIdx !== -1 ? countBraceDelta(code.slice(subIdx)) : bDelta;
      inStyleCallObjDepth = Math.max(0, inStyleCallObjDepth + subDelta);
    } else if (inStyleCallObjDepth > 0) {
      inStyleCallObjDepth = Math.max(0, inStyleCallObjDepth + bDelta);
    }

    if (inStyledTemplate || styledTplStack.length > 0) {
      inStyledTemplate = advanceTemplateState(code, styledTplStack);
    } else if (opensStyledTpl) {
      styledTplStack.length = 0;
      inStyledTemplate = btIdxForLine !== -1 ? advanceTemplateState(code.slice(btIdxForLine), styledTplStack) : true;
      if (inStyledTemplate && tplCommentState?.inBlockComment) {
        commentState.inBlockComment = true;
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
