/**
 * DSAF token audit self-test suite (`dsaf tokens --self-test`, `node audit-tokens.mjs --self-test`).
 *
 * Loaded on demand by `runSelfTest()` in audit-tokens.mjs, so normal token audits and worker threads never parse this file.
 * Module internals arrive through one explicit object built in audit-tokens.mjs; `TOKENS_MODULE_URL` is
 * audit-tokens.mjs's own `import.meta.url`, so every re-spawn below still runs audit-tokens.mjs, not this file.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadWaivers, waiverSnippetHash, CI_REPORT_VERSION, formatGithubAnnotations, formatSarif } from "./ci-report.mjs";
import { buildTokenFixEdits, collectColorLiteralSites, tokenFixLiteral, tokenFixPositionVerdicts, tokenFixStyleRegions } from "./token-fix.mjs";
import { exportDesignMdDetailed } from "./audit-design-md.mjs";
import { findBalancedCssParenEnd, replaceCssVarCallsWithTokenMarker } from "./lib/css-core.mjs";
import { trySymlink } from "./lib/fs-safe.mjs";
import { loadConfig } from "./config.mjs";
import { syncCustomRules } from "./custom-rules.mjs";
import { createSections } from "./sections-selftest.mjs";
import { budgetMs } from "./timing-budget-selftest.mjs";

// Every DTCG type with the forms its value can have, for the export round trips (here, in audit-figma-diff-selftest.mjs and, with
// a browser, in audit-runtime-selftest.mjs). Per type: the CSS that must accept the exported value ("$" stands for it), and the values.
const px = (value, unit = "px") => ({ value, unit });
const EXPORT_COLOR = { colorSpace: "srgb", components: [0, 0.2, 0.8], alpha: 0.5 };
const EXPORT_LAYER = { color: EXPORT_COLOR, offsetX: px(0), offsetY: px(1), blur: px(2), spread: px(0) };
export const FONT_WEIGHT_KEYWORDS = {
  thin: 100, hairline: 100, "extra-light": 200, "ultra-light": 200, light: 300, normal: 400, regular: 400, book: 400, medium: 500,
  "semi-bold": 600, "demi-bold": 600, bold: 700, "extra-bold": 800, "ultra-bold": 800, black: 900, heavy: 900, "extra-black": 950, "ultra-black": 950,
};
export const EXPORT_TYPES = {
  color: ["color: $", "#0055cc", "#0055cc80", EXPORT_COLOR, { ...EXPORT_COLOR, alpha: 1 },
    ...["srgb-linear", "display-p3", "a98-rgb", "prophoto-rgb", "rec2020", "xyz-d50", "xyz-d65", "oklab"].map((colorSpace) => ({ colorSpace, components: [0.5, 0.1, 0.1] })),
    { colorSpace: "oklch", components: [0.7, 0, "none"] }, { colorSpace: "lab", components: [50, 10, 10] }, { colorSpace: "lch", components: [50, 10, 200] },
    { colorSpace: "hsl", components: [200, 50, 50] }, { colorSpace: "hwb", components: [200, 20, 20] }],
  dimension: ["margin: $", px(16), px(1.5, "rem"), px(-0.5), "8px", "0.5rem", 0],
  fontFamily: ["font-family: $", "Inter", "Helvetica Neue", "Exo 2", "Exo 2, system-ui, sans-serif", ["Exo 2", "Foo & Bar", "3270", "O'Neil", "sans-serif"]],
  fontWeight: ["font-weight: $", ...Object.keys(FONT_WEIGHT_KEYWORDS), 1, 350, 350.5, 1000],
  duration: ["transition-duration: $", px(200, "ms"), px(0.2, "s"), px(0, "ms"), "150ms"],
  cubicBezier: ["transition-timing-function: $", [0.4, 0, 0.2, 1], [0.5, -1, 0.5, 2]],
  number: ["line-height: $", 1.25, 0, 12],
  strokeStyle: ["border-style: $", "solid", "dotted", { dashArray: [px(2), px(4)], lineCap: "round" }],
  border: ["border: $", { color: EXPORT_COLOR, width: px(1), style: "solid" }, { color: "#000000", width: px(1), style: { dashArray: [px(2)], lineCap: "butt" } }],
  transition: ["transition: opacity $", { duration: px(200, "ms"), delay: px(50, "ms"), timingFunction: [0.4, 0, 0.2, 1] }],
  shadow: ["box-shadow: $", EXPORT_LAYER, { ...EXPORT_LAYER, inset: true }, [EXPORT_LAYER, { ...EXPORT_LAYER, inset: true }]],
  gradient: ["background: linear-gradient(90deg, $)", [{ color: "#000000", position: 0 }, { color: EXPORT_COLOR, position: 1 }]],
  typography: [null,
    { fontFamily: ["Exo 2", "serif"], fontSize: px(32), fontWeight: "semi-bold", lineHeight: 1.2, letterSpacing: px(-0.5) },
    { fontFamily: "Exo 2", fontSize: px(2, "rem"), fontWeight: 650, lineHeight: 1, letterSpacing: px(0) }],
};
/** The token tree of the values above: `<lowercase type>.v<index>`. */
export const exportTypesTree = () =>
  Object.fromEntries(
    Object.entries(EXPORT_TYPES).map(([$type, [, ...values]]) => [$type.toLowerCase(), Object.fromEntries(values.map(($value, i) => [`v${i}`, { $type, $value }]))])
  );

export function runSelfTest({
  TOKENS_MODULE_URL,
  analyzeDtcgModesAndContrast,
  colorSpaceComponentsToSrgb,
  countColorHitsInSegment,
  dtcgColorValueProblem,
  dtcgDimensionValueProblem,
  dtcgFontWeightValueProblem,
  dtcgNameIssues,
  jsonKeyLineIndex,
  evalCssNumericExpr,
  evaluateTonalGradeScale,
  exportDtcgTokens,
  exportDtcgTokensDetailed,
  fontWeightNumber,
  extractAtThemeVars,
  extractSpacingValueBranches,
  findBalIdx,
  flattenTokens,
  findProjectConfigFiles,
  notAnalysedLine,
  parseCssColorToRgba,
  parseCssColorToSpaceColor,
  prepareFileTreeForMerge,
  resolveColorRgba,
  resolveDtcgExtends,
  scanTarget,
  splitCssTopLevel,
  splitCssTopLevelSpaces,
  tailwindConfigScales,
  tailwindConfigVarUses,
  toTailwindV4VarName,
  validateDtcgTokens,
  wideColorInSrgbGamutToRgba,
}) {
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-tokens-test-"));
  process.once("exit", () => rmSync(scratch, { recursive: true, force: true }));
  // Sections: every one runs even after a failure, and `--filter <id>` runs a part (sections-selftest.mjs).
  const { section, finish } = createSections();
  section("dtcg-clean", () => {
    // 1. Clean DTCG tokens
    const valid = validateDtcgTokens({
      primitive: { blue: { $type: "color", $value: "oklch(0.55 0.18 250)" } },
      semantic: { action: { primary: { $type: "color", $value: "{primitive.blue}", $description: "Primary CTA fill" } } },
    });
    assert.equal(valid.tokenCount, 2);
    assert.equal(valid.blockingIssues.length, 0);
    assert.equal(valid.modernColorCount, 1);
  });

  section("malformed-token-json", () => {
    // A4: any token-named JSON that does not parse is reported (coverage "incomplete"), and the CLI exits 3 / gates on --fail-on.
    {
      const badDir = join(scratch, "a4-invalid-tokens");
      mkdirSync(join(badDir, "src"), { recursive: true });
      writeFileSync(join(badDir, "brand.tokens.json"), '{ "color": ');
      writeFileSync(join(badDir, "src", "theme-tokens.json"), "{ nope");
      writeFileSync(join(badDir, "src", "a.css"), "a { margin: 0; }\n");
      const badRes = scanTarget(badDir);
      assert.deepEqual(badRes.invalidTokenFiles.map((x) => x.path).sort(), ["brand.tokens.json", "src/theme-tokens.json"]);
      assert.equal(badRes.coverageStatus, "incomplete");
      const tokSelf = fileURLToPath(TOKENS_MODULE_URL);
      const badCli = spawnSync(process.execPath, [tokSelf, badDir, "--json"], { encoding: "utf8" });
      assert.equal(badCli.status, 3, "invalid token JSON must exit 3");
      assert.equal(JSON.parse(badCli.stdout).target, ".", "A6: no absolute target in tokens JSON");
      assert.equal(spawnSync(process.execPath, [tokSelf, badDir, "--fail-on", "all"], { encoding: "utf8" }).status, 2);
    }
  });

  section("dialects", () => {
    // Less and PostCSS files are scanned (Less through its SCSS projection): Less variable definitions are
    // definitions, values built from `@name` are tokenized, and drift keeps its line and column.
    {
      const lessDir = join(scratch, "less-dialect");
      mkdirSync(lessDir, { recursive: true });
      writeFileSync(join(lessDir, "tokens.less"), "// tokens\n@color-primary: #1d4ed8;\n@danger: darken(#b91c1c, 5%);\n@gap: 8px;\n@map: { accent: #123456; }\n");
      writeFileSync(
        join(lessDir, "button.less"),
        [
          "@import (reference) \"./tokens.less\";",
          ".mixin(@c; @w: 2px) when (iscolor(@c)) { border: @w solid @c; }",
          ".btn {",
          "  .mixin(@color-primary; 4px) !important;",
          "  color: fade(@color-primary, 50%);",
          "  padding: (@gap / 2);",
          "  width: ~\"calc(100% - @{gap})\";",
          "  background: #9a3412;",
          "}",
          "",
        ].join("\n")
      );
      writeFileSync(join(lessDir, "card.pcss"), ".card {\n  & .title { color: #0f0f0f; }\n}\n");
      const lessRes = scanTarget(lessDir);
      assert.equal(lessRes.filesScanned.uiAndStyle, 3, "Less and PostCSS files are scanned");
      const colorHits = lessRes.ciFindings.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").map((f) => `${f.file}:${f.line}`);
      assert.deepEqual(colorHits.sort(), ["button.less:8", "card.pcss:2"], `Less drift only, on its line: ${JSON.stringify(colorHits)}`);
      assert.ok(
        !lessRes.ciFindings.active.some((f) => f.file === "tokens.less" || (f.file === "button.less" && f.line !== 8)),
        `no finding on Less definitions or variable-built values: ${JSON.stringify(lessRes.ciFindings.active.map((f) => [f.file, f.line, f.ruleId]))}`
      );
    }
  });

  section("dtcg-broken", () => {
    // 2. Broken / circular DTCG detection
    const broken = validateDtcgTokens({
      a: { $value: "{b}" },
      b: { $value: "{a}" },
      c: { $type: "color", $value: "{missing.token}" },
    });
    assert.ok(broken.blockingIssues.some((i) => i.type === "circular_reference"), "Must detect circular ref");
    assert.ok(broken.blockingIssues.some((i) => i.type === "unresolved_reference"), "Must detect unresolved ref");
  });

  section("light-dark-parity", () => {
    // 3. Light/Dark DTCG parity + token-level WCAG contrast
    const themed = analyzeDtcgModesAndContrast({
      light: {
        surface: { default: { $type: "color", $value: "#ffffff" } },
        text: {
          primary: { $type: "color", $value: "#111827" },
          muted: { $type: "color", $value: "#a3a3a3" },
        },
      },
      dark: {
        surface: { default: { $type: "color", $value: "#0b0f19" } },
        text: { primary: { $type: "color", $value: "#f8fafc" } },
      },
    });
    assert.equal(themed.parity.hasModes, true);
    assert.deepEqual(themed.parity.missingInDark, ["text.muted"]);
    assert.ok(themed.contrast.pairsEvaluated >= 3);
    assert.equal(themed.contrast.wcagFailures, 1, "Must fail #a3a3a3 on #ffffff");
    assert.equal(themed.contrast.apcaWarnings, 0, "apcaWarnings is deprecated and always 0");
  });

  section("scoped-css", () => {
    // 4. Scoped CSS + Tailwind drift (excludes --tw-*, max-width/font-size, minified public/assets)
    const appDir = join(scratch, "app");
    mkdirSync(join(appDir, "public/assets"), { recursive: true });
    writeFileSync(join(appDir, "public/assets/app.min.css"), ".x{color:#111;padding:13px;}");
    writeFileSync(
      join(appDir, "styles.css"),
      `:root { --brand: #1d4ed8; --unused-orphan: #999999; --tw-ring-color: rgba(0,0,0,.5); --radix-open: 1; --vp-c-brand-1: var(--brand); --shiki-light: #24292e; --vph: 100vh; --vpad: 24px; }
       .btn { color: var(--brand); background: #2563eb; border-color: #2461e8; max-width: 1140px; font-size: 13px; padding: 13px !important; }`
    );
    writeFileSync(
      join(appDir, "Card.tsx"),
      `export const Card = () => <div className="bg-[#ef4444] p-[13px] text-slate-500" style={{ margin: "17px" }} />;`
    );
    const drift = scanTarget(appDir);
    assert.equal(drift.filesScanned.uiAndStyle, 2, "Must skip public/assets/*.min.css");
    assert.equal(drift.drift.orphanCssVariableCount, 3, "Must detect --unused-orphan, --vph and --vpad, ignoring --tw-*, --radix-*, --vp-* and --shiki-*");
    assert.equal(drift.drift.importantOverrides, 1, "Must detect !important");
    assert.equal(drift.drift.hardcodedColorHits, 2, "Must exclude :root and count only non-token colors");
    assert.equal(drift.drift.offGridSpacingHits, 2, "Must count padding: 13px + margin: 17px, NOT max-width/font-size");
    assert.equal(drift.drift.nearDuplicateHexClusters.length, 1, "Must cluster #2563eb and #2461e8");
    assert.equal(drift.drift.tailwind.arbitraryColors, 1);
    assert.equal(drift.drift.tailwind.arbitrarySpacing, 1);
    assert.equal(drift.drift.tailwind.primitiveColors, 1);
  });

  section("r14-tokens-3", () => {
    // R14-tokens-3: `externalVarPrefixes` adds a project's own external libraries, in worker threads too; Bootstrap, Material
    // Components and Swiper are built in with their hyphen, so --bsize is still the project's.
    const extDir = join(scratch, "ext-prefix");
    mkdirSync(extDir);
    writeFileSync(join(extDir, "a.css"), ":root { --bs-body-bg: #fff; --mdc-theme-primary: #1d4ed8; --swiper-theme-color: #1d4ed8; --acme-ink: #111; --bsize: 4px; --acmeish: 4px; }");
    writeFileSync(join(extDir, "b.css"), ":root { --acme-page: #222; }");
    assert.deepEqual([scanTarget(extDir), scanTarget(extDir, { jobs: 2, config: { externalVarPrefixes: ["--acme-"] } }), scanTarget(extDir)].map((r) => r.drift.orphanCssVariableCount), [4, 2, 4]);
  });

  section("r14-tokens-13", () => {
    // R14-tokens-13: a library is matched by the prefix it emits, with the hyphen, so a project name that starts with the
    // same letters is still the project's.
    const prefixDir = join(scratch, "library-prefix");
    mkdirSync(prefixDir);
    const orphansOf = (names) => {
      writeFileSync(join(prefixDir, "a.css"), `:root { ${names.map((n) => `${n}: 1px;`).join(" ")} }`);
      return scanTarget(prefixDir).drift.orphanCssVariableCount;
    };
    const projectNames = ["--twitter-blue", "--nextStep", "--sbar-width", "--wpm", "--muiting", "--vitesse", "--antique", "--radixes", "--chakras"];
    assert.equal(orphansOf(projectNames), projectNames.length, "R14-tokens-13");
    assert.equal(orphansOf(["--tw-ring", "--radix-select-content-available-height", "--next-error-bg", "--nextjs-dev-tools-scale", "--sb-sidebar", "--chakra-empty", "--mui-palette-primary-main", "--mantine-color-text", "--ant-color-primary", "--wp--preset--color--black", "--wp-admin-theme-color", "--wpds-border-radius-sm", "--vite-x", "--_private", "--__x"]), 0, "R14-tokens-13: real library names");
  });

  section("tailwind-theme", () => {
    // 5. Tailwind v4 @theme utility consumption, JS var lookup, & Capacitor mobile bundle exclusion
    const twDir = join(scratch, "tw-app");
    mkdirSync(join(twDir, "ios/App/App/public/assets"), { recursive: true });
    mkdirSync(join(twDir, "src"), { recursive: true });
    writeFileSync(join(twDir, "ios/App/App/public/assets/vendor-design.css"), ":root { --mobile-bundle-var: #123456; }");
    writeFileSync(
      join(twDir, "src/theme.css"),
      `@theme inline {
        --color-brand-accent: #1d4ed8;
        --radius-card: 12px;
        --color-unused-orphan: #ef4444;
      }
      :root { --js-consumed: 10px; }`
    );
    writeFileSync(
      join(twDir, "src/App.tsx"),
      `export const App = () => {
        const v = getComputedStyle(document.documentElement).getPropertyValue("--js-consumed");
        return <div data-v={v} className="bg-brand-accent rounded-card" />;
      };`
    );
    const twScan = scanTarget(twDir);
    assert.equal(twScan.filesScanned.uiAndStyle, 2, "Must skip ios/App/App/public/assets mobile bundle");
    assert.equal(twScan.drift.orphanCssVariableCount, 1, "Must detect only --color-unused-orphan");
    assert.deepEqual(twScan.drift.orphanCssVariablesSample, ["--color-unused-orphan"]);
  });

  section("og-and-fixtures", () => {
    // 6. Fixture HTML & Server ImageResponse OG exclusion (FB-20261126-007)
    const ogRoot = join(scratch, "og-root");
    mkdirSync(join(ogRoot, "crawler/fixtures"), { recursive: true });
    writeFileSync(join(ogRoot, "crawler/package.json"), "{}"); // R14-gate-6: fixtures/ is left out at a package root
    mkdirSync(join(ogRoot, "app"), { recursive: true });
    writeFileSync(join(ogRoot, "crawler/fixtures/sample.html"), `<div style="color:#ff0000;padding:13px;">snapshot</div>`);
    writeFileSync(
      join(ogRoot, "app/opengraph-image.tsx"),
      `import { ImageResponse } from "next/og";\nexport default function Og() { return new ImageResponse(<div style={{ background: "#0b0f19", padding: "13px" }} />); }`
    );
    writeFileSync(join(ogRoot, "app/page.tsx"), `export default function Page() { return <main className="card" />; }`);
    const ogScan = scanTarget(ogRoot);
    assert.equal(ogScan.filesScanned.uiAndStyle, 2, "Must exclude crawler/fixtures/*.html");
    assert.equal(ogScan.drift.hardcodedColorHits, 0, "Must exclude server ImageResponse OG hex colors");
    assert.equal(ogScan.drift.offGridSpacingHits, 0, "Must exclude server ImageResponse OG padding");
    assert.deepEqual(ogScan.drift.serverImageFiles, ["app/opengraph-image.tsx"]);
  });

  section("monorepo-demos", () => {
    // 7. Monorepo demo skipping + semantic vs palette/scale orphans (FB-20261126-010)
    const monoRoot = join(scratch, "mono-root");
    mkdirSync(join(monoRoot, "demo"), { recursive: true });
    mkdirSync(join(monoRoot, "src"), { recursive: true });
    writeFileSync(join(monoRoot, "demo/prototype.html"), `<div style="color:#ff0000;padding:13px !important;">demo</div>`);
    writeFileSync(join(monoRoot, "src/tokens.css"), `:root { --gray-100: #f3f4f6; --space-400: 16px; --brand-banner-bg: #1d4ed8; }`);
    const monoDefault = scanTarget(monoRoot);
    assert.deepEqual(monoDefault.drift.demoFilesSkipped, ["demo/prototype.html"]);
    assert.equal(monoDefault.drift.hardcodedColorHits, 0, "Default scan must skip demo/ prototypes");
    assert.equal(monoDefault.drift.paletteScaleUnusedCount, 2);
    assert.equal(monoDefault.drift.semanticOrphanCount, 1);
    assert.deepEqual(monoDefault.drift.semanticOrphansSample, ["--brand-banner-bg"]);
    assert.equal(monoDefault.drift.recommendedScope, "src");
    const monoWithDemos = scanTarget(monoRoot, { includeDemos: true });
    assert.ok(monoWithDemos.drift.hardcodedColorHits >= 1, "--include-demos must scan demo/ files");
  });

  section("waivers-and-sarif", () => {
    // 8. Inline reflex waiver + unused-ignore + SARIF 2.1.0 + GitHub annotation checks (v0.4.0)
    const ciRoot = join(scratch, "ci-root");
    mkdirSync(ciRoot, { recursive: true });
    writeFileSync(
      join(ciRoot, "styles.css"),
      [
        ":root { --brand: #1d4ed8; }",
        "/* dsaf-ignore dsaf/hardcoded-color -- brand gradient fallback for legacy canvas */",
        ".legacy { color: #ff00aa; }",
        "/* dsaf-ignore dsaf/important-override -- stale waiver after cleanup */",
        ".clean { color: var(--brand); }",
      ].join("\n")
    );
    const ciRes = scanTarget(ciRoot, { reportUnusedIgnores: true });
    assert.equal(ciRes.ciFindings.counts.waived, 1, "Concrete reflex waiver must waive hardcoded color");
    assert.equal(ciRes.ciFindings.counts.unusedIgnores, 1, "Must detect stale dsaf-ignore");
    assert.ok(ciRes.ciFindings.active.some((f) => f.ruleId === "dsaf/unused-ignore"), "Must emit unused-ignore finding");
    const sarifDoc = formatSarif(ciRes.ciFindings.active, { toolVersion: CI_REPORT_VERSION });
    assert.equal(sarifDoc.version, "2.1.0");
    assert.match(formatGithubAnnotations(ciRes.ciFindings.active), /^::warning .*dsaf\/unused-ignore/m);
  });

  section("excluded-output", () => {
    // 7. Exclude _audit/ and storybook-static/ (no DTCG double-count) + resolve @theme animate/ease + prefixed breakpoint scale vars
    const cleanRoot = join(scratch, "clean-ds");
    mkdirSync(join(cleanRoot, "tokens"), { recursive: true });
    mkdirSync(join(cleanRoot, "storybook-static/tokens"), { recursive: true });
    mkdirSync(join(cleanRoot, "_audit"), { recursive: true });
    mkdirSync(join(cleanRoot, "src"), { recursive: true });
    const dtcgSample = JSON.stringify({ color: { brand: { $type: "color", $value: "#1d4ed8" } } });
    writeFileSync(join(cleanRoot, "tokens/tokens.dtcg.json"), dtcgSample);
    writeFileSync(join(cleanRoot, "storybook-static/tokens/tokens.dtcg.json"), dtcgSample);
    writeFileSync(join(cleanRoot, "_audit/probe.html"), `<div style="color:#ff00aa;padding:13px;">probe</div>`);
    writeFileSync(join(cleanRoot, "src/styles.css"), `@theme { --animate-fade-in: fade 200ms; --ds-breakpoint-sm: 640px; }\n.ok { color: #1d4ed8; }\n`);
    writeFileSync(join(cleanRoot, "src/App.tsx"), `<div className="animate-fade-in" />`);
    const dsScan = scanTarget(cleanRoot);
    assert.equal(dsScan.filesScanned.tokenJson, 1, "Must exclude storybook-static DTCG duplicate");
    assert.equal(dsScan.dtcg.tokenCount, 1);
    assert.equal(dsScan.drift.offGridSpacingHits, 0, "Must exclude _audit verification HTML");
    assert.ok(!dsScan.drift.semanticOrphansSample.includes("--animate-fade-in"), "Must resolve @theme --animate-* utility classes");
    assert.ok(!dsScan.drift.semanticOrphansSample.includes("--ds-breakpoint-sm"), "Must treat prefixed breakpoint vars as scale tokens");
  });

  section("svg-and-swatches", () => {
    // 8. Inline <svg> colors & theme swatch table separation vs inline style={}
    const svgSwatchDir = join(scratch, "svg-swatch");
    mkdirSync(svgSwatchDir, { recursive: true });
    writeFileSync(
      join(svgSwatchDir, "Swatches.tsx"),
      [
        `const THEME_SWATCHES = ["#FFFDF8", "#45210E", "#F4BA17"];`,
        `export function Logo() {`,
        `  return (`,
        `    <div>`,
        `      <svg viewBox="0 0 24 24"><path d="M0 0" fill="#F4BA17" stroke="#45210E" /></svg>`,
        `      <span style={{ color: "#e11d48" }}>Alert</span>`,
        `    </div>`,
        `  );`,
        `}`,
      ].join("\n")
    );
    const svgScan = scanTarget(svgSwatchDir);
    assert.equal(svgScan.drift.svgPaletteHits, 2, "Must count <svg> color literals separately");
    assert.equal(svgScan.drift.swatchPaletteHits, 3, "Must count swatch table literals separately");
    assert.equal(svgScan.drift.hardcodedColorHits, 1, "Must still enforce inline style={} hardcoded hexes");
    assert.equal(svgScan.ciFindings.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 1);
  });

  section("token-discovery", () => {
    // Monorepo tokens/color.json + tokens/foundations.json discovery
    const monoTokDir = join(scratch, "mono-tokens/packages/design/tokens");
    mkdirSync(monoTokDir, { recursive: true });
    writeFileSync(join(monoTokDir, "color.json"), JSON.stringify({ light: { bg: { $type: "color", $value: "#F7F8FA" } }, dark: { bg: { $type: "color", $value: "#0A111D" } } }));
    writeFileSync(join(monoTokDir, "meta.json"), JSON.stringify({ title: "ignore non-dtcg" }));
    const monoTokScan = scanTarget(join(scratch, "mono-tokens"));
    assert.equal(monoTokScan.dtcg.tokenCount, 2, "Must discover DTCG tokens inside packages/*/tokens/color.json");
  });

  section("r1", () => {
    // Round 1 regressions: >12 contrast pair failures, self-contrast, non-sRGB oklch object, `description` key name,
    // CSS ID #feed / decimal 0.5px / rgba(var(--...)) false positives, hover:bg-[#ef4444], [data-theme="dark"] .card, nested swatches
    const regDir = join(scratch, "reg-dir");
    mkdirSync(join(regDir, "tokens/semantic"), { recursive: true });
    const manyBg = {};
    for (let i = 1; i <= 6; i++) manyBg[`bg${i}`] = { $type: "color", $value: "#ffffff" };
    writeFileSync(
      join(regDir, "tokens/semantic/color.json"),
      JSON.stringify({
        light: {
          surface: manyBg,
          card: { text: { $type: "color", $value: "#111827" } },
          text: {
            description: { $type: "color", $value: "#111827" },
            primary: { $type: "color", $value: "#111827" },
            secondary: { $type: "color", $value: "#222222" },
            bad: { $type: "color", $value: "#cccccc" },
            oklchText: { $type: "color", $value: { colorSpace: "oklch", components: [0.2, 0.02, 250] } },
          },
          bgOklch: { surface: { $type: "color", $value: { colorSpace: "oklch", components: [0.98, 0.01, 250] } } },
        },
        dark: {
          surface: manyBg,
          card: { text: { $type: "color", $value: "#f8fafc" } },
          text: {
            description: { $type: "color", $value: "#f8fafc" },
            primary: { $type: "color", $value: "#f8fafc" },
            secondary: { $type: "color", $value: "#e5e7eb" },
            bad: { $type: "color", $value: "#111111" },
          },
        },
      })
    );
    writeFileSync(
      join(regDir, "view.css"),
      [
        ":root { --brand-rgb: 29, 78, 216; --ink: #111827; }",
        "#feed { display: grid; }",
        ".ok { color: rgba(var(--brand-rgb), 0.5); padding: 0.5px; }",
        ".btn--primary:hover { color: var(--ink); }",
        `[data-theme="dark"] .card { color: #ff00aa !important; }`,
      ].join("\n")
    );
    writeFileSync(
      join(regDir, "Comp.tsx"),
      [
        `const BRAND_PALETTE = { light: { bg: "#ffffff" }, dark: { bg: "#0a111d" } };`,
        `export const Comp = () => <a href="#facade" style="margin: 0; font-size: 13px;" className="hover:bg-[#ef4444] bg-slate-950" />;`,
      ].join("\n")
    );
    const regScan = scanTarget(regDir);
    assert.ok(regScan.dtcg.tokenCount >= 22, "Must count nested semantic DTCG tokens incl. `description`");
    assert.equal(regScan.ciFindings.counts.floor, regScan.dtcgModes.contrast.wcagFailures, "Must emit Floor findings for ALL failing DTCG pairs even past pair #12");
    assert.ok(!regScan.dtcgModes.contrast.failingPairs.some((p) => p.fg === "light.card.text" && p.bg === "light.card.text"), "Must never pair token against itself");
    assert.equal(regScan.drift.hardcodedColorHits, 1, "Only [data-theme=dark] .card #ff00aa should be hardcoded color drift (not #feed, #facade, rgba(var), swatch, or hover:bg-[#ef4444])");
    assert.equal(regScan.drift.importantOverrides, 1, "Must detect [data-theme=dark] .card !important");
    assert.equal(regScan.drift.offGridSpacingHits, 0, "Decimal 0.5px and inline font-size: 13px after margin: 0 must NOT trigger offGridSpacingHits");
    assert.equal(regScan.drift.orphanCssVariableCount, 0, "BEM selector .btn--primary:hover must NOT register --primary as orphan CSS variable");
    assert.equal(regScan.drift.tailwind.arbitraryColors, 1, "Must catch hover:bg-[#ef4444]");
    assert.equal(regScan.drift.tailwind.primitiveColors, 1, "Must catch bg-slate-950");
  });

  section("r2", () => {
    // Round 2 regressions: waivable semantic-orphan-var, multiline leading newline line numbers, <style> in .html + url(#id),
    // nested DTCG group named `value`, `"none"` sRGB channel, --scope same-name nested subdir SARIF URI
    const r2Dir = join(scratch, "r2-tokens");
    mkdirSync(join(r2Dir, "app/app"), { recursive: true });
    writeFileSync(
      join(r2Dir, "app/app/page.html"),
      [
        "<style>",
        "#feed { display: grid; }",
        ".icon { clip-path: url(#fade); }",
        ".card { padding-top: 13px; border-radius: 7px; }",
        "</style>",
        `<div style="padding-left: 11px;">`,
        `<div className="\nbg-[#ef4444]\np-[15px]\n" />`,
        `</div>`,
      ].join("\n")
    );
    writeFileSync(
      join(r2Dir, "app/app/tokens.css"),
      [
        "/* dsaf-ignore dsaf/semantic-orphan-var -- public theme hook consumed by host shell */",
        ":root { --host-hook-color: #1d4ed8; }",
      ].join("\n")
    );
    const r2Scan = scanTarget(r2Dir, { scope: "app", reportUnusedIgnores: true });
    assert.equal(r2Scan.drift.hardcodedColorHits, 0, "HTML <style> #feed selector and url(#fade) must NOT trigger hardcodedColorHits");
    assert.equal(r2Scan.drift.offGridSpacingHits, 3, "Must detect padding-top: 13px, border-radius: 7px in <style> + padding-left: 11px in style attr");
    assert.equal(r2Scan.ciFindings.counts.unusedIgnores, 0, "dsaf-ignore dsaf/semantic-orphan-var must waive cleanly without unused-ignore");
    assert.ok(!r2Scan.ciFindings.active.some((f) => f.ruleId === "dsaf/semantic-orphan-var"));
    const twBgFinding = r2Scan.ciFindings.active.find((f) => f.ruleId === "dsaf/tailwind-arbitrary" && f.message.includes("bg-[#ef4444]"));
    assert.equal(twBgFinding?.line, 8, "Tailwind class after leading newline must report exact line 8");

    const valGroup = validateDtcgTokens({
      metric: {
        value: { positive: { $type: "color", $value: "#16a34a" } },
        label: { $type: "color", $value: "#111827" },
      },
    });
    assert.equal(valGroup.tokenCount, 2, "Nested group named `value` must not be swallowed as legacy leaf");
    const noneColor = analyzeDtcgModesAndContrast({
      light: {
        surface: { default: { $type: "color", $value: "#ffffff" } },
        text: { primary: { $type: "color", $value: { colorSpace: "srgb", components: [0.05, "none", 0.05] } } },
      },
      dark: {
        surface: { default: { $type: "color", $value: "#0b0f19" } },
        text: { primary: { $type: "color", $value: "#f8fafc" } },
      },
    });
    assert.equal(noneColor.contrast.wcagFailures, 0, 'DTCG "none" color component must resolve cleanly without NaN');
  });

  section("r3", () => {
    // Round 3 regressions: translucent 4/8 hex & DTCG alpha<1, broken JSON pointer prefix, nested $value.$ref,
    // &--primary modifier, quoted {/; in selector header, url("#fade") & href={"#facade"}
    const r3Tok = analyzeDtcgModesAndContrast({
      light: {
        surface: {
          default: { $type: "color", $value: "#ffffff" },
          scrim4: { $type: "color", $value: "#0004" },
          scrim8: { $type: "color", $value: "#00000014" },
          overlay: { $type: "color", $value: { colorSpace: "srgb", components: [0, 0, 0], alpha: 0.08 } },
        },
        text: { primary: { $type: "color", $value: "#111827" } },
      },
    });
    assert.equal(r3Tok.contrast.wcagFailures, 0, "Translucent hex/sRGB overlays must not fail text contrast");
    const r3BrokenPtr = validateDtcgTokens({
      primitive: { blue: { $type: "color", $value: "#1d4ed8" } },
      broken: { $ref: "#/primitive/blue/nonexistent" },
    });
    assert.equal(r3BrokenPtr.blockingIssues.length, 1, "Broken JSON pointer suffix must trigger unresolved_reference");
    const r3NestedRef = validateDtcgTokens({
      primitive: { blue: { $type: "color", $value: "#1d4ed8" } },
      nested: { $value: { $ref: "#/primitive/blue" } },
    });
    assert.equal(r3NestedRef.blockingIssues.length, 0);
    assert.equal(r3NestedRef.aliasCount, 1, "Nested $value.$ref must count toward aliasCount");
    assert.equal(r3NestedRef.missingTypeIssues.length, 0, "Nested $value.$ref must inherit resolved $type");

    const r3Dir = join(scratch, "r3-tokens");
    mkdirSync(join(r3Dir, "src"), { recursive: true });
    mkdirSync(join(r3Dir, "dsaf-audit-output"), { recursive: true });
    writeFileSync(join(r3Dir, "dsaf-audit-output/ignore.css"), ".x { color: #ff00aa; }\n");
    writeFileSync(
      join(r3Dir, "src/styles.scss"),
      [
        '.btn { &--primary:hover { color: #ff00aa; padding: 13px; } }',
        '.icon { clip-path: url("#fade"); filter: url(\'#beef\'); }',
        '.quoted-brace { background: #123456 url("icon-{1}.png"); }',
        '#feed[data-x="a;b"] { color: var(--ink); }',
      ].join("\n")
    );
    writeFileSync(
      join(r3Dir, "src/Link.tsx"),
      `<><a href="/#facade">A</a><a href={"#facade"}>B</a></>\n`
    );
    const r3Scan = scanTarget(r3Dir);
    assert.equal(r3Scan.drift.hardcodedColorHits, 2, "Must detect #ff00aa in &--primary and #123456 with url({), ignoring url(#fade), #feed[data-x=a;b], href=#facade, and dsaf-audit-output");
    assert.equal(r3Scan.drift.orphanCssVariableCount, 0, "&--primary must not register --primary as orphan CSS var");
  });

  section("r4", () => {
    // Round 4 regressions: dark.text.light mode priority, @theme static + quoted braces, url("/icons/#fade"), multiline style attr
    const r4Modes = analyzeDtcgModesAndContrast({
      light: {
        surface: { default: { $type: "color", $value: "#ffffff" } },
        text: { light: { $type: "color", $value: "#374151" } },
      },
      dark: {
        surface: { default: { $type: "color", $value: "#0b0f19" } },
        text: { light: { $type: "color", $value: "#d1d5db" } },
      },
    });
    assert.equal(r4Modes.parity.missingInDark.length, 0, "dark.text.light must classify as dark mode");
    assert.equal(r4Modes.contrast.wcagFailures, 0, "dark.text.light must pair against dark surface");

    const r4Dir = join(scratch, "r4-tokens");
    mkdirSync(join(r4Dir, "src"), { recursive: true });
    writeFileSync(
      join(r4Dir, "src/theme.css"),
      [
        '@theme static {',
        '  --open-quote: "{";',
        '  --shadow-card: 0 2px 8px rgba(0, 0, 0, 0.12);',
        '  --color-brand: #1d4ed8;',
        '}',
        '.icon { background: url("/icons/#fade"); }',
      ].join("\n")
    );
    writeFileSync(
      join(r4Dir, "src/Panel.html"),
      `<div class="bg-brand shadow-card" style="padding-top: 13px;\n  border-radius: 7px;">Hi</div>\n`
    );
    const r4Scan = scanTarget(r4Dir);
    assert.equal(r4Scan.drift.hardcodedColorHits, 0, "@theme static with quoted '{' and url('/icons/#fade') must yield 0 hardcodedColorHits");
    assert.equal(r4Scan.drift.offGridSpacingHits, 2, "Multiline HTML style= must catch both 13px and 7px off-grid spacing");
  });

  section("r5", () => {
    // Round 5 regressions: multi-file light.json + dark.json, on-<role> inverted foreground pairing, auth-token.json exclusion,
    // Tailwind !/negative spacing & @theme usage, SCSS $padding exclusion, multiline CSS custom properties
    const r5Modes = analyzeDtcgModesAndContrast({
      light: {
        surface: { default: { $type: "color", $value: "#ffffff" } },
        brand: { primary: { $type: "color", $value: "#1d4ed8" } },
        text: { "on-primary": { $type: "color", $value: "#ffffff" } },
      },
      dark: {
        surface: { default: { $type: "color", $value: "#0b0f19" } },
        brand: { primary: { $type: "color", $value: "#93c5fd" } },
        text: { "on-primary": { $type: "color", $value: "#0b0f19" } },
      },
    });
    assert.equal(r5Modes.contrast.wcagFailures, 0, "on-primary must pair with primary, not neutral surface");

    const r5Dir = join(scratch, "r5-tokens");
    mkdirSync(join(r5Dir, "tokens"), { recursive: true });
    mkdirSync(join(r5Dir, "config"), { recursive: true });
    mkdirSync(join(r5Dir, "src"), { recursive: true });
    writeFileSync(
      join(r5Dir, "tokens/light.json"),
      JSON.stringify({
        surface: { default: { $type: "color", $value: "#ffffff" } },
        text: { primary: { $type: "color", $value: "#111827" } },
      })
    );
    writeFileSync(
      join(r5Dir, "tokens/dark.json"),
      JSON.stringify({
        surface: { default: { $type: "color", $value: "#0b0f19" } },
        text: { primary: { $type: "color", $value: "#f8fafc" } },
      })
    );
    writeFileSync(join(r5Dir, "config/oauth-token.json"), JSON.stringify({ access: { value: "{env.SECRET}" } }));
    writeFileSync(
      join(r5Dir, "src/comp.scss"),
      [
        "@theme { --color-brand-accent: #1d4ed8; }",
        ".card {",
        "  $padding: 13px;",
        "  --card-shadow:",
        "    0 2px 8px #111111;",
        "  box-shadow: var(--card-shadow);",
        "}",
      ].join("\n")
    );
    writeFileSync(
      join(r5Dir, "src/App.tsx"),
      `<div className="!bg-[#ef4444] !p-[13px] !text-slate-500 !bg-brand-accent -mt-[13px]" />\n`
    );
    const r5Scan = scanTarget(r5Dir);
    assert.equal(r5Scan.dtcgModes.parity.hasModes, true, "Split light.json + dark.json must establish light/dark parity");
    assert.equal(r5Scan.dtcgModes.contrast.wcagFailures, 0, "Split light.json + dark.json must not cross-pair modes");
    assert.equal(r5Scan.ciFindings.counts.floor, 0, "Auth/OAuth token JSON must not emit unresolved DTCG ref");
    assert.equal(r5Scan.drift.hardcodedColorHits, 0, "Multiline custom property #111111 and [!#...] TW must not emit CSS hardcodedColorHits");
    assert.equal(r5Scan.drift.offGridSpacingHits, 0, "SCSS $padding: 13px must not emit offGridSpacingHits");
    assert.equal(r5Scan.drift.tailwind.arbitraryColors, 1);
    assert.equal(r5Scan.drift.tailwind.arbitrarySpacing, 2);
    assert.equal(r5Scan.drift.tailwind.primitiveColors, 1);
    assert.equal(r5Scan.drift.orphanCssVariableCount, 0, "!bg-brand-accent must credit @theme --color-brand-accent");
  });

  section("r6", () => {
    // Round 6 regressions: $extensions.mode alias resolution, symmetric inverse pairing, on-brand-primary, split light.json text.light,
    // single-file dark-app/ path guard, JS --retries ternary not registering orphan or erasing hex
    const r6ExtModes = analyzeDtcgModesAndContrast({
      surface: {
        base: { $type: "color", $value: "#ffffff", $extensions: { mode: { light: "#ffffff", dark: "#0b0f19" } } },
        card: { $type: "color", $value: "{surface.base}" },
        inverse: { $type: "color", $value: "#111827", $extensions: { mode: { light: "#111827", dark: "#ffffff" } } },
      },
      brand: {
        primary: { $type: "color", $value: "#1d4ed8", $extensions: { mode: { light: "#1d4ed8", dark: "#93c5fd" } } },
      },
      text: {
        primary: { $type: "color", $value: "#111827", $extensions: { mode: { light: "#111827", dark: "#f8fafc" } } },
        "on-surface": { $type: "color", $value: "#111827", $extensions: { mode: { light: "#111827", dark: "#f8fafc" } } },
        "on-brand-primary": { $type: "color", $value: "#ffffff", $extensions: { mode: { light: "#ffffff", dark: "#0b0f19" } } },
      },
      "text-bad": {
        "on-brand-primary": { $type: "color", $value: "#93c5fd", $extensions: { mode: { light: "#93c5fd", dark: "#1d4ed8" } } },
      },
    });
    assert.ok(r6ExtModes.contrast.failingPairs.some((p) => p.fg === "text-bad.on-brand-primary"), "Hyphenated on-brand-primary must evaluate contrast");
    assert.ok(
      !r6ExtModes.contrast.failingPairs.some((p) => p.bg === "surface.inverse" && (p.fg === "text.primary" || p.fg === "text.on-surface")),
      "Non-inverse text/on-surface must not pair against surface.inverse"
    );
    const r6CardAlias = analyzeDtcgModesAndContrast({
      surface: {
        default: { $type: "color", $value: "#ffffff", $extensions: { mode: { light: "#ffffff", dark: "#0b0f19" } } },
        card: { $type: "color", $value: "#ffffff", $extensions: { mode: { light: "{surface.default}", dark: "{surface.default}" } } },
      },
      text: { primary: { $type: "color", $value: "#111827", $extensions: { mode: { light: "#111827", dark: "#f8fafc" } } } },
    });
    assert.equal(r6CardAlias.contrast.wcagFailures, 0, "$extensions.mode aliases must resolve using active mode");

    const r6SplitDir = join(scratch, "r6-split/tokens");
    mkdirSync(r6SplitDir, { recursive: true });
    writeFileSync(
      join(r6SplitDir, "light.json"),
      JSON.stringify({ surface: { default: { $type: "color", $value: "#ffffff" } }, text: { light: { $type: "color", $value: "#374151" } } })
    );
    writeFileSync(
      join(r6SplitDir, "dark.json"),
      JSON.stringify({ surface: { default: { $type: "color", $value: "#0b0f19" } }, text: { light: { $type: "color", $value: "#d1d5db" } } })
    );
    const r6SplitScan = scanTarget(join(scratch, "r6-split"));
    assert.equal(r6SplitScan.dtcgModes.parity.hasModes, true);
    assert.equal(r6SplitScan.dtcgModes.contrast.wcagFailures, 0, "Split light.json/dark.json leaf text.light must prefix cleanly without collision");

    const darkAppDir = join(scratch, "dark-app");
    mkdirSync(darkAppDir, { recursive: true });
    const singleFileTok = join(darkAppDir, "tokens.json");
    writeFileSync(
      singleFileTok,
      JSON.stringify({
        light: { surface: { default: { $type: "color", $value: "#ffffff" } }, text: { primary: { $type: "color", $value: "#111827" } } },
        dark: { surface: { default: { $type: "color", $value: "#0b0f19" } }, text: { primary: { $type: "color", $value: "#f8fafc" } } },
      })
    );
    const singleDarkScan = scanTarget(singleFileTok);
    assert.equal(singleDarkScan.dtcgModes.parity.missingInLight.length, 0, "Ancestor dir named dark-app must not alter single-file mode detection");

    const r6JsScss = join(scratch, "r6-js-scss");
    mkdirSync(r6JsScss, { recursive: true });
    writeFileSync(
      join(r6JsScss, "grad.scss"),
      `.grad { background: linear-gradient(#ff00aa, #{$end}); }\n`
    );
    writeFileSync(
      join(r6JsScss, "Retries.tsx"),
      [
        `export const X = ({ flag, retries }: { flag: boolean; retries: number }) => (`,
        `  <span style={{ color: flag ? String(--retries) : "#ff00aa" }} />`,
        `);`,
      ].join("\n")
    );
    const r6JsScssScan = scanTarget(r6JsScss);
    assert.equal(r6JsScssScan.drift.orphanCssVariableCount, 0, "JS --retries decrement must not register CSS custom prop");
    assert.equal(r6JsScssScan.drift.hardcodedColorHits, 2, "SCSS #{...} #ff00aa and JS ternary #ff00aa must both be flagged");
  });

  section("r7", () => {
    // Round 7 regressions: $extensions.mode broken/circular refs, missing light fallback + mode-invariant base tokens,
    // on-surface-inverse pairing, nested-paren custom prop, scoped !important, nested quotes in style="...", >50 orphans
    const r7ModeIssue = validateDtcgTokens({
      surface: { default: { $type: "color", $value: "#ffffff" } },
      text: {
        a: { $type: "color", $value: "#111827", $extensions: { mode: { light: "{text.missing}", dark: "{text.b}" } } },
        b: { $type: "color", $value: "#ffffff", $extensions: { mode: { light: "#ffffff", dark: "{text.a}" } } },
      },
    });
    assert.ok(r7ModeIssue.blockingIssues.some((i) => i.type === "unresolved_reference"), "$extensions.mode unresolved ref must fail");
    assert.ok(r7ModeIssue.blockingIssues.some((i) => i.type === "circular_reference"), "$extensions.mode circular ref must fail");

    const r7InvModes = analyzeDtcgModesAndContrast({
      surface: {
        default: { $type: "color", $value: "#ffffff" },
        inverse: { $type: "color", $value: "#111827" },
      },
      text: {
        primary: { $type: "color", $value: "#f8fafc", $extensions: { mode: { dark: "#f1f5f9" } } },
        "on-surface-inverse": { $type: "color", $value: "#ffffff" },
      },
    });
    assert.equal(r7InvModes.parity.missingInLight.length, 0, "Base $value acts as light mode when $extensions.mode omits light");
    assert.ok(r7InvModes.contrast.failingPairs.some((p) => p.fg === "text.primary" && p.mode === "light"), "Invariant surface.default must pair in light mode");
    assert.ok(r7InvModes.contrast.failingPairs.some((p) => p.fg === "text.primary" && p.mode === "dark"), "Invariant surface.default must pair in dark mode");
    assert.ok(
      !r7InvModes.contrast.failingPairs.some((p) => p.fg === "text.on-surface-inverse" && p.bg === "surface.default"),
      "text.on-surface-inverse must skip surface.default and pair with surface.inverse"
    );

    const r7Dir = join(scratch, "r7-tokens-fixes");
    mkdirSync(r7Dir, { recursive: true });
    const fiftyFiveOrphans = Array.from({ length: 55 }, (_, i) => `  --semantic-orphan-${String(i + 1).padStart(2, "0")}: ${i + 1}px;`).join("\n");
    writeFileSync(
      join(r7Dir, "orphans.css"),
      [
        ":root {",
        fiftyFiveOrphans,
        "  --sh: 0 2px color-mix(in srgb, #123456 50%, var(--a, rgb(1,2,3))) !important;",
        "}",
        "/* dsaf-ignore dsaf/semantic-orphan-var -- intentional token kept for downstream consumer */",
        ".card { color: var(--semantic-orphan-55, #000000); }",
      ].join("\n")
    );
    writeFileSync(
      join(r7Dir, "App.tsx"),
      [
        "export function App(important: boolean) {",
        "  if (!important) return <div style=\"font-family: 'Inter', sans-serif; margin: 13px\">hi</div>;",
        "  return <div style={{ color: 'red !important' }}>ok</div>;",
        "}",
      ].join("\n")
    );
    const r7Scan = scanTarget(r7Dir, { reportUnusedIgnores: true });
    assert.equal(r7Scan.drift.importantOverrides, 1, "Only JSX style={{...}} !important must count (not CSS var or JS !important)");
    assert.equal(r7Scan.drift.offGridSpacingHits, 1, "Nested single quote inside HTML style=\"...\" must not hide 13px");
    assert.ok(r7Scan.drift.semanticOrphanCount >= 54);
    assert.equal(
      r7Scan.ciFindings.active.filter((f) => f.ruleId === "dsaf/semantic-orphan-var").length,
      r7Scan.drift.semanticOrphanCount,
      "Must emit all >50 semantic orphan findings without truncation"
    );
  });

  section("semantic-orphan-var", () => {
    // dsaf/semantic-orphan-var consumers outside stylesheets: a Tailwind config that maps a used utility name to the
    // variable, a component from a package that the variable is handed to, and a real orphan that stays reported.
    {
      const orphanIds = (dir) =>
        scanTarget(dir)
          .ciFindings.active.filter((f) => f.ruleId === "dsaf/semantic-orphan-var")
          .map((f) => /`([^`]+)`/.exec(f.message)[1])
          .sort();
      const twDir = join(scratch, "orphan-tw-config");
      mkdirSync(twDir, { recursive: true });
      writeFileSync(join(twDir, "globals.css"), ":root {\n  --background: 0 0% 100%;\n  --accent: 1 1% 1%;\n  --radius: 4px;\n  --ease-x: ease;\n  --lonely: 1px;\n}\n");
      writeFileSync(
        join(twDir, "tailwind.config.js"),
        'module.exports = { theme: { extend: { colors: { background: "hsl(var(--background))", accent: { DEFAULT: "hsl(var(--accent))" } }, borderRadius: { lg: `var(--radius)` }, keyframes: { x: { to: { transitionTimingFunction: "var(--ease-x)" } } } } } };\n'
      );
      writeFileSync(join(twDir, "Page.tsx"), 'export const P = () => <div className="bg-background rounded-lg">x</div>;\n');
      assert.deepEqual(orphanIds(twDir), ["--accent", "--lonely"], "Tailwind config: a used utility name or an unattributed var() consumes the variable");

      const pkgDir = join(scratch, "orphan-package-component");
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(join(pkgDir, "theme.css"), ":root {\n  --va-card-box-shadow: none;\n  --va-panel-gap: 8px;\n  --card-gap: 4px;\n}\n");
      writeFileSync(join(pkgDir, "Toast.svelte"), '<script>\n  import { Toaster as Sonner } from "svelte-sonner";\n  import Local from "./Local.svelte";\n</script>\n<Sonner style="--toast-bg: #fff;" />\n<Local style="--local-bg: #fff;" />\n');
      writeFileSync(join(pkgDir, "Page.vue"), "<template>\n  <VaCard>a</VaCard>\n  <VaPanel>b</VaPanel>\n  <Card>c</Card>\n</template>\n");
      writeFileSync(join(pkgDir, "VaPanel.vue"), "<template><section><slot /></section></template>\n");
      assert.deepEqual(
        orphanIds(pkgDir),
        ["--card-gap", "--local-bg", "--va-panel-gap"],
        "a package component consumes what is set on it or named after it; a local component and a one-word name do not"
      );

      // A Tailwind config nested 5,000 objects deep: no stack overflow, one pass, and the var() below the nesting cap
      // still counts as a use.
      const deepTw = `module.exports = { theme: { colors: { a: ${"{ a: ".repeat(5000)}"var(--x)"${" }".repeat(5000)} } } };\n`;
      const twStarted = Date.now();
      assert.deepEqual([...tailwindConfigVarUses(deepTw, () => false, ["bg-"])], ["--x"], "a var() below the Tailwind nesting cap counts as a use");
      assert.ok(Date.now() - twStarted < budgetMs(2000), "tailwindConfigVarUses must stay linear on 5,000 nested objects");
      const shallowTw =
        'module.exports = { theme: { extend: { colors: { primary: { DEFAULT: "hsl(var(--primary))", fg: "var(--pfg)", x: "var(--nope)" }, ...spread("var(--sp)") }, borderRadius: { DEFAULT: "var(--r)", lg: "var(--rlg)" } } }, plugins: [x("var(--pl)")] };';
      assert.deepEqual(
        [...tailwindConfigVarUses(shallowTw, (_p, n) => n === "primary" || n === "primary-fg", ["bg-"])].sort(),
        ["--pfg", "--pl", "--primary", "--r"],
        "tailwindConfigVarUses: seen utility names, bare DEFAULTs and var() outside theme sections count"
      );

      // Custom-property keys far from the last `<` (here `1 < 2` at the top): the open-tag look-back is bounded, so the
      // scan stays linear in the file size.
      const farDir = join(scratch, "orphan-open-tag-lookback");
      mkdirSync(farDir, { recursive: true });
      const farKeys = Array.from({ length: 10000 }, (_, k) => `  "--v${k}": 1,\n`).join("");
      writeFileSync(join(farDir, "Far.tsx"), `export const t = 1 < 2;\n${"export const pad = 0;\n".repeat(45000)}export const o = {\n${farKeys}};\n`);
      const farStarted = Date.now();
      scanTarget(farDir);
      assert.ok(Date.now() - farStarted < budgetMs(12000), "custom-property keys far from a `<` must not rescan the file back to it");
    }
  });

  section("r8", () => {
    // Round 8 regressions: base.json + dark.json no shadow/missingInLight, cross-mode acyclic swap,
    // camelCase onBrandPrimary/onSurfaceInverse + surface.inverseSurface, non-theme $extensions.mode, nested auth token JSON
    const r8BaseDark = analyzeDtcgModesAndContrast({
      base: {
        surface: { canvas: { $type: "color", $value: "#ffffff" } },
        text: { primary: { $type: "color", $value: "#111827" } },
      },
      dark: {
        base: {
          surface: { canvas: { $type: "color", $value: "#0f172a" } },
          text: { primary: { $type: "color", $value: "#f8fafc" } },
        },
      },
    });
    assert.equal(r8BaseDark.parity.missingInLight.length, 0, "Base tokens overridden in dark must fill light without missingInLight");
    assert.equal(r8BaseDark.parity.missingInDark.length, 0);
    assert.equal(r8BaseDark.contrast.failingPairs.length, 0, "Light #111827 on dark #0f172a must NOT pair cleanly");

    const r8CrossSwap = validateDtcgTokens({
      a: { $type: "color", $value: "#ffffff", $extensions: { mode: { light: "{b}", dark: "#ffffff" } } },
      b: { $type: "color", $value: "#111827", $extensions: { mode: { light: "#111827", dark: "{a}" } } },
    });
    assert.equal(
      r8CrossSwap.blockingIssues.filter((i) => i.type === "circular_reference").length,
      0,
      "Acyclic cross-mode token swap must not report circular_reference"
    );

    const r8Camel = analyzeDtcgModesAndContrast({
      brand: { primary: { $type: "color", $value: "#1d4ed8" } },
      surface: {
        default: { $type: "color", $value: "#ffffff" },
        inverseSurface: { $type: "color", $value: "#0f172a" },
      },
      text: {
        onBrandPrimary: { $type: "color", $value: "#ffffff" },
        onSurfaceInverse: { $type: "color", $value: "#ffffff" },
      },
    });
    assert.ok(
      r8Camel.contrast.samplePairs.some((p) => p.fg === "text.onBrandPrimary" && p.bg === "brand.primary"),
      "camelCase onBrandPrimary must match brand.primary"
    );
    assert.ok(
      !r8Camel.contrast.samplePairs.some((p) => p.fg === "text.onSurfaceInverse" && p.bg === "surface.default"),
      "camelCase onSurfaceInverse must not pair with light surface.default"
    );
    assert.ok(
      r8Camel.contrast.samplePairs.some((p) => p.fg === "text.onSurfaceInverse" && p.bg === "surface.inverseSurface"),
      "camelCase onSurfaceInverse must pair with surface.inverseSurface"
    );

    const r8Density = analyzeDtcgModesAndContrast({
      spacing: { gap: { $type: "dimension", $value: "8px", $extensions: { mode: { compact: "4px", comfortable: "12px" } } } },
    });
    assert.equal(r8Density.parity.hasModes, false, "Non-theme density modes must not trigger dark mode parity errors");
    assert.equal(r8Density.parity.missingInDark.length, 0);

    const r8AuthDir = join(scratch, "r8-auth-json");
    mkdirSync(join(r8AuthDir, "config"), { recursive: true });
    mkdirSync(join(r8AuthDir, "tokens"), { recursive: true });
    writeFileSync(join(r8AuthDir, "config/github-access-token.json"), JSON.stringify({ token: "secret" }));
    writeFileSync(join(r8AuthDir, "google-oauth-tokens.json"), JSON.stringify({ token: "secret" }));
    writeFileSync(join(r8AuthDir, "stripe-api-token.json"), JSON.stringify({ token: "secret" }));
    writeFileSync(join(r8AuthDir, "tokens/color-tokens.json"), JSON.stringify({ bg: { $type: "color", $value: "#ffffff" } }));
    const r8AuthScan = scanTarget(r8AuthDir);
    assert.equal(r8AuthScan.filesScanned.tokenJson, 1, "Auth token files with hyphenated prefixes must be excluded");
  });

  section("r9", () => {
    // Round 9 regressions (R9-A2-04, R9-A2-05, R9-A2-06, R9-A2-12): light-dark merged filename, on-light/on-dark & border exclusion,
    // Vue :style off-grid spacing, data-style exclusions, auth/tokens.json & tokenizer.json exclusions
    const r9Dir = join(scratch, "r9-tok-dir");
    mkdirSync(join(r9Dir, "tokens"), { recursive: true });
    mkdirSync(join(r9Dir, "auth"), { recursive: true });
    mkdirSync(join(r9Dir, "src"), { recursive: true });
    writeFileSync(
      join(r9Dir, "tokens/light-dark.tokens.json"),
      JSON.stringify({
        primitive: { blue: { $type: "color", $value: "#1d4ed8" }, darkBlue: { $type: "color", $value: "#93c5fd" } },
        light: { brand: { $type: "color", $value: "{primitive.blue}" }, surface: { default: { $type: "color", $value: "#ffffff" } }, text: { primary: { $type: "color", $value: "#111827" } } },
        dark: { brand: { $type: "color", $value: "{primitive.darkBlue}" }, surface: { default: { $type: "color", $value: "#0b0f19" } }, text: { primary: { $type: "color", $value: "#f8fafc" } } },
      })
    );
    writeFileSync(join(r9Dir, "auth/tokens.json"), JSON.stringify({ access: { $value: "{env.SECRET}" } }));
    writeFileSync(join(r9Dir, "tokenizer.json"), JSON.stringify({ model: { vocab: { a: 0 } } }));
    writeFileSync(join(r9Dir, "src/VueSpacing.vue"), `<template><div :style="{ padding: '13px', marginTop: '17px' }" data-style="padding: 13px; color: red !important">Hi</div></template>\n`);
    const r9Scan = scanTarget(r9Dir);
    assert.equal(r9Scan.filesScanned.tokenJson, 1, "Only tokens/light-dark.tokens.json must count; auth/tokens.json and tokenizer.json excluded");
    assert.equal(r9Scan.dtcg.blockingIssues.length, 0, "Shared primitives in light-dark.tokens.json must resolve cleanly");
    assert.equal(r9Scan.dtcgModes.parity.missingInDark.length, 0);
    assert.equal(r9Scan.dtcgModes.contrast.wcagFailures, 0);
    assert.equal(r9Scan.drift.offGridSpacingHits, 2, "Vue :style off-grid spacing must hit 2 while data-style hits 0");
    assert.equal(r9Scan.drift.importantOverrides, 0, "data-style !important must not trigger");

    const r9OnLightDark = analyzeDtcgModesAndContrast({
      light: {
        surface: { default: { $type: "color", $value: "#ffffff" } },
        accent: { primary: { $type: "color", $value: "#1d4ed8" } },
        text: { "on-light": { $type: "color", $value: "#111827" } },
      },
      dark: {
        surface: { default: { $type: "color", $value: "#0b0f19" } },
        accent: { primary: { $type: "color", $value: "#93c5fd" } },
        text: { "on-dark": { $type: "color", $value: "#f8fafc" } },
      },
    });
    assert.equal(r9OnLightDark.contrast.wcagFailures, 0, "on-light/on-dark must not pair with accent colors");

    const r9BorderRole = analyzeDtcgModesAndContrast({
      brand: { primary: { $type: "color", $value: "#1d4ed8" } },
      border: { primary: { $type: "color", $value: "#e2e8f0" } },
      text: { "on-primary": { $type: "color", $value: "#ffffff" } },
    });
    assert.equal(r9BorderRole.contrast.wcagFailures, 0, "text.on-primary must never pair against border.primary");
  });

  section("r10", () => {
    // Round 10 regressions (R10-A2-08, R10-A2-13, R10-A2-14, R10-A2-15, R10-A2-17, R10-A2-19):
    // parity-complete light/dark with on-light & on-dark, capitalized $extensions.mode Light/Dark,
    // snake_case text.on_primary, .astro files, nested auth/google/tokens.json exclusion, Vue quoted kebab :style keys
    const r10ParityOnLightDark = analyzeDtcgModesAndContrast({
      light: {
        surface: { default: { $type: "color", $value: "#ffffff" } },
        text: {
          "on-light": { $type: "color", $value: "#111827" },
          "on-dark": { $type: "color", $value: "#f8fafc" },
        },
      },
      dark: {
        surface: { default: { $type: "color", $value: "#0b0f19" } },
        text: {
          "on-light": { $type: "color", $value: "#111827" },
          "on-dark": { $type: "color", $value: "#f8fafc" },
        },
      },
    });
    assert.equal(r10ParityOnLightDark.parity.missingInDark.length, 0);
    assert.equal(r10ParityOnLightDark.contrast.wcagFailures, 0, "on-light/on-dark in parity-complete themed set must respect mode polarity");

    const r10CapExt = analyzeDtcgModesAndContrast({
      surface: { default: { $type: "color", $value: "#ffffff", $extensions: { mode: { Light: "#ffffff", Dark: "#0b0f19" } } } },
      text: { primary: { $type: "color", $value: "#111827", $extensions: { mode: { Light: "#111827", Dark: "#111827" } } } },
    });
    assert.equal(r10CapExt.parity.hasModes, true, "Capitalized Light/Dark $extensions.mode must be detected");
    assert.equal(r10CapExt.contrast.wcagFailures, 1, "Failing capitalized Dark contrast pair must be caught");

    const r10SnakeRole = analyzeDtcgModesAndContrast({
      surface: { default: { $type: "color", $value: "#ffffff" } },
      brand: { primary: { $type: "color", $value: "#1d4ed8" } },
      text: { on_primary: { $type: "color", $value: "#ffffff" } },
    });
    assert.equal(r10SnakeRole.contrast.wcagFailures, 0, "Snake_case text.on_primary must pair with brand.primary, not surface.default");

    const r10Dir = join(scratch, "r10-tok-dir");
    mkdirSync(join(r10Dir, "auth/google"), { recursive: true });
    mkdirSync(join(r10Dir, "src/components"), { recursive: true });
    writeFileSync(join(r10Dir, "auth/google/tokens.json"), JSON.stringify({ access: { $type: "color", $value: "#ff00aa" } }));
    writeFileSync(join(r10Dir, "src/components/Card.astro"), "<style>.box { color: #ff00aa; }</style>\n<div class='p-4'>Hi</div>\n");
    writeFileSync(
      join(r10Dir, "src/components/VueQuoted.vue"),
      `<template><div :style="{ 'padding-top': '13px', 'border-radius': '7px', 'margin': '17px' }">Hi</div></template>\n`
    );
    const r10Scan = scanTarget(r10Dir);
    assert.equal(r10Scan.filesScanned.tokenJson, 0, "Nested auth/google/tokens.json must be excluded");
    assert.equal(r10Scan.filesScanned.uiAndStyle, 2, "Both .astro and .vue files must be scanned");
    assert.equal(r10Scan.drift.hardcodedColorHits, 1, ".astro <style> hex must be detected");
    assert.equal(r10Scan.drift.offGridSpacingHits, 3, "Vue quoted kebab :style keys must flag all 3 off-grid px values");
  });

  section("r11", () => {
    // Round 11 regressions (R11-A2-06, R11-A2-07, R11-A2-14, R11-A2-15, R11-A2-22):
    const r11DtcgDir = join(scratch, "r11-dtcg");
    mkdirSync(join(r11DtcgDir, "tokens"), { recursive: true });
    writeFileSync(
      join(r11DtcgDir, "tokens/tokens.json"),
      JSON.stringify({
        font: { weight: { light: { $type: "fontWeight", $value: 300 }, bold: { $type: "fontWeight", $value: 700 } } },
        color: { "surface-default": { $type: "color", $value: "#ffffff" }, "text-primary": { $type: "color", $value: "#ffffff" } },
      })
    );
    const r11Res = scanTarget(r11DtcgDir);
    assert.equal(r11Res.dtcgModes.parity.hasModes, false, "font.weight.light must not trigger false light/dark mode parity");
    assert.equal(r11Res.dtcgModes.contrast.wcagFailures, 1, "Kebab-case color.text-primary on color.surface-default must detect 1:1 Floor contrast failure");
    assert.equal(
      analyzeDtcgModesAndContrast({
        color: {
          primary: { $type: "color", $value: "#ffffff" },
          onprimary: { $type: "color", $value: "#ffffff" },
        },
      }).contrast.wcagFailures,
      1,
      "Collapsed color.onprimary on color.primary must detect 1:1 Floor contrast failure"
    );

    const r11CycleDir = join(scratch, "r11-cycle");
    mkdirSync(join(r11CycleDir, "tokens"), { recursive: true });
    writeFileSync(
      join(r11CycleDir, "tokens/cycle.json"),
      JSON.stringify({
        a: { $type: "color", $value: "#ffffff", $extensions: { mode: { Dark: "{b}" } } },
        b: { $type: "color", $value: "#000000", $extensions: { mode: { dark: "{a}" } } },
      })
    );
    const r11CycleRes = scanTarget(r11CycleDir);
    assert.equal(
      r11CycleRes.dtcg.blockingIssues.some((i) => i.type === "circular_reference"),
      true,
      "Mixed-case Dark/dark $extensions.mode cycle must be caught"
    );

    const r11UiDir = join(scratch, "r11-ui");
    mkdirSync(join(r11UiDir, "src"), { recursive: true });
    writeFileSync(
      join(r11UiDir, "src/App.css"),
      ".card { color: oklch(calc(0.55 + 0.1) 0.18 var(--brand-hue)); padding: var(--space-13px); border-top-left-radius: 7px; }\n"
    );
    writeFileSync(
      join(r11UiDir, "src/Comp.tsx"),
      [
        'export const Comp = ({ ok }: { ok: boolean }) => <div style={{ padding: ok ? "13px" : "17px" }} />;',
        "export const StyledBox = styled.div`padding: 13px;`;",
      ].join("\n") + "\n"
    );
    writeFileSync(
      join(r11UiDir, "src/View.svelte"),
      `<div style="padding: {compact ? '13px' : '17px'}" style:margin="11px">Hi</div>\n`
    );
    const r11UiRes = scanTarget(r11UiDir);
    assert.equal(r11UiRes.drift.hardcodedColorHits, 0, "Nested calc() inside oklch(... var(--brand-hue)) must stay tokenized");
    assert.equal(r11UiRes.drift.offGridSpacingHits, 7, "Off-grid px must ignore --space-13px and catch border-top-left-radius, ternary JSX, styled.div, and Svelte style/style:");
  });

  section("r12", () => {
    // Round 12 regressions (R12-A2-07, R12-A2-08, R12-A2-15..18):
    const bigSurfaces = {};
    for (let si = 1; si <= 8; si++) bigSurfaces[`base${si}`] = { $type: "color", $value: "#ffffff" };
    const bigTexts = {};
    for (let ti = 1; ti <= 5; ti++) bigTexts[`t${ti}`] = { $type: "color", $value: "#111827" };
    bigTexts.broken = { $type: "color", $value: "#cccccc" };
    const r12BigContrast = analyzeDtcgModesAndContrast({ surface: bigSurfaces, text: bigTexts });
    assert.equal(r12BigContrast.contrast.pairsEvaluated, 48, "Must evaluate > 36 contrast pairs without truncating");
    assert.equal(r12BigContrast.contrast.wcagFailures, 8, "Must catch all 8 failing pairs past pair #36");

    assert.equal(
      analyzeDtcgModesAndContrast({
        surface: { default: { $type: "color", $value: "#ffffff" }, dark: { $type: "color", $value: "#0b0f19" } },
        text: {
          primary: { $type: "color", $value: "#111827" },
          "on-dark": { $type: "color", $value: "#ffffff" },
          border: { $type: "color", $value: "#cbd5e1" },
          icon: { $type: "color", $value: "#94a3b8" },
        },
      }).contrast.wcagFailures,
      0,
      "Non-text text.border/text.icon and single-theme surface.dark + text.on-dark must produce 0 false contrast failures"
    );

    const r12UiDir = join(scratch, "r12-ui");
    mkdirSync(join(r12UiDir, "src"), { recursive: true });
    writeFileSync(
      join(r12UiDir, "src/Box.tsx"),
      [
        "const Box = styled.div`padding: 16px`;",
        "const Heading = styled.h1`font-size: 13px`;",
        '<div className="border-b-[#ff00aa] divide-[#123456] shadow-[#112233] caret-[#445566] -mt-gutter divide-divider" />',
      ].join("\n") + "\n"
    );
    writeFileSync(join(r12UiDir, "src/theme.css"), "@theme { --spacing-gutter: 12px; --color-divider: #e2e8f0; }\n");
    writeFileSync(join(r12UiDir, "src/V.vue"), "<template><div :style=\"{ color: flag ? --retries : '#ff00aa' }\" /></template>\n");
    writeFileSync(join(r12UiDir, "src/S.svelte"), '<div style:--brand="#1d4ed8" style="color: var(--brand)">Hi</div>\n');
    trySymlink(join(r12UiDir, "src/nonexistent.css"), join(r12UiDir, "src/broken.css"), "file", true);
    const r12Scan = scanTarget(r12UiDir);
    assert.equal(r12Scan.drift.offGridSpacingHits, 0, "Single-line styled.div closing backtick must not bleed font-size: 13px into padding:");
    assert.equal(r12Scan.drift.tailwind.arbitraryColors, 4, "Must count border-b, divide, shadow, caret arbitrary colors");
    assert.equal(r12Scan.drift.hardcodedColorHits, 1, "Must count Vue :style #ff00aa and skip Svelte style:--brand");
    assert.equal(r12Scan.drift.orphanCssVariableCount, 0, "Must consume --spacing-gutter via -mt-gutter and --color-divider via divide-divider, and ignore Vue --retries");
  });

  section("r13", () => {
    // Round 13 regressions (R13-A2-06, R13-A2-15, R13-A2-16, R13-A2-21):
    assert.equal(
      analyzeDtcgModesAndContrast({
        primitive: {
          ink: { 50: { $type: "color", $value: "#f8fafc" }, 900: { $type: "color", $value: "#0f172a" } },
          surface: { 50: { $type: "color", $value: "#ffffff" }, 900: { $type: "color", $value: "#0b0f19" } },
        },
        light: {
          surface: { default: { $type: "color", $value: "{primitive.surface.50}" } },
          text: { primary: { $type: "color", $value: "{primitive.ink.900}" } },
        },
        dark: {
          surface: { default: { $type: "color", $value: "{primitive.surface.900}" } },
          text: { primary: { $type: "color", $value: "{primitive.ink.50}" } },
        },
      }).contrast.wcagFailures,
      0,
      "2-tier primitive + semantic light/dark DTCG tokens must have 0 contrast failures"
    );
    assert.equal(
      analyzeDtcgModesAndContrast({
        color: {
          primary: { $type: "color", $value: "#1d4ed8" },
          primaryContainer: { $type: "color", $value: "#dbeafe" },
          onPrimary: { $type: "color", $value: "#ffffff" },
          onPrimaryContainer: { $type: "color", $value: "#1e3a8a" },
        },
      }).contrast.wcagFailures,
      0,
      "onPrimary must not cross-pair against primaryContainer"
    );

    const r13TokDir = join(scratch, "r13-tok");
    mkdirSync(join(r13TokDir, "src"), { recursive: true });
    writeFileSync(join(r13TokDir, "src/tokens.css"), ":root { --brand-surface: #ffffff; --brand-ink: #111827; }\n");
    writeFileSync(join(r13TokDir, "src/esc.css"), ".before\\:content-\\[\\'\\*\\'\\] { color: #ff00aa; }\n.btn { color: var(--brand-ink); }\n");
    writeFileSync(
      join(r13TokDir, "src/Card.tsx"),
      [
        'export const Card = () => <div className="bg-(--brand-surface) text-(color:--brand-ink)" />;',
        'export const Dot = ({ onSelect }: { onSelect: () => void }) => <circle cx="12" cy="12" r="6" onClick={() => onSelect()} fill="#F4BA17" />;',
      ].join("\n") + "\n"
    );
    const r13TokScan = scanTarget(r13TokDir);
    assert.equal(r13TokScan.drift.hardcodedColorHits, 1, "Escaped selector quote must not hide #ff00aa while <circle onClick={() => ...}> masks SVG fill");
    assert.equal(r13TokScan.drift.svgPaletteHits, 1, "Standalone SVG <circle> with arrow fn onClick must count as svgPaletteHits");
    assert.equal(r13TokScan.drift.orphanCssVariableCount, 0, "Tailwind v4 bg-(--var) and text-(color:--var) must count as usedVars");
    assert.equal(r13TokScan.drift.colorTokenRefs, 3, "Tailwind v4 var utilities must increment colorTokenRefs alongside var()");
  });

  section("r14+audit-r13", () => {
    // Round 14 regressions (R14-A2-13, R14-A2-15, R14-A2-16, R14-A2-18):
    const r14SubRoleAnalysis = analyzeDtcgModesAndContrast({
      color: {
        primaryLight: { $type: "color", $value: "#1d4ed8" },
        primaryLightSubtle: { $type: "color", $value: "#eff6ff" },
        onPrimaryLight: { $type: "color", $value: "#ffffff" },
      },
    });
    assert.equal(r14SubRoleAnalysis.contrast.wcagFailures, 0, "Adjacent camelCase sub-roles (primaryLightSubtle vs onPrimaryLight) must not cross-pair");

    const r14TokDir = join(scratch, "r14-tokens");
    mkdirSync(r14TokDir, { recursive: true });
    writeFileSync(
      join(r14TokDir, "styles.css"),
      ':root { --drawer-offset: 24px; }\n.tip::after { content: "--mode: dark"; }\n'
    );
    writeFileSync(
      join(r14TokDir, "Drawer.tsx"),
      [
        'export const Drawer = ({ compact }: { compact: boolean }) => (',
        '  <div',
        '    className="-mt-(--drawer-offset) -translate-x-(--drawer-offset)"',
        '    style={{',
        '      padding: compact',
        '        ? "13px"',
        '        : "17px",',
        '    }}',
        '  />',
        ');',
      ].join("\n") + "\n"
    );
    const r14TokScan = scanTarget(r14TokDir);
    assert.equal(r14TokScan.drift.orphanCssVariableCount, 0, 'Quoted "--mode: dark" must not become an orphan and negative -mt-(--drawer-offset) must resolve usedVars');
    // -mt-(--x) / -translate-x-(--x) use a spacing token: they resolve usedVars but are not colour token references.
    assert.equal(r14TokScan.drift.colorTokenRefs, 0, "Negative Tailwind v4 spacing var utilities must not count in colorTokenRefs");

    // Audit r13: colorTokenRefs counts only colour-bearing token references, so it agrees with hardcodedColorHits.
    const r13ColorRefDir = join(scratch, "r13-color-refs");
    mkdirSync(join(r13ColorRefDir, "src"), { recursive: true });
    writeFileSync(
      join(r13ColorRefDir, "src/app.css"),
      ":root { --space-2: 8px; --radius-md: 6px; }\n.a { padding: var(--space-2); margin: var(--space-2); gap: var(--space-2); border-radius: var(--radius-md); color: #ff0000; }\n.pull { margin-top: -13px; }\n"
    );
    const r13SpacingOnly = scanTarget(r13ColorRefDir);
    assert.equal(r13SpacingOnly.drift.colorTokenRefs, 0, `Spacing/radius var() must not count as colour token refs: ${JSON.stringify(r13SpacingOnly.drift)}`);
    assert.equal(r13SpacingOnly.drift.tokenCompliancePct, 0, "One hardcoded colour and no colour token refs is 0% compliance");
    assert.ok(
      r13SpacingOnly.ciFindings.active.some((f) => f.ruleId === "dsaf/off-grid-spacing" && f.message.includes("`margin-top: -13px`")),
      `Off-grid label must keep the minus sign: ${JSON.stringify(r13SpacingOnly.ciFindings.active.map((f) => f.message))}`
    );
    writeFileSync(
      join(r13ColorRefDir, "src/Btn.jsx"),
      [
        'import styled from "styled-components";',
        "export const Btn = styled.button`",
        "  color: ${({ theme }) => theme.colors.fg};",
        "  background: ${({ theme }) => theme.colors.bg};",
        "  border: 1px solid ${({ theme }) => theme.colors.border};",
        "  padding: ${({ theme }) => theme.space[2]}px;",
        "  outline-color: ${(p) => (p.active ? 'red' : 'blue')};",
        "`;",
        'export const A = () => <div className="bg-[var(--brand)] p-[var(--space-2)] text-(length:--fs) text-(--ink)" style={{ "background-color": "var(--surface)", paddingTop: "var(--space-2)" }} />;',
      ].join("\n") + "\n"
    );
    const r13Mixed = scanTarget(r13ColorRefDir);
    // 3 theme interpolations (color, background, border) + bg-[var()] + text-(--ink) + "background-color" = 6; padding,
    // p-[var()], text-(length:) and paddingTop are not colour; the non-theme outline-color interpolation is not a token.
    assert.equal(r13Mixed.drift.colorTokenRefs, 6, `Theme interpolations and colour utilities count, spacing does not: ${JSON.stringify(r13Mixed.drift)}`);
    // Audit r13 round 4: the property look-back crosses `${...}` interpolations (balanced ones before the value, and the
    // unclosed one the value sits in) instead of stopping at their braces.
    const r13InterpDir = join(scratch, "r13-interp-refs");
    mkdirSync(join(r13InterpDir, "src"), { recursive: true });
    writeFileSync(
      join(r13InterpDir, "src/B.tsx"),
      [
        'import styled from "styled-components";',
        "export const B = styled.button`",
        '  color: ${(p) => (p.ok ? "var(--fg-ok)" : "var(--fg-bad)")};',
        '  background: ${(p) => (p.ok ? "#ffffff" : "#000000")};',
        "`;",
      ].join("\n") + "\n"
    );
    const r13Interp = scanTarget(r13InterpDir);
    assert.equal(r13Interp.drift.colorTokenRefs, 2, `var() inside a styled ternary interpolation is a colour ref: ${JSON.stringify(r13Interp.drift)}`);
    assert.equal(r13Interp.drift.tokenCompliancePct, 50, "Two colour var() refs and two hex literals are 50% compliance");
    const r13TplDir = join(scratch, "r13-tpl-refs");
    mkdirSync(join(r13TplDir, "src"), { recursive: true });
    writeFileSync(
      join(r13TplDir, "src/C.tsx"),
      'export const C = () => <div style={{ background: `linear-gradient(${dir}, var(--g1), var(--g2))`, color: "#123456" }} />;\n'
    );
    const r13Tpl = scanTarget(r13TplDir);
    assert.equal(r13Tpl.drift.colorTokenRefs, 2, `var() after a \${} in a JS style value is a colour ref: ${JSON.stringify(r13Tpl.drift)}`);
    assert.equal(r13Tpl.drift.tokenCompliancePct, 66.7, "Two colour var() refs and one hex literal are 66.7% compliance");
    // Audit r13 round 9: a ternary branch before `:` is not the property (`color: ok ? primary : "var(--b)"`).
    for (const [i, expr] of ['ok ? primary : "var(--b)"', 'ok ? "red" : "var(--b)"'].entries()) {
      const tDir = join(scratch, `r13-ternary-${i}`);
      mkdirSync(join(tDir, "src"), { recursive: true });
      writeFileSync(join(tDir, "src/a.jsx"), `export const A = ({ ok }) => <div style={{ color: ${expr} }} />;\n`);
      const tRes = scanTarget(tDir);
      assert.equal(tRes.drift.colorTokenRefs, 1, `var() in a colour ternary (${expr}) is a colour ref: ${JSON.stringify(tRes.drift)}`);
    }
    // Audit r13 round 10: `?.`, `??` and a `?` inside a string are not ternaries; a ternary span never crosses `,`.
    const r13QCases = [
      ["optchain", "a.jsx", `export const A = ({ a }) => <div style={{ width: a?.w, color: "var(--b)" }} />;\n`, 1],
      ["nullish", "a.jsx", `export const A = ({ a }) => <div style={{ width: a ?? 1, color: "var(--b)" }} />;\n`, 1],
      ["ternary", "a.jsx", `export const A = ({ ok }) => <div style={{ color: ok ? "red" : "var(--b)" }} />;\n`, 1],
      ["optchain-nullish", "a.jsx", `export const A = ({ a }) => <div style={{ color: a?.c ?? "var(--b)" }} />;\n`, 1],
      ["ts-optional", "a.jsx", `type P = { color?: string };\nexport const A = () => <div style={{ color: "var(--b)" }} />;\n`, 1],
      ["url-query", "a.jsx", `export const A = () => <div style={{ backgroundImage: "url(a.png?v=1)", color: "var(--b)" }} />;\n`, 1],
      ["url-query-css", "a.css", `.a { background: url(x.png?v=1) no-repeat; color: var(--b); }\n`, 1],
      ["ternary-width", "a.jsx", `export const A = ({ ok }) => <div style={{ width: ok ? 1 : "var(--b)" }} />;\n`, 0],
    ];
    for (const [name, file, src, want] of r13QCases) {
      const qDir = join(scratch, `r13-q-${name}`);
      mkdirSync(join(qDir, "src"), { recursive: true });
      writeFileSync(join(qDir, "src", file), src);
      const qRes = scanTarget(qDir);
      assert.equal(qRes.drift.colorTokenRefs, want, `${name}: ${want} colour var() ref(s): ${JSON.stringify(qRes.drift)}`);
    }
    // Audit r13 round 11: `?.` / `??` inside a ternary branch no longer hide the ternary, nested ternaries are dropped
    // whole, and the non-colour controls stay at 0.
    const r13TStyle = (body) => `export const A = ({ ok, a, b, c, d, e, f, x, theme, primary, base, fn }) => <div style={{ ${body} }} />;\n`;
    const r13TCases = [
      ["simple", r13TStyle(`color: ok ? primary : "var(--b)"`), 1],
      ["tpl-before", r13TStyle("color: `${a ? 'x' : 'y'}`, background: \"var(--b)\""), 1],
      ["tpl-in-branch", r13TStyle("color: ok ? `x${a ? 1 : 2}` : \"var(--b)\""), 1],
      ["string-q-in-branch", r13TStyle(`color: ok ? "a?" : "var(--b)"`), 1],
      ["regex-literal", r13TStyle(`color: /a?b:/.test(x) ? "var(--b)" : "y"`), 1],
      ["nested-cond", r13TStyle(`color: a ? b ? c : d : "var(--b)"`), 1],
      ["nested-else", r13TStyle(`color: a ? b : c ? d : "var(--b)"`), 1],
      ["nested-paren", r13TStyle(`color: a ? (b ? c : d) : "var(--b)"`), 1],
      ["nested-chain", r13TStyle(`color: a ? b : c ? d : e ? f : "var(--b)"`), 1],
      ["multiline", r13TStyle(`\n  color: ok\n    ? primary\n    : "var(--b)"\n`), 1],
      ["spread-before", r13TStyle(`...base, color: ok ? x : "var(--b)"`), 1],
      ["spread-ternary", r13TStyle(`...(ok ? a : b), color: "var(--b)"`), 1],
      ["optchain-in-branch", r13TStyle(`color: ok ? theme?.primary : "var(--b)"`), 1],
      ["nullish-in-branch", r13TStyle(`color: ok ? a ?? b : "var(--b)"`), 1],
      ["optchain-in-cond", r13TStyle(`color: a?.ok ? x : "var(--b)"`), 1],
      ["call-comma-branch", r13TStyle(`color: ok ? fn(a, b) : "var(--b)"`), 1],
      ["padding-ternary", r13TStyle(`padding: ok ? x : "var(--b)"`), 0],
      ["padding-multiline", r13TStyle(`\n  padding: ok\n    ? 4\n    : "var(--b)"\n`), 0],
      ["padding-spread-ternary", r13TStyle(`...(ok ? a : b), padding: "var(--b)"`), 0],
      ["padding-after-optchain", r13TStyle(`color: a?.c, padding: "var(--b)"`), 0],
      ["padding-call-comma", r13TStyle(`padding: ok ? fn(a, b) : "var(--b)"`), 0],
      ["padding-regex", r13TStyle(`width: /a?b/.test(x) ? 1 : 2, padding: "var(--b)"`), 0],
      ["padding-optchain-cond", r13TStyle(`padding: a?.ok ? x : "var(--b)"`), 0],
      ["padding-nested-optchain", r13TStyle(`padding: ok ? theme?.p : "var(--b)"`), 0],
    ];
    for (const [name, src, want] of r13TCases) {
      const tqDir = join(scratch, `r13-t-${name}`);
      mkdirSync(join(tqDir, "src"), { recursive: true });
      writeFileSync(join(tqDir, "src", "a.jsx"), src);
      const tqRes = scanTarget(tqDir);
      assert.equal(tqRes.drift.colorTokenRefs, want, `${name}: ${want} colour var() ref(s): ${JSON.stringify(tqRes.drift)}`);
    }
    // Audit r13 round 12: a colour var() inside a Svelte `style:prop={expr}` counts when prop is a colour property.
    const r13SvCases = [
      ["quoted", `<span style:color="var(--c)">x</span>`, 1],
      ["expr-string", `<span style:color={"var(--c)"}>x</span>`, 1],
      ["nullish", `<span style:background-color={x ?? "var(--c)"}>x</span>`, 1],
      ["ternary", `<span style:color={ok ? "var(--a)" : "var(--b)"}>x</span>`, 2],
      ["important", `<span style:color|important={x ?? "var(--c)"}>x</span>`, 1],
      ["quoted-expr", `<span style:color="{x ?? 'var(--c)'}">x</span>`, 1],
      ["nested-brace", `<span style:color={fn({ a: 1 }) ?? "var(--c)"}>x</span>`, 1],
      ["padding-nullish", `<span style:padding={x ?? "var(--c)"}>x</span>`, 0],
      ["padding-quoted", `<span style:margin="var(--c)">x</span>`, 0],
      ["padding-after-closed-color", `<span style:color={x} style:padding={y ?? "var(--c)"}>x</span>`, 0],
      ["padding-nested-brace", `<span style:padding={fn({ a: 1 }) ?? "var(--c)"}>x</span>`, 0],
      // Round 13: multi-line expressions and `>` inside the expression stay open.
      ["multiline", `<span\n  style:color={ok\n    ? "var(--a)"\n    : "var(--b)"}\n>x</span>`, 2],
      ["gt-in-expr", `<span style:color={n > 5 ? "var(--a)" : "var(--b)"}>x</span>`, 2],
      ["arrow-before", `<span title={() => 1} style:color={x ?? "var(--c)"}>x</span>`, 1],
      ["custom-prop", `<span style:--accent={x ?? "var(--c)"}>x</span>`, 0],
      // A TS annotation is not a directive: the colour declaration inside the object still counts.
      ["ts-annotation-svelte", `<script lang="ts">\nconst style:Theme = { color: "var(--c)" };\n</script>\n<div>x</div>`, 1],
      ["ts-annotation-tsx", `const style:Theme = { color: "var(--c)" };\nexport const A = () => <div style={style} />;`, 1, "a.tsx"],
      // A directive-like phrase in text is not a directive.
      ["prose", `<p>Use style:color={ to set it</p>\n<div style="padding: var(--s)">x</div>`, 0],
      // A `<` or `>` inside attribute values, or a start tag longer than the 240-char head, does not end the tag.
      ["long-tag-tw-variant", `<button class="${"inline-flex items-center rounded-md text-sm [&>svg]:size-4 ".repeat(5)}" style:color={x ?? "var(--c)"}>x</button>`, 1],
      ["long-handler", `<button onclick={() => { a = "${"x".repeat(200)}"; b => b > 1; }} style:color={x ?? "var(--c)"}>x</button>`, 1],
      ["class-dir-lt-gt", `<span class:x={a<b && c>d} style:color={x ?? "var(--c)"}>x</span>`, 1],
      ["generic-attr", `<span use:act={fn<Bar>} style:color={x ?? "var(--c)"}>x</span>`, 1],
      ["title-markup", `<span title="<b>hi</b>" style:color={x ?? "var(--c)"}>x</span>`, 1],
      // A start tag right after text or punctuation is still a tag; a closing tag alone before the phrase makes it text.
      ["after-word", `<p>Total<strong style:color={x ?? "var(--c)"}>x</strong></p>`, 1],
      ["label-input", `<label>Name<input style:color={x ?? "var(--c)"} /></label>`, 1],
      ["after-comma", `<p>Hello,<span style:color={x ?? "var(--c)"}>x</span></p>`, 1],
      ["after-colon", `<p>Total:<span style:color={x ?? "var(--c)"}>x</span></p>`, 1],
      ["after-entity", `<p>Price&nbsp;<span style:color={x ?? "var(--c)"}>x</span></p>`, 1],
      ["after-paren", `<p>(<span style:color={x ?? "var(--c)"}>x</span>)</p>`, 1],
      ["after-dquote", `<p>"<span style:color={x ?? "var(--c)"}>x</span>"</p>`, 1],
      ["after-squote", `<p>'<span style:color={x ?? "var(--c)"}>x</span>'</p>`, 1],
      ["after-backtick", "<p>`<span style:color={x ?? \"var(--c)\"}>x</span>`</p>", 1],
      ["apostrophe-text", `<p>Don't</p><span style:color={x ?? "var(--c)"}>x</span>`, 1],
      ["closing-tag-only-prose", `${"word ".repeat(50)}</em> use style:color={x ?? "var(--c)"} here`, 0],
      // A lone quote in a regex literal inside braces leaves the quote open: the check fails open, not closed.
      ["regex-sq-in-expr", `<div>{name.replace(/'/g, "")}</div>\n<span style:color={x ?? "var(--c)"}>x</span>`, 1],
      ["regex-dq-in-expr", `<p>{t.match(/"/) ? 1 : 0}</p><span style:color={x ?? "var(--c)"}>x</span>`, 1],
      ["regex-sq-in-script", `<script>\n  const big = n > 3;\n  function q(s) { return s.split(/'/); }\n</script>\n<span style:color={x ?? "var(--c)"}>x</span>`, 1],
    ];
    for (const [name, src, want, file = "a.svelte"] of r13SvCases) {
      const svDir = join(scratch, `r13-sv-${name}`);
      mkdirSync(join(svDir, "src"), { recursive: true });
      writeFileSync(join(svDir, "src", file), `${src}\n`);
      const svRes = scanTarget(svDir);
      assert.equal(svRes.drift.colorTokenRefs, want, `svelte ${name}: ${want} colour var() ref(s): ${JSON.stringify(svRes.drift)}`);
    }
    // Audit r13 round 5: only `${...}` is crossed; a plain `}` (a function body here) ends the look-back, so the typed
    // `color:` parameter before it does not make a later non-colour var() a colour ref.
    const r13BodyDir = join(scratch, "r13-body-brace");
    mkdirSync(join(r13BodyDir, "src"), { recursive: true });
    writeFileSync(
      join(r13BodyDir, "src/a.tsx"),
      'export function Icon(color: string) { return null }\nexport const x = <div data-gap="var(--space-2)" />;\n'
    );
    const r13Body = scanTarget(r13BodyDir);
    assert.equal(r13Body.drift.colorTokenRefs, 0, `A colour key before a closed function body does not own a later var(): ${JSON.stringify(r13Body.drift)}`);
    // Audit r13 round 6: a Svelte `{w}` or Angular `{{ w }}` expression inside a style value is crossed like `${...}`.
    const r13SvelteDir = join(scratch, "r13-svelte-brace");
    mkdirSync(join(r13SvelteDir, "src"), { recursive: true });
    writeFileSync(
      join(r13SvelteDir, "src/A.svelte"),
      '<script>let w = 1; let dir = "to right";</script>\n<div style="border: {w}px solid var(--c)">a</div>\n<div style="background: linear-gradient({dir}, var(--d), #fff)">b</div>\n'
    );
    const r13Svelte = scanTarget(r13SvelteDir);
    assert.equal(r13Svelte.drift.colorTokenRefs, 2, `var() after a Svelte {expr} in a style value is a colour ref: ${JSON.stringify(r13Svelte.drift)}`);
    assert.equal(r13Svelte.drift.tokenCompliancePct, 66.7, "Two Svelte colour var() refs and one hex literal are 66.7% compliance");
    const r13NgDir = join(scratch, "r13-angular-brace");
    mkdirSync(join(r13NgDir, "src"), { recursive: true });
    writeFileSync(join(r13NgDir, "src/a.component.html"), '<div style="border: {{w}}px solid var(--c)">a</div>\n');
    const r13Ng = scanTarget(r13NgDir);
    assert.equal(r13Ng.drift.colorTokenRefs, 1, `var() after an Angular {{expr}} in a style value is a colour ref: ${JSON.stringify(r13Ng.drift)}`);
    assert.equal(r14TokScan.drift.offGridSpacingHits, 2, "Multiline ternary JSX style spacing must flag both 13px and 17px");
  });

  section("r15", () => {
    // Round 15 regressions (R15-A2-08, R15-A2-09, R15-A2-12):
    const r15BaseDarkDir = join(scratch, "r15-dtcg-split/tokens");
    mkdirSync(r15BaseDarkDir, { recursive: true });
    writeFileSync(
      join(r15BaseDarkDir, "base.json"),
      JSON.stringify({
        surface: { default: { $type: "color", $value: "#ffffff" }, card: { $type: "color", $value: "{surface.default}" } },
        text: { primary: { $type: "color", $value: "#111827" } },
      })
    );
    writeFileSync(
      join(r15BaseDarkDir, "dark.json"),
      JSON.stringify({
        surface: { default: { $type: "color", $value: "#0b0f19" } },
        text: { primary: { $type: "color", $value: "#f8fafc" } },
      })
    );
    const r15SplitScan = scanTarget(join(scratch, "r15-dtcg-split"));
    assert.equal(r15SplitScan.dtcgModes.contrast.wcagFailures, 0, "Dark mode alias surface.card -> {surface.default} must resolve dark.surface.default override");

    const r15SingleTheme = analyzeDtcgModesAndContrast({
      color: {
        primary: { light: { $type: "color", $value: "#93c5fd" }, dark: { $type: "color", $value: "#1e3a8a" } },
        surface: { default: { $type: "color", $value: "#ffffff" }, dark: { $type: "color", $value: "#0b0f19" } },
        text: { primary: { $type: "color", $value: "#111827" }, onDark: { $type: "color", $value: "#ffffff" } },
      },
    });
    assert.equal(r15SingleTheme.parity.hasModes, false, "Single-theme color.primary.light/dark shade pair must not force hasModes");
    assert.equal(r15SingleTheme.contrast.wcagFailures, 0, "Single-theme palette with surface.dark and onDark must have 0 WCAG contrast failures");

    const r15CssDir = join(scratch, "r15-css");
    mkdirSync(r15CssDir, { recursive: true });
    writeFileSync(
      join(r15CssDir, "styles.css"),
      [
        ":root { --card-variant: elevated; --shadow-md: 0 4px 12px var(--shadow-c); --shadow-c: var(--ink); --ink: #111827; }",
        "@supports ( --brand-primary: #ff00aa ) {",
        "  .card { color: #123456 !important; padding:\n    13px 17px; margin: 8px\n    11px; }",
        "}",
        "@container style(--card-variant: elevated) {",
        "  .card { box-shadow: var(--shadow-md); color: var(--ink); }",
        "}",
      ].join("\n") + "\n"
    );
    writeFileSync(
      join(r15CssDir, "Card.tsx"),
      'export const Card = ({ gap }: { gap: string }) => <div style={{ padding: gap === "13px" ? "16px" : "8px" }} />;\n'
    );
    const r15CssScan = scanTarget(r15CssDir);
    assert.equal(r15CssScan.drift.hardcodedColorHits, 1, "@supports ( --brand-primary: #ff00aa ) must preserve #123456 !important inside block");
    assert.equal(r15CssScan.drift.importantOverrides, 1);
    assert.equal(r15CssScan.drift.semanticOrphanCount, 0, "@container style(--card-variant: elevated) must count --card-variant as used");
    assert.equal(r15CssScan.drift.offGridSpacingHits, 3, "Multiline CSS spacing must catch 13px, 17px, and 11px while excluding gap === '13px' comparison");
  });

  section("r16", () => {
    // Round 16 regressions (R16-A2-01, R16-A2-08, R16-A2-09, R16-A2-12, R16-A2-15, R16-A2-16, R16-A2-18):
    const r16Dir = join(scratch, "r16-tokens");
    mkdirSync(join(r16Dir, "tokens"), { recursive: true });
    writeFileSync(
      join(r16Dir, "tokens/base.json"),
      JSON.stringify({
        surface: { default: { $type: "color", $value: "#ffffff" }, card: { $type: "color", $value: "{surface.default}" } },
        text: { primary: { $type: "color", $value: "#111827" }, "on-light": { $type: "color", $value: "#111827" }, "on-dark": { $type: "color", $value: "#f8fafc" } },
      })
    );
    writeFileSync(
      join(r16Dir, "tokens/dark.json"),
      JSON.stringify({
        surface: { default: { $type: "color", $value: "#0b0f19" } },
        text: { primary: { $type: "color", $value: "#f8fafc" } },
      })
    );
    assert.equal(scanTarget(r16Dir).dtcgModes.contrast.wcagFailures, 0, "Split base+dark alias surface.card must not mark isInvariant: true");

    assert.equal(
      analyzeDtcgModesAndContrast({
        color: {
          surface: { $type: "color", $value: "#ffffff" },
          card: { $type: "color", $value: "#0f172a" },
          onSurface: { $type: "color", $value: "#111827" },
          onCard: { $type: "color", $value: "#ffffff" },
        },
      }).contrast.wcagFailures,
      0,
      "onCard/onSurface must pair with card/surface rather than cross-pairing"
    );
    assert.equal(
      analyzeDtcgModesAndContrast({
        color: { UISurface: { $type: "color", $value: "#ffffff" }, UIText: { $type: "color", $value: "#ffffff" } },
      }).contrast.wcagFailures,
      1,
      "Acronym PascalCase tokens (UISurface / UIText) must pair and catch #fff on #fff fail"
    );

    const r16DriftDir = join(scratch, "r16-drift");
    mkdirSync(r16DriftDir, { recursive: true });
    writeFileSync(
      join(r16DriftDir, "Chart.tsx"),
      [
        "export function Chart() {",
        "  return (",
        "    <div>",
        '      <svg ref={chartRef} className="w-full h-64" />',
        '      <div className="bg-[#ef4444] p-[13px]" style={{ color: "#ff00aa", padding: "13px", margin: "17px !important" }}>Drift!</div>',
        '      <svg viewBox="0 0 24 24"><path d="M0 0" /></svg>',
        "    </div>",
        "  );",
        "}",
      ].join("\n") + "\n"
    );
    writeFileSync(join(r16DriftDir, "Imp.svelte"), '<div style:padding|important="13px" style="padding: {gap === \'13px\' ? \'16px\' : \'8px\'}">Hi</div>\n');
    writeFileSync(
      join(r16DriftDir, "Supports.css"),
      [
        "@supports (--brand-bg: rgb(255, 0, 0)) { .card { color: var(--brand); } }",
        "@container style(--theme-bg: oklch(0.5 0.2 250)) { .card { color: var(--brand); } }",
        "@supports (color: oklch(0.5 0.2 250)) { .card { color: var(--brand); } }",
        "@supports (--brand-primary: #ff00aa !important) { .card { color: var(--brand); } }",
        '@property --brand-glow { syntax: "<color>"; inherits: false; initial-value: #1d4ed8; }',
      ].join("\n") + "\n"
    );
    writeFileSync(
      join(r16DriftDir, "JsxFalsePos.tsx"),
      [
        'export const C = ({ gap }: { gap: string }) => <div style={{ padding: `${gap === "13px" ? "16px" : "8px"}` }} />;',
        'export const R = ({ active }: { active: boolean }) => <div style={{ "--ring": active ? "rgba(29, 78, 216, 0.5)" : "rgba(0, 0, 0, 0.1)" }} />;',
        "const G = createGlobalStyle`\n  #feed { display: grid; }\n  #cafe { margin: 0; }\n`;",
      ].join("\n") + "\n"
    );
    const r16DriftScan = scanTarget(r16DriftDir);
    assert.equal(r16DriftScan.drift.hardcodedColorHits, 1, "Only Chart.tsx #ff00aa should be flagged; @supports/@property/custom-prop ternary/createGlobalStyle #id must be exempt");
    assert.equal(r16DriftScan.drift.offGridSpacingHits, 3, "Chart.tsx (13px, 17px) + Imp.svelte style:padding|important (13px), excluding gap === '13px'");
    assert.equal(r16DriftScan.drift.svgPaletteHits, 0);
    assert.equal(r16DriftScan.drift.tailwind.arbitraryColors, 1);
    assert.equal(r16DriftScan.drift.tailwind.arbitrarySpacing, 1);
  });

  section("r17", () => {
    // Round 17 regressions (T1-T7 & R17-A4-01 OKLCH/component scoping):
    const r17SplitDir = join(scratch, "r17-split");
    mkdirSync(r17SplitDir, { recursive: true });
    writeFileSync(
      join(r17SplitDir, "base.tokens.json"),
      JSON.stringify({ surface: { card: { $type: "color", $value: "{surface.default}" } } })
    );
    writeFileSync(
      join(r17SplitDir, "light.tokens.json"),
      JSON.stringify({
        surface: { default: { $type: "color", $value: "#ffffff" } },
        text: { primary: { $type: "color", $value: "#111111" } },
      })
    );
    writeFileSync(
      join(r17SplitDir, "dark.tokens.json"),
      JSON.stringify({
        surface: { default: { $type: "color", $value: "#111111" } },
        text: { primary: { $type: "color", $value: "#ffffff" } },
      })
    );
    const r17SplitScan = scanTarget(r17SplitDir);
    assert.deepEqual(r17SplitScan.dtcg.blockingIssues, [], "T1: split light/dark refs from base must not be unresolved");

    assert.equal(
      analyzeDtcgModesAndContrast({
        surface: {
          default: { $type: "color", $value: "#ffffff", $extensions: { mode: { light: "#ffffff", dark: "#111111" } } },
          dark: { $type: "color", $value: "#111111", $extensions: { mode: { light: "#111111", dark: "#050505" } } },
        },
        text: {
          primary: { $type: "color", $value: "#111111", $extensions: { mode: { light: "#111111", dark: "#ffffff" } } },
        },
      }).contrast.wcagFailures,
      0,
      "T2: static surface.dark must be skipped under $extensions.mode light"
    );

    assert.equal(
      analyzeDtcgModesAndContrast({
        bg: { default: { $type: "color", $value: "#ffffff" }, primary: { $type: "color", $value: "#2563eb" } },
        surface: { default: { $type: "color", $value: "#ffffff" }, brand: { $type: "color", $value: "#2563eb" } },
        text: {
          default: { $type: "color", $value: "#111111" },
          onPrimary: { $type: "color", $value: "#ffffff" },
          onSurface: { $type: "color", $value: "#111111" },
          onSurfaceBrand: { $type: "color", $value: "#ffffff" },
        },
      }).contrast.wcagFailures,
      0,
      "T3: generic text.default / onSurface must skip surfaces covered by dedicated onPrimary / onSurfaceBrand"
    );

    assert.equal(
      analyzeDtcgModesAndContrast({
        color: {
          semantic: {
            surfacePage: { $type: "color", $value: "#ffffff" },
            textDefault: { $type: "color", $value: "oklch(0.18 0.02 255)" },
            actionPrimary: { $type: "color", $value: "oklch(0.55 0.19 255)" },
          },
          component: {
            button: {
              bg: { $type: "color", $value: "{color.semantic.actionPrimary}" },
              ink: { $type: "color", $value: "#ffffff" },
            },
          },
        },
      }).contrast.wcagFailures,
      0,
      "R17-A4-01: OKLCH colors & component-scoped tokens must pass contrast without cross-pairing"
    );

    const r17DriftDir = join(scratch, "r17-drift");
    mkdirSync(r17DriftDir, { recursive: true });
    writeFileSync(
      join(r17DriftDir, "Spaces.css"),
      ".a { color: lch(52% 40 20); background: hwb(194 0% 0%); border-color: color(display-p3 1 0.5 0); }\n"
    );
    writeFileSync(
      join(r17DriftDir, "Mixin.tsx"),
      'const Box = styled.div`${borderMixin("#ff00aa")}\n&:hover { color: var(--fg); }`;\n'
    );
    writeFileSync(
      join(r17DriftDir, "FalsePosSpacing.tsx"),
      'export const C = () => <div title="margin: 13px" data-style={{ padding: "13px" }}><p>padding: 17px;</p></div>;\n'
    );
    writeFileSync(
      join(r17DriftDir, "MultiLineSpacing.tsx"),
      'export const D = ({ compact }: any) => <div style={{ padding: compact ?\n  "13px" :\n  "17px", margin: compact &&\n  "13px" }} />;\n'
    );
    writeFileSync(
      join(r17DriftDir, "StyledSpacing.tsx"),
      'const S = styled.div`padding: ${gap === "13px" ? "16px" : "8px"};`;\n'
    );
    writeFileSync(
      join(r17DriftDir, "SvelteSpacing.svelte"),
      `<div style:padding="{gap === '13px' ? '16px' : '8px'}" />\n`
    );
    const r17DriftScan = scanTarget(r17DriftDir);
    assert.equal(r17DriftScan.drift.hardcodedColorHits, 4, "T4 + T5: lch/hwb/color(display-p3) + styled interpolation #ff00aa must all count");
    assert.equal(r17DriftScan.drift.offGridSpacingHits, 3, "T6 + T7: multiline trailing-op style={{...}} catches 3 off-grid hits while ignoring non-style attrs/text & comparison operands");
  });

  section("r18", () => {
    // Round 18 regressions (R18-A2-01, R18-A2-08, R18-A2-10, R18-A2-11, R18-A2-12, R18-A2-13):
    const r18TokDir = join(scratch, "r18-tok-dir");
    mkdirSync(r18TokDir, { recursive: true });
    writeFileSync(
      join(r18TokDir, "ReDoSAndFps.tsx"),
      [
        `export const A = () => <p>Choose color(${"a".repeat(60)}</p>;`,
        `export const B = ({ theme, x }: any) => <div style={{ padding: /"/.test(x) ? "13px" : "16px", margin: "17px" }}>{theme.color("primary")} Choose color(s)</div>;`,
        `const S1 = styled.div<Props>({ padding: "13px" });`,
        `const S2 = styled.div.attrs(() => ({}))({ padding: "13px" });`,
        `const S3 = styled.div\`\n  \${({ x }: any) => /"/.test(x) ? "color: var(--a);" : ""}\n  #feed { display: grid; }\n\`;`,
      ].join("\n")
    );
    writeFileSync(
      join(r18TokDir, "NestedAndContent.css"),
      '.tip::after { content: "#ff00aa rgb(255, 0, 0) !important"; }\n.x { color: oklch(calc(min(0.6, 0.5)) 0.2 250); }\n'
    );
    writeFileSync(
      join(r18TokDir, "RegSvelte.svelte"),
      `<div style="color: {/'/.test(x) ? 'red' : 'blue'}; padding: 13px;" />\n`
    );
    const t0Ms = Date.now();
    const r18Scan = scanTarget(r18TokDir);
    assert.ok(Date.now() - t0Ms < budgetMs(2000), "Linear balanced-paren color scanner must not suffer ReDoS");
    assert.equal(r18Scan.drift.hardcodedColorHits, 1, "Only nested oklch(calc(min(...))) should trigger hardcoded color; prose/JS color() and CSS content strings must not");
    assert.equal(r18Scan.drift.importantOverrides, 0, "CSS content !important must not trigger importantOverrides");
    assert.equal(r18Scan.drift.offGridSpacingHits, 5, "Regex quote skips + generics + .attrs() + Svelte style regex must catch all 5 off-grid hits");

    assert.equal(
      validateDtcgTokens({
        light: { bg: { $type: "color", $value: "{onlydark.bg}" } },
        dark: { onlydark: { bg: { $type: "color", $value: "#000000" } } },
      }).blockingIssues.length,
      1,
      "light.* ref to dark-only key must be flagged as unresolved_reference"
    );
    assert.equal(
      analyzeDtcgModesAndContrast({
        color: {
          component: {
            button: {
              primary: { bg: { $type: "color", $value: "#1d4ed8" }, text: { $type: "color", $value: "#ffffff" } },
              secondary: { bg: { $type: "color", $value: "#ffffff" }, text: { $type: "color", $value: "#111827" } },
            },
          },
        },
      }).contrast.wcagFailures,
      0,
      "Component variants button.primary vs button.secondary must not cross-pair"
    );
    assert.equal(
      analyzeDtcgModesAndContrast({
        color: {
          semantic: { surfacePage: { $type: "color", $value: "#ffffff" }, textDefault: { $type: "color", $value: "#111827" } },
          component: { card: { bg: { $type: "color", $value: "#0f172a" }, title: { $type: "color", $value: "#f8fafc" } } },
        },
      }).contrast.wcagFailures,
      0,
      "Component foreground card.title pairs with dark card.bg and excludes semantic textDefault"
    );
  });

  section("r19", () => {
    // Round 19 regressions (R19-A2-02,11,12,15):
    assert.equal(
      analyzeDtcgModesAndContrast({
        color: {
          semantic: { surface: { page: { $type: "color", $value: "#ffffff" } }, text: { default: { $type: "color", $value: "#111827" } } },
          component: { button: { bg: { default: { $type: "color", $value: "#1d4ed8" } }, text: { default: { $type: "color", $value: "#ffffff" } } } },
        },
      }).contrast.wcagFailures,
      0,
      "R19 #2: multi-level component.button.bg.default / text.default must isolate by component slug"
    );
    assert.equal(
      validateDtcgTokens({
        color: {
          light: { bg: { $type: "color", $value: "{color.onlydark.bg}" } },
          dark: { onlydark: { bg: { $type: "color", $value: "#000000" } } },
        },
      }).blockingIssues.length,
      1,
      "R19 #15: mid-path light ref to dark-only token must fail validation"
    );
    const r19TokDir = join(scratch, "r19-tokens-reg");
    mkdirSync(r19TokDir, { recursive: true });
    writeFileSync(
      join(r19TokDir, "RegexAndContent.tsx"),
      [
        'export const A = () => <div style={{ padding: /"/.test(x) && gap === "13px" ? "16px" : "8px" }} />;',
        'export const B = () => <div style={{ margin: /"/.test(x) ? "a == b" : "13px" }} />;',
        'export const C = () => <div style={{ "--x": /"/.test(x) ? "a" : "b", color: "#ff00aa", padding: "13px" }} />;',
        'export const D = () => <circle cx="12" cy="12" onClick={() => /"/.test(x)} fill="#F4BA17" />;',
        'const E = styled.div`&::after { content: "#ff00aa rgb(255, 0, 0)"; }`;',
        'const F = styled.div({ "&::after": { content: "\'padding: 13px\'" } });',
      ].join("\n")
    );
    writeFileSync(
      join(r19TokDir, "HtmlRx.svelte"),
      '<div style="padding: {/\'/.test(x) && gap === \'13px\' ? \'16px\' : \'8px\'}" />\n'
    );
    const r19Scan = scanTarget(r19TokDir);
    assert.equal(r19Scan.drift.hardcodedColorHits, 1, "R19 #11/#12: only real color: #ff00aa (not SVG /\"/ or styled content string) must count");
    assert.equal(r19Scan.drift.offGridSpacingHits, 2, "R19 #11/#12: only B (13px) and C (13px) must count (no /\"/ FP or content string FP)");
  });

  section("r20", () => {
    // Round 20 regressions (R20-A2-H6, R20-A2-H7, R20-A2-M11, R20-A2-M12, R20-A2-L14):
    const r20TokDir = join(scratch, "r20-tok");
    mkdirSync(r20TokDir, { recursive: true });
    writeFileSync(
      join(r20TokDir, "Cmp.tsx"),
      [
        'const E = styled.div`&::after { content: "${x ? "#ff00aa" : "var(--a)"}"; }`;',
        'const G = styled.div`&::after { content: "x ${y ? \'a"b\' : \'c\'}"; color: #112233; }`;',
        'const B = styled.div`--custom: #ff00aa !important; color: var(--custom);`;',
        'export const Str = () => <div title=\'Use "--x": val\' style={{ color: "#778899", padding: "13px" }} />;',
      ].join("\n")
    );
    const r20Scan = scanTarget(r20TokDir);
    assert.equal(r20Scan.drift.hardcodedColorHits, 2, "R20: #112233 and #778899 must count; interpolated content & styled --custom must not");
    assert.equal(r20Scan.drift.offGridSpacingHits, 1, "R20: 13px after title=\"--x\" must count");
    assert.equal(r20Scan.drift.importantOverrides, 0, "R20: styled --custom: !important must not count");
    assert.equal(r20Scan.drift.semanticOrphanCount, 0, "R20: quoted '--x': inside JSX title must not create orphan var");

    const r20TextFieldRes = analyzeDtcgModesAndContrast({
      color: {
        semantic: { surface: { dark: { $type: "color", $value: "#0f172a" } } },
        component: {
          textField: {
            bg: { $type: "color", $value: "#ffffff" },
            text: { $type: "color", $value: "#111827" },
          },
        },
      },
    });
    assert.equal(r20TextFieldRes.contrast.wcagFailures, 0, "R20 M11: component slug textField.bg must not be treated as foreground");

    const r20MultiDotContrast = analyzeDtcgModesAndContrast({
      tokens: {
        semantic: {
          light: { surface: { $type: "color", $value: "#ffffff" }, ink: { $type: "color", $value: "#111827" } },
          dark: { surface: { $type: "color", $value: "#0f172a" }, ink: { $type: "color", $value: "#f8fafc" } },
        },
      },
      card: {
        surface: { $type: "color", $value: "{tokens.semantic.surface}" },
        text: { $type: "color", $value: "{tokens.semantic.ink}" },
      },
    });
    assert.equal(r20MultiDotContrast.contrast.pairsEvaluated >= 2, true, "R20 M12: multi-dot mode resolution must resolve light/dark card pair");
    assert.equal(r20MultiDotContrast.contrast.wcagFailures, 0);

    const r20LeafShade = validateDtcgTokens({
      light: { color: { primary: { light: { $type: "color", $value: "#93c5fd" } } } },
      dark: { color: { primary: { light: { $type: "color", $value: "#60a5fa" } } } },
      card: { bg: { $type: "color", $value: "{color.primary.light}" } },
    });
    assert.equal(r20LeafShade.blockingIssues.length, 0, "R20 M12: split leaf shade .light must resolve light/dark.color.primary.light");
  });

  section("r21", () => {
    // Round 21 regressions (R21-A2-M2, R21-A2-M4, R21-A2-M5, R21-A2-L2..L4):
    const r21OrphanDir = join(scratch, "r21-orphan");
    mkdirSync(r21OrphanDir, { recursive: true });
    writeFileSync(
      join(r21OrphanDir, "R21Orphan.tsx"),
      [
        'const fn = () => `"--fake-var": "#ff00aa !important"`;',
        'const q = gql<User>`\n  "--gql-var": "#112233"\n`;',
        'export const P = () => <p>CSS var syntax "--fake-orphan": #ff00aa;</p>;',
      ].join("\n")
    );
    const r21OrphanScan = scanTarget(r21OrphanDir);
    assert.equal(r21OrphanScan.drift.semanticOrphanCount, 0, "R21 M2/L4: arrow fn, gql<User>, and JSX prose must not register orphan vars");

    const r21Dir = join(scratch, "r21-tok");
    mkdirSync(r21Dir, { recursive: true });
    writeFileSync(
      join(r21Dir, "R21Space.tsx"),
      [
        'const S1 = styled.div`padding: ${"13px"};`;',
        'const S2 = styled.div`margin: ${v || "17px"};`;',
      ].join("\n")
    );
    writeFileSync(
      join(r21Dir, "R21.svelte"),
      `<div style="--x: {active ? '#ff00aa !important' : '#112233'}; color: var(--x);" />\n`
    );
    const r21Scan = scanTarget(r21Dir);
    assert.equal(r21Scan.drift.offGridSpacingHits, 2, "R21 M4: short styled expressions must preserve offGridSpacingHits");
    assert.equal(r21Scan.drift.hardcodedColorHits, 0, "R21 M5: Svelte style --x: {...} must stay blanked");
    assert.equal(r21Scan.drift.importantOverrides, 0, "R21 M5: Svelte style --x: {...} must not leak !important");

    const r21DarkCycle = validateDtcgTokens({
      a: { $type: "color", $value: "#ffffff" },
      b: { $type: "color", $value: "#ffffff" },
      dark: { a: { $type: "color", $value: "{b}" }, b: { $type: "color", $value: "{a}" } },
    });
    assert.equal(r21DarkCycle.blockingIssues.some((i) => i.type === "circular_reference"), true, "R21 L2: dark cycle must not be masked by unscoped base");

    const r21IconBtn = analyzeDtcgModesAndContrast({
      color: {
        component: {
          iconButton: {
            bg: { $type: "color", $value: "#ffffff" },
            text: { $type: "color", $value: "#ffffff" },
          },
        },
      },
    });
    assert.equal(r21IconBtn.contrast.wcagFailures >= 1, true, "R21 L3: iconButton component slug must not trigger nonFillRe skip");
  });

  section("r22", () => {
    // Round 22 regressions (R22-A2-M2, R22-A2-M6, R22-A2-L2):
    const r22SvelteDir = join(scratch, "r22-svelte");
    mkdirSync(r22SvelteDir, { recursive: true });
    writeFileSync(
      join(r22SvelteDir, "R22.svelte"),
      '<div style:--x={fn({ a: 1 }) || "#ff00aa"} style="color: var(--x);" />\n<div style:padding={fn({ a: 1 }) ? "13px" : "8px"} />\n'
    );
    const r22SvScan = scanTarget(r22SvelteDir);
    assert.equal(r22SvScan.drift.semanticOrphanCount, 0, "R22 M6: style:--x={...} with style=\"color: var(--x)\" must match");
    assert.equal(r22SvScan.drift.hardcodedColorHits, 0, "R22 M6: Svelte style:--x={fn({ a: 1 }) || \"#ff00aa\"} must mask nested-brace value");
    assert.equal(r22SvScan.drift.offGridSpacingHits, 1, "R22 M6: Svelte style:padding={fn({ a: 1 }) ? \"13px\" : \"8px\"} must measure nested-brace value");

    const r22ProseDir = join(scratch, "r22-prose");
    mkdirSync(r22ProseDir, { recursive: true });
    writeFileSync(
      join(r22ProseDir, "R22Prose.tsx"),
      'export const P = () => <p>Example, "--fake-a": <span style={{ color: "#ff00aa" }} /></p>;\nexport const Q = () => <p>Syntax; "--fake-b": <span style={{ color: "#112233 !important" }} /></p>;\n'
    );
    const r22ProseScan = scanTarget(r22ProseDir);
    assert.equal(r22ProseScan.drift.semanticOrphanCount, 0, "R22 M2: JSX prose comma/semicolon must not create orphan vars");
    assert.equal(r22ProseScan.drift.importantOverrides, 1, "R22 M2: JSX prose semicolon before '--fake-b' must not swallow real !important");
    assert.equal(r22ProseScan.drift.hardcodedColorHits, 2, "R22 M2: JSX prose comma before '--fake-a' must not suppress #ff00aa or #112233");

    const r22CapCycle = validateDtcgTokens({
      a: { $type: "color", $value: "#ffffff" },
      b: { $type: "color", $value: "#ffffff" },
      Dark: { a: { $value: "{b}" }, b: { $value: "{a}" } },
    });
    assert.equal(
      r22CapCycle.blockingIssues.some((i) => i.type === "circular_reference"),
      true,
      "R22 L2: capitalized Dark mode cycle must not be masked by lowercased prefix lookup"
    );
  });

  const tokSelfPath = fileURLToPath(TOKENS_MODULE_URL);
  section("r22-cli", () => {
    assert.equal(spawnSync(process.execPath, [tokSelfPath, "--unknown-flag"], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [tokSelfPath, scratch, "--format", "bogus", "--json"], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [tokSelfPath, scratch, "--out", "   "], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [tokSelfPath, scratch, "--sarif", "   "], { encoding: "utf8" }).status, 2);
  });

  section("r23", () => {
    // Round 23 regressions (#19, #20, #24, #26, #27, #43)
    const r23ModeContrast = analyzeDtcgModesAndContrast({
      Light: { p1: { $type: "color", $value: "#ffffff" }, p2: { $type: "color", $value: "#111111" } },
      Dark: { p1: { $type: "color", $value: "#ffffff" }, p2: { $type: "color", $value: "#eeeeee" } },
      semantic: { bg: { $type: "color", $value: "{p1}" }, fg: { $type: "color", $value: "{p2}" } },
    });
    assert.equal(r23ModeContrast.contrast.pairsEvaluated >= 2, true);
    assert.equal(r23ModeContrast.contrast.wcagFailures >= 1, true);

    const r23NoiseDir = join(scratch, "r23-noise");
    mkdirSync(join(r23NoiseDir, "src"), { recursive: true });
    writeFileSync(join(r23NoiseDir, "src/auth-vars.tokens.json"), '{"CSRFToken":{"value":"{env.CSRF}"},"accessToken":{"duration":"10s"}}');
    writeFileSync(join(r23NoiseDir, "src/Comp.tsx"), 'export const A = () => <><p>Issue #123 and Order #404 use rgb(255, 0, 0)</p><div style={{ padding: (gap === "13px" ? "16px" : "8px") as string }} /></>;\nconst B = styled.div<{ gap?: string }>`padding: ${(p) => (p.gap === "13px" ? "16px" : "8px")};`;\n');
    writeFileSync(join(r23NoiseDir, "src/a.css"), '.a::before { content: "p-[12px] bg-[#ff00aa]"; }\n');
    const r23NoiseScan = scanTarget(r23NoiseDir);
    assert.equal(r23NoiseScan.dtcg, null);
    assert.equal(r23NoiseScan.drift.offGridSpacingHits, 0);
    assert.equal(r23NoiseScan.drift.tailwind.arbitraryColors, 0);
    assert.equal(r23NoiseScan.drift.tailwind.arbitrarySpacing, 0);
    assert.equal(r23NoiseScan.drift.hardcodedColorHits, 0);

    for (const badTokCli of [
      [r23NoiseDir, "extra"],
      [r23NoiseDir, "--scope", join(scratch, "missing-scope-dir")],
      [r23NoiseDir, "--out", r23NoiseDir],
    ]) {
      assert.equal(spawnSync(process.execPath, [tokSelfPath, ...badTokCli], { encoding: "utf8" }).status, 2);
    }
  });

  section("r24", () => {
    // Round 24 regressions (A2-H5 $extensions.modes & translucent fg compositing, A2-M3 doc/prose JS strings)
    const r24AlphaModes = analyzeDtcgModesAndContrast({
      surface: {
        default: {
          $type: "color",
          $value: "#ffffff",
          $extensions: { modes: { light: "#ffffff", dark: "#0b0f19" } },
        },
      },
      text: {
        muted: {
          $type: "color",
          $value: "rgba(17, 24, 39, 0.35)",
          $extensions: { modes: { light: "rgba(17, 24, 39, 0.35)", dark: "rgba(248, 250, 252, 0.35)" } },
        },
      },
    });
    assert.equal(r24AlphaModes.parity.lightCount, 2, "R24 A2-H5: $extensions.modes plural must register light modes");
    assert.equal(r24AlphaModes.parity.darkCount, 2, "R24 A2-H5: $extensions.modes plural must register dark modes");
    assert.equal(r24AlphaModes.contrast.wcagFailures, 2, "R24 A2-H5: low-alpha fg composited over opaque bg must fail WCAG AA in both modes");

    const r24DocDir = join(scratch, "r24-doc");
    mkdirSync(join(r24DocDir, "src"), { recursive: true });
    writeFileSync(
      join(r24DocDir, "src/Docs.tsx"),
      [
        'export const Docs = () => (<><button title={"Example: p-[12px] bg-[#ff00aa]"}>Tip</button><code>{"<div className=\\"p-[12px] bg-[#ff00aa]\\">"}</code><p>p-[12px] bg-[#ff00aa]</p></>);',
        'const guide = \'Avoid style="color: #ff00aa" and bg-[#ff00aa]\';',
        'export const Real = () => <span style={{ color: true ? "x" : "#ff00aa" }} />;',
      ].join("\n") + "\n"
    );
    const r24DocScan = scanTarget(r24DocDir);
    assert.equal(r24DocScan.drift.tailwind.arbitraryColors, 0, "R24 A2-M3: doc/prose bg-[#ff00aa] must not count");
    assert.equal(r24DocScan.drift.tailwind.arbitrarySpacing, 0, "R24 A2-M3: doc/prose p-[12px] must not count");
    assert.equal(r24DocScan.drift.hardcodedColorHits, 1, "R24 A2-M3: only standalone real #ff00aa must count");
  });

  section("r25", () => {
    // Round 25 regressions (A2-H5 <style> in string, A2-M3 static doc attrs + prose style=, A4-H1 live leaf symlink, A4-L1 isDirectCliEntry)
    const r25TokDir = join(scratch, "r25-tok");
    mkdirSync(join(r25TokDir, "src"), { recursive: true });
    writeFileSync(
      join(r25TokDir, "src/App.tsx"),
      [
        'const ex = "<style>.a { color: #ff00aa !important; }</style>";',
        'export const P = () => <><img alt="#112233" aria-label="#445566" /><p>style="color: #778899 !important"</p></>;',
      ].join("\n") + "\n"
    );
    const r25TokScan = scanTarget(r25TokDir);
    assert.equal(r25TokScan.drift.hardcodedColorHits, 0, "R25 A2-M3/H5: fake <style> and static doc attrs must produce 0 hardcoded color hits");
    assert.equal(r25TokScan.drift.importantOverrides, 0, "R25 A2-M3: prose style= must produce 0 !important overrides");
    const r25LiveSecret = join(scratch, "tok-secret.json");
    const r25LiveSymOut = join(scratch, "tok-live-sym.json");
    writeFileSync(r25LiveSecret, "{}");
    if (trySymlink(r25LiveSecret, r25LiveSymOut, "file")) {
      assert.equal(spawnSync(process.execPath, [tokSelfPath, r25TokDir, "--out", r25LiveSymOut], { encoding: "utf8" }).status, 2);
      assert.equal(spawnSync(process.execPath, [tokSelfPath, r25TokDir, "--sarif", r25LiveSymOut], { encoding: "utf8" }).status, 2);
    }
    const r25CliSym = join(scratch, "tok-cli-sym.mjs");
    if (trySymlink(tokSelfPath, r25CliSym, "file")) {
      assert.equal(spawnSync(process.execPath, [r25CliSym, "--help"], { encoding: "utf8" }).status, 0);
    }
  });

  section("r26", () => {
    // Round 26 regressions (A2-H3 com.figma.mode/{$value}, A2-M10 content-[...], A2-M11 Vue :style '--x', A2-M12 fake <style>/prose spacing, A2-M13 paddingInlineStart)
    const r26Modes = analyzeDtcgModesAndContrast({
      color: {
        bg: { $type: "color", $value: "#ffffff", $extensions: { "com.figma.mode": { light: { $value: "#ffffff" }, dark: { $value: "#111111" } } } },
        text: { $type: "color", $value: "#111111", $extensions: { "com.figma.mode": { light: { $value: "#dddddd" }, dark: { $value: "#f8fafc" } } } },
      },
    });
    assert.equal(r26Modes.parity.hasModes, true);
    assert.equal(r26Modes.contrast.pairsEvaluated, 2);
    assert.equal(r26Modes.contrast.wcagFailures, 1);

    const r26CodeDir = join(scratch, "r26-code");
    mkdirSync(join(r26CodeDir, "src"), { recursive: true });
    writeFileSync(
      join(r26CodeDir, "src/App.tsx"),
      [
        'const ex1 = `<style>:root { --fake-var: 1px; }</style>`;',
        'export const Guide = () => <p>Avoid style="margin: 17px"</p>;',
        'export const Tw = () => <button className="before:content-[\'bg-[#ff00aa]\'] after:content-[\'p-[13px]\']" />;',
        'export const Real = () => <div style={{ paddingInlineStart: "13px" }} />;',
      ].join("\n") + "\n"
    );
    writeFileSync(
      join(r26CodeDir, "src/Card.vue"),
      '<template><div :style="{ \'--x\': \'#ff00aa !important\' }" /></template>\n<style scoped>.card { color: var(--x); }</style>\n'
    );
    const r26CodeScan = scanTarget(r26CodeDir);
    assert.equal(r26CodeScan.drift.definedCssVariables, 1, "R26 A2-M12: fake <style> in string must not define --fake-var");
    assert.equal(r26CodeScan.drift.semanticOrphanCount, 0, "R26 A2-M12: fake <style> in string must not emit semantic orphan var");
    assert.equal(r26CodeScan.drift.offGridSpacingHits, 1, "R26 A2-M12/M13: only real paddingInlineStart 13px counts, not prose margin: 17px");
    assert.equal(r26CodeScan.drift.tailwind.arbitraryColors, 0, "R26 A2-M10: content-['bg-[#ff00aa]'] must not count");
    assert.equal(r26CodeScan.drift.tailwind.arbitrarySpacing, 0, "R26 A2-M10: content-['p-[13px]'] must not count");
    assert.equal(r26CodeScan.drift.hardcodedColorHits, 0, "R26 A2-M11: Vue :style '--x' must not count");
    assert.equal(r26CodeScan.drift.importantOverrides, 0, "R26 A2-M11: Vue :style '--x' !important must not count");
  });

  section("r27+r28", () => {
    // Round 27 regressions (A2-H3 CSS-in-JS comments & waivers, A2-H7 non-class Tailwind attrs/comparisons, A2-H8 canonical --scope path)
    const r27Dir = join(scratch, "r27-tokens");
    mkdirSync(join(r27Dir, "src/sub"), { recursive: true });
    writeFileSync(
      join(r27Dir, "src/sub/Box.tsx"),
      [
        "const Box = styled.div`",
        "  /* color: #ff00aa !important; padding: 13px; */",
        "  color: var(--fg);",
        "`;",
        "const Waived = styled.div`",
        "  /* dsaf-ignore dsaf/important-override -- needed to override third-party specificity */",
        "  color: var(--fg) !important;",
        "`;",
        'export const Safe = () => <a href="https://example.com/?q=bg-[#ff00aa]" data-testid="bg-[#ff00aa] p-[13px] bg-red-500">x</a>;',
        'const isDark = theme === "bg-[#111111]";',
      ].join("\n") + "\n"
    );
    const r27Scan = scanTarget(r27Dir);
    assert.equal(r27Scan.drift.hardcodedColorHits, 0, "R27 A2-H3: commented CSS-in-JS hex must not count");
    assert.equal(r27Scan.drift.importantOverrides, 1, "R27 A2-H3: only the un-commented waived CSS-in-JS !important counts in raw drift, not the commented one");
    assert.equal(r27Scan.drift.offGridSpacingHits, 0, "R27 A2-H3: commented CSS-in-JS 13px must not count");
    assert.equal(r27Scan.drift.tailwind.arbitraryColors, 0, "R27 A2-H7: non-class attrs & comparisons must not count");
    assert.equal(r27Scan.drift.tailwind.arbitrarySpacing, 0);
    assert.equal(r27Scan.drift.tailwind.primitiveColors, 0);
    assert.equal(r27Scan.ciFindings.counts.reflex, 0, "R27 A2-H3: CSS-in-JS dsaf-ignore waiver must waive !important cleanly");
    assert.equal(r27Scan.ciFindings.counts.waived, 1);
    const r27ScopeRun = spawnSync(
      process.execPath,
      [fileURLToPath(TOKENS_MODULE_URL), r27Dir, "--scope", join(realpathSync(r27Dir), "src/sub"), "--format", "sarif"],
      { encoding: "utf8" }
    );
    assert.equal(r27ScopeRun.status, 0, `R27 A2-H8: canonical --scope path must succeed: ${r27ScopeRun.stderr}`);

    // Round 28 regressions (A2-M1 whitespace --scope trim, A2-M2 --sarif rootDir symlink confinement)
    const r28TokRun = spawnSync(
      process.execPath,
      [fileURLToPath(TOKENS_MODULE_URL), r27Dir, "--scope", " src/sub ", "--json"],
      { encoding: "utf8" }
    );
    assert.equal(r28TokRun.status, 0, `R28 A2-M1: trimmed --scope must succeed: ${r28TokRun.stderr}`);
    const r28TokOutDir = join(scratch, "r28-tok-outside");
    mkdirSync(r28TokOutDir, { recursive: true });
    mkdirSync(join(r27Dir, "out"), { recursive: true });
    if (trySymlink(resolve(r28TokOutDir), join(r27Dir, "out/sym"), "dir")) {
      assert.equal(
        spawnSync(process.execPath, [fileURLToPath(TOKENS_MODULE_URL), r27Dir, "--sarif", join(r27Dir, "out/sym/evil.sarif"), "--json"], { encoding: "utf8" }).status,
        2,
        "R28 A2-M2: audit-tokens --sarif must reject symlink dir escape out of target root"
      );
      assert.equal(existsSync(join(r28TokOutDir, "evil.sarif")), false);
    }
  });

  section("r29", () => {
    // Round 29 (A2-M7 & A2-H2): Reflex ! important / !IMPORTANT variants and Svelte chained modifiers
    const r29TokDir = join(scratch, "r29-tok-dir");
    mkdirSync(r29TokDir, { recursive: true });
    writeFileSync(join(r29TokDir, "imp.css"), ".a { color: var(--fg) ! important; background: var(--bg) !IMPORTANT; }\n");
    writeFileSync(join(r29TokDir, "Btn.svelte"), '<button on:click|preventDefault|stopPropagation={go} class="p-[13px] text-[#abcdef]" style="padding: 13px; color: #112233">Go</button>\n');
    const r29TokScan = scanTarget(r29TokDir);
    assert.equal(r29TokScan.drift.importantOverrides, 2, "R29 A2-M7: audit-tokens must detect ! important and !IMPORTANT overrides");
    assert.equal(r29TokScan.drift.tailwind.arbitraryColors, 1, "R29 A2-H2: Svelte chained modifiers must still scan Tailwind class");
    assert.equal(r29TokScan.drift.tailwind.arbitrarySpacing, 1);
    assert.equal(r29TokScan.drift.offGridSpacingHits, 1, "R29 A2-H2: Svelte chained modifiers must still scan inline style spacing");
    assert.equal(r29TokScan.drift.hardcodedColorHits, 1);
  });

  section("r30", () => {
    // Round 30 (A2-H1 & A2-M2): <svg> string literals and function-body JSX // prose must not hide hardcoded color hits
    const r30TokDir = join(scratch, "r30-tok-dir");
    mkdirSync(r30TokDir, { recursive: true });
    writeFileSync(
      join(r30TokDir, "SvgStr.tsx"),
      'const open = "<svg>";\nexport const C = () => <div style={{ color: "#ff00aa" }} />;\nconst close = "</svg>";\n'
    );
    writeFileSync(
      join(r30TokDir, "FnJsx.tsx"),
      'export function Panel() {\n  return (\n    <div>\n      // Route A\n      <span style={{ color: "#123456" }} />\n    </div>\n  );\n}\n'
    );
    const r30TokScan = scanTarget(r30TokDir);
    assert.equal(r30TokScan.drift.hardcodedColorHits, 2, "R30 A2-H1/M2: both #ff00aa and #123456 must count as hardcoded colors");
  });

  section("r31", () => {
    // Round 31 (A2-M10): SCSS #{} interpolation before px spacing must not truncate declaration scan
    const r31TokDir = join(scratch, "r31-tok-dir");
    mkdirSync(r31TokDir, { recursive: true });
    writeFileSync(
      join(r31TokDir, "interp.scss"),
      ".a { padding: #{$gap} 13px; margin: #{$top} #{$right} 15px; }\n"
    );
    const r31TokScan = scanTarget(r31TokDir);
    assert.equal(r31TokScan.drift.offGridSpacingHits, 2, "R31 A2-M10: SCSS #{...} before 13px/15px must not mask off-grid spacing");
    assert.equal(
      r31TokScan.ciFindings.active.filter((f) => f.ruleId === "dsaf/off-grid-spacing").length,
      2,
      "R31 A2-M10: ciFindings must include both 13px and 15px after #{...}"
    );
  });

  section("r32", () => {
    // Round 32 (A2-M5): prose, JS doc strings, and fake style:--* inside JSX prose/strings must not count as token usage or definitions
    const r32TokDir = join(scratch, "r32-tok-prose");
    mkdirSync(r32TokDir, { recursive: true });
    writeFileSync(join(r32TokDir, "tokens.css"), ":root { --brand-primary: #112233; }\n");
    writeFileSync(
      join(r32TokDir, "Docs.tsx"),
      [
        'const doc = "Do not use var(--brand-primary) in raw code";',
        'const snippet = "style:--fake-token={x}";',
        'const fakeInline = "style=\\"--prose-inline: #ffffff\\"";',
        'export function Docs() { return <p>Example: var(--brand-primary) and bg-(--brand-primary) and style:--prose-var="red"</p>; }',
      ].join("\n") + "\n"
    );
    const r32TokScan = scanTarget(r32TokDir);
    assert.equal(r32TokScan.drift.usedCssVariables, 0, "R32 A2-M5: prose/doc var(--brand-primary) must not count as used");
    assert.equal(r32TokScan.drift.semanticOrphanCount, 1, "R32 A2-M5: unused --brand-primary must stay orphan, fake style:--* must not register");
    assert.equal(r32TokScan.drift.colorTokenRefs, 0, "R32 A2-M5: prose/doc var() must not inflate colorTokenRefs");
    assert.equal(r32TokScan.drift.definedCssVariables, 1, "R32 A2-M5: only :root --brand-primary counts as defined CSS var");
  });

  section("r33", () => {
    // Round 33 (A2-M4 & A2-M7): DTCG $root tokens, display-p3 .hex fallback, and extended Tailwind arbitrary color/sizing/property utilities
    const r33Dtcg = {
      surface: {
        $root: { $type: "color", $value: "#ffffff" },
        subtle: { $type: "color", $value: "{surface.$root}" },
      },
      text: {
        primary: {
          $type: "color",
          $value: { colorSpace: "display-p3", components: [0.07, 0.09, 0.14], hex: "#111827" },
        },
        muted: { $type: "color", $value: "#b3b3b3" },
        refPtr: { $type: "color", $ref: "#/surface/$root/$value" },
      },
    };
    const r33Flat = flattenTokens(r33Dtcg);
    assert.ok(r33Flat.some((t) => t.path === "surface" && t.value === "#ffffff"), "R33 A2-M4: $root token must flatten at group path 'surface'");
    const r33Val = validateDtcgTokens(r33Dtcg);
    assert.deepEqual(r33Val.blockingIssues, [], `R33 A2-M4: {surface.$root} and #/surface/$root/$value must resolve, got ${JSON.stringify(r33Val.blockingIssues)}`);
    const r33Modes = analyzeDtcgModesAndContrast(r33Dtcg);
    assert.ok(r33Modes.contrast.pairsEvaluated >= 2, "R33 A2-M4: display-p3 .hex text.primary and $root surface must produce contrast pairs");
    assert.ok(r33Modes.contrast.failingPairs.some((p) => p.fg === "text.muted"), "R33 A2-M4: #b3b3b3 must fail contrast against #ffffff");
    assert.ok(!r33Modes.contrast.failingPairs.some((p) => p.fg === "text.primary"), "R33 A2-M4: display-p3 .hex #111827 must pass contrast");

    const r33TwDir = join(scratch, "r33-tw-arb");
    mkdirSync(r33TwDir, { recursive: true });
    writeFileSync(
      join(r33TwDir, "Card.tsx"),
      '<div className="bg-[oklch(0.6_0.2_250)] text-[rgb(255,0,0)] [color:#112233] w-[317px] min-h-[53px] inset-x-[13px] [padding-inline:15px] [width:200px]" />\n'
    );
    const r33TwScan = scanTarget(r33TwDir);
    assert.equal(r33TwScan.drift.tailwind.arbitraryColors, 3, "R33 A2-M7: must count bg-[oklch(...)], text-[rgb(...)], and [color:#...]");
    assert.equal(r33TwScan.drift.tailwind.arbitrarySpacing, 5, "R33 A2-M7: must count w-[317px], min-h-[53px], inset-x-[13px], [padding-inline:15px], [width:200px]");
    assert.equal(r33TwScan.drift.hardcodedColorHits, 0, "R33 A2-M7: Tailwind arbitrary colors must not double-count as hardcodedColorHits");
  });

  section("r34", () => {
    // Round 34 (A2-M7 DTCG 2025.10/CSS4 color spaces, A2-M8 $extends, A2-M9 @apply spacing no double-count, A2-L10 @theme modifier vars, A2-L11 composite aliasCount):
    const r34ColorModes = analyzeDtcgModesAndContrast({
      color: {
        bg: { default: { $type: "color", $value: "#ffffff" } },
        fg: {
          objP3: { $type: "color", $value: { colorSpace: "display-p3", components: [0.99, 0.99, 0.99] } },
          objSrgbLin: { $type: "color", $value: { colorSpace: "srgb-linear", components: [0.99, 0.99, 0.99] } },
          cssP3: { $type: "color", $value: "color(display-p3 0.99 0.99 0.99)" },
          cssHwb: { $type: "color", $value: "hwb(0 98% 2%)" },
          cssLab: { $type: "color", $value: "lab(97 0 0)" },
        },
      },
    });
    assert.ok(r34ColorModes.contrast.wcagFailures >= 5, `R34 A2-M7: DTCG P3/srgb-linear and CSS4 color()/hwb()/lab() low-contrast tokens must fail WCAG, got ${r34ColorModes.contrast.wcagFailures}`);

    const r34ExtendsVal = validateDtcgTokens({
      base: { $type: "color", bg: { $value: "#ffffff" }, fg: { $value: "#111111" } },
      dark: { $extends: "{base}", bg: { $value: "#09090b" } },
      shadow: {
        card: { $type: "shadow", $value: { color: "{base.fg}", offsetX: "0px", offsetY: "2px", blur: "4px", spread: "0px" } },
      },
    });
    assert.deepEqual(r34ExtendsVal.missingTypeIssues, [], "R34 A2-M8: $extends must inherit $type and sibling members");
    assert.equal(r34ExtendsVal.tokenCount, 5, "R34 A2-M8: base(2) + dark(2 inherited+overridden) + shadow.card(1)");
    assert.equal(r34ExtendsVal.typedCount, 5);
    assert.equal(r34ExtendsVal.aliasCount, 1, "R34 A2-L11: nested composite {base.fg} alias must increment aliasCount");

    const r34ApplyThemeDir = join(scratch, "r34-apply-theme");
    mkdirSync(r34ApplyThemeDir, { recursive: true });
    writeFileSync(
      join(r34ApplyThemeDir, "styles.css"),
      "@theme { --text-sm: 0.875rem; --text-sm--line-height: 1.25rem; }\n.card { @apply [padding:13px]; }\n"
    );
    writeFileSync(join(r34ApplyThemeDir, "View.tsx"), 'export const View = () => <p className="text-sm">Hi</p>;\n');
    const r34Scan = scanTarget(r34ApplyThemeDir);
    assert.equal(r34Scan.drift.offGridSpacingHits, 0, "R34 A2-M9: @apply [padding:13px] must not double-count as offGridSpacingHits");
    assert.equal(r34Scan.drift.tailwind.arbitrarySpacing, 1, "R34 A2-M9: @apply [padding:13px] must count once as tailwind.arbitrarySpacing");
    assert.equal(r34Scan.drift.semanticOrphanCount, 0, "R34 A2-L10: --text-sm--line-height must resolve via text-sm usage");
  });

  section("r36", () => {
    // Round 36 (R35-A2-H6 out-of-gamut srgb DTCG color objects scale by 255 + clamp):
    const r36GamutPass = analyzeDtcgModesAndContrast({
      color: {
        bg: { default: { $type: "color", $value: { colorSpace: "srgb", components: [1.093, -0.226, -0.15] } } },
        fg: { default: { $type: "color", $value: "#000000" } },
      },
    });
    assert.equal(r36GamutPass.contrast.wcagFailures, 0, "R36 A2-H6: #000000 on out-of-gamut srgb red [1.093,-0.226,-0.15] (~#ff0000, 5.25:1) must PASS");
    const r36GamutFail = analyzeDtcgModesAndContrast({
      color: {
        bg: { default: { $type: "color", $value: { colorSpace: "srgb", components: [1.093, -0.226, -0.15] } } },
        fg: { default: { $type: "color", $value: "#ffffff" } },
      },
    });
    assert.equal(r36GamutFail.contrast.wcagFailures, 1, "R36 A2-H6: #ffffff on out-of-gamut srgb red [1.093,-0.226,-0.15] (~#ff0000, 4.00:1) must FAIL");
  });

  section("r37", () => {
    // Round 37 (R36-A2-L2 / none alpha + R36-A2-M1 SFC <script> cast):
    assert.deepEqual(parseCssColorToRgba("rgb(0 0 0 / none)"), [0, 0, 0, 0], "R37 A2-L2: rgb(0 0 0 / none) must parse alpha 0");
    const r37OkNone = parseCssColorToRgba("oklch(0.6 0.2 30 / none)");
    assert.ok(Array.isArray(r37OkNone) && r37OkNone[3] === 0, "R37 A2-L2: oklch(... / none) must parse alpha 0");
    const r37NoneContrast = analyzeDtcgModesAndContrast({
      surface: { bg: { $type: "color", $value: "#ffffff" } },
      text: {
        noneChannel: { $type: "color", $value: "rgb(none 0 0 / 0.8)" },
        noneAlpha: { $type: "color", $value: "rgb(0 0 0 / none)" },
        disabled: { $type: "color", $value: "#9ca3af" },
        inactive: { $type: "color", $value: "#a3a3a3" },
        transparent: { $type: "color", $value: "#00000000" },
      },
    });
    assert.equal(r37NoneContrast.contrast.pairsEvaluated, 1, "R37 A2-L2 / R57 A2-H1: only non-exempt noneChannel token must be evaluated in contrast check");
    assert.equal(r37NoneContrast.contrast.wcagFailures, 0, "R57 A2-H1: zero-alpha and disabled/inactive/transparent tokens must not fail contrast");
    const r37AppVueDir = join(scratch, "r37-app-vue");
    mkdirSync(r37AppVueDir, { recursive: true });
    writeFileSync(
      join(r37AppVueDir, "App.vue"),
      [
        '<script setup lang="ts">',
        'const el = <HTMLElement>document.getElementById("x");',
        "const B = styled.button`color: #ff00aa;`;",
        "</script>",
        '<template><div style="color: #112233">ok</div></template>',
      ].join("\n")
    );
    const r37TokVue = scanTarget(r37AppVueDir);
    assert.equal(r37TokVue.drift.hardcodedColorHits, 2, "R37 A2-M1: audit-tokens must detect #ff00aa after TS cast in App.vue <script>");
  });

  section("r38", () => {
    // Round 38 (R37-A2-M3 leaf .light/.dark aliases + R37-A2-L1 $extensions.mode scoping + R37-A2-L2 legacy value override):
    const r38LeafDoc = {
      color: {
        $type: "color",
        bg: { light: { $value: "#ffffff" }, dark: { $value: "#111111" } },
        cardText: { light: { $value: "{color.bg}" }, dark: { $value: "{color.bg}" } },
        fg: { light: { $value: "#111111" }, dark: { $value: "#ffffff" } },
      },
    };
    assert.equal(validateDtcgTokens(r38LeafDoc).blockingIssues.length, 0, "R38 A2-M3: leaf .light/.dark alias targets must validate without unresolved_reference");
    assert.ok(analyzeDtcgModesAndContrast(r38LeafDoc).contrast.pairsEvaluated >= 2, "R38 A2-M3: leaf .light/.dark alias targets must resolve colors for contrast");

    const r38ExtModeDoc = {
      dark: { secret: { $type: "color", $value: "#111111" } },
      light: { bg: { $type: "color", $value: "#ffffff" } },
      card: { $type: "color", $value: "#ffffff", $extensions: { mode: { light: "{secret}", dark: "{secret}" } } },
    };
    assert.ok(
      validateDtcgTokens(r38ExtModeDoc).blockingIssues.some((iss) => iss.type === "unresolved_reference" && iss.path === "card" && iss.target === "secret"),
      "R38 A2-L1: $extensions.mode.light reference missing light.secret must fail even when dark.secret exists"
    );

    const r38ExtLegacy = resolveDtcgExtends({
      base: { fg: { $type: "color", $value: "#000000" }, link: { $type: "color", $ref: "#/base/fg" } },
      text: { $extends: "{base}", fg: { value: "#ffffff" }, link: { value: "#ffffff" } },
    });
    assert.equal(validateDtcgTokens({ surface: { bg: { $type: "color", $value: "#000000" } }, ...r38ExtLegacy }).blockingIssues.length, 0);
    const r38ExtC = analyzeDtcgModesAndContrast({ surface: { bg: { $type: "color", $value: "#000000" } }, ...r38ExtLegacy });
    assert.ok(r38ExtC.contrast.pairsEvaluated >= 2, "R38 A2-L2: text.fg and text.link must evaluate in contrast check");
    assert.equal(
      r38ExtC.contrast.failingPairs.filter((p) => p.fg.startsWith("text.")).length,
      0,
      "R38 A2-L2: child legacy value override must clear inherited $value and $ref"
    );
  });

  section("r39", () => {
    // Round 39 (R38-A2-M2 mode-scoped runCycleCheck + R38-A2-L1 spacing after paren/comma + R38-A2-L2 CSS-in-JS ${expr}px):
    const r39CycleFp = {
      light: { x: { $type: "color", $value: "{a.bg}" } },
      dark: { x: { $type: "color", $value: "#000000" } },
      a: { bg: { $type: "color", $value: "#ffffff", $extensions: { mode: { dark: "{x}" } } } },
    };
    assert.equal(
      validateDtcgTokens(r39CycleFp).blockingIssues.filter((i) => i.type === "circular_reference").length,
      0,
      "R39 A2-M2: dark $extensions.mode ref must resolve dark.x without false circular_reference via light.x"
    );
    const r39CycleFn = {
      color: { x: { $type: "color", $value: "#111111" } },
      dark: { color: { x: { $type: "color", $value: "{a.bg}" } } },
      a: { bg: { $type: "color", $value: "#ffffff", $extensions: { mode: { dark: "{color.x}" } } } },
    };
    assert.equal(
      validateDtcgTokens(r39CycleFn).blockingIssues.filter((i) => i.type === "circular_reference").length,
      1,
      "R39 A2-M2: dark $extensions.mode ref must resolve dark.color.x and catch dark-mode cycle"
    );
    const r39CrossMode = {
      light: { a: { $type: "color", $value: "{b}" } },
      dark: { b: { $type: "color", $value: "{light.a}" } },
      c: { $type: "color", $value: "#ffffff", $extensions: { mode: { dark: "{dark.b}" } } },
    };
    assert.equal(
      validateDtcgTokens(r39CrossMode).blockingIssues.filter((i) => i.type === "circular_reference").length,
      0,
      "R39 A2-M2: light.a -> {b} with dark.b -> {light.a} must not create false cycle in dark mode"
    );

    const r39SpacingDir = join(scratch, "r39-spacing");
    mkdirSync(r39SpacingDir, { recursive: true });
    writeFileSync(join(r39SpacingDir, "a.css"), "@supports (gap: 13px) { .a { padding: 13px; gap: 4px; } }\n");
    writeFileSync(
      join(r39SpacingDir, "Card.tsx"),
      [
        'import styled from "styled-components";',
        "export const Bad = styled.div`padding: ${isBig ? 13 : 8}px;`;",
        "export const Ok = styled.div`padding: ${isBig ? 8 : 4}px;`;",
      ].join("\n") + "\n"
    );
    const r39SpRes = scanTarget(r39SpacingDir);
    assert.equal(r39SpRes.drift.offGridSpacingHits, 2, "R39/R56: must mask @supports prelude while detecting body padding: 13px and styled.div `${isBig ? 13 : 8}px`");
  });

  section("r40", () => {
    // Round 40 (R39-A2-M6 $extensions.mode-only tokens + R39-A2-L8 leading-dot fractional px like .5px):
    const r40ExtOnlyDoc = {
      color: {
        $type: "color",
        surface: { $extensions: { mode: { light: "#ffffff", dark: "#000000" } } },
        text: { $extensions: { mode: { dark: "#111111" } } },
        groupWithExt: {
          $extensions: { mode: { light: "#eeeeee" } },
          nested: { $value: "#1d4ed8" },
        },
      },
    };
    const r40ExtVal = validateDtcgTokens(r40ExtOnlyDoc);
    assert.equal(r40ExtVal.tokenCount, 3, "R40 A2-M6: $extensions.mode-only tokens + nested children must all flatten (3 tokens)");
    const r40ExtModes = analyzeDtcgModesAndContrast(r40ExtOnlyDoc);
    assert.equal(r40ExtModes.parity.hasModes, true, "R40 A2-M6: $extensions.mode-only tokens must report hasModes=true");
    assert.equal(r40ExtModes.parity.lightCount, 1);
    assert.equal(r40ExtModes.parity.darkCount, 2);
    assert.deepEqual(r40ExtModes.parity.missingInLight, ["color.text"]);

    const r40SubPxDir = join(scratch, "r40-subpx");
    mkdirSync(r40SubPxDir, { recursive: true });
    writeFileSync(join(r40SubPxDir, "a.css"), ".a { padding: .5px; border-radius: .25px; margin: -.5px; }\n");
    writeFileSync(join(r40SubPxDir, "b.tsx"), 'export const B = () => <div style={{ margin: ".5px", padding: "foo5px" }} />;\n');
    writeFileSync(join(r40SubPxDir, "c.svelte"), '<div style="padding: .5px;" style:margin={".25px"}>ok</div>\n');
    writeFileSync(
      join(r40SubPxDir, "d.tsx"),
      'import styled from "styled-components";\nexport const D = styled.div`padding: ${ok ? .5 : 0.25}px;`;\n'
    );
    const r40SubPxRes = scanTarget(r40SubPxDir);
    assert.equal(r40SubPxRes.drift.offGridSpacingHits, 0, "R40 A2-L8: leading-dot .5px/.25px/-0.5px must not trigger offGridSpacingHits");
  });

  section("r41", () => {
    // Round 41 (R40-A2-H4 transitive $extends subgroup & mode-only leaf merge; R40-A2-M3 on-primary vs surface.primary; R40-A2-M4 fractional >4px & unitless JS numeric spacing):
    const r41ExtDoc = {
      b: {
        sub: {
          c: { $type: "color", $value: "#ffffff" },
          keepType: { $type: "dimension", $value: "16px" },
        },
      },
      a: {
        $extends: "{b}",
        sub: {
          c: { $extensions: { mode: { dark: "#000000" } } },
        },
      },
      d: { $extends: "{a.sub}" },
    };
    const r41ExtRes = resolveDtcgExtends(r41ExtDoc);
    assert.equal(r41ExtRes.d?.c?.$value, "#ffffff", "R41 A2-H4: mode-only leaf merge must preserve inherited $value");
    assert.equal(r41ExtRes.d?.c?.$type, "color", "R41 A2-H4: mode-only leaf merge must preserve inherited $type");
    assert.equal(r41ExtRes.d?.c?.$extensions?.mode?.dark, "#000000", "R41 A2-H4: mode-only leaf merge must apply dark override");
    assert.equal(r41ExtRes.d?.keepType?.$value, "16px", "R41 A2-H4: c extends {a.sub} must inherit transitive b.sub members");

    const r41RoleContrast = analyzeDtcgModesAndContrast({
      color: {
        brand: { primary: { $type: "color", $value: "#1d4ed8" } },
        surface: { primary: { $type: "color", $value: "#ffffff" } },
        text: {
          primary: { $type: "color", $value: "#111827" },
          "on-primary": { $type: "color", $value: "#ffffff" },
        },
      },
    });
    assert.equal(r41RoleContrast.contrast.wcagFailures, 0, "R41 A2-M3: text.on-primary must pair with brand.primary rather than neutral surface.primary");
    assert.ok(r41RoleContrast.contrast.pairsEvaluated >= 2, "R41 A2-M3: both on-primary/brand.primary and text.primary/surface.primary must pair");

    const r41SpaceDir = join(scratch, "r41-spacing");
    mkdirSync(r41SpaceDir, { recursive: true });
    writeFileSync(join(r41SpaceDir, "a.css"), ".a { padding: 7.5px; margin: 13.5px; gap: 1.5px; }\n");
    writeFileSync(
      join(r41SpaceDir, "Card.tsx"),
      [
        "export const C = ({ count = 2, big = false }: { count?: number; big?: boolean }) => (",
        "  <div style={{ padding: 5, gap: 9, borderRadius: 7, marginTop: big ? 13 : 8, paddingLeft: count + 5 }} />",
        ");",
      ].join("\n") + "\n"
    );
    const r41SpRes = scanTarget(r41SpaceDir);
    assert.equal(r41SpRes.drift.offGridSpacingHits, 6, "R41 A2-M4: must flag 7.5px, 13.5px, and unitless JS spacing 5/9/7/13 while ignoring 1.5px & count + 5");
  });

  section("r42", () => {
    // Round 42 (R41-A2-H1 symmetric dark fallback, R41-A2-M5 intra-parent $extends, R41-A2-M6 metadata-only leaf override):
    const r42DarkFirstContrast = analyzeDtcgModesAndContrast({
      surface: {
        default: { $type: "color", $value: "#0f172a", $extensions: { modes: { light: "#ffffff" } } },
      },
      text: {
        primary: { $type: "color", $value: "#0f172a", $extensions: { modes: { light: "#111827" } } },
      },
    });
    assert.equal(r42DarkFirstContrast.parity.missingInDark.length, 0, "R42 A2-H1: dark-first base $value acts as dark mode when modes omits dark");
    assert.ok(
      r42DarkFirstContrast.contrast.failingPairs.some((p) => p.mode === "dark" && p.fg === "text.primary"),
      "R42 A2-H1: dark-first token contrast failure (#0f172a on #0f172a) must be caught"
    );

    const r42ExtDoc = {
      shared: {
        base: {
          primary: { $type: "color", $value: "#1d4ed8", $description: "Shared" },
        },
      },
      themes: {
        $extends: "{shared}",
        base: {
          secondary: { $type: "color", $value: "#0f172a" },
        },
        dark: {
          $extends: "{themes.base}",
          primary: { $description: "Brand primary" },
        },
      },
    };
    const r42ExtRes = resolveDtcgExtends(r42ExtDoc);
    assert.equal(r42ExtRes.themes?.dark?.primary?.$value, "#1d4ed8", "R42 A2-M5/M6: metadata-only override must keep inherited $value from intra-parent $extends");
    assert.equal(r42ExtRes.themes?.dark?.primary?.$type, "color", "R42 A2-M6: metadata-only override must keep inherited $type");
    assert.equal(r42ExtRes.themes?.dark?.primary?.$description, "Brand primary", "R42 A2-M6: metadata-only override must apply new $description");
    assert.equal(r42ExtRes.themes?.dark?.secondary?.$value, "#0f172a", "R42 A2-M5: local sibling additions inside themes.base must also merge into themes.dark");
  });

  section("r43", () => {
    // Round 43 (R42-A2-H1 multi-level stacked $extends, R42-A2-M6 cyclic/unresolved $extends, R42-A2-H2 CSS Color 4/5 + named + calc + light-dark + color-mix, R42-A2-M7 dynamic ext mode invariant, R42-A2-M8 split $root):
    const r43DeepExtDoc = {
      base: {
        sub: {
          deep: {
            primary: { $type: "color", $value: "#1d4ed8" },
          },
        },
      },
      themes: {
        $extends: "{base}",
        sub: {
          localOnly: { $type: "color", $value: "#0f172a" },
          dark: { $extends: "{themes.sub.deep}" },
        },
      },
    };
    const r43DeepRes = resolveDtcgExtends(r43DeepExtDoc);
    assert.equal(r43DeepRes.themes?.sub?.dark?.primary?.$value, "#1d4ed8", "R43 A2-H1: stacked multi-level $extends must preserve inheritedCur through local ancestor groups");

    const r43ExtIssueDir = join(scratch, "r43-ext-issues");
    mkdirSync(r43ExtIssueDir, { recursive: true });
    writeFileSync(
      join(r43ExtIssueDir, "tokens.tokens.json"),
      JSON.stringify({
        a: { $extends: "{b}", x: { $type: "color", $value: "#ffffff" } },
        b: { $extends: "{a}" },
        c: { $extends: "{missing.group}" },
      })
    );
    const r43ExtScan = scanTarget(r43ExtIssueDir);
    assert.ok(r43ExtScan.ciFindings.active.some((f) => f.ruleId === "dsaf/dtcg-circular-ref"), "R43 A2-M6: cyclic $extends must emit dsaf/dtcg-circular-ref");
    assert.ok(r43ExtScan.ciFindings.active.some((f) => f.ruleId === "dsaf/dtcg-unresolved-ref"), "R43 A2-M6: unresolved $extends must emit dsaf/dtcg-unresolved-ref");

    assert.deepEqual(parseCssColorToRgba("rebeccapurple"), [102, 51, 153, 1], "R43 A2-H2: named CSS Color 4 rebeccapurple");
    const r43CalcRgb = parseCssColorToRgba("rgb(calc(100% - 20%) min(100, 128) clamp(0, 64, 255))");
    assert.deepEqual(r43CalcRgb, [204, 100, 64, 1], "R43 A2-H2: calc()/min()/clamp() inside rgb()");
    const r43Mix = parseCssColorToRgba("color-mix(in srgb, red 40%, blue)");
    assert.deepEqual(r43Mix, [102, 0, 153, 1], "R43 A2-H2: color-mix(in srgb, red 40%, blue)");
    const r43OklchMix = parseCssColorToRgba("color-mix(in oklch, #1d4ed8 75%, white)");
    assert.ok(r43OklchMix && r43OklchMix[0] > 29 && r43OklchMix[2] > 216, "R43 A2-H2: color-mix(in oklch, ...)");
    assert.deepEqual(parseCssColorToRgba("light-dark(#111827, #f8fafc)", "light"), [17, 24, 39, 1]);
    assert.deepEqual(parseCssColorToRgba("light-dark(#111827, #f8fafc)", "dark"), [248, 250, 252, 1]);

    const r43LightDarkContrast = analyzeDtcgModesAndContrast({
      surface: { bg: { $type: "color", $value: "light-dark(#ffffff, #0f172a)" } },
      text: { fg: { $type: "color", $value: "light-dark(#111827, #0f172a)" } },
    });
    assert.ok(
      r43LightDarkContrast.contrast.failingPairs.some((p) => p.mode === "dark" && p.fg === "text.fg"),
      "R43 A2-H2: light-dark() contrast failure in dark mode must be detected"
    );

    const r43ExtDynContrast = analyzeDtcgModesAndContrast({
      palette: {
        ink: { $type: "color", $value: "#ffffff", $extensions: { modes: { dark: "#f8fafc" } } },
      },
      components: {
        card: {
          bg: { $type: "color", $value: "#ffffff", $extensions: { modes: { dark: "#0f172a" } } },
          light: {
            text: { $type: "color", $value: "{palette.ink}", $extensions: { modes: { dark: "#e2e8f0" } } },
          },
        },
      },
    });
    assert.ok(
      r43ExtDynContrast.contrast.failingPairs.some((p) => p.mode === "light" && p.fg === "components.card.light.text" && p.bg === "components.card.bg"),
      "R43 A2-M7: fallback alias resolving differently in light vs dark must set isInvariant=false so component mode segs strip and pair"
    );

    const r43SplitRootDir = join(scratch, "r43-split-root");
    mkdirSync(join(r43SplitRootDir, "tokens"), { recursive: true });
    writeFileSync(
      join(r43SplitRootDir, "tokens/light.tokens.json"),
      JSON.stringify({
        brand: { $type: "color", $root: { $value: "#1d4ed8" } },
        bg: { $type: "color", $value: "#ffffff" },
        fg: { $type: "color", $value: "{brand.$root}" },
        ptr: { $type: "color", $ref: "#/brand/$root" },
      })
    );
    writeFileSync(
      join(r43SplitRootDir, "tokens/dark.tokens.json"),
      JSON.stringify({
        brand: { $type: "color", $root: { $value: "#93c5fd" } },
        bg: { $type: "color", $value: "#0f172a" },
        fg: { $type: "color", $value: "{brand.$root}" },
        ptr: { $type: "color", $ref: "#/brand/$root" },
      })
    );
    const r43SplitScan = scanTarget(r43SplitRootDir);
    assert.equal(
      r43SplitScan.ciFindings.active.filter((f) => f.ruleId === "dsaf/dtcg-unresolved-ref").length,
      0,
      "R43 A2-M8: split light/dark $root alias & $ref pointers must rewrite cleanly without unresolved_reference"
    );
  });

  section("r44", () => {
    // Round 44 (R43-A2-H1 embedded CSS function refs, R43-A2-M2 cross-file $extends, R43-A2-M3 default alias to dark-only, R43-A2-M4 wide-gamut color-mix):
    const r44EmbeddedVal = validateDtcgTokens({
      color: {
        a: { $type: "color", $value: "color-mix(in srgb, {color.b} 50%, #ffffff)" },
        b: { $type: "color", $value: "{color.a}" },
        c: { $type: "color", $value: "light-dark({color.missingLight}, #000000)" },
      },
    });
    assert.ok(
      r44EmbeddedVal.blockingIssues.some((i) => i.type === "circular_reference"),
      "R44 A2-H1: circular reference through color-mix({ref}) must be detected"
    );
    assert.ok(
      r44EmbeddedVal.blockingIssues.some((i) => i.type === "unresolved_reference" && i.target === "color.missingLight"),
      "R44 A2-H1: missing ref inside light-dark({ref}, ...) must be flagged as unresolved_reference"
    );

    const r44CrossExtDir = join(scratch, "r44-cross-extends");
    mkdirSync(join(r44CrossExtDir, "tokens"), { recursive: true });
    writeFileSync(
      join(r44CrossExtDir, "tokens/base.tokens.json"),
      JSON.stringify({
        base: {
          card: {
            bg: { $type: "color", $value: "#ffffff" },
            fg: { $type: "color", $value: "#111111" },
          },
        },
      })
    );
    writeFileSync(
      join(r44CrossExtDir, "tokens/theme.tokens.json"),
      JSON.stringify({
        card: { $extends: "{base.card}" },
        alias: { $type: "color", $value: "{card.fg}" },
      })
    );
    writeFileSync(
      join(r44CrossExtDir, "tokens/dark.tokens.json"),
      JSON.stringify({
        card: { $extends: "{base.card}", bg: { $value: "#0f172a" }, fg: { $value: "#f8fafc" } },
      })
    );
    const r44CrossScan = scanTarget(r44CrossExtDir);
    assert.equal(
      r44CrossScan.ciFindings.active.filter((f) => f.ruleId === "dsaf/dtcg-unresolved-ref").length,
      0,
      "R44 A2-M2: cross-file $extends across base/theme/split-dark files must resolve without dsaf/dtcg-unresolved-ref"
    );

    const r44DarkOnlyDoc = {
      light: { color: { bg: { $type: "color", $value: "#ffffff" } } },
      dark: {
        color: {
          bg: { $type: "color", $value: "#000000" },
          accentDarkOnly: { $type: "color", $value: "#111111" },
        },
      },
      color: {
        text: { $type: "color", $value: "{color.accentDarkOnly}" },
      },
    };
    const r44DarkOnlyVal = validateDtcgTokens(r44DarkOnlyDoc);
    assert.ok(
      r44DarkOnlyVal.blockingIssues.some((i) => i.type === "unresolved_reference" && i.path === "color.text"),
      "R44 A2-M3: unscoped default token aliasing single-mode-only token must fail validation"
    );
    const r44DarkOnlyModes = analyzeDtcgModesAndContrast(r44DarkOnlyDoc);
    assert.ok(
      r44DarkOnlyModes.parity.missingInLight.includes("color.text"),
      "R44 A2-M3: unscoped default token resolving only in dark mode must report missingInLight"
    );

    for (const sp of ["a98-rgb", "prophoto-rgb", "rec2020", "display-p3-linear"]) {
      const mixed = parseCssColorToRgba(`color-mix(in ${sp}, #ff0000 50%, #0000ff)`);
      assert.ok(Array.isArray(mixed) && mixed.length === 4, `R44 A2-M4: color-mix(in ${sp}, ...) must parse cleanly`);
      const sameMix = parseCssColorToRgba(`color-mix(in ${sp}, #1d4ed8 50%, #1d4ed8)`);
      assert.ok(
        sameMix && Math.abs(sameMix[0] - 0x1d) <= 1 && Math.abs(sameMix[1] - 0x4e) <= 1 && Math.abs(sameMix[2] - 0xd8) <= 1,
        `R44 A2-M4: color-mix(in ${sp}, #1d4ed8 50%, #1d4ed8) must round-trip within 1 LSB`
      );
    }
  });

  section("r45", () => {
    // Round 45 (composite non-fn refs, nested light-dark inside color-mix, negative chroma C<0 clamping):
    const r45CompVal = validateDtcgTokens({
      border: { card: { $type: "border", $value: "1px solid {missing.color}" } },
      a: { $type: "shadow", $value: "0 2px 4px {b}" },
      b: { $type: "shadow", $value: "{a}" },
    });
    assert.ok(r45CompVal.blockingIssues.some((i) => i.type === "unresolved_reference" && i.path === "border.card"), "R45 A2-M1: embedded ref in border string must validate");
    assert.ok(r45CompVal.blockingIssues.some((i) => i.type === "circular_reference"), "R45 A2-M1: cycle through composite shadow string must be caught");

    const r45NestedLdDoc = {
      light: { a: { $type: "color", $value: "#111111" }, surface: { bg: { $type: "color", $value: "#ffffff" } } },
      dark: { b: { $type: "color", $value: "#ffffff" }, surface: { bg: { $type: "color", $value: "#0f172a" } } },
      text: { fg: { $type: "color", $value: "color-mix(in srgb, light-dark({a}, {b}) 90%, {surface.bg})" } },
    };
    const r45NestedVal = validateDtcgTokens(r45NestedLdDoc);
    assert.equal(r45NestedVal.blockingIssues.length, 0, "R45 A2-M2: light-dark({a},{b}) inside color-mix(...) must resolve both mode branches cleanly");
    const r45NestedContrast = analyzeDtcgModesAndContrast(r45NestedLdDoc);
    assert.ok(r45NestedContrast.contrast.pairsEvaluated >= 2, "R45 A2-M2: light-dark inside color-mix contrast must evaluate in both light and dark modes");
    assert.equal(r45NestedContrast.contrast.wcagFailures, 0);

    assert.deepEqual(parseCssColorToRgba("oklch(0.6 -0.15 30)"), parseCssColorToRgba("oklch(0.6 0 30)"), "R45 A2-L1: oklch negative C must clamp to 0");
    assert.deepEqual(parseCssColorToRgba("lch(60 -50 30)"), parseCssColorToRgba("lch(60 0 30)"), "R45 A2-L1: lch negative C must clamp to 0");
    const r45NegChromaContrast = analyzeDtcgModesAndContrast({
      surface: { bg: { $type: "color", $value: "#000000" } },
      text: {
        ok: { $type: "color", $value: { colorSpace: "oklch", components: [0.6, -0.15, 30] } },
        okZero: { $type: "color", $value: { colorSpace: "oklch", components: [0.6, 0, 30] } },
        lchNeg: { $type: "color", $value: { colorSpace: "lch", components: [60, -50, 30] } },
        lchZero: { $type: "color", $value: { colorSpace: "lch", components: [60, 0, 30] } },
      },
    });
    const r45Pairs = Object.fromEntries(r45NegChromaContrast.contrast.samplePairs.map((p) => [`${p.fg} vs ${p.bg}`, p.wcagRatio]));
    assert.ok(Number.isFinite(r45Pairs["text.ok vs surface.bg"]), "R45 A2-L1: text.ok pair must be finite");
    assert.equal(r45Pairs["text.ok vs surface.bg"], r45Pairs["text.okZero vs surface.bg"], "R45 A2-L1: W3C oklch negative C must match C=0");
    assert.ok(Number.isFinite(r45Pairs["text.lchNeg vs surface.bg"]), "R45 A2-L1: text.lchNeg pair must be finite");
    assert.equal(r45Pairs["text.lchNeg vs surface.bg"], r45Pairs["text.lchZero vs surface.bg"], "R45 A2-L1: W3C lch negative C must match C=0");
  });

  section("r46", () => {
    // Round 46 (A2-M2 cross-file root $type isolation, A2-M3 TW arb color()/color-mix/light-dark, A2-M4 @theme v4 namespaces, A2-L8 display-p3-linear):
    const r46RootTypeDir = join(scratch, "r46-roottype");
    mkdirSync(r46RootTypeDir, { recursive: true });
    writeFileSync(join(r46RootTypeDir, "01-colors.tokens.json"), JSON.stringify({ $type: "color", brand: { primary: { $value: "#1d4ed8" } } }));
    writeFileSync(join(r46RootTypeDir, "02-spacing.tokens.json"), JSON.stringify({ $type: "dimension", space: { sm: { $value: "8px" } } }));
    const r46RootTypeScan = scanTarget(r46RootTypeDir);
    assert.equal(r46RootTypeScan.dtcg.blockingIssues.length, 0, "R46 A2-M2: 02-spacing root $type must not be dropped by 01-colors");
    assert.equal(r46RootTypeScan.dtcg.missingTypeIssues.length, 0);

    const r46BleedDir = join(scratch, "r46-bleed");
    mkdirSync(r46BleedDir, { recursive: true });
    writeFileSync(join(r46BleedDir, "01-untyped.tokens.json"), JSON.stringify({ space: { sm: { $value: "8px" } } }));
    writeFileSync(join(r46BleedDir, "02-colors.tokens.json"), JSON.stringify({ $type: "color", brand: { primary: { $value: "#1d4ed8" } } }));
    const r46BleedScan = scanTarget(r46BleedDir);
    assert.ok(r46BleedScan.dtcg.missingTypeIssues.some((iss) => iss.path === "space.sm"), "R46 A2-M2: 02-colors root $type must not bleed backward into 01-untyped");

    const r46TwDir = join(scratch, "r46-tw");
    mkdirSync(r46TwDir, { recursive: true });
    writeFileSync(
      join(r46TwDir, "Comp.tsx"),
      '<div className="bg-[color(display-p3_1_0.2_0.1)] bg-[color-mix(in_srgb,#ef4444_50%,#1d4ed8)] bg-[color-mix(in_srgb,red_50%,blue)] bg-[light-dark(red,blue)] font-semibold tracking-tight leading-snug blur-brand drop-shadow-card aspect-hero" />\n'
    );
    writeFileSync(
      join(r46TwDir, "tokens.css"),
      "@theme {\n  --font-weight-semibold: 600;\n  --tracking-tight: -0.02em;\n  --leading-snug: 1.375;\n  --blur-brand: 12px;\n  --drop-shadow-card: 0 2px 6px rgb(0 0 0 / 0.1);\n  --aspect-hero: 16 / 9;\n}\n.p3 { color: color(display-p3-linear 1 0 0); }\n"
    );
    const r46TwScan = scanTarget(r46TwDir);
    assert.equal(r46TwScan.drift.tailwind.arbitraryColors, 4, "R46 A2-M3: color()/color-mix()/light-dark() TW arb classes must count 4");
    assert.equal(r46TwScan.drift.hardcodedColorHits, 1, "R46 A2-M3 + L8: hex inside bg-[color-mix(...)] must not double-count, only display-p3-linear counts");
    assert.equal(r46TwScan.drift.semanticOrphanCount, 0, "R46 A2-M4: @theme v4 namespaces must resolve used utilities cleanly");
  });

  section("r47", () => {
    // Round 47 (A2-M4 float color-mix with none hue & wide-gamut display-p3, A2-L8 @<slug> container queries, A2-L9 $extensions.mode-only $type):
    const r47NoneMix = parseCssColorToRgba("color-mix(in oklch, oklch(0.7 0.2 none) 50%, oklch(0.5 0.2 120) 50%)");
    const r47NoneExp = parseCssColorToRgba("oklch(0.6 0.2 120)");
    assert.ok(
      r47NoneMix && r47NoneExp && [0, 1, 2].every((idx) => Math.abs(r47NoneMix[idx] - r47NoneExp[idx]) <= 1),
      "R47 A2-M4: color-mix(in oklch) must carry forward missing hue 'none' without resolving to 0deg"
    );
    const r47P3Mix = parseCssColorToRgba("color-mix(in display-p3, color(display-p3 1 0 0) 50%, color(display-p3 0 0 1) 50%)");
    const r47P3Exp = parseCssColorToRgba("color(display-p3 0.5 0 0.5)");
    assert.ok(
      r47P3Mix && r47P3Exp && [0, 1, 2].every((idx) => Math.abs(r47P3Mix[idx] - r47P3Exp[idx]) <= 1),
      "R47 A2-M4: color-mix(in display-p3) must mix wide-gamut stops without 8-bit sRGB pre-clamping"
    );
    const r47ContDir = join(scratch, "r47-container");
    mkdirSync(r47ContDir, { recursive: true });
    writeFileSync(join(r47ContDir, "theme.css"), "@theme {\n  --container-sidebar: 18rem;\n}\n");
    writeFileSync(join(r47ContDir, "Layout.tsx"), 'export const Layout = () => <aside className="@sidebar:w-72 @max-sidebar:hidden" />;\n');
    const r47ContScan = scanTarget(r47ContDir);
    assert.equal(r47ContScan.drift.semanticOrphanCount, 0, "R47 A2-L8: @sidebar container variant must mark --container-sidebar used");

    const r47ModeOnlyDoc = {
      color: {
        white: { $type: "color", $value: "#ffffff" },
        black: { $type: "color", $value: "#000000" },
        surface: { $extensions: { mode: { light: "{color.white}", dark: "{color.black}" } } },
      },
    };
    const r47ModeOnlyVal = validateDtcgTokens(r47ModeOnlyDoc);
    assert.equal(r47ModeOnlyVal.missingTypeIssues.length, 0, "R47 A2-L9: $extensions.mode-only alias leaf must inherit $type cleanly");
  });

  section("r48", () => {
    // Round 48 (A1-M1 symlink escape containment, A2-M2 color-mix & inset-ring, A2-M3 @theme --spacing/--breakpoint/shadow, A2-L1 analogous none propagation):
    const r48OutDir = join(scratch, "r48-outside");
    const r48RepoDir = join(scratch, "r48-repo");
    mkdirSync(join(r48OutDir, "nested"), { recursive: true });
    mkdirSync(join(r48RepoDir, "src"), { recursive: true });
    writeFileSync(join(r48OutDir, "secret.tokens.json"), JSON.stringify({ $type: "color", secret: { $value: "#ff00aa" } }));
    writeFileSync(join(r48OutDir, "secret.css"), ".bad { color: #ff00aa; }\n");
    writeFileSync(join(r48OutDir, "nested/sub.css"), ".bad2 { color: #123456; }\n");
    writeFileSync(join(r48RepoDir, "src/ok.css"), ".ok { color: var(--fg); }\n");
    const r48SymTok = trySymlink(join(r48OutDir, "secret.tokens.json"), join(r48RepoDir, "secret.tokens.json"), "file");
    const r48SymCss = trySymlink(join(r48OutDir, "secret.css"), join(r48RepoDir, "src/secret.css"), "file");
    const r48SymDir = trySymlink(resolve(join(r48OutDir, "nested")), join(r48RepoDir, "src/ext-nested"), "dir");
    const r48SymScan = scanTarget(r48RepoDir);
    if (r48SymTok) assert.equal(r48SymScan.filesScanned.tokenJson, 0, "R48 A1-M1: escaping token symlink must be skipped");
    if (r48SymCss && r48SymDir) assert.equal(r48SymScan.filesScanned.uiAndStyle, 1, "R48 A1-M1: escaping file & dir symlinks must be skipped");
    assert.equal(r48SymScan.drift.hardcodedColorHits, 0);

    const r48MixDir = join(scratch, "r48-color-mix");
    mkdirSync(r48MixDir, { recursive: true });
    writeFileSync(
      join(r48MixDir, "styles.css"),
      [
        ".a { color: color-mix(in srgb, red 50%, blue); }",
        ".b { color: color-mix(in oklch, #1d4ed8 70%, white); }",
        ".c { color: color-mix(in srgb, var(--brand) 80%, white); }",
      ].join("\n") + "\n"
    );
    writeFileSync(
      join(r48MixDir, "Comp.tsx"),
      '<div className="inset-ring-[#ff00aa] inset-ring-offset-[#123456]" />\n'
    );
    const r48MixScan = scanTarget(r48MixDir);
    assert.equal(r48MixScan.drift.hardcodedColorHits, 2, "R48 A2-M2: bare color-mix() + hex color-mix() count without double-counting; var() skipped");
    assert.equal(r48MixScan.drift.tailwind.arbitraryColors, 2, "R48 A2-M2: inset-ring-[...] and inset-ring-offset-[...] must count as TW arb colors");

    const r48ThemeDir = join(scratch, "r48-theme");
    mkdirSync(r48ThemeDir, { recursive: true });
    writeFileSync(
      join(r48ThemeDir, "theme.css"),
      [
        "@theme {",
        "  --spacing: 0.25rem;",
        "  --breakpoint-laptop: 64rem;",
        "  --color-brand: #1d4ed8;",
        "}",
      ].join("\n") + "\n"
    );
    writeFileSync(
      join(r48ThemeDir, "App.tsx"),
      '<div className="p-4 min-laptop:gap-6 inset-ring-brand inset-shadow-brand drop-shadow-brand text-shadow-brand" />\n'
    );
    const r48ThemeScan = scanTarget(r48ThemeDir);
    assert.equal(r48ThemeScan.drift.semanticOrphanCount, 0, "R48 A2-M3: @theme --spacing, --breakpoint-*, and inset-ring/shadow/drop-shadow/text-shadow colors must be marked used");

    const r48MixL = parseCssColorToRgba("color-mix(in oklch, lab(none 0 0) 50%, oklch(0.8 0 0) 50%)");
    const r48MixLExp = parseCssColorToRgba("oklch(0.8 0 0)");
    assert.ok(
      r48MixL && r48MixLExp && [0, 1, 2].every((idx) => Math.abs(r48MixL[idx] - r48MixLExp[idx]) <= 1),
      "R48 A2-L1: missing Lightness 'none' in lab() must carry forward analogously into oklch"
    );
    const r48MixR = parseCssColorToRgba("color-mix(in display-p3, rgb(none 0 0) 50%, color(display-p3 1 0 0) 50%)");
    const r48MixRExp = parseCssColorToRgba("color(display-p3 1 0 0)");
    assert.ok(
      r48MixR && r48MixRExp && [0, 1, 2].every((idx) => Math.abs(r48MixR[idx] - r48MixRExp[idx]) <= 1),
      "R48 A2-L1: missing Red 'none' in rgb() must carry forward analogously into display-p3"
    );
  });

  section("r49", () => {
    // Round 49 (A2-L1 CSS <hue> percentages inside calc() must be rejected):
    assert.equal(parseCssColorToRgba("oklch(0.6 0.15 calc(50%))"), null, "R49 A2-L1: calc(50%) hue must be rejected");
    assert.equal(parseCssColorToRgba("hsl(calc(50%) 100% 50%)"), null, "R49 A2-L1: hsl calc(50%) hue must be rejected");
    assert.equal(parseCssColorToRgba("oklch(0.6 0.15 calc(90deg + 50%))"), null, "R49 A2-L1: mixed deg + % in hue must be rejected");
    assert.deepEqual(parseCssColorToRgba("hsl(calc(90deg + 0.25turn) 100% 50%)"), [0, 255, 255, 1], "R49 A2-L1: valid angle addition in hue must still resolve");
  });

  section("r51", () => {
    // Round 51 (R51-A2-M2 DTCG alpha:"none" zero-alpha exemption per R57 A2-H1 + R51-A2-L2 scanTarget scope containment):
    const r51Contrast = analyzeDtcgModesAndContrast({
      bg: { $type: "color", $value: { colorSpace: "srgb", components: [0.06, 0.09, 0.16] } },
      fgNone: { $type: "color", $value: { colorSpace: "srgb", components: [1, 1, 1], alpha: "none" } },
      fgOklchNone: { $type: "color", $value: { colorSpace: "oklch", components: [0.98, 0.01, 250], alpha: "none" } },
      fgZero: { $type: "color", $value: { colorSpace: "srgb", components: [1, 1, 1], alpha: 0 } },
    });
    assert.equal(r51Contrast.contrast.pairsEvaluated, 0, "R51 A2-M2 / R57 A2-H1: alpha:'none' (0) and alpha:0 tokens must skip contrast evaluation");
    assert.equal(r51Contrast.contrast.wcagFailures, 0, "R57 A2-H1: zero-alpha tokens must never produce unwaivable Floor failures");

    const r51SemiContrast = analyzeDtcgModesAndContrast({
      bg: { $type: "color", $value: { colorSpace: "srgb", components: [0.06, 0.09, 0.16] } },
      fgNone: { $type: "color", $value: { colorSpace: "srgb", components: [1, 1, 1], alpha: "none" } },
      fgSemi: { $type: "color", $value: { colorSpace: "srgb", components: [1, 1, 1], alpha: 0.2 } },
    });
    assert.equal(r51SemiContrast.contrast.pairsEvaluated, 1, "R51 A2-M2 / R57 A2-H1: only semi-transparent alpha>0 token evaluates");
    assert.equal(r51SemiContrast.contrast.wcagFailures, 1, "R51 A2-M2: semi-transparent low-contrast foreground still fails WCAG");

    const r51ScopeBase = join(scratch, "r51-scope-base");
    const r51ScopeSub = join(r51ScopeBase, "sub");
    const r51ScopeIn = join(r51ScopeSub, "in");
    mkdirSync(r51ScopeIn, { recursive: true });
    const r51EscSymOk = trySymlink(resolve(r51ScopeBase), join(r51ScopeSub, "escape-link"), "dir");
    assert.throws(() => scanTarget(r51ScopeSub, { scope: ".." }), /escapes target root/i, "R51 A2-L2: escaping relative scope must throw");
    if (r51EscSymOk) {
      assert.throws(() => scanTarget(r51ScopeSub, { scope: "escape-link" }), /escapes target root/i, "R51 A2-L2: escaping symlink scope must throw");
    }
    assert.equal(scanTarget(r51ScopeSub, { scope: "in" }).target, r51ScopeIn, "R51 A2-L2: in-root scope must succeed");
  });

  section("r52", () => {
    // Round 52 (R52-A2-L1 neutral wide-gamut grays must not shift asymmetrically):
    assert.deepEqual(colorSpaceComponentsToSrgb("display-p3", 0.5, 0.5, 0.5), [128, 128, 128]);
    assert.deepEqual(colorSpaceComponentsToSrgb("display-p3", 0.3, 0.3, 0.3), [77, 77, 77]);
    assert.deepEqual(colorSpaceComponentsToSrgb("display-p3", 0.9, 0.9, 0.9), [230, 230, 230]);
    const r52A98 = colorSpaceComponentsToSrgb("a98-rgb", 0.5, 0.5, 0.5);
    const r52Rec = colorSpaceComponentsToSrgb("rec2020", 0.5, 0.5, 0.5);
    assert.ok(r52A98 && r52A98[0] === r52A98[1] && r52A98[1] === r52A98[2], "R52 A2-L1: a98-rgb neutral gray must preserve equal channels");
    assert.ok(r52Rec && r52Rec[0] === r52Rec[1] && r52Rec[1] === r52Rec[2], "R52 A2-L1: rec2020 neutral gray must preserve equal channels");
  });

  section("r54", () => {
    // Round 54 (#3, #6, #8):
    const r54PureExtDir = join(scratch, "r54-pure-ext");
    mkdirSync(r54PureExtDir, { recursive: true });
    writeFileSync(
      join(r54PureExtDir, "base.tokens.json"),
      JSON.stringify({ palette: { a: { $type: "color", $value: "#ffffff" }, b: { $type: "color", $value: "#0f172a" } }, baseBtn: { $type: "color", bg: { $value: "#1d4ed8" } } })
    );
    writeFileSync(join(r54PureExtDir, "ext.tokens.json"), JSON.stringify({ btn: { $extends: "{baseBtn}" } }));
    writeFileSync(join(r54PureExtDir, "ref.tokens.json"), JSON.stringify({ brand: { $type: "color", $ref: "#/palette/a" } }));
    writeFileSync(join(r54PureExtDir, "modes.tokens.json"), JSON.stringify({ bg: { $type: "color", $extensions: { mode: { light: "{palette.a}", dark: "{palette.b}" } } } }));
    const r54PureExtRes = scanTarget(r54PureExtDir);
    assert.equal(r54PureExtRes.filesScanned.tokenJson, 4, "R54 #3: pure $extends, typed $ref, and alias-only $extensions.mode files must all load");
    assert.equal(r54PureExtRes.dtcg.blockingIssues.length, 0);

    const r54CrossModeDir = join(scratch, "r54-cross-mode");
    mkdirSync(r54CrossModeDir, { recursive: true });
    writeFileSync(
      join(r54CrossModeDir, "light.tokens.json"),
      JSON.stringify({ card: { bg: { $type: "color", $value: "#ffffff" }, fg: { $type: "color", $value: "{card.bg}" } } })
    );
    writeFileSync(
      join(r54CrossModeDir, "dark.tokens.json"),
      JSON.stringify({ card: { bg: { $type: "color", $value: "#111111" } }, darkPanel: { $extends: "{light.card}" } })
    );
    writeFileSync(join(r54CrossModeDir, "tokens.json"), JSON.stringify({ neutralPanel: { $extends: "{light.card}" } }));
    const r54CrossRes = scanTarget(r54CrossModeDir);
    assert.equal(r54CrossRes.dtcg.blockingIssues.length, 0, "R54 #6: neutral/opposite $extends from light mode must not create unresolved refs");
    const r54LightCard = r54CrossRes.dtcgFiles.find((f) => f.file.includes("light.tokens.json"));
    assert.ok(r54LightCard, "R54 #6: light.tokens.json report present");

    const r54StrDir = join(scratch, "r54-css-str");
    mkdirSync(r54StrDir, { recursive: true });
    writeFileSync(
      join(r54StrDir, "styles.css"),
      [
        "@theme { --color-brandPrimary: #1d4ed8; --spacing-cardGap: 16px; }",
        ":root { --unused-css: #ff0000; }",
        '.badge::before { content: "var(--unused-css)"; }',
      ].join("\n") + "\n"
    );
    writeFileSync(
      join(r54StrDir, "Card.tsx"),
      [
        'import styled from "styled-components";',
        'const Box = styled.div`/* var(--unused-css) */ .x::before { content: "var(--unused-css)"; }`;',
        'export const Card = () => <div className="bg-brandPrimary gap-cardGap" />;',
      ].join("\n") + "\n"
    );
    const r54StrRes = scanTarget(r54StrDir);
    assert.equal(r54StrRes.drift.colorTokenRefs, 1, "R54 #8: only the real bg-brandPrimary @theme ref may count in colorTokenRefs (strings/comments contribute 0)");
    assert.ok(r54StrRes.drift.semanticOrphansSample.includes("--unused-css"), "R54 #8: --unused-css only referenced in strings/comments must be reported orphan");
    assert.ok(!r54StrRes.drift.semanticOrphansSample.includes("--color-brandPrimary"), "R54 #8: mixed-case @theme bg-brandPrimary must be marked used");
    assert.ok(!r54StrRes.drift.semanticOrphansSample.includes("--spacing-cardGap"), "R54 #8: mixed-case @theme gap-cardGap must be marked used");

    const r54StrNoTwDir = join(scratch, "r54-css-str-notw");
    mkdirSync(r54StrNoTwDir, { recursive: true });
    writeFileSync(
      join(r54StrNoTwDir, "styles.css"),
      [
        "@theme { --color-brandPrimary: #1d4ed8; --spacing-cardGap: 16px; }",
        ":root { --unused-css: #ff0000; }",
        '.badge::before { content: "var(--unused-css)"; }',
      ].join("\n") + "\n"
    );
    writeFileSync(
      join(r54StrNoTwDir, "Card.tsx"),
      [
        'import styled from "styled-components";',
        'const Box = styled.div`/* var(--unused-css) */ .x::before { content: "var(--unused-css)"; }`;',
        'export const Card = () => <div className="gap-cardGap" />;',
      ].join("\n") + "\n"
    );
    assert.equal(scanTarget(r54StrNoTwDir).drift.colorTokenRefs, 0, "R54 #8: content:'var(...)' and CSS-in-JS comment/string must not boost colorTokenRefs");
  });

  section("r55", () => {
    // Round 55 (#4 numeric-suffixed tokens + #5 mode $extends neutral + #7 TSX braceExprs + #8 uppercase CSS/TW):
    const r55NumContrast = analyzeDtcgModesAndContrast({
      light: {
        surface: {
          bg: { $type: "color", $value: "#ffffff" },
          text: { $type: "color", $value: "#111111" },
          text2: { $type: "color", $value: "#555555" },
          fg1: { $type: "color", $value: "#666666" },
          border2: { $type: "color", $value: "#dddddd" },
        },
      },
      dark: {
        surface: {
          bg: { $type: "color", $value: "#111111" },
          text: { $type: "color", $value: "#ffffff" },
          text2: { $type: "color", $value: "#aaaaaa" },
          fg1: { $type: "color", $value: "#999999" },
          border2: { $type: "color", $value: "#333333" },
        },
      },
    });
    assert.equal(r55NumContrast.contrast.pairsEvaluated, 6, "R55 #4: surface.text2/fg1 must pair only with surface.bg across light/dark");
    assert.equal(r55NumContrast.contrast.wcagFailures, 0, "R55 #4: numeric-suffixed fg/non-fill tokens must not trigger false Floor contrast failures");

    const r55SingleExtIssues = [];
    const r55SingleExt = resolveDtcgExtends(
      { card: { bg: { $type: "color", $value: "#ffffff" }, fg: { $type: "color", $value: "#111111" } }, dark: { card: { $extends: "{card}", fg: { $value: "#eeeeee" } } } },
      r55SingleExtIssues
    );
    assert.equal(r55SingleExtIssues.length, 0, "R55 #5: single-file dark.card extending neutral {card} must not fail circular_extends");
    assert.equal(r55SingleExt.dark.card.bg.$value, "#ffffff", "R55 #5: inherited root card.bg present in dark.card");

    const r55MultiExtDir = join(scratch, "r55-multi-ext");
    mkdirSync(r55MultiExtDir, { recursive: true });
    writeFileSync(
      join(r55MultiExtDir, "tokens.base.json"),
      JSON.stringify({ card: { bg: { $type: "color", $value: "#ffffff" }, fg: { $type: "color", $value: "#111111" } } })
    );
    writeFileSync(
      join(r55MultiExtDir, "tokens.dark.json"),
      JSON.stringify({ card: { $extends: "{card}", fg: { $value: "#eeeeee" } }, panel: { $extends: "#/card", bg: { $value: "#000000" } } })
    );
    const r55MultiExtScan = scanTarget(r55MultiExtDir);
    assert.equal(r55MultiExtScan.dtcg.blockingIssues.length, 0, "R55 #5: multi-file dark.card extending {card} / #/card must not fail circular_extends");

    const r55RealCycleDir = join(scratch, "r55-real-cycle");
    mkdirSync(r55RealCycleDir, { recursive: true });
    writeFileSync(join(r55RealCycleDir, "tokens.dark.json"), JSON.stringify({ card: { $extends: "{card}", bg: { $value: "#111111" } } }));
    const r55RealCycleScan = scanTarget(r55RealCycleDir);
    assert.ok(r55RealCycleScan.dtcg.blockingIssues.some((iss) => /circular_extends/i.test(iss.type)), "R55 #5: genuine self-cycle without base must still fail");

    const r55TsxCaseDir = join(scratch, "r55-tsx-case");
    mkdirSync(r55TsxCaseDir, { recursive: true });
    writeFileSync(
      join(r55TsxCaseDir, "App.tsx"),
      [
        "export const App = () => (",
        "  <><p>/* note</p>",
        '  <div className="p-[13PX] bg-[OKLCH(0.6_0.2_250)] [Color:#ff0000]" style={{ color: "#ff00aa", padding: "13PX" }} />',
        "  <p>*/</p></>",
        ");",
      ].join("\n") + "\n"
    );
    const r55TsxCaseScan = scanTarget(r55TsxCaseDir);
    assert.equal(r55TsxCaseScan.drift.hardcodedColorHits, 1, "R55 #7/#8: TSX /* in JSX text must not blind hardcoded color check");
    assert.equal(r55TsxCaseScan.drift.offGridSpacingHits, 1, "R55 #7/#8: uppercase 13PX in TSX style must count off-grid spacing");
    assert.equal(r55TsxCaseScan.drift.tailwind.arbitraryColors, 2, "R55 #8: uppercase OKLCH/[Color:...] must count twArbitraryColors=2");
    assert.equal(r55TsxCaseScan.drift.tailwind.arbitrarySpacing, 1, "R55 #8: uppercase p-[13PX] must count twArbitrarySpacing=1");
  });

  section("r56", () => {
    // R56 A2-M4: multiline custom property value in JSX style object
    const r56M4Dir = join(scratch, "r56-m4-multiline-var");
    mkdirSync(r56M4Dir, { recursive: true });
    writeFileSync(
      join(r56M4Dir, "App.tsx"),
      "export const Vars = () => <div style={{\n  '--brand':\n    '#ff00aa',\n  color: '#00aa11',\n}} />;\n",
    );
    const r56M4Scan = scanTarget(r56M4Dir);
    assert.equal(r56M4Scan.drift.hardcodedColorHits, 1, "R56 A2-M4: multiline '--brand' custom prop skips while real color property counts 1");

    // R56 A2-M5: tokenized Tailwind arbitrary colors must count token refs and not drift
    const r56M5Dir = join(scratch, "r56-m5-tw-tokenized");
    mkdirSync(r56M5Dir, { recursive: true });
    writeFileSync(
      join(r56M5Dir, "App.tsx"),
      '<button className="bg-[hsl(var(--primary))] text-[oklch(var(--fg))] border-[color-mix(in_srgb,var(--a),transparent)]">Ok</button>\n',
    );
    const r56M5Scan = scanTarget(r56M5Dir);
    assert.ok(r56M5Scan.drift.colorTokenRefs >= 1, "R56 A2-M5: tokenized arbitrary color must increment colorTokenRefs");
    assert.equal(r56M5Scan.drift.tailwind.arbitraryColors, 0, "R56 A2-M5: tokenized arbitrary colors must not count twArbitraryColors");
    assert.equal(r56M5Scan.drift.tokenCompliancePct, 100, "R56 A2-M5: tokenized arbitrary colors preserve tokenCompliancePct === 100");
    assert.equal(
      r56M5Scan.ciFindings.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length,
      0,
      "R56 A2-M5: tokenized arbitrary colors must not emit dsaf/tailwind-arbitrary CI finding",
    );

    // R56 A2-M6: subgroup $extends inherits ancestor $type through extension chain
    const r56M6Dir = join(scratch, "r56-m6-extends-type");
    mkdirSync(r56M6Dir, { recursive: true });
    writeFileSync(
      join(r56M6Dir, "tokens.json"),
      JSON.stringify({
        color: {
          $type: "color",
          base: { bg: { $value: "#ffffff" }, fg: { $value: "#111111" } },
        },
        dark: {
          color: { $extends: "{color.base}", accent: { $value: "#222222" } },
        },
      }),
    );
    const r56M6Scan = scanTarget(r56M6Dir);
    assert.equal(r56M6Scan.dtcg.blockingIssues.length, 0, "R56 A2-M6: subgroup $extends chain must inherit ancestor $type without blocking issues");
    assert.equal(r56M6Scan.dtcg.missingTypeIssues.length, 0, "R56 A2-M6: extended group siblings must inherit ancestor $type");
    assert.equal(r56M6Scan.dtcg.typedCount, r56M6Scan.dtcg.tokenCount, "R56 A2-M6: all tokens including extended group inherit $type");

    // R56 A2-M7: @supports / @container spacing preludes masked out of off-grid spacing scan
    const r56M7Dir = join(scratch, "r56-m7-supports-spacing");
    mkdirSync(r56M7Dir, { recursive: true });
    writeFileSync(
      join(r56M7Dir, "styles.css"),
      "@supports (gap: 13px) {\n  .a { gap: 16px; }\n}\n@container (min-width: 391px) {\n  .b { padding: 16px; }\n}\n",
    );
    writeFileSync(
      join(r56M7Dir, "Card.tsx"),
      "import styled from 'styled-components';\nexport const Card = styled.div`\n  @supports (gap: 13px) { gap: 16px; }\n  @container (min-width: 391px) { padding: 16px; }\n`;\n",
    );
    const r56M7Scan = scanTarget(r56M7Dir);
    assert.equal(r56M7Scan.drift.offGridSpacingHits, 0, "R56 A2-M7: @supports/@container preludes in CSS and styled-components must not emit off-grid spacing hits");

    // R56 A2-L1: cross-file alias typedCount reflects combined merged resolution
    const r56L1Dir = join(scratch, "r56-l1-crossfile-type");
    mkdirSync(r56L1Dir, { recursive: true });
    writeFileSync(
      join(r56L1Dir, "tokens.base.json"),
      JSON.stringify({ color: { $type: "color", primary: { $value: "#111111" } } }),
    );
    writeFileSync(
      join(r56L1Dir, "tokens.semantic.json"),
      JSON.stringify({ btn: { bg: { $value: "{color.primary}" } } }),
    );
    const r56L1Scan = scanTarget(r56L1Dir);
    assert.equal(r56L1Scan.dtcg.tokenCount, 2, "R56 A2-L1: 2 total tokens across files");
    assert.equal(r56L1Scan.dtcg.typedCount, 2, "R56 A2-L1: cross-file alias token inherits $type in combined typedCount");
    assert.equal(r56L1Scan.dtcg.missingTypeIssues.length, 0, "R56 A2-L1: no missingTypeIssues when combined alias resolves $type");

    // R56 A2-L2: createGlobalStyle custom properties register in definedVars & orphan checks; ${...} interpolations do not
    const r56L2Dir = join(scratch, "r56-l2-global-style");
    mkdirSync(r56L2Dir, { recursive: true });
    writeFileSync(
      join(r56L2Dir, "global.tsx"),
      "import { createGlobalStyle, styled } from 'styled-components';\nexport const Global = createGlobalStyle`\n  :root { --brand-used: #111111; --brand-orphan: #222222; }\n  body { color: var(--brand-used); }\n`;\nexport const Fake = styled.div`content: \"${x ? '--fake: 1' : ''}\"; color: var(--brand-used);`;\n",
    );
    const r56L2Scan = scanTarget(r56L2Dir);
    assert.equal(r56L2Scan.drift.definedCssVariables, 2, "R56 A2-L2: createGlobalStyle --brand-used/--brand-orphan register without counting ${...} --fake");
    assert.equal(r56L2Scan.drift.semanticOrphanCount, 1, "R56 A2-L2: only --brand-orphan counts as orphan (not ${...} --fake)");
    assert.ok(!r56L2Scan.drift.semanticOrphansSample.includes("--fake"), "R56 A2-L2 negative: ${...} interpolation must not emit --fake orphan");
  });

  section("r57", () => {
    // R57 (A2-H1 zero-alpha/exempt tokens, A2-L2 light-dark/color-mix $type inference, A2-L3 non-style JS color exclusion, A4-H3 .ts cast):
    const r57L2 = validateDtcgTokens({
      brand: {
        lightBg: { $type: "color", $value: "#ffffff" },
        darkBg: { $type: "color", $value: "#111111" },
        autoBg: { $value: "light-dark({brand.lightBg}, {brand.darkBg})" },
        mixed: { $value: "color-mix(in oklch, {brand.lightBg} 70%, {brand.darkBg})" },
      },
    });
    assert.equal(r57L2.missingTypeIssues.length, 0, "R57 A2-L2: light-dark()/color-mix() referencing color aliases must infer $type='color'");
    assert.equal(r57L2.typedCount, 4, "R57 A2-L2: all 4 tokens must have inferred color type");

    const r57UiDir = join(scratch, "r57-ui-color");
    mkdirSync(r57UiDir, { recursive: true });
    writeFileSync(
      join(r57UiDir, "Data.tsx"),
      [
        'const paletteConfig = { accent: "#112233", bg: "rgb(1, 2, 3)" };',
        'export const Card = () => <div className="p-4">{paletteConfig.accent}</div>;',
      ].join("\n") + "\n"
    );
    writeFileSync(
      join(r57UiDir, "Comp.svelte"),
      [
        "<script>",
        'const themeHex = "#445566";',
        "</script>",
        '<div style="color: var(--fg)">{themeHex}</div>',
      ].join("\n") + "\n"
    );
    writeFileSync(
      join(r57UiDir, "Cast.ts"),
      [
        "export const castFn = (raw: unknown) => {",
        '  const el = <HTMLElement>raw; // dsaf-ignore dsaf/important-override -- intentional dom cast comment',
        '  const y = <Record<string, any>>raw;',
        '  const s = "color: #abcdef !important";',
        "  return { el, y, s };",
        "};",
      ].join("\n") + "\n"
    );
    writeFileSync(
      join(r57UiDir, "StyleHit.tsx"),
      [
        'import styled from "styled-components";',
        "const Box = styled.div`${borderMixin('#ff00aa')} color: #223344;`;",
        'export const Inline = () => <div style={{ color: "#334455" }} />;',
      ].join("\n") + "\n"
    );
    const r57UiScan = scanTarget(r57UiDir);
    assert.equal(r57UiScan.drift.hardcodedColorHits, 3, "R57 A2-L3: non-style JS/script hex must be ignored while styled.div + inline style count cleanly (3)");
    assert.equal(r57UiScan.drift.importantOverrides, 0, "R57 A4-H3: .ts cast <HTMLElement> must not expose JS string !important");
  });

  section("r58", () => {
    // R58 (A2-M light-dark quoted parens, A2-M multi-token twArbColorRe, A2-L multiline style attr offset, A2-L Less @padding var):
    {
      const r58LdTree = {
        dark: { secret: { $type: "color", $value: "#111111" } },
        light: { pub: { $type: "color", $value: "#ffffff" } },
        x: { $type: "color", $value: 'light-dark(var(--x, "a)b"), {secret})' },
      };
      assert.equal(validateDtcgTokens(r58LdTree).blockingIssues.length, 0, "R58 A2-M: quoted ')' in light-dark first branch must keep dark mode hint");
      const r58ContrastTree = {
        surface: { $type: "color", bg: { $value: "#ffffff" } },
        text: { $type: "color", primary: { $value: 'light-dark(var(--a, "x)y"), #000000)' } },
      };
      assert.equal(analyzeDtcgModesAndContrast(r58ContrastTree).contrast.pairsEvaluated, 1, "R58 A2-M: quoted ')' in light-dark must still evaluate dark contrast pair");

      const r58ScanDir = join(scratch, "r58-scan");
      mkdirSync(r58ScanDir, { recursive: true });
      writeFileSync(
        join(r58ScanDir, "Tw.tsx"),
        'export const X = () => <div className="shadow-[0_2px_8px_#123456] border-[2px_solid_#ef4444] bg-[linear-gradient(90deg,#1d4ed8,#dc2626)] text-[14px] bg-[url(\'#grad\')] border-[2px_solid_var(--b)]" />;\n'
      );
      writeFileSync(join(r58ScanDir, "tw.css"), ".card { @apply shadow-[0_2px_8px_#123456]; }\n");
      writeFileSync(join(r58ScanDir, "ml.html"), '<div style="color: #1d4ed8;\n  padding: 13px;\n">Hi</div>\n');
      writeFileSync(
        join(r58ScanDir, "Less.vue"),
        '<template><div class="a">Hi</div></template>\n<style lang="less">\n.a:focus {\n  @padding: 13px;\n  @width: 100vw;\n  @outline: none;\n  @transition: all 0.2s;\n}\n</style>\n'
      );

      const twTsxRes = scanTarget(join(r58ScanDir, "Tw.tsx"));
      assert.equal(twTsxRes.drift.tailwind.arbitraryColors, 3, "R58 A2-M: multi-token Tailwind arbitrary colors must all be flagged");
      assert.equal(twTsxRes.drift.hardcodedColorHits, 0, "R58 A2-M: multi-token Tailwind arbitrary colors must not double-count as CSS hardcodedColorHits");

      const twCssRes = scanTarget(join(r58ScanDir, "tw.css"));
      assert.equal(twCssRes.drift.tailwind.arbitraryColors, 1, "R58 A2-M: CSS @apply multi-token shadow-[#123456] must flag once");
      assert.equal(twCssRes.drift.hardcodedColorHits, 0, "R58 A2-M: @apply shadow-[..._#123456] must not double-count in hardcodedColorHits");

      const mlRes = scanTarget(join(r58ScanDir, "ml.html")).ciFindings.active.map((f) => `${f.ruleId}@${f.line}`);
      assert.deepEqual(mlRes, ["dsaf/hardcoded-color@1", "dsaf/off-grid-spacing@2"], "R58 A2-L: multiline style attr must report off-grid-spacing on line 2");

      const lessRes = scanTarget(join(r58ScanDir, "Less.vue")).ciFindings.active;
      assert.equal(lessRes.length, 0, "R58 A2-L: Less @padding variable definition must not trigger off-grid-spacing");
    }
  });

  section("r59", () => {
    // R59 #4 (group with child named 'value' across merge), #5 ($extensions['com.figma.modes']), #7 (partial-var color-mix):
    {
      const r59ValGroupDir = join(scratch, "r59-value-child-group");
      mkdirSync(r59ValGroupDir, { recursive: true });
      writeFileSync(
        join(r59ValGroupDir, "base.tokens.json"),
        JSON.stringify({ color: { $type: "color", metric: { value: { $value: "#ff0000" }, delta: { $value: "#00ff00" } } } })
      );
      writeFileSync(
        join(r59ValGroupDir, "ext.tokens.json"),
        JSON.stringify({ color: { metric: { gamma: { $value: "#0000ff" } } } })
      );
      const r59ValGroupRes = scanTarget(r59ValGroupDir);
      assert.equal(r59ValGroupRes.dtcg.tokenCount, 3, "R59 #4: all 3 tokens under metric group must be counted");
      assert.equal(r59ValGroupRes.dtcg.typedCount, 2, "R59 #4: metric group with 'value' child must inherit $type='color' for value and delta across merge");
      assert.deepEqual(
        r59ValGroupRes.dtcg.missingTypeIssues.map((i) => i.path),
        ["color.metric.gamma"],
        "R59 #4: only untyped gamma from ext.tokens.json may report missing_type",
      );

      const r59FigmaModesDir = join(scratch, "r59-com-figma-modes");
      mkdirSync(r59FigmaModesDir, { recursive: true });
      writeFileSync(
        join(r59FigmaModesDir, "tokens.tokens.json"),
        JSON.stringify({
          color: {
            $type: "color",
            surface: { $value: "#ffffff", $extensions: { "com.figma.modes": { dark: "#0f172a" } } },
            text: { $value: "#111111", $extensions: { "com.figma.modes": { dark: "#1e293b" } } },
          },
        })
      );
      const r59ModesRes = scanTarget(r59FigmaModesDir);
      assert.equal(r59ModesRes.dtcgModes.parity.hasModes, true, "R59 #5: $extensions['com.figma.modes'] must enable mode parity");
      assert.equal(r59ModesRes.dtcgModes.parity.darkCount, 2, "R59 #5: dark mode count must be 2");
      assert.ok(r59ModesRes.dtcgModes.contrast.wcagFailures > 0, "R59 #5: low-contrast dark mode pair must fail WCAG check");

      const r59MixDir = join(scratch, "r59-partial-var-colormix");
      mkdirSync(r59MixDir, { recursive: true });
      writeFileSync(join(r59MixDir, "x.css"), ':root { --a: #1d4ed8; }\n.x { color: color-mix(in srgb, var(--a) 50%, oklch(0.6 0.2 30)); }\n');
      writeFileSync(join(r59MixDir, "X.tsx"), '<div className="text-[color-mix(in_srgb,var(--a),oklch(0.6_0.2_30))]" />\n');
      writeFileSync(join(r59MixDir, "Ok.tsx"), '<div className="border-[color-mix(in_srgb,var(--a),transparent)]" />\n');
      writeFileSync(join(r59MixDir, "ok.css"), ':root { --a: #1d4ed8; }\n.ok { color: color-mix(in srgb, var(--a), transparent); }\n');
      const r59MixActive = scanTarget(r59MixDir).ciFindings.active.filter((f) => f.tier === "reflex");
      assert.equal(r59MixActive.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 1, "R59 #7: CSS partial-var color-mix must emit 1 hardcoded-color");
      assert.equal(r59MixActive.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length, 1, "R59 #7: TW partial-var color-mix must emit 1 tailwind-arbitrary");
      assert.equal(r59MixActive.length, 2, "R59 #7: tokenized Ok.tsx/ok.css must stay clean");
    }
  });

  section("r60", () => {
    // R60 #3 (<style jsx>), #4 (legacy value: { value, unit }), #9 (.css --icon-hint: <svg>), #10 (var-alpha color fns):
    {
      const r60DimDir = join(scratch, "r60-dim-obj");
      mkdirSync(r60DimDir, { recursive: true });
      writeFileSync(
        join(r60DimDir, "sd.tokens.json"),
        JSON.stringify({
          spacing: {
            sm: { type: "dimension", value: "8px" },
            md: { type: "dimension", value: { value: 16, unit: "px" } },
          },
          comp: { pad: { type: "dimension", value: "{spacing.md}" } },
        })
      );
      const r60DimRes = scanTarget(r60DimDir);
      assert.equal(r60DimRes.dtcg.tokenCount, 3, "R60 #4: dimension { value, unit } leaf and alias must total 3 tokens");
      assert.equal(r60DimRes.dtcg.blockingIssues.length, 0, "R60 #4: {spacing.md} alias to { value, unit } leaf must resolve");
      assert.equal(r60DimRes.ciFindings.counts.floor, 0, "R60 #4: zero dsaf/dtcg-unresolved-ref Floor findings expected");
      assert.equal(r60DimRes.dtcg.valueIssues.length, 0, "R60 #4: a legacy-only (Style Dictionary) file is not a mixed DTCG file");

      // DTCG value validation (dsaf/dtcg-invalid-color, -invalid-dimension, -type-mismatch, -missing-type, -legacy-key):
      // one finding per defect, both value syntaxes clean when well-formed.
      const dvDir = join(scratch, "dtcg-value-validation");
      mkdirSync(dvDir, { recursive: true });
      writeFileSync(
        join(dvDir, "tokens.json"),
        JSON.stringify({
          color: {
            $type: "color",
            blue: { 600: { $value: "#1d4ed8" }, bad: { $value: "#1d4ed" } },
            obj: { $value: { colorSpace: "srgb", components: [0.11, 0.31, 0.85], alpha: 1, hex: "#1d4ed8" } },
            badObj: { $value: { colorSpace: "cmyk", components: [0, 0, 0] } },
            legacy: { value: "#1d4ed8", type: "color" },
          },
          space: {
            $type: "dimension",
            zero: { $value: 0 },
            px: { $value: "16px" },
            obj: { $value: { value: 1, unit: "rem" } },
            sm: { $value: "sixteen" },
            badUnit: { $value: { value: 16, unit: "em" } },
            md: { $value: "{color.blue.600}" },
            lg: { $value: "{space.obj}" },
          },
          untyped: { $value: "#ffffff" },
        })
      );
      const dvRes = scanTarget(dvDir);
      const dvIds = (id) => dvRes.ciFindings.active.filter((f) => f.ruleId === id).map((f) => f.message);
      assert.equal(dvIds("dsaf/dtcg-invalid-color").length, 2, `DTCG value: 5-digit hex + unknown colorSpace: ${JSON.stringify(dvIds("dsaf/dtcg-invalid-color"))}`);
      assert.match(dvIds("dsaf/dtcg-invalid-color").join("\n"), /'color\.blue\.bad': "#1d4ed" \(5-digit hex/);
      assert.equal(dvIds("dsaf/dtcg-invalid-dimension").length, 2, `DTCG value: "sixteen" + unit em: ${JSON.stringify(dvIds("dsaf/dtcg-invalid-dimension"))}`);
      assert.deepEqual(dvIds("dsaf/dtcg-type-mismatch").length, 1);
      assert.match(dvIds("dsaf/dtcg-type-mismatch")[0], /'space\.md'.*'dimension'.*\{color\.blue\.600\}.*'color'/);
      assert.equal(dvIds("dsaf/dtcg-missing-type").length, 1);
      assert.match(dvIds("dsaf/dtcg-missing-type")[0], /'untyped'/);
      assert.equal(dvIds("dsaf/dtcg-legacy-key").length, 1);
      assert.match(dvIds("dsaf/dtcg-legacy-key")[0], /'color\.legacy'.*"value", "type"/);
      assert.equal(dvRes.dtcg.blockingIssues.length, 0, "DTCG value issues must not leak into blockingIssues");
      assert.equal(dtcgColorValueProblem("rgb(300 0 0)") !== null, true, "rgb() channel above 255 is invalid");
      assert.equal(dtcgColorValueProblem("#12") !== null && dtcgColorValueProblem("#ggg") !== null && dtcgColorValueProblem("") !== null, true);
      assert.equal(dtcgColorValueProblem({ colorSpace: "srgb", components: [1, 1] }) !== null, true, "2 components are invalid");
      assert.equal(dtcgColorValueProblem({ colorSpace: "srgb", components: [1, "x", 1] }) !== null, true, "non-numeric component is invalid");
      assert.equal(dtcgColorValueProblem("color-mix(in srgb, {color.blue.600} 50%, white)"), null, "embedded aliases are not judged");
      assert.equal(dtcgDimensionValueProblem({ value: "16", unit: "px" }) !== null, true, "string dimension value is invalid");

      // dsaf/dtcg-invalid-font-weight, -invalid-composite, -invalid-name: one finding per token or key, on the line of
      // the offending $value or key; aliases that resolve to the expected $type are clean, unresolved ones are left to
      // dsaf/dtcg-unresolved-ref, and a bad typography fontWeight is reported once (as a font weight, not a composite).
      assert.equal(dtcgFontWeightValueProblem(1), null);
      assert.equal(dtcgFontWeightValueProblem(1000), null);
      assert.notEqual(dtcgFontWeightValueProblem(0), null, "0 is outside 1-1000");
      assert.notEqual(dtcgFontWeightValueProblem(1200), null, "1200 is outside 1-1000");
      assert.notEqual(dtcgFontWeightValueProblem("Bold"), null, "keywords are case-sensitive");
      assert.notEqual(dtcgFontWeightValueProblem("600"), null, "a numeric string is not a font weight");
      for (const kw of ["thin", "hairline", "extra-light", "ultra-light", "light", "normal", "regular", "book", "medium", "semi-bold", "demi-bold", "bold", "extra-bold", "ultra-bold", "black", "heavy", "extra-black", "ultra-black"]) {
        assert.equal(dtcgFontWeightValueProblem(kw), null, `DTCG keyword ${kw} is a font weight`);
      }
      const nameIssues = dtcgNameIssues({
        $schema: "x",
        $themes: [],
        $extensions: { "a.b": { $c: 1 } },
        g: { $type: "color", $comment: "x", "a.b": { $value: "#fff" }, "x_1-2": { $value: "#000", $desc: "d", type: "color" }, r: { $root: { $value: "#111", $nope: 1 } } },
        "{h}": { $value: 1 },
      });
      assert.deepEqual(
        nameIssues.map((i) => i.segs.join("/")),
        ["g/$comment", "g/a.b", "g/x_1-2/$desc", "g/r/$root/$nope", "{h}"],
        `dtcgNameIssues: ${JSON.stringify(nameIssues)}`
      );
      const lineOf = jsonKeyLineIndex('{\n  "a": {\n    "b\\"c": 1,\n    "d": [ { "e": 2 } ]\n  }\n}');
      assert.equal(lineOf(["a"]), 2);
      assert.equal(lineOf(["a", 'b"c']), 3);
      assert.equal(lineOf(["a", "d", "0", "e"]), 4);
      assert.equal(lineOf(["nope"]), null);
      // A repeated key: JSON.parse keeps the last occurrence, so the line index must point there, not at the first.
      const dupLineOf = jsonKeyLineIndex('{\n  "b": { "x": 1 },\n  "c": 2,\n  "b": { "y": 3 }\n}');
      assert.equal(dupLineOf(["b"]), 4, "a duplicate key must resolve to its last occurrence");
      assert.equal(dupLineOf(["b", "y"]), 4);
      assert.equal(dupLineOf(["b", "x"]), null, "children of an overridden duplicate key must be dropped");
      {
        // Deep nesting: linear time and memory, and keys past the depth cap get no line (callers fall back to line 1).
        const depth = 20000;
        const started = Date.now();
        const deepLineOf = jsonKeyLineIndex(`{"t":{"$value":"#fff","$type":"color"},\n"a":${'{"a":'.repeat(depth)}1${"}".repeat(depth)}}`);
        assert.ok(Date.now() - started < budgetMs(1000), "jsonKeyLineIndex must stay linear on 20,000 nested objects");
        assert.equal(deepLineOf(["t", "$value"]), 1);
        assert.equal(deepLineOf(Array(100).fill("a")), 2, "a key above the depth cap keeps its line");
        assert.equal(deepLineOf(Array(1000).fill("a")), null, "a key below the depth cap gets no line");
      }
      const dcDir = join(scratch, "dtcg-composite-validation");
      mkdirSync(dcDir, { recursive: true });
      writeFileSync(
        join(dcDir, "tokens.json"),
        JSON.stringify(
          {
            color: { $type: "color", ink: { $value: "#0f172a" } },
            size: { $type: "dimension", sm: { $value: "1px" } },
            weight: { $type: "fontWeight", ok: { $value: 1000 }, min: { $value: 1 }, heavy: { $value: 1200 }, fat: { $value: "fat" }, kw: { $value: "semi-bold" } },
            shadow: {
              $type: "shadow",
              ok: { $value: { color: "{color.ink}", offsetX: "0px", offsetY: "{size.sm}", blur: "2px", spread: "0px" } },
              noSpread: { $value: { color: "#000", offsetX: "0px", offsetY: "1px", blur: "2px" } },
              ghost: { $value: { color: "{color.missing}", offsetX: "0px", offsetY: "1px", blur: "2px", spread: "0px" } },
            },
            border: { $type: "border", wrong: { $value: { color: "#000", width: "{color.ink}", style: "solid" } } },
            type: {
              $type: "typography",
              heavy: { $value: { fontFamily: "Inter", fontSize: "16px", fontWeight: 1200, letterSpacing: "0px", lineHeight: 1.5 } },
            },
            "bad.name": { $type: "color", $value: "#fff" },
          },
          null,
          2
        )
      );
      const dcRes = scanTarget(dcDir);
      const dcFind = (id) => dcRes.ciFindings.active.filter((f) => f.ruleId === id);
      const dcText = readFileSync(join(dcDir, "tokens.json"), "utf8").split("\n");
      const lineIdx = (needle) => dcText.findIndex((l) => l.includes(needle)) + 1;
      assert.deepEqual(
        dcFind("dsaf/dtcg-invalid-font-weight").map((f) => f.message.match(/token '([^']+)'/)[1]),
        ["weight.heavy", "weight.fat", "type.heavy"],
        `font weight findings: ${JSON.stringify(dcFind("dsaf/dtcg-invalid-font-weight"))}`
      );
      assert.equal(dcFind("dsaf/dtcg-invalid-font-weight")[0].tier, "floor");
      assert.equal(dcFind("dsaf/dtcg-invalid-font-weight")[0].line, lineIdx("1200"), "font weight finding sits on the $value line");
      assert.equal(dcFind("dsaf/dtcg-invalid-font-weight")[2].line, dcText.findIndex((l, i) => i > lineIdx('"typography"') && l.includes('"fontWeight": 1200')) + 1, "typography fontWeight finding sits on the sub-value line");
      const composites = dcFind("dsaf/dtcg-invalid-composite");
      assert.deepEqual(composites.map((f) => f.message.match(/token '([^']+)'/)[1]), ["shadow.noSpread", "border.wrong"], `composite findings: ${JSON.stringify(composites)}`);
      assert.match(composites[0].message, /missing spread/);
      assert.match(composites[1].message, /width "\{color\.ink\}" points at a 'color' token, expected 'dimension'/);
      assert.equal(composites[0].line, dcText.findIndex((l, i) => i > lineIdx('"noSpread"') - 1 && l.includes('"$value"')) + 1, "composite finding sits on the $value line");
      assert.ok(dcFind("dsaf/dtcg-unresolved-ref").some((f) => /color\.missing/.test(f.message)), "unresolved sub-value alias stays dsaf/dtcg-unresolved-ref");
      const names = dcFind("dsaf/dtcg-invalid-name");
      assert.equal(names.length, 1, `name findings: ${JSON.stringify(names)}`);
      assert.equal(names[0].tier, "reflex");
      assert.equal(names[0].line, lineIdx('"bad.name"'));

      {
        // Every DTCG finding about one token carries the line of that token (its $value, or the key itself when the
        // finding is about the token as a whole), in a CRLF file, past the first lines; a $extends issue sits on the
        // $extends line and a file-mode (dark.tokens.json) token is found without the "dark." prefix the merge adds.
        const lnDir = join(scratch, "dtcg-finding-lines-crlf");
        mkdirSync(lnDir, { recursive: true });
        const filler = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`s${i}`, { $value: `${4 * (i + 1)}px` }]));
        const lnTree = {
          $description: "Every finding below sits on its own token, past the first lines, in a CRLF file.",
          filler: { $type: "dimension", ...filler },
          color: {
            $type: "color",
            bad: { $value: "#12" },
            gray: { mid: { $value: "#777777" } },
            white: { $value: "#ffffff" },
            text: { default: { $value: "{color.gray.mid}" } },
            surface: { default: { $value: "{color.white}" } },
            ghost: { $value: "{color.nowhere}" },
            loopA: { $value: "{color.loopB}" },
            loopB: { $value: "{color.loopA}" },
            status: { error: { $value: "#d32f2f" }, success: { $value: "#388e3c" } },
            legacy: { value: "#000000" },
          },
          space: { $type: "dimension", word: { $value: "sixteen" }, mis: { $value: "{color.white}" } },
          untyped: { $value: "8px" },
          derived: { $extends: "{nowhere.group}", x: { $type: "color", $value: "#000000" } },
        };
        const lnText = JSON.stringify(lnTree, null, 2).replace(/\n/g, "\r\n");
        writeFileSync(join(lnDir, "tokens.json"), lnText);
        const darkText = JSON.stringify({ color: { $type: "color", pad: { $value: "#000000" }, syntax: { punctuation: { $value: "#6b7280" } }, code: { background: { $value: "#111827" } } } }, null, 2).replace(/\n/g, "\r\n");
        writeFileSync(join(lnDir, "dark.tokens.json"), darkText);
        const lnLines = lnText.split("\r\n");
        // 1-based line of the first line holding `needle` after the line holding `after` (when given).
        const at = (needle, after, lines = lnLines) => {
          const from = after ? lines.findIndex((l) => l.includes(after)) : 0;
          return lines.findIndex((l, i) => i >= from && l.includes(needle)) + 1;
        };
        const lnRes = scanTarget(lnDir);
        const lnOf = (id, re) => lnRes.ciFindings.active.filter((f) => f.ruleId === id && f.file === "tokens.json" && (!re || re.test(f.message))).map((f) => f.line);
        const expectLines = [
          ["dsaf/dtcg-invalid-color", /color\.bad/, at('"#12"')],
          ["dsaf/dtcg-unresolved-ref", /color\.ghost/, at('"{color.nowhere}"')],
          ["dsaf/dtcg-unresolved-ref", /unresolved_extends/, at('"$extends"')],
          ["dsaf/dtcg-circular-ref", /loop/, at('"{color.loopA}"')],
          ["dsaf/dtcg-missing-type", /'untyped'/, at('"untyped"')],
          ["dsaf/dtcg-legacy-key", /color\.legacy/, at('"value": "#000000"')],
          ["dsaf/dtcg-invalid-dimension", /space\.word/, at('"sixteen"')],
          ["dsaf/dtcg-type-mismatch", /space\.mis/, at('"$value"', '"mis"')],
          ["dsaf/dtcg-contrast-fail", /color\.text\.default on color\.surface\.default/, at('"{color.gray.mid}"')],
          ["dsaf/token-cvd-indistinct", /color\.status\.error/, at('"#d32f2f"')],
        ];
        for (const [id, re, want] of expectLines) {
          assert.ok(want > 20, `${id}: the fixture puts the token past the first lines (${want})`);
          const got = lnOf(id, re);
          assert.ok(got.length > 0 && got.every((l) => l === want), `${id} ${re}: lines ${JSON.stringify(got)}, expected ${want}`);
        }
        const syn = lnRes.ciFindings.active.filter((f) => f.ruleId === "dsaf/token-syntax-contrast");
        assert.deepEqual(syn.map((f) => `${f.file}:${f.line}`), [`dark.tokens.json:${at('"#6b7280"', null, darkText.split("\r\n"))}`], "a file-mode token is found without its merged dark. prefix");
        const cvdMsg = lnRes.ciFindings.active.find((f) => f.ruleId === "dsaf/token-cvd-indistinct").message;
        assert.match(cvdMsg, /'color\.status\.error' \(#d32f2f\) and 'color\.status\.success' \(#388e3c\)/, "the CVD message names both colours");
        assert.match(cvdMsg, /simulation of (?:protanopia|deuteranopia) \(red-green colour blindness[^)]*\), their colour difference is ΔE=\d+(?:\.\d+)?, below the 8 that status colours need/, cvdMsg);
        assert.match(cvdMsg, /never rely on colour alone \(an icon or a text label\)/, cvdMsg);
        // A token inherited through $extends has no key of its own: it is reported on the key of the extending group.
        const extDir = join(scratch, "dtcg-finding-lines-extends");
        mkdirSync(extDir, { recursive: true });
        const extLines = ["{", '  "base": {', '    "$type": "color",', '    "bad": { "$value": "#12" }', "  },", '  "derived": {', '    "$extends": "{base}"', "  }", "}"];
        writeFileSync(join(extDir, "tokens.json"), extLines.join("\n"));
        assert.deepEqual(
          scanTarget(extDir).ciFindings.active.filter((f) => f.ruleId === "dsaf/dtcg-invalid-color").map((f) => `${f.message.match(/token '([^']+)'/)[1]}:${f.line}`),
          ["base.bad:4", "derived.bad:6"]
        );
      }

      const r60JsxStyleDir = join(scratch, "r60-style-jsx");
      mkdirSync(r60JsxStyleDir, { recursive: true });
      writeFileSync(
        join(r60JsxStyleDir, "Hero.tsx"),
        [
          "export function Hero() {",
          "  return (",
          "    <div>",
          "      <style jsx>{`",
          "        /* .dead { transition: all 200ms; outline: none; color: red !important; } */",
          "        /* dsaf-ignore dsaf/important-override -- intentional styled-jsx override */",
          "        .btn { color: var(--brand) !important; }",
          "      `}</style>",
          "    </div>",
          "  );",
          "}",
        ].join("\n") + "\n"
      );
      const r60JsxRes = scanTarget(r60JsxStyleDir);
      assert.equal(r60JsxRes.ciFindings.active.length, 0, "R60 #3: <style jsx> comment must be stripped and dsaf-ignore waiver honored");
      assert.equal(r60JsxRes.ciFindings.counts.waived, 1, "R60 #3: 1 waived important-override inside <style jsx>");

      const r60CssSvgDir = join(scratch, "r60-css-svg-allowjsx");
      mkdirSync(r60CssSvgDir, { recursive: true });
      writeFileSync(
        join(r60CssSvgDir, "app.css"),
        [
          ":root { --icon-hint: <svg>; }",
          "/* .bad { transition: all 200ms; color: #ff00aa; } */",
          "/* dsaf-ignore dsaf/important-override -- intentional modal override */",
          ".btn { content: var(--icon-hint); color: var(--fg) !important; }",
        ].join("\n") + "\n"
      );
      const r60CssSvgRes = scanTarget(r60CssSvgDir);
      assert.equal(r60CssSvgRes.ciFindings.active.length, 0, "R60 #9: --icon-hint: <svg>; in CSS must not trap comments or drop waiver");
      assert.equal(r60CssSvgRes.ciFindings.counts.waived, 1);

      const r60AlphaDir = join(scratch, "r60-var-alpha-colors");
      mkdirSync(r60AlphaDir, { recursive: true });
      writeFileSync(
        join(r60AlphaDir, "bad.css"),
        [
          ".a { color: rgba(255, 0, 170, var(--alpha)); }",
          ".b { color: oklch(0.6 0.2 30 / var(--alpha)); }",
          ".c { color: rgb(from #ff00aa r g b / var(--alpha)); }",
          ".d { color: hsl(var(--primary) / 0.5); border-color: oklch(from var(--brand) l c h / 0.5); }",
        ].join("\n") + "\n"
      );
      writeFileSync(
        join(r60AlphaDir, "Bad.tsx"),
        '<div className="bg-[rgba(255,0,170,var(--alpha))] bg-[oklch(0.6_0.2_30/var(--alpha))] bg-[rgb(from_#ff00aa_r_g_b/var(--alpha))] text-[hsl(var(--primary)/0.5)]" />\n'
      );
      const r60AlphaActive = scanTarget(r60AlphaDir).ciFindings.active.filter((f) => f.tier === "reflex");
      assert.ok(
        r60AlphaActive.some((f) => f.file === "bad.css" && f.line === 1 && f.ruleId === "dsaf/hardcoded-color") &&
          r60AlphaActive.some((f) => f.file === "bad.css" && f.line === 2 && f.ruleId === "dsaf/hardcoded-color") &&
          r60AlphaActive.some((f) => f.file === "bad.css" && f.line === 3 && f.ruleId === "dsaf/hardcoded-color") &&
          !r60AlphaActive.some((f) => f.file === "bad.css" && f.line === 4),
        "R60 #10: CSS rgba/oklch/rgb-from-hex with only var(--alpha) must trigger hardcoded-color while tokenized line 4 stays clean",
      );
      const r60TwAlpha = r60AlphaActive.filter((f) => f.file === "Bad.tsx");
      assert.equal(r60TwAlpha.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length, 3, "R60 #10: TW rgba/oklch/rgb-from-hex var-alpha must emit 3 tailwind-arbitrary");
      assert.equal(r60TwAlpha.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 0);

      // R61 (#7/#10/#13/#14/#16/#17/#18/#24):
      const r61RelDir = join(scratch, "r61-rel-color");
      mkdirSync(r61RelDir, { recursive: true });
      writeFileSync(
        join(r61RelDir, "app.css"),
        ".a { color: rgb(from #ff00aa r g b / 0.5); }\n.b { color: oklch(from #1d4ed8 l c h / var(--alpha)); }\n"
      );
      const r61RelRes = scanTarget(r61RelDir);
      assert.equal(r61RelRes.drift.hardcodedColorHits, 2, "R61 #13: relative color functions enclosing hex must not double-count");
      assert.equal(r61RelRes.ciFindings.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 2);

      const r61CssInJsDir = join(scratch, "r61-styled-generics");
      mkdirSync(r61CssInJsDir, { recursive: true });
      writeFileSync(
        join(r61CssInJsDir, "Comp.tsx"),
        [
          "const A = styled<Props>(Btn)`",
          "  --local-bg: #ffffff;",
          "  #feed { display: grid; }",
          "  padding: 13px;",
          "`;",
          "const B = styled<Props>.div({ padding: 17 });",
          "const C = styled<Props>(Btn)({ margin: 11 });",
          'const D = styled["div"]({ gap: 15 });',
          'export const Card = () => <div sx={{ padding: 13 }} css={{ margin: 17 }} style={{ ["--tok" as string]: "#112233", [`--tok2`]: "#445566" }} />;',
        ].join("\n") + "\n"
      );
      const r61StyledRes = scanTarget(r61CssInJsDir);
      assert.equal(r61StyledRes.drift.definedCssVariables, 3, "R61 #14/#10: styled<Props>(Btn) --local-bg plus computed/template --tok/--tok2 keys must count");
      assert.equal(r61StyledRes.drift.offGridSpacingHits, 6, "R61 #14/#18: 4 styled spacing + sx + css={{ margin: 17 }} must total 6");
      assert.equal(r61StyledRes.drift.hardcodedColorHits, 0, "R61 #14/#10: #feed in styled<Props>(Btn) and computed --tok/--tok2 must not FP");

      const r61PrimDir = join(scratch, "r61-prim-leak");
      mkdirSync(r61PrimDir, { recursive: true });
      writeFileSync(
        join(r61PrimDir, "tokens.css"),
        ":root {\n  --blue-500: #1d4ed8;\n  --brand: var(--blue-500);\n}\n.btn { color: var(--brand); }\n"
      );
      assert.deepEqual(scanTarget(r61PrimDir).drift.primitiveLeakVariables, [], "R61 #16: semantic alias --brand referencing --blue-500 in :root must not leak");
      writeFileSync(join(r61PrimDir, "btn.css"), ".raw { color: var(--blue-500); }\n");
      assert.deepEqual(scanTarget(r61PrimDir).drift.primitiveLeakVariables, ["--blue-500"], "R61 #16: direct component consumption of --blue-500 must still report");

      const r61TwSvgDir = join(scratch, "r61-tw-shadows-svg");
      mkdirSync(r61TwSvgDir, { recursive: true });
      writeFileSync(
        join(r61TwSvgDir, "Shadows.tsx"),
        [
          'export const S = () => <svg className="shadow-[#111111] drop-shadow-[#222222] inset-shadow-[#ff00aa] text-shadow-[#00ff00]"><foreignObject><div className="bg-[#112233]" /></foreignObject></svg>;',
        ].join("\n") + "\n"
      );
      const r61ShadRes = scanTarget(r61TwSvgDir);
      assert.equal(r61ShadRes.drift.tailwind.arbitraryColors, 5, "R61 #17/#7: inset-shadow/text-shadow and <svg>/<foreignObject> TW colors must count");
      assert.equal(r61ShadRes.drift.hardcodedColorHits, 0);

      const r61LdDir = join(scratch, "r61-ld-var-fb");
      mkdirSync(r61LdDir, { recursive: true });
      writeFileSync(join(r61LdDir, "ld.css"), ".c { color: light-dark(var(--light, rgb(255, 255, 255)), var(--dark, rgb(0, 0, 0))); }\n");
      assert.equal(scanTarget(r61LdDir).drift.hardcodedColorHits, 0, "R61 #24: light-dark var() fallbacks must not emit hardcoded-color");

      // R62 #9 & #10: srgb [2, 2, 2] integer 0..255 scaling + $root DTCG directory discovery
      assert.deepEqual(
        resolveColorRgba({ colorSpace: "srgb", components: [2, 2, 2] }),
        [2, 2, 2, 1],
        "R62 #10: integer [2, 2, 2] in srgb must resolve as 0..255 near-black, not #ffffff"
      );
      assert.deepEqual(
        resolveColorRgba({ colorSpace: "srgb", components: [1, 1, 1] }),
        [255, 255, 255, 1],
        "R62 #10: [1, 1, 1] in srgb must still resolve as 0..1 white"
      );
      assert.deepEqual(
        resolveColorRgba({ colorSpace: "srgb", components: [1.5, 0.2, 0.1] }),
        [255, 51, 26, 1],
        "R62 #10: fractional [1.5, 0.2, 0.1] in srgb must scale in 0..1 space"
      );
      const r62RootDir = join(scratch, "r62-root-dtcg-dir");
      mkdirSync(r62RootDir, { recursive: true });
      writeFileSync(
        join(r62RootDir, "tokens.json"),
        JSON.stringify({ button: { primary: { $root: { $type: "color", $value: "#0055aa" } } } })
      );
      const r62RootAudit = scanTarget(r62RootDir);
      assert.equal(r62RootAudit.filesScanned.tokenJson, 1, "R62 #9: scanTarget directory scan must discover $root-only DTCG file");
      assert.equal(r62RootAudit.dtcg.tokenCount, 1, "R62 #9: scanTarget directory scan must audit $root-only DTCG tokens");
    }
  });

  section("r63", () => {
    // R63 #7 ($root + value sibling, singleValueGroup.value.$root, metric.value.$ref), #9 (direct tokens/ root dir), #11 (findTokenOrigin i=segs.length):
    {
      const r63ShapesDir = join(scratch, "r63-shapes");
      mkdirSync(r63ShapesDir, { recursive: true });
      writeFileSync(
        join(r63ShapesDir, "tokens.json"),
        JSON.stringify({
          palette: { brand: { $type: "color", $value: "#1d4ed8" } },
          card: { value: 12, primary: { $root: { $type: "color", $value: "#2563eb" } } },
          singleValueGroup: { value: { $root: { $type: "color", $value: "#0f172a" } } },
          metric: { value: { $ref: "#/palette/brand/$value" } },
        })
      );
      const r63ShapesRes = scanTarget(r63ShapesDir);
      assert.equal(r63ShapesRes.dtcg.tokenCount, 4, "R63 #7: card.primary.$root, singleValueGroup.value.$root, and metric.value.$ref must all count");
      assert.equal(r63ShapesRes.dtcg.aliasCount, 1, "R63 #7: metric.value.$ref must resolve as alias");
      assert.equal(r63ShapesRes.dtcg.blockingIssues.length, 0);

      const r63TokRoot = join(scratch, "r63-dir", "tokens");
      mkdirSync(r63TokRoot, { recursive: true });
      writeFileSync(join(r63TokRoot, "colors.json"), JSON.stringify({ color: { brand: { $type: "color", $value: "#1d4ed8" } } }));
      const r63DirRes = scanTarget(r63TokRoot);
      assert.equal(r63DirRes.filesScanned.tokenJson, 1, "R63 #9: direct tokens/ target must discover plain colors.json");
      assert.equal(r63DirRes.dtcg.tokenCount, 1);

      const r63OriginDir = join(scratch, "r63-origin");
      mkdirSync(r63OriginDir, { recursive: true });
      writeFileSync(
        join(r63OriginDir, "base.tokens.json"),
        JSON.stringify({ card: { $root: { $type: "color", $value: "#ffffff" }, border: { $type: "color", $value: "#cccccc" } } })
      );
      writeFileSync(
        join(r63OriginDir, "dark.tokens.json"),
        JSON.stringify({ dark: { card: { $extends: "{card}", $root: { $value: "#111111" }, border: { $value: "#333333" } } } })
      );
      const r63OriginRes = scanTarget(r63OriginDir);
      const darkReport = (r63OriginRes.dtcgFiles || []).find((f) => f.file === "dark.tokens.json");
      assert.ok(darkReport, "R63 #11: dark.tokens.json report must exist");
      assert.equal(darkReport.tokenCount, 2, "R63 #11: $extends-inherited $root token dark.card must attribute to dark.tokens.json");

      // R64 #6 ($extends must prefer target base $type over enclosing group $type, falling back lexical only when base lacks $type):
      const r64ExtDir = join(scratch, "r64-extends-type-order");
      mkdirSync(r64ExtDir, { recursive: true });
      writeFileSync(
        join(r64ExtDir, "tokens.tokens.json"),
        JSON.stringify({
          $type: "fontWeight",
          palette: { $type: "color", base: { fallback: { $value: "#888888" } } },
          surface: { $extends: "{palette.base}", light: { $value: "#ffffff" }, dark: { $value: "#000000" } },
        })
      );
      const r64ExtRes = scanTarget(r64ExtDir);
      assert.equal(r64ExtRes.dtcgModes.parity.hasModes, true, "R64 #6: surface modes under $extends color group must activate mode parity");
      assert.equal(r64ExtRes.dtcgModes.parity.lightCount, 1);
      assert.equal(r64ExtRes.dtcgModes.parity.darkCount, 1);
      assert.equal(r64ExtRes.dtcg.missingTypeIssues.length, 0);

      const r64CrossDir = join(scratch, "r64-cross-extends-fallback");
      mkdirSync(r64CrossDir, { recursive: true });
      writeFileSync(
        join(r64CrossDir, "01-base.tokens.json"),
        JSON.stringify({ base: { sm: { $value: 4 } } })
      );
      writeFileSync(
        join(r64CrossDir, "02-scale.tokens.json"),
        JSON.stringify({ $type: "dimension", spacing: { $extends: "{base}", md: { $value: 8 } } })
      );
      const r64CrossRes = scanTarget(r64CrossDir);
      assert.equal(r64CrossRes.dtcg.tokenCount, 3, "R64 #6: cross-file $extends fallback expected 3 tokens");
      assert.equal(r64CrossRes.dtcg.typedCount, 2, "R64 #6: spacing.sm and spacing.md must fall back to 02-scale $type='dimension'");
      assert.deepEqual(
        r64CrossRes.dtcg.missingTypeIssues.map((i) => i.path),
        ["base.sm"],
        "R64 #6: only untyped source token base.sm should report missing_type"
      );
    }
  });

  section("r65", () => {
    // Round 65 (#4 @supports vs @container/@include, #9 JSON pointer sub-path exactness, #13 custom modes parity & contrast)
    {
      const r65CssSupDir = join(scratch, "r65-css-sup");
      mkdirSync(r65CssSupDir, { recursive: true });
      writeFileSync(join(r65CssSupDir, "ok.css"), "@supports (color: #ff00aa) { .a { color: var(--fg); } }\n");
      assert.equal(scanTarget(r65CssSupDir).drift.hardcodedColorHits, 0, "R65 #4: @supports color prelude must stay clean");

      const r65CssBadDir = join(scratch, "r65-css-bad");
      mkdirSync(r65CssBadDir, { recursive: true });
      writeFileSync(
        join(r65CssBadDir, "bad.scss"),
        "@container style(color: #ff00aa) { .a { color: var(--fg); } }\n@include chip(#ff00aa) { color: var(--fg); }\n"
      );
      assert.ok(
        scanTarget(r65CssBadDir).drift.hardcodedColorHits >= 2,
        "R65 #4: @container style() and @include block preludes with hex colors must be flagged"
      );

      const r65PtrContrast = analyzeDtcgModesAndContrast({
        palette: {
          accent: { $type: "color", $value: "#ffffff", $extensions: { modes: { dark: "#000000" } } },
        },
        surface: {
          bg: { $type: "color", $ref: "#/palette/accent/$extensions/modes/dark" },
          badPtr: { $type: "color", $ref: "#/palette/accent/$extensions/modes/missing" },
        },
        text: {
          fg: { $type: "color", $value: "#ffffff" },
        },
      });
      const r65BgPairs = r65PtrContrast.contrast.samplePairs.filter((p) => p.bg === "surface.bg");
      assert.equal(
        r65BgPairs.length,
        2,
        "R65 #9: valid JSON pointer to $extensions.modes.dark must evaluate in light and dark modes"
      );
      assert.ok(
        r65BgPairs.every((p) => p.wcagRatio === 21),
        "R65 #9: resolved pointer must equal #000000 against #ffffff (21:1)"
      );
      assert.equal(
        r65PtrContrast.contrast.samplePairs.filter((p) => p.bg === "surface.badPtr").length,
        0,
        "R65 #9: missing pointer sub-path must return null rather than falling back to base #ffffff"
      );

      const r65CustomModes = analyzeDtcgModesAndContrast({
        surface: {
          bg: { $type: "color", $value: "#ffffff", $extensions: { modes: { dark: "#0f172a", "high-contrast": "#000000" } } },
          panel: { $type: "color", $value: "{surface.bg}" },
        },
        text: {
          primary: { $type: "color", $value: "#111827", $extensions: { modes: { dark: "#f8fafc", "high-contrast": "#ffffff" } } },
          subtle: { $type: "color", $value: "#334155", $extensions: { modes: { dark: "#cbd5e1" } } },
        },
      });
      assert.equal(r65CustomModes.parity.hasModes, true);
      assert.ok(Array.isArray(r65CustomModes.parity.customModes), "R65 #13: customModes parity report must exist");
      const hcMeta = r65CustomModes.parity.customModes.find((m) => m.mode === "high-contrast");
      assert.ok(hcMeta, "R65 #13: high-contrast custom mode must be tracked");
      assert.ok(hcMeta.missing.includes("text.subtle"), "R65 #13: token lacking high-contrast override must appear in missing");
      assert.ok(
        r65CustomModes.contrast.failingPairs.some((p) => p.mode === "high-contrast" && p.fg === "text.subtle" && p.bg === "surface.panel"),
        "R65 #13: high-contrast contrast failure through transitive alias must be detected"
      );
    }
  });

  section("r66", () => {
    // Round 66 (#11 hwb neutral gray precision, #12 split-file $extensions/modes pointers, #2/#3/#5 url & text-shadow parity)
    {
      assert.deepEqual(wideColorInSrgbGamutToRgba("hwb", 0, 50, 50, 1), [128, 128, 128, 1], "R66 #11: hwb(0 50% 50%) must stay neutral [128,128,128]");
      assert.deepEqual(wideColorInSrgbGamutToRgba("hwb", 0, 90, 10, 1), [230, 230, 230, 1], "R66 #11: hwb(0 90% 10%) must stay neutral [230,230,230]");
      assert.equal(wideColorInSrgbGamutToRgba("hwb", 0, -20, 0, 1), null, "R66 #11: out-of-gamut hwb must still return null");

      const r66SplitDir = join(scratch, "r66-split-ext");
      mkdirSync(r66SplitDir, { recursive: true });
      writeFileSync(
        join(r66SplitDir, "light.tokens.json"),
        JSON.stringify({
          color: {
            brand: { $type: "color", $value: "#1d4ed8", $extensions: { modes: { hc: "#0000ff" } } },
            hcAlias: { $type: "color", $ref: "#/color/brand/$extensions/modes/hc" },
          },
        })
      );
      writeFileSync(
        join(r66SplitDir, "dark.tokens.json"),
        JSON.stringify({
          color: {
            brand: { $type: "color", $value: "#60a5fa", $extensions: { modes: { hc: "#93c5fd" } } },
            onHc: { $type: "color", $ref: "#/color/brand/$extensions/modes/hc" },
          },
        })
      );
      const r66SplitScan = scanTarget(r66SplitDir);
      assert.equal(r66SplitScan.dtcg.blockingIssues.length, 0, "R66 #12: split-file $extensions/modes pointers must resolve without unresolved_reference");
      assert.equal(r66SplitScan.dtcg.missingTypeIssues.length, 0, "R66 #12: split-file $extensions/modes pointers must inherit type cleanly");

      const r66ParityDir = join(scratch, "r66-parity");
      mkdirSync(r66ParityDir, { recursive: true });
      writeFileSync(join(r66ParityDir, "url.css"), ".a { background: url(/img?c=rgb(1,2,3)&fb=#ff00aa); }\n");
      writeFileSync(join(r66ParityDir, "tw.tsx"), 'export const A = () => <div className="bg-[url(/img?c=rgb(1,2,3)_#ff00aa)] [text-shadow:0_2px_4px_#ff00aa]" />;\n');
      const r66ParityScan = scanTarget(r66ParityDir);
      assert.equal(r66ParityScan.drift.hardcodedColorHits, 0, "R66 parity: url() with nested parens must not leak #ff00aa");
      assert.equal(r66ParityScan.drift.tailwind.arbitraryColors, 1, "R66 parity: [text-shadow:...] flagged while url(rgb()) TW arbitrary skipped");
    }
  });

  section("r67", () => {
    // Round 67 (#6 unquoted url() without # & quoted url() inside inline style, #1 escaped content-[...] parity)
    {
      const r67Dir = join(scratch, "r67-url-clean");
      mkdirSync(r67Dir, { recursive: true });
      writeFileSync(join(r67Dir, "og.css"), "body { background-image: url(/api/og?c=rgb(1,2,3)); }\n");
      writeFileSync(join(r67Dir, "inline.html"), '<div style="background: url(#ff00aa); mask-image: url(/api?c=rgb(1,2,3))"></div>\n');
      writeFileSync(join(r67Dir, "inline.tsx"), 'export const A = () => <div style={{ maskImage: "url(#ff00aa)", backgroundImage: "url(/api?c=rgb(1,2,3))" }} />;\n');
      writeFileSync(join(r67Dir, "escTw.tsx"), 'export const B = () => <div className={"before:content-[\\"[1] bg-[#ff00aa]\\"]"} />;\n');
      const r67CleanScan = scanTarget(r67Dir);
      assert.equal(r67CleanScan.drift.hardcodedColorHits, 0, "R67 #6: url() without # and quoted url() inside inline style must stay clean");
      assert.equal(r67CleanScan.drift.tailwind.arbitraryColors, 0, "R67 #1 parity: escaped quotes inside TW content-[...] must stay clean");

      const r67RealDir = join(scratch, "r67-url-real");
      mkdirSync(r67RealDir, { recursive: true });
      writeFileSync(join(r67RealDir, "real.tsx"), 'export const R = () => <div style={{ color: "#ff00aa" }} />;\n');
      const r67RealScan = scanTarget(r67RealDir);
      assert.equal(r67RealScan.drift.hardcodedColorHits, 1, "R67 #6: real inline style hardcoded color must still report");
    }
  });

  section("r68", () => {
    // Round 68 (#6 CSS Color 4 negative whiteness/blackness hwb() precision, #3 symlink exclusion parity, #4 url(!important) parity)
    {
      assert.deepEqual(
        parseCssColorToRgba("hwb(30 -20% 50%)"),
        [127, 38, 0, 1],
        "R68 #6: hwb(30 -20% 50%) must not prematurely clamp negative whiteness"
      );
      assert.deepEqual(
        parseCssColorToRgba("hwb(30 50% -30%)"),
        [255, 230, 128, 1],
        "R68 #6: hwb(30 50% -30%) must not prematurely clamp negative blackness"
      );
      assert.deepEqual(
        parseCssColorToRgba("color-mix(in srgb, hwb(0 -20% 0%) 50%, rgb(50% 50% 50%))"),
        [191, 38, 38, 1],
        "R68 #6: color-mix with negative-whiteness hwb() must interpolate unclipped channel"
      );
      assert.deepEqual(
        parseCssColorToRgba("color-mix(in srgb, hwb(0 -20% -20%) 50%, rgb(50% 50% 50%))"),
        [217, 38, 38, 1],
        "R68 #6: color-mix with negative whiteness and blackness hwb() must resolve [217,38,38,1]"
      );

      const r68Dir = join(scratch, "r68-parity");
      mkdirSync(join(r68Dir, "node_modules/pkg"), { recursive: true });
      mkdirSync(join(r68Dir, "src"), { recursive: true });
      writeFileSync(join(r68Dir, "node_modules/pkg/ui.css"), ".bad { color: #ff00aa !important; }\n");
      const r68SymOk = trySymlink(resolve(join(r68Dir, "node_modules/pkg")), join(r68Dir, "src/vendor-link"), "dir");
      writeFileSync(join(r68Dir, "src/ok.css"), ".a { background: url(/img?x=!important); }\n");
      writeFileSync(join(r68Dir, "src/ok.tsx"), 'export const A = () => <div style={{ background: "url(/img?x=!important)" }} />;\n');
      const r68Scan = scanTarget(r68Dir);
      if (r68SymOk) assert.equal(r68Scan.filesScanned.uiAndStyle, 2, "R68 #3 parity: internal symlink into node_modules must be excluded");
      assert.equal(r68Scan.drift.hardcodedColorHits, 0);
      assert.equal(r68Scan.drift.importantOverrides, 0, "R68 #4 parity: url(/img?x=!important) must not count as importantOverride");

      // Round 69 (#6 unclipped wide-gamut CSS color expression preservation inside embedded {token} color-mix())
      const inlineWideMixRgba = parseCssColorToRgba("color-mix(in oklch, oklch(0.73 0.35 145) 60%, #222222 40%)");
      assert.ok(inlineWideMixRgba, "inline wide-gamut color-mix must parse cleanly");
      const r69TokTree = {
        color: {
          wide: { $type: "color", $value: "oklch(0.73 0.35 145)" },
          wideObj: { $type: "color", $value: { colorSpace: "oklch", components: [0.73, 0.35, 145] } },
          cyc: { $type: "color", $value: "color-mix(in oklch, {color.cyc} 50%, #000000 50%)" },
        },
        surface: {
          bg: { $type: "color", $value: "color-mix(in oklch, {color.wide} 60%, #222222 40%)" },
          bgObj: { $type: "color", $value: "color-mix(in oklch, {color.wideObj} 60%, #222222 40%)" },
        },
        text: {
          fg: { $type: "color", $value: "#ffffff" },
        },
      };
      const r69Flat = flattenTokens(r69TokTree);
      const r69Map = new Map(r69Flat.map((t) => [t.path, t]));
      assert.deepEqual(
        resolveColorRgba(r69Map.get("surface.bg").value, r69Map),
        inlineWideMixRgba,
        "R69 #6: {color.wide} inside color-mix must resolve without premature 8-bit gamut clamping"
      );
      assert.deepEqual(
        resolveColorRgba(r69Map.get("surface.bgObj").value, r69Map),
        inlineWideMixRgba,
        "R69 #6: {color.wideObj} DTCG object inside color-mix must resolve without premature clamping"
      );
      assert.equal(resolveColorRgba(r69Map.get("color.cyc").value, r69Map), null, "R69 #6: cyclic embedded alias must return null");
      const r69WideDtcg = analyzeDtcgModesAndContrast(r69TokTree);
      assert.equal(r69WideDtcg.contrast.failingPairs.length, 0, "R69 #6: unclipped wide-gamut color-mix must not trigger false contrast failure");
      const r69Pair = r69WideDtcg.contrast.samplePairs.find((p) => p.fg === "text.fg" && p.bg === "surface.bg");
      assert.ok(r69Pair && r69Pair.wcagRatio >= 4.5, "R69 #6: text.fg on surface.bg must pass WCAG AA (>= 4.5)");

      // Round 70 (#4 resolveRawPath own $type precedence on stack, #5 demo symlink isolation in walk)
      const r70ExtDim = resolveDtcgExtends({
        base: { $type: "color", bg: { $value: "#ffffff" } },
        theme: {
          $extends: "{base}",
          $type: "dimension",
          sub: { pad: { $value: { value: 8, unit: "px" } } },
          derived: { $extends: "{theme.sub}", margin: { $value: { value: 16, unit: "px" } } },
        },
      });
      assert.equal(r70ExtDim.theme.derived.$type, "dimension", "R70 #4: local overriding $type must win over inherited $extends $type");

      const r70ExtCol = resolveDtcgExtends({
        base: { $type: "fontWeight", bg: { $value: "#ffffff" } },
        theme: {
          $extends: "{base}",
          $type: "color",
          sub: { fg: { $value: "#000000" } },
          derived: { $extends: "{theme.sub}" },
        },
      });
      assert.equal(r70ExtCol.theme.derived.$type, "color", "R70 #4: color overriding fontWeight must persist on stacked child extends");

      const r70ExtInherit = resolveDtcgExtends({
        base: { $type: "color", bg: { $value: "#ffffff" } },
        theme: {
          $extends: "{base}",
          sub: { fg: { $value: "#000000" } },
          derived: { $extends: "{theme.sub}" },
        },
      });
      assert.equal(r70ExtInherit.theme.derived.$type, "color", "R70 #4 control: without own $type, inherited base $type still propagates");

      const r70DemoSymDir = join(scratch, "r70-demo-sym");
      mkdirSync(join(r70DemoSymDir, "src"), { recursive: true });
      mkdirSync(join(r70DemoSymDir, "demos"), { recursive: true });
      writeFileSync(
        join(r70DemoSymDir, "src/tokens.tokens.json"),
        JSON.stringify({ color: { brand: { $type: "color", $value: "#1d4ed8" } } })
      );
      writeFileSync(join(r70DemoSymDir, "src/Button.tsx"), 'export const B = () => <div style={{ color: "#ff00aa" }} />;\n');
      writeFileSync(join(r70DemoSymDir, "demos/prototype.html"), '<div style="color: #ff00aa">demo</div>\n');
      const r70DemoSymOk = trySymlink(resolve(join(r70DemoSymDir, "src")), join(r70DemoSymDir, "demos/app"), "dir");
      const r70DemoScan = scanTarget(r70DemoSymDir);
      assert.equal(r70DemoScan.filesScanned.tokenJson, 1, "R70 #5: demos/app symlink must not poison visitedNormalDirs for src/");
      assert.equal(r70DemoScan.filesScanned.uiAndStyle, 1);
      assert.equal(r70DemoScan.drift.hardcodedColorHits, 1);
      assert.equal(r70DemoScan.drift.demoFilesSkipped.includes("demos/prototype.html"), true);
      if (r70DemoSymOk) {
        assert.equal(
          r70DemoScan.drift.demoFilesSkipped.some((p) => p.startsWith("demos/app/")),
          false,
          "R70 #5: symlinked production files inside demos/ must not appear in demoFilesSkipped"
        );
      }

      // Round 71 (#2 React <style dangerouslySetInnerHTML>, #3/#4 CSS block comments in custom props and inline styles):
      const r71Dir = join(scratch, "r71-danger-style");
      mkdirSync(r71Dir, { recursive: true });
      writeFileSync(
        join(r71Dir, "tokens.tokens.json"),
        JSON.stringify({ color: { brand: { $type: "color", $value: "#1d4ed8" } } })
      );
      writeFileSync(
        join(r71Dir, "StyleCard.tsx"),
        [
          "export const StyleCard = () => (",
          "  <>",
          "    <style",
          "      dangerouslySetInnerHTML={{",
          "        __html: `",
          "          :root { --brand: #112233; }",
          "          /* #999999 !important */",
          '          #hero { background: url(https://example.com/#aaa); content: "#bbb !important"; --local: #223344; color: #ff0000 !important; border-color: var(--brand); }',
          "        `,",
          "      }}",
          "    />",
          '    <div style="/* --x: */ color: #00ff00;" />',
          '    <div style="--x: /* ; */ #123456; /* #abcdef !important */ color: var(--brand);" />',
          "  </>",
          ");",
        ].join("\n") + "\n"
      );
      const r71Scan = scanTarget(r71Dir);
      assert.equal(r71Scan.drift.hardcodedColorHits, 2, "R71 #2-#4: only #ff0000 inside dangerouslySetInnerHTML and #00ff00 after /* --x: */ must report");
      assert.equal(r71Scan.drift.importantOverrides, 1, "R71 #2/#4: only real !important inside dangerouslySetInnerHTML must report");

      // Round 72 (#3 mode-scoped JSON Pointer $ref tokens must resolve during Light/Dark contrast analysis):
      const r72SplitDir = join(scratch, "r72-ptr-modes");
      mkdirSync(join(r72SplitDir, "tokens"), { recursive: true });
      writeFileSync(
        join(r72SplitDir, "tokens/light.tokens.json"),
        JSON.stringify({ palette: { bg: { $type: "color", $value: "#ffffff" }, fg: { $type: "color", $value: "#111111" } } })
      );
      writeFileSync(
        join(r72SplitDir, "tokens/dark.tokens.json"),
        JSON.stringify({ palette: { bg: { $type: "color", $value: "#09090b" }, fg: { $type: "color", $value: "#18181b" } } })
      );
      writeFileSync(
        join(r72SplitDir, "tokens/semantic.tokens.json"),
        JSON.stringify({
          surface: {
            bg: { $type: "color", $ref: "#/palette/bg" },
            tint: { $type: "color", $value: "color-mix(in oklch, {surface.bg} 80%, #000000 20%)" },
          },
          text: { fg: { $type: "color", $value: { $ref: "#/palette/fg/$value" } } },
        })
      );
      const r72Scan = scanTarget(r72SplitDir);
      assert.ok(r72Scan.dtcgModes.contrast.pairsEvaluated >= 2, "R72 #3: mode-scoped $ref tokens must evaluate contrast pairs");
      assert.ok(r72Scan.dtcgModes.contrast.wcagFailures >= 1, "R72 #3: dark-mode #18181b on #09090b via $ref must fail WCAG");
      assert.ok(
        r72Scan.ciFindings.active.some((f) => f.ruleId === "dsaf/dtcg-contrast-fail"),
        "R72 #3: mode-scoped $ref contrast fail must emit dsaf/dtcg-contrast-fail Floor finding"
      );

      const r72SingleTree = {
        light: {
          palette: {
            bg: { $type: "color", $value: { colorSpace: "srgb", components: [1, 1, 1], hex: "#ffffff" } },
            fg: { $type: "color", $value: "#111111" },
          },
        },
        dark: {
          palette: {
            bg: { $type: "color", $value: { colorSpace: "srgb", components: [0.035, 0.035, 0.043], hex: "#09090b" } },
            fg: { $type: "color", $value: "#18181b" },
          },
        },
        surface: { bg: { $type: "color", $ref: "#/palette/bg/$value/hex" } },
        text: { fg: { $type: "color", $ref: "#/palette/fg" } },
        loop: { a: { $type: "color", $ref: "#/loop/b" }, b: { $type: "color", $ref: "#/loop/a" } },
      };
      const r72SingleModes = analyzeDtcgModesAndContrast(r72SingleTree);
      assert.ok(r72SingleModes.contrast.pairsEvaluated >= 2);
      assert.ok(r72SingleModes.contrast.wcagFailures >= 1, "R72 #3: single-file mode-scoped $ref with $value/hex must catch dark contrast fail");
      const r72Map = new Map(flattenTokens(r72SingleTree).map((t) => [t.path, t]));
      assert.equal(resolveColorRgba({ $ref: "#/loop/a" }, r72Map, ["loop.a"], "dark"), null, "R72 #3: cyclic $ref must terminate cleanly with null");

      // Round 73 (#2 mode-scoped $value/$extensions pointer $ref validation, #3 cross-branch light-dark() cycle check)
      const r73PtrTree = {
        light: {
          palette: {
            bg: {
              $type: "color",
              $value: { colorSpace: "srgb", components: [1, 1, 1], hex: "#ffffff" },
              $extensions: { modes: { hc: "#f8fafc" } },
            },
            fg: { $type: "color", $value: "#111111" },
          },
        },
        dark: {
          palette: {
            bg: {
              $type: "color",
              $value: { colorSpace: "srgb", components: [0.035, 0.035, 0.043], hex: "#09090b" },
              $extensions: { modes: { hc: "#020617" } },
            },
            fg: { $type: "color", $value: "#f4f4f5" },
          },
        },
        surface: {
          bg: { $type: "color", $ref: "#/palette/bg/$value/hex" },
          bgUntyped: { $ref: "#/palette/bg/$value/hex" },
          bgHc: { $type: "color", $ref: "#/palette/bg/$extensions/modes/hc" },
        },
        text: { fg: { $type: "color", $ref: "#/palette/fg" } },
      };
      const r73PtrVal = validateDtcgTokens(r73PtrTree);
      assert.deepEqual(
        r73PtrVal.blockingIssues,
        [],
        "R73 A3 #2: mode-scoped $ref with $value/hex and $extensions sub-paths must pass validateDtcgTokens"
      );
      assert.deepEqual(
        r73PtrVal.missingTypeIssues,
        [],
        "R73 A3 #2: untyped mode-scoped $ref with $value/hex must inherit color $type"
      );

      const r73PtrBad = validateDtcgTokens({
        light: { palette: { bg: { $type: "color", $value: { hex: "#ffffff" } } } },
        dark: { palette: { bg: { $type: "color", $value: { hex: "#09090b" } } } },
        surface: { bg: { $type: "color", $ref: "#/palette/bg/$value/missing" } },
      });
      assert.equal(
        r73PtrBad.blockingIssues.some((i) => i.type === "unresolved_reference" && i.path === "surface.bg"),
        true,
        "R73 A3 #2 negative: nonexistent sub-path must still emit unresolved_reference"
      );

      const r73CrossBranchTree = {
        a: { $type: "color", $value: "light-dark({b}, #000000)" },
        b: { $type: "color", $value: "light-dark(#ffffff, {a})" },
      };
      const r73CrossVal = validateDtcgTokens(r73CrossBranchTree);
      assert.deepEqual(
        r73CrossVal.blockingIssues,
        [],
        "R73 A3 #3: acyclic cross-branch light-dark({b}, #000000) / light-dark(#ffffff, {a}) must not emit circular_reference"
      );
      const r73CrossModes = analyzeDtcgModesAndContrast(r73CrossBranchTree);
      assert.equal(r73CrossModes.parity.lightCount, 2);
      assert.equal(r73CrossModes.parity.darkCount, 2);

      const r73SameBranchCycle = validateDtcgTokens({
        a: { $type: "color", $value: "light-dark({b}, #000000)" },
        b: { $type: "color", $value: "light-dark({a}, #ffffff)" },
      });
      assert.equal(
        r73SameBranchCycle.blockingIssues.some((i) => i.type === "circular_reference"),
        true,
        "R73 A3 #3 negative: true same-branch light-dark() cycle must still emit circular_reference"
      );

      // Round 74 (A3 #2 SVG url(#...)/href="#...", A3 #3 enclosing color-mix deduplication, [padding:_13px] parity):
      const r74Dir = join(scratch, "r74-svg-swatch-tw");
      mkdirSync(r74Dir, { recursive: true });
      const r74SvgRefFile = join(r74Dir, "Icon.tsx");
      writeFileSync(
        r74SvgRefFile,
        'export function Icon() {\n  return (\n    <svg viewBox="0 0 24 24">\n      <use href="#abc" fill="url(#dead)" />\n    </svg>\n  );\n}\n'
      );
      const r74SvgRefScan = scanTarget(r74SvgRefFile);
      assert.equal(r74SvgRefScan.drift.svgPaletteHits, 0, "R74 A3 #2: href=#abc and url(#dead) inside <svg> must not hit svgPaletteHits");
      assert.equal(r74SvgRefScan.drift.hardcodedColorHits, 0);

      const r74DedupFile = join(r74Dir, "Palette.tsx");
      writeFileSync(
        r74DedupFile,
        [
          'const PALETTE = { tint: "color-mix(in srgb, #123456 50%, white)" };',
          "export const Svg = () => (",
          '  <svg viewBox="0 0 10 10">',
          '    <rect fill="color-mix(in srgb, #123456 50%, white)" />',
          "  </svg>",
          ");",
          "",
        ].join("\n")
      );
      const r74DedupScan = scanTarget(r74DedupFile);
      assert.equal(r74DedupScan.drift.swatchPaletteHits, 1, "R74 A3 #3: color-mix(#123456) in swatch table must count as 1 hit");
      assert.equal(r74DedupScan.drift.svgPaletteHits, 1, "R74 A3 #3: color-mix(#123456) in <svg> must count as 1 hit");

      const r74TwFile = join(r74Dir, "TwSpace.tsx");
      writeFileSync(r74TwFile, 'export const A = () => <div className="[padding:_13px]" />;\n');
      const r74TwScan = scanTarget(r74TwFile);
      assert.equal(r74TwScan.drift.tailwind.arbitrarySpacing, 1, "R74 parity: [padding:_13px] must count as arbitrarySpacing=1");

      // Round 75 A3 #1: suffix-mode caller path ending in .light/.dark (e.g., accent.light) must match callerHasExplicitMode
      const r75SuffixOk = validateDtcgTokens({
        shadow: {
          card: {
            light: { $type: "shadow", $value: { color: "#112233", offsetX: "0px", offsetY: "2px", blur: "4px" } },
            dark: { $type: "shadow", $value: { color: "#aabbcc", offsetX: "0px", offsetY: "2px", blur: "4px" } },
          },
        },
        accent: {
          light: { $type: "color", $ref: "#/shadow/card/$value/color" },
          dark: { $type: "color", $ref: "#/shadow/card/$value/color" },
        },
      });
      assert.deepEqual(
        r75SuffixOk.blockingIssues,
        [],
        "R75 A3 #1: suffix-mode caller accent.light with pointer $ref must resolve against shadow.card.light"
      );

      const r75SuffixBad = validateDtcgTokens({
        shadow: {
          card: {
            dark: { $type: "shadow", $value: { color: "#aabbcc", offsetX: "0px", offsetY: "2px", blur: "4px" } },
          },
        },
        accent: {
          light: { $type: "color", $ref: "#/shadow/card/$value/color" },
        },
      });
      assert.equal(
        r75SuffixBad.blockingIssues.some((i) => i.type === "unresolved_reference" && i.path === "accent.light"),
        true,
        "R75 A3 #1 negative: accent.light with missing shadow.card.light must still emit unresolved_reference"
      );

      // Round 76 #4: group-level unprefixed `extensions` metadata bag must be skipped during DTCG flattening
      const r76ExtRes = validateDtcgTokens({
        color: {
          $type: "color",
          extensions: { "com.figma": { value: "{missing.vendorRef}" } },
          primary: { $value: "#2563eb" },
        },
      });
      assert.equal(r76ExtRes.tokenCount, 1, "R76 #4: group-level extensions bag must not emit phantom child token");
      assert.deepEqual(r76ExtRes.blockingIssues, []);

      // Round 78 #6: extractPointerValue must resolve $extensions.mode overrides for sub-property JSON pointers
      const r78PtrRes = analyzeDtcgModesAndContrast({
        brand: {
          $type: "color",
          $value: { colorSpace: "srgb", components: [0.0667, 0.0667, 0.0667], hex: "#111111" },
          $extensions: {
            mode: { dark: { colorSpace: "srgb", components: [1, 1, 1], hex: "#ffffff" } },
          },
        },
        surface: {
          bg: { $type: "color", $value: "#ffffff", $extensions: { mode: { dark: "#111111" } } },
        },
        text: {
          primary: { $type: "color", $ref: "#/brand/$value/hex" },
        },
      });
      assert.equal(r78PtrRes.parity.lightCount, 3, `R78 #6: expected lightCount=3, got ${JSON.stringify(r78PtrRes.parity)}`);
      assert.equal(r78PtrRes.parity.darkCount, 3, `R78 #6: expected darkCount=3, got ${JSON.stringify(r78PtrRes.parity)}`);
      assert.deepEqual(r78PtrRes.contrast.failingPairs, [], `R78 #6: dark $ref sub-property must pass contrast, got ${JSON.stringify(r78PtrRes.contrast.failingPairs)}`);

      // Round 79 #5: non-color multi-mode tokens (e.g. dimension) must not appear in customModes[].missing
      const r79ExtDimRes = analyzeDtcgModesAndContrast({
        color: {
          bg: {
            $type: "color",
            $value: "#ffffff",
            $extensions: { mode: { light: "#ffffff", dark: "#0f172a", "high-contrast": "#000000" } },
          },
          text: {
            $type: "color",
            $value: "#000000",
            $extensions: { mode: { light: "#000000", dark: "#ffffff", "high-contrast": "#ffffff" } },
          },
        },
        space: {
          md: {
            $type: "dimension",
            $value: "16px",
            $extensions: { mode: { light: "16px", dark: "16px", "high-contrast": "20px" } },
          },
        },
      });
      assert.equal(r79ExtDimRes.parity.lightCount, 3);
      assert.equal(r79ExtDimRes.parity.darkCount, 3);
      const r79HcExt = r79ExtDimRes.parity.customModes.find((m) => m.mode === "high-contrast");
      assert.ok(r79HcExt, "R79 #5: high-contrast customMode must exist");
      assert.equal(r79HcExt.count, 2);
      assert.deepEqual(r79HcExt.missing, [], `R79 #5: non-color space.md must not appear in missing, got ${JSON.stringify(r79HcExt.missing)}`);

      const r79ScopedDimRes = analyzeDtcgModesAndContrast({
        color: {
          bg: {
            $type: "color",
            $value: "#ffffff",
            $extensions: { mode: { light: "#ffffff", dark: "#0f172a", "high-contrast": "#000000" } },
          },
          text: {
            $type: "color",
            $value: "#000000",
            $extensions: { mode: { light: "#000000", dark: "#ffffff", "high-contrast": "#ffffff" } },
          },
          muted: {
            $type: "color",
            $value: "#475569",
            $extensions: { mode: { light: "#475569", dark: "#94a3b8" } },
          },
        },
        light: { space: { md: { $type: "dimension", $value: "16px" } } },
        dark: { space: { md: { $type: "dimension", $value: "16px" } } },
      });
      const r79HcScoped = r79ScopedDimRes.parity.customModes.find((m) => m.mode === "high-contrast");
      assert.deepEqual(r79HcScoped.missing, ["color.muted"], `R79 #5: expected only missing color token color.muted, got ${JSON.stringify(r79HcScoped.missing)}`);

      // Round 82 #2: dangerouslySetInnerHTML spacing check must unwrap JS quotes/templates + extractAtThemeVars must set isCssOnly
      const r82Dir = join(scratch, "r82-dangerous-spacing");
      mkdirSync(r82Dir, { recursive: true });
      const r82DblFile = join(r82Dir, "DangerDouble.tsx");
      writeFileSync(
        r82DblFile,
        'export function C() { return <style dangerouslySetInnerHTML={{ __html: ".card { padding: 13px; color: #ff0000 !important; }" }} />; }\n'
      );
      const r82DblScan = scanTarget(r82DblFile);
      assert.equal(r82DblScan.drift.offGridSpacingHits, 1, "R82 #2: double-quoted dangerouslySetInnerHTML off-grid spacing must trigger");
      assert.equal(
        r82DblScan.ciFindings.active.some((f) => f.ruleId === "dsaf/off-grid-spacing" && f.line === 1),
        true,
        `R82 #2: expected dsaf/off-grid-spacing at line 1, got ${JSON.stringify(r82DblScan.ciFindings.active)}`
      );
      assert.equal(r82DblScan.drift.importantOverrides, 1);
      assert.equal(r82DblScan.drift.hardcodedColorHits, 1);

      const r82SglFile = join(r82Dir, "DangerSingle.tsx");
      writeFileSync(
        r82SglFile,
        `export function C() { return <style dangerouslySetInnerHTML={{ __html: '.card { padding: 13px; content: "13px"; }' }} />; }\n`
      );
      const r82SglScan = scanTarget(r82SglFile);
      assert.equal(
        r82SglScan.drift.offGridSpacingHits,
        1,
        "R82 #2: single-quoted dangerouslySetInnerHTML must flag padding:13px once and ignore CSS string content:\"13px\""
      );

      const r82TplFile = join(r82Dir, "DangerTpl.tsx");
      writeFileSync(
        r82TplFile,
        'export function C({ dense }) { return <style dangerouslySetInnerHTML={{ __html: `.c { padding: ${dense ? "13px" : "8px"}; }` }} />; }\n'
      );
      const r82TplScan = scanTarget(r82TplFile);
      assert.equal(
        r82TplScan.drift.offGridSpacingHits,
        1,
        "R82 #2: template interpolation inside dangerouslySetInnerHTML must preserve 13px spacing hit"
      );

      const r82CleanFile = join(r82Dir, "DangerClean.tsx");
      writeFileSync(
        r82CleanFile,
        'export function C() { return <style dangerouslySetInnerHTML={{ __html: ":root { --gap: 13px; } .card { --inner: 13px; padding: 8px; margin: var(--gap); }" }} />; }\n'
      );
      const r82CleanScan = scanTarget(r82CleanFile);
      assert.equal(
        r82CleanScan.drift.offGridSpacingHits,
        0,
        "R82 #2 negative: on-grid and custom-prop dangerouslySetInnerHTML must have 0 off-grid hits"
      );

      const r82ThemeCss = '.a { content: "a" \'90s /* icons\'; }\n@theme { --color-r82-brand: #112233; }\n.b { color: var(--color-r82-brand); }\n';
      assert.equal(
        extractAtThemeVars(r82ThemeCss).has("--color-r82-brand"),
        true,
        "R82 sibling: extractAtThemeVars must use isCssOnly so CSS quotes do not swallow @theme"
      );
      const r82ScssTheme = ".card { font: #{$x} / 1.5 'a/ /*'; }\n@theme { --color-r82-scss: #223344; }\n";
      assert.equal(
        extractAtThemeVars(r82ScssTheme).has("--color-r82-scss"),
        true,
        "R82 sibling: extractAtThemeVars must not open JS regex on SCSS #{} slash"
      );

      // Round 83 #4: customModes parity must credit mode-neutral aliases resolving through target's custom mode
      const r83CmPos = analyzeDtcgModesAndContrast({
        surface: {
          bg: {
            $type: "color",
            $value: "#ffffff",
            $extensions: { mode: { light: "#ffffff", dark: "#0b111b", "high-contrast": "#ffffff" } },
          },
          card: { $type: "color", $value: "{surface.bg}" },
        },
        text: {
          primary: {
            $type: "color",
            $value: "#111111",
            $extensions: { mode: { light: "#111111", dark: "#f5f5f5", "high-contrast": "#000000" } },
          },
        },
      });
      assert.deepEqual(
        r83CmPos.parity.customModes,
        [{ mode: "high-contrast", count: 3, missing: [] }],
        `R83 #4: mode-neutral alias matching base must resolve in high-contrast, got ${JSON.stringify(r83CmPos.parity.customModes)}`
      );
      const r83CmNeg = analyzeDtcgModesAndContrast({
        surface: {
          bg: {
            $type: "color",
            $value: "#ffffff",
            $extensions: { mode: { light: "#ffffff", dark: "#0b111b", "high-contrast": "#ffffff" } },
          },
        },
        color: {
          muted: { $type: "color", $value: "#666666", $extensions: { mode: { light: "#666666", dark: "#999999" } } },
          caption: { $type: "color", $value: "{color.muted}" },
        },
        text: {
          primary: {
            $type: "color",
            $value: "#111111",
            $extensions: { mode: { light: "#111111", dark: "#f5f5f5", "high-contrast": "#000000" } },
          },
        },
      });
      assert.deepEqual(
        r83CmNeg.parity.customModes,
        [{ mode: "high-contrast", count: 2, missing: ["color.caption", "color.muted"] }],
        `R83 #4 negative: missing custom-mode chain must stay reported, got ${JSON.stringify(r83CmNeg.parity.customModes)}`
      );

      // Round 83 #5: $extensions.mode + $root group must descend into $root and preserve $type/$value & modes
      const r83RootTree = {
        color: {
          accent: {
            $extensions: { mode: { light: "#111111", dark: "#eeeeee" } },
            $root: { $type: "color", $value: "#111111" },
          },
        },
      };
      const r83RootVal = validateDtcgTokens(r83RootTree);
      assert.equal(r83RootVal.tokenCount, 1);
      assert.equal(r83RootVal.typedCount, 1);
      assert.deepEqual(r83RootVal.missingTypeIssues, []);
      const r83RootModes = analyzeDtcgModesAndContrast(r83RootTree);
      assert.equal(r83RootModes.parity.lightCount, 1);
      assert.equal(r83RootModes.parity.darkCount, 1);

      // Round 83 #6, #7, #3 sibling: JSX braced style strings, .htm scanning, and styled<T>.attrs(...) chaining
      const r83CodeDir = join(scratch, "r83-braced-htm-gen");
      mkdirSync(r83CodeDir, { recursive: true });
      const r83BracedTpl = join(r83CodeDir, "BracedTpl.tsx");
      writeFileSync(r83BracedTpl, "export const C = () => <div style={`--accent: #123456; padding: 13px; color: var(--accent);`} />;\n");
      const r83BracedTplScan = scanTarget(r83BracedTpl);
      assert.equal(r83BracedTplScan.drift.hardcodedColorHits, 0);
      assert.equal(r83BracedTplScan.drift.orphanCssVariableCount, 0);
      assert.equal(r83BracedTplScan.drift.offGridSpacingHits, 1);
      assert.equal(r83BracedTplScan.ciFindings.active.some((f) => f.ruleId === "dsaf/off-grid-spacing"), true);

      const r83BracedStr = join(r83CodeDir, "BracedStr.tsx");
      writeFileSync(r83BracedStr, 'export const C = () => <div style={"--accent: #123456; padding: 13px; color: var(--accent);"} />;\n');
      const r83BracedStrScan = scanTarget(r83BracedStr);
      assert.equal(r83BracedStrScan.drift.hardcodedColorHits, 0);
      assert.equal(r83BracedStrScan.drift.orphanCssVariableCount, 0);
      assert.equal(r83BracedStrScan.drift.offGridSpacingHits, 1);

      const r83BracedNeg = join(r83CodeDir, "BracedNeg.tsx");
      writeFileSync(r83BracedNeg, "export const C = () => <div style={`--gap: 13px; padding: var(--gap); color: #ff00aa;`} />;\n");
      const r83BracedNegScan = scanTarget(r83BracedNeg);
      assert.equal(r83BracedNegScan.drift.hardcodedColorHits, 1);
      assert.equal(r83BracedNegScan.drift.offGridSpacingHits, 0);

      const r83ObjNoDup = join(r83CodeDir, "ObjNoDup.tsx");
      writeFileSync(r83ObjNoDup, 'export const C = () => <div style={{ padding: "13px" }} />;\n');
      assert.equal(scanTarget(r83ObjNoDup).drift.offGridSpacingHits, 1);

      const r83HtmFile = join(r83CodeDir, "Page.htm");
      writeFileSync(r83HtmFile, '<div style="color: #ff00aa; padding: 13px;">hi</div>\n');
      const r83HtmScan = scanTarget(r83HtmFile);
      assert.equal(r83HtmScan.filesScanned.uiAndStyle, 1);
      assert.equal(r83HtmScan.drift.hardcodedColorHits, 1);
      assert.equal(r83HtmScan.drift.offGridSpacingHits, 1);

      const r83StyledGenFile = join(r83CodeDir, "StyledGen.tsx");
      writeFileSync(
        r83StyledGenFile,
        'import styled from "styled-components";\nexport const B = styled.div<{ $big?: boolean }>.attrs({ id: "x" })`padding: 13px; color: #ff00aa !important;`;\n'
      );
      const r83StyledGenScan = scanTarget(r83StyledGenFile);
      assert.equal(r83StyledGenScan.drift.offGridSpacingHits, 1);
      assert.equal(r83StyledGenScan.drift.hardcodedColorHits, 1);
      assert.equal(r83StyledGenScan.drift.importantOverrides, 1);

      // Round 84 #8: resolvePointerRefTargets must resolve mode-only $extensions.mode / com.figma.mode subpaths
      const r84ExtPtrPos = {
        border: {
          subtle: {
            $type: "border",
            $extensions: {
              mode: {
                light: { color: "#dddddd", width: "1px", style: "solid" },
                dark: { color: "#333333", width: "1px", style: "solid" },
              },
            },
          },
          figma: {
            $type: "border",
            $extensions: {
              "com.figma.mode": {
                light: { color: "#cccccc", width: "1px", style: "solid" },
                dark: { color: "#444444", width: "1px", style: "solid" },
              },
            },
          },
        },
        card: {
          unscoped: { $type: "color", $value: { $ref: "#/border/subtle/$value/color" } },
          figma: { $type: "color", $value: { $ref: "#/border/figma/$value/color" } },
          lightOnly: { $type: "color", $extensions: { mode: { light: { $ref: "#/border/subtle/$value/color" } } } },
        },
      };
      assert.deepEqual(validateDtcgTokens(r84ExtPtrPos).blockingIssues, []);

      const r84ExtPtrNeg = {
        theme: {
          bg: {
            light: { $type: "color", $value: "#ffffff" },
            dark: { $type: "color", $value: "#111111" },
          },
        },
        border: {
          onlyLight: {
            $type: "border",
            $extensions: { mode: { light: { color: "#dddddd", width: "1px", style: "solid" } } },
          },
        },
        card: {
          broken: { $type: "color", $value: { $ref: "#/border/onlyLight/$value/color" } },
          badSub: { $type: "color", $value: { $ref: "#/border/onlyLight/$value/missing" } },
        },
      };
      assert.equal(
        validateDtcgTokens(r84ExtPtrNeg).blockingIssues.filter((i) => i.type === "unresolved_reference").length,
        2
      );

      // Round 84 #9: fontWeight.dark / shadow.dark must not misclassify single-theme tokens as light/dark modes
      const r84SingleNonTheme = {
        color: {
          base: { $type: "color", $value: "#112233" },
          alias: { $type: "color", $value: "{color.base}" },
        },
        fontWeight: {
          regular: { $type: "fontWeight", $value: 400 },
          dark: { $type: "fontWeight", $value: 800 },
        },
        shadow: {
          dark: { $type: "shadow", $value: { color: "#00000040", offsetX: "0px", offsetY: "2px", blur: "4px" } },
        },
      };
      assert.deepEqual(validateDtcgTokens(r84SingleNonTheme).blockingIssues, []);
      assert.equal(analyzeDtcgModesAndContrast(r84SingleNonTheme).parity.darkCount, 0);

      const r84DualWithFw = {
        fontWeight: {
          light: { $type: "fontWeight", $value: 300 },
          dark: { $type: "fontWeight", $value: 800 },
        },
        surface: {
          bg: { light: { $type: "color", $value: "#ffffff" }, dark: { $type: "color", $value: "#111111" } },
          fg: { light: { $type: "color", $value: "#111111" }, dark: { $type: "color", $value: "#ffffff" } },
        },
      };
      assert.deepEqual(validateDtcgTokens(r84DualWithFw).blockingIssues, []);
      const r84DualModes = analyzeDtcgModesAndContrast(r84DualWithFw);
      assert.equal(r84DualModes.parity.lightCount, 2);
      assert.equal(r84DualModes.parity.darkCount, 2);

      // Round 84 #1 sibling & #2 integration
      const r84BoxFile = join(r83CodeDir, "Box.tsx");
      writeFileSync(
        r84BoxFile,
        "import styled from 'styled-components';\nexport const Box = styled.div`${() => <span>Don't</span>}\n  --priv: #123456;\n  padding: 13px;\n  color: #ff00aa;\n`;\n"
      );
      const r84BoxScan = scanTarget(r84BoxFile);
      assert.equal(r84BoxScan.drift.hardcodedColorHits, 1);
      assert.equal(r84BoxScan.drift.offGridSpacingHits, 1);
      assert.equal(r84BoxScan.drift.orphanCssVariableCount, 1);

      const r84SxFile = join(r83CodeDir, "Sx.tsx");
      writeFileSync(r84SxFile, 'export const Sx = () => <div sx={{ icon: <span>Don\'t</span>, padding: "13px" }} />;\n');
      const r84SxScan = scanTarget(r84SxFile);
      assert.equal(r84SxScan.drift.offGridSpacingHits, 1);
      assert.equal(r84SxScan.drift.hardcodedColorHits, 0);

      const r84WaiveFile = join(r83CodeDir, "R84Waive.tsx");
      writeFileSync(
        r84WaiveFile,
        [
          'export const A = () => <style jsx>{"/* dsaf-ignore dsaf/hardcoded-color -- brand hero exception */\\n.a { color: #ff00aa; }"}</style>;',
          'export const B = () => <style dangerouslySetInnerHTML={{ __html: "/* dsaf-ignore dsaf/hardcoded-color -- brand hero exception */\\n.b { color: #112233; }" }} />;',
          "",
        ].join("\n")
      );
      const r84WaiveScan = scanTarget(r84WaiveFile);
      assert.equal(r84WaiveScan.ciFindings.active.length, 0);
      assert.equal(r84WaiveScan.ciFindings.waived.length, 2);

      // Round 85 #2 & #4 regression tests
      const r85CustFile = join(r83CodeDir, "R85Cust.tsx");
      writeFileSync(
        r85CustFile,
        [
          'import styled from "styled-components";',
          'export const A = styled.div`${(p) => p.on ? `--tok: #123456 !important;` : ""}`;',
          'export const B = () => <div style={`${on ? "--tok: #123456 !important;" : ""}`} />;',
          "",
        ].join("\n")
      );
      const r85CustScan = scanTarget(r85CustFile);
      assert.equal(r85CustScan.drift.hardcodedColorHits, 0);
      assert.equal(r85CustScan.drift.importantOverrides, 0);

      const r85VueFile = join(r83CodeDir, "R85Badge.vue");
      writeFileSync(
        r85VueFile,
        [
          "<template>",
          '  <div :class="[',
          "    /* dsaf-ignore dsaf/tailwind-arbitrary -- active badge color from theme */",
          "    on && 'bg-[#ff00aa]'",
          '  ]">hi</div>',
          "</template>",
          "",
        ].join("\n")
      );
      const r85VueScan = scanTarget(r85VueFile);
      assert.equal(r85VueScan.ciFindings.active.length, 0);
      assert.equal(r85VueScan.ciFindings.waived.length, 1);

      // Round 86 A2 MEDIUM-1/2/3 + A4 MEDIUM-1 regression checks
      const r86Dir = mkdtempSync(join(tmpdir(), "dsaf-r86-"));
      try {
        const r86Css = join(r86Dir, "r86.css");
        writeFileSync(
          r86Css,
          [
            '@import url(https://cdn.example.com/a.css?x=--fake-prop&w=13px) supports(--fake-prop: 1);',
            '@import "theme.css" supports(--also-fake: 1);',
            ":root {",
            "  --fake-prop: var(--fg);",
            "  --real-q: 1;",
            "}",
            "@container style(--real-q: 1) { .card { color: var(--fake-prop); } }",
            "",
          ].join("\n"),
          "utf8"
        );
        const r86CssScan = scanTarget(r86Css);
        assert.equal(r86CssScan.drift.offGridSpacingHits, 0, "A2 MEDIUM-1: @import url(...w=13px) prelude must be masked");
        assert.equal(r86CssScan.drift.semanticOrphanCount, 0, "sanity check before unreferenced orphan");

        const r86OrphanCss = join(r86Dir, "r86-orphan.css");
        writeFileSync(
          r86OrphanCss,
          [
            '@import url(https://cdn.example.com/a.css?x=--fake-prop) supports(--fake-prop: 1);',
            '@import "theme.css" supports(--also-fake: 1);',
            ":root {",
            "  --fake-prop: 1rem;",
            "  --also-fake: 1rem;",
            "}",
            "",
          ].join("\n"),
          "utf8"
        );
        const r86OrphanScan = scanTarget(r86OrphanCss);
        assert.equal(
          r86OrphanScan.drift.semanticOrphanCount,
          2,
          "A2 MEDIUM-1: @import supports(--var) and url(--var) must not count as style query usage"
        );

        const r86Tsx = join(r86Dir, "r86-cssinjs.tsx");
        writeFileSync(
          r86Tsx,
          [
            'import styled, { css, createGlobalStyle, keyframes } from "styled-components";',
            'export const S1 = styled.div`@apply bg-[#ff00aa]; #facade { color: var(--fg); }`;',
            'export const S2 = styled("div")(`--tok: #123456 !important; @apply bg-[#aa00bb];`);',
            'export const S3 = css(`--tok: #123456 !important; @apply bg-[#bb00cc]; #facade { color: var(--fg); }`);',
            'export const S4 = css("--tok: #123456 !important; @apply bg-[#cc00dd]; #facade { color: var(--fg); }");',
            'export const S5 = createGlobalStyle(`--tok: #123456 !important; #facade { color: var(--fg); }`);',
            'export const S6 = keyframes(`from { --tok: #123456 !important; color: var(--fg); }`);',
            'export function Card() {',
            '  return (<>',
            '    <div css="#facade { color: var(--fg); }" />',
            '    <div css={`--tok: #123456 !important; @apply bg-[#dd00ee]; #facade { color: var(--fg); }`} />',
            '  </>);',
            '}',
            "",
          ].join("\n"),
          "utf8"
        );
        const r86TsxScan = scanTarget(r86Tsx);
        const r86Colors = r86TsxScan.ciFindings.active.filter((f) => f.ruleId === "dsaf/hardcoded-color");
        const r86Tw = r86TsxScan.ciFindings.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary");
        const r86Imp = r86TsxScan.ciFindings.active.filter((f) => f.ruleId === "dsaf/important-override");
        assert.equal(r86Colors.length, 0, `A2 MEDIUM-2/3 + A4: unexpected hardcoded colors: ${JSON.stringify(r86Colors)}`);
        assert.equal(r86Imp.length, 0, `A4 MEDIUM-1: unexpected !important: ${JSON.stringify(r86Imp)}`);
        assert.equal(r86Tw.length, 5, `A2 MEDIUM-2: expected 5 @apply arbitrary findings, got ${JSON.stringify(r86Tw)}`);
      } finally {
        rmSync(r86Dir, { recursive: true, force: true });
      }

      // Round 87 A2 MEDIUM-1/2, A2 LOW-3, A4 LOW-3 regression checks
      const r87Dir = mkdtempSync(join(tmpdir(), "dsaf-r87-"));
      try {
        const r87BlockA = join(r87Dir, "r87-block-a.tsx");
        writeFileSync(
          r87BlockA,
          'export const A = () => <div style={(() => { return "--accent: #ff0000; color: var(--accent);"; })()} />;\n',
          "utf8"
        );
        const r87ScanA = scanTarget(r87BlockA);
        assert.equal(r87ScanA.ciFindings.active.length, 0, `A2 MEDIUM-1 input A: unexpected findings ${JSON.stringify(r87ScanA.ciFindings.active)}`);
        assert.equal(r87ScanA.drift.semanticOrphanCount, 0);

        const r87BlockB = join(r87Dir, "r87-block-b.tsx");
        writeFileSync(
          r87BlockB,
          [
            'import styled from "styled-components";',
            "export const Box = styled.div((p) => {",
            "  return `",
            "    #facade { color: var(--fg); }",
            "    @apply bg-[#ff0000];",
            "    padding: 13px;",
            "  `;",
            "});",
            "",
          ].join("\n"),
          "utf8"
        );
        const r87ScanB = scanTarget(r87BlockB);
        assert.equal(r87ScanB.ciFindings.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 0);
        assert.equal(r87ScanB.ciFindings.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length, 1);
        assert.equal(r87ScanB.ciFindings.active.filter((f) => f.ruleId === "dsaf/off-grid-spacing").length, 1);

        const r87OrphCall = join(r87Dir, "r87-orphan-call.tsx");
        writeFileSync(
          r87OrphCall,
          [
            'import styled from "styled-components";',
            "export const Card = styled.div(() => `",
            "  --unused-card-token: 12px;",
            "  color: var(--fg);",
            "`);",
            "",
          ].join("\n"),
          "utf8"
        );
        const r87OrphScan = scanTarget(r87OrphCall);
        assert.equal(r87OrphScan.drift.semanticOrphanCount, 1, "A2 MEDIUM-2: custom prop in styled() call must be tracked as definedVar/orphan");

        const r87ImportCss = join(r87Dir, "r87-import.css");
        writeFileSync(
          r87ImportCss,
          [
            '@import "./wide-gamut.css" supports(color: oklch(0.7 0.2 240));',
            '@import "./hex.css" supports(color: #ff0000);',
            "",
          ].join("\n"),
          "utf8"
        );
        const r87ImportScan = scanTarget(r87ImportCss);
        assert.equal(r87ImportScan.ciFindings.active.length, 0, `A2 LOW-3: unexpected findings on @import supports(): ${JSON.stringify(r87ImportScan.ciFindings.active)}`);

        const r87CustomStyle = join(r87Dir, "r87-custom-style.tsx");
        writeFileSync(
          r87CustomStyle,
          'export const C = () => <Custom Style={{ color: "#dead00 !important" }} Style="padding: 13px; color: #dead00 !important" />;\n',
          "utf8"
        );
        const r87CustomScan = scanTarget(r87CustomStyle);
        assert.equal(r87CustomScan.ciFindings.active.length, 0, `A4 LOW-3: Custom Style prop leaked: ${JSON.stringify(r87CustomScan.ciFindings.active)}`);
      } finally {
        rmSync(r87Dir, { recursive: true, force: true });
      }
    }
  });

  section("r88", () => {
    // Round 88 regressions: unclosed url() outside styles, quoted css="...", /* { */ before color, non-call css() spacing guard
    {
      const r88Dir = mkdtempSync(join(scratch, "r88-"));
      try {
        const r88UrlTsx = join(r88Dir, "r88-url.tsx");
        writeFileSync(
          r88UrlTsx,
          [
            "const hint = `Enter url(foo`;",
            'export const El = () => <div style={{ color: "#ff0000" }} />;',
            "const end = `);`;",
            "",
          ].join("\n"),
          "utf8"
        );
        const r88UrlTsxRes = scanTarget(r88UrlTsx);
        const r88TsxColors = r88UrlTsxRes.ciFindings.active.filter((f) => f.ruleId === "dsaf/hardcoded-color");
        assert.equal(r88TsxColors.length, 1, `R88 F1 TSX: expected 1 color finding, got ${JSON.stringify(r88UrlTsxRes.ciFindings.active)}`);
        assert.equal(r88TsxColors[0].line, 2);

        const r88UrlHtml = join(r88Dir, "r88-url.html");
        writeFileSync(
          r88UrlHtml,
          [
            "<p>See url(foo</p>",
            '<div style="color: #ff0000">x</div>',
            "<p>)</p>",
            "",
          ].join("\n"),
          "utf8"
        );
        const r88UrlHtmlRes = scanTarget(r88UrlHtml);
        const r88HtmlColors = r88UrlHtmlRes.ciFindings.active.filter((f) => f.ruleId === "dsaf/hardcoded-color");
        assert.equal(r88HtmlColors.length, 1, `R88 F1 HTML: expected 1 color finding, got ${JSON.stringify(r88UrlHtmlRes.ciFindings.active)}`);
        assert.equal(r88HtmlColors[0].line, 2);

        const r88QuotedCss = join(r88Dir, "r88-quoted-css.tsx");
        writeFileSync(
          r88QuotedCss,
          'export const C = () => <div css="--accent: #ff0000; --pad: 13px !important; color: var(--accent); padding: 13px;" />;\n',
          "utf8"
        );
        const r88QuotedRes = scanTarget(r88QuotedCss);
        assert.equal(r88QuotedRes.ciFindings.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 0);
        assert.equal(r88QuotedRes.ciFindings.active.filter((f) => f.ruleId === "dsaf/important-override").length, 0);
        assert.equal(r88QuotedRes.ciFindings.active.filter((f) => f.ruleId === "dsaf/off-grid-spacing").length, 1);
        assert.equal(r88QuotedRes.drift.semanticOrphanCount, 1);

        const r88CommentBrace = join(r88Dir, "r88-comment-brace.tsx");
        writeFileSync(
          r88CommentBrace,
          [
            'const s = css("color: #ff0000 /* { */;");',
            'export const D = () => <div css="color: #00ff00 /* { */;" />;',
            "",
          ].join("\n"),
          "utf8"
        );
        const r88BraceRes = scanTarget(r88CommentBrace);
        assert.equal(r88BraceRes.ciFindings.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 2);

        const r88EscUrl = join(r88Dir, "r88-esc-url.tsx");
        writeFileSync(r88EscUrl, 'const u = css("background: url(\\"foo)bar\\"); color: #123456;");\n', "utf8");
        const r88EscUrlRes = scanTarget(r88EscUrl);
        const r88EscColors = r88EscUrlRes.ciFindings.active.filter((f) => f.ruleId === "dsaf/hardcoded-color");
        assert.equal(r88EscColors.length, 1);
        assert.ok(r88EscColors[0].message.includes("#123456"));

        const r88FnCss = join(r88Dir, "r88-fn-css.tsx");
        writeFileSync(
          r88FnCss,
          [
            "export function css(opts = { padding: 13 }) { return opts; }",
            'interface Api { css(opts: { margin: "13px" }): void; }',
            "",
          ].join("\n"),
          "utf8"
        );
        const r88FnRes = scanTarget(r88FnCss);
        assert.equal(r88FnRes.ciFindings.active.length, 0, `R88 F4: expected 0 findings, got ${JSON.stringify(r88FnRes.ciFindings.active)}`);
      } finally {
        rmSync(r88Dir, { recursive: true, force: true });
      }
    }
  });

  section("r89", () => {
    // Round 89 regressions: CSS /* ... */ comments in HTML style="..." spacing + color(from ...) end-to-end
    {
      const r89Dir = mkdtempSync(join(scratch, "r89-"));
      try {
        for (const [name, body] of [
          ["card.html", '<div style="padding: 8px /* 13px */;">hi</div>\n<div style="padding: 8px /* ; margin: 13px; */">hi</div>\n'],
          ["Card.vue", '<template><div style="padding: 8px /* 13px */;">hi</div><div style="padding: 8px /* ; margin: 13px; */">hi</div></template>\n'],
        ]) {
          const p = join(r89Dir, name);
          writeFileSync(p, body, "utf8");
          const res = scanTarget(p);
          assert.equal(
            res.ciFindings.active.filter((f) => f.ruleId === "dsaf/off-grid-spacing").length,
            0,
            `R89 A2-L1 (${name}): expected 0 off-grid findings, got ${JSON.stringify(res.ciFindings.active)}`
          );
        }

        const r89RealSp = join(r89Dir, "real-spacing.html");
        writeFileSync(r89RealSp, '<div style="padding: 13px /* ok */;">hi</div>\n', "utf8");
        assert.equal(scanTarget(r89RealSp).ciFindings.active.filter((f) => f.ruleId === "dsaf/off-grid-spacing").length, 1);

        const r89RelCss = join(r89Dir, "rel-color.css");
        writeFileSync(
          r89RelCss,
          ".btn { background: color(from rgb(255, 0, 128) srgb r g b / 0.5); color: color(from var(--brand) srgb r g b / 0.5); }\n",
          "utf8"
        );
        const r89RelRes = scanTarget(r89RelCss);
        assert.equal(
          r89RelRes.ciFindings.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length,
          1,
          `R89 A4-M1 end-to-end: expected 1 hardcoded-color finding, got ${JSON.stringify(r89RelRes.ciFindings.active)}`
        );
      } finally {
        rmSync(r89Dir, { recursive: true, force: true });
      }
    }
  });

  section("r90", () => {
    // Round 90 regressions: DTCG shadowed base aliases/ext-mode parity, attrs/call custom-prop & TW tokenized arbitrary, style/css comment & quoted string masking, and <style jsx> template spacing
    {
      // R90 A2-H1: shadowed default-mode alias must NOT emit phantom dark contrast failure when dark override exists
      const r90ShadowTok = {
        palette: {
          bright: { $type: "color", $value: "#ffffff", $extensions: { mode: { light: "#ffffff", dark: "#fef08a" } } },
        },
        surface: {
          card: { $type: "color", $value: "{palette.bright}" },
        },
        dark: {
          surface: {
            card: { $type: "color", $value: "#1e293b" },
          },
          text: {
            primary: { $type: "color", $value: "#f8fafc" },
          },
        },
        light: {
          text: {
            primary: { $type: "color", $value: "#0f172a" },
          },
        },
      };
      const r90ShadowModes = analyzeDtcgModesAndContrast(r90ShadowTok);
      assert.equal(r90ShadowModes.contrast.wcagFailures, 0, `R90 A2-H1: expected 0 WCAG failures, got ${JSON.stringify(r90ShadowModes.contrast)}`);

      const r90BadDark = {
        ...r90ShadowTok,
        dark: {
          ...r90ShadowTok.dark,
          surface: { card: { $type: "color", $value: "#e2e8f0" } },
        },
      };
      assert.ok(analyzeDtcgModesAndContrast(r90BadDark).contrast.wcagFailures > 0, "R90 A2-H1: genuine low-contrast dark override must still fail");

      // R90 A2-L7: DTCG $value referencing light-only token when $extensions.mode.dark explicitly overrides
      const r90ModeRefOk = {
        light: { accent: { $type: "color", $value: "#2563eb" } },
        dark: { accentDark: { $type: "color", $value: "#60a5fa" } },
        btn: {
          bg: {
            $type: "color",
            $value: "{accent}",
            $extensions: { mode: { dark: "{accentDark}" } },
          },
        },
      };
      assert.deepEqual(validateDtcgTokens(r90ModeRefOk).blockingIssues, [], "R90 A2-L7: light fallback with explicit dark ext override must pass");

      const r90ModeRefBad = {
        light: { accent: { $type: "color", $value: "#2563eb" } },
        dark: { accentDark: { $type: "color", $value: "#60a5fa" } },
        btn: {
          missing: { $type: "color", $value: "{missing}", $extensions: { mode: { dark: "{accentDark}" } } },
          wrongMode: { $type: "color", $value: "{accentDark}", $extensions: { mode: { dark: "{accentDark}" } } },
        },
      };
      assert.equal(
        validateDtcgTokens(r90ModeRefBad).blockingIssues.filter((i) => i.type === "unresolved_reference").length,
        2,
        "R90 A2-L7: missing or dark-only fallback target must still report unresolved_reference"
      );

      const r90Dir = mkdtempSync(join(scratch, "r90-"));
      try {
        // R90 A2-M3: styled.div.attrs(...) custom-prop blanking & spacing
        const r90AttrsOk = join(r90Dir, "attrs-ok.tsx");
        writeFileSync(
          r90AttrsOk,
          [
            'import styled from "styled-components";',
            'export const A = styled.div.attrs({ style: "--tok: #112233; color: var(--tok); padding: 13px;" })`color: var(--tok);`;',
            'export const B = styled.div.attrs({ style: { padding: "13px" } })`color: var(--tok);`;',
            "",
          ].join("\n"),
          "utf8"
        );
        const r90AttrsOkRes = scanTarget(r90AttrsOk);
        assert.equal(r90AttrsOkRes.drift.hardcodedColorHits, 0, `R90 A2-M3: expected 0 hardcoded colors, got ${r90AttrsOkRes.drift.hardcodedColorHits}`);
        assert.equal(r90AttrsOkRes.drift.offGridSpacingHits, 2, `R90 A2-M3: expected 2 off-grid hits, got ${r90AttrsOkRes.drift.offGridSpacingHits}`);

        const r90AttrsBad = join(r90Dir, "attrs-bad.tsx");
        writeFileSync(
          r90AttrsBad,
          'import styled from "styled-components";\nexport const C = styled.div.attrs({ style: "color: #112233;" })`display: block;`;\n',
          "utf8"
        );
        assert.equal(scanTarget(r90AttrsBad).drift.hardcodedColorHits, 1, "R90 A2-M3: real hex in attrs string must still fail");

        // R90 A2-M4: varUsageSurface & varRefSurface ignore CSS comments & CSS quoted strings inside style="", css(), and Svelte style=""
        const r90VarDir = join(r90Dir, "var-mask-proj");
        mkdirSync(r90VarDir, { recursive: true });
        writeFileSync(
          join(r90VarDir, "vars.css"),
          ":root { --ghost1: red; --ghost2: blue; --ghost3: green; --ghost4: gold; --real: #111; }\n",
          "utf8"
        );
        writeFileSync(
          join(r90VarDir, "var-mask.tsx"),
          [
            'import { css } from "@emotion/react";',
            'export const X = css("/* color: var(--ghost1); */ content: \'var(--ghost2)\'; color: var(--real);");',
            'export const Y = () => <div style="/* color: var(--ghost3); */ content: \'var(--ghost4)\'; color: var(--real);" />;',
            "",
          ].join("\n"),
          "utf8"
        );
        const r90VarMaskRes = scanTarget(r90VarDir);
        assert.equal(r90VarMaskRes.drift.colorTokenRefs, 2, `R90 A2-M4: expected 2 real var refs, got ${r90VarMaskRes.drift.colorTokenRefs}`);
        assert.equal(r90VarMaskRes.drift.orphanCssVariableCount, 4, `R90 A2-M4: --ghost1..4 must be orphans, got ${JSON.stringify(r90VarMaskRes.drift)}`);

        const r90SvelteMask = join(r90Dir, "var-mask.svelte");
        writeFileSync(
          r90SvelteMask,
          [
            "<style>:root { --ghost5: red; --real: #111; --real2: #222; }</style>",
            '<div style="/* var(--ghost5) */ content: \'var(--ghost5)\'; color: {ok ? \'var(--real)\' : \'var(--real2)\'};">x</div>',
            "",
          ].join("\n"),
          "utf8"
        );
        const r90SvelteRes = scanTarget(r90SvelteMask);
        assert.equal(r90SvelteRes.drift.colorTokenRefs, 2, `R90 A2-M4 Svelte: expected 2 real var refs, got ${r90SvelteRes.drift.colorTokenRefs}`);
        assert.equal(r90SvelteRes.drift.orphanCssVariableCount, 1);

        // R90 A2-M5: tokenized TW arbitrary color classes with #fallback inside var(...)
        const r90TwTok = join(r90Dir, "tw-tok.tsx");
        writeFileSync(
          r90TwTok,
          'export const Ok = () => <div className="bg-[var(--a,#ff00aa)] text-[hsl(var(--primary,#ff00aa))]" />;\n',
          "utf8"
        );
        const r90TwTokRes = scanTarget(r90TwTok);
        assert.equal(r90TwTokRes.drift.tailwind.arbitraryColors, 0, "R90 A2-M5: tokenized arbitrary color must not fail");
        assert.equal(r90TwTokRes.drift.hardcodedColorHits, 0);

        const r90TwBad = join(r90Dir, "tw-bad.tsx");
        writeFileSync(r90TwBad, 'export const Bad = () => <div className="bg-[linear-gradient(var(--a),#ff00aa)]" />;\n', "utf8");
        assert.equal(scanTarget(r90TwBad).drift.tailwind.arbitraryColors, 1);

        // R90 A2-L6: <style jsx> and dangerouslySetInnerHTML template ${...}px spacing
        const r90JsxSp = join(r90Dir, "jsx-spacing.tsx");
        writeFileSync(
          r90JsxSp,
          [
            "export const A = ({ big }: any) => (<style jsx>{`:root { --s: ${13}px; } .btn { padding: ${big ? 13 : 8}px; }`}</style>);",
            "export const B = ({ big }: any) => (<style dangerouslySetInnerHTML={{ __html: `.btn { gap: ${big ? 13 : 8}px; }` }} />);",
            "",
          ].join("\n"),
          "utf8"
        );
        const r90JsxSpRes = scanTarget(r90JsxSp);
        assert.equal(r90JsxSpRes.drift.offGridSpacingHits, 2, `R90 A2-L6: expected 2 off-grid hits (jsx + dangerouslySetInnerHTML), got ${r90JsxSpRes.drift.offGridSpacingHits}`);

        // R92 A2-M1: non-dangerous <style jsx> must not re-run cleanStyleBlockTextPreservingLines in varRefSurface
        const r92Dir = join(r90Dir, "r92-jsx-vars");
        mkdirSync(r92Dir, { recursive: true });
        writeFileSync(join(r92Dir, "vars.css"), ":root { --brand: #1d4ed8; --ghost: #ef4444; }\n", "utf8");
        writeFileSync(
          join(r92Dir, "Comp.tsx"),
          [
            "export const Card = () => (",
            "  <>",
            '    <style jsx>{`.btn::before { content: "var(--ghost)"; color: var(--brand); }`}</style>',
            '    <style jsx>{".alt::before { content: \\"var(--ghost)\\"; color: var(--brand); }"}</style>',
            '    <style dangerouslySetInnerHTML={{ __html: \'.dng::before { content: "var(--ghost)"; color: var(--brand); }\' }} />',
            "  </>",
            ");",
            "",
          ].join("\n"),
          "utf8"
        );
        const r92Res = scanTarget(r92Dir);
        assert.equal(
          r92Res.drift.colorTokenRefs,
          3,
          `R92 A2-M1: expected 3 real var(--brand) refs across template/string/dangerous <style jsx>, got ${r92Res.drift.colorTokenRefs}`
        );
        assert.equal(
          r92Res.drift.orphanCssVariableCount,
          1,
          `R92 A2-M1: --ghost inside CSS content string must stay masked (orphan), got ${JSON.stringify(r92Res.drift)}`
        );

        // R94 A3-M1: dynamic tokenized functional color expressions must not false-positive in audit-tokens
        const r94OkDir = join(r90Dir, "r94-dyn-ok");
        mkdirSync(r94OkDir, { recursive: true });
        writeFileSync(
          join(r94OkDir, "DynOk.tsx"),
          [
            "export const A = styled.div`background: rgba(${themeToken}, 0.5);`;",
            "export const B = styled.div`color: oklch(${lchToken} / 0.5);`;",
            "export const C = styled.div`border-color: color-mix(in srgb, ${tok}, transparent);`;",
            "export const D = () => <style jsx>{`.card { background: rgba(${tok}, 0.5); }`}</style>;",
            "export const E = () => <div style={{ color: `rgba(${tok}, 0.5)` }} />;",
            "export const F = styled.div(() => ({ color: `rgba(${tok}, 0.5)` }));",
            "",
          ].join("\n"),
          "utf8"
        );
        writeFileSync(join(r94OkDir, "DynSvelte.svelte"), '<div style="color: rgba({tok}, 0.5)"></div>\n', "utf8");
        const r94OkRes = scanTarget(r94OkDir);
        assert.equal(
          r94OkRes.drift.hardcodedColorHits,
          0,
          `R94 A3-M1 ok: expected 0 hardcodedColorHits, got ${JSON.stringify(r94OkRes.ciFindings.active)}`
        );

        const r94BadDir = join(r90Dir, "r94-dyn-bad");
        mkdirSync(r94BadDir, { recursive: true });
        writeFileSync(
          join(r94BadDir, "DynBad.tsx"),
          [
            "export const X1 = styled.div`background: rgba(255, 0, 0, ${alpha});`;",
            'export const X2 = styled.div`background: rgba(${"255, 0, 0"}, 0.5);`;',
            "export const X3 = styled.div`background: rgba(${255}, 0, 0, 0.5);`;",
            "export const X4 = styled.div`background: color-mix(in srgb, ${tok}, rgb(255, 0, 0));`;",
            "",
          ].join("\n"),
          "utf8"
        );
        const r94BadRes = scanTarget(r94BadDir);
        assert.equal(
          r94BadRes.drift.hardcodedColorHits,
          4,
          `R94 A3-M1 bad: expected 4 hardcodedColorHits, got ${JSON.stringify(r94BadRes.ciFindings.active)}`
        );
        const r94AlphaMsg = r94BadRes.ciFindings.active.find((f) => f.ruleId === "dsaf/hardcoded-color")?.message || "";
        assert.ok(
          r94AlphaMsg.includes("rgba(255, 0, 0, ${alpha})"),
          `R94 A3-M1 message: expected 'rgba(255, 0, 0, \${alpha})' in '${r94AlphaMsg}'`
        );

        // R95 A3-H2 parity: nested bracket TW arbitrary utilities (e.g. theme(colors.blue[500]))
        const r95TwDir = join(r90Dir, "r95-tw-nested");
        mkdirSync(r95TwDir, { recursive: true });
        writeFileSync(
          join(r95TwDir, "TwNested.tsx"),
          [
            'export const Bad1 = () => <div className="bg-[linear-gradient(theme(colors.blue[500]),#ff0000)]" />;',
            'export const Bad2 = () => <div className="bg-[linear-gradient(#ff0000,theme(colors.blue[500]))]" />;',
            'export const Ok = () => <div className="bg-[theme(colors.blue[500])]" />;',
            "",
          ].join("\n"),
          "utf8"
        );
        const r95TwRes = scanTarget(r95TwDir);
        assert.equal(
          r95TwRes.drift.tailwind.arbitraryColors,
          2,
          `R95 A3-H2: expected 2 nested-bracket arbitraryColors, got ${JSON.stringify(r95TwRes.drift.tailwind)}`
        );
        assert.equal(
          r95TwRes.drift.hardcodedColorHits,
          0,
          `R95 A3-H2: nested TW arbitrary color #ff0000 must stay masked from raw hex drift, got ${r95TwRes.drift.hardcodedColorHits}`
        );
      } finally {
        rmSync(r90Dir, { recursive: true, force: true });
      }
    }
  });

  section("r99", () => {
    // R99 A2-L2: template-literal hex colors (`#rrggbb`) in swatches, SVGs, and JS/JSX expressions
    {
      assert.equal(countColorHitsInSegment("const palette = [`#ff0000`, `#00ff00`];"), 2, "R99 A2-L2: template-literal swatch hex hits");
      assert.equal(countColorHitsInSegment("<svg><path fill={`#123456`} /></svg>", true), 1, "R99 A2-L2: template-literal SVG fill hex hit");
      assert.equal(countColorHitsInSegment('<a href={`#123456`}>Jump</a>', true), 0, "R99 A2-L2: template-literal href fragment must stay masked");

      const r99Dir = join(scratch, "r99-backtick-hex");
      mkdirSync(r99Dir, { recursive: true });
      writeFileSync(
        join(r99Dir, "SwatchSvg.tsx"),
        [
          "export const SWATCH_PALETTE = [`#ff0000`, `#00ff00`];",
          "export const Icon = () => <svg viewBox=\"0 0 10 10\"><path fill={`#123456`} /></svg>;",
          "export const Card = () => <div style={{ color: `#abcdef` }} />;",
          "",
        ].join("\n"),
        "utf8"
      );
      const r99Res = scanTarget(r99Dir);
      assert.equal(r99Res.drift.swatchPaletteHits, 2, `R99 A2-L2: expected 2 swatchPaletteHits, got ${JSON.stringify(r99Res.drift)}`);
      assert.equal(r99Res.drift.svgPaletteHits, 1, `R99 A2-L2: expected 1 svgPaletteHits, got ${JSON.stringify(r99Res.drift)}`);
      assert.equal(r99Res.drift.hardcodedColorHits, 1, `R99 A2-L2: expected 1 hardcodedColorHits for template style, got ${JSON.stringify(r99Res.drift)}`);
    }
  });

  section("r100", () => {
    // R100 A2-M1/M2/L1 & A3-M2 parity: Svelte use:style/use:css exclusion, --out/--sarif collision, CLI flag-value/conflict validation, '+'-concat parity
    {
      const r100Dir = join(scratch, "r100-parity");
      mkdirSync(r100Dir, { recursive: true });
      writeFileSync(
        join(r100Dir, "UseDirective.svelte"),
        '<div use:style={{ padding: "13px" }} use:css={{ margin: "13px" }}>hi</div>\n',
        "utf8"
      );
      const r100UseRes = scanTarget(r100Dir);
      assert.equal(r100UseRes.drift.offGridSpacingHits, 0, `R100 A2-M1: use:style/use:css must not trigger offGridSpacingHits: ${JSON.stringify(r100UseRes.ciFindings.active)}`);

      writeFileSync(join(r100Dir, "RealStyle.svelte"), '<div style={{ padding: "13px" }}>hi</div>\n', "utf8");
      const r100RealRes = scanTarget(r100Dir);
      assert.equal(r100RealRes.drift.offGridSpacingHits, 1, `R100 A2-M1: real braced style={{ padding: "13px" }} must flag: ${JSON.stringify(r100RealRes.drift)}`);

      const r100ConcatDir = join(scratch, "r100-concat");
      mkdirSync(r100ConcatDir, { recursive: true });
      writeFileSync(
        join(r100ConcatDir, "Concat.tsx"),
        [
          'export const Ok = ({ r }: any) => <div style={{ color: "rgb(" + r + ", 0, 0)" }} />;',
          'export const Bad1 = () => <div style={{ color: "rgb(255, " + "0, 0)" }} />;',
          'export const Bad2 = ({ alpha }: any) => <div style={{ color: "rgba(255, 0, 0, " + alpha + ")" }} />;',
          "",
        ].join("\n"),
        "utf8"
      );
      const r100ConcatRes = scanTarget(r100ConcatDir);
      assert.equal(
        r100ConcatRes.drift.hardcodedColorHits,
        2,
        `R100 concat parity: expected 2 hardcodedColorHits, got ${JSON.stringify(r100ConcatRes.ciFindings.active)}`
      );

      const tokSelfPath = fileURLToPath(TOKENS_MODULE_URL);
      const colFile = join(r100Dir, "collision.json");
      const colRes = spawnSync(process.execPath, [tokSelfPath, r100Dir, "--out", colFile, "--sarif", colFile], { encoding: "utf8" });
      assert.equal(colRes.status, 2, `R100 A2-M2: --out/--sarif same path must exit 2: ${colRes.stderr}`);
      assert.equal(existsSync(colFile), false, "R100 A2-M2: failing collision check must not write output");

      const colAlias = join(r100Dir, "sub/../collision.json");
      const colAliasRes = spawnSync(process.execPath, [tokSelfPath, r100Dir, "--out", colFile, "--sarif", colAlias], { encoding: "utf8" });
      assert.equal(colAliasRes.status, 2, "R100 A2-M2: normalized --out/--sarif alias must exit 2");

      if (process.platform === "darwin" || process.platform === "win32") {
        const colCase = join(r100Dir, "COLLISION.JSON");
        const colCaseRes = spawnSync(process.execPath, [tokSelfPath, r100Dir, "--out", colFile, "--sarif", colCase], { encoding: "utf8" });
        assert.equal(colCaseRes.status, 2, "R100 A2-M2: case-variant --out/--sarif collision must exit 2");
      }

      for (const badCliArgs of [
        [r100Dir, "--out=--json"],
        [r100Dir, "--out=-h"],
        [r100Dir, "--sarif=--json"],
        [r100Dir, "--scope=--json"],
        [r100Dir, "--format=--json"],
        ["--json"],
        [r100Dir, "--json", "--github"],
        [r100Dir, "--format", "sarif", "--json"],
        [r100Dir, "--format", "json", "--github"],
      ]) {
        const res = spawnSync(process.execPath, [tokSelfPath, ...badCliArgs], { encoding: "utf8" });
        assert.equal(res.status, 2, `R100 A2-L1: '${badCliArgs.join(" ")}' must exit 2`);
      }
      assert.equal(existsSync(resolve("--json")), false, "R100 A2-L1: --out=--json must not create literal '--json' file");
      assert.equal(existsSync(resolve("-h")), false, "R100 A2-L1: --out=-h must not create literal '-h' file");
    }
  });

  section("r101", () => {
    // R101 A2-M1: DTCG __proto__ / constructor / prototype keys must never pollute Object.prototype
    {
      const r101ProtoDir = join(scratch, "r101-proto");
      mkdirSync(r101ProtoDir, { recursive: true });
      writeFileSync(
        join(r101ProtoDir, "tokens.json"),
        '{"__proto__": {"dsafPolluted": "pwned", "$extends": "#/nonexistent"}, "color": {"__proto__": {"nestedPolluted": 1}, "brand": {"$type": "color", "$value": "#112233"}}}\n',
        "utf8"
      );
      const r101ProtoRes = scanTarget(r101ProtoDir);
      assert.equal(({}).dsafPolluted, undefined, "R101 A2-M1: top-level __proto__ must not pollute Object.prototype");
      assert.equal(({}).nestedPolluted, undefined, "R101 A2-M1: nested __proto__ must not pollute Object.prototype");
      assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, "dsafPolluted"), false);
      assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, "$extends"), false);
      assert.equal(r101ProtoRes.dtcg.blockingIssues.length, 0, `R101 A2-M1: expected 0 blockingIssues, got ${JSON.stringify(r101ProtoRes.dtcg.blockingIssues)}`);
    }
  });

  section("r103", () => {
    // R103 A2-M1: CRLF line continuations in JS/TSX/CSS-in-JS/Svelte quoted strings
    {
      const r103CrlfDir = join(scratch, "r103-crlf");
      mkdirSync(r103CrlfDir, { recursive: true });
      const crlfCont = "\\" + "\r\n";
      const customPropSrc = `export const Demo = () => <div style={{ "--brand": "a ${crlfCont}, hello", color: "#00ff00" }} />;\n`;
      const tplContentSrc = `import styled from "styled-components";\nexport const Box = styled.div\`content: "line1 ${crlfCont} #ff0000";\`;\n`;
      const spacingTernSrc = `export const Pad = ({ label }) => <div style={{ paddingTop: label === "a ${crlfCont}}" ? "13px" : "8px" }} />;\n`;
      const svelteStyleSrc = `<div style="font-family: 'a${crlfCont}{x}'; padding: 13px;" />\n`;
      writeFileSync(join(r103CrlfDir, "a.tsx"), customPropSrc, "utf8");
      writeFileSync(join(r103CrlfDir, "b.tsx"), tplContentSrc, "utf8");
      writeFileSync(join(r103CrlfDir, "c.tsx"), spacingTernSrc, "utf8");
      writeFileSync(join(r103CrlfDir, "d.svelte"), svelteStyleSrc, "utf8");
      const r103Res = scanTarget(r103CrlfDir);
      const activeRules = (f) => r103Res.ciFindings.active.filter((x) => x.file === f).map((x) => x.ruleId);
      assert.equal(activeRules("a.tsx").includes("dsaf/hardcoded-color"), true, "R103 A2-M1: CRLF continuation inside custom prop string must still flag sibling #00ff00");
      assert.deepEqual(activeRules("b.tsx"), [], "R103 A2-M1: CRLF continuation inside CSS-in-JS content string must stay masked");
      assert.deepEqual(activeRules("c.tsx"), ["dsaf/off-grid-spacing"], "R103 A2-M1: CRLF continuation with } in condition must still flag 13px off-grid spacing");
      assert.deepEqual(activeRules("d.svelte"), ["dsaf/off-grid-spacing"], "R103 A2-M1: CRLF continuation inside Svelte style='...' must not corrupt quoted brace parity");
    }
  });

  section("r104", () => {
    // R104 A2-M2: direct calls to resolveDtcgExtends / validateDtcgTokens / analyzeDtcgModesAndContrast with raw __proto__ keys must never pollute or inherit Object.prototype
    {
      const protoPayload = JSON.parse(
        '{"__proto__":{"dsafPollutedExt":true},"base":{"$type":"color","a":{"$value":"#112233","$extensions":{"__proto__":{"extProto":1},"mode":{"dark":"#445566"}}}},"ext":{"$extends":"{base}","__proto__":{"x":1},"b":{"$value":"#778899"}}}'
      );
      const resolvedExt = resolveDtcgExtends(protoPayload);
      assert.equal(Object.getPrototypeOf(resolvedExt), Object.prototype, "R104 A2-M2: resolved root prototype must stay Object.prototype");
      assert.equal(({}).dsafPollutedExt, undefined, "R104 A2-M2: Object.prototype must not be polluted");
      assert.equal(resolvedExt.dsafPollutedExt, undefined, "R104 A2-M2: __proto__ payload must not attach properties to resolved root");
      assert.equal(Object.prototype.hasOwnProperty.call(resolvedExt, "__proto__"), false);
      assert.equal(resolvedExt.ext?.x, undefined, "R104 A2-M2: group __proto__ must be stripped");
      assert.equal(resolvedExt.ext?.a?.$value, "#112233", "R104 A2-M2: inherited leaf $value preserved");
      assert.equal(resolvedExt.ext?.a?.$extensions?.mode?.dark, "#445566", "R104 A2-M2: inherited $extensions.mode preserved");
      assert.equal(resolvedExt.ext?.a?.$extensions?.extProto, undefined, "R104 A2-M2: nested __proto__ in $extensions stripped");

      const valPayload = JSON.parse(
        '{"__proto__":{"pollutedVal":1},"light":{"bg":{"$type":"color","$value":"#ffffff"},"fg":{"$type":"color","$value":"#111827"}},"dark":{"bg":{"$type":"color","$value":"#0f172a"},"fg":{"$type":"color","$value":"#f8fafc"}},"sem":{"$extends":"{light}","__proto__":{"leak":1},"text":{"primary":{"$type":"color","$value":"{fg}","$extensions":{"__proto__":{"extLeak":1},"mode":{"dark":"{dark.fg}"}}}}}}'
      );
      const valRes = validateDtcgTokens(valPayload);
      const modeRes = analyzeDtcgModesAndContrast(valPayload);
      assert.equal(valRes.blockingIssues.length, 0, `R104 A2-M2 validateDtcgTokens blockingIssues: ${JSON.stringify(valRes.blockingIssues)}`);
      assert.equal(({}).pollutedVal, undefined);
      assert.equal(({}).leak, undefined);
      assert.equal(({}).extLeak, undefined);
      assert.ok(modeRes.parity.lightCount >= 2 && modeRes.parity.darkCount >= 2, "R104 A2-M2 analyzeDtcgModesAndContrast must count modes cleanly");
    }
  });

  section("r145", () => {
    // Round 145: + "px" spacing concatenation, swatch regex/template interp handling, standalone .light leaf mode parity, and canonical symlink deduplication
    {
      const r145Dir = join(scratch, "r145");
      mkdirSync(join(r145Dir, "spacing"), { recursive: true });
      writeFileSync(
        join(r145Dir, "spacing/App.tsx"),
        [
          'import styled from "styled-components";',
          'export const Box = styled.div`padding: ${(cond ? 13 : 8) + \'px\'};`;',
          'export const Demo = ({ cond }: { cond: boolean }) => (',
          '  <div style={{ padding: 13 + "px", marginTop: (cond ? 11 : 8) + "px", gap: 13 + 7, left: 13 + "rem" }} />',
          ');',
        ].join("\n") + "\n"
      );
      const spacingRes = scanTarget(join(r145Dir, "spacing"));
      assert.equal(spacingRes.drift.offGridSpacingHits, 3, `R145 #1 expected 3 off-grid px hits (13+13+11), got ${JSON.stringify(spacingRes.drift)}`);
      const spacingOffGrid = spacingRes.ciFindings.active.filter((x) => x.ruleId === "dsaf/off-grid-spacing");
      assert.equal(spacingOffGrid.length, 3);

      mkdirSync(join(r145Dir, "swatch"), { recursive: true });
      writeFileSync(
        join(r145Dir, "swatch/Card.tsx"),
        [
          "const COLOR_PALETTE = {",
          "  re: /^#['\"]/,",
          "  re2: /\\{/,",
          '  tpl: `${sep === "`" ? "#111111" : "#222222"}`,',
          '  swatch: "#333333",',
          "};",
          "export function Button() {",
          '  return <button style={{ color: "#ff0000" }}>Buy</button>;',
          "}",
        ].join("\n") + "\n"
      );
      const swatchRes = scanTarget(join(r145Dir, "swatch"));
      assert.equal(swatchRes.drift.hardcodedColorHits, 1, `R145 #2 expected #ff0000 after swatch regex/template, got ${JSON.stringify(swatchRes.drift)}`);
      const btnColor = swatchRes.ciFindings.active.filter((x) => x.ruleId === "dsaf/hardcoded-color");
      assert.equal(btnColor.length, 1);
      assert.equal(btnColor[0].line, 8);

      const leafMismatchVal = validateDtcgTokens({
        tokens: {
          light: { accent: { $type: "color", $value: "#ffffff" } },
          dark: { primary: { $type: "color", $value: "#000000" } },
        },
        palette: {
          light: { $type: "color", $value: "{tokens.accent}" },
        },
      });
      assert.ok(
        leafMismatchVal.blockingIssues.some((i) => i.type === "unresolved_reference" && i.path === "palette.light" && i.target === "tokens.accent"),
        `R145 #3 expected unresolved_reference for standalone palette.light: ${JSON.stringify(leafMismatchVal.blockingIssues)}`
      );
      const leafPairedVal = validateDtcgTokens({
        tokens: {
          light: { accent: { $type: "color", $value: "#ffffff" } },
          dark: { primary: { $type: "color", $value: "#000000" } },
        },
        color: {
          bg: {
            light: { $type: "color", $value: "{tokens.accent}" },
            dark: { $type: "color", $value: "{tokens.primary}" },
          },
        },
      });
      assert.equal(leafPairedVal.blockingIssues.length, 0, `R145 #3 paired leaf .light/.dark expected 0 issues: ${JSON.stringify(leafPairedVal.blockingIssues)}`);

      mkdirSync(join(r145Dir, "sym/src"), { recursive: true });
      writeFileSync(join(r145Dir, "sym/src/bad.css"), ".a { color: #ff0000; }\n");
      const symOk =
        trySymlink("bad.css", join(r145Dir, "sym/src/a-alias.css"), "file") &&
        trySymlink(resolve(join(r145Dir, "sym/src")), join(r145Dir, "sym/a-dir"), "dir");
      if (symOk) {
        const symScan = scanTarget(join(r145Dir, "sym"));
        assert.equal(symScan.filesScanned.uiAndStyle, 1, `R145 scanTarget symlink dedupe expected 1 file: ${JSON.stringify(symScan.filesScanned)}`);
        assert.equal(symScan.drift.hardcodedColorHits, 1, `R145 scanTarget symlink dedupe expected 1 color hit: ${JSON.stringify(symScan.drift)}`);
      }
    }
  });

  section("r146", () => {
    // Round 146: markup-aware custom-property blanking across Vue :style and JSX prose apostrophes
    {
      const r146Dir = join(scratch, "r146");
      mkdirSync(r146Dir, { recursive: true });
      writeFileSync(
        join(r146Dir, "Comp.vue"),
        '<template><div :style="{ color: \'red\', \'--x\': \'#222\', \'--y\': \'1px !important\' }" /></template>\n'
      );
      writeFileSync(
        join(r146Dir, "Page.tsx"),
        'export const Page = () => <><p>Users\' guide</p><div style={{ color: "red", "--x": "#222", "--y": "1px !important" }} /></>;\n'
      );
      const r146Res = scanTarget(r146Dir);
      assert.equal(r146Res.drift.hardcodedColorHits, 0, `R146 expected 0 hardcodedColorHits: ${JSON.stringify(r146Res.drift)}`);
      assert.equal(r146Res.drift.importantOverrides, 0, `R146 expected 0 importantOverrides: ${JSON.stringify(r146Res.drift)}`);

      writeFileSync(join(r146Dir, "Neg.tsx"), 'export const Neg = () => <div style={{ "--x": "#222", color: "#ff0000" }} />;\n');
      const r146Neg = scanTarget(r146Dir);
      assert.equal(r146Neg.drift.hardcodedColorHits, 1, `R146 expected 1 hardcodedColorHit for #ff0000: ${JSON.stringify(r146Neg.drift)}`);
    }
  });

  section("r147", () => {
    // Round 147: multi-file root $extends origin attribution (blocking issues, competing roots, valid inheritance)
    {
      const r147Dir = join(scratch, "r147");
      const caseA = join(r147Dir, "unresolved-root");
      mkdirSync(caseA, { recursive: true });
      writeFileSync(join(caseA, "alpha.tokens.json"), JSON.stringify({ color: { bg: { $type: "color", $value: "#ffffff" } } }));
      writeFileSync(join(caseA, "zeta.tokens.json"), JSON.stringify({ $extends: "{missing.base}" }));
      const resA = scanTarget(caseA);
      assert.equal(
        resA.dtcg.blockingIssues.some(
          (iss) => iss.type === "unresolved_extends" && iss.path === "(root)" && iss.file === "zeta.tokens.json"
        ),
        true,
        `R147 caseA expected root unresolved_extends on zeta.tokens.json: ${JSON.stringify(resA.dtcg.blockingIssues)}`
      );
      assert.equal(
        resA.ciFindings.active.some(
          (f) => f.ruleId === "dsaf/dtcg-unresolved-ref" && f.file === "zeta.tokens.json" && /\(root\)/.test(f.message)
        ),
        true,
        `R147 caseA ciFindings expected zeta.tokens.json: ${JSON.stringify(resA.ciFindings.active)}`
      );
      assert.equal(
        resA.ciFindings.active.some((f) => f.ruleId === "dsaf/dtcg-unresolved-ref" && f.file === "alpha.tokens.json"),
        false,
        `R147 caseA alpha.tokens.json must not receive zeta root error`
      );

      const caseB = join(r147Dir, "competing-root");
      mkdirSync(caseB, { recursive: true });
      writeFileSync(join(caseB, "alpha.tokens.json"), JSON.stringify({ color: { bg: { $type: "color", $value: "#ffffff" } } }));
      writeFileSync(join(caseB, "beta.tokens.json"), JSON.stringify({ $extends: "{missing.first}" }));
      writeFileSync(join(caseB, "zeta.tokens.json"), JSON.stringify({ $extends: "{missing.second}" }));
      const resB = scanTarget(caseB);
      const rootIssB = resB.dtcg.blockingIssues.find((iss) => iss.path === "(root)");
      assert.ok(rootIssB, `R147 caseB expected root blocking issue: ${JSON.stringify(resB.dtcg.blockingIssues)}`);
      assert.equal(rootIssB.target, "{missing.first}", "R147 caseB first non-mode root $extends survives merge");
      assert.equal(rootIssB.file, "beta.tokens.json", "R147 caseB origin must match surviving beta.tokens.json");

      const caseC = join(r147Dir, "valid-root");
      mkdirSync(caseC, { recursive: true });
      writeFileSync(join(caseC, "alpha.tokens.json"), JSON.stringify({ base: { accent: { $type: "color", $value: "#2563eb" } } }));
      writeFileSync(join(caseC, "zeta.tokens.json"), JSON.stringify({ $extends: "{base}" }));
      const resC = scanTarget(caseC);
      assert.equal(resC.dtcg.blockingIssues.length, 0, `R147 caseC expected 0 blockingIssues: ${JSON.stringify(resC.dtcg.blockingIssues)}`);
      const zetaRep = resC.dtcgFiles.find((r) => r.file === "zeta.tokens.json");
      const alphaRep = resC.dtcgFiles.find((r) => r.file === "alpha.tokens.json");
      assert.equal(zetaRep?.tokenCount, 1, `R147 caseC expected inherited root token attributed to zeta.tokens.json: ${JSON.stringify(resC.dtcgFiles)}`);
      assert.equal(alphaRep?.tokenCount, 1, `R147 caseC expected base token attributed to alpha.tokens.json: ${JSON.stringify(resC.dtcgFiles)}`);
    }
  });

  section("r148", () => {
    // Round 148: markup-aware isValidJsObjKeyPos in definedVars/CSS scanning + unspaced hex parity
    {
      const r148Dir = join(scratch, "r148");
      const vueCase = join(r148Dir, "vue-var");
      mkdirSync(vueCase, { recursive: true });
      writeFileSync(
        join(vueCase, "App.vue"),
        "<template>\n  <div :style=\"{ color: '#ff0000', '--v2': '#112233' }\" />\n</template>\n"
      );
      const vueRes = scanTarget(vueCase);
      assert.equal(vueRes.drift.definedCssVariables, 1, `R148 vue expected definedCssVariables=1: ${JSON.stringify(vueRes.drift)}`);
      assert.equal(vueRes.drift.orphanCssVariableCount, 1);
      assert.equal(vueRes.drift.orphanCssVariablesSample.includes("--v2"), true);
      assert.equal(vueRes.drift.hardcodedColorHits, 1);
      assert.equal(
        vueRes.ciFindings.active.some((f) => f.ruleId === "dsaf/semantic-orphan-var" && f.message.includes("--v2")),
        true,
        `R148 vue expected semantic-orphan-var for --v2: ${JSON.stringify(vueRes.ciFindings.active)}`
      );

      const tsxCase = join(r148Dir, "tsx-var");
      mkdirSync(tsxCase, { recursive: true });
      writeFileSync(
        join(tsxCase, "Page.tsx"),
        'export const P = () => <><p>Users\' guide</p><div style={{ color: "red", "--v3": "#112233" }} /></>;\n'
      );
      const tsxRes = scanTarget(tsxCase);
      assert.equal(tsxRes.drift.definedCssVariables, 1, `R148 tsx expected definedCssVariables=1: ${JSON.stringify(tsxRes.drift)}`);
      assert.equal(tsxRes.drift.orphanCssVariableCount, 1);

      const hexCase = join(r148Dir, "unspaced-hex");
      mkdirSync(hexCase, { recursive: true });
      writeFileSync(
        join(hexCase, "a.scss"),
        ".a { background: #{#abcdef}; border: 1px solid#ff0000; outline: calc(1 * 1px)#123456; }\n"
      );
      const hexRes = scanTarget(hexCase);
      assert.equal(hexRes.drift.hardcodedColorHits, 3, `R148 scss expected 3 hardcodedColorHits: ${JSON.stringify(hexRes.drift)}`);

      const jsxTwCase = join(r148Dir, "jsx-tw-hex");
      mkdirSync(jsxTwCase, { recursive: true });
      writeFileSync(
        join(jsxTwCase, "Comp.tsx"),
        'export const A = () => <div style={{ border: "1px solid#ff0000" }} className="border-[1px_solid#223344]" />;\n'
      );
      const jsxTwRes = scanTarget(jsxTwCase);
      assert.equal(jsxTwRes.drift.hardcodedColorHits, 1, `R148 jsx expected 1 hardcodedColorHit: ${JSON.stringify(jsxTwRes.drift)}`);
      assert.equal(jsxTwRes.drift.tailwind.arbitraryColors, 1, `R148 tw expected 1 arbitraryColor: ${JSON.stringify(jsxTwRes.drift.tailwind)}`);

      const negCase = join(r148Dir, "neg-hex");
      mkdirSync(negCase, { recursive: true });
      writeFileSync(join(negCase, "entity.html"), '<div style="padding: 8px;&#160;color: var(--fg)" />\n');
      writeFileSync(
        join(negCase, "priv.tsx"),
        'class X { #abc = "var(--fg)"; render() { return <div style={{ color: this.#abc }} />; } }\n'
      );
      const negRes = scanTarget(negCase);
      assert.equal(negRes.drift.hardcodedColorHits, 0, `R148 neg controls expected 0 hardcodedColorHits: ${JSON.stringify(negRes.drift)}`);
    }
  });

  section("r149", () => {
    // Round 149: Tailwind hash-variant masking inside @apply + recursive color-mix/light-dark functional colors
    {
      const r149Dir = join(scratch, "r149");
      const varDir = join(r149Dir, "tw-hash-variant");
      mkdirSync(varDir, { recursive: true });
      writeFileSync(join(varDir, "a.css"), ".btn { @apply [&>#abcdef]:p-4; }\n");
      writeFileSync(join(varDir, "Comp.vue"), "<template><button /></template>\n<style>.btn { @apply [&>#123456]:p-4; }</style>\n");
      writeFileSync(join(varDir, "Styled.tsx"), "export const B = styled.div`@apply [&>#654321]:p-4;`;\n");
      const varRes = scanTarget(varDir);
      assert.equal(varRes.drift.hardcodedColorHits, 0, `R149 tw-hash-variant expected 0 hardcodedColorHits: ${JSON.stringify(varRes.drift)}`);
      assert.equal(varRes.ciFindings.active.length, 0, `R149 tw-hash-variant expected 0 active findings: ${JSON.stringify(varRes.ciFindings.active)}`);

      const mixedVarDir = join(r149Dir, "tw-hash-mixed");
      mkdirSync(mixedVarDir, { recursive: true });
      writeFileSync(join(mixedVarDir, "mix.css"), ".btn { @apply [&>#abcdef]:bg-[#123456]; color: #ff0000; }\n");
      const mixedRes = scanTarget(mixedVarDir);
      assert.equal(mixedRes.drift.hardcodedColorHits, 1, `R149 mixed expected 1 hardcodedColorHit (#ff0000): ${JSON.stringify(mixedRes.drift)}`);
      assert.equal(mixedRes.drift.tailwind.arbitraryColors, 1, `R149 mixed expected 1 tw arbitraryColor: ${JSON.stringify(mixedRes.drift.tailwind)}`);

      const mixFnDir = join(r149Dir, "color-mix");
      mkdirSync(mixFnDir, { recursive: true });
      writeFileSync(
        join(mixFnDir, "mix.css"),
        ".a {\n  color: color-mix(\n    in srgb,\n    #123456 50%,\n    rgb(10, 20, 30)\n  );\n}\n"
      );
      const mixFnRes = scanTarget(mixFnDir);
      assert.equal(mixFnRes.drift.hardcodedColorHits, 2, `R149 color-mix expected 2 hardcodedColorHits: ${JSON.stringify(mixFnRes.drift)}`);

      const ldFnDir = join(r149Dir, "light-dark-fn");
      mkdirSync(ldFnDir, { recursive: true });
      writeFileSync(join(ldFnDir, "ld.css"), ".x { color: light-dark(#ffffff, oklch(0.6 0.2 250)); }\n");
      const ldFnRes = scanTarget(ldFnDir);
      assert.equal(ldFnRes.drift.hardcodedColorHits, 2, `R149 light-dark expected 2 hardcodedColorHits: ${JSON.stringify(ldFnRes.drift)}`);

      const fbOkDir = join(r149Dir, "var-fb-ok");
      mkdirSync(fbOkDir, { recursive: true });
      writeFileSync(join(fbOkDir, "ok.css"), ".y { color: color-mix(in srgb, #123456 50%, var(--fg, rgb(10, 20, 30))); }\n");
      const fbOkRes = scanTarget(fbOkDir);
      assert.equal(fbOkRes.drift.hardcodedColorHits, 1, `R149 var fallback expected 1 hardcodedColorHit (#123456 only): ${JSON.stringify(fbOkRes.drift)}`);
    }
  });

  section("r150", () => {
    // Round 150: preserve semantic .dark/.light role segments in DTCG contrast pairing
    {
      const ldRoleRes = analyzeDtcgModesAndContrast({
        surface: {
          default: { $type: "color", $value: "light-dark(#ffffff, #111827)" },
          dark: { $type: "color", $value: "light-dark(#0f172a, #f8fafc)" },
        },
        text: {
          primary: { $type: "color", $value: "light-dark(#0f172a, #f8fafc)" },
          dark: { $type: "color", $value: "light-dark(#f8fafc, #0f172a)" },
        },
      });
      assert.equal(
        ldRoleRes.contrast.wcagFailures,
        0,
        `R150 light-dark semantic .dark expected 0 wcagFailures: ${JSON.stringify(ldRoleRes.contrast.failingPairs)}`
      );
      assert.equal(ldRoleRes.contrast.pairsEvaluated, 4, `R150 light-dark expected 4 intra-polarity pairs`);

      const extRoleRes = analyzeDtcgModesAndContrast({
        surface: {
          default: { $type: "color", $value: "#ffffff", $extensions: { modes: { light: "#ffffff", dark: "#111827" } } },
          dark: { $type: "color", $value: "#0f172a", $extensions: { modes: { light: "#0f172a", dark: "#f8fafc" } } },
        },
        text: {
          primary: { $type: "color", $value: "#0f172a", $extensions: { modes: { light: "#0f172a", dark: "#f8fafc" } } },
          dark: { $type: "color", $value: "#f8fafc", $extensions: { modes: { light: "#f8fafc", dark: "#0f172a" } } },
        },
      });
      assert.equal(
        extRoleRes.contrast.wcagFailures,
        0,
        `R150 $extensions.modes semantic .dark expected 0 wcagFailures: ${JSON.stringify(extRoleRes.contrast.failingPairs)}`
      );
      assert.equal(extRoleRes.contrast.pairsEvaluated, 4, `R150 $extensions.modes expected 4 intra-polarity pairs`);

      const dualRoleRes = analyzeDtcgModesAndContrast({
        surface: {
          light: { $type: "color", $value: "light-dark(#ffffff, #1e293b)" },
          dark: { $type: "color", $value: "light-dark(#0f172a, #f8fafc)" },
        },
        text: {
          light: { $type: "color", $value: "light-dark(#0f172a, #f8fafc)" },
          dark: { $type: "color", $value: "light-dark(#f8fafc, #0f172a)" },
        },
      });
      assert.equal(
        dualRoleRes.contrast.wcagFailures,
        0,
        `R150 dual semantic .light+.dark light-dark expected 0 wcagFailures: ${JSON.stringify(dualRoleRes.contrast.failingPairs)}`
      );
      assert.equal(dualRoleRes.contrast.pairsEvaluated, 4, `R150 dual semantic .light+.dark expected 4 pairs`);

      const prefixRoleRes = analyzeDtcgModesAndContrast({
        light: {
          surface: {
            default: { $type: "color", $value: "#ffffff" },
            dark: { $type: "color", $value: "#0f172a" },
          },
          text: {
            primary: { $type: "color", $value: "#0f172a" },
            dark: { $type: "color", $value: "#f8fafc" },
          },
        },
        dark: {
          surface: {
            default: { $type: "color", $value: "#111827" },
            dark: { $type: "color", $value: "#f8fafc" },
          },
          text: {
            primary: { $type: "color", $value: "#f8fafc" },
            dark: { $type: "color", $value: "#0f172a" },
          },
        },
      });
      assert.equal(
        prefixRoleRes.contrast.wcagFailures,
        0,
        `R150 dark.surface.dark prefix mode expected 0 wcagFailures: ${JSON.stringify(prefixRoleRes.contrast.failingPairs)}`
      );
      assert.equal(prefixRoleRes.contrast.pairsEvaluated, 4, `R150 dark.surface.dark prefix mode expected 4 pairs`);
    }
  });

  section("r152", () => {
    // Round 152: preserve root $extends $type without cross-file leaks & skip TS generics in hasTopComp
    {
      const r152Dir = join(scratch, "r152");
      const rootExtDir = join(r152Dir, "root-ext");
      mkdirSync(rootExtDir, { recursive: true });
      writeFileSync(
        join(rootExtDir, "base.tokens.json"),
        JSON.stringify({
          base: { accent: { $value: "#ff0000" }, pad: { $type: "dimension", $value: "8px" } },
          other: { gap: { $value: "8px" } },
        })
      );
      writeFileSync(
        join(rootExtDir, "theme.tokens.json"),
        JSON.stringify({ $extends: "{base}", $type: "color" })
      );
      const rootExtRes = scanTarget(rootExtDir);
      const themeRep = rootExtRes.dtcgFiles.find((f) => f.file.endsWith("theme.tokens.json"));
      assert.ok(themeRep, "R152 theme.tokens.json report must exist");
      assert.equal(themeRep.typedCount, 2, `R152 root $extends+$type expected typedCount=2: ${JSON.stringify(themeRep)}`);
      assert.equal(themeRep.missingTypeIssues.length, 0, `R152 root $extends+$type expected 0 missingTypeIssues: ${JSON.stringify(themeRep.missingTypeIssues)}`);
      assert.equal(
        rootExtRes.dtcg.missingTypeIssues.some((m) => m.path === "accent" || m.path === "pad"),
        false,
        `R152 inherited accent/pad must be typed: ${JSON.stringify(rootExtRes.dtcg.missingTypeIssues)}`
      );
      const extMergedFlat = flattenTokens({
        base: { accent: { $value: "#ff0000" }, pad: { $type: "dimension", $value: "8px" } },
        ...prepareFileTreeForMerge({ $extends: "{base}", $type: "color" }),
      });
      assert.equal(extMergedFlat.find((t) => t.path === "accent")?.type, "color");
      assert.equal(extMergedFlat.find((t) => t.path === "pad")?.type, "dimension");
      assert.ok(
        rootExtRes.dtcg.missingTypeIssues.some((m) => m.path === "other.gap"),
        `R152 base other.gap must still report missing_type (zero cross-file leak): ${JSON.stringify(rootExtRes.dtcg.missingTypeIssues)}`
      );

      const modeExtDir = join(r152Dir, "mode-ext");
      mkdirSync(modeExtDir, { recursive: true });
      writeFileSync(
        join(modeExtDir, "base.tokens.json"),
        JSON.stringify({ base: { accent: { $value: "#ff0000" } } })
      );
      writeFileSync(
        join(modeExtDir, "light.tokens.json"),
        JSON.stringify({ $extends: "{base}", $type: "color" })
      );
      writeFileSync(
        join(modeExtDir, "light-other.tokens.json"),
        JSON.stringify({ gap: { $value: "8px" } })
      );
      const modeExtRes = scanTarget(modeExtDir);
      assert.equal(
        modeExtRes.dtcg.missingTypeIssues.some((m) => m.path === "light.accent"),
        false,
        `R152 light.tokens.json root $extends+$type must type light.accent: ${JSON.stringify(modeExtRes.dtcg.missingTypeIssues)}`
      );
      assert.equal(
        modeExtRes.dtcg.missingTypeIssues.some((m) => m.path === "light.gap"),
        true,
        `R152 light-other.tokens.json light.gap must keep missing_type (zero leak): ${JSON.stringify(modeExtRes.dtcg.missingTypeIssues)}`
      );

      const tsGapDir = join(r152Dir, "ts-generic-spacing");
      mkdirSync(tsGapDir, { recursive: true });
      writeFileSync(
        join(tsGapDir, "Comp.tsx"),
        'export const X = () => <div style={{ padding: (getSpace<Props>("x") ? "13px" : "8px") || "16px" }} />;\n'
      );
      const tsGapRes = scanTarget(tsGapDir);
      assert.equal(tsGapRes.drift.offGridSpacingHits, 1, `R152 TS generic spacing expected 1 offGridSpacingHit: ${JSON.stringify(tsGapRes.drift)}`);
    }
  });

  section("r154", () => {
    // R154: non-root subgroup $extends+$type across multi-file merge + preserving var(--*) inside color-mix/light-dark recursion
    {
      const r154Dir = join(scratch, "r154");
      mkdirSync(r154Dir, { recursive: true });
      for (const [label, fileA, fileB] of [
        ["order-ab", "01-a.tokens.json", "02-b.tokens.json"],
        ["order-ba", "02-a.tokens.json", "01-b.tokens.json"],
      ]) {
        const subDir = join(r154Dir, label);
        mkdirSync(subDir, { recursive: true });
        writeFileSync(
          join(subDir, fileA),
          JSON.stringify({
            base: { fg: { $value: "#111111" } },
            comp: { $extends: "{base}", $type: "color", bg: { $value: "#ffffff" } },
          })
        );
        writeFileSync(
          join(subDir, fileB),
          JSON.stringify({
            comp: { pad: { $type: "dimension", $value: "12px" }, note: { $value: "hello" } },
          })
        );
        const res = scanTarget(subDir);
        assert.equal(res.dtcg.typedCount, 3, `R154 ${label} expected typedCount=3: ${JSON.stringify(res.dtcg)}`);
        const missPaths = new Set(res.dtcg.missingTypeIssues.map((m) => m.path));
        assert.equal(missPaths.has("comp.fg"), false, `R154 ${label} comp.fg must keep inherited color $type`);
        assert.equal(missPaths.has("base.fg"), true, `R154 ${label} base.fg must report missing_type`);
        assert.equal(missPaths.has("comp.note"), true, `R154 ${label} comp.note must not leak $extends $type from sibling file`);
      }

      const colorDir = join(r154Dir, "color-mix-var");
      mkdirSync(colorDir, { recursive: true });
      writeFileSync(
        join(colorDir, "a.css"),
        [
          ".a { color: light-dark(rgb(var(--a) / 0.5), #ff0000); }",
          ".b { color: color-mix(in srgb, oklch(from var(--brand) l c h), #ff0000 /* dsaf-ignore dsaf/hardcoded-color -- fallback dark contrast */); }",
          ".c { color: color-mix(in srgb, rgba(var(--rgb, 10, 20, 30), 0.5), #ff0000 /* dsaf-ignore dsaf/hardcoded-color -- fallback dark contrast */); }",
          ".d { color: color-mix(in srgb, color(from var(--brand) display-p3 r g b), #ff0000 /* dsaf-ignore dsaf/hardcoded-color -- fallback dark contrast */); }",
          ".e { color: color-mix(in srgb, var(--accent, rgb(1, 2, 3)), #ff0000 /* dsaf-ignore dsaf/hardcoded-color -- fallback dark contrast */); }",
        ].join("\n") + "\n"
      );
      const colorScan = scanTarget(colorDir);
      assert.equal(colorScan.drift.hardcodedColorHits, 5, `R154 color-mix/light-dark var preservation expected 5 raw hex hits (0 functional): ${JSON.stringify(colorScan.drift)}`);
      assert.equal(colorScan.ciFindings.counts.reflex, 1, `R154 expected 1 unwaived reflex finding: ${JSON.stringify(colorScan.ciFindings)}`);
      assert.equal(colorScan.ciFindings.counts.waived, 4, `R154 expected 4 waived hex findings: ${JSON.stringify(colorScan.ciFindings)}`);

      const negDir = join(r154Dir, "color-mix-neg");
      mkdirSync(negDir, { recursive: true });
      writeFileSync(
        join(negDir, "neg.css"),
        ".bad { color: color-mix(in srgb, #ff0000, rgb(1, 2, 3)); }\n"
      );
      const negScan = scanTarget(negDir);
      assert.equal(negScan.drift.hardcodedColorHits, 2, `R154 color-mix unwaived sibling rgb(1,2,3) expected 2 hits: ${JSON.stringify(negScan.drift)}`);
    }
  });

  section("r156", () => {
    // R156: (1) multi-level $extends $type propagation, (2) direct resolveDtcgExtends preserves base $type when child overrides $type,
    // (3) CSS-in-JS escaped @apply Tailwind utilities do not double-count as hardcodedColorHits
    {
      const r156Dir = join(scratch, "r156");
      mkdirSync(r156Dir, { recursive: true });

      const chainDir = join(r156Dir, "extends-chain");
      mkdirSync(chainDir, { recursive: true });
      writeFileSync(
        join(chainDir, "tokens.tokens.json"),
        JSON.stringify({
          base: { w0: { $value: 400 } },
          mid: { $extends: "{base}", $type: "fontWeight", w1: { $value: 700 } },
          leaf: { $extends: "{mid}", w2: { $value: "black" } },
          subleaf: { $extends: "{leaf}", w3: { $value: "bold" } },
        })
      );
      const chainRes = scanTarget(chainDir);
      const chainMiss = new Set(chainRes.dtcg.missingTypeIssues.map((m) => m.path));
      assert.equal(chainMiss.has("base.w0"), true);
      assert.equal(chainMiss.has("mid.w1"), false);
      assert.equal(chainMiss.has("leaf.w2"), false, `R156 leaf.w2 must inherit mid.$type: ${JSON.stringify(chainRes.dtcg.missingTypeIssues)}`);
      assert.equal(chainMiss.has("subleaf.w3"), false, `R156 subleaf.w3 must inherit mid.$type transitively: ${JSON.stringify(chainRes.dtcg.missingTypeIssues)}`);

      const directRes = resolveDtcgExtends({
        base: { $type: "fontWeight", heavy: { $value: "black" } },
        btn: { $extends: "{base}", $type: "dimension", pad: { $value: "8px" } },
      });
      assert.equal(directRes.btn.heavy.$type, "fontWeight", `R156 direct resolveDtcgExtends must preserve base heavy $type: ${JSON.stringify(directRes)}`);
      assert.equal(directRes.btn.$type, "dimension");

      const escTwDir = join(r156Dir, "esc-tw");
      mkdirSync(escTwDir, { recursive: true });
      writeFileSync(
        join(escTwDir, "Comp.tsx"),
        [
          'export const A = () => <style jsx>{\`@apply bg\\u002d\\u005b#ff00aa\\u005d;\`}</style>;',
          'const B = styled.div\`color: \\u0023112233; @apply bg\\u002d\\u005b#445566\\u005d;\`;',
        ].join("\n") + "\n"
      );
      const escTwRes = scanTarget(escTwDir);
      assert.equal(escTwRes.drift.tailwind.arbitraryColors, 2, `R156 escaped @apply TW count expected 2: ${JSON.stringify(escTwRes.drift)}`);
      assert.equal(escTwRes.drift.hardcodedColorHits, 1, `R156 escaped @apply TW must not double-count as hardcodedColorHits: ${JSON.stringify(escTwRes.drift)}`);
    }
  });

  section("r158", () => {
    // Round 158: Sibling surface scoping outside .components., tokens/auth*.json DTCG gating, @theme color utility refs, non-string $extends
    {
      const r158Dir = join(scratch, "r158");

      const compScopeDir = join(r158Dir, "comp-scope");
      mkdirSync(join(compScopeDir, "tokens"), { recursive: true });
      writeFileSync(
        join(compScopeDir, "tokens/tokens.json"),
        JSON.stringify({
          color: {
            $type: "color",
            card: { bg: { $value: "#ffffff" }, fg: { $value: "#111111" } },
            tooltip: { bg: { $value: "#111111" }, fg: { $value: "#ffffff" } },
          },
        })
      );
      const compScopeRes = scanTarget(compScopeDir);
      assert.equal(compScopeRes.dtcgModes.contrast.wcagFailures, 0, `R158 sibling surface groups must not cross-pair: ${JSON.stringify(compScopeRes.dtcgModes.contrast)}`);

      const compBadDir = join(r158Dir, "comp-bad");
      mkdirSync(join(compBadDir, "tokens"), { recursive: true });
      writeFileSync(
        join(compBadDir, "tokens/tokens.json"),
        JSON.stringify({
          color: {
            $type: "color",
            card: { bg: { $value: "#ffffff" }, fg: { $value: "#fafafa" } },
            tooltip: { bg: { $value: "#111111" }, fg: { $value: "#ffffff" } },
          },
        })
      );
      assert.equal(scanTarget(compBadDir).dtcgModes.contrast.wcagFailures, 1, "R158 same-group card.fg vs card.bg must still fail");

      const pageElevDir = join(r158Dir, "page-elev");
      mkdirSync(join(pageElevDir, "tokens"), { recursive: true });
      writeFileSync(
        join(pageElevDir, "tokens/tokens.json"),
        JSON.stringify({
          color: {
            $type: "color",
            surface: { base: { $value: "#ffffff" }, elevated: { bg: { $value: "#ffffff" } } },
            text: { primary: { $value: "#fafafa" } },
          },
        })
      );
      assert.equal(scanTarget(pageElevDir).dtcgModes.contrast.wcagFailures, 2, "R158 page-level surface.base & surface.elevated.bg must pair with page text.primary");

      const unpairDir = join(r158Dir, "unpaired-container");
      mkdirSync(join(unpairDir, "tokens"), { recursive: true });
      writeFileSync(
        join(unpairDir, "tokens/tokens.json"),
        JSON.stringify({
          color: {
            $type: "color",
            bg: { $value: "#ffffff" },
            text: { $value: "#111111" },
            tooltip: { bg: { $value: "#111111" } },
          },
        })
      );
      const unpaired = scanTarget(unpairDir).dtcgModes.contrast;
      assert.deepEqual([unpaired.wcagFailures, unpaired.possiblePairs.map((p) => `${p.fg} on ${p.bg}`)], [0, ["color.text on color.tooltip.bg"]], "R158/R14: a container bg without its own text is only a possible pair with page text");

      const authDtcgDir = join(r158Dir, "auth-dtcg");
      mkdirSync(join(authDtcgDir, "tokens"), { recursive: true });
      mkdirSync(join(authDtcgDir, "auth"), { recursive: true });
      writeFileSync(
        join(authDtcgDir, "tokens/auth.json"),
        JSON.stringify({ color: { $type: "color", fg: { $value: "#fafafa" }, bg: { $value: "#ffffff" } } })
      );
      writeFileSync(
        join(authDtcgDir, "tokens/auth-tokens.json"),
        JSON.stringify({ secret: { $type: "color", $value: "#ff0000" } })
      );
      writeFileSync(
        join(authDtcgDir, "auth/tokens.json"),
        JSON.stringify({ secret: { $type: "color", $value: "#ff0000" } })
      );
      const authDtcgRes = scanTarget(authDtcgDir);
      assert.equal(authDtcgRes.filesScanned.tokenJson, 1, "R158 tokens/auth.json DTCG scanned; auth-tokens.json & auth/tokens.json still excluded");
      assert.equal(authDtcgRes.dtcgModes.contrast.wcagFailures, 1, "R158 tokens/auth.json contrast failure must be reported");

      const authCredDir = join(r158Dir, "auth-cred");
      mkdirSync(join(authCredDir, "tokens"), { recursive: true });
      writeFileSync(
        join(authCredDir, "tokens/auth.json"),
        JSON.stringify({ access_token: "secret-abc", expires_in: 3600, color: "#111111" })
      );
      const authCredRes = scanTarget(authCredDir);
      assert.equal(authCredRes.filesScanned.tokenJson, 0, "R158 non-DTCG tokens/auth.json must stay excluded");

      const themeTwDir = join(r158Dir, "theme-tw");
      mkdirSync(join(themeTwDir, "src"), { recursive: true });
      writeFileSync(join(themeTwDir, "src/theme.css"), "@theme { --color-brand: #0055ff; --color-ink: #111111; }\n");
      writeFileSync(
        join(themeTwDir, "src/Card.tsx"),
        'export function Card() { return <div className="bg-brand hover:text-ink/80" style={{ color: "#123456" }}>Hi</div>; }\n'
      );
      const themeTwRes = scanTarget(themeTwDir);
      assert.equal(themeTwRes.drift.colorTokenRefs, 2, `R158 @theme color utilities must count in colorTokenRefs: ${JSON.stringify(themeTwRes.drift)}`);
      assert.equal(themeTwRes.drift.hardcodedColorHits, 1);
      assert.equal(themeTwRes.drift.tokenCompliancePct, 66.7, `R158 @theme compliance expected 66.7: ${JSON.stringify(themeTwRes.drift)}`);

      const badExtDir = join(r158Dir, "bad-ext");
      mkdirSync(join(badExtDir, "tokens"), { recursive: true });
      writeFileSync(
        join(badExtDir, "tokens/tokens.json"),
        JSON.stringify({ base: { $type: "color", bg: { $value: "#ffffff" } }, badArrExt: { $extends: ["{nonexistent}"] } })
      );
      const badExtRes = scanTarget(badExtDir);
      assert.ok(
        badExtRes.dtcg.blockingIssues.some((iss) => iss.type === "unresolved_extends" && iss.path === "badArrExt"),
        `R158 non-string $extends must report unresolved_extends: ${JSON.stringify(badExtRes.dtcg.blockingIssues)}`
      );
    }
  });

  section("r160", () => {
    // Round 160: mode-scoped file + $extensions.mode hoisting, flat component slug stripping/container pairing, space-containing DTCG refs, and --ds-css/--scope support
    {
      const r160Dir = join(scratch, "r160");
      const modeMixDir = join(r160Dir, "mode-ext-mix");
      mkdirSync(join(modeMixDir, "tokens"), { recursive: true });
      writeFileSync(
        join(modeMixDir, "tokens/base.tokens.json"),
        JSON.stringify({ color: { bg: { $type: "color", $value: "#ffffff" }, fg: { $type: "color", $value: "#111111" } } })
      );
      writeFileSync(
        join(modeMixDir, "tokens/dark.tokens.json"),
        JSON.stringify({
          color: {
            bg: { $type: "color", $value: "#111111" },
            fg: { $type: "color", $value: "#f8fafc" },
            darkOnlyCard: { $type: "color", $value: "#1a1a1a" },
            hybrid: {
              $type: "color",
              $value: "#eeeeee",
              $extensions: { mode: { light: "#eeeeee", dark: "#222222" } },
            },
          },
        })
      );
      const mmRes = scanTarget(modeMixDir);
      assert.equal(mmRes.dtcg.blockingIssues.length, 0, `R160 mode+extMode mix blockingIssues: ${JSON.stringify(mmRes.dtcg.blockingIssues)}`);
      assert.equal(mmRes.dtcgModes.parity.missingInLight.includes("color.darkOnlyCard"), true, "darkOnlyCard must stay dark-scoped");
      assert.equal(mmRes.dtcgModes.parity.missingInDark.includes("color.darkOnlyCard"), false);
      assert.equal(mmRes.dtcgModes.contrast.wcagFailures > 0, false, `R160 mode+extMode expected 0 contrast failures: ${JSON.stringify(mmRes.dtcgModes.contrast)}`);

      const flatCompToks = [
        { path: "text-field.bg", mode: "default", type: "color", value: "#ffffff", rawValue: "#ffffff", rgba: [255, 255, 255, 1], alpha: 1 },
        { path: "text-field.text", mode: "default", type: "color", value: "#111111", rawValue: "#111111", rgba: [17, 17, 17, 1], alpha: 1 },
        { path: "icon-button.surface", mode: "default", type: "color", value: "#ffffff", rawValue: "#ffffff", rgba: [255, 255, 255, 1], alpha: 1 },
        { path: "icon-button.text", mode: "default", type: "color", value: "#111111", rawValue: "#111111", rgba: [17, 17, 17, 1], alpha: 1 },
        { path: "button.surface", mode: "default", type: "color", value: "#ffffff", rawValue: "#ffffff", rgba: [255, 255, 255, 1], alpha: 1 },
        { path: "button.onSurface", mode: "default", type: "color", value: "#111111", rawValue: "#111111", rgba: [17, 17, 17, 1], alpha: 1 },
        { path: "button.primary", mode: "default", type: "color", value: "#ffffff", rawValue: "#ffffff", rgba: [255, 255, 255, 1], alpha: 1 },
        { path: "button.onPrimary", mode: "default", type: "color", value: "#dddddd", rawValue: "#dddddd", rgba: [221, 221, 221, 1], alpha: 1 },
      ];
      const flatModeRes = analyzeDtcgModesAndContrast(flatCompToks);
      assert.ok(
        flatModeRes.contrast.failingPairs.some((p) => p.fg === "button.onPrimary" && p.bg === "button.primary"),
        `R160 button.onPrimary must pair against button.primary: ${JSON.stringify(flatModeRes.contrast)}`
      );
      assert.equal(flatModeRes.contrast.pairsEvaluated >= 4, true, `R160 flat text-field/icon-button must pair cleanly: ${JSON.stringify(flatModeRes.contrast)}`);

      const spaceRefDir = join(r160Dir, "space-ref");
      mkdirSync(join(spaceRefDir, "tokens"), { recursive: true });
      writeFileSync(
        join(spaceRefDir, "tokens/tokens.json"),
        JSON.stringify({
          "brand blue": { $type: "color", $value: "#1d4ed8" },
          surfaceTint: { $type: "color", $value: "color-mix(in srgb, {brand blue} 80%, #ffffff)" },
          text: { $type: "color", $value: "#111111" },
          bg: { $type: "color", $value: "#ffffff" },
        })
      );
      const spRefRes = scanTarget(spaceRefDir);
      assert.equal(spRefRes.dtcg.blockingIssues.length, 0, `R160 space ref must resolve cleanly: ${JSON.stringify(spRefRes.dtcg.blockingIssues)}`);

      const scopedDsDir = join(r160Dir, "scoped-dscss");
      mkdirSync(join(scopedDsDir, "tokens"), { recursive: true });
      mkdirSync(join(scopedDsDir, "styles"), { recursive: true });
      mkdirSync(join(scopedDsDir, "apps/web/src"), { recursive: true });
      writeFileSync(join(scopedDsDir, "tokens/color.tokens.json"), JSON.stringify({ bg: { $type: "color", $value: "#ffffff" } }));
      writeFileSync(join(scopedDsDir, "styles/ds.css"), "@theme { --color-brand: #0055ff; }\n:root { --ds-ink: #111111; --ds-unused: #999999; }\n");
      writeFileSync(join(scopedDsDir, "apps/web/src/Card.tsx"), 'export const Card = () => <div className="bg-brand" style={{ color: "var(--ds-ink)" }} />;\n');
      const scDsRes = scanTarget(scopedDsDir, { scope: "apps/web", dsCss: ["styles/ds.css"] });
      assert.equal(scDsRes.filesScanned.tokenJson, 1, "R160 fallbackTokenRoot must pick up root DTCG tokens under --scope");
      assert.equal(scDsRes.drift.colorTokenRefs, 2, `R160 external --ds-css vars + @theme utils must count: ${JSON.stringify(scDsRes.drift)}`);
      assert.equal(scDsRes.drift.semanticOrphanCount, 0, "Unused vars in external --ds-css must not flag scoped consumer as orphan");
    }
  });

  section("wave-1b", () => {
    // Wave 1B: Scale-Aware Drift Classification, Wide-Gamut light-dark(), Role Contrast Matrix & CSS Proliferation Census
    {
      const w1bDir = join(scratch, "wave1b");
      mkdirSync(w1bDir, { recursive: true });

      // A. Scale-aware token drift classification (DTCG + CSS + @theme + SCSS -> exact, near, novel, unresolved)
      const scaleDir = join(w1bDir, "scale-drift");
      mkdirSync(join(scaleDir, "tokens"), { recursive: true });
      mkdirSync(join(scaleDir, "src"), { recursive: true });
      writeFileSync(
        join(scaleDir, "tokens/scale.tokens.json"),
        JSON.stringify({
          color: {
            brand: { $type: "color", $value: "#1d4ed8" },
            surface: { $type: "color", $value: "#ffffff" },
            text: { $type: "color", $value: "#111827" },
          },
          spacing: {
            md: { $type: "dimension", $value: "16px" },
          },
          radius: {
            card: { $type: "dimension", $value: "12px" },
          },
          fontSize: {
            body: { $type: "dimension", $value: "1rem" },
          },
        })
      );
      writeFileSync(
        join(scaleDir, "src/theme.scss"),
        [
          "$scss-accent: #16a34a;",
          "$space-tight: 8px;",
          "@theme { --color-tw-brand: #7c3aed; --text-lead: 1.25rem; }",
          ":root { --surface-alt: #f8fafc; --radius-pill: 24px; }",
          ".exact-hit { color: #1d4ed8; background: #16a34a; }",
          ".near-hit { color: #1e4ed9; padding: 17px; border-radius: 13px; }",
          ".novel-hit { color: #f43f5e; margin: 29px; }",
          ".dyn-unresolved { color: oklch(from var(--surface-alt) l c h); padding: calc(var(--space-tight, 8px) + 4px); }",
        ].join("\n") + "\n"
      );
      writeFileSync(
        join(scaleDir, "src/Card.tsx"),
        'export const Card = () => <div className="bg-[#7c3aed] p-[15px] text-tw-brand" />;\n'
      );
      const scaleRes = scanTarget(scaleDir);
      assert.equal(scaleRes.drift.repoScales.colors >= 5, true, `Expected >=5 scale colors: ${JSON.stringify(scaleRes.drift.repoScales)}`);
      assert.equal(scaleRes.drift.repoScales.spacing >= 2, true);
      assert.equal(scaleRes.drift.repoScales.radii >= 2, true);
      assert.equal(scaleRes.drift.repoScales.fontSizes >= 2, true);
      assert.equal(scaleRes.drift.scaleClassification.exact, 3, `Expected 3 exact scale matches (#1d4ed8, #16a34a, bg-[#7c3aed]): ${JSON.stringify(scaleRes.drift.scaleClassification)}`);
      assert.equal(scaleRes.drift.scaleClassification.near, 4, `Expected 4 near matches (#1e4ed9, 17px, 13px, p-[15px]): ${JSON.stringify(scaleRes.drift.scaleClassification)}`);
      assert.equal(scaleRes.drift.scaleClassification.novel, 2, `Expected 2 novel matches (#f43f5e, 29px): ${JSON.stringify(scaleRes.drift.scaleClassification)}`);
      assert.equal(scaleRes.drift.scaleClassification.unresolved >= 2, true, `Expected >=2 unresolved dynamic expressions: ${JSON.stringify(scaleRes.drift.scaleClassification)}`);
      const exactHexFinding = scaleRes.ciFindings.active.find(
        (f) => f.ruleId === "dsaf/hardcoded-color" && f.message.includes("#1d4ed8")
      );
      assert.equal(exactHexFinding?.scaleClass, "exact");
      assert.equal(exactHexFinding?.nearestToken, "color.brand");
      const nearColorFinding = scaleRes.ciFindings.active.find(
        (f) => f.ruleId === "dsaf/hardcoded-color" && f.message.includes("#1e4ed9")
      );
      assert.equal(nearColorFinding?.scaleClass, "near");
      assert.equal(nearColorFinding?.nearestToken, "color.brand");
      const nearRadiusFinding = scaleRes.ciFindings.active.find(
        (f) => f.ruleId === "dsaf/off-grid-spacing" && f.message.includes("border-radius: 13px")
      );
      assert.equal(nearRadiusFinding?.scaleClass, "near");
      assert.equal(nearRadiusFinding?.nearestToken, "radius.card");
      const novelColorFinding = scaleRes.ciFindings.active.find(
        (f) => f.ruleId === "dsaf/hardcoded-color" && f.message.includes("#f43f5e")
      );
      assert.equal(novelColorFinding?.scaleClass, "novel");
      assert.equal(novelColorFinding?.nearestToken, undefined);

      // B. Wide-gamut & CSS light-dark() resolution in parseCssColorToRgba & analyzeDtcgModesAndContrast
      const ldLightRgba = parseCssColorToRgba("light-dark(oklch(0.98 0.01 250), color(display-p3 0.06 0.08 0.14))", "light");
      const ldDarkRgba = parseCssColorToRgba("light-dark(oklch(0.98 0.01 250), color(display-p3 0.06 0.08 0.14))", "DARK");
      assert.ok(ldLightRgba && ldLightRgba[0] > 235 && ldLightRgba[1] > 235 && ldLightRgba[2] > 235, `Expected light oklch near-white: ${JSON.stringify(ldLightRgba)}`);
      assert.ok(ldDarkRgba && ldDarkRgba[0] < 30 && ldDarkRgba[1] < 35 && ldDarkRgba[2] < 50, `Expected dark P3 near-black: ${JSON.stringify(ldDarkRgba)}`);

      const ldWideDtcg = analyzeDtcgModesAndContrast({
        primitives: {
          lightBg: { $type: "color", $value: "oklch(0.99 0.005 240)" },
          darkBg: { $type: "color", $value: "color(display-p3 0.05 0.07 0.12)" },
          lightInk: { $type: "color", $value: "oklch(0.2 0.02 240)" },
          darkInk: { $type: "color", $value: "color(display-p3 0.95 0.96 0.99)" },
          darkBadInk: { $type: "color", $value: "oklch(0.22 0.02 240)" },
        },
        surface: {
          page: { $type: "color", $value: "light-dark({primitives.lightBg}, {primitives.darkBg})" },
        },
        text: {
          primary: { $type: "color", $value: "light-dark({primitives.lightInk}, {primitives.darkInk})" },
          badInk: { $type: "color", $value: "light-dark({primitives.lightInk}, {primitives.darkBadInk})" },
        },
      });
      assert.equal(ldWideDtcg.parity.hasModes, true);
      assert.equal(ldWideDtcg.contrast.wcagFailures, 1, `Expected only text.badInk to fail, in dark mode: ${JSON.stringify(ldWideDtcg.contrast.failingPairs)}`);
      assert.equal(ldWideDtcg.contrast.failingPairs[0].mode, "dark");
      assert.equal(ldWideDtcg.contrast.failingPairs[0].fg, "text.badInk");

      // R14-tokens-1: only a pair with evidence fails; the rest is one possible-pair note per text token.
      {
        const col = (v, contrastWith) => ({ $type: "color", $value: v, ...(contrastWith ? { $extensions: { "world.cyberskill.dsaf": { contrastWith } } } : {}) });
        const surfaces = { page: col("#ffffff"), primary: col("#2563eb"), danger: col("#dc2626"), tooltip: col("#111827") };
        const contrastOf = (tokens) => analyzeDtcgModesAndContrast(tokens).contrast;
        const names = (list) => list.map((p) => `${p.fg} on ${p.bg}`).sort();
        const base = contrastOf({ text: { primary: col("#111827"), link: col("#2563eb") }, bg: surfaces });
        assert.deepEqual(names(base.failingPairs), [], "R14-tokens-1: nobody declared text.link on bg.danger");
        assert.equal(base.wcagFailures, 0, "R14-tokens-1: possible pairs are not failures");
        assert.deepEqual(names(base.possiblePairs).slice(0, 3), ["text.link on bg.danger", "text.link on bg.primary", "text.link on bg.tooltip"], "R14-tokens-1: they are listed");
        assert.deepEqual(names(contrastOf({ text: { primary: col("#9ca3af") }, bg: surfaces }).failingPairs), ["text.primary on bg.page"], "R14-tokens-1: page text on the page still fails");
        for (const on of ["on-primary", "onPrimary"]) {
          assert.deepEqual(names(contrastOf({ text: { [on]: col("#93c5fd") }, bg: surfaces }).failingPairs), [`text.${on} on bg.primary`], `R14-tokens-1: ${on} names its surface`);
        }
        assert.deepEqual(names(contrastOf({ text: { tooltip: col("#374151") }, bg: surfaces }).failingPairs), ["text.tooltip on bg.tooltip"], "R14-tokens-1: the same component on both sides is a pair");
        assert.deepEqual(names(contrastOf({ text: { white: col("#ffffff") }, bg: surfaces }).failingPairs), [], "R14-tokens-1: white text is not for the white page");
        assert.deepEqual(names(contrastOf({ text: { "on-surface": col("#d1d5db") }, bg: surfaces }).failingPairs), ["text.on-surface on bg.page"], "R14-tokens-1: on-surface is text on plain surfaces only");
        assert.deepEqual(names(contrastOf({ text: { link: col("#2563eb", ["{bg.tooltip}"]) }, bg: surfaces }).failingPairs), ["text.link on bg.tooltip"], "R14-tokens-1: declared on the text");
        assert.deepEqual(names(contrastOf({ text: { link: col("#2563eb") }, action: { fill: col("#1d4ed8", "{text.link}") } }).failingPairs), ["text.link on action.fill"], "R14-tokens-1: declared on a surface whose name is no surface name");
        assert.deepEqual(
          validateDtcgTokens({ text: col("#111827", ["{bg.nope}"]) }).blockingIssues.map((i) => `${i.type}:${i.target}`),
          ["unresolved_reference:bg.nope"],
          "R14-tokens-1: a declared surface must exist"
        );
        const dark = contrastOf({
          text: { ...col("#111827"), $extensions: { mode: { light: "#111827", dark: "#374151" } } },
          bg: { ...col("#ffffff"), $extensions: { mode: { light: "#ffffff", dark: "#0a0a0a" } } },
        });
        assert.deepEqual(dark.failingPairs.map((p) => p.mode), ["dark"], "R14-tokens-1: the same decision holds per mode");
        assert.equal(contrastOf({ syntax: { punctuation: col("#6b7280") }, bg: surfaces }).roleFindings.filter((f) => f.ruleId === "dsaf/token-syntax-contrast").length, 0, "R14-tokens-1: syntax colours are not drawn on bg.danger either");
      }

      // R14-tokens-19: a text and the fill its name belongs to are always a pair, in the naming of each design system. Every
      // text here is #ccc and every fill #fff, so the failing pairs are the pairs with evidence.
      {
        const pairsOf = (texts, fills) => {
          const all = (names, value) => names.split(" ").map((path) => ({ path, value, type: "color" }));
          const { failingPairs } = analyzeDtcgModesAndContrast([...all(texts, "#cccccc"), ...all(fills, "#ffffff")]).contrast;
          return failingPairs.map((p) => `${p.fg} on ${p.bg}`).sort();
        };
        const own = (names, fillOf) => names.split(" ").map((n) => `${n} on ${fillOf(n)}`);
        const page = (names, fills) => names.split(" ").flatMap((n) => fills.split(" ").map((f) => `${n} on ${f}`));
        const shad = "card popover primary secondary muted accent destructive sidebar sidebar-primary sidebar-accent";
        const shadText = shad.replace(/\S+/g, "$&-foreground");
        const camel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        const shadPage = page("foreground muted-foreground", "background card");
        const m3 = "primary secondary tertiary error";
        const m3Text = m3.replace(/\S+/g, "on-$& on-$&-container");
        const surfaces = "surface surface-dim surface-bright surface-container-lowest surface-container-low surface-container surface-container-high surface-container-highest background";
        for (const [system, texts, fills, want] of [
          ["shadcn/ui", `foreground ${shadText}`, `background ${shad} border input ring chart-1 chart-2 sidebar-border sidebar-ring`, [...shadPage, ...own(shadText, (n) => n.replace("-foreground", ""))]],
          ["shadcn/ui camelCase", camel(`foreground ${shadText}`), camel(`background ${shad}`), [...shadPage, ...own(shadText, (n) => n.replace("-foreground", ""))].map(camel)],
          ["shadcn/ui nested", "card.foreground primary.foreground", "card.DEFAULT primary.DEFAULT", ["card.foreground on card.DEFAULT", "primary.foreground on primary.DEFAULT"]],
          [
            "Material 3",
            `${m3Text} on-primary-fixed on-primary-fixed-variant on-surface on-surface-variant on-background inverse-on-surface`,
            `${m3} ${m3.replace(/\S+/g, "$&-container")} primary-fixed primary-fixed-dim ${surfaces} surface-variant inverse-surface inverse-primary outline outline-variant scrim shadow`,
            [
              ...own(m3Text, (n) => n.slice(3)),
              ...page("on-primary-fixed", "primary-fixed primary-fixed-dim"),
              ...page("on-surface on-background", surfaces),
              "on-primary-fixed-variant on primary-fixed", "on-surface-variant on surface-variant", "inverse-on-surface on inverse-surface",
            ],
          ],
          ["Radix Themes", "accent-contrast gray-contrast", "accent-1 accent-3 accent-9 accent-10 gray-1 gray-9 accent-surface color-background color-panel-solid", ["accent-contrast on accent-9", "gray-contrast on gray-9"]],
          [
            "Primer",
            "fgColor.default fgColor.muted fgColor.danger fgColor.onEmphasis button.danger.fgColor.rest",
            "bgColor.default bgColor.inset bgColor.emphasis bgColor.danger-emphasis bgColor.danger-muted button.danger.bgColor.rest",
            [...page("fgColor.default fgColor.muted fgColor.danger", "bgColor.default"), ...page("fgColor.onEmphasis", "bgColor.emphasis bgColor.danger-emphasis"), "button.danger.fgColor.rest on button.danger.bgColor.rest"],
          ],
          ["Carbon", "text-primary text-error text-inverse tag-color-red", "background background-inverse background-brand layer-01 tag-background-red tag-background-blue", ["text-primary on background", "text-error on background", "text-inverse on background-inverse", "tag-color-red on tag-background-red"]],
          [
            "Bootstrap",
            "body-color secondary-color danger-text-emphasis card-color btn-color btn-hover-color",
            "body-bg secondary-bg danger-bg-subtle card-bg btn-bg btn-hover-bg danger danger-border-subtle",
            [...page("danger-text-emphasis", "body-bg card-bg"), "body-color on body-bg", "secondary-color on secondary-bg", "danger-text-emphasis on danger-bg-subtle", "card-color on card-bg", "btn-color on btn-bg", "btn-hover-color on btn-hover-bg"],
          ],
          ["MUI and others", "primary.contrastText success-content button-text on-badge brand-fg danger-text", "primary.main success button badge brand brand-bg danger", ["primary.contrastText on primary.main", "success-content on success", "button-text on button", "on-badge on badge", "brand-fg on brand-bg"]],
          ["prefixed fill", "accentForeground primary-foreground", "background.accent accent primary background.primary", ["accentForeground on accent", "accentForeground on background.accent", "primary-foreground on primary"]],
        ]) {
          assert.deepEqual(pairsOf(texts, fills), want.sort(), `R14-tokens-19: ${system}`);
        }
      }

      // R14-tokens-2: a colour outside sRGB is measured by its luminance, not by its clipped hex.
      for (const [css, over, want, hex] of [
        ["color(display-p3 0 0.533 0)", "#000000", 4.4, [0, 139, 0]],
        ["color(display-p3 1 0 0)", "#ffffff", 3.76, [255, 0, 0]],
        ["oklch(0.55 0.3 145)", "#000000", 4.85, null],
        ["color(display-p3 1 0 0 / 50%)", "#ffffff", 2.36, [255, 0, 0]],
        ["#767676", "#ffffff", 4.54, [118, 118, 118]],
      ]) {
        const [fgC, bgC] = [parseCssColorToRgba(css), parseCssColorToRgba(over)];
        const got = analyzeDtcgModesAndContrast({ text: { $type: "color", $value: css }, bg: { $type: "color", $value: over } }).contrast;
        assert.equal([...got.failingPairs, ...got.samplePairs][0].wcagRatio, want, `R14-tokens-2: ${css} on ${over}`);
        if (hex) assert.deepEqual(fgC.slice(0, 3), hex, `R14-tokens-2: the display value of ${css} stays clipped to sRGB`);
        assert.equal(bgC.length, 4);
      }

      // C. Role-specific contrast matrix (skeleton 0.925 >= 1.2:1, syntax-punctuation >= 4.5:1, badge/toast/status & muted/subtle/selected)
      const roleMatrixDtcgDir = join(w1bDir, "role-matrix");
      mkdirSync(join(roleMatrixDtcgDir, "tokens"), { recursive: true });
      writeFileSync(
        join(roleMatrixDtcgDir, "tokens/roles.tokens.json"),
        JSON.stringify({
          light: {
            surface: {
              body: { $type: "color", $value: "#ffffff" },
            },
            code: {
              bg: { $type: "color", $value: "#f8fafc" },
            },
            skeleton: {
              ok: { $type: "color", $value: "#cbd5e1" },
              faint: { $type: "color", $value: "#f3f4f6" },
            },
            syntax: {
              punctuation: { $type: "color", $value: "#94a3b8" },
            },
            badge: {
              success: {
                pastel: { $type: "color", $value: "#dcfce7" },
                text: { $type: "color", $value: "#166534" },
              },
              warning: {
                pastel: { $type: "color", $value: "#fef3c7" },
                text: { $type: "color", $value: "#f59e0b" },
              },
            },
            toast: {
              info: {
                tint: { $type: "color", $value: "rgba(37, 99, 235, 0.1)" },
                label: { $type: "color", $value: "#1e40af" },
              },
            },
            text: {
              primary: { $type: "color", $value: "#0f172a" },
              muted: { $type: "color", $value: "#94a3b8" },
              selected: { $type: "color", $value: "#1d4ed8" },
            },
          },
          dark: {
            surface: {
              body: { $type: "color", $value: "#0b0f19" },
            },
            code: {
              bg: { $type: "color", $value: "#0f172a" },
            },
            skeleton: {
              ok: { $type: "color", $value: "rgba(255, 255, 255, 0.16)" },
              faint: { $type: "color", $value: "rgba(255, 255, 255, 0.04)" },
            },
            syntax: {
              punctuation: { $type: "color", $value: "#cbd5e1" },
            },
            badge: {
              success: {
                pastel: { $type: "color", $value: "#052e16" },
                text: { $type: "color", $value: "#86efac" },
              },
              warning: {
                pastel: { $type: "color", $value: "#451a03" },
                text: { $type: "color", $value: "#fbbf24" },
              },
            },
            toast: {
              info: {
                tint: { $type: "color", $value: "rgba(96, 165, 250, 0.16)" },
                label: { $type: "color", $value: "#dbeafe" },
              },
            },
            text: {
              primary: { $type: "color", $value: "#f8fafc" },
              muted: { $type: "color", $value: "#94a3b8" },
              selected: { $type: "color", $value: "#93c5fd" },
            },
          },
        })
      );
      const roleScan = scanTarget(roleMatrixDtcgDir);
      const rm = roleScan.dtcgModes.contrast.roleMatrix;
      assert.equal(rm.skeleton.pairsEvaluated, 4, `Expected 4 skeleton pairs (2 tokens x 2 modes): ${JSON.stringify(rm.skeleton)}`);
      assert.equal(rm.skeleton.failures, 2, `Expected 2 skeleton.faint failures (light & dark @ 0.925 < 1.2:1): ${JSON.stringify(rm.skeleton)}`);
      assert.equal(rm.syntaxPunctuation.pairsEvaluated, 2, `Expected 2 syntaxPunctuation pairs against surface.code: ${JSON.stringify(rm.syntaxPunctuation)}`);
      assert.equal(rm.syntaxPunctuation.failures, 1, `Expected light syntax.punctuation to fail < 4.5:1: ${JSON.stringify(rm.syntaxPunctuation)}`);
      assert.ok(rm.semanticStatus.pairsEvaluated >= 6, `Expected >=6 badge/toast status pairs: ${JSON.stringify(rm.semanticStatus)}`);
      assert.equal(rm.semanticStatus.failures, 1, `Expected light badge.warning.text on pastel to fail: ${JSON.stringify(rm.semanticStatus)}`);
      assert.ok(rm.textRoles.pairs.some((p) => p.fg === "light.text.muted" && !p.wcagPassAA));
      assert.ok(rm.textRoles.pairs.some((p) => p.fg === "light.text.selected" && p.wcagPassAA));
      const skelFindings = roleScan.ciFindings.active.filter((f) => f.ruleId === "dsaf/token-skeleton-contrast");
      assert.equal(skelFindings.length, 2);
      assert.equal(skelFindings.every((f) => f.tier === "reflex"), true);
      const synFindings = roleScan.ciFindings.active.filter((f) => f.ruleId === "dsaf/token-syntax-contrast");
      assert.equal(synFindings.length, 1);
      assert.equal(synFindings[0].tier, "floor");

      // D. CSS Proliferation & Complexity Census (drift.cssCensus + dsaf/css-proliferation tier: finish)
      const censusDir = join(w1bDir, "css-census");
      mkdirSync(censusDir, { recursive: true });
      writeFileSync(
        join(censusDir, "styles.css"),
        [
          ":root { --ink: #111827; --space-4: 16px; --radius-md: 8px; --fs-base: 16px; --sh-sm: 0 1px 2px rgba(0,0,0,0.08); }",
          '.attr-only[href="#not-id"] { color: var(--ink); padding: var(--space-4); }',
          "#hero-banner { z-index: 9999; font-size: 18px; font-family: Georgia, serif; box-shadow: 0 4px 10px rgba(0,0,0,0.2); border-radius: 6px; transition: opacity 250ms cubic-bezier(0.2, 0.8, 0.2, 1); }",
          ".nav > ul > li > a { padding: 12px; color: #ff00aa; }",
          ".tok-card { color: var(--ink); padding: var(--space-4); border-radius: var(--radius-md); font-size: var(--fs-base); box-shadow: var(--sh-sm); }",
          ".z1 { z-index: 1; } .z2 { z-index: 2; } .z3 { z-index: 3; } .z4 { z-index: 4; } .z5 { z-index: 5; }",
          ".z6 { z-index: 6; } .z7 { z-index: 7; } .z8 { z-index: 8; } .z9 { z-index: 9; } .z10 { z-index: 10; }",
        ].join("\n") + "\n"
      );
      const censusRes = scanTarget(censusDir);
      const cc = censusRes.drift.cssCensus;
      assert.equal(cc.uniqueZIndexes.count, 11, `Expected 11 unique z-indexes: ${JSON.stringify(cc.uniqueZIndexes)}`);
      assert.equal(cc.uniqueZIndexes.arbitrarySpikes.length, 1);
      assert.equal(cc.uniqueZIndexes.arbitrarySpikes[0].numericValue, 9999);
      // Raw literals only: var(--sh-sm), var(--radius-md) and var(--fs-base) are token references, not proliferation.
      assert.equal(cc.uniqueBoxShadows.count, 1);
      assert.equal(cc.uniqueBorderRadii.count, 1);
      assert.equal(cc.uniqueFontSizes.count, 1);
      assert.equal(cc.uniqueFontFamilies.count, 1);
      assert.equal(cc.uniqueDurations.count, 1);
      assert.equal(cc.uniqueTimingFunctions.count, 1);
      assert.equal(cc.specificitySpikes.count, 2, `Expected 2 specificity spikes (#hero-banner and depth>=4): ${JSON.stringify(cc.specificitySpikes)}`);
      assert.ok(cc.specificitySpikes.items.some((i) => i.hasId && i.selector === "#hero-banner"));
      assert.ok(cc.specificitySpikes.items.some((i) => !i.hasId && i.depth === 4));
      // Tokenizable decls:
      // .attr-only: color(T), padding(T) -> 2/2
      // #hero-banner: font-size(U), box-shadow(U), border-radius(U) -> 0/3
      // .nav > ul > li > a: padding(U), color(U) -> 0/2
      // .tok-card: color(T), padding(T), border-radius(T), font-size(T), box-shadow(T) -> 5/5
      // Total: 7/12 = 58.3%
      assert.equal(cc.tokenizableDeclarations, 12, `Expected 12 tokenizable decls: ${JSON.stringify(cc)}`);
      assert.equal(cc.tokenizedDeclarations, 7, `Expected 7 tokenized decls: ${JSON.stringify(cc)}`);
      assert.equal(cc.opportunityWeightedCompliancePct, 58.3);
      // Colour-only: var(--ink) twice and var(--sh-sm) in box-shadow (3) vs #ff00aa and rgba(0,0,0,0.2) (2) -> 60%.
      // var(--space-4), var(--radius-md) and var(--fs-base) are not colour token references.
      assert.equal(censusRes.drift.colorTokenRefs, 3, `colorTokenRefs counts colour-bearing var() only: ${JSON.stringify(censusRes.drift)}`);
      assert.equal(censusRes.drift.tokenCompliancePct, 60, "Color-only tokenCompliancePct (3/5) must ignore spacing, radius and font-size tokens");
      const prolifFindings = censusRes.ciFindings.active.filter((f) => f.ruleId === "dsaf/css-proliferation");
      assert.ok(prolifFindings.length >= 4, `Expected >=4 dsaf/css-proliferation findings (z>=9999, >10 z-indexes, 2 specificity spikes): ${JSON.stringify(prolifFindings)}`);
      assert.equal(prolifFindings.every((f) => f.tier === "finish"), true);

      // D1. SCSS/Less nesting: `&-suffix`, `&:hover`, `&::after` and `&.x` extend the parent compound; the radius and
      // font-size counts take raw literals only and anchor on a literal line.
      const nestDir = join(w1bDir, "css-census-nesting");
      mkdirSync(nestDir, { recursive: true });
      writeFileSync(
        join(nestDir, "table.scss"),
        [
          ".ant-table {",
          "  &-thead > tr {",
          "    > th { white-space: pre; }",
          "  }",
          "  &-row:hover &-cell::after { content: ''; }",
          "  &.is-active .body .cell .inner { color: inherit; }",
          "}",
        ].join("\n") + "\n"
      );
      const nestCc = scanTarget(nestDir).drift.cssCensus;
      assert.equal(nestCc.specificitySpikes.count, 1, `only the 4-compound selector is a spike: ${JSON.stringify(nestCc.specificitySpikes)}`);
      assert.equal(nestCc.specificitySpikes.items[0].depth, 4, "`&.is-active .body .cell .inner` is .ant-table.is-active .body .cell .inner");
      const radDir = join(w1bDir, "css-census-raw-literals");
      mkdirSync(radDir, { recursive: true });
      const radLines = [":root { --radius-a: 2px; }"];
      for (let k = 0; k < 12; k++) radLines.push(`.t${k} { border-radius: var(--radius-${k}); font-size: var(--fs-${k}); }`);
      radLines.push(".kw { border-radius: inherit; font-size: larger; }");
      for (let k = 1; k <= 9; k++) radLines.push(`.r${k} { border-radius: ${k + 1}px; }`);
      writeFileSync(join(radDir, "radii.css"), radLines.join("\n") + "\n");
      const radRes = scanTarget(radDir);
      assert.equal(radRes.drift.cssCensus.uniqueBorderRadii.count, 9, "token references and keywords are not counted");
      assert.equal(radRes.drift.cssCensus.uniqueFontSizes.count, 0);
      const radNote = radRes.ciFindings.active.filter((f) => f.ruleId === "dsaf/css-proliferation" && /border-radius proliferation/.test(f.message));
      assert.equal(radNote.length, 1);
      assert.equal(radNote[0].line, 15, "anchored on the first literal, not on a var() line");
      assert.ok(!radRes.ciFindings.active.some((f) => /font-size proliferation/.test(f.message)));

      // D2. With a z-index scale, a spike line keeps only the dsaf/off-scale-z-index finding while that rule is on; with
      // the rule off by config, or newer than a pinned rule set, the css-proliferation spike note is reported again.
      const zSpikeDir = join(w1bDir, "z-spike-scale");
      mkdirSync(zSpikeDir, { recursive: true });
      writeFileSync(join(zSpikeDir, "app.css"), ":root { --z-dropdown: 1000; --z-modal: 1100; --z-toast: 1200; }\n.a { z-index: 99999; }\n");
      const zLine2 = (res, rule) => res.ciFindings.active.filter((f) => f.ruleId === rule && f.line === 2).length;
      const zOn = scanTarget(zSpikeDir);
      assert.equal(zLine2(zOn, "dsaf/off-scale-z-index"), 1);
      assert.equal(zLine2(zOn, "dsaf/css-proliferation"), 0, "the spike note is not repeated next to an active off-scale finding");
      const zOff = scanTarget(zSpikeDir, { config: { rules: { "dsaf/off-scale-z-index": "off" } }, applyGatePolicy: true });
      assert.equal(zLine2(zOff, "dsaf/off-scale-z-index"), 0);
      assert.equal(zLine2(zOff, "dsaf/css-proliferation"), 1, "rule off by config: the spike is still reported");
      const zPinned = scanTarget(zSpikeDir, { ruleSet: "2026.12.1", applyGatePolicy: true });
      assert.equal(zLine2(zPinned, "dsaf/css-proliferation"), 1, "rule newer than the pinned rule set: the spike note is reported");

      // E. Inline waiver on dsaf/css-proliferation + syntax-punctuation fallback to page surface + status/subtle roles
      const waiveProlifDir = join(w1bDir, "waive-prolif");
      mkdirSync(waiveProlifDir, { recursive: true });
      writeFileSync(
        join(waiveProlifDir, "legacy.css"),
        [
          "/* dsaf-ignore dsaf/css-proliferation -- legacy modal overlay z-index required by host iframe */",
          ".modal { z-index: 9999; }",
        ].join("\n") + "\n"
      );
      const waiveProlifRes = scanTarget(waiveProlifDir, { reportUnusedIgnores: true });
      assert.equal(waiveProlifRes.ciFindings.counts.waived, 1, "dsaf/css-proliferation Finish finding must waive cleanly");
      assert.equal(waiveProlifRes.ciFindings.counts.unusedIgnores, 0);

      const pageFallbackRoles = analyzeDtcgModesAndContrast({
        light: {
          surface: { default: { $type: "color", $value: "#ffffff" } },
          codePunctuation: { $type: "color", $value: "#94a3b8" },
          status: {
            error: {
              fill: { $type: "color", $value: "#fee2e2" },
              fg: { $type: "color", $value: "#dc2626" },
            },
          },
          text: {
            subtle: { $type: "color", $value: "#94a3b8" },
          },
        },
        dark: {
          surface: { default: { $type: "color", $value: "#0b0f19" } },
          codePunctuation: { $type: "color", $value: "#cbd5e1" },
          status: {
            error: {
              fill: { $type: "color", $value: "#450a0a" },
              fg: { $type: "color", $value: "#fca5a5" },
            },
          },
          text: {
            subtle: { $type: "color", $value: "#cbd5e1" },
          },
        },
      });
      assert.equal(pageFallbackRoles.contrast.roleMatrix.syntaxPunctuation.failures, 1);
      assert.equal(pageFallbackRoles.contrast.roleMatrix.semanticStatus.failures, 1, "light status.error.fg (#dc2626 on #fee2e2 < 4.5:1) must fail");
      assert.equal(pageFallbackRoles.contrast.roleMatrix.textRoles.failures, 1, "light text.subtle must fail < 4.5:1");
      assert.ok(pageFallbackRoles.contrast.roleFindings.some((f) => f.ruleId === "dsaf/token-syntax-contrast" && f.tier === "floor"));
    }
  });

  section("wave-4", () => {
    // Wave 4: --format dense lossless compression CLI test
    {
      const denseTokDir = join(scratch, "w4-dense-tokens");
      mkdirSync(join(denseTokDir, "src"), { recursive: true });
      writeFileSync(
        join(denseTokDir, "tokens.tokens.json"),
        JSON.stringify({ color: { bg: { $type: "color", $value: "#ffffff" }, fg: { $type: "color", $value: "#0f172a" } } })
      );
      writeFileSync(
        join(denseTokDir, "src/app.css"),
        ".a { color: #ff00aa; margin: 13px; padding: 17px !important; }\n.b { background: #123456; }\n"
      );
      const tokSelf = fileURLToPath(TOKENS_MODULE_URL);
      const tokJsonCli = spawnSync(process.execPath, [tokSelf, denseTokDir, "--json"], { encoding: "utf8" });
      assert.equal(tokJsonCli.status, 0, `--json failed: ${tokJsonCli.stderr}`);
      const tokDenseCli = spawnSync(process.execPath, [tokSelf, denseTokDir, "--format", "dense"], { encoding: "utf8" });
      assert.equal(tokDenseCli.status, 0, `--format dense failed: ${tokDenseCli.stderr}`);
      assert.ok(
        tokDenseCli.stdout.length <= tokJsonCli.stdout.length * 0.5,
        `audit-tokens --format dense (${tokDenseCli.stdout.length}B) must cut JSON (${tokJsonCli.stdout.length}B) >= 50%`
      );
      assert.match(tokDenseCli.stdout, /dsaf\/hardcoded-color/);
      assert.match(tokDenseCli.stdout, /dsaf\/off-grid-spacing/);
      assert.match(tokDenseCli.stdout, /src\/app\.css:1/);
      assert.match(tokDenseCli.stdout, /TOKENS\|/);
    }
  });

  section("wave-5", () => {
    // Wave 5: Machado 2009 CVD distinctness & USWDS/Material tonal grade scale math
    {
      const cvdAnalysis = analyzeDtcgModesAndContrast({
        light: {
          surface: { default: { $type: "color", $value: "#ffffff" } },
          status: {
            error: { $type: "color", $value: "#dc2626" },
            success: { $type: "color", $value: "#16a34a" },
          },
        },
        dark: {
          surface: { default: { $type: "color", $value: "#0b1120" } },
          status: {
            error: { $type: "color", $value: "#f87171" },
            success: { $type: "color", $value: "#2dd4bf" },
          },
        },
      });
      assert.equal(cvdAnalysis.contrast.cvdDistinctness.failures.length, 1, "Light red/green fails Machado deuteranopia; dark #f87171/#2dd4bf passes");
      assert.equal(cvdAnalysis.contrast.cvdDistinctness.failures[0].mode, "light");
      assert.ok(cvdAnalysis.contrast.roleFindings.some((f) => f.ruleId === "dsaf/token-cvd-indistinct" && f.tier === "reflex"));

      const gradeBad = evaluateTonalGradeScale([
        { path: "blue.100", mode: "light", rgb: [219, 234, 254] },
        { path: "blue.300", mode: "light", rgb: [191, 219, 254] },
        { path: "blue.500", mode: "light", rgb: [147, 197, 253] },
        { path: "blue.600", mode: "light", rgb: [125, 180, 250] },
      ]);
      assert.equal(gradeBad.familiesChecked, 1);
      assert.ok(gradeBad.violations.length >= 1, "Compressed blue.100..600 (diff 500 < 4.5:1) must fail tonal grade math");

      const gradeGood = evaluateTonalGradeScale([
        { path: "slate.50", mode: "light", rgb: [248, 250, 252] },
        { path: "slate.200", mode: "light", rgb: [226, 232, 240] },
        { path: "slate.500", mode: "light", rgb: [71, 85, 105] },
        { path: "slate.700", mode: "light", rgb: [30, 41, 59] },
      ]);
      assert.equal(gradeGood.familiesChecked, 1);
      assert.equal(gradeGood.violations.length, 0, `Well-calibrated tonal scale must pass: ${JSON.stringify(gradeGood.violations)}`);
    }
  });

  section("r4.2", () => {
    // R4.2 & R3.2: Multi-platform token export (dtcg, css, tailwind-v4, ios-swift, android-xml) + CLI + precollectedFiles/readText hook
    {
      const exportTree = {
        primitive: {
          $type: "color",
          blue: { $value: "#1d4ed8" },
          slate: { $value: "#0f172a" },
          white: { $value: "#ffffff" },
          wideOklch: { $value: { colorSpace: "oklch", components: [0.7, 0.35, 150], alpha: 0.9 } },
          outSrgb: { $value: { colorSpace: "srgb", components: [1.25, -0.1, 0.5], alpha: 1 } },
        },
        baseButton: {
          $type: "color",
          bg: { $value: "{primitive.blue}" },
        },
        color: {
          $type: "color",
          brand: { $value: "{primitive.blue}" },
          surface: {
            $value: "{primitive.white}",
            $extensions: { mode: { light: "{primitive.white}", dark: "{primitive.slate}" } },
          },
          "brand-primary": { $value: "#2563eb" },
          "brand_primary": { $value: "#3b82f6" },
        },
        button: {
          $extends: "{baseButton}",
          fg: { $value: "{primitive.white}" },
        },
        spacing: {
          $type: "dimension",
          md: { $value: { value: 16, unit: "px" } },
          lg: { $value: { value: 1.5, unit: "rem" } },
        },
        radius: {
          $type: "dimension",
          md: { $value: "8px" },
        },
        font: {
          sans: { $type: "fontFamily", $value: ["Inter & Co", "system-ui", "sans-serif"] },
        },
        typography: {
          fontSize: {
            body: { $type: "fontSize", $value: { value: 1, unit: "rem" } },
          },
        },
        default: { $type: "dimension", $value: "12px" },
        class: { $type: "color", $value: "#112233" },
        "2xl": { $type: "dimension", $value: "2rem" },
      };

      // 1. DTCG export
      const dtcgOut = exportDtcgTokens(exportTree, "dtcg");
      const dtcgParsed = JSON.parse(dtcgOut);
      assert.equal(dtcgParsed.button.bg.$value, "#1d4ed8", "R4.2 dtcg must resolve $extends + alias");
      assert.equal(dtcgParsed.button.fg.$type, "color", "R4.2 dtcg must inherit $type from $extends base");
      assert.equal(dtcgParsed.color.surface.$extensions.mode.dark, "#0f172a");
      assert.deepEqual(dtcgParsed.spacing.md.$value, { value: 16, unit: "px" });
      assert.equal(validateDtcgTokens(dtcgParsed).blockingIssues.length, 0);

      // 2. CSS export (Light/Dark + structured DTCG objects)
      const cssOut = exportDtcgTokens(exportTree, "css");
      assert.match(cssOut, /:root\s*\{/);
      assert.match(cssOut, /--color-surface:\s*#ffffff;/);
      assert.match(cssOut, /\[data-theme="dark"\],\s*\.dark\s*\{[\s\S]*--color-surface:\s*#0f172a;/);
      assert.match(cssOut, /--spacing-md:\s*16px;/);
      assert.match(cssOut, /--spacing-lg:\s*1\.5rem;/);
      assert.match(cssOut, /--primitive-wide-oklch:\s*oklch\(/);

      // 3. Tailwind v4 export (no double-prefixing)
      const twOut = exportDtcgTokens(exportTree, "tailwind-v4");
      assert.match(twOut, /@theme\s*\{/);
      assert.match(twOut, /--color-brand:\s*#1d4ed8;/);
      assert.doesNotMatch(twOut, /--color-color-/);
      assert.match(twOut, /--spacing-md:\s*16px;/);
      assert.doesNotMatch(twOut, /--spacing-spacing-/);
      assert.equal(toTailwindV4VarName("gap", "dimension"), "--spacing-gap", "untyped dimension goes to the spacing namespace");
      assert.equal(toTailwindV4VarName("border.width.thin", "dimension"), "--border-width-thin", "a line width is not spacing");
      assert.match(twOut, /--radius-md:\s*8px;/);
      assert.doesNotMatch(twOut, /--radius-radius-/);
      assert.match(twOut, /--font-sans:\s*"Inter & Co"/);
      assert.doesNotMatch(twOut, /--font-font-/);

      // 4. iOS Swift export (keywords, numeric-leading, dedup, rem->pt, sRGB clamping, Dark enum)
      const swiftOut = exportDtcgTokens(exportTree, "ios-swift");
      assert.match(swiftOut, /^import UIKit\s+public enum Tokens \{/);
      assert.match(swiftOut, /public static let `default`: CGFloat = 12\.0/);
      assert.match(swiftOut, /public static let `class` = UIColor\(/);
      assert.match(swiftOut, /public static let token2xl: CGFloat = 32\.0/);
      assert.match(swiftOut, /public static let spacingLg: CGFloat = 24\.0/);
      assert.match(swiftOut, /public static let colorBrandPrimary = UIColor\(/);
      assert.match(swiftOut, /public static let colorBrandPrimary2 = UIColor\(/);
      assert.match(swiftOut, /public static let primitiveOutSrgb = UIColor\(red: 1\.0, green: 0\.0, blue: 0\.5, alpha: 1\.0\)/);
      assert.match(swiftOut, /public enum Dark \{[\s\S]*public static let colorSurface = UIColor\(/);

      // R14-runtime-14: every DTCG type comes back from the DTCG export with the same type and value, and DSAF accepts it. A weight
      // name is a number in the formats that do not know the names, also through an alias, in a typography token and in dark mode.
      const typesTree = exportTypesTree();
      const typesBack = JSON.parse(exportDtcgTokens(typesTree, "dtcg"));
      assert.deepEqual(typesBack, typesTree, "R14-runtime-14: dtcg");
      const typesCheck = validateDtcgTokens(typesBack);
      assert.deepEqual([typesCheck.blockingIssues, typesCheck.valueIssues, typesCheck.missingTypeIssues], [[], [], []], "R14-runtime-14: the export is valid");
      for (const [name, n] of Object.entries(FONT_WEIGHT_KEYWORDS)) {
        const weightTree = {
          w: { $type: "fontWeight", $value: name, $extensions: { mode: { light: name, dark: name } } },
          a: { $value: "{w}" },
          t: { $type: "typography", $value: { fontWeight: "{w}" } },
        };
        const decls = {
          css: `:root {\n  --w: ${n};\n  --a: ${n};\n  --t-font-weight: ${n};\n}`,
          "tailwind-v4": `@theme {\n  --font-weight-w: ${n};\n  --font-weight-a: ${n};\n  --font-weight-t-font-weight: ${n};\n}`,
          "ios-swift": `static let w: Int = ${n}\n    public static let a: Int = ${n}\n    public static let tFontWeight: Int = ${n}\n`,
          "android-xml": `<integer name="w">${n}</integer>\n  <integer name="a">${n}</integer>\n  <integer name="t_font_weight">${n}</integer>\n`,
        };
        for (const [format, want] of Object.entries(decls)) {
          const out = exportDtcgTokens(weightTree, format);
          assert.ok(out.includes(want) && !out.includes(name), `R14-runtime-14: ${name} in ${format}:\n${out}`);
        }
        for (const spelling of [name, name.replace("-", ""), name.replace("-", " ").toUpperCase(), String(n), n]) assert.equal(fontWeightNumber(spelling), n, `R14-runtime-14: ${spelling}`);
      }
      assert.deepEqual(["bolder", "", "12px", null, {}].map(fontWeightNumber), [null, null, null, null, null], "R14-runtime-14: not a weight");

      // 5. Android XML export (sp vs dp, #AARRGGBB, XML escape, leading digit, dedup)
      const xmlOut = exportDtcgTokens(exportTree, "android-xml");
      assert.match(xmlOut, /^<\?xml version="1\.0" encoding="utf-8"\?>\s*<resources>/);
      assert.match(xmlOut, /<color name="color_brand">#FF1D4ED8<\/color>/);
      assert.match(xmlOut, /<color name="color_brand_primary">#FF2563EB<\/color>/);
      assert.match(xmlOut, /<color name="color_brand_primary_2">#FF3B82F6<\/color>/);
      assert.match(xmlOut, /<color name="color_surface_dark">#FF0F172A<\/color>/);
      assert.match(xmlOut, /<dimen name="spacing_md">16dp<\/dimen>/);
      assert.match(xmlOut, /<dimen name="spacing_lg">24dp<\/dimen>/);
      assert.match(xmlOut, /<dimen name="typography_font_size_body">16sp<\/dimen>/);
      assert.match(xmlOut, /<dimen name="token_2xl">32dp<\/dimen>/);
      assert.match(xmlOut, /<string name="font_sans">\\&quot;Inter &amp; Co\\&quot;, system-ui, sans-serif<\/string>/);

      // 6. Fail-closed checks (unresolved, circular, invalid format)
      assert.throws(() => exportDtcgTokens({ a: { $type: "color", $value: "{missing.x}" } }, "css"), /unresolved/i);
      assert.throws(() => exportDtcgTokens({ a: { $type: "color", $value: "{b}" }, b: { $type: "color", $value: "{a}" } }, "ios-swift"), /circular/i);
      assert.throws(() => exportDtcgTokens(exportTree, "kotlin-compose"), /Unsupported token export format/i);

      // 7. Directory / split light+dark files + CLI (--export & export subcommand + invalid flags) + scanTarget cache hook
      const expDir = join(scratch, "export-dir");
      mkdirSync(join(expDir, "tokens"), { recursive: true });
      mkdirSync(join(expDir, "src"), { recursive: true });
      writeFileSync(
        join(expDir, "tokens/light.tokens.json"),
        JSON.stringify({ color: { bg: { $type: "color", $value: "#ffffff" }, text: { $type: "color", $value: "#111827" } } })
      );
      writeFileSync(
        join(expDir, "tokens/dark.tokens.json"),
        JSON.stringify({ color: { bg: { $type: "color", $value: "#0f172a" }, text: { $type: "color", $value: "#f8fafc" } } })
      );
      writeFileSync(join(expDir, "src/app.css"), ".btn { color: #ff00aa; }\n");

      const dirSwift = exportDtcgTokens(expDir, "ios-swift");
      assert.match(dirSwift, /public enum Dark \{[\s\S]*colorBg = UIColor/);

      const tokSelf = fileURLToPath(TOKENS_MODULE_URL);
      const outSwiftPath = join(scratch, "Tokens.swift");
      const cliExp1 = spawnSync(process.execPath, [tokSelf, expDir, "--export", "ios-swift", "--out", outSwiftPath], { encoding: "utf8" });
      assert.equal(cliExp1.status, 0, `--export ios-swift failed: ${cliExp1.stderr}`);
      assert.equal(readFileSync(outSwiftPath, "utf8"), dirSwift);

      assert.equal(cliExp1.stdout, "", "--out writes the file only; the export is not echoed to stdout");
      {
        // Control characters in a token value (string, border style, cubic-bezier item, mode value) or key never reach an exported line or the error text.
        const nl = String.fromCharCode(10);
        const esc = String.fromCharCode(27);
        const ctlRe = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;
        const brand = { $type: "color", $value: "#ff0000" };
        const evilValues = [
          { $type: "fontFamily", $value: "a" + nl + "::error::INJ " + esc + "[31mRED" },
          { $type: "border", $value: { width: "1px", style: "solid" + nl + "::error::INJ", color: "#000000" } },
          { $type: "cubicBezier", $value: [0, 0, 1, "1)" + nl + "::error::INJ"] },
          { $type: "color", $value: "#000000", $extensions: { mode: { dark: "#fff" + nl + "::error::INJ" } } },
        ];
        for (const evilTok of evilValues) {
          for (const fmt of ["css", "tailwind-v4", "android-xml", "ios-swift"]) {
            assert.throws(() => exportDtcgTokens({ color: { brand }, misc: { note: evilTok } }, fmt), (err) => /contains a control character/.test(err.message) && !ctlRe.test(err.message) && !err.message.includes(nl), `${fmt} export refuses ${evilTok.$type} with a control character`);
          }
        }
        const evilDir = join(scratch, "export-ctl");
        mkdirSync(evilDir, { recursive: true });
        writeFileSync(join(evilDir, "tokens.json"), JSON.stringify({ color: { brand, ["x" + nl + "::error::KEY"]: { $type: "color", $value: "{nope.missing}" } } }));
        const evilCli = spawnSync(process.execPath, [tokSelf, evilDir, "--export", "css"], { encoding: "utf8" });
        assert.equal(evilCli.status, 2);
        assert.ok(evilCli.stderr.includes("x\\x0a::error::KEY") && !/^::error::/m.test(evilCli.stderr) && evilCli.stdout === "", `export error text is escaped: ${JSON.stringify(evilCli.stderr)}`);
        assert.equal(notAnalysedLine({ path: "d" + nl + "::error::P/tokens.json", reason: "invalid-json (x" + esc + "]0;T)" }), "  [NOT ANALYSED] d\\x0a::error::P/tokens.json — invalid-json (x\\x1b]0;T)");
        assert.equal(notAnalysedLine({ path: "src/tokens.json", reason: "invalid-json (Unexpected end)" }), "  [NOT ANALYSED] src/tokens.json — invalid-json (Unexpected end)");
      }

      const cliExp2 = spawnSync(process.execPath, [tokSelf, "export", expDir, "--format", "android-xml"], { encoding: "utf8" });
      assert.equal(cliExp2.status, 0, `export subcommand failed: ${cliExp2.stderr}`);
      assert.match(cliExp2.stdout, /<color name="color_bg_dark">#FF0F172A<\/color>/);

      const cliExpDefault = spawnSync(process.execPath, [tokSelf, "export"], { cwd: expDir, encoding: "utf8" });
      assert.equal(cliExpDefault.status, 0, `export default . dtcg failed: ${cliExpDefault.stderr}`);
      assert.equal(validateDtcgTokens(JSON.parse(cliExpDefault.stdout)).blockingIssues.length, 0);

      // Invalid flag combinations must exit non-zero
      for (const badArgs of [
        [expDir, "--export", "css", "--json"],
        [expDir, "--export", "css", "--sarif", join(scratch, "out.sarif")],
        [expDir, "--export", "css", "--github"],
        [expDir, "--export", "css", "--format", "dense"],
        [expDir, "--export", "unknown-fmt"],
        ["export", expDir, "--format", "sarif"],
        ["export", expDir, "--json"],
      ]) {
        const badRes = spawnSync(process.execPath, [tokSelf, ...badArgs], { encoding: "utf8" });
        assert.notEqual(badRes.status, 0, `Expected non-zero exit for invalid args: ${badArgs.join(" ")}`);
      }

      // R3.2 scanTarget precollectedFiles & readText hook parity
      const baselineScan = scanTarget(expDir);
      const precollected = ["tokens/light.tokens.json", "tokens/dark.tokens.json", "src/app.css"].map((rel) => ({
        full: join(expDir, rel),
        abs: join(expDir, rel),
        rel,
        isSym: false,
      }));
      const readHits = new Map();
      const cachedScan = scanTarget(expDir, {
        precollectedFiles: precollected,
        readText: (absP) => {
          readHits.set(absP, (readHits.get(absP) || 0) + 1);
          return readFileSync(absP, "utf8");
        },
      });
      assert.deepEqual(cachedScan.filesScanned, baselineScan.filesScanned);
      assert.deepEqual(cachedScan.dtcg, baselineScan.dtcg);
      assert.deepEqual(cachedScan.drift, baselineScan.drift);
      assert.deepEqual(cachedScan.ciFindings.counts, baselineScan.ciFindings.counts);
      assert.ok(readHits.size >= 3, "scanTarget readText cache hook must be invoked");
    }
  });

  section("jobs", () => {
    // C5: the per-file drift loop in worker threads gives the sequential result, key for key and in the same order.
    {
      const c5Dir = mkdtempSync(join(scratch, "c5-"));
      writeFileSync(join(c5Dir, "tokens.css"), ":root { --brand: #2563eb; --space-2: 8px; --unused-a: #111827; }\n@theme { --color-accent: #2563eb; }\n");
      writeFileSync(join(c5Dir, "og.tsx"), 'import { ImageResponse } from "next/og";\nexport default () => new ImageResponse(<div style={{ color: "#fff" }} />);\n');
      for (let i = 0; i < 30; i++) {
        writeFileSync(
          join(c5Dir, `a${String(i).padStart(2, "0")}.css`),
          `.c${i} { --brand: #2563eb; --local-${i % 4}: ${i}px; color: #2563e${i % 10}; padding: ${5 + (i % 7)}px; z-index: ${i % 3 ? 2 : 99999}; margin: 0 !important; border-radius: ${i % 5}px; }\n` +
            (i % 6 === 0 ? `/* dsaf-ignore dsaf/hardcoded-color -- sample swatch ${i} kept for the legacy canvas */\n.w${i} { color: #abcde${i % 10}; background: var(--brand); }\n` : `.u${i} { color: var(--local-${i % 4}); }\n`)
        );
        writeFileSync(join(c5Dir, `v${String(i).padStart(2, "0")}.tsx`), `export const V${i} = () => <div className="p-[${(i % 5) + 6}px] bg-[#12345${i % 10}] text-red-500 rounded-[${i % 4}px]" style={{ color: "#fe${i % 10}" }} />;\n`);
      }
      const strip = (r) => ({ ...r, generated: null });
      const c5Seq = strip(scanTarget(c5Dir));
      assert.ok(c5Seq.ciFindings.active.length > 60 && c5Seq.ciFindings.waived.length > 0 && c5Seq.drift.sampleViolations.length === 25 && c5Seq.drift.serverImageFiles.length === 1, JSON.stringify(c5Seq.ciFindings.counts));
      let c5Waited = 0;
      assert.deepEqual(strip(scanTarget(c5Dir, { jobs: 3, whileWorkersRun: () => c5Waited++ })), c5Seq, "C5: scanTarget jobs=3 must equal jobs=1");
      assert.equal(c5Waited, 1, "C5: whileWorkersRun runs once, while the workers scan");
      const c5Bounded = { readText: (absP, maxBytes) => (statSync(absP).size > maxBytes ? null : readFileSync(absP, "utf8")) };
      assert.deepEqual(strip(scanTarget(c5Dir, { ...c5Bounded, jobs: 4 })), strip(scanTarget(c5Dir, c5Bounded)), "C5: same with a caller readText");
      // every finding with one value gets the classification of the first (memo), including its own candidates array
      const c5Exact = c5Seq.ciFindings.active.filter((f) => f.scaleClass === "exact" && f.message.includes("--space-2"));
      assert.ok(c5Exact.length >= 2 && c5Exact.every((f) => f.scaleDistancePx === 0 && f.message.endsWith(")")) && c5Exact[0].scaleCandidates !== c5Exact[1].scaleCandidates, JSON.stringify(c5Exact.slice(0, 2)));
      // a file that makes the workers throw surfaces the sequential loop's own error
      const c5Ghost = { precollectedFiles: [join(c5Dir, "a00.css"), join(c5Dir, "a01.css"), join(c5Dir, "ghost.css")] };
      assert.throws(() => scanTarget(c5Dir, { ...c5Ghost, jobs: 2 }), (err) => err.code === "ENOENT");
      assert.throws(
        () =>
          scanTarget(c5Dir, {
            jobs: 2,
            whileWorkersRun: () => {
              throw new Error("whileWorkersRun boom");
            },
          }),
        /whileWorkersRun boom/,
        "scanTarget must rethrow whileWorkersRun errors without leaking the worker pool"
      );
      assert.deepEqual(strip(scanTarget(c5Dir, { jobs: 2 })), c5Seq, "Worker pool remains healthy after whileWorkersRun error");
    }
  });

  section("theme-contract", () => {
    // B7(c): Tailwind v4 theme-namespace contract (dsaf/tailwind-theme-contract), same result in workers.
    {
      const twcDir = mkdtempSync(join(scratch, "twc-"));
      const twcOf = (opts) => scanTarget(twcDir, opts).ciFindings.active.filter((f) => f.ruleId === "dsaf/tailwind-theme-contract").map((f) => `${f.file}:${f.line} ${f.message}`);
      writeFileSync(join(twcDir, "theme.css"), '@theme {\n  --spacing-*: initial;\n  --spacing-sm: 8px;\n  --gap: 8px;\n  --header: 64px;\n}\n@theme inline { --soft: 4px; }\n@source inline("gap-gap p-soft");\n.bar { height: var(--header); }\n');
      // reported: md:p-4 (numeric, base reset), md:p-wide (named, no variable). Silent: p-button / p-2 (no variant), md:p-sm (backed), h-header (read with var()).
      writeFileSync(join(twcDir, "a.tsx"), 'export const A = () => <div className="md:p-4 p-2 md:p-sm md:p-wide p-button h-header">{/* md:p-nope */}</div>;\n');
      const twcSeq = twcOf();
      assert.deepEqual(
        twcSeq.map((m) => m.replace(/ generates no CSS.*| is outside.*/, "")),
        ["a.tsx:1 Tailwind utility `md:p-4`", "a.tsx:1 Tailwind utility `md:p-wide`", "theme.css:4 Theme variable `--gap`"],
        JSON.stringify(twcSeq)
      );
      assert.deepEqual(twcOf({ jobs: 2 }), twcSeq, "B7(c): jobs=2 must equal jobs=1");
      writeFileSync(join(twcDir, "plugin.css"), '@plugin "./p.js";\n');
      assert.deepEqual(twcOf(), [], "B7(c): a Tailwind plugin may define any utility, so nothing is reported");

      // Round 4 ReDoS regression: hyphenated token names must validate without exponential backtracking
      const redosTokDir = mkdtempSync(join(scratch, "r4-redos-tok-"));
      writeFileSync(
        join(redosTokDir, "tokens.tokens.json"),
        JSON.stringify({
          color: {
            [`code${"-a".repeat(30)}x`]: { $type: "color", $value: "#1d4ed8" },
            [`syntax${"-a".repeat(30)}x`]: { $type: "color", $value: "#ffffff" },
          },
        })
      );
      const t0 = Date.now();
      scanTarget(redosTokDir);
      assert.ok(Date.now() - t0 < budgetMs(5000), "token path classifiers must run without ReDoS");

      // R7-SEC-H1: Billion Laughs diamond/exponential color-mix & export alias DAGs must complete linearly
      const expandDosDir = mkdtempSync(join(scratch, "r7-expand-dos-"));
      const dag = { c0: { $type: "color", $value: "#1d4ed8" } };
      for (let i = 1; i <= 26; i++) {
        dag[`c${i}`] = { $type: "color", $value: `color-mix(in srgb, {c${i - 1}} 50%, {c${i - 1}} 50%)` };
      }
      writeFileSync(join(expandDosDir, "tokens.tokens.json"), JSON.stringify(dag));
      const tDag0 = performance.now();
      const dagScan = scanTarget(expandDosDir);
      assert.ok(dagScan.dtcg.tokenCount === 27);
      assert.ok(performance.now() - tDag0 < budgetMs(5000), "R7-SEC-H1: 26-level color-mix DAG must resolve in bounded time");

      const expBombs = { e0: { $type: "color", $value: "#0f172a" } };
      for (let i = 1; i <= 10; i++) {
        expBombs[`e${i}`] = { $type: "dimension", $value: Array.from({ length: 10 }, () => `{e${i - 1}}`).join(" ") };
      }
      const expBombsPath = join(expandDosDir, "bomb.tokens.json");
      writeFileSync(expBombsPath, JSON.stringify(expBombs));
      const tExp0 = performance.now();
      assert.throws(() => exportDtcgTokens(expBombsPath, "css"), /exceeded/i, "R7-SEC-H1: exportDtcgTokens must bound string expansion bombs");
      assert.ok(performance.now() - tExp0 < budgetMs(2500), "R7-SEC-H1: export expansion bomb must abort immediately");

      // R8-SEC-H1: Exponential $extends (Billion Laughs) cloning DoS must abort linearly within budget
      const extBombDoc = {
        l0: { leaf: { $type: "color", $value: "#1d4ed8" } },
      };
      for (let lvl = 1; lvl <= 8; lvl++) {
        const grp = {};
        for (let k = 0; k < 10; k++) {
          grp[`k${k}`] = { $extends: `{l${lvl - 1}}` };
        }
        extBombDoc[`l${lvl}`] = grp;
      }
      const extIssues = [];
      const tExt0 = performance.now();
      resolveDtcgExtends(extBombDoc, extIssues);
      assert.ok(performance.now() - tExt0 < budgetMs(5000), "R8-SEC-H1: exponential $extends DAG must abort in <5000ms");
      assert.ok(extIssues.some((iss) => iss.type === "extends_budget_exceeded"), "R8-SEC-H1: must report extends_budget_exceeded");
      assert.throws(() => exportDtcgTokens(extBombDoc, "css"), /extends_budget_exceeded/, "R8-SEC-H1: exportDtcgTokens must reject $extends bombs");

      // A large flat token file with no $extends is not fan-out: it must keep every token and export cleanly.
      {
        const bigFlat = { color: {} };
        for (let i = 0; i < 20000; i++) bigFlat.color[`c${i}`] = { $type: "color", $value: "#aabbcc" };
        const bigIssues = [];
        const bigRes = resolveDtcgExtends(bigFlat, bigIssues);
        assert.deepEqual(bigIssues, [], `a 20,000-token file without $extends must not trip the budget: ${JSON.stringify(bigIssues.slice(0, 2))}`);
        assert.equal(Object.keys(bigRes.color).length, 20000);
        const bigCss = exportDtcgTokens(bigFlat, "css");
        assert.match(bigCss, /--color-c19999: #aabbcc;/, "exporting 20,000 literal tokens must not exhaust the alias budget");
      }

      // R8-SEC-H2: Deeply nested CSS expressions must return null cleanly without throwing stack overflow
      assert.equal(evalCssNumericExpr("(".repeat(4000) + "1" + ")".repeat(4000)), null, "R8-SEC-H2: deep parens must return null");
      assert.equal(evalCssNumericExpr("-".repeat(4000) + "1"), null, "R8-SEC-H2: deep unary operators must return null");
      assert.equal(parseCssColorToSpaceColor(`rgb(${"(".repeat(4000)}1${")".repeat(4000)} 0 0)`), null, "R8-SEC-H2: deep nested rgb() expression must return null without throwing");

      // R9-SEC-H1: Primitive array fan-out in $extends must be bounded by clone budget
      const primBomb = { base: { a: { $type: "number", $value: Array.from({ length: 50000 }, (_, i) => i) } }, l1: {}, l2: {}, l3: {} };
      for (let i = 0; i < 10; i++) {
        primBomb.l1[`a${i}`] = { $extends: "{base}" };
        primBomb.l2[`b${i}`] = { $extends: "{l1}" };
        primBomb.l3[`c${i}`] = { $extends: "{l2}" };
      }
      const primIssues = [];
      const tPrim0 = performance.now();
      resolveDtcgExtends(primBomb, primIssues);
      assert.ok(performance.now() - tPrim0 < budgetMs(5000), "R9-SEC-H1: primitive array $extends bomb must abort in <5000ms");
      assert.ok(primIssues.some((iss) => iss.type === "extends_budget_exceeded"), "R9-SEC-H1: must report extends_budget_exceeded on primitive fan-out");

      // R9-SEC-H4: Deep light-dark() & 15,000-node alias chains must not trigger RangeError
      const deepLdVal = { a: { $type: "color", $value: "#ffffff" }, b: { $type: "color", $value: "light-dark(".repeat(4000) + "{a}" + ", #000000)".repeat(4000) } };
      const deepLdRes = validateDtcgTokens(flattenTokens(deepLdVal));
      assert.equal(typeof deepLdRes.tokenCount, "number");
      const chainDoc = {};
      for (let i = 0; i < 14999; i++) chainDoc[`c${i}`] = { $value: `{c${i + 1}}` };
      chainDoc.c14999 = { $type: "color", $value: "#1d4ed8" };
      const chainVal = validateDtcgTokens(flattenTokens(chainDoc));
      assert.equal(chainVal.blockingIssues.length, 0, "R9-SEC-H4: 15,000-token linear chain must validate iteratively without RangeError");
      assert.throws(() => exportDtcgTokens(chainDoc, "dtcg"), /depth exceeded/i, "R9-SEC-H4: exportDtcgTokens on deep chain throws depth Error cleanly instead of RangeError");

      // R9-ENG-M4 & R9-ENG-M7: tokens CLI honors --config / --profile / --rule-set / --max-file-size / locked policy & ..bad.css safety
      const polTokDir = join(scratch, "r9-tok-policy");
      mkdirSync(join(polTokDir, ".dsaf"), { recursive: true });
      writeFileSync(join(polTokDir, "..bad.css"), ".bad { color: #ff00aa; }\n");
      writeFileSync(join(polTokDir, "dsaf.config.json"), JSON.stringify({
        profile: "strict",
        rules: { "dsaf/hardcoded-color": "error" },
        ignores: ["ignored/**"],
        locked: ["profile"],
      }));
      const cliBase = spawnSync(process.execPath, [fileURLToPath(TOKENS_MODULE_URL), polTokDir, "--json", "--fail-on", "floor"], { encoding: "utf8" });
      assert.equal(cliBase.status, 1, "R9-ENG-M4: ..bad.css color raised to floor via config.rules must trigger floor gate on CLI");
      const cliBaseJson = JSON.parse(cliBase.stdout);
      assert.equal(cliBaseJson.ciFindings.counts.floor, 1);
      const cliLocked = spawnSync(process.execPath, [fileURLToPath(TOKENS_MODULE_URL), polTokDir, "--profile", "wcag22-aa", "--json"], { encoding: "utf8" });
      assert.equal(cliLocked.status, 2, "R9-ENG-M4: --profile overriding locked config.profile must exit 2");
      const cliCap = spawnSync(process.execPath, [fileURLToPath(TOKENS_MODULE_URL), polTokDir, "--max-file-size", "8", "--json"], { encoding: "utf8" });
      assert.equal(cliCap.status, 0);
      assert.equal(JSON.parse(cliCap.stdout).ciFindings.counts.floor, 0, "R9-ENG-M7: --max-file-size 8 must skip oversized ..bad.css");
      writeFileSync(
        join(polTokDir, ".dsaf/waivers.json"),
        JSON.stringify({ waivers: [{ rule: "dsaf/hardcoded-color", files: ["..bad.css"], owner: "team-ui", reason: "Scheduled token migration" }] })
      );
      writeFileSync(join(polTokDir, "dsaf.config.json"), JSON.stringify({ profile: "wcag22-aa", ignores: ["ignored/**"] }));
      const cliWaived = spawnSync(process.execPath, [fileURLToPath(TOKENS_MODULE_URL), polTokDir, "--json"], { encoding: "utf8" });
      assert.equal(cliWaived.status, 0);
      assert.equal(JSON.parse(cliWaived.stdout).ciFindings.counts.waived, 1, "R9-ENG-M4: tokens CLI must apply central waivers & config profile");

      // R10-SEC-H2/H3/M10 & R10-ENG-H2/M2: custom-mode contrast bucket/cap, unbalanced light-dark(, deep JSON, maxFileBytes: 0, single-file ignores, --scope waivers
      const r10Dir = join(scratch, "r10-tok");
      mkdirSync(join(r10Dir, "sub/.dsaf"), { recursive: true });
      const bigModesObj = {};
      for (let m = 0; m < 40; m++) {
        bigModesObj[`m${m}`] = {
          text: { $type: "color", $value: "#111111" },
          surface: { $type: "color", $value: "#ffffff" },
          card: { $type: "color", $value: "#f8fafc" },
        };
      }
      const modeBomb = {
        fg: { $type: "color", $value: "#111111" },
        bg: { $type: "color", $value: "#ffffff" },
        onPrimary: { $type: "color", $value: "#111111", $extensions: { "com.figma.modes": Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`m${i}`, "#111111"])) } },
        surface: { $type: "color", $value: "#ffffff", $extensions: { "com.figma.modes": Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`m${i}`, "#ffffff"])) } },
        ...bigModesObj,
      };
      const tModes0 = performance.now();
      const modeRes = validateDtcgTokens(flattenTokens(modeBomb));
      assert.ok(performance.now() - tModes0 < budgetMs(5000), "R10-SEC-H2: many-mode contrast check must stay <5000ms");
      assert.ok(modeRes.tokenCount > 0);

      const unbalLd = {
        a: { $type: "color", $value: "#ffffff" },
        b: { $type: "color", $value: "light-dark(".repeat(20_000) + "{a}" },
      };
      const tUnbal0 = performance.now();
      validateDtcgTokens(flattenTokens(unbalLd));
      assert.ok(performance.now() - tUnbal0 < budgetMs(2500), "R10-SEC-H3: unbalanced light-dark( calls must finish in <2500ms");

      let deepJson = { $type: "color", $value: "#111111" };
      for (let i = 0; i < 6000; i++) deepJson = { n: deepJson };
      mkdirSync(join(r10Dir, "deep-only"), { recursive: true });
      const deepJsonText = '{"n":'.repeat(6000) + '{"$type":"color","$value":"#111111"}' + "}".repeat(6000);
      writeFileSync(join(r10Dir, "deep-only/deep.tokens.json"), deepJsonText);
      assert.doesNotThrow(() => scanTarget(join(r10Dir, "deep-only")), "R10-SEC-H3: deeply nested JSON must not throw RangeError in scanTarget");
      assert.throws(
        () => exportDtcgTokens(deepJson, "dtcg"),
        /extends_budget_exceeded/i,
        "R10-SEC-H3: deeply nested JSON must reject cleanly via extends_budget_exceeded, not RangeError"
      );

      const css6m = join(r10Dir, "sub/large.css");
      writeFileSync(css6m, `.a { color: #123456; }\n${"/* pad */\n".repeat(600_000)}`);
      const prevEnvMax = process.env.DSAF_MAX_FILE_BYTES;
      process.env.DSAF_MAX_FILE_BYTES = "10";
      try {
        const resJ1 = scanTarget(join(r10Dir, "sub/large.css"), { maxFileBytes: 0, jobs: 1 });
        const resJ2 = scanTarget(join(r10Dir, "sub"), { maxFileBytes: 0, jobs: 2 });
        assert.equal(resJ1.drift.hardcodedColorHits, 1, "R10-ENG-H2: explicit maxFileBytes: 0 must allow >5MB file");
        assert.equal(resJ2.drift.hardcodedColorHits, 1, "R10-ENG-H2: worker --jobs 2 with maxFileBytes: 0 must match single-threaded result under DSAF_MAX_FILE_BYTES=10");
        assert.ok(!isAbsolute(resJ1.ciFindings.active[0].file), "R10-ENG-M2: single-file finding must not leak raw absolute path");
      } finally {
        if (prevEnvMax === undefined) delete process.env.DSAF_MAX_FILE_BYTES;
        else process.env.DSAF_MAX_FILE_BYTES = prevEnvMax;
      }

      const ignoredSingle = join(r10Dir, "sub/ignored.css");
      writeFileSync(ignoredSingle, ".ign { color: #ff0099; }\n");
      writeFileSync(join(r10Dir, "dsaf.config.json"), JSON.stringify({ ignores: ["sub/ignored.css"] }));
      const ignSingleRes = scanTarget(ignoredSingle, { config: { path: join(r10Dir, "dsaf.config.json"), ignores: ["sub/ignored.css"] } });
      assert.equal(ignSingleRes.filesScanned.uiAndStyle, 0, "R10-ENG-M2: single-file target matching config.ignores must be skipped");

      writeFileSync(join(r10Dir, "sub/scoped.css"), ".s { color: #ab12cd; }\n");
      writeFileSync(
        join(r10Dir, "sub/.dsaf/waivers.json"),
        JSON.stringify({ waivers: [{ rule: "dsaf/hardcoded-color", files: ["scoped.css"], owner: "team-ui", reason: "Scoped waiver check" }] })
      );
      const cliScopedWaived = spawnSync(process.execPath, [fileURLToPath(TOKENS_MODULE_URL), r10Dir, "--scope", "sub", "--max-file-size", "200000", "--json"], { encoding: "utf8" });
      assert.equal(cliScopedWaived.status, 0, `R10-ENG-M2: --scope waivers check failed: ${cliScopedWaived.stderr}`);
      assert.ok(JSON.parse(cliScopedWaived.stdout).ciFindings.counts.waived >= 1, "R10-ENG-M2: CLI --scope must load sub/.dsaf/waivers.json");

      // R11-ENG-H1 & R11-ENG-M7: explicit --config respects locks & --scope SARIF preserves root .dsaf/waivers.json
      const r11TokRepo = join(scratch, "r11-tok-sarif");
      mkdirSync(join(r11TokRepo, ".dsaf"), { recursive: true });
      mkdirSync(join(r11TokRepo, "sub"), { recursive: true });
      writeFileSync(join(r11TokRepo, "dsaf.config.json"), JSON.stringify({ profile: "strict", locked: ["profile"], rules: { "dsaf/hardcoded-color": "error" } }));
      writeFileSync(join(r11TokRepo, "lax.json"), JSON.stringify({ profile: "wcag22-aa" }));
      writeFileSync(join(r11TokRepo, "sub/a.css"), ".a { color: #112233; }\n");
      writeFileSync(
        join(r11TokRepo, ".dsaf/waivers.json"),
        JSON.stringify({ waivers: [{ rule: "dsaf/hardcoded-color", files: ["sub/a.css"], owner: "team-ui", reason: "Rejected floor waiver in root" }] })
      );
      const tokLockCli = spawnSync(process.execPath, [fileURLToPath(TOKENS_MODULE_URL), r11TokRepo, "--config", join(r11TokRepo, "lax.json"), "--json"], { encoding: "utf8" });
      assert.equal(tokLockCli.status, 2, "R11-ENG-H1: dsaf tokens --config must not weaken locked workspace config");
      const tokScopedSarif = spawnSync(process.execPath, [fileURLToPath(TOKENS_MODULE_URL), r11TokRepo, "--scope", "sub", "--format", "sarif"], { encoding: "utf8" });
      const tokSarifJson = JSON.parse(tokScopedSarif.stdout);
      const wUri = tokSarifJson.runs[0].results.map((r) => r.locations?.[0]?.physicalLocation?.artifactLocation?.uri).find((u) => u && u.includes("waivers.json"));
      assert.equal(wUri, ".dsaf/waivers.json", "R11-ENG-M7: --scope SARIF must keep root .dsaf/waivers.json path");

      // R12-ENG-H1 & R12-ENG-L11: git subdir check keeps root waiver in %SRCROOT% & symlinked --scope uses realpath for config extends
      const r12TokGit = join(scratch, "r12-tok-git");
      mkdirSync(join(r12TokGit, ".git"), { recursive: true });
      mkdirSync(join(r12TokGit, ".dsaf"), { recursive: true });
      mkdirSync(join(r12TokGit, "apps/web"), { recursive: true });
      writeFileSync(join(r12TokGit, "dsaf.config.json"), JSON.stringify({ rules: { "dsaf/hardcoded-color": "error" } }));
      writeFileSync(join(r12TokGit, "apps/web/a.css"), ".a { color: #112233; }\n");
      writeFileSync(
        join(r12TokGit, ".dsaf/waivers.json"),
        JSON.stringify({ waivers: [{ rule: "dsaf/hardcoded-color", files: ["apps/web/**"], owner: "team-ui", reason: "Rejected waiver in git root" }] })
      );
      const subTokSarif = spawnSync(process.execPath, [fileURLToPath(TOKENS_MODULE_URL), join(r12TokGit, "apps/web"), "--format", "sarif"], { encoding: "utf8" });
      const subTokUri = JSON.parse(subTokSarif.stdout).runs[0].results.find((r) => r.ruleId === "dsaf/floor-waiver-rejected")?.locations?.[0]?.physicalLocation?.artifactLocation?.uri;
      assert.equal(subTokUri, ".dsaf/waivers.json", "R12-ENG-H1: subdir dsaf tokens must keep root .dsaf/waivers.json inside %SRCROOT%");
      const symTargetDir = join(r12TokGit, "packages/real-ui");
      mkdirSync(symTargetDir, { recursive: true });
      writeFileSync(join(r12TokGit, "packages/base.json"), JSON.stringify({ profile: "strict", rules: { "dsaf/hardcoded-color": "off" } }));
      writeFileSync(join(symTargetDir, "dsaf.config.json"), JSON.stringify({ extends: "../base.json" }));
      writeFileSync(join(symTargetDir, "b.css"), ".b { color: #112233; }\n");
      if (trySymlink(resolve(symTargetDir), join(r12TokGit, "alias-ui"), "dir")) {
        const symTokCli = spawnSync(process.execPath, [fileURLToPath(TOKENS_MODULE_URL), r12TokGit, "--scope", "alias-ui", "--json"], { encoding: "utf8" });
        assert.equal(symTokCli.status, 0, `R12-ENG-L11: symlinked --scope must resolve relative extends cleanly: ${symTokCli.stderr}`);
      }

      // R14-ENG-H1 & R14-ENG-M4: inline dsaf/floor-waiver-rejected keeps source path; dsaf/unused-ignore: off clears ciFindings.unusedIgnores
      const r14TokSub = join(r12TokGit, "r14-inline");
      mkdirSync(r14TokSub, { recursive: true });
      const r14InlineTokCss = join(r14TokSub, "inline.css");
      writeFileSync(r14InlineTokCss, "/* dsaf-ignore dsaf/hardcoded-color -- attempt inline floor */\n.a { color: #112233; }\n");
      const r14InlineTokSarif = spawnSync(
        process.execPath,
        [fileURLToPath(TOKENS_MODULE_URL), r12TokGit, "--scope", "r14-inline", "--format", "sarif"],
        { encoding: "utf8" }
      );
      const r14TokUri = JSON.parse(r14InlineTokSarif.stdout).runs[0].results.find((r) => r.ruleId === "dsaf/floor-waiver-rejected")?.locations?.[0]?.physicalLocation?.artifactLocation?.uri;
      assert.equal(r14TokUri, "r14-inline/inline.css", "R14-ENG-H1: inline dsaf/floor-waiver-rejected must keep CSS file path in SARIF");
      const r14UnusedScan = scanTarget(r14TokSub, {
        reportUnusedIgnores: true,
        config: { rules: { "dsaf/unused-ignore": "off" } },
      });
      assert.equal(r14UnusedScan.ciFindings.unusedIgnores.length, 0, "R14-ENG-M4: dsaf/unused-ignore: off must clear ciFindings.unusedIgnores");
      assert.equal(r14UnusedScan.ciFindings.active.some((f) => f.ruleId === "dsaf/unused-ignore"), false, "R15-ENG-M2: dsaf/unused-ignore: off must clear active findings even without applyGatePolicy");
      assert.equal(r14UnusedScan.ciFindings.counts.finish, 0, "R15-ENG-M2: counts.finish must be 0 when dsaf/unused-ignore is off");

      // R16-ENG-L1: scanTarget honors defaultProfile when applyGatePolicy=true & profile/config.profile omitted, with precedence profile > config.profile > defaultProfile
      const r16TokDefDir = join(scratch, "r16-tok-def-profile");
      mkdirSync(r16TokDefDir, { recursive: true });
      writeFileSync(
        join(r16TokDefDir, "tokens.json"),
        JSON.stringify({ color: { brand: { $type: "color", $value: "{color.missing}" } } })
      );
      const r16TokDefWcag = scanTarget(r16TokDefDir, { applyGatePolicy: true, defaultProfile: "wcag22-aa" });
      assert.equal(
        r16TokDefWcag.ciFindings.active.find((f) => f.ruleId === "dsaf/dtcg-unresolved-ref")?.tier,
        "reflex",
        "R16-ENG-L1: scanTarget defaultProfile='wcag22-aa' must demote design-system Floor rule"
      );
      const r16TokCfgDs = scanTarget(r16TokDefDir, {
        applyGatePolicy: true,
        defaultProfile: "wcag22-aa",
        config: { profile: "design-system" },
      });
      assert.equal(
        r16TokCfgDs.ciFindings.active.find((f) => f.ruleId === "dsaf/dtcg-unresolved-ref")?.tier,
        "floor",
        "R16-ENG-L1: config.profile must override defaultProfile in scanTarget"
      );
      const r16TokExpDs = scanTarget(r16TokDefDir, {
        applyGatePolicy: true,
        defaultProfile: "wcag22-aa",
        config: { profile: "wcag21-aa" },
        profile: "design-system",
      });
      assert.equal(
        r16TokExpDs.ciFindings.active.find((f) => f.ruleId === "dsaf/dtcg-unresolved-ref")?.tier,
        "floor",
        "R16-ENG-L1: explicit profile must override config.profile and defaultProfile in scanTarget"
      );

      // R17-SEC-H1 & R17-SEC-M2: linear Tailwind @theme contract scan, :where(...) masking, light-dark(...), and deep paren peeling
      const r17TwDir = join(scratch, "r17-tw-redos");
      mkdirSync(r17TwDir, { recursive: true });
      writeFileSync(join(r17TwDir, "theme.css"), "@theme {\n  --spacing-*: initial;\n  --spacing-sm: 8px;\n}\n");
      writeFileSync(join(r17TwDir, "page.tsx"), `export const C = () => <div className="${"@".repeat(32_000)} md:p-wide" />;\n`);
      const tTw0 = performance.now();
      const r17TwRes = scanTarget(r17TwDir, { applyGatePolicy: true });
      assert.ok(performance.now() - tTw0 < budgetMs(2500), "R17-SEC-H1: Tailwind @theme contract scan must avoid ReDoS on 32k @");
      assert.ok(r17TwRes.ciFindings.active.some((f) => f.ruleId === "dsaf/tailwind-theme-contract" && f.message.includes("md:p-wide")), "R17-SEC-H1: still detects md:p-wide");

      const r17CssWhere = join(r17TwDir, "where.css");
      writeFileSync(r17CssWhere, `.card ${":where(a)".repeat(8_000)} { color: #112233; }\n`);
      const tWhere0 = performance.now();
      scanTarget(r17CssWhere);
      assert.ok(performance.now() - tWhere0 < budgetMs(2500), "R17-SEC-M2: 8k :where() selector masking must finish in <2500ms");

      const r17LdDir = join(scratch, "r17-ld");
      mkdirSync(r17LdDir, { recursive: true });
      writeFileSync(
        join(r17LdDir, "tokens.json"),
        JSON.stringify({ color: { bg: { $type: "color", $value: "light-dark(a,b) ".repeat(8_000) } } })
      );
      const tLd0 = performance.now();
      scanTarget(r17LdDir);
      assert.ok(performance.now() - tLd0 < budgetMs(2500), "R17-SEC-M2: 8k light-dark() refs must finish in <2500ms");

      const r17ParenExpr = `${"(".repeat(4_000)}'13px' as const${")".repeat(4_000)}`;
      const tParen0 = performance.now();
      const r17SpRes = extractSpacingValueBranches(r17ParenExpr, { includeUnitlessPx: true });
      assert.ok(performance.now() - tParen0 < budgetMs(2500), "R17-SEC-M2: 4k nested paren trimming must finish in <2500ms");
      assert.equal(r17SpRes.trim(), "'13px'", "R17-SEC-M2: 4k nested paren still extracts 13px");

      // R18-SEC-M1 + R18-SEC-M2 + R18-ENG-M3 regressions
      const r18LdDir = join(scratch, "r18-ld-1arg");
      mkdirSync(r18LdDir, { recursive: true });
      writeFileSync(
        join(r18LdDir, "tokens.json"),
        JSON.stringify({
          color: {
            base: { $type: "color", $value: "#112233" },
            bad: { $type: "color", $value: "light-dark(".repeat(8000) + "{color.base}" + ")".repeat(8000) },
          },
        })
      );
      const tR18Ld = performance.now();
      scanTarget(r18LdDir);
      assert.ok(performance.now() - tR18Ld < budgetMs(2500), "R18-SEC-M1: 8k 1-arg light-dark( must finish in <2500ms");

      const r18ApplyDir = join(scratch, "r18-tw-apply");
      mkdirSync(r18ApplyDir, { recursive: true });
      writeFileSync(join(r18ApplyDir, "theme.css"), "@theme {\n  --spacing-*: initial;\n  --spacing-sm: 8px;\n}\n");
      writeFileSync(join(r18ApplyDir, "many.tsx"), `//1\n//2\n//3\n//4\n<div className="${"p-wide ".repeat(32_000)}" />\n`);
      const tR18Tw = performance.now();
      scanTarget(r18ApplyDir);
      assert.ok(performance.now() - tR18Tw < budgetMs(2500), "R18-SEC-M2: 32k prefixless utilities in multiline file must finish in <2500ms");

      const r18MalOffCss = join(r18ApplyDir, "mal.css");
      writeFileSync(r18MalOffCss, "/* dsaf-ignore dsaf/no-such-rule -- typo */\n.ok { color: inherit; }\n");
      const r18MalScan = scanTarget(r18MalOffCss, { config: { rules: { "dsaf/waiver-malformed": "off" } }, applyGatePolicy: true });
      assert.equal(r18MalScan.ciFindings.active.some((f) => f.ruleId === "dsaf/waiver-malformed"), false, "R18-ENG-M3: dsaf/waiver-malformed: off must clear active");
      assert.equal(r18MalScan.ciFindings.unusedIgnores.length, 0, "R18-ENG-M3: dsaf/waiver-malformed: off must clear unusedIgnores");

      // R19-ENG-L2: --export rejects --fail-on and --sarif-max-results with exit 2
      const r19ExpTok = join(r18ApplyDir, "export-tokens.json");
      writeFileSync(r19ExpTok, JSON.stringify({ color: { brand: { $type: "color", $value: "#112233" } } }));
      for (const badExtra of [["--fail-on", "floor"], ["--sarif-max-results", "5"]]) {
        const expRej = spawnSync(
          process.execPath,
          [fileURLToPath(TOKENS_MODULE_URL), r19ExpTok, "--export", "dtcg", ...badExtra],
          { encoding: "utf8" }
        );
        assert.equal(expRej.status, 2, `R19-ENG-L2: --export ${badExtra.join(" ")} must exit 2`);
      }

      // R20-SEC-M2 / R20-ENG-M1: deep ternary spacing + nested paren px concatenation + applyGatePolicy waived re-tiering
      const r20TokDir = join(scratch, "r20-tok-perf");
      mkdirSync(r20TokDir, { recursive: true });
      const deepSpacingTern = Array.from({ length: 1800 }, (_, i) => `c${i} ? "${(i % 5) * 4}px"`).join(" : ") + ' : "8px"';
      const deepParenPx = `${"(".repeat(400)}"px"${")".repeat(400)}`;
      const tR20Tok = performance.now();
      const extracted = extractSpacingValueBranches(`${deepSpacingTern} + (n + ${deepParenPx})`);
      assert.ok(performance.now() - tR20Tok < budgetMs(5000), "R20-SEC-M2: 1800-arm ternary spacing + 400 nested parens must extract in <5000ms");
      assert.ok(extracted.includes("0px") && extracted.includes("8px"), "R20-SEC-M2: flattened ternary arms still extract spacing values");

      const rawCss = Array.from({ length: 120 }, () => "{ const fn = () => { return ").join("") + "'8px'" + " }; }".repeat(120);
      const r21CssDir = join(r20TokDir, "r21-deep-span");
      mkdirSync(r21CssDir, { recursive: true });
      writeFileSync(join(r21CssDir, "deep.tsx"), `const x = ${rawCss};\n`);
      const tR21Span = performance.now();
      scanTarget(r21CssDir);
      assert.ok(performance.now() - tR21Span < budgetMs(2500), "R21-SEC-M1: 120-deep JS return block chain must be bounded and finish in <2500ms");

      const r21DeepTernParens = Array.from({ length: 400 }, (_, i) => `${"(".repeat(4)}c${i} ? "${(i % 4) * 4}px" : "8px"${")".repeat(4)}`).join(" + ");
      const tR21Parens = performance.now();
      extractSpacingValueBranches(r21DeepTernParens);
      assert.ok(performance.now() - tR21Parens < budgetMs(2500), "R21-SEC-M3: hoisted localParens avoids repeated expr scans in trimExpr");

      const r21WaiverDir = join(r20TokDir, "r21-central-waiver");
      mkdirSync(join(r21WaiverDir, ".dsaf"), { recursive: true });
      writeFileSync(join(r21WaiverDir, "bad.css"), ".btn { color: #ff00aa !important; }\n");
      writeFileSync(
        join(r21WaiverDir, ".dsaf/waivers.json"),
        JSON.stringify({
          waivers: [
            { rule: "dsaf/hardcoded-color", files: ["bad.css"], owner: "eng", reason: "Attempt floor waiver" },
            { rule: "dsaf/important-override", files: ["bad.css"], owner: "eng", reason: "Expired reflex waiver", expires: "2020-01-01" },
          ],
        })
      );
      const r21LoadedWaivers = loadWaivers(r21WaiverDir);
      const r21TokCentralBase = scanTarget(r21WaiverDir, {
        applyGatePolicy: true,
        config: { rules: { "dsaf/hardcoded-color": "error" } },
        waivers: r21LoadedWaivers,
      });
      assert.equal(
        r21TokCentralBase.ciFindings.active.some((f) => f.ruleId === "dsaf/floor-waiver-rejected"),
        true,
        "R21-ENG-M1: baseline central floor waiver must emit dsaf/floor-waiver-rejected"
      );
      assert.equal(
        r21TokCentralBase.ciFindings.active.some((f) => f.ruleId === "dsaf/waiver-expired"),
        true,
        "R21-ENG-M1: baseline expired central waiver must emit dsaf/waiver-expired"
      );
      const r21TokCentralOff = scanTarget(r21WaiverDir, {
        applyGatePolicy: true,
        config: { rules: { "dsaf/hardcoded-color": "error", "dsaf/floor-waiver-rejected": "off", "dsaf/waiver-expired": "off" } },
        waivers: r21LoadedWaivers,
      });
      assert.equal(
        r21TokCentralOff.ciFindings.active.some((f) => f.ruleId === "dsaf/floor-waiver-rejected" || f.ruleId === "dsaf/waiver-expired"),
        false,
        "R21-ENG-M1: audit-tokens applyGatePolicy config rules 'off' must suppress central waiver meta-findings"
      );

      const r20WaivedCss = join(r20TokDir, "waived-important.css");
      writeFileSync(r20WaivedCss, "/* dsaf-ignore dsaf/important-override -- third-party reset */\n.btn { color: #ff00aa !important; }\n");
      const r20ScanRuleSet = scanTarget(r20WaivedCss, {
        applyGatePolicy: true,
        ruleSet: "2020.1",
      });
      const r20DemotedImp = r20ScanRuleSet.ciFindings.waived.find((w) => w.ruleId === "dsaf/important-override");
      assert.equal(r20DemotedImp?.tier, "finish", "R20-ENG-M1: applyGatePolicy ruleSet pin must stamp demoted tier on ciFindings.waived");
      const r20ScanOff = scanTarget(r20WaivedCss, {
        applyGatePolicy: true,
        config: { rules: { "dsaf/important-override": "off" } },
      });
      assert.equal(r20ScanOff.ciFindings.waived.length, 0, "R20-ENG-M1: config rule 'off' must drop waived finding");
      assert.equal(r20ScanOff.ciFindings.counts.waived, 0, "R20-ENG-M1: counts.waived must match ciFindings.waived");
      const r20ScanFloor = scanTarget(r20WaivedCss, {
        applyGatePolicy: true,
        config: { rules: { "dsaf/important-override": "error" } },
      });
      assert.equal(r20ScanFloor.ciFindings.waived.length, 0, "R20-ENG-M1: promoted floor rule must reject inline waiver");
      assert.equal(
        r20ScanFloor.ciFindings.active.some((f) => f.ruleId === "dsaf/floor-waiver-rejected"),
        true,
        "R20-ENG-M1: promoted floor rule emits dsaf/floor-waiver-rejected"
      );

      // R1-analyzers: S-08, S-40, S-41, S-42, S-43, S-44, S-45, S-46, S-85, S-86, S-87, S-88, S-92, C-04
      // S-08: "$type": "constructor" must not throw via Object.prototype lookup on DTCG_COMPOSITE_CHECKS
      const s08File = join(r20TokDir, "s08-constructor.tokens.json");
      writeFileSync(s08File, JSON.stringify({ a: { $type: "constructor", $value: "#fff" } }));
      const s08Res = scanTarget(s08File);
      assert.equal(s08Res.dtcg.tokenCount, 1, "S-08: $type 'constructor' must scan cleanly without TypeError");
      assert.equal(s08Res.ciFindings.active.some((f) => f.ruleId === "dsaf/dtcg-invalid-composite"), false);

      // S-41: JSON Pointer sub-path type resolution + $ref inside composite sub-fields
      const s41File = join(r20TokDir, "s41-ptr-subpath.tokens.json");
      writeFileSync(
        s41File,
        JSON.stringify({
          dur: { $type: "duration", $value: "200ms" },
          borderBase: { $type: "border", $value: { color: "#112233", width: "2px", style: "solid" } },
          shadowBase: { $type: "shadow", $value: [{ color: "#112233", offsetX: "0px", offsetY: "1px", blur: "2px", spread: "0px" }] },
          colObj: { $type: "color", $value: { colorSpace: "srgb", components: [0.1, 0.2, 0.3], alpha: 0.5 } },
          copyColor: { $type: "color", $ref: "#/borderBase/$value/color" },
          shadowColor: { $type: "color", $ref: "#/shadowBase/$value/0/color" },
          refAlphaField: { $type: "number", $ref: "#/colObj/$value/alpha" },
          badSubPtrType: { $type: "duration", $ref: "#/borderBase/$value/color" },
          goodCompositeSubRef: { $type: "border", $value: { color: { $ref: "#/borderBase/$value/color" }, width: "2px", style: "solid" } },
          badCompositeSubRef: { $type: "border", $value: { color: { $ref: "#/dur/$value" }, width: "2px", style: "solid" } },
        })
      );
      const s41Res = scanTarget(s41File);
      const s41MismatchPaths = s41Res.ciFindings.active.filter((f) => f.ruleId === "dsaf/dtcg-type-mismatch").map((f) => f.message);
      assert.equal(s41MismatchPaths.length, 1, `S-41: only badSubPtrType must emit dtcg-type-mismatch: ${JSON.stringify(s41MismatchPaths)}`);
      assert.ok(s41MismatchPaths[0].includes("badSubPtrType"), "S-41: duration -> border.$value.color must fail type_mismatch");
      const s41CompositeMsgs = s41Res.ciFindings.active.filter((f) => f.ruleId === "dsaf/dtcg-invalid-composite").map((f) => f.message);
      assert.equal(s41CompositeMsgs.length, 1, `S-41: only badCompositeSubRef must emit dtcg-invalid-composite: ${JSON.stringify(s41CompositeMsgs)}`);
      assert.ok(s41CompositeMsgs[0].includes("badCompositeSubRef"), "S-41: composite sub-field $ref type mismatch must fail");

      // S-42: validateDtcgTokens checks $extensions.mode override values & alias target types
      const s42Res = validateDtcgTokens({
        dimensionToken: { $type: "dimension", $value: "8px" },
        palette: { dark: { $type: "color", $value: "#0f172a" } },
        fg: { $type: "color", $value: "#ffffff", $extensions: { mode: { dark: "not-a-color", hc: "{dimensionToken}", ok: "{palette.dark}" } } },
      });
      assert.equal(
        s42Res.valueIssues.some((v) => v.path === "fg" && v.mode === "dark" && v.type === "invalid_color"),
        true,
        "S-42: invalid color inside $extensions.mode must emit invalid_color"
      );
      assert.equal(
        s42Res.valueIssues.some((v) => v.path === "fg" && v.mode === "hc" && v.type === "type_mismatch"),
        true,
        "S-42: mismatched alias inside $extensions.mode must emit type_mismatch"
      );
      assert.equal(
        s42Res.valueIssues.some((v) => v.path === "fg" && v.mode === "ok"),
        false,
        "S-42: valid color alias inside $extensions.mode must pass"
      );

      // S-43: color-object {alias}/$ref in components & alpha resolve in resolveColorRgba and exportDtcgTokens
      const s43File = join(r20TokDir, "s43-color-alias.tokens.json");
      writeFileSync(
        s43File,
        JSON.stringify({
          l: { $type: "number", $value: 0.98 },
          ch: { $type: "number", $value: 0.5 },
          surface: { $type: "color", $value: "#ffffff" },
          text: { primary: { $type: "color", $value: { colorSpace: "oklch", components: ["{l}", 0.01, 250], alpha: "{ch}" } } },
        })
      );
      const s43Res = scanTarget(s43File);
      assert.equal(s43Res.dtcgModes.contrast.pairsEvaluated, 1, "S-43: oklch color object with {alias} component must evaluate contrast");
      assert.equal(s43Res.dtcgModes.contrast.wcagFailures, 1, "S-43: low-contrast alias oklch color must fail WCAG contrast");
      assert.equal(s43Res.drift.repoScales.colors, 2, "S-43: resolved color object must join repoScales.colors");
      const s43Swift = exportDtcgTokens(s43File, "ios-swift");
      assert.ok(s43Swift.includes("alpha: 0.5"), `S-43: exportDtcgTokens ios-swift must preserve resolved alpha alias: ${s43Swift}`);

      // S-44 & S-85: dtcg export preserves $root + siblings, and subTypeMap guards prototype keys
      const s44Export = JSON.parse(
        exportDtcgTokens(
          {
            color: { $type: "color", $root: { $value: "#ff0000" }, hover: { $value: "#cc0000" } },
            brand: { $type: "color", hover: { $value: "#0000cc" }, $root: { $value: "#0000ff" } },
          },
          "dtcg"
        )
      );
      assert.equal(s44Export.color.$root.$value, "#ff0000", "S-44: $root before sibling must be preserved");
      assert.equal(s44Export.color.hover.$value, "#cc0000", "S-44: sibling after $root must be preserved");
      assert.equal(s44Export.brand.$root.$value, "#0000ff", "S-44: $root after sibling must be preserved");
      assert.equal(s44Export.brand.hover.$value, "#0000cc", "S-44: sibling before $root must not be overwritten");
      const s85Swift = exportDtcgTokens(
        {
          typo: { $type: "typography", $value: { fontFamily: "Inter", fontSize: "16px", fontWeight: 400, letterSpacing: "0px", lineHeight: 1.5, toString: 100 } },
        },
        "ios-swift"
      );
      assert.ok(s85Swift.includes('typoFontSize: CGFloat = 16.0') && !s85Swift.includes("[native code]"), "S-85: subTypeMap lookup must use hasOwn");

      // S-45: multiline @apply + @theme 0/clamp/named-color/var values in findTailwindThemeContractGaps
      const s45Dir = join(r20TokDir, "s45-tw-contract");
      mkdirSync(s45Dir, { recursive: true });
      writeFileSync(
        join(s45Dir, "app.css"),
        [
          ":root { --pal-blue: #1d4ed8; }",
          "@theme {",
          "  --gutter: 0;",
          "  --fluid: clamp(1rem, 2vw, 2rem);",
          "  --red-name: red;",
          "  --pal-ref: var(--pal-blue);",
          "  --color-valid: #16a34a;",
          "}",
          ".btn {",
          "  @apply",
          "    p-missing",
          "    rounded-missing",
          "    gap-gutter",
          "    p-fluid",
          "    bg-red-name",
          "    bg-pal-ref",
          "    bg-valid;",
          "}",
        ].join("\n") + "\n"
      );
      const s45Msgs = scanTarget(s45Dir).ciFindings.active.filter((f) => f.ruleId === "dsaf/tailwind-theme-contract").map((f) => f.message);
      assert.equal(s45Msgs.some((m) => m.includes("p-missing")), true, "S-45: multiline @apply p-missing must fire");
      assert.equal(s45Msgs.some((m) => m.includes("rounded-missing")), true, "S-45: multiline @apply rounded-missing must fire");
      assert.equal(s45Msgs.some((m) => m.includes("--gutter")), true, "S-45: @theme 0 must classify as length");
      assert.equal(s45Msgs.some((m) => m.includes("--fluid")), true, "S-45: @theme clamp() must classify as length");
      assert.equal(s45Msgs.some((m) => m.includes("--red-name")), true, "S-45: @theme named color must classify as color");
      assert.equal(s45Msgs.some((m) => m.includes("--pal-ref")), true, "S-45: @theme var(--pal-blue) must classify as color");
      assert.equal(s45Msgs.some((m) => m.includes("bg-valid")), false, "S-45: valid @theme --color-valid must stay clean");

      // S-46: .mdx scanning parity & off-grid-spacing var() fallback masking
      const s46Dir = join(r20TokDir, "s46-mdx-var");
      mkdirSync(s46Dir, { recursive: true });
      writeFileSync(
        join(s46Dir, "doc.mdx"),
        "# Heading\n\n```css\n.ignored { color: #abcdef !important; padding: 13px; }\n```\n\n<div style=\"color: #ff0000 !important; padding: var(--pad, 13px);\" className=\"text-[#123456] p-[13px]\" />\n"
      );
      writeFileSync(join(s46Dir, "style.css"), ".ok { padding: var(--pad, 13px); }\n.bad { padding: var(--pad, 13px) 7px; }\n");
      const s46Res = scanTarget(s46Dir);
      assert.equal(s46Res.ciFindings.active.filter((f) => f.file === "doc.mdx").length, 4, "S-46: doc.mdx must report #ff0000, !important, text-[#123456], p-[13px] while skipping fenced code & var() fallback");
      const s46Spacing = s46Res.ciFindings.active.filter((f) => f.file === "style.css" && f.ruleId === "dsaf/off-grid-spacing");
      assert.equal(s46Spacing.length, 1, "S-46: padding: var(--pad, 13px) must stay clean while 7px still fires");
      assert.ok(s46Spacing[0].message.includes("7px"), "S-46: non-var spacing 7px must still fire");

      // S-86: token-fix SCSS // comments in property header & var() fallback on same line
      const s86Verdicts = tokenFixPositionVerdicts(
        ".a {\n  border-color // note: todo\n    : #ff0000;\n  color: var(--x, #112233); background: #112233;\n}\n",
        "a.scss",
        [
          { line: 3, ruleId: "dsaf/hardcoded-color", tokenFix: { literal: "#ff0000" } },
          { line: 4, ruleId: "dsaf/hardcoded-color", tokenFix: { literal: "#112233" } },
        ]
      );
      assert.equal([...s86Verdicts.values()].every((v) => v.safe === true), true, "S-86: SCSS // comment and var() fallback on same line must both pinpoint cleanly");

      // S-87: findProjectConfigFiles refuses symlinked configs escaping git root
      const s87Out = join(r20TokDir, "s87-outside");
      const s87Repo = join(r20TokDir, "s87-repo");
      mkdirSync(s87Out, { recursive: true });
      mkdirSync(join(s87Repo, ".git"), { recursive: true });
      writeFileSync(join(s87Out, "tw.js"), "module.exports = {};\n");
      const s87SymOk = trySymlink(join(s87Out, "tw.js"), join(s87Repo, "tailwind.config.js"), "file");
      writeFileSync(join(s87Repo, "postcss.config.js"), "module.exports = {};\n");
      const s87Found = findProjectConfigFiles(s87Repo);
      if (s87SymOk) assert.equal(s87Found.tailwind.length, 0, "S-87: symlinked tailwind.config.js outside git root must be skipped");
      assert.equal(s87Found.postcss.length, 1, "S-87: regular in-repo postcss.config.js must be kept");

      // S-88: dtcg-invalid-name fires on $type + $Value typo and $value: null files
      const s88Typo = join(r20TokDir, "s88-typo.tokens.json");
      writeFileSync(s88Typo, JSON.stringify({ space: { $type: "dimension", "bad.key": { $Value: "16px" } } }));
      assert.equal(scanTarget(s88Typo).ciFindings.active.filter((f) => f.ruleId === "dsaf/dtcg-invalid-name").length, 2, "S-88: $type + $Value file must report invalid names");
      const s88Null = join(r20TokDir, "s88-null.tokens.json");
      writeFileSync(s88Null, JSON.stringify({ space: { $type: "dimension", "bad.key": { $value: null } } }));
      assert.equal(scanTarget(s88Null).ciFindings.active.filter((f) => f.ruleId === "dsaf/dtcg-invalid-name").length, 1, "S-88: $value: null file must report invalid names");

      // S-92: component font-size var excluded from repoScales.fontSizes & css-template boxMinPx recorded
      const s92Dir = join(r20TokDir, "s92-scales");
      mkdirSync(s92Dir, { recursive: true });
      writeFileSync(
        join(s92Dir, "tokens.css"),
        ":root {\n  --font-size-sm: 12px;\n  --font-size-md: 16px;\n  --font-size-lg: 20px;\n  --card-font-size: 13px;\n  --radius-sm: 4px;\n  --radius-md: 8px;\n}\n"
      );
      writeFileSync(
        join(s92Dir, "Card.tsx"),
        "import styled from 'styled-components';\nexport const Card = styled.div`font-size: 13px; width: 24px; height: 24px; border-radius: 12px;`;\n"
      );
      const s92Res = scanTarget(s92Dir);
      const s92Font = s92Res.ciFindings.active.find((f) => f.ruleId === "dsaf/off-scale-font-size");
      assert.equal(s92Font?.scaleClass, "near", "S-92: --card-font-size must not match repoScales.fontSizes as exact");
      assert.equal(s92Res.ciFindings.active.some((f) => f.ruleId === "dsaf/off-scale-radius"), false, "S-92: styled.div 24x24 pill border-radius: 12px must not fire off-scale-radius");

      // S-40 & C-04: standalone applyGatePolicy + CLI vendored demotion, --gate-vendored, locked gateVendored, custom/* central waiver
      const s40Dir = join(r20TokDir, "s40-vendored-c04");
      mkdirSync(join(s40Dir, "src/thirdparty"), { recursive: true });
      mkdirSync(join(s40Dir, ".dsaf"), { recursive: true });
      writeFileSync(join(s40Dir, "src/thirdparty/vendor.css"), ".v { color: #ff0000 !important; }\n");
      writeFileSync(join(s40Dir, "src/gen.css"), "/* @generated */\n.g { color: #00ff00 !important; }\n");
      writeFileSync(join(s40Dir, "src/app.css"), ".a { margin-left: 4px; color: #112233; }\n");
      writeFileSync(
        join(s40Dir, "dsaf.config.json"),
        JSON.stringify({
          vendored: ["src/thirdparty/**"],
          gateVendored: false,
          trustVendoredMarkers: true,
          profile: "strict",
          customRules: [{ id: "custom/no-ml", level: "warn", declaration: { property: "margin-left" }, message: "No margin-left" }],
        })
      );
      writeFileSync(
        join(s40Dir, ".dsaf/waivers.json"),
        JSON.stringify({ waivers: [{ rule: "custom/no-ml", files: ["src/app.css"], owner: "eng", reason: "Approved custom rule waiver" }] })
      );
      const tokCliPath = fileURLToPath(TOKENS_MODULE_URL);
      const s40Cli = spawnSync(process.execPath, [tokCliPath, s40Dir, "--json"], { encoding: "utf8" });
      assert.equal(s40Cli.status, 0, `S-40/C-04 CLI must succeed: ${s40Cli.stderr}`);
      const s40Json = JSON.parse(s40Cli.stdout);
      assert.equal(s40Json.files?.vendoredCount, 2, "S-40: standalone tokens CLI must report vendoredCount");
      assert.equal(
        s40Json.ciFindings.active.filter((f) => f.file === "src/thirdparty/vendor.css" || f.file === "src/gen.css").every((f) => f.tier === "finish" && String(f.demotedBy || "").startsWith("vendored:")),
        true,
        "S-40: vendored and @generated findings must demote to finish"
      );
      assert.equal(s40Json.ciFindings.waived.some((f) => f.ruleId === "custom/no-ml"), true, "C-04: custom/* waiver must apply without unknown rule error");
      const s40GatedCli = spawnSync(process.execPath, [tokCliPath, s40Dir, "--gate-vendored", "--json"], { encoding: "utf8" });
      assert.equal(s40GatedCli.status, 0);
      assert.equal(
        JSON.parse(s40GatedCli.stdout).ciFindings.active.filter((f) => f.file === "src/gen.css").every((f) => f.tier === "reflex"),
        true,
        "S-40: --gate-vendored must keep vendored findings at active tier"
      );
      assert.throws(
        () => scanTarget(s40Dir, { applyGatePolicy: true, gateVendored: true, config: { gateVendored: false, locked: ["gateVendored"] } }),
        /gateVendored/,
        "S-40: locked gateVendored must reject conflicting override"
      );
    }
  });

  section("audit-2", () => {
    // Round 2 Audit Fixes: S2-14, S2-15, S2-16, S2-17, S2-18 (tokens side), S2-19, S2-26
    {
      const r2TokDir = join(scratch, "r2-tokens-fixes");
      mkdirSync(r2TokDir, { recursive: true });
      const tokCliPath = fileURLToPath(TOKENS_MODULE_URL);

      // S2-14: resolveInlineRefScalarOrCssExpr resolves $ref scalar aliases in color components/alpha and inline color expressions
      const s214Dir = join(r2TokDir, "s214-ref-scalar");
      mkdirSync(s214Dir, { recursive: true });
      writeFileSync(
        join(s214Dir, "tokens.json"),
        JSON.stringify({
          color: {
            baseNum: { $type: "number", $value: 0.9 },
            goodNum: { $type: "number", $value: 0.25 },
            lPtr: { $type: "number", $ref: "#/color/baseNum/$value" },
            lPtrGood: { $type: "number", $ref: "#/color/goodNum/$value" },
            bg: { $type: "color", $value: "#ffffff" },
            textAliasToPtr: { $type: "color", $value: { colorSpace: "oklch", components: ["{color.lPtr}", 0.01, 250], alpha: "{color.lPtr}" } },
            fgStr: { $type: "color", $value: "oklch({color.lPtr} 0.01 250)" },
            textGood: { $type: "color", $value: { colorSpace: "oklch", components: ["{color.lPtrGood}", 0.01, 250], alpha: 1 } },
          },
        })
      );
      const s214Res = scanTarget(s214Dir);
      assert.equal(s214Res.dtcgModes.contrast.pairsEvaluated, 3, "S2-14: all 3 pairs (including $ref scalar aliases) must be evaluated");
      assert.equal(s214Res.dtcgModes.contrast.wcagFailures, 2, "S2-14: textAliasToPtr and fgStr must both fail WCAG contrast");
      const s214FailFgs = new Set(s214Res.dtcgModes.contrast.failingPairs.map((p) => p.fg));
      assert.equal(s214FailFgs.has("color.textAliasToPtr"), true, "S2-14: object components/alpha aliasing $ref scalar must be evaluated");
      assert.equal(s214FailFgs.has("color.fgStr"), true, "S2-14: inline color expression aliasing $ref scalar must be evaluated");
      assert.equal(s214FailFgs.has("color.textGood"), false, "S2-14 control: dark $ref scalar textGood must pass contrast");

      // S2-15: exportDtcgTokens resolveTokenType infers sub-path $ref target types instead of parent composite type
      const s215Tree = {
        comp: {
          $type: "border",
          $value: { color: "#123456", width: { value: 1, unit: "px" }, style: "solid" },
        },
        copyBorderColor: { $ref: "#/comp/$value/color" },
        copyWidth: { $ref: "#/comp/$value/width" },
        copyBorder: { $ref: "#/comp/$value" },
      };
      const s215Dtcg = JSON.parse(exportDtcgTokens(s215Tree, "dtcg"));
      assert.equal(s215Dtcg.copyBorderColor.$type, "color", "S2-15: sub-path $ref to border color must export $type 'color'");
      assert.equal(s215Dtcg.copyWidth.$type, "dimension", "S2-15: sub-path $ref to border width must export $type 'dimension'");
      assert.equal(s215Dtcg.copyBorder.$type, "border", "S2-15 control: whole-token $ref retains parent 'border' $type");
      const s215Tw = exportDtcgTokens(s215Tree, "tailwind-v4");
      assert.match(s215Tw, /--color-copy-border-color:\s*#123456;/, "S2-15: tailwind-v4 must emit --color- namespace for color sub-path $ref");
      assert.match(s215Tw, /--copy-width:\s*1px;/, "S2-15: tailwind-v4 must emit 1px for width sub-path $ref");

      // S2-16: scanCssTemplateSpacingSlice must splice ${expr} inside var() fallback instead of appending outside var()
      const s216Dir = join(r2TokDir, "s216-tpl-var");
      mkdirSync(s216Dir, { recursive: true });
      writeFileSync(
        join(s216Dir, "Comp.tsx"),
        "import styled from 'styled-components';\nexport const Box = styled.div`padding: var(--pad, ${13}px); margin: var(--pad, 13px);`;\n"
      );
      const s216Clean = scanTarget(s216Dir);
      assert.equal(
        s216Clean.ciFindings.active.filter((f) => f.ruleId === "dsaf/off-grid-spacing").length,
        0,
        "S2-16 control: ${expr}px inside var() fallback must stay exempted like literal var() fallback"
      );
      writeFileSync(
        join(s216Dir, "Bad.tsx"),
        "import styled from 'styled-components';\nexport const Bad = styled.div`padding: var(--pad, ${13}px) ${15}px;`;\n"
      );
      const s216Fail = scanTarget(s216Dir);
      const s216BadMsgs = s216Fail.ciFindings.active.filter((f) => f.file === "Bad.tsx" && f.ruleId === "dsaf/off-grid-spacing").map((f) => f.message);
      assert.equal(s216BadMsgs.length, 1, `S2-16: only live 15px outside var() must fire: ${JSON.stringify(s216BadMsgs)}`);
      assert.match(s216BadMsgs[0], /15px/);

      // S2-17: non-string DTCG objects like { toString: "boom" } must not crash with TypeError
      const s217Dir = join(r2TokDir, "s217-boom-obj");
      mkdirSync(s217Dir, { recursive: true });
      const s217TypeOnlyFile = join(s217Dir, "type-boom.tokens.json");
      writeFileSync(
        s217TypeOnlyFile,
        JSON.stringify({
          color: {
            bg: { light: { $type: { toString: "boom" }, $value: "#ffffff" } },
            good: { $type: "color", $value: "#1d4ed8" },
          },
        })
      );
      const s217BoomAllFile = join(s217Dir, "boom.tokens.json");
      writeFileSync(
        s217BoomAllFile,
        JSON.stringify({
          color: {
            bg: { light: { $type: { toString: "boom" }, $value: "#ffffff" } },
            badCs: { $type: "color", $value: { colorSpace: { toString: "boom" }, components: [1, 1, 1] } },
            arrBoom: { $type: "fontFamily", $value: [{ toString: "boom" }] },
            borderBoom: { $type: "border", $value: { width: "1px", style: { toString: "boom" }, color: "#111111" } },
            good: { $type: "color", $value: "#1d4ed8" },
          },
        })
      );
      const s217Scan = scanTarget(s217Dir);
      assert.equal(s217Scan.invalidTokenFiles.length, 0, "S2-17: non-string DTCG fields must not fail token analysis");
      assert.ok(s217Scan.ciFindings.active.some((f) => f.ruleId === "dsaf/dtcg-missing-type"), "S2-17: non-string $type emits dtcg-missing-type");
      assert.ok(s217Scan.ciFindings.active.some((f) => f.ruleId === "dsaf/dtcg-invalid-color"), "S2-17: non-string colorSpace emits dtcg-invalid-color");
      for (const fmt of ["dtcg", "css", "tailwind-v4", "ios-swift", "android-xml"]) {
        const cliTypeOnly = spawnSync(process.execPath, [tokCliPath, s217TypeOnlyFile, "--export", fmt], { encoding: "utf8" });
        assert.equal(cliTypeOnly.status, 0, `S2-17: --export ${fmt} must succeed on non-string $type: ${cliTypeOnly.stderr}`);
        const cliBoomAll = spawnSync(process.execPath, [tokCliPath, s217BoomAllFile, "--export", fmt], { encoding: "utf8" });
        assert.notEqual(cliBoomAll.status, 3, `S2-17: --export ${fmt} must never crash with exit 3 TypeError: ${cliBoomAll.stderr}`);
        assert.equal(/Cannot convert object to primitive value/.test(cliBoomAll.stderr), false);
      }

      // S2-18 (tokens CLI side): --scope with scoped sub-config still validates root .dsaf/waivers.json against root customRules
      const s218Dir = join(r2TokDir, "s218-scoped-waiver");
      mkdirSync(join(s218Dir, "src"), { recursive: true });
      mkdirSync(join(s218Dir, ".dsaf"), { recursive: true });
      writeFileSync(
        join(s218Dir, "dsaf.config.json"),
        JSON.stringify({
          customRules: [{ id: "custom/no-ml", level: "warn", declaration: { property: "margin-left" }, message: "No margin-left" }],
        })
      );
      writeFileSync(join(s218Dir, "src/dsaf.config.json"), JSON.stringify({ ignores: ["ignored.css"] }));
      writeFileSync(join(s218Dir, "src/app.css"), ".a { color: #112233; }\n");
      writeFileSync(join(s218Dir, "src/ignored.css"), ".b { color: #445566; }\n");
      writeFileSync(
        join(s218Dir, ".dsaf/waivers.json"),
        JSON.stringify({ waivers: [{ rule: "custom/no-ml", files: ["src/**"], owner: "eng", reason: "Scoped custom rule waiver" }] })
      );
      const s218Cli = spawnSync(process.execPath, [tokCliPath, s218Dir, "--scope", "src", "--json"], { encoding: "utf8" });
      assert.equal(s218Cli.status, 0, `S2-18: scoped sub-config with root customRules + waivers must succeed: ${s218Cli.stderr}`);
      const s218Json = JSON.parse(s218Cli.stdout);
      assert.equal(s218Json.filesScanned.uiAndStyle, 1, "S2-18 control: scoped sub-config ignores must still apply");

      // S2-19: token-fix.mjs SCSS color:// comments and comments inside Sass expression values
      const s219CommentScss = ".a {\n  color:// #123456; comment\n  #ff0000;\n}\n";
      const s219Sites = collectColorLiteralSites(s219CommentScss, 0, s219CommentScss.length, "scss").sites;
      assert.equal(s219Sites.length, 1, `S2-19: must skip commented #123456 and find live #ff0000: ${JSON.stringify(s219Sites)}`);
      assert.equal(s219Sites[0].reason, null);
      assert.equal(s219CommentScss.slice(s219Sites[0].start, s219Sites[0].end), "#ff0000");

      const s219ExprScss = [
        ".a {",
        "  border-color: /* $sassExpr */ #ff0000;",
        "  outline-color: /* a + b */ #ff0000;",
        "  background: url(https://example.com) #ff0000;",
        "  color: $realVar #ff0000;",
        "}",
        "",
      ].join("\n");
      const s219Findings = [
        { line: 2, ruleId: "dsaf/hardcoded-color", tokenFix: { safe: true, match: "exact", literal: "#ff0000", replacement: "var(--c-red)" } },
        { line: 3, ruleId: "dsaf/hardcoded-color", tokenFix: { safe: true, match: "exact", literal: "#ff0000", replacement: "var(--c-red)" } },
        { line: 4, ruleId: "dsaf/hardcoded-color", tokenFix: { safe: true, match: "exact", literal: "#ff0000", replacement: "var(--c-red)" } },
        { line: 5, ruleId: "dsaf/hardcoded-color", tokenFix: { safe: true, match: "exact", literal: "#ff0000", replacement: "var(--c-red)" } },
      ];
      const s219Plan = buildTokenFixEdits(s219ExprScss, "a.scss", s219Findings);
      assert.deepEqual(
        s219Plan.edits.map((e) => e.line),
        [2, 3, 4],
        `S2-19: commented Sass syntax and url(https://...) must remain fixable: ${JSON.stringify(s219Plan)}`
      );
      assert.equal(s219Plan.skipped.length, 1, "S2-19 control: real Sass variable in value must still skip");
      assert.equal(s219Plan.skipped[0].line, 5);

      // S2-26: CLI stderr must escape ANSI/control characters on validation errors
      const inj = "bad\x1b[31mRED\x1b[0m\n::error::pwn";
      const s226Cases = [
        ["export", "--format", inj],
        ["export", join(r2TokDir, inj)],
        ["export", s218Dir, "extra-" + inj],
        [s218Dir, "--export", inj],
        [s218Dir, "--format", inj],
        [s218Dir, "extra-" + inj],
        [join(r2TokDir, inj)],
        [s218Dir, "--scope", inj],
        [s218Dir, `--format=--${inj}`],
      ];
      for (const args of s226Cases) {
        const r = spawnSync(process.execPath, [tokCliPath, ...args], { encoding: "utf8" });
        assert.equal(r.status, 2, `S2-26: expected exit 2 for ${JSON.stringify(args)}, got ${r.status}`);
        assert.equal(r.stderr.includes("\x1b"), false, `S2-26: raw ESC in stderr for ${JSON.stringify(args)}: ${r.stderr}`);
        assert.equal(r.stderr.includes("\n::error::"), false, `S2-26: raw newline injection in stderr for ${JSON.stringify(args)}`);
        assert.match(r.stderr, /\\x1b\[31m/);
      }
    }
  });

  section("audit-3", () => {
    // Round 3 Audit Fixes: S3-01, S3-02, S3-03, S3-08, S3-09, S3-10, S3-13
    {
      const r3TokDir = join(scratch, "r3-tokens-fixes");
      mkdirSync(r3TokDir, { recursive: true });
      const tokCliPath = fileURLToPath(TOKENS_MODULE_URL);
      const toUtf16BeBom = (str) => {
        const le = Buffer.from(str, "utf16le");
        le.swap16();
        return Buffer.concat([Buffer.from([0xfe, 0xff]), le]);
      };

      // S3-01: replaceCssVarCallsWithTokenMarker linear O(N) on unclosed var( + nested balanced inner var()
      const tVar0 = performance.now();
      const unclosedVarIn = "var(".repeat(10_000);
      const unclosedVarRes = replaceCssVarCallsWithTokenMarker(unclosedVarIn);
      assert.ok(performance.now() - tVar0 < budgetMs(5000), "S3-01: replaceCssVarCallsWithTokenMarker must stay linear on 10k unclosed var(");
      assert.equal(unclosedVarRes.hasVar, false);
      assert.equal(unclosedVarRes.masked, unclosedVarIn);
      assert.deepEqual(replaceCssVarCallsWithTokenMarker("var(--a, var(--b)"), { masked: "var(--a,  __TOKEN__ ", hasVar: true });
      assert.deepEqual(replaceCssVarCallsWithTokenMarker("var(--a, var(--b))"), { masked: " __TOKEN__ ", hasVar: true }, "S3-01 control: balanced nested var() masks outer call");

      // S3-02: single-pass O(N) brace scanning across maskCssSelectorHeadersInRange, blankJsCustomPropEntriesPreservingLines, maskInlineCssAttrsAndCallsForVarScan
      const s302Dir = join(r3TokDir, "s302-perf");
      mkdirSync(s302Dir, { recursive: true });
      writeFileSync(join(s302Dir, "a.scss"), `${"#{".repeat(5000)} { color: #ff0000; }\n`);
      writeFileSync(join(s302Dir, "b.tsx"), `export const s = { "--x": \`${"${".repeat(5000)}\` };\n`);
      writeFileSync(join(s302Dir, "c.svelte"), `<div style="--x: 1; ${"{".repeat(5000)}"></div>\n`);
      writeFileSync(join(s302Dir, "ok.css"), ".ok { color: #ff0000; }\n");
      const tBrace0 = performance.now();
      const s302Scan = scanTarget(s302Dir);
      assert.ok(performance.now() - tBrace0 < budgetMs(5000), "S3-02: scanTarget must stay linear on 5k unclosed #{, ${, and Svelte {");
      assert.equal(s302Scan.ciFindings.active.some((f) => f.file === "ok.css" && f.ruleId === "dsaf/hardcoded-color"), true, "S3-02 control: real hardcoded color in ok.css still detected");

      // S3-03: --scope under symlinked root preserves config.vendored and ignores
      const s303Real = join(r3TokDir, "s303-real-git");
      const s303Link = join(r3TokDir, "s303-link-git");
      mkdirSync(join(s303Real, ".git"), { recursive: true });
      mkdirSync(join(s303Real, "src"), { recursive: true });
      writeFileSync(join(s303Real, "dsaf.config.json"), JSON.stringify({ vendored: ["src/vend.css"], ignores: ["src/ignored.css"] }));
      writeFileSync(join(s303Real, "src/vend.css"), ".v { color: #ff0000; }\n");
      writeFileSync(join(s303Real, "src/app.css"), ".a { color: #ff0000; }\n");
      writeFileSync(join(s303Real, "src/ignored.css"), ".ign { color: #ff0000; }\n");
      const s303SymOk = trySymlink(resolve(s303Real), s303Link, "dir");
      if (s303SymOk) {
        const s303Cli = spawnSync(process.execPath, [tokCliPath, s303Link, "--scope", "src", "--json"], { encoding: "utf8" });
        assert.equal(s303Cli.status, 0, `S3-03: CLI --scope under symlinked git root must succeed: ${s303Cli.stderr}`);
        const s303Json = JSON.parse(s303Cli.stdout);
        assert.equal(s303Json.files.vendoredCount, 1, "S3-03: config.vendored must match under symlinked root + --scope");
        assert.equal(s303Json.filesScanned.uiAndStyle, 2, "S3-03: config.ignores must skip ignored.css under symlinked root + --scope");
        const vendFinding = s303Json.ciFindings.active.find((f) => f.file === "vend.css");
        const appFinding = s303Json.ciFindings.active.find((f) => f.file === "app.css");
        assert.equal(vendFinding?.tier, "finish");
        assert.equal(vendFinding?.demotedBy, "vendored:config");
        assert.equal(appFinding?.tier, "reflex", "S3-03 control: non-vendored app.css remains reflex");
      }

      // S3-08: collectColorLiteralSites / buildTokenFixEdits linear O(N) on unclosed ( and rgb(
      const tFix0 = performance.now();
      const s308Parens = `.a { color: ${"(".repeat(10_000)} red; }\n`;
      const s308ParenRes = collectColorLiteralSites(s308Parens);
      assert.ok(performance.now() - tFix0 < budgetMs(5000), "S3-08: collectColorLiteralSites must stay linear on 10k unclosed (");
      assert.equal(s308ParenRes.sites.length, 1);
      assert.match(String(s308ParenRes.sites[0].reason || ""), /inside parentheses/);

      const tFixRgb0 = performance.now();
      const s308Rgb = `.a { color: ${"rgb(".repeat(5000)} #ff0000; }\n`;
      const s308RgbPlan = buildTokenFixEdits(s308Rgb, "a.css", [
        { line: 1, ruleId: "dsaf/hardcoded-color", tokenFix: { safe: true, match: "exact", literal: "#ff0000", replacement: "var(--c)" } },
      ]);
      assert.ok(performance.now() - tFixRgb0 < budgetMs(5000), "S3-08: buildTokenFixEdits must stay linear on 5k unclosed rgb(");
      assert.equal(s308RgbPlan.edits.length, 0);
      assert.equal(s308RgbPlan.skipped.length, 1);
      assert.match(s308RgbPlan.skipped[0].reason, /argument of rgb\(\)/);

      const s308CtrlCss = ".a { color: rgb(255, 0, 0); background: #ff0000; }\n";
      const s308CtrlPlan = buildTokenFixEdits(s308CtrlCss, "a.css", [
        { line: 1, ruleId: "dsaf/hardcoded-color", tokenFix: { safe: true, match: "exact", literal: "#ff0000", replacement: "var(--c)" } },
      ]);
      assert.equal(s308CtrlPlan.edits.length, 1, "S3-08 control: valid #ff0000 outside rgb() remains fixable");

      // S3-09: UTF-16 LE/BE BOM decoding in scanTarget and scanTargetFilesWorker (jobs: 2)
      const s309Dir = join(r3TokDir, "s309-utf16");
      mkdirSync(s309Dir, { recursive: true });
      writeFileSync(
        join(s309Dir, "gen-le.css"),
        Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("/* @generated */\n.a { color: #ff0000; }\n", "utf16le")])
      );
      writeFileSync(join(s309Dir, "live-be.css"), toUtf16BeBom(".b { color: #00ff00; }\n"));
      for (const scanOpts of [{ applyGatePolicy: true }, { applyGatePolicy: true, jobs: 2 }]) {
        const s309Res = scanTarget(s309Dir, scanOpts);
        assert.equal(s309Res.files.vendoredCount, 1, "S3-09: UTF-16 LE BOM @generated must be marked vendored");
        assert.equal(s309Res.ciFindings.active.some((f) => f.ruleId === "dsaf/css-proliferation"), false, "S3-09: no NUL-mojibake css-proliferation false positive");
        const leColor = s309Res.ciFindings.active.find((f) => f.file === "gen-le.css" && f.ruleId === "dsaf/hardcoded-color");
        const beColor = s309Res.ciFindings.active.find((f) => f.file === "live-be.css" && f.ruleId === "dsaf/hardcoded-color");
        assert.equal(leColor?.tier, "finish", "S3-09: UTF-16 LE BOM color finding detected and demoted via @generated");
        assert.equal(beColor?.tier, "reflex", "S3-09 control: UTF-16 BE BOM color finding detected at reflex");
      }

      // S3-10: UTF-8 BOM (\uFEFF) and UTF-16 BOM in DTCG JSON discovery, scanTarget, and --export
      const s310Dir = join(r3TokDir, "s310-dtcg-bom");
      mkdirSync(s310Dir, { recursive: true });
      const s310TokJson = JSON.stringify({
        color: {
          bg: { $type: "color", $value: "#ffffff" },
          ink: { $type: "color", $value: "#0f172a" },
        },
      });
      writeFileSync(join(s310Dir, "design.tokens.json"), `\uFEFF${s310TokJson}`);
      const s310Scan = scanTarget(s310Dir);
      assert.equal(s310Scan.invalidTokenFiles.length, 0, "S3-10: UTF-8 BOM DTCG JSON must not fail discovery");
      assert.equal(s310Scan.filesScanned.tokenJson, 1);
      assert.equal(s310Scan.dtcg.tokenCount, 2);
      const s310ExpCli = spawnSync(process.execPath, [tokCliPath, s310Dir, "--export", "css"], { encoding: "utf8" });
      assert.equal(s310ExpCli.status, 0, `S3-10: --export css with UTF-8 BOM must exit 0: ${s310ExpCli.stderr}`);
      assert.match(s310ExpCli.stdout, /--color-bg:\s*#ffffff;/);

      writeFileSync(join(s310Dir, "broken.tokens.json"), "\uFEFF{ bad json");
      const s310BadScan = scanTarget(s310Dir);
      assert.equal(s310BadScan.invalidTokenFiles.length, 1, "S3-10 control: genuinely invalid BOM JSON still reports invalidTokenFiles");

      // S3-13: ios-swift rejects control chars like css/tailwind-v4/android-xml and emits \u{...} escapes
      const s313Dir = join(r3TokDir, "s313-swift-ctl");
      mkdirSync(s313Dir, { recursive: true });
      writeFileSync(join(s313Dir, "tokens.json"), JSON.stringify({ sp: { $type: "dimension", $value: "16px\x1b[31m" } }));
      const s313Cli = spawnSync(process.execPath, [tokCliPath, s313Dir, "--export", "ios-swift"], { encoding: "utf8" });
      assert.equal(s313Cli.status, 2, "S3-13: CLI --export ios-swift must exit 2 on control characters");
      assert.match(s313Cli.stderr, /contains a control character/);
      assert.equal(s313Cli.stderr.includes("\x1b"), false);
      const s313Surr = exportDtcgTokens({ note: { $type: "string", $value: "hi\uD800" } }, "ios-swift");
      assert.match(s313Surr, /\\u\{D800\}/);
      const s313Clean = exportDtcgTokens({ sp: { $type: "dimension", $value: "16px" }, note: { $type: "string", $value: "ok" } }, "ios-swift");
      assert.match(s313Clean, /public static let sp: CGFloat = 16\.0/);
      assert.match(s313Clean, /public static let note: String = "ok"/);
    }
  });

  section("audit-4", () => {
    // Round 4 Audit Fixes: S4-01, S4-02, S4-08, S4-09, S4-15, S4-16, S4-18
    {
      const r4Dir = join(scratch, "r4-audit-fixes");
      mkdirSync(r4Dir, { recursive: true });
      const tokCliPath = fileURLToPath(TOKENS_MODULE_URL);

      // S4-01: O(N) guard in extractAtThemeVars, extractStyleQueryVarsAndMaskPreludes, blankJsCustomPropEntriesPreservingLines, tailwindConfigScales
      const s401Dir = join(r4Dir, "s401-perf");
      mkdirSync(s401Dir, { recursive: true });
      writeFileSync(join(s401Dir, "theme.css"), "@theme {\n".repeat(6000));
      writeFileSync(join(s401Dir, "supports.css"), "@supports (".repeat(6000));
      writeFileSync(join(s401Dir, "import.css"), "@import (".repeat(6000));
      writeFileSync(join(s401Dir, "container.css"), "@container style(".repeat(6000));
      writeFileSync(join(s401Dir, "jsx.tsx"), `<div style={{\n${'"--a": `${\n'.repeat(6000)}`);
      writeFileSync(join(s401Dir, "obj.tsx"), `const o = {\n${'"--a": `${\n'.repeat(6000)}`);
      writeFileSync(join(s401Dir, "tailwind.config.js"), `module.exports = { ${"spacing:{".repeat(6000)} };\n`);
      const tS401 = performance.now();
      const s401Scan = scanTarget(s401Dir, { color: "off" });
      assert.ok(performance.now() - tS401 < budgetMs(5000), "S4-01: scanTarget must stay linear on 6k unclosed @theme/@supports/@import/@container/JS/TW constructs");
      assert.equal(s401Scan.filesScanned.uiAndStyle, 6);

      const tAt0 = performance.now();
      const s401Theme = extractAtThemeVars("@theme {\n".repeat(8000));
      assert.ok(performance.now() - tAt0 < budgetMs(5000), "S4-01: extractAtThemeVars must stay linear");
      assert.equal(s401Theme.size, 0);
      assert.deepEqual([...extractAtThemeVars("@theme { --a: 1px; }\n@theme inline { --b: 2px; }")].sort(), ["--a", "--b"], "S4-01 control: valid @theme blocks still extract vars");

      const tTw0 = performance.now();
      const s401Tw = tailwindConfigScales(`module.exports = { ${"spacing:{".repeat(8000)} };\n`);
      assert.ok(performance.now() - tTw0 < budgetMs(5000), "S4-01: tailwindConfigScales must stay linear on unclosed spacing:{");
      assert.equal(s401Tw.spacing.length, 0);
      const s401TwClean = tailwindConfigScales('// spacing: {\nmodule.exports = { theme: { spacing: { sm: "4px" } } };\n');
      assert.equal(s401TwClean.spacing.length, 1, "S4-01 control: commented spacing:{ must not block real theme.spacing");
      assert.equal(s401TwClean.spacing[0].px, 4);

      const s401CtrlDir = join(r4Dir, "s401-ctrl");
      mkdirSync(s401CtrlDir, { recursive: true });
      writeFileSync(join(s401CtrlDir, "style.css"), ":root { --card-pad: 8px; }\n@container style(--card-pad: 8px) { .c { color: var(--skip-c); } }\n");
      writeFileSync(join(s401CtrlDir, "App.tsx"), 'export const A = () => <div style={{ "--skip-c": "#ff0000", color: "#112233" }} />;\n');
      const s401CtrlScan = scanTarget(s401CtrlDir);
      assert.equal(s401CtrlScan.drift.hardcodedColorHits, 1, "S4-01 control: valid custom prop blanking preserves real hardcoded color");
      assert.equal(s401CtrlScan.drift.orphanCssVariableCount, 0, "S4-01 control: @container style(--card-pad) marks --card-pad used");

      // S4-02: cached paren/brace matching across allowJsx=false (.svelte/.vue/.html) and allowJsx=true (.tsx)
      const s402Dir = join(r4Dir, "s402-cache");
      mkdirSync(s402Dir, { recursive: true });
      writeFileSync(join(s402Dir, "Styled.svelte"), `<script>\n${"styled(".repeat(4000)}\n</script>\n`);
      writeFileSync(join(s402Dir, "Css.svelte"), `<script>\n${"css(".repeat(4000)}\n</script>\n`);
      writeFileSync(join(s402Dir, "Styled.vue"), `<script>\n${"styled(".repeat(4000)}\n</script>\n`);
      writeFileSync(join(s402Dir, "Tpl.tsx"), `export const x = ${"styled(`${".repeat(4000)}\n`);
      writeFileSync(join(s402Dir, "Swatch.tsx"), `const SWATCH = [\`${"${".repeat(4000)}\`];\n`);
      writeFileSync(join(s402Dir, "Spacing.vue"), `<template><div :style="\`${"${".repeat(4000)}\`" /></template>\n`);
      writeFileSync(join(s402Dir, "Split.html"), `<div style="\`${"${".repeat(4000)}\`" />\n`);
      writeFileSync(join(s402Dir, "Collect.vue"), `<template><div :style="{a:${"{".repeat(4000)}}" /></template>\n`);
      writeFileSync(join(s402Dir, "Svg.tsx"), `export const I = () => (<path ${"{".repeat(4000)}${" ".repeat(20000)}/>);\n`);
      const tS402 = performance.now();
      const s402Scan = scanTarget(s402Dir, { color: "off" });
      assert.ok(performance.now() - tS402 < budgetMs(5000), "S4-02: scanTarget must stay linear across all uncached findBalIdx paths");
      assert.equal(s402Scan.filesScanned.uiAndStyle, 9);

      const s402CtrlDir = join(r4Dir, "s402-ctrl");
      mkdirSync(s402CtrlDir, { recursive: true });
      writeFileSync(join(s402CtrlDir, "Ok.svelte"), "<script>\nimport styled from 'styled-components';\nconst B = styled.div`color: #ff0000;`;\n</script>\n");
      writeFileSync(join(s402CtrlDir, "Ok.tsx"), 'export const SWATCH = ["#ff0000"];\nexport const I = () => <svg><path fill="#112233" /></svg>;\nexport const B = () => <div style={{ color: "#223344" }} />;\n');
      const s402CtrlScan = scanTarget(s402CtrlDir);
      assert.equal(s402CtrlScan.drift.hardcodedColorHits, 2, "S4-02 control: real colors in styled template & JSX style remain detected");
      assert.equal(s402CtrlScan.drift.swatchPaletteHits, 1);
      assert.equal(s402CtrlScan.drift.svgPaletteHits, 1);

      // S4-08: worker mode (--jobs > 1) preserves default 10 MB maxFileBytes cap
      const s408Dir = join(r4Dir, "s408-worker-cap");
      mkdirSync(s408Dir, { recursive: true });
      writeFileSync(join(s408Dir, "ok.css"), ".a { color: #ff0000; }\n");
      writeFileSync(join(s408Dir, "huge.css"), `.b { color: #ff0000; }\n${`/* ${"x".repeat(1_200_000)} */\n`.repeat(9)}`);
      const s408Seq = scanTarget(s408Dir, { jobs: 1 });
      const s408Par = scanTarget(s408Dir, { jobs: 2 });
      assert.equal(s408Seq.ciFindings.active.length, 1, "S4-08 baseline: jobs=1 skips >10MB file");
      assert.equal(s408Par.ciFindings.active.length, 1, "S4-08: jobs=2 must also enforce default 10MB maxFileBytes limit");
      const s408CfgCap = scanTarget(s408Dir, { jobs: 2, config: { maxFileSize: 10 } });
      assert.equal(s408CfgCap.ciFindings.active.length, 0, "S4-08 control: configured maxFileSize is forwarded to workers");
      const s408Unl = scanTarget(s408Dir, { jobs: 2, maxFileBytes: 0 });
      assert.equal(s408Unl.ciFindings.active.length, 2, "S4-08 control: explicit maxFileBytes: 0 still opts into unlimited in worker mode");

      // S4-09: SCSS #{...} scanner respects quotes and comments
      const s409Dir = join(r4Dir, "s409-scss-interp");
      mkdirSync(s409Dir, { recursive: true });
      const fS409a = join(s409Dir, "quote-close.scss");
      const s409a = ':root { --c: #ff0000; }\n.a {\n  .x#{"}"} { color: #ff0000; }\n  background: #ff0000;\n}\n';
      writeFileSync(fS409a, s409a);
      const scS409a = scanTarget(fS409a);
      const eS409a = buildTokenFixEdits(s409a, fS409a, scS409a.ciFindings.active);
      assert.equal(eS409a.edits.length, 2, `S4-09: quoted } inside #{} must not break following rules: ${JSON.stringify(eS409a.skipped)}`);
      assert.equal(eS409a.skipped.length, 0);

      const fS409b = join(s409Dir, "quote-open.scss");
      const s409b = ':root { --c: #ff0000; }\n.a#{"{"} { color: #111111; }\n.b { color: #ff0000; }\n';
      writeFileSync(fS409b, s409b);
      const scS409b = scanTarget(fS409b);
      const eS409b = buildTokenFixEdits(s409b, fS409b, scS409b.ciFindings.active);
      assert.equal(eS409b.edits.length, 1, `S4-09: quoted { inside #{} must not swallow .b: ${JSON.stringify(eS409b.skipped)}`);
      assert.equal(eS409b.skipped.length, 0);

      const fS409c = join(s409Dir, "comment-brace.scss");
      const s409c = ':root { --c: #ff0000; }\n.a#{ /* } */ "x" } { color: #ff0000; }\n';
      writeFileSync(fS409c, s409c);
      const scS409c = scanTarget(fS409c);
      const eS409c = buildTokenFixEdits(s409c, fS409c, scS409c.ciFindings.active);
      assert.equal(eS409c.edits.length, 1, "S4-09: comment inside #{} must not prematurely close interpolation");

      const fS409Ctrl = join(s409Dir, "val-interp.scss");
      const s409Ctrl = ':root { --c: #ff0000; }\n.a { border-color: #{if($flag, #ff0000, #111111)}; }\n';
      writeFileSync(fS409Ctrl, s409Ctrl);
      const scS409Ctrl = scanTarget(fS409Ctrl);
      const eS409Ctrl = buildTokenFixEdits(s409Ctrl, fS409Ctrl, scS409Ctrl.ciFindings.active);
      assert.equal(eS409Ctrl.edits.length, 0, "S4-09 control: literal inside interpolation value must still be skipped");
      assert.match(eS409Ctrl.skipped[0]?.reason || "", /Sass interpolation/);

      // S4-15: quoteSwiftString preserves literal \\uXXXX while rewriting unescaped \uXXXX
      const s415Out = exportDtcgTokens(
        {
          lit: { $type: "string", $value: "\\u0041" },
          dbl: { $type: "string", $value: "\\\\u0042" },
          surr: { $type: "string", $value: "x\uD800" },
        },
        "ios-swift"
      );
      assert.match(s415Out, /public static let lit: String = "\\\\u0041"/, "S4-15: literal \\u0041 must not become \\\\u{0041}");
      assert.match(s415Out, /public static let dbl: String = "\\\\\\\\u0042"/, "S4-15: literal \\\\u0042 must stay escaped");
      assert.match(s415Out, /public static let surr: String = "x\\u\{D800\}"/, "S4-15 control: JSON.stringify \\uXXXX still converts to \\u{...}");

      // S4-16: siteReason must stay O(1) inside deeply nested safe wrappers
      const s416Css = `.a { color: ${"color-mix(".repeat(6000)} ${"#ff0000 ".repeat(6000)}; }`;
      const tS416 = performance.now();
      const s416Res = collectColorLiteralSites(s416Css, 0, s416Css.length, "css");
      assert.ok(performance.now() - tS416 < budgetMs(5000), "S4-16: collectColorLiteralSites must stay linear in nested color-mix(");
      assert.equal(s416Res.sites.length, 6000);
      assert.match(s416Res.sites[5999].reason, /^a browser may ignore this value/, "S4-16: no browser reads this value, so no token goes in");
      const s416Ctrl = collectColorLiteralSites(".a { color: darken(#ff0000, 10%); background: color-mix(in srgb, #112233, #445566); }");
      assert.equal(s416Ctrl.sites[0].reason, "argument of darken()", "S4-16 control: unsafe wrapper still blocks token-fix");
      assert.equal(s416Ctrl.sites[1].reason, null, "S4-16 control: safe wrapper still allows token-fix");

      // S4-18: central waivers on vendored findings decrement files.vendored[].findings and vendoredFindingsCount
      const s418Dir = join(r4Dir, "s418-vendored-waiver");
      mkdirSync(join(s418Dir, "src/thirdparty"), { recursive: true });
      writeFileSync(join(s418Dir, "src/thirdparty/gen.css"), "/* @generated */\n.v { color: #ff0000; }\n");
      writeFileSync(join(s418Dir, "src/live.css"), ".a { color: #00ff00; }\n");
      mkdirSync(join(s418Dir, ".dsaf"), { recursive: true });
      writeFileSync(
        join(s418Dir, ".dsaf/waivers.json"),
        JSON.stringify({
          waivers: [
            {
              rule: "dsaf/hardcoded-color",
              files: ["src/thirdparty/**"],
              owner: "ui-team",
              reason: "Generated vendor CSS scheduled for removal",
            },
          ],
        })
      );
      const s418Waivers = loadWaivers(s418Dir);
      const s418Res = scanTarget(s418Dir, { applyGatePolicy: true, waivers: s418Waivers });
      assert.equal(s418Res.ciFindings.active.length, 1);
      assert.equal(s418Res.ciFindings.active[0].file, "src/live.css");
      assert.equal(s418Res.ciFindings.waived.length, 1);
      assert.equal(s418Res.ciFindings.waived[0].demotedBy, "vendored:@generated");
      assert.equal(s418Res.files.vendoredCount, 1);
      assert.equal(s418Res.files.vendoredFindingsCount, 0, "S4-18: centrally waived vendored finding must not count in vendoredFindingsCount");
      assert.equal(s418Res.files.vendored[0].findings, 0, "S4-18: centrally waived vendored finding must not count in vendored[].findings");

      const s418NoWaiver = scanTarget(s418Dir, { applyGatePolicy: true });
      assert.equal(s418NoWaiver.files.vendoredFindingsCount, 1, "S4-18 control: unwaived vendored finding still counts in vendoredFindingsCount");
      assert.equal(s418NoWaiver.files.vendored[0].findings, 1);
    }
  });

  section("audit-5", () => {
    // Round 5 Audit Fixes: S5-01, S5-03, S5-04, S5-05, S5-10
    {
      const r5Dir = join(scratch, "r5-audit-fixes");
      mkdirSync(r5Dir, { recursive: true });
      const tokCliPath = fileURLToPath(TOKENS_MODULE_URL);
      const toUtf16LeBom = (str) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(str, "utf16le")]);

      // S5-01: findBalDelimCached handles <!-- ... --> inline (preserving closed inner frames) & caches -1 on unclosed JSX
      const s501InnerWrap = "foo((<!-- ) -->), <div>";
      assert.equal(findBalIdx(s501InnerWrap, 3, "(", ")", undefined, true), -1, "S5-01: outer unclosed frame with <div> must fail");
      assert.equal(findBalIdx(s501InnerWrap, 4, "(", ")", undefined, true), 15, "S5-01: closed inner frame wrapping <!-- ) --> must cache 15");
      assert.equal(findBalIdx("foo((<!-- ) -->), unclosed", 4, "(", ")", undefined, true), 15, "S5-01: closed inner frame wrapping <!-- ) --> pops cleanly");

      const s501PerfDir = join(r5Dir, "s501-jsx-perf");
      mkdirSync(s501PerfDir, { recursive: true });
      writeFileSync(join(s501PerfDir, "UnclosedDiv.tsx"), `export const A = () => <div />;\n${"styled(".repeat(6000)}<div>\n`);
      writeFileSync(join(s501PerfDir, "UnclosedA.tsx"), `${"styled(".repeat(4000)}<a>\n`);
      writeFileSync(join(s501PerfDir, "UnclosedFrag.tsx"), `${"styled(".repeat(2000)}<>\n`);
      writeFileSync(join(s501PerfDir, "UnclosedHtmlCmt.tsx"), `${"styled(".repeat(2000)}<!--\n`);
      writeFileSync(join(s501PerfDir, "UnclosedTpl.tsx"), `export const T = ${"styled(`${".repeat(2000)}<div>\n`);
      const tS501 = performance.now();
      const s501PerfScan = scanTarget(s501PerfDir, { color: "off" });
      assert.ok(performance.now() - tS501 < budgetMs(5000), "S5-01: scanTarget must stay linear on unclosed JSX tags, fragments, and <!-- comments");
      assert.equal(s501PerfScan.filesScanned.uiAndStyle, 5);

      const s501CtrlDir = join(r5Dir, "s501-ctrl");
      mkdirSync(s501CtrlDir, { recursive: true });
      writeFileSync(
        join(s501CtrlDir, "Generics.tsx"),
        [
          "export const F = (<T>(x: T) => <div style={{ color: '#112233' }} />);",
          "export const G = (<T,>(x: T) => <span style={{ color: '#445566' }} />);",
          "export const H = (x: number | null, b: number) => (x! <b ? <i style={{ color: '#778899' }} /> : null);",
          "",
        ].join("\n")
      );
      const s501CtrlScan = scanTarget(s501CtrlDir);
      assert.equal(s501CtrlScan.drift.hardcodedColorHits, 3, "S5-01 control: TS generics and non-null assertion must not trigger unclosed JSX failure");

      // S5-03: direct sub-package or single-file target with local dsaf.config.json inherits ancestor customRules for root waivers
      const s503Mono = join(r5Dir, "s503-mono");
      mkdirSync(join(s503Mono, ".git"), { recursive: true });
      mkdirSync(join(s503Mono, ".dsaf"), { recursive: true });
      mkdirSync(join(s503Mono, "apps/web/src"), { recursive: true });
      writeFileSync(
        join(s503Mono, "dsaf.config.json"),
        JSON.stringify({
          customRules: [
            {
              id: "custom/no-ml",
              message: "Use margin-inline-start.",
              level: "warn",
              declaration: { property: "margin-left" },
            },
          ],
        })
      );
      writeFileSync(
        join(s503Mono, ".dsaf/waivers.json"),
        JSON.stringify({
          waivers: [
            {
              rule: "custom/no-ml",
              files: ["apps/web/**"],
              owner: "ui-team",
              reason: "Legacy spacing in web package scheduled for cleanup",
            },
          ],
        })
      );
      writeFileSync(join(s503Mono, "apps/web/dsaf.config.json"), JSON.stringify({ ignores: ["dist/**"] }));
      writeFileSync(join(s503Mono, "apps/web/src/App.tsx"), 'export const App = () => <div style={{ marginLeft: "8px" }} />;\n');

      const s503PkgCli = spawnSync(process.execPath, [tokCliPath, join(s503Mono, "apps/web"), "--json"], { encoding: "utf8" });
      assert.equal(s503PkgCli.status, 0, `S5-03: direct sub-package target must merge ancestor customRules for waivers: ${s503PkgCli.stderr}`);
      const s503FileCli = spawnSync(process.execPath, [tokCliPath, join(s503Mono, "apps/web/src/App.tsx"), "--json"], { encoding: "utf8" });
      assert.equal(s503FileCli.status, 0, `S5-03: direct sub-package file target must merge ancestor customRules: ${s503FileCli.stderr}`);

      // Clean negative control: genuinely undeclared custom/* rule in root waivers still exits 2
      writeFileSync(
        join(s503Mono, ".dsaf/waivers.json"),
        JSON.stringify({
          waivers: [
            {
              rule: "custom/undeclared-rule",
              files: ["apps/web/**"],
              owner: "ui-team",
              reason: "Must still fail validation",
            },
          ],
        })
      );
      const s503BadCli = spawnSync(process.execPath, [tokCliPath, join(s503Mono, "apps/web"), "--json"], { encoding: "utf8" });
      assert.equal(s503BadCli.status, 2, "S5-03 control: undeclared custom/* waiver must still exit 2");
      assert.match(s503BadCli.stderr, /unknown rule id/);

      // S5-04: tailwindConfigScales & tailwindConfigVarUses ignore JS string/template literals while keeping quoted section keys
      const s504Scales = tailwindConfigScales(
        'module.exports = { note: "spacing: {", tpl: `fontSize: {`, theme: { spacing: { sm: "4px" }, "borderRadius": { md: "8px" } } };'
      );
      assert.equal(s504Scales.spacing.length, 1, "S5-04: quoted spacing: { must not block theme.spacing");
      assert.equal(s504Scales.spacing[0].px, 4);
      assert.equal(s504Scales.radii.length, 1, "S5-04: quoted borderRadius key must still parse after masked string");
      assert.equal(s504Scales.radii[0].px, 8);
      const s504ScalesCtrl = tailwindConfigScales('module.exports = { note: "spacing: { sm: \'4px\' }" };');
      assert.equal(s504ScalesCtrl.spacing.length, 0, "S5-04 control: spacing object inside string literal must not emit scales");

      const s504VarUses = tailwindConfigVarUses(
        'module.exports = { note: "colors: {", tpl: `borderRadius: {`, theme: { colors: { p: "var(--unused)" } } };',
        () => false,
        ["bg-"]
      );
      assert.deepEqual([...s504VarUses], [], "S5-04: string/template colors: { must not expose --unused as used");
      const s504VarCtrl = tailwindConfigVarUses(
        'module.exports = { note: "colors: {", theme: { "colors": { p: "var(--used)", q: "var(--unused)" } }, plugins: [x("var(--pl)")] };',
        (_p, n) => n === "p",
        ["bg-"]
      );
      assert.deepEqual([...s504VarCtrl].sort(), ["--pl", "--used"], "S5-04 control: real quoted section and plugins var() still tracked");

      // S5-05: extractAtThemeVars masks CSS quoted strings before matching @theme { and counting braces
      assert.deepEqual(
        [...extractAtThemeVars('.a { content: "@theme {"; }\n@theme { --color-real: #00ff00; --font-sans: "Inter { }", sans-serif; }')].sort(),
        ["--color-real", "--font-sans"],
        "S5-05: quoted @theme { must not swallow following @theme block"
      );
      const s505Dir = join(r5Dir, "s505-quoted-theme");
      mkdirSync(s505Dir, { recursive: true });
      writeFileSync(
        join(s505Dir, "styles.css"),
        ':root { --color-fake: #ff0000; }\n.a { content: "@theme { --color-fake: #ff0000; }"; }\n@theme { --color-real: #00ff00; }\n'
      );
      writeFileSync(join(s505Dir, "App.tsx"), 'export const App = () => <div className="bg-fake bg-real" />;\n');
      const s505Scan = scanTarget(s505Dir);
      assert.equal(s505Scan.drift.semanticOrphanCount, 1, "S5-05: quoted @theme must not fabricate --color-fake usage");
      assert.deepEqual(s505Scan.drift.semanticOrphansSample, ["--color-fake"]);
      const s505CtrlDir = join(r5Dir, "s505-ctrl");
      mkdirSync(s505CtrlDir, { recursive: true });
      writeFileSync(join(s505CtrlDir, "styles.css"), '@theme { --color-real: #00ff00; }\n');
      writeFileSync(join(s505CtrlDir, "App.tsx"), 'export const App = () => <div className="bg-real" />;\n');
      assert.equal(scanTarget(s505CtrlDir).drift.semanticOrphanCount, 0, "S5-05 control: real @theme variable consumed by utility class");

      // S5-10: applyCentralWaivers matches snippetHash on UTF-16 source files
      const s510Dir = join(r5Dir, "s510-utf16-waiver");
      mkdirSync(join(s510Dir, "src"), { recursive: true });
      mkdirSync(join(s510Dir, ".dsaf"), { recursive: true });
      const s510CssLine = ".x { color: #ff00aa; }";
      writeFileSync(join(s510Dir, "src/a.css"), toUtf16LeBom(`${s510CssLine}\n`));
      writeFileSync(
        join(s510Dir, ".dsaf/waivers.json"),
        JSON.stringify({
          waivers: [
            {
              rule: "dsaf/hardcoded-color",
              file: "src/a.css",
              snippetHash: waiverSnippetHash(s510CssLine),
              owner: "ui-team",
              reason: "Legacy brand hex in UTF-16 stylesheet pending migration",
            },
          ],
        })
      );
      const s510Waivers = loadWaivers(s510Dir);
      const s510Direct = scanTarget(s510Dir, { applyGatePolicy: true, waivers: s510Waivers });
      assert.equal(s510Direct.ciFindings.active.length, 0, "S5-10: UTF-16 stylesheet finding must waive cleanly via snippetHash");
      assert.equal(s510Direct.ciFindings.waived.length, 1);
      const s510Cached = scanTarget(s510Dir, { applyGatePolicy: true, waivers: s510Waivers, readText: (p) => readFileSync(p, "utf8") });
      assert.equal(s510Cached.ciFindings.active.length, 0, "S5-10: UTF-16 stylesheet must waive even when pipeline readText reads UTF-8");
      assert.equal(s510Cached.ciFindings.waived.length, 1);

      writeFileSync(
        join(s510Dir, ".dsaf/waivers.json"),
        JSON.stringify({
          waivers: [
            {
              rule: "dsaf/hardcoded-color",
              file: "src/a.css",
              snippetHash: waiverSnippetHash(".x { color: #000000; }"),
              owner: "ui-team",
              reason: "Mismatched line hash must not waive UTF-16 finding",
            },
          ],
        })
      );
      const s510BadWaiver = scanTarget(s510Dir, { applyGatePolicy: true, waivers: loadWaivers(s510Dir) });
      assert.equal(s510BadWaiver.ciFindings.active.length, 1, "S5-10 control: mismatched snippetHash leaves UTF-16 finding active");
      assert.equal(s510BadWaiver.ciFindings.waived.length, 0);
    }
  });

  section("audit-6", () => {
    // Round 6 Audit Fixes: S6-02, S6-03, S6-10, S6-11, S6-12, S6-15, S6-16, S6-17
    {
      const r6Dir = join(scratch, "r6-audit-fixes");
      mkdirSync(r6Dir, { recursive: true });
      const tokCliPath = fileURLToPath(TOKENS_MODULE_URL);
      const toUtf16LeBom = (str) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(str, "utf16le")]);

      // S6-02: unclosed <!-- or ce+3 > limit must failAll() and never let ) / } inside the comment close styled(...) early
      assert.equal(findBalIdx("foo(<!-- ) )", 3, "(", ")", undefined, true), -1, "S6-02: unclosed <!-- must not close outer ( on ) inside comment");
      assert.equal(findBalIdx("foo((<!-- ) ) )", 3, "(", ")", undefined, true), -1, "S6-02: unclosed <!-- must fail outer frame");
      assert.equal(findBalIdx("foo((<!-- ) ) )", 4, "(", ")", undefined, true), -1, "S6-02: unclosed <!-- must fail inner frame");
      assert.equal(findBalIdx("foo(<!-- ) -->)", 3, "(", ")", 12, true), -1, "S6-02: truncated <!-- with ce+3 > limit must fail");
      assert.equal(findBalIdx("foo(<!-- ) -->)", 3, "(", ")", undefined, true), 14, "S6-02 control: closed <!-- ) --> still finds outer )");

      // S6-03: audit-tokens.mjs imports collectWaiverCustomRules from ./ci-report.mjs and normalizes custom rule IDs
      const tokSrc = readFileSync(tokCliPath, "utf8");
      assert.match(tokSrc, /\bcollectWaiverCustomRules\b/, "S6-03: audit-tokens.mjs must use shared collectWaiverCustomRules");
      assert.equal(/\baddCustomRulesFrom\b/.test(tokSrc), false, "S6-03: duplicate local addCustomRulesFrom removed");
      const s603Mono = join(r6Dir, "s603-mono");
      mkdirSync(join(s603Mono, ".git"), { recursive: true });
      mkdirSync(join(s603Mono, ".dsaf"), { recursive: true });
      mkdirSync(join(s603Mono, "apps/web/src"), { recursive: true });
      writeFileSync(
        join(s603Mono, "dsaf.config.json"),
        JSON.stringify({ customRules: [{ id: "custom/no-ml", message: "Logical margin", level: "warn", declaration: { property: "margin-left" } }] })
      );
      writeFileSync(
        join(s603Mono, "apps/web/dsaf.config.json"),
        JSON.stringify({ ignores: ["dist/**"] })
      );
      writeFileSync(
        join(s603Mono, ".dsaf/waivers.json"),
        JSON.stringify({ waivers: [{ rule: "CUSTOM/NO-ML", files: ["apps/web/**"], owner: "ui", reason: "Scheduled cleanup" }] })
      );
      writeFileSync(join(s603Mono, "apps/web/src/App.tsx"), 'export const App = () => <div style={{ marginLeft: "8px" }} />;\n');
      const s603Cli = spawnSync(process.execPath, [tokCliPath, join(s603Mono, "apps/web"), "--json"], { encoding: "utf8" });
      assert.equal(s603Cli.status, 0, `S6-03: shared collectWaiverCustomRules must allow ancestor customRules waiver: ${s603Cli.stderr}`);

      // S6-10: tailwindConfigScales & tailwindConfigVarUses regex masking, division, nested ${`}`}, numeric & escaped keys, >64 gap, ternary
      const s610Pad = " ".repeat(80);
      const s610ScalesSrc = [
        "const re1 = /spacing: {\\n/;",
        "const re2 = /'/;",
        "const ratio = 100 / 2 / 5;",
        "const ternQ = flag ? \"spacing\" : { sm: \"4px\" };",
        "const ternU = flag ? spacing : { md: \"8px\" };",
        "module.exports = {",
        "  theme: {",
        `    "spacing"${s610Pad}:${s610Pad}{`,
        '      4: "16px",',
        '      0.5: "2px",',
        '      "a\\"b": "12px",',
        '      tpl: `${`}`}` ? "99px" : "88px",',
        '      after: "20px"',
        "    }",
        "  }",
        "};",
        "",
      ].join("\n");
      const s610Scales = tailwindConfigScales(s610ScalesSrc);
      assert.deepEqual(
        s610Scales.spacing.map((x) => [x.name, x.px]),
        [
          ["spacing.4", 16],
          ["spacing.0.5", 2],
          ['spacing.a"b', 12],
          ["spacing.after", 20],
        ],
        "S6-10: tailwindConfigScales must handle regexes, division, >64 gap, numeric/escaped keys, nested ${`}`}, and skip ternary branches"
      );

      const s610VarSrc = [
        "const re1 = /colors: {\\n/;",
        "const re2 = /var(--in-regex)/g;",
        "const ratio = 100 / 2 / 5;",
        'const ternQ = flag ? "colors" : { x: "var(--tern-q)" };',
        'const ternU = flag ? colors : { y: "var(--tern-u)" };',
        "module.exports = {",
        "  theme: {",
        `    "colors"${s610Pad}:${s610Pad}{`,
        '      4: "var(--c4)",',
        '      "a\\"b": "var(--cab)",',
        "      tpl: `var(--tpl-seen)${`}`}`,",
        '      after: "var(--unseen-after)"',
        "    }",
        "  }",
        "};",
        "",
      ].join("\n");
      const s610Vars = tailwindConfigVarUses(
        s610VarSrc,
        (_p, n) => n === "4" || n === 'a"b' || n === "tpl",
        ["bg-"]
      );
      assert.deepEqual(
        [...s610Vars].sort(),
        ["--c4", "--cab", "--tern-q", "--tern-u", "--tpl-seen"],
        "S6-10: tailwindConfigVarUses must mask regexes, respect division, >64 gap, numeric/escaped keys, nested ${`}`}, and treat ternary objects as non-sections"
      );

      // S6-11: extractAtThemeVars masks url(...) spans before scanning @theme and counting {} depth
      const s611Css = [
        ".a {",
        "  bg: url(https://example.com/a{b);",
        "  mask: url(https://example.com/@theme{--color-fake:red});",
        "}",
        "@theme {",
        "  --bg: url(https://example.com/c{d);",
        "  --color-real: #00ff00;",
        "}",
        "",
      ].join("\n");
      assert.deepEqual(
        [...extractAtThemeVars(s611Css)].sort(),
        ["--bg", "--color-real"],
        "S6-11: url(...) containing { or @theme{ must not corrupt @theme extraction"
      );
      const s611Dir = join(r6Dir, "s611-url-theme");
      mkdirSync(s611Dir, { recursive: true });
      writeFileSync(
        join(s611Dir, "styles.css"),
        `:root { --color-fake: #ff0000; }\n${s611Css}.card { background: var(--bg); }\n`
      );
      writeFileSync(join(s611Dir, "App.tsx"), 'export const App = () => <div className="bg-fake bg-real" />;\n');
      assert.deepEqual(
        scanTarget(s611Dir).drift.semanticOrphansSample,
        ["--color-fake"],
        "S6-11 control: url(@theme{...}) must not suppress semantic orphan on --color-fake"
      );

      // S6-12: token-fix skipString handles CRLF line continuation \\\r\n
      const s612Css = '.a { content: "line1\\\r\n #ff0000"; color: #00ff00; }\n';
      const s612Sites = collectColorLiteralSites(s612Css, 0, s612Css.length, "css");
      assert.equal(s612Sites.sites.length, 1, "S6-12: #ff0000 after CRLF string continuation must remain inside ignored string");
      assert.equal(s612Css.slice(s612Sites.sites[0].start, s612Sites.sites[0].end), "#00ff00");
      const s612Verdicts = tokenFixPositionVerdicts(s612Css, "a.css", [
        { line: 2, ruleId: "dsaf/hardcoded-color", tokenFix: { literal: "#00ff00", safe: true, replacement: "var(--ok)", match: "exact" } },
      ]);
      const s612V = [...s612Verdicts.values()][0];
      assert.equal(s612V.safe, true);
      assert.equal(s612Css.slice(s612V.start, s612V.end), "#00ff00");

      const s612CtrlCss = '.a { content: "unclosed\r\n #ff0000; color: #00ff00; }\n';
      const s612CtrlSites = collectColorLiteralSites(s612CtrlCss, 0, s612CtrlCss.length, "css");
      assert.ok(
        s612CtrlSites.sites.some((s) => s612CtrlCss.slice(s.start, s.end) === "#00ff00"),
        "S6-12 control: unescaped newline still ends string"
      );

      // S6-15: findTailwindThemeContractGaps tests /@(?:plugin|config)\b/ against comment-stripped text
      const s615Dir = join(r6Dir, "s615-twc-comment");
      mkdirSync(s615Dir, { recursive: true });
      writeFileSync(
        join(s615Dir, "theme.css"),
        "// @config note\n/* @plugin */\n@theme {\n  --gap: 8px;\n}\n"
      );
      writeFileSync(join(s615Dir, "App.tsx"), 'export const App = () => <div className="gap-gap" />;\n');
      const s615Hits = scanTarget(s615Dir).ciFindings.active.filter((f) => f.ruleId === "dsaf/tailwind-theme-contract");
      assert.equal(s615Hits.length, 1, "S6-15: commented // @config and /* @plugin */ must not suppress tailwind-theme-contract");
      assert.match(s615Hits[0].message, /--gap/);

      writeFileSync(
        join(s615Dir, "theme.css"),
        '@config "./tailwind.config.js";\n@theme {\n  --gap: 8px;\n}\n'
      );
      assert.equal(
        scanTarget(s615Dir).ciFindings.active.filter((f) => f.ruleId === "dsaf/tailwind-theme-contract").length,
        0,
        "S6-15 control: real @config directive still suppresses tailwind-theme-contract"
      );

      // S6-16: binary .tokens.json (decodeSourceBytes === null) reports invalidTokenFiles & incomplete coverage
      const s616Dir = join(r6Dir, "s616-binary-tokens");
      mkdirSync(s616Dir, { recursive: true });
      const s616BinPath = join(s616Dir, "bad.tokens.json");
      writeFileSync(s616BinPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x01, 0x02]));
      const s616DirScan = scanTarget(s616Dir);
      assert.equal(s616DirScan.coverageStatus, "incomplete", "S6-16: binary .tokens.json in dir must set coverageStatus=incomplete");
      assert.equal(s616DirScan.invalidTokenFiles.length, 1);
      assert.equal(s616DirScan.invalidTokenFiles[0].path, "bad.tokens.json");
      assert.match(s616DirScan.invalidTokenFiles[0].reason, /binary/i);

      const s616FileScan = scanTarget(s616BinPath);
      assert.equal(s616FileScan.coverageStatus, "incomplete", "S6-16: single binary .tokens.json target must set coverageStatus=incomplete");
      assert.equal(s616FileScan.invalidTokenFiles.length, 1);
      assert.match(s616FileScan.invalidTokenFiles[0].reason, /binary/i);
      const s616Cli = spawnSync(process.execPath, [tokCliPath, s616Dir, "--json"], { encoding: "utf8" });
      assert.equal(s616Cli.status, 3, "S6-16: CLI must exit 3 on binary .tokens.json");

      const s616CleanDir = join(r6Dir, "s616-utf16-clean");
      mkdirSync(s616CleanDir, { recursive: true });
      writeFileSync(join(s616CleanDir, "ok.tokens.json"), toUtf16LeBom(JSON.stringify({ color: { bg: { $type: "color", $value: "#ffffff" } } })));
      const s616CleanScan = scanTarget(s616CleanDir);
      assert.equal(s616CleanScan.coverageStatus, "complete", "S6-16 control: valid UTF-16 LE BOM .tokens.json remains complete");
      assert.equal(s616CleanScan.invalidTokenFiles.length, 0);

      // S6-17: findProjectConfigFiles resolves relative startDir so ancestors up to .git are walked
      const s617Repo = join(r6Dir, "s617-repo");
      const s617Sub = join(s617Repo, "apps/web");
      mkdirSync(join(s617Repo, ".git"), { recursive: true });
      mkdirSync(s617Sub, { recursive: true });
      writeFileSync(join(s617Repo, "tailwind.config.js"), "module.exports = {};\n");
      const s617RelFound = findProjectConfigFiles(relative(process.cwd(), s617Sub));
      assert.equal(s617RelFound.tailwind.length, 1, "S6-17: relative startDir must walk ancestors to git root");
      assert.equal(s617RelFound.tailwind[0], resolve(join(s617Repo, "tailwind.config.js")));
      const prevCwd = process.cwd();
      try {
        process.chdir(s617Sub);
        const s617DotFound = findProjectConfigFiles(".");
        assert.equal(s617DotFound.tailwind.length, 1, "S6-17: '.' startDir must walk ancestors to git root");
      } finally {
        process.chdir(prevCwd);
      }

      const s617NoGit = join(r6Dir, "s617-no-git");
      const s617NoGitSub = join(s617NoGit, "sub");
      mkdirSync(s617NoGitSub, { recursive: true });
      writeFileSync(join(s617NoGit, "tailwind.config.js"), "module.exports = {};\n");
      assert.equal(
        findProjectConfigFiles(relative(process.cwd(), s617NoGitSub)).tailwind.length,
        0,
        "S6-17 control: relative startDir outside git repo does not climb above startDir"
      );

      // S7-09: token-fix skipBalanced & collectColorLiteralSites skip outside-quote backslash escapes (\x = 2, \\\r\n = 3)
      const s709Dir = join(r6Dir, "s709-escaped-css");
      mkdirSync(s709Dir, { recursive: true });
      const s709Css = [
        ":root { --brand: #ff0000; }",
        ".a { background: url(/a\\(); color: #ff0000; }",
        ".b { background: url(/a\\)#112233); color: #ff0000; }",
        ".foo\\( { color: #ff0000; }",
        ".before\\:content-\\[\\'x { color: #ff0000; }",
        "@keyframes k\\{ { from { opacity: 0; } } .bar { color: #ff0000; }",
        ".crlf\\(\\\r\n { background: url(/a\\\r\n\\)#112233); content: \"x\\\r\n\\\"\"; color: #ff0000; }",
      ].join("\n") + "\n";
      writeFileSync(join(s709Dir, "styles.css"), s709Css);
      const s709Res = scanTarget(s709Dir);
      const s709Hits = s709Res.ciFindings.active.filter((f) => f.ruleId === "dsaf/hardcoded-color");
      assert.equal(s709Hits.length, 6, "S7-09: url(/a\\)#112233) must not emit #112233 while all 6 real #ff0000 sites report");
      assert.equal(
        s709Hits.every((f) => f.tokenFix?.safe === true && f.tokenFix?.replacement === "var(--brand)"),
        true,
        `S7-09: every escaped selector & url(/a\\() #ff0000 finding must have safe tokenFix: ${JSON.stringify(s709Hits)}`
      );
      const s709Sites = collectColorLiteralSites(s709Css, 0, s709Css.length, "css");
      assert.equal(
        s709Sites.sites.filter((s) => s.reason === null && s709Css.slice(s.start, s.end) === "#ff0000").length,
        6,
        "S7-09: collectColorLiteralSites must mark all 6 #ff0000 sites safe"
      );

      // S7-10: findTailwindThemeContractGaps tests @import and @utility against comment-stripped text
      const s710Dir = join(r6Dir, "s710-twc-comments");
      mkdirSync(s710Dir, { recursive: true });
      writeFileSync(
        join(s710Dir, "theme.css"),
        '/* @import "./missing.css"; */\n/* @utility gap-gap {} */\n@theme {\n  --gap: 8px;\n}\n'
      );
      writeFileSync(join(s710Dir, "App.tsx"), 'export const App = () => <div className="gap-gap" />;\n');
      const s710Hits = scanTarget(s710Dir).ciFindings.active.filter((f) => f.ruleId === "dsaf/tailwind-theme-contract");
      assert.equal(s710Hits.length, 1, "S7-10: commented @import and @utility must not suppress tailwind-theme-contract");
      assert.match(s710Hits[0].message, /--gap/);

      writeFileSync(
        join(s710Dir, "theme.css"),
        '@import "./missing.css";\n@theme {\n  --gap: 8px;\n}\n'
      );
      assert.equal(
        scanTarget(s710Dir).ciFindings.active.filter((f) => f.ruleId === "dsaf/tailwind-theme-contract").length,
        0,
        "S7-10 control: active external @import suppresses tailwind-theme-contract"
      );

      writeFileSync(
        join(s710Dir, "theme.css"),
        '@utility gap-gap {}\n@theme {\n  --gap: 8px;\n}\n'
      );
      assert.equal(
        scanTarget(s710Dir).ciFindings.active.filter((f) => f.ruleId === "dsaf/tailwind-theme-contract").length,
        0,
        "S7-10 control: active @utility suppresses tailwind-theme-contract"
      );
    }
  });

  section("audit-8", () => {
    // Round 8 Audit Fixes: S8-04, S8-22, S8-25, S8-26
    {
      const r8Dir = join(scratch, "r8-tokens-fixes");
      mkdirSync(r8Dir, { recursive: true });

      // S8-04: findTailwindThemeContractGaps scopes @plugin/@config/@import/@utility/defRe to stylesheets & SFC <style> with CSS strings masked, and handles unquoted @import url(...)
      const s804Dir = join(r8Dir, "s804-twc");
      mkdirSync(s804Dir, { recursive: true });
      writeFileSync(join(s804Dir, "theme.css"), "@theme {\n  --gap: 8px;\n}\n");
      writeFileSync(
        join(s804Dir, "App.tsx"),
        [
          'export const doc = "@utility gap-gap {}\\n@plugin \'daisyui\';\\n@config \'./tw.js\';\\n@import \'./missing.css\';\\n.gap-gap {}";',
          'export const App = () => <div className="gap-gap" />;',
        ].join("\n") + "\n"
      );
      assert.equal(
        scanTarget(s804Dir).ciFindings.active.filter((f) => f.ruleId === "dsaf/tailwind-theme-contract").length,
        1,
        "S8-04: @utility/@plugin/@config/@import/.gap-gap in non-CSS TSX string literals must not suppress tailwind-theme-contract"
      );

      writeFileSync(
        join(s804Dir, "theme.css"),
        [
          "@theme { --gap: 8px; }",
          '.x::before { content: ".gap-gap @utility gap-gap {} @plugin \'x\' @config \'y\' @import \'./missing.css\'"; background: url(/a.gap-gap.png); }',
        ].join("\n") + "\n"
      );
      assert.equal(
        scanTarget(s804Dir).ciFindings.active.filter((f) => f.ruleId === "dsaf/tailwind-theme-contract").length,
        1,
        "S8-04: CSS string literals and url() in stylesheet must not suppress tailwind-theme-contract"
      );

      writeFileSync(join(s804Dir, "theme.css"), "@import url(./external.css);\n@theme {\n  --gap: 8px;\n}\n");
      assert.equal(
        scanTarget(s804Dir).ciFindings.active.filter((f) => f.ruleId === "dsaf/tailwind-theme-contract").length,
        0,
        "S8-04: unquoted @import url(./external.css) must suppress tailwind-theme-contract"
      );

      const s804VueDir = join(r8Dir, "s804-vue");
      mkdirSync(s804VueDir, { recursive: true });
      writeFileSync(join(s804VueDir, "theme.css"), "@theme {\n  --gap: 8px;\n}\n");
      writeFileSync(
        join(s804VueDir, "Comp.vue"),
        '<template><div class="gap-gap" /></template>\n<script>const s = "@utility gap-gap {}";</script>\n<style>.x::before { content: ".gap-gap"; }</style>\n'
      );
      assert.equal(
        scanTarget(s804VueDir).ciFindings.active.filter((f) => f.ruleId === "dsaf/tailwind-theme-contract").length,
        1,
        "S8-04: SFC <script> strings and <style> content strings must not suppress tailwind-theme-contract"
      );
      writeFileSync(
        join(s804VueDir, "Comp.vue"),
        '<template><div class="gap-gap" /></template>\n<style>@utility gap-gap { gap: 8px; }</style>\n'
      );
      assert.equal(
        scanTarget(s804VueDir).ciFindings.active.filter((f) => f.ruleId === "dsaf/tailwind-theme-contract").length,
        0,
        "S8-04 control: active @utility inside SFC <style> suppresses tailwind-theme-contract"
      );

      // Perf ceiling (<5000ms) for findTailwindThemeContractGaps across large non-CSS strings & CSS blocks
      const s804PerfDir = join(r8Dir, "s804-perf");
      mkdirSync(s804PerfDir, { recursive: true });
      writeFileSync(join(s804PerfDir, "theme.css"), "@theme {\n  --gap: 8px;\n}\n");
      writeFileSync(
        join(s804PerfDir, "Huge.tsx"),
        `export const doc = ${JSON.stringify("@utility x {} ".repeat(4000))};\nexport const Huge = () => <div className="gap-gap" />;\n`
      );
      const tS804Perf = performance.now();
      const s804PerfRes = scanTarget(s804PerfDir);
      assert.ok(performance.now() - tS804Perf < budgetMs(5000), "S8-04 perf: findTailwindThemeContractGaps must finish in <5000ms");
      assert.equal(s804PerfRes.ciFindings.active.filter((f) => f.ruleId === "dsaf/tailwind-theme-contract").length, 1);

      // S8-22: findBalancedCssParenEnd and replaceCssVarCallsWithTokenMarker skip unquoted backslash escapes (\x and \\\r\n)
      assert.equal(findBalancedCssParenEnd("var(--x, \\))", 3), 11, "S8-22: unquoted \\) inside var() must stay escaped");
      assert.equal(findBalancedCssParenEnd("var(--x, \\\r\n))", 3), 12, "S8-22: unquoted \\\\\\r\\n inside var() keeps next ) as outer close");
      assert.equal(findBalancedCssParenEnd("var(--x, \\\r\n\\)))", 3), 14, "S8-22: unquoted \\\\\\r\\n followed by \\) skips both escapes");
      assert.equal(findBalancedCssParenEnd("var(--x, \\\\))", 3), 11, "S8-22 control: escaped backslash \\\\ before ) closes paren");
      assert.deepEqual(
        replaceCssVarCallsWithTokenMarker("var(--bg, url(/a\\)) #222222)"),
        { masked: " __TOKEN__ ", hasVar: true },
        "S8-22: unquoted \\) inside var() url() masks full var() call"
      );
      assert.deepEqual(
        replaceCssVarCallsWithTokenMarker("var(--bg, url(/a\\\r\n\\)) #222222)"),
        { masked: " __TOKEN__ ", hasVar: true },
        "S8-22: unquoted \\\r\n and \\) inside var() url() masks full var() call"
      );
      assert.deepEqual(
        replaceCssVarCallsWithTokenMarker("var(--x, \\\\)"),
        { masked: " __TOKEN__ ", hasVar: true },
        "S8-22 control: escaped backslash \\\\ before ) closes var() cleanly"
      );
      assert.deepEqual(
        parseCssColorToRgba("light-dark(#ffffff, var(--x, \\)))", "light"),
        [255, 255, 255, 1],
        "S8-22: parseCssColorToRgba resolves light-dark() with escaped \\) inside var()"
      );
      assert.deepEqual(
        parseCssColorToRgba("light-dark(var(--x, \\)), #ffffff)", "dark"),
        [255, 255, 255, 1],
        "S8-22: parseCssColorToRgba resolves dark branch after escaped \\) in first branch"
      );
      const tS822Perf = performance.now();
      const s822PerfIn = `var(--x, ${"\\)".repeat(10_000)})`;
      assert.equal(findBalancedCssParenEnd(s822PerfIn, 3), s822PerfIn.length - 1);
      assert.deepEqual(replaceCssVarCallsWithTokenMarker(s822PerfIn), { masked: " __TOKEN__ ", hasVar: true });
      assert.ok(performance.now() - tS822Perf < budgetMs(5000), "S8-22 perf: 10k escaped parens must stay linear (<5000ms)");

      const s822Dir = join(r8Dir, "s822-css-esc");
      mkdirSync(s822Dir, { recursive: true });
      writeFileSync(join(s822Dir, "styles.css"), ".b { background: var(--bg, url(/a\\)) #222222); }\n");
      assert.equal(
        scanTarget(s822Dir).ciFindings.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length,
        0,
        "S8-22: #222222 inside var(--bg, url(/a\\)) #222222) fallback must not report hardcoded-color"
      );

      // S8-25: tokenFixStyleRegions accepts unquoted <style lang=scss>
      const s825Vue = "<template><div/></template>\n<style lang=scss>\n.b {\n  // #123456\n  color: #ff0000;\n}\n</style>\n";
      assert.deepEqual(
        tokenFixStyleRegions(s825Vue, "B.vue").regions.map((r) => r.dialect),
        ["scss"],
        "S8-25: unquoted <style lang=scss> must select scss dialect"
      );
      assert.deepEqual(
        tokenFixStyleRegions("<style data-lang=css lang=scss>.a{color:#ff0000;}</style>", "B.vue").regions.map((r) => r.dialect),
        ["scss"],
        "S8-25: data-lang=css must not shadow lang=scss"
      );
      const s825Verdicts = tokenFixPositionVerdicts(s825Vue, "B.vue", [
        { line: 5, ruleId: "dsaf/hardcoded-color", tokenFix: { literal: "#ff0000" } },
      ]);
      const s825V = [...s825Verdicts.values()][0];
      assert.equal(s825V?.safe, true, "S8-25: SCSS // comment inside <style lang=scss> must be ignored when pinpointing #ff0000");
      assert.equal(s825Vue.slice(s825V.start, s825V.end), "#ff0000");

      // S8-26: collectColorLiteralSites records ignored spans for outer-loop url(...), quoted strings, and #{...}
      const s826UrlCss = "@supports (background: url(/#ff0000)) { .a { color: #ff0000; } }\n";
      const s826UrlV = [...tokenFixPositionVerdicts(s826UrlCss, "a.css", [{ line: 1, ruleId: "dsaf/hardcoded-color", tokenFix: { literal: "#ff0000" } }]).values()][0];
      assert.equal(s826UrlV?.safe, true, "S8-26: prelude url(/#ff0000) must be ignored when pinpointing same-line #ff0000");
      assert.equal(s826UrlV.start, s826UrlCss.lastIndexOf("#ff0000"));

      const s826AttrCss = '.a[data-x="#ff0000"] { color: #ff0000; }\n';
      const s826AttrV = [...tokenFixPositionVerdicts(s826AttrCss, "a.css", [{ line: 1, ruleId: "dsaf/hardcoded-color", tokenFix: { literal: "#ff0000" } }]).values()][0];
      assert.equal(s826AttrV?.safe, true, "S8-26: selector quoted string must be ignored when pinpointing same-line #ff0000");
      assert.equal(s826AttrV.start, s826AttrCss.lastIndexOf("#ff0000"));

      const s826Scss = ".a-#{$c == #ff0000} { color: #ff0000; }\n";
      const s826ScssV = [...tokenFixPositionVerdicts(s826Scss, "a.scss", [{ line: 1, ruleId: "dsaf/hardcoded-color", tokenFix: { literal: "#ff0000" } }]).values()][0];
      assert.equal(s826ScssV?.safe, true, "S8-26: selector #{...} interpolation must be ignored when pinpointing same-line #ff0000");
      assert.equal(s826ScssV.start, s826Scss.lastIndexOf("#ff0000"));

      // Round 9 Audit Fixes: S9-09 (<style> attribute tokenization) & S9-17 (splitCssTopLevelSpaces quotes/escapes)
      // S9-09: quoted attr containing 'lang=less' / 'lang=scss' must not shadow real lang or default css
      assert.deepEqual(
        tokenFixStyleRegions('<style data-note="from lang=less" lang="css">\n.a { color: #ff0000; }\n</style>\n', "C.vue").regions.map((r) => r.dialect),
        ["css"],
        'S9-09: <style data-note="from lang=less" lang="css"> must select css dialect'
      );
      assert.deepEqual(
        tokenFixStyleRegions('<style data-note="from lang=scss">\n.a { color: #ff0000; }\n</style>\n', "C.vue").regions.map((r) => r.dialect),
        ["css"],
        'S9-09: <style data-note="from lang=scss"> must default to css dialect'
      );
      assert.deepEqual(
        tokenFixStyleRegions("<style data-note='from lang=less' lang=scss>\n.a { // #111111\n  color: #ff0000;\n}\n</style>\n", "C.vue").regions.map((r) => r.dialect),
        ["scss"],
        "S9-09 control: real unquoted lang=scss after single-quoted data-note still selects scss"
      );
      assert.deepEqual(
        tokenFixStyleRegions('<style data-note="from lang=css" lang="less">\n.a { color: #ff0000; }\n</style>\n', "C.vue").regions,
        [],
        "S9-09 control: real lang=less still skipped by tokenFixStyleRegions"
      );

      // S9-17: splitCssTopLevelSpaces tracks quotes and CSS backslash escapes
      assert.deepEqual(
        splitCssTopLevelSpaces('200ms "my (anim" ease'),
        ["200ms", '"my (anim"', "ease"],
        'S9-17: unclosed "(" inside quotes must not swallow trailing space split'
      );
      assert.deepEqual(
        splitCssTopLevelSpaces("a\\ b c"),
        ["a\\ b", "c"],
        "S9-17: escaped space '\\ ' must stay part of the token"
      );
      assert.deepEqual(
        splitCssTopLevelSpaces('200ms "a\\"b(" linear'),
        ["200ms", '"a\\"b("', "linear"],
        "S9-17: escaped quote before '(' inside quotes keeps quote closed cleanly"
      );
      assert.deepEqual(
        splitCssTopLevelSpaces("a\\\r\n\\ b c"),
        ["a\\\r\n\\ b", "c"],
        "S9-17: CRLF continuation escape + escaped space stays in first token"
      );
      assert.deepEqual(
        splitCssTopLevelSpaces("1px solid rgb(0 0 0 / 0.5)"),
        ["1px", "solid", "rgb(0 0 0 / 0.5)"],
        "S9-17 control: unquoted parens still group function args"
      );
      assert.deepEqual(
        splitCssTopLevelSpaces("a\\\\ b"),
        ["a\\\\", "b"],
        "S9-17 control: escaped backslash before real space still splits"
      );
      const s917Dir = join(r8Dir, "s917-anim-census");
      mkdirSync(s917Dir, { recursive: true });
      writeFileSync(join(s917Dir, "anim.css"), '.a { animation: 200ms "my (anim" ease; }\n');
      const s917Res = scanTarget(s917Dir);
      const s917Cc = s917Res.drift.cssCensus;
      assert.ok(
        s917Cc.uniqueDurations?.values?.includes("200ms") &&
          s917Cc.uniqueTimingFunctions?.values?.includes("ease"),
        `S9-17: animation shorthand with quoted '(' must still extract duration & timing function: ${JSON.stringify(s917Cc)}`
      );

      // Round 10 Audit Fixes: S10-08, S10-18, S10-19
      // S10-08: tokenFixPositionVerdicts stays O(N log N) on 16k single-line & multi-line unique hexes + binary-search ignored spans
      const s1008Hexes = Array.from({ length: 16000 }, (_, i) => `#${(0x100000 + i).toString(16)}`);
      const s1008SingleCss = `${s1008Hexes.map((h) => `.a { color: ${h}; }`).join(" ")}\n`;
      const s1008SingleFindings = s1008Hexes.map((h) => ({ line: 1, ruleId: "dsaf/hardcoded-color", tokenFix: { literal: h } }));
      const tS1008Single = performance.now();
      const s1008SingleVerdicts = tokenFixPositionVerdicts(s1008SingleCss, "single.css", s1008SingleFindings);
      assert.ok(performance.now() - tS1008Single < budgetMs(5000), "S10-08 perf: 16k single-line unique hexes must finish <= 5000ms");
      assert.equal(s1008SingleVerdicts.size, 16000);
      for (let i = 0; i < s1008SingleFindings.length; i += 997) {
        const f = s1008SingleFindings[i];
        const v = s1008SingleVerdicts.get(f);
        assert.equal(v?.safe, true, `S10-08 single-line verdict[${i}] must be safe`);
        assert.equal(s1008SingleCss.slice(v.start, v.end), f.tokenFix.literal);
      }

      const s1008MultiCss = `\n${s1008Hexes.map((h) => `.a { color: ${h}; }`).join("\n")}\n`;
      const s1008MultiFindings = s1008Hexes.map((h, i) => ({ line: i + 2, ruleId: "dsaf/hardcoded-color", tokenFix: { literal: h } }));
      const tS1008Multi = performance.now();
      const s1008MultiVerdicts = tokenFixPositionVerdicts(s1008MultiCss, "multi.css", s1008MultiFindings);
      assert.ok(performance.now() - tS1008Multi < budgetMs(5000), "S10-08 perf: 16k multi-line unique hexes must finish <= 5000ms");
      assert.equal(s1008MultiVerdicts.size, 16000);
      for (let i = 0; i < s1008MultiFindings.length; i += 997) {
        const f = s1008MultiFindings[i];
        const v = s1008MultiVerdicts.get(f);
        assert.equal(v?.safe, true, `S10-08 multi-line verdict[${i}] must be safe`);
        assert.equal(s1008MultiCss.slice(v.start, v.end), f.tokenFix.literal);
      }

      const s1008IgnoredCss = [
        '.a { /* #ff0000 */ content: "#ff0000"; background: url(#ff0000); color: #ff0000; }',
        '.b { --tok: #00aa00; /* #00aa00 */ }',
        '.c { color: #112233; border-color: red; outline-color: rgb(1, 2, 3); /* #112233 red rgb(1, 2, 3) */ }',
      ].join("\n");
      const s1008IgnF1 = { line: 1, ruleId: "dsaf/hardcoded-color", tokenFix: { literal: "#ff0000" } };
      const s1008IgnF2 = { line: 2, ruleId: "dsaf/hardcoded-color", tokenFix: { literal: "#00aa00" } };
      const s1008MixF1 = { line: 3, ruleId: "dsaf/hardcoded-color", tokenFix: { literal: "#112233" } };
      const s1008MixF2 = { line: 3, ruleId: "dsaf/named-color", tokenFix: { literal: "red" } };
      const s1008MixF3 = { line: 3, ruleId: "dsaf/hardcoded-color", tokenFix: { literal: "rgb(1, 2, 3)" } };
      const s1008IgnVerdicts = tokenFixPositionVerdicts(s1008IgnoredCss, "ign.css", [s1008IgnF1, s1008IgnF2, s1008MixF1, s1008MixF2, s1008MixF3]);
      assert.equal(s1008IgnVerdicts.get(s1008IgnF1)?.safe, true, "S10-08 control: ignored spans skipped via binary search leaving real #ff0000");
      assert.equal(s1008IgnVerdicts.get(s1008IgnF1)?.start, s1008IgnoredCss.indexOf("color: #ff0000") + 7);
      assert.equal(s1008IgnVerdicts.get(s1008IgnF2)?.safe, false, "S10-08 control: #00aa00 only in ignored spans must not pinpoint");
      assert.equal(s1008IgnVerdicts.get(s1008MixF1)?.safe, true, "S10-08 control: pre-indexed hex on multi-literal line");
      assert.equal(s1008IgnVerdicts.get(s1008MixF2)?.safe, true, "S10-08 control: pre-indexed named color on multi-literal line");
      assert.equal(s1008IgnVerdicts.get(s1008MixF3)?.safe, true, "S10-08 control: pre-indexed function color on multi-literal line");

      // S10-18: extractStyleOpenTagLang respects markupOpts.braceExprs / mustacheExprs so balanced {...} does not break on >
      assert.deepEqual(
        tokenFixStyleRegions('<style data-x={a > b} lang="less">\n.a { color: #ff0000; }\n</style>\n', "D.svelte").regions,
        [],
        "S10-18: Svelte <style data-x={a > b} lang=\"less\"> must detect lang=less and skip editing"
      );
      const s1018ScssSvelte = '<style data-x={a > b} lang="scss">\n.a { // #111111\n  color: #ff0000;\n}\n</style>\n';
      assert.deepEqual(
        tokenFixStyleRegions(s1018ScssSvelte, "D.svelte").regions.map((r) => r.dialect),
        ["scss"],
        "S10-18: Svelte <style data-x={a > b} lang=\"scss\"> must detect scss dialect"
      );
      const s1018ScssV = [...tokenFixPositionVerdicts(s1018ScssSvelte, "D.svelte", [{ line: 3, ruleId: "dsaf/hardcoded-color", tokenFix: { literal: "#ff0000" } }]).values()][0];
      assert.equal(s1018ScssV?.safe, true, "S10-18: SCSS line comments skipped in Svelte <style data-x={a > b} lang=\"scss\">");
      assert.deepEqual(
        tokenFixStyleRegions('<style data-x={fn("a > b", \'}\')} lang="less">\n.a { color: #ff0000; }\n</style>\n', "D.svelte").regions,
        [],
        "S10-18: quotes inside brace expr must not prematurely close {...}"
      );
      assert.deepEqual(
        tokenFixStyleRegions('<style {...props} lang="scss">\n.a { color: #ff0000; }\n</style>\n', "D.svelte").regions.map((r) => r.dialect),
        ["scss"],
        "S10-18: spread {...props} before lang=\"scss\" still detects scss"
      );
      assert.deepEqual(
        tokenFixStyleRegions('<style data-x={{a > b}} lang="less">\n.a { color: #ff0000; }\n</style>\n', "D.vue").regions,
        [],
        "S10-18: Vue mustache data-x={{a > b}} before lang=\"less\" detects less"
      );
      assert.deepEqual(
        tokenFixStyleRegions('<style data-x={a > b}>\n.a { color: #ff0000; }\n</style>\n', "D.svelte").regions.map((r) => r.dialect),
        ["css"],
        "S10-18 control: Svelte <style data-x={a > b}> without lang defaults to css"
      );

      // S10-19: splitCssTopLevel & splitCssTopLevelSpaces skip CSS /* ... */ comments while preserving quote/backslash state
      assert.deepEqual(
        splitCssTopLevelSpaces("200ms /* ( */ ease"),
        ["200ms", "ease"],
        "S10-19: splitCssTopLevelSpaces skips /* ( */ comment outside quotes"
      );
      assert.deepEqual(
        splitCssTopLevelSpaces("200ms/* ( */ease"),
        ["200ms", "ease"],
        "S10-19: adjacent /* ( */ acts as token delimiter"
      );
      assert.deepEqual(
        splitCssTopLevelSpaces('200ms "/* not ( */" ease'),
        ["200ms", '"/* not ( */"', "ease"],
        "S10-19 control: /* inside quotes is preserved"
      );
      assert.deepEqual(
        splitCssTopLevelSpaces("a\\\\/* ( */b c"),
        ["a\\\\", "b", "c"],
        "S10-19: escaped backslash before real /* comment still skips comment"
      );
      assert.deepEqual(
        splitCssTopLevelSpaces("a\\/* b c"),
        ["a\\/*", "b", "c"],
        "S10-19 control: escaped slash \\/ before * is not a comment"
      );
      assert.deepEqual(
        splitCssTopLevelSpaces("a\\/* ( ) b"),
        ["a\\/*", "( )", "b"],
        "S10-19 control: parens after escaped \\/* still balance normally"
      );
      assert.deepEqual(
        splitCssTopLevel("rgb(255 /* ) */, /* , */ 0), blue /* , */", ","),
        ["rgb(255 /* ) */, /* , */ 0)", "blue /* , */"],
        "S10-19: splitCssTopLevel skips , and ) inside CSS comments"
      );
      assert.deepEqual(
        splitCssTopLevel('a "/* , */" , b\\/*,c', ","),
        ['a "/* , */"', "b\\/*", "c"],
        "S10-19 control: splitCssTopLevel respects quotes and escaped slashes"
      );
      assert.deepEqual(
        parseCssColorToSpaceColor("rgb(255 /* ( */ 0 0)"),
        { cs: "srgb", comps: [1, 0, 0], alpha: 1 },
        "S10-19: parseCssColorToSpaceColor('rgb(255 /* ( */ 0 0)') succeeds"
      );
      assert.deepEqual(
        parseCssColorToSpaceColor("rgb(255/*c*/0 0 / /* ) */ 0.5)"),
        { cs: "srgb", comps: [1, 0, 0], alpha: 0.5 },
        "S10-19: parseCssColorToSpaceColor skips comments across channels and alpha"
      );
      const s1019Mix = parseCssColorToSpaceColor("color-mix(in /* ) */ srgb, rgb(255 /* ( */ 0 0) /* , */ 50%, blue)");
      assert.ok(s1019Mix && s1019Mix.cs === "srgb" && Math.abs(s1019Mix.comps[0] - 0.5) < 1e-6 && Math.abs(s1019Mix.comps[2] - 0.5) < 1e-6, "S10-19: color-mix with comments succeeds");
      assert.equal(
        parseCssColorToSpaceColor("rgb(255 /* ( */ 0 0"),
        null,
        "S10-19 control: genuinely unclosed rgb() with comment still returns null"
      );
      assert.deepEqual(
        parseCssColorToSpaceColor("rgb(255 0 0)"),
        { cs: "srgb", comps: [1, 0, 0], alpha: 1 },
        "S10-19 control: clean rgb(255 0 0) still succeeds"
      );

      // Round 11 Audit Fixes: S11-12, S11-13, S11-14, S11-19, S11-20, S11-21
      // S11-12: skipBraceExprInTag delegates regex scanning to skipJsRegexInExpr with EOF failure cache
      assert.deepEqual(
        tokenFixStyleRegions('<style data-x={typeof /}/} lang="less">\n.a { color: #ff0000; }\n</style>\n', "S1112.svelte").regions,
        [],
        "S11-12: typeof /}/ in Svelte brace expr must not close {...} before lang='less'"
      );
      assert.deepEqual(
        tokenFixStyleRegions('<style data-x={typeof /}/} lang="scss">\n.a { // #111111\n  color: #ff0000;\n}\n</style>\n', "S1112b.svelte").regions.map((r) => r.dialect),
        ["scss"],
        "S11-12: typeof /}/ before lang='scss' detects scss dialect"
      );
      assert.deepEqual(
        tokenFixStyleRegions('<style data-x={{typeof /}/}} lang="less">\n.a { color: #ff0000; }\n</style>\n', "S1112c.vue").regions,
        [],
        "S11-12: typeof /}/ in Vue mustache {{...}} before lang='less' skips editing"
      );
      const tS1112Perf = performance.now();
      const s1112PerfSrc = `<style data-x={${"= /[".repeat(8000)}} lang="less">\n.a { color: #ff0000; }\n</style>\n`;
      assert.deepEqual(
        tokenFixStyleRegions(s1112PerfSrc, "S1112Perf.svelte").regions,
        [],
        "S11-12 perf: 8k unclosed = /[ in brace expr still parses lang='less'"
      );
      assert.ok(performance.now() - tS1112Perf < budgetMs(5000), "S11-12 perf: 8k = /[ in skipBraceExprInTag must run <= 5000ms");
      assert.deepEqual(
        tokenFixStyleRegions('<style data-x={typeof /}/} lang="css">\n.a { color: #ff0000; }\n</style>\n', "S1112Ctrl.svelte").regions.map((r) => r.dialect),
        ["css"],
        "S11-12 control: valid lang='css' after typeof /}/ keeps css region"
      );

      // S11-13: findBalancedCssParenEndSkippingComments in collectRefsWithModeHints & selectLightDarkBranches
      const s1113Tree = {
        light: {
          bg: { $type: "color", $value: "#ffffff" },
          onlyL: { $type: "color", $value: "#111827" },
          mutedL: { $type: "color", $value: "#e5e7eb" },
        },
        dark: {
          bg: { $type: "color", $value: "#0b0f19" },
          onlyD: { $type: "color", $value: "#f8fafc" },
          mutedD: { $type: "color", $value: "#1f2937" },
        },
        surface: {
          card: {
            $type: "color",
            $value: "color-mix(in srgb, light-dark(/* ( */ {onlyL}, /* ) */ {onlyD}) 100%, {bg})",
          },
          text: {
            primary: {
              $type: "color",
              $value: "color-mix(in srgb, light-dark(/* ( */ #111827, #f8fafc) 100%, #000000)",
            },
            muted: {
              $type: "color",
              $value: "color-mix(in srgb, light-dark(/* ( */ {mutedL}, /* ) */ {mutedD}) 100%, {bg})",
            },
          },
        },
      };
      const s1113Val = validateDtcgTokens(s1113Tree);
      assert.equal(s1113Val.blockingIssues.length, 0, `S11-13: validateDtcgTokens must resolve inline light-dark(/* ( */ ...): ${JSON.stringify(s1113Val.blockingIssues)}`);
      const s1113Contrast = analyzeDtcgModesAndContrast({
        light: { surface: { default: { $type: "color", $value: "#ffffff" } } },
        dark: { surface: { default: { $type: "color", $value: "#0b0f19" } } },
        text: {
          primary: { $type: "color", $value: "color-mix(in srgb, light-dark(/* ( */ #111827, #f8fafc) 100%, #000000)" },
          muted: { $type: "color", $value: "color-mix(in srgb, light-dark(/* ( */ #e5e7eb, #1f2937) 100%, #000000)" },
        },
      });
      assert.ok(s1113Contrast.contrast.pairsEvaluated >= 4, "S11-13: analyzeDtcgModesAndContrast evaluates pairs with inline light-dark(/* ( */ ...)");
      assert.equal(s1113Contrast.contrast.wcagFailures, 2, "S11-13: low-contrast inline light-dark(/* ( */ ...) fails WCAG in both modes");
      const s1113Exported = JSON.parse(exportDtcgTokens(s1113Tree, "dtcg"));
      assert.equal(
        s1113Exported.surface.card.$extensions.mode.light,
        "color-mix(in srgb, /* ( */ #111827 100%, #ffffff)",
        "S11-13: exportDtcgTokens selects light branch for inline light-dark(/* ( */ ...)"
      );
      assert.equal(
        s1113Exported.surface.card.$extensions.mode.dark,
        "color-mix(in srgb, /* ) */ #f8fafc 100%, #0b0f19)",
        "S11-13: exportDtcgTokens selects dark branch for inline light-dark(/* ( */ ...)"
      );
      const s1113CleanVal = validateDtcgTokens({
        light: { bg: { $type: "color", $value: "#ffffff" } },
        dark: { bg: { $type: "color", $value: "#0b0f19" } },
        text: { primary: { $type: "color", $value: "color-mix(in srgb, light-dark(#111827, #f8fafc) 100%, {bg})" } },
      });
      assert.equal(s1113CleanVal.blockingIssues.length, 0, "S11-13 control: clean inline light-dark() validates cleanly");
      assert.throws(
        () => exportDtcgTokens({ bad: { $type: "color", $value: "color-mix(in srgb, light-dark(/* ( */ #fff, #000 50%, #000)" } }, "dtcg"),
        /Invalid inline light-dark/,
        "S11-13 control: genuinely unclosed inline light-dark() still fails export"
      );

      // S11-14 (audit-tokens): evalCssNumericExpr skips /* ... */ comments
      assert.equal(evalCssNumericExpr("calc(10 /* ( */ + 20)"), 30, "S11-14: evalCssNumericExpr skips /* ( */ in calc()");
      assert.equal(evalCssNumericExpr("/* lead */ 0.5 /* tail */"), 0.5, "S11-14: evalCssNumericExpr skips leading/trailing comments");
      assert.equal(evalCssNumericExpr("50% /* half */", 1), 0.5, "S11-14: evalCssNumericExpr handles percentage with trailing comment");
      assert.deepEqual(
        parseCssColorToSpaceColor("rgb(255 0 0 / calc(1 /* c */ / 2))"),
        { cs: "srgb", comps: [1, 0, 0], alpha: 0.5 },
        "S11-14: calc() with comment inside color alpha resolves to 0.5"
      );
      assert.equal(evalCssNumericExpr("calc(10 + 20)"), 30, "S11-14 control: clean calc() returns 30");
      assert.equal(evalCssNumericExpr("50 /* split */ %", 1), null, "S11-14 control: comment separating number and % stays invalid");

      // S11-19: multi-line functional color literals in tokenFixLiteral & tokenFixPositionVerdicts
      const s1119MultiLit = "rgb(\n    10,\n    20,\n    30\n  )";
      assert.equal(
        tokenFixLiteral({ message: `Hardcoded functional color \`${s1119MultiLit}\` outside token definitions.` }),
        s1119MultiLit,
        "S11-19: tokenFixLiteral extracts multi-line functional color literal"
      );
      const s1119Dir = join(r8Dir, "s1119-multiline-color");
      mkdirSync(s1119Dir, { recursive: true });
      const s1119CssPath = join(s1119Dir, "btn.css");
      const s1119Css = [
        ":root { --brand: #0a141e; }",
        ".a {",
        "  color: rgb(",
        "    10,",
        "    20,",
        "    30",
        "  );",
        "  border-color: var(--brand, rgb(",
        "    10,",
        "    20,",
        "    30",
        "  ));",
        "}",
        "",
      ].join("\n");
      writeFileSync(s1119CssPath, s1119Css);
      const s1119Scan = scanTarget(s1119Dir);
      const s1119ColorFindings = s1119Scan.ciFindings.active.filter((f) => f.ruleId === "dsaf/hardcoded-color");
      assert.equal(s1119ColorFindings.length, 1, "S11-19: scanTarget finds the one non-var-fallback multi-line rgb() literal");
      assert.equal(s1119ColorFindings[0].tokenFix?.safe, true, `S11-19: multi-line literal tokenFix must be safe: ${JSON.stringify(s1119ColorFindings[0].tokenFix)}`);
      assert.equal(s1119ColorFindings[0].tokenFix?.replacement, "var(--brand)");
      const s1119Plan = buildTokenFixEdits(s1119Css, s1119CssPath, s1119ColorFindings);
      assert.equal(s1119Plan.edits.length, 1, "S11-19: buildTokenFixEdits emits 1 edit for multi-line rgb()");
      assert.equal(s1119Css.slice(s1119Plan.edits[0].start, s1119Plan.edits[0].end), s1119MultiLit);
      const s1119MsgOnlyF = {
        line: 3,
        ruleId: "dsaf/hardcoded-color",
        message: `Hardcoded functional color \`${s1119MultiLit}\` outside token definitions.`,
      };
      const s1119DirectV = tokenFixPositionVerdicts(s1119Css, s1119CssPath, [
        s1119MsgOnlyF,
        { line: 8, ruleId: "dsaf/hardcoded-color", message: `Hardcoded functional color \`${s1119MultiLit}\` outside token definitions.` },
      ]);
      assert.equal(s1119DirectV.get(s1119MsgOnlyF)?.safe, true, "S11-19: tokenFixPositionVerdicts pinpoints multi-line literal without tokenFix.literal");
      assert.equal(s1119Css.slice(s1119DirectV.get(s1119MsgOnlyF).start, s1119DirectV.get(s1119MsgOnlyF).end), s1119MultiLit);
      const s1119FbFinding = [...s1119DirectV.entries()].find(([f]) => f.line === 8)?.[1];
      assert.equal(s1119FbFinding?.safe, false, "S11-19 control: multi-line literal inside var() fallback stays rejected");
      assert.match(s1119FbFinding?.reason || "", /fallback of var\(\)/);

      // S11-20: dtcgColorValueProblem strips CSS comments before checking ranges
      assert.match(
        dtcgColorValueProblem("rgb(255 0 0 / /* c */ 2)") || "",
        /alpha 2 is outside 0-1/,
        "S11-20: rgb(255 0 0 / /* c */ 2) reports out-of-range alpha"
      );
      assert.match(
        dtcgColorValueProblem("rgb(255 /* ( */ 0 0 / 2)") || "",
        /alpha 2 is outside 0-1/,
        "S11-20: comment containing ( inside rgb() still reports out-of-range alpha"
      );
      assert.match(
        dtcgColorValueProblem("rgb(255 /* c */ 300 0)") || "",
        /channel 300 is outside 0-255/,
        "S11-20: rgb(255 /* c */ 300 0) reports out-of-range channel"
      );
      assert.equal(
        dtcgColorValueProblem("rgb(255 0 0 / /* c */ 0.5)"),
        null,
        "S11-20 control: in-range alpha after CSS comment returns null"
      );

      // S11-21: splitCssTopLevel truncates final slice before unclosed /*
      assert.deepEqual(
        splitCssTopLevel("a, b /* unclosed", ","),
        ["a", "b"],
        "S11-21: splitCssTopLevel truncates before unclosed /*"
      );
      assert.deepEqual(
        splitCssTopLevel("a /* unclosed", ","),
        ["a"],
        "S11-21: splitCssTopLevel truncates single item before unclosed /*"
      );
      assert.deepEqual(
        splitCssTopLevel("/* unclosed", ","),
        [""],
        "S11-21: splitCssTopLevel truncates leading unclosed /*"
      );
      assert.deepEqual(
        splitCssTopLevel("a, b /* closed */", ","),
        ["a", "b /* closed */"],
        "S11-21 control: closed comment stays in slice"
      );
      assert.deepEqual(
        splitCssTopLevel('a, "b /* unclosed"', ","),
        ["a", '"b /* unclosed"'],
        "S11-21 control: /* inside quotes is preserved"
      );

      // Round 12 Audit Fixes: S12-08, S12-09, S12-10, S12-17, C12-08
      // S12-08: lib/css-core.mjs findBalancedCssParenEnd and replaceCssVarCallsWithTokenMarker skip unquoted /* ... */ comments
      assert.equal(
        findBalancedCssParenEnd("var(--bg, /* ) */ #ff0000)", 3),
        25,
        "S12-08: findBalancedCssParenEnd skips ) inside CSS comment"
      );
      assert.equal(
        findBalancedCssParenEnd("var(--bg, /* ( */ #ff0000)", 3),
        25,
        "S12-08: findBalancedCssParenEnd skips ( inside CSS comment"
      );
      assert.equal(
        findBalancedCssParenEnd('var(--bg, "/* ) */" #ff0000)', 3),
        27,
        "S12-08 control: quoted comment-like string keeps quote balancing"
      );
      assert.equal(
        findBalancedCssParenEnd("var(--bg, /* unclosed )", 3),
        -1,
        "S12-08 control: unclosed /* skips to EOF and returns -1"
      );
      assert.deepEqual(
        replaceCssVarCallsWithTokenMarker("var(--bg, /* ) */ #ff0000)"),
        { masked: " __TOKEN__ ", hasVar: true },
        "S12-08: replaceCssVarCallsWithTokenMarker skips /* ) */ comment inside var()"
      );
      assert.deepEqual(
        replaceCssVarCallsWithTokenMarker('var(--bg, /* " */ #ff0000)'),
        { masked: " __TOKEN__ ", hasVar: true },
        "S12-08: unclosed quote inside CSS comment does not trigger quote mode"
      );
      assert.deepEqual(
        replaceCssVarCallsWithTokenMarker("var(--bg, /* var(--inner) */ #ff0000)"),
        { masked: " __TOKEN__ ", hasVar: true },
        "S12-08: inner var() inside comment does not mask independently"
      );
      assert.deepEqual(
        replaceCssVarCallsWithTokenMarker("var(--bg, /* unclosed )"),
        { masked: "var(--bg, /* unclosed )", hasVar: false },
        "S12-08 control: unclosed /* comment in var() skips to EOF without false close"
      );
      assert.deepEqual(
        replaceCssVarCallsWithTokenMarker("var(--a) /* unclosed var(--b)"),
        { masked: " __TOKEN__  /* unclosed var(--b)", hasVar: true },
        "S12-08 control: balanced var() before unclosed /* remains masked"
      );
      const s1208Dir = join(r8Dir, "s1208-var-comment");
      mkdirSync(s1208Dir, { recursive: true });
      writeFileSync(
        join(s1208Dir, "Card.tsx"),
        [
          'export const Ok = () => <div style={{ background: "var(--bg, /* ) */ #ff0000)" }} />;',
          'export const Bad = () => <div style={{ background: "var(--bg, #111111) #ff0000" }} />;',
        ].join("\n") + "\n"
      );
      const s1208Scan = scanTarget(s1208Dir);
      const s1208Colors = s1208Scan.ciFindings.active.filter((f) => f.ruleId === "dsaf/hardcoded-color");
      assert.equal(s1208Colors.length, 1, "S12-08: only non-var-fallback #ff0000 on line 2 reports hardcoded-color");
      assert.equal(s1208Colors[0].line, 2, "S12-08: line 1 var(--bg, /* ) */ #ff0000) is fully masked");

      // S12-09: extractSpacingValueBranches opt-in unwrapQuotedStrings unwraps JS quotes before stripCssVarsAndFallbacks
      assert.equal(
        extractSpacingValueBranches('"var(--pad, 13px)"'),
        '"var(--pad, 13px)"',
        "S12-09 control: default extractSpacingValueBranches preserves quotes for direct callers"
      );
      assert.equal(
        extractSpacingValueBranches('cond ? "var(--pad, 13px)" : \'8px\'', { unwrapQuotedStrings: true }),
        "var(--pad, 13px) 8px",
        "S12-09: unwrapQuotedStrings unwraps single and double quoted string leaves"
      );
      const s1209Dir = join(r8Dir, "s1209-spacing-var");
      mkdirSync(s1209Dir, { recursive: true });
      writeFileSync(
        join(s1209Dir, "Comp.tsx"),
        [
          "export const Comp = ({ ok }: { ok: boolean }) => (",
          '  <div style={{ padding: "var(--pad, 13px)", margin: ok ? "var(--m, 15px)" : "8px" }} />',
          ");",
          'export const StyledOk = styled.div`padding: ${p => p.ok ? "var(--pad, 13px)" : "8px"};`;',
          'export const Drift = ({ ok }: { ok: boolean }) => <div style={{ padding: ok ? "var(--pad, 8px)" : "13px" }} />;',
          'export const StyledDrift = styled.div`padding: ${p => p.ok ? "var(--pad, 8px)" : "13px"};`;',
        ].join("\n") + "\n"
      );
      writeFileSync(
        join(s1209Dir, "Comp.svelte"),
        [
          "<script>export let ok = true;</script>",
          '<div style:padding={ok ? "var(--pad, 13px)" : "8px"} />',
          '<div style="margin: {ok ? \'var(--m, 15px)\' : \'8px\'}" />',
          '<span style:padding={ok ? "var(--pad, 8px)" : "13px"} />',
        ].join("\n") + "\n"
      );
      const s1209Scan = scanTarget(s1209Dir);
      const s1209Spacing = s1209Scan.ciFindings.active.filter((f) => f.ruleId === "dsaf/off-grid-spacing");
      assert.deepEqual(
        s1209Spacing.map((f) => `${f.file}:${f.line}`).sort(),
        ["Comp.svelte:4", "Comp.tsx:5", "Comp.tsx:6"],
        `S12-09: var(--tok, 13px/15px) in quoted/ternary/Svelte branches must be masked while real 13px controls still trigger: ${JSON.stringify(s1209Spacing)}`
      );

      // S12-10: token-fix.mjs skipBraceExprInTag uses isCtrlParenAt across long comments and member calls
      assert.deepEqual(
        tokenFixStyleRegions(
          '<style data-x={if /* long comment > 24 chars */ (cond) /}/} lang="less">\n.a { color: #ff0000; }\n</style>\n',
          "S1210.svelte"
        ).regions,
        [],
        "S12-10: if /* long comment */ (cond) /}/ must recognize regex and parse lang='less'"
      );
      assert.deepEqual(
        tokenFixStyleRegions(
          '<style data-x={if /* long comment > 24 chars */ (cond) /}/} lang="scss">\n.a { // #111111\n  color: #ff0000;\n}\n</style>\n',
          "S1210b.svelte"
        ).regions.map((r) => r.dialect),
        ["scss"],
        "S12-10: if /* long comment */ (cond) /}/ detects scss dialect"
      );
      assert.deepEqual(
        tokenFixStyleRegions(
          '<style data-x={obj.if /* long comment > 24 chars */ (a) / 2 + /* } */ 1} lang="less">\n.a { color: #ff0000; }\n</style>\n',
          "S1210Ctrl.svelte"
        ).regions,
        [],
        "S12-10 control: member obj.if /* long comment */ (a) / 2 stays division so /* } */ comment is skipped and lang='less' parses"
      );

      // S12-17: audit-tokens.mjs maskJsRegexLiteralsPreservingLines & JS spacing parsers use isCtrlParenAt across >16-char comments
      const s1217TwReg = [
        "if /* comment longer than 16 chars */ (cond) /'/.test(x);",
        'export default { theme: { spacing: { md: "16px" } } };',
      ].join("\n");
      assert.deepEqual(
        tailwindConfigScales(s1217TwReg, "tailwind.config.js").spacing.map((s) => s.px),
        [16],
        "S12-17: maskJsRegexLiteralsPreservingLines masks regex /'/ after if /* >16 */ (cond)"
      );
      const s1217TwCtrl =
        'const a = obj.if /* comment longer than 16 chars */ (cond) / 2; export default { theme: { spacing: { md: "16px" } } }; const b = 4 / 2;';
      assert.deepEqual(
        tailwindConfigScales(s1217TwCtrl, "tailwind.config.js").spacing.map((s) => s.px),
        [16],
        "S12-17 control: maskJsRegexLiteralsPreservingLines treats obj.if /* >16 */ (cond) / 2 as division"
      );
      assert.equal(
        extractSpacingValueBranches(
          '() => { if /* comment longer than 16 chars */ (cond) /\'/.test(b); return cond ? "13px" : "8px"; }',
          { unwrapQuotedStrings: true }
        ),
        "13px 8px",
        "S12-17: extractSpacingValueBranches arrow block masks regex /'/ after if /* >16 */ (cond)"
      );
      assert.equal(
        extractSpacingValueBranches(
          'cond ? (() => { if /* comment longer than 16 chars */ (cond) /\'/.test(b); return "13px"; })() : "8px"',
          { unwrapQuotedStrings: true }
        ).endsWith(" 8px"),
        true,
        "S12-17: extractSpacingValueBranches ternary masks regex /'/ after if /* >16 */ (cond)"
      );
      const s1217Dir = join(r8Dir, "s1217-ctrl-paren");
      mkdirSync(s1217Dir, { recursive: true });
      writeFileSync(
        join(s1217Dir, "Spacing.tsx"),
        [
          "export const S = ({ cond, obj, b }: any) => (",
          '  <div style={{ padding: cond ? ((x) => { if /* comment longer than 16 chars */ (x) /\'/.test(b); return 0; })(cond) || "13px" : "8px" }} />',
          ");",
          "export const C = ({ cond, obj }: any) => (",
          '  <div style={{ margin: obj.if /* comment longer than 16 chars */ (cond) / 2 || "15px" || 1 / 2 }} />',
          ");",
        ].join("\n") + "\n"
      );
      writeFileSync(
        join(s1217Dir, "Inline.svelte"),
        [
          "<script>export let cond = true; export let b = '';</script>",
          '<div style="padding: {cond ? (() => { if /* comment longer than 16 chars */ (cond) /\'/.test(b); return \'13px\'; })() : \'8px\'}" />',
        ].join("\n") + "\n"
      );
      const s1217Scan = scanTarget(s1217Dir);
      const s1217Sp = s1217Scan.ciFindings.active.filter((f) => f.ruleId === "dsaf/off-grid-spacing");
      assert.deepEqual(
        s1217Sp.map((f) => `${f.file}:${f.line}`).sort(),
        ["Inline.svelte:2", "Spacing.tsx:2", "Spacing.tsx:5"],
        `S12-17: JS spacing parsers handle regex after if /* >16 */ (cond) and division after obj.if /* >16 */ (cond): ${JSON.stringify(s1217Sp)}`
      );

      // C12-08: locked maxFileSize unset skips DSAF_MAX_FILE_BYTES fallback in both single-threaded and --jobs > 1 workers
      const c1208Dir = join(r8Dir, "c1208-locked-maxsize");
      mkdirSync(c1208Dir, { recursive: true });
      writeFileSync(join(c1208Dir, "small.css"), ".a { color: #ff0000; }\n");
      writeFileSync(join(c1208Dir, "huge.css"), `.b { color: #00ff00; }\n${`/* ${"x".repeat(1_200_000)} */\n`.repeat(9)}`);
      const prevC1208Env = process.env.DSAF_MAX_FILE_BYTES;
      try {
        for (const envVal of ["10", "0"]) {
          process.env.DSAF_MAX_FILE_BYTES = envVal;
          for (const cfg of [{ locked: ["maxFileSize"] }, { locked: ["maxFileSize"], maxFileSize: null }]) {
            for (const jobs of [1, 2]) {
              const lockedRes = scanTarget(c1208Dir, { config: cfg, jobs });
              assert.equal(
                lockedRes.drift.hardcodedColorHits,
                1,
                `C12-08: locked unset maxFileSize (maxFileSize=${String(cfg.maxFileSize)}) with jobs=${jobs} must ignore DSAF_MAX_FILE_BYTES=${envVal} and keep 10MB default`
              );
            }
          }
        }
        process.env.DSAF_MAX_FILE_BYTES = "10";
        assert.equal(scanTarget(c1208Dir, { config: {}, jobs: 2 }).drift.hardcodedColorHits, 0, "C12-08 control: unlocked config honors DSAF_MAX_FILE_BYTES=10 in workers");
        process.env.DSAF_MAX_FILE_BYTES = "0";
        assert.equal(scanTarget(c1208Dir, { config: {}, jobs: 2 }).drift.hardcodedColorHits, 2, "C12-08 control: unlocked config honors DSAF_MAX_FILE_BYTES=0 in workers");
      } finally {
        if (prevC1208Env === undefined) delete process.env.DSAF_MAX_FILE_BYTES;
        else process.env.DSAF_MAX_FILE_BYTES = prevC1208Env;
      }
    }
  });

  section("r14-tokens-45", () => {
    // R14-tokens-45: a color outside sRGB is no exact match for the sRGB literal with the same clipped channels: they
    // differ on a wide-gamut screen. Two such colors are, when they are the same color.
    const matchOf = (token, literal) => {
      const dir = mkdtempSync(join(tmpdir(), "dsaf-r14-45-"));
      try {
        writeFileSync(join(dir, "a.css"), `:root { --t: ${token}; }\n.a { color: ${literal}; }\n`);
        const [f] = scanTarget(dir, { config: {} }).ciFindings.active.filter((x) => x.ruleId === "dsaf/hardcoded-color");
        return f.tokenFix?.match || f.scaleClass;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    for (const [token, literal, isExact] of [
      ["color(display-p3 1 0 0)", "#ff0000", false],
      ["#ff0000", "color(display-p3 1 0 0)", false],
      ["oklch(72.3% 0.219 149.579)", "#00c950", false],
      ["oklch(72.3% 0.219 149.579)", "oklch(72.3% 0.219 149.579)", true],
      ["oklch(55.4% 0.046 257.417)", "#62748e", true],
      ["rgb(255 0 0)", "#f00", true],
      ["oklch(100% 0 0)", "#fff", true],
    ]) {
      assert.equal(matchOf(token, literal) === "exact", isExact, `R14-tokens-45: ${token} and ${literal}`);
    }
  });

  section("r14-tokens-36", () => {
    // R14-tokens-36: a valid gradient, transition or dashed stroke exports as CSS text, not as JSON or as an error.
    const px = (value, unit = "px") => ({ value, unit });
    const dash = { dashArray: [px(2), px(4)], lineCap: "round" };
    const tree = {
      brand: { $type: "color", $value: "#0055cc" },
      ease: { $type: "cubicBezier", $value: [0.4, 0, 0.2, 1] },
      fade: { $type: "gradient", $value: [{ color: "{brand}", position: 0 }, { color: "#ffffff", position: 1.5 }] },
      move: { $type: "transition", $value: { duration: px(200, "ms"), delay: px(0, "ms"), timingFunction: "{ease}" } },
      dash: { $type: "strokeStyle", $value: dash },
      edge: { $type: "border", $value: { color: "{brand}", width: px(1), style: dash } },
    };
    const expected = { fade: "#0055cc 0%, #ffffff 100%", move: "200ms cubic-bezier(0.4, 0, 0.2, 1) 0ms", dash: "dashed", edge: "1px dashed #0055cc" };
    for (const format of ["css", "tailwind-v4", "ios-swift", "android-xml"]) {
      const out = exportDtcgTokens(tree, format);
      for (const text of Object.values(expected)) assert.ok(out.includes(text), `R14-tokens-36 (${format}): ${text} in ${out}`);
      assert.doesNotMatch(out, /"(?:position|duration|dashArray)/, `R14-tokens-36 (${format})`);
    }
    const unsafe = { fade: { $type: "gradient", $value: [{ color: "red; } a {", position: 0 }, { color: "#fff", position: 1 }] } };
    assert.throws(() => exportDtcgTokens(unsafe, "css"), /unsafe CSS delimiters/, "R14-tokens-36: control");
  });
  section("r14-checker-27", () => {
    // R14-checker-27: a waiver on a long line covers one declaration here too, and a finding has the column of its own (R14-gate-70).
    const dir = mkdtempSync(join(tmpdir(), "dsaf-r14-27-"));
    try {
      const config = { path: join(dir, "dsaf.config.json"), customRules: [{ id: "acme/no-z", level: "warn", message: "m", declaration: { property: "z-index" } }] };
      const cases = {
        "dsaf/named-color": ["color: red", "background: blue", "border-color: green"],
        "dsaf/off-grid-spacing": ["padding: 13px", "margin: 17px", "gap: 19px"],
        "dsaf/hardcoded-color": ["color: #ff0000", "color: #00ff00", "color: #0000ff"],
        "dsaf/important-override": ["left: 1px !important", "left: 2px !important", "left: 3px !important"],
        "acme/no-z": ["z-index: 9993", "z-index: 9999", "z-index: 10000"],
      };
      let census = null;
      const scan = (file, source) => {
        writeFileSync(join(dir, file), source);
        const { ciFindings, drift } = scanTarget(dir, { profile: "strict", config });
        rmSync(join(dir, file));
        census = drift.cssCensus;
        return ciFindings;
      };
      for (const [id, [a, b, c]] of Object.entries(cases)) {
        const line = `.card { display: block; position: relative; /* dsaf-ignore ${id} -- fixed by the brand contract */ ${a}; line-height: 1.5; } .b { ${b}; } .c { ${c}; }`;
        for (const [file, source] of [["a.css", line], ["a.vue", `<template><p>x</p></template>\n<style>${line}</style>\n`]]) {
          const found = scan(file, source);
          const count = (list) => list.filter((f) => f.ruleId === id).length;
          assert.deepEqual([count(found.active), count(found.waived)], [2, 1], `R14-checker-27 ${id} in ${file}`);
          const [lineText, all] = [source.split("\n").find((text) => text.includes(a)), [...found.active, ...found.waived].filter((f) => f.ruleId === id)];
          const isIn = (f, declaration) => f.column > lineText.indexOf(declaration) && f.column <= lineText.indexOf(declaration) + declaration.length;
          for (const declaration of [a, b, c]) assert.equal(all.filter((f) => isIn(f, declaration)).length, 1, `R14-gate-70 ${id} in ${file}: ${declaration}: ${JSON.stringify(all)}`);
          assert.ok(!JSON.stringify(census).includes('"column"'), `R14-checker-27 ${id} in ${file}: columns in the census`);
        }
      }
      const tags = [["{% if a %}", "{% endif %}"], ["{{#if a}}", "{{/if}}"], ["<?php if ($a) { ?>", "<?php } ?>"], ["<% if a %>", "<% end %>"], ["{{ if .A }}", "{{ end }}"]];
      for (const [open, close] of tags) {
        for (const style of [`${open}padding:13px${close}`, `${open}padding:13px;${close}`, `${open} padding:13px ${close}`, `padding:${open}13px${close}`]) {
          const { active } = scan("a.html", `<p style="${style}">x</p>`);
          assert.deepEqual(active.map((f) => f.ruleId), ["dsaf/off-grid-spacing"], `R14-checker-27 ${style}`);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      syncCustomRules(null);
    }
  });


  section("r14-tokens-70", () => {
    // R14-tokens-70: a number is a part of the name of a fill. Each text is legible on its own fill only, so a second
    // fill with another number must not fail, and with the colors the other way round the named pair must.
    const failing = (colors) => {
      const color = { $type: "color" };
      for (const [path, $value] of Object.entries(colors)) {
        let node = color;
        for (const key of path.split(".")) node = node[key] ??= {};
        node.$value = $value;
      }
      return analyzeDtcgModesAndContrast({ color }).contrast.failingPairs.map((p) => `${p.fg} on ${p.bg}`.replaceAll("color.", "")).sort();
    };
    const [dark, light, onDark, onLight] = ["#0033aa", "#ffe08a", "#ffffff", "#3d2c00"];
    for (const [text1, fill1, text2, fill2] of [
      ["accent-1-foreground", "accent-1", "accent-2-foreground", "accent-2"],
      ["on-accent-1", "accent-1-bg", "on-accent-2", "accent-2"],
      ["on-surface-3", "surface-3", "on-surface-1", "surface-1"],
      ["accent.1.text", "accent.1.bg", "accent.2.text", "accent.2.bg"],
      ["group.1.card.text", "group.1.card.bg", "group.2.card.text", "group.2.card.bg"],
      ["theme1.card.text", "theme1.card.bg", "theme2.card.text", "theme2.card.bg"],
      ["chart.1-foreground", "chart.1", "chart.2-foreground", "chart.2"],
      ["chart-a1-foreground", "chart-a1", "chart-a2-foreground", "chart-a2"],
      ["chart-a-foreground", "chart-a", "chart-b-foreground", "chart-b"],
      ["button1.text", "button1.bg", "button2.text", "button2.bg"],
      ["button-sm-text", "button-sm-bg", "button-lg-text", "button-lg-bg"],
      ["section1.text", "section1.bg", "section2.text", "section2.bg"],
      ["step-1-text", "step-1-bg", "step-2-text", "step-2-bg"],
      ["accent1Foreground", "accent1", "accent2Foreground", "accent2"],
      ["text.tooltip1", "bg.tooltip1", "text.tooltip2", "bg.tooltip2"],
      ["accent-foreground", "accent", "accent-2-foreground", "accent-2"],
      ["on-surface", "surface", "on-surface-2", "surface-2"],
    ]) {
      assert.deepEqual(failing({ [fill1]: dark, [text1]: onDark, [fill2]: light, [text2]: onLight }), [], `R14-tokens-70: ${text1}, ${fill2}`);
      assert.deepEqual(failing({ [fill1]: dark, [text1]: onLight, [fill2]: light, [text2]: onDark }), [`${text1} on ${fill1}`, `${text2} on ${fill2}`].sort(), `R14-tokens-70: ${text1}, ${fill1}`);
    }
    for (const [colors, want] of [
      // The numbers of the texts: still a pair.
      [{ "button.bg-1": dark, "button.text-2": onLight }, ["button.text-2 on button.bg-1"]],
      [{ "surface-1": dark, "text-2": onLight }, ["text-2 on surface-1"]],
      // Shades of a scale: no named pair, as before.
      [{ "primary-900": dark, "on-primary-100": onLight }, []],
      [{ "bg.gray-900": dark, "text.gray-50": onLight }, []],
      // A text that only its fill makes a text is not text for the page.
      [{ success: dark, "success-content": onDark, bg: onDark, card: onDark }, []],
      [{ success: dark, "success-content": onLight, bg: onDark }, ["success-content on success"]],
      [{ base: onDark, "base-content": light, card: onDark }, ["base-content on base"]],
    ]) assert.deepEqual(failing(colors), want, `R14-tokens-70: ${JSON.stringify(colors)}`);
  });

  section("r14-tokens-71", () => {
    // R14-tokens-71: a Floor pair that the last release (6a797cd) did not have needs a name that says that the text is drawn on
    // that fill. These spellings are all of them; all colors are too close, so each pair that counts fails.
    const failing = (names) => {
      const color = { $type: "color" };
      for (const path of names) {
        let node = color;
        for (const key of path.split(".")) node = node[key] ??= {};
        node.$value = "#777777";
      }
      return analyzeDtcgModesAndContrast({ color }).contrast.failingPairs.map((p) => `${p.fg} on ${p.bg}`.replaceAll("color.", "")).sort();
    };
    const owners = "success primary muted accent neutral link sidebar section chart accent-1 chart-a button-sm button-2xl".split(" ");
    for (const [why, texts, fills, names = owners] of [
      ["X-foreground is the text of X", "X-foreground X-fg X-contrast-text", "X X.DEFAULT X-base X-solid X-fill"],
      ["the same with the state in both names", "X-hover-foreground", "X-hover"],
      ["X-text is the text of the component X", "X-text", "X X.DEFAULT X-base X-solid", ["btn", "badge", "tooltip", "sidebar", "btn-1"]],
      ["content and contrast say it too", "X-content X-contrast", "X"],
      ["X-color is the text of X-bg", "X-color X.color", "X-bg X-background X.bg"],
      ["the same with the state in both names", "X-hover-color", "X-hover-bg"],
      ["step 9 of a Radix scale is made for the contrast text", "X-contrast", "X-9", ["accent", "gray"]],
    ]) {
      for (const x of names) for (const t of texts.split(" ")) for (const f of fills.split(" ")) {
        const [text, fill] = [t, f].map((n) => n.replace("X", x));
        // A text that is one without its fill has no other pair; "success-foreground" is also page text next to "success.DEFAULT", as before.
        const isOnlyByFill = /(?:color|content|contrast)$/.test(text);
        for (const page of ["bg", "surface-raised", "canvas"]) {
          const got = failing([text, fill, page]).filter((pair) => isOnlyByFill || !pair.endsWith(` on ${page}`));
          assert.deepEqual(got, [`${text} on ${fill}`], `R14-tokens-71: ${why}: ${text}, ${fill}, ${page}`);
        }
      }
    }
    for (const [names, want, why] of [
      // The release did not have these, and the name does not say them.
      ["success-color success-bg bg body-bg card", ["success-color on success-bg"], "a text that only its fill makes a text"],
      ["body-color body-bg secondary-color secondary-bg card-bg", ["body-color on body-bg", "secondary-color on secondary-bg"], "Bootstrap"],
      ["accent-1-foreground accent accent-1-bg", ["accent-1-foreground on accent-1-bg"], "the number is only in the text"],
      ["accent-foreground accent-1 accent-2 accent-9 accent-12", [], "no text fits a whole scale"],
      ["accent-content accent-fg accent-1 accent-12", [], "no text fits a whole scale"],
      ["accent-contrast accent-1 accent-9 accent-12", ["accent-contrast on accent-9"], "Radix"],
      ["on-surface-2 surface-2-bg surface", ["on-surface-2 on surface-2-bg"], "the number is only in the text"],
      // The release had these, and the name says them.
      ["button-text button-bg button-bg-hover", ["button-text on button-bg", "button-text on button-bg-hover"], "one text for all states"],
      ["button.text button.bg.default button.bg.active", ["button.text on button.bg.active", "button.text on button.bg.default"], "one text for all states"],
      ["button.text.default button.text.hover button.bg.default button.bg.hover", ["button.text.default on button.bg.default", "button.text.hover on button.bg.hover"], "a text for each state"],
      ["btn-text btn-hover-text btn-bg-hover", ["btn-hover-text on btn-bg-hover"], "the state is not at the same place"],
      ["neutral-text-hover neutral-bg-hover", ["neutral-text-hover on neutral-bg-hover"], "the same state"],
      ["surface-2-text surface-2", ["surface-2-text on surface-2"], "a surface is no text color"],
      ["success-text success bg", ["success-text on bg"], "success-colored text for the page"],
    ]) assert.deepEqual(failing(names.split(" ")), want, `R14-tokens-71: ${why}: ${names}`);
  });

  section("r14-tokens-62", () => {
    // R14-tokens-62: the syntax of each color function, as CSS Color 4 and 5 have it (each line was checked in Chromium).
    const table = {
      yes: `rgb(1, 2, 3)|rgb(1,2,3,.5)|rgba(1%, 2%, 3%, 50%)|rgb(1 2 3)|rgb(1 2% 3 / 50%)|rgb(none 2 3 / none)|rgb(calc(1 + 2), 2, 3)|RGB(1 2 3)
        hsl(20, 1%, 2%)|hsla(.5turn, 1%, 2%, .5)|hsl(20deg 1% 2%)|hsl(20 1 2 / .5)|hsl(none 1% 2%)
        hwb(20 1% 2%)|hwb(20deg 1 2 / 50%)|lab(50 1 2)|lab(50% none 2 / .5)|lch(50 1 20deg)|oklab(.5 .1 .1)|oklch(50% .1 20)|oklch(.5 10% .5turn / none)
        color(srgb 1 0 0)|color(display-p3 10% 0 none / .5)|color(xyz 1 0 0)|rgb(from red r g b)|oklch(from #fff l c calc(h * 2) / alpha)|color(from red srgb r g b)
        color-mix(in srgb, red, blue)|color-mix(in oklch longer hue, red 20%, blue)|light-dark(red, #fff)|light-dark(red, Canvas)|#fff|#ffff|rebeccapurple`,
      no: `rgb(1, 2, none)|rgb(1%, 2, 3)|rgb(1, 2, 3 / .5)|rgb(1, 2 3)|rgb(1 2 3, .5)|rgb(1 2 3 .5)|rgb(1 2)|rgb(1 2 3deg)|rgb(calc(1% + 2) 2 3)|rgb(1 2 3 / 4 / 5)
        hsl(20, 1, 2)|hsl(20, 1%, 2)|hsl(none, 1%, 2%)|hsl(20%, 1%, 2%)|hsl(20deg, 1%, 2% / .5)|hsl(20 1% 2deg)
        hwb(20, 1%, 2%)|lab(50, 1, 2)|lch(50%, 1, 20deg)|oklab(.5, .1, .1)|oklch(.5, .1, 20)|oklch(50%, 10%, 20, .5)|oklch(.5 .1 20%)|oklch(.5 .1 20, .5)
        color(srgb, 1, 0, 0)|color(srgb 1, 0, 0)|color(foo 1 0 0)|color(srgb 1px 0 0)|rgb(from red r, g, b)|rgb(from red r g pi)
        color-mix(srgb, red, blue)|color-mix(in srgb longer hue, red, blue)|color-mix(in srgb, red 120%, blue)|light-dark(red)|light-dark(red, #12345)|light-dark(red, notacolor)|#12345`,
    };
    for (const [answer, text] of Object.entries(table)) {
      for (const color of text.split(/[|\n]/).map((c) => c.trim())) {
        assert.equal(dtcgColorValueProblem(color) === null, answer === "yes", `R14-tokens-62: ${color}`);
      }
    }
  });

  section("r14-tokens-63", () => {
    // R14-tokens-63: an export leaves out a color that no browser reads, and says on stderr what is not as in the token files.
    const dir = mkdtempSync(join(tmpdir(), "dsaf-r14-63-"));
    try {
      const px = { offsetX: "0px", offsetY: "1px", blur: "2px", spread: "0px" };
      const both = (light, dark) => ({ $value: light, $extensions: { mode: { light, dark } } });
      const tree = {
        c: { $type: "color", ok: { $value: "#fff" }, bad: { $value: "#12345" }, alias: { $value: "{c.bad}" }, dark: both("#abc", "oklch(.5, .1, 20)"), "x-y": both("#111111", "#222222"), xY: both("#333333", "#444444"), cur: { $value: "currentColor" }, over: { $value: "rgb(300 0 0)" } },
        s: { $type: "shadow", bad: { $value: { color: "#12", ...px } }, ok: { $value: { color: "#123", ...px } } },
        f: { $type: "fontFamily", quote: { $value: "'Inter', serif" }, at: { $value: "@a" }, query: { $value: "?a" } },
      };
      const file = join(dir, "a.tokens.json");
      writeFileSync(file, JSON.stringify(tree));
      const cli = (...args) => spawnSync(process.execPath, [fileURLToPath(TOKENS_MODULE_URL), ...args], { encoding: "utf8" });
      for (const format of ["css", "tailwind-v4", "ios-swift", "android-xml", "dtcg"]) {
        const { content, skipped, invalid, renamed } = exportDtcgTokensDetailed(tree, format);
        assert.deepEqual(skipped.map((sk) => sk.path).sort(), ["c.alias", "c.bad", "c.dark", "s.bad"], `R14-tokens-63: ${format}`);
        assert.doesNotMatch(content, /#12\b|#12345|oklch/, `R14-tokens-63: ${format}`);
        assert.deepEqual(invalid, ["c.cur", "c.over"], `R14-tokens-63: ${format}`);
        assert.deepEqual(renamed.map((x) => x.path), format === "dtcg" ? [] : ["c.xY"], `R14-tokens-63: ${format}`);
        assert.equal(exportDtcgTokens(tree, format), content, `R14-tokens-63: ${format}`);
      }
      // The dark value of a token with a number has the same number.
      assert.match(exportDtcgTokens(tree, "ios-swift"), /cXY2 = UIColor\(red: 0\.2,[^]*enum Dark[^]*cXY2 = UIColor\(red: 0\.2667/, "R14-tokens-63");
      const onlySecond = { c: { ...tree.c, "x-y": { $value: "#111111" } } };
      assert.match(exportDtcgTokens(onlySecond, "ios-swift"), /enum Dark \{\n +public static let cXY2 /, "R14-tokens-63");
      assert.match(exportDtcgTokens(onlySecond, "android-xml"), /name="c_x_y_2_dark">#FF444444/, "R14-tokens-63");
      // A quote, a backslash and a leading `@` or `?` have a meaning in an Android string.
      const xml = exportDtcgTokens(tree, "android-xml");
      for (const text of ["\\&apos;Inter\\&apos;, serif", "\\@a", "\\?a"]) assert.ok(xml.includes(`>${text}</string>`), `R14-tokens-63: ${text}`);
      for (const args of [[file, "--export", "css"], ["export", file, "--format", "css"]]) {
        const run = cli(...args);
        assert.equal(run.status, 1, `R14-tokens-63: ${run.stderr}`);
        assert.match(run.stdout, /--c-ok: #fff;/);
        assert.match(run.stderr, /Error: not exported: c\.bad = "#12345" \(5-digit hex/);
        assert.match(run.stderr, /Note: another token has the same name in this format, .*c\.xY is --c-x-y-2\./);
        assert.match(run.stderr, /Note: exported as written, .*c\.cur, c\.over\./);
      }
      writeFileSync(file, JSON.stringify({ c: { $type: "color", ok: { $value: "#fff" } } }));
      const clean = cli(file, "--export", "css");
      assert.deepEqual([clean.status, clean.stderr], [0, ""], "R14-tokens-63: control");
      assert.throws(() => exportDtcgTokens({ c: { $type: "color", a: { $value: "red; } a {" } } }, "css"), /unsafe CSS delimiters/, "R14-tokens-63: control");
      // The same note for a DESIGN.md.
      const md = exportDesignMdDetailed('---\ncolors:\n  a b: "#ddd"\n  a-b: "#ccc"\nspacing:\n  sm: 4px\n---\n', "css", { markdown: true });
      assert.deepEqual(md.sameName, ["--color-a-b"], "R14-tokens-63");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  if (finish() !== 0) return 1;
  console.log("AUDIT_TOKENS_SELF_TEST_PASSED (DTCG + scoped CSS/@theme/Tailwind + fixture/OG + SVG/swatch + SARIF/waivers + dense format + CVD/grade + export)");
  return 0;
}
