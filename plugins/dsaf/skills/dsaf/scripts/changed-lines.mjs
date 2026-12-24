#!/usr/bin/env node
/**
 * `--changed-lines <git-ref>` shared by `dsaf check` / `dsaf audit` (audit-pipeline.mjs), `dsaf hook check`
 * (dsaf-hook.mjs, loaded only when the flag is given) and the MCP `dsaf_audit` / `dsaf_hook_check` tools.
 *
 * `gitChangedLines(dir, ref)` lists the lines added or modified since the merge base of `ref` and HEAD, working tree and
 * untracked files included, with a fixed number of git calls whatever the repository size.
 * `classifyFindingsByChangedLines` then sets `scope` on each finding: "changed" and "project" gate, "pre-existing" is
 * reported but does not gate. Which lines changed is only a guess at what a change causes: `confirmPreExisting` has
 * the caller scan the touched files once more in a view of the checkout as it was at the merge base (lib/base-view.mjs)
 * and keeps "pre-existing" in a touched file only for a finding that was there too.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { assertSafeGitRef, isDirectCliEntry, resolveGitRef, runSafeGit } from "./ci-report.mjs";
import { gitName, nameFold, withBaseView } from "./lib/base-view.mjs";
import { canonPathSimple, decodeSourceBytes, isWithinDirCaseSafe, slashPath } from "./lib/fs-safe.mjs";
import { escCtl, safeErr } from "./term-safe.mjs";
import { DSAF_VERSION } from "./version.mjs";

export const CHANGED_LINES_VERSION = DSAF_VERSION;

export { assertSafeGitRef };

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
 * dropped. With `binaryOut` (a Set), the new paths of files git gave no text diff for ("Binary files … differ": NUL
 * bytes, UTF-16, or a `-diff` / `binary` attribute) are added to it; a marker line is read outside hunk bodies only.
 * With `hunksOut` (a Map), each new path gets its hunks as [new start, new count, old count].
 */
export function parseChangedLines(patchText, binaryOut = null, hunksOut = null) {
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
    const bm = binaryOut && /^Binary files (.*) differ$/.exec(line);
    if (bm) {
      // "<old> and <new>", each side possibly C-quoted: take every split, a name that holds " and " adds a spare path.
      for (let at = bm[1].indexOf(" and "); at !== -1; at = bm[1].indexOf(" and ", at + 1)) {
        const p = unquoteGitPathExact(bm[1].slice(at + 5));
        if (p.startsWith("b/")) binaryOut.add(p.slice(2));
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
        if (hunksOut) hunksOut.set(cur, [...(hunksOut.get(cur) || []), [start, count, oldCount]]);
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
 * staged and unstaged changes) plus untracked files, all under `dir`. `label` is the option the ref came from; with
 * `fromRef` the comparison starts at the ref itself, not at the merge base (`hook check --changed`).
 * Returns { baseRef, mergeBase, files: Map<posixPathRelativeToDir, { status, from?, lines: Set<number> | "all" }> }.
 * A modified or renamed file git has no text diff for (binary content, UTF-16, a `-diff` attribute) has lines "all":
 * the changed lines are unknown, so every finding in it gates; so does one that changed its type (file to link or back).
 * `entryFor(path)` (not enumerable, like all functions of the result) is the entry that says what happened to the
 * content read at a path: its own, or through links that did not change the one of the file they lead to. It is null for
 * a path that is as it was at the merge base (a tracked file, or a file of a submodule whose pointer did not move), and
 * has lines "all" for one that was not there (git-ignored output, status "ignored") or was reached another way (a
 * repointed link). When a
 * link on the way to `dir` itself is new, repointed or not in git, that is every path.
 * Throws when `dir` is not in a git work tree, the ref is unknown, or no merge base is reachable (shallow clone).
 */
export function gitChangedLines(dir, baseRef, { label = "--changed-lines", fromRef = false, quiet = false } = {}) {
  const rootAbs = resolve(String(dir || "."));
  if (!existsSync(rootAbs) || !statSync(rootAbs).isDirectory()) {
    throw new Error(`${label}: target directory not found: ${rootAbs}`);
  }
  const ref = assertSafeGitRef(baseRef, label);
  const git = (args) => {
    const res = runSafeGit(rootAbs, ["-c", "core.quotePath=false", ...args], { maxBuffer: 256 * 1024 * 1024 });
    if (res.error) throw new Error(`${label} ${ref}: failed to run git (${safeErr(res.error)})`);
    return { ok: res.status === 0, out: gitName(String(res.stdout || "")), err: String(res.stderr || res.stdout || "").trim() };
  };
  const top = git(["rev-parse", "--show-toplevel"]);
  if (!top.ok) {
    throw new Error(`${label} ${ref}: the target is not inside a git work tree (${safeErr(top.err) || "git rev-parse failed"}). Run it from a git checkout or drop ${label}.`);
  }
  const commit = resolveGitRef(rootAbs, ref, label);
  const mb = fromRef ? { ok: Boolean(commit), out: commit } : commit ? git(["merge-base", commit, "HEAD"]) : { ok: false };
  if (!mb.ok) {
    const shallow = git(["rev-parse", "--is-shallow-repository"]).out.trim() === "true";
    if (!commit) {
      throw new Error(`${label} ${ref}: unknown git ref (not a commit in this repository${shallow ? "; the clone is shallow, fetch the base branch first" : ""}).`);
    }
    throw new Error(
      `${label} ${ref}: no merge base between '${ref}' and HEAD${shallow ? " (the clone is shallow: fetch full history, for example actions/checkout with fetch-depth: 0)" : ""}.`
    );
  }
  const mergeBase = mb.out.trim();
  // runSafeGit only injects --no-ext-diff/--no-textconv when "diff" is the first argument; here "-c ..." comes first.
  // --ignore-cr-at-eol: runSafeGit does not read the system and user git config, so a checkout made with core.autocrlf
  // (the Git for Windows default: LF in the repository, CRLF in the work tree) would otherwise differ on every line of a
  // touched file. A line that changed only in its line ending has not changed for this purpose.
  // --ignore-submodules=dirty (in place of the "all" runSafeGit would add): a moved submodule pointer is listed, read
  // from the submodule's HEAD in-process; git still starts nothing inside the submodule, so uncommitted edits there are
  // not seen.
  const diffArgs = ["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=dirty", "--relative", "--no-color", "-M", "--ignore-cr-at-eol", "--src-prefix=a/", "--dst-prefix=b/", mergeBase];
  // The patch comes first: in a partial clone it asks for all the contents it compares in one request, where
  // --name-status with --ignore-cr-at-eol would start a fetch for each file.
  const patch = git([...diffArgs, "--unified=0", "--", "."]);
  if (!patch.ok) {
    const partial = /promisor|could not fetch/.test(patch.err) ? `; this is a partial clone and DSAF does not use its ssh settings: fetch the contents first with git diff --stat ${mergeBase}` : "";
    throw new Error(`${label} ${ref}: git diff failed (${safeErr(patch.err)}${partial})`);
  }
  const ns = git([...diffArgs.slice(0, 1), "-z", "--name-status", ...diffArgs.slice(1), "--", "."]);
  if (!ns.ok) throw new Error(`${label} ${ref}: git diff failed (${safeErr(ns.err)})`);
  if (/rename detection was skipped/.test(ns.err)) console.error(`${label}: too many files were moved at once for git to match them with their old names; findings in them count as new. Merge the move on its own first.`);
  const untracked = git(["ls-files", "--others", "--exclude-standard", "-z", "--", "."]);
  if (!untracked.ok) throw new Error(`${label} ${ref}: git ls-files failed (${safeErr(untracked.err)})`);

  const tracked = git(["ls-files", "--cached", "-v", "-z", "--", "."]);
  if (!tracked.ok) throw new Error(`${label} ${ref}: git ls-files failed (${safeErr(tracked.err)})`);
  const listed = tracked.out.split("\0").filter(Boolean); // "<tag> <path>"
  // Tags: lower case for assume-unchanged, S for skip-worktree (a sparse checkout sets it too, on files that are not there).
  const unseen = listed.filter((l) => /^[a-zS] /.test(l) && existsSync(join(rootAbs, l.slice(2)))).map((l) => l.slice(2));
  if (unseen.length > 0 && !quiet) {
    const names = unseen.slice(0, 5).map(escCtl).join(", ");
    console.error(`${label}: Git does not report edits of ${unseen.length} file(s) (assume-unchanged or skip-worktree is set): ${names}${unseen.length > 5 ? ", ..." : ""}`);
  }

  const binary = new Set();
  const hunks = new Map();
  const added = parseChangedLines(patch.out, binary, hunks);
  const linesOf = (p) => (binary.has(p) ? "all" : added.get(p) || new Set());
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
      if (to) files.set(to, { status: code === "R" ? "renamed" : "copied", from, lines: code === "C" ? "all" : linesOf(to) });
      continue;
    }
    const p = tok[i + 1];
    i += 2;
    if (!p || code === "D") continue;
    if (code === "A" || code === "U") files.set(p, { status: code === "A" ? "added" : "unmerged", lines: "all" });
    else if (code === "T") files.set(p, { status: "modified", lines: "all" });
    else files.set(p, { status: "modified", lines: linesOf(p) });
  }
  for (const p of untracked.out.split("\0")) if (p) files.set(p, { status: "untracked", lines: "all" });
  const result = { baseRef: ref, mergeBase, files };
  Object.defineProperty(result, "repoRoot", { enumerable: false, value: resolve(top.out.replace(/\r?\n$/, "")) });
  // A path with no entry in `files` is unchanged only when git tracks it: the index lists it, or lists a parent
  // directory (a submodule pointer, which is in `files` when it moved or the submodule is dirty). Anything else is
  // git-ignored: it was not in the base commit, so nothing says its findings are old.
  const index = new Set(listed.map((l) => l.slice(2)));
  const inBase = (rel) => {
    if (index.has(rel)) return true;
    for (let at = rel.lastIndexOf("/"); at > 0; at = rel.lastIndexOf("/", at - 1)) {
      const dir = rel.slice(0, at);
      if (index.has(dir)) return !files.has(dir);
    }
    return false;
  };
  const unknown = Object.freeze({ status: "modified", lines: "all" });
  const ignored = Object.freeze({ status: "ignored", lines: "all" });
  // Neither the path nor a directory above it (a submodule, a repository inside this one) is known to git.
  const isIgnored = (rel) => {
    for (let at = rel; at !== ""; at = at.slice(0, Math.max(at.lastIndexOf("/"), 0))) if (index.has(at) || files.has(at) || files.has(`${at}/`)) return false;
    return true;
  };
  const rootReal = canonPathSimple(rootAbs);
  const define = (name, value) => Object.defineProperty(result, name, { enumerable: false, value });
  // The name git has for a path, where the disk ignores case and holds it with another one.
  const fold = nameFold(result.repoRoot);
  let byFold = null;
  const ownName = (rel) => {
    if (fold === gitName || rel === null || files.has(rel) || index.has(rel)) return rel;
    byFold ??= new Map([...index, ...files.keys()].map((p) => [fold(p), p]));
    return byFold.get(fold(rel)) ?? rel;
  };
  // Git works in the directory `dir` leads to, and says nothing about the links on the way.
  const sameTarget = linksAreAsBefore(canonPathSimple(result.repoRoot), rootAbs, mergeBase, `${label} ${ref}`);
  define("entryFor", (relPath) => {
    if (!sameTarget) return unknown;
    const { links: found, rel: at } = followLinks(rootReal, String(relPath || ""));
    const [rel, links] = [ownName(at), found.map(ownName)];
    if (rel === null || links.some((l) => files.has(l))) return unknown;
    if (isIgnored(rel)) return ignored;
    if (links.some((l) => !inBase(l))) return unknown;
    return files.get(rel) || (inBase(rel) ? null : unknown);
  });
  // Where the content now read at a path was at the merge base: { path, from, line(n) }; `from` only when the diff renames
  // or copies it. Lines only for a path whose entry has a set of changed lines. Line n of the new file was line(n) of the old one, for a line the diff did not add.
  define("baseOf", (relPath) => {
    const rel = ownName(followLinks(rootReal, String(relPath || "")).rel);
    return {
      path: files.get(rel)?.from ?? rel,
      from: files.get(rel)?.from,
      line: (n) => (hunks.get(rel) || []).reduce((at, [start, count, oldCount]) => (n >= start + Math.max(count, 1) ? at + oldCount - count : at), n),
    };
  });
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

/**
 * The symbolic links on the way to `relPath` under `rootReal` and where they lead: { links, rel }, paths relative to
 * `rootReal`; `rel` is null when the way leaves it. Every link of a chain is listed, not only the first.
 */
function followLinks(rootReal, relPath) {
  const links = [];
  let at = rootReal;
  let todo = relPath.split("/");
  while (todo.length > 0) {
    const next = resolve(at, todo.shift());
    let to = null;
    try {
      if (lstatSync(next).isSymbolicLink()) to = readlinkSync(next);
    } catch {}
    if (to === null) {
      at = next;
      continue;
    }
    if (links.push(posixRel(rootReal, next)) > 40) return { links, rel: null };
    // The target is walked from the scanned directory again: a directory on its way can be a link too.
    const real = resolve(at, to);
    if (!isWithinDirCaseSafe(rootReal, real)) return { links, rel: null };
    todo = [...posixRel(rootReal, real).split("/").filter(Boolean), ...todo];
    at = rootReal;
  }
  return { links, rel: isWithinDirCaseSafe(rootReal, at) ? posixRel(rootReal, at) : null };
}

/**
 * Whether the links inside the repository `repo` that `dir` goes through are links of the merge base that lead where they
 * led. Not so for one git does not track, which for git on Windows is every junction: it lists the files below instead.
 */
function linksAreAsBefore(repo, dir, mergeBase, what) {
  let top = dir; // the first directory on the way that is in the repository
  for (let at = dir; dirname(at) !== at; at = dirname(at)) if (isWithinDirCaseSafe(repo, canonPathSimple(at))) top = at;
  const { links, rel } = followLinks(repo, posixRel(repo, join(canonPathSimple(top), relative(top, dir))));
  if (links.length === 0) return true;
  if (rel === null) return false;
  const git = (...args) => {
    const res = runSafeGit(repo, args, { maxBuffer: 1024 * 1024 * 1024 });
    if (res.error || res.status !== 0) throw new Error(`${what}: git ${args[0]} failed (${safeErr(res.error || res.stderr)})`);
    return String(res.stdout).split("\0").filter(Boolean);
  };
  const fold = nameFold(repo);
  const had = new Map(git("ls-tree", "-r", "-z", mergeBase).filter((l) => l.startsWith("120000 ")).map((l) => l.slice(l.indexOf("\t") + 1)).map((p) => [fold(p), p]));
  const names = links.map((l) => had.get(fold(l)));
  return names.every(Boolean) && git("diff", "--name-only", "-z", "--no-renames", mergeBase, "--", ...names.map((p) => `:(top,literal)${p}`)).length === 0;
}

/** The path from one to the other with "/", spelled as git lists it. */
const posixRel = (from, to) => gitName(relative(from, to).split(sep).join("/"));

const BASE_BATCH_BYTES = 64 * 1024 * 1024;

/**
 * What the paths that differ between the merge base and the working tree were at the merge base, for withBaseView: the
 * whole repository, not only the scanned directory, because the scan also reads configuration, tokens and stylesheets
 * beside it. Names git tracks but a sparse checkout left out are not in it: the first scan did not see them either.
 */
function readBaseEntries(changed, root, target) {
  const fail = (what, detail = "") => {
    throw new Error(`--changed-lines ${changed.baseRef}: the merge base cannot be read (${what}${detail && `: ${safeErr(detail)}`})`);
  };
  const git = (args, opts = {}) => {
    const res = runSafeGit(root, args, { maxBuffer: 1024 * 1024 * 1024, ...opts });
    if (res.error || res.status !== 0) fail(`git ${args[0]}`, res.error || res.stderr);
    return res.stdout;
  };
  const isThere = (path) => {
    try {
      return Boolean(lstatSync(path));
    } catch {
      return false; // also ENOTDIR: a file now has the name of a directory that was left out
    }
  };
  const [submodules, untracked] = [[], new Set()];
  const entries = Object.assign(new Map(), { submodules, untracked });
  const blobs = [];
  const raw = git(["diff", "--raw", "-z", "--no-abbrev", "--no-renames", "--ignore-submodules=dirty", changed.mergeBase, "--"]).split("\0");
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const m = /^:(\d+) (\d+) ([0-9a-f]+) /.exec(raw[i]);
    if (!m) fail("git diff", "unexpected output");
    const path = gitName(raw[i + 1]);
    // Names no checkout would write can be in a tree made by hand: a directory listing with ".." in it never ends.
    if (/(?:^|\/)(?:\.{0,2}|\.git)(?:\/|$)/i.test(path) || (sep === "\\" && path.includes("\\"))) continue;
    if (m[1] === "160000" && m[2] === "160000") {
      submodules.push(path); // a moved submodule: its files count as changed anyway
      continue;
    }
    if (m[2] !== "000000" && !isThere(join(root, raw[i + 1]))) continue; // left out by a sparse checkout
    const type = m[1] === "120000" ? "link" : "file";
    entries.set(path, m[1] === "000000" || m[1] === "160000" ? null : { type, id: m[3], isGone: m[2] === "000000" });
    if (entries.get(path)) blobs.push(entries.get(path));
  }
  for (const p of git(["ls-files", "--others", "--exclude-standard", "-z"]).split("\0")) {
    const path = gitName(p.replace(/\/$/, ""));
    if (path && !entries.has(path)) untracked.add(path) && entries.set(path, null); // one that is there was only taken out of the index
  }
  if (blobs.length === 0) return entries;

  // In a partial clone, get what is missing first: `git diff` asks for all it will compare in one request, where
  // `cat-file` would start a fetch for each object. gitChangedLines did that for the scanned directory; this one is for
  // the files beside it, and its result is not needed. ponytail: above 500 files it asks for the whole diff (argv limit).
  const beside = [...entries].filter(([path, e]) => e && !isWithinDirCaseSafe(target, join(root, path))).map(([path]) => `:(top,literal)${path}`);
  if (beside.length > 0 && runSafeGit(root, ["config", "--get-regexp", "^(extensions\\.partialclone|remote\\..*\\.promisor)$"]).status === 0) {
    git(["diff", "--shortstat", "--no-renames", "--ignore-submodules=dirty", changed.mergeBase, "--", ...(beside.length > 500 ? [] : beside)]);
  }
  const sizes = git(["cat-file", "--batch-check"], { input: blobs.map((b) => `${b.id}\n`).join("") }).split("\n");
  const missing = sizes.filter((l) => l.endsWith(" missing")).length;
  if (missing > 0) fail(`${missing} object(s) of the changed files are missing from this clone`);
  blobs.forEach((b, i) => (b.size = Number(sizes[i].split(" ")[2])));
  const load = (list) => {
    const out = git(["cat-file", "--batch"], { encoding: null, input: list.map((b) => `${b.id}\n`).join("") });
    let at = 0;
    for (const b of list) {
      const start = out.indexOf(10, at) + 1;
      b.bytes = out.subarray(start, start + b.size);
      at = start + b.size + 1;
    }
  };
  // Read when the scan first asks, together with the ones that follow: most changed files are read, large images are not.
  blobs.forEach((b, i) => {
    b.read = () => {
      if (!b.bytes) {
        const part = [b];
        for (let bytes = b.size, k = i + 1; k < blobs.length && bytes + blobs[k].size <= BASE_BATCH_BYTES; k++) {
          if (blobs[k].bytes || blobs[k].size > 1_000_000) continue;
          part.push(blobs[k]);
          bytes += blobs[k].size;
        }
        load(part);
      }
      return b.bytes;
    };
  });
  return entries;
}

const TIER_RANK = { floor: 0, reflex: 1, finish: 2 };

/**
 * Which lines changed is only a guess at what a change causes. So the merge base decides about the "pre-existing" findings
 * of `lists` in files the diff touches: `scan` runs once more, in a view of the checkout as it was (lib/base-view.mjs),
 * and one stays "pre-existing" only when that run has a finding of the same rule on the line it comes from, at the same
 * tier or a more severe one, for at least as many defects (`defectCount`). Each finding of the merge base answers for one
 * finding. The others become "changed".
 *
 * `scan({ files, was, wanted })` returns the findings with `file` relative to `baseDir`, one list for each of `lists`.
 * `files.has(absPath)`: the files to scan, under the names they had (`every` is given these relative to `baseDir`); `was(path)`: the name an input file (DESIGN.md, a
 * --ds-css stylesheet) had, or null when there was none; `wanted`: the findings in question. It must be synchronous and
 * must not start workers. It is not called when there is nothing to confirm.
 *
 * The merge base is what a change repairs, so what is broken only there does not stop the gate. An input file that makes
 * `scan` throw counts as absent at the merge base, and `scan` runs again without it. When the error names none, there are
 * no old findings: a file taken away by guess could make one up, because a stylesheet or a waiver can also be what kept a
 * finding away. A failure of git itself still throws.
 *
 * With a finding baseline, `opts.baseline` is its path, `opts.waived` the list of the waived findings, and `opts.scope` the
 * directory of --scope. Then it also returns what the comparison needs of the merge base (assignFromBase in audit-diff.mjs),
 * or null when no finding of `lists[0]` is in a file that the diff touches; `scan` runs for all those files, and its result
 * has the lists `waived` and `files`. A finding of another file was there as it is now.
 */
export function confirmPreExisting(changed, baseDir, lists, scan, opts = {}) {
  const dir = resolve(baseDir);
  const root = canonPathSimple(changed.repoRoot);
  const target = canonPathSimple(baseDir);
  const wanted = lists.map((list) => list.filter((f) => f.scope === "pre-existing" && changed.entryFor(findingRel(f, baseDir))));
  const entryOf = (f) => (f.scope === "project" || !f.file ? null : changed.entryFor(findingRel(f, baseDir)));
  // What git ignores is no part of the change. It counts as unchanged here, and the baseline has the last word.
  const isIgnored = (f) => entryOf(f)?.status === "ignored";
  const isTouched = (f) => Boolean(entryOf(f)) && !isIgnored(f);
  const isFull = Boolean(opts.waived) && lists[0].some(isTouched);
  if (!isFull && wanted.every((list) => list.length === 0)) return null;
  const entries = readBaseEntries(changed, root, target);
  const asked = isFull ? [lists[0], opts.waived].flat().filter(isTouched) : wanted.flat();
  const names = new Set(asked.flatMap((f) => [findingRel(f, baseDir), changed.baseOf(findingRel(f, baseDir)).path]));
  if (isFull) {
    const inScope = opts.scope ? resolve(target, opts.scope) : target;
    for (const [path, entry] of entries) {
      const full = join(root, path);
      const rel = entry?.type === "file" && isWithinDirCaseSafe(inScope, full) ? posixRel(target, full) : "";
      if (rel && (entry.isGone || changed.entryFor(rel))) names.add(rel); // not one that differs in its line ends alone
    }
  }
  // Nobody knows since when an untracked baseline is there (CI can get it from the base branch): the change did not write it.
  const baselineAt = isFull && posixRel(root, canonPathSimple(opts.baseline));
  if (entries.untracked.has(baselineAt)) entries.delete(baselineAt);
  let gitError = null;
  for (const entry of entries.values()) {
    if (!entry) continue;
    const { read } = entry;
    entry.read = () => {
      try {
        return read();
      } catch (err) {
        gitError = err; // a scanner may take this for a file it cannot read
        throw err;
      }
    };
  }
  // The input file (or a directory in its place) an error names: the longest path of the diff in it, or "".
  const culprit = (why) => {
    const text = why.split(sep).join("/");
    let named = "";
    for (const [p, entry] of entries) {
      for (let at = entry ? p : ""; at.length > named.length; at = at.slice(0, Math.max(at.lastIndexOf("/"), 0))) {
        const i = /\.(?:jsonc?|md|ya?ml|txt)$/i.test(at) ? text.lastIndexOf(at) : -1;
        if (i !== -1 && !/[\w.-]/.test(text[i - 1] ?? "")) named = at;
      }
    }
    return named;
  };
  const nothing = lists.map(() => []);
  const scanBase = (input) => {
    if (!existsSync(dir)) return nothing; // the scanned directory is new
    try {
      const results = scan(input);
      if (gitError) throw gitError;
      return results;
    } catch (err) {
      if (gitError) throw gitError;
      const why = safeErr(err);
      const path = culprit(why);
      console.error(`--changed-lines ${changed.baseRef}: ${path ? `${escCtl(path)} cannot be used as it was at the merge base and counts as absent there` : "the merge base cannot be scanned; findings in changed files count as new"} (${why})`);
      if (!path) return nothing;
      for (const p of entries.keys()) if (p === path || p.startsWith(`${path}/`)) entries.set(p, null);
      return null;
    }
  };
  const lineOf = (f) => (Number.isInteger(Number(f.line)) && Number(f.line) >= 1 ? Number(f.line) : 0);
  const view = () => withBaseView(root, entries, () => {
    const results = scanBase({
      wanted: isFull ? lists[0].filter(isTouched) : wanted.flat(),
      files: { has: (abs) => names.has(posixRel(dir, abs)), every: (test) => [...names].every(test) },
      was: (p) => {
        const now = [baseDir, "."].map((d) => resolve(d, String(p).trim()));
        const from = now.map((x) => changed.baseOf(posixRel(target, canonPathSimple(x))).from).filter(Boolean).map((x) => join(dir, x));
        return [...now, ...from].find((x) => existsSync(x)) || null;
      },
    });
    return results && Object.assign(results.map((list) => {
      const tiers = new Map();
      for (const f of list) {
        const key = `${posixRel(target, canonPathSimple(resolve(target, String(f.file || ""))))}\0${f.ruleId}\0${lineOf(f)}`;
        tiers.set(key, [...(tiers.get(key) || []), { f, rank: TIER_RANK[f.tier] ?? 9, count: f.defectCount ?? Infinity }]);
      }
      return tiers;
    }), { active: results[0], waived: results.waived ?? [], files: results.files });
  });
  const pairs = new Map(); // finding -> what it was at the merge base
  let had = null;
  while (!had) had = view(); // each round takes one file away
  wanted.forEach((list, i) => {
    for (const f of list) {
      const from = changed.baseOf(findingRel(f, baseDir));
      const tiers = had[i].get(`${from.path}\0${f.ruleId}\0${lineOf(f) && from.line(lineOf(f))}`) || [];
      // The least severe one that is severe enough, so that a more severe one is left for a more severe finding.
      const [best] = tiers.filter(({ rank, count }) => rank <= (TIER_RANK[f.tier] ?? 9) && count >= (f.defectCount ?? 0)).sort((a, b) => b.rank - a.rank || a.count - b.count);
      if (best) pairs.set(f, tiers.splice(tiers.indexOf(best), 1)[0].f);
      else f.scope = "changed";
    }
  });
  if (!isFull) return null;
  const [findings, waived] = [[had.active, lists[0]], [had.waived, opts.waived]].map(([then, now]) => {
    const same = now.filter((f) => !isTouched(f));
    for (const f of same) pairs.set(f, f);
    return [...same, ...then.filter((f) => names.has(findingRel(f, baseDir)))];
  });
  return {
    findings,
    waived,
    pairs,
    files: had.files,
    isTouched,
    // Git does not track the file, or knows only that the submodule has another commit.
    isOfUnknownPast: (f) => (isIgnored(f) && !names.has(findingRel(f, baseDir))) || entries.submodules.some((dir) => isWithinDirCaseSafe(join(root, dir), join(target, findingRel(f, baseDir)))),
    pathOf: (file) => changed.baseOf(file).path,
    view: (fn) => withBaseView(root, entries, fn),
  };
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

// Line index where the comment that line idx is part of ends, when the line holds nothing else; else -1. A finding there
// is about the comment (an unused or rejected `dsaf-ignore`), not about the code below it.
function commentEndIdx(src, idx, lastIdx) {
  const m = /^\s*(?:(\/\/)|\{?\s*(<!--|\/\*))/.exec(src[idx]);
  if (m?.[1]) return idx;
  const close = m?.[2] === "/*" ? "*/" : "-->";
  if (!m) {
    // In the middle of a markup comment that starts above?
    let k = idx - 1;
    while (k >= Math.max(0, idx - SPAN_MAX_LINES + 1) && !src[k].includes("<!--") && !src[k].includes("-->")) k--;
    if (k < 0 || src[k].lastIndexOf("<!--") <= src[k].lastIndexOf("-->")) return -1;
  }
  for (let i = idx, from = m ? m[0].length : 0; i <= lastIdx; i++, from = 0) {
    const at = src[i].indexOf(close, from);
    if (at !== -1) return i > idx || /^\s*\}?\s*$/.test(src[i].slice(at + close.length)) ? i : -1;
  }
  return -1;
}

/**
 * The 1-based line span [first, last] of the element or declaration a finding at `line` is about, from the source
 * lines `src`. In markup or script: from the opening tag on that line (the one at or before `column` when given) to its
 * closing `>`; a finding on a line inside a multi-line opening tag spans that whole tag; on a comment, to its end. Otherwise, and in stylesheets:
 * to the `;` or `}` that ends the declaration. At most SPAN_MAX_LINES lines; an unclosed construct takes the whole
 * window, so a doubtful finding near a change gates.
 */
export function findingLineSpan(src, line, { column, stylesheet = false } = {}) {
  const idx = line - 1;
  if (!Array.isArray(src) || idx < 0 || idx >= src.length) return [line, line];
  const lastIdx = Math.min(src.length - 1, idx + SPAN_MAX_LINES - 1);
  const commentEnd = commentEndIdx(src, idx, lastIdx);
  if (commentEnd !== -1) return [line, commentEnd + 1];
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

/** The path of a finding relative to `baseDir` with "/", as in `changed.files`; "" when it names no file. */
const findingRel = (f, baseDir) => (f.file ? posixRel(baseDir, resolve(baseDir, String(f.file))) : "");

/** Findings about the project rather than a source line. They are never demoted to pre-existing. */
export const CHANGED_LINES_PROJECT_RULES = new Set([
  "dsaf/policy-changed",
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
 * a file-level finding in an edited file, or the file is neither in the diff nor in the base commit (`changed.entryFor`:
 * git-ignored output, a file of a submodule whose pointer moved, one behind a link that changed); "pre-existing": anywhere else in a file that exists; "project": not tied to a source line (project-level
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
    const rel = findingRel(f, baseDir);
    const abs = rel ? resolve(baseDir, rel) : "";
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
      const entry = typeof changed.entryFor === "function" ? changed.entryFor(rel) : changed.files.get(rel);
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

/**
 * One `dsaf/policy-changed` finding (Finish, project-level) for every file that decides what the gate reports and is
 * itself added, changed or deleted since the merge base: the dsaf.config.json and .dsaf/waivers.json in force for
 * `dir`, the ones a deletion took out of force, and `paths` (the config chain, a finding baseline). Files outside the
 * repository cannot be in its diff. The callers add these after rule levels, `ignores`, waivers and the baseline are
 * applied: the changed policy must not be able to hide its own change.
 */
export function policyChangeFindings(changed, dir, { config = null, paths = [] } = {}) {
  const real = (p) => {
    try {
      return realpathSync.native(p); // as git spells it: long names on Windows, the case on disk
    } catch {
      return null;
    }
  };
  const root = real(changed.repoRoot);
  const start = real(resolve(dir));
  if (!root || !start) return [];
  const relOf = (abs) => {
    const rel = slashPath(relative(root, abs));
    return rel && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel) ? rel : null;
  };
  const rels = new Set();
  const add = (p) => {
    if (!p) return;
    const abs = resolve(String(p));
    const parent = real(dirname(abs));
    // The link itself and what it points to: either can be in the diff.
    for (const cand of [parent && join(parent, basename(abs)), real(abs)]) if (cand && relOf(cand)) rels.add(relOf(cand));
  };
  const nearest = (...name) => {
    for (let cur = start; ; cur = dirname(cur)) {
      const file = join(cur, ...name);
      if (relOf(file)) rels.add(relOf(file));
      let there = true;
      try {
        lstatSync(file);
      } catch {
        there = false;
      }
      if (there || cur === root || dirname(cur) === cur) return;
    }
  };
  // A run with --config <file outside the repository> does not take its policy from the repository's dsaf.config.json.
  const externalConfig = config?.path && real(config.path) && !relOf(real(config.path));
  if (!externalConfig) nearest("dsaf.config.json");
  nearest(".dsaf", "waivers.json");
  for (const p of [...(config?.sources || []), ...paths]) add(p);

  if (rels.size === 0) return []; // without a path the git commands below would list every file
  const git = (args) => {
    const res = runSafeGit(root, ["-c", "core.quotePath=false", ...args, "--", ...[...rels].map((r) => `:(top,literal)${r}`)]);
    if (res.error || res.status !== 0) throw new Error(`--changed-lines ${changed.baseRef}: git ${args[0]} failed for the policy files (${safeErr(res.error || res.stderr)})`);
    return String(res.stdout || "").split("\0").filter(Boolean);
  };
  const status = new Map(); // only paths of `rels`: a pathspec that names a directory lists what is in it
  const ns = git(["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=dirty", "--no-renames", "-z", "--name-status", changed.mergeBase]);
  for (let i = 0; i + 1 < ns.length; i += 2) if (rels.has(ns[i + 1])) status.set(ns[i + 1], { A: "added", D: "deleted" }[ns[i][0]] || "changed");
  for (const p of git(["ls-files", "--others", "--exclude-standard", "-z"])) if (rels.has(p)) status.set(p, "added");
  const EFFECT = {
    "dsaf.config.json": "It sets rule levels, ignored paths and the gate profile",
    "waivers.json": "It takes findings out of the gate",
  };
  return [...status].sort(([a], [b]) => (a < b ? -1 : 1)).map(([rel, what]) => ({
    file: slashPath(relative(start, join(root, rel))),
    line: 1,
    ruleId: "dsaf/policy-changed",
    tier: "finish",
    severity: "note",
    message: `${rel} was ${what} in this diff. ${EFFECT[basename(rel)] || "It decides which findings this gate reports"}: review it as a policy change.`,
    scope: "project",
  }));
}

/**
 * The files `hook check --changed <ref>` scans: `has(absPath)` is true for a file under `dir` that differs from `ref` or
 * is untracked, for one behind a link that does, and for a file of a moved submodule. With `changedLines` (the result of
 * --changed-lines) also for every file that one judges by its changes, so that together they gate what it gates alone.
 */
export function changedFilesFilter(dir, ref, changedLines = null) {
  const sets = [gitChangedLines(dir, ref, { label: "--changed", fromRef: true, quiet: Boolean(changedLines) }), changedLines].filter(Boolean);
  return { has: (abs) => sets.some((c) => c.entryFor(posixRel(resolve(dir), abs)) !== null) };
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

/** R14-gate-1: changes git shows no text diff for, and files that are in neither the diff nor the base commit. */
function selfTestGitUnseenChanges() {
  const repo = mkdtempSync(join(tmpdir(), "dsaf-changed-lines-unseen-"));
  try {
    const gitIn = (dir, ...a) => spawnSync("git", ["-C", dir, "-c", "user.name=DSAF Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" });
    const git = (...a) => gitIn(repo, ...a);
    const put = (name, text) => {
      mkdirSync(dirname(join(repo, name)), { recursive: true });
      writeFileSync(join(repo, name), text);
    };
    const page = (body) => `<main>\n${body}\n</main>\n`;
    assert.equal(git("init", "-q").status, 0);
    // Two embedded repositories, added as submodule pointers (mode 160000): one will move, one will not.
    for (const sub of ["moved", "still"]) {
      put(`${sub}/page.html`, page("<p>a</p>"));
      assert.equal(gitIn(join(repo, sub), "init", "-q").status, 0);
      gitIn(join(repo, sub), "add", "-A");
      assert.equal(gitIn(join(repo, sub), "commit", "-q", "-m", "init").status, 0);
    }
    put(".gitignore", "out/\n");
    put("attr.html", page("<p>a</p>"));
    put("plain.html", page('<img src="a.png">'));
    put("u16.html", page("<p>a</p>"));
    git("add", "-A");
    assert.equal(git("commit", "-q", "-m", "init").status, 0);
    assert.match(git("ls-files", "-s", "moved").stdout, /^160000 /, "the embedded repository is a submodule pointer");

    put(".gitattributes", "attr.html -diff\n");
    put("attr.html", page('<img src="a.png">'));
    writeFileSync(join(repo, "u16.html"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(page('<img src="a.png">'), "utf16le")]));
    put("out/gen.html", page('<img src="a.png">'));
    put("moved/page.html", page('<img src="a.png">'));
    gitIn(join(repo, "moved"), "add", "-A");
    assert.equal(gitIn(join(repo, "moved"), "commit", "-q", "-m", "edit").status, 0);

    const changed = gitChangedLines(repo, "HEAD");
    assert.equal(changed.files.get("attr.html")?.lines, "all", "R14-gate-1: a file with the -diff attribute has no hunks: every line counts as changed");
    assert.equal(changed.files.get("u16.html")?.lines, "all", "R14-gate-1: a file git calls binary (UTF-16) counts as changed on every line");
    assert.equal(changed.files.has("plain.html"), false);
    assert.equal(changed.files.has("moved"), true, "R14-gate-1: a moved submodule pointer is in the diff");
    assert.equal(changed.files.has("still"), false);
    assert.equal(Object.keys(changed).includes("entryFor"), false, "entryFor is not serialised");
    const findings = ["attr.html", "u16.html", "plain.html", "out/gen.html", "moved/page.html", "still/page.html"].map((file) => ({ ruleId: "dsaf/a11y-image-alt", tier: "floor", file, line: 2 }));
    classifyFindingsByChangedLines(findings, changed, repo);
    assert.deepEqual(
      findings.map((x) => `${x.file}:${x.scope}`),
      [
        "attr.html:changed", // was "pre-existing": the PR itself can add the attribute
        "u16.html:changed",
        "plain.html:pre-existing", // tracked and not in the diff
        "out/gen.html:changed", // git-ignored: not in the base commit
        "moved/page.html:changed", // the submodule pointer moved
        "still/page.html:pre-existing", // the submodule pointer did not move
      ],
      "R14-gate-1"
    );
    // A hand-built map (no entryFor) keeps the earlier rule: a file without an entry is pre-existing.
    const bare = [{ ruleId: "dsaf/x", tier: "floor", file: "out/gen.html", line: 2 }];
    classifyFindingsByChangedLines(bare, { baseRef: "HEAD", mergeBase: changed.mergeBase, files: new Map() }, repo);
    assert.equal(bare[0].scope, "pre-existing");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
  const binary = new Set();
  const parsed = parseChangedLines(
    ["diff --git a/x.html b/x.html", "Binary files a/x.html and b/x.html differ", "diff --git a/t.txt b/t.txt", "+++ b/t.txt", "@@ -1 +1 @@", "-Binary files a/no and b/no differ", "+Binary files a/no and b/no differ", 'Binary files "a/q\\"1" and "b/q\\"2" differ', "Binary files /dev/null and b/n and b/m differ"].join("\n"),
    binary
  );
  assert.deepEqual([...parsed.keys()], ["t.txt"]);
  assert.deepEqual([...binary].sort(), ["m", "n and b/m", 'q"2', "x.html"], "R14-gate-1: a marker inside a hunk body is content; quoted names and names holding ' and ' are read");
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
  // R14-gate-32: a finding on a comment is about the comment, not about the 40 lines below it.
  const notes = ["<!-- dsaf-ignore x -- y -->", "<p>a</p>", "<!-- dsaf-ignore x --", "  <b> y", "-->", "{/* dsaf-ignore x */}", "// dsaf-ignore x", "text", "/* a */ color: red", "--x: 1;", "<!-- a --> <img", ">"];
  for (const [line, last] of [[1, 1], [3, 5], [4, 5], [6, 6], [7, 7], [9, 10], [11, 12]]) assert.deepEqual(findingLineSpan(notes, line), [line, last], `R14-gate-32: line ${line}`);
  assert.deepEqual(findingLineSpan(["/* dsaf-ignore x", " y */", "a {", "b", "c: d;"], 1, { stylesheet: true }), [1, 2], "R14-gate-32: a stylesheet comment");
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
  selfTestGitUnseenChanges();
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
  console.log("CHANGED_LINES_SELF_TEST_PASSED (diff parsing + deletions + spans + ref rule + scope classification + git scenarios + CRLF work tree + binary/ignored/submodule files)");
  return 0;
}

if (isDirectCliEntry(import.meta.url)) {
  if (process.argv.includes("--self-test")) process.exit(runSelfTest());
  console.error("changed-lines.mjs is an internal module (use --self-test).");
  process.exit(2);
}
