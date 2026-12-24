/**
 * DSAF audit-diff self-test suite (`dsaf diff --self-test`, `node audit-diff.mjs --self-test`).
 *
 * Loaded on demand by `runSelfTest()` in audit-diff.mjs, so normal diff runs never parse this file.
 * Module internals arrive through one explicit object built in audit-diff.mjs; `DIFF_MODULE_URL` is
 * audit-diff.mjs's own `import.meta.url`, so every re-spawn below still runs audit-diff.mjs, not this file.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { compute } from "./compute-scorecard.mjs";
import { aboutOf, normalizeSnippet as normalizeLine, normalizeUnit, readSource } from "./lib/finding-identity.mjs";
import { identityOfRule, standsAt } from "./audit-diff.mjs";
import { RULE_CATALOG } from "./ci-report.mjs";
import { trySymlink } from "./lib/fs-safe.mjs";
import { assertGrowth } from "./timing-budget-selftest.mjs";

// What an entry of an earlier release holds for a line, or for one declaration or tag of it.
const earlierHash = (line) => createHash("sha256").update(normalizeLine(line)).digest("hex").slice(0, 16);

export function runSelfTest({
  DIFF_MODULE_URL,
  BASELINE_SCHEMA_V1,
  BASELINE_SCHEMA_V2,
  baselineMismatchOf,
  buildFindingKey,
  buildV2Records,
  computeFileReceipt,
  DIFF_VERSION,
  diffFindingsAgainstBaseline,
  diffScorecards,
  effectiveRuleSet,
  loadScores,
  normalizeSnippet,
  readJsonFileStrict,
  renderBaselineDiffMarkdown,
  renderDiffMarkdown,
  verifyReceiptMap,
  writeFindingBaseline,
}) {
  const makeDoc = (scores, ver = DIFF_VERSION, blockers = []) => ({
    schema: "dsaf-scores/2",
    engine_version: ver,
    type: "system",
    phases: { before: { total: 80, grade: "L4", hard_floor_blockers: blockers } },
    criteria: { before: scores },
  });
  const base = makeDoc({ DS01: { score: 2, volatility: "FIXED" }, DS02: { score: 1, volatility: "DYNAMIC" } });
  const improved = makeDoc({ DS01: { score: 2, volatility: "FIXED" }, DS02: { score: 2, volatility: "DYNAMIC" } });
  const regressed = makeDoc({ DS01: { score: 1, volatility: "FIXED" }, DS02: { score: 2, volatility: "DYNAMIC" } });

  const dOk = diffScorecards(base, improved);
  assert.equal(dOk.engine_version, DIFF_VERSION);
  assert.equal(dOk.improvements.length, 1);
  assert.equal(dOk.regressions.length, 0);

  const dBad = diffScorecards(base, regressed);
  assert.equal(dBad.regressions.length, 1);
  const badMd = renderDiffMarkdown(dBad);
  assert.match(badMd, /UNRESOLVED/);
  assert.match(badMd, /\| -1 \|/, "Must render signed negative delta");

  // Round 1 regressions: invalid --phase throws, numeric->N/A fails, new blocker fails, majorMismatch banner
  assert.throws(() => diffScorecards(base, improved, "after_track_a"));
  const naReg = diffScorecards(base, makeDoc({ DS01: { score: "N/A", volatility: "FIXED" }, DS02: { score: 1, volatility: "DYNAMIC" } }));
  assert.equal(naReg.regressions.length, 1);
  const blkReg = diffScorecards(base, makeDoc({ DS01: { score: 2, volatility: "FIXED" }, DS02: { score: 1, volatility: "DYNAMIC" } }, "0.8.0", ["F-NEW"]));
  assert.equal(blkReg.regressions.length, 1);
  assert.equal(blkReg.majorMismatch, true);
  assert.match(renderDiffMarkdown(blkReg), /Engine Version Mismatch/);

  // Round 7 regressions: prototype phase name ('toString') & malformed non-numeric score rejection
  assert.throws(() => diffScorecards(base, improved, "toString"), /does not exist/);
  assert.throws(
    () => diffScorecards(base, makeDoc({ DS01: { score: "bad", volatility: "FIXED" }, DS02: { score: 2, volatility: "DYNAMIC" } })),
    /Invalid current score/
  );
  assert.throws(
    () => diffScorecards(makeDoc({ DS01: { score: null, volatility: "FIXED" }, DS02: { score: 2, volatility: "DYNAMIC" } }), improved),
    /Invalid baseline score/
  );

  // Round 8 regressions: null/malformed omitted baseline entry & prototype key 'toString'
  assert.throws(
    () => diffScorecards(makeDoc({ DS01: null, DS02: { score: 2, volatility: "DYNAMIC" } }), improved),
    /Invalid baseline entry/
  );
  assert.throws(
    () => diffScorecards(makeDoc({ DS01: { score: 2, volatility: "FIXED" }, EXTRA: { score: "bad", volatility: "FIXED" } }), improved),
    /Invalid baseline score/
  );
  const protoOmit = diffScorecards(
    makeDoc({ DS01: { score: 2, volatility: "FIXED" }, DS02: { score: 2, volatility: "DYNAMIC" }, toString: { score: 2, volatility: "FIXED" } }),
    improved
  );
  assert.ok(protoOmit.regressions.some((r) => r.id === "toString"), "Omitted 'toString' criterion must still record regression");

  // Round 10 regressions (R10-A3-07): reject array/primitive criteria.before, null baseline, and array/null loadScores
  assert.throws(() => diffScorecards(makeDoc([]), regressed), /Invalid baseline scorecard/);
  assert.throws(() => diffScorecards(makeDoc(123), regressed), /Invalid baseline scorecard/);
  assert.throws(() => diffScorecards(null, improved), /Invalid baseline scorecard/);
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-diff-test-"));
  try {
    const nullJsonPath = join(scratch, "null.json");
    writeFileSync(nullJsonPath, "null", "utf8");
    assert.throws(() => loadScores(nullJsonPath), /not a valid dsaf-scores\/2 scorecard/);
    assert.throws(() => diffScorecards(improved, { ...improved, schema: "wrong" }, "before"), /dsaf-scores\/2/);
    assert.throws(() => diffScorecards({ ...improved, schema: "wrong" }, improved, "before"), /dsaf-scores\/2/);
    const fixedLock = diffScorecards(
      {
        schema: "dsaf-scores/2",
        type: "system",
        engine_version: DIFF_VERSION,
        phases: { before: { total: 80, grade: "L4" } },
        criteria: { before: { DS01: { score: 2, volatility: "FIXED" } } },
      },
      {
        schema: "dsaf-scores/2",
        type: "system",
        engine_version: DIFF_VERSION,
        phases: { before: { total: 70, grade: "L3" } },
        criteria: { before: { DS01: { score: 1, volatility: "DYNAMIC" } } },
      },
      "before"
    );
    assert.equal(fixedLock.regressions[0].volatility, "FIXED", "Baseline FIXED volatility must not be downgraded to DYNAMIC");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  const diffSelfPath = fileURLToPath(DIFF_MODULE_URL);
  assert.equal(spawnSync(process.execPath, [diffSelfPath, "--alow-regressions"], { encoding: "utf8" }).status, 2);
  assert.equal(spawnSync(process.execPath, [diffSelfPath, "--baseline", "a.json", "--current", "b.json", "--phase", "bogus"], { encoding: "utf8" }).status, 2);
  assert.equal(spawnSync(process.execPath, [diffSelfPath, "--baseline", "   ", "--current", "b.json"], { encoding: "utf8" }).status, 2);
  assert.equal(spawnSync(process.execPath, [diffSelfPath, "--baseline", "a.json", "--current", "b.json", "--out", "   "], { encoding: "utf8" }).status, 2);

  // Round 24 regressions (A4-H1 missing/dir inputs & symlink --out, A4-M9 uppercase --phase)
  const cliTmp = mkdtempSync(join(tmpdir(), "dsaf-diff-cli-"));
  try {
    const validScore = join(cliTmp, "score.json");
    writeFileSync(
      validScore,
      JSON.stringify({
        schema: "dsaf-scores/2",
        type: "system",
        engine_version: DIFF_VERSION,
        phases: { before: { total: 80, grade: "L3" } },
        criteria: { before: { DS01: { score: 2, volatility: "FIXED" } } },
      })
    );
    const outSym = join(cliTmp, "out-sym.md");
    const outSymOk = trySymlink(join(cliTmp, "missing-out.md"), outSym, "file", true);
    assert.equal(spawnSync(process.execPath, [diffSelfPath, "--baseline", join(cliTmp, "missing.json"), "--current", validScore], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [diffSelfPath, "--baseline", validScore, "--current", cliTmp], { encoding: "utf8" }).status, 2);
    if (outSymOk) {
      assert.equal(spawnSync(process.execPath, [diffSelfPath, "--baseline", validScore, "--current", validScore, "--out", outSym], { encoding: "utf8" }).status, 2);
    }
    assert.equal(spawnSync(process.execPath, [diffSelfPath, "--baseline", validScore, "--current", validScore, "--out", cliTmp], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [diffSelfPath, "--baseline", validScore, "--current", validScore, "--phase", " BEFORE "], { encoding: "utf8" }).status, 0);
  } finally {
    rmSync(cliTmp, { recursive: true, force: true });
  }

  // Round 28 (A4-L4): hard_floor_blockers sanitization & Markdown pipe/newline escaping
  const r28Diff = diffScorecards(
    makeDoc({ DS01: { score: 2, volatility: "FIXED" } }, DIFF_VERSION, []),
    makeDoc({ DS01: { score: 2, volatility: "FIXED" } }, DIFF_VERSION, ["", null, "F-1", "F-1", "F-2 | pipe\nbreak"]),
    "before"
  );
  assert.deepEqual(r28Diff.newBlockers, ["F-1", "F-2 | pipe\nbreak"], "R28 A4-L4: empty/null/duplicate blockers must be filtered and deduplicated");
  assert.equal(r28Diff.regressions.length, 2);
  const r28Md = renderDiffMarkdown(r28Diff);
  assert.ok(r28Md.includes("\\| pipe break"), "R28 A4-L4: pipe and newline in blocker note must be escaped");
  assert.ok(!r28Md.includes("\nbreak"), "R28 A4-L4: raw newline inside table row must not split row");

  // Round 32 (A4-L1): non-finite baselineTotal/currentTotal rejected by diffScorecards + total escaped in renderDiffMarkdown
  const r32BadTotalBase = {
    schema: "dsaf-scores/2",
    type: "system",
    engine_version: DIFF_VERSION,
    phases: { before: { total: "80 | evil\n| broken", grade: "L3" } },
    criteria: { before: { DS01: { score: 2, volatility: "FIXED" } } },
  };
  const r32GoodCur = makeDoc({ DS01: { score: 2, volatility: "FIXED" } }, DIFF_VERSION, []);
  assert.throws(() => diffScorecards(r32BadTotalBase, r32GoodCur, "before"), /Invalid baseline phase total/i);
  assert.throws(() => diffScorecards(r32GoodCur, { ...r32GoodCur, phases: { before: { total: Infinity, grade: "L3" } } }, "before"), /Invalid current phase total/i);
  const r32EscMd = renderDiffMarkdown({
    ...r28Diff,
    baselineTotal: "80 | evil\n| broken",
    currentTotal: "90 | ok",
  });
  const totalRow = r32EscMd.split("\n").find((l) => l.startsWith("| Total Score |"));
  assert.ok(totalRow && !totalRow.includes("\n"), "R32 A4-L1: Total Score row must not split across lines");
  assert.match(totalRow, /80 \\\| evil \\\| broken \| 90 \\\| ok/, "R32 A4-L1: pipes in totals must be escaped");

  // Round 33 (A4-L3 lowercase dynamic volatility normalization & A4-L4 profile/weights mismatch rejection)
  const r33VolDiff = diffScorecards(
    makeDoc({ DS01: { score: 2, volatility: " dynamic " } }, DIFF_VERSION, []),
    makeDoc({ DS01: { score: 1, volatility: "Dynamic" } }, DIFF_VERSION, []),
    "before"
  );
  assert.equal(r33VolDiff.regressions[0].volatility, "DYNAMIC", "R33 A4-L3: lowercase/padded volatility must normalize to DYNAMIC");
  assert.ok(renderDiffMarkdown(r33VolDiff).includes("DYNAMIC: `rubric-tightened`"));

  assert.throws(
    () =>
      diffScorecards(
        { ...makeDoc({ DS01: { score: 2 } }), profile: "balanced" },
        { ...makeDoc({ DS01: { score: 2 } }), profile: "strict" },
        "before"
      ),
    /profile/i,
    "R33 A4-L4: differing weight profiles must reject"
  );
  // Audit r13-3: equal weights under differing profile names compare (an older release labelled custom weights with the
  // preset name; this release reports "custom"). Differing names with differing or missing weights still reject.
  {
    const visBefore = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`V${String(i + 1).padStart(2, "0")}`, { score: 2, findings: [] }]));
    const customW = { P1: 30, P2: 20, P3: 20, P4: 10, P5: 10, P6: 10 };
    const cur = compute({ type: "visual", profile: "balanced", custom_weights: customW, before: visBefore });
    assert.equal(cur.profile, "custom");
    const oldLabelled = { ...cur, profile: "balanced" };
    assert.doesNotThrow(() => diffScorecards(oldLabelled, cur, "before"), "r13-3: equal weights, differing profile label must compare");
    assert.throws(
      () => diffScorecards(oldLabelled, { ...cur, weights: { ...customW, P1: 20, P2: 30 } }, "before"),
      /differing pillar weights/,
      "r13-3 control: differing weights still reject"
    );
    const noWeights = { ...cur };
    delete noWeights.weights;
    assert.throws(() => diffScorecards(oldLabelled, noWeights, "before"), /profile/i, "r13-3 control: a name mismatch without weights on both sides still rejects");
  }
  assert.throws(
    () =>
      diffScorecards(
        { ...makeDoc({ DS01: { score: 2 } }), weights: { P1: 40, P2: 20, P3: 20, P4: 20 } },
        { ...makeDoc({ DS01: { score: 2 } }), weights: { P1: 25, P2: 25, P3: 25, P4: 25 } },
        "before"
      ),
    /weights/i,
    "R33 A4-L4: differing pillar weights must reject"
  );

  // Round 34 (A4-L3 whitespace volatility normalization & A4-L4 non-array hard_floor_blockers rejection):
  const r34WsVol = diffScorecards(
    makeDoc({ DS01: { score: 2, volatility: "   " } }, DIFF_VERSION, []),
    makeDoc({ DS01: { score: 1, volatility: "DYNAMIC" } }, DIFF_VERSION, []),
    "before"
  );
  assert.equal(r34WsVol.regressions[0].volatility, "FIXED", "R34 A4-L3: whitespace-only baseline volatility must normalize to FIXED");

  assert.throws(
    () =>
      diffScorecards(
        makeDoc({ DS01: { score: 2 } }, DIFF_VERSION, []),
        { ...makeDoc({ DS01: { score: 2 } }, DIFF_VERSION, []), phases: { before: { total: 80, grade: "L4", hard_floor_blockers: "F-NEW" } } },
        "before"
      ),
    /Invalid current hard_floor_blockers/i,
    "R34 A4-L4: malformed string hard_floor_blockers must throw"
  );
  assert.throws(
    () =>
      diffScorecards(
        { ...makeDoc({ DS01: { score: 2 } }, DIFF_VERSION, []), phases: { before: { total: 80, grade: "L4", hard_floor_blockers: {} } } },
        makeDoc({ DS01: { score: 2 } }, DIFF_VERSION, []),
        "before"
      ),
    /Invalid baseline hard_floor_blockers/i,
    "R34 A4-L4: malformed object hard_floor_blockers must throw"
  );

  // Round 36 (R35-A4-M2 invalid type/weights/profile, R35-A4-L1 out-of-range scores, extra curCriteria validation, zero-to-N/A delta):
  assert.throws(
    () => diffScorecards({ ...makeDoc({ DS01: { score: 2 } }), type: undefined }, { ...makeDoc({ DS01: { score: 2 } }), type: undefined }),
    /Invalid baseline audit type/i
  );
  assert.throws(
    () => diffScorecards({ ...makeDoc({ DS01: { score: 2 } }), weights: { P1: 100 } }, { ...makeDoc({ DS01: { score: 2 } }), weights: [] }),
    /Invalid current weights/i
  );
  assert.throws(
    () => diffScorecards({ ...makeDoc({ DS01: { score: 2 } }), profile: ["balanced"] }, makeDoc({ DS01: { score: 2 } })),
    /Invalid baseline profile/i
  );
  for (const badScore of [-5, 99, 1.5]) {
    assert.throws(() => diffScorecards(makeDoc({ DS01: { score: badScore } }), makeDoc({ DS01: { score: 2 } })), /Invalid baseline score/i);
  }
  assert.throws(
    () => diffScorecards(makeDoc({ DS01: { score: 2 } }), makeDoc({ DS01: { score: 2 }, EXTRA: null })),
    /Invalid current score/i
  );
  const zeroToNa = diffScorecards(makeDoc({ DS01: { score: 0 } }), makeDoc({ DS01: { score: "N/A" } }));
  assert.ok(Object.is(zeroToNa.regressions[0].delta, 0), "R36 A4-L1: 0 -> N/A regression delta must be signed +0 rather than -0");

  // Round 39 (R38-A4-L2 reject invalid volatility strings and non-strings while keeping whitespace->FIXED):
  for (const badVol of ["BOGUS", "maybe", 123, {}]) {
    assert.throws(
      () => diffScorecards(makeDoc({ DS01: { score: 2, volatility: badVol } }), makeDoc({ DS01: { score: 1 } })),
      /Invalid baseline volatility/i
    );
    assert.throws(
      () => diffScorecards(makeDoc({ DS01: { score: 2, volatility: "FIXED" } }), makeDoc({ DS01: { score: 1, volatility: badVol } })),
      /Invalid current volatility/i
    );
  }

  // Round 40 (R39-A4-M2 Markdown backslash-before-pipe, standalone CR, and multi-backtick code-span fencing):
  const r40Md = renderDiffMarkdown({
    ...r28Diff,
    type: "system`test",
    baselineGrade: "A\\|B\rNext",
    currentGrade: "C\\|D\r\nRow",
    improvements: [{ id: "U`01\\|x\rline", pre: "0", post: "2", delta: 1.5 }],
    regressions: [{ id: "DS``02\\|y\rrow", pre: "2", post: "1", delta: -1, volatility: "DYNAMIC" }],
  });
  for (const line of r40Md.split("\n").filter((l) => l.startsWith("|"))) {
    assert.equal(line.includes("\r"), false, "Table rows must not contain raw carriage returns");
  }
  const r40ImpRow = r40Md.split("\n").find((l) => l.includes("U`01"));
  assert.ok(r40ImpRow && r40ImpRow.includes("``U`01\\\\\\|x line``"), `Improvement ID must use multi-backtick fence and escaped \\\\|: ${r40ImpRow}`);
  const r40RegRow = r40Md.split("\n").find((l) => l.includes("DS``02"));
  assert.ok(r40RegRow && r40RegRow.includes("```DS``02\\\\\\|y row```"), `Regression ID must use 3-backtick fence and escaped \\\\|: ${r40RegRow}`);
  const r40GradeRow = r40Md.split("\n").find((l) => l.startsWith("| Grade / Maturity |"));
  assert.ok(r40GradeRow && r40GradeRow.includes("A\\\\\\|B Next") && r40GradeRow.includes("C\\\\\\|D Row"), `Grade row must escape \\| and CR: ${r40GradeRow}`);

  // Round 41 (R40-A4-L3 -0 normalization + R40-A4-L4 whitespace current volatility inherits baseline DYNAMIC):
  const r41NegDiff = diffScorecards(
    { ...makeDoc({ DS01: { score: -0 }, DS02: { score: 2 }, DS03: { score: 1, volatility: "DYNAMIC" } }, DIFF_VERSION, []), phases: { before: { total: -0, grade: "L1", hard_floor_blockers: [] } } },
    { ...makeDoc({ DS01: { score: "N/A" }, DS02: { score: -0 }, DS03: { score: 0, volatility: "   " } }, DIFF_VERSION, []), phases: { before: { total: -0, grade: "L1", hard_floor_blockers: [] } } },
    "before"
  );
  assert.ok(Object.is(r41NegDiff.baselineTotal, 0) && Object.is(r41NegDiff.currentTotal, 0), "R41 A4-L3: -0 phase totals must normalize to +0");
  assert.ok(Object.is(r41NegDiff.regressions.find((r) => r.id === "DS01").pre, 0), "R41 A4-L3: -0 pre score must normalize to +0");
  assert.ok(Object.is(r41NegDiff.regressions.find((r) => r.id === "DS02").post, 0), "R41 A4-L3: -0 post score must normalize to +0");
  assert.equal(r41NegDiff.regressions.find((r) => r.id === "DS03").volatility, "DYNAMIC", "R41 A4-L4: whitespace current volatility must inherit baseline DYNAMIC");

  // Round 46 (R45 A4-H1 prose_only_capped regression across phase totals/grades):
  const dsIds = Array.from({ length: 12 }, (_, idx) => `DS${String(idx + 1).padStart(2, "0")}`);
  const r46BaseSys = compute({
    type: "system",
    before: Object.fromEntries(
      dsIds.map((c) => [c, { score: 1, findings: ["F-01"], bands: { prose: 20, artifacts: 20, verification: 5 } }])
    ),
  });
  const r46CapSys = compute({
    type: "system",
    before: Object.fromEntries(
      dsIds.map((c) => [c, { score: 1, findings: ["F-01"], bands: { prose: 40, artifacts: 0, verification: 0 } }])
    ),
  });
  const r46CapDiff = diffScorecards(r46BaseSys, r46CapSys, "before");
  assert.equal(r46CapDiff.regressions.length, 1, "R46 A4-H1: regression to prose_only_capped must record regression");
  assert.equal(r46CapDiff.regressions[0].id, "CAP:prose-only");
  assert.equal(r46CapDiff.regressions[0].delta, -10.1);

  const r46Tmp = mkdtempSync(join(tmpdir(), "dsaf-diff-r46-"));
  try {
    const baseFile = join(r46Tmp, "base.json");
    const capFile = join(r46Tmp, "cap.json");
    writeFileSync(baseFile, JSON.stringify(r46BaseSys));
    writeFileSync(capFile, JSON.stringify(r46CapSys));
    const scriptPath = fileURLToPath(DIFF_MODULE_URL);
    assert.equal(
      spawnSync(process.execPath, [scriptPath, "--baseline", baseFile, "--current", capFile], { encoding: "utf8" }).status,
      1,
      "R46 A4-H1: CLI must exit 1 on prose-only cap regression without --allow-regressions"
    );
    assert.equal(
      spawnSync(process.execPath, [scriptPath, "--baseline", baseFile, "--current", capFile, "--allow-regressions"], { encoding: "utf8" }).status,
      0,
      "R46 A4-H1: CLI with --allow-regressions must exit 0"
    );
  } finally {
    rmSync(r46Tmp, { recursive: true, force: true });
  }

  // Round 47 (A4-L4 handle undefined total without emitting 'undefined (<grade>)'):
  const r47UndefBase = structuredClone(r46BaseSys);
  delete r47UndefBase.phases.before.total;
  const r47UndefDiff = diffScorecards(r47UndefBase, r46CapSys, "before");
  const r47CapRow = r47UndefDiff.regressions.find((r) => r.id === "CAP:prose-only");
  assert.ok(r47CapRow, "R47 A4-L4: CAP:prose-only row must exist");
  assert.ok(!String(r47CapRow.pre).includes("undefined"), "R47 A4-L4: pre must not emit literal 'undefined'");
  assert.equal(r47CapRow.delta, -1, "R47 A4-L4: undefined baseTotal must yield delta -1");

  // R57 A4-H1: pure score improvement on two prose-only phases (before below cap, after capped) must NOT emit CAP:prose-only regression
  const r57ProseBase = compute({
    type: "system",
    before: Object.fromEntries(
      dsIds.map((c, idx) => [
        c,
        { score: idx < 4 ? 1 : 0, findings: ["F-01"], bands: { prose: 25, artifacts: 0, verification: 0 } },
      ])
    ),
  });
  const r57ProseCur = compute({
    type: "system",
    before: Object.fromEntries(
      dsIds.map((c) => [c, { score: 1, findings: ["F-01"], bands: { prose: 40, artifacts: 0, verification: 0 } }])
    ),
  });
  assert.equal(r57ProseBase.phases.before.prose_only, true);
  assert.equal(r57ProseBase.phases.before.prose_only_capped, undefined);
  assert.equal(r57ProseCur.phases.before.prose_only_capped, true);
  const r57ProseDiff = diffScorecards(r57ProseBase, r57ProseCur, "before");
  assert.equal(
    r57ProseDiff.regressions.some((r) => r.id === "CAP:prose-only"),
    false,
    "R57 A4-H1: before prose_only=true rising into cap must not trigger false CAP:prose-only regression"
  );

  // R59 #9: corrupt JSON / schema errors / missing --phase must exit 2 even with --allow-regressions
  const r59Tmp = mkdtempSync(join(tmpdir(), "dsaf-diff-r59-"));
  try {
    const validFile = join(r59Tmp, "valid.json");
    const badJsonFile = join(r59Tmp, "bad.json");
    writeFileSync(validFile, JSON.stringify(r46BaseSys));
    writeFileSync(badJsonFile, "{bad json");
    const scriptPath = fileURLToPath(DIFF_MODULE_URL);
    assert.equal(
      spawnSync(process.execPath, [scriptPath, "--baseline", validFile, "--current", badJsonFile, "--allow-regressions"], { encoding: "utf8" }).status,
      2,
      "R59 #9: corrupt JSON must exit 2 even with --allow-regressions"
    );
    assert.equal(
      spawnSync(process.execPath, [scriptPath, "--baseline", validFile, "--current", validFile, "--phase", "after_track_a", "--allow-regressions"], { encoding: "utf8" }).status,
      2,
      "R59 #9: missing phase must exit 2 even with --allow-regressions"
    );
  } finally {
    rmSync(r59Tmp, { recursive: true, force: true });
  }

  // Wave 3B: Churn-proof finding baselines & cryptographic SHA-256 receipts
  const w3Tmp = mkdtempSync(join(tmpdir(), "dsaf-diff-w3b-"));
  try {
    const repoDir = join(w3Tmp, "repo");
    const outsideDir = join(w3Tmp, "outside");
    mkdirSync(join(repoDir, "src/components"), { recursive: true });
    mkdirSync(join(repoDir, ".dsaf"), { recursive: true });
    mkdirSync(join(outsideDir, "sub"), { recursive: true });
    writeFileSync(join(repoDir, "src/components/Button.tsx"), "export const Button = () => <button style={{ color: '#ff00aa' }} />;\n");
    writeFileSync(join(repoDir, "src/app.css"), ".card { color: #112233; }\n");
    writeFileSync(join(outsideDir, "secret.txt"), "top-secret-outside\n");
    writeFileSync(join(outsideDir, "sub/leak.css"), ".leak { color: red; }\n");
    const escapeFileOk = trySymlink(join(outsideDir, "secret.txt"), join(repoDir, "src/escape-file.txt"), "file");
    const escapeDirOk = trySymlink(join(outsideDir, "sub"), join(repoDir, "src/escape-dir"), "dir");
    const brokenEscapeOk = trySymlink(join(outsideDir, "missing-target.css"), join(repoDir, "src/broken-escape.css"), "file", true);
    const appLinkOk = trySymlink(join(repoDir, "src/app.css"), join(repoDir, "src/app-link.css"), "file");

    // 1. Line-shift & whitespace/formatting invariance
    const fOrig = {
      file: join(repoDir, "src/components/Button.tsx"),
      line: 10,
      ruleId: "dsaf/hardcoded-color",
      tier: "reflex",
      prop: "color",
      value: "#ff00aa",
      snippet: ".btn {\n  color: #ff00aa;\n}",
    };
    const fShiftedAndFormatted = {
      file: `.${sep}${join("src", "components", "Button.tsx")}`,
      line: 84,
      ruleId: "DSAF/HARDCODED-COLOR",
      tier: "reflex",
      prop: "color",
      value: "  #ff00aa ",
      snippet: ".btn   {  color :   #ff00aa  }",
    };
    const kOrig = buildFindingKey(fOrig, repoDir);
    const kShifted = buildFindingKey(fShiftedAndFormatted, repoDir);
    assert.equal(kOrig, kShifted, "Line shift, path separator, and CSS formatting changes must keep identical key");
    // R14-gate-17: only Windows has "\\" as a separator. Elsewhere `src\\Button.tsx` is a file of its own, and a baseline entry for src/Button.tsx must not cover it.
    const asSlash = { file: "src/Button.tsx", ruleId: "dsaf/hardcoded-color", snippet: "x" };
    assert.equal(buildFindingKey({ ...asSlash, file: "src\\Button.tsx" }, repoDir) === buildFindingKey(asSlash, repoDir), sep === "\\");
    assert.ok(!kOrig.includes(":10") && !kOrig.includes(":84"), "Key must never embed line numbers");
    assert.ok(kOrig.startsWith("src/components/Button.tsx::dsaf/hardcoded-color::"));

    // Message-only fallback strips line refs without corrupting contrast ratios like 4.5:1
    const msgA = buildFindingKey({
      file: "DESIGN.md",
      line: 4,
      ruleId: "dsaf/design-md-contrast-fail",
      message: "DESIGN.md:4 contrast pair ink on canvas = 3.2:1 (< 4.5:1) at line 4",
    });
    const msgB = buildFindingKey({
      file: "DESIGN.md",
      line: 29,
      ruleId: "dsaf/design-md-contrast-fail",
      message: "DESIGN.md:29 contrast pair ink on canvas = 3.2:1 (< 4.5:1) at line 29",
    });
    assert.equal(msgA, msgB, "Line references in messages must be stripped cleanly");
    assert.ok(msgA.includes("3.2:1") && msgA.includes("4.5:1"), "Contrast ratios must remain intact");

    // 2. Runtime / Storybook / URL finding keys
    const rtStoryA = buildFindingKey({
      ruleId: "dsaf/runtime-contrast",
      component: "Button",
      storyId: "button--primary",
      line: 1,
    });
    const rtStoryB = buildFindingKey({
      ruleId: "dsaf/runtime-contrast",
      component: "Button",
      storyId: "button--primary",
      line: 99,
    });
    assert.equal(rtStoryA, "Button::button--primary::dsaf/runtime-contrast");
    assert.equal(rtStoryA, rtStoryB);

    const rtUrlLocal = buildFindingKey({
      ruleId: "dsaf/runtime-a11y",
      url: "http://localhost:3000/checkout/",
    });
    const rtUrlCi = buildFindingKey({
      ruleId: "dsaf/runtime-a11y",
      url: "http://127.0.0.1:4199/checkout",
    });
    assert.equal(rtUrlLocal, "/checkout::page::dsaf/runtime-a11y");
    assert.equal(rtUrlLocal, rtUrlCi, "Runtime URL keys must be host/port invariant");

    const rtRoute = buildFindingKey({
      ruleId: "dsaf/runtime-focus-obscured",
      route: "/settings/profile",
    });
    assert.equal(rtRoute, "/settings/profile::page::dsaf/runtime-focus-obscured");

    const rtStorybookUrl = buildFindingKey({
      ruleId: "dsaf/runtime-contrast",
      storyId: "button--primary",
      url: "http://localhost:6006/iframe.html?id=button--primary&viewMode=story",
    });
    assert.equal(rtStorybookUrl, "button::button--primary::dsaf/runtime-contrast");

    // 3. writeFindingBaseline & diffFindingsAgainstBaseline
    const baselinePath = join(repoDir, ".dsaf/baseline.json");
    const fToResolve = {
      file: "src/app.css",
      line: 1,
      ruleId: "dsaf/hardcoded-color",
      tier: "reflex",
      prop: "color",
      value: "#112233",
    };
    const written = writeFindingBaseline([fOrig, fToResolve], baselinePath, { repoRoot: repoDir });
    assert.equal(written.schema, BASELINE_SCHEMA_V2);
    assert.equal(written.engine_version, DIFF_VERSION);
    assert.equal(written.entries.length, 2);

    // Same findings shifted/reformatted -> passes with 0 new, 0 resolved
    const diffSame = diffFindingsAgainstBaseline([fShiftedAndFormatted, { ...fToResolve, line: 50 }], written, { repoRoot: repoDir });
    assert.equal(diffSame.schema, "dsaf-baseline-diff/1");
    assert.equal(diffSame.passed, true);
    assert.equal(diffSame.newCount, 0);
    assert.equal(diffSame.baselinedCount, 2);
    assert.equal(diffSame.resolvedCount, 0);

    // Fix fToResolve and add one genuinely new finding -> catches new + reports resolvedBaselineEntries
    const fNew = {
      file: "src/app.css",
      line: 12,
      ruleId: "dsaf/off-grid-spacing",
      tier: "reflex",
      prop: "margin",
      value: "13px",
    };
    const diffMixed = diffFindingsAgainstBaseline([fShiftedAndFormatted, fNew], written, { repoRoot: repoDir });
    assert.equal(diffMixed.passed, false);
    assert.equal(diffMixed.newCount, 1);
    assert.equal(diffMixed.newFindings[0].ruleId, "dsaf/off-grid-spacing");
    assert.equal(diffMixed.baselinedCount, 1);
    assert.equal(diffMixed.resolvedCount, 1);
    assert.equal(diffMixed.resolvedBaselineEntries[0].file, "src/app.css");

    // Adding a second occurrence with an identical key in the same file must still be caught as new
    const diffDupAdd = diffFindingsAgainstBaseline(
      [fShiftedAndFormatted, { ...fShiftedAndFormatted, line: 120 }, { ...fToResolve, line: 50 }],
      written,
      { repoRoot: repoDir }
    );
    assert.equal(diffDupAdd.passed, false);
    assert.equal(diffDupAdd.newCount, 1);
    assert.equal(diffDupAdd.baselinedCount, 2);

    // Reject symlinked --write-baseline path
    const symBaselineOut = join(repoDir, ".dsaf/sym-baseline.json");
    if (trySymlink(join(outsideDir, "secret.txt"), symBaselineOut, "file")) {
      assert.throws(() => writeFindingBaseline([fOrig], symBaselineOut, { repoRoot: repoDir }), /Refusing symlinked output path/);
    }

    // 4. CLI flags: --write-baseline, --finding-baseline, --fail-on-new, --json, --out
    const scriptPath = fileURLToPath(DIFF_MODULE_URL);
    const summaryJsonPath = join(w3Tmp, "audit-summary.json");
    writeFileSync(
      summaryJsonPath,
      JSON.stringify({
        schema: "dsaf-audit/1",
        target: repoDir,
        ciFindings: [fOrig, fToResolve],
      })
    );
    const cliBaselineOut = join(repoDir, ".dsaf/cli-baseline.json");
    const writeCliRes = spawnSync(
      process.execPath,
      [scriptPath, "--write-baseline", cliBaselineOut, "--findings", summaryJsonPath, "--repo-root", repoDir, "--json"],
      { encoding: "utf8" }
    );
    assert.equal(writeCliRes.status, 0, `--write-baseline CLI failed: ${writeCliRes.stderr}`);
    const parsedCliBaseline = JSON.parse(writeCliRes.stdout);
    assert.equal(parsedCliBaseline.schema, BASELINE_SCHEMA_V2);
    assert.equal(parsedCliBaseline.entries.length, 2);

    // Shifted findings pass with --fail-on-new
    const shiftedFindingsPath = join(w3Tmp, "shifted-active.json");
    writeFileSync(shiftedFindingsPath, JSON.stringify({ active: [fShiftedAndFormatted, { ...fToResolve, line: 90 }] }));
    const passCliRes = spawnSync(
      process.execPath,
      [scriptPath, "--finding-baseline", cliBaselineOut, "--findings", shiftedFindingsPath, "--repo-root", repoDir, "--fail-on-new", "--json"],
      { encoding: "utf8" }
    );
    assert.equal(passCliRes.status, 0, `--finding-baseline shifted pass failed: ${passCliRes.stderr}`);
    assert.equal(JSON.parse(passCliRes.stdout).passed, true);

    // New finding + resolved finding exits 1 under --fail-on-new and reports resolvedBaselineEntries
    const mixedFindingsPath = join(w3Tmp, "mixed-findings.json");
    const mdOutPath = join(w3Tmp, "baseline-diff.md");
    writeFileSync(mixedFindingsPath, JSON.stringify([fShiftedAndFormatted, fNew]));
    const failCliRes = spawnSync(
      process.execPath,
      [scriptPath, "--finding-baseline", cliBaselineOut, "--findings", mixedFindingsPath, "--repo-root", repoDir, "--fail-on-new", "--json"],
      { encoding: "utf8" }
    );
    assert.equal(failCliRes.status, 1, "--fail-on-new must exit 1 when newFindings.length > 0");
    const failParsed = JSON.parse(failCliRes.stdout);
    assert.equal(failParsed.passed, false);
    assert.equal(failParsed.newCount, 1);
    assert.equal(failParsed.resolvedCount, 1);
    assert.equal(failParsed.resolvedBaselineEntries.length, 1);

    const mdCliRes = spawnSync(
      process.execPath,
      [scriptPath, "--finding-baseline", cliBaselineOut, "--findings", mixedFindingsPath, "--repo-root", repoDir, "--out", mdOutPath],
      { encoding: "utf8" }
    );
    assert.equal(mdCliRes.status, 0, "Without --fail-on-new, --finding-baseline exits 0 and writes markdown --out");
    assert.match(readFileSync(mdOutPath, "utf8"), /Resolved Baseline Entries/);

    // `write <dir>` subcommand (used by `dsaf baseline write`) generates .dsaf/baseline.json out-of-the-box without --findings
    const writeSubRepo = join(w3Tmp, "write-sub-repo");
    mkdirSync(join(writeSubRepo, "src"), { recursive: true });
    writeFileSync(join(writeSubRepo, "package.json"), JSON.stringify({ name: "write-sub-app" }));
    writeFileSync(join(writeSubRepo, "src/app.css"), ".bad { color: #ff00aa; }\n");
    const writeSubOut = join(writeSubRepo, ".dsaf/custom-baseline.json");
    const writeSubCli = spawnSync(
      process.execPath,
      [scriptPath, "write", writeSubRepo, "--out", writeSubOut, "--json"],
      { encoding: "utf8" }
    );
    assert.equal(writeSubCli.status, 0, `write subcommand failed: ${writeSubCli.stderr}`);
    const writeSubDoc = JSON.parse(writeSubCli.stdout);
    assert.equal(writeSubDoc.schema, BASELINE_SCHEMA_V2);
    assert.ok(writeSubDoc.entries.some((e) => e.ruleId === "dsaf/hardcoded-color"), "write subcommand must capture repo findings automatically");
    assert.ok(existsSync(writeSubOut));

    // Invalid flag combinations exit 2
    assert.equal(
      spawnSync(process.execPath, [scriptPath, "--write-baseline", cliBaselineOut], { encoding: "utf8" }).status,
      2,
      "--write-baseline without --findings must exit 2"
    );
    assert.equal(
      spawnSync(process.execPath, [scriptPath, "--baseline", summaryJsonPath, "--current", summaryJsonPath, "--finding-baseline", cliBaselineOut], { encoding: "utf8" }).status,
      2,
      "Mixing scorecard and finding-baseline modes must exit 2"
    );

    // 5. Cryptographic SHA-256 receipts & containment
    const btnHash = computeFileReceipt(repoDir, "src/components/Button.tsx");
    const appHash = computeFileReceipt(repoDir, "src/app.css");
    assert.match(btnHash || "", /^sha256:[0-9a-f]{64}$/);
    if (appLinkOk) {
      const linkHash = computeFileReceipt(repoDir, "src/app-link.css");
      assert.equal(appHash, linkHash, "Intra-repo symlink must resolve cleanly");
    }
    assert.equal(computeFileReceipt(repoDir, "src/does-not-exist.css"), null);

    const vPass = verifyReceiptMap(repoDir, {
      "src/components/Button.tsx": btnHash,
      "src/app.css": appHash,
    });
    assert.equal(vPass.checked, 2);
    assert.equal(vPass.valid, true);
    assert.equal(vPass.changed.length, 0);
    assert.equal(vPass.missing.length, 0);
    assert.equal(vPass.malformed.length, 0);

    // Mutate file bytes -> triggers changed
    writeFileSync(join(repoDir, "src/app.css"), ".card { color: #112234; }\n");
    const vMixed = verifyReceiptMap(repoDir, {
      "src/components/Button.tsx": btnHash,
      "src/app.css": appHash,
      "src/missing.css": appHash,
      "src/components/Button.tsx:bad": "not-a-sha",
      ...(escapeFileOk ? { "src/escape-file.txt": btnHash } : {}),
    });
    assert.equal(vMixed.checked, escapeFileOk ? 5 : 4);
    assert.equal(vMixed.valid, false);
    assert.equal(vMixed.changed.length, 1);
    assert.equal(vMixed.changed[0].path, "src/app.css");
    assert.equal(vMixed.missing.length, 1);
    assert.equal(vMixed.missing[0].path, "src/missing.css");
    assert.equal(vMixed.malformed.length, escapeFileOk ? 2 : 1);

    // Path traversal & symlink escapes must throw in computeFileReceipt
    for (const badPath of [
      "/etc/passwd",
      "../outside/secret.txt",
      "src/../../outside/secret.txt",
      "C:\\Windows\\win.ini",
      ...(escapeFileOk ? ["src/escape-file.txt"] : []),
      ...(escapeDirOk ? ["src/escape-dir/leak.css", "src/escape-dir/nonexistent.css"] : []),
      ...(brokenEscapeOk ? ["src/broken-escape.css"] : []),
      ".",
      "",
    ]) {
      assert.throws(() => computeFileReceipt(repoDir, badPath), Error, `Must reject unsafe receipt path: ${JSON.stringify(badPath)}`);
    }
  } finally {
    rmSync(w3Tmp, { recursive: true, force: true });
  }

  // Wave 5: Cross-OS advisory ratchet tolerance (never tolerates Floor or blockers)
  {
    const rBase = makeDoc({ DS01: { score: 2, volatility: "DYNAMIC" }, DS02: { score: 2, volatility: "FIXED" } });
    const rDynCur = {
      ...makeDoc({ DS01: { score: 1, volatility: "DYNAMIC" }, DS02: { score: 2, volatility: "FIXED" } }),
      phases: { before: { total: 79.6, grade: "L4", hard_floor_blockers: [] } },
    };
    assert.equal(diffScorecards(rBase, rDynCur, "before").regressions.length, 1, "Strict default catches dynamic drop");
    const rTol = diffScorecards(rBase, rDynCur, "before", { crossOsRatchet: true });
    assert.equal(rTol.regressions.length, 0, "Cross-OS ratchet tolerates <= 0.5pt dynamic score jitter");
    assert.equal(rTol.toleratedRegressions.length, 1);

    const rFloorBlk = {
      ...rDynCur,
      phases: { before: { total: 79.6, grade: "L4", hard_floor_blockers: ["F-NEW"] } },
    };
    assert.ok(diffScorecards(rBase, rFloorBlk, "before", { crossOsRatchet: true }).regressions.length >= 1, "Floor blocker is never tolerated");

    const baseDoc = {
      schema: "dsaf-baseline/1",
      engine_version: DIFF_VERSION,
      entries: [],
    };
    const advNew = diffFindingsAgainstBaseline(
      [{ ruleId: "dsaf/hardcoded-color", tier: "reflex", file: "src/a.css", line: 1, message: "#112233" }],
      baseDoc,
      { crossOsRatchet: true, totalEvaluated: 100 }
    );
    assert.equal(advNew.passed, true, "1 non-floor jitter finding within newAllowed=2 passes cross-OS ratchet");
    const floorNew = diffFindingsAgainstBaseline(
      [{ ruleId: "dsaf/no-100vw", tier: "floor", file: "src/a.css", line: 1, message: "100vw" }],
      baseDoc,
      { crossOsRatchet: true, totalEvaluated: 100 }
    );
    assert.equal(floorNew.passed, false, "New Floor finding must NEVER be tolerated by ratchet");
  }

  // D6 baseline v2: snippet identity, moved detection, v1 compatibility, ratchet-only-down, prune, runtime selectors
  const d6Tmp = mkdtempSync(join(tmpdir(), "dsaf-diff-d6-"));
  try {
    assert.equal(normalizeSnippet("transition:all   0.3s   ease ;"), normalizeSnippet("transition: all .3s ease"));
    assert.equal(normalizeSnippet("color: #FF00AA;"), "color:#ff00aa");
    assert.equal(normalizeSnippet("margin: 0px 1.50em 0.0rem"), "margin:0 1.5em 0");
    assert.equal(normalizeSnippet("<div\n  style={{\n    color: '#123456',\n  }}\n>"), normalizeSnippet('<div style={{ color: "#123456" }}>'));
    assert.notEqual(normalizeSnippet("color: #ff00aa"), normalizeSnippet("color: #00ff00"));

    const repoA = join(d6Tmp, "a/repo");
    mkdirSync(join(repoA, "src"), { recursive: true });
    writeFileSync(join(repoA, "src/s.css"), ".card { transition: all 0.3s ease; }\n.badge { color: #ff00aa; }\n");
    writeFileSync(join(repoA, "src/App.tsx"), "export const A = () => (\n  <button type=\"button\"></button>\n);\n");
    const fT = { file: "src/s.css", line: 1, column: 9, ruleId: "dsaf/no-transition-all", tier: "reflex", message: "Disallowed `transition: all 0.3s ease`." };
    const fC = { file: "src/s.css", line: 2, column: 17, ruleId: "dsaf/hardcoded-color", tier: "reflex", message: "Hardcoded hex color `#ff00aa`." };
    const fB = { file: join(repoA, "src/App.tsx"), line: 2, column: 3, ruleId: "dsaf/a11y-button-name", tier: "floor", message: "`<button>` has no accessible name." };
    const d6Base = join(d6Tmp, "base.json");
    const d6Doc = writeFindingBaseline({ profile: "strict", ciFindings: [fT, fC, fB] }, d6Base, { repoRoot: repoA });
    assert.equal(d6Doc.schema, BASELINE_SCHEMA_V2);
    assert.equal(d6Doc.version, 2);
    assert.equal(d6Doc.profile, "strict");
    assert.deepEqual(d6Doc.summary, { total: 3, floor: 1, reflex: 2, finish: 0 });
    assert.deepEqual(d6Doc.entries.map((e) => `${e.file}|${e.ruleId}|${e.occurrence}`), [
      "src/App.tsx|dsaf/a11y-button-name|0",
      "src/s.css|dsaf/hardcoded-color|0",
      "src/s.css|dsaf/no-transition-all|0",
    ]);
    assert.ok(!readFileSync(d6Base, "utf8").includes(d6Tmp), "v2 baseline must not contain absolute paths");
    assert.ok(d6Doc.entries.every((e) => !("key" in e) && !("normalizedValue" in e) && /^s:[0-9a-f]{16}$/.test(e.snippetHash)));

    // D6 leftover: the baseline records what wrote it; a run with another minor version / profile / rule set warns once
    // on stderr and reports `baselineMismatch`, with the same counts and verdict; a baseline without the fields is silent.
    {
      assert.equal(d6Doc.ruleSet, effectiveRuleSet());
      assert.equal(effectiveRuleSet(), /^\d+\.\d+/.exec(DIFF_VERSION)[0]);
      assert.equal(effectiveRuleSet([2026, 11]), "2026.11");
      assert.equal(effectiveRuleSet([2026, 12, 1]), "2026.12");
      assert.equal(writeFindingBaseline({ profile: "strict", ruleSet: "2026.11", ciFindings: [fT] }, join(d6Tmp, "pinned.json"), { repoRoot: repoA }).ruleSet, "2026.11");
      assert.equal(d6Doc.engine_version, DIFF_VERSION);
      const stderrLines = [];
      const origError = console.error;
      console.error = (...a) => stderrLines.push(a.join(" "));
      try {
        const cur = [fT, fC, fB];
        const same = diffFindingsAgainstBaseline({ profile: "strict", ciFindings: cur }, d6Doc, { repoRoot: repoA });
        assert.equal("baselineMismatch" in same, false);
        const patch = DIFF_VERSION.replace(/^(\d+\.\d+)\..*$/, "$1.999");
        assert.equal(baselineMismatchOf({ ...d6Doc, engine_version: patch }, "strict"), null, "same major.minor is not a mismatch");
        const { profile: _p, ruleSet: _r, engine_version: _v, ...oldDoc } = d6Doc;
        assert.equal("baselineMismatch" in diffFindingsAgainstBaseline(cur, oldDoc, { repoRoot: repoA, profile: "wcag22-aa" }), false);
        assert.equal("baselineMismatch" in diffFindingsAgainstBaseline(cur, d6Doc, { repoRoot: repoA }), false, "run profile unknown");
        assert.deepEqual(stderrLines, [], "no warning without a mismatch or for a baseline without the fields");
        const other = diffFindingsAgainstBaseline(cur, { ...d6Doc, engine_version: "0.1.5" }, { repoRoot: repoA, profile: "wcag22-aa", ruleSet: "2026.11" });
        assert.deepEqual(other.baselineMismatch, {
          toolVersion: { baseline: "0.1.5", current: DIFF_VERSION },
          profile: { baseline: "strict", current: "wcag22-aa" },
          ruleSet: { baseline: effectiveRuleSet(), current: "2026.11" },
        });
        assert.equal(stderrLines.length, 1);
        assert.match(stderrLines[0], /Warning: the finding baseline was written with another DSAF version \(0\.1\.5; this run: .*gate profile \(strict; this run: wcag22-aa\), rule set/);
        const { baselineMismatch: _m, ...otherRest } = other;
        assert.deepEqual(otherRest, same, "a mismatch changes no count and no verdict");
      } finally {
        console.error = origError;
      }
    }

    // Same code in another checkout path, renamed dir + file, reflowed + respelled values, reworded messages (other engine): 0 new
    const repoB = join(d6Tmp, "b/elsewhere/checkout");
    mkdirSync(join(repoB, "app/ui"), { recursive: true });
    writeFileSync(join(repoB, "app/theme.css"), "\n\n.badge { color:#FF00AA }\n.card {\n  transition:\n    all\n    .3s\n    ease;\n}\n");
    writeFileSync(join(repoB, "app/ui/App.tsx"), "export const A = () => (\n  <button\n    type='button'\n  ></button>\n);\n");
    const curB = [
      { file: "app/theme.css", line: 5, column: 3, ruleId: "dsaf/no-transition-all", tier: "floor", message: "reworded by another engine" },
      { file: "app/theme.css", line: 3, column: 16, ruleId: "dsaf/hardcoded-color", tier: "reflex", message: "Hardcoded color outside token block" },
      { file: "app/ui/App.tsx", line: 2, column: 3, ruleId: "dsaf/a11y-button-name", tier: "floor", message: "button needs a name" },
    ];
    const d6Moved = diffFindingsAgainstBaseline(curB, d6Doc, { repoRoot: repoB });
    assert.equal(d6Moved.newCount, 0, `rename + reformat + reword must yield 0 new: ${JSON.stringify(d6Moved.newFindings)}`);
    assert.equal(d6Moved.movedCount, 3);
    assert.equal(d6Moved.resolvedCount, 0);
    assert.equal(d6Moved.baselinedCount, 3);
    assert.deepEqual(d6Moved.baselinedByTier, { total: 3, floor: 2, reflex: 1, finish: 0 }, "baselinedByTier uses the current tier");
    assert.deepEqual(d6Moved.movedFindings.map((m) => `${m.from}>${m.to}`).sort(), ["src/App.tsx>app/ui/App.tsx", "src/s.css>app/theme.css", "src/s.css>app/theme.css"]);
    assert.equal(d6Moved.passed, true);
    assert.match(renderBaselineDiffMarkdown(d6Moved), /Baselined by Tier \| Floor 2 /);

    {
      // Token rules reported every finding of a JSON token file on line 1 in earlier releases; now they report the token's
      // line. An entry written then (snippet of line 1) still matches the same finding at its real line in the same
      // file, one entry per finding; other rules, and findings beyond the baselined count, stay new.
      const tokRepo = join(d6Tmp, "tok/repo");
      mkdirSync(tokRepo, { recursive: true });
      writeFileSync(join(tokRepo, "tokens.json"), ["{", '  "color": {', '    "$type": "color",', '    "a": { "$value": "#12" },', '    "b": { "$value": "#13" },', '    "c": { "$value": "#14" },', '    "t": { "$value": "#777777" }', "  }", "}", ""].join("\r\n"));
      const tok = (ruleId, line, tier = "floor") => ({ file: "tokens.json", line, ruleId, tier, message: `${ruleId} at ${line}` });
      const oldDoc = writeFindingBaseline([tok("dsaf/dtcg-invalid-color", 1), tok("dsaf/dtcg-invalid-color", 1), tok("dsaf/dtcg-contrast-fail", 1), tok("dsaf/hardcoded-color", 1, "reflex")], join(d6Tmp, "tok-old.json"), { repoRoot: tokRepo });
      for (const e of oldDoc.entries) e.snippetHash = earlierHash("{");
      const now = [tok("dsaf/dtcg-invalid-color", 4), tok("dsaf/dtcg-invalid-color", 5), tok("dsaf/dtcg-contrast-fail", 7), tok("dsaf/dtcg-invalid-color", 6), tok("dsaf/hardcoded-color", 7, "reflex")];
      const tokDiff = diffFindingsAgainstBaseline(now, oldDoc, { repoRoot: tokRepo });
      assert.deepEqual(tokDiff.baselinedFindings.map((f) => `${f.ruleId}:${f.line}`), ["dsaf/dtcg-invalid-color:4", "dsaf/dtcg-invalid-color:5", "dsaf/dtcg-contrast-fail:7"]);
      assert.deepEqual(tokDiff.newFindings.map((f) => `${f.ruleId}:${f.line}`), ["dsaf/dtcg-invalid-color:6", "dsaf/hardcoded-color:7"], "a third finding and a non-token rule stay new");
      assert.equal(tokDiff.movedCount, 0);
      assert.equal(tokDiff.resolvedCount, 1, "the hardcoded-color entry is resolved");
      // Rewriting the baseline re-keys the entries on the real lines; the line-1 entry is then gone.
      const reDoc = writeFindingBaseline(now.slice(0, 3), join(d6Tmp, "tok-new.json"), { repoRoot: tokRepo });
      assert.equal(diffFindingsAgainstBaseline(now.slice(0, 3), reDoc, { repoRoot: tokRepo }).newCount, 0);
      assert.ok(reDoc.entries.every((e) => !("legacyHash" in e)), "the line-1 hash is never written");
    }

    // A different value on a new line, and a second identical occurrence, are both new
    writeFileSync(join(repoA, "src/s.css"), ".card { transition: all 0.3s ease; }\n.badge { color: #ff00aa; }\n.n { color: #00ff00; }\n.b2 { color: #ff00aa; }\n");
    const d6New = diffFindingsAgainstBaseline([fT, fC, fB, { ...fC, line: 3 }, { ...fC, line: 4 }], d6Doc, { repoRoot: repoA });
    assert.equal(d6New.newCount, 2);
    assert.deepEqual(d6New.newFindings.map((f) => f.line), [3, 4]);
    assert.equal(d6New.passed, false);

    // Ratchet only goes down: rewriting with an extra finding refuses (CLI exit 2) unless --allow-increase; shrinking is fine
    const d6Script = fileURLToPath(DIFF_MODULE_URL);
    const d6Grow = join(d6Tmp, "grow.json");
    writeFileSync(d6Grow, JSON.stringify({ target: repoA, ciFindings: [fT, fC, fB, { ...fC, line: 3 }] }));
    const d6Before = readFileSync(d6Base, "utf8");
    assert.throws(() => writeFindingBaseline([fT, fC, fB, { ...fC, line: 3 }], d6Base, { repoRoot: repoA }), /Refusing to grow finding baseline/);
    assert.throws(
      () => writeFindingBaseline([fT, fC, fB, { ...fC, file: "n" + String.fromCharCode(10) + "::error::F" + String.fromCharCode(27) + "[2J.css", line: 3 }], d6Base, { repoRoot: repoA }),
      (err) => /Refusing to grow finding baseline/.test(err.message) && err.message.includes("n\\x0a::error::F\\x1b[2J.css") && !/[\u0000-\u001f\u007f-\u009f]/.test(err.message),
      "a finding's file name is escaped in the ratchet error"
    );
    const d6GrowCli = spawnSync(process.execPath, [d6Script, "--write-baseline", d6Base, "--findings", d6Grow, "--repo-root", repoA], { encoding: "utf8" });
    assert.equal(d6GrowCli.status, 2, "growing a baseline must exit 2");
    assert.match(d6GrowCli.stderr, /--allow-increase/);
    assert.equal(readFileSync(d6Base, "utf8"), d6Before, "refused write must leave the baseline untouched");
    const d6Scratch = join(d6Tmp, "grow-base.json");
    writeFileSync(d6Scratch, d6Before);
    assert.equal(spawnSync(process.execPath, [d6Script, "--write-baseline", d6Scratch, "--findings", d6Grow, "--repo-root", repoA, "--allow-increase"], { encoding: "utf8" }).status, 0);
    assert.equal(JSON.parse(readFileSync(d6Scratch, "utf8")).entries.length, 4);
    assert.equal(writeFindingBaseline([fT, fB], d6Scratch, { repoRoot: repoA }).entries.length, 2, "shrinking never needs --allow-increase");

    // Deterministic bytes under SOURCE_DATE_EPOCH regardless of input order
    const d6Det = (list, name) =>
      spawnSync(process.execPath, [d6Script, "--write-baseline", join(d6Tmp, name), "--findings", list, "--repo-root", repoA], { encoding: "utf8", env: { ...process.env, SOURCE_DATE_EPOCH: "1700000000" } }).status;
    const d6Rev = join(d6Tmp, "rev.json");
    writeFileSync(d6Rev, JSON.stringify([fB, fC, fT]));
    writeFileSync(join(d6Tmp, "fwd.json"), JSON.stringify([fT, fC, fB]));
    assert.equal(d6Det(d6Rev, "det1.json"), 0);
    assert.equal(d6Det(join(d6Tmp, "fwd.json"), "det2.json"), 0);
    assert.equal(readFileSync(join(d6Tmp, "det1.json"), "utf8"), readFileSync(join(d6Tmp, "det2.json"), "utf8"));

    // Prune: drop resolved entries (here the colour is fixed), keep the rest, exit 0
    const d6PruneFindings = join(d6Tmp, "prune-findings.json");
    writeFileSync(d6PruneFindings, JSON.stringify({ ciFindings: [fT, fB] }));
    const d6PruneCli = spawnSync(process.execPath, [d6Script, "prune", repoA, "--finding-baseline", d6Base, "--findings", d6PruneFindings, "--json"], { encoding: "utf8" });
    assert.equal(d6PruneCli.status, 0, `prune failed: ${d6PruneCli.stderr}`);
    const d6Pruned = JSON.parse(d6PruneCli.stdout);
    assert.equal(d6Pruned.prunedCount, 1);
    assert.equal(d6Pruned.keptCount, 2);
    assert.equal(d6Pruned.prunedEntries[0].ruleId, "dsaf/hardcoded-color");
    assert.equal(JSON.parse(readFileSync(d6Base, "utf8")).entries.length, 2);
    assert.equal(spawnSync(process.execPath, [d6Script, "prune", repoA], { encoding: "utf8" }).status, 2, "prune without --finding-baseline must exit 2");

    // v1 baselines still read (old message identity), carry a rewrite notice, and can be rewritten in place as v2
    const d6V1Path = join(d6Tmp, "v1.json");
    const d6V1 = {
      schema: BASELINE_SCHEMA_V1,
      engine_version: "0.18.0",
      entries: [fT, fC, fB].map((f) => ({ key: buildFindingKey(f, repoA), ruleId: f.ruleId, tier: f.tier, file: "x" })),
    };
    writeFileSync(d6V1Path, JSON.stringify(d6V1));
    const d6V1Diff = diffFindingsAgainstBaseline([fT, fC, fB], d6V1, { repoRoot: repoA });
    assert.equal(d6V1Diff.newCount, 0);
    assert.equal(d6V1Diff.baselinedCount, 3);
    assert.equal(d6V1Diff.baselinedByTier.floor, 1);
    assert.equal(d6V1Diff.movedCount, 0);
    assert.equal(d6V1Diff.baselineSchema, BASELINE_SCHEMA_V1);
    assert.match(d6V1Diff.notice, /baseline write/);
    assert.equal(d6Moved.notice, undefined);
    assert.equal(writeFindingBaseline([fT, fC, fB], d6V1Path, { repoRoot: repoA }).schema, BASELINE_SCHEMA_V2, "v1 -> v2 rewrite of unchanged findings passes the ratchet");
    // The colour-distance label in messages changed from `ΔE=` to `ΔE_OK=`: a v1 entry written before the change matches the same finding
    // after; a different distance is still a different finding.
    const deF = (n, label) => ({ file: "src/a.css", line: 3, ruleId: "dsaf/hardcoded-color", tier: "reflex", message: `Hardcoded color #1d4ed9 (near --blue, ${label}=${n})` });
    const d6V1De = { schema: BASELINE_SCHEMA_V1, entries: [{ key: buildFindingKey(deF("0.0017", "ΔE"), repoA) }] };
    const d6DeSame = diffFindingsAgainstBaseline([deF("0.0017", "ΔE_OK")], d6V1De, { repoRoot: repoA });
    assert.equal(d6DeSame.newCount, 0, "v1 key with ΔE= matches the finding now labelled ΔE_OK=");
    assert.equal(d6DeSame.baselinedCount, 1);
    const d6DeOther = diffFindingsAgainstBaseline([deF("0.0021", "ΔE_OK")], d6V1De, { repoRoot: repoA });
    assert.equal(d6DeOther.newCount, 1, "a different distance does not match");
    assert.equal(d6DeOther.baselinedCount, 0);
    assert.equal(buildFindingKey(deF("0.0017", "ΔE_OK"), repoA).includes("ΔE_OK=0.0017"), true, "the key itself (and what gets written) is unchanged");
    assert.throws(() => diffFindingsAgainstBaseline([], { schema: BASELINE_SCHEMA_V2, entries: [{ ruleId: "x" }] }), /Invalid baseline entry at index 0/);
    assert.throws(() => diffFindingsAgainstBaseline([], { schema: "dsaf-baseline/9", entries: [] }), /Invalid finding baseline/);

    // Runtime findings: selector replaces the snippet; host/port and message never matter; on another route it is new
    const rt = (url, selector, message = "m") => ({ file: url, ruleId: "dsaf/runtime-contrast", tier: "floor", selector, message });
    const d6RtBase = writeFindingBaseline([rt("http://localhost:3000/checkout", "#pay > button"), { file: "runtime", ruleId: "dsaf/runtime-focus", selector: ".nav a" }], join(d6Tmp, "rt.json"));
    assert.deepEqual(d6RtBase.entries.map((e) => e.file).sort(), ["/checkout", "runtime"]);
    const d6Rt = diffFindingsAgainstBaseline(
      [rt("http://127.0.0.1:4199/checkout/", "#pay  >  button", "reworded"), { file: "runtime", ruleId: "dsaf/runtime-focus", selector: ".nav  a" }, rt("http://127.0.0.1:4199/checkout", "#other")],
      d6RtBase
    );
    assert.equal(d6Rt.newCount, 1);
    assert.equal(d6Rt.newFindings[0].selector, "#other");
    assert.equal(d6Rt.baselinedCount, 2);
    assert.deepEqual(((d) => [d.newCount, d.movedCount])(diffFindingsAgainstBaseline([rt("http://x/cart", "#pay > button")], d6RtBase)), [1, 0]);

    // Column-precise hash: two findings of one rule on one line; editing the first declaration must not re-key the second
    const repoC = join(d6Tmp, "c/repo");
    mkdirSync(join(repoC, "src"), { recursive: true });
    const colCss = (first, file = "src/m.css") => writeFileSync(join(repoC, file), `.a{color:${first}; background:#0f0}\n  margin: 0; color: #abc;\n`);
    const colF = (column, file = "src/m.css", line = 1) => ({ file, line, ...(column ? { column } : {}), ruleId: "dsaf/hardcoded-color", tier: "reflex", message: "m" });
    const counts = (d) => [d.baselinedCount, d.newCount, d.resolvedCount, d.movedCount];
    colCss("#f00");
    writeFileSync(join(repoC, "src/s.css"), ".x{}\n.badge { color: #ff00aa; }\n");
    const colBase = join(d6Tmp, "col.json");
    const colDoc = writeFindingBaseline([colF(10), colF(27), colF(16, "src/m.css", 2), colF(10, "src/s.css", 2)], colBase, { repoRoot: repoC });
    const colM = colDoc.entries.filter((e) => e.file === "src/m.css");
    assert.equal(new Set(colM.map((e) => e.snippetHash)).size, 3, "one hash for each declaration");
    // What earlier releases wrote: the hash of the line, and that of the declaration on a line with several of them.
    const earlierM = (first, precise = true) => [[first, `color:${first};background:#0f0`], ["#0f0", `color:${first};background:#0f0`], ["#abc", "margin:0;color:#abc"]].map(([value, line], i) => ({
      ruleId: "dsaf/hardcoded-color", tier: "reflex", file: "src/m.css", snippetHash: earlierHash(line), occurrence: i === 1 ? 1 : 0, ...(precise ? { preciseHash: earlierHash(`${i === 1 ? "background" : "color"}:${value}`) } : {}),
    }));
    const colEarlier = { ...colDoc, entries: [...earlierM("#f00"), colDoc.entries.find((e) => e.file === "src/s.css")] };
    const colLegacyDoc = { ...colEarlier, entries: [...earlierM("#f00", false), colDoc.entries.find((e) => e.file === "src/s.css")] }; // 0.19.0-alpha.1 and older
    const colCur = [colF(10), colF(27), colF(16, "src/m.css", 2)];
    for (const doc of [colDoc, colEarlier, colLegacyDoc]) assert.deepEqual(counts(diffFindingsAgainstBaseline(colCur, doc, { repoRoot: repoC })), [3, 0, 1, 0]);
    colCss("#00f");
    for (const doc of [colDoc, colEarlier]) {
      const colEdit = diffFindingsAgainstBaseline(colCur, doc, { repoRoot: repoC });
      assert.deepEqual(counts(colEdit), [2, 1, 2, 0], "edited declaration: 1 new + 1 resolved (+ the removed s.css entry); its line neighbour stays baselined");
      assert.equal(colEdit.newFindings[0].column, 10);
    }
    assert.deepEqual(counts(diffFindingsAgainstBaseline(colCur, colLegacyDoc, { repoRoot: repoC })), [1, 2, 3, 0], "a baseline without precise hashes matches by line hash, as before");
    assert.throws(() => writeFindingBaseline(colCur, colBase, { repoRoot: repoC }), /Refusing to grow finding baseline .*1 finding\(s\)/, "ratchet counts the one re-keyed finding");
    // renamed file + the same edit: the neighbour is found by its own hash under the new path -> moved
    colCss("#00f", "src/n.css");
    // while the old file still has the declaration, but no finding for it, nobody knows: new
    assert.deepEqual(counts(diffFindingsAgainstBaseline([colF(10, "src/n.css"), colF(27, "src/n.css")], colDoc, { repoRoot: repoC })), [0, 2, 4, 0]);
    rmSync(join(repoC, "src/m.css"));
    assert.deepEqual(counts(diffFindingsAgainstBaseline([colF(10, "src/n.css"), colF(27, "src/n.css")], colDoc, { repoRoot: repoC })), [1, 1, 3, 1]);
    // An entry of an earlier release answers in its own file, or for a file that is gone; never for a copy.
    colCss("#f00", "src/n.css");
    writeFileSync(join(repoC, "src/m.css"), ".a{}\n");
    const colAsMoved = [colF(10, "src/n.css"), colF(27, "src/n.css")];
    assert.deepEqual(counts(diffFindingsAgainstBaseline(colAsMoved, colEarlier, { repoRoot: repoC })), [0, 2, 4, 0]);
    rmSync(join(repoC, "src/m.css"));
    assert.deepEqual(counts(diffFindingsAgainstBaseline(colAsMoved, colEarlier, { repoRoot: repoC })), [2, 0, 2, 2]);
    colCss("#f00");

    // Round 1 audit regressions: profile/ruleSet forwarded on CLI --write-baseline/--finding-baseline & --ratchet-tolerance rejected outside scorecard diff
    const r1BaseIn = join(d6Tmp, "r1-findings.json");
    const r1BaseOut = join(d6Tmp, "r1-base.json");
    writeFileSync(r1BaseIn, JSON.stringify({ schema: "dsaf-audit/1", profile: "wcag22-aa", ruleSet: "2026.12", ciFindings: colCur }));
    const r1DiffSelf = fileURLToPath(DIFF_MODULE_URL);
    assert.equal(
      spawnSync(process.execPath, [r1DiffSelf, "--write-baseline", r1BaseOut, "--findings", r1BaseIn, "--profile", "strict", "--rule-set", "2026.12", "--json"], { encoding: "utf8" }).status,
      0
    );
    const r1Written = JSON.parse(readFileSync(r1BaseOut, "utf8"));
    assert.equal(r1Written.profile, "strict");
    assert.equal(r1Written.ruleSet, "2026.12");
    assert.equal(
      spawnSync(process.execPath, [r1DiffSelf, "--finding-baseline", r1BaseOut, "--findings", r1BaseIn, "--ratchet-tolerance", "1"], { encoding: "utf8" }).status,
      2,
      "--ratchet-tolerance in finding-baseline mode must exit 2"
    );
    assert.equal(
      spawnSync(process.execPath, [r1DiffSelf, "--write-baseline", join(d6Tmp, "badp.json"), "--findings", r1BaseIn, "--profile", "BOGUS_PROF"], { encoding: "utf8" }).status,
      2,
      "--profile BOGUS_PROF with --findings must exit 2"
    );
    assert.equal(
      spawnSync(process.execPath, [r1DiffSelf, "write", d6Tmp, "--findings", r1BaseIn, "--rule-set", "BAD_VER", "--out", join(d6Tmp, "badrs.json")], { encoding: "utf8" }).status,
      2,
      "--rule-set BAD_VER with --findings must exit 2"
    );

    // Round 4 security regressions: --write-baseline enforces repo containment before reading existing baseline and fallback root on array inputs
    const r4SecRepo = join(d6Tmp, "r4-sec-repo");
    const r4SecOut = join(d6Tmp, "r4-sec-outside");
    mkdirSync(r4SecRepo, { recursive: true });
    mkdirSync(r4SecOut, { recursive: true });
    const r4ExtBase = join(r4SecOut, "secret-base.json");
    writeFileSync(r4ExtBase, JSON.stringify({ schema: BASELINE_SCHEMA_V2, version: 2, entries: [{ ruleId: "dsaf/secret-leak", file: "secret.css", tier: "floor", snippetHash: "abcd", occurrence: 1 }] }));
    writeFileSync(join(r4SecRepo, "arr-findings.json"), JSON.stringify([{ ruleId: "dsaf/hardcoded-color", file: "a.css", line: 1, tier: "reflex", prop: "color", value: "#ff0000" }]));
    const r15ExtFindings = join(d6Tmp, "r15-ext-findings.json");
    writeFileSync(r15ExtFindings, JSON.stringify([{ ruleId: "dsaf/hardcoded-color", file: "a.css", line: 1, tier: "reflex", prop: "color", value: "#ff0000" }]));
    if (trySymlink(r4SecOut, join(r4SecRepo, "sym"), "dir")) {
      assert.throws(
        () => writeFindingBaseline([{ ruleId: "dsaf/new-secret", file: "a.css", line: 1 }], join(r4SecRepo, "sym/secret-base.json"), { repoRoot: r4SecRepo }),
        (err) => !String(err.message || "").includes("dsaf/new-secret") && /escapes|symlink/i.test(String(err.message || ""))
      );
      const r4CliRej = spawnSync(
        process.execPath,
        [r1DiffSelf, "--write-baseline", join(r4SecRepo, "sym/pwn.json"), "--findings", join(r4SecRepo, "arr-findings.json")],
        { encoding: "utf8" }
      );
      assert.equal(r4CliRej.status, 2, "--write-baseline via symlink on array findings without --repo-root must exit 2");
      assert.equal(existsSync(join(r4SecOut, "pwn.json")), false);
      // C-05: outside-repo --findings still enforces symlink containment on output git repo
      mkdirSync(join(r4SecRepo, ".git"), { recursive: true });
      const c05ExtWrite = spawnSync(
        process.execPath,
        [r1DiffSelf, "--write-baseline", join(r4SecRepo, "sym/pwn.json"), "--findings", r15ExtFindings],
        { encoding: "utf8" }
      );
      assert.equal(c05ExtWrite.status, 2, "C-05: --write-baseline via repo symlink must fail even when --findings is outside repo");
      assert.equal(existsSync(join(r4SecOut, "pwn.json")), false);
      const c05ExtDiffOut = spawnSync(
        process.execPath,
        [r1DiffSelf, "--finding-baseline", r1BaseOut, "--findings", r15ExtFindings, "--out", join(r4SecRepo, "sym/pwn-diff.md")],
        { encoding: "utf8" }
      );
      assert.equal(c05ExtDiffOut.status, 2, "C-05: --finding-baseline --out via repo symlink must fail even when --findings is outside repo");
      assert.equal(existsSync(join(r4SecOut, "pwn-diff.md")), false);
    }

    // R8-SEC-M1: loadSource must NEVER read host files when repoRoot is omitted (line-hash oracle defense)
    {
      const hostSecret = join(d6Tmp, "host-secret.css");
      writeFileSync(hostSecret, ".secret-class { color: #123456; }\n");
      const noRootBase = writeFindingBaseline(
        [{ ruleId: "dsaf/hardcoded-color", tier: "reflex", file: hostSecret, line: 1, value: "fallback-val" }],
        join(r4SecRepo, "no-root-base.json")
      );
      const expectedFallbackHash = "s:" + createHash("sha256").update("message\0fallback-val\0").digest("hex").slice(0, 16);
      assert.equal(noRootBase.entries[0].snippetHash, expectedFallbackHash, "R8-SEC-M1: buildV2Records without repoRoot must not read host files");

      // R9-SEC-M1: Untrusted parsedFindings.target must not supply repoRoot or outGuardRoot on CLI when --repo-root/--target omitted
      const victimDir = join(d6Tmp, "r9-victim");
      const attackerDir = join(d6Tmp, "r9-attacker");
      mkdirSync(victimDir, { recursive: true });
      mkdirSync(attackerDir, { recursive: true });
      writeFileSync(join(victimDir, "secret.css"), ".victim-token { color: #abcdef; }\n");
      const poisonFindings = join(attackerDir, "findings.json");
      writeFileSync(
        poisonFindings,
        JSON.stringify({
          target: victimDir,
          findings: [{ ruleId: "dsaf/hardcoded-color", tier: "reflex", file: "secret.css", line: 1, column: 17, value: "fallback-nonmatching" }],
        })
      );
      const cliNoRootRes = spawnSync(
        process.execPath,
        [r1DiffSelf, "--write-baseline", join(attackerDir, "b1.json"), "--findings", poisonFindings, "--json"],
        { encoding: "utf8" }
      );
      assert.equal(cliNoRootRes.status, 2, "R9-SEC-M1: untrusted findings.target must not be used as repoRoot, and the file is not in the current directory");
      assert.match(cliNoRootRes.stderr, /names secret\.css, which is not in the current directory/, "R9-SEC-M1");
      assert.equal(existsSync(join(attackerDir, "b1.json")), false, "R9-SEC-M1");
    }

    // R8-SEC-M2: Markdown renderers must escape HTML/links/@mentions/backticks in prose/notes/reasons
    {
      const injScoreDiffMd = renderDiffMarkdown({
        type: "system",
        baselineTotal: "10 <img src=x>",
        currentTotal: "9 [pwn](https://evil)",
        baselineGrade: "L1 @team",
        currentGrade: "L1 `code`",
        majorMismatch: false,
        improvements: [],
        regressions: [{ id: "DS01", pre: "2", post: "1", delta: -1, volatility: "FIXED", reason: "<script> [x](u) @ops `cmd`" }],
      });
      assert.doesNotMatch(injScoreDiffMd, /<img|<script>|\[pwn\]|\[x\]|@team|@ops|`cmd`/, "R8-SEC-M2: renderDiffMarkdown must prose-escape untrusted cells and reasons");

      const injBaseDiffMd = renderBaselineDiffMarkdown({
        passed: false,
        totalCurrent: 1,
        baselinedCount: 0,
        baselinedByTier: { floor: 0, reflex: 0, finish: 0 },
        movedCount: 0,
        newCount: 1,
        resolvedCount: 0,
        notice: "notice <svg/onload=1> [lnk](https://evil) @admin `code`",
        newFindings: [{ tier: "reflex", ruleId: "dsaf/hardcoded-color", file: "a.css", message: "bad <img src=x> [e](https://evil) @sec `hex`" }],
        resolvedBaselineEntries: [],
      });
      assert.doesNotMatch(injBaseDiffMd, /<svg|<img|\[lnk\]|\[e\]|@admin|@sec|`code`|`hex`/, "R8-SEC-M2: renderBaselineDiffMarkdown must prose-escape notice and message");

      // R18-ENG-L2: empty/whitespace --ratchet-tolerance must exit 2 instead of coercing to 0 (with valid dsaf-scores/2 fixtures)
      const emptyTolBase = join(d6Tmp, "empty-tol-base.json");
      const emptyTolCurr = join(d6Tmp, "empty-tol-curr.json");
      writeFileSync(emptyTolBase, JSON.stringify(makeDoc({ DS01: { score: 2, volatility: "DYNAMIC" } })));
      writeFileSync(emptyTolCurr, JSON.stringify(makeDoc({ DS01: { score: 2, volatility: "DYNAMIC" } })));
      for (const badTol of ["", "   "]) {
        const emptyTolRes = spawnSync(
          process.execPath,
          [r1DiffSelf, "--baseline", emptyTolBase, "--current", emptyTolCurr, "--ratchet-tolerance", badTol],
          { encoding: "utf8" }
        );
        assert.equal(emptyTolRes.status, 2, `R18-ENG-L2: --ratchet-tolerance ${JSON.stringify(badTol)} must exit 2`);
      }

      // C-15 & C-30: explicit ratchetTolerance overrides crossOsRatchet, null total disables score tolerance, --baseline=--help rejects cleanly
      {
        const c15Base = makeDoc({ DS01: { score: 2, volatility: "DYNAMIC" } });
        const c15Cur = makeDoc({ DS01: { score: 1, volatility: "DYNAMIC" } });
        c15Base.phases.before.total = 90;
        c15Cur.phases.before.total = 89.6;
        const c15Explicit = diffScorecards(c15Base, c15Cur, "before", { crossOsRatchet: true, ratchetTolerance: 0.1 });
        assert.equal(c15Explicit.ratchet.scoreTolerance, 0.1, "C-15: explicit ratchetTolerance must not be overridden by crossOsRatchet");
        assert.equal(c15Explicit.regressions.length, 1, "C-15: 0.4 drop exceeds explicit 0.1 tolerance");

        const c15NullCur = makeDoc({ DS01: { score: 1, volatility: "DYNAMIC" } });
        c15NullCur.phases.before.total = null;
        const c15NullRes = diffScorecards(c15Base, c15NullCur, "before", { crossOsRatchet: true });
        assert.equal(c15NullRes.regressions.length, 1, "C-15: null total must not allow scoreTolerance on DYNAMIC regressions");
        assert.equal(c15NullRes.ratchet.toleratedCount, 0);

        const c30Res = spawnSync(
          process.execPath,
          [r1DiffSelf, "--baseline=--help", "--current", emptyTolCurr],
          { encoding: "utf8" }
        );
        assert.equal(c30Res.status, 2, "C-30: --baseline=--help must exit 2");
        assert.match(c30Res.stderr, /^ERROR: Invalid --baseline path/, "C-30: --baseline flag-like path must use consistent ERROR prefix");
      }

      // R19-ENG-L3 + R19-SEC-L2: invalid/empty/nonexistent --repo-root exits 2 and >20 MB JSON files are rejected cleanly
      const r19FindingsPath = join(d6Tmp, "r19-findings.json");
      const r19BaselinePath = join(d6Tmp, "r19-baseline.json");
      writeFileSync(r19FindingsPath, JSON.stringify({ findings: [] }));
      for (const badRoot of ["", "   ", join(d6Tmp, "missing-repo-dir")]) {
        const badRootRes = spawnSync(
          process.execPath,
          [r1DiffSelf, "--write-baseline", r19BaselinePath, "--findings", r19FindingsPath, "--repo-root", badRoot],
          { encoding: "utf8" }
        );
        assert.equal(badRootRes.status, 2, `R19-ENG-L3: --repo-root ${JSON.stringify(badRoot)} must exit 2`);
      }
      const hugeJsonPath = join(d6Tmp, "r19-huge.json");
      writeFileSync(hugeJsonPath, `{"pad":"${"x".repeat(20_050_000)}"}`);
      assert.throws(
        () => loadScores(hugeJsonPath),
        /20 MB safety limit/i,
        "R19-SEC-L2: >20 MB scorecard must throw safety limit error"
      );
      assert.throws(
        () => readJsonFileStrict(hugeJsonPath, "--findings"),
        /20 MB safety limit/i,
        "R19-SEC-L2: >20 MB findings JSON must throw safety limit error"
      );

      // R20-ENG-L2: write without --findings validates --repo-root before spawning audit-pipeline
      const r20BadRepoDir = join(d6Tmp, "r20-bad-repo-empty");
      mkdirSync(r20BadRepoDir, { recursive: true });
      const r20BadRepoRes = spawnSync(
        process.execPath,
        [r1DiffSelf, "write", r20BadRepoDir, "--out", join(d6Tmp, "r20-out.json"), "--repo-root", join(d6Tmp, "missing-repo-root")],
        { encoding: "utf8" }
      );
      assert.equal(r20BadRepoRes.status, 2, "R20-ENG-L2: invalid --repo-root must exit 2 before running pipeline");

      // C2-20: writeFindingBaseline forwards guardRoots (rootDirs + outGitRoot) to writeValidatedOutputFile
      const c20GuardDir = join(d6Tmp, "c20-guard-root");
      const c20Out = join(d6Tmp, "c20-outside");
      mkdirSync(c20GuardDir, { recursive: true });
      mkdirSync(c20Out, { recursive: true });
      if (trySymlink(c20Out, join(c20GuardDir, "esc"), "dir")) {
        assert.throws(
          () => writeFindingBaseline({ findings: [] }, join(c20GuardDir, "esc/baseline.json"), { rootDirs: [c20GuardDir] }),
          /escapes|symlink/i,
          "C2-20: writeFindingBaseline must reject symlink escaping opts.rootDirs even when rootDir/repoRoot omitted"
        );
        assert.equal(existsSync(join(c20Out, "baseline.json")), false);
      }
      const c20SafePath = join(c20GuardDir, "sub/baseline.json");
      writeFindingBaseline({ findings: [] }, c20SafePath, { rootDirs: [c20GuardDir] });
      assert.equal(existsSync(c20SafePath), true, "C2-20 clean control: in-root writeFindingBaseline with rootDirs succeeds");

      // C3-10: CLI positional / flag / parseArgs errors escape ANSI and control chars on stderr
      const c310WriteDir = join(d6Tmp, "c3-10-write-dir");
      mkdirSync(c310WriteDir, { recursive: true });
      for (const args of [
        [`--bad\x1b[31mflag`],
        [`bad\x1b[31mpos\n::error::inj`],
        ["write", c310WriteDir, `extra\x1b[31mpos`],
        ["write", `--help\x1b[31m`],
        ["write", c310WriteDir, "--scope", `--help\x1b[31m`],
        ["--baseline", emptyTolBase, "--current", emptyTolCurr, "--phase", "bad\x1b[31mphase\n::error::inj"],
      ]) {
        const res = spawnSync(process.execPath, [r1DiffSelf, ...args], { encoding: "utf8" });
        assert.equal(res.status, 2, `C3-10: expected exit 2 for ${JSON.stringify(args)}`);
        assert.equal(res.stderr.includes("\x1b"), false, `C3-10: audit-diff stderr must escape ESC for ${JSON.stringify(args)}: ${res.stderr}`);
        assert.equal(res.stderr.includes("\n::error::"), false, "C3-10: audit-diff stderr must escape newlines");
      }

      // C5-01: UTF-8 BOM-prefixed scorecards, findings, and existing finding baselines (ratchet bypass prevention)
      {
        const c501Dir = join(d6Tmp, "c501-bom");
        mkdirSync(c501Dir, { recursive: true });
        writeFileSync(join(c501Dir, "a.css"), ".a { width: 100vw; }\n");
        const bomBase = join(c501Dir, "base.json");
        const bomCur = join(c501Dir, "cur.json");
        writeFileSync(bomBase, `\uFEFF${JSON.stringify(base)}`);
        writeFileSync(bomCur, `\uFEFF${JSON.stringify(improved)}`);
        const bomDiffCli = spawnSync(process.execPath, [r1DiffSelf, "--baseline", bomBase, "--current", bomCur, "--json"], { encoding: "utf8" });
        assert.equal(bomDiffCli.status, 0, `C5-01: BOM --baseline/--current must succeed: ${bomDiffCli.stderr}`);

        const bomRatchetOut = join(c501Dir, "finding-baseline.json");
        writeFileSync(
          bomRatchetOut,
          `\uFEFF${JSON.stringify({
            schema: BASELINE_SCHEMA_V2,
            version: 2,
            engine_version: DIFF_VERSION,
            totalEntries: 0,
            entries: [],
          })}`
        );
        const failFinding = { findings: [{ ruleId: "dsaf/no-100vw", tier: "floor", file: "a.css", line: 1 }] };
        assert.throws(
          () => writeFindingBaseline(failFinding, bomRatchetOut, { repoRoot: c501Dir }),
          /Refusing to grow finding baseline/i,
          "C5-01: UTF-8 BOM baseline must not bypass writeFindingBaseline no-grow ratchet"
        );
        const bomWriteCli = spawnSync(
          process.execPath,
          [r1DiffSelf, "write", c501Dir, "--out", bomRatchetOut],
          { encoding: "utf8" }
        );
        assert.equal(bomWriteCli.status, 2, "C5-01: CLI write over BOM baseline with new finding must exit 2");

        // Clean controls: empty findings pass against BOM baseline, and --allow-increase succeeds
        writeFindingBaseline({ findings: [] }, bomRatchetOut, { repoRoot: c501Dir });
        writeFindingBaseline(failFinding, bomRatchetOut, { repoRoot: c501Dir, allowIncrease: true });
        assert.equal(existsSync(bomRatchetOut), true);

        const bomBroken = join(c501Dir, "broken-bom.json");
        writeFileSync(bomBroken, "\uFEFF{broken");
        const bomBadCli = spawnSync(process.execPath, [r1DiffSelf, "--baseline", bomBroken, "--current", bomCur], { encoding: "utf8" });
        assert.equal(bomBadCli.status, 2, "C5-01 control: malformed BOM JSON must still exit 2");
      }

      // R14-release-11: the records of one large file take linear time, on many lines and on one line.
      for (const [label, eol, hasColumn = true] of [["lines", "\n"], ["one line", ""], ["one line, no columns", "", false]]) {
        assertGrowth(`R14-release-11: finding baseline, ${label}`, (n) => {
          const rule = `a{color:red;top:1px}${eol}`;
          writeFileSync(join(d6Tmp, "growth.css"), rule.repeat(n));
          const list = Array.from({ length: n }, (_, i) => ({ ruleId: "dsaf/named-color", tier: "reflex", file: "growth.css", line: eol ? i + 1 : 1, ...(hasColumn ? { column: (eol ? 0 : i * rule.length) + 4 } : { message: "Named color `red`" }) }));
          return () => assert.equal(buildV2Records(list, d6Tmp).filter((r) => r.unit === (hasColumn ? "color:red" : undefined) && r.earlier().length > 0).length, n);
        }, 2000, 16000);
      }
      assertGrowth("R14-release-11: matching equal findings", (n) => {
        const list = Array.from({ length: n }, () => ({ ruleId: "dsaf/named-color", tier: "reflex", file: "gone.css", line: 1, value: "red" }));
        const entries = buildV2Records(list, d6Tmp).map(({ finding: _finding, ...entry }) => entry);
        return () => assert.equal(diffFindingsAgainstBaseline(list, { schema: BASELINE_SCHEMA_V2, entries }, { repoRoot: d6Tmp }).baselinedCount, n);
      }, 4000, 32000);

      // C6-04: buildV2Records decodes UTF-16LE CRLF sources cleanly and skips binary sources safely
      {
        const c604Dir = join(d6Tmp, "c604-utf16");
        mkdirSync(c604Dir, { recursive: true });
        const cssBody = ".hero {\n  width: 100vw; color: #ff0000;\n}\n";
        const u8Css = join(c604Dir, "style.css");
        const u16Css = join(c604Dir, "style-u16.css");
        const binCss = join(c604Dir, "bin.css");
        writeFileSync(u8Css, cssBody, "utf8");
        writeFileSync(u16Css, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(cssBody.replace(/\n/g, "\r\n"), "utf16le")]));
        writeFileSync(binCss, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]));

        const u8Rec = buildV2Records([{ ruleId: "dsaf/no-100vw", tier: "floor", file: "style.css", line: 2, column: 3 }], c604Dir);
        const u16Rec = buildV2Records([{ ruleId: "dsaf/no-100vw", tier: "floor", file: "style-u16.css", line: 2, column: 3 }], c604Dir);
        assert.equal(u16Rec[0].snippetHash, u8Rec[0].snippetHash, "C6-04: UTF-16LE CRLF snippetHash must match UTF-8 LF");

        const basePath = join(c604Dir, "baseline-u16.json");
        writeFindingBaseline({ findings: [{ ruleId: "dsaf/no-100vw", tier: "floor", file: "style-u16.css", line: 2, column: 3 }] }, basePath, { repoRoot: c604Dir });
        writeFileSync(u16Css, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`/* shifted */\r\n${cssBody.replace(/\n/g, "\r\n")}`, "utf16le")]));
        const loadedBase = readJsonFileStrict(basePath);
        const diffShifted = diffFindingsAgainstBaseline(
          [{ ruleId: "dsaf/no-100vw", tier: "floor", file: "style-u16.css", line: 3, column: 3 }],
          loadedBase,
          { repoRoot: c604Dir }
        );
        assert.equal(diffShifted.newCount, 0, "C6-04: line-shifted UTF-16LE CRLF finding must match baseline");
        assert.equal(diffShifted.baselinedCount, 1);

        const binRec = buildV2Records([{ ruleId: "dsaf/no-100vw", tier: "floor", file: "bin.css", line: 1, value: "100vw" }], c604Dir);
        assert.equal(binRec.length, 1, "C6-04: binary source must fall back safely without throwing");
        assert.ok(binRec[0].snippetHash, "C6-04: binary source fallback still produces finding key");
      }

      // C8-08: UTF-16LE/BE scorecards, findings, and existing baseline ratchet fail-closed protection
      {
        const toLe = (s) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, "utf16le")]);
        const toBe = (s) => Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(s, "utf16le").swap16()]);
        const c808Dir = join(d6Tmp, "c808-utf16");
        mkdirSync(c808Dir, { recursive: true });
        writeFileSync(join(c808Dir, "a.css"), ".a { width: 100vw; }\n");

        const u16Base = join(c808Dir, "base-le.json");
        const u16Cur = join(c808Dir, "cur-be.json");
        writeFileSync(u16Base, toLe(JSON.stringify(base)));
        writeFileSync(u16Cur, toBe(JSON.stringify(improved)));
        const u16Diff = spawnSync(process.execPath, [r1DiffSelf, "--baseline", u16Base, "--current", u16Cur, "--json"], { encoding: "utf8" });
        assert.equal(u16Diff.status, 0, `C8-08: UTF-16LE/BE scorecards must succeed: ${u16Diff.stderr}`);

        const u16Fb = join(c808Dir, "fb-le.json");
        writeFileSync(
          u16Fb,
          toLe(
            JSON.stringify({
              schema: BASELINE_SCHEMA_V2,
              version: 2,
              engine_version: DIFF_VERSION,
              totalEntries: 0,
              entries: [],
            })
          )
        );
        const u16Find = join(c808Dir, "findings-be.json");
        const newF = { findings: [{ ruleId: "dsaf/no-100vw", tier: "floor", file: "a.css", line: 1 }] };
        writeFileSync(u16Find, toBe(JSON.stringify(newF)));
        assert.equal(
          spawnSync(process.execPath, [r1DiffSelf, "--finding-baseline", u16Fb, "--findings", u16Find, "--repo-root", c808Dir], { encoding: "utf8" }).status,
          0,
          "C8-08: UTF-16LE/BE --finding-baseline and --findings must decode cleanly"
        );
        assert.throws(
          () => writeFindingBaseline(newF, u16Fb, { repoRoot: c808Dir }),
          /Refusing to grow finding baseline/i,
          "C8-08: UTF-16LE BOM baseline must NOT bypass writeFindingBaseline no-grow ratchet"
        );
        assert.equal(
          spawnSync(process.execPath, [r1DiffSelf, "write", c808Dir, "--out", u16Fb], { encoding: "utf8" }).status,
          2,
          "C8-08: CLI write over UTF-16LE BOM baseline with new finding must exit 2"
        );

        const corruptFb = join(c808Dir, "corrupt-fb.json");
        writeFileSync(corruptFb, "{not-valid-json");
        assert.throws(
          () => writeFindingBaseline(newF, corruptFb, { repoRoot: c808Dir }),
          /corrupt existing baseline/i,
          "C8-08: corrupt non-empty baseline must fail closed when !allowIncrease"
        );
        const binFb = join(c808Dir, "bin-fb.json");
        writeFileSync(binFb, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]));
        assert.throws(
          () => writeFindingBaseline(newF, binFb, { repoRoot: c808Dir }),
          /undecodable/i,
          "C8-08: binary non-empty baseline must fail closed when !allowIncrease"
        );
        assert.equal(
          spawnSync(process.execPath, [r1DiffSelf, "--baseline", binFb, "--current", u16Cur], { encoding: "utf8" }).status,
          2,
          "C8-08 control: binary --baseline must exit 2"
        );
        writeFindingBaseline(newF, binFb, { repoRoot: c808Dir, allowIncrease: true });
        assert.equal(readJsonFileStrict(binFb).entries.length, 1, "C8-08 clean control: allowIncrease replaces binary baseline");
      }
    }
  } finally {
    rmSync(d6Tmp, { recursive: true, force: true });
  }

  // Audit r13-2 (#4): a non-string file is treated as "" (never "[object Object]"); a non-string ruleId is rejected.
  {
    const r13Dir = mkdtempSync(join(tmpdir(), "dsaf-r13-fileid-"));
    try {
      const r13Path = join(r13Dir, "baseline.json");
      const r13Doc = writeFindingBaseline([{ ruleId: "dsaf/x", file: {}, line: 1 }], r13Path, { repoRoot: r13Dir });
      assert.ok(r13Doc.entries.every((e) => !String(e.file).includes("[object")), `r13-2: object file must not key as [object Object]: ${JSON.stringify(r13Doc.entries)}`);
      assert.equal(buildFindingKey({ ruleId: "dsaf/x", file: {} }), buildFindingKey({ ruleId: "dsaf/x", file: "" }), "r13-2: non-string file keys like an empty file");
      assert.throws(() => buildFindingKey({ ruleId: 5, file: "a.css" }), /ruleId' must be a string/, "r13-2: numeric ruleId is rejected");
      assert.throws(() => writeFindingBaseline([{ ruleId: { a: 1 }, file: "a.css" }], join(r13Dir, "b2.json"), { repoRoot: r13Dir }), /must be a string/);
      assert.equal(buildFindingKey({ id: 7, file: "a.css" }).includes("::unknown::"), true, "r13-2 control: a numeric id fallback is ignored, not rejected");
    } finally {
      rmSync(r13Dir, { recursive: true, force: true });
    }
  }

  // R14-release-12: a file that the run did not analyse is no proof that its findings are fixed. The pipeline exits 1
  // for a Floor finding elsewhere, so the files block decides, not the exit code.
  {
    const dir = mkdtempSync(join(tmpdir(), "dsaf-r14-unanalysed-"));
    try {
      const script = fileURLToPath(DIFF_MODULE_URL);
      const env = { ...process.env, DSAF_OFFLINE: "1" };
      const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env });
      const put = (rel, text) => writeFileSync(join(dir, rel), text);
      const bl = join(dir, ".dsaf", "baseline.json");
      const filesIn = () => JSON.parse(readFileSync(bl, "utf8")).entries.map((e) => e.file);
      const img = '<img src="a.png">\n';
      const deep = `(${"<a b={".repeat(300)}1${"}/>".repeat(300)});\n`; // past the nesting limit of the scanner: a failed file
      mkdirSync(join(dir, "lib"));
      put("a.html", img);
      put("lib/b.jsx", `export const B = () => ${img}`);
      put("lib/c.jsx", `export const C = () => ${img}`);
      assert.equal(run("write", dir).status, 0);
      const full = readFileSync(bl, "utf8");
      assert.deepEqual(filesIn(), ["a.html", "lib/b.jsx", "lib/c.jsx"]);
      const prune = (...more) => run("prune", dir, "--finding-baseline", bl, ...more);

      // a failed file, next to a Floor finding (pipeline exit 1) and alone (pipeline exit 3)
      put("lib/b.jsx", `export const B = () => ${deep}`);
      put("lib/c.jsx", "export const C = 1;\n");
      for (const a of [img, "<p>ok</p>\n"]) {
        put("a.html", a);
        put(".dsaf/baseline.json", full);
        const w = run("write", dir);
        assert.equal(w.status, 3, `R14-release-12: write over an incomplete run exits 3: ${w.stderr}`);
        assert.match(w.stderr, /^ERROR: 1 file could not be analysed: lib\/b\.jsx \(too-deeply-nested/);
        assert.doesNotMatch(w.stderr, /"schema"|audit-pipeline failed/, "R14-release-12: plain text, not the JSON report");
        assert.equal(readFileSync(bl, "utf8"), full, "R14-release-12: the baseline is untouched");
        const p = prune();
        assert.equal(p.status, 3, `R14-release-12: prune over an incomplete run exits 3: ${p.stderr}`);
        assert.match(p.stdout, /Kept entries that this run did not judge: 1\./);
        assert.match(p.stderr, /lib\/b\.jsx \(too-deeply-nested/);
        assert.deepEqual(filesIn(), a === img ? ["a.html", "lib/b.jsx"] : ["lib/b.jsx"], "R14-release-12: resolved entries go, the unanalysed file's stay");
      }

      // skipped for size: stops the run unless the policy accepts it, and never loses the entries
      put("a.html", img);
      put("lib/b.jsx", `export const B = () => ${img}// ${"x".repeat(500)}\n`);
      for (const [cfg, wStatus, pStatus] of [[{ maxFileSize: 200 }, 3, 3], [{ maxFileSize: 200, failOnUnanalysed: false }, 0, 0]]) {
        put("dsaf.config.json", JSON.stringify(cfg));
        put(".dsaf/baseline.json", full);
        const w = run("write", dir);
        assert.equal(w.status, wStatus, w.stderr);
        if (wStatus) assert.match(w.stderr, /lib\/b\.jsx \(too-large .*"maxFileSize"/);
        assert.deepEqual(filesIn(), wStatus ? ["a.html", "lib/b.jsx", "lib/c.jsx"] : ["a.html", "lib/b.jsx"]);
        put(".dsaf/baseline.json", full);
        const p = prune("--json");
        assert.equal(p.status, pStatus, p.stderr);
        const res = JSON.parse(p.stdout);
        assert.deepEqual([res.prunedCount, res.keptCount, res.notAnalysedCount], [1, 2, 1]);
        assert.deepEqual(filesIn(), ["a.html", "lib/b.jsx"]);
      }
      rmSync(join(dir, "dsaf.config.json"));

      // --scope: the files outside it were not analysed either
      put(".dsaf/baseline.json", full);
      assert.equal(prune("--scope", "lib").status, 0);
      assert.deepEqual(filesIn(), ["a.html", "lib/b.jsx"], "R14-release-12: prune --scope keeps the entries outside the scope");

      // a report given with --findings is judged the same way; its lists stop at 200 files
      const report = join(dir, "report.json");
      const say = (files) => put("report.json", JSON.stringify({ files, ciFindings: { active: [] } }));
      say({ failedCount: 1, failed: [{ path: "lib/b.jsx", reason: "timeout (> 5 ms)" }] });
      put(".dsaf/baseline.json", full);
      assert.equal(run("write", dir, "--findings", report).status, 3);
      assert.equal(run("--write-baseline", bl, "--findings", report, "--repo-root", dir).status, 3);
      assert.equal(readFileSync(bl, "utf8"), full);
      say({ failedCount: 201, failed: [{ path: "zzz.html", reason: "timeout (> 5 ms)" }] });
      rmSync(join(dir, "lib", "c.jsx"));
      assert.equal(prune("--findings", report).status, 3);
      assert.deepEqual(filesIn(), ["a.html", "lib/b.jsx"], "R14-release-12: with a shortened list, entries of files that still exist stay");

      // control: a complete run still prunes
      say({ failedCount: 0, failed: [], skippedCount: 0, skipped: [] });
      const clean = prune("--findings", report, "--json");
      assert.equal(clean.status, 0);
      assert.equal("notAnalysedCount" in JSON.parse(clean.stdout), false);
      assert.deepEqual(filesIn(), []);

      // R14-gate-52: a cut or incomplete report never says "resolved" or PASS
      writeFileSync(bl, full);
      const compare = () => run("--finding-baseline", bl, "--findings", report, "--repo-root", dir, "--fail-on-new", "--json");
      const audit = (more, active = []) => put("report.json", JSON.stringify({ schema: "dsaf-audit/1", files: {}, ciGate: { waived: 0 }, ciFindings: active, ...more }));
      for (const [more, hint] of [
        [{ truncated: { total: 1200, included: 1000 } }, /1000 of 1200 findings.*--max-findings-in-summary 0/],
        [{ truncated: { total: 1, included: 1, lists: { waivedFindings: { total: 9, included: 5 } } } }, /5 of 9 waived findings.*--max-findings-in-summary 0/],
        [{ findingBaselineDiff: { scopeNew: true } }, /without --scope-new/],
      ]) {
        audit(more);
        for (const r of [compare(), run("write", dir, "--findings", report), prune("--findings", report), run("--write-baseline", bl, "--findings", report, "--repo-root", dir)]) {
          assert.equal(r.status, 2, `R14-gate-52: ${r.stderr}`);
          assert.match(r.stderr + r.stdout, hint, "R14-gate-52");
        }
      }
      audit({ truncated: { total: 1, included: 1, lists: { "tokens.warnings": { total: 9, included: 5 } } } });
      assert.equal(compare().status, 0, "R14-gate-52: control: only another list is cut");
      const tooLarge = { files: { skippedCount: 1, unjudgedCount: 1, skipped: [{ path: "a.html", reason: "too-large (9 bytes > 1)" }] } };
      audit(tooLarge);
      assert.equal(compare().status, 3, "R14-gate-52: a file that was not analysed");
      audit({ ...tooLarge, ciVerdict: { unanalysedPolicy: "off" } });
      const accepted = JSON.parse(compare().stdout);
      assert.deepEqual([accepted.passed, accepted.notJudgedEntries.map((e) => e.file), accepted.resolvedCount], [true, ["a.html"], 2], "R14-gate-52");
      // a report that has waived findings but does not list them (earlier releases): it cannot tell where they are
      audit({ ciGate: { waived: 1 } });
      assert.deepEqual([JSON.parse(compare().stdout)].map((d) => [d.resolvedCount, d.notJudgedCount]), [[1, 2]], "R14-gate-52: lib/c.jsx is gone, the others may be waived");
      assert.equal(full, readFileSync(bl, "utf8"));

      // R14-gate-53: write --scope over a shared baseline keeps the entries outside the scope, and the ratchet inside it
      put("lib/b.jsx", `export const B = () => ${img}`);
      assert.equal(run("write", dir, "--scope", "lib").status, 0);
      assert.deepEqual(filesIn(), ["a.html", "lib/b.jsx", "lib/c.jsx"], "R14-gate-53: lib/c.jsx is gone, but its element can be in a file outside the scope");
      assert.equal(run("write", dir).status, 0);
      assert.deepEqual(filesIn(), ["a.html", "lib/b.jsx"], "R14-gate-53");
      put("lib/new.jsx", `export const N = () => ${img}`);
      const grown = run("write", dir, "--scope", "lib");
      assert.equal(grown.status, 2, "R14-gate-53: the entry of a.html does not pay for a finding in the scope");
      assert.match(grown.stderr, /Refusing to grow/);
      assert.deepEqual(filesIn(), ["a.html", "lib/b.jsx"]);
      assert.equal(run("write", dir, "--scope", "lib", "--allow-increase").status, 0);
      assert.deepEqual(filesIn(), ["a.html", "lib/b.jsx", "lib/new.jsx"], "R14-gate-53");
      // control: a file split, a move inside the scope and a repeated write are no growth
      rmSync(join(dir, "lib", "new.jsx"));
      put("lib/moved.jsx", `export const M = () => ${img}`);
      assert.equal(run("write", dir, "--scope", "lib").status, 0);
      assert.equal(run("write", dir).status, 0);
      assert.deepEqual(filesIn(), ["a.html", "lib/b.jsx", "lib/moved.jsx"], "R14-gate-53");

      // R14-gate-54: a browser finding is identified by its page and element, not by line 1 of the page
      const page = "<!doctype html>\n<p class=old>a</p>\n";
      put("page.html", page);
      put("pay.html", page);
      const at = (file, selector, more) => ({ ruleId: "axe/color-contrast", tier: "floor", engine: "axe", file, line: 1, selector, message: "low contrast", ...more });
      const opened = (pages, list, more) => ({ schema: "dsaf-audit/1", files: {}, ciGate: { waived: 0 }, optionalChecks: [], runtime: { pages, options: ["chromium"], ...more }, ciFindings: list });
      const seenBefore = writeFindingBaseline(opened(["page.html"], [at("page.html", ".old")]), join(dir, "browser.json"), { repoRoot: dir });
      const news = (report, doc) => diffFindingsAgainstBaseline(report, doc, { repoRoot: dir, warnMismatch: false });
      const count = (d) => [d.newCount, d.baselinedCount, d.movedCount, d.resolvedCount, d.notJudgedCount ?? 0];
      const asBefore = opened(["page.html"], [at("page.html", ".old")]);
      const other = opened(["page.html"], [at("page.html", ".terms")]);
      const pay = opened(["pay.html"], [at("pay.html", ".old")]);
      assert.deepEqual([asBefore, other, pay].map((r) => count(news(r, seenBefore))), [[0, 1, 0, 0, 0], [1, 0, 0, 1, 0], [1, 0, 0, 0, 1]], "R14-gate-54");
      assert.deepEqual(count(news(opened(["page.html", "pay.html"], [at("pay.html", ".old")]), seenBefore)), [1, 0, 0, 1, 0], "R14-gate-54: the same element on another page is another finding");
      assert.deepEqual(count(news(opened([], []), seenBefore)), [0, 0, 0, 0, 1], "R14-gate-54: a run without a browser does not resolve it");
      // an entry of an earlier release: it matches on its own page only, and the result says so
      const oldDoc = { ...seenBefore, waived: undefined, entries: [{ ruleId: "axe/color-contrast", tier: "floor", file: "page.html", snippetHash: earlierHash("<!doctype html>"), occurrence: 0 }] };
      assert.deepEqual([asBefore, pay].map((r) => count(news(r, oldDoc))), [[0, 1, 0, 0, 0], [1, 0, 0, 0, 1]], "R14-gate-54: old entry");
      assert.match(news(asBefore, oldDoc).notice, /name the page but not the element/);
      assert.equal(count(news(opened(["page.html"], [at("page.html", ".old"), at("page.html", ".terms")]), oldDoc))[0], 1, "R14-gate-54: one old entry, one finding");
      assert.equal(news(asBefore, seenBefore).notice, undefined);

      // R14-gate-56: a check that the run did not make, a rule that is off, and a page the browser could not decide on: the
      // entry stays, and answers for nothing else.
      const probe = (label, more) => ({ ruleId: "dsaf/runtime-disabled-hover", tier: "floor", file: "page.html", line: 1, label, message: `Disabled control button("${label}") mutates paint.`, ...more });
      const zoomed = (label) => ({ ruleId: "dsaf/runtime-zoom-200-clip", tier: "floor", file: "page.html", line: 1, message: `200% zoom clipped text container '${label}'.` });
      for (const make of [probe, zoomed]) {
        const doc = writeFindingBaseline(opened(["page.html"], [make("Pay")]), join(dir, "label.json"), { repoRoot: dir, allowIncrease: true });
        assert.deepEqual([make("Pay"), make("Cancel")].map((f) => count(news(opened(["page.html"], [f]), doc))), [[0, 1, 0, 0, 0], [1, 0, 0, 1, 0]], "R14-gate-56: a probe names the element without a selector");
      }
      const zero = writeFindingBaseline(opened(["page.html"], [at("page.html", ".old")], { options: ["chromium", "zero-js"] }), join(dir, "zero.json"), { repoRoot: dir });
      const both = ["page.html", "pay.html"];
      for (const [more, isUnjudged] of [
        [{ options: ["chromium", "zero-js"] }, 0],
        [{ options: ["chromium"] }, 1],
        [{ options: ["firefox", "zero-js"] }, 1],
        [{ options: undefined }, 1],
        [{ options: ["chromium", "zero-js"], needsReview: [{ ruleId: "axe/*", file: "page.html", message: "axe-core did not run" }] }, 1],
        [{ options: ["chromium", "zero-js"], needsReview: [{ ruleId: "axe/*", file: "pay.html", message: "axe-core did not run" }] }, 0],
      ]) {
        const [fixed, copied] = [[], [at("pay.html", ".old")]].map((list) => news(opened(both, list, more), zero));
        assert.deepEqual([fixed.resolvedCount, fixed.notJudgedCount ?? 0, copied.newCount], [1 - isUnjudged, isUnjudged, 1], `R14-gate-56 ${JSON.stringify(more)}`);
      }

      put("DESIGN.md", "# x\n"), mkdirSync(join(dir, ".dsaf"), { recursive: true }), put(".dsaf/waivers.json", "{}"), put("a.css", ".a { left: 0; }\n");
      const f56 = (ruleId, file, more) => ({ ruleId, tier: "reflex", file, line: 1, message: "m", ...more });
      const ran = {
        designMd: { file: "DESIGN.md" },
        regressionDiff: { passed: true },
        findingBaselineDiff: { newCount: 0 },
        changedLines: { base: "main" },
        optionalChecks: ["report-unused-ignores", "rtl"],
        waivers: { waived: 0 },
        config: { customRules: ["acme/no-px"] },
      };
      const cases = {
        designMd: f56("dsaf/design-md-contrast-fail", "DESIGN.md"),
        regressionDiff: f56("dsaf/regression-detected", "audit-diff.md"),
        findingBaselineDiff: f56("dsaf/new-drift-finding", "a.css"),
        changedLines: f56("dsaf/policy-changed", ".dsaf/waivers.json"),
        optionalChecks: f56("dsaf/unused-ignore", "a.css"),
        waivers: f56("dsaf/waiver-expired", ".dsaf/waivers.json"),
        config: f56("acme/no-px", "a.css"),
      };
      const report56 = (more, list = []) => ({ schema: "dsaf-audit/1", files: {}, ciGate: { waived: 0 }, optionalChecks: [], ...more, ciFindings: list });
      const base56 = writeFindingBaseline(report56(ran, Object.values(cases)), join(dir, "asked.json"), { repoRoot: dir });
      assert.equal(news(report56(ran), base56).resolvedCount, 7, "R14-gate-56: control: the run made every check");
      assert.equal(news(report56({ ...ran, designMd: { file: "docs/DESIGN.md" } }), base56).notJudgedCount, 1, "R14-gate-56: another DESIGN.md");
      for (const [key, finding] of Object.entries(cases)) {
        const d = news(report56({ ...ran, [key]: key === "optionalChecks" ? [] : undefined }), base56);
        assert.deepEqual([d.resolvedCount, d.notJudgedEntries.map((e) => e.ruleId)], [6, [finding.ruleId]], `R14-gate-56 ${key}`);
      }
      // off in the config, a file scan of one tier (a profile can have moved the finding to another), and a report of an
      // earlier release that has a config but does not say what is off in it
      const color = f56("dsaf/hardcoded-color", "a.css");
      const colorBase = writeFindingBaseline(report56({}, [color]), join(dir, "color.json"), { repoRoot: dir });
      const hook = (tier) => ({ schema: "dsaf-hook/1", tier, files: {}, optionalChecks: [], waived: [], active: [] });
      for (const [report, judged] of [
        [report56({}), 1],
        [report56({ profile: "strict", ruleSet: "2026.12" }), 1],
        [report56({ config: { rulesOff: ["dsaf/hardcoded-color"] } }), 0],
        [report56({ config: { hash: "x" }, optionalChecks: undefined }), 0],
        [hook("all"), 0], // the token scan finds this rule too, and can find more
        [hook("floor"), 0],
        [{ schema: "dsaf-runtime/2", files: [{ file: "page.html" }], options: ["chromium"], findings: [] }, 0],
      ]) {
        const d = news(report, colorBase);
        assert.deepEqual([d.resolvedCount, d.notJudgedCount ?? 0], [judged, 1 - judged], `R14-gate-56 ${JSON.stringify(report)}`);
      }
      // write and prune keep them too
      put(".dsaf/baseline.json", JSON.stringify(base56));
      put("report.json", JSON.stringify(report56({})));
      assert.equal(JSON.parse(prune("--findings", report, "--json").stdout).notAnalysedCount, 7, "R14-gate-56: prune");
      assert.equal(run("write", dir, "--findings", report).status, 0);
      assert.equal(filesIn().length, 7, "R14-gate-56: write");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  {
    // R14-gate-68: what a finding of each rule is known by, in a finding baseline. For a new rule, decide what its finding is
    // about, and add it here and, when it is not a rule of the file or token scan, to KINDS in lib/finding-identity.mjs.
    const byKind = {
      token:
        "design-md-broken-ref design-md-contrast-fail design-md-duplicate-key design-md-invalid-color design-md-missing-primary design-md-orphan-token design-md-section-order design-md-token-like-ignored design-md-unquoted-hex dtcg-circular-ref dtcg-contrast-fail dtcg-contrast-possible dtcg-invalid-color dtcg-invalid-composite dtcg-invalid-dimension dtcg-invalid-font-weight dtcg-invalid-name dtcg-legacy-key dtcg-missing-type dtcg-type-mismatch dtcg-unresolved-ref token-cvd-indistinct token-grade-contrast token-skeleton-contrast token-syntax-contrast",
      place:
        "a11y-anchor-is-valid a11y-area-alt a11y-aria-allowed-attr a11y-aria-hidden-body a11y-aria-hidden-focus a11y-aria-props a11y-aria-required-attr a11y-aria-roles a11y-aria-valid-attr-value a11y-autocomplete-valid a11y-button-name a11y-click-events-have-key-events a11y-frame-title a11y-heading-has-content a11y-heading-order a11y-html-has-lang a11y-html-lang-valid a11y-image-alt a11y-interactive-supports-focus a11y-label a11y-landmark-unique a11y-link-name a11y-listitem a11y-media-has-caption a11y-meta-refresh a11y-meta-viewport a11y-mouse-events-have-key-events a11y-nested-interactive a11y-no-autofocus a11y-no-autoplay-audio a11y-no-distracting-elements a11y-no-duplicate-id a11y-object-alt a11y-positive-tabindex a11y-role-img-name a11y-select-name a11y-table-headers a11y-td-headers-attr css-proliferation deprecated-prop-used disabled-cursor focus-outline-keyboard-only hardcoded-color important-override motion-raw-timing named-color no-100vw no-autoplay-unmuted no-classname-clobber no-component-color-override no-dark-variant-override no-hidden-at-rest no-hover-on-disabled no-layout-transition no-outline-none-naked no-physical-properties no-spectral-tailwind-color no-transition-all no-unguarded-ime-keydown no-useless-hover off-grid-spacing off-scale-font-size off-scale-radius off-scale-spacing off-scale-z-index semantic-orphan-var shadow-part-drift style-object-color tailwind-arbitrary tailwind-theme-contract token-role-mismatch",
      comment:
        "floor-waiver-rejected unused-ignore waiver-malformed waiver-reason-weak",
      message:
        "new-drift-finding policy-changed provenance-stale registry-schema-invalid waiver-receipt-drift", // each with its reason in tests/rules/identity.mjs
      browser:
        "brand-drift-fail craft-accent-area-budget craft-all-caps-body craft-clipped-overflow craft-concentric-radius craft-control-rhythm craft-cramped-padding craft-edge-flush craft-gray-on-color craft-heading-orphan craft-heading-skip craft-justified-text craft-line-length craft-text-occlusion craft-tight-leading craft-tiny-text multipage-inconsistency runtime-broken-image runtime-check-failed runtime-contrast runtime-covered-text runtime-dark-light-patch runtime-diacritic-clip runtime-disabled-contrast runtime-disabled-cursor runtime-disabled-hover runtime-focus-leak runtime-focus-obscured runtime-focus-pixel-fail runtime-forced-colors runtime-interaction-fail runtime-invalid-disabled-distinction runtime-ios-input-zoom runtime-keyboard-trap runtime-label-in-name runtime-layout-clip runtime-modal-stack runtime-overflow runtime-pointer-cancellation runtime-reflow-400-overflow runtime-rtl runtime-screenshot-diff runtime-script-error runtime-shell-contract runtime-table-headers runtime-target-size runtime-text-spacing-clip runtime-theme-scope-leak runtime-wai-aria-fail runtime-wiring-diff runtime-zero-js-fail runtime-zoom-200-clip slop-ai-tell",
      project:
        "adoption-low story-coverage-gap",
      file:
        "a11y-document-title a11y-landmark-main bilingual-parity-gap bundle-gzip-budget ci-soft-skip component-parity-gap design-md-incomplete duplicate-animation-lib llms-txt-missing manifest-coverage-gap optional-peer-leak regression-detected rsc-barrel-use-client waiver-expired",
    };
    const listed = new Map(Object.entries(byKind).flatMap(([kind, ids]) => ids.split(" ").map((id) => [`dsaf/${id}`, kind])));
    for (const id of Object.keys(RULE_CATALOG)) assert.equal(identityOfRule(id)?.kind, listed.get(id) ?? "(not in the list)", `R14-gate-68: ${id}`);
    assert.deepEqual([...listed.keys()].filter((id) => !(id in RULE_CATALOG)), [], "R14-gate-68: only rules that exist");
    assert.equal(identityOfRule("dsaf/brand-new-rule"), undefined, "R14-gate-68: nobody has decided on it");
    assert.equal(identityOfRule("acme/no-px").kind, "place", "R14-gate-68: a custom rule is one of the file scan");
  }

  {
    // R14-gate-71: what formatters and minifiers rewrite, and what is another text.
    const pairs = [
      ["<div onClick={e => go(e)}>", "<div onClick={(e) => go(e)}>"],
      ["async x=>1", "async (x) => 1"],
      ['<img src={"/a.png"} />', "<img src='/a.png'>"],
      ["title='it\\'s'", 'title="it\'s"'],
      ["icon={ok && <b/>}", "icon={ok && (\n  <b />\n)}"],
      ["onClick={() => (a ? b : c)}", "onClick={()=>a?b:c}"],
      ["k={a&&b||c}", "k={(a && b) || c}"],
      ["f([a, b,], { c: 1, })", "f([a,b],{c:1})"],
      ["margin: 0.50EM 0px #AABBCC !IMPORTANT;", "margin:.5em 0 #abc!important"],
      ["a*(b+c)", "a*b+c", false],
      ["k={(a||b)&&c}", "k={a||b&&c}", false],
      ["k={(a?b:c)||d}", "k={a?b:c||d}", false],
      ["calc((1px + 2px) * 3)", "calc(1px + 2px * 3)", false],
      ["src={`/a.png`}", 'src="/a.png"', false],
      ["(a, b) => a", "(a) => a", false],
      ["f(a)(b)", "f(a, b)", false],
      ["margin: 13px", "margin: 1.3px", false],
    ];
    for (const [a, b, isSame = true] of pairs) assert.equal(normalizeUnit(a) === normalizeUnit(b), isSame, `R14-gate-71: ${a} | ${b}`);
    const about = (file, text, needle, more = {}) => {
      const lines = text.slice(0, text.indexOf(needle)).split("\n");
      return aboutOf(readSource(text, file), { ruleId: "dsaf/x", message: "m", line: lines.length, column: lines.at(-1).length + 1, ...more }, { kind: "place" });
    };
    // R14-gate-76: what stands at a path is for the names in the directories to say, whatever the disk takes for the same name.
    const disk = { "": { "Card.css": false, src: false, linked: true, "caf\u00e9.css": false }, src: { "x.css": true, "y.css": false } };
    const listed = (dir) => (dir === "locked" ? undefined : disk[dir] ? new Map(Object.entries(disk[dir])) : null);
    for (const [file, expected] of [
      ["Card.css", "file"], ["./Card.css", "file"], ["src/y.css", "file"], ["src", "file"], [".", "file"],
      ["card.css", null], ["Src/y.css", null], ["src/none.css", null], ["Card.css/x", null], ["cafe\u0301.css", null],
      ["src/x.css", "link"], ["linked/y.css", "link"],
    ]) assert.equal(standsAt(file, listed), expected, `R14-gate-76: ${file}`);
    assert.equal(standsAt("locked/x.css", (dir) => (dir ? listed(dir) : new Map([["locked", false]]))), undefined, "R14-gate-76: nobody can tell");
    // R14-gate-73: what carries styles is told by its name, so no separator that may be left out changes the identity.
    const separators = [
      ["css`", "`;"], ["styled.a`", "`;"], ["styled(A)`", "`;"], ['styled.a.attrs({ title: ":)" })`', "`;"], ["styled(A)\n  .attrs((p) => ({ a: [p] }))`", "`;"], ["styled.a<{ on: () => void }>`", "`;"],
      ["styled.a`${(p) => p.on && css`", "`}`;"], ["styled.a`gap: 8px; ${(p) => p.on && css`", "`} margin: 0`;"], ["createGlobalStyle`a { ", " }`;"], ["keyframes`from { ", " }`;"],
      ["<b css={`", "`}>a</b>;"], ["<b css={css`", "`}>a</b>;"], ["<style jsx>{`a { ", " }`}</style>;"], ["`", "`;"], ["`a { ", " }`;"], ['html`<a style="', '">a</a>`;'],
    ].map(([a, b]) => ["a.tsx", `export const A = ${a}`, b]);
    for (const [file, before, after] of [
      ...separators.map(([file, a, b]) => [a.includes("<b") || a.includes("<style") ? "a.jsx" : file, a, b]),
      ["a.html", '<a style="', '">a</a>\n'], ["a.vue", '<template><a style="', '">a</a></template>\n'], ["a.svelte", '<a style="', '">a</a>\n'], ["a.astro", '<a style="', '">a</a>\n'],
      ["a.html", "<style>a { ", " }</style>\n"], ["a.vue", "<style scoped>a { ", " }</style>\n"], ["a.svelte", "<style>a { ", " }</style>\n"], ["a.astro", "<style>a { ", " }</style>\n"],
      ["a.css", "a { ", " }\n"], ["a.scss", "a { &:focus { ", " } }\n"], ["a.less", "a { ", " }\n"],
    ]) for (const [d, needle] of [["outline: none", "outline"], ["color: #123456", "#123456"], ...(file.startsWith("a.") && !/[jt]sx$/.test(file) ? [["@apply p-[13px]", "p-["]] : [])]) {
      const [bare, short, long] = ["", ";", ";\n"].map((end) => about(file, `${before}${end.length > 1 ? "\n  " : ""}${d}${end}${after}`, needle)?.text);
      assert.ok(bare, `R14-gate-73 control: ${file} ${before}${d}`);
      assert.deepEqual([short, long], [bare, bare], `R14-gate-73: ${file} ${before}${d}${after}`);
    }
    for (const attribute of ["style", "sx"]) {
      const [a, b] = ["{ color: 'red', margin: 13 }", "{\n  color: \"red\",\n  margin: 13,\n}"].map((value) => about("a.jsx", `const A = () => <a ${attribute}={${value}}>a</a>`, "margin").text);
      assert.equal(a, b, `R14-gate-73: ${attribute}`);
    }
    // Other templates are text, and another text is another finding.
    assert.notEqual(about("a.js", "f(`Total: 1`);\n", "f(").text, about("a.js", "f(`Total: 2`);\n", "f(").text, "R14-gate-73: a text with a colon");
    assert.notEqual(about("a.js", "const a = styled.a`outline: none`;\n", "outline").text, about("a.js", "const a = styled.a`outline: 0`;\n", "outline").text, "R14-gate-73: another value");
    // The part under the column, and no answer without one: never the first part of the line.
    const jsx = "export const A = () => { return<div style={{ margin: 27 }} onClick={() => { go }}>a</div>; };\n";
    assert.equal(about("a.jsx", jsx, "27").unit, about("a.jsx", jsx, "<div").unit, "R14-gate-71: a number in an attribute");
    assert.match(about("a.jsx", jsx, "27").unit, /^<div style=/, "R14-gate-71: an element right behind return");
    assert.equal(about("a.html", '<div style="margin:0"><p style="margin:13px">a</p></div>\n', "13px").unit, "<p style=margin:13px>", "R14-gate-71: the element of the attribute");
    for (const [file, text, needle, more] of [
      ["a.css", ".a { left: 0; right: 0 }\n", "", { column: undefined }],
      ["a.css", ".a { left: 0; /* right: 0 */ }\n", "right"],
      ["a.css", ".a { left: 0 }\n", "", { column: 99 }],
      ["a.css", ".a { left: 0 }\n", "", { line: 9 }],
      ["a.js", "run(() => { go });\n", "go"],
    ]) assert.equal(about(file, text, needle, more), null, `R14-gate-71: nobody knows what is meant in ${text}`);
    assert.equal(about("a.css", "left: 0\n", "", { column: undefined }).unit, "left:0", "R14-gate-71: a line with one part needs no column");
    // Both tokens of a pair, its mode, and the token itself; the ratio is not part of it.
    const tokens = '{ "color": { "text": { "$value": "#777" }, "card": { "$value": "#ddd" } } }\n';
    const pair = (bg, mode, ratio) => aboutOf(readSource(tokens, "t.tokens.json"), { ruleId: "dsaf/dtcg-contrast-fail", line: 1, message: `DTCG contrast fail (${mode}): color.text on ${bg} = ${ratio}:1 (< 4.5:1)` }, identityOfRule("dsaf/dtcg-contrast-fail")).text;
    assert.equal(pair("color.card", "light", 2.1), pair("color.card", "light", 2.2), "R14-gate-71: a pair");
    assert.equal(new Set([pair("color.card", "light", 2), pair("color.panel", "light", 2), pair("color.card", "dark", 2)]).size, 3, "R14-gate-71: another token or another mode is another pair");
    assert.equal(pair("color.card", "default", 2), pair("color.card", "light", 2), "R14-gate-87: without a dark theme the light one is the default");
    // R14-agent-64: a `${mixin}` on a line of its own, and a tag with template code in it, is not a part of what stands beside it. An
    // entry from when it was one still answers for that code, for one finding.
    const dir = mkdtempSync(join(tmpdir(), "dsaf-r14-former-"));
    try {
      const naked = (row) => ({ ruleId: "dsaf/no-outline-none-naked", tier: "floor", file: "a.tsx", line: row, column: 3, message: "m" });
      const tsx = (...rows) => `const A = styled.a\`\n  ${rows.join("\n  ")}\n\`;\n`;
      const newIn = (text, list, doc) => {
        writeFileSync(join(dir, "a.tsx"), text);
        const { newCount, resolvedCount } = diffFindingsAgainstBaseline(list, doc, { repoRoot: dir, warnMismatch: false });
        return [newCount, resolvedCount];
      };
      const baselineOf = (text, list) => {
        writeFileSync(join(dir, "a.tsx"), text);
        return writeFindingBaseline(list, join(dir, "b.json"), { repoRoot: dir });
      };
      const [plain, mixed] = [tsx("outline: none;"), tsx("${size}", "outline: none;")];
      assert.deepEqual(newIn(mixed, [naked(3)], baselineOf(plain, [naked(2)])), [0, 0], "R14-agent-64: a mixin comes above it");
      const doc = baselineOf(mixed, [naked(3)]);
      const former = aboutOf(readSource(mixed, "a.tsx"), naked(3), identityOfRule("dsaf/no-outline-none-naked")).former;
      assert.match(former, /\$\{size\}outline:none$/, "R14-agent-64");
      const before = structuredClone(doc);
      const [entry] = before.entries;
      entry.snippetHash = `s:${createHash("sha256").update(former).digest("hex").slice(0, 16)}`;
      assert.deepEqual(newIn(mixed, [naked(3)], before), [0, 0], "R14-agent-64: the earlier entry");
      assert.deepEqual(newIn(tsx("${size}", "outline: none;", "${size}", "outline: none;"), [naked(3), naked(5)], before), [1, 0], "R14-agent-64: it answers once");
      assert.deepEqual(newIn(tsx("${size}", "outline: 0;"), [naked(3)], before), [1, 1], "R14-agent-64: another value");
      for (const [rows, at] of [[["outline: none;", "${size}", "outline: none;"], [2, 4]], [["${size}", "outline: none;", "outline: none;"], [3, 4]]]) {
        assert.deepEqual(newIn(tsx(...rows), at.map(naked), { ...before, entries: [entry, ...doc.entries] }), [0, 0], "R14-agent-64: each finding gets the entry that only it can have");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // Several findings of one rule can be about one file.
    for (const [rule, message] of [
      ["component-parity-gap", (name, rest) => `Component '${name}' has incomplete 5-way parity (missing: ${rest}).`],
      ["bilingual-parity-gap", (name, rest) => `Locale '${name}' is missing ${rest.length} translation key(s): ${rest}.`],
      ["ci-soft-skip", (name, rest) => `Skipped check '${name}': ${rest}`],
      ["waiver-expired", (name, rest) => `Waiver for 'dsaf/${name}' on a.css expired on 2026-01-01 (owner: web, ticket: T-1): ${rest.length} finding(s) gate again.`],
      ["design-md-incomplete", (name, rest) => `Agentic DESIGN.md completeness gap (Contract; 'contract' skips it): Missing ${name}: ${rest}.`],
      ["optional-peer-leak", (name, rest) => `Core entrypoint '${rest}' statically imports optional peerDependency '${name}'; isolate it.`],
    ]) {
      const text = (name, rest) => aboutOf(null, { ruleId: `dsaf/${rule}`, line: 1, message: message(name, rest) }, identityOfRule(`dsaf/${rule}`)).text;
      assert.equal(text("Card", "docs"), text("Card", "docs, story"), `R14-gate-71: ${rule}, the same subject`);
      assert.notEqual(text("Card", "docs"), text("Modal", "docs"), `R14-gate-71: ${rule}, another subject`);
    }
  }

  console.log("AUDIT_DIFF_SELF_TEST_PASSED (improvements + regression lock + override log + churn-proof baseline + sha256 receipts + ratchet)");
  return 0;
}
