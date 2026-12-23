/**
 * DSAF Floor auto-fix self-test suite (`dsaf fix --self-test`, `node fix-floor.mjs --self-test`).
 *
 * Loaded on demand by `runSelfTest()` in fix-floor.mjs, so normal fix runs never parse this file.
 * Module internals arrive through one explicit object built in fix-floor.mjs; `FIX_MODULE_URL` is
 * fix-floor.mjs's own `import.meta.url`, so every re-spawn below still runs fix-floor.mjs, not this file.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadWaivers } from "./ci-report.mjs";
import { checkTarget, scanUiContent, splitTailwindVariants } from "./dsaf-hook.mjs";
import { scanTarget } from "./audit-tokens.mjs";
import { generateGuardrails } from "./generate-guardrails.mjs";
import { trySymlink } from "./lib/fs-safe.mjs";
import { assertGrowth, budgetMs } from "./timing-budget-selftest.mjs";
import { RULE_METADATA } from "./rule-metadata.mjs";
import { findingFixPlannable, isTokenFixPlannable } from "./token-fix.mjs";
import { createSections } from "./sections-selftest.mjs";

export function runSelfTest({
  FIX_MODULE_URL,
  applyFloorFixes,
  buildOrderedFocusRingPrefix,
  hasSymlinkSegmentWithinRoot,
  isFaithfulPlan,
  isWithinRootDir,
  planFloorFixes,
  stripRawCondFromFocusArbitrary,
  writeFilePlans,
}) {
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-fix-test-"));
  process.once("exit", () => rmSync(scratch, { recursive: true, force: true }));
  // Sections: every one runs even after a failure, and `--filter <id>` runs a part (sections-selftest.mjs).
  const { section, finish } = createSections();
  mkdirSync(join(scratch, ".dsaf"), { recursive: true });
  mkdirSync(join(scratch, "src"), { recursive: true });
  writeFileSync(
    join(scratch, ".dsaf/rules.json"),
    JSON.stringify({ protectedFiles: ["src/protected.css"] }),
    "utf8"
  );

  const protectedCss = join(scratch, "src/protected.css");
  const appCss = join(scratch, "src/app.css");
  const appTsx = join(scratch, "src/App.tsx");
  const heroHtml = join(scratch, "src/hero.html");

  // A page with elements of these classes, so that the fix of `transition: all` knows which other rules match them.
  const writePage = (dir, ...classes) => writeFileSync(join(dir, "seen.html"), classes.map((c) => `<b class="${c} is-on">x</b>\n`).join(""));

  writeFileSync(protectedCss, ".lock { transition: all 200ms; }\n", "utf8");
  writeFileSync(
    appCss,
    [
      ".card { transition: all 150ms ease; } .card.is-on { color: red; }",
      ".btn:focus { outline: none; }",
      ".pair-a:focus, .pair-b:focus { outline: 0; }",
    ].join("\n"),
    "utf8"
  );
  writeFileSync(
    appTsx,
    'export function App() { return <button className="transition-all outline-none open:bg-primary">Go</button>; }\n',
    "utf8"
  );
  writeFileSync(heroHtml, '<video autoplay loop src="clip.mp4"></video>\n', "utf8");

  writePage(join(scratch, "src"), "card", "btn", "pair-a", "pair-b");

  section("dry-run-and-apply", () => {
    // 1. Dry-run must not modify files and must respect protectedFiles
    const dryRes = planFloorFixes(scratch);
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.beforeFloor, 7);
    assert.equal(dryRes.protectedSkipped.length, 1);
    assert.equal(dryRes.filesPlanned, 3);
    assert.match(readFileSync(appCss, "utf8"), /outline: none/);

    // 2. Apply with --backup resolves all editable Floor defects cleanly while keeping protected.css untouched
    const applied = applyFloorFixes(scratch, { backup: true });
    assert.equal(applied.dryRun, false);
    assert.equal(applied.filesModified, 3);
    assert.equal(applied.backups.length, 3);
    assert.equal(applied.afterFloor, 1, "Only protected.css should remain with 1 Floor defect");
    assert.equal(readFileSync(protectedCss, "utf8"), ".lock { transition: all 200ms; }\n");
    assert.ok(existsSync(`${appCss}.dsaf.bak`));
    assert.match(readFileSync(appTsx, "utf8"), /focus-visible:ring-2/);
    assert.match(readFileSync(heroHtml, "utf8"), /muted playsinline/);

    // Clean check without protected file confirms 0 Floor left in editable files
    rmSync(protectedCss);
    assert.equal(checkTarget(scratch, { tier: "floor" }).counts.floor, 0);
  });

  section("r1", () => {
    // 3. Round 1 regressions: nested CSS outline, :focus-within/:is() untouched, leading comment comma preserved,
    // transition: all !important valid, --rule bare prefix, TSX <video> playsInline, --max-files 0, deep protected path
    const regFix = join(scratch, "reg-fix");
    mkdirSync(join(regFix, "a/b/c/d/e/f/tokens"), { recursive: true });
    mkdirSync(join(regFix, ".git"), { recursive: true });
    mkdirSync(join(regFix, ".dsaf"), { recursive: true });
    writeFileSync(
      join(regFix, ".dsaf/rules.json"),
      JSON.stringify({ protectedFiles: ["**/tokens/*.css"] })
    );
    const tokRoot = join(regFix, "tokens/base.css");
    mkdirSync(dirname(tokRoot), { recursive: true });
    writeFileSync(tokRoot, ".tok { transition: all 200ms; }\n");
    const nestedFixCss = join(regFix, "a/b/c/d/e/f/nested.css");
    writeFileSync(
      nestedFixCss,
      [
        ".btn:focus-visible {",
        "  & .icon { color: #111; }",
        "  outline: none;",
        "}",
        "/* Primary, secondary */",
        ".act:focus { outline: none; }",
        ".keep:focus-within { outline: none; }",
        ":is(a, button):focus { outline: none; }",
        ".imp { transition: all 200ms ease !important; } .imp.is-on { transform: none; }",
      ].join("\n")
    );
    writePage(dirname(nestedFixCss), "imp", "btn", "act", "keep");
    const tsxVid = join(regFix, "a/b/c/d/e/f/Vid.tsx");
    writeFileSync(tsxVid, `export function V(){ return <video autoPlay onEnded={() => ok()} src="v.mp4" />; }\n`);
    assert.equal(planFloorFixes(nestedFixCss, { maxFiles: 0 }).filesPlanned, 0, "maxFiles=0 must plan 0 files");
    assert.equal(planFloorFixes(tokRoot).protectedSkipped.length, 1, "**/tokens/*.css must protect root tokens/base.css");
    const partialPlan = planFloorFixes(nestedFixCss, { rules: ["no-100vw"] });
    assert.equal(partialPlan.filesPlanned, 0, "Bare rule IDs without dsaf/ must normalize");
    const regApplied = applyFloorFixes(join(regFix, "a/b/c/d/e/f"), { backup: true });
    const patchedCss = readFileSync(nestedFixCss, "utf8");
    assert.match(patchedCss, /& \.icon \{ color: #111; \}/, "Must preserve nested block");
    assert.match(patchedCss, /\/\* Primary, secondary \*\//, "Must preserve leading comment");
    assert.match(patchedCss, /\.keep:focus-within \{ outline: none; \}/, "Must not corrupt :focus-within");
    assert.match(patchedCss, /:is\(a, button\):focus \{ outline: none; \}/, "Must leave :is() untouched");
    assert.match(patchedCss, /transform 200ms ease !important;/, "!important must appear once at end");
    assert.match(readFileSync(tsxVid, "utf8"), /<video muted playsInline autoPlay onEnded/, "TSX <video> must receive camelCase playsInline");
  });

  section("r2", () => {
    // 4. Round 2 regressions: ? wildcard in protectedFiles, !important/comment `;` on :focus-visible,
    // multiline transition + multiline comment preservation, bare focus-visible:ring & transition-all-fast
    const r2Fix = join(scratch, "r2-fix");
    mkdirSync(join(r2Fix, ".dsaf"), { recursive: true });
    mkdirSync(join(r2Fix, "src"), { recursive: true });
    writeFileSync(
      join(r2Fix, ".dsaf/rules.json"),
      JSON.stringify({ protectedFiles: ["?.css", "src/v?.css"] })
    );
    writeFileSync(join(r2Fix, "src/v1.css"), ".prot { transition: all 200ms; }\n");
    const r2Css = join(r2Fix, "src/edge.css");
    writeFileSync(
      r2Css,
      [
        ".imp-fv:focus-visible { outline: none !important }",
        ".cmt-fv:focus-visible { outline: none /* fix; later */ }",
        ".zero-fv:focus-visible { outline: 0px; }",
        ".multi-ln {\n  transition: all\n    200ms ease;\n}",
        ".multi-cmt {\n  transition: all 200ms /* multi\n  line comment */;\n}\n.multi-cmt.is-on { transform: none; }",
      ].join("\n")
    );
    writePage(join(r2Fix, "src"), "multi-cmt");
    const r2Tsx = join(r2Fix, "src/Edge.tsx");
    writeFileSync(r2Tsx, `<div className="transition-all-fast outline-none focus-visible:ring" />\n`);
    const r2Applied = applyFloorFixes(r2Fix);
    assert.equal(r2Applied.protectedSkipped.length, 1, "src/v?.css must protect src/v1.css without throwing on ?.css");
    const r2Patched = readFileSync(r2Css, "utf8");
    assert.match(r2Patched, /\.imp-fv:focus-visible \{ outline: 2px solid currentColor !important; outline-offset: 2px; \}/);
    assert.match(r2Patched, /\.cmt-fv:focus-visible \{ outline: 2px solid currentColor; outline-offset: 2px; \/\* fix; later \*\/ \}/);
    assert.match(r2Patched, /\.zero-fv:focus-visible \{ outline: 2px solid/);
    assert.match(r2Patched, /\.multi-ln \{\n  transition: all\n    200ms ease;\n\}/, "Multiline transition must stay uncorrupted");
    assert.match(r2Patched, /transform 200ms \/\* multi\n  line comment \*\/;/, "Multiline comment after transition must stay intact");
    assert.equal(readFileSync(r2Tsx, "utf8"), `<div className="transition-all-fast outline-none focus-visible:ring" />\n`, "Unflagged classes must stay untouched");
  });

  section("r3", () => {
    // 5. Round 3 regressions: quoted video attrs, multiline/template outline-none, multi outline resets, ::backdrop
    const r3Fix = join(scratch, "r3-fix");
    mkdirSync(join(r3Fix, "src"), { recursive: true });
    const r3Css = join(r3Fix, "src/r3.css");
    writeFileSync(
      r3Css,
      [
        ".multi-fv:focus-visible {",
        "  outline: none;",
        "  outline: 0;",
        "}",
        "dialog::backdrop { outline: none; }",
      ].join("\n")
    );
    const r3Tsx = join(r3Fix, "src/R3.tsx");
    writeFileSync(
      r3Tsx,
      [
        `<video src="/videos/autoplay-hero.mp4"><track kind="captions" src="/captions.vtt" /></video>`,
        `<video autoplay poster="/img/muted.jpg" src="a.mp4"></video>`,
        "<button className={`px-4 outline-none`}>Go</button>",
      ].join("\n")
    );
    const r3Res = applyFloorFixes(r3Fix);
    assert.equal(r3Res.afterFloor, 1, "Only unfixable dialog::backdrop Floor finding should remain");
    assert.equal(r3Res.manualSkipped.length, 1, "dialog::backdrop must be safely skipped");
    const r3CssAfter = readFileSync(r3Css, "utf8");
    assert.doesNotMatch(r3CssAfter, /\.multi-fv[^{]*\{[^}]*outline:\s*(?:none|0)\b/, "No bare outline reset may remain in .multi-fv");
    assert.match(r3CssAfter, /\.multi-fv:focus-visible\s*\{[\s\S]*outline:\s*2px solid/, ".multi-fv must receive visible focus ring");
    assert.doesNotMatch(r3CssAfter, /dialog::backdrop:focus-visible/, "Must not generate invalid ::backdrop:focus-visible selector");
    const r3TsxAfter = readFileSync(r3Tsx, "utf8");
    assert.match(r3TsxAfter, /<video src="\/videos\/autoplay-hero\.mp4">/, "Quoted autoplay filename must remain untouched");
    assert.match(r3TsxAfter, /<video muted playsInline autoplay poster="\/img\/muted\.jpg"/, "Quoted muted filename must still receive muted playsInline");
    assert.match(r3TsxAfter, /outline-none focus-visible:ring-2/, "Template className outline-none must receive ring");
  });

  section("r4", () => {
    // 5. Round 4 regressions: compound outline without semicolon, same-line safe/bad focus split, non-outline :focus body preserved, template/offset TW
    const r4Fix = join(scratch, "r4-fix");
    mkdirSync(join(r4Fix, "src"), { recursive: true });
    const r4Css = join(r4Fix, "src/r4.css");
    const r4Tsx = join(r4Fix, "src/R4.tsx");
    writeFileSync(
      r4Css,
      [
        ".r4-no-semi:focus-visible { outline: 0 solid var(--ring) }",
        "#main-content:focus { outline: none; } .r4-bad:focus { outline: none; }",
        ".r4-card:focus { color: var(--focus-fg); outline: none; }",
        ".r4-bg:focus { background: var(--focus-bg); outline: none; }",
      ].join("\n")
    );
    writeFileSync(
      r4Tsx,
      [
        '<button className={`px-4 ${active ? "bg-blue" : ""} outline-none focus-visible:ring-offset-2`}>Go</button>',
        "<div className=\"!transition-all open:bg-primary\" />",
      ].join("\n")
    );
    writePage(join(r4Fix, "src"), "r4-no-semi", "r4-bad", "r4-card", "r4-bg");
    const r4Res = applyFloorFixes(r4Fix);
    assert.equal(r4Res.afterFloor, 0, "All Round 4 CSS and TSX Floor issues must fix cleanly to 0");
    assert.equal(r4Res.manualSkipped.length, 0);
    const r4CssAfter = readFileSync(r4Css, "utf8");
    assert.doesNotMatch(r4CssAfter, /var\(--ring\)/, "Compound outline without semicolon must not leave trailing var(--ring)");
    assert.match(r4CssAfter, /#main-content:focus\s*\{\s*outline:\s*none;\s*\}/, "Safe #main-content:focus on same line must remain untouched");
    assert.match(r4CssAfter, /\.r4-bad:focus:not\(:focus-visible\)/, "Flagged .r4-bad:focus on same line must scope safely");
    assert.match(r4CssAfter, /\.r4-card:focus\s*\{\s*color:\s*var\(--focus-fg\)/, "Non-outline :focus declaration must preserve :focus selector");
    assert.match(r4CssAfter, /\.r4-card:focus-visible\s*\{[\s\S]*outline:\s*2px solid/, ".r4-card must gain :focus-visible outline rule");
    // A focus background change is the indicator (dsaf/no-outline-none-naked does not report it), so fix leaves it alone.
    assert.match(r4CssAfter, /\.r4-bg:focus \{ background: var\(--focus-bg\); outline: none; \}/, ".r4-bg focus background rule must stay untouched");
    assert.doesNotMatch(r4CssAfter, /\.r4-bg:focus-visible/, ".r4-bg must not gain a :focus-visible outline rule");
    const r4TsxAfter = readFileSync(r4Tsx, "utf8");
    assert.match(r4TsxAfter, /!transition(?!-)/, "!transition-all must fix to !transition(?!-)");
  });

  section("r5", () => {
    // 6. Round 5 regressions: @supports/@media untouched, @apply fixed, !important skipped cleanly on base selector,
    // trailing ! tailwind & cn() fixed, monorepo nested protectedFiles honored
    const r5Fix = join(scratch, "r5-fix");
    mkdirSync(join(r5Fix, "packages/design/.dsaf"), { recursive: true });
    mkdirSync(join(r5Fix, "packages/design/src"), { recursive: true });
    mkdirSync(join(r5Fix, "src"), { recursive: true });
    writeFileSync(
      join(r5Fix, "packages/design/.dsaf/rules.json"),
      JSON.stringify({ protectedFiles: ["src/tokens.css"] })
    );
    const r5MonoProtected = join(r5Fix, "packages/design/src/tokens.css");
    writeFileSync(r5MonoProtected, ".mono-prot { transition: all 200ms; }\n");
    const r5Css = join(r5Fix, "src/r5.css");
    writeFileSync(
      r5Css,
      [
        "@supports (transition: all 1s) { .sup-a { transition: all 200ms; } .sup-a.is-on { color: red; background: blue; } }",
        ".apply-btn { @apply transition-all outline-none; } .apply-btn.is-on { color: red; }",
        ".imp-base { outline: none !important; }",
      ].join("\n")
    );
    const r5Tsx = join(r5Fix, "src/R5.tsx");
    writeFileSync(
      r5Tsx,
      [
        '<button className="outline-none!">Bang</button>',
        '<button className={cn("px-4 outline-none", ok && "bg-blue-500")}>Cn</button>',
      ].join("\n")
    );
    writePage(join(r5Fix, "src"), "sup-a", "apply-btn", "imp-base");
    const r5Res = applyFloorFixes(r5Fix);
    assert.equal(r5Res.protectedSkipped.length, 1, "Nested package .dsaf/rules.json must protect packages/design/src/tokens.css");
    assert.equal(readFileSync(r5MonoProtected, "utf8"), ".mono-prot { transition: all 200ms; }\n");
    assert.equal(r5Res.manualSkipped.length, 1, "!important on base .imp-base must be skipped manually");
    assert.equal(r5Res.afterFloor, 2, "Only protected tokens.css and manual .imp-base may remain");
    const r5CssAfter = readFileSync(r5Css, "utf8");
    assert.match(r5CssAfter, /^@supports \(transition: all 1s\) \{ \.sup-a \{ transition: color 200ms, border-color 200ms, box-shadow 200ms, opacity 200ms, transform 200ms, background 200ms; \}/m);
    assert.match(r5CssAfter, /\.apply-btn \{ @apply transition(?!-) outline-none focus-visible:ring-2 focus-visible:ring-offset-2; \}/);
    const r5TsxAfter = readFileSync(r5Tsx, "utf8");
    assert.match(r5TsxAfter, /className="outline-none! focus-visible:ring-2 focus-visible:ring-offset-2"/);
    assert.match(r5TsxAfter, /cn\("px-4 outline-none focus-visible:ring-2 focus-visible:ring-offset-2"/);
  });

  section("r6", () => {
    // 7. Round 6 regressions: cubic-bezier transition + ! important, multiline @apply, nested-bracket variant,
    // single-colon :before, multiline no-semi outline, base selector no phantom no-op patch,
    // package .dsaf/rules.json never shadows repo-root protectedFiles
    const r6Fix = join(scratch, "r6-fix");
    mkdirSync(join(r6Fix, ".dsaf"), { recursive: true });
    mkdirSync(join(r6Fix, "packages/ui/.dsaf"), { recursive: true });
    mkdirSync(join(r6Fix, "packages/ui/src"), { recursive: true });
    writeFileSync(join(r6Fix, ".dsaf/rules.json"), JSON.stringify({ protectedFiles: ["packages/ui/src/root-protected.css"] }));
    writeFileSync(join(r6Fix, "packages/ui/.dsaf/rules.json"), JSON.stringify({ protectedFiles: ["src/other.css"] }));
    writeFileSync(join(r6Fix, "packages/ui/src/root-protected.css"), ".rp { transition: all 100ms; }\n");
    const r6Css = join(r6Fix, "packages/ui/src/comp.css");
    writeFileSync(
      r6Css,
      [
        ".cb { transition: all 200ms cubic-bezier(0.4, 0, 0.2, 1) ! important; } .cb.is-on { color: red; }",
        ".ml { @apply flex\n  transition-all\n  w-10; } .ml.is-on { color: red; }",
        ".nv { @apply [&[data-state=open]]:transition-all; } .nv.is-on { color: red; }",
        ".nosemi:focus {\n  outline: none\n}",
        ".base-btn { outline: none; }",
        ".pseudo:before { outline: none; }",
      ].join("\n")
    );
    writePage(join(r6Fix, "packages/ui/src"), "cb", "ml", "nv", "nosemi", "base-btn", "pseudo");
    const r6Plan = planFloorFixes(r6Fix);
    const compPlan = r6Plan.files.find((f) => f.rel.endsWith("comp.css"));
    assert.ok(compPlan, "comp.css plan must exist");
    const baseBtnPatches = compPlan.patches.filter((p) => p.line === 9);
    assert.equal(baseBtnPatches.length, 1, "Base .base-btn must emit only :focus-visible insertion without phantom selector no-op patch");
    assert.ok(baseBtnPatches[0].summary.startsWith("Insert visible"), "Base .base-btn patch must be :focus-visible rule insertion");
    const r6Applied = applyFloorFixes(r6Fix);
    assert.equal(r6Applied.protectedSkipped.length, 1, "Root .dsaf/rules.json protectedFiles must not be shadowed by package .dsaf/rules.json");
    assert.equal(readFileSync(join(r6Fix, "packages/ui/src/root-protected.css"), "utf8"), ".rp { transition: all 100ms; }\n");
    assert.equal(r6Applied.afterFloor, 2, "Only root-protected.css and manual .pseudo:before may remain");
    const r6After = readFileSync(r6Css, "utf8");
    assert.match(r6After, /cubic-bezier\(0\.4, 0, 0\.2, 1\) !important;/);
    assert.match(r6After, /@apply flex\s+transition(?!-)\s+w-10;/);
    assert.match(r6After, /@apply \[&\[data-state=open\]\]:transition(?!-);/);
    assert.match(r6After, /\.nosemi:focus:not\(:focus-visible\)\s*\{\s*outline: none\s*\}/);
    assert.match(r6After, /\.nosemi:focus-visible\s*\{[\s\S]*outline: 2px solid/);
  });

  section("r7", () => {
    // 8. Round 7 regressions: container/named-group @apply variants, sibling @apply focus-visible:ring-2, Vue :muted="false" manual skip
    const r7Fix = join(scratch, "r7-fix");
    mkdirSync(join(r7Fix, "src"), { recursive: true });
    writeFileSync(
      join(r7Fix, "src/comp.css"),
      [
        ".r7-a { @apply @md:transition-all @[600px]:transition-all; } .r7-a.is-on { color: red; }",
        ".r7-b { @apply outline-none; @apply focus-visible:ring-2; }",
      ].join("\n")
    );
    writeFileSync(join(r7Fix, "src/App.vue"), '<template><video autoplay :muted="false" /></template>\n');
    writePage(join(r7Fix, "src"), "r7-a", "r7-b");
    const r7Applied = applyFloorFixes(r7Fix);
    assert.equal(r7Applied.manualSkipped.length, 1, "Vue :muted=\"false\" must be skipped manually instead of inserting duplicate muted");
    assert.equal(r7Applied.afterFloor, 1, "Only manual Vue :muted=\"false\" may remain after fixing @md:/@[600px]:");
    const r7CssAfter = readFileSync(join(r7Fix, "src/comp.css"), "utf8");
    assert.match(r7CssAfter, /\.r7-a \{ @apply @md:transition(?!-) @\[600px\]:transition(?!-); \}/);
    assert.match(r7CssAfter, /\.r7-b \{ @apply outline-none; @apply focus-visible:ring-2; \}/);
  });

  section("r8", () => {
    // 9. Round 8 regressions: Svelte {playsinline}, Vue :playsinline, SCSS #{$dur}, :focus:hover idempotency, quoted data-[state="open"]
    const r8Fix = join(scratch, "r8-fix");
    mkdirSync(join(r8Fix, "src"), { recursive: true });
    writeFileSync(join(r8Fix, "src/V.svelte"), "<video autoplay {playsinline}></video>\n");
    writeFileSync(join(r8Fix, "src/V.vue"), '<template><video autoplay :playsinline="true" /></template>\n');
    writeFileSync(
      join(r8Fix, "src/r8.scss"),
      [
        ".card { transition: all #{$dur} ease; } .card.is-on { color: red; background-color: blue; }",
        ".hov:focus:hover { outline: none; }",
        '.q { @apply data-[state="open"]:transition-all; } .q.is-on { color: red; }',
        ".app-pair:focus-visible { @apply outline-2 outline-none; }",
      ].join("\n") + "\n"
    );
    writePage(join(r8Fix, "src"), "card", "q", "hov", "app-pair");
    const r8Applied1 = applyFloorFixes(r8Fix);
    assert.equal(r8Applied1.afterFloor, 0, "All Round 8 Floor violations must auto-fix cleanly");
    const svelteAfter = readFileSync(join(r8Fix, "src/V.svelte"), "utf8");
    const vueAfter = readFileSync(join(r8Fix, "src/V.vue"), "utf8");
    assert.equal(svelteAfter.match(/playsinline/gi).length, 1, "Svelte {playsinline} must not receive duplicate playsinline");
    assert.equal(vueAfter.match(/playsinline/gi).length, 1, "Vue :playsinline=\"true\" must not receive duplicate playsinline");
    const r8ScssAfter = readFileSync(join(r8Fix, "src/r8.scss"), "utf8");
    assert.match(r8ScssAfter, /\.card \{ transition: color #\{\$dur\} ease, background-color #\{\$dur\} ease, border-color #\{\$dur\} ease, box-shadow #\{\$dur\} ease, opacity #\{\$dur\} ease, transform #\{\$dur\} ease; \}/);
    assert.match(r8ScssAfter, /\.hov:focus-visible:hover \{/);
    assert.match(r8ScssAfter, /@apply data-\[state="open"\]:transition(?!-);/);
    assert.match(r8ScssAfter, /@apply outline-2 outline-none focus-visible:ring-2 focus-visible:ring-offset-2;/);
    const r8Applied2 = applyFloorFixes(r8Fix);
    assert.equal(r8Applied2.patchesApplied, 0, "fix-floor must be idempotent after Round 8 fixes");
  });

  section("r9", () => {
    // 10. Round 9 regressions (R9-A2-09, R9-A2-14): :not(:focus-visible) comma safety & reverse-cascade preservation without duplicate rule
    const r9Fix = join(scratch, "r9-fix");
    mkdirSync(join(r9Fix, "src"), { recursive: true });
    writeFileSync(
      join(r9Fix, "src/r9.css"),
      [
        ".btn:focus-visible { outline: 2px solid var(--ring); }",
        ".btn:focus { outline: none; }",
        ".a:not(:focus-visible), .b:focus { outline: none; }",
      ].join("\n") + "\n"
    );
    const r9Res = applyFloorFixes(r9Fix);
    assert.equal(r9Res.afterFloor, 0);
    const r9CssAfter = readFileSync(join(r9Fix, "src/r9.css"), "utf8");
    assert.equal((r9CssAfter.match(/\.btn:focus-visible\b/g) || []).length, 1, "Existing custom .btn:focus-visible rule must not be duplicated");
    assert.match(r9CssAfter, /\.btn:focus:not\(:focus-visible\) \{ outline: none; \}/);
    assert.match(r9CssAfter, /\.a:not\(:focus-visible\), \.b:focus:not\(:focus-visible\) \{ outline: none; \}/);
    assert.match(r9CssAfter, /\.b:focus-visible \{ outline: 2px solid/);
  });

  section("r10", () => {
    // 11. Round 10 regressions (R10-A2-07, R10-A2-12, R10-A2-18): inline-comment selector skip, mixed comma per-branch fv dedupe, multiline !important outline
    const r10Fix = join(scratch, "r10-fix");
    mkdirSync(join(r10Fix, "src"), { recursive: true });
    writeFileSync(
      join(r10Fix, "src/r10.css"),
      [
        ".a:focus-visible { outline: 2px solid var(--ring); }",
        ".a:focus, .b:focus { outline: none; }",
        ".c:focus {",
        "  outline: 2px solid",
        "    transparent !important;",
        "}",
      ].join("\n") + "\n"
    );
    writeFileSync(join(r10Fix, "src/comment-sel.css"), ".btn/* primary */:focus { outline: none; }\n");
    const r10Res = applyFloorFixes(r10Fix);
    assert.equal(r10Res.manualSkipped.length, 1, "Inline comment inside compound focus selector must be skipped safely");
    assert.equal(r10Res.afterFloor, 1, "Only manual comment-sel.css Floor defect may remain");
    const r10CssAfter = readFileSync(join(r10Fix, "src/r10.css"), "utf8");
    assert.equal((r10CssAfter.match(/\.a:focus-visible/g) || []).length, 1, "Existing .a:focus-visible must not be duplicated when inserting .b:focus-visible");
    assert.match(r10CssAfter, /\.b:focus-visible \{ outline: 2px solid/);
    assert.match(r10CssAfter, /\.c:focus:not\(:focus-visible\)/, "Multiline !important outline shorthand must be scoped instead of skipped");
    assert.match(r10CssAfter, /\.c:focus-visible \{ outline: 2px solid/);
    assert.equal(
      readFileSync(join(r10Fix, "src/comment-sel.css"), "utf8"),
      ".btn/* primary */:focus { outline: none; }\n",
      "Selector containing inline comment must not be corrupted into descendant combinator"
    );
  });

  section("r11", () => {
    // Round 11 regressions (R11-A2-03, R11-A2-12, R11-A2-13, R11-A2-21):
    const r11Fix = join(scratch, "r11-fix");
    mkdirSync(join(r11Fix, "src"), { recursive: true });
    writeFileSync(join(r11Fix, "src/child.tsx"), "<div className=\"*:outline-none\"><button>Hi</button></div>\n");
    writeFileSync(join(r11Fix, "src/arb.tsx"), "<div className=\"[&_button]:outline-none\"><button>Hi</button></div>\n");
    writeFileSync(
      join(r11Fix, "src/app.css"),
      [
        ".wrap { @apply *:outline-none; }",
        ".btn:focus-visible { @apply outline-none outline-2; }",
        ".card {",
        "  .btn:focus-visible { outline: 2px solid var(--ring); }",
        "  .btn:focus { outline: none; }",
        "}",
        ".box > button:focus { outline: none; }",
        ".box>button:focus-visible { outline: 2px solid var(--ring); }",
      ].join("\n") + "\n"
    );
    const r11Plan = planFloorFixes(r11Fix);
    assert.equal(r11Plan.manualSkipped.some((sk) => /arbitrary descendant/i.test(sk.reason)), true, "Arbitrary [&_button]:outline-none must be skipped for manual review");
    const r11Applied = applyFloorFixes(r11Fix, { dryRun: false });
    assert.match(readFileSync(join(r11Fix, "src/child.tsx"), "utf8"), /\*:focus-visible:ring-2 \*:focus-visible:ring-offset-2/);
    assert.match(readFileSync(join(r11Fix, "src/app.css"), "utf8"), /@apply \*:outline-none \*:focus-visible:ring-2 \*:focus-visible:ring-offset-2;/);
    assert.equal((readFileSync(join(r11Fix, "src/app.css"), "utf8").match(/\.btn:focus-visible/g) || []).length, 2, "Nested .card .btn:focus-visible must not be duplicated");
    assert.equal(r11Applied.afterFloor, 1, "Only manual-skip [&_button]:outline-none remains in Floor after applying safe fixes");
    assert.equal(planFloorFixes(r11Fix).patchesPlanned, 0, "Zero remaining auto-fix patches after apply");
  });

  section("r12", () => {
    // Round 12 regressions (R12-A2-01, R12-A2-05, R12-A2-09, R12-A2-10):
    const r12Fix = join(scratch, "r12-fix");
    mkdirSync(join(r12Fix, "src"), { recursive: true });
    writeFileSync(join(r12Fix, "src/notfv.css"), ".nav:not(:focus-visible) a { outline: none; }\nmain:focus button { outline: none; }\n");
    writeFileSync(
      join(r12Fix, "src/darkmedia.css"),
      ".btn:focus { outline: none; }\n@media (prefers-color-scheme: dark) {\n  .btn:focus-visible { outline: 2px solid #93c5fd; }\n}\n"
    );
    writeFileSync(join(r12Fix, "src/multi.tsx"), '<div className="*:outline-none outline-none"><button>Hi</button></div>\n');
    writeFileSync(join(r12Fix, "src/mix.tsx"), '<div className="[&_button]:outline-none outline-none"><button>Hi</button></div>\n');
    writeFileSync(join(r12Fix, "src/vid.svelte"), '<video autoplay bind:muted src="clip.mp4"></video>\n');
    const r12Pass1 = applyFloorFixes(r12Fix, { dryRun: false });
    const notfvAfter = readFileSync(join(r12Fix, "src/notfv.css"), "utf8");
    assert.doesNotMatch(notfvAfter, /\.nav:not\(:focus-visible\) a\s*\{[^}]*2px solid/);
    assert.match(notfvAfter, /\.nav:not\(:focus-visible\) a:focus-visible \{ outline: 2px solid/);
    assert.match(notfvAfter, /main:focus:not\(:focus-visible\) button \{ outline: none; \}/);
    assert.match(notfvAfter, /main:focus-visible button \{ outline: 2px solid/);
    const darkAfter = readFileSync(join(r12Fix, "src/darkmedia.css"), "utf8");
    assert.match(darkAfter, /\.btn:focus:not\(:focus-visible\)/);
    assert.equal((darkAfter.match(/\.btn:focus-visible/g) || []).length, 2, "Conditional @media :focus-visible must not suppress unconditional fallback insertion");
    const r12Pass2 = applyFloorFixes(r12Fix, { dryRun: false });
    assert.equal(r12Pass2.patchesApplied, 0, "Second pass of fix-floor must be 100% idempotent");
    assert.equal(r12Pass1.afterFloor, 1, "Only manual [&_button]:outline-none remains in Floor; multi.tsx and notfv.css converge in 1 pass");
    assert.equal(readFileSync(join(r12Fix, "src/vid.svelte"), "utf8"), '<video autoplay bind:muted src="clip.mp4"></video>\n');
  });

  section("r13", () => {
    // Round 13 regressions (R13-A2-01, R13-A2-13, R13-A2-14):
    const r13Fix = join(scratch, "r13-fix");
    mkdirSync(join(r13Fix, "src"), { recursive: true });
    writeFileSync(
      join(r13Fix, "src/Safe.tsx"),
      [
        'export const B = ({ v }: { v: string }) => <button className={v === "outline-none" ? "px-4" : "py-2"}>Go</button>;',
        'export const D = ({ v }: { v: string }) => <div data-class="transition-all" data-testid="w-[100vw]">{v === "outline-none" && "x"}</div>;',
      ].join("\n") + "\n"
    );
    writeFileSync(
      join(r13Fix, "src/Helper.tsx"),
      'export const Helper = () => <div className={cn("px-4", "transition-all open:bg-primary")} />;\n'
    );
    writeFileSync(
      join(r13Fix, "src/Mixed.css"),
      ".other:focus-visible { outline-color: var(--ring); }\n.btn:focus, .other { outline: none; }\n"
    );
    writePage(join(r13Fix, "src"), "other", "btn");
    const r13Applied = applyFloorFixes(r13Fix, { dryRun: false });
    assert.equal(r13Applied.afterFloor, 0, "Mixed comma rule with incomplete :focus-visible outline-color must converge to 0 in 1 pass");
    assert.equal(
      readFileSync(join(r13Fix, "src/Safe.tsx"), "utf8"),
      [
        'export const B = ({ v }: { v: string }) => <button className={v === "outline-none" ? "px-4" : "py-2"}>Go</button>;',
        'export const D = ({ v }: { v: string }) => <div data-class="transition-all" data-testid="w-[100vw]">{v === "outline-none" && "x"}</div>;',
      ].join("\n") + "\n",
      "Ternary/&& condition operands and data-* attributes must remain 100% untouched"
    );
    assert.match(readFileSync(join(r13Fix, "src/Helper.tsx"), "utf8"), /transition(?!-) open/);
    assert.match(readFileSync(join(r13Fix, "src/Mixed.css"), "utf8"), /\.btn:focus-visible,\s*\.other:focus-visible/);
  });

  section("r14", () => {
    // Round 14 regressions (R14-A2-02, R14-A2-03, R14-A2-05, R14-A2-11):
    const r14Fix = join(scratch, "r14-fix");
    mkdirSync(join(r14Fix, "src"), { recursive: true });
    writeFileSync(
      join(r14Fix, "src/SafeObj.tsx"),
      [
        'export const O = ({ variant, mode, size }: any) => (',
        '  <button aria-label="Toggle" className={clsx({ "px-4": variant === "outline-none", "py-2": mode === "transition-all", "w-full": size === "w-[100vw]" })} />',
        ');',
      ].join("\n") + "\n"
    );
    writeFileSync(join(r14Fix, "src/Escaped.css"), ".md\\:focus\\:outline-none:focus { outline-style: none; }\n");
    writeFileSync(join(r14Fix, "src/TwTarget.css"), ".card { @apply *:outline-none focus-visible:ring-2; }\n");
    writeFileSync(
      join(r14Fix, "src/TwChildSk.css"),
      ".card { @apply [&_button]:outline-none; }\n.card:focus-visible { outline: 2px solid var(--ring); }\n"
    );
    writeFileSync(
      join(r14Fix, "src/DoubleFv.css"),
      ".btn:focus { outline: none; }\n.btn:focus:focus-visible { outline: 2px solid var(--ring); }\n"
    );
    const r14Applied = applyFloorFixes(r14Fix, { dryRun: false });
    assert.match(readFileSync(join(r14Fix, "src/SafeObj.tsx"), "utf8"), /variant === "outline-none"/, "Object map comparisons must remain untouched");
    assert.match(readFileSync(join(r14Fix, "src/Escaped.css"), "utf8"), /\.md\\:focus\\:outline-none:focus:not\(:focus-visible\)/);
    assert.match(readFileSync(join(r14Fix, "src/Escaped.css"), "utf8"), /\.md\\:focus\\:outline-none:focus-visible \{ outline: 2px solid/);
    assert.match(readFileSync(join(r14Fix, "src/TwTarget.css"), "utf8"), /@apply \*:outline-none \*:focus-visible:ring-2 \*:focus-visible:ring-offset-2\b/);
    assert.equal(readFileSync(join(r14Fix, "src/DoubleFv.css"), "utf8"), ".btn:focus { outline: none; }\n.btn:focus:focus-visible { outline: 2px solid var(--ring); }\n");
    assert.ok(
      r14Applied.manualSkipped.some((s) => s.file === "src/TwChildSk.css" && /\[&_button\]:outline-none/.test(s.reason)),
      "Arbitrary [&_button]:outline-none under parent :focus-visible must be reported in manualSkipped"
    );
  });

  section("r15", () => {
    // Round 15 regression (R15-A2-04): outline: revert on :focus-visible must leave zero fixes and untouched file
    const r15RevertDir = join(scratch, "r15-revert");
    mkdirSync(join(r15RevertDir, "src"), { recursive: true });
    const revertCss = ".btn { outline: none; }\n.btn:focus-visible { outline: revert; }\n";
    writeFileSync(join(r15RevertDir, "src/Revert.css"), revertCss);
    const r15Plan = planFloorFixes(r15RevertDir);
    assert.equal(r15Plan.patchesPlanned, 0, "outline: revert on :focus-visible must produce 0 planned fixes");
    applyFloorFixes(r15RevertDir, { dryRun: false });
    assert.equal(readFileSync(join(r15RevertDir, "src/Revert.css"), "utf8"), revertCss, "outline: revert file must remain untouched");
  });

  section("r16", () => {
    // Round 16 regressions (R16-A2-04, R16-A2-06, R16-A2-11, R16-A2-14):
    const r16SafeDir = join(scratch, "r16-safe");
    mkdirSync(join(r16SafeDir, "src"), { recursive: true });
    writeFileSync(join(r16SafeDir, "src/Hero.tsx"), 'export const Hero = () => <Video autoPlay src="/hero.mp4" />;\n');
    writeFileSync(
      join(r16SafeDir, "src/Btn.tsx"),
      'export const Btn = () => <button className="before:content-[\'transition-all\'] after:content-[\'w-[100vw]\'] focus-visible:outline-none focus:ring-2">Go</button>;\n'
    );
    writeFileSync(
      join(r16SafeDir, "src/Mix.css"),
      '.btn:focus-visible { outline: 2px solid color-mix(in srgb, var(--ring) 80%, rgba(0, 0, 0, 0)); }\n'
    );
    assert.equal(planFloorFixes(r16SafeDir).patchesPlanned, 0, "<Video />, arbitrary content-[...], focus:ring-2, and color-mix() must not produce edits");
  });

  section("r17", () => {
    // Round 17 regressions (R17-A2-F1, R17-A2-F2):
    // F1: content: "transition: all 200ms; width: 100vw; outline: none;" must never be rewritten
    const r17StrDir = join(scratch, "r17-string-literal");
    mkdirSync(join(r17StrDir, "src"), { recursive: true });
    writeFileSync(join(r17StrDir, "src/badge.css"), '.badge::after { content: "transition: all 200ms; width: 100vw; outline: none;"; }\n');
    assert.equal(planFloorFixes(r17StrDir).patchesPlanned, 0, "F1 CSS quoted content strings must never be rewritten");
  });

  section("f2", () => {
    // F2: multi-branch rule .a, .b { outline: none; } when .a:focus-visible already exists must only emit .b:focus-visible
    const r17FvDir = join(scratch, "r17-fv-dup");
    mkdirSync(join(r17FvDir, "src"), { recursive: true });
    writeFileSync(
      join(r17FvDir, "src/focus.css"),
      ".a:focus-visible { outline: 2px solid var(--ring); }\n.a, .b { outline: none; }\n"
    );
    const r17FvPlan = planFloorFixes(r17FvDir);
    assert.equal(r17FvPlan.patchesPlanned, 1);
    const r17PatchedCss = r17FvPlan.files[0].newContent;
    assert.match(r17PatchedCss, /\.a:focus-visible \{ outline: 2px solid var\(--ring\); \}/);
    assert.doesNotMatch(r17PatchedCss, /\.a:focus-visible, \.b:focus-visible/);
    assert.match(r17PatchedCss, /\.b:focus-visible \{ outline: 2px solid/);
  });

  section("r18", () => {
    // Round 18 regressions (R18-A2-07, R18-A2-19): reverse-cascade :focus with sibling declarations must patch; dsCss: "" must reject
    const r18RevDir = join(scratch, "r18-rev-cascade");
    mkdirSync(join(r18RevDir, "src"), { recursive: true });
    writeFileSync(
      join(r18RevDir, "src/focus.css"),
      ".a:focus-visible { outline: 2px solid blue; }\n.a:focus { color: #333; outline: none; }\n"
    );
    const r18RevPlan = planFloorFixes(r18RevDir);
    assert.equal(r18RevPlan.beforeFloor, 1);
    assert.equal(r18RevPlan.patchesPlanned, 1);
    assert.throws(() => planFloorFixes(r18RevDir, { dsCss: "" }), /cannot be empty/);
  });

  section("r19", () => {
    // Round 19 regression (R19-A2-07): conflicting Tailwind focus-visible:ring-0 skips duplicate patch cleanly
    const r19Ring0Dir = join(scratch, "r19-ring0");
    mkdirSync(join(r19Ring0Dir, "src"), { recursive: true });
    writeFileSync(join(r19Ring0Dir, "src/Btn.tsx"), 'export const Btn = () => <button className="outline-none focus-visible:ring-0">Go</button>;\n');
    const r19Ring0Plan = planFloorFixes(r19Ring0Dir);
    assert.equal(r19Ring0Plan.patchesPlanned, 0, "Conflicting focus-visible:ring-0 must skip focus-visible:ring-2 patch");
    assert.equal(r19Ring0Plan.manualSkipped.length >= 1, true);
    assert.equal(readFileSync(join(r19Ring0Dir, "src/Btn.tsx"), "utf8").includes("focus-visible:ring-2"), false);
  });

  section("r20", () => {
    // Round 20 regression (R20-A2-M10): @apply focus-visible:ring-0 and focus-visible:ring-[color:transparent] skip conflicting patches cleanly
    const r20RingDir = join(scratch, "r20-ring-cancel");
    mkdirSync(join(r20RingDir, "src"), { recursive: true });
    writeFileSync(join(r20RingDir, "src/Btn.tsx"), 'export const Btn = () => <button className="outline-none focus-visible:ring-[color:transparent]">Go</button>;\n');
    writeFileSync(join(r20RingDir, "src/Btn.css"), ".btn { @apply outline-none focus-visible:ring-0; }\n");
    const r20RingPlan = planFloorFixes(r20RingDir);
    assert.equal(r20RingPlan.patchesPlanned, 0);
    assert.equal(r20RingPlan.manualSkipped.length >= 2, true);
  });

  section("r22+r23", () => {
    // Round 22 regression (R22-A2-L1): quote- and paren-aware declaration end scan handles ';' inside CSS string values on :focus-visible
    const r22SemiDir = join(scratch, "r22-semi-fv");
    mkdirSync(join(r22SemiDir, "src"), { recursive: true });
    writeFileSync(
      join(r22SemiDir, "src/Fv.css"),
      ".a:focus-visible { outline: 0px solid var(--x, ';'); color: red; }\n"
    );
    const r22SemiPlan = planFloorFixes(r22SemiDir);
    assert.equal(r22SemiPlan.patchesPlanned, 1);
    const r22Patched = r22SemiPlan.files[0].newContent;
    assert.match(r22Patched, /outline: 2px solid currentColor; outline-offset: 2px; color: red;/);
    assert.doesNotMatch(r22Patched, /';'\)/);

    const fixSelfPath = fileURLToPath(FIX_MODULE_URL);
    assert.equal(spawnSync(process.execPath, [fixSelfPath, "--unknown-flag"], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [fixSelfPath, scratch, "--max-files", "abc"], { encoding: "utf8" }).status, 2);

    // Round 23 regressions (#16, #17, #18, #40)
    const r23DocDir = join(scratch, "r23-doc");
    mkdirSync(r23DocDir, { recursive: true });
    const r23DocOrig = "export const Doc = () => (<><button title='Example: class=\"outline-none\"'>Tip</button><p>Avoid class=\"transition-all w-[100vw]\"</p><code>{'<video autoplay src=\"a.mp4\" />'}</code></>);\n";
    writeFileSync(join(r23DocDir, "Doc.tsx"), r23DocOrig);
    writeFileSync(join(r23DocDir, "App.css"), '.a { @apply before:content-["a transition-all b"]; }\n');
    const r23DocApply = applyFloorFixes(r23DocDir, { apply: true });
    assert.equal(r23DocApply.filesModified, 0);
    assert.equal(readFileSync(join(r23DocDir, "Doc.tsx"), "utf8"), r23DocOrig);

    const r23FocusDir = join(scratch, "r23-focus-semi");
    mkdirSync(r23FocusDir, { recursive: true });
    writeFileSync(
      join(r23FocusDir, "Fv.css"),
      ".btn:focus-visible { outline: 2px solid var(--ring); }\n.btn:focus { outline: 0 solid var(--x, ';'); }\n"
    );
    const r23FocusPlan = planFloorFixes(r23FocusDir);
    assert.equal(r23FocusPlan.patchesPlanned, 1);
    const r23Patched = r23FocusPlan.files[0].newContent;
    assert.match(r23Patched, /:focus:not\(:focus-visible\)/);
    assert.equal((r23Patched.match(/:focus-visible\s*\{/g) || []).length, 1);

    for (const badFixCli of [
      ["", "--json"],
      ["--json"],
      ["   "],
      [join(r23DocDir, "App.css"), "--ds-css", ""],
      [join(r23DocDir, "App.css"), "--ds-css", join(r23DocDir, "missing.css")],
      [join(r23DocDir, "App.css"), "--rule", ""],
      [join(r23DocDir, "App.css"), "--rule", "bogus"],
      [join(r23DocDir, "App.css"), "extra", "--json"],
    ]) {
      assert.equal(spawnSync(process.execPath, [fixSelfPath, ...badFixCli], { encoding: "utf8" }).status, 2);
    }
  });

  section("r24", () => {
    // Round 24 regressions (A2-H1 quoted Tw strings, A2-H2 basename protectedFiles, A1-M2 invalid protectedFiles, A2-M5 [outline:none])
    const r24FixDir = join(scratch, "r24-fix");
    mkdirSync(join(r24FixDir, ".dsaf"), { recursive: true });
    mkdirSync(join(r24FixDir, "nested/deep"), { recursive: true });
    writeFileSync(join(r24FixDir, ".dsaf/rules.json"), JSON.stringify({ protectedFiles: ["tokens.css"] }));
    const r24ProtTok = join(r24FixDir, "nested/deep/tokens.css");
    writeFileSync(r24ProtTok, ".tok { transition: all 200ms; }\n");
    const r24Cmp = join(r24FixDir, "nested/Cmp.tsx");
    const r24CmpSrc = `<><button className="before:content-['transition-all'] after:content-['outline-none'] px-2">A</button><button className="[outline:none]">B</button></>\n`;
    writeFileSync(r24Cmp, r24CmpSrc);
    const r24FixRes = applyFloorFixes(r24FixDir);
    assert.equal(r24FixRes.protectedSkipped.length, 1, "R24 A2-H2: basename tokens.css must be protected");
    assert.equal(readFileSync(r24ProtTok, "utf8"), ".tok { transition: all 200ms; }\n");
    const r24CmpAfter = readFileSync(r24Cmp, "utf8");
    assert.match(r24CmpAfter, /before:content-\['transition-all'\] after:content-\['outline-none'\]/, "R24 A2-H1: quoted Tailwind content strings must remain untouched");
    assert.match(r24CmpAfter, /\[outline:none\] focus-visible:ring-2 focus-visible:ring-offset-2/, "R24 A2-M5: [outline:none] must be paired cleanly");
    writeFileSync(join(r24FixDir, ".dsaf/rules.json"), JSON.stringify({ protectedFiles: "not-an-array" }));
    assert.throws(() => planFloorFixes(r24FixDir), /protectedFiles must be an array of strings/);
  });

  section("r25", () => {
    // Round 25 regressions (A2-H3 bind:muted={false}, A2-H5 <style> in string, A2-M1 Svelte sibling class:focus-visible:ring-2, A4-L1 isDirectCliEntry)
    const r25FixDir = join(scratch, "r25-fix");
    mkdirSync(r25FixDir, { recursive: true });
    writeFileSync(
      join(r25FixDir, "App.svelte"),
      [
        '<script>const ex = "<style>.a { transition: all; }</style>";</script>',
        '<button class="outline-none" class:focus-visible:ring-2={true}>Ok</button>',
        '<video autoplay bind:muted={false} src="a.mp4"></video>',
      ].join("\n") + "\n"
    );
    const r25FixPlan = planFloorFixes(r25FixDir);
    assert.equal(r25FixPlan.filesPlanned, 0, "R25: fake <style>, Svelte sibling class:focus-visible:ring-2={true}, and bind:muted={false} skip must leave 0 auto-patches");
    assert.equal(
      r25FixPlan.manualSkipped.some((s) => s.ruleId === "dsaf/no-autoplay-unmuted"),
      true,
      "R25 A2-H3: bind:muted={false} must be skipped cleanly instead of duplicating muted attr"
    );
  });
  const dirSymType = process.platform === "win32" ? "junction" : "dir";
  const isWinSymPerm = (err) => process.platform === "win32" && (err?.code === "EPERM" || err?.code === "EACCES");
  section("r25-cli", () => {
    const r25FixSelfPath = fileURLToPath(FIX_MODULE_URL);
    const fixSymCli = join(scratch, "fix-sym.mjs");
    let fixCliSymOk = true;
    try {
      symlinkSync(r25FixSelfPath, fixSymCli);
    } catch (err) {
      if (isWinSymPerm(err)) fixCliSymOk = false;
      else throw err;
    }
    if (fixCliSymOk) {
      assert.equal(spawnSync(process.execPath, [fixSymCli, "--help"], { encoding: "utf8" }).status, 0);
    }
  });

  section("r26", () => {
    // Round 26 regressions (A2-H4 TW v4 functional/uppercase variants, A2-M5 cva/cn outline-none)
    const r26FixDir = join(scratch, "r26-fix");
    mkdirSync(r26FixDir, { recursive: true });
    writeFileSync(
      join(r26FixDir, "comp.tsx"),
      'export const b = cva("inline-flex outline-none");\nexport const c = cn("px-4 outline-none");\nexport const d = () => <div className="supports-(display:grid):transition-all group-hover/MyCard:transition-all group/MyCard:outline-none open:bg-primary" />;\n'
    );
    const r26FixPlan = applyFloorFixes(r26FixDir, { dryRun: false });
    assert.equal(r26FixPlan.afterFloor, 0, "R26 fix-floor must resolve cva/cn outline-none, and TW v4 variants");
    assert.match(readFileSync(join(r26FixDir, "comp.tsx"), "utf8"), /supports-\(display:grid\):transition(?!-)/);
  });

  section("r27", () => {
    // Round 27 (A2-H4 symlink escape / protectedFiles bypass / dangling .dsaf.bak symlink; A2-L1 manualSkipped for CSS-in-JS & inline style)
    const r27SymProj = join(scratch, "r27-sym-proj");
    const r27OutVictim = join(scratch, "r27-outside-victim.css");
    const r27DanglingBakTarget = join(scratch, "r27-bak-victim.txt");
    mkdirSync(join(r27SymProj, "src"), { recursive: true });
    mkdirSync(join(r27SymProj, "protected-dir"), { recursive: true });
    mkdirSync(join(r27SymProj, ".dsaf"), { recursive: true });
    writeFileSync(r27OutVictim, ".v { outline: none; }\n");
    writeFileSync(join(r27SymProj, "protected-dir/tokens.css"), ".t { outline: none; }\n");
    writeFileSync(join(r27SymProj, ".dsaf/rules.json"), JSON.stringify({ protectedFiles: ["protected-dir/**"] }));
    writeFileSync(join(r27SymProj, "src/ok.css"), ".ok { transition: all 200ms; } .ok.is-on { color: red; }\n");
    const trySymFile = (target, link) => {
      try {
        symlinkSync(target, link, "file");
        return true;
      } catch (err) {
        if (isWinSymPerm(err)) return false;
        throw err;
      }
    };
    trySymFile(r27DanglingBakTarget, join(r27SymProj, "src/ok.css.dsaf.bak"));
    trySymFile(r27OutVictim, join(r27SymProj, "src/leak.css"));
    trySymFile(join(r27SymProj, "protected-dir/tokens.css"), join(r27SymProj, "src/bypass.css"));
    const r27FixRes = applyFloorFixes(r27SymProj, { dryRun: false, backup: true });
    assert.equal(r27FixRes.filesModified, 1, "Only regular src/ok.css must be modified");
    assert.equal(readFileSync(r27OutVictim, "utf8"), ".v { outline: none; }\n", "External symlink target must not be overwritten");
    assert.equal(readFileSync(join(r27SymProj, "protected-dir/tokens.css"), "utf8"), ".t { outline: none; }\n", "protectedFiles must not be bypassed via symlink");
    assert.equal(existsSync(r27DanglingBakTarget), false, "Dangling .dsaf.bak symlink must not create outside target");

    const r27ManualDir = join(scratch, "r27-manual-dir");
    mkdirSync(r27ManualDir, { recursive: true });
    writeFileSync(join(r27ManualDir, "styled.tsx"), "export const B = styled.div`outline: none; transition: all 200ms; width: 100vw;`;\n");
    writeFileSync(join(r27ManualDir, "inline.tsx"), 'export const I = () => <div tabIndex={0} style={{ outline: "none", transition: "all 200ms", width: "100vw" }} />;\n');
    writeFileSync(join(r27ManualDir, "page.html"), '<button style="outline: none; transition: all 200ms; width: 100vw;">Go</button>\n');
    const r27ManualPlan = planFloorFixes(r27ManualDir, { dryRun: true });
    assert.equal(r27ManualPlan.beforeFloor, 9);
    assert.equal(r27ManualPlan.filesPlanned, 0);
    assert.equal(r27ManualPlan.manualSkipped.length, 9, "Un-autofixable inline/CSS-in-JS Floor findings must populate manualSkipped");
  });

  section("dialects", () => {
    // Dialects: Less and MDX are checked but never edited (each fixable finding is listed with the reason); PostCSS is
    // fixed as CSS.
    const dialectFixDir = join(scratch, "dialect-fix");
    mkdirSync(dialectFixDir, { recursive: true });
    writeFileSync(join(dialectFixDir, "b.less"), "@w: 100vw;\n.b { outline: none; transition: all 200ms; width: 100vw; }\n");
    writeFileSync(join(dialectFixDir, "c.mdx"), '<button style={{ outline: "none" }}>Go</button>\n');
    writeFileSync(join(dialectFixDir, "d.pcss"), ".c { transition: all 200ms; } .c.is-on { color: red; }\n");
    writePage(dialectFixDir, "b", "c");
    const dialectPlan = planFloorFixes(dialectFixDir, { dryRun: true });
    assert.deepEqual(
      dialectPlan.manualSkipped.map((sk) => `${sk.file}:${sk.line}:${sk.ruleId}:${sk.reason}`).sort(),
      [
        "b.less:2:dsaf/no-100vw:dsaf fix does not edit .less files; fix by hand",
        "b.less:2:dsaf/no-outline-none-naked:dsaf fix does not edit .less files; fix by hand",
        "b.less:2:dsaf/no-transition-all:dsaf fix does not edit .less files; fix by hand",
        "c.mdx:1:dsaf/no-outline-none-naked:dsaf fix does not edit .mdx files; fix by hand",
      ]
    );
    assert.equal(dialectPlan.patchesPlanned, 1, "the PostCSS transition is fixed as CSS");
  });

  section("r28", () => {
    // Round 28 regressions (A2-H2 cva variants remediation, A2-L2 same-line size-[100vw] manualSkipped accounting)
    const r28Dir = join(scratch, "r28-fix");
    mkdirSync(r28Dir, { recursive: true });
    writeFileSync(
      join(r28Dir, "cva.tsx"),
      'export const btn = cva("px-4 py-2", { variants: { variant: { bad: "transition-all w-[100vw] outline-none open:bg-primary" } } });\nexport const M = () => <div className="w-[100vw] size-[100vw]" />;\n'
    );
    const r28Plan = applyFloorFixes(r28Dir, { dryRun: true });
    assert.equal(r28Plan.beforeFloor, 5, "R28 A2-H2/L2: 3 cva Floor + 2 same-line 100vw Floor findings");
    assert.deepEqual(
      r28Plan.manualSkipped.map((m) => `${m.line} ${m.ruleId}`).sort(),
      ["1 dsaf/no-100vw", "1 dsaf/no-transition-all", "2 dsaf/no-100vw", "2 dsaf/no-100vw"],
      "R28 A2-L2: both 100vw classes of one line must appear in manualSkipped, like the shared cva() classes"
    );
    const r28Applied = applyFloorFixes(r28Dir, { dryRun: false });
    assert.match(readFileSync(join(r28Dir, "cva.tsx"), "utf8"), /transition-all w-\[100vw\] outline-none focus-visible:ring-2 focus-visible:ring-offset-2 open:bg-primary/, "R28 A2-H2: cva variants must be patched cleanly");
    assert.equal(r28Applied.afterFloor, 4, "Only the manual findings remain unpatched");
  });

  section("r29", () => {
    // Round 29 (A2-M3, A2-M6, A2-H2)
    const r29Dir = join(scratch, "r29-fix");
    mkdirSync(r29Dir, { recursive: true });
    writeFileSync(join(r29Dir, "mix.html"), '<style>summary:focus { outline: none; }</style><div tabindex="0" style="outline: none;">X</div>\n');
    writeFileSync(join(r29Dir, "comb.css"), ".btn:focus > .label { outline: none; }\n.guard:focus:not(:focus-visible) > .label { outline: none; }\n");
    writeFileSync(join(r29Dir, "Btn.svelte"), '<button on:click|preventDefault|stopPropagation={go} class="transition-all open:bg-primary">Go</button>\n');
    writePage(r29Dir, "btn", "guard", "label");
    const r29Plan = planFloorFixes(r29Dir, { dryRun: true });
    assert.equal(r29Plan.beforeFloor, 4, "R29: 2 mix.html + 1 .btn:focus > .label + 1 Btn.svelte (guarded combinator ignored)");
    const mixPlan = r29Plan.files.find((p) => p.rel.endsWith("mix.html"));
    assert.ok(mixPlan, "mix.html should appear in r29Plan.files");
    assert.equal(mixPlan.skipped.length, 1, "R29 A2-M3: same-line inline outline:none must still appear in file skipped");
    assert.equal(r29Plan.manualSkipped.length, 1, "R29 A2-M3: same-line inline outline:none must still appear in manualSkipped");
    assert.equal(r29Plan.manualSkipped[0].line, 1);
    const r29Applied = applyFloorFixes(r29Dir, { dryRun: false });
    const combCssOut = readFileSync(join(r29Dir, "comb.css"), "utf8");
    assert.match(combCssOut, /\.btn:focus:not\(:focus-visible\) > \.label/, "R29 A2-M6: must scope ancestor :focus before combinator");
    assert.match(combCssOut, /\.btn:focus-visible > \.label \{/, "R29 A2-M6: must emit reachable .btn:focus-visible > .label");
    assert.match(readFileSync(join(r29Dir, "Btn.svelte"), "utf8"), /transition(?!-)/, "R29 A2-H2: Svelte chained modifiers element patched");
    assert.equal(r29Applied.afterFloor, 1, "Only manual inline style='outline: none' in mix.html remains");
  });

  section("r30", () => {
    // Round 30 (A2-L6): multi-<style> focus check across unscoped styles (0 edits), while <style scoped> must not cover unscoped <style>
    const r30Dir = join(scratch, "r30-fix");
    mkdirSync(r30Dir, { recursive: true });
    writeFileSync(
      join(r30Dir, "safe.html"),
      "<style>.btn:focus { outline: none; }</style>\n<style>.btn:focus-visible { outline: 2px solid var(--ring); }</style>\n"
    );
    writeFileSync(
      join(r30Dir, "Scoped.vue"),
      "<style>.btn:focus { outline: none; }</style>\n<style scoped>.btn:focus-visible { outline: 2px solid var(--ring); }</style>\n"
    );
    const r30Plan = planFloorFixes(r30Dir, { dryRun: true });
    assert.equal(r30Plan.beforeFloor, 1, "R30 A2-L6: only Scoped.vue unscoped <style> must fail");
    assert.equal(r30Plan.filesPlanned, 1);
    assert.ok(r30Plan.files[0].rel.endsWith("Scoped.vue"));
  });

  section("r31", () => {
    // Round 31 regressions (A2-H2 nested :focus ancestor, A2-M5 border:none base, A2-M6 cross-<style>, A2-M7 multi-decl ruleLine, A2-M8 non-zero ring-opacity-75)
    const r31Dir = join(scratch, "r31-fix");
    mkdirSync(r31Dir, { recursive: true });
    writeFileSync(
      join(r31Dir, "nested-anc.css"),
      ".btn:focus { .label { outline: none; } }\n.fv-only:focus-visible { .label { outline: none; } }\n.card {\n  .item:focus { outline: none; }\n}\n"
    );
    writeFileSync(
      join(r31Dir, "border-supp.css"),
      ".b1 { border: none; }\n.b1:focus { outline: none; border-color: blue; }\n.b2 { border: none; }\n.b2:focus { outline: none; }\n.b2:focus-visible { border-color: blue; }\n"
    );
    writeFileSync(
      join(r31Dir, "cross.html"),
      "<style>.safe:focus, .bad:focus { outline: none; }</style>\n<style>.safe:focus-visible { outline: 2px solid blue; }</style>\n"
    );
    writeFileSync(
      join(r31Dir, "multi-decl.css"),
      ".m:focus {\n  outline-style: none;\n  outline-width: 0;\n}\n"
    );
    writeFileSync(
      join(r31Dir, "OpacityBtn.tsx"),
      'export const A = () => <button aria-label="A" className="outline-none focus:ring-opacity-75" />;\nexport const B = () => <button aria-label="B" className="outline-none focus:ring-opacity-0" />;\n'
    );
    const r31Plan = planFloorFixes(r31Dir, { dryRun: true });
    const nestedPlan = r31Plan.files.find((f) => f.rel.endsWith("nested-anc.css"));
    assert.ok(nestedPlan, "R31 A2-H2: nested-anc.css must be planned");
    assert.equal(nestedPlan.skipped.length, 1, "R31 A2-H2: .btn:focus { .label } must be manually skipped once");
    assert.match(nestedPlan.skipped[0].reason, /nested rule inside :focus ancestor/i);
    assert.equal(nestedPlan.patchCount, 3, "R31 A2-H2: in-place :focus-visible replacement + .card .item:focus rewrite/insert");

    const r31Apply = applyFloorFixes(r31Dir, { dryRun: false });
    const nestedOut = readFileSync(join(r31Dir, "nested-anc.css"), "utf8");
    assert.doesNotMatch(nestedOut, /\.label:focus-visible/, "R31 A2-H2: must NOT insert .label:focus-visible inside .btn:focus");
    assert.match(nestedOut, /\.fv-only:focus-visible \{ \.label \{ outline: 2px solid/, "R31 A2-H2: .fv-only:focus-visible { .label } replaces in place");
    assert.match(nestedOut, /\.item:focus:not\(:focus-visible\)[\s\S]*\.item:focus-visible \{ outline: 2px solid/, "R31 A2-H2: .card { .item:focus } still patches cleanly");
    const r31Pass2 = applyFloorFixes(r31Dir, { dryRun: false });
    assert.equal(readFileSync(join(r31Dir, "nested-anc.css"), "utf8"), nestedOut, "R31 A2-H2: second pass must be idempotent");
    assert.equal(r31Pass2.files.length, 0);

    const crossOut = readFileSync(join(r31Dir, "cross.html"), "utf8");
    assert.match(crossOut, /\.bad:focus-visible \{/, "R31 A2-M6: inserts missing .bad:focus-visible");
    assert.equal((crossOut.match(/\.safe:focus-visible/g) || []).length, 1, "R31 A2-M6: must NOT duplicate .safe:focus-visible across <style>");

    const borderOut = readFileSync(join(r31Dir, "border-supp.css"), "utf8");
    assert.match(borderOut, /\.b1:focus-visible \{ outline: 2px solid/, "R31 A2-M5: b1:focus border-color only on base border:none is suppressed -> inserts visible outline");
    assert.match(borderOut, /\.b2:focus-visible \{ outline: 2px solid/, "R31 A2-M5: b2:focus-visible { border-color } alone is suppressed -> inserts visible outline");

    const multiPlan = r31Plan.files.find((f) => f.rel.endsWith("multi-decl.css"));
    assert.equal(multiPlan.skipped.length, 0, "R31 A2-M7: multi-declaration outline removal must produce 0 spurious skipped");

    const opOut = readFileSync(join(r31Dir, "OpacityBtn.tsx"), "utf8");
    assert.match(opOut, /outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus:ring-opacity-75/, "R31 A2-M8: ring-opacity-75 must patch");
    assert.match(opOut, /outline-none focus:ring-opacity-0/, "R31 A2-M8: ring-opacity-0 must stay skipped");
    assert.equal(r31Apply.afterFloor, 2, "R31: only nested .btn:focus { .label } + focus:ring-opacity-0 remain Floor");
  });

  section("r32", () => {
    // Round 32 regressions (A2-H1 @apply arbitrary utilities must patch validly without duplicate CSS collision)
    const r32Dir = join(scratch, "r32-fix");
    mkdirSync(r32Dir, { recursive: true });
    writeFileSync(
      join(r32Dir, "apply-arb.css"),
      ".card { @apply [transition:all] [outline:none]; } .card.is-on { color: red; }\n"
    );
    const r32Apply = applyFloorFixes(r32Dir, { dryRun: false });
    const r32CssOut = readFileSync(join(r32Dir, "apply-arb.css"), "utf8");
    assert.equal(r32Apply.afterFloor, 0, "R32 A2-H1: @apply arbitrary utilities must fix cleanly to afterFloor=0");
    assert.match(
      r32CssOut,
      /@apply transition \[outline:none\] focus-visible:ring-2 focus-visible:ring-offset-2;/,
      "R32 A2-H1: @apply [transition:all]/[outline:none] must patch without corrupting bracket syntax"
    );
  });

  section("r33", () => {
    // Round 33 regressions (A2-H2 & A2-L8: markup transition-[all] + safe skip for complex variants)
    const r33Dir = join(scratch, "r33-fix");
    mkdirSync(r33Dir, { recursive: true });
    writeFileSync(
      join(r33Dir, "card.tsx"),
      '<button aria-label="Card" className="hover:transition-[all] transition-[all_200ms] outline-none focus-visible:shadow-[0_0_0_2px_#005fcc] open:opacity-50" />\n'
    );
    const r33Apply = applyFloorFixes(r33Dir, { dryRun: false });
    const r33Out = readFileSync(join(r33Dir, "card.tsx"), "utf8");
    assert.match(r33Out, /hover:transition transition-\[all_200ms\]/, "R33 A2-H2/L8: exact transition-[all] patched while complex transition-[all_200ms] skipped");
    assert.equal(r33Apply.afterFloor, 1, "R33 A2-H2/M6/L8: only skipped transition-[all_200ms] remains Floor (shadow-[...] focus ring accepted)");
    assert.ok(r33Apply.manualSkipped.some((sk) => sk.ruleId === "dsaf/no-transition-all" && /transition-\[all_200ms\]/.test(sk.reason)));
  });

  section("r34", () => {
    // Round 34 (A2-M5 cross-file --ds-css @layer order & hierarchical sub-layers, A2-L6 @apply transition-[all]):
    const r34DsCssDir = join(scratch, "r34-dscss");
    mkdirSync(r34DsCssDir, { recursive: true });
    const r34DsCssFile = join(r34DsCssDir, "ds.css");
    writeFileSync(
      r34DsCssFile,
      `${"/* pad */\n".repeat(12)}@layer base { .btn:focus-visible { outline: 2px solid blue; } }\n`
    );
    writeFileSync(
      join(r34DsCssDir, "app.css"),
      "@layer utilities { .btn:focus { outline: none; color: red; } }\n"
    );
    const r34CrossApply = applyFloorFixes(join(r34DsCssDir, "app.css"), { dryRun: false, dsCss: [r34DsCssFile] });
    assert.equal(r34CrossApply.afterFloor, 0, "R34 A2-M5: cross-file lower @layer base must not falsely satisfy higher @layer utilities");
    assert.match(readFileSync(join(r34DsCssDir, "app.css"), "utf8"), /\.btn:focus-visible \{ outline: 2px solid/);

    writeFileSync(join(r34DsCssDir, "utils.css"), ".a { @apply transition-[all]; } .a.is-on { color: red; }\n");
    writePage(r34DsCssDir, "a", "btn");
    const r34UtilApply = applyFloorFixes(join(r34DsCssDir, "utils.css"), { dryRun: false });
    assert.equal(r34UtilApply.afterFloor, 0, "R34 A2-L6: @apply transition-[all] fixes to 0");
    assert.match(readFileSync(join(r34DsCssDir, "utils.css"), "utf8"), /@apply transition(?!-);/);
  });

  section("r36", () => {
    // Round 36 (R35-A2-H1 lower-layer unrelated !important & R35-A2-H4 conditional ring killer conflict):
    const r36FixDir = join(scratch, "r36-fix");
    mkdirSync(r36FixDir, { recursive: true });
    writeFileSync(
      join(r36FixDir, "layer.css"),
      "@layer base, components;\n@layer base { .btn:focus-visible { outline: 2px solid blue; box-shadow: none !important; } }\n@layer components { .btn:focus { color: red; outline: none; } }\n"
    );
    const r36LayerPlan = applyFloorFixes(join(r36FixDir, "layer.css"), { dryRun: false });
    assert.equal(r36LayerPlan.afterFloor, 0, "R36 A2-H1: fix-floor must add :focus-visible in @layer components instead of trusting lower @layer box-shadow: none !important");
    assert.match(readFileSync(join(r36FixDir, "layer.css"), "utf8"), /:focus-visible\s*\{\s*outline:\s*2px solid/);

    writeFileSync(
      join(r36FixDir, "RingKill.tsx"),
      'export const Btn = () => <button aria-label="Btn" className="focus:outline-none dark:focus-visible:ring-0" />;\n'
    );
    const r36RingPlan = planFloorFixes(join(r36FixDir, "RingKill.tsx"));
    assert.equal(r36RingPlan.patchesPlanned, 0, "R36 A2-H4: dark:focus-visible:ring-0 must skip auto-patching incomplete focus-visible:ring-2");
    assert.ok(r36RingPlan.manualSkipped.some((s) => /conflicting focus ring suppression/i.test(s.reason)));
  });

  section("r38+r39", () => {
    // Round 38 (R37-A2-M2 @apply dark:focus-visible:ring-0 + ring-transparent + R37-A2-M1 earlier box-shadow):
    const r38FixDir = join(scratch, "r38-fix");
    mkdirSync(r38FixDir, { recursive: true });
    writeFileSync(join(r38FixDir, "apply-dark.css"), ".btn { @apply outline-none dark:focus-visible:ring-0; }\n");
    const r38ApplyDark = planFloorFixes(join(r38FixDir, "apply-dark.css"));
    assert.equal(r38ApplyDark.patchesPlanned, 0, "R38 A2-M2: @apply dark:focus-visible:ring-0 must skip auto-patching");
    assert.ok(r38ApplyDark.manualSkipped.some((s) => /conflicting @apply focus ring suppression/i.test(s.reason)));

    writeFileSync(join(r38FixDir, "RingTrans.tsx"), 'export const Btn = () => <button className="outline-none ring-transparent">x</button>;\n');
    const r38RingTrans = planFloorFixes(join(r38FixDir, "RingTrans.tsx"));
    assert.equal(r38RingTrans.patchesPlanned, 0, "R38 A2-M2: unconditional ring-transparent must skip auto-patching");
    assert.ok(r38RingTrans.manualSkipped.some((s) => /conflicting focus ring suppression/i.test(s.reason)));

    writeFileSync(join(r38FixDir, "RingZero.tsx"), 'export const Btn = () => <button className="outline-none ring-0">x</button>;\n');
    const r38RingZero = applyFloorFixes(join(r38FixDir, "RingZero.tsx"), { dryRun: false });
    assert.equal(r38RingZero.afterFloor, 0, "R38 A2-M2: unconditional ring-0 should still patch cleanly with focus-visible:ring-2");

    writeFileSync(
      join(r38FixDir, "boxshadow-order.css"),
      ".btn:focus-visible { box-shadow: 0 0 0 3px #1d4ed8; }\n.btn:focus { outline: none; background: #eee; }\n"
    );
    assert.equal(planFloorFixes(join(r38FixDir, "boxshadow-order.css")).patchesPlanned, 0, "R38 A2-M1: earlier :focus-visible box-shadow must prevent duplicate rule insertion");

    // Round 39 (R38-A2-H1/H2 focus suppression awareness in fix-floor):
    writeFileSync(
      join(r38FixDir, "apply-border-imp.css"),
      ".btn { border: 0 !important; outline: none; }\n.btn:focus-visible { @apply border-2 border-blue-500; }\n"
    );
    const r39ApplyBorder = applyFloorFixes(join(r38FixDir, "apply-border-imp.css"), { dryRun: false });
    assert.equal(r39ApplyBorder.afterFloor, 0, "R39 A2-H1: fix-floor must patch .btn:focus-visible blocked by base border: 0 !important");
  });

  section("r41+r42+r43+r44+r46", () => {
    // Round 41 (R40-A2-M1 case-insensitive protectedFiles prefix + R40-A2-M2 direct !important preservation & sibling dedup):
    const r41FixDir = join(scratch, "r41-fix");
    mkdirSync(join(r41FixDir, ".dsaf"), { recursive: true });
    mkdirSync(join(r41FixDir, "src/DS"), { recursive: true });
    writeFileSync(join(r41FixDir, ".dsaf/rules.json"), JSON.stringify({ protectedFiles: ["src/ds"] }));
    writeFileSync(join(r41FixDir, "src/DS/btn.css"), ".btn { outline: none; }\n");
    if (process.platform === "darwin" || process.platform === "win32") {
      const r41ProtPlan = planFloorFixes(r41FixDir);
      assert.equal(r41ProtPlan.patchesPlanned, 0, "R41 A2-M1: src/ds prefix must protect src/DS/btn.css on case-insensitive FS");
      assert.equal(r41ProtPlan.protectedSkipped.length, 1);
    }

    const r41ImpOverrideCss = join(r41FixDir, "imp-override.css");
    writeFileSync(r41ImpOverrideCss, ".btn { outline: none !important; }\n.btn:focus-visible { outline: 0 !important; }\n");
    const r41ImpApply = applyFloorFixes(r41ImpOverrideCss, { dryRun: false });
    assert.equal(r41ImpApply.afterFloor, 0, "R41 A2-M2: direct :focus-visible repair must preserve !important against base !important");
    assert.match(readFileSync(r41ImpOverrideCss, "utf8"), /\.btn:focus-visible \{ outline: 2px solid [^;]+ !important; outline-offset: 2px; \}/);

    const r41CoexistCss = join(r41FixDir, "coexist.css");
    writeFileSync(r41CoexistCss, ".btn:focus { outline: none !important; }\n.btn:focus-visible { outline: 0 !important; }\n");
    const r41CoexistApply = applyFloorFixes(r41CoexistCss, { dryRun: false });
    assert.equal(r41CoexistApply.afterFloor, 0, "R41 A2-M2: coexisting :focus + :focus-visible outline:0 !important must fix cleanly");
    assert.equal((readFileSync(r41CoexistCss, "utf8").match(/\.btn:focus-visible\b/g) || []).length, 1, "R41 A2-M2: must NOT insert duplicate .btn:focus-visible rule");

    // Round 42 (R41-A2-M4 deduplicate repeated scheduled :focus-visible fallback + R41-A2-M3 external partial @layer topo order):
    const r42MultiCss = join(r41FixDir, "multi-nonrewritable.css");
    writeFileSync(r42MultiCss, ".btn:focus { color: red; outline: none; }\n.btn:focus { color: blue; outline: none; }\n");
    const r42MultiApply = applyFloorFixes(r42MultiCss, { dryRun: false });
    assert.equal(r42MultiApply.afterFloor, 0, "R42 A2-M4: multiple non-rewritable :focus rules must fix cleanly");
    assert.equal(r42MultiApply.manualSkipped.length, 0, "R43 A2-L1: coalesced fallback must credit all inherited lines in patchedCounts");
    assert.equal(
      (readFileSync(r42MultiCss, "utf8").match(/\.btn:focus-visible\b/g) || []).length,
      1,
      "R42 A2-M4: must insert .btn:focus-visible fallback only once after final rule"
    );

    const r42LayerDs = join(r41FixDir, "layer-ds.css");
    const r42LayerApp = join(r41FixDir, "layer-app.css");
    writeFileSync(r42LayerDs, "@layer components { .btn:focus-visible { outline: 2px solid #1d4ed8; } }\n");
    writeFileSync(r42LayerApp, "@layer base, components;\n@layer base { .btn:focus { color: red; outline: none; } }\n");
    const r42LayerPlan = planFloorFixes(r42LayerApp, { dsCss: [r42LayerDs] });
    assert.equal(r42LayerPlan.patchesPlanned, 0, "R42 A2-M3: fix-floor must recognize external higher-layer :focus-visible");

    // Round 43 (R42-A2-H4 @apply suppressed by CSS box-shadow, R42-A2-M10 transition: all!important):
    const r43ApplyBoxSup = join(r41FixDir, "apply-box-sup.css");
    writeFileSync(
      r43ApplyBoxSup,
      ".btn { @apply outline-none focus-visible:ring-2; box-shadow: none !important; }\n.btn2 { @apply outline-none; box-shadow: none !important; }\n"
    );
    const r43ApplyBoxRes = applyFloorFixes(r43ApplyBoxSup, { dryRun: false });
    assert.equal(r43ApplyBoxRes.afterFloor, 0, "R43 A2-H4: suppressed @apply ring must fall back to focus-visible:outline-2");
    assert.match(readFileSync(r43ApplyBoxSup, "utf8"), /focus-visible:outline-2/);

    const r43ApplyUnrecov = join(r41FixDir, "apply-unrecov.css");
    writeFileSync(
      r43ApplyUnrecov,
      ".btn { @apply outline-none focus-visible:ring-2; box-shadow: none !important; outline: none !important; }\n"
    );
    const r43UnrecovPlan = planFloorFixes(r43ApplyUnrecov);
    assert.equal(r43UnrecovPlan.patchesPlanned, 0, "R43 A2-H4: unrecoverable CSS outline + box-shadow suppression must skip safely");
    assert.ok(r43UnrecovPlan.manualSkipped.length >= 1, "R43 A2-H4: unrecoverable @apply suppression must report manualSkipped");

    const r43TransImp = join(r41FixDir, "trans-imp.css");
    writeFileSync(r43TransImp, ".card { transition: all!important; } .card.is-on { color: red; }\n.chip { transition: all 0.2s ease!important; } .chip.is-on { color: red; }\n");
    writePage(r41FixDir, "card", "chip", "btn", "btn2");
    const r43TransRes = applyFloorFixes(r43TransImp, { dryRun: false });
    assert.equal(r43TransRes.patchesApplied, 2, "R43 A2-M10: transition: all!important and timed all!important must both patch");
    assert.doesNotMatch(readFileSync(r43TransImp, "utf8"), /\btransition(?:-property)?:\s*all/i);
    const implicitAll = join(r41FixDir, "trans-implicit.css");
    writeFileSync(implicitAll, ".card { transition: 0.2s ease; } .card.is-on { color: red; background-color: blue; }\n");
    assert.equal(applyFloorFixes(implicitAll, { dryRun: false }).patchesApplied, 1, "implicit-all transition must patch like the scanner flags it");
    assert.match(readFileSync(implicitAll, "utf8"), /transition: color 0\.2s ease, background-color 0\.2s ease/);

    // Round 44 (R43-A2-H9 !shadow-none / [box-shadow:none]! conflict detection):
    const r44TwShadow = join(r41FixDir, "tw-shadow-conflict.tsx");
    writeFileSync(
      r44TwShadow,
      [
        'export const A = () => <button className="!shadow-none outline-none">A</button>;',
        'export const B = () => <button className="[box-shadow:none]! outline-none">B</button>;',
        'export const C = () => <button className="shadow-none outline-none">C</button>;',
      ].join("\n") + "\n"
    );
    const r44TwRes = applyFloorFixes(r44TwShadow, { dryRun: false });
    assert.equal(r44TwRes.patchesApplied, 1, "R44 A2-H9: only base shadow-none must auto-patch while !shadow-none & [box-shadow:none]! skip");
    assert.ok(r44TwRes.manualSkipped.length >= 2, "R44 A2-H9: conflicting !shadow-none & [box-shadow:none]! must report manualSkipped");
    const r44TwBody = readFileSync(r44TwShadow, "utf8");
    assert.doesNotMatch(r44TwBody, /!shadow-none[^\n]*focus-visible:ring-2/);
    assert.doesNotMatch(r44TwBody, /\[box-shadow:none\]![^\n]*focus-visible:ring-2/);
    assert.match(r44TwBody, /shadow-none outline-none focus-visible:ring-2/);

    const r44ApplyShadow = join(r41FixDir, "apply-shadow-conflict.css");
    writeFileSync(r44ApplyShadow, ".btn { @apply outline-none [box-shadow:none]!; }\n");
    const r44ApplyPlan = planFloorFixes(r44ApplyShadow);
    assert.equal(r44ApplyPlan.patchesPlanned, 0, "R44 A2-H9: @apply [box-shadow:none]! conflict must skip");
    assert.ok(r44ApplyPlan.manualSkipped.length >= 1);

    // Round 46 (R45 A2-H1 light-dark/color-mix zero-alpha focus outline detection + remediation):
    const r46ZeroMixCss = join(r41FixDir, "zero-mix-focus.css");
    writeFileSync(r46ZeroMixCss, ".b:focus { outline: none; }\n.b:focus-visible { outline: 2px solid light-dark(transparent, #1d4ed8); }\n");
    const r46ZeroMixRes = applyFloorFixes(r46ZeroMixCss, { dryRun: false });
    assert.ok(r46ZeroMixRes.patchesApplied >= 1, "R46 A2-H1: invisible light-dark focus outline must be remediated");
    assert.equal(r46ZeroMixRes.afterFloor, 0, "R46 A2-H1: remediated light-dark focus outline must pass Floor");
  });

  section("r47", () => {
    // Round 47 (A2-M6 externalCssBlocks merged into allCandidateBlocks in buildFocusReplacementEdits):
    const r47ExtDir = join(scratch, "r47-ext-ds");
    mkdirSync(r47ExtDir, { recursive: true });
    const r47DsCss = join(r47ExtDir, "ds.css");
    writeFileSync(
      r47DsCss,
      [
        ".ext-btn:focus-visible { outline: 2px solid #005fcc; outline-offset: 2px; }",
        ".ext-imp:focus { outline: none !important; box-shadow: 0 0 0 2px #005fcc; }",
      ].join("\n") + "\n"
    );
    const r47CompCss = join(r47ExtDir, "comp.css");
    writeFileSync(
      r47CompCss,
      [
        ".ext-btn:focus { outline: none; }",
        ".ext-imp:focus-visible { outline: none; box-shadow: none; }",
      ].join("\n") + "\n"
    );
    const r47ExtRes = applyFloorFixes(r47CompCss, { dryRun: false, dsCss: [r47DsCss] });
    assert.equal(r47ExtRes.afterFloor, 0, "R47 A2-M6: fix-floor with --ds-css must remediate to 0 Floor violations");
    const r47CompAfter = readFileSync(r47CompCss, "utf8");
    assert.doesNotMatch(r47CompAfter, /\.ext-btn:focus-visible/, "R47 A2-M6: must not insert duplicate .ext-btn:focus-visible already provided by --ds-css");
    assert.match(r47CompAfter, /\.ext-imp:focus-visible\s*\{[^}]*!important/, "R47 A2-M6: must emit !important when --ds-css has .ext-imp:focus { outline: none !important }");
  });

  section("r48", () => {
    // Round 48 (A2-H1 external suppression rules in --ds-css without visible focus indicator):
    const r48ExtDir = join(scratch, "r48-ext-supp");
    mkdirSync(r48ExtDir, { recursive: true });
    const r48DsCss = join(r48ExtDir, "ds.css");
    writeFileSync(
      r48DsCss,
      [
        ".ext-base { border: 0 !important; box-shadow: none !important; }",
        ".ext-fv-fail:focus-visible { box-shadow: none !important; outline: none; }",
        ".ext-only-imp:focus { outline: none !important; }",
      ].join("\n") + "\n"
    );
    const r48CompCss = join(r48ExtDir, "comp.css");
    writeFileSync(
      r48CompCss,
      [
        ".ext-base:focus-visible { outline: none; box-shadow: 0 0 0 2px #005fcc; }",
        ".ext-fv-fail:focus { outline: none; }",
        ".ext-only-imp:focus-visible { outline: none; }",
      ].join("\n") + "\n"
    );
    const r48PreCheck = checkTarget(r48CompCss, { tier: "floor", dsCss: [r48DsCss] });
    assert.equal(r48PreCheck.counts.floor, 3, "R48 A2-H1: external base/focus suppressions must trigger Floor violations before fix");
    const r48ExtRes = applyFloorFixes(r48CompCss, { dryRun: false, dsCss: [r48DsCss] });
    assert.equal(r48ExtRes.afterFloor, 0, "R48 A2-H1: fix-floor with external suppression --ds-css must remediate to 0 Floor violations");
    const r48CompAfter = readFileSync(r48CompCss, "utf8");
    assert.match(r48CompAfter, /\.ext-only-imp:focus-visible\s*\{[^}]*outline:[^;]*!important/, "R48 A2-H1: must emit !important against external .ext-only-imp:focus { outline: none !important }");
  });

  section("r52", () => {
    // Round 52 (R52-A2-M4 @apply autofix must re-evaluate border/box-shadow suppression for candidate focus-visible:ring-2):
    const r52AppDir = join(scratch, "r52-apply-boximp");
    mkdirSync(r52AppDir, { recursive: true });
    const r52AppCss = join(r52AppDir, "btn.css");
    writeFileSync(r52AppCss, ".btn { @apply outline-none; }\n.btn:focus { box-shadow: none !important; }\n");
    const r52AppRes = applyFloorFixes(r52AppCss, { dryRun: false });
    assert.equal(r52AppRes.afterFloor, 0, "R52 A2-M4: @apply outline-none with .btn:focus { box-shadow: none !important } must fall back to safe focus recovery");
    const r52AppAfter = readFileSync(r52AppCss, "utf8");
    assert.doesNotMatch(r52AppAfter, /focus-visible:ring-2/, "R52 A2-M4: must NOT insert focus-visible:ring-2 when box-shadow is !important-suppressed");
    assert.match(r52AppAfter, /focus-visible:outline-/, "R52 A2-M4: must insert outline focus recovery when box-shadow is !important-suppressed");
  });

  section("r53+r54+r55", () => {
    // Round 53 (R53-A2-H1 conditional @apply focus recovery + R53-A2-M1 has-focus pairing):
    const r53Dir = join(scratch, "r53-fixes");
    mkdirSync(r53Dir, { recursive: true });
    writePage(r53Dir, "a", "b", "c");
    const r53ValidCondCss = join(r53Dir, "valid-cond.css");
    const r53ValidCondSrc =
      ".a { @apply dark:focus:outline-none dark:focus-visible:ring-2; }\n.b { @apply dark:focus:outline-none dark:focus-visible:outline-2; }\n.c:focus-visible { @apply dark:outline-none dark:ring-2; }\n";
    writeFileSync(r53ValidCondCss, r53ValidCondSrc);
    const r53ValidCondRes = applyFloorFixes(r53ValidCondCss, { dryRun: false });
    assert.equal(r53ValidCondRes.beforeFloor, 0, "R53 A2-H1: valid conditional @apply rules must have beforeFloor=0");
    assert.equal(r53ValidCondRes.patchesApplied, 0, "R53 A2-H1: must NOT mutate valid conditional @apply rules");
    assert.equal(readFileSync(r53ValidCondCss, "utf8"), r53ValidCondSrc);

    const r53NakedCondCss = join(r53Dir, "naked-cond.css");
    writeFileSync(r53NakedCondCss, ".a { @apply dark:focus:outline-none; }\n");
    const r53NakedCondRes = applyFloorFixes(r53NakedCondCss, { dryRun: false });
    assert.equal(r53NakedCondRes.afterFloor, 0, "R53 A2-H1: naked dark:focus:outline-none must fix to 0 Floor");
    assert.match(readFileSync(r53NakedCondCss, "utf8"), /dark:focus-visible:ring-2 dark:focus-visible:ring-offset-2/);

    const r53HasOkTsx = join(r53Dir, "HasOk.tsx");
    const r53HasOkSrc = '<div className="has-focus:outline-none has-focus-visible:ring-2" />\n';
    writeFileSync(r53HasOkTsx, r53HasOkSrc);
    const r53HasOkRes = applyFloorFixes(r53HasOkTsx, { dryRun: false });
    assert.equal(r53HasOkRes.beforeFloor, 0, "R53 A2-M1: has-focus:outline-none has-focus-visible:ring-2 must have beforeFloor=0");
    assert.equal(r53HasOkRes.patchesApplied, 0);

    const r53HasNakedTsx = join(r53Dir, "HasNaked.tsx");
    writeFileSync(r53HasNakedTsx, '<div className="has-focus:outline-none" />\n');
    const r53HasNakedRes = applyFloorFixes(r53HasNakedTsx, { dryRun: false });
    assert.equal(r53HasNakedRes.afterFloor, 0, "R53 A2-M1: naked has-focus:outline-none must repair with focus-within:ring-2");
    assert.match(readFileSync(r53HasNakedTsx, "utf8"), /focus-within:ring-2 focus-within:ring-offset-2/);

    // Round 54 (#9): group-focus* / peer-focus* variants must stay untouched when valid and preserve prefix when repaired
    const r54ValidRel = join(r53Dir, "RelOk.html");
    const r54ValidRelSrc = '<button class="group-focus-visible:outline-none group-focus-visible:ring-2 group-focus:outline-none group-focus:ring-2">Go</button>\n';
    writeFileSync(r54ValidRel, r54ValidRelSrc);
    const r54ValidRelRes = applyFloorFixes(r54ValidRel, { dryRun: false });
    assert.equal(r54ValidRelRes.beforeFloor, 0, "R54 #9: valid group-focus-visible & group-focus pairs must have beforeFloor=0");
    assert.equal(r54ValidRelRes.patchesApplied, 0);
    assert.equal(readFileSync(r54ValidRel, "utf8"), r54ValidRelSrc);

    const r106RelGrp = join(r53Dir, "R106RelGrp.html");
    writeFileSync(r106RelGrp, '<button class="focus:outline-none group-focus:ring-2">Go</button>\n');
    const r106RelGrpRes = applyFloorFixes(r106RelGrp, { dryRun: false });
    assert.equal(r106RelGrpRes.beforeFloor, 1, "R106 A3-3: focus:outline-none group-focus:ring-2 must report beforeFloor=1");
    assert.equal(r106RelGrpRes.afterFloor, 0, "R106 A3-3: focus:outline-none group-focus:ring-2 must repair cleanly to afterFloor=0");

    for (const [fn, eol] of [["R106LcLf.tsx", "\n"], ["R106LcCrlf.tsx", "\r\n"]]) {
      const fp = join(r53Dir, fn);
      writeFileSync(fp, `const A = () => <div className={"text-sm \\${eol}transition-all open:bg-primary"} />;${eol}`);
      const lcRes = applyFloorFixes(fp, { dryRun: false });
      assert.equal(lcRes.beforeFloor, 1, `R106 A3-6 (${fn}): expected beforeFloor=1`);
      assert.equal(lcRes.afterFloor, 0, `R106 A3-6 (${fn}): expected afterFloor=0`);
      assert.equal(lcRes.filesModified, 1, `R106 A3-6 (${fn}): expected filesModified=1`);
      assert.match(readFileSync(fp, "utf8"), /transition open/);
    }

    const r54NakedRel = join(r53Dir, "RelNaked.html");
    writeFileSync(r54NakedRel, '<button class="group-focus-within:outline-none dark:group-focus-within/card:outline-none">Go</button>\n');
    const r54NakedRelRes = applyFloorFixes(r54NakedRel, { dryRun: false });
    assert.equal(r54NakedRelRes.afterFloor, 0, "R54 #9: naked group-focus-within/named removals must fix to 0 Floor");
    const r54FixedRel = readFileSync(r54NakedRel, "utf8");
    assert.match(r54FixedRel, /group-focus-within:ring-2 group-focus-within:ring-offset-2/);
    assert.match(r54FixedRel, /dark:group-focus-within\/card:ring-2 dark:group-focus-within\/card:ring-offset-2/);
    assert.doesNotMatch(r54FixedRel, /:focus-visible:ring-2/);

    // Round 55 (#3 group-has/peer-has/in-focus + #7 TSX braceExprs + #8 uppercase Tailwind):
    const r55ValidV4 = join(r53Dir, "V4Ok.tsx");
    const r55ValidV4Src = '<button className="group-has-[:focus]:outline-none group-has-[:focus-visible]:ring-2 peer-has-focus:outline-none peer-has-focus-visible:ring-2 in-focus-visible:outline-none in-focus-visible:ring-2">Go</button>\n';
    writeFileSync(r55ValidV4, r55ValidV4Src);
    const r55ValidV4Res = applyFloorFixes(r55ValidV4, { dryRun: false });
    assert.equal(r55ValidV4Res.beforeFloor, 0, "R55 #3: valid TW v4 group-has/peer-has/in-focus pairs must have beforeFloor=0");
    assert.equal(r55ValidV4Res.patchesApplied, 0);
    assert.equal(readFileSync(r55ValidV4, "utf8"), r55ValidV4Src);

    const r55NakedV4 = join(r53Dir, "V4Naked.tsx");
    writeFileSync(r55NakedV4, '<button className="group-has-[:focus]:outline-none peer-has-focus:outline-none in-focus-within:outline-none">Go</button>\n');
    const r55NakedV4Res = applyFloorFixes(r55NakedV4, { dryRun: false });
    assert.equal(r55NakedV4Res.afterFloor, 0, "R55 #3: naked TW v4 relational removals must fix to 0 Floor");
    const r55FixedV4 = readFileSync(r55NakedV4, "utf8");
    assert.match(r55FixedV4, /group-has-\[:focus\]:ring-2 group-has-\[:focus\]:ring-offset-2/);
    assert.match(r55FixedV4, /peer-has-focus:ring-2 peer-has-focus:ring-offset-2/);
    assert.match(r55FixedV4, /in-focus-within:ring-2 in-focus-within:ring-offset-2/);
    assert.doesNotMatch(r55FixedV4, /group-has-\[:focus\]:focus-visible:/);
    assert.doesNotMatch(r55FixedV4, /in-focus-within:focus-visible:/);

    const r55TsxText = join(r53Dir, "TsxTextCmt.tsx");
    writeFileSync(r55TsxText, 'export const X = () => (<><p>/* note</p>\n<button className="outline-none transition-[ALL] open:bg-primary">Go</button>\n<p>*/</p></>);\n');
    const r55TsxTextRes = applyFloorFixes(r55TsxText, { dryRun: false });
    assert.equal(r55TsxTextRes.beforeFloor, 2, "R55 #7/#8: TSX JSX text /* + uppercase transition-[ALL] must detect both Floor findings");
    assert.equal(r55TsxTextRes.afterFloor, 0, "R55 #7/#8: must repair to 0 Floor");
    const r55FixedTsx = readFileSync(r55TsxText, "utf8");
    assert.match(r55FixedTsx, /focus-visible:ring-2/);
    assert.match(r55FixedTsx, /\btransition(?!-)\b/);
  });

  section("r56", () => {
    // Round 56 (A2-H1 quoted Tailwind variants uncorrupted, A2-H2 valid ! modifier order, A2-H3 skip @keyframes):
    const r56Dir = join(scratch, "r56-h1-h2-h3");
    mkdirSync(r56Dir, { recursive: true });
    const r56CssQ = join(r56Dir, "quoted.css");
    writeFileSync(
      r56CssQ,
      [
        '.btn-a { @apply data-[state="open"]:outline-none; }',
        '.btn-b { @apply group-[data-state="open":focus]:outline-none; }',
        '.imp-stmt:focus-visible { @apply outline-none !important; box-shadow: none !important; }',
        '.imp-tok:focus-visible { @apply !outline-none; box-shadow: none !important; }',
        '.imp-dark:focus-visible { @apply dark:!outline-none; box-shadow: none !important; }',
      ].join("\n") + "\n"
    );
    const r56TsxQ = join(r56Dir, "Quoted.tsx");
    writeFileSync(r56TsxQ, 'export const M = () => <button className="data-[state=\'open\']:outline-none">Menu</button>;\n');
    const r56KfHtml = join(r56Dir, "kf.html");
    writeFileSync(r56KfHtml, '<style>@keyframes pulse{0%{outline:none}100%{outline:none}}.btn{outline:none}</style><button class="btn">Ok</button>\n');

    const r56Res = applyFloorFixes(r56Dir, { dryRun: false, rules: ["dsaf/no-outline-none-naked"] });
    assert.equal(r56Res.afterFloor, 0, "R56 A2-H1..H3: all fix-floor cases must remediate cleanly to afterFloor=0");

    const fixedCssQ = readFileSync(r56CssQ, "utf8");
    assert.doesNotMatch(fixedCssQ, /______/, "R56 A2-H1: must never write masked ______ into @apply");
    assert.match(fixedCssQ, /data-\[state="open"\]:focus-visible:ring-2/, "R56 A2-H1: @apply data-[state=\"open\"] unmasked");
    assert.match(fixedCssQ, /group-\[data-state="open":focus\]:ring-2/, "R56 A2-H1: @apply group-[data-state=\"open\":focus] unmasked");
    assert.doesNotMatch(fixedCssQ, /!(?:dark:)?focus-visible:outline-2/, "R56 A2-H2: must never place ! before focus variant");
    assert.match(fixedCssQ, /focus-visible:!outline-2\b/, "R56 A2-H2: @apply !outline-none emits focus-visible:!outline-2");
    assert.match(fixedCssQ, /dark:focus-visible:!outline-2\b/, "R56 A2-H2: @apply dark:!outline-none emits dark:focus-visible:!outline-2");
    assert.match(fixedCssQ, /\.imp-stmt:focus-visible \{ @apply outline-none focus-visible:outline-2 focus-visible:outline-offset-2 !important;/, "R56 A2-H2: statement !important keeps clean utility inside @apply ... !important");

    const fixedTsxQ = readFileSync(r56TsxQ, "utf8");
    assert.doesNotMatch(fixedTsxQ, /______/, "R56 A2-H1: JSX data-[state='open'] must stay unmasked");
    assert.match(fixedTsxQ, /data-\[state='open'\]:focus-visible:ring-2/, "R56 A2-H1: JSX quoted variant patched cleanly");

    const fixedKfHtml = readFileSync(r56KfHtml, "utf8");
    assert.doesNotMatch(fixedKfHtml, /(?:0%|100%):focus-visible/, "R56 A2-H3: must not corrupt @keyframes with 0%:focus-visible rules");
    assert.match(fixedKfHtml, /\.btn:focus-visible\b/, "R56 A2-H3: sibling .btn still gets :focus-visible patch");
  });

  section("r57", () => {
    // R57 A2-H2: focusTargetOrder preservation in fix-floor (focus-visible:*:outline-none & @apply)
    const r57Dir = join(scratch, "r57-a2-h2");
    mkdirSync(r57Dir, { recursive: true });
    const r57Tsx = join(r57Dir, "Order.tsx");
    const r57Css = join(r57Dir, "order.css");
    writeFileSync(r57Tsx, 'export const C = () => <div className="focus-visible:*:outline-none">Ok</div>;\n');
    writeFileSync(r57Css, ".btn { @apply focus-visible:*:outline-none; }\n");
    const r57Res = applyFloorFixes(r57Dir, { dryRun: false, rules: ["dsaf/no-outline-none-naked"] });
    assert.equal(r57Res.beforeFloor, 2, "R57 A2-H2: both TSX and CSS focus-visible:*:outline-none must detect");
    assert.equal(r57Res.afterFloor, 0, "R57 A2-H2: both TSX and CSS must remediate to 0 Floor");
    assert.match(readFileSync(r57Tsx, "utf8"), /focus-visible:\*:ring-2 focus-visible:\*:ring-offset-2/);
    assert.match(readFileSync(r57Css, "utf8"), /focus-visible:\*:ring-2 focus-visible:\*:ring-offset-2/);
  });

  section("r60", () => {
    // R60 parity (#9 CSS --icon-hint: <svg> & #3 <style jsx> comment safety):
    const r60Dir = join(scratch, "r60-css-jsx");
    mkdirSync(r60Dir, { recursive: true });
    const r60Css = join(r60Dir, "r60.css");
    const r60Tsx = join(r60Dir, "R60Hero.tsx");
    writeFileSync(
      r60Css,
      ":root { --icon-hint: <svg>; }\n/* .dead { transition: all 200ms; } */\n.btn { transition: all 200ms; } .btn.is-on { color: red; }\n"
    );
    const r60CssRes = applyFloorFixes(r60Css, { dryRun: false });
    assert.equal(r60CssRes.beforeFloor, 1, "R60 #9: CSS --icon-hint: <svg> must not disable comment stripping before transition fix");
    assert.equal(r60CssRes.afterFloor, 0, "R60 #9: CSS transition: all must remediate cleanly to 0 Floor");
    const r60CssAfter = readFileSync(r60Css, "utf8");
    assert.match(r60CssAfter, /\/\* \.dead \{ transition: all 200ms; \} \*\//, "R60 #9: CSS comment must stay untouched");
    assert.match(r60CssAfter, /\.btn \{ transition: color 200ms, background-color 200ms, border-color 200ms, box-shadow 200ms, opacity 200ms, transform 200ms; \}/, "R60 #9: live .btn transition: all must be patched");

    writeFileSync(
      r60Tsx,
      "export const H = () => <style jsx>{`\n/* .dead { transition: all 200ms; } */\n.btn { transition: all 200ms; } .btn.is-on { color: red; }\n`}</style>;\n"
    );
    const r60TsxRes = applyFloorFixes(r60Tsx, { dryRun: false });
    assert.equal(r60TsxRes.beforeFloor, 1, "R60 #3: <style jsx> commented transition must be skipped");
    assert.equal(r60TsxRes.afterFloor, 0, "R60 #3: <style jsx> live .btn transition: all must remediate to 0 Floor");
    const r60TsxAfter = readFileSync(r60Tsx, "utf8");
    assert.match(r60TsxAfter, /\/\* \.dead \{ transition: all 200ms; \} \*\//, "R60 #3: <style jsx> comment must stay untouched");
    assert.match(r60TsxAfter, /\.btn \{ transition: color 200ms, background-color 200ms, border-color 200ms, box-shadow 200ms, opacity 200ms, transform 200ms; \}/, "R60 #3: <style jsx> live .btn transition: all must be patched");
  });

  section("r61", () => {
    // R61 (#1 single-line quoted <style jsx> focus insert, #2 <style jsx> template interpolation, #8 cascade !important block):
    {
      const r61Dir = join(scratch, "r61-fixes");
      mkdirSync(r61Dir, { recursive: true });
      const styleDqFile = join(r61Dir, "StyleDq.jsx");
      writeFileSync(styleDqFile, 'export const A = () => <style jsx>{".btn:focus { outline: none; }"}</style>;\n');
      const dqRes = applyFloorFixes(styleDqFile, { dryRun: false });
      assert.equal(dqRes.afterFloor, 0, "R61 #1: single-line <style jsx>{\"...\"} must remediate cleanly to 0 Floor");
      const dqAfter = readFileSync(styleDqFile, "utf8");
      assert.match(
        dqAfter,
        /^export const A = \(\) => <style jsx>\{"[^"\n]*:focus:not\(:focus-visible\)[^"\n]*:focus-visible[^"\n]*"\}<\/style>;\n$/,
        `R61 #1: quoted <style jsx> must not inject raw newline into string literal: ${dqAfter}`
      );

      const styleTplFile = join(r61Dir, "StyleTpl.tsx");
      const tplOrig = "export const B = ({ t }: { t: string }) => <style jsx>{`.box { transition: all ${t} ease; }`}</style>;\n";
      writeFileSync(styleTplFile, tplOrig);
      const tplRes = applyFloorFixes(styleTplFile, { dryRun: false });
      assert.equal(tplRes.patchesApplied, 0, "R61 #2: <style jsx> transition: all ${t} must not delete interpolation");
      assert.ok(tplRes.manualSkipped.length >= 1, "R61 #2: <style jsx> interpolated transition: all must report manualSkipped");
      assert.equal(readFileSync(styleTplFile, "utf8"), tplOrig, "R61 #2: original ${t} source must remain intact");

      const impDir = join(r61Dir, "cascade-imp");
      mkdirSync(impDir, { recursive: true });
      const dsImpFile = join(impDir, "ds.css");
      const appImpFile = join(impDir, "app.css");
      const appImpOrig = ".btn:focus { outline: none; color: red; }\n";
      writeFileSync(dsImpFile, ".btn { outline: none !important; }\n");
      writeFileSync(appImpFile, appImpOrig);
      const impRes = applyFloorFixes(appImpFile, { dryRun: false, dsCss: [dsImpFile] });
      assert.equal(impRes.beforeFloor, 1);
      assert.equal(impRes.afterFloor, 1);
      assert.equal(impRes.patchesApplied, 0, "R61 #8: unrecoverable cascade !important must not emit ineffective non-!important :focus-visible rule");
      assert.equal(impRes.manualSkipped.length, 1, "R61 #8: cascade !important block must record manualSkipped");
      assert.equal(readFileSync(appImpFile, "utf8"), appImpOrig, "R61 #8: app.css must stay unmodified when skipped");
    }
  });

  section("r62", () => {
    // R62 #6 (dead :focus-visible before unfixable override), #7 (sibling covered manualSkipped), #8 (.htm uppercase <VIDEO>):
    {
      const r62Dir = join(scratch, "r62-tests");
      mkdirSync(r62Dir, { recursive: true });

      // #6a: .a:is(:focus-visible) unfixable override after .a { outline: none; }
      const r62DeadIsFile = join(r62Dir, "dead-is.css");
      const r62DeadIsOrig = ".a { outline: none; }\n.a:is(:focus-visible) { outline: none; }\n";
      writeFileSync(r62DeadIsFile, r62DeadIsOrig);
      const r62DeadIsRes = applyFloorFixes(r62DeadIsFile, { dryRun: false });
      assert.equal(r62DeadIsRes.beforeFloor, 2);
      assert.equal(r62DeadIsRes.afterFloor, 2);
      assert.equal(r62DeadIsRes.patchesApplied, 0, "R62 #6: must not insert dead :focus-visible before unfixable :is(:focus-visible)");
      assert.equal(r62DeadIsRes.manualSkipped.length, 2);
      assert.equal(readFileSync(r62DeadIsFile, "utf8"), r62DeadIsOrig, "R62 #6: file must remain untouched");

      // #6b: nested &:focus-visible unfixable override after .a { outline: none; }
      const r62DeadNestFile = join(r62Dir, "dead-nest.css");
      const r62DeadNestOrig = ".a { outline: none; }\n.a { &:focus-visible { outline: none; } }\n";
      writeFileSync(r62DeadNestFile, r62DeadNestOrig);
      const r62DeadNestRes = applyFloorFixes(r62DeadNestFile, { dryRun: false });
      assert.equal(r62DeadNestRes.beforeFloor, 2);
      assert.equal(r62DeadNestRes.afterFloor, 2);
      assert.equal(r62DeadNestRes.patchesApplied, 0, "R62 #6: must not insert dead :focus-visible before unfixable nested &:focus-visible");
      assert.equal(readFileSync(r62DeadNestFile, "utf8"), r62DeadNestOrig);

      // #7: sibling .a:focus { outline: none; color: inherit; } repaired by patching .a:focus-visible { outline: none; }
      const r62SibFile = join(r62Dir, "sibling-fixed.css");
      writeFileSync(r62SibFile, ".a:focus { outline: none; color: inherit; }\n.a:focus-visible { outline: none; }\n");
      const r62SibRes = applyFloorFixes(r62SibFile, { dryRun: false });
      assert.equal(r62SibRes.beforeFloor, 2);
      assert.equal(r62SibRes.afterFloor, 0);
      assert.deepEqual(r62SibRes.manualSkipped, [], "R62 #7: sibling :focus repaired by patching :focus-visible must not emit spurious manualSkipped");

      const r62SibPlainFile = join(r62Dir, "sibling-plain.css");
      writeFileSync(r62SibPlainFile, ".a { outline: none; color: inherit; }\n.a:focus-visible { outline: none; }\n");
      const r62SibPlainRes = applyFloorFixes(r62SibPlainFile, { dryRun: false });
      assert.equal(r62SibPlainRes.beforeFloor, 2);
      assert.equal(r62SibPlainRes.afterFloor, 0);
      assert.deepEqual(r62SibPlainRes.manualSkipped, [], "R62 #7: plain rule repaired by patching :focus-visible must not emit spurious manualSkipped");

      // #8: .htm case-insensitive uppercase <VIDEO autoplay>
      const r62HtmFile = join(r62Dir, "page.htm");
      writeFileSync(r62HtmFile, '<VIDEO autoplay src="hero.mp4"></VIDEO>\n');
      const r62HtmRes = applyFloorFixes(r62HtmFile, { dryRun: false });
      assert.equal(r62HtmRes.beforeFloor, 1, "R62 #8: .htm uppercase <VIDEO autoplay> must fail Floor before fix");
      assert.equal(r62HtmRes.afterFloor, 0, "R62 #8: .htm uppercase <VIDEO autoplay> must pass Floor after fix");
      assert.match(readFileSync(r62HtmFile, "utf8"), /<VIDEO muted playsinline autoplay src="hero\.mp4"><\/VIDEO>/);
    }
  });

  section("r63", () => {
    // R63 #1 (preserve cva compoundVariants discriminators), #2 (fix TS generic helpers), #4 (fix uppercase HTML CLASS=):
    {
      const r63Dir = join(scratch, "r63-tests");
      mkdirSync(r63Dir, { recursive: true });

      const r63CvaOk = join(r63Dir, "cva-compound.tsx");
      const r63CvaOrig =
        'export const b = cva("px-2", { compoundVariants: [{ mode: "outline-none", size: "w-[100vw]", motion: "transition-all", class: "px-2" }] });\n';
      writeFileSync(r63CvaOk, r63CvaOrig);
      const r63CvaRes = applyFloorFixes(r63CvaOk, { dryRun: false });
      assert.equal(r63CvaRes.beforeFloor, 0, "R63 #1: cva compoundVariants discriminators must not trigger Floor or edits");
      assert.equal(r63CvaRes.patchesApplied, 0);
      assert.equal(readFileSync(r63CvaOk, "utf8"), r63CvaOrig);

      const r63GenFile = join(r63Dir, "gen-helpers.tsx");
      writeFileSync(
        r63GenFile,
        'export const a = cva<Props>("outline-none transition-all w-[100vw] open:bg-primary");\nexport const b = cn<string>("outline-none");\n'
      );
      const r63GenRes = applyFloorFixes(r63GenFile, { dryRun: false });
      assert.equal(r63GenRes.beforeFloor, 4, "R63 #2: cva<Props> and cn<string> must detect 4 Floor issues");
      assert.equal(r63GenRes.afterFloor, 2, "R63 #2: generic TW helpers must be cleanly remediated, except the transition and width of a shared cva() string");

      const r63HtmlFile = join(r63Dir, "upper.html");
      writeFileSync(r63HtmlFile, '<button CLASS="outline-none transition-all open:bg-primary">Go</button>\n');
      const r63HtmlRes = applyFloorFixes(r63HtmlFile, { dryRun: false });
      assert.equal(r63HtmlRes.beforeFloor, 2, "R63 #4: uppercase HTML CLASS= must detect 2 Floor issues");
      assert.equal(r63HtmlRes.afterFloor, 0, "R63 #4: uppercase HTML CLASS= must be cleanly remediated");

      // R65 #8: resolved rules must not emit stale manualSkipped entries when afterFloor === 0
      const r65ImpDup = join(r63Dir, "apply-imp-dup.css");
      writeFileSync(r65ImpDup, ".btn { @apply outline-none !outline-none; box-shadow: none !important; }\n");
      const r65ImpDupRes = applyFloorFixes(r65ImpDup, { dryRun: false });
      assert.equal(r65ImpDupRes.afterFloor, 0, "R65 #8: !outline-none remediation must leave afterFloor=0");
      assert.equal(r65ImpDupRes.patchesApplied, 1);
      assert.deepEqual(r65ImpDupRes.manualSkipped, [], "R65 #8: resolved rule must not report stale manualSkipped");

      const r65ImpReset = join(r63Dir, "apply-imp-reset.css");
      writeFileSync(
        r65ImpReset,
        ".btn {\n  @apply focus:outline-none focus-visible:outline-none;\n  outline-color: transparent !important;\n}\n"
      );
      const r65ImpResetRes = applyFloorFixes(r65ImpReset, { dryRun: false });
      assert.equal(r65ImpResetRes.afterFloor, 0, "R65 #8: focus-visible:ring-2 remediation must leave afterFloor=0");
      assert.equal(r65ImpResetRes.patchesApplied, 1);
      assert.deepEqual(r65ImpResetRes.manualSkipped, [], "R65 #8: resolved focus-ring rule must not report stale !important manualSkipped");

      // Round 66 (#1 unquoted url() Floor mask, #7 exact shifted manualSkipped line, #9 Less @width/@transition safety)
      const r66UrlSafe = join(r63Dir, "url-safe.css");
      writeFileSync(
        r66UrlSafe,
        ".a { background: url(/img?transition:all); }\n.b { background: url(/img?width:100vw); }\n.c { background: url(/img?outline:none); }\n"
      );
      const r66UrlRes = applyFloorFixes(r66UrlSafe, { dryRun: false });
      assert.equal(r66UrlRes.beforeFloor, 0, "R66 #1: unquoted url() containing CSS tokens must report beforeFloor=0");
      assert.equal(r66UrlRes.patchesApplied, 0, "R66 #1: unquoted url() must never be mutated by fix-floor");

      const r66SkipShift = join(r63Dir, "skip-shift.css");
      writeFileSync(
        r66SkipShift,
        [
          ".btn { @apply focus:outline-none focus:ring-0; }",
          ".btn:focus { outline: none; }",
          ".other:is(a, b):focus { outline: none; }",
        ].join("\n") + "\n"
      );
      const r66SkipRes = applyFloorFixes(r66SkipShift, { dryRun: false });
      assert.equal(r66SkipRes.afterFloor, 1, "R66 #7: complex selector must remain unpatched");
      assert.equal(r66SkipRes.manualSkipped.length, 1, "R66 #7: remediated line-1 skip must be pruned");
      assert.equal(r66SkipRes.manualSkipped[0].line, 4, "R66 #7: remaining skip must report post-patch line 4");

      const r66LessVars = join(r63Dir, "less-vars.css");
      writeFileSync(r66LessVars, ".box { @width: 100vw; @transition: all 0.2s; transition: all 0.2s; } .box.is-on { color: red; }\n");
      writePage(r63Dir, "box", "btn", "other");
      const r66LessRes = applyFloorFixes(r66LessVars, { dryRun: false });
      assert.equal(r66LessRes.patchesApplied, 1, "R66 #9: Less @width/@transition variables must not be counted or rewritten");
      const r66LessContent = readFileSync(r66LessVars, "utf8");
      assert.match(r66LessContent, /@width:\s*100vw;/, "R66 #9: Less @width must remain untouched");
      assert.match(r66LessContent, /@transition:\s*all 0\.2s;/, "R66 #9: Less @transition must remain untouched");

      // Round 67 (#1 escaped quotes in content-[...], #2 url(}/url({)/@{}, #4 Vue comments, #5 non-Svelte { in class)
      const r67Dir = join(scratch, "r67-fix");
      mkdirSync(r67Dir, { recursive: true });
      writePage(r67Dir, "a");
      const r67EscClean = join(r67Dir, "esc-clean.tsx");
      const escCleanSrc = [
        'export const A = () => <div className={"before:content-[\\"a transition-all w-screen outline-none bg-[#ff00aa] b\\"]"} />;',
        'export const B = () => <div className={"before:content-[\\"[1] transition-all bg-[#ff00aa]\\"]"} />;',
      ].join("\n") + "\n";
      writeFileSync(r67EscClean, escCleanSrc);
      const r67EscCleanRes = applyFloorFixes(r67EscClean, { dryRun: false });
      assert.equal(r67EscCleanRes.beforeFloor, 0, "R67 #1: escaped content-[...] inside JS strings must produce 0 Floor findings");
      assert.equal(r67EscCleanRes.patchesApplied, 0, "R67 #1: fix-floor must not corrupt escaped content-[...] strings");
      assert.equal(readFileSync(r67EscClean, "utf8"), escCleanSrc);

      const r67EscReal = join(r67Dir, "esc-real.tsx");
      writeFileSync(r67EscReal, 'export const C = () => <div className={"before:content-[\\"[1] transition-all\\"] transition-all open:bg-primary"} />;\n');
      const r67EscRealRes = applyFloorFixes(r67EscReal, { dryRun: false });
      assert.equal(r67EscRealRes.beforeFloor, 1, "R67 #1: real transition-all after escaped content-[...] must be caught");
      assert.equal(r67EscRealRes.afterFloor, 0, "R67 #1: real transition-all after escaped content-[...] must be remediated");
      assert.equal(
        readFileSync(r67EscReal, "utf8"),
        'export const C = () => <div className={"before:content-[\\"[1] transition-all\\"] transition open:bg-primary"} />;\n',
        "R67 #1: patch must rewrite only real utility without touching escaped content-[...] payload"
      );

      const r67UrlBraceCss = join(r67Dir, "url-brace.css");
      writeFileSync(r67UrlBraceCss, ".a { background: url(/api?x=}); transition: all 0.2s; outline: none; } .a.is-on { color: red; }\n");
      const r67UrlRes = applyFloorFixes(r67UrlBraceCss, { dryRun: false });
      assert.equal(r67UrlRes.beforeFloor, 2, "R67 #2: } inside unquoted url() must not truncate CSS rule before Floor decls");
      assert.equal(r67UrlRes.afterFloor, 0, "R67 #2: both Floor decls after url(/api?x=}) must be remediated");

      const r67VueCmt = join(r67Dir, "vue-comments.vue");
      writeFileSync(
        r67VueCmt,
        '<template><div :class="{\n  /* TODO: fix */\n  \'outline-none\': true\n}" /></template>\n'
      );
      const r67VueRes = applyFloorFixes(r67VueCmt, { dryRun: false });
      assert.equal(r67VueRes.beforeFloor, 1, "R67 #4: Vue :class entry after comment with colon must still be detected");
      assert.equal(r67VueRes.afterFloor, 0, "R67 #4: Vue :class entry after comment must be remediated");

      const r67NonSvelte = join(r67Dir, "brace-class.html");
      writeFileSync(r67NonSvelte, '<div class="btn { transition-all open:bg-primary }">x</div>\n');
      const r67NsRes = applyFloorFixes(r67NonSvelte, { dryRun: false });
      assert.equal(r67NsRes.beforeFloor, 1, "R67 #5: non-Svelte quoted class containing { must not drop utilities");
      assert.equal(r67NsRes.afterFloor, 0);

      // Round 68 (#3 internal directory symlinks into SKIP_DIRS or ancestor symlink directories must never mutate targets)
      const r68VendorSymDir = join(r67Dir, "vendor-sym");
      mkdirSync(join(r68VendorSymDir, "node_modules/pkg"), { recursive: true });
      mkdirSync(join(r68VendorSymDir, "src"), { recursive: true });
      const vendorUiCss = join(r68VendorSymDir, "node_modules/pkg/ui.css");
      const srcOkCss = join(r68VendorSymDir, "src/ok.css");
      writeFileSync(vendorUiCss, ".a { transition: all 0.2s; }\n");
      writeFileSync(srcOkCss, ".b { transition: all 0.2s; } .b.is-on { color: red; }\n");
      let r68VendorSymOk = true;
      try {
        symlinkSync(join(r68VendorSymDir, "node_modules/pkg"), join(r68VendorSymDir, "src/vendor-link"), dirSymType);
      } catch (err) {
        if (isWinSymPerm(err)) r68VendorSymOk = false;
        else throw err;
      }
      if (r68VendorSymOk) {
        const r68VendorRes = applyFloorFixes(r68VendorSymDir, { dryRun: false });
        assert.equal(r68VendorRes.filesModified, 1, "R68 #3: applyFloorFixes must patch only src/ok.css and skip symlinked node_modules");
        assert.equal(readFileSync(vendorUiCss, "utf8"), ".a { transition: all 0.2s; }\n", "R68 #3: node_modules target must stay untouched");
      }

      const r68AliasDir = join(r67Dir, "alias-sym");
      mkdirSync(join(r68AliasDir, "src/real"), { recursive: true });
      const aliasTargetCss = join(r68AliasDir, "src/real/sub.css");
      writeFileSync(aliasTargetCss, ".r { transition: all 0.2s; } .r.is-on { color: red; }\n");
      let r68AliasSymOk = true;
      try {
        symlinkSync(join(r68AliasDir, "src/real"), join(r68AliasDir, "src/a-alias"), dirSymType);
      } catch (err) {
        if (isWinSymPerm(err)) r68AliasSymOk = false;
        else throw err;
      }
      if (r68AliasSymOk) {
        assert.equal(
          hasSymlinkSegmentWithinRoot(r68AliasDir, join(r68AliasDir, "src/a-alias/sub.css")),
          true,
          "R68 #3: ancestor symlink traversal inside target root must be detected"
        );
      }

      const r68DirectSymDir = join(r67Dir, "direct-sym");
      mkdirSync(join(r68DirectSymDir, "src"), { recursive: true });
      const directSymCss = join(r68DirectSymDir, "src/sym.css");
      if (trySymlink(aliasTargetCss, directSymCss)) {
        const r68DirectDirRes = applyFloorFixes(r68DirectSymDir, { dryRun: false });
        assert.equal(r68DirectDirRes.filesModified, 0, "R68 #3: escaping symlink inside target root must be refused");
        const r68DirectFileRes = applyFloorFixes(directSymCss, { dryRun: false });
        assert.equal(r68DirectFileRes.filesModified, 0, "R68 #3: direct file symlink target must be refused");
        assert.equal(r68DirectFileRes.protectedSkipped.length, 1);
        assert.match(r68DirectFileRes.protectedSkipped[0].reason, /symlink/i);
        assert.equal(readFileSync(aliasTargetCss, "utf8"), ".r { transition: all 0.2s; } .r.is-on { color: red; }\n", "R68 #3: symlink target must remain unmodified before canonical pass");
      }

      const r68AliasRes = applyFloorFixes(r68AliasDir, { dryRun: false });
      assert.equal(r68AliasRes.filesModified, 1, "R68 #3: canonical src/real/sub.css must be patched without shadowing by src/a-alias");
      assert.equal(r68AliasRes.afterFloor, 0);
      assert.equal(r68AliasRes.protectedSkipped.length, 0);
      assert.notEqual(readFileSync(aliasTargetCss, "utf8"), ".r { transition: all 0.2s; } .r.is-on { color: red; }\n", "R68 #3: canonical target file must be updated");

      // Round 69 (#2 @apply !outline-none / outline-none! / outline-none !important cascade awareness)
      const r69Dir = join(scratch, "r69-tests");
      mkdirSync(r69Dir, { recursive: true });
      const r69SingleFile = join(r69Dir, "single.css");
      const r69SingleOrig = ".card { @apply !outline-none !ring-0; }\n.card:focus { color: red; outline: none; }\n";
      writeFileSync(r69SingleFile, r69SingleOrig);
      const r69SingleRes = applyFloorFixes(r69SingleFile, { dryRun: false });
      assert.equal(r69SingleRes.beforeFloor, 2);
      assert.equal(r69SingleRes.afterFloor, 2);
      assert.equal(r69SingleRes.patchesApplied, 0, "R69 #2: unfixable @apply !outline-none !ring-0 must block non-!important :focus-visible insertion");
      assert.equal(r69SingleRes.manualSkipped.length, 2);
      assert.equal(readFileSync(r69SingleFile, "utf8"), r69SingleOrig);

      const r69ExtDir = join(r69Dir, "ext");
      mkdirSync(join(r69ExtDir, "src"), { recursive: true });
      const r69DsCss = join(r69ExtDir, "ds.css");
      const r69AppCss = join(r69ExtDir, "src/app.css");
      writeFileSync(r69DsCss, ".card { @apply !outline-none; }\n.btn { @apply outline-none !important; }\n");
      writeFileSync(r69AppCss, ".card:focus-visible { outline: none; }\n.btn:focus { color: red; outline: none; }\n");
      const r69ExtRes = applyFloorFixes(r69AppCss, { dryRun: false, dsCss: [r69DsCss] });
      assert.equal(r69ExtRes.beforeFloor, 2);
      assert.equal(r69ExtRes.patchesApplied, 1, "R69 #2: direct :focus-visible patch must apply while unfixable .btn:focus is skipped");
      assert.equal(r69ExtRes.afterFloor, 1);
      assert.equal(r69ExtRes.manualSkipped.length, 1);
      const r69ExtAfter = readFileSync(r69AppCss, "utf8");
      assert.match(r69ExtAfter, /\.card:focus-visible\s*\{[^}]*outline:[^;]*!important/, "R69 #2: must emit !important against external @apply !outline-none");
      assert.doesNotMatch(r69ExtAfter, /\.btn:focus-visible/, "R69 #2: must not emit broken non-!important .btn:focus-visible against external @apply outline-none !important");

      const r69ChipDir = join(r69Dir, "chip");
      mkdirSync(join(r69ChipDir, "src"), { recursive: true });
      const r69ChipDs = join(r69ChipDir, "ds.css");
      const r69ChipCss = join(r69ChipDir, "src/chip.css");
      writeFileSync(r69ChipDs, ".chip { @apply outline-0!; }\n");
      writeFileSync(r69ChipCss, ".chip:focus { outline: none; }\n");
      const r69ChipRes = applyFloorFixes(r69ChipCss, { dryRun: false, dsCss: [r69ChipDs] });
      assert.equal(r69ChipRes.beforeFloor, 1);
      assert.equal(r69ChipRes.afterFloor, 0);
      assert.equal(r69ChipRes.patchesApplied, 1);
      assert.equal(readFileSync(r69ChipCss, "utf8"), ".chip:focus:not(:focus-visible) { outline: none; }\n");

      // Round 71 (#1 single-line JS string newline safety across conditional/logical/parenthesized/template/dangerouslySetInnerHTML <style>):
      const r71Dir = join(scratch, "r71-js-string-fv");
      mkdirSync(r71Dir, { recursive: true });
      const r71Cases = [
        ["conditional <style jsx>", '<style jsx>{a ? ".btn:focus { outline: none; }" : ""}</style>\n', /^<style\b[^>]*>\{([\s\S]*)\}<\/style>$/],
        ["logical <style jsx global>", "<style jsx global>{a && '.btn:focus { outline: none; }'}</style>\n", /^<style\b[^>]*>\{([\s\S]*)\}<\/style>$/],
        ["parenthesized <style>", '<style>{(".btn:focus { outline: none; }")}</style>\n', /^<style\b[^>]*>\{([\s\S]*)\}<\/style>$/],
        [
          "template interpolation single-line JS string",
          '<style jsx>{`.other { color: var(--ink); }\n  ${a ? ".btn:focus { outline: none; }" : ""}`}</style>\n',
          /^<style\b[^>]*>\{([\s\S]*)\}<\/style>$/,
        ],
        [
          "<style dangerouslySetInnerHTML>",
          '<style dangerouslySetInnerHTML={{ __html: a ? ".btn:focus { outline: none; }" : ".x { color: inherit; }" }} />\n',
          /^<style dangerouslySetInnerHTML=\{([\s\S]*)\} \/>$/,
        ],
      ];
      for (let idx = 0; idx < r71Cases.length; idx++) {
        const [label, src, wrapRe] = r71Cases[idx];
        const fPath = join(r71Dir, `case-${idx}.tsx`);
        writeFileSync(fPath, src);
        const res = applyFloorFixes(fPath, { dryRun: false });
        assert.ok(res.beforeFloor >= 1, `R71 #1 (${label}): must detect Floor issue before fix`);
        assert.equal(res.afterFloor, 0, `R71 #1 (${label}): must leave afterFloor=0`);
        const afterTxt = readFileSync(fPath, "utf8").trim();
        const exprM = wrapRe.exec(afterTxt);
        assert.ok(exprM, `R71 #1 (${label}): expected wrapped <style> expression`);
        assert.doesNotThrow(
          () => new Function("a", `return (${exprM[1]});`),
          `R71 #1 (${label}): patched JSX style expression must remain syntactically valid JS without raw string newlines: ${afterTxt}`
        );
      }

      // Round 72 (#1 @apply with [&_svg{stroke:red}] / url(data:...;...), #2 3-level Tailwind v4 variants):
      const r72Dir = join(scratch, "r72-apply-tw");
      mkdirSync(r72Dir, { recursive: true });
      writePage(r72Dir, "b", "c", "btn", "t3");
      const r72BraceCss = join(r72Dir, "brace-apply.css");
      writeFileSync(r72BraceCss, ".btn { @apply [&_svg{stroke:red}]:text-sm transition-all outline-none; } .btn.is-on { color: red; }\n");
      const r72BraceRes = applyFloorFixes(r72BraceCss, { dryRun: false });
      assert.equal(r72BraceRes.beforeFloor, 2, "R72 #1: @apply [&_svg{stroke:red}] must not swallow following utilities");
      assert.equal(r72BraceRes.afterFloor, 0);

      const r72DataUrlCss = join(r72Dir, "dataurl-apply.css");
      writeFileSync(r72DataUrlCss, ".btn { @apply bg-[url(data:image/svg+xml;utf8,<svg/>)] transition-all outline-none; } .btn.is-on { color: red; }\n");
      const r72DataUrlRes = applyFloorFixes(r72DataUrlCss, { dryRun: false });
      assert.equal(r72DataUrlRes.beforeFloor, 2, "R72 #1: @apply url(data:...;...) must not truncate at semicolon");
      assert.equal(r72DataUrlRes.afterFloor, 0);

      const r72FocusSafeCss = join(r72Dir, "focus-safe.css");
      writeFileSync(r72FocusSafeCss, ".btn { @apply focus-visible:ring-2 [&_svg{stroke:red}]:text-sm; outline: none; }\n");
      const r72FocusSafeRes = applyFloorFixes(r72FocusSafeCss, { dryRun: false });
      assert.equal(r72FocusSafeRes.beforeFloor, 0, "R72 #1: focus-visible:ring-2 before [&_svg{stroke:red}] must keep rule safe");
      assert.equal(r72FocusSafeRes.patchesApplied, 0);

      const r72DeepVarTsx = join(r72Dir, "deep-variant.tsx");
      writeFileSync(
        r72DeepVarTsx,
        '<div className="supports-(selector(:has(*))):transition-all [a[b[c]]]:transition-all open:bg-primary" />\n'
      );
      const r72DeepRes = applyFloorFixes(r72DeepVarTsx, { dryRun: false });
      assert.equal(r72DeepRes.beforeFloor, 2, "R72 #2: 3-level Tailwind v4 variants must all be detected");
      assert.equal(r72DeepRes.afterFloor, 0);
      assert.equal(
        readFileSync(r72DeepVarTsx, "utf8"),
        '<div className="supports-(selector(:has(*))):transition [a[b[c]]]:transition open:bg-primary" />\n'
      );

      const r72DeepFocusSafeTsx = join(r72Dir, "deep-focus-safe.tsx");
      writeFileSync(
        r72DeepFocusSafeTsx,
        '<button className="supports-(selector(:has(*))):outline-none supports-(selector(:has(*))):focus-visible:ring-2">Go</button>\n'
      );
      const r72DeepFocusSafeRes = applyFloorFixes(r72DeepFocusSafeTsx, { dryRun: false });
      assert.equal(
        r72DeepFocusSafeRes.beforeFloor,
        0,
        "R72 #2: 3-level supports-(selector(:has(*))):focus-visible:ring-2 must cover supports-(selector(:has(*))):outline-none"
      );
      assert.equal(r72DeepFocusSafeRes.patchesApplied, 0);

      const r72DeepFocusNakedTsx = join(r72Dir, "deep-focus-naked.tsx");
      writeFileSync(r72DeepFocusNakedTsx, '<button className="supports-(selector(:has(*))):outline-none">Go</button>\n');
      const r72DeepFocusNakedRes = applyFloorFixes(r72DeepFocusNakedTsx, { dryRun: false });
      assert.equal(r72DeepFocusNakedRes.beforeFloor, 1, "R72 #2: 3-level naked supports-(selector(:has(*))):outline-none must fail");
      assert.equal(r72DeepFocusNakedRes.afterFloor, 0);

      const r72DeepBracketNakedTsx = join(r72Dir, "deep-bracket-naked.tsx");
      writeFileSync(r72DeepBracketNakedTsx, '<button className="[a[b[c]]]:outline-none">Go</button>\n');
      const r72DeepBracketNakedRes = applyFloorFixes(r72DeepBracketNakedTsx, { dryRun: false });
      assert.equal(r72DeepBracketNakedRes.beforeFloor, 1, "R72 #2: 3-level naked [a[b[c]]]:outline-none must fail");
      assert.equal(r72DeepBracketNakedRes.afterFloor, 0);

      // Round 73 (#1 JS whitespace escapes in single-line JS CSS strings, #2 Tailwind apostrophe scoping):
      const r73JsEscDirty = join(r72Dir, "r73-js-esc-dirty.tsx");
      writeFileSync(
        r73JsEscDirty,
        'export const D = () => <style>{".b {\\ntransition: all 200ms;\\n}\\n.b.is-on { color: red; }\\n.c:focus {\\noutline: none;\\n}"}</style>;\n'
      );
      const r73JsEscDirtyRes = applyFloorFixes(r73JsEscDirty, { dryRun: false });
      assert.equal(r73JsEscDirtyRes.beforeFloor, 2, "R73 #1: JS \\n escapes inside single-line <style>{...} must detect both Floor violations");
      assert.equal(r73JsEscDirtyRes.afterFloor, 0);
      const r73JsEscAfter = readFileSync(r73JsEscDirty, "utf8").trim();
      const r73JsEscExprM = /<style>\{([\s\S]*)\}<\/style>;?$/.exec(r73JsEscAfter);
      assert.ok(r73JsEscExprM, `R73 #1: expected <style>{expr}</style> wrapper in ${r73JsEscAfter}`);
      assert.doesNotThrow(
        () => new Function(`return (${r73JsEscExprM[1]});`),
        `R73 #1: fixed single-line <style> TSX expression must stay valid JS without raw string newlines: ${r73JsEscAfter}`
      );

      const r73JsEscSafe = join(r72Dir, "r73-js-esc-safe.tsx");
      const r73JsEscSafeSrc =
        'export const F = () => <style>{".btn:focus { outline: none; }\\n.btn:focus-visible { outline: 2px solid currentColor; }"}</style>;\n';
      writeFileSync(r73JsEscSafe, r73JsEscSafeSrc);
      const r73JsEscSafeRes = applyFloorFixes(r73JsEscSafe, { dryRun: false });
      assert.equal(r73JsEscSafeRes.beforeFloor, 0, "R73 #1: valid .btn:focus + \\n.btn:focus-visible must remain safe");
      assert.equal(r73JsEscSafeRes.patchesApplied, 0);
      assert.equal(readFileSync(r73JsEscSafe, "utf8"), r73JsEscSafeSrc);

      const r73ApostropheTw = join(r72Dir, "r73-apostrophe-tw.tsx");
      writeFileSync(r73ApostropheTw, 'export const A = () => <div tabIndex={0} className="a\'b transition-all outline-none open:bg-primary" />;\n');
      const r73ApostropheRes = applyFloorFixes(r73ApostropheTw, { dryRun: false });
      assert.equal(r73ApostropheRes.beforeFloor, 2, "R73 #2: apostrophe in Tailwind className must not mask trailing utilities");
      assert.equal(r73ApostropheRes.afterFloor, 0);

      // Round 75 A2 #2: shared cross-slice focus replacement state across multiple <style> blocks
      const r75MultiADirty = join(r72Dir, "multi_a_nonrewritable.html");
      writeFileSync(
        r75MultiADirty,
        [
          "<style>",
          ".btn:focus { color: red; outline: none; }",
          "</style>",
          "<style>",
          ".btn:focus { color: blue; outline: none; }",
          "</style>",
          "",
        ].join("\n")
      );
      const r75MultiARes = applyFloorFixes(r75MultiADirty, { dryRun: false });
      assert.equal(r75MultiARes.beforeFloor, 2);
      assert.equal(r75MultiARes.afterFloor, 0, "R75 A2 #2 multi_a_nonrewritable: afterFloor must be 0");
      const r75MultiAAfter = readFileSync(r75MultiADirty, "utf8");
      assert.equal(
        (r75MultiAAfter.match(/\.btn:focus-visible\b/g) || []).length,
        1,
        `R75 A2 #2 multi_a_nonrewritable: must emit single .btn:focus-visible rule, got:\n${r75MultiAAfter}`
      );

      const r75MultiARewrite = join(r72Dir, "multi_a_rewritable.html");
      writeFileSync(
        r75MultiARewrite,
        [
          "<style>",
          ".btn:focus { outline: none; }",
          "</style>",
          "<style>",
          ".btn:focus { outline: none; }",
          "</style>",
          "",
        ].join("\n")
      );
      const r75MultiARewRes = applyFloorFixes(r75MultiARewrite, { dryRun: false });
      assert.equal(r75MultiARewRes.beforeFloor, 2);
      assert.equal(r75MultiARewRes.afterFloor, 0);
      const r75MultiARewAfter = readFileSync(r75MultiARewrite, "utf8");
      assert.equal(
        (r75MultiARewAfter.match(/(?<!:not\()\.btn:focus-visible\b|\.btn:focus-visible\s*\{/g) || []).length,
        1,
        `R75 A2 #2 multi_a_rewritable: must emit single .btn:focus-visible rule, got:\n${r75MultiARewAfter}`
      );

      const r75MultiC = join(r72Dir, "multi_c.html");
      writeFileSync(
        r75MultiC,
        [
          "<style>",
          ".btn:focus-visible { outline: none; }",
          "</style>",
          "<style>",
          ".btn:focus { outline: none; }",
          "</style>",
          "",
        ].join("\n")
      );
      const r75MultiCRes = applyFloorFixes(r75MultiC, { dryRun: false });
      assert.equal(r75MultiCRes.beforeFloor, 2);
      assert.equal(r75MultiCRes.afterFloor, 0, "R75 A2 #2 multi_c: afterFloor must be 0");
      const r75MultiCAfter = readFileSync(r75MultiC, "utf8");
      assert.equal(
        (r75MultiCAfter.match(/\.btn:focus-visible\s*\{/g) || []).length,
        1,
        `R75 A2 #2 multi_c: must not emit duplicate .btn:focus-visible rule, got:\n${r75MultiCAfter}`
      );

      const r75MultiG = join(r72Dir, "multi_g.html");
      writeFileSync(
        r75MultiG,
        [
          "<style>",
          ".btn:focus { outline: none; }",
          "</style>",
          "<style>",
          ".btn:focus-visible { outline: none; }",
          "</style>",
          "",
        ].join("\n")
      );
      const r75MultiGRes = applyFloorFixes(r75MultiG, { dryRun: false });
      assert.equal(r75MultiGRes.beforeFloor, 2);
      assert.equal(r75MultiGRes.afterFloor, 0, "R75 A2 #2 multi_g: afterFloor must be 0");
      const r75MultiGAfter = readFileSync(r75MultiG, "utf8");
      assert.equal(
        (r75MultiGAfter.match(/\.btn:focus-visible\s*\{/g) || []).length,
        1,
        `R75 A2 #2 multi_g: pre-scan across slices must prevent duplicate .btn:focus-visible rule, got:\n${r75MultiGAfter}`
      );

      const r75MultiScoped = join(r72Dir, "multi_scoped.vue");
      writeFileSync(
        r75MultiScoped,
        [
          "<template><button class=\"btn\">Go</button></template>",
          "<style>",
          ".btn:focus { color: red; outline: none; }",
          "</style>",
          "<style scoped>",
          ".btn:focus { color: blue; outline: none; }",
          "</style>",
          "",
        ].join("\n")
      );
      const r75ScopedRes = applyFloorFixes(r75MultiScoped, { dryRun: false });
      assert.equal(r75ScopedRes.beforeFloor, 2);
      assert.equal(r75ScopedRes.afterFloor, 0, "R75 A2 #2 scoped: unscoped and scoped slices must both stay clean");
      const r75ScopedAfter = readFileSync(r75MultiScoped, "utf8");
      assert.equal(
        (r75ScopedAfter.match(/\.btn:focus-visible\s*\{/g) || []).length,
        2,
        "R75 A2 #2 scoped: scoped slice must not delete unscoped fallback edit"
      );

      // Round 75 A2 #3 fix parity: single-arg object-config cva({ base, variants, defaultVariants })
      const r75CvaFixTsx = join(r72Dir, "r75-cva-fix.tsx");
      writeFileSync(
        r75CvaFixTsx,
        [
          "export const b = cva({",
          '  base: "w-[100vw]",',
          '  variants: { s: { sm: "transition-all open:bg-primary" } },',
          '  defaultVariants: { s: "transition-all" },',
          "});",
          "",
        ].join("\n")
      );
      const r75CvaFixRes = applyFloorFixes(r75CvaFixTsx, { dryRun: false });
      assert.equal(r75CvaFixRes.beforeFloor, 2);
      assert.equal(r75CvaFixRes.afterFloor, 2, "R14-tokens-32: the classes of a shared cva() string stay");
      assert.match(readFileSync(r75CvaFixTsx, "utf8"), /defaultVariants:\s*\{\s*s:\s*"transition-all"\s*\}/);

      // Round 76 #1: Tailwind autofix must slice raw source to preserve ${...} interpolations and JS escapes
      const r76TplTrans = join(r72Dir, "r76-tpl-trans.tsx");
      writeFileSync(r76TplTrans, "export const B = ({id}: any) => <div className={`[&[data-x='${id}']]:transition-all open:bg-primary`} />;\n");
      const r76TplTransRes = applyFloorFixes(r76TplTrans, { dryRun: false });
      assert.equal(r76TplTransRes.beforeFloor, 1);
      assert.equal(r76TplTransRes.afterFloor, 1);
      assert.equal(
        readFileSync(r76TplTrans, "utf8"),
        "export const B = ({id}: any) => <div className={`[&[data-x='${id}']]:transition-all open:bg-primary`} />;\n",
        "R14-tokens-32: a class string with a value that is not known stays"
      );

      const r76TplOut = join(r72Dir, "r76-tpl-outline.tsx");
      writeFileSync(r76TplOut, "export const A = ({id}: any) => <button className={`focus:[&[data-x='${id}']]:outline-none`}>Go</button>;\n");
      const r76TplOutRes = applyFloorFixes(r76TplOut, { dryRun: false });
      assert.equal(r76TplOutRes.beforeFloor, 1);
      assert.equal(r76TplOutRes.afterFloor, 0);
      assert.equal(
        readFileSync(r76TplOut, "utf8"),
        "export const A = ({id}: any) => <button className={`focus:[&[data-x='${id}']]:outline-none [&[data-x='${id}']]:focus-visible:ring-2 [&[data-x='${id}']]:focus-visible:ring-offset-2`}>Go</button>;\n",
        "R76 #1: outline-none fix must preserve ${id} in existing variant prefix and generated ring pair"
      );

      const r76EscTrans = join(r72Dir, "r76-esc-trans.tsx");
      writeFileSync(r76EscTrans, 'export const E = () => <div className={"[&[data-x=\'a\\\\tb\']]:transition-all open:bg-primary"} />;\n');
      const r76EscTransRes = applyFloorFixes(r76EscTrans, { dryRun: false });
      assert.equal(r76EscTransRes.beforeFloor, 1);
      assert.equal(r76EscTransRes.afterFloor, 0);
      assert.equal(
        readFileSync(r76EscTrans, "utf8"),
        'export const E = () => <div className={"[&[data-x=\'a\\\\tb\']]:transition open:bg-primary"} />;\n',
        "R76 #1: transition-all fix must preserve JS \\t escape inside string literal"
      );

      // Round 78 #1: @apply autofixes in <style jsx> / <style dangerouslySetInnerHTML> must preserve JS quote escapes and ${...} interpolations
      const r78Dir = join(scratch, "r78-apply-jsx");
      mkdirSync(r78Dir, { recursive: true });
      writePage(r78Dir, "btn");
      const r78QuoteEscape = join(r78Dir, "r78-quote-escape.tsx");
      writeFileSync(r78QuoteEscape, 'export const X = () => <style jsx>{\'.btn { @apply data-[x="a\\\'b"]:transition-all; } .btn.is-on { color: red; }\'}</style>;\n');
      const r78QeRes = applyFloorFixes(r78QuoteEscape, { dryRun: false });
      assert.equal(r78QeRes.beforeFloor, 1);
      assert.equal(r78QeRes.afterFloor, 0);
      assert.equal(
        readFileSync(r78QuoteEscape, "utf8"),
        'export const X = () => <style jsx>{\'.btn { @apply data-[x="a\\\'b"]:transition; } .btn.is-on { color: red; }\'}</style>;\n',
        "R78 #1: @apply fix in single-quoted <style jsx> must preserve \\' escape"
      );

      const r78Interp = join(r78Dir, "r78-interp.tsx");
      writeFileSync(
        r78Interp,
        "export const X = ({id}: any) => <style jsx>{`.btn { @apply [data-x='${id}']:transition-all data-[z='${id}']:outline-none; } .btn.is-on { color: red; }`}</style>;\n"
      );
      const r78InterpRes = applyFloorFixes(r78Interp, { dryRun: false });
      assert.equal(r78InterpRes.beforeFloor, 2);
      assert.equal(r78InterpRes.afterFloor, 0);
      assert.equal(
        readFileSync(r78Interp, "utf8"),
        "export const X = ({id}: any) => <style jsx>{`.btn { @apply [data-x='${id}']:transition data-[z='${id}']:outline-none data-[z='${id}']:focus-visible:ring-2 data-[z='${id}']:focus-visible:ring-offset-2; } .btn.is-on { color: red; }`}</style>;\n",
        "R78 #1: @apply fix in <style jsx> template must preserve ${id} interpolations"
      );

      const r78Danger = join(r78Dir, "r78-danger.tsx");
      writeFileSync(
        r78Danger,
        "export const D = ({id}: any) => <style dangerouslySetInnerHTML={{ __html: `.btn { @apply [data-x='${id}']:transition-all data-[z='${id}']:outline-none; } .btn.is-on { color: red; }` }} />;\n"
      );
      const r78DangerRes = applyFloorFixes(r78Danger, { dryRun: false });
      assert.equal(r78DangerRes.beforeFloor, 2);
      assert.equal(r78DangerRes.afterFloor, 0);
      assert.equal(
        readFileSync(r78Danger, "utf8"),
        "export const D = ({id}: any) => <style dangerouslySetInnerHTML={{ __html: `.btn { @apply [data-x='${id}']:transition data-[z='${id}']:outline-none data-[z='${id}']:focus-visible:ring-2 data-[z='${id}']:focus-visible:ring-offset-2; } .btn.is-on { color: red; }` }} />;\n",
        "R78 #1: @apply fix in <style dangerouslySetInnerHTML> must preserve ${id}"
      );

      // Round 78 #2: CSS selector with ${...} template interpolation must be skipped cleanly rather than stripped
      for (const [fn, selCode] of [
        ["r78-sel-focus.tsx", "export const X = ({id}: any) => <style jsx>{`.btn-${id}:focus { outline: none; }`}</style>;\n"],
        ["r78-sel-base.tsx", "export const Y = ({id}: any) => <style jsx>{`.btn-${id} { outline: none; }`}</style>;\n"],
        ["r78-sel-lead.tsx", "export const Z = ({p}: any) => <style jsx>{`${p}.btn { outline: none; }`}</style>;\n"],
        ["r78-sel-danger.tsx", "export const W = ({id}: any) => <style dangerouslySetInnerHTML={{ __html: `.btn-${id} { outline: none; }` }} />;\n"],
      ]) {
        const fp = join(r72Dir, fn);
        writeFileSync(fp, selCode);
        const plan = planFloorFixes(fp);
        assert.equal(plan.filesPlanned, 0, `R78 #2 (${fn}): ${selCode.trim()} must not auto-patch dynamic selector`);
        assert.ok(plan.manualSkipped.some((s) => /dynamic template interpolation in selector/.test(s.reason)));
        applyFloorFixes(fp, { dryRun: false });
        assert.equal(readFileSync(fp, "utf8"), selCode);
      }
      const r78SelCmt = join(r78Dir, "r78-sel-cmt.tsx");
      writeFileSync(r78SelCmt, "export const C = () => <style jsx>{`.a { color: red; }\n/* ${x} */\n.btn { outline: none; }`}</style>;\n");
      const r78SelCmtRes = applyFloorFixes(r78SelCmt, { dryRun: false });
      assert.equal(r78SelCmtRes.beforeFloor, 1, "R78 #2: ${x} inside leading CSS comment must not suppress floor detection");
      assert.equal(r78SelCmtRes.afterFloor, 0, "R78 #2: ${x} inside leading CSS comment must still allow auto-fix");
      assert.match(readFileSync(r78SelCmt, "utf8"), /\.btn:focus-visible/);
      const r78SelStrCmt = join(r78Dir, "r78-sel-str-cmt.tsx");
      writeFileSync(r78SelStrCmt, 'export const S = () => <style jsx>{"/* ${x} */ .btn { outline: none; }"}</style>;\n');
      const r78SelStrCmtRes = applyFloorFixes(r78SelStrCmt, { dryRun: false });
      assert.equal(r78SelStrCmtRes.beforeFloor, 1, "R78 #2: literal ${x} inside JS string CSS comment must not suppress detection");
      assert.equal(r78SelStrCmtRes.afterFloor, 0, "R78 #2: literal ${x} inside JS string CSS comment must still allow auto-fix");
      assert.match(readFileSync(r78SelStrCmt, "utf8"), /\.btn:focus-visible/);

      // Round 78 #4: @starting-style :focus-visible must NOT suppress fixing unconditional .btn { outline: none; }
      const r78StartStyle = join(r78Dir, "r78-starting-style.css");
      writeFileSync(r78StartStyle, ".btn { outline: none; }\n@starting-style {\n  .btn:focus-visible { outline: 2px solid blue; }\n}\n");
      const r78SsRes = applyFloorFixes(r78StartStyle, { dryRun: false });
      assert.equal(r78SsRes.beforeFloor, 1, "R78 #4: unconditional .btn outline:none with @starting-style must report 1 floor error");
      assert.equal(r78SsRes.afterFloor, 0, "R78 #4: steady-state :focus-visible fix must resolve floor error");
      assert.match(readFileSync(r78StartStyle, "utf8"), /^\.btn:focus-visible \{ outline: 2px solid/m);

      // Round 81 #1: template literal ${...} inside Tailwind [...] / (...) must preserve Floor scanning & fix-floor accuracy
      const r81TwTrans = join(r72Dir, "r81-tw-trans.tsx");
      writeFileSync(r81TwTrans, "export const A = ({ bp }: any) => <div className={`min-[${bp}]:transition-all open:bg-primary`} />;\n");
      const r81TwTransRes = applyFloorFixes(r81TwTrans, { dryRun: false });
      assert.equal(r81TwTransRes.beforeFloor, 1, "R81 #1: min-[${bp}]:transition-all must trigger dsaf/no-transition-all");
      assert.equal(r81TwTransRes.afterFloor, 1, "R14-tokens-32: a class string with a value that is not known stays");
      assert.equal(
        readFileSync(r81TwTrans, "utf8"),
        "export const A = ({ bp }: any) => <div className={`min-[${bp}]:transition-all open:bg-primary`} />;\n"
      );

      const r81TwFvOk = join(r72Dir, "r81-tw-fv-ok.tsx");
      writeFileSync(r81TwFvOk, "export const B = ({ c }: any) => <button className={`outline-none focus-visible:outline-[2px_solid_${c}]`}>Go</button>;\n");
      const r81TwFvPlan = planFloorFixes(r81TwFvOk);
      assert.equal(r81TwFvPlan.beforeFloor, 0, "R81 #1: focus-visible:outline-[2px_solid_${c}] must satisfy outline-none");
      assert.equal(r81TwFvPlan.filesPlanned, 0, "R81 #1: must not emit spurious focus-visible ring edit");

      // Round 84 #7: isDirectFocusVisible must skip & report dynamic ${...} template outline declarations inside <style jsx>
      for (const dynDecl of [
        '<style jsx>{`.btn:focus-visible { outline: ${ok ? "none" : "2px solid red"}; }`}</style>\n',
        '<style jsx>{`.btn:focus-visible { outline: ${customWidth} solid transparent; }`}</style>\n',
        '<style jsx>{`.btn:focus-visible { outline: 0 ${extra}; }`}</style>\n',
      ]) {
        const dynFile = join(r72Dir, "r84-dyn-fv.tsx");
        writeFileSync(dynFile, `export const C = ({ ok, customWidth, extra }: any) => (${dynDecl});\n`);
        const dynPlan = applyFloorFixes(dynFile, { dryRun: true });
        assert.equal(dynPlan.patchesPlanned, 0, `R84 #7: must not overwrite dynamic ${dynDecl.trim()}`);
        assert.equal(dynPlan.files.length, 0);
        assert.equal(dynPlan.manualSkipped.length, 1);
        assert.match(dynPlan.manualSkipped[0].reason, /dynamic template interpolation/i);
      }

      const r84ComboFile = join(r72Dir, "r84-dyn-combo.tsx");
      writeFileSync(
        r84ComboFile,
        'export const D = ({ ok }: any) => (<style jsx>{`.btn:focus { outline: none; }\n.btn:focus-visible { outline: ${ok ? "none" : "2px solid red"}; }`}</style>);\n'
      );
      const r84ComboRes = applyFloorFixes(r84ComboFile, { dryRun: true });
      assert.ok(r84ComboRes.manualSkipped.some((s) => /dynamic template interpolation/i.test(s.reason)));
      assert.ok(
        r84ComboRes.files.length === 1 &&
          r84ComboRes.files[0].newContent.includes('.btn:focus-visible { outline: ${ok ? "none" : "2px solid red"}; }')
      );

      // Round 87 A3 MEDIUM-1: CSS custom property names containing 100vw must not trigger dsaf/no-100vw
      const r87VarFile = join(r72Dir, "r87-var-100vw.tsx");
      writeFileSync(r87VarFile, 'export const Ok = () => <div className="w-[var(--100vw)] [width:var(--my_100vw)] w-[var(--100vw-2)]" />;\n');
      const r87VarPlan = planFloorFixes(r87VarFile);
      assert.equal(r87VarPlan.beforeFloor, 0, `R87 A3-M1: custom property names with 100vw must not trigger no-100vw: ${JSON.stringify(r87VarPlan)}`);
      assert.equal(r87VarPlan.filesPlanned, 0);
      assert.equal(r87VarPlan.manualSkipped.length, 0);

      const r87RealVwFile = join(r72Dir, "r87-real-100vw.tsx");
      writeFileSync(r87RealVwFile, 'export const Bad = () => <div className="w-[var(--x,100vw)]" />;\n');
      const r87RealVwPlan = planFloorFixes(r87RealVwFile);
      assert.equal(r87RealVwPlan.beforeFloor, 1);
      assert.equal(r87RealVwPlan.manualSkipped.length, 1);

      // Round 90 A3-H1: <style jsx> dynamic ${...} interpolation at start of transition value must be skipped (never corrupt JSX)
      const r90DynTransFile = join(r72Dir, "r90-dyn-trans.tsx");
      const r90DynTransSrc =
        'export const T = ({ cond, anim }: any) => (\n  <style jsx>{`\n    .t2 { transition: ${cond && "all"}; }\n    .t1 { transition: ${anim ? "all" : "opacity"} 200ms; }\n  `}</style>\n);\n';
      writeFileSync(r90DynTransFile, r90DynTransSrc);
      const r90DynRes = applyFloorFixes(r90DynTransFile, { dryRun: false });
      assert.equal(r90DynRes.patchesApplied, 0, "R90 A3-H1: dynamic transition interpolations must not be auto-edited");
      assert.equal(r90DynRes.manualSkipped.length, 2, `R90 A3-H1: expected 2 manual skips, got ${JSON.stringify(r90DynRes.manualSkipped)}`);
      assert.ok(r90DynRes.manualSkipped.every((s) => /dynamic template interpolation/i.test(s.reason)));
      assert.equal(readFileSync(r90DynTransFile, "utf8"), r90DynTransSrc);

      const r90StaticTransFile = join(r72Dir, "r90-static-trans.tsx");
      writeFileSync(r90StaticTransFile, 'export const S = () => (<style jsx>{`.t3 { transition: all 200ms; } .t3.is-on { color: red; }`}</style>);\n');
      const r90StaticRes = applyFloorFixes(r90StaticTransFile, { dryRun: false });
      assert.equal(r90StaticRes.patchesApplied, 1);
      assert.equal(r90StaticRes.afterFloor, 0);

      // Round 91 A3-M1 & A3-M2: negated focus selectors/variants & Headless UI data-[focus-visible] auto-fix accuracy
      const r91NoopNegTw = join(r72Dir, "r91-noop-neg.tsx");
      writeFileSync(r91NoopNegTw, 'export const N = () => <button className="not-focus:outline-none not-[:focus]:outline-none [&:not(:focus)]:outline-none">N</button>;\n');
      const r91NoopNegTwPlan = planFloorFixes(r91NoopNegTw);
      assert.equal(r91NoopNegTwPlan.beforeFloor, 0);
      assert.equal(r91NoopNegTwPlan.filesPlanned, 0);

      const r91NoopNegCss = join(r72Dir, "r91-noop-neg.css");
      writeFileSync(r91NoopNegCss, ".btn:not(:focus) { outline: none; }\n.btn:not(:focus-within) { outline: none; }\n");
      const r91NoopNegCssPlan = planFloorFixes(r91NoopNegCss);
      assert.equal(r91NoopNegCssPlan.beforeFloor, 0);
      assert.equal(r91NoopNegCssPlan.filesPlanned, 0);

      const r91MultiNotCss = join(r72Dir, "r91-multi-not.css");
      writeFileSync(r91MultiNotCss, ".btn:not(:focus), .btn:focus { outline: none; }\n");
      const r91MultiNotRes = applyFloorFixes(r91MultiNotCss, { dryRun: false });
      assert.equal(r91MultiNotRes.beforeFloor, 1);
      assert.equal(r91MultiNotRes.afterFloor, 0);
      const r91MultiNotOut = readFileSync(r91MultiNotCss, "utf8");
      assert.ok(r91MultiNotOut.includes(".btn:not(:focus), .btn:focus:not(:focus-visible) { outline: none; }"), r91MultiNotOut);
      assert.ok(r91MultiNotOut.includes(".btn:focus-visible"), r91MultiNotOut);

      const r91DataFvTw = join(r72Dir, "r91-data-fv.tsx");
      writeFileSync(r91DataFvTw, 'export const D = () => <button className="data-[focus-visible]:outline-none">D</button>;\n');
      const r91DataFvTwRes = applyFloorFixes(r91DataFvTw, { dryRun: false });
      assert.equal(r91DataFvTwRes.beforeFloor, 1);
      assert.equal(r91DataFvTwRes.afterFloor, 0);
      assert.equal(
        readFileSync(r91DataFvTw, "utf8"),
        'export const D = () => <button className="data-[focus-visible]:outline-none data-[focus-visible]:ring-2 data-[focus-visible]:ring-offset-2">D</button>;\n'
      );

      const r91DarkDataFvTw = join(r72Dir, "r91-dark-data-fv.tsx");
      writeFileSync(r91DarkDataFvTw, 'export const D2 = () => <button className="dark:data-[focus-visible]:outline-none">D2</button>;\n');
      const r91DarkDataFvRes = applyFloorFixes(r91DarkDataFvTw, { dryRun: false });
      assert.equal(r91DarkDataFvRes.beforeFloor, 1);
      assert.equal(r91DarkDataFvRes.afterFloor, 0);
      assert.equal(
        readFileSync(r91DarkDataFvTw, "utf8"),
        'export const D2 = () => <button className="dark:data-[focus-visible]:outline-none dark:data-[focus-visible]:ring-2 dark:data-[focus-visible]:ring-offset-2">D2</button>;\n'
      );

      const r91DataFvCss = join(r72Dir, "r91-data-fv.css");
      writeFileSync(r91DataFvCss, "button[data-focus-visible] { outline: none; }\n");
      const r91DataFvCssRes = applyFloorFixes(r91DataFvCss, { dryRun: false });
      assert.equal(r91DataFvCssRes.beforeFloor, 1);
      assert.equal(r91DataFvCssRes.afterFloor, 0);
      const r91DataFvCssOut = readFileSync(r91DataFvCss, "utf8");
      assert.doesNotMatch(r91DataFvCssOut, /\[data-focus-visible\]:focus-visible/);
      assert.match(r91DataFvCssOut, /^button\[data-focus-visible\] \{ outline: 2px solid/m);

      const r91ValidOkCss = join(r72Dir, "r91-valid-ok.css");
      writeFileSync(r91ValidOkCss, "button[data-focus-visible] { outline: none; box-shadow: 0 0 0 2px var(--ring); }\n");
      assert.equal(planFloorFixes(r91ValidOkCss).filesPlanned, 0);
      const r91ValidOkTw = join(r72Dir, "r91-valid-ok.tsx");
      writeFileSync(r91ValidOkTw, 'export const Ok = () => <button className="data-[focus-visible]:outline-none data-[focus-visible]:ring-2">Ok</button>;\n');
      assert.equal(planFloorFixes(r91ValidOkTw).filesPlanned, 0);

      // R96 A3-M2: targetPref @apply candidates must still pass analyzeTailwindOutline (fallback to outline-2 or skip)
      const r96Dir = join(scratch, "r96");
      mkdirSync(r96Dir, { recursive: true });

      const r96FallbackAfterCss = join(r96Dir, "r96-fallback-after.css");
      writeFileSync(r96FallbackAfterCss, ".card { @apply *:outline-none *:focus-visible:[ring-color:transparent]; }\n");
      const r96AfterPlan = applyFloorFixes(r96FallbackAfterCss, { dryRun: false });
      assert.equal(r96AfterPlan.patchesApplied, 1, `R96 A3-M2 fallback-after edits: ${JSON.stringify(r96AfterPlan)}`);
      const r96AfterTxt = readFileSync(r96FallbackAfterCss, "utf8");
      assert.ok(r96AfterTxt.includes("*:focus-visible:outline-2 *:focus-visible:outline-offset-2"), `R96 A3-M2 fallback-after text: ${r96AfterTxt}`);
      assert.equal(r96AfterPlan.afterFloor, 0, `R96 A3-M2 post-fix clean: ${r96AfterTxt}`);

      const r96FallbackBeforeCss = join(r96Dir, "r96-fallback-before.css");
      writeFileSync(r96FallbackBeforeCss, ".card { @apply focus-visible:*:outline-none focus-visible:*:[ring-color:transparent]; }\n");
      const r96BeforePlan = applyFloorFixes(r96FallbackBeforeCss, { dryRun: false });
      assert.equal(r96BeforePlan.patchesApplied, 1, `R96 A3-M2 fallback-before edits: ${JSON.stringify(r96BeforePlan)}`);
      const r96BeforeTxt = readFileSync(r96FallbackBeforeCss, "utf8");
      assert.ok(r96BeforeTxt.includes("focus-visible:*:outline-2 focus-visible:*:outline-offset-2"), `R96 A3-M2 fallback-before text: ${r96BeforeTxt}`);
      assert.equal(r96BeforePlan.afterFloor, 0, `R96 A3-M2 before post-fix clean: ${r96BeforeTxt}`);

      const r96SkipBothCss = join(r96Dir, "r96-skip-both.css");
      const r96SkipBothOrig = ".card { @apply *:outline-none *:focus-visible:[ring-color:transparent] *:focus-visible:outline-transparent; }\n";
      writeFileSync(r96SkipBothCss, r96SkipBothOrig);
      const r96SkipPlan = applyFloorFixes(r96SkipBothCss, { dryRun: false });
      assert.equal(r96SkipPlan.patchesApplied, 0, `R96 A3-M2 skip-both must not apply ineffective edit: ${JSON.stringify(r96SkipPlan)}`);
      assert.ok((r96SkipPlan.manualSkipped || []).length >= 1, `R96 A3-M2 skip-both must report skipped: ${JSON.stringify(r96SkipPlan)}`);
      assert.equal(readFileSync(r96SkipBothCss, "utf8"), r96SkipBothOrig);

      const r96ChildFwCss = join(r96Dir, "r96-child-fw.css");
      writeFileSync(r96ChildFwCss, ".card { @apply *:focus-within:outline-none; }\n");
      const r96ChildFwPlan = applyFloorFixes(r96ChildFwCss, { dryRun: false });
      assert.equal(r96ChildFwPlan.patchesApplied, 1);
      const r96ChildFwTxt = readFileSync(r96ChildFwCss, "utf8");
      assert.ok(r96ChildFwTxt.includes("*:focus-within:ring-2 *:focus-within:ring-offset-2"), `R96 A3-M2/M1 child-fw css: ${r96ChildFwTxt}`);
      assert.equal(r96ChildFwPlan.afterFloor, 0);

      const r96ChildFwTsx = join(r96Dir, "r96-child-fw.tsx");
      writeFileSync(r96ChildFwTsx, 'export const Card = () => <div className="*:focus-within:outline-none"><input aria-label="Search" /></div>;\n');
      const r96ChildFwTwPlan = applyFloorFixes(r96ChildFwTsx, { dryRun: false });
      assert.equal(r96ChildFwTwPlan.patchesApplied, 1);
      const r96ChildFwTwTxt = readFileSync(r96ChildFwTsx, "utf8");
      assert.ok(r96ChildFwTwTxt.includes("*:focus-within:ring-2 *:focus-within:ring-offset-2"), `R96 A3-M2/M1 child-fw tsx: ${r96ChildFwTwTxt}`);
      assert.equal(r96ChildFwTwPlan.afterFloor, 0);

      // R97: external !important outline:none must prevent reusing local outline-only .btn:focus-visible (while rewritten blk is excluded)
      const r97ExtDs = join(r96Dir, "r97-ext-ds.css");
      writeFileSync(r97ExtDs, ".btn:focus-visible { outline: none !important; }\n");
      const r97ExtApp = join(r96Dir, "r97-ext-app.css");
      const r97ExtOrig = ".btn:focus-visible { outline: 2px solid #2563eb; }\n.btn:focus { color: red; outline: none; }\n";
      writeFileSync(r97ExtApp, r97ExtOrig);
      const r97ExtRes = applyFloorFixes(r97ExtApp, { dryRun: false, dsCss: [r97ExtDs] });
      assert.equal(r97ExtRes.beforeFloor, 1, `R97 F1 ext beforeFloor=1: ${JSON.stringify(r97ExtRes)}`);
      assert.equal(r97ExtRes.patchesApplied, 0, `R97 F1 ext must not apply ineffective patch: ${JSON.stringify(r97ExtRes)}`);
      assert.equal((r97ExtRes.manualSkipped || []).length, 1, `R97 F1 ext must report manual skip: ${JSON.stringify(r97ExtRes)}`);
      assert.equal(readFileSync(r97ExtApp, "utf8"), r97ExtOrig);

      const r97AppDs = join(r96Dir, "r97-app-ds.css");
      writeFileSync(r97AppDs, ".btn:focus-visible { outline: none !important; }\n");
      const r97AppCss = join(r96Dir, "r97-app.css");
      writeFileSync(r97AppCss, ".btn:focus-visible { @apply outline-none focus-visible:outline-2; }\n");
      const r97AppRes = applyFloorFixes(r97AppCss, { dryRun: false, dsCss: [r97AppDs] });
      assert.equal(r97AppRes.beforeFloor, 1, `R97 F1 @apply beforeFloor=1: ${JSON.stringify(r97AppRes)}`);
      assert.equal(r97AppRes.afterFloor, 0, `R97 F1 @apply afterFloor=0: ${JSON.stringify(r97AppRes)}`);
      assert.equal(r97AppRes.patchesApplied, 1, `R97 F1 @apply patchesApplied=1: ${JSON.stringify(r97AppRes)}`);
      assert.ok(readFileSync(r97AppCss, "utf8").includes("focus-visible:ring-2"), readFileSync(r97AppCss, "utf8"));

      // R101 A3-H1: already-accessible same-file :focus pairs stay clean (0 Floor) while persistent later unfixable overrides block doomed :focus-visible insertions
      for (const [label, fname, cssBody] of [
        [
          "box-shadow same-file :focus sibling accessible",
          "r101-boxshadow-ok.css",
          ".btn:focus { outline: none; color: red; }\n.btn:focus { outline: 0; box-shadow: 0 0 0 2px var(--ring); }\n",
        ],
        [
          "border same-file :focus sibling accessible",
          "r101-border-ok.css",
          ".btn { outline: none; color: red; }\n.btn:focus { outline: 0; border: 2px solid var(--ring); }\n",
        ],
        [
          "broader same-file :focus sibling after @media accessible",
          "r101-media-ok.css",
          "@media (min-width: 768px) { .btn:focus { outline: none; color: red; } }\n.btn:focus { outline: 0; box-shadow: 0 0 0 2px var(--ring); }\n",
        ],
        [
          "bare .btn:focus covered by later :focus box-shadow accessible",
          "r101-rewrite-ok.css",
          ".btn:focus { outline: none; }\n.btn:focus { outline: 0; box-shadow: 0 0 0 2px var(--ring); }\n",
        ],
      ]) {
        const r101OkCss = join(scratch, fname);
        writeFileSync(r101OkCss, cssBody);
        const passOk = applyFloorFixes(r101OkCss, { dryRun: false });
        assert.equal(passOk.beforeFloor, 0, `R101 A3-H1 (${label}) beforeFloor: ${JSON.stringify(passOk)}`);
        assert.equal(passOk.patchesApplied, 0, `R101 A3-H1 (${label}) patches: ${JSON.stringify(passOk)}`);
        assert.equal(passOk.manualSkipped.length, 0, `R101 A3-H1 (${label}) skipped: ${JSON.stringify(passOk)}`);
        assert.equal(passOk.afterFloor, 0, `R101 A3-H1 (${label}) afterFloor: ${JSON.stringify(passOk)}`);
      }

      for (const [label, fname, cssBody, expPatches, expSkipped, expAfter] of [
        [
          "narrower @media after does not block",
          "r101-narrower-ok.css",
          ".btn:focus { outline: none; color: red; }\n@media (min-width: 768px) { .btn:focus { outline: 0; box-shadow: 0 0 0 2px var(--ring); } }\n",
          1,
          0,
          0,
        ],
        [
          "persistent :is(.btn):focus later rule unrewritable",
          "r101-is-override-skip.css",
          ".btn:focus { outline: none; color: red; }\n:is(.btn):focus { outline: 0; color: blue; }\n",
          0,
          2,
          2,
        ],
        [
          "broader persistent :is(.btn):focus later rule after @media unrewritable",
          "r101-is-media-skip.css",
          "@media (min-width: 768px) { .btn:focus { outline: none; color: red; } }\n:is(.btn):focus { outline: 0; color: blue; }\n",
          0,
          2,
          2,
        ],
        [
          "canRewriteSelector with persistent :is(.btn):focus override avoids doomed :focus-visible",
          "r101-is-rewrite-only.css",
          ".btn:focus { outline: none; }\n:is(.btn):focus { outline: 0; color: blue; }\n",
          1,
          1,
          1,
        ],
      ]) {
        const r101Css = join(scratch, fname);
        writeFileSync(r101Css, cssBody);
        const pass1 = applyFloorFixes(r101Css, { dryRun: false });
        assert.equal(pass1.patchesApplied, expPatches, `R101 A3-H1 (${label}) pass1 patches: ${JSON.stringify(pass1)}`);
        assert.equal(pass1.manualSkipped.length, expSkipped, `R101 A3-H1 (${label}) pass1 skipped: ${JSON.stringify(pass1)}`);
        assert.equal(pass1.afterFloor, expAfter, `R101 A3-H1 (${label}) pass1 afterFloor: ${JSON.stringify(pass1)}`);
        if (fname === "r101-is-rewrite-only.css") {
          const patchedTxt = readFileSync(r101Css, "utf8");
          assert.match(patchedTxt, /\.btn:focus:not\(:focus-visible\)/);
          assert.doesNotMatch(patchedTxt, /\.btn:focus-visible\s*\{/);
        }
        const pass2 = applyFloorFixes(r101Css, { dryRun: false });
        assert.equal(pass2.patchesApplied, 0, `R101 A3-H1 (${label}) pass2 must be idempotent (0 patches): ${readFileSync(r101Css, "utf8")}`);
      }

      // R102 A3-H2: target-prefix vs conditional-prefix ordering (*:cond: vs cond:*:) must be preserved
      for (const [label, fname, tsxBody, mustHave, mustNotHave] of [
        [
          "child predicates after *:",
          "r102-child-preds.tsx",
          '<ul className="*:first:outline-none *:aria-selected:outline-none *:data-[open=true]:outline-none" />\n',
          [
            "*:first:focus-visible:ring-2",
            "*:aria-selected:focus-visible:ring-2",
            "*:data-[open=true]:focus-visible:ring-2",
          ],
          ["first:*:", "aria-selected:*:", "data-[open=true]:*:"],
        ],
        [
          "parent predicate before *:",
          "r102-parent-pred.tsx",
          '<ul className="first:*:outline-none" />\n',
          ["first:*:focus-visible:ring-2"],
          ["*:first:focus-visible:"],
        ],
        [
          "focus-within before *:cond:",
          "r102-fw-before-target.tsx",
          '<ul className="focus-within:*:first:outline-none" />\n',
          ["focus-within:*:first:ring-2", "focus-within:*:first:ring-offset-2"],
          ["*:first:focus-within:"],
        ],
        [
          "theme before *:cond:",
          "r102-dark-target-cond.tsx",
          '<ul className="dark:*:first:outline-none" />\n',
          ["dark:*:first:focus-visible:ring-2"],
          ["dark:first:*:"],
        ],
      ]) {
        const fp = join(scratch, fname);
        writeFileSync(fp, tsxBody);
        const pass1 = applyFloorFixes(fp, { dryRun: false });
        const fixedSrc = readFileSync(fp, "utf8");
        assert.equal(pass1.afterFloor, 0, `R102 A3-H2 (${label}) pass1 afterFloor: ${JSON.stringify(pass1)} / ${fixedSrc}`);
        assert.ok(pass1.patchesApplied >= 1, `R102 A3-H2 (${label}) expected >=1 patch: ${JSON.stringify(pass1)}`);
        for (const tok of mustHave) {
          assert.ok(fixedSrc.includes(tok), `R102 A3-H2 (${label}) expected '${tok}' in:\n${fixedSrc}`);
        }
        for (const badTok of mustNotHave) {
          assert.ok(!fixedSrc.includes(badTok), `R102 A3-H2 (${label}) unexpected inverted '${badTok}' in:\n${fixedSrc}`);
        }
        const pass2 = applyFloorFixes(fp, { dryRun: false });
        assert.equal(pass2.patchesApplied, 0, `R102 A3-H2 (${label}) pass2 must be idempotent: ${readFileSync(fp, "utf8")}`);
      }
    }
  });

  section("r103", () => {
    // R103 A3-M1 (JS hex/unicode escape mapping in Tailwind Floor remediation) & A3-M2 (buildOrderedFocusRingPrefix target preservation)
    {
      const r103OutEsc = join(scratch, "r103-esc-out.tsx");
      writeFileSync(r103OutEsc, 'export const A = () => <button className={"outline\\x2dnone"}>x</button>;\n');
      const r103OutRes = applyFloorFixes(r103OutEsc, { dryRun: false });
      assert.equal(r103OutRes.afterFloor, 0, `R103 A3-M1a outline\\x2dnone must remediate to afterFloor 0: ${JSON.stringify(r103OutRes)}`);
      assert.equal(r103OutRes.patchesApplied, 1);

      // In a folder of its own: the rules for `button` of the other cases count for this one too.
      mkdirSync(join(scratch, "r103-tw"));
      const r103TwEsc = join(scratch, "r103-tw", "r103-esc-tw.tsx");
      writeFileSync(r103TwEsc, 'export const B = () => <button className={"hover\\x3atransition\\x2dall open:bg-primary"}>x</button>;\n');
      const r103TwRes = applyFloorFixes(r103TwEsc, { dryRun: false });
      const r103TwFixed = readFileSync(r103TwEsc, "utf8");
      assert.equal(r103TwRes.afterFloor, 0, `R103 A3-M1a transition escapes must remediate cleanly: ${r103TwFixed}`);
      assert.match(r103TwFixed, /hover\\x3atransition(?!-)/, `Expected preserved hover\\x3a prefix in: ${r103TwFixed}`);

      const r103VarEsc = join(scratch, "r103-esc-var.tsx");
      writeFileSync(r103VarEsc, 'export const C = () => <button className={"d\\x61rk\\x3aoutline\\x2dnone"}>x</button>;\n');
      const r103VarRes = applyFloorFixes(r103VarEsc, { dryRun: false });
      const r103VarFixed = readFileSync(r103VarEsc, "utf8");
      assert.equal(r103VarRes.afterFloor, 0, `R103 A3-M1a dark variant escape must remediate cleanly: ${r103VarFixed}`);
      assert.ok(r103VarFixed.includes("d\\x61rk:focus-visible:ring-2"), `Expected intact d\\x61rk escape in: ${r103VarFixed}`);

      const r103SafePair = join(scratch, "r103-esc-safe.tsx");
      writeFileSync(
        r103SafePair,
        'export const E = () => <><button aria-label="Safe" className={"outline-none focus-visible\\x3aring-2"} /><button aria-label="Naked" className="outline-none" /></>;\n'
      );
      const r103SafePlan = planFloorFixes(r103SafePair);
      assert.equal(r103SafePlan.patchesPlanned, 1, `R103 A3-M1b must plan only 1 patch (skipping safe first button): ${JSON.stringify(r103SafePlan)}`);
      const r103SafeRes = applyFloorFixes(r103SafePair, { dryRun: false });
      const r103SafeFixed = readFileSync(r103SafePair, "utf8");
      assert.equal(r103SafeRes.afterFloor, 0);
      assert.ok(
        r103SafeFixed.includes('className={"outline-none focus-visible\\x3aring-2"}'),
        `R103 A3-M1b must not mutate safe first button: ${r103SafeFixed}`
      );

      assert.equal(
        buildOrderedFocusRingPrefix(
          "[&>button:focus]:outline-none",
          "[&>button:focus]:outline-none",
          "focus-visible",
          splitTailwindVariants("[&>button:focus]:outline-none")
        ),
        "[&>button]:focus-visible:",
        "R103 A3-M2: buildOrderedFocusRingPrefix must retain target selector from combined target+focus variant"
      );
      const r103ArbTarg = join(scratch, "r103-arb-target.tsx");
      writeFileSync(r103ArbTarg, 'export const F = () => <div className="[&>button:focus]:outline-none" />;\n');
      const r103ArbPlan = planFloorFixes(r103ArbTarg);
      assert.equal(r103ArbPlan.patchesPlanned, 0);
      assert.equal(
        r103ArbPlan.manualSkipped.some((sk) => /arbitrary descendant/i.test(sk.reason)),
        true,
        "R103 A3-M2: arbitrary target outline removal still stays skipped for manual review"
      );
    }
  });

  section("r107", () => {
    // R107 A3-3 (sibling has-[+...]/has-[~...] preservation) & A3-4 (combined [&.cond:focus] predicate preservation)
    {
      const r107SibTsx = join(scratch, "r107-sib.tsx");
      writeFileSync(r107SibTsx, 'export const B = () => <div className="has-[+input:focus]:outline-none" />;\n');
      const r107SibRes = applyFloorFixes(r107SibTsx, { dryRun: false });
      assert.equal(r107SibRes.beforeFloor, 1);
      assert.equal(r107SibRes.afterFloor, 0);
      assert.equal(r107SibRes.manualSkipped.length, 0);
      const r107SibOut = readFileSync(r107SibTsx, "utf8");
      assert.match(r107SibOut, /has-\[\+input:focus\]:ring-2 has-\[\+input:focus\]:ring-offset-2/);
      assert.doesNotMatch(r107SibOut, /focus-within:/);

      const r107SibCss = join(scratch, "r107-sib.css");
      writeFileSync(r107SibCss, ".a { @apply has-[+input:focus]:outline-none; }\n");
      const r107CssRes = applyFloorFixes(r107SibCss, { dryRun: false });
      assert.equal(r107CssRes.beforeFloor, 1);
      assert.equal(r107CssRes.afterFloor, 0);
      const r107CssOut = readFileSync(r107SibCss, "utf8");
      assert.match(r107CssOut, /has-\[\+input:focus\]:ring-2 has-\[\+input:focus\]:ring-offset-2/);
      assert.doesNotMatch(r107CssOut, /focus-within:/);

      const r107CondTsx = join(scratch, "r107-cond.tsx");
      writeFileSync(r107CondTsx, 'export const D = () => <button className="[&.open:focus]:outline-none">D</button>;\n');
      const r107CondRes = applyFloorFixes(r107CondTsx, { dryRun: false });
      assert.equal(r107CondRes.beforeFloor, 1);
      assert.equal(r107CondRes.afterFloor, 0);
      assert.match(readFileSync(r107CondTsx, "utf8"), /\[&\.open\]:focus-visible:ring-2 \[&\.open\]:focus-visible:ring-offset-2/);

      const r107CaseTsx = join(scratch, "r107-case.tsx");
      writeFileSync(
        r107CaseTsx,
        "<button aria-label='Open' className='[&.Open:focus]:outline-none' />\n<button aria-label='Open 1' className='[&[data-open=\"1\"]:focus]:outline-none' />\n"
      );
      const r107CaseRes = applyFloorFixes(r107CaseTsx, { dryRun: false });
      assert.equal(r107CaseRes.beforeFloor, 2);
      assert.equal(r107CaseRes.afterFloor, 0);
      const r107CaseOut = readFileSync(r107CaseTsx, "utf8");
      assert.match(r107CaseOut, /\[&\.Open\]:focus-visible:ring-2/);
      assert.match(r107CaseOut, /\[&\[data-open="1"\]:focus\]:outline-none \[&\[data-open="1"\]\]:focus-visible:ring-2/);

      const r107CombTsx = join(scratch, "r107-comb.tsx");
      writeFileSync(r107CombTsx, '<div className="[&.open:has(+input:focus)]:outline-none" />\n');
      const r107CombRes = applyFloorFixes(r107CombTsx, { dryRun: false });
      assert.equal(r107CombRes.beforeFloor, 1);
      assert.equal(r107CombRes.afterFloor, 0);
      const r107CombOut = readFileSync(r107CombTsx, "utf8");
      assert.equal(
        r107CombOut.trim(),
        '<div className="[&.open:has(+input:focus)]:outline-none [&.open:has(+input:focus)]:ring-2 [&.open:has(+input:focus)]:ring-offset-2" />'
      );
    }
  });

  section("r109", () => {
    // R109 A3-1 (isBlockUnfixableOutlineRemoval alignment with unfixable @apply, split :focus/:focus-visible, and JSX dynamic/escaped selectors & bodies)
    {
      for (const [fn, src] of [
        ["r109-apply-conflict.css", ".btn { color: red; outline: none; }\n.btn:focus-visible { @apply outline-none ring-0; }\n"],
        ["r109-split-focus-fv.css", ".btn { color: red; outline: none; }\n.btn:focus, .btn:focus-visible { outline: none; }\n"],
        ["r109-dyn-outline.tsx", 'export const C = ({ w }) => <style jsx>{`\n  .btn { color: red; outline: none; }\n  .btn:focus-visible { outline: ${w} solid transparent; }\n`}</style>;\n'],
        ["r109-dyn-sel.tsx", 'export const C = ({ c }) => <style jsx>{`\n  .btn { color: red; outline: none; }\n  .btn:focus-visible, .${c}:focus-visible { outline: none; }\n`}</style>;\n'],
        ["r109-escaped-sel.tsx", 'export const C = () => <style jsx>{`\n  .btn { color: red; outline: none; }\n  .btn[data-x=\\"a\\"]:focus-visible { outline: none; }\n`}</style>;\n'],
        ["r109-escaped-sel-comma.tsx", 'export const C = () => <style jsx>{`\n  .btn { color: red; outline: none; }\n  .btn:focus-visible, .other[data-x=\\"a\\"]:focus-visible { outline: none; }\n`}</style>;\n'],
      ]) {
        const fp = join(scratch, fn);
        writeFileSync(fp, src);
        const r1 = applyFloorFixes(fp, { dryRun: false, dsCss: false });
        assert.equal(r1.patchesApplied, 0, `R109 (${fn}) must not emit dead fallback rule`);
        assert.equal(r1.beforeFloor, 2, `R109 (${fn}) beforeFloor must be 2`);
        assert.equal(r1.afterFloor, 2, `R109 (${fn}) afterFloor must stay 2`);
        assert.equal(r1.manualSkipped.length, 2, `R109 (${fn}) must skip both rules manually`);
        assert.equal(readFileSync(fp, "utf8"), src, `R109 (${fn}) file contents must remain unchanged`);
        const r2 = applyFloorFixes(fp, { dryRun: false, dsCss: false });
        assert.equal(r2.patchesApplied, 0, `R109 (${fn}) second run must stay idempotent`);
      }

      const r109FixableApply = join(scratch, "r109-apply-fixable.css");
      writeFileSync(r109FixableApply, ".btn { color: red; outline: none; }\n.btn:focus-visible { @apply outline-none; }\n");
      const r109FixRes = applyFloorFixes(r109FixableApply, { dryRun: false, dsCss: false });
      assert.equal(r109FixRes.beforeFloor, 2, "R109 positive control beforeFloor must be 2");
      assert.equal(r109FixRes.afterFloor, 0, "R109 positive control afterFloor must drop to 0");
      assert.equal(r109FixRes.manualSkipped.length, 0, "R109 positive control must have no manual skips");
    }
  });

  section("r110", () => {
    // R110 A3 (all CSS-suppressed @apply outline removals paired + JS identity-escaped Tailwind utilities)
    {
      const r110MultiSup = join(scratch, "r110-multi-sup.css");
      writeFileSync(
        r110MultiSup,
        ".btn { @apply hover:outline-none focus:outline-none hover:focus-visible:ring-2 focus-visible:ring-2; box-shadow: none !important; }\n"
      );
      const r110MultiRes = applyFloorFixes(r110MultiSup, { dryRun: false, dsCss: false });
      assert.equal(r110MultiRes.beforeFloor, 1, "R110 multi-suppressed beforeFloor must be 1");
      assert.equal(r110MultiRes.afterFloor, 0, "R110 multi-suppressed afterFloor must drop to 0");
      assert.equal(r110MultiRes.manualSkipped.length, 0, "R110 multi-suppressed must not skip");
      const r110MultiOut = readFileSync(r110MultiSup, "utf8");
      assert.match(r110MultiOut, /hover:focus-visible:outline-2/, "R110 multi-suppressed must pair hover removal");
      assert.match(r110MultiOut, /(?:^|\s)focus-visible:outline-2/, "R110 multi-suppressed must pair focus removal");

      const r110Mixed = join(scratch, "r110-mixed.css");
      writeFileSync(
        r110Mixed,
        ".btn { @apply sm:outline-none md:outline-none sm:focus-visible:ring-2; box-shadow: none !important; }\n"
      );
      const r110MixedRes = applyFloorFixes(r110Mixed, { dryRun: false, dsCss: false });
      assert.equal(r110MixedRes.beforeFloor, 1, "R110 mixed beforeFloor must be 1");
      assert.equal(r110MixedRes.afterFloor, 0, "R110 mixed afterFloor must drop to 0");
      assert.equal(r110MixedRes.manualSkipped.length, 0, "R110 mixed must not skip");
      const r110MixedOut = readFileSync(r110Mixed, "utf8");
      assert.match(r110MixedOut, /sm:focus-visible:outline-2/, "R110 mixed must pair sm CSS-suppressed removal");
      assert.match(r110MixedOut, /md:focus-visible:outline-2/, "R110 mixed must pair md uncovered removal");

      const r110Multiline = join(scratch, "r110-multiline.css");
      writeFileSync(
        r110Multiline,
        ".btn {\n  @apply\n    sm:outline-none\n    md:outline-none\n    sm:focus-visible:ring-2;\n  box-shadow: none !important;\n}\n"
      );
      const r110MlRes = applyFloorFixes(r110Multiline, { dryRun: false, dsCss: false });
      assert.equal(r110MlRes.beforeFloor, 1, "R110 multiline mixed beforeFloor must be 1");
      assert.equal(r110MlRes.afterFloor, 0, "R110 multiline mixed afterFloor must drop to 0");
      assert.equal(r110MlRes.manualSkipped.length, 0, "R110 multiline mixed must not skip");

      mkdirSync(join(scratch, "r110-tw")); // away from the rules for `div` of the other cases
      const r110JsEsc = join(scratch, "r110-tw", "r110-js-esc.tsx");
      writeFileSync(
        r110JsEsc,
        '<div className={"transition\\-all open:bg-primary"} />\n<button aria-label="Esc" className={"outline\\-none"} />\n'
      );
      const r110EscRes = applyFloorFixes(r110JsEsc, { dryRun: false, dsCss: false });
      assert.equal(r110EscRes.beforeFloor, 2, "R110 JS identity-escaped Floor classes beforeFloor must be 2");
      assert.equal(r110EscRes.afterFloor, 0, "R110 JS identity-escaped Floor classes afterFloor must drop to 0");
      assert.equal(r110EscRes.manualSkipped.length, 0, "R110 JS identity-escaped Floor classes must auto-fix cleanly");
    }
  });

  section("r112", () => {
    // R112 regression tests (Area 3: quoted Tailwind arbitrary attribute variants auto-remediation)
    {
      const r112Dir = join(scratch, "r112-quoted-tw");
      mkdirSync(r112Dir, { recursive: true });

      const r112Tsx = join(r112Dir, "Quoted.tsx");
      writeFileSync(r112Tsx, '<button aria-label="Open" className=\'[data-state="open"]:focus:outline-none\' />\n');
      const r112TsxRes = applyFloorFixes(r112Tsx, { dryRun: false, dsCss: false });
      assert.equal(r112TsxRes.beforeFloor, 1, "R112 Quoted.tsx beforeFloor must be 1");
      assert.equal(r112TsxRes.afterFloor, 0, "R112 Quoted.tsx afterFloor must be 0");
      assert.equal(r112TsxRes.manualSkipped.length, 0, "R112 Quoted.tsx must not skip");
      const r112TsxOut = readFileSync(r112Tsx, "utf8");
      assert.ok(r112TsxOut.includes('[data-state="open"]:focus-visible:ring-2'), "R112 Quoted.tsx must preserve quoted variant");
      assert.equal(r112TsxOut.includes("\u001f") || r112TsxOut.includes("______"), false, "R112 Quoted.tsx must not leak mask chars");

      const r112Css = join(r112Dir, "quoted.css");
      writeFileSync(r112Css, '.btn { @apply [data-state="open"]:focus:outline-none; }\n');
      const r112CssRes = applyFloorFixes(r112Css, { dryRun: false, dsCss: false });
      assert.equal(r112CssRes.beforeFloor, 1, "R112 quoted.css beforeFloor must be 1");
      assert.equal(r112CssRes.afterFloor, 0, "R112 quoted.css afterFloor must be 0");
      assert.equal(r112CssRes.manualSkipped.length, 0, "R112 quoted.css must not skip");
      assert.ok(readFileSync(r112Css, "utf8").includes('[data-state="open"]:focus-visible:ring-2'), "R112 quoted.css must preserve quoted variant");

      const r112SpTsx = join(r112Dir, "quoted-space.tsx");
      writeFileSync(r112SpTsx, '<button aria-label="Open" className=\'[data-label="a b"]:focus:outline-none\' />\n');
      const r112SpTsxRes = applyFloorFixes(r112SpTsx, { dryRun: false, dsCss: false });
      assert.equal(r112SpTsxRes.beforeFloor, 1);
      assert.equal(r112SpTsxRes.afterFloor, 0);
      assert.equal(r112SpTsxRes.manualSkipped.length, 0);
      const r112SpTsxOut = readFileSync(r112SpTsx, "utf8");
      assert.ok(r112SpTsxOut.includes('[data-label="a b"]:focus-visible:ring-2'), "R112 quoted-space.tsx must preserve real space");
      assert.equal(r112SpTsxOut.includes("\u001f"), false);

      const r112SpCss = join(r112Dir, "quoted-space.css");
      writeFileSync(r112SpCss, '.btn { @apply [data-label="a b"]:focus:outline-none; }\n');
      const r112SpCssRes = applyFloorFixes(r112SpCss, { dryRun: false, dsCss: false });
      assert.equal(r112SpCssRes.beforeFloor, 1);
      assert.equal(r112SpCssRes.afterFloor, 0);
      assert.equal(r112SpCssRes.manualSkipped.length, 0);
      const r112SpCssOut = readFileSync(r112SpCss, "utf8");
      assert.ok(r112SpCssOut.includes('[data-label="a b"]:focus-visible:ring-2'), "R112 quoted-space.css must preserve real space");
      assert.equal(r112SpCssOut.includes("\u001f"), false);

      const r112JsEsc = join(r112Dir, "quoted-js-esc.tsx");
      writeFileSync(r112JsEsc, '<button aria-label="Open" className={"[data-state=\\"open\\"]:focus:outline-none"} />\n');
      const r112JsEscRes = applyFloorFixes(r112JsEsc, { dryRun: false, dsCss: false });
      assert.equal(r112JsEscRes.beforeFloor, 1);
      assert.equal(r112JsEscRes.afterFloor, 0);
      assert.equal(r112JsEscRes.manualSkipped.length, 0);
      assert.ok(readFileSync(r112JsEsc, "utf8").includes('[data-state=\\"open\\"]:focus-visible:ring-2'), "R112 quoted-js-esc.tsx must preserve escaped quotes");

      const r112Desc = join(r112Dir, "quoted-desc.tsx");
      writeFileSync(r112Desc, '<button aria-label="Open" className=\'[&_a[data-state="open"]]:focus:outline-none\' />\n');
      const r112DescRes = applyFloorFixes(r112Desc, { dryRun: false, dsCss: false });
      assert.equal(r112DescRes.beforeFloor, 1);
      assert.equal(r112DescRes.afterFloor, 1);
      assert.equal(r112DescRes.manualSkipped.length, 1);
      assert.match(r112DescRes.manualSkipped[0].reason, /arbitrary descendant\/child outline removal/);

      // R114: quote-aware splitTwColonSegments + exact variant segment matching in extractUnmaskedFocusSeg
      const r114Dir = join(scratch, "r114");
      mkdirSync(r114Dir, { recursive: true });

      const r114BracketTsx = join(r114Dir, "quoted-open-bracket.tsx");
      writeFileSync(r114BracketTsx, 'export const A = () => <button className=\'md:[data-a="["]:focus:outline-none\'>hi</button>;\n');
      const r114BracketTsxRes = applyFloorFixes(r114BracketTsx, { dryRun: false, dsCss: false });
      assert.equal(r114BracketTsxRes.beforeFloor, 1, "R114 quoted-open-bracket.tsx beforeFloor must be 1");
      assert.equal(r114BracketTsxRes.afterFloor, 0, "R114 quoted-open-bracket.tsx afterFloor must be 0");
      assert.equal(r114BracketTsxRes.manualSkipped.length, 0, "R114 quoted-open-bracket.tsx must not skip");
      assert.ok(
        readFileSync(r114BracketTsx, "utf8").includes('md:[data-a="["]:focus-visible:ring-2 md:[data-a="["]:focus-visible:ring-offset-2'),
        "R114 quoted-open-bracket.tsx must retain [data-a=\"[\"] variant"
      );

      const r114BracketCss = join(r114Dir, "quoted-open-bracket.css");
      writeFileSync(r114BracketCss, '.btn { @apply md:[data-a="["]:focus:outline-none; }\n');
      const r114BracketCssRes = applyFloorFixes(r114BracketCss, { dryRun: false, dsCss: false });
      assert.equal(r114BracketCssRes.beforeFloor, 1, "R114 quoted-open-bracket.css beforeFloor must be 1");
      assert.equal(r114BracketCssRes.afterFloor, 0, "R114 quoted-open-bracket.css afterFloor must be 0");
      assert.equal(r114BracketCssRes.manualSkipped.length, 0, "R114 quoted-open-bracket.css must not skip");
      assert.ok(
        readFileSync(r114BracketCss, "utf8").includes('md:[data-a="["]:focus-visible:ring-2 md:[data-a="["]:focus-visible:ring-offset-2'),
        "R114 quoted-open-bracket.css must retain [data-a=\"[\"] variant"
      );

      const r114ColonFocusTsx = join(r114Dir, "quoted-close-colon-focus.tsx");
      writeFileSync(r114ColonFocusTsx, 'export const B = () => <button className=\'hover:[data-x="]:focus:foo"]:focus:outline-none\'>hi</button>;\n');
      const r114ColonFocusTsxRes = applyFloorFixes(r114ColonFocusTsx, { dryRun: false, dsCss: false });
      assert.equal(r114ColonFocusTsxRes.beforeFloor, 1, "R114 quoted-close-colon-focus.tsx beforeFloor must be 1");
      assert.equal(r114ColonFocusTsxRes.afterFloor, 0, "R114 quoted-close-colon-focus.tsx afterFloor must be 0");
      assert.equal(r114ColonFocusTsxRes.manualSkipped.length, 0, "R114 quoted-close-colon-focus.tsx must not skip");
      assert.ok(
        readFileSync(r114ColonFocusTsx, "utf8").includes('hover:[data-x="]:focus:foo"]:focus-visible:ring-2 hover:[data-x="]:focus:foo"]:focus-visible:ring-offset-2'),
        "R114 quoted-close-colon-focus.tsx must retain quoted ]:focus:foo inside variant"
      );

      const r114JsEscTsx = join(r114Dir, "quoted-js-esc-close-colon.tsx");
      writeFileSync(r114JsEscTsx, '<button aria-label="Open" className={"hover:[data-x=\\"]:focus:foo\\"]:focus:outline-none"} />\n');
      const r114JsEscTsxRes = applyFloorFixes(r114JsEscTsx, { dryRun: false, dsCss: false });
      assert.equal(r114JsEscTsxRes.beforeFloor, 1, "R114 quoted-js-esc-close-colon.tsx beforeFloor must be 1");
      assert.equal(r114JsEscTsxRes.afterFloor, 0, "R114 quoted-js-esc-close-colon.tsx afterFloor must be 0");
      assert.equal(r114JsEscTsxRes.manualSkipped.length, 0, "R114 quoted-js-esc-close-colon.tsx must not skip");
      assert.ok(
        readFileSync(r114JsEscTsx, "utf8").includes('hover:[data-x=\\"]:focus:foo\\"]:focus-visible:ring-2'),
        "R114 quoted-js-esc-close-colon.tsx must retain JS-escaped quotes inside arbitrary variant"
      );

      const r114DecoyTsx = join(r114Dir, "quoted-decoy-group-focus.tsx");
      writeFileSync(r114DecoyTsx, '<button aria-label="Open" className={"[data-x=\\"group\\u002dfocus-within\\"]:group-focus-within:outline-none"} />\n');
      const r114DecoyTsxRes = applyFloorFixes(r114DecoyTsx, { dryRun: false, dsCss: false });
      assert.equal(r114DecoyTsxRes.beforeFloor, 1, "R114 quoted-decoy-group-focus.tsx beforeFloor must be 1");
      assert.equal(r114DecoyTsxRes.afterFloor, 0, "R114 quoted-decoy-group-focus.tsx afterFloor must be 0");
      assert.equal(r114DecoyTsxRes.manualSkipped.length, 0, "R114 quoted-decoy-group-focus.tsx must not skip");
      const r114DecoyOut = readFileSync(r114DecoyTsx, "utf8");
      assert.ok(
        r114DecoyOut.includes('[data-x=\\"group\\u002dfocus-within\\"]:group-focus-within:ring-2'),
        "R114 quoted-decoy-group-focus.tsx must emit real :group-focus-within:ring-2"
      );
      assert.equal(
        r114DecoyOut.includes(':group\\u002dfocus-within:ring-2'),
        false,
        "R114 quoted-decoy-group-focus.tsx must not slice quoted unicode-escaped decoy as focus segment"
      );

      // R116: <style jsx> Stylis // comments must not be mutated/augmented; .js JSX <video> must emit playsInline
      const r116Dir = join(scratch, "r116");
      mkdirSync(r116Dir, { recursive: true });

      const r116StyleJsxSrc = [
        "export const C = () => <style jsx>{\`",
        ".x {",
        "  // width: 100vw;",
        "  // outline: none;",
        "  // color: #112233;",
        "}",
        "\`}</style>;",
        "",
      ].join("\n");
      const r116StyleJsx = join(r116Dir, "style-jsx-comments.tsx");
      writeFileSync(r116StyleJsx, r116StyleJsxSrc);
      const r116StyleJsxRes = applyFloorFixes(r116StyleJsx, { dryRun: false, dsCss: false });
      assert.equal(r116StyleJsxRes.beforeFloor, 0, "R116 <style jsx> // comments must have beforeFloor=0");
      assert.equal(r116StyleJsxRes.filesModified, 0, "R116 <style jsx> // comments must not modify file");
      assert.equal(readFileSync(r116StyleJsx, "utf8"), r116StyleJsxSrc, "R116 <style jsx> // comments must remain unchanged");

      const r116TodoBraceSrc = [
        "export const C = () => <style jsx>{\`",
        ".b {",
        "  // TODO { enable later",
        "}",
        ".b:focus { outline: none; }",
        ".b:focus-visible { outline: 2px solid red; }",
        "\`}</style>;",
        "",
      ].join("\n");
      const r116TodoBrace = join(r116Dir, "style-jsx-todo-brace.tsx");
      writeFileSync(r116TodoBrace, r116TodoBraceSrc);
      const r116TodoBraceRes = applyFloorFixes(r116TodoBrace, { dryRun: false, dsCss: false });
      assert.equal(r116TodoBraceRes.beforeFloor, 0, "R116 <style jsx> // TODO { must not break :focus-visible pairing");
      assert.equal(r116TodoBraceRes.filesModified, 0, "R116 <style jsx> // TODO { must not modify file");
      assert.equal(readFileSync(r116TodoBrace, "utf8"), r116TodoBraceSrc);

      const r116JsVid = join(r116Dir, "video-jsx.js");
      writeFileSync(r116JsVid, "export const V = () => <video autoPlay />;\n");
      const r116JsVidRes = applyFloorFixes(r116JsVid, { dryRun: false, dsCss: false });
      assert.equal(r116JsVidRes.beforeFloor, 1, "R116 .js JSX <video autoPlay /> must have beforeFloor=1");
      assert.equal(r116JsVidRes.afterFloor, 0, "R116 .js JSX <video autoPlay /> must have afterFloor=0");
      assert.equal(readFileSync(r116JsVid, "utf8"), "export const V = () => <video muted playsInline autoPlay />;\n");
    }
  });

  section("r144", () => {
    // R144: Nested :is()/:where() focus & :has(:focus*) arbitrary variants emit clean non-focus prefixes
    {
      const r144Dir = join(scratch, "r144");
      mkdirSync(r144Dir, { recursive: true });
      for (const [slug, clsIn, expectedSub, forbiddenSub] of [
        ["is-fv", "[&.active:is(:focus-visible)]:outline-none", "[&.active]:focus-visible:ring-2", ":is("],
        ["is-hover-fv", "[&.active:is(:hover,:focus-visible)]:outline-none", "[&.active]:focus-visible:ring-2", ":is(:hover,"],
        ["where-hover-f", "[&.active:where(:hover,:focus)]:outline-none", "[&.active]:focus-visible:ring-2", ":where(:hover,"],
        ["is-not-dis", "[&:is(:hover,:focus):not(:disabled)]:outline-none", "[&:not(:disabled)]:focus-visible:ring-2", ":is(:hover,"],
        ["is-hover-has", "[&:is(:hover,:has(:focus-visible))]:outline-none", "focus-within:ring-2 focus-within:ring-offset-2", ":is(:hover,"],
        ["active-is-has", "[&.active:is(:hover,:has(:focus-visible))]:outline-none", "[&.active]:focus-within:ring-2", ":is(:hover,"],
        ["case-preserve", "[&.Active:is(:hover,:focus-visible)]:outline-none", "[&.Active]:focus-visible:ring-2", ":is(:hover,"],
        ["second-is-kept", "[&:is(:hover,:focus-visible):is(.a,.b)]:outline-none", "[&:is(.a,.b)]:focus-visible:ring-2", ":hover"],
      ]) {
        const f = join(r144Dir, `${slug}.tsx`);
        writeFileSync(f, `export const C = () => <button className="${clsIn}">Go</button>;\n`);
        const res = applyFloorFixes(f, { dryRun: false, dsCss: false });
        const out = readFileSync(f, "utf8");
        const idxIn = out.indexOf(clsIn);
        assert.ok(idxIn !== -1, `R144 ${slug}: original class must remain present in ${out}`);
        const emitted = out.slice(idxIn + clsIn.length);
        assert.equal(res.beforeFloor, 1, `R144 ${slug}: expected beforeFloor=1`);
        assert.equal(res.afterFloor, 0, `R144 ${slug}: expected afterFloor=0, out=${out}`);
        assert.ok(emitted.includes(expectedSub), `R144 ${slug}: expected '${expectedSub}' in emitted '${emitted}'`);
        assert.equal(emitted.includes(forbiddenSub), false, `R144 ${slug}: forbidden '${forbiddenSub}' found in emitted '${emitted}'`);
      }

      assert.equal(
        buildOrderedFocusRingPrefix(
          "[&_button:is(:focus-visible)]:outline-none",
          "[&_button:is(:focus-visible)]:outline-none",
          "focus-visible",
          splitTailwindVariants("[&_button:is(:focus-visible)]:outline-none")
        ),
        "[&_button]:focus-visible:",
        "R144 target-is-fv: buildOrderedFocusRingPrefix must strip :is(:focus-visible) cleanly from target variant"
      );
      const r144Targ = join(r144Dir, "target-is-fv.tsx");
      writeFileSync(r144Targ, 'export const C = () => <div className="[&_button:is(:focus-visible)]:outline-none" />;\n');
      const r144TargPlan = planFloorFixes(r144Targ);
      assert.equal(r144TargPlan.patchesPlanned, 0);
      assert.equal(
        r144TargPlan.manualSkipped.some((sk) => /arbitrary descendant/i.test(sk.reason)),
        true,
        "R144 target-is-fv: arbitrary target outline removal remains skipped for manual review"
      );
    }
  });

  section("r145", () => {
    // R145: file & dir symlink deduplication lets canonical real files get remediated cleanly
    {
      const r145Dir = join(scratch, "r145");
      mkdirSync(join(r145Dir, "file-alias/src"), { recursive: true });
      const faCss = join(r145Dir, "file-alias/src/bad.css");
      writeFileSync(faCss, "button:focus { outline: none; }\n");
      mkdirSync(join(r145Dir, "dir-alias/src"), { recursive: true });
      const daCss = join(r145Dir, "dir-alias/src/bad.css");
      writeFileSync(daCss, "button:focus { outline: none; }\n");
      let fileSymOk = true;
      try {
        symlinkSync("bad.css", join(r145Dir, "file-alias/src/a-alias.css"), "file");
      } catch (err) {
        if (isWinSymPerm(err)) fileSymOk = false;
        else throw err;
      }
      let dirSymOk = true;
      try {
        symlinkSync(
          process.platform === "win32" ? join(r145Dir, "dir-alias/src") : "src",
          join(r145Dir, "dir-alias/a-link"),
          dirSymType
        );
      } catch (err) {
        if (isWinSymPerm(err)) dirSymOk = false;
        else throw err;
      }
      if (fileSymOk) {
        const faRes = applyFloorFixes(join(r145Dir, "file-alias"), { dryRun: false, dsCss: false });
        assert.equal(faRes.beforeFloor, 1, `R145 file-alias expected beforeFloor=1: ${JSON.stringify(faRes)}`);
        assert.equal(faRes.afterFloor, 0, `R145 file-alias expected afterFloor=0: ${JSON.stringify(faRes)}`);
        assert.equal(faRes.filesModified, 1);
        assert.equal(faRes.protectedSkipped.length, 0);
      }
      if (dirSymOk) {
        const daRes = applyFloorFixes(join(r145Dir, "dir-alias"), { dryRun: false, dsCss: false });
        assert.equal(daRes.beforeFloor, 1, `R145 dir-alias expected beforeFloor=1: ${JSON.stringify(daRes)}`);
        assert.equal(daRes.afterFloor, 0, `R145 dir-alias expected afterFloor=0: ${JSON.stringify(daRes)}`);
        assert.equal(daRes.filesModified, 1);
        assert.equal(daRes.protectedSkipped.length, 0);
      }
    }
  });

  section("r147", () => {
    // R147: Vue <style scoped> specificity handling in fix-floor
    {
      const r147Dir = join(scratch, "r147-scoped");
      mkdirSync(r147Dir, { recursive: true });
      const case1File = join(r147Dir, "Case1.vue");
      writeFileSync(
        case1File,
        "<style scoped>\nbutton:focus { outline: none; }\n</style>\n<style>\nbutton:focus-visible { outline: 2px solid var(--ring); }\n</style>\n"
      );
      const case1Res = applyFloorFixes(case1File, { dryRun: false, dsCss: false });
      assert.equal(case1Res.beforeFloor, 1, `R147 case1 beforeFloor=1: ${JSON.stringify(case1Res)}`);
      assert.equal(case1Res.afterFloor, 0, `R147 case1 afterFloor=0: ${JSON.stringify(case1Res)}`);
      const case1After = readFileSync(case1File, "utf8");
      assert.match(case1After, /button:focus:not\(:focus-visible\)/);
      assert.equal((case1After.match(/button:focus-visible\s*\{/g) || []).length, 1, "R147 case1 must reuse existing unscoped :focus-visible without duplicating");

      const case2File = join(r147Dir, "Case2.vue");
      writeFileSync(
        case2File,
        "<style scoped>\nbutton:focus { color: red; outline: none; }\n</style>\n<style>\nbutton:focus-visible { outline: 2px solid var(--ring); }\n</style>\n"
      );
      const case2Res = applyFloorFixes(case2File, { dryRun: false, dsCss: false });
      assert.equal(case2Res.beforeFloor, 1, `R147 case2 beforeFloor=1: ${JSON.stringify(case2Res)}`);
      assert.equal(case2Res.afterFloor, 0, `R147 case2 afterFloor=0: ${JSON.stringify(case2Res)}`);
      const case2After = readFileSync(case2File, "utf8");
      const case2ScopedPart = case2After.slice(0, case2After.indexOf("</style>"));
      assert.match(case2ScopedPart, /button:focus-visible\s*\{/, "R147 case2 must insert button:focus-visible inside <style scoped>");

      const case3File = join(r147Dir, "Case3.vue");
      writeFileSync(
        case3File,
        "<style>\nbutton:focus-visible { outline: 2px solid var(--ring); }\n</style>\n<style scoped>\nbutton { color: red; outline: none; }\n</style>\n"
      );
      const case3Res = applyFloorFixes(case3File, { dryRun: false, dsCss: false });
      assert.equal(case3Res.beforeFloor, 1, `R147 case3 beforeFloor=1: ${JSON.stringify(case3Res)}`);
      assert.equal(case3Res.afterFloor, 0, `R147 case3 afterFloor=0: ${JSON.stringify(case3Res)}`);
      const case3After = readFileSync(case3File, "utf8");
      const case3ScopedPart = case3After.slice(case3After.indexOf("<style scoped>"));
      assert.match(case3ScopedPart, /button:focus-visible\s*\{/, "R147 case3 must insert button:focus-visible inside <style scoped>");
    }
  });

  section("r153", () => {
    // R153: case-sensitive CSS & Tailwind focus selector matching in fix-floor
    {
      const r153Dir = join(scratch, "r153-case");
      mkdirSync(r153Dir, { recursive: true });
      const cssCaseFile = join(r153Dir, "Case.css");
      writeFileSync(
        cssCaseFile,
        ".Btn:focus { outline: none; }\n.btn:focus-visible { outline: 2px solid var(--ring); }\n"
      );
      const cssPlan = planFloorFixes(cssCaseFile, { dsCss: false });
      assert.equal(cssPlan.beforeFloor, 1, `R153 .Btn:focus vs .btn:focus-visible expected beforeFloor=1: ${JSON.stringify(cssPlan)}`);
      assert.equal(cssPlan.patchesPlanned >= 1, true, `R153 .Btn:focus must plan a fix patch: ${JSON.stringify(cssPlan)}`);

      const twCaseFile = join(r153Dir, "TwCase.tsx");
      writeFileSync(
        twCaseFile,
        [
          'export const C1 = () => <button className="[&.Active]:focus-visible:outline-none [&.active]:focus-visible:ring-2">1</button>;',
          'export const C3 = () => <button className="group-focus-within/MyCard:outline-none group-focus-within/mycard:ring-2">3</button>;',
        ].join("\n") + "\n"
      );
      const twPlan = planFloorFixes(twCaseFile, { dsCss: false });
      assert.equal(twPlan.beforeFloor, 2, `R153 TW case mismatch expected beforeFloor=2: ${JSON.stringify(twPlan)}`);
      assert.equal(twPlan.patchesPlanned, 2, `R153 TW case mismatch expected patchesPlanned=2: ${JSON.stringify(twPlan)}`);
    }
  });

  section("r154", () => {
    // R154: external @starting-style focus rules must not suppress Floor planning in fix-floor
    {
      const r154Dir = join(scratch, "r154-starting-style");
      mkdirSync(r154Dir, { recursive: true });
      const ssTokens = join(r154Dir, "tokens.css");
      const ssBtn = join(r154Dir, "btn.css");
      writeFileSync(ssTokens, "@starting-style { .btn:focus-visible { outline: 2px solid var(--focus); } }\n");
      writeFileSync(ssBtn, ".btn { outline: none; }\n");
      const ssPlan = planFloorFixes(ssBtn, { dsCss: [ssTokens] });
      assert.equal(ssPlan.beforeFloor, 1, `R154 external @starting-style must leave beforeFloor=1: ${JSON.stringify(ssPlan)}`);
      assert.equal(ssPlan.filesPlanned, 1, `R154 external @starting-style must plan remediation: ${JSON.stringify(ssPlan)}`);
    }
  });

  section("r157", () => {
    // R157: Exhaustive ternary Tailwind focus siblings in fix-floor
    {
      const r157Dir = join(scratch, "r157-ternary");
      mkdirSync(r157Dir, { recursive: true });
      const okCnFile = join(r157Dir, "OkCn.tsx");
      const okCnSrc = 'export const OkCn = ({ ok }: any) => <button className={cn("outline-none", ok ? "focus-visible:ring-2" : "focus-visible:outline-2")}>Go</button>;\n';
      writeFileSync(okCnFile, okCnSrc);
      const okCnRes = applyFloorFixes(okCnFile, { dryRun: false, dsCss: false });
      assert.equal(okCnRes.beforeFloor, 0, `R157 okCn beforeFloor=0: ${JSON.stringify(okCnRes)}`);
      assert.equal(okCnRes.patchesApplied, 0);
      assert.equal(readFileSync(okCnFile, "utf8"), okCnSrc);

      const okTplFile = join(r157Dir, "OkTpl.tsx");
      const okTplSrc = 'export const OkTpl = ({ ok }: any) => <button className={`outline-none ${ok ? "focus-visible:ring-2" : "focus-visible:outline-2"}`}>Go</button>;\n';
      writeFileSync(okTplFile, okTplSrc);
      const okTplRes = applyFloorFixes(okTplFile, { dryRun: false, dsCss: false });
      assert.equal(okTplRes.beforeFloor, 0, `R157 okTpl beforeFloor=0: ${JSON.stringify(okTplRes)}`);
      assert.equal(okTplRes.patchesApplied, 0);
      assert.equal(readFileSync(okTplFile, "utf8"), okTplSrc);

      const partialFile = join(r157Dir, "Partial.tsx");
      writeFileSync(
        partialFile,
        'export const Partial = ({ ok }: any) => <button className={cn("outline-none", ok ? "focus-visible:ring-2" : "px-2")}>Go</button>;\n'
      );
      const partialRes = applyFloorFixes(partialFile, { dryRun: false, dsCss: false });
      assert.equal(partialRes.beforeFloor, 1, `R157 partial ternary expected beforeFloor=1: ${JSON.stringify(partialRes)}`);
      assert.equal(partialRes.afterFloor, 0, `R157 partial ternary expected afterFloor=0: ${JSON.stringify(partialRes)}`);
      assert.equal(partialRes.patchesApplied, 1);

      const mixedTargetFile = join(r157Dir, "MixedTarget.tsx");
      writeFileSync(
        mixedTargetFile,
        'export const MixedTarget = ({ ok }: any) => <div className={cn("outline-none *:outline-none", ok ? "focus-visible:ring-2" : "focus-visible:outline-2")} />;\n'
      );
      const mixedRes = applyFloorFixes(mixedTargetFile, { dryRun: false, dsCss: false });
      assert.equal(mixedRes.beforeFloor, 1, `R157 mixed target expected beforeFloor=1: ${JSON.stringify(mixedRes)}`);
      assert.equal(mixedRes.afterFloor, 0, `R157 mixed target expected afterFloor=0: ${JSON.stringify(mixedRes)}`);
      assert.equal(mixedRes.patchesApplied, 1, `R157 mixed target must only patch *:outline-none: ${JSON.stringify(mixedRes)}`);
      const mixedAfter = readFileSync(mixedTargetFile, "utf8");
      assert.doesNotMatch(mixedAfter, /outline-none focus-visible:ring-2/, "must not modify already-covered self outline-none");
      assert.match(mixedAfter, /\*:outline-none \*:focus-visible:ring-2/, "must fix uncovered *:outline-none");
    }
  });

  section("r160", () => {
    // Round 160: <style jsx> isolation + JS escape offset mapping + group-[&:focus[data-x=\"a b\"]] preservation
    {
      const r160Dir = join(scratch, "r160");
      mkdirSync(r160Dir, { recursive: true });

      const isoJsxFile = join(r160Dir, "IsoJsx.tsx");
      writeFileSync(
        isoJsxFile,
        [
          "export function IsoJsx() {",
          "  return (",
          "    <>",
          "      <style jsx>{`.btn:focus { outline: none; }`}</style>",
          "      <style jsx>{`.btn:focus-visible { outline: 2px solid #00f; }`}</style>",
          "    </>",
          "  );",
          "}",
          "",
        ].join("\n")
      );
      const isoJsxRes = applyFloorFixes(isoJsxFile, { dryRun: false, dsCss: false });
      assert.equal(isoJsxRes.beforeFloor, 1, `R160 sibling <style jsx> must not mask outline:none: ${JSON.stringify(isoJsxRes)}`);
      assert.equal(isoJsxRes.afterFloor, 0);
      assert.match(readFileSync(isoJsxFile, "utf8"), /\.btn:focus:not\(:focus-visible\)/);

      const escJsxFile = join(r160Dir, "EscJsx.tsx");
      writeFileSync(
        escJsxFile,
        "export const EscJsx = () => <style jsx>{`.btn\\u003afocus { outline\\x3a 0; } .box { transition\\x3a all; } .box.is-on { color: red; }`}</style>;\n"
      );
      writePage(r160Dir, "box", "btn");
      const escJsxRes = applyFloorFixes(escJsxFile, { dryRun: false, dsCss: false });
      const escJsxAfter = readFileSync(escJsxFile, "utf8");
      assert.equal(escJsxRes.beforeFloor, 2, `R160 escaped <style jsx> expected 2 findings: ${JSON.stringify(escJsxRes)}`);
      assert.equal(escJsxRes.afterFloor, 0, `R160 escaped <style jsx> must remediate cleanly: ${escJsxAfter}`);
      assert.match(escJsxAfter, /\.box \{ transition-property:/, `R160 transition\\x3a all offset must map without drift: ${escJsxAfter}`);
      assert.doesNotMatch(escJsxAfter, /0;`/, `R160 escaped <style jsx> must not leave broken outline\\x3a 0: ${escJsxAfter}`);

      const grpFile = join(r160Dir, "GroupFocus.tsx");
      writeFileSync(
        grpFile,
        'export const GroupFocus = () => <button aria-label="Group" className={"group-[&:focus[data-x=\\"a b\\"]]:outline-none [&:focus[data-x=\\"c d\\"]]:focus-visible:outline-none"} />;\n'
      );
      const grpRes = applyFloorFixes(grpFile, { dryRun: false, dsCss: false });
      const grpAfter = readFileSync(grpFile, "utf8");
      assert.equal(grpRes.afterFloor, 0, `R160 group-[...] quoted space focus variant must remediate cleanly: ${grpAfter}`);
      assert.equal(grpAfter.includes("\u001f"), false, "R160 must not leak \\u001f placeholder");
      assert.ok(
        grpAfter.includes('group-[&:focus[data-x=\\"a b\\"]]:ring-2') &&
          grpAfter.includes('[&[data-x=\\"c d\\"]]:focus-visible:ring-2'),
        `R160 must preserve escaped quotes and inner spaces: ${grpAfter}`
      );
      assert.equal(
        stripRawCondFromFocusArbitrary('group-[&:focus[data-x=\\"a b\\"]]', "focus"),
        'group-[[data-x=\\"a b\\"]]',
        "R160 stripRawCondFromFocusArbitrary must support group-[...] with quoted spaces and escaped quotes"
      );
    }
  });

  section("wave-1c", () => {
    // Wave 1C: auto-fixes for no-hover-on-disabled, disabled-cursor, focus-outline-keyboard-only
    {
      const w1cDir = join(scratch, "w1c-fixes");
      mkdirSync(join(w1cDir, ".dsaf"), { recursive: true });
      writeFileSync(join(w1cDir, ".dsaf/rules.json"), JSON.stringify({ protectedFiles: ["locked.tsx"] }), "utf8");

      const lockedTsx = join(w1cDir, "locked.tsx");
      writeFileSync(lockedTsx, '<button aria-label="Locked" className="disabled:opacity-50 hover:bg-surface disabled:cursor-pointer focus:ring-2" />\n');

      const btnTsx = join(w1cDir, "Button.tsx");
      const btnOrig = [
        `export function Btn({ active }: { active: boolean }) {`,
        `  return (`,
        `    <>`,
        `      <button className="disabled:opacity-50 hover:bg-surface hover:text-foreground disabled:cursor-pointer focus:ring-2 focus:ring-offset-2">A</button>`,
        `      <button className={cn("disabled:opacity-50", active && "hover:bg-surface")}>B</button>`,
        `      <button className="disabled:opacity-50 enabled:hover:bg-surface disabled:cursor-default focus-visible:outline-none focus:ring-2">Safe</button>`,
        `    </>`,
        `  );`,
        `}`,
        "",
      ].join("\n");
      writeFileSync(btnTsx, btnOrig);

      const styleCss = join(w1cDir, "style.css");
      const cssOrig = [
        `.btn:disabled, [aria-disabled="true"] { cursor: pointer; }`,
        `.tw-btn { @apply disabled:opacity-50 hover:bg-surface disabled:cursor-pointer focus:ring-2; }`,
        `.mixed, .mixed:disabled { cursor: pointer; }`,
        "",
      ].join("\n");
      writeFileSync(styleCss, cssOrig);

      // Dry-run leaves files intact and captures protectedFiles
      const dryRes = applyFloorFixes(w1cDir, { dryRun: true, dsCss: false });
      assert.equal(dryRes.dryRun, true);
      assert.equal(dryRes.protectedSkipped.length, 1);
      assert.ok(dryRes.patchesPlanned >= 6, `Wave 1C dryRun expected >= 6 planned patches: ${JSON.stringify(dryRes)}`);
      assert.equal(readFileSync(btnTsx, "utf8"), btnOrig);
      assert.equal(readFileSync(styleCss, "utf8"), cssOrig);

      // --rule disabled-cursor scoped apply verifies manualSkipped on mixed selector & preserves rest
      const curOnlyRes = applyFloorFixes(w1cDir, { dryRun: false, backup: true, dsCss: false, rules: ["disabled-cursor"] });
      assert.ok(curOnlyRes.backups.length >= 1, "Backup must be written for --apply --backup");
      const btnMid = readFileSync(btnTsx, "utf8");
      assert.ok(btnMid.includes("disabled:cursor-default"), btnMid);
      assert.ok(btnMid.includes("hover:bg-surface hover:text-foreground"), "--rule filter must leave other rules untouched");
      assert.ok(curOnlyRes.manualSkipped.some((m) => m.ruleId === "dsaf/disabled-cursor" && m.line === 3), `Mixed selector must be skipped cleanly: ${JSON.stringify(curOnlyRes.manualSkipped)}`);
      const cssMid = readFileSync(styleCss, "utf8");
      assert.ok(cssMid.includes(`.btn:disabled, [aria-disabled="true"] { cursor: default; }`), cssMid);
      assert.ok(cssMid.includes(`.mixed, .mixed:disabled { cursor: pointer; }`), "Mixed branch selector must NOT be mutated");

      // Apply remaining auto-fixes across Button.tsx and style.css
      const fullRes = applyFloorFixes(w1cDir, { dryRun: false, dsCss: false });
      assert.equal(fullRes.afterFloor, 2, `Only protected locked.tsx and the hover class of an @apply should remain: ${JSON.stringify(fullRes)}`);
      const btnAfter = readFileSync(btnTsx, "utf8");
      assert.ok(btnAfter.includes("enabled:hover:bg-surface enabled:hover:text-foreground"), btnAfter);
      assert.ok(btnAfter.includes('active && "enabled:hover:bg-surface"'), btnAfter);
      assert.ok(btnAfter.includes("focus-visible:ring-2 focus:ring-offset-2"), btnAfter);
      assert.ok(btnAfter.includes("focus-visible:outline-none focus:ring-2"), "focus-visible: sibling must NOT rewrite paired focus:ring-2");

      const cssAfter = readFileSync(styleCss, "utf8");
      assert.ok(cssAfter.includes("@apply disabled:opacity-50 hover:bg-surface disabled:cursor-default focus-visible:ring-2;"), cssAfter);
      assert.equal(scanUiContent(cssAfter, "style.css", { tier: "floor" }).counts.floor, 1);

      // Post-apply check verifies 0 remaining Wave 1C findings on Button.tsx and idempotent 2nd pass
      const postBtnCheck = scanUiContent(btnAfter, "Button.tsx", { tier: "all" }).active.filter((f) =>
        ["dsaf/no-hover-on-disabled", "dsaf/disabled-cursor", "dsaf/focus-outline-keyboard-only"].includes(f.ruleId)
      );
      assert.equal(postBtnCheck.length, 0, `Button.tsx must have 0 Wave 1C findings after fix: ${JSON.stringify(postBtnCheck)}`);
      const secondRun = applyFloorFixes(w1cDir, { dryRun: false, dsCss: false });
      assert.equal(secondRun.patchesApplied, 0, `Second pass must be idempotent: ${JSON.stringify(secondRun)}`);
      assert.ok(readFileSync(lockedTsx, "utf8").includes("hover:bg-surface disabled:cursor-pointer"), "protectedFiles must never be touched");
    }
  });

  section("wave-5", () => {
    // Wave 5: fix-floor support for dsaf/design-md-section-order
    {
      const dmFixDir = join(scratch, "w5-design-md-order");
      mkdirSync(dmFixDir, { recursive: true });
      const dmPath = join(dmFixDir, "DESIGN.md");
      writeFileSync(
        dmPath,
        [
          "# Spec",
          "",
          "## Known Gaps",
          "Pending dark tokens.",
          "",
          "## Colors",
          "- **Canvas**: #ffffff",
          "- **Ink**: #111827",
          "",
        ].join("\n"),
        "utf8"
      );
      const dmPlan = planFloorFixes(dmFixDir, { rules: ["design-md-section-order"] });
      assert.equal(dmPlan.filesPlanned, 1);
      const dmApply = applyFloorFixes(dmFixDir, { rules: ["design-md-section-order"] });
      assert.equal(dmApply.filesModified, 1);
      const dmAfter = readFileSync(dmPath, "utf8");
      assert.ok(dmAfter.indexOf("## Colors") < dmAfter.indexOf("## Known Gaps"), "Colors must reorder ahead of Known Gaps");
      assert.equal(
        dmPlan.files[0].patches[0].summary,
        "Reordered section '## Colors' to canonical DESIGN.md order",
        "section-order patch summary names the heading, not the whole finding message"
      );

      // R13: a heading inside an HTML comment or indented code is not a section boundary, so the reorder keeps the
      // comment and the code inside their sections and moves custom sections with their canonical predecessor.
      const r13Dir = join(scratch, "r13-dm-comment");
      mkdirSync(r13Dir, { recursive: true });
      const r13Path = join(r13Dir, "DESIGN.md");
      writeFileSync(
        r13Path,
        [
          "# DS", "", "## Typography", "Fonts here.", "", "## Brand Voice", "Custom section that belongs after typography.", "",
          "<!--", "## Colors", "old palette, commented out", "-->", "", "## Colors", "Primary red.", "",
          "    ## Spacing (indented code example)", "", "## Changelog", "v1", "",
        ].join("\n"),
        "utf8"
      );
      const r13Plan = planFloorFixes(r13Dir, {});
      assert.equal(r13Plan.patchesPlanned, 1, "R13: the commented '## Colors' must not produce a second section-order patch");
      const r13Apply = applyFloorFixes(r13Dir, {});
      assert.equal(r13Apply.filesModified, 1);
      assert.equal(
        readFileSync(r13Path, "utf8"),
        [
          "# DS", "", "## Colors", "Primary red.", "", "    ## Spacing (indented code example)", "", "## Changelog", "v1", "",
          "## Typography", "Fonts here.", "", "## Brand Voice", "Custom section that belongs after typography.", "",
          "<!--", "## Colors", "old palette, commented out", "-->", "",
        ].join("\n"),
        "R13: reorder keeps the HTML comment and indented code intact"
      );
      assert.equal(planFloorFixes(r13Dir, {}).filesPlanned, 0, "R13: reorder is idempotent");
      const r13OpenText = "## Typography\nt\n\n## Colors\nc\n<!-- open\n";
      writeFileSync(r13Path, r13OpenText, "utf8");
      const r13OpenApply = applyFloorFixes(r13Dir, {});
      assert.equal(r13OpenApply.filesModified, 0, "R13: unterminated HTML comment refuses the reorder");
      assert.equal(readFileSync(r13Path, "utf8"), r13OpenText, "R13: refused reorder leaves DESIGN.md untouched");
      assert.ok(
        r13OpenApply.manualSkipped.some((m) => m.ruleId === "dsaf/design-md-section-order" && /unterminated HTML comment/.test(m.reason)),
        "R13: refused reorder is reported in manualSkipped"
      );
      // Text mode prints each skipped entry with its reason; the run is a partial multi-rule fix, so it still exits 0.
      for (const mode of ["--apply", "--dry-run"]) {
        const r13Cli = spawnSync(process.execPath, [fileURLToPath(FIX_MODULE_URL), r13Dir, "--rule", "design-md-section-order", mode], { encoding: "utf8" });
        assert.equal(r13Cli.status, 0, `R13: refused reorder keeps dsaf fix ${mode} at exit 0: ${r13Cli.stderr}`);
        assert.match(r13Cli.stdout, /^ {2}skipped: 1$/m, `R13: text ${mode} counts the skipped entry`);
        assert.match(
          r13Cli.stdout,
          /^ {4}- DESIGN\.md:L\d+ \[dsaf\/design-md-section-order\] section reorder refused: unterminated HTML comment/m,
          `R13: text ${mode} prints the refusal with its reason:\n${r13Cli.stdout}`
        );
      }
      assert.equal(readFileSync(r13Path, "utf8"), r13OpenText, "R13: the CLI leaves the refused DESIGN.md untouched");

      // R9-ENG-M8 & R9-ENG-M7: DESIGN.md ordering respects central waivers, config warn/rules, and ..bad filename safety
      const dmWaivedDir = join(scratch, "r9-dm-waived");
      mkdirSync(join(dmWaivedDir, ".dsaf"), { recursive: true });
      const dmWaivedPath = join(dmWaivedDir, "DESIGN.md");
      const dmUnsorted = [
        "# Spec",
        "",
        "## Known Gaps",
        "Pending dark tokens.",
        "",
        "## Colors",
        "- **Canvas**: #ffffff",
        "- **Ink**: #111827",
        "",
      ].join("\n");
      writeFileSync(dmWaivedPath, dmUnsorted, "utf8");
      writeFileSync(
        join(dmWaivedDir, ".dsaf/waivers.json"),
        JSON.stringify({
          waivers: [
            {
              rule: "dsaf/design-md-section-order",
              files: ["DESIGN.md"],
              owner: "team-docs",
              reason: "Intentional narrative ordering requested for this specification",
            },
          ],
        })
      );
      const dmWaivedPlan = planFloorFixes(dmWaivedDir, { rules: ["design-md-section-order"], waivers: loadWaivers(dmWaivedDir) });
      assert.equal(dmWaivedPlan.filesPlanned, 0, "R9-ENG-M8: centrally waived dsaf/design-md-section-order must not rewrite DESIGN.md");
      const dmWarnPlan = planFloorFixes(dmWaivedDir, { config: { rules: { "dsaf/design-md-section-order": "warn" } }, waivers: null });
      assert.equal(dmWarnPlan.filesPlanned, 0, "R9-ENG-M8: config warn downgrade on design-md-section-order skips implicit fix");
      const dotBadDir = join(scratch, "r9-dotbad-fix");
      mkdirSync(dotBadDir, { recursive: true });
      writeFileSync(join(dotBadDir, "..bad.css"), ".a { transition: all 0.2s; } .a.is-on { color: red; }\n");
      const dotBadPlan = planFloorFixes(dotBadDir, { config: { ignores: ["ignored/**"] } });
      assert.equal(dotBadPlan.filesPlanned, 1, "R9-ENG-M7: ..bad.css inside target must not be skipped by ignore check");
    }
  });

  section("r4.4", () => {
    // R4.4: Plain CSS no-hover-on-disabled + HTML/JSX a11y Floor auto-fixes (autofocus, positive-tabindex, html-has-lang)
    {
      const r44Dir = join(scratch, "r44-safe-floor");
      mkdirSync(r44Dir, { recursive: true });

      // 1. Plain CSS :hover guard (simple, ::before/::after, nesting &, comma branches, already-guarded, :not(:hover), combined :focus:hover)
      const hoverCss = join(r44Dir, "hover.css");
      writeFileSync(
        hoverCss,
        [
          ".btn:hover {",
          "  background: #2563eb;",
          "  cursor: pointer;",
          "}",
          ".btn:hover::before {",
          "  opacity: 1;",
          "}",
          ".btn {",
          "  &:hover {",
          "    color: #fff;",
          "  }",
          "  &:hover::after {",
          "    opacity: 0.5;",
          "  }",
          "}",
          ".cta:hover, .cta:focus-visible, .cta:disabled:hover, .cta:hover:not(:disabled), .cta:hover:not([aria-disabled=\"true\"]), .cta:not(:hover) {",
          "  border-color: #1d4ed8;",
          "}",
          ".btn-combo:focus:hover {",
          "  outline: none;",
          "}",
          ".btn:disabled {",
          "  cursor: pointer;",
          "}",
          "",
        ].join("\n")
      );
      const hoverRes1 = applyFloorFixes(hoverCss, { dryRun: false, dsCss: false });
      assert.equal(hoverRes1.beforeFloor, 7, `R4.4 hover.css expected beforeFloor=7: ${JSON.stringify(hoverRes1)}`);
      assert.equal(hoverRes1.afterFloor, 0, `R4.4 hover.css expected afterFloor=0: ${JSON.stringify(hoverRes1)}`);
      const hoverOut = readFileSync(hoverCss, "utf8");
      assert.match(hoverOut, /\.btn:hover:where\(:not\(:disabled\):not\(\[aria-disabled="true"\]\)\)\s*\{/);
      assert.match(hoverOut, /\.btn:hover:where\(:not\(:disabled\):not\(\[aria-disabled="true"\]\)\)::before\s*\{/);
      assert.match(hoverOut, /&:hover:where\(:not\(:disabled\):not\(\[aria-disabled="true"\]\)\)\s*\{/);
      assert.match(hoverOut, /&:hover:where\(:not\(:disabled\):not\(\[aria-disabled="true"\]\)\)::after\s*\{/);
      assert.match(
        hoverOut,
        /\.cta:hover:where\(:not\(:disabled\):not\(\[aria-disabled="true"\]\)\), \.cta:focus-visible, \.cta:disabled:hover, \.cta:hover:not\(:disabled\), \.cta:hover:not\(\[aria-disabled="true"\]\), \.cta:not\(:hover\)/
      );
      assert.match(hoverOut, /\.btn-combo:focus:not\(:focus-visible\):hover:where\(:not\(:disabled\):not\(\[aria-disabled="true"\]\)\)\s*\{/);
      assert.match(hoverOut, /\.btn-combo:focus-visible:hover:where\(:not\(:disabled\):not\(\[aria-disabled="true"\]\)\)\s*\{/);
      assert.match(hoverOut, /\.btn:disabled\s*\{\s*cursor:\s*default;\s*\}/);
      const hoverRes2 = applyFloorFixes(hoverCss, { dryRun: false, dsCss: false });
      assert.equal(hoverRes2.patchesApplied, 0, `R4.4 hover.css second pass must be idempotent: ${JSON.stringify(hoverRes2)}`);

      // Regression: :hover + outline:none with canRewriteSelector === false (e.g. .btn:hover { outline: none; } or extra declarations) must guard inserted :focus-visible rule in 1 pass
      const hoverOutlineCss = join(r44Dir, "hover-outline.css");
      writeFileSync(
        hoverOutlineCss,
        [
          ".btn:hover { outline: none; }",
          ".btn-alt:hover { color: #fff; outline: none; }",
          ".btn:disabled { opacity: 0.5; }",
          "",
        ].join("\n")
      );
      const hoPass1 = applyFloorFixes(hoverOutlineCss, { dryRun: false, dsCss: false });
      assert.equal(hoPass1.afterFloor, 0, `R4.4 hover-outline.css expected afterFloor=0 in 1 pass: ${JSON.stringify(hoPass1)}`);
      const hoOut = readFileSync(hoverOutlineCss, "utf8");
      assert.match(hoOut, /\.btn:hover:where\(:not\(:disabled\):not\(\[aria-disabled="true"\]\)\) \{ outline: none; \}/);
      assert.match(hoOut, /\.btn:hover:where\(:not\(:disabled\):not\(\[aria-disabled="true"\]\)\):focus-visible \{/);
      assert.match(hoOut, /\.btn-alt:hover:where\(:not\(:disabled\):not\(\[aria-disabled="true"\]\)\) \{ color: #fff; outline: none; \}/);
      assert.match(hoOut, /\.btn-alt:hover:where\(:not\(:disabled\):not\(\[aria-disabled="true"\]\)\):focus-visible \{/);
      const hoPass2 = applyFloorFixes(hoverOutlineCss, { dryRun: false, dsCss: false });
      assert.equal(hoPass2.patchesApplied, 0, `R4.4 hover-outline.css second pass must be idempotent: ${JSON.stringify(hoPass2)}`);

      // Dynamic ${...} & inline comment selectors must skip safely without corruption
      const hoverSkipTsx = join(r44Dir, "HoverSkip.tsx");
      const hoverSkipOrig = [
        "export const H = ({ id }: { id: string }) => (",
        "  <style jsx>{`",
        "    .btn.${id}:hover { background: #2563eb; }",
        "    .btn/* cmt */:hover { color: #fff; }",
        "    .btn:disabled { opacity: 0.5; }",
        "  `}</style>",
        ");",
        "",
      ].join("\n");
      writeFileSync(hoverSkipTsx, hoverSkipOrig);
      const hoverSkipRes = applyFloorFixes(hoverSkipTsx, { dryRun: false, dsCss: false });
      assert.equal(hoverSkipRes.patchesApplied, 0, "R4.4 dynamic/commented CSS :hover selectors must skip safely");
      assert.equal(readFileSync(hoverSkipTsx, "utf8"), hoverSkipOrig);
      assert.equal(hoverSkipRes.manualSkipped.length, 2);

      // 2. HTML: a11y-html-has-lang + a11y-no-autofocus + a11y-positive-tabindex
      const pageHtml = join(r44Dir, "page.html");
      writeFileSync(
        pageHtml,
        [
          "<!doctype html>",
          '<html class="light">',
          "<head><title>R4.4 Page</title></head>",
          "<body>",
          "  <main>",
          '    <label for="q">Query</label>',
          '    <input id="q" type="text" autofocus>',
          '    <button tabindex="5">Go</button>',
          "    <div tabindex='2'>Box</div>",
          '    <span tabindex=3>Chip</span>',
          "    <button tabindex=\"0\">Zero</button>",
          '    <div tabindex="-1">Hidden</div>',
          "  </main>",
          "</body>",
          "</html>",
          "",
        ].join("\n")
      );
      const htmlRes1 = applyFloorFixes(pageHtml, { dryRun: false, dsCss: false, lang: "vi" });
      assert.equal(htmlRes1.beforeFloor, 5, `R4.4 page.html expected beforeFloor=5: ${JSON.stringify(htmlRes1)}`);
      assert.equal(htmlRes1.afterFloor, 0, `R4.4 page.html expected afterFloor=0: ${JSON.stringify(htmlRes1)}`);
      const pageHtmlOut = readFileSync(pageHtml, "utf8");
      assert.match(pageHtmlOut, /<html lang="vi" class="light">/);
      assert.match(pageHtmlOut, /<input id="q" type="text">/);
      assert.doesNotMatch(pageHtmlOut, /autofocus/i);
      assert.match(pageHtmlOut, /<button tabindex="0">Go<\/button>/);
      assert.match(pageHtmlOut, /<div tabindex='0'>Box<\/div>/);
      assert.match(pageHtmlOut, /<span tabindex=0>Chip<\/span>/);
      assert.match(pageHtmlOut, /<div tabindex="-1">Hidden<\/div>/);
      const htmlRes2 = applyFloorFixes(pageHtml, { dryRun: false, dsCss: false });
      assert.equal(htmlRes2.patchesApplied, 0, `R4.4 page.html second pass must be idempotent: ${JSON.stringify(htmlRes2)}`);

      // Empty lang="" / bare lang on <html> must fix cleanly without duplicate lang
      const emptyLangHtml = join(r44Dir, "empty-lang.html");
      writeFileSync(emptyLangHtml, '<html lang=""><head><title>E</title></head><body><main>Ok</main></body></html>\n');
      const emptyLangRes = applyFloorFixes(emptyLangHtml, { dryRun: false, dsCss: false, lang: "en" });
      assert.equal(emptyLangRes.afterFloor, 0);
      assert.equal(readFileSync(emptyLangHtml, "utf8"), '<html lang="en"><head><title>E</title></head><body><main>Ok</main></body></html>\n');

      const bareLangHtml = join(r44Dir, "bare-lang.html");
      writeFileSync(bareLangHtml, '<html lang><head><title>B</title></head><body><main>Ok</main></body></html>\n');
      const bareLangRes = applyFloorFixes(bareLangHtml, { dryRun: false, dsCss: false, lang: "pt-br" });
      assert.equal(bareLangRes.afterFloor, 0);
      assert.equal(readFileSync(bareLangHtml, "utf8"), '<html lang="pt-BR"><head><title>B</title></head><body><main>Ok</main></body></html>\n');

      const xmlLangHtml = join(r44Dir, "xml-lang.html");
      const xmlLangOrig = '<html xml:lang="de"><head><title>X</title></head><body><main>Ok</main></body></html>\n';
      writeFileSync(xmlLangHtml, xmlLangOrig);
      assert.equal(applyFloorFixes(xmlLangHtml, { dryRun: false, dsCss: false }).patchesApplied, 0);
      assert.equal(readFileSync(xmlLangHtml, "utf8"), xmlLangOrig);

      // 3. JSX/TSX: autoFocus / autoFocus={true} / multiline + tabIndex={N} + dynamic guard
      const formTsx = join(r44Dir, "Form.tsx");
      writeFileSync(
        formTsx,
        [
          "export function Form({ dynFocus }: { dynFocus: boolean }) {",
          "  return (",
          "    <div>",
          '      <input aria-label="First" autoFocus />',
          '      <input aria-label="Second" autoFocus={true} placeholder="Name" />',
          "      <input",
          '        aria-label="Multiline"',
          "        autoFocus",
          '        type="email"',
          "      />",
          '      <input aria-label="SafeFalse" autoFocus={false} />',
          '      <button tabIndex={4}>Submit</button>',
          '      <button tabIndex={(2)}>Next</button>',
          '      <input aria-label="StrTab" tabIndex={"7"} />',
          '      <input aria-label="DynFocus" autoFocus={dynFocus} />',
          "    </div>",
          "  );",
          "}",
          "",
        ].join("\n")
      );
      const formRes1 = applyFloorFixes(formTsx, { dryRun: false, dsCss: false });
      assert.equal(formRes1.beforeFloor, 7, `R4.4 Form.tsx expected beforeFloor=7: ${JSON.stringify(formRes1)}`);
      assert.equal(formRes1.afterFloor, 1, `R4.4 Form.tsx expected only dynamic autoFocus={dynFocus} remaining: ${JSON.stringify(formRes1)}`);
      assert.equal(formRes1.manualSkipped.length, 1);
      assert.equal(formRes1.manualSkipped[0].ruleId, "dsaf/a11y-no-autofocus");
      const formOut = readFileSync(formTsx, "utf8");
      assert.match(formOut, /<input aria-label="First" \/>/);
      assert.match(formOut, /<input aria-label="Second" placeholder="Name" \/>/);
      assert.match(formOut, /<input\n\s+aria-label="Multiline"\n\s+type="email"\n\s+\/>/);
      assert.match(formOut, /<input aria-label="SafeFalse" autoFocus=\{false\} \/>/);
      assert.match(formOut, /<button tabIndex=\{0\}>Submit<\/button>/);
      assert.match(formOut, /<button tabIndex=\{0\}>Next<\/button>/);
      assert.match(formOut, /<input aria-label="StrTab" tabIndex=\{0\} \/>/);
      assert.match(formOut, /<input aria-label="DynFocus" autoFocus=\{dynFocus\} \/>/);
      const formRes2 = applyFloorFixes(formTsx, { dryRun: false, dsCss: false });
      assert.equal(formRes2.patchesApplied, 0, `R4.4 Form.tsx second pass must be idempotent: ${JSON.stringify(formRes2)}`);

      // 4. --rule filter scoping for new R4.4 rules
      const scopedHtml = join(r44Dir, "scoped.html");
      writeFileSync(scopedHtml, '<html><head><title>S</title></head><body><main><input aria-label="Q" autofocus tabindex="3"></main></body></html>\n');
      const onlyTab = applyFloorFixes(scopedHtml, { dryRun: false, dsCss: false, rules: ["a11y-positive-tabindex"] });
      assert.equal(onlyTab.patchesApplied, 1);
      assert.equal(readFileSync(scopedHtml, "utf8"), '<html><head><title>S</title></head><body><main><input aria-label="Q" autofocus tabindex="0"></main></body></html>\n');
      const onlyAf = applyFloorFixes(scopedHtml, { dryRun: false, dsCss: false, rules: ["a11y-no-autofocus"] });
      assert.equal(onlyAf.patchesApplied, 1);
      assert.equal(readFileSync(scopedHtml, "utf8"), '<html><head><title>S</title></head><body><main><input aria-label="Q" tabindex="0"></main></body></html>\n');
      // R14-tokens-6: the page language is not guessed; without --lang the finding stays and is listed as manual
      const noLang = applyFloorFixes(scopedHtml, { dryRun: false, dsCss: false, rules: ["a11y-html-has-lang"] });
      assert.equal(noLang.patchesApplied, 0);
      assert.equal(noLang.afterFloor, 1);
      assert.match(noLang.manualSkipped[0].reason, /--lang <tag>/);
      assert.match(readFileSync(scopedHtml, "utf8"), /^<html><head>/);
      for (const bad of ["", "e", 'en" onload="x', "--apply"]) {
        assert.throws(() => planFloorFixes(scopedHtml, { dsCss: false, lang: bad }), /Invalid --lang/, `lang ${JSON.stringify(bad)}`);
      }
      const onlyLang = applyFloorFixes(scopedHtml, { dryRun: false, dsCss: false, rules: ["a11y-html-has-lang"], lang: "en" });
      assert.equal(onlyLang.patchesApplied, 1);
      assert.equal(onlyLang.afterFloor, 0);
      assert.equal(readFileSync(scopedHtml, "utf8"), '<html lang="en"><head><title>S</title></head><body><main><input aria-label="Q" tabindex="0"></main></body></html>\n');
    }
  });

  section("malformed-rules", () => {
    // Security: repo file names and a malformed .dsaf/rules.json never reach the terminal with raw control characters.
    {
      const ctlRe = /^::|[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/m;
      const ctlRepo = join(scratch, "ctl-out");
      const ctlName = `x\n::error::T${String.fromCharCode(27)}[31m`;
      let ctlMade = true;
      try {
        mkdirSync(join(ctlRepo, ctlName), { recursive: true });
      } catch {
        ctlMade = false; // file system refuses control characters in names (Windows)
      }
      if (ctlMade) {
        writeFileSync(join(ctlRepo, ctlName, "b.css"), "button:focus { outline: none; }\n", "utf8");
        const ctlDry = spawnSync(process.execPath, [fileURLToPath(FIX_MODULE_URL), ctlRepo], { encoding: "utf8" });
        assert.match(ctlDry.stdout, /::error::T/, `control-character fixture must be planned: ${ctlDry.stdout}${ctlDry.stderr}`);
        assert.doesNotMatch(ctlDry.stdout, ctlRe, "dry-run text must escape control characters in file names");
      }
      const ctlRules = join(scratch, "ctl-rules");
      mkdirSync(join(ctlRules, ".dsaf"), { recursive: true });
      mkdirSync(join(ctlRules, ".git"));
      writeFileSync(join(ctlRules, "a.css"), "a { color: red; }\n", "utf8");
      writeFileSync(join(ctlRules, ".dsaf", "rules.json"), `\n::add-mask::X${String.fromCharCode(27)}`, "utf8");
      const ctlFatal = spawnSync(process.execPath, [fileURLToPath(FIX_MODULE_URL), ctlRules], { encoding: "utf8" });
      assert.equal(ctlFatal.status, 2);
      const ctlFatalJson = spawnSync(process.execPath, [fileURLToPath(FIX_MODULE_URL), ctlRules, "--json"], { encoding: "utf8" });
      assert.equal(ctlFatalJson.status, 2);
      assert.equal(JSON.parse(ctlFatalJson.stdout).schema, "dsaf-error/1");
      assert.match(ctlFatal.stderr, /Invalid JSON in /);
      assert.doesNotMatch(ctlFatal.stderr.trimEnd(), ctlRe, "fatal printer must escape control characters");
      assert.equal(ctlFatal.stderr.trimEnd().split("\n").length, 1, "fatal error must stay on one line");
    }
  });

  section("r10-eng-m4", () => {
    // R10-ENG-M4 & R10-SEC-M9: --max-file-size & --rule warn/demotion lock respect in fix-floor
    {
      const r10Fix = join(scratch, "r10-fix");
      mkdirSync(r10Fix, { recursive: true });
      writeFileSync(
        join(r10Fix, "DESIGN.md"),
        "# Spec\n\n## Known Gaps\nNone.\n\n## Colors\n- **Canvas**: #ffffff\n",
        "utf8"
      );
      const sizeSkipPlan = planFloorFixes(r10Fix, { rules: ["design-md-section-order"], maxFileBytes: 5 });
      assert.equal(sizeSkipPlan.filesPlanned, 0, "R10-SEC-M9: maxFileBytes=5 must skip larger DESIGN.md");
      const warnDemotePlan = planFloorFixes(r10Fix, {
        rules: ["design-md-section-order"],
        config: { rules: { "dsaf/design-md-section-order": "warn" } },
      });
      assert.equal(warnDemotePlan.filesPlanned, 0, "R10-ENG-M4: --rule must not bypass config warn demotion");

      const extParentRules = join(scratch, "r10-nogit-parent");
      mkdirSync(join(extParentRules, ".dsaf"), { recursive: true });
      mkdirSync(join(extParentRules, "child"), { recursive: true });
      writeFileSync(join(extParentRules, ".dsaf/rules.json"), JSON.stringify({ protectedFiles: ["app.css"] }));
      writeFileSync(join(extParentRules, "child/app.css"), ".x { transition: all 200ms; } .x.is-on { color: red; }\n");
      const noGitChildPlan = planFloorFixes(join(extParentRules, "child"));
      assert.equal(noGitChildPlan.protectedSkipped.length, 0, "R10-SEC-M9: non-git target must not read .dsaf/rules.json from unenclosed parent");
      assert.equal(noGitChildPlan.filesPlanned, 1);

      // R11-ENG-H1 & R11-ENG-L8: explicit --config lock rejection & non-numeric --max-file-size error order
      const r11Fix = join(scratch, "r11-fix");
      mkdirSync(r11Fix, { recursive: true });
      writeFileSync(join(r11Fix, "a.css"), ".a:focus-visible { outline: none; }\n");
      writeFileSync(join(r11Fix, "dsaf.config.json"), JSON.stringify({ profile: "strict", maxFileSize: 50000, locked: ["profile", "maxFileSize"] }));
      writeFileSync(join(r11Fix, "lax.json"), JSON.stringify({ profile: "wcag22-aa", maxFileSize: 50000 }));
      const fixLockCli = spawnSync(process.execPath, [fileURLToPath(FIX_MODULE_URL), r11Fix, "--config", join(r11Fix, "lax.json"), "--json"], { encoding: "utf8" });
      assert.equal(fixLockCli.status, 2, "R11-ENG-H1: dsaf fix --config must reject locked profile bypass");
      const fixBadSizeCli = spawnSync(process.execPath, [fileURLToPath(FIX_MODULE_URL), r11Fix, "--max-file-size", "abc", "--json"], { encoding: "utf8" });
      assert.equal(fixBadSizeCli.status, 2);
      assert.match(fixBadSizeCli.stderr, /Invalid --max-file-size 'abc'/, "R11-ENG-L8: invalid --max-file-size must fail before lock check without NaN");

      // R12-ENG-H3 & R12-ENG-L10: applyFloorFixes forwards maxFileBytes & DESIGN.md/design.md dedupes on case-insensitive FS
      const r12FixDir = join(scratch, "r12-fix");
      mkdirSync(r12FixDir, { recursive: true });
      writeFileSync(join(r12FixDir, "DESIGN.md"), "---\ncolors:\n  canvas: \"#ffffff\"\n  ink: \"#0f172a\"\n---\n## 5. Layout\n\n## 1. Visual\n\n");
      writeFileSync(join(r12FixDir, "a.css"), ".a:focus-visible { outline: none; }\n");
      writeFileSync(join(r12FixDir, "huge.css"), `.b { outline: none; }\n${" ".repeat(2000)}`);
      const dmPlan = planFloorFixes(r12FixDir, { maxFiles: 10, maxFileBytes: 50 });
      assert.equal(dmPlan.manualSkipped.filter((m) => m.ruleId === "size").length, 1, "R12-ENG-L10: DESIGN.md > maxFileBytes must not be listed twice on case-insensitive FS");
      const appliedWithLimit = applyFloorFixes(r12FixDir, { dryRun: false, maxFileBytes: 50, rules: ["dsaf/no-outline-none-naked"] });
      assert.equal(appliedWithLimit.afterFloor, 0, "R12-ENG-H3: post-fix checkTarget must respect maxFileBytes");

      // R15-ENG-L1: single-file DESIGN.md inline ignore & central floor waiver rejection isolation
      const r15FixDir = join(scratch, "r15-fix");
      mkdirSync(join(r15FixDir, ".git"), { recursive: true });
      mkdirSync(join(r15FixDir, ".dsaf"), { recursive: true });
      const r15Dm = join(r15FixDir, "DESIGN.md");
      writeFileSync(r15Dm, "# Spec\n\n## Known Gaps\nNone.\n\n## Colors\n- **Canvas**: #ffffff\n", "utf8");
      writeFileSync(join(r15FixDir, "a.css"), ".a:focus-visible { outline: none; }\n");
      const r15IgnPlan = planFloorFixes(r15Dm, { rules: ["design-md-section-order"], config: { ignores: ["DESIGN.md"] } });
      assert.equal(r15IgnPlan.filesPlanned, 0, "R15-ENG-L1: single-file DESIGN.md with inline config.ignores must be skipped");
      writeFileSync(
        join(r15FixDir, ".dsaf", "waivers.json"),
        JSON.stringify({
          waivers: [
            { rule: "dsaf/design-md-section-order", files: ["DESIGN.md"], owner: "design", reason: "Attempt central floor waiver on DESIGN.md" },
            { rule: "dsaf/no-outline-none-naked", files: ["a.css"], owner: "design", reason: "Attempt central floor waiver on CSS" },
          ],
        })
      );
      const r15LoadedWaivers = loadWaivers(r15FixDir);
      const r15WaiverPlan = planFloorFixes(r15FixDir, {
        config: { rules: { "dsaf/design-md-section-order": "error" } },
        waivers: r15LoadedWaivers,
      });
      const r15DmEntry = r15WaiverPlan.files.find((f) => f.rel === "DESIGN.md");
      assert.ok(r15DmEntry, "R15-ENG-L1: DESIGN.md must still be planned when central floor waiver is rejected");
      assert.equal(r15DmEntry.patchCount, 1, "R15-ENG-L1: rejected central floor waiver must not inflate DESIGN.md patchCount");
      assert.equal(r15WaiverPlan.protectedSkipped.some((s) => String(s.file).includes("waivers.json")), false, "R15-ENG-L1: central waiver file must not appear in protectedSkipped");

      // R21-SEC-L1: >2 MB .dsaf/rules.json throws cleanly without unbounded read
      const r21RulesDir = join(scratch, "r21-huge-rules");
      mkdirSync(join(r21RulesDir, ".dsaf"), { recursive: true });
      writeFileSync(join(r21RulesDir, "a.css"), ".a:focus-visible { outline: none; }\n");
      writeFileSync(join(r21RulesDir, ".dsaf/rules.json"), `{"protectedFiles":[${'"x",'.repeat(600_000)}"z"]}`);
      assert.throws(() => planFloorFixes(r21RulesDir), /2 MB/i, "R21-SEC-L1: >2 MB .dsaf/rules.json must throw 2 MB limit error");
    }
  });

  section("token-replacement", () => {
    // Token replacement (token-fix.mjs): each safety rule is one case; the hint predicate must agree with the planner.
    {
      const tk = join(scratch, "token-fix");
      mkdirSync(join(tk, ".git"), { recursive: true });
      mkdirSync(join(tk, "src"), { recursive: true });
      writeFileSync(
        join(tk, "src/tokens.css"),
        [
          ":root {",
          "  --color-brand: #1d4ed8;",
          "  --text-color: #ffffff;",
          "  --spinner-color: #ffffff;",
          "  --color-ink: #0f172a;",
          "  --color-accent: #e11d48;",
          "  --color-warn: #f59e0b;",
          "  --color-sky: #0ea5e9;",
          "  --surface: light-dark(#fafafa, #111111);",
          "}",
          '[data-theme="dark"] { --color-ink: #f8fafc; }',
          "@media (prefers-color-scheme: dark) { :root { --color-warn: #b45309; } }",
          ".panel { --scoped-blue: #2563eb; }",
          "@theme { --color-mint: #10b981; }",
          "",
        ].join("\n")
      );
      const tkScss = join(tk, "src/app.scss");
      const tkScssSrc = [
        ".card {",
        "  color: #1d4ed8;",
        "  border-color: #1e4ed9;",
        "  background: #fff;",
        "  outline-color: #0f172a;",
        "  /* legacy #1d4ed8 */",
        "  box-shadow: 0 0 0 1px var(--ring, #1d4ed8);",
        "  border-left-color: darken(#1d4ed8, 10%);",
        "  background-image: linear-gradient(#1d4ed8, #e11d48);",
        "  caret-color: rgba(#e11d48, 0.5);",
        "  text-decoration-color: #f59e0b;",
        "  column-rule-color: #2563eb;",
        "  fill: #fafafa;",
        "  stroke: #10b981;",
        "  border-top-color: #0ea5e9;",
        "  accent-color: #123456;",
        "}",
        '.label::before { content: "#1d4ed8"; color: #E11D48; }',
        ".tok { --local-gap: 4px; color: #e11d48; }",
        "",
      ].join("\n");
      writeFileSync(tkScss, tkScssSrc);
      writeFileSync(join(tk, "src/Sky.tsx"), 'export const Sky = () => <div style={{ "--color-sky": "#000000" }}>x</div>;\n');
      const tkVue = join(tk, "src/Card.vue");
      writeFileSync(tkVue, '<template>\n  <div class="c" style="color: #e11d48">x</div>\n</template>\n<style scoped>\n.c { color: #1d4ed8; }\n</style>\n');
      const tkSvelte = join(tk, "src/Card.svelte");
      writeFileSync(tkSvelte, '<div class="c">x</div>\n<style>\n.c { border-color: #e11d48; }\n</style>\n');

      const tkPlan = planFloorFixes(tk, { dsCss: false });
      const tkPatches = tkPlan.files.flatMap((f) => f.patches.map((p) => `${f.rel}:${p.line}:${p.summary}`));
      const scssPatches = tkPatches.filter((x) => x.startsWith("src/app.scss:"));
      // applied: exact match (L2), gradient arguments (L9 x2), Tailwind @theme token (L14), case-insensitive hex (L18)
      assert.deepEqual(
        scssPatches.map((x) => x.split(":").slice(0, 2).join(":")).sort(),
        ["src/app.scss:14", "src/app.scss:18", "src/app.scss:2", "src/app.scss:9", "src/app.scss:9"].sort(),
        `token fix: unexpected app.scss patches ${JSON.stringify(tkPatches)}`
      );
      assert.ok(tkPatches.some((x) => x === "src/Card.vue:5:Replace #1d4ed8 with var(--color-brand, #1d4ed8) (exact token match)"), "token fix: Vue <style> block");
      assert.ok(tkPatches.some((x) => x.startsWith("src/Card.svelte:3:Replace #e11d48 with var(--color-accent, #e11d48)")), "token fix: Svelte <style> block");
      const tkSkip = (file, line) =>
        tkPlan.manualSkipped.filter((m) => m.file === file && m.line === line && String(m.reason).startsWith("token fix: ")).map((m) => m.reason).join(" | ");
      assert.match(tkSkip("src/app.scss", 3), /near match .*--allow-near/, "rule 1: near matches are listed with the flag that applies them");
      assert.match(tkSkip("src/app.scss", 4), /ambiguous: 2 tokens share this value \(--text-color, --spinner-color\)/, "rule 2: ambiguous value");
      assert.match(tkSkip("src/app.scss", 5), /--color-ink is defined 2 times/, "rule 3: theme-block redefinition");
      assert.match(tkSkip("src/app.scss", 11), /--color-warn is defined 2 times/, "rule 3: media-query redefinition");
      assert.match(tkSkip("src/app.scss", 12), /defined only under `\.panel`/, "rule 3: token not defined at :root");
      assert.match(tkSkip("src/app.scss", 13), /--surface is not a static color/, "rule 3: light-dark() token");
      assert.match(tkSkip("src/app.scss", 15), /--color-sky also occurs in src\/Sky\.tsx:1, where it may get another value/, "rule 3: token also set from a style object");
      assert.equal(tkSkip("src/app.scss", 7), "", "rule 4: a var() fallback is not a dsaf/hardcoded-color finding, so there is nothing to skip");
      assert.match(tkSkip("src/app.scss", 8), /argument of darken\(\)/, "rule 4: Sass function argument");
      assert.match(tkSkip("src/app.scss", 10), /argument of rgba\(\)/, "rule 4: Sass rgba(#hex, a)");
      assert.match(tkSkip("src/app.scss", 19), /block that defines custom properties/, "rule 4: token/theme block");
      assert.match(tkSkip("src/Card.vue", 2), /not inside a stylesheet or <style> block/, "rule 5: inline style attribute is not edited");
      assert.equal(tkSkip("src/app.scss", 16), "", "novel colors are not listed without --rule");

      // The check hint and the planner use one predicate: the plannable markers equal the planned token patches.
      const tkScan = scanTarget(tk, {});
      const plannable = tkScan.ciFindings.active.filter((f) => !f.demotedBy && isTokenFixPlannable(f));
      assert.equal(plannable.length, tkPatches.length, `hint predicate (${plannable.length}) must equal planned token patches (${tkPatches.length})`);

      // Same contract for dsaf/focus-outline-keyboard-only: the rule is fixable, but only Tailwind/@apply ring tokens
      // are patched. CSS `:focus` rules and focus:outline-* tokens must count neither in the hint nor in the plan.
      const fk = join(scratch, "focus-key-hint");
      mkdirSync(join(fk, ".git"), { recursive: true });
      mkdirSync(join(fk, "src"), { recursive: true });
      writeFileSync(
        join(fk, "src/Btn.tsx"),
        [
          'export const B = () => <button className="px-2 focus:ring-2 focus:ring-blue-500">a</button>;',
          'export const C = () => <a className="focus:outline-2 focus:outline-blue-500" href="#">b</a>;',
          'export const D = () => <i className="focus:ring-1 focus:outline-2" tabIndex={0}>c</i>;',
          "",
        ].join("\n")
      );
      writeFileSync(join(fk, "src/btn.css"), ".btn:focus { outline: 2px solid #1d4ed8; }\n.link { @apply focus:ring-2; }\n");
      const fkBase = checkTarget(fk, { tier: "all", profile: "strict" });
      const fkFindings = fkBase.active.filter((f) => f.ruleId === "dsaf/focus-outline-keyboard-only" && !f.demotedBy);
      assert.ok(fkFindings.some((f) => /^CSS `:focus`/.test(f.message) && findingFixPlannable(f) === false), "CSS :focus finding is not plannable");
      assert.ok(fkFindings.some((f) => /`focus:outline-2`/.test(f.message) && findingFixPlannable(f) === false), "focus:outline-* finding is not plannable");
      const fkHint = fkFindings.filter((f) => findingFixPlannable(f) === true);
      const fkPlan = planFloorFixes(fk, { dsCss: false, profile: "strict", rules: ["focus-outline-keyboard-only"] });
      const fkPatches = fkPlan.files.flatMap((f) => f.patches.filter((p) => p.ruleId === "dsaf/focus-outline-keyboard-only"));
      assert.equal(fkHint.length, 4, `focus hint: expected 4 ring-token findings, got ${fkHint.length}`);
      assert.equal(fkHint.length, fkPatches.length, `focus hint predicate (${fkHint.length}) must equal planned focus patches (${fkPatches.length})`);
      const fkManual = fkPlan.manualSkipped.filter((m) => m.ruleId === "dsaf/focus-outline-keyboard-only").map((m) => `${m.file}:${m.line}`);
      // L3's focus:outline-2 is not listed: once its focus:ring-1 sibling becomes focus-visible:, the finding clears.
      assert.deepEqual([...new Set(fkManual)].sort(), ["src/Btn.tsx:2", "src/btn.css:1"], `focus findings the hint does not count are manual: ${JSON.stringify(fkManual)}`);

      // --allow-near adds the near match; --rule hardcoded-color lists novel colors too.
      const nearPlan = planFloorFixes(tk, { dsCss: false, allowNear: true });
      assert.ok(
        nearPlan.files.some((f) => f.rel === "src/app.scss" && f.patches.some((p) => p.line === 3 && /#1e4ed9 with var\(--color-brand, #1e4ed9\) \(near/.test(p.summary))),
        "--allow-near applies the near match"
      );
      const rulePlan = planFloorFixes(tk, { dsCss: false, rules: ["hardcoded-color"] });
      assert.ok(rulePlan.manualSkipped.some((m) => m.file === "src/app.scss" && m.line === 16 && /no token has this value/.test(m.reason)));
      assert.ok(rulePlan.files.every((f) => f.patches.every((p) => p.ruleId === "dsaf/hardcoded-color")));

      // Apply with backup: hazards untouched, exact literals replaced; a second run plans nothing.
      const tkApplied = applyFloorFixes(tk, { dryRun: false, dsCss: false, backup: true });
      assert.equal(tkApplied.patchesApplied, tkPatches.length);
      assert.ok(existsSync(`${tkScss}.dsaf.bak`) && readFileSync(`${tkScss}.dsaf.bak`, "utf8") === tkScssSrc, "backup keeps the original");
      const tkOut = readFileSync(tkScss, "utf8");
      assert.match(tkOut, /^ {2}color: var\(--color-brand, #1d4ed8\);$/m);
      assert.match(tkOut, /linear-gradient\(var\(--color-brand, #1d4ed8\), var\(--color-accent, #e11d48\)\)/);
      assert.match(tkOut, /content: "#1d4ed8"; color: var\(--color-accent, #E11D48\);/, "rule 4: string untouched");
      assert.match(tkOut, /\/\* legacy #1d4ed8 \*\//, "rule 4: comment untouched");
      assert.match(tkOut, /var\(--ring, #1d4ed8\)/);
      assert.match(tkOut, /darken\(#1d4ed8, 10%\)/);
      assert.match(tkOut, /rgba\(#e11d48, 0\.5\)/);
      assert.match(tkOut, /border-color: #1e4ed9;/, "rule 1: near match not applied by default");
      assert.match(tkOut, /background: #fff;/);
      assert.match(readFileSync(join(tk, "src/tokens.css"), "utf8"), /--color-brand: #1d4ed8;/, "token definitions untouched");
      assert.match(readFileSync(tkVue, "utf8"), /style="color: #e11d48"/);
      const tkAgain = planFloorFixes(tk, { dsCss: false });
      assert.equal(tkAgain.patchesPlanned, 0, "idempotent: a second run plans zero patches");
      assert.equal(planFloorFixes(tk, { dsCss: false, maxFiles: 0, allowNear: true }).filesPlanned, 0, "--max-files 0 caps token fixes too");
    }
  });

  section("r14-tokens-24", () => {
    // R14-tokens-24: a value that JavaScript imports stays a literal, and a `:root` or `html` that a component's scoping changes defines no token
    {
      const tkScope = join(scratch, "token-fix-scope");
      mkdirSync(join(tkScope, ".git"), { recursive: true });
      const files = {
        "t.css": ":root { --brand: #0066cc; }\n",
        "v.module.scss": ":export { brandColor: #0066cc; }\n:import(\"./x.css\") { a: #0066cc; }\n",
        "scoped.vue": "<style scoped>\n:root { --own: #aa3311; }\n.a { color: #aa3311; }\n</style>\n",
        "c.svelte": "<style>\nhtml { --three: #1133aa; }\n.a { color: #1133aa; }\n</style>\n",
        "open.vue": "<style>\n:root { --two: #11aa33; }\n.a { color: #11aa33; }\n</style>\n",
      };
      for (const [name, text] of Object.entries(files)) writeFileSync(join(tkScope, name), text);
      const res = applyFloorFixes(tkScope, { dryRun: false, rules: ["hardcoded-color"] });
      assert.equal(res.manualSkipped.length, 4, `R14-tokens-24: ${JSON.stringify(res.manualSkipped)}`);
      files["open.vue"] = files["open.vue"].replace("color: #11aa33", "color: var(--two)");
      for (const [name, text] of Object.entries(files)) assert.equal(readFileSync(join(tkScope, name), "utf8"), text, `R14-tokens-24: ${name}`);
    }
  });

  /** Applies the fixes to `files` in a project of their own, twice; the second run must change nothing. */
  const applyTo = (id, files, opts) => {
    const dir = join(scratch, id);
    mkdirSync(join(dir, ".git"), { recursive: true });
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), text);
    }
    const run = () => applyFloorFixes(dir, { dryRun: false, dsCss: false, ...opts });
    const read = () => Object.fromEntries(Object.keys(files).map((name) => [name, readFileSync(join(dir, name), "utf8")]));
    const res = run();
    const after = read();
    run();
    assert.deepEqual(read(), after, `${id}: a second --apply changes nothing`);
    rmSync(dir, { recursive: true });
    return { after, reasons: res.manualSkipped.map((m) => `${m.file}:${m.line} ${m.reason}`) };
  };

  section("r14-tokens-28", () => {
    // R14-tokens-28: a token that can get another value does not replace a literal: Sass interpolation, a generated
    // name, a script. Each case defines --e once more; the literal stays.
    const colors = { rules: ["hardcoded-color"] };
    const base = { "t.css": ":root { --e: #aa0055; }\n", "u.css": ".e { color: #aa0055; }\n" };
    for (const more of [
      { "d.scss": "$d: #101010;\n.dark { --e: #{$d}; }\n" },
      { "d.scss": "@mixin dark { --e: #{map-get($m, 'e')} !important; }\n" },
      { "d.scss": ".dark { @each $k, $v in $dark { --#{$k}: #{$v}; } }\n" },
      { "d.scss": ".theme-#{$n} { --e: #000; }\n" },
      { "d.less": ".dark { --e: ~'@{d}'; }\n" },
      { "d.ts": 'document.documentElement.style.setProperty("--e", c);\n' },
      { "d.js": "for (const k in t) root.style.setProperty(`--${k}`, t[k]);\n" },
      { "d.js": 'const dark = [["--e", "#000"]];\ndark.forEach(([k, v]) => root.style.setProperty(k, v));\n' },
      { "d.js": "root.style.cssText = '--e: #000';\n" },
      { "d.tsx": "export const T = ({ k, c }) => <div style={{ [`--${k}`]: c }} />;\n" },
    ]) {
      const { after, reasons } = applyTo("r14-28", { ...base, ...more }, colors);
      assert.equal(after["u.css"], base["u.css"], `R14-tokens-28: ${JSON.stringify(more)}`);
      assert.match(reasons.join(), /--e (?:is defined 2 times|also occurs in d\.)|put together in d\.\w+:1 may be --e/, `R14-tokens-28: ${JSON.stringify(more)}`);
    }
    for (const more of [
      { "d.scss": ".dark { --f: #{$d}; }\n.x { @each $k, $v in $m { --btn-#{$k}: #{$v}; } }\n" },
      { "d.js": 'getComputedStyle(root).getPropertyValue("--e");\nargs.push("--" + flag, `--${flag}`);\nconst c = "var(--e)";\n' },
    ]) {
      assert.equal(applyTo("r14-28", { ...base, ...more }, colors).after["u.css"], ".e { color: var(--e, #aa0055); }\n", `R14-tokens-28: ${JSON.stringify(more)}`);
    }
  });

  section("r14-tokens-37", () => {
    // R14-tokens-37: the name of the token may occur nowhere in the project except in its definition and in reads. The
    // form of another occurrence does not matter, and neither does the type of the file that has it.
    const colors = { rules: ["hardcoded-color"] };
    const base = { "package.json": "{}", "t.css": ":root { --e: #aa0055; }\n", "u.css": ".e { color: #aa0055; }\n" };
    const other = [
      { "d.html": "<style>:root{--e:{{ c }}}</style>" },
      { "d.html": '<p class="dark:[--e:#000]"></p>' },
      { "d.html": '<b style="--e:#aa0055{% if d %}00{% endif %}"></b>' },
      { "d.php": '<style>:root{--e:<?= $c ?>}</style><p style="color:red">' },
      { "d.php": '<style>:root{<?php foreach ($v as $k => $c) echo "--$k: $c;"; ?>}</style>' },
      { "d.erb": "<style>:root{--e:<%= c %>}</style>" },
      { "d.sass": ".dark\n  --e: #000\n" },
      { "d.tsx": "export const T = ({ c }) => <style>{`:root{--e:${c}}`}</style>;\n" },
      { "d.tsx": 'export const T = ({ c }) => <style dangerouslySetInnerHTML={{ __html: ":root{--e:" + c + "}" }} />;\n' },
      { "d.svelte": '<S --e="black" />' },
      { "d.astro": "---\nconst e = 1;\n---\n<b define:vars={{ e }}></b>" },
      { "d.js": '$(".x").css("--e", "#000");\n' },
      { "d.js": 'el.setAttribute("style", `--${name}: ${c}`);\n' },
      { "d.js": "for (const [k, v] of Object.entries(theme)) root.style.setProperty(toName(k), v);\n" },
      { "d.json": '[{ "name": "--e", "value": "#000" }]' },
      { "d.css": "@property --e { syntax: '<color>'; inherits: false; initial-value: #aa0055; }\n" },
    ];
    for (const more of other) {
      const { after, reasons } = applyTo("r14-37", { ...base, ...more }, colors);
      assert.equal(after["u.css"], base["u.css"], `R14-tokens-37: ${JSON.stringify(more)}`);
      assert.match(reasons.join(), /--e also occurs in d\.|may be --e|may set --e/, `R14-tokens-37: ${JSON.stringify(more)}`);
    }
    // Also in a file next to the target: the project decides, not the folder that is fixed.
    const outer = join(scratch, "r14-37-outer");
    mkdirSync(join(outer, "src"), { recursive: true });
    for (const [name, text] of Object.entries({ "package.json": "{}", "d.html": "<style>:root{--e:{{ c }}}</style>", "src/package.json": "{}", "src/t.css": base["t.css"], "src/u.css": base["u.css"] })) writeFileSync(join(outer, name), text);
    assert.equal(applyFloorFixes(join(outer, "src"), { dryRun: false, dsCss: false, ...colors }).patchesApplied, 0, "R14-tokens-37: outside the target");
    for (const more of [
      { "d.html": '<!-- --e is the accent --><p class="bg-(--e) text-[--e]" style="color: var( --e , red)"></p>' },
      { "d.ts": 'export const t = { "--e": "#aa0055", "--f": "red" };\n' },
      { "d.css": ".panel { --e: #AA0055; }\n.b--e { color: red; }\n:root { --e-dark: #000; }\n@theme { --color-*: initial; }\n" },
      { "README.md": "Set --e: red to change it.\n", "x.mjs": "run(`--${flag}`);\n" },
    ]) {
      const { after, reasons } = applyTo("r14-37", { ...base, ...more }, colors);
      assert.equal(after["u.css"], ".e { color: var(--e, #aa0055); }\n", `R14-tokens-37: ${JSON.stringify(more)} ${reasons}`);
    }
    const theme = { "t.css": "@theme { --color-*: initial; --color-e: #aa0055; }\n", "u.css": base["u.css"] };
    assert.equal(applyTo("r14-37", theme, colors).after["u.css"], ".e { color: var(--color-e, #aa0055); }\n", "R14-tokens-37: a namespace reset is no definition");
  });

  section("r14-tokens-30", () => {
    // R14-tokens-30: the focus ring takes its color from --focus only when every definition is an opaque color.
    const btn = ".btn { outline: none; }\n";
    for (const [def, color] of [
      ["", "currentColor"],
      [":root { --focus: #1d4ed8; }\n[data-theme=dark] { --focus: rgb(147 197 253); }\n", "var(--focus, currentColor)"],
      [":root { --focus: 0 0 0 3px rgba(0, 90, 200, .5); }\n", "currentColor"],
      [":root { --focus: 210 50% 40%; }\n", "currentColor"],
      [":root { --focus: #1d4ed8; }\n.dark { --focus: transparent; }\n", "currentColor"],
      [":root { --focus: #1d4ed8; }\n.dark { --focus: var(--ring); }\n", "currentColor"],
    ]) {
      const { after } = applyTo("r14-30", { "t.css": def, "b.css": btn }, { rules: ["no-outline-none-naked"] });
      assert.equal(after["b.css"], `${btn.trim()}\n.btn:focus-visible { outline: 2px solid ${color}; outline-offset: 2px; }\n`, `R14-tokens-30: ${def}`);
    }
  });

  section("r14-tokens-29", () => {
    // R14-tokens-29: Tailwind decides if and how an @theme variable is written, so the literal stays as the fallback.
    const colors = { rules: ["hardcoded-color"] };
    const theme = "@theme { --color-brand: #0055cc; }\n.hero { background: #0055cc; }\n";
    const plain = applyTo("r14-29", { "a.css": `@import "tailwindcss";\n${theme}` }, colors);
    assert.match(plain.after["a.css"], /background: var\(--color-brand, #0055cc\);/, "R14-tokens-29");
    const split = { "a.css": '@import "tailwindcss" prefix(tw);\n', "b.css": theme };
    const prefixed = applyTo("r14-29", split, colors);
    assert.deepEqual(prefixed.after, split, "R14-tokens-29: prefix()");
    assert.match(prefixed.reasons.join(), /prefix\(\) changes its name/, "R14-tokens-29");
  });

  /** Applies one rule to each case; `edited` says if the first file may change. */
  const checkCases = (id, rule, cases) => {
    for (const [files, edited] of cases) {
      const { after, reasons } = applyTo(id, files, { rules: [rule] });
      const [name] = Object.keys(files);
      assert.equal(after[name] !== files[name], edited, `${id}: ${files[name]} -> ${after[name]}`);
      assert.equal(reasons.length > 0, !edited, `${id}: ${files[name]} -> ${reasons}`);
    }
  };

  section("r14-tokens-31", () => {
    // R14-tokens-31: 100vw is listed with advice and never edited, also in a box that fills its parent.
    const wide = {
      "a.css": ".in { width: 100vw; }\n.b { min-width: 100vw !important; }\n.c { @apply w-screen; }",
      "a.tsx": 'export const A = () => <b className="w-screen md:w-[100vw] [width:100vw]" style={{ width: "100vw" }} />;',
      "a.vue": '<template><b class="max-w-screen" /></template>\n<style>b { max-width: 100vw; }</style>',
    };
    const { after, reasons } = applyTo("r14-31", wide, { rules: ["no-100vw"] });
    assert.deepEqual(after, wide, "R14-tokens-31");
    assert.ok(reasons.length === 9 && reasons.every((x) => /does not edit 100vw.*use width: 100% \(w-full\)/.test(x)), `R14-tokens-31: ${reasons.join("\n")}`);
    assert.equal(RULE_METADATA["dsaf/no-100vw"].fixable, false, "R14-tokens-31: the check hint does not count it");
  });

  section("r14-tokens-32", () => {
    // R14-tokens-32: `all` is replaced only when every class that the element can have was read.
    const box = ".box { transition: all .3s; max-height: 0; }\n.box:hover { color: red; }\n.tall { max-height: 300px; }\n";
    const tw = "transition-all hover:bg-red-500";
    const tsx = (expr, more = "") => ({ "a.tsx": `export const A = ({ on, w, className, ...p }) => <div${more} className=${expr} />;` });
    checkCases("r14-32", "no-transition-all", [
      [{ "a.scss": ".a { transition: all .3s; &:hover { color: red; } @include hover { filter: blur(2px); } }" }, false],
      [{ "a.scss": ".a { transition: all .3s; &:hover { color: red; } @include base; }" }, false],
      [{ "a.scss": ".a { transition: all .3s; &:hover { @extend .foo; color: red; } }" }, false],
      [{ "a.css": ".a { transition: all .3s; max-height: 0; }\n.a:hover { color: red; }" }, false],
      [{ "a.css": ".a { transition: all .3s; }\n.a:hover { color: red; }", "b.js": "el.classList.toggle('wide');", "c.css": ".wide { width: 9rem; }" }, false],
      [{ "a.css": ".a { transition: all .3s; }\n.a:hover { color: red; }", "b.tsx": 'export const B = ({ on }) => <p className={`a ${on ? "w-10" : "w-60"}`} />;' }, false],
      [{ "a.css": ".a { transition: all .3s; }\n.a:hover { color: red; }", "b.tsx": "export const B = ({ w }) => <p className={`a ${w}`} />;" }, false],
      [tsx(`{\`${tw} \${w}\`}`), false],
      [tsx(`{clsx("${tw}", className)}`), false],
      [tsx(`{clsx("${tw}", on ? "h-10" : "h-20")}`), false],
      [tsx(`"${tw}"`, " {...p}"), false],
      [{ "a.tsx": `export const A = () => <Card className="${tw}" />;` }, false],
      [{ "a.tsx": `const base = cva("${tw}");` }, false],
      [{ "a.html": `<p class="${tw} {{ extra }}"></p>` }, false],
      [tsx(`"${tw}"`), true],
      [tsx(`{clsx("${tw}", { "opacity-0": on }, on && "opacity-50")}`), true],
      [{ "a.css": ".a { transition: all .3s; }\n.a:hover { color: red; }", "b.tsx": 'export const B = ({ on }) => <p className={`a ${on ? "p-1" : ""}`} />;' }, false],
    ]);
    // A state class in a rule of its own: its property joins the list.
    for (const files of [
      { "a.vue": `<template><p class="box" :class="{ tall: on }" /></template>\n<style>\n${box}</style>\n` },
      { "a.vue": `<template><p :class="['box', on ? 'tall' : '']" /></template>\n<style>\n${box}</style>\n` },
      { "a.svelte": `<p class="box" class:tall={on}></p>\n<style>\n${box}</style>\n` },
      { "a.svelte": `<p class={["box", on && "tall"]}></p>\n<style>\n${box}</style>\n` },
      { "a.module.css": box, "a.tsx": 'import s from "./a.module.css";\nexport const A = ({ on }) => <p className={clsx(s.box, on && s.tall)} />;' },
    ]) {
      const { after } = applyTo("r14-32", files, { rules: ["no-transition-all"] });
      assert.match(Object.values(after)[0], /\.box \{ transition: color [^}]*, max-height \.3s;/, `R14-tokens-32: ${JSON.stringify(files)}`);
    }
  });

  section("r14-tokens-38", () => {
    // R14-tokens-38: a script anywhere in the project that sets a style can open the element, so `all` stays, unless the
    // script names another element or sets a property that the replacement animates.
    const css = (more = "") => ({ "a.css": `.a { transition: all .3s;${more} }\n.a:hover { opacity: .5; }\n` });
    const wide = " width: var(--w);";
    checkCases("r14-38", "no-transition-all", [
      [css(" height: 0;"), false],
      [css(" width: 0px;"), false],
      [{ ...css(), "b.js": "p.style.height = `${p.scrollHeight}px`;" }, false],
      [{ ...css(), "b.mjs": "export const open = (el) => { el.style[side] = '9px'; };" }, false],
      [{ ...css(), "b.ts": "el.style.cssText = text;" }, false],
      [{ ...css(), "b.php": "<script>$(this).next().css('max-height', h)</script>" }, false],
      [{ ...css(), "b.js": "gsap.to(panel, { height: 0 });" }, false],
      [{ ...css(), "b.html": '<button onclick="this.nextElementSibling.style.height = 0">x</button>' }, false],
      [{ ...css(wide), "b.js": "document.documentElement.style.setProperty('--w', w);" }, false],
      [{ ...css(wide), "b.js": "root.style.setProperty(`--${name}`, w);" }, false],
      [{ ...css(), "b.css": ".grown { letter-spacing: 8px; }", "b.mjs": "document.querySelector('[data-b]').classList.toggle('grown');" }, false],
      [{ "a.html": '<p class="transition-all hover:opacity-50"></p>', "b.js": "el.style.height = h;" }, false],
      [{ ...css(), "b.js": "el.style.opacity = 1; el.style.display = 'none'; el.style.backgroundColor = c;" }, true],
      [{ ...css(), "b.js": "document.body.style.height = h; document.getElementById('menu').style.height = h; // el.style.height = h" }, true],
      [{ ...css(wide), "b.js": "root.style.setProperty('--other', w); if (el.style.height === '0px') close();" }, true],
      [{ ...css(), "b.test.js": "el.style.height = h;" }, true],
    ]);
  });

  section("r14-tokens-39", () => {
    // R14-tokens-39: `enabled:hover:` wins over `active:`, so two classes that may set the same property under another
    // name stop the edit.
    const button = (classes) => ({ "a.html": `<button class="${classes} disabled:opacity-50">x</button>` });
    checkCases("r14-39", "no-hover-on-disabled", [
      ...["hover:px-10 active:p-8", "hover:w-10 active:size-8", "hover:block active:hidden", "hover:-mt-1 active:m-0", "hover:bg-red-500 active:[background:blue]", "hover:outline-none focus:[outline:2px_solid]", "hover:border-red-500 active:border-2"].map((c) => [button(c), false]),
      ...["hover:bg-red-500 focus-visible:ring-2 active:scale-95", "hover:bg-red-500 focus:outline-none", "hover:px-10 active:hover:px-8", "hover:opacity-80"].map((c) => [button(c), true]),
    ]);
  });

  section("r14-tokens-41", () => {
    // R14-tokens-41: a `--` that is not joined to anything makes no name, so an ordinary project keeps the fix. In each
    // case the literal must still be replaced.
    const colors = { rules: ["hardcoded-color"] };
    const base = { "src/a.css": ":root { --e: #aa0055; }\n.e { color: #aa0055; }\n" };
    const styled = 'import styles from "./s.module.css";\n';
    const bs = "`";
    for (const more of [
      { "Price.tsx": `${styled}export const P = ({ v }) => <span className={styles.price}>{v ?? "--"}</span>;\n` },
      { "a.js": `${styled}const t = v === null ? "--" : v; if (a.startsWith("--") || b === "--") x("--".repeat(20));\n` },
      { "a.js": `${styled}const EMPTY = "--"; el.textContent = EMPTY + " kg"; s.split("--").join("-");\n` },
      { "a.jsx": `${styled}export const B = ({ m }) => <b className={cn(styles["btn--" + m], ${bs}\${base}--\${m}${bs})} />;\n` },
      { "x.sh": '# build the style\nif [ "$1" = "--" ]; then shift; fi\nsass "--${MODE}" style.scss\n' },
      { "x.mjs": `run(${bs}sass --\${mode} style.scss${bs});\n` },
      { "x.mjs": `import { spawnSync } from "node:child_process";\nconst style = 1;\nargs.push(${bs}--\${key}${bs}, value, "--" + key);\n` },
      { "x.scss": ".#{$block}--#{$mod} { color: red; }\n.x { &--#{$mod} { width: var(--#{$p}w); } }\n" },
      { "docs/a.md": "Set `--e` or --e:\n\n```html\n<style>:root { --e: #000; }</style>\n```\n<!-- <style>:root { --e: #000; }</style> -->\n" },
      { "docs/a.mdx": "Set `--e`.\n\n```css\n:root { --e: #000; }\n```\n" },
    ]) {
      const { after, reasons } = applyTo("r14-41", { ...base, ...more }, colors);
      assert.equal(after["src/a.css"], ":root { --e: #aa0055; }\n.e { color: var(--e); }\n", `R14-tokens-41: ${JSON.stringify(more)} ${reasons}`);
    }
    for (const more of [
      { "a.js": `${styled}const PRE = "--"; export const n = (k) => ${bs}\${PRE}\${k}${bs};\n` },
      { "a.js": `export const t = (o) => ({ [${bs}--\${o.k}${bs}]: o.v });\n` },
      { "a.mjs": `const file = process.argv[2]; out += ${bs}  --\${k}: \${v};\\n${bs};\n` },
      { "a.js": `${styled}const k = [["--", name].join(""), "--".concat(name)];\n` },
      { "a.php": "<style>:root { <?php printf('--%1$s: %2$s;', $k, $v); ?> }</style>\n" },
      { "a.php": "<?php $style = '--' . $k . ':' . $v;\n" },
      { "a.md": "# Page\n\n<style>\n:root { --e: #000; }\n</style>\n" },
      { "a.md": '---\ntheme:\n  "--e": "#000"\n---\n\n# Page\n' },
      { "a.mdx": '<Box style={{ "--e": "#000" }} />\n' },
    ]) {
      assert.deepEqual(applyTo("r14-41", { ...base, ...more }, colors).after, { ...base, ...more }, `R14-tokens-41: ${JSON.stringify(more)}`);
    }
  });

  section("r14-tokens-42", () => {
    // R14-tokens-42: what DSAF wrote in the project is no use of a token, whatever its name and place.
    const colors = { rules: ["hardcoded-color"] };
    const base = { "src/a.css": ":root { --e: #aa0055; }\n.e { color: #aa0055; }\n" };
    const own = {
      "src/a.css.dsaf.bak": ":root { --e: #000; }\n",
      "dsaf.sarif": '{ "message": "--e" }',
      "report.json": '{ "$schema": "https://json.schemastore.org/sarif-2.1.0.json", "message": "--e" }',
      "tokens-report.json": '{ "schema": "dsaf-tokens/2", "message": "--e" }',
      "out/report.html": '<!doctype html>\n<meta name="generator" content="dsaf 1" />\n--e',
      "preview.html": '<!doctype html>\n<html lang="en" data-uxs-ambition="L3">\n<style>:root { --e: #000; --uxs-accent: #aa0055; }</style>',
      "scripts/check-design-discipline.mjs": readFileSync(generateGuardrails({ outDir: join(scratch, "r14-42-guardrails"), targetDir: scratch }).find((f) => /check-design-discipline/.test(f)), "utf8"),
    };
    const { after, reasons } = applyTo("r14-42", { ...base, ...own }, colors);
    assert.match(after["src/a.css"], /color: var\(--e\)/, `R14-tokens-42: ${reasons}`);
    assert.deepEqual(applyTo("r14-42", { ...base, "tokens-report.json": '{ "message": "--e" }' }, colors).after["src/a.css"], base["src/a.css"], "R14-tokens-42: a file of the project");
  });

  section("r14-tokens-43", () => {
    // R14-tokens-43: in markup the bare var() is written only inside the <style> element that defines the token, because
    // another one may not apply (media="print") or be in another tree; a :host token stays in its own element.
    const colors = { rules: ["hardcoded-color"] };
    const use = "<style>.e { color: #aa0055; }</style>";
    for (const [html, want] of [
      ["<style>:root { --e: #aa0055; } .e { color: #aa0055; }</style>", "var(--e)"],
      [`<style media="print">:root { --e: #aa0055; }</style>${use}`, "var(--e, #aa0055)"],
      [`<style>:root { --e: #aa0055; }</style>${use}`, "var(--e, #aa0055)"],
      [`<noscript><style>:root { --e: #aa0055; }</style></noscript>${use}`, "var(--e, #aa0055)"],
      ['<template shadowrootmode="open"><style>:root { --e: #aa0055; } .e { color: #aa0055; }</style></template>', "var(--e, #aa0055)"],
      ['<template shadowrootmode="open"><style>:host { --e: #aa0055; } .e { color: #aa0055; }</style></template>', "var(--e)"],
      [`<template shadowrootmode="open"><style>:host { --e: #aa0055; }</style></template>${use}`, "#aa0055"],
    ]) {
      const { after } = applyTo("r14-43", { "a.html": html }, colors);
      assert.equal(after["a.html"], html.replace("color: #aa0055", `color: ${want}`), "R14-tokens-43");
    }
  });

  section("r14-tokens-44", () => {
    // R14-tokens-44: `all` is replaced only when every rule that can match the element in a state is in the list and no
    // state changes what the element takes over from above.
    const a = ".a { transition: all .3s; }\n.a:hover { color: red; }\n";
    const html = '<p class="nav"><b class="a">x</b></p>';
    const list = (css, more = {}) => /\.a \{ transition: ([^;]*);/.exec(applyTo("r14-44", { "a.css": css, ...more }, { rules: ["no-transition-all"] }).after["a.css"])[1];
    checkCases("r14-44", "no-transition-all", [
      // Taken over from an element above: a property, a custom property, a value made from one.
      [{ "a.css": `${a}.nav:hover { letter-spacing: 2px; }`, "a.html": html }, false],
      [{ "a.css": `${a}.icon:hover { fill: red; }` }, false],
      [{ "a.css": `${a}.a { padding-left: var(--w); }\n.nav:hover { --w: 80px; }` }, false],
      [{ "a.css": `${a}.a { padding-left: var(--p); }\n:root { --p: calc(var(--w) * 2); }\n.nav:hover { --w: 80px; }` }, false],
      [{ "a.css": `${a}.a { border-radius: inherit; }\n.nav:hover { border-radius: 9px; }`, "a.html": html }, false],
      [{ "a.css": a, "a.html": '<div class="hover:text-xl"><b class="a">x</b></div>' }, false],
      [{ "a.css": a, "a.vue": "<template><div :class=\"{ 'tracking-wide': on }\"><b class=\"a\">x</b></div></template>" }, false],
      [{ "a.html": '<div class="hover:tracking-wide"><b class="transition-all hover:bg-red-500">x</b></div>' }, false],
      [{ "a.css": `${a}.a { letter-spacing: 1px; }\n.nav:hover { letter-spacing: 2px; }`, "a.html": html }, true],
      [{ "a.css": `${a}.a { background: var(--b); border: 1px solid var(--l); }\n:root { --b: #fff; --l: 210 40% 8%; }\n.dark { --b: #000; --l: 210 40% 98%; }` }, true],
      [{ "a.css": `${a}.a { border: 1px solid var(--l); }\n.dark { --l: 210 40% 98%; }` }, false],
      // Rules that may match the element, or cannot.
      [{ "a.css": `${a}[data-state="open"] { padding: 9px; }` }, false],
      [{ "a.css": `${a}.b:focus { padding: 9px; }` }, false],
      [{ "a.css": `${a}[data-state="open"] { padding: 9px; }`, "a.html": html }, false],
      [{ "a.css": `${a}.b:focus { padding: 9px; }`, "a.html": html }, false],
      [{ "a.css": `${a}.b:focus { padding: 9px; }\ni:hover { margin: 9px; }`, "a.html": `${html}<i class="b">x</i>` }, true],
      [{ "a.css": `${a}[aria-expanded="true"] { padding: 9px; }`, "a.html": html, "b.js": 'x.setAttribute("aria-expanded", "true");' }, false],
      // Classes on the page, a class from a variable, a mixin, and files that are not read.
      [{ "a.css": `${a}.wide .nav { word-spacing: 3px; }`, "a.html": html, "b.js": 'document.body.classList.add("wide");' }, false],
      [{ "a.css": a, "a.html": html, "b.js": "el.classList.add(name);" }, false],
      [{ "a.css": a, "b.less": ".b:hover { .lift(); color: red; }" }, false],
      [{ "a.css": a, "b.sass": ".b:hover\n  padding: 9px\n" }, false],
      [{ "a.css": a, "b.vue": '<template><b class="a">x</b></template>\n<style lang="sass">\n.b:hover\n  padding: 9px\n</style>\n' }, false],
    ]);
    // The rest of the project counts too, when the target is a part of it.
    const outer = join(scratch, "r14-44-outer");
    mkdirSync(join(outer, "src"), { recursive: true });
    for (const [name, text] of Object.entries({ "package.json": "{}", "theme.css": ".nav:hover { font-size: 20px; }\n", "src/a.css": a })) writeFileSync(join(outer, name), text);
    assert.equal(applyFloorFixes(join(outer, "src"), { dryRun: false, dsCss: false, rules: ["no-transition-all"] }).patchesApplied, 0, "R14-tokens-44: outside the target");
    for (const [more, prop, files] of [
      [":is(.a, .link):hover { letter-spacing: 3px; }", "letter-spacing"],
      [":where(.a):focus { word-spacing: 3px; }", "word-spacing"],
      ['[aria-expanded="true"] { padding: 9px; }', "padding", { "a.html": '<b class="a" aria-expanded="true">x</b>' }],
      [".nav:not(.b) :is(p, .a:focus) { margin: 1px; }", "margin"],
      [".a.md\\:x:hover { gap: 1px; }", "gap"],
    ]) {
      assert.match(list(a + more, files), new RegExp(`, ${prop} \\.3s$`), `R14-tokens-44: ${more}`);
    }
  });

  const GUARD = ':where(:not(:disabled):not([aria-disabled="true"]))';

  // Two fixes on one rule: each selector branch, comma, class and other declaration stays.
  section("r14-tokens-46", () => {
    const wrap = {
      "s.css": (css) => css,
      "s.scss": (css) => css,
      "A.vue": (css) => `<template><button class="btn">x</button></template>\n<style>\n${css}</style>\n`,
      "p.html": (css) => `<!doctype html><html lang="en"><head><title>x</title><style>\n${css}</style></head><body><button class="btn">x</button></body></html>\n`,
    };
    const fixes = {
      "no-transition-all": { decl: "transition: all .2s" },
      "no-outline-none-naked": { decl: "outline: 0", state: ":focus" },
      "no-hover-on-disabled": { decl: "opacity: .9", state: ":hover" },
      "disabled-cursor": { decl: "cursor: pointer", state: "[aria-disabled=true]" },
      "hardcoded-color": { decl: "color: #0055cc" },
      "named-color": { decl: "fill: orange" },
    };
    const names = Object.keys(fixes);
    const pairs = names.flatMap((a, i) => names.slice(i).map((b) => [a, b]));
    const head = ":root { --brand: #0055cc; --alt: orange; }\n.btn:disabled { opacity: .5; }\n.btn.on { opacity: 1; }\n";
    const extra = [".nav a", "input.x"];
    for (const pair of pairs) {
      const states = [...new Set(pair.map((r) => fixes[r].state || ""))].filter(Boolean);
      const isHoverOnly = states.join() === ":hover";
      for (let n = 1; n <= 3; n++) {
        const branches = [`.btn${states[0] || ""}`, `.btn.b${states[1] || states[0] || ""}`, ...extra].slice(0, n);
        // The cursor fix needs a rule whose branches are all disabled.
        if (pair.includes("disabled-cursor")) branches.forEach((b, k) => (branches[k] = b.includes("[aria-disabled=true]") ? b : `${b}[aria-disabled=true]`));
        const decls = [...new Set(pair.map((r) => fixes[r].decl))];
        for (const [file, page] of Object.entries(wrap)) {
          const rule = (list, body) => `${list} { margin: 0; ${body}; padding: 0 }`;
          const files = { [file]: page(`${head}${rule(branches.join(", "), decls.join("; "))}\n.last { margin: 1px; }\n`), "seen.html": '<b class="btn b on">x</b><b class="last">x</b>' };
          const id = `R14-tokens-46: ${pair.join(" + ")}, ${n} branches, ${file}`;
          const { after, reasons } = applyTo("r14-46", files, { rules: pair });
          const guarded = branches.map((b) => (pair.includes("no-hover-on-disabled") && !b.includes("disabled") ? b.replace(":hover", `:hover${GUARD}`) : b));
          const line = after[file].split("\n").find((l) => l.includes("margin: 0;"));
          assert.equal(line?.slice(0, line.indexOf(" {")), guarded.join(", "), `${id}: the branches stay`);
          assert.match(line, /\{ margin: 0; .*; padding: 0 \}$/, `${id}: the other declarations stay`);
          assert.ok(after[file].includes("\n.last { margin: 1px; }\n"), `${id}: the next rule stays`);
          const ring = after[file].split("\n").find((l) => l.includes("outline: 2px solid"));
          assert.equal(Boolean(ring), pair.includes("no-outline-none-naked"), `${id}: a ring, and only for the outline fix`);
          if (ring) assert.deepEqual(ring.slice(0, ring.indexOf(" {")).split(", "), guarded.map((b) => (b.includes(":focus") ? b.replace(":focus", ":focus-visible") : `${b}:focus-visible`)), `${id}: the ring has each branch`);
          for (const [r, gone] of [["hardcoded-color", "color: #0055cc;"], ["named-color", "fill: orange"], ["no-transition-all", ": all"], ["disabled-cursor", ": pointer"]]) {
            if (pair.includes(r)) assert.ok(!line.includes(gone), `${id}: ${r} is applied: ${line} ${reasons}`);
          }
          if (isHoverOnly && n === 1) assert.ok(line.includes(GUARD), `${id}: the guard is there`);
        }
      }
    }
    const both = applyTo("r14-46", { "s.css": ".btn:hover, .btn:focus { outline: 0 }\n.btn:disabled { opacity: .5 }\n" }, { profile: "strict" });
    assert.equal(both.after["s.css"], `.btn:hover${GUARD}, .btn:focus:not(:focus-visible) { outline: 0 }\n.btn:hover${GUARD}:focus-visible, .btn:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }\n.btn:disabled { opacity: .5 }\n`, "R14-tokens-46: hover guard and focus ring on one list");
    // The same for the classes of an element.
    const classes = { "no-transition-all": "transition-all", "no-outline-none-naked": "outline-none", "no-hover-on-disabled": "hover:bg-blue-500", "disabled-cursor": "disabled:cursor-pointer", "focus-outline-keyboard-only": "focus:ring-2" };
    const twNames = Object.keys(classes);
    for (const pair of twNames.flatMap((a, i) => twNames.slice(i).map((b) => [a, b]))) {
      for (let n = 1; n <= 3; n++) {
        const own = [...new Set([...pair.map((r) => classes[r]), "disabled:opacity-50"])];
        const list = ["px-4", ...own.flatMap((c, k) => [c, `mt-${k}`].slice(0, n)), "z-10"];
        const before = `export const B = () => <button className="${list.join(" ")}">x</button>;\n`;
        const { after } = applyTo("r14-46", { "B.tsx": before }, { rules: pair });
        const now = /className="([^"]*)"/.exec(after["B.tsx"])[1].split(" ");
        const kept = list.filter((c) => !pair.some((r) => classes[r] === c));
        assert.deepEqual(now.filter((c) => kept.includes(c)), kept, `R14-tokens-46: ${pair.join(" + ")}: ${after["B.tsx"]}`);
        assert.equal(after["B.tsx"].replace(/className="[^"]*"/, ""), before.replace(/className="[^"]*"/, ""), "R14-tokens-46: only the class list changes");
      }
    }

    // The check before a file is written.
    const slicesOf = (text) => [{ text, baseOffset: 0 }];
    const css = ".a:hover, .b:focus { color: red; margin: 0 }\n@media print { .c { top: 0 } }\n";
    const at = (find, replacement) => ({ start: css.indexOf(find), end: css.indexOf(find) + find.length, replacement });
    const ring = " { outline: 2px solid currentColor; outline-offset: 2px; }";
    const end = css.indexOf("}") + 1;
    const holds = (...edits) => {
      let out = css;
      for (const ed of [...edits].sort((a, b) => b.start - a.start)) out = out.slice(0, ed.start) + ed.replacement + out.slice(ed.end);
      return isFaithfulPlan(css, out, edits, slicesOf);
    };
    for (const [edits, ok, what] of [
      [[at("color: red", "color: var(--x)")], true, "a color"],
      [[at(".a:hover, .b:focus", `.a:hover${GUARD}, .b:focus:not(:focus-visible)`)], true, "the DSAF forms"],
      [[at(".a:hover, .b:focus", `.a:hover${GUARD} .b:focus`)], false, "a lost comma"],
      [[at(".a:hover, .b:focus", ".b:focus")], false, "a lost branch"],
      [[{ start: end, end, replacement: `\n.a:hover:focus-visible, .b:focus-visible${ring}` }], true, "a ring"],
      [[{ start: end, end, replacement: `\n.a:hover:focus-visible .b:focus-visible${ring}` }], false, "a ring with a lost comma"],
      [[{ start: end, end, replacement: `\n.z:focus-visible${ring}` }], false, "a ring for another rule"],
      [[{ start: end, end, replacement: "\n.a:hover { color: blue }" }], false, "another new rule"],
      [[at("color: red;", "")], false, "a lost declaration"],
      [[at("color: red", "top: 0")], false, "another property"],
      [[at("color: red", "color: blue }")], false, "a brace"],
      [[at("margin: 0 }", "margin: 0")], false, "a lost brace"],
      [[at(".c", ".d")], false, "another selector"],
    ]) {
      assert.equal(holds(...edits), ok, `R14-tokens-46: ${what}`);
    }
    const markup = '<b class="btn outline-none px-4">';
    const insert = (replacement, find) => ({ start: markup.indexOf(find) + find.length, end: markup.indexOf(find) + find.length, replacement });
    for (const [ed, ok] of [[insert(" ring-2", "outline-none"), true], [insert("ring-2", "outline-none"), false], [insert("ring-2", "outline-none "), false], [insert("enabled:", "btn "), true]]) {
      assert.equal(isFaithfulPlan(markup, markup.slice(0, ed.start) + ed.replacement + markup.slice(ed.end), [ed], () => []), ok, `R14-tokens-46: ${JSON.stringify(ed.replacement)}`);
    }
  });

  // A token replaces a color only in a value that every browser keeps: `var()` in a dropped value makes it count.
  section("r14-tokens-47", () => {
    const colors = { rules: ["hardcoded-color", "named-color"] };
    const isEdited = (body, file = "u.css") => {
      const text = `.x { ${body} }\n`;
      const { after, reasons } = applyTo("r14-47", { "t.css": ":root { --brand: #0055cc; --alt: #ff8800; }\n", [file]: text }, colors);
      assert.ok(after[file] !== text || reasons.length > 0, `R14-tokens-47: ${body} is edited or listed`);
      return after[file] !== text;
    };
    for (const body of [
      "color: #0055cc",
      "color: #0055cc !important",
      "color: rgb(0, 85, 204)",
      "color: rgb(0 85 204 / 100%)",
      "border: 1px solid #0055cc",
      "border-left: 0 solid #0055cc",
      "border: 1px hidden #0055cc",
      "outline: 2px groove #0055cc",
      "border-color: #0055cc transparent",
      'background: url("a;}.png") no-repeat right 10px top 5px #0055cc',
      "background: linear-gradient(to bottom, #0055cc, transparent)",
      "background: linear-gradient(90deg, #0055cc 0%, transparent 100%), url(x.png) 0 0 / 10px auto",
      "background: repeating-linear-gradient(45deg, #0055cc, #0055cc 10px, transparent 0)",
      "background: radial-gradient(circle at 50% 50%, #0055cc 0, transparent 60%)",
      "background-image: conic-gradient(from 90deg, #0055cc 25%, transparent 0)",
      "box-shadow: 0 1px 2px 0 rgba(0, 0, 0, .05), inset 0 0 0 1px #0055cc",
      "text-shadow: 0 -1px 0 #0055cc",
      "filter: drop-shadow(0 0 2px #0055cc) blur(2px)",
      "text-decoration: underline 2px #0055cc",
      "background: color-mix(in srgb, #0055cc 50%, white)",
      "background: var(--none) #0055cc",
      "border: 1px solid #0055cc; border-color: #0055cc",
    ]) {
      assert.equal(isEdited(body), true, `R14-tokens-47: ${body}`);
    }
    for (const body of [
      "background: #222; background: linear-gradient(to bottom, #0055cc, #222); background: -moz-linear-gradient(top, #0055cc, #222)",
      "background: -webkit-linear-gradient(top, #0055cc, #222)",
      "background: -o-linear-gradient(top, #0055cc, #222)",
      "background: linear-gradient(top, #0055cc, #fff)",
      "background: radial-gradient(center, #0055cc, #fff)",
      "background: linear-gradient(#0055cc)",
      "color: #0055cc\\9",
      "color: #0055cc !ie",
      "box-shadow: 0 0 2 #0055cc",
      "border: 1 solid #0055cc",
      "border: -1px solid #0055cc",
      "border: 1px solid dashed #0055cc",
      "outline: hidden #0055cc",
      "background: #0055cc, url(a.png)",
      "background: shiny #0055cc",
      "color: #333; color: #0055cc",
      "color: #0055cc; color: rgb(0 85 204)",
    ]) {
      assert.equal(isEdited(body), false, `R14-tokens-47: ${body}`);
    }
    assert.equal(isEdited("color: #0055cc; @media print { color: #0055cc }", "u.scss"), true, "R14-tokens-47: one value in each block");
  });

  // A TypeScript type names a custom property, but gives it no value.
  section("r14-tokens-48", () => {
    const anyText = "`--${string}`";
    const anyName = "`--${Name}`";
    const anyKey = "`--${k}`";
    const css = { "s.css": ":root { --brand: #0055cc; }\n.x { color: #0055cc; }\n" };
    const isEdited = (file, text) => applyTo("r14-48", { ...css, [file]: text }, { rules: ["hardcoded-color"] }).after["s.css"] !== css["s.css"];
    for (const [file, text] of [
      ["src/t.d.ts", `declare module "react" { interface CSSProperties { [key: ${anyText}]: string | number; } }`],
      ["src/t.d.ts", 'export const vars: { "--brand": Color };'],
      ["src/a.ts", `export type CSSVar = ${anyText};\nexport const styles = 1;`],
      ["src/a.ts", `type CSSVar =\n  | ${anyName}\n  | "--brand"\nexport const styles = 1;`],
      ["src/a.ts", `interface Vars extends Base<string> { [key: ${anyName}]: string; "--brand": string }\nconst styles = 1;`],
      ["src/a.ts", `declare global { interface A { style: { [K in ${anyName}]: string } } }\nconst styles = 1;`],
      ["src/a.tsx", `export function X({ style }: { style?: React.CSSProperties & Record<${anyText}, string> }) { return <div style={style} />; }`],
      ["src/a.tsx", 'export function X({ style }: { style?: { "--brand"?: string } }) { return <div style={style} />; }'],
      ["src/a.tsx", `const styles = { a: 1 } as Record<${anyName}, string>;`],
      ["src/a.tsx", `function read(name: ${anyName}): void { get(name); } const styles = 1;`],
      ["src/A.vue", `<script setup lang="ts">\ntype V = ${anyName};\ndefineProps<{ style: Record<${anyText}, string> }>();\n</script>`],
      ["src/A.astro", `---\ntype V = ${anyName};\nconst styles = 1;\n---\n<p>x</p>`],
    ]) {
      assert.equal(isEdited(file, text), true, `R14-tokens-48: ${file}: ${text}`);
    }
    for (const [file, text] of [
      ["src/a.tsx", `type A = string\nconst styles = { [${anyKey}]: v }`],
      ["src/a.tsx", `interface A { a: string }\nel.style.setProperty(${anyKey}, v)`],
      ["src/a.tsx", `const n: ${anyText} = ${anyKey}; const styles = n;`],
      ["src/a.tsx", `const n = ${anyKey} as ${anyText}; const styles = n;`],
      ["src/a.tsx", `const n = ok ? "x" : ${anyKey}; const styles = n;`],
      ["src/a.tsx", `const f = (n: string) => ${anyKey}; const styles = f;`],
      ["src/a.tsx", `type X = A<string\nconst styles = { [${anyKey}]: v }`],
      ["src/a.tsx", 'const styles = <Box name="--brand" />;'],
      ["src/a.tsx", 'const styles = { "--brand": color };'],
      ["src/a.tsx", 'const names = ["--brand"]; const styles = names;'],
      ["src/A.vue", `<script setup lang="ts">\ntype V = ${anyName};\nconst styles = { [${anyKey}]: v }\n</script>`],
      ["src/a.js", `const styles = [${anyName}];`],
    ]) {
      assert.equal(isEdited(file, text), false, `R14-tokens-48: ${file}: ${text}`);
    }
    // One type without an end after another must not take time squared.
    assertGrowth("R14-tokens-48", (n) => {
      const text = `const styles = "--x";\n${"type A = B<C\ninterface A\ntype X <a\n".repeat(n)}`;
      return () => isEdited("src/a.ts", text);
    }, 2000, 16000);
  });

  // `allow-discrete` animates `display` and `overlay` too, and lists of durations go over the property list in turn.
  section("r14-tokens-49", () => {
    const page = { "seen.html": '<b class="btn on">x</b>' };
    checkCases("r14-49", "no-transition-all", [
      [{ "a.css": "[popover] { transition: all .7s allow-discrete; opacity: 0; }\n[popover]:popover-open { opacity: 1; }\n@starting-style { [popover]:popover-open { opacity: 0; } }\n" }, false],
      [{ "a.css": "dialog { transition: all .3s allow-discrete; }\ndialog[open] { opacity: 1; }\n" }, false],
      [{ "a.css": "dialog::backdrop { transition: all .3s allow-discrete; }\ndialog[open]::backdrop { opacity: 1; }\n" }, false],
      ...[
        ["transition: all .7s; transition-behavior: allow-discrete;", false],
        ["transition: all .7s; transition-behavior: normal;", true],
        ["@apply transition-all transition-discrete;", false],
        ["transition-property: all; transition-duration: .3s, 1s;", false],
        ["transition-property: all; transition-duration: .3s; transition-delay: 0s, 1s;", false],
        ["transition-property: all; transition-duration: .3s; transition-timing-function: cubic-bezier(.1, .2, .3, 1);", true],
      ].map(([body, ok]) => [{ "a.css": `.btn { ${body} }\n.btn:hover { opacity: 1; }\n`, ...page }, ok]),
      [{ "a.css": ".btn { transition: all .7s; }\n.btn:hover { opacity: 1; }\n", "b.css": ".btn { transition-behavior: allow-discrete; }\n", ...page }, false],
    ]);
  });

  // A second run plans nothing. `applyTo` checks it; here for the found cases and for generated stylesheets.
  section("r14-tokens-50", () => {
    const strict = { profile: "strict" };
    for (const css of [
      "*:hover{outline:0}\n.btn:hover{outline:none!important}\nbutton:disabled{opacity:.5}\n",
      ".btn.primary:hover,.card:focus,.nav a{outline:none}\ninput,.btn.primary:disabled{outline:none!important}\n",
      ".x[aria-disabled=true] { transition: .3s; outline: none }\n.btn.primary:hover { outline-offset: 3px }\n",
      ".a.b:hover:focus-visible { .icon { cursor: pointer; outline: none } }\n#go:enabled:hover { outline-offset: 3px }\n.c:hover .icon { transition: all .2s }\n",
      ".btn-lg:hover:focus { top: 0; outline: none }\n.btn-lg:hover { outline: 0!important }\n*:hover { outline: none }\n",
      ".btn[type=button]:focus:not(:focus-visible), .btn+.btn:hover .icon { &:hover { top: 0 } }\nbutton:disabled { top: 1px }\n",
      "input:hover { transition: all .2s; &:disabled { transition: all .1s } }\n",
      ".btn:hover:focus-visible { outline: 0!important; &:disabled { outline: none } }\n",
    ]) {
      applyTo("r14-50", { "s.scss": css, "seen.html": '<button class="btn primary icon">x</button>' }, strict);
    }
    const disabled = ".btn:disabled { opacity: .5; }\n";
    const guardOnly = { rules: ["no-hover-on-disabled"] };
    const ringOnly = `.btn:hover:focus-visible { outline: 3px dotted red; outline-offset: 1px; }\n${disabled}`;
    assert.deepEqual(applyTo("r14-50", { "s.css": ringOnly }, guardOnly), { after: { "s.css": ringOnly }, reasons: [] }, "R14-tokens-50: a rule that only draws a focus ring has no hover style");
    const styled = ringOnly.replace("outline-offset: 1px", "color: red");
    assert.equal(applyTo("r14-50", { "s.css": styled }, guardOnly).after["s.css"], styled.replace(":hover", `:hover${GUARD}`), "R14-tokens-50: a rule that also sets a color has one");
    let seed = 14;
    const pick = (list) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return list[((t ^ (t >>> 14)) >>> 0) % list.length];
    };
    const some = (most, make) => Array.from({ length: pick([...Array(most).keys()]) + 1 }, make);
    const element = [".btn", ".btn.primary", "button", "input", "a", ".card .btn", "#go", "*", "form > button", ".btn+.btn"];
    const state = ["", ":hover", ":hover", ":focus", ":focus", ":focus-visible", ":active", ":disabled", ":focus:hover", ":not(:focus)", ":focus:not(:focus-visible)", ":hover:not(:disabled)", "[aria-disabled=true]", ":enabled:hover", ":hover:focus-visible", ":hover .icon"];
    const decl = ["color:#0055cc", "background:red", "outline:none", "outline:0", "outline:0!important", "outline:2px solid #0055cc", "outline-offset:3px", "box-shadow:0 0 0 2px #0055cc", "opacity:.7", "transition:all .2s ease", "transition-property:all", "cursor:pointer", 'content:"}"'];
    const rule = () => `${some(3, () => pick(element) + pick(state)).join(pick([",", ", ", ",\n"]))} { ${some(4, () => pick(decl)).join("; ")}${pick(["", ";", "; &:hover { color:red }", "; &:disabled { transition:all .1s }"])} }`;
    for (let k = 0; k < 60; k++) {
      const css = `:root { --brand: #0055cc; }\n${some(7, () => pick(["", "", "", "@media (hover:hover) { ", "@layer base { "]).replace(/^(.*)$/, (at) => at + rule() + (at ? " }" : ""))).join("\n")}\n`;
      const { after, reasons } = applyTo("r14-50", { "s.scss": css, "seen.html": '<nav><a class="btn">x</a></nav><div class="card"><form><button id="go" class="btn primary">x<i class="icon"></i></button><input></form></div>' }, strict);
      assert.ok(!reasons.some((r) => /the planned text/.test(r)), `R14-tokens-50: the plan is faithful: ${css}\n${after["s.scss"]}`);
    }
  });

  // A name counts as a part of a type only by what stands around a type, not by how the text after it looks.
  section("r14-tokens-51", () => {
    const css = { "s.css": ":root { --brand: #0055cc; }\n.x { color: #0055cc; }\n" };
    const isEdited = (text) => applyTo("r14-51", { ...css, "src/a.tsx": text }, { rules: ["hardcoded-color"] }).after["s.css"] !== css["s.css"];
    for (const text of [
      'const name = primary ? "--brand" : null;\nreturn <div style={name ? { [name]: value } : undefined}>x</div>;',
      'const styles = { a: v ? "--brand" : undefined, b: 1 };',
      'const styles = read(v ? "--brand" : undefined);',
      'const styles = v ? "--brand" : string;',
      'const styles = read(x, v ? y : "--brand");',
      'const styles = read(v ? (y) : "--brand");',
      'const styles = read(v ? { a } : "--brand");',
      'const styles = read(a<b, "--brand");',
      'const styles = read(a<b, { "--brand": v });',
      'const styles = v ? { a: 1 } : { "--brand": string };',
      'const styles = { [k as "--brand"]: v };',
      'el.style.setProperty(k as "--brand", v);',
      'const styles = ok\n  ? v\n  : "--brand";',
      'class A { styles = v ? x : "--brand"; }',
      'type A<T> = string\nconst styles = "--brand"\ntype B<T> = string\n',
    ]) {
      assert.equal(isEdited(text), false, `R14-tokens-51: value: ${text}`);
    }
    for (const text of [
      'const v: "--brand" | "--x" = read(); const styles = v;',
      'const v: { "--brand": string } = read(); const styles = v;',
      'const v = read() as { "--x": number; "--brand": string }; const styles = v;',
      'const v = read() satisfies "--brand"; const styles = v;',
      'const v = useState<{ "--brand": string }>(); const styles = v;',
      'const v = new Map<string, "--brand" | "--x">(); const styles = v;',
      'function f(): "--brand" | "--x" { return read(); } const styles = 1;',
      'function f(o: { a: { "--brand"?: string } }) { read(o); } const styles = 1;',
      'function f({ a }: { a: "--brand" }) { read(a); } const styles = 1;',
      'function f<T extends "--brand">(a: T) { read(a); } const styles = 1;',
    ]) {
      assert.equal(isEdited(text), true, `R14-tokens-51: type: ${text}`);
    }
  });

  // Every fixable rule with every spelling: patched, and exactly to the expected text.
  section("r14-tokens-52", () => {
    const ring = (sel) => `\n${sel} { outline: 2px solid currentColor; outline-offset: 2px; }`;
    const list = "color .2s, border-color .2s, box-shadow .2s, opacity .2s, transform .2s, background .2s";
    const hover = ".x:hover{background:#eee}";
    const root = ":root{--b:#0055cc;--t:tomato}";
    const css = [
      ["no-outline-none-naked", ".x:focus{outline:none}", `.x:focus:not(:focus-visible){outline:none}${ring(".x:focus-visible")}`],
      ["no-outline-none-naked", ".x:FOCUS{OUTLINE:NONE}", `.x:focus:not(:focus-visible){OUTLINE:NONE}${ring(".x:focus-visible")}`],
      ["no-outline-none-naked", ".x:Focus\n,\n.y:focus\n{\n outline : 0\n}", `.x:focus:not(:focus-visible), .y:focus:not(:focus-visible)\n{\n outline : 0\n}${ring(".x:focus-visible, .y:focus-visible")}`],
      ["no-outline-none-naked", ".x:HOVER:FOCUS{outline:none}", `.x:HOVER:focus:not(:focus-visible){outline:none}${ring(".x:HOVER:focus-visible")}`],
      ["no-outline-none-naked", "BUTTON:focus/* c */{outline:/* c */none}", `BUTTON:focus:not(:focus-visible)/* c */{outline:/* c */none}${ring("BUTTON:focus-visible")}`],
      ["no-outline-none-naked", ".x:FOCUS-VISIBLE{outline:none}", ".x:FOCUS-VISIBLE{outline: 2px solid currentColor; outline-offset: 2px;}"],
      ["no-outline-none-naked", ".X{Outline:None}", `.X{Outline:None}${ring(".X:focus-visible")}`],
      ["no-transition-all", `.x{TRANSITION:ALL .2s}${hover}`, `.x{transition: ${list}}${hover}`],
      ["no-transition-all", ".x{transition:all .2s!important}.x:HOVER{background:#eee}", `.x{transition: ${list} !important}.x:HOVER{background:#eee}`],
      ["no-transition-all", `.x{transition:/* c */all .2s;color:red}${hover}`, `.x{transition: ${list} /* c */;color:red}${hover}`],
      ["no-hover-on-disabled", "BUTTON:HOVER{background:#eee}BUTTON:DISABLED{opacity:.5}", `BUTTON:HOVER${GUARD}{background:#eee}BUTTON:DISABLED{opacity:.5}`],
      ["disabled-cursor", "BUTTON:DISABLED{CURSOR:POINTER}", "BUTTON:DISABLED{CURSOR:default}"],
      ["disabled-cursor", "button[disabled]{\ncursor\n:\n/* c */pointer!important\n}", "button[disabled]{\ncursor\n:\n/* c */default!important\n}"],
      ["hardcoded-color", `${root}.x{COLOR:#0055CC!important}`, `${root}.x{COLOR:var(--b)!important}`],
      ["hardcoded-color", `${root}.x{border:1px/**/solid/**/#0055cc}`, `${root}.x{border:1px/**/solid/**/var(--b)}`],
      ["hardcoded-color", `${root}.x{color:\n#0055cc\n}`, `${root}.x{color:\nvar(--b)\n}`],
      ["named-color", `${root}.x{COLOR:/* c */TOMATO}`, `${root}.x{COLOR:/* c */var(--t)}`],
    ];
    const removed = (name, value) => [
      [`<input ${name}>`, "<input>"],
      [`<INPUT ${name}/>`, "<INPUT />"],
      [`<input ${name} />`, "<input />"],
      [`<input required ${name}/>`, "<input required />"],
      [`<input ${name} required/>`, "<input required/>"],
      [`<input ${name} ${name}/>`, "<input />"],
      [`<input type="text"${name}/>`, '<input type="text"/>'],
      [`<input type="text"${name} required>`, '<input type="text"required>'],
      [`<input ${name}=${value}/>`, "<input />"],
      [`<input ${name}=${value}required/>`, "<input required/>"],
      [`<input\n  required\n  ${name}\n/>`, "<input\n  required\n/>"],
      [`<input\n  ${name}\n  required\n/>`, "<input\n  required\n/>"],
      [`<input\trequired\t${name}\ttype="text">`, '<input\trequired\ttype="text">'],
    ].map(([before, after]) => ["a11y-no-autofocus", before, after]);
    const html = [
      ...removed("autofocus", '""'),
      ...removed("AutoFocus", "'true'"),
      ["a11y-no-autofocus", "<input type=text autofocus/>", "<input type=text />"],
      ["a11y-no-autofocus", "<input autofocus=autofocus/>", "<input>"], // in HTML the value is `autofocus/`
      ["a11y-positive-tabindex", '<b TABINDEX = "3"title="a">x</b>', '<b TABINDEX = "0"title="a">x</b>'],
      ["a11y-positive-tabindex", "<b\n tabindex=\n'+3'/>", "<b\n tabindex=\n'0'/>"],
      ["a11y-positive-tabindex", "<b tabindex=3>x</b>", "<b tabindex=0>x</b>"],
      ["a11y-html-has-lang", "<HTML>", '<HTML lang="en">'],
      ["a11y-html-has-lang", '<html\n class="a">', '<html lang="en"\n class="a">'],
      ["a11y-html-has-lang", "<html LANG=''class=a>", "<html LANG='en'class=a>"],
      ["a11y-html-has-lang", "<html class=a lang>", '<html class=a lang="en">'],
      ["no-autoplay-unmuted", "<VIDEO AUTOPLAY></VIDEO>", "<VIDEO muted playsinline AUTOPLAY></VIDEO>"],
      ["no-autoplay-unmuted", '<video\nautoplay=""controls></video>', '<video muted playsinline\nautoplay=""controls></video>'],
    ];
    const jsx = [
      ...removed("autoFocus", "{true}"),
      ["a11y-no-autofocus", "<input autoFocus{...p}/>", "<input {...p}/>"],
      ["a11y-no-autofocus", "<input /* c */ autoFocus /* d */ required/>", "<input /* c */ /* d */ required/>"],
      ["a11y-positive-tabindex", '<b tabIndex={ 3 }id="a"/>', '<b tabIndex={0}id="a"/>'],
      ["no-autoplay-unmuted", "<video autoPlay/>", "<video muted playsInline autoPlay/>"],
      ["no-outline-none-naked", '<button className="outline-none"id="a"/>', '<button className="outline-none focus-visible:ring-2 focus-visible:ring-offset-2"id="a"/>'],
      ["no-outline-none-naked", "<button className={cn('outline-none',a)}/>", "<button className={cn('outline-none focus-visible:ring-2 focus-visible:ring-offset-2',a)}/>"],
      ["no-transition-all", "<button className={`transition-all\nhover:bg-red-500`}/>", "<button className={`transition\nhover:bg-red-500`}/>"],
      ["disabled-cursor", '<button className="disabled:cursor-pointer"id="a"/>', '<button className="disabled:cursor-default"id="a"/>'],
      ["focus-outline-keyboard-only", '<button className={cn("focus:ring-2",a)}/>', '<button className={cn("focus-visible:ring-2",a)}/>'],
    ];
    const page = (text) => `<!-- a -->\n${text}\n`;
    for (const [file, cases, wrap] of [
      ["a.css", css, (text) => `${text}\n`],
      ["a.html", css, (text) => `<style>${text}</style>\n`],
      ["a.html", html, page],
      ["A.tsx", jsx, (text) => `export const A = (p) => <div>${text}</div>;\n`],
    ]) {
      for (const [rule, before, expected] of cases) {
        const { after, reasons } = applyTo("r14-52", { [file]: wrap(before) }, { rules: [rule], lang: "en" });
        assert.equal(after[file], wrap(expected), `R14-tokens-52: ${file} ${rule}: ${reasons}`);
      }
    }
    // One such attribute does not stop the other patches of the file.
    const { after } = applyTo("r14-52", { "A.tsx": 'export const A = () => <p><input autoFocus/><button className="outline-none">x</button></p>;\n' }, { profile: "strict" });
    assert.match(after["A.tsx"], /<input \/><button className="outline-none focus-visible:ring-2/, "R14-tokens-52: both patches");
    const spread = applyTo("r14-52", { "A.tsx": 'export const A = (p) => <p><input autoFocus/><button {...{ className: "outline-none" }} type="button">x</button></p>;\n' }, { profile: "strict" });
    assert.match(spread.after["A.tsx"], /<input \/>/, `R14-tokens-52: a class in a spread: ${spread.reasons}`);
    // The check itself: an attribute that is lost or joined to the next one is seen in any spelling.
    const tagsOf = (text) => [...text.matchAll(/<(\w+)([^>]*)>/g)].map((m) => ({ start: m.index, end: m.index + m[0].length, name: m[1], text: m[0], attrs: [...m[2].matchAll(/[^\s"]+(?:"[^"]*")?/g)].map((a) => ({ start: m.index + 1 + m[1].length + a.index, end: m.index + 1 + m[1].length + a.index + a[0].length })) }));
    const markup = '<input type=text autofocus required>';
    const from = markup.indexOf("autofocus");
    for (const [start, end, replacement, ok] of [[from - 1, from + 9, "", true], [from, from + 10, "", true], [from - 1, from + 10, "", false], [from - 1, from + 18, "", false], [6, 6, " muted", true], [6, 6, " muted a", true], [6, 6, "muted", false], [from, from + 9, "", true]]) {
      const ed = { start, end, replacement, ruleId: "dsaf/a11y-no-autofocus" };
      assert.equal(isFaithfulPlan(markup, markup.slice(0, start) + replacement + markup.slice(end), [ed], () => [], tagsOf), ok, `R14-tokens-52: ${JSON.stringify(ed)}`);
    }
  });

  // The first run decides with the rules that it writes, so a second run finds nothing to change.
  section("r14-tokens-53", () => {
    const { after, reasons } = applyTo("r14-53", { "a.css": ".btn{transition:all .2s}\n.btn:hover{background:#eee}\na:focus-visible{outline:none}\n", "seen.html": '<a class="btn" href="/">x</a>\n' }, { profile: "strict" });
    assert.match(after["a.css"], /^\.btn\{transition: color \.2s/, `R14-tokens-53: ${reasons}`);
    // Also when the outline is in another file.
    const two = applyTo("r14-53", { "a.css": ".btn{transition:all .2s}\n.btn:hover{background:#eee}\n", "z.css": ".btn:focus-visible{outline:none}\n" }, { profile: "strict" });
    assert.match(two.after["a.css"], /^\.btn\{transition: color \.2s/, `R14-tokens-53: ${two.reasons}`);
    // The token scan leaves out a bundle of a few long lines; a focus ring must not make it readable for the next run.
    const bundle = `:root{--b:#0055cc}${Array.from({ length: 2000 }, (_, i) => `.a${i}{padding:${i}px;color:#0055cc;margin:1px 2px 3px 4px}`).join("")}${Array.from({ length: 6 }, (_, i) => `.f${i}:focus{outline:none}`).join("")}`;
    assert.ok(bundle.length > 100_000);
    const min = applyTo("r14-53", { "a.css": bundle }, { profile: "strict" }).after["a.css"];
    assert.ok(min.includes(".f0:focus:not(:focus-visible){outline:none} .f0:focus-visible { outline: 2px") && !min.includes("\n") && !min.includes("var(--b)"), "R14-tokens-53: a bundle stays one line");
  });

  // Durations of Tailwind classes and custom properties count like those of a declaration.
  section("r14-tokens-54", () => {
    const tag = (classes, css = "") => ({ "a.html": `<style>${css}</style><button class="${classes}">x</button>\n` });
    const tw = "transition-all hover:bg-red-500";
    const pop = ".pop{transition:all .2s}.pop:hover{background:#eee}";
    checkCases("r14-54", "no-transition-all", [
      [tag(`${tw} duration-[.2s,1s]`), false],
      [tag(`${tw} delay-[.2s,1s]`), false],
      [tag(`${tw} ease-[ease,linear]`), false],
      [tag(`${tw} md:[transition-duration:.2s,_1s]`), false],
      [tag(`${tw} duration-(--d)`, ":root{--d:.2s,.3s}"), false],
      [tag(`${tw} transition-discrete`), false],
      [tag(`${tw} ease-[cubic-bezier(0,0,1,1)] duration-[.2s]`), true],
      [tag(`${tw} duration-[var(--d)]`, ":root{--d:.2s}"), true],
      [tag("pop", pop), true],
      [tag("pop transition-discrete", pop), false],
      [tag("pop open:transition-discrete", pop), false],
      [tag("pop duration-[.2s,1s]", pop), false],
      [tag("pop", `${pop}.pop{transition-duration:var(--d)}:root{--d:var(--e);--e:.2s,.3s}`), false],
      [tag("pop", `${pop}.pop{transition-duration:var(--d)}:root{--d:.2s}`), true],
    ]);
  });

  // `<!--` before the first rule of a <style> is not a part of its selector.
  section("r14-tokens-55", () => {
    const { after } = applyTo("r14-55", { "a.html": "<style><!--\n.btn{outline:none}\n--></style>\n", "b.css": "<!-- -->\n.c:focus{outline:none}\n" }, { rules: ["no-outline-none-naked"] });
    assert.equal(after["a.html"], "<style><!--\n.btn{outline:none}\n.btn:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }\n--></style>\n", "R14-tokens-55");
    assert.equal(after["b.css"], "<!-- -->\n.c:focus:not(:focus-visible){outline:none}\n.c:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }\n", "R14-tokens-55");
  });

  // A token that is defined only under a condition, in any language, may not be there.
  section("r14-tokens-56", () => {
    const def = "--brand: #ff0011;";
    const use = ".x { color: #ff0011; }";
    const page = (css) => ({ "a.html": `<style>\n${css}\n${use}\n</style>\n` });
    const other = { "u.css": `${use}\n` };
    const jsx = (expr) => ({ ...other, "A.tsx": `export const A = ({ b }) => ${expr};\n` });
    const style = `<style>{\`:root { ${def} }\`}</style>`;
    for (const [files, isUsed] of [
      ...[
        ["{% if brand %}", "{% endif %}"],
        ["{%- unless brand -%}", "{%- endunless -%}"],
        ["{% for t in themes %}", "{% endfor %}"],
        ["{% if a %}{% block css %}{% endblock %}", "{% endif %}"],
        [`{% if a %}${def}{% else %}`, "{% endif %}"],
        ["{{#if brand}}", "{{/if}}"],
        ["{{^brand}}", "{{/brand}}"],
        ["{{ if .Brand }}", "{{ end }}"],
        ["{{ range .Themes }}", "{{ end }}"],
        ["<% if brand %>", "<% end %>"],
        ["<% if (brand) { %>", "<% } %>"],
        ["<?php if ($brand): ?>", "<?php endif; ?>"],
        ["<?php foreach ($t as $x) { ?>", "<?php } ?>"],
      ].flatMap(([open, close]) => [
        [page(`:root { ${open}${def}${close} }`), false],
        [page(`${open}:root { ${def} }${close}`), false],
        [{ "a.html": `${open}<style>:root { ${def} }</style>${close}<style>${use}</style>\n` }, false],
      ]),
      [{ "a.css": `:root {\n  {% if brand %}\n  ${def}\n  {% endif %}\n}\n${use}\n` }, false],
      [{ "a.scss": `{{#if brand}}\n:root { ${def} }\n{{/if}}\n${use}\n` }, false],
      [page(`:root { {% if a %}${def}{% else %}--brand: #00ff11;{% endif %} }`), false],
      [page(`:root { --brand: {% if a %}#ff0011{% else %}#00ff11{% endif %}; }`), false],
      [{ "a.html": `<html style="{% if a %}--brand: #00ff11{% endif %}"><style>:root { ${def} } ${use}</style>\n` }, false],
      [{ "a.scss": `:root { @if $b { ${def} } }\n${use}\n` }, false],
      [{ "a.scss": `:root { @each $k in a { ${def} } }\n${use}\n` }, false],
      [{ "a.scss": `@if $b { :root { ${def} } } @else { :root { ${def} } }\n${use}\n` }, false],
      [{ ...other, "t.less": `:root when (@b) { ${def} }\n` }, false],
      [{ ...other, "t.less": `.t() when (default()) { :root { ${def} } }\n` }, false],
      [{ ...other, "A.vue": `<style lang="less">\n:root when (@b) { ${def} }\n</style>\n` }, false],
      [{ ...other, "A.svelte": `<svelte:head>{#if b}<style>:root { ${def} }</style>{/if}</svelte:head>\n` }, false],
      [{ ...other, "A.astro": `---\n---\n{b && <style is:global>:root { ${def} }</style>}\n` }, false],
      [jsx(`<p>{b && ${style}}</p>`), false],
      [jsx(`b ? ${style} : null`), false],
      [jsx(`<p>{b.map((x) => (${style}))}</p>`), false],
      [jsx(`<style>{\`:root { \${b ? "${def}" : ""} }\`}</style>`), false],
      [{ "a.css": `@media print { :root { ${def} } }\n${use}\n` }, false],
      // Always there.
      [page(`{% set a = 1 %}{% if a %}.y { color: red; }{% endif %}{% block css %}:root { ${def} }{% endblock %}`), true],
      [page(`:root { ${def} }\n{% if a %}:root { ${def} }{% endif %}`), true],
      [{ ...other, "t.less": `/* used when (dark) */\n:root { ${def} }\n` }, true],
      [{ ...other, "A.svelte": `{#if b}<p>x</p>{/if}\n<style>\n:root { ${def} }\n</style>\n` }, true],
      [{ ...other, "A.astro": `---\nconst b = a ? 1 : 2;\n---\n<p>x</p><style is:global>:root { ${def} }</style>\n` }, true],
      [jsx(`{ const c = b ? 1 : 2; return (<p className={c ? "a" : "b"}>${style}</p>); }`), true],
    ]) {
      const { after, reasons } = applyTo("r14-56", files, { rules: ["hardcoded-color"] });
      assert.equal(Object.values(after).some((text) => /color: var\(--brand/.test(text)), isUsed, `R14-tokens-56: ${JSON.stringify(files)}: ${reasons}`);
      assert.equal(reasons.length > 0, !isUsed, `R14-tokens-56: ${JSON.stringify(files)}: ${reasons}`);
    }
  });

  // The same for a token that a tag writes only under a condition, and for the conditions of Django that are not an `if`.
  section("r14-checker-42", () => {
    const def = "--brand: #ff0011;";
    const rule = `:root { ${def} }`;
    const use = ".x { color: #ff0011; }";
    for (const [css, isUsed] of [
      ...[def, rule].flatMap((text) => {
        const at = (tag) => (text === def ? `:root { ${tag} }` : tag);
        return [
          [at(`<%= "${text}" if brand? %>`), false],
          [at(`<%= a ? '${text}' : '' %>`), false],
          [at(`<%= a && '${text}' %>`), false],
          [at(`<%= a ? \`${text}\` : '' %>`), false],
          [at(`{{ "${text}" if brand }}`), false],
          [at(`{{ brand ? '${text}' : '' }}`), false],
          [at(`<?= $dark ? '${text}' : '' ?>`), false],
          [at(`<?php if ($dark) echo '${text}'; ?>`), false],
          [at(`<?php if ($dark) { echo '${text}'; } ?>`), false],
          [at(`{% ifequal theme "b" %}${text}{% endifequal %}`), false],
          [at(`{% ifnotequal theme "b" %}${text}{% endifnotequal %}`), false],
          [at(`{% ifchanged %}${text}{% endifchanged %}`), false],
          [at(`<?php $a = 1; if ($b): ?>${text}<?php endif; ?>`), false],
          [at(`{% if a %}{% cache 9 b %}{% endcache %}${text}{% endif %}`), false],
          [at(`{% ifequal a b %}{% endifequal %}${text}`), true],
          [at(`{% switch a %}{% case 'b' %}{% endswitch %}${text}`), true],
          [at(`<%= a ? '--x: 1px;' : '' %> ${text}`), true],
        ];
      }),
      [`:root { <%= f do |x| %><% end %>${def} }`, true],
      [`:root { ${def} } .y { width: <%= a ? '1px' : '2px' %>; }`, true],
    ]) {
      const { after, reasons } = applyTo("r14-checker-42", { "a.html": `<style>\n${css}\n${use}\n</style>\n` }, { rules: ["hardcoded-color"] });
      assert.equal(/color: var\(--brand/.test(after["a.html"]), isUsed, `R14-checker-42: ${css}: ${reasons}`);
      assert.equal(reasons.length > 0, !isUsed, `R14-checker-42: ${css}: ${reasons}`);
    }
  });

  // Whether a <style> is there on every run follows from what encloses it, not from the text before it.
  section("r14-tokens-57", () => {
    const def = ":root { --brand: #ff0011; }";
    const jsxStyle = `<style>{\`${def}\`}</style>`;
    const astroStyle = `<style is:global>${def}</style>`;
    const style = `<style>${def}</style>`;
    const jsx = (body) => ["A.tsx", `export default function A({ a, items }) {\n${body}\n}\n`];
    const astro = (body, script = "") => ["A.astro", `---\n${script}\n---\n${body}\n`];
    const svelte = (body) => ["A.svelte", `${body}\n`];
    const html = (body) => ["a.html", `${body}\n`];
    for (const [[file, text], isAlways] of [
      [astro(`<title>{title ?? "x"}</title>{banner && <p>{banner}</p>}${astroStyle}`), true],
      [astro(`<nav>{links.map((l) => <a href={l}>{l}</a>)}</nav><p>Any questions?</p>${astroStyle}`), true],
      [astro(astroStyle, "const x = a ? b : c\nconst y = a && b"), true],
      [astro(`<script>if (a) { x() }</script><div class={a ? "x" : "y"}>${astroStyle}</div>`), true],
      [astro(`<p>{a && <b/>}</p>{b && <div><i>x</i>${astroStyle}</div>}`), false],
      [astro(`{b.map((x) => { return <div>${astroStyle}</div> })}`), false],
      [jsx(`return <div className={a ? "x" : "y"}><h1>Ready to start?</h1>{items.map((i) => <b>{i}</b>)}${jsxStyle}</div>;`), true],
      [jsx(`useEffect(() => { if (a) return; return () => {} }, []);\nif (a) { track() }\nreturn <div onClick={() => a && f()}>${jsxStyle}</div>;`), true],
      [["A.tsx", `export const A = ({ a = 1 }) => (\n  <>\n    ${jsxStyle}\n  </>\n);\n`], true],
      [jsx(`const s = ${jsxStyle};\nreturn <div>{s}</div>;`), true],
      [jsx(`const s = ${jsxStyle};\nreturn <div>{a && s}</div>;`), false],
      [jsx(`if (!a) return null;\nreturn <div>${jsxStyle}</div>;`), false],
      [jsx(`if (!a) { return <p/>; }\nreturn <div>${jsxStyle}</div>;`), false],
      [jsx(`if (f(a, g(1))) return <div>${jsxStyle}</div>;\nreturn null;`), false],
      [jsx(`switch (a) { case 1: return ${jsxStyle}; default: return null; }`), false],
      [jsx(`let s = null;\nif (a) { s = ${jsxStyle}; }\nreturn <div>{s}</div>;`), false],
      [jsx(`return a || ${jsxStyle};`), false],
      [jsx(`return <div>{items.map((i) => { return <i>${jsxStyle}</i>; })}</div>;`), false],
      [["A.tsx", `const T = () => ${jsxStyle};\nexport const A = ({ a }) => <div>{a && <T />}</div>;\n`], false],
      [["A.tsx", `const T = () => ${jsxStyle};\nexport const A = ({ a }) => <div><T /></div>;\n`], true],
      [jsx(`return <Suspense fallback={${jsxStyle}}>{items}</Suspense>;`), false],
      [jsx(`return <Show when={a}>${jsxStyle}</Show>;`), false],
      [svelte(`<script>let a = b ? 1 : 2;</script>\n{#if a}<p>?</p>{/if}<svelte:head>${style}</svelte:head>`), true],
      [svelte(`{#if a}<p/>{:else}<div>${style}</div>{/if}`), false],
      [svelte(`{#snippet s()}<div>${style}</div>{/snippet}`), false],
      [["A.vue", `<template><div v-if="a">{{ a ? 1 : 2 }}</div></template>\n${style}\n`], true],
      [html(`{% if a %}<p>x</p>{% endif %}<p>Any && || ? .map( {x} questions?</p>${style}`), true],
      [html(`<p v-if="a"></p><div v-else>${style}</div>`), false],
      [html(`@if($a)\n${style}\n@endif`), false],
    ]) {
      const { after, reasons } = applyTo("r14-57", { "u.css": ".x { color: #ff0011; }\n", [file]: text }, { rules: ["hardcoded-color"] });
      assert.equal(after["u.css"].includes("var(--brand"), isAlways, `R14-tokens-57: ${text}: ${reasons}`);
    }
  });

  // Which blocks can be a state of which element.
  section("r14-tokens-58", () => {
    const list = "color .3s, background-color .3s, border-color .3s, box-shadow .3s, opacity .3s, transform .3s";
    const css = ".panel { transition: all .3s; }\n.panel:hover { color: red }\n";
    const files = (more, name = "v.css", markup = '<button class="panel">x</button>') => ({ "a.css": css, [name]: more, "a.html": `${markup}<b class="other">x</b>\n` });
    for (const [project, want] of [
      // No state of the button.
      ...[
        ":export { gap: 1px }\n:import(\"x.css\") { gap: gap }",
        "@page :first { gap: 1px; @top-left { gap: 1px } }",
        "@font-face { gap: 1px }\n@property --x { gap: 1px }\n@counter-style c { gap: 1px }",
        "@keyframes k { from { gap: 0 } to { gap: 2px } }",
        ":root:has(.x) { gap: 1px }\nhtml:hover { gap: 1px }",
        ":host(:hover) { gap: 1px }\n:host-context(.dark) { gap: 1px }",
        "::backdrop { gap: 1px }\n.d[open]::backdrop { gap: 1px }",
        "::view-transition-old(root) { gap: 1px }\n:active-view-transition { gap: 1px }",
        "@scope (.other) { :scope:hover { gap: 1px } &:hover { gap: 1px } }",
        "::slotted(.other:hover) { gap: 1px }",
      ].map((more) => [files(more), list]),
      [files("@mixin h { &:hover { gap: 1px } gap: 2px }", "v.scss"), list],
      // A state of the button.
      ...[
        ":host(:hover) .panel { gap: 1px }",
        "::slotted(.panel:hover) { gap: 1px }",
        "@scope (.panel) { :scope:hover { gap: 1px } }",
        "@container (width > 1px) { .panel:focus { gap: 1px } }",
        "*:focus { gap: 1px }",
        "button:hover { gap: 1px }",
      ].map((more) => [files(more), `${list}, gap .3s`]),
      [files("x-foo::part(btn):hover { gap: 1px }", "v.css", '<button class="panel" part="btn">x</button>'), `${list}, gap .3s`],
    ]) {
      const { after, reasons } = applyTo("r14-58", project, { rules: ["no-transition-all"] });
      assert.equal(after["a.css"].split("\n")[0], `.panel { transition: ${want}; }`, `R14-tokens-58: ${JSON.stringify(project)}: ${reasons}`);
    }
    const none = applyTo("r14-58", { "a.css": ".panel { transition: all .3s; }\n", "v.scss": ":export { primaryColor: red; width: 240px; }\n" }, { rules: ["no-transition-all"] });
    assert.match(none.after["a.css"], /transition: all/, "R14-tokens-58: an :export is no state");
  });

  // A list of durations, delays or easings belongs to the list of properties, from wherever it comes.
  section("r14-tokens-59", () => {
    const css = (more = "", first = "") => `${first}.panel { transition: all .3s; ${more}}\n.panel:hover { color: red }\n`;
    const button = (attr = "") => `<button class="panel"${attr}>x</button>\n`;
    const tw = (cls, more = {}, attr = "") => ({ "a.html": `<button class="transition-all hover:bg-black ${cls}"${attr}>x</button>\n`, ...more });
    const config = (text) => ({ "tailwind.config.js": `module.exports = { theme: { extend: { ${text} } } };\n` });
    const two = ".1s, .4s";
    for (const [project, isFixed] of [
      [{ "a.css": css(), "a.html": button(` style="transition-duration: ${two}"`) }, false],
      [{ "a.css": css(), "a.html": button(' style="TRANSITION-TIMING-FUNCTION: ease, linear"') }, false],
      [{ "a.css": css(), "a.html": button(' style="transition-timing-function: cubic-bezier(.4,0,.2,1)"') }, true],
      [{ "a.css": css("transition-duration: var(--d); "), "a.html": `<div style="--d: ${two}">${button()}</div>\n` }, false],
      [{ "a.css": css("transition-duration: var(--d); "), "a.html": `<div style="--d: .1s">${button()}</div>\n` }, true],
      [{ "a.css": css(`transition-duration: var(--d, ${two}); `), "a.html": button() }, false],
      [{ "a.css": css("transition-duration: var(--d); "), "v.css": `@property --d { syntax: "<time>#"; inherits: true; initial-value: ${two} }\n`, "a.html": button() }, false],
      [{ "a.css": css("transition-duration: var(--d); "), "A.tsx": `export const A = () => <div style={{ "--d": "${two}" }}><button className="panel">x</button></div>;\n` }, false],
      [{ "a.scss": css("transition-duration: $d; ", `$d: ${two};\n`), "a.html": button() }, false],
      [{ "a.css": css(), "v.css": `button { transition-duration: ${two} }\n`, "a.html": button() }, false],
      [{ "a.css": css(), "a.html": '<button class="panel duration-[.1s,.4s]">x</button>\n' }, false],
      [tw("duration-[.1s]"), true],
      [tw("ease-[cubic-bezier(.4,0,.2,1)]"), true],
      [tw("ease-[ease,linear]"), false],
      [tw("[--d:.1s,.4s] duration-(--d)"), false],
      [tw("[--d:.1s,.4s] duration-[var(--d)]"), false],
      [tw("[transition-duration:.1s,.4s]"), false],
      [tw("md:duration-[.1s,.4s]"), false],
      [tw("", {}, ` style="transition-duration: ${two}"`), false],
      [tw("duration-slow", { "t.css": `@theme { --transition-duration-slow: ${two}; }\n` }), false],
      [tw("duration-slow", { "t.css": "@theme { --transition-duration-slow: .1s; }\n" }), true],
      [tw("ease-two", { "t.css": "@theme { --ease-two: ease, linear; }\n" }), false],
      [tw("", { "t.css": `@theme { --default-transition-duration: ${two}; }\n` }), false],
      [tw("duration-slow", config('transitionDuration: { slow: "100ms, 400ms", fast: "1ms" }')), false],
      [tw("duration-fast", config('transitionDuration: { slow: "100ms, 400ms", fast: "1ms" }')), true],
      [tw("", config('transitionTimingFunction: { DEFAULT: "ease, linear" }')), false],
      [tw("duration-slow", { "t.css": `@utility duration-slow { transition-duration: ${two}; }\n` }), false],
    ]) {
      const { after, reasons } = applyTo("r14-59", project, { rules: ["no-transition-all"] });
      assert.equal(!/transition(?:: all|-all)/.test(Object.values(after).join("")), isFixed, `R14-tokens-59: ${JSON.stringify(project)}: ${reasons}`);
    }
  });

  // The planner and the check before writing read attributes in the same way: HTML, Svelte and JSX end an unquoted value differently.
  section("r14-tokens-60", () => {
    const jsx = (tag) => `export const A = () => ${tag};\n`;
    for (const [file, before, want] of [
      ["a.html", "<a class=btn href=/about/ tabindex=2>x</a>", "<a class=btn href=/about/ tabindex=0>x</a>"],
      ["a.html", "<input type=text src=/a/ autofocus name=x>", "<input type=text src=/a/ name=x>"],
      ["a.html", "<input type=text autofocus=autofocus/>", "<input type=text>"],
      ["a.html", "<input name=a/ autofocus tabindex=5 value=/>", "<input name=a/ tabindex=0 value=/>"],
      ["a.html", '<input type="text"\n  autofocus\n  autofocus="autofocus"\n  name=a>', '<input type="text"\n  name=a>'],
      ["a.html", '<a href="#"\n tabindex="2"\n tabindex="3"\n id=a>x</a>', '<a href="#"\n tabindex="0"\n tabindex="0"\n id=a>x</a>'],
      ["a.html", "<a href=/{{ x }}/ tabindex=2>x</a>", "<a href=/{{ x }}/ tabindex=0>x</a>"],
      ["A.svelte", "<input type=text autofocus=autofocus/>", "<input type=text />"],
      ["A.svelte", "<input tabindex=2/>", "<input tabindex=0/>"],
      ["A.vue", "<template><a href=/x/ tabindex=2>x</a></template>", "<template><a href=/x/ tabindex=0>x</a></template>"],
      ["A.tsx", jsx('<a href="#"\n tabIndex={2}\n tabIndex="3">x</a>'), jsx('<a href="#"\n tabIndex={0}\n tabIndex="0">x</a>')],
      ["A.tsx", jsx("<input\n autoFocus\n autoFocus={true}\n name=\"a\"/>"), jsx('<input\n name="a"/>')],
    ]) {
      const { after, reasons } = applyTo("r14-60", { [file]: before }, { rules: ["a11y-no-autofocus", "a11y-positive-tabindex"] });
      assert.equal(after[file], want, `R14-tokens-60: ${reasons}`);
    }
  });

  // Four sections: a rule is ruled out for an element only with a proof. `gap` stands for a property that is not in the
  // usual list: it is added (GAP), or the edit is manual (null). LIST: the edit is made and no rule is in the way.
  const card = (css, { ext = "css", html = '<button class="card">x</button><i class="other">y</i>', more = {}, own = ".card { transition: all .3s; }\n.card:hover { color: red; }\n" } = {}) => {
    const { after, reasons } = applyTo("r14-card", { [`a.${ext === "scss" ? "scss" : "css"}`]: own, [`b.${ext}`]: `${css}\n`, "a.html": `${html}\n`, ...more }, { rules: ["no-transition-all"] });
    return { list: /transition: ([^;]*);/.exec(Object.values(after)[0])[1], reasons: reasons.join("; ") };
  };
  const LIST = "color .3s, background-color .3s, border-color .3s, box-shadow .3s, opacity .3s, transform .3s";
  const GAP = `${LIST}, gap .3s`;
  const checkCard = (id, cases) => {
    for (const [css, want, opts, why] of cases) {
      const { list, reasons } = card(css, opts);
      assert.equal(list, want ?? "all .3s", `${id}: ${css} ${JSON.stringify(opts)} ${reasons}`);
      if (why) assert.match(reasons, why, `${id}: ${css}`);
    }
  };

  section("r14-tokens-64", () => {
    // R14-tokens-64: a class, attribute or class name of a framework that no markup shows may be set by something else.
    const vue = (tag, css) => ({ own: `<template><${tag}><b class="card">x</b></${tag.split(" ")[0]}></template>\n<style>\n.card { transition: all .3s; }\n.card:hover { color: red; }\n${css}\n</style>\n` });
    checkCard("R14-tokens-64", [
      [".card.show { gap: 1px }", null, undefined, /\.card\.show may match this element and changes gap \(no markup shows \.show, so what sets it is not known\)/],
      [".card.is-open { gap: 1px }", null],
      [".card.wide { gap: 1px }", null],
      [".card--wide { gap: 1px }", null],
      [".aos-animate { gap: 1px }", null],
      [".collapsing { gap: 1px }", null],
      [".other.show { gap: 1px }", LIST],
      [".other { gap: 1px }\n.other:hover { gap: 2px }", LIST],
      [".other:hover { gap: 1px }", null, { more: { "a.js": 'el.classList.add("other");\n' } }],
      [".show .card { gap: 1px }", GAP],
      ['[aria-expanded="true"] { gap: 1px }', null],
      [".card[data-state=open] { gap: 1px }", null, { html: '<button class="card">x</button><i data-state="open">y</i>' }],
      [".card[data-kind=a] { gap: 1px }", LIST, { html: '<button class="card">x</button><i data-kind="a">y</i>' }],
    ]);
    for (const [tag, css] of [["Transition name=\"slide\"", ".slide-enter-from { gap: 1px }"], ["TransitionGroup name=\"slide\"", ".slide-move { gap: 1px }"]]) {
      const text = vue(tag, css).own;
      assert.equal(applyTo("r14-64", { "A.vue": text }, { rules: ["no-transition-all"] }).after["A.vue"], text, `R14-tokens-64: ${tag}`);
    }
  });

  section("r14-tokens-65", () => {
    // R14-tokens-65: a rule inside a rule: an at-rule that can be a state, and Sass @at-root, which has a selector of its own.
    checkCard("R14-tokens-65", [
      [".card { @variant hover { gap: 1px } }", GAP],
      [".card { @variant dark { gap: 1px } }", GAP],
      [".card { @variant md { gap: 1px } }", LIST],
      ["@variants hover, focus { .card { gap: 1px } }", GAP],
      [".card { @nest .other:hover & { gap: 1px } }", GAP],
      [".card { @container style(--a: 1) { gap: 1px } }", GAP],
      [".card { @container (width > 9px) { gap: 1px } }", LIST],
      [".card { @media (hover) { gap: 1px } }", LIST],
      [".card { @unknown x { gap: 1px } }", GAP],
      ["@scope (.other:hover) { .card { gap: 1px } }", GAP],
      [".card { @at-root body:hover & { gap: 1px } }", GAP, { ext: "scss" }],
      [".card { @at-root .other:hover #{&} { gap: 1px } }", GAP, { ext: "scss" }],
      [".other { @at-root .card:hover { gap: 1px } }", GAP, { ext: "scss" }],
      [".card { @at-root .other:hover { gap: 1px } }", LIST, { ext: "scss" }],
      [".card { @at-root { .other:hover { gap: 1px } } }", LIST, { ext: "scss" }],
      ["@include dark { .card { gap: 1px } }", GAP, { ext: "scss" }],
      [".card:hover { margin: { left: 1px; } }", null, { ext: "scss" }],
    ]);
  });

  section("r14-tokens-66", () => {
    // R14-tokens-66: only a compiler knows the whole selector, or what a mixin of Less and a CSS module add.
    const btn = { ext: "scss", html: '<button class="card btn-a">x</button>' };
    checkCard("R14-tokens-66", [
      [".btn-#{$n}:hover { gap: 1px }", null, btn, /\.btn-#\{…\}:hover may match this element/],
      [".btn-#{$n} { &:hover { gap: 1px } }", null, btn],
      [".btn { &-#{$n}:hover { gap: 1px } }", null, btn],
      [".card { &.#{$k} { gap: 1px } }", null, btn],
      ["#{$sel}:hover { gap: 1px }", null, btn],
      ["#{f(\".x\", \".card\")}:hover { gap: 1px }", null, btn],
      [".card#{$s} { gap: 1px }", null, btn],
      ["[#{$a}=x] { gap: 1px }", null, btn],
      ["#{$root}:hover .card { gap: 1px }", GAP, btn],
      ["#go-#{$n}:hover { gap: 1px }", null, { ext: "scss", html: '<button class="card" id="go-a">x</button>' }],
      ["#{$b}__x:hover { gap: 1px }", null, { ext: "scss", html: '<button class="card b__x">x</button>' }],
      ["#{$b}__x:hover { gap: 1px }", LIST, { ext: "scss", html: '<button class="card">x</button><i class="b__x">y</i>' }],
      [".tab-#{$n}:hover { gap: 1px }", LIST, { ext: "scss", html: '<button class="card">x</button><i class="tab-a">y</i>' }],
      ["@mixin m { &:hover { gap: 1px } }", LIST, btn],
      ["@utility btn-* { &:hover { gap: 1px } }", null, { html: btn.html }],
      [".btn-@{n}:hover { gap: 1px }", null, { ...btn, ext: "less" }],
      [".other { @{sel}:hover { gap: 1px } }", null, { ...btn, ext: "less" }],
      [".card when (@m = 1) { &:hover { gap: 1px } }", GAP, { ext: "less" }],
      ["#ns { .h() { &:hover { gap: 1px } } }\n.card { #ns > .h(); }", null, { ext: "less" }],
      [".other:hover { gap: 1px }\n.card { &:extend(.other all); }", null, { ext: "less" }],
      ["@d: { &:hover { gap: 1px } };\n.card { @d(); }", null, { ext: "less" }],
      [".other:hover { gap: 1px }\n.card { composes: other; }", null],
      [".card { gap: v-bind(g); }", null],
      [".c\\61 rd:hover { gap: 1px }", GAP],
      ["", null, { own: "%card { transition: all .3s; }\n%card:hover { color: red; }\n" }],
      ["", null, { own: '.card { transition: all .3s; }\n.card:hover { color: red; }\n', more: { "A.jsx": 'export const A = () => <b className="card" css={{ ":hover": { gap: 1 } }} />;\n' } }],
    ]);
  });

  section("r14-tokens-67", () => {
    // R14-tokens-67: the forms of the edited rule itself that name a class for sure.
    for (const [rule, hover, want] of [
      ["@utility card { transition: all .3s; &:hover { color: red } }", "", LIST],
      ["@utility card { transition: all .3s; &:hover { gap: 1px } }", "", GAP],
      [":where(.card) { transition: all .3s; }", ":where(.card):hover { gap: 1px }", GAP],
      [":is(.card, .other) { transition: all .3s; }", ":is(.card, .other):hover { gap: 1px }", GAP],
      ["@scope (.card) { :scope { transition: all .3s; } :scope:hover { color: red } }", "", LIST],
      ["@scope (.card) { & { transition: all .3s; } &:hover { gap: 1px } }", "", GAP],
      [":global(.card) { transition: all .3s; }", ":global(.card):hover { gap: 1px }", GAP],
      ["::slotted(.card) { transition: all .3s; }", "::slotted(.card:hover) { gap: 1px }", GAP],
      [".other :deep(.card) { transition: all .3s; }", ".other :deep(.card:hover) { gap: 1px }", GAP],
      [".card { transition: all .3s; @variant hover { gap: 1px } }", "", GAP],
    ]) checkCard("R14-tokens-67", [[hover, want, { own: `${rule}\n` }]]);
  });

  section("r14-tokens-33", () => {
    // R14-tokens-33: the hover guard adds no specificity, the scanner accepts it, and it accepts the guard of older releases.
    const rule = { rules: ["no-hover-on-disabled"] };
    const css = ".btn:disabled { opacity: .5; }\n.btn:hover { background: #ccc; }\n.btn:active { background: #999; }\n";
    const { after } = applyTo("r14-33", { "a.css": css }, rule);
    assert.equal(after["a.css"], css.replace(".btn:hover", '.btn:hover:where(:not(:disabled):not([aria-disabled="true"]))'), "R14-tokens-33");
    const older = css.replace(".btn:hover", '.btn:hover:not(:disabled):not([aria-disabled="true"])');
    for (const text of [after["a.css"], older]) {
      assert.deepEqual(scanUiContent(text, "a.css", { tier: "all" }).active.filter((f) => f.ruleId === "dsaf/no-hover-on-disabled"), [], `R14-tokens-33: ${text}`);
      assert.equal(applyTo("r14-33", { "a.css": text }, rule).after["a.css"], text, "R14-tokens-33");
    }
    checkCases("r14-33", "no-hover-on-disabled", [
      [{ "a.css": ".btn:disabled { opacity: .5; }\n.btn-group:hover > .btn { background: #ccc; }" }, false],
      [{ "a.css": ".btn:disabled { opacity: .5; }\n.btn:hover::before { color: red; }" }, true],
    ]);
  });

  section("r14-tokens-34", () => {
    // R14-tokens-34: `enabled:` goes only on an element that can be disabled and whose classes are all known.
    const tw = "hover:bg-red-500 disabled:opacity-50";
    checkCases("r14-34", "no-hover-on-disabled", [
      // A plain `disabled:` on a link is no finding (tests/rules/no-hover-on-disabled/valid/tw-link.html); `aria-disabled:` is.
      [{ "a.html": `<a href="/x" class="hover:bg-red-500 aria-disabled:opacity-50">x</a>` }, false],
      [{ "a.tsx": `export const A = () => <Button className="${tw}">x</Button>;` }, false],
      [{ "a.tsx": `export const A = ({ asChild }) => { const C = asChild ? Slot : "button"; return <C className="${tw}" />; };` }, false],
      [{ "a.tsx": `const b = cva("${tw}");` }, false],
      [{ "a.tsx": `export const A = ({ className }) => <button className={cn("${tw}", className)} />;` }, false],
      [{ "a.css": `.btn { @apply ${tw}; }` }, false],
      [{ "a.html": `<button class="${tw} active:bg-red-700">x</button>` }, false],
      [{ "a.html": `<button class="${tw} brand">x</button>`, "a.css": ".brand:hover { background: blue; }" }, false],
      [{ "a.html": `<button class="${tw} active:scale-95">x</button>` }, true],
      [{ "a.html": `<button class="${tw}">x</button>` }, true],
    ]);
  });

  section("r14-tokens-5", () => {
    // R14-tokens-5: a token of another file may not be loaded on the same page, so the literal stays as its fallback; a
    // :host token is only visible in the component that defines it. A second run plans nothing and flags nothing new.
    {
      const sc = join(scratch, "token-scope");
      for (const d of [".git", "admin", "widget", "site"]) mkdirSync(join(sc, d), { recursive: true });
      writeFileSync(join(sc, "admin/admin.css"), ":root { --admin-accent: #bada55; }\n.a { color: #bada55; }\n");
      writeFileSync(join(sc, "widget/shadow.css"), ":host { --widget-accent: #c0ffee; }\n.w { color: #c0ffee; }\n");
      writeFileSync(join(sc, "site/site.css"), ".banner { background: #c0ffee; color: #BADA55; }\n");
      const scRun = applyFloorFixes(sc, { dryRun: false, dsCss: false, rules: ["hardcoded-color"] });
      assert.equal(readFileSync(join(sc, "admin/admin.css"), "utf8").split("\n")[1], ".a { color: var(--admin-accent); }");
      assert.equal(readFileSync(join(sc, "widget/shadow.css"), "utf8").split("\n")[1], ".w { color: var(--widget-accent); }");
      assert.equal(readFileSync(join(sc, "site/site.css"), "utf8"), ".banner { background: #c0ffee; color: var(--admin-accent, #BADA55); }\n");
      assert.ok(scRun.manualSkipped.some((m) => m.file === "site/site.css" && /--widget-accent is defined under :host in widget\/shadow\.css/.test(m.reason)));
      assert.equal(planFloorFixes(sc, { dsCss: false, rules: ["hardcoded-color"] }).patchesPlanned, 0);
      const scTok = spawnSync(process.execPath, [join(dirname(fileURLToPath(FIX_MODULE_URL)), "audit-tokens.mjs"), sc, "--json"], { encoding: "utf8" });
      assert.deepEqual(JSON.parse(scTok.stdout).ciFindings.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").map((f) => f.file), ["site/site.css"], "only the #c0ffee stays reported");
    }
  });

  section("tabindex-autofocus", () => {
    // JSX tabIndex/autoFocus: a rule named with --rule is planned even when the default profile reports it at Reflex.
    {
      const jx = join(scratch, "jsx-tab");
      mkdirSync(join(jx, ".git"), { recursive: true });
      writeFileSync(join(jx, "App.tsx"), 'export const App = () => <main><button tabIndex={5}>Go</button><input aria-label="q" autoFocus /></main>;\n');
      assert.equal(planFloorFixes(jx, { dsCss: false, profile: "wcag22-aa" }).patchesPlanned, 0, "default profile: a11y-positive-tabindex is Reflex, not planned without --rule");
      const jxTab = planFloorFixes(jx, { dsCss: false, profile: "wcag22-aa", rules: ["dsaf/a11y-positive-tabindex"] });
      assert.equal(jxTab.patchesPlanned, 1);
      assert.match(jxTab.files[0].patches[0].summary, /tabIndex=5 with 0/);
      const jxAf = planFloorFixes(jx, { dsCss: false, profile: "wcag22-aa", rules: ["a11y-no-autofocus"] });
      assert.match(jxAf.files[0].patches[0].summary, /Remove autoFocus attribute/);
      assert.equal(planFloorFixes(jx, { dsCss: false, profile: "wcag22-aa", rules: ["a11y-positive-tabindex"], config: { rules: { "dsaf/a11y-positive-tabindex": "warn" } } }).patchesPlanned, 0, "config warn still excludes");
    }
  });

  section("hardening", () => {
    // Hardening regressions: applyGatePolicy on tokens, shared exemptions, CRLF, encoding, HTML autofocus="false", --apply --dry-run, --rule exit
    {
      const hr = join(scratch, "hardening-reg");
      mkdirSync(join(hr, ".git"), { recursive: true });
      writeFileSync(join(hr, "tokens.css"), ":root { --color-brand: #ff0000; }\n");
      writeFileSync(join(hr, "app.css"), ".bad { color: #ff0000; }\n.ok { transition: 80ms ease; transition-property: color; } .badtr { transition: 80ms ease; } .badtr.is-on { color: red; }\n.layer { position: fixed; width: 100vw; }\n");
      writeFileSync(join(hr, "page.html"), '<!doctype html><html lang="en"><head><title>T</title></head><body><input autofocus="false" aria-label="N" /></body></html>\n');
      writeFileSync(join(hr, "modal.tsx"), 'export const M = () => <><dialog><input autoFocus aria-label="D" /></dialog><input autoFocus aria-label="B" /></>;\n');
      writeFileSync(join(hr, "cr.css"), ".btn:focus { outline: none; }\r\n");

      writePage(hr, "bad", "ok", "badtr", "layer", "btn");
      // Config off excludes hardcoded-color even when --rule is not overriding, while shared-line exemptions skip .ok and .layer
      const offTok = applyFloorFixes(join(hr, "app.css"), {
        dryRun: false,
        dsCss: false,
        config: { rules: { "dsaf/hardcoded-color": "off" }, hash: "off" },
      });
      assert.equal(offTok.patchesApplied, 1, "hardcoded-color disabled via config must not be planned, while badtr is fixed");
      assert.equal(offTok.afterFloor, 0);
      const appOut = readFileSync(join(hr, "app.css"), "utf8");
      assert.ok(appOut.includes(".ok { transition: 80ms ease; transition-property: color; }"), "narrowedLater transition on shared line untouched");
      assert.ok(appOut.includes(".layer { position: fixed; width: 100vw; }"), "viewport-layer 100vw on shared line untouched");
      assert.ok(appOut.includes("color: #ff0000;"), "config off hardcoded-color untouched");

      // CRLF preserved in focus-visible insertion + exemption of transition narrowedLater & fixed 100vw
      const crApplied = applyFloorFixes(join(hr, "cr.css"), { dryRun: false, dsCss: false });
      assert.equal(crApplied.afterFloor, 0);
      assert.ok(readFileSync(join(hr, "cr.css"), "utf8").includes("\r\n.btn:focus-visible"), "CRLF must be preserved");

      // Shared line exemption: dialog autoFocus untouched while outside autoFocus removed; HTML autofocus="false" removed
      const mdRes = applyFloorFixes(join(hr, "modal.tsx"), { dryRun: false, dsCss: false });
      assert.equal(mdRes.afterFloor, 0);
      const mdOut = readFileSync(join(hr, "modal.tsx"), "utf8");
      assert.ok(mdOut.includes('<dialog><input autoFocus aria-label="D" /></dialog>'), "autoFocus inside <dialog> must remain untouched");
      assert.ok(mdOut.includes('<input  aria-label="B" />') || mdOut.includes('<input aria-label="B" />'), "autoFocus outside <dialog> must be removed");

      const pgRes = applyFloorFixes(join(hr, "page.html"), { dryRun: false, dsCss: false });
      assert.equal(pgRes.afterFloor, 0);
      assert.ok(!readFileSync(join(hr, "page.html"), "utf8").includes("autofocus"), "HTML autofocus=\"false\" must be removed");

      // Binary/UTF-16 protection
      const u16 = join(hr, "u16.html");
      const u16Text = '<!doctype html><html lang="en"><head><title>T</title></head><body><input autofocus /></body></html>\n';
      writeFileSync(u16, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(u16Text, "utf16le")]));
      const u16Plan = planFloorFixes(u16, { dsCss: false });
      assert.equal(u16Plan.patchesPlanned, 0);
      assert.ok(u16Plan.manualSkipped.some((m) => /UTF-16/i.test(m.reason)));

      // Conflicting --apply --dry-run must exit 2, and --rule hardcoded-color exits 0 despite unrelated transition Floor finding
      const mixCli = join(scratch, "mix-cli");
      mkdirSync(join(mixCli, ".git"), { recursive: true });
      writeFileSync(join(mixCli, "tokens.css"), ":root { --color-brand: #ff0000; }\n");
      writeFileSync(join(mixCli, "a.css"), ".bad { color: #ff0000; transition: all 0.2s; }\n");
      const fixCliPath = fileURLToPath(FIX_MODULE_URL);
      const conflictCli = spawnSync(process.execPath, [fixCliPath, mixCli, "--apply", "--dry-run"], { encoding: "utf8" });
      assert.equal(conflictCli.status, 2, "--apply --dry-run must exit 2");
      const ruleCli = spawnSync(process.execPath, [fixCliPath, mixCli, "--apply", "--rule", "hardcoded-color"], { encoding: "utf8" });
      assert.equal(ruleCli.status, 0, "--rule hardcoded-color exits 0 when hardcoded-color fixes cleanly despite unrelated Floor finding");

      // Round 1 regressions (C-18..C-21, C-31..C-33, C-35, C-37)
      // C-18 / #23-2: Vue :lang="''" preserves outer delimiter
      const r1VueDir = join(scratch, "r1-vue-lang");
      mkdirSync(join(r1VueDir, ".git"), { recursive: true });
      writeFileSync(join(r1VueDir, "App.vue"), '<template><html :lang="\'\'"><head><title>T</title></head><body><main>hi</main></body></html></template>\n');
      const r1VueRes = applyFloorFixes(r1VueDir, { dryRun: false, dsCss: false, lang: "en" });
      assert.equal(r1VueRes.afterFloor, 0, "C-18: Vue :lang=\"''\" fix must yield afterFloor=0");
      assert.equal(readFileSync(join(r1VueDir, "App.vue"), "utf8"), '<template><html :lang="\'en\'"><head><title>T</title></head><body><main>hi</main></body></html></template>\n');

      // C-19 / #23-3: <style jsx>{"..."} :hover escapes inner double quotes
      const r1JsxHover = join(scratch, "r1-jsx-hover");
      mkdirSync(join(r1JsxHover, ".git"), { recursive: true });
      writeFileSync(
        join(r1JsxHover, "Btn.tsx"),
        'export const Btn = () => <style jsx>{".btn:hover { color: red; } .btn:disabled { opacity: 0.5; }"}</style>;\n'
      );
      const r1HoverRes = applyFloorFixes(r1JsxHover, { dryRun: false, dsCss: false });
      const fixedJsxHover = readFileSync(join(r1JsxHover, "Btn.tsx"), "utf8");
      assert.ok(fixedJsxHover.includes('[aria-disabled=\\"true\\"]'), `C-19: double-quoted style jsx literal must escape quotes: ${fixedJsxHover}`);
      assert.equal(r1HoverRes.afterFloor, 0, "C-19: fixed <style jsx> must have afterFloor=0");

      // C-20 / #23-4: maxFileBytes=0 disables size cap (>10MB CSS fixes cleanly without 1M-line CPU timeout)
      const r1ZeroCap = join(scratch, "r1-zero-cap");
      mkdirSync(join(r1ZeroCap, ".git"), { recursive: true });
      const bigPadLine = `/* ${"x".repeat(1_000_100)} */\n`;
      writeFileSync(join(r1ZeroCap, "big.css"), `.hero:focus-visible { outline: none; }\n${bigPadLine.repeat(10)}`);
      const r1ZeroPlan = planFloorFixes(r1ZeroCap, { dsCss: false, maxFileBytes: 0, fileTimeoutMs: 60_000 });
      assert.equal(r1ZeroPlan.filesPlanned, 1, "C-20: maxFileBytes=0 must disable size cap in planFloorFixes");
      const r1ZeroApplied = applyFloorFixes(r1ZeroCap, { dryRun: false, dsCss: false, maxFileBytes: 0, fileTimeoutMs: 60_000 });
      assert.equal(r1ZeroApplied.filesModified, 1, "CI-2: applyFloorFixes must forward fileTimeoutMs and fix >10MB file");
      assert.equal(r1ZeroApplied.afterFloor, 0, "CI-2: fixed >10MB file must yield afterFloor=0");

      // C-21 / #23-5: a hardlinked file is listed as manual, in the plan and in the run alike; the others are fixed
      const r1HlDir = join(scratch, "r1-hardlink-atomic");
      mkdirSync(join(r1HlDir, ".git"), { recursive: true });
      writeFileSync(join(r1HlDir, "a.css"), ".a:focus-visible { outline: none; }\n");
      const r1HlOutside = join(scratch, "r1-hl-outside.css");
      writeFileSync(r1HlOutside, ".b:focus-visible { outline: none; }\n");
      linkSync(r1HlOutside, join(r1HlDir, "b.css"));
      const hlSkips = (res) => res.manualSkipped.map((sk) => `${sk.file}:${/hardlinked file/.test(sk.reason)}`);
      const r1HlPlan = planFloorFixes(r1HlDir, { dsCss: false });
      assert.deepEqual(r1HlPlan.files.map((f) => f.rel), ["a.css"], "R14-tokens-9: the dry run does not plan a hardlinked file");
      assert.deepEqual(hlSkips(r1HlPlan), ["b.css:true"]);
      const r1HlApplied = applyFloorFixes(r1HlDir, { dryRun: false, dsCss: false });
      assert.deepEqual(hlSkips(r1HlApplied), ["b.css:true"]);
      assert.equal(readFileSync(join(r1HlDir, "a.css"), "utf8"), ".a:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }\n");
      assert.equal(readFileSync(r1HlOutside, "utf8"), ".b:focus-visible { outline: none; }\n", "C-21: the other name of the file is untouched");

      // R14-tokens-9: Stylus, indented Sass and Less blocks are not edited, and one run removes every copy of an attribute
      const smallDir = join(scratch, "r14-small");
      mkdirSync(join(smallDir, ".git"), { recursive: true });
      const langVue = ["stylus", "sass", "less", "scss"].map((l) => `<style lang="${l}">\n.${l}:focus-visible { outline: none; }\n</style>\n`).join("");
      writeFileSync(join(smallDir, "a.vue"), langVue);
      const langRes = applyFloorFixes(join(smallDir, "a.vue"), { dryRun: false, dsCss: false, rules: ["no-outline-none-naked"] });
      assert.equal(readFileSync(join(smallDir, "a.vue"), "utf8"), langVue.replace(".scss:focus-visible { outline: none; }", ".scss:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }"));
      assert.deepEqual(langRes.manualSkipped.map((sk) => sk.reason), ["stylus", "sass", "less"].map((l) => `dsaf fix does not edit <style lang="${l}">; fix by hand`));
      const dupAttr = (attrs) => `<!doctype html><html lang="en"><head><title>t</title></head><body><main><input${attrs} aria-label="a"></main></body></html>\n`;
      writeFileSync(join(smallDir, "d.html"), dupAttr(' autofocus AUTOFOCUS  autofocus="x" tabindex="3" tabindex="4"'));
      const dupOpts = { dryRun: false, dsCss: false, rules: ["a11y-no-autofocus", "a11y-positive-tabindex"] };
      applyFloorFixes(join(smallDir, "d.html"), dupOpts);
      assert.equal(readFileSync(join(smallDir, "d.html"), "utf8"), dupAttr(' tabindex="0" tabindex="0"'));
      const dupAgain = applyFloorFixes(join(smallDir, "d.html"), dupOpts);
      assert.deepEqual([dupAgain.patchesApplied, dupAgain.manualSkipped], [0, []]);

      // R14-tokens-7: a file edited, or removed, between the plan and the write keeps the edit
      const staleDir = join(scratch, "r14-stale");
      mkdirSync(join(staleDir, ".git"), { recursive: true });
      for (const n of ["a", "b", "c"]) writeFileSync(join(staleDir, `${n}.css`), ".a:focus-visible { outline: none; }\n");
      const stalePlan = planFloorFixes(staleDir, { dsCss: false });
      writeFileSync(join(staleDir, "b.css"), ".a:focus-visible { outline: none; color: red; }\n");
      rmSync(join(staleDir, "c.css"));
      const staleRes = writeFilePlans(stalePlan, { backup: true });
      assert.equal(readFileSync(join(staleDir, "a.css"), "utf8"), ".a:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }\n");
      assert.equal(readFileSync(join(staleDir, "b.css"), "utf8"), ".a:focus-visible { outline: none; color: red; }\n", "an edit made after planning must survive");
      assert.equal(existsSync(join(staleDir, "c.css")), false, "a removed file must not come back");
      assert.deepEqual(staleRes.stale.map((sk) => `${sk.file}: ${sk.reason.split(";")[0]}`).sort(), ["b.css: file changed since planning", "c.css: file removed since planning"]);
      assert.equal(existsSync(join(staleDir, "b.css.dsaf.bak")), false);

      // R14-tokens-26: a file that cannot be written is listed, the others are fixed, and the run is not a success
      if (process.platform !== "win32" && process.getuid?.() !== 0) {
        for (const backup of [true, false]) {
          const roDir = join(scratch, `r14-read-only-${backup}`);
          mkdirSync(join(roDir, ".git"), { recursive: true });
          mkdirSync(join(roDir, "m"));
          for (const n of ["a.css", "m/b.css", "z.css"]) writeFileSync(join(roDir, n), ".a:focus-visible { outline: none; }\n");
          if (!backup) chmodSync(join(roDir, "m/b.css"), 0o444);
          chmodSync(join(roDir, "m"), 0o555);
          try {
            const cli = spawnSync(process.execPath, [fixCliPath, roDir, "--apply", "--json", ...(backup ? ["--backup"] : [])], { encoding: "utf8" });
            const out = JSON.parse(cli.stdout);
            assert.equal(cli.status, 3, `R14-tokens-26: ${cli.stderr}`);
            assert.deepEqual([out.files.map((f) => f.file), out.filesNotWritten, out.backups.length], [["a.css", "z.css"], ["m/b.css"], backup ? 2 : 0], "R14-tokens-26");
            assert.match(out.manualSkipped[0].reason, /^not written: E/);
            assert.match(cli.stderr, /1 file\(s\) could not be written: m\/b\.css/);
            assert.deepEqual(readdirSync(join(roDir, "m")), ["b.css"]);
          } finally {
            chmodSync(join(roDir, "m"), 0o755);
          }
        }
      }

      // R14-tokens-8: a fix keeps the motion that the states show
      const keepDir = join(scratch, "r14-keep");
      mkdirSync(join(keepDir, ".git"), { recursive: true });
      // R14-tokens-20: a list from the state rules alone lost what other rules and scripts change, so it always holds the usual properties.
      const usual = (time) => "color background-color border-color box-shadow opacity transform".split(" ").map((p) => `${p} ${time}`.trim()).join(", ");
      const btn = ".b { transition: all .2s; }";
      const btnFixed = (more = []) => `.b { transition: ${[usual(".2s"), ...more.map((p) => `${p} .2s`)].join(", ")}; }`;
      const keepCases = [
        ["css", `${btn} .b:hover { opacity: .9; } .b-main:hover { filter: none; }`, `${btnFixed(["filter"])} .b:hover { opacity: .9; } .b-main:hover { filter: none; }`],
        ["css", `${btn} .b--open { clip-path: none; }`, `${btnFixed(["clip-path"])} .b--open { clip-path: none; }`],
        ["css", `${btn} .b--open { height: 9px; }`, null],
        ["css", `${btn} .b-big { height: 9px; } .b:hover { color: red; }`, `${btnFixed()} .b-big { height: 9px; } .b:hover { color: red; }`],
        ["css", `${btn} .b__icon:hover { height: 9px; }`, null],
        ["css", `${btn} .bar .b { margin-left: 4px; }`, null],
        ["css", `${btn} @starting-style { .b { translate: 0 9px; } }`, `${btnFixed(["translate"])} @starting-style { .b { translate: 0 9px; } }`],
        ["css", "a.b { transition: all .2s; } .b:hover { height: 9px; }", null],
        ["css", ".b:hover { transition: all .2s; filter: none; }", `.b:hover { transition: ${usual(".2s")}, filter .2s; filter: none; }`],
        ["css", ".b { transition: all .2s /* as in JS */ ease; } .b:hover { color: red; }", `.b { transition: ${usual(".2s ease")} /* as in JS */; } .b:hover { color: red; }`],
        ["scss", ".b { transition: all .2s; &:hover { color: red; margin-#{$side}: 4px; } }", null],
        ["html", '<style>.b { transition: all .2s; } .nav.open { height: 9px; }</style><p class="b nav"></p>', null],
        // R14-tokens-22: a size set at run time, and a class that is no color.
        ["svelte", '<p class="transition-all hover:bg-red-500" style="width: {value}%"></p>', null],
        ["svelte", '<p class="transition-all hover:bg-red-500" {style}></p>', null],
        ["svelte", '<p class="transition-all hover:bg-red-500" style:width={w}></p>', null],
        ["html", '<p class="transition-all hover:bg-red-500" x-bind:style="s"></p>', null],
        ["vue", '<template><p class="transition-all hover:bg-red-500" v-bind="{ style }" /></template>', null],
        ["html", '<p class="transition-all hover:bg-red-500" style="width: 0"></p>', null],
        ["html", '<p class="transition-all hover:bg-red-500" style="color: red"></p>', '<p class="transition hover:bg-red-500" style="color: red"></p>'],
        ["tsx", '<p className="transition-all hover:text-shadow-lg" />', null],
        ["tsx", '<p className="transition-all hover:bg-(image:--x)" />', null],
        ["css", ".c { transition: all .2s; } .c:focus-within { box-shadow: none; max-height: 9px; }", `.c { transition: ${usual(".2s")}, max-height .2s; } .c:focus-within { box-shadow: none; max-height: 9px; }`],
        ["css", ".g:focus-within .k { opacity: 0; } .k { transition-property: all; }", `.g:focus-within .k { opacity: 0; } .k { transition-property: ${usual("")}; }`],
        ["css", ".c { transition: all .2s; } .other:focus-within { color: red; }", null],
        ["css", ".c { transition: all .2s; } .c.is-open { width: 9px; }", null],
        ["css", ".c { transition: all .2s; } .c.is-open { --size: 9px; }", null],
        ["css", ".c::before { transition: all .2s; } .c.is-open { color: red; }", null],
        ["css", ".c { @apply transition-all; } .c.is-open { opacity: 0; }", ".c { @apply transition; } .c.is-open { opacity: 0; }"],
        ["tsx", '<p className="transition-all" />', null],
        ["tsx", '<p className="transition-all open:bg-red-500" />', '<p className="transition open:bg-red-500" />'],
        ["tsx", '<p className="transition-all open:shadow-lg open:bg-red-500" />', '<p className="transition open:shadow-lg open:bg-red-500" />'],
        ["tsx", '<p className="transition-all open:max-h-40 open:bg-red-500" />', null],
        ["tsx", '<p className={cn("transition-all open:bg-red-500", on && "max-h-40")} />', null],
        ["tsx", '<p className={cn("transition-all open:bg-red-500", on && "opacity-0")} />', '<p className={cn("transition open:bg-red-500", on && "opacity-0")} />'],
        ["tsx", '<p className="transition-all open:bg-red-500" style={{ width: pct }} />', null],
        ["tsx", 'const b = cva("transition-all open:bg-red-500", { variants: { v: { a: "h-8" } } });', null],
        ["tsx", 'const b = cva("transition-all", { variants: { v: { a: "open:shadow-lg" } } });', null],
        ["tsx", '<p className="before:transition-all open:before:opacity-0 open:h-4" />', '<p className="before:transition open:before:opacity-0 open:h-4" />'],
        ["tsx", '<p className="transition-all open:bg-red-500 open:[&_svg]:h-4" />', '<p className="transition open:bg-red-500 open:[&_svg]:h-4" />'],
        // R14-tokens-18: the element inside the open tag of another keeps its own style, classes and transition.
        ["tsx", '<p className="transition-all open:bg-red-500" icon={<b style={{ width: pct }} />} />', '<p className="transition open:bg-red-500" icon={<b style={{ width: pct }} />} />'],
        ["tsx", '<p className="transition-all open:bg-red-500" icon={<b className={on && "h-4"} />} />', '<p className="transition open:bg-red-500" icon={<b className={on && "h-4"} />} />'],
        ["tsx", '<p icon={<b className={on && "h-4"} />} className={cn("transition-all open:bg-red-500", on && "opacity-0")} />', '<p icon={<b className={on && "h-4"} />} className={cn("transition open:bg-red-500", on && "opacity-0")} />'],
        ["tsx", '<p style={{ width: pct }} icon={<b className="transition-all open:bg-red-500" />} />', '<p style={{ width: pct }} icon={<b className="transition open:bg-red-500" />} />'],
        ["vue", `<template><p :class="{ 'max-h-40': on }" class="transition-all open:bg-red-500" /></template>`, null],
        ["svelte", '<p class="transition-all open:bg-red-500" class:h-40={on}></p>', null],
      ];
      for (const [ext, before, after] of keepCases) {
        const fp = join(keepDir, `case.${ext}`);
        writeFileSync(fp, `${before}\n`);
        const res = applyFloorFixes(fp, { dryRun: false, dsCss: false, rules: ["no-transition-all"] });
        assert.equal(readFileSync(fp, "utf8"), `${after || before}\n`, `R14-tokens-8 (${ext}): ${before}`);
        assert.equal(res.manualSkipped.length, after ? 0 : 1, `R14-tokens-8 (${ext}): ${before} -> ${JSON.stringify(res.manualSkipped)}`);
        rmSync(fp);
      }

      // R14-tokens-23: an outline removal that stays (its rule has a focus background) wins over an added :focus-visible rule.
      for (const css of [".b { outline: none; }\n.b:focus { outline: 0; background: #eee; }\n", ".b { outline: none; }\n@media print { .b:focus { outline: 0; background: #eee; } }\n"]) {
        const fp = join(keepDir, "twice.css");
        writeFileSync(fp, css);
        const [first, second] = [1, 2].map(() => applyFloorFixes(fp, { dryRun: false, dsCss: false }));
        assert.ok(second.patchesApplied === 0 && (second.afterFloor === 0 || second.manualSkipped.length > 0), `R14-tokens-23: ${css} -> ${readFileSync(fp, "utf8")}`);
        assert.ok(first.patchesApplied === 0 || first.afterFloor === 0, `R14-tokens-23: ${css}`);
        rmSync(fp);
      }

      // R14-tokens-20: a state rule in another stylesheet of the target counts too.
      for (const [other, manual] of [[".b.open { height: 9px; }", 1], [".b.open { rotate: 9deg; }", 0]]) {
        const twoDir = join(scratch, "r14-two");
        mkdirSync(join(twoDir, ".git"), { recursive: true });
        writeFileSync(join(twoDir, "a.css"), `${btn}\n`);
        writeFileSync(join(twoDir, "b.css"), `${other}\n`);
        const res = applyFloorFixes(twoDir, { dryRun: false, dsCss: false, rules: ["no-transition-all"] });
        assert.equal(res.manualSkipped.length, manual, `R14-tokens-20: ${other}`);
        if (!manual) assert.equal(readFileSync(join(twoDir, "a.css"), "utf8"), `${btnFixed(["rotate"])}\n`);
        rmSync(twoDir, { recursive: true });
      }

      // R14-tokens-18: the time to plan grows with the number of elements, not with its square.
      assertGrowth("R14-tokens-18", (n, attempt) => {
        const fp = join(keepDir, `rows${n}-${attempt}.tsx`);
        writeFileSync(fp, `const A${attempt} = () => (<div>\n${'<p className={cn("transition-all open:bg-red-500", on && "opacity-0")} />\n'.repeat(n)}</div>);\n`);
        return () => assert.equal(planFloorFixes(fp, { dsCss: false, rules: ["no-transition-all"] }).patchesPlanned, n);
      }, 400, 6400, 22); // measured: 10 to 14, and 35 to 38 with the quadratic plan

      // C-31 / #23-8: DSAF_MAX_FILE_BYTES does not conflict with locked: ["maxFileSize"] unset
      const r1LockMaxDir = join(scratch, "r1-lock-maxsize");
      mkdirSync(join(r1LockMaxDir, ".git"), { recursive: true });
      writeFileSync(join(r1LockMaxDir, "dsaf.config.json"), JSON.stringify({ locked: ["maxFileSize"] }));
      writeFileSync(join(r1LockMaxDir, "ok.css"), ".a { color: inherit; }\n");
      const r1LockCli = spawnSync(process.execPath, [fixCliPath, r1LockMaxDir, "--dry-run"], {
        encoding: "utf8",
        env: { ...process.env, DSAF_MAX_FILE_BYTES: "50000" },
      });
      assert.equal(r1LockCli.status, 0, `C-31: DSAF_MAX_FILE_BYTES must not fail locked unset maxFileSize: ${r1LockCli.stderr}`);

      // C-32 / #23-9: requestedRemaining does not double-count manual token skips
      const r1TokRem = join(scratch, "r1-tok-rem");
      mkdirSync(join(r1TokRem, ".git"), { recursive: true });
      writeFileSync(join(r1TokRem, "Inline.tsx"), 'export const C = () => <div style={{ color: "#1d4ed8" }} />;\n');
      const r1RemRes = applyFloorFixes(r1TokRem, { dryRun: false, dsCss: false, rules: ["hardcoded-color"] });
      assert.equal(r1RemRes.requestedRemaining, 1, "C-32: 1 unfixed hardcoded-color finding must report requestedRemaining=1");

      // C-33 / #23-10: --backup preserves restrictive source permissions
      if (process.platform !== "win32" && (typeof process.getuid !== "function" || process.getuid() !== 0)) {
        const r1BakMode = join(scratch, "r1-bak-mode");
        mkdirSync(join(r1BakMode, ".git"), { recursive: true });
        const fSecret = join(r1BakMode, "secret.css");
        writeFileSync(fSecret, ".s:focus-visible { outline: none; }\n");
        chmodSync(fSecret, 0o600);
        const r1BakRes = applyFloorFixes(r1BakMode, { dryRun: false, backup: true, dsCss: false });
        assert.equal(r1BakRes.backups.length, 1);
        assert.equal(statSync(r1BakRes.backups[0]).mode & 0o777, 0o600, "C-33: .dsaf.bak must preserve restrictive source mode 0o600");
      }

      // C2-03, C2-11, C2-12, C2-26 regressions
      {
        // C2-03: runCli supports central waivers for custom/* rules defined in dsaf.config.json
        const r2CustomWaiver = join(scratch, "r2-custom-waiver");
        mkdirSync(join(r2CustomWaiver, ".dsaf"), { recursive: true });
        writeFileSync(
          join(r2CustomWaiver, "dsaf.config.json"),
          JSON.stringify({ customRules: [{ id: "custom/no-ml", message: "Use margin-inline-start.", level: "warn", declaration: { property: "margin-left" } }] })
        );
        writeFileSync(
          join(r2CustomWaiver, ".dsaf/waivers.json"),
          JSON.stringify({ waivers: [{ rule: "custom/no-ml", files: ["app.css"], owner: "ui", reason: "Allowed in legacy stylesheet until migration" }] })
        );
        writeFileSync(join(r2CustomWaiver, "app.css"), ".a { margin-left: 8px; }\n");
        const c2CustomCli = spawnSync(process.execPath, [fixCliPath, r2CustomWaiver, "--dry-run", "--json"], { encoding: "utf8" });
        assert.equal(c2CustomCli.status, 0, `C2-03: CLI with custom/* waiver must exit 0: ${c2CustomCli.stderr}`);

        // C2-11: requestedRemaining counts all unfixed same-line token findings without collapsing
        const r2MultiTokCss = join(scratch, "r2-multi-tok-css");
        mkdirSync(join(r2MultiTokCss, ".git"), { recursive: true });
        writeFileSync(join(r2MultiTokCss, "a.css"), ".a { color: red; background-color: blue; }\n");
        const c2CssRem = applyFloorFixes(r2MultiTokCss, { dryRun: false, dsCss: false, rules: ["named-color"] });
        assert.equal(c2CssRem.manualSkipped.length, 2, "C2-11: expected 2 manual skips on same CSS line");
        assert.equal(c2CssRem.requestedRemaining, 2, "C2-11: requestedRemaining must count both same-line named-color findings");

        const r2MultiTokJsx = join(scratch, "r2-multi-tok-jsx");
        mkdirSync(join(r2MultiTokJsx, ".git"), { recursive: true });
        writeFileSync(join(r2MultiTokJsx, "Inline.tsx"), 'export const C = () => <div style={{ color: "#1d4ed8", borderColor: "#e11d48" }} />;\n');
        const c2JsxRem = applyFloorFixes(r2MultiTokJsx, {
          dryRun: false,
          dsCss: false,
          config: { rules: { "dsaf/hardcoded-color": "warn" } },
          rules: ["hardcoded-color"],
        });
        assert.equal(c2JsxRem.manualSkipped.length, 2, "C2-11: expected 2 manual skips on same JSX line");
        assert.equal(c2JsxRem.requestedRemaining, 2, "C2-11: requestedRemaining must count both same-line JSX hardcoded-color findings");

        const r2TokClean = join(scratch, "r2-tok-clean");
        mkdirSync(join(r2TokClean, ".git"), { recursive: true });
        writeFileSync(join(r2TokClean, "tokens.css"), ":root { --fg: #1d4ed8; --bd: #e11d48; }\n");
        writeFileSync(join(r2TokClean, "a.css"), ".a { color: #1d4ed8; border-color: #e11d48; }\n");
        const c2TokCleanRes = applyFloorFixes(r2TokClean, { dryRun: false, dsCss: false, rules: ["hardcoded-color"] });
        assert.equal(c2TokCleanRes.requestedRemaining, 0, "C2-11 clean control: fixed same-line tokens report requestedRemaining=0");

        // C2-12: protected/promoted-Floor DESIGN.md counts in beforeFloor, afterFloor, requestedRemaining, and CLI exit status
        const r2DmProt = join(scratch, "r2-dm-prot-floor");
        mkdirSync(join(r2DmProt, ".dsaf"), { recursive: true });
        writeFileSync(join(r2DmProt, "dsaf.config.json"), JSON.stringify({ rules: { "dsaf/design-md-section-order": "error" } }));
        writeFileSync(join(r2DmProt, ".dsaf/rules.json"), JSON.stringify({ protectedFiles: ["DESIGN.md"] }));
        writeFileSync(join(r2DmProt, "DESIGN.md"), "# Spec\n\n## Known Gaps\nPending.\n\n## Colors\n- **Canvas**: #ffffff\n- **Ink**: #111827\n\n");
        const c2DmCli = spawnSync(process.execPath, [fixCliPath, r2DmProt, "--apply", "--rule", "design-md-section-order", "--json"], { encoding: "utf8" });
        assert.equal(c2DmCli.status, 1, `C2-12: protected Floor DESIGN.md must exit 1: ${c2DmCli.stdout}\n${c2DmCli.stderr}`);
        const c2DmDoc = JSON.parse(c2DmCli.stdout);
        assert.equal(c2DmDoc.beforeFloor, 1, "C2-12: beforeFloor must include promoted Floor DESIGN.md finding");
        assert.equal(c2DmDoc.afterFloor, 1, "C2-12: afterFloor must include remaining protected Floor DESIGN.md finding");
        assert.equal(c2DmDoc.protectedSkipped.length, 1);

        const r2DmUnprot = join(scratch, "r2-dm-unprot-floor");
        mkdirSync(r2DmUnprot, { recursive: true });
        writeFileSync(join(r2DmUnprot, "dsaf.config.json"), JSON.stringify({ rules: { "dsaf/design-md-section-order": "error" } }));
        writeFileSync(join(r2DmUnprot, "DESIGN.md"), "# Spec\n\n## Known Gaps\nPending.\n\n## Colors\n- **Canvas**: #ffffff\n- **Ink**: #111827\n\n");
        const c2DmOkCli = spawnSync(process.execPath, [fixCliPath, r2DmUnprot, "--apply", "--rule", "design-md-section-order", "--json"], { encoding: "utf8" });
        assert.equal(c2DmOkCli.status, 0, `C2-12 clean control: fixed unprotected Floor DESIGN.md must exit 0: ${c2DmOkCli.stderr}`);
        const c2DmOkDoc = JSON.parse(c2DmOkCli.stdout);
        assert.equal(c2DmOkDoc.beforeFloor, 1);
        assert.equal(c2DmOkDoc.afterFloor, 0);

        // C2-26: parseArgs catch escapes ANSI/control sequences
        const badFlagRun = spawnSync(process.execPath, [fixCliPath, `--bad\x1b[31mflag`], { encoding: "utf8" });
        assert.equal(badFlagRun.status, 2);
        assert.equal(badFlagRun.stderr.includes("\x1b"), false, "C2-26: fix-floor parseArgs error must escape ANSI");
      }

      // C-35 / #23-12 & C-37 / #23-14: escCtl on CLI error messages & --ds-css flag-like rejection
      const escRuleRun = spawnSync(process.execPath, [fixCliPath, mixCli, "--rule", `bad\x1b[31mrule`], { encoding: "utf8" });
      assert.equal(escRuleRun.status, 2);
      assert.equal(escRuleRun.stderr.includes("\x1b"), false, "C-35: invalid --rule error must escape ANSI");
      const fixDsCssFlag = spawnSync(process.execPath, [fixCliPath, mixCli, "--ds-css=--json"], { encoding: "utf8" });
      assert.equal(fixDsCssFlag.status, 2, "C-37: --ds-css=--json must exit 2");
      assert.match(fixDsCssFlag.stderr, /looks like a CLI flag/i);
      const fixDsCssSpaceFlag = spawnSync(process.execPath, [fixCliPath, mixCli, "--ds-css", "--json"], { encoding: "utf8" });
      assert.equal(fixDsCssSpaceFlag.status, 2, "C-37: --ds-css --json must exit 2");

      // C3-04: scanTarget-only Floor-promoted findings (e.g. dsaf/named-color at "error") count in beforeFloor, filesWithFloor, afterFloor, and --apply exit status
      {
        const c304NoTok = join(scratch, "c3-04-named-floor-notok");
        mkdirSync(join(c304NoTok, ".git"), { recursive: true });
        const c304Cfg = { rules: { "dsaf/named-color": "error" } };
        writeFileSync(join(c304NoTok, "dsaf.config.json"), JSON.stringify(c304Cfg));
        writeFileSync(join(c304NoTok, "a.css"), ".a { color: red; }\n");
        const c304PlanNoTok = planFloorFixes(c304NoTok, { dsCss: false, config: c304Cfg });
        assert.equal(c304PlanNoTok.beforeFloor, 1, "C3-04: beforeFloor must include Floor-promoted dsaf/named-color without tokens");
        assert.equal(c304PlanNoTok.filesWithFloor, 1, "C3-04: filesWithFloor must include file with Floor-promoted dsaf/named-color");
        assert.equal(c304PlanNoTok.filesPlanned, 0);
        const c304CliNoTok = spawnSync(process.execPath, [fixCliPath, c304NoTok, "--apply", "--json"], { encoding: "utf8" });
        assert.equal(c304CliNoTok.status, 1, `C3-04: --apply must exit 1 when Floor-promoted dsaf/named-color remains: ${c304CliNoTok.stdout}`);
        const c304CliNoTokDoc = JSON.parse(c304CliNoTok.stdout);
        assert.equal(c304CliNoTokDoc.beforeFloor, 1);
        assert.equal(c304CliNoTokDoc.afterFloor, 1, "C3-04: afterFloor must include remaining Floor-promoted dsaf/named-color");

        const c304Tok = join(scratch, "c3-04-named-floor-tok");
        mkdirSync(join(c304Tok, ".git"), { recursive: true });
        writeFileSync(join(c304Tok, "dsaf.config.json"), JSON.stringify(c304Cfg));
        writeFileSync(join(c304Tok, "tokens.css"), ":root { --danger: #ff0000; }\n");
        writeFileSync(join(c304Tok, "a.css"), ".a { color: red; }\n");
        const c304PlanTok = planFloorFixes(c304Tok, { dsCss: false, config: c304Cfg });
        assert.equal(c304PlanTok.beforeFloor, 1, "C3-04: beforeFloor must include Floor-promoted dsaf/named-color when fixable");
        assert.equal(c304PlanTok.filesWithFloor, 1);
        assert.equal(c304PlanTok.filesPlanned, 1);
        const c304CliTok = spawnSync(process.execPath, [fixCliPath, c304Tok, "--apply", "--json"], { encoding: "utf8" });
        assert.equal(c304CliTok.status, 0, `C3-04 clean control: fixed Floor-promoted dsaf/named-color exits 0: ${c304CliTok.stdout}\n${c304CliTok.stderr}`);
        const c304CliTokDoc = JSON.parse(c304CliTok.stdout);
        assert.equal(c304CliTokDoc.beforeFloor, 1);
        assert.equal(c304CliTokDoc.afterFloor, 0);
        assert.match(readFileSync(join(c304Tok, "a.css"), "utf8"), /var\(--danger, red\)/);

        const c304Dedup = join(scratch, "c3-04-named-floor-dedup");
        mkdirSync(join(c304Dedup, ".git"), { recursive: true });
        const c304DedupCfg = { rules: { "dsaf/named-color": "error", "dsaf/hardcoded-color": "error" } };
        writeFileSync(join(c304Dedup, "dsaf.config.json"), JSON.stringify(c304DedupCfg));
        writeFileSync(join(c304Dedup, "tokens.css"), ":root { --danger: #ff0000; }\n");
        writeFileSync(join(c304Dedup, "a.css"), ".a { color: red; border-color: #123456; }\n");
        const c304DedupPlan = planFloorFixes(c304Dedup, { dsCss: false, config: c304DedupCfg });
        assert.equal(c304DedupPlan.beforeFloor, 2, "C3-04 dedup: checkTarget + scanTarget hardcoded-color must not double-count");
        assert.equal(c304DedupPlan.filesWithFloor, 1);
        const c304DedupApplied = applyFloorFixes(c304Dedup, { dryRun: false, dsCss: false, config: c304DedupCfg });
        assert.equal(c304DedupApplied.beforeFloor, 2);
        assert.equal(c304DedupApplied.afterFloor, 1, "C3-04 dedup: only unfixed #123456 remains after fixing red");
      }

      // C3-05: column-matched Tailwind dsaf/no-outline-none-naked does not mutate already-safe same-line siblings
      {
        const c305Dir = join(scratch, "c3-05-same-line-tw-outline");
        mkdirSync(join(c305Dir, ".git"), { recursive: true });
        writeFileSync(join(c305Dir, "styles.css"), ".custom-ring { @apply focus-visible:ring-2; }\n");
        writeFileSync(
          join(c305Dir, "App.tsx"),
          [
            'export const Row1 = () => <><button type="button" className="outline-none">bad</button><a href="/x" className="outline-none custom-ring">ok</a></>;',
            'export const Row2 = () => <><div className="focus-within:ring-2"><button type="button" className="outline-none">ok</button></div><button type="button" className="outline-none">bad2</button></>;',
            'export const Row3 = () => <><button type="button" className="group outline-none"><span className="group-focus-visible:ring-2">ok</span></button><button type="button" className="outline-none">bad3</button></>;',
            'export const Row4 = () => <><div><input type="checkbox" aria-label="agree" className="peer outline-none" /><span className="peer-focus-visible:ring-2">ok</span></div><button type="button" className="outline-none">bad4</button></>;',
            'export const Row5 = () => <><button type="button" className="outline-none">both1</button><button type="button" className="outline-none">both2</button></>;',
            "",
          ].join("\n")
        );
        const c305Plan = planFloorFixes(c305Dir, { dsCss: false });
        assert.equal(c305Plan.beforeFloor, 6, `C3-05: expected 6 Floor findings across 5 rows, got ${c305Plan.beforeFloor}`);
        assert.equal(c305Plan.patchesPlanned, 6, `C3-05: expected 6 patches (skipping 4 safe siblings), got ${c305Plan.patchesPlanned}`);
        const c305Applied = applyFloorFixes(c305Dir, { dryRun: false, dsCss: false });
        assert.equal(c305Applied.afterFloor, 0);
        const appAfter = readFileSync(join(c305Dir, "App.tsx"), "utf8").split("\n");
        assert.equal(
          appAfter[0],
          'export const Row1 = () => <><button type="button" className="outline-none focus-visible:ring-2 focus-visible:ring-offset-2">bad</button><a href="/x" className="outline-none custom-ring">ok</a></>;',
          "C3-05: companion-covered <a> on same line must not be mutated"
        );
        assert.equal(
          appAfter[1],
          'export const Row2 = () => <><div className="focus-within:ring-2"><button type="button" className="outline-none">ok</button></div><button type="button" className="outline-none focus-visible:ring-2 focus-visible:ring-offset-2">bad2</button></>;',
          "C3-05: focus-within-covered button on same line must not be mutated"
        );
        assert.equal(
          appAfter[2],
          'export const Row3 = () => <><button type="button" className="group outline-none"><span className="group-focus-visible:ring-2">ok</span></button><button type="button" className="outline-none focus-visible:ring-2 focus-visible:ring-offset-2">bad3</button></>;',
          "C3-05: group-focus-visible-covered button on same line must not be mutated"
        );
        assert.equal(
          appAfter[3],
          'export const Row4 = () => <><div><input type="checkbox" aria-label="agree" className="peer outline-none" /><span className="peer-focus-visible:ring-2">ok</span></div><button type="button" className="outline-none focus-visible:ring-2 focus-visible:ring-offset-2">bad4</button></>;',
          "C3-05: peer-focus-visible-covered input on same line must not be mutated"
        );
        assert.equal(
          appAfter[4],
          'export const Row5 = () => <><button type="button" className="outline-none focus-visible:ring-2 focus-visible:ring-offset-2">both1</button><button type="button" className="outline-none focus-visible:ring-2 focus-visible:ring-offset-2">both2</button></>;',
          "C3-05 clean control: two naked buttons on same line are both fixed"
        );
      }

      // C4-05: UTF-8 BOM-prefixed .dsaf/rules.json parses cleanly in findRulesContexts
      {
        const c405Dir = join(scratch, "c4-05-bom-rules");
        mkdirSync(join(c405Dir, ".git"), { recursive: true });
        mkdirSync(join(c405Dir, ".dsaf"), { recursive: true });
        writeFileSync(join(c405Dir, ".dsaf/rules.json"), `\uFEFF${JSON.stringify({ protectedFiles: ["protected.css"] })}`);
        writeFileSync(join(c405Dir, "protected.css"), ".p:focus-visible { outline: none; }\n");
        writeFileSync(join(c405Dir, "app.css"), ".a:focus-visible { outline: none; }\n");
        const c405Plan = planFloorFixes(c405Dir, { dsCss: false });
        assert.equal(c405Plan.protectedSkipped.length, 1, "C4-05: BOM .dsaf/rules.json must protect protected.css");
        assert.equal(c405Plan.filesPlanned, 1, "C4-05: BOM .dsaf/rules.json must allow planning app.css");
        const c405Applied = applyFloorFixes(c405Dir, { dryRun: false, dsCss: false });
        assert.equal(c405Applied.filesModified, 1);
        assert.equal(readFileSync(join(c405Dir, "protected.css"), "utf8"), ".p:focus-visible { outline: none; }\n");
        writeFileSync(join(c405Dir, ".dsaf/rules.json"), "\uFEFF{broken");
        assert.throws(() => planFloorFixes(c405Dir, { dsCss: false }), /Invalid JSON/, "C4-05 control: malformed BOM rules.json must still error");
      }

      // C5-03: fix-floor CLI merges ancestor/local customRules into loadWaivers under sub-package targeting and --config
      {
        const fixCli = fileURLToPath(FIX_MODULE_URL);
        const c503Mono = join(scratch, "c503-mono");
        const c503Sub = join(c503Mono, "packages/web");
        mkdirSync(join(c503Mono, ".git"), { recursive: true });
        mkdirSync(join(c503Mono, ".dsaf"), { recursive: true });
        mkdirSync(c503Sub, { recursive: true });
        writeFileSync(
          join(c503Mono, "dsaf.config.json"),
          JSON.stringify({ customRules: [{ id: "custom/no-ml", level: "warn", declaration: { property: "margin-left" }, message: "No ml" }] })
        );
        writeFileSync(join(c503Sub, "dsaf.config.json"), JSON.stringify({ ignores: ["x.css"] }));
        writeFileSync(join(c503Mono, "alt.config.json"), JSON.stringify({ ignores: ["x.css"] }));
        writeFileSync(
          join(c503Mono, ".dsaf/waivers.json"),
          JSON.stringify({ waivers: [{ rule: "custom/no-ml", files: ["packages/web/**"], owner: "ui", reason: "Legacy margin-left waiver in web package" }] })
        );
        writeFileSync(join(c503Sub, "app.css"), ".a { margin-left: 4px; }\n");

        const subCli = spawnSync(process.execPath, [fixCli, c503Sub, "--dry-run", "--json"], { encoding: "utf8" });
        assert.equal(subCli.status, 0, `C5-03: sub-package target must inherit root customRules for waivers: ${subCli.stderr}`);
        const cfgCli = spawnSync(process.execPath, [fixCli, c503Mono, "--config", join(c503Mono, "alt.config.json"), "--dry-run", "--json"], { encoding: "utf8" });
        assert.equal(cfgCli.status, 0, `C5-03: --config without customRules must inherit local/root customRules for waivers: ${cfgCli.stderr}`);

        const c503NoGit = join(scratch, "c503-nogit");
        mkdirSync(join(c503NoGit, ".dsaf"), { recursive: true });
        writeFileSync(
          join(c503NoGit, "dsaf.config.json"),
          JSON.stringify({ customRules: [{ id: "custom/no-ml", level: "warn", declaration: { property: "margin-left" }, message: "No ml" }] })
        );
        writeFileSync(join(c503NoGit, "alt.config.json"), JSON.stringify({ ignores: ["x.css"] }));
        writeFileSync(
          join(c503NoGit, ".dsaf/waivers.json"),
          JSON.stringify({ waivers: [{ rule: "custom/no-ml", files: ["app.css"], owner: "ui", reason: "Non-git local config custom rule waiver" }] })
        );
        writeFileSync(join(c503NoGit, "app.css"), ".a { margin-left: 4px; }\n");
        const noGitCfgCli = spawnSync(process.execPath, [fixCli, c503NoGit, "--config", join(c503NoGit, "alt.config.json"), "--dry-run", "--json"], { encoding: "utf8" });
        assert.equal(noGitCfgCli.status, 0, `C5-03: non-git --config must merge local dsaf.config.json customRules: ${noGitCfgCli.stderr}`);

        writeFileSync(
          join(c503Mono, ".dsaf/waivers.json"),
          JSON.stringify({ waivers: [{ rule: "custom/unknown-c503", files: ["packages/web/**"], owner: "ui", reason: "Unknown custom rule control" }] })
        );
        const badWaiverCli = spawnSync(process.execPath, [fixCli, c503Sub, "--dry-run", "--json"], { encoding: "utf8" });
        assert.equal(badWaiverCli.status, 2, "C5-03 control: unknown rule id in waivers.json still exits 2");
      }

      // C5-04: evaluateDesignMdOrderState canonicalizes dmCfgDir and dmAbs before matching config.ignores
      {
        const fixCli = fileURLToPath(FIX_MODULE_URL);
        const c504Real = join(scratch, "c504-real");
        const c504Sym = join(scratch, "c504-sym");
        mkdirSync(c504Real, { recursive: true });
        const outOfOrderDm = [
          "# Spec",
          "",
          "## Known Gaps",
          "Pending dark tokens.",
          "",
          "## Colors",
          "- **Canvas**: #ffffff",
          "- **Ink**: #111827",
          "",
        ].join("\n");
        writeFileSync(join(c504Real, "DESIGN.md"), outOfOrderDm);
        writeFileSync(join(c504Real, "dsaf.config.json"), JSON.stringify({ ignores: ["DESIGN.md"] }));
        let c504SymOk = true;
        try {
          symlinkSync(c504Real, c504Sym, dirSymType);
        } catch (err) {
          if (isWinSymPerm(err)) c504SymOk = false;
          else throw err;
        }
        if (c504SymOk) {
          const c504RealCanon = realpathSync(c504Real);
          const ignRun = spawnSync(
            process.execPath,
            [fixCli, c504Sym, "--config", join(c504RealCanon, "dsaf.config.json"), "--rule", "design-md-section-order", "--dry-run", "--json"],
            { encoding: "utf8" }
          );
          assert.equal(ignRun.status, 0, ignRun.stderr);
          assert.equal(JSON.parse(ignRun.stdout).filesPlanned, 0, "C5-04: ignores:['DESIGN.md'] must apply across symlinked root and canonical config");

          writeFileSync(join(c504Real, "dsaf.config.json"), JSON.stringify({ ignores: ["OTHER.md"] }));
          const ctlRun = spawnSync(
            process.execPath,
            [fixCli, c504Sym, "--config", join(c504RealCanon, "dsaf.config.json"), "--rule", "design-md-section-order", "--dry-run", "--json"],
            { encoding: "utf8" }
          );
          assert.equal(ctlRun.status, 0, ctlRun.stderr);
          assert.equal(JSON.parse(ctlRun.stdout).filesPlanned, 1, "C5-04 clean control: non-matching ignores still plans DESIGN.md");
        }
      }

      // C5-16: applyFloorFixes preserves leading UTF-8 BOM on rewritten DESIGN.md
      {
        const c516Dir = join(scratch, "c516-dm-bom");
        mkdirSync(c516Dir, { recursive: true });
        const dmContent = [
          "# Spec",
          "",
          "## Known Gaps",
          "Pending dark tokens.",
          "",
          "## Colors",
          "- **Canvas**: #ffffff",
          "- **Ink**: #111827",
          "",
        ].join("\n");
        const dmPath = join(c516Dir, "DESIGN.md");
        writeFileSync(dmPath, `\uFEFF${dmContent}`, "utf8");
        const c516Applied = applyFloorFixes(c516Dir, { rules: ["design-md-section-order"], dryRun: false, dsCss: false });
        assert.equal(c516Applied.filesModified, 1);
        assert.equal(c516Applied.afterFloor, 0);
        const afterBom = readFileSync(dmPath, "utf8");
        assert.equal(afterBom.startsWith("\uFEFF"), true, "C5-16: rewritten BOM DESIGN.md must preserve leading \\uFEFF");
        assert.ok(afterBom.indexOf("## Colors") < afterBom.indexOf("## Known Gaps"));

        const c516NoBomDir = join(scratch, "c516-dm-nobom");
        mkdirSync(c516NoBomDir, { recursive: true });
        const dmNoBomPath = join(c516NoBomDir, "DESIGN.md");
        writeFileSync(dmNoBomPath, dmContent, "utf8");
        applyFloorFixes(c516NoBomDir, { rules: ["design-md-section-order"], dryRun: false, dsCss: false });
        assert.equal(readFileSync(dmNoBomPath, "utf8").startsWith("\uFEFF"), false, "C5-16 clean control: non-BOM DESIGN.md remains without \\uFEFF");
      }

      // C6-01: UTF-16LE/BE, non-UTF-8, and binary DESIGN.md must never be overwritten with mojibake
      {
        const dmBadOrder = [
          "# Spec",
          "",
          "## Known Gaps",
          "Pending dark tokens.",
          "",
          "## Colors",
          "- **Canvas**: #ffffff",
          "- **Ink**: #111827",
          "",
        ].join("\n");

        const dmLeDir = join(scratch, "c601-dm-u16le");
        mkdirSync(dmLeDir, { recursive: true });
        const dmLePath = join(dmLeDir, "DESIGN.md");
        const dmLeRaw = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(dmBadOrder, "utf16le")]);
        writeFileSync(dmLePath, dmLeRaw);
        const dmLeRes = applyFloorFixes(dmLeDir, { rules: ["design-md-section-order"], dryRun: false, dsCss: false });
        assert.equal(dmLeRes.filesModified, 0, "C6-01: UTF-16LE DESIGN.md must not be rewritten");
        assert.equal(dmLeRes.manualSkipped.some((m) => m.file === "DESIGN.md" && /UTF-16/i.test(m.reason)), true, "C6-01: UTF-16LE DESIGN.md must record manualSkipped");
        assert.equal(Buffer.compare(readFileSync(dmLePath), dmLeRaw), 0, "C6-01: UTF-16LE DESIGN.md bytes must stay identical");

        const dmBeDir = join(scratch, "c601-dm-u16be");
        mkdirSync(dmBeDir, { recursive: true });
        const dmBePath = join(dmBeDir, "DESIGN.md");
        const dmBeRaw = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(dmBadOrder, "utf16le").swap16()]);
        writeFileSync(dmBePath, dmBeRaw);
        const dmBeRes = applyFloorFixes(dmBeDir, { rules: ["design-md-section-order"], dryRun: false, dsCss: false });
        assert.equal(dmBeRes.filesModified, 0, "C6-01: UTF-16BE DESIGN.md must not be rewritten");
        assert.equal(dmBeRes.manualSkipped.some((m) => m.file === "DESIGN.md" && /UTF-16/i.test(m.reason)), true, "C6-01: UTF-16BE DESIGN.md must record manualSkipped");
        assert.equal(Buffer.compare(readFileSync(dmBePath), dmBeRaw), 0, "C6-01: UTF-16BE DESIGN.md bytes must stay identical");

        const dmLatDir = join(scratch, "c601-dm-nonutf8");
        mkdirSync(dmLatDir, { recursive: true });
        const dmLatPath = join(dmLatDir, "DESIGN.md");
        const dmLatRaw = Buffer.concat([Buffer.from("# Spec ", "utf8"), Buffer.from([0xe9]), Buffer.from(`\n${dmBadOrder}`, "utf8")]);
        writeFileSync(dmLatPath, dmLatRaw);
        const dmLatRes = applyFloorFixes(dmLatDir, { rules: ["design-md-section-order"], dryRun: false, dsCss: false });
        assert.equal(dmLatRes.filesModified, 0, "C6-01: non-UTF-8 DESIGN.md must not be rewritten");
        assert.equal(dmLatRes.manualSkipped.some((m) => m.file === "DESIGN.md" && /non-UTF-8/i.test(m.reason)), true, "C6-01: non-UTF-8 DESIGN.md must record manualSkipped");
        assert.equal(Buffer.compare(readFileSync(dmLatPath), dmLatRaw), 0, "C6-01: non-UTF-8 DESIGN.md bytes must stay identical");

        const dmBinDir = join(scratch, "c601-dm-binary");
        mkdirSync(dmBinDir, { recursive: true });
        const dmBinPath = join(dmBinDir, "DESIGN.md");
        const dmBinRaw = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]);
        writeFileSync(dmBinPath, dmBinRaw);
        const dmBinRes = applyFloorFixes(dmBinDir, { rules: ["design-md-section-order"], dryRun: false, dsCss: false });
        assert.equal(dmBinRes.filesModified, 0, "C6-01: binary DESIGN.md must not be rewritten");
        assert.equal(dmBinRes.manualSkipped.some((m) => m.file === "DESIGN.md" && /binary/i.test(m.reason)), true, "C6-01: binary DESIGN.md must record manualSkipped");
        assert.equal(Buffer.compare(readFileSync(dmBinPath), dmBinRaw), 0, "C6-01: binary DESIGN.md bytes must stay identical");

        const dmCleanDir = join(scratch, "c601-dm-utf8-control");
        mkdirSync(dmCleanDir, { recursive: true });
        writeFileSync(join(dmCleanDir, "DESIGN.md"), dmBadOrder, "utf8");
        const dmCleanRes = applyFloorFixes(dmCleanDir, { rules: ["design-md-section-order"], dryRun: false, dsCss: false });
        assert.equal(dmCleanRes.filesModified, 1, "C6-01 clean control: UTF-8 DESIGN.md still fixes");
        assert.equal(dmCleanRes.afterFloor, 0);
      }

      // C7-06, C7-13, L3: programmatic config/waivers auto-loading (respecting explicit null), 5MB DESIGN.md cap,
      // binary/unreadable DESIGN.md suppression under warn/off, and case-safe isWithinRootDir
      {
        const dmBadOrder7 = [
          "# Spec",
          "",
          "## Known Gaps",
          "Pending dark tokens.",
          "",
          "## Colors",
          "- **Canvas**: #ffffff",
          "- **Ink**: #111827",
          "",
        ].join("\n");

        // C7-06 (config auto-load + explicit config: null)
        const c706CfgDir = join(scratch, "c706-auto-cfg");
        mkdirSync(c706CfgDir, { recursive: true });
        writeFileSync(join(c706CfgDir, "DESIGN.md"), dmBadOrder7, "utf8");
        writeFileSync(
          join(c706CfgDir, "dsaf.config.json"),
          JSON.stringify({ rules: { "dsaf/design-md-section-order": "warn" } })
        );
        const autoWarnPlan = planFloorFixes(c706CfgDir, { dsCss: false });
        assert.equal(autoWarnPlan.filesPlanned, 0, "C7-06: programmatic planFloorFixes must auto-load dsaf.config.json warn demotion");
        const autoWarnApply = applyFloorFixes(c706CfgDir, { dryRun: false, dsCss: false });
        assert.equal(autoWarnApply.filesModified, 0, "C7-06: programmatic applyFloorFixes must respect auto-loaded dsaf.config.json");
        const explicitNullCfgPlan = planFloorFixes(c706CfgDir, { dsCss: false, config: null });
        assert.equal(explicitNullCfgPlan.filesPlanned, 1, "C7-06 control: explicit config: null must skip auto-loading dsaf.config.json");

        writeFileSync(
          join(c706CfgDir, "dsaf.config.json"),
          JSON.stringify({ rules: { "dsaf/design-md-section-order": "off" } })
        );
        assert.equal(planFloorFixes(c706CfgDir, { dsCss: false }).filesPlanned, 0, "C7-06: auto-loaded off rule skips DESIGN.md");

        // C7-06 (waivers auto-load with collectWaiverCustomRules + explicit waivers: null)
        const c706WDir = join(scratch, "c706-auto-waivers");
        mkdirSync(join(c706WDir, ".dsaf"), { recursive: true });
        writeFileSync(join(c706WDir, "DESIGN.md"), dmBadOrder7, "utf8");
        writeFileSync(
          join(c706WDir, "dsaf.config.json"),
          JSON.stringify({
            customRules: [{ id: "custom/no-ml", level: "warn", declaration: { property: "margin-left" }, message: "No ml" }],
          })
        );
        writeFileSync(
          join(c706WDir, ".dsaf/waivers.json"),
          JSON.stringify({
            waivers: [
              {
                rule: "dsaf/design-md-section-order",
                files: ["DESIGN.md"],
                owner: "docs-team",
                reason: "Intentional narrative section order for C7-06 programmatic auto-load test",
              },
              {
                rule: "custom/no-ml",
                files: ["src/a.css"],
                owner: "ui-team",
                reason: "Legacy custom rule waiver validated via collectWaiverCustomRules",
              },
            ],
          })
        );
        writeFileSync(join(c706WDir, "src.css"), ".ok { color: inherit; }\n");
        const autoWaivedPlan = planFloorFixes(c706WDir, { dsCss: false });
        assert.equal(autoWaivedPlan.filesPlanned, 0, "C7-06: programmatic planFloorFixes must auto-load waivers & collectWaiverCustomRules");
        const autoWaivedApply = applyFloorFixes(c706WDir, { dryRun: false, dsCss: false });
        assert.equal(autoWaivedApply.filesModified, 0, "C7-06: programmatic applyFloorFixes must respect auto-loaded waivers");
        const explicitNullWaiverPlan = planFloorFixes(c706WDir, { dsCss: false, waivers: null });
        assert.equal(explicitNullWaiverPlan.filesPlanned, 1, "C7-06 control: explicit waivers: null must skip auto-loading waivers");

        // C7-13: >5 MB DESIGN.md reports oversized (manualSkipped) instead of silent catch {}
        const c713HugeDir = join(scratch, "c713-huge-dm");
        mkdirSync(c713HugeDir, { recursive: true });
        writeFileSync(join(c713HugeDir, "DESIGN.md"), `# Huge\n${"x".repeat(5_100_000)}\n`, "utf8");
        const c713HugePlan = planFloorFixes(c713HugeDir, { dsCss: false });
        assert.equal(c713HugePlan.filesPlanned, 0);
        assert.equal(
          c713HugePlan.manualSkipped.some((m) => m.file === "DESIGN.md" && m.ruleId === "size" && /5000000/.test(m.reason)),
          true,
          `C7-13: >5 MB DESIGN.md must report oversized manualSkipped with 5000000 cap, got ${JSON.stringify(c713HugePlan.manualSkipped)}`
        );

        // C7-13: suppress manualSkipped for binary/unreadable DESIGN.md when dsaf/design-md-section-order is "warn" or "off"
        const c713BinDir = join(scratch, "c713-bin-dm");
        mkdirSync(c713BinDir, { recursive: true });
        writeFileSync(join(c713BinDir, "DESIGN.md"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]));
        const binWarnPlan = planFloorFixes(c713BinDir, {
          dsCss: false,
          config: { rules: { "dsaf/design-md-section-order": "warn" } },
        });
        assert.equal(binWarnPlan.manualSkipped.length, 0, "C7-13: binary DESIGN.md under warn rule must suppress manualSkipped");
        const binOffPlan = planFloorFixes(c713BinDir, {
          dsCss: false,
          config: { rules: { "dsaf/design-md-section-order": "off" } },
        });
        assert.equal(binOffPlan.manualSkipped.length, 0, "C7-13: binary DESIGN.md under off rule must suppress manualSkipped");
        const binDefaultPlan = planFloorFixes(c713BinDir, { dsCss: false });
        assert.equal(
          binDefaultPlan.manualSkipped.some((m) => m.file === "DESIGN.md" && /binary/i.test(m.reason)),
          true,
          "C7-13 clean control: binary DESIGN.md with active rule still reports manualSkipped"
        );

        // C8-11: lowercase design.md preserves exact directory entry casing in report and .dsaf.bak on macOS/Windows & Linux
        {
          const c811Dir = join(scratch, "c811-lower-dm");
          mkdirSync(c811Dir, { recursive: true });
          const c811BadOrder = [
            "# Spec",
            "",
            "## Known Gaps",
            "Pending dark tokens.",
            "",
            "## Colors",
            "- **Canvas**: #ffffff",
            "- **Ink**: #111827",
            "",
          ].join("\n");
          writeFileSync(join(c811Dir, "design.md"), c811BadOrder, "utf8");
          const c811Plan = planFloorFixes(c811Dir, { dsCss: false });
          assert.equal(c811Plan.filesPlanned, 1);
          assert.equal(c811Plan.files[0].rel, "design.md", "C8-11: lowercase design.md must report rel === 'design.md'");
          const c811Apply = applyFloorFixes(c811Dir, { dryRun: false, backup: true, dsCss: false });
          assert.equal(c811Apply.filesModified, 1);
          assert.equal(c811Apply.files[0].file, "design.md", "C8-11: modified file must preserve lowercase 'design.md'");
          assert.equal(c811Apply.backups[0].endsWith("design.md.dsaf.bak"), true, `C8-11: backup path must end with design.md.dsaf.bak, got ${c811Apply.backups[0]}`);
          const c811Entries = readdirSync(c811Dir);
          assert.equal(c811Entries.includes("design.md.dsaf.bak"), true, `C8-11: backup must preserve lowercase design.md.dsaf.bak, got ${JSON.stringify(c811Entries)}`);
          assert.equal(c811Entries.includes("DESIGN.md.dsaf.bak"), false, "C8-11: backup must not uppercase to DESIGN.md.dsaf.bak");
        }

        // L3: isWithinRootDir folds case on darwin/win32 when falling back to resolve()
        const l3RootRaw = join(scratch, "L3CaseRoot");
        mkdirSync(l3RootRaw, { recursive: true });
        const l3Root = realpathSync(l3RootRaw);
        const l3MissingChild = join(l3Root.toLowerCase(), "missing-sub", "file.css");
        const l3GhostRoot = join(scratch, "L3GhostRoot");
        const l3GhostChild = join(l3GhostRoot.toLowerCase(), "missing-sub", "file.css");
        const expectedCaseContain = process.platform === "darwin" || process.platform === "win32";
        assert.equal(
          isWithinRootDir(l3Root, l3MissingChild),
          expectedCaseContain,
          "L3: isWithinRootDir must fold case on darwin/win32 resolve fallback for canonical root"
        );
        assert.equal(
          isWithinRootDir(l3GhostRoot, l3GhostChild),
          expectedCaseContain,
          "L3: isWithinRootDir must fold case on darwin/win32 when both paths fall back to resolve()"
        );
        const l3SymRoot = join(scratch, "L3SymRoot");
        if (trySymlink(l3Root, l3SymRoot, "dir")) {
          assert.equal(
            isWithinRootDir(l3Root, join(l3SymRoot, "missing-sub", "file.css")),
            true,
            "S8-05: isWithinRootDir must resolve missing child under symlinked/junctioned root"
          );
          assert.equal(
            isWithinRootDir(l3SymRoot, join(l3Root, "missing-sub", "file.css")),
            true,
            "S8-05: isWithinRootDir must accept canonical child against symlinked/junctioned root"
          );
          assert.equal(
            isWithinRootDir(l3SymRoot, join(scratch, "L3OutsideMissing", "file.css")),
            false,
            "S8-05 control: missing child outside symlinked root remains rejected"
          );
        }
        const l3RelSymRoot = join(scratch, "L3RelSymRoot");
        if (trySymlink("L3CaseRoot", l3RelSymRoot, "dir")) {
          assert.equal(
            isWithinRootDir(l3Root, join(l3RelSymRoot, "missing-sub", "file.css")),
            true,
            "S8-05/C8-09: relative dir link/junction resolves missing child cleanly"
          );
        }
        assert.equal(isWithinRootDir(l3Root, join(l3Root, "..", "outside.css")), false, "L3 control: parent escape still rejected");
      }

      // C9-13: UTF-16LE/BE BOM .dsaf/rules.json works in planFloorFixes identically to checkTarget; binary rejects
      {
        const toLe = (s) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, "utf16le")]);
        const toBe = (s) => Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(s, "utf16le").swap16()]);
        for (const [label, encFn] of [["utf16le", toLe], ["utf16be", toBe]]) {
          const c913Dir = join(scratch, `c9-13-${label}`);
          mkdirSync(join(c913Dir, ".git"), { recursive: true });
          mkdirSync(join(c913Dir, ".dsaf"), { recursive: true });
          writeFileSync(
            join(c913Dir, ".dsaf/rules.json"),
            encFn(JSON.stringify({ rtl: true, protectedFiles: ["protected.css"] }))
          );
          writeFileSync(join(c913Dir, "protected.css"), ".p:focus-visible { outline: none; }\n", "utf8");
          writeFileSync(join(c913Dir, "app.css"), ".a:focus-visible { outline: none; margin-left: 4px; }\n", "utf8");
          const checkRes = checkTarget(c913Dir, { tier: "all" });
          assert.equal(
            checkRes.active.some((f) => f.ruleId === "dsaf/no-physical-properties"),
            true,
            `C9-13 (${label}): checkTarget reads rtl:true from BOM rules.json`
          );
          const c913Plan = planFloorFixes(c913Dir, { dsCss: false });
          assert.equal(c913Plan.protectedSkipped.length, 1, `C9-13 (${label}): planFloorFixes must protect protected.css`);
          assert.equal(c913Plan.filesPlanned, 1, `C9-13 (${label}): planFloorFixes must plan app.css`);
          const c913Applied = applyFloorFixes(c913Dir, { dryRun: false, dsCss: false });
          assert.equal(c913Applied.filesModified, 1);
          assert.equal(readFileSync(join(c913Dir, "protected.css"), "utf8"), ".p:focus-visible { outline: none; }\n");
        }
        const c913BinDir = join(scratch, "c9-13-binary");
        mkdirSync(join(c913BinDir, ".git"), { recursive: true });
        mkdirSync(join(c913BinDir, ".dsaf"), { recursive: true });
        writeFileSync(join(c913BinDir, ".dsaf/rules.json"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]));
        writeFileSync(join(c913BinDir, "app.css"), ".a:focus-visible { outline: none; }\n", "utf8");
        assert.throws(
          () => planFloorFixes(c913BinDir, { dsCss: false }),
          /Invalid JSON[\s\S]*binary/i,
          "C9-13 control: binary .dsaf/rules.json must throw invalid JSON/binary error"
        );
      }

      // C9-16: explicit file target DESIGN.md when disk holds design.md on darwin/win32 uses real disk casing
      {
        const c916BadOrder = [
          "# Spec",
          "",
          "## Known Gaps",
          "Pending dark tokens.",
          "",
          "## Colors",
          "- **Canvas**: #ffffff",
          "- **Ink**: #111827",
          "",
        ].join("\n");
        const c916CleanDir = join(scratch, "c9-16-clean");
        mkdirSync(c916CleanDir, { recursive: true });
        writeFileSync(join(c916CleanDir, "design.md"), c916BadOrder, "utf8");
        const c916CleanApply = applyFloorFixes(join(c916CleanDir, "design.md"), { dryRun: false, backup: true, dsCss: false });
        assert.equal(c916CleanApply.files[0].file, "design.md", "C9-16 clean control: exact casing preserves design.md");
        assert.equal(readdirSync(c916CleanDir).includes("design.md.dsaf.bak"), true);

        if (process.platform === "darwin" || process.platform === "win32") {
          const c916Dir = join(scratch, "c9-16-case-target");
          mkdirSync(c916Dir, { recursive: true });
          writeFileSync(join(c916Dir, "design.md"), c916BadOrder, "utf8");
          const explicitUpperTarget = join(c916Dir, "DESIGN.md");
          const c916Plan = planFloorFixes(explicitUpperTarget, { dsCss: false });
          assert.equal(c916Plan.filesPlanned, 1);
          assert.equal(c916Plan.files[0].rel, "design.md", "C9-16: planFloorFixes must report real disk casing 'design.md'");
          const c916Apply = applyFloorFixes(explicitUpperTarget, { dryRun: false, backup: true, dsCss: false });
          assert.equal(c916Apply.filesModified, 1);
          assert.equal(c916Apply.files[0].file, "design.md", "C9-16: applyFloorFixes must report real disk casing 'design.md'");
          assert.equal(c916Apply.backups[0].endsWith("design.md.dsaf.bak"), true, `C9-16: backup must end with design.md.dsaf.bak, got ${c916Apply.backups[0]}`);
          const c916Entries = readdirSync(c916Dir);
          assert.equal(c916Entries.includes("design.md.dsaf.bak"), true, `C9-16: disk must contain design.md.dsaf.bak, got ${JSON.stringify(c916Entries)}`);
          assert.equal(c916Entries.includes("DESIGN.md.dsaf.bak"), false, "C9-16: disk must not contain DESIGN.md.dsaf.bak");
        }
      }

      // C9-17: hasSymlinkSegmentWithinRoot folds absRoot/absCand case on darwin/win32 while preserving segments
      {
        const c917Raw = join(scratch, "C917CaseRoot");
        mkdirSync(join(c917Raw, "SubDir"), { recursive: true });
        const c917Root = realpathSync(c917Raw);
        const c917RealCss = join(c917Root, "SubDir", "Real.css");
        writeFileSync(c917RealCss, ".a:focus-visible { outline: none; }\n", "utf8");
        const c917Out = join(scratch, "c917-outside.css");
        writeFileSync(c917Out, ".b:focus-visible { outline: none; }\n", "utf8");
        const c917SymCss = join(c917Root, "SubDir", "SymFile.css");
        if (trySymlink(c917Out, c917SymCss, "file")) {
          const expectedSym = process.platform === "darwin" || process.platform === "win32";
          assert.equal(
            hasSymlinkSegmentWithinRoot(c917Root, join(c917Root.toLowerCase(), "SubDir", "SymFile.css")),
            expectedSym,
            "C9-17: hasSymlinkSegmentWithinRoot must fold case on darwin/win32 when root/candidate casing differs"
          );
          assert.equal(
            hasSymlinkSegmentWithinRoot(c917Root.toLowerCase(), join(c917Root, "SubDir", "SymFile.css")),
            expectedSym,
            "C9-17: hasSymlinkSegmentWithinRoot must fold lowercased root vs actual candidate on darwin/win32"
          );
          assert.equal(
            hasSymlinkSegmentWithinRoot(c917Root, join(c917Root.toLowerCase(), "SubDir", "Real.css")),
            false,
            "C9-17 clean control: case-mismatched regular file without symlink segments returns false"
          );
        }
      }

      // C10-14: single-file UI target BUTTON.CSS when disk holds button.css on darwin/win32 canonicalizes leaf casing
      {
        const c1014CleanDir = join(scratch, "c10-14-clean");
        mkdirSync(c1014CleanDir, { recursive: true });
        writeFileSync(join(c1014CleanDir, "button.css"), ".btn:focus { outline: none; }\n", "utf8");
        const c1014CleanApply = applyFloorFixes(join(c1014CleanDir, "button.css"), { dryRun: false, backup: true, dsCss: false });
        assert.equal(c1014CleanApply.filesModified, 1);
        assert.equal(c1014CleanApply.afterFloor, 0);
        assert.equal(c1014CleanApply.files[0].file, "button.css", "C10-14 clean control: exact casing preserves button.css");
        assert.equal(c1014CleanApply.backups[0].endsWith("button.css.dsaf.bak"), true);
        assert.equal(readdirSync(c1014CleanDir).includes("button.css.dsaf.bak"), true);

        if (process.platform === "darwin" || process.platform === "win32") {
          const c1014Dir = join(scratch, "c10-14-case-css");
          mkdirSync(c1014Dir, { recursive: true });
          writeFileSync(join(c1014Dir, "button.css"), ".btn:focus { outline: none; }\n", "utf8");
          const upperBtnTarget = join(c1014Dir, "BUTTON.CSS");
          const c1014Plan = planFloorFixes(upperBtnTarget, { dsCss: false });
          assert.equal(c1014Plan.filesPlanned, 1);
          assert.equal(c1014Plan.files[0].rel, "button.css", "C10-14: planFloorFixes must report real disk casing 'button.css'");
          const c1014Apply = applyFloorFixes(upperBtnTarget, { dryRun: false, backup: true, dsCss: false });
          assert.equal(c1014Apply.filesModified, 1);
          assert.equal(c1014Apply.afterFloor, 0);
          assert.equal(c1014Apply.files[0].file, "button.css", "C10-14: applyFloorFixes must report real disk casing 'button.css'");
          assert.equal(c1014Apply.backups[0].endsWith("button.css.dsaf.bak"), true, `C10-14: backup must end with button.css.dsaf.bak, got ${c1014Apply.backups[0]}`);
          const c1014Entries = readdirSync(c1014Dir);
          assert.equal(c1014Entries.includes("button.css.dsaf.bak"), true, `C10-14: disk must contain button.css.dsaf.bak, got ${JSON.stringify(c1014Entries)}`);
          assert.equal(c1014Entries.includes("BUTTON.CSS.dsaf.bak"), false, "C10-14: disk must not contain BUTTON.CSS.dsaf.bak");

          writeFileSync(join(c1014Dir, "card.css"), ".card { outline: none !important; }\n", "utf8");
          const c1014SkipPlan = planFloorFixes(join(c1014Dir, "CARD.CSS"), { dsCss: false });
          assert.equal(c1014SkipPlan.manualSkipped[0]?.file, "card.css", "C10-14: manualSkipped must also preserve real disk casing 'card.css'");
        }
      }

      // C12-03: O(B) precomputed persistentOverrideSet & selector-indexed getSynthOverrideChecker gating in buildFocusReplacementEdits
      {
        const c1203Dir = join(scratch, "c12-03-perf");
        mkdirSync(c1203Dir, { recursive: true });
        const mkFocusBlocks = (n) =>
          Array.from({ length: n }, (_, i) => `.c1203-b${i}:focus { color: red; outline: none; }`).join("\n") + "\n";
        const c1203Suffix =
          ".c1203-safe:focus-visible { outline: none; box-shadow: 0 0 0 2px blue; }\n" +
          ".c1203-unfix:focus-visible { @apply outline-none ring-0; }\n";

        const f100 = join(c1203Dir, "b100.css");
        writeFileSync(f100, mkFocusBlocks(100) + c1203Suffix);
        const r100 = planFloorFixes(f100, { dsCss: false });
        assert.equal(r100.patchesPlanned, 100, "C12-03: all 100 fixable blocks must be planned alongside unrelated safe/unfixable blocks");
        assert.equal(r100.manualSkipped.length, 1, "C12-03: only the unrelated unfixable @apply block is skipped in 100-block fixture");

        const f400 = join(c1203Dir, "b400.css");
        writeFileSync(f400, mkFocusBlocks(400) + c1203Suffix);
        const t400_0 = performance.now();
        const r400 = planFloorFixes(f400, { dsCss: false });
        const t400 = performance.now() - t400_0;
        assert.equal(r400.patchesPlanned, 400, "C12-03: all 400 fixable blocks must be planned alongside unrelated safe/unfixable blocks");
        assert.equal(r400.manualSkipped.length, 1, "C12-03: only the unrelated unfixable @apply block is skipped");
        assert.ok(t400 < budgetMs(10000), `C12-03: 400-block focus remediation must finish in <10000ms, got ${t400.toFixed(1)}ms`);
        // Growth with the square of the blocks (16) is accepted here, with the cube (64) not. Measured: 6, and 24 to 30 with a cubic step.
        assertGrowth("C12-03", (n, attempt) => {
          const fp = join(c1203Dir, `grow${n}-${attempt}.css`);
          writeFileSync(fp, "\n".repeat(attempt) + mkFocusBlocks(n) + c1203Suffix);
          return () => planFloorFixes(fp, { dsCss: false });
        }, 100, 400, 16);

        // Regression & clean controls: universal *, :is(...) wrapper, broader shared-atom base, and unfixedAtApplyBlocks still block via getSynthOverrideChecker
        for (const [name, css] of [
          ["univ-imp", ".btn:focus { color: red; outline: none; }\n*:focus-visible { @apply !outline-none !ring-0; }\n"],
          ["is-wrapper", ".btn:focus { color: red; outline: none; }\n:is(.btn, .x):focus-visible { @apply outline-none ring-0; }\n"],
          ["shared-atom", ".btn.primary:focus { color: red; outline: none; }\n.btn:focus-visible { @apply !outline-none !ring-0; }\n"],
          ["unfixed-apply", ".btn:focus { color: red; outline: none; }\n.btn:focus-visible { @apply outline-none ring-0; }\n"],
        ]) {
          const fp = join(c1203Dir, `${name}.css`);
          writeFileSync(fp, css);
          const plan = planFloorFixes(fp, { dsCss: false });
          assert.equal(plan.patchesPlanned, 0, `C12-03 (${name}): overriding unfixable rule must block fallback insertion`);
          assert.ok(
            plan.manualSkipped.some((s) => /overridden by later unfixable focus outline reset/.test(s.reason)),
            `C12-03 (${name}): must report overridden by later unfixable focus outline reset, got ${JSON.stringify(plan.manualSkipped)}`
          );
        }

        const c1203MultiHtml = join(c1203Dir, "multi-slice.html");
        writeFileSync(
          c1203MultiHtml,
          "<style>\n.btn:focus { color: red; outline: none; }\n</style>\n<style>\n.btn:focus-visible { @apply outline-none ring-0; }\n</style>\n"
        );
        const c1203MultiPlan = planFloorFixes(c1203MultiHtml, { dsCss: false });
        assert.equal(c1203MultiPlan.patchesPlanned, 0, "C12-03: multi-slice unfixable @apply override must still block earlier slice");
        assert.ok(
          c1203MultiPlan.manualSkipped.some((s) => /overridden by later unfixable focus outline reset/.test(s.reason)),
          "C12-03: multi-slice must report overridden by later unfixable focus outline reset"
        );

        const c1203CleanCtrl = join(c1203Dir, "unrelated-ctrl.css");
        writeFileSync(c1203CleanCtrl, ".btn:focus { color: red; outline: none; }\n.other:focus-visible { @apply !outline-none !ring-0; }\n");
        const ctrlPlan = planFloorFixes(c1203CleanCtrl, { dsCss: false });
        assert.equal(ctrlPlan.patchesPlanned, 1, "C12-03 clean control: unrelated unfixable .other must not block .btn");
      }
    }
  });

  if (finish() !== 0) return 1;
  console.log("DSAF_FIX_SELF_TEST_PASSED (dry-run + protectedFiles + backup + CSS/Tailwind/video remediation)");
  return 0;
}
