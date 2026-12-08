#!/usr/bin/env node
// Run the static checker on the hand-labelled forensic cases and write the
// "forensic" section of the scorecard.
//   node benchmarks/accuracy/run-forensic.mjs
import { readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { HERE, dsafVersion, staticCheck, writeSection } from "./lib.mjs";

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
writeSection("forensic", { dsafVersion: dsafVersion(), totals, cases });
console.log(
  `Forensic static: ${totals.detected}/${totals.staticCases} detected, ${totals.needsRuntime} need runtime; ` +
    `clean controls passing ${totals.cleanPassing}/${totals.clean}`,
);
console.log("Wrote benchmarks/accuracy/scorecard.json and SCORECARD.md");
