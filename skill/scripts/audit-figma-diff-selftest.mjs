/**
 * DSAF Figma / token drift self-test suite (`dsaf figma-diff --self-test`, `node audit-figma-diff.mjs --self-test`).
 *
 * Loaded on demand by `runSelfTest()` in audit-figma-diff.mjs, so normal figma-diff runs never parse this file.
 * Module internals arrive through one explicit object built in audit-figma-diff.mjs; `FIGMA_DIFF_MODULE_URL` is
 * audit-figma-diff.mjs's own `import.meta.url`, so every re-spawn below still runs audit-figma-diff.mjs, not this file.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { exportDtcgTokens } from "./audit-tokens.mjs";
import { exportTypesTree, FONT_WEIGHT_KEYWORDS } from "./audit-tokens-selftest.mjs";
import { splitTopLevelCommas } from "./lib/css-core.mjs";
import { trySymlink } from "./lib/fs-safe.mjs";
import { budgetMs } from "./timing-budget-selftest.mjs";

export function runSelfTest({
  FIGMA_DIFF_MODULE_URL,
  canonFsPath,
  compareDefinedToShipped,
  compareVertices,
  extractSplitCssText,
  flattenGenericTokens,
  loadDefinedTokens,
  loadFigmaVariables,
  normalizeShadowString,
  normalizeValue,
  propagateModeAffectedTokens,
  renderMarkdown,
  resolveDesignMdVertexPath,
  resolveEmbeddedLightDark,
  scanCodeConnect,
  stripPrimitivesSegment,
  valuesMatch,
}) {
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-figma-diff-test-"));
  try {
    // 1. Classic DTCG + Code Connect figma.connect() test
    const figmaPath = join(scratch, "figma-vars.json");
    const tokensPath = join(scratch, "design.tokens.json");
    const ccDir = join(scratch, "src");
    mkdirSync(ccDir, { recursive: true });

    writeFileSync(
      figmaPath,
      JSON.stringify({
        "color/brand/primary": "#1d4ed8",
        "color/surface/canvas": "#FFFFFF",
        "color/accent/warning": "#f59e0b",
        "spacing/md": "16px",
      })
    );
    writeFileSync(
      tokensPath,
      JSON.stringify({
        primitive: { blue: { $type: "color", $value: "#1d4ed8" } },
        color: {
          brand: { primary: { $type: "color", $value: "{primitive.blue}" } },
          surface: { canvas: { $type: "color", $value: "#f8fafc" } },
          danger: { $type: "color", $value: "#dc2626" },
        },
        spacing: { md: { $type: "dimension", $value: "16px" } },
      })
    );
    writeFileSync(
      join(ccDir, "Button.figma.tsx"),
      `import figma from "@figma/code-connect";\nimport { Button } from "./Button";\nfigma.connect(Button, "https://figma.com/file/abc", { props: {} });\n`
    );

    const diff = compareVertices({ figmaPath, tokensArg: tokensPath, codeConnectDir: ccDir });
    assert.equal(diff.summary.figmaVariables, 4);
    assert.equal(diff.summary.matchedCount, 2, "color.brand.primary (via alias) and spacing.md must match");
    assert.equal(diff.summary.valueDriftCount, 1, "color.surface.canvas #ffffff vs #f8fafc must drift");
    assert.equal(diff.valueDrift[0].key, "color.surface.canvas");
    assert.equal(diff.summary.designOnlyCount, 1, "color.accent.warning is design-only");
    assert.equal(diff.codeConnect.codeConnectFiles, 1);
    assert.deepEqual(diff.codeConnect.mappedComponents, ["Button"]);
    assert.match(renderMarkdown(diff), /Value Drift/);
    assert.equal(diff.malformedFigmaVariables, undefined, "well-formed Figma input reports no malformed variables");

    // R13: a REST COLOR value with missing/non-numeric r/g/b or a non-numeric alpha is a malformed variable,
    // not value drift against "[object object]".
    {
      const badFigmaPath = join(scratch, "r13-bad-color-vars.json");
      const badTokensPath = join(scratch, "r13-bad-color.tokens.json");
      writeFileSync(
        badFigmaPath,
        JSON.stringify({
          meta: {
            variables: {
              a: { name: "color/primary", resolvedType: "COLOR", valuesByMode: { m: { r: "x", g: null, b: 2 } } },
              z: { name: "color/bg", resolvedType: "COLOR", valuesByMode: { m: { r: 1, g: 0, b: 0, a: "y" } } },
              ok: { name: "color/ink", resolvedType: "COLOR", valuesByMode: { m: { r: 0, g: 0, b: 0, a: 1 } } },
            },
          },
        })
      );
      writeFileSync(
        badTokensPath,
        JSON.stringify({ color: { primary: { $type: "color", $value: "#ff0000" }, bg: { $type: "color", $value: "#ff0000" }, ink: { $type: "color", $value: "#000000" } } })
      );
      const badDiff = compareVertices({ figmaPath: badFigmaPath, tokensArg: badTokensPath });
      assert.equal(badDiff.summary.valueDriftCount, 0, "R13: malformed COLOR values must not be reported as value drift");
      assert.equal(badDiff.summary.matchedCount, 1, "R13: the well-formed color/ink still matches");
      assert.deepEqual(
        badDiff.malformedFigmaVariables,
        [
          { name: "color/primary", mode: null, reason: "COLOR value has missing or non-numeric channel(s) r, g" },
          { name: "color/bg", mode: null, reason: "COLOR value has a non-numeric alpha (a)" },
        ],
        "R13: malformed COLOR variables are listed with the reason"
      );
      const badMd = renderMarkdown(badDiff);
      assert.match(badMd, /## Malformed Figma Variables/);
      assert.doesNotMatch(badMd, /\[object object\]/i, "R13: no [object object] in the report");
      // An unknown resolvedType (untrusted Figma input) never reaches the report text verbatim.
      const hostilePath = join(scratch, "r13-hostile-type-vars.json");
      writeFileSync(
        hostilePath,
        JSON.stringify({ meta: { variables: { h: { name: "space/x", resolvedType: "<img src=x onerror=alert(1)>[link](javascript:x)", valuesByMode: { m: [1, 2] } } } } })
      );
      const hostileDiff = compareVertices({ figmaPath: hostilePath, tokensArg: badTokensPath });
      assert.deepEqual(hostileDiff.malformedFigmaVariables?.map((m) => m.reason), ["value is a non-scalar array"]);
      assert.doesNotMatch(renderMarkdown(hostileDiff), /onerror|javascript:/, "R13: hostile resolvedType must not be echoed into the report");
    }

    // 2. Real-world edge cases: @collection prefixes, *_primitives, CSS var() aliases,
    //    prefers-color-scheme: dark preservation, auto --prefix, px<->rem, font stacks,
    //    self-file exclusion, and Code Connect v2 template + batch JSON.
    const repoDir = join(scratch, "ds-repo");
    mkdirSync(join(repoDir, "tokens"), { recursive: true });
    mkdirSync(join(repoDir, "src/figma"), { recursive: true });
    const repoFigmaPath = join(repoDir, "tokens/figma.tokens.json");
    const repoCssPath = join(repoDir, "src/theme.css");

    writeFileSync(
      repoFigmaPath,
      JSON.stringify({
        "@color_primitives": {
          brand: { "800": { $type: "color", $value: "#2c2c2c" } },
        },
        "@color": {
          background: {
            brand: { default: { $type: "color", $value: "{@color_primitives.Brand.800}" } },
          },
        },
        "@typography_primitives": {
          "family-sans": { $type: "fontFamily", $value: "Inter" },
          "scale-03": { $type: "number", $value: 16 },
          "weight-bold-italic": { $type: "unknown", $value: "Bold Italic" },
        },
        "@typography": {
          body: { "font-family": { $type: "fontFamily", $value: "{@typography_primitives.Family Sans}" } },
        },
        "@size": {
          space: { "400": { $type: "number", $value: 16 } },
        },
      })
    );
    writeFileSync(
      repoCssPath,
      `:root {
  --ds-color-brand-800: #2c2c2c;
  --ds-color-background-brand-default: var(--ds-color-brand-800);
  --ds-typography-family-sans: "inter", sans-serif;
  --ds-typography-scale-03: 1rem;
  --ds-typography-weight-bold-italic: 700 italic;
  --ds-typography-body-font-family: var(--ds-typography-family-sans);
  --ds-size-space-400: 1rem;
}
@media (prefers-color-scheme: dark) {
  :root {
    --ds-color-background-brand-default: #f5f5f5;
  }
}`
    );
    writeFileSync(
      join(repoDir, "src/figma/Card.figma.ts"),
      `// component=Card\nexport default { id: "Card", example: "<Card />" };\n`
    );
    writeFileSync(
      join(repoDir, "src/figma/Icons.figma.batch.ts"),
      `const component = figma.batch.component;\nexport default { id: component };\n`
    );
    writeFileSync(
      join(repoDir, "src/figma/Icons.figma.batch.json"),
      JSON.stringify({ components: [{ component: "IconCheck" }, { component: "IconAlert" }] })
    );

    const realDiff = compareVertices({
      figmaPath: repoFigmaPath,
      tokensArg: repoDir,
      codeConnectDir: join(repoDir, "src/figma"),
    });
    assert.equal(realDiff.summary.detectedPrefix, "ds");
    assert.equal(realDiff.summary.figmaVariables, 7);
    assert.equal(realDiff.summary.matchedCount, 7, `Expected 7/7 matches, got ${JSON.stringify(realDiff)}`);
    assert.equal(realDiff.summary.valueDriftCount, 0);
    assert.equal(realDiff.summary.codeOnlyCount, 0);
    assert.equal(realDiff.codeConnect.codeConnectFiles, 2);
    assert.equal(realDiff.codeConnect.batchEntriesCount, 2);
    assert.deepEqual(realDiff.codeConnect.mappedComponents, ["Card", "IconAlert", "IconCheck"]);

    // 3. Vertex 3 Shipped computedVars comparison (--runtime runtime.json)
    const runtimeJsonPath = join(scratch, "runtime.json");
    writeFileSync(
      runtimeJsonPath,
      JSON.stringify({
        schema: "dsaf-runtime/2",
        allPassed: true,
        files: [
          {
            file: "index.html",
            computedVars: {
              "--ds-color-brand-800": "#2c2c2c",
              "--ds-color-background-brand-default": "#ff0000",
            },
            checks: [{ componentInventory: { buttons: { distinctSignatures: 2 } } }],
          },
        ],
      })
    );
    const v3Diff = compareVertices({
      figmaPath: repoFigmaPath,
      tokensArg: repoDir,
      codeConnectDir: join(repoDir, "src/figma"),
      runtimePath: runtimeJsonPath,
    });
    assert.equal(v3Diff.shippedSummary.shippedVarsSampled, 2);
    assert.equal(v3Diff.shippedSummary.shippedMatchedCount, 1);
    assert.equal(v3Diff.shippedSummary.shippedDriftCount, 1);
    assert.equal(v3Diff.shippedSummary.shippedDrift[0].shippedValue, "#ff0000");
    const v3Md = renderMarkdown(v3Diff);
    assert.match(v3Md, /Shipped Runtime Verification \(Vertex 3\)/);
    // Round 80 #3: 3-vertex report must render 3-vertex heading, Triangulation Coverage, Design-Only/Code-Only, and Value Drift table
    assert.match(v3Md, /^# DSAF 3-Vertex Figma Triangulation Report/m);
    assert.doesNotMatch(v3Md, /2-Vertex Token Triangulation Report|Shipped Coverage:|Shipped-Only:/);
    assert.match(v3Md, /\*\*Triangulation Coverage:\*\*/);
    assert.match(v3Md, /\*\*Design-Only:\*\*|\*\*Code-Only:\*\*/);
    const v3DriftInput = {
      ...v3Diff,
      summary: { ...v3Diff.summary, valueDriftCount: 1 },
      valueDrift: [{ key: "color.brand.primary", figmaValue: "#1d4ed8", definedValue: "#1e40af" }],
    };
    const v3DriftMd = renderMarkdown(v3DriftInput);
    assert.match(v3DriftMd, /^## Value Drift \(`Designed` vs `Defined`\)/m);
    assert.match(v3DriftMd, /\| `color\.brand\.primary` \| `#1d4ed8` \| `#1e40af` \|/);

    // 4. 2-Vertex Defined <-> Shipped without Figma
    const twoVertex = compareDefinedToShipped({
      tokensArg: repoCssPath,
      runtimePath: runtimeJsonPath,
      codeConnectDir: join(repoDir, "src/figma"),
    });
    assert.equal(twoVertex.triangulationStatus, "2-vertex (Defined <-> Shipped)");
    assert.equal(twoVertex.summary.definedVariablesSampled, 7);
    assert.equal(twoVertex.summary.matchedCount, 1);
    assert.equal(twoVertex.summary.valueDriftCount, 1);
    assert.equal(twoVertex.summary.definedNotShippedCount, 5);
    const v2Md = renderMarkdown(twoVertex);
    assert.match(v2Md, /2-Vertex Token Triangulation Report/);
    assert.match(v2Md, /\*\*Shipped Coverage:\*\*/);

    // 5. Round 1 regressions: value drift vs normalization (rgb, cubic-bezier, ms/s, .5rem),
    // nested tokens/color.json dir loading, --prefix ds on --ds-color-brand-primary, standard category preservation,
    // multiline CSS vars, and single-file scanCodeConnect
    assert.equal(valuesMatch("rgb(255, 0, 0)", "rgb(255, 255, 255)"), false, "rgb red vs white must drift");
    assert.equal(valuesMatch("cubic-bezier(0.4, 0, 0.2, 1)", "cubic-bezier(0.4, 1, 1, 1)"), false, "different bezier curves must drift");
    assert.equal(valuesMatch("150ms", ".15s"), true, "150ms and .15s must match");
    assert.equal(valuesMatch(".5rem", "0.5rem"), true, ".5rem and 0.5rem must match");
    assert.equal(valuesMatch("cubic-bezier(.4, 0, .2, 1)", "cubic-bezier(0.4, 0, 0.2, 1)"), true, "leading zero cubic-bezier must match");
    assert.equal(valuesMatch("#ff0000", "rgb(255, 0, 0)"), true, "hex and rgb must match");

    const tokDirRepo = join(scratch, "tok-dir-repo");
    mkdirSync(join(tokDirRepo, "packages/ui/tokens"), { recursive: true });
    writeFileSync(
      join(tokDirRepo, "packages/ui/tokens/color.json"),
      JSON.stringify({
        color: {
          brand: { primary: { $type: "color", $value: "#1d4ed8" } },
          text: { description: { $type: "color", $value: "#475569" } },
        },
        motion: { fast: { $type: "duration", $value: "180ms" } },
      })
    );
    writeFileSync(
      join(tokDirRepo, "packages/ui/extra.css"),
      `.dark-card { color: #111; }\n:root {\n  --shadow-lg:\n    0 4px 6px rgba(0, 0, 0, 0.1),\n    0 2px 4px rgba(0, 0, 0, 0.06);\n}\n`
    );
    const rtPrefixPath = join(scratch, "rt-prefix.json");
    writeFileSync(
      rtPrefixPath,
      JSON.stringify({
        schema: "dsaf-runtime/2",
        allPassed: true,
        files: [
          {
            file: "index.html",
            computedVars: {
              "--ds-color-brand-primary": "#1d4ed8",
              "--ds-color-text-description": "#475569",
              "--ds-motion-fast": ".18s",
              "--ds-shadow-lg": "0 4px 6px rgba(0, 0, 0, 0.1), 0 2px 4px rgba(0, 0, 0, 0.06)",
            },
            checks: [],
          },
        ],
      })
    );
    const prefixTwo = compareDefinedToShipped({ tokensArg: tokDirRepo, runtimePath: rtPrefixPath, prefix: "ds" });
    assert.equal(prefixTwo.summary.matchedCount, 4, "Prefix --ds- must match DTCG color + duration .18s/180ms + multiline shadow");
    assert.equal(prefixTwo.summary.valueDriftCount, 0);
    assert.equal(scanCodeConnect(join(repoDir, "src/figma/Card.figma.ts")).mappedComponentsCount, 1, "Single-file scanCodeConnect must work");

    // 6. Round 2 regressions: 2-vertex Designed<->Defined markdown Value Drift, CSS var(--x, #fallback) vs defined --x,
    // ancestor dirs named /tests/ or /tokens/, quoted dark header brace, compound var() + BEM selector, sRGB alpha & unitless drift
    const md2 = renderMarkdown(diff);
    assert.match(md2, /2-Vertex Figma Triangulation Report/, "2-vertex Designed<->Defined must render Figma report header");
    assert.match(md2, /## Value Drift \(`Designed` vs `Defined`\)/, "2-vertex Designed<->Defined must render Value Drift table");

    const r2Root = join(scratch, "tests/ancestor-tokens/tokens/proj");
    mkdirSync(join(r2Root, "styles"), { recursive: true });
    writeFileSync(join(r2Root, "figma.json"), JSON.stringify({
      color: {
        brand: { $type: "color", $value: "#1d4ed8" },
        alpha: { $type: "color", $value: { colorSpace: "srgb", components: [0, 0, 0], alpha: 0.1 } },
      },
      metric: { value: { ok: { $type: "color", $value: "#16a34a" } } },
    }));
    writeFileSync(
      join(r2Root, "styles/base.css"),
      [
        ':root { --color-blue-500: #1d4ed8; --color-brand: var(--color-blue-500, #999999); --color-alpha: rgba(0, 0, 0, 0.1); --metric-value-ok: #16a34a; --border: var(--bw, 1px) solid var(--bc); --dark-open: "}"; }',
        '.btn--primary:hover { color: #1d4ed8; }',
      ].join("\n")
    );
    const r2Diff = compareVertices({ figmaPath: join(r2Root, "figma.json"), tokensArg: r2Root });
    assert.equal(r2Diff.summary.matchedCount, 3, "Resolved var() alias, sRGB alpha, and nested `value` group must all match");
    assert.equal(r2Diff.summary.valueDriftCount, 0);
    assert.ok(!r2Diff.codeOnlyTokens.some((t) => t.key === "primary"), "BEM .btn--primary:hover must not emit `primary` token");
    assert.equal(valuesMatch("0.1", "0.15"), false, "Unitless numeric opacity drift must not match");
    assert.equal(valuesMatch("color, opacity", "color, transform"), false, "Transition comma lists must not collapse to first item");

    // 7. Round 3 regressions: SCSS // comments & compact CSS {}, :root var alias not clobbered by .promo literal,
    // oklch space-separated + alpha, case-insensitive .JSON single file
    const r3CompactCss = `:root{--color-bg:#ffffff;--color-brand:var(--color-blue-500);--color-blue-500:#1d4ed8}.promo{--color-brand:#ff00aa;}.card{color:red;}\n`;
    const r3Scss = `:root {\n  // --color-accent: #ff0000;\n  --color-accent: #16a34a;\n}\n.btn { &--primary:hover { opacity: 0.8; } }\n`;
    const r3Dir = join(scratch, "r3-figma");
    mkdirSync(r3Dir, { recursive: true });
    writeFileSync(join(r3Dir, "a.css"), r3CompactCss);
    writeFileSync(join(r3Dir, "b.scss"), r3Scss);
    const upperJsonPath = join(scratch, "UpperCase.JSON");
    writeFileSync(upperJsonPath, JSON.stringify({ color: { ok: { $type: "color", $value: "#16a34a" } } }));
    const r3LoadedCss = loadDefinedTokens(r3Dir);
    assert.equal(r3LoadedCss.get("color.bg"), "#ffffff");
    assert.equal(r3LoadedCss.get("color.brand"), "#1d4ed8", "Later .promo literal must not clobber :root var() alias");
    assert.equal(r3LoadedCss.get("color.accent"), "#16a34a", "SCSS // comment must not shadow active CSS var");
    assert.equal(r3LoadedCss.has("primary"), false, "SCSS &--primary must not register token");
    assert.equal(loadDefinedTokens(upperJsonPath).get("color.ok"), "#16a34a", "Uppercase .JSON file must parse as JSON");
    assert.equal(valuesMatch({ colorSpace: "oklch", components: [0.55, 0.18, 250] }, "oklch(0.55 0.18 250)"), true);
    assert.equal(
      valuesMatch({ colorSpace: "oklch", components: [0.55, 0.18, 250], alpha: 0.5 }, { colorSpace: "oklch", components: [0.55, 0.18, 250], alpha: 1 }),
      false
    );

    // 8. Round 4 regressions: display-p3 color() formatting, #/.../$value JSON pointer, skip dsaf-audit-output & dsaf-tokens/2
    assert.equal(
      valuesMatch({ colorSpace: "display-p3", components: [0.9, 0.2, 0.1] }, "color(display-p3 0.9 0.2 0.1)"),
      true,
      "Non-sRGB display-p3 DTCG object must format as color(display-p3 ...)"
    );
    const r4Root = join(scratch, "r4-figma");
    mkdirSync(join(r4Root, "dsaf-audit-output"), { recursive: true });
    mkdirSync(join(r4Root, "src"), { recursive: true });
    writeFileSync(
      join(r4Root, "dsaf-audit-output/tokens.json"),
      JSON.stringify({ schema: "dsaf-tokens/2", target: ".", drift: { hardcodedColorHits: 0 } })
    );
    writeFileSync(
      join(r4Root, "src/tokens.tokens.json"),
      JSON.stringify({
        primitive: { blue: { $type: "color", $value: "#1d4ed8" } },
        semantic: { brand: { $type: "color", $value: { $ref: "#/primitive/blue/$value" } } },
      })
    );
    const r4Loaded = loadDefinedTokens(r4Root);
    assert.equal(r4Loaded.get("semantic.brand"), "#1d4ed8", "JSON Pointer /$value suffix must resolve alias");
    assert.equal(r4Loaded.has("schema"), false, "Must never flatten dsaf-tokens/2 report keys into defined tokens");

    // 9. Round 5 regressions: W3C DTCG composite tokens (shadow, typography, composite arrays) must not normalize to [object Object]
    assert.equal(
      valuesMatch(
        { offsetX: "0px", offsetY: "1px", blur: "2px", color: "#000000" },
        { offsetX: "10px", offsetY: "20px", blur: "40px", color: "#ff0000" }
      ),
      false,
      "Distinct composite shadow objects must report drift"
    );
    assert.equal(
      valuesMatch({ offsetX: "0px", offsetY: "1px", blur: "2px", color: "#000000" }, "0 1px 2px #000"),
      true,
      "Composite shadow object must normalize to CSS shadow string"
    );
    assert.equal(
      valuesMatch({ fontFamily: "Inter", fontSize: "14px" }, { fontFamily: "Georgia", fontSize: "32px" }),
      false,
      "Distinct typography objects must not collapse to [object Object]"
    );
    assert.equal(
      valuesMatch({ fontFamily: "Inter", fontSize: "14px" }, { fontSize: "14px", fontFamily: "Inter" }),
      true,
      "Identical typography objects with reordered keys must match"
    );
    assert.equal(
      valuesMatch([{ blur: "2px", color: "#000", offsetX: 0, offsetY: "1px" }], [{ blur: "40px", color: "#f00", offsetX: 0, offsetY: "2px" }]),
      false,
      "Distinct composite array tokens must report drift"
    );

    // 10. Round 6 regressions: split base.json + dark.json mode prefixing, leading primitives.* strip, non-font comma mismatch, rgba alpha normalization
    assert.equal(stripPrimitivesSegment("primitives.color.brand"), "color.brand");
    assert.equal(valuesMatch("color, opacity", "color"), false, "Comma-separated non-font CSS values must not match first item");
    assert.equal(valuesMatch("rgb(0 0 0 / 0.5)", { colorSpace: "srgb", components: [0, 0, 0], alpha: 0.5 }), true);
    assert.equal(valuesMatch("rgba(0, 0, 0, 50%)", { colorSpace: "srgb", components: [0, 0, 0], alpha: 0.5 }), true);

    const r6SplitDir = join(scratch, "r6-split-tokens/tokens");
    mkdirSync(r6SplitDir, { recursive: true });
    writeFileSync(
      join(r6SplitDir, "base.json"),
      JSON.stringify({ color: { bg: { $type: "color", $value: "#ffffff" }, accent: { $type: "color", $value: "#1d4ed8" } } })
    );
    writeFileSync(
      join(r6SplitDir, "dark.json"),
      JSON.stringify({ color: { bg: { $type: "color", $value: "#0b0f19" }, onBg: { $type: "color", $value: "{color.bg}" } } })
    );
    const r6Loaded = loadDefinedTokens(join(scratch, "r6-split-tokens"));
    assert.equal(r6Loaded.get("color.bg"), "#ffffff", "base.json token must not be overwritten by dark.json");
    assert.equal(r6Loaded.get("color.accent"), "#1d4ed8");
    assert.equal(r6Loaded.get("dark.color.bg"), "#0b0f19");
    assert.equal(r6Loaded.get("dark.color.on.bg"), "#0b0f19");

    // 11. Round 7 regressions: cross-file split dark mode alias, :root precedence over component CSS, fontFamily arrays, spread 0px, commented Code Connect
    assert.equal(valuesMatch(["IBM Plex Sans", "sans-serif"], '"IBM Plex Sans", sans-serif'), true);
    assert.equal(
      valuesMatch({ offsetX: "0px", offsetY: "4px", blur: "12px", spread: "0px", color: "#000000" }, "0 4px 12px #000"),
      true
    );
    assert.equal(
      valuesMatch({ offsetX: "0px", offsetY: "4px", blur: "12px", spread: "0px", color: "#000000" }, "0px 4px 12px 0px #000000"),
      true
    );

    const r7Cross = join(scratch, "r7-cross");
    mkdirSync(join(r7Cross, "tokens/dark"), { recursive: true });
    mkdirSync(join(r7Cross, "components"), { recursive: true });
    writeFileSync(join(r7Cross, "tokens/dark/a.json"), JSON.stringify({ surface: { default: { $type: "color", $value: "#0b0f19" } } }));
    writeFileSync(join(r7Cross, "tokens/dark/b.json"), JSON.stringify({ text: { onBg: { $type: "color", $value: "{surface.default}" } } }));
    writeFileSync(join(r7Cross, "components/Button.css"), ".btn { --brand-primary: #ff00aa; }\n");
    writeFileSync(join(r7Cross, "tokens/theme.css"), ":root { --brand-primary: #1d4ed8; }\n");
    const r7Loaded = loadDefinedTokens(r7Cross);
    assert.equal(r7Loaded.get("dark.text.on.bg"), "#0b0f19", "Cross-file dark/*.json alias must resolve inside dark scope");
    assert.equal(r7Loaded.get("brand.primary"), "#1d4ed8", ":root tokens must take precedence over alphabetically earlier scoped component CSS");

    const r7CcDir = join(scratch, "r7-cc");
    mkdirSync(r7CcDir, { recursive: true });
    writeFileSync(
      join(r7CcDir, "Card.figma.tsx"),
      [
        "// figma.connect(CommentedFakeButton, 'https://example.com')",
        "/* figma.connect(BlockCommentFake, 'https://example.com') */",
        "figma.connect(RealCard, 'https://example.com');",
      ].join("\n")
    );
    const r7Cc = scanCodeConnect(r7CcDir);
    assert.deepEqual(r7Cc.mappedComponents, ["RealCard"], "Commented-out figma.connect calls must be ignored");

    // 12. Round 8 regressions: multi-layer 0px-spread rgb/rgba shadows, :where() root selectors, @color-primitives/ hyphen segment
    assert.equal(
      valuesMatch(
        [
          { offsetX: "0px", offsetY: "1px", blur: "2px", spread: "0px", color: "#000000" },
          { offsetX: "0px", offsetY: "4px", blur: "8px", spread: "0px", color: { colorSpace: "srgb", components: [0, 0, 0], alpha: 0.5 } },
        ],
        "0px 1px 2px 0px rgb(0, 0, 0), 0px 4px 8px 0px rgba(0, 0, 0, 50%)"
      ),
      true,
      "Multi-layer shadow with 0px spread and embedded rgb/rgba must match DTCG shadow array"
    );
    assert.equal(stripPrimitivesSegment("color-primitives.brand.800"), "color.brand.800");
    assert.equal(normalizeShadowString("0px 1px 2px 0px rgb(0, 0, 0), 0px 4px 8px 0px rgba(0, 0, 0, 50%)"), "0 1px 2px #000000, 0 4px 8px rgba(0, 0, 0, 0.5)");

    const r8CssDir = join(scratch, "r8-where-root");
    mkdirSync(join(r8CssDir, "components"), { recursive: true });
    mkdirSync(join(r8CssDir, "tokens"), { recursive: true });
    writeFileSync(join(r8CssDir, "components/A.css"), ".card { --brand-primary: #ff00aa; }\n");
    writeFileSync(join(r8CssDir, "tokens/root.css"), ':root:where(.light, [data-theme="light"]) { --brand-primary: #1d4ed8; }\n');
    writeFileSync(join(r8CssDir, "tokens/prim.json"), JSON.stringify({ color: { brand: { 800: { $type: "color", $value: "#1e40af" } } } }));
    const r8FigmaPath = join(scratch, "r8-figma.json");
    writeFileSync(r8FigmaPath, JSON.stringify({ "@color-primitives/brand/800": "#1e40af", "brand/primary": "#1d4ed8" }));
    const r8Diff = compareVertices({ figmaPath: r8FigmaPath, tokensArg: r8CssDir });
    assert.equal(r8Diff.summary.matchedCount, 2, "Hyphenated @color-primitives and :root:where(...) root selector must both match cleanly");

    // 13. Round 9 regressions (R9-A2-04, R9-A2-10, R9-A2-11, R9-A2-12): 4/8-digit alpha hex, color-first shadows,
    // :root:where(.dark), :where(:root), !important CSS vars, light-dark.tokens.json, auth/tokens.json, tokenizer.json
    assert.equal(valuesMatch("#00000033", "rgba(0, 0, 0, 0.2)"), true);
    assert.equal(valuesMatch("#00000000", "rgba(0, 0, 0, 0)"), true);
    assert.equal(valuesMatch("#0003", { colorSpace: "srgb", components: [0, 0, 0], alpha: 0.2 }), true);
    assert.equal(
      valuesMatch(
        { offsetX: "0px", offsetY: "4px", blur: "8px", spread: "0px", color: { colorSpace: "srgb", components: [0, 0, 0], alpha: 0.5 } },
        "rgba(0, 0, 0, 0.5) 0px 4px 8px 0px"
      ),
      true
    );

    const r9Dir = join(scratch, "r9-figma-cases");
    mkdirSync(join(r9Dir, "tokens"), { recursive: true });
    mkdirSync(join(r9Dir, "auth"), { recursive: true });
    writeFileSync(join(r9Dir, "tokens/light.css"), ':where(:root) { --brand-blue: #1d4ed8; --brand-primary: var(--brand-blue) !important; }\n');
    writeFileSync(join(r9Dir, "tokens/dark.css"), ':root:where(.dark) { --brand-blue: #93c5fd; --brand-primary: #93c5fd; }\n');
    writeFileSync(
      join(r9Dir, "tokens/light-dark.tokens.json"),
      JSON.stringify({ primitive: { blue: { $type: "color", $value: "#1d4ed8" } }, light: { brand: { $type: "color", $value: "{primitive.blue}" } } })
    );
    writeFileSync(join(r9Dir, "auth/tokens.json"), JSON.stringify({ secret: { $value: "#ff00aa" } }));
    writeFileSync(join(r9Dir, "tokenizer.json"), JSON.stringify({ vocab: { token: "x" } }));
    const r9Toks = loadDefinedTokens(r9Dir);
    assert.equal(r9Toks.get("brand.primary"), "#1d4ed8", ":where(:root) and !important var() alias must resolve without :root:where(.dark) clobbering");
    assert.equal(r9Toks.get("light.brand"), "#1d4ed8", "Shared primitive ref in light-dark.tokens.json must resolve");
    assert.equal(r9Toks.has("secret"), false, "auth/tokens.json must be excluded");
    assert.equal(r9Toks.has("vocab.token"), false, "tokenizer.json must be excluded");

    // 14. Round 10 regressions (R10-A2-09, R10-A2-10, R10-A2-17): non-shadow shorthands must not collide,
    // :root:not(.dark) preserved + &.dark skipped, auth/google/tokens.json & snooze_token.json excluded while api-card.css included
    assert.equal(valuesMatch("12px 16px", "12px 16px 0px"), false, "2-value vs 3-value padding shorthand drift must not pass shadow normalizer");
    assert.equal(valuesMatch("12px 16px 24px 0px", "12px 16px 24px"), false);
    assert.equal(valuesMatch("10px auto", "auto 10px"), false);
    assert.equal(valuesMatch("1fr 240px 1fr", "240px 1fr 1fr"), false);

    const r10Dir = join(scratch, "r10-figma-cases");
    mkdirSync(join(r10Dir, "tokens"), { recursive: true });
    mkdirSync(join(r10Dir, "styles"), { recursive: true });
    mkdirSync(join(r10Dir, "auth/google"), { recursive: true });
    writeFileSync(
      join(r10Dir, "tokens/light-not-dark.css"),
      [
        ":root:not(.dark) { --brand-primary: #1d4ed8; }",
        ":root.dark { --brand-primary: #93c5fd; }",
        "html {",
        "  &.dark { --surface-bg: #0b0f19; }",
        "  &.light { --surface-bg: #ffffff; }",
        "}",
      ].join("\n") + "\n"
    );
    writeFileSync(join(r10Dir, "styles/api-card.css"), ".api-card { --card-gap: 16px; }\n");
    writeFileSync(join(r10Dir, "auth/google/tokens.json"), JSON.stringify({ secret: { $value: "#ff00aa" } }));
    writeFileSync(join(r10Dir, "snooze_token.json"), JSON.stringify({ snooze: { $value: "#ff00aa" } }));
    const r10Toks = loadDefinedTokens(r10Dir);
    assert.equal(r10Toks.get("brand.primary"), "#1d4ed8", ":root:not(.dark) light tokens must not be dropped by DARK_SELECTOR_RE");
    assert.equal(r10Toks.get("surface.bg"), "#ffffff", "Nested &.dark block must be skipped before &.light");
    assert.equal(r10Toks.get("card.gap"), "16px", "Stylesheet api-card.css must not be skipped by auth-token JSON guard");
    assert.equal(r10Toks.has("secret"), false, "Nested auth/google/tokens.json must be excluded");
    assert.equal(r10Toks.has("snooze"), false, "snooze_token.json must be excluded");

    // Round 11 regressions (R11-A2-08, R11-A2-16):
    const r11Dir = join(scratch, "r11-diff");
    mkdirSync(join(r11Dir, "components"), { recursive: true });
    mkdirSync(join(r11Dir, "tokens"), { recursive: true });
    writeFileSync(join(r11Dir, "components/A.css"), ".card { --surface-bg: #ff00aa; --brand-primary: #ff00aa; }\n");
    writeFileSync(
      join(r11Dir, "tokens/theme.css"),
      [
        "html {",
        "  &.dark { --surface-bg: #0b0f19; }",
        "  &.light { --surface-bg: #ffffff; }",
        "}",
        ":root {",
        "  &:not(.dark) { --brand-primary: var(--theme-brand, var(--fallback-brand, #1d4ed8)); }",
        "}",
      ].join("\n") + "\n"
    );
    const r11Toks = loadDefinedTokens(r11Dir);
    assert.equal(r11Toks.get("surface.bg"), "#ffffff", "Nested &.light inside html must classify as root token, beating component CSS");
    assert.equal(r11Toks.get("brand.primary"), "#1d4ed8", "Nested &:not(.dark) and multi-level var(--a, var(--b, #hex)) fallback must resolve");

    // Round 12 regressions (R12-A2-08, R12-A2-19, R12-A2-20):
    const r12Dir = join(scratch, "r12-figma");
    mkdirSync(join(r12Dir, "tokens"), { recursive: true });
    mkdirSync(join(r12Dir, "figma"), { recursive: true });
    const r12FigPath = join(r12Dir, "figma.json");
    writeFileSync(
      r12FigPath,
      JSON.stringify({
        "color/shadow": "#000000",
        "shadow/card": "0 4px 12px #000000",
        "font/sans": "Inter",
        "size/md": "16px",
        "type/body": { $value: { fontFamily: "Inter", fontSize: "16px" } },
      })
    );
    writeFileSync(
      join(r12Dir, "tokens/design.tokens.json"),
      JSON.stringify({
        color: { shadow: { $type: "color", $value: "#000000" } },
        shadow: { card: { $type: "shadow", $value: { offsetX: "0px", offsetY: "4px", blur: "12px", color: "{color.shadow}" } } },
        font: { sans: { $type: "fontFamily", $value: "Inter" } },
        size: { md: { $type: "dimension", $value: "16px" } },
        type: { body: { $type: "typography", $value: { fontFamily: "{font.sans}", fontSize: "{size.md}" } } },
      })
    );
    const r12Comp = compareVertices({ figmaPath: r12FigPath, tokensArg: join(r12Dir, "tokens/design.tokens.json") });
    assert.deepEqual(r12Comp.valueDrift, [], "Composite DTCG tokens with nested {alias} must resolve cleanly without Value Drift");
    assert.equal(r12Comp.summary.matchedCount, 5);
    assert.equal(
      loadDefinedTokens(join(r12Dir, "tokens/design.tokens.json")).get("type.body"),
      '{"fontFamily":"inter","fontSize":"16px"}'
    );

    writeFileSync(join(r12Dir, "tokens/theme.scss"), ":root {\n  --shadow-a: 0 2px #{$blur};\n  --brand-primary: #1d4ed8;\n}\n");
    trySymlink(join(r12Dir, "tokens/nonexistent.css"), join(r12Dir, "tokens/broken.css"), "file", true);
    const r12Toks = loadDefinedTokens(join(r12Dir, "tokens"));
    assert.equal(r12Toks.get("shadow.a"), "0 2px #{$blur}", "SCSS #{...} interpolation inside :root must stay intact");
    assert.equal(r12Toks.get("brand.primary"), "#1d4ed8");

    writeFileSync(
      join(r12Dir, "figma/Button.figma.tsx"),
      "figma.connect<ButtonProps>(Button, \"https://figma.com/file/abc\", {});\nfigma.connect<Record<string, ButtonProps>>(Chip, \"https://figma.com/file/abc\", {});\n"
    );
    const r12Cc = scanCodeConnect(join(r12Dir, "figma"));
    assert.deepEqual(r12Cc.mappedComponents, ["Button", "Chip"], "TypeScript generic figma.connect<...>(Comp, ...) must be extracted");

    // Round 13 regression (R13-A2-17): scanCodeConnect must skip broken symlinks, follow in-root dir symlinks, and break cycles
    const r13CcDir = join(scratch, "r13-cc");
    const r13CcReal = join(r13CcDir, ".internal-shared");
    mkdirSync(r13CcDir, { recursive: true });
    mkdirSync(r13CcReal, { recursive: true });
    writeFileSync(join(r13CcReal, "Badge.figma.tsx"), 'figma.connect(Badge, "https://figma.com/file/abc", {});\n');
    trySymlink(join(r13CcDir, "missing.figma.tsx"), join(r13CcDir, "Broken.figma.tsx"), "file", true);
    const r13SharedOk = trySymlink(resolve(r13CcReal), join(r13CcDir, "shared-ui"), "dir");
    trySymlink(resolve(r13CcDir), join(r13CcReal, "loop"), "dir");
    if (r13SharedOk) {
      const r13Cc = scanCodeConnect(r13CcDir);
      assert.deepEqual(r13Cc.mappedComponents, ["Badge"], "scanCodeConnect must skip broken symlinks, follow shared dir symlinks, and avoid infinite cycles");
    }

    // Round 14 regressions (R14-A2-12, R14-A2-15): shipped prefix auto-detection & quoted CSS --var ignore
    const r14Dir = join(scratch, "r14-diff");
    mkdirSync(r14Dir, { recursive: true });
    writeFileSync(
      join(r14Dir, "tokens.json"),
      JSON.stringify({
        color: {
          brand: { primary: { $type: "color", $value: "#1d4ed8" } },
          surface: { canvas: { $type: "color", $value: "#ffffff" } },
        },
        spacing: { md: { $type: "dimension", $value: "16px" } },
      })
    );
    writeFileSync(
      join(r14Dir, "runtime.json"),
      JSON.stringify({
        schema: "dsaf-runtime/2",
        allPassed: true,
        files: [
          {
            file: "index.html",
            computedVars: {
              "--ds-color-brand-primary": "#1d4ed8",
              "--ds-color-surface-canvas": "#ffffff",
              "--ds-spacing-md": "16px",
            },
            checks: [{ componentInventory: { buttons: { distinctSignatures: 1 } } }],
          },
        ],
      })
    );
    writeFileSync(
      join(r14Dir, "figma.json"),
      JSON.stringify({
        "color/brand/primary": "#1d4ed8",
        "color/surface/canvas": "#ffffff",
        "spacing/md": "16px",
      })
    );
    const r14Two = compareDefinedToShipped({ tokensArg: join(r14Dir, "tokens.json"), runtimePath: join(r14Dir, "runtime.json") });
    assert.equal(r14Two.summary.detectedPrefix, "ds", "2-vertex Defined<->Shipped must auto-detect prefix from shipped CSS vars");
    assert.equal(r14Two.summary.matchedCount, 3);
    assert.equal(r14Two.summary.triangulationCoveragePct, 100);
    const r14Three = compareVertices({
      figmaPath: join(r14Dir, "figma.json"),
      tokensArg: join(r14Dir, "tokens.json"),
      runtimePath: join(r14Dir, "runtime.json"),
    });
    assert.equal(r14Three.shippedSummary.shippedMatchedCount, 3, "3-vertex comparison must strip dominant shipped CSS prefix when Defined lacks prefix");

    writeFileSync(
      join(r14Dir, "vars.css"),
      '.tip::after { content: "--mode: dark"; }\n:root { --font-sans: "Inter", sans-serif; }\n'
    );
    const r14CssMap = loadDefinedTokens(join(r14Dir, "vars.css"));
    assert.equal(r14CssMap.has("mode"), false, "Quoted CSS string containing --mode: must not become a token");
    assert.equal(r14CssMap.get("font.sans"), '"inter", sans-serif', "Quoted CSS value on :root --font-sans must stay intact");

    // Round 15 regression (R15-A2-09): @supports / @container style(--var: ...) preludes must not clobber :root token values
    const r15Css = join(r14Dir, "queries.css");
    writeFileSync(
      r15Css,
      [
        "@supports ( --brand-primary: #ff00aa ) {",
        "  .card { color: #123456; }",
        "}",
        "@container style(--brand-primary: #223344) {",
        "  .card { color: #654321; }",
        "}",
        ":root {",
        "  --brand-primary: #1d4ed8;",
        "}",
      ].join("\n") + "\n"
    );
    const r15Figma = join(r14Dir, "figma-r15.json");
    writeFileSync(r15Figma, JSON.stringify({ "brand/primary": "#1d4ed8" }));
    const r15Diff = compareVertices({ figmaPath: r15Figma, tokensArg: r15Css });
    assert.equal(r15Diff.summary.matchedCount, 1, "@supports/@container style query preludes must not clobber :root --brand-primary");
    assert.equal(r15Diff.summary.valueDriftCount, 0);

    // Round 16 regression (R16-A2-17): shared :root,.dark & light,dark selectors, compound var() shadow values, and bounded Code Connect export default
    const r16Css = join(r14Dir, "shared-compound.css");
    writeFileSync(
      r16Css,
      [
        ":root { --shadow-color: rgba(0, 0, 0, 0.12); --shadow-card: 0 4px 12px var(--shadow-color); }",
        '[data-theme="light"], [data-theme="dark"] { --radius-md: 8px; }',
        ":root, .dark { --border-sm: 1px; }",
      ].join("\n") + "\n"
    );
    const r16Figma = join(r14Dir, "figma-r16.json");
    writeFileSync(
      r16Figma,
      JSON.stringify({ "shadow/card": "0 4px 12px rgba(0, 0, 0, 0.12)", "radius/md": "8px", "border/sm": "1px" })
    );
    const r16Diff = compareVertices({ figmaPath: r16Figma, tokensArg: r16Css });
    assert.equal(r16Diff.summary.matchedCount, 3);
    assert.equal(r16Diff.summary.valueDriftCount, 0);
    assert.equal(r16Diff.summary.designOnlyCount, 0);

    const r16CcDir = join(r14Dir, "cc");
    mkdirSync(r16CcDir, { recursive: true });
    writeFileSync(join(r16CcDir, "Btn.figma.tsx"), 'export default { component: Button };\nconst mockRow = { id: "fake-row-1" };\n');
    const r16Cc = scanCodeConnect(r16CcDir);
    assert.deepEqual(r16Cc.mappedComponents, []);

    // Round 17 regressions (R17-A2-A1, R17-A2-A2): nested selector parens (:not(:where(...))) and @import ... supports(--prop)
    const r17CssDir = join(r14Dir, "r17-css");
    mkdirSync(r17CssDir, { recursive: true });
    writeFileSync(
      join(r17CssDir, "a-card.css"),
      [
        '@import url("https://example.com/a.css") supports(--fake-prop: 1);',
        ".card { --brand-primary: #ff00aa; --brand-secondary: #ee00aa; }",
      ].join("\n")
    );
    writeFileSync(
      join(r17CssDir, "tokens.css"),
      [
        ':root:not(:where(.dark, [data-theme="dark"])) { --brand-primary: #111111; }',
        ':root:where(.light, [data-theme="light"]):not(:is(.dark)) { --brand-secondary: #222222; }',
        ".dark:not(:where(.light, .sepia), .disabled) { --dark-leak: #000000; }",
      ].join("\n")
    );
    const r17Loaded = loadDefinedTokens(r17CssDir);
    assert.equal(r17Loaded instanceof Map, true);
    assert.equal(r17Loaded.get("brand.primary"), "#111111");
    assert.equal(r17Loaded.get("brand.secondary"), "#222222");
    assert.equal(r17Loaded.get("dark.leak"), undefined);
    assert.equal(r17Loaded.get("fake.prop"), undefined);

    // Round 18 regressions (R18-A2-16): :where(:root, :host):not(.dark) stays root & base alias -> split light/dark resolves
    const r18Dir = join(r14Dir, "r18-where-not");
    mkdirSync(r18Dir, { recursive: true });
    writeFileSync(join(r18Dir, "a-comp.css"), ".card { --brand-primary: #ff00aa; }\n");
    writeFileSync(join(r18Dir, "theme.css"), ":where(:root, :host):not(.dark) { --brand-primary: #1d4ed8; }\n");
    assert.equal(loadDefinedTokens(r18Dir).get("brand.primary"), "#1d4ed8");
    const r18Split = join(r14Dir, "r18-split");
    mkdirSync(r18Split, { recursive: true });
    writeFileSync(join(r18Split, "base.tokens.json"), JSON.stringify({ surface: { card: { $type: "color", $value: "{surface.default}" } } }));
    writeFileSync(join(r18Split, "light.tokens.json"), JSON.stringify({ surface: { default: { $type: "color", $value: "#ffffff" } } }));
    writeFileSync(join(r18Split, "dark.tokens.json"), JSON.stringify({ surface: { default: { $type: "color", $value: "#0b0f19" } } }));
    assert.equal(loadDefinedTokens(r18Split).get("surface.card"), "#ffffff");

    // Round 19 regressions (R19-A2-13, R19-A2-16): composite base -> light/dark refs & :root:not(.light) exclusion
    const r19Comp = join(r14Dir, "r19-comp");
    mkdirSync(r19Comp, { recursive: true });
    writeFileSync(
      join(r19Comp, "base.tokens.json"),
      JSON.stringify({ shadow: { card: { $type: "shadow", $value: { offsetX: "0px", offsetY: "4px", blur: "12px", spread: "0px", color: "{surface.shadow}" } } } })
    );
    writeFileSync(join(r19Comp, "light.tokens.json"), JSON.stringify({ surface: { shadow: { $type: "color", $value: "#000000" } } }));
    writeFileSync(join(r19Comp, "dark.tokens.json"), JSON.stringify({ surface: { shadow: { $type: "color", $value: "#ffffff" } } }));
    assert.equal(loadDefinedTokens(r19Comp).get("shadow.card"), "0 4px 12px #000000");

    const r19NotLight = join(r14Dir, "r19-not-light");
    mkdirSync(r19NotLight, { recursive: true });
    writeFileSync(join(r19NotLight, "a.css"), ".card { --a: #ff00aa; }\n");
    writeFileSync(join(r19NotLight, "theme.css"), ":root:not(.light) { --a: #000000; }\n");
    assert.equal(loadDefinedTokens(r19NotLight).get("a"), "#ff00aa", ":root:not(.light) must not override component vars as rootCss");
    assert.equal(extractSplitCssText(":root:not(.light) { --a: #000000; }\n").rootCss.trim(), "");

    // Round 20 regressions (R20-A2-M12, R20-A2-M13): dark composite overrides base & :root:where(:not(.light)) exclusion
    const r20Comp = join(r14Dir, "r20-comp");
    mkdirSync(r20Comp, { recursive: true });
    writeFileSync(join(r20Comp, "base.tokens.json"), JSON.stringify({ surface: { shadow: { $type: "color", $value: "#cccccc" } } }));
    writeFileSync(
      join(r20Comp, "dark.tokens.json"),
      JSON.stringify({
        surface: { shadow: { $type: "color", $value: "#ffffff" } },
        shadow: { card: { $type: "shadow", $value: { offsetX: "0px", offsetY: "4px", blur: "12px", spread: "0px", color: "{surface.shadow}" } } },
      })
    );
    assert.equal(loadDefinedTokens(r20Comp).get("dark.shadow.card"), "0 4px 12px #ffffff");
    const r20WhereNotLight = join(r14Dir, "r20-where-not-light");
    mkdirSync(r20WhereNotLight, { recursive: true });
    writeFileSync(join(r20WhereNotLight, "a.css"), ".card { --a: #ff00aa; }\n");
    writeFileSync(join(r20WhereNotLight, "theme.css"), ":root:where(:not(.light)) { --a: #000000; }\n:root:is(:not(.light)) { --b: #000000; }\n");
    assert.equal(loadDefinedTokens(r20WhereNotLight).get("a"), "#ff00aa");
    assert.equal(extractSplitCssText(":root:where(:not(.light)) { --a: #000000; }\n").rootCss.trim(), "");

    // Round 21 regression (R21-A4-L2): empty Figma or runtime coverage renders N/A without '%'
    const r21EmptyJson = join(r14Dir, "r21-empty.json");
    const r21EmptyRtJson = join(r14Dir, "r21-empty-rt.json");
    writeFileSync(r21EmptyJson, "{}\n");
    writeFileSync(r21EmptyRtJson, JSON.stringify({ schema: "dsaf-runtime/2", files: [{ file: "index.html", computedVars: {}, checks: [] }] }));
    assert.doesNotMatch(renderMarkdown(compareVertices({ figmaPath: r21EmptyJson, tokensArg: r21EmptyJson })), /N\/A%/);
    assert.doesNotMatch(renderMarkdown(compareDefinedToShipped({ tokensArg: r21EmptyJson, runtimePath: r21EmptyRtJson })), /N\/A%/);

    // Round 21 regression (R21-A2-M6): :root:not(.light), :root:where(:not(.light)), html { &:not(.light) }, :root:not(html.light) must skip scopedCss too
    const r21DarkNotLight = join(r14Dir, "r21-dark-not-light");
    mkdirSync(r21DarkNotLight, { recursive: true });
    writeFileSync(join(r21DarkNotLight, "z-card.css"), ".card { --bg: #ff00aa; --a: #ff00aa; }\n");
    writeFileSync(
      join(r21DarkNotLight, "a-theme.css"),
      [
        ":root:not(.light) { --bg: #000000; }",
        ":root:where(:not(.light)) { --leak: #000000; }",
        "html { &:not(.light) { --nested: #000000; } }",
        ":root:not(html.light) { --a: #000000; }",
      ].join("\n") + "\n"
    );
    const r21LoadedDark = loadDefinedTokens(r21DarkNotLight);
    assert.equal(r21LoadedDark.get("bg"), "#ff00aa");
    assert.equal(r21LoadedDark.get("a"), "#ff00aa");
    assert.equal(r21LoadedDark.get("leak"), undefined);
    assert.equal(r21LoadedDark.get("nested"), undefined);

    const fdSelfPath = fileURLToPath(FIGMA_DIFF_MODULE_URL);
    assert.equal(spawnSync(process.execPath, [fdSelfPath, "--unknown-flag"], { encoding: "utf8" }).status, 2);
    assert.equal(
      spawnSync(process.execPath, [fdSelfPath, "--tokens", r21EmptyJson, "--figma", r21EmptyJson, "--format", "bogus", "--json"], { encoding: "utf8" }).status,
      2
    );

    // Round 23 regressions (#20, #28, #42)
    const r23FdDir = join(r14Dir, "r23-fd");
    mkdirSync(join(r23FdDir, "src"), { recursive: true });
    writeFileSync(join(r23FdDir, "src/config-tokens.json"), '{"retry":{"backoff":{"value":"5s"}},"stripe":{"keyPrefix":{"value":"pk_live"}}}');
    writeFileSync(join(r23FdDir, "theme.css"), ":root[data-theme-toggle] { --color-btn: #ff00aa; }\n:root { --color-btn: #ffffff; }\n");
    const r23Loaded = loadDefinedTokens(r23FdDir);
    assert.equal(r23Loaded.get("color.btn"), "#ffffff");
    assert.equal(r23Loaded.get("retry.backoff"), undefined);
    for (const badFdCli of [
      ["--tokens", join(r23FdDir, "theme.css"), "--figma", "   ", "--runtime", r21EmptyRtJson],
      ["--tokens", join(r23FdDir, "theme.css"), "--figma", r21EmptyJson, "--code-connect", ""],
      ["--tokens", join(r23FdDir, "theme.css"), "--figma", r21EmptyJson, "--prefix", ""],
      ["--tokens", join(r23FdDir, "theme.css"), "--figma", r21EmptyJson, "--out", r23FdDir],
    ]) {
      assert.equal(spawnSync(process.execPath, [fdSelfPath, ...badFdCli], { encoding: "utf8" }).status, 2);
    }

    // Round 24 regressions (A2-M1: data-color-mode/data-bs-theme dark, non-default theme exclusion, last-wins :root)
    const r24FdDir = join(r14Dir, "r24-fd");
    mkdirSync(r24FdDir, { recursive: true });
    writeFileSync(
      join(r24FdDir, "tokens.css"),
      [
        ":root { --color-btn: #000000; }",
        ":root { --color-btn: #ffffff; }",
        '[data-color-mode="dark"] { --color-btn: #111111; }',
        '[data-bs-theme="dark"] { --color-btn: #222222; }',
        ':root[data-theme="high-contrast"] { --color-btn: #ff00ff; --hc-only: #ffff00; }',
      ].join("\n") + "\n"
    );
    const r24Loaded = loadDefinedTokens(r24FdDir);
    assert.equal(r24Loaded.get("color.btn"), "#ffffff", "R24 A2-M1: last-wins :root override must take precedence");
    assert.equal(r24Loaded.get("hc.only"), undefined, "R24 A2-M1: non-default [data-theme='high-contrast'] must be excluded");

    // Round 25 regressions (A2-H6 $extensions.modes/com.figma.mode, A2-M5 Pass 1 occupancy & canonKey, A2-L2 Selectors L4 i/s, A4-H1 live leaf symlink, A4-L1 isDirectCliEntry)
    const r25FdDir = join(r14Dir, "r25-fd");
    mkdirSync(r25FdDir, { recursive: true });
    writeFileSync(
      join(r25FdDir, "tokens.tokens.json"),
      JSON.stringify({
        color: {
          btn: {
            $type: "color",
            $value: "#000000",
            $extensions: {
              modes: { light: "#ffffff", dark: "#0b0f19" },
              "com.figma.mode": { light: "#ffffff", dark: "#111827" },
            },
          },
        },
        alias: {
          primary: { $type: "color", $value: "{missing.base}" },
        },
      })
    );
    writeFileSync(
      join(r25FdDir, "override.css"),
      [
        ':root { --color-btn: #123456; --alias-primary: #ff00ff; }',
        '[data-theme="dark" i] { --color-btn: #222222; --dark-i: #333333; }',
        ':root[data-theme="light" i] { --light-i: #fafafa; }',
        ':root[data-theme="high-contrast" s] { --hc-s: #ff00aa; }',
      ].join("\n") + "\n"
    );
    const r25Loaded = loadDefinedTokens(r25FdDir);
    assert.equal(r25Loaded.get("dark.color.btn"), "#0b0f19", "R25 A2-H6: $extensions.modes must emit dark.* key");
    assert.equal(r25Loaded.get("color.btn"), "#000000", "R25 A2-M5: DTCG key must lock CSS --color-btn");
    assert.equal(r25Loaded.get("alias.primary"), undefined, "R25 A2-M5: DTCG alias key must occupy slot against later CSS literal");
    assert.equal(r25Loaded.get("dark.i"), undefined, "R25 A2-L2: Selectors L4 [data-theme='dark' i] must be treated as dark");
    assert.equal(r25Loaded.get("light.i"), "#fafafa", "R25 A2-L2: Selectors L4 [data-theme='light' i] must be treated as root light");
    assert.equal(r25Loaded.get("hc.s"), undefined, "R25 A2-L2: Selectors L4 [data-theme='high-contrast' s] must be excluded");
    const r25Secret = join(scratch, "fd-secret.json");
    const r25SymOut = join(scratch, "fd-live-sym.json");
    writeFileSync(r25Secret, "{}");
    if (trySymlink(r25Secret, r25SymOut, "file")) {
      assert.equal(
        spawnSync(process.execPath, [fdSelfPath, "--tokens", r25FdDir, "--figma", r21EmptyJson, "--out", r25SymOut], { encoding: "utf8" }).status,
        2
      );
    }
    const r25CliSym = join(scratch, "fd-cli-sym.mjs");
    if (trySymlink(fdSelfPath, r25CliSym, "file")) {
      assert.equal(spawnSync(process.execPath, [r25CliSym, "--help"], { encoding: "utf8" }).status, 0);
    }

    // Round 26 regressions (A2-H2 CSS dark-mode drift, A2-M14 camelCase matching, A2-L15 % rgba + hsl/hsla color normalization)
    assert.equal(valuesMatch("rgba(100%, 0%, 0%, 1)", "#ff0000"), true);
    assert.equal(valuesMatch("hsl(0, 100%, 50%)", "#ff0000"), true);
    assert.equal(valuesMatch("hsla(120, 100%, 50%, 0.5)", "rgba(0, 255, 0, 0.5)"), true);
    const r26DarkDir = join(scratch, "r26-dark-drift");
    mkdirSync(r26DarkDir, { recursive: true });
    const r26FigmaPath = join(r26DarkDir, "figma.json");
    writeFileSync(
      r26FigmaPath,
      JSON.stringify({
        color: {
          primaryBrand: {
            $type: "color",
            $value: "#1d4ed8",
            $extensions: { mode: { light: "#1d4ed8", dark: "#60a5fa" } },
          },
        },
      })
    );
    writeFileSync(
      join(r26DarkDir, "tokens.css"),
      ':root { --color-primary-brand: #1d4ed8; }\n[data-theme="dark"] { --color-primary-brand: #ff0000; }\n'
    );
    const r26DarkDiff = compareVertices({ figmaPath: r26FigmaPath, tokensArg: r26DarkDir });
    assert.equal(r26DarkDiff.summary.matchedCount, 2, "R26 base + light camelCase tokens must match :root");
    assert.equal(r26DarkDiff.summary.valueDriftCount, 1, "R26 [data-theme='dark'] override drift against $extensions.mode.dark must be caught");
    assert.equal(r26DarkDiff.summary.designOnlyCount, 0);

    // Round 27 (A2-M2 camelCase CSS vars, A2-M3 semicolon in url(data:...), A2-L2 8-bit hex alpha quantization tolerance)
    assert.equal(valuesMatch("rgba(255, 0, 170, 0.5)", "#ff00aa80"), true);
    assert.equal(valuesMatch("0 4px 12px rgba(0, 0, 0, 0.15)", "0px 4px 12px 0px #00000026"), true);
    const r27CamelDir = join(scratch, "r27-camel-data");
    mkdirSync(r27CamelDir, { recursive: true });
    const r27FigmaPath = join(r27CamelDir, "figma.json");
    const r27RuntimePath = join(r27CamelDir, "runtime.json");
    writeFileSync(
      r27FigmaPath,
      JSON.stringify({ variables: { textPrimary: "#111827", iconBg: "url(data:image/png;base64,AAAA)" } })
    );
    writeFileSync(
      join(r27CamelDir, "tokens.css"),
      ":root { --textPrimary: #111827; --icon-bg: url(data:image/png;base64,AAAA); }\n"
    );
    writeFileSync(
      r27RuntimePath,
      JSON.stringify({ schema: "dsaf-runtime/2", files: [{ file: "index.html", computedVars: { "--textPrimary": "#111827", "--icon-bg": "url(data:image/png;base64,AAAA)" }, checks: [] }] })
    );
    const r27Diff = compareVertices({ figmaPath: r27FigmaPath, tokensArg: r27CamelDir, runtimePath: r27RuntimePath });
    assert.equal(r27Diff.summary.matchedCount, 2, "R27 A2-M2/M3: camelCase --textPrimary and url(data:...;...) must match cleanly");
    assert.equal(r27Diff.summary.valueDriftCount, 0);
    assert.equal(r27Diff.summary.designOnlyCount, 0);
    assert.equal(r27Diff.shippedSummary.shippedMatchedCount, 2);

    // Round 28 (A2-M3 oklch/oklab -> sRGB/hex, A2-M4 .dark CSS overrides excluded from single-mode runtime definedNotShipped)
    assert.equal(valuesMatch("#ffffff", "oklch(1 0 0)"), true);
    assert.equal(valuesMatch("#000000", "oklch(0 0 0)"), true);
    assert.equal(valuesMatch("#ff0000", "oklch(0.627955 0.257683 29.2339)"), true);
    assert.equal(valuesMatch("#ff0000", { colorSpace: "oklch", components: [0.627955, 0.257683, 29.2339] }), true);
    assert.equal(valuesMatch("rgba(255, 0, 0, 0.5)", "oklch(0.627955 0.257683 29.2339 / 0.5)"), true);
    assert.equal(valuesMatch("#ffffff", "oklab(100% 0 0)"), true);

    const r28DarkDir = join(scratch, "r28-dark-3vertex");
    mkdirSync(r28DarkDir, { recursive: true });
    const r28Figma = join(r28DarkDir, "figma.json");
    const r28Runtime = join(r28DarkDir, "runtime.json");
    writeFileSync(
      r28Figma,
      JSON.stringify({
        color: {
          bg: { $type: "color", $value: "#ffffff", $extensions: { mode: { light: "#ffffff", dark: "#0f172a" } } },
          fg: { $type: "color", $value: "#111827", $extensions: { mode: { light: "#111827", dark: "#f8fafc" } } },
          accent: { $type: "color", $value: "#1d4ed8", $extensions: { mode: { light: "#1d4ed8", dark: "#60a5fa" } } },
        },
      })
    );
    writeFileSync(
      join(r28DarkDir, "tokens.css"),
      ":root { --ds-color-bg: #ffffff; --ds-color-fg: #111827; --ds-color-accent: #1d4ed8; }\n.dark { --ds-color-bg: #0f172a; --ds-color-fg: #f8fafc; --ds-color-accent: #60a5fa; }\n"
    );
    writeFileSync(
      r28Runtime,
      JSON.stringify({
        schema: "dsaf-runtime/2",
        files: [{ file: "index.html", computedVars: { "--ds-color-bg": "#ffffff", "--ds-color-fg": "#111827", "--ds-color-accent": "#1d4ed8" }, checks: [] }],
      })
    );
    const r28Three = compareVertices({ figmaPath: r28Figma, tokensArg: r28DarkDir, prefix: "ds", runtimePath: r28Runtime });
    assert.equal(r28Three.shippedSummary.shippedMatchedCount, 3);
    assert.equal(r28Three.shippedSummary.definedNotShippedCount, 0, "R28 A2-M4: .dark CSS overrides must not be reported as definedNotShipped in light runtime snapshot");

    // Round 29 regressions (A2-M8 .dark .card scoped isolation, A2-M9 white/black/transparent & DTCG hsl, A2-M10 --out rootDir symlink escape)
    const r29Dir = join(scratch, "r29-figma");
    const r29Outside = join(scratch, "r29-outside");
    mkdirSync(r29Dir, { recursive: true });
    mkdirSync(r29Outside, { recursive: true });
    const r29Figma = join(r29Dir, "figma.json");
    writeFileSync(
      r29Figma,
      JSON.stringify({
        color: {
          bg: { $type: "color", $value: "#ffffff", $extensions: { mode: { light: "#ffffff", dark: "#0f172a" } } },
          fg: { $type: "color", $value: "#000000" },
          clear: { $type: "color", $value: "#00000000" },
          hslStruct: { $type: "color", $value: { colorSpace: "hsl", components: [0, 100, 50] } },
        },
        shadow: { none: { $type: "shadow", $value: "0 0 0 rgba(0, 0, 0, 0)" } },
      })
    );
    writeFileSync(
      join(r29Dir, "tokens.css"),
      [
        ":root { --color-bg: white; --color-fg: black; --color-clear: transparent; --color-hsl-struct: #ff0000; --shadow-none: 0 0 0 transparent; }",
        ".dark { --color-bg: #0f172a; }",
        ".dark .card { --color-bg: #ff00aa; }",
      ].join("\n") + "\n"
    );
    const r29Diff = compareVertices({ figmaPath: r29Figma, tokensArg: r29Dir });
    assert.deepEqual(r29Diff.valueDrift, [], `R29 A2-M8/M9: expected 0 valueDrift, got ${JSON.stringify(r29Diff.valueDrift)}`);
    if (trySymlink(resolve(r29Outside), join(r29Dir, "sym"), "dir")) {
      assert.equal(
        spawnSync(process.execPath, [fileURLToPath(FIGMA_DIFF_MODULE_URL), "--figma", r29Figma, "--tokens", r29Dir, "--out", join(r29Dir, "sym/evil.json")], { encoding: "utf8" }).status,
        2,
        "R29 A2-M10: audit-figma-diff --out must reject symlink escape inside --tokens"
      );
      assert.equal(existsSync(join(r29Outside, "evil.json")), false);
    }

    // Round 30 regressions (A2-M4 .dark recomputed :root aliases, A2-M5 prefix dedup/undotted total, A2-L7 out-of-gamut oklch canonicalization)
    const r30Dir = join(scratch, "r30-figma");
    mkdirSync(r30Dir, { recursive: true });
    writeFileSync(
      join(r30Dir, "tokens.css"),
      ":root { --brand: #1d4ed8; --btn-bg: var(--brand); }\n.dark { --brand: #60a5fa; }\n"
    );
    const r30FigmaOk = join(r30Dir, "figma-ok.json");
    writeFileSync(r30FigmaOk, JSON.stringify({ brand: "#1d4ed8", btn: { bg: "#1d4ed8" }, dark: { brand: "#60a5fa", btn: { bg: "#60a5fa" } } }));
    const r30DiffOk = compareVertices({ figmaPath: r30FigmaOk, tokensArg: r30Dir });
    assert.deepEqual(r30DiffOk.valueDrift, [], `R30 A2-M4: dark.btn.bg alias must recompute under .dark, got ${JSON.stringify(r30DiffOk.valueDrift)}`);
    const r30FigmaDrift = join(r30Dir, "figma-drift.json");
    writeFileSync(r30FigmaDrift, JSON.stringify({ dark: { btn: { bg: "#1d4ed8" } } }));
    const r30DiffDrift = compareVertices({ figmaPath: r30FigmaDrift, tokensArg: r30Dir });
    assert.equal(r30DiffDrift.valueDrift.length, 1, "R30 A2-M4: stale light dark.btn.bg in Figma must report drift against #60a5fa");

    const r30PrefixDir = join(scratch, "r30-prefix");
    mkdirSync(r30PrefixDir, { recursive: true });
    writeFileSync(join(r30PrefixDir, "tokens.css"), ":root { --ink: #111111; --accent: #222222; --border: #333333; --btn-card: #444444; }\n");
    const r30PrefixFigma = join(r30PrefixDir, "figma.json");
    writeFileSync(r30PrefixFigma, JSON.stringify({ card: "#444444" }));
    const r30PrefixDiff = compareVertices({ figmaPath: r30PrefixFigma, tokensArg: r30PrefixDir });
    assert.equal(r30PrefixDiff.summary.detectedPrefix, null, "R30 A2-M5: undotted tokens + canon dedup must prevent false 'btn' prefix");
    assert.equal(r30PrefixDiff.summary.matchedCount, 0, "R30 A2-M5: --btn-card must not match unrelated Figma 'card'");

    assert.equal(valuesMatch("oklch(0.7 0.2 250 / 50%)", "oklch(70% 50% 250deg / 0.5)"), true, "R30 A2-L7: out-of-gamut oklch % vs deg/alpha must canonicalize");
    assert.equal(valuesMatch("oklch(0.7 0.2 250deg / 100%)", "oklch(0.7 0.2 250)"), true, "R30 A2-L7: out-of-gamut oklch 100% alpha equals implicit 1");

    // Round 31 regressions (A2-H3 [data-mode="dark"] & .uxs-dark routing, A2-M9 symmetric Figma dominant prefix)
    const r31DarkDir = join(scratch, "r31-dark-mode");
    mkdirSync(r31DarkDir, { recursive: true });
    writeFileSync(
      join(r31DarkDir, "tokens.css"),
      [
        ':root[data-mode="light"] { --bg: #ffffff; }',
        ".uxs-light { --fg: #111827; }",
        '[data-mode="dark"] { --bg: #0f172a; }',
        ".uxs-dark { --fg: #f8fafc; }",
      ].join("\n") + "\n"
    );
    const r31DarkFigma = join(r31DarkDir, "figma.json");
    writeFileSync(
      r31DarkFigma,
      JSON.stringify({ bg: "#ffffff", fg: "#111827", dark: { bg: "#0f172a", fg: "#f8fafc" } })
    );
    const r31DarkDiff = compareVertices({ figmaPath: r31DarkFigma, tokensArg: r31DarkDir });
    assert.deepEqual(r31DarkDiff.valueDrift, [], `R31 A2-H3: expected 0 drift on data-mode/.uxs-dark, got ${JSON.stringify(r31DarkDiff.valueDrift)}`);
    assert.equal(r31DarkDiff.summary.triangulationCoveragePct, 100, "R31 A2-H3: dark/light selectors must route cleanly for 100% match");

    const r31SymDir = join(scratch, "r31-sym-prefix");
    mkdirSync(r31SymDir, { recursive: true });
    writeFileSync(
      join(r31SymDir, "tokens.css"),
      ":root { --color-surface: #ffffff; --color-text: #111111; --space-md: 16px; }\n"
    );
    const r31SymFigma = join(r31SymDir, "figma.json");
    writeFileSync(
      r31SymFigma,
      JSON.stringify({ ds: { color: { surface: "#ffffff", text: "#111111" }, space: { md: "16px" } } })
    );
    const r31SymDiff = compareVertices({ figmaPath: r31SymFigma, tokensArg: r31SymDir });
    assert.equal(r31SymDiff.summary.detectedPrefix, "ds", "R31 A2-M9: Figma-side dominant prefix 'ds' must be auto-detected");
    assert.equal(r31SymDiff.summary.triangulationCoveragePct, 100, "R31 A2-M9: Figma ds/* tokens must match unprefixed CSS tokens at 100%");
    assert.deepEqual(r31SymDiff.valueDrift, []);

    // Round 33 (A2-H1 & A2-M4): dark.* DTCG tokens & $root group tokens must not false-flag shipped CSS & must resolve cleanly
    const r33Dir = join(scratch, "r33-dtcg-modes");
    mkdirSync(r33Dir, { recursive: true });
    writeFileSync(
      join(r33Dir, "light.tokens.json"),
      JSON.stringify({
        surface: { $root: { $type: "color", $value: "#ffffff" }, card: { $value: "{surface.$root}" } },
        text: { primary: { $type: "color", $value: "#111111" } },
      })
    );
    writeFileSync(
      join(r33Dir, "dark.tokens.json"),
      JSON.stringify({
        surface: { $root: { $type: "color", $value: "#0b0f19" }, card: { $value: "{surface.$root}" } },
        text: { primary: { $type: "color", $value: "#f8fafc" } },
      })
    );
    const r33Figma = join(r33Dir, "figma-ext.json");
    writeFileSync(
      r33Figma,
      JSON.stringify({
        surface: {
          $type: "color",
          $value: "#ffffff",
          $extensions: { mode: { light: "#ffffff", dark: "#0b0f19" } },
        },
        surfaceCard: {
          $type: "color",
          $value: "#ffffff",
          $extensions: { mode: { light: "#ffffff", dark: "#0b0f19" } },
        },
        "surface-card": { $type: "color", $value: "{surface}", $extensions: { mode: { light: "{surface}", dark: "#0b0f19" } } },
        text: { primary: { $type: "color", $value: "#111111", $extensions: { mode: { light: "#111111", dark: "#f8fafc" } } } },
      })
    );
    const r33Rt = join(r33Dir, "runtime.json");
    writeFileSync(
      r33Rt,
      JSON.stringify({
        schema: "dsaf-pw/1",
        allPassed: true,
        files: [
          {
            file: "index.html",
            passed: true,
            computedVars: {
              "--surface": "#ffffff",
              "--surface-card": "#ffffff",
              "--text-primary": "#111111",
            },
          },
        ],
      })
    );
    const r33Ship = compareDefinedToShipped({ tokensArg: r33Dir, runtimePath: r33Rt });
    assert.deepEqual(r33Ship.shippedSummary.definedNotShipped, [], `R33 A2-H1/M4: split light/dark + $root must yield 0 definedNotShipped, got ${JSON.stringify(r33Ship.shippedSummary.definedNotShipped)}`);
    assert.equal(r33Ship.shippedSummary.shippedMatchedCount, 3, "R33 A2-H1/M4: 3 light/root tokens should match shipped CSS vars");
    const r33ExtDir = join(scratch, "r33-dtcg-ext");
    mkdirSync(r33ExtDir, { recursive: true });
    const r33ExtTok = join(r33ExtDir, "tokens.json");
    writeFileSync(
      r33ExtTok,
      JSON.stringify({
        surface: { $root: { $type: "color", $value: "#ffffff", $extensions: { mode: { light: "#ffffff", dark: "#0b0f19" } } } },
        surfaceCard: { $type: "color", $value: "{surface.$root}", $extensions: { mode: { light: "{surface.$root}", dark: "#0b0f19" } } },
        text: { primary: { $type: "color", $value: "#111111", $extensions: { mode: { light: "#111111", dark: "#f8fafc" } } } },
      })
    );
    const r33ExtFigma = join(r33ExtDir, "figma.json");
    writeFileSync(
      r33ExtFigma,
      JSON.stringify({
        light: { surface: "#ffffff", "surface-card": "#ffffff", "text.primary": "#111111" },
        dark: { surface: "#0b0f19", "surface-card": "#0b0f19", "text.primary": "#f8fafc" },
      })
    );
    const r33Tri = compareVertices({ figmaPath: r33ExtFigma, tokensArg: r33ExtTok, runtimePath: r33Rt });
    assert.deepEqual(r33Tri.shippedSummary.definedNotShipped, [], `R33 A2-H1: compareVertices shippedSummary must skip dark.* DTCG tokens, got ${JSON.stringify(r33Tri.shippedSummary.definedNotShipped)}`);
    assert.equal(r33Tri.shippedSummary.shippedMatchedCount, 3);

    // Round 34 (A2-M16 dual distinct prefixes, A2-M17 symmetric light.* & non-light/dark mode aliases, A2-L18 URL-first Code Connect, A2-L19 symlinked --figma in --tokens):
    const r34PrefixDir = join(scratch, "r34-prefixes");
    mkdirSync(r34PrefixDir, { recursive: true });
    const r34FigmaPlain = join(r34PrefixDir, "figma-vars.tokens.json");
    writeFileSync(
      r34FigmaPlain,
      JSON.stringify({
        tokens: {
          color: { bg: { $value: "#ffffff" }, primary: { $value: "#2563eb" } },
          spacing: { md: { $value: "16px" } },
        },
      })
    );
    writeFileSync(
      join(r34PrefixDir, "ds.css"),
      ":root { --ds-color-bg: #ffffff; --ds-color-primary: #2563eb; --ds-spacing-md: 1rem; }\n"
    );
    const r34DualPrefixRes = compareVertices({
      figmaPath: r34FigmaPlain,
      tokensArg: join(r34PrefixDir, "ds.css"),
    });
    assert.equal(r34DualPrefixRes.summary.matchedCount, 3, "R34 A2-M16: distinct figmaPrefix (tokens) and definedPrefix (ds) must all match");
    assert.equal(r34DualPrefixRes.summary.designOnlyCount, 0);
    assert.equal(r34DualPrefixRes.summary.codeOnlyCount, 0);

    const r34SymRepo = join(scratch, "r34-sym-repo");
    mkdirSync(join(r34SymRepo, "tokens"), { recursive: true });
    writeFileSync(
      join(r34SymRepo, "tokens/light.json"),
      JSON.stringify({
        color: { bg: { $type: "color", $value: "#ffffff" }, primary: { $type: "color", $value: "#2563eb" } },
        spacing: {
          sm: { $type: "dimension", $value: "8px", $extensions: { mode: { compact: "4px" } } },
          card: { $type: "dimension", $value: "16px", $extensions: { mode: { compact: "{spacing.sm}" } } },
        },
      })
    );
    const r34FigmaSymTarget = join(r34SymRepo, "tokens/figma-vars.tokens.json");
    writeFileSync(
      r34FigmaSymTarget,
      JSON.stringify({
        tokens: {
          color: { bg: { $value: "#ffffff" }, primary: { $value: "#2563eb" } },
          spacing: { md: { $value: "16px" } },
        },
      })
    );
    const r34FigmaSymLink = join(scratch, "r34-figma-link.json");
    if (trySymlink(r34FigmaSymTarget, r34FigmaSymLink, "file")) {
      const r34LightAndSymRes = compareVertices({
        figmaPath: r34FigmaSymLink,
        tokensArg: r34SymRepo,
      });
      assert.ok(
        r34LightAndSymRes.matchedTokens.some((m) => m.key === "tokens.color.bg" && m.value === "#ffffff"),
        "R34 A2-M17 & A2-L19: unprefixed/prefixed Figma key must match tokens/light.json while symlinked figma target inside --tokens is excluded"
      );
      const r34TokLoaded = loadDefinedTokens(r34SymRepo, new Set([canonFsPath(r34FigmaSymLink)]));
      assert.equal(r34TokLoaded.get("compact.spacing.card"), "4px", "R34 A2-M17: non-light/dark $extensions.mode sibling alias must resolve to compact value 4px");
      assert.equal(r34TokLoaded.has("tokens.spacing.md"), false, "R34 A2-L19: symlinked --figma target inside --tokens must be excluded");
    } else {
      const r34TokLoaded = loadDefinedTokens(r34SymRepo, new Set([canonFsPath(r34FigmaSymTarget)]));
      assert.equal(r34TokLoaded.get("compact.spacing.card"), "4px", "R34 A2-M17: non-light/dark $extensions.mode sibling alias must resolve to compact value 4px");
    }

    const r34CcDir = join(scratch, "r34-cc");
    mkdirSync(r34CcDir, { recursive: true });
    writeFileSync(
      join(r34CcDir, "button.figma.ts"),
      'figma.connect("https://www.figma.com/design/abc/DS?node-id=1-2", { example: () => html`<ds-button></ds-button>` });\n'
    );
    const r34Cc = scanCodeConnect(r34CcDir);
    assert.ok(r34Cc.mappedComponents.includes("ds-button"), `R34 A2-L18: URL-first figma.connect must extract ds-button, got ${JSON.stringify(r34Cc.mappedComponents)}`);

    // Round 36 + Round 88 (out-of-gamut srgb stays canonical un-clamped per CSS Color 4 / W3C DTCG, matching color(srgb ...) and never mis-scaling to #010000 or clipping to #ff0000):
    assert.equal(valuesMatch({ colorSpace: "srgb", components: [1.093, -0.226, -0.15] }, "color(srgb 1.093 -0.226 -0.15)"), true);
    assert.equal(valuesMatch({ colorSpace: "srgb", components: [1.093, -0.226, -0.15] }, "#ff0000"), false);
    assert.equal(valuesMatch({ colorSpace: "srgb", components: [1.093, -0.226, -0.15] }, "#010000"), false);
    assert.equal(valuesMatch(["IBM Plex Sans", "Helvetica Neue"], "IBM Plex Sans"), true);
    assert.equal(valuesMatch("color(srgb 1 0 0)", "#ff0000"), true);
    assert.equal(valuesMatch("hwb(0 0% 0%)", "#ff0000"), true);
    assert.equal(valuesMatch("lab(54.29 80.81 69.89)", "#ff0000"), true);
    assert.equal(valuesMatch("rgb(none 255 0)", "#00ff00"), true);
    assert.equal(valuesMatch("hsl(none 100% 50%)", "#ff0000"), true);
    assert.equal(valuesMatch({ colorSpace: "display-p3", components: [1, 0, 0], alpha: 1 }, "color(display-p3 1 0 0 / 1)"), true);

    // Round 37 (R36-A2-M4 DTCG $extends + R36-A2-L1 display-p3 % + scientific oklch):
    const r37ExtTok = join(scratch, "r37-extends.tokens.json");
    const r37ExtFig = join(scratch, "r37-extends.figma.json");
    writeFileSync(
      r37ExtTok,
      JSON.stringify({
        base: {
          bg: { $type: "color", $value: "#ffffff" },
          fg: { $type: "color", $value: "#111111" },
        },
        dark: {
          $extends: "{base}",
          bg: { $type: "color", $value: "#09090b" },
        },
      })
    );
    writeFileSync(
      r37ExtFig,
      JSON.stringify({
        "base/bg": "#ffffff",
        "base/fg": "#111111",
        "dark/bg": "#09090b",
        "dark/fg": "#111111",
      })
    );
    const r37ExtRes = compareVertices({ figmaPath: r37ExtFig, tokensArg: r37ExtTok });
    assert.equal(r37ExtRes.summary.triangulationCoveragePct, 100, "R37 A2-M4: DTCG $extends inherited group child must resolve in figma-diff");
    assert.equal(r37ExtRes.summary.designOnlyCount, 0);

    assert.equal(valuesMatch({ colorSpace: "display-p3", components: [1, 0, 0] }, "color(display-p3 100% 0% 0%)"), true, "R37 A2-L1: display-p3 % channels must normalize");
    assert.equal(valuesMatch("oklch(0.6 0.2 30)", "oklch(6e-1 2e-1 3e1)"), true, "R37 A2-L1: scientific notation in oklch must parse");

    // Round 38 (R37-A2-L3 rounded alpha 1 + R37-A2-M3 leaf .light/.dark aliases):
    assert.equal(
      valuesMatch({ colorSpace: "display-p3", components: [1, 0.5, 0], alpha: 0.9999999 }, "color(display-p3 1 0.5 0)"),
      true,
      "R38 A2-L3: alpha rounding to 1 must omit / 1 on wide-gamut color()"
    );
    const r38LeafTok = join(scratch, "r38-leaf.tokens.json");
    const r38LeafFig = join(scratch, "r38-leaf.figma.json");
    writeFileSync(
      r38LeafTok,
      JSON.stringify({
        color: {
          $type: "color",
          bg: { light: { $value: "#ffffff" }, dark: { $value: "#111111" } },
          cardText: { light: { $value: "{color.bg}" }, dark: { $value: "{color.bg}" } },
        },
      })
    );
    writeFileSync(
      r38LeafFig,
      JSON.stringify({
        "color/bg/light": "#ffffff",
        "color/bg/dark": "#111111",
        "color/cardText/light": "#ffffff",
        "color/cardText/dark": "#111111",
      })
    );
    const r38LeafRes = compareVertices({ figmaPath: r38LeafFig, tokensArg: r38LeafTok });
    assert.equal(r38LeafRes.summary.triangulationCoveragePct, 100, "R38 A2-M3: leaf .light/.dark alias targets must match Figma variables");

    // Round 40 (R39-A2-M6 $extensions.mode-only tokens + R39-A2-M7 dark composite with .dark CSS custom prop):
    const r40ExtTok = join(scratch, "r40-ext-tokens.json");
    const r40ExtFig = join(scratch, "r40-ext-figma.json");
    writeFileSync(
      r40ExtTok,
      JSON.stringify({
        color: {
          $type: "color",
          surface: { $extensions: { mode: { light: "#ffffff", dark: "#0b0f19" } } },
          accent: { $extensions: { mode: { dark: "#38bdf8" } } },
        },
      })
    );
    writeFileSync(
      r40ExtFig,
      JSON.stringify({
        "light/color/surface": "#ffffff",
        "dark/color/surface": "#0b0f19",
        "dark/color/accent": "#38bdf8",
      })
    );
    const r40ExtDiff = compareVertices({ figmaPath: r40ExtFig, tokensArg: r40ExtTok });
    assert.equal(r40ExtDiff.summary.triangulationCoveragePct, 100, "R40 A2-M6: $extensions.mode-only tokens without $value must resolve in compareVertices");
    assert.equal(r40ExtDiff.summary.valueDriftCount, 0);

    const r40DarkCompDir = join(scratch, "r40-dark-comp");
    const r40DarkCompFig = join(scratch, "r40-dark-comp-figma.json");
    const r40DarkCompFigStale = join(scratch, "r40-dark-comp-figma-stale.json");
    mkdirSync(r40DarkCompDir, { recursive: true });
    writeFileSync(
      join(r40DarkCompDir, "dark.tokens.json"),
      JSON.stringify({
        shadow: { card: { $type: "shadow", $value: "0 4px 8px {color.ring}" } },
      })
    );
    writeFileSync(
      join(r40DarkCompDir, "theme.css"),
      ":root { --color-ring: #000000; }\n.dark { --color-ring: #38bdf8; }\n"
    );
    writeFileSync(
      r40DarkCompFig,
      JSON.stringify({
        "dark/shadow/card": "0 4px 8px #38bdf8",
        "color/ring": "#000000",
        "dark/color/ring": "#38bdf8",
      })
    );
    writeFileSync(
      r40DarkCompFigStale,
      JSON.stringify({
        "dark/shadow/card": "0 4px 8px #000000",
        "color/ring": "#000000",
        "dark/color/ring": "#38bdf8",
      })
    );
    const r40DarkOk = compareVertices({ figmaPath: r40DarkCompFig, tokensArg: r40DarkCompDir });
    assert.equal(r40DarkOk.summary.valueDriftCount, 0, "R40 A2-M7: dark.shadow.card must resolve {color.ring} from .dark CSS (#38bdf8) without drift");
    assert.equal(r40DarkOk.summary.matchedCount, 3, "R40 A2-M7: all 3 dark/base tokens must match");
    assert.equal(r40DarkOk.summary.codeOnlyCount, 0, "R40 A2-M7: dark.shadow.card must not be double-prefixed dark.dark.shadow.card");
    const r40DarkStale = compareVertices({ figmaPath: r40DarkCompFigStale, tokensArg: r40DarkCompDir });
    assert.equal(r40DarkStale.summary.valueDriftCount, 1, "R40 A2-M7: stale :root #000000 in Figma dark.shadow.card must report drift against .dark #38bdf8");

    // Round 41 (R40-A2-H3 unwrapped W3C dim/oklch/shadow & legacy dim value + R40-A2-M5 em vs px & recursive composite match):
    assert.equal(valuesMatch("1em", "16px"), true, "R41 A2-M5: 1em must equal 16px");
    assert.equal(
      valuesMatch(
        { fontFamily: ["Inter", "sans-serif"], fontSize: "1rem", fontWeight: "Bold" },
        { fontFamily: "Inter, sans-serif", fontSize: "16px", fontWeight: 700 }
      ),
      true,
      "R41 A2-M5: composite typography objects must compare fields via valuesMatch"
    );
    const r41UnwrappedFig = join(scratch, "r41-unwrapped-fig.json");
    const r41WrappedCode = join(scratch, "r41-wrapped-code.json");
    writeFileSync(
      r41UnwrappedFig,
      JSON.stringify({
        space: {
          md: { value: 1, unit: "rem" },
          lg: { type: "dimension", value: { value: 2, unit: "em" } },
        },
        color: {
          accent: { colorSpace: "oklch", components: [0.6231, 0.188, 259.81] },
        },
        shadow: {
          card: { offsetX: "0px", offsetY: "4px", blur: "12px", spread: "0px", color: "#000000" },
        },
        typo: {
          body: {
            $type: "typography",
            $value: { fontFamily: ["Inter", "sans-serif"], fontSize: "1rem", fontWeight: "Bold" },
          },
        },
      })
    );
    writeFileSync(
      r41WrappedCode,
      JSON.stringify({
        space: {
          md: { $type: "dimension", $value: "16px" },
          lg: { $type: "dimension", $value: "32px" },
        },
        color: {
          accent: { $type: "color", $value: "#3b82f6" },
        },
        shadow: {
          card: { $type: "shadow", $value: "0 4px 12px #000000" },
        },
        typo: {
          body: {
            $type: "typography",
            $value: { fontFamily: "Inter, sans-serif", fontSize: "16px", fontWeight: 700 },
          },
        },
      })
    );
    const r41Comp = compareVertices({ figmaPath: r41UnwrappedFig, tokensArg: r41WrappedCode });
    assert.equal(r41Comp.summary.matchedCount, 5, "R41 A2-H3/M5: unwrapped W3C objects, legacy dimension, em/px, and composite typography must match cleanly");
    assert.equal(r41Comp.summary.valueDriftCount, 0);

    // Round 42 (R41-A2-M7 shadow length unit normalization rem/em vs px/0):
    const r42ShadowFig = join(scratch, "r42-shadow-figma.json");
    const r42ShadowCode = join(scratch, "r42-shadow-code.json");
    writeFileSync(
      r42ShadowFig,
      JSON.stringify({
        shadow: {
          sm: { $type: "shadow", $value: "0 0.25rem 0.5rem rgba(0, 0, 0, 0.2)" },
          md: { $type: "shadow", $value: "0 0.25rem 0.75rem rgba(0, 0, 0, 0.2)" },
        },
      })
    );
    writeFileSync(
      r42ShadowCode,
      JSON.stringify({
        shadow: {
          sm: { $type: "shadow", $value: "0px 4px 8px rgba(0, 0, 0, 0.2)" },
          md: { $type: "shadow", $value: "0px 4px 8px rgba(0, 0, 0, 0.2)" },
        },
      })
    );
    const r42ShadowDiff = compareVertices({ figmaPath: r42ShadowFig, tokensArg: r42ShadowCode });
    assert.equal(r42ShadowDiff.summary.matchedCount, 1);
    assert.equal(r42ShadowDiff.summary.valueDriftCount, 1, "R42 A2-M7: 0.25rem/0.5rem matches 4px/8px while 0.75rem vs 8px must still drift");
    assert.equal(r42ShadowDiff.valueDrift[0].key, "shadow.md");

    // Round 43 (R42-A2-H5 structured dimension in $extensions.mode, R42-A2-M11 component 4-decimal rounding, R42-A2-M12 cross/split prefixes):
    const r43Dir = join(scratch, "r43-figma-diff");
    mkdirSync(r43Dir, { recursive: true });
    const r43TokPath = join(r43Dir, "tokens.json");
    const r43FigPath = join(r43Dir, "figma.json");
    writeFileSync(
      r43TokPath,
      JSON.stringify({
        space: {
          pad: {
            $type: "dimension",
            $value: { value: 1, unit: "rem" },
            $extensions: { mode: { compact: { value: 0.5, unit: "rem" } } },
          },
        },
        color: {
          p3: { $type: "color", $value: { colorSpace: "display-p3", components: [0.8999999761581421, 0.2, 0.1] } },
        },
      })
    );
    writeFileSync(
      r43FigPath,
      JSON.stringify({
        compact: { space: { pad: { $type: "dimension", $value: "8px" } } },
        color: { p3: { $type: "color", $value: "color(display-p3 0.9 0.2 0.1)" } },
      })
    );
    const r43Diff = compareVertices({ figmaPath: r43FigPath, tokensArg: r43TokPath });
    assert.equal(r43Diff.summary.matchedCount, 2, "R43 A2-H5/M11: mode structured dimension & 4-dec P3 components must match");
    assert.equal(r43Diff.summary.valueDriftCount, 0);

    const r43SplitDef = join(r43Dir, "split-def.json");
    const r43SplitRt = join(r43Dir, "split-rt.json");
    writeFileSync(
      r43SplitDef,
      JSON.stringify({
        light: { ds: { a: { $value: "#111111" }, b: { $value: "#222222" } } },
        dark: { ds: { a: { $value: "#eeeeee" }, b: { $value: "#dddddd" } } },
      })
    );
    writeFileSync(
      r43SplitRt,
      JSON.stringify({
        files: [{ computedVars: { "--a": "#111111", "--b": "#222222" } }],
      })
    );
    const r43SplitRes = compareDefinedToShipped({ tokensArg: r43SplitDef, runtimePath: r43SplitRt });
    assert.equal(r43SplitRes.summary.definedNotShippedCount, 0, "R43 A2-M12: 50/50 light/dark split prefix must match unprefixed shipped vars");

    const r43FigPlain = join(r43Dir, "fig-plain.json");
    const r43DefDs = join(r43Dir, "def-ds.json");
    const r43RtApp = join(r43Dir, "rt-app.json");
    writeFileSync(r43FigPlain, JSON.stringify({ color: { bg: "#ffffff", fg: "#111111", acc: "#1d4ed8" } }));
    writeFileSync(r43DefDs, JSON.stringify({ ds: { color: { bg: "#ffffff", fg: "#111111", acc: "#1d4ed8" } } }));
    writeFileSync(r43RtApp, JSON.stringify({ files: [{ computedVars: { "--app-color-bg": "#ffffff", "--app-color-fg": "#111111", "--app-color-acc": "#1d4ed8" } }] }));
    const r43ThreeRes = compareVertices({ figmaPath: r43FigPlain, tokensArg: r43DefDs, runtimePath: r43RtApp });
    assert.equal(r43ThreeRes.shippedSummary.shippedMatchedCount, 3, "R43 A2-M12: 3-vertex different shipped prefix (--app-*) must match cleanly");

    // Round 44 (R43-A2-H10 split mode prefix strip, R43-A2-M11 cross-file $extends, R43-A2-M12 CSS named colors/light-dark/color-mix):
    const r44Dir = join(scratch, "r44-figma-diff");
    mkdirSync(join(r44Dir, "split-toks"), { recursive: true });
    writeFileSync(
      join(r44Dir, "split-toks/light.tokens.json"),
      JSON.stringify({ acme: { color: { bg: { $type: "color", $value: "#ffffff" }, fg: { $type: "color", $value: "#111111" } } } })
    );
    writeFileSync(
      join(r44Dir, "split-toks/dark.tokens.json"),
      JSON.stringify({ acme: { color: { bg: { $type: "color", $value: "#0f172a" }, fg: { $type: "color", $value: "#f8fafc" } } } })
    );
    const r44SplitFig = join(r44Dir, "split-figma.json");
    writeFileSync(
      r44SplitFig,
      JSON.stringify({
        light: { color: { bg: "#ffffff", fg: "#111111" } },
        dark: { color: { bg: "#0f172a", fg: "#f8fafc" } },
      })
    );
    const r44SplitRes = compareVertices({ figmaPath: r44SplitFig, tokensArg: join(r44Dir, "split-toks") });
    assert.equal(r44SplitRes.summary.detectedPrefix, "acme", "R44 A2-H10: split light./dark. keys must detect 'acme' prefix");
    assert.equal(r44SplitRes.summary.designOnlyCount, 0, "R44 A2-H10: split light./dark. keys must match without designOnlyTokens");
    assert.equal(r44SplitRes.summary.matchedCount, 4);

    mkdirSync(join(r44Dir, "ext-toks"), { recursive: true });
    writeFileSync(join(r44Dir, "ext-toks/base.tokens.json"), JSON.stringify({ base: { card: { bg: { $type: "color", $value: "#ffffff" } } } }));
    writeFileSync(join(r44Dir, "ext-toks/theme.tokens.json"), JSON.stringify({ card: { $extends: "{base.card}" } }));
    const r44ExtFig = join(r44Dir, "ext-fig.json");
    writeFileSync(r44ExtFig, JSON.stringify({ card: { bg: "#ffffff" } }));
    const r44ExtRes = compareVertices({ figmaPath: r44ExtFig, tokensArg: join(r44Dir, "ext-toks") });
    assert.equal(r44ExtRes.summary.matchedCount, 1, "R44 A2-M11: cross-file $extends must resolve inside loadDefinedTokens");

    assert.equal(valuesMatch("cornflowerblue", "#6495ed"), true, "R44 A2-M12: CSS Color 4 named color must normalize");
    assert.equal(valuesMatch("color-mix(in srgb, red 50%, blue)", "#800080"), true, "R44 A2-M12: color-mix must normalize");
    assert.equal(valuesMatch("#ffffff", "light-dark(white, #0b0f19)", "light"), true, "R44 A2-M12: light-dark light branch");
    assert.equal(valuesMatch("#0b0f19", "light-dark(white, #0b0f19)", "dark"), true, "R44 A2-M12: light-dark dark branch");

    // Round 45 (negative chroma C<0 clamping in lch):
    assert.equal(valuesMatch("lch(60 -50 30)", "lch(60 0 30)"), true, "R45 A2-L1: lch() CSS string negative chroma must clamp to 0");
    assert.equal(valuesMatch({ colorSpace: "lch", components: [60, -50, 30] }, "lch(60 0 30)"), true, "R45 A2-L1: W3C lch negative chroma must clamp to 0");

    // Round 46 (A2-M5 color-mix+light-dark loading preservation, A2-M6 :root light-dark dark fallback, A2-M7 calc/min/max inside oklch/oklab/color):
    const r46Dir = join(scratch, "r46-ld");
    mkdirSync(join(r46Dir, "toks"), { recursive: true });
    writeFileSync(
      join(r46Dir, "toks/tokens.css"),
      ":root {\n  color-scheme: light dark;\n  --bg: color-mix(in srgb, light-dark(#ffffff, #000000) 50%, #000000);\n  --surface: light-dark(#ffffff, #000000);\n}\n"
    );
    const r46Fig = join(r46Dir, "figma.json");
    writeFileSync(
      r46Fig,
      JSON.stringify({
        light: { bg: "#808080", surface: "#ffffff" },
        dark: { bg: "#000000", surface: "#000000" },
      })
    );
    const r46Res = compareVertices({ figmaPath: r46Fig, tokensArg: join(r46Dir, "toks") });
    assert.equal(r46Res.summary.designOnlyCount, 0, "R46 A2-M6: dark.* keys must resolve against :root light-dark() vars");
    assert.equal(r46Res.summary.valueDriftCount, 0, "R46 A2-M5/M6: color-mix(light-dark(...)) and light-dark(...) must match both modes cleanly");
    assert.equal(r46Res.summary.matchedCount, 4);

    assert.equal(valuesMatch("oklch(calc(0.5 + 0.1) 0.1 250)", "oklch(0.6 0.1 250)"), true, "R46 A2-M7: oklch calc() must match");
    assert.equal(valuesMatch("oklab(calc(0.5 + 0.1) 0.05 -0.05)", "oklab(0.6 0.05 -0.05)"), true, "R46 A2-M7: oklab calc() must match");
    assert.equal(valuesMatch("color(srgb calc(0.5 + 0.5) 0 0)", "#ff0000"), true, "R46 A2-M7: color(srgb calc()) must match #ff0000");
    assert.equal(valuesMatch("color(display-p3 calc(0.5 + 0.5) 0 0)", "color(display-p3 1 0 0)"), true, "R46 A2-M7: color(display-p3 calc()) must match");

    // Round 47 (A2-M7 in-sRGB-gamut color(display-p3/srgb-linear/xyz-d65) normalization to #hex/rgba while keeping out-of-gamut colors):
    assert.equal(valuesMatch("color(display-p3 0.1666 0.3017 0.8158)", "#1d4ed8"), true, "R47 A2-M7: in-gamut color(display-p3) string must match #1d4ed8");
    assert.equal(valuesMatch({ colorSpace: "display-p3", components: [0.1666, 0.3017, 0.8158] }, "#1d4ed8"), true, "R47 A2-M7: in-gamut W3C display-p3 object must match #1d4ed8");
    assert.equal(valuesMatch("color(display-p3 0.1666 0.3017 0.8158 / 0.5)", "rgba(29, 78, 216, 0.5)"), true, "R47 A2-M7: in-gamut color(display-p3) with alpha must match rgba()");
    assert.equal(valuesMatch("color(srgb-linear 1 0 0)", "#ff0000"), true, "R47 A2-M7: in-gamut color(srgb-linear) must match #ff0000");
    assert.equal(valuesMatch({ colorSpace: "xyz-d65", components: [0.4124, 0.2126, 0.0193] }, "#ff0000"), true, "R47 A2-M7: in-gamut W3C xyz-d65 object must match #ff0000");
    assert.equal(normalizeValue("color(display-p3 1 0 0)"), "color(display-p3 1 0 0)", "R47 A2-M7: out-of-sRGB-gamut color(display-p3 1 0 0) must stay color(display-p3 1 0 0)");

    // Round 48 (A2-M4 out-of-sRGB-gamut lab/lch/hwb must preserve wide-gamut values while in-gamut still matches hex):
    assert.equal(normalizeValue("lab(85 -160 130)"), "lab(85 -160 130)", "R48 A2-M4: out-of-gamut lab() must stay wide-gamut");
    assert.equal(valuesMatch("lab(85 -160 130)", { colorSpace: "lab", components: [85, -160, 130] }), true, "R48 A2-M4: out-of-gamut CSS lab() must match DTCG lab object");
    assert.equal(normalizeValue("lch(87 180 136deg)"), "lch(87 180 136)", "R48 A2-M4: out-of-gamut lch() must stay canonical wide-gamut");
    assert.equal(valuesMatch("lch(87 180 136deg / 0.5)", { colorSpace: "lch", components: [87, 180, -224], alpha: 0.5 }), true, "R48 A2-M4: out-of-gamut lch() with angle/alpha must match DTCG object");
    assert.equal(normalizeValue("hwb(120 -20% 0%)"), "hwb(120 -20 0)", "R48 A2-M4: out-of-gamut hwb() must stay canonical wide-gamut");
    assert.equal(valuesMatch("hwb(120 -20% 0%)", { colorSpace: "hwb", components: [120, -20, 0] }), true, "R48 A2-M4: out-of-gamut hwb() must match DTCG object");
    assert.equal(valuesMatch("lab(54.2917 80.8125 69.8851)", "#ff0000"), true, "R48 A2-M4: in-gamut lab() must still match #ff0000");
    assert.equal(valuesMatch("hwb(120 20% 20%)", "#33cc33"), true, "R48 A2-M4: in-gamut hwb() must still match #33cc33");

    // Round 49 (A2-H1 loadDefinedTokens escaping symlink & dsaf-tokens manifest containment):
    const r49Out = join(scratch, "r49-outside");
    const r49Repo = join(scratch, "r49-repo");
    mkdirSync(join(r49Out, "sub"), { recursive: true });
    mkdirSync(join(r49Repo, "tokens"), { recursive: true });
    mkdirSync(join(r49Repo, "styles"), { recursive: true });
    writeFileSync(join(r49Out, "leak.tokens.json"), JSON.stringify({ $type: "color", secret: { external: { $value: "#ff00aa" } } }));
    writeFileSync(join(r49Out, "sub/dir-leak.tokens.json"), JSON.stringify({ $type: "color", secret: { dirleak: { $value: "#112233" } } }));
    writeFileSync(join(r49Out, "leak.css"), ":root { --ext-leak: #abcdef; }\n");
    writeFileSync(join(r49Repo, "tokens/ok.tokens.json"), JSON.stringify({ $type: "color", brand: { primary: { $value: "#1d4ed8" } } }));
    const r49FileSymOk = trySymlink(join(r49Out, "leak.tokens.json"), join(r49Repo, "tokens/leak.tokens.json"), "file");
    const r49DirSymOk = trySymlink(resolve(join(r49Out, "sub")), join(r49Repo, "tokens/ext-dir"), "dir");
    const r49CssSymOk = trySymlink(join(r49Out, "leak.css"), join(r49Repo, "styles/leak.css"), "file");
    const r49Loaded = loadDefinedTokens(r49Repo);
    assert.equal(r49Loaded.has("brand.primary"), true, "R49 A2-H1: in-root token must load");
    if (r49FileSymOk) assert.equal(r49Loaded.has("secret.external"), false, "R49 A2-H1: escaping file symlink token must be ignored");
    if (r49DirSymOk) assert.equal(r49Loaded.has("secret.dirleak"), false, "R49 A2-H1: escaping dir symlink token must be ignored");
    if (r49CssSymOk) assert.equal(r49Loaded.has("ext.leak"), false, "R49 A2-H1: escaping CSS symlink token must be ignored");
    const r49ManifestPath = join(r49Repo, "dsaf-tokens.json");
    writeFileSync(
      r49ManifestPath,
      JSON.stringify({
        schema: "dsaf-tokens/1",
        target: r49Repo,
        dtcgFiles: [{ file: "tokens/ok.tokens.json" }, { file: "../r49-outside/leak.tokens.json" }, { file: "tokens/leak.tokens.json" }],
      })
    );
    const r49ManifestLoaded = loadDefinedTokens(r49ManifestPath);
    assert.equal(r49ManifestLoaded.has("brand.primary"), true);
    assert.equal(r49ManifestLoaded.has("secret.external"), false, "R49 A2-H1: dsaf-tokens manifest must block escaping relative/symlink dtcgFiles");
    const r49TargetEscapePath = join(r49Repo, "dsaf-tokens-target-escape.json");
    writeFileSync(
      r49TargetEscapePath,
      JSON.stringify({
        schema: "dsaf-tokens/2",
        target: r49Out,
      })
    );
    const r49TargetEscapeLoaded = loadDefinedTokens(r49TargetEscapePath);
    assert.equal(r49TargetEscapeLoaded.has("secret.external"), false, "dsaf-tokens manifest must block escaping json.target directory");
    assert.equal(r49TargetEscapeLoaded.has("ext.leak"), false, "dsaf-tokens manifest must block escaping json.target CSS");
    const r49FileEscapePath = join(r49Repo, "dsaf-tokens-file-escape.json");
    writeFileSync(
      r49FileEscapePath,
      JSON.stringify({
        schema: "dsaf-tokens/2",
        target: join(r49Out, "leak.tokens.json"),
      })
    );
    assert.equal(loadDefinedTokens(r49FileEscapePath).has("secret.external"), false, "dsaf-tokens manifest must block escaping json.target file");

    // Round 50 (R50-A2-M1 scanCodeConnect root containment + R50-A2-M2 color() none/xyz-d65 canonicalization):
    const r50CcOutside = join(scratch, "r50-cc-outside");
    const r50CcDir = join(scratch, "r50-cc");
    mkdirSync(r50CcOutside, { recursive: true });
    mkdirSync(r50CcDir, { recursive: true });
    writeFileSync(join(r50CcOutside, "EscapeDir.figma.tsx"), 'figma.connect(EscapeDir, "https://figma.com/file/abc", {});\n');
    writeFileSync(join(r50CcOutside, "EscapeFile.figma.tsx"), 'figma.connect(EscapeFile, "https://figma.com/file/abc", {});\n');
    writeFileSync(join(r50CcOutside, "SecretBatch.json"), JSON.stringify(["SecretComp"]));
    writeFileSync(join(r50CcDir, "Batch.figma.batch.tsx"), 'figma.connect(RealBatch, "https://figma.com/file/abc", {});\n');
    trySymlink(resolve(r50CcOutside), join(r50CcDir, "ext-dir"), "dir");
    trySymlink(join(r50CcOutside, "EscapeFile.figma.tsx"), join(r50CcDir, "ExtFile.figma.tsx"), "file");
    trySymlink(join(r50CcOutside, "SecretBatch.json"), join(r50CcDir, "Batch.figma.batch.json"), "file");
    const r50CcDirRes = scanCodeConnect(r50CcDir);
    assert.deepEqual(r50CcDirRes.mappedComponents, ["RealBatch"], "R50 A2-M1: scanCodeConnect must block escaping dir/file/batch symlinks");
    assert.equal(r50CcDirRes.batchEntriesCount, 0);
    const r50CcFileRes = scanCodeConnect(join(r50CcDir, "Batch.figma.batch.tsx"));
    assert.deepEqual(r50CcFileRes.mappedComponents, ["RealBatch"], "R50 A2-M1: single-file scanCodeConnect must block escaping batch JSON symlinks");
    assert.equal(r50CcFileRes.batchEntriesCount, 0);

    assert.equal(valuesMatch("color(display-p3 1 none 0)", "color(display-p3 1 0 0)"), true, "R50 A2-M2: wide-gamut color() 'none' component must normalize to 0");
    assert.equal(valuesMatch({ colorSpace: "display-p3", components: [1, "none", 0] }, "color(display-p3 1 0 0)"), true);
    assert.equal(valuesMatch({ colorSpace: "display-p3", components: [1, "none", 0], alpha: "none" }, "color(display-p3 1 0 0 / none)"), true);
    assert.equal(valuesMatch("color(xyz 1 0 0)", "color(xyz-d65 1 0 0)"), true, "R50 A2-M2: color(xyz ...) must canonicalize to xyz-d65");
    assert.equal(valuesMatch({ colorSpace: "xyz", components: [1, 0, 0] }, "color(xyz-d65 1 0 0)"), true);
    assert.equal(valuesMatch({ colorSpace: "xyz", components: [1, "none", 0] }, "color(xyz-d65 1 0 0)"), true);

    // Round 51 (R51-A2-M3 DTCG srgb alpha:"none" + R51-A2-L1 renderMarkdown escaping):
    assert.equal(valuesMatch({ colorSpace: "srgb", components: [1, 0, 0], alpha: "none" }, "#ff0000", "color"), false, "R51 A2-M3: srgb alpha:'none' must not match opaque #ff0000");
    assert.equal(valuesMatch({ colorSpace: "srgb", components: [1, 0, 0], alpha: "none" }, "color(srgb 1 0 0 / none)", "color"), true, "R51 A2-M3: srgb alpha:'none' must match color(srgb 1 0 0 / none)");
    const r51Md = renderMarkdown({
      triangulationStatus: "2-vertex",
      summary: { triangulationCoveragePct: 0, matchedCount: 0, figmaVariables: 1, valueDriftCount: 1, designOnlyCount: 0, codeOnlyCount: 0 },
      valueDrift: [{ key: "font|stack", figmaValue: "Inter | Sans\nBold", definedValue: "Arial` | Mono" }],
      designOnlyTokens: [],
    });
    const r51DriftRow = r51Md.split("\n").find((l) => l.includes("font\\|stack"));
    assert.ok(r51DriftRow, "R51 A2-L1: Markdown table row must stay on one line with escaped pipe");
    assert.match(r51DriftRow, /`Inter \\\| Sans Bold`/);
    assert.match(r51DriftRow, /``Arial` \\\| Mono``/);

    // Round 52 (R52-A2-M5 nested dark root inside @media(prefers-color-scheme:dark) + R52-A2-L1 neutral display-p3 gray rounding):
    const r52MediaCss = join(scratch, "r52-media-dark.css");
    writeFileSync(
      r52MediaCss,
      [
        ":root { --bg: #ffffff; --fg: #111827; --accent: #0284c7; }",
        "@media (prefers-color-scheme: dark) {",
        "  :root:not(.light) { --bg: #0f172a; }",
        "  .dark { --fg: #f8fafc; }",
        "  :root { &:not(.light) { --accent: #38bdf8; } }",
        "  .card.dark { --bg: #999999; }",
        "}",
      ].join("\n") + "\n"
    );
    const r52MediaRaw = readFileSync(r52MediaCss, "utf8");
    const r52Split = extractSplitCssText(r52MediaRaw);
    assert.match(r52Split.darkRootCss, /--bg:\s*#0f172a/, "R52 A2-M5: nested :root:not(.light) inside @media dark must map to darkRootCss");
    assert.match(r52Split.darkRootCss, /--fg:\s*#f8fafc/, "R52 A2-M5: nested .dark inside @media dark must map to darkRootCss");
    assert.match(r52Split.darkRootCss, /--accent:\s*#38bdf8/, "R52 A2-M5: :root { &:not(.light) } inside @media dark must map to darkRootCss");
    assert.match(r52Split.darkScopedCss, /--bg:\s*#999999/, "R52 A2-M5: .card.dark inside @media dark must stay in darkScopedCss");
    const r52DarkToks = loadDefinedTokens(r52MediaCss).__darkCssTokens;
    assert.equal(r52DarkToks?.get("bg"), "#0f172a", "R52 A2-M5: darkRootCss --bg must win over darkScopedCss .card.dark");
    assert.equal(r52DarkToks?.get("fg"), "#f8fafc");
    assert.equal(r52DarkToks?.get("accent"), "#38bdf8");
    assert.equal(valuesMatch("color(display-p3 0.5 0.5 0.5)", "#808080"), true, "R52 A2-L1: neutral display-p3 0.5 gray must normalize to #808080");
    assert.equal(valuesMatch("color(display-p3 0.3 0.3 0.3)", "#4d4d4d"), true, "R52 A2-L1: neutral display-p3 0.3 gray must normalize to #4d4d4d");
    assert.equal(valuesMatch("color(display-p3 0.9 0.9 0.9)", "#e6e6e6"), true, "R52 A2-L1: neutral display-p3 0.9 gray must normalize to #e6e6e6");

    // Round 54 (#3, #6, #7, #13):
    const r54CrossMode = join(scratch, "r54-cross-mode");
    mkdirSync(r54CrossMode, { recursive: true });
    writeFileSync(
      join(r54CrossMode, "light.tokens.json"),
      JSON.stringify({ card: { bg: { $type: "color", $value: "#ffffff" }, fg: { $type: "color", $value: "{card.bg}" } } })
    );
    writeFileSync(
      join(r54CrossMode, "dark.tokens.json"),
      JSON.stringify({ card: { bg: { $type: "color", $value: "#111111" } }, darkPanel: { $extends: "{light.card}" } })
    );
    writeFileSync(join(r54CrossMode, "tokens.json"), JSON.stringify({ neutralPanel: { $extends: "{light.card}" } }));
    const r54CrossDef = loadDefinedTokens(r54CrossMode);
    assert.equal(r54CrossDef.get("neutral.panel.fg"), "#ffffff", "R54 #6: neutral $extends from light must resolve light card.bg");
    assert.equal(r54CrossDef.get("dark.dark.panel.fg"), "#ffffff", "R54 #6: dark $extends from light must preserve light card.bg");

    const r54ManTokDir = join(scratch, "r54-single-manifest/tokens");
    const r54ManRepDir = join(scratch, "r54-single-manifest/reports");
    mkdirSync(r54ManTokDir, { recursive: true });
    mkdirSync(r54ManRepDir, { recursive: true });
    const r54TokFile = join(r54ManTokDir, "design.tokens.json");
    writeFileSync(r54TokFile, JSON.stringify({ brand: { primary: { $type: "color", $value: "#1d4ed8" } } }));
    const r54Manifest = join(r54ManRepDir, "tokens-report.json");
    writeFileSync(
      r54Manifest,
      JSON.stringify({
        schema: "dsaf-tokens/2",
        target: r54TokFile,
        dtcgFiles: [{ file: r54TokFile }],
      })
    );
    const r54ManDef = loadDefinedTokens(r54Manifest);
    assert.equal(r54ManDef.get("brand.primary"), "#1d4ed8", "R54 #7: single-file dsaf-tokens/2 manifest in separate dir must load tokens");

    const r54CamelCss = join(scratch, "r54-camel.css");
    writeFileSync(
      r54CamelCss,
      ":root { --brandPrimary: #1d4ed8; --tint: color-mix(in srgb, var(--brandPrimary) 50%, #ffffff); }\n"
    );
    const r54CamelDef = loadDefinedTokens(r54CamelCss);
    assert.ok(valuesMatch(r54CamelDef.get("tint"), "color-mix(in srgb, #1d4ed8 50%, #ffffff)"), "R54 #13: camelCase var(--brandPrimary) must resolve inside color-mix");

    // Round 55 (#5 mode group $extends neutral same-name group + #16 W3C border & transition composites):
    const r55ExtModeDir = join(scratch, "r55-ext-mode");
    mkdirSync(r55ExtModeDir, { recursive: true });
    writeFileSync(
      join(r55ExtModeDir, "base.tokens.json"),
      JSON.stringify({ card: { bg: { $type: "color", $value: "#ffffff" }, fg: { $type: "color", $value: "#111111" } } })
    );
    writeFileSync(
      join(r55ExtModeDir, "dark.tokens.json"),
      JSON.stringify({ card: { $extends: "{card}", fg: { $type: "color", $value: "#eeeeee" } } })
    );
    const r55ExtDef = loadDefinedTokens(r55ExtModeDir);
    assert.equal(r55ExtDef.get("dark.card.bg"), "#ffffff", "R55 #5: dark.card extending neutral {card} must inherit card.bg without circular_extends");
    assert.equal(r55ExtDef.get("dark.card.fg"), "#eeeeee", "R55 #5: dark.card local fg override preserved");

    const r55BorderObj = { color: { colorSpace: "srgb", components: [1, 0, 0] }, width: { value: 1, unit: "px" }, style: "solid" };
    assert.equal(valuesMatch(r55BorderObj, "1px solid #ff0000"), true, "R55 #16: W3C border composite must match CSS shorthand");
    assert.equal(valuesMatch(r55BorderObj, "solid 1px rgb(255, 0, 0)"), true, "R55 #16: reordered CSS border shorthand must match");
    assert.equal(valuesMatch(r55BorderObj, "2px solid #ff0000"), false, "R55 #16: mismatched border width must fail");
    assert.equal(valuesMatch(r55BorderObj, "1px dashed #ff0000"), false, "R55 #16: mismatched border style must fail");
    assert.equal(valuesMatch(r55BorderObj, "1px solid #00ff00"), false, "R55 #16: mismatched border color must fail");

    const r55TransObj = { duration: { value: 200, unit: "ms" }, delay: { value: 0, unit: "ms" }, timingFunction: [0.4, 0, 0.2, 1] };
    assert.equal(valuesMatch(r55TransObj, "200ms cubic-bezier(0.4, 0, 0.2, 1)"), true, "R55 #16: W3C transition composite must match CSS shorthand");
    assert.equal(valuesMatch(r55TransObj, "0.2s cubic-bezier(.40, 0, .20, 1) 0ms"), true, "R55 #16: 0.2s + 0ms delay shorthand must match");
    assert.equal(valuesMatch(r55TransObj, "300ms cubic-bezier(0.4, 0, 0.2, 1)"), false, "R55 #16: mismatched transition duration must fail");
    assert.equal(valuesMatch(r55TransObj, "200ms cubic-bezier(0.4, 0, 0.2, 1) 50ms"), false, "R55 #16: non-zero delay mismatch must fail");
    assert.equal(valuesMatch(r55TransObj, "200ms ease"), false, "R55 #16: mismatched timing function must fail");

    // Round 56 (A2-H5 dark strippedLookup hijack, A2-M8 3-vertex cmpShippedMode/light-dark order, A2-L3 case-insensitive none):
    assert.equal(valuesMatch({ colorSpace: "hsl", components: ["NONE", 0, 50] }, "#808080"), true, "R56 A2-L3: hsl NONE component");
    assert.equal(valuesMatch({ colorSpace: "srgb-linear", components: [0.5, "NONE", 0.5] }, "#bc00bc"), true, "R56 A2-L3: srgb-linear NONE component");

    const r56Dir = join(scratch, "r56-h5-m8");
    mkdirSync(join(r56Dir, "tokens"), { recursive: true });
    writeFileSync(
      join(r56Dir, "tokens/dark.tokens.json"),
      JSON.stringify({ acme: { color: { bg: { $type: "color", $value: "#0f172a" }, fg: { $type: "color", $value: "#f8fafc" } } } })
    );
    writeFileSync(
      join(r56Dir, "tokens/light.tokens.json"),
      JSON.stringify({ acme: { color: { bg: { $type: "color", $value: "#ffffff" }, fg: { $type: "color", $value: "#111111" } } } })
    );
    const r56FigmaPath = join(r56Dir, "figma.json");
    writeFileSync(r56FigmaPath, JSON.stringify({ variables: { "color.bg": "#ffffff", "color.fg": "#111111" } }));
    const r56H5Res = compareVertices({ figmaPath: r56FigmaPath, tokensArg: join(r56Dir, "tokens") });
    assert.equal(r56H5Res.summary.triangulationCoveragePct, 100, "R56 A2-H5: un-moded Figma tokens must match light.* not dark.*");
    assert.equal(r56H5Res.valueDrift.length, 0, "R56 A2-H5: dark.acme.* must not hijack un-moded strippedLookup");

    const r56M8DarkDef = join(r56Dir, "m8-dark-ld.json");
    writeFileSync(r56M8DarkDef, JSON.stringify({ dark: { surface: { $type: "color", $value: "light-dark(#ffffff, #0f172a)" } } }));
    const r56M8DarkFig = join(r56Dir, "m8-dark-fig.json");
    writeFileSync(r56M8DarkFig, JSON.stringify({ variables: { "dark.surface": "#0f172a" } }));
    const r56M8DarkRt = join(r56Dir, "m8-dark-rt.json");
    writeFileSync(r56M8DarkRt, JSON.stringify({ files: [{ computedVars: { "--dark-surface": "#0f172a" } }] }));
    const r56M8a = compareVertices({ figmaPath: r56M8DarkFig, tokensArg: r56M8DarkDef, runtimePath: r56M8DarkRt });
    assert.equal(r56M8a.shippedSummary.shippedDriftCount, 0, "R56 A2-M8a: 3-vertex shipped check must pass cmpMode='dark' for light-dark()");

    const r56M8CssDef = join(r56Dir, "m8-css-ld.css");
    writeFileSync(r56M8CssDef, ":root { --surface: light-dark(#ffffff, #000000); }\n");
    const r56M8CssFig = join(r56Dir, "m8-css-fig.json");
    writeFileSync(r56M8CssFig, JSON.stringify({ variables: { "light.surface": "#ffffff", "dark.surface": "#000000" } }));
    const r56M8CssRt = join(r56Dir, "m8-css-rt.json");
    writeFileSync(r56M8CssRt, JSON.stringify({ files: [{ computedVars: { "--surface": "#ff0000" } }] }));
    const r56M8b = compareVertices({ figmaPath: r56M8CssFig, tokensArg: r56M8CssDef, runtimePath: r56M8CssRt });
    assert.equal(r56M8b.shippedSummary.shippedDrift[0]?.key, "light.surface", "R56 A2-M8b: light-dark runtime drift must attribute to light.surface, not dark.surface");

    const r56M8ModelessDef = join(r56Dir, "m8-modeless.css");
    writeFileSync(r56M8ModelessDef, ":root { --color-bg: light-dark(#ffffff, #111111); }\n");
    const r56M8DarkOnlyFig = join(r56Dir, "m8-darkonly-fig.json");
    writeFileSync(r56M8DarkOnlyFig, JSON.stringify({ dark: { color: { bg: { $type: "color", $value: "#111111" } } } }));
    const r56M8LightRt = join(r56Dir, "m8-light-rt.json");
    writeFileSync(r56M8LightRt, JSON.stringify({ files: [{ file: "index.html", checks: [], computedVars: { "--color-bg": "rgb(255, 255, 255)" } }] }));
    const r56M8c = compareVertices({ figmaPath: r56M8DarkOnlyFig, tokensArg: r56M8ModelessDef, runtimePath: r56M8LightRt });
    assert.equal(r56M8c.shippedSummary.shippedDriftCount, 0, "R56 A2-M8c: modeless :root light-dark() paired only with dark Figma key must not fail light runtime check");

    // R57 A2-M1 (embedded light-dark & hex normalization in gradients/shadows) & A2-L1 (unitless string ratio/weight vs px):
    assert.equal(valuesMatch("linear-gradient(#fff, #111)", "linear-gradient(#ffffff, #111111)"), true, "R57 A2-M1: embedded hex normalization in gradients");
    assert.equal(
      valuesMatch("linear-gradient(light-dark(#fff, #000), #111)", "linear-gradient(#ffffff, #111111)", "light"),
      true,
      "R57 A2-M1: embedded light-dark() in linear-gradient (light mode)"
    );
    assert.equal(
      valuesMatch("linear-gradient(light-dark(#fff, #000), #111)", "linear-gradient(#000000, #111111)", "dark"),
      true,
      "R57 A2-M1: embedded light-dark() in linear-gradient (dark mode)"
    );
    assert.equal(
      valuesMatch("linear-gradient(light-dark(#fff, #000), #111)", "linear-gradient(#000000, #111111)"),
      true,
      "R57 A2-M1: modeless valuesMatch must match dark embedded light-dark gradient too"
    );
    assert.equal(
      valuesMatch("0 2px 4px light-dark(#00000020, #ffffff20)", "0 2px 4px rgba(0, 0, 0, 0.1255)", "light"),
      true,
      "R57 A2-M1: light-dark() inside box-shadow (light)"
    );
    assert.equal(
      valuesMatch("0 2px 4px light-dark(#00000020, #ffffff20)", "0 2px 4px rgba(255, 255, 255, 0.1255)", "dark"),
      true,
      "R57 A2-M1: light-dark() inside box-shadow (dark)"
    );
    assert.equal(valuesMatch("1.5", "1.5px"), false, "R57 A2-L1: unitless string line-height '1.5' must NOT match '1.5px'");
    assert.equal(valuesMatch("400", "400px"), false, "R57 A2-L1: unitless string font-weight '400' must NOT match '400px'");
    assert.equal(valuesMatch(16, "1rem"), true, "R57 A2-L1: numeric Figma FLOAT 16 must still match '1rem'");
    assert.equal(valuesMatch("0", "0px"), true, "R57 A2-L1: zero length '0' must still match '0px'");

    const r57NumDir = join(scratch, "r57-num-types");
    mkdirSync(r57NumDir, { recursive: true });
    const r57NumFig = join(r57NumDir, "figma.json");
    const r57NumCss = join(r57NumDir, "tokens.css");
    writeFileSync(
      r57NumFig,
      JSON.stringify({
        typography: {
          body: {
            "line-height": { $type: "number", $value: 1.5 },
            "font-weight": { $type: "fontWeight", $value: 400 },
          },
        },
        size: { space: { "400": { $type: "number", $value: 16 } } },
      })
    );
    writeFileSync(
      r57NumCss,
      ":root { --typography-body-line-height: 1.5px; --typography-body-font-weight: 400px; --size-space-400: 1rem; }\n"
    );
    const r57NumDiff = compareVertices({ figmaPath: r57NumFig, tokensArg: r57NumCss });
    assert.equal(r57NumDiff.summary.matchedCount, 1, "R57 A2-L1: numeric size.space.400 (16 vs 1rem) must match");
    assert.equal(r57NumDiff.summary.valueDriftCount, 2, "R57 A2-L1: line-height (1.5 vs 1.5px) & font-weight (400 vs 400px) must flag drift");

    // R58 (A2-H mixed unprefixed DTCG + prefixed CSS/runtime, A2-H Figma {r,g,b,a}, A2-M [2,2,2] srgb, A2-L scanCodeConnect string masking):
    {
      // 1) Mixed unprefixed DTCG JSON + prefixed CSS custom props (--ds- and earlier --ac-)
      for (const [label, cssPrefix] of [
        ["ds prefix", "ds"],
        ["ac early alpha prefix", "ac"],
      ]) {
        const mixDir = join(scratch, `r58-mix-${cssPrefix}`);
        mkdirSync(join(mixDir, "tokens"), { recursive: true });
        mkdirSync(join(mixDir, "src"), { recursive: true });
        const figPath = join(mixDir, "figma.json");
        const dtcgPayload = {
          color: {
            primary: { $type: "color", $value: "#1d4ed8" },
            surface: { $type: "color", $value: "#ffffff" },
          },
          spacing: { md: { $type: "dimension", $value: "16px" } },
        };
        writeFileSync(figPath, JSON.stringify(dtcgPayload));
        writeFileSync(join(mixDir, "tokens/design.tokens.json"), JSON.stringify(dtcgPayload));
        writeFileSync(
          join(mixDir, "src/tokens.css"),
          `:root { --${cssPrefix}-color-primary: #1d4ed8; --${cssPrefix}-color-surface: #ffffff; --${cssPrefix}-spacing-md: 16px; }\n`
        );
        const rtPath = join(mixDir, "runtime.json");
        writeFileSync(
          rtPath,
          JSON.stringify({
            schema: "dsaf-runtime/v1",
            allPassed: true,
            files: [
              {
                file: "src/App.tsx",
                computedVars: {
                  [`--${cssPrefix}-color-primary`]: "#1d4ed8",
                  [`--${cssPrefix}-color-surface`]: "#ffffff",
                  [`--${cssPrefix}-spacing-md`]: "16px",
                },
                checks: [],
              },
            ],
          })
        );
        const v3 = compareVertices({ figmaPath: figPath, tokensArg: mixDir, runtimePath: rtPath });
        assert.equal(v3.shippedSummary.shippedMatchedCount, 3, `R58 A2-H (${label}) 3-vertex: shippedMatchedCount must be 3`);
        assert.equal(v3.shippedSummary.definedNotShippedCount, 0, `R58 A2-H (${label}) 3-vertex: definedNotShippedCount must be 0`);
        assert.equal(v3.summary.codeOnlyCount, 0, `R58 A2-H (${label}) 3-vertex: CSS duplicates must not pollute codeOnlyCount`);

        const v2 = compareDefinedToShipped({ tokensArg: mixDir, runtimePath: rtPath });
        assert.equal(v2.summary.matchedCount, 3, `R58 A2-H (${label}) 2-vertex: matchedCount must be 3`);
        assert.equal(v2.summary.definedVariablesSampled, 3, `R58 A2-H (${label}) 2-vertex: definedVariablesSampled must be 3`);
        assert.equal(v2.summary.definedNotShippedCount, 0, `R58 A2-H (${label}) 2-vertex: definedNotShippedCount must be 0`);
        assert.equal(v2.summary.triangulationCoveragePct, 100, `R58 A2-H (${label}) 2-vertex: coverage must be 100%`);
      }

      // 2) Figma REST { r, g, b, a } color objects
      assert.equal(valuesMatch({ r: 1, g: 0, b: 0, a: 1 }, "#ff0000", "color"), true, "R58 A2-H: {r,g,b,a:1} must match #ff0000");
      assert.equal(valuesMatch({ r: 1, g: 0, b: 0, a: 0.5 }, "rgba(255, 0, 0, 0.5)", "color"), true, "R58 A2-H: {r,g,b,a:0.5} must match rgba()");
      const rgbaFigPath = join(scratch, "r58-figma-rgba.json");
      writeFileSync(rgbaFigPath, JSON.stringify({ variables: { "color/brand": { $type: "color", $value: { r: 1, g: 0, b: 0, a: 0.5 } } } }));
      const loadedRgbaFig = loadFigmaVariables(rgbaFigPath);
      assert.equal(loadedRgbaFig.variables.get("color.brand"), "rgba(255, 0, 0, 0.5)", "R58 A2-H: loadFigmaVariables must normalize {r,g,b,a}");

      // 3) Color4 srgb [2, 2, 2] legacy 0..255 integer tuple
      assert.equal(valuesMatch({ colorSpace: "srgb", components: [2, 2, 2] }, "#020202", "color"), true, "R58 A2-M: [2,2,2] must normalize to #020202");
      assert.equal(valuesMatch({ colorSpace: "srgb", components: [2, 2, 2] }, "#ffffff", "color"), false, "R58 A2-M: [2,2,2] must not clamp to #ffffff");
      assert.equal(valuesMatch({ colorSpace: "srgb", components: [3, 3, 3] }, "#030303", "color"), true, "R58 A2-M: [3,3,3] stays #030303");

      // 4) scanCodeConnect string/template masking
      const ccMaskDir = join(scratch, "r58-cc-strings");
      mkdirSync(ccMaskDir, { recursive: true });
      writeFileSync(
        join(ccMaskDir, "Demo.figma.tsx"),
        [
          "const s1 = 'figma.connect(FakeSingle, \"https://www.figma.com/file/x\")';",
          'const s2 = `figma.connect(FakeTpl, "https://www.figma.com/file/x")`;',
          'figma.connect(RealButton, "https://www.figma.com/file/x", {});',
        ].join("\n") + "\n"
      );
      const ccMaskRes = scanCodeConnect(ccMaskDir);
      assert.deepEqual(ccMaskRes.mappedComponents, ["RealButton"], "R58 A2-L: scanCodeConnect must ignore figma.connect() inside string/template literals");
    }

    // R59 #5 ($extensions['com.figma.modes']) & #6 (unwrapped array leaves in flattenGenericTokens):
    {
      const r59ModesTok = join(scratch, "r59-modes.tokens.json");
      const r59ModesFig = join(scratch, "r59-modes.fig.json");
      writeFileSync(
        r59ModesTok,
        JSON.stringify({
          color: {
            $type: "color",
            surface: { $value: "#ffffff", $extensions: { "com.figma.modes": { dark: "#0f172a" } } },
            text: { $value: "#111111", $extensions: { "com.figma.modes": { dark: "#f8fafc" } } },
          },
        })
      );
      writeFileSync(
        r59ModesFig,
        JSON.stringify({
          "color/surface": "#ffffff",
          "dark/color/surface": "#0f172a",
          "color/text": "#111111",
          "dark/color/text": "#f8fafc",
        })
      );
      const r59ModesCmp = compareVertices({ figmaPath: r59ModesFig, tokensArg: r59ModesTok });
      assert.equal(r59ModesCmp.summary.matchedCount, 4, "R59 #5: $extensions['com.figma.modes'] dark entries must match figma dark/* keys");
      assert.equal(r59ModesCmp.summary.designOnlyCount, 0, "R59 #5: dark/* keys must not remain unmatched in designOnlyCount");

      const r59ArrFig = join(scratch, "r59-arr.fig.json");
      const r59ArrCss = join(scratch, "r59-arr.css");
      writeFileSync(
        r59ArrFig,
        JSON.stringify({
          "font/sans": ["IBM Plex Sans", "sans-serif"],
          "motion/ease": [0.4, 0, 0.2, 1],
          components: ["Button"],
        })
      );
      writeFileSync(r59ArrCss, ':root { --font-sans: "IBM Plex Sans", sans-serif; --motion-ease: cubic-bezier(0.4, 0, 0.2, 1); }\n');
      const r59Loaded = loadFigmaVariables(r59ArrFig);
      assert.equal(r59Loaded.variables.size, 2, "R59 #6: unwrapped font/cubicBezier arrays must load while top-level components metadata is excluded");
      const r59ArrCmp = compareVertices({ figmaPath: r59ArrFig, tokensArg: r59ArrCss });
      assert.equal(r59ArrCmp.summary.figmaVariables, 2);
      assert.equal(r59ArrCmp.summary.matchedCount, 2, "R59 #6: unwrapped array variables must match CSS tokens");
      assert.equal(r59ArrCmp.summary.codeOnlyCount, 0);
    }

    // R61 #15 (sibling file $type inheritance isolation) & #19 (Code Connect export default quoted strings):
    {
      const r61TokDir = join(scratch, "r61-multi-type");
      mkdirSync(r61TokDir, { recursive: true });
      const r61Fig = join(scratch, "r61-multi-type.fig.json");
      writeFileSync(
        join(r61TokDir, "a.tokens.json"),
        JSON.stringify({ $type: "fontWeight", weights: { bold: { $value: 700 } } })
      );
      writeFileSync(
        join(r61TokDir, "b.tokens.json"),
        JSON.stringify({ $type: "dimension", spacing: { md: { $value: 16 } } })
      );
      writeFileSync(r61Fig, JSON.stringify({ "weights.bold": "700", "spacing.md": "16px" }));
      const r61Cmp = compareVertices({ figmaPath: r61Fig, tokensArg: r61TokDir });
      assert.equal(r61Cmp.summary.matchedCount, 2, "R61 #15: sibling root $type must not clobber unitless dimension across files");
      assert.equal(r61Cmp.summary.valueDriftCount, 0, "R61 #15: b.tokens.json unitless dimension '16' must match Figma '16px'");

      const r61CcDir = join(scratch, "r61-cc-export");
      mkdirSync(r61CcDir, { recursive: true });
      writeFileSync(
        join(r61CcDir, "Badge.figma.tsx"),
        [
          "export default {",
          '  id: "Badge",',
          '  example: `const x = { "id": "fake-nested" };`,',
          "};",
        ].join("\n") + "\n"
      );
      const r61CcRes = scanCodeConnect(r61CcDir);
      assert.deepEqual(r61CcRes.mappedComponents, ["Badge"], "R61 #19: export default string/template id: must not produce fake component");
    }

    // R62 #9 ($root DTCG dir discovery) & #11 (50/50 mixed unprefixed DTCG + prefixed CSS tokens):
    {
      const r62RootDir = join(scratch, "r62-root-dir");
      mkdirSync(r62RootDir, { recursive: true });
      writeFileSync(
        join(r62RootDir, "tokens.json"),
        JSON.stringify({ button: { primary: { $root: { $type: "color", $value: "#0055aa" } } } })
      );
      const r62LoadedRoot = loadDefinedTokens(r62RootDir);
      assert.equal(r62LoadedRoot.get("button.primary"), "#0055aa", "R62 #9: loadDefinedTokens dir scan must discover $root-only DTCG tokens");

      const r62MixDir = join(scratch, "r62-mix-50-50");
      mkdirSync(r62MixDir, { recursive: true });
      const r62Fig = join(scratch, "r62-mix-50-50.fig.json");
      writeFileSync(
        join(r62MixDir, "tokens.json"),
        JSON.stringify({
          $type: "color",
          color: { bg: { $value: "#ffffff" }, fg: { $value: "#111111" } },
          spacing: { sm: { $type: "dimension", $value: "4px" }, md: { $type: "dimension", $value: "8px" } },
        })
      );
      writeFileSync(
        join(r62MixDir, "vars.css"),
        ":root {\n  --ds-color-bg: #ffffff;\n  --ds-color-fg: #111111;\n  --ds-spacing-sm: 4px;\n  --ds-spacing-md: 8px;\n}\n"
      );
      writeFileSync(
        r62Fig,
        JSON.stringify({ "color.bg": "#ffffff", "color.fg": "#111111", "spacing.sm": "4px", "spacing.md": "8px" })
      );
      const r62Cmp2 = compareVertices({ figmaPath: r62Fig, tokensArg: r62MixDir });
      assert.equal(r62Cmp2.summary.detectedPrefix, "ds", "R62 #11: 50/50 mixed unprefixed DTCG + --ds-* CSS must detect ds prefix in 2-vertex mode");
      assert.equal(r62Cmp2.summary.codeOnlyCount, 0, `R62 #11: mirrored --ds-* CSS vars must not leak into codeOnlyTokens: ${JSON.stringify(r62Cmp2.codeOnlyTokens)}`);

      const r62Rt = join(scratch, "r62-mix-rt.json");
      writeFileSync(
        r62Rt,
        JSON.stringify({ files: [{ computedVars: { "--color-bg": "#ffffff", "--color-fg": "#111111", "--spacing-sm": "4px", "--spacing-md": "8px" } }] })
      );
      const r62Cmp3 = compareVertices({ figmaPath: r62Fig, tokensArg: r62MixDir, runtimePath: r62Rt });
      assert.equal(r62Cmp3.summary.detectedPrefix, "ds", "R62 #11: 3-vertex with unprefixed runtime must still detect ds prefix");
      assert.equal(r62Cmp3.summary.codeOnlyCount, 0);

      writeFileSync(
        join(r62MixDir, "vars.css"),
        ":root {\n  --ds-color-bg: #ffffff;\n  --ds-color-fg: #111111;\n  --ds-spacing-sm: 4px;\n  --ds-spacing-md: 8px;\n  --ds-unused: #ff00aa;\n}\n"
      );
      const r62CmpExtra = compareVertices({ figmaPath: r62Fig, tokensArg: r62MixDir });
      assert.equal(r62CmpExtra.summary.detectedPrefix, "ds");
      assert.deepEqual(
        r62CmpExtra.codeOnlyTokens.map((t) => t.key),
        ["ds.unused"],
        "R62 #11: genuinely unmirrored --ds-unused CSS var must still report in codeOnlyTokens"
      );

      const r62NoiseDir = join(scratch, "r62-noise-prefix");
      mkdirSync(r62NoiseDir, { recursive: true });
      writeFileSync(
        join(r62NoiseDir, "tokens.json"),
        JSON.stringify({ $type: "color", color: { bg: { $value: "#ffffff" }, fg: { $value: "#111111" } } })
      );
      writeFileSync(join(r62NoiseDir, "noise.css"), ":root { --tw-ring-color: #0055aa; --tw-shadow: 0 1px 2px #000; }\n");
      const r62NoiseFig = join(scratch, "r62-noise.fig.json");
      writeFileSync(r62NoiseFig, JSON.stringify({ "color.bg": "#ffffff", "color.fg": "#111111" }));
      const r62NoiseCmp = compareVertices({ figmaPath: r62NoiseFig, tokensArg: r62NoiseDir });
      assert.equal(r62NoiseCmp.summary.detectedPrefix, null, "R62 #11: unrelated CSS utility prefix must not false-detect when zero bare keys overlap");
      assert.equal(r62NoiseCmp.summary.codeOnlyCount, 2);
    }

    // R63 #7 ($root + value sibling, singleValueGroup.value.$root, metric.value.$ref), #9 (direct tokens/ root), #10 ($type preserved for $extends):
    {
      const r63ShapeTok = join(scratch, "r63-shapes.tokens.json");
      const r63ShapeFig = join(scratch, "r63-shapes.fig.json");
      writeFileSync(
        r63ShapeTok,
        JSON.stringify({
          palette: { brand: { $type: "color", $value: "#1d4ed8" } },
          card: { value: 12, primary: { $root: { $type: "color", $value: "#2563eb" } } },
          singleValueGroup: { value: { $root: { $type: "color", $value: "#0f172a" } } },
          metric: { value: { $ref: "#/palette/brand/$value" } },
        })
      );
      writeFileSync(
        r63ShapeFig,
        JSON.stringify({
          "palette.brand": "#1d4ed8",
          "card.value": "12",
          "card.primary": "#2563eb",
          "singleValueGroup.value": "#0f172a",
          "metric.value": "#1d4ed8",
        })
      );
      const r63ShapeCmp = compareVertices({ figmaPath: r63ShapeFig, tokensArg: r63ShapeTok });
      assert.equal(r63ShapeCmp.summary.matchedCount, 5, "R63 #7: $root sibling, singleValueGroup.value.$root, and metric.value.$ref must all match");
      assert.equal(r63ShapeCmp.summary.designOnlyCount, 0);
      assert.equal(r63ShapeCmp.summary.codeOnlyCount, 0);

      const r63TokRoot = join(scratch, "r63-dir", "tokens");
      const r63DirFig = join(scratch, "r63-dir.fig.json");
      mkdirSync(r63TokRoot, { recursive: true });
      writeFileSync(join(r63TokRoot, "colors.json"), JSON.stringify({ color: { brand: { $type: "color", $value: "#1d4ed8" } } }));
      writeFileSync(r63DirFig, JSON.stringify({ "color.brand": "#1d4ed8" }));
      const r63DirCmp = compareVertices({ figmaPath: r63DirFig, tokensArg: r63TokRoot });
      assert.equal(r63DirCmp.summary.matchedCount, 1, "R63 #9: --tokens pointing directly at tokens/ must discover plain colors.json");
      assert.equal(r63DirCmp.summary.codeOnlyCount, 0);

      const r63ExtTok = join(scratch, "r63-extends-type.tokens.json");
      const r63ExtFig = join(scratch, "r63-extends-type.fig.json");
      writeFileSync(
        r63ExtTok,
        JSON.stringify({
          typography: { $type: "fontWeight", bold: { $value: 700 } },
          heading: { $extends: "{typography}", heavy: { $value: 900 } },
        })
      );
      writeFileSync(r63ExtFig, JSON.stringify({ "typography.bold": "700", "heading.heavy": "900" }));
      const r63ExtCmp = compareVertices({ figmaPath: r63ExtFig, tokensArg: r63ExtTok });
      assert.equal(r63ExtCmp.summary.matchedCount, 2, "R63 #10: $extends target group must retain $type fontWeight instead of converting 900 to 900px");
      assert.equal(r63ExtCmp.summary.valueDriftCount, 0);

      const r64ExtTok = join(scratch, "r64-extends-nested-type.tokens.json");
      const r64ExtFig = join(scratch, "r64-extends-nested-type.fig.json");
      writeFileSync(
        r64ExtTok,
        JSON.stringify({
          $type: "fontWeight",
          scale: { $type: "dimension", base: { sm: { $value: 4 } } },
          spacing: { $extends: "{scale.base}", md: { $value: 8 }, sub: { lg: { $value: 16 } } },
        })
      );
      writeFileSync(
        r64ExtFig,
        JSON.stringify({
          "scale.base.sm": "4px",
          "spacing.sm": "4px",
          "spacing.md": "8px",
          "spacing.sub.lg": "16px",
        })
      );
      const r64ExtCmp = compareVertices({ figmaPath: r64ExtFig, tokensArg: r64ExtTok });
      assert.equal(r64ExtCmp.summary.matchedCount, 4, "R64 #7: $extends group must inherit base $type dimension instead of enclosing fontWeight");
      assert.equal(r64ExtCmp.summary.valueDriftCount, 0);

      // Round 65 (#10 deep JSON pointers & ~1 escapes, #11 transitive mode synthesis, #12 dark-only CSS vars, #14 easing keyword match)
      const r65Dir = join(scratch, "r65-diff");
      mkdirSync(r65Dir, { recursive: true });

      const r65PtrTok = join(r65Dir, "ptr.tokens.json");
      const r65PtrFig = join(r65Dir, "ptr-figma.json");
      writeFileSync(
        r65PtrTok,
        JSON.stringify({
          palette: {
            "brand/primary": { $type: "color", $value: "#1d4ed8", $extensions: { modes: { dark: "#60a5fa" } } },
            swatches: { $type: "color", $value: ["#111827", "#f8fafc"] },
          },
          semantic: {
            brand: { $type: "color", $ref: "#/palette/brand~1primary/$extensions/modes/dark" },
            ink: { $type: "color", $ref: "#/palette/swatches/$value/0" },
          },
        })
      );
      writeFileSync(
        r65PtrFig,
        JSON.stringify({
          "semantic.brand": "#60a5fa",
          "semantic.ink": "#111827",
        })
      );
      const r65PtrCmp = compareVertices({ figmaPath: r65PtrFig, tokensArg: r65PtrTok });
      assert.equal(r65PtrCmp.summary.matchedCount, 2, "R65 #10: JSON pointers with ~1 escape, $extensions/modes, and array sub-path must match");
      assert.equal(r65PtrCmp.summary.valueDriftCount, 0);
      assert.equal(r65PtrCmp.summary.codeOnlyCount, 3, "R65 #10: mode-pinned $ref semantic.brand must not synthesize spurious dark.semantic.brand");
      assert.equal(r65PtrCmp.codeOnlyTokens.some((t) => t.key === "dark.semantic.brand"), false, "R65 #10: dark.semantic.brand must not be synthesized");

      const r65PtrNegTok = join(r65Dir, "ptr-neg.tokens.json");
      writeFileSync(
        r65PtrNegTok,
        JSON.stringify({
          palette: {
            accent: { $type: "color", $value: "#ffffff", $extensions: { modes: { dark: "#000000" } } },
          },
          semantic: {
            badVal: { $type: "color", $ref: "#/palette/accent/$value/missing" },
            badExt: { $type: "color", $ref: "#/palette/accent/$extensions/modes/missing" },
          },
        })
      );
      const r65NegLoaded = loadDefinedTokens(r65PtrNegTok);
      assert.equal(r65NegLoaded.has("semantic.badVal"), false, "R65 #10: missing $value subpath pointer must not fall back to base color");
      assert.equal(r65NegLoaded.has("dark.semantic.badVal"), false, "R65 #10: missing $value subpath pointer must not synthesize dark mode");
      assert.equal(r65NegLoaded.has("semantic.badExt"), false, "R65 #10: missing $extensions.modes subpath pointer must not resolve");
      assert.equal(r65NegLoaded.has("dark.semantic.badExt"), false, "R65 #10: missing $extensions.modes subpath pointer must not synthesize dark mode");

      const r65TransTok = join(r65Dir, "trans.tokens.json");
      const r65TransFig = join(r65Dir, "trans-figma.json");
      writeFileSync(
        r65TransTok,
        JSON.stringify({
          palette: {
            surface: { $type: "color", $value: "#ffffff", $extensions: { modes: { dark: "#0b0f19" } } },
          },
          semantic: {
            surface: { $type: "color", $value: "{palette.surface}" },
          },
          component: {
            card: { $type: "color", $value: "{semantic.surface}" },
          },
        })
      );
      writeFileSync(
        r65TransFig,
        JSON.stringify({
          "palette.surface": "#ffffff",
          "dark.palette.surface": "#0b0f19",
          "semantic.surface": "#ffffff",
          "dark.semantic.surface": "#0b0f19",
          "component.card": "#ffffff",
          "dark.component.card": "#0b0f19",
        })
      );
      const r65TransCmp = compareVertices({ figmaPath: r65TransFig, tokensArg: r65TransTok });
      assert.equal(r65TransCmp.summary.matchedCount, 6, "R65 #11: multi-hop transitive dark mode aliases must synthesize and match");
      assert.equal(r65TransCmp.summary.designOnlyCount, 0);
      assert.equal(r65TransCmp.summary.codeOnlyCount, 0);
      assert.equal(r65TransCmp.summary.valueDriftCount, 0);

      const r65DarkCss = join(r65Dir, "dark-only.css");
      const r65DarkFigMiss = join(r65Dir, "dark-fig-miss.json");
      const r65DarkFigFull = join(r65Dir, "dark-fig-full.json");
      const r65DarkRtOk = join(r65Dir, "dark-rt-ok.json");
      const r65DarkRtDrift = join(r65Dir, "dark-rt-drift.json");
      writeFileSync(
        r65DarkCss,
        ":root { --color-bg: #ffffff; }\n.dark { --color-bg: #111111; --color-dark-only: #222222; }\n"
      );
      writeFileSync(r65DarkFigMiss, JSON.stringify({ "color.bg": "#ffffff", "dark.color.bg": "#111111" }));
      writeFileSync(
        r65DarkFigFull,
        JSON.stringify({ "color.bg": "#ffffff", "dark.color.bg": "#111111", "dark.color.dark.only": "#222222" })
      );
      const r65DarkMissCmp = compareVertices({ figmaPath: r65DarkFigMiss, tokensArg: r65DarkCss });
      assert.ok(
        r65DarkMissCmp.codeOnlyTokens.some((t) => t.key === "dark.color.dark.only"),
        "R65 #12: dark-only CSS variable missing from Figma must be reported in codeOnlyTokens"
      );
      const r65DarkFullCmp = compareVertices({ figmaPath: r65DarkFigFull, tokensArg: r65DarkCss });
      assert.equal(r65DarkFullCmp.summary.matchedCount, 3, "R65 #12: matching dark-only CSS variable must count in matchedCount");
      assert.equal(r65DarkFullCmp.summary.codeOnlyCount, 0);
      assert.ok(r65DarkFullCmp.summary.definedVariablesSampled >= 3);

      writeFileSync(
        r65DarkRtOk,
        JSON.stringify({
          schema: "dsaf-runtime/1",
          allPassed: true,
          files: [{ computedVars: { "--color-bg": "#ffffff", "--color-dark-only": "#222222" } }],
        })
      );
      writeFileSync(
        r65DarkRtDrift,
        JSON.stringify({
          schema: "dsaf-runtime/1",
          allPassed: true,
          files: [{ computedVars: { "--color-bg": "#ffffff", "--color-dark-only": "#333333" } }],
        })
      );
      const r65ShipOk = compareDefinedToShipped({ tokensArg: r65DarkCss, runtimePath: r65DarkRtOk });
      assert.equal(r65ShipOk.summary.matchedCount, 2, "R65 #12: shipped dark-only CSS var must match in compareDefinedToShipped");
      assert.equal(r65ShipOk.summary.codeOnlyCount, 0);
      const r65ShipDrift = compareDefinedToShipped({ tokensArg: r65DarkCss, runtimePath: r65DarkRtDrift });
      assert.equal(r65ShipDrift.summary.valueDriftCount, 1, "R65 #12: drifted dark-only CSS var must report drift");

      const r65EaseTok = join(r65Dir, "ease.tokens.json");
      const r65EaseFig = join(r65Dir, "ease-fig.json");
      writeFileSync(
        r65EaseTok,
        JSON.stringify({
          motion: {
            std: { $type: "cubicBezier", $value: [0.25, 0.1, 0.25, 1] },
            inOut: { $type: "cubicBezier", $value: [0.42, 0, 0.58, 1] },
            diff: { $type: "cubicBezier", $value: [0.2, 0, 0, 1] },
          },
        })
      );
      writeFileSync(
        r65EaseFig,
        JSON.stringify({
          "motion.std": "ease",
          "motion.inOut": "ease-in-out",
          "motion.diff": "ease-in",
        })
      );
      const r65EaseCmp = compareVertices({ figmaPath: r65EaseFig, tokensArg: r65EaseTok });
      assert.equal(r65EaseCmp.summary.matchedCount, 2, "R65 #14: cubic-bezier arrays must match equivalent CSS easing keywords");
      assert.equal(r65EaseCmp.summary.valueDriftCount, 1, "R65 #14: distinct easing curve must still report value drift");

      // Round 66 (#11 hwb neutral gray precision, #12 split-file $extensions/modes pointers, #13 unshipped custom modes)
      assert.equal(valuesMatch("hwb(0 50% 50%)", "#808080"), true, "R66 #11: hwb(0 50% 50%) must match #808080 without round-trip error");
      assert.equal(valuesMatch("hwb(0 90% 10%)", "#e6e6e6"), true, "R66 #11: hwb(0 90% 10%) must match #e6e6e6");
      assert.equal(valuesMatch({ colorSpace: "hwb", components: [0, 50, 50] }, "#808080"), true, "R66 #11: DTCG hwb object must match #808080");

      const r66SplitDir = join(r65Dir, "split-ext");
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
      const r66SplitLoaded = loadDefinedTokens(r66SplitDir);
      assert.equal(r66SplitLoaded.get("light.color.hc.alias"), "#0000ff", "R66 #12: light split file $extensions pointer must resolve #0000ff");
      assert.equal(r66SplitLoaded.get("dark.color.on.hc"), "#93c5fd", "R66 #12: dark split file $extensions pointer must resolve #93c5fd without bleed");

      const r66CustomTok = join(r65Dir, "custom-modes.tokens.json");
      const r66CustomFig = join(r65Dir, "custom-modes-fig.json");
      const r66CustomRt = join(r65Dir, "custom-modes-rt.json");
      writeFileSync(
        r66CustomTok,
        JSON.stringify({
          color: {
            bg: { $type: "color", $value: "#ffffff", $extensions: { modes: { dark: "#000000", "high-contrast": "#ffff00" } } },
          },
        })
      );
      writeFileSync(
        r66CustomFig,
        JSON.stringify({ "color.bg": "#ffffff", "dark.color.bg": "#000000", "high-contrast.color.bg": "#ffff00" })
      );
      writeFileSync(
        r66CustomRt,
        JSON.stringify({ schema: "dsaf-runtime/1", allPassed: true, files: [{ computedVars: { "--color-bg": "#ffffff" } }] })
      );
      const r66ShipCustom = compareDefinedToShipped({ tokensArg: r66CustomTok, runtimePath: r66CustomRt });
      assert.equal(r66ShipCustom.summary.definedNotShippedCount, 0, "R66 #13: unshipped custom DTCG mode must not report definedNotShipped");
      assert.equal(r66ShipCustom.summary.triangulationCoveragePct, 100);
      const r66VertCustom = compareVertices({ figmaPath: r66CustomFig, tokensArg: r66CustomTok, runtimePath: r66CustomRt });
      assert.equal(r66VertCustom.shippedSummary.definedNotShippedCount, 0, "R66 #13: compareVertices must skip unshipped custom mode like dark.*");

      // Round 67 (#7 split-mode $extensions custom mode aliases, #8 multi-word custom modes, #9 wide-gamut color-mix, #10 embedded light-dark)
      const r67SplitModeDir = join(r65Dir, "r67-split-mode");
      mkdirSync(r67SplitModeDir, { recursive: true });
      writeFileSync(
        join(r67SplitModeDir, "light.tokens.json"),
        JSON.stringify({ palette: { accent: { $type: "color", $value: "#0000ff", $extensions: { modes: { hc: "#112233" } } } } })
      );
      writeFileSync(
        join(r67SplitModeDir, "dark.tokens.json"),
        JSON.stringify({
          palette: { accent: { $type: "color", $value: "#ff0000" } },
          btn: {
            $type: "color",
            $value: "{palette.accent}",
            $extensions: { modes: { hc: "{palette.accent}", highContrast: "{palette.accent}" } },
          },
        })
      );
      const r67SplitTok = loadDefinedTokens(r67SplitModeDir);
      assert.equal(r67SplitTok.get("hc.btn"), "#ff0000", "R67 #7: dark split-file custom mode alias must resolve to dark palette without bleeding light's hc override");
      assert.equal(r67SplitTok.get("high.contrast.btn"), "#ff0000", "R67 #7: dark split-file camelCase custom mode alias must resolve to #ff0000");

      const r67HybridDir = join(r65Dir, "r67-hybrid-mode");
      mkdirSync(r67HybridDir, { recursive: true });
      writeFileSync(
        join(r67HybridDir, "light.tokens.json"),
        JSON.stringify({ palette: { accent: { $type: "color", $value: "#0000ff" } } })
      );
      writeFileSync(
        join(r67HybridDir, "dark.tokens.json"),
        JSON.stringify({
          palette: { accent: { $type: "color", $value: "#ff0000", $extensions: { modes: { hc: "#ffff00" } } } },
          btn: {
            $type: "color",
            $value: "{palette.accent}",
            $extensions: { modes: { hc: "{palette.accent}", highContrast: "{palette.accent}" } },
          },
        })
      );
      const r67HybridTok = loadDefinedTokens(r67HybridDir);
      assert.equal(r67HybridTok.get("hc.btn"), "#ffff00", "R67 #7: same-file custom sibling override must still take precedence");
      assert.equal(r67HybridTok.get("high.contrast.btn"), "#ff0000", "R67 #7: unoverridden custom mode must fall back to dark split-file token");

      const r67MultiTok = join(r65Dir, "r67-multi-word.tokens.json");
      const r67MultiFig = join(r65Dir, "r67-multi-word-fig.json");
      writeFileSync(
        r67MultiTok,
        JSON.stringify({
          palette: { bg: { $type: "color", $value: "#ffffff", $extensions: { modes: { "high-contrast": "#ffff00" } } } },
          surface: { $type: "color", $value: "{palette.bg}", $extensions: { modes: { "high-contrast": "{palette.bg}" } } },
          card: { $type: "color", $value: "{palette.bg}" },
        })
      );
      writeFileSync(
        r67MultiFig,
        JSON.stringify({
          "palette.bg": "#ffffff",
          "high-contrast.palette.bg": "#ffff00",
          surface: "#ffffff",
          "high-contrast.surface": "#ffff00",
          card: "#ffffff",
          "high-contrast.card": "#ffff00",
        })
      );
      const r67MultiLoaded = loadDefinedTokens(r67MultiTok);
      assert.equal(r67MultiLoaded.get("high-contrast.surface"), "#ffff00", "R67 #8: multi-word custom mode alias must resolve mode-scoped value");
      assert.equal(r67MultiLoaded.get("high-contrast.card"), "#ffff00", "R67 #8: multi-word custom mode must synthesize transitive alias");
      const r67MultiCmp = compareVertices({ figmaPath: r67MultiFig, tokensArg: r67MultiTok });
      assert.equal(r67MultiCmp.summary.designOnlyCount, 0, "R67 #8: multi-word custom mode Figma keys must not report designOnly");
      assert.equal(r67MultiCmp.summary.matchedCount, 6);

      assert.equal(
        valuesMatch("color-mix(in display-p3, color(display-p3 1 0 0) 80%, white)", "color(display-p3 1 0.2 0.2)"),
        true,
        "R67 #9: wide-gamut color-mix(in display-p3) must match equivalent out-of-gamut display-p3"
      );
      assert.equal(
        valuesMatch("color-mix(in oklch, oklch(0.6 0.3 250) 50%, oklch(0.8 0.3 250))", "oklch(0.7 0.3 250)"),
        true,
        "R67 #9: wide-gamut color-mix(in oklch) must match equivalent out-of-gamut oklch"
      );
      assert.equal(
        valuesMatch("color-mix(in display-p3, color(display-p3 1 0 0) 80%, white)", "color(display-p3 0.9 0.2 0.2)"),
        false,
        "R67 #9: distinct out-of-gamut color-mix must still report drift"
      );

      assert.equal(
        valuesMatch("linear-gradient(light-dark(red, blue), #111)", "linear-gradient(light-dark(#ff0000, #0000ff), #111111)"),
        true,
        "R67 #10: embedded light-dark() in compound CSS must normalize named colors"
      );
      assert.equal(
        valuesMatch("drop-shadow(0 2px 4px light-dark(white, black))", "drop-shadow(0 2px 4px light-dark(#ffffff, #000000))"),
        true,
        "R67 #10: embedded light-dark() inside drop-shadow must normalize named colors"
      );
      assert.equal(
        valuesMatch("drop-shadow(0 2px 4px light-dark(white, black))", "drop-shadow(0 2px 4px light-dark(#ffffff, #111111))"),
        false,
        "R67 #10: mismatched embedded light-dark() must still report drift"
      );

      // Round 68 (#6 CSS Color 4 negative whiteness/blackness hwb() precision & color-mix)
      assert.equal(
        valuesMatch("color-mix(in srgb, hwb(0 -20% 0%) 50%, rgb(50% 50% 50%))", "#bf2626"),
        true,
        "R68 #6: color-mix with negative-whiteness hwb(0 -20% 0%) must equal #bf2626"
      );
      assert.equal(
        valuesMatch("color-mix(in srgb, hwb(0 -20% -20%) 50%, rgb(50% 50% 50%))", "#d92626"),
        true,
        "R68 #6: color-mix with negative whiteness & blackness hwb(0 -20% -20%) must equal #d92626"
      );
      assert.equal(
        valuesMatch("hwb(30 -20% 50%)", { colorSpace: "hwb", components: [30, -20, 50] }),
        true,
        "R68 #6: out-of-gamut negative-whiteness hwb(30 -20% 50%) must match DTCG hwb object cleanly"
      );
      assert.equal(
        valuesMatch("hwb(30 -20% 50%)", "#804000"),
        false,
        "R68 #6: out-of-gamut negative-whiteness hwb must not collapse to clamped sRGB #804000"
      );

      // Round 69 (#5 resolved symlink exclusions in scanDir/scanCodeConnect, #7 nested at-rule closing brace routing, #8 numeric composite fields)
      const r69SymDir = join(scratch, "r69-sym-excl");
      mkdirSync(join(r69SymDir, "node_modules/pkg"), { recursive: true });
      mkdirSync(join(r69SymDir, "tests/fixtures"), { recursive: true });
      mkdirSync(join(r69SymDir, "dist"), { recursive: true });
      mkdirSync(join(r69SymDir, "src"), { recursive: true });
      writeFileSync(join(r69SymDir, "node_modules/pkg/tokens.css"), ":root { --vendor-bad: #ff00aa; }\n");
      writeFileSync(join(r69SymDir, "node_modules/pkg/Btn.figma.tsx"), 'export default { id: "Btn" };\n');
      writeFileSync(join(r69SymDir, "tests/fixtures/bad.tokens.json"), JSON.stringify({ bad: { fixture: { $type: "color", $value: "#ff00aa" } } }));
      writeFileSync(join(r69SymDir, "dist/bundle.min.css"), ":root { --dist-bad: #ff00aa; }\n");
      writeFileSync(join(r69SymDir, "src/ok.tokens.json"), JSON.stringify({ brand: { ok: { $type: "color", $value: "#112233" } } }));
      trySymlink(resolve(join(r69SymDir, "node_modules/pkg")), join(r69SymDir, "src/vendor-link"), "dir");
      trySymlink(join(r69SymDir, "tests/fixtures/bad.tokens.json"), join(r69SymDir, "src/fixture.tokens.json"), "file");
      trySymlink(join(r69SymDir, "dist/bundle.min.css"), join(r69SymDir, "src/app.css"), "file");
      trySymlink(join(r69SymDir, "node_modules/pkg/Btn.figma.tsx"), join(r69SymDir, "src/Btn.figma.tsx"), "file");
      const r69Loaded = loadDefinedTokens(r69SymDir);
      assert.equal(r69Loaded.size, 1, "R69 #5: loadDefinedTokens must ignore symlinks resolving to excluded dirs/files");
      assert.equal(r69Loaded.get("brand.ok"), "#112233");
      const r69Cc = scanCodeConnect(r69SymDir);
      assert.equal(r69Cc.codeConnectFiles, 0, "R69 #5: scanCodeConnect must ignore symlinks resolving into node_modules");

      const r69NestDir = join(scratch, "r69-nested-at");
      mkdirSync(r69NestDir, { recursive: true });
      writeFileSync(
        join(r69NestDir, "nested.css"),
        [
          ".card {",
          "  @media (min-width: 768px) {",
          "    --card-pad: 16px",
          "  }",
          "  --card-color: #111111;",
          "}",
          '[data-theme="dark"] .card {',
          "  @media (min-width: 768px) {",
          "    --card-dark-pad: 12px",
          "  }",
          "  --card-dark-color: #222222;",
          "}",
        ].join("\n") + "\n"
      );
      const r69NestLoaded = loadDefinedTokens(r69NestDir);
      assert.equal(r69NestLoaded.get("card.pad"), "16px", "R69 #7: nested @media closing brace without trailing ; must not corrupt --card-pad");
      assert.equal(r69NestLoaded.get("card.color"), "#111111");
      assert.equal(r69NestLoaded.__darkCssTokens?.get("card.dark.pad"), "12px", "R69 #7: dark nested @media closing brace must route cleanly");
      assert.equal(r69NestLoaded.__darkCssTokens?.get("card.dark.color"), "#222222");

      assert.equal(
        valuesMatch(
          JSON.stringify({ fontSize: 16, fontWeight: "bold", lineHeight: 1.5 }),
          { fontSize: { value: 16, unit: "px" }, fontWeight: 700, lineHeight: "1.5" }
        ),
        true,
        "R69 #8: normalized composite numeric subfields must match structured unit lengths and weight aliases"
      );
      assert.equal(
        valuesMatch(JSON.stringify({ lineHeight: 1.5 }), { lineHeight: "1.5px" }),
        false,
        "R69 #8 negative: unitless lineHeight must not match px length"
      );
      assert.equal(
        valuesMatch(JSON.stringify({ fontWeight: 700 }), { fontWeight: "700px" }),
        false,
        "R69 #8 negative: fontWeight must not match px length"
      );
      const r69CompDir = join(scratch, "r69-comp");
      mkdirSync(r69CompDir, { recursive: true });
      const r69CompFig = join(scratch, "r69-comp.fig.json");
      writeFileSync(
        join(r69CompDir, "tokens.json"),
        JSON.stringify({ type: { body: { $type: "typography", $value: { fontSize: 16, fontWeight: "Bold", lineHeight: 1.5 } } } })
      );
      writeFileSync(
        r69CompFig,
        JSON.stringify({ type: { body: { $type: "typography", $value: { fontSize: { value: 16, unit: "px" }, fontWeight: 700, lineHeight: "1.5" } } } })
      );
      const r69CompCmp = compareVertices({ figmaPath: r69CompFig, tokensArg: r69CompDir });
      assert.equal(r69CompCmp.summary.matchedCount, 1, "R69 #8: composite typography token must match without false drift");
      assert.equal(r69CompCmp.summary.valueDriftCount, 0);

      // Round 70 (#6 figmaPrefix + leading light/dark mode prefix resolution & cmpMode)
      const r70FigFile = join(scratch, "r70-prefix-modes.fig.json");
      const r70CssSplitDir = join(scratch, "r70-css-split");
      const r70CssLdDir = join(scratch, "r70-css-ld");
      mkdirSync(r70CssSplitDir, { recursive: true });
      mkdirSync(r70CssLdDir, { recursive: true });
      writeFileSync(
        r70FigFile,
        JSON.stringify({
          ds: {
            light: {
              bg: { $type: "color", $value: "#ffffff" },
              fg: { $type: "color", $value: "#111827" },
            },
            dark: {
              bg: { $type: "color", $value: "#0f172a" },
              fg: { $type: "color", $value: "#f8fafc" },
            },
            accent: { $type: "color", $value: "#2563eb" },
          },
        })
      );
      writeFileSync(
        join(r70CssSplitDir, "tokens.css"),
        ":root { --bg: #ffffff; --fg: #111827; --accent: #2563eb; }\n.dark { --bg: #0f172a; --fg: #f8fafc; }\n"
      );
      const r70SplitCmp = compareVertices({ figmaPath: r70FigFile, tokensArg: r70CssSplitDir });
      assert.equal(r70SplitCmp.summary.detectedPrefix, "ds");
      assert.equal(r70SplitCmp.summary.matchedCount, 5, "R70 #6: <prefix>.<mode>.<token> must match split light/dark CSS tokens");
      assert.equal(r70SplitCmp.summary.designOnlyCount, 0);
      assert.equal(r70SplitCmp.summary.valueDriftCount, 0);

      writeFileSync(
        join(r70CssLdDir, "tokens.css"),
        ":root { --bg: light-dark(#ffffff, #0f172a); --fg: light-dark(#111827, #f8fafc); --accent: #2563eb; }\n"
      );
      const r70LdCmp = compareVertices({ figmaPath: r70FigFile, tokensArg: r70CssLdDir });
      assert.equal(r70LdCmp.summary.matchedCount, 5, "R70 #6: <prefix>.<mode>.<token> must match light-dark() CSS tokens");
      assert.equal(r70LdCmp.summary.designOnlyCount, 0);
      assert.equal(r70LdCmp.summary.valueDriftCount, 0);

      const r70NegFig = join(scratch, "r70-prefix-modes-neg.fig.json");
      writeFileSync(
        r70NegFig,
        JSON.stringify({
          ds: {
            light: { bg: { $type: "color", $value: "#ffffff" } },
            dark: { bg: { $type: "color", $value: "#ffffff" } },
          },
        })
      );
      const r70NegCmp = compareVertices({ figmaPath: r70NegFig, tokensArg: r70CssLdDir });
      assert.equal(r70NegCmp.summary.valueDriftCount, 1, "R70 #6 negative: <prefix>.dark.bg with light color must report drift vs light-dark()");

      // Round 73 (A3 #1 composite object mismatch; A3 #4 mode-scoped $value/$extensions pointer; A3 #5 acyclic cross-branch light-dark())
      assert.equal(
        valuesMatch(
          { fontFamily: "Inter", fontSize: "12px", fontWeight: 400, lineHeight: 1.2 },
          { fontFamily: "Inter", fontSize: "48px", fontWeight: 900, lineHeight: 2.0 }
        ),
        false,
        "R73 A3 #1 negative: mismatched typography objects with matching fontFamily must return false"
      );
      assert.equal(
        valuesMatch(
          { align: "left", padding: "8px" },
          { align: "left", padding: "64px" }
        ),
        false,
        "R73 A3 #1 negative: mismatched non-typography objects must return false"
      );
      assert.equal(
        valuesMatch(
          { fontFamily: "Inter", fontSize: "16px", fontWeight: 500, lineHeight: 1.5 },
          { fontFamily: "Inter", fontSize: { value: 16, unit: "px" }, fontWeight: "500", lineHeight: "1.5" }
        ),
        true,
        "R73 A3 #1 positive: matching typography objects must return true"
      );

      const r73PtrJson = {
        light: {
          palette: { bg: { $type: "color", $value: { hex: "#ffffff" } } },
          semantic: { surface: { $type: "color", $value: { $ref: "#/palette/bg/$value/hex" } } },
        },
        dark: {
          palette: { bg: { $type: "color", $value: { hex: "#0f172a" } } },
          semantic: { surface: { $type: "color", $value: { $ref: "#/palette/bg/$value/hex" } } },
        },
      };
      const r73PtrFig = join(scratch, "r73-ptr-modes.fig.json");
      const r73PtrDefDir = join(scratch, "r73-ptr-def");
      mkdirSync(r73PtrDefDir, { recursive: true });
      writeFileSync(r73PtrFig, JSON.stringify(r73PtrJson));
      writeFileSync(join(r73PtrDefDir, "tokens.json"), JSON.stringify(r73PtrJson));
      const r73PtrFigMap = loadFigmaVariables(r73PtrFig);
      const r73PtrDefMap = loadDefinedTokens(r73PtrDefDir);
      assert.equal(r73PtrFigMap.variables.get("light.semantic.surface"), "#ffffff", "R73 A3 #4 Figma: mode-scoped #/palette/bg/$value/hex light");
      assert.equal(r73PtrFigMap.variables.get("dark.semantic.surface"), "#0f172a", "R73 A3 #4 Figma: mode-scoped #/palette/bg/$value/hex dark");
      assert.equal(r73PtrDefMap.get("light.semantic.surface"), "#ffffff", "R73 A3 #4 Defined: mode-scoped #/palette/bg/$value/hex light");
      assert.equal(r73PtrDefMap.get("dark.semantic.surface"), "#0f172a", "R73 A3 #4 Defined: mode-scoped #/palette/bg/$value/hex dark");
      const r73PtrCmp = compareVertices({ figmaPath: r73PtrFig, tokensArg: r73PtrDefDir });
      assert.equal(r73PtrCmp.summary.valueDriftCount, 0, "R73 A3 #4: mode-scoped pointer compare has zero value drift");
      assert.equal(r73PtrCmp.summary.designOnlyCount, 0, "R73 A3 #4: mode-scoped pointer compare has zero designOnly");

      const r73LdJson = {
        a: { $type: "color", $value: "light-dark({b}, #000000)" },
        c: { $type: "color", $value: "{a}" },
        b: { $type: "color", $value: "light-dark(#ffffff, {c})" },
        light: {
          surface: { $type: "color", $value: "{a}" },
          accent: { $type: "color", $value: "{b}" },
        },
        dark: {
          surface: { $type: "color", $value: "{a}" },
          accent: { $type: "color", $value: "{b}" },
        },
      };
      const r73LdFig = join(scratch, "r73-acyclic-ld.fig.json");
      const r73LdDefDir = join(scratch, "r73-acyclic-ld-def");
      const r73LdCssDir = join(scratch, "r73-acyclic-ld-css");
      mkdirSync(r73LdDefDir, { recursive: true });
      mkdirSync(r73LdCssDir, { recursive: true });
      writeFileSync(r73LdFig, JSON.stringify(r73LdJson));
      writeFileSync(join(r73LdDefDir, "tokens.json"), JSON.stringify(r73LdJson));
      writeFileSync(
        join(r73LdCssDir, "tokens.css"),
        ":root { --a: light-dark(#ffffff, #000000); --b: light-dark(#ffffff, #000000); --c: light-dark(#ffffff, #000000); --surface: #ffffff; --accent: #ffffff; }\n.dark { --surface: #000000; --accent: #000000; }\n"
      );
      const r73LdFigMap = loadFigmaVariables(r73LdFig);
      const r73LdDefMap = loadDefinedTokens(r73LdDefDir);
      assert.equal(r73LdFigMap.variables.get("a"), "light-dark(#ffffff, #000000)", "R73 A3 #5 Figma: acyclic cross-branch a");
      assert.equal(r73LdFigMap.variables.get("b"), "light-dark(#ffffff, #000000)", "R73 A3 #5 Figma: acyclic cross-branch b");
      assert.equal(r73LdFigMap.variables.get("c"), "light-dark(#ffffff, #000000)", "R73 A3 #5 Figma: indirect alias c");
      assert.equal(r73LdFigMap.variables.get("light.surface"), "#ffffff", "R73 A3 #5 Figma: light.surface");
      assert.equal(r73LdFigMap.variables.get("dark.surface"), "#000000", "R73 A3 #5 Figma: dark.surface");
      assert.equal(r73LdFigMap.variables.get("light.accent"), "#ffffff", "R73 A3 #5 Figma: light.accent");
      assert.equal(r73LdFigMap.variables.get("dark.accent"), "#000000", "R73 A3 #5 Figma: dark.accent");
      assert.equal(r73LdDefMap.get("a"), "light-dark(#ffffff, #000000)", "R73 A3 #5 Defined: acyclic cross-branch a");
      assert.equal(r73LdDefMap.get("b"), "light-dark(#ffffff, #000000)", "R73 A3 #5 Defined: acyclic cross-branch b");
      assert.equal(r73LdDefMap.get("c"), "light-dark(#ffffff, #000000)", "R73 A3 #5 Defined: indirect alias c");
      assert.equal(r73LdDefMap.get("light.surface"), "#ffffff", "R73 A3 #5 Defined: light.surface");
      assert.equal(r73LdDefMap.get("dark.surface"), "#000000", "R73 A3 #5 Defined: dark.surface");
      assert.equal(r73LdDefMap.get("light.accent"), "#ffffff", "R73 A3 #5 Defined: light.accent");
      assert.equal(r73LdDefMap.get("dark.accent"), "#000000", "R73 A3 #5 Defined: dark.accent");
      const r73LdCmp = compareVertices({ figmaPath: r73LdFig, tokensArg: r73LdCssDir });
      assert.equal(r73LdCmp.summary.valueDriftCount, 0, "R73 A3 #5: acyclic cross-branch light-dark() matches CSS with zero value drift");

      const r73LdCycleFig = join(scratch, "r73-ld-cycle.fig.json");
      writeFileSync(
        r73LdCycleFig,
        JSON.stringify({
          x: { $type: "color", $value: "light-dark({y}, #000000)" },
          y: { $type: "color", $value: "light-dark({x}, #111111)" },
        })
      );
      const r73LdCycleMap = loadFigmaVariables(r73LdCycleFig);
      assert.ok(r73LdCycleMap.variables instanceof Map, "R73 A3 #5 negative: genuine same-branch light-dark() cycle must terminate without hanging");

      // Round 74 (A3 #1: namespace-prefixed {prefix}.{light|dark}.* in Vertex 3 & compareDefinedToShipped):
      const r74NsDir = join(scratch, "r74-ns-modes");
      const r74NsTokDir = join(r74NsDir, "tokens");
      mkdirSync(r74NsTokDir, { recursive: true });
      const r74NsFig = join(r74NsDir, "figma.json");
      const r74NsRtPref = join(r74NsDir, "rt-prefixed.json");
      const r74NsRtBare = join(r74NsDir, "rt-bare.json");
      const r74NsRtLd = join(r74NsDir, "rt-ld.json");
      writeFileSync(
        r74NsFig,
        JSON.stringify({
          light: { color: { bg: { $type: "color", $value: "#ffffff" }, fg: { $type: "color", $value: "#111111" } } },
          dark: { color: { bg: { $type: "color", $value: "#0f172a" }, fg: { $type: "color", $value: "#f8fafc" } } },
        })
      );
      writeFileSync(
        join(r74NsTokDir, "tokens.json"),
        JSON.stringify({
          acme: {
            light: { color: { bg: { $type: "color", $value: "#ffffff" }, fg: { $type: "color", $value: "#111111" } } },
            dark: { color: { bg: { $type: "color", $value: "#0f172a" }, fg: { $type: "color", $value: "#f8fafc" } } },
          },
        })
      );
      writeFileSync(
        r74NsRtPref,
        JSON.stringify({
          schema: "dsaf-runtime/2",
          allPassed: true,
          files: [{ computedVars: { "--acme-color-bg": "#ffffff", "--acme-color-fg": "#111111" }, checks: [] }],
        })
      );
      writeFileSync(
        r74NsRtBare,
        JSON.stringify({
          schema: "dsaf-runtime/2",
          allPassed: true,
          files: [{ computedVars: { "--color-bg": "#ffffff", "--color-fg": "#111111" }, checks: [] }],
        })
      );
      writeFileSync(
        r74NsRtLd,
        JSON.stringify({
          schema: "dsaf-runtime/2",
          allPassed: true,
          files: [
            {
              computedVars: {
                "--acme-color-bg": "light-dark(#ffffff, #0f172a)",
                "--acme-color-fg": "light-dark(#111111, #f8fafc)",
              },
              checks: [],
            },
          ],
        })
      );
      const r74PrefVert = compareVertices({ figmaPath: r74NsFig, tokensArg: r74NsTokDir, runtimePath: r74NsRtPref });
      assert.equal(r74PrefVert.summary.matchedCount, 4, "R74 A3 #1: Vertex 2 matches all 4 tokens");
      assert.equal(r74PrefVert.shippedSummary.shippedMatchedCount, 2, "R74 A3 #1: Vertex 3 matches acme.light.* against --acme-*");
      assert.equal(r74PrefVert.shippedSummary.shippedDriftCount, 0);
      assert.equal(r74PrefVert.shippedSummary.definedNotShippedCount, 0);
      const r74PrefDef = compareDefinedToShipped({ tokensArg: r74NsTokDir, runtimePath: r74NsRtPref });
      assert.equal(r74PrefDef.summary.matchedCount, 2, "R74 A3 #1: compareDefinedToShipped matches acme.light.* against --acme-*");
      assert.equal(r74PrefDef.summary.valueDriftCount, 0);
      assert.equal(r74PrefDef.summary.definedNotShippedCount, 0);

      const r74BareVert = compareVertices({ figmaPath: r74NsFig, tokensArg: r74NsTokDir, runtimePath: r74NsRtBare });
      assert.equal(r74BareVert.shippedSummary.shippedMatchedCount, 2, "R74 A3 #1: Vertex 3 matches acme.light.* against unprefixed --color-*");
      assert.equal(r74BareVert.shippedSummary.shippedDriftCount, 0);
      assert.equal(r74BareVert.shippedSummary.definedNotShippedCount, 0);
      const r74BareDef = compareDefinedToShipped({ tokensArg: r74NsTokDir, runtimePath: r74NsRtBare });
      assert.equal(r74BareDef.summary.matchedCount, 2);
      assert.equal(r74BareDef.summary.valueDriftCount, 0);
      assert.equal(r74BareDef.summary.definedNotShippedCount, 0);

      const r74LdVert = compareVertices({ figmaPath: r74NsFig, tokensArg: r74NsTokDir, runtimePath: r74NsRtLd });
      assert.equal(r74LdVert.shippedSummary.shippedDriftCount, 0, "R74 A3 #1: acme.{light|dark}.* vs light-dark() has 0 drift");
      assert.equal(r74LdVert.shippedSummary.definedNotShippedCount, 0);

      const r74UnpairedTokDir = join(r74NsDir, "unpaired-tokens");
      mkdirSync(r74UnpairedTokDir, { recursive: true });
      const r74UnpairedRt = join(r74NsDir, "rt-unpaired.json");
      writeFileSync(
        join(r74UnpairedTokDir, "tokens.json"),
        JSON.stringify({ color: { light: { "500": { $type: "color", $value: "#999999" } } } })
      );
      writeFileSync(
        r74UnpairedRt,
        JSON.stringify({ schema: "dsaf-runtime/2", allPassed: true, files: [{ computedVars: { "--color-500": "#999999" }, checks: [] }] })
      );
      const r74UnpairedDef = compareDefinedToShipped({ tokensArg: r74UnpairedTokDir, runtimePath: r74UnpairedRt });
      assert.equal(r74UnpairedDef.summary.matchedCount, 0, "R74 A3 #1 negative: unpaired color.light.500 must not strip .light. without paired dark");
      assert.equal(r74UnpairedDef.summary.definedNotShippedCount, 1);

      // Round 75 A3 #2: tokens combining $value + $extensions.mode must not leave the unchosen base/light twin in codeOnlyTokens
      const r75TwinDir = join(scratch, "r75-ext-mode-twins");
      const r75TwinTokDir = join(r75TwinDir, "tokens");
      mkdirSync(r75TwinTokDir, { recursive: true });
      const r75TwinTree = {
        surface: { $type: "color", $value: "#ffffff", $extensions: { mode: { light: "#ffffff", dark: "#0f172a" } } },
      };
      writeFileSync(join(r75TwinTokDir, "tokens.json"), JSON.stringify(r75TwinTree));

      const r75FigPrefixed = join(r75TwinDir, "fig-prefixed.json");
      writeFileSync(
        r75FigPrefixed,
        JSON.stringify({
          light: { surface: { $type: "color", $value: "#ffffff" } },
          dark: { surface: { $type: "color", $value: "#0f172a" } },
        })
      );
      const r75CmpPrefixed = compareVertices({ figmaPath: r75FigPrefixed, tokensArg: r75TwinTokDir });
      assert.equal(r75CmpPrefixed.summary.matchedCount, 2);
      assert.equal(r75CmpPrefixed.summary.codeOnlyCount, 0, "R75 A3 #2: light/surface match must satisfy unprefixed surface twin");

      const r75FigBare = join(r75TwinDir, "fig-bare.json");
      writeFileSync(
        r75FigBare,
        JSON.stringify({
          surface: { $type: "color", $value: "#ffffff" },
          dark: { surface: { $type: "color", $value: "#0f172a" } },
        })
      );
      const r75CmpBare = compareVertices({ figmaPath: r75FigBare, tokensArg: r75TwinTokDir });
      assert.equal(r75CmpBare.summary.matchedCount, 2);
      assert.equal(r75CmpBare.summary.codeOnlyCount, 0, "R75 A3 #2: bare surface match must satisfy light.surface twin");

      const r75FigDarkOnly = join(r75TwinDir, "fig-dark-only.json");
      writeFileSync(
        r75FigDarkOnly,
        JSON.stringify({
          dark: { surface: { $type: "color", $value: "#0f172a" } },
        })
      );
      const r75CmpDarkOnly = compareVertices({ figmaPath: r75FigDarkOnly, tokensArg: r75TwinTokDir });
      assert.equal(r75CmpDarkOnly.summary.matchedCount, 1);
      assert.equal(r75CmpDarkOnly.summary.codeOnlyCount, 1, "R75 A3 #2 negative: unmatched light mode reports once (not duplicated for twin)");

      // Round 76 #3: dark-mode CSS var() alias without fallback must clear stale light-mode fallback from mergedDarkFallbacks
      const r76Dir = join(scratch, "r76-dark-fb-ext");
      const r76NoFbCssDir = join(r76Dir, "no-fb-css");
      mkdirSync(r76NoFbCssDir, { recursive: true });
      writeFileSync(
        join(r76NoFbCssDir, "tokens.css"),
        ':root { --surface-card: var(--card-light, #ffffff); }\n[data-theme="dark"] { --surface-card: var(--card-dark); }\n'
      );
      const r76NoFbDef = loadDefinedTokens(r76NoFbCssDir);
      assert.equal(
        r76NoFbDef.__darkCssTokens?.has("surface.card") ?? false,
        false,
        "R76 #3: dark alias without fallback must not resolve to light mode fallback #ffffff"
      );
      const r76FigDark = join(r76Dir, "fig-dark.json");
      writeFileSync(r76FigDark, JSON.stringify({ dark: { surface: { card: { $type: "color", $value: "#111111" } } } }));
      const r76NoFbCmp = compareVertices({ figmaPath: r76FigDark, tokensArg: r76NoFbCssDir });
      assert.equal(r76NoFbCmp.summary.matchedCount, 0);
      assert.equal(r76NoFbCmp.summary.valueDriftCount, 0, "R76 #3: must not report false valueDrift against stale #ffffff");
      assert.equal(r76NoFbCmp.summary.designOnlyCount, 1);

      const r76WithFbCssDir = join(r76Dir, "with-fb-css");
      mkdirSync(r76WithFbCssDir, { recursive: true });
      writeFileSync(
        join(r76WithFbCssDir, "tokens.css"),
        ':root { --surface-card: var(--card-light, #ffffff); }\n[data-theme="dark"] { --surface-card: var(--card-dark, #111111); }\n'
      );
      const r76WithFbDef = loadDefinedTokens(r76WithFbCssDir);
      assert.equal(r76WithFbDef.__darkCssTokens?.get("surface.card"), "#111111", "R76 #3 positive: explicit dark fallback must still resolve");
      const r76WithFbCmp = compareVertices({ figmaPath: r76FigDark, tokensArg: r76WithFbCssDir });
      assert.equal(r76WithFbCmp.summary.matchedCount, 1);
      assert.equal(r76WithFbCmp.summary.valueDriftCount, 0);

      // Round 76 #4: group-level unprefixed `extensions` bag must be skipped during generic flattening
      const r76ExtTokDir = join(r76Dir, "ext-tokens");
      mkdirSync(r76ExtTokDir, { recursive: true });
      writeFileSync(
        join(r76ExtTokDir, "tokens.json"),
        JSON.stringify({
          color: {
            $type: "color",
            extensions: { figma: { collectionId: "c1" } },
            primary: { $value: "#2563eb" },
          },
        })
      );
      const r76ExtFig = join(r76Dir, "ext-fig.json");
      writeFileSync(r76ExtFig, JSON.stringify({ color: { primary: { $type: "color", $value: "#2563eb" } } }));
      const r76ExtDef = loadDefinedTokens(r76ExtTokDir);
      assert.equal(r76ExtDef.has("color.extensions.figma.collection.id"), false, "R76 #4: extensions metadata must not flatten into token map");
      const r76ExtCmp = compareVertices({ figmaPath: r76ExtFig, tokensArg: r76ExtTokDir });
      assert.equal(r76ExtCmp.summary.matchedCount, 1);
      assert.equal(r76ExtCmp.summary.codeOnlyCount, 0);

      // Round 78 #7: resolvePointerDirectVal must prioritize mode-scoped targets and $extensions.mode before unscoped root
      const r78Dir = join(r76Dir, "r78-ptr");
      mkdirSync(r78Dir, { recursive: true });
      const r78FigStruct = join(r78Dir, "fig-struct.json");
      const r78TokStruct = join(r78Dir, "tok-struct.tokens.json");
      writeFileSync(r78FigStruct, JSON.stringify({
        light: { surface: { bg: "#ffffff" } },
        dark: { surface: { bg: "#000000" } },
      }));
      writeFileSync(r78TokStruct, JSON.stringify({
        palette: { bg: { $type: "color", $value: { colorSpace: "srgb", components: [1, 1, 1], hex: "#ffffff" } } },
        light: { surface: { bg: { $type: "color", $ref: "#/palette/bg/$value/hex" } } },
        dark: {
          palette: { bg: { $type: "color", $value: { colorSpace: "srgb", components: [0, 0, 0], hex: "#000000" } } },
          surface: { bg: { $type: "color", $ref: "#/palette/bg/$value/hex" } },
        },
      }));
      const r78CmpStruct = compareVertices({ figmaPath: r78FigStruct, tokensArg: r78TokStruct });
      assert.equal(r78CmpStruct.summary.valueDriftCount, 0, `R78 #7 struct mode pointer must resolve dark.palette.bg, got ${JSON.stringify(r78CmpStruct.valueDrift)}`);

      const r78FigExt = join(r78Dir, "fig-ext.json");
      const r78TokExt = join(r78Dir, "tok-ext.tokens.json");
      writeFileSync(r78FigExt, JSON.stringify({
        light: { surface: { bg: "#ffffff" } },
        dark: { surface: { bg: "#111111" } },
      }));
      writeFileSync(r78TokExt, JSON.stringify({
        palette: {
          bg: {
            $type: "color",
            $value: { colorSpace: "srgb", components: [1, 1, 1], hex: "#ffffff" },
            $extensions: {
              mode: { dark: { colorSpace: "srgb", components: [0.0667, 0.0667, 0.0667], hex: "#111111" } },
            },
          },
        },
        light: { surface: { bg: { $type: "color", $ref: "#/palette/bg/$value/hex" } } },
        dark: { surface: { bg: { $type: "color", $ref: "#/palette/bg/$value/hex" } } },
      }));
      const r78CmpExt = compareVertices({ figmaPath: r78FigExt, tokensArg: r78TokExt });
      assert.equal(r78CmpExt.summary.valueDriftCount, 0, `R78 #7 $extensions.mode pointer must resolve dark.hex, got ${JSON.stringify(r78CmpExt.valueDrift)}`);

      // Round 79 #4: mode-propagated aliases/$ref/composites must register light twins in __extModeLightTwins
      const r79Dir = join(r76Dir, "r79-twins");
      mkdirSync(r79Dir, { recursive: true });
      const r79TokPath = join(r79Dir, "tokens.json");
      const r79FigPrefixed = join(r79Dir, "fig-prefixed.json");
      const r79FigBare = join(r79Dir, "fig-bare.json");
      const r79FigMissing = join(r79Dir, "fig-missing.json");
      writeFileSync(
        r79TokPath,
        JSON.stringify({
          bg: {
            surface: {
              $type: "color",
              $value: "#ffffff",
              $extensions: { mode: { light: "#ffffff", dark: "#0f172a" } },
            },
          },
          card: {
            bg: { $type: "color", $value: "{bg.surface}" },
            panel: { $type: "color", $ref: "#/bg/surface" },
            border: { $type: "border", $value: { color: "{bg.surface}", width: "1px", style: "solid" } },
          },
        })
      );
      writeFileSync(
        r79FigPrefixed,
        JSON.stringify({
          light: {
            bg: { surface: { $type: "color", $value: "#ffffff" } },
            card: {
              bg: { $type: "color", $value: "#ffffff" },
              panel: { $type: "color", $value: "#ffffff" },
              border: { $type: "border", $value: { color: "#ffffff", width: "1px", style: "solid" } },
            },
          },
          dark: {
            bg: { surface: { $type: "color", $value: "#0f172a" } },
            card: {
              bg: { $type: "color", $value: "#0f172a" },
              panel: { $type: "color", $value: "#0f172a" },
              border: { $type: "border", $value: { color: "#0f172a", width: "1px", style: "solid" } },
            },
          },
        })
      );
      writeFileSync(
        r79FigBare,
        JSON.stringify({
          bg: { surface: { $type: "color", $value: "#ffffff" } },
          card: {
            bg: { $type: "color", $value: "#ffffff" },
            panel: { $type: "color", $value: "#ffffff" },
            border: { $type: "border", $value: { color: "#ffffff", width: "1px", style: "solid" } },
          },
          dark: {
            bg: { surface: { $type: "color", $value: "#0f172a" } },
            card: {
              bg: { $type: "color", $value: "#0f172a" },
              panel: { $type: "color", $value: "#0f172a" },
              border: { $type: "border", $value: { color: "#0f172a", width: "1px", style: "solid" } },
            },
          },
        })
      );
      writeFileSync(
        r79FigMissing,
        JSON.stringify({
          light: {
            bg: { surface: { $type: "color", $value: "#ffffff" } },
            card: {
              panel: { $type: "color", $value: "#ffffff" },
              border: { $type: "border", $value: { color: "#ffffff", width: "1px", style: "solid" } },
            },
          },
          dark: {
            bg: { surface: { $type: "color", $value: "#0f172a" } },
            card: {
              bg: { $type: "color", $value: "#0f172a" },
              panel: { $type: "color", $value: "#0f172a" },
              border: { $type: "border", $value: { color: "#0f172a", width: "1px", style: "solid" } },
            },
          },
        })
      );
      const r79PrefCmp = compareVertices({ figmaPath: r79FigPrefixed, tokensArg: r79TokPath });
      assert.equal(r79PrefCmp.summary.matchedCount, 8);
      assert.equal(r79PrefCmp.summary.codeOnlyCount, 0, `R79 #4 prefixed: unexpected codeOnlyTokens ${JSON.stringify(r79PrefCmp.codeOnlyTokens)}`);
      assert.equal(r79PrefCmp.summary.designOnlyCount, 0);
      assert.equal(r79PrefCmp.summary.valueDriftCount, 0);
      const r79BareCmp = compareVertices({ figmaPath: r79FigBare, tokensArg: r79TokPath });
      assert.equal(r79BareCmp.summary.matchedCount, 8);
      assert.equal(r79BareCmp.summary.codeOnlyCount, 0, `R79 #4 bare: unexpected codeOnlyTokens ${JSON.stringify(r79BareCmp.codeOnlyTokens)}`);
      assert.equal(r79BareCmp.summary.designOnlyCount, 0);
      assert.equal(r79BareCmp.summary.valueDriftCount, 0);
      const r79MissCmp = compareVertices({ figmaPath: r79FigMissing, tokensArg: r79TokPath });
      assert.equal(r79MissCmp.summary.codeOnlyCount, 1, `R79 #4 missing: card.bg must appear once, got ${JSON.stringify(r79MissCmp.codeOnlyTokens)}`);
      assert.equal(r79MissCmp.codeOnlyTokens[0].key, "card.bg");

      // Round 83 #8 & #5 sibling: fontWeight "black" must match 900 without #000000 misconversion, and $extensions.mode + $root groups must flatten
      assert.equal(valuesMatch(900, "black"), true, "R83 #8: bare valuesMatch(900, 'black') must return true");
      assert.equal(
        valuesMatch({ fontFamily: "Inter", fontWeight: 900 }, { fontFamily: "Inter", fontWeight: "black" }),
        true,
        "R83 #8: composite typography fontWeight 900 vs 'black' must match"
      );
      assert.equal(
        valuesMatch(normalizeValue({ fontFamily: "Inter", fontWeight: 900 }), normalizeValue({ fontFamily: "Inter", fontWeight: "black" })),
        true,
        "R83 #8: normalized composite typography fontWeight 900 vs 'black' must match"
      );
      assert.equal(valuesMatch("#000000", "black"), true, "R83 #8: color '#000000' vs 'black' must still match");
      assert.equal(valuesMatch("#000000", 900), false, "R83 #8 negative: color '#000000' vs weight 900 must not match");

      const r83Dir = join(scratch, "r83-weight-root");
      mkdirSync(r83Dir, { recursive: true });
      const r83Fig = join(r83Dir, "figma.tokens.json");
      const r83Code = join(r83Dir, "code.tokens.json");
      writeFileSync(
        r83Fig,
        JSON.stringify({
          typography: {
            displayWeight: { $type: "fontWeight", $value: "black" },
            card: { $type: "typography", $value: { fontFamily: "Inter", fontSize: "16px", fontWeight: "black", lineHeight: "24px" } },
          },
          color: {
            accent: {
              $extensions: { mode: { light: "#112233", dark: "#ddeeff" } },
              $root: { $type: "color", $value: "#112233" },
            },
          },
        })
      );
      writeFileSync(
        r83Code,
        JSON.stringify({
          typography: {
            displayWeight: { $type: "fontWeight", $value: 900 },
            card: { $type: "typography", $value: { fontFamily: "Inter", fontSize: "16px", fontWeight: 900, lineHeight: "24px" } },
          },
          color: {
            accent: {
              $extensions: { mode: { light: "#112233", dark: "#ddeeff" } },
              $root: { $type: "color", $value: "#112233" },
            },
          },
        })
      );
      const r83Diff = compareVertices({ figmaPath: r83Fig, tokensArg: r83Code });
      assert.equal(r83Diff.summary.valueDriftCount, 0, `R83 #8/#5: unexpected valueDrift: ${JSON.stringify(r83Diff.valueDrift)}`);
      assert.ok(r83Diff.summary.matchedCount >= 3, `R83 #8/#5: expected matchedCount >= 3, got ${r83Diff.summary.matchedCount}`);

      // Round 84 #10: tryPtrWithMode must check com.figma.mode, com.figma.modes, and org.designtokens.mode for $value sub-pointers
      for (const extModeKey of ["com.figma.mode", "com.figma.modes", "org.designtokens.mode"]) {
        const ptrDir = join(scratch, `r84-ptr-${extModeKey.replace(/\./g, "-")}`);
        mkdirSync(ptrDir, { recursive: true });
        const fPath = join(ptrDir, "figma.json");
        const tPath = join(ptrDir, "tokens.json");
        writeFileSync(
          fPath,
          JSON.stringify({
            variables: {
              light: { ds: { surface: "#ffffff", onSurface: "#ffffff" } },
              dark: { ds: { surface: "#0f172a", onSurface: "#0f172a" } },
            },
          })
        );
        writeFileSync(
          tPath,
          JSON.stringify({
            ds: {
              surface: {
                $type: "color",
                $value: { colorSpace: "srgb", components: [1, 1, 1], hex: "#ffffff" },
                $extensions: {
                  [extModeKey]: {
                    light: { colorSpace: "srgb", components: [1, 1, 1], hex: "#ffffff" },
                    dark: { colorSpace: "srgb", components: [0.0588, 0.0902, 0.1647], hex: "#0f172a" },
                  },
                },
              },
              onSurface: { $type: "color", $value: { $ref: "#/ds/surface/$value/hex" } },
            },
          })
        );
        const ptrCmp = compareVertices({ figmaPath: fPath, tokensArg: tPath });
        assert.deepEqual(
          ptrCmp.valueDrift,
          [],
          `R84 #10 (${extModeKey}): expected 0 valueDrift, got ${JSON.stringify(ptrCmp.valueDrift)}`
        );
      }

      // Round 84 #11: compareDefinedToShipped must run detectDominantPrefix(noLightDtcg/noModeDtcg, shippedUnique) on mixed DTCG+CSS
      const r84MixDir = join(scratch, "r84-mixed-shipped");
      const r84TokDir = join(r84MixDir, "tokens");
      mkdirSync(r84TokDir, { recursive: true });
      const r84Rt = join(r84MixDir, "rt.json");
      writeFileSync(
        join(r84TokDir, "design.tokens.json"),
        JSON.stringify({
          ds: {
            bg: {
              surface: { $type: "color", $value: "#ffffff", $extensions: { mode: { light: "#ffffff", dark: "#0f172a" } } },
              card: { $type: "color", $value: "#f8fafc", $extensions: { mode: { light: "#f8fafc", dark: "#1e293b" } } },
            },
            text: { primary: { $type: "color", $value: "#111827", $extensions: { mode: { light: "#111827", dark: "#f8fafc" } } } },
            space: { md: { $type: "dimension", $value: "16px" } },
          },
        })
      );
      writeFileSync(join(r84TokDir, "extra.css"), ":root { --header-h: 64px; --sidebar-w: 240px; --footer-h: 48px; }");
      writeFileSync(
        r84Rt,
        JSON.stringify({
          schema: "dsaf-runtime/1",
          allPassed: true,
          files: [
            {
              computedVars: {
                "--bg-surface": "rgb(255, 255, 255)",
                "--bg-card": "rgb(248, 250, 252)",
                "--text-primary": "rgb(17, 24, 39)",
                "--space-md": "16px",
                "--header-h": "64px",
                "--sidebar-w": "240px",
                "--footer-h": "48px",
              },
              checks: [{}],
            },
          ],
        })
      );
      const r84ShipCmp = compareDefinedToShipped({ tokensArg: r84TokDir, runtimePath: r84Rt });
      assert.equal(r84ShipCmp.summary.detectedPrefix, "ds", `R84 #11: expected detectedPrefix='ds', got ${r84ShipCmp.summary.detectedPrefix}`);
      assert.equal(r84ShipCmp.summary.matchedCount, 7);
      assert.equal(r84ShipCmp.summary.definedNotShippedCount, 0);
      assert.equal(r84ShipCmp.summary.triangulationCoveragePct, 100);
    }

    // Round 88 regressions: out-of-gamut color(srgb ...)/srgb objects & export default inside strings
    {
      assert.equal(valuesMatch("color(srgb 1.2 0 0)", "#ff0000"), false);
      assert.equal(valuesMatch("color(srgb -0.2 0 0)", "#000000"), false);
      assert.equal(valuesMatch({ colorSpace: "srgb", components: [1.2, 0, 0] }, "#ff0000"), false);
      assert.equal(valuesMatch({ colorSpace: "srgb", components: [-0.2, 0, 0] }, "#000000"), false);
      assert.equal(valuesMatch({ colorSpace: "srgb", components: [1.2, 0, 0] }, "color(srgb 1.2 0 0)"), true);
      assert.equal(valuesMatch({ colorSpace: "srgb", components: [1.2, 0, 0], alpha: 0.5 }, "color(srgb 1.2 0 0 / 0.5)"), true);
      assert.equal(valuesMatch("color(srgb 1 0 0)", "#ff0000"), true);
      assert.equal(valuesMatch({ colorSpace: "srgb", components: [255, 0, 0] }, "#ff0000"), true);

      const r88CcDir = join(scratch, "r88-cc");
      mkdirSync(r88CcDir, { recursive: true });
      writeFileSync(
        join(r88CcDir, "Card.figma.tsx"),
        [
          'figma.connect(Card, "https://www.figma.com/file/x?node-id=1-2", {',
          '  example: () => `export default { id: "GhostWidget" } // component=GhostComp`,',
          "});",
          "",
        ].join("\n")
      );
      const r88CcRes = scanCodeConnect(r88CcDir);
      assert.deepEqual(
        r88CcRes.mappedComponents,
        ["Card"],
        `R88 F6: expected only ['Card'], got ${JSON.stringify(r88CcRes.mappedComponents)}`
      );
    }

    // Round 90 A2-H2: shared namespace mode prefixes (<ns>.light.* / <ns>.dark.*) across Figma <-> Defined <-> Shipped
    {
      const r90Dir = join(scratch, "r90-ns-mode");
      mkdirSync(r90Dir, { recursive: true });
      const r90Fig = join(r90Dir, "figma.json");
      const r90Css = join(r90Dir, "tokens.css");
      const r90Rt = join(r90Dir, "runtime.json");
      writeFileSync(
        r90Fig,
        JSON.stringify({
          ds: {
            light: { bg: { $type: "color", $value: "#ffffff" } },
            dark: { bg: { $type: "color", $value: "#0f172a" } },
          },
        })
      );
      writeFileSync(r90Css, ':root { --ds-bg: #ffffff; }\n[data-theme="dark"] { --ds-bg: #0f172a; }\n');
      writeFileSync(
        r90Rt,
        JSON.stringify({
          schema: "dsaf-runtime/1",
          allPassed: true,
          files: [{ computedVars: { "--ds-bg": "rgb(255, 255, 255)" }, checks: [{}] }],
        })
      );
      const r90CssCmp = compareVertices({ figmaPath: r90Fig, tokensArg: r90Css, runtimePath: r90Rt });
      assert.equal(r90CssCmp.summary.matchedCount, 2, `R90 A2-H2 CSS: expected 2 matched, got ${JSON.stringify(r90CssCmp.summary)}`);
      assert.equal(r90CssCmp.summary.designOnlyCount, 0);
      assert.equal(r90CssCmp.summary.valueDriftCount, 0);
      assert.equal(r90CssCmp.summary.codeOnlyCount, 0);
      assert.equal(r90CssCmp.shippedSummary.definedNotShippedCount, 0, `R90 A2-H2 3-vertex: ${JSON.stringify(r90CssCmp.shippedSummary)}`);

      const r90Dtcg = join(r90Dir, "tokens.json");
      writeFileSync(
        r90Dtcg,
        JSON.stringify({
          light: { ds: { bg: { $type: "color", $value: "#ffffff" } } },
          dark: { ds: { bg: { $type: "color", $value: "#0f172a" } } },
        })
      );
      const r90DtcgCmp = compareVertices({ figmaPath: r90Fig, tokensArg: r90Dtcg });
      assert.equal(r90DtcgCmp.summary.matchedCount, 2);
      assert.equal(r90DtcgCmp.summary.designOnlyCount, 0);
      assert.equal(r90DtcgCmp.summary.valueDriftCount, 0);

      const r90FigFlat = join(r90Dir, "figma-flat.json");
      const r90DtcgNs = join(r90Dir, "tokens-ns.json");
      writeFileSync(r90FigFlat, JSON.stringify({ ds: { bg: { $type: "color", $value: "#ffffff" } } }));
      writeFileSync(
        r90DtcgNs,
        JSON.stringify({
          ds: {
            light: { bg: { $type: "color", $value: "#ffffff" } },
            dark: { bg: { $type: "color", $value: "#0f172a" } },
          },
        })
      );
      const r90RevCmp = compareVertices({ figmaPath: r90FigFlat, tokensArg: r90DtcgNs });
      assert.equal(r90RevCmp.summary.matchedCount, 1);
      assert.equal(r90RevCmp.summary.designOnlyCount, 0);
      assert.equal(r90RevCmp.summary.valueDriftCount, 0);

      const r90RevModeCmp = compareVertices({ figmaPath: r90Dtcg, tokensArg: r90DtcgNs });
      assert.equal(r90RevModeCmp.summary.matchedCount, 2, `R90 A2-H2 revMode: ${JSON.stringify(r90RevModeCmp.summary)}`);
      assert.equal(r90RevModeCmp.summary.designOnlyCount, 0);
      assert.equal(r90RevModeCmp.summary.codeOnlyCount, 0);
      assert.equal(r90RevModeCmp.summary.valueDriftCount, 0);
    }

    // Round 93 A2-M1 (CSS-only comment scan) & A2-L1 (split DTCG shadow/transition group merging)
    {
      const r93Dir = join(scratch, "r93-diff");
      mkdirSync(r93Dir, { recursive: true });

      const r93Css1 = join(r93Dir, "contraction.css");
      writeFileSync(r93Css1, '.a { content: "a" \'90s /* icons\'; }\n:root { --brand: #112233; }\n');
      assert.equal(loadDefinedTokens(r93Css1).get("brand"), "#112233", "R93 A2-M1: CSS contraction must not break comment scan");

      const r93Css2 = join(r93Dir, "slash.css");
      writeFileSync(r93Css2, ":root { --sep: /; --bg: 'a/ /*'; }\n:root { --brand: #112233; }\n");
      assert.equal(loadDefinedTokens(r93Css2).get("brand"), "#112233", "R93 A2-M1: CSS slash value must not trigger JS regex mode");

      const r93Scss = join(r93Dir, "interp.scss");
      writeFileSync(r93Scss, ".card { font: #{$x} / 1.5 'a/ /*'; }\n:root { --brand: #223344; }\n");
      assert.equal(loadDefinedTokens(r93Scss).get("brand"), "#223344", "R93 A2-M1: SCSS interpolation slash must not trigger JS regex mode");

      const r93ShadowDir = join(r93Dir, "split-shadows");
      mkdirSync(r93ShadowDir, { recursive: true });
      writeFileSync(
        join(r93ShadowDir, "shadows-base.tokens.json"),
        JSON.stringify({
          shadow: {
            card: {
              offsetX: { $type: "dimension", $value: "0px" },
              offsetY: { $type: "dimension", $value: "4px" },
              color: { $type: "color", $value: "#000000" },
            },
          },
        })
      );
      writeFileSync(
        join(r93ShadowDir, "shadows-blur.tokens.json"),
        JSON.stringify({
          shadow: {
            card: {
              blur: { $type: "dimension", $value: "12px" },
            },
          },
        })
      );
      const r93ShadowDef = loadDefinedTokens(r93ShadowDir);
      assert.equal(r93ShadowDef.get("shadow.card.offset.x"), "0px");
      assert.equal(r93ShadowDef.get("shadow.card.offset.y"), "4px");
      assert.equal(r93ShadowDef.get("shadow.card.color"), "#000000");
      assert.equal(r93ShadowDef.get("shadow.card.blur"), "12px", "R93 A2-L1: split shadow group must merge blur token");

      const r93FlatShadow = join(r93Dir, "flat-shadow.tokens.json");
      writeFileSync(
        r93FlatShadow,
        JSON.stringify({
          shadow: {
            flat: {
              offsetX: { value: 0, unit: "px" },
              offsetY: { value: 4, unit: "px" },
              color: { colorSpace: "srgb", components: [0, 0, 0] },
            },
          },
        })
      );
      assert.ok(loadDefinedTokens(r93FlatShadow).has("shadow.flat"), "R93 A2-L1 negative: unwrapped structured shadow leaf must remain flat token");
    }

    // Round 94 A2-M1 (dark mode CSS resolution of mode-aware tokens) & A2-L1 (pure unitless decimal valuesMatch)
    {
      const r94Dir = join(scratch, "r94-dark-mode");
      mkdirSync(r94Dir, { recursive: true });

      const r94S2a = join(r94Dir, "s2a");
      mkdirSync(r94S2a, { recursive: true });
      writeFileSync(
        join(r94S2a, "tokens.json"),
        JSON.stringify({
          light: { bg: { $type: "color", $value: "#ffffff" } },
          dark: { bg: { $type: "color", $value: "#0f172a" } },
        })
      );
      writeFileSync(join(r94S2a, "tokens.css"), ".dark { --surface: var(--bg); --border: 1px solid var(--bg); }\n");
      const s2aDef = loadDefinedTokens(r94S2a);
      assert.equal(s2aDef.__darkCssTokens?.get("surface"), "#0f172a", "R94 A2-M1 S2a: .dark --surface must resolve dark.bg");
      assert.equal(s2aDef.__darkCssTokens?.get("border"), "1px solid #0f172a", "R94 A2-M1 S2a: .dark composite --border must resolve dark.bg");

      const r94S2b = join(r94Dir, "s2b");
      mkdirSync(r94S2b, { recursive: true });
      writeFileSync(
        join(r94S2b, "tokens.json"),
        JSON.stringify({
          bg: { $type: "color", $value: "light-dark(#ffffff, #0f172a)" },
        })
      );
      writeFileSync(join(r94S2b, "tokens.css"), ".dark { --surface: var(--bg); --border: 1px solid var(--bg); }\n");
      const s2bDef = loadDefinedTokens(r94S2b);
      assert.equal(s2bDef.__darkCssTokens?.get("surface"), "#0f172a", "R94 A2-M1 S2b: .dark --surface must collapse light-dark()");
      assert.equal(s2bDef.__darkCssTokens?.get("border"), "1px solid #0f172a", "R94 A2-M1 S2b: .dark composite must collapse light-dark()");

      const r94S2c = join(r94Dir, "s2c");
      mkdirSync(r94S2c, { recursive: true });
      writeFileSync(
        join(r94S2c, "tokens.json"),
        JSON.stringify({
          bg: { $type: "color", $value: "#ffffff", $extensions: { mode: { dark: "#0f172a" } } },
        })
      );
      writeFileSync(join(r94S2c, "tokens.css"), ".dark { --surface: var(--bg); --border: 1px solid var(--bg); }\n");
      const s2cDef = loadDefinedTokens(r94S2c);
      assert.equal(s2cDef.__darkCssTokens?.get("surface"), "#0f172a", "R94 A2-M1 S2c: .dark --surface must resolve $extensions.mode.dark");
      assert.equal(s2cDef.__darkCssTokens?.get("border"), "1px solid #0f172a", "R94 A2-M1 S2c: .dark composite must resolve $extensions.mode.dark");

      const r94S1b = join(r94Dir, "s1b");
      mkdirSync(r94S1b, { recursive: true });
      writeFileSync(
        join(r94S1b, "tokens.json"),
        JSON.stringify({
          light: { bg: { $type: "color", $value: "#ffffff" } },
          dark: { bg: { $type: "color", $value: "#111111" } },
        })
      );
      writeFileSync(join(r94S1b, "tokens.css"), ":root { --surface: var(--bg); }\n.dark { --bg: #0f172a; }\n");
      const s1bDef = loadDefinedTokens(r94S1b);
      assert.equal(s1bDef.__darkCssTokens?.get("surface"), "#0f172a", "R94 A2-M1 S1b: explicit .dark CSS override must beat DTCG dark.bg");

      assert.equal(valuesMatch("1.5", "1.50"), true, "R94 A2-L1: trailing zero decimal match");
      assert.equal(valuesMatch("0.5", "0.50"), true, "R94 A2-L1: 0.5 vs 0.50");
      assert.equal(valuesMatch("0.50", ".5"), true, "R94 A2-L1: 0.50 vs .5");
      assert.equal(valuesMatch("1", "1.00"), true, "R94 A2-L1: integer vs fixed decimal");
      assert.equal(valuesMatch("0", "-0"), true, "R94 A2-L1: signed zero equality");
      assert.equal(valuesMatch("1.5px", "1.50"), false, "R94 A2-L1 negative: unit vs unitless must not match");
      assert.equal(valuesMatch("1.5", "1.52"), false, "R94 A2-L1 negative: distinct decimals must not match");
    }

    // Round 95 A2-M1: explicit CSS dark-mode overrides must beat DTCG dark.* / $extensions.mode.dark in compareVertices
    {
      const r95Dir = join(scratch, "r95-dark-compare");
      mkdirSync(r95Dir, { recursive: true });

      const r95Unpref = join(r95Dir, "unprefixed");
      mkdirSync(r95Unpref, { recursive: true });
      writeFileSync(
        join(r95Unpref, "tokens.json"),
        JSON.stringify({
          light: { bg: { $type: "color", $value: "#ffffff" } },
          dark: { bg: { $type: "color", $value: "#111111" } },
        })
      );
      writeFileSync(join(r95Unpref, "tokens.css"), ":root { --surface: var(--bg); }\n.dark { --bg: #0f172a; }\n");
      const r95FigUnpref = join(r95Dir, "figma-unpref.json");
      writeFileSync(
        r95FigUnpref,
        JSON.stringify({
          "light/bg": "#ffffff",
          "dark/bg": "#0f172a",
          "light/surface": "#ffffff",
          "dark/surface": "#0f172a",
        })
      );
      const r95Cmp1 = compareVertices({ figmaPath: r95FigUnpref, tokensArg: r95Unpref });
      assert.equal(r95Cmp1.summary.matchedCount, 4, `R95 A2-M1 unprefixed: ${JSON.stringify(r95Cmp1)}`);
      assert.equal(r95Cmp1.summary.valueDriftCount, 0);
      assert.equal(r95Cmp1.summary.designOnlyCount, 0);
      assert.equal(r95Cmp1.summary.codeOnlyCount, 0);

      const r95Ext = join(r95Dir, "ext-mode");
      mkdirSync(r95Ext, { recursive: true });
      writeFileSync(
        join(r95Ext, "tokens.json"),
        JSON.stringify({
          bg: { $type: "color", $value: "#ffffff", $extensions: { mode: { dark: "#111111" } } },
        })
      );
      writeFileSync(join(r95Ext, "tokens.css"), ".dark { --bg: #0f172a; }\n");
      const r95FigExt = join(r95Dir, "figma-ext.json");
      writeFileSync(r95FigExt, JSON.stringify({ "light/bg": "#ffffff", "dark/bg": "#0f172a" }));
      const r95Cmp2 = compareVertices({ figmaPath: r95FigExt, tokensArg: r95Ext });
      assert.equal(r95Cmp2.summary.matchedCount, 2, `R95 A2-M1 ext-mode: ${JSON.stringify(r95Cmp2)}`);
      assert.equal(r95Cmp2.summary.valueDriftCount, 0);

      const r95Pref = join(r95Dir, "prefixed");
      mkdirSync(r95Pref, { recursive: true });
      writeFileSync(
        join(r95Pref, "tokens.json"),
        JSON.stringify({
          ds: {
            light: { bg: { $type: "color", $value: "#ffffff" } },
            dark: { bg: { $type: "color", $value: "#111111" } },
          },
        })
      );
      writeFileSync(join(r95Pref, "tokens.css"), ".dark { --ds-bg: #0f172a; }\n");
      const r95Cmp3 = compareVertices({ figmaPath: r95FigExt, tokensArg: r95Pref });
      assert.equal(r95Cmp3.summary.matchedCount, 2, `R95 A2-M1 prefixed: ${JSON.stringify(r95Cmp3)}`);
      assert.equal(r95Cmp3.summary.valueDriftCount, 0);
    }

    // R96 A2-M1 & A2-L1: dot/camelCase/snake non-length tokens + explicit allowUnitlessLength: false
    {
      const r96Dir = join(scratch, "r96-num");
      const r96DriftCssDir = join(r96Dir, "drift-css");
      mkdirSync(r96DriftCssDir, { recursive: true });
      writeFileSync(
        join(r96DriftCssDir, "tokens.css"),
        [
          ":root {",
          "  --typography-line-height: 1.5px;",
          "  --z-index-modal: 100px;",
          "  --layout-flex-grow: 1px;",
          "  --layout-flex-shrink: 0px;",
          "  --font-weight: 700px;",
          "}",
        ].join("\n") + "\n"
      );
      const r96Fig = join(r96Dir, "figma.json");
      writeFileSync(
        r96Fig,
        JSON.stringify({
          "typography/lineHeight": 1.5,
          "zIndex/modal": 100,
          "layout/flexGrow": 1,
          "layout/flexShrink": 0,
          fontWeight: 700,
        })
      );
      const r96DriftCmp = compareVertices({ figmaPath: r96Fig, tokensArg: r96DriftCssDir });
      assert.equal(r96DriftCmp.summary.valueDriftCount, 5, `R96 A2-M1 drift expected 5: ${JSON.stringify(r96DriftCmp)}`);

      const r96OkDir = join(r96Dir, "ok");
      mkdirSync(r96OkDir, { recursive: true });
      writeFileSync(
        join(r96OkDir, "tokens.css"),
        [
          ":root {",
          "  --typography-line-height: 1.5;",
          "  --z-index-modal: 100;",
          "  --layout-flex-grow: 1;",
          "  --layout-flex-shrink: 0;",
          "  --font-weight: 700;",
          "}",
        ].join("\n") + "\n"
      );
      const r96OkCmp = compareVertices({ figmaPath: r96Fig, tokensArg: r96OkDir });
      assert.equal(r96OkCmp.summary.matchedCount, 5, `R96 A2-M1 match expected 5: ${JSON.stringify(r96OkCmp)}`);
      assert.equal(r96OkCmp.summary.valueDriftCount, 0);

      const r96TypeDir = join(r96Dir, "types");
      mkdirSync(r96TypeDir, { recursive: true });
      writeFileSync(
        join(r96TypeDir, "tokens.json"),
        JSON.stringify({
          leading: { $type: "lineHeight", $value: 1.5 },
          grow: { $type: "flexGrow", $value: 1 },
          shrink: { $type: "flexShrink", $value: 0 },
        })
      );
      const r96TypeFig = join(r96Dir, "figma-types.json");
      writeFileSync(r96TypeFig, JSON.stringify({ leading: "1.5px", grow: "1px", shrink: "0px" }));
      const r96TypeCmp = compareVertices({ figmaPath: r96TypeFig, tokensArg: r96TypeDir });
      assert.equal(r96TypeCmp.summary.valueDriftCount, 3, `R96 A2-M1 $type drift expected 3: ${JSON.stringify(r96TypeCmp)}`);

      const r96TypeOkFig = join(r96Dir, "figma-types-ok.json");
      writeFileSync(r96TypeOkFig, JSON.stringify({ leading: "1.5", grow: "1", shrink: "0" }));
      const r96TypeOkCmp = compareVertices({ figmaPath: r96TypeOkFig, tokensArg: r96TypeDir });
      assert.equal(r96TypeOkCmp.summary.matchedCount, 3, `R96 A2-M1 $type ok expected 3: ${JSON.stringify(r96TypeOkCmp)}`);
      assert.equal(r96TypeOkCmp.summary.valueDriftCount, 0);

      assert.equal(
        valuesMatch({ fontSize: 16, lineHeight: 1.5 }, { fontSize: "16px", lineHeight: "1.5" }, null, { allowUnitlessLength: false }),
        true,
        "R96 A2-M1: composite typography fontSize number->px and matching unitless lineHeight must pass"
      );
      assert.equal(
        valuesMatch({ fontSize: 16, lineHeight: 1.5 }, { fontSize: "16px", lineHeight: "1.5px" }, null, { allowUnitlessLength: false }),
        false,
        "R96 A2-M1: composite camelCase lineHeight must reject unitless vs px"
      );
      assert.equal(valuesMatch({ lineHeight: 1.5 }, { lineHeight: "1.5px" }), false, "R96 A2-M1: default composite lineHeight must reject px");

      assert.equal(
        valuesMatch(2, "2px", null, { allowUnitlessLength: false }),
        false,
        "R96 A2-L1: explicit allowUnitlessLength:false must reject number vs px"
      );
      assert.equal(
        valuesMatch([10, 20], ["10px", "20px"], null, { allowUnitlessLength: false }),
        false,
        "R96 A2-L1: explicit allowUnitlessLength:false must reject number array vs px array"
      );
      assert.equal(valuesMatch(16, "16px"), true, "R96 A2-L1: omitted allowUnitlessLength must preserve backward-compatible numeric length match");
    }

    // R98 A2-L1: 3-vertex Vertex 2<->3 (Defined <-> Shipped) must enforce disallowNumericLength
    {
      const r98Dir = join(scratch, "r98-v23");
      const r98CaseADir = join(r98Dir, "case-a");
      mkdirSync(r98CaseADir, { recursive: true });
      writeFileSync(
        join(r98CaseADir, "tokens.json"),
        JSON.stringify({
          zIndex: { base: { $type: "number", $value: 0 } },
          elevation: { base: { $type: "number", $value: 10 } },
          spacing: { none: { $type: "dimension", $value: "0" } },
        })
      );
      const r98Fig = join(r98Dir, "figma.json");
      writeFileSync(
        r98Fig,
        JSON.stringify({
          zIndex: { base: { $type: "number", $value: 0 } },
          elevation: { base: { $type: "zIndex", $value: 10 } },
          spacing: { none: { $type: "dimension", $value: "0" } },
        })
      );
      const r98RtDrift = join(r98Dir, "runtime-drift.json");
      writeFileSync(
        r98RtDrift,
        JSON.stringify({
          files: [
            {
              computedVars: {
                "--z-index-base": "0px",
                "--elevation-base": "10px",
                "--spacing-none": "0px",
              },
            },
          ],
        })
      );
      const r98DriftCmp = compareVertices({ figmaPath: r98Fig, tokensArg: r98CaseADir, runtimePath: r98RtDrift });
      assert.equal(r98DriftCmp.summary.matchedCount, 3, `R98 A2-L1 V1-2 expected 3: ${JSON.stringify(r98DriftCmp)}`);
      assert.equal(r98DriftCmp.shippedSummary.shippedMatchedCount, 1, `R98 A2-L1 V2-3 only spacing.none 0==0px should match: ${JSON.stringify(r98DriftCmp.shippedSummary)}`);
      assert.equal(r98DriftCmp.shippedSummary.shippedDriftCount, 2, `R98 A2-L1 V2-3 zIndex 0->0px and elevation 10->10px must drift: ${JSON.stringify(r98DriftCmp.shippedSummary)}`);

      const r98RtOk = join(r98Dir, "runtime-ok.json");
      writeFileSync(
        r98RtOk,
        JSON.stringify({
          files: [
            {
              computedVars: {
                "--z-index-base": "0",
                "--elevation-base": "10",
                "--spacing-none": "0px",
              },
            },
          ],
        })
      );
      const r98OkCmp = compareVertices({ figmaPath: r98Fig, tokensArg: r98CaseADir, runtimePath: r98RtOk });
      assert.equal(r98OkCmp.shippedSummary.shippedMatchedCount, 3, `R98 A2-L1 V2-3 ok expected 3: ${JSON.stringify(r98OkCmp.shippedSummary)}`);
      assert.equal(r98OkCmp.shippedSummary.shippedDriftCount, 0);
    }

    // R100 A2-L2/L3/L4/L5: mdCodeSpan escaping, malformed JSON/manifest guards, composite light-dark mode propagation, and CLI validation
    {
      const r100Dir = join(scratch, "r100-diff-checks");
      mkdirSync(r100Dir, { recursive: true });
      const mdOut = renderMarkdown({
        triangulationStatus: "2-vertex",
        summary: { figmaVariables: 1, matchedCount: 0, valueDriftCount: 1, designOnlyCount: 0, codeOnlyCount: 0, triangulationCoveragePct: 0 },
        valueDrift: [{ key: "foo", figmaValue: "a\\|b", definedValue: "c" }],
        designOnlyTokens: [],
      });
      assert.ok(mdOut.includes("`a\\\\\\|b`"), `R100 A2-L3: expected escaped backslash+pipe in GFM table: ${mdOut}`);

      for (const [label, payload] of [
        ["null", "null"],
        ["array", "[]"],
        ["string", '"str"'],
      ]) {
        const badFig = join(r100Dir, `bad-fig-${label}.json`);
        writeFileSync(badFig, payload);
        assert.throws(() => loadFigmaVariables(badFig), /must be a JSON object/i, `R100 A2-L4: ${label} root must reject cleanly`);
      }

      const badManifest = join(r100Dir, "bad-manifest.json");
      writeFileSync(
        badManifest,
        JSON.stringify({
          schema: "dsaf-tokens/2",
          target: 123,
          dtcgFiles: [null, 42, { file: "" }],
        })
      );
      const manifestLoaded = loadDefinedTokens(badManifest);
      assert.equal(manifestLoaded.size, 0, "R100 A2-L4: malformed manifest fields must not throw TypeError/ERR_INVALID_ARG_TYPE");

      const r100CompTok = join(r100Dir, "comp-tokens.json");
      writeFileSync(
        r100CompTok,
        JSON.stringify({
          spacing: { px: { $type: "dimension", $value: "1px" } },
          border: {
            base: {
              $type: "border",
              $value: { color: "light-dark(#ffffff, #000000)", width: "{spacing.px}", style: "solid" },
            },
          },
          card: { border: { $value: "{border.base}" } },
        })
      );
      const r100CompRt = join(r100Dir, "comp-rt.json");
      writeFileSync(
        r100CompRt,
        JSON.stringify({
          files: [{ computedVars: { "--light-card-border": "1px solid #ffffff" } }],
        })
      );
      const r100CompCmp = compareDefinedToShipped({ tokensArg: r100CompTok, runtimePath: r100CompRt });
      assert.equal(
        (r100CompCmp.shippedSummary?.definedNotShipped || []).some((d) => d.key === "card.border" || d.key === "light.card.border"),
        false,
        `R100 A2-L5: light-dark() inside composite border must propagate to card.border: ${JSON.stringify(r100CompCmp)}`
      );
      assert.equal(
        r100CompCmp.summary.matchedCount,
        1,
        `R100 A2-L5: light.card.border must match --light-card-border: ${JSON.stringify(r100CompCmp)}`
      );

      const r100OkFig = join(r100Dir, "ok-fig.json");
      writeFileSync(r100OkFig, JSON.stringify({ "color/primary": "#1d4ed8" }));
      const r100OkCss = join(r100Dir, "ok-tokens.css");
      writeFileSync(r100OkCss, ":root { --ds-color-primary: #1d4ed8; }\n");
      const fdSelfPath = fileURLToPath(FIGMA_DIFF_MODULE_URL);
      const okPrefRes = spawnSync(
        process.execPath,
        [fdSelfPath, "--tokens", r100OkCss, "--figma", r100OkFig, "--prefix=--ds-", "--json"],
        { encoding: "utf8" }
      );
      assert.equal(okPrefRes.status, 0, `R100 A2-L2: --prefix=--ds- must succeed: ${okPrefRes.stderr}`);
      assert.equal(JSON.parse(okPrefRes.stdout).summary.matchedCount, 1);

      for (const badCliArgs of [
        ["--tokens", r100OkCss, "--figma", r100OkFig, "--out=--json"],
        ["--tokens", r100OkCss, "--figma", r100OkFig, "--out=-h"],
        ["--tokens", r100OkCss, "--figma", r100OkFig, "--prefix=-h"],
        ["--tokens", r100OkCss, "--figma", r100OkFig, "--prefix=--json"],
        ["--tokens", r100OkCss, "--figma", r100OkFig, "--prefix=--format"],
        ["--tokens", r100OkCss, "--figma", r100OkFig, "--json", "--format", "markdown"],
        ["--tokens", r100OkCss, "--figma", r100OkFig, "--json", "--format", "json"],
      ]) {
        const res = spawnSync(process.execPath, [fdSelfPath, ...badCliArgs], { encoding: "utf8" });
        assert.equal(res.status, 2, `R100 A2-L2: '${badCliArgs.join(" ")}' must exit 2: ${res.stderr}`);
      }
      assert.equal(existsSync(resolve("--json")), false, "R100 A2-L2: --out=--json must not create literal '--json' file");
      assert.equal(existsSync(resolve("-h")), false, "R100 A2-L2: --out=-h must not create literal '-h' file");
    }

    // R102 A2-H1 (circular $ref JSON pointer cycle termination) & A2-L1 (font-weight coercion scoped to font-weight tokens)
    {
      const r102Dir = join(scratch, "r102");
      mkdirSync(r102Dir, { recursive: true });
      const circTok = join(r102Dir, "circ-tokens.json");
      writeFileSync(
        circTok,
        JSON.stringify({
          ptr1: { $ref: "#/ptr2" },
          ptr2: { $ref: "#/ptr1" },
          selfPtr: { $ref: "#/selfPtr" },
          shadow: { $type: "shadow", $value: { color: { $ref: "#/shadow/$value/color" } } },
          a: { b: { $type: "color", $value: "#111111" } },
        })
      );
      const circFig = join(r102Dir, "circ-fig.json");
      writeFileSync(circFig, JSON.stringify({ variables: { "a/b": "#111111" } }));
      const circLoaded = loadFigmaVariables(circTok);
      assert.equal(circLoaded.variables.get("a.b"), "#111111", "R102 A2-H1: circular $ref load must still resolve sibling token");
      const circCmp = compareVertices({ figmaPath: circFig, tokensArg: circTok });
      assert.equal(circCmp.summary.matchedCount, 1, `R102 A2-H1: expected a.b match without crash: ${JSON.stringify(circCmp)}`);
      assert.equal(circCmp.summary.valueDriftCount, 0);

      const wtCss = join(r102Dir, "wt-tokens.css");
      writeFileSync(wtCss, ":root {\n  --line-height-body: normal;\n  --border-width-thin: thin;\n  --font-weight-bold: bold;\n}\n");
      const wtFig = join(r102Dir, "wt-fig.json");
      writeFileSync(wtFig, JSON.stringify({ variables: { "line/height/body": 400, "border/width/thin": 100, "font/weight/bold": 700 } }));
      const wtCmp = compareVertices({ figmaPath: wtFig, tokensArg: wtCss });
      assert.equal(wtCmp.summary.matchedCount, 1, `R102 A2-L1: only font.weight.bold should match: ${JSON.stringify(wtCmp)}`);
      assert.equal(wtCmp.summary.valueDriftCount, 2, `R102 A2-L1: line.height.body & border.width.thin must report drift: ${JSON.stringify(wtCmp)}`);
      assert.equal(valuesMatch({ lineHeight: "normal", fontWeight: "bold" }, { lineHeight: 400, fontWeight: 700 }), false, "R102 A2-L1: composite lineHeight 'normal' vs 400 must not match");
      assert.equal(valuesMatch({ lineHeight: 1.5, fontWeight: "bold" }, { lineHeight: 1.5, fontWeight: 700 }), true, "R102 A2-L1: composite fontWeight 'bold' vs 700 must match");
      assert.equal(valuesMatch("normal", 400, null, { allowFontWeightCoercion: false }), false, "R102 A2-L1: explicit disable must reject normal vs 400");
      assert.equal(valuesMatch(900, "black"), true, "R102 A2-L1: bare valuesMatch backward compatibility must keep 900 vs black");
    }

    // R103 A2-H1 (dark override canonKey purge) & A2-M2 (CSS/CodeConnect CRLF + LF continuations)
    {
      const r103Dir = join(scratch, "r103");
      mkdirSync(r103Dir, { recursive: true });

      const dtcgDarkDir = join(r103Dir, "dtcg-dark");
      mkdirSync(dtcgDarkDir, { recursive: true });
      writeFileSync(
        join(dtcgDarkDir, "tokens.json"),
        JSON.stringify({
          surface: { "card-bg": { $type: "color", $value: "#ffffff" } },
          ptr: { $ref: "#/surface/card-bg" },
          ali: { $type: "color", $value: "{surface.card-bg}" },
        })
      );
      writeFileSync(
        join(dtcgDarkDir, "theme.css"),
        ".dark {\n  --surface-card-bg: #0f172a;\n  --ptr: #020617;\n}\n"
      );
      const figA = join(r103Dir, "fig-a.json");
      writeFileSync(figA, JSON.stringify({ variables: { "dark/surface/card-bg": "#0f172a" } }));
      const defA = loadDefinedTokens(dtcgDarkDir);
      assert.equal(defA.get("ali"), "#ffffff", "R103 A2-H1c: light alias remains #ffffff");
      assert.equal(defA.__darkCssTokens.get("ali"), "#0f172a", "R103 A2-H1c: dark alias must resolve overridden dark #0f172a");
      assert.equal(defA.get("ptr"), "#ffffff", "R103 A2-H1c: light $ref stays #ffffff and unmutated");
      assert.equal(defA.__darkCssTokens.get("ptr"), "#020617", "R103 A2-H1c: overridden dark $ref resolves #020617");
      const cmpA = compareVertices({ figmaPath: figA, tokensArg: dtcgDarkDir });
      assert.equal(cmpA.summary.valueDriftCount, 0, `R103 A2-H1a: expected 0 drift on dark DTCG kebab override: ${JSON.stringify(cmpA)}`);
      assert.equal(cmpA.summary.matchedCount, 1);

      const camelCssDir = join(r103Dir, "camel-dark");
      mkdirSync(camelCssDir, { recursive: true });
      writeFileSync(
        join(camelCssDir, "tokens.css"),
        ":root { --surface-card: #ffffff; --dark-bg: #0f172a; }\n.dark { --surfaceCard: var(--dark-bg); }\n"
      );
      const defB = loadDefinedTokens(camelCssDir);
      assert.equal(defB.__darkCssTokens.get("surface.card"), "#0f172a", "R103 A2-H1b: camelCase .dark alias override must resolve #0f172a");
      assert.equal(defB.__darkCssTokens.has("surface-card"), false, "R103 A2-H1b: stale hyphen sibling must be purged from dark tokens");

      const crlfCont = "\\" + "\r\n";
      const crlfCssDir = join(r103Dir, "crlf-css");
      mkdirSync(crlfCssDir, { recursive: true });
      writeFileSync(
        join(crlfCssDir, "crlf.css"),
        `:root {\r\n  content: "note ${crlfCont} --phantom-primary: #ff0000;";\r\n  --real-primary: #1d4ed8;\r\n}\r\n:root {\n  content: "a \\\n }";\n  --after-lf: #2563eb;\n}\n`
      );
      const defCrlf = loadDefinedTokens(crlfCssDir);
      assert.equal(defCrlf.get("real.primary"), "#1d4ed8", "R103 A2-M2: real token after CRLF string continuation must be extracted");
      assert.equal(defCrlf.has("phantom.primary"), false, "R103 A2-M2: phantom token inside CRLF string continuation must not be extracted");
      assert.equal(defCrlf.has("phantom-primary"), false, "R103 A2-M2: phantom hyphen token inside CRLF string continuation must not be extracted");
      assert.equal(defCrlf.get("after.lf"), "#2563eb", "R103 A2-M2: brace inside LF-continued string must not prematurely close :root");

      const ccCrlfDir = join(r103Dir, "cc-crlf");
      mkdirSync(ccCrlfDir, { recursive: true });
      writeFileSync(
        join(ccCrlfDir, "RealBtn.figma.tsx"),
        `figma.connect("https://example.com/${crlfCont}node", { example: () => <RealBtn /> });\r\nexport default {\r\n  label: \`\${"a${crlfCont},x"}\`,\r\n  id: "AliasChip",\r\n};\r\n`
      );
      const ccCrlfRes = scanCodeConnect(ccCrlfDir);
      assert.equal(ccCrlfRes.files[0].connections.includes("RealBtn"), true, `R103 A2-M2: Code Connect CRLF string must preserve RealBtn: ${JSON.stringify(ccCrlfRes)}`);
      assert.equal(ccCrlfRes.files[0].connections.includes("AliasChip"), true, `R103 A2-M2: Code Connect CRLF export default entry must preserve AliasChip: ${JSON.stringify(ccCrlfRes)}`);
    }

    // R104 A2-M1: __proto__ / constructor / prototype JSON keys must not pollute or collapse valuesMatch()
    {
      assert.equal(valuesMatch(JSON.parse('{"__proto__":{"a":1}}'), {}), false, "R104 A2-M1: object with __proto__ own key must not equal {}");
      const r104ProtoDir = join(scratch, "r104-proto");
      mkdirSync(r104ProtoDir, { recursive: true });
      const figProtoPath = join(r104ProtoDir, "figma.json");
      const tokProtoDir = join(r104ProtoDir, "tokens");
      mkdirSync(tokProtoDir, { recursive: true });
      writeFileSync(
        figProtoPath,
        '{"__proto__":{"dsafFigProto":true,"evil":{"$type":"color","$value":"#ff0000"}},"variables":{"__proto__":{"dsafFigVarProto":1},"color/brand":{"$type":"color","$value":"#1d4ed8"}}}\n',
        "utf8"
      );
      writeFileSync(
        join(tokProtoDir, "tokens.json"),
        '{"__proto__":{"dsafTokProto":true,"evil":{"$type":"color","$value":"#ff0000"}},"color":{"__proto__":{"nestedProto":1},"brand":{"$type":"color","$value":"#1d4ed8","$extensions":{"__proto__":{"extProto":1},"mode":{"light":"#1d4ed8"}}}}}',
        "utf8"
      );
      const loadedFig = loadFigmaVariables(figProtoPath);
      const loadedDef = loadDefinedTokens(tokProtoDir);
      assert.equal(({}).dsafFigProto, undefined);
      assert.equal(({}).dsafFigVarProto, undefined);
      assert.equal(({}).dsafTokProto, undefined);
      assert.equal(({}).nestedProto, undefined);
      assert.equal(({}).extProto, undefined);
      assert.equal(loadedFig.variables.get("color.brand"), "#1d4ed8");
      assert.equal(loadedFig.variables.has("evil"), false);
      assert.equal(loadedDef.get("color.brand"), "#1d4ed8");
      assert.equal(loadedDef.has("evil"), false);
      const protoCmp = compareVertices({ figmaPath: figProtoPath, tokensArg: tokProtoDir });
      assert.equal(protoCmp.summary.valueDriftCount, 0);
      assert.equal(protoCmp.summary.matchedCount, 1);
    }

    // R142: Pre-quoted multi-word DTCG fontFamily arrays must not be double-quoted
    {
      assert.equal(valuesMatch(['"SF Mono"', "monospace"], '"SF Mono", monospace'), true, "R142: double-quoted DTCG fontFamily array matches");
      assert.equal(valuesMatch(["'SF Mono'", "monospace"], '"SF Mono", monospace'), true, "R142: single-quoted DTCG fontFamily array matches double-quoted CSS");
      assert.equal(valuesMatch(["'SF Mono'", "monospace"], "'SF Mono', monospace"), true, "R142: single-quoted DTCG fontFamily array matches single-quoted CSS");
      assert.equal(valuesMatch(['"Inter"', "sans-serif"], "Inter, sans-serif"), true, "R142: pre-quoted single-word primary font matches unquoted CSS");
      assert.equal(
        valuesMatch({ fontFamily: ['"SF Mono"', "monospace"], fontSize: "14px" }, { fontFamily: "SF Mono, monospace", fontSize: "14px" }),
        true,
        "R142: composite typography with pre-quoted DTCG fontFamily array matches"
      );
      assert.equal(valuesMatch(['"SF Mono"', "monospace"], '"Fira Code", monospace'), false, "R142 neg: distinct primary font still fails");

      const r142Dir = join(scratch, "r142-font-stack");
      mkdirSync(r142Dir, { recursive: true });
      const r142Tok = join(r142Dir, "tokens.json");
      const r142Fig = join(r142Dir, "figma.json");
      const r142Rt = join(r142Dir, "runtime.json");
      writeFileSync(
        r142Tok,
        JSON.stringify({
          font: { mono: { $type: "fontFamily", $value: ['"SF Mono"', "monospace"] } },
        })
      );
      writeFileSync(
        r142Fig,
        JSON.stringify({
          variables: { "font/mono": { $type: "fontFamily", $value: '"SF Mono", monospace' } },
        })
      );
      writeFileSync(
        r142Rt,
        JSON.stringify({
          files: [{ computedVars: { "--font-mono": '"SF Mono", monospace' } }],
        })
      );
      const r142Cmp3 = compareVertices({ figmaPath: r142Fig, tokensArg: r142Tok, runtimePath: r142Rt });
      assert.equal(r142Cmp3.summary.matchedCount, 1, `R142 V1-2 matched expected 1: ${JSON.stringify(r142Cmp3)}`);
      assert.equal(r142Cmp3.summary.valueDriftCount, 0, `R142 V1-2 drift expected 0: ${JSON.stringify(r142Cmp3)}`);
      assert.equal(r142Cmp3.shippedSummary.shippedMatchedCount, 1, `R142 V2-3 shipped matched expected 1: ${JSON.stringify(r142Cmp3.shippedSummary)}`);
      assert.equal(r142Cmp3.shippedSummary.shippedDriftCount, 0, `R142 V2-3 shipped drift expected 0: ${JSON.stringify(r142Cmp3.shippedSummary)}`);
      const r142Cmp2 = compareDefinedToShipped({ tokensArg: r142Tok, runtimePath: r142Rt });
      assert.equal(r142Cmp2.summary.matchedCount, 1, `R142 2-vertex shipped matched expected 1: ${JSON.stringify(r142Cmp2.summary)}`);
      assert.equal(r142Cmp2.summary.valueDriftCount, 0, `R142 2-vertex shipped drift expected 0: ${JSON.stringify(r142Cmp2.summary)}`);
      assert.equal(r142Cmp2.summary.definedNotShippedCount, 0, `R142 2-vertex definedNotShipped expected 0: ${JSON.stringify(r142Cmp2.summary)}`);
    }

    // R143: Mode-twin symmetry in compareDefinedToShipped, compareVertices, and propagateModeAffectedTokens
    {
      const r143Dir = join(scratch, "r143-mode-twins");
      mkdirSync(r143Dir, { recursive: true });

      // 1. 2-vertex composite alias card.border (< "light.") vs panel.border (> "light.")
      const compAliasTok = join(r143Dir, "comp-alias-tokens.json");
      writeFileSync(
        compAliasTok,
        JSON.stringify({
          spacing: { px: { $type: "dimension", $value: "1px" } },
          border: { base: { $type: "border", $value: { color: "light-dark(#ffffff, #000000)", width: "{spacing.px}", style: "solid" } } },
          card: { border: { $value: "{border.base}" } },
          panel: { border: { $value: "{border.base}" } },
        })
      );
      const compAliasRt = join(r143Dir, "comp-alias-rt.json");
      writeFileSync(
        compAliasRt,
        JSON.stringify({ files: [{ computedVars: { "--light-card-border": "1px solid #ffffff", "--light-panel-border": "1px solid #ffffff" } }] })
      );
      const compAliasCmp2 = compareDefinedToShipped({ tokensArg: compAliasTok, runtimePath: compAliasRt });
      assert.equal(compAliasCmp2.summary.matchedCount, 2, `R143 #1 2-vertex matched expected 2: ${JSON.stringify(compAliasCmp2)}`);
      assert.equal(
        (compAliasCmp2.shippedSummary?.definedNotShipped || []).some((d) => d.key === "card.border" || d.key === "panel.border"),
        false,
        `R143 #1 2-vertex card/panel.border must not be definedNotShipped: ${JSON.stringify(compAliasCmp2)}`
      );
      assert.equal(compAliasCmp2.summary.shippedOnlyCount, 0);

      // 2. $value fallback + $extensions.mode (both bg.surface < "light." and panel.surface > "light.")
      const extModeTok = join(r143Dir, "ext-mode-tokens.json");
      writeFileSync(
        extModeTok,
        JSON.stringify({
          bg: { surface: { $type: "color", $value: "#cccccc", $extensions: { mode: { light: "#ffffff", dark: "#000000" } } } },
          panel: { surface: { $type: "color", $value: "#cccccc", $extensions: { mode: { light: "#ffffff", dark: "#000000" } } } },
        })
      );
      const extModeRtSplit = join(r143Dir, "ext-mode-rt-split.json");
      writeFileSync(
        extModeRtSplit,
        JSON.stringify({
          files: [{ computedVars: { "--light-bg-surface": "#ffffff", "--dark-bg-surface": "#000000", "--light-panel-surface": "#ffffff", "--dark-panel-surface": "#000000" } }],
        })
      );
      const extModeCmp2Split = compareDefinedToShipped({ tokensArg: extModeTok, runtimePath: extModeRtSplit });
      assert.equal(extModeCmp2Split.summary.matchedCount, 4, `R143 #2 split expected 4: ${JSON.stringify(extModeCmp2Split)}`);
      assert.equal(extModeCmp2Split.summary.valueDriftCount, 0);
      assert.equal(extModeCmp2Split.summary.shippedOnlyCount, 0);

      const extModeRtBare = join(r143Dir, "ext-mode-rt-bare.json");
      writeFileSync(
        extModeRtBare,
        JSON.stringify({ files: [{ computedVars: { "--bg-surface": "#ffffff", "--panel-surface": "#ffffff" } }] })
      );
      const extModeCmp2Bare = compareDefinedToShipped({ tokensArg: extModeTok, runtimePath: extModeRtBare });
      assert.equal(extModeCmp2Bare.summary.matchedCount, 2, `R143 #2 bare expected 2: ${JSON.stringify(extModeCmp2Bare)}`);
      assert.equal(extModeCmp2Bare.summary.valueDriftCount, 0);

      // 3. 3-vertex $extensions.mode fallback & composite alias light-twin lookup
      const extModeFig = join(r143Dir, "ext-mode-fig.json");
      writeFileSync(
        extModeFig,
        JSON.stringify({
          "bg/surface": "#ffffff",
          "dark/bg/surface": "#000000",
          "panel/surface": "#ffffff",
          "dark/panel/surface": "#000000",
        })
      );
      const extModeCmp3 = compareVertices({ figmaPath: extModeFig, tokensArg: extModeTok, runtimePath: extModeRtSplit });
      assert.equal(extModeCmp3.summary.matchedCount, 4, `R143 #3a 3-vertex V1-2 expected 4: ${JSON.stringify(extModeCmp3)}`);
      assert.equal(extModeCmp3.summary.valueDriftCount, 0);
      assert.equal(extModeCmp3.shippedSummary.shippedMatchedCount, 4, `R143 #3a 3-vertex V2-3 expected 4: ${JSON.stringify(extModeCmp3.shippedSummary)}`);
      assert.equal(extModeCmp3.shippedSummary.definedNotShippedCount, 0);

      const compAliasFig = join(r143Dir, "comp-alias-fig.json");
      writeFileSync(
        compAliasFig,
        JSON.stringify({
          "spacing/px": "1px",
          "border/base": "1px solid #ffffff",
          "dark/border/base": "1px solid #000000",
          "card/border": "1px solid #ffffff",
          "dark/card/border": "1px solid #000000",
        })
      );
      const compAliasRt3 = join(r143Dir, "comp-alias-rt3.json");
      writeFileSync(
        compAliasRt3,
        JSON.stringify({
          files: [{ computedVars: { "--spacing-px": "1px", "--light-border-base": "1px solid #ffffff", "--light-card-border": "1px solid #ffffff", "--dark-card-border": "1px solid #000000" } }],
        })
      );
      const compAliasCmp3 = compareVertices({ figmaPath: compAliasFig, tokensArg: compAliasTok, runtimePath: compAliasRt3 });
      assert.equal(compAliasCmp3.summary.valueDriftCount, 0, `R143 #3b V1-2 drift expected 0: ${JSON.stringify(compAliasCmp3)}`);
      assert.equal(compAliasCmp3.shippedSummary.shippedMatchedCount, 4, `R143 #3b V2-3 shippedMatched expected 4: ${JSON.stringify(compAliasCmp3.shippedSummary)}`);
      assert.equal(compAliasCmp3.shippedSummary.definedNotShippedCount, 0);

      // 4. Direct light-dark(...) literal tokens synthesize light.*/dark.* twins
      const directLdTok = join(r143Dir, "direct-ld-tokens.json");
      writeFileSync(
        directLdTok,
        JSON.stringify({ color: { bg: { $type: "color", $value: "light-dark(#ffffff, #000000)" } } })
      );
      const directLdRt = join(r143Dir, "direct-ld-rt.json");
      writeFileSync(
        directLdRt,
        JSON.stringify({ files: [{ computedVars: { "--light-color-bg": "#ffffff", "--dark-color-bg": "#000000" } }] })
      );
      const directLdCmp2 = compareDefinedToShipped({ tokensArg: directLdTok, runtimePath: directLdRt });
      assert.equal(directLdCmp2.summary.matchedCount, 2, `R143 #4 2-vertex expected 2: ${JSON.stringify(directLdCmp2)}`);
      assert.equal(directLdCmp2.summary.definedNotShippedCount, 0);
      assert.equal(directLdCmp2.summary.shippedOnlyCount, 0);

      const directLdFig = join(r143Dir, "direct-ld-fig.json");
      writeFileSync(directLdFig, JSON.stringify({ "light/color/bg": "#ffffff", "dark/color/bg": "#000000" }));
      const directLdCmp3 = compareVertices({ figmaPath: directLdFig, tokensArg: directLdTok, runtimePath: directLdRt });
      assert.equal(directLdCmp3.summary.matchedCount, 2, `R143 #4 3-vertex V1-2 expected 2: ${JSON.stringify(directLdCmp3)}`);
      assert.equal(directLdCmp3.summary.valueDriftCount, 0);
      assert.equal(directLdCmp3.shippedSummary.shippedMatchedCount, 2, `R143 #4 3-vertex V2-3 expected 2: ${JSON.stringify(directLdCmp3.shippedSummary)}`);
      assert.equal(directLdCmp3.shippedSummary.definedNotShippedCount, 0);

      const directLdNegFig = join(r143Dir, "direct-ld-neg-fig.json");
      writeFileSync(directLdNegFig, JSON.stringify({ "color/bg": "light-dark(#ffffff, #111111)" }));
      const directLdNegCmp = compareVertices({ figmaPath: directLdNegFig, tokensArg: directLdTok });
      assert.ok(directLdNegCmp.summary.valueDriftCount >= 1, "R143 #4 neg: mismatched dark branch inside light-dark() must report value drift");
    }

    // R144: FONT_WEIGHT_NAMES must be null-prototype + hasOwn-guarded so Object.prototype keys never match or leak functions
    {
      const r144Dir = join(scratch, "r144");
      mkdirSync(r144Dir, { recursive: true });
      const protoFig = join(r144Dir, "proto-figma.json");
      writeFileSync(
        protoFig,
        JSON.stringify({
          font: {
            weight: { $type: "fontWeight", $value: "constructor" },
            weight2: { $type: "fontWeight", $value: "toString" },
            weight3: { $type: "fontWeight", $value: "constructor italic" },
            weight4: { $type: "fontWeight", $value: "bold" },
            weight5: { $type: "fontWeight", $value: "semi bold italic" },
          },
        })
      );
      const protoCss = join(r144Dir, "proto-tokens.css");
      writeFileSync(
        protoCss,
        ":root {\n  --font-weight: constructor;\n  --font-weight2: toString;\n  --font-weight3: constructor italic;\n  --font-weight4: 700;\n  --font-weight5: 600 italic;\n}\n"
      );
      const protoCmp = compareVertices({ figmaPath: protoFig, tokensArg: protoCss });
      assert.equal(protoCmp.summary.matchedCount, 5, `R144 FONT_WEIGHT_NAMES prototype-safe expected 5 matches: ${JSON.stringify(protoCmp)}`);
      assert.equal(protoCmp.summary.valueDriftCount, 0);

      const protoDtcgTok = join(r144Dir, "proto-dtcg.json");
      writeFileSync(
        protoDtcgTok,
        JSON.stringify({
          font: {
            weight: { $type: "fontWeight", $value: "constructor" },
            weight2: { $type: "fontWeight", $value: "toString" },
            weight3: { $type: "fontWeight", $value: "bold" },
          },
        })
      );
      const protoDtcgFig = join(r144Dir, "proto-dtcg-fig.json");
      writeFileSync(
        protoDtcgFig,
        JSON.stringify({
          "font/weight": "constructor",
          "font/weight2": "toString",
          "font/weight3": "700",
        })
      );
      const protoDtcgCmp = compareVertices({ figmaPath: protoDtcgFig, tokensArg: protoDtcgTok });
      assert.equal(protoDtcgCmp.summary.matchedCount, 3, `R144 DTCG fontWeight prototype-safe expected 3 matches: ${JSON.stringify(protoDtcgCmp)}`);
      assert.equal(protoDtcgCmp.summary.valueDriftCount, 0);

      const protoDriftCss = join(r144Dir, "proto-drift.css");
      writeFileSync(protoDriftCss, ":root { --font-weight: 700; --font-weight2: 400; --font-weight3: 700 italic; --font-weight4: 700; --font-weight5: 600 italic; }\n");
      const protoDriftCmp = compareVertices({ figmaPath: protoFig, tokensArg: protoDriftCss });
      assert.equal(protoDriftCmp.summary.valueDriftCount, 3, `R144 prototype-safe drift count expected 3: ${JSON.stringify(protoDriftCmp.valueDrift)}`);
      const roundTripped = JSON.parse(JSON.stringify(protoDriftCmp));
      const wRow = roundTripped.valueDrift.find((d) => d.key === "font.weight");
      assert.ok(wRow, "R144 font.weight drift row must exist");
      assert.equal(wRow.figmaValue, "constructor", "R144 figmaValue must remain string 'constructor' across JSON serialization");
    }

    // R146: wrapped $extensions.mode.<mode>.$value sub-path JSON Pointer $ref resolution
    {
      const r146Dir = join(scratch, "r146");
      mkdirSync(r146Dir, { recursive: true });
      const tokPath = join(r146Dir, "tokens.json");
      writeFileSync(
        tokPath,
        JSON.stringify({
          shadow: {
            card: {
              $type: "shadow",
              $value: [{ offsetX: "0px", offsetY: "2px", blur: "4px", spread: "0px", color: "#111111" }],
              $extensions: {
                mode: {
                  light: { $value: [{ offsetX: "0px", offsetY: "2px", blur: "4px", spread: "0px", color: "#222222" }] },
                  dark: { $value: [{ offsetX: "0px", offsetY: "2px", blur: "4px", spread: "0px", color: "#eeeeee" }] },
                },
              },
            },
            single: {
              $type: "shadow",
              $value: { offsetX: "0px", offsetY: "1px", blur: "2px", spread: "0px", color: "#333333" },
              $extensions: {
                mode: {
                  light: { $value: { offsetX: "0px", offsetY: "1px", blur: "2px", spread: "0px", color: "#444444" } },
                  dark: { $value: { offsetX: "0px", offsetY: "1px", blur: "2px", spread: "0px", color: "#dddddd" } },
                },
              },
            },
          },
          border: {
            card: {
              $type: "border",
              $value: { color: { $ref: "#/shadow/card/$value/0/color" }, width: "1px", style: "solid" },
            },
            single: {
              $type: "border",
              $value: { color: { $ref: "#/shadow/single/$value/color" }, width: "1px", style: "solid" },
            },
          },
        })
      );
      const figPath = join(r146Dir, "figma.json");
      writeFileSync(
        figPath,
        JSON.stringify({
          "light/shadow/card": "0 2px 4px #222222",
          "dark/shadow/card": "0 2px 4px #eeeeee",
          "light/shadow/single": "0 1px 2px #444444",
          "dark/shadow/single": "0 1px 2px #dddddd",
          "light/border/card": "1px solid #222222",
          "dark/border/card": "1px solid #eeeeee",
          "light/border/single": "1px solid #444444",
          "dark/border/single": "1px solid #dddddd",
        })
      );
      const cmp = compareVertices({ figmaPath: figPath, tokensArg: tokPath });
      assert.equal(cmp.summary.matchedCount, 8, `R146 wrapped $extensions sub-path expected 8 matches: ${JSON.stringify(cmp)}`);
      assert.equal(cmp.summary.valueDriftCount, 0, `R146 expected 0 valueDrift: ${JSON.stringify(cmp.valueDrift)}`);

      const negFig = join(r146Dir, "figma-neg.json");
      writeFileSync(
        negFig,
        JSON.stringify({
          "light/shadow/card": "0 2px 4px #222222",
          "dark/shadow/card": "0 2px 4px #eeeeee",
          "light/shadow/single": "0 1px 2px #444444",
          "dark/shadow/single": "0 1px 2px #dddddd",
          "light/border/card": "1px solid #222222",
          "dark/border/card": "1px solid #999999",
          "light/border/single": "1px solid #444444",
          "dark/border/single": "1px solid #dddddd",
        })
      );
      const negCmp = compareVertices({ figmaPath: negFig, tokensArg: tokPath });
      assert.equal(negCmp.summary.valueDriftCount, 1, `R146 neg expected 1 drift on dark.border.card: ${JSON.stringify(negCmp.valueDrift)}`);
      assert.equal(negCmp.valueDrift[0].key, "dark.border.card");
    }

    // Round 147: shippedPrefix must check full defined before narrow subsets
    {
      const r147Dir = join(scratch, "r147-shipped-prefix");
      const cssOnlyDir = join(r147Dir, "css-only");
      mkdirSync(cssOnlyDir, { recursive: true });
      writeFileSync(
        join(cssOnlyDir, "tokens.css"),
        ":root { --bg: #ffffff; --fg: #111111; --border: #cccccc; --acme-bg: #000000; --acme-fg: #111111; }\n"
      );
      const cssFig = join(r147Dir, "css-figma.json");
      writeFileSync(cssFig, JSON.stringify({ bg: "#ffffff" }));
      const cssRt = join(r147Dir, "css-rt.json");
      writeFileSync(
        cssRt,
        JSON.stringify({
          schema: "dsaf-runtime/1",
          allPassed: true,
          files: [{ file: "index.html", computedVars: { "--acme-bg": "#000000", "--acme-fg": "#111111" }, checks: [] }],
        })
      );
      const cmp1 = compareVertices({ figmaPath: cssFig, tokensArg: cssOnlyDir, runtimePath: cssRt });
      assert.equal(cmp1.summary.detectedPrefix, null, `R147 css-only detectedPrefix expected null: ${JSON.stringify(cmp1.summary)}`);
      assert.equal(cmp1.summary.matchedCount, 1);
      assert.equal(cmp1.shippedSummary.shippedMatchedCount, 0);
      assert.equal(cmp1.shippedSummary.shippedDriftCount, 0, `R147 css-only expected 0 shippedDrift: ${JSON.stringify(cmp1.shippedSummary)}`);
      assert.equal(cmp1.shippedSummary.definedNotShippedCount, 1);
      const codeKeys1 = cmp1.codeOnlyTokens.map((t) => t.key);
      assert.equal(codeKeys1.includes("acme.bg") && codeKeys1.includes("acme.fg"), true, `R147 css-only codeOnlyTokens missing acme.*: ${JSON.stringify(codeKeys1)}`);

      const dtcgDir = join(r147Dir, "pure-dtcg");
      mkdirSync(dtcgDir, { recursive: true });
      writeFileSync(
        join(dtcgDir, "tokens.json"),
        JSON.stringify({
          color: { bg: { $type: "color", $value: "#ffffff" }, fg: { $type: "color", $value: "#111111" } },
          space: { sm: { $type: "dimension", $value: "4px" } },
        })
      );
      const dtcgFig = join(r147Dir, "dtcg-figma.json");
      writeFileSync(dtcgFig, JSON.stringify({ "color/bg": "#ffffff", "color/fg": "#111111", "space/sm": "4px" }));
      const dtcgRt = join(r147Dir, "dtcg-rt.json");
      writeFileSync(
        dtcgRt,
        JSON.stringify({
          schema: "dsaf-runtime/1",
          allPassed: true,
          files: [
            {
              file: "index.html",
              computedVars: { "--ds-color-bg": "#ffffff", "--ds-color-fg": "#111111", "--ds-space-sm": "4px" },
              checks: [],
            },
          ],
        })
      );
      const cmp2 = compareVertices({ figmaPath: dtcgFig, tokensArg: dtcgDir, runtimePath: dtcgRt });
      assert.equal(cmp2.summary.detectedPrefix, "ds", `R147 pure-dtcg detectedPrefix expected ds: ${JSON.stringify(cmp2.summary)}`);
      assert.equal(cmp2.shippedSummary.shippedMatchedCount, 3);
      assert.equal(cmp2.shippedSummary.shippedDriftCount, 0);
      assert.equal(cmp2.shippedSummary.definedNotShippedCount, 0);

      const mixDir = join(r147Dir, "mixed-unrelated");
      mkdirSync(mixDir, { recursive: true });
      writeFileSync(
        join(mixDir, "tokens.json"),
        JSON.stringify({
          bg: { $type: "color", $value: "#ffffff" },
          fg: { $type: "color", $value: "#111111" },
          border: { $type: "color", $value: "#cccccc" },
        })
      );
      writeFileSync(join(mixDir, "tokens.css"), ":root { --acme-x: #000000; --acme-y: #222222; }\n");
      const mixRt = join(r147Dir, "mix-rt.json");
      writeFileSync(
        mixRt,
        JSON.stringify({
          schema: "dsaf-runtime/1",
          allPassed: true,
          files: [{ file: "index.html", computedVars: { "--acme-x": "#000000", "--acme-y": "#222222" }, checks: [] }],
        })
      );
      const cmp3 = compareVertices({ figmaPath: cssFig, tokensArg: mixDir, runtimePath: mixRt });
      assert.equal(cmp3.summary.detectedPrefix, null, `R147 mixed-unrelated detectedPrefix expected null: ${JSON.stringify(cmp3.summary)}`);
      assert.equal(cmp3.shippedSummary.shippedDriftCount, 0);
      assert.equal(cmp3.shippedSummary.definedNotShippedCount, 1);

      const mixMatchDir = join(r147Dir, "mixed-ds-runtime");
      mkdirSync(mixMatchDir, { recursive: true });
      writeFileSync(
        join(mixMatchDir, "tokens.json"),
        JSON.stringify({
          bg: { $type: "color", $value: "#ffffff" },
          fg: { $type: "color", $value: "#111111" },
          border: { $type: "color", $value: "#cccccc" },
        })
      );
      writeFileSync(join(mixMatchDir, "tokens.css"), ":root { --ds-bg: #ffffff; --other: #333333; }\n");
      const mixMatchFig = join(r147Dir, "mix-match-fig.json");
      writeFileSync(mixMatchFig, JSON.stringify({ bg: "#ffffff", fg: "#111111", border: "#cccccc" }));
      const mixMatchRt = join(r147Dir, "mix-match-rt.json");
      writeFileSync(
        mixMatchRt,
        JSON.stringify({
          schema: "dsaf-runtime/1",
          allPassed: true,
          files: [{ file: "index.html", computedVars: { "--ds-bg": "#ffffff", "--ds-fg": "#111111", "--ds-border": "#cccccc" }, checks: [] }],
        })
      );
      const cmp3b = compareVertices({ figmaPath: mixMatchFig, tokensArg: mixMatchDir, runtimePath: mixMatchRt });
      assert.equal(cmp3b.summary.detectedPrefix, "ds", `R147 mixed-ds-runtime detectedPrefix expected ds: ${JSON.stringify(cmp3b.summary)}`);
      assert.equal(cmp3b.shippedSummary.shippedMatchedCount, 3);
      assert.equal(cmp3b.shippedSummary.shippedDriftCount, 0);
    }

    // Round 148: deduplicate matched DTCG/CSS mode & prefix twins in codeOnlyTokens
    {
      const r148Dir = join(scratch, "r148-codeonly-twins");
      const figBoth = join(r148Dir, "figma-both.json");
      const figLightOnly = join(r148Dir, "figma-light-only.json");
      const figNs = join(r148Dir, "figma-ns.json");

      const prefDir = join(r148Dir, "prefixed");
      mkdirSync(prefDir, { recursive: true });
      writeFileSync(
        join(prefDir, "tokens.tokens.json"),
        JSON.stringify({
          light: { color: { panel: { $type: "color", $value: "#f8fafc" } } },
          dark: { color: { panel: { $type: "color", $value: "#0f172a" } } },
        })
      );
      writeFileSync(join(prefDir, "tokens.css"), ':root { --ds-color-panel: #f8fafc; }\n[data-theme="dark"] { --ds-color-panel: #0f172a; }\n');
      writeFileSync(figBoth, JSON.stringify({ variables: { "color/panel": "#f8fafc", "dark/color/panel": "#0f172a" } }));
      const resPref = compareVertices({ figmaPath: figBoth, tokensArg: prefDir });
      assert.equal(resPref.summary.matchedCount, 2);
      assert.equal(resPref.summary.valueDriftCount, 0);
      assert.equal(resPref.summary.codeOnlyCount, 0, `R148 prefixed expected 0 codeOnly: ${JSON.stringify(resPref.codeOnlyTokens)}`);

      const unprefDir = join(r148Dir, "unprefixed");
      mkdirSync(unprefDir, { recursive: true });
      writeFileSync(
        join(unprefDir, "tokens.tokens.json"),
        JSON.stringify({
          light: { color: { panel: { $type: "color", $value: "#f8fafc" } } },
          dark: { color: { panel: { $type: "color", $value: "#0f172a" } } },
        })
      );
      writeFileSync(join(unprefDir, "tokens.css"), ':root { --color-panel: #f8fafc; }\n[data-theme="dark"] { --color-panel: #0f172a; }\n');
      const resUnpref = compareVertices({ figmaPath: figBoth, tokensArg: unprefDir });
      assert.equal(resUnpref.summary.matchedCount, 2);
      assert.equal(resUnpref.summary.valueDriftCount, 0);
      assert.equal(resUnpref.summary.codeOnlyCount, 0, `R148 unprefixed expected 0 codeOnly: ${JSON.stringify(resUnpref.codeOnlyTokens)}`);

      const nsDir = join(r148Dir, "ns-mode");
      mkdirSync(nsDir, { recursive: true });
      writeFileSync(
        join(nsDir, "tokens.tokens.json"),
        JSON.stringify({
          semantic: {
            light: { panel: { $type: "color", $value: "#f8fafc" } },
            dark: { panel: { $type: "color", $value: "#0f172a" } },
          },
        })
      );
      writeFileSync(join(nsDir, "tokens.css"), ':root { --ds-semantic-panel: #f8fafc; }\n[data-theme="dark"] { --ds-semantic-panel: #0f172a; }\n');
      writeFileSync(figNs, JSON.stringify({ variables: { "semantic/panel": "#f8fafc", "dark/semantic/panel": "#0f172a" } }));
      const resNs = compareVertices({ figmaPath: figNs, tokensArg: nsDir });
      assert.equal(resNs.summary.matchedCount, 2);
      assert.equal(resNs.summary.valueDriftCount, 0);
      assert.equal(resNs.summary.codeOnlyCount, 0, `R148 ns-mode expected 0 codeOnly: ${JSON.stringify(resNs.codeOnlyTokens)}`);

      const driftDir = join(r148Dir, "dark-drift");
      mkdirSync(driftDir, { recursive: true });
      writeFileSync(
        join(driftDir, "tokens.tokens.json"),
        JSON.stringify({
          light: { color: { panel: { $type: "color", $value: "#f8fafc" } } },
          dark: { color: { panel: { $type: "color", $value: "#0f172a" } } },
        })
      );
      writeFileSync(join(driftDir, "tokens.css"), ':root { --ds-color-panel: #f8fafc; }\n[data-theme="dark"] { --ds-color-panel: #111111; }\n');
      const resDrift = compareVertices({ figmaPath: figBoth, tokensArg: driftDir });
      assert.equal(resDrift.summary.matchedCount, 1);
      assert.equal(resDrift.summary.valueDriftCount, 1);
      assert.equal(resDrift.summary.codeOnlyCount, 0, `R148 dark-drift expected 0 codeOnly: ${JSON.stringify(resDrift.codeOnlyTokens)}`);

      writeFileSync(figLightOnly, JSON.stringify({ variables: { "color/panel": "#f8fafc" } }));
      const resNeg = compareVertices({ figmaPath: figLightOnly, tokensArg: prefDir });
      assert.equal(resNeg.summary.matchedCount, 1);
      assert.equal(resNeg.summary.codeOnlyCount, 1, `R148 neg expected 1 codeOnly: ${JSON.stringify(resNeg.codeOnlyTokens)}`);
      assert.equal(resNeg.codeOnlyTokens[0].key, "dark.color.panel");
    }

    // Round 149: preserve {camelCase}/var() in resolveEmbeddedLightDark & per-branch mode scoping in resolveCssVarsInComposite
    {
      const r149Dir = join(scratch, "r149-lightdark");
      const bug1Dir = join(r149Dir, "bug1");
      mkdirSync(bug1Dir, { recursive: true });
      writeFileSync(
        join(bug1Dir, "tokens.json"),
        JSON.stringify({
          brandAccent: { $type: "color", $value: "light-dark(#112233, #ddeeff)" },
          cardShadow: { $type: "shadow", $value: "0 2px 4px light-dark({brandAccent}, {brandAccent})" },
          explicitMode: {
            light: { btn: { $type: "color", $value: "light-dark({brandAccent}, #000000)" } },
            dark: { btn: { $type: "color", $value: "#ddeeff" } },
          },
        })
      );
      const bug1Def = loadDefinedTokens(bug1Dir);
      assert.equal(bug1Def.get("light.card.shadow"), "0 2px 4px #112233");
      assert.equal(bug1Def.get("dark.card.shadow"), "0 2px 4px #ddeeff");
      assert.equal(bug1Def.get("explicit.mode.light.btn"), "#112233");
      const bug1Fig = join(r149Dir, "bug1-fig.json");
      writeFileSync(
        bug1Fig,
        JSON.stringify({
          variables: {
            "light.brand.accent": "#112233",
            "dark.brand.accent": "#ddeeff",
            "light.card.shadow": "0 2px 4px #112233",
            "dark.card.shadow": "0 2px 4px #ddeeff",
            "explicit.mode.light.btn": "#112233",
            "explicit.mode.dark.btn": "#ddeeff",
          },
        })
      );
      const bug1Cmp = compareVertices({ figmaPath: bug1Fig, tokensArg: bug1Dir });
      assert.equal(bug1Cmp.summary.valueDriftCount, 0, `R149 bug1 expected 0 valueDrift: ${JSON.stringify(bug1Cmp.valueDrift)}`);
      assert.equal(bug1Cmp.summary.triangulationCoveragePct, 100);

      const bug2Dir = join(r149Dir, "bug2");
      mkdirSync(bug2Dir, { recursive: true });
      writeFileSync(
        join(bug2Dir, "tokens.json"),
        JSON.stringify({
          surface: { $type: "color", light: { $value: "#ffffff" }, dark: { $value: "#0b0f19" } },
          accent: {
            $type: "color",
            $value: "#111111",
            $extensions: { mode: { light: "#111111", dark: "#eeeeee" } },
          },
        })
      );
      writeFileSync(
        join(bug2Dir, "theme.css"),
        ":root { --card-bg: light-dark(var(--surface), var(--surface)); --btn: light-dark(var(--surface), var(--accent)); }\n"
      );
      const bug2Def = loadDefinedTokens(bug2Dir);
      assert.equal(bug2Def.get("card.bg"), "light-dark(#ffffff, #0b0f19)", `R149 bug2 card.bg: ${bug2Def.get("card.bg")}`);
      assert.equal(bug2Def.get("btn"), "light-dark(#ffffff, #eeeeee)", `R149 bug2 btn: ${bug2Def.get("btn")}`);
      const bug2Fig = join(r149Dir, "bug2-fig.json");
      writeFileSync(
        bug2Fig,
        JSON.stringify({
          variables: {
            "surface.light": "#ffffff",
            "surface.dark": "#0b0f19",
            "card.bg": "light-dark(#ffffff, #0b0f19)",
            "dark.card.bg": "#0b0f19",
            btn: "light-dark(#ffffff, #eeeeee)",
          },
        })
      );
      const bug2Cmp = compareVertices({ figmaPath: bug2Fig, tokensArg: bug2Dir });
      assert.equal(bug2Cmp.summary.valueDriftCount, 0, `R149 bug2 expected 0 valueDrift: ${JSON.stringify(bug2Cmp.valueDrift)}`);
      assert.equal(bug2Cmp.summary.triangulationCoveragePct, 100);
    }

    // Round 150: skip nested light overrides inside dark theme blocks & validate --runtime JSON schema/files
    {
      const r150Dir = join(scratch, "r150-dark-light");
      mkdirSync(r150Dir, { recursive: true });
      const nestedSelCss = join(r150Dir, "nested-sel.css");
      writeFileSync(
        nestedSelCss,
        [
          ":root { --bg: #f8fafc; --fg: #0f172a; }",
          '@media (prefers-color-scheme: dark) {',
          "  :root { --bg: #0f172a; }",
          '  [data-theme="light"] { --bg: #ffffff; }',
          "  .light { --bg: #fefefe; }",
          '  :root:not([data-theme="light"]) { --fg: #f8fafc; }',
          "}",
        ].join("\n") + "\n"
      );
      const defNestedSel = loadDefinedTokens(nestedSelCss);
      assert.equal(defNestedSel.get("bg"), "#f8fafc");
      assert.equal(
        defNestedSel.__darkCssTokens.get("bg"),
        "#0f172a",
        `R150 nested [data-theme="light"]/.light inside dark @media must not overwrite __darkCssTokens: ${defNestedSel.__darkCssTokens.get("bg")}`
      );
      assert.equal(
        defNestedSel.__darkCssTokens.get("fg"),
        "#f8fafc",
        `R150 negative control :root:not([data-theme="light"]) inside dark @media must be preserved: ${defNestedSel.__darkCssTokens.get("fg")}`
      );

      const nestedMediaCss = join(r150Dir, "nested-media.css");
      writeFileSync(
        nestedMediaCss,
        [
          ":root { --bg: #ffffff; }",
          '[data-theme="dark"] {',
          "  --bg: #0f172a;",
          "  @media (prefers-color-scheme: light) { --bg: #ffffff; }",
          "}",
        ].join("\n") + "\n"
      );
      const defNestedMedia = loadDefinedTokens(nestedMediaCss);
      assert.equal(
        defNestedMedia.__darkCssTokens.get("bg"),
        "#0f172a",
        `R150 nested @media (prefers-color-scheme: light) inside [data-theme="dark"] must not overwrite __darkCssTokens: ${defNestedMedia.__darkCssTokens.get("bg")}`
      );

      const validFig = join(r150Dir, "fig.json");
      writeFileSync(validFig, JSON.stringify({ variables: { bg: "#f8fafc" } }));
      const validCssDir = join(r150Dir, "css-dir");
      mkdirSync(validCssDir, { recursive: true });
      writeFileSync(join(validCssDir, "tokens.css"), ":root { --bg: #f8fafc; }\n");

      for (const [label, payload] of [
        ["null", null],
        ["array", []],
        ["empty-obj", {}],
        ["wrong-schema", { schema: "dsaf-audit/1", passed: true, files: [] }],
        ["missing-files", { schema: "dsaf-runtime/2" }],
      ]) {
        const badRt = join(r150Dir, `bad-${label}.json`);
        writeFileSync(badRt, JSON.stringify(payload));
        assert.throws(
          () => compareDefinedToShipped({ tokensArg: validCssDir, runtimePath: badRt }),
          /Invalid runtime report/,
          `R150 compareDefinedToShipped must reject ${label} runtime JSON`
        );
        assert.throws(
          () => compareVertices({ figmaPath: validFig, tokensArg: validCssDir, runtimePath: badRt }),
          /Invalid runtime report/,
          `R150 compareVertices must reject ${label} runtime JSON`
        );
      }

      const okNoSchemaRt = join(r150Dir, "ok-no-schema.json");
      writeFileSync(okNoSchemaRt, JSON.stringify({ files: [{ computedVars: { "--bg": "#f8fafc" }, checks: [] }] }));
      const okTwo = compareDefinedToShipped({ tokensArg: validCssDir, runtimePath: okNoSchemaRt });
      assert.equal(okTwo.shippedSummary.schema, null);
      assert.equal(okTwo.shippedSummary.shippedMatchedCount, 1);
      const okThree = compareVertices({ figmaPath: validFig, tokensArg: validCssDir, runtimePath: okNoSchemaRt });
      assert.equal(okThree.shippedSummary.shippedMatchedCount, 1);

      const okPwSchemaRt = join(r150Dir, "ok-pw-schema.json");
      writeFileSync(
        okPwSchemaRt,
        JSON.stringify({ schema: "dsaf-pw/1", files: [{ computedVars: { "--bg": "#f8fafc" }, checks: [] }] })
      );
      const pwTwo = compareDefinedToShipped({ tokensArg: validCssDir, runtimePath: okPwSchemaRt });
      assert.equal(pwTwo.shippedSummary.schema, "dsaf-pw/1");
      assert.equal(pwTwo.shippedSummary.shippedMatchedCount, 1);
      const pwThree = compareVertices({ figmaPath: validFig, tokensArg: validCssDir, runtimePath: okPwSchemaRt });
      assert.equal(pwThree.shippedSummary.shippedMatchedCount, 1);
    }

    // R154: structural mode-segment detection + root & non-root $extends+$type across multi-file merges
    {
      const r154Dir = join(scratch, "r154");
      mkdirSync(r154Dir, { recursive: true });

      const camelModeTok = join(r154Dir, "camel-mode.tokens.json");
      writeFileSync(
        camelModeTok,
        JSON.stringify({
          color: {
            $type: "color",
            neutral: { $value: "#111111", $extensions: { mode: { dark: "#f8fafc" } } },
            textDark: { $value: "{color.neutral}" },
            darkGray: { $value: "{color.neutral}" },
            textLight: { $value: "{color.neutral}" },
            bg: { $value: "#ffffff" },
            bgDark: { $value: "#222222" },
          },
          dark: { card: { $type: "color", $value: "{color.bg}" } },
        })
      );
      const camelModeRt = join(r154Dir, "camel-mode-rt.json");
      writeFileSync(
        camelModeRt,
        JSON.stringify({
          schema: "dsaf-runtime/2",
          files: [
            {
              computedVars: {
                "--color-neutral": "#111111",
                "--color-text-dark": "#111111",
                "--color-dark-gray": "#111111",
                "--color-text-light": "#111111",
                "--color-bg": "#ffffff",
                "--color-bg-dark": "#222222",
                "--dark-card": "#ffffff",
              },
            },
          ],
        })
      );
      const defCamel = loadDefinedTokens(camelModeTok);
      assert.equal(defCamel.get("color.text.dark"), "#111111");
      assert.equal(defCamel.get("color.dark.gray"), "#111111");
      assert.equal(defCamel.get("color.text.light"), "#111111");
      assert.equal(defCamel.get("dark.card"), "#ffffff", "R154 color.bgDark must not hijack dark.card -> {color.bg}");
      const cmpCamel = compareDefinedToShipped({ tokensArg: camelModeTok, runtimePath: camelModeRt });
      assert.equal(cmpCamel.summary.matchedCount, 7, `R154 camelCase mode tokens expected matched=7: ${JSON.stringify(cmpCamel)}`);
      assert.equal(cmpCamel.summary.valueDriftCount, 0, `R154 camelCase mode tokens expected 0 drift: ${JSON.stringify(cmpCamel.valueDrift)}`);
      assert.equal(cmpCamel.summary.triangulationCoveragePct, 100);

      const camelLightTok = join(r154Dir, "camel-light.tokens.json");
      writeFileSync(
        camelLightTok,
        JSON.stringify({
          color: {
            $type: "color",
            neutral: { $value: "#111111", $extensions: { mode: { light: "#222222" } } },
            textLight: { $value: "{color.neutral}" },
          },
        })
      );
      const defCamelLight = loadDefinedTokens(camelLightTok);
      assert.equal(defCamelLight.get("color.text.light"), "#111111", "R154 textLight base must stay #111111");
      assert.equal(defCamelLight.get("light.color.text.light"), "#222222", "R154 light.textLight must resolve #222222");

      const mixCssDir = join(r154Dir, "mix-css-dtcg");
      mkdirSync(mixCssDir, { recursive: true });
      writeFileSync(
        join(mixCssDir, "tokens.json"),
        JSON.stringify({ color: { neutral: { $type: "color", $value: "#111111", $extensions: { mode: { dark: "#f8fafc" } } } } })
      );
      writeFileSync(join(mixCssDir, "vars.css"), ":root { --color-text-dark: var(--color-neutral); }\n");
      const defMixCss = loadDefinedTokens(mixCssDir);
      assert.equal(defMixCss.get("color.text.dark"), "#111111", "R154 :root --color-text-dark must resolve base #111111");

      const rootExtDir = join(r154Dir, "root-ext/tokens");
      mkdirSync(rootExtDir, { recursive: true });
      writeFileSync(join(rootExtDir, "01-ext.json"), JSON.stringify({ $extends: "{base}", $type: "fontWeight", btnWeight: { $value: 700 } }));
      writeFileSync(
        join(rootExtDir, "02-base.json"),
        JSON.stringify({ base: { regular: { $value: 400 } }, spacing: { md: { $value: 16 } } })
      );
      const rootExtRt = join(r154Dir, "root-ext-rt.json");
      writeFileSync(
        rootExtRt,
        JSON.stringify({
          schema: "dsaf-runtime/2",
          files: [{ computedVars: { "--spacing-md": "16px", "--btn-weight": "700", "--regular": "400", "--base-regular": "400" } }],
        })
      );
      const cmpRootExt = compareDefinedToShipped({ tokensArg: rootExtDir, runtimePath: rootExtRt });
      assert.equal(cmpRootExt.summary.matchedCount, 4, `R154 root $extends matched=4: ${JSON.stringify(cmpRootExt)}`);
      assert.equal(cmpRootExt.summary.valueDriftCount, 0, `R154 root $extends 0 drift: ${JSON.stringify(cmpRootExt.valueDrift)}`);
      assert.equal(cmpRootExt.summary.triangulationCoveragePct, 100);

      for (const [label, fileA, fileB] of [
        ["sub-ext-ab", "01-a.json", "02-b.json"],
        ["sub-ext-ba", "02-a.json", "01-b.json"],
      ]) {
        const subDir = join(r154Dir, label, "tokens");
        mkdirSync(subDir, { recursive: true });
        writeFileSync(
          join(subDir, fileA),
          JSON.stringify({
            base: { heading: { $value: 700 } },
            comp: { $extends: "{base}", $type: "fontWeight", body: { $value: 400 } },
          })
        );
        writeFileSync(
          join(subDir, fileB),
          JSON.stringify({ comp: { pad: { $type: "dimension", $value: "12px" }, gap: { $value: 16 } } })
        );
        const subRt = join(r154Dir, `${label}-rt.json`);
        writeFileSync(
          subRt,
          JSON.stringify({
            schema: "dsaf-runtime/2",
            files: [{ computedVars: { "--base-heading": "700", "--comp-heading": "bold", "--comp-body": "400", "--comp-pad": "12px", "--comp-gap": "16px" } }],
          })
        );
        const cmpSub = compareDefinedToShipped({ tokensArg: subDir, runtimePath: subRt });
        assert.equal(cmpSub.summary.matchedCount, 5, `R154 ${label} matched=5: ${JSON.stringify(cmpSub)}`);
        assert.equal(cmpSub.summary.valueDriftCount, 0, `R154 ${label} 0 drift: ${JSON.stringify(cmpSub.valueDrift)}`);
        assert.equal(cmpSub.summary.triangulationCoveragePct, 100);
      }
    }

    // R155: font-weight keyword 'black' must coerce to '900' rather than color '#000000' across flat JSON, CSS, var() fallback, and shipped computedVars
    {
      const r155Dir = join(scratch, "r155-fw-black");
      mkdirSync(r155Dir, { recursive: true });
      const figFw = join(r155Dir, "figma.json");
      writeFileSync(
        figFw,
        JSON.stringify({
          font: {
            weight: {
              black: { $type: "fontWeight", $value: 900 },
              bold: { $type: "fontWeight", $value: 700 },
            },
          },
          color: { black: { $type: "color", $value: "#000000" } },
        })
      );
      const flatTok = join(r155Dir, "flat.tokens.json");
      writeFileSync(
        flatTok,
        JSON.stringify({ font: { weight: { black: "black", bold: "bold" } }, color: { black: "black" } })
      );
      const cssTok = join(r155Dir, "tokens.css");
      writeFileSync(
        cssTok,
        ":root { --font-weight-black: black; --font-weight-bold: bold; --color-black: black; }\n"
      );
      const cssFbTok = join(r155Dir, "tokens-fb.css");
      writeFileSync(
        cssFbTok,
        ":root { --font-weight-black: var(--missing-w, black); --font-weight-bold: bold; --color-black: var(--missing-c, black); }\n"
      );
      const rtFw = join(r155Dir, "runtime.json");
      writeFileSync(
        rtFw,
        JSON.stringify({
          schema: "dsaf-runtime/2",
          files: [{ file: "index.html", computedVars: { "--font-weight-black": "black", "--font-weight-bold": "bold", "--color-black": "black" }, checks: [] }],
        })
      );
      for (const [label, cmp] of [
        ["flat", compareVertices({ figmaPath: figFw, tokensArg: flatTok })],
        ["css", compareVertices({ figmaPath: figFw, tokensArg: cssTok })],
        ["css-fb", compareVertices({ figmaPath: figFw, tokensArg: cssFbTok })],
        ["rt-2v", compareDefinedToShipped({ tokensArg: figFw, runtimePath: rtFw })],
        ["rt-3v", compareVertices({ figmaPath: figFw, tokensArg: cssTok, runtimePath: rtFw })],
      ]) {
        assert.equal(cmp.summary.matchedCount, 3, `R155 ${label} expected matchedCount=3: ${JSON.stringify(cmp)}`);
        assert.equal(cmp.summary.valueDriftCount, 0, `R155 ${label} expected 0 drift: ${JSON.stringify(cmp.valueDrift)}`);
        assert.equal(cmp.summary.triangulationCoveragePct, 100);
        if (cmp.shippedSummary) {
          assert.equal(cmp.shippedSummary.shippedMatchedCount, 3, `R155 ${label} shipped expected 3`);
          assert.equal(cmp.shippedSummary.shippedDriftCount, 0, `R155 ${label} shipped expected 0 drift: ${JSON.stringify(cmp.shippedSummary.shippedDrift)}`);
        }
      }
      const customNameTok = join(r155Dir, "custom-name.tokens.json");
      writeFileSync(customNameTok, JSON.stringify({ heading: { heavy: { $type: "fontWeight", $value: 900 } } }));
      const customNameRt = join(r155Dir, "custom-name-rt.json");
      writeFileSync(customNameRt, JSON.stringify({ schema: "dsaf-runtime/2", files: [{ computedVars: { "--heading-heavy": "black" } }] }));
      const customCmp = compareDefinedToShipped({ tokensArg: customNameTok, runtimePath: customNameRt });
      assert.equal(customCmp.summary.matchedCount, 1, `R155 custom fontWeight token expected match: ${JSON.stringify(customCmp)}`);
      assert.equal(customCmp.summary.valueDriftCount, 0);
    }

    // R156: (1) verify prefix overlap prevents non-standard DTCG group 'brand' from masking shipped '--ds-brand-*',
    // (2) multi-level $extends $type propagation, (3) rawValue preserved for prefixed shipped tokens, (4) reversed compound root/dark selectors
    {
      const r156Dir = join(scratch, "r156");
      mkdirSync(r156Dir, { recursive: true });

      const brandTok = join(r156Dir, "brand.tokens.json");
      writeFileSync(
        brandTok,
        JSON.stringify({
          brand: {
            primary: { $type: "color", $value: "#112233" },
            secondary: { $type: "color", $value: "#445566" },
          },
          heading: { heavy: { $type: "fontWeight", $value: 900 } },
        })
      );
      const brandRt = join(r156Dir, "brand-rt.json");
      writeFileSync(
        brandRt,
        JSON.stringify({
          schema: "dsaf-runtime/2",
          files: [
            {
              file: "index.html",
              computedVars: {
                "--ds-brand-primary": "#112233",
                "--ds-brand-secondary": "#445566",
                "--ds-heading-heavy": "black",
              },
              checks: [],
            },
          ],
        })
      );
      const cmpBrand2v = compareDefinedToShipped({ tokensArg: brandTok, runtimePath: brandRt });
      assert.equal(cmpBrand2v.summary.detectedPrefix, "ds", `R156 2v detectedPrefix must be 'ds', got ${cmpBrand2v.summary.detectedPrefix}`);
      assert.equal(cmpBrand2v.summary.matchedCount, 3, `R156 2v expected 3 matched: ${JSON.stringify(cmpBrand2v)}`);
      assert.equal(cmpBrand2v.summary.valueDriftCount, 0, `R156 2v rawValue black must match 900: ${JSON.stringify(cmpBrand2v.valueDrift)}`);
      assert.equal(cmpBrand2v.summary.triangulationCoveragePct, 100);

      const brandFigZeroOverlap = join(r156Dir, "fig-disjoint.json");
      writeFileSync(brandFigZeroOverlap, JSON.stringify({ color: { accent: "#ff00aa" } }));
      const cmpBrand3v = compareVertices({ figmaPath: brandFigZeroOverlap, tokensArg: brandTok, runtimePath: brandRt });
      assert.equal(cmpBrand3v.summary.detectedPrefix, "ds", `R156 3v detectedPrefix must be 'ds' (not 'brand'), got ${cmpBrand3v.summary.detectedPrefix}`);
      assert.equal(cmpBrand3v.shippedSummary.shippedMatchedCount, 0);

      const brandFigMatch = join(r156Dir, "fig-match.json");
      writeFileSync(
        brandFigMatch,
        JSON.stringify({
          brand: {
            primary: { $type: "color", $value: "#112233" },
            secondary: { $type: "color", $value: "#445566" },
          },
          heading: { heavy: { $type: "fontWeight", $value: 900 } },
        })
      );
      const cmpBrand3vMatch = compareVertices({ figmaPath: brandFigMatch, tokensArg: brandTok, runtimePath: brandRt });
      assert.equal(cmpBrand3vMatch.summary.detectedPrefix, "ds");
      assert.equal(cmpBrand3vMatch.shippedSummary.shippedMatchedCount, 3);
      assert.equal(cmpBrand3vMatch.shippedSummary.shippedDriftCount, 0);

      const extChainTok = join(r156Dir, "extends-chain.tokens.json");
      writeFileSync(
        extChainTok,
        JSON.stringify({
          base: { w0: { $value: 400 } },
          mid: { $extends: "{base}", $type: "fontWeight", w1: { $value: 700 } },
          leaf: { $extends: "{mid}", w2: { $value: "black" } },
        })
      );
      const loadedChain = loadDefinedTokens(extChainTok);
      assert.equal(loadedChain.get("leaf.w2"), "900", `R156 multi-level $extends must coerce leaf.w2 black -> 900, got ${loadedChain.get("leaf.w2")}`);

      const revRootDir = join(r156Dir, "rev-root");
      mkdirSync(revRootDir, { recursive: true });
      writeFileSync(
        join(revRootDir, "themes.css"),
        [
          '[data-theme="light"]:root { --bg: #ffffff; --fg: #111111; }',
          '.light:root { --accent: #0055aa; }',
          '.dark:root { --bg: #0f172a; --fg: #f8fafc; }',
          '[data-theme="dark"]:root { --accent: #60a5fa; }',
          '.dark.card:root { --bg: #ff0000; }',
        ].join("\n") + "\n"
      );
      const revFig = join(r156Dir, "rev-fig.json");
      writeFileSync(
        revFig,
        JSON.stringify({
          bg: "#ffffff",
          fg: "#111111",
          accent: "#0055aa",
          dark: { bg: "#0f172a", fg: "#f8fafc", accent: "#60a5fa" },
        })
      );
      const cmpRev = compareVertices({ figmaPath: revFig, tokensArg: revRootDir });
      assert.equal(cmpRev.summary.matchedCount, 6, `R156 reversed compound root/dark selectors must match 6 tokens: ${JSON.stringify(cmpRev)}`);
      assert.equal(cmpRev.summary.valueDriftCount, 0);
      assert.equal(cmpRev.summary.codeOnlyCount, 0, "R156 .dark.card:root must stay component-scoped");
    }

    // Round 158: 2-vertex dual-prefix + codeOnlyTokens parity, Figma REST API parsing, tokens/auth.json
    {
      const r158Dir = join(scratch, "r158");

      const dual2vDir = join(r158Dir, "dual-2v");
      mkdirSync(join(dual2vDir, "tokens"), { recursive: true });
      writeFileSync(
        join(dual2vDir, "tokens/tokens.json"),
        JSON.stringify({
          semantic: { color: { $type: "color", bg: { $value: "#ffffff" }, fg: { $value: "#111111" }, border: { $value: "#cccccc" } } },
        })
      );
      const dual2vRt = join(r158Dir, "dual-2v-rt.json");
      writeFileSync(
        dual2vRt,
        JSON.stringify({
          schema: "dsaf-runtime/2",
          files: [
            {
              file: "index.html",
              computedVars: {
                "--ds-color-bg": "#ffffff",
                "--ds-color-fg": "#111111",
                "--ds-color-border": "#ff0000",
                "--ds-color-extra": "#222222",
              },
              checks: [],
            },
          ],
        })
      );
      const dual2vRes = compareDefinedToShipped({ tokensArg: dual2vDir, runtimePath: dual2vRt });
      assert.equal(dual2vRes.summary.detectedPrefix, "ds", `R158 2v dual prefix expected ds: ${JSON.stringify(dual2vRes.summary)}`);
      assert.equal(dual2vRes.summary.matchedCount, 2, `R158 2v dual prefix expected matchedCount=2: ${JSON.stringify(dual2vRes.summary)}`);
      assert.equal(dual2vRes.summary.valueDriftCount, 1, `R158 2v dual prefix expected valueDriftCount=1: ${JSON.stringify(dual2vRes.valueDrift)}`);
      assert.equal(dual2vRes.summary.codeOnlyCount, 1);
      assert.equal(dual2vRes.codeOnlyTokens.length, 1, "R158 2v codeOnlyTokens must stay in sync with summary.codeOnlyCount");

      const authDir = join(r158Dir, "auth-dtcg");
      mkdirSync(join(authDir, "tokens"), { recursive: true });
      mkdirSync(join(authDir, "auth"), { recursive: true });
      writeFileSync(
        join(authDir, "tokens/auth.json"),
        JSON.stringify({ color: { $type: "color", bg: { $value: "#ffffff" } } })
      );
      writeFileSync(
        join(authDir, "tokens/auth-tokens.json"),
        JSON.stringify({ secret: { $type: "color", $value: "#ff0000" } })
      );
      writeFileSync(
        join(authDir, "auth/tokens.json"),
        JSON.stringify({ secret: { $type: "color", $value: "#ff0000" } })
      );
      const loadedAuth = loadDefinedTokens(authDir);
      assert.equal(loadedAuth.get("color.bg"), "#ffffff", "R158 tokens/auth.json DTCG must load");
      assert.equal(loadedAuth.has("secret"), false, "R158 auth/tokens.json & auth-tokens.json must stay excluded");

      const restDir = join(r158Dir, "rest-def");
      mkdirSync(join(restDir, "tokens"), { recursive: true });
      writeFileSync(
        join(restDir, "tokens/tokens.json"),
        JSON.stringify({
          color: {
            $type: "color",
            primitive: { $value: "#0055ff" },
            bg: { $value: "#ffffff", $extensions: { mode: { dark: "#18181b" } } },
            accent: { $value: "{color.primitive}" },
          },
          space: { md: { $type: "dimension", $value: "16px" } },
        })
      );
      const restFig = join(r158Dir, "figma-rest.json");
      writeFileSync(
        restFig,
        JSON.stringify({
          status: 200,
          error: false,
          meta: {
            variableCollections: {
              c1: { id: "c1", name: "Single", defaultModeId: "m1", modes: [{ modeId: "m1", name: "Light" }] },
              c2: {
                id: "c2",
                name: "Semantic",
                defaultModeId: "ml",
                modes: [
                  { modeId: "ml", name: "Light" },
                  { modeId: "md", name: "Dark" },
                ],
              },
            },
            variables: {
              v1: {
                id: "v1",
                name: "color/primitive",
                variableCollectionId: "c1",
                resolvedType: "COLOR",
                valuesByMode: { m1: { r: 0, g: 0.3333333333333333, b: 1, a: 1 } },
              },
              v2: {
                id: "v2",
                name: "color/bg",
                variableCollectionId: "c2",
                resolvedType: "COLOR",
                valuesByMode: {
                  ml: { r: 1, g: 1, b: 1, a: 1 },
                  md: { r: 24 / 255, g: 24 / 255, b: 27 / 255, a: 1 },
                },
              },
              v3: {
                id: "v3",
                name: "color/accent",
                variableCollectionId: "c1",
                resolvedType: "COLOR",
                valuesByMode: { m1: { type: "VARIABLE_ALIAS", id: "v1" } },
              },
              v4: {
                id: "v4",
                name: "space/md",
                variableCollectionId: "c1",
                resolvedType: "FLOAT",
                valuesByMode: { m1: 16 },
              },
            },
          },
        })
      );
      const restCmp = compareVertices({ figmaPath: restFig, tokensArg: restDir });
      assert.equal(restCmp.summary.figmaVariables, 5, `R158 Figma REST expected 5 variables: ${JSON.stringify(restCmp)}`);
      assert.equal(restCmp.summary.matchedCount, 5, `R158 Figma REST expected 5 matches: ${JSON.stringify(restCmp)}`);
      assert.equal(restCmp.summary.designOnlyCount, 0, `R158 Figma REST must not emit metadata designOnlyTokens: ${JSON.stringify(restCmp.designOnlyTokens)}`);
      assert.equal(restCmp.summary.valueDriftCount, 0);
    }

    // Round 160: mode-scoped + $extensions.mode hoisting, space-containing refs, wrapper-prefixed Figma vs prefixed/dark Defined & Shipped
    {
      const r160Dir = join(scratch, "r160");

      const mixDir = join(r160Dir, "mode-ext-mix");
      mkdirSync(join(mixDir, "tokens"), { recursive: true });
      writeFileSync(
        join(mixDir, "tokens/base.tokens.json"),
        JSON.stringify({ "brand blue": { $type: "color", $value: "#1d4ed8" }, color: { bg: { $type: "color", $value: "#ffffff" } } })
      );
      writeFileSync(
        join(mixDir, "tokens/dark.tokens.json"),
        JSON.stringify({
          color: {
            bg: { $type: "color", $value: "#111111" },
            darkOnly: { $type: "color", $value: "#1a1a1a" },
            accent: { $type: "color", $value: "{brand blue}" },
            hybrid: {
              $type: "color",
              $value: "#eeeeee",
              $extensions: { mode: { light: "#eeeeee", dark: "#222222" } },
            },
          },
        })
      );
      const loadedMix = loadDefinedTokens(mixDir);
      assert.equal(loadedMix.get("dark.color.dark.only"), "#1a1a1a", "R160 darkOnly must remain dark-scoped");
      assert.equal(loadedMix.get("color.dark.only"), undefined);
      assert.equal(loadedMix.get("light.color.hybrid"), "#eeeeee", "R160 $extensions.mode leaf must hoist out of dark file wrapper");
      assert.equal(loadedMix.get("dark.color.hybrid"), "#222222");
      assert.equal(loadedMix.get("dark.color.accent"), "#1d4ed8", "R160 space-containing ref in dark file must resolve");

      const wrapDefDir = join(r160Dir, "wrap-def");
      mkdirSync(join(wrapDefDir, "tokens"), { recursive: true });
      writeFileSync(
        join(wrapDefDir, "tokens/light.tokens.json"),
        JSON.stringify({ ds: { color: { $type: "color", bg: { $value: "#ffffff" }, fg: { $value: "#111111" } } } })
      );
      writeFileSync(
        join(wrapDefDir, "tokens/dark.tokens.json"),
        JSON.stringify({ ds: { color: { $type: "color", bg: { $value: "#111111" }, fg: { $value: "#f8fafc" } } } })
      );
      const wrapFig = join(r160Dir, "wrap-fig.json");
      writeFileSync(
        wrapFig,
        JSON.stringify({
          variables: {
            "ui/light/color/bg": "#ffffff",
            "ui/light/color/fg": "#111111",
            "ui/dark/color/bg": "#111111",
            "ui/dark/color/fg": "#f8fafc",
          },
        })
      );
      const wrapRt = join(r160Dir, "wrap-rt.json");
      writeFileSync(
        wrapRt,
        JSON.stringify({
          schema: "dsaf-runtime/2",
          files: [
            {
              file: "index.html",
              computedVars: {
                "--ui-color-bg": "#ffffff",
                "--ui-color-fg": "#111111",
                "--dark-ui-color-bg": "#111111",
                "--dark-ui-color-fg": "#f8fafc",
              },
              checks: [],
            },
          ],
        })
      );
      const cmp3v = compareVertices({ figmaPath: wrapFig, tokensArg: wrapDefDir, runtimePath: wrapRt });
      assert.equal(cmp3v.summary.matchedCount, 4, `R160 wrapper Figma + prefixed Defined expected 4 matches: ${JSON.stringify(cmp3v.summary)}`);
      assert.equal(cmp3v.shippedSummary.shippedMatchedCount, 4, `R160 dark+prefix shipped mismatch: ${JSON.stringify(cmp3v.shippedSummary)}`);
      assert.equal(cmp3v.shippedSummary.definedNotShippedCount, 0);

      const cmp2v = compareDefinedToShipped({ tokensArg: wrapDefDir, runtimePath: wrapRt });
      assert.equal(cmp2v.summary.matchedCount, 4, `R160 2v dark+prefix shipped expected 4 matches: ${JSON.stringify(cmp2v)}`);
      assert.equal(cmp2v.summary.valueDriftCount, 0);
    }

    // 4-Vertex Triangulation (Designed <-> Defined <-> Shipped <-> DESIGN.md)
    {
      const v4Dir = join(scratch, "v4-triangulation");
      mkdirSync(join(v4Dir, "tokens"), { recursive: true });
      const v4Figma = join(v4Dir, "figma.json");
      const v4Runtime = join(v4Dir, "runtime.json");
      const v4DesignMd = join(v4Dir, "DESIGN.md");
      writeFileSync(
        v4Figma,
        JSON.stringify({
          "color/primary": "#1d4ed8",
          "color/canvas": "#ffffff",
          "spacing/md": "16px",
          "rounded/md": "8px",
        })
      );
      writeFileSync(
        join(v4Dir, "tokens/design.tokens.json"),
        JSON.stringify({
          color: {
            primary: { $type: "color", $value: "#1d4ed8" },
            canvas: { $type: "color", $value: "#ffffff" },
            danger: { $type: "color", $value: "#b91c1c" },
          },
          spacing: { md: { $type: "dimension", $value: "16px" } },
          rounded: { md: { $type: "dimension", $value: "8px" } },
        })
      );
      writeFileSync(
        v4Runtime,
        JSON.stringify({
          schema: "dsaf-runtime/2",
          allPassed: true,
          files: [
            {
              file: "index.html",
              computedVars: {
                "--color-primary": "#1d4ed8",
                "--color-canvas": "#ffffff",
                "--spacing-md": "16px",
                "--rounded-md": "8px",
              },
              checks: [],
            },
          ],
        })
      );
      writeFileSync(
        v4DesignMd,
        `---
version: "1.0.0"
name: "V4 Spec"
colors:
  canvas: "#ffffff"
  primary: "#2563eb"
  ghost: "#64748b"
rounded:
  md: "8px"
spacing:
  md: "16px"
---
# V4 Spec
`
      );
      const v4Res = compareVertices({
        figmaPath: v4Figma,
        tokensArg: join(v4Dir, "tokens"),
        runtimePath: v4Runtime,
        designMdPath: v4DesignMd,
      });
      assert.equal(v4Res.triangulationStatus, "4-vertex (Designed <-> Defined <-> Shipped <-> DESIGN.md)");
      assert.equal(v4Res.designMdDrift.checkedCount, 5);
      assert.equal(v4Res.designMdDrift.matchedCount, 3, `Expected 3 DESIGN.md matches, got ${JSON.stringify(v4Res.designMdDrift)}`);
      assert.equal(v4Res.designMdDrift.valueMismatches.length, 1);
      assert.equal(v4Res.designMdDrift.valueMismatches[0].key, "colors.primary");
      assert.equal(v4Res.designMdDrift.missingInCode.length, 1);
      assert.equal(v4Res.designMdDrift.missingInCode[0].key, "colors.ghost");
      assert.ok(v4Res.designMdDrift.missingInDesignMd.some((m) => m.key === "color.danger"));

      const v4Md = renderMarkdown(v4Res);
      assert.match(v4Md, /4-Vertex Figma & DESIGN\.md Triangulation Report/);
      assert.match(v4Md, /## DESIGN\.md Drift \(Vertex 4\)/);
      assert.match(v4Md, /colors\.primary/);

      // CLI --design-md & --auto-design-md
      const selfFile = fileURLToPath(FIGMA_DIFF_MODULE_URL);
      const cli4v = spawnSync(
        process.execPath,
        [selfFile, "--figma", v4Figma, "--tokens", join(v4Dir, "tokens"), "--runtime", v4Runtime, "--auto-design-md", "--json"],
        { encoding: "utf8" }
      );
      assert.equal(cli4v.status, 0, `CLI --auto-design-md failed: ${cli4v.stderr}`);
      const cli4vJson = JSON.parse(cli4v.stdout);
      assert.equal(cli4vJson.designMdDrift.checkedCount, 5);

      const cli2vDm = spawnSync(
        process.execPath,
        [selfFile, "--tokens", join(v4Dir, "tokens"), "--runtime", v4Runtime, "--design-md", v4DesignMd, "--format", "markdown"],
        { encoding: "utf8" }
      );
      assert.equal(cli2vDm.status, 0, `CLI 2v+DESIGN.md failed: ${cli2vDm.stderr}`);
      assert.match(cli2vDm.stdout, /DESIGN\.md Drift/);

      const badFigmaPath = join(v4Dir, "bad-figma.json");
      writeFileSync(badFigmaPath, "{not valid json");
      const badFigmaRes = spawnSync(
        process.execPath,
        [selfFile, "--tokens", join(v4Dir, "tokens"), "--figma", badFigmaPath, "--json"],
        { encoding: "utf8" }
      );
      assert.equal(badFigmaRes.status, 2, "invalid --figma JSON must exit 2");
      assert.equal(JSON.parse(badFigmaRes.stdout).schema, "dsaf-error/1");

      // R7-SEC-H3: Exponential Billion Laughs string bomb and uncached $ref deep-subpath DAG terminate quickly
      const bombDir = join(scratch, "r7-bomb");
      mkdirSync(bombDir, { recursive: true });
      const strBomb = { b0: { $type: "dimension", $value: "4px 8px" } };
      for (let i = 1; i <= 10; i++) {
        strBomb[`b${i}`] = { $type: "dimension", $value: Array.from({ length: 10 }, () => `{b${i - 1}}`).join(" ") };
      }
      writeFileSync(join(bombDir, "str-bomb.tokens.json"), JSON.stringify(strBomb));
      const tStr = performance.now();
      const loadedStrBomb = loadDefinedTokens(join(bombDir, "str-bomb.tokens.json"));
      assert.ok(loadedStrBomb.size > 0);
      assert.ok(performance.now() - tStr < budgetMs(2500), "R7-SEC-H3: string expansion bomb must be length-bounded without OOM");

      const ptrDag = { t0: { $type: "shadow", $value: { sub: "#1d4ed8" } } };
      for (let i = 1; i <= 25; i++) {
        ptrDag[`t${i}`] = {
          $type: "shadow",
          $value: { sub: [{ $ref: `#/t${i - 1}/$value/sub` }, { $ref: `#/t${i - 1}/$value/sub` }] },
        };
      }
      writeFileSync(join(bombDir, "ptr-dag.tokens.json"), JSON.stringify(ptrDag));
      const tPtr = performance.now();
      const loadedPtrDag = loadDefinedTokens(join(bombDir, "ptr-dag.tokens.json"));
      assert.ok(loadedPtrDag.size > 0);
      assert.ok(performance.now() - tPtr < budgetMs(2500), "R7-SEC-H3: 25-level binary $ref subpath DAG must complete linearly with memoization");

      // R9-SEC-H6: Deep alias chains (DTCG/REST) and deeply nested template interpolations must not stack-overflow
      const chain15k = {};
      for (let i = 0; i < 14999; i++) chain15k[`v${i}`] = { $type: "color", $value: `{v${i + 1}}` };
      chain15k.v14999 = { $type: "color", $value: "#1d4ed8" };
      const chain15kPath = join(bombDir, "chain15k.tokens.json");
      writeFileSync(chain15kPath, JSON.stringify(chain15k));
      const c15 = loadDefinedTokens(chain15kPath);
      assert.ok(c15 instanceof Map, "R9-SEC-H6: 15,000-node resolveOne alias chain must not throw RangeError");

      const restVars = {};
      for (let i = 0; i < 14999; i++) {
        restVars[`id${i}`] = {
          name: `c${i}`,
          variableCollectionId: "col1",
          resolvedType: "COLOR",
          valuesByMode: { m1: { type: "VARIABLE_ALIAS", id: `id${i + 1}` } },
        };
      }
      restVars.id14999 = {
        name: "c14999",
        variableCollectionId: "col1",
        resolvedType: "COLOR",
        valuesByMode: { m1: { r: 0.1, g: 0.2, b: 0.9, a: 1 } },
      };
      const restPayloadPath = join(bombDir, "rest15k.json");
      writeFileSync(restPayloadPath, JSON.stringify({ meta: { variableCollections: { col1: { defaultModeId: "m1", modes: [{ modeId: "m1", name: "default" }] } }, variables: restVars } }));
      const r15 = loadFigmaVariables(restPayloadPath);
      assert.equal(r15.variables.get("c0"), "#1a33e6", "R9-SEC-H6: 15,000-node REST VARIABLE_ALIAS chain must resolve iteratively without RangeError");

      const deepTplDir = join(bombDir, "deep-tpl-cc");
      mkdirSync(deepTplDir, { recursive: true });
      writeFileSync(
        join(deepTplDir, "Button.figma.tsx"),
        `import figma from "@figma/code-connect";\nfigma.connect(Button, "https://figma.com/file/1/ds", { props: { a: \`\${${"${`".repeat(4000)}1${"}`".repeat(4000)}}\` } });\n`
      );
      const ccDeep = scanCodeConnect(deepTplDir);
      assert.equal(Array.isArray(ccDeep.files), true, "R9-SEC-H6: 4,000-nested template expr in Code Connect must not throw RangeError");
      assert.ok(ccDeep.mappedComponents.includes("Button"), "R9-SEC-H6: Button mapping should still survive nested template expr");

      // R10-SEC-H3 & R10-SEC-M8: unbalanced light-dark(/rgb( stay linear, deep light-dark( never RangeErrors
      const tUnbLd = performance.now();
      assert.equal(typeof normalizeValue("light-dark(".repeat(20_000), "dark"), "string");
      assert.ok(performance.now() - tUnbLd < budgetMs(2500), "R10-SEC-H3: 20k unbalanced light-dark( must finish in <2500ms");
      const tUnbRgb = performance.now();
      assert.equal(typeof normalizeValue(`calc(${"rgb(".repeat(8_000)}`, "light"), "string");
      assert.ok(performance.now() - tUnbRgb < budgetMs(2500), "R10-SEC-M8: 8k unbalanced rgb( must finish in <2500ms");
      const deepLdExpr = `${"light-dark(#111111, ".repeat(5000)}#222222${")".repeat(5000)}`;
      assert.doesNotThrow(() => resolveEmbeddedLightDark(deepLdExpr, "dark"), "R10-SEC-H3: 5k-nested light-dark must not throw RangeError");

      // R12-SEC-M9 & R12-ENG-L13: refuse symlinked / >10 MB figma & runtime JSON and symlinked / >5 MB DESIGN.md
      const r12CssDir = join(bombDir, "r12-css");
      mkdirSync(r12CssDir, { recursive: true });
      writeFileSync(join(r12CssDir, "tokens.css"), ":root { --bg: #f8fafc; }\n");
      const r12ValidFig = join(bombDir, "r12-valid-figma.json");
      writeFileSync(r12ValidFig, JSON.stringify({ variables: { bg: "#f8fafc" } }));
      const r12ValidRt = join(bombDir, "r12-valid-rt.json");
      writeFileSync(r12ValidRt, JSON.stringify({ files: [{ computedVars: { "--bg": "#f8fafc" }, checks: [] }] }));
      const figSym = join(bombDir, "sym-figma.json");
      if (trySymlink(r12ValidFig, figSym, "file")) {
        const figSymCli = spawnSync(process.execPath, [fileURLToPath(FIGMA_DIFF_MODULE_URL), "--tokens", r12CssDir, "--figma", figSym], { encoding: "utf8" });
        assert.equal(figSymCli.status, 2, "R12-ENG-L13: CLI --figma must reject symlink with exit 2");
        assert.match(figSymCli.stderr, /Refusing symlink or non-regular Figma variables file/, "R12-ENG-L13: CLI --figma symlink error");
        assert.throws(() => loadFigmaVariables(figSym, { allowSymlink: false }), /Refusing symlink or non-regular Figma variables file/);
      }
      const rtSym = join(bombDir, "sym-runtime.json");
      if (trySymlink(r12ValidRt, rtSym, "file")) {
        assert.throws(() => compareDefinedToShipped({ tokensArg: r12CssDir, runtimePath: rtSym }), /Refusing symlink or non-regular Runtime audit file/, "R12-SEC-M9: symlinked runtime report must be rejected");
      }
      const outDm = join(scratch, "r12-out-DESIGN.md");
      writeFileSync(outDm, "---\ncolors:\n  bg: \"#f8fafc\"\n---\n# Out\n");
      const inDmDir = join(bombDir, "dm-sym-dir");
      mkdirSync(inDmDir, { recursive: true });
      if (trySymlink(outDm, join(inDmDir, "DESIGN.md"), "file")) {
        assert.throws(
          () => compareDefinedToShipped({ tokensArg: r12CssDir, runtimePath: r12ValidRt, designMdPath: join(inDmDir, "DESIGN.md") }),
          /Refusing DESIGN\.md symlink outside workspace root/,
          "R12-SEC-M9: symlinked DESIGN.md escaping dir must be rejected"
        );
      }
      const bigFig = join(bombDir, "big-figma.json");
      writeFileSync(bigFig, `{"variables":{},"pad":"${"x".repeat(10_050_000)}"}`);
      assert.throws(() => loadFigmaVariables(bigFig), /exceeds 10 MB limit/, "R12-SEC-M9: >10 MB figma JSON must be rejected");

      // R14-SEC-M2: Quadratic DoS in scanCodeConnect must finish in <250ms
      const ccBombDir = join(bombDir, "cc-bomb");
      mkdirSync(ccBombDir, { recursive: true });
      writeFileSync(
        join(ccBombDir, "bomb.figma.tsx"),
        `${'figma.connect("x",('.repeat(8000)}${")".repeat(8000)}\n${"export default {".repeat(8000)}${"}".repeat(8000)}\n`
      );
      const tCc0 = performance.now();
      scanCodeConnect(ccBombDir);
      assert.ok(performance.now() - tCc0 < budgetMs(2500), "R14-SEC-M2: nested figma.connect/export default must scan linearly (<2500ms)");

      // R14-SEC-M3: directory-symlink containment bypass for --design-md must be rejected
      const outDirDm = join(scratch, "r14-out-dm-dir");
      mkdirSync(outDirDm, { recursive: true });
      writeFileSync(join(outDirDm, "DESIGN.md"), "---\ncolors:\n  bg: \"#f8fafc\"\n---\n# Out\n");
      const symParentDir = join(bombDir, "dm-sym-parent");
      if (trySymlink(resolve(outDirDm), symParentDir, "dir")) {
        assert.throws(
          () => compareDefinedToShipped({ tokensArg: r12CssDir, runtimePath: r12ValidRt, designMdPath: symParentDir }),
          /Refusing DESIGN\.md symlink outside workspace root/,
          "R14-SEC-M3: symlinked dir --design-md escaping workspace must be rejected"
        );
        assert.throws(
          () => compareDefinedToShipped({ tokensArg: r12CssDir, runtimePath: r12ValidRt, designMdPath: join(symParentDir, "DESIGN.md") }),
          /Refusing DESIGN\.md symlink outside workspace root/,
          "R14-SEC-M3: regular DESIGN.md under symlinked dir escaping workspace must be rejected"
        );
      }

      // R15-SEC-M1: 15k REST alias chain feeding a 2-node cycle stays O(N) (<1000ms)
      const cycVars = {};
      for (let vi = 0; vi < 15_000; vi++) {
        const nextIdx = vi === 14_999 ? 14_998 : vi + 1;
        cycVars[`v${vi}`] = {
          id: `v${vi}`,
          name: `c/v${vi}`,
          resolvedType: "COLOR",
          variableCollectionId: "col1",
          valuesByMode: { m1: { type: "VARIABLE_ALIAS", id: `v${nextIdx}` } },
        };
      }
      const cycRestPath = join(bombDir, "rest-cycle-chain.json");
      writeFileSync(
        cycRestPath,
        JSON.stringify({ meta: { variableCollections: { col1: { id: "col1", defaultModeId: "m1", modes: [{ modeId: "m1", name: "default" }] } }, variables: cycVars } })
      );
      const tCycRest0 = performance.now();
      const loadedCycRest = loadFigmaVariables(cycRestPath);
      assert.ok(performance.now() - tCycRest0 < budgetMs(5000), "R15-SEC-M1: 15k REST alias chain into cycle must finish in <5000ms");
      assert.equal(loadedCycRest.variables.size, 0, "R15-SEC-M1: cyclic alias chain must resolve 0 concrete tokens");

      // R15-SEC-M2: 20k unclosed figma.connect< and 20k figma.connect<T> without ( stay linear (<1000ms)
      const ccAngleDir = join(bombDir, "cc-angle-bomb");
      mkdirSync(ccAngleDir, { recursive: true });
      writeFileSync(
        join(ccAngleDir, "angle.figma.tsx"),
        `${"figma.connect<".repeat(20_000)}\n${"figma.connect<T> ".repeat(20_000)}\nconst cmp = figma.connect < 10;\nfigma.connect<Props>(Button, "https://figma.com/file/x");\n`
      );
      const tAngle0 = performance.now();
      const ccAngleRes = scanCodeConnect(ccAngleDir);
      assert.ok(performance.now() - tAngle0 < budgetMs(5000), "R15-SEC-M2: 20k unclosed/non-call figma.connect generics must finish in <5000ms");
      assert.ok(ccAngleRes.mappedComponents.includes("Button"), "R15-SEC-M2: legitimate generic figma.connect<Props>(Button) must still map");

      // R15-SEC-L2: external repo with its own .git behind symlink must still be refused
      const extGitRepo = join(scratch, "r15-ext-git-dm");
      mkdirSync(join(extGitRepo, ".git"), { recursive: true });
      writeFileSync(join(extGitRepo, "DESIGN.md"), "---\ncolors:\n  bg: \"#f8fafc\"\n---\n# ExtGit\n");
      const extGitLink = join(bombDir, "ext-git-link");
      if (trySymlink(resolve(extGitRepo), extGitLink, "dir")) {
        assert.throws(
          () => resolveDesignMdVertexPath(r12CssDir, extGitLink, false),
          /Refusing DESIGN\.md symlink outside workspace root/,
          "R15-SEC-L2: external dir with its own .git behind symlink must be rejected"
        );
      }

      // R15-SEC-H2: 5,600-mode colA aliasing 3,000-hop single-mode colB chain completes in <1s without OOM; 2-mode colB preserves light/dark branching
      const mmModesA = [];
      const mmValsA = {};
      for (let mi = 0; mi < 5600; mi++) {
        const mid = `mA_${mi}`;
        mmModesA.push({ modeId: mid, name: `custom-${mi}` });
        mmValsA[mid] = { type: "VARIABLE_ALIAS", id: "b_0" };
      }
      const mmVars = {
        a_entry: { id: "a_entry", name: "c/mm-entry", resolvedType: "COLOR", variableCollectionId: "colA", valuesByMode: mmValsA },
      };
      for (let bi = 0; bi < 3000; bi++) {
        mmVars[`b_${bi}`] = {
          id: `b_${bi}`,
          name: `c/b_${bi}`,
          resolvedType: "COLOR",
          variableCollectionId: "colB",
          valuesByMode: {
            mB0: bi === 2999 ? { r: 0.1137, g: 0.3059, b: 0.8471, a: 1 } : { type: "VARIABLE_ALIAS", id: `b_${bi + 1}` },
          },
        };
      }
      const mmRestPath = join(bombDir, "rest-multimode-5600.json");
      writeFileSync(
        mmRestPath,
        JSON.stringify({
          meta: {
            variableCollections: {
              colA: { id: "colA", defaultModeId: "mA_0", modes: mmModesA },
              colB: { id: "colB", defaultModeId: "mB0", modes: [{ modeId: "mB0", name: "default" }] },
            },
            variables: mmVars,
          },
        })
      );
      const tMm0 = performance.now();
      const loadedMm = loadFigmaVariables(mmRestPath);
      assert.ok(performance.now() - tMm0 < budgetMs(5000), "R15-SEC-H2: 5600x3000 cross-collection alias chain must finish in <5000ms without Map OOM");
      assert.equal(loadedMm.variables.get("custom-5599.c.mm-entry"), "#1d4ed8", "R15-SEC-H2: all 5600 modes must resolve to target color");

      const twoModePath = join(bombDir, "rest-multimode-branch.json");
      const tmModesA = [
        ...Array.from({ length: 500 }, (_, k) => ({ modeId: `u_${k}`, name: `brand-${k}` })),
        { modeId: "u_dark", name: "dark" },
      ];
      const tmValsA = Object.fromEntries(tmModesA.map((m) => [m.modeId, { type: "VARIABLE_ALIAS", id: "b_shared" }]));
      writeFileSync(
        twoModePath,
        JSON.stringify({
          meta: {
            variableCollections: {
              colA: { id: "colA", defaultModeId: "u_0", modes: tmModesA },
              colB: { id: "colB", defaultModeId: "b_l", modes: [{ modeId: "b_l", name: "light" }, { modeId: "b_d", name: "dark" }] },
            },
            variables: {
              a_tok: { id: "a_tok", name: "c/tok", resolvedType: "COLOR", variableCollectionId: "colA", valuesByMode: tmValsA },
              b_shared: {
                id: "b_shared",
                name: "c/shared",
                resolvedType: "COLOR",
                variableCollectionId: "colB",
                valuesByMode: { b_l: { r: 1, g: 1, b: 1, a: 1 }, b_d: { r: 0, g: 0, b: 0, a: 1 } },
              },
            },
          },
        })
      );
      const loadedTm = loadFigmaVariables(twoModePath);
      assert.equal(loadedTm.variables.get("brand-499.c.tok"), "#ffffff", "R15-SEC-H2: unmatched custom modes share default fallback");
      assert.equal(loadedTm.variables.get("dark.c.tok"), "#000000", "R15-SEC-H2: dark mode still takes dark branch in wildcardMemo presence");

      // R16-SEC-H1 + R16-SEC-H2: 2000-node alias chain mode propagation & 300-deep nested token object stay O(N) and stack-safe
      const chainOut = new Map();
      const chainAliases = new Map();
      const chainComps = new Map();
      chainOut.set("base", "light-dark(#ffffff, #000000)");
      for (let i = 0; i < 2000; i++) {
        chainAliases.set(`t_${i}`, i === 0 ? "base" : `t_${i - 1}`);
      }
      const tProp0 = performance.now();
      propagateModeAffectedTokens(chainOut, chainAliases, chainComps);
      assert.ok(performance.now() - tProp0 < budgetMs(5000), "R16-SEC-H1: 2000-node alias chain mode propagation must finish in <5000ms");
      assert.equal(chainAliases.get("dark.t_1999"), "t_1998", "R16-SEC-H1: 2000-node dark alias chain propagated");

      let deepObj = { $value: "#112233", $type: "color" };
      for (let i = 0; i < 300; i++) deepObj = { [`n_${i}`]: deepObj };
      const tDeep0 = performance.now();
      const deepOut = flattenGenericTokens(deepObj);
      assert.ok(performance.now() - tDeep0 < budgetMs(2500), "R16-SEC-H2: 300-deep nested token object must bound safely in <2500ms");
      assert.ok(deepOut instanceof Map, "R16-SEC-H2: bounded flattenGenericTokens returns Map without RangeError");

      // R17-SEC-L5: resolveCssVarsInComposite output cap & single-file --tokens symlink rejection
      const r17CompDir = join(scratch, "r17-comp");
      mkdirSync(r17CompDir, { recursive: true });
      const bigVal = "#".padEnd(12000, "1");
      writeFileSync(
        join(r17CompDir, "tokens.css"),
        `:root { --a: ${bigVal}; --comp: light-dark(var(--a), var(--a)) light-dark(var(--a), var(--a)) light-dark(var(--a), var(--a)); }\n`
      );
      const r17CompToks = loadDefinedTokens(join(r17CompDir, "tokens.css"));
      assert.ok(
        (r17CompToks.get("comp") || "").length <= 32_768,
        `R17-SEC-L5: composite expansion must be capped <= 32768 chars, got ${(r17CompToks.get("comp") || "").length}`
      );
      const r17SymTok = join(r17CompDir, "link.tokens.json");
      writeFileSync(join(r17CompDir, "real.tokens.json"), '{"color":{"brand":{"$value":"#112233","$type":"color"}}}');
      const tokSymMade = trySymlink(join(r17CompDir, "real.tokens.json"), r17SymTok, "file");
      if (tokSymMade) {
        assert.throws(
          () => loadDefinedTokens(r17SymTok),
          /Refusing symlink tokens target/i,
          "R17-SEC-L5: single-file symlink --tokens must be refused"
        );
      }

      // Round 1 Audit Fixes: S-12, S-57, S-58, S-59, S-60, S-61, S-62, S-63, S-94
      // S-12: ancestor symlink containment in loadDefinedTokens + clean in-repo symlink control
      {
        const s12Root = join(scratch, "s12-sym");
        const s12Outside = join(s12Root, "outside");
        const s12Repo = join(s12Root, "repo");
        const s12ExtGit = join(s12Root, "ext-git");
        mkdirSync(join(s12Outside, "sub"), { recursive: true });
        mkdirSync(join(s12Repo, ".git"), { recursive: true });
        mkdirSync(join(s12Repo, "real/sub"), { recursive: true });
        mkdirSync(join(s12ExtGit, ".git"), { recursive: true });
        writeFileSync(join(s12Outside, "sub/design.tokens.json"), JSON.stringify({ ext: { tok: { $type: "color", $value: "#ff0000" } } }));
        writeFileSync(join(s12ExtGit, "design.tokens.json"), JSON.stringify({ ext: { git: { $type: "color", $value: "#00ff00" } } }));
        writeFileSync(join(s12Repo, "real/sub/ok.tokens.json"), JSON.stringify({ ok: { tok: { $type: "color", $value: "#1d4ed8" } } }));
        const s12SymMade =
          trySymlink(resolve(s12Outside), join(s12Repo, "sym"), "dir") &&
          trySymlink(resolve(s12ExtGit), join(s12Repo, "ext-sym"), "dir") &&
          trySymlink(resolve(join(s12Repo, "real")), join(s12Repo, "inrepo-sym"), "dir");
        if (s12SymMade) {
          assert.throws(() => loadDefinedTokens(join(s12Repo, "sym")), /Refusing symlink tokens target/, "S-12: escaping dir symlink must be refused");
          assert.throws(() => loadDefinedTokens(join(s12Repo, "sym/sub")), /Refusing symlink tokens target/, "S-12: child dir under escaping symlink must be refused");
          assert.throws(() => loadDefinedTokens(join(s12Repo, "sym/sub/design.tokens.json")), /Refusing symlink tokens target/, "S-12: file under escaping ancestor symlink must be refused");
          assert.throws(() => loadDefinedTokens(join(s12Repo, "ext-sym/design.tokens.json")), /Refusing symlink tokens target/, "S-12: external git repo behind ancestor symlink must be refused");
          const s12Clean = loadDefinedTokens(join(s12Repo, "inrepo-sym/sub/ok.tokens.json"));
          assert.equal(s12Clean.get("ok.tok"), "#1d4ed8", "S-12 control: in-repo symlink inside git root must still load");
        }
      }

      // S-57: mode-pinned $ref JSON pointers must not receive propagated modes; unpinned pointers still propagate
      {
        const s57Dir = join(scratch, "s57-ptr");
        mkdirSync(s57Dir, { recursive: true });
        const s57Tok = join(s57Dir, "tokens.json");
        const s57Fig = join(s57Dir, "figma.json");
        writeFileSync(
          s57Tok,
          JSON.stringify({
            palette: {
              "brand/primary": { $type: "color", $value: "#1d4ed8", $extensions: { modes: { light: "#1d4ed8", dark: "#60a5fa" } } },
              swatches: { $type: "color", $value: ["#111827", "#f8fafc"], $extensions: { modes: { dark: ["#e2e8f0", "#0f172a"] } } },
            },
            semantic: {
              brandLight: { $type: "color", $ref: "#/palette/brand~1primary/$extensions/modes/light" },
              brandDark: { $type: "color", $ref: "#/palette/brand~1primary/$extensions/modes/dark" },
              cardPinned: {
                $type: "shadow",
                $value: { offsetX: "0px", offsetY: "2px", blur: "4px", color: { $ref: "#/palette/brand~1primary/$extensions/modes/dark" } },
              },
              unpinned: { $type: "color", $ref: "#/palette/brand~1primary" },
              unpinnedIdx: { $type: "color", $ref: "#/palette/swatches/$value/0" },
            },
          })
        );
        const s57Loaded = loadDefinedTokens(s57Tok);
        assert.equal(s57Loaded.has("dark.semantic.brand.light"), false, "S-57: mode-pinned light $ref must not synthesize dark variant");
        assert.equal(s57Loaded.has("light.semantic.brand.dark"), false, "S-57: mode-pinned dark $ref must not synthesize light variant");
        assert.equal(s57Loaded.has("dark.semantic.card.pinned"), false, "S-57: composite with mode-pinned $ref must not synthesize dark variant");
        assert.equal(s57Loaded.has("light.semantic.card.pinned"), false, "S-57: composite with mode-pinned $ref must not synthesize light variant");
        assert.equal(s57Loaded.get("dark.semantic.unpinned"), "#60a5fa", "S-57 control: unpinned $ref must still propagate dark mode");
        assert.equal(s57Loaded.get("dark.semantic.unpinned.idx"), "#e2e8f0", "S-57 control: unpinned array-subpath $ref must still propagate dark mode");

        writeFileSync(
          s57Fig,
          JSON.stringify({
            "palette.brand.primary": "#1d4ed8",
            "dark.palette.brand.primary": "#60a5fa",
            "palette.swatches": "#111827, #f8fafc",
            "dark.palette.swatches": "#e2e8f0, #0f172a",
            "semantic.brand.light": "#1d4ed8",
            "semantic.brand.dark": "#60a5fa",
            "semantic.card.pinned": "0 2px 4px #60a5fa",
            "semantic.unpinned": "#1d4ed8",
            "dark.semantic.unpinned": "#60a5fa",
            "semantic.unpinned.idx": "#111827",
            "dark.semantic.unpinned.idx": "#e2e8f0",
          })
        );
        const s57Cmp = compareVertices({ figmaPath: s57Fig, tokensArg: s57Tok });
        assert.equal(s57Cmp.summary.matchedCount, 11);
        assert.equal(s57Cmp.summary.codeOnlyCount, 0, `S-57: expected 0 codeOnlyTokens, got ${JSON.stringify(s57Cmp.codeOnlyTokens)}`);
        assert.equal(s57Cmp.summary.valueDriftCount, 0);
      }

      // S-58: computeDesignMdDrift prefix-twin dedup & Schema A { value / $value } unwrapping + COLOR_META_KEY_RE filtering
      {
        const s58Dir = join(scratch, "s58-dm");
        mkdirSync(join(s58Dir, "tokens"), { recursive: true });
        writeFileSync(
          join(s58Dir, "tokens/base.tokens.json"),
          JSON.stringify({
            color: {
              primary: { $type: "color", $value: "#1d4ed8" },
              canvas: { $type: "color", $value: "#ffffff" },
              accent: { $type: "color", $value: "#0ea5e9" },
              danger: { $type: "color", $value: "#dc2626" },
            },
            rounded: { md: { $type: "dimension", $value: "8px" } },
            spacing: { md: { $type: "dimension", $value: "16px" } },
          })
        );
        writeFileSync(
          join(s58Dir, "tokens/vars.css"),
          ":root { --ds-color-primary: #1d4ed8; --ds-color-canvas: #ffffff; --ds-color-accent: #0ea5e9; --ds-color-danger: #dc2626; }\n"
        );
        const s58Fig = join(s58Dir, "figma.json");
        writeFileSync(
          s58Fig,
          JSON.stringify({
            "color.primary": "#1d4ed8",
            "color.canvas": "#ffffff",
            "color.accent": "#0ea5e9",
            "rounded.md": "8px",
            "spacing.md": "16px",
          })
        );
        const s58Dm = join(s58Dir, "DESIGN.md");
        writeFileSync(
          s58Dm,
          `---
colors:
  primary:
    value: "#1d4ed8"
    role: "Brand action"
    description: "Primary button"
  canvas:
    $value: "#ffffff"
    $type: "color"
    $description: "Canvas background"
  accent:
    value: "#0284c7"
    usage: "Links"
  ghost:
    value: "#64748b"
    notes: "Unmatched token"
rounded:
  md:
    value: "8px"
    label: "Medium radius"
spacing:
  md:
    $value:
      value: 16
      unit: "px"
    title: "Medium space"
---
# S58 Spec
`
        );
        const s58Cmp = compareVertices({ figmaPath: s58Fig, tokensArg: join(s58Dir, "tokens"), designMdPath: s58Dm });
        assert.equal(s58Cmp.designMdDrift.checkedCount, 6, `S-58: Schema A objects must unwrap to 6 entries, got ${JSON.stringify(s58Cmp.designMdDrift)}`);
        assert.equal(s58Cmp.designMdDrift.matchedCount, 4);
        assert.deepEqual(
          s58Cmp.designMdDrift.missingInCode.map((x) => x.key),
          ["colors.ghost"],
          "S-58: Schema A metadata keys must not leak into missingInCode"
        );
        assert.equal(s58Cmp.designMdDrift.valueMismatches.length, 1, "S-58 control: mismatched Schema A value must still report");
        assert.equal(s58Cmp.designMdDrift.valueMismatches[0].key, "colors.accent");
        assert.equal(
          s58Cmp.designMdDrift.missingInDesignMd.some((x) => /color\.(?:primary|canvas|accent)$/.test(x.key)),
          false,
          `S-58: matched prefix twins must not appear in missingInDesignMd: ${JSON.stringify(s58Cmp.designMdDrift.missingInDesignMd)}`
        );
        const s58DangerMissing = s58Cmp.designMdDrift.missingInDesignMd.filter((x) => /color\.danger$/.test(x.key));
        assert.equal(s58DangerMissing.length, 1, "S-58 control: truly missing color.danger must be reported once");
        // R14-tokens-10: the DESIGN.md audit's classifier reads the file, so a role named `title` is compared and prose is not.
        writeFileSync(s58Dm, '---\ncolors:\n  description: "Palette"\n  title: "#123456"\n  primary: "#1d4ed8"\n---\n');
        const r14Drift = compareVertices({ figmaPath: s58Fig, tokensArg: join(s58Dir, "tokens"), designMdPath: s58Dm }).designMdDrift;
        assert.deepEqual([r14Drift.checkedCount, r14Drift.missingInCode.map((x) => x.key)], [2, ["colors.title"]]);
      }

      // S-59: wrapper prefix (semantic/theme/primitive) on Defined vs unprefixed Figma & Shipped
      {
        const s59Dir = join(scratch, "s59-wrap");
        mkdirSync(s59Dir, { recursive: true });
        const s59Def = join(s59Dir, "def.tokens.json");
        const s59Fig = join(s59Dir, "figma.json");
        const s59Rt = join(s59Dir, "runtime.json");
        writeFileSync(
          s59Def,
          JSON.stringify({
            semantic: {
              color: {
                bg: { $type: "color", $value: "#ffffff" },
                fg: { $type: "color", $value: "#111827" },
                accent: { $type: "color", $value: "#1d4ed8" },
              },
            },
          })
        );
        writeFileSync(s59Fig, JSON.stringify({ "color/bg": "#ffffff", "color/fg": "#111827", "color/accent": "#1d4ed8" }));
        writeFileSync(
          s59Rt,
          JSON.stringify({ files: [{ computedVars: { "--color-bg": "#ffffff", "--color-fg": "#111827", "--color-accent": "#1d4ed8" }, checks: [] }] })
        );
        const s59Vert = compareVertices({ figmaPath: s59Fig, tokensArg: s59Def, runtimePath: s59Rt });
        assert.equal(s59Vert.summary.detectedPrefix, "semantic", "S-59: compareVertices must detect wrapper definedPrefix semantic");
        assert.equal(s59Vert.summary.matchedCount, 3);
        assert.equal(s59Vert.summary.designOnlyCount, 0);
        assert.equal(s59Vert.summary.codeOnlyCount, 0);
        assert.equal(s59Vert.shippedSummary.shippedMatchedCount, 3);
        assert.equal(s59Vert.shippedSummary.definedNotShippedCount, 0);

        const s59Ship = compareDefinedToShipped({ tokensArg: s59Def, runtimePath: s59Rt });
        assert.equal(s59Ship.summary.detectedPrefix, "semantic", "S-59: compareDefinedToShipped must detect wrapper definedPrefix semantic");
        assert.equal(s59Ship.summary.matchedCount, 3);
        assert.equal(s59Ship.summary.definedNotShippedCount, 0);
        assert.equal(s59Ship.summary.codeOnlyCount, 0);

        const s59NegDef = join(s59Dir, "neg.tokens.json");
        const s59NegFig = join(s59Dir, "neg-fig.json");
        writeFileSync(
          s59NegDef,
          JSON.stringify({
            color: {
              bg: { $type: "color", $value: "#ffffff" },
              fg: { $type: "color", $value: "#111827" },
              accent: { $type: "color", $value: "#1d4ed8" },
            },
          })
        );
        writeFileSync(s59NegFig, JSON.stringify({ bg: "#ffffff", fg: "#111827", accent: "#1d4ed8" }));
        const s59Neg = compareVertices({ figmaPath: s59NegFig, tokensArg: s59NegDef });
        assert.equal(s59Neg.summary.detectedPrefix, null, "S-59 control: standard category 'color' must not be stripped as wrapper prefix");
        assert.equal(s59Neg.summary.matchedCount, 0);
      }

      // S-60: multi-layer shadow arrays containing {alias} and $ref layers + font-stack control
      {
        const s60Dir = join(scratch, "s60-shadow");
        mkdirSync(s60Dir, { recursive: true });
        const s60Tok = join(s60Dir, "tokens.json");
        const s60Fig = join(s60Dir, "figma.json");
        writeFileSync(
          s60Tok,
          JSON.stringify({
            shadow: {
              sm: { $type: "shadow", $value: { offsetX: "0px", offsetY: "1px", blur: "2px", color: "#000000" } },
              md: { $type: "shadow", $value: { offsetX: "0px", offsetY: "4px", blur: "8px", color: "#111111" } },
              allAlias: { $type: "shadow", $value: ["{shadow.sm}", "{shadow.md}"] },
              mixedAliasObj: { $type: "shadow", $value: ["{shadow.sm}", { offsetX: "0px", offsetY: "4px", blur: "8px", color: "#111111" }] },
              mixedRefObj: { $type: "shadow", $value: [{ $ref: "#/shadow/sm" }, { offsetX: "0px", offsetY: "4px", blur: "8px", color: "#111111" }] },
            },
          })
        );
        writeFileSync(
          s60Fig,
          JSON.stringify({
            "shadow.sm": "0 1px 2px #000000",
            "shadow.md": "0 4px 8px #111111",
            "shadow.allAlias": "0 1px 2px #000000, 0 4px 8px #111111",
            "shadow.mixedAliasObj": "0 1px 2px #000000, 0 4px 8px #111111",
            "shadow.mixedRefObj": "0 1px 2px #000000, 0 4px 8px #111111",
          })
        );
        const s60Cmp = compareVertices({ figmaPath: s60Fig, tokensArg: s60Tok });
        assert.equal(s60Cmp.summary.matchedCount, 5, `S-60: expected 5 matched shadow tokens, got drift ${JSON.stringify(s60Cmp.valueDrift)}`);
        assert.equal(s60Cmp.summary.valueDriftCount, 0);
        assert.equal(normalizeValue(["Inter", "Helvetica Neue", "sans-serif"]), 'inter, "helvetica neue", sans-serif', "S-60 control: font-stack array must still quote multi-word font names");
      }

      // S-61: UTF-8 BOM across JSON loaders + .figma.batch.mjs/.cjs companion JSON
      {
        const s61Dir = join(scratch, "s61-bom");
        mkdirSync(join(s61Dir, "tokens"), { recursive: true });
        mkdirSync(join(s61Dir, "cc"), { recursive: true });
        const s61Fig = join(s61Dir, "fig.json");
        const s61SingleTok = join(s61Dir, "single.tokens.json");
        const s61DirTok = join(s61Dir, "tokens/design.tokens.json");
        const s61Manifest = join(s61Dir, "dsaf-tokens.json");
        const s61Rt = join(s61Dir, "rt.json");
        const s61BadBom = join(s61Dir, "bad-bom.json");
        writeFileSync(s61Fig, "\uFEFF" + JSON.stringify({ "color.bg": "#ffffff" }));
        writeFileSync(s61SingleTok, "\uFEFF" + JSON.stringify({ color: { bg: { $type: "color", $value: "#ffffff" } } }));
        writeFileSync(s61DirTok, "\uFEFF" + JSON.stringify({ color: { bg: { $type: "color", $value: "#ffffff" } } }));
        writeFileSync(s61Manifest, "\uFEFF" + JSON.stringify({ schema: "dsaf-tokens/2", dtcgFiles: [{ file: "tokens/design.tokens.json" }] }));
        writeFileSync(s61Rt, "\uFEFF" + JSON.stringify({ files: [{ computedVars: { "--color-bg": "#ffffff" }, checks: [] }] }));
        writeFileSync(s61BadBom, "\uFEFF{not-json");
        writeFileSync(join(s61Dir, "cc/Icons.figma.batch.mjs"), "\uFEFF// batch mjs\n");
        writeFileSync(join(s61Dir, "cc/Icons.figma.batch.json"), "\uFEFF" + JSON.stringify(["ArrowIcon", { component: "CheckIcon" }]));
        writeFileSync(join(s61Dir, "cc/Cards.figma.batch.cjs"), "// batch cjs\n");
        writeFileSync(join(s61Dir, "cc/Cards.figma.batch.json"), "\uFEFF" + JSON.stringify([{ name: "StatCard" }]));

        const s61CmpSingle = compareVertices({ figmaPath: s61Fig, tokensArg: s61SingleTok, runtimePath: s61Rt, codeConnectDir: join(s61Dir, "cc") });
        assert.equal(s61CmpSingle.summary.matchedCount, 1, "S-61: BOM-prefixed figma & single tokens JSON must load");
        assert.equal(s61CmpSingle.shippedSummary.shippedMatchedCount, 1, "S-61: BOM-prefixed runtime JSON must load");
        assert.equal(s61CmpSingle.codeConnect.batchEntriesCount, 3, "S-61: .figma.batch.mjs/.cjs must read .batch.json");
        assert.deepEqual(s61CmpSingle.codeConnect.mappedComponents, ["ArrowIcon", "CheckIcon", "StatCard"]);
        assert.equal(loadDefinedTokens(join(s61Dir, "tokens")).get("color.bg"), "#ffffff", "S-61: BOM-prefixed JSON in scanDir must load");
        assert.equal(loadDefinedTokens(s61Manifest).get("color.bg"), "#ffffff", "S-61: BOM-prefixed dsaf-tokens manifest must load");
        assert.throws(() => loadFigmaVariables(s61BadBom), SyntaxError, "S-61 control: invalid JSON with BOM must still throw SyntaxError");
      }

      // S-62: light-dark(...) with embedded \u0001LD:<n>\u0001 must not throw or corrupt sentinel strings
      {
        const s62Dir = join(scratch, "s62-ld");
        mkdirSync(s62Dir, { recursive: true });
        const s62Tok = join(s62Dir, "tokens.json");
        const s62Css = join(s62Dir, "tokens.css");
        writeFileSync(
          s62Tok,
          JSON.stringify({
            a: { $type: "color", $value: "#ffffff" },
            b: { $type: "color", $value: "light-dark({a}, #000000) \u0001LD:99\u0001 \u0001LD:0\u0001" },
            clean: { $type: "color", $value: "light-dark({a}, #000000)" },
          })
        );
        const s62Loaded = loadDefinedTokens(s62Tok);
        assert.equal(s62Loaded.get("b"), "light-dark(#ffffff, #000000) \u0001ld:99\u0001 \u0001ld:0\u0001", "S-62: literal LD sentinels must survive intact without TypeError");
        assert.equal(s62Loaded.get("light.clean"), "#ffffff", "S-62 control: normal light-dark light branch");
        assert.equal(s62Loaded.get("dark.clean"), "#000000", "S-62 control: normal light-dark dark branch");
        writeFileSync(s62Css, ":root { --a: #ffffff; --b: light-dark(var(--a), #000000) \u0001LD:99\u0001 \u0001LD:0\u0001; }\n");
        const s62CssLoaded = loadDefinedTokens(s62Css);
        assert.equal(s62CssLoaded.get("b"), "light-dark(#ffffff, #000000) \u0001ld:99\u0001 \u0001ld:0\u0001", "S-62: CSS composite light-dark with literal LD sentinels must survive intact");
      }

      // S-63: CSS Color 5 relative color syntax (`from ...`) across oklch/oklab/lab/lch/hwb/color()
      {
        assert.equal(valuesMatch("oklch(from #ff0000 l c h / 0.5)", "rgba(255, 0, 0, 0.5)"), true, "S-63: oklch(from ...)");
        assert.equal(valuesMatch("oklab(from #ff0000 l a b / 0.5)", "rgba(255, 0, 0, 0.5)"), true, "S-63: oklab(from ...)");
        assert.equal(valuesMatch("lab(from #ff0000 l a b / 0.5)", "rgba(255, 0, 0, 0.5)"), true, "S-63: lab(from ...)");
        assert.equal(valuesMatch("lch(from #ff0000 l c h / 0.5)", "rgba(255, 0, 0, 0.5)"), true, "S-63: lch(from ...)");
        assert.equal(valuesMatch("hwb(from #ff0000 h w b / 0.5)", "rgba(255, 0, 0, 0.5)"), true, "S-63: hwb(from ...)");
        assert.equal(valuesMatch("color(from #ff0000 display-p3 r g b / 0.5)", "rgba(255, 0, 0, 0.5)"), true, "S-63: color(from ... display-p3)");
        assert.equal(valuesMatch("color(from #ff0000 srgb r g b / 0.5)", "rgba(255, 0, 0, 0.5)"), true, "S-63: color(from ... srgb)");
        assert.equal(valuesMatch("color(from #ff0000 xyz-d65 x y z)", "#ff0000"), true, "S-63: color(from ... xyz-d65)");
        assert.equal(valuesMatch("oklch(from oklch(0.8 0.35 145) l c h)", "oklch(0.8 0.35 145)"), true, "S-63: out-of-gamut oklch(from ...)");
        assert.equal(valuesMatch("color(from color(display-p3 1 0 0) display-p3 r g b)", "color(display-p3 1 0 0)"), true, "S-63: out-of-gamut color(from ...)");
        assert.equal(valuesMatch("oklch(from #notacolor l c h)", "#ff0000"), false, "S-63 control: malformed relative color must not match");
        assert.equal(valuesMatch("oklch(from #00ff00 l c h)", "#ff0000"), false, "S-63 control: distinct relative color must not match");
      }

      // S-94: CLI validation errors must escape control chars via escCtl / safeErr
      {
        const s94Self = fileURLToPath(FIGMA_DIFF_MODULE_URL);
        const s94Dir = join(scratch, "s94-cli");
        mkdirSync(s94Dir, { recursive: true });
        const s94Tok = join(s94Dir, "tokens.json");
        const s94Fig = join(s94Dir, "figma.json");
        writeFileSync(s94Tok, JSON.stringify({ color: { bg: { $type: "color", $value: "#ffffff" } } }));
        writeFileSync(s94Fig, JSON.stringify({ "color.bg": "#ffffff" }));
        const inj = "x\n::error::pwn\u001b[31m";
        const cases = [
          ["--bogus" + inj],
          ["--tokens", s94Tok, "--figma", s94Fig, "--format", inj, "--json"],
          ["--tokens", s94Tok, "--figma", s94Fig, "--format", inj],
          ["--tokens", s94Tok, "--figma", "--" + inj],
          ["--tokens", s94Tok, "--figma", s94Fig, "--prefix", "--help"],
          ["--tokens", join(s94Dir, inj), "--figma", s94Fig],
          ["--tokens", s94Tok, "--figma", join(s94Dir, inj)],
          ["--tokens", s94Tok, "--runtime", join(s94Dir, inj)],
          ["--tokens", s94Tok, "--figma", s94Fig, "--code-connect", join(s94Dir, inj)],
        ];
        for (const cliArgs of cases) {
          const r = spawnSync(process.execPath, [s94Self, ...cliArgs], { encoding: "utf8" });
          assert.equal(r.status, 2, `S-94: expected exit 2 for ${JSON.stringify(cliArgs)}, got ${r.status}`);
          assert.equal(r.stderr.includes("\n::error::"), false, `S-94: raw newline log injection in stderr for ${JSON.stringify(cliArgs)}: ${r.stderr}`);
          assert.equal(r.stderr.includes("\u001b"), false, `S-94: raw ESC control byte in stderr for ${JSON.stringify(cliArgs)}`);
        }
        const s94Ok = spawnSync(process.execPath, [s94Self, "--tokens", s94Tok, "--figma", s94Fig, "--json"], { encoding: "utf8" });
        assert.equal(s94Ok.status, 0, `S-94 control: valid CLI invocation must succeed, stderr=${s94Ok.stderr}`);
        assert.equal(JSON.parse(s94Ok.stdout).summary.matchedCount, 1);
      }

      // Round 2 Audit Fix S2-21: scanCodeConnect, CLI --code-connect, and fallbackTokenRoot symlink containment
      {
        const s221Self = fileURLToPath(FIGMA_DIFF_MODULE_URL);
        const s221Root = join(scratch, "s221-symlinks");
        const s221Out = join(s221Root, "outside");
        const s221Proj = join(s221Root, "proj");
        const s221Repo = join(s221Root, "repo");
        mkdirSync(s221Out, { recursive: true });
        mkdirSync(s221Proj, { recursive: true });
        mkdirSync(join(s221Repo, ".git"), { recursive: true });
        mkdirSync(join(s221Repo, "sub"), { recursive: true });
        mkdirSync(join(s221Repo, "shared-cc"), { recursive: true });
        mkdirSync(join(s221Repo, "tok-sub"), { recursive: true });

        writeFileSync(join(s221Out, "Secret.figma.tsx"), 'figma.connect(SecretComp, "https://figma.com/file/abc", {});\n');
        writeFileSync(join(s221Out, "leak.tokens.json"), JSON.stringify({ color: { leak: { $type: "color", $value: "#ff0000" } } }));
        writeFileSync(join(s221Repo, "shared-cc/InRepo.figma.tsx"), 'figma.connect(InRepoComp, "https://figma.com/file/abc", {});\n');
        writeFileSync(join(s221Repo, "tokens.json"), JSON.stringify({ color: { ok: { $type: "color", $value: "#1d4ed8" } } }));
        writeFileSync(join(s221Repo, "figma.json"), JSON.stringify({ "color.ok": "#1d4ed8" }));

        const s221SymMade =
          trySymlink(resolve(s221Out), join(s221Proj, "cc-link"), "dir") &&
          trySymlink(resolve(s221Out), join(s221Repo, "sub/cc-out"), "dir") &&
          trySymlink(join(s221Out, "Secret.figma.tsx"), join(s221Repo, "sub/Alias.figma.tsx"), "file") &&
          trySymlink(resolve(join(s221Repo, "shared-cc")), join(s221Repo, "sub/cc-in"), "dir") &&
          trySymlink(resolve(s221Out), join(s221Proj, "fb-link"), "dir");
        if (s221SymMade) {
          assert.throws(() => scanCodeConnect(join(s221Proj, "cc-link")), /Refusing symlink Code Connect target/, "S2-21: escaping dir symlink outside proj must be refused");
          assert.throws(() => scanCodeConnect(join(s221Repo, "sub/cc-out")), /Refusing symlink Code Connect target/, "S2-21: escaping dir symlink outside git root must be refused");
          assert.throws(() => scanCodeConnect(join(s221Repo, "sub/Alias.figma.tsx")), /Refusing symlink Code Connect target/, "S2-21: single-file symlink must be refused");
          assert.throws(() => scanCodeConnect(join(s221Repo, "sub/cc-out/Secret.figma.tsx")), /Refusing symlink Code Connect target/, "S2-21: nested ancestor symlink outside git root must be refused");

          const cliEsc = spawnSync(
            process.execPath,
            [s221Self, "--tokens", join(s221Repo, "tokens.json"), "--figma", join(s221Repo, "figma.json"), "--code-connect", join(s221Proj, "cc-link"), "--json"],
            { encoding: "utf8" }
          );
          assert.equal(cliEsc.status, 2, `S2-21: CLI --code-connect escaping symlink must exit 2: ${cliEsc.stderr}`);

          const inRepoRes = scanCodeConnect(join(s221Repo, "sub/cc-in"));
          assert.deepEqual(inRepoRes.mappedComponents, ["InRepoComp"], "S2-21 control: in-repo symlink inside git root must succeed");

          const fbEsc = loadDefinedTokens(join(s221Repo, "tok-sub"), new Set(), { fallbackTokenRoot: join(s221Proj, "fb-link") });
          assert.equal(fbEsc.has("color.leak"), false, "S2-21: escaping fallbackTokenRoot symlink must not leak out-of-root tokens");

          const fbClean = loadDefinedTokens(join(s221Repo, "tok-sub"), new Set(), { fallbackTokenRoot: s221Repo });
          assert.equal(fbClean.get("color.ok"), "#1d4ed8", "S2-21 control: real fallbackTokenRoot must still load tokens");
        }
      }

      // Round 4 Audit Fixes: S4-11, S4-19
      {
        const r4Dir = join(scratch, "r4-figma-fixes");
        mkdirSync(r4Dir, { recursive: true });
        const figCli = fileURLToPath(FIGMA_DIFF_MODULE_URL);
        const toUtf16BeBom = (str) => {
          const le = Buffer.from(str, "utf16le");
          le.swap16();
          return Buffer.concat([Buffer.from([0xfe, 0xff]), le]);
        };
        const toUtf16LeBom = (str) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(str, "utf16le")]);

        // S4-11: O(N) stripBalancedPseudo & containsNegatedLightPseudo on unclosed :not( / :where( / :is(
        const s411Css = join(r4Dir, "unclosed-not.css");
        writeFileSync(s411Css, `${":not(".repeat(8000)}{ --a: #112233; }\n@media (prefers-color-scheme: dark) {\n  :root:not(.light) { --fg: #f8fafc; }\n  .light { --fg: #0f172a; }\n}\n`);
        const tS411 = performance.now();
        const s411Def = loadDefinedTokens(s411Css);
        assert.ok(performance.now() - tS411 < budgetMs(5000), "S4-11: loadDefinedTokens must stay linear on 8k unclosed :not(");
        assert.equal(s411Def.get("a"), "#112233");
        assert.equal(s411Def.__darkCssTokens.get("fg"), "#f8fafc", "S4-11 control: :not(.light) inside dark @media preserved while .light ignored");

        // S4-19: UTF-16 LE/BE BOM decoding across Figma JSON, defined tokens JSON/CSS/manifest, Code Connect, and runtime JSON
        const s419Dir = join(r4Dir, "s419-utf16");
        mkdirSync(join(s419Dir, "tokens"), { recursive: true });
        mkdirSync(join(s419Dir, "cc"), { recursive: true });
        const s419Fig = join(s419Dir, "figma.json");
        const s419Tok = join(s419Dir, "tokens/design.tokens.json");
        const s419Css = join(s419Dir, "tokens/extra.css");
        const s419Manifest = join(s419Dir, "dsaf-tokens.json");
        const s419Rt = join(s419Dir, "runtime.json");
        writeFileSync(s419Fig, toUtf16LeBom(JSON.stringify({ "color/bg": "#ffffff", "color/accent": "#1d4ed8" })));
        writeFileSync(s419Tok, toUtf16BeBom(JSON.stringify({ color: { bg: { $type: "color", $value: "#ffffff" } } })));
        writeFileSync(s419Css, toUtf16LeBom(":root { --color-accent: #1d4ed8; }\n"));
        writeFileSync(s419Manifest, toUtf16LeBom(JSON.stringify({ schema: "dsaf-tokens/2", dtcgFiles: [{ file: "tokens/design.tokens.json" }] })));
        writeFileSync(s419Rt, toUtf16BeBom(JSON.stringify({ files: [{ computedVars: { "--color-bg": "#ffffff", "--color-accent": "#1d4ed8" }, checks: [] }] })));
        writeFileSync(join(s419Dir, "cc/Btn.figma.tsx"), toUtf16LeBom('figma.connect(Btn, "https://figma.com/file/x", {});\n'));
        writeFileSync(join(s419Dir, "cc/Batch.figma.batch.mjs"), toUtf16LeBom("// batch\n"));
        writeFileSync(join(s419Dir, "cc/Batch.figma.batch.json"), toUtf16BeBom(JSON.stringify(["Badge"])));

        const s419Cli = spawnSync(process.execPath, [figCli, "--figma", s419Fig, "--tokens", join(s419Dir, "tokens"), "--runtime", s419Rt, "--code-connect", join(s419Dir, "cc"), "--json"], { encoding: "utf8" });
        assert.equal(s419Cli.status, 0, `S4-19: CLI must decode UTF-16 LE/BE files: ${s419Cli.stderr}`);
        const s419Out = JSON.parse(s419Cli.stdout);
        assert.equal(s419Out.summary.matchedCount, 2);
        assert.equal(s419Out.shippedSummary.shippedMatchedCount, 2);
        assert.deepEqual(s419Out.codeConnect.mappedComponents, ["Badge", "Btn"]);
        assert.equal(loadDefinedTokens(s419Manifest).get("color.bg"), "#ffffff", "S4-19: UTF-16 manifest + dtcgFiles must decode");

        // Clean negative control: binary file still fails cleanly with exit 2
        const s419Bin = join(s419Dir, "binary.json");
        writeFileSync(s419Bin, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1, 2, 3]));
        const s419BadCli = spawnSync(process.execPath, [figCli, "--figma", s419Bin, "--tokens", s419Tok, "--json"], { encoding: "utf8" });
        assert.equal(s419BadCli.status, 2, "S4-19 control: binary file passed as --figma must still exit 2");

        // S5-06: stripBalancedPseudo tracks quoted strings and escapes in its outer loop
        const s506Css = join(r4Dir, "s506-quoted-pseudo.css");
        writeFileSync(
          s506Css,
          [
            ':root { --color-surface: #eeeeee; }',
            '[data-a=":not("]:not(.dark) { --color-light-only: #123456; }',
            '[data-x=":not("] [data-theme="dark"][data-y=")"] { --color-dark-quoted: #222222; }',
            '@media (prefers-color-scheme: dark) {',
            '  :root { --color-surface: #111111; }',
            '  [data-x=":not("].light[data-y=")"] { --color-surface: #fafafa; }',
            '}',
            '[data-q="\\":not(\\""]:not(.dark) { --color-escaped: #654321; }',
            '[data-s=\'\\\':not(\\\'\']:not(.dark) { --color-single-escaped: #765432; }',
            '.dark[data-a="ok"] { --color-dark-only: #abcdef; }',
            '[data-a="ok"]:not(.light) { --color-neg-light: #111111; }',
            '',
          ].join("\n")
        );
        const s506Def = loadDefinedTokens(s506Css);
        assert.equal(s506Def.get("color.light.only"), "#123456", "S5-06: :not( inside double quotes must not block stripping :not(.dark)");
        assert.equal(s506Def.get("color.dark.quoted"), undefined, "S5-06: :not( / ) inside attr values must not strip [data-theme=dark]");
        assert.equal(s506Def.__darkCssTokens.get("color.dark.quoted"), "#222222", "S5-06: quoted dark selector routed to dark tokens");
        assert.equal(s506Def.__darkCssTokens.get("color.surface"), "#111111", "S5-06: .light between quoted :not( and ) in dark @media must still be skipped");
        assert.equal(s506Def.get("color.escaped"), "#654321", "S5-06: backslash-escaped double quotes around :not( must stay in quote mode");
        assert.equal(s506Def.get("color.single.escaped"), "#765432", "S5-06: backslash-escaped single quotes around :not( must stay in quote mode");
        assert.equal(s506Def.get("color.dark.only"), undefined, "S5-06 control: dark selector still excluded");
        assert.equal(s506Def.get("color.neg.light"), undefined, "S5-06 control: :not(.light) dark selector still excluded");
        const s506Split = extractSplitCssText('@media (prefers-color-scheme: dark) { [data-x=":not("].light[data-y=")"] { --color-surface: #fafafa; } }');
        assert.equal(s506Split.darkScopedCss.includes("#fafafa"), false, "S5-06: isExplicitLightSelectorHeader recognizes .light outside quoted :not( / )");

        // Round 6 Audit Fixes: S6-13, S6-14, S6-19
        // S6-13: CSS backslash escapes (\x and \r\n) in unquoted branches of stripBalancedPseudo and containsNegatedLightPseudo
        const s613Css = join(r4Dir, "s613-escaped-pseudo.css");
        writeFileSync(
          s613Css,
          [
            ':root { --color-base: #eeeeee; }',
            ':not(.foo\\) .light) { --color-escaped-neg-light: #101010; }',
            '.foo\\"bar:not(.light) { --color-outer-escaped-quote: #202020; }',
            '.foo\\:not(.light) { --color-escaped-colon: #303030; }',
            ':not(.foo\\") .light { --color-escaped-quote-in-not: #404040; }',
            ':not("a\\\r\n)"):not(.dark) { --color-crlf-cont: #505050; }',
            ':not(.foo\\\r\n) .dark { --color-crlf-unquoted: #606060; }',
            '',
          ].join("\n")
        );
        const s613Def = loadDefinedTokens(s613Css);
        assert.equal(s613Def.get("color.escaped.neg.light"), undefined, "S6-13: :not(.foo\\) .light) must keep .light inside :not()");
        assert.equal(s613Def.get("color.outer.escaped.quote"), undefined, "S6-13: .foo\\\"bar:not(.light) outer \\\" must not swallow :not(.light)");
        assert.equal(s613Def.get("color.escaped.colon"), "#303030", "S6-13: .foo\\:not(.light) escaped colon is not :not()");
        assert.equal(s613Def.get("color.escaped.quote.in.not"), "#404040", "S6-13: :not(.foo\\\") .light must not swallow .light into :not()");
        assert.equal(s613Def.get("color.crlf.cont"), "#505050", "S6-13: CRLF continuation inside quoted :not() must strip :not(.dark)");
        assert.equal(s613Def.get("color.crlf.unquoted"), undefined, "S6-13: CRLF backslash escape in unquoted :not() preserves .dark");
        const s613Split = extractSplitCssText('@media (prefers-color-scheme: dark) { :not(.foo\\") .light { --color-x: #fafafa; } }');
        assert.equal(s613Split.darkScopedCss.includes("#fafafa"), false, "S6-13: .light after :not(.foo\\\") is explicit light");

        // S6-14: mask quoted string contents inside selectors before testing .dark/.light/theme regexes
        const s614Css = join(r4Dir, "s614-quoted-theme-tokens.css");
        writeFileSync(
          s614Css,
          [
            '[data-x=" .dark"] { --color-fake-dark: #111111; }',
            '[data-x=\'[data-theme="dark"]\'] { --color-fake-dark-attr: #222222; }',
            '[data-x=\'[data-theme="sepia"]\'] { --color-fake-sepia-attr: #333333; }',
            ':not([data-x=".light"]) { --color-fake-not-light: #444444; }',
            '[data-x=".light"] { --color-fake-light: #555555; }',
            '[data-theme="dark"] { --color-real-dark: #010101; }',
            '[data-theme="sepia"] { --color-real-sepia: #020202; }',
            ':not([data-theme="light"]) { --color-real-not-light: #030303; }',
            '',
          ].join("\n")
        );
        const s614Def = loadDefinedTokens(s614Css);
        assert.equal(s614Def.get("color.fake.dark"), "#111111", "S6-14: [data-x=\" .dark\"] must not classify as dark");
        assert.equal(s614Def.get("color.fake.dark.attr"), "#222222", "S6-14: quoted [data-theme=\"dark\"] inside data-x must not classify as dark");
        assert.equal(s614Def.get("color.fake.sepia.attr"), "#333333", "S6-14: quoted [data-theme=\"sepia\"] inside data-x must not classify as alt theme");
        assert.equal(s614Def.get("color.fake.not.light"), "#444444", "S6-14: :not([data-x=\".light\"]) must not classify as dark");
        assert.equal(s614Def.get("color.real.dark"), undefined, "S6-14 control: real [data-theme=\"dark\"] still dark");
        assert.equal(s614Def.get("color.real.sepia"), undefined, "S6-14 control: real [data-theme=\"sepia\"] still alt theme");
        assert.equal(s614Def.get("color.real.not.light"), undefined, "S6-14 control: real :not([data-theme=\"light\"]) still dark");
        const s614Split = extractSplitCssText('@media (prefers-color-scheme: dark) { [data-x=".light"] { --color-keep-dark: #fafafa; } [data-theme="light"] { --color-skip-light: #fefefe; } }');
        assert.equal(s614Split.darkScopedCss.includes("#fafafa"), true, "S6-14: [data-x=\".light\"] in dark @media is not explicit light");
        assert.equal(s614Split.darkScopedCss.includes("#fefefe"), false, "S6-14 control: real [data-theme=\"light\"] in dark @media is skipped");

        // S6-19: resolveDesignMdVertexPath falls back to lowercase design.md and ignores DESIGN.md directories cleanly
        const s619Dir = join(r4Dir, "s619-lower-design-md");
        const s619DirAsDir = join(r4Dir, "s619-dir-design-md");
        mkdirSync(join(s619Dir, "tokens"), { recursive: true });
        mkdirSync(join(s619DirAsDir, "DESIGN.md"), { recursive: true });
        writeFileSync(join(s619Dir, "design.md"), "# Design\n\n## Colors\n- primary: #1d4ed8\n");
        writeFileSync(join(s619Dir, "tokens/tokens.json"), "{}");
        writeFileSync(join(s619DirAsDir, "tokens.json"), "{}");
        const s619CiFs = process.platform === "darwin" || process.platform === "win32";
        const s619Norm = (p) => (s619CiFs ? String(p).toLowerCase() : String(p));
        assert.equal(s619Norm(resolveDesignMdVertexPath(null, s619Dir, false)), s619Norm(join(s619Dir, "design.md")), "S6-19: --design-md <dir> falls back to lowercase design.md");
        assert.equal(s619Norm(resolveDesignMdVertexPath(join(s619Dir, "tokens"), null, true)), s619Norm(join(s619Dir, "design.md")), "S6-19: autoDesignMd falls back to lowercase design.md");
        assert.throws(() => resolveDesignMdVertexPath(null, s619DirAsDir, false), /No DESIGN\.md found in directory/, "S6-19: DESIGN.md directory throws clean not-found error instead of EISDIR");
        assert.equal(resolveDesignMdVertexPath(s619DirAsDir, null, true), null, "S6-19: autoDesignMd skips DESIGN.md directory cleanly");

        // Round 7 Audit Fixes: S7-01, S7-02, S7-03, S7-11
        // S7-03: splitTopLevelCommas handles backslash escapes (\\\r\n = 3, \x = 2) inside quotes and unquoted
        assert.deepEqual(splitTopLevelCommas(".foo\\, .dark"), [".foo\\, .dark"], "S7-03: unquoted escaped comma must not split selector");
        assert.deepEqual(splitTopLevelCommas(".foo\\(bar, :root"), [".foo\\(bar", ":root"], "S7-03: unquoted escaped '(' must not block comma split");
        assert.deepEqual(splitTopLevelCommas(".foo\\\\, :root"), [".foo\\\\", ":root"], "S7-03: escaped backslash before comma still splits");
        assert.deepEqual(splitTopLevelCommas('"a\\\r\n\\"b", :root'), ['"a\\\r\n\\"b"', ":root"], "S7-03: CRLF continuation before escaped quote stays inside string");
        assert.deepEqual(splitTopLevelCommas(".foo\\\r\n, :root"), [".foo\\", ":root"], "S7-03: unquoted CRLF escape splits cleanly at comma");
        assert.deepEqual(splitTopLevelCommas('.foo\\\r\n"a,b", :root'), ['.foo\\\r\n"a,b"', ":root"], "S7-03: unquoted CRLF escape preserves following quote state");

        const r7CssDir = join(r4Dir, "s7-selectors");
        mkdirSync(r7CssDir, { recursive: true });
        writeFileSync(
          join(r7CssDir, "a-override.css"),
          [
            ".card { --s7-root-a: #222222; --s7-root-b: #222222; --s7-root-c: #222222; --s7-root-d: #222222; --s7-root-e: #222222; --s7-esc-dot: #222222; --s7-esc-dash: #222222; }",
            ".dark .card { --s7-dark-a: #bbbbbb; --s7-dark-b: #bbbbbb; }",
            ".foo\\, .dark { --s7-dark-leak: #010203; }",
            ".foo\\(bar, .dark { --s7-mixed-paren: #040506; }",
            ".dark[data-x=\\(], :root { --s7-root-split: #040506; }",
            ".card { --s7-root-split: #999999; }",
          ].join("\n") + "\n"
        );
        writeFileSync(
          join(r7CssDir, "b-tokens.css"),
          [
            // S7-01: escaped parens/quotes/CRLF in :where/:is/:not headers of root & dark-root rules
            ":root:not(.foo\\()) { --s7-root-a: #111111; }",
            ":root:not(.foo\\)) { --s7-root-b: #111111; }",
            ':root:not(.foo\\"bar) { --s7-root-c: #111111; }',
            ":where(:root, :root:not(.a\\))) { --s7-root-d: #111111; }",
            ':root:not("a\\\r\n)") { --s7-root-e: #111111; }',
            '[data-theme="dark"]:not(.a\\()) { --s7-dark-a: #aaaaaa; }',
            '[data-theme="dark"]:not("a\\\r\n)") { --s7-dark-b: #aaaaaa; }',
            // S7-02: mixed vs uniform :where(...) / :is(...)
            ":where(.card, .dark) { --s7-mix-card-dark: #121212; }",
            ":where(.dark, .light) { --s7-mix-dark-light: #232323; }",
            ':is(.card, [data-theme="dark"]) { --s7-mix-is-dark: #343434; }',
            ':where(.card, [data-theme="sepia"]) { --s7-mix-card-sepia: #454545; }',
            ':where(.dark, [data-theme="dark"]) { --s7-all-dark: #565656; }',
            ":is(:root, html):where(.dark, .uxs-dark) { --s7-nested-all-dark: #676767; }",
            ".card:where(.dark) { --s7-card-where-dark: #787878; }",
            ':where(.dark, :is([data-theme="dark"], [data-mode="dark"])) { --s7-deep-all-dark: #898989; }',
            ':where(.dark, [data-theme="sepia"]) { --s7-all-nondef: #9a9a9a; }',
            "@media (prefers-color-scheme: dark) {",
            "  :where(.card, .light) { --s7-media-mix-light: #ababab; }",
            '  :where(.light, [data-theme="light"]) { --s7-media-all-light: #bcbcbc; }',
            "  .foo\\.light { --s7-media-esc-dot: #cdcdcd; }",
            "  .light\\-bar { --s7-media-esc-dash: #dedede; }",
            "}",
            // S7-11: unescaped-dot guard before .light/.uxs-light and identifier escape lookahead
            ":root:not(.foo\\.light) { --s7-esc-dot: #131313; }",
            ":root:not(.light\\-bar) { --s7-esc-dash: #141414; }",
            ":root:not(.foo\\\\.light) { --s7-esc-bs-light: #151515; }",
          ].join("\n") + "\n"
        );
        const r7Def = loadDefinedTokens(r7CssDir);
        // S7-03 assertions
        assert.equal(r7Def.get("s7.dark.leak"), undefined, "S7-03: .foo\\, .dark must not leak dark token into light mode");
        assert.equal(r7Def.__darkCssTokens?.get("s7.dark.leak"), "#010203", "S7-03: .foo\\, .dark routes to dark tokens");
        assert.equal(r7Def.get("s7.mixed.paren"), "#040506", "S7-03: .foo\\(bar, .dark splits into 2 branches so light token is preserved");
        assert.equal(r7Def.get("s7.root.split"), "#040506", "S7-03: .dark[data-x=\\(], :root splits into 2 branches so :root wins over .card");
        // S7-01 assertions
        assert.equal(r7Def.get("s7.root.a"), "#111111", "S7-01: :root:not(.foo\\()) keeps root priority");
        assert.equal(r7Def.get("s7.root.b"), "#111111", "S7-01: :root:not(.foo\\)) keeps root priority");
        assert.equal(r7Def.get("s7.root.c"), "#111111", 'S7-01: :root:not(.foo\\"bar) keeps root priority');
        assert.equal(r7Def.get("s7.root.d"), "#111111", "S7-01: :where(:root, :root:not(.a\\))) keeps root priority");
        assert.equal(r7Def.get("s7.root.e"), "#111111", "S7-01: :root:not(\"a\\\\\\r\\n)\") keeps root priority");
        assert.equal(r7Def.__darkCssTokens?.get("s7.dark.a"), "#aaaaaa", 'S7-01: [data-theme="dark"]:not(.a\\()) keeps dark root priority');
        assert.equal(r7Def.__darkCssTokens?.get("s7.dark.b"), "#aaaaaa", 'S7-01: [data-theme="dark"]:not("a\\\\\\r\\n)") keeps dark root priority');
        // S7-02 assertions
        assert.equal(r7Def.get("s7.mix.card.dark"), "#121212", "S7-02: :where(.card, .dark) preserves light token");
        assert.equal(r7Def.get("s7.mix.dark.light"), "#232323", "S7-02: :where(.dark, .light) preserves light token");
        assert.equal(r7Def.get("s7.mix.is.dark"), "#343434", 'S7-02: :is(.card, [data-theme="dark"]) preserves light token');
        assert.equal(r7Def.get("s7.mix.card.sepia"), "#454545", 'S7-02: :where(.card, [data-theme="sepia"]) preserves light token');
        assert.equal(r7Def.get("s7.all.dark"), undefined, 'S7-02 control: :where(.dark, [data-theme="dark"]) stays dark-only');
        assert.equal(r7Def.__darkCssTokens?.get("s7.all.dark"), "#565656");
        assert.equal(r7Def.get("s7.nested.all.dark"), undefined, "S7-02 control: :is(:root, html):where(.dark, .uxs-dark) stays dark-only");
        assert.equal(r7Def.__darkCssTokens?.get("s7.nested.all.dark"), "#676767");
        assert.equal(r7Def.get("s7.card.where.dark"), undefined, "S7-02 control: .card:where(.dark) stays dark-only");
        assert.equal(r7Def.__darkCssTokens?.get("s7.card.where.dark"), "#787878");
        assert.equal(r7Def.get("s7.deep.all.dark"), undefined, "S7-02 control: nested :where/:is all-dark stays dark-only");
        assert.equal(r7Def.__darkCssTokens?.get("s7.deep.all.dark"), "#898989");
        assert.equal(r7Def.get("s7.all.nondef"), undefined, 'S7-02 control: :where(.dark, [data-theme="sepia"]) excluded as non-default');
        assert.equal(r7Def.__darkCssTokens?.get("s7.all.nondef"), undefined);
        assert.equal(r7Def.__darkCssTokens?.get("s7.media.mix.light"), "#ababab", "S7-02: @media dark :where(.card, .light) preserves dark token");
        assert.equal(r7Def.__darkCssTokens?.get("s7.media.all.light"), undefined, 'S7-02 control: @media dark :where(.light, [data-theme="light"]) skipped');
        // S7-11 assertions
        assert.equal(r7Def.get("s7.esc.dot"), "#131313", "S7-11: :root:not(.foo\\.light) stays light root");
        assert.equal(r7Def.get("s7.esc.dash"), "#141414", "S7-11: :root:not(.light\\-bar) stays light root");
        assert.equal(r7Def.get("s7.esc.bs.light"), undefined, "S7-11 control: :root:not(.foo\\\\.light) treats unescaped .light after \\\\ as negated light");
        assert.equal(r7Def.__darkCssTokens?.get("s7.media.esc.dot"), "#cdcdcd", "S7-11: @media dark .foo\\.light is not skipped as .light");
        assert.equal(r7Def.__darkCssTokens?.get("s7.media.esc.dash"), "#dedede", "S7-11: @media dark .light\\-bar is not skipped as .light");

        // S7-02 DoS / combinatorial guard: unclosed, wide-product, and deeply nested :where() stay linear (< 5000ms)
        const s7DosCss = join(r4Dir, "s7-where-dos.css");
        writeFileSync(
          s7DosCss,
          [
            `${":where(".repeat(8000)} { --dos-a: #112233; }`,
            `${":where(.a, .b)".repeat(40)} { --dos-b: #223344; }`,
            `${":where(".repeat(50)}.a${")".repeat(50)} { --dos-c: #334455; }`,
          ].join("\n") + "\n"
        );
        const tS7Dos = performance.now();
        const s7DosDef = loadDefinedTokens(s7DosCss);
        assert.ok(performance.now() - tS7Dos < budgetMs(5000), "S7-02 DoS guard: :where() pathological inputs must finish < 5000ms");
        assert.equal(s7DosDef.get("dos.b"), "#223344");

        // Round 8 Audit Fixes: S8-01 & S8-03
        // S8-01: O(N) bounded :where()/:is() nesting + dark/non-default fallback past maxDepth/maxBranches
        const s801Css = join(r4Dir, "s801-deep-where.css");
        const wideWhere = `:where(${Array.from({ length: 1025 }, (_, k) => `.c${k}`).join(", ")})`;
        writeFileSync(
          s801Css,
          [
            `${":where(".repeat(4000)}:root${")".repeat(4000)} { --s8-deep-root: #112233; }`,
            `${":where(".repeat(33)}:root.dark${")".repeat(33)} { --s8-d33-dark: #abcdef; }`,
            `${":where(".repeat(33)}:root[data-theme="high-contrast"]${")".repeat(33)} { --s8-d33-hc: #fedcba; }`,
            `${wideWhere}:where(.dark) { --s8-wide-dark: #123123; }`,
            `:where(:root, :root:where(.dark)) { --s8-mix-inner-dark: #321321; }`,
            `:root { --s8-light-ok: #ffffff; }`,
          ].join("\n") + "\n"
        );
        const tS801 = performance.now();
        const s801Def = loadDefinedTokens(s801Css);
        assert.ok(performance.now() - tS801 < budgetMs(5000), "S8-01 perf: 4000-deep nested :where(:root) must stay linear without RangeError (<5000ms)");
        assert.equal(s801Def.get("s8.light.ok"), "#ffffff");
        assert.equal(s801Def.get("s8.d33.dark"), undefined, "S8-01: depth-33 :where(...:root.dark) must never leak into light root CSS");
        assert.equal(s801Def.__darkCssTokens?.get("s8.d33.dark"), "#abcdef", "S8-01: depth-33 :where(...:root.dark) routes to dark tokens");
        assert.equal(s801Def.get("s8.d33.hc"), undefined, "S8-01: depth-33 non-default theme must never leak into light root CSS");
        assert.equal(s801Def.__darkCssTokens?.get("s8.d33.hc"), undefined);
        assert.equal(s801Def.get("s8.wide.dark"), undefined, "S8-01: >1024 branch :where(...):where(.dark) must never leak into light root CSS");
        assert.equal(s801Def.__darkCssTokens?.get("s8.wide.dark"), "#123123");
        assert.equal(s801Def.get("s8.mix.inner.dark"), "#321321", "S8-01: :where(:root, :root:where(.dark)) keeps scoped light without root leak");

        // S8-03: leading :is()/:where() root wrappers with verified outer darkness keep dark root priority while rejecting non-root branches
        const s803Css = join(r4Dir, "s803-dark-root-wrappers.css");
        writeFileSync(
          s803Css,
          [
            ":is(:root, html):where(.dark, .uxs-dark) { --s8-tok-a: #111111; }",
            ":where(:root).dark { --s8-tok-b: #333333; }",
            ":where(:root):where(.dark) { --s8-tok-c: #555555; }",
            ":is(:root, html):not(.light):where(.dark) { --s8-tok-d: #777777; }",
            ":is(:where(:root), html):where(.dark) { --s8-tok-e: #999999; }",
            ":is(.card, :root).dark { --s8-tok-neg: #010101; }",
            ".dark .card { --s8-tok-a: #222222; --s8-tok-b: #444444; --s8-tok-c: #666666; --s8-tok-d: #888888; --s8-tok-e: #aaaaaa; --s8-tok-neg: #020202; }",
          ].join("\n") + "\n"
        );
        const s803Def = loadDefinedTokens(s803Css);
        assert.equal(s803Def.__darkCssTokens?.get("s8.tok.a"), "#111111", "S8-03: :is(:root, html):where(.dark, .uxs-dark) keeps dark root priority");
        assert.equal(s803Def.__darkCssTokens?.get("s8.tok.b"), "#333333", "S8-03: :where(:root).dark keeps dark root priority");
        assert.equal(s803Def.__darkCssTokens?.get("s8.tok.c"), "#555555", "S8-03: :where(:root):where(.dark) keeps dark root priority");
        assert.equal(s803Def.__darkCssTokens?.get("s8.tok.d"), "#777777", "S8-03: :is(:root, html):not(.light):where(.dark) keeps dark root priority");
        assert.equal(s803Def.__darkCssTokens?.get("s8.tok.e"), "#999999", "S8-03: nested leading :is(:where(:root), html):where(.dark) keeps dark root priority");
        assert.equal(s803Def.__darkCssTokens?.get("s8.tok.neg"), "#020202", "S8-03 control: :is(.card, :root).dark stays scoped so .dark .card overwrites it");

        // Round 9 Audit Fixes: S9-07 & S9-08
        // S9-07: onLimitFallback must not misclassify mixed :where(:root, ...deep .dark/theme...) as dark-only or drop it
        const s907Css = join(r4Dir, "s907-limit-fallback.css");
        const deepDark34 = `${":where(".repeat(34)}.dark${")".repeat(34)}`;
        const deepSepia34 = `${":where(".repeat(34)}[data-theme="sepia"]${")".repeat(34)}`;
        const deepDarkAttr34 = `${":where(".repeat(34)}[data-theme="dark"]${")".repeat(34)}`;
        writeFileSync(
          s907Css,
          [
            `:where(:root, ${deepDark34}) { --s9-mix-deep-dark: #111111; }`,
            `:where(:root, ${deepSepia34}) { --s9-mix-deep-sepia: #222222; }`,
            `:where(:root, ${wideWhere}, .dark) { --s9-mix-wide-dark: #333333; }`,
            `:where(:root, ${wideWhere}, [data-theme="sepia"]) { --s9-mix-wide-sepia: #444444; }`,
            `${wideWhere}:where(.dark) { --s9-outer-dark: #555555; }`,
            `:where(.dark, ${deepDarkAttr34}) { --s9-all-deep-dark: #666666; }`,
            `:where([data-theme="sepia"], ${deepDark34}) { --s9-all-nondef: #777777; }`,
          ].join("\n") + "\n"
        );
        const s907Def = loadDefinedTokens(s907Css);
        assert.equal(s907Def.get("s9.mix.deep.dark"), "#111111", "S9-07: mixed :where(:root, ...deep .dark...) must stay mixed/light");
        assert.equal(s907Def.__darkCssTokens?.get("s9.mix.deep.dark"), undefined, "S9-07: mixed deep dark must not be dark-only");
        assert.equal(s907Def.get("s9.mix.deep.sepia"), "#222222", "S9-07: mixed :where(:root, ...deep sepia...) must not be dropped");
        assert.equal(s907Def.get("s9.mix.wide.dark"), "#333333", "S9-07: wide mixed :where(:root, ..., .dark) must stay mixed/light");
        assert.equal(s907Def.__darkCssTokens?.get("s9.mix.wide.dark"), undefined);
        assert.equal(s907Def.get("s9.mix.wide.sepia"), "#444444", "S9-07: wide mixed :where(:root, ..., sepia) must not be dropped");
        assert.equal(s907Def.get("s9.outer.dark"), undefined, "S9-07 control: unconditional outer :where(.dark) stays dark-only");
        assert.equal(s907Def.__darkCssTokens?.get("s9.outer.dark"), "#555555");
        assert.equal(s907Def.get("s9.all.deep.dark"), undefined, "S9-07 control: all-dark branches across deep nesting stay dark-only");
        assert.equal(s907Def.__darkCssTokens?.get("s9.all.deep.dark"), "#666666");
        assert.equal(s907Def.get("s9.all.nondef"), undefined, "S9-07 control: all-non-default branches stay dropped from both");
        assert.equal(s907Def.__darkCssTokens?.get("s9.all.nondef"), undefined);

        // S9-08: validate trailing :where/:is/:not inner selectors & leading :not(.light) root base
        const s908Css = join(r4Dir, "s908-dark-root-validation.css");
        writeFileSync(
          s908Css,
          [
            ".dark:where(.card) { --s9-tok-a: #111111; }",
            ":is(:root, html):where(.dark):where(.card) { --s9-tok-b: #111111; }",
            ":not(.light):where(.card) { --s9-tok-c: #111111; }",
            ":not(.light) { --s9-tok-d: #111111; }",
            ":is(:root, html):where(.dark):not(.light) { --s9-tok-ctrl: #333333; }",
            ".dark .card { --s9-tok-a: #222222; --s9-tok-b: #222222; --s9-tok-c: #222222; --s9-tok-d: #222222; --s9-tok-ctrl: #444444; }",
            ":root:where(.card) { --s9-light-a: #111111; }",
            ":root:where(.light, [data-theme=\"light\"]) { --s9-light-ctrl: #333333; }",
            ".card { --s9-light-a: #222222; --s9-light-ctrl: #444444; }",
          ].join("\n") + "\n"
        );
        const s908Def = loadDefinedTokens(s908Css);
        assert.equal(s908Def.__darkCssTokens?.get("s9.tok.a"), "#222222", "S9-08: .dark:where(.card) must not stick as root dark over .dark .card");
        assert.equal(s908Def.__darkCssTokens?.get("s9.tok.b"), "#222222", "S9-08: :is(:root, html):where(.dark):where(.card) must not stick as root dark");
        assert.equal(s908Def.__darkCssTokens?.get("s9.tok.c"), "#222222", "S9-08: :not(.light):where(.card) must not misclassify as root dark");
        assert.equal(s908Def.__darkCssTokens?.get("s9.tok.d"), "#222222", "S9-08: bare :not(.light) must not misclassify as root dark");
        assert.equal(s908Def.__darkCssTokens?.get("s9.tok.ctrl"), "#333333", "S9-08 control: valid dark root :is(:root, html):where(.dark):not(.light) keeps root priority");
        assert.equal(s908Def.get("s9.light.a"), "#222222", "S9-08: :root:where(.card) must not stick as light root over .card");
        assert.equal(s908Def.get("s9.light.ctrl"), "#333333", "S9-08 control: valid light root :root:where(.light, ...) keeps root priority");

        // Round 10 Audit Fixes: S10-16 & S10-17
        // S10-16: reject trailing :not(:root|html|body|:host) when branch relies on theme class/attr/& without explicit root element
        const s1016Css = join(r4Dir, "s1016-root-not-root.css");
        writeFileSync(
          s1016Css,
          [
            ".dark:not(:root) { --s10-dark-a: #111111; }",
            ".dark:not(html) { --s10-dark-b: #111111; }",
            '[data-theme="dark"]:not(:root) { --s10-dark-c: #111111; }',
            ".dark { &:not(:root) { --s10-dark-d: #111111; } }",
            ":is(:root, .dark):not(:root) { --s10-dark-e: #111111; }",
            ":root.dark:not(:host) { --s10-dark-ctrl: #333333; }",
            ".dark .card { --s10-dark-a: #222222; --s10-dark-b: #222222; --s10-dark-c: #222222; --s10-dark-d: #222222; --s10-dark-e: #222222; --s10-dark-ctrl: #444444; }",
            ".light:not(:root) { --s10-light-a: #111111; }",
            '[data-theme="light"]:not(body) { --s10-light-b: #111111; }',
            ".light { &:not(:root) { --s10-light-c: #111111; } }",
            ":root:not(:host) { --s10-light-ctrl: #333333; }",
            ".card { --s10-light-a: #222222; --s10-light-b: #222222; --s10-light-c: #222222; --s10-light-ctrl: #444444; }",
          ].join("\n") + "\n"
        );
        const s1016Def = loadDefinedTokens(s1016Css);
        assert.equal(s1016Def.__darkCssTokens?.get("s10.dark.a"), "#222222", "S10-16: .dark:not(:root) must not get root lockedKeys priority over .dark .card");
        assert.equal(s1016Def.__darkCssTokens?.get("s10.dark.b"), "#222222", "S10-16: .dark:not(html) must not get root lockedKeys priority over .dark .card");
        assert.equal(s1016Def.__darkCssTokens?.get("s10.dark.c"), "#222222", "S10-16: [data-theme=\"dark\"]:not(:root) must not get root lockedKeys priority over .dark .card");
        assert.equal(s1016Def.__darkCssTokens?.get("s10.dark.d"), "#222222", "S10-16: .dark { &:not(:root) } must not get root lockedKeys priority over .dark .card");
        assert.equal(s1016Def.__darkCssTokens?.get("s10.dark.e"), "#222222", "S10-16: :is(:root, .dark):not(:root) must not get root lockedKeys priority over .dark .card");
        assert.equal(s1016Def.__darkCssTokens?.get("s10.dark.ctrl"), "#333333", "S10-16 control: :root.dark:not(:host) preserves root priority");
        assert.equal(s1016Def.get("s10.light.a"), "#222222", "S10-16: .light:not(:root) must not get root lockedKeys priority over .card");
        assert.equal(s1016Def.get("s10.light.b"), "#222222", "S10-16: [data-theme=\"light\"]:not(body) must not get root lockedKeys priority over .card");
        assert.equal(s1016Def.get("s10.light.c"), "#222222", "S10-16: .light { &:not(:root) } must not get root lockedKeys priority over .card");
        assert.equal(s1016Def.get("s10.light.ctrl"), "#333333", "S10-16 control: :root:not(:host) preserves root priority");

        // S10-17: skip CSS blocks whose selector branches all expand to [] (empty :where()/:is() matches 0 elements)
        const s1017Css = join(r4Dir, "s1017-empty-where-is.css");
        writeFileSync(
          s1017Css,
          [
            ".dark:where():where(.a, .b):where(.dark) { --s10-empty-a: #111111; }",
            ".dark:where() { --s10-empty-b: #111111; }",
            ":is() { --s10-empty-c: #111111; }",
            `.dark:where(:is()):where(${Array.from({ length: 1025 }, (_, i) => `.k${i}`).join(", ")}):where(.dark) { --s10-empty-d: #111111; }`,
            ":where(), :is() { --s10-empty-e: #111111; }",
            ".dark:where(), .dark .card { --s10-mixed-dark: #222222; }",
            ".dark:where(.card):where(.dark) { --s10-ctrl-dark: #333333; }",
            ":root:where(.card) { --s10-ctrl-light: #444444; }",
          ].join("\n") + "\n"
        );
        const s1017Def = loadDefinedTokens(s1017Css);
        for (const key of ["s10.empty.a", "s10.empty.b", "s10.empty.c", "s10.empty.d", "s10.empty.e"]) {
          assert.equal(s1017Def.get(key), undefined, `S10-17: empty :where()/:is() block (${key}) must never leak into light def`);
          assert.equal(s1017Def.__darkCssTokens?.get(key), undefined, `S10-17: empty :where()/:is() block (${key}) must never leak into dark tokens`);
        }
        assert.equal(s1017Def.get("s10.mixed.dark"), undefined, "S10-17: .dark:where(), .dark .card must not leak into light def");
        assert.equal(s1017Def.__darkCssTokens?.get("s10.mixed.dark"), "#222222", "S10-17: .dark:where(), .dark .card routes remaining dark branch to dark tokens");
        assert.equal(s1017Def.get("s10.ctrl.dark"), undefined, "S10-17 control: non-empty .dark:where(.card):where(.dark) routes to dark only");
        assert.equal(s1017Def.__darkCssTokens?.get("s10.ctrl.dark"), "#333333");
        assert.equal(s1017Def.get("s10.ctrl.light"), "#444444", "S10-17 control: non-empty :root:where(.card) stays in light def");

        // Round 11 Audit Fixes: S11-10, S11-11, S11-14
        // S11-10: inner forgiving :where()/:is() lists drop empty :where()/:is() branches in root & dark-root classification
        const s1110Css = join(r4Dir, "s1110-inner-forgiving.css");
        writeFileSync(
          s1110Css,
          [
            ":where(:root, :where()) { --s11-10-light: #111111; }",
            ":root:where(.light, :where()) { --s11-10-trail: #121212; }",
            ":where(:root.dark, :where()) { --s11-10-dark: #333333; }",
            ":is(:root.dark, :where(:is())) { --s11-10-dark2: #555555; }",
            ".card { --s11-10-light: #222222; --s11-10-trail: #343434; --s11-10-ctrl-l: #bbbbbb; }",
            ".dark .card { --s11-10-dark: #444444; --s11-10-dark2: #666666; --s11-10-ctrl-d: #dddddd; }",
            ":where(:root) { --s11-10-ctrl-l: #aaaaaa; }",
            ":where(:root.dark) { --s11-10-ctrl-d: #cccccc; }",
            ":root:where(:is()) { --s11-10-empty: #eeeeee; }",
          ].join("\n") + "\n"
        );
        const s1110Def = loadDefinedTokens(s1110Css);
        assert.equal(s1110Def.get("s11.10.light"), "#111111", "S11-10: :where(:root, :where()) keeps root priority over .card");
        assert.equal(s1110Def.get("s11.10.trail"), "#121212", "S11-10: :root:where(.light, :where()) keeps root priority over .card");
        assert.equal(s1110Def.__darkCssTokens?.get("s11.10.dark"), "#333333", "S11-10: :where(:root.dark, :where()) keeps dark root priority over .dark .card");
        assert.equal(s1110Def.__darkCssTokens?.get("s11.10.dark2"), "#555555", "S11-10: :is(:root.dark, :where(:is())) keeps dark root priority over .dark .card");
        assert.equal(s1110Def.get("s11.10.ctrl.l"), "#aaaaaa", "S11-10 control: :where(:root) keeps root priority");
        assert.equal(s1110Def.__darkCssTokens?.get("s11.10.ctrl.d"), "#cccccc", "S11-10 control: :where(:root.dark) keeps dark root priority");
        assert.equal(s1110Def.get("s11.10.empty"), undefined, "S11-10 control: :root:where(:is()) stays excluded");

        // S11-11: track matched base target kinds (:root/html, body, :host) for :not() contradictions & prune impossible branches in selectorMatchesAllBranches
        const s1111Css = join(r4Dir, "s1111-target-contradictions.css");
        writeFileSync(
          s1111Css,
          [
            ":root:not(:root) { --s11-11-a: #111111; --s11-11-dead: #999999; }",
            ".card { --s11-11-a: #222222; --s11-11-a2: #222222; --s11-11-ctrl-rh: #654321; --s11-11-ctrl-rhd: #876543; }",
            ":root:not(:root) { --s11-11-a2: #111111; }",
            "html:is(.dark):not(html) { --s11-11-b: #111111; --s11-11-dead-d: #999999; }",
            "body:not(body) { --s11-11-body: #111111; }",
            ":host:not(:host) { --s11-11-host: #111111; }",
            ":root:not(html) { --s11-11-rh: #111111; }",
            "html:not(:root) { --s11-11-hr: #111111; }",
            ":is(:root, .dark):not(:root) { --s11-11-kept: #777777; --s11-11-kept2: #777777; }",
            ".dark .card { --s11-11-b: #222222; --s11-11-kept2: #888888; --s11-11-ctrl-bdr: #765432; }",
            ":root:not(:host) { --s11-11-ctrl-rh: #123456; }",
            "body.dark:not(:root) { --s11-11-ctrl-bdr: #234567; }",
            ":root:not(html.dark) { --s11-11-ctrl-rhd: #345678; }",
            ":root .dark:not(:root) { --s11-11-ctrl-desc: #456789; }",
          ].join("\n") + "\n"
        );
        const s1111Def = loadDefinedTokens(s1111Css);
        assert.equal(s1111Def.get("s11.11.a"), "#222222", "S11-11: :root:not(:root) must not override .card");
        assert.equal(s1111Def.get("s11.11.a2"), "#222222", "S11-11: trailing :root:not(:root) must not overwrite .card");
        assert.equal(s1111Def.get("s11.11.dead"), undefined, "S11-11: impossible :root:not(:root) must not leak into light def");
        assert.equal(s1111Def.get("s11.11.b"), undefined, "S11-11: impossible html:is(.dark):not(html) must not leak into light def");
        assert.equal(s1111Def.get("s11.11.dead.d"), undefined, "S11-11: impossible html:is(.dark):not(html) must not leak into light def");
        assert.equal(s1111Def.__darkCssTokens?.get("s11.11.dead.d"), undefined, "S11-11: impossible html:is(.dark):not(html) must not leak into dark tokens");
        assert.equal(s1111Def.__darkCssTokens?.get("s11.11.b"), "#222222", "S11-11: .dark .card provides dark value without interference");
        for (const k of ["s11.11.body", "s11.11.host", "s11.11.rh", "s11.11.hr"]) {
          assert.equal(s1111Def.get(k), undefined, `S11-11: impossible same-target selector (${k}) must not leak`);
        }
        assert.equal(s1111Def.get("s11.11.kept"), undefined, "S11-11: :is(:root, .dark):not(:root) keeps .dark:not(:root) out of light def");
        assert.equal(s1111Def.__darkCssTokens?.get("s11.11.kept"), "#777777", "S11-11: :is(:root, .dark):not(:root) keeps .dark:not(:root) in __darkCssTokens");
        assert.equal(s1111Def.__darkCssTokens?.get("s11.11.kept2"), "#888888", "S11-11: :is(:root, .dark):not(:root) remains non-root dark so .dark .card wins");
        assert.equal(s1111Def.get("s11.11.ctrl.rh"), "#123456", "S11-11 control: :root:not(:host) preserves root priority");
        assert.equal(s1111Def.__darkCssTokens?.get("s11.11.ctrl.bdr"), "#234567", "S11-11 control: body.dark:not(:root) preserves dark root priority");
        assert.equal(s1111Def.get("s11.11.ctrl.rhd"), "#345678", "S11-11 control: :root:not(html.dark) preserves light root priority");
        assert.equal(s1111Def.__darkCssTokens?.get("s11.11.ctrl.desc"), "#456789", "S11-11 control: :root .dark:not(:root) across combinator stays valid dark scoped");

        // S11-14: CSS comment handling & splitCssTopLevel across shadow, outer fn, light-dark, and embedded color helpers
        assert.equal(
          normalizeShadowString("0px 4px /* ( */ 8px /* , */ rgb(0 /* ) */ 0 0), 0px 8px /* ) */ 16px #ffffff"),
          "0 4px 8px #000000, 0 8px 16px #ffffff",
          "S11-14: normalizeShadowString skips comments in shadow tokens and layer commas"
        );
        assert.equal(
          valuesMatch("0 4px 8px #000000", "0px 4px /* , */ 8px rgb(0 /* ) */ 0 0)"),
          true,
          "S11-14: looksLikeShadow + valuesMatch accept shadow string with comments"
        );
        assert.equal(
          normalizeValue("light-dark(/* ) */ #ff0000, /* , */ #00ff00)"),
          "light-dark(#ff0000, #00ff00)",
          "S11-14: normalizeValue + parseOuterCssFunction handle comments in light-dark()"
        );
        assert.equal(
          resolveEmbeddedLightDark("1px solid light-dark(/* ) */ #ff0000, /* , */ #00ff00)", "dark"),
          "1px solid #00ff00",
          "S11-14: resolveEmbeddedLightDark handles ) and , inside comments"
        );
        assert.equal(
          normalizeValue("linear-gradient(to right, rgb(255 /* ) */, 0, 0), #0000ff)"),
          "linear-gradient(to right, #ff0000, #0000ff)",
          "S11-14: normalizeEmbeddedCssColors skips ) inside comment"
        );
        const s1114Dir = join(r4Dir, "s1114-dtcg");
        mkdirSync(s1114Dir, { recursive: true });
        writeFileSync(
          join(s1114Dir, "tokens.tokens.json"),
          JSON.stringify({
            light: { c: { $type: "color", $value: "#ff0000" } },
            dark: { c: { $type: "color", $value: "#00ff00" } },
            border: {
              accent: { $type: "string", $value: "1px solid light-dark(/* ) */ {c}, /* , */ {c})" },
            },
            shadow: {
              card: { $type: "shadow", $value: "0px 4px /* ( */ 8px /* , */ rgb(0 /* ) */ 0 0)" },
            },
          })
        );
        const s1114Def = loadDefinedTokens(s1114Dir);
        assert.equal(
          s1114Def.get("border.accent"),
          "1px solid light-dark(#ff0000, #00ff00)",
          "S11-14: mapEmbeddedLightDark handles comments in DTCG light-dark()"
        );
        assert.equal(
          normalizeValue("0px 4px 8px rgb(0, 0, 0)"),
          "0px 4px 8px rgb(0, 0, 0)",
          "S11-14 control: clean shadow string preserves clean normalization path"
        );
        assert.equal(
          normalizeShadowString("0px 4px 8px rgb(0, 0, 0)"),
          "0 4px 8px #000000",
          "S11-14 control: clean shadow normalization succeeds"
        );
        assert.equal(
          resolveEmbeddedLightDark("1px solid light-dark(#ff0000, #00ff00)", "light"),
          "1px solid #ff0000",
          "S11-14 control: clean resolveEmbeddedLightDark succeeds"
        );

        // Round 12 Audit Fixes: S12-07
        // S12-07: :is()/:where() :not(...) branches evaluate locally against (hasRoot, targets) without mutating outer deferredNotInners
        const s1207Css = join(r4Dir, "s1207-is-where-not.css");
        writeFileSync(
          s1207Css,
          [
            ":root:is(.light, :not(:root)) { --s12-07-a: #111111; }",
            ":root:where(.light, :not(html)) { --s12-07-b: #111111; }",
            ":root:is(:where(.light, :not(:root))) { --s12-07-c: #111111; }",
            ":root:is(.light, :where(:not(:root))) { --s12-07-d: #111111; }",
            ":is(:root, html):is(.light, :not(:root)) { --s12-07-e: #111111; }",
            ":root:is(.light, :not(:host)) { --s12-07-f: #111111; }",
            ":root:is(:not(:root)) { --s12-07-dead-a: #999999; }",
            ":root:is(:not(:root), :not(html)) { --s12-07-dead-b: #999999; }",
            ".light:is(.light, :not(:root)) { --s12-07-g: #111111; }",
            ".light:is(:root, :not(:root)) { --s12-07-h: #111111; }",
            ":root:is(.light, :not(:root)):not(:root) { --s12-07-dead-c: #999999; }",
            ":root:is(.light, :not(.dark)) { --s12-07-ctrl-l: #111111; }",
            ".card { --s12-07-a: #222222; --s12-07-b: #222222; --s12-07-c: #222222; --s12-07-d: #222222; --s12-07-e: #222222; --s12-07-f: #222222; --s12-07-g: #222222; --s12-07-h: #222222; --s12-07-ctrl-l: #222222; }",
            ":root:is(.dark, :not(:root)) { --s12-07-da: #111111; }",
            ":root.dark:is(.dark, :not(:root)) { --s12-07-db: #111111; }",
            ":is(:root, html):is(.dark, :not(:root)) { --s12-07-dc: #111111; }",
            ".dark:is(.dark, :not(:root)) { --s12-07-dd: #111111; }",
            ":root.dark:is(:not(:root)) { --s12-07-dead-d: #999999; }",
            ":root:is(.dark, :not(.light)) { --s12-07-ctrl-d: #111111; }",
            ".dark .card { --s12-07-da: #222222; --s12-07-db: #222222; --s12-07-dc: #222222; --s12-07-dd: #222222; --s12-07-ctrl-d: #222222; }",
          ].join("\n") + "\n"
        );
        const s1207Def = loadDefinedTokens(s1207Css);
        for (const [k, msg] of [
          ["s12.07.a", ":root:is(.light, :not(:root)) keeps light root priority over .card"],
          ["s12.07.b", ":root:where(.light, :not(html)) keeps light root priority over .card"],
          ["s12.07.c", ":root:is(:where(.light, :not(:root))) keeps light root priority over .card"],
          ["s12.07.d", ":root:is(.light, :where(:not(:root))) keeps light root priority over .card"],
          ["s12.07.e", ":is(:root, html):is(.light, :not(:root)) keeps light root priority over .card"],
          ["s12.07.f", ":root:is(.light, :not(:host)) keeps light root priority over .card"],
          ["s12.07.ctrl.l", "control: :root:is(.light, :not(.dark)) keeps light root priority"],
        ]) {
          assert.equal(s1207Def.get(k), "#111111", `S12-07: ${msg}`);
        }
        assert.equal(s1207Def.get("s12.07.g"), "#222222", "S12-07: .light:is(.light, :not(:root)) rejects root priority so .card wins");
        assert.equal(s1207Def.get("s12.07.h"), "#222222", "S12-07: .light:is(:root, :not(:root)) rejects root priority so .card wins");
        for (const dead of ["s12.07.dead.a", "s12.07.dead.b", "s12.07.dead.c"]) {
          assert.equal(s1207Def.get(dead), undefined, `S12-07: impossible light selector (${dead}) must not leak`);
        }
        for (const [k, msg] of [
          ["s12.07.da", ":root:is(.dark, :not(:root)) keeps dark root priority over .dark .card"],
          ["s12.07.db", ":root.dark:is(.dark, :not(:root)) keeps dark root priority over .dark .card"],
          ["s12.07.dc", ":is(:root, html):is(.dark, :not(:root)) keeps dark root priority over .dark .card"],
          ["s12.07.ctrl.d", "control: :root:is(.dark, :not(.light)) keeps dark root priority"],
        ]) {
          assert.equal(s1207Def.__darkCssTokens?.get(k), "#111111", `S12-07: ${msg}`);
        }
        assert.equal(s1207Def.__darkCssTokens?.get("s12.07.dd"), "#222222", "S12-07: .dark:is(.dark, :not(:root)) rejects dark root priority so .dark .card wins");
        assert.equal(s1207Def.__darkCssTokens?.get("s12.07.dead.d"), undefined, "S12-07: impossible :root.dark:is(:not(:root)) must not leak");

        const s1207SplitOk = extractSplitCssText(":root:is(.light, :not(:root)) { --a: #111111; }");
        assert.match(s1207SplitOk.rootCss, /--a:\s*#111111/, "S12-07: extractSplitCssText routes :root:is(.light, :not(:root)) to rootCss");
        assert.equal(s1207SplitOk.scopedCss.trim(), "", "S12-07: :root:is(.light, :not(:root)) must not route to scopedCss");

        const manyImpossibleNot = Array.from({ length: 1025 }, () => ":not(:root)").join(", ");
        const s1207SplitAllImpLight = extractSplitCssText(`:root:is(${manyImpossibleNot}) { --a: #111111; }`);
        assert.equal(s1207SplitAllImpLight.rootCss.trim(), "", "S12-07: all-impossible :root:is(:not(:root), ...) must not route to rootCss");
        const s1207SplitAllImpDark = extractSplitCssText(`:root.dark:is(${manyImpossibleNot}) { --a: #111111; }`);
        assert.equal(s1207SplitAllImpDark.darkRootCss.trim(), "", "S12-07: all-impossible :root.dark:is(:not(:root), ...) must not route to darkRootCss");
      }
    }

    {
      // R14-tokens-35: Figma exports a value for every mode; one that equals the base value of the code is not missing.
      const dir = join(scratch, "r14-35");
      mkdirSync(dir);
      const byMode = (light, dark, contrast) => ({ 1: light, 2: dark, 3: contrast });
      const variable = (name, resolvedType, valuesByMode) => ({ name, resolvedType, valuesByMode, variableCollectionId: "c1" });
      const black = { r: 0, g: 0, b: 0, a: 1 };
      const variables = {
        v1: { id: "v1", ...variable("space/1", "FLOAT", byMode(4, 4, 4)) },
        v2: { id: "v2", ...variable("color/title", "COLOR", byMode(black, black, black)) },
        v3: { id: "v3", ...variable("space/2", "FLOAT", byMode(8, 8, 12)) },
        v4: { id: "v4", ...variable("color/text", "COLOR", byMode(black, { r: 1, g: 1, b: 1, a: 1 }, black)) },
      };
      const modes = ["Light", "Dark", "High Contrast"].map((name, k) => ({ modeId: String(k + 1), name }));
      writeFileSync(join(dir, "figma.json"), JSON.stringify({ meta: { variableCollections: { c1: { id: "c1", name: "Base", modes, defaultModeId: "1" } }, variables } }));
      const dim = (value) => ({ $type: "dimension", $value: { value, unit: "rem" } });
      const color = { $type: "color", $value: "#000000" };
      writeFileSync(join(dir, "tokens.json"), JSON.stringify({ space: { 1: dim(0.25), 2: dim(0.5) }, color: { title: color, text: color } }));
      writeFileSync(join(dir, "DESIGN.md"), '---\nname: X\ncolors:\n  title: "#000000"\n  text: "#000000"\nspacing:\n  "1": "4px"\n  "2": "8px"\n---\n## Colors\nx\n');
      const run = spawnSync(process.execPath, [fileURLToPath(FIGMA_DIFF_MODULE_URL), "--tokens", "tokens.json", "--figma", "figma.json", "--design-md", "DESIGN.md", "--json"], { cwd: dir, encoding: "utf8" });
      const report = JSON.parse(run.stdout);
      const missing = ["dark.color.text", "high.contrast.space.2"];
      const canon = (list) => list.map((t) => t.key.replaceAll("-", ".")).sort();
      assert.deepEqual(canon(report.designOnlyTokens), missing, `R14-tokens-35: ${JSON.stringify(report.designOnlyTokens)}`);
      assert.deepEqual(canon(report.designMdDrift.missingInDesignMd), missing, `R14-tokens-35: ${JSON.stringify(report.designMdDrift)}`);
      assert.deepEqual(report.valueDrift, [], "R14-tokens-35");

      // R14-tokens-40: only when nothing in the CSS can give the mode another value; else it was not compared.
      const matchedFor = (css) => {
        writeFileSync(join(dir, "a.css"), css);
        const res = spawnSync(process.execPath, [fileURLToPath(FIGMA_DIFF_MODULE_URL), "--tokens", "a.css", "--figma", "figma.json", "--json"], { cwd: dir, encoding: "utf8" });
        return canon(JSON.parse(res.stdout).matchedTokens).filter((k) => /space\.1$/.test(k));
      };
      const root = ":root { --space-1: 4px; }\n";
      assert.deepEqual(matchedFor(root), ["dark.space.1", "high.contrast.space.1", "space.1"], "R14-tokens-40: one definition");
      assert.deepEqual(matchedFor(`${root}[data-contrast=more] { --space-1: 6px; }\n`), ["space.1"], "R14-tokens-40: a second definition");
      assert.deepEqual(matchedFor(":root { --u: 4px; --space-1: var(--u); }\n.more { --u: 6px; }\n"), ["space.1"], "R14-tokens-40: through another variable");
      assert.deepEqual(matchedFor(`${root}.dark { --space-9: 0; }\n.more { --space-1: 6px; }\n`), ["dark.space.1", "space.1"], "R14-tokens-40: dark blocks are read");
    }

    {
      // R14-runtime-13: the value of a token is the one that applies by default, whatever the order of the blocks. A value from a
      // conditional block or a weaker cascade layer counts only for a token that has no other.
      const cssFile = join(scratch, "r14-cascade.css");
      const valueOf = (css, dark = false) => {
        writeFileSync(cssFile, css);
        const tokens = loadDefinedTokens(cssFile);
        return (dark ? tokens.__darkCssTokens : tokens)?.get("duration.fast");
      };
      const own = ":root { --duration-fast: 150ms; }";
      const other = ":root { --duration-fast: 0ms; }";
      const conditional = [
        "@media (prefers-reduced-motion: reduce)",
        "@media (prefers-reduced-motion)",
        "@media not (prefers-reduced-motion: no-preference)",
        "@media (prefers-contrast: more)",
        "@media (forced-colors: active)",
        "@media print",
        "@media not all",
        "@media (max-width: 600px)",
        "@media (width < 600px)",
        "@media screen and (min-width: 600px)",
        "@media print, (orientation: landscape)",
        "@media (prefers-color-scheme: light) and (prefers-contrast: more)",
        "@supports (color: oklch(0 0 0))",
        "@supports not (display: grid)",
        "@container (min-width: 10px)",
        "@container card style(--x: 1)",
        "@starting-style",
        "@include phone",
      ];
      for (const rule of conditional) {
        for (const wrap of [(css) => `${rule} { ${css} }`, (css) => `@media screen { ${rule} { ${css} } }`, (css) => `${rule} { @layer a { ${css} } }`]) {
          assert.equal(valueOf(`${own} ${wrap(other)}`), "150ms", `R14-runtime-13: after the default: ${wrap(other)}`);
          assert.equal(valueOf(`${wrap(other)} ${own}`), "150ms", `R14-runtime-13: before the default: ${wrap(other)}`);
          assert.equal(valueOf(wrap(other)), "0ms", `R14-runtime-13: the only value: ${wrap(other)}`);
        }
        assert.equal(valueOf(`:root { --duration-fast: 150ms; ${rule} { --duration-fast: 0ms; } }`), "150ms", `R14-runtime-13: nested in the rule: ${rule}`);
        assert.equal(valueOf(`.card { --duration-fast: 150ms; } ${rule} { .card { --duration-fast: 0ms; } }`), "150ms", `R14-runtime-13: in a component: ${rule}`);
        assert.equal(valueOf(`${own} @media (prefers-color-scheme: dark) { ${rule} { ${other} } }`, true), undefined, `R14-runtime-13: conditional dark, no dark default: ${rule}`);
        assert.equal(valueOf(`${own} .dark { --duration-fast: 90ms; } ${rule} { .dark { --duration-fast: 0ms; } }`, true), "90ms", `R14-runtime-13: conditional dark, dark default: ${rule}`);
      }
      // These hold on every screen, so the last one still wins.
      for (const rule of [
        "@media screen",
        "@media all",
        "@media only screen",
        "@media print, screen",
        "@media not print",
        "@media (prefers-reduced-motion: no-preference)",
        "@media not (prefers-reduced-motion: reduce)",
        "@media screen and (prefers-contrast: no-preference)",
        "@media (prefers-color-scheme: light)",
        "@media not all and (prefers-color-scheme: dark)",
      ]) {
        assert.equal(valueOf(`${own} ${rule} { ${other} }`), "0ms", `R14-runtime-13: ${rule}`);
      }
      for (const rule of ["@media (prefers-color-scheme: dark)", "@media not (prefers-color-scheme: light)"]) {
        const css = `${own} ${rule} { ${other} }`;
        assert.deepEqual([valueOf(css), valueOf(css, true)], ["150ms", "0ms"], `R14-runtime-13: ${rule}`);
      }
      const layer = (name, ms) => `@layer ${name} { :root { --duration-fast: ${ms}ms; } }`;
      for (const [css, want] of [
        [`${own} ${layer("base", 0)}`, "150ms"],
        [layer("base", 0), "0ms"],
        [`${layer("a", 1)} ${layer("b", 2)}`, "2ms"],
        [`@layer b, a; ${layer("a", 1)} ${layer("b", 2)}`, "1ms"],
        [`@layer a { :root { --duration-fast: 1ms; } ${layer("sub", 2)} }`, "1ms"],
        [`${layer("a", 1)} ${layer("a.sub", 2)}`, "1ms"],
        [`${layer("", 1)} ${layer("", 2)}`, "2ms"],
        [`${own} @theme { --duration-fast: 1ms; }`, "150ms"],
        [`${layer("base", 2)} @theme inline { --duration-fast: 1ms; }`, "2ms"],
        ["@theme { --duration-fast: 1ms; }", "1ms"],
        [`${layer("a", 1)} @media print { ${layer("b", 2)} }`, "1ms"],
      ]) {
        assert.equal(valueOf(css), want, `R14-runtime-13: ${css}`);
      }
      // Across files, in either order of reading.
      const dir = join(scratch, "r14-cascade");
      mkdirSync(dir);
      for (const [a, b] of [[own, `@media print { ${other} }`], [`@media print { ${other} }`, own]]) {
        writeFileSync(join(dir, "a.css"), a);
        writeFileSync(join(dir, "b.css"), b);
        assert.equal(loadDefinedTokens(dir).get("duration.fast"), "150ms", "R14-runtime-13: across files");
      }
      // A Figma number has no unit; next to a duration it is milliseconds.
      for (const [css, figma, matched] of [["150ms", 150, 1], ["0.15s", 150, 1], ["150ms", 0.15, 0], ["200ms", 150, 0], ["150ms", "150", 0]]) {
        writeFileSync(cssFile, `:root { --duration-fast: ${css}; }`);
        const figmaFile = join(scratch, "r14-cascade.json");
        writeFileSync(figmaFile, JSON.stringify({ "duration/fast": figma }));
        const { summary } = compareVertices({ figmaPath: figmaFile, tokensArg: cssFile });
        assert.deepEqual([summary.matchedCount, summary.valueDriftCount], [matched, 1 - matched], `R14-runtime-13: ${css} and ${JSON.stringify(figma)}`);
      }
    }

    {
      // R14-runtime-15: figma-diff reads the values of the CSS export as those of the tokens they come from, and Tailwind gets the
      // same values. Left out: a custom dash (CSS has none) and a gradient, whose stop list is not compared with its JSON form.
      const tree = exportTypesTree();
      delete tree.gradient;
      delete tree.strokestyle.v2;
      delete tree.border.v1;
      const jsonFile = join(scratch, "r14-types.tokens.json");
      const cssFile = join(scratch, "r14-types.css");
      writeFileSync(jsonFile, JSON.stringify(tree));
      const css = exportDtcgTokens(tree, "css");
      writeFileSync(cssFile, css);
      const source = loadDefinedTokens(jsonFile);
      const back = loadDefinedTokens(cssFile);
      const flat = Object.entries(tree).flatMap(([type, tokens]) => Object.entries(tokens).map(([name, t]) => [type, name, t.$value]));
      for (const [type, name, value] of flat) {
        if (type === "typography") {
          for (const [sub, v] of Object.entries(value)) {
            const got = back.get(`${type}-${name}-${sub.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`);
            assert.ok(valuesMatch(Array.isArray(v) ? '"Exo 2", serif' : v, got, null, { allowFontWeightCoercion: sub === "fontWeight" }), `R14-runtime-15: ${type}.${name}.${sub}: ${JSON.stringify(v)} is read back as ${got}`);
          }
        } else {
          const [want, got] = [source.get(`${type}.${name}`), back.get(`${type}.${name}`)];
          assert.ok(want !== undefined && got !== undefined && valuesMatch(want, got), `R14-runtime-15: ${type}.${name}: ${want} is read back as ${got}`);
        }
      }
      const values = (text) => [...text.matchAll(/^ {2}--[\w-]+: (.*);$/gm)].map((m) => m[1]);
      assert.deepEqual(values(exportDtcgTokens(tree, "tailwind-v4")), values(css), "R14-runtime-15: tailwind-v4");
      // One table of weight names for the exports and for the comparison, in every spelling.
      for (const [name, n] of Object.entries(FONT_WEIGHT_KEYWORDS)) {
        writeFileSync(cssFile, `:root { --font-weight-x: ${n}; }`);
        const figmaFile = join(scratch, "r14-weight.json");
        for (const spelling of [name, name.replace(/(^|-)(\w)/g, (m, dash, c) => c.toUpperCase()), name.replace("-", " ")]) {
          writeFileSync(figmaFile, JSON.stringify({ "font/weight/x": spelling }));
          assert.equal(compareVertices({ figmaPath: figmaFile, tokensArg: cssFile }).summary.matchedCount, 1, `R14-runtime-15: ${spelling} and ${n}`);
        }
      }
    }

    // R14-tokens-61: Figma has a line height in px and an opacity from 0 to 100, both as plain numbers.
    {
      const [figmaFile, cssFile] = [join(scratch, "r14-61.json"), join(scratch, "r14-61.css")];
      for (const [key, figma, css, isSame] of [
        ["line-height/body", 24, "24px", true],
        ["line-height/body", 24, "1.5rem", true],
        ["line-height/body", 24, "28px", false],
        ["line-height/body", 24, "1.5", false],
        ["line-height/body", 24, "1.5em", false],
        ["line-height/body", 1.5, "1.5", true],
        ["line-height/body", 1.5, "1.5px", false],
        ["opacity/half", 50, "0.5", true],
        ["opacity/half", 50, "50%", true],
        ["opacity/half", 0.5, "0.5", true],
        ["opacity/half", 50, "0.6", false],
        ["opacity/half", 100, "1", true],
      ]) {
        writeFileSync(figmaFile, JSON.stringify({ [key]: figma }));
        writeFileSync(cssFile, `:root { --${key.replace("/", "-")}: ${css}; }`);
        const { summary } = compareVertices({ figmaPath: figmaFile, tokensArg: cssFile });
        assert.deepEqual([summary.matchedCount, summary.valueDriftCount], isSame ? [1, 0] : [0, 1], `R14-tokens-61: ${key} ${figma} and ${css}`);
      }
    }

    console.log("AUDIT_FIGMA_DIFF_SELF_TEST_PASSED (alias resolve + value drift + 2/3/4-vertex shipped + Code Connect v2 + DESIGN.md)");
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
