#!/usr/bin/env node
// Run the runtime (browser) verifier on the hand-labelled forensic cases and write the
// "forensicRuntime" section of the scorecard. Needs Playwright (and axe-core for the
// axe/* expectations) resolvable from the repo or NODE_PATH.
//   node benchmarks/accuracy/run-forensic-runtime.mjs [--check]
// --check writes nothing and exits 1 if fewer defects are detected with the expected rule, or fewer clean controls
// pass, than in the committed scorecard.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HERE, REPO, dsafVersion, readScorecard, writeSection } from "./lib.mjs";

const check = process.argv.includes("--check");

const probe = spawnSync(process.execPath, ["-e", "require.resolve('playwright')"], { cwd: REPO, encoding: "utf8" });
if (probe.status !== 0) {
  console.error(
    "run-forensic-runtime: Playwright is not installed (require.resolve('playwright') failed from the repo root).\n" +
      "Install it (npm i -D playwright axe-core && npx playwright install chromium) or point NODE_PATH at a node_modules that has it.",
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
  spawnSync(process.execPath, [join(REPO, "bin", "dsaf.mjs"), "runtime", inForensic(b), "--screenshot", png], { encoding: "utf8" });
  baselines.set(b, png);
}
const extraArgs = new Map(labels.map((c) => [c.path, [...(c.runtimeArgs || []).map((a) => (a.startsWith("@/") ? inForensic(a.slice(2)) : a)), ...(c.runtimeBaseline ? ["--screenshot-diff", baselines.get(c.runtimeBaseline)] : [])]]));

/** One `dsaf runtime <file> --json --profile <profile>` run, reduced to what the scorecard needs. */
function runtime(path, profile) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [join(REPO, "bin", "dsaf.mjs"), "runtime", inForensic(path), "--json", "--profile", profile, ...extraArgs.get(path)]);
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (status) => {
      let j;
      try {
        j = JSON.parse(out);
      } catch {
        return reject(new Error(`dsaf runtime ${path} (${profile}) exited ${status} without JSON: ${err.slice(0, 2000)}`));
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
await Promise.all(
  Array.from({ length: 4 }, async () => {
    while (next < jobs.length) {
      const [path, profile] = jobs[next++];
      done.set(`${path}|${profile}`, await runtime(path, profile));
    }
  }),
);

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

if (!check) {
  writeSection("forensicRuntime", { dsafVersion: dsafVersion(), totals, cases });
  console.log(`Forensic runtime: ${line(totals)}`);
  console.log("Wrote benchmarks/accuracy/scorecard.json and SCORECARD.md");
} else {
  const old = readScorecard().forensicRuntime;
  if (!old) {
    console.error("--check: scorecard.json has no committed forensicRuntime section. Run without --check first.");
    process.exit(1);
  }
  console.log(`committed: ${line(old.totals)}`);
  console.log(`now:       ${line(totals)}`);
  const worse = ["detected", "cleanPassingStrict", "cleanPassingDefault"].filter((k) => totals[k] < old.totals[k]).map((k) => `${k} ${old.totals[k]} -> ${totals[k]}`);
  if (worse.length) {
    console.error(`ACCURACY REGRESSION: ${worse.join("; ")}`);
    for (const c of cases) {
      const o = old.cases.find((x) => x.path === c.path);
      if (c.expected === "fail" && c.result !== "detected" && o?.result === "detected") console.error(`  ${c.path}: expected ${c.rules.join(",")}, reported ${c.reported.join(",") || "nothing"}`);
      if (c.expected === "clean" && ((c.strict !== "pass" && o?.strict === "pass") || (c.default !== "pass" && o?.default === "pass"))) console.error(`  ${c.path}: clean control blocked by ${[...new Set([...c.strictBlockers, ...c.defaultBlockers])].join(",")}`);
    }
    process.exit(1);
  }
  const same = JSON.stringify(totals) === JSON.stringify(old.totals);
  console.log(same ? "Matches the committed scorecard." : "Result differs from the committed scorecard and is not worse. Refresh it: node benchmarks/accuracy/run-forensic-runtime.mjs");
}
