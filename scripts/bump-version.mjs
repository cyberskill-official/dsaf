#!/usr/bin/env node
/**
 * One place to change the version:
 *   node scripts/bump-version.mjs <new-version> [--release-notes] [--no-sync]
 *   node scripts/bump-version.mjs --next [--release-notes] [--no-sync]
 *   node scripts/bump-version.mjs --check
 *
 * The skill under `skill/` is installed on its own (without package.json), so it carries its version as one literal:
 * `DSAF_VERSION` in skill/scripts/version.mjs. Every `*_VERSION` constant in skill/scripts aliases it, and self-tests
 * and generated output read those constants. Outside code, the current version is a literal only in the files listed
 * in VERSION_LITERAL_FILES below, each with the reason; the bump rewrites exactly those files. Generated copies are left
 * to their generators, which the bump runs unless --no-sync: scripts/sync-claude-plugin.mjs writes plugins/ and
 * .claude-plugin/ from package.json and skill/, and scripts/generate-rule-docs.mjs writes the version sentences in
 * README.md, docs/index.md and docs/getting-started.md.
 * --check fails when the set of files that contain the current version differs from VERSION_LITERAL_FILES (a stray
 * literal, or a listed file that lost it), when the plugin manifests or RELEASE_NOTES.md are out of step, when
 * version.mjs differs from package.json, or when any `*_VERSION` constant in skill/scripts is not `DSAF_VERSION`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runSafeGit } from "../skill/scripts/ci-report.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
/** stdout of a read-only git command, through the same hardened runner the CLI uses; throws when git fails. */
function gitOut(cwd, args, maxBuffer) {
  const res = runSafeGit(cwd, args, maxBuffer ? { maxBuffer } : {});
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`git ${args[0]} failed: ${String(res.stderr || "").trim()}`);
  return String(res.stdout || "");
}
/**
 * The only files that may carry the current version as a literal, and why. Everything else uses DSAF_VERSION, states
 * no version, or records a past one. A file that should change this list needs a reason written here.
 */
export const VERSION_LITERAL_FILES = {
  "package.json": "npm reads the package version; bin/dsaf.mjs prints it.",
  "skill/scripts/version.mjs": "DSAF_VERSION, the single source for all code under skill/ (installed without package.json).",
  "skill/SKILL.md": "the description's `DSAF v<version>` is how `dsaf update` detects the version of an installed skill.",
  "README.md": "copy-paste npm and GitHub Action pins; the rule-count sentence is written by generate-rule-docs.mjs.",
  "docs/index.md": "copy-paste GitHub Action pin; the release row is written by generate-rule-docs.mjs.",
  "docs/getting-started.md": "the rule-count sentence, written by generate-rule-docs.mjs.",
  "docs/ci-recipes.md": "copy-paste CI recipes pin the exact version.",
  "docs/configuration.md": "copy-paste command pins the exact version.",
  "docs/exit-codes.md": "copy-paste command pins the exact version.",
  "docs/ai-agents.md": "shows the exact pinned command that project-scope setup writes.",
  "docs/network-and-privacy.md": "lists the exact pinned commands that setup writes.",
  "docs/public/demo/sample-report.html": "static demo of the HTML report, which prints the version (scripts/verify-repo.mjs checks it).",
};
// Generated from package.json and skill/ by scripts/sync-claude-plugin.mjs (checked by its --check), so not scanned here.
const GENERATED_DIRS = new Set(["plugins", ".claude-plugin"]);
// Lines owned by scripts/generate-rule-docs.mjs (COUNT_TARGETS with {version}); the bump leaves them to that generator.
const GENERATED_LINE = /Version `v?\d[^`]*` (?:ships|includes) \*\*\d+ audit rules\*\*|^\| \*\*v\d[^*]*\*\* \| \*\*\d+ audit rules\*\*/;
// History and records of past releases keep the version they were written for.
const SKIP_FILES = new Set(["RELEASE_NOTES.md", "handoff.md", "benchmarks/accuracy/COMPARISON.md", "benchmarks/comparison/package-lock.json", "docs/package-lock.json", "benchmarks/comparison/results.json", "benchmarks/accuracy/SCORECARD.md", "benchmarks/accuracy/scorecard.json", "benchmarks/design-system/competitors/results-2026-12-12.json"]);
const SKIP_DIRS = new Set(["node_modules", ".git", ".cache", "cache", "dist"]);
const SKIP_LINE = /What.s New in|compareSemver\(|[sS]ince: "|\*\*Since:\*\*|\*\*DSAF \(|Empty since \d|\bsince \d{4}\.\d|published build/;
// The one literal copy of the version under skill/, and the *_VERSION constants that track something else.
const VERSION_MODULE = "skill/scripts/version.mjs";
const FOREIGN_VERSION_CONSTANTS = new Set(["MCP_PROTOCOL_VERSION"]);
const TEXT_EXT = /\.(mjs|js|cjs|ts|json|md|yml|yaml|html|css|txt)$/;
const SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const CALVER = /^(\d{4})\.(1[0-2]|[1-9])\.([1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function makeVersionRe(version, global = false) {
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:(?<=[^0-9A-Za-z.]|^)|(?<=(?:^|[^0-9A-Za-z.])[vV]))${escaped}(?!\\.\\d|[0-9A-Za-z-+])`, global ? "g" : "");
}

function nextCalver(current, now = new Date()) {
  const m = CALVER.exec(String(current || "").trim());
  if (!m) {
    throw new Error(`Current version '${current}' is not CalVer (YYYY.M.INT); pass an explicit version instead of --next.`);
  }
  const counter = Number.parseInt(m[3], 10);
  return `${now.getUTCFullYear()}.${now.getUTCMonth() + 1}.${counter + 1}`;
}

function* walk(abs) {
  const st = lstatSync(abs);
  if (st.isSymbolicLink()) return;
  if (st.isFile()) return void (yield abs);
  if (!st.isDirectory()) return;
  for (const name of readdirSync(abs).sort()) {
    if (SKIP_DIRS.has(name)) continue;
    yield* walk(join(abs, name));
  }
}

/**
 * Lines that carry `version`. Default: every text file of the repository except history, dependencies and the
 * generated plugin copies (what --check compares with VERSION_LITERAL_FILES). With `rewrite`: only the listed files,
 * without the lines a generator owns (what the bump changes).
 */
/**
 * The repository's files under `root`, as { mode, files } with absolute paths. In a git work tree whose top level is
 * `root`: tracked files plus untracked files that are not ignored (`git ls-files --cached --others --exclude-standard`),
 * so build output such as audit-output/ is left out while a new, not yet committed file is still seen. Elsewhere (a
 * release tarball, a scratch copy without .git): every file under `root`, walked as before.
 * SKIP_DIRS and GENERATED_DIRS apply in both modes.
 */
export function repoFiles(root = ROOT) {
  const keep = (rel) => {
    const parts = rel.split("/");
    return !GENERATED_DIRS.has(parts[0]) && !parts.some((p) => SKIP_DIRS.has(p));
  };
  // Git itself says whether `root` is the top of a work tree: inside one, the prefix of the top directory is empty.
  // Comparing its --show-toplevel path with `root` is not reliable on Windows, where a temp directory is commonly
  // spelled with an 8.3 short name (RUNNER~1) that git reports in its long form.
  let atTop = false;
  try {
    const out = gitOut(root, ["rev-parse", "--is-inside-work-tree", "--show-prefix"]);
    const [inside, prefix = ""] = out.split(/\r?\n/);
    atTop = inside.trim() === "true" && prefix.trim() === "";
  } catch {
    atTop = false;
  }
  if (atTop) {
    const out = gitOut(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], 64 * 1024 * 1024);
    const rels = [...new Set(out.split("\0").filter(Boolean))].sort().filter(keep);
    const files = rels.map((rel) => join(root, rel)).filter((f) => existsSync(f) && lstatSync(f).isFile());
    return { mode: "git ls-files (tracked + untracked, not ignored)", files };
  }
  const files = readdirSync(root)
    .sort()
    .filter((name) => !SKIP_DIRS.has(name) && !GENERATED_DIRS.has(name))
    .flatMap((name) => [...walk(join(root, name))]);
  return { mode: "directory walk (not a git work tree)", files };
}

function occurrences(version, { rewrite = false, root = ROOT } = {}) {
  const hits = [];
  const verMatchRe = makeVersionRe(version, false);
  const listed = rewrite
    ? { mode: "VERSION_LITERAL_FILES", files: Object.keys(VERSION_LITERAL_FILES).map((rel) => join(root, rel)).filter((f) => existsSync(f)) }
    : repoFiles(root);
  hits.mode = listed.mode;
  for (const file of listed.files) {
    const rel = relative(root, file).split("\\").join("/");
    if (SKIP_FILES.has(rel) || !TEXT_EXT.test(rel)) continue;
    const lines = readFileSync(file, "utf8").split("\n");
    const idx = lines.flatMap((l, i) => (verMatchRe.test(l) && !SKIP_LINE.test(l) && !(rewrite && GENERATED_LINE.test(l)) ? [i] : []));
    if (idx.length) hits.push({ file, rel, lines, idx });
  }
  return hits;
}

/** The files that carry `version` must be exactly VERSION_LITERAL_FILES. */
function checkVersionLiteralFiles(hits, version) {
  const found = new Set(hits.map((h) => h.rel));
  const errors = [];
  for (const rel of [...found].filter((r) => !Object.hasOwn(VERSION_LITERAL_FILES, r)).sort()) {
    errors.push(`${rel} contains ${version} but is not in VERSION_LITERAL_FILES (scripts/bump-version.mjs): use DSAF_VERSION, drop the literal, or list the file with the reason it needs one`);
  }
  for (const rel of Object.keys(VERSION_LITERAL_FILES).filter((r) => !found.has(r))) {
    errors.push(`${rel} is in VERSION_LITERAL_FILES (${VERSION_LITERAL_FILES[rel]}) but does not contain ${version}: regenerate it (node scripts/generate-rule-docs.mjs) or remove it from the list`);
  }
  return errors;
}

/**
 * CalVer literals that a coming release will turn into the current version: newer than `current` with a higher counter
 * (the counter only grows). The bump to that version would then stop in checkVersionLiteralFiles, in the middle of a
 * release. An example of a future version takes a counter that is already used up, such as 2027.1.3.
 */
function futureVersionLiterals(current, { root = ROOT } = {}) {
  const cur = CALVER.exec(current);
  if (!cur) return [];
  const errors = [];
  for (const file of repoFiles(root).files) {
    const rel = relative(root, file).split("\\").join("/");
    if (SKIP_FILES.has(rel) || !TEXT_EXT.test(rel)) continue;
    readFileSync(file, "utf8").split("\n").forEach((line, i) => {
      if (SKIP_LINE.test(line)) return;
      for (const m of line.matchAll(/(?<![0-9A-Za-z.])v?(20\d\d)\.(1[0-2]|[1-9])\.([1-9]\d*)(?!\.?\d)/g)) {
        const months = (Number(m[1]) - Number(cur[1])) * 12 + Number(m[2]) - Number(cur[2]);
        if (months >= 0 && Number(m[3]) > Number(cur[3])) {
          errors.push(`${rel}:${i + 1} contains ${m[0]}, which a coming release may be called; its version bump would then fail. Use a past version, or a counter of at most ${cur[3]}`);
        }
      }
    });
  }
  return errors;
}

function collectGitReleaseBullets(targetVersion) {
  let range = "";
  try {
    const latestTag = gitOut(ROOT, ["describe", "--tags", "--abbrev=0", "--match", "v*.*.*"]).trim();
    if (latestTag) range = `${latestTag}..HEAD`;
  } catch {
    range = "";
  }
  const args = range ? ["log", range, "--pretty=format:%s"] : ["log", "-n", "20", "--pretty=format:%s"];
  try {
    const raw = gitOut(ROOT, args);
    const lines = raw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s && !/^chore\(release\):/i.test(s) && !/^release:\s*v?\d/i.test(s));
    if (lines.length > 0) {
      return lines.map((s) => `- ${s}`).join("\n");
    }
  } catch {
    // Ignore git log errors and fall back to default bullet.
  }
  return `- Release v${targetVersion}.`;
}

/**
 * The release notes with a `## v<targetVersion> (<date>)` section, or null when that section already exists. The body
 * of `## Unreleased` becomes the body of the new section and `## Unreleased` stays behind, empty. `## Unreleased` is not
 * the first line of the file (a title and an introduction precede it), so the heading is matched per line.
 * `gitBullets` is only called when there is nothing under `## Unreleased` to release.
 */
export function releaseNotesWithVersion(raw, targetVersion, todayIso, gitBullets) {
  const escaped = targetVersion.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`^## v${escaped}(?:\\s|$)`, "m").test(raw)) {
    return null;
  }

  const sectionHeading = `## v${targetVersion} (${todayIso})`;
  const unrelRe = /^## Unreleased[ \t]*\r?\n/m;
  const unrelMatch = unrelRe.exec(raw);

  if (unrelMatch) {
    const afterUnrel = raw.slice(unrelMatch.index + unrelMatch[0].length);
    const nextVersionMatch = /^## v\d/m.exec(afterUnrel);
    const unrelBody = (nextVersionMatch ? afterUnrel.slice(0, nextVersionMatch.index) : afterUnrel).trim();
    const rest = nextVersionMatch ? afterUnrel.slice(nextVersionMatch.index) : "";
    const prefix = raw.slice(0, unrelMatch.index);
    return `${prefix}## Unreleased\n\n${sectionHeading}\n\n${unrelBody.length > 0 ? unrelBody : gitBullets()}\n\n${rest}`;
  }

  const firstVersion = /^## v\d/m.exec(raw);
  if (firstVersion) {
    return `${raw.slice(0, firstVersion.index)}${sectionHeading}\n\n${gitBullets()}\n\n${raw.slice(firstVersion.index)}`;
  }
  const sep = raw.endsWith("\n") ? "\n" : "\n\n";
  return `${raw}${sep}${sectionHeading}\n\n${gitBullets()}\n`;
}

function updateReleaseNotes(targetVersion) {
  const notesPath = join(ROOT, "RELEASE_NOTES.md");
  const todayIso = new Date().toISOString().slice(0, 10);
  const raw = existsSync(notesPath) ? readFileSync(notesPath, "utf8") : "# Release notes\n";
  const updated = releaseNotesWithVersion(raw, targetVersion, todayIso, () => collectGitReleaseBullets(targetVersion));
  if (updated === null) return false;
  writeFileSync(notesPath, updated);
  return true;
}

/**
 * Every `*_VERSION` constant declared in skill/scripts must be `DSAF_VERSION` imported from version.mjs, and
 * version.mjs must hold `current`, so a hand-written literal constant fails the check instead of drifting.
 */
function checkVersionConstants(current) {
  const errors = [];
  const sourcePath = join(ROOT, VERSION_MODULE);
  if (!existsSync(sourcePath)) return { errors: [`Missing ${VERSION_MODULE}`], count: 0 };
  const m = /^export const DSAF_VERSION = "([^"]+)";$/m.exec(readFileSync(sourcePath, "utf8"));
  if (!m) errors.push(`${VERSION_MODULE} must declare export const DSAF_VERSION = "<version>";`);
  else if (m[1] !== current) errors.push(`${VERSION_MODULE} DSAF_VERSION (${m[1]}) != ${current}`);
  let count = 0;
  for (const file of walk(join(ROOT, "skill", "scripts"))) {
    if (!file.endsWith(".mjs") || file === sourcePath) continue;
    const rel = relative(ROOT, file).split("\\").join("/");
    const src = readFileSync(file, "utf8");
    for (const c of src.matchAll(/^[ \t]*(?:export[ \t]+)?const[ \t]+([A-Z][A-Z0-9_]*_VERSION)[ \t]*=[ \t]*([^;\n]+)/gm)) {
      if (FOREIGN_VERSION_CONSTANTS.has(c[1])) continue;
      count++;
      if (c[2].trim() !== "DSAF_VERSION") {
        errors.push(`${rel}: ${c[1]} = ${c[2].trim()}; use DSAF_VERSION from ./version.mjs`);
      } else if (!/import[ \t]*\{[^}]*\bDSAF_VERSION\b[^}]*\}[ \t]*from[ \t]*"(?:\.{1,2}\/)+version\.mjs"/.test(src)) {
        errors.push(`${rel}: ${c[1]} = DSAF_VERSION but DSAF_VERSION is not imported from version.mjs`);
      }
    }
  }
  return { errors, count };
}

function checkVersionParity(current) {
  const constants = checkVersionConstants(current);
  const hits = occurrences(current);
  const errors = [...constants.errors, ...checkVersionLiteralFiles(hits, current), ...futureVersionLiterals(current)];

  const pluginManifestPath = join(ROOT, "plugins", "dsaf", ".claude-plugin", "plugin.json");
  if (!existsSync(pluginManifestPath)) {
    errors.push("Missing plugins/dsaf/.claude-plugin/plugin.json");
  } else {
    const pluginJson = JSON.parse(readFileSync(pluginManifestPath, "utf8"));
    if (pluginJson.version !== current) {
      errors.push(`plugins/dsaf/.claude-plugin/plugin.json version (${pluginJson.version}) != ${current}`);
    }
  }

  const marketplacePath = join(ROOT, ".claude-plugin", "marketplace.json");
  if (!existsSync(marketplacePath)) {
    errors.push("Missing .claude-plugin/marketplace.json");
  } else {
    const mJson = JSON.parse(readFileSync(marketplacePath, "utf8"));
    const entryVer = mJson?.plugins?.[0]?.version;
    if (entryVer !== current) {
      errors.push(`.claude-plugin/marketplace.json plugins[0].version (${entryVer}) != ${current}`);
    }
  }

  const notesPath = join(ROOT, "RELEASE_NOTES.md");
  if (!existsSync(notesPath)) {
    errors.push("Missing RELEASE_NOTES.md");
  } else {
    const notesTxt = readFileSync(notesPath, "utf8");
    const escaped = current.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (!new RegExp(`^## v${escaped}(?:\\s|$)`, "m").test(notesTxt)) {
      errors.push(`RELEASE_NOTES.md missing "## v${current}" section`);
    }
  }

  return { hits, errors, constants: constants.count };
}

function main() {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        check: { type: "boolean", default: false },
        next: { type: "boolean", default: false },
        "release-notes": { type: "boolean", default: false },
        "no-sync": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
        "self-test": { type: "boolean", default: false },
      },
    }));
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }

  if (values["self-test"]) {
    selfTest();
    process.exit(0);
  }
  const current = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
  if (values.help) {
    console.log(
      `Usage: node scripts/bump-version.mjs (<new-version> | --next | --check) [--release-notes] [--no-sync]\nCurrent version: ${current}`
    );
    process.exit(0);
  }
  if (values.check) {
    const { hits, errors, constants } = checkVersionParity(current);
    if (errors.length > 0) {
      for (const e of errors) console.error(`ERROR: ${e}`);
      process.exit(1);
    }
    console.log(
      `BUMP_VERSION_CHECK: ${current} appears on ${hits.reduce((n, h) => n + h.idx.length, 0)} lines in ${hits.length} files, exactly VERSION_LITERAL_FILES (plugins/ and .claude-plugin/ are generated); ${constants} *_VERSION constants in skill/scripts alias DSAF_VERSION; files from ${hits.mode}`
    );
    process.exit(0);
  }

  if (!values.next && positionals.length === 0) {
    console.log(
      `Usage: node scripts/bump-version.mjs (<new-version> | --next | --check) [--release-notes] [--no-sync]\nCurrent version: ${current}`
    );
    process.exit(2);
  }
  if (values.next && positionals.length > 0) {
    console.error("ERROR: --next cannot be combined with an explicit positional version.");
    process.exit(2);
  }
  if (positionals.length > 1) {
    console.error(`ERROR: unexpected positional argument '${positionals[1]}'.`);
    process.exit(2);
  }

  const target = values.next ? nextCalver(current) : positionals[0];
  if (!SEMVER.test(target)) {
    console.error(`ERROR: '${target}' is not a semver version.`);
    process.exit(2);
  }
  if (target === current) {
    console.error(`ERROR: version is already ${current}.`);
    process.exit(2);
  }

  const hits = occurrences(current, { rewrite: true });
  const verRe = makeVersionRe(current, true);
  for (const h of hits) {
    for (const i of h.idx) h.lines[i] = h.lines[i].replace(verRe, target);
    writeFileSync(h.file, h.lines.join("\n"));
  }
  console.log(`BUMPED ${current} -> ${target}: ${hits.reduce((n, h) => n + h.idx.length, 0)} lines in ${hits.length} files.`);

  if (values["release-notes"]) {
    const notesUpdated = updateReleaseNotes(target);
    console.log(notesUpdated ? `Updated RELEASE_NOTES.md with ## v${target}.` : `RELEASE_NOTES.md already contains ## v${target}.`);
  }

  if (!values["no-sync"]) {
    execFileSync(process.execPath, [join(ROOT, "scripts", "sync-claude-plugin.mjs")], { cwd: ROOT, stdio: "inherit" });
    const ruleDocsPath = join(ROOT, "scripts", "generate-rule-docs.mjs");
    if (existsSync(ruleDocsPath)) {
      execFileSync(process.execPath, [ruleDocsPath], { cwd: ROOT, stdio: "inherit" });
    }
  } else {
    console.log("Skipped plugin/rule-docs sync (--no-sync).");
  }
}

/**
 * Which files the allowlist check sees, in a throwaway repository: ignored build output does not count, an untracked
 * file that is not ignored does, and without .git every file is walked as before. Needs git on PATH.
 */
function selfTest() {
  const v = "1.2.3";
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "dsaf-bump-selftest-")));
  const check = (root) => checkVersionLiteralFiles(occurrences(v, { root }), v).filter((e) => !e.includes("is in VERSION_LITERAL_FILES"));
  try {
    mkdirSync(join(dir, "audit-output"));
    mkdirSync(join(dir, "docs"));
    writeFileSync(join(dir, ".gitignore"), "audit-output/\n");
    writeFileSync(join(dir, "package.json"), `{ "version": "${v}" }\n`);
    writeFileSync(join(dir, "audit-output", "audit-summary.json"), `{ "engine_version": "${v}" }\n`);
    // Without .git: the walk sees the ignored file too (unchanged behaviour outside a work tree).
    const walked = occurrences(v, { root: dir });
    if (!walked.mode.startsWith("directory walk")) throw new Error(`expected directory walk, got ${walked.mode}`);
    if (!check(dir).some((e) => e.startsWith("audit-output/audit-summary.json "))) throw new Error("walk mode must see audit-output/");
    execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["add", "package.json", ".gitignore"], { cwd: dir, stdio: "ignore" });
    const tracked = occurrences(v, { root: dir });
    if (!tracked.mode.startsWith("git ls-files")) throw new Error(`expected git ls-files, got ${tracked.mode}`);
    if (check(dir).length !== 0) throw new Error(`ignored audit-output/ must not fail the check: ${check(dir).join("; ")}`);
    writeFileSync(join(dir, "docs", "x.md"), `Install @cyberskill/dsaf@${v}.\n`);
    const errs = check(dir);
    if (errs.length !== 1 || !errs[0].startsWith("docs/x.md contains")) throw new Error(`untracked docs/x.md must fail by name: ${errs.join("; ")}`);
    // R14-release-5: a fixture that names a coming release fails now, not in the run that prepares that release.
    // The versions are put together here so that this file does not contain them.
    const ver = (y, m, n) => [y, m, n].join(".");
    const lit = (text) => {
      writeFileSync(join(dir, "docs", "x.md"), text);
      return futureVersionLiterals(ver(2026, 12, 15), { root: dir });
    };
    for (const bad of [ver(2026, 12, 16), `v${ver(2027, 1, 40)}`, `dsaf@${ver(2026, 12, 99)}/x`]) {
      const got = lit(`See ${bad}.\n`);
      if (got.length !== 1 || !got[0].startsWith("docs/x.md:1 contains ")) throw new Error(`${bad} must be reported: ${got.join("; ")}`);
    }
    for (const good of [ver(2027, 1, 3), ver(2026, 12, 15), ver(2025, 12, 99), `stableSince: "${ver(2026, 12, 16)}"`, `since: "${ver(2026, 12, 16)}"`, `${ver(2026, 12, 16)}.4`]) {
      const got = lit(`${good}\n`);
      if (got.length !== 0) throw new Error(`${good} must not be reported: ${got.join("; ")}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  selfTestReleaseNotes();
  console.log("BUMP_VERSION_SELF_TEST_PASSED (git: ignored output skipped, untracked file caught, coming version caught; no git: directory walk; release notes: Unreleased body moves to the new version)");
}

/** `--release-notes`: the notes written under `## Unreleased` are the notes of the version being released. */
function selfTestReleaseNotes() {
  const eq = (got, want, what) => {
    if (got !== want) throw new Error(`release notes: ${what}\n--- got\n${got}\n--- want\n${want}`);
  };
  const never = () => {
    throw new Error("release notes: git bullets requested although Unreleased has a body");
  };
  const intro = "# Release notes\n\nNewest first.\n\n";
  const old = "## v1.2.2 (2026-01-01)\n\n- Older.\n";
  eq(
    releaseNotesWithVersion(`${intro}## Unreleased\n\n### Behaviour change\n\n- A change.\n\n${old}`, "1.2.3", "2026-01-02", never),
    `${intro}## Unreleased\n\n## v1.2.3 (2026-01-02)\n\n### Behaviour change\n\n- A change.\n\n${old}`,
    "an Unreleased section below the introduction gives its body to the new version"
  );
  eq(
    releaseNotesWithVersion(`${intro}## Unreleased\r\n\r\n- A change.\r\n\r\n${old}`, "1.2.3", "2026-01-02", never),
    `${intro}## Unreleased\n\n## v1.2.3 (2026-01-02)\n\n- A change.\n\n${old}`,
    "CRLF after the Unreleased heading"
  );
  eq(
    releaseNotesWithVersion(`${intro}## Unreleased\n\n${old}`, "1.2.3", "2026-01-02", () => "- From git."),
    `${intro}## Unreleased\n\n## v1.2.3 (2026-01-02)\n\n- From git.\n\n${old}`,
    "an empty Unreleased section falls back to the git bullets"
  );
  eq(
    releaseNotesWithVersion(`${intro}${old}`, "1.2.3", "2026-01-02", () => "- From git."),
    `${intro}## v1.2.3 (2026-01-02)\n\n- From git.\n\n${old}`,
    "without an Unreleased section the version goes above the newest one"
  );
  eq(releaseNotesWithVersion(`${intro}## Unreleased\n\n- A change.\n\n${old}`, "1.2.2", "2026-01-02", never), null, "an existing version section is left alone");
}

main();
