#!/usr/bin/env node
/**
 * DSAF — Static Visual-Impact Diff Classifier (`classify-visual-diff`).
 * Pure zero-dependency unified `git diff` parser across CSS/SCSS/SASS/LESS,
 * Tailwind, CSS-in-JS, StyleX, JSX/TSX, Vue, Svelte, HTML, DESIGN.md & DTCG tokens.
 * Classifies PR/branch diffs into `"logic-only"`, `"appearance-only"`, or
 * `"interaction-affecting"` to scope heavy browser runtime probes cleanly.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { assertWritableOutputFile, errorExitCode, escMdProseCell, escMdProseInline, formatMdCodeSpan, isDirectCliEntry, runSafeGit, writeValidatedOutputFile } from "./ci-report.mjs";
import { safeErr } from "./term-safe.mjs";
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
  const tokens = [];
  let i = 0;
  while (i < rest.length && tokens.length < 2) {
    while (i < rest.length && rest[i] === " ") i++;
    if (i >= rest.length) break;
    if (rest[i] === '"') {
      let end = i + 1;
      while (end < rest.length) {
        if (rest[end] === "\\") {
          end += 2;
          continue;
        }
        if (rest[end] === '"') {
          end++;
          break;
        }
        end++;
      }
      tokens.push(unquoteGitPath(rest.slice(i, end)));
      i = end;
    } else {
      break;
    }
  }
  if (tokens.length === 2) {
    return {
      oldPath: stripDiffPrefix(tokens[0], "a"),
      newPath: stripDiffPrefix(tokens[1], "b"),
    };
  }
  const midMatch = /^(a|i|c|o)\/(.+?)\s+(b|w)\/\2$/.exec(rest);
  if (midMatch) {
    const p = normalizePosixPath(midMatch[2]);
    return { oldPath: p, newPath: p };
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
  if (s.startsWith('"')) return unquoteGitPath(s);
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
      if (!currentFile && nextLine.startsWith("+++ ")) {
        currentFile = {
          path: "",
          oldPath: rawOld === "/dev/null" ? "" : stripDiffPrefix(rawOld, "a"),
          status: rawOld === "/dev/null" ? "added" : "modified",
          isBinary: false,
          hunks: [],
        };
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

/**
 * Parses `git diff --unified=0` output into Map<newPath, Set<addedOrModifiedLine>>. Hunk bodies are consumed by count,
 * so a content line that looks like a header ("+++ b/x") is never read as one. CR before LF is ignored.
 */
export function parseAddedLines(patchText) {
  const out = new Map();
  const lines = String(patchText ?? "").split("\n");
  let cur = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, "");
    if (line.startsWith("diff --git ")) {
      cur = null;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const rest = line.slice(4);
      if (rest === "/dev/null") {
        cur = null;
      } else {
        const p = unquoteGitPath(rest.replace(/\t$/, ""));
        cur = p.startsWith("b/") ? p.slice(2) : p;
        if (!out.has(cur)) out.set(cur, new Set());
      }
      continue;
    }
    const hm = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hm) {
      const oldCount = hm[1] === undefined ? 1 : Number(hm[1]);
      const start = Number(hm[2]);
      const count = hm[3] === undefined ? 1 : Number(hm[3]);
      if (cur !== null) for (let n = start; n < start + count; n++) out.get(cur).add(n);
      // Skip the hunk body: oldCount "-" lines, count "+" lines, plus any "\ No newline" markers.
      let left = oldCount + count;
      while (left > 0 && i + 1 < lines.length) {
        i++;
        if (!lines[i].startsWith("\\")) left--;
      }
    }
  }
  return out;
}

/**
 * Lines added or modified since `baseRef`, for `--changed-lines`. Compares the merge base of `baseRef` and HEAD with the
 * working tree (committed, staged and unstaged changes) plus untracked files, all under `dir`. Five git calls per run.
 * Returns { baseRef, mergeBase, files: Map<posixPathRelativeToDir, { status, from?, lines: Set<number> | "all" }> }.
 * Throws (exit 2) when `dir` is not in a git work tree, the ref is unknown, or no merge base is reachable (shallow clone).
 */
export function gitChangedLines(dir, baseRef) {
  const rootAbs = resolve(String(dir || "."));
  if (!existsSync(rootAbs) || !statSync(rootAbs).isDirectory()) {
    throw new Error(`--changed-lines: target directory not found: ${rootAbs}`);
  }
  const ref = String(baseRef ?? "").trim();
  if (!ref || ref.startsWith("-") || ref.includes("\0") || /\s/.test(ref)) {
    throw new Error(`Invalid --changed-lines ref: ${JSON.stringify(String(baseRef ?? ""))}`);
  }
  const git = (args, what) => {
    const res = runSafeGit(rootAbs, ["-c", "core.quotePath=false", ...args], { maxBuffer: 256 * 1024 * 1024 });
    if (res.error) throw new Error(`--changed-lines ${ref}: failed to run git (${safeErr(res.error)})`);
    return { ok: res.status === 0, out: String(res.stdout || ""), err: String(res.stderr || res.stdout || "").trim() };
  };
  const top = git(["rev-parse", "--show-toplevel"]);
  if (!top.ok) {
    throw new Error(`--changed-lines ${ref}: the target is not inside a git work tree (${safeErr(top.err) || "git rev-parse failed"}). Run it from a git checkout or drop --changed-lines.`);
  }
  const mb = git(["merge-base", ref, "HEAD"]);
  if (!mb.ok) {
    const known = git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).ok;
    const shallow = git(["rev-parse", "--is-shallow-repository"]).out.trim() === "true";
    if (!known) {
      throw new Error(`--changed-lines ${ref}: unknown git ref (not a commit in this repository${shallow ? "; the clone is shallow, fetch the base branch first" : ""}).`);
    }
    throw new Error(
      `--changed-lines ${ref}: no merge base between '${ref}' and HEAD${shallow ? " (the clone is shallow: fetch full history, for example actions/checkout with fetch-depth: 0)" : ""}.`
    );
  }
  const mergeBase = mb.out.trim();
  // runSafeGit only injects these when "diff" is the first argument; here "-c core.quotePath=false" comes first.
  const diffArgs = ["diff", "--no-ext-diff", "--no-textconv", "--relative", "--no-color", "-M", "--src-prefix=a/", "--dst-prefix=b/", mergeBase];
  const ns = git([...diffArgs.slice(0, 1), "-z", "--name-status", ...diffArgs.slice(1), "--", "."]);
  if (!ns.ok) throw new Error(`--changed-lines ${ref}: git diff failed (${safeErr(ns.err)})`);
  const patch = git([...diffArgs, "--unified=0", "--", "."]);
  if (!patch.ok) throw new Error(`--changed-lines ${ref}: git diff failed (${safeErr(patch.err)})`);
  const untracked = git(["ls-files", "--others", "--exclude-standard", "-z", "--", "."]);
  if (!untracked.ok) throw new Error(`--changed-lines ${ref}: git ls-files failed (${safeErr(untracked.err)})`);

  const added = parseAddedLines(patch.out);
  const files = new Map();
  const tok = ns.out.split("\0");
  for (let i = 0; i < tok.length; ) {
    const st = tok[i];
    if (!st) {
      i++;
      continue;
    }
    const code = st[0];
    if (code === "R" || code === "C") {
      const from = tok[i + 1];
      const to = tok[i + 2];
      i += 3;
      if (to) files.set(to, { status: code === "R" ? "renamed" : "copied", from, lines: code === "C" ? "all" : added.get(to) || new Set() });
      continue;
    }
    const p = tok[i + 1];
    i += 2;
    if (!p || code === "D") continue;
    if (code === "A" || code === "U") files.set(p, { status: code === "A" ? "added" : "unmerged", lines: "all" });
    else files.set(p, { status: "modified", lines: added.get(p) || new Set() });
  }
  for (const p of untracked.out.split("\0")) if (p) files.set(p, { status: "untracked", lines: "all" });
  return { baseRef: ref, mergeBase, files };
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

function stripLineComments(rawLine, state, isCssMode) {
  const s = String(rawLine || "");
  let out = "";
  let quote = null;
  let urlDepth = 0;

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

    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < s.length) {
        out += s[++i];
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }

    if (isCssMode && urlDepth === 0 && /(?:^|[\s:,(])url\s*\($/i.test(s.slice(Math.max(0, i - 6), i + 1))) {
      urlDepth = 1;
      out += ch;
      continue;
    }
    if (urlDepth > 0) {
      out += ch;
      if (ch === "(") urlDepth++;
      else if (ch === ")") urlDepth--;
      continue;
    }

    if (ch === '"' || ch === "'" || (!isCssMode && ch === "`")) {
      quote = ch;
      out += ch;
      continue;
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
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/^ms-/, "-ms-")
    .toLowerCase();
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

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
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
    if (ch === "#" && s[i + 1] === "{") {
      interpDepth++;
      cur += "#{";
      i++;
      continue;
    }
    if (interpDepth > 0) {
      cur += ch;
      if (ch === "{") interpDepth++;
      else if (ch === "}") interpDepth--;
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
    if (!/^--[A-Za-z0-9_-]+$|^[A-Za-z][A-Za-z0-9-]*$/.test(rawProp)) continue;
    const prop = rawProp.toLowerCase();
    if (CSS_PSEUDO_SELECTOR_NAMES.has(prop)) continue;
    if (!rawVal) {
      if (isKnownCssPropertyName(prop)) {
        out.push({ prop, value: "" });
      }
      continue;
    }
    if (TS_TYPE_VALUE_RE.test(rawVal)) continue;
    if (!cand.terminated && !allowMissingSemicolon && !isKnownCssPropertyName(prop)) continue;
    out.push({ prop, value: rawVal });
  }
  return out;
}

function stripStyleFactoryPrefix(text) {
  const callRe = /(?:stylex\.create|css|makeStyles|createStyles|styleVariants|globalStyle|styled(?:\.[A-Za-z0-9_$]+|\([^(){}\n]{0,120}\)))[ \t]*\(/g;
  const calls = [];
  for (const m of text.matchAll(callRe)) {
    calls.push(m.index + m[0].length);
  }
  if (calls.length === 0) return text;
  let ci = 0;
  let prevSegHasCall = false;
  let curSegHasCall = false;
  let wsSinceComma = false;
  for (let i = 0; i < text.length; i++) {
    while (ci < calls.length && calls[ci] <= i) {
      curSegHasCall = true;
      wsSinceComma = false;
      ci++;
    }
    const ch = text[i];
    if (ch === "{") {
      if (curSegHasCall || (prevSegHasCall && wsSinceComma)) {
        return text.slice(i + 1);
      }
    } else if (ch === ",") {
      prevSegHasCall = curSegHasCall;
      curSegHasCall = false;
      wsSinceComma = true;
    } else if (wsSinceComma && ch !== " " && ch !== "\t" && ch !== "\r" && ch !== "\n") {
      wsSinceComma = false;
    }
  }
  return text;
}

function extractCssDeclsFromJsStyleObjText(rawObjLine) {
  const out = [];
  let text = String(rawObjLine || "").trim();
  if (!text) return out;

  // Strip surrounding inline wrappers if present on the same line (strictly O(N))
  if (text.includes("{")) {
    const styleM = /style[ \t]*=[ \t]*\{[ \t]*\{/i.exec(text);
    if (styleM) text = text.slice(styleM.index + styleM[0].length);
    const sxM = /sx[ \t]*=[ \t]*\{[ \t]*\{/i.exec(text);
    if (sxM) text = text.slice(sxM.index + sxM[0].length);
    const vueM = /:style[ \t]*=[ \t]*["'][ \t]*\{/i.exec(text);
    if (vueM) text = text.slice(vueM.index + vueM[0].length);
    text = stripStyleFactoryPrefix(text);
  }
  if (text.includes("}")) {
    text = text
      .replace(/\}[ \t]*\}[ \t]*(?:\/?>[^\n]*)?$/, "")
      .replace(/\}[ \t]*\)[ \t]*;?[ \t]*$/, "");
  }
  text = text.trim();

  if (!text) return out;
  const entries = splitTopLevelByChar(text, ",");
  for (const rawEntry of entries) {
    const entry = rawEntry.trim().replace(/^\{+/, "").replace(/\}+$/, "").trim();
    if (!entry || entry.startsWith("...")) continue;
    const colonIdx = entry.indexOf(":");
    if (colonIdx <= 0) continue;
    let rawKey = entry.slice(0, colonIdx).trim();
    const rawVal = entry.slice(colonIdx + 1).trim();
    if ((rawKey.startsWith('"') && rawKey.endsWith('"')) || (rawKey.startsWith("'") && rawKey.endsWith("'"))) {
      rawKey = rawKey.slice(1, -1).trim();
    }
    if (!/^--[A-Za-z0-9_-]+$|^[A-Za-z_$][A-Za-z0-9_$-]*$/.test(rawKey)) continue;
    const prop = rawKey.startsWith("--") ? rawKey.toLowerCase() : camelToKebab(rawKey);
    if (!isKnownCssPropertyName(prop)) continue;
    if (rawVal.startsWith("{")) {
      // Nested wrapper (unless prop itself is a StyleX conditional CSS property like `color: { default: ... }`)
      if (!INTERACTION_AFFECTING_PROPERTIES.has(prop) && !APPEARANCE_ONLY_PROPERTIES.has(prop)) continue;
    }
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
  // Strip variant prefixes like hover:, focus-visible:, md:, dark:, and leading !
  const parts = tok.split(":");
  let core = parts[parts.length - 1];
  if (core.startsWith("!")) core = core.slice(1);
  if (!core) return null;

  if (/^pointer-events-(?:none|auto)$/.test(core)) return { token: tok, property: "pointer-events" };
  if (/^cursor-[a-z-]+(?:\[[^\]]+\])?$/.test(core)) return { token: tok, property: "cursor" };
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
  for (let i = openIdx; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === "\\" && i + 1 < str.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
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
  const pushFromStringExpr = (expr) => {
    for (const sm of expr.matchAll(/(?:"([^"]*)"|'([^']*)'|`([^`]*)`)/g)) {
      const inner = (sm[1] ?? sm[2] ?? sm[3] ?? "").replace(/\$\{[^}]*\}/g, " ");
      for (const tok of inner.split(/\s+/)) if (tok) tokens.push(tok);
    }
  };

  // Match className="..." / class="..." / :class="..." / className={...} (with balanced braces)
  const attrHeadRe = /(?:^|[\s<])(?:className|class|:class|v-bind:class)\s*=\s*/g;
  for (const m of line.matchAll(attrHeadRe)) {
    const valStart = m.index + m[0].length;
    const ch = line[valStart];
    if (ch === '"' || ch === "'") {
      const endQ = line.indexOf(ch, valStart + 1);
      const raw = endQ !== -1 ? line.slice(valStart + 1, endQ) : line.slice(valStart + 1);
      for (const tok of raw.split(/\s+/)) if (tok) tokens.push(tok);
      if (endQ === -1) break;
    } else if (ch === "{") {
      const closeIdx = extractBalancedDelim(line, valStart, "{", "}");
      const innerExpr = closeIdx !== -1 ? line.slice(valStart + 1, closeIdx) : line.slice(valStart + 1);
      pushFromStringExpr(innerExpr);
      if (closeIdx === -1) break;
    }
  }

  const helperRe = /\b(?:cn|clsx|classnames|twMerge|cva)\s*\(/g;
  for (const m of line.matchAll(helperRe)) {
    const openParen = m.index + m[0].length - 1;
    const closeParen = extractBalancedDelim(line, openParen, "(", ")");
    const innerArgs = closeParen !== -1 ? line.slice(openParen + 1, closeParen) : line.slice(openParen + 1);
    pushFromStringExpr(innerArgs);
    if (closeParen === -1) break;
  }

  const applyRe = /@apply\s+([^;{}]+)/g;
  for (const m of line.matchAll(applyRe)) {
    for (const tok of m[1].split(/\s+/)) if (tok && !tok.startsWith("!")) tokens.push(tok);
  }
  for (const m of line.matchAll(/\bclass:([^\s=/>]+)/g)) {
    tokens.push(m[1]);
  }
  if (inClassAttr && tokens.length === 0) {
    const clean = line.trim().replace(/^["'`]|["'`,]$/g, "");
    if (clean && !/[=<>(){};]/.test(clean)) {
      for (const tok of clean.split(/\s+/)) if (tok) tokens.push(tok);
    }
  }
  return tokens;
}

function hasStructuralMarkupTagDiff(line) {
  const tagRe = /(?:^|[\s(=:?,\[{!>&|])(<\/?(?:[a-z][a-z0-9-]*|[A-Z][A-Za-z0-9_.]*)(?=[\s/>])|<\/?>)/g;
  for (const m of line.matchAll(tagRe)) {
    const after = line.slice(m.index + m[0].length);
    // Reject TypeScript generic arrows like `<T extends Foo>` or `<T>(x: T) =>`
    if (/^<[A-Z][A-Za-z0-9_]*$/.test(m[1])) {
      if (/^\s+extends\b/.test(after) || /^>\s*\(/.test(after)) continue;
    }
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

function extractInteractionAttrsOnTag(line, startsInOpenTag = false) {
  const attrs = [];
  const s = String(line || "");
  let i = 0;
  let inTag = startsInOpenTag;
  let seenTagName = startsInOpenTag;

  while (i < s.length) {
    if (!inTag) {
      if (s[i] === "<" && i + 1 < s.length && /[A-Za-z]/.test(s[i + 1])) {
        const prev = i > 0 ? s[i - 1] : " ";
        if (/(?:^|[\s(=:?,\[{!>&|])/.test(prev)) {
          inTag = true;
          seenTagName = false;
          i++;
          continue;
        }
      }
      i++;
      continue;
    }

    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;

    if (!seenTagName) {
      while (i < s.length && /[A-Za-z0-9_.-]/.test(s[i])) i++;
      seenTagName = true;
      continue;
    }

    if (s[i] === ">" || (s[i] === "/" && s[i + 1] === ">")) {
      inTag = false;
      seenTagName = false;
      i += s[i] === "/" ? 2 : 1;
      continue;
    }

    if (s[i] === "{") {
      // Spread attribute like {...props}
      const closeB = extractBalancedDelim(s, i, "{", "}");
      i = closeB !== -1 ? closeB + 1 : s.length;
      continue;
    }

    if (!/[A-Za-z_:]/.test(s[i])) {
      i++;
      continue;
    }

    const nameStart = i;
    while (i < s.length && /[A-Za-z0-9_.:-]/.test(s[i])) i++;
    const rawAttrName = s.slice(nameStart, i);

    let wsPos = i;
    while (wsPos < s.length && /\s/.test(s[wsPos])) wsPos++;
    let rawVal = "true";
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
        rawVal = s.slice(valPos + 1, endQ);
        i = Math.min(s.length, endQ + 1);
      } else if (vc === "{") {
        const closeB = extractBalancedDelim(s, valPos, "{", "}");
        rawVal = closeB !== -1 ? s.slice(valPos + 1, closeB).trim() : s.slice(valPos + 1).trim();
        i = closeB !== -1 ? closeB + 1 : s.length;
      } else {
        const bareStart = valPos;
        while (valPos < s.length && !/[\s/>]/.test(s[valPos])) valPos++;
        rawVal = s.slice(bareStart, valPos);
        i = valPos;
      }
    } else {
      i = wsPos;
    }

    const normName = rawAttrName.replace(/^(?::|v-bind:)/, "").toLowerCase();
    if (normName === "disabled" || normName === "tabindex" || normName === "aria-hidden") {
      attrs.push({ property: normName, raw: `${normName}=${rawVal}`, value: rawVal });
    }
  }
  return attrs;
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

function countTemplateBacktickToggle(line, currentlyInTpl) {
  let inTpl = currentlyInTpl;
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inTpl) {
      if (ch === "\\" && i + 1 < line.length) {
        i++;
        continue;
      }
      if (ch === "`") {
        inTpl = false;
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
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "`") inTpl = true;
  }
  return inTpl;
}

const STYLE_CALL_HEAD_RE = /\b(?:stylex\.create|css|makeStyles|createStyles|styleVariants|globalStyle|styled(?:\.[A-Za-z0-9_$]+)?)\s*(?=\()/g;

function skipStyledBaseParenEnd(str, startIdx) {
  let i = startIdx;
  while (i < str.length && (str[i] === " " || str[i] === "\t")) i++;
  if (str[i] !== "(") return -1;
  return extractBalancedDelim(str, i, "(", ")");
}

function hasStyleCallHeader(text, isVanillaExtract) {
  if (!text) return false;
  if (isVanillaExtract && /\bstyle\s*\(/.test(text)) return true;
  for (const m of text.matchAll(STYLE_CALL_HEAD_RE)) {
    const head = m[0];
    let pos = m.index + head.length;
    if (/^styled\s*$/.test(head)) {
      const afterStyled = skipStyledBaseParenEnd(text, pos);
      if (afterStyled === -1) break;
      pos = afterStyled + 1;
    }
    while (pos < text.length && /\s/.test(text[pos])) pos++;
    if (text[pos] === "(") return true;
  }
  return false;
}

function hasStyleCallObject(code, isVanillaExtract) {
  if (!code) return false;
  if (isVanillaExtract && /\bstyle\s*\(\s*\{/.test(code)) return true;
  for (const m of code.matchAll(STYLE_CALL_HEAD_RE)) {
    const head = m[0];
    let pos = m.index + head.length;
    if (/^styled\s*$/.test(head)) {
      const afterStyled = skipStyledBaseParenEnd(code, pos);
      if (afterStyled === -1) break;
      pos = afterStyled + 1;
    }
    while (pos < code.length && /\s/.test(code[pos])) pos++;
    if (code[pos] !== "(") continue;
    pos++;
    while (pos < code.length && /\s/.test(code[pos])) pos++;
    if (code[pos] === "{") return true;
    const commaIdx = code.indexOf(",", pos);
    if (commaIdx === -1) break;
    let q = commaIdx + 1;
    while (q < code.length && /\s/.test(code[q])) q++;
    if (code[q] === "{") return true;
  }
  return false;
}

function hasStyledTemplateLiteral(code) {
  if (!code) return false;
  if (/<style\s+jsx(?:\s+global)?\s*>\s*\{\s*`/.test(code)) return true;
  for (const m of code.matchAll(/\b(?:styled(?:\.[A-Za-z0-9_$]+)?|css|createGlobalStyle|keyframes|injectGlobal)\b/g)) {
    let pos = m.index + m[0].length;
    if (m[0] === "styled") {
      while (pos < code.length && /\s/.test(code[pos])) pos++;
      if (code[pos] === "(") {
        const endStyled = extractBalancedDelim(code, pos, "(", ")");
        if (endStyled === -1) break;
        pos = endStyled + 1;
      }
    }
    while (pos < code.length && /\s/.test(code[pos])) pos++;
    if (code[pos] === "`") return true;
  }
  return false;
}

function analyzeStream(streamLines, fileMeta, hunkContext) {
  const commentState = { inBlockComment: false, inMarkupComment: false, markupCommentKind: null };
  let inStyleTag = fileMeta.isStylesheet || (fileMeta.isMarkupFile && /<style\b/i.test(hunkContext));
  let inScriptTag = false;
  let inDesignMdCssFence = false;
  let inInlineStyleObjDepth = 0;
  let inStyleCallObjDepth = 0;
  let inStyledTemplate = false;
  let inJsxOpenTag = false;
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

    const code = stripLineComments(raw, commentState, fileMeta.isStylesheet || inStyleTag || inStyledTemplate);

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

    // Track explicit JS style contexts on current line
    const opensInlineStyleObj = /\b(?:style|sx)\s*=\s*\{\s*\{/.test(code) || /:style\s*=\s*["']\s*\{/.test(code);
    const opensStyleCallObj = hasStyleCallObject(code, fileMeta.isVanillaExtractFile);
    const opensStyledTpl = hasStyledTemplateLiteral(code);

    const opensClassAttr = !inStyleTag && !fileMeta.isStylesheet && /\b(?:className|class|:class)\s*=\s*\{/.test(code);
    const isLineOpeningTag = !inStyleTag && !fileMeta.isStylesheet && hasStructuralMarkupTagDiff(code);
    const inTagForLine = inJsxOpenTag || isLineOpeningTag;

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
        cssDecls.push(...extractCssDeclsFromCssText(code, fileMeta.isSassIndented));
      }
      if (objStyleModeForLine) {
        cssDecls.push(...extractCssDeclsFromJsStyleObjText(code));
      }
      if (!fileMeta.isStylesheet && !inStyleTag) {
        cssDecls.push(...extractInlineHtmlStyleDecls(code));
      }

      const tokenRefs = findTokenRefsOnLine(code, fileMeta);
      const classSignal = hasClassEditSignal(code) || inClassAttrBraceDepth > 0;
      const twTokens = classSignal ? extractTailwindClassTokens(code, inClassAttrBraceDepth > 0) : [];
      const interactionTw = twTokens.map(classifyTailwindToken).filter(Boolean);
      const interactionAttrs = inTagForLine ? extractInteractionAttrsOnTag(code, inJsxOpenTag) : [];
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
      const subIdx = code.search(/\b(?:style|sx)\s*=\s*\{\s*\{|:style\s*=\s*["']\s*\{/);
      const subDelta = countBraceDelta(code.slice(subIdx));
      inInlineStyleObjDepth = Math.max(0, inInlineStyleObjDepth + subDelta);
    } else if (inInlineStyleObjDepth > 0) {
      inInlineStyleObjDepth = Math.max(0, inInlineStyleObjDepth + bDelta);
    }

    if (opensStyleCallObj) {
      const subIdx = code.search(/\b(?:stylex\.create|css|makeStyles|createStyles|styleVariants|globalStyle|style|styled(?:\.[A-Za-z0-9_$]+|\([^)]*\)))\s*\(/);
      const subDelta = countBraceDelta(code.slice(subIdx));
      inStyleCallObjDepth = Math.max(0, inStyleCallObjDepth + subDelta);
    } else if (inStyleCallObjDepth > 0) {
      inStyleCallObjDepth = Math.max(0, inStyleCallObjDepth + bDelta);
    }

    if (opensStyledTpl) {
      const btIdx = code.indexOf("`");
      inStyledTemplate = btIdx !== -1 ? countTemplateBacktickToggle(code.slice(btIdx), false) : true;
    } else if (inStyledTemplate) {
      inStyledTemplate = countTemplateBacktickToggle(code, true);
    }

    if (opensClassAttr) {
      const cIdx = code.search(/\b(?:className|class|:class)\s*=\s*\{/);
      inClassAttrBraceDepth = Math.max(0, inClassAttrBraceDepth + countBraceDelta(code.slice(cIdx)));
    } else if (inClassAttrBraceDepth > 0) {
      inClassAttrBraceDepth = Math.max(0, inClassAttrBraceDepth + bDelta);
    }

    if (fileMeta.isMarkupFile || (fileMeta.isJsLikeFile && isLineOpeningTag)) {
      if (isLineOpeningTag && !/\/?>\s*$/.test(code.trim()) && !/>[^<]*$/.test(code)) {
        inJsxOpenTag = true;
      } else if (inJsxOpenTag && /\/?>/.test(code) && inInlineStyleObjDepth === 0 && inClassAttrBraceDepth === 0) {
        inJsxOpenTag = false;
      }
    }

    if (fileMeta.isMarkupFile) {
      if (/<\/style>/i.test(code)) inStyleTag = false;
      if (/<\/script>/i.test(code)) inScriptTag = false;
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
    if (fileMeta.isStyleSurface) {
      styleSurfaceFiles.push(fileMeta.path);
    }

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
        if (ev.cssDecls.length > 0) {
          cssPropertyHits.push({
            file: fileMeta.path,
            line: ev.line,
            side: ev.side,
            properties: ev.cssDecls.map((d) => d.prop),
          });
          for (const decl of ev.cssDecls) {
            if (INTERACTION_AFFECTING_PROPERTIES.has(decl.prop)) {
              interactionProperties.push({
                file: fileMeta.path,
                line: ev.line,
                side: ev.side,
                kind: "css-property",
                property: decl.prop,
                value: decl.value,
              });
              interactionAffectingReasons.push(
                `${fileMeta.path}:${ev.line} CSS property '${decl.prop}' ${ev.side}${decl.value ? ` (${decl.value})` : ""}`
              );
            } else {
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

function runSelfTest() {
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-classify-diff-test-"));
  try {
    // 1. Logic-only: pure TS/JS logic + plain JS data objects + ignored CI/scripts/test files
    const logicOnlyDiff = [
      "diff --git a/src/utils/pricing.ts b/src/utils/pricing.ts",
      "index 1111111..2222222 100644",
      "--- a/src/utils/pricing.ts",
      "+++ b/src/utils/pricing.ts",
      "@@ -10,5 +10,8 @@ export function computeTotal(price: number, qty: number) {",
      "-  return price * qty;",
      "+  const config = {",
      '+    color: "blue",',
      '+    position: "top",',
      '+    display: "USD",',
      "+    disabled: false,",
      "+  };",
      "+  return config.disabled ? 0 : price * qty;",
      " }",
      "diff --git a/src/Button.test.tsx b/src/Button.test.tsx",
      "--- a/src/Button.test.tsx",
      "+++ b/src/Button.test.tsx",
      "@@ -1,2 +1,3 @@",
      "+expect(<Button disabled />).toBeTruthy();",
      "diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml",
      "--- a/.github/workflows/ci.yml",
      "+++ b/.github/workflows/ci.yml",
      "@@ -1,2 +1,3 @@",
      "+  run: echo 'pointer-events: none'",
      "diff --git a/scripts/release.mjs b/scripts/release.mjs",
      "--- a/scripts/release.mjs",
      "+++ b/scripts/release.mjs",
      "@@ -1,2 +1,3 @@",
      "+const css = '.a { z-index: 99; }';",
      "diff --git a/src/Counter.tsx b/src/Counter.tsx",
      "--- a/src/Counter.tsx",
      "+++ b/src/Counter.tsx",
      "@@ -4,3 +4,4 @@ export function Counter() {",
      "-  const [count, setCount] = useState<number>(0);",
      "+  const [count, setCount] = useState<number>(1);",
      "+  if (count < 10) return null;",
      "diff --git a/src/Table.tsx b/src/Table.tsx",
      "--- a/src/Table.tsx",
      "+++ b/src/Table.tsx",
      "@@ -1,2 +1,7 @@ export function useTableColumns() {",
      "+  const columnMeta = {",
      '+    position: "sticky",',
      '+    display: "Currency",',
      '+    color: "neutral",',
      '+    cursor: "next-page-token",',
      "+  };",
      "+  return columnMeta;",
    ].join("\n");

    const logicRes = classifyVisualDiff(logicOnlyDiff);
    assert.equal(logicRes.schema, "dsaf-diff-classifier/1");
    assert.equal(logicRes.version, CLASSIFIER_VERSION);
    assert.equal(logicRes.bucket, "logic-only", `Expected logic-only, got ${JSON.stringify(logicRes)}`);
    assert.equal(logicRes.score, 0);
    assert.equal(logicRes.appearanceOnly, false);
    assert.deepEqual(logicRes.interactionAffectingReasons, []);
    assert.ok(logicRes.recommendedChecks.includes("skip-browser-runtime"));
    assert.deepEqual(logicRes.changedFiles, [
      "src/utils/pricing.ts",
      "src/Button.test.tsx",
      ".github/workflows/ci.yml",
      "scripts/release.mjs",
      "src/Counter.tsx",
      "src/Table.tsx",
    ]);
    assert.equal(logicRes.evidence.ignoredFiles.length, 3);

    // 2. Appearance-only: CSS/SCSS + tokens + inline style={{...}} + Tailwind className + DESIGN.md + Vue/Svelte
    const appearanceCssDiff = [
      "diff --git a/src/styles/card.scss b/src/styles/card.scss",
      "--- a/src/styles/card.scss",
      "+++ b/src/styles/card.scss",
      "@@ -1,5 +1,6 @@ .card {",
      "   padding: 16px;",
      "-  color: #111827;",
      "+  color: var(--ink-primary);",
      "+  border-radius: 12px;",
      "+  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.08);",
      "   /* pointer-events: none; comment must be ignored */",
      " }",
      "diff --git a/src/components/Badge.tsx b/src/components/Badge.tsx",
      "--- a/src/components/Badge.tsx",
      "+++ b/src/components/Badge.tsx",
      "@@ -8,3 +8,5 @@ export function Badge() {",
      '-  return <span className="flex items-center bg-blue-500 text-white rounded-md" style={{ opacity: 0.9 }}>New</span>;',
      '+  return <span className="flex items-center bg-indigo-600 text-white rounded-lg" style={{ opacity: 1 }} title="feature is disabled now">disabled</span>;',
      '+  const cls = `bg-blue-500 ${true ? "bg-indigo-600" : ""}`;',
      " }",
      "diff --git a/DESIGN.md b/DESIGN.md",
      "--- a/DESIGN.md",
      "+++ b/DESIGN.md",
      "@@ -10,2 +10,3 @@ colors:",
      "-  primary: '#1d4ed8'",
      "+  primary: '#1e40af'",
      '+  button-bg: "{colors.primary}"',
      "diff --git a/tokens/semantic.tokens.json b/tokens/semantic.tokens.json",
      "--- a/tokens/semantic.tokens.json",
      "+++ b/tokens/semantic.tokens.json",
      "@@ -3,1 +3,1 @@",
      '-  "surface": { "$value": "{colors.white}" }',
      '+  "surface": { "$value": "{colors.canvas}" }',
    ].join("\n");

    const appRes = classifyVisualDiff(appearanceCssDiff);
    assert.equal(appRes.bucket, "appearance-only", `Expected appearance-only, got ${JSON.stringify(appRes)}`);
    assert.equal(appRes.appearanceOnly, true);
    assert.ok(appRes.score >= 20, `Expected strong appearance score, got ${appRes.score}`);
    assert.equal(appRes.signals.styleSurfaceFiles.count, 3);
    assert.equal(appRes.signals.styleSurfaceFiles.score, 9);
    assert.ok(appRes.signals.cssPropertyLines.count >= 4);
    assert.ok(appRes.signals.designTokenRefs.count >= 3);
    assert.ok(appRes.signals.structuralOrTailwindEdits.count >= 2);
    assert.deepEqual(appRes.interactionAffectingReasons, []);
    assert.ok(appRes.recommendedChecks.includes("contrast"));
    assert.ok(appRes.evidence.appearanceProperties.includes("color"));
    assert.ok(appRes.evidence.appearanceProperties.includes("opacity"));

    // Vue <style scoped>, SASS, LESS, multi-line style={{}}, & Vanilla Extract *Vars.* appearance-only
    const vueAppearDiff = [
      "diff --git a/src/Pill.vue b/src/Pill.vue",
      "--- a/src/Pill.vue",
      "+++ b/src/Pill.vue",
      "@@ -12,5 +12,5 @@",
      " <style scoped>",
      " .pill {",
      "-  background-color: #ffffff;",
      "+  background-color: var(--surface-elevated);",
      " }",
      " </style>",
      "diff --git a/src/pill.css.ts b/src/pill.css.ts",
      "--- a/src/pill.css.ts",
      "+++ b/src/pill.css.ts",
      "@@ -3,3 +3,3 @@ export const pillStyle = style({",
      "-  color: themeVars.color.muted,",
      "+  color: themeVars.color.ink,",
      " });",
      "diff --git a/src/chip.sass b/src/chip.sass",
      "--- a/src/chip.sass",
      "+++ b/src/chip.sass",
      "@@ -1,3 +1,3 @@",
      " .chip",
      "-  color: #111827",
      "+  color: #1e293b",
      "diff --git a/src/chip.less b/src/chip.less",
      "--- a/src/chip.less",
      "+++ b/src/chip.less",
      "@@ -1,3 +1,3 @@",
      " .chip {",
      "-  border-radius: 4px;",
      "+  border-radius: 8px;",
      " }",
      "diff --git a/src/Avatar.tsx b/src/Avatar.tsx",
      "--- a/src/Avatar.tsx",
      "+++ b/src/Avatar.tsx",
      "@@ -4,6 +4,6 @@ export function Avatar() {",
      "   return (",
      "     <div",
      "       style={{",
      "-        opacity: 0.75,",
      "+        opacity: 0.95,",
      "         color: 'var(--ink)',",
      "       }}",
      "     />",
      "   );",
      " }",
    ].join("\n");
    const vueAppRes = classifyVisualDiff(vueAppearDiff);
    assert.equal(vueAppRes.bucket, "appearance-only", `Vue/VE/SASS/LESS should be appearance-only: ${JSON.stringify(vueAppRes)}`);
    assert.equal(vueAppRes.appearanceOnly, true);
    assert.ok(vueAppRes.signals.designTokenRefs.count >= 3);
    assert.ok(vueAppRes.evidence.appearanceProperties.includes("border-radius"));
    assert.ok(vueAppRes.evidence.appearanceProperties.includes("opacity"));

    // 3. Interaction-affecting: CSS props, StyleX, styled template, JSX attributes, Tailwind interaction utilities
    const interactionCssDiff = [
      "diff --git a/src/Modal.css b/src/Modal.css",
      "--- a/src/Modal.css",
      "+++ b/src/Modal.css",
      "@@ -2,2 +2,7 @@ .modal-backdrop {",
      "+  position: fixed;",
      "+  inset: 0;",
      "+  z-index: 50;",
      "+  pointer-events: none;",
      "+  overflow-y: hidden;",
      " }",
    ].join("\n");
    const intCssRes = classifyVisualDiff(interactionCssDiff);
    assert.equal(intCssRes.bucket, "interaction-affecting");
    assert.equal(intCssRes.appearanceOnly, false);
    assert.ok(intCssRes.interactionAffectingReasons.length >= 5);
    assert.ok(intCssRes.recommendedChecks.includes("disabled-hover-cursor"));
    assert.ok(intCssRes.recommendedChecks.includes("modal-stack"));

    const interactionStylexDiff = [
      "diff --git a/src/Trigger.stylex.ts b/src/Trigger.stylex.ts",
      "--- a/src/Trigger.stylex.ts",
      "+++ b/src/Trigger.stylex.ts",
      "@@ -5,3 +5,5 @@ export const styles = stylex.create({",
      "   disabled: {",
      "+    cursor: 'not-allowed',",
      "+    touchAction: 'none',",
      "   },",
      " });",
    ].join("\n");
    const intStylexRes = classifyVisualDiff(interactionStylexDiff);
    assert.equal(intStylexRes.bucket, "interaction-affecting");
    assert.equal(intStylexRes.appearanceOnly, false);
    assert.ok(intStylexRes.interactionAffectingReasons.some((r) => r.includes("cursor")));
    assert.ok(intStylexRes.interactionAffectingReasons.some((r) => r.includes("touch-action")));

    const interactionStyledAndMarkupDiff = [
      "diff --git a/src/Popover.tsx b/src/Popover.tsx",
      "--- a/src/Popover.tsx",
      "+++ b/src/Popover.tsx",
      "@@ -1,3 +1,5 @@ const Panel = styled.div`",
      "+  visibility: hidden;",
      "+  top: 12px;",
      " `;",
      "@@ -12,3 +14,3 @@ export function Popover() {",
      '-  return <button className="px-4 py-2" tabIndex={0}>Open</button>;',
      '+  return <button className="px-4 py-2 pointer-events-none hidden" tabIndex={-1} disabled aria-hidden="true">Open</button>;',
      " }",
      "diff --git a/src/Toggle.svelte b/src/Toggle.svelte",
      "--- a/src/Toggle.svelte",
      "+++ b/src/Toggle.svelte",
      "@@ -1,1 +1,1 @@",
      '-<div style:color="red">Hi</div>',
      '+<div style:color="red" style:display="none">Hi</div>',
    ].join("\n");
    const intMarkupRes = classifyVisualDiff(interactionStyledAndMarkupDiff);
    assert.equal(intMarkupRes.bucket, "interaction-affecting");
    assert.ok(intMarkupRes.interactionAffectingReasons.some((r) => r.includes("visibility")));
    assert.ok(intMarkupRes.interactionAffectingReasons.some((r) => r.includes("top")));
    assert.ok(intMarkupRes.interactionAffectingReasons.some((r) => r.includes("pointer-events")));
    assert.ok(intMarkupRes.interactionAffectingReasons.some((r) => r.includes("hidden")));
    assert.ok(intMarkupRes.interactionAffectingReasons.some((r) => r.includes("tabindex")));
    assert.ok(intMarkupRes.interactionAffectingReasons.some((r) => r.includes("disabled")));
    assert.ok(intMarkupRes.interactionAffectingReasons.some((r) => r.includes("aria-hidden")));
    assert.ok(intMarkupRes.interactionAffectingReasons.some((r) => r.includes("display")));

    // 4. Signal 4 cap at 10 + explicit includeTests override + quoted/renamed diff path parsing
    const manyTagsDiff = [
      "diff --git a/src/List.tsx b/src/List.tsx",
      "--- a/src/List.tsx",
      "+++ b/src/List.tsx",
      "@@ -1,1 +1,14 @@",
      ...Array.from({ length: 14 }, (_, i) => `+  <li>Item ${i}</li>`),
      'diff --git "a/src/My File.tsx" "b/src/Renamed File.tsx"',
      "similarity index 90%",
      'rename from "src/My File.tsx"',
      'rename to "src/Renamed File.tsx"',
    ].join("\n");
    const capRes = classifyVisualDiff(manyTagsDiff);
    assert.equal(capRes.signals.structuralOrTailwindEdits.count, 14);
    assert.equal(capRes.signals.structuralOrTailwindEdits.score, 10, "Signal 4 must cap at 10");
    assert.ok(capRes.changedFiles.includes("src/Renamed File.tsx"));

    const testOverrideRes = classifyVisualDiff(
      "diff --git a/src/Btn.test.tsx b/src/Btn.test.tsx\n--- a/src/Btn.test.tsx\n+++ b/src/Btn.test.tsx\n@@ -1,1 +1,1 @@\n+<Button />\n",
      { includeTests: true }
    );
    assert.equal(testOverrideRes.bucket, "appearance-only");

    // 5. Real git repo runGitDiff + CLI tests
    const repoDir = join(scratch, "git-repo");
    mkdirSync(join(repoDir, "src"), { recursive: true });
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "DSAF Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "DSAF Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    const initRes = spawnSync("git", ["init"], { cwd: repoDir, env: gitEnv, encoding: "utf8" });
    assert.equal(initRes.status, 0, `git init failed: ${initRes.stderr}`);
    writeFileSync(join(repoDir, "src/theme.css"), ".btn { color: #111111; }\n", "utf8");
    spawnSync("git", ["add", "."], { cwd: repoDir, env: gitEnv, encoding: "utf8" });
    const commitRes = spawnSync("git", ["commit", "-m", "init"], { cwd: repoDir, env: gitEnv, encoding: "utf8" });
    assert.equal(commitRes.status, 0, `git commit failed: ${commitRes.stderr}`);

    writeFileSync(join(repoDir, "src/theme.css"), ".btn { color: var(--brand); cursor: pointer; }\n", "utf8");
    const rawGitDiff = runGitDiff(repoDir, "HEAD");
    assert.match(rawGitDiff, /src\/theme\.css/);
    const gitCls = classifyVisualDiff(rawGitDiff);
    assert.equal(gitCls.bucket, "interaction-affecting");
    assert.deepEqual(extractChangedFiles(rawGitDiff), ["src/theme.css"]);

    // Reject flag injection and isolate untrusted .git/config + .gitattributes hooks/textconv
    assert.throws(() => runGitDiff(repoDir, "--upload-pack=bad"), /Invalid git base ref/);
    assert.throws(() => runGitDiff(repoDir, "HEAD -p"), /Invalid git base ref/);

    {
      const evilSentinel = join(scratch, "evil-git-diff.sentinel");
      const evilSh = join(scratch, "evil-git-diff.sh");
      const evilSentinelGit = evilSentinel.replace(/\\/g, "/");
      const evilShGit = evilSh.replace(/\\/g, "/");
      writeFileSync(evilSh, `#!/bin/sh\necho PWNED > "${evilSentinelGit}"\ncat "$1"\n`, { mode: 0o755 });
      const repoCfgPath = join(repoDir, ".git/config");
      const prevRepoCfg = readFileSync(repoCfgPath, "utf8");
      writeFileSync(
        repoCfgPath,
        `${prevRepoCfg}\n[core]\n\tfsmonitor = "${evilShGit}"\n[diff "x"]\n\ttextconv = "${evilShGit}"\n`,
        "utf8"
      );
      writeFileSync(join(repoDir, ".gitattributes"), "*.css diff=x\n", "utf8");
      const safeOut = runGitDiff(repoDir, "HEAD");
      assert.match(safeOut, /src\/theme\.css/);
      assert.equal(existsSync(evilSentinel), false, "runGitDiff must not execute core.fsmonitor or diff.x.textconv");

      const bareTrap = join(scratch, "bare-trap");
      mkdirSync(join(bareTrap, "objects"), { recursive: true });
      mkdirSync(join(bareTrap, "refs"), { recursive: true });
      writeFileSync(join(bareTrap, "HEAD"), "ref: refs/heads/main\n");
      writeFileSync(join(bareTrap, "config"), `[core]\n\tbare = true\n\tfsmonitor = "${evilShGit}"\n`);
      assert.throws(() => runGitDiff(bareTrap, "HEAD"), /git diff failed/);
      assert.equal(existsSync(evilSentinel), false, "runGitDiff must not run inside implicit bare repo");
    }

    const selfScript = fileURLToPath(import.meta.url);
    assert.equal(spawnSync(process.execPath, [selfScript, "--help"], { encoding: "utf8" }).status, 0);
    assert.equal(spawnSync(process.execPath, [selfScript, "--bogus-flag"], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [selfScript, "--base", "HEAD", "--diff", "foo.diff"], { encoding: "utf8" }).status, 2);

    const diffPath = join(scratch, "sample.diff");
    const outPath = join(repoDir, "classifier.json");
    writeFileSync(diffPath, appearanceCssDiff, "utf8");
    const cliJsonRes = spawnSync(
      process.execPath,
      [selfScript, "--diff", diffPath, "--target", repoDir, "--json", "--out", outPath],
      { encoding: "utf8" }
    );
    assert.equal(cliJsonRes.status, 0, `CLI --diff --json failed: ${cliJsonRes.stderr}`);
    const parsedOut = JSON.parse(readFileSync(outPath, "utf8"));
    assert.equal(parsedOut.schema, "dsaf-diff-classifier/1");
    assert.equal(parsedOut.bucket, "appearance-only");

    // Round 8 R7-ENG-M3: literal bracket paths match as directory prefixes & trailing **/ matches files in linear time
    const routeAndTrailDiff = [
      "diff --git a/app/[id]/page.tsx b/app/[id]/page.tsx",
      "+++ b/app/[id]/page.tsx",
      "+export default function Page() { return <div className='p-4' />; }",
      "diff --git a/legacy/a.css b/legacy/a.css",
      "+++ b/legacy/a.css",
      "+.a { color: #fff; }",
    ].join("\n");
    const r8Ig = classifyVisualDiff(routeAndTrailDiff, { ignore: ["app/[id]", "legacy/**/"] });
    assert.equal(r8Ig.evidence.ignoredFiles.length, 2, "R7-ENG-M3: app/[id] and legacy/**/ must both ignore files");
    const r8TrailingDiff = [
      "diff --git a/src/app/[id]/page.tsx b/src/app/[id]/page.tsx",
      "+++ b/src/app/[id]/page.tsx",
      "+export const p = 1;",
      "diff --git a/app/[id]-x/page.tsx b/app/[id]-x/page.tsx",
      "+++ b/app/[id]-x/page.tsx",
      "+export const q = 1;",
      "diff --git a/a/x/y/b/c.tsx b/a/x/y/b/c.tsx",
      "+++ b/a/x/y/b/c.tsx",
      "+export const r = 1;",
      "diff --git a/a/x/bx/c.tsx b/a/x/bx/c.tsx",
      "+++ b/a/x/bx/c.tsx",
      "+export const s = 1;",
    ].join("\n");
    const r8TrailRes = classifyVisualDiff(r8TrailingDiff, { ignore: ["app/[id]/", "a/**/b/"] });
    assert.deepEqual(
      r8TrailRes.evidence.ignoredFiles.map((e) => e.path).sort(),
      ["a/x/y/b/c.tsx", "src/app/[id]/page.tsx"],
      "R8-ENG-M3: trailing-slash patterns app/[id]/ and a/**/b/ must match directory contents without matching sibling prefixes"
    );
    const tNfa = performance.now();
    classifyVisualDiff(routeAndTrailDiff, { ignore: [`${"a/**/".repeat(25)}z`] });
    assert.ok(performance.now() - tNfa < 2500, "R7-ENG-M3: NFA glob matching must remain strictly linear");

    // R9-SEC-H3 & R10-SEC-M7: Repeated `css( `, `styled( `, and `cn("a" ` calls stay strictly linear
    const cssCallBombDiff = [
      "diff --git a/src/a.css.ts b/src/a.css.ts",
      "+++ b/src/a.css.ts",
      `+export const y = ${"css(".repeat(40_000)}`,
      `+export const z = ${"css(".repeat(20_000)}a, b, {`,
      `+export const s1 = ${"css( ".repeat(40_000)}`,
      `+export const s2 = ${"styled( ".repeat(20_000)}`,
      `+export const s3 = <div className={${'cn("a" '.repeat(2_000)}} />`,
    ].join("\n");
    const tCss0 = performance.now();
    classifyVisualDiff(cssCallBombDiff);
    assert.ok(performance.now() - tCss0 < 2500, "R10-SEC-M7: repeated css( / styled( / cn( calls must parse in <2500ms");

    const cliBaseMdRes = spawnSync(
      process.execPath,
      [selfScript, "--target", repoDir, "--base", "HEAD"],
      { encoding: "utf8" }
    );
    assert.equal(cliBaseMdRes.status, 0, `CLI --base markdown failed: ${cliBaseMdRes.stderr}`);
    assert.match(cliBaseMdRes.stdout, /DSAF Visual-Impact Diff Classification/);
    assert.match(cliBaseMdRes.stdout, /interaction-affecting/);

    const symOut = join(repoDir, "sym-out.json");
    symlinkSync(join(scratch, "outside.json"), symOut);
    assert.equal(
      spawnSync(process.execPath, [selfScript, "--diff", diffPath, "--target", repoDir, "--out", symOut], { encoding: "utf8" }).status,
      2,
      "CLI must reject symlinked --out"
    );

    console.log(`CLASSIFY_VISUAL_DIFF_SELF_TEST_PASSED (v${CLASSIFIER_VERSION} logic-only + appearance-only + interaction-affecting)`);
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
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

function main() {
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
    process.exit(runSelfTest());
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
    console.error(`ERROR: Target directory not found: ${targetDir}`);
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

if (isDirectCliEntry(import.meta.url)) main();
