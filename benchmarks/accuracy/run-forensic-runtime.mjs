#!/usr/bin/env node
// Run the runtime (browser) verifier on the hand-labelled forensic cases and write the
// "forensicRuntime" section of the scorecard. Needs Playwright (and axe-core for the
// axe/* expectations) resolvable from the repo or NODE_PATH.
//   node benchmarks/accuracy/run-forensic-runtime.mjs [--browser chromium|webkit|firefox] [--check]
// --browser picks the engine (default chromium); every engine but chromium has its own scorecard section
// ("forensicRuntimeWebkit", ...), because a probe that needs Chromium's DevTools protocol is expected to miss there.
// --check writes nothing and exits 1 if a defect detected with the expected rule, or a passing clean control, in the
// committed scorecard is not one now.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HERE, REPO, caseRegressions, dsafVersion, readScorecard, writeSection } from "./lib.mjs";

const argv = process.argv.slice(2);
let check = false;
let browser = "chromium";
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--check") {
    check = true;
  } else if (a === "--browser") {
    browser = argv[++i];
    if (!["chromium", "webkit", "firefox"].includes(browser)) {
      console.error("--browser needs chromium, webkit or firefox");
      process.exit(2);
    }
  } else if (a === "-h" || a === "--help") {
    console.log("Usage: node benchmarks/accuracy/run-forensic-runtime.mjs [--browser chromium|webkit|firefox] [--check] [--help]");
    process.exit(0);
  } else {
    console.error(`Unknown argument: ${a}`);
    process.exit(2);
  }
}

const probe = spawnSync(
  process.execPath,
  ["-e", "try { require.resolve('playwright'); } catch { require.resolve('@playwright/test'); } require.resolve('axe-core/axe.min.js');"],
  { cwd: REPO, encoding: "utf8" }
);
if (probe.status !== 0) {
  console.error(
    "run-forensic-runtime: Playwright or axe-core is not installed (require.resolve failed from the repo root).\n" +
      `Install them (npm i -D playwright axe-core && npx playwright install ${browser}) or point NODE_PATH at a node_modules that has both.`,
  );
  process.exit(2);
}

const { cases: labels } = JSON.parse(readFileSync(join(HERE, "forensic", "labels.json"), "utf8"));
labels.sort((a, b) => (a.path < b.path ? -1 : 1));

// Cases that need more than the page: `runtimeArgs` (extra CLI arguments, "@/" = forensic/) and `runtimeBaseline`
// (a page screenshotted here, on this machine and browser, then passed as --screenshot-diff).
const inForensic = (p) => join(HERE, "forensic", p);
const shots = mkdtempSync(join(tmpdir(), "dsaf-forensic-runtime-"));
process.on("exit", () => rmSync(shots, { recursive: true, force: true }));
const baselines = new Map();
for (const b of new Set(labels.map((c) => c.runtimeBaseline).filter(Boolean))) {
  const png = join(shots, `${baselines.size}.png`);
  const res = spawnSync(
    process.execPath,
    [join(REPO, "bin", "dsaf.mjs"), "runtime", inForensic(b), "--browser", browser, "--screenshot", png, "--fail-on", "none"],
    { encoding: "utf8", env: { ...process.env, DSAF_PROFILE: "", DSAF_NO_UPDATE_CHECK: "1" } }
  );
  if (res.status !== 0 || !existsSync(png)) {
    console.error(`run-forensic-runtime: failed to capture baseline screenshot for ${b} (status=${res.status})`);
    if (res.stderr) console.error(res.stderr.trim());
    process.exit(2);
  }
  baselines.set(b, png);
}
const extraArgs = new Map(labels.map((c) => [c.path, [...(c.runtimeArgs || []).map((a) => (a.startsWith("@/") ? inForensic(a.slice(2)) : a)), ...(c.runtimeBaseline ? ["--screenshot-diff", baselines.get(c.runtimeBaseline)] : [])]]));

const activeChildren = new Set();

/** One `dsaf runtime <file> --json --profile <profile>` run, reduced to what the scorecard needs. */
function runtime(path, profile) {
  return new Promise((resolve, reject) => {
    const p = spawn(
      process.execPath,
      [join(REPO, "bin", "dsaf.mjs"), "runtime", inForensic(path), "--browser", browser, "--json", "--profile", profile, ...extraArgs.get(path)],
      { env: { ...process.env, DSAF_NO_UPDATE_CHECK: "1" } }
    );
    activeChildren.add(p);
    let out = "";
    let err = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        p.kill("SIGTERM");
        const k = setTimeout(() => { try { p.kill("SIGKILL"); } catch {} }, 3000);
        if (typeof k.unref === "function") k.unref();
      } catch {}
    }, 120_000);
    if (typeof timer.unref === "function") timer.unref();
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", (spawnErr) => {
      clearTimeout(timer);
      activeChildren.delete(p);
      reject(new Error(`dsaf runtime ${path} (${profile}) failed to spawn: ${spawnErr.message}`));
    });
    p.on("close", (status) => {
      clearTimeout(timer);
      activeChildren.delete(p);
      if (timedOut) {
        return reject(new Error(`dsaf runtime ${path} (${profile}) timed out after 120000ms`));
      }
      if (status !== 0 && status !== 1) {
        return reject(new Error(`dsaf runtime ${path} (${profile}) exited ${status} (expected 0 or 1): ${(err || out).slice(0, 2000)}`));
      }
      let j;
      try {
        j = JSON.parse(out);
      } catch {
        return reject(new Error(`dsaf runtime ${path} (${profile}) exited ${status} without JSON: ${err.slice(0, 2000)}`));
      }
      if (!j || j.schema !== "dsaf-runtime/2") {
        return reject(new Error(`dsaf runtime ${path} (${profile}) returned unexpected schema '${j?.schema || "none"}': ${(j?.error?.message || err || out).slice(0, 2000)}`));
      }
      if (j.axeLoaded !== true) {
        return reject(new Error(`dsaf runtime ${path} (${profile}) ran without axe-core loaded (axeLoaded=${j.axeLoaded})`));
      }
      const ids = (list) => [...new Set((list || []).map((f) => f.ruleId))].sort();
      resolve({
        passed: j.allPassed === true,
        reported: ids(j.findings),
        blocking: ids((j.findings || []).filter((f) => f.tier === "floor")),
        needsReview: ids(j.needsReview),
      });
    });
  });
}

// ponytail: fixed pool of 4 browser runs; raise if the corpus grows past a few hundred pages.
const jobs = labels.flatMap((c) => (c.expected === "clean" ? [[c.path, "strict"], [c.path, "wcag22-aa"]] : [[c.path, "strict"]]));
const done = new Map();
let next = 0;
let aborted = false;
try {
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (!aborted && next < jobs.length) {
        const [path, profile] = jobs[next++];
        const res = await runtime(path, profile);
        if (aborted) return;
        done.set(`${path}|${profile}`, res);
      }
    }),
  );
} catch (err) {
  aborted = true;
  for (const ch of activeChildren) {
    try { ch.kill("SIGTERM"); } catch {}
  }
  if (activeChildren.size > 0) {
    await new Promise((resolveWait) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolveWait();
      };
      const killTimer = setTimeout(() => {
        for (const ch of activeChildren) {
          try { ch.kill("SIGKILL"); } catch {}
        }
        done();
      }, 2000);
      const checkDone = () => {
        if (activeChildren.size === 0 || [...activeChildren].every((c) => c.exitCode !== null || c.signalCode !== null)) {
          done();
        }
      };
      for (const ch of activeChildren) {
        ch.once("close", checkDone);
        ch.once("error", checkDone);
      }
      checkDone();
    });
  }
  throw err;
}

const cases = labels.map((c) => {
  const s = done.get(`${c.path}|strict`);
  if (c.expected === "clean") {
    const d = done.get(`${c.path}|wcag22-aa`);
    return { path: c.path, source: c.source, expected: "clean", strict: s.passed ? "pass" : "blocked", strictBlockers: s.blocking, default: d.passed ? "pass" : "blocked", defaultBlockers: d.blocking };
  }
  const expected = c.runtimeRules || c.rules;
  let result = "missed";
  if (expected.some((r) => s.reported.includes(r))) result = "detected";
  else if (!s.passed) result = "other-rule";
  return { path: c.path, source: c.source, expected: "fail", layer: c.layer, rules: expected, result, reported: s.reported, needsReview: s.needsReview };
});

const defects = cases.filter((c) => c.expected === "fail");
const clean = cases.filter((c) => c.expected === "clean");
const n = (r) => defects.filter((c) => c.result === r).length;
const totals = {
  defectCases: defects.length,
  detected: n("detected"),
  otherRule: n("other-rule"),
  missed: n("missed"),
  clean: clean.length,
  cleanPassingStrict: clean.filter((c) => c.strict === "pass").length,
  cleanPassingDefault: clean.filter((c) => c.default === "pass").length,
};
const line = (t) =>
  `${t.detected}/${t.defectCases} detected with the expected rule, ${t.otherRule} by another rule, ${t.missed} missed; ` +
  `clean controls passing ${t.cleanPassingStrict}/${t.clean} (strict), ${t.cleanPassingDefault}/${t.clean} (default)`;

const section = browser === "chromium" ? "forensicRuntime" : `forensicRuntime${browser[0].toUpperCase()}${browser.slice(1)}`;
if (!check) {
  writeSection(section, { dsafVersion: dsafVersion(), browser, totals, cases });
  console.log(`Forensic runtime (${browser}): ${line(totals)}`);
  console.log("Wrote benchmarks/accuracy/scorecard.json and SCORECARD.md");
} else {
  const old = readScorecard()[section];
  if (
    !old ||
    !Number.isFinite(old.totals?.detected) ||
    !Number.isFinite(old.totals?.cleanPassingStrict) ||
    !Number.isFinite(old.totals?.cleanPassingDefault) ||
    !Number.isFinite(old.totals?.defectCases) ||
    old.totals.defectCases <= 0 ||
    !Number.isFinite(old.totals?.otherRule) ||
    !Number.isFinite(old.totals?.missed) ||
    !Number.isFinite(old.totals?.clean) ||
    old.totals.clean <= 0 ||
    !Array.isArray(old.cases)
  ) {
    console.error(`--check: scorecard.json is missing valid numeric '${section}.totals' fields or 'cases' array. Run without --check first.`);
    process.exit(1);
  }
  console.log(`committed: ${line(old.totals)}`);
  console.log(`now:       ${line(totals)}`);
  const worse = ["detected", "cleanPassingStrict", "cleanPassingDefault"]
    .filter((k) => totals[k] < old.totals[k])
    .map((k) => `${k} ${old.totals[k]} -> ${totals[k]}`);
  if (totals.defectCases > 0 && old.totals.defectCases > 0 && totals.detected / totals.defectCases < old.totals.detected / old.totals.defectCases) {
    worse.push(`detected rate ${old.totals.detected}/${old.totals.defectCases} -> ${totals.detected}/${totals.defectCases}`);
  }
  if (totals.clean > 0 && old.totals.clean > 0 && totals.cleanPassingStrict / totals.clean < old.totals.cleanPassingStrict / old.totals.clean) {
    worse.push(`cleanPassingStrict rate ${old.totals.cleanPassingStrict}/${old.totals.clean} -> ${totals.cleanPassingStrict}/${totals.clean}`);
  }
  if (totals.clean > 0 && old.totals.clean > 0 && totals.cleanPassingDefault / totals.clean < old.totals.cleanPassingDefault / old.totals.clean) {
    worse.push(`cleanPassingDefault rate ${old.totals.cleanPassingDefault}/${old.totals.clean} -> ${totals.cleanPassingDefault}/${totals.clean}`);
  }
  worse.push(
    ...caseRegressions(old.cases, cases, [
      ["no longer detected with the expected rule", (c) => c.expected === "fail" && c.result === "detected"],
      ["clean control no longer passes at strict", (c) => c.expected === "clean" && c.strict === "pass"],
      ["clean control no longer passes at the default profile", (c) => c.expected === "clean" && c.default === "pass"],
    ]),
  );
  if (worse.length) {
    console.error(`ACCURACY REGRESSION (${browser}):\n${worse.map((w) => `  - ${w}`).join("\n")}`);
    for (const c of cases) {
      const o = old.cases.find((x) => x.path === c.path);
      if (c.expected === "fail" && c.result !== "detected" && o?.result === "detected") console.error(`  ${c.path}: expected ${c.rules.join(",")}, reported ${c.reported.join(",") || "nothing"}`);
      if (c.expected === "clean" && ((c.strict !== "pass" && o?.strict === "pass") || (c.default !== "pass" && o?.default === "pass"))) console.error(`  ${c.path}: clean control blocked by ${[...new Set([...c.strictBlockers, ...c.defaultBlockers])].join(",")}`);
    }
    process.exit(1);
  }
  const same = JSON.stringify(totals) === JSON.stringify(old.totals);
  console.log(same ? "Matches the committed scorecard." : `Result differs from the committed scorecard and is not worse. Refresh it: node benchmarks/accuracy/run-forensic-runtime.mjs${browser === "chromium" ? "" : ` --browser ${browser}`}`);
}
