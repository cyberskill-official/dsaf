#!/usr/bin/env node
// Score the working-tree DSAF CLI on the labelled design-system drift corpus and write scorecard.json + SCORECARD.md.
//   node benchmarks/design-system/run.mjs [--check] [--write] [--json] [--baseline <scorecard.json>] [--help]
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CORPUS, HERE, REPO, loadLabels, score, scoreAdoption, stableJson, tempCorpus } from "./lib.mjs";

const USAGE = `Usage: node benchmarks/design-system/run.mjs [--check] [--write] [--json] [--baseline <scorecard.json>] [--help]

Runs bin/dsaf.mjs from this working tree on every task of the labelled corpus in corpus/ and scores it.

  (no flag)    Print the per-task summary. Writes nothing.
  --write      Write scorecard.json and SCORECARD.md next to this script.
  --check      Ratchet: exit 1 if any task detects fewer defects, misses a case the committed scorecard detects,
               flags a clean control the committed scorecard does not flag, or T5 count accuracy drops.
  --json       Print the scorecard JSON to stdout instead of the summary.
  --baseline   Compare against this scorecard file instead of the committed scorecard.json (for --check).
  --help, -h   Show this help.`;

const args = process.argv.slice(2);
const opts = { check: false, write: false, json: false, baseline: null };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--help" || a === "-h") {
    console.log(USAGE);
    process.exit(0);
  } else if (a === "--check") opts.check = true;
  else if (a === "--write") opts.write = true;
  else if (a === "--json") opts.json = true;
  else if (a === "--baseline") {
    const next = args[++i];
    if (!next || next.startsWith("-")) {
      console.error("--baseline needs a scorecard.json path");
      process.exit(2);
    }
    opts.baseline = next;
  } else {
    console.error(`Unknown argument: ${a}`);
    process.exit(2);
  }
}
if (opts.check && opts.write) {
  console.error("--check and --write cannot be combined: check first, then write");
  process.exit(2);
}

const SCORECARD_JSON = join(HERE, "scorecard.json");
const SCORECARD_MD = join(HERE, "SCORECARD.md");
const CLI = join(REPO, "bin", "dsaf.mjs");
const TIER_SEVERITY = { floor: "error", reflex: "warning" };

function dsaf(cwd, cliArgs) {
  const r = spawnSync(process.execPath, [CLI, ...cliArgs], { cwd, encoding: "utf8", env: { ...process.env, DSAF_PROFILE: "" }, maxBuffer: 1 << 28 });
  if (r.status !== 0 && r.status !== 1) {
    throw new Error(`dsaf ${cliArgs[0]} in ${cwd.split(/[\\/]/).slice(-2).join("/")} exited ${r.status ?? "null"}: ${(r.stderr || r.error?.message || "").slice(0, 2000)}`);
  }
  return r.stdout;
}

/** `dsaf check .` inside one directory of the temp copy; returns normalized findings plus files the checker did not read. */
function check(root, rel) {
  const cwd = join(root, rel);
  const ndjson = join(root, `.findings-${rel.replace(/[\\/]/g, "_")}.ndjson`);
  const report = JSON.parse(dsaf(cwd, ["check", ".", "--json", "--out", join(root, ".out", rel), "--findings-ndjson", ndjson]));
  const findings = readFileSync(ndjson, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .map((f) => ({ file: `${rel}/${f.file}`, line: Number(f.line) || 0, rule: f.ruleId, severity: TIER_SEVERITY[f.tier] || "note" }));
  const files = report.files || {};
  const unread = [...(files.skipped || []), ...(files.failed || [])].map((x) => `${rel}/${typeof x === "string" ? x : x.file || x.path}`);
  return { findings, unread };
}

function measure() {
  const labels = loadLabels();
  const { dir, cleanup } = tempCorpus();
  try {
    const findings = [];
    const unread = [];
    const add = (r) => {
      findings.push(...r.findings);
      unread.push(...r.unread);
    };
    for (const rel of ["t1-css", "t1-css-ext", "t2-tailwind", "t3-a11y", "t3-a11y-ext"]) add(check(dir, rel));
    // T4: one project per token file, so a finding in one fixture cannot be attributed to another.
    for (const id of readdirSync(join(CORPUS, "t4-dtcg")).sort()) add(check(dir, `t4-dtcg/${id}`));
    // T7: `dsaf design-md` per DESIGN.md.
    for (const id of readdirSync(join(CORPUS, "t7-designmd")).sort()) {
      const rel = `t7-designmd/${id}`;
      const j = JSON.parse(dsaf(join(dir, rel), ["design-md", "DESIGN.md", "--json"]));
      for (const f of j.findings || []) {
        findings.push({ file: `${rel}/DESIGN.md`, line: Number(f.line) || 0, rule: f.ruleId || f.rule, severity: TIER_SEVERITY[f.tier] || (f.severity === "error" || f.severity === "warning" ? f.severity : "note") });
      }
    }
    // T5: component adoption counts.
    const a = JSON.parse(dsaf(join(dir, "t5-adoption"), ["adoption", ".", "--json"]));
    const measuredT5 = {
      dsInstances: Object.fromEntries((a.components || []).map((c) => [c.name, c.count]).sort(([x], [y]) => (x < y ? -1 : 1))),
      dsTotal: a.dsInstances,
      rawHtml: Object.fromEntries((a.rawHtmlBreakdown || []).map((r) => [r.tag, r.count]).sort(([x], [y]) => (x < y ? -1 : 1))),
      rawTotal: a.rawHtmlInstances,
      adoptionPct: a.componentAdoptionPct,
    };

    const strict = score(findings, labels.cases);
    const loose = score(findings, labels.cases, { loose: true });
    const tasks = {};
    for (const t of Object.keys(strict)) {
      tasks[t] = { strict: strict[t], loose: loose[t] };
      const prefix = `t${t.slice(1)}-`;
      tasks[t].unreadFiles = [...new Set(unread.filter((u) => u.startsWith(prefix)))].sort();
    }
    const t5 = labels.t5truth;
    tasks.T5 = {
      truth: { dsInstances: t5.dsInstances, dsTotal: t5.dsTotal, rawHtml: t5.rawHtml, rawTotal: t5.rawTotal, adoptionPct: t5.adoptionPct },
      measured: measuredT5,
      ...scoreAdoption(t5, measuredT5),
    };
    return { date: new Date().toISOString().slice(0, 10), corpusLabelled: labels.generated, tasks: Object.fromEntries(Object.keys(tasks).sort().map((k) => [k, tasks[k]])) };
  } finally {
    cleanup();
  }
}

const TASK_NAMES = {
  T1: "CSS token drift (hard-coded color, spacing, type size, radius, z-index, !important)",
  T2: "Tailwind arbitrary values",
  T3: "Static accessibility in markup (JSX, HTML, Vue, Svelte)",
  T4: "W3C DTCG token file validation",
  T5: "Component adoption counts",
  T7: "DESIGN.md lint",
};

function renderMarkdown(card) {
  const L = [
    "# Design-system drift scorecard",
    "",
    "Generated by `run.mjs --write` from the working-tree CLI. Do not edit by hand. See [README.md](README.md) for the rubric and the corpus limits.",
    "",
    `Measured ${card.date}. Corpus labelled ${card.corpusLabelled}. Strict counts Floor and Reflex findings; loose also counts Finish (notes).`,
    "",
    "| Task | Strict detected | Strict false positives | Loose detected | Loose false positives | Located within 2 lines (strict) |",
    "|---|---|---|---|---|---|",
  ];
  for (const [t, r] of Object.entries(card.tasks)) {
    if (t === "T5") continue;
    const s = r.strict;
    const l = r.loose;
    L.push(`| ${t} ${TASK_NAMES[t]} | ${s.detected}/${s.defects} | ${s.falsePositives}/${s.clean} | ${l.detected}/${l.defects} | ${l.falsePositives}/${l.clean} | ${s.locatable ? `${s.located}/${s.locatable}` : "n/a"} |`);
  }
  const t5 = card.tasks.T5;
  L.push(
    "",
    `T5 ${TASK_NAMES.T5}: count accuracy **${t5.countAccuracy}** over ${t5.countsChecked} counts. Measured ${t5.measured.dsTotal} design-system instances (truth ${t5.truth.dsTotal}), ${t5.measured.rawTotal} raw HTML elements (truth ${t5.truth.rawTotal}), adoption ${t5.measured.adoptionPct}% (truth ${t5.truth.adoptionPct}%).` +
      (t5.wrongCounts.length ? ` Wrong counts: ${t5.wrongCounts.join("; ")}.` : ""),
    "",
  );
  for (const [t, r] of Object.entries(card.tasks)) {
    if (t === "T5") continue;
    L.push(`## ${t} ${TASK_NAMES[t]}`, "");
    const sets = Object.entries(r.strict.sets);
    if (sets.length > 1) L.push(`By set (strict): ${sets.map(([k, v]) => `${k} ${v.detected}/${v.defects} detected, ${v.falsePositives}/${v.clean} false positives`).join("; ")}.`, "");
    for (const mode of ["strict", "loose"]) {
      const s = r[mode];
      L.push(`- ${mode === "strict" ? "Strict" : "Loose"} misses: ${s.missed.length ? s.missed.map((x) => `\`${x}\``).join(", ") : "none"}.`);
      L.push(`- ${mode === "strict" ? "Strict" : "Loose"} false positives: ${s.falsePositiveCases.length ? s.falsePositiveCases.map((x) => `\`${x}\``).join(", ") : "none"}.`);
    }
    if (r.strict.contested.length) L.push(`- Contested cases (not scored, strict): ${r.strict.contested.map((x) => `\`${x}\``).join(", ")}.`);
    if (r.unreadFiles.length) L.push(`- Files the checker skipped or failed to read: ${r.unreadFiles.map((x) => `\`${x}\``).join(", ")}.`);
    L.push("");
  }
  return L.join("\n");
}

function summary(card) {
  const lines = [];
  for (const [t, r] of Object.entries(card.tasks)) {
    if (t === "T5") {
      lines.push(`T5: count accuracy ${r.countAccuracy} (${r.measured.dsTotal}/${r.truth.dsTotal} design-system instances, ${r.measured.rawTotal}/${r.truth.rawTotal} raw elements)`);
      continue;
    }
    const s = r.strict;
    const l = r.loose;
    lines.push(`${t}: strict ${s.detected}/${s.defects} detected, FP ${s.falsePositives}/${s.clean}; loose ${l.detected}/${l.defects}, FP ${l.falsePositives}/${l.clean}` + (s.missed.length ? `; strict misses ${s.missed.join(",")}` : ""));
  }
  return lines.join("\n");
}

/** Compare against the committed scorecard. Returns { regressions, improvements }. */
function compare(card, prev) {
  const regressions = [];
  const improvements = [];
  for (const [t, r] of Object.entries(card.tasks)) {
    const p = prev.tasks?.[t];
    if (!p) {
      improvements.push(`${t} is new`);
      continue;
    }
    if (t === "T5") {
      if (!(Number.isFinite(p.countAccuracy) && Number.isFinite(r.countAccuracy))) regressions.push("T5: count accuracy missing");
      else if (r.countAccuracy < p.countAccuracy) regressions.push(`T5: count accuracy ${r.countAccuracy} < committed ${p.countAccuracy}`);
      else if (r.countAccuracy > p.countAccuracy) improvements.push(`T5: count accuracy ${r.countAccuracy} > committed ${p.countAccuracy}`);
      continue;
    }
    const s = r.strict;
    const ps = p.strict || {};
    if (!Number.isFinite(ps.detected) || !Array.isArray(ps.detectedCases) || !Array.isArray(ps.falsePositiveCases)) {
      regressions.push(`${t}: committed scorecard has no strict.detected, strict.detectedCases or strict.falsePositiveCases`);
      continue;
    }
    if (s.detected < ps.detected) regressions.push(`${t}: detects ${s.detected}/${s.defects} < committed ${ps.detected}/${ps.defects}`);
    const lost = ps.detectedCases.filter((id) => !s.detectedCases.includes(id));
    if (lost.length) regressions.push(`${t}: no longer detected: ${lost.join(", ")}`);
    const newFp = s.falsePositiveCases.filter((id) => !ps.falsePositiveCases.includes(id));
    if (newFp.length) regressions.push(`${t}: new false positive on clean control: ${newFp.join(", ")}`);
    const gained = s.detectedCases.filter((id) => !ps.detectedCases.includes(id));
    const fixedFp = ps.falsePositiveCases.filter((id) => !s.falsePositiveCases.includes(id));
    if (gained.length) improvements.push(`${t}: newly detected: ${gained.join(", ")}`);
    if (fixedFp.length) improvements.push(`${t}: clean control no longer flagged: ${fixedFp.join(", ")}`);
  }
  return { regressions, improvements };
}

const card = measure();

if (opts.check) {
  const path = opts.baseline || SCORECARD_JSON;
  if (!existsSync(path)) {
    console.error(`FAIL: ${opts.baseline ? path : "benchmarks/design-system/scorecard.json"} not found. Generate it: node benchmarks/design-system/run.mjs --write`);
    process.exit(1);
  }
  const prev = JSON.parse(readFileSync(path, "utf8"));
  const { regressions, improvements } = compare(card, prev);
  if (regressions.length) {
    console.error("Design-system drift benchmark regressed vs the committed scorecard:\n" + regressions.map((r) => `  - ${r}`).join("\n"));
    console.error("\nCurrent result:\n" + summary(card));
    process.exit(1);
  }
  console.log("OK: design-system drift benchmark is not worse than the committed scorecard.\n" + summary(card));
  const { date: _d, ...a } = card;
  const { date: _p, ...b } = prev;
  if (improvements.length || stableJson(a) !== stableJson(b)) {
    console.log(
      "\nResult differs from the committed scorecard and is not worse" +
        (improvements.length ? ":\n" + improvements.map((r) => `  - ${r}`).join("\n") : ".") +
        "\nRefresh it: node benchmarks/design-system/run.mjs --write",
    );
  }
  process.exit(0);
}

if (opts.write) {
  writeFileSync(SCORECARD_JSON, stableJson(card) + "\n");
  writeFileSync(SCORECARD_MD, renderMarkdown(card));
}
if (opts.json) console.log(stableJson(card));
else {
  console.log(summary(card));
  if (opts.write) console.log("Wrote benchmarks/design-system/scorecard.json and SCORECARD.md");
}
