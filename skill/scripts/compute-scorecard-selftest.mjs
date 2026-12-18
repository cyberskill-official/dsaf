/**
 * DSAF scorecard self-test suite (`node compute-scorecard.mjs --self-test`).
 *
 * Loaded on demand by `runSelfTest()` in compute-scorecard.mjs, so normal scorecard runs never parse this file.
 * Module internals arrive through one explicit object built in compute-scorecard.mjs; `SCORECARD_MODULE_URL` is
 * compute-scorecard.mjs's own `import.meta.url`, so every re-spawn below still runs compute-scorecard.mjs, not this file.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DSAF_VERSION } from "./version.mjs";

export function runSelfTest({
  SCORECARD_MODULE_URL,
  compute,
  ENGINE_VERSION,
  getSchema,
  renderMarkdown,
  ScorecardError,
  SYSTEM_VOLATILITY,
}) {
  // 1. Weights sum check
  for (const t of ["usability", "visual", "system"]) {
    const { presets } = getSchema(t);
    for (const [k, w] of Object.entries(presets)) {
      const s = Object.values(w).reduce((a, b) => a + b, 0);
      assert.ok(Math.abs(s - 100) < 1e-6, `${t}.${k} sums to ${s}`);
    }
  }

  // 2. Usability Dual-Track + Hard Floor + unrounded exact step math (10/6*2 == 3.33)
  const uBefore = {};
  for (let i = 1; i <= 18; i++) {
    const id = `U${String(i).padStart(2, "0")}`;
    if (i === 18) uBefore[id] = { score: 0, findings: ["F-01"] };
    else if (i === 17) uBefore[id] = { score: "N/A", reason: "Local utility" };
    else if (i === 2) uBefore[id] = { score: 0, findings: ["F-02"] };
    else uBefore[id] = { score: 2, findings: [] };
  }
  const uRes = compute({
    type: "usability",
    profile: "dev_b2b",
    finding_severities: { "F-01": "blocker", "F-02": "major" },
    hard_floor_blockers: { before: ["F-01"], after_track_a: [], after_track_b: [] },
    before: uBefore,
    after_track_a: { U18: { score: 2, findings: [] }, U02: { score: 2, findings: [] } },
  });
  assert.match(uRes.phases.before.grade, /Hard Floor Capped/);
  assert.equal(uRes.criterion_deltas.after_track_a.U02, 3.33);
  assert.equal(uRes.phases.after_track_a.total, 100);

  // 3. System 3-band prose-inflation cap & check_type normalization
  const sysBase = {};
  for (let i = 1; i <= 12; i++) sysBase[`DS${String(i).padStart(2, "0")}`] = { score: 2, findings: [], bands: { prose: 20, artifacts: 30, verification: 15 } };
  const sRes = compute({ type: "system", profile: "ds_core", before: sysBase });
  assert.equal(sRes.phases.before.total, 100);
  assert.match(sRes.phases.before.grade, /^L5/);
  assert.equal(sRes.criteria.before.DS01.check_type, "AUTO");
  assert.equal(sRes.criteria.before.DS09.check_type, "AUTO+MANUAL");
  assert.equal(sRes.criteria.before.DS11.check_type, "AUTO+MANUAL");

  assert.throws(() =>
    compute({
      type: "system",
      before: { ...sysBase, DS01: { score: 2, findings: [], bands: { prose: 35, artifacts: 0, verification: 0 } } },
    })
  );

  // 4. Reject deduction without finding ID & reject silently dropped finding
  assert.throws(() => compute({ type: "visual", before: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`V${String(i + 1).padStart(2, "0")}`, { score: 1, findings: [] }])) }));
  assert.throws(() =>
    compute({
      type: "visual",
      before: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`V${String(i + 1).padStart(2, "0")}`, i < 2 ? { score: 1, findings: ["V-09"] } : { score: 2, findings: [] }])),
      after_track_a: { V01: { score: 2, findings: [] } },
    })
  );

  // 5. 3-tier waiver enforcement & review provenance rendering
  const cleanVisualBefore = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`V${String(i + 1).padStart(2, "0")}`, { score: 2, findings: [] }]));
  assert.throws(() =>
    compute({
      type: "visual",
      before: cleanVisualBefore,
      waivers: [{ id: "dsaf/no-transition-all", tier: "floor", reason: "Legacy CSS library forces transition: all globally" }],
    })
  );
  const waivedRes = compute({
    type: "visual",
    before: cleanVisualBefore,
    waivers: [{ id: "dsaf/hardcoded-color", tier: "reflex", reason: "Partner co-brand SVG banner keeps locked external hex" }],
    review_provenance: { method: "single-context", reason: "no subagent runner exposed" },
  });
  assert.equal(waivedRes.waivers.length, 1);
  assert.match(renderMarkdown(waivedRes), /⚠️ DEGRADED: single-context/);

  // 6. Round 1 regressions: Floor waiver bypass with omitted/reflex tier, null before total Markdown, NaN bands, empty blocker, non-numeric custom weights
  assert.throws(() =>
    compute({
      type: "visual",
      before: cleanVisualBefore,
      waivers: [{ id: "dsaf/no-transition-all", reason: "Attempting floor waiver by omitting tier field" }],
    })
  );
  assert.throws(() =>
    compute({
      type: "visual",
      before: cleanVisualBefore,
      waivers: [{ id: "dsaf/no-transition-all", tier: "reflex", reason: "Attempting floor waiver disguised as reflex" }],
    })
  );
  const allNaVisual = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`V${String(i + 1).padStart(2, "0")}`, { score: "N/A", reason: "Baseline pending" }]));
  const naRes = compute({ type: "visual", before: allNaVisual, after_track_a: { V01: { score: 2, findings: [] } } });
  assert.match(renderMarkdown(naRes), /\*\*N\/A\*\*/);
  assert.throws(() =>
    compute({
      type: "system",
      before: { ...sysBase, DS01: { score: 2, findings: [], bands: { prose: "bad", artifacts: "none", verification: "none" } } },
    })
  );
  const wsBlocker = compute({ type: "visual", hard_floor_blockers: { before: ["  "] }, before: cleanVisualBefore });
  assert.doesNotMatch(wsBlocker.phases.before.grade, /Hard Floor Capped/);
  assert.throws(() => compute({ type: "system", custom_weights: { P1: 100, P2: null, P3: 0, P4: 0 }, before: sysBase }));
  assert.throws(() =>
    compute({
      type: "visual",
      before: cleanVisualBefore,
      waivers: [{ id: "DSAF/NO-TRANSITION-ALL", tier: "reflex", reason: "Attempting floor bypass with uppercase rule ID" }],
    })
  );

  // 7. Round 4 regressions: unresolved Hard Floor blockers carry forward or reject explicit empty override
  const blockerBefore = {
    ...cleanVisualBefore,
    V02: { score: 0, findings: ["F-01"] },
    V03: { score: 0, findings: ["F-02"] },
  };
  const carryRes = compute({
    type: "visual",
    before: blockerBefore,
    after_track_a: { V03: { score: 2, findings: [] } },
    finding_severities: { "F-01": "blocker", "F-02": "major" },
    hard_floor_blockers: { before: ["F-01"] },
  });
  assert.deepEqual(carryRes.phases.after_track_a.hard_floor_blockers, ["F-01"], "Omitted after_track_a blockers must carry forward unresolved F-01");
  assert.match(carryRes.phases.after_track_a.grade, /Hard Floor Capped/, "Carry-forward blocker must still cap grade");
  assert.throws(
    () =>
      compute({
        type: "visual",
        before: blockerBefore,
        after_track_a: { V03: { score: 2, findings: [] } },
        finding_severities: { "F-01": "blocker", "F-02": "major" },
        hard_floor_blockers: { before: ["F-01"], after_track_a: [] },
      }),
    /hard_floor_blockers omits unresolved baseline blocker/,
    "Explicit empty after_track_a blocker array with active F-01 must throw ScorecardError"
  );

  // 8. Round 5 regressions: hard_floor_blockers schema validation
  assert.throws(
    () => compute({ type: "visual", before: cleanVisualBefore, hard_floor_blockers: { before: "F-01" } }),
    ScorecardError,
    "String phase value in hard_floor_blockers must throw ScorecardError"
  );
  assert.throws(
    () => compute({ type: "visual", before: cleanVisualBefore, hard_floor_blockers: ["F-01"] }),
    ScorecardError,
    "Array hard_floor_blockers root must throw ScorecardError"
  );
  assert.throws(
    () => compute({ type: "visual", before: cleanVisualBefore, hard_floor_blockers: { before: ["F-01"], after_track_a: null } }),
    ScorecardError,
    "Non-array phase value in hard_floor_blockers must throw ScorecardError"
  );

  // 9. Round 6 regressions: strict string arrays for findings and new_findings
  const badFindingBefore = structuredClone(cleanVisualBefore);
  badFindingBefore.V01 = { score: 1, findings: [null] };
  assert.throws(
    () => compute({ type: "visual", before: badFindingBefore }),
    ScorecardError,
    "Non-string null item in entry.findings must throw ScorecardError"
  );
  assert.throws(
    () => compute({ type: "visual", before: cleanVisualBefore, new_findings: "F-01" }),
    ScorecardError,
    "Non-array truthy new_findings must throw ScorecardError"
  );

  // 10. Round 7 regressions: strict non-object/non-null validation for custom_weights & after_track_*
  assert.throws(
    () => compute({ type: "visual", before: cleanVisualBefore, after_track_a: true }),
    ScorecardError,
    "Boolean after_track_a must throw ScorecardError"
  );
  assert.throws(
    () => compute({ type: "visual", before: cleanVisualBefore, after_track_a: [] }),
    ScorecardError,
    "Array after_track_a must throw ScorecardError"
  );
  assert.throws(
    () => compute({ type: "visual", before: cleanVisualBefore, custom_weights: false }),
    ScorecardError,
    "Boolean custom_weights must throw ScorecardError"
  );

  // 11. Round 8 regressions: prototype profile / waiver id lookup hardening
  assert.throws(
    () => compute({ type: "visual", profile: "constructor", before: cleanVisualBefore }),
    /Unknown weight profile 'constructor'/,
    "Prototype property profile 'constructor' must fail cleanly with ScorecardError"
  );
  const r8ProtoWaiver = compute({
    type: "visual",
    before: cleanVisualBefore,
    waivers: [{ ruleId: "toString", tier: "reflex", reason: "Legacy third-party chart wrapper element requires custom override" }],
  });
  assert.equal(r8ProtoWaiver.waivers.length, 1);

  // 12. Round 10 regression (R10-A3-10): JSON '__proto__' key in finding_severities must enforce blocker constraint
  const protoSev = JSON.parse('{"__proto__": "blocker"}');
  const protoBlockerBefore = structuredClone(cleanVisualBefore);
  protoBlockerBefore.V01 = { score: 1, findings: ["__proto__"] };
  assert.throws(
    () => compute({ type: "visual", finding_severities: protoSev, before: protoBlockerBefore }),
    ScorecardError,
    "JSON '__proto__' blocker finding severity must enforce score === 0"
  );

  // 13. Round 20 regressions (R20-A3-L11, R20-A3-L12): canonical SYSTEM_VOLATILITY cannot be overridden & invalid CLI flag exits 2 cleanly
  const r20SysBefore = structuredClone(sysBase);
  r20SysBefore.DS01 = { score: 1, findings: ["D-1"], volatility: "DYNAMIC" };
  const r20SysRes = compute({ type: "system", before: r20SysBefore });
  assert.equal(r20SysRes.criteria.before.DS01.volatility, "FIXED", "Canonical SYSTEM_VOLATILITY[DS01] must stay FIXED");

  const scSelfPath = fileURLToPath(SCORECARD_MODULE_URL);
  assert.equal(spawnSync(process.execPath, [scSelfPath, "--unknown-flag"], { encoding: "utf8" }).status, 2);
  assert.equal(spawnSync(process.execPath, [scSelfPath, "--input", "   "], { encoding: "utf8" }).status, 2);
  assert.equal(spawnSync(process.execPath, [scSelfPath, "--input", "a.json", "--format", "bogus"], { encoding: "utf8" }).status, 2);
  const scTmpDir = mkdtempSync(`${tmpdir()}/dsaf-sc-test-`);
  try {
    assert.equal(spawnSync(process.execPath, [scSelfPath, "--input", `${scTmpDir}/missing.json`], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [scSelfPath, "--input", scTmpDir], { encoding: "utf8" }).status, 2);
  } finally {
    rmSync(scTmpDir, { recursive: true, force: true });
  }

  // 14. Round 26 regression (A4-M1): score=2 rejects blocker (even secondary_impact:true), major, moderate, and standalone secondary_impact
  for (const [label, patch] of [
    ["blocker+secondary", { score: 2, findings: ["F-BLK"], secondary_impact: true }],
    ["major", { score: 2, findings: ["F-MAJ"] }],
    ["moderate", { score: 2, findings: ["F-MOD"] }],
    ["secondary-only", { score: 2, findings: [], secondary_impact: true }],
  ]) {
    const r26Before = structuredClone(cleanVisualBefore);
    r26Before.V01 = patch;
    assert.throws(
      () =>
        compute({
          type: "visual",
          finding_severities: { "F-BLK": "blocker", "F-MAJ": "major", "F-MOD": "moderate", "F-MIN": "minor" },
          before: r26Before,
        }),
      ScorecardError,
      `score: 2 must reject ${label}`
    );
  }
  const r26OkBefore = structuredClone(cleanVisualBefore);
  r26OkBefore.V01 = { score: 2, findings: ["F-MIN"] };
  r26OkBefore.V02 = { score: 1, findings: ["F-BLK"], secondary_impact: true };
  assert.doesNotThrow(() =>
    compute({
      type: "visual",
      finding_severities: { "F-BLK": "blocker", "F-MIN": "minor" },
      before: r26OkBefore,
    })
  );

  // Round 27 (A4-L2): fractional custom_weights format accurately in Markdown
  const r27FracRes = compute({
    type: "system",
    custom_weights: { P1: 33.33, P2: 33.33, P3: 33.34, P4: 0 },
    before: sysBase,
  });
  const r27Md = renderMarkdown(r27FracRes);
  assert.ok(r27Md.includes("33.34%"), "Fractional custom_weights must render exact 33.34% weight");
  assert.ok(r27Md.includes("33.34 / 33.34 (100.0%)"), "Fractional custom_weights must not truncate denominator to 33");

  // Round 28 (A4-M1 derived Hard Floor blockers & A4-L3 renderMarkdown normalization edge cases)
  const r28U18Fail = compute({
    type: "usability",
    profile: "balanced",
    finding_severities: { "F-A11Y": "blocker" },
    before: {
      ...Object.fromEntries(getSchema("usability").pillars.flatMap(([, , cids]) => cids).map((c) => [c, { score: 2, findings: [] }])),
      U18: { score: 0, findings: ["F-A11Y"] },
    },
  });
  assert.deepEqual(r28U18Fail.phases.before.hard_floor_blockers, ["F-A11Y"], "R28 A4-M1: primary blocker on U18=0 must auto-enforce Hard Floor blocker");
  assert.match(r28U18Fail.phases.before.grade, /^Hard Floor Capped.*F-A11Y/);

  const uIds = getSchema("usability").pillars.flatMap(([, , cids]) => cids);
  const r28AllNaBefore = compute({
    type: "usability",
    profile: "balanced",
    before: Object.fromEntries(uIds.map((c) => [c, { score: "N/A", findings: [], reason: "Not applicable in empty baseline" }])),
    after_track_a: Object.fromEntries(uIds.map((c) => [c, { score: 2, findings: [] }])),
  });
  const r28AllNaMd = renderMarkdown(r28AllNaBefore);
  assert.ok(!r28AllNaMd.includes("norm from 0%"), "R28 A4-L3: all-N/A before phase must not render norm from 0%");

  const r28MixedAfterNorm = compute({
    type: "usability",
    profile: "balanced",
    before: Object.fromEntries(uIds.map((c) => [c, { score: 2, findings: [] }])),
    after_track_a: { ...Object.fromEntries(uIds.map((c) => [c, { score: 2, findings: [] }])), U18: { score: "N/A", findings: [], reason: "Excluded in track" } },
  });
  const r28MixedMd = renderMarkdown(r28MixedAfterNorm);
  assert.match(r28MixedMd, /norm from 85%/, "R28 A4-L3: after_track_a partial weight sum must show norm from 85%");

  // R29 regressions (A4-M1: secondary_impact=true forbidden on score 0; A4-L1: renderMarkdown table/inline escaping)
  assert.throws(
    () =>
      compute({
        type: "usability",
        profile: "balanced",
        finding_severities: { "F-A11Y": "blocker" },
        before: {
          ...Object.fromEntries(uIds.map((c) => [c, { score: 2, findings: [] }])),
          U18: { score: 0, findings: ["F-A11Y"], secondary_impact: true },
        },
      }),
    /cannot set 'secondary_impact: true' with score 0/,
    "R29 A4-M1: secondary_impact=true on score 0 must throw ScorecardError instead of bypassing Hard Floor capping"
  );
  const vIds = getSchema("visual").pillars.flatMap(([, , cids]) => cids);
  const r29PipeScore = compute({
    type: "visual",
    profile: "balanced",
    finding_severities: { "F-2 | pipe\nbreak": "blocker" },
    before: {
      ...Object.fromEntries(vIds.map((c) => [c, { score: 2, findings: [] }])),
      V05: { score: 0, findings: ["F-2 | pipe\nbreak"] },
    },
  });
  const r29PipeMd = renderMarkdown(r29PipeScore);
  const r29GradeLine = r29PipeMd.split("\n").find((ln) => ln.includes("**Grade / Maturity**"));
  assert.ok(r29GradeLine && r29GradeLine.includes("F-2 \\| pipe break"), "R29 A4-L1: blocker pipe and newline must be escaped on single Grade / Maturity row");

  // Round 33 (A4-M1 prose-only total <= 39.9 L1 cap, A4-M2 Hard Floor blocker -> N/A rejection, A4-L3 check_type & volatility validation)
  const sIds = getSchema("system").pillars.flatMap(([, , cids]) => cids);
  const r33ProseOnlySys = compute({
    type: "system",
    before: Object.fromEntries(
      sIds.map((c) => [c, { score: 1, findings: ["F-PROSE"], bands: { prose: 35, artifacts: 0, verification: 0 } }])
    ),
  });
  assert.equal(r33ProseOnlySys.phases.before.total, 39.9, "R33 A4-M1: prose-only system audit must cap total <= 39.9 (L1)");
  assert.equal(r33ProseOnlySys.phases.before.prose_only_capped, true);
  assert.match(r33ProseOnlySys.phases.before.grade, /^L1 —/);

  assert.throws(
    () =>
      compute({
        type: "usability",
        profile: "balanced",
        finding_severities: { "F-A11Y": "blocker" },
        before: {
          ...Object.fromEntries(uIds.map((c) => [c, { score: 2, findings: [] }])),
          U18: { score: 0, findings: ["F-A11Y"] },
        },
        after_track_a: { U18: { score: "N/A", findings: [], reason: "Attempted N/A waiver" } },
      }),
    ScorecardError,
    "R33 A4-M2: converting baseline Hard Floor blocker U18 to N/A must throw ScorecardError"
  );

  const r33BadVol = structuredClone(cleanVisualBefore);
  r33BadVol.V01 = { score: 2, findings: [], volatility: "sometimes" };
  assert.throws(() => compute({ type: "visual", before: r33BadVol }), ScorecardError, "R33 A4-L3: invalid volatility must throw");

  const r33BadCt = structuredClone(sysBase);
  r33BadCt.DS01 = { score: 2, findings: [], check_type: "MANUAL" };
  assert.throws(() => compute({ type: "system", before: r33BadCt }), ScorecardError, "R33 A4-L3: mismatched system check_type must throw");

  // Round 34 (A4-H1 unified Hard Floor blocker -> N/A refusal + A4-L2 custom_weights profile validation):
  const r34V11Before = structuredClone(cleanVisualBefore);
  r34V11Before.V11 = { score: 0, findings: ["F-OVF"] };
  assert.throws(
    () =>
      compute({
        type: "visual",
        before: r34V11Before,
        hard_floor_blockers: { before: ["F-OVF"] },
        after_track_a: { V11: { score: "N/A", findings: [], reason: "Excluded mobile viewport" } },
      }),
    ScorecardError,
    "R34 A4-H1: explicit baseline Hard Floor blocker on non-core criterion (V11) must reject N/A conversion even without finding_severities"
  );

  const r34U18SecBefore = Object.fromEntries(uIds.map((c) => [c, { score: 2, findings: [] }]));
  r34U18SecBefore.U18 = { score: 1, findings: ["F-BLK"], secondary_impact: true };
  assert.throws(
    () =>
      compute({
        type: "usability",
        finding_severities: { "F-BLK": "blocker" },
        hard_floor_blockers: { before: ["F-BLK"] },
        before: r34U18SecBefore,
        after_track_a: { U18: { score: "N/A", findings: [], reason: "Excluded in track" } },
      }),
    ScorecardError,
    "R34 A4-H1: secondary-impact score=1 Hard Floor blocker on U18 must reject N/A conversion"
  );

  // R59 #8: Hard Floor criterion linking a blocker with secondary_impact: true (score=1) still populates hard_floor_blockers and caps grade
  const r59U18SecBefore = Object.fromEntries(uIds.map((c) => [c, { score: 2, findings: [] }]));
  r59U18SecBefore.U18 = { score: 1, findings: ["F-BLK"], secondary_impact: true };
  const r59SecRes = compute({
    type: "usability",
    finding_severities: { "F-BLK": "blocker" },
    before: r59U18SecBefore,
  });
  assert.ok(r59SecRes.phases.before.hard_floor_blockers.includes("F-BLK"), "R59 #8: U18 score=1 blocker must be derived into hard_floor_blockers");
  assert.match(r59SecRes.phases.before.grade, /^Hard Floor Capped/, "R59 #8: U18 score=1 blocker must cap grade at Hard Floor Capped");

  assert.throws(
    () => compute({ type: "system", profile: { evil: 1 }, custom_weights: { P1: 100, P2: 0, P3: 0, P4: 0 }, before: sysBase }),
    ScorecardError,
    "R34 A4-L2: non-string profile with custom_weights must throw ScorecardError"
  );
  assert.throws(
    () => compute({ type: "system", profile: "   ", custom_weights: { P1: 100, P2: 0, P3: 0, P4: 0 }, before: sysBase }),
    ScorecardError,
    "R34 A4-L2: whitespace-only profile with custom_weights must throw ScorecardError"
  );
  const r34ProfTrim = compute({
    type: "system",
    profile: " my-profile ",
    custom_weights: { P1: 100, P2: 0, P3: 0, P4: 0 },
    before: sysBase,
  });
  assert.equal(r34ProfTrim.profile, "my-profile", "R34 A4-L2: valid custom_weights profile must trim cleanly");

  // Round 36 (R35-A4-M1 profile validation without custom_weights, R35-A4-L2 new_findings: null, R35-A4-L3 non-string reason):
  assert.throws(
    () => compute({ type: "visual", profile: ["balanced"], before: cleanVisualBefore }),
    ScorecardError,
    "R36 A4-M1: array profile without custom_weights must throw ScorecardError"
  );
  assert.equal(
    compute({ type: "visual", profile: " balanced ", before: cleanVisualBefore }).profile,
    "balanced",
    "R36 A4-M1: whitespace-padded string profile must trim cleanly"
  );
  assert.equal(
    compute({ type: "visual", before: cleanVisualBefore, new_findings: null }).type,
    "visual",
    "R36 A4-L2: new_findings: null must be accepted as omitted"
  );
  for (const badReason of [{}, false, 0]) {
    const badNa = structuredClone(cleanVisualBefore);
    badNa.V01 = { score: "N/A", reason: badReason };
    assert.throws(
      () => compute({ type: "visual", before: badNa }),
      ScorecardError,
      `R36 A4-L3: N/A reason ${JSON.stringify(badReason)} must throw ScorecardError`
    );
  }
  assert.throws(
    () =>
      compute({
        type: "visual",
        before: cleanVisualBefore,
        review_provenance: { method: "single-context", reason: {} },
      }),
    ScorecardError,
    "R36 A4-L3: non-string review_provenance.reason must throw ScorecardError"
  );

  // Round 39 (R38-A4-L1 non-string numeric criterion reason & waiver fields):
  for (const badVal of [false, {}, 42]) {
    const afterDropBadReason = structuredClone(cleanVisualBefore);
    delete afterDropBadReason.V01.findings;
    afterDropBadReason.V01 = { score: 2, findings: [], reason: badVal };
    assert.throws(
      () => compute({ type: "visual", before: cleanVisualBefore, after_track_a: afterDropBadReason }),
      ScorecardError,
      `R39 A4-L1: numeric criterion reason ${JSON.stringify(badVal)} must throw ScorecardError`
    );
    assert.throws(
      () =>
        compute({
          type: "visual",
          before: cleanVisualBefore,
          waivers: [{ id: "dsaf/important-override", tier: "reflex", reason: badVal }],
        }),
      ScorecardError,
      `R39 A4-L1: waiver reason ${JSON.stringify(badVal)} must throw ScorecardError`
    );
  }
  assert.throws(
    () =>
      compute({
        type: "visual",
        before: cleanVisualBefore,
        waivers: [{ id: "dsaf/important-override", tier: "reflex", reason: "Valid concrete waiver reason here", guard: {} }],
      }),
    ScorecardError,
    "R39 A4-L1: non-string waiver guard must throw ScorecardError"
  );

  // Round 40 (R39-A4-M1 Markdown backslash/CR/code-span, R39-A4-L1 strict coercions, R39-A4-L2 -0 normalization):
  // R8-SEC-M2: renderMarkdown must escape HTML/links/@mentions/backticks in provenance, grade, and warnings
  const r8InjMd = renderMarkdown({
    ...r40ProfMdInput(),
  });
  function r40ProfMdInput() {
    return {
      ...waivedRes,
      profile: "wcag22-aa",
      review_provenance: { method: "single-context", reason: "<img src=x> [bad](https://evil) @team `sh`" },
      naWarnings: [{ criterion: "U17 @owner <b/>" }],
      phases: {
        ...waivedRes.phases,
        before: { ...waivedRes.phases.before, grade: "Fail @sec [u](https://evil) <svg>" },
      },
    };
  }
  assert.doesNotMatch(r8InjMd, /<img|<svg|<b\/>|\[bad\]|\[u\]|@team|@owner|@sec|`sh`/, "R8-SEC-M2: renderMarkdown must prose-escape provenance, grades, and warnings");

  const r40ProfMd = renderMarkdown({
    ...waivedRes,
    profile: "dev``test\rname",
    phases: {
      ...waivedRes.phases,
      before: { ...waivedRes.phases.before, grade: "Grade\\|F\rLine2" },
    },
  });
  assert.ok(r40ProfMd.includes("```dev``test name```"), `Profile code span must use balanced backtick fence & strip CR: ${r40ProfMd.split("\n")[0]}`);
  const r40GradeLine = r40ProfMd.split("\n").find((l) => l.startsWith("| **Grade / Maturity**"));
  assert.ok(r40GradeLine && r40GradeLine.includes("Grade\\\\\\|F Line2") && !r40GradeLine.includes("\r"), "Grade cell must escape \\| and standalone CR");

  assert.throws(
    () => compute({ type: "visual", before: cleanVisualBefore, finding_severities: { "F-01": ["blocker"] } }),
    ScorecardError,
    "R40 A4-L1: array severity must throw ScorecardError"
  );
  const r40BadSec = structuredClone(cleanVisualBefore);
  r40BadSec.V01 = { score: 2, findings: [], secondary_impact: "false" };
  assert.throws(() => compute({ type: "visual", before: r40BadSec }), ScorecardError, "R40 A4-L1: string secondary_impact must throw ScorecardError");
  assert.throws(
    () =>
      compute({
        type: "visual",
        before: cleanVisualBefore,
        waivers: [{ id: "dsaf/important-override", tier: "   ", reason: "Concrete technical waiver reason" }],
      }),
    ScorecardError,
    "R40 A4-L1: whitespace-only waiver tier must throw ScorecardError"
  );
  assert.throws(
    () => compute({ type: "visual", before: cleanVisualBefore, review_provenance: { method: "dual-agent", agent_a: 123 } }),
    ScorecardError,
    "R40 A4-L1: non-string provenance agent_a must throw ScorecardError"
  );

  const r40NegZero = structuredClone(cleanVisualBefore);
  r40NegZero.V01 = { score: -0, findings: ["F-01"] };
  const r40TinyBefore = Object.fromEntries(
    uIds.map((c) => [c, c === "U01" || c === "U02" || c === "U03" ? { score: "N/A", reason: "N/A baseline" } : { score: 2, findings: [] }])
  );
  r40TinyBefore.U04 = { score: 1, findings: ["F-U"] };
  const r40NegDeltaRes = compute({
    type: "usability",
    profile: "balanced",
    before: r40TinyBefore,
    after_track_a: { U01: { score: 2, findings: [] }, U04: { score: 1, findings: ["F-U"] } },
  });
  for (const dVal of Object.values(r40NegDeltaRes.criterion_deltas.after_track_a)) {
    if (dVal === 0) assert.ok(Object.is(dVal, 0), "R40 A4-L2: zero criterion_deltas must normalize -0 to +0");
  }
  const r40NzRes = compute({ type: "visual", before: r40NegZero });
  assert.ok(Object.is(r40NzRes.criteria.before.V01.score, 0), "R40 A4-L2: normalized score must be +0 rather than -0");

  // Round 41 (R40-A4-L1 custom_weights & bands -0 normalization; R40-A4-L2 array entry rejection):
  const r41WeightRes = compute({
    type: "visual",
    custom_weights: { P1: 20, P2: 20, P3: 20, P4: 20, P5: 20, P6: -0 },
    before: cleanVisualBefore,
  });
  assert.ok(Object.is(r41WeightRes.weights.P6, 0), "R41 A4-L1: -0 in custom_weights must normalize to +0");
  assert.ok(Object.is(r41WeightRes.phases.before.pillars.find((p) => p.id === "P6").weight, 0));
  const r41ArrEntry = Object.assign([], { score: 1, findings: ["F-01"] });
  assert.throws(
    () => compute({ type: "visual", before: { ...cleanVisualBefore, V01: r41ArrEntry } }),
    /must be an object with 'score'/i,
    "R41 A4-L2: Array criterion entry with .score must be rejected"
  );
  const r41BandsZero = compute({
    type: "system",
    before: Object.fromEntries(
      Object.keys(sysBase).map((c) => [c, { score: 1, findings: ["F-01"], bands: { prose: -0, artifacts: 20, verification: -0 } }])
    ),
  });
  assert.ok(Object.is(r41BandsZero.criteria.before.DS01.bands.prose, 0), "R41 A4-L1: bands.prose -0 must normalize to +0");
  assert.ok(Object.is(r41BandsZero.criteria.before.DS01.bands.verification, 0), "R41 A4-L1: bands.verification -0 must normalize to +0");

  // Round 43 (R42-A4-L6 proseOnlyCapped only when score exceeds 39.9):
  const r43LowProse = compute({
    type: "system",
    before: Object.fromEntries(
      Object.keys(sysBase).map((c, idx) => [
        c,
        idx === 0
          ? { score: 1, findings: ["F-01"], bands: { prose: 20, artifacts: 0, verification: 0 } }
          : { score: 0, findings: ["F-01"], bands: { prose: 0, artifacts: 0, verification: 0 } },
      ])
    ),
  });
  assert.ok(r43LowProse.phases.before.total <= 39.9);
  assert.equal(r43LowProse.phases.before.prose_only_capped, undefined, "R43 A4-L6: score <= 39.9 must not be flagged prose_only_capped");

  // Round 46 (R45 A4-M2 partial omitted bands must not bypass 3-band validation / prose_only_capped):
  assert.throws(
    () =>
      compute({
        type: "system",
        before: Object.fromEntries(
          sIds.map((c, idx) => [
            c,
            idx < 11
              ? { score: 1, findings: ["F-PROSE"], bands: { prose: 40, artifacts: 0, verification: 0 } }
              : { score: 2, findings: [] },
          ])
        ),
      }),
    /score 2 without 3-band 'bands'/i,
    "R46 A4-M2: omitting bands on score=2 DS12 while siblings supply bands must throw"
  );
  const r46PartialOmitProse = compute({
    type: "system",
    before: Object.fromEntries(
      sIds.map((c, idx) => [
        c,
        idx < 11
          ? { score: 1, findings: ["F-PROSE"], bands: { prose: 40, artifacts: 0, verification: 0 } }
          : { score: 1, findings: ["F-PROSE"] },
      ])
    ),
  });
  assert.equal(r46PartialOmitProse.phases.before.prose_only_capped, true, "R46 A4-M2: omitting bands on score=1 DS12 must not disarm prose cap");
  assert.equal(r46PartialOmitProse.phases.before.total, 39.9);
  assert.match(r46PartialOmitProse.phases.before.grade, /^L1\b/);
  const r46ZeroOmitBands = compute({
    type: "system",
    before: Object.fromEntries(
      sIds.map((c, idx) => [
        c,
        idx < 11
          ? { score: 1, findings: ["F-PROSE"], bands: { prose: 40, artifacts: 0, verification: 0 } }
          : { score: 0, findings: ["F-PROSE"] },
      ])
    ),
  });
  assert.equal(r46ZeroOmitBands.phases.before.prose_only_capped, true, "R46 A4-M2: score=0 omitting bands stays allowed and prose cap triggers");

  // Round 47 (A4-H1 validate 3-band evidence AFTER merging after_track_a / after_track_b overrides):
  assert.throws(
    () =>
      compute({
        type: "system",
        before: Object.fromEntries(
          sIds.map((c, idx) => [
            c,
            idx === 0
              ? { score: 0, findings: ["F-01"] }
              : { score: 2, findings: [], bands: { prose: 20, artifacts: 30, verification: 15 } },
          ])
        ),
        after_track_a: {
          DS01: { score: 2, findings: [] },
        },
      }),
    /score 2 without 3-band 'bands'/i,
    "R47 A4-H1: after_track_a upgrade to score=2 without bands when merged must throw"
  );
  assert.throws(
    () =>
      compute({
        type: "system",
        before: Object.fromEntries(sIds.map((c) => [c, { score: 1, findings: ["F-01"] }])),
        after_track_a: {
          DS01: { score: 1, findings: ["F-01"], bands: { prose: 20, artifacts: 0, verification: 0 } },
        },
      }),
    /introduces 3-band 'bands'/i,
    "R47 A4-H1: after_track_a adding bands on one criterion when before had no bands must throw instead of falsely capping"
  );
  assert.throws(
    () =>
      compute({
        type: "system",
        before: Object.fromEntries(
          sIds.map((c, idx) => [c, idx === 0 ? { score: 1, findings: ["F-01"] } : { score: 2, findings: [] }])
        ),
        after_track_b: {
          DS01: { score: 1, findings: ["F-01"], bands: { prose: 20, artifacts: 0, verification: 0 } },
        },
      }),
    /score 2 without 3-band 'bands'/i,
    "R47 A4-H1: after_track_b introducing bands while merged score=2 lacks bands must throw"
  );

  // Round 52 (R52-A4-M4 score=0 criterion with bands must NOT trigger prose-only cap when positive entries omit bands):
  const r52ZeroBandsOnly = compute({
    type: "system",
    before: Object.fromEntries(
      sIds.map((c, idx) => [
        c,
        idx === 0
          ? { score: 0, findings: ["F-01"], bands: { prose: 0, artifacts: 0, verification: 0 } }
          : { score: 1, findings: ["F-01"] },
      ])
    ),
  });
  assert.equal(r52ZeroBandsOnly.phases.before.prose_only_capped, undefined, "R52 A4-M4: bands on score=0 alone must not cap positive criteria");
  assert.ok(r52ZeroBandsOnly.phases.before.total > 39.9, "R52 A4-M4: total must stay uncapped above 39.9");

  // Round 54 (R54 #12: score=0 bands in before must NOT satisfy beforeHasBands when after_track_a adds bands on upgraded criterion):
  assert.throws(
    () =>
      compute({
        type: "system",
        before: Object.fromEntries(
          sIds.map((c, idx) => [
            c,
            idx === 0
              ? { score: 0, findings: ["F-01"], bands: { prose: 0, artifacts: 0, verification: 0 } }
              : { score: 1, findings: ["F-01"] },
          ])
        ),
        after_track_a: {
          DS01: { score: 1, findings: ["F-01"], bands: { prose: 20, artifacts: 0, verification: 0 } },
        },
      }),
    /introduces 3-band 'bands'/i,
    "R54 #12: score=0 baseline bands must not bypass requireAllPositiveIfBands on after_track_a"
  );

  // Round 55 (#14: after_track_a / after_track_b omitting bands must NOT bypass 3-band validation / prose-only cap):
  assert.throws(
    () =>
      compute({
        type: "system",
        before: Object.fromEntries(
          sIds.map((c) => [c, { score: 1, findings: ["F-PROSE"], bands: { prose: 30, artifacts: 0, verification: 0 } }])
        ),
        after_track_a: Object.fromEntries(sIds.map((c) => [c, { score: 1, findings: ["F-PROSE"] }])),
      }),
    /omits 3-band 'bands'/i,
    "R55 #14: after_track_a dropping bands across all criteria must throw instead of bypassing 39.9 L1 cap"
  );
  assert.throws(
    () =>
      compute({
        type: "system",
        before: Object.fromEntries(
          sIds.map((c, idx) => [
            c,
            idx === 0
              ? { score: 1, findings: ["F-PROSE"], bands: { prose: 30, artifacts: 0, verification: 0 } }
              : { score: 0, findings: ["F-PROSE"] },
          ])
        ),
        after_track_a: {
          DS01: { score: 0, findings: ["F-PROSE"] },
          DS02: { score: 1, findings: ["F-PROSE"] },
        },
      }),
    /removes all 3-band 'bands'/i,
    "R55 #14: downgrading the sole banded criterion while promoting another without bands must throw"
  );

  // R57 A4-H1: pure score improvement on two prose-only phases below cap emits prose_only: true without false prose_only_capped
  const r57ProseBelowCap = compute({
    type: "system",
    before: Object.fromEntries(
      sIds.map((c, idx) => [
        c,
        { score: idx < 4 ? 1 : 0, findings: ["F-PROSE"], bands: { prose: 25, artifacts: 0, verification: 0 } },
      ])
    ),
    after_track_a: Object.fromEntries(
      sIds.map((c, idx) => [
        c,
        { score: idx < 6 ? 1 : 0, findings: ["F-PROSE"], bands: { prose: 25, artifacts: 0, verification: 0 } },
      ])
    ),
  });
  assert.equal(r57ProseBelowCap.phases.before.prose_only, true, "R57 A4-H1: before below cap must record prose_only: true");
  assert.equal(r57ProseBelowCap.phases.before.prose_only_capped, undefined, "R57 A4-H1: before below cap must not set prose_only_capped");
  assert.equal(r57ProseBelowCap.phases.after_track_a.prose_only, true, "R57 A4-H1: after below cap must record prose_only: true");

  // Round 68 (#5 score=0 baseline bands with unbanded score=1 criteria + unbanded after_track_a must NOT falsely throw):
  const r68UnbandedFollowUp = compute({
    type: "system",
    before: Object.fromEntries(
      sIds.map((c, idx) => [
        c,
        idx === 0
          ? { score: 0, findings: ["F-01"], bands: { prose: 0, artifacts: 0, verification: 0 } }
          : { score: 1, findings: ["F-01"] },
      ])
    ),
    after_track_a: {
      DS02: { score: 1, findings: ["F-01"], reason: "re-verified without bands" },
    },
  });
  assert.ok(r68UnbandedFollowUp.phases.after_track_a.total > 39.9, "R68 #5: unbanded after_track_a on baseline with score=0 bands must compute cleanly");

  // Round 159: hard_floor_blockers must enforce disqualifying score=2 and secondary_impact rules even without finding_severities
  const r159BaseCriteria = Object.fromEntries(uIds.map((c) => [c, { score: 2, findings: [] }]));
  assert.throws(
    () =>
      compute({
        type: "usability",
        hard_floor_blockers: { before: ["HF-1"] },
        before: { ...r159BaseCriteria, U01: { score: 2, findings: ["HF-1"] } },
      }),
    /disqualifying.*HF-1\(blocker\)/,
    "R159: hard_floor_blockers ID linked to score=2 must be rejected"
  );
  assert.throws(
    () =>
      compute({
        type: "usability",
        hard_floor_blockers: { before: ["HF-1"] },
        before: { ...r159BaseCriteria, U01: { score: 1, findings: ["HF-1"] } },
      }),
    /links Blocker HF-1.*secondary_impact/,
    "R159: hard_floor_blockers ID linked to score=1 without secondary_impact must be rejected"
  );
  const r159SecondaryOk = compute({
    type: "usability",
    hard_floor_blockers: { before: ["HF-1"] },
    before: { ...r159BaseCriteria, U01: { score: 1, secondary_impact: true, findings: ["HF-1"] } },
  });
  assert.equal(r159SecondaryOk.phases.before.hard_floor_blockers.length, 1);
  assert.throws(
    () =>
      compute({
        type: "usability",
        hard_floor_blockers: { before: ["HF-1"] },
        before: { ...r159BaseCriteria, U01: { score: 0, findings: ["HF-1"] } },
        after_track_a: { U01: { score: 2, findings: ["HF-1"] } },
      }),
    /disqualifying.*HF-1\(blocker\)/,
    "R159: after_track_a linking inherited hard_floor_blocker at score=2 must be rejected"
  );

  // FR5 Mandatory N/A Ownership (--strict-na, na_justifications, naWarnings, prototype-pollution guard)
  assert.equal(ENGINE_VERSION, DSAF_VERSION);
  assert.ok(Array.isArray(uRes.naWarnings) && uRes.naWarnings.some((w) => w.criterion === "U17"), "Non-strict N/A without na_justifications must record naWarnings");
  assert.throws(
    () =>
      compute(
        {
          type: "usability",
          profile: "dev_b2b",
          finding_severities: { "F-01": "blocker", "F-02": "major" },
          hard_floor_blockers: { before: ["F-01"], after_track_a: [], after_track_b: [] },
          before: uBefore,
          after_track_a: { U18: { score: 2, findings: [] }, U02: { score: 2, findings: [] } },
        },
        { strictNa: true }
      ),
    ScorecardError,
    "FR5: strictNa must reject N/A without na_justifications owner + verifiedBy"
  );
  for (const [badLabel, badJust] of [
    ["boilerplate reason", { reason: "not applicable", owner: "Product Lead", verifiedBy: "QA Lead" }],
    ["short reason", { reason: "too short", owner: "Product Lead", verifiedBy: "QA Lead" }],
    ["boilerplate owner", { reason: "Local desktop app without remote accounts", owner: "TBD", verifiedBy: "QA Lead" }],
    ["empty verifiedBy", { reason: "Local desktop app without remote accounts", owner: "Product Lead", verifiedBy: "none" }],
  ]) {
    assert.throws(
      () =>
        compute(
          {
            type: "usability",
            before: uBefore,
            na_justifications: { U17: badJust },
          },
          { strictNa: true }
        ),
      ScorecardError,
      `FR5: strictNa must reject ${badLabel}`
    );
  }
  const fr5Pass = compute(
    {
      type: "usability",
      profile: "dev_b2b",
      finding_severities: { "F-01": "blocker", "F-02": "major" },
      hard_floor_blockers: { before: ["F-01"] },
      before: uBefore,
      na_justifications: {
        U17: {
          reason: "Offline single-user CLI tool with no cross-device sync requirement",
          owner: "Product Lead",
          verifiedBy: "QA Lead",
          coversRemainderOnly: false,
        },
      },
    },
    { strictNa: true }
  );
  assert.deepEqual(fr5Pass.naWarnings, [], "FR5: valid na_justifications must emit zero naWarnings");
  assert.equal(fr5Pass.na_justifications.U17.owner, "Product Lead");
  assert.equal(fr5Pass.na_justifications.U17.verifiedBy, "QA Lead");
  assert.equal(fr5Pass.na_justifications.U17.coversRemainderOnly, false);

  const fr5ProtoPayload = {
    type: "usability",
    before: Object.fromEntries(uIds.map((c) => [c, { score: 2, findings: [] }])),
    na_justifications: JSON.parse('{"__proto__": {"reason": "Injected prototype entry test", "owner": "Product Lead", "verifiedBy": "QA Lead"}}'),
  };
  assert.throws(
    () => compute(fr5ProtoPayload, { strictNa: true }),
    /unknown criterion ID '__proto__'/i,
    "FR5: na_justifications must reject __proto__ keys without prototype pollution"
  );
  assert.equal(({}).verifiedBy, undefined, "Object.prototype must remain clean");

  const fr5CliTmp = mkdtempSync(`${tmpdir()}/dsaf-sc-fr5-`);
  try {
    const unownedPath = `${fr5CliTmp}/unowned.json`;
    const ownedPath = `${fr5CliTmp}/owned.json`;
    writeFileSync(unownedPath, JSON.stringify({ type: "usability", before: uBefore }));
    writeFileSync(
      ownedPath,
      JSON.stringify({
        type: "usability",
        before: { ...Object.fromEntries(uIds.map((c) => [c, { score: 2, findings: [] }])), U17: { score: "N/A", reason: "Offline utility without cloud sync" } },
        na_justifications: {
          U17: {
            reason: "Offline single-user desktop utility without cloud account sync",
            owner: "Design Lead",
            verifiedBy: "Accessibility Reviewer",
            coversRemainderOnly: true,
          },
        },
      })
    );
    assert.equal(spawnSync(process.execPath, [scSelfPath, "--input", unownedPath, "--format", "json"], { encoding: "utf8" }).status, 0);
    assert.equal(spawnSync(process.execPath, [scSelfPath, "--input", unownedPath, "--strict-na"], { encoding: "utf8" }).status, 1);
    const ownedRun = spawnSync(process.execPath, [scSelfPath, "--input", ownedPath, "--strict-na", "--format", "json"], { encoding: "utf8" });
    assert.equal(ownedRun.status, 0);
    const ownedJson = JSON.parse(ownedRun.stdout);
    assert.deepEqual(ownedJson.naWarnings, []);
    assert.equal(ownedJson.na_justifications.U17.coversRemainderOnly, true);

    assert.equal(spawnSync(process.execPath, [scSelfPath, "--input", ownedPath, "--format", "xml", "--json"], { encoding: "utf8" }).status, 2, "Invalid --format must exit 2 even with --json");
    const badJsonIn = join(fr5CliTmp, "bad-syntax.json");
    writeFileSync(badJsonIn, "{bad-json");
    assert.equal(spawnSync(process.execPath, [scSelfPath, "--input", badJsonIn], { encoding: "utf8" }).status, 2, "SyntaxError in scorecard input must exit 2");
    const badSchemaIn = join(fr5CliTmp, "bad-schema.json");
    writeFileSync(badSchemaIn, JSON.stringify({ type: "bogus", before: {} }));
    assert.equal(spawnSync(process.execPath, [scSelfPath, "--input", badSchemaIn], { encoding: "utf8" }).status, 2, "ScorecardError must exit 2");

    // C3-10: parseArgs / flag / path errors escape ANSI and control characters on stderr
    for (const args of [
      [`--bad\x1b[31mflag`],
      ["--input", ownedPath, "--format", "bad\x1b[31mfmt\n::error::inj"],
      ["--input", join(fr5CliTmp, "missing\x1b[31mfile.json")],
      ["--input", fr5CliTmp],
    ]) {
      const res = spawnSync(process.execPath, [scSelfPath, ...args], { encoding: "utf8" });
      assert.equal(res.status, 2, `C3-10: expected exit 2 for ${JSON.stringify(args)}`);
      assert.equal(res.stderr.includes("\x1b"), false, `C3-10: compute-scorecard stderr must escape ESC: ${res.stderr}`);
      assert.equal(res.stderr.includes("\n::error::"), false, "C3-10: compute-scorecard stderr must escape newlines");
    }

    // C5-01: UTF-8 BOM-prefixed --input JSON parses cleanly
    const bomScorePath = join(fr5CliTmp, "bom-owned.json");
    writeFileSync(bomScorePath, `\uFEFF${readFileSync(ownedPath, "utf8")}`);
    const bomScoreRun = spawnSync(process.execPath, [scSelfPath, "--input", bomScorePath, "--format", "json"], { encoding: "utf8" });
    assert.equal(bomScoreRun.status, 0, `C5-01: BOM --input must succeed: ${bomScoreRun.stderr}`);
    assert.equal(JSON.parse(bomScoreRun.stdout).phases.before.total, 100);
    const bomBadScorePath = join(fr5CliTmp, "bom-bad.json");
    writeFileSync(bomBadScorePath, "\uFEFF{bad");
    assert.equal(
      spawnSync(process.execPath, [scSelfPath, "--input", bomBadScorePath], { encoding: "utf8" }).status,
      2,
      "C5-01 control: malformed BOM scorecard JSON must still exit 2"
    );

    // C8-08: UTF-16LE/BE BOM --input JSON decodes cleanly; binary --input exits 2
    const ownedText = readFileSync(ownedPath, "utf8");
    const u16LeScorePath = join(fr5CliTmp, "u16le-owned.json");
    const u16BeScorePath = join(fr5CliTmp, "u16be-owned.json");
    const binScorePath = join(fr5CliTmp, "bin-owned.json");
    writeFileSync(u16LeScorePath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(ownedText, "utf16le")]));
    writeFileSync(u16BeScorePath, Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(ownedText, "utf16le").swap16()]));
    writeFileSync(binScorePath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]));
    const u16LeRun = spawnSync(process.execPath, [scSelfPath, "--input", u16LeScorePath, "--format", "json"], { encoding: "utf8" });
    assert.equal(u16LeRun.status, 0, `C8-08: UTF-16LE --input must succeed: ${u16LeRun.stderr}`);
    assert.equal(JSON.parse(u16LeRun.stdout).phases.before.total, 100);
    const u16BeRun = spawnSync(process.execPath, [scSelfPath, "--input", u16BeScorePath, "--format", "json"], { encoding: "utf8" });
    assert.equal(u16BeRun.status, 0, `C8-08: UTF-16BE --input must succeed: ${u16BeRun.stderr}`);
    assert.equal(JSON.parse(u16BeRun.stdout).phases.before.total, 100);
    assert.equal(
      spawnSync(process.execPath, [scSelfPath, "--input", binScorePath], { encoding: "utf8" }).status,
      2,
      "C8-08 control: binary --input must exit 2"
    );
  } finally {
    rmSync(fr5CliTmp, { recursive: true, force: true });
  }

  // Audit r13-2 (#3): custom_weights under a preset name must not report the preset unless the weights equal it.
  const r13Custom = compute({ type: "visual", profile: "balanced", custom_weights: { P1: 100, P2: 0, P3: 0, P4: 0, P5: 0, P6: 0 }, before: cleanVisualBefore });
  assert.equal(r13Custom.profile, "custom", "r13-2: custom_weights differing from the named preset must report profile 'custom'");
  const r13Same = compute({ type: "visual", profile: "balanced", custom_weights: { P1: 18, P2: 18, P3: 18, P4: 18, P5: 14, P6: 14 }, before: cleanVisualBefore });
  assert.equal(r13Same.profile, "balanced", "r13-2 control: custom_weights equal to the preset keep its name");

  console.log("COMPUTE_SCORECARD_SELF_TEST_PASSED (usability + visual + system 3-band cap + blocker + cross-phase + waivers + FR5 strict-na)");
  return 0;
}
