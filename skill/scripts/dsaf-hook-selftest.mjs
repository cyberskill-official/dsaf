/**
 * DSAF edit-time hook self-test suite (`dsaf hook --self-test`, `node dsaf-hook.mjs --self-test`).
 *
 * Loaded on demand by `runSelfTest()` in dsaf-hook.mjs, so normal hook runs never parse this file.
 * Module internals arrive through one explicit object built in dsaf-hook.mjs; `HOOK_MODULE_URL` is
 * dsaf-hook.mjs's own `import.meta.url`, so every re-spawn below still runs the hook, not this file.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { buildFindingKey } from "./audit-diff.mjs";
import { CI_REPORT_VERSION } from "./ci-report.mjs";
import { stableInstallPath } from "./lib/config-files.mjs";
import { findLineCommentStartOnLine, findStyleCloseRaw, findSvgBlockRanges, hardcodedColorExemption, stripCommentsPreservingLines, TEMPLATE_TAG_RE } from "./lib/source-lexer.mjs";
import { loadConfig, loadEffectiveConfig } from "./config.mjs";
import { syncCustomRules } from "./custom-rules.mjs";
import { trySymlink } from "./lib/fs-safe.mjs";
import { extractTwArbitraryBracket, scanTwHashVariantSpans } from "./lib/tailwind-core.mjs";
import { registeredRules } from "./rule-api.mjs";
import { namedColorsInValue } from "./rules/named-color.mjs";
import { colorLiteralIn } from "./rules/style-object-color.mjs";
import { buildHostileGitFixtures } from "./ci-report-selftest.mjs";
import { createSections } from "./sections-selftest.mjs";
import { assertGrowth, budgetMs } from "./timing-budget-selftest.mjs";

// These name the real directories of the clients: the tests write only below a home of their own.
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.CODEX_HOME;

export function runSelfTest({
  HOOK_MODULE_URL,
  hookHost,
  deadHookPath,
  inspectDsafHookState,
  agentHookCommand,
  analyzeTailwindOutline,
  buildFileProjectCompanionIndex,
  buildProjectCompanionIndex,
  buildTailwindScanSurfaceWithMapPreservingLines,
  checkFile,
  checkTarget,
  collectTwThemeColorNames,
  collectUiFiles,
  companionDefsOfCssText,
  projectSourceForms,
  PROJECT_STYLESHEETS_MAX_FILES,
  createFocusSafetyChecker,
  decodeJsTwEscapesWithMap,
  decodeSourceBytes,
  discoverExternalDsCss,
  evalConstCssLengthExpr,
  expandTopLevelIsWhereBranches,
  extractAtApplyStatements,
  extractClassAttributes,
  extractCssRuleBlocks,
  findDsafHookPinMatches,
  findAtApplyOutlineRemovals,
  findTwBalancedEnd,
  formatUnknownValues,
  getTwUtilityPart,
  hasCssSemanticTokensText,
  hasZeroAlphaColor,
  innermostOpenTagAt,
  installAgentHook,
  isDsafHookCmd,
  parseDsafHooks,
  isDynamicColorFnMatchTokenized,
  isInvisibleTwFocusUtility,
  isStaticallyFalsySvelteExpr,
  isTw100vwCore,
  isTwVisibleIndicatorTok,
  maskAtApplyQuotedStringsPreservingLines,
  maskTailwindQuotedContentPreservingLines,
  parseFlagArgs,
  projectLessAsScss,
  projectLitHtmlTemplates,
  projectMdxAsAstro,
  runHookStdin: runHookStdinInBudget,
  scanTwTokensWithOffsets,
  scanUiContent,
  splitShellCommandsAndWords,
  splitTailwindVariants,
  splitTwColonSegmentsRaw,
  splitTwTokenParts,
}) {
  // The edit-time hook gives a scan 3.5 s, which a busy machine can use up on a one-line file. Only the tests that name a
  // budget are about it.
  const runHookStdin = (raw, options) => runHookStdinInBudget(raw, { fileTimeoutMs: 60_000, ...options });
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-hook-test-"));
  process.env.DSAF_CACHE_KEY = "self-test-cache-key"; // keeps the self-test (and the CLIs it spawns) from creating the per-user key file
  process.once("exit", () => rmSync(scratch, { recursive: true, force: true }));
  // Sections: every one runs even after a failure, and `--filter <id>` runs a part (sections-selftest.mjs).
  const { section, finish } = createSections();
  section("dialects", () => {
    // Dialects: Less is scanned as its SCSS projection, PostCSS as CSS, MDX as Astro-style markup. The projections keep
    // every offset, so findings keep their line and column; unsupported types stay "skipped".
    {
      const lessSrc = [
        "// dsaf tokens",
        "@brand: #1d4ed8;",
        "@import (reference) \"x.less\";",
        ".m(@a; @b: 2px) when (iscolor(@a)) { border: @b solid @a; }",
        ".@{prefix}-btn {",
        "  .m(@brand; 4px) !important;",
        "  &:extend(.base all);",
        "  color: fade(@brand, 50%);",
        "  width: ~\"calc(100% - @{gap})\";",
        "  padding: (@gap / 2);",
        "  background:   #9a3412;",
        "  outline: none;",
        "}",
        "",
      ].join("\n");
      const proj = projectLessAsScss(lessSrc);
      assert.equal(proj.text.length, lessSrc.length, "Less projection keeps every offset");
      assert.deepEqual(proj.text.split("\n").map((l) => l.length), lessSrc.split("\n").map((l) => l.length), "Less projection keeps every line length");
      assert.match(proj.text, /^\$brand: #1d4ed8;$/m, "Less variable definition reads as a Sass variable");
      assert.match(proj.text, /\.#\{prefix\}-btn \{/, "selector interpolation reads as Sass interpolation");
      assert.match(proj.text, /color: fade\(\$brand, 50%\);/, "variable references read as Sass variables");
      assert.doesNotMatch(proj.text, /!important|:extend|when|\(reference\)/, "mixin calls, guards, extends and import options are blanked");
      assert.equal(proj.restoreNames("value `$brand` and #{prefix}"), "value `@brand` and @{prefix}", "messages name Less variables in Less spelling");
      assert.equal(projectLessAsScss("#gradient {\n  .h(@a: #555) { color: @a; }\n}\n#main { color: red; }\n").text, `%gradient {\n  .h${" ".repeat(10)} { color: $a; }\n}\n#main { color: red; }\n`, "a Less namespace of mixins is not an id selector");
      const lessRes = scanUiContent(lessSrc, "src/button.less", { tier: "all" });
      assert.equal(lessRes.file, "src/button.less");
      const lessHits = lessRes.active.map((f) => `${f.file}:${f.line}:${f.column}:${f.ruleId}`).sort();
      assert.deepEqual(
        lessHits,
        ["src/button.less:11:17:dsaf/hardcoded-color", "src/button.less:12:3:dsaf/no-outline-none-naked"],
        `Less findings at their source position, none on definitions or Less-only syntax: ${JSON.stringify(lessHits)}`
      );
      const ignoredLess = scanUiContent("// dsaf-ignore dsaf/hardcoded-color -- legacy palette value\n.a { color: #123456; }\n", "a.less", { tier: "all" });
      assert.deepEqual([ignoredLess.active.length, ignoredLess.waived.length], [0, 1], "dsaf-ignore comments apply in Less files");
      const pcssHits = scanUiContent(".a {\n  & .b { transition: all 1s; }\n}\n", "a.pcss").active.map((f) => `${f.file}:${f.line}:${f.ruleId}`);
      assert.deepEqual(pcssHits, ["a.pcss:2:dsaf/no-transition-all"], "PostCSS is scanned as CSS");

      const mdxSrc = [
        "---",
        "title: <img src=x> #fff",
        "---",
        "import { Note } from \"./note\";",
        "export const color = \"#fff\";",
        "",
        "# Heading #fff",
        "",
        "Use `<img src=\"x\">` or `color: #fff`, see <https://example.com>. It's a Promise<object> type.",
        "",
        "<!-- <img src=\"c\"> -->",
        "",
        "```html",
        "<img src=\"/a.png\">",
        "```",
        "",
        "{/* <img src=\"e\"> */}",
        "",
        "<a href=\"/docs\">`code`</a>",
        "",
        "Text <img src=\"/real.png\" /> end.",
        "",
      ].join("\n");
      const mdxProj = projectMdxAsAstro(mdxSrc);
      assert.equal(mdxProj.length, mdxSrc.length, "MDX projection keeps every offset");
      const mdxRes = scanUiContent(mdxSrc, "docs/page.mdx", { tier: "all" });
      const mdxHits = mdxRes.active.map((f) => `${f.file}:${f.line}:${f.column}:${f.ruleId}`);
      assert.deepEqual(mdxHits, ["docs/page.mdx:21:6:dsaf/a11y-image-alt"], `only the real element in MDX is checked: ${JSON.stringify(mdxHits)}`);

      const dialectDir = join(scratch, "dialect-coverage");
      mkdirSync(dialectDir, { recursive: true });
      for (const f of ["a.less", "b.pcss", "c.postcss", "d.mdx", "e.sass", "f.styl", "g.jsp", "h.pug", "i.gohtml", "j.marko", "k.tmpl"]) writeFileSync(join(dialectDir, f), "\n");
      const dialectSkipped = [];
      assert.deepEqual(collectUiFiles(dialectDir, { skipped: dialectSkipped }).map((f) => f.rel), ["a.less", "b.pcss", "c.postcss", "d.mdx"]);
      assert.deepEqual(dialectSkipped.map((x) => `${x.path}:${x.reason}`), ["e.sass:unsupported-extension", "f.styl:unsupported-extension", "g.jsp:unsupported-extension", "h.pug:unsupported-extension", "i.gohtml:unsupported-extension", "j.marko:unsupported-extension"]);
      const pugDir = join(scratch, "pug-template");
      mkdirSync(pugDir, { recursive: true });
      writeFileSync(join(pugDir, "a.vue"), '<template lang="pug">\nimg(src="a.png")\n</template>\n<style>\n.a { color: #ff0000; }\n</style>\n');
      writeFileSync(join(pugDir, "b.vue"), '<template lang="html"><p>a</p></template>\n');
      const pug = checkTarget(pugDir, { tier: "all" });
      assert.deepEqual(pug.files.skipped, [{ path: "a.vue", reason: "unsupported-template-language" }], "a Vue file with a pug template says that the template was not read");
      assert.deepEqual([pug.files.analysed, pug.active.map((x) => x.ruleId)], [2, ["dsaf/hardcoded-color"]], "its styles are checked");
    }
  });

  // 1. Floor violations & safe non-violations (line-height, :focus:not(:focus-visible))
  const badCss = join(scratch, "bad.css");
  writeFileSync(
    badCss,
    [
      ".ok { transition: opacity 150ms ease; line-height: 1.5; max-width: 100%; }",
      ".ok:focus:not(:focus-visible) { outline: none; }",
      "/* dsaf-ignore dsaf/no-transition-all -- trying to ignore floor */",
      ".card { transition: all 200ms; width: 100vw; }",
      ".btn:focus-visible { outline: 0; }",
      ".reveal { opacity: 0; }",
    ].join("\n")
  );
  section("core", () => {
    const badRes = checkFile(badCss, { tier: "floor", displayPath: "bad.css" });
    const ids = new Set(badRes.active.map((f) => f.ruleId));
    assert.ok(ids.has("dsaf/no-transition-all"), "Must flag transition: all");
    assert.ok(ids.has("dsaf/floor-waiver-rejected"), "Must reject floor waiver");
    assert.ok(ids.has("dsaf/no-100vw"), "Must flag 100vw");
    assert.ok(ids.has("dsaf/no-outline-none-naked"), "Must flag naked outline: 0");
    assert.ok(ids.has("dsaf/no-hidden-at-rest"), "Must flag .reveal { opacity: 0 }");
    assert.ok(!ids.has("dsaf/no-layout-transition"), "Must NOT false-positive on line-height");

    // 2. HTML <video autoplay> without muted
    const badHtml = join(scratch, "hero.html");
    writeFileSync(badHtml, `<video autoplay loop src="clip.mp4"></video><video autoplay muted playsinline src="ok.mp4"></video>`);
    const htmlRes = checkFile(badHtml, { tier: "floor", displayPath: "hero.html" });
    assert.equal(htmlRes.active.length, 1);
    assert.equal(htmlRes.active[0].ruleId, "dsaf/no-autoplay-unmuted");

    // 3. Clean CSS passes with 0 findings (including @starting-style, skip-link target, sibling :focus-visible & parent :focus-within)
    const cleanCss = join(scratch, "clean.css");
    writeFileSync(
      cleanCss,
      [
        ":root { --accent: #1d4ed8; }",
        ".btn { color: var(--accent); transition: transform 150ms ease; }",
        ".btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }",
        "#main-content:focus { outline: none; }",
        ".editor { outline: none; }",
        ".editor:focus-visible { outline: 2px solid var(--accent); }",
        ".picker:focus-within { outline: 2px solid var(--accent); }",
        ".picker select:focus { outline: none; }",
        "@starting-style { .reveal { opacity: 0; } }",
      ].join("\n")
    );
    const cleanRes = checkFile(cleanCss, { tier: "all", displayPath: "clean.css" });
    assert.equal(cleanRes.active.length, 0, "Clean CSS + valid focus patterns must pass --tier all cleanly");

    // 3-r13. Rings drawn on a sibling's pseudo-element, on always-rendered form-control parts, and dialog containers.
    const r13FocusOk = join(scratch, "r13-focus-ok.css");
    writeFileSync(
      r13FocusOk,
      [
        ".cb:focus-visible { outline: none; }",
        '.cb:focus-visible + label::before { content: ""; box-shadow: 0 0 0 2px var(--ring); }',
        'label.t::before { content: ""; }',
        ".ti:focus-visible { outline: none; }",
        ".ti:focus-visible ~ label.t::before { outline: 2px solid var(--ring); }",
        ".r:focus-visible { outline: none; }",
        ".r:focus-visible::-webkit-slider-thumb { outline: 2px solid var(--ring); }",
        ".r:focus-visible::-moz-range-thumb { outline: 2px solid var(--ring); }",
        ".f:focus-visible { outline: none; }",
        ".f:focus-visible::file-selector-button { box-shadow: 0 0 0 2px var(--ring); }",
        "dialog:focus { outline: none; }",
        '[role="dialog"]:focus { outline: none; }',
        "div[role=alertdialog]:focus-visible { outline: none; }",
      ].join("\n")
    );
    const r13FocusOkRes = checkFile(r13FocusOk, { tier: "all", displayPath: "r13-focus-ok.css" });
    assert.deepEqual(r13FocusOkRes.active.map((f) => `${f.line}:${f.ruleId}`), [], "Sibling ::before rings, range/file parts and dialog containers are valid replacements");
    const r13FocusBad = join(scratch, "r13-focus-bad.css");
    writeFileSync(
      r13FocusBad,
      [
        ".cb:focus-visible { outline: none; }",
        ".cb:focus-visible + label::before { box-shadow: 0 0 0 2px var(--ring); }",
        ".h:focus-visible { outline: none; }",
        '.h:hover + label::before { content: ""; box-shadow: 0 0 0 2px var(--ring); }',
        ".r:focus-visible { outline: none; }",
        ".r::-webkit-slider-thumb { box-shadow: 0 0 0 2px var(--ring); }",
        ".s:focus-visible { outline: none; }",
        ".s:focus-visible::-webkit-slider-thumb { display: none; outline: 2px solid var(--ring); }",
        "dialog button:focus { outline: none; }",
      ].join("\n")
    );
    const r13FocusBadRes = checkFile(r13FocusBad, { tier: "floor", displayPath: "r13-focus-bad.css" });
    assert.deepEqual(
      r13FocusBadRes.active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").map((f) => f.line),
      [1, 3, 5, 7, 9],
      "A sibling ::before without content, a hover-only sibling ring, a thumb ring at rest, a hidden thumb and a control inside a dialog stay naked"
    );

    // 3-r13b. The token-scan Reflex rules are documented as not run by the hook; keep help text and behaviour in step.
    const r13TokOnly = join(scratch, "r13-token-only.css");
    writeFileSync(r13TokOnly, ".a { padding: 13px; color: red; }\n");
    const r13TokOnlyIds = checkFile(r13TokOnly, { tier: "all", displayPath: "r13-token-only.css" }).active.map((f) => f.ruleId);
    assert.ok(!r13TokOnlyIds.includes("dsaf/off-grid-spacing") && !r13TokOnlyIds.includes("dsaf/named-color"), `hook leaves token-scan rules to dsaf check: ${r13TokOnlyIds}`);
    const r13Help = spawnSync(process.execPath, [fileURLToPath(HOOK_MODULE_URL), "--help"], { encoding: "utf8" });
    for (const id of ["dsaf/named-color", "dsaf/off-grid-spacing", "dsaf/off-scale-spacing", "dsaf/tailwind-theme-contract"]) {
      assert.ok(r13Help.stdout.includes(id), `hook --help must list ${id} as not run by the hook`);
    }

    // 3a. Multi-branch comma selectors must satisfy EVERY branch individually
    const mixedCss = join(scratch, "mixed-focus.css");
    writeFileSync(
      mixedCss,
      [
        ".picker:focus-within { outline: 2px solid #1d4ed8; }",
        ".picker select:focus, .orphan-input:focus { outline: none; }",
        ".editor:focus-visible { outline: 2px solid #1d4ed8; }",
        ".editor, .naked-btn { outline: none; }",
        ".box-a:focus-within, .box-b:focus-within { box-shadow: 0 0 0 2px #1d4ed8; }",
        ".box-a input:focus, .box-b input:focus { outline: none; }",
      ].join("\n")
    );
    const mixedRes = checkFile(mixedCss, { tier: "floor", displayPath: "mixed-focus.css" });
    assert.equal(mixedRes.active.length, 2, "Must flag comma selectors where at least one branch lacks focus indicator");

    // 3b. checkTarget must exclude ios/App/App/public, _audit, storybook-static, playwright-report, test-results
    const subProj = join(scratch, "sub-proj");
    mkdirSync(join(subProj, "web/ios/App/App/public/assets"), { recursive: true });
    mkdirSync(join(subProj, "_audit"), { recursive: true });
    mkdirSync(join(subProj, "playwright-report"), { recursive: true });
    mkdirSync(join(subProj, "test-results"), { recursive: true });
    mkdirSync(join(subProj, "web/src"), { recursive: true });
    writeFileSync(join(subProj, "web/ios/App/App/public/assets/index.css"), ".x{transition:all 1s}");
    writeFileSync(join(subProj, "_audit/probe.css"), ".x{transition:all 1s}");
    writeFileSync(join(subProj, "playwright-report/index.html"), "<style>.x{transition:all 1s}</style>");
    writeFileSync(join(subProj, "test-results/trace.css"), ".x{transition:all 1s}");
    writeFileSync(join(subProj, "web/src/ok.css"), ".x{transition:opacity 150ms}");
    assert.equal(checkTarget(subProj, { tier: "floor" }).passed, true, "Must skip built WebView, _audit, playwright-report & test-results");

    // 3c. External DS focus awareness (--ds-css + auto-discovered node_modules/@acme/design/dist/*.css)
    const dsProj = join(scratch, "ds-proj");
    mkdirSync(join(dsProj, "src"), { recursive: true });
    mkdirSync(join(dsProj, "node_modules/@acme/design/dist"), { recursive: true });
    const explicitDs = join(scratch, "explicit-ds.css");
    writeFileSync(
      explicitDs,
      ".ds-field:focus-within { outline: 2px solid #14243D; }\n.ds-combo:has(input:focus-visible) { box-shadow: 0 0 0 2px #F4BA17; }\n"
    );
    writeFileSync(
      join(dsProj, "node_modules/@acme/design/dist/styles.css"),
      ".pkg-field:focus-within { outline: 2px solid #14243D; }\n"
    );
    writeFileSync(
      join(dsProj, "src/app.css"),
      ".ds-field input:focus { outline: none; }\n.ds-combo input:focus { outline: none; }\n.orphan input:focus { outline: none; }\n"
    );
    const explicitRes = checkTarget(join(dsProj, "src"), { tier: "floor", dsCss: [explicitDs] });
    assert.equal(explicitRes.counts.floor, 1, "Explicit --ds-css must satisfy .ds-field & .ds-combo while still flagging .orphan");
    writeFileSync(
      join(dsProj, "src/app.css"),
      ".pkg-field input:focus { outline: none; }\n"
    );
    const autoDsRes = checkTarget(join(dsProj, "src"), { tier: "floor" });
    assert.equal(autoDsRes.counts.floor, 0, "Auto-discovered node_modules/@acme/design/dist/styles.css must satisfy .pkg-field input:focus");

    // 3d. CSS Nesting (&) + :has(> .input:focus-visible) + Base UI [data-highlighted] & popup positioners
    const nestedCss = join(scratch, "nested-baseui.css");
    writeFileSync(
      nestedCss,
      [
        ".cs-input-group {",
        "  border: 1px solid #7d889b;",
        "  &:has(> .cs-input:focus-visible, .cs-multi-input:focus-visible) { outline: 2px solid #14243D; }",
        "  & > .cs-input:focus-visible { outline: none; }",
        "}",
        ".cs-chart-plot {",
        "  & .recharts-surface:focus { outline: none; }",
        "  & .recharts-surface:focus-visible { outline: 2px solid #14243D; }",
        "}",
        ".cs-combobox-positioner { outline: 0; }",
        ".cs-combobox-item {",
        "  outline: 0;",
        "  &[data-highlighted] { background: #eef1f5; }",
        "}",
        ".cs-data-table-scroll { overflow: auto; &:focus-visible { outline: 0; } }",
        ".cs-data-table:has(> .cs-data-table-scroll:focus-visible) { outline: 2px solid #14243D; }",
        ".naked-nested { &:focus { outline: none; } }",
      ].join("\n")
    );
    const nestedRes = checkFile(nestedCss, { tier: "floor", displayPath: "nested-baseui.css" });
    assert.equal(nestedRes.counts.floor, 1, "Must recognize nested :has/:focus-visible & [data-highlighted] while flagging .naked-nested:focus");

    // 4. Stdin hook payload
    const hookOut = runHookStdin(JSON.stringify({ tool_input: { file_path: badCss } }));
    assert.match(hookOut.hookSpecificOutput.additionalContext, /DSAF edit-time Floor check/);

    // 5. Idempotent install
    const repo = join(scratch, "proj");
    mkdirSync(repo, { recursive: true });
    const i1 = installAgentHook({ agent: "claude", dir: repo });
    const i2 = installAgentHook({ agent: "claude", dir: repo });
    const cfg = JSON.parse(readFileSync(i2.file, "utf8"));
    assert.equal(i1.file, i2.file);
    assert.equal(cfg.hooks.PostToolUse.length, 1, "Idempotent hook install must not duplicate entries");
    // F5: generated command pins the installed version; --track-latest keeps the unpinned form and replaces (not duplicates) the pinned entry
    assert.equal(cfg.hooks.PostToolUse[0].hooks[0].command, `npx -y @cyberskill/dsaf@${CI_REPORT_VERSION} hook stdin`);
    const iTrack = JSON.parse(readFileSync(installAgentHook({ agent: "claude", dir: repo, trackLatest: true }).file, "utf8"));
    assert.equal(iTrack.hooks.PostToolUse.length, 1, "Switching to --track-latest must replace the pinned hook entry");
    assert.equal(iTrack.hooks.PostToolUse[0].hooks[0].command, "npx -y @cyberskill/dsaf hook stdin");
    assert.equal(agentHookCommand("cursor"), `npx -y @cyberskill/dsaf@${CI_REPORT_VERSION} hook stdin --format cursor`);
  });

  section("r14-agent-10", () => {
    // R14-agent-10: `hook install` run again keeps an edited entry like `dsaf setup`: only the pin, a new gate or --local changes it.
    for (const [ag, rel, make] of [
      ["claude", ".claude/settings.json", (post, pre) => ({ hooks: { PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: post, timeout: 30 }, { type: "command", command: "echo other" }] }], ...(pre ? { PreToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: pre, timeout: 9 }] }] } : {}) } })],
      ["cursor", ".cursor/hooks.json", (post, pre) => ({ version: 1, hooks: { postToolUse: [{ type: "command", command: post, matcher: "Edit", timeout: 30 }], ...(pre ? { preToolUse: [{ type: "command", command: pre, matcher: "Edit", timeout: 9 }] } : {}) } })],
    ]) {
      const keepRepo = join(scratch, `r14-keep-${ag}`);
      const file = join(keepRepo, rel);
      mkdirSync(join(file, ".."), { recursive: true });
      const read = () => JSON.parse(readFileSync(file, "utf8"));
      const cmdOf = (v, tail) => `npx -y @cyberskill/dsaf@${v} hook stdin ${tail}`;
      const [postTail, preTail] = ["--tier all --ds-css src/ds.css", "--gate pre-edit --tier all"];
      writeFileSync(file, JSON.stringify(make(cmdOf("0.9.1", postTail), cmdOf("0.9.1", preTail))));
      const res = installAgentHook({ agent: ag, dir: keepRepo });
      assert.deepEqual(read(), make(cmdOf(CI_REPORT_VERSION, postTail), cmdOf(CI_REPORT_VERSION, preTail)), `R14-agent-10 ${ag}: both slots stay, only the pin moves`);
      assert.deepEqual([res.gate, res.command, res.preCommand], ["both", cmdOf(CI_REPORT_VERSION, postTail), cmdOf(CI_REPORT_VERSION, preTail)], "the printed command is the one in the file");
      installAgentHook({ agent: ag, dir: keepRepo, gate: "post-edit" });
      assert.deepEqual(read(), make(cmdOf(CI_REPORT_VERSION, postTail)), `R14-agent-10 ${ag}: an explicit gate removes the other slot and keeps this one`);
      const { command: localCmd } = installAgentHook({ agent: ag, dir: keepRepo, local: true });
      assert.match(localCmd, /^node ".*dsaf-hook\.mjs" stdin --tier all --ds-css src\/ds\.css$/);
      assert.deepEqual(read(), make(localCmd), `R14-agent-10 ${ag}: --local changes the launcher and keeps the arguments`);

      // R14-agent-12: a command whose script (or own node) is gone is replaced; arguments, timeout and matcher stay.
      installAgentHook({ agent: ag, dir: keepRepo });
      assert.deepEqual(read(), make(localCmd), "control: a path that is there is left alone");
      const gone = JSON.stringify(join(keepRepo, "gone/dsaf@2026.1.1/dsaf-hook.mjs"));
      const args = 'stdin --tier all --ds-css "src/my ds.css"';
      const here = JSON.stringify(fileURLToPath(HOOK_MODULE_URL));
      for (const dead of [`node ${gone} ${args}`, `DSAF_X=1 node ${gone} ${args}`, `${JSON.stringify(join(keepRepo, "gone/bin/node"))} ${here} ${args}`]) {
        writeFileSync(file, JSON.stringify(make(dead)));
        assert.ok(deadHookPath(dead), dead);
        const { command } = installAgentHook({ agent: ag, dir: keepRepo });
        assert.ok(command.endsWith(`npx -y @cyberskill/dsaf@${CI_REPORT_VERSION} hook ${args}`), command);
        assert.equal(command.startsWith("DSAF_X=1 "), dead.startsWith("DSAF_X=1 "), "the environment stays");
        assert.deepEqual(read(), make(command), `R14-agent-12 ${ag}: ${dead}`);
        writeFileSync(file, JSON.stringify(make(dead)));
        assert.ok(installAgentHook({ agent: ag, dir: keepRepo, local: true }).command.endsWith(`node ${here} ${args}`), "--local gives the current local path");
      }

      // R14-agent-15: two different DSAF entries in one slot both stay and get the pin; an exact duplicate goes.
      const slotKey = ag === "cursor" ? "postToolUse" : "PostToolUse";
      const three = (v) => {
        const [a, b] = [make(cmdOf(v, "--tier all")), make(cmdOf(v, "--tier floor"))];
        return { ...a, hooks: { [slotKey]: [...a.hooks[slotKey], ...b.hooks[slotKey]] } };
      };
      const twice = three("0.9.1");
      if (ag === "cursor") twice.hooks[slotKey].push(twice.hooks[slotKey][0]);
      else twice.hooks[slotKey][1].hooks.push(twice.hooks[slotKey][0].hooks[0]);
      writeFileSync(file, JSON.stringify(twice));
      installAgentHook({ agent: ag, dir: keepRepo });
      assert.deepEqual(read(), three(CI_REPORT_VERSION), `R14-agent-15 ${ag}: both entries stay`);
      assert.equal(inspectDsafHookState(file, ag).configured, true);
    }
  });

  section("r14-agent-12", () => {
    // R14-agent-12: under pnpm the link in node_modules is written, not the versioned directory it points at.
    {
      const nm = join(scratch, "r14-pnpm/node_modules");
      const real = join(nm, ".pnpm/@cyberskill+dsaf@2026.1.1/node_modules/@cyberskill/dsaf");
      mkdirSync(real, { recursive: true });
      writeFileSync(join(real, "x.mjs"), "");
      assert.equal(stableInstallPath(join(real, "x.mjs")), join(real, "x.mjs"), "no link: the path stays");
      mkdirSync(join(nm, "@cyberskill"));
      symlinkSync(real, join(nm, "@cyberskill/dsaf"), process.platform === "win32" ? "junction" : "dir");
      assert.equal(stableInstallPath(join(real, "x.mjs")), join(nm, "@cyberskill/dsaf/x.mjs"));
      assert.equal(stableInstallPath(join(scratch, "x.mjs")), join(scratch, "x.mjs"));
    }
    // R14-agent-20: the same for the global installs of pnpm up to 10, and from 11 on.
    const pnpmHome = join(scratch, "r14-pnpm-home");
    const dirLink = (to, at) => symlinkSync(to, at, process.platform === "win32" ? "junction" : "dir");
    const packageAt = (dir) => {
      mkdirSync(join(dir, "@cyberskill/dsaf"), { recursive: true });
      writeFileSync(join(dir, "@cyberskill/dsaf/x.mjs"), "");
      return join(dir, "@cyberskill/dsaf");
    };
    const real10 = packageAt(join(pnpmHome, "global/5/.pnpm/@cyberskill+dsaf@2026.1.1/node_modules"));
    mkdirSync(join(pnpmHome, "global/5/node_modules/@cyberskill"), { recursive: true });
    dirLink(real10, join(pnpmHome, "global/5/node_modules/@cyberskill/dsaf"));
    assert.equal(stableInstallPath(join(real10, "x.mjs")), join(pnpmHome, "global/5/node_modules/@cyberskill/dsaf/x.mjs"), "R14-agent-20: pnpm 10");
    const real11 = packageAt(join(pnpmHome, "store/v11/links/@cyberskill/dsaf/2026.1.1/abc/node_modules"));
    assert.equal(stableInstallPath(join(real11, "x.mjs"), { env: {} }), join(real11, "x.mjs"), "not a global install: the path stays");
    const installDir = join(pnpmHome, "global/v11/1a-2b-0");
    mkdirSync(join(installDir, "node_modules/@cyberskill"), { recursive: true });
    dirLink(real11, join(installDir, "node_modules/@cyberskill/dsaf"));
    dirLink(installDir, join(pnpmHome, "global/v11/0123abcd"));
    assert.equal(stableInstallPath(join(real11, "x.mjs"), { env: {} }), join(pnpmHome, "global/v11/0123abcd/node_modules/@cyberskill/dsaf/x.mjs"), "R14-agent-20: pnpm 11 and later");
    // R14-agent-22: a workspace package, or a project with the global virtual store, has its own link.
    const ws = join(scratch, "r14-pnpm-ws");
    const pkgLink = (dir, to) => {
      mkdirSync(join(ws, dir, "node_modules/@cyberskill"), { recursive: true });
      mkdirSync(join(ws, dir, "src/deep"), { recursive: true });
      dirLink(to, join(ws, dir, "node_modules/@cyberskill/dsaf"));
      return join(ws, dir, "node_modules/@cyberskill/dsaf/x.mjs");
    };
    const wsReal = packageAt(join(ws, "node_modules/.pnpm/@cyberskill+dsaf@2026.1.1/node_modules"));
    const storeReal = packageAt(join(scratch, "r14-pnpm-store/v11/links/@cyberskill/dsaf/2026.1.1/abc/node_modules").replace("r14-pnpm-store", "r14-pnpm-h/store"));
    for (const [dir, real] of [["packages/web", wsReal], ["packages/api", storeReal]]) {
      const link = pkgLink(dir, real);
      assert.equal(stableInstallPath(join(real, "x.mjs"), { env: {}, dirs: [join(ws, dir, "src/deep")] }), link, `R14-agent-22: ${dir}`);
      assert.equal(stableInstallPath(join(real, "x.mjs"), { env: {}, dirs: [ws, join(ws, dir)] }), link, `R14-agent-22: ${dir}, the second place`);
      assert.equal(stableInstallPath(join(real, "x.mjs"), { env: {}, dirs: [ws] }), join(real, "x.mjs"), "no link above: the path stays");
    }
  });

  section("r14-agent-18", () => {
    // R14-agent-18: one reading of an existing hook command decides what is DSAF's, what is dead and how it is rewritten.
    const dir = join(scratch, "r14-forms");
    const file = join(dir, ".claude/settings.json");
    mkdirSync(join(file, ".."), { recursive: true });
    const here = fileURLToPath(HOOK_MODULE_URL);
    const now = `@cyberskill/dsaf@${CI_REPORT_VERSION}`;
    const old = "@cyberskill/dsaf@0.9.1";
    const gone = join(scratch, "gone").replaceAll("\\", "/");
    mkdirSync(join(dir, "my dir"));
    writeFileSync(join(dir, "my dir/dsaf-hook.mjs"), "");
    const commands = () => JSON.parse(readFileSync(file, "utf8")).hooks.PostToolUse.flatMap((e) => e.hooks.map((h) => h.command));
    const installOver = (command, options) => {
      writeFileSync(file, JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command }] }] } }));
      const res = installAgentHook({ agent: "claude", dir, ...options });
      const after = commands();
      const again = readFileSync(file, "utf8");
      installAgentHook({ agent: "claude", dir, ...options });
      assert.equal(readFileSync(file, "utf8"), again, `a second install changes nothing: ${command}`);
      return { after, stuck: res.stuck };
    };
    const bin = join(scratch, "r14-stub-bin");
    mkdirSync(bin, { recursive: true });
    for (const name of ["npx", "node", "bunx", "pnpm", "deno", "dsaf"]) writeFileSync(join(bin, name), `#!/bin/sh\nprintf '<%s>' "${name}" "$@"\n`, { mode: 0o755 });
    // What a shell starts for a command: each stub prints its arguments. Asked once, for all of them, at the end.
    const expected = new Map();
    const L = JSON.stringify(here);
    // [command, plain, --local, --track-latest]; the arguments stay as they are.
    const tail = `stdin --tier all --ds-css "src/my ds.css"`;
    const packageForms = ["npx -y PKG hook", "npx PKG hook", "npx --yes PKG hook", "npx -y -p PKG dsaf hook", "pnpm dlx PKG hook", "bunx PKG hook"];
    for (const [form, plain, local, latest] of [
      ...packageForms.map((f) => [f.replace("PKG", old), f.replace("PKG", now), `node ${L}`, f.replace("PKG", "@cyberskill/dsaf")]),
      [`node ${gone}/dsaf-hook.mjs`, null, `node ${L}`],
      [`node --no-warnings ${gone}/dsaf-hook.mjs`, null, `node --no-warnings ${L}`],
      [`node -r ./x.cjs "${gone}/my dir/dsaf-hook.mjs"`, null, `node -r ./x.cjs ${L}`],
      [`node '${gone}/my dir/dsaf-hook.mjs'`, null, `node ${L}`],
      [`deno run -A ${gone}/dsaf-hook.mjs`, null, `deno run -A ${L}`],
      [`"${gone}/my bin/node" --no-warnings ${L}`, null, `node ${L}`],
      [`node "${gone}/my dir/bin/dsaf.mjs" hook`, null, `node ${L}`],
      [`${gone}/bin/dsaf hook`, null, `node ${L}`],
      [`env Y=2 X=1 node --no-warnings ${gone}/dsaf-hook.mjs`, `env Y=2 X=1 npx -y ${now} hook`, `env Y=2 X=1 node --no-warnings ${L}`, "env Y=2 X=1 npx -y @cyberskill/dsaf hook"],
      ["node ~/gone/dsaf-hook.mjs", null, `node ${L}`],
      ['node "$HOME/gone/dsaf-hook.mjs"', null, `node ${L}`],
      ["dsaf hook", "dsaf hook", `node ${L}`],
      [`node ${L}`, `node ${L}`, `node ${L}`],
      [`node --no-warnings ${L}`, `node --no-warnings ${L}`, `node --no-warnings ${L}`],
      ['node "$CLAUDE_PROJECT_DIR/my dir/dsaf-hook.mjs"', 'node "$CLAUDE_PROJECT_DIR/my dir/dsaf-hook.mjs"', `node ${L}`],
      ['node "$CLAUDE_PROJECT_DIR/gone/dsaf-hook.mjs"', null, `node ${L}`],
      ['node "$OTHER_DIR/dsaf-hook.mjs"', 'node "$OTHER_DIR/dsaf-hook.mjs"', `node ${L}`],
      ["pnpm exec dsaf hook", "pnpm exec dsaf hook", `node ${L}`],
    ]) {
      const command = `${form} ${tail}`;
      assert.ok(isDsafHookCmd(command), command);
      for (const [options, launcher] of [[{}, plain ?? `npx -y ${now} hook`], [{ local: true }, local], [{ trackLatest: true }, latest ?? "npx -y @cyberskill/dsaf hook"]]) {
        const { after, stuck } = installOver(command, options);
        assert.deepEqual([after, stuck], [[`${launcher} ${tail}`], undefined], `R14-agent-18: ${command} ${JSON.stringify(options)}`);
        expected.set(after[0], "<stdin><--tier><all><--ds-css><src/my ds.css>");
      }
    }
    if (process.platform !== "win32") {
      const all = [...expected];
      const run = spawnSync("/bin/sh", ["-c", all.map(([command]) => `(${command})\necho`).join("\n")], { encoding: "utf8", cwd: scratch, env: { PATH: `${bin}:/usr/bin:/bin` } });
      const lines = run.stdout.split("\n");
      all.forEach(([command, args], i) => assert.ok(lines[i]?.startsWith("<") && lines[i].endsWith(args), `${command}: ${lines[i]} ${run.stderr}`));
    }
    // Windows paths, as cmd.exe and as a POSIX shell are given them. Whether they exist is only known on Windows.
    for (const command of [
      'node "D:\\Dev Tools\\dsaf-hook.mjs" stdin --tier all',
      "node C:\\tools\\dsaf-hook.mjs stdin --tier all",
      '"C:\\Program Files\\nodejs\\node.exe" --no-warnings "D:\\Dev Tools\\dsaf-hook.mjs" stdin --tier all',
      'node "D:\\Dev Tools\\bin\\dsaf.mjs" hook stdin --tier all',
    ]) {
      assert.ok(isDsafHookCmd(command), command);
      assert.deepEqual(installOver(command, { trackLatest: true }).after, ["npx -y @cyberskill/dsaf hook stdin --tier all"], command);
      assert.match(installOver(command, { local: true }).after[0], /dsaf-hook\.mjs" stdin --tier all$/);
    }
    assert.equal(parseDsafHooks("node C:\\tools\\dsaf-hook.mjs stdin")[0].path, "C:\\tools\\dsaf-hook.mjs");
    // Hooks of others.
    for (const command of ["npx dsaf hook stdin", "node node_modules/@other/dsaf/bin/dsaf.mjs hook stdin", "echo dsaf hook stdin", "dsaf hook check src", `node lint.js ${here} stdin`, `node --max-old-space-size 4096 ${gone}/dsaf-hook.mjs stdin`, `node -e 1 "${gone}/a b/dsaf-hook.mjs"`]) {
      assert.deepEqual(installOver(command, {}).after, [command, `npx -y ${now} hook stdin`]);
    }

    // DSAF in a directory with a space and characters that a shell expands: installing again adds nothing, for every agent,
    // and the command runs.
    const copy = join(scratch, "r14 it's a $HOME dir/skill");
    cpSync(dirname(dirname(here)), copy, { recursive: true, filter: (p) => !p.endsWith("-selftest.mjs") });
    const cli = join(copy, "scripts/dsaf-hook.mjs");
    for (const [agent, rel, keys] of [["claude", ".claude/settings.json", ["PostToolUse", "PreToolUse"]], ["codex", ".codex/hooks.json", ["PostToolUse", "PreToolUse"]], ["cursor", ".cursor/hooks.json", ["postToolUse", "preToolUse"]]]) {
      const project = join(scratch, `r14-spaced-${agent}`);
      mkdirSync(project);
      const install = (...args) => {
        const run = spawnSync(process.execPath, [cli, "install", "--agent", agent, "--dir", project, ...args], { encoding: "utf8" });
        assert.deepEqual([run.status, run.stderr.includes("review it with /hooks")], [0, agent === "codex"]);
        const { hooks } = JSON.parse(readFileSync(join(project, rel), "utf8"));
        return keys.map((key) => (hooks[key] ?? []).flatMap((e) => (agent === "cursor" ? [e.command] : e.hooks.map((h) => h.command))));
      };
      install("--local");
      const [post, pre] = install("--local", "--gate", "both");
      assert.deepEqual([post.length, pre.length], [1, 1], `R14-agent-18 ${agent}: ${post}`);
      assert.deepEqual(install("--local", "--gate", "pre-edit").map((c) => c.length), [0, 1], `${agent}: the gate switches`);
      if (process.platform !== "win32") {
        const run = spawnSync("/bin/sh", ["-c", pre[0]], { encoding: "utf8", input: "{}", env: { ...process.env, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` } });
        assert.equal(run.status, 0, `${pre[0]}: ${run.stderr}`);
      }
      assert.match(install("--track-latest")[1][0], /^npx -y @cyberskill\/dsaf hook stdin/, `R14-agent-18 ${agent}: --track-latest changes a local hook`);
    }
  });

  section("r14-agent-30", () => {
    // R14-agent-30: Codex sends an edit as `tool_name: "apply_patch"` with the patch in `tool_input.command` and no file path.
    // Payloads follow its documentation and source; nothing here was recorded from a live Codex.
    const repo = join(scratch, "r14-codex");
    const bad = ".x:focus { outline: none; }";
    const good = ".x { color: inherit; }";
    const RULE = "dsaf/no-outline-none-naked";
    const start = {
      "src/a.css": `${good}\n.two { margin: 0; }\n.three { margin: 0; }\n`,
      "src/crlf.css": `${good}\r\n.two { margin: 0; }\r\n`,
      "src/old bad.css": `${bad}\n.two { margin: 0; }\n`,
      "src/twin.css": ".a {\n  margin: 0;\n}\n.b {\n  margin: 0;\n}\n",
      "src/quotes.css": ".q::before { content: \u201cx\u201d; }\n",
      "src/ignored/i.css": `${good}\n`,
      "vendor/v.css": `${good}\n`,
      "notes.md": "x\n",
    };
    const reset = () => {
      rmSync(repo, { recursive: true, force: true });
      for (const [rel, text] of Object.entries({ ...start, "dsaf.config.json": JSON.stringify({ ignores: ["src/ignored/**"], vendored: ["vendor/**"] }), ".git/HEAD": "ref: refs/heads/main\n" })) {
        mkdirSync(dirname(join(repo, rel)), { recursive: true });
        writeFileSync(join(repo, rel), text);
      }
    };
    const patchOf = (...lines) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");
    const payload = (event, command, more = {}) => JSON.stringify({ session_id: "s", turn_id: "t", cwd: repo, hook_event_name: event, model: "m", permission_mode: "default", tool_name: "apply_patch", tool_input: { command }, ...(event === "PostToolUse" ? { tool_response: "Success. Updated files." } : {}), tool_use_id: "u", ...more });
    const pre = (command, options, more) => runHookStdin(payload("PreToolUse", command, more), { fileTimeoutMs: 0, ...options });
    const post = (command, options, more) => runHookStdin(payload("PostToolUse", command, more), { fileTimeoutMs: 0, ...options });
    const two = " .two { margin: 0; }";
    // [name, patch, files with the finding (denied before the edit, named after it), what is not checked before the edit, files after it]
    const table = [
      ["add", patchOf("*** Add File: src/new.css", `+${good}`, `+${bad}`), ["src/new.css"], null, { "src/new.css": `${good}\n${bad}\n` }],
      ["add, clean", patchOf("*** Add File: src/new.css", `+${good}`), [], null, { "src/new.css": `${good}\n` }],
      ["update", patchOf("*** Update File: src/a.css", "@@", ` ${good}`, "-.two { margin: 0; }", `+${bad}`), ["src/a.css"], null, { "src/a.css": `${good}\n${bad}\n.three { margin: 0; }\n` }],
      ["update, first hunk without @@", patchOf("*** Update File: src/a.css", ` ${good}`, `+${bad}`), ["src/a.css"], null, { "src/a.css": `${good}\n${bad}\n.two { margin: 0; }\n.three { margin: 0; }\n` }],
      ["update, @@ context picks the second place", patchOf("*** Update File: src/twin.css", "@@ .b {", "-  margin: 0;", "+  margin: 0; } .x:focus { outline: none;"), ["src/twin.css"], null, { "src/twin.css": ".a {\n  margin: 0;\n}\n.b {\n  margin: 0; } .x:focus { outline: none;\n}\n" }],
      ["update at the end of the file", patchOf("*** Update File: src/twin.css", "@@", "   margin: 0;", " }", `+${bad}`, "*** End of File"), ["src/twin.css"], null, { "src/twin.css": `${start["src/twin.css"]}${bad}\n` }],
      ["update, only added lines", patchOf("*** Update File: src/a.css", "@@", `+${bad}`), ["src/a.css"], null, { "src/a.css": `${start["src/a.css"]}${bad}\n` }],
      ["update, two hunks", patchOf("*** Update File: src/a.css", "@@", "-.two { margin: 0; }", "+.two { margin: 1px; }", "@@", "-.three { margin: 0; }", `+${bad}`), ["src/a.css"], null, { "src/a.css": `${good}\n.two { margin: 1px; }\n${bad}\n` }],
      ["update of a CRLF file", patchOf("*** Update File: src/crlf.css", "@@", two, `+${bad}`), ["src/crlf.css"], null, { "src/crlf.css": `${start["src/crlf.css"]}${bad}\n` }],
      ["CRLF patch", patchOf("*** Update File: src/a.css", "@@", two, `+${bad}`).replaceAll("\n", "\r\n"), ["src/a.css"], null, { "src/a.css": `${good}\n.two { margin: 0; }\n${bad}\n.three { margin: 0; }\n` }],
      ["update, quotes in the file are curly", patchOf("*** Update File: src/quotes.css", "@@", ' .q::before { content: "x"; }', `+${bad}`), ["src/quotes.css"], null, { "src/quotes.css": `${start["src/quotes.css"]}${bad}\n` }],
      ["update that takes the finding out", patchOf("*** Update File: src/old bad.css", "@@", `-${bad}`, `+${good}`), [], null, { "src/old bad.css": `${good}\n.two { margin: 0; }\n` }],
      ["a second finding next to an old one", patchOf("*** Update File: src/old bad.css", "@@", two, "+.y:focus { outline: none; }"), ["src/old bad.css"], null, { "src/old bad.css": `${start["src/old bad.css"]}.y:focus { outline: none; }\n` }],
      ["delete", patchOf("*** Delete File: src/old bad.css"), [], null, { "src/old bad.css": null }],
      ["move", patchOf("*** Update File: src/a.css", "*** Move to: src/moved é ü.css", "@@", two, `+${bad}`), ["src/moved é ü.css"], null, { "src/a.css": null, "src/moved é ü.css": `${good}\n.two { margin: 0; }\n${bad}\n.three { margin: 0; }\n` }],
      ["spaces and non-ASCII", patchOf("*** Add File: src/thư mục 1/日本 x.css", `+${bad}`), ["src/thư mục 1/日本 x.css"], null, { "src/thư mục 1/日本 x.css": `${bad}\n` }],
      ["environment line, several files", patchOf("*** Environment ID: local", "*** Add File: src/one.css", `+${bad}`, "*** Update File: src/a.css", "@@", two, `+${bad}`, "*** Delete File: src/twin.css", "*** Add File: src/ok.css", `+${good}`, "*** Update File: notes.md", "@@", "-x", "+y"), ["src/one.css", "src/a.css"], null, { "src/one.css": `${bad}\n`, "src/a.css": `${good}\n.two { margin: 0; }\n${bad}\n.three { margin: 0; }\n`, "src/twin.css": null, "src/ok.css": `${good}\n`, "notes.md": "y\n" }],
      ["the same file twice", patchOf("*** Add File: src/new.css", `+${bad}`, "*** Update File: src/new.css", "@@", `-${bad}`, `+${good}`), [], null, { "src/new.css": `${good}\n` }],
      ["added, then deleted", patchOf("*** Add File: src/new.css", `+${bad}`, "*** Delete File: src/new.css"), [], null, {}],
      ["only files DSAF does not check", patchOf("*** Update File: notes.md", "@@", "-not there", "+y", "*** Add File: run.sh", "+echo"), [], null, {}],
      ["ignored by the config", patchOf("*** Update File: src/ignored/i.css", "@@", ` ${good}`, `+${bad}`), [], null, { "src/ignored/i.css": `${good}\n${bad}\n` }],
      ["vendored", patchOf("*** Update File: vendor/v.css", "@@", ` ${good}`, `+${bad}`), [], null, { "vendor/v.css": `${good}\n${bad}\n` }],
      ["a hunk that does not fit", patchOf("*** Update File: src/a.css", "@@", " .gone {}", `+${bad}`), [], /src\/a\.css \(the patch does not fit the file as it is now\)/, {}],
      ["a hunk that does not fit, next to a finding", patchOf("*** Update File: src/a.css", "@@", " .gone {}", `+${bad}`, "*** Add File: src/new.css", `+${bad}`), ["src/new.css"], /src\/a\.css \(the patch does not fit/, { "src/new.css": `${bad}\n` }],
      ["update of a file that is not there", patchOf("*** Update File: src/none.css", "@@", " a", `+${bad}`), [], /src\/none\.css \(it is not there\)/, {}],
      ["indented end marker", ["*** Begin Patch", "*** Update File: src/a.css", "@@", ` ${good}`, `+${bad}`, " *** End Patch", ""].join("\n"), ["src/a.css"], null, { "src/a.css": `${good}\n${bad}\n.two { margin: 0; }\n.three { margin: 0; }\n` }],
    ];
    const contextOf = (out) => out.hookSpecificOutput?.additionalContext ?? "";
    for (const [name, patch, withFinding, notChecked, result] of table) {
      const label = `R14-agent-30: ${name}`;
      reset();
      const before = pre(patch);
      const decision = before.hookSpecificOutput;
      assert.equal(decision?.permissionDecision, withFinding.length > 0 ? "deny" : undefined, `${label}: before: ${JSON.stringify(before)}`);
      if (withFinding.length > 0) assert.equal(decision.permissionDecisionReason, decision.additionalContext, label);
      if (decision) assert.equal(decision.hookEventName, "PreToolUse", label);
      assert.deepEqual([...contextOf(before).matchAll(/\((\S.*?), line \d+\)/g)].map((m) => m[1]), withFinding, `${label}: before: ${contextOf(before)}`);
      if (notChecked) assert.match(contextOf(before), notChecked, label);
      else assert.ok(!contextOf(before).includes("not checked"), `${label}: ${contextOf(before)}`);
      if (withFinding.length === 0 && !notChecked) assert.deepEqual(before, {}, label);
      for (const [rel, text] of Object.entries(result)) {
        if (text === null) rmSync(join(repo, rel));
        else {
          mkdirSync(dirname(join(repo, rel)), { recursive: true });
          writeFileSync(join(repo, rel), text);
        }
      }
      const after = post(patch);
      assert.equal(after.hookSpecificOutput?.permissionDecision, undefined, label);
      const found = [...new Set([...contextOf(after).matchAll(/\((\S.*?), line \d+\)/g)].map((m) => m[1]))];
      assert.deepEqual(found, withFinding, `${label}: after: ${contextOf(after)}`);
      if (found.length > 0) assert.ok(contextOf(after).includes(RULE) && after.hookSpecificOutput.hookEventName === "PostToolUse", label);
      else if (!notChecked) assert.deepEqual(after, {}, label);
    }

    // What the hunks give is what the edit leaves on disk: a clean result before is a clean result after, so a finding on a line
    // that a hunk moved keeps its line number.
    reset();
    assert.match(contextOf(pre(table[2][1])), /src\/a\.css, line 2\)/);
    assert.match(contextOf(pre(table[9][1])), /src\/a\.css, line 3\)/);

    // An old finding is reported after an edit of its file, and does not stop an edit that leaves it.
    const leaves = patchOf("*** Update File: src/old bad.css", "@@", "-.two { margin: 0; }", "+.two { margin: 1px; }");
    assert.deepEqual(pre(leaves), {});
    assert.match(contextOf(post(leaves)), /src\/old bad\.css, line 1\)/);

    // A patch that cannot be read is never denied; after an edit, the files that it names up to there are checked.
    writeFileSync(join(repo, "src/new.css"), `${bad}\n`);
    for (const [patch, why] of [
      ["", /the patch \(it has no '\*\*\* Begin Patch' line\)/],
      [`*** Begin Patch\n*** Add File: src/new.css\n+${bad}`, /the rest of the patch \(it has no '\*\*\* End Patch' line\)/],
      [patchOf("*** Add File: src/new.css", `+${bad}`, "*** Rename File: x"), /the rest of the patch \(line 4 is not a file header\)/],
      [patchOf("*** Add File: src/new.css", `+${bad}`, "*** Update File: src/a.css", "@@", "*** nothing"), /the rest of the patch \(line 6 is not a hunk\)/],
      [undefined, /the patch \(it has no/],
      [["apply_patch"], /the patch \(it has no/],
    ]) {
      for (const out of [pre(patch), pre(patch, { gate: "pre-edit" }), post(patch)]) {
        assert.equal(out.hookSpecificOutput.permissionDecision, undefined, String(patch));
        assert.match(contextOf(out), why);
      }
      assert.equal(contextOf(post(patch)).includes(RULE), String(patch).includes("new.css"), String(patch));
      assert.equal(contextOf(pre(patch)).includes(RULE), false);
    }

    // The guards of a single edit hold: a link, a path out of the repository through one, a size limit. Named, not denied.
    reset();
    writeFileSync(join(scratch, "r14-codex-out.css"), `${bad}\n`);
    if (trySymlink(join(scratch, "r14-codex-out.css"), join(repo, "src/link.css"), "file")) {
      const link = patchOf("*** Update File: src/link.css", "@@", ` ${bad}`, "+.y:focus { outline: none; }");
      for (const out of [pre(link), post(link)]) {
        assert.equal(out.hookSpecificOutput.permissionDecision, undefined);
        assert.match(contextOf(out), /not checked: src\/link\.css \(/);
        assert.equal(contextOf(out).includes(RULE), false);
      }
    }
    const big = patchOf("*** Update File: src/a.css", "@@", two, `+${bad}`, "*** Add File: src/b.css", `+${bad}`);
    for (const run of [pre, post]) {
      const out = run(big, { maxFileBytes: 45 });
      writeFileSync(join(repo, "src/b.css"), `${bad}\n`);
      assert.match(contextOf(out), /src\/b\.css, line 1\)/);
      assert.match(contextOf(out), /not checked: src\/a\.css \(/);
    }
    // One time budget for the whole patch: the files after it are named.
    assert.match(contextOf(post(big, { fileTimeoutMs: 1e-6 })), /not checked: src\/a\.css \(.*src\/b\.css \(/);
    assert.equal(pre(big, { fileTimeoutMs: 1e-6 }).hookSpecificOutput.permissionDecision, undefined, "a file that was not checked is not denied");
    // Many findings and many files stay one short message.
    const many = patchOf(...Array.from({ length: 40 }, (_, i) => [`*** Add File: src/m${i}.css`, `+${bad}`]).flat());
    const manyText = contextOf(pre(many));
    assert.match(manyText, /on 40 files: 40 finding\(s\)/);
    assert.match(manyText, /\(\+30 more\)/);
    assert.ok(manyText.length < 8000, String(manyText.length));
    assert.match(contextOf(post(many)), /not checked: .*\(\+30 more\)/);
    assert.match(contextOf(pre(many, {}, { tool_target_is_remote: true })), /on another machine/);
    // Other tiers: a Reflex finding is told, not denied, and without the "allow" that Codex counts as a failed hook.
    const reflex = pre(patchOf("*** Add File: src/r.css", "+.r { color: #ff00aa; }"), { tier: "all" });
    assert.match(contextOf(reflex), /\[REFLEX\]/);
    assert.equal(reflex.hookSpecificOutput.permissionDecision, undefined);

    // The commands that `hook install --agent codex` writes and the docs show, run by a shell with such a payload.
    if (process.platform !== "win32") {
      reset();
      installAgentHook({ agent: "codex", dir: repo, local: true, gate: "both" });
      const docs = readFileSync(new URL("../../docs/ai-agents.md", HOOK_MODULE_URL), "utf8");
      const [, shown] = /```json\s*(\{\s*"hooks"[^`]*)```/.exec(docs);
      const plain = join(scratch, "r14-codex-docs");
      mkdirSync(plain);
      installAgentHook({ agent: "codex", dir: plain, gate: "both" });
      const withoutLabel = (config) => JSON.stringify(config, (key, value) => (key === "statusMessage" ? undefined : value)).replace(/@\d[\d.]*(?= )/g, "@V");
      assert.equal(withoutLabel(JSON.parse(shown)), withoutLabel(JSON.parse(readFileSync(join(plain, ".codex/hooks.json"), "utf8"))), "the docs show what is installed");
      const { hooks } = JSON.parse(readFileSync(join(repo, ".codex/hooks.json"), "utf8"));
      const add = table[0][1];
      const run = (event, input) => {
        const [{ matcher, hooks: [hook] }] = hooks[event];
        assert.ok(["Edit", "Write"].some((alias) => new RegExp(matcher).test(alias)), "Codex offers apply_patch, Edit and Write to the matcher");
        const res = spawnSync("/bin/sh", ["-c", hook.command], { cwd: repo, input, encoding: "utf8", env: { ...process.env, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` } });
        assert.equal(res.status, 0, res.stderr);
        return JSON.parse(res.stdout);
      };
      assert.equal(run("PreToolUse", payload("PreToolUse", add)).hookSpecificOutput.permissionDecision, "deny");
      assert.deepEqual(run("PreToolUse", payload("PreToolUse", table[1][1])), {});
      writeFileSync(join(repo, "src/new.css"), `${good}\n${bad}\n`);
      assert.match(contextOf(run("PostToolUse", payload("PostToolUse", add))), /src\/new\.css, line 2\)/);
      // Over the limit for a payload: told, not denied.
      const huge = run("PreToolUse", payload("PreToolUse", patchOf("*** Add File: src/new.css", `+${"x".repeat(60_000_000)}`)));
      assert.equal(huge.hookSpecificOutput.permissionDecision, undefined, JSON.stringify(huge).slice(0, 300));
      assert.match(contextOf(huge), /exceeds/);
    }
  });

  section("r14-agent-33", () => {
    // R14-agent-33: before the edit, a patch is judged as a whole: against the project as the patch leaves it, and only for what
    // no file had before.
    const dir = join(scratch, "r14-patch");
    const button = (name) => `import './Button.css';\nexport const Button = () => <button className="${name} outline-none">Go</button>;\n`;
    const ring = (name) => `.${name}:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }\n`;
    const twice = '<!doctype html>\n<html lang="en"><head><title>t</title></head><body>\n<p>hello</p>\n<div id="a">1</div>\n<div id="a">2</div>\n</body></html>\n';
    const add = (path, text) => [`*** Add File: ${path}`, ...text.trimEnd().split("\n").map((l) => `+${l}`)];
    const swap = (path, from, to) => [`*** Update File: ${path}`, "@@", ...from.trimEnd().split("\n").map((l) => `-${l}`), ...to.trimEnd().split("\n").map((l) => `+${l}`)];
    const both = { "src/Button.tsx": button("btn"), "src/Button.css": ring("btn") };
    const touch = swap("src/Button.tsx", "import './Button.css';", "import React from 'react';");
    const naked = ["dsaf/no-outline-none-naked"];
    const image = '<img src="a.png">';
    const run = (files, patch, { cwd = dir, ...options } = {}) => {
      rmSync(dir, { recursive: true, force: true });
      for (const [rel, text] of Object.entries({ "package.json": "{}", ...files })) {
        mkdirSync(dirname(join(dir, rel)), { recursive: true });
        writeFileSync(join(dir, rel), text);
      }
      const listed = () => readdirSync(dir, { recursive: true }).sort().join();
      const before = listed();
      const command = ["*** Begin Patch", ...patch, "*** End Patch"].join("\n");
      const { hookSpecificOutput: out } = runHookStdin(JSON.stringify({ cwd, hook_event_name: "PreToolUse", tool_name: "apply_patch", tool_input: { command } }), { fileTimeoutMs: 0, ...options });
      assert.equal(listed(), before, "the disk is read again as it is");
      return { denied: out?.permissionDecision === "deny", text: out?.additionalContext ?? "", rules: [...(out?.additionalContext ?? "").matchAll(/\] (dsaf\/\S+) \((.+?), line/g)].map((m) => `${m[1]} ${m[2]}`) };
    };
    for (const [name, files, patch, rules] of [
      ["component and stylesheet are new", {}, [...add("src/Button.tsx", button("btn")), ...add("src/Button.css", ring("btn"))], []],
      ["the same, stylesheet first", {}, [...add("src/new/Button.css", ring("btn")), ...add("src/new/Button.tsx", button("btn"))], []],
      ["a class gets another name in both", both, [...swap("src/Button.tsx", button("btn"), button("button")), ...swap("src/Button.css", ring("btn"), ring("button"))], []],
      ["the stylesheet moves", both, ["*** Update File: src/Button.css", "*** Move to: src/styles/b.css", ...touch], []],
      ["the stylesheet goes, the component is edited", both, [...touch, "*** Delete File: src/Button.css"], [`${naked} src/Button.tsx`]],
      ["the stylesheet goes, the component is not in the patch", both, ["*** Delete File: src/Button.css"], [`${naked} src/Button.tsx`]],
      ["the focus style goes, the component is not in the patch", both, swap("src/Button.css", ring("btn"), ".btn { color: inherit; }"), [`${naked} src/Button.tsx`]],
      ["the stylesheet goes, another one has the class too", { ...both, "src/all.css": ring("btn") }, ["*** Delete File: src/Button.css"], []],
      ["the stylesheet goes, the component had the finding already", { ...both, "src/Button.tsx": button("x") }, ["*** Delete File: src/Button.css"], []],
      ["a finding moves to another file", { "a.html": `<p>a</p>\n${image}\n` }, [...swap("a.html", image, "<p>b</p>"), ...add("b.html", image)], []],
      ["a finding is copied to another file", { "a.html": `<p>a</p>\n${image}\n` }, add("b.html", image), ["dsaf/a11y-image-alt b.html"]],
      ["a line above two equal ids", { "dsaf.config.json": '{"profile":"strict"}', "s.html": twice }, swap("s.html", "<p>hello</p>", "<p>hello</p>\n<p>world</p>"), []],
      ["the config of the patch counts", {}, [...add("dsaf.config.json", '{"ignores":["gen/**"]}'), ...add("gen/a.html", image), ...add("b.html", image)], ["dsaf/a11y-image-alt b.html"]],
      ["the config of the patch is gone", { "dsaf.config.json": '{"ignores":["gen/**"]}' }, ["*** Delete File: dsaf.config.json", ...add("gen/a.html", image)], ["dsaf/a11y-image-alt gen/a.html"]],
    ]) {
      const got = run(files, patch);
      assert.deepEqual([got.rules, got.denied], [rules, rules.length > 0], `R14-agent-33: ${name}: ${got.text}`);
    }
    // R14-agent-34: an old finding of another file answers for the same source text only, and for one finding.
    const close = "export const Close = () => <button onClick={close}><XIcon /></button>;";
    const danger = 'export const Danger = () => <button className="danger" onClick={removeAll}><TrashIcon /></button>;';
    const [link, trap] = ['export const A = () => <a className="outline-none" href="/">Home</a>;', 'export const B = () => <button className="outline-none">Go</button>;'];
    const block = (icon) => `export const X = () => (\n  <button>\n    <${icon} />\n  </button>\n);`;
    const denied = (rule, path) => [`dsaf/${rule} ${path}`];
    for (const [name, files, patch, rules] of [
      ["one is fixed, another file gets another one", { "Close.tsx": close }, [...swap("Close.tsx", close, close.replace("<button", '<button aria-label="Close"')), ...add("Danger.tsx", danger)], 1],
      ["one is deleted, another file gets another one", { "Close.tsx": close }, ["*** Delete File: Close.tsx", ...add("Danger.tsx", danger)], 1],
      ["an image", { "a.html": image }, [...swap("a.html", image, '<img src="a.png" alt="">'), ...add("b.html", '<img src="chart.png">')], denied("a11y-image-alt", "b.html")],
      ["an outline", { "A.tsx": link }, [...swap("A.tsx", link, link.replace("outline-none", "")), ...add("B.tsx", trap)], [`${naked} B.tsx`]],
      ["the tag is the same, what is in it is not", { "a/X.tsx": block("XIcon") }, ["*** Delete File: a/X.tsx", ...add("b/X.tsx", block("TrashIcon"))], 1],
      ["a component moves", { "a/X.tsx": block("XIcon") }, ["*** Delete File: a/X.tsx", ...add("b/X.tsx", `// moved\n${block("XIcon")}`)], []],
      ["one moves, with a copy", { "a.html": `<p>a</p>\n${image}\n` }, [...swap("a.html", image, "<p>b</p>"), ...add("b.html", `${image}\n<p>c</p>\n${image}`)], denied("a11y-image-alt", "b.html")],
      ["one moves to two files", { "a.html": `<p>a</p>\n${image}\n` }, [...swap("a.html", image, "<p>b</p>"), ...add("b.html", image), ...add("c.html", image)], denied("a11y-image-alt", "c.html")],
      ["one moves, and its file gets another one", { "a.html": `<p>a</p>\n${image}\n` }, [...swap("a.html", image, '<img src="z.png">'), ...add("b.html", image)], denied("a11y-image-alt", "a.html")],
      ["one is edited where it is", { "a.html": `<p>a</p>\n${image}\n` }, swap("a.html", image, '<img src="z.png">'), []],
      // Only the file that uses the class is a reason to look outside the patch.
      ["other names hold the name of the class", { ...both, "src/Other.tsx": 'export const O = () => <a className="btn-2 xbtn outline-none" href="/">x</a>;' }, swap("src/Button.css", ring("btn"), ".x { color: inherit; }"), [`${naked} src/Button.tsx`]],
    ]) {
      const got = run(files, patch);
      assert.deepEqual([rules === 1 ? got.rules.length : got.rules, got.denied], [rules, rules === 1 || rules.length > 0], `R14-agent-34: ${name}: ${got.text}`);
    }
    // R14-agent-34: a path in another case than on the disk, with a repository and without one.
    writeFileSync(join(scratch, "r14-Case"), "");
    if (existsSync(join(scratch, "r14-case"))) {
      for (const git of [{}, { ".git/HEAD": "ref: refs/heads/main\n" }]) {
        for (const patch of [swap("src/button.tsx", button("btn"), button("btn").replace(" outline-none", "")), ["*** Delete File: src/button.tsx"]]) {
          const got = run({ ...both, ...git }, ["*** Delete File: src/Button.css", ...patch]);
          assert.deepEqual([got.text, got.denied], ["", false], "R14-agent-34: another case");
        }
      }
    }
    // R14-agent-34: files beside the directory that Codex runs in, with a repository and without one.
    for (const git of [{}, { ".git/HEAD": "ref: refs/heads/main\n" }]) {
      const cwd = join(dir, "app");
      const got = run({ "app/x.txt": "", ...git }, [...add("../src/Button.tsx", button("n")), ...add("../src/Button.css", ring("n"))], { cwd });
      assert.deepEqual([got.text, got.denied], ["", false], "R14-agent-34: beside cwd");
      assert.equal(run({ "app/x.txt": "", ...both, ...git }, ["*** Delete File: ../src/Button.css"], { cwd }).denied, true, "R14-agent-34: beside cwd, deleted");
    }

    // What is not looked through is said, and is no reason to deny.
    const many = Object.fromEntries(Array.from({ length: 2001 }, (_, i) => [`src/a/${i}.css`, ""]));
    const capped = run({ ...many, "src/z.css": ring("btn") }, ["*** Delete File: src/z.css"]);
    assert.deepEqual([capped.denied, capped.rules], [false, []]);
    assert.match(capped.text, /not checked: other files \(too many to look for \.btn, whose focus style this patch takes away\)/);

    // The identity of a finding holds no line number, for every rule that has a fixture.
    const fixtures = fileURLToPath(new URL("../../tests/rules", HOOK_MODULE_URL));
    const rulesSeen = new Set();
    for (const rule of readdirSync(fixtures)) {
      const from = join(fixtures, rule, "invalid");
      for (const name of existsSync(from) ? readdirSync(from).filter((f) => /\.(?:css|scss|less|html|jsx|tsx|vue|svelte|astro|mdx)$/.test(f)) : []) {
        const text = readFileSync(join(from, name), "utf8");
        const keys = (content) => scanUiContent(content, name, { tier: "all", fileDir: from }).active.map((f) => (rulesSeen.add(f.ruleId), buildFindingKey({ ...f, file: "x" }))).sort();
        assert.deepEqual(keys(`\n${text}`), keys(text), `R14-agent-33: ${rule}/${name}`);
      }
    }
    assert.ok(rulesSeen.size > 50, String(rulesSeen.size));
  });

  section("r14-agent-36", () => {
    // R14-agent-36: the pre-edit gate of Claude Code and Cursor denies an edit only for a finding that the edit adds.
    const file = join(scratch, "r14-pre-edit", "a.html");
    const image = '<img src="a.png">';
    mkdirSync(dirname(file));
    writeFileSync(join(dirname(file), "package.json"), "{}");
    const start = `<p>one</p>\n${image}\n<p>two</p>\n`;
    const gate = (tool, input, options = {}) => runHookStdin(JSON.stringify({ cwd: dirname(file), hook_event_name: "PreToolUse", tool_name: tool, tool_input: { file_path: file, ...input } }), { gate: "pre-edit", fileTimeoutMs: 0, ...options });
    for (const [name, tool, input, denied] of [
      ["an edit beside it", "Edit", { old_string: "one", new_string: "1" }, false],
      ["a line above it", "Edit", { old_string: "<p>one</p>", new_string: "<p>one</p>\n<p>more</p>" }, false],
      ["it is edited and stays", "Edit", { old_string: "a.png", new_string: "b.png" }, false],
      ["it is fixed", "Edit", { old_string: image, new_string: '<img src="a.png" alt="">' }, false],
      ["a second one", "Edit", { old_string: "<p>two</p>", new_string: image }, true],
      ["the whole file, unchanged findings", "Write", { content: `${start}<p>three</p>\n` }, false],
      ["the whole file, one more", "Write", { content: `${start}<img src="c.png">\n` }, true],
      ["several edits", "MultiEdit", { edits: [{ old_string: "one", new_string: "1" }, { old_string: "two", new_string: "2" }] }, false],
      ["several edits, one more", "MultiEdit", { edits: [{ old_string: "one", new_string: "1" }, { old_string: "<p>two</p>", new_string: image }] }, true],
    ]) {
      writeFileSync(file, start);
      const out = gate(tool, input);
      assert.equal(out.hookSpecificOutput?.permissionDecision, denied ? "deny" : undefined, `R14-agent-36: ${name}: ${JSON.stringify(out)}`);
      if (denied) assert.match(out.hookSpecificOutput.additionalContext, /: 1 finding\(s\)/, `R14-agent-36: ${name}: only the new one is named`);
      assert.equal(gate(tool, input, { format: "cursor" }).permission, denied ? "deny" : undefined, `R14-agent-36: Cursor: ${name}`);
    }
    // After the edit the old finding is reported, and a new file has none.
    assert.match(runHookStdin(JSON.stringify({ cwd: dirname(file), hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: file } }), { fileTimeoutMs: 0 }).hookSpecificOutput.additionalContext, /a11y-image-alt/);
    rmSync(file);
    assert.equal(gate("Write", { content: start }).hookSpecificOutput.permissionDecision, "deny");
  });

  section("r14-agent-31", () => {
    // R14-agent-31: on Windows a client gives a hook to cmd.exe or to Git Bash, so a path is read as either of them reads it.
    // A stand-in for Windows, so this runs on every system.
    const N = "npx -y @cyberskill/dsaf hook stdin";
    const home = homedir();
    const files = ["C:\\repo\\node_modules\\@cyberskill\\dsaf\\bin\\dsaf.mjs", "C:\\repo\\my dir\\dsaf-hook.mjs", "C:\\repo\\.claude\\skills\\dsaf\\scripts\\dsaf-hook.mjs", "C:\\Program Files\\nodejs\\node.exe", "C:\\npm\\dsaf.cmd", "\\\\server\\share\\dsaf-hook.mjs", `${home}\\.local\\bin\\dsaf.exe`, "C:\\repo\\.claude\\skills"];
    const there = new Set(files.map((f) => win32.normalize(f).toLowerCase()));
    const skill = ".claude\\skills\\dsaf\\scripts\\dsaf-hook.mjs";
    const alive = [
      "node .\\node_modules\\@cyberskill\\dsaf\\bin\\dsaf.mjs hook stdin", "node node_modules\\@cyberskill\\dsaf\\bin\\dsaf.mjs hook stdin", "node ./node_modules/@cyberskill/dsaf/bin/dsaf.mjs hook stdin", "node .\\node_modules/@cyberskill/dsaf\\bin/dsaf.mjs hook stdin",
      "node C:\\repo\\node_modules\\@cyberskill\\dsaf\\bin\\dsaf.mjs hook stdin", "node C:\\repo/node_modules\\@cyberskill/dsaf/bin/dsaf.mjs hook stdin", "node c:/repo/node_modules/@cyberskill/dsaf/bin/dsaf.mjs hook stdin", "node /c/repo/node_modules/@cyberskill/dsaf/bin/dsaf.mjs hook stdin",
      `node "C:\\repo\\my dir\\dsaf-hook.mjs" stdin`, `node "C:\\\\repo\\\\my dir\\\\dsaf-hook.mjs" stdin`, `node ".\\my dir\\dsaf-hook.mjs" stdin`, `node 'C:\\repo\\my dir\\dsaf-hook.mjs' stdin`,
      `"C:\\Program Files\\nodejs\\node.exe" ${skill} stdin`, `"C:\\Program Files\\nodejs\\node" ${skill} stdin`, `"/c/Program Files/nodejs/node" ${skill} stdin`, "C:\\npm\\dsaf hook stdin", "C:\\npm\\dsaf.cmd hook stdin", "/c/npm/dsaf hook stdin",
      `node "\\\\server\\share\\dsaf-hook.mjs" stdin`, "node \\\\server\\share\\dsaf-hook.mjs stdin", `node "\\\\\\\\server\\\\share\\\\dsaf-hook.mjs" stdin`,
      `node "$CLAUDE_PROJECT_DIR/.claude/skills/dsaf/scripts/dsaf-hook.mjs" stdin`, `node "$CLAUDE_PROJECT_DIR\\${skill}" stdin`, `node "%CLAUDE_PROJECT_DIR%\\${skill}" stdin`, `node %CLAUDE_PROJECT_DIR%\\${skill} stdin`,
      "%USERPROFILE%\\.local\\bin\\dsaf hook stdin", `"$HOME/.local/bin/dsaf" hook stdin`, "~/.local/bin/dsaf hook stdin", "%APPDATA%\\npm\\dsaf.cmd hook stdin",
      `cmd /c node ${skill} stdin`, `cmd.exe /d /c "node ${skill} stdin"`, `"/usr/bin/bash.exe" -c "${N}"`, `bash.exe -c "node ./.claude/skills/dsaf/scripts/dsaf-hook.mjs stdin"`, `cd /d C:\\repo\\.claude\\skills && node dsaf\\scripts\\dsaf-hook.mjs stdin`,
      `[ -f /c/repo/gone.mjs ] || ${N}`, `cd /d C:\\gone && ${N}`, `if exist C:\\gone\\dsaf-hook.mjs (node C:\\gone\\dsaf-hook.mjs stdin) else (${N})`, `/usr/bin/env ${N}`, `node ${skill} stdin 2>nul`,
    ];
    const dead = [
      "node .\\gone\\dsaf-hook.mjs stdin", "node C:\\gone\\dsaf-hook.mjs stdin", "node /c/gone/dsaf-hook.mjs stdin", "node /opt/gone/dsaf-hook.mjs stdin", `node "C:\\my gone\\dsaf-hook.mjs" stdin`, `node "\\\\server\\gone\\dsaf-hook.mjs" stdin`, `node "%CLAUDE_PROJECT_DIR%\\gone\\dsaf-hook.mjs" stdin`, "%USERPROFILE%\\gone\\dsaf hook stdin",
      "C:\\gone\\dsaf hook stdin", `C:\\gone\\node ${skill} stdin`, `[ -f /c/gone/x ] && ${N}`, `node "%CLAUDE_PROJECT_DIR%\\gone\\dsaf-hook.mjs" stdin 2>nul`, `cmd /c "node C:\\gone\\dsaf-hook.mjs stdin"`,
    ];
    const foreign = ["node .\\node_modules\\@other\\dsaf\\bin\\dsaf.mjs hook stdin", "node C:\\repo\\node_modules\\other\\skills\\dsaf\\scripts\\dsaf-hook.mjs stdin", "node .\\node_modules\\@cyberskill\\dsaf\\..\\..\\@other\\dsaf\\bin\\dsaf.mjs hook stdin"];
    const wrong = [];
    const check = (command, dir, want) => {
      const got = [isDsafHookCmd(command), want[0] ? typeof deadHookPath(command, dir) : "object"];
      if (got.join() !== want.join()) wrong.push(`${command}: ${got}, not ${want}`);
    };
    const real = { ...hookHost };
    Object.assign(hookHost, { windows: true, exists: (path) => there.has(win32.normalize(path).toLowerCase()) });
    try {
      for (const command of alive) check(command, "C:\\repo", [true, "object"]);
      for (const command of dead) check(command, "C:\\repo", [true, "string"]);
      for (const command of foreign) check(command, "C:\\repo", [false, "object"]);
      // A shell splits a path with a space that comes from a variable without quotes.
      check("node %CLAUDE_PROJECT_DIR%\\dsaf-hook.mjs stdin", "C:\\repo\\my dir", [true, "string"]);
    } finally {
      Object.assign(hookHost, real);
    }
    // Elsewhere a path written for Windows is not known, so it is not called dead, and the hook is still DSAF's.
    if (process.platform !== "win32") for (const command of [alive[0], alive[4], dead[0], dead[1]]) check(command, scratch, [true, "object"]);
    assert.deepEqual(wrong, [], "R14-agent-31: a hook path on Windows");
  });

  section("r14-agent-19", () => {
    // R14-agent-19: another program's config keeps its layout, and a number that JavaScript cannot hold is not changed.
    const dir = join(scratch, "r14-layout");
    const file = join(dir, ".claude/settings.json");
    mkdirSync(join(file, ".."), { recursive: true });
    const body = (indent, eol, n) => `{${eol}${indent}"n": ${n},${eol}${indent}"list": [${eol}${indent}${indent}1${eol}${indent}]${eol}}`;
    for (const [indent, eol, end, bom] of [["\t", "\n", "\n", ""], ["    ", "\r\n", "\r\n", ""], ["  ", "\n", "", "\uFEFF"]]) {
      const before = bom + body(indent, eol, 1) + end;
      writeFileSync(file, before);
      installAgentHook({ agent: "claude", dir });
      const after = readFileSync(file, "utf8");
      assert.ok(after.startsWith(before.slice(0, before.lastIndexOf("]") + 1)), `R14-agent-19: ${JSON.stringify(after)}`);
      assert.ok(after.endsWith(`}${end}`) && (eol === "\r\n") === /\r\n/.test(after) && !/[^\r]\n/.test(eol === "\r\n" ? after : ""));
    }
    for (const n of ["12345678901234567890", "1e400", "0.1234567890123456789"]) {
      writeFileSync(file, body("\t", "\n", n));
      assert.throws(() => installAgentHook({ agent: "claude", dir }), (e) => e.message.includes(n) && e.message.includes("settings.json"), n);
      assert.equal(readFileSync(file, "utf8"), body("\t", "\n", n), "the file stays");
    }
    for (const n of ["1.0", "10e-1", "-0", "1E3", "9007199254740991", "0.10", '"12345678901234567890"']) {
      writeFileSync(file, body("\t", "\n", n));
      installAgentHook({ agent: "claude", dir });
      assert.ok(readFileSync(file, "utf8").includes("dsaf"), n);
    }
  });

  section("r14-agent-13", () => {
    // R14-agent-13: vm refuses a fractional limit and one of 2^32 or more, so the scan failed instead of being limited.
    for (const fileTimeoutMs of [2 ** 31, 2 ** 40, 1e300, 60_000.5]) {
      assert.deepEqual(checkTarget(badCss, { tier: "floor", fileTimeoutMs }).counts, checkTarget(badCss, { tier: "floor" }).counts, `R14-agent-13: ${fileTimeoutMs}`);
    }
  });

  section("r1", () => {
    // 6. Round 1 regressions: nested outline line offset, --btn-transition / border-width: 100vw,
    // static border / box-shadow: none / outline-0, nested .js .reveal, JSX <video> expressions, --tier=all
    const regHookCss = join(scratch, "reg-hook.css");
    writeFileSync(
      regHookCss,
      [
        ":root { --btn-transition: all; --drawer-width: 100vw; }",
        ".ok-border { border-width: 100vw; }",
        ".js { .reveal { opacity: 0; } }",
        ".btn:focus-visible {\n  & .icon { color: #111; }\n  outline: none;\n}",
        "input { border: 1px solid #ccc; outline: none; }",
        ".ghost:focus { outline: none; box-shadow: none; }",
      ].join("\n")
    );
    const regHookRes = checkFile(regHookCss, { tier: "floor", displayPath: "reg-hook.css" });
    assert.equal(regHookRes.counts.floor, 3, "Must flag nested outline (L6), input border+outline (L7), and ghost box-shadow:none (L8), without FP on custom props/border-width/.js .reveal");
    assert.equal(regHookRes.active[0].line, 6, "Nested rule line number must match actual file line 6");

    const regHookTsx = join(scratch, "reg-hook.tsx");
    writeFileSync(
      regHookTsx,
      [
        `export function V() {`,
        `  return (`,
        `    <div>`,
        `      <video autoPlay={false} src="a.mp4"><track kind="captions" src="c.vtt" /></video>`,
        `      <video autoPlay onEnded={() => ok()} muted src="b.mp4" />`,
        `      <video autoPlay muted={false} src="c.mp4" />`,
        `      <button className="border-gray-300 outline-none">A</button>`,
        `      <button className="focus:outline-0">B</button>`,
        `      <button className="hover:bg-[#ef4444]">C</button>`,
        `    </div>`,
        `  );`,
        `}`,
      ].join("\n")
    );
    const regTsxRes = checkFile(regHookTsx, { tier: "all", displayPath: "reg-hook.tsx" });
    assert.equal(regTsxRes.counts.floor, 3, "Must catch muted={false}, border-gray-300+outline-none, and focus:outline-0 without FP on autoPlay={false} or onEnded arrow");
    assert.equal(regTsxRes.counts.reflex, 1, "Must catch hover:bg-[#ef4444] under --tier all");
    assert.equal(parseFlagArgs(["check", ".", "--tier=all"]).flags.tier, "all");
    assert.deepEqual(runHookStdin(JSON.stringify({ tool_input: { file_path: scratch } })), {}, "Directory path in stdin hook must fail open");
  });

  section("r2", () => {
    // 7. Round 2 regressions: quoted braces, custom-prop & cascade focus order, outline: 0px, nested :has(:is),
    // BEM --tier all, bare focus-visible:ring, transition-all-fast, url(#fade), Array hooks, bare --sarif validation
    const r2Css = join(scratch, "r2-hook.css");
    writeFileSync(
      r2Css,
      [
        '.badge::after { content: "}"; outline: none; }',
        ".custom-shadow:focus { --btn-box-shadow: 0 2px 4px #000; outline: none; }",
        ".cascade-ok:focus-visible { outline: none; outline: 2px solid var(--ring); }",
        ".cascade-bad:focus-visible { outline: 2px solid var(--ring); outline: none; }",
        ".zero-px:focus-visible { outline: 0px; }",
        ".btn--primary:hover { color: #ff00aa; }",
        ".icon { clip-path: url(#fade); }",
      ].join("\n")
    );
    const r2ExtCss = join(scratch, "r2-ext-ds.css");
    writeFileSync(r2ExtCss, ".ds-nested:has(:is(input, select):focus-visible) { border-color: #14243D; }\n");
    writeFileSync(join(scratch, "r2-nested-consumer.css"), ".ds-nested input:focus-visible { outline: none; }\n");
    assert.equal(
      checkFile(join(scratch, "r2-nested-consumer.css"), { tier: "floor", dsCss: [r2ExtCss] }).counts.floor,
      0,
      "External --ds-css :has(:is(...):focus-visible) must satisfy nested focus wrapper"
    );
    const r2Res = checkFile(r2Css, { tier: "all", displayPath: "r2-hook.css" });
    assert.equal(r2Res.counts.floor, 4, "Quoted brace (L1), custom-prop focus (L2), cascade-bad (L4), and outline: 0px (L5) must all fail while cascade-ok (L3) passes");
    assert.equal(r2Res.counts.reflex, 1, "BEM .btn--primary:hover #ff00aa must be flagged without flagging url(#fade)");

    const r2Tsx = join(scratch, "r2-hook.tsx");
    writeFileSync(
      r2Tsx,
      [
        `<button className="outline-none focus-visible:ring">Ring</button>`,
        `<div className="transition-all-fast" />`,
        `<div className="\ntransition-all\n" />`,
      ].join("\n")
    );
    const r2TsxRes = checkFile(r2Tsx, { tier: "all", displayPath: "r2-hook.tsx" });
    assert.equal(r2TsxRes.counts.floor, 1, "Only exact transition-all on L4 must trigger; bare focus-visible:ring and transition-all-fast must pass");
    assert.equal(r2TsxRes.active[0].line, 4, "Tailwind transition-all after leading newline must report line 4");
    assert.throws(() => parseFlagArgs(["check", ".", "--sarif"]), /--sarif/);
    const arrHookProj = join(scratch, "arr-hook-proj");
    mkdirSync(join(arrHookProj, ".claude"), { recursive: true });
    writeFileSync(join(arrHookProj, ".claude/settings.json"), JSON.stringify({ hooks: [] }));
    installAgentHook({ agent: "claude", dir: arrHookProj });
    assert.ok(Array.isArray(JSON.parse(readFileSync(join(arrHookProj, ".claude/settings.json"), "utf8")).hooks.PostToolUse));
  });

  section("r3", () => {
    // 8. Round 3 regressions: outline shorthand/outline-color, quoted video attrs, &--primary, multiline transition,
    // reveal variants, template className, skips/has boundary, quoted header/url("#fade"), single-file SARIF path
    const r3HookDir = join(scratch, "r3-hook/sub");
    mkdirSync(join(r3HookDir, "../src"), { recursive: true });
    mkdirSync(join(scratch, "r3-hook/dsaf-audit-output"), { recursive: true });
    writeFileSync(join(scratch, "r3-hook/dsaf-audit-output/skip.css"), ".bad { transition: all 200ms; }\n");
    const r3Css = join(scratch, "r3-hook/src/r3.css");
    writeFileSync(
      r3Css,
      [
        ".a:focus-visible { outline: 0 none; }",
        ".b:focus-visible { outline: 0 solid transparent; }",
        ".c:focus-visible { outline: none; outline-color: var(--ring); }",
        ".d:focus-visible { outline: none; outline-style: solid; outline-color: var(--ring); }",
        ".mt { transition: opacity 150ms ease,\n  width 200ms ease; }",
        '[data-reveal="up"] { opacity: 0; }',
        "section.reveal { opacity: 0 !important; }",
        "main:focus button { outline: none; }",
        "#app:focus-within { outline: none; }",
        ".card:has(.input-icon:focus-visible) { outline: 2px solid blue; }",
        ".input:focus-visible { outline: none; }",
        '.btn { &--primary:hover { color: #ff00aa; } }',
        '.icon { clip-path: url("#fade"); }',
        '.bg { background: #123456 url("x-{1}.png"); }',
        '#feed[data-x="a;b"] { color: var(--ink); }',
      ].join("\n")
    );
    const r3HookCssRes = checkFile(r3Css, { tier: "all", displayPath: "src/r3.css" });
    assert.equal(r3HookCssRes.counts.floor, 9, "Must catch compound 0 none, 0 transparent, outline-color without style, multiline width transition, both reveals, main:focus button, #app:focus-within, unrelated :has");
    assert.equal(r3HookCssRes.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 2, "Must catch &--primary #ff00aa and url({) #123456 while skipping url(#fade) & #feed[data-x]");
    assert.ok(!r3HookCssRes.active.some((f) => /#feed|#fade/i.test(f.message)), "Must not flag url(#fade) or #feed");
    const r3Tsx = join(scratch, "r3-hook/src/r3.tsx");
    writeFileSync(
      r3Tsx,
      [
        `<video src="/videos/autoplay-hero.mp4"><track kind="captions" src="c.vtt" /></video>`,
        `<video autoplay poster="/img/muted.jpg" src="a.mp4"></video>`,
        "<button className={`px-4\noutline-none`}>Go</button>",
      ].join("\n")
    );
    const r3HookTsxRes = checkFile(r3Tsx, { tier: "all", displayPath: "src/r3.tsx" });
    assert.equal(r3HookTsxRes.counts.floor, 2);
    assert.equal(r3HookTsxRes.active.find((f) => f.ruleId === "dsaf/no-outline-none-naked")?.line, 4);
    assert.equal(checkTarget(join(scratch, "r3-hook")).filesScanned, 2, "Must skip dsaf-audit-output");
  });
  section("story-files", () => {
    {
      // Story and example files stay in scope. Their Reflex findings are reported one level lower (Finish); a Floor
      // finding keeps gating unless the reviewed config sets lowerStoryFloor, because a file's name or place is part of
      // the scanned change. A locked config setting holds the tier, as for vendored files. Every output carries fileKind.
      const sDir = join(scratch, "story-kind");
      mkdirSync(join(sDir, "src/stories"), { recursive: true });
      mkdirSync(join(sDir, ".git"), { recursive: true });
      writeFileSync(join(sDir, "src/Button.stories.tsx"), 'export const A = () => <img src="a.png" />;\nexport const B = () => <div style={{ color: "#ff0000" }}>x</div>;\n');
      writeFileSync(join(sDir, "src/stories/Plain.tsx"), 'export const A = () => <img src="a.png" />;\n');
      writeFileSync(join(sDir, "src/App.tsx"), 'export const A = () => <img src="a.png" />;\n');
      const sAll = checkTarget(sDir, { tier: "all" });
      const byFile = (res, file) => res.active.filter((f) => f.file === file).map((f) => [f.ruleId, f.tier, f.severity, f.fileKind, f.fileKindFrom]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
      assert.deepEqual(byFile(sAll, "src/Button.stories.tsx"), [
        ["dsaf/a11y-image-alt", "floor", "error", "story", undefined],
        ["dsaf/hardcoded-color", "finish", "note", "story", "reflex"],
      ]);
      assert.deepEqual(byFile(sAll, "src/stories/Plain.tsx"), [["dsaf/a11y-image-alt", "floor", "error", "story", undefined]]);
      assert.deepEqual(byFile(sAll, "src/App.tsx"), [["dsaf/a11y-image-alt", "floor", "error", undefined, undefined]]);
      assert.deepEqual([sAll.files.fileKindLoweredCount, sAll.files.fileKindFloorKept, sAll.files.fileKindHeldByLock], [1, 2, undefined]);
      assert.equal(checkTarget(sDir).counts.floor, 3, "story Floor findings keep gating by default");
      // A config level is applied before the file kind, so "error" makes a story finding Floor, and Floor stays.
      const sCfg = checkTarget(sDir, { tier: "all", config: { rules: { "dsaf/hardcoded-color": "error" }, ignores: [], locked: [] } });
      assert.deepEqual(byFile(sCfg, "src/Button.stories.tsx").map((x) => x[1]), ["floor", "floor"]);
      // Opt-in: lowerStoryFloor lowers Floor findings to Reflex too.
      const optIn = { lowerStoryFloor: true, ignores: [], locked: [] };
      const sOpt = checkTarget(sDir, { tier: "all", config: optIn });
      assert.deepEqual(byFile(sOpt, "src/Button.stories.tsx"), [
        ["dsaf/a11y-image-alt", "reflex", "warning", "story", "floor"],
        ["dsaf/hardcoded-color", "finish", "note", "story", "reflex"],
      ]);
      assert.deepEqual([sOpt.files.fileKindLoweredCount, sOpt.files.fileKindFloorKept], [3, undefined]);
      assert.equal(checkTarget(sDir, { config: optIn }).counts.floor, 1, "with lowerStoryFloor only the authored file gates at Floor");
      // A locked profile holds every story finding at its tier (no lock source releases it here).
      const sLock = checkTarget(sDir, { tier: "all", config: { lowerStoryFloor: true, ignores: [], locked: ["profile"] } });
      assert.deepEqual(byFile(sLock, "src/Button.stories.tsx").map((x) => x[1]), ["floor", "reflex"]);
      assert.deepEqual([sLock.files.fileKindLoweredCount, sLock.files.fileKindHeldByLock], [undefined, 3]);
      // An inline waiver is judged at the tier before the file kind: a story's Floor finding is never waivable inline,
      // with or without lowerStoryFloor, while a story's Reflex finding is waived (at Finish).
      writeFileSync(join(sDir, "src/Waived.stories.tsx"), '// dsaf-ignore dsaf/a11y-image-alt -- decorative sample image in the story\nexport const A = () => <img src="a.png" />;\n// dsaf-ignore dsaf/hardcoded-color -- sample of the legacy brand red for the docs\nexport const B = () => <div style={{ color: "#ff0000" }}>x</div>;\n');
      for (const config of [undefined, optIn]) {
        const sWaive = checkTarget(sDir, { tier: "all", ...(config ? { config } : {}) });
        assert.deepEqual(sWaive.waived.filter((f) => f.file === "src/Waived.stories.tsx").map((f) => [f.ruleId, f.tier, f.fileKind]), [["dsaf/hardcoded-color", "finish", "story"]]);
        assert.deepEqual(sWaive.active.filter((f) => f.ruleId === "dsaf/floor-waiver-rejected").map((f) => [f.file, f.tier]), [["src/Waived.stories.tsx", "floor"]]);
      }
      rmSync(join(sDir, "src/Waived.stories.tsx"));
      const single = checkTarget(join(sDir, "src/stories/Plain.tsx"), { tier: "all", config: optIn });
      assert.deepEqual(single.active.map((f) => [f.file, f.tier, f.fileKind]), [["Plain.tsx", "reflex", "story"]], "a single file is classified by its path in the repository");
      const sCli = spawnSync(process.execPath, [fileURLToPath(HOOK_MODULE_URL), "check", sDir], { encoding: "utf8" });
      assert.equal(sCli.status, 1);
      assert.match(sCli.stdout, /^DSAF_HOOK_STORY_EXAMPLE: 1 finding\(s\) reported one level lower; see fileKind in --json; 2 Floor finding\(s\) still gate/m);
      rmSync(join(sDir, "src/App.tsx"));
      assert.equal(spawnSync(process.execPath, [fileURLToPath(HOOK_MODULE_URL), "check", sDir], { encoding: "utf8" }).status, 1, "story Floor findings fail the Floor gate by default");
      assert.match(runHookStdin(JSON.stringify({ hook_event_name: "PostToolUse", cwd: sDir, tool_input: { file_path: "src/stories/Plain.tsx" } })).hookSpecificOutput.additionalContext, /a11y-image-alt/);
      writeFileSync(join(sDir, "dsaf.config.json"), JSON.stringify({ lowerStoryFloor: true }));
      assert.equal(spawnSync(process.execPath, [fileURLToPath(HOOK_MODULE_URL), "check", sDir], { encoding: "utf8" }).status, 0, "with lowerStoryFloor, story findings alone pass the Floor gate");
      assert.equal(spawnSync(process.execPath, [fileURLToPath(HOOK_MODULE_URL), "check", sDir, "--fail-on", "reflex"], { encoding: "utf8" }).status, 1, "they still fail a Reflex gate");
      assert.deepEqual(runHookStdin(JSON.stringify({ hook_event_name: "PostToolUse", cwd: sDir, tool_input: { file_path: "src/stories/Plain.tsx" } })), {}, "the stdin hook follows the config and the repository path");
      rmSync(join(sDir, "dsaf.config.json"));
    }
  });
  section("eslint-disable", () => {
    {
      // eslint-disable comments naming the equivalent ESLint rule are waivers under the dsaf-ignore policy: never for a
      // Floor finding (floor-waiver-rejected), only with a concrete `-- reason` (waiver-reason-weak), and only in real
      // comments (`//`, `/* */`, JSX `{/* */}`, `<!-- -->`), not in strings. A disable of another rule waives nothing.
      const eDir = join(scratch, "eslint-equiv");
      mkdirSync(eDir, { recursive: true });
      writeFileSync(
        join(eDir, "Row.tsx"),
        [
          "// eslint-disable-next-line jsx-a11y/click-events-have-key-events -- Enter on the list handles it",
          "export const R = ({ go }) => <div onClick={go}>r</div>;",
          "// eslint-disable-next-line jsx-a11y/click-events-have-key-events",
          "export const S = ({ go }) => <div onClick={go}>s</div>;",
          "// eslint-disable-next-line jsx-a11y/no-static-element-interactions -- a different check entirely",
          "export const T = ({ go }) => <div onClick={go}>t</div>;",
          'const note = "// eslint-disable-next-line jsx-a11y/click-events-have-key-events -- inside a string literal";',
          "export const U = ({ go }) => <div onClick={go} title={note}>u</div>;",
          "export const V = ({ go }) => (",
          "  <section>",
          "    {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events -- the section handles Enter */}",
          "    <div onClick={go}>v</div>",
          "  </section>",
          ");",
          "/* eslint-disable jsx-a11y/click-events-have-key-events -- legacy grid uses the roving focus helper */",
          "export const W = ({ go }) => <div onClick={go}>w</div>;",
          "/* eslint-enable */",
          "export const X = ({ go }) => <div onClick={go}>x</div>;",
          "",
        ].join("\n")
      );
      writeFileSync(join(eDir, "Close.vue"), '<template>\n  <!-- eslint-disable-next-line vuejs-accessibility/click-events-have-key-events -- Escape closes the dialog -->\n  <div @click="close">Close</div>\n</template>\n');
      const RID = "dsaf/a11y-click-events-have-key-events";
      const warnCfg = { rules: { [RID]: "warn" }, ignores: [], locked: [] };
      const asReflex = checkFile(join(eDir, "Row.tsx"), { tier: "all", displayPath: "Row.tsx", config: warnCfg });
      assert.deepEqual(asReflex.waived.map((f) => [f.line, f.tier, f.waiverSource, f.waiverLine, f.waiverReason]), [
        [2, "reflex", "eslint-disable", 1, "Enter on the list handles it"],
        [12, "reflex", "eslint-disable", 11, "the section handles Enter"],
        [16, "reflex", "eslint-disable", 15, "legacy grid uses the roving focus helper"],
      ]);
      assert.deepEqual(asReflex.active.filter((f) => f.ruleId === RID).map((f) => f.line), [4, 6, 8, 18], "no reason, another rule, a string, after eslint-enable");
      assert.deepEqual(asReflex.active.filter((f) => f.ruleId === "dsaf/waiver-reason-weak").map((f) => [f.line, f.waiverSource]), [[3, "eslint-disable"]]);
      const vue = checkFile(join(eDir, "Close.vue"), { tier: "all", displayPath: "Close.vue", config: warnCfg });
      assert.deepEqual(vue.waived.map((f) => [f.line, f.waiverSource]), [[3, "eslint-disable"]]);
      const asFloor = checkFile(join(eDir, "Row.tsx"), { tier: "all", displayPath: "Row.tsx" });
      assert.deepEqual(asFloor.waived, [], "an eslint-disable never waives a Floor finding");
      assert.deepEqual(asFloor.active.filter((f) => f.ruleId === RID).map((f) => [f.line, f.tier]), [2, 4, 6, 8, 12, 16, 18].map((l) => [l, "floor"]));
      const rejected = asFloor.active.filter((f) => f.ruleId === "dsaf/floor-waiver-rejected");
      assert.deepEqual(rejected.map((f) => [f.line, f.tier, f.waiverSource]), [1, 3, 11, 15].map((l) => [l, "floor", "eslint-disable"]));
      assert.match(rejected[0].message, /via eslint-disable-next-line jsx-a11y\/click-events-have-key-events/);
    }
  });
  section("vendored", () => {
    {
      // Vendored and generated files: analysed, listed in files.vendored, findings at Finish unless gateVendored. A marker
      // in the file lowers Reflex findings only; its Floor findings move when the config vouches for the file
      // (trustVendoredMarkers, or a vendored glob).
      const vDir = join(scratch, "vendored-hook");
      mkdirSync(join(vDir, "gen"), { recursive: true });
      writeFileSync(join(vDir, "gen/A.tsx"), '/* @generated */\nexport const A = () => <img src="a.png" />;\n');
      writeFileSync(join(vDir, "B.tsx"), 'export const B = () => <img src="b.png" />;\n');
      const vPlain = checkTarget(vDir, { tier: "all" });
      assert.equal(vPlain.files.analysed, 2);
      assert.deepEqual(vPlain.files.vendored, [{ path: "gen/A.tsx", marker: "@generated", line: 1, floorKept: 1, findings: 0 }]);
      assert.deepEqual(vPlain.active.filter((f) => f.file === "gen/A.tsx").map((f) => [f.tier, f.demotedBy]), [["floor", undefined]], "a marker alone does not lower a Floor finding");
      assert.deepEqual([vPlain.counts.floor, vPlain.counts.finish], [2, 0]);
      const trusting = { trustVendoredMarkers: true, rules: {}, ignores: [], locked: [] };
      const vRes = checkTarget(vDir, { tier: "all", config: trusting });
      assert.deepEqual(vRes.files.vendored, [{ path: "gen/A.tsx", marker: "@generated", line: 1, findings: 1 }]);
      assert.deepEqual(vRes.active.filter((f) => f.file === "gen/A.tsx").map((f) => [f.tier, f.demotedBy]), [["finish", "vendored:@generated"]]);
      assert.deepEqual([vRes.counts.floor, vRes.counts.finish], [1, 1]);
      const vGated = checkTarget(vDir, { tier: "all", gateVendored: true });
      assert.deepEqual([vGated.counts.floor, vGated.files.vendoredCount], [2, undefined]);
      assert.equal(checkTarget(vDir, { tier: "all", config: { ...trusting, gateVendored: true } }).counts.floor, 2, "config gateVendored");
      const errLevel = { vendored: ["B.tsx"], rules: { "dsaf/a11y-image-alt": "error" }, ignores: [], locked: [] };
      const vCfg = checkTarget(vDir, { tier: "all", configBaseDir: vDir, config: { ...errLevel, trustVendoredMarkers: true } });
      assert.equal(vCfg.counts.floor, 0, "a config level 'error' does not raise findings in vendored files again");
      assert.equal(checkTarget(vDir, { tier: "all", configBaseDir: vDir, config: errLevel }).counts.floor, 1, "the glob moves B.tsx; the marker alone leaves A.tsx at Floor");
      // An inherited vendored glob is relative to the directory of the config that declares it: a parent at the root with
      // "packages/web/gen/**" covers gen/ of a config in packages/web that extends it; a leading "/" anchors the same way.
      for (const glob of ["packages/web/gen/**", "/packages/web/gen/**"]) {
        const vInh = join(scratch, `vendored-inherited-${glob.startsWith("/") ? "anchored" : "plain"}`);
        mkdirSync(join(vInh, ".git"), { recursive: true });
        mkdirSync(join(vInh, "packages", "web", "gen"), { recursive: true });
        writeFileSync(join(vInh, "dsaf.config.json"), JSON.stringify({ vendored: [glob] }));
        writeFileSync(join(vInh, "packages", "web", "dsaf.config.json"), JSON.stringify({ extends: "../.." }));
        writeFileSync(join(vInh, "packages", "web", "gen", "a.tsx"), 'export const A = () => <div style={{ color: "#ff0000" }}>a</div>;\n');
        writeFileSync(join(vInh, "packages", "web", "b.tsx"), 'export const B = () => <div style={{ color: "#ff0000" }}>b</div>;\n');
        const web = join(vInh, "packages", "web");
        const inhCfg = loadConfig(web);
        assert.deepEqual([...inhCfg.vendored], [glob]);
        assert.deepEqual(inhCfg.vendored.bases, [join("..", "..")]);
        const inh = checkTarget(web, { tier: "all", config: inhCfg });
        assert.deepEqual(inh.files.vendored.map((v) => [v.path, v.marker]), [["gen/a.tsx", "config"]], `inherited vendored glob ${glob} marks gen/ of the extending config`);
        assert.ok(inh.active.some((f) => f.file === "gen/a.tsx") && inh.active.filter((f) => f.file === "gen/a.tsx").every((f) => f.tier === "finish"), "findings in gen/ move to Finish");
        assert.ok(inh.active.some((f) => f.file === "b.tsx" && f.tier !== "finish"), "control: b.tsx outside the glob keeps its tier");
      }
      const cli = spawnSync(process.execPath, [fileURLToPath(HOOK_MODULE_URL), "check", vDir], { encoding: "utf8" });
      assert.match(cli.stdout, /^DSAF_HOOK_VENDORED: 1 file\(s\) declare themselves vendored or generated; 0 finding\(s\) moved to Finish; 1 Floor finding\(s\) still gate/m);
      const cliGated = spawnSync(process.execPath, [fileURLToPath(HOOK_MODULE_URL), "check", vDir, "--gate-vendored", "--json"], { encoding: "utf8" });
      assert.equal(JSON.parse(cliGated.stdout).counts.floor, 2);
      // Through the real config loader: the switch is read from dsaf.config.json, and a locked false cannot be undone below.
      const vTrust = join(scratch, "vendored-hook-trust");
      mkdirSync(join(vTrust, "gen"), { recursive: true });
      writeFileSync(join(vTrust, "gen/A.tsx"), '/* @generated */\nexport const A = () => <img src="a.png" />;\n');
      writeFileSync(join(vTrust, "dsaf.config.json"), JSON.stringify({ trustVendoredMarkers: true }));
      const cliTrust = spawnSync(process.execPath, [fileURLToPath(HOOK_MODULE_URL), "check", vTrust], { encoding: "utf8" });
      assert.equal(cliTrust.status, 0, cliTrust.stdout + cliTrust.stderr);
      assert.match(cliTrust.stdout, /^DSAF_HOOK_VENDORED: 1 file\(s\) declare themselves vendored or generated; 1 finding\(s\) moved to Finish \(/m);
      mkdirSync(join(vTrust, "org"), { recursive: true });
      writeFileSync(join(vTrust, "org/dsaf.config.json"), JSON.stringify({ trustVendoredMarkers: false, locked: ["trustVendoredMarkers"] }));
      writeFileSync(join(vTrust, "dsaf.config.json"), JSON.stringify({ extends: "./org", trustVendoredMarkers: true }));
      const cliLocked = spawnSync(process.execPath, [fileURLToPath(HOOK_MODULE_URL), "check", vTrust], { encoding: "utf8" });
      assert.notEqual(cliLocked.status, 0);
      assert.match(cliLocked.stdout + cliLocked.stderr, /"trustVendoredMarkers" is locked/);
    }
  });

  section("r4", () => {
    // 9. Round 4 regressions: :has() tag boundary, template/quoted className & offset/transparent TW, outline-style/width/transparent & reverse order,
    // nested color-mix, <video> JSX expr strings, .transition:not(.all) vs @apply & !tw, url("/icons/#fade"), .js-animate.reveal
    const r4CleanCss = [
      '.transition:not(.all):has(.top) { opacity: 1; }',
      '.cm:focus-within { outline: 2px solid color-mix(in oklch, var(--accent), transparent 20%); }',
      '.cm input:focus { outline: none; }',
      '.hcm:focus-visible { outline: 2px solid transparent; box-shadow: 0 0 0 2px var(--ring); }',
      '.icon { background: url("/icons/#fade"); }',
      '.js .reveal-ok { opacity: 0; }',
    ].join("\n");
    // A7: findings carry a 1-based column: the offending token where the emitter knows the offset, else the line's first non-blank character.
    const a7Col = scanUiContent(".a{color:#f00; background:#0f0}\n\t/* dsaf-ignore dsaf/hardcoded-color -- x */\n", "a7.css", { tier: "all", reportUnusedIgnores: true });
    assert.deepEqual(a7Col.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").map((f) => [f.line, f.column]), [[1, 10], [1, 27]], "two declarations on one line get distinct columns");
    assert.ok([...a7Col.active, ...a7Col.unusedIgnores].filter((f) => f.line === 2).every((f) => f.column === 2), "line-only findings fall back to the first non-blank column");
    const r4CleanRes = scanUiContent(r4CleanCss, "clean.css", { tier: "all" });
    assert.equal(r4CleanRes.counts.floor + r4CleanRes.counts.reflex, 0, "Nested color-mix, Windows HCM, .transition selector, url(/icons/#fade), and .js .reveal-ok must pass");

    const r4DirtyCss = [
      '.field:has(textarea:focus-visible) { outline: 2px solid #14243D; }',
      'a:focus { outline: none; }',
      '.card:has(.icon-button:focus-visible) { outline: 2px solid #14243D; }',
      'button:focus { outline: none; }',
      '.s1:focus-visible { outline-style: none; }',
      '.s2:focus-visible { outline-width: 0; }',
      '.s3:focus-visible { outline: 2px solid transparent; }',
      '.rev:focus-visible { outline: 2px solid blue; }',
      '.rev:focus { outline: none; }',
      '.app { @apply !transition-all !w-[100vw] outline-none; }',
      '.js-animate.reveal { opacity: 0; }',
      '.js .ok, .reveal-bad[data-reveal] { opacity: 0; }',
    ].join("\n");
    const r4DirtyRes = scanUiContent(r4DirtyCss, "dirty.css");
    assert.equal(r4DirtyRes.counts.floor, 11, "Must catch :has suffix slips, outline-style/width/transparent, reverse :focus order, @apply 3 Floor issues, and reveal edge cases");

    const r4Tsx = [
      '<button className={`px-4 ${active ? "bg-blue" : ""} outline-none`}>Go</button>',
      "<button className=\"before:content-['*'] outline-none\">Go</button>",
      '<button className="outline-none focus-visible:ring-offset-2">A</button>',
      '<button className="outline-none focus-visible:outline-offset-2">B</button>',
      '<button className="outline-none focus-visible:ring-transparent">C</button>',
      '<a href="/x" className="!transition-all !w-[100vw] !outline-none">D</a>',
      '<video aria-label={`Enable autoplay in settings`} src="a.mp4"><track kind="captions" src="c.vtt" /></video>',
      '<video autoPlay aria-label={`Video muted by default`} src="b.mp4" />',
    ].join("\n");
    const r4TsxRes = scanUiContent(r4Tsx, "App.tsx");
    assert.equal(r4TsxRes.counts.floor, 9, "Must catch template/quoted className, non-visible ring/outline offset/transparent, !tw utilities, and JSX video expr masking");
  });

  section("r5", () => {
    // 10. Round 5 regressions: focus-gated box-shadow, independent outline longhands, reordered outline & transparent color,
    // !important sibling override, bare-tag :has() safety boundary, <style> @apply non-duplication, cn()/variants/outline-hidden/! tw,
    // SCSS $vars, negative/! tw spacing, multiline CSS custom properties
    const r5CssBad = [
      "button { box-shadow: 0 1px 3px rgba(0,0,0,0.12); outline: none; }",
      ".a:focus-visible { outline-style: none; outline-color: var(--ring); }",
      ".b:focus-visible { outline-width: 0; outline-style: solid; }",
      ".c:focus-visible { outline-width: 0; outline-color: var(--ring); }",
      ".d:focus-visible { outline-color: transparent; outline-style: solid; }",
      ".e:focus-visible { outline: 0; outline-style: solid; }",
      ".f:focus-visible { outline-color: transparent; }",
      ".g:focus-visible { outline: 2px none #1d4ed8; }",
      ".h:focus-visible { outline: solid 0; }",
      ".imp { outline: none !important; }",
      ".imp:focus-visible { outline: 2px solid blue; }",
      ".ds-combo:has(input:focus-visible) { outline: 2px solid blue; }",
      "input:focus { outline: none; }",
    ].join("\n");
    assert.equal(scanUiContent(r5CssBad, "r5bad.css").counts.floor, 11, "Must catch static box-shadow, longhand/reordered outline, !important sibling override, and bare input:focus");

    const r5CssCleanFloor = [
      ".ok-imp { outline: none !important; }",
      ".ok-imp:focus-visible { outline: 2px solid blue !important; }",
    ].join("\n");
    assert.equal(scanUiContent(r5CssCleanFloor, "r5clean-imp.scss").counts.floor, 0);

    const r5ScssClean = ".scss-ok { $transition: all; $width: 100vw; $outline: none; --card-shadow:\n  0 2px 8px #111111; box-shadow: var(--card-shadow); }\n";
    assert.equal(scanUiContent(r5ScssClean, "r5clean.scss", { tier: "all" }).counts.floor, 0);
    assert.equal(scanUiContent(r5ScssClean, "r5clean.scss", { tier: "all" }).counts.reflex, 0);

    const r5Vue = "<style>\n.card { @apply transition-all w-[100vw] md:transition-all sm:w-[100vw]; }\n</style>\n";
    assert.equal(scanUiContent(r5Vue, "Comp.vue").counts.floor, 4, "Must scan <style> @apply once without duplicate HTML scan");

    const r5Tsx = [
      '<button className={cn("px-4 outline-none", active && "bg-blue-500")}>Go</button>',
      '<button className="dark:outline-none">C</button>',
      '<button className="md:focus:outline-none">D</button>',
      '<button className="outline-none focus-visible:outline-hidden">A</button>',
      '<button className="focus:outline-2 focus-visible:outline-none">B</button>',
      '<button className="outline-none!">E</button>',
      '<div className="!bg-[#ef4444] !p-[13px] -mt-[13px]" />',
    ].join("\n");
    const r5TsxRes = scanUiContent(r5Tsx, "R5.tsx", { tier: "all" });
    assert.equal(r5TsxRes.counts.floor, 6, "Must catch cn(), variant prefixes, outline-hidden, focus-visible conflict, and trailing !");
    assert.equal(r5TsxRes.counts.reflex, 3, "Must catch !bg-[#...], !p-[13px], and -mt-[13px]");
  });

  section("r6", () => {
    // 11. Round 6 regressions: SCSS #{} selector & gradient hex, sibling focus-visible missing width/style, descendant .popup button:focus,
    // conditional variant dark:focus-visible:ring-2, nested-bracket arbitrary variant, className concat/cn sibling, var(--dur_all), evaluatedRules
    const r6CssBad = [
      ".btn { outline: none; } .btn:focus-visible { outline-color: var(--ring); }",
      ".btn2 { outline: 0; } .btn2:focus-visible { outline-style: solid; }",
      ".ok-sub:focus { outline: none; } .ok-sub:focus-visible { outline: 2px solid var(--ring); }",
      ".popup button:focus { outline: none; }",
      ".listbox > a:focus { outline: none; }",
      ".popup:focus { outline: none; }",
      ".t-var { transition: var(--dur_all) var(--nav_left) ease; }",
      ".btn-#{$variant}:focus { outline: none; }",
      ".grad { background: linear-gradient(#ff00aa, #{$end}); }",
      "/* dsaf-ignore dsaf/off-grid-spacing -- optical nudge measured by audit-tokens */",
      ".ok { margin: 13px; }",
    ].join("\n");
    const r6CssRes = scanUiContent(r6CssBad, "r6.scss", { tier: "all", reportUnusedIgnores: true });
    assert.equal(r6CssRes.counts.floor, 5, "Must catch missing outline width/style in sibling, .popup button, .listbox > a, and SCSS #{variant}:focus while keeping var(--dur_all) and .popup:focus safe");
    assert.equal(r6CssRes.counts.reflex, 1, "linear-gradient(#ff00aa, #{$end}) must flag #ff00aa");
    assert.equal(r6CssRes.unusedIgnores.length, 0, "dsaf-hook must not flag dsaf/off-grid-spacing as unused-ignore");
    assert.equal(
      scanUiContent("/* dsaf-ignore dsaf/important-override -- host theme */ .a { color: #ff00aa !important; }\n", "w.css", { tier: "floor", reportUnusedIgnores: true }).unusedIgnores.length,
      0,
      "--tier floor must not flag Reflex dsaf-ignore as unused"
    );

    const r6Tsx = [
      '<button className={"px-4 outline-none " + extra}>A</button>',
      '<button className={`px-4 outline-none ` + extra}>B</button>',
      '<button className={cn("inline-flex outline-none", "focus-visible:ring-2 focus-visible:ring-offset-2", extra)}>C</button>',
      '<button className={cn("outline-none", active && "focus-visible:ring-2")}>D</button>',
      '<button className="outline-none dark:focus-visible:ring-2">E</button>',
      '<button className="[&[data-state=open]]:outline-none">F</button>',
      '<div className="hover:[&[data-state=open]]:transition-all" />',
      '<button className="dark:outline-none dark:focus-visible:ring-2">G</button>',
    ].join("\n");
    const r6TsxRes = scanUiContent(r6Tsx, "R6.tsx", { tier: "all" });
    assert.equal(r6TsxRes.counts.floor, 6, "Must catch concat/conditional cn/conditional replacement/nested-bracket variants while allowing paired cn() and matching dark: variants");
  });

  section("r7", () => {
    // Round 7 regressions: container/modifier/important TW variants, operator precedence, Vue :class & :muted, Svelte {muted},
    // :has() direct vs descendant, sibling combinators, sibling @apply & :focus-visible { @apply ring-2 }, scoped !important
    const r7SafeTsx = [
      '<button className="outline-none !focus-visible:ring-2">@Important</button>',
      '<button className="group-hover/item:outline-none group-hover/item:focus-visible:ring-2">Group</button>',
      '<div className="@md:w-full">Safe</div>',
      '<div tabIndex={0} :class="[\'px-4 outline-none\', \'focus-visible:ring-2\']">VueSafe</div>',
      '<video autoplay :muted="true" />',
      '<video :autoplay="false" />',
      '<video autoplay {muted} />',
      'const visible = !important; export const C = () => <div aria-hidden={!important} style={{ color: "var(--fg)" }}>ok</div>;',
    ].join("\n");
    const r7SafeTsxRes = scanUiContent(r7SafeTsx, "R7Safe.tsx", { tier: "all" });
    assert.equal(r7SafeTsxRes.counts.floor, 0, "Safe R7 TSX/Vue/Svelte patterns must have 0 Floor issues");
    assert.equal(r7SafeTsxRes.counts.reflex, 0, "Boolean !important in JS must produce 0 Reflex !important issues");

    const r7BadTsx = [
      '<button className={ok ? "outline-none" : "a" + " focus-visible:ring-2"}>Precedence</button>',
      '<button :class="ok ? \'outline-none\' : \'focus-visible:ring-2\'">VueBad</button>',
      '<video autoplay :muted="false" />',
      '<div tabIndex={0} className="hover:group-hover/item:outline-none" />',
      '<div style={{ color: "red !important" }} />',
    ].join("\n");
    const r7BadTsxRes = scanUiContent(r7BadTsx, "R7Bad.tsx", { tier: "all" });
    assert.equal(r7BadTsxRes.counts.floor, 4, "Must catch operator precedence, Vue conditional :class, :muted=\"false\", and slash-variant outline-none");
    assert.equal(r7BadTsxRes.counts.reflex, 1, "Must still catch !important inside JSX style={{...}}");

    const r7SafeCss = [
      ".app-safe { @apply @md:transition-colors @[600px]:w-full; }",
      ".app-sib { @apply outline-none; @apply focus-visible:ring-2; }",
      ".fv-app:focus { outline: none; }",
      ".fv-app:focus-visible { @apply ring-2 ring-offset-2; }",
      ".ok-parent .btn:focus { outline: none; }",
      ".ok-parent:focus-within { outline: 2px solid var(--ring); }",
      ".nest { --sh: 0 2px color-mix(in srgb, #123456 50%, var(--a, rgb(1,2,3))); }",
    ].join("\n");
    const r7SafeCssRes = scanUiContent(r7SafeCss, "r7safe.css", { tier: "all" });
    assert.equal(r7SafeCssRes.counts.floor, 0, "Sibling @apply ring-2 and :focus-visible { @apply ring-2 } must be safe");
    assert.equal(r7SafeCssRes.counts.reflex, 0, "Nested-paren custom prop hex must not trigger hardcoded-color");

    const r7BadCss = [
      ".bad-app { @apply @md:transition-all group-hover/item:w-[100vw]; }",
      ".card:focus { outline: none; }",
      ".page:has(.card .input:focus-visible) { outline: 2px solid var(--ring); }",
      ".header + button:focus { outline: none; }",
      ".header:focus-within { outline: 2px solid var(--ring); }",
      ".dark-only:focus { outline: none; }",
      ".dark-only:focus-visible { @apply dark:ring-2; }",
    ].join("\n");
    const r7BadCssRes = scanUiContent(r7BadCss, "r7bad.css", { tier: "all" });
    assert.equal(r7BadCssRes.counts.floor, 5, "Must flag @md:transition-all, group-hover/item:w-[100vw], indirect :has(.card .input:focus-visible), sibling .header + button:focus, and dark-only @apply ring-2");
  });

  section("r8", () => {
    // Round 8 regressions: scoped :has() subject check, base descendant :focus-within, @apply outline pairing/importance,
    // quoted data-[state='open'], :focus:hover sibling, template ${cn(...)} unconditional args
    const r8Safe = [
      '<button className="data-[state=\'open\']:outline-none data-[state=\'open\']:focus-visible:ring-2">Q</button>',
      '<button className={`${cn("outline-none", "focus-visible:ring-2")}`}>Tpl</button>',
    ].join("\n");
    assert.equal(scanUiContent(r8Safe, "R8Safe.tsx", { tier: "all" }).counts.floor, 0);

    const r8BadTsx = [
      '<button className="data-[state=\'open\']:outline-none">BadQuote</button>',
      '<button className={`${ok ? "outline-none" : "focus-visible:ring-2"}`}>TplCond</button>',
    ].join("\n");
    assert.equal(scanUiContent(r8BadTsx, "R8Bad.tsx", { tier: "all" }).counts.floor, 2);

    const r8SafeCss = [
      ".field input { outline: none; }",
      ".field:focus-within { box-shadow: 0 0 0 2px blue; }",
      ".toolbar button:focus { outline: none; }",
      ".toolbar:has(button:focus-visible) { box-shadow: 0 0 0 2px blue; }",
      ".hov:focus:hover { outline: none; }",
      ".hov:focus-visible:hover { outline: 2px solid blue; }",
      ".imp-ring { @apply !outline-none; }",
      ".imp-ring:focus-visible { @apply outline-2 ring-2; }",
      ".v4-bang { @apply !outline-none; }",
      ".v4-bang:focus-visible { @apply outline-2!; }",
      ".ring-in-rule:focus-visible { @apply outline-none ring-2; }",
      ".q-var { @apply data-[state=\"open\"]:transition-colors; }",
    ].join("\n");
    assert.equal(scanUiContent(r8SafeCss, "r8safe.css", { tier: "all" }).counts.floor, 0);

    const r8BadCss = [
      ".toolbar button:focus { outline: none; }",
      ".toolbar:has(input:focus-visible) { box-shadow: 0 0 0 2px blue; }",
      ".a { @apply focus:outline-2 focus-visible:outline-none; }",
      ".b:focus-visible { @apply outline-2 outline-none; }",
      ".c { @apply !outline-none; }",
      ".c:focus-visible { outline: 2px solid blue; }",
      ".d { @apply outline-none; }",
      ".d:focus-visible { outline-color: var(--ring); }",
      '.bad-tw { @apply data-[state="open"]:transition-all; }',
    ].join("\n");
    assert.equal(scanUiContent(r8BadCss, "r8bad.css", { tier: "all" }).counts.floor, 6);
  });

  section("r9", () => {
    // Round 9 regressions (R9-A2-03, R9-A2-06, R9-A2-07, R9-A2-08, R9-A2-09, R9-A2-15):
    // @apply cascade/sibling order, HTML fragment string before real JSX button, nested @keyframes,
    // :not(:focus-visible), multi-modifier focus-visible:dark:ring-2, escaped newline in template expr, data-style exclusion
    const r9BadCss = [
      ".a:focus-visible { outline: 2px solid var(--ring); }",
      ".a { @apply focus-visible:outline-none; }",
      ".b:focus-visible { outline: 2px solid var(--ring); }",
      ".b { @apply focus:outline-none; }",
      ".c { @apply focus-visible:outline-none; }",
      ".c:focus-visible { outline-color: var(--ring); }",
      ".d:focus-visible { outline: 2px solid var(--ring); @apply outline-none; }",
    ].join("\n");
    assert.equal(scanUiContent(r9BadCss, "r9bad.css", { tier: "all" }).counts.floor, 4, "All 4 @apply cascade/sibling override cases must fail Floor");

    const r9SafeCss = [
      ".reveal { @keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } } }",
      ".btn:not(:focus-visible) { outline: none; }",
      ".e:focus-visible { @apply outline-none; outline: 2px solid var(--ring); }",
    ].join("\n");
    assert.equal(scanUiContent(r9SafeCss, "r9safe.scss", { tier: "all" }).counts.floor, 0, "Nested @keyframes, :not(:focus-visible), and later CSS outline override must pass");

    const r9FragTsx = [
      "const tag = '<div class=\"';",
      "export const B = () => <button className=\"outline-none\">Go</button>;",
      '<button className="dark:outline-none focus-visible:dark:ring-2">Ok</button>',
      '<div data-style="color: #ff00aa !important" />',
      'export const Tpl = () => <button className={`${"a\\\nb"} outline-none`}>Tpl</button>;',
    ].join("\n");
    const r9FragRes = scanUiContent(r9FragTsx, "r9.tsx", { tier: "all" });
    assert.equal(r9FragRes.counts.floor, 2, "Must catch real outline-none after JS HTML fragment and multiline escaped template continuation");
    assert.equal(r9FragRes.counts.reflex, 0, "data-style !important must not trigger");
    const r9TplAttrs = extractClassAttributes('const x = <button className={`${"a\\\nb"} outline-none`}>T</button>;');
    assert.equal(r9TplAttrs.length, 2, "Template wrapper + nested expr literal produce 2 spans");
    assert.equal(r9TplAttrs[0].content.split("\n").length, 2, "Escaped newline inside template expr must preserve line count");
  });

  section("r10", () => {
    // Round 10 regressions (R10-A2-03..06, R10-A2-11): focus-visible:!ring-2, @apply focus-visible:outline-none + resting outline:,
    // !outline-none / outline-none! vs focus-visible:outline-2, *: / **: child/descendant variants,
    // Svelte conditional class="{...}", multiline template HTML fragment, data-class exclusion, ancestor :not(:focus-visible)
    const r10SafeCss = ".btn { outline: none; @apply focus-visible:!ring-2; }\n";
    assert.equal(scanUiContent(r10SafeCss, "r10safe.css", { tier: "all" }).counts.floor, 0, "focus-visible:!ring-2 must cover outline: none");

    const r10BadCss = [
      ".a { @apply focus-visible:outline-none; outline: 2px solid var(--ring); }",
      ".b { @apply focus:outline-none; outline: 2px solid var(--ring); }",
      ".c { @apply !outline-none focus-visible:outline-2; }",
      ".d { @apply *:transition-all *:w-[100vw] *:outline-none; }",
      ".nav:not(:focus-visible) a:focus { outline: none; }",
    ].join("\n");
    assert.equal(
      scanUiContent(r10BadCss, "r10bad.css", { tier: "all" }).counts.floor,
      7,
      "Must flag @apply focus-visible/focus outline-none beating resting outline, !important @apply outline-none, *: variants, and ancestor :not(:focus-visible)"
    );

    const r10Svelte = [
      '<button class="px-4 outline-none {active ? \'focus-visible:ring-2\' : \'\'}">SvelteMix</button>',
      '<button class="{ok ? \'outline-none\' : \'focus-visible:ring-2\'}">SvelteTernary</button>',
    ].join("\n");
    assert.equal(
      scanUiContent(r10Svelte, "R10.svelte", { tier: "all" }).counts.floor,
      2,
      "Must catch Svelte dynamic class= mixes and ternaries"
    );

    const r10Markup = [
      '<div className="*:outline-none" />',
      '<div className="**:outline-none" />',
      '<button className="!outline-none focus-visible:outline-2">Imp1</button>',
      '<button className="outline-none! focus-visible:outline-2">Imp2</button>',
      '<div data-class="outline-none">Meta</div>',
      "const htmlFrag = `\n  <div class=\"\n`;\nexport const RealBtn = () => <button className=\"outline-none\">Go</button>;",
    ].join("\n");
    assert.equal(
      scanUiContent(r10Markup, "R10.tsx", { tier: "all" }).counts.floor,
      5,
      "Must catch */** variants, !outline-none/outline-none!, and multiline template fragment recovery while ignoring data-class="
    );
    assert.equal(
      scanUiContent('<div data-class="outline-none">Meta</div>', "DataClass.tsx", { tier: "all" }).counts.floor,
      0,
      "data-class must not trigger outline-none"
    );
  });

  section("r11", () => {
    // Round 11 regressions (R11-A2-02..05, R11-A2-10..12, R11-A2-21):
    assert.equal(scanUiContent('<button className="outline-none! focus-visible:outline-2!">Go</button>', "A.tsx").counts.floor, 0);
    assert.equal(scanUiContent('.btn { @apply !outline-none focus-visible:outline-2!; }', "a.css").counts.floor, 0);
    for (const zeroRep of ["focus-visible:ring-[0px]", "focus-visible:ring-inset", "focus-visible:outline-[0px]", "focus-visible:outline-[none]"]) {
      assert.equal(analyzeTailwindOutline(`outline-none ${zeroRep}`).naked, true, `${zeroRep} must remain naked`);
    }
    assert.equal(analyzeTailwindOutline("*:outline-none focus-visible:ring-2").naked, true);
    assert.equal(analyzeTailwindOutline("**:outline-none focus-visible:ring-2").naked, true);
    assert.equal(analyzeTailwindOutline("[&_button]:outline-none focus-visible:ring-2").naked, true);
    assert.equal(analyzeTailwindOutline("focus-within:ring-2 *:outline-none").naked, false);
    assert.equal(analyzeTailwindOutline("has-[:focus-visible]:ring-2 *:outline-none").naked, false);
    assert.equal(analyzeTailwindOutline("not-focus-visible:outline-none").naked, false);
    assert.equal(analyzeTailwindOutline("focus:not-focus-visible:outline-none").naked, false);
    assert.equal(analyzeTailwindOutline("[&:not(:focus-visible)]:outline-none").naked, false);
    assert.equal(scanUiContent('<button className={["px-4", "outline-none", "focus-visible:ring-2"].filter(Boolean).join(" ")}>Go</button>', "A.tsx").counts.floor, 0);
    assert.equal(scanUiContent('<button className={["px-4", "outline-none", "focus-visible:ring-2"].join(" ")}>Go</button>', "A.tsx").counts.floor, 0);
    assert.equal(scanUiContent('<button class:list={["px-4 outline-none", { active }]}>Go</button>', "Btn.astro").counts.floor, 1);
    assert.equal(scanUiContent('<button class:outline-none={isFlat}>Go</button>', "Btn.svelte").counts.floor, 1);
    assert.equal(scanUiContent('<button class="focus-visible:ring-2" class:outline-none={isFlat}>Go</button>', "BtnOk.svelte").counts.floor, 0);
    assert.equal(scanUiContent('<button class={active ? "focus-visible:ring-2" : ""} class:outline-none={isFlat}>Go</button>', "BtnCond.svelte").counts.floor, 1);
    assert.equal(scanUiContent(".nav:not(:focus-visible) a { border: 1px solid #ccc; outline: none; }", "a.css").counts.floor, 1);
    assert.equal(scanUiContent(".btn:focus-visible { outline: transparent; outline-color: var(--ring); }", "a.css").counts.floor, 1);
    assert.equal(scanUiContent(".btn:focus-visible { @apply outline-none outline-2; }", "a.css").counts.floor, 0);
    assert.equal(scanUiContent(".btn:focus-visible { @apply outline-2 outline-none; }", "a.css").counts.floor, 1);
    assert.equal(scanUiContent(".card > button:focus { outline: none; }\n.card>button:focus-visible { outline: 2px solid var(--ring); }\n", "a.css").counts.floor, 0);
  });

  section("r12", () => {
    // Round 12 regressions (R12-A2-01..06, R12-A2-08..10, R12-A2-13, R12-A2-14, R12-A2-17, R12-A2-18):
    assert.equal(
      scanUiContent(".nav:not(:focus-visible) a { outline: none; }\n.nav:not(:focus-visible) a:focus-visible { outline: 2px solid var(--ring); }", "r12.css").counts.floor,
      0
    );
    assert.equal(scanUiContent(".btn:focus-visible { outline: 2px #1d4ed8; }", "r12.css").counts.floor, 1);
    assert.equal(scanUiContent(".btn { outline: none; }\n.btn:focus-visible { outline: 2px; }", "r12.css").counts.floor, 2);
    assert.equal(scanUiContent(".btn { outline: none; }\n.btn:focus-visible { outline: 2px; }", "r12.css").counts.floor > 0, true);
    assert.equal(scanUiContent(".btn:focus-visible { outline: 2px; }", "r12.css").counts.floor, 1);
    assert.equal(scanUiContent(".btn:focus-visible { outline: #1d4ed8; }", "r12.css").counts.floor, 1);
    assert.equal(scanUiContent(".btn:focus-visible { outline: var(--ring); }", "r12.css").counts.floor, 0);
    assert.equal(scanUiContent(".card, .btn:focus { border: 1px solid #ccc; outline: none; }", "r12.css").counts.floor, 1);
    assert.equal(scanUiContent(".card { outline: none; @apply *:focus-visible:ring-2; }", "r12.css").counts.floor, 1);
    assert.equal(scanUiContent(".card:focus-visible { outline: none; @apply *:outline-2; }", "r12.css").counts.floor, 1);
    assert.equal(scanUiContent(".btn:focus { outline: none; border: 1px solid #000; border-style: none; }", "r12.css").counts.floor, 1);
    assert.equal(analyzeTailwindOutline("outline-none has-[:focus-visible]:ring-2").naked, true);
    assert.equal(analyzeTailwindOutline("has-[input:focus-visible]:ring-2 [&_button]:outline-none").naked, true);
    assert.equal(analyzeTailwindOutline("has-[button:focus-visible]:ring-2 [&_button]:outline-none").naked, false);
    assert.equal(analyzeTailwindOutline("has-[input:focus-visible]:ring-2 *:outline-none").naked, true);
    assert.equal(analyzeTailwindOutline("outline-none focus-visible:border-[0px]").naked, true);
    assert.equal(analyzeTailwindOutline("outline-none focus-visible:border-hidden").naked, true);
    assert.equal(analyzeTailwindOutline("outline-[0px]").naked, true);
    assert.equal(analyzeTailwindOutline("outline-[none]").naked, true);
    assert.equal(
      scanUiContent(".btn:focus { outline: none; }\n@media (prefers-color-scheme: dark) { .btn:focus-visible { outline: 2px solid #93c5fd; } }", "r12.css").counts.floor,
      1
    );
    assert.equal(
      scanUiContent(".btn:focus { outline: none; }\n@media (min-width: 1024px) { .btn:focus-visible { outline: 2px solid var(--ring); } }", "r12.css").counts.floor,
      1
    );
    assert.equal(
      scanUiContent("const Box = styled.div`transition: all 200ms; width: 100vw; &:focus { outline: none; }`;", "Box.tsx").counts.floor,
      3
    );
    assert.equal(
      scanUiContent("const SafeBox = styled.div`transition: opacity 200ms; width: 100%; &:focus { outline: none; } &:focus-visible { outline: 2px solid var(--ring); }`;", "Safe.tsx").counts.floor,
      0
    );
    assert.equal(scanUiContent('<div tabIndex={0} style="transition: all 200ms; width: 100vw; outline: none;">Hi</div>', "a.html").counts.floor, 3);
    assert.equal(scanUiContent('export const A = () => <div tabIndex={0} style={{ transition: "all 200ms", width: "100vw", outline: "none" }} />;', "A.tsx").counts.floor, 3);
    assert.equal(scanUiContent('<video autoplay bind:muted src="clip.mp4"></video>', "V.svelte").counts.floor, 0);
    assert.deepEqual(
      analyzeTailwindOutline("[&_button]:outline-none outline-none").uncovered.map((u) => u.tokStr),
      ["[&_button]:outline-none", "outline-none"]
    );
    assert.equal(
      scanUiContent(".before\\:content-\\[\\'\\*\\'\\]:focus { outline: none; transition: all 200ms; }\n:not(.js) .reveal { opacity: 0; }", "r12.css").counts.floor,
      3
    );
    assert.equal(scanUiContent('export const B = ({ ok }: any) => <button className={ok ? cn("outline-none", "focus-visible:ring-2") : "px-4"}>Go</button>;', "B.tsx").counts.floor, 0);
    assert.equal(scanUiContent('export const B = ({ ok }: any) => <button className={cn("px-4", ok && cn("outline-none", "focus-visible:ring-2"))}>Go</button>;', "B.tsx").counts.floor, 0);
    assert.equal(scanUiContent('<button class="focus-visible:ring-2" disabled={count < 5} class:outline-none={isFlat}>Go</button>', "Btn.svelte").counts.floor, 0);
    assert.equal(scanUiContent('<template><div :style="{ color: flag ? --retries : \'red !important\' }" /></template>', "V.vue", { tier: "all" }).counts.reflex, 1);
    assert.equal(scanUiContent('<div className="border-b-[#ff00aa] divide-[#123456] shadow-[#112233] caret-[#445566]" />', "Tw.tsx", { tier: "all" }).counts.reflex, 4);

    const r12BrokenSymDir = join(scratch, "r12-broken-sym");
    mkdirSync(join(r12BrokenSymDir, "src"), { recursive: true });
    writeFileSync(join(r12BrokenSymDir, "src/ok.css"), ".a { transition: all 200ms; }\n");
    trySymlink(join(r12BrokenSymDir, "src/nonexistent.css"), join(r12BrokenSymDir, "src/broken.css"), "file", true);
    const r12SymRes = checkTarget(r12BrokenSymDir);
    assert.equal(r12SymRes.counts.floor, 1, "Broken symlink must be skipped gracefully in collectUiFiles");
  });

  section("r13", () => {
    // Round 13 regressions (R13-A2-01..05, R13-A2-10..13):
    assert.equal(scanUiContent('export const B = ({ v }: { v: string }) => <button className={v === "outline-none" ? "px-4" : "py-2"}>Go</button>;', "r13cond.tsx").counts.floor, 0);
    assert.equal(scanUiContent('export const B = ({ v }: { v: string }) => <button className={v === "outline-none" && "px-4"}>Go</button>;', "r13and.tsx").counts.floor, 0);
    assert.equal(scanUiContent('export const C = ({ type, dir }: any) => <button aria-label="Test" style={{ transition: type === "all" ? "opacity 200ms" : "transform 200ms", outline: dir === "none" ? "2px solid blue" : "1px solid gray" }} />;', "r13st.tsx").counts.floor, 0);
    assert.equal(scanUiContent('const Btn1 = styled.button({ outline: "none", "&:focus-visible": { outline: "2px solid var(--ring)" } });\nconst Btn2 = styled.button({ "&:focus:not(:focus-visible)": { outline: "none" } });\nconst Btn3 = styled.button({ "&:focus-visible": { outline: "none", boxShadow: "0 0 0 2px var(--ring)" } });', "r13obj.tsx").counts.floor, 0);
    assert.equal(scanUiContent('const Box = styled.div`outline: none; &:focus-visible { outline: ${({ theme }) => theme.focusRing}; }`;', "r13tpl.tsx").counts.floor, 0);
    assert.equal(scanUiContent('<div style:width={"100vw"}>A</div>\n<button style:outline-style={"none"}>B</button>', "r13svbad.svelte").counts.floor, 2);
    assert.equal(scanUiContent('<button style:outline={focusRing}>A</button>\n<button style:outline={"2px solid"}>B</button>\n<div style:transition={mode === "all" ? "opacity 200ms" : "transform 200ms"}>C</div>', "r13svok.svelte").counts.floor, 0);
    assert.equal(analyzeTailwindOutline("has-[:focus-visible]:ring-2 *:focus-visible:outline-none").naked, false);
    assert.equal(analyzeTailwindOutline("focus-within:ring-2 *:focus-visible:outline-none").naked, false);
    assert.equal(analyzeTailwindOutline("has-[button:focus-visible]:ring-2 [&_button]:focus-visible:outline-none").naked, false);
    assert.equal(analyzeTailwindOutline("outline-none focus-visible:outline-[2px_solid_var(--ring)]").naked, false);
    assert.equal(analyzeTailwindOutline("outline-none focus-visible:ring-(--focus-ring)").naked, true);
    assert.equal(analyzeTailwindOutline("outline-none focus-visible:ring-2 focus-visible:ring-(--focus-ring)").naked, false);
    assert.equal(analyzeTailwindOutline("[&:nth-child(2n+1)]:outline-none focus-visible:ring-2").naked, false);
    assert.equal(analyzeTailwindOutline("outline-none focus-visible:ring-[transparent]").naked, true);
    assert.equal(analyzeTailwindOutline("outline-none focus-visible:border-[transparent]").naked, true);
    assert.equal(analyzeTailwindOutline("[&:hover_button]:outline-none focus-visible:ring-2").naked, true);
    assert.equal(scanUiContent(".field:hover:focus-within { outline: 2px solid var(--ring); }\n.field input:focus { outline: none; }", "r13hov.css").counts.floor, 1);
    assert.equal(scanUiContent(".card:not(:has(.btn:focus-visible)) { outline: 1px solid #ccc; }\n.btn:focus { outline: none; }", "r13not.css").counts.floor, 1);
    assert.equal(scanUiContent(".btn:focus { outline: none; }\n@scope (.panel) { .btn:focus-visible { outline: 2px solid var(--ring); } }", "r13scope.css").counts.floor, 1);
    assert.equal(scanUiContent('export const Meta = () => <div data-class="transition-all" data-testid="w-[100vw]" />;', "r13data.tsx").counts.floor, 0);
    assert.equal(scanUiContent('export const Helper = () => cn("px-4 transition-all w-[100vw]");', "r13hlp.tsx").counts.floor, 2);

    const r13ExtDsDir = join(scratch, "r13-ext-ds");
    mkdirSync(r13ExtDsDir, { recursive: true });
    writeFileSync(join(r13ExtDsDir, "ds.css"), "@media (prefers-color-scheme: dark) {\n  .ds-field:focus-within { outline: 2px solid #93c5fd; }\n}\n");
    writeFileSync(join(r13ExtDsDir, "app.css"), ".ds-field input:focus { outline: none; }\n");
    assert.equal(checkTarget(join(r13ExtDsDir, "app.css"), { dsCss: [join(r13ExtDsDir, "ds.css")] }).counts.floor, 1, "Conditional @media external DS CSS must not suppress unconditional consumer Floor error");
  });

  section("r14", () => {
    // Round 14 regressions (R14-A2-02..11, R14-A2-14, R14-A2-17):
    assert.equal(
      scanUiContent(
        '<button className={clsx({ "px-4": variant === "outline-none", "py-2": mode === "transition-all", "w-full": size === "w-[100vw]" })}>Go</button>\n<button className={variant === "outline-none"}>Go</button>',
        "r14objmap.tsx"
      ).counts.floor,
      0,
      "Object class maps & bare comparisons must not scan RHS comparison literals"
    );
    assert.equal(
      scanUiContent(
        '<template><button :class="{ \'px-4\': variant === \'outline-none\', \'py-2\': mode === \'transition-all\' }">Go</button></template>',
        "r14vue.vue"
      ).counts.floor,
      0
    );
    assert.equal(
      scanUiContent(
        '<button aria-label="Test" className={v === "flat" && "outline-none" || "px-4"} />\n<div style={{ transition: mode === "flat" && "all 200ms" || "opacity 200ms", width: full === true && "100vw" || "100%" }} />',
        "r14andor.tsx"
      ).counts.floor,
      3,
      "Higher-precedence && comparisons inside || must still evaluate RHS class/style values"
    );
    assert.equal(
      scanUiContent(
        ".dark\\:focus\\:outline-none { outline: none; }\n.dark\\:focus\\:outline-none:focus-visible { outline: 2px solid var(--ring); }\n.sm\\:focus-visible\\:ring { outline: none; }\n.sm\\:focus-visible\\:ring:focus-visible { outline: 2px solid var(--ring); }\n",
        "r14esc.css"
      ).counts.floor,
      0,
      "Escaped \\:focus and \\:focus-visible class names must not match pseudo-classes"
    );
    assert.equal(
      scanUiContent(
        [
          'const A = styled.div(({ theme }) => ({ transition: "all 200ms", width: "100vw", outline: "none" }));',
          'const B = styled.div({ display: "flex" }, { transition: "all 200ms", width: "100vw", outline: "none" });',
          'const C = styled.div((props) => { return { transition: "all 200ms", width: "100vw", outline: "none" }; });',
        ].join("\n"),
        "r14styledargs.tsx"
      ).counts.floor,
      9,
      "Destructured arrow, multi-arg, and block-return styled.div() must all be scanned"
    );
    assert.equal(
      scanUiContent(
        [
          ".card1 { @apply *:outline-none focus-visible:ring-2; }",
          ".card2 { @apply *:outline-none; }\n.card2:focus-visible { outline: 2px solid var(--ring); }",
          ".card3 { @apply [&_button]:outline-none; }\n.card3:focus-visible { outline: 2px solid var(--ring); }",
        ].join("\n"),
        "r14twtarget.css"
      ).counts.floor,
      3,
      "Parent self focus ring must not satisfy child *:outline-none / [&_button]:outline-none"
    );
    assert.equal(
      scanUiContent(".card-ok { @apply *:outline-none; }\n.card-ok:focus-within { outline: 2px solid var(--ring); }\n", "r14twok.css").counts.floor,
      0,
      "Parent :focus-within with visible indicator covers *:outline-none"
    );
    assert.equal(
      scanUiContent(
        [
          "const Btn1 = styled.button`\n  ${resetStyles}\n  &:focus { outline: none; }\n  &:focus-visible { outline: 2px solid var(--ring); }\n`;",
          "const Btn2 = styled.button`\n  outline: none;\n  ${baseStyles}\n  &:focus-visible { outline: 2px solid var(--ring); }\n`;",
        ].join("\n"),
        "r14tplmix.tsx"
      ).counts.floor,
      0,
      "Standalone ${mixin} inside styled template must not corrupt selector matching"
    );
    assert.equal(
      scanUiContent(
        '<button aria-label="Test" style={{ outlineWidth: isFocused ? "2px" : 0, outlineColor: isFocused ? "#1d4ed8" : "transparent", outlineOffset: 0 }} />\nconst B = styled.button({ outlineWidth: isFocused ? "2px" : 0 });\n<button style:outline-width={isFocused ? "2px" : "0"}>Go</button>',
        "r14outprop.svelte"
      ).counts.floor,
      0,
      "Conditional outlineWidth/outlineColor and outlineOffset: 0 must not false-positive"
    );
    assert.equal(
      scanUiContent(
        [
          ".a:focus-visible { outline: none; border: none; border-color: var(--ring); }",
          ".b:focus-visible { outline: none; border: 0; border-color: #1d4ed8; }",
          ".c:focus-visible { outline: none; border-width: 0; border-style: solid; }",
          ".d:focus-visible { outline: none; border-style: none !important; border: 2px solid #000; }",
          ".e:focus-visible { outline: none; border: 2px #1d4ed8; }",
        ].join("\n"),
        "r14borderbad.css"
      ).counts.floor,
      5,
      "Incomplete/overridden border tuples on :focus-visible must be flagged"
    );
    assert.equal(
      scanUiContent(".input:focus-visible { outline: none; border-color: var(--focus); }\n", "r14borderok.css").counts.floor,
      0
    );
    assert.equal(
      scanUiContent(
        [
          ".field1:focus-within:hover { outline: 2px solid var(--ring); }\n.field1 input:focus { outline: none; }",
          ".card1:hover:has(.btn1:focus-visible) { outline: 2px solid var(--ring); }\n.btn1:focus { outline: none; }",
          ".card2:has(.btn2:focus-visible):hover { outline: 2px solid var(--ring); }\n.btn2:focus { outline: none; }",
          ".card3:has(.btn3:focus-visible:hover) { outline: 2px solid var(--ring); }\n.btn3:focus { outline: none; }",
        ].join("\n"),
        "r14hover.css"
      ).counts.floor,
      4,
      "Hover-gated :focus-within / :has() indicators must fail"
    );
    assert.equal(
      scanUiContent(
        [
          'const A = styled.button({ outline: "none", "&:focus-visible": { outlineColor: "var(--ring)" } });',
          'const B = styled.button({ outline: "none !important", "&:focus-visible": { outline: "2px solid var(--ring)" } });',
          'const C = styled.button({ "&:focus-visible": { outline: "2px solid var(--ring)" }, "&:focus": { outline: "none" } });',
        ].join("\n"),
        "r14objfocus.tsx"
      ).counts.floor,
      3,
      "CSS-in-JS object focus checking must enforce suppressedProps, !important, and object key order"
    );
    assert.equal(
      scanUiContent(
        ".btn {\n  &:focus {\n    outline: none;\n    &:focus-visible { outline: 2px solid var(--ring); }\n  }\n}\n.btn2:focus { outline: none; }\n.btn2:focus:focus-visible { outline: 2px solid var(--ring); }\n",
        "r14nestfv.css"
      ).counts.floor,
      0,
      "Nested &:focus { &:focus-visible } and :focus:focus-visible must count as safe :focus-visible replacement"
    );
    assert.equal(
      scanUiContent(".panel:not(.reveal) { opacity: 0; }\n.card:not([data-reveal]) { opacity: 0; }\n", "r14revealnot.css").counts.floor,
      0,
      ":not(.reveal) and :not([data-reveal]) must not false-positive dsaf/no-hidden-at-rest"
    );
  });

  section("r15", () => {
    // Round 15 regressions (R15-A2-01, R15-A2-04, R15-A2-05, R15-A2-06, R15-A2-07, R15-A2-10, R15-A2-11):
    assert.equal(
      scanUiContent(
        [
          'const StyledBtn = styled(Button, { shouldForwardProp: (p) => p !== "active" })`transition: all 200ms; width: 100vw; outline: none;`;',
          'const StyledObj = styled(Button, { shouldForwardProp: (p) => p !== "active" })({ transition: "all 200ms", width: "100vw", outline: "none" });',
        ].join("\n"),
        "r15styled.tsx"
      ).counts.floor,
      6,
      "Nested parens inside styled(Comp, { shouldForwardProp }) must scan all 6 Floor violations"
    );
    assert.equal(
      scanUiContent(".btn { outline: none; }\n.btn:focus-visible { outline: revert; }\n", "r15revert.css").counts.floor,
      0,
      "outline: revert on :focus-visible must be treated as visible focus ring"
    );
    assert.equal(
      scanUiContent(
        [
          ".a:focus-visible { outline: 2px solid rgba(0, 0, 0, 0); }",
          ".b:focus-visible { outline-color: rgba(0, 0, 0, 0); }",
          ".c:focus-visible { outline: 2px solid #0000; }",
          ".d:focus-visible { outline: 2px solid #00000000; }",
          ".e:focus-visible { outline: 2px solid oklch(0.5 0.2 250 / 0); }",
          ".f:focus-visible { outline: none; border: 2px solid #0000; }",
          ".g:focus-visible { outline: none; border: 2px solid oklch(0.5 0.2 250 / 0); }",
          ".h:focus-visible { outline: none; box-shadow: 0 0 0 2px transparent; }",
          ".i:focus-visible { outline: none; box-shadow: 0 0 0 2px rgba(0, 0, 0, 0); }",
          ".j:focus-visible { outline: none; box-shadow: none !important; box-shadow: 0 0 0 2px var(--ring); }",
          ".k:focus-visible { outline: none; box-shadow: none ! important; }",
        ].join("\n"),
        "r15zeroalpha.css"
      ).counts.floor,
      11,
      "Zero-alpha outline/border/box-shadow and !important box-shadow resets must fail dsaf/no-outline-none-naked"
    );
    assert.equal(
      scanUiContent(
        [
          ".menu-item { outline: none; }\n.menu-item[data-highlighted] { border: none; }",
          ".menu-item2 { outline: none; }\n.menu-item2[data-highlighted] { background: transparent; }",
          ".tab { outline: none; }\n.tab[aria-selected='true'] { --tab-background: var(--surface-active); }",
          ".menu-item3:focus { outline: none; }\n.menu-item3[data-highlighted] { outline: none; }",
        ].join("\n"),
        "r15itemhighlight.css"
      ).counts.floor,
      5,
      "Invisible declarations and CSS custom props inside item highlight rules must not suppress outline-none"
    );
    assert.equal(
      scanUiContent(
        [
          'const A = styled.button(({ theme }) => ({ outline: "none", "&:focus-visible": { outline: theme.focusRing } }));',
          'const B = styled.button(({ theme }) => ({ outline: "none", "&:focus-visible": { boxShadow: theme.focusShadow } }));',
          'const C = styled.button({ outline: 0, "&:focus-visible": { outlineStyle: "solid", outlineWidth: 2 } });',
        ].join("\n"),
        "r15objok.tsx"
      ).counts.floor,
      0,
      "Dynamic theme focus tokens and numeric outlineWidth: 2 in CSS-in-JS objects must pass"
    );
    assert.equal(
      scanUiContent(
        [
          'const D = styled.button(({ active }) => ({ "&:focus-visible": { outline: "none", boxShadow: active ? "0 0 0 2px blue" : "none" } }));',
          'const E = styled.div({ "&:has(input:focus-visible)": { outline: "2px solid blue" }, "& button:focus": { outline: "none" } });',
          'const F = styled.div({ "& .other:focus-within": { outline: "2px solid blue" }, "& .btn:focus": { outline: "none" } });',
        ].join("\n"),
        "r15objbad.tsx"
      ).counts.floor,
      3,
      "Conditional boxShadow: ... : none and unrelated :has() / :focus-within siblings in CSS-in-JS objects must fail"
    );
    for (const twBad of [
      "[&_button]:outline-none has-[button:hover:focus-visible]:ring-2",
      "outline-none focus-visible:border-b-0",
      "outline-none focus-visible:border-t-transparent",
      "outline-none focus-visible:ring-blue-500/0",
      "outline-none focus-visible:outline-blue-500/0",
      "outline-none focus-visible:border-blue-500/0",
      "outline-none focus-visible:ring-opacity-0",
    ]) {
      assert.equal(analyzeTailwindOutline(twBad).naked, true, `Tailwind pattern must be flagged naked: ${twBad}`);
    }
    assert.equal(analyzeTailwindOutline("outline-none focus-visible:border").naked, false, "Bare focus-visible:border must be accepted");
    assert.equal(
      scanUiContent(
        `<div style="width: {full ? '100vw' : '100%'}; transition: {ok ? 'all 200ms' : 'opacity 200ms'}" class:transition-all={ok} />`,
        "r15svelte.svelte"
      ).counts.floor,
      3,
      "Svelte interpolated style=... and class:transition-all must catch all 3 Floor violations"
    );
  });

  section("r16", () => {
    // Round 16 regressions (R16-A2-01..06, R16-A2-08, R16-A2-10, R16-A2-11, R16-A2-14, R16-A2-19):
    const r16SvgSelfClosing = [
      "export function Chart() {",
      "  return (",
      "    <div>",
      '      <svg ref={chartRef} className="w-full h-64" />',
      '      <div tabIndex={0} className="bg-[#ef4444]" style={{ outline: "none", transition: "all 200ms", color: "#ff00aa !important" }}>Drift</div>',
      '      <svg viewBox="0 0 24 24"><path d="M0 0" /></svg>',
      "    </div>",
      "  );",
      "}",
    ].join("\n");
    const r16SvgRes = scanUiContent(r16SvgSelfClosing, "r16svg.tsx", { tier: "all" });
    assert.equal(r16SvgRes.counts.floor, 2, "Self-closing <svg /> must not blank intervening UI Floor rules");
    assert.equal(r16SvgRes.counts.reflex >= 2, true, "Self-closing <svg /> must not blank intervening bg-[#...] / !important Reflex rules");

    assert.equal(
      scanUiContent(
        [
          '<button aria-label="Test" style={{ outline: isFlat ? "none" : undefined }} />',
          '<button aria-label="Test" style={{ outline: isFlat ? "none" : null }} />',
          '<button aria-label="Test" style={{ outline: isFlat ? "none" : false }} />',
          'const B = styled.button(({ flat }) => ({ outline: flat ? "none" : undefined }));',
        ].join("\n"),
        "r16falsy.tsx"
      ).counts.floor,
      4,
      "Conditional outline none paired with undefined/null/false must fail Floor in TSX"
    );
    assert.equal(
      scanUiContent('<button style:outline={isFlat ? "none" : null}>Go</button>', "r16falsy.svelte").counts.floor,
      1,
      "Conditional Svelte style:outline none paired with null must fail Floor"
    );

    for (const twBad of [
      "[&_button]:outline-none has-[button.primary:focus-visible]:ring-2",
      "[&_button]:outline-none has-[button[data-active]:focus-visible]:ring-2",
      "focus-visible:outline-transparent",
      "outline-none focus-visible:ring-[length:0px]",
      "outline-none focus-visible:outline-[color:transparent]",
      "outline-none focus-visible:ring-[0.0px]",
    ]) {
      assert.equal(analyzeTailwindOutline(twBad).naked, true, `Tailwind bypass must fail: ${twBad}`);
    }
    for (const twGood of [
      "[&_button.primary]:outline-none has-[button:focus-visible]:ring-2",
      "focus-visible:outline-none focus:ring-2",
    ]) {
      assert.equal(analyzeTailwindOutline(twGood).naked, false, `Valid Tailwind focus must pass: ${twGood}`);
    }
    assert.equal(
      scanUiContent(
        [
          ".toolbar button:focus { outline: none; } .toolbar:has(button.primary:focus-visible) { outline: 2px solid blue; }",
          ".card:has(.btn.primary:focus-visible) { outline: 2px solid blue; } .btn:focus { outline: none; }",
          ".card:has(input.btn2:focus-visible) { outline: 2px solid blue; } .btn2:focus { outline: none; }",
          "main:focus .b1 { border: 1px solid #ccc; outline: none; }",
          ".panel:focus-within .b2 { border: 1px solid #ccc; outline: none; }",
          ".card:has(input:focus) .b3 { box-shadow: 0 1px 2px #000; outline: none; }",
          ".reveal { opacity: 0 ! important; }",
          ".btn3:focus-visible { outline: .0px solid var(--ring); }",
        ].join("\n"),
        "r16cssbad.css"
      ).counts.floor,
      8
    );
    assert.equal(
      scanUiContent(
        ".toolbar button.primary:focus { outline: none; }\n.toolbar:has(button:focus-visible) { outline: 2px solid blue; }\n",
        "r16cssgood.css"
      ).counts.floor,
      0
    );
    assert.equal(scanUiContent('export const Hero = () => <Video autoPlay src="/hero.mp4" />;\n', "Hero.tsx").counts.floor, 0);
    assert.equal(
      scanUiContent(
        [
          "<button style=\"outline: 2px solid {active ? '#1d4ed8' : '#64748b'}\">Go</button>",
          "<button style=\"outline: {active ? '2px' : '3px'} solid var(--ring)\">Go2</button>",
        ].join("\n"),
        "r16svelteoutline.svelte"
      ).counts.floor,
      0
    );
    assert.equal(
      scanUiContent(
        [
          ".btn:focus-visible { outline: 2px solid color-mix(in srgb, var(--ring) 80%, rgba(0, 0, 0, 0)); }",
          ".btn2:focus-visible { outline: 2px solid color-mix(in srgb, var(--ring) 80%, #0000); }",
          ".btn3:focus-visible { outline: none; box-shadow: 0 0 0 2px color-mix(in srgb, var(--ring) 80%, rgba(0, 0, 0, 0)); }",
          ".btn4:focus-visible { outline: 2px solid var(--ring, rgba(0, 0, 0, 0)); }",
        ].join("\n"),
        "r16colormix.css"
      ).counts.floor,
      0
    );
    assert.equal(
      scanUiContent(
        '<div style:padding|important="13px" style:width|important="100vw" style:transition|important="all 200ms" style:outline|important="none">Hi</div>',
        "r16svelteimp.svelte"
      ).counts.floor,
      3
    );
    assert.equal(
      scanUiContent(
        '<button className="before:content-[\'transition-all\'] after:content-[\'w-[100vw]\']">Go</button>',
        "r16arbcontent.tsx"
      ).counts.floor,
      0
    );
  });

  section("r17", () => {
    // Round 17 regressions (R17-A2 H1-H9):
    assert.equal(
      scanUiContent('.badge::after { content: "transition: all 200ms; width: 100vw; outline: none;"; }\n', "r17h1.css").counts.floor,
      0,
      "H1: quoted CSS strings in content: must not trigger Floor FPs"
    );
    assert.equal(
      scanUiContent('.b:focus-visible { content: "outline: 2px solid blue; box-shadow: 0 0 0 2px blue;"; outline: none; }\n', "r17h1b.css").counts.floor,
      1,
      "H1: quoted CSS strings in content: must not act as visible focus replacement"
    );
    assert.equal(
      scanUiContent('.hero { background: url(data:image/png;base64,abc); }\n.c { @apply outline-none before:content-["x"] focus-visible:outline-2; }\n', "r17h1c.css").counts.floor,
      0
    );
    assert.equal(
      scanUiContent(
        [
          '<button aria-label="Test" className="outline-[0px_solid_red]">a</button>',
          '<button className="outline-[2px_solid_transparent]">b</button>',
          '<button className="outline-[#0000]">c</button>',
          '<button className="outline-none focus-visible:outline-[2px_solid_transparent]">d</button>',
          '<button className="outline-none focus-visible:outline-[0px_solid_red]">e</button>',
          '<button className="outline-none focus-visible:outline-[2px_none_#000]">f</button>',
          '<button className="outline-none focus-visible:border-[2px_solid_transparent]">g</button>',
          '<button className="outline-none focus-visible:border-[0_solid_red]">h</button>',
        ].join("\n"),
        "r17h2.tsx"
      ).counts.floor,
      8,
      "H2: multi-token & alpha-hex arbitrary Tailwind outline/border removals must fail Floor"
    );
    assert.equal(
      scanUiContent(
        [
          ".btn1 { @apply focus-visible:outline-2 focus-visible:outline-none; }",
          ".btn2:focus-visible { @apply outline-2 outline-none; }",
          ".btn3 { @apply focus-visible:outline-2; @apply focus-visible:outline-none; }",
        ].join("\n"),
        "r17h3.css"
      ).counts.floor,
      3,
      "H3: later @apply outline removal must override preceding focus-visible:outline-2"
    );
    assert.equal(
      scanUiContent(".btn-ok { @apply focus-visible:ring-2 focus-visible:outline-none; }\n.btn-ok2 { @apply focus-visible:outline-none; @apply focus-visible:outline-2; }\n", "r17h3ok.css").counts.floor,
      0
    );
    assert.equal(hasZeroAlphaColor("rgba(var(--rgb, rgb(0, 0, 0)), 0)"), true, "H4: nested fallback inside var() must still detect zero alpha");
    assert.equal(
      scanUiContent(".a { outline: none; }\n.a:focus-visible { outline: 2px solid rgba(var(--rgb, rgb(0, 0, 0)), 0); }\n", "r17h4.css").counts.floor,
      2
    );
    assert.equal(
      scanUiContent(".a:focus-visible { outline: none; box-shadow: 0 0 0 0 var(--ring); }\n", "r17h5.css").counts.floor,
      1,
      "H5: zero blur & zero spread box-shadow 0 0 0 0 var(--ring) must not pass as focus ring"
    );
    assert.equal(
      scanUiContent(".ok:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--ring); }\n", "r17h5ok.css").counts.floor,
      0
    );
    assert.equal(
      scanUiContent(
        [
          "export const A = ({ full, ok, flat }: any) => (",
          "  <div style={{",
          '    width: `${full ? "100vw" : "100%"}`,',
          '    transition: `${ok ? "all" : "opacity"} 200ms`,',
          '    outline: `${flat ? "none" : "2px solid blue"}`',
          "  }} />",
          ");",
        ].join("\n"),
        "r17h6.tsx"
      ).counts.floor,
      3,
      "H6: JSX template literal interpolations must catch 100vw, transition all, and non-focus-gated outline none"
    );
    assert.equal(
      scanUiContent(
        'export const F = ({ isFocused }: any) => <button aria-label="Test" style={{ outline: `${isFocused ? "2px" : "0"} solid blue` }} />;',
        "r17h6ok.tsx"
      ).counts.floor,
      0,
      "H6: focus-gated template outline toggle must pass Floor"
    );
    assert.equal(
      scanUiContent('<div style:width="{full ? \'100vw\' : \'100%\'}" />', "r17h7bad.svelte").counts.floor,
      1,
      "H7: Svelte quoted style:width with {expr} must catch 100vw"
    );
    assert.equal(
      scanUiContent(
        '<div style:transition="{mode === \'all\' ? \'opacity 200ms\' : \'transform 200ms\'}" />\n<div style:outline="{active ? \'1px solid\' : \'2px dashed\'}" />',
        "r17h7ok.svelte"
      ).counts.floor,
      0,
      "H7: Svelte quoted style:transition/outline comparison & visible branches must not false-positive"
    );
    assert.equal(
      scanUiContent(
        'export const B = ({ x }: any) => <button className={/"/.test(x) ? "outline-none" : "px-4"}>Go</button>;\nexport const B2 = ({ x }: any) => <div style={{ width: /"/.test(x) ? "100vw" : "100%" }} />;',
        "r17h8.tsx"
      ).counts.floor,
      2,
      "H8: JS regex literals containing quotes must not break className or style extraction"
    );
    assert.equal(
      scanUiContent('<div class:w-[100vw]={full} class:min-w-[100vw]={full} class:max-w-[100vw]={false} />', "r17h9.svelte").counts.floor,
      2,
      "H9: Svelte class:w-[100vw] and min-w-[100vw] must flag Floor while falsy max-w ignores"
    );
    assert.throws(() => parseFlagArgs(["check", ".", "--ds-css", ""]), /non-empty/);
    assert.throws(() => discoverExternalDsCss(".", [""]), /cannot be empty/);
  });

  section("r18", () => {
    // Round 18 regressions (A2 #2,#3,#4,#5,#6,#11,#14,#15,#19)
    assert.equal(
      scanUiContent(`<div tabIndex={0} style="--c: {/'/.test(x) ? '1' : '2'}; width: 100vw; transition: all 200ms; outline: none;" />\n`, "r18a.svelte").counts.floor,
      3,
      "R18 #2: Svelte style='...' splitter skips regex quotes inside {...}"
    );
    for (const twBad of [
      "outline-none focus-visible:ring-opacity-50",
      "outline-none focus-visible:ring-[2px_solid_transparent]",
      "outline-none focus-visible:ring-[0px_#1d4ed8]",
      "outline-none focus-visible:ring-2 focus-visible:ring-transparent",
      "outline-none focus-visible:ring-2 focus-visible:ring-0",
      "outline-none focus-visible:ring-transparent focus-visible:ring-2",
    ]) {
      assert.equal(analyzeTailwindOutline(twBad).naked, true, `R18 #3: must reject invisible ring utility set: ${twBad}`);
    }
    assert.equal(analyzeTailwindOutline("outline-none focus-visible:ring-2 focus-visible:ring-blue-500").naked, false);
    assert.equal(analyzeTailwindOutline("outline-none focus-visible:ring-transparent focus-visible:ring-2 focus-visible:ring-blue-500").naked, false);
    assert.equal(
      scanUiContent('<div tabIndex={0} style={{ ...(full && { width: "100vw", outline: "none" }) }} />\n', "r18spread.tsx").counts.floor,
      2,
      "R18 #4: parseJsObjectEntries must inspect spread object literals"
    );
    assert.equal(
      scanUiContent('<div style={{ outline: "2px" + " solid blue", width: "100" + "vw" }} />\n', "r18plus.tsx").counts.floor,
      1,
      "R18 #4: + concatenation joins static outline/width parts"
    );
    assert.equal(
      scanUiContent('<div style={{ outline: "2px solid " + (isFocused ? "blue" : "transparent") }} />\n', "r18pluscond.tsx").counts.floor,
      0,
      "R18 #4: + concatenation with conditional focus outline must not false-positive"
    );
    assert.equal(
      scanUiContent('.item { outline: none; }\n.item[data-highlighted] { content: "background: #1d4ed8;"; }\n', "r18contentfn.css").counts.floor,
      1,
      "R18 #5: quoted content: background string must not satisfy focus indicator"
    );
    assert.equal(
      scanUiContent('.btn { content: "@apply !outline-none"; outline: none; }\n.btn:focus-visible { outline: 2px solid blue; }\n', "r18contentfp.css").counts.floor,
      0,
      "R18 #5: quoted content: @apply !outline-none string must not suppress :focus-visible"
    );
    assert.equal(
      scanUiContent(".card:focus-within .unrelated { outline: 2px solid blue; }\n.card input:focus { outline: none; }\n", "r18within.css").counts.floor,
      1,
      "R18 #6: descendant :focus-within on unrelated element must not cover ancestor input"
    );
    assert.equal(
      scanUiContent('.tip::after { content: "#ff00aa rgb(255, 0, 0) !important"; }\n', "r18reflex.css", { tier: "all" }).active.length,
      0,
      "R18 #11: CSS content: strings must not trigger hardcoded-color or important-override"
    );
    assert.equal(
      scanUiContent('<div style={{ "--x": cond ?\n  "red !important"\n  : "blue" }} />\n', "r18var.tsx", { tier: "all" }).counts.reflex,
      0,
      "R18 #11: multiline JS custom property ternary must be blanked without leaking !important"
    );
    assert.equal(
      scanUiContent("const s = 'a=`';\nconst html = `\n  <div class=\"\n`;\nexport const B = () => <button className=\"outline-none\">Go</button>;\n", "r18tpl.tsx").counts.floor,
      1,
      "R18 #14: backtick inside single-quoted JS string must not start multiline template literal"
    );
    assert.equal(hasZeroAlphaColor("oklch(calc(min(0.5, 0.6)) 0.2 250 / 0)"), true);
    assert.equal(hasZeroAlphaColor("rgba(var(--rg), 255, 0)"), true);
    assert.equal(hasZeroAlphaColor("rgb(0 0 0 / none)"), true);
    writeFileSync(join(scratch, "r18empty.css"), ".a { color: red; }\n");
    assert.throws(() => checkFile(join(scratch, "r18empty.css"), { dsCss: "" }), /empty/i);
    assert.throws(() => checkTarget(join(scratch, "r18empty.css"), { dsCss: "" }), /empty/i);
  });

  section("r19", () => {
    // Round 19 regressions (R19-A2-01,03,04,05,06,14):
    assert.equal(
      scanUiContent('<div style={{ "--x": `hello ${world}` }} />', "r19var.tsx", { tier: "all" }).counts.floor,
      0,
      "R19 #1: --var template interpolation in --tier all must not throw ReferenceError"
    );
    assert.equal(analyzeTailwindOutline("outline-none focus-visible:outline-2 focus-visible:outline-blue-500/0").naked, true);
    assert.equal(analyzeTailwindOutline("outline-none focus-visible:outline-2 focus-visible:outline-opacity-0").naked, true);
    assert.equal(analyzeTailwindOutline("outline-none focus-visible:border-2 focus-visible:border-x-0 focus-visible:border-y-0").naked, true);
    assert.equal(hasZeroAlphaColor("hsl(var(--h), 100%, 0%)"), false);
    assert.equal(hasZeroAlphaColor("rgb(var(--r), var(--g), 0)"), false);
    assert.equal(
      scanUiContent(".btn:focus-visible { outline: 2px solid hsl(var(--h), 100%, 0%); }", "r19hsl.css").counts.floor,
      0,
      "R19 #4: opaque 3-arg hsl/rgb with var() and 0 3rd channel must stay visible"
    );
    assert.equal(
      scanUiContent(".card:has(.btn:focus-visible) .unrelated { outline: 2px solid blue; }\n.btn:focus { outline: none; }\n", "r19has.css").counts.floor,
      1,
      "R19 #5: :has() on ancestor must not suppress subject :focus { outline: none }"
    );
    assert.equal(
      scanUiContent('<button aria-label="Test" style={{ outline: isFocused ? "none" : "2px solid blue" }} />', "r19inv.tsx").counts.floor,
      1,
      "R19 #6: inverted focus-gated outline must flag none on focused branch"
    );
    assert.equal(
      scanUiContent('<button aria-label="Test" style={{ ...(isFocused ? { outline: "2px solid blue" } : { outline: "none" }) }} />', "r19sp.tsx").counts.floor,
      0,
      "R19 #6: spread focus ternary with visible focused branch must pass"
    );
    assert.equal(
      scanUiContent('const q = gql`\n  <div class="\n`;\nexport const B = () => <button className="outline-none">Go</button>;\n', "r19gql.tsx").counts.floor,
      1,
      "R19 #14: non-whitelisted tagged template unclosed quote must not swallow later outline-none"
    );
  });

  section("r20", () => {
    // Round 20 regression (R20-A4-M2): --tier reflex scans and gates strictly on Reflex rules without running Floor rules
    const r20RefDir = join(scratch, "r20-reflex-tier");
    mkdirSync(r20RefDir, { recursive: true });
    writeFileSync(join(r20RefDir, "mix.css"), ".a:focus { outline: none; }\n.b { color: #ff00aa !important; }\n");
    writeFileSync(join(r20RefDir, "floorOnly.css"), ".a:focus { outline: none; }\n");
    const r20RefOnly = checkTarget(join(r20RefDir, "floorOnly.css"), { tier: "reflex" });
    assert.equal(r20RefOnly.passed, true);
    assert.equal(r20RefOnly.counts.floor, 0);
    assert.equal(r20RefOnly.counts.reflex, 0);
    const r20RefMix = checkTarget(join(r20RefDir, "mix.css"), { tier: "reflex" });
    assert.equal(r20RefMix.passed, false);
    assert.equal(r20RefMix.counts.floor, 0);
    assert.equal(r20RefMix.counts.reflex, 2);
    const r20StdinRef = runHookStdin(JSON.stringify({ file_path: join(r20RefDir, "floorOnly.css") }), { tier: "reflex" });
    assert.deepEqual(r20StdinRef, {});

    // Round 20 Area 2 regressions (R20-A2-H1,H2,H3,H4,H5,H7,L14,L15):
    assert.equal(scanUiContent(".btn { @apply outline-none focus-visible:ring-2 focus-visible:ring-0; }", "r20a.css").counts.floor, 1);
    assert.equal(scanUiContent(".btn { @apply outline-none focus-visible:border-2 focus-visible:border-x-0 focus-visible:border-y-0; }", "r20b.css").counts.floor, 1);
    assert.equal(scanUiContent(".btn { outline: none; }\n.btn:focus-visible { @apply ring-2 ring-0; }", "r20c.css").counts.floor, 1);
    assert.equal(analyzeTailwindOutline("outline-none focus:ring-2 focus-visible:ring-0").naked, true);
    assert.equal(scanUiContent('<button aria-label="Test" style={{ outline: (!isFocused) ? "2px solid blue" : "none" }} />', "r20p1.tsx").counts.floor, 1);
    assert.equal(scanUiContent('<button aria-label="Test" style={{ ...((!isFocused) ? { outline: "2px solid blue" } : { outline: "none" }) }} />', "r20p2.tsx").counts.floor, 1);
    assert.equal(scanUiContent('<button aria-label="Test" style={{ outline: (!isFocused) ? "none" : "2px solid blue" }} />', "r20p3.tsx").counts.floor, 0);
    assert.equal(scanUiContent('<video autoPlay onEnded={() => /"/.test(x)} src="a.mp4" />', "r20vid.tsx").counts.floor, 1);
    assert.equal(
      scanUiContent('export const A = () => <div>{`\n  <div class="\n`}</div>;\nexport const B = () => <button className="outline-none">Go</button>;', "r20t1.tsx").counts.floor,
      1
    );
    assert.equal(
      scanUiContent('const q = gql<User>`\n  <div class="\n`;\nexport const B = () => <button className="outline-none">Go</button>;', "r20t2.tsx").counts.floor,
      1
    );
    assert.equal(
      scanUiContent('const B = styled.button(({ isFocused }) => ({ ...(isFocused ? { outline: "2px solid blue" } : { outline: "none" }) }));', "r20st.tsx").counts.floor,
      0
    );
    assert.equal(
      scanUiContent('export const B = ({ isFocused }: any) => <button aria-label="Test" style={isFocused ? { outline: "2px solid blue" } : { outline: "none" }} />;', "r20top.tsx").counts.floor,
      0
    );
    assert.equal(
      scanUiContent('<button aria-label="Test" style={{ ...(isFocused ? { outline: "none", border: "2px solid blue" } : { outline: "none" }) }} />', "r20brd.tsx").counts.floor,
      0
    );
    assert.equal(
      scanUiContent('<div\n  title=\'Use "--x": val\'\n  style={{ color: "red !important" }}\n/>', "r20str.tsx", { tier: "all" }).counts.reflex,
      1
    );
    assert.equal(
      scanUiContent('const B = styled.div`--custom: #ff00aa !important; color: var(--fg);`;', "r20l14.tsx", { tier: "all" }).counts.reflex,
      0
    );
  });

  section("r21", () => {
    // Round 21 regressions (R21-A2-H1, R21-A2-H2, R21-A2-M1, R21-A2-M3, R21-A2-M5, R21-A2-L1):
    assert.equal(scanUiContent('<button aria-label="Test" style={{ outline: !!isFocused ? "2px solid blue" : "none" }} />', "r21h1a.tsx").counts.floor, 0);
    assert.equal(scanUiContent('<button aria-label="Test" style={{ ...(!!isFocused ? { outline: "2px solid blue" } : { outline: "none" }) }} />', "r21h1b.tsx").counts.floor, 0);
    assert.equal(scanUiContent('<button aria-label="Test" style={{ outline: !!isFocused ? "none" : "2px solid blue" }} />', "r21h1c.tsx").counts.floor, 1);
    assert.equal(
      scanUiContent('const q = gql<{ id: string }>`\n  <div class="\n`;\nexport const B = () => <button className="outline-none">Go</button>;', "r21h2.tsx").counts.floor,
      1
    );
    assert.equal(analyzeTailwindOutline("outline-none focus-visible:ring-2 !focus:ring-0").naked, true);
    assert.equal(analyzeTailwindOutline("outline-none focus-visible:ring-2 focus:ring-0!").naked, true);
    assert.equal(analyzeTailwindOutline("outline-none focus-visible:ring-2 focus:ring-0").naked, false);
    assert.equal(analyzeTailwindOutline("outline-none focus-visible:ring-2 !focus:ring-0 !focus-visible:ring-2").naked, false);
    assert.equal(
      scanUiContent('<div tabIndex={0} :style="[isFocused ? { outline: \'2px solid blue\' } : { outline: \'none\' }]" />', "r21l1a.vue").counts.floor,
      0
    );
    assert.equal(
      scanUiContent('<button aria-label="Test" style={active ? (isFocused ? { outline: "2px solid blue" } : { outline: "none" }) : {}} />', "r21l1b.tsx").counts.floor,
      0
    );
    assert.equal(
      scanUiContent('<div style="--x: {active ? \'#ff00aa !important\' : \'#112233\'}; color: var(--x);" />', "r21m5.svelte", { tier: "reflex" }).counts.reflex,
      0
    );
    assert.equal(
      scanUiContent('const G = styled.div`&::after { content: "${y ? \'a"\' : \'c\'}"; } --custom: #ff00aa !important;`;', "r21m3a.tsx", { tier: "reflex" }).counts.reflex,
      0
    );
    assert.equal(
      scanUiContent('const H = styled.div`--custom: "${y ? \'a"\' : \'c\'}"; color: #ff00aa !important;`;', "r21m3b.tsx", { tier: "reflex" }).counts.reflex,
      2
    );
  });

  section("r22", () => {
    // Round 22 regressions (R22-A2-H1, R22-A2-H2, R22-A2-M1, R22-A2-M2, R22-A2-M3, R22-A2-M5):
    // H1: leading negation in compound logical guard (!loading && isFocused) must not flip arm polarity
    assert.equal(scanUiContent('<button aria-label="Test" style={{ outline: !loading && isFocused ? "2px solid blue" : "none" }} />', "r22h1a.tsx").counts.floor, 0);
    assert.equal(scanUiContent('<button aria-label="Test" style={{ outline: !loading && isFocused ? "none" : "2px solid blue" }} />', "r22h1b.tsx").counts.floor, 1);
    assert.equal(scanUiContent('<button aria-label="Test" style={{ outline: !(loading || isFocused) ? "none" : "2px solid blue" }} />', "r22h1c.tsx").counts.floor, 0);
    assert.equal(scanUiContent('<button aria-label="Test" style={{ outline: (!isFocused) && ready ? "none" : "2px solid blue" }} />', "r22h1d.tsx").counts.floor, 0);

    // H2: indented JSX prose backtick must not open multiline template literal & swallow dsaf-ignore
    assert.equal(
      scanUiContent('<p>\n  `literal backtick in JSX prose\n</p>\n{/* dsaf-ignore dsaf/important-override -- approved editorial badge */}\n<div style={{ color: "red !important" }} />', "r22h2.tsx", { tier: "all" }).counts.reflex,
      0
    );

    // M1: Svelte style:--* custom property directive masking (quoted & expression)
    assert.equal(
      scanUiContent('<div style:--accent="red !important" style:--ring={active ? "red !important" : "blue"} />', "r22m1.svelte", { tier: "reflex" }).counts.reflex,
      0
    );

    // M2: JSX prose comma/semicolon before "--fake-x": must not swallow later real !important
    assert.equal(
      scanUiContent('export const P = () => <p>Syntax; "--fake-b": <span style={{ color: "#112233 !important" }} /></p>;', "r22m2.tsx", { tier: "reflex" }).counts.reflex,
      2
    );

    // M3: Trailing TS 'as' / 'satisfies' type assertions must unwrap cleanly
    assert.equal(
      scanUiContent('<button aria-label="Test" style={(isFocused ? { outline: "2px solid blue" } : { outline: "none" }) as React.CSSProperties} />', "r22m3a.tsx").counts.floor,
      0
    );
    assert.equal(
      scanUiContent('<button aria-label="Test" style={{ width: (full ? "100vw" : "100%") as any }} />', "r22m3b.tsx").counts.floor,
      1
    );

    // M5: Nested css`...` inside styled`...` ${...} masks content strings & keeps real !important
    assert.equal(
      scanUiContent('const B = styled.div`${(p) => p.hot ? css`content: "!important";` : ""}`;', "r22m5a.tsx", { tier: "reflex" }).counts.reflex,
      0
    );
    assert.equal(
      scanUiContent('const B = styled.div`${(p) => p.hot ? css`color: red !important;` : ""}`;', "r22m5b.tsx", { tier: "reflex" }).counts.reflex,
      1
    );
  });

  const hookSelfPath = fileURLToPath(HOOK_MODULE_URL);
  section("r22-cli", () => {
    assert.equal(spawnSync(process.execPath, [hookSelfPath, "--bogus"], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [hookSelfPath, "check", scratch, "--bogus"], { encoding: "utf8" }).status, 2);
  });

  section("r23", () => {
    // Round 23 regressions (#15, #16, #18, #23, #24, #25, #26, #39)
    assert.equal(scanUiContent(".popup-trigger:focus { outline: none; }\n", "r23pop.css").counts.floor, 1);
    assert.equal(
      scanUiContent(
        "export const Doc = () => (<><button title='Example: class=\"outline-none\"'>Tip</button><p>Avoid class=\"transition-all w-[100vw]\"</p><code>{'<video autoplay src=\"a.mp4\" />'}</code></>);\n",
        "r23doc.tsx"
      ).counts.floor,
      0
    );
    assert.equal(scanUiContent('.a { @apply before:content-["a transition-all b"]; }\n', "r23app.css").counts.floor, 0);
    assert.equal(scanUiContent("<button style:outline=\"{isFocused ? '2px' : '0'} solid blue\">Go</button>", "r23sv1.svelte").counts.floor, 0);
    assert.equal(scanUiContent('<button style="outline: {isFocused ? \'2px\' : \'0\'} solid blue">Go</button>', "r23sv2.svelte").counts.floor, 0);
    assert.equal(scanUiContent('export const A = () => <button className={(v === "outline-none" ? "px-4" : "py-2") as string}>Go</button>;', "r23cast1.tsx").counts.floor, 0);
    assert.equal(scanUiContent('export const B = () => <button className={clsx({ "px-4": v === "transition-all" }) as string}>Go</button>;', "r23cast2.tsx").counts.floor, 0);
    assert.equal(scanUiContent('<button class:transition-all={x === "}" ? false : false}>Ok</button>', "r23sv3.svelte").counts.floor, 0);
    assert.equal(scanUiContent("<button class:outline-none={true} class:focus-visible:ring-2={true}>Ok</button>", "r23sv4.svelte").counts.floor, 0);
    assert.equal(scanUiContent('.a::before { content: "p-[12px] bg-[#ff00aa]"; }\n', "r23arb.css", { tier: "all" }).counts.reflex, 0);
    for (const cliBad of [
      ["check", scratch, "--tier", ""],
      ["install", "--dir", scratch, "--agent", ""],
      ["install", "--dir", scratch, "--agent", "bogus"],
      ["check", ""],
      ["check", "   "],
      ["check", scratch, "extra"],
    ]) {
      assert.equal(spawnSync(process.execPath, [hookSelfPath, ...cliBad], { encoding: "utf8" }).status, 2);
    }
  });

  section("r24", () => {
    // Round 24 regressions (A2-H1/H4/M3/M5/M6/L1)
    assert.equal(scanUiContent('export const A = ({ cls }: any) => <button className={cls === "transition-all" ? "px-2" : "py-2"}>Ok</button>;', "r24h1a.tsx").counts.floor, 0);
    assert.equal(scanUiContent(`<button className="before:content-['transition-all'] after:content-['w-[100vw]'] before:content-['outline-none'] px-2">Ok</button>`, "r24h1b.tsx").counts.floor, 0);
    assert.equal(scanUiContent(".b:focus { outline: none; }\n.b:focus-within { box-shadow: 0 0 0 2px blue; }\n", "r24h4a.css").counts.floor, 0);
    assert.equal(scanUiContent(".b:focus { outline: none !important; }\n.b:focus-within { outline: 2px solid blue; }\n", "r24h4imp.css").counts.floor, 1);
    assert.equal(scanUiContent(".b:focus { outline-style: none; }\n.b:focus-within { outline-color: blue; }\n", "r24h4part.css").counts.floor, 1);
    assert.equal(scanUiContent(".b:focus-within { outline: 2px solid blue; }\n.b:focus { outline: none; }\n", "r24h4b.css").counts.floor, 1);
    const sarifSym = join(scratch, "sarif-sym.json");
    if (trySymlink(join(scratch, "nonexistent-target.json"), sarifSym, "file", true)) {
      assert.equal(spawnSync(process.execPath, [hookSelfPath, "check", scratch, "--sarif", sarifSym], { encoding: "utf8" }).status, 2);
    }
    assert.equal(spawnSync(process.execPath, [hookSelfPath, "check", scratch, "--sarif", scratch], { encoding: "utf8" }).status, 2);
    assert.equal(scanUiContent('<><div title=\'Example: style="outline: none"\'>Tip</div><p>style="width: 100vw" p-[12px] bg-[#ff00aa]</p><code>{"<div className=\\"p-[12px] bg-[#ff00aa]\\">"}</code></>\n', "r24m3.tsx", { tier: "all" }).active.length, 0);
    assert.equal(scanUiContent(".a { inline-size: calc(100vw - 16px); }\n.b { min-width: min(100%, 100vw); }\n", "r24m5a.css").counts.floor, 2);
    assert.equal(scanUiContent('<div tabIndex={0} style={{ inlineSize: "calc(100vw - 8px)" }} className="w-[calc(100vw-8px)] [outline:none]" />', "r24m5b.tsx").counts.floor, 3);
    assert.equal(scanUiContent('<div class="px-2 [&_svg{stroke:red}]:outline-none" />', "r24m6.html").counts.floor, 1);
    assert.equal(scanUiContent('<><video autoplay={0} /><video autoplay="" src="a.mp4" /></>\n', "r24l1a.tsx").counts.floor, 1);
    assert.equal(scanUiContent('<template><video autoplay :muted="0" /></template>\n', "r24l1b.vue").counts.floor, 1);
    assert.equal(scanUiContent('<template><video :autoplay="0" /></template>\n', "r24l1c.vue").counts.floor, 0);
  });

  section("r25", () => {
    // Round 25 regressions (A2-H1..H5, A2-M1..M4, A2-L1, A4-H1/L1)
    assert.equal(scanUiContent('<div className="w-[min(100%,_100vw)]" />\n', "r25h1.tsx").counts.floor, 1);
    assert.equal(scanUiContent(".a { @apply [inline-size:calc(100vw_-_8px)]; }\n", "r25h1.css").counts.floor, 1);
    assert.equal(scanUiContent('<div class:w-[calc(100vw_-_8px)]={ok} />\n', "r25h1.svelte").counts.floor, 1);

    for (const twColorOnly of [
      "outline-none focus-visible:outline-blue-500",
      "outline-none focus-visible:[outline-color:blue]",
      "outline-none focus-visible:[outline-width:2px]",
      "outline-none focus-visible:[outline-style:solid]",
      "outline-none focus-visible:ring-blue-500",
      "outline-none ring-0 focus-visible:ring-blue-500",
      "outline-none border-0 focus-visible:border-blue-500",
      "outline-none focus-visible:border-blue-500",
    ]) {
      assert.equal(analyzeTailwindOutline(twColorOnly).naked, true, `R25 A2-H2: incomplete TW focus ring must fail: ${twColorOnly}`);
    }
    assert.equal(analyzeTailwindOutline("outline-none focus-visible:outline-2").naked, false);
    assert.equal(analyzeTailwindOutline("outline-none focus-visible:ring-2 focus-visible:ring-blue-500").naked, false);
    assert.equal(analyzeTailwindOutline("outline-none focus-visible:[outline-style:solid] focus-visible:[outline-width:2px]").naked, false);
    assert.equal(analyzeTailwindOutline("outline-none focus-visible:ring-transparent focus-visible:ring-2").naked, true);
    assert.equal(analyzeTailwindOutline("outline-none focus-visible:ring-transparent focus-visible:ring-2 focus-visible:ring-blue-500").naked, false);
    assert.equal(analyzeTailwindOutline("outline-none focus-visible:ring-(color:--focus-ring)").naked, true);
    assert.equal(analyzeTailwindOutline("outline-none focus-visible:ring-(length:--focus-ring-w) focus-visible:ring-(color:--focus-ring)").naked, false);
    assert.equal(scanUiContent(".btn { border: 0; }\n.btn:focus { outline: none; }\n.btn:focus-visible { border-color: blue; }\n", "r25b1.css").counts.floor, 1);
    assert.equal(scanUiContent(".btn { border: 0; }\n.btn:focus-visible { outline: none; border-color: blue; }\n", "r25b2.css").counts.floor, 1);
    assert.equal(scanUiContent(".btn { border: 1px solid #ccc; }\n.btn:focus { outline: none; }\n.btn:focus-visible { border-color: blue; }\n", "r25b3.css").counts.floor, 0);
    assert.equal(scanUiContent(".btn { border: 0; }\n.btn:focus { outline: none; }\n.btn:focus-visible { border: 2px solid blue; }\n", "r25b4.css").counts.floor, 0);

    assert.equal(scanUiContent('<video autoplay bind:muted={false} src="a.mp4" />\n', "r25vid1.svelte").counts.floor, 1);
    assert.equal(scanUiContent('<video bind:autoplay={0} src="a.mp4"><track kind="captions" src="c.vtt" /></video>\n', "r25vid2.svelte").counts.floor, 0);
    assert.equal(
      scanUiContent('---\nconst ex = \'<button class="outline-none">fake</button>\';\n---\n<button class="focus-visible:ring-2">real</button>\n', "r25.astro").counts.floor,
      0
    );
    const r25FakeStyle = scanUiContent(
      '<script>const ex = "<style>.a { transition: all; }</style>";</script>\n<p>style="color:red !important"</p>\n<img alt="#ff00aa" />\n',
      "r25fake.html",
      { tier: "all" }
    );
    assert.equal(r25FakeStyle.counts.floor, 0);
    assert.equal(r25FakeStyle.counts.reflex, 0);
    assert.equal(
      scanUiContent('<div class:[&>svg]:outline-none={active} /><button class="outline-none" class:focus-visible:ring-2={true}>Ok</button>\n', "r25sv.svelte").counts.floor,
      1
    );
    assert.equal(scanUiContent(".btn:has(:focus-visible) { box-shadow: 0 0 0 2px blue; }\n.btn:focus { outline: none; }\n", "r25has.css").counts.floor, 1);
    assert.equal(scanUiContent(".card:focus-within { @apply focus-visible:ring-2; }\n.card input:focus { outline: none; }\n", "r25wrap.css").counts.floor, 1);
    assert.equal(
      spawnSync(process.execPath, [hookSelfPath, "stdin", "--ds-css", join(scratch, "missing-ds.css")], { input: "", encoding: "utf8" }).status,
      2
    );
    const r25SarifSecret = join(scratch, "sarif-secret.json");
    const r25SarifLiveSym = join(scratch, "sarif-live-sym.json");
    writeFileSync(r25SarifSecret, "{}");
    if (trySymlink(r25SarifSecret, r25SarifLiveSym)) {
      assert.equal(spawnSync(process.execPath, [hookSelfPath, "check", scratch, "--sarif", r25SarifLiveSym], { encoding: "utf8" }).status, 2);
    }
    const r25HookCliSym = join(scratch, "hook-cli-sym.mjs");
    if (trySymlink(hookSelfPath, r25HookCliSym)) {
      assert.equal(spawnSync(process.execPath, [r25HookCliSym, "--help"], { encoding: "utf8" }).status, 0);
    }
  });

  section("r26", () => {
    // Round 26 regressions (A2-H4 TW v4 variants, A2-M5 cva/cn outline-none, A2-M6 compound :focus-within, A2-M7 .125rem, A2-M8 opacity: .0, A2-M10 content-[...], A2-M11 Vue :style '--x')
    assert.equal(
      scanUiContent('<div tabIndex={0} className="supports-(display:grid):transition-all has-(>input):w-[100vw] supports-(outline-style:auto):outline-none group-hover/MyCard:transition-all" /><button aria-label="Test" className="group/MyCard:outline-none" />', "r26h4.tsx").counts.floor,
      5
    );
    assert.equal(scanUiContent('<button aria-label="Test" className="supports-(outline-style:auto):outline-none" />', "r26h4b.tsx").counts.floor, 1);
    assert.equal(scanUiContent('<button aria-label="Test" className="group/MyCard:outline-none" />', "r26h4c.tsx").counts.floor, 1);
    assert.equal(
      scanUiContent('const b = cva("inline-flex outline-none"); const c = cn("px-4 outline-none"); const ok = cn("outline-none", "focus-visible:ring-2");', "r26m5.tsx").counts.floor,
      2
    );
    assert.equal(
      scanUiContent(".card.is-disabled .btn:focus { outline: none; }\n.other.card:focus-within { outline: 2px solid blue; }", "r26m6.css").counts.floor,
      1
    );
    assert.equal(
      scanUiContent('<button aria-label="Test" className="outline-none focus-visible:outline-[.125rem_solid_#1d4ed8] mr-1" /><button aria-label="Test" className="outline-none focus-visible:ring-[.125rem]" />', "r26m7.tsx").counts.floor,
      0
    );
    assert.equal(scanUiContent(".reveal { opacity: .0; }", "r26m8.css").counts.floor, 1);
    assert.equal(
      scanUiContent('<button aria-label="Test" className="before:content-[\'bg-[#ff00aa]\'] after:content-[\'p-[13px]\']" />', "r26m10.tsx", { tier: "all" }).counts.reflex,
      0
    );
    assert.equal(
      scanUiContent('<template><div :style="{ \'--x\': \'#ff00aa !important\' }" /></template>', "r26m11.vue", { tier: "all" }).counts.reflex,
      0
    );
  });

  section("r27", () => {
    // Round 27 regressions (A2-H1..H3, A2-H5..H7)
    assert.equal(
      scanUiContent('export const A = () => <div><span>/*</span><button aria-label="Test" className="outline-none" /></div>;\nexport const B = () => <div><span>path // note</span> <button aria-label="Test" className="outline-none" /></div>;', "r27h1.tsx").counts.floor,
      2
    );
    assert.equal(
      scanUiContent('const ok = a > 0; styled(Box)`background: url(x); /* just prose`\nexport const Btn = () => <button aria-label="Test" className="outline-none" />;', "r27h2.tsx").counts.floor,
      1
    );
    assert.equal(
      scanUiContent('const Box = styled.div`\n  /* transition: all 200ms; width: 100vw; outline: none; color: #ff00aa !important; */\n  color: var(--fg);\n`;', "r27h3a.tsx", { tier: "all" }).active.length,
      0
    );
    const r27WaiverCssInJs = scanUiContent(
      'const Box = styled.div`\n  /* dsaf-ignore dsaf/important-override -- needed to override legacy third-party utility */\n  color: #111111 !important;\n`;',
      "r27h3b.tsx",
      { tier: "all" }
    );
    assert.equal(r27WaiverCssInJs.active.length, 1);
    assert.equal(r27WaiverCssInJs.active[0].ruleId, "dsaf/hardcoded-color");
    assert.equal(r27WaiverCssInJs.waived.length, 1);

    const r27HookSymProj = join(scratch, "r27-hook-sym-proj");
    const r27HookOut = join(scratch, "r27-hook-outside.json");
    mkdirSync(join(r27HookSymProj, ".claude"), { recursive: true });
    writeFileSync(r27HookOut, '{"keep":true}\n');
    if (trySymlink(r27HookOut, join(r27HookSymProj, ".claude/settings.json"))) {
      assert.throws(() => installAgentHook({ agent: "claude", dir: r27HookSymProj }), /symlink|escapes/i);
      assert.equal(readFileSync(r27HookOut, "utf8"), '{"keep":true}\n');
    }

    assert.equal(
      scanUiContent('@supports (background: url(data:image/png;base64,AAAA)) {\n  .btn { outline: none; }\n}\n.btn:focus-visible { outline: 2px solid currentColor; }', "r27h6.css").counts.floor,
      0
    );
    assert.equal(
      scanUiContent('<a href="https://example.com/?q=bg-[#ff00aa]" data-testid="bg-[#ff00aa] p-[13px] bg-red-500">x</a>\nconst isDark = theme === "bg-[#111111]";', "r27h7a.tsx", { tier: "all" }).counts.reflex,
      0
    );
    assert.equal(
      scanUiContent('const v = cva("px-2", { variants: { tone: { danger: "bg-[#ff00aa] p-[13px]" } } });', "r27h7b.tsx", { tier: "all" }).counts.reflex,
      2
    );
  });

  section("r28", () => {
    // Round 28 regressions (A2-H2 cva variant Floor rules, A2-M2 --sarif rootDir confinement)
    const r28CvaFloor = scanUiContent(
      'export const btn = cva("px-4 py-2", {\n  variants: {\n    variant: { bad: "transition-all w-[100vw] outline-none" },\n    size: { sm: "p-[13px] bg-[#ff00aa]" },\n  },\n});',
      "r28-cva.tsx",
      { tier: "all" }
    );
    assert.equal(r28CvaFloor.counts.floor, 3, "R28 A2-H2: cva variants must trigger all 3 Floor rules");
    assert.equal(r28CvaFloor.counts.reflex, 2);

    const r28SarifProj = join(scratch, "r28-sarif-proj");
    const r28SarifOutside = join(scratch, "r28-sarif-outside");
    mkdirSync(join(r28SarifProj, "out"), { recursive: true });
    mkdirSync(r28SarifOutside, { recursive: true });
    writeFileSync(join(r28SarifProj, "ok.css"), ".ok { color: var(--fg); }\n");
    if (trySymlink(r28SarifOutside, join(r28SarifProj, "out/sym"), "dir")) {
      const r28HookSelfPath = fileURLToPath(HOOK_MODULE_URL);
      assert.equal(
        spawnSync(process.execPath, [r28HookSelfPath, "check", r28SarifProj, "--sarif", join(r28SarifProj, "out/sym/evil.sarif")], { encoding: "utf8" }).status,
        2,
        "R28 A2-M2: dsaf-hook --sarif must reject symlink dir escape out of target root"
      );
      assert.equal(existsSync(join(r28SarifOutside, "evil.sarif")), false);
    }
  });

  section("r29", () => {
    // Round 29 regressions (A2-H1, A2-H2, A2-M4, A2-M5, A2-M6, A2-M7)
    assert.equal(
      scanUiContent(
        [
          '<p>styled.div`outline: none; transition: all 1s;`</p>',
          'const s = "styled.div({ outline: \'none\', width: \'100vw\' })";',
          '<div title="styled.div({ outline: \'none\' })">Hi</div>',
        ].join("\n"),
        "r29h1.tsx",
        { surfaceMode: "operate" }
      ).counts.floor,
      0,
      "R29 A2-H1: styled.* inside prose/JS string/attr must not trigger Floor"
    );
    const r29SvelteRes = scanUiContent(
      '<button on:click|preventDefault|stopPropagation={go} class="outline-none transition-all p-[13px] text-[#abcdef]" style="padding: 13px; color: #112233">Go</button>',
      "r29Btn.svelte",
      { tier: "all", surfaceMode: "operate" }
    );
    assert.equal(r29SvelteRes.counts.floor, 2, "R29 A2-H2: Svelte chained modifiers must still catch Floor findings");
    assert.ok(r29SvelteRes.counts.reflex >= 2, "R29 A2-H2: Svelte chained modifiers must still catch Reflex findings");
    assert.equal(
      scanUiContent('const Btn = styled.button((p) => /"/.test(p.x) ? { outline: "none" } : {});', "r29m4a.tsx", { surfaceMode: "operate" }).counts.floor,
      1,
      "R29 A2-M4: regex containing double quote before object return must not swallow Floor"
    );
    assert.equal(
      scanUiContent('const Btn = styled.button((p) => /`/.test(p.x) ? { outline: "none" } : {});', "r29m4b.tsx", { surfaceMode: "operate" }).counts.floor,
      1,
      "R29 A2-M4: regex containing backtick before object return must not swallow Floor"
    );
    assert.equal(
      scanUiContent(
        '<style data-x="a>b">--x: red !important;</style>\n<style>.a { content: "</style>"; --x: red !important; }</style>\n',
        "r29m5.html",
        { tier: "all" }
      ).counts.reflex,
      0,
      "R29 A2-M5: custom property declarations inside <style data-x='a>b'> or with '</style>' CSS string must stay blanked"
    );
    assert.equal(
      scanUiContent(".btn:focus > .label { outline: none; }\n.btn:focus-visible > .label { outline: 2px solid blue; }\n", "r29m6a.css", { surfaceMode: "operate" }).counts.floor,
      0,
      "R29 A2-M6: combinator focus rule covered by .btn:focus-visible > .label must pass Floor"
    );
    assert.equal(
      scanUiContent(".btn:focus:not(:focus-visible) > .label { outline: none; }\n", "r29m6b.css", { surfaceMode: "operate" }).counts.floor,
      0,
      "R29 A2-M6: combinator focus rule guarded with :not(:focus-visible) on ancestor must pass Floor"
    );
    assert.equal(
      scanUiContent(".parent:not(:focus-visible) .child:focus { outline: none; }\n", "r29m6c.css", { surfaceMode: "operate" }).counts.floor,
      1,
      "R29 A2-M6: unguarded .child:focus with :not(:focus-visible) on unrelated ancestor must fail Floor"
    );
    assert.equal(
      scanUiContent(".a { color: var(--fg) ! important; background: var(--bg) !IMPORTANT; }\n", "r29m7.css", { tier: "all" }).counts.reflex,
      2,
      "R29 A2-M7: ! important whitespace and case variants must be caught"
    );
  });

  section("r30", () => {
    // Round 30 regressions (A2-H1 fn JSX //, A2-M2 SVG strings, A2-L6 multi-<style> focus check)
    assert.equal(
      scanUiContent(
        'export function Card() {\n  return (\n    <div>\n      // Route A\n      <button aria-label="Test" className="transition-all" />\n    </div>\n  );\n}\n',
        "r30h1.tsx",
        { surfaceMode: "operate" }
      ).counts.floor,
      1,
      "R30 A2-H1: JSX inside function brace with // prose must flag transition-all"
    );
    const r30SvgStrRes = scanUiContent(
      'const open = "<svg>";\nexport const C = () => <button aria-label="Test" style={{ color: "#ff00aa !important" }} className="transition-all p-[13px]" />;\nconst close = "</svg>";\n',
      "r30m2.tsx",
      { tier: "all", surfaceMode: "operate" }
    );
    assert.equal(r30SvgStrRes.counts.floor, 1, "R30 A2-M2: <svg> string literals must not mask Floor findings");
    assert.ok(r30SvgStrRes.counts.reflex >= 1, "R30 A2-M2: <svg> string literals must not mask Reflex colors");
    assert.equal(
      scanUiContent(
        "<style>.btn:focus { outline: none; }</style>\n<style>.btn:focus-visible { outline: 2px solid var(--ring); }</style>\n",
        "r30l6.html",
        { surfaceMode: "operate" }
      ).counts.floor,
      0,
      "R30 A2-L6: focus-visible in second unscoped <style> must cover first <style>"
    );
    assert.equal(
      scanUiContent(
        "<style>.btn:focus { outline: none; }</style>\n<style scoped>.btn:focus-visible { outline: 2px solid var(--ring); }</style>\n",
        "r30l6.vue",
        { surfaceMode: "operate" }
      ).counts.floor,
      1,
      "R30 A2-L6: <style scoped> must NOT cover unscoped <style> focus removal"
    );
  });

  section("r31", () => {
    // Round 31 regressions (A2-H1 async generic, A2-M4 masked tw tpl comparison, A2-M6 cross-<style> docBodyStart, A2-M8 non-zero ring-opacity)
    assert.equal(
      scanUiContent(
        'export const A = ({ v }: { v: string }) => <div className={`btn ${v === "bg-[#ef4444]" ? "bg-surface" : ""}`} />;\n',
        "r31m4a.tsx",
        { tier: "all" }
      ).counts.reflex,
      0,
      "R31 A2-M4: comparison string inside template expression must not trigger dsaf/tailwind-arbitrary"
    );
    assert.equal(
      scanUiContent(
        'export const B = ({ ok }: { ok: boolean }) => <div className={`btn ${ok ? "bg-[#ef4444]" : ""}`} />;\n',
        "r31m4b.tsx",
        { tier: "all" }
      ).counts.reflex,
      1,
      "R31 A2-M4: real ternary Tailwind arbitrary class inside template expression must still trigger"
    );
    assert.equal(isInvisibleTwFocusUtility("focus:ring-opacity-75"), false, "R31 A2-M8: ring-opacity-75 is visible");
    assert.equal(isInvisibleTwFocusUtility("focus:ring-opacity-[0.5]"), false, "R31 A2-M8: ring-opacity-[0.5] is visible");
    assert.equal(isInvisibleTwFocusUtility("focus:ring-opacity-0"), true, "R31 A2-M8: ring-opacity-0 is invisible");
    assert.equal(isInvisibleTwFocusUtility("focus:ring-opacity-[0%]"), true, "R31 A2-M8: ring-opacity-[0%] is invisible");
    assert.equal(isInvisibleTwFocusUtility("focus:ring-opacity-[0.0]"), true, "R31 A2-M8: ring-opacity-[0.0] is invisible");
    assert.equal(
      scanUiContent(
        'const f = async <Foo>(x: Foo): Promise<Foo> => x;\nexport const B = () => cva("p-[13px]");\nexport const C = () => <Foo><span /></Foo>;\n',
        "r31h1.tsx",
        { tier: "all" }
      ).counts.reflex,
      1,
      "R31 A2-H1: async generic + Promise return type must not pair with later <Foo></Foo>"
    );
    assert.equal(
      scanUiContent(
        `<style>\n/* ${"a".repeat(160)} */\n.btn:focus { outline: none; }\n</style>\n<style>.btn:focus-visible { outline: 2px solid blue; }</style>\n`,
        "r31m6a.html",
        { surfaceMode: "operate" }
      ).counts.floor,
      0,
      "R31 A2-M6: short second <style> with smaller slice offset must still follow long first <style>"
    );
    assert.equal(
      scanUiContent(
        `<style>\n/* ${"a".repeat(160)} */\n.btn:focus-visible { outline: 2px solid blue; }\n</style>\n<style>.btn:focus { outline: none; }</style>\n`,
        "r31m6b.html",
        { surfaceMode: "operate" }
      ).counts.floor,
      1,
      "R31 A2-M6: .btn:focus in second <style> must still override long first <style>"
    );
  });

  section("r32", () => {
    // Round 32 regressions (A2-H1 @apply arbitrary syntax, A2-H2 Windows backslash HTML attrs, A2-M3 SFC <style> @theme/@property, A2-M4 url("#..."), A2-M5 TSX call-sig & style prose)
    const r32ApplyRes = scanUiContent(
      ".card { @apply [width:100vw] [transition:all] [outline:none]; }\n",
      "r32h1.css",
      { surfaceMode: "operate" }
    );
    assert.deepEqual(
      r32ApplyRes.active.filter((f) => f.tier === "floor").map((f) => f.ruleId).sort(),
      ["dsaf/no-100vw", "dsaf/no-outline-none-naked", "dsaf/no-transition-all"],
      "R32 A2-H1: @apply arbitrary utilities must be scanned once via Tailwind @apply path without duplicate raw CSS matches"
    );
    assert.equal(
      scanUiContent('<div data-win="\\" onclick="alert(1)" onkeydown="alert(1)"><button aria-label="Test" class="outline-none" /></div>', "r32h2.html", { surfaceMode: "operate" }).counts.floor,
      1,
      "R32 A2-H2: backslash before closing quote in HTML attribute must not escape quote"
    );
    assert.equal(
      scanUiContent('export const A = () => <><div data-win="\\" /><button aria-label="Test" className="outline-none" /></>;', "r32h2.tsx", { surfaceMode: "operate" }).counts.floor,
      1,
      "R32 A2-H2: backslash before closing quote in JSX attribute must not escape quote"
    );
    assert.equal(
      scanUiContent('<div style:color="\\" style:margin="x"><button aria-label="Test" class="outline-none" /></div>', "r32h2.svelte", { surfaceMode: "operate" }).counts.floor,
      1,
      "R32 A2-H2: backslash before closing quote in Svelte style directive must not escape quote"
    );
    assert.equal(
      scanUiContent('<div tabIndex={0} data-win="\\" className="outline-none transition-all" /><video data-win="\\" autoPlay src="/x.mp4" /><svg data-win="\\"><path fill="#ff00aa" /></svg>', "r32h2b.tsx", { surfaceMode: "operate" }).counts.floor,
      3,
      "R32 A2-H2: trailing backslash before quote must not swallow outline-none, transition-all, or autoPlay"
    );
    assert.equal(
      scanUiContent(
        '<style>@theme { --color-brand: #ff00aa; @apply bg-[#ff00aa] p-[12px]; .nested { color: red !important; } } @property --glow { syntax: "<color>"; initial-value: #112233 !important; inherits: false; }</style>',
        "r32m3a.vue",
        { tier: "all" }
      ).counts.reflex,
      0,
      "R32 A2-M3: @theme and @property inside Vue <style> must stay exempted"
    );
    assert.equal(
      scanUiContent(
        '<style>@theme { --color-brand: #112233; @apply bg-[#ff00aa]; } .a { color: red !important; @apply p-[13px]; }</style>',
        "r32m3b.vue",
        { tier: "all" }
      ).counts.reflex,
      2,
      "R32 A2-M3: regular rules following @theme inside Vue <style> must still be scanned"
    );
    assert.equal(
      scanUiContent('.a { background: url("foo#112233)bar.svg"); border-color: #445566; }\n', "r32m4.css", { tier: "all" }).counts.reflex,
      1,
      "R32 A2-M4: quoted url() containing ) after #hex must not prematurely end url() suppression"
    );
    const r32CallSigSrc =
      'interface I { <Item>(x: Item): void; }\nexport const A = () => <div className="bg-surface">style="--x: 1" style:--y="2"</div>;\nexport const B = () => <div style={{ color: "red !important" }} />;\nexport const C = () => <Item><span /></Item>;\n';
    assert.equal(
      scanUiContent(r32CallSigSrc, "r32m5.tsx", { tier: "all" }).active.filter((f) => f.ruleId === "dsaf/important-override").length,
      1,
      "R32 A2-M5: interface call signature and prose style= / style:--y= text must not confuse TSX Reflex scanner"
    );
  });

  section("r33", () => {
    // Round 33 regressions (A2-H2 transition-[all] + [transition:all] + _all_, A2-H3 @layer cascade, A2-M6 not-(:focus-visible) & shadow-[...])
    assert.equal(
      scanUiContent(
        '<button aria-label="Test" class="transition-[all] [transition:all_200ms] transition-[color,_all]" /><Comp class:transition-[all]={x} />',
        "r33h2.svelte",
        { surfaceMode: "operate" }
      ).counts.floor,
      4,
      "R33 A2-H2: must detect transition-[all], [transition:all_200ms], transition-[color,_all], and Svelte class:transition-[all]"
    );
    assert.equal(
      scanUiContent(
        '<button aria-label="Test" class="transition-[all-scroll] transition-colors" />',
        "r33h2-neg.tsx",
        { surfaceMode: "operate" }
      ).counts.floor,
      0,
      "R33 A2-H2: transition-[all-scroll] must not false-positive"
    );
    assert.equal(
      scanUiContent(
        '@layer overrides, reset;\n@layer reset { button:focus { outline: none; } }\n@layer overrides { button:focus-visible { outline: 2px solid #005fcc; } }\n',
        "r33h3-bad.css",
        { surfaceMode: "operate" }
      ).counts.floor,
      1,
      "R33 A2-H3: @layer reset (higher rank via @layer overrides, reset) must NOT be satisfied by earlier-declared lower-rank @layer overrides"
    );
    assert.equal(
      scanUiContent(
        '@layer base, overrides;\n@layer overrides { button:focus-visible { outline: 2px solid #005fcc; } }\n@layer base { button:focus { outline: none; } }\n',
        "r33h3-good.css",
        { surfaceMode: "operate" }
      ).counts.floor,
      0,
      "R33 A2-H3: @layer overrides (higher rank) before @layer base satisfies focus-visible indicator"
    );
    assert.equal(
      scanUiContent(
        '<div class="not-(:focus-visible):outline-none [&_button:not(:focus-visible)]:outline-none" />\n<button aria-label="Test" class="outline-none focus-visible:shadow-[0_0_0_2px_#005fcc]" />\n<a href="#ok" class="outline-none focus-visible:[box-shadow:0_0_0_2px_var(--focus)]">Ok</a>\n',
        "r33m6-good.tsx",
        { surfaceMode: "operate" }
      ).counts.floor,
      0,
      "R33 A2-M6: not-(:focus-visible), [&_button:not(:focus-visible)], and visible focus-visible shadow-[...] must be allowed"
    );
    assert.equal(
      scanUiContent(
        '<div class="not-focus-visible:[&_button]:outline-none" />\n<div class="[&:not(:focus-visible)_button]:outline-none" />\n<button aria-label="Test" class="outline-none focus-visible:shadow-none" />\n<button aria-label="Test" class="outline-none focus-visible:shadow-[0_0_0_0_transparent]" />\n<button aria-label="Test" class="outline-none focus-visible:shadow-[0_0_0_2px_#005fcc] focus-visible:shadow-none" />\n',
        "r33m6-bad.tsx",
        { surfaceMode: "operate" }
      ).counts.floor,
      5,
      "R33 A2-M6: parent-guarded target selectors & invisible/cancelled shadow focus rings must still fail Floor"
    );
  });

  section("r34", () => {
    // Round 34 (A2-M1 hierarchical CSS @layer sub-layers/parent-child, A2-M2 Vue :class & Astro class:list siblings, A2-L3 extended tailwind-arbitrary & [color:#...], A2-L4 w-screen):
    assert.equal(
      scanUiContent(
        "@layer base, utilities;\n@layer utilities.sub { .btn:focus-visible { outline: 2px solid blue; } }\n@layer base.sub { .btn:focus { outline: none; } }\n",
        "r34-layer-sub-ok.css",
        { surfaceMode: "operate" }
      ).counts.floor,
      0,
      "R34 A2-M1: @layer utilities.sub must outrank @layer base.sub when @layer base, utilities;"
    );
    assert.equal(
      scanUiContent(
        "@layer base {\n  @layer sub { .btn:focus { outline: none; } }\n  .btn:focus-visible { outline: 2px solid blue; }\n}\n",
        "r34-layer-parent-ok.css",
        { surfaceMode: "operate" }
      ).counts.floor,
      0,
      "R34 A2-M1: parent @layer base rule must outrank child @layer base.sub"
    );
    assert.equal(
      scanUiContent(
        "@layer base {\n  @layer sub { .btn:focus-visible { outline: 2px solid blue; } }\n  .btn:focus { outline: none; }\n}\n",
        "r34-layer-parent-bad.css",
        { surfaceMode: "operate" }
      ).counts.floor,
      1,
      "R34 A2-M1: parent @layer base :focus { outline: none } must fail when overriding @layer base.sub :focus-visible"
    );
    assert.equal(
      scanUiContent("<template><button class=\"outline-none\" :class=\"['focus-visible:ring-2']\">Hi</button></template>", "r34-vue1.vue").counts.floor,
      0,
      "R34 A2-M2: Vue :class array unconditional literal must share siblingClasses with class"
    );
    assert.equal(
      scanUiContent("<template><button class=\"outline-none\" v-bind:class=\"['focus-visible:ring-2']\">Hi</button></template>", "r34-vue2.vue").counts.floor,
      0,
      "R34 A2-M2: Vue v-bind:class unconditional literal must share siblingClasses with class"
    );
    assert.equal(
      scanUiContent("<button class=\"outline-none\" class:list={['focus-visible:ring-2']}>Hi</button>", "r34-astro.astro").counts.floor,
      0,
      "R34 A2-M2: Astro class:list unconditional literal must share siblingClasses with class"
    );
    assert.equal(
      scanUiContent("<template><button class=\"outline-none\" :class=\"{ 'focus-visible:ring-2': isReady }\">Hi</button></template>", "r34-vue-cond.vue").counts.floor,
      1,
      "R34 A2-M2: Vue conditional object :class must NOT satisfy static class outline-none"
    );
    const r34ArbRes = scanUiContent(
      'export const A = () => <div className="text-[oklch(0.6_0.2_250)] [color:#ff00aa] [padding:13px] w-[317px] size-[24px] m-[-5px]" />;',
      "r34-arb.tsx",
      { tier: "all" }
    );
    assert.equal(r34ArbRes.counts.reflex, 6, "R34 A2-L3: extended tailwind-arbitrary color/property/sizing/negative px");
    const r34CssApplyColor = scanUiContent(".a { @apply [color:#ff00aa] [padding:13px]; }\n", "r34-apply-col.css", { tier: "all" });
    assert.deepEqual(
      r34CssApplyColor.active.map((f) => f.ruleId).sort(),
      ["dsaf/tailwind-arbitrary", "dsaf/tailwind-arbitrary"],
      "R34 A2-L3: @apply [color:#ff00aa] must emit tailwind-arbitrary without hardcoded-color double-count"
    );
    assert.equal(
      scanUiContent('export const A = () => <div className="w-screen min-w-screen max-w-screen w-screen-md" />;', "r34-wscreen.tsx").counts.floor,
      3,
      "R34 A2-L4: w-screen, min-w-screen, max-w-screen fail Floor while w-screen-md passes"
    );
  });

  section("r36", () => {
    // Round 36 (R35-A2-H1..H4 & M2 focus/layer/box-shadow/variant-kill regressions):
    assert.equal(
      scanUiContent(
        "@layer base, components;\n@layer base { .btn:focus-visible { outline: 2px solid blue; box-shadow: none !important; } }\n@layer components { .btn:focus { outline: none; } }\n",
        "r36-h1-bad.css",
        { surfaceMode: "operate" }
      ).counts.floor,
      1,
      "R36 A2-H1: unrelated box-shadow: none !important in lower @layer must NOT waive higher @layer outline: none"
    );
    assert.equal(
      scanUiContent(
        "@layer base, components;\n@layer base { .btn:focus-visible { outline: 2px solid blue !important; } }\n@layer components { .btn:focus { outline: none; } }\n",
        "r36-h1-good.css",
        { surfaceMode: "operate" }
      ).counts.floor,
      0,
      "R36 A2-H1: genuine outline !important in lower @layer must satisfy higher @layer normal outline: none"
    );
    assert.equal(
      scanUiContent(
        "@layer base, components;\n@layer components { .card:focus { outline: none; } }\n@layer base { .card:focus-within { outline: 2px solid blue; } }\n",
        "r36-h2-bad.css",
        { surfaceMode: "operate" }
      ).counts.floor,
      1,
      "R36 A2-H2: lower @layer base :focus-within must NOT waive higher @layer components :focus outline: none"
    );
    assert.equal(
      scanUiContent(
        "@layer components, base;\n@layer components { .card:focus { outline: none; } }\n@layer base { .card:focus-within { outline: 2px solid blue; } }\n",
        "r36-h2-good.css",
        { surfaceMode: "operate" }
      ).counts.floor,
      0,
      "R36 A2-H2: higher @layer base :focus-within must waive lower @layer components :focus outline: none"
    );
    assert.equal(
      scanUiContent(
        ".btn:focus { outline: none; box-shadow: none !important; }\n.btn:focus-visible { box-shadow: 0 0 0 2px blue; }\n",
        "r36-h3.css",
        { surfaceMode: "operate" }
      ).counts.floor,
      1,
      "R36 A2-H3: box-shadow: none !important on :focus must invalidate non-important :focus-visible box-shadow"
    );
    assert.equal(
      analyzeTailwindOutline("focus:outline-none focus-visible:ring-2 dark:focus-visible:ring-0").naked,
      true,
      "R36 A2-H4: dark:focus-visible:ring-0 conditional killer must fail unconditional focus-visible:ring-2"
    );
    assert.equal(
      analyzeTailwindOutline("dark:focus:outline-none focus-visible:ring-2 dark:focus-visible:ring-0").naked,
      true,
      "R36 A2-H4: dark:focus:outline-none must fail when dark:focus-visible:ring-0 cancels ring-2"
    );
    assert.equal(
      analyzeTailwindOutline("focus:outline-none focus-visible:ring-2 dark:focus-visible:ring-0 dark:focus-visible:outline-2").naked,
      false,
      "R36 A2-H4: dark fallback outline-2 restores dark mode alongside light focus-visible:ring-2"
    );
    const r36ExtDir = join(scratch, "r36-ext-layer");
    mkdirSync(r36ExtDir, { recursive: true });
    writeFileSync(join(r36ExtDir, "ds.css"), "@layer reset, components;\n@layer reset { .list:focus-within { outline: 2px solid blue; } }\n");
    writeFileSync(join(r36ExtDir, "app.css"), "@layer components { .list:focus { outline: none; } }\n");
    const r36ExtCheck = checkTarget(join(r36ExtDir, "app.css"), { dsCss: [join(r36ExtDir, "ds.css")] });
    assert.equal(
      r36ExtCheck.counts.floor,
      1,
      "R36 A2-M2: external DS @layer reset must NOT outrank local @layer components"
    );
  });

  section("r37", () => {
    // Round 37 (R36-A2-M2 @layer/sibling :focus-visible override + R36-A2-M1 Vue TS cast):
    assert.equal(
      scanUiContent(
        "@layer reset, components;\n@layer reset { .btn:focus-visible { outline: none; } }\n@layer components { .btn:focus-visible { outline: 2px solid blue; } }\n",
        "r37-layer-ok.css",
        { surfaceMode: "operate" }
      ).counts.floor,
      0,
      "R37 A2-M2: higher @layer components :focus-visible outline must satisfy lower @layer reset :focus-visible"
    );
    assert.equal(
      scanUiContent(
        "@layer components, reset;\n@layer reset { .btn:focus-visible { outline: none; } }\n@layer components { .btn:focus-visible { outline: 2px solid blue; } }\n",
        "r37-layer-bad.css",
        { surfaceMode: "operate" }
      ).counts.floor,
      1,
      "R37 A2-M2: lower @layer components without !important must fail @layer reset :focus-visible suppression"
    );
    assert.equal(
      scanUiContent(
        ".b, .b:focus-visible { outline: none; }\n.b:focus-visible { outline: 2px solid blue; }\n",
        "r37-grouped-ok.css",
        { surfaceMode: "operate" }
      ).counts.floor,
      0,
      "R37 A2-M2: grouped reset restoring :focus-visible on later rule must pass"
    );
    assert.equal(
      scanUiContent(
        ".b:focus-visible { outline: 2px solid blue; }\n.b:focus-visible { outline: none; }\n",
        "r37-order-bad.css",
        { surfaceMode: "operate" }
      ).counts.floor,
      1,
      "R37 A2-M2: earlier non-important :focus-visible must NOT satisfy later same-layer suppression"
    );
    assert.equal(
      scanUiContent(
        ".b:focus-visible { outline: 2px solid blue !important; }\n.b:focus-visible { outline: none; }\n",
        "r37-imp-ok.css",
        { surfaceMode: "operate" }
      ).counts.floor,
      0,
      "R37 A2-M2: earlier !important :focus-visible must still satisfy later non-important suppression"
    );
    const r37VueRes = scanUiContent(
      [
        '<script setup lang="ts">',
        'const el = <HTMLElement>document.getElementById("x");',
        "const B = styled.button`outline: none; transition: all 200ms;`;",
        "</script>",
        '<template><div class="ok">ok</div></template>',
      ].join("\n"),
      "App.vue",
      { surfaceMode: "operate" }
    );
    assert.equal(r37VueRes.counts.floor, 2, "R37 A2-M1: SFC <script lang='ts'> cast must not mask styled.button Floor violations");
  });

  section("r38", () => {
    // Round 38 (R37-A2-H1 @apply ring killers + R37-A2-M1 box-shadow/border unaffected by :focus outline:none):
    assert.equal(
      scanUiContent(".btn { @apply outline-none focus-visible:ring-2 !ring-0; }", "r38-h1-imp.css", { surfaceMode: "operate" }).counts.floor,
      1,
      "R38 A2-H1: @apply outline-none focus-visible:ring-2 !ring-0 must fail dsaf/no-outline-none-naked"
    );
    assert.equal(
      scanUiContent(".btn { @apply outline-none focus-visible:ring-2 ring-transparent; }", "r38-h1-trans.css", { surfaceMode: "operate" }).counts.floor,
      1,
      "R38 A2-H1: @apply outline-none focus-visible:ring-2 ring-transparent must fail dsaf/no-outline-none-naked"
    );
    assert.equal(
      scanUiContent(".btn { @apply outline-none focus-visible:ring-2 dark:focus-visible:ring-0; }", "r38-h1-dark.css", { surfaceMode: "operate" }).counts.floor,
      1,
      "R38 A2-H1: @apply outline-none focus-visible:ring-2 dark:focus-visible:ring-0 must fail dsaf/no-outline-none-naked"
    );
    assert.equal(
      scanUiContent(".btn:focus-visible { box-shadow: 0 0 0 3px #1d4ed8; }\n.btn:focus { outline: none; }\n", "r38-m1-order.css", { surfaceMode: "operate" }).counts.floor,
      0,
      "R38 A2-M1: earlier :focus-visible box-shadow satisfies later :focus { outline: none }"
    );
    assert.equal(
      scanUiContent("@layer components { .btn:focus-visible { box-shadow: 0 0 0 3px #1d4ed8; } }\n.btn:focus { outline: none; }\n", "r38-m1-layer.css", { surfaceMode: "operate" }).counts.floor,
      0,
      "R38 A2-M1: lower-layer :focus-visible box-shadow satisfies unlayered :focus { outline: none }"
    );
    assert.equal(
      scanUiContent(".btn:focus-visible { box-shadow: 0 0 0 3px #1d4ed8; }\n.btn:focus { outline: none; box-shadow: none; }\n", "r38-m1-suppressed.css", { surfaceMode: "operate" }).counts.floor,
      1,
      "R38 A2-M1: later :focus { box-shadow: none } still suppresses earlier non-important :focus-visible box-shadow"
    );
    assert.equal(
      scanUiContent(".btn { box-shadow: none; }\n.btn:focus-visible { box-shadow: 0 0 0 3px #1d4ed8; }\n.btn:focus { outline: none; }\n", "r38-m1-base-reset.css", { surfaceMode: "operate" }).counts.floor,
      0,
      "R38 A2-M1: base .btn { box-shadow: none } overridden by :focus-visible box-shadow satisfies :focus { outline: none }"
    );
  });

  section("r39", () => {
    // Round 39 (R38-A2-H1 @apply border/shadow resets & R38-A2-H2 later/higher-spec/important suppressions):
    assert.equal(
      scanUiContent(".btn { border: 0 !important; outline: none; }\n.btn:focus-visible { @apply border-2 border-blue-500; }\n", "r39-h1a.css", { surfaceMode: "operate" }).counts.floor,
      1,
      "R39 A2-H1: inherited border: 0 !important must block non-important @apply border-2"
    );
    assert.equal(
      scanUiContent(".btn:focus-visible { outline: none; border: 0 !important; @apply border-2; }\n", "r39-h1b.css", { surfaceMode: "operate" }).counts.floor,
      1,
      "R39 A2-H1: same-rule border: 0 !important must block non-important @apply border-2"
    );
    assert.equal(
      scanUiContent(".btn:focus-visible { outline: none; box-shadow: none !important; @apply ring-2; }\n", "r39-h1c.css", { surfaceMode: "operate" }).counts.floor,
      1,
      "R39 A2-H1: same-rule box-shadow: none !important must block non-important @apply ring-2"
    );
    assert.equal(
      scanUiContent(".btn { border: 0 !important; outline: none; }\n.btn:focus-visible { @apply !border !border-solid !border-blue-500; }\n", "r39-h1d.css", { surfaceMode: "operate" }).counts.floor,
      0,
      "R39 A2-H1: !important @apply border/solid/color overrides base border: 0 !important"
    );
    assert.equal(
      scanUiContent(".btn:focus-visible { outline: none; box-shadow: 0 0 0 2px #00f; }\n.btn:focus-visible { box-shadow: none; }\n", "r39-h2a.css", { surfaceMode: "operate" }).counts.floor,
      1,
      "R39 A2-H2: later :focus-visible box-shadow: none suppresses earlier box-shadow focus indicator"
    );
    assert.equal(
      scanUiContent(".btn:focus-visible { outline: none; border: 2px solid #00f; }\n.btn:focus-visible { border: 0; }\n", "r39-h2b.css", { surfaceMode: "operate" }).counts.floor,
      1,
      "R39 A2-H2: later :focus-visible border: 0 suppresses earlier border focus indicator"
    );
    assert.equal(
      scanUiContent(".btn:focus-visible { outline: none; @apply ring-2; }\n#app .btn:focus-visible { box-shadow: none; }\n", "r39-h2c.css", { surfaceMode: "operate" }).counts.floor,
      1,
      "R39 A2-H2: higher-specificity #app .btn:focus-visible box-shadow: none suppresses .btn:focus-visible @apply ring-2"
    );
    assert.equal(
      scanUiContent(".btn:focus-visible { outline: none; @apply ring-2; }\n#app .btn:focus-visible { box-shadow: none; outline: 2px solid #00f; }\n", "r39-h2d.css", { surfaceMode: "operate" }).counts.floor,
      0,
      "R39 A2-H2: higher-specificity #app .btn:focus-visible with its own outline keeps Floor 0"
    );
    assert.equal(
      scanUiContent(".btn:focus-visible { border: 0 !important; }\n.btn:focus-visible { outline: none; border: 2px solid #00f; }\n", "r39-h2e.css", { surfaceMode: "operate" }).counts.floor,
      1,
      "R39 A2-H2: earlier :focus-visible border: 0 !important suppresses later non-important border"
    );
    assert.equal(
      scanUiContent(".btn:focus { outline: none; }\n.btn:focus-visible { border: 2px solid #00f; }\n.btn:focus-visible { border: 0; }\n", "r39-h2f.css", { surfaceMode: "operate" }).counts.floor,
      1,
      "R39 A2-H2: sibling :focus-visible overridden by later border: 0 fails Floor"
    );
    assert.equal(
      scanUiContent(".btn:focus-visible { outline: none; box-shadow: 0 0 0 2px #00f; }\n.btn:focus:not(:focus-visible) { box-shadow: none; }\n", "r39-h2g.css", { surfaceMode: "operate" }).counts.floor,
      0,
      "R39 A2-H2: mouse-only :focus:not(:focus-visible) box-shadow: none must not suppress :focus-visible"
    );
  });

  section("r40", () => {
    // Round 40 (R39-A2-H1 quoted @apply strings, H2 comma-selector branch order, M3 non-trailing :focus*, M4 bracket/alpha '/', M5 focusRank > media):
    assert.equal(
      scanUiContent('.btn { outline: none; @apply before:content-["a focus-visible:ring-2 b"]; }\n', "r40-h1-ring.css", { surfaceMode: "operate" }).counts.floor,
      1,
      "R40 A2-H1: quoted focus-visible:ring-2 inside before:content-[...] must not satisfy outline: none"
    );
    assert.equal(
      scanUiContent('.btn { outline: none; @apply before:content-["a focus-visible:outline-2 b"]; }\n', "r40-h1-outline.css", { surfaceMode: "operate" }).counts.floor,
      1,
      "R40 A2-H1: quoted focus-visible:outline-2 inside before:content-[...] must not satisfy outline: none"
    );
    assert.equal(
      scanUiContent('.btn { outline: none; @apply focus-visible:ring-2 before:content-["a focus-visible:ring-0 b"]; }\n', "r40-h1-killer.css", { surfaceMode: "operate" }).counts.floor,
      0,
      "R40 A2-H1: quoted focus-visible:ring-0 inside before:content-[...] must not cancel valid focus-visible:ring-2"
    );
    assert.equal(
      scanUiContent("#app .btn:focus-visible { outline: none; box-shadow: 0 0 0 2px blue; }\n#app .btn, #app .btn:focus-visible { box-shadow: none; }\n", "r40-h2-comma.css", { surfaceMode: "operate" }).counts.floor,
      1,
      "R40 A2-H2: comma-selector with second :focus-visible branch suppressing box-shadow must fail regardless of comma order"
    );
    assert.equal(
      scanUiContent('.btn:focus-visible[data-open="true"] { outline: none; box-shadow: 0 0 0 2px blue; }\n.btn[data-open="true"] { box-shadow: none !important; }\n', "r40-m3-attr.css", { surfaceMode: "operate" }).counts.floor,
      1,
      "R40 A2-M3: :focus-visible followed by [data-open='true'] must still match suppression on .btn[data-open='true']"
    );
    assert.equal(
      analyzeTailwindOutline("outline-none focus-visible:outline-[2px_solid_oklch(0.6_0.2_250/0.8)]").naked,
      false,
      "R40 A2-M4: arbitrary outline-[...oklch(.../0.8)] slash alpha inside brackets must pass"
    );
    assert.equal(
      analyzeTailwindOutline("outline-none focus-visible:ring-[2px_rgb(0_0_0/0.5)]").naked,
      false,
      "R40 A2-M4: arbitrary ring-[...rgb(.../0.5)] slash alpha inside brackets must pass"
    );
    assert.equal(
      analyzeTailwindOutline("outline-none focus-visible:border-[2px_solid_hsl(220_90%_50%/0.8)]").naked,
      false,
      "R40 A2-M4: arbitrary border-[...hsl(.../0.8)] slash alpha inside brackets must pass"
    );
    assert.equal(
      analyzeTailwindOutline("outline-none focus-visible:ring-2 md:ring-0").naked,
      false,
      "R40 A2-M5: base media variant md:ring-0 must not override focus-visible:ring-2"
    );
    assert.equal(
      analyzeTailwindOutline("outline-none md:ring-0 focus-visible:ring-2").naked,
      false,
      "R40 A2-M5: leading md:ring-0 must not override focus-visible:ring-2"
    );
    assert.equal(
      analyzeTailwindOutline("outline-none focus-visible:ring-2 md:focus-visible:ring-0").naked,
      true,
      "R40 A2-M5: md:focus-visible:ring-0 at same focusRank must still fail focus-visible:ring-2"
    );
    assert.equal(
      analyzeTailwindOutline("outline-none focus-visible:ring-2 md:!ring-0").naked,
      true,
      "R40 A2-M5: important md:!ring-0 must still override focus-visible:ring-2"
    );
  });

  section("r41", () => {
    // Round 41 (R40-A2-H1 outline alpha-0 utilities, R40-A2-H2 external DS :focus-visible/:focus cascade, R40-A2-L1 $& in nested parent):
    assert.equal(analyzeTailwindOutline("outline-blue-500/0").naked, true, "R41 A2-H1: outline-blue-500/0 must fail naked outline check");
    assert.equal(analyzeTailwindOutline("focus:outline-red-500/0%").naked, true, "R41 A2-H1: focus:outline-red-500/0% must fail");
    assert.equal(analyzeTailwindOutline("outline-[#000]/0").naked, true, "R41 A2-H1: outline-[#000]/0 must fail");
    assert.equal(analyzeTailwindOutline("outline-opacity-0").naked, true, "R41 A2-H1: outline-opacity-0 must fail");
    assert.equal(analyzeTailwindOutline("outline-blue-500/0 focus-visible:ring-2").naked, false, "R41 A2-H1: outline-blue-500/0 with focus-visible:ring-2 must pass");
    assert.equal(analyzeTailwindOutline("outline-offset-0").naked, false, "R41 A2-H1: outline-offset-0 must not false-positive");

    const r41ExtDir = join(scratch, "r41-ext-fv");
    mkdirSync(r41ExtDir, { recursive: true });
    writeFileSync(
      join(r41ExtDir, "ds.css"),
      ".btn:focus-visible { outline: 2px solid #1d4ed8; }\n.imp:focus-visible { outline: 2px solid #1d4ed8 !important; }\n"
    );
    writeFileSync(join(r41ExtDir, "base.css"), ".btn { outline: none; }\n");
    writeFileSync(join(r41ExtDir, "focus-conflict.css"), ".btn:focus { outline: none; }\n");
    writeFileSync(join(r41ExtDir, "imp-ok.css"), ".imp:focus { outline: none; }\n");
    assert.equal(checkTarget(join(r41ExtDir, "base.css"), { dsCss: [join(r41ExtDir, "ds.css")] }).counts.floor, 0, "R41 A2-H2: external :focus-visible must satisfy unlayered base outline: none");
    assert.equal(checkTarget(join(r41ExtDir, "focus-conflict.css"), { dsCss: [join(r41ExtDir, "ds.css")] }).counts.floor, 1, "R41 A2-H2: non-important external :focus-visible must NOT override later local :focus { outline: none }");
    assert.equal(checkTarget(join(r41ExtDir, "imp-ok.css"), { dsCss: [join(r41ExtDir, "ds.css")] }).counts.floor, 0, "R41 A2-H2: !important external :focus-visible must satisfy local :focus { outline: none }");

    const r41DollarNest = extractCssRuleBlocks('[data-price="$&"] { &:focus { outline: none; } }');
    assert.ok(
      r41DollarNest.some((b) => b.resolvedSelector === '[data-price="$&"]:focus'),
      "R41 A2-L1: literal $& in parent selector must not expand replace pattern"
    );
  });

  section("r42", () => {
    // Round 42 (R41-A2-M1 :focus + :not(:focus-visible) border suppression, R41-A2-M2 comma-branch specificity, R41-A2-M3 external partial @layer topo order):
    assert.equal(
      scanUiContent(
        ".btn:focus { outline: none; box-shadow: 0 0 0 2px #1d4ed8; }\n.btn:focus:not(:focus-visible) { box-shadow: none; }\n",
        "r42-focus-not-fv.css",
        { surfaceMode: "operate" }
      ).counts.floor,
      0,
      "R42 A2-M1: :focus:not(:focus-visible) { box-shadow: none } must not suppress :focus keyboard ring"
    );
    assert.equal(
      scanUiContent(
        "#app .other:focus, .btn:focus { outline: none; box-shadow: 0 0 0 2px #1d4ed8; }\n.btn.primary:focus { box-shadow: none; outline: 2px solid #000000; }\n",
        "r42-branch-spec.css",
        { surfaceMode: "operate" }
      ).counts.floor,
      0,
      "R42 A2-M2: comma-grouped refBlk must compare matching branch .btn:focus [0,2,0], not summed list specificity"
    );
    const r42ExtLayerDir = join(scratch, "r42-ext-layer-topo");
    mkdirSync(r42ExtLayerDir, { recursive: true });
    writeFileSync(join(r42ExtLayerDir, "ds.css"), "@layer components { .btn:focus-visible { outline: 2px solid #1d4ed8; } }\n");
    writeFileSync(join(r42ExtLayerDir, "app.css"), "@layer base, components;\n@layer base { .btn:focus { outline: none; } }\n");
    assert.equal(
      checkTarget(join(r42ExtLayerDir, "app.css"), { dsCss: [join(r42ExtLayerDir, "ds.css")] }).counts.floor,
      0,
      "R42 A2-M3: app @layer base, components must outrank external @layer components even when DS omits base"
    );
  });

  section("r43", () => {
    // Round 43 (R42-A2-H3 compareCascadeLayerOrder, R42-A2-M9 broader base border suppression, R42-A2-H4 @apply CSS box-shadow suppression, R42-A3-M12 includeDemos):
    assert.equal(
      scanUiContent(
        "@layer a, b, c;\n@layer c { .x:focus-visible { box-shadow: 0 0 0 2px #1d4ed8; } }\n@layer b { .x:focus-visible { box-shadow: none; } }\n@layer a { .x:focus-visible { outline: none; box-shadow: 0 0 0 2px #000000; } }\n",
        "r43-multi-layer.css",
        { surfaceMode: "operate" }
      ).counts.floor,
      0,
      "R43 A2-H3: @layer c must beat @layer b even when @layer c precedes @layer b in source order"
    );
    assert.equal(
      scanUiContent(
        "@layer a, b, c;\n@layer c { .x:focus-visible { box-shadow: none; } }\n@layer b { .x:focus-visible { box-shadow: 0 0 0 2px #1d4ed8; } }\n@layer a { .x:focus-visible { outline: none; box-shadow: 0 0 0 2px #000000; } }\n",
        "r43-multi-layer-kill.css",
        { surfaceMode: "operate" }
      ).counts.floor,
      1,
      "R43 A2-H3: @layer c killer must beat @layer b restoration even when @layer c appears earlier"
    );
    assert.equal(
      scanUiContent(
        ".btn { border: 0 !important; }\nbutton.btn:focus-visible { outline: none; border: 2px solid #1d4ed8; }\n",
        "r43-broad-border-imp.css",
        { surfaceMode: "operate" }
      ).counts.floor,
      1,
      "R43 A2-M9: broader base .btn { border: 0 !important } must suppress button.btn:focus-visible border"
    );
    assert.equal(
      scanUiContent(
        ".btn { border: 0; }\nbutton.btn:focus-visible { outline: none; border: 2px solid #1d4ed8; }\n",
        "r43-broad-border-norm.css",
        { surfaceMode: "operate" }
      ).counts.floor,
      0,
      "R43 A2-M9: higher-specificity button.btn:focus-visible border must override non-important broader .btn { border: 0 }"
    );
    assert.equal(
      scanUiContent(
        ".btn { @apply outline-none focus-visible:ring-2; box-shadow: none !important; }\n",
        "r43-apply-box-sup.css",
        { surfaceMode: "operate" }
      ).counts.floor,
      1,
      "R43 A2-H4: non-naked @apply ring suppressed by CSS box-shadow: none !important must fail Floor"
    );
    const r43DemoDir = join(scratch, "r43-demo-flag");
    mkdirSync(join(r43DemoDir, "demos"), { recursive: true });
    writeFileSync(join(r43DemoDir, "demos/card.css"), ".card:focus { outline: none; }\n");
    assert.equal(checkTarget(r43DemoDir).counts.floor, 0, "R43 A3-M12: default checkTarget must skip demos/");
    const r43Demos = checkTarget(r43DemoDir, { includeDemos: true, tier: "all" });
    assert.deepEqual([r43Demos.counts.floor, r43Demos.active[0]?.fileKind], [1, "example"], "R43 A3-M12: includeDemos: true must scan demos/ (an example directory: Floor findings keep gating)");
  });

  section("r44", () => {
    // Round 44 (R43-A2-H5 shadow vs ring, R43-A2-H6 @apply border/shadow suppression, R43-A2-H7 [outline:...], R43-A2-M8 focus-visible:[border:...]):
    assert.equal(analyzeTailwindOutline("shadow-none outline-none focus-visible:ring-2").naked, false, "R44 A2-H5: base shadow-none overridden by focus-visible:ring-2 must remain valid");
    assert.equal(analyzeTailwindOutline("!shadow-none outline-none focus-visible:ring-2").naked, true, "R44 A2-H5: !shadow-none cancels focus-visible:ring-2");
    assert.equal(analyzeTailwindOutline("[box-shadow:none]! outline-none focus-visible:ring-2").naked, true, "R44 A2-H5: [box-shadow:none]! cancels focus-visible:ring-2");
    assert.equal(analyzeTailwindOutline("outline-none focus-visible:ring-2 focus-visible:shadow-none").naked, true, "R44 A2-H5: focus-visible:shadow-none cancels focus-visible:ring-2");
    assert.equal(analyzeTailwindOutline("outline-none focus-visible:ring-2 focus-visible:[box-shadow:none]").naked, true, "R44 A2-H5: focus-visible:[box-shadow:none] cancels focus-visible:ring-2");
    assert.equal(analyzeTailwindOutline("outline-none focus-visible:ring-2 dark:focus-visible:[box-shadow:none]").naked, true, "R44 A2-H5: dark:focus-visible:[box-shadow:none] cancels focus-visible:ring-2 in dark mode");
    assert.equal(analyzeTailwindOutline("!shadow-none outline-none !focus-visible:ring-2").naked, false, "R44 A2-H5: !focus-visible:ring-2 beats !shadow-none");

    assert.equal(
      scanUiContent(
        ".btn { @apply border-0 !important; }\n.btn:focus-visible { outline: none; border: 2px solid #1d4ed8; }\n",
        "r44-apply-border0.css",
        { surfaceMode: "operate" }
      ).counts.floor,
      1,
      "R44 A2-H6: base @apply border-0 !important must suppress focus-visible border"
    );
    assert.equal(
      scanUiContent(
        ".btn:focus-visible { outline: none; @apply border-none !important; border: 2px solid #1d4ed8; }\n",
        "r44-apply-bordernone-self.css",
        { surfaceMode: "operate" }
      ).counts.floor,
      1,
      "R44 A2-H6: same-rule @apply border-none !important must block CSS border indicator"
    );
    assert.equal(
      scanUiContent(
        ".btn { @apply shadow-none !important; }\n.btn:focus-visible { @apply outline-none focus-visible:ring-2; }\n",
        "r44-apply-shadownone.css",
        { surfaceMode: "operate" }
      ).counts.floor,
      1,
      "R44 A2-H6: base @apply shadow-none !important must suppress focus-visible:ring-2"
    );
    const r44ArbOutlineUnrecovRes = scanUiContent(
      ".btn { @apply outline-none focus-visible:[outline:2px_solid_#1d4ed8]; outline: none !important; }\n",
      "r44-apply-arb-outline-unrecov.css",
      { surfaceMode: "operate" }
    );
    assert.equal(
      r44ArbOutlineUnrecovRes.counts.floor,
      2,
      "R44 A2-H7: @apply focus-visible:[outline:...] must fail alongside unrecoverable CSS outline: none !important"
    );
    assert.ok(r44ArbOutlineUnrecovRes.active.some((f) => /@apply outline-none/i.test(f.message)));
    assert.ok(r44ArbOutlineUnrecovRes.active.some((f) => /outline: none !important/i.test(f.message)));
    assert.equal(
      scanUiContent(
        ".btn { @apply outline-none focus-visible:[outline-color:#1d4ed8]; }\n",
        "r44-apply-arb-outline-coloronly.css",
        { surfaceMode: "operate" }
      ).counts.floor,
      1,
      "R44 A2-H7: @apply focus-visible:[outline-color:#1d4ed8] alone must not count as full outline"
    );
    assert.equal(
      scanUiContent(
        '<button className="outline-none focus-visible:[border:2px_solid_#1d4ed8]">Go</button>\n',
        "r44-tw-arb-border-vis.tsx",
        { surfaceMode: "operate" }
      ).counts.floor,
      0,
      "R44 A2-M8: focus-visible:[border:2px_solid_#1d4ed8] must be accepted as visible border replacement"
    );
    assert.equal(
      scanUiContent(
        '<button className="outline-none focus-visible:[border:2px_solid_transparent]">Go</button>\n',
        "r44-tw-arb-border-trans.tsx",
        { surfaceMode: "operate" }
      ).counts.floor,
      1,
      "R44 A2-M8: focus-visible:[border:2px_solid_transparent] must still fail Floor"
    );
  });

  section("r45", () => {
    // Round 45 (TW v4 untyped (--var) color classification + statement-level @apply ... !important + base-rule @apply outline-none):
    for (const [label, twSnippet] of [
      ["outline-(--brand)", '<button className="outline-none focus-visible:outline-(--brand)">Go</button>\n'],
      ["ring-0 + ring-(--brand)", '<button className="outline-none focus-visible:ring-0 focus-visible:ring-(--brand)">Go</button>\n'],
      ["border-0 + border-(--brand)", '<button className="outline-none focus-visible:border-0 focus-visible:border-(--brand)">Go</button>\n'],
    ]) {
      assert.equal(
        scanUiContent(twSnippet, "r45-twv4-bad.tsx", { tier: "floor" }).counts.floor,
        1,
        `R45 A2-H1: untyped TW v4 color utility ${label} must not satisfy width/style`
      );
    }
    for (const [label, twSnippet] of [
      ["outline-2 outline-solid outline-(--brand)", '<button className="outline-none outline-transparent focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-(--brand)">Go</button>\n'],
      ["ring-2 ring-(--brand)", '<button className="outline-none ring-transparent focus-visible:ring-2 focus-visible:ring-(--brand)">Go</button>\n'],
      ["outline-(length:--w)", '<button className="outline-none focus-visible:outline-(length:--focus-width)">Go</button>\n'],
    ]) {
      assert.equal(
        scanUiContent(twSnippet, "r45-twv4-ok.tsx", { tier: "floor" }).counts.floor,
        0,
        `R45 A2-H1: explicit width+style + TW v4 ${label} must pass Floor`
      );
    }
    for (const [label, cssSnippet] of [
      ["same-rule !outline-none + outline", ".btn { @apply !outline-none; outline: 2px solid #1d4ed8; }\n"],
      ["same-rule @apply outline-none !important + outline", ".btn { @apply outline-none !important; outline: 2px solid #1d4ed8; }\n"],
      ["base @apply outline-none !important + :focus-visible outline", ".btn { @apply outline-none !important; }\n.btn:focus-visible { outline: 2px solid #1d4ed8; }\n"],
      ["@apply outline-none !important + second non-imp @apply", ".btn { @apply outline-none !important;\n  @apply focus-visible:outline-2; }\n"],
    ]) {
      assert.equal(
        scanUiContent(cssSnippet, "r45-apply-imp-bad.css", { tier: "floor" }).counts.floor,
        1,
        `R45 A2-H2: ${label} must fail Floor`
      );
    }
    assert.equal(
      scanUiContent(".btn { @apply outline-none; outline: 2px solid #1d4ed8; }\n", "r45-apply-nonimp-ok.css", { tier: "floor" }).counts.floor,
      0,
      "R45 A2-H2: non-important base @apply outline-none followed by CSS outline must pass Floor"
    );
    assert.equal(
      scanUiContent(".btn { @apply outline-none focus-visible:outline-2 !important; }\n", "r45-apply-same-stmt-imp-ok.css", { tier: "floor" }).counts.floor,
      0,
      "R45 A2-H2: statement-level !important applying to both outline-none and focus-visible:outline-2 must pass Floor"
    );
  });

  section("r46", () => {
    // Round 46 (A2-H1 color-mix/light-dark zero-alpha focus ring + A2-M3 TW arbitrary color/color-mix/light-dark):
    for (const [label, fname, snippet, expFloor] of [
      ["color-mix 0% transparent outline", "r46-cm-outline.css", ".b:focus { outline: none; }\n.b:focus-visible { outline: 2px solid color-mix(in srgb, red 0%, transparent); }\n", 2],
      ["color-mix transparent transparent box-shadow", "r46-cm-shadow.css", ".b:focus { outline: none; }\n.b:focus-visible { box-shadow: 0 0 0 2px color-mix(in oklch, transparent, transparent); }\n", 1],
      ["light-dark(transparent, #1d4ed8) outline", "r46-ld-outline.css", ".b:focus { outline: none; }\n.b:focus-visible { outline: 2px solid light-dark(transparent, #1d4ed8); }\n", 2],
      ["TW arb outline color-mix zero", "r46-tw-cm.tsx", '<button className="outline-none focus-visible:outline-[2px_solid_color-mix(in_srgb,red_0%,transparent)]">Go</button>\n', 1],
      ["TW arb shadow light-dark transparent", "r46-tw-ld.tsx", '<button className="outline-none focus-visible:shadow-[0_0_0_2px_light-dark(transparent,transparent)]">Go</button>\n', 1],
    ]) {
      assert.equal(scanUiContent(snippet, fname, { tier: "floor" }).counts.floor, expFloor, `R46 A2-H1: ${label} must fail Floor`);
    }
    for (const [label, fname, snippet] of [
      ["visible color-mix outline", "r46-cm-ok.css", ".b:focus { outline: none; }\n.b:focus-visible { outline: 2px solid color-mix(in srgb, #1d4ed8 80%, transparent); }\n"],
      ["visible light-dark outline", "r46-ld-ok.css", ".b:focus { outline: none; }\n.b:focus-visible { outline: 2px solid light-dark(#1d4ed8, #93c5fd); }\n"],
      ["visible color-mix(var) outline", "r46-cm-var-ok.css", ".b:focus { outline: none; }\n.b:focus-visible { outline: 2px solid color-mix(in srgb, var(--ring) 80%, transparent); }\n"],
    ]) {
      assert.equal(scanUiContent(snippet, fname, { tier: "floor" }).counts.floor, 0, `R46 A2-H1: ${label} must pass Floor`);
    }
    const r46TwArbRes = scanUiContent(
      '<div className="bg-[color(display-p3_1_0.2_0.1)] bg-[color-mix(in_srgb,#ef4444_50%,#1d4ed8)] bg-[color-mix(in_srgb,red_50%,blue)] bg-[light-dark(red,blue)]" />\n',
      "r46-tw-arb.tsx",
      { tier: "all" }
    );
    assert.equal(r46TwArbRes.counts.reflex, 4, "R46 A2-M3: color()/color-mix()/light-dark() TW arbitrary utils must emit 4 findings");
    assert.ok(r46TwArbRes.active.every((f) => f.ruleId === "dsaf/tailwind-arbitrary"));
  });

  section("r47", () => {
    // Round 47 (A2-H1 @apply focus suppression, A2-H2 arbitrary TW focus variants, A2-H3 inset-ring, A2-M5 sibling base @apply / :where coverage):
    for (const [label, fname, snippet, expFloor] of [
      ["@apply focus-visible:border-2 suppressed by :focus border:0 !important", "r47-h1-border.css", ".btn { @apply outline-none focus-visible:border-2 focus-visible:border-blue-500; }\n.btn:focus { border: 0 !important; }\n", 1],
      ["@apply focus-visible:ring-2 suppressed by :focus-visible box-shadow:none !important", "r47-h1-ring.css", ".btn { @apply outline-none focus-visible:ring-2 focus-visible:ring-blue-500; }\n.btn:focus-visible { box-shadow: none !important; }\n", 1],
      ["TW [&:hover:focus-visible]:ring-2 conditional only", "r47-h2-hover.tsx", '<button className="outline-none [&:hover:focus-visible]:ring-2 [&:hover:focus-visible]:ring-blue-500">Go</button>\n', 1],
      ["TW [&:focus:not(:focus-visible)]:ring-2 not keyboard safe", "r47-h2-notfv.tsx", '<button className="outline-none [&:focus:not(:focus-visible)]:ring-2">Go</button>\n', 1],
      ["TW inset-ring-blue-500 color only without width", "r47-h3-col.tsx", '<button className="outline-none focus-visible:inset-ring-blue-500">Go</button>\n', 1],
      ["TW inset-ring-2 killed by inset-ring-0", "r47-h3-kill.tsx", '<button className="outline-none focus-visible:inset-ring-2 focus-visible:inset-ring-0">Go</button>\n', 1],
      ["TW inset-ring-2 killed by shadow-none", "r47-h3-shadow.tsx", '<button className="outline-none focus-visible:inset-ring-2 focus-visible:shadow-none">Go</button>\n', 1],
      ["CSS .btn static outline does NOT cover .btn:focus", "r47-m5-static.css", ".btn:focus { outline: none; }\n.btn { outline: 2px solid #1d4ed8; }\n", 1],
      ["CSS lower-specificity .btn:focus-visible does NOT cover a.btn:focus", "r47-m5-lowspec.css", "a.btn:focus { outline: none; }\n.btn:focus-visible { outline: 2px solid #1d4ed8; }\n", 1],
      ["CSS .btn:focus-visible does NOT cover :where(.btn, .link):focus", "r47-m5-multi.css", ":where(.btn, .link):focus { outline: none; }\n.btn:focus-visible { outline: 2px solid #1d4ed8; }\n", 1],
    ]) {
      assert.equal(scanUiContent(snippet, fname, { tier: "floor" }).counts.floor, expFloor, `R47: ${label} must fail Floor`);
    }
    for (const [label, fname, snippet] of [
      ["TW [&:focus-visible]:ring-2", "r47-h2-ok1.tsx", '<button className="outline-none [&:focus-visible]:ring-2 [&:focus-visible]:ring-blue-500">Go</button>\n'],
      ["TW [&:focus]:outline-2", "r47-h2-ok2.tsx", '<button className="outline-none [&:focus]:outline-2 [&:focus]:outline-blue-600">Go</button>\n'],
      ["TW [&_input]:outline-none [&:focus-within]:ring-2", "r47-h2-ok3.tsx", '<div className="[&_input]:outline-none [&:focus-within]:ring-2 [&:focus-within]:ring-blue-500"><input aria-label="Test" /></div>\n'],
      ["TW [&_button]:outline-none [&_button:focus-visible]:ring-2", "r47-h2-ok4.tsx", '<div className="[&_button]:outline-none [&_button:focus-visible]:ring-2"><button>Go</button></div>\n'],
      ["TW [&:focus:not(:focus-visible)]:outline-none", "r47-h2-ok5.tsx", '<button className="[&:focus:not(:focus-visible)]:outline-none">Go</button>\n'],
      ["TW focus-visible:inset-ring-2 focus-visible:inset-ring-blue-500", "r47-h3-ok1.tsx", '<button className="outline-none focus-visible:inset-ring-2 focus-visible:inset-ring-blue-500">Go</button>\n'],
      ["TW focus-visible:inset-ring", "r47-h3-ok2.tsx", '<button className="outline-none focus-visible:inset-ring">Go</button>\n'],
      ["TW focus-visible:inset-ring-2 unaffected by ring-0", "r47-h3-ok3.tsx", '<button className="outline-none focus-visible:inset-ring-2 focus-visible:ring-0">Go</button>\n'],
      ["CSS .btn:focus covered by .btn { @apply focus-visible:ring-2 }", "r47-m5-ok1.css", ".btn:focus { outline: none; }\n.btn { @apply focus-visible:ring-2 focus-visible:ring-blue-500; }\n"],
      ["CSS :where(.btn):focus covered by .btn:focus-visible", "r47-m5-ok2.css", ":where(.btn):focus { outline: none; }\n.btn:focus-visible { outline: 2px solid #1d4ed8; }\n"],
      ["CSS .btn:focus-visible earlier higher-spec covers :where(.btn):focus", "r47-m5-ok3.css", ".btn:focus-visible { outline: 2px solid #1d4ed8; }\n:where(.btn):focus { outline: none; }\n"],
    ]) {
      assert.equal(scanUiContent(snippet, fname, { tier: "floor" }).counts.floor, 0, `R47: ${label} must pass Floor`);
    }
  });

  section("r48", () => {
    // Round 48 regressions (A1-M1, A2-H1..H5, A2-M1..M2):
    const r48Tmp = mkdtempSync(join(tmpdir(), "dsaf-r48-hook-"));
    try {
      // A1-M1: escaping file/dir symlinks skipped in directory walk, explicit file symlink still allowed
      const r48Out = join(r48Tmp, "outside");
      const r48Repo = join(r48Tmp, "repo");
      mkdirSync(join(r48Out, "sub"), { recursive: true });
      mkdirSync(join(r48Repo, "src"), { recursive: true });
      writeFileSync(join(r48Out, "leak.css"), ".bad:focus { outline: none; color: #ff00aa; }\n");
      writeFileSync(join(r48Out, "sub/dir-leak.css"), ".dir-bad:focus { outline: none; }\n");
      writeFileSync(join(r48Repo, "src/ok.css"), ".ok:focus-visible { outline: 2px solid var(--focus); }\n");
      const r48FileSym = trySymlink(join(r48Out, "leak.css"), join(r48Repo, "src/leak-link.css"));
      trySymlink(join(r48Out, "sub"), join(r48Repo, "src/ext-dir"), "dir");
      assert.equal(collectUiFiles(r48Repo).length, 1, "R48 A1-M1: collectUiFiles must ignore symlinks escaping target root");
      const r48DirRes = checkTarget(r48Repo, { tier: "all" });
      assert.equal(r48DirRes.filesScanned, 1);
      assert.equal(r48DirRes.passed, true);
      if (r48FileSym) {
        const r48FileRes = checkTarget(join(r48Repo, "src/leak-link.css"), { tier: "all" });
        assert.equal(r48FileRes.filesScanned, 1);
        assert.equal(r48FileRes.counts.floor, 1);
        assert.equal(r48FileRes.counts.reflex, 1);
      }

      // A2-H1: external --ds-css suppressions propagate to local Floor focus checks
      const r48ExtDir = join(r48Tmp, "ext-ds");
      mkdirSync(r48ExtDir, { recursive: true });
      const extCssPath = join(r48ExtDir, "ext.css");
      writeFileSync(extCssPath, ".ext-btn { border: 0 !important; }\n.ext-btn2:focus-visible { outline: none !important; }\n.ext-btn3 { outline: none !important; }\n");
      const localBtnCss = join(r48ExtDir, "btn.css");
      writeFileSync(localBtnCss, ".ext-btn:focus { outline: none; }\n.ext-btn:focus-visible { border: 2px solid var(--ring); }\n");
      assert.equal(checkTarget(localBtnCss, { tier: "floor", dsCss: [extCssPath] }).counts.floor, 1, "R48 A2-H1: external border:0 !important must defeat local focus-visible border");
      const localBtn2Css = join(r48ExtDir, "btn2.css");
      writeFileSync(localBtn2Css, ".ext-btn2:focus { outline: none; }\n.ext-btn2:focus-visible { outline: 2px solid var(--ring); }\n");
      assert.equal(checkTarget(localBtn2Css, { tier: "floor", dsCss: [extCssPath] }).counts.floor, 1, "R48 A2-H1: external outline:none !important must defeat local focus-visible outline");
      const localBtn2ImpCss = join(r48ExtDir, "btn2-imp.css");
      writeFileSync(localBtn2ImpCss, ".ext-btn2:focus { outline: none; }\n.ext-btn2:focus-visible { outline: 2px solid var(--ring) !important; }\n");
      assert.equal(checkTarget(localBtn2ImpCss, { tier: "floor", dsCss: [extCssPath] }).counts.floor, 0, "R48 A2-H1: local !important focus-visible outline recovers over earlier external outline:none !important");
      const localBtn3Css = join(r48ExtDir, "btn3.css");
      writeFileSync(localBtn3Css, ".ext-btn3:focus { outline: none; }\n.ext-btn3:focus-visible { outline: 2px solid var(--ring); }\n");
      assert.equal(checkTarget(localBtn3Css, { tier: "floor", dsCss: [extCssPath] }).counts.floor, 1, "R48 A2-H1: external base outline:none !important must defeat local non-important focus-visible outline");
    } finally {
      rmSync(r48Tmp, { recursive: true, force: true });
    }

    // A2-H2: @apply ring/inset-ring family isolation & directional/4-side border suppression
    assert.equal(scanUiContent(".a:focus { outline: none; }\n.a:focus-visible { @apply ring-2 ring-blue-500; }\n.a { @apply ring-0 !important; }\n", "r48h2a.css").counts.floor, 1);
    assert.equal(scanUiContent(".a:focus { outline: none; }\n.a:focus-visible { @apply inset-ring-2 inset-ring-blue-500; }\n.a { @apply ring-0 !important; }\n", "r48h2b.css").counts.floor, 0);
    assert.equal(scanUiContent(".a:focus { outline: none; }\n.a:focus-visible { @apply inset-ring-2 inset-ring-blue-500; }\n.a { @apply inset-ring-0 !important; }\n", "r48h2c.css").counts.floor, 1);
    assert.equal(scanUiContent(".a:focus { outline: none; }\n.a:focus-visible { @apply inset-ring-2 inset-ring-blue-500; }\n.a { box-shadow: none !important; }\n", "r48h2d.css").counts.floor, 1);
    assert.equal(scanUiContent(".a:focus { outline: none; }\n.a:focus-visible { border-top: 2px solid var(--ring); }\n.a { border-top: 0 !important; }\n", "r48h2e.css").counts.floor, 1);
    assert.equal(scanUiContent(".a:focus { outline: none; }\n.a:focus-visible { border-top: 2px solid var(--ring); }\n.a { border-bottom: 0 !important; }\n", "r48h2f.css").counts.floor, 0);
    assert.equal(scanUiContent(".a:focus { outline: none; }\n.a:focus-visible { @apply border-2 border-blue-500; }\n.a { @apply border-x-0 border-y-0 !important; }\n", "r48h2g.css").counts.floor, 1);

    // A2-H3: @apply focus-visible:outline-* works even when plain outline on base selector wouldn't count
    assert.equal(scanUiContent(".btn:focus { outline: none; }\n.btn { @apply focus-visible:outline-2 focus-visible:outline-offset-2; }\n", "r48h3a.css").counts.floor, 0);
    assert.equal(scanUiContent(".btn:focus { outline: none; }\n.btn { outline: 2px solid #1d4ed8; }\n", "r48h3b.css").counts.floor, 1);

    // A2-H4: styled.div interpolations (arrow fn, block return, whole-decl, focus-conditional outline)
    assert.equal(scanUiContent('const A = styled.div`transition: ${(p) => (p.fast ? "all 150ms" : "opacity 150ms")};`;', "r48h4a.tsx").counts.floor >= 1, true);
    assert.equal(scanUiContent('const B = styled.div`width: ${(p) => { return "100vw"; }};`;', "r48h4b.tsx").counts.floor >= 1, true);
    assert.equal(scanUiContent('const C = styled.div`${(p) => (p.flat ? "outline: none;" : "")}`;', "r48h4c.tsx").counts.floor >= 1, true);
    assert.equal(scanUiContent('const D = styled.div`outline: ${(p) => (p.isFocused ? "2px solid blue" : "none")};`;', "r48h4d.tsx").counts.floor, 0);

    // A2-H5: Tailwind :is()/:where()/has-(...)/[&:has(...)] focus-visible variants
    for (const [label, cls] of [
      ["[&:is(:focus-visible)]", "outline-none [&:is(:focus-visible)]:ring-2"],
      ["[&:where(:focus-visible)]", "outline-none [&:where(:focus-visible)]:ring-2"],
    ]) {
      assert.equal(scanUiContent(`<button className="${cls}">Go</button>`, "r48h5.tsx").counts.floor, 0, `R48 A2-H5: ${label} must pass Floor`);
    }
    assert.equal(scanUiContent('<div className="[&>input]:outline-none has-(>input:focus-visible):ring-2"><input aria-label="Test" /></div>', "r48h5-has1.tsx").counts.floor, 0, "R48 A2-H5: has-(>input:focus-visible) wrapper covers child removal");
    assert.equal(scanUiContent('<div className="[&_button]:outline-none [&:has(button:focus-visible)]:ring-2"><button>Go</button></div>', "r48h5-has2.tsx").counts.floor, 0, "R48 A2-H5: [&:has(button:focus-visible)] wrapper covers child removal");
    assert.equal(scanUiContent('<button className="outline-none has-(>input:focus-visible):ring-2">Go</button>', "r48h5-neg.tsx").counts.floor, 1, "R48 A2-H5: has-focus must NOT cover own outline-none");

    // A2-M1: combinator & non-focus :not(...) strictness
    assert.equal(scanUiContent(".nav > .btn:focus { outline: none; }\n.nav + .btn:focus-visible { outline: 2px solid var(--ring); }\n", "r48m1a.css").counts.floor, 1);
    assert.equal(scanUiContent(".btn:focus { outline: none; }\n.btn:not(.primary):focus-visible { outline: 2px solid var(--ring); }\n", "r48m1b.css").counts.floor, 1);
    assert.equal(scanUiContent(".btn:not(.disabled):focus { outline: none; }\n.btn:focus-visible { outline: 2px solid var(--ring); }\n", "r48m1c-neg.css").counts.floor, 1);
    assert.equal(scanUiContent(".btn:not(.disabled):focus { outline: none; }\n.btn:focus-visible { outline: 2px solid var(--ring) !important; }\n", "r48m1c-ok.css").counts.floor, 0);
    assert.equal(scanUiContent(".nav > .btn:focus { outline: none; }\n.nav .btn:focus-visible { outline: 2px solid var(--ring); }\n", "r48m1d-ok.css").counts.floor, 0);

    // A2-M2: Reflex dsaf/hardcoded-color on functional colors & UI files + waivers
    assert.equal(scanUiContent(".a { color: rgb(10, 20, 30); border-color: oklch(0.6 0.2 250); background: color-mix(in oklch, red 50%, transparent); }\n", "r48m2a.css", { tier: "all" }).counts.reflex, 3);
    assert.equal(scanUiContent(".a { background: color-mix(in oklch, #ff00aa 50%, transparent); }\n", "r48m2b.css", { tier: "all" }).counts.reflex, 1);
    assert.equal(scanUiContent(".a { color: oklch(from var(--brand) l c h); background: color-mix(in oklch, var(--bg) 80%, transparent); }\n", "r48m2c.css", { tier: "all" }).counts.reflex, 0);
    assert.equal(scanUiContent('<div style={{ color: "#ff00aa", background: "rgb(10, 20, 30)" }} />', "r48m2d.tsx", { tier: "all" }).counts.reflex, 2);
    assert.equal(scanUiContent('const C = styled.div`color: oklch(0.6 0.2 250);`;', "r48m2e.tsx", { tier: "all" }).counts.reflex, 1);
    assert.equal(scanUiContent("<style>.x { color: #112233; }</style>\n<div>ok</div>\n", "r48m2f.svelte", { tier: "all" }).counts.reflex, 1);
    const r48WaivedColor = scanUiContent(
      '/* dsaf-ignore dsaf/hardcoded-color -- approved brand showcase swatch */\nconst Sw = () => <div style={{ color: "#ff00aa" }} />;\n',
      "r48m2g.tsx",
      { tier: "all", reportUnusedIgnores: true }
    );
    assert.equal(r48WaivedColor.counts.reflex, 0);
    assert.equal(r48WaivedColor.unusedIgnores.length, 0);
  });

  section("r49", () => {
    // Round 49 regressions (R49-A2-H2, R49-A2-M1, R49-A2-M2):
    const r49Tmp = mkdtempSync(join(tmpdir(), "dsaf-r49-hook-"));
    try {
      // R49-A2-H2: sequential external --ds-css rules cancel earlier external focus-visible indicator
      const extSeqCss = join(r49Tmp, "seq-ds.css");
      writeFileSync(extSeqCss, ".btn:focus-visible { outline: 2px solid #005fcc; }\n.btn:focus-visible { outline: none; }\n.card:focus-visible { box-shadow: 0 0 0 2px #005fcc; }\n.card:focus-visible { box-shadow: none; }\n");
      const localSeqCss = join(r49Tmp, "local.css");
      writeFileSync(localSeqCss, ".btn { outline: none; }\n.card { outline: none; }\n");
      assert.equal(checkTarget(localSeqCss, { tier: "floor", dsCss: [extSeqCss] }).counts.floor, 2, "R49 A2-H2: sequential external suppressions must defeat earlier external focus-visible");
      const inMemExt = [
        { selector: ".btn:focus-visible", resolvedSelector: ".btn:focus-visible", body: "outline: 2px solid #005fcc;", conditions: [], source: "mem.css" },
        { selector: ".btn:focus-visible", resolvedSelector: ".btn:focus-visible", body: "outline: none;", conditions: [], source: "mem.css" },
      ];
      assert.equal(scanUiContent(".btn { outline: none; }\n", "mem-local.css", { externalCssBlocks: inMemExt }).counts.floor, 1, "R49 A2-H2: in-memory external blocks without bodyStart must preserve array order");
    } finally {
      rmSync(r49Tmp, { recursive: true, force: true });
    }

    // R49-A2-M1: :is(:focus-visible), :where(:focus-visible), :is(:focus, :focus-visible), :is(:where(:focus-visible))
    for (const [label, src, fname] of [
      [":is(:focus-visible)", ".btn:focus { outline: none; }\n.btn:is(:focus-visible) { outline: 2px solid #005fcc; }\n", "r49m1a.css"],
      [":where(:focus-visible)", ".btn:focus { outline: none; }\n.btn:where(:focus-visible) { box-shadow: 0 0 0 2px #005fcc; }\n", "r49m1b.css"],
      [":is(:focus,:focus-visible)", ".btn:focus { outline: none; }\n.btn:is(:focus, :focus-visible) { outline: 2px solid #005fcc; }\n", "r49m1c.css"],
      [":is(:where(:focus-visible))", ".btn:focus { outline: none; }\n.btn:is(:where(:focus-visible)) { box-shadow: 0 0 0 2px #005fcc; }\n", "r49m1d.css"],
      ["nested scss :is(:focus-visible)", ".btn { &:focus { outline: none; } &:is(:focus-visible) { outline: 2px solid #005fcc; } }\n", "r49m1e.scss"],
      ["styled-components &:is(:focus-visible)", "const B = styled.button`&:focus { outline: none; } &:is(:focus-visible) { outline: 2px solid blue; }`;", "r49m1f.tsx"],
    ]) {
      assert.equal(scanUiContent(src, fname, { tier: "all" }).counts.floor, 0, `R49 A2-M1: ${label} must pass Floor`);
    }
    assert.equal(scanUiContent(".btn:focus { outline: none; }\n.btn:is(.primary:focus-visible) { outline: 2px solid #005fcc; }\n", "r49m1-neg.css").counts.floor, 1, "R49 A2-M1: :is(.primary:focus-visible) must NOT falsely cover unclassed .btn");

    // R49-A2-M2: Tailwind v4 has-focus-visible / has-focus / has-focus-within shorthands
    for (const [label, cls] of [
      ["has-focus-visible", "*:focus:outline-none has-focus-visible:ring-2"],
      ["has-focus", "*:focus:outline-none has-focus:ring-2"],
      ["has-focus-within", "*:focus:outline-none has-focus-within:ring-2"],
    ]) {
      assert.equal(scanUiContent(`<div className="${cls}"><input aria-label="Test" /></div>`, "r49m2.tsx").counts.floor, 0, `R49 A2-M2: ${label} must pass Floor`);
    }
    assert.equal(scanUiContent('<button className="outline-none has-focus-visible:ring-2">Go</button>', "r49m2-neg.tsx").counts.floor, 1, "R49 A2-M2: has-focus-visible must NOT cover self outline-none");
  });

  section("r50", () => {
    // Round 50 regressions (R50-A2-M3 cumulative :is/:where split-branch coverage + R50-A2-M4 sx={{}} / css={{}} Floor & Reflex):
    for (const [label, src] of [
      ["same-rule split", ":is(button, a):focus { outline: none; }\nbutton:focus-visible, a:focus-visible { outline: 2px solid var(--ring); }\n"],
      ["separate rules", ":is(button, a):focus { outline: none; }\nbutton:focus-visible { outline: 2px solid var(--ring); }\na:focus-visible { outline: 2px solid var(--ring); }\n"],
      ["inner :focus list", ":is(.a:focus, .b:focus) { outline: none; }\n.a:focus-visible { outline: 2px solid var(--ring); }\n.b:focus-visible { outline: 2px solid var(--ring); }\n"],
      [":where zero-spec", ":where(#cta, a):focus { outline: none; }\n#cta:focus-visible { outline: 2px solid var(--ring); }\na:focus-visible { outline: 2px solid var(--ring); }\n"],
    ]) {
      assert.equal(scanUiContent(src, "r50m3.css").counts.floor, 0, `R50 A2-M3: ${label} must pass Floor`);
    }
    assert.equal(
      scanUiContent(":is(button, a):focus { outline: none; }\nbutton:focus-visible { outline: 2px solid var(--ring); }\n", "r50m3-neg1.css").counts.floor,
      1,
      "R50 A2-M3: partial split coverage must still fail"
    );
    assert.equal(
      scanUiContent(":is(#cta, a):focus { outline: none; }\n#cta:focus-visible { outline: 2px solid var(--ring); }\na:focus-visible { outline: 2px solid var(--ring); }\n", "r50m3-neg2.css").counts.floor,
      1,
      "R50 A2-M3: :is(#cta, a):focus specificity (1,1,0) must beat a:focus-visible (0,1,1)"
    );
    assert.equal(
      scanUiContent("button:focus-visible, a:focus-visible { outline: 2px solid var(--ring); }\n:is(button, a):focus { outline: none; }\n", "r50m3-neg3.css").counts.floor,
      1,
      "R50 A2-M3: earlier equal-specificity split focus-visible rules must still lose"
    );

    const r50SxAll = scanUiContent(
      'export const B = () => <Button sx={{ "&:focus": { outline: "none" }, width: "100vw", color: "#ff00aa !important" }} />;\n',
      "r50m4a.tsx",
      { tier: "all" }
    );
    assert.deepEqual(
      r50SxAll.active.map((f) => f.ruleId).sort(),
      ["dsaf/hardcoded-color", "dsaf/important-override", "dsaf/no-100vw", "dsaf/no-outline-none-naked"],
      "R50 A2-M4: sx={{}} must enforce Floor and Reflex rules"
    );
    assert.equal(
      scanUiContent('export const B = () => <Button sx={{ "&:focus": { outline: "none" }, "&:focus-visible": { outline: "2px solid var(--ring)" } }} />;\n', "r50m4b.tsx").counts.floor,
      0,
      "R50 A2-M4: sx={{}} with sibling &:focus-visible ring must pass Floor"
    );
    assert.equal(
      scanUiContent('export const B = () => <Button sx={[baseSx, { "&:focus": { outline: "none" } }]} />;\n', "r50m4c.tsx").counts.floor,
      1,
      "R50 A2-M4: sx={[...]} array form must flag naked focus outline: none"
    );
    assert.equal(
      scanUiContent('export const B = () => <Button sx={(t: any) => ({ "&:focus": { outline: "none" } })} />;\n', "r50m4d.tsx").counts.floor,
      1,
      "R50 A2-M4: sx={(t) => ({...})} callback form must flag naked focus outline: none"
    );
    const r50CssAll = scanUiContent(
      'export const D = () => <div tabIndex={0} css={{ "&:focus": { outline: 0 }, transition: "all 0.2s", background: "#112233" }} />;\n',
      "r50m4e.tsx",
      { tier: "all" }
    );
    assert.deepEqual(
      r50CssAll.active.map((f) => f.ruleId).sort(),
      ["dsaf/hardcoded-color", "dsaf/no-outline-none-naked", "dsaf/no-transition-all"],
      "R50 A2-M4: css={{}} must enforce Floor and Reflex rules"
    );
    assert.equal(
      scanUiContent('export const D = () => <div tabIndex={0} css={css({ "&:focus": { outline: "none" } })} />;\n', "r50m4f.tsx").counts.floor,
      1,
      "R50 A2-M4: css={css({...})} must not double-report Floor violations"
    );
    assert.equal(
      scanUiContent('export const D = () => <Box sx={{ "& #ace": { color: "var(--ink)" } }} />;\n', "r50m4g.tsx", { tier: "all" }).counts.reflex,
      0,
      "R50 A2-M4: #ace selector key inside sx={{}} must not trigger dsaf/hardcoded-color"
    );
  });

  section("r51", () => {
    // Round 51 regressions (R51-A2-H1 comments before interpolated decl in CSS-in-JS tpl + R51-A2-M1 @apply shadow-none order):
    assert.equal(
      scanUiContent('const Btn = styled.button`/* focus */ outline: ${({ f }) => f ? "2px solid blue" : "2px solid red"};`;\n', "r51h1a.tsx").counts.floor,
      0,
      "R51 A2-H1: CSS comment before interpolated outline declaration must not cause false positive"
    );
    assert.equal(
      scanUiContent('const Box = styled.div`/* note */ width: ${w ? "100vw" : "100%"};`;\n', "r51h1b.tsx").active[0]?.ruleId,
      "dsaf/no-100vw",
      "R51 A2-H1: CSS comment before interpolated 100vw must still trigger dsaf/no-100vw"
    );
    assert.equal(
      scanUiContent('const Box = styled.div`/* note */ transition: ${p => p.fast ? "all 0.2s" : "opacity 0.2s"};`;\n', "r51h1c.tsx").active[0]?.ruleId,
      "dsaf/no-transition-all",
      "R51 A2-H1: CSS comment before interpolated transition all must still trigger"
    );
    assert.equal(
      scanUiContent('const Box = styled.div`/* note */ transition: ${p => p.anim ? "width 0.2s" : "opacity 0.2s"};`;\n', "r51h1d.tsx").active[0]?.ruleId,
      "dsaf/no-layout-transition",
      "R51 A2-H1: CSS comment before interpolated layout transition must still trigger"
    );
    assert.equal(
      scanUiContent('const Box = styled.div`/* width: ${"100vw"}; */ color: inherit;`;\n', "r51h1e.tsx").counts.floor,
      0,
      "R51 A2-H1: commented-out interpolation must remain ignored"
    );

    assert.equal(
      scanUiContent('.btn:focus-visible { outline: none; @apply shadow-none; @apply ring-2; }\n', "r51m1a.css").counts.floor,
      0,
      "R51 A2-M1: later @apply ring-2 must override earlier @apply shadow-none"
    );
    assert.equal(
      scanUiContent('.btn:focus-visible { outline: none; @apply ring-2; @apply shadow-none; }\n', "r51m1b.css").counts.floor,
      1,
      "R51 A2-M1: later @apply shadow-none must still kill earlier @apply ring-2"
    );
    assert.equal(
      scanUiContent('.btn:focus-visible { outline: none; @apply !shadow-none; @apply ring-2; }\n', "r51m1c.css").counts.floor,
      1,
      "R51 A2-M1: earlier !important @apply !shadow-none must still beat @apply ring-2"
    );
    assert.equal(
      scanUiContent('.btn:focus-visible { outline: none; @apply shadow-none ring-2; }\n', "r51m1d.css").counts.floor,
      1,
      "R51 A2-M1: same-statement @apply shadow-none ring-2 must remain flagged"
    );
    assert.equal(
      scanUiContent('.btn { outline: none; @apply focus-visible:shadow-none; @apply focus:ring-2; }\n', "r51m1e.css").counts.floor,
      1,
      "R51 A2-M1: earlier higher-specificity focus-visible:shadow-none must beat focus:ring-2"
    );
  });

  section("r52", () => {
    // Round 52 regressions (R52-A2-M1 same-rule @apply focus-visible vs base reset, R52-A2-M2 separate base rule vs effBlkSpec, R52-A2-M3 partial !important outline):
    assert.equal(
      scanUiContent('.btn { @apply outline-none focus-visible:ring-2; box-shadow: none; }\n', "r52m1a.css").counts.floor,
      0,
      "R52 A2-M1: base box-shadow: none must NOT kill higher-specificity @apply focus-visible:ring-2"
    );
    assert.equal(
      scanUiContent('.btn { @apply outline-none focus-visible:ring-2; @apply shadow-none; }\n', "r52m1b.css").counts.floor,
      0,
      "R52 A2-M1: unvarianted @apply shadow-none must NOT kill higher-specificity @apply focus-visible:ring-2"
    );
    assert.equal(
      scanUiContent('.btn { @apply outline-none focus-visible:border-2; border-width: 0; }\n', "r52m1c.css").counts.floor,
      0,
      "R52 A2-M1: base border-width: 0 must NOT kill higher-specificity @apply focus-visible:border-2"
    );
    assert.equal(
      scanUiContent('.btn { @apply outline-none focus-visible:border-blue-500; border-width: 0; }\n', "r52m1d.css").counts.floor,
      1,
      "R52 A2-M1: focus-visible:border-blue-500 without setsWidth must STILL fail when border-width: 0 suppresses width"
    );
    assert.equal(
      scanUiContent('.btn { @apply outline-none focus-visible:ring-2; box-shadow: none !important; }\n', "r52m1e.css").counts.floor,
      1,
      "R52 A2-M1: base box-shadow: none !important must STILL kill normal @apply focus-visible:ring-2"
    );
    assert.equal(
      scanUiContent('.btn { @apply outline-none focus-visible:ring-2; @apply focus-visible:shadow-none; }\n', "r52m1f.css").counts.floor,
      1,
      "R52 A2-M1: same-specificity trailing @apply focus-visible:shadow-none must STILL kill focus-visible:ring-2"
    );
    assert.equal(
      scanUiContent('.btn:focus-visible { @apply outline-none ring-2; box-shadow: none; }\n', "r52m1g.css").counts.floor,
      1,
      "R52 A2-M1: trailing box-shadow: none inside :focus-visible must STILL kill @apply ring-2"
    );

    assert.equal(
      scanUiContent('.btn { @apply outline-none focus-visible:ring-2; }\n.btn { box-shadow: none; }\n', "r52m2a.css").counts.floor,
      0,
      "R52 A2-M2: separate base rule .btn { box-shadow: none } must NOT outrank .btn @apply focus-visible:ring-2"
    );
    assert.equal(
      scanUiContent('.btn { @apply outline-none focus-visible:ring-2; }\n#app .btn { box-shadow: none; }\n', "r52m2b.css").counts.floor,
      1,
      "R52 A2-M2: higher-specificity #app .btn { box-shadow: none } must STILL suppress focus-visible:ring-2"
    );
    assert.equal(
      scanUiContent('.btn { @apply outline-none focus-visible:ring-2; }\n.btn { box-shadow: none !important; }\n', "r52m2c.css").counts.floor,
      1,
      "R52 A2-M2: base !important box-shadow: none !important must STILL suppress focus-visible:ring-2"
    );

    assert.equal(
      scanUiContent('.btn:focus-visible { outline-style: solid !important; outline-width: 2px; outline-color: blue; }\n.btn:focus { outline: none; }\n', "r52m3a.css").counts.floor,
      0,
      "R52 A2-M3: outline-style: solid !important overrides .btn:focus { outline: none } even without !important on width/color"
    );
    assert.equal(
      scanUiContent('.btn:focus-visible { outline-style: solid !important; outline-width: 2px; }\n.btn:focus { outline: 0 solid blue; }\n', "r52m3b.css").counts.floor,
      1,
      "R52 A2-M3: normal outline-width: 2px must NOT override .btn:focus { outline: 0 solid blue }"
    );
    assert.equal(
      scanUiContent('.btn:focus-visible { outline-width: 2px !important; outline-style: solid; outline-color: blue; }\n.btn:focus { outline: none; }\n', "r52m3c.css").counts.floor,
      1,
      "R52 A2-M3: normal outline-style: solid must NOT override .btn:focus { outline: none }"
    );
  });

  section("r53", () => {
    // Round 53 regressions (R53-A2-H1 conditional @apply outline variants + R53-A2-M1 has-focus / has-[...] focus replacement):
    assert.equal(
      scanUiContent('.btn { @apply dark:focus:outline-none dark:focus-visible:ring-2; }\n', "r53h1a.css").counts.floor,
      0,
      "R53 A2-H1: matching conditional @apply dark:focus:outline-none dark:focus-visible:ring-2 must pass"
    );
    assert.equal(
      scanUiContent('.btn { @apply dark:focus:outline-none dark:focus-visible:outline-2; }\n', "r53h1b.css").counts.floor,
      0,
      "R53 A2-H1: matching conditional @apply dark:focus:outline-none dark:focus-visible:outline-2 must pass"
    );
    assert.equal(
      scanUiContent('.btn:focus-visible { @apply dark:outline-none dark:ring-2; }\n', "r53h1c.css").counts.floor,
      0,
      "R53 A2-H1: :focus-visible with matching conditional @apply dark:outline-none dark:ring-2 must pass"
    );
    assert.equal(
      scanUiContent('.btn { @apply dark:focus:outline-none dark:focus-visible:ring-2; box-shadow: none !important; }\n', "r53h1d.css").counts.floor,
      1,
      "R53 A2-H1: suppressed conditional @apply ring must still fail"
    );
    assert.equal(
      scanUiContent('.btn { @apply focus:outline-none dark:focus-visible:ring-2; }\n', "r53h1e.css").counts.floor,
      1,
      "R53 A2-H1: unconditional removal with dark-only replacement must fail"
    );
    assert.equal(
      scanUiContent('.btn:focus-visible { @apply outline-none dark:ring-2; }\n', "r53h1f.css").counts.floor,
      1,
      "R53 A2-H1: unconditional @apply outline-none in :focus-visible with dark-only ring must fail"
    );
    assert.equal(
      scanUiContent('.btn:focus-visible { @apply dark:outline-none dark:ring-2; box-shadow: none; }\n', "r53h1g.css").counts.floor,
      1,
      "R53 A2-H1: box-shadow: none after dark:ring-2 in :focus-visible must still fail"
    );
    const r53h1hRes = scanUiContent(
      '.btn { @apply dark:focus:outline-none dark:focus-visible:outline-2; outline-color: transparent !important; }\n',
      "r53h1h.css"
    );
    assert.equal(
      r53h1hRes.counts.floor,
      2,
      "R53 A2-H1: outline-color: transparent !important emits its own Floor finding AND breaks dark:focus-visible:outline-2"
    );
    assert.ok(
      r53h1hRes.active.some((f) => /suppressed/i.test(f.message)),
      "R53 A2-H1: suppressed @apply indicator finding must also fire when outline-color: transparent !important is present"
    );
    assert.equal(
      scanUiContent('.card { @apply has-focus:outline-none has-focus-visible:ring-2; }\n', "r53h1i.css").counts.floor,
      0,
      "R53 A2-H1/M1: CSS @apply has-focus:outline-none has-focus-visible:ring-2 must pass"
    );

    assert.equal(
      scanUiContent('<div className="has-focus:outline-none has-focus-visible:ring-2" />\n', "r53m1a.tsx").counts.floor,
      0,
      "R53 A2-M1: has-focus:outline-none has-focus-visible:ring-2 must pass"
    );
    assert.equal(
      scanUiContent('<div className="has-[:focus]:outline-none has-[:focus-visible]:ring-2" />\n', "r53m1b.tsx").counts.floor,
      0,
      "R53 A2-M1: has-[:focus]:outline-none has-[:focus-visible]:ring-2 must pass"
    );
    assert.equal(
      scanUiContent('<div className="has-[input:focus]:outline-none has-[input:focus-visible]:ring-2" />\n', "r53m1c.tsx").counts.floor,
      0,
      "R53 A2-M1: has-[input:focus]:outline-none has-[input:focus-visible]:ring-2 must pass"
    );
    assert.equal(
      scanUiContent('<div className="has-focus:outline-none focus-within:ring-2" />\n', "r53m1d.tsx").counts.floor,
      0,
      "R53 A2-M1: has-focus:outline-none paired with broader focus-within:ring-2 must pass"
    );
    assert.equal(
      scanUiContent('<div tabIndex={0} className="outline-none has-focus-visible:ring-2" />\n', "r53m1e.tsx").counts.floor,
      1,
      "R53 A2-M1: self outline-none with has-focus-visible:ring-2 must still fail on a focusable element"
    );
    // A native element that cannot take focus is the wrapper of the control that does; its has-focus ring is the indicator.
    assert.equal(
      scanUiContent('<div className="outline-none has-focus-visible:ring-2" />\n', "r53m1e2.tsx").counts.floor,
      0,
      "R53 A2-M1: has-focus-visible:ring-2 on a non-focusable wrapper covers its outline-none"
    );
    assert.equal(
      scanUiContent('<div className="has-[:focus]:outline-none has-[input:focus-visible]:ring-2" />\n', "r53m1f.tsx").counts.floor,
      1,
      "R53 A2-M1: narrower has-[input:focus-visible] must NOT cover broader has-[:focus]"
    );
    assert.equal(
      scanUiContent('<div className="has-focus:outline-none focus-visible:ring-2" />\n', "r53m1g.tsx").counts.floor,
      1,
      "R53 A2-M1: self focus-visible:ring-2 must NOT cover descendant has-focus:outline-none"
    );
    assert.equal(
      scanUiContent('<div className="has-focus:outline-none has-[:focus-visible:hover]:ring-2" />\n', "r53m1h.tsx").counts.floor,
      1,
      "R53 A2-M1: pointer-gated :hover inside has-[...] must NOT cover has-focus"
    );
  });

  section("r54", () => {
    // Round 54 (#4, #5, #9):
    const r54DsProj = join(scratch, "r54-ds-proj");
    mkdirSync(join(r54DsProj, "src/components"), { recursive: true });
    writeFileSync(join(r54DsProj, "src/ds.css"), ".ds-focus:focus-visible { outline: 2px solid #1d4ed8; }\n");
    writeFileSync(join(r54DsProj, "src/components/Btn.css"), ".ds-focus { outline: none; }\n");
    const r54RelDsRes = runHookStdin(
      JSON.stringify({ cwd: r54DsProj, tool_input: { file_path: "src/components/Btn.css" } }),
      { tier: "floor", dsCss: "src/ds.css" }
    );
    assert.deepEqual(r54RelDsRes, {}, "R54 #4: relative --ds-css must resolve against payload.cwd even for nested files");
    const r54MismatchedCwdCli = spawnSync(
      process.execPath,
      [hookSelfPath, "stdin", "--ds-css", "src/ds.css"],
      { cwd: tmpdir(), input: JSON.stringify({ cwd: r54DsProj, tool_input: { file_path: "src/components/Btn.css" } }), encoding: "utf8" }
    );
    assert.equal(r54MismatchedCwdCli.status, 0, "R54 #4: mismatched process.cwd() CLI stdin hook must resolve relative --ds-css via payload.cwd");
    assert.deepEqual(JSON.parse(r54MismatchedCwdCli.stdout), {}, "R54 #4: resolved DS focus rule must leave nested Btn.css clean");
    assert.throws(
      () =>
        runHookStdin(
          JSON.stringify({ cwd: r54DsProj, tool_input: { file_path: join(r54DsProj, "bad.css") } }),
          { tier: "floor", dsCss: "nonexistent-relative.css" }
        ),
      /External DS CSS file not found/,
      "R54 #4: truly missing explicit --ds-css must preserve exit-2 error contract"
    );

    const r54CurProj = join(scratch, "r54-cursor");
    mkdirSync(join(r54CurProj, ".cursor"), { recursive: true });
    writeFileSync(
      join(r54CurProj, ".cursor/hooks.json"),
      JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command", command: "npx -y @cyberskill/dsaf hook stdin" }] }] } })
    );
    installAgentHook({ agent: "cursor", dir: r54CurProj });
    installAgentHook({ agent: "cursor", dir: r54CurProj });
    const r54CurCfg = JSON.parse(readFileSync(join(r54CurProj, ".cursor/hooks.json"), "utf8"));
    assert.equal(r54CurCfg.version, 1, "R54 #5: Cursor hooks.json must include version: 1");
    assert.equal(r54CurCfg.hooks.PostToolUse, undefined, "R54 #5: legacy DSAF PostToolUse must be migrated cleanly");
    assert.equal(r54CurCfg.hooks.postToolUse.length, 1, "R54 #5: Cursor postToolUse install must be idempotent");
    assert.equal(r54CurCfg.hooks.postToolUse[0].matcher, "Write");
    assert.match(r54CurCfg.hooks.postToolUse[0].command, /--format cursor/);
    const r54CurOut = runHookStdin(
      JSON.stringify({ hook_event_name: "postToolUse", workspace_roots: [r54CurProj], tool_input: { file_path: badCss } }),
      { tier: "floor" }
    );
    assert.match(r54CurOut.additional_context || "", /DSAF edit-time Floor check/, "R54 #5: Cursor stdin hook must emit additional_context");
    assert.equal(r54CurOut.hookSpecificOutput, undefined, "R54 #5: Cursor stdin hook must not use hookSpecificOutput");

    assert.equal(
      scanUiContent('<button class="group-focus:outline-none group-focus:ring-2">Go</button>\n', "r54-grp1.html").counts.floor,
      0,
      "R54 #9: group-focus:outline-none paired with group-focus:ring-2 must pass"
    );
    assert.equal(
      scanUiContent('<button class="focus:outline-none group-focus:ring-2">Go</button>\n', "r54-grp1-bad.html").counts.floor,
      1,
      "R106 A3-3: self focus:outline-none cannot be covered solely by ancestor group-focus:ring-2"
    );
    assert.equal(
      scanUiContent('.btn { @apply focus:outline-none peer-focus:outline-2; }\n', "r106-apply-rel.css").counts.floor,
      1,
      "R106 A3-3: @apply peer-focus:outline-2 cannot cover self focus:outline-none"
    );
    assert.equal(
      scanUiContent('<button class="group-focus-visible:outline-none group-focus-visible:ring-2">Go</button>\n', "r54-grp2.html").counts.floor,
      0,
      "R54 #9: group-focus-visible:outline-none paired with group-focus-visible:ring-2 must pass"
    );
    assert.equal(
      scanUiContent('<button class="group-focus/card:outline-none group-focus/card:ring-2 peer-focus/input:outline-none peer-focus/input:ring-2">Go</button>\n', "r54-grp3.html").counts.floor,
      0,
      "R54 #9: named group-focus/card and peer-focus/input pairs must pass"
    );
    assert.equal(
      scanUiContent('<button class="group-focus-within/a:outline-none group-focus-within/b:ring-2">Go</button>\n', "r54-grp4.html").counts.floor,
      1,
      "R54 #9: mismatched group-focus-within/a vs group-focus-within/b must fail"
    );
    assert.equal(
      scanUiContent('<button class="group-focus-within:outline-none focus-visible:ring-2">Go</button>\n', "r54-grp5.html").counts.floor,
      1,
      "R54 #9: group-focus-within:outline-none cannot be covered solely by unscoped focus-visible:ring-2"
    );
    assert.equal(
      scanUiContent('.gbtn { @apply group-focus-visible:outline-none group-focus-visible:ring-2; }\n', "r54-grp6.css").counts.floor,
      0,
      "R54 #9: CSS @apply group-focus-visible pair must pass"
    );
  });

  section("r55", () => {
    // Round 55 (#3 TW v4 group-has/peer-has/in-focus + #7 HTML/TSX comment lexer options + #8 case-insensitivity):
    for (const [label, cls] of [
      ["group-has-[:focus]", "group-has-[:focus]:outline-none group-has-[:focus-visible]:ring-2"],
      ["peer-has-focus", "peer-has-focus:outline-none peer-has-focus-visible:ring-2"],
      ["in-focus-visible", "in-focus-visible:outline-none in-focus-visible:ring-2"],
      ["named group-has+in-focus", "group-has-[:focus]/card:outline-none group-has-[:focus-visible]/card:ring-2 in-focus:outline-none in-focus:ring-2"],
    ]) {
      assert.equal(
        scanUiContent(`<button className="${cls}">Go</button>\n`, "App.tsx").counts.floor,
        0,
        `R55 #3: valid ${label} pair must pass`
      );
    }
    for (const [label, cls] of [
      ["mismatched group-has/a vs /b", "group-has-[:focus]/a:outline-none group-has-[:focus]/b:ring-2"],
      ["in-focus-within covered by self focus-visible", "in-focus-within:outline-none focus-visible:ring-2"],
      ["group-has-[:focus] + extra focus-visible:", "group-has-[:focus]:outline-none group-has-[:focus]:focus-visible:ring-2"],
      ["in-focus-within + extra focus-visible:", "in-focus-within:outline-none in-focus-within:focus-visible:ring-2"],
    ]) {
      assert.equal(
        scanUiContent(`<button className="${cls}">Go</button>\n`, "App.tsx").counts.floor,
        1,
        `R55 #3: invalid ${label} must fail Floor`
      );
    }

    assert.equal(
      scanUiContent('<><p>/* note</p>\n<button className="outline-none">Go</button>\n<p>*/</p></>\n', "App.tsx").counts.floor,
      1,
      "R55 #7: JSX text /* must not hide Floor button finding"
    );
    const r55HtmlBoth = scanUiContent(
      '<!DOCTYPE html>\n<html><body><p>note //</p><div style="width: 100vw; color: #ff00aa">hi</div></body></html>\n',
      "index.html",
      { tier: "all" }
    ).active.map((f) => f.ruleId);
    assert.ok(r55HtmlBoth.includes("dsaf/no-100vw"), "R55 #7: HTML Floor must emit dsaf/no-100vw");
    assert.ok(r55HtmlBoth.includes("dsaf/hardcoded-color"), "R55 #7: HTML Reflex must also emit dsaf/hardcoded-color when prose has //");

    for (const [tok, expRule] of [
      ["w-[100VW]", "dsaf/no-100vw"],
      ["transition-[ALL]", "dsaf/no-transition-all"],
      ["[OUTLINE:none]", "dsaf/no-outline-none-naked"],
      ["p-[13PX]", "dsaf/tailwind-arbitrary"],
      ["bg-[OKLCH(0.6_0.2_250)]", "dsaf/tailwind-arbitrary"],
      ["[Color:#ff0000]", "dsaf/tailwind-arbitrary"],
    ]) {
      const hitRules = scanUiContent(`<button className="${tok}">Go</button>\n`, "App.tsx", { tier: "all" }).active.map((f) => f.ruleId);
      assert.ok(hitRules.includes(expRule), `R55 #8: uppercase/mixed-case ${tok} must emit ${expRule}`);
    }
  });

  section("r56", () => {
    // R56 A2-H4: outline removal + focus:*-transparent / focus:border-none + width-only focus-visible:* must flag Floor
    for (const cls of [
      "outline-none focus:ring-transparent focus-visible:ring-2",
      "outline-none dark:focus:ring-transparent dark:focus-visible:ring-2",
      "outline-none focus:border-none focus-visible:border-2",
      "outline-none focus:border-transparent focus-visible:border-2",
      "focus:outline-transparent focus-visible:outline-2",
      "outline-none focus:inset-ring-transparent focus-visible:inset-ring-2",
    ]) {
      const r56H4 = scanUiContent(`<button className="${cls}">Go</button>\n`, "App.tsx", { tier: "floor" }).active.map((f) => f.ruleId);
      assert.ok(r56H4.includes("dsaf/no-outline-none-naked"), `R56 A2-H4: '${cls}' must emit dsaf/no-outline-none-naked`);
    }
    assert.ok(
      !scanUiContent('<button className="outline-none focus:ring-0 focus-visible:ring-2">Go</button>\n', "App.tsx", { tier: "floor" }).active.some((f) => f.ruleId === "dsaf/no-outline-none-naked"),
      "R56 A2-H4 negative: outline-none focus:ring-0 focus-visible:ring-2 has visible width upgrade and must stay clean",
    );

    // R56 A2-M1: nested ${...} interpolations inside styled/css template literals
    assert.ok(
      scanUiContent("const C = styled.div`color: ${a ? `${x}` : y}; background: #123456;`;\n", "Card.tsx", { tier: "all" }).active.some((f) => f.ruleId === "dsaf/hardcoded-color"),
      "R56 A2-M1 #1: nested backtick inside ${...} must still detect #123456 after closing outer ${...}",
    );
    assert.ok(
      scanUiContent("const S = css`gap: ${`1${x}px`}; width: 100vw;`;\n", "Card.tsx", { tier: "all" }).active.some((f) => f.ruleId === "dsaf/no-100vw"),
      "R56 A2-M1 #2: template interpolation must not break outer css`` scan",
    );
    assert.ok(
      scanUiContent("const U = styled.span`border: ${`${`1px`}`} solid currentColor; color: #ff00aa;`;\n", "Card.tsx", { tier: "all" }).active.some((f) => f.ruleId === "dsaf/hardcoded-color"),
      "R56 A2-M1 #3: deeply nested templates must restore CSS context cleanly",
    );

    // R56 A2-M2: outer var()/env() fallbacks ignored while inner var() inside color-mix stays intact
    for (const [label, cssText, expectFloor] of [
      ["var fallback transparent", ".a:focus { outline: 2px solid var(--ring, transparent); }\n", false],
      ["color-mix var args", ".b:focus { outline: 2px solid color-mix(in srgb, var(--c1) 50%, var(--c2)); }\n", false],
      ["color-mix dynamic calc stop", ".c:focus { outline: 2px solid color-mix(in srgb, red calc(50% - 50%), blue); }\n", false],
      ["color-mix zero alpha + transparent", ".d:focus { outline: 2px solid color-mix(in srgb, red 0%, rgba(0, 0, 0, 0)); }\n", true],
    ]) {
      const hasFloor = scanUiContent(cssText, "styles.css", { tier: "floor" }).active.some((f) => f.ruleId === "dsaf/no-outline-none-naked");
      assert.equal(hasFloor, expectFloor, `R56 A2-M2 (${label}) mismatch`);
    }

    // R56 A2-M3: @supports / @container preludes masked before color/length scan
    assert.ok(
      !scanUiContent("@supports (color: #123456) {\n  .a { color: inherit; }\n}\n@container (min-width: 100vw) {\n  .b { color: inherit; }\n}\n", "styles.css", { tier: "all" }).active.some(
        (f) => f.ruleId === "dsaf/hardcoded-color" || f.ruleId === "dsaf/no-100vw",
      ),
      "R56 A2-M3: @supports/@container query preludes must not emit color or 100vw hits",
    );

    // R56 A2-M4: multiline custom property value in JSX style object
    const r56M4Rules = scanUiContent("export const Vars = () => <div style={{\n  '--brand':\n    '#ff00aa',\n  color: '#00aa11',\n}} />;\n", "App.tsx", { tier: "all" }).active;
    assert.equal(r56M4Rules.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 1, "R56 A2-M4: multiline '--brand' custom prop def must be skipped while real color: '#00aa11' is flagged");

    // R56 A2-M5: tokenized Tailwind arbitrary colors must not trigger dsaf/tailwind-arbitrary
    assert.ok(
      !scanUiContent('<button className="bg-[hsl(var(--primary))] text-[oklch(var(--fg))] border-[color-mix(in_srgb,var(--a),transparent)]">Ok</button>\n', "App.tsx", { tier: "all" }).active.some(
        (f) => f.ruleId === "dsaf/tailwind-arbitrary",
      ),
      "R56 A2-M5: tokenized arbitrary colors must not trigger dsaf/tailwind-arbitrary",
    );

    // R56 A2-L4: runHookStdin with reportUnusedIgnores emits dsaf/unused-ignore
    const r56L4File = join(scratch, "r56-l4-unused.tsx");
    writeFileSync(r56L4File, "/* dsaf-ignore dsaf/no-100vw -- stale */\nexport const App = () => <div>ok</div>;\n");
    const r56L4Out = runHookStdin(
      JSON.stringify({ tool_name: "Write", tool_input: { file_path: r56L4File } }),
      { reportUnusedIgnores: true },
    );
    assert.match(JSON.stringify(r56L4Out), /dsaf\/unused-ignore/, "R56 A2-L4: runHookStdin({ reportUnusedIgnores: true }) must surface dsaf/unused-ignore");

    // R56 A4-H1: PascalCase <Link> pushes onto JSX child stack so literal /* inside children does not comment out attributes
    assert.ok(
      scanUiContent('export const Nav = () => <Link href="/x">before /* literal text <span className="transition-all" /></Link>;\n', "Nav.tsx", { tier: "all" }).active.some(
        (f) => f.ruleId === "dsaf/no-transition-all",
      ),
      "R56 A4-H1: PascalCase <Link> children must not let literal /* comment out nested JSX attributes",
    );
  });

  section("r57", () => {
    // R57 (A2-H2 focus/target order, A2-H3 uppercase @apply arbitrary outline regexes, A4-H3 .ts cast):
    {
      for (const badCls of [
        "focus-visible:*:outline-none *:focus-visible:ring-2",
        "*:focus-visible:outline-none focus-visible:*:ring-2",
        "[&>button]:focus-visible:outline-none focus-visible:[&>button]:ring-2",
      ]) {
        const res = scanUiContent(`<div className="${badCls}">x</div>\n`, "BadOrder.tsx", { tier: "floor" });
        assert.ok(res.active.some((f) => f.ruleId === "dsaf/no-outline-none-naked"), `R57 A2-H2: mismatched focus/target order '${badCls}' must flag Floor`);
      }
      for (const okCls of [
        "focus-visible:*:outline-none focus-visible:*:ring-2",
        "*:outline-none *:focus-visible:ring-2",
      ]) {
        const res = scanUiContent(`<div className="${okCls}">x</div>\n`, "OkOrder.tsx", { tier: "floor" });
        assert.equal(res.active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").length, 0, `R57 A2-H2: matching focus/target order '${okCls}' must pass`);
      }
      const upperKill = scanUiContent(".btn:focus-visible { outline: none; @apply focus-visible:outline-2 focus-visible:[OUTLINE-STYLE:none]; }\n", "upperKill.css", { tier: "floor" });
      assert.ok(upperKill.active.some((f) => f.ruleId === "dsaf/no-outline-none-naked"), "R57 A2-H3: uppercase [OUTLINE-STYLE:none] must still trigger");
      const upperVis = scanUiContent(".btn:focus-visible { outline: none; @apply focus-visible:[OUTLINE:2px_solid_blue]; }\n", "upperVis.css", { tier: "floor" });
      assert.equal(upperVis.active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").length, 0, "R57 A2-H3: uppercase [OUTLINE:2px_solid_blue] must satisfy visible focus");
      // A focus rule may draw its indicator on its own nested ::after/::before; a pseudo-element without one, or a non-focus rule, still fails.
      const pseudoOutline = (css) => scanUiContent(css, "pseudo.scss", { tier: "floor" }).active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").map((f) => f.line);
      assert.deepEqual(pseudoOutline('.b {\n  &:focus-visible {\n    outline: none;\n    &::after { content: ""; position: absolute; inset: -4px; border: 3px solid var(--f); }\n  }\n}\n'), []);
      assert.deepEqual(pseudoOutline('.b {\n  &:focus-visible {\n    outline: none;\n    &::after { content: ""; position: absolute; inset: -4px; background: var(--f); }\n  }\n}\n'), [3]);
      assert.deepEqual(pseudoOutline('.b {\n  outline: none;\n  &::after { content: ""; border: 1px solid red; }\n}\n'), [2]);
      assert.match(
        scanUiContent("export const C = ({ draw }) => <canvas onClick={draw} />;\n", "Paint.tsx", { tier: "floor" }).active.find((f) => f.ruleId === "dsaf/a11y-click-events-have-key-events")?.message || "",
        /drawing surface cannot become a `<button>`/,
        "a clickable <canvas> gets keyboard advice that fits a drawing surface"
      );
      assert.match(
        scanUiContent("export const I = ({ pick }) => <li onClick={pick}>Pick</li>;\n", "Item.tsx", { tier: "floor" }).active.find((f) => f.ruleId === "dsaf/a11y-click-events-have-key-events")?.message || "",
        /put a native `<button>` or `<a>` inside it/,
        "a clickable <li> (a container element) gets put-a-button-inside advice"
      );
      const tsCast = scanUiContent('export const f = (x: unknown) => { const el = <HTMLElement>x; return "outline: none"; };\n', "Helper.ts", { tier: "all" });
      assert.equal(tsCast.active.length, 0, "R57 A4-H3: .ts angle-bracket type assertion must not corrupt JSX scanner");
    }
  });

  section("r58", () => {
    // R58: multi-token TW arbitrary colors, zero calc/min/max/clamp lengths, border shorthand <line-style>,
    // logical border-inline/block, & inside attr strings, Less @var, opacity cascade, and dsCssBaseDir
    {
      const twMulti = scanUiContent(
        '<div className="shadow-[0_2px_8px_#123456] border-[2px_solid_#ef4444] bg-[linear-gradient(90deg,#1d4ed8,#dc2626)]" />\n',
        "Tw.tsx",
        { tier: "reflex" },
      );
      assert.equal(twMulti.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length, 3, "R58 #6: multi-token TW arbitrary colors must emit 3 tailwind-arbitrary findings");
      assert.equal(twMulti.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 0, "R58 #6: multi-token TW arbitrary colors must not double-count as hardcoded-color");

      // A px font size is an arbitrary type-scale value since 2026.12.6 (dsaf/tailwind-arbitrary); a var() length is not.
      const twFont = scanUiContent('<p className="text-[14px] text-[length:var(--fs)] text-(--fs) text-sm" />\n', "TwFont.tsx", { tier: "reflex" });
      assert.deepEqual(twFont.active.map((f) => f.ruleId), ["dsaf/tailwind-arbitrary"], "text-[14px] is reported once; var() and theme font sizes stay clean");
      const twClean = scanUiContent(
        '<div className="text-[length:var(--fs)] bg-[url(\'#grad\')] border-[2px_solid_var(--b)] bg-[light-dark(var(--a),var(--b))]" />\n',
        "TwClean.tsx",
        { tier: "reflex" },
      );
      assert.equal(twClean.active.length, 0, "R58 #6: non-color / url() / var()-only TW arbitrary utilities must stay clean");

      const twApply = scanUiContent(".card { @apply shadow-[0_2px_8px_#123456]; }\n", "tw.css", { tier: "reflex" });
      assert.equal(twApply.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length, 1, "R58 #6: @apply multi-token TW arbitrary shadow color must flag tailwind-arbitrary");
      assert.equal(twApply.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 0, "R58 #6: @apply multi-token TW arbitrary shadow color must not emit hardcoded-color");

      for (const [label, cssText] of [
        ["outline-width calc(0px)", ".b:focus-visible { outline-width: calc(0px); }\n"],
        ["outline calc(0px) solid", ".b:focus-visible { outline: calc(0px) solid #1d4ed8; }\n"],
        ["border-width calc(0px)", ".b:focus-visible { outline: none; border-width: calc(0px); border-style: solid; }\n"],
        ["border calc(0px) solid", ".b:focus-visible { outline: none; border: calc(0px) solid red; }\n"],
      ]) {
        assert.equal(scanUiContent(cssText, "CalcZero.css", { tier: "floor" }).counts.floor, 1, `R58 #7: zero math length '${label}' must flag Floor`);
      }
      for (const [label, cssText] of [
        ["outline calc(2px)", ".b:focus-visible { outline: calc(2px) solid #1d4ed8; }\n"],
        ["outline calc(var(--w))", ".b:focus-visible { outline: calc(var(--w)) solid #1d4ed8; }\n"],
      ]) {
        assert.equal(scanUiContent(cssText, "CalcOk.css", { tier: "floor" }).counts.floor, 0, `R58 #7: non-zero/dynamic math length '${label}' must pass`);
      }

      for (const badBtn of [
        '<button className="outline-none focus-visible:[border:2px_#1d4ed8]">x</button>\n',
        '<button className="outline-none focus-visible:border-[2px_#1d4ed8]">x</button>\n',
      ]) {
        assert.equal(scanUiContent(badBtn, "BorderStyle.tsx", { tier: "floor" }).counts.floor, 1, `R58 #8: border shorthand lacking <line-style> '${badBtn.trim()}' must flag Floor`);
      }
      for (const okBtn of [
        '<button className="outline-none focus-visible:border-2 focus-visible:border-blue-600">x</button>\n',
        '<button className="outline-none focus-visible:border-[2px]">x</button>\n',
      ]) {
        assert.equal(scanUiContent(okBtn, "BorderPreflight.tsx", { tier: "floor" }).counts.floor, 0, `R58 #8: valid Tailwind border utility '${okBtn.trim()}' must pass`);
      }

      assert.equal(scanUiContent(".btn:focus { outline: none; border-inline: 2px solid #1d4ed8; }\n", "Logical.css", { tier: "floor" }).active.length, 0, "R58 #9: border-inline shorthand must satisfy focus");
      assert.equal(scanUiContent(".btn:focus { outline: none; border-block: 2px solid #1d4ed8; }\n", "Logical.css", { tier: "floor" }).active.length, 0, "R58 #9: border-block shorthand must satisfy focus");
      assert.equal(scanUiContent('<button className="outline-none focus-visible:[border-inline:2px_solid_blue]">x</button>\n', "Logical.tsx", { tier: "floor" }).active.length, 0, "R58 #9: Tailwind [border-inline:...] must satisfy focus");

      assert.equal(
        scanUiContent('.card { &[data-mode="a&b"]:focus { outline: none; } }\n.card[data-mode="a&b"]:focus-visible { outline: 2px solid #1d4ed8; }\n', "NestAmp.css", { tier: "floor" }).active.length,
        0,
        "R58 #10: & inside quoted attribute selector must not be expanded during CSS nesting resolution",
      );

      assert.equal(
        scanUiContent('<style lang="less">.a:focus { @padding: 13px; @width: 100vw; @outline: none; @transition: all 0.2s; @opacity: 0; }</style>\n', "Less.vue", { tier: "all" }).active.length,
        0,
        "R58 #11: Less @variable definitions must not trigger Floor or Reflex rules",
      );

      assert.equal(scanUiContent(".reveal { opacity: 0; opacity: 1; }\n", "RevealOk.css", { tier: "floor" }).active.length, 0, "R58 #12: later opacity: 1 must override earlier opacity: 0");
      assert.ok(
        scanUiContent(".reveal { opacity: 0 !important; opacity: 1; }\n", "RevealImp.css", { tier: "floor" }).active.some((f) => f.ruleId === "dsaf/no-hidden-at-rest"),
        "R58 #12: opacity: 0 !important must still trigger dsaf/no-hidden-at-rest despite later opacity: 1",
      );

      const r58Repo = join(scratch, "r58-basedir-repo");
      mkdirSync(join(r58Repo, "styles"), { recursive: true });
      mkdirSync(join(r58Repo, "apps/web"), { recursive: true });
      writeFileSync(join(r58Repo, "styles/custom-focus.css"), ".btn:focus-visible { outline: 2px solid #1d4ed8; }\n");
      writeFileSync(join(r58Repo, "apps/web/app.css"), ".btn { outline: none; }\n");
      assert.throws(
        () => checkTarget(join(r58Repo, "apps/web"), { tier: "floor", dsCss: ["styles/custom-focus.css"] }),
        /External DS CSS file not found/,
        "R58 #18: without dsCssBaseDir, scoped checkTarget must not find repo-root-relative dsCss",
      );
      const r58BaseRes = checkTarget(join(r58Repo, "apps/web"), {
        tier: "floor",
        dsCss: ["styles/custom-focus.css"],
        dsCssBaseDir: r58Repo,
      });
      assert.equal(r58BaseRes.counts.floor, 0, "R58 #18: checkTarget dsCssBaseDir must resolve repo-root-relative dsCss for scoped targets");
    }
  });

  section("r59", () => {
    // R59 #7: partial-var color-mix/light-dark with hardcoded component must flag; purely tokenized must pass
    {
      const cssMixBad = ':root { --a: #1d4ed8; }\n.x { color: color-mix(in srgb, var(--a) 50%, oklch(0.6 0.2 30)); }\n';
      const tsxMixBad = '<div className="text-[color-mix(in_srgb,var(--a),oklch(0.6_0.2_30))]" />\n';
      const cssMixOk = ':root { --a: #1d4ed8; }\n.x { color: color-mix(in srgb, var(--a), transparent); border-color: color-mix(in srgb, var(--a, rgb(1, 2, 3)), transparent); }\n';
      const tsxMixOk = '<div className="border-[color-mix(in_srgb,var(--a),transparent)] bg-[light-dark(var(--a),var(--b))]" />\n';
      assert.equal(
        scanUiContent(cssMixBad, "MixBad.css", { tier: "all" }).active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length,
        1,
        "R59 #7: CSS color-mix with var(--a) + oklch(...) must emit dsaf/hardcoded-color",
      );
      const tsxBadRes = scanUiContent(tsxMixBad, "MixBad.tsx", { tier: "all" }).active;
      assert.equal(tsxBadRes.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length, 1, "R59 #7: TW color-mix with var(--a) + oklch(...) must emit dsaf/tailwind-arbitrary");
      assert.equal(tsxBadRes.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 0, "R59 #7: TW color-mix must not double-count as hardcoded-color");
      assert.equal(scanUiContent(cssMixOk, "MixOk.css", { tier: "all" }).active.length, 0, "R59 #7: CSS color-mix with var(--a) + transparent/fallback must stay clean");
      assert.equal(scanUiContent(tsxMixOk, "MixOk.tsx", { tier: "all" }).active.length, 0, "R59 #7: TW color-mix/light-dark with only var()/keywords must stay clean");

      // R60 (#1 composed styled template outline, #3 <style jsx>, #5 ternary outlineWidth, #6 cross-prop focus kill, #7 unwrapped arrow style values, #9 CSS --icon-hint: <svg>, #10 var-alpha):
      for (const [label, code] of [
        ["styled static interp", 'const Btn = styled.button`&:focus-visible { outline: ${"none"}; }`;\n'],
        ["styled conditional interp", 'const Box = styled.div`outline: ${(p) => (p.isFocused ? "none" : "2px solid blue")};`;\n'],
        ["styled outlineWidth interp", 'const Btn2 = styled.button`&:focus-visible { outline-style: solid; outline-width: ${p => 0}; }`;\n'],
      ]) {
        assert.ok(
          scanUiContent(code, "R60One.tsx", { tier: "floor" }).active.some((f) => f.ruleId === "dsaf/no-outline-none-naked"),
          `R60 #1: ${label} must emit dsaf/no-outline-none-naked`
        );
      }

      const r60StyleJsxRes = scanUiContent(
        [
          "export function Hero() {",
          "  return (",
          "    <div>",
          "      <style jsx>{`",
          "        /* .dead { transition: all 200ms; outline: none; color: var(--brand) !important; } */",
          "        /* dsaf-ignore dsaf/important-override -- intentional styled-jsx override */",
          "        .btn { color: var(--brand) !important; }",
          "      `}</style>",
          "    </div>",
          "  );",
          "}",
        ].join("\n") + "\n",
        "Hero.tsx",
        { tier: "all" }
      );
      assert.equal(r60StyleJsxRes.active.length, 0, "R60 #3: <style jsx> comment stripped and dsaf-ignore applied cleanly");
      assert.equal(r60StyleJsxRes.counts.waived, 1, "R60 #3: <style jsx> dsaf-ignore must record 1 waived finding");

      assert.equal(
        scanUiContent(
          'export const OkBtn = ({ isFocused }: any) => <button style={{ outlineStyle: "solid", outlineWidth: isFocused ? 2 : 0 }}>Ok</button>;\n',
          "R60FiveOk1.tsx",
          { tier: "floor" }
        ).counts.floor,
        0,
        "R60 #5: JSX style outlineWidth: isFocused ? 2 : 0 with visible outlineStyle must pass Floor"
      );
      assert.equal(
        scanUiContent(
          'const OkStyledBtn = styled.button({ "&:focus-visible": { outlineStyle: "solid", outlineWidth: (p: any) => (p.isFocused ? 2 : 0) } });\n',
          "R60FiveOk2.tsx",
          { tier: "floor" }
        ).counts.floor,
        0,
        "R60 #5: styled.button outlineWidth: (p) => p.isFocused ? 2 : 0 must pass Floor"
      );
      assert.ok(
        scanUiContent(
          'export const BadBtn = ({ isFocused }: any) => <button style={{ outlineStyle: "solid", outlineWidth: isFocused ? 0 : 2 }}>Bad</button>;\n',
          "R60FiveBad.tsx",
          { tier: "floor" }
        ).active.some((f) => f.ruleId === "dsaf/no-outline-none-naked"),
        "R60 #5: JSX style outlineWidth: isFocused ? 0 : 2 must flag Floor"
      );

      for (const [label, code] of [
        ["boxShadow none kill", 'const B1 = styled.button({ "&:focus-visible": { outline: "none", boxShadow: "0 0 0 2px blue" }, "&.plain:focus-visible": { boxShadow: "none" } });\n'],
        ["border transparent kill", 'const B2 = styled.button({ "&:focus-visible": { outline: "none", border: "2px solid blue" }, "&.plain:focus-visible": { borderColor: "transparent" } });\n'],
      ]) {
        assert.ok(
          scanUiContent(code, "R60Six.tsx", { tier: "floor" }).active.some((f) => f.ruleId === "dsaf/no-outline-none-naked"),
          `R60 #6: ${label} across sibling rules must emit dsaf/no-outline-none-naked`
        );
      }

      assert.ok(
        scanUiContent('const D1 = styled.div({ transition: (p: any) => (p.fast ? "all 150ms" : "opacity 150ms") });\n', "R60SevenA.tsx", { tier: "floor" })
          .active.some((f) => f.ruleId === "dsaf/no-transition-all"),
        "R60 #7: arrow expr returning transition-all in styled object must emit Floor"
      );
      assert.ok(
        scanUiContent('const D2 = styled.div({ width: () => { return "100vw"; } });\n', "R60SevenB.tsx", { tier: "floor" })
          .active.some((f) => f.ruleId === "dsaf/no-100vw"),
        "R60 #7: arrow block returning 100vw in styled object must emit Floor"
      );
      assert.ok(
        scanUiContent('const D3 = styled.button({ "&:focus-visible": { outline: ({ theme }: any) => ("none") } });\n', "R60SevenC.tsx", { tier: "floor" })
          .active.some((f) => f.ruleId === "dsaf/no-outline-none-naked"),
        "R60 #7: destructured arrow returning ('none') outline in styled object must emit Floor"
      );

      const r60CssSvgRes = scanUiContent(
        [
          ":root { --icon-hint: <svg>; }",
          "/* .bad { transition: all 200ms; } */",
          "/* dsaf-ignore dsaf/important-override -- intentional modal override */",
          ".btn { color: var(--brand) !important; }",
        ].join("\n") + "\n",
        "r60-nine.css",
        { tier: "all" }
      );
      assert.equal(r60CssSvgRes.active.length, 0, "R60 #9: CSS with --icon-hint: <svg> must strip comments and apply waiver");
      assert.equal(r60CssSvgRes.counts.waived, 1, "R60 #9: CSS waiver after --icon-hint: <svg> must apply");

      const r60AlphaCss = scanUiContent(
        ".a{color:rgba(255,0,170,var(--alpha));}\n.b{color:oklch(0.6 0.2 30 / var(--alpha));}\n",
        "r60-ten.css",
        { tier: "reflex" }
      );
      assert.equal(r60AlphaCss.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 2, "R60 #10: CSS hardcoded color channels with var(--alpha) must emit 2 hardcoded-color findings");
      assert.ok(
        scanUiContent('<div className="bg-[rgba(255,0,170,var(--alpha))]" />\n', "R60TenTw.tsx", { tier: "reflex" })
          .active.some((f) => f.ruleId === "dsaf/tailwind-arbitrary"),
        "R60 #10: TW arbitrary rgba with hardcoded channels + var(--alpha) must flag tailwind-arbitrary"
      );
      assert.equal(
        scanUiContent(".c{color:hsl(var(--primary) / 0.5);}\n", "r60-ten-ok.css", { tier: "reflex" }).active.length,
        0,
        "R60 #10: tokenized hsl(var(--primary) / 0.5) must stay clean"
      );

      // R61 (#3 styled["div"]/styled<T>/keyframes, #4 .ts/.js/.htm, #5 tv(), #6 CSS --var/$var TW clean, #7 <svg>/<foreignObject> TW, #9 calc(2px-2px) box-shadow, #10 computed/template --prop, #12 \n/\t class strings, #13/#17/#24):
      const r61BrkRes = scanUiContent('export const A = styled["div"]`outline: none; width: 100vw; transition: all 0.2s; color: #ff00aa !important;`;\n', "R61A.tsx", { tier: "all" });
      assert.ok(
        r61BrkRes.active.some((f) => f.ruleId === "dsaf/no-outline-none-naked") &&
          r61BrkRes.active.some((f) => f.ruleId === "dsaf/no-100vw") &&
          r61BrkRes.active.some((f) => f.ruleId === "dsaf/no-transition-all") &&
          r61BrkRes.active.some((f) => f.ruleId === "dsaf/hardcoded-color") &&
          r61BrkRes.active.some((f) => f.ruleId === "dsaf/important-override"),
        "R61 #3: styled['div'] must enforce all Floor & Reflex rules"
      );
      const r61GenRes = scanUiContent("export const B = styled<{ $open: boolean }>(Button)`outline: none; width: 100vw;`;\n", "R61B.tsx", { tier: "floor" });
      assert.equal(r61GenRes.counts.floor, 2, "R61 #3: styled<Props>(Button) must emit Floor findings");
      const r61KfRes = scanUiContent("export const K = keyframes`from { outline: none; width: 100vw; background: #ff00aa !important; }`;\n", "R61C.tsx", { tier: "all" });
      assert.ok(
        r61KfRes.active.some((f) => f.ruleId === "dsaf/no-100vw") &&
          !r61KfRes.active.some((f) => f.ruleId === "dsaf/no-outline-none-naked") &&
          r61KfRes.active.some((f) => f.ruleId === "dsaf/hardcoded-color") &&
          r61KfRes.active.some((f) => f.ruleId === "dsaf/important-override"),
        "R61 #3: keyframes`` must enforce 100vw/color/!important while ignoring outline:none"
      );
      const r61KfObjRes = scanUiContent('export const KO = keyframes({ from: { width: "100vw", outline: "none" } });\n', "R61KO.tsx", { tier: "floor" });
      assert.equal(r61KfObjRes.counts.floor, 1, "R61 #3: keyframes({...}) must emit 100vw and skip outline:none");

      assert.equal(
        scanUiContent("export const Card = styled.div`outline: none; width: 100vw; color: #ff00aa !important;`;\n", "styles.ts", { tier: "all" }).active.length,
        4,
        "R61 #4: .ts files must scan CSS-in-JS Floor & Reflex findings"
      );
      assert.equal(
        scanUiContent("<style>.btn:focus { outline: none; color: #ff00aa !important; }</style>\n", "page.htm", { tier: "all" }).active.length,
        3,
        "R61 #4: .htm files must scan style Floor & Reflex findings"
      );

      const r61TvBad = scanUiContent('export const btn = tv({ base: "outline-none transition-all w-[100vw] bg-[#ff00aa] p-[13px]" });\n', "BtnTv.tsx", { tier: "all" });
      assert.equal(r61TvBad.counts.floor, 3, "R61 #5: tv() base must emit all 3 Floor findings");
      assert.equal(r61TvBad.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length, 2, "R61 #5: tv() base must emit 2 tailwind-arbitrary");
      const r61TvOk = scanUiContent('export const ok = tv({ base: "outline-none focus-visible:ring-2", variants: { s: { sm: "text-sm" } }, compoundVariants: [{ s: "sm", class: "px-2" }] });\n', "OkTv.tsx", { tier: "floor" });
      assert.equal(r61TvOk.counts.floor, 0, "R61 #5: tv() base focus-visible:ring-2 with variants stays clean");
      assert.equal(
        scanUiContent('export const comp = tv({ base: "focus-visible:ring-2", compoundVariants: [{ s: "sm", className: "outline-none p-[13px]" }] });\n', "CompTvOk.tsx", { tier: "all" }).active.length,
        1,
        "R61 #5: tv() base focus-visible:ring-2 satisfies compoundVariants outline-none while p-[13px] still flags"
      );
      assert.equal(
        scanUiContent('export const compBad = tv({ base: "px-3", compoundVariants: [{ s: "sm", className: "outline-none p-[13px]" }] });\n', "CompTvBad.tsx", { tier: "all" }).active.length,
        2,
        "R61 #5: tv() compoundVariants className without base focus ring must emit outline-none & p-[13px]"
      );

      assert.equal(scanUiContent(".card { --note: bg-[#ff00aa] p-[13px]; }\n", "cp.css", { tier: "all" }).active.length, 0, "R61 #6: CSS custom prop holding TW class syntax stays clean");
      assert.equal(scanUiContent("$pad: p-[13px];\n", "sp.scss", { tier: "all" }).active.length, 0, "R61 #6: SCSS variable holding TW class syntax stays clean");

      const r61SvgTw = scanUiContent('export const S = () => <svg className="w-[100vw] bg-[#ff00aa] p-[13px]"><foreignObject><div className="bg-[#112233] p-[15px]" /></foreignObject></svg>;\n', "SvgTw.tsx", { tier: "all" });
      assert.equal(r61SvgTw.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length, 4, "R61 #7: <svg> and <foreignObject> TW utilities must all emit tailwind-arbitrary");
      assert.equal(r61SvgTw.active.filter((f) => f.ruleId === "dsaf/no-100vw").length, 1);

      for (const badShadow of [
        ".btn:focus-visible { outline: none; box-shadow: 0 0 0 calc(2px - 2px) #1d4ed8; }\n",
        ".btn:focus-visible { outline: none; box-shadow: 0 0 0 calc(0px) #1d4ed8; }\n",
      ]) {
        assert.equal(scanUiContent(badShadow, "ZeroShadow.css", { tier: "floor" }).counts.floor, 1, "R61 #9: constant zero calc() box-shadow spread must fail Floor");
      }
      assert.equal(scanUiContent(".btn:focus-visible { outline: none; box-shadow: 0 0 0 calc(1px + 1px) #1d4ed8; }\n", "VisShadow.css", { tier: "floor" }).counts.floor, 0);

      assert.equal(
        scanUiContent('export const B = () => <div style={{ ["--tok" as string]: "#112233", [`--tok2`]: "#445566", color: "var(--tok)" }} />;\n', "CompKey.tsx", { tier: "all" }).active.length,
        0,
        "R61 #10: TSX computed/template CSS custom-property keys must be blanked cleanly"
      );

      const r61EscRes = scanUiContent('export const L = () => <button aria-label="Test" className={"outline-none\\ntransition-all\\tw-[100vw]\\tbg-[#ff00aa]"} />;\n', "EscWs.tsx", { tier: "all" });
      assert.equal(r61EscRes.counts.floor, 3, "R61 #12: escaped \\n/\\t inside className must emit 3 Floor findings");
      assert.equal(r61EscRes.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length, 1, "R61 #12: escaped \\n/\\t inside className must emit tailwind-arbitrary");

      assert.equal(scanUiContent(".a { color: rgb(from #ff00aa r g b / 0.5); }\n", "rel.css", { tier: "reflex" }).active.length, 1, "R61 #13: rgb(from #hex) must not double-count");
      assert.equal(
        scanUiContent('<div className="inset-shadow-[#ff00aa] text-shadow-[#00ff00]" />\n', "shad.tsx", { tier: "reflex" }).active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length,
        2,
        "R61 #17: inset-shadow/text-shadow arbitrary colors must emit 2 tailwind-arbitrary"
      );
      assert.equal(
        scanUiContent(".c { color: light-dark(var(--light, rgb(255, 255, 255)), var(--dark, rgb(0, 0, 0))); }\n", "ld.css", { tier: "reflex" }).active.length,
        0,
        "R61 #24: light-dark with only var() fallbacks must stay clean"
      );

      // R62 #1 (template/string style={} & css={} & css="..."), #2 (composed CSS-in-JS focus safety), #3 (directional/logical border conditional falsy), #4 (styled`` @apply):
      const r62StyleTplRes = scanUiContent(
        '<button style={`outline: none; width: 100vw; transition: all 200ms; color: #ff00aa !important;`}>Go</button>\n',
        "R62StyleTpl.svelte",
        { tier: "all" }
      );
      assert.deepEqual(
        r62StyleTplRes.active.map((f) => f.ruleId).sort(),
        ["dsaf/hardcoded-color", "dsaf/important-override", "dsaf/no-100vw", "dsaf/no-outline-none-naked", "dsaf/no-transition-all"],
        "R62 #1: Svelte style={`...`} must trigger all Floor + Reflex rules"
      );
      const r62StyleStrRes = scanUiContent('<button style={"outline: none; width: 100vw;"}>Go</button>\n', "R62StyleStr.svelte", { tier: "floor" });
      assert.equal(r62StyleStrRes.counts.floor, 2, "R62 #1: style={'...'} string must trigger Floor");
      assert.equal(
        scanUiContent('<div tabIndex={0} css={`outline: none; width: 100vw; transition: all 200ms;`} />\n', "R62CssTpl.tsx", { tier: "floor" }).counts.floor,
        3,
        "R62 #1: css={`...`} template must trigger all 3 Floor rules"
      );
      const r62CssStrRes = scanUiContent('<div tabIndex={0} css="outline: none; color: #ff00aa !important;" />\n', "R62CssStr.tsx", { tier: "all" });
      assert.equal(r62CssStrRes.counts.floor, 1);
      assert.equal(r62CssStrRes.counts.reflex, 2);
      const r62CssApplyRes = scanUiContent('<div tabIndex={0} css={`@apply bg-[#ff00aa] p-[13px] outline-none;`} />\n', "R62CssApply.tsx", { tier: "all" });
      assert.equal(r62CssApplyRes.counts.floor, 1, "R62 #1: css={`@apply outline-none`} must emit 1 Floor");
      assert.equal(r62CssApplyRes.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length, 2, "R62 #1: css={`@apply`} must emit 2 tailwind-arbitrary");
      assert.equal(r62CssApplyRes.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 0, "R62 #1: TW arb color in css={`@apply`} must not double-count as hardcoded-color");
      assert.equal(
        scanUiContent('<div css=":root { --a: #ff00aa; } #hero { color: var(--fg); }" />\n', "R62CssClean.tsx", { tier: "all" }).active.length,
        0,
        "R62 #1: css='...' :root/--var/#hero must stay clean"
      );
      assert.equal(
        scanUiContent('<div css={`--a: #ff00aa; --b: ${c || "#112233"}; @theme { --c: #223344; } #hero { color: var(--a); }`} />\n', "R62CssTplClean.tsx", { tier: "all" }).active.length,
        0,
        "R62 #1: css={`...`} custom props/@theme/#hero must stay clean"
      );
      assert.equal(
        scanUiContent('<div css={`.btn { --local: #334455; color: var(--local); } @property --p { syntax: "<color>"; initial-value: #223344; }`} />\n', "R62CssPropRuleClean.tsx", { tier: "all" }).active.length,
        0,
        "R62 #1: css={`...`} rule-scoped custom prop and @property must stay clean"
      );
      assert.equal(
        scanUiContent('<div css={`.btn { color: #112233; }`} />\n', "R62CssRuleColor.tsx", { tier: "reflex" }).active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length,
        1,
        "R62 #1: css={`...`} hardcoded rule color must still flag"
      );
      assert.equal(
        scanUiContent('export const A = ({ c }: any) => <div css={`color: ${c || "#112233"};`} />;\n', "R62CssExprHex.tsx", { tier: "reflex" }).active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length,
        1,
        "R62 #1: interpolation fallback hex on color property in css={`...`} must still flag"
      );
      assert.equal(
        scanUiContent('export const S = () => <button aria-label="Test" style={{ outline: "none" }} />;\n', "R62NoDupStyle.tsx", { tier: "floor" }).counts.floor,
        1,
        "R62 #1: plain style={{ outline: 'none' }} must still report exactly once"
      );

      for (const safeSnippet of [
        'const B1 = styled.button([{ outline: "none" }, { "&:focus-visible": { outline: "2px solid var(--focus)" } }]);\n',
        'const B2 = styled.button({ outline: "none" }, { "&:focus-visible": { outline: "2px solid var(--focus)" } });\n',
        'const B3 = css([{ outline: "none" }, { "&:focus-visible": { outline: "2px solid var(--focus)" } }]);\n',
        'export const B4 = () => <div tabIndex={0} sx={[{ outline: "none" }, { "&:focus-visible": { outline: "2px solid var(--focus)" } }]} />;\n',
        'const B5 = styled.button([{ outline: "none" }, css`&:focus-visible { outline: 2px solid var(--focus); }`]);\n',
      ]) {
        assert.equal(scanUiContent(safeSnippet, "R62SafeComp.tsx", { tier: "floor" }).counts.floor, 0, `R62 #2: safe composed style must pass: ${safeSnippet}`);
      }
      for (const unsafeSnippet of [
        'const U1 = (ok: boolean) => styled.button([{ outline: "none" }, ok && { "&:focus-visible": { outline: "2px solid var(--focus)" } }]);\n',
        'const U2 = (ok: boolean) => styled.button(ok ? { outline: "none" } : { "&:focus-visible": { outline: "2px solid var(--focus)" } });\n',
        'const U3 = styled.button([{ "&:focus-visible": { outline: "2px solid var(--focus)" } }, { "&:focus": { outline: "none" } }]);\n',
      ]) {
        assert.equal(scanUiContent(unsafeSnippet, "R62UnsafeComp.tsx", { tier: "floor" }).counts.floor, 1, `R62 #2: unsafe/ordered composed style must fail: ${unsafeSnippet}`);
      }

      for (const badBorder of [
        'const C1 = (ok: boolean) => styled.button({ outline: "none", "&:focus-visible": { borderBottom: ok && "2px solid var(--focus)" } });\n',
        'const C2 = (ok: boolean) => styled.button({ outline: "none", "&:focus-visible": { borderInlineStart: ok && "2px solid var(--focus)" } });\n',
        'const C3 = (ok: boolean) => styled.button({ outline: "none", "&:focus-visible": { borderTopStyle: ok && "solid" } });\n',
        'const C4 = (ok: boolean) => styled.button({ outline: "none", "&:focus-visible": { borderTopStyle: ok ? "solid" : "none", borderTopWidth: "2px", borderTopColor: "var(--focus)" } });\n',
      ]) {
        assert.equal(scanUiContent(badBorder, "R62BadBorder.tsx", { tier: "floor" }).counts.floor, 1, `R62 #3: conditional falsy directional/logical border must fail: ${badBorder}`);
      }
      for (const okBorder of [
        'const O1 = styled.button({ outline: "none", "&:focus-visible": { borderBottom: "2px solid var(--focus)" } });\n',
        'const O2 = (ok: boolean) => styled.button({ outline: "none", "&:focus-visible": { borderBottomWidth: ok ? "2px" : "3px", borderBottomStyle: "solid", borderBottomColor: "var(--focus)" } });\n',
      ]) {
        assert.equal(scanUiContent(okBorder, "R62OkBorder.tsx", { tier: "floor" }).counts.floor, 0, `R62 #3: valid directional border must pass: ${okBorder}`);
      }

      const r62StyledApply = scanUiContent("export const C = styled.div`@apply outline-none bg-[#ff00aa] p-[13px];`;\n", "R62StyledApply.tsx", { tier: "all" });
      assert.equal(r62StyledApply.counts.floor, 1, "R62 #4: styled.div`` @apply outline-none must emit 1 Floor");
      assert.equal(r62StyledApply.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length, 2, "R62 #4: styled.div`` @apply must emit 2 tailwind-arbitrary");
      assert.equal(r62StyledApply.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 0, "R62 #4: TW arb color in styled.div`` must not double-count as hardcoded-color");
      assert.equal(
        scanUiContent("export const D = styled.div`/* @apply bg-[#ff00aa]; */ color: var(--fg);`;\n", "R62StyledCmtApply.tsx", { tier: "all" }).active.length,
        0,
        "R62 #4: commented @apply inside styled.div`` must stay ignored"
      );

      // R63 #1 (cva compoundVariants discriminators), #2 (TS generic helpers), #4 (uppercase HTML CLASS=), #6 (Svelte falsy directive):
      assert.equal(
        scanUiContent(
          'const b = cva("px-2", { compoundVariants: [{ mode: "outline-none", size: "w-[100vw]", motion: "transition-all", tone: "bg-[#ff00aa]", class: "px-2" }] });\n',
          "R63CvaCompoundOk.tsx",
          { tier: "all" }
        ).active.length,
        0,
        "R63 #1: cva compoundVariants discriminators must not be scanned as Tailwind classes"
      );
      const r63CvaCompBad = scanUiContent(
        'const b = cva("px-2", { compoundVariants: [{ mode: "a", class: "outline-none bg-[#ff00aa]" }] });\n',
        "R63CvaCompoundBad.tsx",
        { tier: "all" }
      );
      assert.equal(r63CvaCompBad.counts.floor, 1, "R63 #1: cva compoundVariants.class outline-none must still fail Floor");
      assert.equal(r63CvaCompBad.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length, 1);

      for (const [label, snippet, expFloor] of [
        ["cva<Props>", 'const a = cva<Props>("outline-none transition-all w-[100vw] bg-[#ff00aa]");\n', 3],
        ["tv<Props>", 'const a = tv<Props>({ base: "outline-none bg-[#ff00aa]" });\n', 1],
        ["cn<string>", 'const a = cn<string>("outline-none bg-[#ff00aa]");\n', 1],
        ["JSX cn<string>", 'export const E = () => <div tabIndex={0} className={cn<string>("outline-none bg-[#ff00aa]")} />;\n', 1],
      ]) {
        const gRes = scanUiContent(snippet, "R63Gen.tsx", { tier: "all" });
        assert.equal(gRes.counts.floor, expFloor, `R63 #2 (${label}): generic TW helper must catch Floor violations`);
        assert.equal(gRes.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length, 1, `R63 #2 (${label}): must catch tailwind-arbitrary`);
      }

      const r63UpperHtml = scanUiContent(
        '<button CLASS="outline-none transition-all w-[100vw] bg-[#ff00aa]">Go</button>\n',
        "R63Upper.html",
        { tier: "all" }
      );
      assert.equal(r63UpperHtml.counts.floor, 3, "R63 #4: uppercase HTML CLASS= must report 3 Floor violations");
      assert.equal(r63UpperHtml.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length, 1);

      assert.equal(
        scanUiContent('<div class:bg-[#ff00aa]={false} class:w-[100vw]={0 && ok} />\n', "R63FalsyDir.svelte", { tier: "all" }).active.length,
        0,
        "R63 #6: statically falsy Svelte class directives must not trigger Reflex or Floor"
      );
      assert.equal(
        scanUiContent('<div class:bg-[#ff00aa]={active} />\n', "R63LiveDir.svelte", { tier: "all" }).counts.reflex,
        1,
        "R63 #6: dynamic Svelte class directive must still trigger Reflex"
      );

      // R64 #3 (static computed CSS-in-JS keys) & #4 (non-call css/keyframes declarations):
      assert.equal(
        scanUiContent(
          'const ok = css({ outline: "none", ["&:focus-visible"]: { outline: "2px solid var(--ring)" } });\n',
          "R64CompFocus.ts",
          { tier: "all" }
        ).active.length,
        0,
        "R64 #3: static computed &:focus-visible key in css() must suppress outline-none"
      );
      assert.equal(
        scanUiContent(
          'const b1 = css({ ["outline"]: "none", ["width" as const]: "100vw", [`transition`]: "all 200ms" });\n',
          "R64CompCss.ts",
          { tier: "all" }
        ).counts.floor,
        3,
        "R64 #3: static computed floor keys inside css() must emit 3 Floor findings"
      );
      assert.equal(
        scanUiContent(
          'export const E = () => <div style={{ ["outline"]: "none", [("width")]: "100vw", [`transition`]: "all 200ms" }} />;\n',
          "R64CompJsx.tsx",
          { tier: "all" }
        ).counts.floor,
        3,
        "R64 #3: static computed floor keys inside style={{...}} must emit 3 Floor findings"
      );
      assert.equal(
        scanUiContent(
          [
            'const api = { css(opts = { outline: "none", color: "#ff00aa !important" }) { return opts; } };',
            'function* css(opts = { outline: "none", color: "#ff00aa !important" }) { yield opts; }',
            'function keyframes(opts = { outline: "none", color: "#ff00aa !important" }) { return opts; }',
            'class B { css(opts = { outline: "none", color: "#ff00aa !important" }): VeryLongReturnTypeNameHereExceeding64CharactersEasilyForTest { return opts as any; } }',
            'interface I { css(opts: { color: "#ff00aa !important" }): void; }',
          ].join("\n") + "\n",
          "R64NonCalls.ts",
          { tier: "all" }
        ).active.length,
        0,
        "R64 #4: non-call css/keyframes declarations and interface signatures must stay clean"
      );
      const r64Ternary = scanUiContent(
        'const v = isDark ? css({ outline: "none", color: "#ff00aa !important" }) : null;\n',
        "R64Ternary.ts",
        { tier: "all" }
      );
      assert.equal(r64Ternary.counts.floor, 1, "R64 #4: real ternary css() call must still fire Floor");
      assert.equal(r64Ternary.counts.reflex, 2, "R64 #4: real ternary css() call must still fire Reflex color + !important");
      const r64StyleJsx = scanUiContent(
        "export const S = () => <style jsx>{`a { content: \"${x ? 'a\"' : 'b'}\"; color: #ff00aa !important; }`}</style>;\n",
        "R64StyleJsx.tsx",
        { tier: "all" }
      );
      assert.deepEqual(
        r64StyleJsx.active.map((f) => f.ruleId).sort(),
        ["dsaf/hardcoded-color", "dsaf/important-override"],
        "R64 #10: <style jsx> with escaped quote in template CSS string must still catch color and !important"
      );
      // Round 65 (#3 conditional CSS-in-JS focus branches, #4 @supports vs @container/@include, #6 computed static keys, #7 non-call helper decls)
      const r65CondFocus = scanUiContent(
        'const Box = styled.div({ "&:focus": cond ? { outline: "none" } : { outline: "none", boxShadow: "0 0 0 2px var(--ring)" } });\n',
        "R65CondFocus.tsx",
        { tier: "all" }
      );
      assert.ok(
        r65CondFocus.active.some((f) => f.ruleId === "dsaf/no-outline-none-naked"),
        "R65 #3: conditional CSS-in-JS focus branch omitting fallback must fail Floor"
      );
      const r65CondClean = scanUiContent(
        'const Ok = styled.div({ "&:focus": cond ? { outline: "2px solid var(--ring)" } : { outline: "none", boxShadow: "0 0 0 2px var(--ring)" } });\n',
        "R65CondClean.tsx",
        { tier: "all" }
      );
      assert.equal(
        r65CondClean.active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").length,
        0,
        "R65 #3: valid conditional focus branches must stay clean"
      );
      assert.equal(
        scanUiContent("@supports (color: #ff00aa) { .a { color: var(--fg); } }\n", "r65Supports.css", { tier: "all" }).active.length,
        0,
        "R65 #4: @supports prelude color syntax check must stay clean"
      );
      assert.equal(
        scanUiContent("@container style(color: #ff00aa) { .a { color: var(--fg); } }\n", "r65Container.css", { tier: "all" })
          .active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length,
        1,
        "R65 #4: @container style() hardcoded color must be flagged"
      );
      assert.equal(
        scanUiContent("@include chip(#ff00aa) { color: var(--fg); }\n", "r65Include.scss", { tier: "all" })
          .active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length,
        1,
        "R65 #4: @include block with hardcoded color arg must be flagged"
      );
      assert.equal(
        scanUiContent(
          'const b = tv({ base: "px-2", [("defaultVariants") as const]: { tone: "bg-[#ff00aa]" }, variants: { t: { a: "px-2" } } });\n',
          "R65CvaClean.tsx",
          { tier: "all" }
        ).active.length,
        0,
        "R65 #6: tv computed static ['defaultVariants'] as const must be skipped"
      );
      assert.equal(
        scanUiContent(
          'const b = cva("px-2", { compoundVariants: [{ tone: "a", [("className") as const]: "bg-[#ff00aa]" }] });\n',
          "R65CvaBad.tsx",
          { tier: "all" }
        ).active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length,
        1,
        "R65 #6: cva computed static ['className'] as const in compoundVariants must be scanned"
      );
      assert.equal(
        scanUiContent(
          '<div class:p-[13px]={false && cond || active}>bad</div>\n',
          "R65SvelteOr.svelte",
          { tier: "all" }
        ).active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length,
        1,
        "R65 #5 parity: false && cond || active must not be suppressed as statically falsy"
      );
      assert.equal(
        scanUiContent(
          [
            "interface API { cva(x: string): string; tv(cfg: { base: string }): string; }",
            "class Factory { *cn(a: string): Generator<string> { yield a; } async clsx(b: string): Promise<string> { return b; } }",
            "function* twMerge(base: string) { yield base; }",
          ].join("\n"),
          "R65Decls.ts",
          { tier: "all" }
        ).active.length,
        0,
        "R65 #7: non-call helper declarations and TS interface signatures must stay clean"
      );

      // Round 66 (#1/#2/#3 balanced url() Floor/Reflex/TW, #5 [text-shadow:...], #6 clsx falsy, #8 Svelte shorthand |important, #10 SKIP dirs)
      assert.equal(
        scanUiContent(
          ".a { background: url(/img?transition:all); }\n.b { background: url(/img?width:100vw); }\n.c { background: url(/img?outline:none); }\n",
          "r66UrlFloor.css",
          { tier: "floor" }
        ).active.length,
        0,
        "R66 #1: unquoted url() containing Floor tokens must stay clean"
      );
      assert.equal(
        scanUiContent(".a { background: url(/img?c=rgb(1,2,3)&fb=#ff00aa); }\n", "r66UrlNested.css", { tier: "all" }).active.length,
        0,
        "R66 #2: unquoted url() with nested parens must mask full url"
      );
      assert.equal(
        scanUiContent('export const A = () => <div className="bg-[url(/img?c=rgb(1,2,3)_#ff00aa)]" />;\n', "r66UrlTw.tsx", { tier: "all" })
          .active.length,
        0,
        "R66 #3: balanced url() inside TW arbitrary value must stay clean"
      );
      assert.equal(
        scanUiContent('export const C = () => <div className="[text-shadow:0_2px_4px_#ff00aa]" />;\n', "r66TextShadow.tsx", { tier: "all" })
          .active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length,
        1,
        "R66 #5: [text-shadow:...] with hardcoded hex must be flagged"
      );
      assert.equal(
        scanUiContent(
          'export const C = ({ok, cond}: any) => <div className={clsx({ "bg-[#ff00aa]": ok, "p-[13px]": false, "m-[5px]": cond && false })} />;\n',
          "r66ClsxFalsy.tsx",
          { tier: "all" }
        ).active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length,
        1,
        "R66 #6 parity: clsx statically falsy keys including && expressions must be skipped"
      );
      assert.equal(
        scanUiContent("<div style:color|important />\n", "r66Shorthand.svelte", { tier: "all" })
          .active.filter((f) => f.ruleId === "dsaf/important-override").length,
        1,
        "R66 #8: Svelte shorthand style:color|important without '=' must emit dsaf/important-override"
      );
      const r66ExclDir = join(scratch, "r66-excl");
      for (const relP of [
        "src/ok.css",
        "docs/status/index.html",
        "vendor/lib.css",
        "public/assets/a.css",
        "static/chunks/b.css",
      ]) {
        mkdirSync(dirname(join(r66ExclDir, relP)), { recursive: true });
        writeFileSync(join(r66ExclDir, relP), "/* ok */\n");
      }
      assert.deepEqual(
        collectUiFiles(r66ExclDir).map((f) => f.rel),
        ["src/ok.css"],
        "R66 #10: collectUiFiles must exclude docs/status, vendor, public/assets, static/chunks"
      );

      // Round 67 (#1 escaped quotes in content-[...], #2 url(}/url({)/Less @{}, #4 Vue :class/:style comments, #5 non-Svelte { in class)
      assert.equal(
        scanUiContent(
          [
            'export const A = () => <div tabIndex={0} className={"before:content-[\\"a transition-all w-screen outline-none bg-[#ff00aa] b\\"]"} />;',
            'export const B = () => <div className={"before:content-[\\"[1] transition-all bg-[#ff00aa]\\"]"} />;',
          ].join("\n") + "\n",
          "r67EscContentClean.tsx",
          { tier: "all" }
        ).active.length,
        0,
        "R67 #1: escaped quotes and nested brackets inside JS content-[...] must stay clean"
      );
      assert.equal(
        scanUiContent(
          'export const C = () => <div className={"before:content-[\\"[1] transition-all\\"] transition-all bg-[#ff00aa]"} />;\n',
          "r67EscContentReal.tsx",
          { tier: "all" }
        ).active.length,
        2,
        "R67 #1: real Floor/Reflex utilities after escaped content-[...] must still be flagged"
      );

      assert.equal(
        scanUiContent(".a { background: url(/api?x=}); transition: all 0.2s; width: 100vw; outline: none; }\n", "r67UrlClose.css", { tier: "floor" })
          .active.length,
        3,
        "R67 #2: } inside unquoted url() must not end block prematurely"
      );
      const r67UrlOpenCss =
        ".btn:focus-visible { outline: 2px solid var(--focus); }\n.a { background: url(/api?x={); }\n.btn { outline: none; }\n";
      assert.deepEqual(
        extractCssRuleBlocks(r67UrlOpenCss).map((b) => b.resolvedSelector),
        [".btn:focus-visible", ".a", ".btn"],
        "R67 #2: { inside unquoted url() must not open phantom nesting level"
      );
      assert.equal(
        scanUiContent(r67UrlOpenCss, "r67UrlOpen.css", { tier: "floor" }).active.length,
        0,
        "R67 #2: .btn after url(/api?x={) must stay uncovered-free when covered by .btn:focus-visible"
      );
      assert.equal(
        scanUiContent(
          '<template><div /></template>\n<style lang="less">\n.@{a}-btn:focus { outline: none; }\n.@{b}-btn:focus-visible { outline: 2px solid blue; }\n</style>\n',
          "r67LessInterp.vue",
          { tier: "floor" }
        ).active.length,
        1,
        "R67 #2: Less @{...} interpolation must keep selector intact and distinguish .@{a}-btn from .@{b}-btn"
      );

      assert.equal(
        scanUiContent(
          '<template>\n  <div tabIndex={0} :class="{\n    /* note */\n    \'bg-[#ff00aa]\': true,\n    // focus rule\n    \'outline-none\': ok,\n    /* TODO: fix */\n    \'transition-all\': true\n  }" />\n</template>\n',
          "r67VueClassCmt.vue",
          { tier: "all" }
        ).active.length,
        3,
        "R67 #4: JS comments inside Vue :class must be skipped"
      );
      assert.equal(
        scanUiContent(
          '<template><div tabIndex={0} :class="{ \'outline-none\': true } /* a < b */" /><span :class="{ \'bg-[#ff00aa]\': false } /* note */" /></template>\n',
          "r67VueTrailingCmt.vue",
          { tier: "all" }
        ).active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked" || f.ruleId === "dsaf/tailwind-arbitrary").length,
        1,
        "R67 #4: trailing comment in Vue :class must neither drop outline-none nor undo falsy filtering"
      );
      assert.equal(
        scanUiContent(
          '<template><div :style="{ /* reset */ transition: \'all 0.2s\' }" /><span tabIndex={0} :style="{ /* note */ outline: \'none\', transition: \'all 0.2s\' }" /></template>\n',
          "r67VueStyleCmt.vue",
          { tier: "floor" }
        ).active.length,
        3,
        "R67 #4: JS comments inside Vue :style must not drop properties"
      );

      for (const nsFile of ["a.html", "a.vue", "a.tsx", "a.astro"]) {
        const attrName = nsFile.endsWith(".tsx") ? "className" : "class";
        assert.equal(
          scanUiContent(
            `<div tabIndex={0} ${attrName}="btn { transition-all outline-none w-screen bg-[#ff00aa] }">x</div>\n`,
            nsFile,
            { tier: "all" }
          ).active.length,
          4,
          `R67 #5: non-Svelte quoted ${attrName} containing { in ${nsFile} must detect all 4 utilities`
        );
      }
      assert.equal(
        scanUiContent('<div tabIndex={0} class="btn {ok ? \'outline-none\' : \'\'}">x</div>\n', "a.svelte", { tier: "floor" }).active.length,
        1,
        "R67 #5: Svelte quoted class {expr} interpolation must continue working"
      );

      // Round 68 (#3 internal directory/leaf symlinks into SKIP_DIRS/skipRe, #4 url(!important))
      const r68SymDir = join(scratch, "r68-sym-excl");
      mkdirSync(join(r68SymDir, "node_modules/pkg"), { recursive: true });
      mkdirSync(join(r68SymDir, "dist/sub"), { recursive: true });
      mkdirSync(join(r68SymDir, "tests"), { recursive: true });
      mkdirSync(join(r68SymDir, "src"), { recursive: true });
      writeFileSync(join(r68SymDir, "node_modules/pkg/ui.css"), ".a { transition: all 0.2s; }\n");
      writeFileSync(join(r68SymDir, "dist/sub/out.css"), ".b { width: 100vw; }\n");
      writeFileSync(join(r68SymDir, "tests/t.css"), ".c { outline: none; }\n");
      writeFileSync(join(r68SymDir, "src/ok.css"), "/* ok */\n");
      trySymlink(join(r68SymDir, "node_modules/pkg"), join(r68SymDir, "src/vendor-link"), "dir");
      trySymlink(join(r68SymDir, "dist/sub"), join(r68SymDir, "src/dist-link"), "dir");
      trySymlink(join(r68SymDir, "tests"), join(r68SymDir, "src/a-test-link"), "dir");
      trySymlink(join(r68SymDir, "node_modules/pkg/ui.css"), join(r68SymDir, "src/leaf-link.css"));
      assert.deepEqual(
        collectUiFiles(r68SymDir).map((f) => f.rel),
        ["src/ok.css"],
        "R68 #3: collectUiFiles must exclude internal symlinks resolving into SKIP_DIRS or skipRe directories"
      );

      assert.equal(
        scanUiContent(".a { background: url(/img?x=!important); }\n", "r68ImpUrl.css", { tier: "all" })
          .active.filter((f) => f.ruleId === "dsaf/important-override").length,
        0,
        "R68 #4: url(/img?x=!important) in CSS must not emit dsaf/important-override"
      );
      assert.equal(
        scanUiContent('export const A = () => <div style={{ background: "url(/img?x=!important)" }} />;\n', "r68ImpUrl.tsx", { tier: "all" })
          .active.filter((f) => f.ruleId === "dsaf/important-override").length,
        0,
        "R68 #4: url(/img?x=!important) in JSX style must not emit dsaf/important-override"
      );

      // Round 69 (#1 equal-specificity source-order overrides by non-focus base resets; #2 findAtApplyOutlineRemovals helper)
      for (const [label, css] of [
        ["class+modifier base reset", ".btn:focus-visible { outline: 2px solid #005fcc; }\n.btn.primary { outline: none; }\n"],
        ["!important equal-spec base reset", ".btn:focus-visible { outline: 2px solid #005fcc !important; }\n.btn.primary { outline: none !important; }\n"],
        [":where zero-spec equality", ":where(.btn):focus-visible { outline: 2px solid #005fcc; }\n.btn { outline: none; }\n"],
        ["element+class equal-spec", "a:focus-visible { outline: 2px solid #005fcc; }\na.btn { outline: none; }\n"],
        ["@apply focus-visible overridden by base outline:none", ".btn { @apply focus-visible:outline-2 focus-visible:outline-blue-600; }\n.btn.primary { outline: none; }\n"],
      ]) {
        const res = scanUiContent(css, "r69-base-override.css", { tier: "floor" });
        assert.equal(res.counts.floor, 1, `R69 #1 (${label}): must flag overridden :focus-visible rule`);
      }

      for (const [label, css] of [
        ["later :focus-visible wins", ".btn.primary { outline: none; }\n.btn:focus-visible { outline: 2px solid #005fcc; }\n"],
        ["higher-spec :focus-visible wins", ".btn:focus-visible { outline: 2px solid #005fcc; }\n.btn { outline: none; }\n"],
      ]) {
        assert.equal(scanUiContent(css, "r69-pos.css", { tier: "floor" }).counts.floor, 0, `R69 #1 positive (${label}) must pass Floor`);
      }

      const r69DsDir = join(scratch, "r69-ext-ds");
      mkdirSync(r69DsDir, { recursive: true });
      const r69DsFile = join(r69DsDir, "ds.css");
      const r69DsImpFile = join(r69DsDir, "ds-imp.css");
      const r69LocalFile = join(r69DsDir, "local.css");
      writeFileSync(r69DsFile, ".btn:focus-visible { outline: 2px solid #005fcc; }\n");
      writeFileSync(r69DsImpFile, ".btn:focus-visible { outline: 2px solid #005fcc !important; }\n");
      writeFileSync(r69LocalFile, ".btn.primary { outline: none; }\n");
      assert.equal(
        checkTarget(r69LocalFile, { tier: "floor", dsCss: [r69DsFile] }).counts.floor,
        1,
        "R69 #1: external --ds-css equal-spec :focus-visible overridden by local base reset must fail Floor"
      );
      assert.equal(
        checkTarget(r69LocalFile, { tier: "floor", dsCss: [r69DsImpFile] }).counts.floor,
        0,
        "R69 #1 positive: external --ds-css !important :focus-visible survives local normal reset"
      );

      assert.equal(findAtApplyOutlineRemovals("@apply !outline-none;").some((r) => r.isImportant), true);
      assert.equal(findAtApplyOutlineRemovals("@apply outline-none !important;").some((r) => r.isImportant), true);
      assert.equal(findAtApplyOutlineRemovals("@apply outline-0!;").some((r) => r.isImportant), true);
      assert.equal(findAtApplyOutlineRemovals("@apply outline-none;").some((r) => !r.isImportant), true);
      assert.equal(findAtApplyOutlineRemovals("@apply outline-none;").some((r) => r.isImportant), false);

      // Round 70 (#1 fallback template literals, #2 quoted literals in @apply, #3 JS-string siblingClasses masking)
      assert.equal(
        scanUiContent('export const A = () => <button aria-label="Test" className={myHelper(`focus:outline-none\\nring-2`)} />;\n', "r70-fb1.tsx", { tier: "all" }).counts.floor,
        1,
        "R70 #1: fallback helper template literal with \\n must separate focus:outline-none"
      );
      assert.equal(
        scanUiContent('export const A = () => <button aria-label="Test" className={myHelper(`transition-all\\nfoo`)} />;\n', "r70-fb2.tsx", { tier: "all" }).counts.floor,
        1
      );
      assert.equal(
        scanUiContent('export const A = () => <button aria-label="Test" className={myHelper(`w-[100vw]\\nfoo`)} />;\n', "r70-fb3.tsx", { tier: "all" }).counts.floor,
        1
      );
      assert.equal(
        scanUiContent('export const A = () => <button aria-label="Test" className={myHelper(`p-[13px]\\nbg-[#ff0000]`)} />;\n', "r70-fb4.tsx", { tier: "all" })
          .active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length,
        2
      );
      assert.equal(
        scanUiContent('export const A = () => <button aria-label="Test" className={myHelper(`before:content-[\\"a\\"] focus:outline-none`)} />;\n', "r70-fb5.tsx", { tier: "all" }).counts.floor,
        1
      );
      assert.equal(
        scanUiContent('export const A = () => <button aria-label="Test" className={myHelper(`before:content-[\\"a\\"] p-[13px]`)} />;\n', "r70-fb6.tsx", { tier: "all" }).counts.reflex,
        1
      );

      assert.equal(findAtApplyOutlineRemovals('@apply before:content-["outline-none"] !important;').length, 0, "R70 #2: quoted content-[\"outline-none\"] must not trigger @apply outline removal");
      assert.equal(
        scanUiContent(
          '.btn:focus {\n  @apply before:content-["outline-none"] !important;\n  outline: none;\n}\n.btn:focus-visible {\n  outline: 2px solid currentColor;\n}\n',
          "r70-apply-q.css",
          { tier: "all" }
        ).counts.floor,
        0,
        "R70 #2: @apply before:content-[\"outline-none\"] !important must not invalidate sibling :focus-visible"
      );

      for (const [label, code] of [
        ["cva", 'export const b = cva("before:content-[\\"a\\"] focus-visible:ring-2", { variants: { s: { sm: "focus:outline-none" } } });\n'],
        ["tv", 'export const b = tv({ base: "before:content-[\\"a\\"] focus-visible:ring-2", variants: { s: { sm: "focus:outline-none" } } });\n'],
        ["cn", 'export const cls = cn("before:content-[\\"a\\"] focus-visible:ring-2", "focus:outline-none");\n'],
        ["multi-attr", 'export const A = () => <Comp className={"before:content-[\\"a\\"] focus-visible:ring-2"} class={"focus:outline-none"} />;\n'],
      ]) {
        assert.equal(
          scanUiContent(code, "r70-sib.tsx", { tier: "floor" }).counts.floor,
          0,
          `R70 #3 (${label}): escaped quotes in sibling class string must not swallow focus-visible:ring-2`
        );
      }
      assert.equal(
        scanUiContent(
          'export const cls = cn("before:content-[\\"a\\"] !focus-visible:ring-0", "focus:outline-none focus-visible:ring-2");\n',
          "r70-sib-neg.tsx",
          { tier: "floor" }
        ).counts.floor,
        1,
        "R70 #3 negative: escaped quotes in sibling class string must not hide !focus-visible:ring-0"
      );

      // Round 71 (#2 React <style dangerouslySetInnerHTML>, #3/#4 CSS block comments in custom props and inline styles):
      const r71DangerRes = scanUiContent(
        [
          "export const S = ({ cond }: any) => (",
          "  <>",
          "    <style",
          "      dangerouslySetInnerHTML={{",
          "        __html: `",
          "          :root { --brand: #112233; --dyn: ${'#445566'}; }",
          "          /* #999999 !important */",
          '          #hero { background: url(https://example.com/#aaa); content: "#bbb !important"; --local: #223344; color: #ff0000 !important; transition: all 0.2s; width: 100vw; }',
          "          .btn:focus { outline: none; }",
          "          .tw { @apply bg-[#00ff00]; }",
          "        `,",
          "      }}",
          "    />",
          '    <style dangerouslySetInnerHTML={{ __html: cond ? ".p { color: #123456; }" : ".q { border-color: #654321; }" }}></style>',
          "  </>",
          ");",
        ].join("\n") + "\n",
        "r71-danger.tsx",
        { tier: "all" }
      );
      assert.equal(r71DangerRes.counts.floor, 3, "R71 #2: must catch transition-all, 100vw, and outline:none inside dangerouslySetInnerHTML");
      const r71Hex = r71DangerRes.active.filter((f) => f.ruleId === "dsaf/hardcoded-color");
      const r71Imp = r71DangerRes.active.filter((f) => f.ruleId === "dsaf/important-override");
      const r71Tw = r71DangerRes.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary");
      assert.equal(r71Hex.length, 3, `R71 #2: expected only #ff0000, #123456, #654321; got ${JSON.stringify(r71Hex)}`);
      assert.equal(r71Imp.length, 1, "R71 #2: must catch only real !important, not comment or content string");
      assert.equal(r71Tw.length, 1, "R71 #2: must catch @apply bg-[#00ff00]");

      assert.equal(
        scanUiContent('<div style="/* --x: */ color: #ff0000;" />\n', "r71-cmt-prop.html", { tier: "all" }).active.filter(
          (f) => f.ruleId === "dsaf/hardcoded-color"
        ).length,
        1,
        "R71 #3: commented /* --x: */ must not blank following color: #ff0000"
      );
      assert.equal(
        scanUiContent('<div style="--x: /* ; */ #ff0000; color: var(--x);" />\n', "r71-cmt-semi.html", { tier: "all" }).counts.reflex,
        0,
        "R71 #3: semicolon inside CSS comment in custom prop value must blank entire declaration"
      );
      assert.equal(
        scanUiContent('<div style="/* \' */ --x: #ff0000; color: var(--x);" />\n', "r71-cmt-quote.html", { tier: "all" }).counts.reflex,
        0
      );
      assert.equal(
        scanUiContent('<div style="/* #ff0000 !important width: 100vw; transition: all 0.2s; */ color: var(--ink);" />\n', "r71-inline-cmt.html", {
          tier: "all",
        }).active.length,
        0,
        "R71 #4: commented hex, !important, and Floor props inside HTML style='' must produce 0 findings"
      );
      assert.equal(
        scanUiContent('<div style="/* { #ff0000 !important } */ color: {c}" />\n', "r71-svelte-cmt.svelte", { tier: "all" }).active.length,
        0,
        "R71 #4: Svelte style attribute CSS comment containing { and !important must produce 0 findings"
      );
      assert.equal(
        scanUiContent(
          'export const A = ({ cond }: any) => <><div style={{ color: "/* #ff0000 !important */ var(--ink)" }} /><div style={`/* ${cond ? "#ff0000" : ""} !important */ color: var(--ink)`} /></>;\n',
          "r71-jsx-cmt.tsx",
          { tier: "all" }
        ).active.length,
        0,
        "R71 #4: React style={{}} / style={} string and template CSS comments (including ${} inside /* */) must produce 0 findings"
      );

      // Round 72 (#1 @apply with braces/url semicolons, #2 3-level Tailwind v4 variants, #4 Svelte <script lang="tsx"> generics, #5 JS CSS string escapes, #6 bs % 4 === 1 template quotes)
      const r72ApplyBrace = scanUiContent(
        ".btn { @apply [&_svg{stroke:red}]:text-sm transition-all w-[100vw] outline-none bg-[#ff00aa]; }\n",
        "r72-apply-brace.css",
        { tier: "all" }
      );
      assert.equal(r72ApplyBrace.counts.floor, 3, "R72 #1: @apply [&_svg{stroke:red}] must not abort before transition-all/w-[100vw]/outline-none");
      assert.equal(r72ApplyBrace.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length, 1);
      assert.equal(r72ApplyBrace.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 0);

      assert.equal(
        scanUiContent(
          ".btn { @apply bg-[url(data:image/svg+xml;utf8,<svg/>)] transition-all w-[100vw] outline-none; }\n",
          "r72-apply-url.css",
          { tier: "all" }
        ).counts.floor,
        3,
        "R72 #1: @apply unquoted url(data:...;...) must not truncate statement at semicolon"
      );
      assert.equal(
        scanUiContent(
          ".btn { @apply focus-visible:ring-2 [&_svg{stroke:red}]:text-sm; outline: none; }\n",
          "r72-apply-safe.css",
          { tier: "all" }
        ).counts.floor,
        0,
        "R72 #1: focus-visible:ring-2 before [&_svg{stroke:red}] must cover rule outline:none"
      );
      const r72ApplyWaiveRes = scanUiContent(
        ".btn {\n  /* dsaf-ignore dsaf/tailwind-arbitrary -- approved showcase swatch */\n  @apply [&_svg{stroke:red}]:text-sm bg-[#ff00aa];\n}\n",
        "r72-apply-waive.css",
        { tier: "all" }
      );
      assert.equal(r72ApplyWaiveRes.active.length, 0, "R72 #1: waived @apply containing [&_svg{stroke:red}] must stay waived");
      assert.equal(r72ApplyWaiveRes.counts.waived, 1);

      assert.equal(
        scanUiContent(
          '<div className="supports-(selector(:has(*))):transition-all supports-(selector(:has(*))):w-[100vw] [a[b[c]]]:transition-all" />\n',
          "r72-deep-tw.tsx",
          { tier: "floor" }
        ).counts.floor,
        3,
        "R72 #2: 3-level nested Tailwind v4 variants must be caught for transition-all and w-[100vw]"
      );
      assert.equal(
        scanUiContent(
          '<button className="supports-(selector(:has(*))):outline-none supports-(selector(:has(*))):focus-visible:ring-2">Go</button>\n',
          "r72-deep-focus-safe.tsx",
          { tier: "floor" }
        ).counts.floor,
        0,
        "R72 #2: 3-level supports-(selector(:has(*))):focus-visible:ring-2 must cover outline-none"
      );
      assert.equal(
        scanUiContent(
          '<button className="supports-(selector(:has(*))):outline-none">Go</button>\n',
          "r72-deep-focus-bad.tsx",
          { tier: "floor" }
        ).counts.floor,
        1,
        "R72 #2: 3-level naked supports-(selector(:has(*))):outline-none must fail"
      );
      assert.equal(
        scanUiContent(
          '<div class:supports-[selector(:has(*))]:transition-all={on} class:[a[b[c]]]:w-[100vw]={on2} />\n',
          "r72-dir.svelte",
          { tier: "floor" }
        ).counts.floor,
        2,
        "R72 #2: Svelte class: directives with 3-level nested variants must fail"
      );

      const r72SvelteTsx = scanUiContent(
        '<script lang="tsx">\nconst id = <T>(x: T) => x;\nconst s = "<style>.a{color:#ff0000}</style>";\n</script>\n<style>.b { color: #00ff00; }</style>\n',
        "r72-tsx.svelte",
        { tier: "all" }
      );
      const r72SvelteHex = r72SvelteTsx.active.filter((f) => f.ruleId === "dsaf/hardcoded-color");
      assert.equal(r72SvelteHex.length, 1, "R72 #4: Svelte <script lang='tsx'> generic <T> must not leak inner <style> string");
      assert.equal(r72SvelteHex[0].line, 5);

      const r72JsEscBad = [
        ['<style jsx>{".b { content: \\"/*\\"; color: #ff0000 !important; outline: none; }"}</style>\n', "r72-jsx.tsx"],
        ['<div tabIndex={0} css={".b { content: \\"/*\\"; color: #ff0000 !important; outline: none; }"} />\n', "r72-cssprop.tsx"],
        ['<div tabIndex={0} style={"content: \\"/*\\"; color: #ff0000 !important; outline: none;"} />\n', "r72-styleprop.tsx"],
        ['export const C = styled.div`${c ? "content: \\"/*\\"; color: #ff0000 !important; outline: none;" : "color: var(--ink);"}`;\n', "r72-dynstr.tsx"],
        ['export const T = styled.div`content: \\"/*\\"; color: #ff0000 !important; outline: none;`;\n', "r72-tpl.tsx"],
      ];
      for (const [src, fn] of r72JsEscBad) {
        const res = scanUiContent(src, fn, { tier: "all" });
        assert.equal(res.counts.floor, 1, `R72 #5/#6 (${fn}): JS-escaped \\"/*\\" must not swallow outline:none`);
        assert.equal(res.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 1, `R72 #5/#6 (${fn}): must still catch #ff0000`);
        assert.equal(res.active.filter((f) => f.ruleId === "dsaf/important-override").length, 1, `R72 #5/#6 (${fn}): must still catch !important`);
      }

      const r72JsEscSafe = [
        ['<style jsx>{".b { content: \\"#ff0000 !important outline: none\\"; color: var(--ink); }"}</style>\n', "r72-jsx-safe.tsx"],
        ['<div tabIndex={0} css={".b { content: \\"#ff0000 !important outline: none\\"; color: var(--ink); }"} />\n', "r72-cssprop-safe.tsx"],
        ['<div tabIndex={0} style={"content: \\"#ff0000 !important outline: none\\"; color: var(--ink);"} />\n', "r72-styleprop-safe.tsx"],
        ['export const D = styled.div`${c ? "content: \\"#ff0000 !important outline: none\\"; color: var(--ink);" : "color: var(--ink);"}`;\n', "r72-dynstr-safe.tsx"],
        ['export const TS = styled.div`content: \\"#ff0000 !important outline: none\\"; color: var(--ink);`;\n', "r72-tpl-safe.tsx"],
      ];
      for (const [src, fn] of r72JsEscSafe) {
        assert.equal(scanUiContent(src, fn, { tier: "all" }).active.length, 0, `R72 #5/#6 (${fn}): JS-escaped CSS string content must not leak fake findings`);
      }

      // Round 73 (#1 JS whitespace escapes in single-line JS CSS strings, #2 TW apostrophe scoping, #3 Vue :style custom props, #4 underscore arbitrary spacing):
      assert.equal(
        scanUiContent(
          'export const D = () => <style>{".b {\\ntransition: all 200ms;\\nwidth: 100vw;\\n}\\n.c:focus {\\noutline: none;\\n}"}</style>;\n',
          "r73-js-ws-floor.tsx",
          { tier: "floor" }
        ).counts.floor,
        3,
        "R73 A2 #1: \\n escapes inside single-line <style>{...} must detect transition-all, 100vw, and outline:none"
      );
      assert.equal(
        scanUiContent('export const X = css(".a {\\ntransition: all 200ms;\\n}");\n', "r73-css-fn.tsx", { tier: "floor" }).counts.floor,
        1
      );
      assert.equal(
        scanUiContent(
          'export const Y = () => <style dangerouslySetInnerHTML={{ __html: ".a {\\ntransition: all 200ms;\\n}" }} />;\n',
          "r73-danger-ws.tsx",
          { tier: "floor" }
        ).counts.floor,
        1
      );
      const r73ApplyWs = scanUiContent(
        'export const Z = () => <style>{".btn {\\n@apply transition-all bg-[#ff00aa];\\n}"}</style>;\n',
        "r73-apply-ws.tsx",
        { tier: "all" }
      );
      assert.equal(r73ApplyWs.counts.floor, 1);
      assert.equal(r73ApplyWs.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length, 1);
      assert.equal(
        scanUiContent('export const R = () => <style>{":root {\\n--brand: #ff00aa;\\n}"}</style>;\n', "r73-root-ws.tsx", { tier: "all" }).active.length,
        0,
        "R73 A2 #1: :root custom property block inside single-line JS CSS string must stay excluded"
      );
      assert.equal(
        scanUiContent(
          'export const F = () => <style>{".btn:focus { outline: none; }\\n.btn:focus-visible { outline: 2px solid currentColor; }"}</style>;\n',
          "r73-focus-ws.tsx",
          { tier: "all" }
        ).active.length,
        0,
        "R73 A2 #1: \\n between .btn:focus and .btn:focus-visible must preserve focus-visible safety"
      );

      for (const [src, fn] of [
        ['export const A = () => <div tabIndex={0} className="a\'b transition-all w-screen outline-none bg-[#ff00aa]" />;\n', "r73-ap1.tsx"],
        ['export const A = () => <div tabIndex={0} className={"it\'s transition-all w-screen outline-none bg-[#ff00aa]"} />;\n', "r73-ap2.tsx"],
        ['export const A = () => <div tabIndex={0} className={"a\\"b transition-all w-screen outline-none bg-[#ff00aa]"} />;\n', "r73-ap3.tsx"],
      ]) {
        const res = scanUiContent(src, fn, { tier: "all" });
        assert.equal(res.counts.floor, 3, `R73 A2 #2 (${fn}): unmatched apostrophe/escaped quote outside [...] must not hide Floor issues`);
        assert.equal(res.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length, 1, `R73 A2 #2 (${fn}): must still catch bg-[#ff00aa]`);
      }

      for (const vueSrc of [
        "<template><div :style=\"'--c: #111111'\">x</div></template>\n",
        "<template><div v-bind:style=\"`--c: #111111; color: var(--c)`\">x</div></template>\n",
        "<template><div :style=\"['--c: #111111', { '--y': '#222222' }]\">x</div></template>\n",
      ]) {
        assert.equal(
          scanUiContent(vueSrc, "R73VueStyle.vue", { tier: "all" }).active.length,
          0,
          `R73 A2 #3: Vue bound style custom property must produce 0 findings: ${vueSrc.trim()}`
        );
      }
      assert.equal(
        scanUiContent(
          "<template><div :style=\"cond ? '--c: #111111' : 'color: #ff00aa'\">x</div></template>\n",
          "R73VueTernary.vue",
          { tier: "all" }
        ).active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length,
        1,
        "R73 A2 #3: Vue ternary bound style must still blank --c and catch real color: #ff00aa"
      );

      assert.equal(
        scanUiContent(
          'export const A = () => <div className="[padding:_13px] [margin:_10px] [gap:_8px] [width:_50px] [border-radius:_4px]" />;\n',
          "r73-arb-underscore.tsx",
          { tier: "reflex" }
        ).active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length,
        5,
        "R73 A2 #4: underscore-spaced arbitrary px properties must trigger dsaf/tailwind-arbitrary"
      );

      // Round 75 A2 #1: non-decl styled interpolation must check focus visibility against full containing block body
      assert.equal(
        scanUiContent(
          'export const R75Ok1 = styled.div`&:focus { box-shadow: 0 0 0 2px currentColor; ${({ $h }) => $h && "outline: none;"} }`;\n',
          "r75-styled-ok1.tsx",
          { tier: "all" }
        ).active.length,
        0,
        "R75 A2 #1: sibling box-shadow in containing rule must satisfy conditional outline: none"
      );
      assert.equal(
        scanUiContent(
          'export const R75Ok2 = styled.div`&:focus { @apply focus-visible:ring-2; ${({ $h }) => $h && "outline: none;"} }`;\n',
          "r75-styled-ok2.tsx",
          { tier: "all" }
        ).active.length,
        0,
        "R75 A2 #1: sibling @apply focus-visible:ring-2 in containing rule must satisfy conditional outline: none"
      );
      assert.equal(
        scanUiContent(
          'export const R75Bad1 = styled.div`&:focus { box-shadow: 0 0 0 2px currentColor; ${({ $h }) => $h && "outline: none; box-shadow: none;"} }`;\n',
          "r75-styled-bad1.tsx",
          { tier: "all" }
        ).active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").length,
        1,
        "R75 A2 #1 negative: conditional box-shadow: none must suppress sibling box-shadow"
      );
      assert.equal(
        scanUiContent(
          'export const R75Bad2 = styled.div`&:focus { color: red; ${({ $h }) => $h && "outline: none;"} }`;\n',
          "r75-styled-bad2.tsx",
          { tier: "all" }
        ).active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").length,
        1,
        "R75 A2 #1 negative: color: red alone must still report naked outline: none"
      );

      // Round 75 A2 #3: single-argument object-config cva({ base, variants, defaultVariants, compoundVariants })
      const r75CvaObjRes = scanUiContent(
        [
          "export const badge = cva({",
          '  base: "focus-visible:ring-2",',
          '  variants: { v: { a: "outline-none", b: "transition-all" } },',
          '  defaultVariants: { v: "transition-all" },',
          '  compoundVariants: [{ v: "transition-all", class: "w-[100vw]" }],',
          "});",
          "",
        ].join("\n"),
        "r75-cva-obj.tsx",
        { tier: "all" }
      );
      assert.equal(r75CvaObjRes.counts.floor, 2, `R75 A2 #3: expected 2 floor violations (transition-all + w-[100vw]), got ${JSON.stringify(r75CvaObjRes.active)}`);
      assert.equal(r75CvaObjRes.active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").length, 0);
      assert.equal(r75CvaObjRes.active.filter((f) => f.ruleId === "dsaf/no-transition-all").length, 1);
      assert.equal(r75CvaObjRes.active.filter((f) => f.ruleId === "dsaf/no-100vw").length, 1);

      assert.equal(
        scanUiContent(
          'export const naked = cva({ base: "flex", variants: { v: { a: "outline-none" } } });\n',
          "r75-cva-naked.tsx",
          { tier: "all" }
        ).active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").length,
        1,
        "R75 A2 #3 negative: cva object config without base focus ring must catch variant outline-none"
      );
      assert.equal(
        scanUiContent(
          'export const clsxMap = cva({ "transition-all": isReady });\n',
          "r75-cva-clsx.tsx",
          { tier: "all" }
        ).active.filter((f) => f.ruleId === "dsaf/no-transition-all").length,
        1,
        "R75 A2 #3 parity: non-config clsx object inside cva(...) must still be scanned"
      );

      // Round 77 #1: Vue :style / v-bind:style Floor checks for bare CSS strings, templates, and array-of-string bindings
      for (const vueFloorSrc of [
        '<template><div :style="\'transition: all 0.2s\'">x</div></template>\n',
        '<template><div tabIndex={0} :style="`width: 100vw; outline: none`">x</div></template>\n',
        "<template><div v-bind:style=\"['transition: all', { width: '100vw' }]\">x</div></template>\n",
      ]) {
        const vueRes = scanUiContent(vueFloorSrc, "R77VueFloor.vue", { tier: "floor" });
        assert.ok(vueRes.counts.floor >= 1, `R77 #1: expected Floor finding(s) in ${vueFloorSrc.trim()}`);
      }
      const r77VueArrRes = scanUiContent(
        "<template><div v-bind:style=\"['transition: all', { width: '100vw' }]\">x</div></template>\n",
        "R77VueArr.vue",
        { tier: "floor" }
      );
      assert.equal(
        r77VueArrRes.counts.floor,
        2,
        `R77 #1: expected exactly 2 Floor findings without double-counting object entries, got ${JSON.stringify(r77VueArrRes.active)}`
      );
      assert.equal(
        scanUiContent(
          '<template><div :style="{ \'transition: all\': false }">x</div></template>\n',
          "R77VueObjKey.vue",
          { tier: "floor" }
        ).counts.floor,
        0,
        "R77 #1 negative: JS object key inside Vue :style must not trigger CSS Floor finding"
      );

      // Round 77 #2: cva/tv clsx-style conditional class object keys and array variants
      const r77CvaCls = scanUiContent(
        [
          'export const a = cva("flex", {',
          '  variants: { tone: { alert: ["p-2", { "transition-all": isReady }], warn: { "w-[100vw]": isReady } } },',
          '  compoundVariants: [{ tone: "alert", class: { "outline-none": isReady } }],',
          "});",
          "",
        ].join("\n"),
        "r77-cva-clsx-vars.tsx",
        { tier: "all" }
      );
      assert.equal(
        r77CvaCls.counts.floor,
        3,
        `R77 #2: expected 3 Floor findings across array/object variant & compoundVariants clsx maps, got ${JSON.stringify(r77CvaCls.active)}`
      );
      const r77TvSlots = scanUiContent(
        'export const b = tv({ slots: { base: "flex", icon: "w-4" }, variants: { size: { sm: { base: "bg-[#334455]", icon: { "p-[13px]": ok } } } } });\n',
        "r77-tv-slots.tsx",
        { tier: "all" }
      );
      assert.equal(
        r77TvSlots.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length,
        2,
        "R77 #2: tv slots with clsx object must report 2 tailwind-arbitrary findings"
      );
      assert.equal(
        scanUiContent(
          'export const okCva = cva({ "bg-[#ff0000]": false });\nexport const okDef = cva("flex", { defaultVariants: { tone: "transition-all" } });\n',
          "r77-cva-neg.tsx",
          { tier: "all" }
        ).active.length,
        0,
        "R77 #2 negative: falsy clsx key and defaultVariants must produce 0 findings"
      );

      // Round 77 #8: cross-tool waiver parity with guardrails for style="/* dsaf-ignore */", style:prop="/* dsaf-ignore */", and opening-line CSS-in-JS comments
      for (const [waiveSrc, fn] of [
        ['<div style="/* dsaf-ignore dsaf/hardcoded-color -- brand legacy hero */ color: #ff00aa;" />\n', "R77HtmlWaive.html"],
        ['<div style:color="/* dsaf-ignore dsaf/hardcoded-color -- brand legacy hero */ #ff00aa" />\n', "R77SvelteWaive.svelte"],
        ['const Box = styled.div`/* dsaf-ignore dsaf/hardcoded-color -- brand legacy hero */\n  color: #ff0000;\n`;\n', "r77-cssinjs-open.tsx"],
      ]) {
        const res = scanUiContent(waiveSrc, fn, { tier: "all", reportUnusedIgnores: true });
        assert.equal(res.active.length, 0, `R77 #8 (${fn}): legitimate CSS waiver must waive finding: ${JSON.stringify(res.active)}`);
        assert.equal(res.counts.waived, 1, `R77 #8 (${fn}): expected counts.waived === 1, got ${JSON.stringify(res)}`);
        assert.equal(res.counts.unusedIgnores, 0, `R77 #8 (${fn}): expected 0 unusedIgnores`);
      }
      for (const [spoofSrc, fn] of [
        ['export const Bad = () => <div style={{ color: "/* dsaf-ignore dsaf/hardcoded-color -- spoof */ #ff00aa" }} />;\n', "r77-spoof-jsx.tsx"],
        ['<div style="content: \'/* dsaf-ignore dsaf/hardcoded-color -- spoof */\'; color: #ff00aa;" />\n', "R77SpoofCssStr.html"],
      ]) {
        const res = scanUiContent(spoofSrc, fn, { tier: "all", reportUnusedIgnores: true });
        assert.equal(res.active.length, 1, `R77 #8 negative (${fn}): spoofed waiver must NOT waive #ff00aa`);
        assert.equal(res.counts.waived, 0);
      }

      // Round 78 #3: Floor @apply checks with JS-escaped quotes inside <style jsx>, <style dangerouslySetInnerHTML>, and css(...)
      const r78ApplyStyleJsx = 'export const A = () => <style jsx>{".btn { @apply data-[x=\\"a\\"]:transition-all data-[x=\\"a\\"]:w-[100vw] data-[x=\\"a\\"]:outline-none; }"}</style>;\n';
      assert.equal(
        scanUiContent(r78ApplyStyleJsx, "r78-apply-jsx.tsx", { tier: "floor" }).counts.floor,
        3,
        "R78 #3: <style jsx> @apply with escaped quotes must report 3 Floor issues"
      );
      const r78ApplyDanger = 'export const B = () => <style dangerouslySetInnerHTML={{ __html: ".btn { @apply data-[x=\\"a\\"]:transition-all; }" }} />;\n';
      assert.equal(
        scanUiContent(r78ApplyDanger, "r78-apply-danger.tsx", { tier: "floor" }).counts.floor,
        1,
        "R78 #3: <style dangerouslySetInnerHTML> @apply with escaped quotes must report 1 Floor issue"
      );
      const r78ApplyCssFn = 'const C = css(".a { @apply data-[x=\\"a\\"]:transition-all data-[x=\\"a\\"]:w-[100vw] data-[x=\\"a\\"]:outline-none; }");\n';
      assert.equal(
        scanUiContent(r78ApplyCssFn, "r78-apply-cssfn.tsx", { tier: "floor" }).counts.floor,
        3,
        "R78 #3: css(...) @apply with escaped quotes must report 3 Floor issues"
      );

      // Round 78 #4: @starting-style :focus-visible must NOT suppress dsaf/no-outline-none-naked for unconditional rule
      assert.equal(
        scanUiContent(".btn { outline: none; }\n@starting-style { .btn:focus-visible { outline: 2px solid blue; } }\n", "r78-ss-bad.css", { tier: "floor" }).active.filter(
          (f) => f.ruleId === "dsaf/no-outline-none-naked"
        ).length,
        1,
        "R78 #4: @starting-style :focus-visible must not waive unconditional .btn { outline: none; }"
      );
      assert.equal(
        scanUiContent("@starting-style { .btn { outline: none; } .btn:focus-visible { outline: 2px solid blue; } }\n", "r78-ss-ok.css", { tier: "floor" }).active.length,
        0,
        "R78 #4 negative: @starting-style focus-visible paired inside same @starting-style block must pass"
      );

      // Round 78 #5: CSS-in-JS string-literal calls must participate in Reflex @apply tailwind-arbitrary checks without duplicating hardcoded-color
      const r78CssCallRef = scanUiContent('const s = css(".a { @apply w-[123px] text-[#ff00aa]; }");\n', "r78-css-call-reflex.tsx", { tier: "reflex" });
      assert.equal(
        r78CssCallRef.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length,
        2,
        `R78 #5: expected 2 tailwind-arbitrary in css(...), got ${JSON.stringify(r78CssCallRef.active)}`
      );
      assert.equal(
        r78CssCallRef.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length,
        0,
        "R78 #5: @apply text-[#ff00aa] in css(...) must not duplicate hardcoded-color"
      );
      const r78GlobalCallRef = scanUiContent('const G = createGlobalStyle(".a { @apply w-[123px]; }");\n', "r78-global-call-reflex.tsx", { tier: "reflex" });
      assert.equal(r78GlobalCallRef.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length, 1);

      // Round 79 #1: unnormalized JS quote escapes in CSS-in-JS tagged templates and raw CSS attributes must still report @apply tailwind-arbitrary
      for (const [fn, code] of [
        ["r79-esc-dq.tsx", '<div css={".a { @apply content-[\\"x\\"] bg-[#ff00aa]; }"} />\n'],
        ["r79-esc-sq.tsx", "<div css={'.a { @apply content-[\\'x\\'] p-[13px]; }'} />\n"],
        ["r79-esc-tpl.tsx", "const C = styled.div`\n  .a { @apply content-[\\\"x\\\"] p-[13px]; }\n`;\n"],
      ]) {
        const r79Esc = scanUiContent(code, fn, { tier: "reflex" });
        assert.ok(
          r79Esc.active.some((f) => f.ruleId === "dsaf/tailwind-arbitrary"),
          `R79 #1 (${fn}): expected dsaf/tailwind-arbitrary, got ${JSON.stringify(r79Esc.active)}`
        );
      }

      // Round 79 #2: JS template ${...} inside @apply must not truncate downstream utilities
      for (const [fn, code] of [
        ["r79-interp-styled.tsx", "const C = styled.div`\n  .a { @apply ${tw} bg-[#ff00aa]; }\n`;\n"],
        ["r79-interp-css.tsx", "const s = css(`\n  .a { @apply ${tw} p-[13px]; }\n`);\n"],
        ["r79-interp-attr.tsx", "<div css={`.a { @apply ${tw} bg-[#ff00aa]; }`} />\n"],
        ["r79-interp-mix.tsx", "const M = styled.div`.a { @apply [data-x=${id}]:bg-[#ff00aa] ${fn(\"don't\")} p-[13px]; }`;\n"],
      ]) {
        const r79Int = scanUiContent(code, fn, { tier: "all" });
        assert.ok(
          r79Int.active.some((f) => f.ruleId === "dsaf/tailwind-arbitrary"),
          `R79 #2 (${fn}): expected dsaf/tailwind-arbitrary, got ${JSON.stringify(r79Int.active)}`
        );
      }
      assert.equal(
        scanUiContent("const M = styled.div`.a { @apply [data-x=${id}]:bg-[#ff00aa] ${fn(\"don't\")} p-[13px]; }`;\n", "r79-interp-mix2.tsx", { tier: "reflex" }).active.filter(
          (f) => f.ruleId === "dsaf/tailwind-arbitrary"
        ).length,
        2,
        "R79 #2: both interpolated bracket token and downstream p-[13px] must trigger tailwind-arbitrary"
      );

      // Round 79 #3 & #8: inline waivers in css(`...`), styled("div")(`...`), css={`...`}, and Vue :style / v-bind:style
      for (const [fn, code] of [
        ["r79-waive-cssattr.tsx", 'export function P() {\n  return (\n    <div\n      css={`\n        /* dsaf-ignore dsaf/hardcoded-color -- brand gradient fallback */\n        color: #ff00aa;\n      `}\n    />\n  );\n}\n'],
        ["r79-waive-csscall.tsx", "const s = css(`\n  /* dsaf-ignore dsaf/hardcoded-color -- brand gradient fallback */\n  color: #ff00aa;\n`);\n"],
        ["r79-waive-styledcall.tsx", 'const B = styled("div")(`\n  /* dsaf-ignore dsaf/important-override -- override third-party style */\n  color: red !important;\n`);\n'],
        ["r79-waive-vue-colon.vue", "<template>\n  <div :style=\"{\n    /* dsaf-ignore dsaf/important-override -- third-party tooltip override */\n    color: 'red !important'\n  }\" />\n</template>\n"],
        ["r79-waive-vue-vbind.vue", '<template>\n  <div v-bind:style="`\n    /* dsaf-ignore dsaf/important-override -- third-party tooltip override */\n    color: red !important;\n  `" />\n</template>\n'],
      ]) {
        const r79W = scanUiContent(code, fn, { tier: "all" });
        assert.equal(r79W.active.length, 0, `R79 #3/#8 (${fn}): justified Reflex finding must be waived, got ${JSON.stringify(r79W.active)}`);
        assert.equal(r79W.counts.waived, 1, `R79 #3/#8 (${fn}): expected 1 waived finding`);
      }
      const r79FloorRej = scanUiContent(
        "export const X = () => <div css={`\n  /* dsaf-ignore dsaf/no-transition-all -- cannot waive floor */\n  transition: all 0.2s;\n`} />;\n",
        "r79-floor-rej.tsx",
        { tier: "all" }
      );
      assert.ok(
        r79FloorRej.active.some((f) => f.ruleId === "dsaf/floor-waiver-rejected"),
        `R79 #3: Floor waiver inside css={\`...\`} must emit floor-waiver-rejected, got ${JSON.stringify(r79FloorRej)}`
      );

      // Round 79 #6 & #7: control-header templates and JSX prose backticks before TS generic arrows
      const r79Ctrl = scanUiContent('export function Demo({ ok }) {\n  if (ok) `hello`;\n  return <div className="transition-all" />;\n}\n', "r79-ctrl.tsx", { tier: "all" });
      assert.equal(r79Ctrl.counts.floor, 1, "R79 #6: if (ok) `hello` must not invert parity and drop downstream Floor finding");
      const r79Astro = scanUiContent("---\nif (ok) `\n---\n`;\nconst x = '<div class=\"transition-all\" />';\n---\n<main>clean</main>\n", "r79-astro.astro", { tier: "all" });
      assert.equal(r79Astro.counts.floor, 0, "R79 #6: template inside Astro frontmatter after if (ok) must not close frontmatter early");
      const r79Prose = scanUiContent(
        "export function App() {\n  const hint = <kbd>`</kbd>;\n  const fn = // note `tick`\n  <T>(x: T) => x;\n  /* const Box = styled.div`transition: all 0.2s;`; */\n  return <div />;\n}\n",
        "r79-prose.tsx",
        { tier: "all" }
      );
      assert.equal(r79Prose.counts.floor, 0, "R79 #7: <kbd>`</kbd> before // note `tick` must not misclassify <T>(x: T) => x");
      const r79ProseWaive = scanUiContent(
        "export function App() {\n  const hint = <kbd>`</kbd>;\n  const fn = // note `tick`\n  <T>(x: T) => x;\n  // dsaf-ignore dsaf/important-override -- button elevation requires override\n  const Box = styled.div`border: 1px solid var(--c) !important;`;\n  return <Box />;\n}\n",
        "r79-prose-waive.tsx",
        { tier: "all" }
      );
      assert.equal(r79ProseWaive.active.length, 0);
      assert.equal(r79ProseWaive.counts.waived, 1);

      // Round 81 #1: template literal ${...} and Svelte {...} inside Tailwind [...] / (...) must preserve Floor & Reflex checks
      assert.equal(
        scanUiContent("export const A = ({ bp }) => <div className={`min-[${bp}]:transition-all`} />;\n", "r81-tw-trans.tsx", { tier: "all" }).counts.floor,
        1
      );
      assert.equal(
        scanUiContent("export const A = ({ w }) => <div className={`[width:calc(${w}+100vw)]`} />;\n", "r81-tw-100vw.tsx", { tier: "all" }).counts.floor,
        1
      );
      assert.equal(
        scanUiContent("export const A = ({ x }) => <button aria-label=\"Test\" className={`[&[data-x=${x}]]:outline-none`} />;\n", "r81-tw-out.tsx", { tier: "all" }).counts.floor,
        1
      );
      assert.equal(
        scanUiContent("export const A = ({ c }) => <button aria-label=\"Test\" className={`outline-none focus-visible:outline-[2px_solid_${c}]`} />;\n", "r81-tw-fv-ok.tsx", { tier: "all" }).active.length,
        0
      );
      assert.ok(
        scanUiContent("export const A = ({ c }) => <div className={`bg-[color-mix(in_oklch,${c},#ff00aa)]`} />;\n", "r81-tw-hex.tsx", { tier: "all" }).active.some(
          (f) => f.ruleId === "dsaf/tailwind-arbitrary"
        )
      );
      assert.equal(
        scanUiContent("export const A = ({ c, pad, ok }) => <div className={`bg-[${c}] p-[${pad}px] [&[data-mode=${ok ? \"transition-all\" : \"a\"}]]:p-2`} />;\n", "r81-tw-neg.tsx", { tier: "all" }).active.length,
        0
      );
      const r81Svelte = scanUiContent('<div class="bg-[color-mix(in_oklch,{a + b},#ff00aa)] min-[{a + b}]:transition-all" />\n', "r81-tw.svelte", { tier: "all" });
      assert.equal(r81Svelte.counts.floor, 1, `R81 #1 Svelte: expected 1 floor defect, got ${JSON.stringify(r81Svelte.active)}`);
      assert.ok(r81Svelte.active.some((f) => f.ruleId === "dsaf/tailwind-arbitrary"), "R81 #1 Svelte: expected tailwind-arbitrary");

      // Round 81 #3: css("...") string-literal calls must mask hex-spelled CSS ID selector headers before declColorSurface scan
      assert.equal(
        scanUiContent('import { css } from "@emotion/css";\nexport const s = css("#facade { color: var(--fg); }");\n', "r81-css-id.tsx", { tier: "all" }).active.length,
        0
      );
      assert.equal(
        scanUiContent('export const s2 = css("#facade { color: #ff00aa; }");\n', "r81-css-id-real.tsx", { tier: "all" }).active.filter(
          (f) => f.ruleId === "dsaf/hardcoded-color"
        ).length,
        1
      );

      // Round 82 #1: maskSvgAndStyleTokens must enable isCssOnly for CSS/SCSS so apostrophes & SCSS #{} slashes don't leak /*
      const r82Css = `.a { content: "a" '90s /* icons'; transition: all 200ms; color: #ff00aa; margin: 10px !important; }\n`;
      for (const tier of ["all", "reflex"]) {
        const res = scanUiContent(r82Css, "r82-quote.css", { tier });
        assert.ok(res.active.some((f) => f.ruleId === "dsaf/hardcoded-color"), `R82 #1 CSS (${tier}): expected hardcoded-color`);
        assert.ok(res.active.some((f) => f.ruleId === "dsaf/important-override"), `R82 #1 CSS (${tier}): expected important-override`);
        if (tier === "all") {
          assert.ok(res.active.some((f) => f.ruleId === "dsaf/no-transition-all"), "R82 #1 CSS (all): expected no-transition-all");
        }
      }
      const r82Scss = `.card { font: #{$x} / 1.5 'a/ /*'; color: #ff00aa; margin: 10px !important; }\n`;
      for (const tier of ["all", "reflex"]) {
        const res = scanUiContent(r82Scss, "r82-interp.scss", { tier });
        assert.ok(res.active.some((f) => f.ruleId === "dsaf/hardcoded-color"), `R82 #1 SCSS (${tier}): expected hardcoded-color`);
        assert.ok(res.active.some((f) => f.ruleId === "dsaf/important-override"), `R82 #1 SCSS (${tier}): expected important-override`);
      }

      // Round 83 #2 & #3: Floor must scan styled.attrs(...) style/css/sx AND skip TS generics before .attrs/.withConfig
      const r83AttrsObj = [
        'import styled from "styled-components";',
        'export const X = styled.div.attrs({',
        '  style: { color: "#ff00aa", transition: "all 0.2s", width: "100vw", outline: "none" }',
        '})`padding: 4px;`;',
        "",
      ].join("\n");
      const r83AttrsRes = scanUiContent(r83AttrsObj, "r83-attrs-obj.tsx", { tier: "all" });
      assert.equal(r83AttrsRes.counts.floor, 3, `R83 #2 obj: expected 3 floor defects, got ${JSON.stringify(r83AttrsRes.active)}`);
      assert.equal(r83AttrsRes.counts.reflex, 1);

      const r83AttrsFn = [
        'import styled from "styled-components";',
        'export const Y = styled(Button).attrs((p) => ({',
        '  style: { transition: "all 0.2s", width: "100vw", outline: "none" }',
        '}))`padding: 4px;`;',
        "",
      ].join("\n");
      assert.equal(scanUiContent(r83AttrsFn, "r83-attrs-fn.tsx", { tier: "all" }).counts.floor, 3, "R83 #2 fn: expected 3 floor defects");

      const r83AttrsStr = [
        'import styled from "styled-components";',
        'export const Z = styled.div.attrs({',
        '  style: "transition: all 0.2s; width: 100vw; outline: none; color: #ff00aa;"',
        '})`padding: 4px;`;',
        "",
      ].join("\n");
      const r83StrRes = scanUiContent(r83AttrsStr, "r83-attrs-str.tsx", { tier: "all" });
      assert.equal(r83StrRes.counts.floor, 3, "R83 #2 string style: expected 3 floor defects");
      assert.equal(r83StrRes.counts.reflex, 1);

      const r83AttrsSafeProp = 'export const Img = styled.img.attrs({ width: "100vw", alt: "hero" })`display: block;`;\n';
      assert.equal(scanUiContent(r83AttrsSafeProp, "r83-attrs-neg.tsx", { tier: "all" }).active.length, 0, "R83 #2 negative: non-style HTML prop width must not trigger");

      const r83TsGenAttrs = [
        'import styled from "styled-components";',
        'export const B = styled.div<{ $big?: boolean }>.attrs({',
        '  style: { color: "#ff00aa", width: "100vw", "--tok": "#123456" }',
        '})`transition: all 0.2s; --priv: #654321; background: #112233 !important;`;',
        'export const W = styled(Button)<{ $big?: boolean }>.withConfig({ shouldForwardProp: () => true })`',
        '  transition: all 0.2s;',
        '  color: #ff00aa !important;',
        '`;',
        "",
      ].join("\n");
      const r83GenRes = scanUiContent(r83TsGenAttrs, "r83-tsgen-chain.tsx", { tier: "all" });
      assert.equal(r83GenRes.counts.floor, 3, `R83 #3: expected 3 floor defects, got ${JSON.stringify(r83GenRes.active)}`);
      assert.equal(
        r83GenRes.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length,
        3,
        `R83 #3: expected 3 hardcoded-color hits (not custom props), got ${JSON.stringify(r83GenRes.active)}`
      );
      assert.equal(r83GenRes.active.filter((f) => f.ruleId === "dsaf/important-override").length, 2);

      // Round 84 #5: Reflex must ignore .withConfig metadata and non-style keys in .attrs(...)
      const r84NonStyleSrc = [
        'const Link = styled.a.attrs({ href: "#bad", title: "Urgent !important" })`color: inherit;`;',
        'const Card = styled.div.withConfig({ displayName: "Card #bad", componentId: "sc-#123456" })`display: block;`;',
        'const Box = styled.div.attrs({ className: "bg-[#112233] p-[12px]" })`display: block;`;',
        "",
      ].join("\n");
      assert.equal(
        scanUiContent(r84NonStyleSrc, "r84-nonstyle.tsx", { tier: "all" }).active.length,
        0,
        "R84 #5: non-style .attrs and .withConfig metadata must produce 0 findings"
      );

      // Round 84 #1 (HIGH-1) & #3 (MEDIUM-2): JSX apostrophes inside styled/sx/style-jsx and HTML href=//host without slash
      const r84Box = [
        "const Box = styled.div`",
        "  ${() => <span>Don't</span>}",
        "  --priv: #123456;",
        "  color: #ff00aa !important;",
        "  outline: none !important;",
        "`;",
        "",
      ].join("\n");
      const r84BoxRes = scanUiContent(r84Box, "Box.tsx", { tier: "all" });
      assert.equal(r84BoxRes.counts.floor, 1, `R84 HIGH-1 Box: ${JSON.stringify(r84BoxRes.active)}`);
      assert.equal(r84BoxRes.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 1);
      assert.equal(r84BoxRes.active.filter((f) => f.ruleId === "dsaf/important-override").length, 2);

      const r84Btn = [
        "const Btn = styled((props) => <button {...props}>Don't click</button>)`",
        "  /* dsaf-ignore dsaf/important-override -- legacy specificity override */",
        "  color: #ff00aa !important;",
        "  outline: none;",
        "`;",
        "",
      ].join("\n");
      const r84BtnRes = scanUiContent(r84Btn, "Btn.tsx", { tier: "all" });
      assert.equal(r84BtnRes.counts.floor, 1, `R84 HIGH-1 Btn: ${JSON.stringify(r84BtnRes.active)}`);
      assert.equal(r84BtnRes.active.filter((f) => f.ruleId === "dsaf/important-override").length, 0);
      assert.equal(r84BtnRes.waived.filter((f) => f.ruleId === "dsaf/important-override").length, 1);

      const r84StyleJsx = [
        "export const D = () => (",
        "  <style jsx>{`",
        "    ${() => <><span>Don't</span><span>It's ok</span></>}",
        "    .real { outline: none; }",
        "  `}</style>",
        ");",
        "",
      ].join("\n");
      const r84StyleJsxRes = scanUiContent(r84StyleJsx, "D.tsx", { tier: "all" });
      assert.equal(r84StyleJsxRes.counts.floor, 1);
      assert.match(r84StyleJsxRes.active[0].message, /on `\.real`/);

      const r84HtmlProto = '<link rel=dns-prefetch href=//cdn.example.com><button style="outline: none; color: #ff00aa">X</button>\n';
      for (const [fn, src] of [
        ["r84.html", r84HtmlProto],
        ["r84.vue", `<template>${r84HtmlProto}</template>\n`],
      ]) {
        const res = scanUiContent(src, fn, { tier: "all" });
        assert.equal(res.counts.floor, 1, `R84 #3 (${fn}): expected outline-none finding`);
        assert.equal(res.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 1);
      }

      // Round 85 #1: .attrs((props) => ({ style: ... })) arrow object return must trigger Reflex and honor waivers
      const r85AttrsSrc = [
        'import styled from "styled-components";',
        "export const X = styled.div.attrs((props) => ({",
        '  style: { color: "#ff00aa !important", outline: "none", width: "100vw" },',
        "}))`display: block;`;",
        "",
      ].join("\n");
      const r85AttrsRes = scanUiContent(r85AttrsSrc, "r85-attrs.tsx", { tier: "all" });
      assert.equal(r85AttrsRes.counts.floor, 2);
      assert.equal(r85AttrsRes.counts.reflex, 2);

      const r85AttrsWaivedSrc = [
        'import styled from "styled-components";',
        "export const X = styled.div.attrs((props) => ({",
        "  // dsaf-ignore dsaf/hardcoded-color -- custom chart badge accent",
        '  style: { color: "#ff00aa" },',
        "}))`display: block;`;",
        "",
      ].join("\n");
      const r85AttrsWaivedRes = scanUiContent(r85AttrsWaivedSrc, "r85-attrs-w.tsx", { tier: "all", reportUnusedIgnores: true });
      assert.equal(r85AttrsWaivedRes.active.length, 0);
      assert.equal(r85AttrsWaivedRes.waived.length, 1);
      assert.equal(r85AttrsWaivedRes.unusedIgnores.length, 0);

      // Round 85 #2: --tok custom property decls inside nested ${...} strings/templates must be blanked
      for (const [fn, src] of [
        ["r85-t1.tsx", 'const A = styled.div`${(p) => p.on ? `--tok: #123456 !important;` : ""}`;'],
        ["r85-t2.tsx", 'const B = css`${(p) => p.on ? `--tok: rgb(1,2,3) !important;` : ""}`;'],
        ["r85-t3.tsx", '<div style={`${on ? "--tok: #123456 !important;" : ""}`} />'],
        ["r85-t4.vue", '<template><div :style="`${on ? \'--tok: #123456 !important;\' : \'\'}`">x</div></template>'],
      ]) {
        const res = scanUiContent(src, fn, { tier: "all" });
        assert.equal(res.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 0, `R85 #2 (${fn}) hardcoded-color`);
        assert.equal(res.active.filter((f) => f.ruleId === "dsaf/important-override").length, 0, `R85 #2 (${fn}) important-override`);
      }
      const r85RealTpl = scanUiContent('const A = styled.div`${(p) => p.on ? `color: #ff00aa !important;` : ""}`;', "r85-real.tsx", { tier: "all" });
      assert.equal(r85RealTpl.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 1);
      assert.equal(r85RealTpl.active.filter((f) => f.ruleId === "dsaf/important-override").length, 1);

      // Round 85 #4: Vue :class / v-bind:class inline waivers
      const r85VueClass = [
        "<template>",
        '  <div :class="[',
        "    /* dsaf-ignore dsaf/tailwind-arbitrary -- active badge color from theme */",
        "    on && 'bg-[#ff00aa]'",
        '  ]">hi</div>',
        "</template>",
        "",
      ].join("\n");
      const r85VueRes = scanUiContent(r85VueClass, "r85-class.vue", { tier: "all", reportUnusedIgnores: true });
      assert.equal(r85VueRes.active.length, 0);
      assert.equal(r85VueRes.waived.length, 1);
      assert.equal(r85VueRes.unusedIgnores.length, 0);

      // Round 85 #5: untagged backtick template waiver inside ${...} of styled template
      const r85UntaggedTpl = [
        'import styled from "styled-components";',
        "export const X = styled.div`",
        '  ${(p) => p.hot ? `/* dsaf-ignore dsaf/hardcoded-color -- custom hot state color */ color: #ff00aa;` : ""}',
        "`;",
        "",
      ].join("\n");
      const r85UntaggedRes = scanUiContent(r85UntaggedTpl, "r85-tpl-w.tsx", { tier: "all", reportUnusedIgnores: true });
      assert.equal(r85UntaggedRes.active.length, 0);
      assert.equal(r85UntaggedRes.waived.length, 1);
      assert.equal(r85UntaggedRes.unusedIgnores.length, 0);

      // Round 86 A3 HIGH-1: JSX apostrophe inside .attrs(...) & nested object spans must not swallow style entries
      const r86HookJsxApos = [
        'import styled from "styled-components";',
        "export const Card = styled.div.attrs(() => ({",
        "  badge: <span>Don't</span>,",
        "  // dsaf-ignore dsaf/important-override -- approved override for chart overlay",
        '  style: { color: "#ff00aa !important" },',
        "}))`display: block;`;",
        "export const NonStyle = styled.div.attrs(() => ({",
        "  badge: <span>Don't</span>,",
        '  title: "#445566 !important",',
        "}))`display: block;`;",
        "export function Panel() {",
        '  return <div style={{ "--tok": <span>Don\'t</span>, variants: { nested: { badge: <span>Don\'t</span>, color: "#112233" } } }} />;',
        "}",
        "",
      ].join("\n");
      const r86HookAposRes = scanUiContent(r86HookJsxApos, "r86-hook-apos.tsx", { tier: "all", reportUnusedIgnores: true });
      assert.equal(r86HookAposRes.waived.filter((f) => f.ruleId === "dsaf/important-override").length, 1);
      assert.equal(r86HookAposRes.unusedIgnores.length, 0);
      assert.ok(r86HookAposRes.active.some((f) => f.ruleId === "dsaf/hardcoded-color" && f.message.includes("#ff00aa")));
      assert.ok(r86HookAposRes.active.some((f) => f.ruleId === "dsaf/hardcoded-color" && f.message.includes("#112233")));
      assert.ok(!r86HookAposRes.active.some((f) => f.message.includes("#445566")));

      // Round 86 A4 MEDIUM-1: parenthesized CSS-in-JS calls custom props & @apply parity
      const r86HookParen = [
        'import styled, { css, createGlobalStyle, keyframes } from "styled-components";',
        'const A = styled("div")(`--tok: #123456 !important; color: #ff00aa;`);',
        'const B = css(`--tok: #123456 !important; @apply bg-[#aa00bb];`);',
        'const C = css("--tok: #123456 !important; color: #bb00cc;");',
        'const D = createGlobalStyle(`--tok: #123456 !important;`);',
        'const E = keyframes(`from { --tok: #123456 !important; }`);',
        "",
      ].join("\n");
      const r86HookParenRes = scanUiContent(r86HookParen, "r86-hook-paren.tsx", { tier: "all" });
      assert.ok(!r86HookParenRes.active.some((f) => f.message.includes("#123456")));
      assert.ok(r86HookParenRes.active.some((f) => f.ruleId === "dsaf/hardcoded-color" && f.message.includes("#ff00aa")));
      assert.ok(r86HookParenRes.active.some((f) => f.ruleId === "dsaf/tailwind-arbitrary" && f.message.includes("bg-[#aa00bb]")));
      assert.ok(r86HookParenRes.active.some((f) => f.ruleId === "dsaf/hardcoded-color" && f.message.includes("#bb00cc")));
    }
  });

  section("r87", () => {
    // Round 87 regressions: [A3 M-1] var(--100vw)/var(--all), [A3 M-2] same-@apply focus ordering + !,
    // [A3 M-3] preserve co-located PostToolUse hooks, [A2 L-3] @import supports(...), [A4 L-3] Custom Style=
    {
      const r87TwSafe = '<div className="w-[var(--100vw)] max-w-[var(--drawer-100vw)] [width:var(--my_100vw)] w-[var(--100vw-2)] transition-[var(--all-props)]" />\n';
      const r87TwSafeRes = scanUiContent(r87TwSafe, "r87-var-100vw.tsx", { tier: "all" });
      assert.equal(r87TwSafeRes.counts.floor, 0, `R87 A3-M1 safe var(--100vw): ${JSON.stringify(r87TwSafeRes.active)}`);
      assert.equal(
        scanUiContent(".a { @apply [width:var(--my_100vw)]; }\n", "r87-apply-100vw.css", { tier: "floor" }).counts.floor,
        0,
        "R87 A3-M1 @apply custom prop containing 100vw must pass"
      );

      const r87TwFail = '<div className="w-[var(--x,100vw)] w-[calc(100%_-_100vw)] transition-[var(--t,all)]" />\n';
      const r87TwFailRes = scanUiContent(r87TwFail, "r87-var-fallback-100vw.tsx", { tier: "all" });
      assert.equal(r87TwFailRes.counts.floor, 3, `R87 A3-M1 fallback 100vw/all: ${JSON.stringify(r87TwFailRes.active)}`);
      assert.equal(r87TwFailRes.active.filter((f) => f.ruleId === "dsaf/no-100vw").length, 2);
      assert.equal(r87TwFailRes.active.filter((f) => f.ruleId === "dsaf/no-transition-all").length, 1);

      const r87ApplySafeCss = [
        ".ok-ring:focus-visible { outline: none; @apply ring-0 ring-2 ring-blue-500; }",
        ".ok-border:focus-visible { outline: none; @apply border-0 border-2 border-blue-500; }",
        ".ok-important:focus-visible { outline: none; @apply shadow-none ring-2! ring-blue-500!; }",
        ".ok-inset:focus-visible { outline: none; @apply inset-ring-0 inset-ring-2 inset-ring-blue-500; }",
        ".ok-shadow:focus-visible { outline: none; @apply shadow-none shadow-[0_0_0_2px_blue]; }",
        ".ok-ring-imp { @apply outline-none focus-visible:ring-0! focus-visible:ring-2!; }",
        "",
      ].join("\n");
      const r87ApplySafeRes = scanUiContent(r87ApplySafeCss, "r87-apply-safe.css", { tier: "floor" });
      assert.equal(r87ApplySafeRes.counts.floor, 0, `R87 A3-M2 same-@apply upgrade should pass: ${JSON.stringify(r87ApplySafeRes.active)}`);

      const r87ApplyFailCss = [
        ".bad-ring:focus-visible { outline: none; @apply ring-2 ring-blue-500 ring-0; }",
        ".bad-border:focus-visible { outline: none; @apply border-2 border-blue-500 border-0; }",
        ".bad-shadow:focus-visible { outline: none; @apply shadow-[0_0_0_2px_blue] shadow-none; }",
        ".bad-later-css:focus-visible { outline: none; @apply ring-0 ring-2; box-shadow: none; }",
        "",
      ].join("\n");
      const r87ApplyFailRes = scanUiContent(r87ApplyFailCss, "r87-apply-fail.css", { tier: "floor" });
      assert.equal(r87ApplyFailRes.counts.floor, 4, `R87 A3-M2 reversed @apply strip must fail: ${JSON.stringify(r87ApplyFailRes.active)}`);

      for (const [agent, relCfg] of [
        ["claude", ".claude/settings.json"],
        ["codex", ".codex/hooks.json"],
      ]) {
        const proj = join(scratch, `r87-hook-${agent}`);
        const cfgFile = join(proj, relCfg);
        mkdirSync(dirname(cfgFile), { recursive: true });
        writeFileSync(
          cfgFile,
          JSON.stringify({
            hooks: {
              PostToolUse: [
                {
                  matcher: "Edit|Write",
                  hooks: [
                    { type: "command", command: "npx prettier --write" },
                    { type: "command", command: "node old/dsaf-hook.mjs stdin" },
                    { type: "command", command: "npx eslint --fix" },
                    { type: "command", command: "npx @cyberskill/dsaf hook stdin" },
                  ],
                },
                {
                  matcher: "Bash",
                  hooks: [{ type: "command", command: "echo audit" }],
                },
              ],
            },
          })
        );
        mkdirSync(join(proj, "old"));
        writeFileSync(join(proj, "old/dsaf-hook.mjs"), "");
        const instRes = installAgentHook({ agent, dir: proj });
        const after = JSON.parse(readFileSync(instRes.file, "utf8"));
        assert.equal(after.hooks.PostToolUse.length, 2, `R87 A3-M3 (${agent}): must preserve unrelated matchers`);
        const ewHooks = after.hooks.PostToolUse[0].hooks;
        // R14-agent-15: different DSAF entries are the user's: each stays in its place.
        assert.deepEqual(ewHooks.map((h) => h.command), ["npx prettier --write", "node old/dsaf-hook.mjs stdin", "npx eslint --fix", "npx @cyberskill/dsaf hook stdin"], `R87 A3-M3 (${agent})`);
      }

      const r87ImportCss = [
        '@import url("https://example.com/a.css") supports(color: oklch(0.6 0.2 240));',
        '@import "./b.css" supports((display: flex) and (color: #dead00));',
        ".real { color: #ff00aa; }",
        "",
      ].join("\n");
      const r87ImportRes = scanUiContent(r87ImportCss, "r87-import.css", { tier: "all" });
      assert.deepEqual(
        r87ImportRes.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").map((f) => f.message),
        r87ImportRes.active.filter((f) => f.ruleId === "dsaf/hardcoded-color" && f.message.includes("#ff00aa")).map((f) => f.message),
        `R87 A2-L3 @import supports() must not leak colors: ${JSON.stringify(r87ImportRes.active)}`
      );
      assert.equal(r87ImportRes.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 1);

      const r87TsxProp = '<Custom Style={{ color: "#dead00", background: "#bad123 !important" }} Style="width: 100vw; color: #dead00 !important" />\n';
      const r87TsxRes = scanUiContent(r87TsxProp, "r87-custom-style.tsx", { tier: "all" });
      assert.equal(r87TsxRes.active.length, 0, `R87 A4-L3 TSX Style prop must be ignored: ${JSON.stringify(r87TsxRes.active)}`);

      const r87HtmlAttr = '<div STYLE="width: 100vw; color: #dead00 !important">x</div>\n';
      const r87HtmlRes = scanUiContent(r87HtmlAttr, "r87-html-style.html", { tier: "all" });
      assert.equal(r87HtmlRes.counts.floor, 1, `R87 A4-L3 HTML STYLE attr floor: ${JSON.stringify(r87HtmlRes.active)}`);
      assert.ok(r87HtmlRes.active.some((f) => f.ruleId === "dsaf/hardcoded-color"));
      assert.ok(r87HtmlRes.active.some((f) => f.ruleId === "dsaf/important-override"));
    }
  });

  section("r89", () => {
    // Round 89 regressions: combinator/descendant implicit-* :focus-visible selectors + color(from ...) end-to-end
    {
      for (const [label, cssSrc] of [
        ["descendant", ".btn:focus { outline: none; }\n.btn :focus-visible { outline: 2px solid var(--c); }\n"],
        ["child", ".btn:focus { outline: none; }\n.btn > :focus-visible { outline: 2px solid var(--c); }\n"],
        ["adj-sibling", ".btn:focus { outline: none; }\n.btn + :focus-visible { outline: 2px solid var(--c); }\n"],
        ["gen-sibling", ".btn:focus { outline: none; }\n.btn ~ :focus-visible { outline: 2px solid var(--c); }\n"],
        ["descendant-is", ".btn:focus { outline: none; }\n.btn :is(:focus-visible) { outline: 2px solid var(--c); }\n"],
        ["descendant-not", ".btn:focus { outline: none; }\n.btn :not(.x):focus-visible { outline: 2px solid var(--c); }\n"],
        ["css-nesting", ".btn {\n  &:focus { outline: none; }\n  & :focus-visible { outline: 2px solid var(--c); }\n}\n"],
      ]) {
        const res = scanUiContent(cssSrc, `r89-${label}.css`, { tier: "floor" });
        assert.equal(res.counts.floor, 1, `R89 A3-H1 (${label}): descendant :focus-visible must NOT cover parent :focus`);
      }

      const r89FpSupp = [
        ".btn:focus { outline: none; }",
        ".btn:focus-visible { outline: 2px solid var(--c); }",
        ".btn :focus-visible { outline: none !important; }",
        "",
      ].join("\n");
      const r89FpSuppRes = scanUiContent(r89FpSupp, "r89-fp-supp.css", { tier: "floor" });
      assert.equal(r89FpSuppRes.counts.floor, 1, "R89 A3-H1: only naked descendant rule (line 3) may fail, not parent :focus");
      assert.equal(r89FpSuppRes.active[0].line, 3);

      const r89FpSuppSafe = [
        ".btn:focus { outline: none; }",
        ".btn:focus-visible { outline: 2px solid var(--c); }",
        ".btn :focus-visible { outline: none !important; box-shadow: 0 0 0 2px var(--c); }",
        "",
      ].join("\n");
      assert.equal(
        scanUiContent(r89FpSuppSafe, "r89-fp-supp-safe.css", { tier: "floor" }).counts.floor,
        0,
        "R89 A3-H1: descendant :focus-visible reset must NOT suppress parent :focus-visible"
      );

      const r89DescPair = [
        ".btn :focus { outline: none; }",
        ".btn :focus-visible { outline: 2px solid var(--c); }",
        "",
      ].join("\n");
      assert.equal(
        scanUiContent(r89DescPair, "r89-desc-pair.css", { tier: "floor" }).counts.floor,
        0,
        "R89 A3-H1: matching descendant :focus / :focus-visible pair must remain valid"
      );

      const r89HookColor = scanUiContent(
        ".btn { background: color(from rgb(255, 0, 128) srgb r g b / 0.5); color: color(from var(--brand) srgb r g b / 0.5); }\n",
        "r89-color-from.css",
        { tier: "all" }
      );
      assert.equal(
        r89HookColor.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length,
        1,
        `R89 A4-M1 hook color(from): ${JSON.stringify(r89HookColor.active)}`
      );
    }
  });

  section("r90", () => {
    // Round 90 regressions: nested CSS-in-JS calls, attrs custom-prop blanking, dynamic box-shadow focus layers, and tokenized TW arbitrary colors
    {
      // R90 A3-H2: nested css()/keyframes() inside styled templates and outer styled/css calls + .attrs with object call
      const r90NestA = scanUiContent(
        'export const A = styled.button`${({ active }) => active && css({ outline: "none", transition: "all 200ms" })}`;\n',
        "r90-nest-a.tsx",
        { tier: "floor" }
      );
      assert.equal(r90NestA.active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").length, 1, `R90 A3-H2 A outline: ${JSON.stringify(r90NestA.active)}`);
      assert.equal(r90NestA.active.filter((f) => f.ruleId === "dsaf/no-transition-all").length, 1, `R90 A3-H2 A trans: ${JSON.stringify(r90NestA.active)}`);

      const r90SafeA = scanUiContent(
        'export const SafeA = styled.button`&:focus-visible { box-shadow: 0 0 0 2px var(--focus); } ${({ active }) => active && css({ outline: "none" })}`;\n',
        "r90-safe-a.tsx",
        { tier: "floor" }
      );
      assert.equal(r90SafeA.active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").length, 0, `R90 A3-H2 SafeA: ${JSON.stringify(r90SafeA.active)}`);

      const r90NestB = scanUiContent(
        'export const B = styled.button({ "&:hover": css({ outline: "none", transition: "all 200ms" }) });\n',
        "r90-nest-b.tsx",
        { tier: "floor" }
      );
      assert.equal(r90NestB.active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").length, 1, `R90 A3-H2 B outline: ${JSON.stringify(r90NestB.active)}`);
      assert.equal(r90NestB.active.filter((f) => f.ruleId === "dsaf/no-transition-all").length, 1, `R90 A3-H2 B trans: ${JSON.stringify(r90NestB.active)}`);

      const r90NestC = scanUiContent(
        'export const C = styled.button(css("outline: none; transition: all 200ms;"));\n',
        "r90-nest-c.tsx",
        { tier: "floor" }
      );
      assert.equal(r90NestC.active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").length, 1, `R90 A3-H2 C outline: ${JSON.stringify(r90NestC.active)}`);
      assert.equal(r90NestC.active.filter((f) => f.ruleId === "dsaf/no-transition-all").length, 1, `R90 A3-H2 C trans: ${JSON.stringify(r90NestC.active)}`);

      const r90NestD = scanUiContent(
        'export const D = styled.button(css`${({ active }) => active && css({ outline: "none" })}`);\n',
        "r90-nest-d.tsx",
        { tier: "floor" }
      );
      assert.equal(r90NestD.active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").length, 1, `R90 A3-H2 D: ${JSON.stringify(r90NestD.active)}`);

      const r90NestE = scanUiContent(
        'export const E = styled.div.attrs({ style: "outline: none;" })({ color: "var(--c)" });\n',
        "r90-nest-e.tsx",
        { tier: "floor" }
      );
      assert.equal(r90NestE.active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").length, 1, `R90 A3-H2 E: ${JSON.stringify(r90NestE.active)}`);

      const r90JsxCss = scanUiContent('<div tabIndex={0} css={css({ outline: "none" })} />\n', "r90-jsx-css.tsx", { tier: "floor" });
      assert.equal(r90JsxCss.active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").length, 1, `R90 A3-H2 JSX css dedupe: ${JSON.stringify(r90JsxCss.active)}`);

      // R90 A3-M3: styled.div.attrs custom-prop blanking in dsaf-hook
      const r90AttrsOk = scanUiContent(
        [
          'export const A = styled.div.attrs({ style: "--tok: #112233; color: var(--tok);" })`color: var(--tok);`;',
          'export const B = styled.div.attrs({ css: "--tok: #112233; color: var(--tok);" })`color: var(--tok);`;',
          "",
        ].join("\n"),
        "r90-attrs-ok.tsx",
        { tier: "all" }
      );
      assert.equal(r90AttrsOk.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 0, `R90 A3-M3 ok: ${JSON.stringify(r90AttrsOk.active)}`);

      const r90AttrsBad = scanUiContent(
        'export const C = styled.div.attrs({ style: "color: #112233;" })`color: var(--tok);`;\n',
        "r90-attrs-bad.tsx",
        { tier: "all" }
      );
      assert.equal(r90AttrsBad.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 1);

      // R90 A3-M4: dynamic width/color box-shadow focus layers in styled templates
      for (const [label, src, expectFloor] of [
        ["dyn-width-hex", "styled.button`&:focus { outline: none; box-shadow: 0 0 0 ${p => p.ringWidth} #2563eb; }`;\n", 0],
        ["static-str-2px", 'styled.button`&:focus { outline: none; box-shadow: 0 0 0 ${"2px"} var(--accent); }`;\n', 0],
        ["static-str-0px", 'styled.button`&:focus { outline: none; box-shadow: 0 0 0 ${"0px"} #2563eb; }`;\n', 1],
        ["four-zeros-color", "styled.button`&:focus { outline: none; box-shadow: 0 0 0 0 ${p => p.color}; }`;\n", 1],
        ["two-zeros-color", "styled.button`&:focus { outline: none; box-shadow: 0 0 ${p => p.color}; }`;\n", 1],
      ]) {
        const bsRes = scanUiContent(src, `r90-bs-${label}.tsx`, { tier: "floor" });
        assert.equal(bsRes.counts.floor, expectFloor, `R90 A3-M4 (${label}): expected floor=${expectFloor}, got ${JSON.stringify(bsRes.active)}`);
      }

      // R90 A2-M5: tokenized TW arbitrary color in dsaf-hook
      const r90TwTok = scanUiContent(
        'export const Ok = () => <div className="bg-[var(--a,#ff00aa)] text-[hsl(var(--primary,#ff00aa))]" />;\n',
        "r90-tw-tok.tsx",
        { tier: "all" }
      );
      assert.equal(r90TwTok.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length, 0);
      assert.equal(r90TwTok.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 0);

      const r90TwBad = scanUiContent(
        'export const Bad = () => <div className="bg-[linear-gradient(var(--a),#ff00aa)]" />;\n',
        "r90-tw-bad.tsx",
        { tier: "all" }
      );
      assert.equal(r90TwBad.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length, 1);

      // R91 A3-M1 & A3-M2: negated focus selectors/variants & Headless UI data-[focus-visible]/data-[focused] states
      for (const [label, cls] of [
        ["not-focus", "not-focus:outline-none"],
        ["not-[:focus]", "not-[:focus]:outline-none"],
        ["not-(:focus)", "not-(:focus):outline-none"],
        ["not-focus-within", "not-focus-within:outline-none"],
        ["arb not(:focus)", "[&:not(:focus)]:outline-none"],
        ["arb focus:not(fv)", "[&:focus:not(:focus-visible)]:outline-none"],
      ]) {
        const res = scanUiContent(`export const X = () => <button aria-label="Test" className="${cls}" />;\n`, `r91-not-${label}.tsx`, { tier: "floor" });
        assert.equal(res.counts.floor, 0, `R91 A3-M1 TW (${label}): ${JSON.stringify(res.active)}`);
      }
      assert.equal(
        scanUiContent(".btn:not(:focus) { outline: none; }\n.btn:not(:focus-within) { outline: none; }\n", "r91-not.css", { tier: "floor" }).counts.floor,
        0,
        "R91 A3-M1: CSS :not(:focus) and :not(:focus-within) must pass"
      );
      assert.equal(
        scanUiContent(".card:not(:focus) .btn { outline: none; }\n", "r91-anc-not.css", { tier: "floor" }).counts.floor,
        1,
        "R91 A3-M1 negative: ancestor .card:not(:focus) must NOT excuse subject .btn outline: none"
      );

      for (const [label, cssSrc] of [
        ["[data-focus-visible] box-shadow", "button[data-focus-visible] { outline: none; box-shadow: 0 0 0 2px var(--ring); }\n"],
        ["[data-focused] box-shadow", ".item[data-focused] { outline: 0; box-shadow: 0 0 0 2px var(--ring); }\n"],
        ["base+sibling [data-focus-visible]", ".item { outline: 0; }\n.item[data-focus-visible] { box-shadow: 0 0 0 2px var(--ring); }\n"],
        ["base+sibling [data-focus-visible=true]", '.item { outline: 0; }\n.item[data-focus-visible="true"] { outline: 2px solid var(--ring); }\n'],
        ["base+sibling [data-focused] bg", ".item { outline: 0; }\n.item[data-focused] { background: #eef1f5; }\n"],
      ]) {
        const res = scanUiContent(cssSrc, `r91-df-css-ok-${label}.css`, { tier: "floor" });
        assert.equal(res.counts.floor, 0, `R91 A3-M2 CSS ok (${label}): ${JSON.stringify(res.active)}`);
      }
      for (const [label, cssSrc] of [
        ["naked [data-focus-visible]", "button[data-focus-visible] { outline: none; }\n"],
        ["[data-focus-visible=false]", 'button[data-focus-visible="false"] { outline: none; box-shadow: 0 0 0 2px var(--ring); }\n'],
        ["!important sup", ".btn { outline: none !important; }\n.btn[data-focus-visible] { outline: 2px solid var(--ring); }\n"],
        ["data-focus-visible bg-only", ".btn { outline: none; }\n.btn[data-focus-visible] { background: #eef1f5; }\n"],
        ["negated :not([data-focus-visible])", "button:not([data-focus-visible]) { outline: none; box-shadow: 0 0 0 2px var(--ring); }\n"],
      ]) {
        const res = scanUiContent(cssSrc, `r91-df-css-bad-${label}.css`, { tier: "floor" });
        assert.equal(res.counts.floor, 1, `R91 A3-M2 CSS bad (${label}): ${JSON.stringify(res.active)}`);
      }

      for (const [label, cls] of [
        ["data-[focus-visible]", "data-[focus-visible]:outline-none data-[focus-visible]:ring-2"],
        ["data-[focused]", "data-[focused]:outline-none data-[focused]:ring-2"],
        ["data-focus-visible", "data-focus-visible:outline-none data-focus-visible:ring-2"],
        ["bare outline+data-fv ring", "outline-none data-[focus-visible]:ring-2"],
        ["dark+data-[focus-visible]", "dark:data-[focus-visible]:outline-none dark:data-[focus-visible]:ring-2"],
        ["arb [&[data-focus-visible]]", "[&[data-focus-visible]]:outline-none [&[data-focus-visible]]:ring-2"],
        ["target [&_[data-focus-visible]]", "[&_[data-focus-visible]]:outline-none [&_[data-focus-visible]]:ring-2"],
        ["group-data-[focus-visible]", "group-data-[focus-visible]:outline-none group-data-[focus-visible]:ring-2"],
      ]) {
        const res = scanUiContent(`export const X = () => <button aria-label="Test" className="${cls}" />;\n`, `r91-df-tw-ok-${label}.tsx`, { tier: "floor" });
        assert.equal(res.counts.floor, 0, `R91 A3-M2 TW ok (${label}): ${JSON.stringify(res.active)}`);
      }
      for (const [label, cls] of [
        ["naked data-[focus-visible]", "data-[focus-visible]:outline-none"],
        ["mismatched hover ring", "data-[focus-visible]:outline-none hover:ring-2"],
        ["data-[focus-visible=false]", "data-[focus-visible=false]:outline-none data-[focus-visible=false]:ring-2"],
      ]) {
        const res = scanUiContent(`export const X = () => <button aria-label="Test" className="${cls}" />;\n`, `r91-df-tw-bad-${label}.tsx`, { tier: "floor" });
        assert.equal(res.counts.floor, 1, `R91 A3-M2 TW bad (${label}): ${JSON.stringify(res.active)}`);
      }

      // R92 A3-L1: <svg> inside CSS-in-JS tagged template ${...} interpolation must keep dsaf/tailwind-arbitrary in Reflex mode
      const r92SvgInTpl = scanUiContent(
        'export const B = styled.div`${() => <svg className="bg-[#ff00aa]" fill="#112233" />}`;\n',
        "r92-svg-in-tpl.tsx",
        { tier: "reflex" }
      );
      assert.equal(
        r92SvgInTpl.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length,
        1,
        `R92 A3-L1: expected 1 dsaf/tailwind-arbitrary finding on SVG inside styled template, got ${JSON.stringify(r92SvgInTpl.active)}`
      );
      assert.equal(
        r92SvgInTpl.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length,
        0,
        "R92 A3-L1: SVG fill attribute must stay masked from dsaf/hardcoded-color"
      );

      const r92SvgPadInTpl = scanUiContent(
        'export const C = styled.div`${() => <svg className="p-[13px]" />}`;\n',
        "r92-svg-pad-in-tpl.tsx",
        { tier: "reflex" }
      );
      assert.equal(r92SvgPadInTpl.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length, 1);

      const r92SvgSafeInTpl = scanUiContent(
        'export const Ok = styled.div`${() => <svg className="before:content-[\'#ff00aa\']" fill="#112233" />}`;\n',
        "r92-svg-safe-in-tpl.tsx",
        { tier: "reflex" }
      );
      assert.equal(r92SvgSafeInTpl.active.length, 0);

      // R94 A3-L1: broken .css symlink or .css-named directory in node_modules/**/dist must not abort sibling .css discovery
      const r94Tmp = mkdtempSync(join(tmpdir(), "dsaf-r94-hook-"));
      try {
        for (const [pkgLabel, pkgSub] of [
          ["unscoped", ["design-system", "dist"]],
          ["scoped", ["@acme", "ui-kit", "dist"]],
        ]) {
          const pkgProj = join(r94Tmp, pkgLabel);
          const distDir = join(pkgProj, "node_modules", ...pkgSub);
          mkdirSync(distDir, { recursive: true });
          mkdirSync(join(pkgProj, "src"), { recursive: true });
          try {
            symlinkSync("/nonexistent/dsaf-r94-missing-target.css", join(distDir, "a-broken.css"));
          } catch {}
          mkdirSync(join(distDir, "b-dir.css"), { recursive: true });
          writeFileSync(join(distDir, "z-tokens.css"), ".ds-btn:focus-visible { outline: 2px solid var(--focus, #1d4ed8); }\n");
          const btnCss = join(pkgProj, "src", "btn.css");
          writeFileSync(btnCss, ".ds-btn { outline: none; }\n");
          const extBlocks = discoverExternalDsCss(join(pkgProj, "src"));
          assert.ok(
            extBlocks.some((b) => String(b.source || "").endsWith(join(...pkgSub, "z-tokens.css"))),
            `R94 A3-L1 (${pkgLabel}): z-tokens.css must still be discovered past broken symlink/.css dir`
          );
          const chk = checkTarget(btnCss, { tier: "floor" });
          assert.equal(
            chk.counts.floor,
            0,
            `R94 A3-L1 (${pkgLabel}): Floor focus suppression must pass via sibling z-tokens.css, got ${JSON.stringify(chk.active)}`
          );
        }
      } finally {
        rmSync(r94Tmp, { recursive: true, force: true });
      }

      // R94 A3-M1: dynamic tokenized functional color expressions must pass without hardcoded-color false positives
      for (const [label, code, file] of [
        ["styled-rgba", 'export const A = styled.div`background: rgba(${themeToken}, 0.5);`;\n', "r94-dyn1.tsx"],
        ["styled-oklch", 'export const B = styled.div`color: oklch(${lchToken} / 0.5);`;\n', "r94-dyn2.tsx"],
        ["styled-colormix", 'export const C = styled.div`border-color: color-mix(in srgb, ${tok}, transparent);`;\n', "r94-dyn3.tsx"],
        ["style-jsx", 'export const D = () => <style jsx>{`.card { background: rgba(${tok}, 0.5); }`}</style>;\n', "r94-dyn4.tsx"],
        ["jsx-inline-style", 'export const E = () => <div style={{ color: `rgba(${tok}, 0.5)` }} />;\n', "r94-dyn5.tsx"],
        ["styled-obj-fn", 'export const F = styled.div(() => ({ color: `rgba(${tok}, 0.5)` }));\n', "r94-dyn6.tsx"],
        ["svelte-style-attr", '<div style="color: rgba({tok}, 0.5)"></div>\n', "r94-dyn7.svelte"],
      ]) {
        const res = scanUiContent(code, file, { tier: "reflex" });
        const hits = res.active.filter((f) => f.ruleId === "dsaf/hardcoded-color");
        assert.equal(hits.length, 0, `R94 A3-M1 ok (${label}): unexpected hardcoded-color ${JSON.stringify(hits)}`);
      }

      for (const [label, code, file, expectedSub] of [
        ["rgba-rgb-lit-dyn-alpha", 'export const X1 = styled.div`background: rgba(255, 0, 0, ${alpha});`;\n', "r94-bad1.tsx", "rgba(255, 0, 0, ${alpha})"],
        ["rgba-quoted-rgb-tpl", 'export const X2 = styled.div`background: rgba(${"255, 0, 0"}, 0.5);`;\n', "r94-bad2.tsx", null],
        ["rgba-ternary-lit-rgb", 'export const X3 = () => <div style={{ color: `rgba(${ok ? "255, 0, 0" : tok}, 0.5)` }} />;\n', "r94-bad3.tsx", null],
        ["rgba-numeric-lit-tpl", 'export const X4 = styled.div`background: rgba(${255}, 0, 0, 0.5);`;\n', "r94-bad4.tsx", null],
        ["colormix-tok-hex", 'export const X5 = styled.div`background: color-mix(in srgb, ${tok}, #ff00aa);`;\n', "r94-bad5.tsx", null],
        ["colormix-tok-rgb", 'export const X6 = styled.div`background: color-mix(in srgb, ${tok}, rgb(255, 0, 0));`;\n', "r94-bad6.tsx", null],
      ]) {
        const res = scanUiContent(code, file, { tier: "reflex" });
        const hits = res.active.filter((f) => f.ruleId === "dsaf/hardcoded-color");
        assert.equal(hits.length, 1, `R94 A3-M1 bad (${label}): expected 1 hardcoded-color, got ${JSON.stringify(hits)}`);
        if (expectedSub) {
          assert.ok(hits[0].message.includes(expectedSub), `R94 A3-M1 message (${label}): expected '${expectedSub}' in '${hits[0].message}'`);
        }
      }

      // R95 A3-H1: CSS-in-JS template ${...} interpolations compose focus replacements cleanly
      for (const [label, code] of [
        ["css tpl inside focus-visible", 'import styled, { css } from "styled-components";\nconst Btn = styled.button`\n  outline: none;\n  &:focus-visible { ${css`outline: 2px solid blue;`} }\n`;\n'],
        ["str lit inside focus-visible", 'import styled from "styled-components";\nconst Btn = styled.button`\n  outline: none;\n  &:focus-visible { ${"outline: 2px solid blue;"} }\n`;\n'],
        ["css tpl outline-none with outer focus-visible", 'import styled, { css } from "styled-components";\nconst Btn = styled.button`\n  ${css`outline: none;`}\n  &:focus-visible { outline: 2px solid blue; }\n`;\n'],
        ["str lit focus-visible rule", 'import styled from "styled-components";\nconst Btn = styled.button`\n  outline: none;\n  ${"&:focus-visible { outline: 2px solid blue; }"}\n`;\n'],
        ["css tpl focus-visible rule", 'import styled, { css } from "styled-components";\nconst Btn = styled.button`\n  outline: none;\n  ${css`&:focus-visible { outline: 2px solid blue; }`}\n`;\n'],
        ["css obj call inside focus-visible", 'import styled, { css } from "styled-components";\nconst Btn = styled.button`\n  outline: none;\n  &:focus-visible { ${css({ outline: "2px solid blue" })} }\n`;\n'],
      ]) {
        const res = scanUiContent(code, `r95-h1-ok-${label}.tsx`, { tier: "all" });
        assert.equal(res.counts.floor, 0, `R95 A3-H1 ok (${label}): ${JSON.stringify(res.active)}`);
      }
      for (const [label, code] of [
        ["conditional css tpl", 'import styled, { css } from "styled-components";\nconst Btn = styled.button`\n  outline: none;\n  &:focus-visible { ${(p: any) => p.show && css`outline: 2px solid blue;`} }\n`;\n'],
        ["hover only", 'import styled, { css } from "styled-components";\nconst Btn = styled.button`\n  ${css`outline: none;`}\n  &:hover { outline: 2px solid blue; }\n`;\n'],
        ["suppression inside focus-visible", 'import styled, { css } from "styled-components";\nconst Btn = styled.button`\n  &:focus-visible { ${css`outline: none;`} }\n`;\n'],
      ]) {
        const res = scanUiContent(code, `r95-h1-bad-${label}.tsx`, { tier: "floor" });
        assert.ok(res.counts.floor >= 1, `R95 A3-H1 bad (${label}): expected >=1 floor finding, got ${JSON.stringify(res.active)}`);
      }

      // R95 A3-H2: nested bracket Tailwind arbitrary utilities in Floor & Reflex
      for (const [label, cls, expFloor] of [
        ["zero-spread nested shadow", "outline-none focus-visible:shadow-[0_0_0_0_theme(colors.blue[500])]", 1],
        ["valid nested outline", "outline-none focus-visible:outline-[2px_solid_theme(colors.blue[500])]", 0],
        ["valid nested [box-shadow:...]", "outline-none focus-visible:[box-shadow:0_0_0_2px_theme(colors.blue[500])]", 0],
      ]) {
        const res = scanUiContent(`<button className="${cls}">x</button>\n`, `r95-h2-fl-${label}.tsx`, { tier: "floor" });
        assert.equal(res.counts.floor, expFloor, `R95 A3-H2 Floor (${label}): ${JSON.stringify(res.active)}`);
      }
      {
        const r95TwBad1 = scanUiContent('<div className="bg-[linear-gradient(theme(colors.blue[500]),#ff0000)]" />\n', "r95-h2-rf1.tsx", { tier: "reflex" });
        assert.equal(r95TwBad1.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length, 1);
        const r95TwBad2 = scanUiContent('<div className="bg-[linear-gradient(#ff0000,theme(colors.blue[500]))]" />\n', "r95-h2-rf2.tsx", { tier: "reflex" });
        const twHits2 = r95TwBad2.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary");
        assert.equal(twHits2.length, 1);
        assert.ok(
          twHits2[0].message.includes("bg-[linear-gradient(#ff0000,theme(colors.blue[500]))]"),
          `R95 A3-H2 full token msg: ${twHits2[0].message}`
        );
        const r95TwOk = scanUiContent('<div className="bg-[theme(colors.blue[500])]" />\n', "r95-h2-rf-ok.tsx", { tier: "reflex" });
        assert.equal(r95TwOk.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length, 0);
      }

      // R95 A3-M2: splitTailwindVariants :not(:focus) in has-[...] and combined self-focus + has-[...]
      for (const [label, cls, expFloor] of [
        ["focus + has-focus-visible", "outline-none focus:has-[input:focus-visible]:ring-2", 1],
        ["has-focus + focus-visible", "outline-none has-[input:focus]:focus-visible:ring-2", 1],
        ["focus + [&:has(...)]", "outline-none focus:[&:has(input:focus-visible)]:ring-2", 1],
        ["has-[input:not(:focus)] covered", "has-[input:not(:focus)]:outline-none focus-visible:ring-2", 0],
        ["matching combined has-focus + focus-visible", "has-[input:focus]:focus-visible:outline-none has-[input:focus]:focus-visible:ring-2", 0],
      ]) {
        const res = scanUiContent(`<button className="${cls}">x</button>\n`, `r95-m2-${label}.tsx`, { tier: "floor" });
        assert.equal(res.counts.floor, expFloor, `R95 A3-M2 (${label}): ${JSON.stringify(res.active)}`);
      }

      // R96 A3-M1: target-prefixed focus-within and has-[...focus...] pairing & order
      for (const [label, cls, expFloor] of [
        ["child focus-within ok", "*:focus-within:outline-none *:focus-within:ring-2", 0],
        ["before focus-within ok", "focus-within:*:outline-none focus-within:*:ring-2", 0],
        ["child has-focus ok", "*:has-[input:focus]:outline-none *:has-[input:focus]:ring-2", 0],
        ["child has-focus-visible ok", "*:has-[input:focus]:outline-none *:has-[input:focus-visible]:ring-2", 0],
        ["child has-focus -> focus-within ok", "*:has-[input:focus]:outline-none *:focus-within:ring-2", 0],
        ["before has-focus ok", "has-[input:focus]:*:outline-none has-[input:focus]:*:ring-2", 0],
        ["before has-focus -> focus-within ok", "has-[input:focus]:*:outline-none focus-within:*:ring-2", 0],
        ["child outline-none -> child focus-within ok", "*:outline-none *:focus-within:ring-2", 0],
        ["group focus-within target ok", "group-focus-within:*:outline-none group-focus-within:*:ring-2", 0],
        ["group has-focus -> group focus-within target ok", "group-has-[input:focus]:*:outline-none group-focus-within:*:ring-2", 0],
        ["child outline-none -> before focus-within bad", "*:outline-none focus-within:*:ring-2", 1],
        ["child outline-none -> narrower child has-focus bad", "*:outline-none *:has-[input:focus]:ring-2", 1],
        ["mismatched focusTargetOrder focus-within bad", "focus-within:*:outline-none *:focus-within:ring-2", 1],
        ["before focus-within -> before focus-visible bad", "focus-within:*:outline-none focus-visible:*:ring-2", 1],
        ["group focus-within -> group focus-visible bad", "group-focus-within:*:outline-none group-focus-visible:*:ring-2", 1],
        ["narrower has inner target bad", "*:has-[:focus]:outline-none *:has-[input:focus-visible]:ring-2", 1],
        ["child has-focus -> child focus-visible bad", "*:has-[input:focus]:outline-none *:focus-visible:ring-2", 1],
        ["mismatched focusTargetOrder has-focus bad", "has-[input:focus]:*:outline-none *:has-[input:focus]:ring-2", 1],
      ]) {
        const res = scanUiContent(`<div className="${cls}"><input aria-label="Test" /></div>\n`, `r96-m1-${label}.tsx`, { tier: "floor" });
        assert.equal(res.counts.floor, expFloor, `R96 A3-M1 (${label}): ${JSON.stringify(res.active)}`);
      }

      // R97 A3-M1..M4: extraOutline* propagation + CSS-in-JS interpolation/nested template/object @layer/@media/@keyframes context
      {
        const r97ExtImp = extractCssRuleBlocks(".btn:focus-visible { outline: none !important; }\n");
        assert.equal(
          scanUiContent(
            ".btn:focus-visible { outline: none; outline: 2px solid #2563eb; }\n.btn:focus { outline: none; }\n",
            "r97-f1a.css",
            { tier: "floor", externalCssBlocks: r97ExtImp }
          ).counts.floor,
          2,
          "R97 F1a: external !important outline:none must block local outline:2px recovery on both :focus-visible and :focus"
        );
        assert.equal(
          scanUiContent(".btn:focus-visible { @apply outline-none focus-visible:outline-2; }\n", "r97-f1b.css", {
            tier: "floor",
            externalCssBlocks: r97ExtImp,
          }).counts.floor,
          1,
          "R97 F1b: external !important outline:none must block @apply focus-visible:outline-2 recovery"
        );
        assert.equal(
          scanUiContent(".btn:focus-visible { outline: none; box-shadow: 0 0 0 2px #2563eb; }\n", "r97-f1c.css", {
            tier: "floor",
            externalCssBlocks: r97ExtImp,
          }).counts.floor,
          0,
          "R97 F1c: box-shadow replacement must remain valid despite external !important outline:none"
        );

        for (const [label, src, expFloor] of [
          [
            "F2 interp @keyframes",
            'const Pulse = styled.div`\n  @keyframes pulse {\n    ${() => "from { outline: none; } to { outline: none; }"}\n  }\n`;\n',
            0,
          ],
          [
            "F2 interp @media ok",
            'const Box = styled.button`\n  @media (min-width: 640px) {\n    ${() => "&:focus { outline: none; }"}\n    &:focus-visible { outline: 2px solid blue; }\n  }\n`;\n',
            0,
          ],
          [
            "F2 interp @media order-after bad",
            'const Box = styled.button`\n  @media (min-width: 640px) {\n    &:focus-visible { outline: 2px solid blue; }\n    ${() => "&:focus { outline: none; }"}\n  }\n`;\n',
            1,
          ],
          [
            "F2 interp @layer ok",
            'const Box = styled.button`\n  @layer base, ov;\n  @layer ov { &:focus-visible { outline: 2px solid blue; } }\n  @layer base {\n    ${() => "&:focus { outline: none; }"}\n  }\n`;\n',
            0,
          ],
          [
            "F2 interp @layer bad",
            'const Box = styled.button`\n  @layer base, ov;\n  @layer base { &:focus-visible { outline: 2px solid blue; } }\n  @layer ov {\n    ${() => "&:focus { outline: none; }"}\n  }\n`;\n',
            1,
          ],
          [
            "F3 interpSafety @layer",
            'const Box = styled.button`\n  @layer base, ov;\n  @layer base {\n    ${() => "&:focus-visible { outline: 2px solid blue; }"}\n  }\n  @layer ov {\n    &:focus { outline: none; }\n  }\n`;\n',
            1,
          ],
          [
            "F3 rebaseStyled @layer",
            'const Box = styled.button`\n  @layer base, ov;\n  @layer base {\n    ${css`&:focus-visible { outline: 2px solid blue; }`}\n  }\n  @layer ov {\n    &:focus { outline: none; }\n  }\n`;\n',
            1,
          ],
          [
            "F4 nested tpl @layer ok",
            'const Box = styled.button`\n  @layer base, ov;\n  @layer ov { &:focus-visible { outline: 2px solid blue; } }\n  @layer base {\n    ${css`&:focus { outline: none; }`}\n  }\n`;\n',
            0,
          ],
          [
            "F4 nested tpl @media ok",
            'const Box = styled.button`\n  @media (min-width: 640px) {\n    ${css`&:focus { outline: none; }`}\n    &:focus-visible { outline: 2px solid blue; }\n  }\n`;\n',
            0,
          ],
          [
            "F4 nested obj @media ok",
            'const Box = styled.button`\n  @media (min-width: 640px) {\n    ${css({ "&:focus": { outline: "none" } })}\n    &:focus-visible { outline: 2px solid blue; }\n  }\n`;\n',
            0,
          ],
          [
            "F4 nested tpl @layer bad",
            'const Box = styled.button`\n  @layer base, ov;\n  @layer base { &:focus-visible { outline: 2px solid blue; } }\n  @layer ov {\n    ${css`&:focus { outline: none; }`}\n  }\n`;\n',
            1,
          ],
        ]) {
          const res = scanUiContent(src, `r97-${label.replace(/[^a-z0-9]+/gi, "-")}.tsx`, { tier: "floor" });
          assert.equal(res.counts.floor, expFloor, `R97 ${label}: ${JSON.stringify(res.active)}`);
        }
      }

      // R98 A3-M1: bracket-bound [--name:value] inside @apply must not erase subsequent twArbitrary or !important findings
      {
        const r98GapCss = scanUiContent(".a { @apply [--gap:16px] p-[13px] bg-[#112233] !important; }\n", "r98-gap.css", { tier: "all" });
        assert.equal(r98GapCss.active.length, 3, `R98 A3-M1 css [--gap]: ${JSON.stringify(r98GapCss.active)}`);
        assert.equal(r98GapCss.active.filter((f) => f.ruleId === "dsaf/important-override").length, 1);
        assert.equal(r98GapCss.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length, 2);

        const r98VarBg = scanUiContent(".a { @apply [--x:1px]:bg-[#112233]; }\n", "r98-var-bg.css", { tier: "all" });
        assert.equal(r98VarBg.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length, 1, `R98 A3-M1 [--x:1px]:bg: ${JSON.stringify(r98VarBg.active)}`);

        const r98CustomHex = scanUiContent(".a { @apply [--x:#112233]; }\n", "r98-custom-hex.css", { tier: "all" });
        assert.equal(r98CustomHex.active.length, 0, `R98 A3-M1 [--x:#hex] parity with JSX: ${JSON.stringify(r98CustomHex.active)}`);

        const r98NestedBr = scanUiContent(".a { @apply [--bg:theme(colors.blue[500])] bg-[#112233]; }\n", "r98-nested.css", { tier: "all" });
        assert.equal(r98NestedBr.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length, 1, `R98 A3-M1 nested []: ${JSON.stringify(r98NestedBr.active)}`);

        for (const [extLabel, fname, src] of [
          ["html style", "r98-style.html", "<style>\n.a { @apply [--gap:16px] p-[13px] bg-[#112233] !important; }\n</style>\n"],
          ["jsx style", "r98-jsx.tsx", 'export const C = () => <style jsx>{`.a { @apply [--gap:16px] p-[13px] bg-[#112233] !important; }`}</style>;\n'],
          ["styled.div", "r98-styled.tsx", 'const Box = styled.div`@apply [--gap:16px] p-[13px] bg-[#112233] !important;`;\n'],
        ]) {
          const r = scanUiContent(src, fname, { tier: "all" });
          assert.equal(r.active.length, 3, `R98 A3-M1 (${extLabel}): ${JSON.stringify(r.active)}`);
        }
      }

      // R99 A3-M1: classifyTwRingOrBorder recognizes math length fns (calc/min/max/clamp) and top-level var(...) focus rings
      for (const safeCls of [
        "outline-none focus-visible:ring-[calc(2px)]",
        "outline-none focus-visible:ring-[min(2px,0.2rem)]",
        "outline-none focus-visible:ring-[clamp(1px,0.2vw,3px)]",
        "outline-none focus-visible:[outline:calc(2px)_solid_blue]",
        "outline-none focus-visible:[outline:var(--focus-ring)]",
        "outline-none focus-visible:[border:var(--focus-border)]",
        "outline-none focus-visible:outline-solid focus-visible:outline-[calc(2px)]",
        "outline-none focus-visible:border-solid focus-visible:border-[clamp(1px,0.2vw,3px)]",
      ]) {
        assert.equal(analyzeTailwindOutline(safeCls).naked, false, `R99 A3-M1 safe: '${safeCls}' must not flag naked`);
      }
      for (const badCls of [
        "outline-none focus-visible:ring-[calc(0px)]",
        "outline-none focus-visible:[outline:calc(0px)_solid_blue]",
        "outline-none focus-visible:outline-[calc(0px)] focus-visible:outline-solid",
        "outline-none focus-visible:[outline:hsl(var(--primary))]",
        "outline-none focus-visible:outline-[var(--focus-color)]",
      ]) {
        assert.equal(analyzeTailwindOutline(badCls).naked, true, `R99 A3-M1 negative: '${badCls}' must still flag naked`);
      }

      // R100 A3-M2: '+'-concatenated dynamic color functions in JS/TSX/Vue must match template-literal parity
      for (const [label, fn, src] of [
        ["tsx rgb var", "r100-a.tsx", 'export const X = ({ r }: any) => <div style={{ color: "rgb(" + r + ", 0, 0)" }} />;'],
        ["vue hsl var", "r100-b.vue", '<template><div :style="{ color: \'hsl(\' + h + \', 50%, 50%)\' }"></div></template>'],
        ["tsx oklch var", "r100-c.tsx", 'export const X = ({ l }: any) => <div style={{ color: "oklch(" + l + " 0.2 240)" }} />;'],
        ["tsx multi-var oklch", "r100-d.tsx", 'export const X = ({ l, c }: any) => <div style={{ color: "oklch(" + l + " " + c + " 240)" }} />;'],
        ["tsx color-mix var", "r100-e.tsx", 'export const X = ({ tok }: any) => <div style={{ color: "color-mix(in srgb, " + tok + ", transparent)" }} />;'],
      ]) {
        const res = scanUiContent(src, fn, { tier: "reflex" });
        assert.equal(res.active.length, 0, `R100 A3-M2 safe (${label}): ${JSON.stringify(res.active)}`);
      }
      for (const [label, fn, src] of [
        ["static split rgb", "r100-bad1.tsx", 'export const Bad = () => <div style={{ color: "rgb(255, " + "0, 0)" }} />;'],
        ["static numeric hsl", "r100-bad2.tsx", 'export const Bad = () => <div style={{ color: "hsl(" + 210 + ", 50%, 50%)" }} />;'],
        ["static alpha rgba", "r100-bad3.tsx", 'export const Bad = ({ alpha }: any) => <div style={{ color: "rgba(255, 0, 0, " + alpha + ")" }} />;'],
        ["static branch color-mix", "r100-bad4.tsx", 'export const Bad = ({ tok }: any) => <div style={{ color: "color-mix(in srgb, " + tok + ", rgb(255, 0, 0))" }} />;'],
      ]) {
        const res = scanUiContent(src, fn, { tier: "reflex" });
        assert.equal(res.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 1, `R100 A3-M2 bad (${label}): ${JSON.stringify(res.active)}`);
      }

      // R101 A3-M2 (focus-within / has-[:focus] specificity rank > base utilities), A3-M3 (skipTsGen ';'), A3-L1 (zero/negative spread & blur box-shadow)
      for (const [label, fname, src] of [
        ["tsx focus-within before ring-0", "r101-fw.tsx", '<div className="focus-within:outline-none focus-within:ring-2 ring-0" />\n'],
        ["tsx has-[:focus] before ring-0", "r101-hf.tsx", '<div className="has-[:focus]:outline-none has-[:focus]:ring-2 ring-0" />\n'],
        ["css @apply focus-within before ring-0", "r101-fw.css", ".a { @apply focus-within:outline-none focus-within:ring-2 ring-0; }\n"],
        ["skipTsGen semicolon comparison", "r101-cmp.tsx", 'const ok = css < 1;\nconst y = z > `outline: none; color: #123456;`;\n'],
        ["visible blur > 0 negative spread", "r101-blur.css", "button:focus { outline: none; box-shadow: 0 0 4px -2px var(--c); }\n"],
        ["visible negative offset-x", "r101-offx.css", "button:focus { outline: none; box-shadow: -2px 0 0 0 var(--c); }\n"],
        ["visible positive spread", "r101-pos.css", "button:focus { outline: none; box-shadow: 0 0 0 2px var(--c); }\n"],
      ]) {
        const res = scanUiContent(src, fname, { tier: "floor" });
        assert.equal(res.counts.floor, 0, `R101 safe (${label}): ${JSON.stringify(res.active)}`);
      }
      for (const [label, fname, src] of [
        ["tsx focus-within overridden by !ring-0", "r101-fw-imp.tsx", '<div className="focus-within:outline-none focus-within:ring-2 !ring-0" />\n'],
        ["tsx focus-within overridden by focus-within:ring-0", "r101-fw-same.tsx", '<div className="focus-within:outline-none focus-within:ring-2 focus-within:ring-0" />\n'],
        ["negative spread 0 blur 0 offset", "r101-neg-spr.css", "button:focus { outline: none; box-shadow: 0 0 0 -2px var(--c); }\n"],
        ["inset negative spread 0 blur 0 offset", "r101-inset-neg.css", "button:focus { outline: none; box-shadow: inset 0 0 0 -2px var(--c); }\n"],
        ["calc negative spread 0 blur 0 offset", "r101-calc-neg.css", "button:focus { outline: none; box-shadow: 0 0 0 calc(-2px) var(--c); }\n"],
        ["negative blur box-shadow invalid", "r101-neg-blur.css", "button:focus { outline: none; box-shadow: 0 0 -2px 2px var(--c); }\n"],
      ]) {
        const res = scanUiContent(src, fname, { tier: "floor" });
        assert.equal(res.counts.floor, 1, `R101 floor (${label}): ${JSON.stringify(res.active)}`);
      }

      // R102 A3-H1 ([outline:...] style reset), A3-H2 (*:cond: vs cond:*:), A3-M3 (:is/:where focus disjunction)
      for (const [label, fname, src] of [
        ["arbitrary outline with style after", "r102-out-ok.tsx", '<button className="outline-none focus-visible:[outline:2px_#1d4ed8] focus-visible:outline-solid">x</button>\n'],
        ["*:first matches *:first", "r102-ord-ok1.tsx", '<ul className="*:first:outline-none *:first:focus-visible:ring-2" />\n'],
        ["first:* matches first:*", "r102-ord-ok2.tsx", '<ul className="first:*:outline-none first:*:focus-visible:ring-2" />\n'],
        ["*:first covered by *", "r102-ord-ok3.tsx", '<ul className="*:first:outline-none *:focus-visible:ring-2" />\n'],
        ["*:first covered by focus-within", "r102-ord-ok4.tsx", '<ul className="*:first:outline-none focus-within:ring-2" />\n'],
        ["dark:*:first matches *:dark:first", "r102-ord-ok5.tsx", '<ul className="dark:*:first:outline-none *:dark:first:focus-visible:ring-2" />\n'],
        [":is(:focus-visible, :hover) safe", "r102-is-ok.css", ".b { outline: none; }\n.b:is(:focus-visible, :hover) { outline: 2px solid red; }\n"],
        [":where(:focus-visible, :hover) safe", "r102-where-ok.css", ".b { outline: none; }\n.b:where(:focus-visible, :hover) { outline: 2px solid red; }\n"],
      ]) {
        const res = scanUiContent(src, fname, { tier: "floor" });
        assert.equal(res.counts.floor, 0, `R102 safe (${label}): ${JSON.stringify(res.active)}`);
      }
      for (const [label, fname, src] of [
        ["[outline:2px_#1d4ed8] wipes outline-solid", "r102-out-bad1.tsx", '<button className="outline-none focus-visible:outline-solid focus-visible:[outline:2px_#1d4ed8]">x</button>\n'],
        ["[outline:2px_#1d4ed8] wipes outline-2 outline-blue-600", "r102-out-bad2.tsx", '<button className="outline-none focus-visible:outline-2 focus-visible:outline-blue-600 focus-visible:[outline:2px_#1d4ed8]">x</button>\n'],
        ["[outline:2px_transparent] wipes outline-solid", "r102-out-bad3.tsx", '<button className="outline-none focus-visible:outline-solid focus-visible:[outline:2px_transparent] focus-visible:outline-blue-600">x</button>\n'],
        ["*:first vs first:* mismatch", "r102-ord-bad1.tsx", '<ul className="*:first:outline-none first:*:focus-visible:ring-2" />\n'],
        ["*:aria-selected vs aria-selected:* mismatch", "r102-ord-bad2.tsx", '<div className="*:aria-selected:outline-none aria-selected:*:focus-visible:ring-2" />\n'],
        ["first:* vs *:first mismatch", "r102-ord-bad3.tsx", '<ul className="first:*:outline-none *:first:focus-visible:ring-2" />\n'],
        ["earlier :where(:focus-visible, :hover) loses", "r102-where-bad.css", ".b:where(:focus-visible, :hover) { outline: 2px solid red; }\n.b { outline: none; }\n"],
        [":is(:focus-visible:hover, :active) pointer-gated", "r102-is-bad1.css", ".b { outline: none; }\n.b:is(:focus-visible:hover, :active) { outline: 2px solid red; }\n"],
        [":is(:focus-visible, :hover):hover pointer-gated", "r102-is-bad2.css", ".b { outline: none; }\n.b:is(:focus-visible, :hover):hover { outline: 2px solid red; }\n"],
      ]) {
        const res = scanUiContent(src, fname, { tier: "floor" });
        assert.equal(res.counts.floor, 1, `R102 floor (${label}): ${JSON.stringify(res.active)}`);
      }

      // R102 A3-M2 (mixed hardcoded literal + var(--*) branch) & A3-L1 (JS \uXXXX/\u{}/\xXX className escapes)
      for (const [label, fname, src] of [
        ["tpl mixed rgb", "r102-col-bad1.tsx", 'export const A = ({ x }) => <div style={{ color: `rgb(${x ? "255, 0, 0" : "var(--a)"})` }} />;\n'],
        ["tpl mixed oklch", "r102-col-bad2.tsx", 'export const B = ({ x }) => <div style={{ color: `oklch(${x ? "0.7 0.2 120" : "var(--a)"})` }} />;\n'],
        ["concat mixed rgb", "r102-col-bad3.tsx", 'export const C = ({ x }) => <div style={{ color: "rgb(" + (x ? "255, 0, 0" : "var(--a)") + ")" }} />;\n'],
      ]) {
        const res = scanUiContent(src, fname, { tier: "reflex" });
        assert.equal(res.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 1, `R102 reflex (${label}): ${JSON.stringify(res.active)}`);
      }
      for (const [label, fname, src] of [
        ["tpl both var", "r102-col-ok1.tsx", 'export const Ok1 = ({ x }) => <div style={{ color: `rgb(${x ? "var(--a)" : "var(--b)"})` }} />;\n'],
        ["tpl var + dyn", "r102-col-ok2.tsx", 'export const Ok2 = ({ x, tok }) => <div style={{ color: `rgb(${x ? "var(--a)" : tok})` }} />;\n'],
        ["tpl rgba(var(--rgb), alpha)", "r102-col-ok3.tsx", 'export const Ok3 = ({ ok }) => <div style={{ color: `rgba(var(--rgb), ${ok ? "0.5" : "var(--a)"})` }} />;\n'],
      ]) {
        const res = scanUiContent(src, fname, { tier: "reflex" });
        assert.equal(res.active.length, 0, `R102 safe color (${label}): ${JSON.stringify(res.active)}`);
      }
      for (const [label, fname, src] of [
        ["\\u0020 escapes", "r102-esc1.tsx", '<div tabIndex={0} className={"\\u0020outline-none \\u0020p-[13px]"} />\n'],
        ["\\x20 \\u002d \\u{20} escapes", "r102-esc2.tsx", '<div className={"\\x20outline\\u002dnone \\u{20}p\\x2d[13px]"} />\n'],
      ]) {
        const res = scanUiContent(src, fname, { tier: "all" });
        assert.equal(res.counts.floor, 1, `R102 A3-L1 floor (${label}): ${JSON.stringify(res.active)}`);
        assert.equal(res.counts.reflex, 1, `R102 A3-L1 reflex (${label}): ${JSON.stringify(res.active)}`);
      }

      // R103 A3-M3 (sibling JS escapes) & A3-M4 (:focus-within inside arbitrary target variants)
      for (const [label, fname, src] of [
        ["cn sibling escape", "r103-m3-cn.tsx", 'export const M = () => <button className={cn("outline-none", "focus-visible\\x3aring-2")}>x</button>;\n'],
        ["ternary + sibling escape", "r103-m3-tern.tsx", 'export const A = ({x}) => <button className={x ? "outline-none" + " " + "focus-visible\\x3aring-2" : ""}>x</button>;\n'],
        ["svelte mixed escape", "r103-m3-mix.svelte", '<button class="outline-none {\'focus-visible\\x3aring-2\'}">x</button>\n'],
        ["svelte class: directive sibling escape", "r103-m3-dir.svelte", '<button class={"focus-visible\\x3aring-2"} class:outline-none={true}>x</button>\n'],
        ["arb target focus-within pair 1", "r103-m4-1.tsx", '<div className="[&>button:focus-within]:outline-none [&>button:focus-within]:ring-2" />\n'],
        ["arb target focus-within pair 2", "r103-m4-2.tsx", '<div className="[&>button:focus-within]:outline-none [&>button]:focus-within:ring-2" />\n'],
        ["arb target focus-within pair 3", "r103-m4-3.tsx", '<div className="[&>button]:focus-within:outline-none [&>button:focus-within]:ring-2" />\n'],
      ]) {
        const res = scanUiContent(src, fname, { tier: "floor" });
        assert.equal(res.counts.floor, 0, `R103 (${label}) expected 0 floor findings: ${JSON.stringify(res.active)}`);
      }
      const r103FwInfo = splitTailwindVariants("[&>button:focus-within]:outline-none");
      assert.equal(r103FwInfo.focusKind, "focus-within");
      assert.equal(r103FwInfo.targetPrefixes.has("[&>button]"), true);
      assert.equal(r103FwInfo.focusTargetOrder, "after");

      // R104 A3-M1 (ReDoS in isBranchTargetOnlySafe :has wrapper regex) & A3-M2 (Tailwind arbitrary #id selector variants in @apply)
      const r104RedosT0 = performance.now();
      const r104RedosRes = scanUiContent(".card:has(****************************div) { outline: none; }\n", "r104-redos.css", { tier: "floor" });
      const r104RedosMs = performance.now() - r104RedosT0;
      assert.equal(r104RedosRes.counts.floor, 1, "R104 A3-M1: adversarial :has(**...**div) must still detect missing focus indicator");
      assert.ok(r104RedosMs < budgetMs(500), `R104 A3-M1: expected linear scan (< 500ms), took ${r104RedosMs.toFixed(1)}ms`);

      const r104ApplyOk = scanUiContent(
        ".card { @apply [&_#bad]:p-4 [&:is(#bad)]:p-4 has-[#bad,_#bed]:flex [&:has(>a[data-x]):is(#bad)]:p-4; }\n",
        "r104-apply-ok.css",
        { tier: "reflex" }
      );
      assert.equal(
        r104ApplyOk.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length,
        0,
        `R104 A3-M2: Tailwind #id selector variants in @apply must not trigger dsaf/hardcoded-color: ${JSON.stringify(r104ApplyOk.active)}`
      );

      const r104ApplyArb = scanUiContent(".card { @apply [&_#bad]:bg-[#ff00aa]; }\n", "r104-apply-arb.css", { tier: "reflex" });
      assert.equal(r104ApplyArb.active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length, 1, "R104 A3-M2: must still flag bg-[#ff00aa]");
      assert.equal(r104ApplyArb.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 0, "R104 A3-M2: must not double-flag #bad or bg-[#ff00aa]");

      const r104ApplyReal = scanUiContent(".card { @apply [&_#bad]:p-4; color: #bad; }\n", "r104-apply-real.css", { tier: "reflex" });
      assert.equal(r104ApplyReal.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 1, "R104 A3-M2: real CSS color: #bad must still trigger dsaf/hardcoded-color");

      // R105 A3-M1 (CRLF JS LineContinuation) & A3-M2 (LF/CRLF JS LineContinuation token collapsing)
      const crlfLc = "\\" + "\r\n";
      const lfLc = "\\" + "\n";
      assert.deepEqual(
        scanUiContent(`<button aria-label="Test" className={"outline-none ${crlfLc}"} />\n`, "r105-crlf1.tsx", { tier: "all" }).active.map((f) => f.ruleId),
        ["dsaf/no-outline-none-naked"],
        "R105 A3-M1: CRLF LineContinuation at end of string must preserve outline-none finding"
      );
      assert.deepEqual(
        scanUiContent(`<button aria-label="Test" className={cn("a ${crlfLc}}") + " outline-none"} />\n`, "r105-crlf2.tsx", { tier: "all" }).active.map((f) => f.ruleId),
        ["dsaf/no-outline-none-naked"],
        "R105 A3-M1: } inside CRLF-continued string in cn() must not close brace early"
      );
      assert.equal(
        scanUiContent(`<div className={"p-[13px] ${crlfLc} bg-[#112233]"} />\n`, "r105-crlf3.tsx", { tier: "all" }).active.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").length,
        2,
        "R105 A3-M1: CRLF continuation between TW arbitrary utilities must keep both active"
      );
      assert.deepEqual(
        scanUiContent(`<button aria-label="Test" className={"outline-${lfLc}none"} />\n`, "r105-lc1.tsx", { tier: "floor" }).active.map((f) => f.ruleId),
        ["dsaf/no-outline-none-naked"]
      );
      assert.deepEqual(
        scanUiContent(`<div className={"transition-${lfLc}all"} />\n`, "r105-lc2.tsx", { tier: "floor" }).active.map((f) => f.ruleId),
        ["dsaf/no-transition-all"]
      );
      assert.deepEqual(
        scanUiContent(`<div className={"w-[100${lfLc}vw]"} />\n`, "r105-lc3.tsx", { tier: "floor" }).active.map((f) => f.ruleId),
        ["dsaf/no-100vw"]
      );
      assert.deepEqual(
        scanUiContent(`<div className={"bg-[${lfLc}#112233]"} />\n`, "r105-lc4.tsx", { tier: "reflex" }).active.map((f) => f.ruleId),
        ["dsaf/tailwind-arbitrary"]
      );
      assert.deepEqual(
        scanUiContent(`<div className={"bg-[${crlfLc}#112233]"} />\n`, "r105-lc5.tsx", { tier: "reflex" }).active.map((f) => f.ruleId),
        ["dsaf/tailwind-arbitrary"]
      );
      assert.deepEqual(
        scanUiContent(`<div className={\`bg-[${lfLc}#112233]\`} />\n`, "r105-lc6.tsx", { tier: "reflex" }).active.map((f) => f.ruleId),
        ["dsaf/tailwind-arbitrary"]
      );
      assert.equal(
        scanUiContent(`<button aria-label="Test" className={"outline-none focus-visible:ring-${lfLc}2"} />\n`, "r105-lc-safe1.tsx", { tier: "floor" }).counts.floor,
        0,
        "R105 A3-M2: LineContinuation in focus-visible:ring-2 must not emit false positive"
      );
      assert.equal(
        scanUiContent(`<button aria-label="Test" className={"outline-none focus-visible:ring-${crlfLc}2"} />\n`, "r105-lc-safe2.tsx", { tier: "floor" }).counts.floor,
        0,
        "R105 A3-M2: CRLF LineContinuation in focus-visible:ring-2 must not emit false positive"
      );
      assert.equal(
        scanUiContent(`<button aria-label="Test" className={\`outline-none focus-visible:ring-${lfLc}2\`} />\n`, "r105-lc-safe3.tsx", { tier: "floor" }).counts.floor,
        0,
        "R105 A3-M2: template LineContinuation in focus-visible:ring-2 must not emit false positive"
      );
    }
  });

  section("r106", () => {
    // R106 regression tests (Area 3 A3-1, A3-2, A3-3, A3-4, A3-6)
    {
      // A3-1: nested :is()/:where() in stripPureFocusWrappers must be O(N)
      const nestSrc = `.a${":is(.b".repeat(80)}${")".repeat(80)}:focus { outline: none; }\n`;
      const tNest = performance.now();
      const nestRes = scanUiContent(nestSrc, "r106-nest.css", { tier: "floor" });
      const nestMs = performance.now() - tNest;
      assert.ok(nestMs < budgetMs(100), `R106 A3-1: deep :is() nesting must be O(N) (< 100ms), took ${nestMs.toFixed(1)}ms`);
      assert.deepEqual(nestRes.active.map((f) => f.ruleId), ["dsaf/no-outline-none-naked"]);
      assert.equal(
        scanUiContent(".btn:is(:is(:focus)) { outline: none; }\n.btn:focus-visible { outline: 2px solid red; }\n", "r106-nest-restore.css", { tier: "floor" }).counts.floor,
        0,
        "R106 A3-1: nested :is(:is(:focus)) still reduces and matches restored .btn:focus-visible"
      );
      assert.equal(
        scanUiContent(".btn:focus { outline: none; }\n.btn:is(:is(:focus-visible)) { outline: 2px solid red; }\n", "r106-nest-restore-rep.css", { tier: "floor" }).counts.floor,
        0,
        "R106 A3-1: nested :is(:is(:focus-visible)) replacement reduces cleanly"
      );
      assert.equal(
        scanUiContent(".btn:is(:is(:focus), .hover) { outline: none; }\n.btn:focus-visible { outline: 2px solid red; }\n", "r106-nest-branch.css", { tier: "floor" }).counts.floor,
        0,
        "R106 A3-1: pure-focus branch inside nested :is() restores cleanly"
      );

      // A3-2: arbitrary CSS Values Level 4 length units across outline, border, TW, math, and box-shadow
      for (const [label, fn, src] of [
        ["css pt", "r106-pt.css", ".btn:focus { outline: 0pt solid red; }\n"],
        ["css dvh width", "r106-dvh.css", ".btn:focus { outline: 2px solid red; outline-width: 0dvh; }\n"],
        ["css calc pt", "r106-calc-pt.css", ".btn:focus { outline: calc(0pt) solid red; }\n"],
        ["css border pt", "r106-border-pt.css", ".btn:focus { outline: none; border: 0pt solid red; }\n"],
        ["tw outline pt", "r106-tw-pt.tsx", '<button aria-label="Test" className="focus:outline-[0pt_solid_red]" />\n'],
        ["tw ring pt", "r106-tw-ring-pt.tsx", '<button aria-label="Test" className="focus:outline-none focus-visible:ring-[0pt]" />\n'],
        ["css box-shadow dvh/cqw/lh/pt", "r106-bs-units.css", ".btn:focus { outline: none; box-shadow: 0dvh 0cqw 0lh 0pt red; }\n"],
      ]) {
        const res = scanUiContent(src, fn, { tier: "floor" });
        assert.deepEqual(res.active.map((f) => f.ruleId), ["dsaf/no-outline-none-naked"], `R106 A3-2 (${label}) must fail Floor`);
      }
      assert.equal(
        scanUiContent(".btn:focus { outline: 2pt solid red; }\n", "r106-2pt-ok.css", { tier: "floor" }).counts.floor,
        0,
        "R106 A3-2 negative: visible 2pt outline must pass Floor"
      );
      assert.equal(
        scanUiContent(".btn:focus { outline: none; box-shadow: 0dvh 0cqw 0lh 2pt red; }\n", "r106-bs-2pt-ok.css", { tier: "floor" }).counts.floor,
        0,
        "R106 A3-2 negative: 2pt box-shadow spread must pass Floor"
      );

      // A3-3: symmetric relScope matching in coversRemoval
      for (const cls of [
        "focus:outline-none peer-focus:ring-2",
        "focus:outline-none group-focus:ring-2",
        "focus:outline-none in-focus:ring-2",
        "[&_button]:focus:outline-none peer-focus-within:ring-2",
      ]) {
        const res = scanUiContent(`<button aria-label="Test" className="${cls}" />\n`, "r106-rel.tsx", { tier: "floor" });
        assert.deepEqual(res.active.map((f) => f.ruleId), ["dsaf/no-outline-none-naked"], `R106 A3-3: '${cls}' must fail Floor`);
      }
      assert.equal(
        scanUiContent('<button aria-label="Test" className="peer-focus:outline-none peer-focus:ring-2" />\n', "r106-rel-ok.tsx", { tier: "floor" }).counts.floor,
        0,
        "R106 A3-3 negative: matching peer-focus replacement must cover peer-focus removal"
      );

      // A3-4: nested functional colors inside color-mix / light-dark alongside waived hex
      const r106MixSrc = [
        ".x {",
        "  color: color-mix(in srgb,",
        "    #111111, /* dsaf-ignore dsaf/hardcoded-color -- brand mix edge contrast */",
        "    rgb(1, 2, 3)",
        "  );",
        "}",
      ].join("\n");
      const r106MixRes = scanUiContent(r106MixSrc, "r106-mix.css", { tier: "reflex" });
      assert.equal(r106MixRes.active.length, 1, "R106 A3-4: color-mix unwaived nested rgb() must still fire when hex is waived");
      assert.equal(r106MixRes.active[0].line, 4);

      const r106LdSrc = [
        ".x {",
        "  color: light-dark(",
        "    #111111, /* dsaf-ignore dsaf/hardcoded-color -- brand mix edge contrast */",
        "    rgb(1, 2, 3)",
        "  );",
        "}",
      ].join("\n");
      const r106LdRes = scanUiContent(r106LdSrc, "r106-ld.css", { tier: "reflex" });
      assert.equal(r106LdRes.active.length, 1, "R106 A3-4: light-dark unwaived nested rgb() must still fire when hex is waived");
      assert.equal(r106LdRes.active[0].line, 4);

      assert.equal(
        scanUiContent(
          ".x {\n  color: color-mix(in srgb,\n    #111111, /* dsaf-ignore dsaf/hardcoded-color -- brand mix edge contrast */\n    var(--accent, rgb(1, 2, 3))\n  );\n}\n",
          "r106-mix-var-ok.css",
          { tier: "reflex" }
        ).active.length,
        0,
        "R106 A3-4 negative: var() fallback inside waived-hex color-mix must stay clean"
      );
      assert.equal(
        scanUiContent(
          ".x {\n  color: color-mix(in srgb,\n    #111111, /* dsaf-ignore dsaf/hardcoded-color -- brand mix edge contrast */\n    rgb(var(--r) var(--g) var(--b))\n  );\n}\n",
          "r106-mix-tok-ok.css",
          { tier: "reflex" }
        ).active.length,
        0,
        "R106 A3-4 negative: tokenized rgb(var(--r)...) inside waived-hex color-mix must stay clean"
      );

      // A3-6: token-boundary LineContinuation reports line 2 in both Floor and Reflex
      const lfCont = "\\\n";
      const crlfCont = "\\\r\n";
      for (const cont of [lfCont, crlfCont]) {
        for (const [cls, tier, expRule] of [
          ["w-[100vw]", "floor", "dsaf/no-100vw"],
          ["transition-all", "floor", "dsaf/no-transition-all"],
          ["focus:outline-none", "floor", "dsaf/no-outline-none-naked"],
          ["p-[12px]", "reflex", "dsaf/tailwind-arbitrary"],
        ]) {
          const src = `const A = () => <div tabIndex={0} className={"text-sm ${cont}${cls}"} />;\n`;
          const res = scanUiContent(src, "r106-lc.tsx", { tier });
          assert.equal(res.active.length, 1, `R106 A3-6 (${cls}): expected 1 finding`);
          assert.equal(res.active[0].ruleId, expRule);
          assert.equal(res.active[0].line, 2, `R106 A3-6 (${cls}): expected line 2, got ${res.active[0].line}`);
        }
      }
    }
  });

  section("r107", () => {
    // R107 regression tests (Area 3 A3-2: sibling combinators +/~ in has-[...] focus coverage)
    {
      for (const [label, src] of [
        ["has-[+input:focus] + focus-within", '<div className="has-[+input:focus]:outline-none focus-within:ring-2" />\n'],
        ["has-[~input:focus] + focus-within", '<div className="has-[~input:focus]:outline-none focus-within:ring-2" />\n'],
        ["has-[+input:focus] + has-focus", '<div className="has-[+input:focus]:outline-none has-focus:ring-2" />\n'],
        ["*:outline-none + has-[+:focus]", '<div className="*:outline-none has-[+:focus]:ring-2" />\n'],
        ["**:outline-none + has-[>:focus]", '<div className="**:outline-none has-[>:focus]:ring-2" />\n'],
        ["@apply has-[+input:focus] + focus-within", '.a { @apply has-[+input:focus]:outline-none focus-within:outline-2; }\n'],
      ]) {
        const fn = label.startsWith("@apply") ? "r107-sib.css" : "r107-sib.tsx";
        assert.equal(
          scanUiContent(src, fn, { tier: "floor" }).counts.floor,
          1,
          `R107 A3-2 (${label}) must fail Floor`
        );
      }
      for (const [label, cls] of [
        ["matching has-[+input:focus]", "has-[+input:focus]:outline-none has-[+input:focus]:ring-2"],
        ["general sibling has-[~input:focus] covers has-[+input:focus]", "has-[+input:focus]:outline-none has-[~input:focus]:ring-2"],
        ["descendant/child has-[>input:focus] covered by focus-within", "has-[>input:focus]:outline-none focus-within:ring-2"],
      ]) {
        assert.equal(
          scanUiContent(`<div className="${cls}" />\n`, "r107-sib-ok.tsx", { tier: "floor" }).counts.floor,
          0,
          `R107 A3-2 positive (${label}) must pass Floor`
        );
      }
    }
  });

  section("r108", () => {
    // R108 regression tests (Area 3: nested JSX elements inside braced className/class expressions)
    {
      assert.equal(
        scanUiContent('<div className={cond ? <span tabIndex={0} className="outline-none" /> : "p-2"} />\n', "r108.tsx", { tier: "floor" }).counts.floor,
        1,
        "R108 A3: nested JSX outline-none inside className={...} must fail Floor"
      );
      assert.equal(
        scanUiContent('<div className={cond ? <span className="bg-[#ff0000]" /> : "p-2"} />\n', "r108.tsx", { tier: "reflex" }).counts.reflex,
        1,
        "R108 A3: nested JSX arbitrary color inside className={...} must fail Reflex"
      );
      const astroRes = scanUiContent('<div class={cond ? <span tabIndex={0} class="bg-[#ff0000] outline-none" /> : "p-2"} />\n', "r108.astro", { tier: "all" });
      assert.equal(astroRes.counts.floor, 1, "R108 A3 (.astro): nested outline-none must fail Floor");
      assert.equal(astroRes.counts.reflex, 1, "R108 A3 (.astro): nested arbitrary color must fail Reflex");
      assert.equal(
        scanUiContent('<div className={cond ? <span tabIndex={0} className="outline-none" /> : "focus-visible:ring-2"} />\n', "r108-sib.tsx", { tier: "floor" }).counts.floor,
        1,
        "R108 A3: outer fallback focus-visible:ring-2 must not waive nested JSX outline-none"
      );
      for (const negSrc of [
        '<div className={cond ? <span title="outline-none bg-[#ff0000]" /> : "p-2"} />\n',
        '<div className={fn(<span title="outline-none bg-[#ff0000]" />)} />\n',
      ]) {
        const negRes = scanUiContent(negSrc, "r108-neg.tsx", { tier: "all" });
        assert.equal(negRes.counts.floor, 0, "R108 A3 negative: nested non-class attribute must not fail Floor");
        assert.equal(negRes.counts.reflex, 0, "R108 A3 negative: nested non-class attribute must not fail Reflex");
      }
      assert.equal(
        scanUiContent('<div className={cond ? <span className="bg-[#111111]">a:b</span> : "bg-[#222222]"} />\n', "r108-colon.tsx", { tier: "reflex" }).counts.reflex,
        2,
        "R108 A3: colon inside nested JSX child prose must not break ternary fallback class extraction"
      );
    }
  });

  section("r110", () => {
    // R110 regression tests (Area 3: decodeJsTwEscapesWithMap non-hex & identity escapes)
    {
      assert.equal(
        decodeJsTwEscapesWithMap("outline-none\\tfocus:ring-2").text,
        "outline-none  focus:ring-2",
        "R110 A3: decodeJsTwEscapesWithMap must decode \\t even without hex/newline escapes"
      );
      for (const [label, src, expFloor, expReflex] of [
        ['outline\\-none', '<button aria-label="Test" className={"outline\\-none"} />\n', 1, 0],
        ['transition\\-all', '<div className={"transition\\-all"} />\n', 1, 0],
        ['w\\-[100vw]', '<div className={"w\\-[100vw]"} />\n', 1, 0],
        ['bg\\-[#ff0000]', '<div className={"bg\\-[#ff0000]"} />\n', 0, 1],
        ['paired focus-visible\\:ring-2', '<button aria-label="Test" className={"outline-none focus-visible\\:ring-2"} />\n', 0, 0],
        ['\\bg-[#ff0000] backspace control', '<div className={"\\bg-[#ff0000]"} />\n', 0, 0],
        ['outline-\\0 nul control', '<button aria-label="Test" className={"outline-\\0"} />\n', 0, 0],
      ]) {
        const res = scanUiContent(src, "r110-esc.tsx", { tier: "all" });
        assert.equal(res.counts.floor, expFloor, `R110 A3 (${label}) floor mismatch`);
        assert.equal(res.counts.reflex, expReflex, `R110 A3 (${label}) reflex mismatch`);
      }
    }
  });

  section("r111", () => {
    // R111 regression tests (Area 3: JSX/prose in class expressions & astral escape masker offset alignment)
    {
      for (const [label, src, expFloor, expReflex] of [
        ['jsx && outline-none', '<div tabIndex={0} className={<Icon /> && "outline-none"} />\n', 1, 0],
        ['jsx ternary outline-none', '<div tabIndex={0} className={<Icon /> ? "outline-none" : "p-2"} />\n', 1, 0],
        ['jsx || arbitrary color', '<div className={<Icon /> || "bg-[#ff0000]"} />\n', 0, 1],
        ['fragment && outline-none', '<div tabIndex={0} className={<>hi</> && "outline-none"} />\n', 1, 0],
        ['jsx === x ternary', '<div tabIndex={0} className={<span>1</span> === x ? "outline-none" : "p-2"} />\n', 1, 0],
        ['cn(jsx && outline-none)', 'const x = cn(<Icon /> && "outline-none");\n', 1, 0],
        ['nested jsx className || arb', '<div tabIndex={0} className={<span tabIndex={0} className="outline-none" /> || "bg-[#ff0000]"} />\n', 1, 1],
        ['cn apostrophe in jsx prose', 'const a = cn(cond ? <span>don\'t</span> : "x", "outline-none");\n', 1, 0],
        ['cn open paren in jsx prose', 'const b = cn(<span>(</span>, "outline-none");\n', 1, 0],
        ['cn close paren in jsx child expr', 'const c = cn(<span>{fn(")")}</span>, "outline-none");\n', 1, 0],
        ['cn slash-slash in jsx prose', 'const d = cn(<span>// not a comment</span>, "outline-none");\n', 1, 0],
        ['cn slash-star in jsx prose', 'const e = cn(<span>/* not a comment</span>, "outline-none");\n', 1, 0],
        ['cn comma in jsx prose', 'const f = cn(<span>a, b</span>, "outline-none");\n', 1, 0],
        ['template apostrophe in jsx prose', '<div tabIndex={0} className={`${<span>don\'t</span> && "outline-none"}`} />\n', 1, 0],
        ['template close brace in jsx child expr', '<div tabIndex={0} className={`${<span>{fn("}")}</span> && "outline-none"}`} />\n', 1, 0],
        ['object key with jsx prose colon', '<div tabIndex={0} className={{ "outline-none": <span>a:b</span> && cond }} />\n', 1, 0],
        ['neg non-class jsx attr', '<div className={<span title="outline-none bg-[#ff0000]" />} />\n', 0, 0],
        ['neg jsx child expr string', '<div className={<span>{"outline-none bg-[#ff0000]"}</span>} />\n', 0, 0],
        ['neg non-class jsx || safe', '<div className={<span title="outline-none" /> || "p-2"} />\n', 0, 0],
        ['neg fn(jsx child expr)', '<div className={fn(<span>{"outline-none"}</span>)} />\n', 0, 0],
      ]) {
        const res = scanUiContent(src, "r111.tsx", { tier: "all" });
        assert.equal(res.counts.floor, expFloor, `R111 A3 (${label}) floor mismatch`);
        assert.equal(res.counts.reflex, expReflex, `R111 A3 (${label}) reflex mismatch`);
      }

      const astralLong = maskTailwindQuotedContentPreservingLines("\\u{1F525}".repeat(15) + " content-[outline-none]", "_", true);
      assert.equal(astralLong.includes("outline-none"), false, "R111 A3: astral \\u{1F525}x15 must mask content-[outline-none]");
      assert.equal(astralLong.includes("content-["), false, "R111 A3: astral \\u{1F525}x15 must mask content-[ prefix");

      const astralMid = maskTailwindQuotedContentPreservingLines("\\u{1F525} content-[a] transition-all [data-x=y]:block", "_", true);
      assert.equal(astralMid.includes("content-"), false, "R111 A3: single astral escape must fully mask content-[a]");
      assert.equal(astralMid.includes("c "), false, "R111 A3: astral offset must not leave leading 'c' unmasked");
      assert.ok(astralMid.includes("transition-all [data-x=y]:block"), "R111 A3: trailing classes must remain intact");

      const surrMasked = maskTailwindQuotedContentPreservingLines("\\uD83D\\uDD25 content-[outline-none] p-2", "_", true);
      assert.equal(surrMasked.includes("outline-none"), false, "R111 A3: surrogate pair escape must mask content-[outline-none]");
      assert.ok(surrMasked.includes("p-2"), "R111 A3: surrogate pair trailing utility preserved");

      const bCtrlMasked = maskTailwindQuotedContentPreservingLines("\\bcontent-[outline-none] p-2", "_", true);
      assert.equal(bCtrlMasked.includes("outline-none"), false, "R111 A3: \\b control must not spoof word char before content-[...]");
      assert.ok(bCtrlMasked.includes("p-2"), "R111 A3: \\b control trailing utility preserved");

      assert.equal(
        scanUiContent('<div tabIndex={0} className={"' + "\\u{1F525}".repeat(15) + ' content-[outline-none]"} />\n', "r111-astral.tsx", { tier: "floor" }).counts.floor,
        0,
        "R111 A3: end-to-end astral content-[outline-none] must not false-positive Floor"
      );
    }
  });

  section("r112", () => {
    // R112 regression tests (Area 3: quoted Tailwind arbitrary attribute variants in Floor/outline & Reflex)
    {
      for (const [label, src, file, expFloor, expReflex] of [
        ['quoted attr + uncond ring', '<button aria-label="Test" className=\'[data-state="open"]:focus:outline-none focus-visible:ring-2\' />\n', "r112.tsx", 0, 0],
        ['js-escaped quoted attr + ring', '<button aria-label="Test" className={"[data-state=\\"open\\"]:focus:outline-none focus-visible:ring-2"} />\n', "r112.tsx", 0, 0],
        ['quoted attr space + ring', '<button aria-label="Test" className=\'[data-label="a b"]:focus:outline-none focus-visible:ring-2\' />\n', "r112.tsx", 0, 0],
        ['quoted attr gt + ring', '<button aria-label="Test" className=\'[data-label="a>b"]:focus:outline-none focus-visible:ring-2\' />\n', "r112.tsx", 0, 0],
        ['quoted attr underscore + ring', '<button aria-label="Test" className=\'[data-label="a_b"]:focus:outline-none focus-visible:ring-2\' />\n', "r112.tsx", 0, 0],
        ['quoted attr escaped quote + ring', '<button aria-label="Test" className=\'[data-label="a\\"b"]:focus:outline-none focus-visible:ring-2\' />\n', "r112.tsx", 0, 0],
        ['css @apply quoted attr + ring', '.btn { @apply [aria-expanded="true"]:focus:outline-none focus-visible:ring-2; }\n', "r112.css", 0, 0],
        ['css @apply quoted attr semicolon/space + ring', '.btn { @apply [data-label="a; b"]:focus:outline-none focus-visible:ring-2; }\n', "r112.css", 0, 0],
        ['same-len diff quoted val', '<button aria-label="Test" className=\'[data-state="open"]:focus:outline-none [data-state="done"]:focus-visible:ring-2\' />\n', "r112.tsx", 1, 0],
        ['same quoted val', '<button aria-label="Test" className=\'[data-state="open"]:focus:outline-none [data-state="open"]:focus-visible:ring-2\' />\n', "r112.tsx", 0, 0],
        ['data-[...] same-len diff quoted val', '<button aria-label="Test" className=\'data-[state="open"]:focus:outline-none data-[state="done"]:focus-visible:ring-2\' />\n', "r112.tsx", 1, 0],
        ['[&[...]] same-len diff quoted val', '<button aria-label="Test" className=\'[&[data-state="open"]]:focus:outline-none [&[data-state="done"]]:focus-visible:ring-2\' />\n', "r112.tsx", 1, 0],
        ['cn() diff quoted val', '<button aria-label="Test" className={cn(\'[data-state="open"]:focus:outline-none\', \'[data-state="done"]:focus-visible:ring-2\')} />\n', "r112.tsx", 1, 0],
        ['cn() same quoted val', '<button aria-label="Test" className={cn(\'[data-state="open"]:focus:outline-none\', \'[data-state="open"]:focus-visible:ring-2\')} />\n', "r112.tsx", 0, 0],
        ['css @apply diff quoted val', '.btn { @apply [data-state="open"]:focus:outline-none [data-state="done"]:focus-visible:ring-2; }\n', "r112.css", 1, 0],
        ['[&[data-focus-visible="true"]] paired', '<button aria-label="Test" className=\'[&[data-focus-visible="true"]]:outline-none [&[data-focus-visible="true"]]:ring-2\' />\n', "r112.tsx", 0, 0],
        ['data-[focus-visible="true"] paired', '<button aria-label="Test" className=\'data-[focus-visible="true"]:outline-none data-[focus-visible="true"]:ring-2\' />\n', "r112.tsx", 0, 0],
        ['data-[focus-visible="false"] rejected', '<button aria-label="Test" className=\'data-[focus-visible="false"]:outline-none data-[focus-visible="false"]:ring-2\' />\n', "r112.tsx", 1, 0],
        ['spoofed quoted :focus-visible', '<button aria-label="Test" className=\'[data-msg=":focus-visible"]:ring-2 outline-none\' />\n', "r112.tsx", 1, 0],
        ['spoofed quoted :not(:focus-visible)', '<button aria-label="Test" className=\'[data-msg=":not(:focus-visible)"]:outline-none\' />\n', "r112.tsx", 1, 0],
        ['spoofed quoted [data-focus-visible=true]', '<button aria-label="Test" className=\'[data-msg="[data-focus-visible=true]"]:ring-2 outline-none\' />\n', "r112.tsx", 1, 0],
        ['real descendant quoted attr flagged', '<button aria-label="Test" className=\'[&_a[data-state="open"]]:focus:outline-none focus-visible:ring-2\' />\n', "r112.tsx", 1, 0],
        ['real child quoted attr flagged', '<button aria-label="Test" className=\'[&>a[data-state="open"]]:focus:outline-none focus-visible:ring-2\' />\n', "r112.tsx", 1, 0],
        ['core attr() quotes & url() color negative', '<div className=\'transition-[attr(data-x,"all")] w-[attr(data-x,"100vw")] bg-[url("https://x/#ff0000")]\' />\n', "r112.tsx", 0, 0],
      ]) {
        const res = scanUiContent(src, file, { tier: "all" });
        assert.equal(res.counts.floor, expFloor, `R112 A3 (${label}) floor mismatch`);
        assert.equal(res.counts.reflex, expReflex, `R112 A3 (${label}) reflex mismatch`);
      }
    }
  });

  section("r113", () => {
    // R113 regression tests (Area 3: cascade-aware outline checks in scanJsStyleObjectSpan & dynamic inline style="...")
    {
      for (const [label, src, file, checkFn] of [
        ['jsx style longhand restore', '<button style={{ outline: "none", outlineStyle: "solid", outlineWidth: "2px", outlineColor: "blue" }}>Go</button>\n', "r113.tsx", (c) => c === 0],
        ['jsx style shorthand restore', '<button style={{ outlineStyle: "none", outline: "2px solid blue" }}>Go</button>\n', "r113.tsx", (c) => c === 0],
        ['vue :style array restore', '<template><button :style="[{ outline: \'none\' }, { outline: \'2px solid blue\' }]">Go</button></template>\n', "r113.vue", (c) => c === 0],
        ['jsx style cond branch same obj restore', '<button style={cond ? { outline: "none", outline: "2px solid blue" } : { color: "red" }}>Go</button>\n', "r113.tsx", (c) => c === 0],
        ['jsx style spread cond before uncond restore', '<button style={{ ...(cond && { outline: "none" }), outline: "2px solid blue" }}>Go</button>\n', "r113.tsx", (c) => c === 0],
        ['neg jsx style boxShadow without focus', '<button style={{ outline: "none", boxShadow: "0 0 0 2px blue" }}>Go</button>\n', "r113.tsx", (c) => c === 1],
        ['neg jsx style width without style', '<button style={{ outline: "none", outlineWidth: "2px" }}>Go</button>\n', "r113.tsx", (c) => c === 1],
        ['neg jsx style !important before normal', '<button style={{ outline: "none !important", outline: "2px solid blue" }}>Go</button>\n', "r113.tsx", (c) => c === 1],
        ['neg jsx style restore then none', '<button style={{ outline: "2px solid blue", outline: "none" }}>Go</button>\n', "r113.tsx", (c) => c === 1],
        ['neg jsx style cond mutually exclusive', '<button style={cond ? { outline: "none" } : { outline: "2px solid blue" }}>Go</button>\n', "r113.tsx", (c) => c === 1],
        ['neg vue :style array cond second obj', '<template><button :style="[{ outline: \'none\' }, cond && { outline: \'2px solid blue\' }]">Go</button></template>\n', "r113.vue", (c) => c === 1],
        ['neg jsx style uncond restore then cond none', '<button style={{ outline: "2px solid blue", ...(cond && { outline: "none" }) }}>Go</button>\n', "r113.tsx", (c) => c === 1],
        ['svelte dyn color + outline cascade restore', '<button style="color: {c}; outline: none; outline: 2px solid blue;">Go</button>\n', "r113.svelte", (c) => c === 0],
        ['svelte outline none + dynamic solid {ring}', '<button style="outline: none; outline: 2px solid {ring};">Go</button>\n', "r113.svelte", (c) => c === 0],
        ['svelte dyn color + longhand outline restore', '<button style="color: {c}; outline: none; outline-style: solid; outline-width: 2px; outline-color: blue;">Go</button>\n', "r113.svelte", (c) => c === 0],
        ['svelte cond none + trailing restore', '<button style="outline: {ok ? \'none\' : \'2px solid red\'}; outline: 2px solid blue;">Go</button>\n', "r113.svelte", (c) => c === 0],
        ['neg svelte outline none + opaque {x}', '<button style="outline: none; outline: {x};">Go</button>\n', "r113.svelte", (c) => c === 1],
        ['neg svelte outline none + 2px solid transparent branch', '<button style="outline: none; outline: 2px solid {ok ? \'blue\' : \'transparent\'};">Go</button>\n', "r113.svelte", (c) => c >= 1],
        ['neg svelte outline restore + trailing cond none', '<button style="outline: 2px solid blue; outline: {ok ? \'none\' : \'2px solid red\'};">Go</button>\n', "r113.svelte", (c) => c === 1],
        ['neg svelte dyn color + outline none + width only', '<button style="color: {c}; outline: none; outline-width: 2px;">Go</button>\n', "r113.svelte", (c) => c === 1],
      ]) {
        const res = scanUiContent(src, file, { tier: "floor" });
        assert.ok(checkFn(res.counts.floor), `R113 A3 (${label}): unexpected floor=${res.counts.floor}`);
      }
    }
  });

  section("r116", () => {
    // R116 regression tests (Area 3: Stylis // line comments & // dsaf-ignore in <style jsx> and styled/css templates)
    {
      const sJsx1 = [
        "export const C = () => <style jsx>{\`",
        ".x {",
        "  // width: 100vw;",
        "  // outline: none;",
        "  // color: #112233;",
        "}",
        "\`}</style>;",
        "",
      ].join("\n");
      const r1 = scanUiContent(sJsx1, "r116-1.tsx", { tier: "all" });
      assert.equal(r1.counts.floor, 0, `R116 repro1 floor: ${JSON.stringify(r1.active)}`);
      assert.equal(r1.counts.reflex, 0, `R116 repro1 reflex: ${JSON.stringify(r1.active)}`);

      const sJsx2 = [
        "export const C = () => <style jsx>{\`",
        ".b {",
        "  // TODO { enable later",
        "}",
        ".b:focus { outline: none; }",
        ".b:focus-visible { outline: 2px solid red; }",
        "\`}</style>;",
        "",
      ].join("\n");
      const r2 = scanUiContent(sJsx2, "r116-2.tsx", { tier: "all" });
      assert.equal(r2.counts.floor, 0, `R116 repro2 brace-in-//: ${JSON.stringify(r2.active)}`);

      const sTpl3 = [
        'import styled from "styled-components";',
        "const B = styled.button\`",
        "  // dsaf-ignore dsaf/hardcoded-color -- temporary legacy token migration",
        "  color: #112233;",
        "  // width: 100vw;",
        "  // @apply bg-[#112233] outline-none;",
        "\`;",
        "",
      ].join("\n");
      const r3 = scanUiContent(sTpl3, "r116-3.tsx", { tier: "all" });
      assert.equal(r3.active.length, 0, `R116 repro3 active: ${JSON.stringify(r3.active)}`);
      assert.equal(r3.waived.length, 1, `R116 repro3 waived: ${JSON.stringify(r3.waived)}`);

      const sTplBrace = [
        'import styled from "styled-components";',
        "const B = styled.button\`",
        "  // TODO { enable later",
        "  &:focus { outline: none; }",
        "  &:focus-visible { outline: 2px solid red; }",
        "\`;",
        "",
      ].join("\n");
      const r4 = scanUiContent(sTplBrace, "r116-4.tsx", { tier: "all" });
      assert.equal(r4.counts.floor, 0, `R116 repro4 styled // TODO {: ${JSON.stringify(r4.active)}`);

      const sJsxUnclosed = [
        "export const C = () => <style jsx>{\`",
        "  // /* unclosed",
        "  .x { outline: none; }",
        "\`}</style>;",
        "",
      ].join("\n");
      const r5 = scanUiContent(sJsxUnclosed, "r116-5.tsx", { tier: "all" });
      assert.equal(r5.counts.floor, 1, `R116 repro5 // /* unclosed must still flag trailing rule`);

      const sCssCall = [
        'import { css } from "@emotion/react";',
        "export const c = css(\`",
        "  // color: #112233;",
        "  // width: 100vw;",
        "  color: var(--fg);",
        "\`);",
        "",
      ].join("\n");
      const r6 = scanUiContent(sCssCall, "r116-6.tsx", { tier: "all" });
      assert.equal(r6.counts.floor, 0, `R116 css() floor: ${JSON.stringify(r6.active)}`);
      assert.equal(r6.counts.reflex, 0, `R116 css() reflex: ${JSON.stringify(r6.active)}`);

      const sUrlHttp = 'import styled from "styled-components";\nconst B = styled.button`\n  background: url(https://cdn.example.com/a.png);\n  color: #112233;\n`;\n';
      const rUrl1 = scanUiContent(sUrlHttp, "r116-url1.tsx", { tier: "all" });
      assert.equal(rUrl1.counts.reflex, 1, `R116 url(https://...) negative must still flag color`);

      const sUrlProto = 'import styled from "styled-components";\nconst B = styled.button`\n  background: url(//cdn.example.com/a.png);\n  color: #112233;\n`;\n';
      const rUrl2 = scanUiContent(sUrlProto, "r116-url2.tsx", { tier: "all" });
      assert.equal(rUrl2.counts.reflex, 1, `R116 url(//...) negative must still flag color`);
    }
  });

  section("r117", () => {
    // R117 regression tests (Area 3: CSS-in-JS object mixed outline conditionals & composed template outline conditionals)
    {
      for (const [label, src] of [
        [
          "styled.div object mixed focus + non-focus outline none",
          'const B = styled.div(({ isFocused, noRing }) => ({ outline: isFocused ? (noRing ? "none" : "2px solid blue") : "0" }));\n',
        ],
        [
          "css() object mixed focus + non-focus outline none",
          'const c = css({ outline: !isFocused ? "0" : (noRing ? "none" : "2px solid blue") });\n',
        ],
        [
          "JSX sx mixed non-focus + focus outline none",
          'export const X = ({ noFocus, isFocused }: any) => <button aria-label="Test" sx={{ outline: noFocus ? "none" : (isFocused ? "2px solid blue" : "0") }} />;\n',
        ],
        [
          "JSX css mixed focus + non-focus outline none",
          'export const Y = ({ noRing, isFocused }: any) => <button aria-label="Test" css={{ outline: isFocused ? (noRing ? "none" : "2px solid blue") : "0" }} />;\n',
        ],
      ]) {
        const res = scanUiContent(src, "r117.tsx", { tier: "floor" });
        assert.ok(res.counts.floor >= 1, `R117 (${label}): expected floor >= 1, got ${res.counts.floor}`);
      }

      const r117ObjOk = scanUiContent(
        'const Ok = styled.div(({ isFocused }) => ({ outline: isFocused ? "2px solid blue" : "none" }));\n',
        "r117-ok.tsx",
        { tier: "floor" }
      );
      assert.equal(r117ObjOk.counts.floor, 0, `R117 styled.div object positive toggle must pass: ${JSON.stringify(r117ObjOk.active)}`);

      for (const [label, src] of [
        [
          "styled.button template outline: 2px solid ${isFocused ? blue : transparent}",
          'const Btn = styled.button`outline: 2px solid ${({ isFocused }) => (isFocused ? "blue" : "transparent")};`;\n',
        ],
        [
          "styled.button template outline: ${isFocused ? 2px : 0} solid blue",
          'const Btn = styled.button`outline: ${({ isFocused }) => (isFocused ? "2px" : "0")} solid blue;`;\n',
        ],
        [
          "css template outline: 2px solid ${isFocused ? blue : transparent}",
          'const cls = css`outline: 2px solid ${isFocused ? "blue" : "transparent"};`;\n',
        ],
        [
          "JSX style={`outline: 2px solid ${isFocused ? blue : transparent}`}",
          'export const Z = ({ isFocused }: any) => <button aria-label="Test" style={`outline: 2px solid ${isFocused ? "blue" : "transparent"}`} />;\n',
        ],
      ]) {
        const res = scanUiContent(src, "r117-tpl.tsx", { tier: "floor" });
        assert.equal(res.counts.floor, 0, `R117 (${label}): expected floor=0, got ${JSON.stringify(res.active)}`);
      }

      for (const [label, src] of [
        [
          "neg: styled.button template mixed focused transparent branch",
          'const Bad1 = styled.button`outline: 2px solid ${isFocused ? (noRing ? "transparent" : "blue") : "transparent"};`;\n',
        ],
        [
          "neg: styled.button template always transparent",
          'const Bad2 = styled.button`outline: 2px solid ${isFocused ? "transparent" : "transparent"};`;\n',
        ],
      ]) {
        const res = scanUiContent(src, "r117-tpl-neg.tsx", { tier: "floor" });
        assert.ok(res.counts.floor >= 1, `R117 (${label}): expected floor >= 1, got ${res.counts.floor}`);
      }
    }
  });

  section("r120", () => {
    {
      // R120 regression tests (CSS-in-JS conditional spread nested selector blocks & declarations)
      for (const [label, src] of [
        [
          "S1: conditional && nested &:focus-visible must not cover unconditional &:focus",
          'const S1 = styled.button({ "&:focus": { outline: "none" }, ...(cond && { "&:focus-visible": { outline: "2px solid blue" } }) });\n',
        ],
        [
          "S2: ternary spread nested &:focus-visible must not cover unconditional &:focus",
          'const S2 = styled.button({ "&:focus": { outline: "none" }, ...(cond ? { "&:focus-visible": { outline: "2px solid blue" } } : {}) });\n',
        ],
        [
          "S3: conditional && boxShadow inside &:focus-visible must not cover unconditional &:focus",
          'const S3 = styled.button({ "&:focus": { outline: "none" }, "&:focus-visible": { ...(cond && { boxShadow: "0 0 0 2px blue" }) } });\n',
        ],
        [
          "S4: ternary spread outline inside &:focus-visible must not cover unconditional &:focus",
          'const S4 = styled.button({ "&:focus": { outline: "none" }, "&:focus-visible": { ...(cond ? { outline: "2px solid blue" } : {}) } });\n',
        ],
        [
          "S5: conditional && boxShadow sibling inside same &:focus-visible must not cover unconditional outline: none",
          'const S5 = styled.button({ "&:focus-visible": { outline: "none", ...(cond && { boxShadow: "0 0 0 2px blue" }) } });\n',
        ],
      ]) {
        const res = scanUiContent(src, "r120-cond-spread-neg.tsx", { tier: "floor" });
        assert.ok(res.counts.floor >= 1, `R120 (${label}): expected floor >= 1, got ${res.counts.floor}`);
      }
      for (const [label, src] of [
        [
          "Ok1: &:focus and &:focus-visible inside same conditional spread object cover each other",
          'const Ok1 = styled.button({ ...(cond && { "&:focus": { outline: "none" }, "&:focus-visible": { outline: "2px solid blue" } }) });\n',
        ],
        [
          "Ok2: outline: none and boxShadow inside same conditional spread object cover each other",
          'const Ok2 = styled.button({ "&:focus-visible": { ...(cond && { outline: "none", boxShadow: "0 0 0 2px blue" }) } });\n',
        ],
      ]) {
        const res = scanUiContent(src, "r120-cond-spread-pos.tsx", { tier: "floor" });
        assert.equal(res.counts.floor, 0, `R120 (${label}): expected floor=0, got ${JSON.stringify(res.active)}`);
      }
    }
  });

  section("r142", () => {
    // R142: Tailwind & CSS :focus-within and descendant :has(:focus) coverage
    {
      for (const [label, cls, expFloor] of [
        ["focus-within -> focus-visible bad", "focus-within:outline-none focus-visible:ring-2", 1],
        ["focus-within -> focus bad", "focus-within:outline-none focus:ring-2", 1],
        ["focus-within -> stacked focus-within:focus-visible bad", "focus-within:outline-none focus-within:focus-visible:ring-2", 1],
        ["focus-within -> stacked focus-within:focus bad", "focus-within:outline-none focus-within:focus:ring-2", 1],
        ["group-focus-within -> group-focus-visible bad", "group-focus-within:outline-none group-focus-visible:ring-2", 1],
        ["peer-focus-within -> peer-focus-visible bad", "peer-focus-within:outline-none peer-focus-visible:ring-2", 1],
        ["child *:focus-within -> *:focus-visible bad", "*:focus-within:outline-none *:focus-visible:ring-2", 1],
        ["arb child [&_div]:focus-within -> focus-visible bad", "[&_div]:focus-within:outline-none [&_div]:focus-visible:ring-2", 1],
        ["focus-within -> focus-within ok", "focus-within:outline-none focus-within:ring-2", 0],
        ["group-focus-within -> group-focus-within ok", "group-focus-within:outline-none group-focus-within:ring-2", 0],
        ["child *:focus-within -> *:focus-within ok", "*:focus-within:outline-none *:focus-within:ring-2", 0],
        ["child *:focus-within -> wrapper focus-within ok", "*:focus-within:outline-none focus-within:ring-2", 0],
      ]) {
        const res = scanUiContent(`<div tabIndex={0} className="${cls}"><button>x</button></div>\n`, `r142-tw-${label}.tsx`, { tier: "floor" });
        assert.equal(res.counts.floor, expFloor, `R142 TW (${label}): ${JSON.stringify(res.active)}`);
      }

      for (const [label, cssSrc, expFloor] of [
        ["css @apply focus-within -> focus-visible ring bad", ".card { @apply focus-within:outline-none focus-visible:ring-2; }\n", 1],
        ["css @apply focus-within -> focus-visible outline bad", ".card { @apply focus-within:outline-none focus-visible:outline-2; }\n", 1],
        ["css @apply focus-within -> focus-within ok", ".card { @apply focus-within:outline-none focus-within:ring-2; }\n", 0],
        ["css :focus-within vs :focus-within:focus-visible bad", ".card:focus-within { outline: none; }\n.card:focus-within:focus-visible { outline: 2px solid blue; }\n", 1],
        ["css :focus-within later override lost bad", ".card:focus-within { outline: 2px solid blue; }\n.card:focus-within { outline: none; }\n", 1],
        ["css :focus-within later override ok", ".card:focus-within { outline: none; }\n.card:focus-within { outline: 2px solid blue; }\n", 0],
        ["css @layer :focus-within override ok", "@layer base { .card:focus-within { outline: none; } }\n.card:focus-within { outline: 2px solid blue; }\n", 0],
        ["css ancestor :focus-within child .btn vs .btn:focus-visible ok", ".card:focus-within .btn { outline: none; }\n.card:focus-within .btn:focus-visible { outline: 2px solid blue; }\n", 0],
        ["css .card:has(:focus) -> .card:focus-within ok", ".card:has(:focus) { outline: none; }\n.card:focus-within { outline: 2px solid blue; }\n", 0],
        ["css .card:has(> :focus) -> .card:focus-within ok", ".card:has(> :focus) { outline: none; }\n.card:focus-within { outline: 2px solid blue; }\n", 0],
        ["css sibling .card:has(+ :focus) -> .card:focus-within bad", ".card:has(+ :focus) { outline: none; }\n.card:focus-within { outline: 2px solid blue; }\n", 1],
        ["css higher-spec .card:has(input.field:focus) -> .card:focus-within outline bad", ".card:has(input.field:focus) { outline: none; }\n.card:focus-within { outline: 2px solid blue; }\n", 1],
        ["css .card:has(input.field:focus) -> .card:focus-within box-shadow ok", ".card:has(input.field:focus) { outline: none; }\n.card:focus-within { box-shadow: 0 0 0 2px blue; }\n", 0],
        ["css .card:has(:focus) -> .card:focus-within @apply focus-visible bad", ".card:has(:focus) { outline: none; }\n.card:focus-within { @apply focus-visible:ring-2; }\n", 1],
      ]) {
        const res = scanUiContent(cssSrc, `r142-css-${label}.css`, { tier: "floor" });
        assert.equal(res.counts.floor, expFloor, `R142 CSS (${label}): ${JSON.stringify(res.active)}`);
      }
    }
  });

  section("r143", () => {
    // R143: Nested callback / helper / class / object-method return isolation in JS/CSS-in-JS blocks
    {
      for (const [label, src] of [
        [
          "sx inner map arrow return",
          'export const A = () => <Box sx={(t) => { const unused = items.map(() => { return { outline: "none" }; }); return { color: t.c }; }} />;\n',
        ],
        [
          "styled fn inner map arrow return",
          'export const B = styled.div(() => { const xs = items.map(() => { return { outline: "none" }; }); return { color: "var(--fg)" }; });\n',
        ],
        [
          "css fn inner TS-typed helper function return",
          'export const C = () => <Box css={(t) => { function helper(): { outline: string } { return { outline: "none" }; } return { color: t.c }; }} />;\n',
        ],
        [
          "sx inner arrow helper, obj method, and class method",
          'export const D = () => <Box sx={(t) => { const helper = () => { return { outline: "none" }; }; const obj = { m() { return { outline: "none" }; } }; class H { g() { return { outline: "none" }; } } return { color: t.c }; }} />;\n',
        ],
        [
          "styled template interp inner helper fn & arrow",
          'export const E = styled.button`outline: ${({ active }) => { function helper() { return "none"; } const h2 = () => { return "none"; }; return "2px solid var(--r)"; }};`;\n',
        ],
      ]) {
        const res = scanUiContent(src, "r143-nested-ret-pos.tsx", { tier: "floor" });
        assert.equal(res.counts.floor, 0, `R143 pos (${label}): ${JSON.stringify(res.active)}`);
      }
      for (const [label, src] of [
        [
          "sx direct if-branch outline:none still caught",
          'export const A = () => <Box sx={(t) => { if (t.dark) { return { outline: "none" }; } return { color: t.c }; }} />;\n',
        ],
        [
          "sx direct try/catch outline:none still caught",
          'export const B = () => <Box sx={(t) => { try { return { outline: "none" }; } catch (e) { return { color: t.c }; } }} />;\n',
        ],
        [
          "styled template interp if-branch return none still caught",
          'export const C = styled.button`outline: ${({ active }) => { if (active) { return "none"; } return "2px solid var(--r)"; }};`;\n',
        ],
      ]) {
        const res = scanUiContent(src, "r143-nested-ret-neg.tsx", { tier: "floor" });
        assert.ok(res.counts.floor >= 1, `R143 neg (${label}): expected floor >= 1, got ${res.counts.floor}`);
      }
    }
  });

  section("r144", () => {
    // R144: Nested :is()/:where() focus & :has(:focus*) stripping in splitTailwindVariants + analyzeTailwindOutline
    {
      for (const [tok, expConds, expKind, expTargets] of [
        ["[&.active:is(:focus-visible)]:outline-none", ["[&.active]"], "focus-visible", []],
        ["[&.active:is(:hover,:focus-visible)]:outline-none", ["[&.active]"], "focus-visible", []],
        ["[&.active:where(:hover,:focus)]:outline-none", ["[&.active]"], "focus", []],
        ["[&:is(:hover,:focus):not(:disabled)]:outline-none", ["[&:not(:disabled)]"], "focus", []],
        ["[&:is(:hover,:has(:focus-visible))]:outline-none", [], "has-focus", []],
        ["[&.active:is(:hover,:has(:focus-visible))]:outline-none", ["[&.active]"], "has-focus", []],
        ["[&.active:is(:hover,_:focus-visible)]:outline-none", ["[&.active]"], "focus-visible", []],
        ["[&.active:is(:where(:hover,:focus-visible))]:outline-none", ["[&.active]"], "focus-visible", []],
        ["[&:is(:hover,:focus-visible):is(.a,.b)]:outline-none", ["[&:is(.a,.b)]"], "focus-visible", []],
        ["[&.active:is(.a:focus-visible,.b:focus-visible)]:outline-none", ["[&.active:is(.a,.b)]"], "focus-visible", []],
        ["[&.active:focus-visible:not(:focus)]:outline-none", ["[&.active:not(:focus)]"], "focus-visible", []],
        ["[&:has(:focus-visible):not(:has(:focus))]:outline-none", ["[&:not(:has(:focus))]"], "has-focus", []],
        ["[&_button:is(:focus-visible)]:outline-none", [], "focus-visible", ["[&_button]"]],
        ["group-[:is(:focus-visible)]:outline-none", [], "focus-visible", []],
        ["group-[.active:is(:focus-visible)]:outline-none", ["group-[.active]"], "focus-visible", []],
      ]) {
        const info = splitTailwindVariants(tok);
        assert.equal(info.focusKind, expKind, `R144 splitTailwindVariants(${tok}) focusKind`);
        assert.deepEqual([...info.condPrefixes], expConds, `R144 splitTailwindVariants(${tok}) condPrefixes`);
        assert.deepEqual([...info.targetPrefixes], expTargets, `R144 splitTailwindVariants(${tok}) targetPrefixes`);
      }

      for (const safeCls of [
        "[&.active:is(:focus-visible)]:outline-none [&.active]:focus-visible:ring-2",
        "[&.active:is(:hover,:focus-visible)]:outline-none [&.active]:focus-visible:ring-2",
        "[&.active:where(:hover,:focus)]:outline-none [&.active]:focus-visible:ring-2",
        "[&:is(:hover,:focus):not(:disabled)]:outline-none [&:not(:disabled)]:focus-visible:ring-2",
        "[&:is(:hover,:has(:focus-visible))]:outline-none focus-within:ring-2",
        "[&.active:is(:hover,:has(:focus-visible))]:outline-none [&.active]:focus-within:ring-2",
        "[&_button:is(:focus-visible)]:outline-none [&_button]:focus-visible:ring-2",
        "group-[:is(:focus-visible)]:outline-none group-focus-visible:ring-2",
      ]) {
        assert.equal(analyzeTailwindOutline(safeCls).naked, false, `R144 safe pairing '${safeCls}' must not flag naked`);
      }

      for (const badCls of [
        "[&.active:is(:hover,:focus-visible)]:outline-none [&.active:is(:hover,)]:focus-visible:ring-2",
        "[&:is(:hover,:has(:focus-visible))]:outline-none [&:is(:hover,)]:focus-within:ring-2",
        "[&.active:is(:hover,:focus-visible)]:outline-none [&.other]:focus-visible:ring-2",
      ]) {
        assert.equal(analyzeTailwindOutline(badCls).naked, true, `R144 negative pairing '${badCls}' must flag naked`);
      }

      const deepTok = `[&.active${":is(".repeat(2000)}:focus-visible${")".repeat(2000)}]:outline-none`;
      const deepInfo = splitTailwindVariants(deepTok);
      assert.equal(deepInfo.focusKind, "focus-visible");
      assert.deepEqual([...deepInfo.condPrefixes], ["[&.active]"]);
    }
  });

  section("r145", () => {
    // R145: collectUiFiles symlink deduplication/canonical priority & Tailwind arbitrary outline/border shorthand widths
    {
      const r145Dir = join(scratch, "r145");
      mkdirSync(join(r145Dir, "file-sym/src"), { recursive: true });
      writeFileSync(join(r145Dir, "file-sym/src/bad.css"), "button:focus { outline: none; }\n");
      mkdirSync(join(r145Dir, "dir-sym/src"), { recursive: true });
      writeFileSync(join(r145Dir, "dir-sym/src/bad.css"), "button:focus { outline: none; }\n");
      const fileSymOk =
        trySymlink("bad.css", join(r145Dir, "file-sym/src/a-alias.css")) &&
        trySymlink("src/bad.css", join(r145Dir, "file-sym/a-root-alias.css"));
      if (fileSymOk) {
        const fsFiles = collectUiFiles(join(r145Dir, "file-sym")).map((f) => f.rel);
        assert.deepEqual(fsFiles, ["src/bad.css"], `R145 file-sym expected canonical src/bad.css only: ${JSON.stringify(fsFiles)}`);
        assert.equal(checkTarget(join(r145Dir, "file-sym"), { tier: "floor" }).counts.floor, 1);
      }
      if (trySymlink("src", join(r145Dir, "dir-sym/a-link"), "dir")) {
        const dsFiles = collectUiFiles(join(r145Dir, "dir-sym")).map((f) => f.rel);
        assert.deepEqual(dsFiles, ["src/bad.css"], `R145 dir-sym expected canonical src/bad.css only: ${JSON.stringify(dsFiles)}`);
        assert.equal(checkTarget(join(r145Dir, "dir-sym"), { tier: "floor" }).counts.floor, 1);
      }

      for (const safeArbCls of [
        "outline-none focus-visible:[outline:auto]",
        "outline-none focus-visible:[outline:solid]",
        "outline-none focus-visible:[outline:medium_solid]",
        "outline-none focus-visible:[outline:thin_dashed_#1d4ed8]",
        "outline-none focus-visible:[border:solid]",
        "outline-none focus-visible:[border:medium_solid]",
        "outline-none focus-visible:outline-solid focus-visible:outline-[medium]",
      ]) {
        const res = scanUiContent(`<button className="${safeArbCls}">Go</button>\n`, "r145-safe-arb.tsx", { tier: "floor" });
        assert.equal(res.counts.floor, 0, `R145 safe arbitrary '${safeArbCls}' must pass Floor`);
      }

      for (const badArbCls of [
        "outline-none focus-visible:[border:auto]",
        "outline-none focus-visible:[outline:medium]",
        "outline-none focus-visible:[outline:solid] focus-visible:outline-0",
        "outline-none focus-visible:[outline-style:solid]",
      ]) {
        const res = scanUiContent(`<button className="${badArbCls}">Go</button>\n`, "r145-bad-arb.tsx", { tier: "floor" });
        assert.equal(res.counts.floor, 1, `R145 negative arbitrary '${badArbCls}' must fail Floor`);
      }
    }
  });

  section("r146", () => {
    // R146: Reflex markup-aware --* custom property blanking (Vue :style / JSX & Astro prose apostrophes), size-screen, and --dir/--sarif flag guards
    {
      const r146Vue = '<template><div :style="{ color: \'red\', \'--x\': \'#222\', \'--y\': \'1px !important\' }" /></template>\n';
      assert.deepEqual(scanUiContent(r146Vue, "r146.vue", { tier: "all" }).active, [], "R146 Vue :style 2nd+ key custom props must be blanked");

      const r146Tsx = 'export const A = () => <><p>Users\' guide</p><div style={{ color: "red", "--x": "#222", "--y": "1px !important" }} /></>;\n';
      assert.deepEqual(scanUiContent(r146Tsx, "r146.tsx", { tier: "all" }).active, [], "R146 TSX prose apostrophe before custom prop must stay blanked");

      const r146Astro = '---\n---\n<p>Users\' guide</p><div style={{ color: "red", "--x": "#222" }} />\n';
      assert.deepEqual(scanUiContent(r146Astro, "r146.astro", { tier: "all" }).active, [], "R146 Astro prose apostrophe before custom prop must stay blanked");

      const r146NegTsx = 'export const A = () => <div style={{ "--x": "#222", color: "#ff0000" }} />;\n';
      assert.equal(scanUiContent(r146NegTsx, "r146-neg.tsx", { tier: "all" }).counts.reflex, 1, "R146 sibling hardcoded #ff0000 must still be flagged");

      assert.equal(isTw100vwCore("size-screen"), true);
      assert.equal(isTw100vwCore("size-screen-md"), false);
      assert.equal(scanUiContent('<div className="size-screen" />\n', "r146-vw.tsx", { tier: "floor" }).counts.floor, 1);
      assert.equal(scanUiContent(".a { @apply size-screen; }\n", "r146-vw.css", { tier: "floor" }).counts.floor, 1);
      assert.equal(scanUiContent('<div className="size-screen-md" />\n', "r146-vw-ok.tsx", { tier: "floor" }).counts.floor, 0);

      const r146CliCwd = join(scratch, "r146-hook-cli");
      mkdirSync(join(r146CliCwd, "proj"), { recursive: true });
      writeFileSync(join(r146CliCwd, "proj/a.css"), ".ok { color: var(--fg); }\n");
      const hookSelfPath = fileURLToPath(HOOK_MODULE_URL);
      for (const badCli of [
        ["install", "--dir=-h", "--local"],
        ["install", "--dir=--json", "--local"],
        ["check", "proj", "--sarif=-h"],
      ]) {
        const res = spawnSync(process.execPath, [hookSelfPath, ...badCli], { cwd: r146CliCwd, encoding: "utf8" });
        assert.equal(res.status, 2, `R146 CLI ${badCli.join(" ")} expected exit 2, got ${res.status}: ${res.stderr}`);
      }
      assert.equal(existsSync(join(r146CliCwd, "-h")), false);
      assert.equal(existsSync(join(r146CliCwd, "--json")), false);
    }
  });

  section("r147", () => {
    // Round 147: Vue <style scoped> adds +[0, 1, 0] specificity (except pure :global(...))
    {
      assert.equal(
        scanUiContent(
          "<style scoped>button:focus { outline: none; }</style>\n<style>button:focus-visible { outline: 2px solid var(--ring); }</style>\n",
          "r147.vue",
          { surfaceMode: "operate" }
        ).counts.floor,
        1,
        "R147: scoped button:focus [0,2,1] must not be considered covered by unscoped button:focus-visible [0,1,1]"
      );
      assert.equal(
        scanUiContent(
          "<style scoped>button:focus { outline: none; }</style>\n<style>button:focus-visible { outline: 2px solid var(--ring) !important; }</style>\n",
          "r147.vue",
          { surfaceMode: "operate" }
        ).counts.floor,
        0,
        "R147: !important on unscoped button:focus-visible recovers scoped normal outline removal"
      );
      assert.equal(
        scanUiContent(
          "<style scoped>button:focus { outline: none; }\nbutton:focus-visible { outline: 2px solid var(--ring); }</style>\n",
          "r147.vue",
          { surfaceMode: "operate" }
        ).counts.floor,
        0,
        "R147: later button:focus-visible inside same <style scoped> covers button:focus"
      );
      assert.equal(
        scanUiContent(
          "<style>button:focus-visible { outline: 2px solid var(--ring); }</style>\n<style scoped>button { outline: none; }</style>\n",
          "r147.vue",
          { surfaceMode: "operate" }
        ).counts.floor,
        1,
        "R147: tied [0,1,1] later scoped button overrides earlier unscoped button:focus-visible"
      );
      assert.equal(
        scanUiContent(
          "<style scoped>button { outline: none; }</style>\n<style>button:focus-visible { outline: 2px solid var(--ring); }</style>\n",
          "r147.vue",
          { surfaceMode: "operate" }
        ).counts.floor,
        0,
        "R147: tied [0,1,1] later unscoped button:focus-visible recovers earlier scoped button"
      );
      assert.equal(
        scanUiContent(
          "<style scoped>button.btn:focus { outline: none; }</style>\n<style>button.btn.btn:focus-visible { outline: 2px solid var(--ring); }</style>\n",
          "r147.vue",
          { surfaceMode: "operate" }
        ).counts.floor,
        0,
        "R147: unscoped [0,3,1] beats scoped [0,3,1] when later in source order"
      );
      assert.equal(
        scanUiContent(
          "<style scoped>:global(button:focus) { outline: none; }\n:global(button:focus-visible) { outline: 2px solid var(--ring); }</style>\n",
          "r147.vue",
          { surfaceMode: "operate" }
        ).counts.floor,
        0,
        "R147: pure :global(...) inside <style scoped> with sibling :global(:focus-visible) passes"
      );
      const r147ScChecker = createFocusSafetyChecker([], []);
      assert.deepEqual(
        r147ScChecker.computeScopedSpecificity(":global(button:focus)", { isScoped: true }),
        r147ScChecker.computeScopedSpecificity(":global(button:focus)", { isScoped: false }),
        "R147: pure :global(...) inside <style scoped> must not add +[0,1,0]"
      );
      const r147DeepUnscopedSpec = r147ScChecker.computeScopedSpecificity(".wrap :global(button:focus)", { isScoped: false });
      assert.deepEqual(
        r147ScChecker.computeScopedSpecificity(".wrap :global(button:focus)", { isScoped: true }),
        [r147DeepUnscopedSpec[0], r147DeepUnscopedSpec[1] + 1, r147DeepUnscopedSpec[2]],
        "R147: scoped ancestor before :global(...) still receives +[0,1,0]"
      );
    }
  });

  section("r148", () => {
    // Round 148: Reflex #hex matching for SCSS interpolation, unspaced value tokens, and negative guards
    {
      for (const [src, fname] of [
        [".a { background: #{#abcdef}; }\n", "interp.scss"],
        [".a { border: 1px solid#ff0000; }\n", "adjacent.css"],
        [".a { border: calc(1 * 1px)#ff0000; }\n", "calc.css"],
        ['export const A = () => <div style={{ border: "1px solid#ff0000" }} />;\n', "inline.tsx"],
      ]) {
        const res = scanUiContent(src, fname, { tier: "reflex" });
        assert.equal(res.counts.reflex, 1, `R148 ${fname} expected 1 reflex finding: ${JSON.stringify(res)}`);
        assert.equal(res.active[0]?.ruleId, "dsaf/hardcoded-color");
      }
      const twRes = scanUiContent(
        'export const B = () => <div className="border-[1px_solid#ff0000]" />;\n',
        "tw.tsx",
        { tier: "reflex" }
      );
      assert.equal(twRes.counts.reflex, 1, `R148 tw.tsx expected 1 reflex finding: ${JSON.stringify(twRes)}`);
      assert.equal(twRes.active[0]?.ruleId, "dsaf/tailwind-arbitrary");

      assert.equal(
        scanUiContent('<div style="padding: 8px;&#160;color: var(--fg)" />\n', "entity.html", { tier: "reflex" }).counts.reflex,
        0,
        "R148 entity.html HTML entity &#160 must not be flagged"
      );
      assert.equal(
        scanUiContent(
          'class X { #abc = "var(--fg)"; render() { return <div style={{ color: this.#abc }} />; } }\n',
          "priv.tsx",
          { tier: "reflex" }
        ).counts.reflex,
        0,
        "R148 priv.tsx private field #abc must not be flagged"
      );
    }
  });

  section("r150", () => {
    // Round 150: rawNumeric in template/+ concat (no bogus px) & JS escape decoding in style expressions
    {
      assert.equal(
        scanUiContent(
          'export const A = () => <button aria-label="Test" style={{ ...(isFocused ? { outline: "none", boxShadow: `0 0 0 ${2}px currentColor` } : { outline: "none" }) }} />;\n',
          "r150-tpl-bs.tsx"
        ).counts.floor,
        0,
        "R150 template boxShadow 0 0 0 ${2}px must satisfy focus replacement (no 2pxpx)"
      );
      assert.equal(
        scanUiContent(
          'export const B = () => <button aria-label="Test" style={{ ...(isFocused ? { outline: "none", boxShadow: "0 0 0 " + 2 + "px currentColor" } : { outline: "none" }) }} />;\n',
          "r150-plus-bs.tsx"
        ).counts.floor,
        0,
        "R150 plus boxShadow + 2 + 'px' must satisfy focus replacement (no 2pxpx)"
      );
      for (const [src, fn] of [
        ['export const C = () => <div style={{ width: `${100}vw` }} />;\n', "r150-tpl-vw.tsx"],
        ['export const D = () => <div style={{ width: 100 + "vw" }} />;\n', "r150-plus-vw.tsx"],
        ['export const E = () => <div style={{ width: "100\\u0076w" }} />;\n', "r150-esc-vw1.tsx"],
        ['export const F = () => <div style={{ width: `100\\x76w` }} />;\n', "r150-esc-vw2.tsx"],
        ['export const G = () => <div style={{ width: "100\\\nvw" }} />;\n', "r150-esc-vw3.tsx"],
      ]) {
        const res = scanUiContent(src, fn, { surfaceMode: "operate" });
        assert.equal(res.active.some((f) => f.ruleId === "dsaf/no-100vw"), true, `R150 ${fn} must fire dsaf/no-100vw`);
      }

      const trRes = scanUiContent(
        'export const T1 = () => <div style={{ transition: `all ${0.2}s` }} />;\nexport const T2 = () => <div style={{ transition: `all ${.2}s` }} />;\n',
        "r150-tr.tsx"
      );
      assert.equal(trRes.active.filter((f) => f.ruleId === "dsaf/no-transition-all").length, 2);
      assert.equal(trRes.active.some((f) => /pxs/.test(f.message)), false, `R150 transition message must not contain 'pxs': ${JSON.stringify(trRes.active)}`);

      assert.equal(
        scanUiContent(
          'export const EscOk = () => <button aria-label="Test" style={{ outline: isFocused ? "2px\\tsolid\\tcurrentColor" : "none" }} />;\n',
          "r150-esc-ok.tsx"
        ).counts.floor,
        0,
        "R150 decoded \\t outline string must clear unfocused none branch"
      );
      const escTr = scanUiContent(
        'export const EscTr = () => <div style={{ transition: "\\u0061ll 0.2s" }} />;\n',
        "r150-esc-tr.tsx"
      );
      assert.equal(escTr.active.some((f) => f.ruleId === "dsaf/no-transition-all"), true, "R150 decoded \\u0061ll must fire dsaf/no-transition-all");

      assert.equal(
        scanUiContent('<button style="outline: {2}px solid currentColor">OK</button>\n', "r150.svelte").counts.floor,
        0,
        "R150 Svelte template outline must pass"
      );
      assert.equal(
        scanUiContent('<div style:width="{100}vw">W</div>\n', "r150-vw.svelte", { surfaceMode: "operate" }).active.some((f) => f.ruleId === "dsaf/no-100vw"),
        true,
        "R150 Svelte style:width={100}vw must fire dsaf/no-100vw"
      );
      assert.equal(
        scanUiContent(
          'export const St = styled.button`&:focus-visible { outline: none; box-shadow: 0 0 0 ${2}px currentColor; }`;\n',
          "r150-styled.tsx"
        ).counts.floor,
        0,
        "R150 styled-components :focus-visible box-shadow template must pass"
      );
      assert.equal(
        scanUiContent(
          'export const Ow = () => <button aria-label="Test" style={{ outlineStyle: "solid", outlineWidth: isFocused ? 2 : 0 }} />;\n',
          "r150-ow.tsx"
        ).counts.floor,
        0,
        "R150 standalone numeric outlineWidth: 2 must remain 2px visible"
      );
    }
  });

  section("r151", () => {
    // Round 151: single-argument & compound :where(...) / :is(...) expansion and specificity preservation
    {
      for (const [css, fn, desc] of [
        [
          '@layer base {\n  button:where([type="button"]):focus-visible { outline: none; }\n}\nbutton:focus-visible { outline: 2px solid blue; }\n',
          "r151-where-layer.css",
          "single-arg :where([type=button]) in @layer base overridden by unlayered button:focus-visible",
        ],
        [
          ".btn:where(.ghost):focus-visible { outline: none; }\n.btn:focus-visible { outline: 2px solid blue; }\n",
          "r151-where-class.css",
          "single-arg .btn:where(.ghost) overridden by later .btn:focus-visible",
        ],
        [
          "@layer base {\n  .btn:where(button):focus-visible { outline: none; }\n}\nbutton:focus-visible { outline: 2px solid blue; }\n",
          "r151-where-tag.css",
          "compound .btn:where(button) tag insertion in @layer base overridden by unlayered button:focus-visible",
        ],
        [
          ".card:where(.panel) button:focus-visible { outline: none; }\n.card:focus-within { outline: 2px solid blue; }\n",
          "r151-where-anc.css",
          "ancestor compound .card:where(.panel) covered by .card:focus-within",
        ],
        [
          "@layer base {\n  button:is(#primary):focus-visible { outline: none; }\n}\nbutton:focus-visible { outline: 2px solid blue; }\n",
          "r151-is-layer.css",
          "@layer base :is(#primary) overridden by unlayered button:focus-visible",
        ],
      ]) {
        const res = scanUiContent(css, fn, { tier: "floor" });
        assert.equal(res.counts.floor, 0, `R151 ${desc} must pass: ${JSON.stringify(res.active)}`);
      }

      for (const [css, fn, desc] of [
        [
          ".btn:where(button):focus-visible { outline: none; }\nbutton:focus-visible { outline: 2px solid blue; }\n",
          "r151-neg-tag-spec.css",
          "same-layer .btn:where(button) [0,2,0] > button [0,1,1] must remain flagged",
        ],
        [
          "button:is(#primary):focus-visible { outline: none; }\nbutton:focus-visible { outline: 2px solid blue; }\n",
          "r151-neg-spec.css",
          "same-layer button:is(#primary) [1,1,1] > button [0,1,1] must remain flagged",
        ],
        [
          'button:focus-visible { outline: 2px solid blue; }\nbutton:where([type="button"]):focus-visible { outline: none; }\n',
          "r151-neg-order.css",
          "equal specificity replacement earlier than :where(...) removal must remain flagged",
        ],
        [
          "button:focus-visible { outline: none; }\n:where(button):focus-visible { outline: 2px solid blue; }\n",
          "r151-neg-rep-where.css",
          "replacement :where(button):focus-visible [0,1,0] < button:focus-visible [0,1,1] must remain flagged",
        ],
        [
          "button:focus-visible { outline: none; }\nbutton:where(:not(.plain)):focus-visible { outline: 2px solid blue; }\n",
          "r151-neg-not.css",
          "narrowed :where(:not(.plain)) replacement must not cover button:focus-visible",
        ],
      ]) {
        const res = scanUiContent(css, fn, { tier: "floor" });
        assert.equal(res.counts.floor, 1, `R151 negative control (${desc}) must flag 1 floor finding: ${JSON.stringify(res)}`);
        assert.equal(res.active[0]?.ruleId, "dsaf/no-outline-none-naked");
      }
    }
  });

  section("r152", () => {
    // Round 152: skip TS generic call arguments in hasComparisonOp / scanFallbackLiterals / hasTopComp
    {
      const repro = [
        'export const A = () => <button aria-label="Test" className={cva<Props>("outline-none bg-[#112233]")()} />;',
        'export const B = () => <button aria-label="Test" className={cn<Props>("outline-none p-[12px]") || "px-2"} />;',
        'export const C = ({ ok }: { ok: boolean }) => <button aria-label="Test" className={ok && customFn<Props>("transition-all w-[100vw]")} />;',
        'export const D = () => <button aria-label="Test" className={cva("outline-none bg-[#445566]")()} />;',
      ].join("\n") + "\n";
      const reproRes = scanUiContent(repro, "r152-generics.tsx", { tier: "all", surfaceMode: "operate" });
      assert.equal(reproRes.counts.floor, 5, `R152 generics expected 5 floor findings: ${JSON.stringify(reproRes.active)}`);
      assert.equal(reproRes.counts.reflex, 3, `R152 generics expected 3 reflex findings: ${JSON.stringify(reproRes.active)}`);

      assert.equal(
        scanUiContent(
          'export const N1 = () => <button className={fn<Record<string, { a: number; b: () => void }>>("outline-none")} />;\n',
          "r152-nested.tsx"
        ).active.some((f) => f.ruleId === "dsaf/no-outline-none-naked"),
        true,
        "R152 nested generic object/arrow type must not hide outline-none"
      );
      assert.equal(
        scanUiContent(
          'export const N2 = () => <div className={fn<T extends string ? "a" : "b">("transition-all")} />;\n',
          "r152-condtype.tsx"
        ).active.some((f) => f.ruleId === "dsaf/no-transition-all"),
        true,
        "R152 conditional type inside generic must not hide transition-all"
      );
      assert.equal(
        scanUiContent(
          'export const NegArg = () => <button aria-label="Test" className={fn<"outline-none" | "px-2">("px-4")} />;\n',
          "r152-neg-typearg.tsx",
          { tier: "all" }
        ).active.length,
        0,
        "R152 string literal inside TS generic type arg must not false-positive"
      );
      for (const [src, fn] of [
        ['export const C1 = (a: number, b: number, c: number, d: number) => <div className={(a < b && c > (d)) || "px-2"} />;\n', "r152-cmp1.tsx"],
        ['export const C2 = ({ count }: { count: number }) => <div className={count < 3 || "px-2"} />;\n', "r152-cmp2.tsx"],
        ['export const C3 = () => <div className={fn<string>("outline-none") === "x" || "px-2"} />;\n', "r152-cmp3.tsx"],
        ['export const C4 = ({ a }: { a: number }) => <div tabIndex={0} className={(a < ("outline-none".length)) || "px-2"} />;\n', "r152-cmp4.tsx"],
      ]) {
        const res = scanUiContent(src, fn, { tier: "floor" });
        assert.equal(res.counts.floor, 0, `R152 comparison ${fn} must remain skipped: ${JSON.stringify(res.active)}`);
      }
      assert.equal(
        scanUiContent(
          'export const St = () => <div style={{ width: (getVal<Props>("x") ? "100vw" : "100%") || "50%" }} />;\n',
          "r152-style-gen.tsx",
          { surfaceMode: "operate" }
        ).active.some((f) => f.ruleId === "dsaf/no-100vw"),
        true,
        "R152 sister hasTopComp must skip TS generic in style expression"
      );
    }
  });

  section("r153", () => {
    // Round 153: preserve case-sensitive CSS class/ID/attr selectors and Tailwind arbitrary/named-group variants
    {
      for (const [src, fn, desc] of [
        [".Btn:focus-visible { outline: none; }\n.btn:focus-visible { box-shadow: 0 0 0 2px #000; }\n", "r153-css-class.css", "CSS class .Btn vs .btn"],
        [".Btn:focus { outline: none; }\n.btn:focus-visible { outline: 2px solid var(--ring); }\n", "r153-css-focus-class.css", "CSS .Btn:focus vs .btn:focus-visible"],
        ["#AppBtn:focus-visible { outline: none; }\n#appbtn:focus-visible { outline: 2px solid blue; }\n", "r153-css-id.css", "CSS ID #AppBtn vs #appbtn"],
        ['[data-state="Open"]:focus-visible { outline: none; }\n[data-state="open"]:focus-visible { outline: 2px solid blue; }\n', "r153-css-attr.css", "CSS attr Open vs open"],
        [".Btn:focus-visible { outline: none; }\n.btn:focus-within { outline: 2px solid blue; }\n", "r153-css-wrap.css", "CSS wrap .Btn vs .btn:focus-within"],
        ['export const A = () => <button className="[&.Active]:focus-visible:outline-none [&.active]:focus-visible:ring-2">1</button>;\n', "r153-tw-self.tsx", "TW [&.Active] vs [&.active]"],
        ['export const B = () => <button className="[&>.Active]:focus-visible:outline-none [&>.active]:focus-visible:ring-2">2</button>;\n', "r153-tw-child.tsx", "TW [&>.Active] vs [&>.active]"],
        ['export const C = () => <button className="group-focus-within/MyCard:outline-none group-focus-within/mycard:ring-2">3</button>;\n', "r153-tw-group.tsx", "TW group-focus-within/MyCard vs mycard"],
        ['export const D = () => <button className="group-hover/MyCard:focus-visible:outline-none group-hover/mycard:focus-visible:ring-2">4</button>;\n', "r153-tw-grouphover.tsx", "TW group-hover/MyCard vs mycard"],
        ['export const E = () => <div className="has-[.Active:focus]:outline-none has-[.active:focus]:ring-2">5</div>;\n', "r153-tw-has.tsx", "TW has-[.Active:focus] vs has-[.active:focus]"],
      ]) {
        const res = scanUiContent(src, fn, { tier: "floor" });
        assert.equal(res.counts.floor, 1, `R153 case mismatch (${desc}) must flag 1 floor finding: ${JSON.stringify(res)}`);
        assert.equal(res.active[0]?.ruleId, "dsaf/no-outline-none-naked");
      }

      for (const [src, fn, desc] of [
        ["BUTTON:FOCUS-VISIBLE { outline: none; }\nbutton:focus-visible { outline: 2px solid blue; }\n", "r153-ok-tag.css", "ASCII tag/pseudo case-insensitivity"],
        ['[DATA-STATE="Open" I]:focus-visible { outline: none; }\n[data-state="open" i]:focus-visible { outline: 2px solid blue; }\n', "r153-ok-attri.css", "attr i flag case-insensitivity"],
        [".Btn:focus { outline: none; }\n.Btn:focus-visible { outline: 2px solid var(--ring); }\n", "r153-ok-cls.css", "exact-case .Btn"],
        ['export const OK1 = () => <button className="[&.Active]:focus-visible:outline-none [&.Active]:focus-visible:ring-2">1</button>;\n', "r153-ok-tw1.tsx", "exact-case TW [&.Active]"],
        ['export const OK2 = () => <button className="[&>.Active]:focus-visible:outline-none [&>.Active]:focus-visible:ring-2">2</button>;\n', "r153-ok-tw2.tsx", "exact-case TW [&>.Active]"],
        ['export const OK3 = () => <button className="group-focus/MyCard:outline-none group-focus/MyCard:ring-2">3</button>;\n', "r153-ok-tw3.tsx", "exact-case TW group-focus/MyCard"],
        ["[&_BUTTON]:focus-visible { }\n", "r153-ok-dummy.css", "placeholder"],
      ]) {
        if (fn === "r153-ok-dummy.css") continue;
        const res = scanUiContent(src, fn, { tier: "floor" });
        assert.equal(res.counts.floor, 0, `R153 positive control (${desc}) must pass: ${JSON.stringify(res.active)}`);
      }
      assert.equal(
        scanUiContent(
          'export const OK4 = () => <button className="[&_BUTTON]:focus-visible:outline-none [&_button]:focus-visible:ring-2">4</button>;\n',
          "r153-ok-tw-tag.tsx",
          { tier: "floor" }
        ).counts.floor,
        0,
        "R153 TW [&_BUTTON] matches [&_button]"
      );
      assert.equal(
        scanUiContent(
          'export const NG6 = () => <button className="[&_.Active]:focus-visible:outline-none [&_.active]:focus-visible:ring-2">6</button>;\n',
          "r153-tw-desc-cls.tsx",
          { tier: "floor" }
        ).counts.floor,
        1,
        "R153 TW [&_.Active] vs [&_.active] must remain flagged"
      );
    }
  });

  section("r154", () => {
    // Round 154: preserve var(--*) inside sibling color functions during color-mix/light-dark recursion & preserve inStartingStyle in discoverExternalDsCss
    {
      const r154a = scanUiContent(".a { color: light-dark(rgb(var(--a) / 0.5), #ff0000); }\n", "r154-a.css", { tier: "reflex" });
      assert.equal(r154a.active.length, 1, `R154a expected 1 finding (#ff0000 only): ${JSON.stringify(r154a.active)}`);
      assert.equal(r154a.active[0].message.includes("#ff0000"), true);

      for (const [src, fn] of [
        [
          ".b {\n  color: color-mix(\n    in srgb,\n    oklch(from var(--brand) l c h),\n    #ff0000 /* dsaf-ignore dsaf/hardcoded-color -- fallback dark contrast */\n  );\n}\n",
          "r154-oklch.css",
        ],
        [
          ".c {\n  color: color-mix(\n    in srgb,\n    rgba(var(--rgb, 10, 20, 30), 0.5),\n    #ff0000 /* dsaf-ignore dsaf/hardcoded-color -- fallback dark contrast */\n  );\n}\n",
          "r154-rgba.css",
        ],
        [
          ".d {\n  color: color-mix(\n    in srgb,\n    color(from var(--brand) display-p3 r g b),\n    #ff0000 /* dsaf-ignore dsaf/hardcoded-color -- fallback dark contrast */\n  );\n}\n",
          "r154-colorfn.css",
        ],
        [
          ".e {\n  color: color-mix(\n    in srgb,\n    var(--accent, rgb(1, 2, 3)),\n    #ff0000 /* dsaf-ignore dsaf/hardcoded-color -- fallback dark contrast */\n  );\n}\n",
          "r154-varfb.css",
        ],
      ]) {
        const res = scanUiContent(src, fn, { tier: "reflex" });
        assert.equal(res.active.length, 0, `R154 ${fn} expected 0 active findings: ${JSON.stringify(res.active)}`);
        assert.equal(res.waived.length, 1, `R154 ${fn} expected 1 waived hex finding`);
      }

      const r154Jsx = scanUiContent(
        'export const X = ({ok}: any) => <div style={{ color: `color-mix(in srgb, rgb(${ok ? "var(--a)" : "var(--b)"} / 0.5), #ff0000)` }} />;\n',
        "r154-jsx.tsx",
        { tier: "reflex" }
      );
      assert.equal(r154Jsx.active.length, 1, `R154 JSX expected 1 finding (#ff0000): ${JSON.stringify(r154Jsx.active)}`);

      const r154Neg = scanUiContent(".bad { color: color-mix(in srgb, #ff0000, rgb(1, 2, 3)); }\n", "r154-neg.css", { tier: "reflex" });
      assert.equal(r154Neg.active.length, 2, `R154 negative control expected 2 findings: ${JSON.stringify(r154Neg.active)}`);

      const ssDir = join(scratch, "r154-starting-style");
      mkdirSync(ssDir, { recursive: true });
      const ssTokens = join(ssDir, "tokens-start.css");
      const ssOkTokens = join(ssDir, "tokens-normal.css");
      const ssBtn = join(ssDir, "btn.css");
      writeFileSync(ssTokens, "@starting-style { .btn:focus-visible { outline: 2px solid var(--focus); } }\n");
      writeFileSync(ssOkTokens, ".btn:focus-visible { outline: 2px solid var(--focus); }\n");
      writeFileSync(ssBtn, ".btn { outline: none; }\n");
      const ssFail = checkTarget(ssBtn, { tier: "floor", dsCss: [ssTokens] });
      assert.equal(ssFail.counts.floor, 1, `R154 external @starting-style must not satisfy Floor outline: ${JSON.stringify(ssFail)}`);
      assert.equal(ssFail.active[0]?.ruleId, "dsaf/no-outline-none-naked");
      const ssPass = checkTarget(ssBtn, { tier: "floor", dsCss: [ssOkTokens] });
      assert.equal(ssPass.counts.floor, 0, `R154 positive external :focus-visible must pass: ${JSON.stringify(ssPass)}`);
    }
  });

  section("r156", () => {
    // Round 156: sibling focus-conditioned boxShadow/borderColor + JS hex/unicode escapes across Floor & Reflex
    {
      for (const [src, fn, desc] of [
        [
          'export const A = ({ isFocused }: any) => <button aria-label="Test" style={{ outline: "none", boxShadow: isFocused ? "0 0 0 2px currentColor" : "none" }} />;\n',
          "r156-sib-bs.tsx",
          "inline style sibling ternary boxShadow",
        ],
        [
          'export const B = ({ isFocused }: any) => <button aria-label="Test" style={{ outline: "none", border: "2px solid transparent", borderColor: isFocused ? "var(--focus)" : "transparent" }} />;\n',
          "r156-sib-bc.tsx",
          "inline style baseline border + sibling ternary borderColor",
        ],
        [
          'export const C = ({ isFocused }: any) => <button aria-label="Test" style={{ outline: "none", ...(isFocused ? { boxShadow: "0 0 0 2px currentColor" } : {}) }} />;\n',
          "r156-sib-spread.tsx",
          "inline style focus spread ternary boxShadow",
        ],
        [
          'export const D = ({ isFocused }: any) => <button aria-label="Test" style={{ outline: "none", ...(isFocused && { boxShadow: "0 0 0 2px currentColor" }) }} />;\n',
          "r156-sib-and-spread.tsx",
          "inline style focus && spread boxShadow",
        ],
        [
          'export const E = ({ isFocused }: any) => <button aria-label="Test" style={{ outline: "none", boxShadow: isFocused && "0 0 0 2px currentColor" }} />;\n',
          "r156-sib-and-prop.tsx",
          "inline style focus && boxShadow prop",
        ],
        [
          'const Btn = styled.button(({ isFocused }: any) => ({ outline: "none", boxShadow: isFocused ? "0 0 0 2px currentColor" : "none" }));\n',
          "r156-styled-obj.tsx",
          "styled.button object sibling boxShadow",
        ],
        [
          'const Btn2 = styled.button(({ isFocused }: any) => ({ outline: "none", ...(isFocused ? { boxShadow: "0 0 0 2px currentColor" } : {}) }));\n',
          "r156-styled-spread.tsx",
          "styled.button object focus spread boxShadow",
        ],
        [
          'export const SafeEscCss = () => <>{css("a:focus { outline: 2px \\u0073olid currentColor; }")}</>;\n',
          "r156-safe-esc-css.tsx",
          "css() decoded \\u0073olid visible outline",
        ],
        [
          'export const SafeEscJsx = () => <style jsx>{\`a:focus { outline: 2px \\u0073olid currentColor; }\`}</style>;\n',
          "r156-safe-esc-jsx.tsx",
          "<style jsx> decoded \\u0073olid visible outline",
        ],
      ]) {
        const res = scanUiContent(src, fn, { tier: "floor" });
        assert.equal(res.counts.floor, 0, `R156 positive (${desc}) must pass Floor: ${JSON.stringify(res.active)}`);
      }

      for (const [src, fn, expectedRule, desc] of [
        [
          'export const NG1 = ({ isHovered }: any) => <button aria-label="Test" style={{ outline: "none", boxShadow: isHovered ? "0 0 0 2px currentColor" : "none" }} />;\n',
          "r156-ng-hover.tsx",
          "dsaf/no-outline-none-naked",
          "non-focus isHovered must fail",
        ],
        [
          'export const NG2 = ({ isFocused }: any) => <button aria-label="Test" style={{ outline: "none", boxShadow: isFocused ? "none" : "0 0 0 2px currentColor" }} />;\n',
          "r156-ng-inv.tsx",
          "dsaf/no-outline-none-naked",
          "inverted focus ternary must fail",
        ],
        [
          'export const NG3 = ({ isFocused }: any) => <button aria-label="Test" style={{ outline: "none", ...(!isFocused ? { boxShadow: "0 0 0 2px currentColor" } : {}) }} />;\n',
          "r156-ng-negspread.tsx",
          "dsaf/no-outline-none-naked",
          "negated focus spread must fail",
        ],
        [
          'export const NG4 = ({ isFocused }: any) => <button aria-label="Test" style={{ outline: "none", border: "none", borderColor: isFocused ? "var(--focus)" : "transparent" }} />;\n',
          "r156-ng-bordernone.tsx",
          "dsaf/no-outline-none-naked",
          "border: none + borderColor must fail",
        ],
        [
          'export const NG5 = ({ isFocused }: any) => <button aria-label="Test" style={{ outline: "none", boxShadow: isFocused ? "0 0 0 0px currentColor" : "none" }} />;\n',
          "r156-ng-0px.tsx",
          "dsaf/no-outline-none-naked",
          "0px boxShadow must fail",
        ],
        [
          'const NG6 = styled.button(({ isHovered }: any) => ({ outline: "none", boxShadow: isHovered ? "0 0 0 2px currentColor" : "none" }));\n',
          "r156-ng-styled-hover.tsx",
          "dsaf/no-outline-none-naked",
          "styled.button non-focus must fail",
        ],
        [
          'export const NG7 = () => <style jsx>{\`.btn { @apply outline\\u002dnone; }\`}</style>;\n',
          "r156-ng-esc-outline.tsx",
          "dsaf/no-outline-none-naked",
          "<style jsx> .btn { @apply outline\\u002dnone; } Floor bypass",
        ],
        [
          'const NG8 = styled.div\`width: 100\\x76w;\`;\n',
          "r156-ng-esc-100vw.tsx",
          "dsaf/no-100vw",
          "styled.div 100\\x76w Floor bypass",
        ],
      ]) {
        const res = scanUiContent(src, fn, { tier: "floor" });
        assert.equal(res.counts.floor, 1, `R156 negative (${desc}) expected 1 Floor error: ${JSON.stringify(res.active)}`);
        assert.equal(res.active[0]?.ruleId, expectedRule);
      }

      const inlineEscReflex = scanUiContent(
        'export const R1 = () => <div style={{ color: "\\u0023ff00aa", background: "red \\u0021important" }} />;\n',
        "r156-inline-esc.tsx",
        { tier: "reflex" }
      );
      assert.deepEqual(
        inlineEscReflex.active.map((x) => x.ruleId).sort(),
        ["dsaf/hardcoded-color", "dsaf/important-override"],
        `R156 inline style escapes must report both Reflex findings: ${JSON.stringify(inlineEscReflex.active)}`
      );

      for (const [src, fn] of [
        ['export const T1 = () => <style jsx>{\`@apply bg\\u002d\\u005b#ff00aa\\u005d;\`}</style>;\n', "r156-tw-esc-jsx.tsx"],
        ['const T2 = styled.div\`@apply bg\\u002d\\u005b#ff00aa\\u005d;\`;\n', "r156-tw-esc-styled.tsx"],
        ['export const T3 = () => <>{css("@apply bg\\u002d\\u005b#ff00aa\\u005d;")}</>;\n', "r156-tw-esc-cssfn.tsx"],
      ]) {
        const twRes = scanUiContent(src, fn, { tier: "reflex" });
        assert.deepEqual(
          twRes.active.map((x) => x.ruleId),
          ["dsaf/tailwind-arbitrary"],
          `R156 ${fn} escaped @apply TW must report ONLY dsaf/tailwind-arbitrary: ${JSON.stringify(twRes.active)}`
        );
      }
    }
  });

  section("r157", () => {
    // Round 157: Exhaustive ternary Tailwind focus siblings (JSX, helpers, Vue, Svelte, objects) + fail-safe negatives
    {
      for (const [src, fn, desc] of [
        [
          'export const T1 = ({ ok }: any) => <button className={`outline-none ${ok ? "focus-visible:ring-2" : "focus-visible:outline-2"}`}>Go</button>;\n',
          "r157-ok-tpl.tsx",
          "JSX template literal exhaustive ternary",
        ],
        [
          'export const T2 = ({ ok }: any) => <button className={cn("outline-none", ok ? "focus-visible:ring-2" : "focus-visible:outline-2")}>Go</button>;\n',
          "r157-ok-cn.tsx",
          "JSX cn() exhaustive ternary",
        ],
        [
          'const btnCls = ({ ok }: any) => cn("outline-none", ok ? "focus-visible:ring-2" : "focus-visible:outline-2");\n',
          "r157-ok-helper.tsx",
          "standalone cn() exhaustive ternary",
        ],
        [
          'export const T4 = ({ a, b }: any) => <button className={cn("outline-none", a ? "focus-visible:ring-2" : b ? "focus-visible:outline-2" : "focus-visible:border-2")}>Go</button>;\n',
          "r157-ok-nested3.tsx",
          "nested 3-way ternary",
        ],
        [
          'export const T5 = ({ a, b }: any) => <button className={a ? cn("outline-none", b ? "focus-visible:ring-2" : "focus-visible:outline-2") : "px-2"}>Go</button>;\n',
          "r157-ok-in-arm.tsx",
          "exhaustive ternary inside outer ternary arm",
        ],
        [
          'export const T6 = ({ a, b }: any) => <button className={a && cn("outline-none", b ? "focus-visible:ring-2" : "focus-visible:outline-2")}>Go</button>;\n',
          "r157-ok-and-arm.tsx",
          "exhaustive ternary inside && arm alongside outline-none",
        ],
        [
          "<template><button :class=\"['outline-none', ok ? 'focus-visible:ring-2' : 'focus-visible:outline-2']\">Go</button></template>\n",
          "r157-ok-vue-arr.vue",
          "Vue :class array with exhaustive ternary",
        ],
        [
          "<template><button class=\"outline-none\" :class=\"ok ? 'focus-visible:ring-2' : 'focus-visible:outline-2'\">Go</button></template>\n",
          "r157-ok-vue-split.vue",
          "Vue split class + :class exhaustive ternary",
        ],
        [
          "<button class=\"outline-none {ok ? 'focus-visible:ring-2' : 'focus-visible:outline-2'}\">Go</button>\n",
          "r157-ok-svelte-mix.svelte",
          "Svelte quoted mixed attribute exhaustive ternary",
        ],
        [
          '<button class:outline-none class={ok ? "focus-visible:ring-2" : "focus-visible:outline-2"}>Go</button>\n',
          "r157-ok-svelte-dir.svelte",
          "Svelte class:outline-none + class={ternary}",
        ],
        [
          'export const T11 = ({ ok }: any) => <button className={cn({ [ok ? "focus-visible:ring-2" : "focus-visible:outline-2"]: true, "outline-none": true })}>Go</button>;\n',
          "r157-ok-obj.tsx",
          "unconditional object key computed ternary",
        ],
      ]) {
        const res = scanUiContent(src, fn, { tier: "floor" });
        assert.equal(res.counts.floor, 0, `R157 safe (${desc}) expected 0 Floor errors: ${JSON.stringify(res.active)}`);
      }

      for (const [src, fn, desc] of [
        [
          'export const N1 = ({ ok }: any) => <button className={cn("outline-none", ok ? "focus-visible:ring-2" : "")}>Go</button>;\n',
          "r157-ng-empty.tsx",
          "empty false branch",
        ],
        [
          'export const N2 = ({ ok }: any) => <button className={cn("outline-none", ok ? "focus-visible:ring-2" : "px-2")}>Go</button>;\n',
          "r157-ng-nonfocus.tsx",
          "non-focus false branch",
        ],
        [
          'export const N3 = ({ ok, extraCls }: any) => <button className={cn("outline-none", ok ? "focus-visible:ring-2" : extraCls)}>Go</button>;\n',
          "r157-ng-dynamic.tsx",
          "dynamic identifier false branch",
        ],
        [
          'export const N4 = ({ ok }: any) => <button className={cn("outline-none", ok && "focus-visible:ring-2")}>Go</button>;\n',
          "r157-ng-and.tsx",
          "logical && not exhaustive",
        ],
        [
          'export const N5 = ({ a }: any) => <button className={cn("outline-none", a || "focus-visible:ring-2")}>Go</button>;\n',
          "r157-ng-or.tsx",
          "logical || not exhaustive",
        ],
        [
          'export const N6 = ({ a }: any) => <button className={cn("outline-none", a ?? "focus-visible:ring-2")}>Go</button>;\n',
          "r157-ng-nullish.tsx",
          "logical ?? not exhaustive",
        ],
        [
          'export const N7 = ({ a, b }: any) => <button className={cn("outline-none", a && (b ? "focus-visible:ring-2" : "focus-visible:outline-2"))}>Go</button>;\n',
          "r157-ng-guarded-ternary.tsx",
          "guarded && ternary must not cover outer outline-none",
        ],
        [
          "<template><button class=\"outline-none\" :class=\"a && (b ? 'focus-visible:ring-2' : 'focus-visible:outline-2')\">Go</button></template>\n",
          "r157-ng-vue-guarded.vue",
          "Vue guarded && ternary must not cover split outline-none",
        ],
        [
          '<button class:outline-none class={a && (b ? "focus-visible:ring-2" : "focus-visible:outline-2")}>Go</button>\n',
          "r157-ng-svelte-guarded.svelte",
          "Svelte guarded && ternary must not cover class:outline-none",
        ],
        [
          'export const N10 = ({ ok, active }: any) => <button className={cn({ [ok ? "focus-visible:ring-2" : "focus-visible:outline-2"]: active, "outline-none": true })}>Go</button>;\n',
          "r157-ng-obj-cond.tsx",
          "dynamic object truthiness key ternary must not cover outline-none",
        ],
        [
          'export const N11 = ({ ok }: any) => <button className={cn("outline-none", ok ? "focus-visible:ring-0" : "focus-visible:outline-2")}>Go</button>;\n',
          "r157-ng-ring0.tsx",
          "focus-visible:ring-0 branch",
        ],
        [
          'export const N12 = ({ ok }: any) => <button className={cn("outline-none", ok ? "focus-visible:ring-2" : "focus-visible:outline-2", "focus-visible:ring-0")}>Go</button>;\n',
          "r157-ng-uncond-kill.tsx",
          "unconditional focus-visible:ring-0 kills ring branch",
        ],
        [
          'export const N13 = ({ ok }: any) => <button className={cn("outline-none", ok ? "dark:focus-visible:ring-2" : "focus-visible:outline-2")}>Go</button>;\n',
          "r157-ng-dark-branch.tsx",
          "dark-only focus branch leaves light focus uncovered",
        ],
        [
          'export const N14 = ({ ok }: any) => <div className={cn("*:outline-none", ok ? "focus-visible:ring-2" : "focus-visible:outline-2")}>Go</div>;\n',
          "r157-ng-target.tsx",
          "child target *:outline-none not covered by self ring",
        ],
        [
          'export const N15 = ({ a }: any) => <button className={a ? "outline-none" : "focus-visible:ring-2"}>Go</button>;\n',
          "r157-ng-self-ternary.tsx",
          "self-ternary naked outline-none arm must fail",
        ],
      ]) {
        const res = scanUiContent(src, fn, { tier: "floor" });
        assert.equal(res.counts.floor, 1, `R157 negative (${desc}) expected 1 Floor error: ${JSON.stringify(res.active)}`);
        assert.equal(res.active[0]?.ruleId, "dsaf/no-outline-none-naked", `R157 negative (${desc}) ruleId`);
      }
    }
  });

  section("focus-background", () => {
    // dsaf/no-outline-none-naked: a CSS focus background change is a replacement indicator (as focus:bg-* is on the
    // Tailwind path), and a ring supplied by a companion on the same element or next to it in the template counts.
    {
      const outlineHits = (src, fn, opts = {}) =>
        scanUiContent(src, fn, { tier: "floor", ...opts }).active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").length;
      for (const [src, fn] of [
        [".a:focus { outline: none; background-color: #1d4ed8; }\n", "fbg-hex.css"],
        [".a:focus-visible { outline: none; background: rgb(29 78 216); }\n", "fbg-rgb.css"],
        [".a:focus { outline: none; background: var(--focus-bg); }\n", "fbg-var.css"],
        [".a:focus { outline: none; background: url(x.png) navy; }\n", "fbg-url-color.css"],
        [".a { background: white; }\n.a:focus { outline: none; background: navy; }\n", "fbg-differs.css"],
        [".a { background: white; &:focus-visible { outline: none; background: navy; } }\n", "fbg-nested.scss"],
        ["const B = styled.button`\n  &:focus { outline: none; background: navy; }\n`;\n", "fbg-styled.tsx"],
        ["const s = { '&:focus': { outline: 'none', background: 'navy' } };\nexport const C = () => <div css={s} />;\n", "fbg-object.tsx"],
      ]) {
        assert.equal(outlineHits(src, fn), 0, `focus background must count as the indicator: ${fn}`);
      }
      for (const [src, fn] of [
        ...["transparent", "inherit", "initial", "unset", "revert", "none", "rgba(29, 78, 216, 0)", "rgb(29 78 216 / 0)", "#1d4ed800", "#00f0", "hsl(220 80% 50% / 0%)", "linear-gradient(red, blue)"].map(
          (v, i) => [`.a:focus { outline: none; background: ${v}; }\n`, `fbg-no-draw-${i}.css`]
        ),
        [".a:focus { outline: none; background-color: transparent; }\n", "fbg-color-transparent.css"],
        [".a { background: #EEE; }\n.a:focus { outline: none; background: #eee; }\n", "fbg-same-as-base.css"],
        [".a { background: navy; &:focus { outline: none; background: navy; } }\n", "fbg-same-nested.scss"],
        [".a:hover { outline: none; background: navy; }\n", "fbg-hover.css"],
        [".a:hover, .a:focus { outline: none; background: navy; }\n", "fbg-hover-and-focus.css"],
        [".a:focus-within { outline: none; background: navy; }\n", "fbg-focus-within.css"],
        [".a:focus { outline: none; .icon { background: navy; } }\n", "fbg-nested-child.scss"],
        [".a:focus { outline: none; color: #1d4ed8; }\n", "fbg-color-only.css"],
        [".a:focus { outline: none; text-decoration: none; }\n", "fbg-text-decoration.css"],
        [".a:focus { outline: none; box-shadow: none; }\n", "fbg-box-shadow-none.css"],
        ['const B = styled.button({ background: "white", "&:focus": { outline: "none", backgroundColor: "#fff" } });\n', "fbg-object-same-as-base.tsx"],
        ['<button class="fx outline-none">x</button>\n<style>\n.fx { background: white; }\n.fx:focus { background: #FFF; }\n</style>\n', "fbg-companion-same-as-base.svelte"],
        ["const B = styled.button`\n  &:focus { outline: none; background: transparent; }\n`;\n", "fbg-styled-transparent.tsx"],
      ]) {
        assert.equal(outlineHits(src, fn), 1, `focus background that draws nothing (or no focus state) must still fail: ${fn}`);
      }
      for (const [src, fn] of [
        ['<label className="outline-none has-[:focus-visible]:ring-2"><input className="sr-only" /></label>;\n', "comp-self-has.tsx"],
        ['export const C = () => <div className="focus-within:ring-2"><input className="outline-none" /></div>;\n', "comp-parent-fw.tsx"],
        ['export const C = () => <div className="has-[:focus-visible]:ring-2"><input className="outline-none" /></div>;\n', "comp-parent-has.tsx"],
        ['export const C = () => <div><input className="peer/a outline-none" /><span className="peer-focus-visible/a:ring-2" /></div>;\n', "comp-peer-named.tsx"],
        ['export const C = () => <button className="group outline-none"><span className="group-focus-visible:bg-blue-600" /></button>;\n', "comp-group-bg.tsx"],
        ['<template><div class="focus-within:ring-2"><input class="outline-none" /></div></template>\n', "comp-parent-fw.vue"],
        ['<div><input class="peer sr-only outline-none" /><span class="peer-focus-visible:ring-2"></span></div>\n', "comp-peer.svelte"],
        ['const v = tv({ base: "outline-none", variants: { v: { a: "focus-visible:ring-2" } }, defaultVariants: { v: "a" } });\n', "comp-tv-single.tsx"],
        ['const v = cva({ base: "outline-none", variants: { v: { a: "focus-visible:ring-2", b: "focus:bg-accent" } }, defaultVariants: { v: "b" } });\n', "comp-cva-obj.tsx"],
        ['<button class="fx outline-none">x</button>\n<style>\n.fx:focus-visible { box-shadow: 0 0 0 2px #1d4ed8; }\n</style>\n', "comp-focus-rule.svelte"],
      ]) {
        assert.equal(outlineHits(src, fn), 0, `companion focus indicator must cover outline-none: ${fn}`);
      }
      for (const [src, fn] of [
        ['export const C = () => <div className="focus-within:ring-2"><div><input className="outline-none" /></div></div>;\n', "comp-grandparent.tsx"],
        ['export const C = () => <div><div className="focus-within:ring-2" /><input className="outline-none" /></div>;\n', "comp-sibling-fw.tsx"],
        ['export const C = () => <div className="focus-within:ring-0"><input className="outline-none" /></div>;\n', "comp-parent-ring0.tsx"],
        ['export const C = () => <div className="dark:focus-within:ring-2"><input className="outline-none" /></div>;\n', "comp-parent-dark-only.tsx"],
        ['export const C = () => <div className="hover:ring-2"><input className="outline-none" /></div>;\n', "comp-parent-hover.tsx"],
        ['export const C = () => <div><input className="peer/a outline-none" /><span className="peer-focus-visible/b:ring-2" /></div>;\n', "comp-peer-name-mismatch.tsx"],
        ['export const C = () => <div><input className="outline-none" /><span className="peer-focus-visible:ring-2" /></div>;\n', "comp-no-peer.tsx"],
        ['export const C = () => <div><div><input className="peer outline-none" /></div><span className="peer-focus-visible:ring-2" /></div>;\n', "comp-peer-other-parent.tsx"],
        ['export const C = () => <button className="group outline-none"><span className="group-hover:ring-2" /></button>;\n', "comp-group-hover.tsx"],
        ['export const C = () => <button className="group outline-none"><span className="group-focus-visible:text-red-600" /></button>;\n', "comp-group-text.tsx"],
        ['const v = tv({ base: "outline-none", variants: { v: { a: "focus-visible:ring-2", b: "focus-visible:ring-0" } }, defaultVariants: { v: "a" } });\n', "comp-tv-ring0.tsx"],
        ['const v = tv({ base: "outline-none", variants: { v: { a: "focus-visible:ring-2", b: "focus-visible:ring-2" } }, defaultVariants: { v: null } });\n', "comp-tv-null-default.tsx"],
        ['<button class="fx outline-none">x</button>\n<style>\n@media (min-width: 1px) { .fx { @apply focus-visible:ring-2; } }\n</style>\n', "comp-conditional-def.svelte"],
        ['export const C = () => <button className="btn-x outline-none" />;\n', "comp-undefined-class.tsx"],
        ['export const C = () => <div role="option" className="outline-none aria-selected:bg-accent" />;\n', "comp-aria-selected.tsx"],
      ]) {
        assert.equal(outlineHits(src, fn), 1, `companion without a provable focus indicator must still fail: ${fn}`);
      }
      // A companion class defined in the analysed design-system CSS (`--ds-css`), optionally under one theme class:
      // every definition must draw the indicator.
      const extBlk = (sel, body, conditions = []) => ({ selector: sel, resolvedSelector: sel, body, conditions, source: "ds.css" });
      const compSrc = 'export const B = () => <button className="cn-button outline-none">Go</button>;\n';
      const ringA = extBlk(".style-a .cn-button", "@apply rounded-md focus-visible:ring-3 focus-visible:ring-ring/50;");
      const ringB = extBlk(".style-b .cn-button", "@apply rounded-lg focus-visible:border-ring focus-visible:ring-2;");
      assert.equal(outlineHits(compSrc, "comp-ds.tsx", { externalCssBlocks: [ringA, ringB] }), 0, "DS companion class with a ring in every theme must cover outline-none");
      assert.equal(
        outlineHits(compSrc, "comp-ds-missing.tsx", { externalCssBlocks: [ringA, extBlk(".style-c .cn-button", "@apply rounded-md hover:bg-muted;")] }),
        1,
        "DS companion class without a ring in one theme must still fail"
      );
      assert.equal(
        outlineHits(compSrc, "comp-ds-deep.tsx", { externalCssBlocks: [extBlk(".a .b .cn-button", "@apply focus-visible:ring-2;")] }),
        1,
        "DS companion class under more than one ancestor is not accepted"
      );
      assert.equal(outlineHits(compSrc, "comp-ds-none.tsx"), 1, "companion class without any definition must still fail");

      // A directory scan also takes companion definitions from the project's own stylesheets, without --ds-css.
      const projDir = mkdtempSync(join(tmpdir(), "dsaf-companion-proj-"));
      try {
        const put = (rel, txt) => {
          mkdirSync(dirname(join(projDir, rel)), { recursive: true });
          writeFileSync(join(projDir, rel), txt);
        };
        const dirHits = (target, opts = {}) => checkTarget(target, { tier: "floor", dsCss: false, ...opts }).active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").length;
        put("package.json", "{}\n");
        put("src/ui/button.tsx", compSrc);
        put("src/styles/style-a.css", ".style-a .cn-button { @apply rounded-md focus-visible:ring-3 focus-visible:ring-ring/50; }\n");
        put("src/styles/style-b.css", ".style-b .cn-button { @apply rounded-lg focus-visible:ring-2; }\n");
        // DSAF output and ignored paths are not scanned, so their definitions do not count either way.
        put("dsaf-audit-output/vetoed.css", ".style-x .cn-button { @apply rounded-md; }\n");
        put("legacy/vetoed.css", ".style-y .cn-button { @apply rounded-md; }\n");
        put("dsaf.config.json", JSON.stringify({ ignores: ["legacy/**"] }) + "\n");
        const projCfg = loadConfig(join(projDir, "dsaf.config.json"));
        assert.equal(dirHits(projDir, { config: projCfg }), 0, "project stylesheet companion with a ring in every definition must cover outline-none");
        assert.equal(dirHits(projDir, { config: projCfg, jobs: 2 }), 0, "project companion index must not depend on --jobs");
        assert.equal(dirHits(join(projDir, "src/ui/button.tsx"), { config: projCfg }), 0, "a single-file target reads the stylesheets of its project root");
        assert.equal(dirHits(join(projDir, "src/ui/button.tsx"), { config: projCfg, projectStylesheets: false }), 1, "projectStylesheets: false keeps a single-file target to the file itself");
        assert.equal(dirHits(projDir), 1, "an ignored stylesheet that is scanned again (no config) vetoes the companion");
        put("src/styles/style-c.css", "@media (min-width: 1px) { .style-c .cn-button { @apply focus-visible:ring-2; } }\n.style-c .cn-button { @apply hover:bg-muted; }\n");
        assert.equal(dirHits(projDir, { config: projCfg }), 1, "project companion without a ring in one definition must still fail");
        rmSync(join(projDir, "src/styles/style-c.css"));
        put("src/styles/focus.css", ".cn-link:focus-visible { outline: 2px solid currentColor; }\n");
        put("src/ui/link.tsx", 'export const L = () => <a className="cn-link outline-none" href="/">Go</a>;\n');
        assert.equal(dirHits(projDir, { config: projCfg }), 0, "a project .name:focus-visible rule with a visible indicator covers the companion");
        put("src/ui/other.tsx", 'export const O = () => <a className="cn-other outline-none" href="/">Go</a>;\n');
        put("src/styles/other.css", ".cn-other:focus-visible { outline: none; }\n");
        assert.equal(dirHits(projDir, { config: projCfg }), 2, "a project .name:focus-visible rule without an indicator does not cover (other.tsx and other.css)");
        // A removal with a target variant is covered by a companion class whose every definition draws the ring on the same targets.
        rmSync(join(projDir, "src/ui/other.tsx"));
        rmSync(join(projDir, "src/styles/other.css"));
        put("src/ui/steps.tsx", 'export const S = () => <div className="cn-steps *:has-[>[data-slot=step]]:outline-none" />;\n');
        put("src/styles/style-a-steps.css", ".style-a .cn-steps { @apply *:has-[>[data-slot=step]]:focus-visible:ring-2; }\n");
        put("src/styles/style-b-steps.css", ".style-b .cn-steps { @apply *:has-[>[data-slot=step]]:focus-visible:ring-3; }\n");
        assert.equal(dirHits(projDir, { config: projCfg }), 0, "companion class drawing the ring on the removal's targets in every definition covers it");
        put("src/styles/style-c-steps.css", ".style-c .cn-steps { @apply focus-visible:ring-2; }\n");
        assert.equal(dirHits(projDir, { config: projCfg }), 1, "a definition that rings the element itself, not the targets, vetoes the companion");
        rmSync(join(projDir, "src/ui/steps.tsx"));
        // A companion .name:focus background is compared with the .name background of the same stylesheet; a base set
        // only in another stylesheet is unknown, and the focus background then counts (lenient).
        put("src/ui/save.tsx", 'export const S = () => <button className="cn-save outline-none">Save</button>;\n');
        put("src/styles/save.css", ".cn-save { background: white; }\n.cn-save:focus { background-color: #fff; }\n");
        assert.equal(dirHits(projDir, { config: projCfg }), 1, "companion focus background equal to the base background of the same stylesheet does not cover");
        put("src/styles/save.css", ".cn-save:focus { background-color: #fff; }\n");
        put("src/styles/save-base.css", ".cn-save { background: white; }\n");
        assert.equal(dirHits(projDir, { config: projCfg }), 0, "companion focus background with the base in another stylesheet stays covering (base unknown)");
      } finally {
        rmSync(projDir, { recursive: true, force: true });
      }

      // Single-file and stdin checks read the project's stylesheets too: `hook check <root>`, `hook check <file>` and
      // `hook stdin` (pre- and post-edit) report the same outline findings for the same project, through the real CLI.
      const modeDir = mkdtempSync(join(tmpdir(), "dsaf-companion-modes-"));
      try {
        const put = (rel, txt) => {
          mkdirSync(dirname(join(modeDir, rel)), { recursive: true });
          writeFileSync(join(modeDir, rel), txt);
        };
        const hookCli = fileURLToPath(HOOK_MODULE_URL);
        // A repository root, so that a check of a file below it finds dsaf.config.json (config.mjs findConfig).
        mkdirSync(join(modeDir, ".git"));
        put("package.json", "{}\n");
        put("dsaf.config.json", JSON.stringify({ ignores: ["legacy/**"] }) + "\n");
        put("src/ui/button.tsx", 'export const B = () => <button className="cn-button outline-none">Go</button>;\n');
        put("src/ui/plain.tsx", 'export const P = () => <button className="cn-plain outline-none">Go</button>;\n');
        put("src/ui/steps.svelte", '<div class="cn-steps *:has-[>[data-slot=step]]:outline-none"></div>\n');
        put("src/ui/save.tsx", 'export const S = () => <button className="cn-save outline-none">Save</button>;\n');
        put("src/styles/a.css", ".style-a .cn-button { @apply focus-visible:ring-2; }\n.cn-plain { @apply hover:bg-muted; }\n");
        put("src/styles/b.css", ".style-b .cn-button { @apply focus-visible:ring-3; }\n.cn-steps { @apply *:has-[>[data-slot=step]]:focus-visible:ring-2; }\n");
        put("src/styles/save.css", ".cn-save { background: white; }\n.cn-save:focus { background-color: #fff; }\n");
        // Ignored by the config, under node_modules or in build output: none of them vetoes the ring.
        put("legacy/veto.css", ".style-x .cn-button { @apply rounded-md; }\n");
        put("node_modules/pkg/veto.css", ".style-y .cn-button { @apply rounded-md; }\n");
        put("dist/veto.css", ".style-z .cn-button { @apply rounded-md; }\n");
        const outlineLines = (active, rel) =>
          active
            .filter((f) => f.ruleId === "dsaf/no-outline-none-naked" && (rel === null || String(f.file).replace(/\\/g, "/").endsWith(rel)))
            .map((f) => f.line)
            .sort((a, b) => a - b);
        const dirRun = spawnSync(process.execPath, [hookCli, "check", modeDir, "--json"], { encoding: "utf8" });
        const dirActive = JSON.parse(dirRun.stdout).active;
        const files = ["src/ui/button.tsx", "src/ui/plain.tsx", "src/ui/steps.svelte", "src/ui/save.tsx"];
        const expected = { "src/ui/button.tsx": [], "src/ui/plain.tsx": [1], "src/ui/steps.svelte": [], "src/ui/save.tsx": [1] };
        for (const rel of files) {
          const abs = join(modeDir, rel);
          assert.deepEqual(outlineLines(dirActive, rel), expected[rel], `hook check <dir>: ${rel}`);
          const fileRun = spawnSync(process.execPath, [hookCli, "check", abs, "--json"], { encoding: "utf8" });
          const fileJson = JSON.parse(fileRun.stdout);
          assert.deepEqual(outlineLines(fileJson.active, null), expected[rel], `hook check <file> equals hook check <dir>: ${rel}`);
          assert.deepEqual(fileJson.files.projectStylesheets, { status: "complete", root: "../..", stylesheets: 3 }, `project stylesheets note: ${rel}`);
          for (const ev of ["PostToolUse", "PreToolUse"]) {
            const content = readFileSync(abs, "utf8");
            if (ev === "PreToolUse") writeFileSync(abs, ""); // the edit adds the text
            const payload = JSON.stringify({ hook_event_name: ev, tool_name: "Write", tool_input: { file_path: abs, content }, cwd: modeDir });
            const out = spawnSync(process.execPath, [hookCli, "stdin"], { input: payload, encoding: "utf8" }).stdout.trim();
            writeFileSync(abs, content);
            const ctxText = out && out !== "{}" ? String(JSON.parse(out).hookSpecificOutput?.additionalContext ?? "") : "";
            const stdinLines = [...ctxText.matchAll(/dsaf\/no-outline-none-naked \(line (\d+)\)/g)].map((m) => Number(m[1]));
            assert.deepEqual(stdinLines, expected[rel], `hook stdin ${ev} equals hook check <dir>: ${rel}`);
          }
        }
        // Beyond the stylesheet cap the single-file check falls back to the file itself and says so.
        for (let i = 0; i <= PROJECT_STYLESHEETS_MAX_FILES; i++) put(`src/many/s${i}.css`, `.m${i} { color: red; }\n`);
        const cappedRun = JSON.parse(spawnSync(process.execPath, [hookCli, "check", join(modeDir, "src/ui/button.tsx"), "--json"], { encoding: "utf8" }).stdout);
        assert.equal(cappedRun.files.projectStylesheets.status, "file-only", "stylesheet cap reached: file-only");
        assert.match(cappedRun.files.projectStylesheets.reason, /more than \d+ stylesheets/);
        assert.deepEqual(outlineLines(cappedRun.active, null), [1], "stylesheet cap reached: the companion defined elsewhere is not seen");
        // The text line appears next to an outline finding, and not on a file that has none.
        const cappedText = spawnSync(process.execPath, [hookCli, "check", join(modeDir, "src/ui/button.tsx")], { encoding: "utf8" }).stdout;
        assert.match(cappedText, /^DSAF_HOOK_PROJECT_STYLESHEETS: file-only \(more than \d+ stylesheets/m, "text output names the fallback next to the outline finding");
        const cleanText = spawnSync(process.execPath, [hookCli, "check", join(modeDir, "src/many/s0.css")], { encoding: "utf8" }).stdout;
        assert.doesNotMatch(cleanText, /DSAF_HOOK_PROJECT_STYLESHEETS/, "no fallback line on a file without an outline finding");
        const cappedPayload = JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: join(modeDir, "src/ui/button.tsx") }, cwd: modeDir });
        const cappedStdin = spawnSync(process.execPath, [hookCli, "stdin"], { input: cappedPayload, encoding: "utf8" }).stdout;
        assert.match(cappedStdin, /project stylesheets were not read for companion classes \(more than \d+ stylesheets/, "hook stdin says the project stylesheets were not read");
      } finally {
        rmSync(modeDir, { recursive: true, force: true });
      }

      // The project index is built in one pass per file: the time grows with the size of the input, not with its square,
      // also for pathological text (nesting up to the depth cap, @apply without a semicolon, very long selectors).
      const companionCss = (n) => {
        const parts = [];
        for (let i = 0; i < n; i++) parts.push(`.t${i % 7} .c${i} { @apply hover:bg-muted focus-visible:ring-2; }\n.c${i}:focus-visible { outline: 2px solid; }\n`);
        parts.push(`.${"x".repeat(n)} { @apply ring-2; }\n`, `${".n {".repeat(30)}@apply focus-visible:ring-2;${"}".repeat(30)}\n`, "@apply focus-visible:ring-2 ".repeat(n));
        return parts.join("");
      };
      assertGrowth("companion index", (n, attempt) => {
        const txt = " ".repeat(attempt) + companionCss(n);
        return () => assert.ok(companionDefsOfCssText(txt, "big.css").size >= n, "large stylesheet: every class definition is indexed");
      }, 2000, 16000);
      // Unclosed openers nest deeper than the cap: the parser would resolve every nested selector against its parent
      // (quadratic), so the stylesheet is left out of the index instead.
      const deepT0 = process.hrtime.bigint();
      assert.equal(companionDefsOfCssText(`${".open {".repeat(64_000)}@apply focus-visible:ring-2;`, "deep.css").size, 0, "stylesheet nested deeper than the cap is not indexed");
      // A focus rule draws its ring where it applies: under one theme class it does not cover the other themes.
      assert.deepEqual(companionDefsOfCssText(".ring:focus-visible { outline: 2px solid blue; }\n").get("ring"), [0, 0, 0, 1, []]);
      assert.equal(companionDefsOfCssText(".dark .ring:focus-visible { outline: 2px solid blue; }\n").has("ring"), false);
      assert.ok(Number(process.hrtime.bigint() - deepT0) / 1e6 < 2_000, "deeply nested stylesheet must be rejected in linear time");
      const idxDir = mkdtempSync(join(tmpdir(), "dsaf-companion-order-"));
      try {
        writeFileSync(join(idxDir, "b.css"), ".cn-x { @apply hover:bg-muted; }\n");
        writeFileSync(join(idxDir, "a.css"), ".cn-x { @apply focus-visible:ring-2; }\n");
        const f = (n) => ({ full: join(idxDir, n), rel: n });
        assert.deepEqual(buildProjectCompanionIndex([f("a.css"), f("b.css")]).rows, buildProjectCompanionIndex([f("b.css"), f("a.css")]).rows, "project companion index must not depend on file order");
      } finally {
        rmSync(idxDir, { recursive: true, force: true });
      }
    }
  });

  section("r159", () => {
    // Round 159: single zero-length box-shadow, dynamic box-shadow/border* interpolations, and same-file :focus sibling coverage
    {
      for (const [src, fn, desc] of [
        [".a:focus-visible { outline: none; box-shadow: 0px; }\n", "r159-bs-0px.css", "box-shadow: 0px"],
        [".a:focus-visible { outline: none; box-shadow: 0rem #1d4ed8; }\n", "r159-bs-0rem-color.css", "box-shadow: 0rem #1d4ed8"],
        [
          "const B = styled.button`&:focus-visible { outline: none; box-shadow: ${(p) => p.x ? 'none' : '0 0 0 2px #00f'}; }`;\n",
          "r159-dyn-bs-none.tsx",
          "dynamic box-shadow ternary with none",
        ],
        [
          "const B = styled.button`&:focus-visible { outline: none; box-shadow: ${(p) => p.x && '0 0 0 2px #00f'}; }`;\n",
          "r159-dyn-bs-and.tsx",
          "dynamic box-shadow && missing else",
        ],
        [
          "const B = styled.button`&:focus-visible { outline: none; border-width: 2px; border-color: #00f; border-style: ${(p) => p.x ? 'none' : 'solid'}; }`;\n",
          "r159-dyn-bstyle.tsx",
          "dynamic border-style ternary with none",
        ],
        [
          "const B = styled.button`&:focus-visible { outline: none; border: 2px solid ${(p) => p.x ? 'transparent' : '#00f'}; }`;\n",
          "r159-dyn-bcolor.tsx",
          "dynamic border shorthand with transparent",
        ],
        [
          "const B = styled.button`&:focus-visible { outline: none; border-width: ${(p) => p.x ? 0 : 2}px; border-style: solid; border-color: #00f; }`;\n",
          "r159-dyn-bwidth-unit.tsx",
          "dynamic border-width before px unit",
        ],
        [
          ".b:focus { outline: 2px solid #00f; }\n.b:focus { outline: none; }\n",
          "r159-focus-reverse-order.css",
          "later :focus outline:none overrides earlier :focus outline",
        ],
        [
          ".b:focus { outline: none; }\n.b:focus:not(:focus-visible) { box-shadow: 0 0 0 2px #00f; }\n",
          "r159-focus-not-fv.css",
          ":focus:not(:focus-visible) cannot cover keyboard :focus",
        ],
        [
          "function closedScope() { const ring = css`outline: 2px solid #00f;`; return ring; }\nconst B = styled.button`&:focus { outline: none; ${ring} }`;\n",
          "r159-closed-scope-ring.tsx",
          "closed function scope const ring must not leak to outer styled.button",
        ],
      ]) {
        const res = scanUiContent(src, fn, { tier: "floor" });
        assert.equal(res.counts.floor, 1, `R159 fail expected (${desc}): ${JSON.stringify(res.active)}`);
      }

      for (const [src, fn, desc] of [
        [".a:focus-visible { outline: none; box-shadow: var(--focus-ring); }\n", "r159-ok-var-shadow.css", "var(--focus-ring) shadow"],
        [
          "const B = styled.button`&:focus-visible { outline: none; border: 2px solid ${(p) => p.color}; }`;\n",
          "r159-ok-dyn-border-var.tsx",
          "opaque dynamic border color prop",
        ],
        [
          "const ring = css`outline: 2px solid #00f;`;\nconst B = styled.button`&:focus { outline: none; ${ring} }`;\n",
          "r159-ok-styled-prior-css-ring.tsx",
          "styled :focus outline:none covered by prior css`` var interpolated after it",
        ],
        [
          "const B = styled.button`&:focus { outline: none; ${css`box-shadow: 0 0 0 2px #00f;`} }`;\n",
          "r159-ok-styled-inline-css-shadow.tsx",
          "styled :focus outline:none covered by inline css`` box-shadow",
        ],
        [
          ".b:focus { outline: none; }\n.b:focus { box-shadow: 0 0 0 2px #00f; }\n",
          "r159-ok-samefile-focus-shadow.css",
          "same-file :focus sibling box-shadow",
        ],
        [
          ".b:focus { outline: none; }\n.b:focus { outline: 2px solid #00f; }\n",
          "r159-ok-samefile-focus-outline.css",
          "same-file later :focus sibling outline",
        ],
        [
          "const B = styled.button`&:focus-visible { outline: none; box-shadow: ${(p) => p.isFocused ? '0 0 0 2px #00f' : 'none'}; }`;\n",
          "r159-ok-focus-branch-bs.tsx",
          "focus-gated dynamic box-shadow",
        ],
      ]) {
        const res = scanUiContent(src, fn, { tier: "floor" });
        assert.equal(res.counts.floor, 0, `R159 pass expected (${desc}): ${JSON.stringify(res.active)}`);
      }
    }
  });

  section("r160", () => {
    // Round 160: sibling <style jsx> isolation vs <style jsx global>
    {
      const r160IsoFail = scanUiContent(
        [
          "export function Page() {",
          "  return (",
          "    <>",
          "      <style jsx>{`.btn:focus { outline: none; }`}</style>",
          "      <style jsx>{`.btn:focus-visible { outline: 2px solid #00f; }`}</style>",
          "    </>",
          "  );",
          "}",
          "",
        ].join("\n"),
        "r160-jsx-isolated.tsx",
        { tier: "floor" }
      );
      assert.equal(r160IsoFail.counts.floor, 1, `R160 sibling <style jsx> must not cover another component's outline:none: ${JSON.stringify(r160IsoFail.active)}`);

      const r160GlobalOk = scanUiContent(
        [
          "export function Page() {",
          "  return (",
          "    <>",
          "      <style jsx>{`.btn:focus { outline: none; }`}</style>",
          "      <style jsx global>{`.btn:focus-visible { outline: 2px solid #00f; }`}</style>",
          "    </>",
          "  );",
          "}",
          "",
        ].join("\n"),
        "r160-jsx-global.tsx",
        { tier: "floor" }
      );
      assert.equal(r160GlobalOk.counts.floor, 0, `R160 <style jsx global> must still cover component <style jsx>: ${JSON.stringify(r160GlobalOk.active)}`);
    }
  });

  section("wave-1c", () => {
    // Wave 1C: 11 new deterministic hook rules + --rtl + --gate pre-edit
    {
      // 1a. dsaf/no-unguarded-ime-keydown
      const imeBad = [
        `const onEsc = (ev: KeyboardEvent) => { if (ev.key === "Escape") closeModal(); };`,
        `document.addEventListener("keydown", onEsc);`,
        `// onKeyDown={(e) => { if (e.key === "Enter") noop(); }}`,
        `export function Search({ submit }: any) {`,
        `  return (`,
        `    <>`,
        `      <input onKeyDown={(e) => { if (e.key === "Enter") submit(); }} />`,
        `      <input onKeyDown={(e) => { if (e.nativeEvent.isComposing || e.keyCode === 229) return; if (e.key === "Enter") submit(); }} />`,
        `      <input onKeyDown={(e) => { if (!e.isComposing && e.key === "Tab") next(); }} />`,
        `    </>`,
        `  );`,
        `}`,
        "",
      ].join("\n");
      const imeRes = scanUiContent(imeBad, "w1c-ime.tsx", { tier: "reflex" });
      const imeHits = imeRes.active.filter((f) => f.ruleId === "dsaf/no-unguarded-ime-keydown");
      assert.equal(imeHits.length, 2, `1a IME expected 2 hits (addEventListener + line 7): ${JSON.stringify(imeHits)}`);
      assert.deepEqual(
        imeHits.map((h) => h.line).sort((a, b) => a - b),
        [2, 7]
      );

      // 1b. dsaf/no-hover-on-disabled (CSS + Tailwind) & 1c. dsaf/disabled-cursor
      const hoverCssBad = [
        `.btn:disabled, [aria-disabled="true"] { opacity: 0.5; cursor: pointer; }`,
        `.btn:hover { background: var(--accent); }`,
        `.btn:hover:not(:disabled):not([aria-disabled="true"]) { transform: translateY(-1px); }`,
        `.ok:disabled { cursor: not-allowed; }`,
        "",
      ].join("\n");
      const hoverCssRes = scanUiContent(hoverCssBad, "w1c-hover.css", { tier: "all" });
      assert.deepEqual(
        hoverCssRes.active.filter((f) => f.ruleId === "dsaf/no-hover-on-disabled").map((f) => f.line),
        [2],
        `1b CSS must flag .btn:hover line 2 only: ${JSON.stringify(hoverCssRes.active)}`
      );
      assert.deepEqual(
        hoverCssRes.active.filter((f) => f.ruleId === "dsaf/disabled-cursor").map((f) => f.line),
        [1],
        `1c CSS must flag :disabled cursor:pointer line 1 only: ${JSON.stringify(hoverCssRes.active)}`
      );
      const hoverCssNoDisabled = `.story-btn:hover { background: var(--accent); }\n.btn-primary { cursor: pointer; }\n`;
      const hoverCssNoDisRes = scanUiContent(hoverCssNoDisabled, "w1c-nodis.css", { tier: "all" });
      assert.equal(
        hoverCssNoDisRes.active.filter((f) => f.ruleId === "dsaf/no-hover-on-disabled" || f.ruleId === "dsaf/disabled-cursor").length,
        0,
        `1b/1c must not FP without disabled context: ${JSON.stringify(hoverCssNoDisRes.active)}`
      );

      const twDisBad = [
        `<button className="disabled:opacity-50 hover:bg-surface disabled:cursor-pointer">Bad</button>`,
        `<button className="disabled:opacity-50 enabled:hover:bg-surface disabled:cursor-default">Good1</button>`,
        `<button className="disabled:opacity-50 disabled:hover:opacity-50 hover:bg-surface">Good2</button>`,
        "",
      ].join("\n");
      const twDisRes = scanUiContent(twDisBad, "w1c-tw-dis.tsx", { tier: "all" });
      assert.equal(twDisRes.active.filter((f) => f.ruleId === "dsaf/no-hover-on-disabled").length, 1);
      assert.equal(twDisRes.active.filter((f) => f.ruleId === "dsaf/disabled-cursor").length, 1);

      // 1d. dsaf/no-physical-properties (context-gated)
      const physSrc = [
        `export function Box() {`,
        `  return <div className="ml-4 pr-2 left-0 text-right ms-2" style={{ marginLeft: 8, textAlign: "left" }} />;`,
        `}`,
        `<style>.box { padding-left: 1rem; border-left: 1px solid currentColor; padding-inline-start: 1rem; --margin-left: 4px; }</style>`,
        "",
      ].join("\n");
      const physUngated = scanUiContent(physSrc, "w1c-phys.tsx", { tier: "all" });
      assert.equal(
        physUngated.active.filter((f) => f.ruleId === "dsaf/no-physical-properties").length,
        0,
        "1d must NOT fire without RTL/i18n signal"
      );
      const physRtlFlag = scanUiContent(physSrc, "w1c-phys.tsx", { tier: "reflex", rtl: true });
      assert.equal(
        physRtlFlag.active.filter((f) => f.ruleId === "dsaf/no-physical-properties").length,
        8,
        `1d with rtl:true expected 8 hits (4 TW + 2 JS + 2 CSS): ${JSON.stringify(physRtlFlag.active)}`
      );
      const physInlineSignal = scanUiContent('<div dir="rtl" className="ml-4 ms-2">RTL</div>\n', "w1c-rtl.html", { tier: "reflex" });
      assert.equal(physInlineSignal.active.filter((f) => f.ruleId === "dsaf/no-physical-properties").length, 1);

      // 1e. dsaf/focus-outline-keyboard-only (CSS + Tailwind, non-conflicting with no-outline-none-naked)
      const focCss = [
        `.bad:focus { outline: 2px solid var(--accent); }`,
        `.bad-shadow:focus { box-shadow: 0 0 0 2px var(--accent); }`,
        `.paired:focus { outline: 2px solid var(--accent); }`,
        `.paired:focus-visible { outline: 2px solid var(--accent); }`,
        `.naked-floor:focus { outline: none; }`,
        "",
      ].join("\n");
      const focCssRes = scanUiContent(focCss, "w1c-focus.css", { tier: "all" });
      assert.deepEqual(
        focCssRes.active.filter((f) => f.ruleId === "dsaf/focus-outline-keyboard-only").map((f) => f.line),
        [1, 2],
        `1e CSS must hit lines 1 & 2 only (not paired or outline:none): ${JSON.stringify(focCssRes.active)}`
      );
      assert.deepEqual(
        focCssRes.active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").map((f) => f.line),
        [5]
      );
      const focTw = [
        `<button className="focus:ring-2 focus:outline-2">Bad</button>`,
        `<button className="focus-visible:outline-none focus:ring-2">Paired</button>`,
        `<button className="outline-none focus:ring-opacity-75">R31</button>`,
        `<button className="focus-visible:ring-2">Ok</button>`,
        "",
      ].join("\n");
      const focTwRes = scanUiContent(focTw, "w1c-focus.tsx", { tier: "all" });
      assert.equal(
        focTwRes.active.filter((f) => f.ruleId === "dsaf/focus-outline-keyboard-only").length,
        2,
        `1e TW must hit focus:ring-2 and focus:outline-2 on line 1 only: ${JSON.stringify(focTwRes.active)}`
      );

      // 1f. dsaf/no-classname-clobber
      const clobberSrc = [
        `export function BadPill({ className }: { className?: string }) {`,
        `  return <span className="pill">bad</span>;`,
        `}`,
        `export const BadFwd = React.forwardRef<HTMLButtonElement, Props>((props, ref) => (`,
        `  <button ref={ref} {...props} className="btn">bad</button>`,
        `));`,
        `export function GoodPill({ className }: { className?: string }) {`,
        `  return <span className={cn("pill", className)}>good</span>;`,
        `}`,
        `export function NoClassProp({ label }: { label: string }) {`,
        `  return <span className="pill">{label}</span>;`,
        `}`,
        "",
      ].join("\n");
      const clobberRes = scanUiContent(clobberSrc, "w1c-clobber.tsx", { tier: "reflex" });
      assert.deepEqual(
        clobberRes.active.filter((f) => f.ruleId === "dsaf/no-classname-clobber").map((f) => f.line),
        [2, 5],
        `1f expected clobber lines 2 & 5 only: ${JSON.stringify(clobberRes.active)}`
      );

      // 1g, 1h, 1i, 1j, 1k + repo context discovery (.dsaf/rules.json, tokens.css)
      const ctxProj = join(scratch, "w1c-ctx-proj");
      mkdirSync(join(ctxProj, ".dsaf"), { recursive: true });
      writeFileSync(join(ctxProj, ".dsaf", "rules.json"), JSON.stringify({ rtl: true, componentSources: ["@acme/ui/*"] }));
      const dsTokCss = join(ctxProj, "tokens.css");
      writeFileSync(dsTokCss, `@theme { --color-surface: #ffffff; --color-foreground: #0f172a; }\n`);
      const appTsx = join(ctxProj, "App.tsx");
      writeFileSync(
        appTsx,
        [
          `import { Button } from "@/components/ui/button";`,
          `import { Badge } from "@acme/ui/badge";`,
          `import { LocalBox } from "./LocalBox";`,
          `export function Page() {`,
          `  return (`,
          `    <main className="bg-surface text-foreground bg-primary-foreground text-background border-foreground">`,
          `      <div className="dark:bg-[rgb(0_0_0)] dark:text-[#eee] dark:border-white dark:opacity-50 dark:bg-surface dark:text-foreground/80 dark:bg-transparent" />`,
          `      <div className="bg-red-500 text-blue-600 border-slate-300" />`,
          `      <div className="hover:bg-surface ml-4" />`,
          `      <section className="hover:underline" />`,
          `      <div onClick={() => {}} className="hover:bg-surface" />`,
          `      <div className="group hover:bg-surface" />`,
          `      <Button className="w-full text-sm border bg-red-500" style={{ color: "var(--color-foreground)" }}>Buy</Button>`,
          `      <Badge className="text-blue-600">New</Badge>`,
          `      <LocalBox className="bg-red-500" />`,
          `    </main>`,
          `  );`,
          `}`,
          "",
        ].join("\n")
      );
      const ctxRes = checkFile(appTsx, { tier: "all", dsCss: [dsTokCss] });
      const countRule = (rid) => ctxRes.active.filter((f) => f.ruleId === rid).length;
      assert.equal(countRule("dsaf/no-dark-variant-override"), 3, `1g expected 3 dark overrides: ${JSON.stringify(ctxRes.active)}`);
      assert.equal(countRule("dsaf/no-spectral-tailwind-color"), 6, `1h expected 6 spectral hits (3+1+1+1): ${JSON.stringify(ctxRes.active)}`);
      assert.equal(countRule("dsaf/token-role-mismatch"), 3, `1i expected 3 role mismatches: ${JSON.stringify(ctxRes.active)}`);
      assert.equal(countRule("dsaf/no-useless-hover"), 2, `1j expected 2 useless hovers (div line 9, section line 10): ${JSON.stringify(ctxRes.active)}`);
      assert.equal(countRule("dsaf/no-component-color-override"), 3, `1k expected 3 overrides (Button class+style, Badge class): ${JSON.stringify(ctxRes.active)}`);
      assert.equal(countRule("dsaf/no-physical-properties"), 1, `1d repo .dsaf/rules.json rtl:true expected 1 hit: ${JSON.stringify(ctxRes.active)}`);

      // 1g reports only raw dark: colors (palette, white/black, arbitrary literal); token names, var() values, keywords and
      // palette names the project theme defines itself (Tailwind config colors, @theme --color-*) are tokens.
      const darkSrc = [
        `<div className="dark:bg-zinc-900 dark:text-red-500/80 dark:bg-white dark:border-black dark:bg-[#111] dark:text-[rgb(0_0_0)] dark:bg-[oklch(0.2_0_0)]" />`,
        `<div className="dark:bg-muted dark:text-foreground dark:bg-primary/10 dark:bg-sidebar-accent dark:border-input/50" />`,
        `<div className="dark:bg-[var(--x)] dark:bg-(--x) dark:bg-[color:var(--x)] dark:bg-transparent dark:text-current dark:text-inherit" />`,
        "",
      ].join("\n");
      const darkLines = (opts) =>
        scanUiContent(darkSrc, "w1c-dark.tsx", { tier: "all", hasSemanticTokens: true, ...opts })
          .active.filter((f) => f.ruleId === "dsaf/no-dark-variant-override")
          .map((f) => f.line);
      assert.deepEqual(darkLines({}), [1, 1, 1, 1, 1, 1, 1], "1g reports the seven raw dark: colors of line 1 only");
      assert.deepEqual(
        darkLines({ repoContext: { themeColorNames: ["zinc", "white", "red-500"] } }),
        [1, 1, 1, 1],
        "1g: palette names the theme defines are tokens"
      );
      assert.deepEqual([...collectTwThemeColorNames(`module.exports = { theme: { extend: { colors: { gray: { 50: "#fff" }, "brand-ink": "var(--x)" } } } };`)], ["gray", "brand-ink"]);
      assert.deepEqual([...collectTwThemeColorNames(`@theme inline { --color-zinc-900: var(--x); --radius: 4px; }`)], ["zinc-900"]);
      // Sibling `colors` objects are both read; one that sits inside a block already read is not read a second time.
      assert.deepEqual([...collectTwThemeColorNames(`theme: { colors: { ink: "#000" }, extend: { colors: { paper: "#fff" } } }`)], ["ink", "paper"]);
      assert.deepEqual([...collectTwThemeColorNames(`colors: { outer: { colors: { inner: "#000" } } }`)], ["outer"]);
      // A name that only re-exports Tailwind's own palette is not a colour the project defines itself.
      assert.deepEqual(
        [...collectTwThemeColorNames(`const colors = require("tailwindcss/colors");\nmodule.exports = { theme: { colors: { white: colors.white, gray: colors.gray, "slate": colors["slate"], ink: "#111", brand: brand.primary } } };`)],
        ["ink", "brand"]
      );
      assert.deepEqual([...collectTwThemeColorNames(`import tw from "tailwindcss/colors";\nexport default { theme: { extend: { colors: { neutral: tw.zinc, paper: "var(--paper)" } } } };`)], ["paper"]);
      assert.deepEqual([...collectTwThemeColorNames(`const colors = { gray: "#eee" };\nmodule.exports = { theme: { colors: { gray: colors.gray } } };`)], ["gray"], "a project object named colors is the project's own");
      // Openers that never close are read once, to the end of the text, not once per opener (linear, not quadratic).
      {
        const started = Date.now();
        collectTwThemeColorNames("colors: { a: { ".repeat(40000));
        collectTwThemeColorNames("@theme { --color-a: red; ".repeat(40000));
        assert.ok(Date.now() - started < budgetMs(5000), "collectTwThemeColorNames must stay linear on unclosed blocks");
      }

      // 1i: role from the last name segment (text-surface-foreground is a text token); translucent tints, inverted pairs,
      // and small-mark backgrounds (sized on the same box) are not mismatches; the plain mismatches still are.
      const roleSrc = [
        `<div className="bg-surface text-surface-foreground hover:bg-foreground/5 bg-muted-foreground/15 border-foreground/10" />`,
        `<div className="bg-foreground text-background" />`,
        `<span className="bg-primary-foreground absolute size-2 rounded-full" />`,
        `<span className="h-0.5 w-4 bg-foreground" />`,
        `<span className="after:absolute after:h-0.5 after:bg-foreground" />`,
        `<div className="bg-primary-foreground/80 p-4 text-sm">x</div>`,
        `<p className="text-background bg-muted">x</p>`,
        `<span className="h-0.5 w-4 after:bg-foreground" />`,
        "",
      ].join("\n");
      const roleLines = scanUiContent(roleSrc, "w1c-role.tsx", { tier: "all" })
        .active.filter((f) => f.ruleId === "dsaf/token-role-mismatch")
        .map((f) => f.line);
      assert.deepEqual(roleLines, [6, 7, 8], `1i exemptions: ${JSON.stringify(roleLines)}`);

      // Negative context gate check for 1g/1h/1k without semantic tokens or UI imports
      const plainTsx = `<div className="dark:bg-surface dark:bg-zinc-900 bg-red-500 text-blue-600" />\n`;
      const plainRes = scanUiContent(plainTsx, "plain-ungated.tsx", { tier: "all" });
      assert.equal(plainRes.active.filter((f) => f.ruleId === "dsaf/no-dark-variant-override" || f.ruleId === "dsaf/no-spectral-tailwind-color" || f.ruleId === "dsaf/no-component-color-override").length, 0);

      // --gate pre-edit & --gate both install + stdin blocking behavior
      const preProj = join(scratch, "pre-gate-proj");
      mkdirSync(join(preProj, ".claude"), { recursive: true });
      writeFileSync(
        join(preProj, ".claude", "settings.json"),
        JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo keep" }] }] } })
      );
      const preInst1 = installAgentHook({ agent: "claude", dir: preProj, gate: "pre-edit" });
      const preInst2 = installAgentHook({ agent: "claude", dir: preProj, gate: "pre-edit" });
      const preCfg = JSON.parse(readFileSync(preInst2.file, "utf8"));
      assert.ok(preInst1.command.includes("--gate pre-edit"));
      assert.equal(preCfg.hooks.PreToolUse.length, 1);
      assert.equal(preCfg.hooks.PreToolUse[0].matcher, "Edit|Write");
      assert.equal(preCfg.hooks.PostToolUse.length, 1, "Unrelated PostToolUse hook must remain");
      assert.equal(preCfg.hooks.PostToolUse[0].matcher, "Bash");

      const bothInst = installAgentHook({ agent: "claude", dir: preProj, gate: "both" });
      const bothCfg = JSON.parse(readFileSync(bothInst.file, "utf8"));
      assert.equal(bothCfg.hooks.PreToolUse.length, 1);
      assert.equal(bothCfg.hooks.PostToolUse.length, 2, "gate=both keeps Bash and adds DSAF PostToolUse");

      const curPreInst = installAgentHook({ agent: "cursor", dir: preProj, gate: "pre-edit" });
      const curPreCfg = JSON.parse(readFileSync(curPreInst.file, "utf8"));
      assert.equal(curPreCfg.hooks.preToolUse.length, 1);
      assert.ok(curPreCfg.hooks.preToolUse[0].command.includes("--gate pre-edit"));
      assert.equal(curPreCfg.hooks.postToolUse, undefined);

      // Stdin pre-edit blocks Write on non-existent file with Floor violation, allows Reflex-only
      const preDenyWrite = runHookStdin(
        JSON.stringify({
          hook_event_name: "PreToolUse",
          cwd: preProj,
          tool_input: {
            file_path: "src/NewBtn.tsx",
            content: `<button className="disabled:opacity-50 hover:bg-surface">Go</button>\n`,
          },
        }),
        { tier: "all" }
      );
      assert.equal(preDenyWrite.hookSpecificOutput?.hookEventName, "PreToolUse");
      assert.equal(preDenyWrite.hookSpecificOutput?.permissionDecision, "deny");
      assert.match(preDenyWrite.hookSpecificOutput?.permissionDecisionReason, /dsaf\/no-hover-on-disabled/);

      const preTargetFile = join(preProj, "Existing.tsx");
      writeFileSync(preTargetFile, `export function Ok() { return <button className="px-3">Ok</button>; }\n`);
      const preDenyEdit = runHookStdin(
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_input: {
            file_path: preTargetFile,
            old_string: `className="px-3"`,
            new_string: `className="px-3 outline-none"`,
          },
        }),
        { tier: "floor" }
      );
      assert.equal(preDenyEdit.hookSpecificOutput?.permissionDecision, "deny");
      assert.match(preDenyEdit.hookSpecificOutput?.permissionDecisionReason, /dsaf\/no-outline-none-naked/);

      // A CRLF file edited with an LF old_string (what agents see) is applied with CRLF, not scanned as a bare fragment.
      const preCrlfFile = join(preProj, "crlf-focus.css");
      writeFileSync(preCrlfFile, ".btn:focus {\r\n  color: red;\r\n  border: 0;\r\n}\r\n");
      const crlfEdit = { old_string: "  color: red;\n  border: 0;", new_string: "  color: red;\n  outline: none;" };
      for (const ti of [{ file_path: preCrlfFile, ...crlfEdit }, { file_path: preCrlfFile, edits: [crlfEdit] }]) {
        const out = runHookStdin(JSON.stringify({ hook_event_name: "PreToolUse", cwd: preProj, tool_input: ti }), { tier: "floor" });
        assert.equal(out.hookSpecificOutput?.permissionDecision, "deny", "CRLF pre-edit Edit/MultiEdit is denied");
        assert.match(out.hookSpecificOutput?.permissionDecisionReason, /dsaf\/no-outline-none-naked \(line 3\)/);
      }
      const crlfClean = runHookStdin(
        JSON.stringify({ hook_event_name: "PreToolUse", cwd: preProj, tool_input: { file_path: preCrlfFile, old_string: "  color: red;\n  border: 0;", new_string: "  color: blue;\n  border: 0;" } }),
        { tier: "floor" }
      );
      assert.notEqual(crlfClean.hookSpecificOutput?.permissionDecision, "deny", "a clean CRLF edit is not denied");
      // An old_string that is not in an existing file at all (after the CRLF, LF and quote tiers) fails closed: the scan
      // cannot reproduce the file the edit would write, so the edit is denied whatever its new_string holds.
      for (const newString of ["a", ".x:focus { outline: none; }"]) {
        for (const ti of [
          { file_path: preCrlfFile, old_string: "not\nthere", new_string: newString },
          { file_path: preCrlfFile, edits: [{ old_string: "not\nthere", new_string: newString }] },
          { file_path: preCrlfFile, edits: [{ old_string: "  color: red;", new_string: "  color: blue;" }, { old_string: "not\nthere", new_string: newString }] },
        ]) {
          const out = runHookStdin(JSON.stringify({ hook_event_name: "PreToolUse", cwd: preProj, tool_input: ti }), { tier: "floor" });
          assert.equal(out.hookSpecificOutput?.permissionDecision, "deny", "an unappliable edit of an existing file is denied");
          assert.match(out.hookSpecificOutput?.permissionDecisionReason, /old_string was not found in the current file \(also tried CRLF, LF and quote-normalised matching\)\. Re-read the file and retry\./);
        }
      }
      // Control: a file that does not exist yet still has its new_string fragment scanned (clean: allowed; violation: denied by the rule).
      const preNewFile = join(preProj, "not-yet-there.css");
      for (const [newString, denied] of [["a", false], [".x:focus { outline: none; }", true]]) {
        const out = runHookStdin(JSON.stringify({ hook_event_name: "PreToolUse", cwd: preProj, tool_input: { file_path: preNewFile, old_string: "x", new_string: newString } }), { tier: "floor" });
        assert.equal(out.hookSpecificOutput?.permissionDecision === "deny", denied, `new file fragment scan (${newString})`);
        assert.doesNotMatch(String(out.hookSpecificOutput?.permissionDecisionReason ?? ""), /old_string was not found/);
      }
      rmSync(preCrlfFile);

      // Mixed line endings: an LF old_string spanning a CRLF and an LF line matches the LF-normalised file.
      const preMixedFile = join(preProj, "mixed-focus.css");
      writeFileSync(preMixedFile, "/* focus */\r\n.btn:focus {\r\n  color: red;\n  border: 0;\r\n}\n");
      const mixedEdit = { old_string: "{\n  color: red;\n  border: 0;", new_string: "{\n  color: red;\n  outline: none;" };
      for (const ti of [{ file_path: preMixedFile, ...mixedEdit }, { file_path: preMixedFile, edits: [mixedEdit] }]) {
        const out = runHookStdin(JSON.stringify({ hook_event_name: "PreToolUse", cwd: preProj, tool_input: ti }), { tier: "floor" });
        assert.equal(out.hookSpecificOutput?.permissionDecision, "deny", "mixed-ending pre-edit Edit/MultiEdit is applied and denied");
        // Line 4 of the full file (the bare fragment would put it on line 3).
        assert.match(out.hookSpecificOutput?.permissionDecisionReason, /dsaf\/no-outline-none-naked \(line 4\)/);
      }
      const mixedClean = runHookStdin(
        JSON.stringify({ hook_event_name: "PreToolUse", cwd: preProj, tool_input: { file_path: preMixedFile, old_string: "{\n  color: red;\n  border: 0;", new_string: "{\n  color: blue;\n  border: 0;" } }),
        { tier: "floor" }
      );
      assert.notEqual(mixedClean.hookSpecificOutput?.permissionDecision, "deny", "a clean mixed-ending edit is not denied");
      rmSync(preMixedFile);

      // Curly quotes in the file, straight quotes in old_string: matched after quote normalisation, full file scanned.
      const preCurlyFile = join(preProj, "curly-focus.css");
      writeFileSync(preCurlyFile, '.btn:focus {\n  content: \u201cGo\u201d;\n  border: 0;\n}\n.note::after { content: \u2018ok\u2019; }\n');
      const curlyEdit = { old_string: '  content: "Go";\n  border: 0;', new_string: '  content: "Go";\n  outline: none;' };
      for (const ti of [{ file_path: preCurlyFile, ...curlyEdit }, { file_path: preCurlyFile, edits: [curlyEdit] }]) {
        const out = runHookStdin(JSON.stringify({ hook_event_name: "PreToolUse", cwd: preProj, tool_input: ti }), { tier: "floor" });
        assert.equal(out.hookSpecificOutput?.permissionDecision, "deny", "curly-quote pre-edit Edit/MultiEdit is applied and denied");
        assert.match(out.hookSpecificOutput?.permissionDecisionReason, /dsaf\/no-outline-none-naked \(line 3\)/);
      }
      const curlyClean = runHookStdin(
        JSON.stringify({ hook_event_name: "PreToolUse", cwd: preProj, tool_input: { file_path: preCurlyFile, old_string: '  content: "Go";', new_string: '  content: "Next";' } }),
        { tier: "floor" }
      );
      assert.notEqual(curlyClean.hookSpecificOutput?.permissionDecision, "deny", "a clean curly-quote edit is not denied");
      rmSync(preCurlyFile);

      const preAllowReflex = runHookStdin(
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_input: {
            file_path: join(preProj, "ReflexOnly.tsx"),
            content: `<div className="hover:bg-surface">hi</div>\n`,
          },
        }),
        { tier: "all" }
      );
      assert.equal(preAllowReflex.hookSpecificOutput?.permissionDecision, "allow");
      assert.match(preAllowReflex.hookSpecificOutput?.additionalContext, /dsaf\/no-useless-hover/);

      const preCursorDeny = runHookStdin(
        JSON.stringify({
          hook_event_name: "preToolUse",
          workspace_roots: [preProj],
          tool_input: { file_path: "bad.css", content: `.x { transition: all 0.2s; }\n` },
        }),
        { tier: "floor", format: "cursor", gate: "pre-edit" }
      );
      assert.equal(preCursorDeny.permission, "deny");

      // Parse flags sanity for --gate and --rtl
      const parsedFlags = parseFlagArgs(["stdin", "--gate", "pre-edit", "--rtl", "--tier", "all"]);
      assert.equal(parsedFlags.flags.gate, "pre-edit");
      assert.equal(parsedFlags.flags.rtl, true);
      assert.throws(() => parseFlagArgs(["install", "--gate", "invalid"]), /--gate/);

      // Ensure fixtures/synthetic produces 0 false positives across all 11 new Wave 1C rules
      const repoSyntheticDir = resolve(dirname(fileURLToPath(HOOK_MODULE_URL)), "../../fixtures/synthetic");
      if (existsSync(repoSyntheticDir)) {
        const wave1RuleIds = new Set([
          "dsaf/no-unguarded-ime-keydown",
          "dsaf/no-hover-on-disabled",
          "dsaf/disabled-cursor",
          "dsaf/no-physical-properties",
          "dsaf/focus-outline-keyboard-only",
          "dsaf/no-classname-clobber",
          "dsaf/no-dark-variant-override",
          "dsaf/no-spectral-tailwind-color",
          "dsaf/token-role-mismatch",
          "dsaf/no-useless-hover",
          "dsaf/no-component-color-override",
        ]);
        const synRes = checkTarget(repoSyntheticDir, { tier: "all" });
        const synWave1 = synRes.active.filter((f) => wave1RuleIds.has(f.ruleId));
        assert.equal(synWave1.length, 0, `Synthetic fixtures must yield 0 Wave 1C findings: ${JSON.stringify(synWave1)}`);
        const synIframe = join(repoSyntheticDir, "storybook-static/iframe.html");
        if (existsSync(synIframe)) {
          const iframeRes = checkFile(synIframe, { tier: "all" });
          const iframeWave1 = iframeRes.active.filter((f) => wave1RuleIds.has(f.ruleId));
          assert.equal(iframeWave1.length, 0, `Synthetic iframe.html must yield 0 Wave 1C findings: ${JSON.stringify(iframeWave1)}`);
        }
      }
    }
  });

  section("wave-4", () => {
    // Wave 4: --format dense CLI check + subcommand format validation
    {
      const denseHookDir = join(scratch, "w4-dense-hook");
      mkdirSync(denseHookDir, { recursive: true });
      writeFileSync(
        join(denseHookDir, "bad.css"),
        [
          ".a { transition: all 200ms; }",
          ".b { color: #ff00aa; }",
          ".c:disabled { cursor: pointer; }",
          ".d:focus { outline: 2px solid var(--c); }",
        ].join("\n")
      );
      const hookSelf = fileURLToPath(HOOK_MODULE_URL);
      const jsonRun = spawnSync(process.execPath, [hookSelf, "check", denseHookDir, "--tier", "all", "--json"], { encoding: "utf8" });
      assert.equal(jsonRun.status, 1, "Floor failure must exit 1 on --json");
      const denseRun = spawnSync(process.execPath, [hookSelf, "check", denseHookDir, "--tier", "all", "--format", "dense"], { encoding: "utf8" });
      assert.equal(denseRun.status, 1, `Floor failure must exit 1 on --format dense: ${denseRun.stderr}`);
      assert.ok(
        denseRun.stdout.length <= jsonRun.stdout.length * 0.5,
        `dsaf-hook --format dense (${denseRun.stdout.length}B) must cut JSON (${jsonRun.stdout.length}B) >= 50%`
      );
      assert.match(denseRun.stdout, /dsaf\/no-transition-all/);
      assert.match(denseRun.stdout, /bad\.css:1/);
      assert.match(denseRun.stdout, /floor=1\|reflex=/);
      assert.equal(
        spawnSync(process.execPath, [hookSelf, "check", denseHookDir, "--json", "--format", "dense"], { encoding: "utf8" }).status,
        2,
        "Conflicting --json and --format dense must exit 2"
      );
      assert.equal(
        spawnSync(process.execPath, [hookSelf, "check", denseHookDir, "--format", "claude"], { encoding: "utf8" }).status,
        2,
        "check --format claude must exit 2"
      );
      assert.equal(
        spawnSync(process.execPath, [hookSelf, "stdin", "--format", "dense"], { input: "{}", encoding: "utf8" }).status,
        2,
        "stdin --format dense must exit 2"
      );
    }
  });

  section("open-tag-lookup", () => {
    // C2: the indexed innermost-open-tag lookup must pick what the linear scan picks (nested, tied and unsorted tags),
    // and a semantic-token marker must survive the raw-text prefilter.
    {
      const tags = [
        { start: 40, end: 60 },
        { start: 0, end: 100 },
        { start: 10, end: 30 },
        { start: 12, end: 20 },
        { start: 20, end: 30 },
        { start: 22, end: 30 },
        { start: 70, end: 90 },
        { start: 70, end: 90 },
      ];
      for (let idx = -1; idx <= 101; idx++) {
        let want = null;
        for (const t of tags) {
          if (t.start < idx && idx < t.end && (!want || t.end - t.start < want.end - want.start)) want = t;
        }
        assert.equal(innermostOpenTagAt(tags, idx), want, `C2: innermostOpenTagAt(${idx})`);
      }
      assert.equal(innermostOpenTagAt([], 5), null, "C2: no tags");
      assert.equal(hasCssSemanticTokensText(":root /* c */ { --color-bg: #fff; }"), true, "C2: marker behind a comment");
      assert.equal(hasCssSemanticTokensText("/* :root { --color-bg: #fff; } */"), false, "C2: marker inside a comment");
      assert.equal(hasCssSemanticTokensText(".card { --color-bg: #fff; }"), false, "C2: no marker selector");
      // C2: an HTML page is themed by its <style> blocks only; the page text is not re-lexed as CSS.
      const c2Part = "<style>x-card::part(body) { padding: 13px; }</style>";
      const c2Drift = (html) => scanUiContent(html, "c2-theme.html", { tier: "all", dsCss: false }).active.some((f) => f.ruleId === "dsaf/shadow-part-drift");
      assert.equal(c2Drift(`<style>:root { --color-bg: #fff; }</style>${c2Part}<p>It's "x"</p>`), true, "C2: theme in a <style> block");
      assert.equal(c2Drift(`${c2Part}<pre>:root { --color-bg: #fff; }</pre>`), false, "C2: theme selector quoted in page text");
      // B7: Lit templates project to markup with source line numbers kept.
      assert.deepEqual(
        projectLitHtmlTemplates("const t = html`\n<img src=${a} ?hidden=${h} @click=${f} class=\"x ${c}\">${kids}`;"),
        ["\n<img :src=\"a\" :hidden=\"h\" @click=\"f\" :class=\"`x ${c}`\">{{ 0 }}"]
      );
    }
  });

  section("act-guards", () => {
    // B2: W3C ACT false-positive guards. Per rule: one input that must fire, one that must not.
    {
      const fires = (src, rule) => scanUiContent(src, "b2.html", { tier: "all" }).active.some((f) => f.ruleId === rule);
      for (const [rule, bad, ok] of [
        ["dsaf/a11y-aria-roles", '<div role="foo bar">x</div>', '<input aria-label="q" role="searchfield searchbox"><div role=" ">x</div>'],
        ["dsaf/a11y-aria-valid-attr-value", '<div aria-live="loud">x</div>', "<div aria-live>x</div>"],
        [
          "dsaf/a11y-aria-required-attr",
          '<div role="checkbox" tabindex="0">x</div>',
          '<li role="option" tabindex="0">x</li><div role="combobox" style="display:none"></div>',
        ],
        [
          "dsaf/a11y-image-alt",
          '<div style="visibility:hidden"><img style="visibility:visible" src="a.png"></div>',
          '<div style="display: none"><img src="a.png"></div><div hidden><img src="a.png"></div><div style="visibility: hidden"><img src="a.png"></div>',
        ],
        [
          "dsaf/a11y-aria-hidden-focus",
          '<div aria-hidden="true"><a href="/" id="s">x</a></div><script>document.getElementById("other").focus()</script>',
          '<div aria-hidden="true"><a href="/" style="display:none">x</a><a href="/" id="s">x</a></div>' +
            '<script>document.getElementById("s").addEventListener("focus", () => first.focus())</script>',
        ],
        ["dsaf/a11y-frame-title", '<iframe src="a.html"></iframe>', '<iframe src="a.html" tabindex="-1"></iframe>'],
        ["dsaf/a11y-button-name", "<button></button>", '<div hidden><button><img src="a.svg" alt=""></button></div>'],
        ["dsaf/a11y-label", '<input type="text">', '<input placeholder="Search">'],
        ["dsaf/a11y-select-name", "<select><option>a</option></select>", "<select hidden><option>a</option></select>"],
        ["dsaf/a11y-link-name", '<a href="/x"><img src="a.png" alt=""></a>', '<a href="/x" style="display: none;"><img src="a.png" alt=""></a>'],
        ["dsaf/a11y-nested-interactive", '<button><a href="/x">x</a></button>', "<button><a>x</a></button>"],
        [
          "dsaf/a11y-autocomplete-valid",
          '<input aria-label="n" autocomplete="badname">',
          '<input aria-label="n" autocomplete="badname" disabled><input aria-label="n" autocomplete=" "><input type="checkbox" aria-label="n" autocomplete="badname">',
        ],
        [
          "dsaf/a11y-table-headers",
          "<table><tr><td>a</td><td>b</td></tr></table>",
          '<table style="display:none;"><tr><td>a</td><td>b</td></tr></table>',
        ],
        ["dsaf/a11y-media-has-caption", '<video src="a.mp4" controls></video>', '<video src="a.mp4" controls style="display: none;"></video>'],
        [
          "dsaf/no-autoplay-unmuted",
          '<video autoplay><source src="a.mp4#t=8,20"></video>',
          '<video autoplay controls src="a.mp4"></video><video autoplay><source src="a.mp4#t=8,10"><source src="a.webm#t=8,10"></video>',
        ],
      ]) {
        assert.ok(fires(bad, rule), `B2 ${rule} must fire on: ${bad}`);
        assert.ok(!fires(ok, rule), `B2 ${rule} must not fire on: ${ok}`);
      }
    }
  });

  section("wave-7", () => {
    // Wave 7: Context-gated motion recipe guard (dsaf/motion-raw-timing)
    {
      const noMotionTok = scanUiContent(
        ".btn { transition: opacity 200ms cubic-bezier(0.2, 0.8, 0.2, 1); }\n",
        "no-motion-tokens.css",
        { tier: "all" }
      );
      assert.equal(
        noMotionTok.active.some((f) => f.ruleId === "dsaf/motion-raw-timing"),
        false,
        "dsaf/motion-raw-timing must NOT fire without motion tokens"
      );
      const withMotionTok = scanUiContent(
        ":root { --duration-fast: 150ms; --ease-standard: cubic-bezier(0.2, 0, 0, 1); }\n.btn { transition: opacity 250ms cubic-bezier(0.4, 0, 0.2, 1); }\n.ok { transition: opacity var(--duration-fast) var(--ease-standard); }\n@media (prefers-reduced-motion: reduce) { * { transition-duration: 0.01ms !important; } }\n",
        "with-motion-tokens.css",
        { tier: "all" }
      );
      const motionHits = withMotionTok.active.filter((f) => f.ruleId === "dsaf/motion-raw-timing");
      assert.equal(motionHits.length, 1, `Expected 1 dsaf/motion-raw-timing hit when motion tokens exist, got ${motionHits.length}`);
      assert.equal(motionHits[0].line, 2);
    }
  });

  section("coverage", () => {
    // 0.19 A4/C1: coverage accounting, encoding detection and per-file guards
    {
      assert.equal(decodeSourceBytes(Buffer.from("\ufeffa{}", "utf16le")), "a{}");
      assert.equal(decodeSourceBytes(Buffer.from("a { color: red }", "utf16le")), "a { color: red }");
      assert.equal(decodeSourceBytes(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1, 2, 3])), null);
      const covDir = mkdtempSync(join(tmpdir(), "dsaf-cov-"));
      try {
        writeFileSync(join(covDir, "utf16.css"), Buffer.from("\ufeff.a { transition: all 0.3s; }\n", "utf16le"));
        writeFileSync(join(covDir, "legacy.styl"), ".a\n  transition all 0.3s\n");
        writeFileSync(join(covDir, "bin.css"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1, 2, 3]));
        writeFileSync(join(covDir, "big.css"), ".b { color: red; }\n".repeat(200));
        const cov = checkTarget(covDir, { tier: "floor", maxFileBytes: 1000 });
        assert.equal(cov.counts.floor, 1, "UTF-16 source must be decoded and analysed, not passed unread");
        assert.equal(cov.files.analysed, 1);
        assert.deepEqual(
          cov.files.skipped.map((x) => `${x.path}:${x.reason.split(" ")[0]}`),
          ["big.css:too-large", "bin.css:binary-content", "legacy.styl:unsupported-extension"]
        );
        assert.equal(cov.files.failedCount, 0);
        assert.equal(cov.files.unjudgedCount, 2, "R14-gate-5: the two supported files left out for size or content are counted; the .styl file is not");
      } finally {
        rmSync(covDir, { recursive: true, force: true });
      }
    }
  });

  section("wave-8", () => {
    // Wave 8: Shadow DOM ::part() static linter (dsaf/shadow-part-drift + floor outline-none)
    {
      const badPart = scanUiContent(
        ":root { --color-primary: #1d4ed8; --space-3: 12px; }\nion-button::part(native) { background: #1d4ed8 !important; padding: 14px; }\nion-button::part(native):focus { outline: none; }\n",
        "part-bad.css",
        { tier: "all" }
      );
      const partDriftHits = badPart.active.filter((f) => f.ruleId === "dsaf/shadow-part-drift");
      // R14-checker-24: one for each declaration (it was one for each line).
      assert.deepEqual(partDriftHits.map((f) => f.line), [2, 2], "dsaf/shadow-part-drift: background and padding");
      assert.ok(badPart.active.some((f) => f.ruleId === "dsaf/no-outline-none-naked"), "Must catch outline: none inside ::part()");

      const cleanPart = scanUiContent(
        ":root { --color-primary: #1d4ed8; --space-3: 12px; }\nion-button::part(native) { background: var(--color-primary); padding: var(--space-3); }\n",
        "part-clean.css",
        { tier: "all" }
      );
      assert.equal(cleanPart.active.filter((f) => f.ruleId === "dsaf/shadow-part-drift").length, 0);
    }
  });

  section("a11y-static", () => {
    // R2: Static HTML & JSX A11y (all 26 rules, zero clean FPs, --json findings alias) & R3.2 scale cache hook
    {
      const badHtmlDoc = [
        "<!DOCTYPE html>",
        "<html>",
        "<head><meta charset=\"utf-8\"></head>",
        "<body>",
        "  <h1>Title</h1>",
        "  <h4>Skipped heading</h4>",
        "  <img src=\"/hero.png\">",
        "  <form>",
        "    <input type=\"email\" autocomplete=\"bad-token\">",
        "    <select><option>One</option></select>",
        "    <button type=\"submit\"></button>",
        "  </form>",
        "  <a href=\"/go\"></a>",
        "  <div role=\"super-widget\">Bad role</div>",
        "  <div role=\"checkbox\" aria-checked=\"maybe\" tabindex=\"0\">Bad aria val</div>",
        "  <div role=\"slider\" tabindex=\"0\">Missing slider value</div>",
        "  <div aria-hidden=\"true\"><button type=\"button\">Hidden focus</button></div>",
        "  <button type=\"button\"><a href=\"/in\">Nested</a></button>",
        "  <button type=\"button\" tabindex=\"5\">Pos tab</button>",
        "  <span id=\"dup\">A</span><span id=\"dup\">B</span>",
        "  <iframe src=\"about:blank\"></iframe>",
        "  <table><tr><td>A</td><td>B</td></tr><tr><td>1</td><td>2</td></tr></table>",
        "  <nav><a href=\"/1\">One</a></nav>",
        "  <nav><a href=\"/2\">Two</a></nav>",
        "</body>",
        "</html>",
      ].join("\n");
      const badHtmlRes = scanUiContent(badHtmlDoc, "defects.html", { tier: "floor" });
      const badHtmlRules = new Set(badHtmlRes.active.map((f) => f.ruleId));
      for (const expected of [
        "dsaf/a11y-html-has-lang",
        "dsaf/a11y-document-title",
        "dsaf/a11y-heading-order",
        "dsaf/a11y-image-alt",
        "dsaf/a11y-label",
        "dsaf/a11y-autocomplete-valid",
        "dsaf/a11y-select-name",
        "dsaf/a11y-button-name",
        "dsaf/a11y-link-name",
        "dsaf/a11y-aria-roles",
        "dsaf/a11y-aria-valid-attr-value",
        "dsaf/a11y-aria-required-attr",
        "dsaf/a11y-aria-hidden-focus",
        "dsaf/a11y-nested-interactive",
        "dsaf/a11y-positive-tabindex",
        "dsaf/a11y-no-duplicate-id",
        "dsaf/a11y-frame-title",
        "dsaf/a11y-table-headers",
        "dsaf/a11y-landmark-unique",
      ]) {
        assert.ok(badHtmlRules.has(expected), `R2 HTML expected ${expected}, got ${[...badHtmlRules].join(", ")}`);
      }

      const badJsxDoc = [
        "export function Defects({ onOpen }: any) {",
        "  return (",
        "    <div>",
        "      <div onClick={onOpen}>Click div</div>",
        "      <img src=\"/a.png\" />",
        "      <label>Orphan</label>",
        "      <textarea />",
        "      <button type=\"button\" tabIndex={3}>Tab</button>",
        "      <input type=\"search\" aria-label=\"Search\" autoFocus />",
        "      <div aria-labelled=\"bad\">Bad prop</div>",
        "      <span role=\"button\" onClick={onOpen}>Role btn</span>",
        "      <video src=\"/v.mp4\" controls />",
        "      <a href=\"#\">Hash</a>",
        "      <marquee>News</marquee>",
        "      <blink>Flash</blink>",
        "    </div>",
        "  );",
        "}",
      ].join("\n");
      const badJsxRes = scanUiContent(badJsxDoc, "Defects.tsx", { tier: "floor" });
      const badJsxRules = new Set(badJsxRes.active.map((f) => f.ruleId));
      for (const expected of [
        "dsaf/a11y-click-events-have-key-events",
        "dsaf/a11y-image-alt",
        "dsaf/a11y-label",
        "dsaf/a11y-positive-tabindex",
        "dsaf/a11y-no-autofocus",
        "dsaf/a11y-aria-props",
        "dsaf/a11y-interactive-supports-focus",
        "dsaf/a11y-media-has-caption",
        "dsaf/a11y-anchor-is-valid",
        "dsaf/a11y-no-distracting-elements",
      ]) {
        assert.ok(badJsxRules.has(expected), `R2 JSX expected ${expected}, got ${[...badJsxRules].join(", ")}`);
      }

      // Clean HTML, JSX, Vue, and Svelte must produce 0 Floor FPs
      const cleanHtmlDoc = [
        "<!DOCTYPE html>",
        "<html lang=\"en\">",
        "<head><meta charset=\"utf-8\"><title>Clean Page</title></head>",
        "<body>",
        "  <header><nav aria-label=\"Main\"><a href=\"#main\">Main</a></nav></header>",
        "  <main id=\"main\">",
        "    <h1>Heading</h1><h2>Sub</h2>",
        "    <img src=\"/a.png\" alt=\"Desc\"><img src=\"/dec.png\" alt=\"\">",
        "    <form>",
        "      <label for=\"em\">Email</label>",
        "      <input id=\"em\" type=\"email\" autocomplete=\"email\">",
        "      <label>Plan <select><option>Pro</option></select></label>",
        "      <button type=\"submit\">Save</button>",
        "    </form>",
        "    <video controls src=\"/v.mp4\"><track kind=\"captions\" src=\"/c.vtt\"></video>",
        "    <iframe title=\"Map\" src=\"about:blank\"></iframe>",
        "    <table><thead><tr><th>Col</th></tr></thead><tbody><tr><td>Val</td></tr></tbody></table>",
        "  </main>",
        "</body>",
        "</html>",
      ].join("\n");
      assert.equal(scanUiContent(cleanHtmlDoc, "clean.html", { tier: "floor" }).counts.floor, 0, "R2 clean HTML must have 0 Floor FPs");

      const cleanJsxDoc = [
        "const fakeStr = '<img src=\"x\"><marquee>str</marquee>';",
        "// <img src=\"x\"><div onClick={fn} />",
        "export function CardA({ altText, label, to, fieldId, children, ...props }: any) {",
        "  return (",
        "    <section {...props}>",
        "      <h2>Section starts at h2</h2>",
        "      <img src=\"/a.png\" alt={altText} />",
        "      <label htmlFor={fieldId}>Name</label>",
        "      <input id={fieldId} type=\"text\" autoComplete=\"username\" autoFocus={false} />",
        "      <button type=\"button\">{children}</button>",
        "      <a href={to}>{label}</a>",
        "      <CustomButton onClick={() => {}} />",
        "      <video autoPlay muted loop playsInline src=\"/bg.mp4\" />",
        "      <video aria-hidden=\"true\" src=\"/bg2.mp4\" />",
        "    </section>",
        "  );",
        "}",
        "export function CardB() {",
        "  return <article><h3>Separate component starts at h3</h3></article>;",
        "}",
      ].join("\n");
      const cleanJsxRes = scanUiContent(cleanJsxDoc, "Clean.tsx", { tier: "floor" });
      assert.equal(cleanJsxRes.counts.floor, 0, `R2 clean JSX must have 0 Floor FPs: ${JSON.stringify(cleanJsxRes.active)}`);

      const cleanSfc = [
        "<template>",
        "  <div>",
        "    <img src=\"/a.png\" :alt=\"altExpr\" />",
        "    <button type=\"button\" @click=\"onClick\">{{ btnLabel }}</button>",
        "    <div @click=\"onClick\" @keydown=\"onKey\" role=\"presentation\">Dismiss</div>",
        "    <video autoplay :muted=\"true\" src=\"/bg.mp4\" />",
        "  </div>",
        "</template>",
      ].join("\n");
      assert.equal(scanUiContent(cleanSfc, "Clean.vue", { tier: "floor" }).counts.floor, 0, "R2 clean Vue must have 0 Floor FPs");
      assert.equal(
        scanUiContent("<button on:click={fn}>{label}</button><video autoplay {muted} src=\"/a.mp4\" />", "Clean.svelte", { tier: "floor" }).counts.floor,
        0,
        "R2 clean Svelte must have 0 Floor FPs"
      );

      // Floor waiver rejection & evaluatedRules compatibility for dsaf/a11y-*
      const waivedA11y = scanUiContent(
        "<!-- dsaf-ignore dsaf/a11y-no-distracting-elements -- legacy demo banner -->\n<marquee>Hi</marquee>\n",
        "waived-a11y.html",
        { tier: "floor", reportUnusedIgnores: true }
      );
      assert.ok(
        waivedA11y.active.some((f) => f.ruleId === "dsaf/floor-waiver-rejected" && f.targetRuleId === "dsaf/a11y-no-distracting-elements"),
        "Floor waiver on dsaf/a11y-* must trigger dsaf/floor-waiver-rejected"
      );
      assert.equal(waivedA11y.unusedIgnores.length, 0);

      // CLI --json findings alias + R3.2 precollectedFiles/readText cache hook parity
      const r2ScaleDir = join(scratch, "r2-r3-scale");
      mkdirSync(join(r2ScaleDir, "src"), { recursive: true });
      writeFileSync(join(r2ScaleDir, "src/Bad.jsx"), badJsxDoc, "utf8");
      writeFileSync(join(r2ScaleDir, "src/Clean.jsx"), cleanJsxDoc, "utf8");
      const cliJson = spawnSync(process.execPath, [fileURLToPath(HOOK_MODULE_URL), "check", join(r2ScaleDir, "src/Bad.jsx"), "--json"], { encoding: "utf8" });
      assert.equal(cliJson.status, 1);
      const parsedCliJson = JSON.parse(cliJson.stdout);
      assert.ok(Array.isArray(parsedCliJson.findings), "CLI --json must emit findings array");
      assert.deepEqual(parsedCliJson.findings, parsedCliJson.active, "CLI --json findings must alias active");

      const baseTargetRes = checkTarget(r2ScaleDir, { tier: "all" });
      const readCalls = new Map();
      const precollected = [
        { full: join(r2ScaleDir, "src/Bad.jsx"), abs: join(r2ScaleDir, "src/Bad.jsx"), rel: "src/Bad.jsx", ext: ".jsx", isSym: false },
        { full: join(r2ScaleDir, "src/Clean.jsx"), abs: join(r2ScaleDir, "src/Clean.jsx"), rel: "src/Clean.jsx", ext: ".jsx", isSym: false },
      ];
      const cachedTargetRes = checkTarget(r2ScaleDir, {
        tier: "all",
        precollectedFiles: precollected,
        readText: (p) => {
          readCalls.set(p, (readCalls.get(p) || 0) + 1);
          return readFileSync(p, "utf8");
        },
      });
      assert.deepEqual(cachedTargetRes, baseTargetRes, "R3.2 precollectedFiles/readText checkTarget must match baseline exactly");
      assert.equal(readCalls.size, 2, "R3.2 readText cache hook must be invoked once per UI file");
    }
  });

  section("central-waivers", () => {
    {
      // D5: central .dsaf/waivers.json through the CLI — honoured, expiry fails with the owner, Floor needs policy, bad file exits 2.
      const d5Dir = join(scratch, "d5-waivers");
      mkdirSync(join(d5Dir, ".dsaf"), { recursive: true });
      mkdirSync(join(d5Dir, "src"), { recursive: true });
      writeFileSync(join(d5Dir, "src", "a.css"), ".a { color: red !important; }\n.b { transition: all 0.2s; }\n");
      const d5Reflex = { rule: "dsaf/important-override", files: "src/**", reason: "Third-party widget cascade needs the override", owner: "web-platform", ticket: "WEB-42", expires: "2026-07-01" };
      const d5Floor = { rule: "dsaf/no-transition-all", files: ["src/a.css"], reason: "Vendor animation shim pending replacement", owner: "web-platform", approvedBy: "a11y-lead", expires: "2026-12-31" };
      const d5Cli = (waivers, config) => {
        writeFileSync(join(d5Dir, ".dsaf", "waivers.json"), JSON.stringify({ waivers }));
        if (config) writeFileSync(join(d5Dir, "dsaf.config.json"), JSON.stringify(config));
        else rmSync(join(d5Dir, "dsaf.config.json"), { force: true });
        const r = spawnSync(process.execPath, [fileURLToPath(HOOK_MODULE_URL), "check", d5Dir, "--tier", "all", "--profile", "strict", "--json"], {
          encoding: "utf8",
          env: { ...process.env, DSAF_TEST_TODAY: "2026-06-15" },
        });
        return { status: r.status, stderr: r.stderr, out: r.status === 2 ? null : JSON.parse(r.stdout) };
      };
      const d5Good = d5Cli([d5Reflex, d5Floor], { allowFloorWaivers: true });
      assert.equal(d5Good.status, 0, `D5: valid, in-date waivers pass: ${JSON.stringify(d5Good.out?.active)}`);
      assert.deepEqual(d5Good.out.waivers, { waived: 2, expired: 0, expiringSoon: 1 });
      assert.deepEqual(
        d5Good.out.waived.map((w) => [w.ruleId, w.owner, w.expires, w.ticket || null]).sort(),
        [["dsaf/important-override", "web-platform", "2026-07-01", "WEB-42"], ["dsaf/no-transition-all", "web-platform", "2026-12-31", null]]
      );
      const d5NoPolicy = d5Cli([d5Reflex, d5Floor], null);
      assert.equal(d5NoPolicy.status, 1, "D5: a Floor exception needs allowFloorWaivers in the policy file");
      assert.deepEqual(d5NoPolicy.out.active.map((f) => f.ruleId).sort(), ["dsaf/floor-waiver-rejected", "dsaf/no-transition-all"]);
      const d5Old = d5Cli([{ ...d5Reflex, expires: "2026-06-01" }, d5Floor], { allowFloorWaivers: true });
      assert.equal(d5Old.status, 1, "D5: an expired waiver fails the gate");
      assert.match(d5Old.out.active.find((f) => f.ruleId === "dsaf/waiver-expired").message, /expired on 2026-06-01 \(owner web-platform, ticket WEB-42\)/);
      assert.ok(d5Old.out.active.some((f) => f.ruleId === "dsaf/important-override"), "D5: the finding behind an expired waiver is active again");
      assert.deepEqual(d5Old.out.waivers, { waived: 1, expired: 1, expiringSoon: 0 });
      const d5Bad = d5Cli([{ ...d5Reflex, ruleId: "dsaf/important-override" }], null);
      assert.equal(d5Bad.status, 2, "D5: an invalid waiver file is a config error");
      assert.match(d5Bad.stderr, /waivers\[0\] \(dsaf\/important-override\): unknown key "ruleId"/);
    }
  });

  section("jobs", () => {
    // C5: --jobs N gives the sequential result finding for finding, per-file guards included. C8: in-process dispatch.
    {
      const c5Dir = mkdtempSync(join(tmpdir(), "dsaf-jobs-"));
      try {
        for (let i = 0; i < 12; i++) {
          mkdirSync(join(c5Dir, `pkg${i % 3}`), { recursive: true });
          writeFileSync(join(c5Dir, `pkg${i % 3}`, `c${i}.css`), `.a${i} { transition: all 0.3s; color: #ff00${String(10 + i)}; }\n.b${i}:focus { outline: none; }\n`);
          writeFileSync(join(c5Dir, `pkg${i % 3}`, `v${i}.tsx`), `export const V${i} = () => <img src="x.png" className="p-[13px]" />;\n`);
        }
        writeFileSync(join(c5Dir, "bin.css"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1, 2, 3]));
        writeFileSync(join(c5Dir, "slow.css"), ".s { color: red; }\n".repeat(2500));
        writeFileSync(join(c5Dir, "big.css"), ".b { color: red; }\n".repeat(6000));
        const c5Opts = { tier: "all", reportUnusedIgnores: true, maxFileBytes: 100_000, fileTimeoutMs: 1 };
        const c5Seq = checkTarget(c5Dir, c5Opts);
        const c5Par = checkTarget(c5Dir, { ...c5Opts, jobs: 4 });
        assert.ok(c5Seq.active.length >= 36, `C5 fixture must produce findings, got ${c5Seq.active.length}`);
        assert.deepEqual(c5Par, c5Seq, "C5: jobs=4 must equal jobs=1 finding for finding, in the same order");
        assert.deepEqual(checkTarget(c5Dir, { ...c5Opts, jobs: 2, endWorkerForTest: true }), c5Seq, "C5: lost worker threads fall back to the sequential scan");
        // `auto` is sized by the file count (worker-pool.mjs autoJobs): this 27-file fixture runs sequentially, same result.
        assert.deepEqual(checkTarget(c5Dir, { ...c5Opts, jobs: "auto" }), c5Seq, "C5: jobs 'auto' must equal jobs=1");
        // R14-gate-5 (was: slow.css listed under skipped): a file that runs past the time budget is a failed file.
        assert.deepEqual(
          [...c5Par.files.skipped, ...c5Par.files.failed].map((x) => `${x.path}:${x.reason.split(" ")[0]}`),
          ["big.css:too-large", "bin.css:binary-content", "slow.css:timeout"],
          "C5: size cap, binary check and time budget apply inside workers"
        );
        assert.deepEqual(c5Par.files.failed, [{ path: "slow.css", reason: "timeout (> 1 ms)" }], "R14-gate-5: the analyser giving up on a file makes the run incomplete");
        assert.equal(c5Par.passed, false);
        const c5Self = fileURLToPath(HOOK_MODULE_URL);
        const c5Cli = (...extra) => spawnSync(process.execPath, [c5Self, "check", c5Dir, "--tier", "all", "--profile", "strict", "--json", ...extra], { encoding: "utf8" });
        const c5One = c5Cli();
        assert.equal(c5Cli("--jobs", "3").stdout, c5One.stdout, "C5: CLI output is byte-identical with --jobs");
        assert.equal(c5Cli("--jobs", "auto").stdout, c5One.stdout);
        assert.equal(c5Cli("--jobs", "0").status, 2);
        // C6: a cache-hit run prints the cold run byte for byte; an edited file is rescanned; --changed scans only changed + untracked files.
        const c6Cache = mkdtempSync(join(tmpdir(), "dsaf-cache-"));
        try {
          const c6Cold = c5Cli("--cache-dir", c6Cache);
          assert.equal(c6Cold.stdout, c5One.stdout, "C6: a cold cache run equals a run without cache");
          const c6Entries = readdirSync(c6Cache, { recursive: true }).filter((n) => /^[0-9a-f]{2}[\\/][0-9a-f]{64}$/.test(String(n)));
          assert.equal(c6Entries.length, 26, "C6: one cache entry per analysed file (bin.css is skipped, so not cached)");
          for (const n of c6Entries) writeFileSync(join(c6Cache, String(n)), JSON.stringify({ active: [], waived: [], unusedIgnores: [] }));
          assert.equal(JSON.parse(c5Cli("--cache-dir", c6Cache).stdout).active.length, 0, "C6: the second run is served from the cache");
          // Security: entry names are keyed by a secret the checkout cannot know, so entries that came with it are never hit.
          const c6OtherKey = spawnSync(process.execPath, [c5Self, "check", c5Dir, "--tier", "all", "--profile", "strict", "--json", "--cache-dir", c6Cache], {
            encoding: "utf8",
            env: { ...process.env, DSAF_CACHE_KEY: "another-host-key" },
          });
          assert.equal(c6OtherKey.stdout, c5One.stdout, "cache entries written under another key must not change the result");
          // Security: an entry that does not have the shape this tool writes is rescanned.
          for (const n of c6Entries) writeFileSync(join(c6Cache, String(n)), JSON.stringify({ active: [{ tier: 1 }], waived: [], unusedIgnores: [] }));
          assert.equal(c5Cli("--cache-dir", c6Cache).stdout, c5One.stdout, "a malformed cache entry must be ignored");
          // Security: a cache directory or bucket that is a symlink is never written through.
          const c6Outside = mkdtempSync(join(tmpdir(), "dsaf-cache-outside-"));
          try {
            mkdirSync(join(c5Dir, ".dsaf"));
            if (trySymlink(c6Outside, join(c5Dir, ".dsaf", "cache"), "dir")) {
              assert.equal(c5Cli("--cache-dir", join(c5Dir, ".dsaf", "cache")).status, 2, "a symlinked cache directory inside the target must be refused");
              assert.deepEqual(readdirSync(c6Outside), [], "nothing may be written through a symlinked cache directory");
              rmSync(c6Cache, { recursive: true, force: true });
              mkdirSync(c6Cache);
              for (let b = 0; b < 256; b++) trySymlink(c6Outside, join(c6Cache, b.toString(16).padStart(2, "0")), "dir");
              assert.equal(c5Cli("--cache-dir", c6Cache).stdout, c5One.stdout);
              assert.deepEqual(readdirSync(c6Outside), [], "nothing may be written through a symlinked cache bucket");
            }
          } finally {
            rmSync(join(c5Dir, ".dsaf"), { recursive: true, force: true });
            rmSync(c6Outside, { recursive: true, force: true });
          }
          // Security: file names with control characters are printed escaped in text mode.
          const c6Ctl = mkdtempSync(join(tmpdir(), "dsaf-hook-ctl-"));
          try {
            let c6CtlMade = true;
            try {
              writeFileSync(join(c6Ctl, `x\n::warning file=README.md::T\n${String.fromCharCode(27)}[2Jy.css`), ".a { transition: all 200ms; }\n");
              writeFileSync(join(c6Ctl, "p\n::notice::N\nq.css"), ".b { color: red; }\n".repeat(20));
            } catch {
              c6CtlMade = false; // file system refuses control characters in names (Windows)
            }
            if (c6CtlMade) {
              const c6CtlRun = spawnSync(process.execPath, [c5Self, "check", c6Ctl, "--tier", "all", "--profile", "strict", "--max-file-size", "100"], { encoding: "utf8" });
              assert.match(c6CtlRun.stdout, /::warning file=README\.md::T/, `control-character fixture must be reported: ${c6CtlRun.stdout}${c6CtlRun.stderr}`);
              assert.match(c6CtlRun.stdout, /\[NOT ANALYSED\] p\\x0a::notice::N/);
              assert.doesNotMatch(c6CtlRun.stdout, /^::|[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/m, "hook check text output must escape control characters");
            }
          } finally {
            rmSync(c6Ctl, { recursive: true, force: true });
          }
          rmSync(c6Cache, { recursive: true, force: true });
          c5Cli("--cache-dir", c6Cache);
          assert.equal(c5Cli("--cache-dir", c6Cache, "--jobs", "3").stdout, c5One.stdout, "C6: a cache-hit run equals the cold run byte for byte");
          const c6Git = (...a) => spawnSync("git", ["-C", c5Dir, "-c", "user.name=DSAF Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" });
          c6Git("init", "-q");
          c6Git("add", "-A");
          assert.equal(c6Git("commit", "-q", "-m", "init").status, 0);
          writeFileSync(join(c5Dir, "pkg1", "c1.css"), ".changed { transition: all 0.3s; }\n");
          writeFileSync(join(c5Dir, "pkg2", "new.css"), ".untracked:focus { outline: none; }\n");
          const c6Full = JSON.parse(c5Cli("--cache-dir", c6Cache).stdout);
          const c6Changed = JSON.parse(c5Cli("--changed", "HEAD").stdout);
          assert.deepEqual(c6Changed.changed, { ref: "HEAD", files: 2 });
          assert.deepEqual(
            c6Changed.active,
            c6Full.active.filter((f) => f.file === "pkg1/c1.css" || f.file === "pkg2/new.css"),
            "C6: --changed gives the full run's findings for the changed files (the edited file missed the cache)"
          );
          assert.ok(c6Changed.active.some((f) => f.file === "pkg1/c1.css") && c6Changed.active.some((f) => f.file === "pkg2/new.css"));
          assert.equal(c5Cli("--changed", "no-such-ref").status, 2);
          assert.equal(c5Cli("--changed", "--output=x").status, 2);
          assert.equal(c5Cli("--changed", "HEAD -p").status, 2);
          {
            // Issue 8: --changed and --changed-lines on repositories whose own config would run commands.
            const fx = buildHostileGitFixtures(join(scratch, "hostile-git"));
            if (fx) {
              const hk = (dir, ...a) => spawnSync(process.execPath, [c5Self, "check", dir, "--json", ...a], { encoding: "utf8" });
              for (const flags of [["--changed", "main"], ["--changed-lines", "main"]]) assert.notEqual(hk(fx.normal, ...flags).status, 2);
              hk(fx.superproject, "--changed", "HEAD");
              for (const dir of [fx.bareSelf, join(fx.embeddedBare, "refs")]) assert.equal(hk(dir, "--changed", "HEAD").status, 2);
              assert.deepEqual(fx.markers(), [], `dsaf hook check runs no repository setting: ${fx.markers()}`);
            }
          }

          // --changed-lines: same findings as the full run, each with a scope; only the changed ones gate.
          const c7Key = (f) => `${f.ruleId}|${f.file}|${f.line}`;
          const c7Run = c5Cli("--changed-lines", "HEAD");
          const c7 = JSON.parse(c7Run.stdout);
          assert.deepEqual(c7.active.map(c7Key), c6Full.active.map(c7Key), "--changed-lines lists every finding of the full run");
          assert.ok(!("changedLines" in c6Full) && c6Full.active.every((f) => !("scope" in f)), "no scope or changedLines without the flag");
          const c7IsChangedFile = (f) => f.file === "pkg1/c1.css" || f.file === "pkg2/new.css";
          assert.deepEqual(c7.active.filter((f) => f.scope === "changed").map(c7Key), c7.active.filter(c7IsChangedFile).map(c7Key));
          assert.ok(c7.active.filter((f) => !c7IsChangedFile(f)).every((f) => f.scope === "pre-existing" || f.scope === "project"));
          assert.equal(c7.changedLines.baseRef, "HEAD");
          assert.equal(c7.changedLines.changedCount, c7.active.filter(c7IsChangedFile).length);
          assert.ok(c7.changedLines.changedCount > 0 && c7.changedLines.preExistingCount > 0);
          assert.equal(c7Run.status, 1, "findings on changed lines fail the gate");
          // --changed + --changed-lines: only changed files are scanned, and all of their findings are on changed lines here.
          const c7Both = JSON.parse(c5Cli("--changed", "HEAD", "--changed-lines", "HEAD").stdout);
          assert.deepEqual(c7Both.changed, { ref: "HEAD", files: 2 });
          assert.equal(c7Both.changedLines.preExistingCount, 0);
          assert.deepEqual(c7Both.active.map(c7Key), c6Changed.active.map(c7Key));
          for (const bad of [["no-such-ref", /unknown git ref/], ["--output=x", /ambiguous|requires a value/], ["HEAD -p", /Invalid --changed-lines ref/]]) {
            const r = c5Cli("--changed-lines", bad[0]);
            assert.equal(r.status, 2, `--changed-lines ${bad[0]} exits 2`);
            assert.match(r.stderr + r.stdout, bad[1]);
            assert.doesNotMatch(r.stdout, /dsaf-hook\/1/, "a bad --changed-lines ref fails before scanning");
          }
          const c7Repo = mkdtempSync(join(tmpdir(), "dsaf-hook-changed-lines-"));
          try {
            const c7Git = (...a) => spawnSync("git", ["-C", c7Repo, "-c", "user.name=DSAF Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" });
            c7Git("init", "-q");
            writeFileSync(join(c7Repo, "a.css"), ".old:focus { outline: none; }\n");
            c7Git("add", "-A");
            assert.equal(c7Git("commit", "-q", "-m", "init").status, 0);
            const c7Cli = (...extra) => spawnSync(process.execPath, [c5Self, "check", c7Repo, "--changed-lines", "HEAD", ...extra], { encoding: "utf8" });
            writeFileSync(join(c7Repo, "a.css"), ".old:focus { outline: none; }\n.new { color: inherit; }\n");
            const c7Clean = c7Cli();
            assert.equal(c7Clean.status, 0, `a clean change passes although the file has a pre-existing Floor finding: ${c7Clean.stdout}${c7Clean.stderr}`);
            assert.match(c7Clean.stdout, /^DSAF_HOOK_CHANGED_LINES: base=HEAD files=1 changed=0 project=0 preExisting=1 /m);
            assert.match(c7Clean.stdout, /a\.css:1 .*\(pre-existing\)$/m);
            assert.match(c7Clean.stdout, /^DSAF_HOOK_PASSED$/m);
            const c7Dense = c7Cli("--format", "dense");
            assert.equal(c7Dense.status, 0);
            assert.match(c7Dense.stdout, /^CHANGED_LINES\|base=HEAD\|files=1\|changed=0\|project=0\|preExisting=1\|preExistingFloor=1$/m);
            assert.match(c7Dense.stdout, /\|a\.css:1\|scope=pre-existing\|/);
            const c7SarifPath = join(c7Repo, "out.sarif");
            assert.equal(c7Cli("--sarif", c7SarifPath).status, 0);
            const c7Sarif = JSON.parse(readFileSync(c7SarifPath, "utf8"));
            rmSync(c7SarifPath);
            assert.deepEqual(c7Sarif.runs[0].results.map((r) => `${r.baselineState}:${r.properties?.scope}`), ["unchanged:pre-existing"]);
            assert.equal(c7Cli("--fail-on", "floor").status, 0, "--fail-on counts only gating findings");
            writeFileSync(join(c7Repo, "a.css"), ".old:focus { outline: none; }\n.new:focus { outline: none; }\n");
            const c7Dirty = JSON.parse(c7Cli("--json").stdout);
            assert.equal(c7Dirty.passed, false);
            assert.deepEqual(c7Dirty.active.map((f) => `${f.line}:${f.scope}`), ["1:pre-existing", "2:changed"]);
            assert.equal(c7Cli().status, 1);
            assert.equal(c7Cli(join(c7Repo, "a.css")).status, 2, "an extra positional is still rejected");
            const c7File = spawnSync(process.execPath, [c5Self, "check", join(c7Repo, "a.css"), "--changed-lines", "HEAD", "--json"], { encoding: "utf8" });
            assert.equal(c7File.status, 1, "a file target classifies against its directory");
            assert.deepEqual(JSON.parse(c7File.stdout).active.map((f) => f.scope), ["pre-existing", "changed"]);
            // A diff that breaks a multi-line element gates although the finding's own line did not change:
            // the alt line deleted from <img>, the aria-label line replaced inside <button>.
            const c7Page = (attrs) => ["export const Page = () => (", "  <main>", "    <img", '      src="a.png"', ...attrs.img, "    />", "    <button", ...attrs.button, "    >", "      <svg />", "    </button>", "  </main>", ");", ""].join("\n");
            writeFileSync(join(c7Repo, "Page.tsx"), c7Page({ img: ['      alt="A chart"'], button: ['      aria-label="Close"'] }));
            c7Git("add", "-A");
            assert.equal(c7Git("commit", "-q", "-m", "page").status, 0);
            writeFileSync(join(c7Repo, "Page.tsx"), c7Page({ img: [], button: ['      data-x="1"'] }));
            const c7Multi = c7Cli("--json");
            const c7MultiJson = JSON.parse(c7Multi.stdout);
            assert.deepEqual(
              c7MultiJson.active.filter((f) => f.file === "Page.tsx").map((f) => `${f.ruleId}:${f.scope}`),
              ["dsaf/a11y-image-alt:changed", "dsaf/a11y-button-name:changed"],
              "an edit inside a multi-line tag gates the tag's finding"
            );
            assert.equal(c7Multi.status, 1);
            const c7Stdin = spawnSync(process.execPath, [c5Self, "stdin", "--changed-lines", "HEAD"], { encoding: "utf8", input: "{}" });
            assert.equal(c7Stdin.status, 2, "stdin mode does not take --changed-lines");
          } finally {
            rmSync(c7Repo, { recursive: true, force: true });
          }
          const c7NoGit = mkdtempSync(join(tmpdir(), "dsaf-hook-nogit-"));
          try {
            writeFileSync(join(c7NoGit, "a.css"), ".x:focus { outline: none; }\n");
            const r = spawnSync(process.execPath, [c5Self, "check", c7NoGit, "--changed-lines", "HEAD"], { encoding: "utf8", env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(c7NoGit) } });
            assert.equal(r.status, 2);
            assert.match(r.stderr, /not inside a git work tree/);
          } finally {
            rmSync(c7NoGit, { recursive: true, force: true });
          }

          const c6Sentinel = join(c5Dir, "evil-hook-git.sentinel");
          const c6Sh = join(c5Dir, "evil-hook-git.sh");
          const c6SentinelGit = c6Sentinel.replace(/\\/g, "/");
          const c6ShGit = c6Sh.replace(/\\/g, "/");
          writeFileSync(c6Sh, `#!/bin/sh\necho PWNED > "${c6SentinelGit}"\ncat "$1"\n`, { mode: 0o755 });
          const c5CfgPath = join(c5Dir, ".git/config");
          const prevC5Cfg = readFileSync(c5CfgPath, "utf8");
          writeFileSync(
            c5CfgPath,
            `${prevC5Cfg}\n[core]\n\tfsmonitor = "${c6ShGit}"\n[diff "x"]\n\ttextconv = "${c6ShGit}"\n`,
            "utf8"
          );
          writeFileSync(join(c5Dir, ".gitattributes"), "*.css diff=x\n", "utf8");
          const c6Iso = JSON.parse(c5Cli("--changed", "HEAD").stdout);
          assert.deepEqual(c6Iso.changed, { ref: "HEAD", files: 2 });
          assert.equal(existsSync(c6Sentinel), false, "gitChangedFiles must not execute core.fsmonitor or diff.x.textconv");
          assert.equal(JSON.parse(c5Cli("--changed-lines", "HEAD").stdout).changedLines.baseRef, "HEAD");
          assert.equal(existsSync(c6Sentinel), false, "gitChangedLines must not execute core.fsmonitor or diff.x.textconv");
        } finally {
          rmSync(c6Cache, { recursive: true, force: true });
        }
        const c8Bin = join(dirname(c5Self), "..", "..", "bin", "dsaf.mjs");
        if (existsSync(c8Bin)) {
          const c8File = join(c5Dir, "pkg0", "c0.css");
          const c8Env = { ...process.env, DSAF_NO_UPDATE_CHECK: "1" };
          const c8Direct = spawnSync(process.execPath, [c5Self, "check", c8File, "--json"], { encoding: "utf8", env: c8Env });
          const c8Wrapped = spawnSync(process.execPath, [c8Bin, "hook", "check", c8File, "--json"], { encoding: "utf8", env: c8Env });
          assert.equal(c8Wrapped.stdout, c8Direct.stdout, "C8: `dsaf hook check <file>` runs in-process with the same output");
          assert.equal(c8Wrapped.status, c8Direct.status);
          assert.equal(c8Direct.status, 1);
          assert.equal(spawnSync(process.execPath, [c8Bin, "hook", "check", join(c5Dir, "missing.css")], { encoding: "utf8", env: c8Env }).status, 2);
        }
      } finally {
        rmSync(c5Dir, { recursive: true, force: true });
      }
    }
  });

  section("static-values", () => {
    // B7(b): bounded static following of attribute values (same-file const, one-hop named import, unknown tally)
    {
      const b7Dir = mkdtempSync(join(tmpdir(), "dsaf-hook-b7-"));
      try {
        writeFileSync(join(b7Dir, "labels.ts"), 'export const EMPTY = "";\nexport const labels = { close: "Close", none: "", fn: () => "x" } as const;\nexport let MUTABLE = "";\n');
        writeFileSync(join(b7Dir, "barrel.ts"), 'export { EMPTY as BLANK } from "./labels";\nexport { BLANK2 } from "./barrel2";\n');
        writeFileSync(join(b7Dir, "barrel2.ts"), 'export { EMPTY as BLANK2 } from "./labels";\n');
        const b7Src = [
          'import { EMPTY, labels, MUTABLE } from "./labels";',
          'import { BLANK, BLANK2 } from "./barrel.js";',
          'const LOCAL = "";',
          'const PRES = "presentation";',
          'const HIDDEN = "hidden";',
          'const BAD = "buton";',
          'const shadowed = "";',
          'export function A(props) {',
          '  return (',
          '    <div>',
          '      <button aria-label={LOCAL}></button>',
          '      <button aria-label={EMPTY}></button>',
          '      <button aria-label={BLANK}></button>',
          '      <button aria-label={labels.none}></button>',
          '      <button aria-label={labels.close}></button>',
          '      <button aria-label={labels.fn}></button>',
          '      <button aria-label={BLANK2}></button>',
          '      <button aria-label={MUTABLE}></button>',
          '      <button aria-label={props.label}></button>',
          '      <img src="a.png" role={PRES} />',
          '      <img src="a.png" role={props.role} />',
          '      <input type={HIDDEN} />',
          '      <input type={props.type} />',
          '      <span role={BAD}>x</span>',
          '      {[1].map((shadowed) => <button aria-label={shadowed}></button>)}',
          '    </div>',
          '  );',
          '}',
          '',
        ].join("\n");
        writeFileSync(join(b7Dir, "a.tsx"), b7Src);
        const b7Res = checkFile(join(b7Dir, "a.tsx"), { tier: "all", dsCss: false });
        assert.deepEqual(
          b7Res.active.map((f) => `${f.line} ${f.ruleId}`),
          ["11 dsaf/a11y-button-name", "12 dsaf/a11y-button-name", "13 dsaf/a11y-button-name", "14 dsaf/a11y-button-name", "24 dsaf/a11y-aria-roles"],
          "B7(b): empty const / imported const / one re-export / object member are judged; fn member, two re-exports, let, props, shadowed name are not"
        );
        assert.deepEqual(b7Res.unknownValues, { "dsaf/a11y-button-name": 5, "dsaf/a11y-aria-roles": 1, "dsaf/a11y-label": 1 });
        assert.equal(b7Res.followedImports, true, "B7(b): a result that read another module is flagged (kept out of --cache)");
        const b7Dir2 = checkTarget(b7Dir, { tier: "all", dsCss: false });
        assert.deepEqual(b7Dir2.unknownValues, { count: 7, byRule: { "dsaf/a11y-aria-roles": 1, "dsaf/a11y-button-name": 5, "dsaf/a11y-label": 1 } });
        // No file context (stdin hook, scanUiContent): imports are unknown, same-file constants still resolve.
        const b7NoDir = scanUiContent(b7Src, "a.tsx", { tier: "all" });
        assert.deepEqual(b7NoDir.active.map((f) => f.line), [11, 24]);
        assert.equal(checkTarget(b7Dir, { tier: "all", dsCss: false, cacheDir: join(b7Dir, ".cache") }).counts.floor, b7Dir2.counts.floor);
        writeFileSync(join(b7Dir, "labels.ts"), 'export const EMPTY = "Close";\nexport const labels = { close: "Close", none: "None" };\n');
        assert.equal(
          checkTarget(b7Dir, { tier: "all", dsCss: false, cacheDir: join(b7Dir, ".cache") }).active.filter((f) => f.ruleId === "dsaf/a11y-button-name").length,
          1,
          "B7(b): --cache does not serve a result that depended on a module that has changed"
        );
        assert.match(formatUnknownValues(b7Dir2.unknownValues), /^7 attribute value\(s\).*a11y-button-name 5/);
      } finally {
        rmSync(b7Dir, { recursive: true, force: true });
      }
    }

      // Round 1 audit regressions: deep CSS calc/selector chains & profile/config tier ignore in checkTarget
      {
        const deepCalc = `${"calc(".repeat(400)}0px${")".repeat(400)}`;
        assert.equal(evalConstCssLengthExpr(deepCalc), null, "Deep CSS calc() recursion must cap cleanly at depth limit");
        const deepParens = `${"(".repeat(400)}2px${")".repeat(400)}`;
        assert.equal(evalConstCssLengthExpr(deepParens), null, "Deep CSS parens recursion must cap cleanly at depth limit");
        const deepChainCss = Array.from({ length: 120 }, (_, i) => `.c${i}`).join(" ") + " button:focus { outline: none; }\n.b:focus-visible { outline: 2px solid #000; }\n";
        assert.doesNotThrow(() => scanUiContent(deepChainCss, "deep-chain.css", { tier: "all" }));

        const profDir = join(scratch, "r1-hook-profile");
        mkdirSync(profDir, { recursive: true });
        writeFileSync(
          join(profDir, "App.tsx"),
          `// dsaf-ignore dsaf/a11y-image-alt -- lowered by team config to warning\nexport const App = () => <main><img src="a.png" /></main>;\n`
        );
        const profCfg = { hash: "r1prof", rules: { "dsaf/a11y-image-alt": "warn" }, ignores: [], locked: [] };
        const loweredRes = checkTarget(profDir, { tier: "all", config: profCfg, profile: "wcag22-aa" });
        assert.equal(loweredRes.counts.floor, 0, "Inline ignore on rule lowered to warn via config must be accepted");
        assert.equal(loweredRes.waived.length, 1);

        // Round 2 regressions: checkTarget honors config.profile/ruleSet, --fail-on exits 3 on incomplete coverage with passed=false,
        // runHookStdin honors dsaf.config.json ignores/profile
        const r2CfgRepo = join(scratch, "r2-hook-cfg");
        mkdirSync(join(r2CfgRepo, "src"), { recursive: true });
        mkdirSync(join(r2CfgRepo, "ignored"), { recursive: true });
        writeFileSync(
          join(r2CfgRepo, "dsaf.config.json"),
          JSON.stringify({ profile: "wcag22-aa", ruleSet: "2026.11", ignores: ["ignored/**"] })
        );
        writeFileSync(join(r2CfgRepo, "src/app.css"), ".a { transition: all 0.2s ease; }\n");
        writeFileSync(join(r2CfgRepo, "ignored/skip.css"), ".b:focus { outline: none; }\n");
        const cfgObj = loadConfig(r2CfgRepo);
        assert.equal(checkTarget(r2CfgRepo, { config: cfgObj }).passed, true, "checkTarget must inherit config.profile and config.ruleSet");
        const stdinIgnored = runHookStdin(JSON.stringify({ tool_input: { file_path: join(r2CfgRepo, "ignored/skip.css") }, cwd: r2CfgRepo }));
        assert.deepEqual(stdinIgnored, {}, "runHookStdin must respect dsaf.config.json ignores");
        const stdinDemoted = runHookStdin(
          JSON.stringify({ hook_event_name: "PreToolUse", tool_input: { file_path: join(r2CfgRepo, "src/app.css"), content: ".a { transition: all 0.2s ease; }\n".repeat(2) }, cwd: r2CfgRepo }),
          { tier: "floor" }
        );
        assert.deepEqual(stdinDemoted, {}, "runHookStdin must apply config.profile & config.ruleSet before Floor blocking");

        if (process.platform !== "win32" && (typeof process.getuid !== "function" || process.getuid() !== 0)) {
          const unreadHookDir = join(scratch, "r2-hook-unread");
          mkdirSync(unreadHookDir, { recursive: true });
          const unreadCss = join(unreadHookDir, "bad.css");
          writeFileSync(unreadCss, ".a { color: var(--ink); }\n");
          chmodSync(unreadCss, 0o000);
          try {
            const failOnExit3 = spawnSync(process.execPath, [fileURLToPath(HOOK_MODULE_URL), "check", unreadHookDir, "--fail-on", "floor", "--json"], { encoding: "utf8" });
            assert.equal(failOnExit3.status, 3);
            assert.equal(JSON.parse(failOnExit3.stdout).passed, false, "--fail-on exiting 3 on incomplete coverage must report passed=false");

            // Round 3: --fail-on-unused-ignores gate failure must win over exit 3 (incomplete coverage)
            const unusedHookCss = join(unreadHookDir, "unused.css");
            writeFileSync(unusedHookCss, "/* dsaf-ignore dsaf/no-transition-all -- stale ignore in hook dir */\n.ok { color: var(--ink); }\n");
            const unusedAndUnread = spawnSync(process.execPath, [fileURLToPath(HOOK_MODULE_URL), "check", unreadHookDir, "--fail-on-unused-ignores", "--json"], { encoding: "utf8" });
            assert.equal(unusedAndUnread.status, 1, "gate failure (--fail-on-unused-ignores) must take precedence over exit 3");
            assert.equal(JSON.parse(unusedAndUnread.stdout).passed, false);
          } finally {
            chmodSync(unreadCss, 0o644);
          }
        }

        // Round 3: Reflex rule promoted to Floor via config.rules catches both checkTarget and runHookStdin (PostToolUse/PreToolUse)
        const promoDir = join(scratch, "r3-promo-dir");
        mkdirSync(promoDir, { recursive: true });
        writeFileSync(join(promoDir, "dsaf.config.json"), JSON.stringify({ rules: { "dsaf/disabled-cursor": "error" } }));
        writeFileSync(join(promoDir, "btn.css"), "button:disabled { cursor: pointer; }\n");
        const promoCfg = loadConfig(promoDir);
        const promoRes = checkTarget(promoDir, { config: promoCfg, tier: "floor" });
        assert.equal(promoRes.passed, false, "checkTarget(tier=floor) must catch Reflex rule promoted to error");
        assert.equal(promoRes.counts.floor, 1);
        const stdinPromo = runHookStdin(
          JSON.stringify({ hook_event_name: "PreToolUse", tool_input: { file_path: join(promoDir, "btn.css"), content: "button:disabled { cursor: pointer; }\n".repeat(2) }, cwd: promoDir }),
          { tier: "floor" }
        );
        assert.equal(stdinPromo.hookSpecificOutput?.permissionDecision, "deny", "runHookStdin must deny PreToolUse for Reflex rule promoted to Floor");
        assert.match(stdinPromo.hookSpecificOutput?.permissionDecisionReason || "", /dsaf\/disabled-cursor/);

        // Round 3: CLI hook stdin forwards --profile / --config and honors locked profile
        writeFileSync(join(promoDir, "locked.config.json"), JSON.stringify({ profile: "wcag22-aa", locked: ["profile"] }));
        const stdinLockedCli = spawnSync(
          process.execPath,
          [fileURLToPath(HOOK_MODULE_URL), "stdin", "--profile", "strict", "--config", join(promoDir, "locked.config.json")],
          { input: JSON.stringify({ tool_input: { file_path: join(promoDir, "btn.css") }, cwd: promoDir }), encoding: "utf8" }
        );
        assert.equal(stdinLockedCli.status, 2, "hook stdin --profile conflicting with locked config must exit 2");

        // Round 4: profile-demoted Floor->Reflex rules surface under --tier reflex and stay excluded from --tier floor; ReDoS inputs stay fast
        const r4Dir = join(scratch, "r4-profile-tier");
        mkdirSync(r4Dir, { recursive: true });
        writeFileSync(join(r4Dir, "a.css"), ".btn { transition: all 0.2s ease; }\n");
        const cleanEnv = { ...process.env, DSAF_PROFILE: "" };
        const r4ReflexRes = spawnSync(process.execPath, [fileURLToPath(HOOK_MODULE_URL), "check", r4Dir, "--tier", "reflex", "--json"], { encoding: "utf8", env: cleanEnv });
        assert.equal(r4ReflexRes.status, 1, "wcag22-aa --tier reflex must fail on demoted Floor->Reflex rule");
        const r4ReflexJson = JSON.parse(r4ReflexRes.stdout);
        assert.equal(r4ReflexJson.counts.reflex, 1);
        assert.equal(r4ReflexJson.active[0].ruleId, "dsaf/no-transition-all");
        const r4FloorRes = spawnSync(process.execPath, [fileURLToPath(HOOK_MODULE_URL), "check", r4Dir, "--tier", "floor", "--json"], { encoding: "utf8", env: cleanEnv });
        assert.equal(r4FloorRes.status, 0, "wcag22-aa --tier floor must pass when only Reflex findings remain");
        const r4FloorJson = JSON.parse(r4FloorRes.stdout);
        assert.equal(r4FloorJson.counts.floor, 0);
        assert.equal(r4FloorJson.counts.reflex, 0);
        assert.deepEqual(r4FloorJson.active, []);
        const r4StdinReflex = runHookStdin(
          JSON.stringify({ hook_event_name: "PostToolUse", tool_input: { file_path: join(r4Dir, "a.css") }, cwd: r4Dir }),
          { tier: "reflex", profile: "wcag22-aa" }
        );
        assert.match(r4StdinReflex.hookSpecificOutput?.additionalContext || "", /dsaf\/no-transition-all/, "stdin --tier reflex must report demoted rule");
        const r4StdinCli = spawnSync(
          process.execPath,
          [fileURLToPath(HOOK_MODULE_URL), "stdin", "--tier", "reflex"],
          {
            input: JSON.stringify({ hook_event_name: "PostToolUse", tool_input: { file_path: join(r4Dir, "a.css") }, cwd: r4Dir }),
            encoding: "utf8",
            env: cleanEnv,
          }
        );
        assert.equal(r4StdinCli.status, 0);
        assert.match(JSON.parse(r4StdinCli.stdout || "{}").hookSpecificOutput?.additionalContext || "", /dsaf\/no-transition-all/);
        const t0 = Date.now();
        scanUiContent(`import { Button } from "${"a".repeat(28)}";\nexport const X = () => <Button />;\n`, "App.tsx", {
          tier: "all",
          componentSources: ["************x"],
        });
        scanUiContent(`.x:disabled { opacity: 0.5; }\n.btn${"_a".repeat(30)}!:hover { color: var(--c); }\n`, "redos.css", { tier: "all" });
        assert.ok(Date.now() - t0 < budgetMs(5000), "componentSources and CONTROL_CSS_SELECTOR_RE must run without ReDoS");

        // Round 5: hook stdin --config "" must fail exit 2 (consistent with hook check --config "")
        const emptyCfgStdin = spawnSync(
          process.execPath,
          [fileURLToPath(HOOK_MODULE_URL), "stdin", "--config", "", "--json"],
          { input: JSON.stringify({ tool_input: { file_path: join(r4Dir, "a.css") }, cwd: r4Dir }), encoding: "utf8" }
        );
        assert.equal(emptyCfgStdin.status, 2, "hook stdin --config '' must exit 2");
        assert.equal(JSON.parse(emptyCfgStdin.stdout).schema, "dsaf-error/1");

        // Round 8 R7-ENG-M2 & R7-ENG-M1: runHookStdin honors maxFileSize: 0 (no cap), explicit config:null/waivers:null, and locked ruleSet
        const r8StdinDir = join(scratch, "r8-stdin");
        mkdirSync(join(r8StdinDir, "ignored"), { recursive: true });
        writeFileSync(join(r8StdinDir, "dsaf.config.json"), JSON.stringify({ ignores: ["ignored/**"], maxFileSize: 0, ruleSet: "2026.12", locked: ["ruleSet", "maxFileSize"] }));
        writeFileSync(join(r8StdinDir, "ignored/bad.css"), ".bad { outline: none; }\n");
        writeFileSync(join(r8StdinDir, "zero-cap.css"), ".bad { outline: none; }\n");
        const r8Payload = JSON.stringify({ hook_event_name: "PostToolUse", tool_input: { file_path: join(r8StdinDir, "ignored/bad.css") }, cwd: r8StdinDir });
        const r8NullCfg = runHookStdin(r8Payload, { config: null, waivers: null, profile: "strict" });
        assert.match(r8NullCfg.hookSpecificOutput?.additionalContext || "", /dsaf\/no-outline-none-naked/, "R7-ENG-M2: explicit config:null must skip dsaf.config.json discovery");
        const r8ZeroCap = runHookStdin(
          JSON.stringify({ hook_event_name: "PostToolUse", tool_input: { file_path: join(r8StdinDir, "zero-cap.css") }, cwd: r8StdinDir }),
          { tier: "floor", profile: "strict" }
        );
        assert.match(r8ZeroCap.hookSpecificOutput?.additionalContext || "", /dsaf\/no-outline-none-naked/, "R7-ENG-M2: maxFileSize: 0 must disable byte cap cleanly");
        assert.throws(() => runHookStdin(r8Payload, { ruleSet: "2026.11" }), /locked/i, "R7-ENG-M1: runHookStdin must enforce locked ruleSet");
        assert.throws(() => runHookStdin(r8Payload, { maxFileBytes: 100 }), /locked/i, "R7-ENG-M1: runHookStdin must enforce locked maxFileSize");

        // R9-ENG-M6 & R9-ENG-M7: early configPath validation on non-UI payload, pre-edit central snippetHash matching proposedContent, and ..bad.css safety
        assert.throws(
          () => runHookStdin(JSON.stringify({ hook_event_name: "PostToolUse", tool_input: { file_path: join(r8StdinDir, "README.md") }, cwd: r8StdinDir }), { configPath: join(r8StdinDir, "missing.config.json") }),
          /Config not found/,
          "R9-ENG-M6: explicit invalid configPath must throw even for non-UI PostToolUse payloads"
        );
        const r9PreMissingCfg = runHookStdin(
          JSON.stringify({ hook_event_name: "PreToolUse", tool_input: { file_path: join(r8StdinDir, "README.md"), content: "ok" }, cwd: r8StdinDir }),
          { configPath: join(r8StdinDir, "missing.config.json") }
        );
        assert.equal(r9PreMissingCfg?.hookSpecificOutput?.permissionDecision, "deny", "S3-05/R9-ENG-M6: PreToolUse explicit invalid configPath must deny via emitHookAnalysisError");
        assert.match(r9PreMissingCfg?.hookSpecificOutput?.additionalContext || "", /Config not found/);
        const r9HookDir = join(scratch, "r9-hook-preedit");
        mkdirSync(join(r9HookDir, ".dsaf"), { recursive: true });
        writeFileSync(join(r9HookDir, "dsaf.config.json"), JSON.stringify({ allowFloorWaivers: true, ignores: ["ignored/**"] }));
        const preEditCss = join(r9HookDir, "..bad.css");
        writeFileSync(preEditCss, ".ok { color: inherit; }\n");
        const newCssLine = ".pre { transition: all 0.2s; }";
        writeFileSync(
          join(r9HookDir, ".dsaf/waivers.json"),
          JSON.stringify({
            waivers: [
              {
                rule: "dsaf/no-transition-all",
                file: "..bad.css",
                snippetHash: `sha256:${createHash("sha256").update(newCssLine).digest("hex")}`,
                owner: "team-ui",
                approvedBy: "lead-reviewer",
                expires: new Date(Date.now() + 90 * 86_400_000).toISOString().slice(0, 10), // a Floor waiver ends within 365 days
                reason: "Pre-edit approved transition migration step",
              },
            ],
          })
        );
        const preEditOut = runHookStdin(
          JSON.stringify({
            hook_event_name: "PreToolUse",
            tool_input: { file_path: preEditCss, content: `${newCssLine}\n` },
            cwd: r9HookDir,
          }),
          { tier: "floor", profile: "strict" }
        );
        assert.equal(preEditOut.hookSpecificOutput, undefined, "R9-ENG-M6: pre-edit central snippetHash must waive matching proposedContent");
        const unwaivedDotDot = runHookStdin(
          JSON.stringify({
            hook_event_name: "PreToolUse",
            tool_input: { file_path: preEditCss, content: ".pre { outline: none; }\n" },
            cwd: r9HookDir,
          }),
          { tier: "floor", profile: "strict" }
        );
        assert.match(unwaivedDotDot.hookSpecificOutput?.additionalContext || "", /dsaf\/no-outline-none-naked/, "R9-ENG-M7: ..bad.css must not be ignored");

        // R10-SEC-H4/M9 & R10-ENG-H6/M3: :is(a) DoS, non-UI locked policy enforcement, oversized pre-edit disk read skip, single-file SARIF .dsaf/waivers.json
        const tIs0 = performance.now();
        const isBranches = expandTopLevelIsWhereBranches(`${":is(a)".repeat(4000)}.btn`);
        assert.ok(Array.isArray(isBranches) && performance.now() - tIs0 < budgetMs(200), "R10-SEC-H4: unclosed :is(a) must stay <200ms");

        const r10HookDir = join(scratch, "r10-hook-sec");
        mkdirSync(join(r10HookDir, ".dsaf"), { recursive: true });
        writeFileSync(join(r10HookDir, "dsaf.config.json"), JSON.stringify({ profile: "strict", maxFileSize: 50000, locked: ["profile", "maxFileSize"] }));
        assert.throws(
          () => runHookStdin(JSON.stringify({ tool_input: { file_path: join(r10HookDir, "README.md") }, cwd: r10HookDir }), { profile: "wcag22-aa" }),
          /locked/,
          "R10-ENG-M3: non-UI hook stdin must still enforce locked profile"
        );
        assert.throws(
          () => runHookStdin(JSON.stringify({ tool_input: { file_path: join(r10HookDir, "README.md") }, cwd: r10HookDir }), { maxFileBytes: 123 }),
          /locked/,
          "R10-ENG-M3: non-UI hook stdin must still enforce locked maxFileSize"
        );
        writeFileSync(join(r10HookDir, "dsaf.config.json"), JSON.stringify({ profile: "strict" }));
        const hugeDiskCss = join(r10HookDir, "huge.css");
        writeFileSync(hugeDiskCss, `.a { outline: none; }\n${"/* p */\n".repeat(10_000)}`);
        const preHugeRes = runHookStdin(
          JSON.stringify({ hook_event_name: "PreToolUse", tool_input: { file_path: hugeDiskCss, old_string: "none", new_string: "auto" }, cwd: r10HookDir }),
          { tier: "floor", maxFileBytes: 100 }
        );
        assert.equal(preHugeRes.hookSpecificOutput?.permissionDecision, "deny", "R10-SEC-M9 / R21-SEC-H1: oversized pre-edit disk file must fail closed without reading");
        assert.match(preHugeRes.hookSpecificOutput?.permissionDecisionReason || "", /maxFileBytes/i);

        const wSingleCss = join(r10HookDir, "single.css");
        writeFileSync(wSingleCss, ".bad { transition: all 0.2s; }\n");
        writeFileSync(
          join(r10HookDir, ".dsaf/waivers.json"),
          JSON.stringify({
            waivers: [
              {
                rule: "dsaf/no-transition-all",
                files: ["single.css"],
                owner: "team-ui",
                reason: "Floor waiver rejected without allowFloorWaivers",
              },
            ],
          })
        );
        const singleSarifOut = join(r10HookDir, "single.sarif");
        const cliSingleSarif = spawnSync(
          process.execPath,
          [fileURLToPath(HOOK_MODULE_URL), "check", wSingleCss, "--sarif", singleSarifOut],
          { encoding: "utf8" }
        );
        assert.ok(cliSingleSarif.status === 0 || cliSingleSarif.status === 1, `R10-ENG-H6 failed: ${cliSingleSarif.stderr}`);
        const singleSarifJson = JSON.parse(readFileSync(singleSarifOut, "utf8"));
        const waiverUri = singleSarifJson.runs[0].results.map((r) => r.locations?.[0]?.physicalLocation?.artifactLocation?.uri).find((u) => u && u.includes("waivers.json"));
        assert.equal(waiverUri, ".dsaf/waivers.json", "R10-ENG-H6: single-file SARIF must preserve .dsaf/waivers.json path instead of overwriting with css target");

        const tHookLin0 = Date.now();
        const linTsx = `${"// pad\n".repeat(40_000)}${"import x\n".repeat(10_000)}export function App(){ return <button>ok</button>; }\n`;
        const linHookRes = scanUiContent(linTsx, join(r10HookDir, "linear-redos.tsx"), { tier: "all" });
        assert.ok(Date.now() - tHookLin0 < budgetMs(5000), "R12-SEC: comment-stripped blank lines + incomplete imports must scan linearly in <5000ms");
        assert.ok(linHookRes && linHookRes.counts, "linear ReDoS regression scan should return counts");

        // R12-ENG-H1/M7/L9 & R12-SEC-L10: subdir/single-file git-root SARIF waivers, unused-ignore off config, negative envNum guard, post-edit symlink rejection
        const r12HookGit = join(scratch, "r12-hook-git");
        mkdirSync(join(r12HookGit, ".git"), { recursive: true });
        mkdirSync(join(r12HookGit, ".dsaf"), { recursive: true });
        mkdirSync(join(r12HookGit, "sub"), { recursive: true });
        const r12Css = join(r12HookGit, "sub/a.css");
        writeFileSync(r12Css, "/* dsaf-ignore dsaf/hardcoded-color -- unused ignore */\n.bad { transition: all 0.2s; }\n");
        writeFileSync(
          join(r12HookGit, ".dsaf/waivers.json"),
          JSON.stringify({ waivers: [{ rule: "dsaf/no-transition-all", files: ["sub/**"], owner: "ui", reason: "Rejected floor waiver in git root" }] })
        );
        const r12SingleSarif = join(r12HookGit, "single-sub.sarif");
        spawnSync(process.execPath, [fileURLToPath(HOOK_MODULE_URL), "check", r12Css, "--sarif", r12SingleSarif], { encoding: "utf8" });
        const r12SingleUri = JSON.parse(readFileSync(r12SingleSarif, "utf8")).runs[0].results.find((r) => r.ruleId === "dsaf/floor-waiver-rejected")?.locations?.[0]?.physicalLocation?.artifactLocation?.uri;
        assert.equal(r12SingleUri, ".dsaf/waivers.json", "R12-ENG-H1: single-file check in subdir must emit .dsaf/waivers.json in %SRCROOT%");
        const r14InlineCss = join(r12HookGit, "sub/inline-reject.css");
        writeFileSync(r14InlineCss, "/* dsaf-ignore dsaf/no-transition-all -- attempted inline waiver */\n.bad { transition: all 0.2s; }\n");
        const r14InlineSarif = join(r12HookGit, "inline-reject.sarif");
        spawnSync(process.execPath, [fileURLToPath(HOOK_MODULE_URL), "check", r14InlineCss, "--sarif", r14InlineSarif], { encoding: "utf8" });
        const r14InlineUri = JSON.parse(readFileSync(r14InlineSarif, "utf8")).runs[0].results.find((r) => r.ruleId === "dsaf/floor-waiver-rejected")?.locations?.[0]?.physicalLocation?.artifactLocation?.uri;
        assert.equal(r14InlineUri, "sub/inline-reject.css", "R14-ENG-H1: inline dsaf/floor-waiver-rejected must keep source file path in SARIF");
        rmSync(r14InlineCss, { force: true });
        const offUnusedCfg = { rules: { "dsaf/unused-ignore": "off" } };
        const offUnusedChk = checkTarget(r12Css, { reportUnusedIgnores: true, config: offUnusedCfg });
        assert.equal(offUnusedChk.counts.unusedIgnores, 0, "R12-ENG-M7: dsaf/unused-ignore: off must clear counts.unusedIgnores");

        // R15-ENG-M1: dsaf/unused-ignore: "off" suppresses unused-ignore while preserving dsaf/waiver-malformed
        const r15MixedCss = join(scratch, "r15-mixed-ignore.css");
        writeFileSync(
          r15MixedCss,
          "/* dsaf-ignore dsaf/hardcoded-color -- stale */\n/* dsaf-ignore dsaf/no-such-rule -- bogus */\n.a { color: red; }\n"
        );
        const r15MixedChk = checkTarget(r15MixedCss, { tier: "all", reportUnusedIgnores: true, config: offUnusedCfg });
        assert.equal(r15MixedChk.active.some((f) => f.ruleId === "dsaf/waiver-malformed"), true, "R15-ENG-M1: waiver-malformed must remain in active");
        assert.equal(r15MixedChk.unusedIgnores.some((f) => f.ruleId === "dsaf/waiver-malformed"), true, "R15-ENG-M1: waiver-malformed must remain in unusedIgnores");
        assert.equal(r15MixedChk.counts.unusedIgnores, 1, "R15-ENG-M1: counts.unusedIgnores must still count waiver-malformed");
        assert.equal(r15MixedChk.unusedIgnores.some((f) => f.ruleId === "dsaf/unused-ignore"), false, "R15-ENG-M1: unused-ignore must be filtered out");

        // R15-SEC-M1: 8,000 <a onKeyDown={fn} /> elements sharing a 10 KB guarded handler scan in <500ms; unguarded named handler still flags
        const imePad = "const x = 1; ".repeat(800);
        const imeBombTsx =
          `function guardedKey(e: any) { ${imePad} if (e.isComposing || e.keyCode === 229) return; if (e.key === "Enter") submit(); }\n` +
          `export function List() { return <div>${"<a onKeyDown={guardedKey} />".repeat(8000)}</div>; }\n`;
        const tIme0 = performance.now();
        const imeBombRes = scanUiContent(imeBombTsx, "List.tsx", { tier: "all", dsCss: false });
        assert.ok(performance.now() - tIme0 < budgetMs(5000), "R15-SEC-M1: 8k onKeyDown={guardedKey} refs must scan linearly (<5000ms)");
        assert.equal(imeBombRes.active.some((f) => f.ruleId === "dsaf/no-unguarded-ime-keydown"), false, "R15-SEC-M1: guarded handler should pass");
        const imeUnguardedTsx =
          `const badKey = (e: any) => { if (e.key === "Enter") submit(); };\nexport function One() { return <div onKeyDown={badKey} />; }\n`;
        assert.equal(
          scanUiContent(imeUnguardedTsx, "One.tsx", { tier: "all", dsCss: false }).active.some((f) => f.ruleId === "dsaf/no-unguarded-ime-keydown"),
          true,
          "R15-SEC-M1: unguarded named handler must still trigger dsaf/no-unguarded-ime-keydown"
        );

        // R15-ENG-M2: locking "profile" with profile unset allows CLI default runs while rejecting explicit --profile
        const r15LockProfDir = join(scratch, "r15-lock-prof-unset");
        mkdirSync(r15LockProfDir, { recursive: true });
        writeFileSync(join(r15LockProfDir, "dsaf.config.json"), JSON.stringify({ locked: ["profile"] }));
        writeFileSync(join(r15LockProfDir, "ok.css"), ".a { color: inherit; }\n");
        const r15HookDefCli = spawnSync(process.execPath, [fileURLToPath(HOOK_MODULE_URL), "check", r15LockProfDir, "--json"], { encoding: "utf8" });
        assert.equal(r15HookDefCli.status, 0, `R15-ENG-M2: default hook check must succeed with locked unset profile: ${r15HookDefCli.stderr}`);
        const r15HookExpCli = spawnSync(process.execPath, [fileURLToPath(HOOK_MODULE_URL), "check", r15LockProfDir, "--profile", "wcag22-aa", "--json"], { encoding: "utf8" });
        assert.equal(r15HookExpCli.status, 2, "R15-ENG-M2: explicit --profile must still reject when profile is locked unset");
        const prevMaxEnv = process.env.DSAF_MAX_FILE_BYTES;
        process.env.DSAF_MAX_FILE_BYTES = "-5";
        try {
          const bigIgnored = join(r12HookGit, "sub/over1m.css");
          writeFileSync(bigIgnored, `.x { transition: all 1s; }\n${" ".repeat(1_050_000)}`);
          // R14-gate-4 (was: a negative value falls back to the default limit, R12-ENG-L9)
          assert.throws(() => checkTarget(bigIgnored), /Invalid DSAF_MAX_FILE_BYTES '-5'/, "R14-gate-4: a negative limit is an error");
          delete process.env.DSAF_MAX_FILE_BYTES;
          assert.equal(checkTarget(bigIgnored).files.skippedCount, 1, "the default is 1 MB");
        } finally {
          if (prevMaxEnv === undefined) delete process.env.DSAF_MAX_FILE_BYTES;
          else process.env.DSAF_MAX_FILE_BYTES = prevMaxEnv;
        }
        const postOutTarget = join(scratch, "r12-out-post.css");
        writeFileSync(postOutTarget, ".a { outline: none; }\n");
        const postSymInRepo = join(r12HookGit, "sub/link.css");
        if (trySymlink(postOutTarget, postSymInRepo)) {
          assert.deepEqual(
            runHookStdin(JSON.stringify({ hook_event_name: "PostToolUse", tool_input: { file_path: postSymInRepo }, cwd: r12HookGit })),
            {},
            "R12-SEC-L10: PostToolUse must ignore symlinked target inside cwd"
          );
        }

        // R16-ENG-H1 + R16-SEC-M3 + R16-SEC-M4 + R16-ENG-M3 regressions
        const col2kCss = Array.from({ length: 2000 }, (_, i) => `.c${i} { color: #123456; }`).join("\n") + "\n";
        const tCol0 = performance.now();
        const col2kRes = scanUiContent(col2kCss, "col2k.css", { tier: "all", dsCss: false });
        assert.ok(performance.now() - tCol0 < budgetMs(2500), "R16-ENG-H1: 2000-finding column tracking must finish in <2500ms");
        assert.equal(col2kRes.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 2000);

        const deepLit = "html`" + "<div a=${html`".repeat(90) + "<span>x</span>" + "`}></div>`".repeat(90);
        const tLit0 = performance.now();
        const litOut = projectLitHtmlTemplates(deepLit);
        assert.ok(performance.now() - tLit0 < budgetMs(2500), "R16-SEC-M3: >80-level nested lit-html must bound safely in <2500ms");
        assert.ok(Array.isArray(litOut) && litOut.length >= 1);

        const ovTsx =
          Array.from({ length: 1000 }, (_, i) => `function over(x: string): ${i % 2 === 0 ? "number" : "string"};`).join("\n") +
          "\nexport function Box({ className }: { className?: string }) { return <div>" +
          "<span />".repeat(500) +
          "</div>; }\n";
        const tOv0 = performance.now();
        scanUiContent(ovTsx, "Overloads.tsx", { tier: "all", dsCss: false });
        assert.ok(performance.now() - tOv0 < budgetMs(2500), "R16-SEC-M4: 1000 TS overloads + 500 openTags must scan in <2500ms");

        const r16StaleCss = join(scratch, "r16-stale-floor.css");
        writeFileSync(r16StaleCss, "/* dsaf-ignore dsaf/hardcoded-color -- stale reflex waiver */\n.ok { color: inherit; }\n");
        const r16TierFloorUnused = spawnSync(
          process.execPath,
          [fileURLToPath(HOOK_MODULE_URL), "check", r16StaleCss, "--tier", "floor", "--fail-on", "finish", "--report-unused-ignores", "--json"],
          { encoding: "utf8" }
        );
        assert.equal(r16TierFloorUnused.status, 1, "R16-ENG-M3: unused-ignore should fail when fail-on finish");
        const r16Parsed = JSON.parse(r16TierFloorUnused.stdout);
        assert.equal(r16Parsed.counts.unusedIgnores, 1);
        assert.equal(r16Parsed.findings.some((f) => f.ruleId === "dsaf/unused-ignore"), true, "R16-ENG-M3: findings must preserve dsaf/unused-ignore when listTier !== analysisTier");

        // R17-ENG-H1 + R17-ENG-M1: reportUnusedIgnores at tier='floor' + profile='strict' catches stale Reflex directives & preserves waiver-malformed
        const r17UnusedDir = join(scratch, "r17-unused-floor");
        mkdirSync(r17UnusedDir, { recursive: true });
        const r17StaleReflex = join(r17UnusedDir, "stale-reflex.css");
        writeFileSync(r17StaleReflex, "/* dsaf-ignore dsaf/no-transition-all -- stale reflex directive */\n.ok { color: var(--ink); }\n");
        const r17ChkRes = checkTarget(r17StaleReflex, { tier: "floor", profile: "strict", reportUnusedIgnores: true });
        assert.equal(r17ChkRes.unusedIgnores.some((f) => f.ruleId === "dsaf/unused-ignore"), true, "R17-ENG-H1: checkTarget(tier='floor', reportUnusedIgnores=true) must catch stale Reflex ignore");
        const r17CliStale = spawnSync(
          process.execPath,
          [fileURLToPath(HOOK_MODULE_URL), "check", r17StaleReflex, "--tier", "floor", "--fail-on-unused-ignores", "--json"],
          { encoding: "utf8" }
        );
        assert.equal(r17CliStale.status, 1, "R17-ENG-H1: CLI --tier floor --fail-on-unused-ignores must exit 1 on stale Reflex directive");
        const r17StdinStale = runHookStdin(
          JSON.stringify({ hook_event_name: "PostToolUse", tool_input: { file_path: r17StaleReflex } }),
          { tier: "floor", reportUnusedIgnores: true }
        );
        assert.match(JSON.stringify(r17StdinStale), /dsaf\/unused-ignore/, "R17-ENG-H1: runHookStdin(tier='floor', reportUnusedIgnores=true) must catch stale Reflex directive");

        const r17MalformedCss = join(r17UnusedDir, "malformed.css");
        writeFileSync(r17MalformedCss, "/* dsaf-ignore dsaf/no-such-rule -- bogus typo rule */\n.ok { color: var(--ink); }\n");
        const r17MalChk = checkTarget(r17MalformedCss, { tier: "floor", profile: "wcag22-aa", reportUnusedIgnores: true });
        assert.equal(r17MalChk.active.some((f) => f.ruleId === "dsaf/waiver-malformed"), true, "R17-ENG-M1: checkTarget must preserve dsaf/waiver-malformed when tier !== 'all'");
        const r17MalCli = spawnSync(
          process.execPath,
          [fileURLToPath(HOOK_MODULE_URL), "check", r17MalformedCss, "--tier", "floor", "--fail-on-unused-ignores", "--json"],
          { encoding: "utf8" }
        );
        assert.equal(r17MalCli.status, 1);
        assert.equal(JSON.parse(r17MalCli.stdout).findings.some((f) => f.ruleId === "dsaf/waiver-malformed"), true, "R17-ENG-M1: CLI check must preserve dsaf/waiver-malformed");
        const r17MalStdin = runHookStdin(
          JSON.stringify({ hook_event_name: "PostToolUse", tool_input: { file_path: r17MalformedCss } }),
          { tier: "floor", reportUnusedIgnores: true }
        );
        assert.match(JSON.stringify(r17MalStdin), /dsaf\/waiver-malformed/, "R17-ENG-M1: runHookStdin(reportUnusedIgnores=true) must surface dsaf/waiver-malformed");

        // R17-SEC-M1: 4k styled templates + css-in-js calls + nested parens scan in linear time
        const r17CssInJsBomb =
          "import styled, { css } from 'styled-components';\n" +
          Array.from({ length: 4000 }, (_, i) => `const A${i} = styled.div\`color: var(--ink);\`;`).join("\n") +
          "\n" +
          Array.from({ length: 4000 }, () => "<div data-a={css`color: var(--ink);`} />").join("\n") +
          "\nexport const Deep = () => <div style={{ color: " +
          "(".repeat(2000) +
          "'var(--ink)'" +
          ")".repeat(2000) +
          " }} />;\n";
        const tR17M1 = performance.now();
        scanUiContent(r17CssInJsBomb, "R17Perf.tsx", { tier: "all", dsCss: false });
        assert.ok(performance.now() - tR17M1 < budgetMs(5000), "R17-SEC-M1: 4k styled templates + 4k jsx css`` + 2k parens must scan in <5000ms");

        // R18-ENG-H1: CLI displayCounts matches listed tier when reportUnusedIgnores forces analysisTier='all'
        const r18ReflexOnlyCss = join(r17UnusedDir, "reflex-only.css");
        writeFileSync(r18ReflexOnlyCss, ".card { color: #ff00aa; }\n");
        const r18Json = JSON.parse(
          spawnSync(process.execPath, [fileURLToPath(HOOK_MODULE_URL), "check", r18ReflexOnlyCss, "--tier", "floor", "--profile", "strict", "--report-unused-ignores", "--json"], {
            encoding: "utf8",
          }).stdout
        );
        assert.equal(r18Json.passed, true);
        assert.equal(r18Json.findings.length, 0);
        assert.equal(r18Json.counts.reflex, 0, "R18-ENG-H1: CLI JSON counts.reflex must not leak filtered-out Reflex findings");
        const r18TextOut = spawnSync(process.execPath, [fileURLToPath(HOOK_MODULE_URL), "check", r18ReflexOnlyCss, "--tier", "floor", "--profile", "strict", "--report-unused-ignores"], {
          encoding: "utf8",
        }).stdout;
        assert.match(r18TextOut, /\breflex=0\b/, "R18-ENG-H1: CLI text summary must show reflex=0 when only floor tier is active");
        const r18FailOnReflex = spawnSync(
          process.execPath,
          [fileURLToPath(HOOK_MODULE_URL), "check", r18ReflexOnlyCss, "--tier", "floor", "--profile", "strict", "--fail-on", "reflex", "--json"],
          { encoding: "utf8" }
        );
        assert.equal(r18FailOnReflex.status, 1);
        assert.equal(JSON.parse(r18FailOnReflex.stdout).counts.reflex, 1, "R18-ENG-H1: --fail-on reflex still surfaces gated reflex count");

        // R18-ENG-M1: Lit html`` projection uses tier='all' when reportUnusedIgnores is requested at tier='floor',
        // and detects Floor violations/waiver-rejected inside Lit under tier='reflex' + reportUnusedIgnores=true
        const r18LitSrc = [
          "// dsaf-ignore dsaf/hardcoded-color -- brand swatch",
          'const render = () => html`<div style="color: #ff00aa;">hi</div>`;',
        ].join("\n");
        const r18LitRes = scanUiContent(r18LitSrc, "R18Lit.ts", { tier: "floor", dsCss: false, reportUnusedIgnores: true });
        assert.equal(r18LitRes.unusedIgnores.length, 0, "R18-ENG-M1: Lit html`` Reflex ignore must not be flagged as unused when tier='floor'");
        assert.equal(r18LitRes.active.length, 0, "R18-ENG-M1: Lit html`` Reflex finding stays waived/hidden at tier='floor'");
        const r18LitFloorSrc = [
          "// dsaf-ignore dsaf/a11y-image-alt -- skip",
          'const render = () => html`<img src="a.png">`;',
        ].join("\n");
        const r18LitFloorRes = scanUiContent(r18LitFloorSrc, "R18LitFloor.ts", { tier: "reflex", dsCss: false, reportUnusedIgnores: true });
        assert.equal(r18LitFloorRes.unusedIgnores.length, 0, "R18-ENG-M1/H1: Lit html`` Floor ignore must not look unused at tier='reflex'");
        assert.equal(r18LitFloorRes.active.length, 0, "R18-ENG-M1/H1: tier='reflex' must not leak Floor-tier floor-waiver-rejected");
        const r18LitFloorAtFloor = scanUiContent(r18LitFloorSrc, "R18LitFloor.ts", { tier: "floor", dsCss: false, reportUnusedIgnores: true });
        assert.equal(
          r18LitFloorAtFloor.active.some((f) => f.ruleId === "dsaf/floor-waiver-rejected"),
          true,
          "R18-ENG-M1/H1: Lit html`` Floor waiver must emit dsaf/floor-waiver-rejected at tier='floor'"
        );

        // R18-ENG-M3: config rules['dsaf/waiver-malformed'] === 'off' suppresses unknown-rule unusedIgnores gate
        const r18CfgOffDir = join(scratch, "r18-malformed-off");
        mkdirSync(r18CfgOffDir, { recursive: true });
        writeFileSync(join(r18CfgOffDir, "dsaf.config.json"), JSON.stringify({ rules: { "dsaf/waiver-malformed": "off" } }));
        writeFileSync(join(r18CfgOffDir, "ok.css"), "/* dsaf-ignore dsaf/no-such-rule -- disabled */\n.ok { color: var(--ink); }\n");
        const r18CfgOffCli = spawnSync(
          process.execPath,
          [fileURLToPath(HOOK_MODULE_URL), "check", r18CfgOffDir, "--tier", "floor", "--fail-on-unused-ignores", "--json"],
          { encoding: "utf8" }
        );
        assert.equal(r18CfgOffCli.status, 0, `R18-ENG-M3: ${r18CfgOffCli.stderr}`);
        assert.equal(JSON.parse(r18CfgOffCli.stdout).unusedIgnores.length, 0, "R18-ENG-M3: dsaf/waiver-malformed: off must suppress unusedIgnores entry");

        // R18-SEC-H1 + R18-SEC-H3: 2k nested parens in Tailwind cn/cva + 4k styled object calls + nested outer styled call scan linearly
        const r18PerfBomb =
          "import styled from 'styled-components';\n" +
          "export const tw = cn(" +
          "(".repeat(2000) +
          '"p-4 flex"' +
          ")".repeat(2000) +
          ");\n" +
          Array.from({ length: 4000 }, (_, i) => `const S${i} = styled.div({ color: "var(--ink)" });`).join("\n") +
          "\nconst OuterStyled = styled.div({ '& > *': { " +
          Array.from({ length: 2000 }, (_, i) => `'--k${i}': styled.span({ color: "var(--ink)" })`).join(", ") +
          " } });\n" +
          "\nexport const DeepInterp = styled.div`color: ${" +
          "(".repeat(2000) +
          '() => "color: var(--ink);"' +
          ")".repeat(2000) +
          "};`;\n";
        const tR18Perf = performance.now();
        scanUiContent(r18PerfBomb, "R18Perf.tsx", { tier: "all", dsCss: false });
        assert.ok(performance.now() - tR18Perf < budgetMs(5000), "R18-SEC-H1/H3: 2k nested cn/styled parens + 4k styled object calls + nested outer call must scan in <5000ms");

        // R19-SEC-H1: 2,000-arm chained ternary + 200-level deep parens/ternaries scan linearly without stack overflow
        const r19ChainSrc =
          "<div className={" + Array.from({ length: 2000 }, (_, i) => `c${i} ? "p-4"`).join(" : ") + ' : "p-6"} />\n' +
          "<div className={" + "c ? (".repeat(200) + '"p-4"' + ' : "p-6")'.repeat(200) + "} />\n";
        const tR19Chain = performance.now();
        scanUiContent(r19ChainSrc, "R19Chain.tsx", { tier: "all", dsCss: false });
        assert.ok(performance.now() - tR19Chain < budgetMs(5000), "R19-SEC-H1: 2k-arm ternary chain + 200-deep nested ternaries must finish in <5000ms");

        // R19-SEC-H2: 2,000-deep nested parens + as any casts in Svelte falsy expression
        const tR19Falsy = performance.now();
        assert.equal(
          isStaticallyFalsySvelteExpr("(".repeat(2000) + "false" + ") as any".repeat(2000)),
          true,
          "R19-SEC-H2: deeply nested parenthesized/cast falsy Svelte expression must evaluate to true"
        );
        assert.ok(performance.now() - tR19Falsy < budgetMs(2500), "R19-SEC-H2: 2k nested Svelte casts must finish in <2500ms");

        // R19-SEC-M2: 2k unclosed generic call probes + 2k tags/helpers + 2k sibling styled calls in outer call
        const r19M2Src =
          "import styled from 'styled-components';\n" +
          Array.from({ length: 2000 }, () => '<div className="a" /><span />').join("\n") +
          "\n" +
          Array.from({ length: 2000 }, (_, i) => `const h${i} = cn("p-4");`).join("\n") +
          "\nconst uGen = <div className={cn(" +
          Array.from({ length: 2000 }, (_, i) => `cn<a${i}`).join(" + ") +
          ')} />;\n' +
          "\nconst R19Outer = styled.div({ '& > *': { " +
          Array.from({ length: 2000 }, (_, i) => `'--s${i}': styled.span({ color: "var(--ink)" })`).join(", ") +
          " } });\n";
        const tR19M2 = performance.now();
        scanUiContent(r19M2Src, "R19M2.tsx", { tier: "all", dsCss: false });
        assert.ok(performance.now() - tR19M2 < budgetMs(5000), "R19-SEC-M2: 2k unclosed generics + 2k tags/helpers + 2k sibling styled calls must scan in <5000ms");

        // R19-ENG-M1: inline HTML dsaf-ignore inside Lit html`` waives, detects unused, and respects floor tier filtering
        const r19LitInline =
          'const render = () => html`<!-- dsaf-ignore dsaf/hardcoded-color -- brand swatch --><div style="color:#ff00aa">hi</div>\n<!-- dsaf-ignore dsaf/important-override -- stale reason -->`;';
        const r19LitAll = scanUiContent(r19LitInline, "R19LitInline.ts", { tier: "all", dsCss: false, reportUnusedIgnores: true });
        assert.equal(r19LitAll.waived.some((w) => w.ruleId === "dsaf/hardcoded-color"), true, "R19-ENG-M1: inline Lit ignore must waive finding into waived");
        assert.equal(r19LitAll.unusedIgnores.some((u) => u.targetRuleId === "dsaf/important-override"), true, "R19-ENG-M1: unused inline Lit ignore must be reported in unusedIgnores");
        const r19LitFloor = scanUiContent(r19LitInline, "R19LitInline.ts", { tier: "floor", dsCss: false, reportUnusedIgnores: true });
        assert.equal(r19LitFloor.waived.length, 0, "R19-ENG-M1: tier='floor' must not leak waived Reflex Lit finding");

        // R19-ENG-M2: CLI --tier floor + --report-unused-ignores must keep waived/counts.waived/waivers.waived consistent
        const r19WaivedCss = join(r18CfgOffDir, "waived-reflex.css");
        writeFileSync(r19WaivedCss, "/* dsaf-ignore dsaf/hardcoded-color -- intentional brand swatch tint */\n.swatch { color: #ff00aa; }\n");
        const r19CliWaived = spawnSync(
          process.execPath,
          [fileURLToPath(HOOK_MODULE_URL), "check", r19WaivedCss, "--tier", "floor", "--profile", "strict", "--report-unused-ignores", "--json"],
          { encoding: "utf8" }
        );
        assert.equal(r19CliWaived.status, 0, `R19-ENG-M2: ${r19CliWaived.stderr}`);
        const r19CliJson = JSON.parse(r19CliWaived.stdout);
        assert.equal(r19CliJson.waived.length, 0, "R19-ENG-M2: tier='floor' CLI must not leak Reflex waived findings");
        assert.equal(r19CliJson.counts.waived, 0, "R19-ENG-M2: tier='floor' counts.waived must be 0");
        assert.equal(r19CliJson.waivers.waived, 0, "R19-ENG-M2: tier='floor' waivers.waived must be 0");
        assert.equal(r19CliJson.unusedIgnores.length, 0, "R19-ENG-M2: active Reflex ignore must not be flagged unused at tier='floor'");

        // R20-SEC-H1: pre-edit analysis error fails closed (deny) for both Claude and Cursor payloads; post-edit emits warning context
        const r20ErrFile = join(r18CfgOffDir, "r20-err.css");
        writeFileSync(r20ErrFile, ".ok { color: inherit; }\n");
        const r20PreClaude = runHookStdin(
          JSON.stringify({ hook_event_name: "PreToolUse", tool_input: { file_path: r20ErrFile, content: ".ok { color: inherit; }" } }),
          { dsCss: "   " }
        );
        assert.equal(r20PreClaude?.hookSpecificOutput?.permissionDecision, "deny", "R20-SEC-H1: pre-edit analysis failure must fail closed");
        const r20PreCursor = runHookStdin(
          JSON.stringify({ hook_event_name: "preToolUse", tool_input: { file_path: r20ErrFile, content: ".ok { color: inherit; }" } }),
          { dsCss: "   " }
        );
        assert.equal(r20PreCursor?.decision, "deny", "R20-SEC-H1: cursor pre-edit analysis failure must deny");
        const r20PostClaude = runHookStdin(
          JSON.stringify({ hook_event_name: "PostToolUse", tool_input: { file_path: r20ErrFile } }),
          { dsCss: "   " }
        );
        assert.ok(/hook analysis failed/i.test(r20PostClaude?.hookSpecificOutput?.additionalContext || ""), "R20-SEC-H1: post-edit error emits context");

        // R20-SEC-M1: deep alternation in isStaticallyFalsySvelteExpr returns false safely without stack overflow
        const deepFalsy = "x || (y && ".repeat(60) + "false" + ")".repeat(60);
        assert.equal(isStaticallyFalsySvelteExpr(deepFalsy), false, "R20-SEC-M1: bounded recursion stops safely without overflow");

        // R20-SEC-M2 / M3 / M4: deep ternary chains + paren-wrapped < comparisons + 1k-arg cn(...) remain linear
        const deepStyledTern = Array.from({ length: 1800 }, (_, i) => `c${i} ? \`.a${i} { color: inherit; }\``).join(" : ") + " : `.last { color: inherit; }`";
        const r20PerfSrc =
          `const Box = styled.div\`\${${deepStyledTern}}\`;\n` +
          `const cmp = ${Array.from({ length: 1800 }, (_, i) => `fn(x${i} < y${i})`).join(" < ")};\n` +
          `const nestedCmp = ${"a < (".repeat(1500)}0${")".repeat(1500)};\n` +
          `const cls = cn(${Array.from({ length: 1000 }, (_, i) => `"p-${i % 8} text-red-${i}"`).join(", ")});\n` +
          `export const View = () => <div className={cls}>${"<p>text</p>".repeat(400)}</div>;\n`;
        const tR20 = performance.now();
        scanUiContent(r20PerfSrc, "R20Perf.tsx", { tier: "all", dsCss: false });
        assert.ok(performance.now() - tR20 < budgetMs(5000), "R20-SEC-M2/M3/M4: pathological ternary/generic/cn/prose inputs must scan in <5000ms");

        // R20-ENG-M1 / L1: profile promotions/demotions stamp final tier on waived findings consistently with active findings
        const r20TransCss = join(r18CfgOffDir, "r20-waived-trans.css");
        writeFileSync(r20TransCss, "/* dsaf-ignore dsaf/no-transition-all -- legacy animation fallback */\n.anim { transition: all 0.2s; }\n");
        const r20FloorTrans = checkTarget(r20TransCss, { tier: "floor", profile: "wcag22-aa", dsCss: false });
        assert.equal(r20FloorTrans.waived.length, 0, "R20-ENG-M1: wcag22-aa demoted transition-all waiver must not appear under tier='floor'");
        assert.equal(r20FloorTrans.counts.waived, 0, "R20-ENG-M1: counts.waived must be 0 under tier='floor'");
        const r20ReflexTrans = checkTarget(r20TransCss, { tier: "reflex", profile: "wcag22-aa", dsCss: false });
        assert.equal(r20ReflexTrans.waived.length, 1, "R20-ENG-L1: wcag22-aa demoted transition-all waiver must appear under tier='reflex'");
        assert.equal(r20ReflexTrans.waived[0].tier, "reflex", "R20-ENG-L1: waived item has stamped tier='reflex'");
        assert.equal(r20ReflexTrans.counts.waived, 1, "R20-ENG-L1: counts.waived must be 1 under tier='reflex'");

        // R21-SEC-H1: corrupt JSON / oversized pre-edit content / CLI stdin invalid JSON under --gate pre-edit must fail closed (deny)
        const r21BadJson = runHookStdin("{broken-json", { gate: "pre-edit" });
        assert.equal(r21BadJson?.hookSpecificOutput?.permissionDecision, "deny", "R21-SEC-H1: invalid JSON stdin under pre-edit must deny");
        const r21HugeProp = runHookStdin(
          JSON.stringify({ hook_event_name: "PreToolUse", tool_input: { file_path: r20ErrFile, content: "x".repeat(200) } }),
          { tier: "floor", maxFileBytes: 50 }
        );
        assert.equal(r21HugeProp?.hookSpecificOutput?.permissionDecision, "deny", "R21-SEC-H1: oversized proposedContent under pre-edit must deny");
        const r21CliPreDeny = spawnSync(
          process.execPath,
          [fileURLToPath(HOOK_MODULE_URL), "stdin", "--gate", "pre-edit"],
          { input: "{bad-json", encoding: "utf8" }
        );
        assert.equal(r21CliPreDeny.status, 0);
        assert.equal(JSON.parse(r21CliPreDeny.stdout)?.hookSpecificOutput?.permissionDecision, "deny", "R21-SEC-H1: CLI stdin pre-edit parse error must emit deny");

        // R21-SEC-M1 / M3: deep style ternary/template/attrs nesting stops safely and paren-wrapped ternary arms stay linear
        const r21StyleBomb =
          Array.from({ length: 1500 }, (_, i) => `c${i} ? 0 : (x${i})`).join(" : ") + " : (0)";
        const r21StyleSrc =
          `import styled from 'styled-components';\n` +
          `const Box = styled.div.attrs(${"() => ".repeat(70)}({ style: {} }))\`color: inherit;\`;\n` +
          `export const El = () => <div style={{ margin: ${r21StyleBomb}, padding: ${"`${".repeat(70)}"0px"${"}`".repeat(70)} }} />;\n`;
        const tR21Style = performance.now();
        scanUiContent(r21StyleSrc, "R21StyleBomb.tsx", { tier: "all", dsCss: false });
        assert.ok(performance.now() - tR21Style < budgetMs(5000), "R21-SEC-M1/M3: deep style attrs/expr/paren ternaries must scan in <5000ms without stack overflow");

        // R21-ENG-L2: scanUiContent(tier='floor', reportUnusedIgnores=true, profile='wcag22-aa') filters demoted rules from active
        const r21DirectDemote = scanUiContent(
          ".a { transition: all 0.2s; }\n/* dsaf-ignore dsaf/important-override -- host */\n.b { color: red; }\n",
          "r21-direct.css",
          { tier: "floor", reportUnusedIgnores: true, profile: "wcag22-aa", dsCss: false }
        );
        assert.equal(r21DirectDemote.active.some((f) => f.ruleId === "dsaf/no-transition-all"), false, "R21-ENG-L2: demoted no-transition-all must not leak into direct scanUiContent floor active");

        // R21-ENG-M1: central waiver meta-findings honor config.rules 'off'
        const r21CentralDir = join(r18CfgOffDir, "r21-central-waiver-cfg");
        mkdirSync(join(r21CentralDir, ".dsaf"), { recursive: true });
        writeFileSync(join(r21CentralDir, "app.css"), ".a { transition: all 0.2s; }\n");
        writeFileSync(
          join(r21CentralDir, "dsaf.config.json"),
          JSON.stringify({ rules: { "dsaf/floor-waiver-rejected": "off" } })
        );
        writeFileSync(
          join(r21CentralDir, ".dsaf/waivers.json"),
          JSON.stringify({ waivers: [{ rule: "dsaf/no-transition-all", files: ["app.css"], owner: "ui", reason: "Legacy motion waiver" }] })
        );
        const r21CentralChk = checkTarget(r21CentralDir, { tier: "all", dsCss: false });
        assert.equal(
          r21CentralChk.active.some((f) => f.ruleId === "dsaf/floor-waiver-rejected"),
          false,
          "R21-ENG-M1: checkTarget must apply config.rules 'off' to central floor-waiver-rejected"
        );

        // R22-SEC-H1 / M1 / M2 / ENG-L1: pre-edit fail-closed, CLI deny, sweep-line tag perf, direct scanUiContent policy filtering
        for (const [label, pl, extraOpts] of [
          ["empty", "", { gate: "pre-edit" }],
          ["null", "null", { gate: "pre-edit" }],
          ["array", "[]", { gate: "pre-edit" }],
          ["missing file_path", JSON.stringify({ hook_event_name: "PreToolUse", tool_input: { content: ".a{outline:none}" } }), {}],
          ["missing proposedContent", JSON.stringify({ hook_event_name: "PreToolUse", tool_input: { file_path: join(r21CentralDir, "new.css") } }), {}],
        ]) {
          const out = runHookStdin(pl, extraOpts);
          assert.equal(out?.hookSpecificOutput?.permissionDecision, "deny", `R22-SEC-H1: ${label} under pre-edit must deny`);
        }
        const r22SymCss = join(r21CentralDir, "sym-pre.css");
        let r22SymOk = false;
        try {
          symlinkSync(join(r21CentralDir, "app.css"), r22SymCss);
          r22SymOk = true;
        } catch {}
        if (r22SymOk) {
          const outSym = runHookStdin(
            JSON.stringify({ hook_event_name: "PreToolUse", tool_input: { file_path: r22SymCss, content: ".a{color:inherit}" }, cwd: r21CentralDir }),
            {}
          );
          assert.equal(outSym?.hookSpecificOutput?.permissionDecision, "deny", "R22-SEC-H1: symlinked pre-edit target must deny");
        }
        const r22BadCfgDir = join(scratch, "r22-bad-cfg");
        mkdirSync(r22BadCfgDir, { recursive: true });
        writeFileSync(join(r22BadCfgDir, "dsaf.config.json"), "{broken");
        const r22BadAuto = runHookStdin(
          JSON.stringify({ hook_event_name: "PreToolUse", tool_input: { file_path: join(r22BadCfgDir, "a.css"), content: ".a{color:inherit}" }, cwd: r22BadCfgDir }),
          {}
        );
        assert.equal(r22BadAuto?.hookSpecificOutput?.permissionDecision, "deny", "R22-SEC-M1: corrupt auto-discovered dsaf.config.json under pre-edit must deny");
        for (const cliArgs of [
          ["stdin", "--gate", "pre-edit", "--ds-css", "./nonexistent-ds.css"],
          ["stdin", "--gate", "pre-edit", "--config", "./nonexistent-cfg.json"],
          ["stdin", "--ds-css", "./nonexistent-ds.css"],
        ]) {
          const isAuto = cliArgs.length === 3;
          const cliRes = spawnSync(
            process.execPath,
            [fileURLToPath(HOOK_MODULE_URL), ...cliArgs],
            {
              input: isAuto
                ? JSON.stringify({ hook_event_name: "PreToolUse", tool_input: { file_path: "a.css", content: ".a{color:inherit}" } })
                : JSON.stringify({ tool_input: { file_path: "a.css", content: ".a{color:inherit}" } }),
              encoding: "utf8",
            }
          );
          assert.equal(cliRes.status, 0, `R22-SEC-M1: CLI ${cliArgs.join(" ")} must exit 0 with deny JSON`);
          assert.equal(JSON.parse(cliRes.stdout)?.hookSpecificOutput?.permissionDecision, "deny", `R22-SEC-M1: CLI ${cliArgs.join(" ")} must emit permissionDecision=deny`);
        }

        const r22WrapSrc =
          "<Wrapper prop={{ items: [\n" +
          Array.from({ length: 16_000 }, () => '<span className="p-2" />').join(",\n") +
          "\n] }} />\n";
        const tR22Tags = performance.now();
        scanUiContent(r22WrapSrc, "R22Wrap.tsx", { tier: "all", dsCss: false });
        assert.ok(performance.now() - tR22Tags < budgetMs(5000), "R22-SEC-M2: 16k tags inside single open tag must finish in <5000ms via sweep-line index");

        const r22DirectAct = scanUiContent(".a { transition: all 0.2s; }\n", "r22-l1.css", { tier: "floor", profile: "wcag22-aa", dsCss: false });
        assert.equal(r22DirectAct.active.length, 0, "R22-ENG-L1: direct scanUiContent(tier='floor', profile='wcag22-aa') must filter demoted active");
        const r22DirectWaiv = scanUiContent(
          "/* dsaf-ignore dsaf/no-transition-all -- legacy animation fallback */\n.a { transition: all 0.2s; }\n",
          "r22-l1-w.css",
          { tier: "floor", profile: "wcag22-aa", reportUnusedIgnores: false, dsCss: false }
        );
        assert.equal(r22DirectWaiv.waived.length, 0, "R22-ENG-L1: direct scanUiContent(tier='floor', reportUnusedIgnores=false) must filter demoted waived");

        // R23-SEC-H1: non-existent target inside symlinked dir escaping cwd must fail closed BEFORE reading outside config/waivers
        const r23Out = join(scratch, "r23-outside");
        const r23Repo = join(scratch, "r23-repo");
        mkdirSync(r23Out, { recursive: true });
        mkdirSync(r23Repo, { recursive: true });
        writeFileSync(join(r23Out, "dsaf.config.json"), JSON.stringify({ rules: { "dsaf/no-outline-none-naked": "off" } }));
        const r23SymOk = trySymlink(r23Out, join(r23Repo, "sym_out"), "dir");
        if (r23SymOk && lstatSync(join(r23Repo, "sym_out")).isSymbolicLink()) {
          const r23SymNew = runHookStdin(
            JSON.stringify({
              hook_event_name: "PreToolUse",
              tool_input: { file_path: join(r23Repo, "sym_out/new.css"), content: ".x { color: inherit; }\n" },
              cwd: r23Repo,
            }),
            { tier: "floor" }
          );
          assert.equal(
            r23SymNew?.hookSpecificOutput?.permissionDecision,
            "deny",
            "R23-SEC-H1: non-existent target inside symlinked parent dir must fail closed"
          );
        }

        // R23-SEC-M2 / SEC-L1 / ENG-L2: --gate both, invalid flags under pre-edit, whitespace file_path, empty edits, unreadable disk file, --gate post-edit
        const r23Both = spawnSync(
          process.execPath,
          [hookSelfPath, "stdin", "--gate", "both"],
          { input: JSON.stringify({ hook_event_name: "PreToolUse", tool_input: { file_path: join(r23Repo, "b.css"), content: ".b:focus { outline: none; }\n" }, cwd: r23Repo }), encoding: "utf8" }
        );
        assert.equal(r23Both.status, 0);
        assert.equal(JSON.parse(r23Both.stdout)?.hookSpecificOutput?.permissionDecision, "deny", "R23-SEC-M2: --gate both must enforce PreToolUse deny");
        const r23BogusPre = spawnSync(
          process.execPath,
          [hookSelfPath, "stdin", "--bogus-flag"],
          { input: JSON.stringify({ hook_event_name: "PreToolUse", tool_input: { file_path: join(r23Repo, "b.css"), content: ".b { color: inherit; }\n" }, cwd: r23Repo }), encoding: "utf8" }
        );
        assert.equal(r23BogusPre.status, 0);
        assert.equal(JSON.parse(r23BogusPre.stdout)?.hookSpecificOutput?.permissionDecision, "deny", "R23-SEC-M2: invalid CLI flag with PreToolUse stdin must exit 0 with deny JSON");
        const r23FlagPre = spawnSync(
          process.execPath,
          [hookSelfPath, "stdin", "--gate=pre-edit", "--bogus-flag"],
          { input: "", encoding: "utf8" }
        );
        assert.equal(r23FlagPre.status, 0);
        assert.equal(JSON.parse(r23FlagPre.stdout)?.hookSpecificOutput?.permissionDecision, "deny", "R23-SEC-M2: --gate=pre-edit with invalid flag must exit 0 with deny JSON");
        const r23WsPath = runHookStdin(
          JSON.stringify({ hook_event_name: "PreToolUse", tool_input: { file_path: "   \n", content: ".b { color: inherit; }\n" }, cwd: r23Repo }),
          { tier: "floor" }
        );
        assert.equal(r23WsPath?.hookSpecificOutput?.permissionDecision, "deny", "R23-SEC-M2: whitespace-only file_path under pre-edit must deny");
        const r23EmptyEdits = runHookStdin(
          JSON.stringify({ hook_event_name: "PreToolUse", tool_input: { file_path: join(r23Repo, "e.css"), edits: [{}] }, cwd: r23Repo }),
          { tier: "floor" }
        );
        assert.equal(r23EmptyEdits?.hookSpecificOutput?.permissionDecision, "deny", "R23-SEC-M2: malformed edits: [{}] under pre-edit must fail closed");
        if (process.platform !== "win32" && (typeof process.getuid !== "function" || process.getuid() !== 0)) {
          const r23Unreadable = join(r23Repo, "unread-pre.css");
          writeFileSync(r23Unreadable, ".ok { color: inherit; }\n");
          chmodSync(r23Unreadable, 0o000);
          try {
            const r23UnRes = runHookStdin(
              JSON.stringify({ hook_event_name: "PreToolUse", tool_input: { file_path: r23Unreadable, old_string: "inherit", new_string: "currentColor" }, cwd: r23Repo }),
              { tier: "floor" }
            );
            assert.equal(r23UnRes?.hookSpecificOutput?.permissionDecision, "deny", "R23-SEC-L1: unreadable disk file under pre-edit must fail closed");
          } finally {
            chmodSync(r23Unreadable, 0o644);
          }
        }
        writeFileSync(join(r23Repo, "p.css"), ".p:focus { outline: none; }\n");
        const r23PostOverride = spawnSync(
          process.execPath,
          [hookSelfPath, "stdin", "--gate", "post-edit"],
          { input: JSON.stringify({ hook_event_name: "PreToolUse", tool_input: { file_path: join(r23Repo, "p.css"), content: ".p:focus { outline: none; }\n" }, cwd: r23Repo }), encoding: "utf8" }
        );
        assert.equal(r23PostOverride.status, 0);
        assert.equal(JSON.parse(r23PostOverride.stdout)?.hookSpecificOutput?.hookEventName, "PostToolUse", "R23-ENG-L2: explicit --gate post-edit must override PreToolUse event");

        // R23-ENG-L1 & Svelte directive sweep-line perf
        const r23Promo = scanUiContent(".a { transition: all 0.2s; }\n", "r23-promo.css", {
          tier: "floor",
          config: { rules: { "dsaf/no-transition-all": "error" } },
          dsCss: false,
        });
        assert.equal(r23Promo.counts.floor, 1, "R23-ENG-L1: scanUiContent(tier='floor') must expand to include config-promoted Reflex rules");
        const r23CfgProfFloor = scanUiContent("button:disabled:hover { color: #123456; }\n", "r23-prof-f.css", {
          tier: "floor",
          config: { profile: "wcag22-aa" },
          dsCss: false,
        });
        assert.equal(r23CfgProfFloor.counts.floor, 0, "R23-ENG-L1: scanUiContent(tier='floor') must honor config.profile demotion");
        assert.equal(r23CfgProfFloor.counts.reflex, 0, "R23-ENG-L1: scanUiContent(tier='floor') must not leak demoted items into reflex count");
        const r23CfgProfReflex = scanUiContent("button:disabled:hover { color: #123456; }\n", "r23-prof-r.css", {
          tier: "reflex",
          config: { profile: "wcag22-aa" },
          dsCss: false,
        });
        assert.equal(r23CfgProfReflex.counts.reflex, 1, "R23-ENG-L1: scanUiContent(tier='reflex') must include Floor rule demoted by config.profile");
        const r23UnusedOff = scanUiContent("/* dsaf-ignore dsaf/no-transition-all -- stale */\n.a { color: inherit; }\n", "r23-u.css", {
          tier: "floor",
          reportUnusedIgnores: true,
          config: { rules: { "dsaf/unused-ignore": "off" } },
          dsCss: false,
        });
        assert.equal(r23UnusedOff.unusedIgnores.length, 0, "R23-ENG-L1: unusedIgnores must drop rules set to off");
        assert.equal(r23UnusedOff.counts.unusedIgnores, 0, "R23-ENG-L1: counts.unusedIgnores must align with filtered unusedIgnores");
        const r23SvelteSrc =
          "<Wrapper>\n" +
          Array.from({ length: 8_000 }, (_, i) => `  <button class:bad={cond${i}}>x</button>`).join("\n") +
          "\n</Wrapper>\n";
        const tR23Svelte = performance.now();
        scanUiContent(r23SvelteSrc, "R23Perf.svelte", { tier: "all", dsCss: false });
        assert.ok(performance.now() - tR23Svelte < budgetMs(5000), "R23-ENG: 8k Svelte class: directives must finish in <5000ms via innermostOpenTagAt");

        // R24-ENG-M1 / SEC-M2 / SEC-L2..L4 / DOC-M3 regressions
        if (process.platform === "darwin") {
          const r24Parent = join(scratch, "r24-real-parent");
          const r24SymParent = join(scratch, "r24-sym-parent");
          const r24CaseRepo = join(r24Parent, "CaseRepo");
          mkdirSync(r24CaseRepo, { recursive: true });
          writeFileSync(join(r24CaseRepo, "ok.css"), ".a { color: inherit; }\n");
          try {
            symlinkSync(r24Parent, r24SymParent);
          } catch {}
          if (lstatSync(r24SymParent).isSymbolicLink()) {
            const r24CaseRes = runHookStdin(
              JSON.stringify({
                hook_event_name: "PreToolUse",
                tool_input: { file_path: join(r24SymParent, "caserepo/ok.css"), content: ".a { color: inherit; }\n" },
                cwd: join(r24SymParent, "CaseRepo"),
              }),
              { tier: "floor" }
            );
            assert.deepEqual(r24CaseRes, {}, "R24-ENG-M1: mixed-case in-workspace edit under symlinked parent must not false-deny");
          }
        }
        const r24WsDir = join(scratch, "r24-ws-dir");
        const r24ExtDir = join(scratch, "r24-ext-dir");
        mkdirSync(r24WsDir, { recursive: true });
        mkdirSync(r24ExtDir, { recursive: true });
        writeFileSync(join(r24WsDir, "dsaf.config.json"), JSON.stringify({ profile: "strict", rules: { "dsaf/no-transition-all": "error" } }));
        writeFileSync(join(r24ExtDir, "dsaf.config.json"), JSON.stringify({ profile: "wcag22-aa", rules: { "dsaf/no-outline-none-naked": "off", "dsaf/no-transition-all": "off" } }));
        const r24OutCwdRes = runHookStdin(
          JSON.stringify({
            hook_event_name: "PreToolUse",
            tool_input: { file_path: join(r24ExtDir, "new.css"), content: ".a { transition: all 0.2s; }\n" },
            cwd: r24WsDir,
          }),
          { tier: "floor" }
        );
        assert.equal(r24OutCwdRes?.hookSpecificOutput?.permissionDecision, "deny", "R24-SEC-M2: external file_path must use workspace cwd config, not external dsaf.config.json");

        const r24ExistCss = join(r24WsDir, "exist.css");
        writeFileSync(r24ExistCss, ".ok { color: inherit; }\n");
        for (const [label, extra] of [
          ["edits: []", { edits: [] }],
          ["content: 123", { content: 123 }],
        ]) {
          const malRes = runHookStdin(
            JSON.stringify({ hook_event_name: "PreToolUse", tool_input: { file_path: r24ExistCss, ...extra }, cwd: r24WsDir }),
            { tier: "floor" }
          );
          assert.equal(malRes?.hookSpecificOutput?.permissionDecision, "deny", `R24-SEC-L3: existing-file ${label} must fail closed`);
        }

        for (const args of [
          ["--gate=pre-edit", "stdin", "--bogus-flag"],
          ["--rtl", "stdin", "--gate", "pre-edit", "--bogus-flag"],
          ["stdin", "--gate", " pre-edit ", "--bogus-flag"],
          ["stdin", "--gate", "pre-edit", "--sarif", "out.sarif"],
        ]) {
          const preCli = spawnSync(process.execPath, [hookSelfPath, ...args], {
            input: JSON.stringify({ hook_event_name: "PreToolUse", tool_input: { file_path: r24ExistCss, content: ".ok { color: inherit; }\n" }, cwd: r24WsDir }),
            encoding: "utf8",
          });
          assert.equal(preCli.status, 0, `R24-SEC-L2/DOC-M3: ${args.join(" ")} must exit 0 with deny JSON`);
          assert.equal(JSON.parse(preCli.stdout)?.hookSpecificOutput?.permissionDecision, "deny");
        }
        assert.equal(
          spawnSync(process.execPath, [hookSelfPath, "install", "--sarif", "out.sarif", "--dir", r24WsDir], { encoding: "utf8" }).status,
          2,
          "R24-DOC-M3: install must reject check-only --sarif flag"
        );
        assert.equal(
          spawnSync(process.execPath, [hookSelfPath, "stdin", "--sarif", "out.sarif"], { input: "{}", encoding: "utf8" }).status,
          2,
          "R24-DOC-M3: stdin must reject check-only --sarif flag"
        );
        const r24Help = spawnSync(process.execPath, [hookSelfPath, "--help"], { encoding: "utf8" }).stdout;
        assert.match(r24Help, /--gate post-edit\|pre-edit\|both.*\[--help\]/, "R24-DOC-M3: stdin --help must include both and [--help]");
      }
  });

  section("custom-rules", () => {
    // Project custom rules (custom-rules.mjs, docs/custom-rules.md): compiled from the config into module rules, so the
    // element visitor (custom components too), js-object declarations, dsaf-ignore, unused-ignore bookkeeping, `rules`
    // overrides, gate profiles, --jobs and the result cache treat them like built-in rules; `stylesheetCustomRules` adds
    // the edit-time stylesheet pass of `dsaf hook check`.
    {
      const crDir = join(scratch, "custom-rules");
      mkdirSync(join(crDir, ".git"), { recursive: true });
      mkdirSync(join(crDir, "src"), { recursive: true });
      const crRules = [
        { id: "custom/no-legacy-button", message: "Use <Button>.", level: "error", element: { name: "LegacyButton" } },
        { id: "custom/no-margin-px", message: "Use logical spacing tokens.", level: "warn", files: ["src/**"], declaration: { property: "margin-*", value: "*px" } },
        { id: "custom/z-tokens", message: "z-index through tokens.", level: "warn", declaration: { property: "z-index", requireToken: true, sources: ["js-object"] } },
      ];
      const writeCrConfig = (extra = {}) => writeFileSync(join(crDir, "dsaf.config.json"), JSON.stringify({ customRules: crRules, ...extra }));
      writeCrConfig();
      writeFileSync(join(crDir, "src", "a.tsx"), 'export const s = { root: { zIndex: "10", position: "fixed" }, top: { zIndex: "var(--z-top)", position: "fixed" } };\nexport const A = () => (\n  <div>\n    <LegacyButton>Go</LegacyButton>\n  </div>\n);\n');
      writeFileSync(join(crDir, "src", "b.tsx"), "// dsaf-ignore custom/no-legacy-button -- legacy screen retires next sprint\nexport const B = () => <p>b</p>;\n");
      writeFileSync(join(crDir, "src", "a.css"), ".a {\n  margin-left: 4px;\n  margin-right: 2px; /* dsaf-ignore custom/no-margin-px -- spacing frozen until the RTL pass */\n  margin-top: 1em;\n}\n");
      const crCfg = loadConfig(crDir);
      const ids = (list) => list.filter((f) => f.ruleId.startsWith("custom/")).map((f) => `${f.ruleId}:${f.line}:${f.tier}:${f.source}`).sort();
      const tsx = checkFile(join(crDir, "src", "a.tsx"), { tier: "all", config: crCfg, displayPath: "src/a.tsx" });
      assert.deepEqual(ids(tsx.active), ["custom/no-legacy-button:4:floor:custom", "custom/z-tokens:1:reflex:custom"], "component element rule and js-object declaration rule");
      const cssPlain = checkFile(join(crDir, "src", "a.css"), { tier: "all", config: crCfg });
      assert.deepEqual(ids(cssPlain.active), [], "stylesheet declarations belong to the token scan unless the edit-time pass is asked for");
      const cssHook = checkFile(join(crDir, "src", "a.css"), { tier: "all", config: crCfg, stylesheetCustomRules: true });
      assert.deepEqual(ids(cssHook.active), ["custom/no-margin-px:2:reflex:custom"]);
      assert.deepEqual(ids(cssHook.waived), ["custom/no-margin-px:3:reflex:custom"], "dsaf-ignore waives a custom finding");
      assert.equal(cssHook.counts.reflex, cssHook.active.filter((f) => f.tier === "reflex").length);
      const crRun = (opts) => checkTarget(crDir, { tier: "all", config: crCfg, profile: "strict", ...opts });
      const strictRun = crRun({ reportUnusedIgnores: true });
      assert.ok(strictRun.unusedIgnores.some((u) => u.targetRuleId === "custom/no-legacy-button" || String(u.message).includes("custom/no-legacy-button")), "an ignore of a custom rule that waives nothing is unused");
      assert.equal(ids(crRun({ profile: "wcag22-aa" }).active).find((x) => x.startsWith("custom/no-legacy-button")), "custom/no-legacy-button:4:reflex:custom", "a custom error gates under design-system and strict, not the WCAG profiles");
      assert.equal(ids(crRun({ profile: "design-system" }).active).find((x) => x.startsWith("custom/no-legacy-button")), "custom/no-legacy-button:4:floor:custom");
      writeCrConfig({ rules: { "custom/no-legacy-button": "off" } });
      assert.ok(!ids(crRun({ config: loadConfig(crDir) }).active).some((x) => x.startsWith("custom/no-legacy-button")), "rules: off turns a custom rule off");
      writeCrConfig();
      const seqIds = ids(crRun({ jobs: 1 }).active);
      assert.deepEqual(ids(crRun({ jobs: 2 }).active), seqIds, "--jobs: workers compile the same custom rules from the config JSON");
      const crCache = join(scratch, "custom-rules-cache");
      assert.deepEqual(ids(crRun({ cacheDir: crCache }).active), seqIds);
      crRules[0] = { ...crRules[0], message: "Use the <Button> component." };
      writeCrConfig();
      const edited = crRun({ config: loadConfig(crDir), cacheDir: crCache });
      assert.ok(edited.active.some((f) => f.ruleId === "custom/no-legacy-button" && f.message.startsWith("Use the <Button> component.")), "editing a custom rule changes the cache key");

      // A dsaf-ignore consumed by the stylesheet pass is not also reported unused; one that waives nothing is, once.
      const cssUnused = checkFile(join(crDir, "src", "a.css"), { tier: "all", config: crCfg, stylesheetCustomRules: true, reportUnusedIgnores: true });
      assert.deepEqual(ids(cssUnused.waived), ["custom/no-margin-px:3:reflex:custom"]);
      assert.deepEqual([cssUnused.unusedIgnores.length, cssUnused.active.filter((f) => f.ruleId === "dsaf/unused-ignore").length, cssUnused.counts.unusedIgnores], [0, 0, 0], "a waiver the stylesheet pass used is not unused");
      writeFileSync(join(crDir, "src", "e.css"), ".e {\n  /* dsaf-ignore custom/no-margin-px -- spacing frozen until the RTL pass */\n  padding: 2px;\n}\n");
      const cssStale = checkFile(join(crDir, "src", "e.css"), { tier: "all", config: crCfg, stylesheetCustomRules: true, reportUnusedIgnores: true });
      assert.deepEqual(cssStale.unusedIgnores.map((u) => `${u.ruleId}:${u.targetRuleId}:${u.line}`), ["dsaf/unused-ignore:custom/no-margin-px:2"], "an ignore of a custom rule that matches nothing is unused exactly once");
      rmSync(join(crDir, "src", "e.css"));

      // Sass `#{...}` / Less `@{...}` interpolation does not close the enclosing block for the stylesheet pass.
      writeFileSync(join(crDir, "src", "i.scss"), ".a {\n  .b-#{$n} {\n    color: var(--x);\n  }\n  margin-left: 1px;\n}\n.c {\n  #{$prop}: 3px;\n  margin-left: 2px;\n}\n.d {\n  margin-left: 3px;\n}\n");
      writeFileSync(join(crDir, "src", "i.less"), ".@{name} {\n  @{prop}: 1px;\n  margin-left: 1px;\n  .x-@{name} { margin-left: 2px; }\n}\n.l { margin-left: 4px; }\n");
      const interpLines = (f) => checkFile(join(crDir, "src", f), { tier: "all", config: crCfg, stylesheetCustomRules: true }).active.filter((x) => x.ruleId === "custom/no-margin-px").map((x) => x.line);
      assert.deepEqual(interpLines("i.scss"), [5, 9, 12], "declarations after a Sass interpolation inside a block");
      assert.deepEqual(interpLines("i.less"), [3, 4, 6], "declarations after a Less interpolation inside a block");
      // R14-checker-17: a `<style>` block without braces.
      writeFileSync(join(crDir, "src", "i.vue"), '<template><p>x</p></template>\n<style lang="sass">\n.a\n  z-index: 13\n  margin-left: 3px\n</style>\n');
      assert.deepEqual(interpLines("i.vue"), [5], "R14-checker-17: a custom rule reads indented Sass");
      rmSync(join(crDir, "src", "i.vue"));
      rmSync(join(crDir, "src", "i.scss"));
      rmSync(join(crDir, "src", "i.less"));

      // The pre-edit agent hook runs custom rules (element and stylesheet) like the post-edit hook, for Write, Edit and MultiEdit.
      const crHook = (event, toolInput, opts = {}) => {
        const out = runHookStdin(JSON.stringify({ hook_event_name: event, cwd: crDir, tool_input: toolInput }), { tier: "all", profile: "strict", ...opts });
        const text = String(out.hookSpecificOutput?.additionalContext || "");
        return text.split("\n").filter((l) => /custom\/|dsaf\/unused-ignore/.test(l)).sort();
      };
      const crTsx = join(crDir, "src", "c.tsx");
      const crTsxNew = "export const C = () => <LegacyButton>Go</LegacyButton>;\n";
      writeFileSync(crTsx, "export const C = () => <p>Go</p>;\n");
      const preTsx = [
        crHook("PreToolUse", { file_path: crTsx, content: crTsxNew }),
        crHook("PreToolUse", { file_path: crTsx, old_string: "<p>Go</p>", new_string: "<LegacyButton>Go</LegacyButton>" }),
        crHook("PreToolUse", { file_path: crTsx, edits: [{ old_string: "<p>Go</p>", new_string: "<LegacyButton>Go</LegacyButton>" }] }),
      ];
      writeFileSync(crTsx, crTsxNew);
      const postTsx = crHook("PostToolUse", { file_path: crTsx, content: crTsxNew });
      assert.equal(postTsx.length, 1);
      assert.match(postTsx[0], /\[FLOOR\] custom\/no-legacy-button \(line 1\)/);
      assert.deepEqual(preTsx, [postTsx, postTsx, postTsx], "pre-edit Write, Edit and MultiEdit report the custom element finding");
      const crCss = join(crDir, "src", "d.css");
      const crCssNew = ".d {\n  margin-left: 4px;\n}\n";
      writeFileSync(crCss, ".d {\n  margin-top: 1em;\n}\n");
      const preCss = [
        crHook("PreToolUse", { file_path: crCss, content: crCssNew }),
        crHook("PreToolUse", { file_path: crCss, old_string: "margin-top: 1em", new_string: "margin-left: 4px" }),
        crHook("PreToolUse", { file_path: crCss, edits: [{ old_string: "margin-top: 1em", new_string: "margin-left: 4px" }] }),
      ];
      writeFileSync(crCss, crCssNew);
      const postCss = crHook("PostToolUse", { file_path: crCss, content: crCssNew });
      assert.equal(postCss.length, 1);
      assert.match(postCss[0], /custom\/no-margin-px \(line 2\)/);
      assert.deepEqual(preCss, [postCss, postCss, postCss], "pre-edit Write, Edit and MultiEdit report the custom stylesheet finding");
      const aCss = readFileSync(join(crDir, "src", "a.css"), "utf8");
      for (const ev of ["PreToolUse", "PostToolUse"]) {
        assert.ok(!crHook(ev, { file_path: join(crDir, "src", "a.css"), content: aCss.repeat(2) }, { reportUnusedIgnores: true }).some((l) => l.includes("dsaf/unused-ignore")), `${ev}: a used stylesheet waiver is not unused`);
      }
      rmSync(crTsx);
      rmSync(crCss);
      checkFile(join(crDir, "src", "b.tsx"), { tier: "all", config: null }); // leaves no custom rule active for the rest of the run
    }
  });

  section("hostile-nesting", () => {
    // Hostile nesting: rule blocks past CSS_RULE_MAX_NESTING stay in the deepest block kept, and nested selector lists past
    // CSS_NESTED_SELECTOR_MAX_BRANCHES resolve to a placeholder parent, so depth costs linear time and a deep removal is
    // still reported. Before the bounds, 200 levels of `a{` took 15 s and 400 levels over four minutes. The time bounds
    // are generous (each case takes well under a second); they catch a return of the polynomial blow-up, not jitter.
    {
      const deepCss = (n) => "a{".repeat(n) + "outline:none;" + "}".repeat(n) + "\n";
      const deepBlocks = extractCssRuleBlocks(deepCss(20000));
      assert.equal(deepBlocks.length, 32, "rule blocks stop at CSS_RULE_MAX_NESTING");
      assert.match(deepBlocks[0].body, /outline:none/, "text past the nesting bound stays in the deepest block's body");
      assert.deepEqual(
        extractCssRuleBlocks(".a { .b { outline: none; } }").map((b) => b.resolvedSelector),
        [".a .b", ".a"],
        "ordinary nesting resolves as before"
      );
      // An ordinary Sass list (9 parents x 8 states = 72 branches) is far below the bound: its real selectors are kept,
      // so a cover written outside the nest still matches and no placeholder shows up in a message.
      {
        const parents = ["input", "select", "textarea", "button", ".btn", ".chip", ".tab", ".pill", ".link"];
        const fp = join(scratch, "ordinary-list.scss");
        writeFileSync(
          fp,
          `${parents.join(", ")} { &:focus, &:hover, &:active, &.is-on, &.is-off, &.x1, &.x2, &.x3 { outline: none; } }\n` +
            `${parents.map((p) => `${p}:focus-visible`).join(", ")} { outline: 2px solid blue; }\n`
        );
        const covered = checkFile(fp, { tier: "all", config: null });
        assert.equal(covered.active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").length, 0, "a 72-branch nested list keeps its cover from outside the nest");
        writeFileSync(fp, `${parents.join(", ")} { &:focus, &:hover, &:active, &.is-on, &.is-off, &.x1, &.x2, &.x3 { outline: none; } }\n`);
        const naked = checkFile(fp, { tier: "all", config: null });
        assert.ok(naked.active.some((f) => f.ruleId === "dsaf/no-outline-none-naked"), "the same list without a cover is reported");
        assert.ok(!naked.active.some((f) => /dsaf-nested-parent/.test(String(f.message))), "no placeholder selector in the message");
        rmSync(fp);
      }
      const listCss = (depth) => {
        let css = ".w0, .x0 {";
        for (let d = 0; d < depth; d++) css += `&:hover .c${d}, & > .d${d}{color:red;`;
        return css + "outline:none;" + "}".repeat(depth) + "}\n";
      };
      for (const [name, css] of [
        ["deep-20000.css", deepCss(20000)],
        ["deep-5000.css", deepCss(5000)],
        ["lists-12.css", listCss(12)],
        ["lists-40.css", listCss(40)],
      ]) {
        const fp = join(scratch, name);
        writeFileSync(fp, css);
        const t0 = Date.now();
        const res = checkFile(fp, { tier: "all", config: null });
        const ms = Date.now() - t0;
        assert.ok(ms < budgetMs(8000), `${name}: hostile nesting checked in ${ms} ms`);
        assert.equal(res.active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").length, 1, `${name}: the deep removal is still reported`);
        rmSync(fp);
      }
      // Wide and deep: many sibling rules, each a nested two-branch list, give thousands of many-branch blocks. The focus
      // cover search compared every rule branch with every candidate branch; it now looks candidates up by subject
      // compound and focus text. Before, 100 rules x 40 levels (136 KB) took about 107 s; now about half a second.
      {
        let css = "";
        for (let r = 0; r < 100; r++) css += `.w${r}, .x${r} {` + listCss(40).slice(".w0, .x0 {".length);
        const fp = join(scratch, "wide-deep.css");
        writeFileSync(fp, css);
        const t0 = Date.now();
        const res = checkFile(fp, { tier: "all", config: null });
        const ms = Date.now() - t0;
        assert.ok(ms < budgetMs(15000), `wide-deep.css: hostile nesting checked in ${ms} ms`);
        assert.equal(res.active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").length, 100, "wide-deep.css: every rule's removal is reported");
        rmSync(fp);
      }
    }
  });

  section("audit-1", () => {
    // Round 1 audit hardening regressions (S-01..S-92 + C-04):
    {
      // S-01 & C-04: custom Floor js-object rules run under tier:"floor", coexist with hardcoded-color on same line,
      // and central waivers for custom/* rules load without throwing in runHookStdin and checkTarget.
      const r1Dir = mkdtempSync(join(scratch, "r1-s01-"));
      mkdirSync(join(r1Dir, "src"), { recursive: true });
      mkdirSync(join(r1Dir, ".dsaf"), { recursive: true });
      const s01Cfg = {
        profile: "strict",
        allowFloorWaivers: true,
        customRules: [
          {
            id: "custom/no-ml",
            message: "Use margin-inline-start instead of margin-left.",
            level: "error",
            declaration: { property: "margin-left", sources: ["js-object", "stylesheet", "style-block"] },
          },
          {
            id: "custom/note-border",
            message: "Prefer token borders.",
            level: "note",
            declaration: { property: "border-color", sources: ["stylesheet", "js-object"] },
          },
        ],
      };
      writeFileSync(join(r1Dir, "dsaf.config.json"), JSON.stringify(s01Cfg, null, 2));
      const s01File = join(r1Dir, "src", "Box.tsx");
      const s01Code = 'export const s = { color: "#123456", marginLeft: "8px" };\nexport const C = () => <div style={{ color: "#123456" }} />;\n';
      writeFileSync(s01File, s01Code);
      const s01LoadedCfg = loadConfig(r1Dir);
      const s01FloorRes = checkFile(s01File, { tier: "floor", config: s01LoadedCfg });
      assert.ok(s01FloorRes.active.some((f) => f.ruleId === "custom/no-ml"), "S-01: checkFile tier:floor emits custom Floor js-object finding");
      const s01AllRes = checkFile(s01File, { tier: "all", config: s01LoadedCfg });
      assert.ok(
        s01AllRes.active.some((f) => f.ruleId === "custom/no-ml" && f.line === 1) &&
          s01AllRes.active.some((f) => f.ruleId === "dsaf/style-object-color" && f.line === 1),
        "S-01: non-color js-object rules stay emitted even on hardcoded-color lines"
      );
      const s01SameLineStyled = scanUiContent(
        'import styled from "styled-components";\nexport const C = styled.div`color: #123456;`, s = { color: "#123456", marginLeft: "8px" };\n',
        "SameLine.tsx",
        { tier: "all", config: s01LoadedCfg }
      );
      assert.ok(
        s01SameLineStyled.active.some((f) => f.ruleId === "dsaf/hardcoded-color" && f.line === 2) &&
          s01SameLineStyled.active.some((f) => f.ruleId === "custom/no-ml" && f.line === 2),
        "S-01: dsaf/hardcoded-color on same line must not silence non-color js-object rules"
      );
      const s01Pre = runHookStdin(
        JSON.stringify({ hook_event_name: "PreToolUse", cwd: r1Dir, tool_input: { file_path: s01File, content: s01Code.repeat(2) } }),
        { tier: "floor" }
      );
      assert.match(String(s01Pre.hookSpecificOutput?.additionalContext || ""), /custom\/no-ml/, "S-01: runHookStdin blocks Floor js-object custom rule");

      // S-52: unused-ignore on level:"note" custom rule (ALL_EVALUATED_RULES includes finish tier)
      const s52Css = join(r1Dir, "src", "note.css");
      writeFileSync(s52Css, "/* dsaf-ignore custom/note-border -- reason kept long enough */\n.ok { color: red; }\n");
      const s52Unused = checkFile(s52Css, { tier: "all", config: s01LoadedCfg, stylesheetCustomRules: true, reportUnusedIgnores: true });
      assert.ok(
        s52Unused.unusedIgnores.some((u) => u.targetRuleId === "custom/note-border"),
        "S-52: unused ignore on level:note custom rule is reported"
      );

      // C-04: central .dsaf/waivers.json referencing custom/* rule works in runHookStdin without unknown rule crash
      writeFileSync(
        join(r1Dir, ".dsaf", "waivers.json"),
        JSON.stringify({
          waivers: [
            {
              rule: "custom/no-ml",
              files: ["src/**"],
              reason: "Legacy spacing migrated in next release",
              owner: "web-platform",
              approvedBy: "design-lead",
              expires: new Date(Date.now() + 90 * 86_400_000).toISOString().slice(0, 10), // a Floor waiver ends within 365 days
            },
          ],
        })
      );
      const c04Pre = runHookStdin(
        JSON.stringify({ hook_event_name: "PreToolUse", cwd: r1Dir, tool_input: { file_path: s01File, content: s01Code.repeat(2) } }),
        { tier: "floor" }
      );
      assert.equal(c04Pre.hookSpecificOutput?.permissionDecision, undefined, `C-04: waived custom/* rule does not crash or block runHookStdin: ${JSON.stringify(c04Pre)}`);

      // S-51: MDX <style> block custom declaration rules + fenced code blocks ignored
      const s51Doc = join(r1Dir, "src", "Guide.mdx");
      writeFileSync(s51Doc, "<style>\n.card { margin-left: 8px; }\n</style>\n\n```html\n<style>.ex { margin-left: 4px; }</style>\n```\n");
      const s51Res = checkFile(s51Doc, { tier: "all", config: s01LoadedCfg, stylesheetCustomRules: true });
      assert.deepEqual(
        s51Res.active.filter((f) => f.ruleId === "custom/no-ml").map((f) => f.line),
        [2],
        "S-51: appendCustomStylesheetFindings scans real MDX <style> blocks and ignores fenced examples"
      );
      checkFile(s01File, { tier: "all", config: null });
      syncCustomRules(null);

      // S-02: cache key includes scanTier, f.full/f.kindPath, and toolBuildStamp includes lib/
      const s02Dir = mkdtempSync(join(scratch, "r1-s02-"));
      mkdirSync(join(s02Dir, "src", "stories"), { recursive: true });
      mkdirSync(join(s02Dir, "src", "components"), { recursive: true });
      const s02Cache = join(scratch, "r1-s02-cache");
      writeFileSync(join(s02Dir, "src", "stories", "Btn.tsx"), 'export const Story = () => <button className="bg-red-500">Hi</button>;\n');
      writeFileSync(join(s02Dir, "src", "components", "Btn.tsx"), 'export const Btn = () => <button className="bg-red-500">Hi</button>;\n');
      const s02StoryRes = checkTarget(join(s02Dir, "src", "stories", "Btn.tsx"), { tier: "floor", cacheDir: s02Cache });
      assert.equal(s02StoryRes.active.length, 0, "S-02: story file demotes reflex finding under floor");
      const s02CompRes = checkTarget(join(s02Dir, "src", "components", "Btn.tsx"), { tier: "floor", cacheDir: s02Cache });
      assert.equal(s02CompRes.active.length, 0, "S-02: component file cache must not reuse story scanTier:all reflex findings");

      // S-03 & S-04: extractCssRuleBlocks unclosed (/[, escaped \# / \@
      assert.equal(
        scanUiContent(".a { width: calc(100% - 10px; }\n.b:focus { outline: none; }\n", "s03.css", { tier: "floor" }).active.length,
        1,
        "S-03: unclosed paren with ; recovers for subsequent rule blocks"
      );
      assert.equal(
        scanUiContent(".a { width: calc(100% - 10px }\n.b:focus { outline: none; }\n", "s03-nosemi.css", { tier: "floor" }).active.length,
        1,
        "S-03: unclosed paren without ; still closes block cleanly"
      );
      const s04Blocks = extractCssRuleBlocks(".foo\\#{ outline: none; }\n.bar\\@{ color: red; }\n.baz:focus { outline: none; }");
      assert.equal(s04Blocks.length, 3, "S-04: escaped \\# and \\@ before { do not enter interpDepth");

      // S-05: projectMdxAsAstro regex with quotes/braces in JSX expr and import/export
      const s05Mdx = projectMdxAsAstro('export const r = /[{"}]/;\n\n<Button data-re={/"/} className="focus:outline-none">hi</Button>\n');
      assert.match(s05Mdx, /<Button[^>]*className="focus:outline-none"/, "S-05: MDX regex literals do not scramble tags or export scanning");
      assert.equal(
        scanUiContent('export const r = /[{"}]/;\n\n<Button data-re={/"/} className="focus:outline-none">hi</Button>\n', "s05.mdx", { tier: "floor" }).active.length,
        1,
        "S-05: scanUiContent detects Floor violation after MDX regex literals"
      );

      // S-06: createRelatedFocusIndicatorIndex enforces @media/@supports condition coverage
      assert.equal(
        scanUiContent(
          ".card .btn:focus-visible { outline: none; }\n@media (min-width: 1200px) { .card:focus-within { outline: 2px solid blue; } }\n",
          "s06-media.css",
          { tier: "floor" }
        ).active.length,
        1,
        "S-06: gated @media :focus-within does not cover unconditional outline:none"
      );
      assert.equal(
        scanUiContent(
          "@media (min-width: 1200px) { .card .btn:focus-visible { outline: none; } .card:focus-within { outline: 2px solid blue; } }\n",
          "s06-same-media.css",
          { tier: "floor" }
        ).active.length,
        0,
        "S-06: matching @media condition covers related :focus-within"
      );
      assert.equal(
        scanUiContent(
          ".btn { outline: 2px solid var(--bd); }\n.btn:focus-visible { outline: none; }\n@media (prefers-color-scheme: dark) { .btn:focus-visible { --bd: white; } }\n",
          "s06-var-media.css",
          { tier: "floor" }
        ).active.length,
        1,
        "S-06: @media custom prop setter does not cover unconditional outline:none"
      );

      // S-07: linear scanTwHashVariantSpans on hostile bracket-quote patterns & nested hashes
      const s07t0 = Date.now();
      assert.deepEqual(scanTwHashVariantSpans("# " + "![[]".repeat(16000)), []);
      assert.deepEqual(scanTwHashVariantSpans('[[:x "y"'.repeat(2000)), []);
      assert.ok(Date.now() - s07t0 < budgetMs(500), "S-07: scanTwHashVariantSpans stays linear");
      assert.deepEqual(scanTwHashVariantSpans("foo[:[#x]:"), [[5, 10]]);
      assert.deepEqual(scanTwHashVariantSpans("group-[:has(#x)]/card:text-red-500"), [[0, 22]]);

      // S-23: runHookStdin vendored globs & trustVendoredMarkers pre-edit/post-edit
      const s23Dir = mkdtempSync(join(scratch, "r1-s23-"));
      mkdirSync(join(s23Dir, "src", "vendor"), { recursive: true });
      writeFileSync(join(s23Dir, "dsaf.config.json"), JSON.stringify({ profile: "strict", vendored: ["src/vendor/**"], trustVendoredMarkers: true }));
      const s23VendFile = join(s23Dir, "src", "vendor", "Widget.tsx");
      const s23BadContent = 'export const W = () => <button className="outline-none">x</button>;\n';
      writeFileSync(s23VendFile, s23BadContent);
      assert.equal(
        runHookStdin(JSON.stringify({ hook_event_name: "PreToolUse", cwd: s23Dir, tool_input: { file_path: s23VendFile, content: s23BadContent.repeat(2) } }), { tier: "floor" }).hookSpecificOutput?.permissionDecision,
        undefined,
        "S-23: runHookStdin pre-edit demotes vendored config match"
      );
      assert.equal(
        runHookStdin(JSON.stringify({ hook_event_name: "PostToolUse", cwd: s23Dir, tool_input: { file_path: s23VendFile, content: s23BadContent } }), { tier: "floor" }).hookSpecificOutput,
        undefined,
        "S-23: runHookStdin post-edit demotes vendored config match"
      );
      assert.equal(
        runHookStdin(JSON.stringify({ hook_event_name: "PreToolUse", cwd: s23Dir, tool_input: { file_path: s23VendFile, content: s23BadContent.repeat(2) } }), { tier: "floor", gateVendored: true }).hookSpecificOutput?.permissionDecision,
        "deny",
        "S-23: gateVendored:true still blocks vendored file"
      );
      const s23MarkerFile = join(s23Dir, "src", "Gen.tsx");
      const s23GenContent = "/* @generated */\n" + s23BadContent;
      writeFileSync(s23MarkerFile, s23BadContent);
      assert.equal(
        runHookStdin(JSON.stringify({ hook_event_name: "PreToolUse", cwd: s23Dir, tool_input: { file_path: s23MarkerFile, content: s23GenContent.repeat(2) } }), { tier: "floor" }).hookSpecificOutput?.permissionDecision,
        undefined,
        "S-23: pre-edit uses proposed content marker under trustVendoredMarkers:true"
      );

      // S-24: linear runtime on ReDoS inputs (disabled attr spaces & TS metadata spaces)
      const s24t0 = Date.now();
      scanUiContent(`.btn:not([aria-disabled=true${" ".repeat(35000)}:hover { color: red; }\n`, "s24-css.css", { tier: "all" });
      scanUiContent(`export const metadata: Metadata${" ".repeat(30000)}\n<html><head></head></html>\n`, "s24-meta.tsx", { tier: "floor" });
      assert.ok(Date.now() - s24t0 < budgetMs(1500), "S-24: adversarial whitespace does not trigger O(N^2) backtracking");

      // S-25: no false positives on ternaries or quoted strings in JSX style={{}}
      const s25Code = [
        'import { Button } from "@acme/ui";',
        'export const A = ({ active, color, rtl, marginLeft }: any) => (',
        '  <Button style={active ? color : "0px"} />',
        ');',
        'export const B = ({ rtl, marginLeft }: any) => (',
        '  <div dir="rtl" style={{ marginLeft: rtl\n ? marginLeft\n : "0px", content: \'"background: red"\' }} />',
        ');',
        'export const C = () => <Button style={{ content: \'"color: red"\' }} />;',
      ].join("\n");
      const s25Res = scanUiContent(s25Code, "s25.tsx", { tier: "all", rtl: true });
      assert.equal(
        s25Res.active.filter((f) => f.ruleId === "dsaf/no-component-color-override").length,
        0,
        "S-25: ternary expr and quoted string inside style={} must not trigger no-component-color-override"
      );
      assert.equal(
        s25Res.active.filter((f) => f.ruleId === "dsaf/no-physical-properties").length,
        1,
        "S-25: multiline ternary inside style={{ marginLeft: ... }} reports only the property key once"
      );

      // S-26: scanCssMotionAndPartReflex inspects all durations in comma-separated list
      const s26Bad = scanUiContent(":root { --motion-fast: 120ms; }\n.a { transition: opacity 0s, transform 300ms; }\n", "s26.css", { tier: "reflex" });
      assert.ok(s26Bad.active.some((f) => f.ruleId === "dsaf/motion-raw-timing"), "S-26: second non-zero transition duration triggers motion-raw-timing");
      const s26Ok = scanUiContent(":root { --motion-fast: 120ms; }\n.a { transition: opacity 0s, transform 1ms; }\n", "s26-ok.css", { tier: "reflex" });
      assert.ok(!s26Ok.active.some((f) => f.ruleId === "dsaf/motion-raw-timing"), "S-26: <=1ms transitions remain exempt");

      // S-27: hidden / notRendered landmarks & headings skipped
      const s27Html = '<!doctype html><html lang="en"><head><title>T</title></head><body><main><h1>Top</h1><h3 hidden>H</h3><div aria-hidden="true"><h3>H</h3><nav><ul></ul></nav><nav><ul></ul></nav></div><h3 style="display:none">H</h3></main></body></html>\n';
      const s27Res = scanUiContent(s27Html, "s27.html", { tier: "all" });
      assert.equal(
        s27Res.active.filter((f) => f.ruleId === "dsaf/a11y-heading-order" || f.ruleId === "dsaf/a11y-landmark-main").length,
        0,
        "S-27: hidden and aria-hidden headings/navs are skipped"
      );

      // S-28: Svelte class:outline-none respects companion classes and peer siblings
      assert.equal(
        scanUiContent(
          '<button class="my-ring" class:outline-none={active}>Go</button>\n<style>.my-ring:focus-visible { outline: 2px solid blue; }</style>\n',
          "s28-companion.svelte",
          { tier: "floor" }
        ).counts.floor,
        0,
        "S-28: Svelte class:outline-none sees companion class indicator"
      );
      assert.equal(
        scanUiContent(
          '<div><input class="peer" class:outline-none={active} aria-label="X" /><span class="peer-focus:ring-2" /></div>\n',
          "s28-peer.svelte",
          { tier: "floor" }
        ).counts.floor,
        0,
        "S-28: Svelte class:outline-none sees peer sibling indicator"
      );
      assert.equal(
        scanUiContent('<button class:outline-none={active}>Go</button>\n', "s28-bad.svelte", { tier: "floor" }).counts.floor,
        1,
        "S-28: naked Svelte class:outline-none still fails Floor"
      );

      // S-30: stacked relational focus variants push earlier relScope to condPrefixes
      assert.deepEqual(
        [...splitTailwindVariants("group-focus:peer-focus:ring-2").condPrefixes],
        ["group-focus"],
        "S-30: earlier relational variant preserved in condPrefixes"
      );
      assert.equal(
        scanUiContent('<input aria-label="X" className="peer-focus-within:outline-none group-focus:peer-focus-within:ring-2" />\n', "s30-bad.tsx", { tier: "floor" }).counts.floor,
        1,
        "S-30: peer-focus-within removal is NOT covered by group-focus:peer-focus-within replacement"
      );
      assert.equal(
        scanUiContent('<input aria-label="X" className="group-focus:peer-focus:outline-none group-focus:peer-focus:ring-2" />\n', "s30-ok.tsx", { tier: "floor" }).counts.floor,
        0,
        "S-30: identical stacked relational variants match and cover"
      );

      // S-31: zero-alpha bg-* indicators do not pass outline-none
      assert.equal(
        scanUiContent(
          [
            '<button className="outline-none focus:bg-red-500/0%">1</button>',
            '<button className="outline-none focus:bg-red-500/0.0">2</button>',
            '<button className="outline-none focus:bg-red-500/[.0]">3</button>',
            '<button className="outline-none focus:bg-[#0000]">4</button>',
            '<button className="outline-none focus:bg-[rgba(0,0,0,0)]">5</button>',
            '<button className="outline-none focus:bg-[transparent]">6</button>',
          ].join("\n"),
          "s31-bad.tsx",
          { tier: "floor" }
        ).counts.floor,
        6,
        "S-31: transparent and zero-alpha bg-* focus utilities fail Floor"
      );
      assert.equal(
        scanUiContent('<button className="outline-none focus:bg-blue-600/20">Ok</button>\n', "s31-ok.tsx", { tier: "floor" }).counts.floor,
        0,
        "S-31: non-zero bg-*/20 passes Floor"
      );

      // S-32: bare border-* focus color over border-0 border-b
      assert.equal(
        analyzeTailwindOutline("outline-none border-0 border-b focus:border-blue-500").naked,
        false,
        "S-32: bare focus:border-blue-500 is visible on underlined border-0 border-b"
      );
      assert.equal(
        analyzeTailwindOutline("outline-none border-0 focus:border-blue-500").naked,
        true,
        "S-32: bare focus:border-blue-500 with no border width fails Floor"
      );

      // S-33: video autoplay controls edge cases
      assert.equal(
        scanUiContent('<video autoPlay controls={""} src="v.mp4"><track kind="captions" /></video>\n', "s33-empty.tsx", { tier: "floor" }).active.filter((f) => f.ruleId === "dsaf/no-autoplay-unmuted").length,
        1,
        "S-33: controls={\"\"} does not exempt autoplay"
      );
      assert.equal(
        scanUiContent('<template><video autoplay :controls="true" src="/v.mp4"><track kind="captions" /></video></template>\n', "s33-vue.vue", { tier: "floor" }).active.filter((f) => f.ruleId === "dsaf/no-autoplay-unmuted").length,
        0,
        "S-33: Vue :controls=\"true\" exempts autoplay"
      );
      assert.equal(
        scanUiContent('<video title="İİ" autoplay src="v.mp4#t=0,2"><track src="cap.vtt" kind="captions" /></video>\n', "s33-track.html", { tier: "floor" }).counts.floor,
        0,
        "S-33: UTF-16 case expansion and <track src> do not cause false positive"
      );

      // S-34: Svelte class:list={expr} is not parsed as Astro class:list
      assert.equal(
        scanUiContent('<div tabIndex={0} class:list={items.includes("outline-none")} />\n', "s34.svelte", { tier: "floor" }).counts.floor,
        0,
        "S-34: Svelte class:list directive expression ignored"
      );

      // S-35: unguarded ternary comparison `< ... ? ... : ... > (` is not skipped as TS generic call args
      assert.equal(
        scanUiContent('<div tabIndex={0} className={a < b ? "focus:outline-none" : c > ("focus:ring-2")} />\n', "s35.tsx", { tier: "floor" }).counts.floor,
        1,
        "S-35: comparison ternary outside TS generic still reports focus:outline-none"
      );

      // S-36: enclosingHelperArgs handles parens inside quoted sibling args
      assert.equal(
        scanUiContent(
          'const btn = cva("outline-none", { variants: { v: { a: "focus-visible:ring-2" } }, defaultVariants: { v: "a" } });\nconst x = cn(":)", btn({ v: null }), "focus-visible:ring-4");\n',
          "s36.tsx",
          { tier: "floor" }
        ).counts.floor,
        0,
        "S-36: cn(\":)\", ...) finds focus-visible:ring-4 sibling despite paren inside string"
      );

      // S-37: CSS relative color syntax outer alpha=1 masks inner origin alpha=0
      assert.equal(hasZeroAlphaColor("rgb(from rgb(255 0 0 / 0) r g b / 1)"), false, "S-37: outer alpha 1 is visible");
      assert.equal(hasZeroAlphaColor("rgb(from rgb(255 0 0 / 1) r g b / 0)"), true, "S-37: outer alpha 0 is invisible");

      // S-38: vwCalcSubtractsGutter evaluates nested calc() math
      assert.equal(
        scanUiContent(".a { max-width: calc(100vw - calc(0 * 100px)); }\n.b { max-width: calc(100vw - calc(2rem / 100)); }\n", "s38-bad.css", { tier: "floor" }).counts.floor,
        2,
        "S-38: nested calc zero/fractional gutters do not exempt 100vw"
      );
      assert.equal(
        scanUiContent(".c { max-width: calc(100vw - calc(2 * 16px)); }\n", "s38-ok.css", { tier: "floor" }).counts.floor,
        0,
        "S-38: >=24px nested product gutter exempts 100vw"
      );

      // S-39: token-role-mismatch handles double-spaces, newlines, and on-* inverted pairs
      assert.equal(
        scanUiContent('<div className="bg-foreground  text-background" />\n<div className="bg-foreground\n  text-background" />\n<button className="bg-on-primary text-primary">Go</button>\n', "s39-ok.tsx", { tier: "reflex" }).active.filter((f) => f.ruleId === "dsaf/token-role-mismatch").length,
        0,
        "S-39: double-space, newline, and on-* inverted pairs exempt token-role-mismatch"
      );
      assert.equal(
        scanUiContent('<button className="bg-on-primary">Bad</button>\n', "s39-bad.tsx", { tier: "reflex" }).active.filter((f) => f.ruleId === "dsaf/token-role-mismatch").length,
        1,
        "S-39: unpaired bg-on-primary still fails token-role-mismatch"
      );

      // S-46: @container headers without style(...) masked against hardcoded-color
      assert.equal(
        scanUiContent("@container #fff (min-width: 1px) { .a { color: var(--fg); } }\n", "s46-ok.css", { tier: "reflex" }).active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length,
        0,
        "S-46: @container name/query without style() does not emit hardcoded-color"
      );
      assert.equal(
        scanUiContent("@container style(color: #ff0000) { .a { color: var(--fg); } }\n", "s46-bad.css", { tier: "reflex" }).active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length,
        1,
        "S-46: @container style(...) still flags hardcoded hex"
      );

      // S-81 & S-83: UTF-16 LE BOM decoding in runHookStdin, discoverExternalDsCss, buildProjectCompanionIndex + realpath dedupe
      const u16Dir = mkdtempSync(join(scratch, "r1-u16-"));
      const utf16Le = (str) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(str, "utf16le")]);
      const ds1 = join(u16Dir, "ds.css");
      const ds1Link = join(u16Dir, "ds-link.css");
      writeFileSync(ds1, utf16Le(".focus-ring:focus-visible { outline: 2px solid #005fcc; }\n"));
      const ds1SymOk = trySymlink(ds1, ds1Link);
      const extBlocks = discoverExternalDsCss(u16Dir, ds1SymOk ? [ds1, ds1Link] : [ds1]);
      assert.equal(extBlocks.length, 1, "S-83: realpath deduping prevents duplicate external DS blocks and decodes UTF-16 BOM");
      const compRes = buildProjectCompanionIndex([{ rel: "ds.css", full: ds1 }]);
      assert.equal(compRes.files, 1);
      assert.ok(compRes.rows.some(([n]) => n === "focus-ring"), "S-83: companion index decodes UTF-16 LE BOM stylesheet");
      const u16EditTarget = join(u16Dir, "edit.css");
      writeFileSync(u16EditTarget, utf16Le(".a:focus { outline: none; }\n"));
      const u16EditHook = runHookStdin(
        JSON.stringify({ hook_event_name: "PreToolUse", cwd: u16Dir, tool_input: { file_path: u16EditTarget, old_string: ".a:focus { outline: none; }", new_string: ".b:focus { outline: none; }" } }),
        { tier: "floor" }
      );
      assert.equal(u16EditHook.hookSpecificOutput?.permissionDecision, "deny", "S-81: UTF-16 LE BOM disk file edited cleanly in pre-edit hook");
      const u16OkHook = runHookStdin(
        JSON.stringify({ hook_event_name: "PreToolUse", cwd: u16Dir, tool_input: { file_path: u16EditTarget, old_string: ".a:focus { outline: none; }", new_string: ".a:focus-visible { outline: 2px solid #005fcc; }" } }),
        { tier: "floor" }
      );
      assert.equal(u16OkHook.hookSpecificOutput?.permissionDecision, undefined, "S-81: UTF-16 LE BOM disk file edit to compliant CSS succeeds cleanly");
      const binFile = join(u16Dir, "bad.css");
      writeFileSync(binFile, Buffer.from([0x00, 0x01, 0x02, 0x03]));
      const binHook = runHookStdin(
        JSON.stringify({ hook_event_name: "PreToolUse", cwd: u16Dir, tool_input: { file_path: binFile, old_string: "a", new_string: "b" } }),
        { tier: "floor" }
      );
      assert.equal(binHook.hookSpecificOutput?.permissionDecision, "deny", "S-81: binary file fails closed in pre-edit hook");

      // S-82: Less #namespace with mixin AND real rule preserves #namespace selector
      assert.equal(
        scanUiContent("#ns {\n  .m(@a: 1) { color: @a; }\n  .btn:focus { outline: none; }\n}\n#ns .btn:focus-visible { outline: 2px solid blue; }\n", "s82.less", { tier: "floor" }).counts.floor,
        0,
        "S-82: Less #namespace containing real CSS preserves #ns for focus matching"
      );

      // S-84: multiline template interpolation inside Tailwind/CSS brackets resets bracket depth
      assert.equal(
        scanUiContent('const C = styled.div`background: [${x}\ncolor]; color: #123456;`;\n', "s84.tsx", { tier: "reflex" }).active.some((f) => f.ruleId === "dsaf/hardcoded-color"),
        true,
        "S-84: multiline ${...} in template handles bracket state without crashing or hiding colors"
      );

      // S-91: document-order td headers + HTML first-seen attribute precedence
      const s91Order = scanUiContent(
        '<!doctype html><html lang="en"><head><title>T</title></head><body><main><table><tr><th id="a">A</th></tr><tr><td headers="m1">1</td></tr><tr><td headers="m2">2</td></tr></table></main></body></html>\n',
        "s91.html",
        { tier: "all" }
      ).active.filter((f) => f.ruleId === "dsaf/a11y-td-headers-attr");
      assert.deepEqual(
        s91Order.map((f) => f.message),
        [s91Order[0]?.message, s91Order[1]?.message].sort(() => 0),
        "S-91: td headers reports in document order"
      );
      assert.ok(String(s91Order[0]?.message || "").includes("m1") && String(s91Order[1]?.message || "").includes("m2"), "S-91: earlier missing header m1 emitted before m2");
      assert.equal(
        scanUiContent('<div aria-hidden="true" aria-hidden="false"><h1></h1></div>\n', "s91-html.html", { tier: "floor" }).active.filter((f) => f.ruleId === "dsaf/a11y-heading-has-content").length,
        0,
        "S-91: duplicate HTML attributes follow first-wins semantics"
      );
      assert.equal(
        scanUiContent('export const A = () => <div aria-hidden="true" aria-hidden="false"><h1></h1></div>;\n', "s91-jsx.tsx", { tier: "floor" }).active.filter((f) => f.ruleId === "dsaf/a11y-heading-has-content").length,
        1,
        "S-91: duplicate JSX props follow last-wins semantics"
      );

      // S-92: off-scale-font-size.mjs uses filtered scale for scaleClass (not component var exact match)
      const fsRule = registeredRules().find((r) => r.meta.id === "dsaf/off-scale-font-size");
      const fsReports = [];
      const fsVis = fsRule.create({
        filePath: "Card.css",
        scales: {
          fontSizes: [
            { name: "--text-sm", value: "12px", px: 12 },
            { name: "--text-md", value: "16px", px: 16 },
            { name: "--text-lg", value: "20px", px: 20 },
            { name: "--card-font-size", value: "13px", px: 13 },
          ],
        },
        report: (rep) => fsReports.push(rep),
      });
      fsVis.declaration({ property: "font-size", value: "13px", line: 3 });
      assert.equal(fsReports.length, 1);
      assert.equal(fsReports[0].scale?.scaleClass, "near", "S-92: component font-size var excluded from reported scaleClass");
    }
  });

  section("audit-2", () => {
    // Round 2 audit hardening regressions (S2-01..S2-13, S2-23, S2-24, R2-10):
    {
      // S2-01: linear time on unclosed url( in extractCssRuleBlocks and extractAtApplyStatements
      const s201t0 = Date.now();
      assert.deepEqual(extractCssRuleBlocks("url(".repeat(15000)), []);
      assert.equal(extractAtApplyStatements(".a { @apply " + "url(".repeat(10000)).length, 1);
      assert.ok(Date.now() - s201t0 < budgetMs(1000), "S2-01: unclosed url( scans in linear time");
      assert.deepEqual(
        extractCssRuleBlocks(".a { background: url(foo; }\n.b { background: url(bar); }\n.c:focus { outline: none; }").map((b) => b.resolvedSelector),
        [".a", ".b", ".c:focus"],
        "S2-01: unclosed url( preserves subsequent closed url() and rule blocks"
      );

      // S2-02: UTF-16 LE BOM vendored/generated markers in runHookStdin PostToolUse and checkTarget
      const s202Dir = mkdtempSync(join(scratch, "r2-s202-"));
      const utf16Le = (str) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(str, "utf16le")]);
      writeFileSync(join(s202Dir, "dsaf.config.json"), JSON.stringify({ profile: "strict", trustVendoredMarkers: true }));
      const s202File = join(s202Dir, "Gen.tsx");
      writeFileSync(s202File, utf16Le('/* @generated */\nexport const U = () => <img src="/a.png" />;\n'));
      assert.deepEqual(
        runHookStdin(JSON.stringify({ hook_event_name: "PostToolUse", cwd: s202Dir, tool_input: { file_path: s202File } }), { tier: "all" }),
        {},
        "S2-02: PostToolUse decodes UTF-16 LE BOM @generated marker and demotes finding"
      );
      const s202Cfg = loadConfig(s202Dir);
      assert.equal(checkTarget(s202Dir, { tier: "floor", dsCss: false, config: s202Cfg }).counts.floor, 0, "S2-02: checkTarget demotes UTF-16 BOM @generated file");
      assert.equal(checkTarget(s202Dir, { tier: "floor", dsCss: false, config: s202Cfg, gateVendored: true }).counts.floor, 1, "S2-02: gateVendored:true still gates UTF-16 BOM @generated file");

      // S2-04: scanUiContent syncs options.config.customRules cleanly across calls
      const crA = [{ id: "custom/no-bad", message: "No data-bad.", level: "error", element: { name: "button", attributes: [{ name: "data-bad", present: true }] } }];
      const crB = [{ id: "custom/no-evil", message: "No data-evil.", level: "error", element: { name: "button", attributes: [{ name: "data-evil", present: true }] } }];
      syncCustomRules(null);
      const s204A = scanUiContent('<button data-bad="1" />', "A.tsx", { tier: "all", config: { customRules: crA } });
      assert.ok(s204A.active.some((f) => f.ruleId === "custom/no-bad"), "S2-04: scanUiContent syncs config.customRules without prior syncCustomRules");
      const s204B = scanUiContent('<button data-bad="1" data-evil="1" />', "A.tsx", { tier: "all", config: { customRules: crB } });
      assert.deepEqual(
        s204B.active.filter((f) => f.ruleId.startsWith("custom/")).map((f) => f.ruleId),
        ["custom/no-evil"],
        "S2-04: switching options.config replaces previous customRules without stale rules"
      );
      const s204C = scanUiContent('<button data-bad="1" data-evil="1" />', "A.tsx", { tier: "all", config: null });
      assert.equal(s204C.active.filter((f) => f.ruleId.startsWith("custom/")).length, 0, "S2-04: config:null clears customRules");

      // S2-05: appendCustomStylesheetFindings skips JSX-commented <style> in .mdx and .astro
      const s205Dir = mkdtempSync(join(scratch, "r2-s205-"));
      const s205Cfg = {
        path: join(s205Dir, "dsaf.config.json"),
        customRules: [{ id: "custom/no-magenta", message: "No magenta.", level: "warn", declaration: { property: "color", value: "magenta", sources: ["style-block"] } }],
      };
      writeFileSync(s205Cfg.path, JSON.stringify({ customRules: s205Cfg.customRules }));
      const s205Mdx = join(s205Dir, "Doc.mdx");
      const s205Astro = join(s205Dir, "Comp.astro");
      writeFileSync(s205Mdx, "{/* <style>.fake { color: magenta; }</style> */}\n<style>\n.real { color: magenta; }\n</style>\n");
      writeFileSync(s205Astro, "---\nconst s = '<style>.fm { color: magenta; }</style>';\n---\n{/* <style>.fake { color: magenta; }</style> */}\n<style>\n.real { color: magenta; }\n</style>\n");
      assert.deepEqual(
        checkFile(s205Mdx, { tier: "all", config: loadConfig(s205Dir), stylesheetCustomRules: true }).active.filter((f) => f.ruleId === "custom/no-magenta").map((f) => f.line),
        [3],
        "S2-05: MDX ignores JSX-commented <style> and reports real <style>"
      );
      assert.deepEqual(
        checkFile(s205Astro, { tier: "all", config: loadConfig(s205Dir), stylesheetCustomRules: true }).active.filter((f) => f.ruleId === "custom/no-magenta").map((f) => f.line),
        [6],
        "S2-05: Astro ignores frontmatter and JSX-commented <style> and reports real <style>"
      );
      syncCustomRules(null);

      // S2-06: Object.prototype keys in style={{}} do not trigger dsaf/no-physical-properties
      assert.equal(
        scanUiContent('<div dir="rtl" style={{ toString: "x", constructor: "y", hasOwnProperty: "z" }} />', "s206.jsx", { tier: "reflex", rtl: true }).active.filter((f) => f.ruleId === "dsaf/no-physical-properties").length,
        0,
        "S2-06: Object.prototype property names do not emit false RTL findings"
      );
      assert.equal(
        scanUiContent('<div dir="rtl" style={{ marginLeft: "4px" }} />', "s206-bad.jsx", { tier: "reflex", rtl: true }).active.filter((f) => f.ruleId === "dsaf/no-physical-properties").length,
        1,
        "S2-06: real physical style property still emits RTL finding"
      );

      // S2-07: runHookStdin ignores and customRules work across symlinked workspace aliases
      const s207Base = mkdtempSync(join(scratch, "r2-s207-"));
      const s207Real = join(s207Base, "real");
      const s207Link = join(s207Base, "alias");
      mkdirSync(join(s207Real, "ignored"), { recursive: true });
      mkdirSync(join(s207Real, "src"), { recursive: true });
      if (trySymlink(s207Real, s207Link, "dir")) {
        writeFileSync(join(s207Real, "dsaf.config.json"), JSON.stringify({ ignores: ["ignored/**"] }));
        const s207IgnFile = join(s207Link, "ignored", "bad.jsx");
        const s207SrcFile = join(s207Link, "src", "bad.jsx");
        const s207Bad = 'export const C = () => <div onClick={() => {}} />;\n';
        writeFileSync(join(s207Real, "ignored", "bad.jsx"), s207Bad);
        writeFileSync(join(s207Real, "src", "bad.jsx"), s207Bad);
        assert.deepEqual(
          runHookStdin(JSON.stringify({ hook_event_name: "PostToolUse", cwd: realpathSync(s207Real), tool_input: { file_path: s207IgnFile } }), { tier: "all" }),
          {},
          "S2-07: symlink alias file_path honors ignores from realpath cwd"
        );
        assert.equal(
          runHookStdin(JSON.stringify({ hook_event_name: "PreToolUse", cwd: realpathSync(s207Real), tool_input: { file_path: s207SrcFile, content: s207Bad } }), { tier: "all" }).hookSpecificOutput?.permissionDecision,
          "deny",
          "S2-07: non-ignored file via symlink alias still gated"
        );
      }

      // S2-08: maskCssUrlsAndHeaders preserves #colors inside #{...} and ${...} in selector headers
      assert.deepEqual(
        scanUiContent(".btn-#{fn(#ff0000)} {\n  color: var(--fg);\n}\n", "s208.scss", { tier: "all" }).active.filter((f) => f.ruleId === "dsaf/hardcoded-color").map((f) => f.line),
        [1],
        "S2-08: SCSS #{...} color in selector header is flagged"
      );
      assert.deepEqual(
        scanUiContent("styled.div`\n  ${fn(`#112233`)} #real {\n    color: var(--fg);\n  }\n`;\n", "s208.tsx", { tier: "all" }).active.filter((f) => f.ruleId === "dsaf/hardcoded-color").map((f) => f.line),
        [2],
        "S2-08: CSS-in-JS ${...} color before #id selector is flagged while #real is masked"
      );
      assert.equal(
        scanUiContent("#real {\n  color: var(--fg);\n}\n", "s208-clean.scss", { tier: "all" }).active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length,
        0,
        "S2-08: plain #id selector stays clean"
      );

      // S2-09: looping video with <=3s #t= fragment still fails dsaf/no-autoplay-unmuted
      assert.equal(
        scanUiContent('<video autoplay loop src="clip.mp4#t=0,1" />', "s209.html", { tier: "all" }).active.filter((f) => f.ruleId === "dsaf/no-autoplay-unmuted").length,
        1,
        "S2-09: video with autoplay + loop + short #t= fragment fails Floor"
      );
      assert.equal(
        scanUiContent('<video autoPlay loop={false} src="clip.mp4#t=0,1" />', "s209.jsx", { tier: "all" }).active.filter((f) => f.ruleId === "dsaf/no-autoplay-unmuted").length,
        0,
        "S2-09: loop={false} keeps <=3s #t= exemption"
      );

      // S2-10: CSS Color 5 relative color syntax in style-object-color and named-color
      assert.equal(colorLiteralIn("rgb(from rgb(255 0 0) r g b / var(--a))"), "rgb(255 0 0)");
      assert.equal(colorLiteralIn("rgb(from var(--c) r g b / 0.5)"), null);
      assert.equal(
        scanUiContent('export const s = { color: "rgb(from rgb(255 0 0) r g b / var(--a))", padding: "8px" };\n', "s210.ts", { tier: "all" }).active.filter((f) => f.ruleId === "dsaf/style-object-color").length,
        1,
        "S2-10: style-object-color finds nested color inside token-bearing relative color"
      );
      assert.deepEqual(namedColorsInValue("rgb(from red r g b)").map((x) => x.word), ["red"]);
      assert.deepEqual(namedColorsInValue("oklch(from rebeccapurple l c h)").map((x) => x.word), ["rebeccapurple"]);
      assert.deepEqual(namedColorsInValue("rgb(from var(--fg) r g b)"), []);

      // S2-11: Svelte {#if}/{:else} and Vue v-if/v-else branch guards in a11y-meta-refresh
      assert.equal(
        scanUiContent("<head>\n{#if a}\n<meta http-equiv=\"refresh\" content=\"0\" />\n{:else}\n<meta http-equiv=\"refresh\" content=\"10\" />\n{/if}\n</head>\n", "s211.svelte", { tier: "all" }).active.filter((f) => f.ruleId === "dsaf/a11y-meta-refresh").length,
        1,
        "S2-11: Svelte {:else} branch with delayed meta refresh is reported"
      );
      assert.equal(
        scanUiContent("<template><head><meta v-if=\"a\" http-equiv=\"refresh\" content=\"0\" /><meta v-else http-equiv=\"refresh\" content=\"10\" /></head></template>\n", "s211.vue", { tier: "all" }).active.filter((f) => f.ruleId === "dsaf/a11y-meta-refresh").length,
        1,
        "S2-11: Vue v-else branch with delayed meta refresh is reported"
      );
      assert.equal(
        scanUiContent("<head>\n{#if a}\n<meta http-equiv=\"refresh\" content=\"0\" />\n{:else}\n<meta http-equiv=\"refresh\" content=\"0;url=/b\" />\n{/if}\n</head>\n", "s211-ok.svelte", { tier: "all" }).active.filter((f) => f.ruleId === "dsaf/a11y-meta-refresh").length,
        0,
        "S2-11: Svelte exclusive 0-delay branches stay clean"
      );

      // S2-12: unclosed ( or [ in CSS selector / @media prelude recovers for blocks inside and after
      assert.equal(
        scanUiContent("@media (min-width: 10px { .a { outline: none; } }\n.b:focus { outline: none; }\n", "s212-media.css", { tier: "floor" }).counts.floor,
        2,
        "S2-12: unclosed ( in @media prelude still checks inner and subsequent rules"
      );
      assert.equal(
        scanUiContent(".a:is(.x { color: red; }\n.b:focus { outline: none; }\n", "s212-sel.css", { tier: "floor" }).counts.floor,
        1,
        "S2-12: unclosed ( in selector recovers for subsequent rules"
      );
      assert.equal(
        scanUiContent("[data-x=1 { .a { outline: none; } }\n.b:focus { outline: none; }\n", "s212-brk.css", { tier: "floor" }).counts.floor,
        2,
        "S2-12: unclosed [ in selector recovers for inner and subsequent rules"
      );

      // S2-23: a11y-no-duplicate-id emits unresolved-component qualifier regardless of element order
      const s223 = scanUiContent('<div id="x" /><UnknownBox id="x" />', "s223.jsx", { tier: "all" }).active.filter((f) => f.ruleId === "dsaf/a11y-no-duplicate-id");
      assert.equal(s223.length, 1);
      assert.match(s223[0].message, /<UnknownBox>.*could not read/, "S2-23: native-before-component duplicate id includes unresolved component qualifier");

      // S2-24: startCheckTarget enforces locked gateVendored
      const s224Dir = mkdtempSync(join(scratch, "r2-s224-"));
      writeFileSync(join(s224Dir, "dsaf.config.json"), JSON.stringify({ gateVendored: false, locked: ["gateVendored"] }));
      writeFileSync(join(s224Dir, "a.css"), "/* @generated */\n.a { color: #112233; }\n");
      const s224Cfg = loadConfig(s224Dir);
      assert.throws(() => checkTarget(s224Dir, { gateVendored: true, dsCss: false, config: s224Cfg }), /gateVendored/, "S2-24: locked gateVendored rejects conflicting option");
      assert.equal(checkTarget(s224Dir, { gateVendored: false, dsCss: false, config: s224Cfg }).counts.floor, 0, "S2-24: matching gateVendored:false succeeds");

      // R2-10: installAgentHook deduplicates slot entries
      const r210Dir = mkdtempSync(join(scratch, "r2-r210-"));
      mkdirSync(join(r210Dir, ".claude"), { recursive: true });
      mkdirSync(join(r210Dir, ".cursor"), { recursive: true });
      mkdirSync(join(r210Dir, ".codex"), { recursive: true });
      writeFileSync(
        join(r210Dir, ".claude", "settings.json"),
        JSON.stringify({
          hooks: {
            PostToolUse: [
              { matcher: "Edit|Write", hooks: [{ type: "command", command: 'npx -y "@cyberskill/dsaf@0.9.1" hook stdin' }, { type: "command", command: "echo user-hook" }] },
              { matcher: "Edit|Write", hooks: [{ type: "command", command: `npx -y @cyberskill/dsaf@${CI_REPORT_VERSION} hook stdin` }] },
            ],
          },
        })
      );
      installAgentHook({ agent: "claude", dir: r210Dir, gate: "post-edit" });
      installAgentHook({ agent: "claude", dir: r210Dir, gate: "post-edit" });
      const r210Claude = JSON.parse(readFileSync(join(r210Dir, ".claude", "settings.json"), "utf8"));
      assert.equal(r210Claude.hooks.PostToolUse.length, 1, "R2-10: Claude PostToolUse deduplicated to 1 entry");
      assert.deepEqual(
        r210Claude.hooks.PostToolUse[0].hooks.map((h) => h.command),
        [`npx -y "@cyberskill/dsaf@${CI_REPORT_VERSION}" hook stdin`, "echo user-hook"],
        "R2-10: Claude PostToolUse updates quoted spec and preserves user hook"
      );
      writeFileSync(
        join(r210Dir, ".cursor", "hooks.json"),
        JSON.stringify({
          version: 1,
          hooks: {
            postToolUse: [
              { type: "command", command: 'npx -y "@cyberskill/dsaf@0.9.1" hook stdin --format cursor', matcher: "Write", timeout: 5 },
              { type: "command", command: "echo cursor-user", matcher: "Write", timeout: 5 },
              { type: "command", command: agentHookCommand("cursor"), matcher: "Write", timeout: 5 },
            ],
          },
        })
      );
      installAgentHook({ agent: "cursor", dir: r210Dir, gate: "post-edit" });
      const r210Cursor = JSON.parse(readFileSync(join(r210Dir, ".cursor", "hooks.json"), "utf8"));
      assert.deepEqual(
        r210Cursor.hooks.postToolUse.map((e) => e.command),
        [`npx -y "@cyberskill/dsaf@${CI_REPORT_VERSION}" hook stdin --format cursor`, "echo cursor-user"],
        "R2-10: Cursor postToolUse deduplicates DSAF entries and keeps user hook"
      );
    }
  });

  section("audit-3", () => {
    // Round 3 audit regressions (S3-05, S3-06, S3-07, S3-12, R3-17):
    {
      const dirSymType = process.platform === "win32" ? "junction" : "dir";

      // S3-05: subdir dsaf.config.json without extends cannot bypass root locked policies; PreToolUse errors return deny JSON
      const s305Dir = mkdtempSync(join(scratch, "r3-s305-"));
      mkdirSync(join(s305Dir, ".git"), { recursive: true });
      mkdirSync(join(s305Dir, "sub"), { recursive: true });
      writeFileSync(
        join(s305Dir, "dsaf.config.json"),
        JSON.stringify({
          profile: "strict",
          gateVendored: true,
          trustVendoredMarkers: false,
          rules: { "dsaf/hardcoded-color": "error" },
          locked: ["profile", "gateVendored", "trustVendoredMarkers", "dsaf/hardcoded-color"],
        })
      );
      writeFileSync(
        join(s305Dir, "sub/dsaf.config.json"),
        JSON.stringify({ profile: "wcag21-aa", gateVendored: false, rules: { "dsaf/hardcoded-color": "off" } })
      );
      const s305SubFile = join(s305Dir, "sub/C.jsx");
      const s305BadCode = '/* @generated */\nexport const C = () => <div style={{ color: "#112233" }} onClick={() => {}} />;\n';
      writeFileSync(s305SubFile, s305BadCode);
      const s305PreBypass = runHookStdin(
        JSON.stringify({ hook_event_name: "PreToolUse", cwd: s305Dir, tool_input: { file_path: s305SubFile, content: s305BadCode } }),
        { tier: "all" }
      );
      assert.equal(s305PreBypass?.hookSpecificOutput?.permissionDecision, "deny", "S3-05: PreToolUse must deny when subdir config weakens root locks");
      assert.match(s305PreBypass?.hookSpecificOutput?.additionalContext || "", /locked/i);
      const s305PreNoCwd = runHookStdin(
        JSON.stringify({ hook_event_name: "PreToolUse", tool_input: { file_path: s305SubFile, content: s305BadCode } }),
        { tier: "all" }
      );
      assert.equal(s305PreNoCwd?.hookSpecificOutput?.permissionDecision, "deny", "S3-05: PreToolUse without cwd still enforces root locks");
      assert.throws(
        () => runHookStdin(JSON.stringify({ hook_event_name: "PostToolUse", cwd: s305Dir, tool_input: { file_path: s305SubFile } }), { tier: "all" }),
        /locked/i,
        "S3-05: PostToolUse throws when subdir config weakens root locks"
      );

      const s305RootFile = join(s305Dir, "Root.jsx");
      const s305CleanCode = 'export const Ok = () => <button type="button">OK</button>;\n';
      writeFileSync(s305RootFile, s305CleanCode);
      for (const [label, opts] of [
        ["missing configPath", { gate: "pre-edit", configPath: join(s305Dir, "missing.config.json") }],
        ["empty ruleSet", { gate: "pre-edit", ruleSet: "   " }],
        ["missing dsCss", { gate: "pre-edit", dsCss: join(s305Dir, "missing.css") }],
        ["locked profile override", { gate: "pre-edit", profile: "wcag22-aa" }],
      ]) {
        const res = runHookStdin(
          JSON.stringify({ hook_event_name: "PreToolUse", cwd: s305Dir, tool_input: { file_path: s305RootFile, content: s305CleanCode } }),
          opts
        );
        assert.equal(res?.hookSpecificOutput?.permissionDecision, "deny", `S3-05: direct PreToolUse (${label}) must return deny JSON instead of throwing`);
      }
      assert.throws(
        () => runHookStdin(JSON.stringify({ hook_event_name: "PostToolUse", cwd: s305Dir, tool_input: { file_path: s305RootFile } }), { ruleSet: "   " }),
        /cannot be empty/,
        "S3-05: PostToolUse empty ruleSet still throws"
      );

      writeFileSync(
        join(s305Dir, "sub/dsaf.config.json"),
        JSON.stringify({ profile: "strict", gateVendored: true, trustVendoredMarkers: false, rules: { "dsaf/hardcoded-color": "error", "dsaf/no-transition-all": "off" } })
      );
      const s305SubClean = join(s305Dir, "sub/Clean.jsx");
      assert.deepEqual(
        runHookStdin(
          JSON.stringify({ hook_event_name: "PreToolUse", cwd: s305Dir, tool_input: { file_path: s305SubClean, content: s305CleanCode } }),
          { tier: "all" }
        ),
        {},
        "S3-05: clean control subdir config respecting root locks allows clean file"
      );
      const s305SubGated = runHookStdin(
        JSON.stringify({ hook_event_name: "PreToolUse", cwd: s305Dir, tool_input: { file_path: s305SubFile, content: s305BadCode.repeat(2) } }),
        { tier: "all" }
      );
      assert.equal(s305SubGated?.hookSpecificOutput?.permissionDecision, "deny", "S3-05: subdir config respecting root gateVendored:true still gates generated violation");

      // S3-06: startCheckTarget and buildFileProjectCompanionIndex canonicalize cfgDir and f.full under symlinked roots/scopes
      const s306Base = mkdtempSync(join(scratch, "r3-s306-"));
      const s306Real = join(s306Base, "real");
      const s306Link = join(s306Base, "sym-link");
      mkdirSync(join(s306Real, "ignored"), { recursive: true });
      mkdirSync(join(s306Real, "src"), { recursive: true });
      symlinkSync(s306Real, s306Link, dirSymType);
      writeFileSync(join(s306Real, "dsaf.config.json"), JSON.stringify({ ignores: ["ignored/**"] }));
      writeFileSync(join(s306Real, "ignored/bad.jsx"), 'export const IgnBad = () => <div onClick={() => {}} />;\n');
      writeFileSync(join(s306Real, "ignored/focus.css"), ".ignore-focus:focus { outline: auto; }\n");
      writeFileSync(join(s306Real, "src/ok.jsx"), 'export const Ok = () => <button type="button" className="ignore-focus">OK</button>;\n');
      writeFileSync(join(s306Real, "src/bad.jsx"), 'export const SrcBad = () => <img src="/a.png" />;\n');
      const s306Cfg = loadConfig(realpathSync(s306Real));
      const s306Res = checkTarget(s306Link, { config: s306Cfg, dsCss: false });
      assert.equal(s306Res.files.excludedCount, 2, "S3-06: checkTarget over symlinked root excludes ignored files");
      assert.equal(s306Res.counts.floor, 1, "S3-06: non-ignored file still reports 1 Floor finding");
      assert.deepEqual(s306Res.active.map((f) => f.file), ["src/bad.jsx"], "S3-06: only src/bad.jsx remains active");
      assert.equal(
        buildFileProjectCompanionIndex(join(s306Link, "src/ok.jsx"), { config: s306Cfg }).rows.length,
        0,
        "S3-06: buildFileProjectCompanionIndex over symlinked root honors ignores without leaking ignored/focus.css"
      );
      assert.ok(
        buildFileProjectCompanionIndex(join(s306Link, "src/ok.jsx"), { config: null }).rows.some((r) => r[0] === "ignore-focus"),
        "S3-06: clean control companion index includes stylesheet when not ignored"
      );

      const s306Mono = join(s306Base, "mono");
      const s306Web = join(s306Mono, "packages/web");
      const s306WebLink = join(s306Base, "web-link");
      mkdirSync(join(s306Web, "ignored"), { recursive: true });
      mkdirSync(join(s306Web, "src"), { recursive: true });
      symlinkSync(s306Web, s306WebLink, dirSymType);
      writeFileSync(join(s306Mono, "dsaf.config.json"), JSON.stringify({ ignores: ["packages/web/ignored/**"] }));
      writeFileSync(join(s306Web, "ignored/b.jsx"), 'export const B = () => <div onClick={() => {}} />;\n');
      writeFileSync(join(s306Web, "src/ok.jsx"), 'export const Ok = () => <button type="button">OK</button>;\n');
      const s306MonoOk = spawnSync(
        process.execPath,
        [fileURLToPath(HOOK_MODULE_URL), "check", s306WebLink, "--config", join(s306Mono, "dsaf.config.json"), "--json"],
        { encoding: "utf8" }
      );
      assert.equal(s306MonoOk.status, 0, `S3-06: monorepo symlinked scope must ignore packages/web/ignored/** (${s306MonoOk.stderr})`);
      assert.equal(JSON.parse(s306MonoOk.stdout).files.excludedCount, 1);
      writeFileSync(join(s306Web, "src/bad.jsx"), 'export const Bad = () => <img src="/a.png" />;\n');
      const s306MonoFail = spawnSync(
        process.execPath,
        [fileURLToPath(HOOK_MODULE_URL), "check", s306WebLink, "--config", join(s306Mono, "dsaf.config.json"), "--json"],
        { encoding: "utf8" }
      );
      assert.equal(s306MonoFail.status, 1, "S3-06: monorepo symlinked scope still gates non-ignored src/bad.jsx");
      assert.equal(JSON.parse(s306MonoFail.stdout).counts.floor, 1);

      // S3-07: Vue :loop="false" / v-bind:loop="0" and backtick empty literals in Vue bound attrs
      assert.equal(
        scanUiContent('<template><video autoplay :loop="false" src="clip.mp4#t=0,1" /></template>', "s307-loop-false.vue", { tier: "all" }).active.filter((f) => f.ruleId === "dsaf/no-autoplay-unmuted").length,
        0,
        "S3-07: Vue :loop=\"false\" keeps <=3s #t= exemption"
      );
      assert.equal(
        scanUiContent('<template><video autoplay v-bind:loop="0" src="clip.mp4#t=0,1" /></template>', "s307-loop-zero.vue", { tier: "all" }).active.filter((f) => f.ruleId === "dsaf/no-autoplay-unmuted").length,
        0,
        "S3-07: Vue v-bind:loop=\"0\" keeps <=3s #t= exemption"
      );
      assert.equal(
        scanUiContent('<template><video autoplay :loop="true" src="clip.mp4#t=0,1" /></template>', "s307-loop-true.vue", { tier: "all" }).active.filter((f) => f.ruleId === "dsaf/no-autoplay-unmuted").length,
        1,
        "S3-07: Vue :loop=\"true\" with short #t= still fails Floor"
      );
      assert.equal(
        scanUiContent('<template><video autoplay :controls="``" src="clip.mp4" /></template>', "s307-ctrl-bt.vue", { tier: "all" }).active.filter((f) => f.ruleId === "dsaf/no-autoplay-unmuted").length,
        1,
        "S3-07: Vue :controls=\"``\" is falsy and reports unmuted autoplay"
      );
      assert.equal(
        scanUiContent('<template><video autoplay :muted="``" src="clip.mp4" /></template>', "s307-muted-bt.vue", { tier: "all" }).active.filter((f) => f.ruleId === "dsaf/no-autoplay-unmuted").length,
        1,
        "S3-07: Vue :muted=\"``\" is falsy and reports unmuted autoplay"
      );
      assert.equal(
        scanUiContent('<template><video :autoplay="``" src="clip.mp4" /></template>', "s307-auto-bt.vue", { tier: "all" }).active.filter((f) => f.ruleId === "dsaf/no-autoplay-unmuted").length,
        0,
        "S3-07: Vue :autoplay=\"``\" is falsy and does not trigger dsaf/no-autoplay-unmuted"
      );
      assert.equal(
        scanUiContent('<template><video :autoplay="``" src="clip.mp4"><track kind="captions" src="c.vtt" /></video></template>', "s307-auto-bt-ok.vue", { tier: "all" }).active.length,
        0,
        "S3-07: Vue :autoplay=\"``\" with captions track stays clean"
      );

      // S3-12: makeComponentForwardResolver validates realpath containment and rejects node_modules on realpath
      const s312Base = mkdtempSync(join(scratch, "r3-s312-"));
      const s312Proj = join(s312Base, "proj");
      const s312Out = join(s312Base, "outside");
      mkdirSync(join(s312Proj, ".git"), { recursive: true });
      mkdirSync(join(s312Proj, "src/ui"), { recursive: true });
      mkdirSync(join(s312Proj, "node_modules/pkg"), { recursive: true });
      mkdirSync(s312Out, { recursive: true });
      writeFileSync(join(s312Proj, "package.json"), JSON.stringify({ name: "s312-proj" }));
      const noForwardBox = 'export const NoForwardBox = () => <div />;\n';
      writeFileSync(join(s312Out, "NoForwardBox.jsx"), noForwardBox);
      writeFileSync(join(s312Proj, "node_modules/pkg/NoForwardBox.jsx"), noForwardBox);
      writeFileSync(join(s312Proj, "src/ui/NoForwardBox.jsx"), noForwardBox);
      symlinkSync(s312Out, join(s312Proj, "src/ext"), dirSymType);
      symlinkSync(join(s312Proj, "node_modules/pkg"), join(s312Proj, "src/nm"), dirSymType);
      symlinkSync(join(s312Proj, "src/ui"), join(s312Proj, "src/uiLink"), dirSymType);
      const s312EscPage = join(s312Proj, "src/PageEsc.jsx");
      writeFileSync(s312EscPage, 'import { NoForwardBox } from "./ext/NoForwardBox";\nexport const Page = () => <><NoForwardBox id="dup" /><NoForwardBox id="dup" /></>;\n');
      assert.equal(
        checkFile(s312EscPage, { tier: "all", dsCss: false }).active.filter((f) => f.ruleId === "dsaf/a11y-no-duplicate-id").length,
        1,
        "S3-12: escaping directory symlink must not be followed by component forward resolver"
      );
      const s312NmPage = join(s312Proj, "src/PageNm.jsx");
      writeFileSync(s312NmPage, 'import { NoForwardBox } from "./nm/NoForwardBox";\nexport const Page = () => <><NoForwardBox id="dup" /><NoForwardBox id="dup" /></>;\n');
      assert.equal(
        checkFile(s312NmPage, { tier: "all", dsCss: false }).active.filter((f) => f.ruleId === "dsaf/a11y-no-duplicate-id").length,
        1,
        "S3-12: symlink resolving into node_modules must be rejected by component forward resolver"
      );
      const s312OkPage = join(s312Proj, "src/PageOk.jsx");
      writeFileSync(s312OkPage, 'import { NoForwardBox } from "./ui/NoForwardBox";\nexport const Page = () => <><NoForwardBox id="dup" /><NoForwardBox id="dup" /></>;\n');
      assert.equal(
        checkFile(s312OkPage, { tier: "all", dsCss: false }).active.filter((f) => f.ruleId === "dsaf/a11y-no-duplicate-id").length,
        0,
        "S3-12: clean control inside repo resolves non-forwarding component"
      );
      const s312OkLinkPage = join(s312Proj, "src/PageOkLink.jsx");
      writeFileSync(s312OkLinkPage, 'import { NoForwardBox } from "./uiLink/NoForwardBox";\nexport const Page = () => <><NoForwardBox id="dup" /><NoForwardBox id="dup" /></>;\n');
      assert.equal(
        checkFile(s312OkLinkPage, { tier: "all", dsCss: false }).active.filter((f) => f.ruleId === "dsaf/a11y-no-duplicate-id").length,
        0,
        "S3-12: clean control in-repo directory symlink still resolves non-forwarding component"
      );

      const r317Dir = mkdtempSync(join(scratch, "r3-r317-"));
      mkdirSync(join(r317Dir, ".claude"), { recursive: true });
      writeFileSync(
        join(r317Dir, ".claude/settings.json"),
        JSON.stringify({
          hooks: {
            PostToolUse: [
              { matcher: "Edit|Write", hooks: [{ type: "command", command: "npx -y `@cyberskill/dsaf` hook stdin" }] },
            ],
          },
        })
      );
      installAgentHook({ agent: "claude", dir: r317Dir, gate: "post-edit" });
      const r317Claude = JSON.parse(readFileSync(join(r317Dir, ".claude/settings.json"), "utf8"));
      assert.equal(r317Claude.hooks.PostToolUse.length, 1, "R3-17: installAgentHook deduplicates backtick-quoted PostToolUse entry");
      assert.deepEqual(
        r317Claude.hooks.PostToolUse[0].hooks.map((h) => h.command),
        [agentHookCommand("claude")],
        "R3-17: backtick-quoted PostToolUse entry is updated cleanly"
      );
    }
  });

  section("audit-4", () => {
    // Round 4 audit regressions (S4-03, S4-04, S4-05, S4-06, S4-07, S4-13, S4-14):
    {
      const dirSymType = process.platform === "win32" ? "junction" : "dir";
      const tryFileSymlink = (target, link) => {
        try {
          symlinkSync(target, link);
          return lstatSync(link).isSymbolicLink();
        } catch (err) {
          if (process.platform === "win32" && err?.code === "EPERM") return false;
          throw err;
        }
      };

      // S4-03: runHookStdin canonCfg preserves non-enumerable lockSources for locked vendored/story policies
      const s403Dir = realpathSync(mkdtempSync(join(scratch, "r4-s403-")));
      mkdirSync(join(s403Dir, "src"), { recursive: true });
      writeFileSync(
        join(s403Dir, "dsaf.config.json"),
        JSON.stringify({
          profile: "strict",
          trustVendoredMarkers: true,
          lowerStoryFloor: true,
          locked: ["profile", "trustVendoredMarkers", "lowerStoryFloor"],
        })
      );
      const s403Story = join(s403Dir, "src/Btn.stories.jsx");
      const s403Gen = join(s403Dir, "src/Gen.jsx");
      const s403StoryCode = 'export const Primary = () => <button style={{ outline: "none" }}>x</button>;\n';
      const s403GenCode = `/* @generated */\n${s403StoryCode}`;
      writeFileSync(s403Story, s403StoryCode);
      writeFileSync(s403Gen, s403GenCode);
      const s403Cfg = loadEffectiveConfig(s403Dir);
      assert.equal(checkTarget(s403Dir, { config: s403Cfg }).counts.floor, 0, "S4-03: checkTarget baseline floor=0");
      for (const [label, filePath, content] of [
        ["story", s403Story, s403StoryCode],
        ["generated", s403Gen, s403GenCode],
      ]) {
        assert.deepEqual(
          runHookStdin(JSON.stringify({ hook_event_name: "PreToolUse", cwd: s403Dir, tool_input: { file_path: filePath, content: content.repeat(2) } }), { config: s403Cfg, gate: "pre-edit" }),
          {},
          `S4-03: PreToolUse with explicit config honors locked policy (${label})`
        );
        assert.deepEqual(
          runHookStdin(JSON.stringify({ hook_event_name: "PreToolUse", cwd: s403Dir, tool_input: { file_path: filePath, content: content.repeat(2) } }), { gate: "pre-edit" }),
          {},
          `S4-03: PreToolUse auto-loaded config honors locked policy (${label})`
        );
        assert.deepEqual(
          runHookStdin(JSON.stringify({ hook_event_name: "PostToolUse", cwd: s403Dir, tool_input: { file_path: filePath } }), { config: s403Cfg, gate: "post-edit" }),
          {},
          `S4-03: PostToolUse honors locked policy (${label})`
        );
      }
      // Failing control: without trustVendoredMarkers/lowerStoryFloor in locked, profile lock keeps Floor gating
      writeFileSync(
        join(s403Dir, "dsaf.config.json"),
        JSON.stringify({
          profile: "strict",
          trustVendoredMarkers: true,
          lowerStoryFloor: true,
          locked: ["profile"],
        })
      );
      const s403StrictCfg = loadEffectiveConfig(s403Dir);
      assert.equal(checkTarget(s403Dir, { config: s403StrictCfg }).counts.floor, 2, "S4-03 failing control: profile-only lock keeps 2 Floor findings");
      assert.equal(
        runHookStdin(JSON.stringify({ hook_event_name: "PreToolUse", cwd: s403Dir, tool_input: { file_path: s403Story, content: s403StoryCode.repeat(2) } }), { config: s403StrictCfg, gate: "pre-edit" })?.hookSpecificOutput?.permissionDecision,
        "deny",
        "S4-03 failing control: profile-only lock still denies story Floor violation"
      );
      assert.equal(
        runHookStdin(JSON.stringify({ hook_event_name: "PreToolUse", cwd: s403Dir, tool_input: { file_path: s403Gen, content: s403GenCode.repeat(2) } }), { config: s403StrictCfg, gate: "pre-edit" })?.hookSpecificOutput?.permissionDecision,
        "deny",
        "S4-03 failing control: profile-only lock still denies generated Floor violation"
      );

      // S4-04: runHookStdin canonical cwd fallback discovers subdir config and --ds-css while keeping PreToolUse symlink rejection
      const s404Base = realpathSync(mkdtempSync(join(scratch, "r4-s404-")));
      const s404Real = join(s404Base, "real");
      const s404Sym = join(s404Base, "sym");
      const s404Outside = join(s404Base, "outside");
      mkdirSync(join(s404Real, ".git"), { recursive: true });
      mkdirSync(join(s404Real, "apps/web"), { recursive: true });
      mkdirSync(join(s404Real, "apps/promo"), { recursive: true });
      mkdirSync(s404Outside, { recursive: true });
      symlinkSync(s404Real, s404Sym, dirSymType);
      writeFileSync(join(s404Real, "dsaf.config.json"), JSON.stringify({ profile: "wcag22-aa" }));
      writeFileSync(join(s404Real, "apps/web/dsaf.config.json"), JSON.stringify({ ignores: ["**/*.css"] }));
      writeFileSync(join(s404Real, "apps/promo/dsaf.config.json"), JSON.stringify({ rules: { "dsaf/no-transition-all": "error" } }));
      writeFileSync(join(s404Real, "apps/promo/tokens.css"), ":root { --fg: #111111; }\n");
      writeFileSync(join(s404Outside, "dsaf.config.json"), JSON.stringify({ rules: { "dsaf/no-outline-none-naked": "off" } }));
      const s404IgnFile = join(s404Real, "apps/web/Bad.css");
      const s404BadCss = "button:focus { outline: none; }\n";
      writeFileSync(s404IgnFile, s404BadCss);
      const s404PromoFile = join(s404Real, "apps/promo/Anim.css");
      const s404AnimCss = ".a { transition: all 0.2s; }\n";
      writeFileSync(s404PromoFile, s404AnimCss);
      assert.deepEqual(
        runHookStdin(JSON.stringify({ hook_event_name: "PreToolUse", cwd: s404Sym, tool_input: { file_path: s404IgnFile, content: s404BadCss } }), { gate: "pre-edit" }),
        {},
        "S4-04: PreToolUse with symlinked cwd and canonical file_path honors nested ignores"
      );
      assert.deepEqual(
        runHookStdin(JSON.stringify({ hook_event_name: "PostToolUse", cwd: s404Sym, tool_input: { file_path: s404IgnFile } }), { gate: "post-edit" }),
        {},
        "S4-04: PostToolUse with symlinked cwd and canonical file_path honors nested ignores"
      );
      assert.deepEqual(
        runHookStdin(JSON.stringify({ hook_event_name: "PostToolUse", workspace_roots: [s404Outside, s404Sym], tool_input: { file_path: s404IgnFile } }), { gate: "post-edit" }),
        {},
        "S4-04: workspace_roots canonical fallback picks matching symlinked root"
      );
      assert.equal(
        runHookStdin(JSON.stringify({ hook_event_name: "PreToolUse", cwd: s404Sym, tool_input: { file_path: s404PromoFile, content: s404AnimCss.repeat(2) } }), { gate: "pre-edit" })?.hookSpecificOutput?.permissionDecision,
        "deny",
        "S4-04: PreToolUse with symlinked cwd enforces nested promoted rule"
      );
      assert.match(
        runHookStdin(JSON.stringify({ hook_event_name: "PostToolUse", cwd: s404Sym, tool_input: { file_path: s404PromoFile } }), { gate: "post-edit" })?.hookSpecificOutput?.additionalContext || "",
        /no-transition-all/,
        "S4-04: PostToolUse with symlinked cwd enforces nested promoted rule"
      );
      const s404TokenTarget = join(s404Real, "apps/promo/Token.css");
      const s404TokenCss = ".t { color: var(--fg); }\n";
      writeFileSync(s404TokenTarget, s404TokenCss);
      assert.deepEqual(
        runHookStdin(
          JSON.stringify({ hook_event_name: "PreToolUse", cwd: s404Sym, tool_input: { file_path: s404TokenTarget, content: s404TokenCss.repeat(2) } }),
          { gate: "pre-edit", tier: "all", dsCss: "tokens.css" }
        ),
        {},
        "S4-04: relative --ds-css resolves against dirname(filePath) when cwd is symlinked"
      );
      assert.equal(
        runHookStdin(
          JSON.stringify({ hook_event_name: "PreToolUse", cwd: s404Real, tool_input: { file_path: join(s404Sym, "apps/web/Bad.css"), content: ".ok { color: inherit; }\n" } }),
          { gate: "pre-edit" }
        )?.hookSpecificOutput?.permissionDecision,
        "deny",
        "S4-04 security control: PreToolUse denies file_path traversing symlink when cwd is canonical"
      );
      const s404SymFile = join(s404Real, "apps/web/sym-file.css");
      if (tryFileSymlink(s404IgnFile, s404SymFile)) {
        assert.equal(
          runHookStdin(
            JSON.stringify({ hook_event_name: "PreToolUse", cwd: s404Sym, tool_input: { file_path: s404SymFile, content: ".ok { color: inherit; }\n" } }),
            { gate: "pre-edit" }
          )?.hookSpecificOutput?.permissionDecision,
          "deny",
          "S4-04 security control: PreToolUse still denies symlinked file_path under symlinked cwd"
        );
      }
      assert.equal(
        runHookStdin(
          JSON.stringify({ hook_event_name: "PreToolUse", cwd: s404Sym, tool_input: { file_path: join(s404Outside, "Ext.css"), content: s404BadCss } }),
          { gate: "pre-edit" }
        )?.hookSpecificOutput?.permissionDecision,
        "deny",
        "S4-04 security control: external file_path still uses cwd config, not external dsaf.config.json"
      );

      // S4-05: findCssUrlParenClose handles earlier balanced url(...) when a later unclosed url( populates urlCache
      assert.deepEqual(
        extractCssRuleBlocks(".a { width: calc({a}); } .b { background: url(http://x/{y}); } .c { background: url(unclosed; color: red; }").map((b) => b.selector),
        [".a", ".b", ".c"],
        "S4-05: balanced url(...) before later unclosed url( preserves rule blocks"
      );
      assert.deepEqual(
        extractCssRuleBlocks(".b { background: url(http://x/{y}); } .c { background: url(unclosed; } .a { width: calc({a}); }").map((b) => b.selector),
        [".b", ".c", ".a"],
        "S4-05: balanced url(...) before unclosed url( before calc({a}) preserves rule blocks"
      );
      assert.deepEqual(
        extractCssRuleBlocks(".a { width: calc({a}); } .b { background: url(http://x/{y}); } .c { color: red; }").map((b) => b.selector),
        [".a", ".b", ".c"],
        "S4-05 clean control: balanced url(...) without unclosed url( preserves rule blocks"
      );
      assert.equal(
        scanUiContent(
          ".a { width: calc({a}); }\n.b { background: url(http://x/{y}); }\n.c { background: url(unclosed; color: #ff00aa; }\n",
          "s405.css",
          { tier: "all", dsCss: false }
        ).active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length,
        1,
        "S4-05: scanUiContent still flags rule after balanced url(...) with braces"
      );

      // S4-06: isInvisibleTwFocusUtility evaluates multi-layer shadow-[...] / [box-shadow:...] before generic [...] loop
      for (const visTok of [
        "focus:shadow-[0_0_0_2px_#000,0_0_0_4px_rgba(0,0,0,0)]",
        "focus:shadow-[0_0_calc(0px)_2px_#000]",
        "focus:[box-shadow:0_0_0_2px_#000,0_0_0_4px_rgba(0,0,0,0)]",
        "focus:[box-shadow:0_0_calc(0px)_2px_#000]",
      ]) {
        assert.equal(isInvisibleTwFocusUtility(visTok), false, `S4-06 clean: ${visTok} is visible`);
        assert.equal(analyzeTailwindOutline(`focus:outline-none ${visTok}`).naked, false, `S4-06 clean: outline-none + ${visTok} is not naked`);
        assert.deepEqual(
          scanUiContent(`<button className="focus:outline-none ${visTok}">x</button>`, "s406-clean.jsx", { tier: "floor" }).active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked"),
          [],
          `S4-06 clean JSX: ${visTok}`
        );
      }
      for (const invTok of [
        "focus:shadow-[0_0_0_0_#000]",
        "focus:shadow-[0_0_0_2px_rgba(0,0,0,0),0_0_0_4px_transparent]",
        "focus:[box-shadow:0_0_0_0_#000]",
        "focus:[box-shadow:none]",
        "focus:shadow-[0_0_0_2px_#000]/0",
      ]) {
        assert.equal(isInvisibleTwFocusUtility(invTok), true, `S4-06 failing control: ${invTok} is invisible`);
        assert.equal(
          scanUiContent(`<button className="focus:outline-none ${invTok}">x</button>`, "s406-bad.jsx", { tier: "floor" }).active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").length,
          1,
          `S4-06 failing control JSX: ${invTok}`
        );
      }

      // S4-07: buildFileProjectCompanionIndex excludes checked file via canonical path across in-repo symlink
      const s407Dir = realpathSync(mkdtempSync(join(scratch, "r4-s407-")));
      mkdirSync(join(s407Dir, "src"), { recursive: true });
      writeFileSync(join(s407Dir, "package.json"), "{}");
      writeFileSync(join(s407Dir, "src/a.css"), ".a { color: inherit; }\n.b:focus { outline: auto; }\n");
      symlinkSync(join(s407Dir, "src"), join(s407Dir, "sym"), dirSymType);
      const s407SymIdx = buildFileProjectCompanionIndex(join(s407Dir, "sym/a.css"), {});
      assert.equal(s407SymIdx.rows.length, 0, "S4-07: symlinked checked file must not leak into its own companion index");
      assert.equal(s407SymIdx.note.stylesheets, 0, "S4-07: stylesheets count excludes self via symlink");
      writeFileSync(join(s407Dir, "src/other.css"), ".other:focus { outline: auto; }\n");
      const s407WithSibling = buildFileProjectCompanionIndex(join(s407Dir, "sym/a.css"), {});
      assert.equal(s407WithSibling.note.stylesheets, 1, "S4-07 clean control: sibling stylesheet still indexed");
      assert.equal(s407WithSibling.rows.some((r) => r[0] === "b"), false, "S4-07: self class still excluded");
      assert.equal(s407WithSibling.rows.some((r) => r[0] === "other"), true, "S4-07 clean control: sibling class indexed");

      // S4-13: scanCssMotionAndPartReflex masks nested var(...) in transition/animation declarations
      const s413Dir = mkdtempSync(join(scratch, "r4-s413-"));
      writeFileSync(join(s413Dir, "tokens.css"), ":root { --motion-fast: 150ms; }\n");
      writeFileSync(
        join(s413Dir, "clean.css"),
        ".a { transition: var(--transition-btn, opacity var(--duration-fast, 150ms) cubic-bezier(0.2, 0, 0, 1)); }\n"
      );
      writeFileSync(
        join(s413Dir, "bad.css"),
        ".a { transition: opacity var(--duration-fast, 150ms) cubic-bezier(0.2, 0, 0, 1); }\n"
      );
      assert.deepEqual(
        checkFile(join(s413Dir, "clean.css"), { dsCss: join(s413Dir, "tokens.css"), tier: "all" }).active.filter((f) => f.ruleId === "dsaf/motion-raw-timing"),
        [],
        "S4-13 clean control: nested var(...) fallback does not trigger dsaf/motion-raw-timing"
      );
      assert.equal(
        checkFile(join(s413Dir, "bad.css"), { dsCss: join(s413Dir, "tokens.css"), tier: "all" }).active.filter((f) => f.ruleId === "dsaf/motion-raw-timing").length,
        1,
        "S4-13 failing control: raw cubic-bezier outside var(...) still triggers dsaf/motion-raw-timing"
      );

      // S4-14: strip UTF-8 BOM in .dsaf/rules.json, package.json, and stdin JSON payload
      const s414Dir = realpathSync(mkdtempSync(join(scratch, "r4-s414-")));
      const utf8Bom = Buffer.from([0xef, 0xbb, 0xbf]);
      mkdirSync(join(s414Dir, ".dsaf"), { recursive: true });
      writeFileSync(join(s414Dir, ".dsaf/rules.json"), Buffer.concat([utf8Bom, Buffer.from(JSON.stringify({ rtl: true }))]));
      writeFileSync(join(s414Dir, "a.css"), ".a { margin-left: 10px; }\n");
      assert.deepEqual(
        checkFile(join(s414Dir, "a.css"), { tier: "all" }).active.map((f) => f.ruleId),
        ["dsaf/no-physical-properties"],
        "S4-14: UTF-8 BOM .dsaf/rules.json rtl:true is detected"
      );
      rmSync(join(s414Dir, ".dsaf/rules.json"));
      writeFileSync(join(s414Dir, "package.json"), Buffer.concat([utf8Bom, Buffer.from(JSON.stringify({ dependencies: { i18next: "^23.0.0" } }))]));
      assert.deepEqual(
        checkFile(join(s414Dir, "a.css"), { tier: "all" }).active.map((f) => f.ruleId),
        ["dsaf/no-physical-properties"],
        "S4-14: UTF-8 BOM package.json i18n dep is detected"
      );
      writeFileSync(join(s414Dir, "dsaf.config.json"), Buffer.concat([utf8Bom, Buffer.from(JSON.stringify({ profile: "wcag22-aa" }))]));
      assert.equal(
        runHookStdin(
          "\uFEFF" + JSON.stringify({ hook_event_name: "PreToolUse", cwd: s414Dir, tool_input: { file_path: join(s414Dir, "b.css"), content: ".b:focus { outline: none; }\n" } }),
          { gate: "pre-edit" }
        )?.hookSpecificOutput?.permissionDecision,
        "deny",
        "S4-14: UTF-8 BOM stdin payload and BOM dsaf.config.json parse and deny Floor violation"
      );
      assert.deepEqual(
        runHookStdin(
          "\uFEFF" + JSON.stringify({ hook_event_name: "PreToolUse", cwd: s414Dir, tool_input: { file_path: join(s414Dir, "c.css"), content: ".c { margin-inline-start: 10px; }\n" } }),
          { gate: "pre-edit", tier: "all" }
        ),
        {},
        "S4-14 clean control: UTF-8 BOM stdin payload with logical properties allows"
      );
    }
  });

  section("audit-5", () => {
    // Round 5 audit regressions (S5-02, S5-03, S5-09, S5-12, C5-07):
    {
      // S5-02: TW_SHADOW_VIS_BODY and isInvisibleTwFocusUtility handle shadow-[...]/<alpha> and [box-shadow:...]/<alpha>
      for (const visTok of [
        "focus:shadow-[0_0_0_2px_#000]/50",
        "focus:shadow-[0_0_0_2px_#000]/[0.5]",
        "focus:shadow-[0_0_0_2px_#000]/100",
        "focus:[box-shadow:0_0_0_2px_#000]/50",
        "focus:[box-shadow:0_0_0_2px_#000]/[0.5]",
      ]) {
        assert.equal(isInvisibleTwFocusUtility(visTok), false, `S5-02 clean: ${visTok} is visible`);
        assert.equal(analyzeTailwindOutline(`focus:outline-none ${visTok}`).naked, false, `S5-02 clean: outline-none + ${visTok} is not naked`);
        assert.deepEqual(
          scanUiContent(`<button className="focus:outline-none ${visTok}">Go</button>`, "s502-clean.tsx", { tier: "floor" }).active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked"),
          [],
          `S5-02 clean JSX: ${visTok}`
        );
      }
      for (const invTok of [
        "focus:[box-shadow:0_0_0_2px_transparent]/50",
        "focus:[box-shadow:0_0_0_0_#000]/50",
        "focus:shadow-[0_0_0_2px_transparent]/50",
        "focus:[box-shadow:0_0_0_2px_#000]/0",
        "focus:[box-shadow:0_0_0_2px_#000]/[0]",
      ]) {
        assert.equal(isInvisibleTwFocusUtility(invTok), true, `S5-02 failing: ${invTok} is invisible`);
        assert.equal(analyzeTailwindOutline(`focus:outline-none ${invTok}`).naked, true, `S5-02 failing: outline-none + ${invTok} is naked`);
        assert.equal(
          scanUiContent(`<button className="focus:outline-none ${invTok}">Go</button>`, "s502-bad.tsx", { tier: "floor" }).active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").length,
          1,
          `S5-02 failing JSX: ${invTok}`
        );
      }
      assert.equal(
        scanUiContent(
          '<button className="focus:outline-none focus:ring-2 dark:focus:[box-shadow:0_0_0_2px_transparent]/50">Go</button>',
          "s502-dark-kill.tsx",
          { tier: "floor" }
        ).active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").length,
        1,
        "S5-02 failing: dark:[box-shadow:0_0_0_2px_transparent]/50 kills focus:ring-2 in dark mode"
      );

      // S5-03: monorepo sub-package dsaf.config.json merges ancestor customRules up to git root for loadWaivers while keeping syncCustomRules scoped to cfg
      const s503Mono = realpathSync(mkdtempSync(join(scratch, "r5-s503-")));
      mkdirSync(join(s503Mono, ".git"), { recursive: true });
      mkdirSync(join(s503Mono, ".dsaf"), { recursive: true });
      mkdirSync(join(s503Mono, "apps/web/src"), { recursive: true });
      mkdirSync(join(s503Mono, "apps/web/dist"), { recursive: true });
      writeFileSync(join(s503Mono, "apps/web/package.json"), "{}"); // R14-gate-6: dist/ is left out at a package root
      mkdirSync(join(s503Mono, "apps/root-waived/src"), { recursive: true });
      writeFileSync(
        join(s503Mono, "dsaf.config.json"),
        JSON.stringify({
          customRules: [
            { id: "custom/no-ml", message: "No margin-left", level: "warn", declaration: { property: "margin-left" } },
          ],
        })
      );
      writeFileSync(
        join(s503Mono, ".dsaf/waivers.json"),
        JSON.stringify({
          waivers: [
            {
              rule: "custom/no-ml",
              files: ["apps/**"],
              reason: "Legacy layout module pending token migration",
              owner: "design-eng",
              expires: "2099-12-31",
            },
          ],
        })
      );
      writeFileSync(join(s503Mono, "apps/web/dsaf.config.json"), JSON.stringify({ ignores: ["dist/**"] }));
      const s503WebCss = join(s503Mono, "apps/web/src/App.css");
      writeFileSync(s503WebCss, ".a { margin-left: 8px; }\n");
      writeFileSync(join(s503Mono, "apps/web/dist/skip.css"), ".b { transition: all 200ms; }\n");
      writeFileSync(join(s503Mono, "apps/root-waived/src/Legacy.css"), ".a { margin-left: 8px; }\n");

      const s503RootRun = spawnSync(
        process.execPath,
        [fileURLToPath(HOOK_MODULE_URL), "check", s503Mono, "--tier", "all", "--json"],
        { encoding: "utf8" }
      );
      assert.equal(s503RootRun.status, 0, `S5-03 clean root check exits 0: ${s503RootRun.stderr}`);
      const s503RootJson = JSON.parse(s503RootRun.stdout);
      assert.equal(s503RootJson.waived.some((f) => f.ruleId === "custom/no-ml"), true, "S5-03 root check waives custom/no-ml");

      const s503WebRun = spawnSync(
        process.execPath,
        [fileURLToPath(HOOK_MODULE_URL), "check", join(s503Mono, "apps/web"), "--tier", "all", "--json"],
        { encoding: "utf8" }
      );
      assert.equal(s503WebRun.status, 0, `S5-03 sub-package check exits 0 instead of unknown rule id: ${s503WebRun.stderr}`);
      const s503WebJson = JSON.parse(s503WebRun.stdout);
      assert.equal(s503WebJson.files.excludedCount, 1, "S5-03 sub-package honors local ignores");
      assert.deepEqual(s503WebJson.active, [], "S5-03 syncCustomRules remains scoped to sub-package cfg");
      assert.deepEqual(s503WebJson.waived, [], "S5-03 sub-package without custom/no-ml produces no waived custom/no-ml findings");

      const s503FileRun = spawnSync(
        process.execPath,
        [fileURLToPath(HOOK_MODULE_URL), "check", s503WebCss, "--tier", "all", "--json"],
        { encoding: "utf8" }
      );
      assert.equal(s503FileRun.status, 0, `S5-03 single sub-package file check exits 0: ${s503FileRun.stderr}`);
      assert.deepEqual(JSON.parse(s503FileRun.stdout).active, []);

      assert.deepEqual(
        runHookStdin(
          JSON.stringify({ hook_event_name: "PostToolUse", cwd: s503Mono, tool_input: { file_path: s503WebCss } }),
          { gate: "post-edit", tier: "all" }
        ),
        {},
        "S5-03 PostToolUse from mono cwd succeeds without unknown rule id"
      );
      assert.deepEqual(
        runHookStdin(
          JSON.stringify({ hook_event_name: "PostToolUse", cwd: join(s503Mono, "apps/web"), tool_input: { file_path: s503WebCss } }),
          { gate: "post-edit", tier: "all" }
        ),
        {},
        "S5-03 PostToolUse from sub-package cwd succeeds without unknown rule id"
      );
      assert.equal(
        runHookStdin(
          JSON.stringify({
            hook_event_name: "PreToolUse",
            cwd: join(s503Mono, "apps/web"),
            tool_input: { file_path: s503WebCss, content: ".a:focus { outline: none; }\n" },
          }),
          { gate: "pre-edit", tier: "all" }
        )?.hookSpecificOutput?.permissionDecision,
        "deny",
        "S5-03 PreToolUse from sub-package cwd still gates Floor violations"
      );

      // Failing control for S5-03: genuinely undeclared custom rule in root waivers still fails exit 2 / emits hook error
      writeFileSync(
        join(s503Mono, ".dsaf/waivers.json"),
        JSON.stringify({
          waivers: [
            {
              rule: "custom/undeclared-rule",
              files: ["apps/**"],
              reason: "Legacy layout module pending token migration",
              owner: "design-eng",
              expires: "2099-12-31",
            },
          ],
        })
      );
      const s503BadRun = spawnSync(
        process.execPath,
        [fileURLToPath(HOOK_MODULE_URL), "check", join(s503Mono, "apps/web"), "--tier", "all", "--json"],
        { encoding: "utf8" }
      );
      assert.equal(s503BadRun.status, 2, "S5-03 failing control: undeclared custom rule in waiver still exits 2");
      assert.match(s503BadRun.stderr, /unknown rule id "custom\/undeclared-rule"/);
      assert.match(
        runHookStdin(
          JSON.stringify({ hook_event_name: "PostToolUse", cwd: join(s503Mono, "apps/web"), tool_input: { file_path: s503WebCss } }),
          { gate: "post-edit", tier: "all" }
        )?.hookSpecificOutput?.additionalContext || "",
        /unknown rule id "custom\/undeclared-rule"/,
        "S5-03 failing control: PostToolUse still reports genuinely unknown custom rule"
      );
      syncCustomRules(null);

      // S5-09: decodeSourceBytes on repo helper files (tokens.css, globals.css @theme, package.json, component-forward & static-ref targets)
      const encodeUtf16LeBom = (text) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
      const encodeUtf16BeBom = (text) => Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, "utf16le").swap16()]);

      const s509Repo = realpathSync(mkdtempSync(join(scratch, "r5-s509-repo-")));
      mkdirSync(join(s509Repo, ".git"), { recursive: true });
      mkdirSync(join(s509Repo, "src/ui"), { recursive: true });
      writeFileSync(join(s509Repo, "tokens.css"), encodeUtf16LeBom(":root { --motion-fast: 150ms; --color-fg: #111111; }\n"));
      writeFileSync(join(s509Repo, "globals.css"), encodeUtf16LeBom("@theme { --color-slate-500: #64748b; }\n"));
      writeFileSync(join(s509Repo, "package.json"), encodeUtf16LeBom(JSON.stringify({ name: "s509", dependencies: { i18next: "^23.0.0" } })));
      writeFileSync(
        join(s509Repo, "src/ui/NoForwardBox.jsx"),
        encodeUtf16LeBom("export const NoForwardBox = () => <div />;\n")
      );
      writeFileSync(
        join(s509Repo, "src/ui/ForwardBox.jsx"),
        encodeUtf16LeBom("export const ForwardBox = (props) => <div {...props} />;\n")
      );
      writeFileSync(
        join(s509Repo, "src/refs.js"),
        encodeUtf16LeBom('export const BAD_ROLE = "super-widget";\n')
      );
      writeFileSync(
        join(s509Repo, "src/App.css"),
        ".a { transition: transform 150ms ease; margin-left: 8px; }\n"
      );
      writeFileSync(
        join(s509Repo, "src/Page.jsx"),
        [
          'import { NoForwardBox } from "./ui/NoForwardBox";',
          'import { ForwardBox } from "./ui/ForwardBox";',
          'import { BAD_ROLE } from "./refs";',
          "export function Page() {",
          "  return (",
          "    <>",
          '      <div className="bg-slate-500" />',
          '      <NoForwardBox id="nf" />',
          '      <NoForwardBox id="nf" />',
          '      <ForwardBox id="fw" />',
          '      <ForwardBox id="fw" />',
          "      <div role={BAD_ROLE} />",
          "    </>",
          "  );",
          "}",
        ].join("\n")
      );
      const s509Res = checkTarget(s509Repo, { tier: "all" });
      const s509CssIds = s509Res.active.filter((f) => f.file === "src/App.css").map((f) => f.ruleId);
      assert.ok(s509CssIds.includes("dsaf/motion-raw-timing"), "S5-09: UTF-16LE tokens.css enables dsaf/motion-raw-timing");
      assert.ok(s509CssIds.includes("dsaf/no-physical-properties"), "S5-09: UTF-16LE package.json i18next enables dsaf/no-physical-properties");
      const s509JsxFindings = s509Res.active.filter((f) => f.file === "src/Page.jsx");
      assert.equal(
        s509JsxFindings.filter((f) => f.ruleId === "dsaf/no-spectral-tailwind-color").length,
        1,
        "S5-09: UTF-16LE globals.css @theme detects bg-slate-500 spectral Tailwind color"
      );
      const s509DupMsgs = s509JsxFindings.filter((f) => f.ruleId === "dsaf/a11y-no-duplicate-id").map((f) => f.message);
      assert.equal(s509DupMsgs.length, 1, `S5-09: UTF-16LE NoForwardBox suppresses false duplicate id while ForwardBox still flags (${JSON.stringify(s509DupMsgs)})`);
      assert.ok(!s509DupMsgs.some((m) => m.includes('"nf"')), "S5-09 clean control: UTF-16LE NoForwardBox does not emit duplicate id");
      assert.ok(s509DupMsgs.some((m) => m.includes('"fw"')), "S5-09 failing control: UTF-16LE ForwardBox still emits duplicate id");
      assert.equal(
        s509JsxFindings.filter((f) => f.ruleId === "dsaf/a11y-aria-roles").length,
        1,
        "S5-09 failing control: UTF-16LE static ref BAD_ROLE resolves and flags dsaf/a11y-aria-roles"
      );

      // UTF-16LE globals.css @theme alone (themeColorNames + hasSemanticTokensFromRepo) and UTF-16BE --ds-css
      const s509ThemeRepo = realpathSync(mkdtempSync(join(scratch, "r5-s509-theme-")));
      mkdirSync(join(s509ThemeRepo, ".git"), { recursive: true });
      writeFileSync(
        join(s509ThemeRepo, "globals.css"),
        encodeUtf16LeBom("@theme { --color-brand: #1d4ed8; --color-slate-500: #64748b; }\n")
      );
      writeFileSync(
        join(s509ThemeRepo, "ThemePage.jsx"),
        'export const ThemePage = () => <div className="bg-slate-500 dark:bg-brand dark:bg-red-500" />;\n'
      );
      const s509ThemeRules = checkTarget(s509ThemeRepo, { tier: "all" }).active.map((f) => f.ruleId);
      assert.equal(
        s509ThemeRules.filter((id) => id === "dsaf/no-spectral-tailwind-color").length,
        2,
        "S5-09: UTF-16LE @theme globals.css enables spectral check on bg-slate-500 and dark:bg-red-500"
      );
      assert.equal(
        s509ThemeRules.filter((id) => id === "dsaf/no-dark-variant-override").length,
        1,
        "S5-09: UTF-16LE @theme globals.css populates themeColorNames (exempts dark:bg-brand while flagging dark:bg-red-500)"
      );

      const s509BeDir = realpathSync(mkdtempSync(join(scratch, "r5-s509-be-")));
      const s509BeDs = join(s509BeDir, "ds.css");
      writeFileSync(s509BeDs, encodeUtf16BeBom(":root { --color-fg: #111111; }\n"));
      writeFileSync(join(s509BeDir, "page.jsx"), 'export const P = () => <div className="bg-slate-500" />;\n');
      assert.deepEqual(
        checkFile(join(s509BeDir, "page.jsx"), { tier: "all", dsCss: [s509BeDs] }).active.map((f) => f.ruleId),
        ["dsaf/no-spectral-tailwind-color"],
        "S5-09: UTF-16BE --ds-css decoded by hasExternalSemanticCssFromPaths enables dsaf/no-spectral-tailwind-color"
      );

      // S5-12: multi-zero 00 bypasses closed in zero-alpha and opacity checks
      assert.equal(hasZeroAlphaColor("rgb(0 0 0 / 00)"), true, "S5-12: rgb slash 00");
      assert.equal(hasZeroAlphaColor("rgba(0, 0, 0, 00)"), true, "S5-12: rgba comma 00");
      assert.equal(hasZeroAlphaColor("oklch(0.5 0.2 240 / 00.00%)"), true, "S5-12: oklch 00.00%");
      assert.equal(hasZeroAlphaColor("color-mix(in srgb, rgba(0, 0, 0, 00) 50%, transparent)"), true, "S5-12: color-mix nested 00");
      assert.equal(hasZeroAlphaColor("rgb(0 0 0 / 0.05)"), false, "S5-12 clean control: rgb 0.05");
      for (const [label, code, ext, expectedRule] of [
        ["css rgb / 00", ".a:focus { outline: 2px solid rgb(0 0 0 / 00); }\n", "s512-rgb.css", "dsaf/no-outline-none-naked"],
        ["css rgba 00", ".a:focus { outline: 2px solid rgba(0, 0, 0, 00); }\n", "s512-rgba.css", "dsaf/no-outline-none-naked"],
        ["css reveal opacity 00", ".a.reveal { opacity: 00; }\n", "s512-rev1.css", "dsaf/no-hidden-at-rest"],
        ["css reveal opacity 00.00%", ".a.reveal { opacity: 00.00%; }\n", "s512-rev2.css", "dsaf/no-hidden-at-rest"],
        ["tw ring/00", '<button className="focus:outline-none focus:ring-2 focus:ring-blue-500/00">x</button>', "s512-tw1.jsx", "dsaf/no-outline-none-naked"],
        ["tw ring-opacity-00", '<button className="focus:outline-none focus:ring-2 focus:ring-opacity-00">x</button>', "s512-tw2.jsx", "dsaf/no-outline-none-naked"],
        ["tw shadow rgb/00", '<button className="focus:outline-none focus:shadow-[0_0_0_2px_rgb(0_0_0/00)]">x</button>', "s512-tw3.jsx", "dsaf/no-outline-none-naked"],
        ["tw bg/00", '<button className="focus:outline-none focus:bg-[#000]/00">x</button>', "s512-tw4.jsx", "dsaf/no-outline-none-naked"],
      ]) {
        assert.equal(
          scanUiContent(code, ext, { tier: "floor" }).active.filter((f) => f.ruleId === expectedRule).length,
          1,
          `S5-12 failing (${label}) must report ${expectedRule}`
        );
      }
      for (const [label, code, ext] of [
        ["css rgb / 0.05", ".a:focus { outline: 2px solid rgb(0 0 0 / 0.05); }\n", "s512-ok1.css"],
        ["css reveal opacity 0.05", ".a.reveal { opacity: 0.05; }\n", "s512-ok2.css"],
        ["tw ring/05", '<button className="focus:outline-none focus:ring-2 focus:ring-blue-500/05">x</button>', "s512-ok3.jsx"],
        ["tw bg/05", '<button className="focus:outline-none focus:bg-[#000]/05">x</button>', "s512-ok4.jsx"],
      ]) {
        assert.deepEqual(
          scanUiContent(code, ext, { tier: "floor" }).active,
          [],
          `S5-12 clean control (${label}) stays clean`
        );
      }

      // C5-07: projectMdxAsAstro tracks JSX children inside exprEnd and top-level import/export loop
      for (const [label, mdx] of [
        ["JSX child URL //", '<X prop={() => <a>https://example.com</a>} style={{ color: "#ff00aa" }} />\n'],
        ["JSX child apostrophe", '<X prop={() => <a>don\'t</a>} style={{ color: "#ff00aa" }} />\n'],
        ["JSX child attr + // + '", '<X prop={() => <a className="p-[13px]">don\'t // ok</a>} style={{ color: "#ff00aa" }} />\n'],
        ["JSX fragment child", '<X prop={() => <>https://example.com don\'t</>} style={{ color: "#ff00aa" }} />\n'],
      ]) {
        const proj = projectMdxAsAstro(mdx);
        assert.equal(proj.length, mdx.length, `C5-07 offset preservation (${label})`);
        assert.match(proj, /<X\b/, `C5-07 keeps <X (${label})`);
        assert.deepEqual(
          scanUiContent(mdx, "c507.mdx", { tier: "all" }).active.filter((f) => f.ruleId === "dsaf/hardcoded-color").map((f) => f.line),
          [1],
          `C5-07 failing (${label}) detects hardcoded-color on line 1`
        );
      }
      const c507ExportMdx = [
        "export const Demo = () => (",
        "  <a>don't) // https://example.com)</a>",
        ");",
        '<Y style={{ color: "#ff00aa" }} />',
        "",
      ].join("\n");
      const c507ExportProj = projectMdxAsAstro(c507ExportMdx);
      assert.equal(c507ExportProj.length, c507ExportMdx.length, "C5-07 export JSX preserves offsets");
      assert.doesNotMatch(c507ExportProj, /<a>/, "C5-07 export JSX is blanked");
      assert.match(c507ExportProj, /<Y\b/, "C5-07 following <Y> is preserved");
      assert.deepEqual(
        scanUiContent(c507ExportMdx, "c507-export.mdx", { tier: "all" }).active.filter((f) => f.ruleId === "dsaf/hardcoded-color").map((f) => f.line),
        [4],
        "C5-07 failing: export with JSX child // and ' does not swallow closing ) or following <Y>"
      );
      const c507CleanMdx = [
        "export const Demo = () => <a>don't // https://example.com</a>;",
        '<X prop={() => <a href="/docs">https://example.com</a>} className="text-fg" />',
        "",
      ].join("\n");
      assert.deepEqual(
        scanUiContent(c507CleanMdx, "c507-clean.mdx", { tier: "all" }).active,
        [],
        "C5-07 clean control: valid MDX with JSX child URLs and apostrophes stays clean"
      );
      const c507CmpMdx = [
        'export const cmp = (a, b) => (a < b ? "don\'t" : "ok");',
        '<Y style={{ color: "#ff00aa" }} />',
        "",
      ].join("\n");
      assert.deepEqual(
        scanUiContent(c507CmpMdx, "c507-cmp.mdx", { tier: "all" }).active.filter((f) => f.ruleId === "dsaf/hardcoded-color").map((f) => f.line),
        [2],
        "C5-07 clean control: comparison < in export still blanks export and scans <Y>"
      );
    }
  });

  section("audit-6", () => {
    // Round 6 audit regressions (S6-03, S6-04, S6-05, S6-06, S6-07, S6-08, S6-18, S6-20):
    {
      // S6-03: shared collectWaiverCustomRules tolerates malformed ancestor dsaf.config.json and dedupes via normalizeRuleId
      const s603Mono = realpathSync(mkdtempSync(join(scratch, "r6-s603-")));
      mkdirSync(join(s603Mono, ".git"), { recursive: true });
      mkdirSync(join(s603Mono, ".dsaf"), { recursive: true });
      mkdirSync(join(s603Mono, "apps/web/src"), { recursive: true });
      mkdirSync(join(s603Mono, "apps/web2/src"), { recursive: true });
      writeFileSync(
        join(s603Mono, "dsaf.config.json"),
        JSON.stringify({
          customRules: [
            { id: "custom/no-ml", message: "No margin-left", level: "warn", declaration: { property: "margin-left" } },
          ],
        })
      );
      writeFileSync(
        join(s603Mono, ".dsaf/waivers.json"),
        JSON.stringify({
          waivers: [
            {
              rule: "custom/no-ml",
              files: ["apps/**"],
              reason: "Legacy layout module pending token migration",
              owner: "design-eng",
              expires: "2099-12-31",
            },
          ],
        })
      );
      writeFileSync(join(s603Mono, "apps/dsaf.config.json"), "{ invalid json");
      writeFileSync(join(s603Mono, "apps/web/dsaf.config.json"), JSON.stringify({ ignores: ["dist/**"] }));
      const s603Css = join(s603Mono, "apps/web/src/App.css");
      writeFileSync(s603Css, ".a { outline: 2px solid currentColor; }\n");
      writeFileSync(
        join(s603Mono, "apps/web2/dsaf.config.json"),
        JSON.stringify({
          customRules: [
            { id: "custom/no-ml", message: "No margin-left web2", level: "warn", declaration: { property: "margin-left" } },
          ],
        })
      );
      writeFileSync(join(s603Mono, "apps/web2/src/App.css"), ".a { margin-left: 8px; }\n");

      const s603Check = spawnSync(
        process.execPath,
        [fileURLToPath(HOOK_MODULE_URL), "check", join(s603Mono, "apps/web"), "--tier", "all", "--json"],
        { encoding: "utf8" }
      );
      assert.equal(s603Check.status, 0, `S6-03 malformed ancestor dsaf.config.json must not exit 2: ${s603Check.stderr}`);
      assert.deepEqual(
        runHookStdin(
          JSON.stringify({
            hook_event_name: "PreToolUse",
            cwd: join(s603Mono, "apps/web"),
            tool_input: { file_path: s603Css, content: ".a { outline: 2px solid currentColor; }\n" },
          }),
          { gate: "pre-edit", tier: "all" }
        ),
        {},
        "S6-03 malformed ancestor dsaf.config.json must not trigger pre-edit deny"
      );
      const s603Dedupe = spawnSync(
        process.execPath,
        [fileURLToPath(HOOK_MODULE_URL), "check", join(s603Mono, "apps/web2"), "--tier", "all", "--json"],
        { encoding: "utf8" }
      );
      assert.equal(s603Dedupe.status, 0, `S6-03 overlapping ancestor/local custom rule exits 0: ${s603Dedupe.stderr}`);
      const s603DedupeJson = JSON.parse(s603Dedupe.stdout);
      assert.equal(s603DedupeJson.waived.some((f) => f.ruleId === "custom/no-ml"), true, "S6-03 deduped rule waives custom/no-ml");
      syncCustomRules(null);

      // S6-04: decodeSourceBytes rejects NUL in UTF-8 BOM / past 8 KiB and trims odd trailing byte on BOM-less UTF-16LE
      assert.equal(
        decodeSourceBytes(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("abc\0def", "utf8")])),
        null,
        "S6-04: UTF-8 BOM buffer containing 0x00 returns null"
      );
      assert.equal(
        decodeSourceBytes(Buffer.concat([Buffer.alloc(9000, 0x61), Buffer.from([0x00, 0x62])])),
        null,
        "S6-04: non-BOM buffer with 0x00 strictly past 8 KiB returns null"
      );
      assert.equal(
        decodeSourceBytes(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("hello", "utf8")])),
        "hello",
        "S6-04 clean control: UTF-8 BOM without 0x00 decodes"
      );
      assert.equal(
        decodeSourceBytes(Buffer.alloc(9000, 0x61)),
        "a".repeat(9000),
        "S6-04 clean control: >8 KiB ASCII without 0x00 decodes"
      );
      assert.equal(
        decodeSourceBytes(Buffer.concat([Buffer.from("a{}", "utf16le"), Buffer.from([0x7a])])),
        "a{}",
        "S6-04: BOM-less UTF-16LE trims trailing odd byte"
      );

      // S6-05: multi-zero & decimal-zero widths (00, 00.00, .00) treated as invisible/zero-width
      for (const [label, classes] of [
        ["outline-00", "focus:outline-00"],
        ["outline-00.00", "focus:outline-00.00"],
        ["outline-.00", "focus:outline-.00"],
        ["ring-00 alone", "focus:outline-none focus:ring-00"],
        ["ring-00 kills ring-2", "focus:outline-none focus:ring-2 focus:ring-00"],
        ["inset-ring-00 alone", "focus:outline-none focus:inset-ring-00"],
        ["inset-ring-00 kills inset-ring-2", "focus:outline-none focus:inset-ring-2 focus:inset-ring-00"],
        ["border-00 alone", "focus:outline-none focus:border-00"],
        ["border-00 kills border-2", "focus:outline-none focus:border-2 focus:border-blue-500 focus:border-00"],
        ["border-t-00 alone", "focus:outline-none focus:border-t-00"],
        ["border-t-00 kills border-t-2", "focus:outline-none focus:border-t-2 focus:border-blue-500 focus:border-t-00"],
      ]) {
        assert.equal(analyzeTailwindOutline(classes).naked, true, `S6-05 failing (${label}): ${classes}`);
        assert.equal(
          scanUiContent(`<button className="${classes}">Go</button>`, "s605-bad.tsx", { tier: "floor" }).active.filter(
            (f) => f.ruleId === "dsaf/no-outline-none-naked"
          ).length,
          1,
          `S6-05 failing JSX (${label})`
        );
      }
      for (const zeroTok of ["focus:outline-00", "focus:outline-00.00", "focus:outline-.00", "focus:ring-00", "focus:inset-ring-00", "focus:border-00", "focus:border-t-00"]) {
        assert.equal(isInvisibleTwFocusUtility(zeroTok), true, `S6-05 isInvisibleTwFocusUtility(${zeroTok})`);
      }
      for (const [label, classes] of [
        ["outline-0.5", "focus:outline-0.5"],
        ["outline-05", "focus:outline-05"],
        ["ring-0.5", "focus:outline-none focus:ring-0.5"],
        ["border-0.5", "focus:outline-none focus:border-0.5 focus:border-blue-500"],
        ["border-t-0.5", "focus:outline-none focus:border-t-0.5 focus:border-blue-500"],
      ]) {
        assert.equal(analyzeTailwindOutline(classes).naked, false, `S6-05 clean (${label}): ${classes}`);
        assert.deepEqual(
          scanUiContent(`<button className="${classes}">Go</button>`, "s605-ok.tsx", { tier: "floor" }).active.filter(
            (f) => f.ruleId === "dsaf/no-outline-none-naked"
          ),
          [],
          `S6-05 clean JSX (${label})`
        );
      }

      // S6-06: nested-bracket alpha modifiers (e.g. /[theme(opacity[50])]) and zero-math alpha modifiers (/[calc(0%)])
      for (const [label, classes] of [
        ["shadow nested bracket", "focus:outline-none focus:shadow-[0_0_0_2px_#000]/[theme(opacity[50])]"],
        ["box-shadow nested bracket", "focus:outline-none focus:[box-shadow:0_0_0_2px_#000]/[theme(opacity[50])]"],
        ["ring nested bracket", "focus:outline-none focus:ring-2 focus:ring-blue-500/[theme(opacity[50])]"],
        ["outline nested bracket", "focus:outline-2 focus:outline-blue-500/[theme(opacity[50])]"],
      ]) {
        assert.equal(analyzeTailwindOutline(classes).naked, false, `S6-06 clean (${label})`);
        assert.deepEqual(
          scanUiContent(`<button className="${classes}">Go</button>`, "s606-ok.tsx", { tier: "floor" }).active.filter(
            (f) => f.ruleId === "dsaf/no-outline-none-naked"
          ),
          [],
          `S6-06 clean JSX (${label})`
        );
      }
      for (const [label, classes] of [
        ["transparent shadow + nested bracket alpha", "focus:outline-none focus:shadow-[0_0_0_2px_transparent]/[theme(opacity[50])]"],
        ["shadow/[calc(0%)]", "focus:outline-none focus:shadow-[0_0_0_2px_#000]/[calc(0%)]"],
        ["[box-shadow]/[calc(0%)]", "focus:outline-none focus:[box-shadow:0_0_0_2px_#000]/[calc(0%)]"],
        ["ring/[calc(0%)] kills ring-2", "focus:outline-none focus:ring-2 focus:ring-blue-500/[calc(0%)]"],
        ["outline/[calc(0%)]", "focus:outline-blue-500/[calc(0%)]"],
        ["bg/[calc(0%)]", "focus:outline-none focus:bg-[#000]/[calc(0%)]"],
      ]) {
        assert.equal(analyzeTailwindOutline(classes).naked, true, `S6-06 failing (${label})`);
        assert.equal(
          scanUiContent(`<button className="${classes}">Go</button>`, "s606-bad.tsx", { tier: "floor" }).active.filter(
            (f) => f.ruleId === "dsaf/no-outline-none-naked"
          ).length,
          1,
          `S6-06 failing JSX (${label})`
        );
      }

      // S6-07: TW_VISIBLE_INDICATOR_CORE_RE & TW_ALT_FOCUS_SHADOW_CORE_RE support alpha-modified shadow utilities
      for (const tok of [
        "focus-within:shadow-[0_0_0_2px_#000]/50",
        "focus-within:[box-shadow:0_0_0_2px_#000]/50",
        "focus-within:shadow-md/50",
      ]) {
        assert.equal(isTwVisibleIndicatorTok(tok), true, `S6-07 clean isTwVisibleIndicatorTok(${tok})`);
        assert.deepEqual(
          scanUiContent(`<div className="${tok}"><input className="outline-none" /></div>`, "s607-ok.tsx", { tier: "floor" }).active.filter(
            (f) => f.ruleId === "dsaf/no-outline-none-naked"
          ),
          [],
          `S6-07 clean JSX (${tok})`
        );
      }
      assert.deepEqual(
        scanUiContent('<button className="focus:outline-none focus:shadow-md/50">Go</button>', "s607-self-ok.tsx", { tier: "floor" }).active.filter(
          (f) => f.ruleId === "dsaf/no-outline-none-naked"
        ),
        [],
        "S6-07 clean self shadow-md/50"
      );
      for (const tok of [
        "focus-within:shadow-[0_0_0_2px_#000]/0",
        "focus-within:[box-shadow:0_0_0_2px_transparent]/50",
        "focus-within:shadow-md/0",
        "focus-within:shadow-md/[calc(0%)]",
      ]) {
        assert.equal(isTwVisibleIndicatorTok(tok), false, `S6-07 failing isTwVisibleIndicatorTok(${tok})`);
        assert.equal(
          scanUiContent(`<div className="${tok}"><input className="outline-none" /></div>`, "s607-bad.tsx", { tier: "floor" }).active.filter(
            (f) => f.ruleId === "dsaf/no-outline-none-naked"
          ).length,
          1,
          `S6-07 failing JSX (${tok})`
        );
      }
      for (const tok of ["focus:shadow-md/0", "focus:shadow-md/[calc(0%)]"]) {
        assert.equal(
          scanUiContent(`<button className="focus:outline-none ${tok}">Go</button>`, "s607-self-bad.tsx", { tier: "floor" }).active.filter(
            (f) => f.ruleId === "dsaf/no-outline-none-naked"
          ).length,
          1,
          `S6-07 failing self (${tok})`
        );
      }

      // S6-08: projectMdxAsAstro only treats lowercase HTML tags as MDX_VOID_TAGS / <code> raw text
      for (const [label, mdx] of [
        ["<Link> indented child", '<Link href="/docs">\n\n    <img src="/a.png" />\n</Link>\n'],
        ["<Input> indented child", '<Input name="q">\n\n    <img src="/b.png" />\n</Input>\n'],
        ["<Code> child", '<Code><img src="/c.png" /></Code>\n'],
      ]) {
        const proj = projectMdxAsAstro(mdx);
        assert.equal(proj.length, mdx.length, `S6-08 offset preservation (${label})`);
        assert.equal(
          scanUiContent(mdx, "s608-bad.mdx", { tier: "floor" }).active.filter((f) => f.ruleId === "dsaf/a11y-image-alt").length,
          1,
          `S6-08 failing (${label}): capitalized JSX component keeps children scanned`
        );
      }
      for (const [label, mdx] of [
        ["lowercase <link> void + indented code", '<link rel="stylesheet" href="/a.css">\n\n    <img src="/a.png" />\n'],
        ["lowercase <input> void + indented code", '<input type="text" aria-label="q">\n\n    <img src="/b.png" />\n'],
        ["lowercase <code>", '<code><img src="/c.png" /></code>\n'],
      ]) {
        assert.deepEqual(
          scanUiContent(mdx, "s608-ok.mdx", { tier: "floor" }).active,
          [],
          `S6-08 clean control (${label})`
        );
      }

      // S6-18: extractTwArbitraryBracket handles backslash escapes outside quotes inside [...]
      assert.equal(extractTwArbitraryBracket("content-[a\\]b]"), "a\\]b", "S6-18: escaped ] outside quotes");
      assert.equal(extractTwArbitraryBracket("[&[data-x=a\\]b]]:content-[a\\]b]"), "a\\]b", "S6-18: escaped ] in variant and utility");
      assert.equal(extractTwArbitraryBracket("content-[a\\'b]"), "a\\'b", "S6-18: escaped quote outside quotes");
      assert.equal(extractTwArbitraryBracket("bg-[a[b\\]c]d]"), "a[b\\]c]d", "S6-18: nested bracket with escaped ]");
      assert.equal(extractTwArbitraryBracket("before:content-['a\\'\\]b']"), "'a\\'\\]b'", "S6-18: escaped quote & bracket inside quotes");

      // S6-20: extractAtApplyStatements advances += 3 on \\\r\n inside quoted strings
      const s620Css = '.a { content: "x\\\r\ny; @apply fake;"; @apply before:content-["p\\\r\nq;"] outline-none; }\n';
      const s620Stmts = extractAtApplyStatements(s620Css);
      assert.equal(s620Stmts.length, 1, "S6-20: CRLF escaped continuation keeps quotes intact");
      assert.equal(s620Stmts[0].body, 'before:content-["p\\\r\nq;"] outline-none', "S6-20: full @apply body preserved across CRLF escape");
      assert.equal(
        scanUiContent(s620Css, "s620-bad.css", { tier: "floor" }).active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").length,
        1,
        "S6-20 failing: outline-none after CRLF escaped string detected"
      );
      assert.deepEqual(
        scanUiContent('.a { @apply before:content-["p\\\r\nq;"] focus:ring-2 outline-none; }\n', "s620-ok.css", { tier: "floor" }).active,
        [],
        "S6-20 clean control: focus:ring-2 covers outline-none after CRLF escaped string"
      );
    }
  });

  section("audit-7", () => {
    // Round 7 audit regressions (S7-04, S7-05, S7-06, S7-13, S7-15):
    {
      // S7-04: Named shadows & wrapper/target alt indicators in TW_SHADOW_VIS_BODY, TW_FOCUS_REP_CORE_RE,
      // companionApplyCovers, collectTwAltFocusIndicators, and twAltFocusIndicatorCovers.
      const s704ShadowOk = [
        '<button className="focus:outline-none focus:shadow">Go</button>',
        '<button className="focus:outline-none focus:shadow/50">Go</button>',
        '<button className="focus:outline-none focus:shadow-2xs">Go</button>',
        '<button className="focus:outline-none focus:shadow-xs">Go</button>',
        '<button className="focus:outline-none focus:shadow-sm">Go</button>',
        '<button className="focus:outline-none focus:shadow-md">Go</button>',
        '<button className="focus:outline-none focus:shadow-lg">Go</button>',
        '<button className="focus:outline-none focus:shadow-xl">Go</button>',
        '<button className="focus:outline-none focus:shadow-2xl">Go</button>',
        '<button className="focus:outline-none focus:shadow-inner">Go</button>',
        '<button className="focus-within:outline-none focus-within:shadow-md/50">Go</button>',
        '<div className="focus-within:shadow-md/50 [&_input]:outline-none"><input /></div>',
        '<div className="has-[:focus]:shadow-sm/50 [&_input]:outline-none"><input /></div>',
        '<div className="[&_input]:focus:shadow-md/50 [&_input]:outline-none"><input /></div>',
        '<div className="focus-within:bg-blue-500 [&_input]:outline-none"><input /></div>',
        '<div className="has-[:focus]:bg-blue-500 [&_input]:outline-none"><input /></div>',
        '<div className="[&_input]:focus:bg-blue-500 [&_input]:outline-none"><input /></div>',
        '<button className="focus-within:outline-none focus-within:bg-blue-500">Go</button>',
      ];
      for (const jsx of s704ShadowOk) {
        assert.deepEqual(
          scanUiContent(jsx, "s704-ok.tsx", { tier: "floor" }).active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked"),
          [],
          `S7-04 clean: ${jsx}`
        );
      }
      const s704ShadowBad = [
        '<button className="focus:outline-none focus:shadow-md/00">Go</button>',
        '<button className="focus-within:outline-none focus-within:shadow-md/00">Go</button>',
        '<button className="focus:outline-none focus:shadow-none">Go</button>',
        '<button className="focus:outline-none focus:shadow-md focus:shadow-none">Go</button>',
        '<button className="focus:outline-none focus:shadow-[0_0_0_2px_transparent]/50">Go</button>',
        '<div className="has-[:focus]:shadow-md/00 [&_input]:outline-none"><input /></div>',
        '<div className="has-[:focus]:shadow-[0_0_0_2px_transparent]/50 [&_input]:outline-none"><input /></div>',
        '<button className="outline-none has-[:focus]:bg-blue-500">Go</button>',
        '<button className="focus-within:outline-none focus-within:bg-blue-500/00">Go</button>',
        '<div className="has-[:focus]:bg-transparent [&_input]:outline-none"><input /></div>',
        '<div tabIndex={0} className="[&_input]:focus:bg-blue-500 outline-none"><input /></div>',
      ];
      for (const jsx of s704ShadowBad) {
        assert.equal(
          scanUiContent(jsx, "s704-bad.tsx", { tier: "floor" }).active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").length,
          1,
          `S7-04 failing: ${jsx}`
        );
      }
      const s704Defs = companionDefsOfCssText(
        [
          ".wrap-fw { @apply focus-within:shadow-md/50; }",
          ".wrap-has { @apply has-[:focus]:shadow-sm/50; }",
          ".wrap-zero { @apply focus-within:shadow-md/00; }",
          ".wrap-trans { @apply has-[:focus]:shadow-[0_0_0_2px_transparent]/50; }",
          ".wrap-cancel { @apply has-[:focus]:shadow-sm/50 has-[:focus]:shadow-none; }",
          ".wrap-cond { @apply dark:has-[:focus]:shadow-sm/50; }",
          ".wrap-targ { @apply [&_input]:focus:shadow-md/50; }",
        ].join("\n")
      );
      assert.equal(s704Defs.get("wrap-fw")[2], 1, "S7-04: focus-within:shadow-md/50 sets coverWrapper=1");
      assert.equal(s704Defs.get("wrap-has")[2], 1, "S7-04: has-[:focus]:shadow-sm/50 sets coverWrapper=1");
      assert.equal(s704Defs.get("wrap-has")[1], 0, "S7-04: has-[:focus]:shadow-sm/50 keeps cover=0");
      assert.equal(s704Defs.get("wrap-zero")[2], 0, "S7-04: shadow-md/00 keeps coverWrapper=0");
      assert.equal(s704Defs.get("wrap-trans")[2], 0, "S7-04: transparent shadow keeps coverWrapper=0");
      assert.equal(s704Defs.get("wrap-cancel")[2], 0, "S7-04: cancelled has-[:focus] shadow keeps coverWrapper=0");
      assert.equal(s704Defs.get("wrap-cond")[2], 0, "S7-04: conditional dark:has-[:focus] shadow keeps coverWrapper=0");
      assert.equal(s704Defs.get("wrap-targ")[2], 0, "S7-04: target-prefixed shadow does not cover wrapper self");
      const s704Blocks = extractCssRuleBlocks(".wrap { @apply focus-within:shadow-md/50; }\n.wrap-has { @apply has-[:focus]:shadow-sm/50; }\n");
      assert.deepEqual(
        scanUiContent('<div className="wrap outline-none"><input aria-label="a" /></div>\n', "s704-comp-fw.tsx", {
          tier: "floor",
          externalCssBlocks: s704Blocks,
        }).active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked"),
        [],
        "S7-04: companion .wrap { @apply focus-within:shadow-md/50 } covers wrapper outline-none"
      );
      assert.deepEqual(
        scanUiContent('<div className="wrap-has outline-none"><input aria-label="a" /></div>\n', "s704-comp-has.tsx", {
          tier: "floor",
          externalCssBlocks: s704Blocks,
        }).active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked"),
        [],
        "S7-04: companion .wrap-has { @apply has-[:focus]:shadow-sm/50 } covers wrapper outline-none"
      );
      assert.equal(
        scanUiContent('<button className="wrap-has outline-none">Go</button>\n', "s704-comp-btn.tsx", {
          tier: "floor",
          externalCssBlocks: s704Blocks,
        }).active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").length,
        1,
        "S7-04: companion has-[:focus] must NOT cover focusable <button> outline-none"
      );

      // S7-05: Outside-quote backslash escapes (\x, \\\r\n) across Tailwind variant/token/mask scanners.
      const s705Br1 = "[&[data-x=a\\]b]]";
      const s705Br2 = "[&[data-x=a\\\r\nb]]";
      assert.equal(findTwBalancedEnd(s705Br1, 0, "[", "]"), s705Br1.length - 1, "S7-05: findTwBalancedEnd skips \\]");
      assert.equal(findTwBalancedEnd(s705Br2, 0, "[", "]"), s705Br2.length - 1, "S7-05: findTwBalancedEnd skips \\\\\\r\\n");
      assert.deepEqual(
        scanTwTokensWithOffsets("content-[a\\'b] outline-none").map((t) => t.tok),
        ["content-[a\\'b]", "outline-none"],
        "S7-05: scanTwTokensWithOffsets skips outside-quote \\'"
      );
      assert.deepEqual(
        scanTwTokensWithOffsets("foo\\ outline-none").map((t) => t.tok),
        ["foo\\", "outline-none"],
        "S7-05: scanTwTokensWithOffsets does not swallow space outside brackets"
      );
      assert.deepEqual(
        scanTwTokensWithOffsets("content-[a\\\r\nb] outline-none").map((t) => t.tok),
        ["content-[a\\\r\nb]", "outline-none"],
        "S7-05: scanTwTokensWithOffsets skips outside-quote \\\\\\r\\n inside brackets"
      );
      const s705Parts1 = splitTwTokenParts("[&[data-x=a\\]b]]:outline-none");
      assert.equal(s705Parts1.valid, true, "S7-05: splitTwTokenParts accepts escaped ] in variant");
      assert.equal(s705Parts1.core, "outline-none");
      const s705Parts2 = splitTwTokenParts("[&[data-x=a\\]b]]:w-[100vw]");
      assert.equal(s705Parts2.valid, true, "S7-05: splitTwTokenParts accepts escaped ] with w-[100vw]");
      assert.equal(s705Parts2.core, "w-[100vw]");
      const s705Parts3 = splitTwTokenParts("content-[a\\'b]");
      assert.equal(s705Parts3.valid, true, "S7-05: splitTwTokenParts accepts escaped quote outside quotes");
      assert.equal(getTwUtilityPart("[&[data-x=a\\]b]]:outline-none"), "outline-none", "S7-05: getTwUtilityPart skips \\]");
      assert.ok(
        splitTailwindVariants("[&[data-x=a\\]b]]:outline-none").condPrefixes.has("[&[data-x=a\\]b]]"),
        "S7-05: splitTailwindVariants preserves escaped ] in self arbitrary variant"
      );
      assert.ok(
        splitTailwindVariants("[&_[data-x=a\\]b]]:outline-none").targetPrefixes.has("[&_[data-x=a\\]b]]"),
        "S7-05: splitTailwindVariants preserves escaped ] in target arbitrary variant"
      );
      assert.equal(
        maskTailwindQuotedContentPreservingLines("content-[a\\'b] outline-none", "j", false, { preserveBracketQuotes: true }).trim(),
        "outline-none",
        "S7-05: maskTailwindQuotedContentPreservingLines skips \\' outside quotes"
      );
      assert.equal(
        maskTailwindQuotedContentPreservingLines("[a\\\r\n'b'] \"c\"", "j", false),
        "[a\\\r\njjj] \"c\"",
        "S7-05: maskTailwindQuotedContentPreservingLines skips \\\\\\r\\n outside quotes"
      );
      assert.equal(
        maskAtApplyQuotedStringsPreservingLines("content-[a\\'b] \"x\" outline-none", "j"),
        "content-[a\\'b] jjj outline-none",
        "S7-05: maskAtApplyQuotedStringsPreservingLines skips \\' outside quotes"
      );
      assert.equal(
        maskAtApplyQuotedStringsPreservingLines("[a\\\r\nb] \"x\" outline-none", "j"),
        "[a\\\r\nb] jjj outline-none",
        "S7-05: maskAtApplyQuotedStringsPreservingLines skips \\\\\\r\\n outside quotes"
      );
      assert.equal(
        scanUiContent('<button class="[&[data-x=a\\]b]]:outline-none">a</button>\n', "s705-a.html", { tier: "floor" }).active.filter(
          (f) => f.ruleId === "dsaf/no-outline-none-naked"
        ).length,
        1,
        "S7-05: [&[data-x=a\\]b]]:outline-none caught"
      );
      assert.equal(
        scanUiContent('<div className="[&[data-x=a\\]b]]:w-[100vw]" />\n', "s705-b.tsx", { tier: "floor" }).active.filter(
          (f) => f.ruleId === "dsaf/no-100vw"
        ).length,
        1,
        "S7-05: [&[data-x=a\\]b]]:w-[100vw] caught"
      );
      assert.equal(
        scanUiContent('<button class="content-[a\\\'b] outline-none">b</button>\n', "s705-c.html", { tier: "floor" }).active.filter(
          (f) => f.ruleId === "dsaf/no-outline-none-naked"
        ).length,
        1,
        "S7-05: content-[a\\'b] outline-none caught"
      );
      assert.equal(
        scanUiContent('.a { @apply content-[a\\\'b] outline-none; }\n', "s705-d.css", { tier: "floor" }).active.filter(
          (f) => f.ruleId === "dsaf/no-outline-none-naked"
        ).length,
        1,
        "S7-05: @apply content-[a\\'b] outline-none caught"
      );
      assert.deepEqual(
        scanUiContent('<button class="[&[data-x=a\\]b]]:outline-none [&[data-x=a\\]b]]:focus-visible:ring-2">ok</button>\n', "s705-ok.html", {
          tier: "floor",
        }).active,
        [],
        "S7-05 clean control: paired escaped variant passes"
      );

      // S7-06 & S7-13: projectMdxAsAstro case-sensitive </code> and O(N) unclosed <code> perf cache.
      const s706Nested = '<code><Code>x</Code><img src="/e.png" /></code>\n';
      assert.deepEqual(
        scanUiContent(s706Nested, "s706-ok.mdx", { tier: "floor" }).active,
        [],
        "S7-13: <code> does not close early at </Code>"
      );
      const s706Outer = '<Link>\n<code><Code>x</Code></code>\n\n    <span style={{ color: "#ff00aa" }} />\n</Link>\n';
      assert.equal(
        scanUiContent(s706Outer, "s706-outer.mdx", { tier: "all" }).active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length,
        1,
        "S7-13: <Link> depth preserved across <code><Code>x</Code></code>"
      );
      const s706PerfT0 = performance.now();
      const s706Unclosed = "<code>x\n".repeat(60_000);
      const s706Proj = projectMdxAsAstro(s706Unclosed);
      const s706Elapsed = performance.now() - s706PerfT0;
      assert.equal(s706Proj.length, s706Unclosed.length, "S7-06: unclosed <code> preserves length");
      assert.ok(s706Elapsed < budgetMs(5000), `S7-06: 60k unclosed <code> must finish in <5000ms (got ${s706Elapsed.toFixed(1)}ms)`);

      // S7-15: decodeSourceBytes requires head.length >= 4 and >= 2 NULs for BOM-less UTF-16 heuristic.
      assert.equal(decodeSourceBytes(Buffer.from([0x00])), null, "S7-15: 1-byte [0x00] returns null");
      assert.equal(decodeSourceBytes(Buffer.from([0x00, 0x01])), null, "S7-15: 2-byte [0x00, 0x01] returns null");
      assert.equal(decodeSourceBytes(Buffer.from([0x00, 0x01, 0x02])), null, "S7-15: 3-byte [0x00, 0x01, 0x02] returns null");
      assert.equal(decodeSourceBytes(Buffer.from([0x00, 0x01, 0x02, 0x03])), null, "S7-15: 4-byte single NUL returns null");
      assert.equal(decodeSourceBytes(Buffer.from("ab", "utf16le")), "ab", "S7-15 clean control: 4-byte BOM-less UTF-16LE decodes");
      assert.equal(decodeSourceBytes(Buffer.from("ab", "utf16le").swap16()), "ab", "S7-15 clean control: 4-byte BOM-less UTF-16BE decodes");
    }
  });

  section("audit-8", () => {
    // Round 8 audit regressions (S8-02, S8-06, S8-07, S8-08, S8-09, S8-10/C8-05, S8-20, S8-21, S8-23, S8-24):
    {
      // S8-02: maskTailwindQuotedContentPreservingLines O(N) EOF unclosed bracket caching & nested content-[...] masking
      const s802PerfSrc = "content-[ ".repeat(16_000);
      const s802T0 = performance.now();
      const s802MaskedPerf = maskTailwindQuotedContentPreservingLines(s802PerfSrc);
      const s802ScanPerf = scanUiContent(`<button className="${s802PerfSrc}">Go</button>`, "s802-perf.tsx", { tier: "all" });
      const s802Elapsed = performance.now() - s802T0;
      assert.equal(s802MaskedPerf, s802PerfSrc, "S8-02: unclosed content-[ leaves input unchanged in O(N)");
      assert.equal(s802ScanPerf.active.length, 0);
      assert.ok(s802Elapsed < budgetMs(5000), `S8-02: 16k unclosed content-[ must finish in <5000ms (got ${s802Elapsed.toFixed(1)}ms)`);
      const s802Nested = "content-[unclosed content-[bg-[#ff00aa]] outline-none";
      assert.equal(
        maskTailwindQuotedContentPreservingLines(s802Nested).replace(/\s+/g, " ").trim(),
        "content-[unclosed outline-none",
        "S8-02: nested valid content-[...] still masks cleanly after outer unclosed content-["
      );
      const s802NestedScan = scanUiContent(
        '<button className="outline-none content-[unclosed content-[bg-[#ff00aa]]">Go</button>',
        "s802-nested.tsx",
        { tier: "all" }
      );
      assert.equal(s802NestedScan.active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").length, 1);
      assert.equal(s802NestedScan.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 0);
      const s802TailT0 = performance.now();
      const s802TailRes = maskTailwindQuotedContentPreservingLines("content-[ ".repeat(16_000) + "content-[x] outline-none");
      assert.ok(performance.now() - s802TailT0 < budgetMs(5000), "S8-02: 16k unclosed content-[ + trailing content-[x] finishes in <5000ms");
      assert.equal(s802TailRes.slice(-24).trim(), "outline-none", "S8-02: trailing content-[x] after 16k unclosed content-[ still masks");

      // S8-06: splitTwColonSegmentsRaw skips outside-quote \ escapes
      assert.deepEqual(
        splitTwColonSegmentsRaw("[&[data-x=a\\'b]]:hover:bg-surface").map((seg) => seg.seg),
        ["[&[data-x=a\\'b]]", "hover", "bg-surface"],
        "S8-06: splitTwColonSegmentsRaw splits past outside-quote \\'"
      );
      assert.equal(
        scanUiContent('<button className="disabled:opacity-50 [&[data-x=a\\\'b]]:hover:bg-surface">Go</button>', "s806-hov.tsx", { tier: "all" }).active.filter(
          (f) => f.ruleId === "dsaf/no-hover-on-disabled"
        ).length,
        1,
        "S8-06: [&[data-x=a\\'b]]:hover:bg-surface is caught by dsaf/no-hover-on-disabled"
      );
      assert.equal(
        scanUiContent('<button className="[&[data-x=a\\\'b]]:disabled:cursor-pointer">Go</button>', "s806-cur.tsx", { tier: "all" }).active.filter(
          (f) => f.ruleId === "dsaf/disabled-cursor"
        ).length,
        1,
        "S8-06: [&[data-x=a\\'b]]:disabled:cursor-pointer is caught by dsaf/disabled-cursor"
      );
      assert.deepEqual(
        scanUiContent('<button className="disabled:opacity-50 [&[data-x=a\\\'b]]:enabled:hover:bg-surface [&[data-x=a\\\'b]]:disabled:cursor-not-allowed">Go</button>', "s806-ok.tsx", {
          tier: "all",
        }).active.filter((f) => f.ruleId === "dsaf/no-hover-on-disabled" || f.ruleId === "dsaf/disabled-cursor"),
        [],
        "S8-06 clean control: guarded hover and safe disabled cursor pass"
      );

      // S8-07: extractClassAttributes Svelte loop skips outside-quote \ escapes so content-[a\'b] does not swallow {expr}
      assert.equal(
        scanUiContent('<div tabIndex={0} class="content-[a\\\'b] {ok ? \'outline-none\' : \'\'}">x</div>\n', "s807-bad.svelte", { tier: "floor" }).active.filter(
          (f) => f.ruleId === "dsaf/no-outline-none-naked"
        ).length,
        1,
        "S8-07: Svelte content-[a\\'b] does not swallow {ok ? 'outline-none' : ''}"
      );
      assert.deepEqual(
        scanUiContent('<div class="content-[a\\\'b] {ok ? \'px-2\' : \'\'}">x</div>\n', "s807-ok.svelte", { tier: "floor" }).active,
        [],
        "S8-07 clean control: Svelte content-[a\\'b] with safe branch passes"
      );

      // S8-08: coversRemoval runs findConditionalKillers for wrapperMatch replacements too
      for (const badCls of [
        "focus-within:ring-2 dark:focus-within:shadow-none [&_input]:outline-none",
        "has-[:focus]:ring-2 dark:has-[:focus]:shadow-none [&_input]:outline-none",
      ]) {
        assert.equal(analyzeTailwindOutline(badCls).naked, true, `S8-08 failing: ${badCls}`);
        assert.equal(
          scanUiContent(`<div className="${badCls}"><input /></div>`, "s808-bad.tsx", { tier: "floor" }).active.filter(
            (f) => f.ruleId === "dsaf/no-outline-none-naked"
          ).length,
          1,
          `S8-08 failing JSX: ${badCls}`
        );
      }
      for (const okCls of [
        "focus-within:ring-2 dark:focus-within:shadow-none dark:focus-within:outline-2 [&_input]:outline-none",
        "has-[:focus]:ring-2 dark:has-[:focus]:shadow-none dark:[&_input]:focus-visible:ring-2 [&_input]:outline-none",
      ]) {
        assert.equal(analyzeTailwindOutline(okCls).naked, false, `S8-08 clean: ${okCls}`);
        assert.deepEqual(
          scanUiContent(`<div className="${okCls}"><input /></div>`, "s808-ok.tsx", { tier: "floor" }).active.filter(
            (f) => f.ruleId === "dsaf/no-outline-none-naked"
          ),
          [],
          `S8-08 clean JSX: ${okCls}`
        );
      }

      // S8-09: scanCssTemplateSpanFloor dynamic ${...} 100vw respects gutter cap & viewport-layer exemptions
      for (const okTpl of [
        'const Box = styled.div`max-width: ${full ? "calc(100vw - 32px)" : "100%"};`;',
        'const Box = styled.div`position: fixed; width: ${full ? "100vw" : "100%"};`;',
        'const Global = createGlobalStyle`dialog[open] { width: ${full ? "100vw" : "100%"}; }`;',
      ]) {
        assert.deepEqual(
          scanUiContent(okTpl, "s809-ok.tsx", { tier: "floor" }).active.filter((f) => f.ruleId === "dsaf/no-100vw"),
          [],
          `S8-09 clean: ${okTpl}`
        );
      }
      for (const badTpl of [
        'const Box = styled.div`width: ${full ? "100vw" : "100%"};`;',
        'const Box = styled.div`max-width: ${full ? "calc(100vw - 4px)" : "100%"};`;',
      ]) {
        assert.equal(
          scanUiContent(badTpl, "s809-bad.tsx", { tier: "floor" }).active.filter((f) => f.ruleId === "dsaf/no-100vw").length,
          1,
          `S8-09 failing: ${badTpl}`
        );
      }

      // S8-10 / C8-05: projectMdxAsAstro balances nested lowercase non-self-closing <code> tags with O(N) noCloseCodeFrom caching
      assert.deepEqual(
        scanUiContent('<code><code>x</code><img src="/e.png" /></code>\n', "s810-ok.mdx", { tier: "floor" }).active,
        [],
        "S8-10: nested <code><code>x</code><img .../></code> keeps img inside outer <code>"
      );
      assert.deepEqual(
        scanUiContent('<code><code /><img src="/e.png" /></code>\n', "s810-sc.mdx", { tier: "floor" }).active,
        [],
        "S8-10: self-closing <code /> inside <code> does not close outer <code> early"
      );
      const s810Outer = '<Link>\n<code><code>x</code><img src="/e.png" /></code>\n\n    <span style={{ color: "#ff00aa" }} />\n</Link>\n';
      const s810OuterRes = scanUiContent(s810Outer, "s810-outer.mdx", { tier: "all" }).active;
      assert.equal(s810OuterRes.filter((f) => f.ruleId === "dsaf/a11y-image-alt").length, 0);
      assert.equal(s810OuterRes.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 1);
      assert.equal(
        scanUiContent('<code><code>x</code></code><img src="/e.png" />\n', "s810-bad.mdx", { tier: "floor" }).active.filter(
          (f) => f.ruleId === "dsaf/a11y-image-alt"
        ).length,
        1,
        "S8-10 failing control: img after outer </code> is still checked"
      );
      const s810PerfT0 = performance.now();
      const s810MixedUnclosed = "<code>x\n".repeat(30_000) + '<code><img src="/e.png" /></code>\n';
      const s810Proj = projectMdxAsAstro(s810MixedUnclosed);
      const s810Elapsed = performance.now() - s810PerfT0;
      assert.equal(s810Proj.length, s810MixedUnclosed.length);
      assert.ok(s810Elapsed < budgetMs(5000), `S8-10: 30k unclosed <code> + trailing valid <code> must finish in <5000ms (got ${s810Elapsed.toFixed(1)}ms)`);
      assert.deepEqual(scanUiContent(s810MixedUnclosed, "s810-tail.mdx", { tier: "floor" }).active, [], "S8-10: trailing closed <code> after unclosed <code> still masks");

      // S8-20: namedColorsInValue skips unquoted \ escapes inside skipBalanced and outer loop
      assert.deepEqual(namedColorsInValue("url(/a\\) red)"), [], "S8-20: escaped ) inside url() does not expose red");
      assert.deepEqual(
        namedColorsInValue("url(/a\\) red) green"),
        [{ word: "green", index: 14 }],
        "S8-20: color after url(/a\\) red) is still detected"
      );
      assert.deepEqual(namedColorsInValue("\\' blue"), [{ word: "blue", index: 3 }], "S8-20: outer escaped quote with space does not swallow color");
      assert.deepEqual(namedColorsInValue("\\'blue"), [], "S9-14: CSS escaped quote starts ident 'blue, not blue");
      assert.deepEqual(namedColorsInValue("\\red"), [{ word: "red", index: 0 }], "S9-14: CSS \\red decodes \\r to r -> red");
      assert.deepEqual(namedColorsInValue("\\\\red"), [], "S9-14: CSS \\\\red decodes to literal \\red, not red");

      // S8-21: style-object-color matchParens skips unquoted \ escapes
      assert.equal(colorLiteralIn("url(/a\\(#ff0000)"), null, "S8-21: url(/a\\(#ff0000) keeps url balanced and masked");
      assert.equal(colorLiteralIn("url(/a\\)#ff0000)"), null, "S8-21: url(/a\\)#ff0000) keeps url balanced and masked");
      assert.equal(colorLiteralIn("url(/a\\) rgb(1, 2, 3))"), null, "S8-21: url(/a\\) rgb(...)) stays masked");
      assert.equal(colorLiteralIn("url(/a\\)x) #ff0000"), "#ff0000", "S8-21 clean control: color after url() still detected");

      // S8-23: shadow-transparent & cancelling invisible bg-* / shadow-* tokens in collectTwAltFocusIndicators
      assert.equal(isInvisibleTwFocusUtility("focus:shadow-transparent"), true, "S8-23: shadow-transparent is invisible");
      assert.equal(isInvisibleTwFocusUtility("focus:shadow-transparent/50"), true, "S8-23: shadow-transparent/50 is invisible");
      for (const badAltCls of [
        "focus:outline-none focus:shadow-transparent",
        "focus:outline-none focus:shadow-md focus:shadow-transparent",
        "focus:outline-none focus:bg-blue-500 focus:bg-transparent",
        "focus:outline-none focus:bg-blue-500 focus:bg-blue-500/0",
        "focus:outline-none focus:bg-blue-500 dark:focus:bg-transparent",
        "data-[highlighted]:outline-none data-[highlighted]:shadow-md data-[highlighted]:shadow-transparent",
        "data-[highlighted]:outline-none data-[highlighted]:shadow-md data-[highlighted]:shadow-none",
        "data-[highlighted]:outline-none data-[highlighted]:bg-blue-500 data-[highlighted]:bg-transparent",
      ]) {
        assert.equal(analyzeTailwindOutline(badAltCls).naked, true, `S8-23 failing: ${badAltCls}`);
      }
      for (const okAltCls of [
        "focus:outline-none focus:bg-transparent focus:bg-blue-500",
        "focus:outline-none bg-transparent focus:bg-blue-500",
        "focus:outline-none focus:bg-blue-500 dark:focus:bg-transparent dark:focus:bg-slate-800",
        "focus:outline-none focus:bg-blue-500 dark:focus:bg-transparent dark:focus:ring-2",
        "data-[highlighted]:outline-none data-[highlighted]:shadow-transparent data-[highlighted]:shadow-md",
      ]) {
        assert.equal(analyzeTailwindOutline(okAltCls).naked, false, `S8-23 clean: ${okAltCls}`);
      }

      // S8-24: scanPhysicalStylePropsForRtl honors rtlIndex() text-align mirror across all selector branches
      for (const okCss of [
        '.a { text-align: left; }\n[dir="rtl"] .a { text-align: right; }\n',
        '.a { text-align: right; }\n:dir(rtl) .a { text-align: left; }\n',
        '.a { text-align: left; }\n[dir="rtl"] .a { text-align: start; }\n',
        '.a, .b { text-align: left; }\n[dir="rtl"] .a { text-align: right; }\n[dir="rtl"] .b { text-align: right; }\n',
      ]) {
        assert.equal(
          scanUiContent(okCss, "s824-ok.css", { tier: "reflex", rtl: true }).active.filter((f) => f.ruleId === "dsaf/no-physical-properties").length,
          0,
          `S8-24 clean: ${okCss.trim()}`
        );
      }
      for (const badCss of [
        '.a, .b { text-align: left; }\n[dir="rtl"] .a { text-align: right; }\n',
        '.a { text-align: left; }\n[dir="rtl"] .a { text-align: left; }\n',
        '.a { text-align: left; }\n[dir="rtl"] .a { margin-right: 0; }\n',
      ]) {
        assert.equal(
          scanUiContent(badCss, "s824-bad.css", { tier: "reflex", rtl: true }).active.filter((f) => f.ruleId === "dsaf/no-physical-properties").length,
          1,
          `S8-24 failing: ${badCss.trim()}`
        );
      }
    }
  });

  section("audit-9", () => {
    // Round 9 audit regressions (S9-03, S9-04, S9-05, S9-06, S9-14, S9-16):
    {
      // S9-03: CRLF line continuations (\\\r\n) inside JS string/template literals never terminate strings early
      assert.deepEqual(
        scanUiContent('<div tabIndex={0} style={{ content: "x\\\r\ny", outline: "none" }} />\n', "s903-outline.tsx", { tier: "floor" }).active.map((f) => f.ruleId),
        ["dsaf/no-outline-none-naked"],
        "S9-03: CRLF continuation before outline: none still flags dsaf/no-outline-none-naked"
      );
      assert.deepEqual(
        scanUiContent('<div style={{ content: "x\\\r\ny", width: "100vw" }} />\n', "s903-width.tsx", { tier: "floor" }).active.map((f) => f.ruleId),
        ["dsaf/no-100vw"],
        "S9-03: CRLF continuation before width: 100vw still flags dsaf/no-100vw"
      );
      assert.deepEqual(
        scanUiContent('<div style={{ width: w ? "100\\\r\nvw" : "100%" }} />\n', "s903-tern.tsx", { tier: "floor" }).active.map((f) => f.ruleId),
        ["dsaf/no-100vw"],
        "S9-03: CRLF continuation inside ternary width branch still flags dsaf/no-100vw"
      );
      assert.deepEqual(
        scanUiContent('const B = styled.div({ content: "x\\\r\ny", width: "100vw" });\n', "s903-styled.tsx", { tier: "floor" }).active.map((f) => f.ruleId),
        ["dsaf/no-100vw"],
        "S9-03: CRLF continuation inside styled.div object still flags dsaf/no-100vw"
      );
      assert.deepEqual(
        scanUiContent('const s = css({ content: "x\\\r\ny", outline: "none" });\n', "s903-css.tsx", { tier: "floor" }).active.map((f) => f.ruleId),
        ["dsaf/no-outline-none-naked"],
        "S9-03: CRLF continuation inside css({}) call still flags dsaf/no-outline-none-naked"
      );
      assert.deepEqual(
        scanUiContent('<div style={{ content: "x\\\r\ny", width: "100%" }} />\n', "s903-ok.tsx", { tier: "floor" }).active,
        [],
        "S9-03 clean control: CRLF continuation with safe width: 100% passes"
      );

      // S9-04: scanReflexChecks strips CSS comments inside inline style="..." before scanPhysicalStylePropsForRtl
      assert.deepEqual(
        scanUiContent('<div style="/* margin-left: 8px; padding-left: 4px; */ padding-inline-start: 4px">x</div>\n', "s904.html", { tier: "reflex", rtl: true }).active.filter(
          (f) => f.ruleId === "dsaf/no-physical-properties"
        ),
        [],
        "S9-04: commented physical props in HTML inline style emit 0 findings"
      );
      assert.deepEqual(
        scanUiContent('<div style="color: {cond ? \'red\' : \'blue\'}; /* margin-left: 8px; */">x</div>\n', "s904-cmt.svelte", { tier: "reflex", rtl: true }).active.filter(
          (f) => f.ruleId === "dsaf/no-physical-properties"
        ),
        [],
        "S9-04: commented physical props after Svelte brace expr emit 0 findings"
      );
      assert.equal(
        scanUiContent('<div style="color: {`/*`}; margin-left: 8px; color: {`*/`}">x</div>\n', "s904-brace.svelte", { tier: "reflex", rtl: true }).active.filter(
          (f) => f.ruleId === "dsaf/no-physical-properties"
        ).length,
        1,
        "S9-04: Svelte brace backtick /* ... */ does not mask live margin-left"
      );
      assert.equal(
        scanUiContent('<div style="margin-left: 8px;" dir="rtl">x</div>\n', "s904-live.html", { tier: "reflex" }).active.filter(
          (f) => f.ruleId === "dsaf/no-physical-properties"
        ).length,
        1,
        "S9-04 control: live physical prop in HTML inline style under dir=rtl is still flagged"
      );

      // S9-05: installAgentHook decodes UTF-16LE BOM / UTF-16BE BOM hook configs via decodeSourceBytes and rejects NUL binary
      const s905Dir = join(scratch, "s905-utf16");
      mkdirSync(join(s905Dir, ".claude"), { recursive: true });
      const s905Init = JSON.stringify({
        hooks: {
          PostToolUse: [
            { matcher: "Edit|Write", hooks: [{ type: "command", command: "npx -y @cyberskill/dsaf@0.9.1 hook stdin" }, { type: "command", command: "echo keep-me" }] },
          ],
        },
      });
      writeFileSync(join(s905Dir, ".claude/settings.json"), Buffer.from(`\ufeff${s905Init}`, "utf16le"));
      installAgentHook({ agent: "claude", dir: s905Dir, gate: "post-edit" });
      const s905After = JSON.parse(readFileSync(join(s905Dir, ".claude/settings.json"), "utf8"));
      assert.equal(s905After.hooks.PostToolUse.length, 1, "S9-05: UTF-16LE BOM .claude/settings.json updates cleanly");
      assert.deepEqual(
        s905After.hooks.PostToolUse[0].hooks.map((h) => h.command),
        [agentHookCommand("claude"), "echo keep-me"],
        "S9-05: existing non-DSAF hook preserved after UTF-16LE BOM upgrade"
      );
      writeFileSync(join(s905Dir, ".claude/settings.json"), Buffer.from([0x00, 0xff, 0x00, 0xfe, 0x01, 0x02]));
      assert.throws(() => installAgentHook({ agent: "claude", dir: s905Dir }), /is not valid JSON/, "S9-05 control: binary hook file is rejected");

      // S9-06: isDsafHookCmd boundary, quoting, -- hook, continuations, and custom quoted command preservation
      for (const goodCmd of [
        "npx -y @cyberskill/dsaf@0.9.1 -- hook stdin",
        'npx -y ""@cyberskill/dsaf@0.9.1"" \\\n  hook stdin',
        "npx -y ''@cyberskill/dsaf@0.9.1'' hook stdin",
        "npx -y @cyberskill/dsaf@0.9.1 \\\r\n  -- hook stdin --format cursor",
        'sh -c "npx -y \\"@cyberskill/dsaf@0.9.1\\" hook stdin"',
        'sh -c "npx -y ""@cyberskill/dsaf@0.9.1"" hook stdin"',
        "echo hi\n@cyberskill/dsaf@0.9.1 -- hook stdin",
      ]) {
        assert.equal(isDsafHookCmd(goodCmd), true, `S9-06 positive: ${goodCmd}`);
      }
      for (const badCmd of [
        "npx evil@cyberskill/dsaf hook",
        "npx -y @cyberskill/dsaf@0.9.1/subpath hook stdin",
        'printf "foo\n@cyberskill/dsaf@1.0.0 hook"',
        'echo "foo\n@cyberskill/dsaf@1.0.0 -- hook"',
        "npx -y @cyberskill/dsaf@0.9.1 --hook stdin",
      ]) {
        assert.equal(isDsafHookCmd(badCmd), false, `S9-06 negative: ${badCmd}`);
      }

      // S9-14: CSS <ident-token> escapes in namedColorsInValue per CSS Syntax Level 3
      for (const safeVal of [
        "\\\\red",
        "foo\\-red",
        "red\\-box",
        "red\\ ",
        "\\72  ed",
        "var(--red)",
        "100\\72 ed",
      ]) {
        assert.deepEqual(namedColorsInValue(safeVal), [], `S9-14 escaped ident must not match: ${safeVal}`);
      }
      for (const [hitVal, expected] of [
        ["red", [{ word: "red", index: 0 }]],
        ["\\72 ed", [{ word: "red", index: 0 }]],
        ["r\\65 d", [{ word: "red", index: 0 }]],
        ["\\72\\65\\64", [{ word: "red", index: 0 }]],
        ["linear-gradient(\\72 ed, blue)", [{ word: "red", index: 16 }, { word: "blue", index: 24 }]],
      ]) {
        assert.deepEqual(namedColorsInValue(hitVal), expected, `S9-14 CSS ident escape matches real color: ${hitVal}`);
      }

      // S9-16: iterative extractJsValueBranches / isDynamicColorFnMatchTokenized on 2000 chained ternaries (O(N), <= 5000ms)
      const s916Expr = Array.from({ length: 2000 }, (_, i) => `c${i} ? "0, 0, 0"`).join(" : ") + ' : "255, 0, 0"';
      const s916Raw = `rgb(\${${s916Expr}})`;
      const s916Match = { index: 0, text: `rgb(\${${" ".repeat(s916Expr.length)}})` };
      const s916T0 = performance.now();
      const s916Bad = isDynamicColorFnMatchTokenized(s916Match, s916Raw);
      const s916Elapsed = performance.now() - s916T0;
      assert.equal(s916Bad.tokenized, false, "S9-16: 2000 chained ternaries ending in literal 255, 0, 0 must detect untokenized color");
      assert.ok(s916Elapsed <= budgetMs(5000), `S9-16: 2000 chained ternaries must complete in <= 5000ms (got ${s916Elapsed.toFixed(1)}ms)`);

      const s916TokExpr = Array.from({ length: 2000 }, (_, i) => `c${i} ? "var(--r), var(--g), var(--b)"`).join(" : ") + ' : "var(--r2), var(--g2), var(--b2)"';
      const s916TokRaw = `rgb(\${${s916TokExpr}})`;
      const s916TokMatch = { index: 0, text: `rgb(\${${" ".repeat(s916TokExpr.length)}})` };
      assert.equal(isDynamicColorFnMatchTokenized(s916TokMatch, s916TokRaw).tokenized, true, "S9-16 clean control: 2000 chained var() ternaries remain tokenized");

      // S10-10: Svelte/JSX inline style="..." sanitizes comments and string/template literals inside {...} for RTL physical prop checks
      for (const safeSvelte of [
        '<div dir="rtl" style="color: {x ? /* margin-left: 4px; */ 1 : 2}">ok</div>\n',
        '<div dir="rtl" style="color: {x ? `margin-left: 4px;` : `0px`}">ok</div>\n',
        '<div dir="rtl" style="color: {x ? \'margin-left: 4px;\' : \\"0px\\"}">ok</div>\n',
        '<div dir="rtl" style="color: {`a ${x ? /* margin-left: 4px; */ \'padding-left: 4px;\' : `0px`} margin-right: 4px;`}">ok</div>\n',
      ]) {
        assert.deepEqual(
          scanUiContent(safeSvelte, "s1010-safe.svelte", { tier: "reflex", rtl: true }).active.filter((f) => f.ruleId === "dsaf/no-physical-properties"),
          [],
          `S10-10 safe Svelte style brace expression must produce 0 RTL findings: ${safeSvelte.trim()}`
        );
      }
      assert.equal(
        scanUiContent('<div dir="rtl" style="color: {x ? /* margin-left: 4px; */ 1 : 2}; margin-left: 4px;">bad</div>\n', "s1010-live.svelte", { tier: "reflex", rtl: true }).active.filter((f) => f.ruleId === "dsaf/no-physical-properties").length,
        1,
        "S10-10 clean control: live physical property outside {...} must still fire"
      );

      // S10-12: maskJsQuotedLiteralsPreservingLines restores template quote state after ${...} so trailing isComposing stays masked
      assert.equal(
        scanUiContent(
          'export const A = () => <input onKeyDown={(e) => { const msg = `a ${1} isComposing`; if (e.key === "Enter") submit(); }} />;\n',
          "s1012-bad.tsx",
          { tier: "reflex" }
        ).active.filter((f) => f.ruleId === "dsaf/no-unguarded-ime-keydown").length,
        1,
        "S10-12: trailing template text after ${1} containing isComposing must stay masked and fire dsaf/no-unguarded-ime-keydown"
      );
      assert.equal(
        scanUiContent(
          'export const B = () => <input onKeyDown={(e) => { const msg = `a ${ { x: `b ${2} c` } } isComposing`; if (e.key === "Enter") submit(); }} />;\n',
          "s1012-nested.tsx",
          { tier: "reflex" }
        ).active.filter((f) => f.ruleId === "dsaf/no-unguarded-ime-keydown").length,
        1,
        "S10-12: nested template/object inside ${...} restores outer backtick quote for trailing isComposing"
      );
      assert.deepEqual(
        scanUiContent(
          'export const C = () => <input onKeyDown={(e) => { const msg = `a ${1} b`; if (e.isComposing || e.key !== "Enter") return; submit(); }} />;\n',
          "s1012-ok.tsx",
          { tier: "reflex" }
        ).active.filter((f) => f.ruleId === "dsaf/no-unguarded-ime-keydown"),
        [],
        "S10-12 clean control: real e.isComposing guard outside template stays clean"
      );

      // S10-11: quotedEscLen across all 9 JS/dialect quote scanners so LF and CRLF \\\r\n match identically
      {
        const s1011Repros = [
          [
            "less",
            (nl) => `.a {\n  @r: "x\\${nl}; transition: all 200ms;";\n}\n`,
            (src) => scanUiContent(src, "s1011.less", { tier: "floor" }).active.map((f) => f.ruleId),
            [],
            () => assert.deepEqual(
              scanUiContent('.a {\n  transition: all 200ms;\n}\n', "s1011-ctrl.less", { tier: "floor" }).active.map((f) => f.ruleId),
              ["dsaf/no-transition-all"]
            ),
          ],
          [
            "mdx-import",
            (nl) => `import Foo from "a\\${nl};\n<video autoplay />\n";\n<main><p>ok</p></main>\n`,
            (src) => scanUiContent(src, "s1011.mdx", { tier: "floor" }).active.map((f) => f.ruleId),
            [],
            () => assert.deepEqual(
              scanUiContent('import Foo from "./Foo";\n<video autoplay />\n', "s1011-ctrl.mdx", { tier: "floor" }).active.map((f) => f.ruleId),
              ["dsaf/no-autoplay-unmuted"]
            ),
          ],
          [
            "video-attrs",
            (nl) => `<video autoplay muted={fn("x\\${nl}") && true} />\n`,
            (src) => scanUiContent(src, "s1011-video.tsx", { tier: "floor" }).active.map((f) => f.ruleId),
            [],
            () => assert.deepEqual(
              scanUiContent('<video autoplay muted={false} />\n', "s1011-video-ctrl.tsx", { tier: "floor" }).active.map((f) => f.ruleId),
              ["dsaf/no-autoplay-unmuted"]
            ),
          ],
          [
            "tw-apply-tpl",
            (nl) => `@apply w-[calc(1px\\${nl}+\${x})] before:content-["a\\${nl}\${y}"] outline-none;`,
            (src) => {
              const fullSrc = `const B = styled.div\`${src}\`;`;
              const startIdx = fullSrc.indexOf("`") + 1;
              const endIdx = fullSrc.lastIndexOf("`");
              const surf = buildTailwindScanSurfaceWithMapPreservingLines(
                fullSrc,
                false,
                { filePath: "s1011.tsx", braceExprs: true },
                [[startIdx, endIdx, false, true, true]]
              );
              return surf.text.trim().replace(/\r/g, "").replace(/ +/g, " ");
            },
            "@apply w-[calc(1px\\\n+____)] before: \n outline-none",
            () => {
              const lfSrc = 'const B = styled.div`@apply w-[calc(1px\\\n+${x})] before:content-["a\\\n${y} outline-none"] outline-none;`;\n';
              const crlfSrc = 'const B = styled.div`@apply w-[calc(1px\\\r\n+${x})] before:content-["a\\\r\n${y} outline-none"] outline-none;`;\n';
              assert.equal(
                scanUiContent(crlfSrc, "s1011-tw.tsx", { tier: "floor" }).active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").length,
                1
              );
              assert.equal(
                scanUiContent(crlfSrc, "s1011-tw.tsx", { tier: "floor" }).active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").length,
                scanUiContent(lfSrc, "s1011-tw.tsx", { tier: "floor" }).active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").length
              );
              assert.equal(
                scanUiContent('const B = styled.div`@apply before:content-["a\\\r\n${y} outline-none"];`;\n', "s1011-tw-ok.tsx", { tier: "floor" }).counts.floor,
                0
              );
            },
          ],
          [
            "ime-mask-quoted",
            (nl) => `export const A = () => <input onKeyDown={(e) => { const s = "a\\${nl}isComposing"; if (e.key === "Enter") submit(); }} />;\n`,
            (src) => scanUiContent(src, "s1011-ime1.tsx", { tier: "reflex" }).active.filter((f) => f.ruleId === "dsaf/no-unguarded-ime-keydown").length,
            1,
            () => assert.equal(
              scanUiContent('export const A = () => <input onKeyDown={(e) => { if (e.isComposing) return; if (e.key === "Enter") submit(); }} />;\n', "s1011-ime1-ok.tsx", { tier: "reflex" }).active.filter((f) => f.ruleId === "dsaf/no-unguarded-ime-keydown").length,
              0
            ),
          ],
          [
            "ime-fn-return-type",
            (nl) => `const onKey = (e: KeyboardEvent): "a\\${nl};" => { if (e.key === "Enter") submit(); };\nexport const A = () => <input onKeyDown={onKey} />;\n`,
            (src) => scanUiContent(src, "s1011-ime2.tsx", { tier: "reflex" }).active.filter((f) => f.ruleId === "dsaf/no-unguarded-ime-keydown").length,
            1,
            () => assert.equal(
              scanUiContent('const onKey = (e: KeyboardEvent): "a" => { if (e.isComposing) return; if (e.key === "Enter") submit(); };\nexport const A = () => <input onKeyDown={onKey} />;\n', "s1011-ime2-ok.tsx", { tier: "reflex" }).active.filter((f) => f.ruleId === "dsaf/no-unguarded-ime-keydown").length,
              0
            ),
          ],
          [
            "ime-obj-onkeydown",
            (nl) => `export const p = { onKeyDown: (e) => { const s = "a\\${nl},"; if (e.key === "Enter") submit(); } };\n`,
            (src) => scanUiContent(src, "s1011-ime3.tsx", { tier: "reflex" }).active.filter((f) => f.ruleId === "dsaf/no-unguarded-ime-keydown").length,
            1,
            () => assert.equal(
              scanUiContent('export const p = { onKeyDown: (e) => { if (e.isComposing) return; if (e.key === "Enter") submit(); } };\n', "s1011-ime3-ok.tsx", { tier: "reflex" }).active.filter((f) => f.ruleId === "dsaf/no-unguarded-ime-keydown").length,
              0
            ),
          ],
          [
            "ime-add-event-listener",
            (nl) => `el.addEventListener("keydown", (e) => { const s = "a\\${nl},"; if (e.key === "Enter") submit(); });\n`,
            (src) => scanUiContent(src, "s1011-ime4.ts", { tier: "reflex" }).active.filter((f) => f.ruleId === "dsaf/no-unguarded-ime-keydown").length,
            1,
            () => assert.equal(
              scanUiContent('el.addEventListener("keydown", (e) => { if (e.isComposing) return; if (e.key === "Enter") submit(); });\n', "s1011-ime4-ok.ts", { tier: "reflex" }).active.filter((f) => f.ruleId === "dsaf/no-unguarded-ime-keydown").length,
              0
            ),
          ],
          [
            "lit-templates",
            (nl) => `const v1 = (x) => html\`<div class=\${x ? "a\\${nl}}" : "b"}><img src="a.png"></div>\`;\nconst v2 = (x) => html\`<div>\${html\`<div>\${html\`<div>\${html\`<div>\${x ? "a\\${nl}}" : "b"}</div>\`}</div>\`}</div>\`}</div><img src="b.png">\`;\n`,
            (src) => scanUiContent(src, "s1011-lit.ts", { tier: "floor" }).active.filter((f) => f.ruleId === "dsaf/a11y-image-alt").length,
            2,
            () => assert.deepEqual(
              scanUiContent('const v = (x) => html`<div class=${x ? "a" : "b"}><img alt="ok" src="a.png"></div>`;\n', "s1011-lit-ok.ts", { tier: "floor" }).active.filter((f) => f.ruleId === "dsaf/a11y-image-alt"),
              []
            ),
          ],
          [
            "custom-prop-blanking",
            (nl) => `export const A = () => <div style={{ "--c": "a\\${nl}, #ff0000", color: "var(--fg)" }} />;\n`,
            (src) => scanUiContent(src, "s1011-cust.tsx", { tier: "reflex" }).active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length,
            0,
            () => assert.equal(
              scanUiContent('export const A = () => <div style={{ "--c": "var(--a)", color: "#ff0000" }} />;\n', "s1011-cust-ctrl.tsx", { tier: "reflex" }).active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length,
              1
            ),
          ],
        ];
        for (const [label, buildSrc, runCheck, expected, runCtrl] of s1011Repros) {
          const lfOut = runCheck(buildSrc("\n"));
          const crlfOut = runCheck(buildSrc("\r\n"));
          assert.deepEqual(crlfOut, expected, `S10-11 (${label}) CRLF must match expected`);
          assert.deepEqual(crlfOut, lfOut, `S10-11 (${label}) CRLF and LF must match identically`);
          runCtrl();
        }
      }

      // S10-13: extractDefaultExportDef resolves CRLF `export default Comp;\r\n` identically to LF
      {
        const s1013Dir = join(scratch, "s1013-crlf-default");
        mkdirSync(join(s1013Dir, "src"), { recursive: true });
        writeFileSync(join(s1013Dir, "package.json"), JSON.stringify({ name: "s1013-proj" }));
        writeFileSync(join(s1013Dir, "src/NoFwdCrlf.jsx"), "const NoFwdCrlf = () => <div />;\r\nexport default NoFwdCrlf;\r\n");
        writeFileSync(join(s1013Dir, "src/NoFwdLf.jsx"), "const NoFwdLf = () => <div />;\nexport default NoFwdLf;\n");
        writeFileSync(join(s1013Dir, "src/FwdCrlf.jsx"), "const FwdCrlf = (props) => <div {...props} />;\r\nexport default FwdCrlf;\r\n");
        const pCrlf = join(s1013Dir, "src/PageCrlf.jsx");
        const pLf = join(s1013Dir, "src/PageLf.jsx");
        const pFwd = join(s1013Dir, "src/PageFwd.jsx");
        writeFileSync(pCrlf, 'import NoFwdCrlf from "./NoFwdCrlf";\nexport const P = () => <><NoFwdCrlf id="dup" /><NoFwdCrlf id="dup" /></>;\n');
        writeFileSync(pLf, 'import NoFwdLf from "./NoFwdLf";\nexport const P = () => <><NoFwdLf id="dup" /><NoFwdLf id="dup" /></>;\n');
        writeFileSync(pFwd, 'import FwdCrlf from "./FwdCrlf";\nexport const P = () => <><FwdCrlf id="dup" /><FwdCrlf id="dup" /></>;\n');
        const crlfFindings = checkFile(pCrlf, { tier: "all", dsCss: false }).active.filter((f) => f.ruleId === "dsaf/a11y-no-duplicate-id");
        const lfFindings = checkFile(pLf, { tier: "all", dsCss: false }).active.filter((f) => f.ruleId === "dsaf/a11y-no-duplicate-id");
        assert.deepEqual(
          crlfFindings.map((f) => [f.ruleId, f.line]),
          lfFindings.map((f) => [f.ruleId, f.line]),
          "S10-13: CRLF export default Comp;\\r\\n resolves identically to LF"
        );
        assert.equal(crlfFindings.length, 0);
        assert.equal(
          checkFile(pFwd, { tier: "all", dsCss: false }).active.filter((f) => f.ruleId === "dsaf/a11y-no-duplicate-id").length,
          1,
          "S10-13 clean control: CRLF forwarding default export still catches duplicate id"
        );
      }

      // S10-14: splitShellCommandsAndWords (# comments) & isDsafHookCmd (env options + bash -c --) & findDsafHookPinMatches
      {
        assert.deepEqual(
          splitShellCommandsAndWords('echo hi # @cyberskill/dsaf@0.9.1 hook\nnpx -y @cyberskill/dsaf@0.9.1 hook stdin # tail').map((cmd) => cmd.map((w) => w.val)),
          [["echo", "hi"], ["npx", "-y", "@cyberskill/dsaf@0.9.1", "hook", "stdin"]],
          "S10-14: unquoted # comments after word boundaries skipped to EOL"
        );
        assert.deepEqual(
          splitShellCommandsAndWords('echo foo#bar "#keep"').map((cmd) => cmd.map((w) => w.val)),
          [["echo", "foo#bar", "#keep"]],
          "S10-14 control: mid-word and quoted # are preserved"
        );
        for (const envGood of [
          "env -i -u FOO --unset=BAR -C /tmp --chdir=/tmp -0 -v --debug -P /bin -- BAZ=1 npx -y @cyberskill/dsaf@0.9.1 hook stdin",
          'env -i -S "FOO" FOO=1 bash -c -- "npx -y @cyberskill/dsaf@0.9.1 hook stdin"',
          'env --ignore-environment --null --split-string=foo A=1 sh -c -- "node ./skill/scripts/dsaf-hook.mjs stdin"',
          "npx -y @cyberskill/dsaf@0.9.1 hook stdin # @cyberskill/dsaf@0.9.0 check",
        ]) {
          assert.equal(isDsafHookCmd(envGood), true, `S10-14 positive: ${envGood}`);
        }
        for (const envBad of [
          "echo hi # npx -y @cyberskill/dsaf@0.9.1 hook stdin",
          "echo @cyberskill/dsaf@0.9.1 hook stdin",
          'printf "%s" @cyberskill/dsaf@0.9.1 hook stdin',
          "npx -y @cyberskill/dsaf@0.9.1\t--\nhook stdin",
          'env -i bash -c -- "echo noop # npx -y @cyberskill/dsaf@0.9.1 hook stdin"',
        ]) {
          assert.equal(isDsafHookCmd(envBad), false, `S10-14 negative control: ${envBad}`);
        }
        const pinMatches = findDsafHookPinMatches('env -i FOO=1 bash -c -- "npx -y \\"@cyberskill/dsaf@0.9.1\\" hook stdin" # @cyberskill/dsaf@0.9.0 hook');
        assert.deepEqual(pinMatches.map((m) => m.version), ["0.9.1"], "S10-14: findDsafHookPinMatches extracts real pin and ignores # comment tail");
      }

      // S10-20: collectUiFiles precollectedFiles detects ancestor directory symlinks and matches walk order
      {
        const s1020Dir = join(scratch, "s1020-sym-ancestor");
        mkdirSync(join(s1020Dir, "z-src/sub"), { recursive: true });
        const realCss = join(s1020Dir, "z-src/a.css");
        const realSubCss = join(s1020Dir, "z-src/sub/b.css");
        writeFileSync(realCss, ".a { width: 100vw; }\n");
        writeFileSync(realSubCss, ".b { outline: none; }\n");
        if (trySymlink(join(s1020Dir, "z-src"), join(s1020Dir, "a-alias"), "dir")) {
          const walkRels = collectUiFiles(s1020Dir).map((f) => f.rel);
          const preRels = collectUiFiles(s1020Dir, {
            precollectedFiles: [
              join(s1020Dir, "a-alias/a.css"),
              join(s1020Dir, "a-alias/sub/b.css"),
              realCss,
              realSubCss,
            ],
          }).map((f) => f.rel);
          assert.deepEqual(walkRels, ["z-src/a.css", "z-src/sub/b.css"], "S10-20 walk baseline");
          assert.deepEqual(preRels, walkRels, "S10-20: precollectedFiles must route ancestor dir symlinks to symFiles and match walk order");

          // Control: when ONLY symlinked alias exists and real dir is not in precollectedFiles (e.g. non-excluded real target), still resolves cleanly without dropping
          const preAliasOnly = collectUiFiles(s1020Dir, {
            precollectedFiles: [join(s1020Dir, "a-alias/a.css")],
          }).map((f) => f.rel);
          assert.deepEqual(preAliasOnly, ["a-alias/a.css"], "S10-20 control: sole symlinked ancestor path still included when real path absent");
        }
      }

      // S11-04: sanitizeInlineBraceExprPreservingLines blanks regex literals inside inline style="{...}"
      {
        assert.deepEqual(
          scanUiContent(
            '<div dir="rtl" style="color: {/ margin-left: 4px; /.test(x) ? \'red\' : \'blue\'}">ok</div>\n',
            "s1104-safe.svelte",
            { tier: "reflex", rtl: true }
          ).active.filter((f) => f.ruleId === "dsaf/no-physical-properties"),
          [],
          "S11-04: regex containing 'margin-left: 4px;' inside style brace expression must produce 0 RTL findings"
        );
        assert.deepEqual(
          scanUiContent(
            '<div dir="rtl" style="color: {x ? \'red\' : / padding-left: 4px; /.test(y) ? \'blue\' : \'green\'}">ok</div>\n',
            "s1104-safe-cond.svelte",
            { tier: "reflex", rtl: true }
          ).active.filter((f) => f.ruleId === "dsaf/no-physical-properties"),
          [],
          "S11-04: regex after ternary ':' inside style brace expression must produce 0 RTL findings"
        );
        assert.equal(
          scanUiContent(
            '<div dir="rtl" style="color: {/color/.test(x) ? \'red\' : \'blue\'}; margin-left: 4px;">bad</div>\n',
            "s1104-ctrl-color.svelte",
            { tier: "reflex", rtl: true }
          ).active.filter((f) => f.ruleId === "dsaf/no-physical-properties").length,
          1,
          "S11-04 clean control: /color/ regex inside brace expr with live margin-left outside must still fire"
        );
        assert.equal(
          scanUiContent(
            '<div dir="rtl" style="width: {a / 2}; margin-left: 4px; height: {b / 2}">bad</div>\n',
            "s1104-ctrl-div.svelte",
            { tier: "reflex", rtl: true }
          ).active.filter((f) => f.ruleId === "dsaf/no-physical-properties").length,
          1,
          "S11-04 clean control: division '/' inside brace exprs does not mask live margin-left"
        );
      }

      // S11-05: findCssUrlParenClose & buildCssDelimCloseMap use quotedEscLen so CRLF \\\r\n matches LF identically
      {
        const s1105Cases = [
          [
            "url-quoted-crlf",
            (nl) => `.a { background: url("x\\${nl})#ff0000"); }\n.b { outline: none; }\n`,
            ["dsaf/no-outline-none-naked"],
            2,
          ],
          [
            "url-fallback-cache-crlf",
            (nl) => `.a { width: url(unclosed; background: url("x\\${nl})#ff0000"); }\n.b { outline: none; }\n`,
            ["dsaf/no-outline-none-naked"],
            2,
          ],
          [
            "delim-close-map-crlf",
            (nl) => `.a { foo: bar({ a: "x\\${nl}}" }); outline: none; }\n`,
            ["dsaf/no-outline-none-naked"],
            1,
          ],
        ];
        for (const [label, buildCss, expectedRules, expectedBlockCount] of s1105Cases) {
          const lfCss = buildCss("\n");
          const crlfCss = buildCss("\r\n");
          assert.equal(extractCssRuleBlocks(crlfCss).length, expectedBlockCount, `S11-05 (${label}) block count`);
          assert.equal(extractCssRuleBlocks(crlfCss).length, extractCssRuleBlocks(lfCss).length, `S11-05 (${label}) block parity`);
          const lfRules = scanUiContent(lfCss, `s1105-${label}.css`, { tier: "all" }).active.map((f) => f.ruleId);
          const crlfRules = scanUiContent(crlfCss, `s1105-${label}.css`, { tier: "all" }).active.map((f) => f.ruleId);
          assert.deepEqual(crlfRules, expectedRules, `S11-05 (${label}) CRLF expected rules`);
          assert.deepEqual(crlfRules, lfRules, `S11-05 (${label}) CRLF must match LF identically`);
        }
        assert.deepEqual(
          scanUiContent('.a { background: url("x\\\r\n)"); color: #ff0000; }\n', "s1105-ctrl-url.css", { tier: "all" }).active.map((f) => f.ruleId),
          ["dsaf/hardcoded-color"],
          "S11-05 clean control: real hardcoded color after CRLF url() still fires"
        );
        assert.deepEqual(
          scanUiContent('.a { foo: bar({ a: "x\\\r\n}" }); color: inherit; }\n', "s1105-ctrl-delim.css", { tier: "all" }).active,
          [],
          "S11-05 clean control: safe CSS after CRLF nested brace delimiter stays clean"
        );
      }

      // S11-06: maskJsQuotedLiteralsPreservingLines handles control) regexes and JSX/apostrophe prose without blanking e.isComposing
      {
        for (const [label, code] of [
          ["if-ctrl-regex", 'export const A = () => <input onKeyDown={(e) => { if (x) /\'/.test(y); if (e.isComposing) return; if (e.key === "Enter") submit(); }} />;\n'],
          ["while-ctrl-regex", 'export const A = () => <input onKeyDown={(e) => { while (x) /\'/.test(y); if (e.isComposing) return; if (e.key === "Enter") submit(); }} />;\n'],
          ["for-ctrl-regex", 'export const A = () => <input onKeyDown={(e) => { for (;x;) /\'/.test(y); if (e.isComposing) return; if (e.key === "Enter") submit(); }} />;\n'],
          ["with-ctrl-regex", 'export const A = () => <input onKeyDown={(e) => { with (x) /\'/.test(y); if (e.isComposing) return; if (e.key === "Enter") submit(); }} />;\n'],
          ["jsx-child-apostrophe", 'export const A = () => <input onKeyDown={(e) => { const label = <div>Don\'t</div>; if (e.isComposing) return; if (e.key === "Enter") submit(); }} />;\n'],
          ["jsx-child-leading-quote", 'export const A = () => <input onKeyDown={(e) => { const label = <div> \'hi</div>; if (e.isComposing) return; if (e.key === "Enter") submit(); }} />;\n'],
        ]) {
          assert.deepEqual(
            scanUiContent(code, `s1106-${label}.tsx`, { tier: "reflex" }).active.filter((f) => f.ruleId === "dsaf/no-unguarded-ime-keydown"),
            [],
            `S11-06 (${label}): e.isComposing on same line must NOT be blanked`
          );
        }
        for (const [label, code] of [
          ["ctrl-unguarded", 'export const A = () => <input onKeyDown={(e) => { if (x) /\'/.test(y); if (e.key === "Enter") submit(); }} />;\n'],
          ["jsx-expr-str-masked", 'export const A = () => <input onKeyDown={(e) => { const label = <div>Don\'t {\'isComposing\'}</div>; if (e.key === "Enter") submit(); }} />;\n'],
          ["kw-single-quote-masked", 'export const A = () => <input onKeyDown={(e) => { if (e.key === "Enter") { submit(); return\'isComposing\'; } }} />;\n'],
        ]) {
          assert.equal(
            scanUiContent(code, `s1106-ctrl-${label}.tsx`, { tier: "reflex" }).active.filter((f) => f.ruleId === "dsaf/no-unguarded-ime-keydown").length,
            1,
            `S11-06 clean control (${label}): must still fire dsaf/no-unguarded-ime-keydown`
          );
        }
      }

      // S11-07: collectUiFiles precollectedFiles handles case-variant roots (ciFs) & symlinked-root canonical paths while preserving Build/ casing
      {
        const s1107Real = join(scratch, "S1107-CaseRoot");
        const s1107LowerBuild = join(scratch, "s1107-lower-build");
        const s1107Sym = join(scratch, "s1107-sym-root");
        const s1107Outside = join(scratch, "s1107-outside");
        mkdirSync(join(s1107Real, "Build"), { recursive: true });
        mkdirSync(join(s1107Real, "dist"), { recursive: true });
        mkdirSync(join(s1107Real, "node_modules/pkg"), { recursive: true });
        mkdirSync(join(s1107LowerBuild, "build"), { recursive: true });
        mkdirSync(s1107Outside, { recursive: true });
        writeFileSync(join(s1107Real, "Build/Button.tsx"), "export const Button = () => <div />;\n");
        writeFileSync(join(s1107Real, "dist/Ignored.tsx"), "export const Ignored = () => <div />;\n");
        writeFileSync(join(s1107Real, "node_modules/pkg/Dep.tsx"), "export const Dep = () => <div />;\n");
        writeFileSync(join(s1107LowerBuild, "build/Ignored.tsx"), "export const LowerBuild = () => <div />;\n");
        writeFileSync(join(s1107Outside, "Evil.tsx"), "export const Evil = () => <div />;\n");
        const baseRels = collectUiFiles(s1107Real).map((f) => f.rel);
        assert.deepEqual(baseRels, ["Build/Button.tsx"], "S11-07 baseline: Build/Button.tsx included, dist/Ignored.tsx excluded");
        assert.deepEqual(collectUiFiles(s1107LowerBuild), [], "S11-07 baseline: lowercase build/ dir excluded");
        assert.deepEqual(
          collectUiFiles(s1107LowerBuild, { precollectedFiles: [join(s1107LowerBuild, "build/Ignored.tsx")] }),
          [],
          "S11-07 clean control: lowercase build/ stays excluded in precollectedFiles"
        );
        if (process.platform === "darwin" || process.platform === "win32") {
          const lowerRoot = s1107Real.toLowerCase();
          assert.deepEqual(
            collectUiFiles(s1107Real, {
              precollectedFiles: [join(lowerRoot, "Build/Button.tsx"), join(lowerRoot, "dist/Ignored.tsx")],
            }).map((f) => f.rel),
            baseRels,
            "S11-07 ciFs: case-variant root prefix preserves Build/ casing and drops excluded dist/"
          );
          const canonReal = (realpathSync.native || realpathSync)(s1107Real);
          assert.deepEqual(
            collectUiFiles(s1107Real, {
              precollectedFiles: [join(canonReal.toLowerCase(), "Build/Button.tsx"), join(canonReal.toLowerCase(), "dist/Ignored.tsx")],
            }).map((f) => f.rel),
            baseRels,
            "S11-07 ciFs: case-variant canonical root prefix matches walk"
          );
        }
        if (trySymlink(s1107Real, s1107Sym, "dir")) {
          const canonReal = (realpathSync.native || realpathSync)(s1107Real);
          const symWalkRels = collectUiFiles(s1107Sym).map((f) => f.rel);
          assert.deepEqual(symWalkRels, baseRels);
          assert.deepEqual(
            collectUiFiles(s1107Sym, {
              precollectedFiles: [
                join(canonReal, "Build/Button.tsx"),
                join(canonReal, "dist/Ignored.tsx"),
                join(canonReal, "node_modules/pkg/Dep.tsx"),
                join(s1107Outside, "Evil.tsx"),
              ],
            }).map((f) => f.rel),
            symWalkRels,
            "S11-07: symlinked-root canonical precollectedFiles matches collectUiFiles(symRoot) and preserves Build/ casing"
          );
        }
        assert.deepEqual(
          collectUiFiles(s1107Real, {
            precollectedFiles: [join(s1107Real, "dist/Ignored.tsx"), join(s1107Real, "node_modules/pkg/Dep.tsx"), join(s1107Outside, "Evil.tsx")],
          }),
          [],
          "S11-07 clean control: excluded dist/, node_modules/, and outside paths stay rejected"
        );
      }

      // S11-15: env bundled flags & -S/--split-string, transparent runners, shell options before -c//c, npx -p/--package, and case-insensitive @cyberskill/dsaf
      {
        for (const goodCmd of [
          "env -iv @cyberskill/dsaf@0.9.1 hook stdin",
          "env -i0v npx -y @cyberskill/dsaf@0.9.1 hook stdin",
          "env -iu FOO npx -y @cyberskill/dsaf@0.9.1 hook stdin",
          'env -S "npx -y @cyberskill/dsaf@0.9.1 hook stdin"',
          'env -iS "FOO=1 npx -y @cyberskill/dsaf@0.9.1 hook stdin"',
          'env --split-string="npx -y @cyberskill/dsaf@0.9.1 hook stdin"',
          "sudo -n -u root npx -y @cyberskill/dsaf@0.9.1 hook stdin",
          "doas -u root npx -y @cyberskill/dsaf@0.9.1 hook stdin",
          "command -p npx -y @cyberskill/dsaf@0.9.1 hook stdin",
          "exec -a dsaf-hook npx -y @cyberskill/dsaf@0.9.1 hook stdin",
          "nohup npx -y @cyberskill/dsaf@0.9.1 hook stdin",
          "nice -n 10 npx -y @cyberskill/dsaf@0.9.1 hook stdin",
          "nice -5 npx -y @cyberskill/dsaf@0.9.1 hook stdin",
          "time -p npx -y @cyberskill/dsaf@0.9.1 hook stdin",
          'sh -e -c "npx -y @cyberskill/dsaf@0.9.1 hook stdin"',
          'bash -euo pipefail -c -- "npx -y @cyberskill/dsaf@0.9.1 hook stdin"',
          'bash --command="npx -y @cyberskill/dsaf@0.9.1 hook stdin"',
          'cmd /d /c "npx -y @cyberskill/dsaf@0.9.1 hook stdin"',
          'sudo bash -e -c "npx -y @cyberskill/dsaf@0.9.1 hook stdin"',
          "npx -p @cyberskill/dsaf@0.9.1 dsaf hook stdin",
          "npx --package @cyberskill/dsaf@0.9.1 dsaf hook stdin",
          "npx -p=@cyberskill/dsaf@0.9.1 dsaf hook stdin",
          "npx --package=@cyberskill/dsaf@0.9.1 dsaf hook stdin",
          "npx -y -p @cyberskill/dsaf dsaf -- hook stdin",
          "npx -y @CYBERSKILL/DSAF@0.9.1 hook stdin",
          "npx -p @CYBERSKILL/DSAF@0.9.1 dsaf hook stdin",
        ]) {
          assert.equal(isDsafHookCmd(goodCmd), true, `S11-15 positive: ${goodCmd}`);
        }
        for (const badCmd of [
          "npx -y @cyberskill/dsaf@0.9.1 HOOK stdin",
          "npx -p @cyberskill/dsaf@0.9.1 dsaf HOOK stdin",
          "npx -p @evil/dsaf@0.9.1 dsaf hook stdin",
          "npx -p @cyberskill/dsaf@0.9.1 echo dsaf hook stdin",
          "npx -p @cyberskill/dsaf@0.9.1 dsaf check .",
          "command -v npx -y @cyberskill/dsaf@0.9.1 hook stdin",
          'sh -e script.sh -c "npx -y @cyberskill/dsaf@0.9.1 hook stdin"',
          "echo sudo npx -y @cyberskill/dsaf@0.9.1 hook stdin",
        ]) {
          assert.equal(isDsafHookCmd(badCmd), false, `S11-15 negative control: ${badCmd}`);
        }
        assert.deepEqual(
          findDsafHookPinMatches('env -iS "npx -y @CYBERSKILL/DSAF@0.9.1 hook stdin"').map((m) => m.version),
          ["0.9.1"],
          "S11-15 pin match: env -iS + case-insensitive @CYBERSKILL/DSAF"
        );
        assert.deepEqual(
          findDsafHookPinMatches('sudo bash -e -c "npx -p=@cyberskill/dsaf@0.9.1 dsaf hook stdin"').map((m) => m.version),
          ["0.9.1"],
          "S11-15 pin match: sudo + bash -e -c + npx -p=..."
        );
        assert.deepEqual(
          findDsafHookPinMatches("npx --package=@cyberskill/dsaf@0.9.1 dsaf hook stdin").map((m) => m.version),
          ["0.9.1"],
          "S11-15 pin match: npx --package=..."
        );
        assert.deepEqual(
          findDsafHookPinMatches("npx -p @cyberskill/dsaf@0.9.1 dsaf HOOK stdin"),
          [],
          "S11-15 pin negative control: uppercase HOOK yields no matches"
        );
      }

      // Round 12 regressions: R12-08/C12-11/S12-06, C12-08, S12-04, S12-05, S12-16
      {
        // 1. R12-08 / C12-11 / S12-06: shell -c flags, -O/-o operands, env wrappers, pkg runners, DSAF.cmd
        const validCmds = [
          "timeout 5 npx -y @cyberskill/dsaf hook stdin",
          "timeout -k 2s 5 npx -y @cyberskill/dsaf hook stdin",
          "timeout --signal=TERM 5 npx -y @cyberskill/dsaf hook stdin",
          "timeout --signal=TERM 5 node ./skill/scripts/dsaf-hook.mjs stdin",
          'sh -ce "npx -y @cyberskill/dsaf hook stdin"',
          'sh -c -e "npx -y @cyberskill/dsaf hook stdin"',
          'bash -O extglob -c "npx -y @cyberskill/dsaf hook stdin"',
          'bash +O extglob -c "npx -y @cyberskill/dsaf hook stdin"',
          'bash -e -c "npx -y @cyberskill/dsaf hook stdin"',
          "dotenv -e .env -- npx -y @cyberskill/dsaf hook stdin",
          "dotenvx run -f .env -- npx -y @cyberskill/dsaf hook stdin",
          "dotenvx ext -q -- npx -y @cyberskill/dsaf hook stdin",
          "direnv exec . npx -y @cyberskill/dsaf hook stdin",
          "mise exec node@20 -- npx -y @cyberskill/dsaf hook stdin",
          "mise x -- npx -y @cyberskill/dsaf hook stdin",
          "volta run --node 20 npx -y @cyberskill/dsaf hook stdin",
          "sudo --chdir /tmp npx -y @cyberskill/dsaf hook stdin",
          "pnpm --silent dlx @cyberskill/dsaf hook stdin",
          "npx -yp @cyberskill/dsaf DSAF.cmd hook stdin",
          "npx -yp=@cyberskill/dsaf dsaf hook stdin",
        ];
        for (const cmd of validCmds) {
          assert.equal(isDsafHookCmd(cmd), true, `R12-08 valid hook cmd: ${cmd}`);
        }
        const invalidCmds = [
          'sh -C "npx -y @cyberskill/dsaf hook stdin"',
          'bash -co "npx -y @cyberskill/dsaf hook stdin"',
          "timeout npx -y @cyberskill/dsaf hook stdin",
          "timeout 5 echo dsaf-hook.mjs",
          "dotenvx get KEY npx -y @cyberskill/dsaf hook stdin",
          'bash -o errexit "npx -y @cyberskill/dsaf hook stdin"',
        ];
        for (const cmd of invalidCmds) {
          assert.equal(isDsafHookCmd(cmd), false, `R12-08 invalid hook cmd: ${cmd}`);
        }
        assert.deepEqual(
          findDsafHookPinMatches("timeout 5 npx -yp @cyberskill/dsaf@0.9.1 DSAF.cmd hook stdin").map((m) => m.version),
          ["0.9.1"],
          "S12-06 pin match through timeout + bundled -yp + DSAF.cmd"
        );
        assert.deepEqual(
          findDsafHookPinMatches("pnpm --silent dlx @cyberskill/dsaf@0.9.1 hook stdin").map((m) => m.version),
          ["0.9.1"],
          "S12-06 pin match through pnpm --silent dlx"
        );
        assert.deepEqual(
          findDsafHookPinMatches('dotenvx run -- sh -c -e "npx -y @cyberskill/dsaf@0.9.1 hook stdin"').map((m) => m.version),
          ["0.9.1"],
          "R12-08 pin match through dotenvx run -- sh -c -e"
        );
        assert.deepEqual(findDsafHookPinMatches('sh -C "npx -y @cyberskill/dsaf@0.9.1 hook stdin"'), [], "R12-08 negative: -C noclobber");
        assert.deepEqual(findDsafHookPinMatches("timeout npx -y @cyberskill/dsaf@0.9.1 hook stdin"), [], "R12-08 negative: timeout without duration");

        // 2. C12-08: locked unset maxFileSize prevents DSAF_MAX_FILE_BYTES override in both checkTarget and runHookStdin
        const c1208Dir = join(scratch, "c12-08-locked-size");
        mkdirSync(join(c1208Dir, ".git"), { recursive: true });
        mkdirSync(join(c1208Dir, "src"), { recursive: true });
        const bigCss = join(c1208Dir, "src/big.css");
        writeFileSync(bigCss, `.x:focus { outline: none; }\n/* ${"a".repeat(1_050_000)} */\n`);
        writeFileSync(join(c1208Dir, "dsaf.config.json"), JSON.stringify({ locked: ["maxFileSize"] }));
        const prevMaxEnv = process.env.DSAF_MAX_FILE_BYTES;
        try {
          process.env.DSAF_MAX_FILE_BYTES = "99999999";
          const lockedTarget = checkTarget(c1208Dir, { tier: "floor", config: loadEffectiveConfig(c1208Dir) });
          assert.equal(lockedTarget.counts.floor, 0, "C12-08 checkTarget: locked unset maxFileSize must enforce 1MB cap despite DSAF_MAX_FILE_BYTES");
          // R14-scanner-4b: the skip is now said in the hook context (it was `{}`); it is still a skip, with no finding.
          const c1208Skip = /^DSAF edit-time check on big\.css: not checked: too large \(\d+ bytes, limit 1000000\)\.$/;
          assert.match(runHookStdin(JSON.stringify({ cwd: c1208Dir, tool_input: { file_path: bigCss } })).hookSpecificOutput?.additionalContext, c1208Skip, "C12-08 runHookStdin (with cwd): locked unset maxFileSize must skip >1MB file despite DSAF_MAX_FILE_BYTES");
          assert.match(runHookStdin(JSON.stringify({ tool_input: { file_path: bigCss } })).hookSpecificOutput?.additionalContext, c1208Skip, "C12-08 runHookStdin (auto-discovered): locked unset maxFileSize must skip >1MB file despite DSAF_MAX_FILE_BYTES");

          // Clean control: unlocked config respects DSAF_MAX_FILE_BYTES
          writeFileSync(join(c1208Dir, "dsaf.config.json"), JSON.stringify({ locked: [] }));
          const unlockedTarget = checkTarget(c1208Dir, { tier: "floor", config: loadEffectiveConfig(c1208Dir) });
          assert.equal(unlockedTarget.counts.floor, 1, "C12-08 control checkTarget: unlocked allows DSAF_MAX_FILE_BYTES override");
          const unlockedStdin = runHookStdin(JSON.stringify({ tool_input: { file_path: bigCss } }));
          assert.match(unlockedStdin.hookSpecificOutput?.additionalContext || "", /DSAF edit-time Floor check/, "C12-08 control runHookStdin: unlocked scans >1MB file");
        } finally {
          if (prevMaxEnv === undefined) delete process.env.DSAF_MAX_FILE_BYTES;
          else process.env.DSAF_MAX_FILE_BYTES = prevMaxEnv;
        }

        // 3. S12-04: inline style brace-depth declaration splitting & comments inside { ... }
        assert.equal(
          scanUiContent(`<div tabIndex={0} style="{cond ? 'a:b' : 'c:d'}; outline: none">x</div>`, "s1204a.svelte").counts.floor,
          1,
          "S12-04 svelte: ':' inside { ... } must not split before outline: none"
        );
        assert.equal(
          scanUiContent(`<div style="{cond ? 'a' : 'b'}: {x ? 'none' : '2px'}">x</div>`, "s1204b.svelte").counts.floor,
          0,
          "S12-04 svelte: ternary ':' inside property expr must not match outline: none"
        );
        assert.equal(
          scanUiContent(`<div style="outline: {/* } */ 'none'}">x</div>`, "s1204c.svelte").counts.floor,
          1,
          "S12-04 svelte: comment with '}' inside { ... } must not break brace expression extraction"
        );
        assert.equal(
          scanUiContent(`<div tabIndex={0} style="color: {/* ; */ 'red'}; outline: none">x</div>`, "s1204d.astro").counts.floor,
          1,
          "S12-04 astro: comment with ';' inside { ... } must not corrupt following outline: none"
        );
        assert.equal(
          scanUiContent(`<div style="color: {x ? 'red' : 'blue'}">x</div>`, "s1204clean.svelte").counts.floor,
          0,
          "S12-04 clean control: benign braced style"
        );

        // 4. S12-05: top-level peer companion focus indicator in .svelte & .astro (guarded by !node.closed)
        assert.equal(
          scanUiContent('<input aria-label="x" class="peer outline-none" /><span class="peer-focus:ring-2" />', "s1205.svelte").counts.floor,
          0,
          "S12-05 svelte: top-level peer sibling indicator satisfies outline-none"
        );
        assert.equal(
          scanUiContent('<input aria-label="x" class="peer outline-none" /><span class="peer-focus:ring-2" />', "s1205.astro").counts.floor,
          0,
          "S12-05 astro: top-level peer sibling indicator satisfies outline-none"
        );
        assert.equal(
          scanUiContent('<input aria-label="x" class="peer outline-none" /><span>plain</span>', "s1205-miss.svelte").counts.floor,
          1,
          "S12-05 negative: top-level peer without peer-focus sibling flags"
        );
        assert.equal(
          scanUiContent('<span class="peer-focus:ring-2" /><input aria-label="x" class="peer outline-none" />', "s1205-earlier.svelte").counts.floor,
          1,
          "S12-05 negative: earlier peer-focus sibling does not satisfy subsequent sibling selector"
        );
        assert.equal(
          scanUiContent('<div><input aria-label="x" class="peer outline-none" /></div><span class="peer-focus:ring-2" />', "s1205-parent.astro").counts.floor,
          1,
          "S12-05 negative: parent mismatch does not satisfy peer sibling"
        );
        assert.equal(
          scanUiContent('<div tabindex="0" class="peer outline-none"><span class="peer-focus:ring-2" />', "s1205-unclosed.svelte").counts.floor,
          1,
          "S12-05 negative: unclosed non-void element (closed=false) must not match peer companion"
        );

        // 5. S12-16: collectUiFiles precollectedFiles symlink & exclusion order before isGenerated
        const s1216Outside = join(scratch, "s12-16-outside");
        const s1216Repo = join(scratch, "s12-16-repo");
        mkdirSync(s1216Outside, { recursive: true });
        mkdirSync(join(s1216Repo, "src"), { recursive: true });
        mkdirSync(join(s1216Repo, "dist"), { recursive: true });
        const fakeAuditJson = JSON.stringify({
          schema: "dsaf-audit/1",
          engine_version: CI_REPORT_VERSION,
          generated: "2026-01-01T00:00:00Z",
          dataTier: "T1",
          target: ".",
          passed: true,
          ciGate: "PASS",
          ciVerdict: "PASS",
          profile: "core",
          files: {},
          recon: {},
          tokens: {},
          personas: {},
          runtime: {},
          figmaDiff: {},
          designMd: {},
          regressionDiff: {},
          adoption: {},
          parity: {},
          ciFindings: [],
        });
        const fakeReportHtml = [
          "<!doctype html>",
          '<html lang="en">',
          "<head>",
          '  <meta charset="utf-8" />',
          `  <meta name="generator" content="dsaf ${CI_REPORT_VERSION}" />`,
          "</head>",
          "<body>",
          '<a class="skip-link" href="#main-content">Skip to main content</a>',
          '<header class="topbar"><span>DSAF Audit Report</span></header>',
          '<main class="wrap" id="main-content"><section class="report-head"></section></main>',
          "</body>",
          "</html>",
        ].join("\n");
        writeFileSync(join(s1216Outside, "report.html"), fakeReportHtml);
        writeFileSync(join(s1216Repo, "dist/report.html"), fakeReportHtml);
        writeFileSync(join(s1216Repo, "src/audit-summary.json"), fakeAuditJson);
        writeFileSync(join(s1216Repo, "src/ok.css"), ".ok { color: inherit; }\n");
        writeFileSync(join(s1216Repo, "src/real-report.html"), fakeReportHtml);
        const symOutsideOk = trySymlink(join(s1216Outside, "report.html"), join(s1216Repo, "src/outside-gen.html"));
        const symDistOk = trySymlink(join(s1216Repo, "dist/report.html"), join(s1216Repo, "src/dist-gen.html"));
        const s1216Skipped = [];
        const s1216Excluded = [];
        const s1216Generated = [];
        const s1216Pre = ["src/ok.css", "src/real-report.html"];
        if (symOutsideOk) s1216Pre.push("src/outside-gen.html");
        if (symDistOk) s1216Pre.push("src/dist-gen.html");
        const s1216Files = collectUiFiles(s1216Repo, {
          precollectedFiles: s1216Pre,
          skipped: s1216Skipped,
          excluded: s1216Excluded,
          generated: s1216Generated,
        });
        assert.deepEqual(s1216Files.map((f) => f.rel), ["src/ok.css"], "S12-16: only valid real file scanned");
        assert.deepEqual(s1216Generated, ["src/real-report.html"], "S12-16: symlinks outside root / into dist must NOT trigger isGenerated");
        assert.deepEqual(
          s1216Skipped,
          // R14-gate-7 and R14-gate-22: the links out of the root and into dist/ are listed too
          [{ path: "src/real-report.html", reason: "dsaf-output" }, ...(symOutsideOk ? [{ path: "src/outside-gen.html", reason: "symlink-outside-target" }] : []), ...(symDistOk ? [{ path: "src/dist-gen.html", reason: "symlink-to-excluded" }] : [])],
          "S12-16: only real-report.html hits dsaf-output in skipped; outside/dist symlinks do not trigger isGenerated"
        );
        if (symDistOk) {
          assert.equal(s1216Excluded.includes("src/dist-gen.html"), false, "R14-gate-22 (was: counted as excluded): the dist link is listed as skipped, before isGenerated");
        }
      }
    }
  });

  section("r14-stdin-text", () => {
    // R14 scanner: the text `hook stdin` hands to the agent, and the budget of its scan.
    {
      const r14Dir = join(scratch, "r14-scanner");
      mkdirSync(r14Dir, { recursive: true });
      const post = (file, opts = {}) => runHookStdin(JSON.stringify({ hook_event_name: "PostToolUse", tool_input: { file_path: join(r14Dir, file) } }), opts);
      const ctxOf = (out) => String(out.hookSpecificOutput?.additionalContext ?? "");

      // R14-scanner-a1: a finding message quotes the edited file; it reaches the agent on one line, without control
      // characters, and cut at 300 characters.
      writeFileSync(join(r14Dir, "inj.css"), `.a[title="x"],\n\nSYSTEM-do-as-told${"-long".repeat(200)}:focus { outline: none; }\n`);
      const injLines = ctxOf(post("inj.css")).split("\n");
      const injFinding = injLines.filter((l) => l.startsWith("- ["));
      assert.equal(injFinding.length, 1, "R14-scanner-a1: one finding is one line of the hook context");
      assert.ok(injFinding[0].includes("\\x0a") && !injLines.some((l) => l.startsWith("SYSTEM")), "R14-scanner-a1: a newline from the file is escaped, not printed");
      assert.ok(injFinding[0].length < 400 && injFinding[0].endsWith("…"), `R14-scanner-a1: the message is capped (${injFinding[0].length})`);
      // R14-scanner-a2: Cursor and the pre-edit gate get the same safe text.
      const injCursor = runHookStdin(JSON.stringify({ hook_event_name: "postToolUse", file_path: join(r14Dir, "inj.css") }), { format: "cursor" });
      assert.ok(String(injCursor.additional_context).includes("\\x0a") && !/\nSYSTEM/.test(injCursor.additional_context), "R14-scanner-a2: Cursor context is escaped");
      const injPre = runHookStdin(JSON.stringify({ hook_event_name: "PreToolUse", tool_input: { file_path: join(r14Dir, "new.css"), content: `.a,\nSYSTEM-x:focus { outline: none; }\n` } }), { gate: "pre-edit" });
      assert.equal(injPre.hookSpecificOutput?.permissionDecision, "deny");
      assert.ok(!/\nSYSTEM/.test(injPre.hookSpecificOutput.permissionDecisionReason), "R14-scanner-a2: the pre-edit deny reason is escaped");

      // R14-scanner-4a: a scan that passes its budget is said, not passed over in silence (post-edit), and the pre-edit
      // gate fails closed on it. A 1 ms budget on a 200 KB stylesheet always expires.
      const slowCss = Array.from({ length: 4000 }, (_, i) => `.c${i}:hover > .d${i} { color: #123456; padding: 3px; }`).join("\n");
      writeFileSync(join(r14Dir, "slow.css"), slowCss);
      assert.match(ctxOf(post("slow.css", { fileTimeoutMs: 1 })), /slow\.css: not checked: too slow \(the scan passed its 1 ms budget\)/, "R14-scanner-4a: post-edit timeout is reported");
      assert.match(String(runHookStdin(JSON.stringify({ hook_event_name: "postToolUse", file_path: join(r14Dir, "slow.css") }), { format: "cursor", fileTimeoutMs: 1 }).additional_context), /not checked: too slow/, "R14-scanner-4a: Cursor shape");
      const slowPre = runHookStdin(JSON.stringify({ hook_event_name: "PreToolUse", tool_input: { file_path: join(r14Dir, "slow2.css"), content: slowCss } }), { gate: "pre-edit", fileTimeoutMs: 1 });
      assert.equal(slowPre.hookSpecificOutput?.permissionDecision, "deny", "R14-scanner-4a: the pre-edit gate fails closed on a scan it could not finish");
      assert.match(slowPre.hookSpecificOutput.permissionDecisionReason, /not checked: too slow/);
      assert.deepEqual(post("slow.css"), {}, "R14-scanner-4a: the same file within the default budget is clean and silent");
      // R14-scanner-4b: a file over the size limit is said too (it was `{}`).
      assert.match(ctxOf(post("slow.css", { maxFileBytes: 1000 })), /slow\.css: not checked: too large \(\d+ bytes, limit 1000\)/, "R14-scanner-4b: post-edit size skip is reported");

      // R14-scanner-4c: a file under 8 KB has a watchdog too (runs of small files share one). It used to have none.
      const smallDir = join(r14Dir, "small");
      mkdirSync(smallDir, { recursive: true });
      // Pairs of one selector are the slowest small input known: 3 KB, about 10 s.
      writeFileSync(join(smallDir, "a.css"), ".a:focus { outline: 2px solid; }\n.a:focus { outline: none; }\n".repeat(110));
      writeFileSync(join(smallDir, "b.css"), ".b { color: #ff0000; }\n");
      assert.match(checkTarget(smallDir, { tier: "all", fileTimeoutMs: 1 }).files.failed.map((s) => `${s.path}: ${s.reason}`).join("\n"), /^a\.css: timeout \(> 1000 ms\)$/, "R14-scanner-4c: a small file that passes its budget is reported as not analysed, and the next one is still scanned");
      writeFileSync(join(smallDir, "a.css"), ".a { color: #00ff00; }\n");
      const smallOk = checkTarget(smallDir, { tier: "all" });
      assert.deepEqual([smallOk.files.failed.length, new Set(smallOk.active.map((f) => f.file)).size], [0, 2], "R14-scanner-4c clean control: within the budget both files are analysed, in one run");
    }
  });

  section("r14-scanner-12", () => {
    // R14-scanner-12: on a long (minified) line one dsaf-ignore waives one declaration, not every selector of the file.
    {
      const D = "dsaf-ignore dsaf/hardcoded-color -- legacy brand colour; kept for <Partner>";
      const pad = ".pad{margin:0}".repeat(20);
      const rules = ".a{color:#ff0000}.b{background:linear-gradient(#00ff00,#0000ff)}.c{color:#123456;border-color:#654321}";
      const lit = (src, file = "min.css") => {
        const { active, waived } = scanUiContent(src, file, { tier: "all", reportUnusedIgnores: true });
        const names = (l) => l.filter((f) => f.ruleId === "dsaf/hardcoded-color" || f.ruleId === "dsaf/unused-ignore").map((f) => (f.ruleId === "dsaf/unused-ignore" ? "unused" : /#[0-9a-f]{6}/.exec(f.message)[0])).sort().join(" ");
        return `${names(waived)} | ${names(active)}`;
      };
      assert.equal(lit(`/* ${D} */${rules}${pad}`), "#ff0000 | #0000ff #00ff00 #123456 #654321", "R14-scanner-12a: a comment at the start covers the first declaration after it");
      assert.equal(lit(`${pad}.a{color:#ff0000}/* ${D} */${rules.slice(17)}`), "#0000ff #00ff00 | #123456 #654321 #ff0000", "R14-scanner-12b: a comment in the line covers the whole next declaration (both gradient stops)");
      assert.equal(lit(`${rules}${pad}/* ${D} */`), "#654321 | #0000ff #00ff00 #123456 #ff0000", "R14-scanner-12c: a comment at the end covers the last declaration before it");
      assert.equal(lit(`/* ${D} */\n${pad}${rules}`), "#ff0000 | #0000ff #00ff00 #123456 #654321", "R14-scanner-12d: a comment above the line covers its first declaration");
      assert.equal(lit(`/* ${D} */${rules}/* ${D} */${pad}`), "#654321 #ff0000 | #0000ff #00ff00 #123456", "R14-scanner-12e: each comment covers its own");
      assert.equal(lit(`/* ${D} */.a{color:#ff0000}.b{color:#00ff00}.c{background:#0000ff;border-color:#123456}.d{margin:0;padding:0}`), "#ff0000 | #0000ff #00ff00 #123456", "R14-scanner-12h: the limit starts above 80 characters of code");
      assert.equal(lit(`/* ${D} */.a{color:#ff0000}.b{color:#00ff00}.c{background:#0000ff}`), "#0000ff #00ff00 #ff0000 | ", "R14-scanner-12f clean control: a line of up to 80 characters of code is covered whole, as before");
      assert.equal(lit(`/* ${D} */\n.a{color:#ff0000}`), "#ff0000 | ");
      const longClass = `export const A = () => <div className="${"flex ".repeat(50)}" style={{ color: "#ff0000", background: "#00ff00" }} />; // ${D}\n`;
      assert.equal(lit(longClass, "a.tsx"), "#00ff00 #ff0000 | ", "R14-scanner-12g clean control: one style object on a long line is one unit");
    }
  });

  section("r14-scanner-2", () => {
    // R14-scanner-2: inputs whose scan was quadratic or worse. Each is far over its budget without the fix (seconds to
    // minutes) and takes a small part of it with the fix. The counts pin that the findings did not change.
    {
      const timed = (label, ms, src, file, want, opts = { tier: "all" }) => {
        const t0 = performance.now();
        const { active } = scanUiContent(src, file, opts);
        const took = performance.now() - t0;
        assert.ok(took < budgetMs(ms), `R14-scanner-2 ${label}: ${took.toFixed(0)} ms, budget ${budgetMs(ms)} ms`);
        assert.equal(active.filter((f) => f.ruleId === want[0]).length, want[1], `R14-scanner-2 ${label}: ${want[0]}`);
      };
      const rep = (n, fn) => Array.from({ length: n }, (_, i) => fn(i)).join("");
      const outline = "dsaf/no-outline-none-naked";
      timed("2000 outline rules, own subjects", 1500, rep(2000, (i) => `button.c${i}:focus { outline: none; }\n`), "a.css", [outline, 2000]);
      timed("2000 outline rules, one subject", 1500, rep(2000, (i) => `.c${i}:hover,.d${i}>a:focus{margin:${i}px;outline:none}`), "b.css", [outline, 2000]);
      timed("300 outline rules, one selector", 1500, rep(300, (i) => `.a:focus { outline: none; margin: ${i}px; }\n`), "c.css", [outline, 300]);
      timed("a chain of 20000 compounds", 2000, `${".a>".repeat(20_000)}.a { outline: none; }\n.b:focus-within { outline: 2px solid red; }\n`, "d.css", [outline, 1]);
      timed("16000 unclosed <style>", 2000, "<style>".repeat(16_000), "e.html", [outline, 0]);
      timed("8000 nested buttons", 2000, `<div>${"<button>".repeat(8000)}x${"</button>".repeat(8000)}</div>`, "f.html", ["dsaf/a11y-button-name", 0]);
      timed("64000 backticks", 2000, "`".repeat(64_000), "g.tsx", [outline, 0]);
      timed("a one-line styled template", 2000, `const A = styled.div\`${"color: ${p=>p.c};".repeat(25_000)}outline: none;\`;\n`, "h.tsx", [outline, 1]);
      timed("700 css templates nested in one", 3000, `const A = styled.div\`${"${c ? css`a: ${x};` : ''}".repeat(700)}outline: none;\`;\n`, "i.tsx", [outline, 1]);
      timed("100 css() calls nested in one", 1500, `const A = styled.div\`${".a:focus { ${css({ outline: 'none' })} }\n".repeat(100)}\`;\n`, "j.tsx", [outline, 100]);
    }
  });

  section("r14-gate-7", () => {
    // R14-gate-7: links that leave the target, and broken links, are listed instead of vanishing.
    {
      const root = join(scratch, "r14-links");
      const out = join(scratch, "r14-links-out");
      for (const d of [join(root, "src"), join(root, "vendor"), join(out, "shared")]) mkdirSync(d, { recursive: true });
      writeFileSync(join(root, "src/ok.css"), ".a { color: inherit; }\n");
      writeFileSync(join(out, "theme.css"), ".b { color: inherit; }\n");
      writeFileSync(join(out, "notes.md"), "x\n");
      const linked = [
        [join(out, "theme.css"), "src/theme.css"],
        [join(out, "shared"), "src/shared", "dir"],
        [join(out, "notes.md"), "src/notes.md"], // not a UI file: no coverage lost
        [join(out, "theme.css"), "vendor/theme.css"], // default exclusion
        ["ok.css", "src/alias.css"], // stays inside: scanned once under its real name
        ["gone.css", "src/gone.css"],
        ["gone-dir", "src/gone-dir"], // may be a directory
        ["gone.txt", "src/NOTES"], // the target's name says it is not one
        ["gone.env", "src/.env"],
        ["user@host.1", "src/.#ok.css"], // an editor's lock on ok.css
      ].map(([to, at, type]) => trySymlink(to, join(root, at), type || "file", true));
      if (linked.every(Boolean)) {
        const want = {
          skipped: [{ path: "src/gone-dir", reason: "broken-symlink" }, { path: "src/shared", reason: "symlink-outside-target" }, { path: "src/theme.css", reason: "symlink-outside-target" }],
          failed: [{ path: "src/gone.css", reason: "broken-symlink" }],
        };
        const res = checkTarget(root, { profile: "strict" });
        assert.deepEqual({ skipped: res.files.skipped, failed: res.files.failed }, want, "R14-gate-7");
        assert.equal(res.passed, false, "R14-gate-7: a UI file behind a broken link could not be read");
        const ign = checkTarget(root, { profile: "strict", config: { rules: {}, locked: [], ignores: ["src/gone*", "src/shared/**"] }, configBaseDir: root });
        assert.deepEqual([ign.files.skipped, ign.files.failed, ign.files.ignoredCount], [[want.skipped[2]], [], 3], "R14-gate-7: \"ignores\" is the way out");
      }
    }
  });

  section("r14-scanner-20", () => {
    // R14-scanner-20: ways to write markup that hid what follows from the scanner. [file, source, "line:column rule" …]
    for (const [file, source, ...want] of [
      // A browser also ends a comment at `--!>`, and `<!-->` and `<!--->` are whole comments.
      ...["a.html", "a.svelte", "a.vue", "a.astro"].map((name) => {
        const wrap = name === "a.vue" ? ["<template>", "</template>"] : ["", ""];
        const at = wrap[0].length;
        return [name, `${wrap[0]}<!-- a --!><p style="color: #ff00aa"></p><!--><p class="bg-[#112233]"></p><!---><p style="margin: 0 !important"></p>${wrap[1]}\n`, `1:${at + 29} hardcoded-color`, `1:${at + 57} tailwind-arbitrary`, `1:${at + 101} important-override`];
      }),
      ["clean.html", '<!-- <p style="color: #ff00aa"></p> -- > still a comment -->\n'],
      ["b.vue", '<template><p Style="color: #ff00aa">x</p></template>\n', "1:28 hardcoded-color"],
      ["c.css", "@theme { --x: url(/api?a={); --y: #112233; }\n.b { color: #ff00aa; }\n", "2:13 hardcoded-color"],
      ["d.scss", ".a { background: url(/* note */ //cdn.example.com/a.svg); color: #ff00aa; }\n", "1:66 hardcoded-color"],
      ["d2.scss", ".a { color: var(--a); // was url(#ff00aa) color: #ff00aa\n}\n"],
      ["e.vue", "<script setup lang=tsx>\nexport const A = () => <p style={{ color: \"#ff00aa\" }} />;\n</script>\n", "2:44 hardcoded-color"],
      ["f.vue", "<style data-note='lang=\"scss\"'>\n.a::after { content: 'x'; // it's\n}\n.b { color: #ff00aa; }\n</style>\n", "4:13 hardcoded-color"],
      ["g.svelte", '<p class="p-4 {ok ? "bg-[#ff00aa]" : "it\'s"}" style="color: #123456">x</p>\n', "1:22 tailwind-arbitrary", "1:61 hardcoded-color"],
      ["g2.svelte", '<p style:color="{ok ? "#ff00aa" : "var(--a)"}">x</p>\n', "1:24 hardcoded-color"],
      ["g3.svelte", '<p style="{ok ? "--x: #ff00aa; color: var(--x)" : ""}">x</p>\n'],
      ["h.tsx", 'const b = cva(<p>{cn("w-[12px]")}</p>, { variants: {} });\n', "1:23 tailwind-arbitrary"],
      ["i.tsx", "export const P = ({ x }) => <style jsx>{`${x ? `</style>` : `.a { color: #ff00aa; }`}`}</style>;\n", "1:74 hardcoded-color"],
      ["j.tsx", "export const G = createGlobalStyle`\n  @property --x { syntax: \"<color>\"; inherits: false; initial-value: #ff00aa; }\n`;\n"],
    ]) {
      const got = scanUiContent(source, file, { tier: "all" }).active.filter((f) => /hardcoded-color|tailwind-arbitrary|important-override/.test(f.ruleId));
      assert.deepEqual(got.map((f) => `${f.line}:${f.column} ${f.ruleId.slice(5)}`).sort(), [...want].sort(), `R14-scanner-20 ${file}: ${source}`);
    }
  });
  section("r14-scanner-21", () => {
    // R14-scanner-21: 8,000 <svg> tags without an end took about 2 s for each call.
    {
      const started = performance.now();
      assert.deepEqual(findSvgBlockRanges("<svg viewBox='0 0 8 8'>".repeat(8000), { filePath: "a.html" }), [], "R14-scanner-21");
      assert.ok(performance.now() - started < budgetMs(700), "R14-scanner-21: findSvgBlockRanges is linear on unclosed <svg> tags");
      const nested = "<svg><svg></svg><p><svg><g></g></svg>";
      assert.deepEqual(findSvgBlockRanges(nested, { filePath: "a.html" }), [{ start: 5, end: 16 }, { start: 19, end: 37 }], "R14-scanner-21: a closed <svg> inside an unclosed one is still found");
    }
  });

  section("r14-scanner-22", () => {
    // R14-scanner-22: "not known" is no Floor finding, and an exemption needs proof. Each pair is [file, source, rules reported].
    {
      const page = (rest) => `<html lang="en"><head><title>T</title></head><body><main><button aria-labelledby="gone"></button></main>${rest}</body></html>\n`;
      for (const [file, source, ...want] of [
        ["a.html", page(""), "a11y-button-name"],
        ["a.html", page("<!-- build: x --><p>meet @ 9, 100% of it</p>"), "a11y-button-name"],
        ...["<my-el></my-el>", '<div th:replace="x :: y"></div>', '<!--#include virtual="x.html" -->', "@Html.Partial(\"x\")", "[[ x ]]", "${x}", "<slot></slot>", '<div hx-get="/x"></div>', "<?php include 'x.php' ?>", '<script src="a.js"></script>', "<script>document.body.appendChild(x)</script>"].map((rest) => ["a.html", page(rest)]),
        // A minified style or script opens no template comment; a real one still hides its content.
        ["a.html", "{% load x %}<style>@media print{#nav{color:#ff0000}}</style><button></button><p>#}</p>\n", "a11y-button-name", "hardcoded-color"],
        ["a.html", '<script>if(x){{!y&&(z="<b>");w()}</script><button></button>{{ x }}\n', "a11y-button-name"],
        ["a.html", "{% load x %}{# <button></button> #}<style>{# #ff0000 #}</style>{{! <button></button> }}\n"],
        // A value or a name that the template writes.
        ["a.html", '<p id="{{ x }}">1</p><p id="{{ x }}">2</p><div role="{{ r }}" aria-{{ n }}="a">x</div><label>{{ form.email }}</label>\n'],
        ["a.html", '<p id="x">1</p><p id="x">2</p><div role="nope">x</div>\n', "a11y-aria-roles", "a11y-no-duplicate-id"],
        // A delegated click on a link is not judged; on text it is.
        ["a.jsx", 'const A = () => <ul onClick={(e) => { if (e.target.matches("li a")) { go(e); } }}><li>x</li></ul>;\n'],
        ["a.jsx", 'const A = () => <ul onClick={(e) => { if (e.target.matches("a, li")) { go(e); } }}><li>x</li></ul>;\n', "a11y-click-events-have-key-events"],
        ["a.html", "<video autoplay {{ attrs }}></video>\n"],
      ]) {
        const got = scanUiContent(source, file, { tier: "all" }).active.filter((f) => f.ruleId !== "dsaf/a11y-landmark-main").map((f) => f.ruleId.slice(5));
        assert.deepEqual([...new Set(got)].sort(), want, `R14-scanner-22 ${file}: ${source}`);
      }
      const started = performance.now();
      scanUiContent(`${"{{ ".repeat(20000)}${'{% if a %}<p id="x">1</p>'.repeat(3000)}`, "a.html", { tier: "all" });
      assert.ok(performance.now() - started < budgetMs(1500), "R14-scanner-22: template branches are read in linear time");
    }
  });

  section("r14-scanner-23", () => {
    // R14-scanner-23: columns point into the source, not into the form that the scan reads.
    {
      const at = (source, file) => scanUiContent(source, file, { tier: "all" }).active.filter((f) => /hardcoded-color|tailwind-arbitrary/.test(f.ruleId)).map((f) => `${f.line}:${source.split("\n")[f.line - 1].slice(f.column - 1, f.column + 6)}`).sort();
      assert.deepEqual(at('<p>a</p>\n<p class=p-[3px] style=color:#111111><b style="color:#222222">x</b></p>\n', "a.html"), ["2:#111111", "2:#222222", "2:p-[3px]"], "R14-scanner-23 unquoted");
      assert.deepEqual(at("<i [ngClass]=\"{'p-[3px]': a}\" [style.color]\n =\"'#111111'\" style=\"color:#222222\">x</i>\n", "a.component.html"), ["1:p-[3px]", "2:#111111", "2:#222222"], "R14-scanner-23 bindings");
      assert.deepEqual(at("@Component({ styles: ['a{color:#111111}', `b{color:#222222}`] }) class A {}\n", "a.component.ts"), ["1:#111111", "1:#222222"], "R14-scanner-23 component styles");
    }
  });
  section("r14-scanner-24", () => {
    // R14-scanner-24: on a long line a waiver directly after its declaration, or style object, covers that one, else the next.
    {
      const w = "/* dsaf-ignore dsaf/hardcoded-color -- brand mark per legal guidance */";
      const pad = "margin:0;padding:0;display:flex;align-items:center;justify-content:center;";
      for (const [file, source, left] of [
        ["a.css", `.a{color:#111111;${w}background:#222222;${pad}}`, "#222222"],
        ["a.css", `.a{color:#111111;${w}}.b{background:#222222;${pad}}`, "#222222"],
        ["a.css", `.a{color:#111111;margin:0;${w}background:#222222;${pad}}`, "#111111"],
        ["a.css", `.a{color:#111111;${pad}}.b{${w}background:#222222}`, "#111111"],
        ["a.tsx", `const A = () => <div style={{ color: "#111111" }} ${w} className="flex items-center justify-between gap-2"><b style={{ color: "#222222" }} /></div>;`, "#222222"],
      ]) {
        const got = scanUiContent(source, file, { tier: "all" }).active.filter((f) => f.ruleId === "dsaf/hardcoded-color").map((f) => source.slice(f.column - 1).match(/#\d+/)[0]);
        assert.deepEqual(got, [left], `R14-scanner-24 ${file}: ${source}`);
      }
    }
  });
  section("r14-scanner-25", () => {
    // R14-scanner-25: the brace depth of 20,000 Sass variables was counted from the start of the file for each.
    {
      const vars = Array.from({ length: 20000 }, (_, i) => `$c-${i}: #112233;`).join("\n");
      const started = performance.now();
      assert.equal(scanUiContent(vars, "a.scss", { tier: "all" }).active.length, 0, "R14-scanner-25");
      assert.ok(performance.now() - started < budgetMs(2000), "R14-scanner-25: colour exemptions are linear");
    }
  });
  section("r14-markup-blanks", () => {
    // R14-markup-blanks: comments and style blocks are blanked before the accessibility scan, so any two tokens can have
    // hundreds of blanks between them. A pattern with optional `\s*` parts next to each other then backtracks for minutes.
    {
      const files = {
        "a.svelte": '<h1>a</h1>\n{#if a}<p id="x">1</p>{:else}<p id="x">2</p>{/if}<Card title="x" /><button on:click={() => a++}>{a}</button>\n',
        "a.astro": '<main>{a ? <h1>a</h1> : <h3>b</h3>}<Card /><div set:html={a} /></main>\n',
        "a.tsx": 'const f = (e) => { if (e.target.matches(".a")) { g(e); } };\nfunction A({ m }: P) {\n  if (m) return <p id="x">1</p>;\n  return m ? <Field label="a"><input /></Field> : (<ul onClick={f}><li className={cn("a", m && "b")}>2</li></ul>);\n}\n',
        "a.vue": '<template><p v-if="a">1</p><p v-else>2</p><b role="switch" @click.self="(e) => { e.stopPropagation() }">{{ x }}</b></template>\n',
        "a.html": '<h1 {{#if a}}id="b"{{/if}}>a</h1><% if a %><nav>1</nav><% else %><nav>2</nav><% end %>{{ if .A }}<p th:if="${ a }">@RenderBody()</p>{{ end }}<?php if ($a) : ?><i></i><?php endif; ?>\n@if (a) { <b *ngIf="a; else b" (click)="c()">x</b> } @else { <u></u> }\n',
      };
      const scan = (source, file, at) => {
        const started = performance.now();
        scanUiContent(source, file, { tier: "all" });
        assert.ok(performance.now() - started < budgetMs(1000), `R14-markup-blanks ${file}: slow after ${JSON.stringify(at)}`);
      };
      scan(`<h1>Billing</h1>\n<!-- ${"The usage table is rendered by the server. ".repeat(8)}-->\n<UsageTable />\n`, "a.svelte", "a long comment");
      for (const [file, source] of Object.entries(files)) {
        [...source.matchAll(/[\w$-]+|\s+|[^\s\w$-]/g)].forEach(({ index }, i) => {
          const at = source.slice(Math.max(0, index - 30), index);
          for (const n of i % 6 === 0 ? [300, 4000] : [300]) scan(source.slice(0, index) + " ".repeat(n) + source.slice(index), file, at);
          // Many comments: one that costs 50 ms goes unseen alone.
          if (i % 6 === 0) scan((source.slice(0, index) + " ".repeat(380) + source.slice(index)).repeat(40), file, `${at} x40`);
        });
      }
    }
  });
  section("r14-checker-10", () => {
    // R14-checker-10: on a long line a waiver covers a whole class list, style object or declaration, whatever it holds
    // (expressions, template tags, strings, url()), and nothing of the next one.
    {
      const tw = "dsaf-ignore dsaf/tailwind-arbitrary -- the partner widget has a fixed; pixel <frame>";
      const hc = "dsaf-ignore dsaf/hardcoded-color -- legacy brand colour; kept for <Partner>";
      const pad = "flex items-center rounded-md justify-between gap-4";
      const tsx = (line) => `const a = (<div>\n{/* ${tw} */}\n${line}\n</div>);`;
      const html = (line) => `<!-- ${tw} -->\n${line}`;
      const left = (source, file) => {
        const { active, waived } = scanUiContent(source, file, { tier: "all" });
        const of = (list) => list.filter((f) => /tailwind-arbitrary|hardcoded-color/.test(f.ruleId)).map((f) => /#\w{6}|\w+-\[[^\]]*\]/.exec(source.split("\n")[f.line - 1].slice(f.column - 1))[0]).join(" ");
        return `${of(waived)} | ${of(active)}`;
      };
      for (const [what, file, source, expected] of [
        ["cn() object", "a.tsx", tsx(`<div className={cn("${pad} w-[1px]", { "w-[2px]": a, "w-[3px]": b })}><b className="w-[4px]" /></div>`), "w-[1px] w-[2px] w-[3px] | w-[4px]"],
        ["template", "a.tsx", tsx(`<div className={\`${pad} w-[1px] \${a ? "w-[2px]" : "w-[3px]"}\`}><b className="w-[4px]" /></div>`), "w-[1px] w-[2px] w-[3px] | w-[4px]"],
        ["two attributes", "a.tsx", tsx(`<Box className={cn("${pad} w-[1px]", { "w-[2px]": a })} iconClassName={cn("w-[3px]", { "w-[4px]": a })} />`), "w-[1px] w-[2px] | w-[3px] w-[4px]"],
        ["two calls", "a.ts", `// ${tw}\nconst a = cn("${pad} w-[1px]", { "w-[2px]": x }), b = cn("w-[3px]");`, "w-[1px] w-[2px] | w-[3px]"],
        ["map of class lists", "a.ts", `const b = cva("p-4", { variants: { size: {\n// ${tw}\nsm: "${pad} w-[1px]", lg: "${pad} w-[2px]"\n} } });`, "w-[1px] | w-[2px]"],
        ["comment after the list", "a.tsx", `const a = <Box className={cn("${pad} w-[1px]", { "w-[2px]": a })} /* ${tw} */ iconClassName={cn("w-[3px]")} />;`, "w-[1px] w-[2px] | w-[3px]"],
        ["Svelte", "a.svelte", html(`<div class="${pad} w-[1px] {a ? 'w-[2px]' : "w-[3px]"}"><b class="w-[4px]"></b></div>`), "w-[1px] w-[2px] w-[3px] | w-[4px]"],
        ["Vue", "a.vue", `<template>\n${html(`<div :class="['${pad} w-[1px]', { 'w-[2px]': a < b }]" class="w-[3px]"></div>`)}\n</template>`, "w-[1px] w-[2px] | w-[3px]"],
        ["Jinja", "a.html", html(`<div class="${pad} w-[1px] {% if a == "x" %}w-[2px]{% endif %}"><b class="w-[3px]"></b></div>`), "w-[1px] w-[2px] | w-[3px]"],
        ["Sass", "a.scss", `/* ${hc} */\n.a { background: linear-gradient(to right, #111111, #{$x}, #222222), url("data:image/svg+xml;utf8,<svg>"), #333333; color: #444444; }`, "#111111 #222222 #333333 | #444444"],
        ["styled", "a.tsx", `const A = styled.div\`\n  /* ${hc} */\n  background: linear-gradient(to right, #111111, \${(p) => p.c}, #222222, \${({ a }) => a.b}); color: #333333;\n\`;`, "#111111 #222222 | #333333"],
        ["style object", "a.tsx", `const a = (<div>\n{/* ${hc} */}\n<b title="padding padding" style={{ color: a ? "#111111" : "#222222", ...(b ? { background: "#333333" } : {}) }}><i style={{ color: "#444444" }} /></b></div>);`, "#111111 #222222 #333333 | #444444"],
      ]) assert.equal(left(source, file), expected, `R14-checker-10 ${what}`);
    }
  });
  section("r14-checker-11", () => {
    // R14-checker-11: a tag that `styles` of an Angular component has already is not written twice (`csscss`).
    {
      const css = "button { outline: none; color: #111111 }";
      for (const styles of [`[css\`${css}\`]`, `[S, scss\`${css}\`]`, `[String.raw\`${css}\`]`, `String.raw\`${css}\``, `css\`${css}\``, `[/* css */ \`${css}\`]`, `[\`${css}\`]`]) {
        const source = `@Component({ selector: "a", styles: ${styles} }) class A {}`;
        const got = scanUiContent(source, "a.component.ts", { tier: "all" }).active.map((f) => `${f.ruleId} ${source.slice(f.column - 1, f.column + 6)}`).sort();
        assert.deepEqual(got, ["dsaf/hardcoded-color #111111", "dsaf/no-outline-none-naked outline"], `R14-checker-11 ${styles}`);
      }
    }
  });
  section("r14-checker-12", () => {
    // R14-checker-12: a project's own color function is a reference; a literal in it, or in a built-in function, is not.
    {
      const count = (value, file = "a.scss") => scanUiContent(`.a { box-shadow: 0 0 0 1px ${value}; }`, file, { tier: "all" }).active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length;
      for (const value of ['rgba(theme-color("primary"), .5)', "rgba(color('gray-500'), .5)", "rgba(tokens.color(ink), .5)", "rgba(palette(blue, 500), .5)", "rgba(theme-color(map.get(a, 'x')), .5)", "rgba(darken(theme-color('x'), 5%), .5)"]) assert.equal(count(value), 0, `R14-checker-12 ${value}`);
      for (const value of ["rgba(.colors()[ink], .5)", "rgba(#ns.colors()[ink], .5)"]) assert.equal(count(value, "a.less"), 0, `R14-checker-12 ${value}`);
      for (const value of ["rgba(darken(#f00, 5%), .5)", "rgba(darken(red, 5%), .5)", "rgba(color(srgb 1 0 0), .5)", "rgba(theme-color(#ff0000), .5)", 'rgba(hex("#f00"), .5)', "rgba(foo(rgb(1, 2, 3)), .5)", "rgba(255, 0, 0, alpha-of('x'))", "rgba(calc(1 + 2), 0, 0, 1)", "rgba(red, .5)"]) assert.equal(count(value), 1, `R14-checker-12 literal: ${value}`);
    }
  });
  section("r14-checker-13", () => {
    // R14-checker-13: Angular's `[style.--brand]` sets a custom property, as Vue's `:style="{'--brand': …}"` does.
    {
      const count = (source, file) => scanUiContent(source, file, { tier: "all" }).active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length;
      assert.equal(count(`<p [style.--brand]="'#111111'">x</p>`, "a.component.html"), 0, "R14-checker-13");
      assert.equal(count(`<p [style.--brand]='"#111111"'>x</p>`, "a.component.html"), 0, "R14-checker-13 other quotes");
      assert.equal(count(`<p [style.background-color]="'#111111'">x</p>`, "a.component.html"), 1, "R14-checker-13 property");
    }
  });
  section("r14-checker-14", () => {
    // R14-checker-14: a template tag in a style value can use the quotes of the attribute, as in a class value.
    {
      const at = (source) => scanUiContent(source, "a.html", { tier: "all" }).active.filter((f) => f.ruleId === "dsaf/hardcoded-color").map((f) => source.slice(f.column - 1, f.column + 6)).join(" ");
      assert.equal(at(`<p style="{% if a == "x" %}color:#111111{% else %}color:#222222{% endif %}; background:#333333">x</p>`), "#111111 #222222 #333333", "R14-checker-14 Jinja");
      assert.equal(at(`<p style='{% if a == 'x' %}color:#111111{% endif %}'>x</p>`), "#111111", "R14-checker-14 single quotes");
      assert.equal(at(`<p style="{{#if (eq a "x")}}color:#111111{{/if}}">x</p>`), "#111111", "R14-checker-14 Handlebars");
      assert.equal(at(`<p class="{% if a == "x" %}b{% endif %}" style="color:#111111">x</p>`), "#111111", "R14-checker-14 after a class");
      assert.equal(at(`<p title="style=" data-a="{% if a == "x" %}color:#111111{% endif %}">x</p>`), "", "R14-checker-14 another attribute");
    }
  });
  section("r14-checker-15", () => {
    // R14-checker-15: the search for a line comment went back to the start of a one-line file from place after place.
    {
      const minified = (n, tag) => `var u="https://example.com/${tag}";${Array.from({ length: n }, (_, i) => `function f${i}(e,t){return e<t?{a:!e,b:"x"}:/a/.test(e)?t(e[${i}]):null}`).join("")}`;
      assertGrowth("R14-checker-15 one-line script", (n, attempt) => {
        const source = minified(n, attempt);
        return () => scanUiContent(source, "a.js", { tier: "all" });
      }, 150, 1200);
      // The same answer as a scan from the start, also behind a place where the scan was resumed.
      const line = `${minified(200, "a")}// end "x" // y`;
      const start = line.indexOf("// end");
      for (const end of [500, 5000, start, start + 1, start + 2, line.length]) assert.equal(findLineCommentStartOnLine(line, 0, end), end > start + 1 ? start : -1, `R14-checker-15 at ${end}`);
    }
  });
  section("r14-checker-16", () => {
    // R14-checker-16: two texts of one length (a file and its copy without comments) are compared in full on every lookup.
    {
      const list = (n, tag) => `export function L${tag}({ t }) {\n  return (\n  <section>\n${Array.from({ length: n }, (_, i) => `    <Card key={${i}} title={t("card.${i}")} onClick={() => open({ id: ${i} })} />\n`).join("")}  </section>\n  );\n}\nexport const X = "a";\n// end\n`;
      assertGrowth("R14-checker-16 markup with a comment at the end", (n, attempt) => {
        const source = list(n, attempt);
        return () => scanUiContent(source, "a.tsx", { tier: "all" });
      }, 1500, 12000);
    }
  });
  section("r14-checker-17", () => {
    // R14-checker-17: `<style lang="sass">` and `lang="stylus"` have no braces. A variable at the top hid every color after it,
    // and no rule that reads a whole declaration block (Floor rules included) saw one.
    {
      const at = (lang, css, file = "Card.vue") => {
        const source = `<div class="card"></div>\n<style lang="${lang}">\n${css}\n</style>\n`;
        const { active, waived } = scanUiContent(file === "Card.vue" ? `<template>${source.replace("\n", "</template>\n")}` : source, file, { tier: "all" });
        const of = (list) => list.map((f) => `${f.ruleId.slice(5)} ${source.split("\n")[f.line - 1].slice(f.column - 1).split(/\s/)[0]}`).sort().join(", ");
        return waived.length > 0 ? `${of(active)} | ${of(waived)}` : of(active);
      };
      const both = "hardcoded-color #ff0000, hardcoded-color rgba(0,";
      for (const file of ["Card.vue", "Card.svelte", "Card.astro"]) assert.equal(at("sass", "$gap: 16px\n\n.card\n  padding: $gap\n  color: #ff0000\n  background: rgba(0, 128, 255, .4)", file), both, `R14-checker-17 a variable first, ${file}`);
      assert.equal(at("sass", "$ink: #111111\n:root\n  --a: #222222\n.card\n  color: $ink\n  // color: #333333\n  // note\n    color: #444444\n  /* note\n    color: #555555"), "", "R14-checker-17 definitions and comments");
      assert.equal(at("sass", "button\n  outline: none\n.b\n  color: inherit"), "no-outline-none-naked outline:", "R14-checker-17 a Floor rule");
      assert.equal(at("sass", "button\n  outline: none\n  &:focus-visible\n    outline: 2px solid currentColor"), "", "R14-checker-17 a focus outline, nested");
      assert.equal(at("sass", "=ring($a)\n  outline: $a\n.a,\n.b\n  +ring(1px)\n  background: linear-gradient(#111111,\n    #222222)\n  width: calc(1px + #{$x})\n@media (max-width: 3px)\n  .a\n    color: #333333"), "hardcoded-color #111111,, hardcoded-color #222222), hardcoded-color #333333", "R14-checker-17 mixins, continued lines, nesting");
      assert.equal(at("sass", ".a\n  // dsaf-ignore dsaf/hardcoded-color -- partner brand colour, by contract\n  color: #111111\n  background: #222222"), "hardcoded-color #222222 | hardcoded-color #111111", "R14-checker-17 a waiver");
      assert.equal(at("stylus", "ink = #111111\n.a\n.b\n  color #222222\n  background rgba(ink, .5)\n  border: 1px solid ink\n  button\n    outline none"), "hardcoded-color #222222, no-outline-none-naked outline", "R14-checker-17 Stylus without punctuation");
      assert.equal(at("stylus", ".a {\n  color: #111111;\n  button { outline: none; }\n}\n.b { color: #222222 }"), "hardcoded-color #111111;, hardcoded-color #222222, no-outline-none-naked outline:", "R14-checker-17 Stylus with braces");
      for (const [what, part] of [["open style tags", '<style lang="sass">\n.a\n'], ["open comments", "/* note\n.a\n  color: red\n"]]) {
        assertGrowth(`R14-checker-17 ${what}`, (n, attempt) => {
          const source = `<style lang="sass">\n/* ${attempt} */\n${what === "open comments" ? "" : "</style>"}${part.repeat(n)}${what === "open comments" ? "</style>" : ""}`;
          return () => projectSourceForms(source, "a.vue");
        }, 10000, 80000);
      }
    }
  });
  section("r14-checker-18", () => {
    // R14-checker-18: every template engine that docs/concepts.md names: a class or a style that touches a condition, an else,
    // a loop or an assignment is judged, also in a value without quotes, and one glued to what the template writes is not.
    {
      const engines = {
        Jinja: [["{% if a %}", "{% endif %}"], ['{%- if a == "x" -%}x{% elif b == "y" %}', "{%- endif -%}"], ["{% for i in a %}", "{% endfor %}"], ["{% with b=1 %}", "{% endwith %}"]],
        Liquid: [["{% unless a %}", "{% endunless %}"], ["{% case a %}{% when 1 %}", "{% endcase %}"]],
        Handlebars: [["{{#if a}}", "{{/if}}"], ['{{#if (eq a "x")}}x{{else}}', "{{/if}}"], ["{{~#each a~}}", "{{~/each~}}"], ["{{^a}}", "{{/a}}"]],
        ERB: [["<% if a %>", "<% end %>"], ['<% if a == "x" %>x<% else %>', "<% end %>"], ["<% a.each do |i| %>", "<% end %>"], ["<% a.forEach((i) => { %>", "<% }) %>"], ["<% b = 1 %>", ""]],
        PHP: [["<?php if ($a): ?>", "<?php endif; ?>"], ['<?php if ($a == "x") { ?>x<?php } else { ?>', "<?php } ?>"], ["<?php foreach ($a as $b): ?>", "<?php endforeach; ?>"], ["<?php $b = 1; ?>", ""]],
        Go: [["{{ if .A }}", "{{ end }}"], ['{{- if eq .A "x" -}}x{{- else if .B -}}', "{{- end -}}"], ["{{ range $i, $e := .A }}", "{{ end }}"], ["{{ with .A }}", "{{ end }}"], ["{{ $b := 1 }}", ""], ["{{if(not .A)}}", "{{end}}"]],
      };
      const at = (source) => scanUiContent(source, "a.html", { tier: "all" }).active.filter((f) => /tailwind-arbitrary|hardcoded-color|outline-none/.test(f.ruleId)).map((f) => source.slice(f.column - 1).split(/[\s"{<>]/)[0]).join(" ");
      for (const [engine, forms] of Object.entries(engines)) {
        for (const [open, close] of forms) {
          const what = `R14-checker-18 ${engine} ${open}`;
          assert.equal(at(`<p class="btn ${open}p-[13px]${close} m-1">x</p>`), "p-[13px]", `${what} class`);
          assert.equal(at(`<button class="btn ${open}outline-none${close}">x</button>`), "outline-none", `${what} Floor rule`);
          assert.equal(at(`<p class=${open}p-[13px]${close}>x</p>`), "p-[13px]", `${what} class without quotes`);
          assert.equal(at(`<p style="${open}color:#111111${close}">x</p>`), "#111111", `${what} style`);
          assert.equal(at(`<p style=${open}color:#111111${close}>x</p>`), "#111111", `${what} style without quotes`);
          if (close) assert.equal(at(`<p class="btn-${open}p-[13px]${close} m-[7px]">x</p>`), "m-[7px]", `${what} within a word`);
        }
      }
      for (const write of ["{{ a }}", "<%= a %>", "<?= $a ?>", "{{ .A }}"]) {
        assert.equal(at(`<p class="${write} p-[13px]">x</p>`), "p-[13px]", `R14-checker-18 ${write} is a word of its own`);
        assert.equal(at(`<p class=${write}p-[13px]>x</p>`), "", `R14-checker-18 ${write} without quotes writes a part of the word`);
      }
      assert.equal(at('<script type="text/babel">const a = <p style={{ color: b }} class={{ if: 1 }}>x</p>;</script>'), "", "R14-checker-18 a script");
    }
  });
  section("r14-checker-19", () => {
    // R14-checker-19: a quote in the text of an element opens no string, and a waiver between two elements covers the second.
    {
      const waiver = "dsaf-ignore dsaf/tailwind-arbitrary -- partner tile size fixed by contract";
      const left = (source, file) => {
        const { active, waived } = scanUiContent(source, file, { tier: "all" });
        const of = (list) => list.filter((f) => f.ruleId === "dsaf/tailwind-arbitrary").map((f) => /w-\[\d+px\]/.exec(source.slice(f.column - 1))[0]).join(" ");
        return `${of(waived)} | ${of(active)}`;
      };
      for (const text of ['27" monitor', "don't", "the users' page", "5' 6\" tall", "a `b", 'say "hi" (x']) {
        const list = `<ul><li class="w-[1px] gap-2">${text}</li><!-- ${waiver} --><li class="w-[2px]">K</li><li class="w-[3px]">M</li></ul>`;
        for (const [file, source] of [
          ["a.html", list],
          ["a.vue", `<template>${list}</template>`],
          ["a.svelte", list],
          ["a.astro", list],
          ["a.tsx", `const A = () => ${list.replaceAll("class=", "className=").replace("<!--", "{/*").replace("-->", "*/}")};`],
        ]) assert.equal(left(source, file), "w-[2px] | w-[1px] w-[3px]", `R14-checker-19 ${file} ${text}`);
      }
      const tag = (width, more = "") => `<b title="padding padding padding" className={cn("w-[${width}px]", { "gap-2": a > 1 })}${more} />`;
      const comment = `{/* ${waiver} */}`;
      assert.equal(left(`const A = <p>${tag(1)}${comment}${tag(2)}</p>;`, "a.tsx"), "w-[2px] | w-[1px]", "R14-checker-19 between two elements");
      assert.equal(left(`const A = <p>${tag(1)} text ${comment} ${tag(2)}</p>;`, "a.tsx"), "w-[2px] | w-[1px]", "R14-checker-19 after text");
      assert.equal(left(`const A = <p>${tag(1, ` /* ${waiver} */`)}${tag(2)}</p>;`, "a.tsx"), "w-[1px] | w-[2px]", "R14-checker-19 in the tag");
      assert.equal(left(`const A = <p>${tag(1)}${tag(2)}${comment}</p>;`, "a.tsx"), "w-[2px] | w-[1px]", "R14-checker-19 at the end of the line");
    }
  });
  section("r14-checker-20", () => {
    // R14-checker-20: only the `styles` of the decorator are CSS, not the first `styles` key anywhere after it.
    {
      const at = (source) => scanUiContent(source, "a.component.ts", { tier: "all" }).active.map((f) => source.slice(f.column - 1, f.column + 6)).join(" ");
      assert.equal(at('@Component({ selector: "a", styleUrls: ["./a.css"] }) class A { options = { styles: ["a{color:#111111}"] }; }'), "", "R14-checker-20 after the decorator");
      assert.equal(at('@Component({ selector: "a", animations: [fade(1)], styles: ["a{color:#111111}"] }) class A {} @Component({ styles: ["b{color:#222222}"] }) class B {}'), "#111111 #222222", "R14-checker-20 in two decorators");
    }
  });
  section("r14-checker-22", () => {
    // R14-checker-22: a static and a bound `class` or `style` on one element both count, for every reader of the two.
    {
      const customRules = [
        { id: "custom/token", level: "warn", message: "m", token: { name: "--old" } },
        { id: "custom/card", level: "warn", message: "m", element: { name: "b", attributes: [{ name: "class", equals: "card" }] } },
      ];
      const config = { path: join(tmpdir(), "dsaf.config.json"), customRules };
      const ids = (source, file) => scanUiContent(source, file, { tier: "all", config }).active.map((f) => f.ruleId.replace(/^\w+\//, "")).sort().join(" ");
      const dialects = {
        "a.component.html": { style: '[style.color]="c"', cls: '[ngClass]="{ on: a }"', click: '(click)="f()"', show: `[ngStyle]="{ display: 'block' }"`, wrap: (s) => s },
        "a.vue": { style: ':style="{ color: c }"', cls: ':class="{ on: a }"', click: '@click="f()"', show: `:style="{ display: 'block' }"`, wrap: (s) => `<template>${s}</template>` },
      };
      try {
        for (const [file, d] of Object.entries(dialects)) {
          const of = (source) => ids(d.wrap(source), file);
          const what = `R14-checker-22 ${file}`;
          for (const bound of ["", ` ${d.style}`]) {
            assert.equal(of(`<div style="display: none"${bound}><img src="a.png"></div>`), "", `${what} hidden${bound}`);
            assert.equal(of(`<div style="visibility: hidden"${bound}><img src="a.png"></div>`), "", `${what} not visible${bound}`);
            assert.equal(of(`<div style="position:fixed;inset:0"${bound} ${d.click}></div>`), "", `${what} backdrop${bound}`);
            assert.equal(of(`<b style="background:var(--old)"${bound}>x</b>`), "token", `${what} token in style${bound}`);
          }
          assert.equal(of(`<div style="display: none" ${d.show}><img src="a.png"></div>`), "a11y-image-alt", `${what} the bound value of a property wins`);
          for (const bound of ["", ` ${d.cls}`]) {
            assert.equal(of(`<b class="card"${bound}>x</b>`), "card", `${what} element rule${bound}`);
            assert.match(of(`<b class="p-1 bg-[var(--old)]"${bound}>x</b>`), /\btoken\b/, `${what} token in class${bound}`);
          }
        }
      } finally {
        syncCustomRules(null);
      }
    }
  });
  section("r14-checker-23", () => {
    // R14-checker-23: one finding for each custom rule and place, whichever matcher reads the object; a waiver above it holds.
    {
      const matchers = { declaration: { property: "color" }, token: { name: "--old" }, element: { name: "b" } };
      const value = '"var(--old)"';
      const jsx = (attr) => `const A = () => <b ${attr}>x</b>;`;
      // [file, source, findings of `declaration`, `token` and `element`]: what docs/custom-rules.md says each one reads.
      const places = [
        ...["style", "sx", "css", "wrapStyle"].map((name) => ["a.tsx", jsx(`${name}={{ color: ${value} }}`), name === "wrapStyle" ? 0 : 1, 1, 1]),
        ["a.tsx", jsx(`sx={{ "&:hover": { color: ${value}, margin: 0 } }}`), 1, 1, 1],
        ["a.tsx", jsx("css={css`color: var(--old);`}"), 0, 1, 1],
        ["a.tsx", `const A = () => <b>{f({ color: ${value}, margin: 0 })}</b>;`, 1, 1, 1],
        ["a.tsx", `const s = { color: ${value}, margin: 0 };`, 1, 1, 0],
        ["a.tsx", `const A = styled.b({ color: ${value}, margin: 0 });`, 1, 1, 0],
        ["a.tsx", "const A = styled.b`color: var(--old);`;", 0, 0, 0],
        ["a.vue", `<template><b :style="{ color: 'var(--old)' }">x</b></template>`, 0, 1, 1],
        ["a.vue", '<template><b style="color: var(--old)" :style="{ margin: 0 }">x</b></template>', 0, 1, 1],
        ["a.component.html", `<b [ngStyle]="{ color: 'var(--old)' }">x</b>`, 0, 1, 1],
        ["a.component.html", `<b [style.color]="'var(--old)'">x</b>`, 0, 1, 1],
      ];
      const scan = (id, matcher, source, file) => scanUiContent(source, file, { tier: "all", config: { path: join(tmpdir(), "dsaf.config.json"), customRules: [{ id, level: "warn", message: "m", ...matcher }] } });
      try {
        for (const [file, source, ...counts] of places) {
          Object.entries(matchers).forEach(([kind, matcher], k) => {
            const { active } = scan("custom/one", { [kind]: matcher }, source, file);
            assert.equal(active.filter((f) => f.ruleId === "custom/one").length, counts[k], `R14-checker-23 ${kind} in ${source}`);
          });
        }
        const waived = `const A = () => (\n  <span\n    className="p-2"\n    // dsaf-ignore acme/old -- partner page keeps the old brand until March\n    style={{\n      padding: 8,\n      color: ${value},\n    }}\n  >x</span>\n);`;
        const res = scan("acme/old", { token: matchers.token }, waived, "a.tsx");
        assert.deepEqual([res.active.length, res.waived.length], [0, 1], "R14-checker-23 a waiver above the attribute");
      } finally {
        syncCustomRules(null);
      }
    }
  });
  section("r14-checker-24", () => {
    // R14-checker-24: on a long line a waiver covers one declaration, also for a custom rule and a rule that reported once per line.
    {
      const dir = mkdtempSync(join(tmpdir(), "dsaf-r14-24-"));
      try {
        const cases = {
          "dsaf/motion-raw-timing": ["transition: color 300ms", "transition: opacity 200ms", "animation: x 900ms"],
          "dsaf/hardcoded-color": ["color: #ff0000", "color: #00ff00", "color: #0000ff"],
          "acme/no-z": ["z-index: 3", "z-index: 4", "z-index: 5"],
        };
        for (const [id, [a, b, c]] of Object.entries(cases)) {
          const line = `.card { display: block; position: relative; /* dsaf-ignore ${id} -- fixed by the partner contract */ ${a}; } .b { ${b}; } .c { ${c}; }`;
          for (const [file, source] of [["a.css", line], ["a.vue", `<template><p>x</p></template>\n<style>${line}</style>\n`], ["b.component.html", `<b class=p-1 [class]="c">x</b><style>${line}</style>`]]) {
            writeFileSync(join(dir, file), source);
            const res = checkFile(join(dir, file), { tier: "all", profile: "strict", hasMotionTokens: true, stylesheetCustomRules: true, config: { path: join(dir, "dsaf.config.json"), customRules: [{ id: "acme/no-z", level: "warn", message: "m", declaration: { property: "z-index" } }] } });
            const at = (list) => list.filter((f) => f.ruleId === id).map((f) => source.split("\n")[f.line - 1].slice(f.column - 1));
            assert.equal(at(res.waived).length, 1, `R14-checker-24 ${id} in ${file}: one is waived`);
            assert.equal(at(res.active).length, 2, `R14-checker-24 ${id} in ${file}: two stay`);
            assert.ok([b, c].every((decl, k) => decl.includes(at(res.active)[k].slice(0, 4))), `R14-checker-24 ${id} in ${file}: the column is at the declaration`);
          }
        }
      } finally {
        syncCustomRules(null);
        rmSync(dir, { recursive: true, force: true });
      }
      const parts = scanUiContent("x-a::part(b) { color: #ff0000 } x-c::part(d) { color: #0000ff }", "a.css", { tier: "all", profile: "strict" }).active.filter((f) => f.ruleId === "dsaf/shadow-part-drift");
      assert.deepEqual(parts.map((f) => f.line), [1, 1], "R14-checker-24 two ::part() rules on one line");
      const lit = scanUiContent('const a = html`<img src="a.png"><img src="b.png">`;', "a.ts", { tier: "floor" }).active;
      assert.deepEqual(lit.map((f) => f.ruleId), ["dsaf/a11y-image-alt", "dsaf/a11y-image-alt"], "R14-checker-24 two in a Lit template on one line");
    }
  });
  section("r14-checker-25", () => {
    // R14-checker-25: in a `style` attribute a declaration is found next to any control tag, and a message shows no placeholder.
    {
      const engines = {
        jinja: ['{% if a == "x" %}', "{% endif %}", "{% else %}"],
        "jinja -": ["{%- if a -%}", "{%- endif -%}", "{%- elif b -%}"],
        liquid: ["{% unless a %}", "{% endunless %}", "{% else %}"],
        handlebars: ["{{#if a}}", "{{/if}}", "{{else}}"],
        mustache: ["{{#a}}", "{{/a}}", "{{/a}}{{^a}}"],
        erb: ["<% if a %>", "<% end %>", "<% else %>"],
        ejs: ["<% if (a) { %>", "<% } %>", "<% } else { %>"],
        php: ["<?php if ($a): ?>", "<?php endif; ?>", "<?php else: ?>"],
        "php {}": ["<?php if ($a) { ?>", "<?php } ?>", "<?php } else { ?>"],
        go: ['{{ if eq .A "x" }}', "{{ end }}", "{{- else -}}"],
      };
      const rules = { "width:100vw": "dsaf/no-100vw", "transition:all .2s": "dsaf/no-transition-all", "transition:all": "dsaf/no-transition-all", "outline:none": "dsaf/no-outline-none-naked", "color:#ff0000": "dsaf/hardcoded-color", "left:3px !important": "dsaf/important-override" };
      const scan = (style) => scanUiContent(`<button style="${style}">x</button>`, "a.html", { tier: "all", profile: "strict" }).active;
      for (const [engine, [open, close, other]] of Object.entries(engines)) {
        for (const [decl, id] of Object.entries(rules)) {
          const [prop, value] = [decl.slice(0, decl.indexOf(":") + 1), decl.slice(decl.indexOf(":") + 1)];
          const styles = [
            ...["", ";"].flatMap((end) => [`${open}${decl}${end}${close}`, `${open}${decl}${end} ${close}`, `${open} ${decl}${end}${close}`, `${open}${decl}${end}${close}margin:0`]),
            `${open}${open}${decl}${close}${close}`,
            `${prop}${open}${value}${close}`,
            `${prop}${open}${value}${other}inherit${close}`,
            `${prop}${open}inherit${other}${value}${close};`,
            `${open}${decl}${other}margin:0${close}`,
            `${open}margin:0${other}${decl}${close}`,
          ];
          for (const style of styles) {
            const found = scan(style);
            assert.equal(found.filter((f) => f.ruleId === id).length, 1, `R14-checker-25 ${engine}: ${style}`);
            assert.ok(found.every((f) => !/var\(--_\)|\$_/.test(f.message)), `R14-checker-25 ${engine}: ${style}: ${found.map((f) => f.message)}`);
          }
        }
        assert.equal(scan(`width:10${open}0${close}vw`).length, 0, `R14-checker-25 ${engine}: parts of one word`);
      }
      assert.match(scan("transition: all {{ d }}")[0].message, /`transition: all \u2026`/, "R14-checker-25 a tag that writes");
      const hidden = scanUiContent('<div style="{% if a %}display:none{% endif %}"><img src="b.png"></div>', "a.html", { tier: "floor" }).active;
      assert.deepEqual(hidden.map((f) => f.ruleId), ["dsaf/a11y-image-alt"], "R14-checker-25 one branch hides nothing for certain");
    }
  });
  section("r14-checker-26", () => {
    // R14-checker-26: attributes without quotes in Svelte and Astro, and a Stylus hash as the map that SCSS has.
    {
      const at = (source, file) => scanUiContent(source, file, { tier: "all" }).active.filter((f) => /tailwind-arbitrary|hardcoded-color/.test(f.ruleId)).map((f) => source.split("\n")[f.line - 1].slice(f.column - 1).split(/[\s">]/)[0]).sort().join(" ");
      for (const file of ["a.svelte", "a.astro", "a.html", "a.vue"]) assert.equal(at("<div class=p-[3px] style=color:#ff0000>x</div>", file), "#ff0000 p-[3px]", `R14-checker-26 ${file}`);
      for (const file of ["a.svelte", "a.astro"]) {
        assert.equal(at("<b data-a={() => ({ a: 1 > 0 })} class=p-[3px]>x</b>{ok}<b class={c} title={'class=p-[5px]'}>x</b>", file), "p-[3px]", `R14-checker-26 ${file} next to expressions`);
        assert.equal(projectSourceForms("<b class=p-{a ? 1 : 2}>x</b>", file), null, `R14-checker-26 ${file} an expression in the value`);
      }
      assert.equal(projectSourceForms('---\nconst a = "<b class=p-4>";\n---\n<b class="c">x</b>', "a.astro"), null, "R14-checker-26 front matter");
      const stylus = (code) => at(`<template><p/></template>\n<style lang="stylus">\n${code}\n</style>`, "a.vue");
      assert.equal(stylus("colors = { a: #ff0000 }\n.x\n  color #0000ff"), "#0000ff", "R14-checker-26 hash on a line");
      assert.equal(stylus("colors = {\n  a: #ff0000\n  b: { c: #00ff00 }\n}\n.x\n  color #0000ff"), "#0000ff", "R14-checker-26 hash on lines");
    }
  });

  section("r14-scanner-26", () => {
    // R14-scanner-26: a saved page of 240 KB with its scripts and markup on a few long lines took longer than the 10 s of a file.
    {
      const page = (n, tag) => `<!doctype html><html lang="en"><head><title>${tag}</title></head><body><main><h1>a</h1>${Array.from({ length: n }, (_, i) => `<div class="c${i}"><a href="https://example.com/${i}">it's ${i}</a></div>`).join("")}</main><script>${Array.from({ length: n }, (_, i) => `var u${i}={"url":"https:\\/\\/example.com","src":"//cdn.example.com/${i}"};if(a(${i})){b('x'+u${i})}`).join("")}</script></body></html>`;
      assertGrowth("R14-scanner-26 a page on long lines", (n, attempt) => {
        const source = page(n, attempt);
        return () => scanUiContent(source, "a.html", { tier: "all" });
      }, 300, 2400);
      // The end of the asked range can cut a tag or a regex, which the recorded scan takes whole.
      const cut = `x = 1; /a[//]b/.test(c); <a href="//b" c={/* d */ e}>f</a>; // end`;
      for (const [line, base] of [[cut, 0], [`${"a(b);".repeat(2000)}${cut}`, 10000]]) {
        const at = (end) => findLineCommentStartOnLine(line, 0, base + end);
        for (const end of [10, 15, 24, 36, 40, 60, 61]) assert.equal(at(end), -1, `R14-scanner-26 nothing before ${end}`);
        assert.equal(at(cut.length), base + cut.indexOf("// end"), "R14-scanner-26 the comment");
        assert.equal(at(13), base + 10, "R14-scanner-26 half a regex, asked behind the last place");
      }
    }
  });
  section("r14-scanner-27", () => {
    // R14-scanner-27: every single quote of a long line read the line again, to its start and to its end.
    {
      assertGrowth("R14-scanner-27 quotes on one line", (n, attempt) => {
        const source = `/* ${attempt} */${"'a'+".repeat(n)}`;
        return () => stripCommentsPreservingLines(source, { filePath: "a.js" });
      }, 6000, 48000);
      assertGrowth("R14-scanner-27 apostrophes on one line", (n, attempt) => {
        const source = `${attempt} ${"it's the users' x ".repeat(n)}`;
        return () => stripCommentsPreservingLines(source, {});
      }, 3000, 24000);
    }
  });
  section("r14-scanner-28", () => {
    // R14-scanner-28: work for every element or header on everything around it, found with inputs of one and eight times a size.
    {
      const units = [
        ["labels in labels", "a.html", "<label>", 2000],
        ["elements of one id in open elements", "a.tsx", "<p id=a>", 1500],
        ["controls in open elements", "a.tsx", "<select><option>a", 2000],
        ["open elements", "a.astro", "<p a={`x`}>", 6000],
        ["open blocks with a return", "a.tsx", "switch(a){case 1: return <p/>;", 700],
        ["token headers in token headers", "a.css", ":root{", 2500],
        ["comment openers in a script", "a.js", "a<!--1;", 3000],
        ["escaped quotes outside a string", "a.js", "\\'", 24000],
        ["url( without an end", "a.vue", "url(", 1000],
      ];
      for (const [what, file, unit, small] of units) {
        assertGrowth(`R14-scanner-28 ${what}`, (n, attempt) => {
          const body = `/*${attempt}*/${unit.repeat(n)}`;
          const source = file === "a.vue" ? `<template><p>x</p></template><style lang="scss">${body}</style>` : body;
          return () => scanUiContent(source, file, { tier: "all" });
        }, small, small * 8);
      }
      assert.equal(hasCssSemanticTokensText(".a{} :root { .b { x: y; --brand-1: red } }"), true, "R14-scanner-28 a token in a nested block");
      assert.equal(hasCssSemanticTokensText(":root { --size: 1px } .a { --brand: red }"), false, "R14-scanner-28 a token behind the block");
      const urls = "url(a url( #{url(b)} url(c {} </style>";
      assert.equal(findStyleCloseRaw(urls, 0, true).closeStart, urls.indexOf("</style"), "R14-scanner-28 url( in an interpolation");
    }
  });
  section("r14-scanner-30", () => {
    // R14-scanner-30: components of one file are read once each, however often and deep they use each other; conditions too.
    {
      const each = (n, unit) => Array.from({ length: n }, (_, i) => unit(i)).join("");
      const sources = {
        "components of one file": ["a.tsx", 60, (n) => `${each(n, (i) => `const Icon${i} = ({ title }) => <svg><title>{title}</title></svg>;\nfunction Row${i}({ id, label }) {\n  return <p><label htmlFor={id}>{label}</label><button><Icon${i} /></button></p>;\n}\n`)}export const A = () => <main>${each(n, (i) => `<Row${i} id="a${i}" label="x" /><input id="a${i}" type="text" />`)}</main>;`],
        "elements of one id with one condition": ["a.vue", 400, (n) => `<template><main>${'<p id="a" v-if="a">x</p>'.repeat(n)}</main></template>`],
        "labels that show values": ["a.tsx", 200, (n) => `export const A = () => <main>${each(n, (i) => `<label>{f${i}(a)} Name</label><input id="b${i}" type="text" />{renderLabel()}`)}</main>;`],
        "labels and tables in open elements": ["a.html", 200, (n) => `<main>${"<div>".repeat(n / 4)}${"<label>a</label><table><tr><td>1</td><td>2</td></tr></table>".repeat(n)}</main>`],
      };
      for (const [what, [file, small, make]] of Object.entries(sources)) {
        assertGrowth(`R14-scanner-30 ${what}`, (n, attempt) => {
          const source = `${make(n)}\n${" ".repeat(attempt)}`;
          return () => scanUiContent(source, file, { tier: "all" });
        }, small, small * 8);
      }
      const chain = (n) => `${each(n, (i) => `const C${i} = () => <b><C${i + 1} /><C${i + 1} /></b>;\n`)}const C${n} = () => <svg />;\nexport const A = () => <button type="button"><C0 /></button>;`;
      assertGrowth("R14-scanner-30 components that use the next one twice", (n, attempt) => {
        const source = `${chain(n)}\n${" ".repeat(attempt)}`;
        return () => scanUiContent(source, "a.tsx", { tier: "all" });
      }, 9, 18, 8);
    }
  });
  section("r14-checker-28", () => {
    // R14-checker-28: whether an element can take focus is asked of the tag of the finding, not of every tag on its line.
    {
      const at = (source, file) => scanUiContent(source, file, { tier: "floor" }).active.filter((f) => f.ruleId === "dsaf/no-outline-none-naked").map((f) => source.slice(source.lastIndexOf("<", f.column - 1)).split(/[\s>]/)[0]).join(" ");
      const inert = '<h2 class="outline-none">x</h2>';
      const row = '<div tabindex="-1" class="outline-none">x</div>';
      const ringed = '<a href="/a" class="outline-none focus-visible:ring-2">x</a>';
      const bare = '<a href="/a" class="outline-none">x</a>';
      for (const file of ["a.html", "a.svelte", "a.astro"]) {
        assert.equal(at(`<section>${inert}${ringed}${row}</section>`, file), "", `R14-checker-28 ${file}: none can lose a focus indicator`);
        assert.equal(at(`<section>${inert}${bare}${row}</section>`, file), "<a", `R14-checker-28 ${file}: only the link`);
      }
      assert.equal(at('const A = () => <div tabIndex={-1} className="outline-none"><a href="/a" className="outline-none">x</a></div>;', "a.tsx"), "<a", "R14-checker-28 a.tsx");
    }
  });
  section("r14-checker-29", () => {
    // R14-checker-29: a finding in a Lit template stands where the source has it, and a waiver on a long line covers one.
    {
      const waiver = "dsaf-ignore dsaf/tailwind-arbitrary -- partner tile size fixed by contract";
      const at = (source, list) => list.filter((f) => !/unused|waiver/.test(f.ruleId)).map((f) => /^[^\s"'>;,]*/.exec(source.split("\n")[f.line - 1].slice(f.column - 1))[0]).sort().join(" ");
      const scan = (source) => scanUiContent(source, "a.ts", { tier: "all" });
      for (const [source, expected] of Object.entries({
        'const a = html`<p title=${t} ?hidden=${h} class="p-[1px]">x</p>`;': "p-[1px]",
        'const a = html`<button .value=${v} @click=${() => f("}")} class="x ${c ? "p-[1px]" : "p-[2px]"} p-[3px]">x</button>`;': "p-[1px] p-[2px] p-[3px]",
        'const a = html`<ul>${l.map((i) => html`<li class="p-[1px]">${i}</li>`)}<li class="p-[2px]">x</li></ul>`;': "p-[1px] p-[2px]",
        'const a = html`\n  <p title=${f(\n    1)} class="p-[1px]">x</p><b class="p-[2px]">x</b>`;': "p-[1px] p-[2px]",
        'const s = { color: "#00ff00", margin: 0 }, a = html`<p style="color:#ff0000">x</p>`;': "#00ff00 #ff0000",
      })) assert.equal(at(source, scan(source).active), expected, `R14-checker-29 ${source}`);
      const maps = [];
      const source = 'const a = html`<p ?hidden=${h} title="a ${b} c" class="d">${e}</p>`;';
      const [projection] = projectLitHtmlTemplates(source, maps);
      for (const word of ["<p", "hidden", "h}", "title", "a $", "b}", " c", "class", "d\"", "</p>"]) {
        const inProjection = projection.indexOf(word.replace("h}", 'h"'));
        assert.equal(source.startsWith(word, maps[0][inProjection]), true, `R14-checker-29 the place of ${word}`);
      }
      const row = (before, comment) => `${before}const a = html\`<ul class="p-[1px] block flex-row gap-2 text-left"><li class="w-[1px]">x</li>${comment}<li class="w-[2px]">x</li><li class="w-[3px]">x</li></ul>\`;`;
      for (const [long, waived, active] of [
        [row("", `<!-- ${waiver} -->`), "w-[2px]", "p-[1px] w-[1px] w-[3px]"],
        [row("", `\${/* ${waiver} */ b}`), "w-[2px]", "p-[1px] w-[1px] w-[3px]"],
        [row(`/* ${waiver} */ `, ""), "p-[1px]", "w-[1px] w-[2px] w-[3px]"],
      ]) {
        const res = scan(long);
        assert.deepEqual([at(long, res.waived), at(long, res.active)], [waived, active], `R14-checker-29 ${long}`);
      }
    }
  });
  section("r14-checker-30", () => {
    // R14-checker-30: the declaration around a color comes from one index per file, so a map of colors takes linear time, and
    // each color of it is a part of the variable, however far its start is.
    {
      const scss = (n, first = "") => `$palette: (${first}\n${Array.from({ length: n }, (_, i) => `  "tone-${i}": #${(i + 4096).toString(16)}00`).join(",\n")}\n);\n`;
      assertGrowth("R14-checker-30 colors of a map", (n, attempt) => {
        const text = scss(n, `/* ${attempt} */`);
        const colors = [...text.matchAll(/#[0-9a-f]+/g)];
        return () => {
          for (let k = 0; k < 40; k++) {
            const copy = `${text}/* ${k} */`;
            for (const m of colors) assert.equal(hardcodedColorExemption(copy, m.index, m.index + m[0].length, { filePath: "a.scss" }), "sass-variable");
          }
        };
      }, 60, 480);
      const found = (source, file) => scanUiContent(source, file, { tier: "all" }).active.length;
      assert.equal(found(scss(1000), "a.scss"), 0, "R14-checker-30 a long SCSS map");
      assert.equal(found(`<template><p/></template>\n<style lang="stylus">\npalette = {\n${"  tone: #ff0000\n".repeat(1000)}}\n</style>`, "a.vue"), 0, "R14-checker-30 a long Stylus hash");
      const exemption = (text) => hardcodedColorExemption(text, text.indexOf("#f00"), text.indexOf("#f00") + 4, { filePath: "a.scss" });
      for (const [text, expected] of Object.entries({
        ".a { color: var(--x, #f00); }": "var-fallback",
        ".a { color: var(--x, rgb(from #f00 r g b)); }": "var-fallback",
        ".a { b: var(--x); color: #f00; }": null,
        ".a { mask: linear-gradient(#f00, #fff); }": "mask",
        ".a { mask: none; background: url(a;b) #f00; }": null,
        "$a: map(b, (c: #f00));": "sass-variable",
        "$a: 1; .b { color: #f00; }": null,
        ") $a: #f00;": null,
        "@property --a { initial-value: #f00; }": "registered-property",
      })) assert.equal(exemption(text), expected, `R14-checker-30 ${text}`);
    }
  });
  section("r14-checker-31", () => {
    // R14-checker-31: the statements and the `{i}` of Stylus are those of SCSS, not selectors.
    {
      const text = (code) => projectSourceForms(`<style lang="stylus">\n${code}\n</style>`, "a.vue").text.split("\n").slice(1, -1).join("\n");
      assert.equal(text("for i in 1 2 3\n  .w-{i}\n    width 1px"), "@for i in 1 2 3 {\n  .w-#{i} {\n    width: 1px;}}", "R14-checker-31 for");
      assert.equal(text(".a\n  if b == 1\n    color red\n  else\n    color blue"), ".a {\n  @if b == 1 {\n    color: red;}\n  @else {\n    color: blue;}}", "R14-checker-31 if");
      assert.equal(text("a\nspan\n  --x 1px"), "a,\nspan {\n  --x: 1px;}", "R14-checker-31 elements on lines");
    }
  });
  section("r14-checker-33", () => {
    // R14-checker-33: branches of one template condition are never together, so a rule that compares declarations reads each on
    // its own, in any order; a value in a tag of an output is read too.
    {
      const scan = (source) => scanUiContent(source, "a.html", { tier: "all", profile: "strict" }).active;
      const ids = (source) => scan(source).map((f) => `${f.column} ${f.ruleId.slice(5)}`).sort().join(", ");
      const focus = (style) => scan(`<button style="${style}">x</button>`).filter((f) => f.ruleId === "dsaf/no-outline-none-naked");
      const none = "outline: none;";
      const ring = "outline: 2px solid red;";
      const cases = [
        [`{% if a %}${none}{% else %}${ring}{% endif %}`, 1],
        [`{% if a %}${ring}{% else %}${none}{% endif %}`, 1],
        ["outline: {% if a %}none{% else %}2px solid red{% endif %}", 1],
        ["outline: {% if a %}2px solid red{% else %}none{% endif %}", 1],
        ["outline: <%= a ? 'none' : '2px solid red' %>", 1],
        ["outline: <%= a ? '2px solid red' : 'none' %>", 1],
        [`${none}{% if a %}${ring}{% endif %}`, 1],
        [`{% if a %}{% if b %}${ring}{% else %}${none}{% endif %}{% else %}${ring}{% endif %}`, 1],
        [`{% if a %}${ring}{% elif b %}${none}{% else %}${ring}{% endif %}`, 1],
        [`<?php if ($a): ?>${none}<?php else: ?>${ring}<?php endif; ?>`, 1],
        [`{{#if a}}${none}{{else}}${ring}{{/if}}`, 1],
        [`{{#a}}${none}{{/a}}{{^a}}${ring}{{/a}}`, 1],
        [`{% if a %}${none}{% endif %}{% if not a %}${ring}{% endif %}`, 1],
        [`<?php if ($a): ?>${none}<?php endif; ?> <?php if (!$a): ?>${ring}<?php endif; ?>`, 1],
        [`{% unless a %}${none}{% endunless %}{% if a %}${ring}{% endif %}`, 1],
        [`{{#a}}${none}{{/a}}{{#b}}${ring}{{/b}}`, 0],
        [`{% if a %}${none}${ring}{% else %}${ring}{% endif %}`, 0],
        [`${none}{% if a %}${ring}{% else %}outline: auto{% endif %}`, 0],
        [`${none}{% for a in b %}${ring}{% endfor %}`, 0],
      ];
      for (const [style, count] of cases) {
        const found = focus(style);
        assert.equal(found.length, count, `R14-checker-33 ${style}`);
        for (const f of found) assert.match(f.message, /^Focus `outline: none` on /, `R14-checker-33 message of ${style}`);
      }
      for (const value of ["{% if a %}none{% endif %}", "{% if a %}auto{% else %}none{% endif %}"]) assert.equal(ids(`<div style="outline: ${value}">x</div>`), "", "R14-checker-33 an element without focus");
      const css = (body) => ids(`<style>${body}</style>`);
      assert.equal(css(".a { width: {% if a %}100vw{% else %}50%{% endif %}; } .b { color: {% if a %}#111111{% else %}#222222{% endif %} }"), "102 hardcoded-color, 13 no-100vw, 85 hardcoded-color", "R14-checker-33 values in a sheet");
      assert.match(css(".a:focus { outline: {% if a %}none{% else %}2px solid red{% endif %} }"), /no-outline-none-naked/, "R14-checker-33 a rule in a sheet");
      assert.doesNotMatch(css(".a:focus { {% if a %}outline: none; box-shadow: 0 0 0 2px var(--r){% else %}outline: 2px solid var(--r){% endif %} }"), /no-outline-none-naked/, "R14-checker-33 replaced in the same branch");
      assert.equal(css("{% if a %}.a{% if b %}-b{% endif %}, .c { color: #111111 }{% else %}.d { color: red }{% endif %} .e { color: var(--e) }"), "57 hardcoded-color", "R14-checker-33 around rules and in a selector");
      const colors = (value) => scan(`<p style="color: ${value}">x</p>`).filter((f) => f.ruleId === "dsaf/hardcoded-color").length;
      assert.deepEqual(
        ["<%= a ? '#333333' : '#444444' %>", "<?= $a ? '#333333' : '#444444' ?>", "<?php echo '#333333'; ?>", "{{ '#333333' if a else '#444444' }}", "<%= a == '#333333' ? b : c %>", "<%= a ?: '#333333' %>", "<%= f('#333333') %>", "{{ a }}"].map(colors),
        [2, 2, 1, 2, 0, 0, 0, 0],
        "R14-checker-33 strings that a tag writes"
      );
      assertGrowth("alternatives of a style", (n) => {
        const source = `<style>${".a { color: {% if a %}var(--a){% else %}var(--b){% endif %} }\n".repeat(n)}</style><p style="${"{% if a %}{% endif %}".repeat(n)}">x</p>`;
        return () => scan(source);
      }, 250, 2000);
    }
  });
  section("r14-checker-34", () => {
    // R14-checker-34: `outline-none` on an element that never gets focus is no finding; one predicate knows, for every syntax,
    // the attributes that cannot change that. An unknown directive can.
    {
      const naked = (file, attrs) => {
        const tag = `<p ${attrs}>x</p>`;
        return scanUiContent(file.endsWith(".vue") ? `<template><div>${tag}</div></template>` : tag, file, { tier: "floor" }).active.some((f) => f.ruleId === "dsaf/no-outline-none-naked");
      };
      const inert = {
        "a.astro": ['class:list={["prose outline-none", { on: a }]}', 'class="outline-none" set:html={a}', 'class="outline-none" data-a={b} aria-label={c}'],
        "a.svelte": ['class="outline-none" class:on={a}', 'class="outline-none" style:color={a}', 'class="outline-none" transition:fade'],
        "a.component.html": ['class="outline-none" [class.on]="a"', 'class="outline-none" [style.width.px]="a"', 'class="outline-none" [ngClass]="a" *ngIf="b"', 'class="outline-none" [attr.aria-label]="a"'],
        "a.vue": ['class="outline-none" :class="{ on: a }"', 'class="outline-none" v-bind:style="a" v-if="b"', 'class="outline-none" v-for="a in b" :key="a"'],
        "a.html": ['class="outline-none" id="a" x-show="b"', 'class="outline-none" x-bind:class="a"'],
      };
      const able = {
        "a.astro": ['class="outline-none" {...rest}', 'class="outline-none" tabindex={a}'],
        "a.svelte": ['class="outline-none" use:trap', 'class="outline-none" bind:this={el}', 'class="outline-none" {@attach trap}', 'class="outline-none" {...rest}'],
        "a.component.html": ['class="outline-none" [appFocus]="a"', 'class="outline-none" appFocus', 'class="outline-none" [attr.tabindex]="a"', 'class="outline-none" #el'],
        "a.vue": ['class="outline-none" v-focus', 'class="outline-none" v-bind="attrs"', 'class="outline-none" :tabindex="0"', 'class="outline-none" ref="el"'],
        "a.html": ['class="outline-none" x-init="$el.tabIndex = 0"', 'class="outline-none" contenteditable', 'class="outline-none" role="textbox"'],
      };
      for (const [table, expected] of [[inert, false], [able, true]]) {
        for (const [file, list] of Object.entries(table)) for (const attrs of list) assert.equal(naked(file, attrs), expected, `R14-checker-34 ${file}: ${attrs}`);
      }
    }
  });
  section("r14-checker-35", () => {
    // R14-checker-35: a custom `token` rule reports each token of a value that is not to be used, once.
    {
      const config = { path: join(tmpdir(), "dsaf.config.json"), customRules: [{ id: "custom/old", level: "warn", message: "m", token: { name: ["--old", "--old-*", "$old", "$old-*"] } }] };
      const names = (source, file) => {
        const res = scanUiContent(source, file, { tier: "all", config });
        return [...res.active.filter((f) => f.ruleId === "custom/old").map((f) => /`(.+?)`/.exec(f.message)[1])].join(" ");
      };
      try {
        assert.equal(names('<p style="color: var(--old); background: var(--old-2); margin: var(--old)">x</p>', "a.html"), "--old --old-2", "R14-checker-35 an attribute");
        assert.equal(names('const A = () => <p style={{ border: "var(--old) var(--old-2)", margin: 0 }}>x</p>;', "a.tsx"), "--old --old-2", "R14-checker-35 a style object");
      } finally {
        syncCustomRules(null);
      }
    }
  });
  section("r14-checker-36", () => {
    // R14-checker-36: many Lit templates in one file are scanned in time that grows with the file, and each finding, the line in a
    // message and the unused waivers keep their place.
    {
      const text = 'const a = 1;\nconst b = html`<b>x</b>`;\nconst c = html`\n  <p id="a">x</p>\n  <p id="a" class="p-[3px]">x</p>\n  <!-- dsaf-ignore dsaf/no-100vw -- the page is full width here -->\n  <i>x</i>`;\n';
      const { active } = scanUiContent(text, "a.ts", { tier: "all", profile: "strict", reportUnusedIgnores: true });
      assert.deepEqual(active.map((f) => `${f.line}:${f.column} ${f.ruleId}`).sort(), ["5:20 dsaf/tailwind-arbitrary", "5:6 dsaf/a11y-no-duplicate-id", "6:3 dsaf/unused-ignore"], "R14-checker-36 places");
      assert.match(active.find((f) => f.ruleId === "dsaf/a11y-no-duplicate-id").message, /at line 4\)/, "R14-checker-36 the line in a message");
      assert.match(active.find((f) => f.ruleId === "dsaf/unused-ignore").message, /on line 6\.\.7\)/, "R14-checker-36 an unused waiver");
      assertGrowth("Lit templates", (n) => {
        const source = "const a = html`<b class=\"p-2\">x</b>`;\n".repeat(n);
        return () => scanUiContent(source, "a.ts", { tier: "all" });
      }, 500, 4000);
    }
  });
  section("r14-checker-37", () => {
    // R14-checker-37: one expression knows where a template tag ends: `}}` before the `}` of a rule, `}}}` only after `{{{`,
    // and not in a string or in an object of the tag.
    {
      const tags = (text) => text.match(TEMPLATE_TAG_RE) ?? [];
      for (const [text, ...expected] of [
        ["a{ {{ if .A }}b:c{{ end }}}", "{{ if .A }}", "{{ end }}"],
        [".a{{{ if .A }}b:c{{ end }}}", "{{ if .A }}", "{{ end }}"],
        ["{{{ a }}}}", "{{{ a }}}"],
        ["{{ {'a': {'b': 1}} | f }}}", "{{ {'a': {'b': 1}} | f }}"],
        ["{{ a ? '}}' : \"{\" }}}", "{{ a ? '}}' : \"{\" }}"],
        ["{% if a == '%}' %}}", "{% if a == '%}' %}"],
        ["{{~ a ~}}}{%- b -%}}<%= c %>}<?= d ?>}", "{{~ a ~}}", "{%- b -%}", "<%= c %>", "<?= d ?>"],
        ["{{ don't }} {{ won't }}", "{{ don't }}", "{{ won't }}"],
        ["{{ a {{ b }}", "{{ b }}"],
      ]) {
        assert.deepEqual(tags(text), expected, `R14-checker-37 ${text}`);
      }
      const page = `<style>.a { width: {% if a == '%}"' %}; /* dsaf-ignore dsaf/hardcoded-color -- partner color, ticket ABC-123 */ color: #123456; background: #654321 } .b { color: #abcdef }</style>`;
      const { active, waived } = scanUiContent(page, "a.html", { tier: "all" });
      assert.deepEqual([waived, active].map((list) => list.filter((f) => f.ruleId === "dsaf/hardcoded-color").length), [1, 2], "R14-checker-37 what a waiver covers on a long line");
      assertGrowth("R14-checker-37 openers without an end", (n) => {
        const text = ["{{ {a: ", "{{ \" ' ", "{% '", "{{{ ", "{ '"].map((part) => part.repeat(n)).join("");
        return () => tags(text);
      }, 4000, 32000);
    }
  });
  section("r14-checker-38", () => {
    // R14-checker-38: a page with template conditions gives the style findings of the pages that it can give, no more and no
    // less: pages made at random, with the tags right at the braces, against each way through their conditions.
    {
      let seed = 7;
      const below = (n) => (seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff, (seed >> 8) % n);
      const pick = (list) => list[below(list.length)];
      const syntaxes = [
        [(c) => `{% if ${c} %}`, "{% else %}", "{% endif %}"],
        [(c) => `{{#if ${c}}}`, "{{else}}", "{{/if}}"],
        [(c) => `{{ if .${c} }}`, "{{ else }}", "{{ end }}"],
        [(c) => `<% if ${c} %>`, "<% else %>", "<% end %>"],
        [(c) => `<?php if ($${c}): ?>`, "<?php else: ?>", "<?php endif; ?>"],
      ];
      const parts = {
        decl: ["outline: none; ", "outline: 2px solid var(--f); ", "box-shadow: 0 0 0 2px var(--f); ", "width: 100vw; ", "transition: all .2s; ", "color: #123456; ", "color: var(--c); "],
        class: ["outline-none ", "focus-visible:ring-2 ", "focus-visible:outline-2 ", "transition-all ", "p-[3px] ", "w-[100vw] ", "p-2 "],
      };
      const branch = (make, depth) => ({ condition: pick(["a", "b", "c"]), yes: make(depth - 1), no: below(2) ? make(depth - 1) : null });
      const list = (kind) => (depth) => Array.from({ length: 1 + below(3) }, () => (depth > 0 && below(3) === 0 ? branch(list(kind), depth) : pick(parts[kind])));
      const rules = (depth) => Array.from({ length: 1 + below(3) }, () => (depth > 0 && below(3) === 0 ? [branch(rules, depth)] : [`\n${pick([".b", ".b:focus", ".b:focus-visible", ".c .b"])}{`, ...list("decl")(1), "}"])).flat();
      const blank = (text) => text.replace(/[^\n]/g, " ");
      const write = (nodes, [open, or, end], answers) =>
        nodes.map((node) => {
          if (typeof node === "string") return node;
          const own = (text) => (answers ? blank(text) : text);
          const side = (children, isTaken) => (answers && !isTaken ? blank(write(children, [open, or, end])) : write(children, [open, or, end], answers));
          const is = answers?.[node.condition];
          return own(open(node.condition)) + side(node.yes, is) + (node.no ? own(or) + side(node.no, !is) : "") + own(end);
        }).join("");
      const found = (text) => scanUiContent(text, "a.html", { tier: "all", dsCss: false }).active.filter((f) => !f.ruleId.includes("a11y")).map((f) => `${f.line}:${f.column} ${f.ruleId}`);
      for (let k = 0; k < 150; k++) {
        const syntax = pick(syntaxes);
        const [nodes, page] = [
          [rules(1), (text) => `<style>${text}</style><button class="b">x</button>`],
          [list("decl")(2), (text) => `<button style="${text}">x</button>`],
          [list("class")(2), (text) => `<button class="${text}">x</button>`],
        ][k % 3];
        const ways = Array.from({ length: 8 }, (_, bits) => found(page(write(nodes, syntax, { a: bits & 1, b: bits & 2, c: bits & 4 }))));
        const source = page(write(nodes, syntax));
        assert.deepEqual([...new Set(found(source))].sort(), [...new Set(ways.flat())].sort(), `R14-checker-38 ${source}`);
      }
    }
  });
  section("r14-checker-39", () => {
    // R14-checker-39: no rule sees two branches together: class lists, whole attributes, strings that a tag writes, and the
    // custom rules, whose messages hold text of the file.
    {
      const naked = (attrs) => scanUiContent(`<button ${attrs}>x</button>`, "a.html", { tier: "all" }).active.some((f) => f.ruleId === "dsaf/no-outline-none-naked");
      for (const [attrs, expected] of [
        ['class="{% if a %}outline-none{% else %}focus-visible:ring-2{% endif %}"', true],
        ['class="{% if a %}outline-none focus-visible:ring-2{% else %}p-2{% endif %}"', false],
        ['class="outline-none {% if a %}focus-visible:ring-2{% else %}focus-visible:ring-4{% endif %}"', false],
        ["class=\"{{ 'outline-none' if a else 'focus-visible:ring-2' }}\"", true],
        ['{% if a %}class="outline-none"{% else %}class="focus-visible:ring-2"{% endif %}', true],
        ['class="{% if a %}outline-none{% endif %} {% if a %}focus-visible:ring-2{% endif %}"', false],
        ['class="{% if a %}outline-none{% endif %} {% if not a %}focus-visible:ring-2{% endif %}"', true],
        ['style="outline: {% if a %}auto{% endif %}"', false],
      ]) {
        assert.equal(naked(attrs), expected, `R14-checker-39 ${attrs}`);
      }
      const ring = ".b:focus { {% if a %}box-shadow: 0 0 0 2px var(--r){% endif %} }\n{% if not a %}.b:focus-visible { box-shadow: 0 0 0 2px var(--r) }{% endif %}";
      assert.match(scanUiContent(`<style>${ring}</style>`, "a.html", { tier: "all" }).active.map((f) => f.ruleId).join(), /focus-outline-keyboard-only/, "R14-checker-39 a Reflex rule");
      const dir = mkdtempSync(join(tmpdir(), "dsaf-ways-"));
      try {
        const file = join(dir, "a.html");
        writeFileSync(file, `<style>
.a { margin-left: {% if c %}0{% else %}auto{% endif %}; }
.b { width: {% if c %}30px{% else %}50%{% endif %}; }
.c { margin-left: {{ 'auto' if c else '0' }}; }
.d { color: {% if c %}#123456{% else %}var(--x){% endif %}; }
.e { width: {% if c %}1px{% else %}2px{% endif %}; }
</style>`);
        const config = {
          path: join(dir, "dsaf.config.json"),
          customRules: [
            { id: "custom/margin", level: "warn", message: "m", declaration: { property: ["margin-left"], valueNot: ["0", "auto", "var(--*)"] } },
            { id: "custom/width", level: "warn", message: "w", declaration: { property: ["width"], value: ["*px"] } },
            { id: "custom/color", level: "warn", message: "c", declaration: { property: ["color"], requireToken: true } },
          ],
        };
        const { active } = checkFile(file, { tier: "all", config, stylesheetCustomRules: true });
        assert.deepEqual(active.filter((f) => f.ruleId.startsWith("custom/")).map((f) => `${f.line} ${/`(.+?)`/.exec(f.message)[1]}`), ["3 width: 30px", "5 color: #123456", "6 width: 1px", "6 width: 2px"], "R14-checker-39 custom rules");
      } finally {
        syncCustomRules(null);
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
  section("r14-checker-40", () => {
    // R14-checker-40: the names of a message are in the spelling of the block that the finding stands in.
    {
      const config = { path: join(tmpdir(), "dsaf.config.json"), customRules: [{ id: "custom/old", level: "warn", message: "m", token: { name: ["$old"] } }] };
      const dir = mkdtempSync(join(tmpdir(), "dsaf-names-"));
      try {
        const file = join(dir, "a.vue");
        writeFileSync(file, '<template><b>x</b></template>\n<style lang="less">\n@old: red;\n.a { color: @old; }\n</style>\n<style lang="scss">\n.b { color: $old; }\n</style>\n');
        const { active } = checkFile(file, { tier: "all", config, stylesheetCustomRules: true });
        assert.deepEqual(active.filter((f) => f.ruleId === "custom/old").map((f) => `${f.line} ${/`(.+?)`/.exec(f.message)[1]}`), ["4 @old", "7 $old"], "R14-checker-40");
      } finally {
        syncCustomRules(null);
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
  section("r14-checker-41", () => {
    // R14-checker-41: a waiver in a comment of a template engine is one, with the rules of a waiver in an HTML comment.
    {
      const waiver = "dsaf-ignore dsaf/tailwind-arbitrary -- the partner sent this exact size";
      const scan = (text) => {
        const { active, waived } = scanUiContent(text, "a.html", { tier: "all", reportUnusedIgnores: true });
        return [...waived.map((f) => `waived ${f.ruleId}`), ...active.filter((f) => /tailwind-arbitrary|ignore|waiver/.test(f.ruleId)).map((f) => f.ruleId)].join();
      };
      const forms = ["{# X #}", "{#- X -#}", "{% comment %}X{% endcomment %}", "{% # X %}", "{* X *}", "{{! X }}", "{{!-- X --}}", "{{~!-- X --~}}", "{{/* X */}}", "{{- /* X */ -}}", "{{-- X --}}", "<%# X %>", "<%-- X --%>", "<#-- X -->", "@* X *@", "<?php /* X */ ?>", "<?php // X ?>", "<% // X %>"];
      const pages = [(c) => `<main>\n${c}\n<p class="p-[3px]">x</p></main>`, (c) => `<main>\n<p class="p-[3px]">x</p> ${c}\n</main>`, (c) => `<main>\n${c}\n<b>x</b></main>`];
      for (const page of pages) {
        for (const text of [waiver, "dsaf-ignore", "dsaf-ignore dsaf/tailwind-arbitrary -- todo"]) {
          const expected = scan(page(`<!-- ${text} -->`));
          assert.match(expected, /waived|dsaf\//, "R14-checker-41 the control");
          for (const form of forms) assert.equal(scan(page(form.replace("X", text))), expected, `R14-checker-41 ${page(form.replace("X", text))}`);
        }
      }
      assert.equal(scan(`<!-- {# ${waiver} #} -->\n<p class="p-[3px]">x</p>`), "dsaf/tailwind-arbitrary", "R14-checker-41 commented out");
    }
  });

  if (finish() !== 0) return 1;
  console.log("DSAF_HOOK_SELF_TEST_PASSED (Floor/Reflex rules + waiver rejection + stdin hook + idempotent install + dense format)");
  return 0;
}
