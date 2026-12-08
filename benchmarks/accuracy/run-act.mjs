#!/usr/bin/env node
// Score dsaf's static checker against the official W3C ACT rules test cases.
//   node benchmarks/accuracy/run-act.mjs [--act-dir <wcag-act-rules checkout>] [--check]
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HERE, dsafVersion, readScorecard, staticCheck, writeSection } from "./lib.mjs";

const ACT_REPO = "w3c/wcag-act-rules";
const ACT_COMMIT = "aa98c8d1c58fccf910f82b58de4b0f64b793ea4d";
const ASSETS = "content-assets/wcag-act-rules";

const args = process.argv.slice(2);
const check = args.includes("--check");
const actDirArg = args.includes("--act-dir") ? args[args.indexOf("--act-dir") + 1] : null;
if (args.includes("--act-dir") && !actDirArg) {
  console.error("--act-dir needs a path");
  process.exit(2);
}

/** Shallow, blob-less fetch of the pinned commit; only the test cases are checked out (~8 MB). */
function fetchCorpus() {
  const dir = join(HERE, ".cache", "wcag-act-rules");
  const git = (...a) => execFileSync("git", ["-C", dir, ...a], { stdio: ["ignore", "ignore", "inherit"] });
  if (!existsSync(join(dir, ASSETS, "testcases.json"))) {
    console.error(`Fetching ${ACT_REPO}@${ACT_COMMIT.slice(0, 7)} into benchmarks/accuracy/.cache/ ...`);
    mkdirSync(dir, { recursive: true });
    git("init", "-q");
    git("fetch", "-q", "--depth", "1", "--filter=blob:none", `https://github.com/${ACT_REPO}.git`, ACT_COMMIT);
    git("sparse-checkout", "set", "--no-cone", `/${ASSETS}/testcases.json`, `/${ASSETS}/testcases/`);
    git("checkout", "-q", "FETCH_HEAD");
  }
  return dir;
}

const actDir = actDirArg || fetchCorpus();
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
      failedTotal: failed.length,
      falsePositives: fp.length,
      cleanTotal: clean.length,
      missedCases: failed.filter((c) => !hit(c)).map((c) => c.testcaseTitle).sort(),
      falsePositiveCases: fp.map((c) => c.testcaseTitle).sort(),
    };
  });

const tally = (rs) => {
  const t = { mapped: rs.length, consistent: 0, partial: 0, inconsistent: 0, inconsistentGating: 0, none: 0, failedDetected: 0, failedTotal: 0, falsePositives: 0, cleanTotal: 0 };
  for (const r of rs) {
    t[r.verdict]++;
    if (r.verdict === "inconsistent" && r.gates) t.inconsistentGating++;
    for (const k of ["failedDetected", "failedTotal", "falsePositives", "cleanTotal"]) t[k] += r[k];
  }
  return t;
};

const all = cases.map((t, i) => ({ expected: t.expected, ...results[i] }));
const cleanPages = all.filter((c) => c.expected !== "failed");
const blockers = new Map();
// Counts every rule reported on a clean page that does not pass (Finish-tier rules included).
for (const c of cleanPages.filter((c) => !c.passed)) for (const id of c.rules) blockers.set(id, (blockers.get(id) || 0) + 1);
const count = (e) => all.filter((c) => c.expected === e).length;
const cleanPagesPassing = cleanPages.filter((c) => c.passed).length;

const act = {
  dsafVersion: dsafVersion(),
  corpus: { repo: ACT_REPO, commit: ACT_COMMIT, htmlCases: all.length, rules: byRule.size, failed: count("failed"), passed: count("passed"), inapplicable: count("inapplicable") },
  gate: {
    cleanPages: cleanPages.length,
    cleanPagesPassing,
    cleanPassShare: +(cleanPagesPassing / cleanPages.length).toFixed(4),
    allPagesPassing: all.filter((c) => c.passed).length,
    topBlockers: [...blockers].map(([rule, pages]) => ({ rule, pages })).sort((a, b) => b.pages - a.pages || (a.rule < b.rule ? -1 : 1)).slice(0, 5),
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
  if (!old) {
    console.error("--check: scorecard.json has no committed ACT section. Run without --check first.");
    process.exit(1);
  }
  console.log(`committed: ${line(old)}`);
  console.log(`now:       ${line(act)}`);
  const worse = [];
  if (act.totals.inconsistentGating > (old.totals.inconsistentGating ?? 0)) worse.push(`inconsistent gating rules ${old.totals.inconsistentGating ?? 0} -> ${act.totals.inconsistentGating}`);
  if (act.totals.inconsistent > old.totals.inconsistent) worse.push(`inconsistent rules ${old.totals.inconsistent} -> ${act.totals.inconsistent}`);
  if (act.gate.cleanPassShare < old.gate.cleanPassShare) worse.push(`clean-page pass share ${old.gate.cleanPassShare} -> ${act.gate.cleanPassShare}`);
  if (worse.length) {
    console.error(`ACCURACY REGRESSION: ${worse.join("; ")}`);
    for (const r of rules) {
      const o = old.rules.find((x) => x.act === r.act);
      if (r.verdict === "inconsistent" && o?.verdict !== "inconsistent") console.error(`  ${r.act} ${r.dsafRules.join(",")}: false positives on ${r.falsePositiveCases.join(", ")}`);
    }
    process.exit(1);
  }
  if (JSON.stringify(act) !== JSON.stringify(old)) console.log("Result differs from the committed scorecard and is not worse. Refresh it: node benchmarks/accuracy/run-act.mjs");
  else console.log("Matches the committed scorecard.");
}
