#!/usr/bin/env node
/**
 * One place to change the version:
 *   node scripts/bump-version.mjs <new-version> [--release-notes] [--no-sync]
 *   node scripts/bump-version.mjs --next [--release-notes] [--no-sync]
 *   node scripts/bump-version.mjs --check
 *
 * The skill under `skill/` is installed on its own (without package.json), so it carries its version as one literal:
 * `DSAF_VERSION` in skill/scripts/version.mjs. Every `*_VERSION` constant in skill/scripts aliases it, and self-tests
 * and generated output read those constants. The version still appears as a literal where it is data read without
 * running code: package.json, plugin and marketplace manifests, schema examples, fixtures, docs and SKILL.md.
 * This script rewrites every occurrence of the current package.json version in those places (plus the plugins/ mirror).
 * --check fails when the plugin manifests or RELEASE_NOTES.md are out of step, when version.mjs differs from
 * package.json, or when any `*_VERSION` constant in skill/scripts is anything other than `DSAF_VERSION`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ROOTS = ["package.json", "README.md", "action.yml", "bin", "scripts", "skill", "plugins", ".claude-plugin", "docs", "examples", "fixtures", "benchmarks", "schemas", "tests"];
// History and records of past releases keep the version they were written for.
const SKIP_FILES = new Set(["RELEASE_NOTES.md", "handoff.md", "benchmarks/accuracy/COMPARISON.md", "benchmarks/comparison/package-lock.json", "docs/package-lock.json", "benchmarks/comparison/results.json", "benchmarks/accuracy/SCORECARD.md", "benchmarks/accuracy/scorecard.json", "benchmarks/design-system/competitors/results-2026-12-12.json"]);
const SKIP_DIRS = new Set(["node_modules", ".git", ".cache", "cache", "dist"]);
const SKIP_LINE = /What.s New in|compareSemver\(|since: "|\*\*Since:\*\*|\*\*DSAF \(|Empty since \d|\bsince \d{4}\.\d/;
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

function occurrences(version) {
  const hits = [];
  const verMatchRe = makeVersionRe(version, false);
  for (const r of ROOTS) {
    let files;
    try {
      files = [...walk(join(ROOT, r))];
    } catch (err) {
      if (err && err.code === "ENOENT") continue;
      throw err;
    }
    for (const file of files) {
      const rel = relative(ROOT, file).split("\\").join("/");
      if (SKIP_FILES.has(rel) || !TEXT_EXT.test(rel)) continue;
      const lines = readFileSync(file, "utf8").split("\n");
      const idx = lines.flatMap((l, i) => (verMatchRe.test(l) && !SKIP_LINE.test(l) ? [i] : []));
      if (idx.length) hits.push({ file, rel, lines, idx });
    }
  }
  return hits;
}

function collectGitReleaseBullets(targetVersion) {
  let range = "";
  try {
    const latestTag = execFileSync("git", ["describe", "--tags", "--abbrev=0", "--match", "v*.*.*"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (latestTag) range = `${latestTag}..HEAD`;
  } catch {
    range = "";
  }
  const args = range ? ["log", range, "--pretty=format:%s"] : ["log", "-n", "20", "--pretty=format:%s"];
  try {
    const raw = execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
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

function updateReleaseNotes(targetVersion) {
  const notesPath = join(ROOT, "RELEASE_NOTES.md");
  const todayIso = new Date().toISOString().slice(0, 10);
  const raw = existsSync(notesPath) ? readFileSync(notesPath, "utf8") : "# Release notes\n";
  const escaped = targetVersion.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`^## v${escaped}(?:\\s|$)`, "m").test(raw)) {
    return false;
  }

  const sectionHeading = `## v${targetVersion} (${todayIso})`;
  const unrelRe = /^## Unreleased[ \t]*\r?\n/;
  const unrelMatch = unrelRe.exec(raw);

  if (unrelMatch) {
    const afterUnrel = raw.slice(unrelMatch.index + unrelMatch[0].length);
    const nextVersionMatch = /^## v\d/m.exec(afterUnrel);
    const unrelBody = (nextVersionMatch ? afterUnrel.slice(0, nextVersionMatch.index) : afterUnrel).trim();
    const rest = nextVersionMatch ? afterUnrel.slice(nextVersionMatch.index) : "";
    const prefix = raw.slice(0, unrelMatch.index);

    if (unrelBody.length > 0) {
      writeFileSync(notesPath, `${prefix}## Unreleased\n\n${sectionHeading}\n\n${unrelBody}\n\n${rest}`);
    } else {
      const bullets = collectGitReleaseBullets(targetVersion);
      writeFileSync(notesPath, `${prefix}## Unreleased\n\n${sectionHeading}\n\n${bullets}\n\n${rest}`);
    }
    return true;
  }

  const bullets = collectGitReleaseBullets(targetVersion);
  const firstVersion = /^## v\d/m.exec(raw);
  if (firstVersion) {
    const updated = `${raw.slice(0, firstVersion.index)}${sectionHeading}\n\n${bullets}\n\n${raw.slice(firstVersion.index)}`;
    writeFileSync(notesPath, updated);
  } else {
    const sep = raw.endsWith("\n") ? "\n" : "\n\n";
    writeFileSync(notesPath, `${raw}${sep}${sectionHeading}\n\n${bullets}\n`);
  }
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
  const errors = [...constants.errors];
  const hits = occurrences(current);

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
      },
    }));
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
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
      `BUMP_VERSION_CHECK: ${current} appears on ${hits.reduce((n, h) => n + h.idx.length, 0)} lines in ${hits.length} files; ${constants} *_VERSION constants in skill/scripts alias DSAF_VERSION`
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

  const hits = occurrences(current);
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

main();
