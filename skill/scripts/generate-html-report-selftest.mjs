/**
 * DSAF HTML report self-test suite (`node generate-html-report.mjs --self-test`).
 *
 * Loaded on demand by `runSelfTest()` in generate-html-report.mjs, so normal report rendering never parses this file.
 * Module internals arrive through one explicit object built in generate-html-report.mjs; `HTML_REPORT_MODULE_URL` is
 * generate-html-report.mjs's own `import.meta.url`, so every re-spawn below still runs generate-html-report.mjs, not this file.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDsafGeneratedText } from "./config.mjs";
import { trySymlink } from "./lib/fs-safe.mjs";
import { createSections } from "./sections-selftest.mjs";

export function runSelfTest({
  HTML_REPORT_MODULE_URL,
  HTML_REPORT_VERSION,
  renderHtmlReport,
}) {
  // Sections: every one runs even after a failure, and `--filter <id>` runs a part (sections-selftest.mjs).
  const { section, finish } = createSections();
  // Read by several sections, so built outside them.
  const htmlSelfPath = fileURLToPath(HTML_REPORT_MODULE_URL);
  const nullHtml = renderHtmlReport(null);
  const r27EmptyDateHtml = renderHtmlReport({});
  const manyFindings = Array.from({ length: 65 }, (_, i) => ({
    ruleId: i === 0 ? "dsaf/no-outline-none-naked" : `dsaf/rule-${i}`,
    tier: i === 0 ? "floor" : "reflex",
    file: "src/btn.css",
    line: i + 1,
    message: i === 0 ? "Removed `outline: none` focus ring" : `Issue #${i}`,
    personaIds: ["P01"],
  }));
  const baseSummary = {
    schema: "dsaf-audit/1",
    engine_version: HTML_REPORT_VERSION,
    generated: "2026-11-27T00:00:00Z",
    target: "C:\\repos\\demo-shop",
    passed: false,
    ciGate: { floor: 1, reflex: 64, finish: 0, waived: 0, unusedIgnores: 0 },
    recon: { recommendedMode: "C", topologyLabel: "Product on DS", surfaceMode: "operate" },
    tokens: { filesScanned: { uiAndStyle: 12 }, dtcgTokenCount: 24, drift: { tokenCompliancePct: 92, hardcodedColorHits: 1 } },
    personas: {
      count: 1,
      items: [{ id: "P01", name: "Keyboard User <script>", axis: "Keyboard", viewport: "1280x800", source: "signal:baseline", impactedCount: 1, findingRules: ["dsaf/no-outline-none-naked"] }],
    },
    ciFindings: manyFindings,
  };
  section("escaping-and-structure", () => {
    const html = renderHtmlReport(baseSummary, { previewHref: "javascript:alert(1)" });
    assert.match(html, /<h1>demo-shop<\/h1>/, "Must extract Windows repo basename");
    assert.doesNotMatch(html, /javascript:alert/, "Must reject unsafe javascript: previewHref");
    assert.doesNotMatch(
      renderHtmlReport(baseSummary, { previewHref: "java\tscript:alert(1)" }),
      /Open Preview Shell/,
      "Must reject control-char javascript URL bypass"
    );
    assert.doesNotMatch(
      renderHtmlReport(baseSummary, { previewHref: "\\\\evil.com/phish" }),
      /Open Preview Shell/,
      "Must reject backslash protocol-relative URL bypass"
    );
    assert.doesNotMatch(
      renderHtmlReport(baseSummary, { previewHref: "\x01javascript:alert(1)" }),
      /Open Preview Shell/,
      "Must reject C0 prefix javascript URL bypass"
    );
    assert.doesNotMatch(html, /--accent-fg|btn-secondary/, "Must omit unused CSS vars/classes");
    assert.match(html, /<code>outline: none<\/code>/, "Must format backtick code spans");
    assert.match(html, /Showing 60 of 65 active findings/, "Must indicate >60 findings truncation");
    assert.match(html, /role="table"/, "Must preserve ARIA table roles for responsive cards");
    assert.match(html, /data-label="Signal"/, "Mobile cell label must match Signal header");
    assert.match(html, /DSAF Audit Report/);
    assert.match(html, /&lt;script&gt;/, "Must HTML-escape untrusted labels");
    assert.match(html, /dsaf\/no-outline-none-naked/);
    assert.match(html, /hidden="until-found"/);
    assert.doesNotMatch(html, /aria-controls=/, "Tabs must omit aria-controls per modern tabs guidance");
    assert.match(html, /clip-path:\s*inset\(50%\)/, "Skip link must hide via clip-path instead of off-screen left coordinate");
    assert.doesNotMatch(html, /left:\s*-9999px/, "Skip link must not trigger mobile clippedTargets via -9999px");
    assert.ok(isDsafGeneratedText(html.slice(0, 1024), ".html"), "Report must carry the dsaf generator meta in its first bytes so later scans skip it");

    const safeHtml = renderHtmlReport(baseSummary, { previewHref: "./preview-shell.html" });
    assert.match(safeHtml, /href="\.\/preview-shell\.html"/, "Relative previewHref must render");
    assert.match(safeHtml, /addEventListener\("storage"/, "Report must sync manual theme across tabs via storage listener");
    assert.match(safeHtml, /meta\.content = manualTheme === "light" \|\| manualTheme === "dark" \? manualTheme : "light dark"/, "Report matchMedia handler must apply stored manualTheme to meta.content");

    const scratch = mkdtempSync(join(tmpdir(), "dsaf-html-report-test-"));
    try {
      const inJson = join(scratch, "summary.json");
      const outHtml = join(scratch, "report.html");
      writeFileSync(inJson, JSON.stringify(baseSummary), "utf8");
      const rendered = renderHtmlReport(JSON.parse(readFileSync(inJson, "utf8")), { previewHref: "./preview-shell.html" });
      writeFileSync(outHtml, rendered, "utf8");
      assert.match(readFileSync(outHtml, "utf8"), /DSAF Audit Report/);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  section("malformed-summary", () => {
    // Round 10 regressions (R10-A3-11): resilient null/malformed summary handling, NaN% guard, and ciGate ?? 0 defaults
    assert.match(nullHtml, /DSAF Audit Report/);
    const partialHtml = renderHtmlReport({
      target: "x",
      ciFindings: [null],
      ciGate: { floor: 1 },
      tokens: { drift: { tokenCompliancePct: Number.NaN } },
      personas: { items: [null, { id: "P01", name: "A", axis: "B", impactedCount: 1, findingRules: "dsaf/rule" }] },
    });
    assert.doesNotMatch(partialHtml, /NaN%/, "NaN tokenCompliancePct must fall back to N/A");
    assert.match(partialHtml, /<p class="stat-label">Reflex Warnings<\/p>\s*<p class="stat-val">0<\/p>/, "Missing ciGate.reflex must default to 0");
    assert.match(partialHtml, /\[role="tab"\]:focus-visible,\s*\.table-wrap:focus-visible\s*\{\s*outline-offset:\s*-2px;\s*\}/, "Tabs and scrollable table-wrap must inset focus ring so overflow containers never clip outline");
    assert.match(partialHtml, /\.table-wrap\s*\{[^}]*border-radius:\s*inherit;/, "table-wrap must inherit container radius");
  });

  section("cli-usage-errors", () => {
    assert.equal(spawnSync(process.execPath, [htmlSelfPath, "--unknown-flag"], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [htmlSelfPath, "--input", "   ", "--out", "report.html"], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [htmlSelfPath, "--input", "summary.json", "--out", "   "], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [htmlSelfPath, "--input", "nonexistent-r23.json", "--out", "report.html"], { encoding: "utf8" }).status, 2);
  });

  section("out-symlink-and-cli-entry", () => {
    // Round 25 & Round 28 regressions (A4-H1 live leaf symlink on --out, A4-L1 symlinked CLI entry, CWD-independent checks)
    const r25Scratch = mkdtempSync(join(tmpdir(), "dsaf-html-r25-"));
    try {
      const r25In = join(r25Scratch, "summary.json");
      const r25Secret = join(r25Scratch, "secret.html");
      const r25SymOut = join(r25Scratch, "out-sym.html");
      const r25CliSym = join(r25Scratch, "html-cli-sym.mjs");
      writeFileSync(r25In, JSON.stringify(baseSummary), "utf8");
      writeFileSync(r25Secret, "<!-- untouched -->");
      const r25SymOutOk = trySymlink(r25Secret, r25SymOut, "file");
      const r25CliSymOk = trySymlink(htmlSelfPath, r25CliSym, "file");
      assert.equal(spawnSync(process.execPath, [htmlSelfPath, "--input", r25In, "--out", "report.html", "--preview-href", "   "], { encoding: "utf8" }).status, 2);
      assert.equal(spawnSync(process.execPath, [htmlSelfPath, "--input", r25In, "--out", "report.html", "--title", "   "], { encoding: "utf8" }).status, 2);
      assert.equal(spawnSync(process.execPath, [htmlSelfPath, "--input", r25In, "--out", r25Scratch], { encoding: "utf8" }).status, 2);
      if (r25SymOutOk) {
        assert.equal(spawnSync(process.execPath, [htmlSelfPath, "--input", r25In, "--out", r25SymOut], { encoding: "utf8" }).status, 2);
        assert.equal(readFileSync(r25Secret, "utf8"), "<!-- untouched -->");
      }
      if (r25CliSymOk) {
        assert.equal(spawnSync(process.execPath, [r25CliSym, "--help"], { encoding: "utf8" }).status, 0);
      }
    } finally {
      rmSync(r25Scratch, { recursive: true, force: true });
    }
  });

  section("empty-date-pill", () => {
    // Round 27 (A4-L1): empty/missing summary.generated must not render an empty .pill capsule
    assert.ok(!r27EmptyDateHtml.includes('<span class="pill"></span>'), "Missing generated date must omit empty .pill capsule");
  });

  section("malformed-telemetry", () => {
    // Round 33 (A4-L5): malformed telemetry counters, whitespace title, case-insensitive tier, invalid impactedCount fallback
    const r33ReportHtml = renderHtmlReport(
      {
        target: "/workspace/my-dsaf-app",
        ciGate: { floor: "bad", reflex: "3", waived: null, unusedIgnores: "bad" },
        ciFindings: [{ ruleId: "dsaf/no-100vw", tier: "FLOOR", file: "a.css", line: 1, message: "100vw" }],
        tokens: {
          filesScanned: { uiAndStyle: "bad" },
          dtcgTokenCount: "12",
          drift: {
            hardcodedColorHits: "bad",
            colorTokenRefs: 4,
            semanticOrphanCount: NaN,
            paletteScaleUnusedCount: "2",
            importantOverrides: undefined,
            offGridSpacingHits: "bad",
          },
        },
        personas: {
          items: [{ id: "P01", name: "Screen Reader", axis: "Accessibility", impactedCount: "invalid", findingRules: ["dsaf/no-100vw"] }],
        },
      },
      { title: "   " }
    );
    assert.match(r33ReportHtml, /my-dsaf-app/, "R33 A4-L5: whitespace title must fall back to target basename");
    assert.ok(!r33ReportHtml.includes(">NaN<") && !r33ReportHtml.includes(">bad<"), "R33 A4-L5: malformed numbers must sanitize cleanly");
    assert.match(r33ReportHtml, /class="pill pill--fail">Floor</, "R33 A4-L5: uppercase tier FLOOR must render Floor badge");
    assert.match(r33ReportHtml, />1 issue</, "R33 A4-L5: invalid impactedCount must fall back to findingRules.length");
  });

  section("regression-diff-status", () => {
    // Round 43 (R42-A3-H11 regressionDiff status visibility):
    const r43RegHtml = renderHtmlReport({
      target: "/workspace/my-dsaf-app",
      passed: false,
      regressionDiff: { passed: false, output: "Scorecard regressed: before.total dropped by 12.0" },
    });
    assert.match(r43RegHtml, /Regression Diff/);
    assert.match(r43RegHtml, /Scorecard regressed: before\.total dropped by 12\.0/);
    assert.ok(!nullHtml.includes("Regression Diff"), "Default HTML report without regressionDiff must omit Regression Diff banner");
  });

  section("impacted-count", () => {
    // R57 A4-L3: boolean/array/empty-string impactedCount must NOT coerce to 1 or 0
    const r57Html = renderHtmlReport({
      target: "/workspace/my-dsaf-app",
      personas: {
        count: 4,
        items: [
          { id: "p-bool", name: "Bool Persona", axis: "a11y", impactedCount: true, findingRules: [] },
          { id: "p-arr", name: "Arr Persona", axis: "contrast", impactedCount: [1], findingRules: [] },
          { id: "p-empty", name: "Empty Persona", axis: "motion", impactedCount: "", findingRules: ["dsaf/rule-1", "dsaf/rule-2"] },
          { id: "p-str", name: "StrNum Persona", axis: "touch", impactedCount: "5", findingRules: [] },
        ],
      },
    });
    assert.doesNotMatch(r57Html, />1 issue</, "R57 A4-L3: boolean true / [1] impactedCount must not coerce to 1");
    assert.match(r57Html, /Bool Persona[\s\S]*?>Clean</, "R57 A4-L3: Bool Persona with [] findingRules falls back to Clean");
    assert.match(r57Html, /Arr Persona[\s\S]*?>Clean</, "R57 A4-L3: Arr Persona with [] findingRules falls back to Clean");
    assert.match(r57Html, /Empty Persona[\s\S]*?>2 issues</, "R57 A4-L3: Empty Persona must fall back to findingRules.length (2)");
    assert.match(r57Html, /StrNum Persona[\s\S]*?>5 issues</, "R57 A4-L3: numeric string impactedCount '5' still parses cleanly");
  });

  section("regression-diff-banner", () => {
    // R59 #11: Regression Diff banner ignores Markdown H1 header and surfaces [audit-diff] summary
    const r59RegHtml = renderHtmlReport({
      target: "/workspace/my-dsaf-app",
      passed: false,
      regressionDiff: {
        passed: false,
        output: "# DSAF No-Silent-Regression Diff\n\n[audit-diff] Blocked: 1 unresolved regression(s).",
      },
    });
    assert.match(r59RegHtml, /\[audit-diff\] Blocked: 1 unresolved regression\(s\)\./, "R59 #11: banner must display [audit-diff] summary line");
    assert.doesNotMatch(r59RegHtml, /# DSAF No-Silent-Regression Diff/, "R59 #11: banner must not show raw H1 heading");
  });

  section("persona-ids", () => {
    // Round 150: distinguish personaIds: [] ("None") from omitted personaIds ("All")
    const r150PersonaHtml = renderHtmlReport({
      target: "/workspace/my-dsaf-app",
      ciFindings: [
        { ruleId: "dsaf/r-empty", tier: "floor", file: "a.tsx", line: 1, message: "empty personas", personaIds: [] },
        { ruleId: "dsaf/r-omit", tier: "floor", file: "b.tsx", line: 2, message: "omitted personas" },
        { ruleId: "dsaf/r-list", tier: "floor", file: "c.tsx", line: 3, message: "listed personas", personaIds: ["P01", "P02"] },
      ],
    });
    assert.match(r150PersonaHtml, /dsaf\/r-empty[\s\S]*?<td role="cell" data-label="Personas"><span class="mono-text">None<\/span><\/td>/);
    assert.match(r150PersonaHtml, /dsaf\/r-omit[\s\S]*?<td role="cell" data-label="Personas"><span class="mono-text">All<\/span><\/td>/);
    assert.match(r150PersonaHtml, /dsaf\/r-list[\s\S]*?<td role="cell" data-label="Personas"><span class="mono-text">P01, P02<\/span><\/td>/);
  });

  section("design-md", () => {
    // Wave 1 Integration: DESIGN.md badge & telemetry cells when present, omitted cleanly when absent
    const dmHtml = renderHtmlReport({
      target: "/workspace/my-dsaf-app",
      designMd: { file: "DESIGN.md", format: "schema-a", passed: true, contrastFailures: 0, completenessScorePct: 100, completenessGaps: 0 },
    });
    assert.match(dmHtml, /DESIGN\.md: PASS \(100%\)/);
    assert.match(dmHtml, /DESIGN\.md Contract/);
    assert.match(dmHtml, /0 fail\(s\) · 100% \(0 gaps\)/);
    assert.doesNotMatch(r27EmptyDateHtml, /DESIGN\.md Contract/, "Default empty renderHtmlReport({}) must omit DESIGN.md cells");
    assert.doesNotMatch(r27EmptyDateHtml, /Runtime Craft &amp; AI-Slop/, "Default empty renderHtmlReport({}) must omit Wave 2 runtime cells");
  });

  section("runtime-incomplete", () => {
    // R13: an unloaded runtime target reads INCOMPLETE, like the text and Markdown outputs; any other failure stays FAIL.
    const r13IncHtml = renderHtmlReport({ target: "/workspace/my-dsaf-app", passed: false, ciVerdict: { status: "incomplete" }, runtime: { allPassed: false, coverageStatus: "incomplete", unanalysedTargets: [{ target: "http://127.0.0.1:9/b", reason: "net::ERR_CONNECTION_REFUSED" }] } });
    assert.match(r13IncHtml, /<span class="pill pill--fail">INCOMPLETE<\/span>/);
    const r13FailHtml = renderHtmlReport({ target: "/workspace/my-dsaf-app", passed: false, runtime: { allPassed: false, coverageStatus: "complete" } });
    assert.match(r13FailHtml, /<span class="pill pill--fail">FAIL<\/span>/);
    assert.match(renderHtmlReport({ target: "/workspace/my-dsaf-app", passed: true }), /<span class="pill pill--pass">PASS<\/span>/);
    // R14-gate-5: a passing run that left files out, or analysed none, does not read PASS.
    assert.match(renderHtmlReport({ target: "/workspace/my-dsaf-app", passed: true, ciVerdict: { status: "partial", passed: true, coverageStatus: "partial" } }), /<span class="pill pill--warn">PARTIAL<\/span>/);
    assert.match(renderHtmlReport({ target: "/workspace/my-dsaf-app", passed: true, ciVerdict: { status: "no_files", passed: true, coverageStatus: "no_files" } }), /<span class="pill pill--warn">NO FILES<\/span>/);
  });

  section("runtime-craft", () => {
    // Wave 2 Integration: Runtime Craft, Slop & Brand Drift telemetry when present
    const w2RtHtml = renderHtmlReport({
      target: "/workspace/my-dsaf-app",
      runtime: {
        allPassed: false,
        craftQuality: { floorPassed: true },
        slopScore: { slopScore: 18, grade: "B" },
        brandDrift: { passed: false, brandScore: 72, drifts: [{ category: "color" }] },
      },
    });
    assert.match(w2RtHtml, /AI-Slop: 18\/100 \(B\)/);
    assert.match(w2RtHtml, /Brand: FAIL \(72%\)/);
    assert.match(w2RtHtml, /Runtime Craft &amp; AI-Slop/);
    assert.match(w2RtHtml, /Live Brand &amp; Browser Probes/);
  });

  section("adoption-diff-baseline-evidence", () => {
    // Wave 3 Integration: adoption, diffClassification & findingBaselineDiff telemetry when present, omitted cleanly when absent
    assert.doesNotMatch(r27EmptyDateHtml, /DS Component Adoption/, "Default empty renderHtmlReport({}) must omit Wave 3 adoption cells");
    assert.doesNotMatch(r27EmptyDateHtml, /Visual-Impact PR Diff/, "Default empty renderHtmlReport({}) must omit Wave 3 diffClassification cells");
    assert.doesNotMatch(r27EmptyDateHtml, /Finding Baseline Diff/, "Default empty renderHtmlReport({}) must omit Wave 3 baselineDiff cells");
    const w3Html = renderHtmlReport({
      target: "/workspace/my-dsaf-app",
      adoption: {
        componentAdoptionPct: 75,
        dsInstances: 15,
        totalOpportunities: 20,
        deprecatedPropHits: 1,
        propsSpreadCount: 2,
        inlineStyleOverrides: 1,
        classNameColorSpacingOverrides: 3,
        storyCoveragePct: 80,
        coveredComponentsCount: 4,
        exportedComponentsCount: 5,
      },
      diffClassification: {
        bucket: "appearance-only",
        score: 11,
        recommendedChecks: ["tokens", "design-md", "contrast", "visual-diff"],
      },
      findingBaselineDiff: {
        newCount: 1,
        baselinedCount: 4,
        resolvedCount: 2,
      },
    });
    assert.match(w3Html, /Adoption: 75%/);
    assert.match(w3Html, /Diff: appearance-only \(11\)/);
    assert.match(w3Html, /Baseline: 1 new \/ 4 baselined/);
    assert.match(w3Html, /DS Component Adoption/);
    assert.match(w3Html, /Visual-Impact PR Diff/);
    assert.match(w3Html, /Finding Baseline Diff/);

    const w6Html = renderHtmlReport({
      ...baseSummary,
      runtime: {
        allPassed: false,
        craftQuality: { floorPassed: true },
        slopScore: { slopScore: 5, grade: "A" },
        forensicResilience: {
          focusPixelPassed: false,
          textSpacingPassed: true,
          zoom200Passed: true,
          iosInputZoomPassed: true,
          darkLightPatches: 1,
        },
        annotatedScreenshots: [{ file: "<bad>.html", path: "reports/annotated-1.png", count: 3 }],
      },
    });
    assert.match(w6Html, /Forensic Browser 2\.0/);
    assert.match(w6Html, /Annotated Failure Evidence/);
    assert.match(w6Html, /&lt;bad&gt;\.html/);
    assert.match(w6Html, /3 boxes/);
  });

  section("inline-screenshots", () => {
    // Wave 8: --inline-screenshots embeds local PNG as base64 data URI while rejecting missing/escaped/symlink/oversized paths
    const w8Scratch = mkdtempSync(join(tmpdir(), "dsaf-html-inline-test-"));
    try {
      const baseSub = join(w8Scratch, "base");
      const cwdSub = join(w8Scratch, "cwd");
      const outsideSub = join(w8Scratch, "outside");
      mkdirSync(baseSub, { recursive: true });
      mkdirSync(cwdSub, { recursive: true });
      mkdirSync(outsideSub, { recursive: true });
      const pngBytes = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cf0000000002010186259e2e0000000049454e44ae426082", "hex");
      const tinyPngPath = join(baseSub, "tiny-fail.png");
      writeFileSync(tinyPngPath, pngBytes);
      writeFileSync(join(cwdSub, "cwd-fail.png"), pngBytes);
      writeFileSync(join(outsideSub, "outside-fail.png"), pngBytes);
      const bigPngPath = join(baseSub, "oversized.png");
      writeFileSync(bigPngPath, Buffer.concat([pngBytes, Buffer.alloc(512 * 1024 + 16, 0)]));
      const symShotOk = trySymlink(join(outsideSub, "outside-fail.png"), join(baseSub, "sym-escape.png"), "file");
      const inlineHtml = renderHtmlReport(
        {
          ...baseSummary,
          runtime: {
            annotatedScreenshots: [
              { file: "app.html", path: "tiny-fail.png", count: 2 },
              { file: "missing.html", path: "does-not-exist.png", count: 1 },
              { file: "trav.html", path: "../outside/outside-fail.png", count: 1 },
              { file: "big.html", path: "oversized.png", count: 1 },
              ...(symShotOk ? [{ file: "sym.html", path: "sym-escape.png", count: 1 }] : []),
            ],
          },
        },
        { inlineScreenshots: true, baseDir: baseSub }
      );
      assert.match(inlineHtml, /src="data:image\/png;base64,iVBORw0KGgo/);
      assert.equal((inlineHtml.match(/class="gallery-img"/g) || []).length, 1, "C-39: traversal, symlink outside baseDir, and >512KB images must not inline");

      // C-16: baseDirs allows inlining annotated-failures*.png from cwd while still blocking escapes
      const multiBaseHtml = renderHtmlReport(
        {
          ...baseSummary,
          runtime: {
            annotatedScreenshots: [
              { file: "cwd.html", path: "cwd-fail.png", count: 1 },
              { file: "trav.html", path: "../outside/outside-fail.png", count: 1 },
            ],
          },
        },
        { inlineScreenshots: true, baseDirs: [baseSub, cwdSub] }
      );
      assert.equal((multiBaseHtml.match(/class="gallery-img"/g) || []).length, 1, "C-16: baseDirs inlines cwd screenshot while blocking traversal");

      // C-05: CLI --out symlink escape inside target git repo rejected even when --input is outside that repo
      const c05Repo = join(w8Scratch, "c05-repo");
      const c05Out = join(w8Scratch, "c05-outside");
      mkdirSync(join(c05Repo, ".git"), { recursive: true });
      mkdirSync(c05Out, { recursive: true });
      const c05ExtInput = join(outsideSub, "ext-summary.json");
      writeFileSync(c05ExtInput, JSON.stringify(baseSummary));
      const c05SymOk = trySymlink(c05Out, join(c05Repo, "sym"), "dir");
      if (c05SymOk) {
        const c05Cli = spawnSync(
          process.execPath,
          [fileURLToPath(HTML_REPORT_MODULE_URL), "--input", c05ExtInput, "--out", join(c05Repo, "sym", "pwn.html")],
          { encoding: "utf8" }
        );
        assert.equal(c05Cli.status, 2, "C-05: CLI --out via repo symlink must fail even when --input is outside repo");
        assert.equal(existsSync(join(c05Out, "pwn.html")), false);
      }

      const badJsonIn = join(w8Scratch, "bad-summary.json");
      writeFileSync(badJsonIn, "{broken");
      const badJsonCli = spawnSync(
        process.execPath,
        [fileURLToPath(HTML_REPORT_MODULE_URL), "--input", badJsonIn, "--out", join(w8Scratch, "bad.html")],
        { encoding: "utf8" }
      );
      assert.equal(badJsonCli.status, 2, "malformed --input JSON must exit 2");
      const hugeJsonIn = join(w8Scratch, "huge-summary.json");
      writeFileSync(hugeJsonIn, "{}");
      truncateSync(hugeJsonIn, 50_000_001);
      const hugeJsonCli = spawnSync(
        process.execPath,
        [fileURLToPath(HTML_REPORT_MODULE_URL), "--input", hugeJsonIn, "--out", join(w8Scratch, "huge.html")],
        { encoding: "utf8" }
      );
      assert.equal(hugeJsonCli.status, 2, "R21-SEC-L1: >50 MB --input JSON must exit 2 without reading");

      // C5-01: UTF-8 BOM-prefixed --input JSON parses cleanly
      const bomSummaryIn = join(w8Scratch, "bom-summary.json");
      const bomSummaryOut = join(w8Scratch, "bom-report.html");
      writeFileSync(bomSummaryIn, `\uFEFF${JSON.stringify(baseSummary)}`);
      const bomCli = spawnSync(
        process.execPath,
        [fileURLToPath(HTML_REPORT_MODULE_URL), "--input", bomSummaryIn, "--out", bomSummaryOut],
        { encoding: "utf8" }
      );
      assert.equal(bomCli.status, 0, `C5-01: BOM --input must succeed: ${bomCli.stderr}`);
      assert.match(readFileSync(bomSummaryOut, "utf8"), /DSAF Audit Report/);
      const bomBadIn = join(w8Scratch, "bom-bad.json");
      writeFileSync(bomBadIn, "\uFEFF{broken");
      assert.equal(
        spawnSync(
          process.execPath,
          [fileURLToPath(HTML_REPORT_MODULE_URL), "--input", bomBadIn, "--out", join(w8Scratch, "bom-bad.html")],
          { encoding: "utf8" }
        ).status,
        2,
        "C5-01 control: malformed BOM JSON must still exit 2"
      );

      // C8-08: UTF-16LE/BE BOM --input JSON decodes cleanly; binary --input exits 2
      const sumJson = JSON.stringify(baseSummary);
      const u16LeIn = join(w8Scratch, "u16le-summary.json");
      const u16BeIn = join(w8Scratch, "u16be-summary.json");
      const binIn = join(w8Scratch, "bin-summary.json");
      const u16LeOut = join(w8Scratch, "u16le-report.html");
      const u16BeOut = join(w8Scratch, "u16be-report.html");
      writeFileSync(u16LeIn, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(sumJson, "utf16le")]));
      writeFileSync(u16BeIn, Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(sumJson, "utf16le").swap16()]));
      writeFileSync(binIn, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]));
      const u16LeCli = spawnSync(process.execPath, [fileURLToPath(HTML_REPORT_MODULE_URL), "--input", u16LeIn, "--out", u16LeOut], { encoding: "utf8" });
      assert.equal(u16LeCli.status, 0, `C8-08: UTF-16LE --input must succeed: ${u16LeCli.stderr}`);
      assert.match(readFileSync(u16LeOut, "utf8"), /DSAF Audit Report/);
      const u16BeCli = spawnSync(process.execPath, [fileURLToPath(HTML_REPORT_MODULE_URL), "--input", u16BeIn, "--out", u16BeOut], { encoding: "utf8" });
      assert.equal(u16BeCli.status, 0, `C8-08: UTF-16BE --input must succeed: ${u16BeCli.stderr}`);
      assert.match(readFileSync(u16BeOut, "utf8"), /DSAF Audit Report/);
      const binCli = spawnSync(process.execPath, [fileURLToPath(HTML_REPORT_MODULE_URL), "--input", binIn, "--out", join(w8Scratch, "bin.html")], { encoding: "utf8" });
      assert.equal(binCli.status, 2, "C8-08 control: binary --input must exit 2");

      // C5-17: --input validation stderr errors escape ANSI and control characters
      const ctlInputs = [join(w8Scratch, "missing\x1b[31m\n::error::inj.json"), w8Scratch];
      const brokenSym = join(w8Scratch, "broken\x1b[31msym.json");
      const brokenSymOk = trySymlink(join(w8Scratch, "does-not-exist.json"), brokenSym, "file", true);
      if (brokenSymOk) ctlInputs.push(brokenSym);
      for (const badIn of ctlInputs) {
        const escRes = spawnSync(
          process.execPath,
          [fileURLToPath(HTML_REPORT_MODULE_URL), "--input", badIn, "--out", join(w8Scratch, "esc.html")],
          { encoding: "utf8" }
        );
        assert.equal(escRes.status, 2, `C5-17: expected exit 2 for ${JSON.stringify(badIn)}`);
        assert.equal(escRes.stderr.includes("\x1b"), false, `C5-17: stderr must escape ESC: ${escRes.stderr}`);
        assert.equal(escRes.stderr.includes("\n::error::"), false, "C5-17: stderr must escape newlines");
      }
      const cleanCtlRes = spawnSync(
        process.execPath,
        [fileURLToPath(HTML_REPORT_MODULE_URL), "--input", bomSummaryIn, "--out", join(w8Scratch, "clean-ctl.html")],
        { encoding: "utf8" }
      );
      assert.equal(cleanCtlRes.status, 0, "C5-17 clean control: valid --input exits 0");
    } finally {
      rmSync(w8Scratch, { recursive: true, force: true });
    }
  });

  if (finish() !== 0) return 1;
  console.log("HTML_REPORT_SELF_TEST_PASSED (offline editorial report + XSS escaping + accessible tabs/table + DESIGN.md + Wave 2 + Wave 3)");
  return 0;
}
