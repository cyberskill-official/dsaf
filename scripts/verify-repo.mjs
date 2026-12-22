#!/usr/bin/env node
/**
 * DSAF — Full Repo Isolation, Integrity & Schema Validation Gate (Node ESM).
 * Verifies Tier 1 (`skill/`) integrity, CLI/MCP manifest parity, command-costs startup budgets,
 * pack-whitelist isolation, calibration fixtures, leak guards (`/Users/`, `file:///`, private terms),
 * zero `.DS_Store`, Vibe Evals self-test, and optional host `~/.gitconfig` SHA-256 preservation.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { CLI_COMMANDS, cliUsage, MANIFEST_VERSION, MCP_TOOL_DEFINITIONS } from "../skill/scripts/command-manifest.mjs";
import { renderHtmlReport } from "../skill/scripts/generate-html-report.mjs";
import { validate as validateJsonSchema } from "../tests/schemas/validate.mjs";
import { createSections } from "../skill/scripts/sections-selftest.mjs";
import { budgetMs } from "../skill/scripts/timing-budget-selftest.mjs";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");
const SKILL_DIR = join(REPO_ROOT, "skill");
const FIXTURES_DIR = join(REPO_ROOT, "fixtures");

const PRIVATE_LEAK_RE = /(?:(?<![A-Za-z0-9_.-])(?<!https?:\/\/[^\s"'<>()[\]{},;\\|`]*)(?:(?:\/|(?:[A-Za-z]:)?\\{1,2})(?:Users|home)(?:\/|\\{1,2})[A-Za-z0-9._-]+|(?:\/private)?\/var\/folders\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)(?=$|[\s"'<>()[\]{},;`:\/\\])|(?:^|[^a-z])(?:audit\.example-private|file:\/\/[A-Za-z0-9._:/\\-]+|[A-Za-z0-9._%+-]+@(?!(?:[A-Za-z0-9.-]*\.(?:png|jpe?g|webp|svg|gif|avif|tar|tgz|zip)(?![A-Za-z0-9-]|\.[A-Za-z0-9])))(?!gmail\.com(?![A-Za-z0-9-]|\.[A-Za-z0-9])|example\.com(?![A-Za-z0-9-]|\.[A-Za-z0-9])|users\.noreply\.github\.com(?![A-Za-z0-9-]|\.[A-Za-z0-9]))(?!v?\d+\.\d+\.\d+(?:-(?:alpha|beta|rc|next|canary|dev|pre|preview|nightly|insiders|snapshot|experimental)(?:[.-](?:alpha|beta|rc|\d+))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?![A-Za-z0-9-]|\.[A-Za-z0-9]))[A-Za-z0-9.-]+\.[A-Za-z]{2,}))/i;
const STRICT_PKG_SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const EXTRA_TERMS = String(process.env.DSAF_PRIVATE_TERMS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const TEXT_EXTS = new Set([".md", ".mjs", ".js", ".ts", ".tsx", ".jsx", ".json", ".jsonl", ".yml", ".yaml", ".html", ".css", ".svg", ".xml", ".txt", ".vue", ".svelte", ".scss", ".less", ".mdx", ".astro", ".cjs", ".toml", ".sh", ".diff", ".map"]);
const TEXT_FILENAMES = new Set(["CODEOWNERS", "LICENSE", ".gitignore", ".gitattributes", "_scanner"]);

function runNode(scriptPath, args = [], opts = {}) {
  const res = spawnSync(process.execPath, [scriptPath, ...args], { cwd: REPO_ROOT, encoding: "utf8" });
  if (!opts.quiet) {
    process.stdout.write(res.stdout || "");
    process.stderr.write(res.stderr || "");
  }
  if (res.status !== 0) process.exit(res.status || 1);
  return res.stdout || "";
}

/**
 * The integrity gate, and the proof that `dsaf integrity --json` matches schemas/dsaf-integrity-1.schema.json: one run
 * serves both, so no other job has to run every self-test again only to look at the shape of the report.
 * Errors and the output of a failing suite arrive on stderr as they happen; the steps and the time of each suite are
 * printed from the report.
 */
export function runIntegrityAndCheckItsReport(integrityPath, jobs) {
  console.log("==> Skill integrity: every --self-test suite (a few minutes; the time of each suite follows at the end)...");
  const res = spawnSync(process.execPath, [integrityPath, "--json", ...(jobs ? ["--jobs", jobs] : [])], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 64 * 1024 * 1024,
  });
  let report;
  try {
    report = JSON.parse(res.stdout || "");
  } catch {
    console.error(`ERROR: check-integrity.mjs --json did not print one JSON document (status=${res.status}): ${String(res.stdout || res.error?.message || "").slice(0, 400)}`);
    process.exit(1);
  }
  const schema = JSON.parse(readFileSync(join(REPO_ROOT, "schemas/dsaf-integrity-1.schema.json"), "utf8"));
  const schemaErrors = validateJsonSchema(report, schema);
  // The check has to be able to fail: the same report with one field of the wrong type must be rejected.
  const rejectsBroken = validateJsonSchema({ ...report, passed: "yes" }, schema).length > 0 && validateJsonSchema({ ...report, selfTests: [{ script: 1 }] }, schema).length > 0;
  if (schemaErrors.length > 0 || !rejectsBroken) {
    console.error(`ERROR: dsaf integrity --json does not match schemas/dsaf-integrity-1.schema.json: ${schemaErrors.slice(0, 10).join("; ") || "the validator accepted a broken report"}`);
    process.exit(1);
  }
  for (const step of report.steps) console.log(`==> [${step.step}/4] ${step.name}: ${step.status}`);
  for (const t of report.selfTests) console.log(`  ${t.script}: ${t.passed ? "passed" : "FAILED"}${typeof t.ms === "number" ? ` in ${(t.ms / 1000).toFixed(1)}s` : ""}`);
  if (res.status !== 0 || report.passed !== true) {
    const failed = report.selfTests.filter((t) => !t.passed).map((t) => t.script);
    console.error(`ERROR: skill integrity failed${failed.length > 0 ? ` (self-tests: ${failed.join(", ")})` : ""}: ${report.error?.message || `exit ${res.status}`}`);
    process.exit(res.status || 1);
  }
  console.log(`SKILL_INTEGRITY_ALL_PASSED (v${report.version}; report matches dsaf-integrity/1)`);
}

/** R14-release-4: the section helper of the self-test suites (skill/scripts/sections-selftest.mjs). */
export async function checkSelfTestSections() {
  const run = async (argv, env = {}) => {
    const lines = [];
    const { section, finish } = createSections({ argv, env, out: (l) => lines.push(l), err: (l) => lines.push(l) });
    const order = [];
    section("alpha-one", () => order.push("alpha-one"));
    section("beta-fails", () => {
      order.push("beta-fails");
      assert.equal(1, 2, "expected failure");
    });
    await section("gamma-async", async () => {
      await null;
      order.push("gamma-async");
    });
    await section("delta-async-fails", () => Promise.reject(new Error("rejected on purpose")));
    assert.throws(() => section("alpha-one", () => {}), /defined twice/);
    return { order, failed: finish(), text: lines.join("\n") };
  };
  const all = await run(["node", "x", "--self-test"]);
  assert.deepEqual(all.order, ["alpha-one", "beta-fails", "gamma-async"], "a failed section does not stop the ones after it");
  assert.equal(all.failed, 2);
  assert.doesNotMatch(all.text, /  ok   /, "a full run lists failures only");
  assert.match(all.text, /  FAIL beta-fails \(\d+ ms\)\n[\s\S]*expected failure/);
  assert.match(all.text, /2 of 4 self-test sections failed: beta-fails, delta-async-fails/);
  for (const argv of [["--filter", "ALPHA,gamma"], ["--filter=alpha, gamma"]]) {
    const part = await run(argv);
    assert.deepEqual([part.order, part.failed], [["alpha-one", "gamma-async"], 0], `filter ${argv.join(" ")}`);
    assert.match(part.text, /  ok   alpha-one \(\d+ ms\)/);
    assert.match(part.text, /ran 2 of 4 sections/);
  }
  assert.deepEqual((await run([], { DSAF_SELFTEST_FILTER: "beta" })).order, ["beta-fails"]);
  assert.deepEqual((await run(["--filter", "alpha"], { DSAF_SELFTEST_FILTER: "beta" })).order, ["alpha-one"], "the flag wins over the environment");
  // An async section nobody awaits settles after finish(): it must count as a failure, not as nothing.
  const lines = [];
  const late = createSections({ argv: [], env: {}, out: (l) => lines.push(l), err: (l) => lines.push(l) });
  late.section("late", async () => {
    await null;
    throw new Error("too late");
  });
  assert.equal(late.finish(), 1, "R14-release-6: an async section that was not awaited fails");
  assert.match(lines.join("\n"), /FAIL late: async section not awaited/);
  const none = await run(["--filter", "nosuch"]);
  assert.equal(none.failed, 1, "a filter that matches nothing fails");
  assert.match(none.text, /no self-test section matches 'nosuch'/);
}

/** The file list `npm pack` would publish from the working tree as it is now. Exits 1 when npm fails. */
export function npmPackDryRunFiles() {
  const npmExecPath = process.env.npm_execpath;
  const packRes =
    npmExecPath && /\.(?:[cm]?js)$/i.test(npmExecPath)
      ? spawnSync(process.execPath, [npmExecPath, "pack", "--dry-run", "--json"], { cwd: REPO_ROOT, encoding: "utf8" })
      : spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", ["pack", "--dry-run", "--json"], { cwd: REPO_ROOT, encoding: "utf8", shell: process.platform === "win32" });
  if (packRes.error || packRes.status !== 0) {
    console.error(`ERROR: npm pack --dry-run --json failed: ${packRes.error?.message || packRes.stderr || packRes.stdout}`);
    process.exit(1);
  }
  let packedFiles = [];
  try {
    const parsed = JSON.parse(packRes.stdout || "[]");
    // npm <= 11 prints an array of packages; npm 12 prints an object keyed by package name.
    const first = Array.isArray(parsed) ? parsed[0] : Object.values(parsed || {})[0];
    packedFiles = first && Array.isArray(first.files) ? first.files.map((f) => String(f.path || "")) : [];
  } catch (err) {
    console.error(`ERROR: invalid JSON from npm pack --dry-run --json: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  if (packedFiles.length === 0) {
    console.error("ERROR: npm pack --dry-run --json produced an empty file list");
    process.exit(1);
  }
  return packedFiles;
}

/** Packed files git does not know (neither committed nor staged). Empty outside a git work tree, where nothing can be said. */
export function packedFilesUnknownToGit(packedFiles, trackedFiles) {
  if (!trackedFiles) return [];
  const tracked = new Set(trackedFiles);
  return packedFiles.filter((p) => !tracked.has(p));
}

export function gitTrackedFiles() {
  const res = spawnSync("git", ["ls-files", "-z"], { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return res.status === 0 && !res.error ? res.stdout.split("\0").filter(Boolean) : null;
}

function scanRepoTexts(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", ".git", ".DS_Store", ".cache", "audit-output", "dsaf-audit-output", "draft", "coverage", ".tmp", ".tmp-action-smoke", ".claude", ".remember"].includes(e.name)) {
      continue;
    }
    // Git-ignored VitePress build output and cache (docs/.vitepress/dist, docs/.vitepress/cache).
    if (basename(dir) === ".vitepress" && (e.name === "dist" || e.name === "cache")) continue;
    if (e.isSymbolicLink()) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) scanRepoTexts(full, out);
    else if (TEXT_EXTS.has(extname(e.name).toLowerCase()) || TEXT_FILENAMES.has(e.name)) out.push(full);
  }
  return out;
}

function scanDisallowedOsFiles(dir) {
  const hits = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === ".git" || e.name === ".cache") continue;
    if (basename(dir) === ".vitepress" && (e.name === "dist" || e.name === "cache")) continue;
    if (e.isSymbolicLink()) continue;
    const full = join(dir, e.name);
    if (e.name === ".DS_Store" || e.name === "__pycache__") hits.push(full);
    else if (e.isDirectory()) hits.push(...scanDisallowedOsFiles(full));
  }
  return hits;
}

function expandGlobBraces(pattern, maxExpansions = 64) {
  const results = [];
  const queue = [pattern];
  while (queue.length > 0) {
    const cur = queue.shift();
    let openIdx = -1;
    let closeIdx = -1;
    let depth = 0;
    let hasTopComma = false;
    const commas = [];
    for (let i = 0; i < cur.length; i++) {
      const ch = cur[i];
      if (ch === "\\" && i + 1 < cur.length) {
        i++;
        continue;
      }
      if (ch === "{") {
        if (i > 0 && cur[i - 1] === "$") return null;
        if (depth === 0 && openIdx === -1) openIdx = i;
        depth++;
      } else if (ch === "}") {
        if (depth === 0) return null;
        depth--;
        if (depth === 0 && openIdx !== -1) {
          closeIdx = i;
          break;
        }
      } else if (ch === "," && depth === 1 && openIdx !== -1) {
        hasTopComma = true;
        commas.push(i);
      }
    }
    if (depth !== 0) return null;
    if (openIdx === -1) {
      results.push(cur);
      if (results.length > maxExpansions) return null;
      continue;
    }
    const prefix = cur.slice(0, openIdx);
    const suffix = cur.slice(closeIdx + 1);
    const alts = [];
    if (hasTopComma) {
      let prev = openIdx + 1;
      for (const cIdx of commas) {
        alts.push(cur.slice(prev, cIdx));
        prev = cIdx + 1;
      }
      alts.push(cur.slice(prev, closeIdx));
    } else {
      const inner = cur.slice(openIdx + 1, closeIdx);
      if (inner.includes("..")) {
        const seqM = /^(-?\d+|[a-zA-Z])\.\.(-?\d+|[a-zA-Z])(?:\.\.(-?\d+))?$/.exec(inner);
        if (!seqM) return null;
        const [, rawStart, rawEnd, rawStep] = seqM;
        const stepNum = rawStep !== undefined ? Number(rawStep) : 1;
        if (!Number.isInteger(stepNum) || stepNum === 0) return null;
        const isNumStart = /^-?\d+$/.test(rawStart);
        const isNumEnd = /^-?\d+$/.test(rawEnd);
        if (isNumStart !== isNumEnd) return null;
        if (
          isNumStart &&
          (/^-?0\d/.test(rawStart) || /^-?0\d/.test(rawEnd) || (rawStep !== undefined && /^-?0\d/.test(rawStep)))
        ) {
          return null;
        }
        if (!isNumStart) {
          const isUpStart = rawStart >= "A" && rawStart <= "Z";
          const isUpEnd = rawEnd >= "A" && rawEnd <= "Z";
          if (isUpStart !== isUpEnd) return null;
        }
        const startVal = isNumStart ? Number(rawStart) : rawStart.charCodeAt(0);
        const endVal = isNumEnd ? Number(rawEnd) : rawEnd.charCodeAt(0);
        const dir = startVal <= endVal ? 1 : -1;
        const effStep = dir * Math.abs(stepNum);
        for (let v = startVal; dir > 0 ? v <= endVal : v >= endVal; v += effStep) {
          alts.push(isNumStart ? String(v) : String.fromCharCode(v));
          if (results.length + queue.length + alts.length > maxExpansions) return null;
        }
      } else {
        return null;
      }
    }
    for (const alt of alts) {
      queue.push(`${prefix}${alt}${suffix}`);
      if (results.length + queue.length > maxExpansions) return null;
    }
  }
  return results;
}

function compileMinimatchGlobToRegex(clean) {
  let re = "^";
  let i = 0;
  const n = clean.length;
  while (i < n) {
    const ch = clean[i];
    if (ch === "\\") {
      if (i + 1 < n) {
        re += clean[i + 1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        i += 2;
      } else {
        re += "\\\\";
        i++;
      }
      continue;
    }
    if (ch === "[") {
      if (i + 1 >= n) return null;
      let j = i + 1;
      let out = "[";
      if (clean[j] === "!" || clean[j] === "^") {
        out += "^";
        j++;
      }
      if (j < n && clean[j] === "]") {
        out += "\\]";
        j++;
      }
      let closed = false;
      while (j < n) {
        const bc = clean[j];
        if (bc === "\\" && j + 1 < n) {
          out += clean[j + 1].replace(/[[\]\\^-]/g, "\\$&");
          j += 2;
          continue;
        }
        if (bc === "[" && clean[j + 1] === ":") {
          return null;
        }
        if (bc === "]") {
          out += "]";
          j++;
          closed = true;
          break;
        }
        if (bc === "[" || bc === "\\") out += `\\${bc}`;
        else out += bc;
        j++;
      }
      if (!closed) return null;
      re += out;
      i = j;
      continue;
    }
    if (ch === "*") {
      if (clean[i + 1] === "*") {
        while (clean[i + 1] === "*") i++;
        if (clean[i + 1] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i++;
        }
      } else {
        re += "[^/]*";
        i++;
      }
      continue;
    }
    if (ch === "?") {
      re += "[^/]";
      i++;
      continue;
    }
    re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    i++;
  }
  return new RegExp(`${re}(?:/.*)?$`, "i");
}

export function globEntryMatchesPath(pattern, targetPath) {
  const rawClean = String(pattern || "").replace(/^(?:\.\/|\/)+/, "").replace(/\/+$/, "");
  if (!rawClean || rawClean === ".") return true;
  if (/[!@+*?]\(/.test(rawClean)) return true;
  const expanded = expandGlobBraces(rawClean);
  if (!expanded) return true;
  const lowTarget = targetPath.toLowerCase();
  for (const cand of expanded) {
    if (/[!@+*?]\(/.test(cand)) return true;
    const clean = posix.normalize(cand).replace(/^(?:\.\/|\/)+/, "").replace(/\/+$/, "");
    if (!clean || clean === "." || clean === ".." || clean.startsWith("../")) return true;
    if (/[!@+*?]\(/.test(clean)) return true;
    const lowClean = clean.toLowerCase();
    if (lowClean === lowTarget || lowTarget.startsWith(`${lowClean}/`)) return true;
    try {
      const rx = compileMinimatchGlobToRegex(clean);
      if (!rx || rx.test(targetPath)) return true;
    } catch {
      return true;
    }
  }
  return false;
}

export function collectForbiddenPackProbes(repoRoot = REPO_ROOT) {
  const probes = new Set([
    "evolve",
    "evolve/SKILL.md",
    ".evolve",
    ".evolve/STRATEGY.md",
    "docs",
    "docs/index.md",
    "fixtures",
    "scripts",
    "examples",
    "benchmarks",
    "tests",
    "tests/api/run.mjs",
    ".github",
    ".claude-plugin",
    "plugins",
    ".github/workflows",
    "action.yml",
  ]);
  const walk = (absDir) => {
    if (!existsSync(absDir)) return;
    const relDir = relative(repoRoot, absDir).replace(/\\/g, "/");
    if (relDir) probes.add(relDir);
    for (const e of readdirSync(absDir, { withFileTypes: true })) {
      if (e.name === ".DS_Store" || e.name === "node_modules" || e.name === ".git") continue;
      const full = join(absDir, e.name);
      const rel = relative(repoRoot, full).replace(/\\/g, "/");
      probes.add(rel);
      if (e.isDirectory()) walk(full);
    }
  };
  for (const top of ["docs", "fixtures", "scripts", "examples", "benchmarks", "tests", ".github", ".claude-plugin", "plugins"]) {
    walk(join(repoRoot, top));
  }
  if (existsSync(join(repoRoot, "action.yml"))) probes.add("action.yml");
  return [...probes];
}

export function isPackageFilesSafe(entries, forbiddenProbes = collectForbiddenPackProbes()) {
  if (!Array.isArray(entries)) return false;
  let hasPositive = false;
  for (const rawItem of entries) {
    if (typeof rawItem !== "string") return false;
    if (/[\r\n\\]/.test(rawItem)) return false;
    const rawEntry = rawItem.trim();
    if (!rawEntry) return false;
    const bangMatch = /^(!+)(.*)$/.exec(rawEntry);
    let entry = rawEntry;
    if (bangMatch) {
      if (bangMatch[1].length % 2 === 1) continue;
      entry = bangMatch[2];
    }
    if (!entry) return false;
    hasPositive = true;
    if (/(?:^|\/)\.\.(?:\/|$)/.test(entry)) return false;
    if (/(?:^|[/,{])(?:\.?evolve|docs|fixtures|scripts|examples|benchmarks|tests|\.github|\.claude-plugin|plugins|action\.yml)(?:[/,}]|$)/i.test(entry)) return false;
    if (forbiddenProbes.some((p) => globEntryMatchesPath(entry, p))) return false;
  }
  return hasPositive;
}

async function main() {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        jobs: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  if (values.help) {
    console.log(cliUsage("Usage: node scripts/verify-repo.mjs [--jobs <n>] [--help]\n  --jobs <n>  Self-test suites run at the same time (passed to check-integrity.mjs; default: 4)"));
    process.exit(0);
  }
  if (values.jobs !== undefined && !/^[1-9][0-9]?$/.test(values.jobs)) {
    console.error("ERROR: --jobs must be an integer from 1 to 99.");
    process.exit(2);
  }
  if (positionals.length > 0) {
    console.error(`Error: unexpected argument '${positionals[0]}'.`);
    process.exit(2);
  }

  console.log("==> [1/4] Verifying Tier 1 skill/ integrity & all deterministic self-tests...");
  const integrityPath = join(SKILL_DIR, "scripts/check-integrity.mjs");
  if (spawnSync(process.execPath, [integrityPath, "--help"], { encoding: "utf8" }).status !== 0) {
    console.error("ERROR: check-integrity.mjs --help must exit 0");
    process.exit(1);
  }
  if (spawnSync(process.execPath, [integrityPath, "--bogus"], { encoding: "utf8" }).status !== 2) {
    console.error("ERROR: check-integrity.mjs --bogus must exit 2");
    process.exit(1);
  }
  const valSelfPath = fileURLToPath(import.meta.url);
  if (spawnSync(process.execPath, [valSelfPath, "--help"], { encoding: "utf8" }).status !== 0) {
    console.error("ERROR: verify-repo.mjs --help must exit 0");
    process.exit(1);
  }
  if (spawnSync(process.execPath, [valSelfPath, "--bogus"], { encoding: "utf8" }).status !== 2) {
    console.error("ERROR: verify-repo.mjs --bogus must exit 2");
    process.exit(1);
  }
  await checkSelfTestSections();
  runIntegrityAndCheckItsReport(integrityPath, values.jobs);

  console.log("==> [2/4] Verifying calibration/synthetic fixtures & zero legacy evolve trees...");
  if (existsSync(join(REPO_ROOT, "evolve")) || existsSync(join(REPO_ROOT, ".evolve"))) {
    console.error("ERROR: legacy evolve/ or .evolve/ directory still exists in repo");
    process.exit(1);
  }
  const calDirCheck = join(FIXTURES_DIR, "calibration");
  const synDirCheck = join(FIXTURES_DIR, "synthetic");
  if (!existsSync(calDirCheck) || !existsSync(synDirCheck)) {
    console.error("ERROR: missing fixtures/calibration or fixtures/synthetic directories");
    process.exit(1);
  }

  console.log("==> [3/4] Checking CLI entry, version parity, schema & public leak guards...");
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  if (typeof pkg.version !== "string" || !STRICT_PKG_SEMVER_RE.test(pkg.version)) {
    console.error(`ERROR: invalid semver in package.json: ${pkg.version}`);
    process.exit(1);
  }
  const cliPath = join(REPO_ROOT, "bin/dsaf.mjs");
  if (!existsSync(cliPath)) {
    console.error("ERROR: missing bin/dsaf.mjs");
    process.exit(1);
  }
  const cliVer = runNode(cliPath, ["version"], { quiet: true }).trim();
  if (!cliVer.includes(pkg.version)) {
    console.error(`ERROR: bin/dsaf.mjs version mismatch (${cliVer} vs ${pkg.version})`);
    process.exit(1);
  }
  for (const trailingBad of [
    ["version", "--bogus"],
    ["help", "--bogus"],
  ]) {
    const res = spawnSync(process.execPath, [cliPath, ...trailingBad], { encoding: "utf8" });
    if (res.status !== 2) {
      console.error(`ERROR: bin/dsaf.mjs ${trailingBad.join(" ")} must exit 2 (got ${res.status})`);
      process.exit(1);
    }
  }

  const skillMd = readFileSync(join(SKILL_DIR, "SKILL.md"), "utf8");
  const scorecardSrc = readFileSync(join(SKILL_DIR, "scripts/compute-scorecard.mjs"), "utf8");
  const diffSrc = readFileSync(join(SKILL_DIR, "scripts/audit-diff.mjs"), "utf8");
  if (!skillMd.includes(`v${pkg.version}`)) {
    console.error(`ERROR: skill/SKILL.md must reference v${pkg.version}`);
    process.exit(1);
  }
  for (const [docRel, marker] of [
    ["README.md", `v${pkg.version}`],
    ["docs/index.md", `v${pkg.version}`],
    ["RELEASE_NOTES.md", `## v${pkg.version}`],
  ]) {
    const docTxt = readFileSync(join(REPO_ROOT, docRel), "utf8");
    if (!docTxt.includes(marker)) {
      console.error(`ERROR: ${docRel} missing version marker '${marker}'`);
      process.exit(1);
    }
  }
  // skill/scripts/version.mjs is the one literal copy of the version in skill/; every *_VERSION constant aliases it.
  if (!readFileSync(join(SKILL_DIR, "scripts/version.mjs"), "utf8").includes(`export const DSAF_VERSION = "${pkg.version}";`)) {
    console.error(`ERROR: skill/scripts/version.mjs DSAF_VERSION must be ${pkg.version}`);
    process.exit(1);
  }
  if (!scorecardSrc.includes("ENGINE_VERSION = DSAF_VERSION")) {
    console.error(`ERROR: compute-scorecard.mjs ENGINE_VERSION must be DSAF_VERSION (${pkg.version})`);
    process.exit(1);
  }
  if (
    !diffSrc.includes(`engine_version: "${pkg.version}"`) &&
    !(diffSrc.includes("DIFF_VERSION = DSAF_VERSION") && diffSrc.includes("engine_version: DIFF_VERSION"))
  ) {
    console.error(`ERROR: audit-diff.mjs engine_version must match ${pkg.version}`);
    process.exit(1);
  }

  const forbiddenPackProbes = collectForbiddenPackProbes(REPO_ROOT);
  const pkgFiles = Array.isArray(pkg.files) ? pkg.files : [];
  if (!isPackageFilesSafe(pkgFiles, forbiddenPackProbes)) {
    console.error("ERROR: package.json#files must explicitly whitelist publishable files and never publish docs/, fixtures/, scripts/, or examples/");
    process.exit(1);
  }
  const blockedPatterns = [
    "**/*.mjs",
    "**/*.json",
    "**/*.css",
    "**/scripts/**",
    "**/d?cs/**",
    "**/.e*/**",
    "e*/scripts/*.mjs",
    "**/*.{mjs,md}",
    "[^b]*/**",
    "@(docs|bin)/**",
    "+(scripts)/**",
    "./!(bin)/**",
    "!!docs/**",
    "!!fixtures/**",
    "bin/../f*/**",
    "{d..f}ocs/**",
    "{d..f..2}ocs/**",
    "d{n..p}cs/**",
    "d[?o]cs/**",
    "d[*o]cs/**",
    "[]d]ocs/**",
    "[^]a]ocs/**",
    "[!]a]ocs/**",
    "[[:lower:]]ocs/**",
    "d\\ocs/**",
    "f\\ixtures/**",
    "\n!docs/**",
    "bin/\n!docs/**",
    "./{!,+}(bin)/**",
    "{,@}(docs)/**",
    "@{,(docs)}/**",
    "d{?,*}(o)cs/**",
    "d[a-{]cs/**/[.-}]*",
    "d[${o,]cs/**/*[a-z}]",
    ".github/**",
    ".claude-plugin/**",
    "plugins/**",
    "benchmarks/**",
    "!!benchmarks/**",
    "tests/**",
    "action.yml",
  ];
  if (
    !isPackageFilesSafe(["bin/", "skill/", "*.md"], forbiddenPackProbes) ||
    blockedPatterns.some((pat) => isPackageFilesSafe(["bin/", "skill/", pat], forbiddenPackProbes)) ||
    !globEntryMatchesPath("d\\ocs/**", "docs/index.md") ||
    !globEntryMatchesPath("f[i]xtures/case-{9..10..02}.json", "fixtures/case-09.json") ||
    !globEntryMatchesPath("f[i]xtures/case-{10..9..-02}.json", "fixtures/case-09.json") ||
    globEntryMatchesPath("fixtures/a[\\d].js", "fixtures/a5.js") ||
    !globEntryMatchesPath("fixtures/a[\\d].js", "fixtures/ad.js") ||
    isPackageFilesSafe(["bin/", "skill/", 123], forbiddenPackProbes)
  ) {
    console.error("ERROR: package.json#files glob matcher regression detected");
    process.exit(1);
  }
  const packedFiles = npmPackDryRunFiles();
  assert.deepEqual(packedFilesUnknownToGit(["bin/dsaf.mjs", "skill/tmp.log"], ["bin/dsaf.mjs"]), ["skill/tmp.log"], "R14-release-1: a packed file git does not know is reported");
  assert.deepEqual(packedFilesUnknownToGit(["bin/dsaf.mjs"], null), [], "R14-release-1: outside a git work tree nothing is reported");
  const packForbiddenRe = /^(?:docs|fixtures|scripts|examples|benchmarks|tests|\.github|\.claude-plugin|plugins)(?:\/|$)|^action\.yml$|(^|\/)(?:\.?evolve(?:\/|$)|\.DS_Store$)/i;
  const leakedPackPaths = packedFiles.filter((p) => packForbiddenRe.test(p));
  if (leakedPackPaths.length > 0) {
    console.error(`ERROR: non-publishable repo path(s) leaked into npm tarball: ${leakedPackPaths.join(", ")}`);
    process.exit(1);
  }
  // The --self-test suites are development assets, run from a repository checkout: package.json#files leaves them out.
  const packedSelfTestSuites = packedFiles.filter((p) => /(^|\/)[^/]+-selftest\.mjs$/.test(p));
  if (packedSelfTestSuites.length > 0) {
    console.error(`ERROR: self-test suite(s) packed into the npm tarball (exclude them in package.json#files): ${packedSelfTestSuites.join(", ")}`);
    process.exit(1);
  }
  if (!packedFiles.includes("skill/scripts/check-integrity.mjs") || !packedFiles.includes("skill/scripts/dsaf-hook.mjs")) {
    console.error("ERROR: the self-test exclusion in package.json#files must not drop the scripts themselves");
    process.exit(1);
  }

  const verMap = [
    ["scripts/check-integrity.mjs", "INTEGRITY_VERSION = DSAF_VERSION"],
    ["scripts/command-manifest.mjs", "MANIFEST_VERSION = DSAF_VERSION"],
    ["scripts/ds-manifest.mjs", "DS_MANIFEST_VERSION = DSAF_VERSION"],
    ["scripts/rule-metadata.mjs", "RULE_METADATA_VERSION = DSAF_VERSION"],
    ["scripts/config.mjs", "CONFIG_VERSION = DSAF_VERSION"],
    ["scripts/report-formats.mjs", "REPORT_FORMATS_VERSION = DSAF_VERSION"],
    ["scripts/worker-pool.mjs", "WORKER_POOL_VERSION = DSAF_VERSION"],
    ["scripts/term-safe.mjs", "TERM_SAFE_VERSION = DSAF_VERSION"],
    ["scripts/changed-lines.mjs", "CHANGED_LINES_VERSION = DSAF_VERSION"],
    ["scripts/audit-pipeline.mjs", "PIPELINE_VERSION = DSAF_VERSION"],
    ["scripts/audit-pipeline.mjs", "engine_version: PIPELINE_VERSION"],
    ["scripts/generate-personas.mjs", "PERSONAS_VERSION = DSAF_VERSION"],
    ["scripts/mcp-server.mjs", "MCP_SERVER_VERSION = DSAF_VERSION"],
    ["scripts/setup.mjs", "SETUP_VERSION = DSAF_VERSION"],
    ["scripts/generate-html-report.mjs", "HTML_REPORT_VERSION = DSAF_VERSION"],
    ["scripts/doctor.mjs", "DOCTOR_VERSION = DSAF_VERSION"],
    ["scripts/ci-report.mjs", "CI_REPORT_VERSION = DSAF_VERSION"],
    ["scripts/fix-floor.mjs", "FIX_VERSION = DSAF_VERSION"],
    ["scripts/generate-guardrails.mjs", "GENERATOR_VERSION = DSAF_VERSION"],
    ["scripts/update-check.mjs", "UPDATE_CHECK_VERSION = DSAF_VERSION"],
    ["scripts/update.mjs", "UPDATE_VERSION = DSAF_VERSION"],
    ["scripts/audit-design-md.mjs", "DESIGN_MD_VERSION = DSAF_VERSION"],
    ["scripts/audit-craft-slop.mjs", "CRAFT_SLOP_VERSION = DSAF_VERSION"],
    ["scripts/audit-adoption.mjs", "ADOPTION_VERSION = DSAF_VERSION"],
    ["scripts/classify-visual-diff.mjs", "CLASSIFIER_VERSION = DSAF_VERSION"],
  ];
  for (const [rel, marker] of verMap) {
    if (!readFileSync(join(SKILL_DIR, rel), "utf8").includes(marker)) {
      console.error(`ERROR: skill/${rel} missing version contract '${marker}'`);
      process.exit(1);
    }
  }
  for (const [rel, schemaId] of [
    ["scripts/command-manifest.mjs", "dsaf-command-manifest/1"],
    ["scripts/ds-manifest.mjs", "dsaf-ds-manifest/1"],
    ["scripts/ds-manifest.mjs", "dsaf-rules-for/1"],
    ["scripts/compute-scorecard.mjs", "dsaf-scores/2"],
    ["scripts/audit-pipeline.mjs", "dsaf-audit/1"],
    ["scripts/generate-personas.mjs", "dsaf-personas/1"],
    ["scripts/audit-runtime.mjs", "dsaf-runtime/2"],
    ["scripts/setup.mjs", "dsaf-setup/1"],
    ["scripts/update.mjs", "dsaf-update/1"],
    ["scripts/audit-design-md.mjs", "dsaf-design-md/1"],
    ["scripts/audit-craft-slop.mjs", "dsaf-craft-slop/1"],
    ["scripts/audit-adoption.mjs", "dsaf-adoption/1"],
    ["scripts/classify-visual-diff.mjs", "dsaf-diff-classifier/1"],
    ["scripts/audit-diff.mjs", "dsaf-baseline/1"],
    ["scripts/audit-design-md.mjs", "dsaf-design-md-diff/1"],
    ["scripts/ci-report.mjs", "dsaf-ci-verdict/1"],
    ["scripts/audit-runtime.mjs", "dsaf-inspect/1"],
  ]) {
    if (!readFileSync(join(SKILL_DIR, rel), "utf8").includes(schemaId)) {
      console.error(`ERROR: skill/${rel} missing schema contract '${schemaId}'`);
      process.exit(1);
    }
  }
  {
    const docCheckDirs = [
      join(SKILL_DIR, "SKILL.md"),
      ...readdirSync(join(SKILL_DIR, "references")).map((n) => join(SKILL_DIR, "references", n)),
      ...readdirSync(join(REPO_ROOT, "examples")).map((n) => join(REPO_ROOT, "examples", n)),
    ];
    for (const p of docCheckDirs) {
      if (!p.endsWith(".md") || !existsSync(p)) continue;
      const body = readFileSync(p, "utf8");
      if (/Accessible Perceptual Contrast Algorithm|APCA-W3/i.test(body)) {
        console.error(`ERROR: leftover APCA reference found in ${relative(REPO_ROOT, p)}`);
        process.exit(1);
      }
    }
  }

  // CLI/MCP Manifest Parity & Cost Budget Gate (scripts/command-costs.json)
  {
    const costsPath = join(REPO_ROOT, "scripts/command-costs.json");
    if (!existsSync(costsPath)) {
      console.error("ERROR: missing scripts/command-costs.json");
      process.exit(1);
    }
    const costs = JSON.parse(readFileSync(costsPath, "utf8"));
    assert.equal(costs.schema, "dsaf-command-costs/1", "scripts/command-costs.json schema mismatch");
    assert.equal(MANIFEST_VERSION, pkg.version, `command-manifest.mjs MANIFEST_VERSION !== ${pkg.version}`);

    const REGEX_PREFIX_KW = new Set(["return", "case", "throw", "typeof", "void", "delete", "in", "instanceof", "of", "await", "yield", "new", "else", "do", "default", "debugger", "break", "continue"]);
    const PAREN_CTRL_KW = new Set(["if", "while", "for", "with"]);
    const extractLocalImports = (src) => {
      const specs = [];
      const n = src.length;
      let i = src.charCodeAt(0) === 0xfeff ? 1 : 0;
      if (src.startsWith("#!", i)) {
        while (i < n && src[i] !== "\n") i++;
      }
      const skipWsComments = () => {
        let sawNl = false;
        while (i < n) {
          const c = src[i];
          if (c === " " || c === "\t" || c === "\r" || c === "\n") {
            if (c === "\r" || c === "\n") sawNl = true;
            i++;
            continue;
          }
          if (c === "/" && src[i + 1] === "/") {
            i += 2;
            while (i < n && src[i] !== "\n") {
              if (src[i] === "\r") sawNl = true;
              i++;
            }
            continue;
          }
          if (c === "/" && src[i + 1] === "*") {
            i += 2;
            while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
              if (src[i] === "\n" || src[i] === "\r") sawNl = true;
              i++;
            }
            if (i + 1 < n && src[i] === "*" && src[i + 1] === "/") i += 2;
            else i = n;
            continue;
          }
          break;
        }
        return sawNl;
      };
      const skipRegexLiteral = () => {
        i++; // consume '/'
        let inClass = false;
        while (i < n) {
          const rc = src[i];
          if (rc === "\\" && i + 1 < n) {
            if (src[i + 1] === "\n" || src[i + 1] === "\r") break;
            i += 2;
            continue;
          }
          if (rc === "\n" || rc === "\r") break;
          if (rc === "[") { inClass = true; i++; continue; }
          if (rc === "]" && inClass) { inClass = false; i++; continue; }
          if (rc === "/" && !inClass) {
            i++;
            while (i < n && src[i] >= "a" && src[i] <= "z") i++;
            return;
          }
          i++;
        }
      };
      const readQuoted = () => {
        const q = src[i];
        if (q !== '"' && q !== "'") return null;
        let out = "";
        i++;
        while (i < n && src[i] !== q) {
          if (src[i] === "\\" && i + 1 < n) {
            out += src[i + 1];
            i += 2;
            continue;
          }
          if (src[i] === "\n") return null;
          out += src[i];
          i++;
        }
        if (src[i] !== q) return null;
        i++;
        return out;
      };
      const skipStringOrTpl = () => {
        const q = src[i];
        if (q === '"' || q === "'") {
          i++;
          while (i < n && src[i] !== q) {
            if (src[i] === "\\" && i + 1 < n) i += 2;
            else i++;
          }
          if (src[i] === q) i++;
          return true;
        }
        if (q === "`") {
          const stack = [{ braces: 0, canRegex: false, lastCtrlKw: false, parenCtrl: [], prevDot: false, prevInt: false, afterDecDot: false }];
          i++;
          while (i < n && stack.length > 0) {
            const top = stack[stack.length - 1];
            const c = src[i];
            if (top.braces === 0) {
              if (c === "\\" && i + 1 < n) { i += 2; continue; }
              if (c === "`") { stack.pop(); i++; continue; }
              if (c === "$" && src[i + 1] === "{") { stack.push({ braces: 1, canRegex: true, lastCtrlKw: false, parenCtrl: [], prevDot: false, prevInt: false, afterDecDot: false }); i += 2; continue; }
              i++;
            } else {
              if (c === " " || c === "\t" || c === "\r" || c === "\n" || (c === "/" && (src[i + 1] === "/" || src[i + 1] === "*"))) {
                skipWsComments();
                top.prevInt = false;
                top.afterDecDot = false;
                continue;
              }
              if (c === '"' || c === "'" || c === "`") {
                skipStringOrTpl();
                top.canRegex = false;
                top.lastCtrlKw = false;
                top.prevDot = false;
                top.prevInt = false;
                top.afterDecDot = false;
                continue;
              }
              if (c === "/" && src[i + 1] !== "/" && src[i + 1] !== "*") {
                if (top.canRegex) {
                  skipRegexLiteral();
                  top.canRegex = false;
                } else {
                  i++;
                  top.canRegex = true;
                }
                top.lastCtrlKw = false;
                top.prevDot = false;
                top.prevInt = false;
                top.afterDecDot = false;
                continue;
              }
              if (c === "{") { top.braces++; top.canRegex = true; top.lastCtrlKw = false; top.prevDot = false; top.prevInt = false; top.afterDecDot = false; i++; continue; }
              if (c === "}") {
                top.braces--;
                if (top.braces === 0) stack.pop();
                else { top.canRegex = true; top.lastCtrlKw = false; top.prevDot = false; top.prevInt = false; top.afterDecDot = false; }
                i++;
                continue;
              }
              if (c === "(") { top.parenCtrl.push(top.lastCtrlKw); top.canRegex = true; top.lastCtrlKw = false; top.prevDot = false; top.prevInt = false; top.afterDecDot = false; i++; continue; }
              if (c === ")") { top.canRegex = Boolean(top.parenCtrl.pop()); top.lastCtrlKw = false; top.prevDot = false; top.prevInt = false; top.afterDecDot = false; i++; continue; }
              if ((c === "+" && src[i + 1] === "+") || (c === "-" && src[i + 1] === "-")) {
                top.lastCtrlKw = false;
                top.prevDot = false;
                top.prevInt = false;
                top.afterDecDot = false;
                i += 2;
                continue;
              }
              if (c === "." && src[i + 1] === "." && src[i + 2] === ".") {
                top.lastCtrlKw = false;
                top.prevDot = false;
                top.prevInt = false;
                top.afterDecDot = false;
                top.canRegex = true;
                i += 3;
                continue;
              }
              if (isIdChar(c)) {
                const start = i;
                while (i < n && isIdChar(src[i])) i++;
                const word = src.slice(start, i);
                top.canRegex = !top.prevDot && REGEX_PREFIX_KW.has(word);
                top.lastCtrlKw = top.prevDot ? false : word === "await" ? top.lastCtrlKw : PAREN_CTRL_KW.has(word);
                top.prevInt = !top.afterDecDot && !top.prevDot && /^(?:0|[1-9][0-9_]*)$/.test(word);
                top.afterDecDot = false;
                top.prevDot = false;
                continue;
              }
              top.lastCtrlKw = false;
              if (c === ".") {
                if (top.prevInt) {
                  top.prevDot = false;
                  top.afterDecDot = true;
                } else {
                  top.prevDot = true;
                  top.afterDecDot = false;
                }
                top.prevInt = false;
                top.canRegex = false;
              } else if (c === "#") {
                top.prevDot = true;
                top.prevInt = false;
                top.afterDecDot = false;
                top.canRegex = false;
              } else {
                top.prevDot = false;
                top.prevInt = false;
                top.afterDecDot = false;
                if (c === "]") top.canRegex = false;
                else if ("[;,=:?!&|*^~<>+-%".includes(c)) top.canRegex = true;
              }
              i++;
            }
          }
          return true;
        }
        return false;
      };
      const isIdChar = (ch) => ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
      let atStmtBoundary = true;
      let canStartRegex = true;
      let sawAfterImportSpec = false;
      let prevWasDot = false;
      let prevWasInt = false;
      let afterDecDot = false;
      let lastCtrlKw = false;
      const parenCtrlStack = [];
      let braceDepth = 0;
      let parenDepth = 0;
      while (i < n) {
        const beforeWs = i;
        const sawNl = skipWsComments();
        if (i !== beforeWs) {
          prevWasInt = false;
          afterDecDot = false;
          if (sawNl && braceDepth === 0 && parenDepth === 0) {
            if (!prevWasDot) atStmtBoundary = true;
            if (sawAfterImportSpec) {
              canStartRegex = true;
              sawAfterImportSpec = false;
            }
          }
        }
        if (i >= n) break;
        const c = src[i];
        if (c === '"' || c === "'" || c === "`") {
          skipStringOrTpl();
          atStmtBoundary = false;
          canStartRegex = false;
          sawAfterImportSpec = false;
          prevWasDot = false;
          prevWasInt = false;
          afterDecDot = false;
          lastCtrlKw = false;
          continue;
        }
        if (c === "/" && src[i + 1] !== "/" && src[i + 1] !== "*") {
          if (canStartRegex) {
            skipRegexLiteral();
            canStartRegex = false;
          } else {
            i++;
            canStartRegex = true;
          }
          atStmtBoundary = false;
          sawAfterImportSpec = false;
          prevWasDot = false;
          prevWasInt = false;
          afterDecDot = false;
          lastCtrlKw = false;
          continue;
        }
        if (c === ";") { i++; atStmtBoundary = true; canStartRegex = true; sawAfterImportSpec = false; prevWasDot = false; prevWasInt = false; afterDecDot = false; lastCtrlKw = false; continue; }
        if (c === "{") { braceDepth++; i++; atStmtBoundary = false; canStartRegex = true; sawAfterImportSpec = false; prevWasDot = false; prevWasInt = false; afterDecDot = false; lastCtrlKw = false; continue; }
        if (c === "}") { if (braceDepth > 0) braceDepth--; i++; atStmtBoundary = braceDepth === 0; canStartRegex = true; sawAfterImportSpec = false; prevWasDot = false; prevWasInt = false; afterDecDot = false; lastCtrlKw = false; continue; }
        if (c === "(") { parenDepth++; parenCtrlStack.push(lastCtrlKw); i++; atStmtBoundary = false; canStartRegex = true; sawAfterImportSpec = false; prevWasDot = false; prevWasInt = false; afterDecDot = false; lastCtrlKw = false; continue; }
        if (c === ")") { if (parenDepth > 0) parenDepth--; i++; atStmtBoundary = false; canStartRegex = Boolean(parenCtrlStack.pop()); sawAfterImportSpec = false; prevWasDot = false; prevWasInt = false; afterDecDot = false; lastCtrlKw = false; continue; }
        if ((c === "+" && src[i + 1] === "+") || (c === "-" && src[i + 1] === "-")) {
          i += 2;
          atStmtBoundary = false;
          sawAfterImportSpec = false;
          prevWasDot = false;
          prevWasInt = false;
          afterDecDot = false;
          lastCtrlKw = false;
          continue;
        }
        if (c === "." && src[i + 1] === "." && src[i + 2] === ".") {
          i += 3;
          atStmtBoundary = false;
          sawAfterImportSpec = false;
          prevWasDot = false;
          prevWasInt = false;
          afterDecDot = false;
          lastCtrlKw = false;
          canStartRegex = true;
          continue;
        }
        if (atStmtBoundary && braceDepth === 0 && parenDepth === 0 && (src.startsWith("import", i) || src.startsWith("export", i))) {
          const kw = src.startsWith("import", i) ? "import" : "export";
          if (!isIdChar(src[i + 6])) {
            i += 6;
            skipWsComments();
            if (kw === "import" && (src[i] === '"' || src[i] === "'")) {
              const s = readQuoted();
              if (s) specs.push(s);
              atStmtBoundary = false;
              canStartRegex = false;
              sawAfterImportSpec = true;
              prevWasDot = false;
              prevWasInt = false;
              afterDecDot = false;
              lastCtrlKw = false;
              continue;
            }
            if (kw === "export" && src[i] !== "*" && src[i] !== "{") {
              if (src.startsWith("type", i) && !isIdChar(src[i + 4])) {
                i += 4;
                skipWsComments();
              }
              if (src[i] !== "*" && src[i] !== "{") {
                atStmtBoundary = false;
                canStartRegex = true;
                sawAfterImportSpec = false;
                prevWasDot = false;
                prevWasInt = false;
                afterDecDot = false;
                lastCtrlKw = false;
                continue;
              }
            }
            if (kw === "import" && (src[i] === "(" || src[i] === ".")) {
              atStmtBoundary = false;
              canStartRegex = src[i] === "(";
              sawAfterImportSpec = false;
              prevWasDot = src[i] === ".";
              prevWasInt = false;
              afterDecDot = false;
              lastCtrlKw = false;
              continue;
            }
            let innerBrace = 0;
            let sawOpenBrace = false;
            while (i < n) {
              skipWsComments();
              if (i >= n) break;
              const sc = src[i];
              if (sc === '"' || sc === "'" || sc === "`") { skipStringOrTpl(); continue; }
              if (sc === ";") { i++; atStmtBoundary = true; canStartRegex = true; sawAfterImportSpec = false; prevWasDot = false; prevWasInt = false; afterDecDot = false; lastCtrlKw = false; break; }
              if (sc === "{") { innerBrace++; sawOpenBrace = true; i++; continue; }
              if (sc === "}") {
                if (innerBrace > 0) {
                  innerBrace--;
                  i++;
                  if (kw === "export" && sawOpenBrace && innerBrace === 0) {
                    skipWsComments();
                    if (src.startsWith("from", i) && !isIdChar(src[i + 4])) {
                      i += 4;
                      skipWsComments();
                      const s = readQuoted();
                      if (s) specs.push(s);
                      atStmtBoundary = false;
                      canStartRegex = false;
                      sawAfterImportSpec = true;
                    } else {
                      atStmtBoundary = true;
                      canStartRegex = true;
                      sawAfterImportSpec = false;
                    }
                    prevWasDot = false;
                    prevWasInt = false;
                    afterDecDot = false;
                    lastCtrlKw = false;
                    break;
                  }
                } else {
                  braceDepth = Math.max(0, braceDepth - 1);
                  i++;
                  atStmtBoundary = braceDepth === 0;
                  canStartRegex = true;
                  sawAfterImportSpec = false;
                  prevWasDot = false;
                  prevWasInt = false;
                  afterDecDot = false;
                  lastCtrlKw = false;
                  break;
                }
                continue;
              }
              if (innerBrace === 0 && src.startsWith("from", i) && !isIdChar(src[i - 1]) && !isIdChar(src[i + 4])) {
                const savedI = i;
                i += 4;
                skipWsComments();
                const s = readQuoted();
                if (s) {
                  specs.push(s);
                  atStmtBoundary = false;
                  canStartRegex = false;
                  sawAfterImportSpec = true;
                  prevWasDot = false;
                  prevWasInt = false;
                  afterDecDot = false;
                  lastCtrlKw = false;
                  break;
                }
                i = savedI + 4;
                continue;
              }
              if (isIdChar(sc)) {
                while (i < n && isIdChar(src[i])) i++;
              } else {
                i++;
              }
            }
            continue;
          }
        }
        if (isIdChar(c)) {
          const start = i;
          while (i < n && isIdChar(src[i])) i++;
          const word = src.slice(start, i);
          atStmtBoundary = false;
          canStartRegex = !prevWasDot && REGEX_PREFIX_KW.has(word);
          lastCtrlKw = prevWasDot ? false : word === "await" ? lastCtrlKw : PAREN_CTRL_KW.has(word);
          sawAfterImportSpec = false;
          prevWasInt = !afterDecDot && !prevWasDot && /^(?:0|[1-9][0-9_]*)$/.test(word);
          afterDecDot = false;
          prevWasDot = false;
        } else {
          i++;
          atStmtBoundary = false;
          sawAfterImportSpec = false;
          lastCtrlKw = false;
          if (c === ".") {
            if (prevWasInt) {
              prevWasDot = false;
              afterDecDot = true;
            } else {
              prevWasDot = true;
              afterDecDot = false;
            }
            prevWasInt = false;
            canStartRegex = false;
          } else if (c === "#") {
            prevWasDot = true;
            prevWasInt = false;
            afterDecDot = false;
            canStartRegex = false;
          } else {
            prevWasDot = false;
            prevWasInt = false;
            afterDecDot = false;
            if (c === "]") canStartRegex = false;
            else if ("[,=:?!&|*^~<>+-%".includes(c)) canStartRegex = true;
          }
        }
      }
      return specs;
    };

    // Sanity check for extractLocalImports lexer edge cases
    assert.deepEqual(extractLocalImports("#!/usr/bin/env node\nconst x = 1\nimport './a.mjs'\n"), ["./a.mjs"]);
    assert.deepEqual(extractLocalImports("import './a.mjs'\n/'/.test('x')\nimport './b.mjs'\n"), ["./a.mjs", "./b.mjs"]);
    assert.deepEqual(extractLocalImports("const x = obj.default / 2; const y = \"'\"; import './c.mjs'\n"), ["./c.mjs"]);
    assert.deepEqual(extractLocalImports("const re = /['\"`]/g\nimport './b.mjs'\n"), ["./b.mjs"]);
    assert.deepEqual(extractLocalImports("export { foo }\nimport './c.mjs'\n"), ["./c.mjs"]);
    assert.deepEqual(extractLocalImports("export * from './d.mjs'\nexport { x } from './e.mjs'\n"), ["./d.mjs", "./e.mjs"]);
    assert.deepEqual(
      extractLocalImports('const s = "import \'./bad1.mjs\'";\n/* import \'./bad2.mjs\' */\n// import \'./bad3.mjs\'\nconst t = `hello ${1 + 2} import \'./bad4.mjs\'`;\nimport \'./f.mjs\'\n'),
      ["./f.mjs"]
    );
    assert.deepEqual(extractLocalImports("import.meta.url\nimport './g.mjs'\n"), ["./g.mjs"]);
    assert.deepEqual(extractLocalImports("const t = `${/'/.test(a)} ${/{/.test(b)}`;\nimport './h.mjs'\n"), ["./h.mjs"]);
    assert.deepEqual(extractLocalImports("if (cond) /'/.test(x);\nimport './i.mjs'\n"), ["./i.mjs"]);
    assert.deepEqual(extractLocalImports("import from from './j.mjs'\nimport * as from from './k.mjs'\nexport * as from from './l.mjs'\n"), ["./j.mjs", "./k.mjs", "./l.mjs"]);
    assert.deepEqual(extractLocalImports("export default /'/.test('x');\nimport './m.mjs';\n"), ["./m.mjs"]);
    assert.deepEqual(extractLocalImports("async function f(y){ for await (const x of y) /'/.test(x); }\nimport './n.mjs';\n"), ["./n.mjs"]);
    assert.deepEqual(extractLocalImports("debugger\n/'/.test('x');\nimport './o.mjs';\n"), ["./o.mjs"]);
    assert.deepEqual(extractLocalImports("const x = obj.\n  export * 2;\nimport './p.mjs';\n"), ["./p.mjs"]);
    assert.deepEqual(extractLocalImports("const a = [...await /'/.exec(s)];\nimport './q.mjs';\n"), ["./q.mjs"]);
    assert.deepEqual(extractLocalImports("1.\nif (a) /'/.test(b);\nimport './r.mjs';\n"), ["./r.mjs"]);
    assert.deepEqual(extractLocalImports("const t = `${[...await /'/.exec(s)]}`;\nimport './s.mjs';\n"), ["./s.mjs"]);
    assert.deepEqual(extractLocalImports("const x = 1.5.default / 2; const y = \"'\";\nimport './t.mjs';\n"), ["./t.mjs"]);
    assert.deepEqual(extractLocalImports("class C { #default = 1; f() { return this.#default / 2; } }\nimport './u.mjs' // /\n"), ["./u.mjs"]);
    assert.deepEqual(extractLocalImports("class C { #in = 1; f() { return `${this.#in / 2} '`; } }\nimport './v.mjs'\n"), ["./v.mjs"]);
    assert.deepEqual(extractLocalImports("while (a) {\n  if (b) break\n  /'/.test(c)\n}\nimport './w.mjs'\n"), ["./w.mjs"]);
    assert.deepEqual(extractLocalImports("while (a) {\n  if (b) continue\n  /'/.test(c)\n}\nimport './x.mjs'\n"), ["./x.mjs"]);
    assert.deepEqual(extractLocalImports("const t = `${[/'/.test(s)]}`;\nimport './y.mjs'\n"), ["./y.mjs"]);

    const collectStaticClosure = (entryRel, seen = new Set()) => {
      if (seen.has(entryRel)) return seen;
      seen.add(entryRel);
      const abs = join(REPO_ROOT, entryRel);
      const src = readFileSync(abs, "utf8");
      for (const spec of extractLocalImports(src)) {
        let childRel = null;
        if (spec.startsWith("./") || spec.startsWith("../")) {
          childRel = relative(REPO_ROOT, resolve(dirname(abs), spec)).replace(/\\/g, "/");
        } else if (spec === "@cyberskill/dsaf") {
          childRel = "skill/scripts/index.mjs";
        } else if (spec.startsWith("@cyberskill/dsaf/")) {
          childRel = spec.slice("@cyberskill/dsaf/".length);
        }
        if (!childRel) continue;
        if (!existsSync(join(REPO_ROOT, childRel))) {
          throw new Error(`Missing local import target '${childRel}' referenced from ${entryRel} (${spec})`);
        }
        collectStaticClosure(childRel, seen);
      }
      return seen;
    };

    const budgetEnv = { ...process.env, DSAF_NO_UPDATE_CHECK: "1" };
    const repoReal = realpathSync(REPO_ROOT);
    let rtProbeDir = "";
    let budgetError = null;
    try {
      rtProbeDir = mkdtempSync(join(tmpdir(), "dsaf-rtmods-"));
      const rtHookCode = [
        'import { appendFileSync, realpathSync } from "node:fs";',
        'import { isAbsolute, relative, sep } from "node:path";',
        'import { fileURLToPath } from "node:url";',
        'let outFile = "", repoRoot = "";',
        'export async function initialize(data) { outFile = data?.outFile || ""; repoRoot = data?.repoRoot || ""; }',
        'export async function resolve(specifier, context, nextResolve) {',
        '  const res = await nextResolve(specifier, context);',
        '  if (outFile && repoRoot && res?.url?.startsWith("file://")) {',
        '    let fp = fileURLToPath(res.url);',
        '    try { fp = realpathSync(fp); } catch {}',
        '    const rel = relative(repoRoot, fp);',
        '    if (rel && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel) && !rel.split(sep).includes("node_modules")) {',
        '      appendFileSync(outFile, rel.replace(/\\\\/g, "/") + "\\n");',
        '    }',
        '  }',
        '  return res;',
        '}',
      ].join("\n");
      const rtRegisterFile = join(rtProbeDir, "register.mjs");
      writeFileSync(
        rtRegisterFile,
        `import { register } from "node:module";\nconst hookUrl = ${JSON.stringify(pathToFileURL(join(rtProbeDir, "hook.mjs")).href)};\nregister(hookUrl, { data: { outFile: process.env.DSAF_RT_MOD_OUT, repoRoot: process.env.DSAF_RT_MOD_REPO } });\n`
      );
      writeFileSync(join(rtProbeDir, "hook.mjs"), rtHookCode);
      for (const [entryRel, cfg] of Object.entries(costs.entrypoints || {})) {
        const closure = [...collectStaticClosure(entryRel)];
        const totalBytes = closure.reduce((sum, rel) => sum + statSync(join(REPO_ROOT, rel)).size, 0);
        if (closure.length > cfg.maxStaticModules) {
          throw new Error(`ERROR: ${entryRel} staticModules (${closure.length}) exceeded budget (${cfg.maxStaticModules}): ${closure.join(", ")}`);
        }
        if (totalBytes > cfg.maxStaticBytes) {
          throw new Error(`ERROR: ${entryRel} staticBytes (${totalBytes}) exceeded budget (${cfg.maxStaticBytes})`);
        }
        for (const forbidden of cfg.forbiddenStaticImports || []) {
          if (closure.includes(forbidden)) {
            throw new Error(`ERROR: ${entryRel} statically imports forbidden heavy module '${forbidden}'`);
          }
        }
        for (const [cmdName, cmdCfg] of Object.entries(cfg.commands || {})) {
          const stdinInput = Array.isArray(cmdCfg.stdinNdjson) ? cmdCfg.stdinNdjson.join("\n") + "\n" : undefined;
          // Best of three: one slow process start on a loaded runner is not a regression, three in a row are.
          // budgetMs: the written number under DSAF_TIMING_STRICT=1, four times it (at least two seconds) elsewhere.
          const maxMs = budgetMs(cmdCfg.maxColdStartMs);
          let elapsedMs = Infinity;
          for (let attempt = 0; attempt < 3 && elapsedMs > maxMs; attempt++) {
            const t0 = performance.now();
            const res = spawnSync(process.execPath, [join(REPO_ROOT, entryRel), ...(cmdCfg.args || [])], {
              cwd: REPO_ROOT,
              input: stdinInput,
              encoding: "utf8",
              env: budgetEnv,
            });
            elapsedMs = Math.min(elapsedMs, Math.round(performance.now() - t0));
            if (res.status !== 0) {
              throw new Error(`ERROR: cost-budget command '${entryRel} ${cmdName}' failed (status=${res.status}): ${res.stderr}`);
            }
          }
          if (elapsedMs > maxMs) {
            throw new Error(`ERROR: cost-budget command '${entryRel} ${cmdName}' cold start ${elapsedMs}ms > ${maxMs}ms (best of three)`);
          }
          if (typeof cmdCfg.maxRuntimeModules === "number") {
            const modLog = join(rtProbeDir, `${cmdName.replace(/[^A-Za-z0-9_-]/g, "_")}.log`);
            writeFileSync(modLog, "");
            const importFlag = `--import=${pathToFileURL(rtRegisterFile).href}`;
            const nextNodeOpts = [budgetEnv.NODE_OPTIONS, importFlag].filter(Boolean).join(" ");
            const probeRes = spawnSync(
              process.execPath,
              [join(REPO_ROOT, entryRel), ...(cmdCfg.args || [])],
              {
                cwd: REPO_ROOT,
                input: stdinInput,
                encoding: "utf8",
                env: { ...budgetEnv, NODE_OPTIONS: nextNodeOpts, DSAF_RT_MOD_OUT: modLog, DSAF_RT_MOD_REPO: repoReal },
              }
            );
            if (probeRes.status !== 0) {
              throw new Error(`ERROR: runtime-module probe '${entryRel} ${cmdName}' failed: ${probeRes.stderr}`);
            }
            const loadedMods = [...new Set(readFileSync(modLog, "utf8").split(/\r?\n/).filter(Boolean))];
            if (loadedMods.length === 0) {
              throw new Error(`ERROR: '${entryRel} ${cmdName}' recorded 0 local modules (runtime probe hook malfunctioned)`);
            }
            if (loadedMods.length > cmdCfg.maxRuntimeModules) {
              throw new Error(`ERROR: '${entryRel} ${cmdName}' loaded ${loadedMods.length} local modules > maxRuntimeModules=${cmdCfg.maxRuntimeModules}: ${loadedMods.join(", ")}`);
            }
          }
        }
      }
    } catch (err) {
      budgetError = err instanceof Error ? err.message : String(err);
    } finally {
      if (rtProbeDir) rmSync(rtProbeDir, { recursive: true, force: true });
    }
    if (budgetError) {
      console.error(budgetError);
      process.exit(1);
    }

    const manifestCliRes = spawnSync(process.execPath, [cliPath, "manifest", "--json"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: budgetEnv,
    });
    if (manifestCliRes.status !== 0) {
      console.error(`ERROR: bin/dsaf.mjs manifest --json failed: ${manifestCliRes.stderr}`);
      process.exit(1);
    }
    const manifestDoc = JSON.parse(manifestCliRes.stdout);
    assert.equal(manifestDoc.schema, "dsaf-command-manifest/1");
    assert.equal(manifestDoc.version, pkg.version);
    assert.deepEqual(
      manifestDoc.cli.commands.map((c) => c.name),
      Object.keys(CLI_COMMANDS),
      "dsaf manifest --json CLI commands must match CLI_COMMANDS 1:1"
    );
    assert.equal(manifestDoc.mcp.toolCount, 16);
    assert.deepEqual(manifestDoc.mcp.tools, MCP_TOOL_DEFINITIONS, "dsaf manifest --json MCP tools must match MCP_TOOL_DEFINITIONS 1:1");

    const mcpPath = join(SKILL_DIR, "scripts/mcp-server.mjs");
    const mcpNdjson =
      [
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      ].join("\n") + "\n";
    const mcpRes = spawnSync(process.execPath, [mcpPath], {
      cwd: REPO_ROOT,
      input: mcpNdjson,
      encoding: "utf8",
      env: budgetEnv,
    });
    if (mcpRes.status !== 0) {
      console.error(`ERROR: live mcp-server.mjs tools/list probe failed: ${mcpRes.stderr}`);
      process.exit(1);
    }
    const mcpLines = mcpRes.stdout.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(mcpLines.length, 2);
    assert.equal(mcpLines[0].result.serverInfo.version, pkg.version);
    assert.equal(mcpLines[1].result.tools.length, 16);
    assert.deepEqual(mcpLines[1].result.tools, MCP_TOOL_DEFINITIONS, "Live MCP tools/list must match MCP_TOOL_DEFINITIONS 1:1");

    const ruleDocsGen = join(REPO_ROOT, "scripts/generate-rule-docs.mjs");
    if (existsSync(ruleDocsGen)) {
      runNode(ruleDocsGen, ["--check"]);
    }
  }

  const vibeEvalPath = join(REPO_ROOT, "benchmarks/vibe-evals/evaluate.mjs");
  if (existsSync(vibeEvalPath)) {
    runNode(vibeEvalPath, ["--self-test"]);
  }

  // E1: data-driven rule fixtures (tests/rules/<rule>/{valid,invalid}/). Quiet unless a fixture fails.
  const ruleFixturesPath = join(REPO_ROOT, "tests/rules/run.mjs");
  if (existsSync(ruleFixturesPath)) {
    const fixRes = spawnSync(process.execPath, ["--test", ruleFixturesPath], { cwd: REPO_ROOT, encoding: "utf8" });
    if (fixRes.status !== 0) {
      process.stdout.write(fixRes.stdout || "");
      process.stderr.write(fixRes.stderr || "");
      process.exit(fixRes.status || 1);
    }
    console.log(`RULE_FIXTURES_PASSED (${/rule fixtures: [^\n]*/.exec(fixRes.stdout || "")?.[0] || "tests/rules"})`);
  }

  // A8: every versioned JSON output validates against its published schema (schemas/*.schema.json). Quiet unless one fails.
  const schemaTestsPath = join(REPO_ROOT, "tests/schemas/run.mjs");
  if (existsSync(schemaTestsPath)) {
    const schemaRes = spawnSync(process.execPath, ["--test", schemaTestsPath], { cwd: REPO_ROOT, encoding: "utf8" });
    if (schemaRes.status !== 0) {
      process.stdout.write(schemaRes.stdout || "");
      process.stderr.write(schemaRes.stderr || "");
      process.exit(schemaRes.status || 1);
    }
    console.log(`JSON_SCHEMAS_PASSED (${/\bpass \d+/.exec(schemaRes.stdout || "")?.[0] || "tests/schemas"})`);
  }

  // E4: the public API, imported by package name from a packed and installed tarball. Quiet unless it fails.
  const apiTestPath = join(REPO_ROOT, "tests/api/run.mjs");
  if (existsSync(apiTestPath)) {
    const apiRes = spawnSync(process.execPath, ["--test", apiTestPath], { cwd: REPO_ROOT, encoding: "utf8" });
    if (apiRes.status !== 0) {
      process.stdout.write(apiRes.stdout || "");
      process.stderr.write(apiRes.stderr || "");
      process.exit(apiRes.status || 1);
    }
    console.log("PUBLIC_API_SMOKE_PASSED (tests/api)");
  }

  for (const f of readdirSync(calDirCheck).filter((n) => n.endsWith(".scores.json")).sort()) {
    const calDoc = JSON.parse(readFileSync(join(calDirCheck, f), "utf8"));
    // engine_version records the release a fixture was written for; it is not bumped with each release.
    if (typeof calDoc.engine_version !== "string" || !STRICT_PKG_SEMVER_RE.test(calDoc.engine_version)) {
      console.error(`ERROR: calibration fixture ${f} engine_version (${calDoc.engine_version}) is not a version string`);
      process.exit(1);
    }
    if (!Object.prototype.hasOwnProperty.call(calDoc, "review_provenance") || !Array.isArray(calDoc.waivers)) {
      console.error(`ERROR: calibration fixture ${f} missing review_provenance or waivers field`);
      process.exit(1);
    }
    if (calDoc.type === "system") {
      for (const [phaseKey, pMap] of Object.entries(calDoc.criteria || {})) {
        for (const [cid, entry] of Object.entries(pMap || {})) {
          if (!entry.check_type) {
            console.error(`ERROR: system calibration fixture ${f} ${phaseKey}.${cid} missing check_type`);
            process.exit(1);
          }
        }
      }
    }
  }

  // The schema $id URLs point at the site, which copies docs/public/ verbatim: docs/public/schemas/ must be a byte copy of schemas/.
  for (const dir of ["schemas", "docs/public/schemas"]) {
    const other = dir === "schemas" ? "docs/public/schemas" : "schemas";
    for (const name of readdirSync(join(REPO_ROOT, dir))) {
      const srcPath = join(REPO_ROOT, dir, name);
      const twin = join(REPO_ROOT, other, name);
      const srcLst = lstatSync(srcPath);
      if (srcLst.isSymbolicLink() || !srcLst.isFile()) {
        console.error(`ERROR: ${dir}/${name} must be a regular non-symlink file.`);
        process.exit(1);
      }
      if (!existsSync(twin)) {
        console.error(`ERROR: docs/public/schemas/ is out of step with schemas/ (${name}). Run: rm -rf docs/public/schemas && cp -R schemas docs/public/schemas`);
        process.exit(1);
      }
      const twinLst = lstatSync(twin);
      if (twinLst.isSymbolicLink() || !twinLst.isFile()) {
        console.error(`ERROR: ${other}/${name} must be a regular non-symlink file.`);
        process.exit(1);
      }
      if (Buffer.compare(readFileSync(srcPath), readFileSync(twin)) !== 0) {
        console.error(`ERROR: docs/public/schemas/ is out of step with schemas/ (${name}). Run: rm -rf docs/public/schemas && cp -R schemas docs/public/schemas`);
        process.exit(1);
      }
    }
  }
  const syncPluginPath = join(REPO_ROOT, "scripts/sync-claude-plugin.mjs");
  if (spawnSync(process.execPath, [syncPluginPath, "--help"], { encoding: "utf8" }).status !== 0) {
    console.error("ERROR: sync-claude-plugin.mjs --help must exit 0");
    process.exit(1);
  }
  if (spawnSync(process.execPath, [syncPluginPath, "--bogus"], { encoding: "utf8" }).status !== 2) {
    console.error("ERROR: sync-claude-plugin.mjs --bogus must exit 2");
    process.exit(1);
  }
  // plugins/dsaf/ is regenerated in the release commit only (the marketplace serves it from main, so it must hold
  // released code): the release preflight in publish.yml runs `sync-claude-plugin.mjs --check`, not this suite.
  // The release script only runs at release time, so its own suite runs here: it covers how --release-notes
  // turns the Unreleased section into the section of the version being released.
  runNode(join(REPO_ROOT, "scripts/bump-version.mjs"), ["--self-test"]);
  runNode(join(REPO_ROOT, "scripts/action-validate-paths.mjs"), ["--self-test"]);
  runNode(join(REPO_ROOT, "scripts/bump-version.mjs"), ["--check"]);
  const skillPreviewPath = join(SKILL_DIR, "resources/preview-shell.html");
  const docsPreviewPath = join(REPO_ROOT, "docs/public/demo/preview-shell.html");
  for (const [label, p] of [["skill/resources/preview-shell.html", skillPreviewPath], ["docs/public/demo/preview-shell.html", docsPreviewPath]]) {
    const lst = existsSync(p) ? lstatSync(p) : null;
    if (!lst || lst.isSymbolicLink() || !lst.isFile()) {
      console.error(`ERROR: ${label} must be a regular non-symlink file.`);
      process.exit(1);
    }
  }
  if (Buffer.compare(readFileSync(skillPreviewPath), readFileSync(docsPreviewPath)) !== 0) {
    console.error("ERROR: docs/public/demo/preview-shell.html differs from skill/resources/preview-shell.html");
    process.exit(1);
  }
  const sampleReportPath = join(REPO_ROOT, "docs/public/demo/sample-report.html");
  const sampleReportLst = existsSync(sampleReportPath) ? lstatSync(sampleReportPath) : null;
  if (!sampleReportLst || sampleReportLst.isSymbolicLink() || !sampleReportLst.isFile()) {
    console.error("ERROR: docs/public/demo/sample-report.html must be a regular non-symlink file.");
    process.exit(1);
  }
  const sampleReportHtml = readFileSync(sampleReportPath, "utf8");
  const refReportHtml = renderHtmlReport({});
  if (!sampleReportHtml.includes(`DSAF v${pkg.version}`)) {
    console.error(`ERROR: docs/public/demo/sample-report.html missing version marker 'DSAF v${pkg.version}'`);
    process.exit(1);
  }
  const extractTags = (html, tag) => [...html.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "gi"))].map((m) => m[1]);
  const sampleStyles = extractTags(sampleReportHtml, "style");
  const refStyles = extractTags(refReportHtml, "style");
  if (sampleStyles.length === 0 || sampleStyles.length !== refStyles.length || sampleStyles.some((s, i) => s !== refStyles[i])) {
    console.error("ERROR: docs/public/demo/sample-report.html <style> drifted from skill/scripts/generate-html-report.mjs");
    process.exit(1);
  }
  const sampleScripts = extractTags(sampleReportHtml, "script");
  const refScripts = extractTags(refReportHtml, "script");
  if (sampleScripts.length === 0 || sampleScripts.length !== refScripts.length || sampleScripts.some((s, i) => s !== refScripts[i])) {
    console.error("ERROR: docs/public/demo/sample-report.html <script> drifted from skill/scripts/generate-html-report.mjs");
    process.exit(1);
  }

  for (const file of scanRepoTexts(REPO_ROOT)) {
    const rel = relative(REPO_ROOT, file).replace(/\\/g, "/");
    if (
      rel === "scripts/verify-repo.mjs" ||
      rel === "skill/scripts/check-integrity.mjs" ||
      rel === "plugins/dsaf/skills/dsaf/scripts/check-integrity.mjs"
    ) {
      continue;
    }
    const text = readFileSync(file, "utf8");
    const m = PRIVATE_LEAK_RE.exec(text);
    if (m) {
      console.error(`ERROR: private/host path or URL leak '${m[0]}' in ${rel}`);
      process.exit(1);
    }
    for (const term of EXTRA_TERMS) {
      if (text.toLowerCase().includes(term.toLowerCase())) {
        console.error(`ERROR: forbidden private term '${term}' in ${rel}`);
        process.exit(1);
      }
    }
  }

  // Last, after every suite has run: the release job publishes from the tree `npm test` leaves behind, so a file a
  // test wrote under bin/, skill/ or schemas/ would be published with it. Everything npm would pack now must be a
  // file git knows (committed or staged).
  const strayPacked = packedFilesUnknownToGit(npmPackDryRunFiles(), gitTrackedFiles());
  if (strayPacked.length > 0) {
    console.error(`ERROR: npm would publish file(s) git does not know: ${strayPacked.join(", ")}. Delete them (a test left them behind), or 'git add' them if they are new source files.`);
    process.exit(1);
  }

  const junk = scanDisallowedOsFiles(REPO_ROOT);
  if (junk.length > 0) {
    console.error(`ERROR: OS/cache junk present: ${junk.join(", ")}`);
    process.exit(1);
  }

  const expectedGitSha = process.env.EXPECTED_GITCONFIG_SHA;
  if (expectedGitSha) {
    const gitCfg = join(homedir(), ".gitconfig");
    if (!existsSync(gitCfg)) {
      console.error(`ERROR: ~/.gitconfig missing (expected SHA-256 ${expectedGitSha})`);
      process.exit(1);
    }
    const actual = createHash("sha256").update(readFileSync(gitCfg)).digest("hex");
    if (actual !== expectedGitSha) {
      console.error(`ERROR: ~/.gitconfig SHA-256 drifted! expected=${expectedGitSha} actual=${actual}`);
      process.exit(1);
    }
    console.log(`==> [4/4] GITCONFIG_SHA_OK (${actual})`);
  } else {
    console.log("==> [4/4] Repo hygiene, CLI, version parity & schema invariants verified.");
  }

  console.log("ALL_DSAF_ISOLATION_AND_INTEGRITY_CHECKS_PASSED");
}

function canonPath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

const isEntry = Boolean(process.argv[1]) && canonPath(process.argv[1]) === canonPath(fileURLToPath(import.meta.url));
if (isEntry) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
