/**
 * DSAF craft and AI-slop self-test suite (`dsaf craft-slop --self-test`, `node audit-craft-slop.mjs --self-test`).
 *
 * Loaded on demand by `runSelfTest()` in audit-craft-slop.mjs, so normal craft-slop runs never parse this file.
 * Module internals arrive through one explicit object built in audit-craft-slop.mjs; `CRAFT_SLOP_MODULE_URL` is
 * audit-craft-slop.mjs's own `import.meta.url`, so every re-spawn below still runs audit-craft-slop.mjs, not this file.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { trySymlink } from "./lib/fs-safe.mjs";
import { DSAF_VERSION } from "./version.mjs";

export function runSelfTest({
  CRAFT_SLOP_MODULE_URL,
  computeAccentColorArea,
  CRAFT_SLOP_VERSION,
  evaluateBrandAgainstDesignMd,
  evaluateConcentricRadius,
  evaluateGrayOnColor,
  evaluateMultiPageConsistency,
  evaluateSiblingControlRhythm,
  evaluateTypographyCraft,
  isRoundedAwayFromSide,
  scoreAiSlop,
}) {
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-craft-slop-test-"));
  try {
    assert.equal(CRAFT_SLOP_VERSION, DSAF_VERSION);

    // 1. isRoundedAwayFromSide + square-callout exemption
    assert.equal(isRoundedAwayFromSide([12, 12, 12, 12], 3), true, "Uniformly rounded card with left border triggers");
    assert.equal(isRoundedAwayFromSide([0, 0, 0, 0], 3), false, "Square callout border-left must NOT trigger");
    assert.equal(isRoundedAwayFromSide([8, 0, 0, 8], 3), false, "Right corners square (away from left) must NOT trigger");
    assert.equal(isRoundedAwayFromSide([0, 0, 8, 8], 0), true, "Bottom corners rounded away from top border triggers");
    assert.equal(isRoundedAwayFromSide([8, 0, 0, 8], 1), true, "Left corners rounded away from right border triggers");
    assert.equal(isRoundedAwayFromSide([8, 8, 0, 0], 2), true, "Top corners rounded away from bottom border triggers");
    assert.equal(isRoundedAwayFromSide([2, 2, 2, 2], 3), false, "Sub-4px crisp radius must NOT trigger");

    // 2. evaluateGrayOnColor (positive & negative controls)
    const grayHit = evaluateGrayOnColor([
      { label: "callout-sub", fg: "#6b7280", bg: "#dbeafe" },
      { label: "pill-muted", fg: "#9ca3af", bg: "#2563eb" },
      { label: "badge-ok-tinted", fg: "#1e40af", bg: "#dbeafe" },
      { label: "btn-ok-white", fg: "#ffffff", bg: "#2563eb" },
      { label: "card-ok-neutral", fg: "#6b7280", bg: "#ffffff" },
      { label: "dark-slate-ok", fg: "#94a3b8", bg: "#0f172a" },
    ]);
    assert.equal(grayHit.passed, false);
    assert.equal(grayHit.violations.length, 2, "Must detect exactly the 2 gray-on-color pairs without false positives");
    assert.ok(grayHit.findings.every((f) => f.ruleId === "dsaf/craft-gray-on-color" && f.tier === "reflex"));

    // 3. evaluateConcentricRadius (positive & negative controls)
    const radRes = evaluateConcentricRadius([
      { label: "bad-equal", parentRadiusPx: 16, childRadiusPx: 16, paddingPx: 8 },
      { label: "bad-diverge", parentRadiusPx: 24, childRadiusPx: 2, paddingPx: 4 },
      { label: "good-concentric", parentRadiusPx: 16, childRadiusPx: 8, paddingPx: 8 },
      { label: "good-snap-zero", parentRadiusPx: 16, childRadiusPx: 0, paddingPx: 16 },
      { label: "good-square-parent", parentRadiusPx: 0, childRadiusPx: 8, paddingPx: 16 },
    ]);
    assert.equal(radRes.passed, false);
    assert.equal(radRes.violations.length, 2);
    assert.ok(radRes.findings.every((f) => f.ruleId === "dsaf/craft-concentric-radius" && f.tier === "reflex"));
    // Audit r13-2 (#2): a flush child (padding 0) with the parent's radius is exactly concentric, not a violation.
    assert.equal(evaluateConcentricRadius([{ parentRadiusPx: 8, childRadiusPx: 8, paddingPx: 0 }]).passed, true, "flush equal-radius child is concentric");
    assert.equal(evaluateConcentricRadius([{ parentRadiusPx: 8, childRadiusPx: 12, paddingPx: 0 }]).passed, false, "flush child larger than parent still fails");

    // 4. evaluateSiblingControlRhythm (positive & negative controls)
    const rhythmRes = evaluateSiblingControlRhythm([
      [
        { label: "search-input", top: 10, left: 0, width: 200, height: 36 },
        { label: "search-btn", top: 10, left: 208, width: 90, height: 42 },
      ],
      [
        { label: "save", top: 10, left: 0, width: 80, height: 40 },
        { label: "cancel", top: 16, left: 88, width: 80, height: 40 },
      ],
      [
        { label: "ok-a", top: 10, left: 0, width: 80, height: 40 },
        { label: "ok-b", top: 10, left: 88, width: 80, height: 41 },
      ],
    ]);
    assert.equal(rhythmRes.passed, false);
    assert.equal(rhythmRes.violations.length, 2, "Must catch >2px height diff and >3px centerline diff while passing <=1px diff");
    assert.ok(rhythmRes.findings.every((f) => f.ruleId === "dsaf/craft-control-rhythm" && f.tier === "reflex"));

    // 5. evaluateTypographyCraft (all 13 checks + clean negative control)
    const cleanCraft = evaluateTypographyCraft({
      containers: [{ label: "card", paddingTop: 16, paddingRight: 16, paddingBottom: 16, paddingLeft: 16 }],
      proseBlocks: [{ tag: "p", fontSize: 16, lineHeight: 24, lineCount: 3, charsPerLine: 62, textAlign: "start", text: "Balanced prose with generous leading and comfortable measure across lines." }],
      headings: [
        { level: 1, text: "Design tokens at scale", lines: ["Design tokens", "at scale"] },
        { level: 2, text: "Color roles", lines: ["Color roles"] },
      ],
      images: [{ src: "/hero.webp", naturalWidth: 1200, naturalHeight: 675 }],
    });
    assert.equal(cleanCraft.passed, true);
    assert.equal(cleanCraft.clean, true);
    assert.equal(cleanCraft.counts.total, 0);

    const badCraft = evaluateTypographyCraft({
      containers: [{ label: "tight-card", paddingTop: 4, paddingRight: 16, paddingBottom: 16, paddingLeft: 16 }],
      proseBlocks: [
        { tag: "p", fontSize: 16, lineHeight: 19, lineCount: 4, charsPerLine: 96, textAlign: "justify", text: "THIS ENTIRE LONG BODY PARAGRAPH IS WRITTEN IN ALL CAPS WITH VERY TIGHT LEADING AND WIDE LINE MEASURE." },
        { tag: "p", fontSize: 16, lineHeight: 24, lineCount: 3, charsPerLine: 24, text: "Narrow prose column wrapping onto short fragments across multiple lines." },
      ],
      headings: [
        { level: 1, text: "Build reliable design systems", lines: ["Build reliable design", "systems"] },
        { level: 3, text: "Skipped H2", lines: ["Skipped H2"] },
      ],
      textSamples: [{ tag: "span", fontSize: 9, text: "Legal fine print" }],
      images: [{ src: "/missing.png", naturalWidth: 0, naturalHeight: 0 }],
      cards: [{ label: "flush-card", viewportWidth: 375, left: 0, right: 375, width: 375 }],
      coveredText: [{ tag: "p", text: "Hidden behind modal", coveredBy: "div" }],
      clippedContainers: [{ tag: "div", text: "Clipped pill", scrollWidth: 180, clientWidth: 110 }],
      pageErrors: ["TypeError: Cannot read properties of null"],
    });
    assert.equal(badCraft.passed, false);
    assert.equal(badCraft.floorPassed, false);
    assert.equal(badCraft.counts.crampedPadding, 1);
    assert.equal(badCraft.counts.tightLeading, 1);
    assert.equal(badCraft.counts.lineLength, 2);
    assert.equal(badCraft.counts.skippedHeading, 1);
    assert.equal(badCraft.counts.unbalancedHeading, 1);
    assert.equal(badCraft.counts.tinyText, 1);
    assert.equal(badCraft.counts.allCapsBody, 1);
    assert.equal(badCraft.counts.justifiedText, 1);
    assert.equal(badCraft.counts.brokenImage, 1);
    assert.equal(badCraft.counts.edgeFlushCards, 1);
    assert.equal(badCraft.counts.textOcclusion, 1);
    assert.equal(badCraft.counts.clippedOverflowContainer, 1);
    assert.equal(badCraft.counts.scriptError, 1);

    // 6. scoreAiSlop (strictly advisory, square callout exempt)
    const squareCalloutRes = scoreAiSlop({
      borderAccents: [{ label: "pull-quote", corners: [0, 0, 0, 0], borderLeftWidth: 4, borderTopWidth: 0, borderRightWidth: 0, borderBottomWidth: 0 }],
      h1FontSizePx: 36,
      bodyFontSizePx: 16,
      copyText: "Plain editorial prose — clear and concise.",
    });
    assert.equal(squareCalloutRes.slopScore, 0, "Square callout border-left and single em-dash must score 0 slop");
    assert.equal(squareCalloutRes.grade, "A");
    assert.equal(squareCalloutRes.tells.length, 0);

    const heavySlopRes = scoreAiSlop({
      borderAccents: [{ label: "rounded-callout", corners: [12, 12, 12, 12], borderLeftWidth: 4, borderTopWidth: 1, borderRightWidth: 1, borderBottomWidth: 1 }],
      nestedCards: 2,
      iconTileStacks: 1,
      gradientText: 1,
      radialSpotlightGlow: true,
      h1FontSizePx: 18,
      bodyFontSizePx: 16,
      marquee: true,
      heroEyebrowChip: true,
      copyText: "One — two — three — four — five — six AI dashes in short hero copy.",
    });
    assert.ok(heavySlopRes.slopScore >= 80 && heavySlopRes.slopScore <= 100);
    assert.equal(heavySlopRes.tells.length, 9);
    assert.ok(heavySlopRes.findings.every((f) => f.tier !== "floor" && f.ruleId === "dsaf/slop-ai-tell"), "AI slop must NEVER emit Floor tier");

    // 7. evaluateMultiPageConsistency
    const consistentRoutes = evaluateMultiPageConsistency([
      { route: "/", colors: ["#ffffff", "#0f172a", "#1d4ed8"], fontFamilies: ['"Inter", sans-serif'], fontSizes: [16, 24, 36], borderRadii: [8, 12], spacing: [8, 16, 24] },
      { route: "/settings", colors: ["#ffffff", "#0f172a", "#1d4ed8"], fontFamilies: ["Inter, system-ui"], fontSizes: [16, 24, 36], borderRadii: [8, 12], spacing: [8, 16, 24] },
    ]);
    assert.equal(consistentRoutes.passed, true);
    assert.equal(consistentRoutes.consistencyScore, 100);
    assert.equal(consistentRoutes.driftItems.length, 0);

    const driftedRoutes = evaluateMultiPageConsistency([
      { route: "/", colors: ["#ffffff", "#0f172a", "#1d4ed8"], fontFamilies: ["Inter"], fontSizes: [16, 36], borderRadii: [8], spacing: [8, 16, 24] },
      { route: "/promo", colors: ["#fef3c7", "#7c3aed", "#ec4899"], fontFamilies: ["Georgia"], fontSizes: [13, 20], borderRadii: [24], spacing: [5, 15, 25] },
    ]);
    assert.equal(driftedRoutes.passed, false);
    assert.equal(driftedRoutes.consistencyScore, 0);
    assert.equal(driftedRoutes.driftItems.length, 4);
    assert.ok(driftedRoutes.findings.every((f) => f.ruleId === "dsaf/multipage-inconsistency" && f.tier === "reflex"));

    // 8. evaluateBrandAgainstDesignMd
    const designMdPath = join(scratch, "DESIGN.md");
    writeFileSync(
      designMdPath,
      `---
version: "1.0.0"
name: "Acme Brand"
colors:
  canvas: "#ffffff"
  ink: "#0f172a"
  primary: "#1d4ed8"
  on-primary: "#ffffff"
  dark:
    canvas: "#0b1120"
    ink: "#f8fafc"
    primary: "#60a5fa"
typography:
  font-sans: '"Inter", system-ui, sans-serif'
  font-mono: '"JetBrains Mono", monospace'
rounded:
  sm: "4px"
  md: "8px"
  lg: "12px"
---
# Acme Brand
`,
      "utf8"
    );
    const brandPass = evaluateBrandAgainstDesignMd(
      {
        mode: "light",
        primaryColor: "#1d4ed8",
        canvasColor: "#ffffff",
        colors: ["#ffffff", "#0f172a", "#1d4ed8"],
        fontFamilies: ["Inter, system-ui, sans-serif"],
        borderRadii: [4, 8, 12],
      },
      designMdPath
    );
    assert.equal(brandPass.passed, true, `Brand pass unexpected drift: ${JSON.stringify(brandPass.drifts)}`);
    assert.equal(brandPass.brandScore, 100);

    const brandFail = evaluateBrandAgainstDesignMd(
      {
        mode: "light",
        primaryColor: "#9333ea",
        colors: ["#9333ea"],
        fontFamilies: ["Comic Sans MS, cursive"],
        borderRadii: [28],
      },
      designMdPath
    );
    assert.equal(brandFail.passed, false);
    assert.ok(brandFail.drifts.some((d) => d.category === "color"));
    assert.ok(brandFail.drifts.some((d) => d.category === "typography"));
    assert.ok(brandFail.drifts.some((d) => d.category === "radius"));
    assert.ok(brandFail.findings.every((f) => f.ruleId === "dsaf/brand-drift-fail" && f.tier === "floor"));

    // Schema B inline DESIGN.md text verification
    const schemaBBrand = evaluateBrandAgainstDesignMd(
      { colors: ["#1d4ed8", "#ffffff"], borderRadii: [8] },
      "# Meridian Brand\n\n## 1. Agent Prompt Guide\n- **Primary**: #1d4ed8\n- **Canvas**: #ffffff\n- rounded-md: 8px\n"
    );
    assert.equal(schemaBBrand.passed, true, "Inline Schema B DESIGN.md text must match rendered tokens");

    // 9. CLI tests (--help, unknown flag -> exit 2, JSON snapshot evaluation)
    const selfScript = fileURLToPath(CRAFT_SLOP_MODULE_URL);
    assert.equal(spawnSync(process.execPath, [selfScript, "--help"], { encoding: "utf8" }).status, 0);
    assert.equal(spawnSync(process.execPath, [selfScript, "--unknown-flag"], { encoding: "utf8" }).status, 2);

    const snapFile = join(scratch, "snap.json");
    writeFileSync(
      snapFile,
      JSON.stringify({
        colors: [{ label: "badge", fg: "#6b7280", bg: "#dbeafe" }],
        concentricPairs: [{ label: "card", parentRadiusPx: 16, childRadiusPx: 8, paddingPx: 8 }],
        rows: [[{ label: "a", top: 0, height: 40 }, { label: "b", top: 0, height: 40 }]],
        proseBlocks: [{ tag: "p", fontSize: 16, lineHeight: 24, lineCount: 2, charsPerLine: 60 }],
        brandColors: ["#9333ea"],
        renderedColors: ["#9333ea"],
      }),
      "utf8"
    );
    const cliBrandFail = spawnSync(process.execPath, [selfScript, snapFile, "--brand", designMdPath, "--json"], { encoding: "utf8" });
    assert.equal(cliBrandFail.status, 1, `Brand drift via CLI must exit 1: ${cliBrandFail.stderr}`);
    const parsedCli = JSON.parse(cliBrandFail.stdout);
    assert.equal(parsedCli.grayOnColor.violations.length, 1);
    assert.equal(parsedCli.brandDrift.passed, false);
    // Audit r13-2 (#1): the text summary's craftFindings counts every craft evaluator, not typography alone.
    const craftCountSnap = join(scratch, "snap-craft-count.json");
    writeFileSync(
      craftCountSnap,
      JSON.stringify({
        graySamples: [{ fg: [107, 114, 128], bg: [219, 234, 254], label: "p" }],
        controlRows: [[{ label: "a", height: 40, top: 0 }, { label: "b", height: 48, top: 0 }]],
        concentricPairs: [{ parentRadiusPx: 12, childRadiusPx: 16, paddingPx: 8 }],
      }),
      "utf8"
    );
    const craftCountRun = spawnSync(process.execPath, [selfScript, craftCountSnap], { encoding: "utf8" });
    assert.equal(craftCountRun.status, 0, craftCountRun.stderr);
    assert.match(craftCountRun.stdout, /craftFindings=3 /, `craftFindings must count gray-on-color, concentric and rhythm findings: ${craftCountRun.stdout}`);

    // 10. Wave 6 computeAccentColorArea unit tests (60-30-10 screen-area budget)
    {
      const mkPng = (w, h, fillFn) => {
        const rgba = new Uint8Array(w * h * 4);
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const [r, g, b, a] = fillFn(x, y);
            const idx = (y * w + x) * 4;
            rgba[idx] = r;
            rgba[idx + 1] = g;
            rgba[idx + 2] = b;
            rgba[idx + 3] = a;
          }
        }
        return { width: w, height: h, rgba };
      };
      // 4% accent (#2563eb) on white canvas -> passes <= 10% budget
      const passPng = mkPng(20, 20, (x, y) => (y === 0 && x < 16 ? [37, 99, 235, 255] : [255, 255, 255, 255]));
      const passArea = computeAccentColorArea(passPng, ["#2563eb"], { maxRatio: 0.1, stride: 1 });
      assert.equal(passArea.checked, true);
      assert.equal(passArea.passed, true);
      assert.equal(passArea.exceeded, false);
      assert.equal(passArea.findings.length, 0);
      assert.ok(passArea.ratio <= 0.05);

      // 30% accent (#2563eb) on white canvas -> triggers dsaf/craft-accent-area-budget (finish)
      const failPng = mkPng(20, 20, (_x, y) => (y < 6 ? [37, 99, 235, 255] : [255, 255, 255, 255]));
      const failArea = computeAccentColorArea(failPng, ["#2563eb"], { maxRatio: 0.1, stride: 1, file: "hero.html" });
      assert.equal(failArea.checked, true);
      assert.equal(failArea.passed, false);
      assert.equal(failArea.exceeded, true);
      assert.equal(failArea.findings.length, 1);
      assert.equal(failArea.findings[0].ruleId, "dsaf/craft-accent-area-budget");
      assert.equal(failArea.findings[0].tier, "finish");

      // Gray/achromatic accent token ignored safely without fallbackHighChroma
      const achromaticSkip = computeAccentColorArea(passPng, ["#ffffff", "#64748b"]);
      assert.equal(achromaticSkip.checked, false);
      assert.equal(achromaticSkip.skippedReason, "no_chromatic_accent");

      // Dark neutral #0f172a must NOT match dark red #450a0a in palette (OKLab pixel chroma/L guard)
      const darkSlatePng = mkPng(20, 20, () => [15, 23, 42, 255]);
      const darkSlateRes = computeAccentColorArea(darkSlatePng, ["#450a0a", "#0f172a"], {
        maxRatio: 0.1,
        stride: 1,
        fallbackHighChroma: true,
      });
      assert.equal(darkSlateRes.checked, true);
      assert.equal(darkSlateRes.passed, true);
      assert.equal(darkSlateRes.accentPixels, 0);

      // Below-fold high-chroma flood (#ff006e) detected via windowHeight + fallbackHighChroma
      const tallPng = mkPng(20, 60, (_x, y) => (y >= 42 && y < 54 ? [255, 0, 110, 255] : [15, 23, 42, 255]));
      const winRes = computeAccentColorArea(tallPng, ["#1d4ed8"], {
        maxRatio: 0.1,
        stride: 1,
        windowHeight: 30,
        fallbackHighChroma: true,
      });
      assert.equal(winRes.checked, true);
      assert.equal(winRes.exceeded, true);
      assert.ok(winRes.ratio >= 0.35, `Expected windowed ratio >= 0.35, got ${winRes.ratio}`);

      // Deduplicate containers vs cards for crampedPadding
      const sharedCard = {
        label: "section.unthemed-card",
        tag: "section",
        left: 16,
        right: 496,
        width: 480,
        paddingTop: 4,
        paddingRight: 4,
        paddingBottom: 4,
        paddingLeft: 4,
      };
      const dedupRes = evaluateTypographyCraft({
        containers: [sharedCard, { ...sharedCard }],
        cards: [sharedCard, { ...sharedCard }],
      });
      assert.equal(dedupRes.counts.crampedPadding, 1, "Duplicate container/card entries must emit crampedPadding only once");

      // Round 5: non-object snapshots (null, array, primitive) exit 2 with dsaf-error/1 instead of TypeError exit 3 or silent exit 0
      for (const badBody of ["null", "[]", "123", '"hello"']) {
        const badSnap = join(scratch, `bad-snap-${badBody.length}.json`);
        writeFileSync(badSnap, badBody);
        const badRes = spawnSync(process.execPath, [fileURLToPath(CRAFT_SLOP_MODULE_URL), badSnap, "--json"], { encoding: "utf8" });
        assert.equal(badRes.status, 2, `snapshot ${badBody} must exit 2`);
        assert.equal(JSON.parse(badRes.stdout).error?.code, "usage_or_input_error");
      }
      // R16-ENG-L2: evaluateBrandAgainstDesignMd enforces symlink containment and 5 MB bounded read
      const r16BrandHost = join(scratch, "r16-brand-host");
      const r16BrandOut = join(scratch, "r16-brand-out");
      mkdirSync(r16BrandHost, { recursive: true });
      mkdirSync(r16BrandOut, { recursive: true });
      const r16BrandExtFile = join(r16BrandOut, "ext.md");
      writeFileSync(r16BrandExtFile, "---\ncolors:\n  bg: \"#ffffff\"\n  ink: \"#111111\"\n---\n# Ext\n");
      const r16BrandSymFile = join(r16BrandHost, "sym-brand.md");
      const r16MadeSym = trySymlink(r16BrandExtFile, r16BrandSymFile);
      if (r16MadeSym) {
        assert.throws(
          () => evaluateBrandAgainstDesignMd({ paletteHex: [], computedVars: {} }, r16BrandSymFile),
          /Refusing DESIGN\.md outside workspace root/i,
          "R16-ENG-L2: escaping symlinked --brand must be rejected"
        );
      }
      const r16BrandHuge = join(r16BrandHost, "huge-brand.md");
      writeFileSync(r16BrandHuge, "# Huge\n" + "x".repeat(5_100_000));
      assert.throws(
        () => evaluateBrandAgainstDesignMd({ paletteHex: [], computedVars: {} }, r16BrandHuge),
        /exceeds 5 MB/i,
        "R16-ENG-L2: >5 MB --brand file must be rejected"
      );

      const r22HugeSnap = join(scratch, "huge-snap.json");
      writeFileSync(r22HugeSnap, "{}");
      truncateSync(r22HugeSnap, 50_000_001);
      const r22HugeCli = spawnSync(process.execPath, [fileURLToPath(CRAFT_SLOP_MODULE_URL), r22HugeSnap], { encoding: "utf8" });
      assert.equal(r22HugeCli.status, 2, "R22-SEC-L2: >50 MB snapshot JSON must exit 2 without reading");
      const r22BrokenSnap = join(scratch, "broken-snap.json");
      const r22BrokenMade = trySymlink(join(scratch, "missing-snap-target.json"), r22BrokenSnap, "file", true);
      if (r22BrokenMade) {
        const r22BrokenCli = spawnSync(process.execPath, [fileURLToPath(CRAFT_SLOP_MODULE_URL), r22BrokenSnap], { encoding: "utf8" });
        assert.equal(r22BrokenCli.status, 2, "R22-SEC-L2: broken symlink snapshot JSON must exit 2");
        assert.match(r22BrokenCli.stderr, /broken symlink/i);
      }

      // S-19: evaluateMultiPageConsistency guards object-shaped route fields without throwing TypeError
      const objRouteRes = evaluateMultiPageConsistency([
        {
          route: "/obj-a",
          colors: { primary: "#ffffff" },
          palette: { bg: "#000000" },
          fontFamilies: { sans: "Inter" },
          fontSizes: { base: 16 },
          borderRadii: { md: 8 },
          radii: { sm: 4 },
          spacing: { md: 16 },
          spacings: { sm: 8 },
          typographyScale: { fontFamilies: { sans: "Inter" }, fontSizes: { body: 16 } },
        },
        {
          route: "/obj-b",
          colors: ["#ffffff"],
          fontFamilies: ["Inter"],
          fontSizes: [16],
          borderRadii: [8],
          spacing: [16],
        },
      ]);
      assert.equal(objRouteRes.passed, true, "S-19: object-shaped route fields must not crash evaluateMultiPageConsistency");
      const objRouteSnap = join(scratch, "s19-obj-routes.json");
      writeFileSync(
        objRouteSnap,
        JSON.stringify({
          routeSnapshots: [
            { route: "/a", colors: { primary: "#ffffff" }, fontFamilies: { body: "Inter" } },
            { route: "/b", colors: ["#ffffff"], fontFamilies: ["Inter"] },
          ],
        })
      );
      const s19Cli = spawnSync(process.execPath, [selfScript, objRouteSnap, "--json"], { encoding: "utf8" });
      assert.equal(s19Cli.status, 0, `S-19: CLI with object-shaped routeSnapshots must not crash: ${s19Cli.stderr}`);
      assert.equal(JSON.parse(s19Cli.stdout).multiPageConsistency?.passed, true);

      // S-20: CLI --brand resolves non-.md paths unconditionally via resolveSafeBrandDesignMd while keeping API inline support
      const cleanSnapForBrand = join(scratch, "s20-clean-snap.json");
      writeFileSync(cleanSnapForBrand, JSON.stringify({ colors: ["#ffffff"], renderedColors: ["#ffffff"] }));
      const missingTxtBrand = join(scratch, "nonexistent-brand.txt");
      const s20MissingCli = spawnSync(
        process.execPath,
        [selfScript, cleanSnapForBrand, "--brand", missingTxtBrand, "--json"],
        { encoding: "utf8" }
      );
      assert.equal(s20MissingCli.status, 2, `S-20: missing non-.md --brand must exit 2, got ${s20MissingCli.status}: ${s20MissingCli.stdout}`);
      assert.equal(JSON.parse(s20MissingCli.stdout).error?.code, "usage_or_input_error");
      assert.throws(
        () => evaluateBrandAgainstDesignMd({ colors: ["#ffffff"] }, missingTxtBrand),
        /DESIGN\.md file not found/i,
        "S-20: API call with missing non-.md file path must throw"
      );
      const validTxtBrand = join(scratch, "valid-brand.txt");
      writeFileSync(validTxtBrand, "---\ncolors:\n  canvas: '#ffffff'\n  ink: '#0f172a'\n---\n# Valid Txt Brand\n");
      const s20ValidCli = spawnSync(
        process.execPath,
        [selfScript, cleanSnapForBrand, "--brand", validTxtBrand, "--json"],
        { encoding: "utf8" }
      );
      assert.equal(s20ValidCli.status, 0, `S-20: existing valid .txt --brand must pass: ${s20ValidCli.stderr}`);
      assert.equal(JSON.parse(s20ValidCli.stdout).brandDrift?.passed, true);
      const s20InlineSingleLine = evaluateBrandAgainstDesignMd({ colors: ["#ffffff"] }, "# Inline Single Line Brand");
      assert.equal(s20InlineSingleLine.passed, true, "S-20: API single-line inline markdown must stay supported");

      // S-77: mode: "dark" filters out light defaults whose baseRole is overridden in dark.*
      const darkOverrideMd = `---
version: "1.0.0"
name: "Dark Override Brand"
colors:
  canvas: "#ffffff"
  ink: "#0f172a"
  primary: "#1d4ed8"
  accent: "#f43f5e"
  dark:
    canvas: "#0b1120"
    ink: "#e2e8f0"
    primary: "#60a5fa"
---
# Dark Override Brand
`;
      const s77Fail = evaluateBrandAgainstDesignMd({ mode: "dark", colors: ["#ffffff", "#1d4ed8"] }, darkOverrideMd);
      assert.equal(s77Fail.passed, false, "S-77: light colors overridden by dark.* must fail in dark mode");
      assert.ok(s77Fail.brandScore < 100 && s77Fail.drifts.length === 2, "S-77: dark mode must report drift on overridden light canvas and primary");
      const s77Pass = evaluateBrandAgainstDesignMd(
        { mode: "dark", colors: ["#0b1120", "#e2e8f0", "#60a5fa", "#f43f5e"] },
        darkOverrideMd
      );
      assert.equal(s77Pass.passed, true, `S-77: matching dark.* palette + non-overridden accent must pass: ${JSON.stringify(s77Pass.drifts)}`);
      assert.equal(s77Pass.brandScore, 100);

      // Scoped themes: a dark card on a light page is compared against the dark palette, never the light one.
      const scopedDarkPass = evaluateBrandAgainstDesignMd(
        { mode: "light", colors: ["#ffffff", "#0f172a", "#1d4ed8"], scopedColors: [{ mode: "dark", color: "#0b1120" }, { mode: "dark", color: "#e2e8f0" }] },
        darkOverrideMd
      );
      assert.equal(scopedDarkPass.passed, true, `scoped dark colors matching dark.* must pass: ${JSON.stringify(scopedDarkPass.drifts)}`);
      const scopedDarkFail = evaluateBrandAgainstDesignMd(
        { mode: "light", colors: ["#ffffff", "#0f172a"], scopedColors: [{ mode: "dark", color: "#1d4ed8" }] },
        darkOverrideMd
      );
      assert.equal(scopedDarkFail.passed, false, "light primary drawn inside a dark scope must drift against the dark palette");
      assert.ok(scopedDarkFail.drifts.some((d) => d.actual === "#1d4ed8" && /dark theme scope/.test(d.detail || "")), JSON.stringify(scopedDarkFail.drifts));
      const scopedOffBrand = evaluateBrandAgainstDesignMd({ mode: "light", colors: ["#ffffff"], scopedColors: [{ mode: "dark", color: "#ff00ff" }] }, darkOverrideMd);
      assert.equal(scopedOffBrand.passed, false, "off-palette color inside a dark scope must drift");
      const scopedInferredPass = evaluateBrandAgainstDesignMd({ mode: "light", colors: ["#ffffff"], scopedColors: [{ mode: "dark", color: "#1d4ed8", inferred: true }] }, darkOverrideMd);
      assert.equal(scopedInferredPass.passed, true, `a surface-inferred scope also accepts the page palette: ${JSON.stringify(scopedInferredPass.drifts)}`);
      const scopedInferredOff = evaluateBrandAgainstDesignMd({ mode: "light", colors: ["#ffffff"], scopedColors: [{ mode: "dark", color: "#ff00ff", inferred: true }] }, darkOverrideMd);
      assert.equal(scopedInferredOff.passed, false, "an off-palette color inside an inferred scope must still drift");
      const scopedMalformed = evaluateBrandAgainstDesignMd({ mode: "light", colors: ["#ffffff"], scopedColors: [null, "x", { mode: "sepia", color: "#ff00ff" }, { mode: "dark", color: "nope" }] }, darkOverrideMd);
      assert.equal(scopedMalformed.passed, true, "malformed or unknown-mode scopedColors entries are ignored");

      // S-78: CLI gray-on-color must not skip snap.colors when empty or non-color textSamples is present
      const s78FailSnap = join(scratch, "s78-empty-textsamples.json");
      writeFileSync(
        s78FailSnap,
        JSON.stringify({
          textSamples: [],
          colors: [{ label: "badge", fg: "#6b7280", bg: "#dbeafe" }],
        })
      );
      const s78FailCli = spawnSync(process.execPath, [selfScript, s78FailSnap, "--json"], { encoding: "utf8" });
      assert.equal(s78FailCli.status, 0);
      const s78FailReport = JSON.parse(s78FailCli.stdout);
      assert.equal(s78FailReport.grayOnColor.checkedCount, 1, "S-78: empty textSamples must not skip snap.colors");
      assert.equal(s78FailReport.grayOnColor.violations.length, 1);

      const s78MixedSnap = join(scratch, "s78-mixed-textsamples.json");
      writeFileSync(
        s78MixedSnap,
        JSON.stringify({
          textSamples: [{ tag: "span", fontSize: 16, text: "Normal text" }],
          colors: [{ label: "ok-btn", fg: "#ffffff", bg: "#2563eb" }],
        })
      );
      const s78CleanCli = spawnSync(process.execPath, [selfScript, s78MixedSnap, "--json"], { encoding: "utf8" });
      assert.equal(s78CleanCli.status, 0);
      const s78CleanReport = JSON.parse(s78CleanCli.stdout);
      assert.equal(s78CleanReport.grayOnColor.checkedCount, 1, "S-78: typography textSamples must not skip snap.colors");
      assert.equal(s78CleanReport.grayOnColor.violations.length, 0);

      // S-96: CLI stderr escapes ANSI/control sequences and flushes stdout cleanly via exitAfterStdoutFlush
      const s96BadFlag = spawnSync(process.execPath, [selfScript, "--bad\x1b[31mflag"], { encoding: "utf8" });
      assert.equal(s96BadFlag.status, 2);
      assert.equal(s96BadFlag.stderr.includes("\x1b"), false, "S-96: CLI stderr must escape ANSI ESC from unknown flags");
      assert.match(s96BadFlag.stderr, /\\x1b\[31m/);

      const s96BadPos = spawnSync(process.execPath, [selfScript, cleanSnapForBrand, "extra\x1b[31mpos"], { encoding: "utf8" });
      assert.equal(s96BadPos.status, 2);
      assert.equal(s96BadPos.stderr.includes("\x1b"), false, "S-96: CLI stderr must escape ANSI ESC from positional args");

      const s96LargeSnap = join(scratch, "s96-large-snap.json");
      writeFileSync(
        s96LargeSnap,
        JSON.stringify({
          proseBlocks: Array.from({ length: 450 }, (_, idx) => ({
            tag: "p",
            fontSize: 16,
            lineHeight: 19,
            lineCount: 3,
            charsPerLine: 60,
            label: `para-${idx}`,
          })),
        })
      );
      const s96LargeCli = spawnSync(process.execPath, [selfScript, s96LargeSnap, "--json"], { encoding: "utf8" });
      assert.equal(s96LargeCli.status, 0);
      assert.ok(s96LargeCli.stdout.length > 65536, "S-96: large JSON output fixture must exceed pipe buffer");
      assert.equal(JSON.parse(s96LargeCli.stdout).typographyCraft?.counts?.tightLeading, 450, "S-96: stdout must flush completely");

      // S2-27: CLI accepts UTF-8 BOM-prefixed snapshot JSON
      const s227BomFailSnap = join(scratch, "s227-bom-fail.json");
      writeFileSync(
        s227BomFailSnap,
        "\uFEFF" + JSON.stringify({ colors: [{ label: "badge", fg: "#6b7280", bg: "#dbeafe" }] }),
        "utf8"
      );
      const s227FailCli = spawnSync(process.execPath, [selfScript, s227BomFailSnap, "--json"], { encoding: "utf8" });
      assert.equal(s227FailCli.status, 0, `S2-27: BOM snapshot CLI must succeed: ${s227FailCli.stderr}`);
      assert.equal(JSON.parse(s227FailCli.stdout).grayOnColor.violations.length, 1, "S2-27: BOM snapshot must still detect gray-on-color violation");

      const s227BomCleanSnap = join(scratch, "s227-bom-clean.json");
      writeFileSync(
        s227BomCleanSnap,
        "\uFEFF" + JSON.stringify({ colors: [{ label: "ok", fg: "#ffffff", bg: "#1d4ed8" }] }),
        "utf8"
      );
      const s227CleanCli = spawnSync(process.execPath, [selfScript, s227BomCleanSnap, "--json"], { encoding: "utf8" });
      assert.equal(s227CleanCli.status, 0, `S2-27 control: clean BOM snapshot CLI must succeed: ${s227CleanCli.stderr}`);
      assert.equal(JSON.parse(s227CleanCli.stdout).grayOnColor.violations.length, 0);

      // S5-11: CLI decodes UTF-16 LE/BE BOM snapshot JSON via decodeSourceBytes
      const toUtf16LeBom = (str) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(str, "utf16le")]);
      const toUtf16BeBom = (str) => {
        const le = Buffer.from(str, "utf16le");
        le.swap16();
        return Buffer.concat([Buffer.from([0xfe, 0xff]), le]);
      };
      const s511FailLe = join(scratch, "s511-utf16le-fail.json");
      writeFileSync(s511FailLe, toUtf16LeBom(JSON.stringify({ colors: [{ label: "badge", fg: "#6b7280", bg: "#dbeafe" }] })));
      const s511LeCli = spawnSync(process.execPath, [selfScript, s511FailLe, "--json"], { encoding: "utf8" });
      assert.equal(s511LeCli.status, 0, `S5-11: UTF-16 LE BOM snapshot must decode cleanly: ${s511LeCli.stderr}`);
      assert.equal(JSON.parse(s511LeCli.stdout).grayOnColor.violations.length, 1);

      const s511CleanBe = join(scratch, "s511-utf16be-clean.json");
      writeFileSync(s511CleanBe, toUtf16BeBom(JSON.stringify({ colors: [{ label: "ok", fg: "#ffffff", bg: "#1d4ed8" }] })));
      const s511BeCli = spawnSync(process.execPath, [selfScript, s511CleanBe, "--json"], { encoding: "utf8" });
      assert.equal(s511BeCli.status, 0, `S5-11 control: UTF-16 BE BOM clean snapshot must decode cleanly: ${s511BeCli.stderr}`);
      assert.equal(JSON.parse(s511BeCli.stdout).grayOnColor.violations.length, 0);

      const s511Bin = join(scratch, "s511-bin.json");
      writeFileSync(s511Bin, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1]));
      const s511BinCli = spawnSync(process.execPath, [selfScript, s511Bin, "--json"], { encoding: "utf8" });
      assert.equal(s511BinCli.status, 2, "S5-11 control: binary snapshot must still exit 2");

      // Round 8 Audit Fixes: S8-18 (trim before quote strip), S8-28 (single-axis button padding), S8-29 (exclude scale-*/size-* from expectedFonts)
      // S8-18: leading space before quoted font family normalizes cleanly in both multipage and brand checks
      const s818Multi = evaluateMultiPageConsistency([
        { route: "/", fontFamilies: ['"Inter", sans-serif'], fontSizes: [16] },
        { route: "/next", fontFamilies: [' "Inter", sans-serif'], fontSizes: [16] },
      ]);
      assert.equal(s818Multi.passed, true, `S8-18: ' "Inter", sans-serif' must match '"Inter", sans-serif' in multipage: ${JSON.stringify(s818Multi)}`);

      const s818MultiDrift = evaluateMultiPageConsistency([
        { route: "/", fontFamilies: [' "Inter", sans-serif'], fontSizes: [16] },
        { route: "/next", fontFamilies: [' "Georgia", serif'], fontSizes: [16] },
      ]);
      assert.equal(s818MultiDrift.passed, false, "S8-18 control: distinct trimmed/unquoted fonts still trigger multipage drift");

      // S8-18 + S8-29: system-ui + quoted Inter and typography.scale-display: "2rem"
      const s829Md = [
        "---",
        "colors:",
        '  canvas: "#ffffff"',
        '  ink: "#0f172a"',
        '  primary: "#1d4ed8"',
        "typography:",
        '  font-sans: "system-ui, \\"Inter\\", sans-serif"',
        '  scale-display: "2rem"',
        '  size-body: "1rem"',
        '  font-size: "16px"',
        "---",
        "# Brand Typography",
        "",
      ].join("\n");
      const s829Pass = evaluateBrandAgainstDesignMd(
        { colors: ["#ffffff", "#0f172a", "#1d4ed8"], fontFamilies: [' "Inter", sans-serif', 'system-ui, "Inter", sans-serif'] },
        s829Md
      );
      assert.equal(s829Pass.passed, true, `S8-18/S8-29: quoted Inter with leading space and scale-display must pass: ${JSON.stringify(s829Pass)}`);

      const s829Fail = evaluateBrandAgainstDesignMd(
        { colors: ["#ffffff", "#0f172a", "#1d4ed8"], fontFamilies: ["Comic Sans MS"] },
        s829Md
      );
      assert.equal(s829Fail.passed, false, "S8-29 control: undeclared Comic Sans MS must fail brand font check");
      assert.equal(s829Fail.drifts[0]?.expected, "inter", `S8-29 control: expectedFonts must exclude 2rem/1rem/16px: ${JSON.stringify(s829Fail.drifts)}`);

      // S8-28: omitted orthogonal padding axis on button does not zero-fill to 0px
      const s828Clean = evaluateTypographyCraft({
        containers: [
          { kind: "button", label: "save-btn", paddingY: 8 },
          { kind: "button", label: "wide-btn", paddingX: 12 },
        ],
      });
      assert.equal(s828Clean.counts.crampedPadding, 0, `S8-28: single-axis button padding must not zero-fill omitted axis: ${JSON.stringify(s828Clean.findings)}`);

      const s828Fail = evaluateTypographyCraft({
        containers: [
          { kind: "button", label: "tight-y-btn", paddingY: 2 },
          { kind: "button", label: "tight-x-btn", paddingX: 4 },
        ],
      });
      assert.equal(s828Fail.counts.crampedPadding, 2, "S8-28 control: genuinely cramped single-axis button padding still triggers");

      // Round 9 Audit Fixes: S9-02 (DTCG wrapped colors & color objects), S9-13 (array fontFamily + CSS font descriptors)
      // S9-02: DTCG { $type, $value } string & DTCG color object in DESIGN.md
      const s902ObjMd = [
        "---",
        "colors:",
        "  canvas:",
        '    $type: "color"',
        '    $value: "#ffffff"',
        "  ink:",
        '    value: "#0f172a"',
        "  primary:",
        '    $type: "color"',
        "    $value:",
        '      colorSpace: "srgb"',
        "      components: [0.11, 0.3, 0.85]",
        "---",
        "# S9-02 DTCG Color Object",
        "",
      ].join("\n");
      const s902ObjDrift = evaluateBrandAgainstDesignMd(
        { mode: "light", primaryColor: "#ef4444", colors: ["#ffffff", "#0f172a", "#ef4444"] },
        s902ObjMd
      );
      assert.equal(s902ObjDrift.passed, false, "S9-02: drifted primaryColor against DTCG colorSpace object must fail");
      assert.ok(
        s902ObjDrift.findings.some((f) => f.ruleId === "dsaf/brand-drift-fail") &&
          s902ObjDrift.drifts.some((d) => d.category === "color" && d.token === "primary"),
        `S9-02: expected primary dsaf/brand-drift-fail on DTCG colorSpace object: ${JSON.stringify(s902ObjDrift)}`
      );
      const s902ObjPass = evaluateBrandAgainstDesignMd(
        { mode: "light", primaryColor: "#1c4dd9", colors: ["#ffffff", "#0f172a", "#1c4dd9"] },
        s902ObjMd
      );
      assert.equal(s902ObjPass.passed, true, `S9-02 control: matching DTCG colorSpace object must pass: ${JSON.stringify(s902ObjPass.drifts)}`);

      const s902StrMd = [
        "---",
        "colors:",
        "  canvas:",
        '    $type: "color"',
        '    $value: "#ffffff"',
        "  ink:",
        '    value: "#0f172a"',
        "  primary:",
        '    $type: "color"',
        '    $value: "#1d4ed8"',
        "---",
        "# S9-02 DTCG String",
        "",
      ].join("\n");
      const s902StrDrift = evaluateBrandAgainstDesignMd(
        { mode: "light", primaryColor: "#ef4444", colors: ["#ffffff", "#0f172a", "#ef4444"] },
        s902StrMd
      );
      assert.equal(s902StrDrift.passed, false, "S9-02: drifted primaryColor against DTCG $value hex must fail");
      assert.ok(
        s902StrDrift.findings.some((f) => f.ruleId === "dsaf/brand-drift-fail") &&
          s902StrDrift.drifts.some((d) => d.category === "color" && d.token === "primary"),
        `S9-02: expected clean token key 'primary' (not 'primary.$value'): ${JSON.stringify(s902StrDrift)}`
      );
      const s902StrPass = evaluateBrandAgainstDesignMd(
        { mode: "light", primaryColor: "#1d4ed8", canvasColor: "#ffffff", inkColor: "#0f172a", colors: ["#ffffff", "#0f172a", "#1d4ed8"] },
        s902StrMd
      );
      assert.equal(s902StrPass.passed, true, `S9-02 control: matching DTCG $value hex must pass: ${JSON.stringify(s902StrPass.drifts)}`);

      // S9-13: array-valued fontFamily (raw & DTCG-wrapped) + CSS font descriptor exclusions
      const s913Md = [
        "---",
        "colors:",
        '  canvas: "#ffffff"',
        '  ink: "#0f172a"',
        '  primary: "#1d4ed8"',
        "typography:",
        '  font-sans: ["Inter", "sans-serif"]',
        "  font-mono:",
        '    $type: "fontFamily"',
        '    $value: ["JetBrains Mono", "monospace"]',
        '  font-display: "swap"',
        '  font-feature-settings: "cv02"',
        '  font-variation-settings: "wght 500"',
        '  font-optical-sizing: "auto"',
        '  font-synthesis: "none"',
        '  font-kerning: "normal"',
        '  font-variant: "tabular-nums"',
        '  font-stretch: "condensed"',
        '  font-style: "italic"',
        '  font-weight: "600"',
        '  font-size: "16px"',
        "---",
        "# S9-13 Font Array & Descriptors",
        "",
      ].join("\n");
      const s913Match = evaluateBrandAgainstDesignMd(
        { colors: ["#ffffff", "#0f172a", "#1d4ed8"], fontFamilies: ['"Inter", sans-serif', '"JetBrains Mono", monospace'] },
        s913Md
      );
      assert.equal(s913Match.passed, true, `S9-13: array-valued fontFamily (raw + DTCG) must pass: ${JSON.stringify(s913Match.drifts)}`);

      const s913DescriptorDrift = evaluateBrandAgainstDesignMd(
        { colors: ["#ffffff", "#0f172a", "#1d4ed8"], fontFamilies: ["swap"] },
        s913Md
      );
      assert.equal(s913DescriptorDrift.passed, false, "S9-13: CSS font-display value 'swap' must NOT count as an expected font");
      assert.equal(
        s913DescriptorDrift.drifts[0]?.expected,
        "inter, jetbrains mono",
        `S9-13: expectedFonts must exclude CSS font descriptors and keep only real families: ${JSON.stringify(s913DescriptorDrift.drifts)}`
      );

      // Round 10 Audit Fix: S10-04 (non-family nested typography leaves, CSS math/var functions, CSS font descriptor keywords)
      const s1004Md = [
        "---",
        "colors:",
        '  canvas: "#ffffff"',
        '  ink: "#0f172a"',
        '  primary: "#1d4ed8"',
        "typography:",
        "  sans:",
        '    fontFamily: ["Inter", "sans-serif"]',
        '    display: "swap"',
        '    style: "italic"',
        '    variant: "small-caps"',
        '    stretch: "condensed"',
        '    kerning: "normal"',
        '    optical-sizing: "auto"',
        '    synthesis: "none"',
        '    feature-settings: "cv02"',
        '    variation-settings: "wght 500"',
        '  display: "clamp(2rem, 4vw, 3.5rem)"',
        '  font-fluid: "var(--font-sans, 1rem)"',
        "---",
        "# S10-04 Nested Typography Descriptors",
        "",
      ].join("\n");
      const s1004Pass = evaluateBrandAgainstDesignMd(
        { colors: ["#ffffff", "#0f172a", "#1d4ed8"], fontFamilies: ['"Inter", sans-serif'] },
        s1004Md
      );
      assert.equal(s1004Pass.passed, true, `S10-04 control: declared Inter must pass: ${JSON.stringify(s1004Pass.drifts)}`);

      for (const badTok of ["swap", "italic", "small-caps", "4vw", "Comic Sans MS"]) {
        const s1004Fail = evaluateBrandAgainstDesignMd(
          { colors: ["#ffffff", "#0f172a", "#1d4ed8"], fontFamilies: [badTok] },
          s1004Md
        );
        assert.equal(s1004Fail.passed, false, `S10-04: '${badTok}' must NOT match expectedFonts`);
        assert.equal(
          s1004Fail.drifts[0]?.expected,
          "inter",
          `S10-04: expectedFonts must exclude nested descriptors & clamp/var (got ${JSON.stringify(s1004Fail.drifts)})`
        );
      }

      const s1004DisplayFamilyMd = [
        "---",
        "colors:",
        '  canvas: "#ffffff"',
        '  ink: "#0f172a"',
        '  primary: "#1d4ed8"',
        "typography:",
        "  sans:",
        '    fontFamily: ["Inter", "sans-serif"]',
        "  display:",
        '    fontFamily: ["Fraunces", "serif"]',
        "---",
        "# S10-04 Display FontFamily Control",
        "",
      ].join("\n");
      const s1004DisplayMatch = evaluateBrandAgainstDesignMd(
        { colors: ["#ffffff", "#0f172a", "#1d4ed8"], fontFamilies: ["Fraunces, serif"] },
        s1004DisplayFamilyMd
      );
      assert.equal(s1004DisplayMatch.passed, true, `S10-04 control: typography.display.fontFamily must still be extracted: ${JSON.stringify(s1004DisplayMatch.drifts)}`);
      const s1004DisplayDrift = evaluateBrandAgainstDesignMd(
        { colors: ["#ffffff", "#0f172a", "#1d4ed8"], fontFamilies: ["Comic Sans MS"] },
        s1004DisplayFamilyMd
      );
      assert.equal(s1004DisplayDrift.drifts[0]?.expected, "inter, fraunces");

      const s1004KwMd = [
        "---",
        "colors:",
        '  canvas: "#ffffff"',
        '  ink: "#0f172a"',
        '  primary: "#1d4ed8"',
        "typography:",
        '  font-sans: ["Inter", "block", "fallback", "optional", "auto", "oblique", "normal", "all-small-caps", "petite-caps", "unicase", "titling-caps", "calc(1rem + 1vw)"]',
        "---",
        "# S10-04 Keyword Filter",
        "",
      ].join("\n");
      const s1004KwDrift = evaluateBrandAgainstDesignMd(
        { colors: ["#ffffff", "#0f172a", "#1d4ed8"], fontFamilies: ["oblique"] },
        s1004KwMd
      );
      assert.equal(s1004KwDrift.passed, false);
      assert.equal(s1004KwDrift.drifts[0]?.expected, "inter");

      // Round 11 Audit Fix: S11-08 (top-level comma split respecting (...) before var/math/descriptor filter + bare typography.display)
      const s1108Md = [
        "---",
        "colors:",
        '  canvas: "#ffffff"',
        '  ink: "#0f172a"',
        '  primary: "#1d4ed8"',
        "typography:",
        '  font-sans: "var(--font-inter), Inter, sans-serif"',
        '  font-alt: "Inter, var(--font-fallback)"',
        '  font-nested: "var(--font-inter, \'Inter Fallback\'), Inter, sans-serif"',
        '  display: "Fraunces, serif"',
        '  font-display: "Comic Sans MS"',
        "  hero:",
        '    display: "swap"',
        '  card:',
        '    display: "clamp(2rem, 4vw, 3.5rem)"',
        "---",
        "# S11-08 Var & Display Font Extraction",
        "",
      ].join("\n");
      const s1108Match = evaluateBrandAgainstDesignMd(
        { colors: ["#ffffff", "#0f172a", "#1d4ed8"], fontFamilies: ['"Inter", sans-serif', "Fraunces, serif"] },
        s1108Md
      );
      assert.equal(s1108Match.passed, true, `S11-08 control: matching Inter + Fraunces must pass: ${JSON.stringify(s1108Match.drifts)}`);
      for (const badFont of ["var(--font-fallback)", "swap", "clamp(2rem, 4vw, 3.5rem)", "Comic Sans MS"]) {
        const s1108Drift = evaluateBrandAgainstDesignMd(
          { colors: ["#ffffff", "#0f172a", "#1d4ed8"], fontFamilies: [badFont] },
          s1108Md
        );
        assert.equal(s1108Drift.passed, false, `S11-08: '${badFont}' must not match expectedFonts`);
        assert.equal(
          s1108Drift.drifts[0]?.expected,
          "inter, fraunces",
          `S11-08: expectedFonts must keep inter + fraunces and drop var/clamp/swap/font-display (got ${JSON.stringify(s1108Drift.drifts)})`
        );
      }

      // Round 12 Audit Fixes: S12-11 (bare display restriction + CSS display keywords), S12-12 (comments in splitFontStackTokens), S12-18 (extractPrimaryFontName quoted commas)
      const s1211Md = [
        "---",
        "colors:",
        '  canvas: "#ffffff"',
        '  ink: "#0f172a"',
        '  primary: "#1d4ed8"',
        "typography:",
        '  font-sans: "Inter, sans-serif"',
        "  display:",
        '    textTransform: "uppercase"',
        '    color: "#0f172a"',
        "  hero:",
        '    display: "inline-flex"',
        "  gridSection:",
        '    display: "grid"',
        "  hiddenSlot:",
        '    display: "none"',
        "components:",
        "  button:",
        '    display: "inline-flex"',
        "  card:",
        '    display: "Fraunces"',
        "---",
        "# S12-11 Display Font Restriction",
        "",
      ].join("\n");
      const s1211Pass = evaluateBrandAgainstDesignMd(
        { colors: ["#ffffff", "#0f172a", "#1d4ed8"], fontFamilies: ["Inter, sans-serif"] },
        s1211Md
      );
      assert.equal(s1211Pass.passed, true, `S12-11: component/non-font display entries must not fail Inter: ${JSON.stringify(s1211Pass.drifts)}`);
      const s1211Drift = evaluateBrandAgainstDesignMd(
        { colors: ["#ffffff", "#0f172a", "#1d4ed8"], fontFamilies: ["Comic Sans MS"] },
        s1211Md
      );
      assert.equal(s1211Drift.passed, false);
      assert.equal(s1211Drift.drifts[0]?.expected, "inter", `S12-11: expectedFonts must exclude components.*.display, nested typography.display.<nonFont>, and CSS display keywords: ${JSON.stringify(s1211Drift.drifts)}`);

      const s1211CtrlMd = [
        "---",
        "colors:",
        '  canvas: "#ffffff"',
        '  ink: "#0f172a"',
        '  primary: "#1d4ed8"',
        "typography:",
        '  display: "Fraunces, serif"',
        "components:",
        "  button:",
        '    display: "inline-flex"',
        "---",
        "# S12-11 Bare Display Control",
        "",
      ].join("\n");
      const s1211Ctrl = evaluateBrandAgainstDesignMd(
        { colors: ["#ffffff", "#0f172a", "#1d4ed8"], fontFamilies: ["Fraunces, serif"] },
        s1211CtrlMd
      );
      assert.equal(s1211Ctrl.passed, true, `S12-11 control: bare typography.display must still match: ${JSON.stringify(s1211Ctrl.drifts)}`);
      assert.equal(s1211Ctrl.brandScore, 100);

      // S12-12: CSS /* ... */ comments outside quotes in splitFontStackTokens
      const s1212Md = [
        "---",
        "colors:",
        '  canvas: "#ffffff"',
        '  ink: "#0f172a"',
        '  primary: "#1d4ed8"',
        "typography:",
        '  font-sans: \'/* primary, font */ "Inter", var(--x, /* ) fallback */ "Space Grotesk"), sans-serif\'',
        '  font-quote: \'"Font /* literal */", sans-serif\'',
        '  font-space: "Space /* mid */ Grotesk, sans-serif"',
        "---",
        "# S12-12 Font Stack Comments",
        "",
      ].join("\n");
      const s1212Pass = evaluateBrandAgainstDesignMd(
        { colors: ["#ffffff", "#0f172a", "#1d4ed8"], fontFamilies: ["Inter, sans-serif", "Space Grotesk"] },
        s1212Md
      );
      assert.equal(s1212Pass.passed, true, `S12-12: CSS comments in font stack must be stripped outside quotes: ${JSON.stringify(s1212Pass.drifts)}`);
      assert.equal(s1212Pass.brandScore, 100);
      const s1212QuoteCtrl = evaluateBrandAgainstDesignMd(
        { colors: ["#ffffff", "#0f172a", "#1d4ed8"], fontFamilies: ['"Font /* literal */", sans-serif'] },
        s1212Md
      );
      assert.equal(s1212QuoteCtrl.passed, true, `S12-12 control: comment syntax inside quotes must stay literal: ${JSON.stringify(s1212QuoteCtrl.drifts)}`);
      const s1212Drift = evaluateBrandAgainstDesignMd(
        { colors: ["#ffffff", "#0f172a", "#1d4ed8"], fontFamilies: ["Comic Sans MS"] },
        s1212Md
      );
      assert.equal(s1212Drift.drifts[0]?.expected, "inter, font /* literal */, space grotesk");

      // S12-18: extractPrimaryFontName preserves quoted commas and ignores leading CSS comments
      const s1218Drift = evaluateMultiPageConsistency([
        { route: "/", fontFamilies: ['"Foo, Inc", sans-serif'] },
        { route: "/next", fontFamilies: ['"Foo, Bar", sans-serif'] },
      ]);
      assert.equal(s1218Drift.passed, false, "S12-18: distinct quoted comma-containing font families must trigger multipage drift");
      assert.equal(s1218Drift.consistencyScore, 0);
      const s1218Match = evaluateMultiPageConsistency([
        { route: "/", fontFamilies: ['"Foo, Inc", sans-serif'] },
        { route: "/next", fontFamilies: ['/* lead, comment */ "Foo, Inc", Georgia'] },
      ]);
      assert.equal(s1218Match.passed, true, `S12-18 control: identical quoted comma font with comment must match: ${JSON.stringify(s1218Match)}`);
      assert.equal(s1218Match.consistencyScore, 100);
    }

    {
      // R14-tokens-81: lines that run down (writing-mode: vertical-rl) are as long as the box is high. Sizes as Chromium gives them.
      const text = "The quick brown fox jumps over the lazy dog and then it walks home again. ".repeat(4);
      const lineLength = (box) => evaluateTypographyCraft({ proseBlocks: [{ tag: "p", isProse: true, isWrapped: true, fontSize: 16, lineHeight: 24, text, ...box }] }).findings.filter((f) => f.ruleId === "dsaf/craft-line-length").map((f) => /~\d+ch/.exec(f.message)[0]);
      for (const [box, want] of [
        [{ width: 240, height: 475, lineCount: 10, longestLineChars: 64 }, []],
        [{ width: 280, height: 515, lineCount: 10, longestLineChars: 64 }, []], // with a padding
        [{ width: 144, height: 850, lineCount: 6, longestLineChars: 113 }, ["~102ch"]],
        [{ width: 720, height: 150, lineCount: 30, longestLineChars: 21 }, ["~18ch"]],
        [{ width: 1100, height: 96, lineCount: 4, longestLineChars: 148 }, ["~132ch"]],
        [{ width: 150, height: 720, lineCount: 30, longestLineChars: 21 }, ["~18ch"]],
        [{ width: 480, height: 240, lineCount: 10, longestLineChars: 65 }, []],
      ]) {
        assert.deepEqual(lineLength(box), want, `R14-tokens-81: ${JSON.stringify(box)}`);
      }
    }

    console.log(`AUDIT_CRAFT_SLOP_SELF_TEST_PASSED (v${CRAFT_SLOP_VERSION} gray-on-color + concentric + rhythm + 13 craft + advisory AI-slop + multipage + DESIGN.md brand)`);
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
