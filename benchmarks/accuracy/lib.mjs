// Shared by run-act.mjs, run-forensic.mjs and ../comparison/run.mjs: fetch the pinned ACT test cases, run the static checker on a batch of
// documents, and read/write the two scorecard files.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO = join(HERE, "..", "..");
const SCORECARD_JSON = join(HERE, "scorecard.json");
const SCORECARD_MD = join(HERE, "SCORECARD.md");

export const ACT_REPO = "w3c/wcag-act-rules";
export const ACT_COMMIT = "aa98c8d1c58fccf910f82b58de4b0f64b793ea4d";
export const ACT_ASSETS = "content-assets/wcag-act-rules";

/** `DSAF_OFFLINE`, read as the CLI reads it: use what is in a cache, never fetch. */
export const isOffline = () => process.env.DSAF_OFFLINE === "1" || process.env.DSAF_OFFLINE === "true";

/**
 * The pinned commit from the cache. Without a copy there: a shallow, blob-less fetch from GitHub; only the test cases and
 * the small shared assets they load (images, frame documents) are checked out (~8 MB). `DSAF_OFFLINE=1` throws instead.
 */
export function fetchCorpus(dir = join(HERE, ".cache", "wcag-act-rules")) {
  const git = (...a) => execFileSync("git", ["-C", dir, ...a], { stdio: ["ignore", "ignore", "inherit"] });
  const needClone = !existsSync(join(dir, ACT_ASSETS, "testcases.json")) || !existsSync(join(dir, ACT_ASSETS, "test-assets", "shared"));
  const headMatches = (() => {
    if (needClone || !existsSync(join(dir, ".git"))) return false;
    try {
      return execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim() === ACT_COMMIT;
    } catch {
      return false;
    }
  })();
  if (needClone || !headMatches) {
    if (isOffline()) throw new Error(`DSAF_OFFLINE is set and ${ACT_REPO}@${ACT_COMMIT.slice(0, 7)} is not in benchmarks/accuracy/.cache/. Run once without DSAF_OFFLINE to fetch it from GitHub (about 8 MB).`);
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    console.error(`Fetching ${ACT_REPO}@${ACT_COMMIT.slice(0, 7)} from GitHub into benchmarks/accuracy/.cache/ (about 8 MB) ...`);
    mkdirSync(dir, { recursive: true });
    git("init", "-q");
    git("fetch", "-q", "--depth", "1", "--filter=blob:none", `https://github.com/${ACT_REPO}.git`, ACT_COMMIT);
    git("sparse-checkout", "set", "--no-cone", `/${ACT_ASSETS}/testcases.json`, `/${ACT_ASSETS}/testcases/`, `/${ACT_ASSETS}/test-assets/shared/`, `/${ACT_ASSETS}/test-assets/*.html`);
    git("checkout", "-q", "FETCH_HEAD");
  }
  return dir;
}

export const dsafVersion = () => JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")).version;

/**
 * Run `dsaf hook check <dir> --tier all --json` once over all documents.
 * @param {{ext?: string, text: string}[]} docs
 * @returns {{rules: string[], passed: boolean}[]} per document, same order: sorted unique
 *   ruleIds reported, and whether the gate would exit 0 on that document alone
 *   (no Floor finding).
 */
export function staticCheck(docs) {
  // Copies get neutral names in a temp dir: the checker skips paths that look like
  // tests/fixtures/examples, and the originals may live under such a directory.
  const dir = mkdtempSync(join(tmpdir(), "dsaf-accuracy-"));
  try {
    const names = docs.map((d, i) => `c${String(i).padStart(5, "0")}${d.ext || ".html"}`);
    names.forEach((n, i) => writeFileSync(join(dir, n), docs[i].text));
    const r = spawnSync(process.execPath, [join(REPO, "bin", "dsaf.mjs"), "hook", "check", dir, "--tier", "all", "--json"], {
      encoding: "utf8",
      env: { ...process.env, DSAF_PROFILE: "" },
      maxBuffer: 1 << 30,
    });
    if (r.status !== 0 && r.status !== 1) {
      const errDetail = (r.stderr || r.error?.message || "").slice(0, 2000);
      throw new Error(`dsaf hook check exited ${r.status ?? "null"}: ${errDetail}`);
    }
    const out = names.map(() => ({ rules: new Set(), gating: new Set(), passed: true }));
    const index = new Map(names.map((n, i) => [n, i]));
    const report = JSON.parse(r.stdout);
    if (
      report.coverageStatus !== "complete" ||
      (report.files?.failed?.length || 0) > 0 ||
      (report.files?.skipped?.length || 0) > 0
    ) {
      throw new Error(
        `dsaf hook check incomplete (coverageStatus=${report.coverageStatus}, failed=${report.files?.failed?.length || 0}, skipped=${report.files?.skipped?.length || 0})`
      );
    }
    for (const f of report.findings || []) {
      const o = out[index.get(f.file)];
      if (!o) throw new Error(`finding for unknown file ${f.file}`);
      o.rules.add(f.ruleId);
      if (f.tier === "floor") {
        o.passed = false; // default gate (`dsaf check`): only Floor blocks
        o.gating.add(f.ruleId);
      }
    }
    return out.map((o) => ({ rules: [...o.rules].sort(), gating: [...o.gating].sort(), passed: o.passed }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Per-case ratchet helper (same idea as ../design-system/run.mjs compare): the ids in `now` that `before` did not have. */
export const notIn = (now, before) => now.filter((id) => !before.includes(id));

/**
 * What the committed `prev` cases had right and `now` does not, per check [message, isGood(case)]. Totals are not
 * looked at: a detection lost on one page must not hide behind one gained on another.
 */
export const caseRegressions = (prev, now, checks) =>
  checks.flatMap(([what, isGood]) => {
    const lost = notIn(...[prev, now].map((list) => list.filter(isGood).map((c) => c.path)));
    return lost.length ? [`${what}: ${lost.join(", ")}`] : [];
  });
{
  const isGood = (c) => c.result === "detected";
  const swap = [[{ path: "a", result: "detected" }, { path: "b", result: "missed" }], [{ path: "a", result: "missed" }, { path: "b", result: "detected" }]];
  assert.deepEqual(caseRegressions(...swap, [["lost", isGood]]), ["lost: a"], "same totals, other cases: must be a regression");
  assert.deepEqual(caseRegressions(swap[0], swap[0], [["lost", isGood]]), []);
}

export const readScorecard = () => (existsSync(SCORECARD_JSON) ? JSON.parse(readFileSync(SCORECARD_JSON, "utf8")) : {});

/** Replace one top-level section and rewrite scorecard.json + SCORECARD.md. */
export function writeSection(name, data) {
  const card = { ...readScorecard(), [name]: data };
  const sorted = Object.fromEntries(Object.keys(card).sort().map((k) => [k, card[k]]));
  writeFileSync(SCORECARD_JSON, JSON.stringify(sorted, null, 2) + "\n");
  writeFileSync(SCORECARD_MD, renderMarkdown(sorted));
}

const pct = (x) => (x * 100).toFixed(1) + "%";
const code = (ids) => ids.map((r) => "`" + r + "`").join(", ");

function renderMarkdown(card) {
  const L = ["# dsaf accuracy scorecard", "", "Generated by `run-act.mjs`, `run-forensic.mjs` and `run-forensic-runtime.mjs`. Do not edit by hand. See [README.md](README.md).", ""];
  const a = card.act;
  if (a) {
    const t = a.totals;
    L.push(
      "## W3C ACT rules, static checker",
      "",
      `dsaf ${a.dsafVersion}, \`hook check --tier all\`. Corpus: \`${a.corpus.repo}\` at \`${a.corpus.commit.slice(0, 7)}\`, ` +
        `${a.corpus.htmlCases} HTML test cases (${a.corpus.failed} failed, ${a.corpus.passed} passed, ${a.corpus.inapplicable} inapplicable) ` +
        `across ${a.corpus.rules} ACT rules, ${t.mapped} of which have a mapped dsaf rule.`,
      "",
      "| | Mapped rules | Consistent | Partial | Inconsistent | None | Failed cases detected, any tier | Failed cases detected at Floor | False positives |",
      "|---|---|---|---|---|---|---|---|---|",
    );
    for (const [label, s] of [["Mapped by rule name", a.byBasis.name], ["Mapped by meaning", a.byBasis.meaning], ["**All mapped**", t]]) {
      L.push(`| ${label} | ${s.mapped} | ${s.consistent} | ${s.partial} | ${s.inconsistent} | ${s.none} | ${s.failedDetected}/${s.failedTotal} | ${s.failedDetectedGating}/${s.failedTotal} | ${s.falsePositives}/${s.cleanTotal} |`);
    }
    L.push(
      "",
      `**What is scored:** ${t.failedTotal} of the ${a.corpus.failed} failed cases belong to an ACT rule with a mapped dsaf rule; the other ${a.corpus.failed - t.failedTotal} are not scored. ` +
        `Of those ${t.failedTotal}, a mapped rule reports ${t.failedDetected} at any tier (\`--tier all\`) and ${t.failedDetectedGating} at Floor, the only tier that blocks the default gate. ` +
        "The false-positive column counts a mapped rule reported at any tier on a passed or inapplicable case of its ACT rule.",
    );
    const g = a.gate;
    L.push(
      "",
      `**Gating rules:** ${a.totals.inconsistentGating} of the ${a.totals.inconsistent} inconsistent ACT rules involve a dsaf rule that blocks the default gate (profile \`wcag22-aa\`). The release criterion is 0.`,
      "",
      `**Gate on clean pages:** ${g.cleanPagesPassing} of ${g.cleanPages} ACT pages with no expected failure pass the default static gate (no Floor finding): **${pct(g.cleanPassShare)}**. ` +
        `Over all ${a.corpus.htmlCases} pages, ${g.allPagesPassing} pass.`,
      "",
      "Floor rules that most often block a clean page: " + g.topBlockers.map((b) => `\`${b.rule}\` (${b.pages})`).join(", ") + ".",
      "",
      "| ACT rule | Name | dsaf rule | Basis | Verdict | Failed detected | At Floor | False positives |",
      "|---|---|---|---|---|---|---|---|",
    );
    for (const r of a.rules) {
      L.push(`| ${r.act} | ${r.name} | ${code(r.dsafRules)} | ${r.basis} | ${r.verdict} | ${r.failedDetected}/${r.failedTotal} | ${r.failedDetectedGating}/${r.failedTotal} | ${r.falsePositives}/${r.cleanTotal} |`);
    }
    L.push("");
  }
  const f = card.forensic;
  if (f) {
    const t = f.totals;
    L.push(
      "## Forensic",
      "",
      `dsaf ${f.dsafVersion}, static checker only. ${f.cases.length} hand-labelled cases: two third-party benchmark packages, plus dsaf's own per-rule pages (\`dsaf/\`).`,
      "",
      `- Defect cases with a static rule expected: **${t.detected} of ${t.staticCases} detected**, ${t.missed} missed.`,
      `- Defect cases that only a browser can score: ${t.needsRuntime} (\`needs-runtime\`, not scored here).`,
      `- Clean controls passing the static gate: **${t.cleanPassing} of ${t.clean}**.`,
      "",
      "| Case | Expected | Result | Reported by the static checker |",
      "|---|---|---|---|",
    );
    for (const c of f.cases) {
      L.push(`| ${c.path} | ${c.expected === "clean" ? "clean" : code(c.rules)} | ${c.result} | ${code(c.reported)} |`);
    }
    L.push("");
  }
  // One section per browser engine: "forensicRuntime" is Chromium, "forensicRuntimeWebkit" is WebKit, and so on.
  for (const key of Object.keys(card).filter((k) => k.startsWith("forensicRuntime"))) {
    const fr = card[key];
    const engine = fr.browser || "chromium";
    const t = fr.totals;
    L.push(
      `## Forensic runtime, ${engine}`,
      "",
      `dsaf ${fr.dsafVersion}, \`runtime --browser ${engine} --profile strict\`, generated by \`run-forensic-runtime.mjs${engine === "chromium" ? "" : ` --browser ${engine}`}\`. Same ${fr.cases.length} cases. ` +
        "A defect case is `detected` when an expected rule is among the findings, `other-rule` when the page fails without it, otherwise `missed`. " +
        "A rule under Needs review is one the run could not decide or could not test in this engine.",
      "",
      `- Defect cases: **${t.detected} of ${t.defectCases} detected with the expected rule**, ${t.otherRule} only by another rule, ${t.missed} missed.`,
      `- Clean controls passing: **${t.cleanPassingDefault} of ${t.clean}** at the default profile, ${t.cleanPassingStrict} of ${t.clean} at \`strict\`.`,
      "",
      "| Case | Expected | Result | Reported at strict | Needs review |",
      "|---|---|---|---|---|",
    );
    for (const c of fr.cases.filter((x) => x.expected === "fail")) {
      L.push(`| ${c.path} | ${code(c.rules)} | ${c.result} | ${code(c.reported)} | ${code(c.needsReview)} |`);
    }
    L.push("", "| Clean control | Default profile | Strict |", "|---|---|---|");
    const cell = (state, blockers) => (state === "pass" ? "pass" : `blocked: ${code(blockers) || "no attributed rule"}`);
    for (const c of fr.cases.filter((x) => x.expected === "clean")) {
      L.push(`| ${c.path} | ${cell(c.default, c.defaultBlockers)} | ${cell(c.strict, c.strictBlockers)} |`);
    }
    L.push("");
  }
  return L.join("\n");
}
