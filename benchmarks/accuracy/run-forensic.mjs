#!/usr/bin/env node
// Run the static checker on the hand-labelled forensic cases and write the
// "forensic" section of the scorecard.
//   node benchmarks/accuracy/run-forensic.mjs [--check] [--help]
import { readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { HERE, caseRegressions, dsafVersion, readScorecard, staticCheck, writeSection } from "./lib.mjs";

const args = process.argv.slice(2);
let check = false;
for (const a of args) {
  if (a === "--help" || a === "-h") {
    console.log("Usage: node benchmarks/accuracy/run-forensic.mjs [--check] [--help]");
    process.exit(0);
  } else if (a === "--check") {
    check = true;
  } else {
    console.error(`Unknown argument: ${a}`);
    process.exit(2);
  }
}

const { cases: labels } = JSON.parse(readFileSync(join(HERE, "forensic", "labels.json"), "utf8"));
labels.sort((a, b) => (a.path < b.path ? -1 : 1));
const results = staticCheck(labels.map((c) => ({ ext: extname(c.path), text: readFileSync(join(HERE, "forensic", c.path), "utf8") })));

const cases = labels.map((c, i) => {
  const { rules: reported, passed } = results[i];
  let result;
  if (c.expected === "clean") result = passed ? "clean-pass" : "clean-flagged";
  else if (c.layer !== "static") result = "needs-runtime";
  else result = c.rules.some((r) => reported.includes(r)) ? "detected" : "missed";
  return { path: c.path, source: c.source, expected: c.expected, rules: c.rules || [], result, reported };
});

const n = (r) => cases.filter((c) => c.result === r).length;
const totals = {
  staticCases: n("detected") + n("missed"),
  detected: n("detected"),
  missed: n("missed"),
  needsRuntime: n("needs-runtime"),
  clean: n("clean-pass") + n("clean-flagged"),
  cleanPassing: n("clean-pass"),
};
if (check) {
  const prev = readScorecard().forensic?.totals;
  if (!prev || !Number.isFinite(prev.detected) || !Number.isFinite(prev.cleanPassing)) {
    console.error("FAIL: benchmarks/accuracy/scorecard.json is missing numeric 'forensic.totals.detected' or 'cleanPassing'.");
    process.exit(1);
  }
  if (Object.hasOwn(prev, "staticCases") && !(Number.isFinite(prev.staticCases) && prev.staticCases > 0)) {
    console.error("FAIL: benchmarks/accuracy/scorecard.json has invalid 'forensic.totals.staticCases'.");
    process.exit(1);
  }
  if (Object.hasOwn(prev, "clean") && !(Number.isFinite(prev.clean) && prev.clean > 0)) {
    console.error("FAIL: benchmarks/accuracy/scorecard.json has invalid 'forensic.totals.clean'.");
    process.exit(1);
  }
  const prevStaticCases = Object.hasOwn(prev, "staticCases") ? prev.staticCases : totals.staticCases;
  const prevClean = Object.hasOwn(prev, "clean") ? prev.clean : totals.clean;
  const regressions = [];
  if (totals.detected < prev.detected || (totals.staticCases > 0 && prevStaticCases > 0 && totals.detected / totals.staticCases < prev.detected / prevStaticCases)) {
    regressions.push(`detected ${totals.detected}/${totals.staticCases} < committed ${prev.detected}/${prevStaticCases}`);
  }
  if (totals.cleanPassing < prev.cleanPassing || (totals.clean > 0 && prevClean > 0 && totals.cleanPassing / totals.clean < prev.cleanPassing / prevClean)) {
    regressions.push(`cleanPassing ${totals.cleanPassing}/${totals.clean} < committed ${prev.cleanPassing}/${prevClean}`);
  }
  regressions.push(
    ...caseRegressions(readScorecard().forensic.cases || [], cases, [
      ["no longer detected", (c) => c.result === "detected"],
      ["clean control no longer passes", (c) => c.result === "clean-pass"],
    ]),
  );
  if (regressions.length > 0) {
    console.error("Forensic static accuracy regressed vs scorecard.json:\n" + regressions.map((r) => `  - ${r}`).join("\n"));
    process.exit(1);
  }
  console.log(
    `OK: forensic static ${totals.detected}/${totals.staticCases} detected (committed ${prev.detected}), ` +
      `clean controls ${totals.cleanPassing}/${totals.clean} (committed ${prev.cleanPassing})`
  );
  process.exit(0);
}
writeSection("forensic", { dsafVersion: dsafVersion(), totals, cases });
console.log(
  `Forensic static: ${totals.detected}/${totals.staticCases} detected, ${totals.needsRuntime} need runtime; ` +
    `clean controls passing ${totals.cleanPassing}/${totals.clean}`,
);
console.log("Wrote benchmarks/accuracy/scorecard.json and SCORECARD.md");
