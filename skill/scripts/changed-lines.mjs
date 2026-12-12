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
import { statSync, existsSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDirectCliEntry, runSafeGit } from "./ci-report.mjs";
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
 * Parses `git diff --unified=0` output into Map<newPath, Set<addedOrModifiedLine>>. Hunk bodies are consumed by count,
 * so a content line that looks like a header ("+++ b/x") is never read as one. CR before LF is ignored, and the TAB git
 * appends to a "+++" path that contains a space is dropped.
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
 * Sets `scope` on every finding, in place. "changed": on an added or modified line, or a file-level finding in a new or
 * edited file; "pre-existing": anywhere else in a file that exists; "project": not tied to a source line (project-level
 * rules, `isProjectFinding`, central waivers, paths that are not a file under `baseDir`). File-level findings: no line,
 * or line 1 of a .json file (DTCG token findings carry no real line). Finding paths are resolved against `baseDir`, the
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
      const fileLevel = !Number.isInteger(line) || line < 1 || (line === 1 && /\.json$/i.test(rel));
      if (!entry) scope = "pre-existing";
      else if (entry.lines === "all") scope = "changed";
      else if (fileLevel) scope = entry.lines.size > 0 ? "changed" : "pre-existing";
      else scope = entry.lines.has(line) ? "changed" : "pre-existing";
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

export function runSelfTest() {
  const parsed = parseAddedLines(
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
  assert.deepEqual([...parsed.get("a.tsx")], [4, 20, 21], "a pure deletion adds no line; a body line that looks like a header is skipped");
  assert.deepEqual([...parsed.get("sp aceé.tsx")], [1]);
  assert.deepEqual([...parsed.get("trail ")], [1]);
  assert.equal(unquoteGitPathExact('"a\\tb\\"c "'), 'a\tb"c ');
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
  console.log("CHANGED_LINES_SELF_TEST_PASSED (diff parsing + ref rule + scope classification)");
  return 0;
}

if (isDirectCliEntry(import.meta.url)) {
  if (process.argv.includes("--self-test")) process.exit(runSelfTest());
  console.error("changed-lines.mjs is an internal module (use --self-test).");
  process.exit(2);
}
