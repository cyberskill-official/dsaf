#!/usr/bin/env node
/**
 * One place to change the version: `node scripts/bump-version.mjs <new-version>` (or `--check`).
 *
 * The version string is repeated in ~25 script constants, self-test assertions, fixtures and doc headers because the
 * skill under `skill/` is installed on its own (without package.json) and must carry its version. This script is the
 * single source of that repetition: it rewrites every occurrence of the current package.json version.
 * ponytail: textual replace, safe only because a full semver string is unambiguous; history files are excluded below.
 */
import { readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ROOTS = ["package.json", "README.md", "action.yml", "bin", "scripts", "skill", "docs", "examples", "fixtures", "benchmarks", "schemas", "tests"];
// History and records of past releases keep the version they were written for.
const SKIP_FILES = new Set(["RELEASE_NOTES.md", "handoff.md", "benchmarks/accuracy/COMPARISON.md"]);
const SKIP_DIRS = new Set(["node_modules", ".git", ".cache"]);
// "was re-run on the same cases": the benchmark paragraph names the version that was measured.
const SKIP_LINE = /What.s New in|compareSemver\(|since: "|was re-run on the same cases/;
const TEXT_EXT = /\.(mjs|js|cjs|ts|json|md|yml|yaml|html|css|txt)$/;
const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

function* walk(abs) {
  const st = statSync(abs);
  if (st.isFile()) return void (yield abs);
  for (const name of readdirSync(abs).sort()) {
    if (SKIP_DIRS.has(name)) continue;
    yield* walk(join(abs, name));
  }
}

function occurrences(version) {
  const hits = [];
  for (const r of ROOTS) {
    let files;
    try {
      files = [...walk(join(ROOT, r))];
    } catch {
      continue;
    }
    for (const file of files) {
      const rel = relative(ROOT, file).split("\\").join("/");
      if (SKIP_FILES.has(rel) || !TEXT_EXT.test(rel)) continue;
      const lines = readFileSync(file, "utf8").split("\n");
      const idx = lines.flatMap((l, i) => (l.includes(version) && !SKIP_LINE.test(l) ? [i] : []));
      if (idx.length) hits.push({ file, rel, lines, idx });
    }
  }
  return hits;
}

const current = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
const arg = process.argv[2];
if (!arg || arg === "--help") {
  console.log(`Usage: node scripts/bump-version.mjs <new-version> | --check\nCurrent version: ${current}`);
  process.exit(arg ? 0 : 2);
}
if (arg === "--check") {
  const hits = occurrences(current);
  console.log(`BUMP_VERSION_CHECK: ${current} appears on ${hits.reduce((n, h) => n + h.idx.length, 0)} lines in ${hits.length} files`);
  process.exit(0);
}
if (!SEMVER.test(arg)) {
  console.error(`ERROR: '${arg}' is not a semver version.`);
  process.exit(2);
}
if (arg === current) {
  console.error(`ERROR: version is already ${current}.`);
  process.exit(2);
}
const hits = occurrences(current);
for (const h of hits) {
  for (const i of h.idx) h.lines[i] = h.lines[i].split(current).join(arg);
  writeFileSync(h.file, h.lines.join("\n"));
}
console.log(`BUMPED ${current} -> ${arg}: ${hits.reduce((n, h) => n + h.idx.length, 0)} lines in ${hits.length} files.`);
console.log("Next: add the RELEASE_NOTES.md entry, run `node scripts/generate-rule-docs.mjs`, `UPDATE_GOLDEN=1 npm run test:schemas`, then `npm test`.");
