#!/usr/bin/env node
/**
 * DSAF — Tier 1 Skill Integrity & Self-Test Runner.
 * Verifies required structure, YAML frontmatter, relative markdown links, Canonical
 * Preview Shell attributes, zero contamination in `skill/`, and all CLI self-tests.
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { CLI_COMMANDS, cliUsage, emitErrorJsonAndExit, isDirectCliEntry } from "./command-manifest.mjs";
import { escCtl, safeErr } from "./term-safe.mjs";
import { DSAF_VERSION } from "./version.mjs";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = resolve(SCRIPT_DIR, "..");
export const INTEGRITY_VERSION = DSAF_VERSION;

const REQUIRED_FILES = [
  "SKILL.md",
  "references/step0-intake.md",
  "references/scoring-model.md",
  "references/mode-system.md",
  "references/mode-conformance.md",
  "references/mode-product-ux.md",
  "references/mode-product-ui.md",
  "references/preview-shell-contract.md",
  "resources/preview-shell.html",
  "scripts/audit-pipeline.mjs",
  "scripts/command-manifest.mjs",
  "scripts/version.mjs",
  "scripts/ds-manifest.mjs",
  "scripts/rule-metadata.mjs",
  "scripts/legacy-rules.mjs",
  "scripts/config.mjs",
  "scripts/waivers.mjs",
  "scripts/report-formats.mjs",
  "scripts/worker-pool.mjs",
  "scripts/term-safe.mjs",
  "scripts/changed-lines.mjs",
  "scripts/lib/config-files.mjs",
  "scripts/lib/fs-safe.mjs",
  "scripts/lib/tailwind-core.mjs",
  "scripts/lib/css-core.mjs",
  "scripts/lib/bundle-module.mjs",
  "scripts/lib/discipline-checker.mjs",
  "scripts/lib/source-lexer.mjs",
  "scripts/lib/color-kit.mjs",
  "scripts/lib/default-exclusions.mjs",
  "scripts/lib/parent-watch.mjs",
  "scripts/lib/base-view.mjs",
  "scripts/lib/added-findings.mjs",
  "scripts/lib/finding-identity.mjs",
  "scripts/index.mjs",
  "scripts/index.d.ts",
  "scripts/rule-api.mjs",
  "scripts/rule-registry.mjs",
  "scripts/custom-rules.mjs",
  "scripts/rules/index.mjs",
  "scripts/js-style-objects.mjs",
  "scripts/setup.mjs",
  "scripts/update-check.mjs",
  "scripts/update.mjs",
  "scripts/generate-html-report.mjs",
  "scripts/generate-personas.mjs",
  "scripts/fix-floor.mjs",
  "scripts/token-fix.mjs",
  "scripts/mcp-server.mjs",
  "scripts/recon.mjs",
  "scripts/audit-tokens.mjs",
  "scripts/audit-adoption.mjs",
  "scripts/audit-design-md.mjs",
  "scripts/audit-craft-slop.mjs",
  "scripts/audit-figma-diff.mjs",
  "scripts/audit-runtime.mjs",
  "scripts/compute-scorecard.mjs",
  "scripts/audit-diff.mjs",
  "scripts/classify-visual-diff.mjs",
  "scripts/generate-guardrails.mjs",
  "scripts/ci-report.mjs",
  "scripts/dsaf-hook.mjs",
  "scripts/install-skill.mjs",
  "scripts/doctor.mjs",
  "scripts/check-integrity.mjs",
];

/**
 * The sibling self-test suite a script loads for --self-test (`await import("./<name>-selftest.mjs")`), or null.
 * The suites are development assets: a repository checkout must have every one, the published package ships none.
 */
export function selfTestSuiteOf(scriptSource) {
  return /\bimport\(\s*"\.\/([a-z0-9][a-z0-9-]*-selftest\.mjs)"\s*\)/.exec(String(scriptSource))?.[1] ?? null;
}

/** True inside a repository checkout (the repository verifier sits next to skill/), false in an npm install or an installed skill copy. */
export function isRepositoryCheckout(skillDir = SKILL_DIR) {
  return existsSync(resolve(skillDir, "../scripts/verify-repo.mjs"));
}

/**
 * Rule files that `rules/index.mjs` registers (`export { default as x } from "./<file>.mjs";`), as skill-relative paths.
 * The rule files are required through the index, so registering a rule there is all REQUIRED_FILES needs.
 */
export function registeredRuleFiles(indexSource) {
  return [...String(indexSource).matchAll(/^export\s*\{\s*default\s+as\s+[A-Za-z_$][\w$]*\s*\}\s*from\s*"\.\/([a-z0-9][a-z0-9-]*\.mjs)";/gm)].map((m) => `scripts/rules/${m[1]}`);
}

export function findContamination(text) {
  const s = String(text || "");
  const evolveM = /(?<![A-Za-z0-9_-])\.?evolve\//i.exec(s);
  if (evolveM) return evolveM[0];
  const benchM = /benchmark\.md/i.exec(s);
  if (benchM) return benchM[0];
  const fileUriM = /(?:^|[^a-z])file:\/\/[A-Za-z0-9._:/\\-]+/i.exec(s);
  if (fileUriM) return fileUriM[0];
  // Blank HTTP(S) URLs before checking /Users|home so URLs never need an unbounded lookbehind.
  const noUrls = s.replace(/https?:\/\/[^\s"'<>()[\]{},;\\|`]*/gi, " ");
  const userPathM =
    /(?<![A-Za-z0-9_.-])(?:\/|(?:[A-Za-z]:)?\\{1,2})(?:Users|home)(?:\/|\\{1,2})[A-Za-z0-9._-]+(?=$|[\s"'<>()[\]{},;`:\/\\])/i.exec(
      noUrls
    );
  if (userPathM) return userPathM[0];

  let pos = 0;
  while (pos < noUrls.length) {
    const atIdx = noUrls.indexOf("@", pos);
    if (atIdx === -1) break;
    pos = atIdx + 1;
    let lStart = atIdx;
    while (lStart > 0 && /[A-Za-z0-9._%+-]/.test(noUrls[lStart - 1])) lStart--;
    const local = noUrls.slice(lStart, atIdx);
    if (!local) continue;

    let rEnd = atIdx + 1;
    while (rEnd < noUrls.length && /[A-Za-z0-9.-]/.test(noUrls[rEnd])) rEnd++;
    const domain = noUrls.slice(atIdx + 1, rEnd);
    if (!domain) continue;

    let semEnd = atIdx + 1;
    while (semEnd < noUrls.length && /[A-Za-z0-9.+-]/.test(noUrls[semEnd])) semEnd++;
    const semToken = noUrls.slice(atIdx + 1, semEnd).replace(/\.+$/, "");
    const cleanDomain = domain.replace(/\.+$/, "");
    if (/\.(?:png|jpe?g|webp|svg|gif|avif|ico|woff2?|ttf|otf|eot|css|scss|sass|less|m?js|cjs|json|map|mp4|webm|pdf|txt|xml|tar|tgz|zip)$/i.test(cleanDomain)) continue;
    if (/^(?:example\.com|users\.noreply\.github\.com)$/i.test(cleanDomain)) continue;
    if (
      /^v?\d+\.\d+\.\d+(?:-(?:alpha|beta|rc|next|canary|dev|pre|preview|nightly|insiders|snapshot|experimental)(?:[.-](?:alpha|beta|rc|\d+))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/i.test(
        semToken
      )
    ) {
      continue;
    }

    const labels = domain.split(".");
    for (let li = labels.length - 1; li >= 1; li--) {
      const tm = /^[A-Za-z]{2,}/.exec(labels[li]);
      const hostPrefix = labels.slice(0, li).join(".");
      if (tm && hostPrefix.length > 0) {
        return `${local}@${hostPrefix}.${tm[0]}`;
      }
    }
  }
  return null;
}
const EXTRA_TERMS = String(process.env.DSAF_PRIVATE_TERMS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

function listAllFiles(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === ".DS_Store" || e.name === "node_modules") continue;
    const full = join(dir, e.name);
    if (e.isSymbolicLink()) {
      throw new Error(`Symlinks are not permitted inside Tier 1 skill/ payload: ${relative(SKILL_DIR, full)}`);
    }
    if (e.isDirectory()) out.push(...listAllFiles(full));
    else out.push(full);
  }
  return out;
}

function checkLinks(mdFiles) {
  const errors = [];
  const linkRe = /\[[^\]]+\]\((?!https?:|mailto:|tel:|data:|#|\/)([^)#\s]+(?:#[^)\s]*)?)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/gi;
  for (const file of mdFiles) {
    const body = readFileSync(file, "utf8");
    for (const m of body.matchAll(linkRe)) {
      const targetRel = m[1].split("#")[0];
      if (!targetRel) continue;
      const targetAbs = resolve(dirname(file), targetRel);
      const relFromSkill = relative(SKILL_DIR, targetAbs);
      if (relFromSkill === ".." || relFromSkill.startsWith(`..${sep}`) || isAbsolute(relFromSkill)) {
        errors.push(`${relative(SKILL_DIR, file)}: link escapes skill/ directory -> ${targetRel}`);
        continue;
      }
      if (!existsSync(targetAbs)) {
        errors.push(`${relative(SKILL_DIR, file)}: broken link target ${targetRel}`);
      }
    }
  }
  return errors;
}

/** Runs one script's --self-test in its own process; resolves with its exit status, output and wall time. */
function runSuite(script) {
  return new Promise((done) => {
    const started = performance.now();
    // A section filter left in the environment (sections-selftest.mjs) must not make the integrity gate run a part.
    const { DSAF_SELFTEST_FILTER: _filter, ...env } = process.env;
    const child = spawn(process.execPath, [join(SCRIPT_DIR, script), "--self-test"], { stdio: ["ignore", "pipe", "pipe"], env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    child.on("error", (err) => done({ script, status: null, stdout, stderr: stderr + safeErr(err), ms: performance.now() - started }));
    child.on("close", (status, signal) => done({ script, status: signal ?? status, stdout, stderr, ms: performance.now() - started }));
  });
}

async function main() {
  const argv = process.argv.slice(2);
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        json: { type: "boolean", default: false },
        jobs: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    emitErrorJsonAndExit(2, safeErr(err), argv);
  }
  if (values.help) {
    console.log(cliUsage("Usage: node skill/scripts/check-integrity.mjs [--json] [--jobs <n>] [--help]\n  --jobs <n>  Self-test suites run at the same time (default: 4, fewer on a machine with fewer cores)"));
    process.exit(0);
  }
  if (positionals.length > 0) {
    emitErrorJsonAndExit(2, `unexpected argument '${escCtl(positionals[0])}'.`, argv);
  }
  if (values.jobs !== undefined && !/^[1-9][0-9]?$/.test(values.jobs)) {
    emitErrorJsonAndExit(2, "--jobs must be an integer from 1 to 99.", argv);
  }
  const jobs = values.jobs ? Number(values.jobs) : Math.max(1, Math.min(4, availableParallelism()));
  if (values.json) {
    // --json: progress lines become `steps`, the first error becomes `error`, and one dsaf-integrity/1 document is printed at exit.
    // Errors still go to stderr as text; usage errors (exit 2) get the dsaf-error/1 envelope from ci-report.mjs instead.
    const steps = [];
    let error = null;
    console.log = (msg) => {
      const m = /^==> \[(\d)\/4\] (.*?)(?:\.\.\.)?$/.exec(String(msg));
      if (m) steps.push({ step: Number(m[1]), name: m[2], status: "passed" });
    };
    const errWrite = console.error.bind(console);
    console.error = (msg) => {
      error ??= String(msg).replace(/^ERROR:\s*/, "");
      errWrite(msg);
    };
    process.on("exit", (code) => {
      if (code !== 0 && code !== 1) return;
      if (code === 1 && steps.length > 0) steps[steps.length - 1].status = "failed";
      const doc = { schema: "dsaf-integrity/1", version: INTEGRITY_VERSION, passed: code === 0, steps, selfTests, selfTestsSkipped, error: code === 0 ? null : { message: error || "integrity check failed" } };
      writeSync(1, JSON.stringify(doc, null, 2) + "\n");
    });
  }
  const selfTests = [];
  const selfTestsSkipped = [];
  const repoCheckout = isRepositoryCheckout();

  console.log("==> [1/4] Checking required Tier 1 files & SKILL.md frontmatter...");
  for (const rel of REQUIRED_FILES) {
    const abs = join(SKILL_DIR, rel);
    if (!existsSync(abs)) {
      console.error(`ERROR: missing required file skill/${rel}`);
      process.exit(1);
    }
  }
  // Self-test suites are required in a repository checkout only; the published package leaves them out.
  const missingSuites = new Set();
  for (const name of readdirSync(SCRIPT_DIR).filter((n) => n.endsWith(".mjs") && !n.endsWith("-selftest.mjs")).sort()) {
    const suite = selfTestSuiteOf(readFileSync(join(SCRIPT_DIR, name), "utf8"));
    if (!suite || existsSync(join(SCRIPT_DIR, suite))) continue;
    if (repoCheckout) {
      console.error(`ERROR: missing required file skill/scripts/${suite} (the --self-test suite of ${name})`);
      process.exit(1);
    }
    missingSuites.add(name);
  }
  const ruleFiles = registeredRuleFiles(readFileSync(join(SKILL_DIR, "scripts/rules/index.mjs"), "utf8"));
  for (const rel of ruleFiles) {
    if (!existsSync(join(SKILL_DIR, rel))) {
      console.error(`ERROR: missing required file skill/${rel} (registered in skill/scripts/rules/index.mjs)`);
      process.exit(1);
    }
  }
  const strayRuleFiles = readdirSync(join(SKILL_DIR, "scripts/rules"))
    .filter((name) => name.endsWith(".mjs") && name !== "index.mjs" && !ruleFiles.includes(`scripts/rules/${name}`))
    .sort();
  if (strayRuleFiles.length > 0) {
    console.error(`ERROR: skill/scripts/rules/${strayRuleFiles[0]} is not registered in skill/scripts/rules/index.mjs (add export { default as <name> } from "./<file>.mjs"; there, or move a helper module out of rules/)`);
    process.exit(1);
  }
  const skillMd = readFileSync(join(SKILL_DIR, "SKILL.md"), "utf8");
  const fmMatch = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(skillMd);
  if (!fmMatch || !/^name:[ \t]*(?:["']dsaf["']|dsaf)(?:[ \t]+#.*)?[ \t]*$/m.test(fmMatch[1])) {
    console.error("ERROR: skill/SKILL.md must declare YAML frontmatter 'name: dsaf'");
    process.exit(1);
  }

  console.log("==> [2/4] Checking markdown links & Canonical Preview Shell contract...");
  let files;
  try {
    files = listAllFiles(SKILL_DIR);
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  const mdFiles = files.filter((f) => f.endsWith(".md"));
  const linkErrors = checkLinks(mdFiles);
  if (linkErrors.length > 0) {
    console.error("ERROR: broken relative markdown links:\n" + linkErrors.join("\n"));
    process.exit(1);
  }

  const shellHtml = readFileSync(join(SKILL_DIR, "resources/preview-shell.html"), "utf8");
  for (const marker of ['data-ux-shell-toolbar="v3.0"', 'data-uxs-group="view"', 'data-uxs-group="viewport"', 'data-uxs-group="theme"', 'data-uxs-group="state"', 'data-uxs-group="pins"', "uxs-state-select"]) {
    if (!shellHtml.includes(marker)) {
      console.error(`ERROR: preview-shell.html missing canonical marker '${marker}'`);
      process.exit(1);
    }
  }

  console.log("==> [3/4] Checking ZERO private/org/evolve contamination inside skill/...");
  for (const file of files) {
    const rel = relative(SKILL_DIR, file).replace(/\\/g, "/");
    if (rel === "scripts/check-integrity.mjs") continue;
    const text = readFileSync(file, "utf8");
    const hit = findContamination(text);
    if (hit) {
      console.error(`ERROR: contamination '${hit}' detected inside skill/${rel}`);
      process.exit(1);
    }
    for (const term of EXTRA_TERMS) {
      if (text.toLowerCase().includes(term.toLowerCase())) {
        console.error(`ERROR: private term '${term}' detected inside skill/${rel}`);
        process.exit(1);
      }
    }
  }

  console.log("==> [4/4] Running deterministic CLI --self-test suites...");
  const suites = [
    "command-manifest.mjs",
    "ds-manifest.mjs",
    "config.mjs",
    "waivers.mjs",
    "report-formats.mjs",
    "worker-pool.mjs",
    "js-style-objects.mjs",
    "term-safe.mjs",
    "changed-lines.mjs",
    "rule-api.mjs",
    "rule-registry.mjs",
    "custom-rules.mjs",
    "recon.mjs",
    "generate-personas.mjs",
    "generate-html-report.mjs",
    "ci-report.mjs",
    "dsaf-hook.mjs",
    "fix-floor.mjs",
    "install-skill.mjs",
    "doctor.mjs",
    "audit-tokens.mjs",
    "audit-adoption.mjs",
    "audit-design-md.mjs",
    "audit-craft-slop.mjs",
    "audit-figma-diff.mjs",
    "audit-runtime.mjs",
    "compute-scorecard.mjs",
    "audit-diff.mjs",
    "classify-visual-diff.mjs",
    "generate-guardrails.mjs",
    "audit-pipeline.mjs",
    "mcp-server.mjs",
    "setup.mjs",
    "update-check.mjs",
    "update.mjs",
  ];
  selfTestsSkipped.push(...suites.filter((script) => missingSuites.has(script)));
  // The slowest suites start first so none of them is left running alone at the end; every suite runs even when one
  // fails, so one run lists every failure.
  const slowFirst = ["generate-guardrails.mjs", "ci-report.mjs", "audit-pipeline.mjs", "dsaf-hook.mjs", "audit-tokens.mjs", "fix-floor.mjs"];
  const rank = (script) => (slowFirst.includes(script) ? slowFirst.indexOf(script) : slowFirst.length);
  const queue = suites
    .filter((script) => !missingSuites.has(script))
    .sort((x, y) => rank(x) - rank(y));
  const results = new Map();
  await Promise.all(
    Array.from({ length: jobs }, async () => {
      for (let script = queue.shift(); script; script = queue.shift()) {
        const res = await runSuite(script);
        results.set(script, res);
        if (!values.json) process.stdout.write(`${res.stdout}  ${script}: ${(res.ms / 1000).toFixed(1)}s\n`);
        // --json keeps stdout for the one document, so what a failing suite printed goes to stderr with its error.
        if (values.json && res.status !== 0) process.stderr.write(res.stdout);
        process.stderr.write(res.stderr);
        if (res.status !== 0) console.error(`ERROR: ${script} --self-test failed with exit ${res.status}`);
      }
    })
  );
  selfTests.push(...suites.filter((script) => results.has(script)).map((script) => ({ script, passed: results.get(script).status === 0, ms: Math.round(results.get(script).ms) })));
  if (selfTests.some((t) => !t.passed)) process.exit(1);

  if (selfTestsSkipped.length > 0) {
    console.log(`Skipped the --self-test of ${selfTestsSkipped.length} scripts: their suites are not part of the published package (run them from a repository checkout).`);
  }

  const binCliPath = resolve(SKILL_DIR, "../bin/dsaf.mjs");
  if (existsSync(binCliPath)) {
    const cliEnv = { ...process.env, DSAF_NO_UPDATE_CHECK: "1" };
    const pkgVer = JSON.parse(readFileSync(resolve(SKILL_DIR, "../package.json"), "utf8")).version;
    const vRes = spawnSync(process.execPath, [binCliPath, "version"], { encoding: "utf8", env: cliEnv });
    if (vRes.status !== 0 || !(vRes.stdout || "").includes(`v${pkgVer}`)) {
      console.error(`ERROR: bin/dsaf.mjs version failed (status=${vRes.status}, out=${vRes.stdout})`);
      process.exit(1);
    }
    const hRes = spawnSync(process.execPath, [binCliPath, "help"], { encoding: "utf8", env: cliEnv });
    if (hRes.status !== 0 || !(hRes.stdout || "").includes("Usage: dsaf")) {
      console.error(`ERROR: bin/dsaf.mjs help failed (status=${hRes.status})`);
      process.exit(1);
    }
    // Through the dsaf CLI, every command's --help names `dsaf <command>`, never an internal script path.
    for (const [cmd, info] of Object.entries(CLI_COMMANDS)) {
      if (!existsSync(resolve(SKILL_DIR, "..", info.script))) continue; // repository-only scripts are not in npm installs
      const cmdHelp = spawnSync(process.execPath, [binCliPath, cmd, "--help"], { encoding: "utf8", env: cliEnv, timeout: 60_000 });
      const helpOut = `${cmdHelp.stdout || ""}${cmdHelp.stderr || ""}`;
      if (cmdHelp.status !== 0 || /node (?:skill\/)?scripts\/[\w-]+\.mjs/.test(helpOut)) {
        console.error(`ERROR: dsaf ${cmd} --help must exit 0 and show 'dsaf ${cmd}' usage, not a script path (status=${cmdHelp.status})`);
        process.exit(1);
      }
    }
    const badRes = spawnSync(process.execPath, [binCliPath, "version", "--bogus"], { encoding: "utf8", env: cliEnv });
    if (badRes.status !== 2) {
      console.error(`ERROR: bin/dsaf.mjs version --bogus must exit 2 (got ${badRes.status})`);
      process.exit(1);
    }
  }

  console.log(`SKILL_INTEGRITY_ALL_PASSED (v${INTEGRITY_VERSION})`);
}

if (isDirectCliEntry(import.meta.url)) {
  main().catch((err) => {
    console.error(`ERROR: ${safeErr(err)}`);
    process.exit(1);
  });
}
