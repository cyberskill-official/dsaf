#!/usr/bin/env node
/**
 * `--changed-lines <git-ref>` shared by `dsaf check` / `dsaf audit` (audit-pipeline.mjs), `dsaf hook check`
 * (dsaf-hook.mjs, loaded only when the flag is given) and the MCP `dsaf_audit` / `dsaf_hook_check` tools.
 *
 * `gitChangedLines(dir, ref)` lists the lines added or modified since the merge base of `ref` and HEAD, working tree and
 * untracked files included, with five git calls whatever the repository size. `classifyFindingsByChangedLines` then sets
 * `scope` on each finding: "changed" and "project" gate, "pre-existing" is reported but does not gate.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDirectCliEntry, runSafeGit } from "./ci-report.mjs";
import { decodeSourceBytes } from "./lib/fs-safe.mjs";
import { safeErr } from "./term-safe.mjs";
import { DSAF_VERSION } from "./version.mjs";

export const CHANGED_LINES_VERSION = DSAF_VERSION;

/** The ref rule of the CLI: non-empty, no leading '-', no whitespace or NUL. Returns the trimmed ref or throws. */
export function assertSafeGitRef(ref, label = "--changed-lines") {
  const clean = typeof ref === "string" ? ref.trim() : "";
  if (!clean || clean.startsWith("-") || clean.includes("\0") || /\s/.test(clean)) {
    throw new Error(`Invalid ${label} ref: ${JSON.stringify(String(ref ?? ""))}`);
  }
  return clean;
}

/**
 * Decodes a git C-quoted path ("a\tb\303\251") without trimming, so a name that ends in a space stays intact.
 * An unquoted path is returned as is.
 */
export function unquoteGitPathExact(raw) {
  const s = String(raw ?? "");
  if (!(s.length >= 2 && s.startsWith('"') && s.endsWith('"'))) return s;
  const simple = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };
  const body = s.slice(1, -1);
  const bytes = [];
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "\\" && i + 1 < body.length) {
      const oct = /^[0-7]{3}/.exec(body.slice(i + 1, i + 4));
      if (oct) {
        bytes.push(parseInt(oct[0], 8) & 0xff);
        i += 3;
        continue;
      }
      if (Object.hasOwn(simple, body[i + 1])) {
        bytes.push(simple[body[i + 1]]);
        i += 1;
        continue;
      }
    }
    bytes.push(...Buffer.from(ch, "utf8"));
  }
  return Buffer.from(bytes).toString("utf8");
}

/**
 * Parses `git diff --unified=0` output into Map<newPath, Set<changedLine>> (line numbers in the new file). A changed
 * line is an added or modified line, or a line next to removed text: a pure deletion (`@@ -a,b +c,0 @@`, the text sat
 * between new lines c and c+1) marks c and c+1, and a hunk that removes more lines than it adds also marks the lines
 * just before and after its added block. Hunk bodies are consumed by count, so a content line that looks like a header
 * ("+++ b/x") is never read as one. CR before LF is ignored, and the TAB git appends to a "+++" path with a space is
 * dropped.
 */
export function parseChangedLines(patchText) {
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
      const rest = line.slice(4).replace(/\t$/, "");
      if (rest === "/dev/null") {
        cur = null;
      } else {
        const p = unquoteGitPathExact(rest);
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
      if (cur !== null) {
        const set = out.get(cur);
        for (let n = start; n < start + count; n++) set.add(n);
        if (count === 0 && oldCount > 0) {
          // Pure deletion after new line `start` (0: at the top of the file).
          if (start >= 1) set.add(start);
          set.add(start + 1);
        } else if (oldCount > count) {
          // More lines removed than added: the surplus sat next to the added block.
          if (start > 1) set.add(start - 1);
          set.add(start + count);
        }
      }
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
 * Lines added or modified since `baseRef`: the merge base of `baseRef` and HEAD against the working tree (committed,
 * staged and unstaged changes) plus untracked files, all under `dir`. Five git calls per run.
 * Returns { baseRef, mergeBase, files: Map<posixPathRelativeToDir, { status, from?, lines: Set<number> | "all" }> }.
 * Throws when `dir` is not in a git work tree, the ref is unknown, or no merge base is reachable (shallow clone).
 */
export function gitChangedLines(dir, baseRef) {
  const rootAbs = resolve(String(dir || "."));
  if (!existsSync(rootAbs) || !statSync(rootAbs).isDirectory()) {
    throw new Error(`--changed-lines: target directory not found: ${rootAbs}`);
  }
  const ref = assertSafeGitRef(baseRef);
  const git = (args) => {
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
  // runSafeGit only injects --no-ext-diff/--no-textconv when "diff" is the first argument; here "-c ..." comes first.
  // --ignore-cr-at-eol: runSafeGit does not read the system and user git config, so a checkout made with core.autocrlf
  // (the Git for Windows default: LF in the repository, CRLF in the work tree) would otherwise differ on every line of a
  // touched file. A line that changed only in its line ending has not changed for this purpose.
  const diffArgs = ["diff", "--no-ext-diff", "--no-textconv", "--relative", "--no-color", "-M", "--ignore-cr-at-eol", "--src-prefix=a/", "--dst-prefix=b/", mergeBase];
  const ns = git([...diffArgs.slice(0, 1), "-z", "--name-status", ...diffArgs.slice(1), "--", "."]);
  if (!ns.ok) throw new Error(`--changed-lines ${ref}: git diff failed (${safeErr(ns.err)})`);
  const patch = git([...diffArgs, "--unified=0", "--", "."]);
  if (!patch.ok) throw new Error(`--changed-lines ${ref}: git diff failed (${safeErr(patch.err)})`);
  const untracked = git(["ls-files", "--others", "--exclude-standard", "-z", "--", "."]);
  if (!untracked.ok) throw new Error(`--changed-lines ${ref}: git ls-files failed (${safeErr(untracked.err)})`);

  const added = parseChangedLines(patch.out);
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
  const result = { baseRef: ref, mergeBase, files };
  // The first `maxBytes` bytes of a file as it was at the merge base (path as in `files`, or a renamed file's `from`),
  // or null when it did not exist there or cannot be read. Not enumerable: it never reaches a serialised report.
  Object.defineProperty(result, "readBaseHead", {
    enumerable: false,
    value: (relPath, maxBytes = 2048) => {
      const rel = String(relPath || "");
      if (!rel || rel.includes("\0")) return null;
      const res = runSafeGit(rootAbs, ["-c", "core.quotePath=false", "show", "--no-textconv", `${mergeBase}:./${rel}`], { encoding: null, maxBuffer: 64 * 1024 * 1024 });
      if (res.error || res.status !== 0 || res.stdout == null) return null;
      const buf = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(String(res.stdout), "utf8");
      return decodeSourceBytes(buf.subarray(0, maxBytes));
    },
  });
  return result;
}

/** Longest span, in lines, given to one element or declaration. */
export const SPAN_MAX_LINES = 40;
const STYLESHEET_RE = /\.(?:css|scss|sass|less|styl|pcss|postcss)$/i;

// Line index where the tag opened at (idx, col) is closed by `>`, skipping quoted values and {...} expressions; the
// last line of the window when it is not closed there.
function tagEndIdx(src, idx, col, lastIdx) {
  let quote = null;
  let depth = 0;
  for (let i = idx; i <= lastIdx; i++) {
    const text = src[i];
    for (let c = i === idx ? col : 0; c < text.length; c++) {
      const ch = text[c];
      if (quote) {
        if (ch === "\\") c++;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
      else if (ch === "{") depth++;
      else if (ch === "}") depth = Math.max(0, depth - 1);
      else if (ch === ">" && depth === 0) return i;
    }
  }
  return lastIdx;
}

// Line index of the `;` or `}` (and `,` in a JS style object) that ends the declaration starting on line idx.
function declEndIdx(src, idx, lastIdx, stylesheet) {
  const term = stylesheet ? /[;}]/ : /[;},]/;
  for (let i = idx; i <= lastIdx; i++) {
    const text = src[i].replace(/(["'])(?:\\.|(?!\1).)*\1/g, '""'); // a terminator inside a one-line string does not count
    if (term.test(text)) return i;
  }
  return lastIdx;
}

/**
 * The 1-based line span [first, last] of the element or declaration a finding at `line` is about, from the source
 * lines `src`. In markup or script: from the opening tag on that line (the one at or before `column` when given) to its
 * closing `>`; a finding on a line inside a multi-line opening tag spans that whole tag. Otherwise, and in stylesheets:
 * to the `;` or `}` that ends the declaration. At most SPAN_MAX_LINES lines; an unclosed construct takes the whole
 * window, so a doubtful finding near a change gates.
 */
export function findingLineSpan(src, line, { column, stylesheet = false } = {}) {
  const idx = line - 1;
  if (!Array.isArray(src) || idx < 0 || idx >= src.length) return [line, line];
  const lastIdx = Math.min(src.length - 1, idx + SPAN_MAX_LINES - 1);
  if (!stylesheet) {
    const starts = [...src[idx].matchAll(/<[A-Za-z]/g)].map((m) => m.index);
    if (starts.length > 0) {
      const col = Number(column);
      const before = Number.isInteger(col) && col >= 1 ? starts.filter((s) => s < col) : [];
      const at = before.length > 0 ? before[before.length - 1] : starts[0];
      return [line, tagEndIdx(src, idx, at + 1, lastIdx) + 1];
    }
    // No tag start on the line: inside a multi-line opening tag that starts above?
    for (let k = idx - 1; k >= Math.max(0, idx - SPAN_MAX_LINES + 1); k--) {
      const ks = [...src[k].matchAll(/<[A-Za-z]/g)].map((m) => m.index);
      if (ks.length === 0) continue;
      const end = tagEndIdx(src, k, ks[ks.length - 1] + 1, Math.min(src.length - 1, k + SPAN_MAX_LINES - 1));
      if (end >= idx) return [k + 1, end + 1];
      break;
    }
  }
  return [line, declEndIdx(src, idx, lastIdx, stylesheet) + 1];
}

/** Findings about the project rather than a source line. They are never demoted to pre-existing. */
export const CHANGED_LINES_PROJECT_RULES = new Set([
  "dsaf/new-drift-finding",
  "dsaf/regression-detected",
  "dsaf/ci-soft-skip",
  "dsaf/runtime-check-failed",
  "dsaf/waiver-receipt-drift",
  "dsaf/provenance-stale",
  "dsaf/manifest-coverage-gap",
]);

/**
 * Token rules whose finding depends on more than its own line: an alias target, an ancestor group's $type, the other
 * colour of a pair. They report the line of their token, but a change elsewhere in the file (a renamed target, a darker
 * surface, a group's $type that turns "12px" into an invalid colour) can cause them, so in a .json file they stay
 * file-level: any change to the file gates them. Only rules that read nothing but their own key stay token-level
 * (dsaf/dtcg-legacy-key, dsaf/dtcg-invalid-name).
 */
export const CHANGED_LINES_JSON_FILE_LEVEL_RULES = new Set([
  "dsaf/dtcg-unresolved-ref",
  "dsaf/dtcg-circular-ref",
  "dsaf/dtcg-type-mismatch",
  "dsaf/dtcg-missing-type",
  "dsaf/dtcg-invalid-color",
  "dsaf/dtcg-invalid-dimension",
  "dsaf/dtcg-invalid-font-weight",
  "dsaf/dtcg-invalid-composite",
  "dsaf/dtcg-contrast-fail",
  "dsaf/dtcg-contrast-possible",
  "dsaf/token-skeleton-contrast",
  "dsaf/token-syntax-contrast",
  "dsaf/token-cvd-indistinct",
  "dsaf/token-grade-contrast",
]);

/**
 * Sets `scope` on every finding, in place. "changed": a changed line (added, modified, or next to removed lines) falls
 * inside the finding's span (findingLineSpan: its element's opening tag or its declaration), the file is new, or it is
 * a file-level finding in an edited file; "pre-existing": anywhere else in a file that exists; "project": not tied to a source line (project-level
 * rules, `isProjectFinding`, central waivers, paths that are not a file under `baseDir`). File-level findings: no line,
 * line 1 of a .json file (a finding about the whole token file), or a CHANGED_LINES_JSON_FILE_LEVEL_RULES finding in a
 * .json file. Finding paths are resolved against `baseDir`, the
 * directory `changed` was computed for. Returns per-scope counts.
 */
export function classifyFindingsByChangedLines(findings, changed, baseDir, { isProjectFinding = () => false } = {}) {
  const counts = { changed: 0, preExisting: 0, project: 0, preExistingByTier: { floor: 0, reflex: 0, finish: 0 } };
  const isFileCache = new Map();
  const isFile = (abs) => {
    if (!isFileCache.has(abs)) {
      let ok = false;
      try {
        ok = statSync(abs).isFile();
      } catch {}
      isFileCache.set(abs, ok);
    }
    return isFileCache.get(abs);
  };
  const srcCache = new Map();
  const srcLines = (abs) => {
    if (!srcCache.has(abs)) {
      let lines = null;
      try {
        if (statSync(abs).size <= 4 * 1024 * 1024) {
          const decoded = decodeSourceBytes(readFileSync(abs));
          if (typeof decoded === "string") lines = decoded.split(/\r?\n/);
        }
      } catch {}
      srcCache.set(abs, lines);
    }
    return srcCache.get(abs);
  };
  const touches = (lines, first, last) => {
    for (let n = first; n <= last; n++) if (lines.has(n)) return true;
    return false;
  };
  for (const f of findings) {
    const raw = String(f.file || "").replace(/\\/g, "/");
    const abs = raw ? resolve(baseDir, raw) : "";
    const rel = abs ? relative(baseDir, abs).replace(/\\/g, "/") : "";
    let scope;
    if (
      CHANGED_LINES_PROJECT_RULES.has(f.ruleId) ||
      isProjectFinding(f) ||
      !rel ||
      rel === ".." ||
      rel.startsWith("../") ||
      isAbsolute(rel) ||
      rel === ".dsaf/waivers.json" ||
      rel.endsWith("/.dsaf/waivers.json") ||
      !isFile(abs)
    ) {
      scope = "project";
    } else {
      const entry = changed.files.get(rel);
      const line = Number(f.line);
      const fileLevel =
        !Number.isInteger(line) || line < 1 || (/\.json$/i.test(rel) && (line === 1 || CHANGED_LINES_JSON_FILE_LEVEL_RULES.has(f.ruleId)));
      if (!entry) scope = "pre-existing";
      else if (entry.lines === "all") scope = "changed";
      else if (fileLevel) scope = entry.lines.size > 0 ? "changed" : "pre-existing";
      else if (entry.lines.size === 0) scope = "pre-existing";
      else {
        const src = srcLines(abs);
        // Unreadable or very large file: take the widest span, so the finding gates when in doubt.
        const [first, last] = src ? findingLineSpan(src, line, { column: f.column, stylesheet: STYLESHEET_RE.test(rel) }) : [line, line + SPAN_MAX_LINES - 1];
        scope = touches(entry.lines, first, last) ? "changed" : "pre-existing";
      }
    }
    f.scope = scope;
    if (scope === "pre-existing") {
      counts.preExisting++;
      if (Object.hasOwn(counts.preExistingByTier, f.tier)) counts.preExistingByTier[f.tier]++;
    } else if (scope === "changed") counts.changed++;
    else counts.project++;
  }
  return counts;
}

/** The `changedLines` summary block (dsaf-audit/1, dsaf-hook/1) for findings already classified. */
export function summarizeChangedLines(findings, changed) {
  const byScope = { changed: 0, "pre-existing": 0, project: 0 };
  const preExistingByTier = { floor: 0, reflex: 0, finish: 0 };
  for (const f of findings) {
    if (Object.hasOwn(byScope, f.scope)) byScope[f.scope]++;
    if (f.scope === "pre-existing" && Object.hasOwn(preExistingByTier, f.tier)) preExistingByTier[f.tier]++;
  }
  return {
    baseRef: changed.baseRef,
    mergeBase: changed.mergeBase,
    changedFiles: changed.files.size,
    changedCount: byScope.changed,
    preExistingCount: byScope["pre-existing"],
    projectCount: byScope.project,
    preExistingByTier,
  };
}

/** Tier counts of the findings marked "pre-existing" (they are left out of a gate). */
export function preExistingTierCounts(findings) {
  const out = { floor: 0, reflex: 0, finish: 0 };
  for (const f of findings) if (f.scope === "pre-existing" && Object.hasOwn(out, f.tier)) out[f.tier]++;
  return out;
}

// Throwaway repository: each file is one scenario, committed, then edited in the working tree.
function selfTestGitScenarios() {
  const repo = mkdtempSync(join(tmpdir(), "dsaf-changed-lines-"));
  try {
    const git = (...a) => spawnSync("git", ["-C", repo, "-c", "user.name=DSAF Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" });
    const put = (name, lines) => writeFileSync(join(repo, name), lines.join("\n") + "\n");
    const pad = (n) => Array.from({ length: n }, (_, i) => `// filler ${i + 1}`);
    assert.equal(git("init", "-q").status, 0);
    put("page.tsx", ["export const Page = () => (", "  <main>", "    <img", '      src="a.png"', '      alt="A chart"', "    />", "    <button", '      aria-label="Close"', "    >", "      <svg />", "    </button>", "  </main>", ");"]);
    put("other.tsx", ["export const O = () => (", "  <img", '    alt=""', '    src="a.png"', "  />", ");"]);
    put("above.tsx", ["// keep", "// remove me", '<img src="x.png" />']);
    put("far.tsx", [...pad(3), "// remove me", ...pad(20), '<img src="x.png" />']);
    put("moved.tsx", ['<img src="x.png" />']);
    git("add", "-A");
    assert.equal(git("commit", "-q", "-m", "init").status, 0);
    // The reviewer's case: the alt line deleted, the aria-label line replaced.
    put("page.tsx", ["export const Page = () => (", "  <main>", "    <img", '      src="a.png"', "    />", "    <button", '      data-x="1"', "    >", "      <svg />", "    </button>", "  </main>", ");"]);
    put("other.tsx", ["export const O = () => (", "  <img", '    alt=""', '    src="b.png"', "  />", ");"]);
    put("above.tsx", ["// keep", '<img src="x.png" />']);
    put("far.tsx", [...pad(3), ...pad(20), '<img src="x.png" />']);
    assert.equal(git("mv", "moved.tsx", "renamed.tsx").status, 0);
    const changed = gitChangedLines(repo, "HEAD");
    assert.equal(changed.files.get("renamed.tsx")?.status, "renamed");
    const findings = [
      { ruleId: "dsaf/a11y-image-alt", tier: "floor", file: "page.tsx", line: 3 },
      { ruleId: "dsaf/a11y-button-name", tier: "floor", file: "page.tsx", line: 6 },
      { ruleId: "dsaf/x", tier: "reflex", file: "other.tsx", line: 2 },
      { ruleId: "dsaf/a11y-image-alt", tier: "floor", file: "above.tsx", line: 2 },
      { ruleId: "dsaf/a11y-image-alt", tier: "floor", file: "far.tsx", line: 24 },
      { ruleId: "dsaf/a11y-image-alt", tier: "floor", file: "renamed.tsx", line: 1 },
    ];
    classifyFindingsByChangedLines(findings, changed, repo);
    assert.deepEqual(
      findings.map((f) => `${f.file}:${f.line}:${f.scope}`),
      [
        "page.tsx:3:changed", // pure deletion inside the multi-line <img>
        "page.tsx:6:changed", // the aria-label line replaced inside the multi-line <button>
        "other.tsx:2:changed", // an edit on another line of the same tag
        "above.tsx:2:changed", // the line just above was deleted: adjacent, so it gates
        "far.tsx:24:pre-existing", // a deletion 20 lines away
        "renamed.tsx:1:pre-existing", // a rename with no content change
      ]
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

/** A checkout with LF in the repository and CRLF in the work tree (core.autocrlf, the Git for Windows default). */
function selfTestGitLineEndings() {
  const repo = mkdtempSync(join(tmpdir(), "dsaf-changed-lines-crlf-"));
  try {
    // The commits are made with core.autocrlf=true on every platform; gitChangedLines reads neither system nor user config.
    const git = (...a) =>
      spawnSync("git", ["-C", repo, "-c", "user.name=DSAF Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=true", ...a], { encoding: "utf8" });
    const put = (name, lines) => writeFileSync(join(repo, name), lines.join("\r\n") + "\r\n");
    assert.equal(git("init", "-q").status, 0);
    put("mod.tsx", ["export const M = () => (", "  <div>", '    <img src="m.png" />', "    <p>a</p>", "  </div>", ");"]);
    put("keep.tsx", ["export const K = () => (", '  <img src="k.png" />', ");"]);
    assert.equal(git("add", "-A").status, 0);
    assert.equal(git("commit", "-q", "-m", "init").status, 0);
    assert.equal(git("show", "HEAD:mod.tsx").stdout.includes("\r"), false, "the committed blob has LF line endings");
    put("mod.tsx", ["export const M = () => (", "  <div>", '    <img src="m.png" />', "    <p>b</p>", "  </div>", ");"]);
    assert.equal(git("mv", "keep.tsx", "kept.tsx").status, 0);
    const changed = gitChangedLines(repo, "HEAD");
    assert.deepEqual([...changed.files.get("mod.tsx").lines], [4], "only the edited line is changed, not every CRLF line");
    assert.equal(changed.files.get("kept.tsx")?.status, "renamed");
    assert.equal(changed.files.get("kept.tsx").lines.size, 0, "a renamed CRLF file has no changed lines");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

export function runSelfTest() {
  const parsed = parseChangedLines(
    [
      "diff --git a/a.tsx b/a.tsx",
      "--- a/a.tsx",
      "+++ b/a.tsx",
      "@@ -4 +4 @@\r",
      "-old\r",
      "+++ b/fake.tsx\r",
      "@@ -9,2 +8,0 @@",
      "-x",
      "-y",
      "@@ -20,0 +20,2 @@",
      "+a",
      "+b",
      'diff --git "a/sp ace\\303\\251.tsx" "b/sp ace\\303\\251.tsx"',
      '+++ "b/sp ace\\303\\251.tsx"',
      "@@ -1 +1 @@",
      "-q",
      "+r",
      "diff --git a/trail  b/trail ",
      "+++ b/trail \t",
      "@@ -0,0 +1 @@",
      "+z",
      "\\ No newline at end of file",
    ].join("\n")
  );
  assert.deepEqual([...parsed.keys()], ["a.tsx", "sp aceé.tsx", "trail "], "a path ending in a space keeps its space");
  assert.deepEqual([...parsed.get("a.tsx")], [4, 8, 9, 20, 21], "a pure deletion marks the lines on both sides of it; a body line that looks like a header is skipped");
  assert.deepEqual([...parsed.get("sp aceé.tsx")], [1]);
  assert.deepEqual([...parsed.get("trail ")], [1]);
  assert.equal(unquoteGitPathExact('"a\\tb\\"c "'), 'a\tb"c ');
  const hunks = (...h) => [...parseChangedLines(["diff --git a/f b/f", "+++ b/f", ...h].join("\n")).get("f")].sort((a, b) => a - b);
  assert.deepEqual(hunks("@@ -1 +0,0 @@", "-x"), [1], "deleting the first line marks the new first line");
  assert.deepEqual(hunks("@@ -5,3 +5 @@", "-a", "-b", "-c", "+d"), [4, 5, 6], "a hunk that removes more than it adds marks both neighbours");
  assert.deepEqual(hunks("@@ -5 +5,2 @@", "-a", "+b", "+c"), [5, 6], "a replacement that grows marks only the added lines");

  // Spans: multi-line opening tags, JSX expressions with '>', a finding inside a tag, declarations, the window cap.
  const jsx = [
    "export const P = () => (", // 1
    "  <div>", // 2
    "    <img", // 3
    '      src="a.png"', // 4
    "      onLoad={() => x > 1}", // 5
    "    />", // 6
    "    <p>Don't</p> <img src=\"b\" />", // 7
    "  </div>", // 8
    ");", // 9
  ];
  assert.deepEqual(findingLineSpan(jsx, 3), [3, 6], "a multi-line tag spans to its closing '>' (not the one inside {...})");
  assert.deepEqual(findingLineSpan(jsx, 4), [3, 6], "a finding inside a tag spans the whole tag");
  assert.deepEqual(findingLineSpan(jsx, 6), [3, 6], "C-17: a finding below an attribute line containing => / > still spans the enclosing opening tag");
  assert.deepEqual(findingLineSpan(jsx, 7, { column: 18 }), [7, 7]);
  assert.deepEqual(findingLineSpan(jsx, 2), [2, 2]);
  assert.deepEqual(findingLineSpan(jsx, 99), [99, 99]);
  const css = [".a {", "  outline:", "    none;", "  color: red; }", ".b { color: 'x;y' }"];
  assert.deepEqual(findingLineSpan(css, 2, { stylesheet: true }), [2, 3], "a declaration spans to its ';'");
  assert.deepEqual(findingLineSpan(css, 4, { stylesheet: true }), [4, 4]);
  assert.deepEqual(findingLineSpan(css, 5, { stylesheet: true }), [5, 5], "a ';' inside a string does not end it");
  assert.deepEqual(findingLineSpan(["<img", ...Array(60).fill('  a="1"')], 1), [1, SPAN_MAX_LINES], "an unclosed tag takes the whole window");
  assert.equal(unquoteGitPathExact(" plain "), " plain ");

  assert.equal(assertSafeGitRef(" main "), "main");
  for (const bad of ["", "   ", "-x", "a b", "a\0b", undefined, 5]) assert.throws(() => assertSafeGitRef(bad), /Invalid --changed-lines ref/);
  assert.throws(() => assertSafeGitRef("--evil", "changedLines"), /Invalid changedLines ref/);

  // Classification over files that exist: this script and its directory.
  const here = dirname(fileURLToPath(import.meta.url));
  const changed = {
    baseRef: "main",
    mergeBase: "0".repeat(40),
    files: new Map([
      ["changed-lines.mjs", { status: "modified", lines: new Set([5]) }],
      ["version.mjs", { status: "untracked", lines: "all" }],
    ]),
  };
  const fs = [
    { ruleId: "dsaf/x", tier: "floor", file: "changed-lines.mjs", line: 5 },
    { ruleId: "dsaf/x", tier: "floor", file: "changed-lines.mjs", line: 6 },
    { ruleId: "custom/no-red", source: "custom", tier: "reflex", file: "changed-lines.mjs", line: 5 },
    { ruleId: "dsaf/x", tier: "reflex", file: "version.mjs", line: 99 },
    { ruleId: "dsaf/x", tier: "floor", file: "term-safe.mjs", line: 1 },
    { ruleId: "dsaf/x", tier: "floor", file: "changed-lines.mjs" },
    { ruleId: "dsaf/new-drift-finding", tier: "reflex", file: "changed-lines.mjs", line: 6 },
    { ruleId: "dsaf/x", tier: "floor", file: ".", line: 1 },
    { ruleId: "dsaf/x", tier: "floor", file: "runtime", line: 1 },
  ];
  const counts = classifyFindingsByChangedLines(fs, changed, here);
  assert.deepEqual(fs.map((f) => f.scope), ["changed", "pre-existing", "changed", "changed", "pre-existing", "changed", "project", "project", "project"]);
  assert.deepEqual(counts, { changed: 4, preExisting: 2, project: 3, preExistingByTier: { floor: 2, reflex: 0, finish: 0 } });
  assert.deepEqual(summarizeChangedLines(fs, changed), {
    baseRef: "main",
    mergeBase: "0".repeat(40),
    changedFiles: 2,
    changedCount: 4,
    preExistingCount: 2,
    projectCount: 3,
    preExistingByTier: { floor: 2, reflex: 0, finish: 0 },
  });
  assert.deepEqual(preExistingTierCounts(fs), { floor: 2, reflex: 0, finish: 0 });
  {
    // A token finding on its own line gates when that token changed; a token rule that depends on other tokens
    // (CHANGED_LINES_JSON_FILE_LEVEL_RULES) gates on any change to the file, like a line-1 finding.
    const tokDir = mkdtempSync(join(tmpdir(), "dsaf-changed-lines-tokens-"));
    try {
      const tokLines = ["{", '  "color": {', '    "$type": "color",', '    "a": { "$value": "#12" },', '    "b": { "$value": "#000000" },', '    "c": { "$value": "#13" },', '    "d": { "$value": "{color.b}" }', "  }", "}"];
      writeFileSync(join(tokDir, "tokens.json"), tokLines.join("\r\n"));
      const tokChanged = { baseRef: "main", mergeBase: "0".repeat(40), files: new Map([["tokens.json", { status: "modified", lines: new Set([5]) }]]) };
      const tokFs = [
        { ruleId: "dsaf/dtcg-legacy-key", tier: "reflex", file: "tokens.json", line: 4 },
        { ruleId: "dsaf/dtcg-invalid-name", tier: "floor", file: "tokens.json", line: 6 },
        { ruleId: "dsaf/dtcg-legacy-key", tier: "reflex", file: "tokens.json", line: 5 },
        // The value's type can come from a group's $type on another line, so a change there gates it too.
        { ruleId: "dsaf/dtcg-invalid-color", tier: "floor", file: "tokens.json", line: 4 },
        { ruleId: "dsaf/dtcg-contrast-fail", tier: "floor", file: "tokens.json", line: 7 },
        { ruleId: "dsaf/dtcg-unresolved-ref", tier: "floor", file: "tokens.json", line: 7 },
        { ruleId: "dsaf/x", tier: "floor", file: "tokens.json", line: 1 },
      ];
      classifyFindingsByChangedLines(tokFs, tokChanged, tokDir);
      assert.deepEqual(tokFs.map((f) => f.scope), ["pre-existing", "pre-existing", "changed", "changed", "changed", "changed", "changed"]);
    } finally {
      rmSync(tokDir, { recursive: true, force: true });
    }
  }
  selfTestGitScenarios();
  selfTestGitLineEndings();
  // C6-04: decodeSourceBytes for UTF-16LE CRLF work-tree spans, git readBaseHead, and binary fallback
  {
    const u16Repo = mkdtempSync(join(tmpdir(), "dsaf-changed-lines-u16-"));
    try {
      const git = (...a) =>
        spawnSync("git", ["-C", u16Repo, "-c", "user.name=DSAF Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" });
      assert.equal(git("init", "-q").status, 0);
      const u16Init = [
        "/* @generated */",
        "export const U = () => (",
        "  <div>",
        "    <img",
        '      src="a.png"',
        '      alt="old"',
        "    />",
        '    <img src="b.png" />',
        "  </div>",
        ");",
      ].join("\r\n") + "\r\n";
      const u16Edited = u16Init.replace('alt="old"', 'alt=""');
      const writeU16Le = (rel, txt) => writeFileSync(join(u16Repo, rel), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(txt, "utf16le")]));
      writeU16Le("Page.tsx", u16Init);
      writeFileSync(join(u16Repo, "bin.dat"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]));
      assert.equal(git("add", "-A").status, 0);
      assert.equal(git("commit", "-q", "-m", "init").status, 0);
      writeU16Le("Page.tsx", u16Edited);
      writeFileSync(join(u16Repo, "bin.dat"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x04]));

      const ch = gitChangedLines(u16Repo, "HEAD");
      const baseHead = ch.readBaseHead("Page.tsx");
      assert.equal(typeof baseHead === "string" && baseHead.includes("@generated"), true, "C6-04: readBaseHead must decode UTF-16LE CRLF base blob cleanly");
      assert.equal(ch.readBaseHead("bin.dat"), null, "C6-04: readBaseHead must return null for binary blob");

      // Multi-line JSX span on UTF-16LE CRLF work-tree file
      const u16Changed = {
        baseRef: "HEAD",
        mergeBase: ch.mergeBase,
        files: new Map([
          ["Page.tsx", { status: "modified", lines: new Set([6]) }],
          ["bin.dat", { status: "modified", lines: new Set([1]) }],
        ]),
      };
      const u16Findings = [
        { ruleId: "dsaf/a11y-image-alt", tier: "floor", file: "Page.tsx", line: 4 },
        { ruleId: "dsaf/a11y-image-alt", tier: "floor", file: "Page.tsx", line: 8 },
        { ruleId: "dsaf/x", tier: "floor", file: "bin.dat", line: 1 },
      ];
      classifyFindingsByChangedLines(u16Findings, u16Changed, u16Repo);
      assert.deepEqual(
        u16Findings.map((f) => f.scope),
        ["changed", "pre-existing", "changed"],
        "C6-04: UTF-16LE CRLF tag span must classify edited tag as changed, distant tag as pre-existing, and binary safely"
      );
    } finally {
      rmSync(u16Repo, { recursive: true, force: true });
    }
  }
  console.log("CHANGED_LINES_SELF_TEST_PASSED (diff parsing + deletions + spans + ref rule + scope classification + git scenarios + CRLF work tree)");
  return 0;
}

if (isDirectCliEntry(import.meta.url)) {
  if (process.argv.includes("--self-test")) process.exit(runSelfTest());
  console.error("changed-lines.mjs is an internal module (use --self-test).");
  process.exit(2);
}
