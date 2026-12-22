#!/usr/bin/env node
// Score dsaf's static checker against the official W3C ACT rules test cases.
//   node benchmarks/accuracy/run-act.mjs [--act-dir <wcag-act-rules checkout>] [--check]
// The first run fetches the test cases from GitHub; later runs use .cache/. DSAF_OFFLINE=1: never fetch.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ACT_ASSETS as ASSETS, ACT_COMMIT, ACT_REPO, HERE, dsafVersion, fetchCorpus, notIn, readScorecard, staticCheck, writeSection } from "./lib.mjs";

const args = process.argv.slice(2);
let check = false;
let actDirArg = null;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--help" || a === "-h") {
    console.log("Usage: node benchmarks/accuracy/run-act.mjs [--act-dir <wcag-act-rules checkout>] [--check] [--help]\n\nThe first run fetches the pinned W3C ACT test cases from GitHub (about 8 MB, needs git) into benchmarks/accuracy/.cache/; later runs use that copy.\nWith DSAF_OFFLINE=1 nothing is fetched, and the run stops with exit code 2 if there is no copy.");
    process.exit(0);
  } else if (a === "--check") {
    check = true;
  } else if (a === "--act-dir") {
    if (actDirArg !== null) {
      console.error("Duplicate --act-dir flag");
      process.exit(2);
    }
    const next = args[++i];
    if (!next || next.startsWith("-")) {
      console.error("--act-dir needs a directory path");
      process.exit(2);
    }
    actDirArg = next;
  } else {
    console.error(`Unknown argument: ${a}`);
    process.exit(2);
  }
}

let actDir;
try {
  actDir = actDirArg || fetchCorpus();
} catch (err) {
  console.error(err.message);
  process.exit(2);
}
const map = JSON.parse(readFileSync(join(HERE, "act-map.json"), "utf8")).rules;
// SVG/XML cases are left out: the static checker only reads HTML documents.
const cases = JSON.parse(readFileSync(join(actDir, ASSETS, "testcases.json"), "utf8"))
  .testcases.filter((t) => t.relativePath.endsWith(".html"))
  .sort((a, b) => (a.relativePath < b.relativePath ? -1 : 1));

const results = staticCheck(cases.map((t) => ({ text: readFileSync(join(actDir, ASSETS, t.relativePath), "utf8") })));

const byRule = new Map();
cases.forEach((t, i) => {
  if (!byRule.has(t.ruleId)) byRule.set(t.ruleId, { name: t.ruleName, cases: [] });
  byRule.get(t.ruleId).cases.push({ ...t, ...results[i] });
});

const rules = Object.keys(map)
  .sort()
  .map((act) => {
    const r = byRule.get(act);
    if (!r) throw new Error(`act-map.json names ACT rule ${act}, which has no HTML test case`);
    const hit = (c) => c.rules.some((id) => map[act].dsaf.includes(id));
    // Detected by a mapped rule at Floor, the only tier that blocks the default gate. `hit` counts any tier.
    const gateHit = (c) => c.gating.some((id) => map[act].dsaf.includes(id));
    const failed = r.cases.filter((c) => c.expected === "failed");
    const clean = r.cases.filter((c) => c.expected !== "failed");
    const detected = failed.filter(hit);
    const fp = clean.filter(hit);
    const verdict = fp.length ? "inconsistent" : detected.length === 0 ? "none" : detected.length === failed.length ? "consistent" : "partial";
    // Does a mapped rule block the default gate (Floor at the default profile) anywhere in this ACT rule's cases?
    const gates = r.cases.some((c) => c.gating.some((id) => map[act].dsaf.includes(id)));
    return {
      act,
      gates,
      name: r.name,
      dsafRules: map[act].dsaf,
      basis: map[act].basis,
      verdict,
      failedDetected: detected.length,
      failedDetectedGating: failed.filter(gateHit).length,
      failedTotal: failed.length,
      falsePositives: fp.length,
      cleanTotal: clean.length,
      missedCases: failed.filter((c) => !hit(c)).map((c) => c.testcaseTitle).sort(),
      gateMissedCases: failed.filter((c) => !gateHit(c)).map((c) => c.testcaseTitle).sort(),
      falsePositiveCases: fp.map((c) => c.testcaseTitle).sort(),
    };
  });

const tally = (rs) => {
  const t = { mapped: rs.length, consistent: 0, partial: 0, inconsistent: 0, inconsistentGating: 0, none: 0, failedDetected: 0, failedDetectedGating: 0, failedTotal: 0, falsePositives: 0, cleanTotal: 0 };
  for (const r of rs) {
    t[r.verdict]++;
    if (r.verdict === "inconsistent" && r.gates) t.inconsistentGating++;
    for (const k of ["failedDetected", "failedDetectedGating", "failedTotal", "falsePositives", "cleanTotal"]) t[k] += r[k];
  }
  return t;
};

const all = cases.map((t, i) => ({ expected: t.expected, id: `${t.ruleId} ${t.testcaseTitle}`, ...results[i] }));
const cleanPages = all.filter((c) => c.expected !== "failed");
const blockers = new Map();
// Only the Floor rules on a clean page that does not pass: a Reflex or Finish rule reported there blocks nothing.
for (const c of cleanPages.filter((c) => !c.passed)) for (const id of c.gating) blockers.set(id, (blockers.get(id) || 0) + 1);
const count = (e) => all.filter((c) => c.expected === e).length;
const cleanPagesPassing = cleanPages.filter((c) => c.passed).length;

const act = {
  dsafVersion: dsafVersion(),
  corpus: { repo: ACT_REPO, commit: ACT_COMMIT, htmlCases: all.length, rules: byRule.size, failed: count("failed"), passed: count("passed"), inapplicable: count("inapplicable") },
  gate: {
    cleanPages: cleanPages.length,
    cleanPagesPassing,
    cleanPassShare: cleanPages.length > 0 ? +(cleanPagesPassing / cleanPages.length).toFixed(4) : 0,
    allPagesPassing: all.filter((c) => c.passed).length,
    topBlockers: [...blockers].map(([rule, pages]) => ({ rule, pages })).sort((a, b) => b.pages - a.pages || (a.rule < b.rule ? -1 : 1)).slice(0, 5),
    blockedCleanPages: cleanPages.filter((c) => !c.passed).map((c) => c.id).sort(),
  },
  totals: tally(rules),
  byBasis: { name: tally(rules.filter((r) => r.basis === "name")), meaning: tally(rules.filter((r) => r.basis === "meaning")) },
  rules,
};

const line = (a) =>
  `consistent ${a.totals.consistent}, partial ${a.totals.partial}, inconsistent ${a.totals.inconsistent} (${a.totals.inconsistentGating} in gating rules), none ${a.totals.none}; ` +
  `clean pages passing ${a.gate.cleanPagesPassing}/${a.gate.cleanPages} (${(a.gate.cleanPassShare * 100).toFixed(1)}%)`;

if (!check) {
  writeSection("act", act);
  console.log(`ACT static: ${line(act)}`);
  console.log("Wrote benchmarks/accuracy/scorecard.json and SCORECARD.md");
} else {
  const old = readScorecard().act;
  if (
    !old ||
    !Array.isArray(old.rules) ||
    !Number.isFinite(old.totals?.consistent) ||
    !Number.isFinite(old.totals?.partial) ||
    !Number.isFinite(old.totals?.inconsistent) ||
    !Number.isFinite(old.totals?.inconsistentGating) ||
    !Number.isFinite(old.totals?.none) ||
    !Number.isFinite(old.totals?.failedDetected) ||
    !Number.isFinite(old.totals?.failedTotal) ||
    old.totals.failedTotal <= 0 ||
    !Number.isFinite(old.gate?.cleanPagesPassing) ||
    !Number.isFinite(old.gate?.cleanPages) ||
    old.gate.cleanPages <= 0 ||
    !Number.isFinite(old.gate?.cleanPassShare)
  ) {
    console.error("--check: scorecard.json has missing or invalid 'act' section fields. Run without --check first.");
    process.exit(1);
  }
  console.log(`committed: ${line(old)}`);
  console.log(`now:       ${line(act)}`);
  if (cleanPages.length <= 0) {
    console.error("--check: ACT corpus produced 0 non-failing clean pages; cannot evaluate clean-page pass share.");
    process.exit(1);
  }
  const worse = [];
  if (act.totals.inconsistentGating > old.totals.inconsistentGating) worse.push(`inconsistent gating rules ${old.totals.inconsistentGating} -> ${act.totals.inconsistentGating}`);
  if (act.totals.inconsistent > old.totals.inconsistent) worse.push(`inconsistent rules ${old.totals.inconsistent} -> ${act.totals.inconsistent}`);
  if (act.totals.failedDetected < old.totals.failedDetected) worse.push(`detected failed cases ${old.totals.failedDetected} -> ${act.totals.failedDetected}`);
  if (
    Number.isFinite(old.totals.failedTotal) &&
    old.totals.failedTotal > 0 &&
    Number.isFinite(act.totals.failedTotal) &&
    act.totals.failedTotal > 0 &&
    act.totals.failedDetected / act.totals.failedTotal < old.totals.failedDetected / old.totals.failedTotal
  ) {
    worse.push(
      `failed detection rate ${old.totals.failedDetected}/${old.totals.failedTotal} -> ${act.totals.failedDetected}/${act.totals.failedTotal}`
    );
  }
  if (act.gate.cleanPassShare < old.gate.cleanPassShare) worse.push(`clean-page pass share ${old.gate.cleanPassShare} -> ${act.gate.cleanPassShare}`);
  // Per case, so a detection lost on one page cannot hide behind one gained on another (totals unchanged).
  const unscored = notIn(old.rules.map((r) => r.act), rules.map((r) => r.act));
  if (unscored.length) worse.push(`ACT rules no longer scored: ${unscored.join(", ")}`);
  for (const r of rules) {
    const o = old.rules.find((x) => x.act === r.act);
    if (!o || !Array.isArray(o.missedCases) || !Array.isArray(o.falsePositiveCases)) continue;
    const lost = notIn(r.missedCases, o.missedCases);
    if (lost.length) worse.push(`${r.act} ${r.dsafRules.join(",")}: no longer detected: ${lost.join(", ")}`);
    const lostGate = Array.isArray(o.gateMissedCases) ? notIn(notIn(r.gateMissedCases, o.gateMissedCases), lost) : [];
    if (lostGate.length) worse.push(`${r.act} ${r.dsafRules.join(",")}: no longer detected at Floor: ${lostGate.join(", ")}`);
    const newFp = notIn(r.falsePositiveCases, o.falsePositiveCases);
    if (newFp.length) worse.push(`${r.act} ${r.dsafRules.join(",")}: new false positive: ${newFp.join(", ")}`);
  }
  if (Array.isArray(old.gate.blockedCleanPages)) {
    const newBlocked = notIn(act.gate.blockedCleanPages, old.gate.blockedCleanPages);
    if (newBlocked.length) worse.push(`clean pages newly blocked by the gate: ${newBlocked.slice(0, 20).join(", ")}${newBlocked.length > 20 ? ` and ${newBlocked.length - 20} more` : ""}`);
  }
  if (worse.length) {
    console.error(`ACCURACY REGRESSION:\n${worse.map((w) => `  - ${w}`).join("\n")}`);
    process.exit(1);
  }
  if (JSON.stringify(act) !== JSON.stringify(old)) console.log("Result differs from the committed scorecard and is not worse. Refresh it: node benchmarks/accuracy/run-act.mjs");
  else console.log("Matches the committed scorecard.");
}
