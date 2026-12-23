/**
 * DSAF CI report helpers self-test suite (`node ci-report.mjs --self-test`).
 *
 * Loaded on demand by `runSelfTest()` in ci-report.mjs, so the many modules and normal runs that import ci-report.mjs never parse this file.
 * Module internals arrive through one explicit object built in ci-report.mjs; `CI_REPORT_MODULE_URL` is
 * ci-report.mjs's own `import.meta.url`, so every re-spawn or path resolved below still targets ci-report.mjs, not this file.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { MAX_FLOOR_WAIVER_DAYS, AGENT_CONFIG_DIRS, assertEnvPolicy, assertFlagsRespectLocks, isUnjudgedSkip, resolveUnanalysedMode, unanalysedGateFails, unanalysedWayOut, verdictLabel, agentConfigDirIn, collectWaiverCustomRules, errorExitCode, fileKindHeldByLock, findGitRoot, formatMdCodeSpan, readVendoredHead, programPath, ruleHeldByLock, ruleIsNewerThan, runSafeGit, splitConfigNotices, unknownConfigIdNotices, waiverEntryRejection } from "./ci-report.mjs";
import { loadConfig } from "./config.mjs";
import { canonPathSimple, decodeSourceBytes, trySymlink } from "./lib/fs-safe.mjs";
import { blankCssCustomPropDeclsPreservingLines, blankStyledTemplateCustomPropsPreservingLines, canStartJsTemplateLiteral, classifyOpenMarkupEnd, cleanStyleBlockTextPreservingLines, computeJsOuterStringSpans, computeMarkupJsOuterStringSpans, endsWithGenericTaggedTemplate, extractDangerouslySetInnerHtmlExprSpans, extractImportantStyleSurfacePreservingLines, extractRealStyleBlocks, extractStyledAttrsStyleValueSpans, extractTwArbitraryBracket, findAstroFrontmatterEnd, findBalancedDelimEndSimple, findCssInJsTemplateRanges, findHardcodedColorFunctions, findLineCommentStartOnLine, findScriptCloseRaw, findStyleCloseRaw, findStyleJsxSingleLineStringSpans, findSvelteStyleDirectives, findSvgBlockRanges, isCtrlParenAt, isNonCallHelperDecl, isTokenDefinitionHeader, isTokenizedColorFn, isTokenizedTwArbitraryColor, isValidJsObjKeyPos, isWsChar, maskCssQuotedStringsInTemplatePreservingLines, maskCssQuotedStringsPreservingLines, maskCssUrlsPreservingLines, maskedCharsStr, maskMarkupProsePreservingLines, maskProseAndDocStringsPreservingLines, maskRangePreservingLines, MAX_MARKUP_NEST_DEPTH, normalizeJsCssQuoteEscapesPreservingOffsets, normalizeJsCssQuoteEscapesWithMap, offsetToLineAndColumn, scanCommentsPreservingLines, scanMarkupContexts, skipJsRegexInExpr, skipJsxElementIfAllowed, stripCommentsPreservingLines, stripCssCommentsInTemplatePreservingLines, stripRawCssCommentsPreservingLines, stripTokenBlocksPreservingLines, stripTrailingTsCastEnd, transformStyleJsxCssSpansPreservingJs, unwrapStaticJsPropKey } from "./lib/source-lexer.mjs";
import { RULE_BASES, RULE_MATURITIES, RULE_METADATA } from "./rule-metadata.mjs";
import { DSAF_VERSION } from "./version.mjs";
import { createSections } from "./sections-selftest.mjs";
import { assertGrowth, budgetMs } from "./timing-budget-selftest.mjs";

export function runSelfTest({
  CI_REPORT_MODULE_URL,
  applyCentralWaivers,
  applyGateProfile,
  applyVendoredDemotion,
  applyFileKindDemotion,
  fileKindOf,
  dropOgTemplateStyleFindings,
  detectVendoredFiles,
  detectVendoredMarker,
  formatVendoredSummary,
  markVendoredInDiff,
  vendoredHeldByLock,
  vendoredFilesSection,
  applyIgnores,
  assertCatalogFloor,
  assertFailOn,
  assertGateProfile,
  assertPathWithinRoot,
  assertWritableOutputDir,
  assertWritableOutputFile,
  CI_REPORT_VERSION,
  cliErrorEnvelope,
  computeCiVerdict,
  denseOneLine,
  escMdInline,
  escMdProseCell,
  exitAfterStdoutFlush,
  formatDenseOutput,
  formatGithubAnnotations,
  formatGithubStepSummary,
  formatSarif,
  isBoilerplateReason,
  isDirectCliEntry,
  loadWaivers,
  parseInlineIgnores,
  parseRuleSet,
  parseWaivers,
  portableTargetPath,
  RULE_CATALOG,
  ruleGatesInProfile,
  waiverSnippetHash,
  waiverToday,
  writeValidatedOutputFile,
}) {
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-cireport-test-"));
  process.once("exit", () => rmSync(scratch, { recursive: true, force: true }));
  // Sections: every one runs even after a failure, and `--filter <id>` runs a part (sections-selftest.mjs).
  const { section, finish } = createSections();
  section("core", () => {
    const sampleCss = [
      "/* dsaf-ignore dsaf/no-transition-all -- cannot waive floor rule */",
      ".a { transition: all 200ms; }",
      "/* dsaf-ignore dsaf/hardcoded-color -- ok */",
      ".b { color: #ff00aa; }",
      ".c { color: #123456; } /* dsaf-ignore dsaf/hardcoded-color -- brand gradient SVG fallback canvas */",
      "/* dsaf-ignore dsaf/important-override -- stale waiver after cleanup */",
      ".d { color: var(--brand); }",
    ].join("\n");

    const rawFindings = [
      { file: "src/app.css", line: 2, ruleId: "dsaf/no-transition-all", tier: "floor", severity: "error", message: "transition: all banned" },
      { file: "src/app.css", line: 4, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "Hardcoded #ff00aa" },
      { file: "src/app.css", line: 5, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "Hardcoded #123456" },
    ];

    const res = applyIgnores(rawFindings, sampleCss, "src/app.css", { reportUnusedIgnores: true });
    assert.ok(res.active.some((x) => x.ruleId === "dsaf/no-transition-all"), "Floor finding must remain active");
    assert.ok(res.active.some((x) => x.ruleId === "dsaf/floor-waiver-rejected"), "Floor waiver must be rejected");
    assert.ok(res.active.some((x) => x.ruleId === "dsaf/hardcoded-color" && x.line === 4), "Weak reason reflex must stay active");
    assert.ok(res.active.some((x) => x.ruleId === "dsaf/waiver-reason-weak"), "Weak reason must emit warning");
    assert.equal(res.waived.length, 1, "Only concrete reflex waiver on line 5 should be waived");
    assert.equal(res.waived[0].line, 5);
    assert.ok(res.active.some((x) => x.ruleId === "dsaf/unused-ignore" && x.line === 6), "Stale waiver must be flagged");

    const sarif = formatSarif(res.active, { toolVersion: CI_REPORT_VERSION });
    assert.equal(sarif.version, "2.1.0");
    assert.equal(sarif.runs[0].tool.driver.name, "DSAF");
    assert.ok(sarif.runs[0].results.length >= 5);

    {
      // A file name, rule id or message from the repository never starts a log line of its own or carries a terminal sequence.
      const evil = "a" + String.fromCharCode(10) + "::warning::x" + String.fromCharCode(27) + "[2J" + String.fromCharCode(0x9b) + ".css";
      const evilF = [{ ruleId: "dsaf/no-transition-all", tier: "reflex", file: evil, line: 1, message: "m" + String.fromCharCode(7) }];
      for (const out of [formatDenseOutput(evilF), formatDenseOutput({ ciFindings: { active: [], waived: evilF, unusedIgnores: evilF } }), formatGithubAnnotations(evilF)]) {
        assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(out) && !/^::warning::x/m.test(out), `control characters escaped in log output: ${JSON.stringify(out)}`);
      }
      assert.match(formatDenseOutput(evilF), /a\\x0a::warning::x\\x1b\[2J\\x9b\.css:1/);
      assert.equal(formatDenseOutput([{ ruleId: "dsaf/no-transition-all", tier: "reflex", file: "a.css", line: 1, message: "tab\there" }]).includes("tab\there"), true, "clean text is unchanged");
      const wRoot = mkdtempSync(join(tmpdir(), "dsaf-waiver-esc-"));
      try {
        mkdirSync(join(wRoot, ".dsaf"));
        const ctl = /[\u0000-\u001f\u007f-\u009f]/;
        writeFileSync(join(wRoot, ".dsaf", "waivers.json"), "x" + String.fromCharCode(10) + "::error::W");
        assert.throws(() => loadWaivers(wRoot), (err) => /cannot be read as JSON/.test(err.message) && !ctl.test(err.message));
        writeFileSync(join(wRoot, ".dsaf", "waivers.json"), JSON.stringify({ waivers: [{ rule: "zz" + String.fromCharCode(10) + "::error::W" + String.fromCharCode(27), files: "x", reason: "legacy screens are replaced soon", owner: "o" }] }));
        assert.throws(() => loadWaivers(wRoot), (err) => /unknown rule id/.test(err.message) && !ctl.test(err.message));
      } finally {
        rmSync(wRoot, { recursive: true, force: true });
      }
    }
    const gh = formatGithubAnnotations(res.active);
    assert.match(gh, /^::error file=src\/app\.css,line=2,title=dsaf\/no-transition-all::/m);
    assert.match(gh, /^::warning file=src\/app\.css,line=6,title=dsaf\/unused-ignore::/m);

    const outSarif = join(scratch, "out.sarif");
    writeFileSync(outSarif, JSON.stringify(sarif, null, 2), "utf8");
  });

  section("git-program", () => {
    // R14-gate-29: Windows looks for `git` in the current directory (the audited repository) first; an absolute path does not.
    const seen = [];
    const exists = (p) => (seen.push(p), p === "C:\\Git\\cmd\\git.exe");
    const env = { Path: '; .;tools;\\evil;C:evil;"C:\\Program Files\\x";C:\\Git\\cmd;D:\\later' };
    assert.equal(programPath("git", { platform: "win32", env, exists }), "C:\\Git\\cmd\\git.exe", "R14-gate-29");
    assert.deepEqual(seen, ["C:\\Program Files\\x\\git.exe", "C:\\Git\\cmd\\git.exe"], "R14-gate-29: empty and relative PATH entries are skipped");
    assert.equal(programPath("git", { platform: "win32", env: { PATH: "." }, exists: () => true }), null, "R14-gate-29: no git, not the one in the current directory");
    assert.equal(programPath("git", { platform: "linux" }), "git");
  });

  section("r1", () => {
    // Round 1 regressions: url(//cdn), // matches /*, descendant dark theme selectors, JSX {/* dsaf-ignore */}, SARIF encoding
    const urlCss = ".hero { background: url(//cdn.example.com/bg.png); transition: all 200ms; }";
    assert.match(stripCommentsPreservingLines(urlCss), /url\(\/\/cdn\.example\.com/);
    const trickyComments = "// matches /*\n.bad { transition: all 200ms; }\n// end */\n";
    assert.match(stripCommentsPreservingLines(trickyComments), /transition: all 200ms/);
    const themeDesc = `[data-theme="dark"] .card { color: #ff00aa !important; }\n.widget {\n  --x: :root;\n  &:hover { color: #123456 !important; }\n}\n`;
    const strippedTheme = stripTokenBlocksPreservingLines(themeDesc);
    assert.match(strippedTheme, /color: #ff00aa/);
    assert.match(strippedTheme, /color: #123456/);
    const jsxWaiver = [
      "{/* dsaf-ignore dsaf/hardcoded-color -- brand gradient fallback for canvas */}",
      '<div style={{ color: "#ff00aa" }} />',
    ].join("\n");
    const jsxRes = applyIgnores(
      [{ file: "App.tsx", line: 2, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "hex" }],
      jsxWaiver,
      "App.tsx",
      { reportUnusedIgnores: true }
    );
    assert.equal(jsxRes.waived.length, 1, "Standalone JSX comment must waive next line");
    assert.equal(jsxRes.unusedIgnores.length, 0);
    const encSarif = formatSarif([{ file: "app/users/[id]/my page.tsx", ruleId: "custom/x", severity: "info", message: "test", line: 3 }]);
    assert.equal(encSarif.runs[0].results[0].level, "note");
    assert.equal(encSarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, "app/users/%5Bid%5D/my%20page.tsx");
  });

  section("r2", () => {
    // Round 2 regressions: GitHub path decoding/severity, quoted CSS braces, bare body/html, JSX apostrophe + regex backtick, leading inline waiver
    const encGh = formatGithubAnnotations([
      { file: "app/users/[id]/my page.tsx", line: 3, ruleId: "custom/x", tier: "reflex", severity: "INFO", message: "ok" },
    ]);
    assert.match(encGh, /^::notice file=app\/users\/\[id\]\/my page\.tsx,line=3,/);
    const quotedBraceCss = ':root { --open: "{"; }\nbody { color: #ff00aa !important; padding: 13px; }\n';
    const strippedBrace = stripTokenBlocksPreservingLines(quotedBraceCss);
    assert.match(strippedBrace, /color: #ff00aa/, "Quoted '{' in :root and bare body {} must not mask component rules");
    const apostropheAndRegex = '<p>Don\'t panic</p>\n{/* <button className="transition-all" /> */}\nconst re = /`/;\n// <button className="transition-all" />\n';
    assert.doesNotMatch(stripCommentsPreservingLines(apostropheAndRegex), /transition-all/);
    const leadInline = [
      "/* dsaf-ignore dsaf/hardcoded-color -- brand gradient fallback for legacy canvas */ .a { color: #111111; }",
      ".b { color: #222222; }",
    ].join("\n");
    const leadRes = applyIgnores(
      [
        { file: "a.css", line: 1, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "hex1" },
        { file: "a.css", line: 2, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "hex2" },
      ],
      leadInline,
      "a.css"
    );
    assert.equal(leadRes.waived.length, 1, "Leading inline waiver must waive only line 1");
    assert.equal(leadRes.active.length, 1, "Line 2 must remain active");
  });

  section("r3", () => {
    // Round 3 regressions: JSX /> regex guard, keyword/arrow regex literal, scoped html/body token selector, mismatched comment closer
    const jsxCloseAndArrow = [
      '<input {...props} /> {/* <button className="transition-all" /> */}',
      'const f = () => /`/;\n// <div className="transition-all" />',
      'return /`/;\n/* <div className="transition-all" /> */',
    ].join("\n");
    assert.doesNotMatch(
      stripCommentsPreservingLines(jsxCloseAndArrow),
      /transition-all/,
      "JSX self-closing /> and arrow/return regex literals must strip trailing comments cleanly"
    );
    const nonTokenHtmlBody = [
      'html[dir="rtl"] { color: #ff00aa !important; padding: 13px; }',
      'body[data-page="checkout"] { color: #112233 !important; }',
    ].join("\n");
    const nonTokRes = stripTokenBlocksPreservingLines(nonTokenHtmlBody);
    assert.match(nonTokRes, /#ff00aa/, "html[dir=rtl] must not be treated as a token block");
    assert.match(nonTokRes, /#112233/, "body[data-page=checkout] must not be treated as a token block");
    const r3Ignores = parseInlineIgnores("/* dsaf-ignore dsaf/hardcoded-color -- maps A --> B in legacy chart */\n.a { color: #111; }");
    assert.equal(r3Ignores.length, 1);
    assert.equal(r3Ignores[0].reason, "maps A --> B in legacy chart");
    assert.equal(r3Ignores[0].isInline, false);
    assert.equal(r3Ignores[0].targetLine, 2);
  });

  section("r4", () => {
    // Round 4 regressions: @theme static, template ${ // comment }, JSX / {page} {/* */}, count++ / total, stacked & double inline ignores
    const r4Theme = "@theme static {\n  --shadow-card: 0 2px 8px rgba(0, 0, 0, 0.12);\n  --color-brand: #1d4ed8;\n}\n.btn { color: #ff00aa; }\n";
    const r4ThemeStripped = stripTokenBlocksPreservingLines(r4Theme);
    assert.doesNotMatch(r4ThemeStripped, /#1d4ed8/, "@theme static tokens must be stripped");
    assert.match(r4ThemeStripped, /#ff00aa/, "Rules after @theme static must remain");

    const r4Comments = [
      'const cls = `card ${\n  // transition-all w-[100vw]\n  active ? "on" : "off"\n}`;',
      '<div>{section} / {page} {/* <button className="transition-all" /> */}</div>',
      '<p>Route: /home {/* <button className="transition-all" /> */}</p>',
      'const pct = count++ / total; // transition-all',
    ].join("\n");
    assert.doesNotMatch(stripCommentsPreservingLines(r4Comments), /transition-all/, "Template expr, JSX slash before comment, and postfix ++ division must strip comments cleanly");

    const stackedSrc = [
      "/* dsaf-ignore dsaf/hardcoded-color -- brand gradient fallback */",
      "/* dsaf-ignore dsaf/important-override -- host theme cascade override */",
      ".legacy { color: #ff00aa !important; }",
      ".two { color: #123456 !important; } /* dsaf-ignore dsaf/hardcoded-color -- brand fallback tint */ /* dsaf-ignore dsaf/important-override -- host cascade override */",
    ].join("\n");
    const stackedRes = applyIgnores(
      [
        { file: "s.css", line: 3, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "hex" },
        { file: "s.css", line: 3, ruleId: "dsaf/important-override", tier: "reflex", severity: "warning", message: "imp" },
        { file: "s.css", line: 4, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "hex2" },
        { file: "s.css", line: 4, ruleId: "dsaf/important-override", tier: "reflex", severity: "warning", message: "imp2" },
      ],
      stackedSrc,
      "s.css",
      { reportUnusedIgnores: true }
    );
    assert.equal(stackedRes.active.length, 0, "Stacked and same-line multi-rule Reflex waivers must waive all 4 findings");
    assert.equal(stackedRes.waived.length, 4);
    assert.equal(stackedRes.unusedIgnores.length, 0);
  });

  section("r5", () => {
    // Round 5 regressions: HTML comment after /home, if (...) /`/ regex, plural possessive Users', comment alongside standalone dsaf-ignore
    const r5Lex = [
      '<p>Route: /home <!-- <div class="transition-all"></div> --></p>',
      'if (ok) /`/.test(str);\n// <button className="transition-all" />\n/* <div className="transition-all" /> */',
      '<p>Users\' settings</p> {/* <button className="transition-all" /> */}',
    ].join("\n");
    assert.doesNotMatch(
      stripCommentsPreservingLines(r5Lex),
      /transition-all/,
      "HTML <!-- after /path, control-paren regex literal, and plural possessive Users' must still strip comments cleanly"
    );
    const r5MixedStandalone = [
      "/* dsaf-ignore dsaf/hardcoded-color -- brand gradient fallback for canvas */ /* legacy */",
      ".a { color: #ff00aa; }",
    ].join("\n");
    const r5MixedRes = applyIgnores(
      [{ file: "m.css", line: 2, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "hex" }],
      r5MixedStandalone,
      "m.css",
      { reportUnusedIgnores: true }
    );
    assert.equal(r5MixedRes.waived.length, 1, "Standalone dsaf-ignore sharing line with regular comment must still waive next line");
    assert.equal(r5MixedRes.unusedIgnores.length, 0);
  });

  section("r6", () => {
    // Round 6 regressions: JSX division before <Link to={`/x`}> and <a href="/docs">, evaluatedRules filtering
    const r6Jsx = [
      'export const R6 = ({ a }: { a: number }) => <div>{a} / <Link to={`/x`}>X</Link> {/* <div className="transition-all" /> */}</div>;',
      'export const R6b = ({ a }: { a: number }) => <div>{a} / <a href="/docs">D</a></div>; /* <div className="transition-all" /> */',
      'export const R6c = (s: string) => /foo\\/bar/gi.test(s) && /a/v.test(s);',
    ].join("\n");
    const r6Stripped = stripCommentsPreservingLines(r6Jsx);
    assert.doesNotMatch(r6Stripped, /transition-all/, "JSX division before <Link>/<a> must not trap comment stripping in fake regex");
    assert.match(r6Stripped, /\/foo\\\/bar\/gi\.test\(s\)/, "Valid regex literal with flags must be preserved");
    assert.match(r6Stripped, /\/a\/v\.test\(s\)/, "Valid v-flag regex literal must be preserved");

    const evalFilterSrc = [
      "/* dsaf-ignore dsaf/off-grid-spacing -- intentional 1px optical align */",
      "/* dsaf-ignore dsaf/no-typo-rule -- bogus rule name must still warn */",
      ".ok { margin: 13px; }",
    ].join("\n");
    const evalFloorRes = applyIgnores([], evalFilterSrc, "e.css", {
      reportUnusedIgnores: true,
      evaluatedRules: ["dsaf/no-transition-all", "dsaf/no-outline-none-naked"],
    });
    assert.equal(evalFloorRes.unusedIgnores.length, 1, "Only unknown/typo rules must flag unused-ignore when Reflex rules are excluded via evaluatedRules");
    assert.equal(evalFloorRes.unusedIgnores[0].targetRuleId, "dsaf/no-typo-rule");
  });

  section("r7", () => {
    // Round 7 regressions: multiline quoted attributes, <!-- regex literals, // after non-whitespace, nested-paren custom prop blanker
    const r7Comments = [
      '<button className="\n px-4\n /* dsaf-ignore dsaf/off-grid-spacing -- should stay in attr? */\n">ok</button>',
      '<div className="a\n /* comment */" /> /* <div className="transition-all" /> */',
      "const hasHtmlOpen = /^<!--/.test(s) && /<!--.*?-->/g.test(s);\n// <div className=\"transition-all\" />",
      "if (ok)// <div className=\"transition-all\" />",
      "const arr = [a[0]// <div className=\"transition-all\" />",
      "const proto = <script src=//cdn.example.com/app.js></script>;",
    ].join("\n");
    const r7Stripped = stripCommentsPreservingLines(r7Comments);
    assert.doesNotMatch(r7Stripped, /transition-all/, "Comments after multiline attrs, <!-- regex literals, and )/] delimiters must be stripped");
    assert.match(r7Stripped, /\/\^<!--\/\.test\(s\)/, "Regex /^<!--/ must not abort comment stripping");
    assert.match(r7Stripped, /cdn\.example\.com\/app\.js/, "Unquoted HTML protocol-relative URL after = must be preserved");

    const r7CssProps = [
      '.card {',
      '  --shadow: 0 2px 8px color-mix(in srgb, #123456 50%, var(--a, rgb(1, 2, 3))) !important;',
      '  content: "--keep-quote: #00ffaa;"; color: #ff00aa;',
      '}',
    ].join("\n");
    const r7Blanked = blankCssCustomPropDeclsPreservingLines(r7CssProps);
    assert.doesNotMatch(r7Blanked, /#123456/, "Nested-paren custom prop declaration must be blanked completely");
    assert.doesNotMatch(r7Blanked, /!important/, "!important inside custom prop must be blanked");
    assert.match(r7Blanked, /#ff00aa/, "Declaration after quoted --var: string must remain intact");
  });

  section("r8", () => {
    // Round 8 regressions: JS new URL(/* c */), multiline CSS url(//...), JSX division before <a href="/img">,
    // JSX/Vue !important boolean vs string, SCSS #{} custom prop blanking, nested token rule & .card, fake ignores in strings
    const r8UrlsAndJsx = [
      'const u = new URL(href, /* <div className="transition-all" /> */ origin);',
      'const bg = "url(\\n  //cdn.example.com/hero.png\\n)";',
      '.hero { background: url(\n  //cdn.example.com/hero.png\n); }',
      'export const HeroLink = ({ a }: { a: number }) => <div>{a} / <a href="/img/hero.png">Hero</a> {/* <div className="transition-all" /> */}</div>;',
      'export const TopLink = ({ a }: { a: number }) => <div>{a} / <a href="/#top">Top</a></div>; // <div className="transition-all" />\n',
    ].join("\n");
    const r8StrippedUrls = stripCommentsPreservingLines(r8UrlsAndJsx);
    assert.doesNotMatch(r8StrippedUrls, /transition-all/, "JS new URL comment and JSX <a href=\"/img\"> trailing comments must be stripped");
    assert.match(r8StrippedUrls, /\/\/cdn\.example\.com\/hero\.png/, "Multiline CSS url(//...) must stay intact");

    const r8Imp = [
      '<div style={{ opacity: !important ? 0.5 : 1 }} />',
      '<div :style="{ display: !important ? \'none\' : \'block\' }" />',
      '<div style={{ color: "red !important" }} />',
      '<div :style="{ color: \'blue !important\' }" />',
    ].join("\n");
    const r8ImpSurf = extractImportantStyleSurfacePreservingLines(r8Imp, false);
    const r8ImpMatches = r8ImpSurf.match(/!important\b/g) || [];
    assert.equal(r8ImpMatches.length, 2, "Only string-literal !important in JSX/Vue style must extract, never JS !important booleans");

    const r8ScssVar = ".card { --accent: #{$fallback} #ff00aa; }\n.ok { color: var(--accent); }\n";
    assert.doesNotMatch(blankCssCustomPropDeclsPreservingLines(r8ScssVar), /#ff00aa/, "SCSS #{} inside custom property must blank through trailing hex");

    const r8NestedDark = '[data-theme="dark"] { --bg: #0f172a; & .card { color: #ff00aa !important; } @media (min-width: 768px) { --bg: #111827; } }\n';
    const r8NestedRes = stripTokenBlocksPreservingLines(r8NestedDark);
    assert.doesNotMatch(r8NestedRes, /#0f172a|#111827/, "Top and @media token vars in [data-theme=dark] must be masked");
    assert.match(r8NestedRes, /#ff00aa !important/, "Nested & .card rule inside [data-theme=dark] must remain visible");

    const r8FakeIgnores = [
      'const s = "/* dsaf-ignore dsaf/off-grid-spacing -- fake string */";',
      'const tpl = `// dsaf-ignore dsaf/off-grid-spacing -- fake template`;',
      '<button title="line1\n/* dsaf-ignore dsaf/off-grid-spacing -- fake attr */\n" />',
      '/* outer comment\n// dsaf-ignore dsaf/off-grid-spacing -- nested comment\n*/',
    ].join("\n");
    assert.equal(parseInlineIgnores(r8FakeIgnores).length, 0, "Fake dsaf-ignore tokens in strings, templates, attrs, and nested comments must be ignored");
  });

  section("r9", () => {
    // Round 9 regressions (R9-A2-01, R9-A2-02, R9-A2-06): base64 data: URLs with ';', JSX {/path} & `/path` attrs,
    // enclosed HTML comments between slashes, /`</g regex, data-style exclusions, Svelte style={!important}, JSX conditional style={cond ? ...}
    const r9DataUriCss = ".icon { background: url(data:image/png;base64,iVBORw0//AA); transition: all 200ms; }\n";
    const r9DataUriClean = stripCommentsPreservingLines(r9DataUriCss);
    assert.match(r9DataUriClean, /transition: all 200ms;/, "CSS data URI containing ';' and '//' must not truncate trailing declarations");

    const r9LexerCases = [
      'export const C1 = ({ a }: { a: number }) => <div>{a} / <Link to={`/ui/dashboard`}>D</Link> {/* <div className="transition-all" /> */}</div>;\n// <div className="transition-all" />',
      'export const C2 = ({ a }: { a: number }) => <div>{a} / <Link to={"/ui/dashboard"}>D</Link> {/* <div className="transition-all" /> */}</div>;',
      '<p>Price: / <!-- <video autoplay> --> / mo</p>',
      'const re = /`</g;\n// <div className="transition-all" />',
    ].join("\n");
    const r9LexerClean = stripCommentsPreservingLines(r9LexerCases);
    assert.doesNotMatch(r9LexerClean, /transition-all|<video autoplay>/, "Comments after JSX {/path}, `/path`, enclosed HTML comments, and /`</g regex must all strip cleanly");

    const r9StyleCases = [
      '<div data-style="padding: 13px; color: red !important">Meta</div>',
      `<div style="color: {!important ? 'red' : 'blue'}">SvelteBool</div>`,
      `<div style="color: {cond ? 'red !important' : 'blue'}">SvelteReal</div>`,
      `<div style={cond ? { color: "red !important", opacity: !important ? 0.5 : 1 } : undefined} />`,
    ].join("\n");
    const r9ImpSurf = extractImportantStyleSurfacePreservingLines(r9StyleCases, false);
    assert.equal((r9ImpSurf.match(/!important\b/g) || []).length, 2, "Must ignore data-style and Svelte/JSX !important booleans while flagging real !important strings");
  });

  section("r10", () => {
    // Round 10 regressions (R10-A2-01, R10-A2-02): CSS url(//...) with commas, multiline url(\n data:...//...\n),
    // JSX arrow & expression URL props, /<!--.*?-->/` backtick regex, prose <!-- comment --> between slashes
    const r10UrlsCss = [
      ".hero { background: url(//res.cloudinary.com/demo/image/upload/w_800,f_auto/sample.jpg); transition: all 200ms; }",
      ".icon { background: url(\n  data:image/png;base64,iVBORw0//AA\n); transition: all 200ms; }",
    ].join("\n");
    const r10UrlsClean = stripCommentsPreservingLines(r10UrlsCss);
    assert.equal((r10UrlsClean.match(/transition: all 200ms;/g) || []).length, 2, "Comma and multiline data: URLs must preserve trailing declarations");

    const r10LexerCases = [
      'export const Nav = ({ a }: { a: number }) => <div>{a} / <Link onClick={() => go()} to="/ui/dashboard">Home</Link> {/* <div className="transition-all" /> */}</div>;',
      'export const Nav2 = ({ a }: { a: number }) => <div>{a} / <Link to={base + "/ui/dashboard"}>Home</Link> {/* <div className="transition-all" /> */}</div>;',
      'const re = /<!--.*?-->`/;\n// <div className="transition-all" />',
      '<p>Price: /foo <!-- transition-all --> bar/ mo</p>',
      '<div>Path: /a <!-- w-[100vw] --> b/ </div>',
    ].join("\n");
    const r10LexerClean = stripCommentsPreservingLines(r10LexerCases);
    assert.doesNotMatch(r10LexerClean, /transition-all|w-\[100vw\]/, "JSX arrow/expr URL props, <!-- regex before backtick, and prose HTML comments between slashes must strip cleanly");
  });

  section("r11", () => {
    // Round 11 regressions (R11-A2-01, R11-A2-09, R11-A2-19, R11-A2-20):
    assert.match(
      stripCommentsPreservingLines(".hero { @apply bg-[url(//cdn.example.com/a.png)] transition-all; }"),
      /transition-all/,
      "Tailwind arbitrary url(//...) must preserve subsequent utilities"
    );
    assert.match(
      stripCommentsPreservingLines(".hero { @apply bg-[url(data:image/png;base64,abc//def)] transition-all; }"),
      /transition-all/,
      "Tailwind arbitrary data: url with // must preserve subsequent utilities"
    );
    assert.doesNotMatch(
      stripCommentsPreservingLines("switch (x) { case 1:// <div className='transition-all' />\n break; }"),
      /transition-all/,
      "Switch case comment after 1: must be stripped"
    );
    assert.doesNotMatch(
      stripCommentsPreservingLines("const y = ok ? a :// <div className='transition-all' />\n b;"),
      /transition-all/,
      "Ternary comment after : must be stripped"
    );
    const impStyled = extractImportantStyleSurfacePreservingLines(
      [
        "const Box = styled.div<{ active: boolean }>`color: ${({ active }) => (active ? 'red !important' : 'blue')};`;",
        "const Btn = styled.button<{ onClick?: () => void }>\n`color: red !important;`;",
        '<div style:color="blue !important">Hi</div>',
      ].join("\n"),
      false
    );
    assert.equal((impStyled.match(/!important/g) || []).length, 3, "Generics with =>, `${...}` string literals, and Svelte style: directives must extract !important");
    const scssMasked = stripTokenBlocksPreservingLines(":root {\n  --bg: #fff;\n  @media (min-width: #{$bp}) {\n    --fg: #112233;\n  }\n}\n.btn { color: #ff00aa; }");
    assert.doesNotMatch(scssMasked, /#112233/, "SCSS #{$bp} interpolation inside :root @media must keep token custom prop masked");
    assert.match(scssMasked, /#ff00aa/, "Rules after :root @media #{$bp} must remain unmasked");
  });

  section("r12", () => {
    // Round 12 regressions (R12-A2-11, R12-A2-12, R12-A2-13, R12-A2-22):
    const r12Lex = stripCommentsPreservingLines(
      [
        'export const Rate = ({ a, b }: any) => <div>{a} / {b || "1 / 2"} {/* <button className="transition-all" /> */}</div>;',
        'export const X = ({ cur, max }: any) => <div>{cur} / {format("a / b")} {/* <div className="transition-all" /> */}</div>;',
        `<p>The '90s era</p> <!-- <div class="transition-all"></div> -->`,
        `<p>Era = '90s</p>\n<!-- <div class="transition-all"></div> -->`,
        `.btn {\n  color://#ff00aa\n  color://transition: all 200ms;\n  color: red;\n}`,
      ].join("\n")
    );
    assert.doesNotMatch(r12Lex, /transition-all|transition:\s*all|#ff00aa/, "JSX / + string literals, '90s contractions, and spaceless ://# comments must strip cleanly");
    const r12UrlCss = stripCommentsPreservingLines(
      ".hero { background: url(//fonts.googleapis.com/css2?family=Inter:wght@400;700); transition: all 200ms; }"
    );
    assert.match(r12UrlCss, /transition: all 200ms;/, "Semicolon inside unquoted protocol-relative url(...) must preserve trailing declarations");

    const r12Imp = extractImportantStyleSurfacePreservingLines(
      [
        'const Input = styled.input.attrs({ type: "text" })`color: red !important;`;',
        'const Btn = styled(Button).withConfig({ shouldForwardProp: () => true })`color: blue !important;`;',
        "const Global = createGlobalStyle`body { color: green !important; }`;",
        'const objCss = css({ color: "red !important" });',
        'const StyledObj = styled.div({ color: "red !important" });',
      ].join("\n"),
      false
    );
    assert.equal((r12Imp.match(/!important/g) || []).length, 5, "attrs/withConfig, createGlobalStyle, and object-syntax css/styled must extract !important");
    const r12BlankEsc = blankCssCustomPropDeclsPreservingLines(
      ".before\\:content-\\[\\'\\*\\'\\] { --a: #fff; color: #ff00aa; }"
    );
    assert.match(r12BlankEsc, /#ff00aa/, "Escaped quotes in CSS selectors must not hide declarations in blankCssCustomPropDeclsPreservingLines");
  });

  section("r13", () => {
    // Round 13 regressions (R13-A2-07, R13-A2-08, R13-A2-09, R13-A2-19):
    const r13Lex = stripCommentsPreservingLines(
      [
        `<button disabled={count > 0} title="a > b" className="\n  px-4\n">Go</button> {/* <div className="transition-all" /> */}`,
        `.alpha-css { color: hsl(0 0% 100% / 0.5); content: "a / b"; /* transition: all 200ms; */ }`,
        `.calc-css { width: calc(100% / 2); content: "a / b"; /* transition: all 200ms; */ }`,
        `const msg = '90s rock!'; // <div className="transition-all" />`,
        `.scss-url-like {\n  min-width://transition: all 200ms;\n  color: red;\n}`,
      ].join("\n")
    );
    assert.doesNotMatch(r13Lex, /transition-all|transition:\s*all/, "JSX > inside expr/attr, CSS % alpha + string slash, JS '90s strings, and compound SCSS :// comments must strip cleanly");
    const r13WaiverSrc = `const err = 'cause it broke!'; /* dsaf-ignore dsaf/hardcoded-color -- brand gradient fallback */\n.a { color: #111111; }\n`;
    const r13WaiverRes = applyIgnores(
      [{ file: "r13.tsx", line: 1, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "hex" }],
      r13WaiverSrc,
      "r13.tsx",
      { reportUnusedIgnores: true }
    );
    assert.equal(r13WaiverRes.waived.length, 1, "Single-quoted 'cause...' JS string before inline waiver must preserve dsaf-ignore");
    assert.equal(r13WaiverRes.unusedIgnores.length, 0);
  });

  section("r14", () => {
    // Round 14 regression (R14-A2-01): CSS backslash-escaped quotes/backticks must not open JS/CSS string state
    const r14EscSel = stripCommentsPreservingLines(
      [
        ".before\\:content-\\[\\'\\*\\'\\] { /* transition: all 200ms; */ color: var(--fg); }",
        ".before\\:content-\\[\\`\\*\\`\\] { color: var(--fg); }",
        ".card { /* transition: all 200ms; */ color: var(--fg); }",
      ].join("\n")
    );
    assert.doesNotMatch(r14EscSel, /transition:\s*all/, "Comments inside/after escaped-quote and escaped-backtick selectors must be stripped");
    const r14EscWaiverSrc = ".before\\:content-\\[\\'\\*\\'\\] { color: #ff00aa; } /* dsaf-ignore dsaf/hardcoded-color -- brand asterisk fallback */\n";
    const r14EscWaiverRes = applyIgnores(
      [{ file: "r14.css", line: 1, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "hex" }],
      r14EscWaiverSrc,
      "r14.css",
      { reportUnusedIgnores: true }
    );
    assert.equal(r14EscWaiverRes.waived.length, 1, "Escaped single quotes in selector must not drop trailing inline dsaf-ignore");
    assert.equal(r14EscWaiverRes.unusedIgnores.length, 0);
  });

  section("r15", () => {
    // Round 15 regressions (R15-A2-01, R15-A2-02, R15-A2-03, R15-A2-09):
    const r15Imp = extractImportantStyleSurfacePreservingLines(
      [
        'const StyledBtn = styled(Button, { shouldForwardProp: (p) => p !== "active" })`color: red !important;`;',
        'const StyledObj = styled(Button, { shouldForwardProp: (p) => p !== "active" })({ color: "red !important" });',
      ].join("\n"),
      false
    );
    assert.equal((r15Imp.match(/!important/g) || []).length, 2, "Nested parens in styled(Comp, { shouldForwardProp }) must extract !important");

    const r15Lex = stripCommentsPreservingLines(
      [
        '<button\n  // click -> submit\n  className="\n    px-4\n  ">Go</button> {/* <div className="transition-all" /> */}',
        '<button\n  /* a -> b */\n  className="\n    px-4\n  ">Go</button> {/* <video autoplay src="a.mp4" /> */}',
        '.hero { background: 50% / cover, url("/img/hero.png"); /* transition: all 200ms; */ }',
        'export const Nav1 = ({ a, count }: any) => <div>{a} / <Link disabled={count > 0} to="/ui/home">Home</Link> {/* <div className="transition-all" /> */}</div>;',
        'export const Nav2 = ({ a }: any) => <div>{a} / <Link title="Go >" to="/ui/home">Home</Link> {/* <div className="transition-all" /> */}</div>;',
        'export default /`/;\n// <div className="transition-all" />',
      ].join("\n")
    );
    assert.doesNotMatch(r15Lex, /transition|autoplay/, "Comments inside JSX opening tags, CSS % / before url(), > in attrs before url, and export default /`/ must strip cleanly");

    const r15WaiverSrc = [
      '<button',
      '  // click -> submit',
      '  className="',
      '    bg-[#ff00aa]',
      '  " /> /* dsaf-ignore dsaf/tailwind-arbitrary -- brand swatch preview */',
    ].join("\n");
    assert.equal(parseInlineIgnores(r15WaiverSrc).length, 1, "Comment with -> inside JSX opening tag must not drop inline dsaf-ignore");
    assert.equal(parseInlineIgnores("export default /`/;\n// dsaf-ignore dsaf/hardcoded-color -- brand fallback\n").length, 1);

    const r15SupportsBlank = blankCssCustomPropDeclsPreservingLines("@supports ( --brand-primary: #ff00aa ) {\n  .card { color: #123456 !important; }\n}\n");
    assert.match(r15SupportsBlank, /#123456 !important/, "@supports ( --var: ... ) must stop at closing paren and preserve declarations inside block");
  });

  section("r16", () => {
    // Round 16 regressions (R16-A2-01, R16-A2-07, R16-A2-08, R16-A2-12, R16-A2-13):
    const r16SvgRanges = findSvgBlockRanges('<svg ref={chartRef} className="w-full" />\n<div style={{ color: "#ff00aa" }} />\n<svg viewBox="0 0 24 24"><path /></svg>');
    assert.equal(r16SvgRanges.length, 2, "Self-closing <svg /> and later <svg>...</svg> must produce 2 disjoint ranges");
    assert.equal(r16SvgRanges[0].end < r16SvgRanges[1].start, true);
    assert.equal(r16SvgRanges[0].end - r16SvgRanges[0].start < 45, true);

    const r16GenLex = stripCommentsPreservingLines(
      [
        `<Select<Option>\n  className="\n    px-4\n  ">Go</Select> {/* <video autoplay src="a.mp4" /> */}`,
        `.a { content: attr(data-x) '90s!'; /* transition: all 200ms; */ }`,
        `const ok = x < 'cause it broke!'; // <div className="transition-all" />`,
      ].join("\n")
    );
    assert.doesNotMatch(r16GenLex, /autoplay|transition/, "TS generic JSX multiline attr and closed '90s!'/'cause...' strings must strip trailing comments");
    assert.equal(
      parseInlineIgnores(`<Select<Option>\n  className="\n    bg-[#ff00aa]\n  " /> /* dsaf-ignore dsaf/tailwind-arbitrary -- brand swatch preview */\n`).length,
      1
    );
    assert.match(
      extractImportantStyleSurfacePreservingLines('<div style:padding|important="13px" style:width|important="100vw">Hi</div>', false),
      /100vw/
    );
    const r16SuppBlank = blankCssCustomPropDeclsPreservingLines("@supports (--brand-primary: #ff00aa !important) { .card { color: var(--brand); } }\n");
    assert.doesNotMatch(r16SuppBlank, /!important|#ff00aa/);
    assert.equal(isTokenDefinitionHeader("@property --brand-glow"), true);
  });

  section("r17", () => {
    // Round 17 regressions (R17-A2-C1..C6):
    // C1: regex /foo:`bar/ with const t = `ok`; must preserve comment & dsaf-ignore stripping
    const r17C1Src = [
      'const re = /foo:`bar/; const t = `ok`;',
      '// <div className="transition-all" />',
      '// dsaf-ignore dsaf/tailwind-arbitrary -- brand swatch',
      'export const x = <div className="w-[13px]" />;',
    ].join("\n");
    const r17C1Clean = stripCommentsPreservingLines(r17C1Src);
    assert.doesNotMatch(r17C1Clean, /transition-all/, "C1 regex with : and backtick before template literal must not disable comment stripping");
    assert.equal(parseInlineIgnores(r17C1Src).length, 1, "C1 dsaf-ignore waiver must survive /foo:`bar/");

    // C2: SCSS url(//cdn.example.com/#{$id}.png) must not swallow trailing declarations
    const r17C2Clean = stripCommentsPreservingLines(".hero { background: url(//cdn.example.com/#{$id}.png); transition: all 200ms; }");
    assert.match(r17C2Clean, /transition: all 200ms;/, "C2 SCSS #{$id} inside url(//...) must preserve trailing rule");

    // C3: English '90s contraction sharing a line with single-quoted JSX attribute must preserve trailing comment stripping
    const r17C3Clean = stripCommentsPreservingLines("export const Q = () => <><p>The '90s</p><button className='px-4'/> {/* <div className=\"transition-all\" /> */}</>;");
    assert.doesNotMatch(r17C3Clean, /transition-all/, "C3 '90s contraction before className='px-4' must not disable {/* ... */} stripping");

    // C4: @keyframes nested inside @theme must stay blanked
    const r17C4Clean = stripTokenBlocksPreservingLines("@theme {\n  --color-a: #111111;\n  @keyframes wiggle {\n    0% { color: #ff00aa; }\n  }\n}\n");
    assert.doesNotMatch(r17C4Clean, /#ff00aa/, "C4 @keyframes inside @theme must stay masked");

    // C5: <svg> attribute expression containing /"/ regex must still isolate full <svg> block
    const r17C5Ranges = findSvgBlockRanges('export const Icon = ({ x }) => <svg onClick={() => /"/.test(x)}><path fill="#ff00aa" /><g style={{ color: "#123456" }} /></svg>;');
    assert.equal(r17C5Ranges.length, 1, "C5 <svg> with /\"/ regex inside attribute expression must produce 1 full block");
    assert.equal(r17C5Ranges[0].end > 100, true);

    // C6: extractImportantStyleSurfacePreservingLines must handle /"/ regex before !important string literal
    const r17C6Imp = extractImportantStyleSurfacePreservingLines('export const Imp = ({ x }) => <div style={{ color: /"/.test(x) ? "red !important" : "blue" }} />;', false);
    assert.match(r17C6Imp, /red !important/, "C6 /\"/ regex in style={{}} must preserve red !important");
  });

  section("r18", () => {
    // Round 18 regressions (R18-A2-09, R18-A2-11, R18-A2-18, R18-A2-21):
    const r18Clean = stripCommentsPreservingLines(
      [
        '<p>Era = \'90s</p> <!-- <div class="transition-all"></div> -->',
        '<p>The \'90s were "users\' peak"</p> <!-- <div class="transition-all"></div> -->',
        'const a18 = x! / 2; const s18 = "/ "; // <div className="transition-all" />',
        'const b18 = obj.in / 2; const s19 = "/ "; // <div className="transition-all" />',
      ].join("\n")
    );
    assert.doesNotMatch(r18Clean, /transition-all/, "Era = '90s, users' possessive, x! / 2, and obj.in / 2 must strip trailing comments");
    const r18ImpCss = extractImportantStyleSurfacePreservingLines('.tip::after { content: "#ff00aa rgb(255, 0, 0) !important"; }', true);
    assert.doesNotMatch(r18ImpCss, /!important/, "CSS content strings must not leak !important");
    const r18SvgAttr = findSvgBlockRanges('<svg><text title="</svg>">x</text><div style={{ color: "#ff00aa" }} /></svg>');
    assert.equal(r18SvgAttr.length, 1);
    assert.ok(r18SvgAttr[0].end > 60, "Attribute literal </svg> must not truncate full <svg> block");
    for (const emptyReasonLine of [
      "/* dsaf-ignore dsaf/no-transition-all --*/\n.a { transition: all 200ms; }\n",
      "// dsaf-ignore dsaf/no-transition-all -- \n<div className='transition-all' />\n",
    ]) {
      const r18EmptyWaiver = applyIgnores(
        [{ file: "r18.css", line: 2, ruleId: "dsaf/no-transition-all", tier: "floor", severity: "error", message: "x" }],
        emptyReasonLine,
        "r18.css"
      );
      assert.ok(r18EmptyWaiver.active.some((f) => f.ruleId === "dsaf/floor-waiver-rejected"), "Empty --*/ or -- waiver must emit rejection");
    }
  });

  section("r19", () => {
    // Round 19 regressions (R19-A2-08, R19-A2-09, R19-A2-10):
    const r19Clean = stripCommentsPreservingLines(
      [
        'const x19 = obj.in! / 2; const s19a = "/ "; // <div className="transition-all" />',
        'if (ok19) !/"/.test(x19) // <div className="transition-all" />',
        'const a19 = b19\n!/"/.test(x19) // <div className="transition-all" />',
        '<p>Back in \'90s</p> <!-- <div class="transition-all"></div> -->',
        '<p>Best of \'90s</p> <!-- <div class="transition-all"></div> -->',
        '<p>\n  Era = \'90s <!-- <div class="transition-all"></div> -->\n</p>',
        '<p>{label} = \'90s <!-- <div class="transition-all"></div> --></p>',
      ].join("\n")
    );
    assert.doesNotMatch(r19Clean, /transition-all/, "R19 .in!, if(ok) !/\"/, ASI \\n!/\"/, Back in/of '90s, and multiline/{expr} = '90s must strip comments");
    const r19ImpFp = extractImportantStyleSurfacePreservingLines('const Box = styled.div`content: "${x}"; content: "!important";`;', false);
    assert.doesNotMatch(r19ImpFp, /!important/, "R19 split styled template content string across ${x} must not leak !important");
    const r19ImpFn = extractImportantStyleSurfacePreservingLines('const Box = styled.div`content: "${x}"; color: red !important;`;', false);
    assert.match(r19ImpFn, /!important/, "R19 split styled template real CSS !important after content \"${x}\" must be preserved");
  });

  section("r20", () => {
    // Round 20 regressions (R20-A2-M8, R20-A2-M9):
    const r20Clean = stripCommentsPreservingLines(
      [
        '<p>Hits from \'90s</p> <!-- <div class="transition-all"></div> -->',
        '<p>All new \'em</p> <!-- <div class="transition-all"></div> -->',
        'const r20Str = \'90s\'; // <div className="transition-all" />',
      ].join("\n")
    );
    assert.doesNotMatch(r20Clean, /transition-all/, "R20 M9: from/new before '90s/'em prose contractions must strip trailing comments");
    const r20ImpStyledObj = extractImportantStyleSurfacePreservingLines(
      'const F = styled.div({ "&::after": { content: "\'red !important\'" } });',
      false
    );
    assert.doesNotMatch(r20ImpStyledObj, /!important/, "R20 M8: styled.div({ content: }) must not leak !important");
    const r20ImpSvelteBrace = extractImportantStyleSurfacePreservingLines(
      "<div style=\"content: '{not-svelte}'; color: red !important;\" />",
      false
    );
    assert.match(r20ImpSvelteBrace, /!important/, "R20 M8: style content '{not-svelte}' must not swallow trailing !important");
  });

  section("r21", () => {
    // Round 21 regressions (R21-A2-M2, R21-A2-M3, R21-A2-M5):
    const r21ArrowSpans = computeJsOuterStringSpans('const fn = () => `"--fake-var": "#ff00aa !important"`;\nconst q = gql<User>`\n  "--gql-var": "#112233"\n`;\n');
    assert.equal(r21ArrowSpans.length, 2, "R21 M2: arrow fn => and gql<User> generic template literals must emit outer spans");
    const r21GenSpans = computeJsOuterStringSpans('const fn = gql<{ id: string }>`"--nested": 1`;\n');
    assert.equal(r21GenSpans.length, 1);
    const r21TplCustom1 = blankStyledTemplateCustomPropsPreservingLines(
      'const G = styled.div`&::after { content: "${y ? \'a"\' : \'c\'}"; } --custom: #ff00aa !important;`;'
    );
    assert.doesNotMatch(r21TplCustom1, /--custom|#ff00aa|!important/, "R21 M3: ${...} quote inside cssQ must not unblank trailing --custom");
    const r21TplCustom2 = blankStyledTemplateCustomPropsPreservingLines(
      'const H = styled.div`--custom: "${y ? \'a"\' : \'c\'}"; color: #ff00aa !important;`;'
    );
    assert.match(r21TplCustom2, /color: #ff00aa !important;/, "R21 M3: ${...} quote inside declQuote must not blank past custom-prop ';'");
    const r21SvelteBlank = blankCssCustomPropDeclsPreservingLines(
      "--x: {active ? '#ff00aa !important' : '#112233'}; color: var(--x);",
      { allowBracedExpr: true }
    );
    assert.doesNotMatch(r21SvelteBlank, /#ff00aa|!important|#112233/, "R21 M5: Svelte style --var: {...} must blank through ';'");
    assert.match(r21SvelteBlank, /color: var\(--x\);/);
  });

  section("r22", () => {
    // Round 22 regressions (R22-A2-H2, R22-A2-M2, R22-A2-M4, R22-A2-M5, R22-A2-L4):
    // 1. Indented JSX prose backtick must not swallow trailing {/* dsaf-ignore ... */} or comments
    const r22JsxProse = [
      "<p>",
      "  `literal backtick in JSX prose",
      "</p>",
      "{/* <video autoplay src=\"a.mp4\" /> */}",
      "// dsaf-ignore dsaf/important-override -- documented editorial exception",
      '<div style={{ color: "red !important" }} />',
    ].join("\n");
    assert.doesNotMatch(stripCommentsPreservingLines(r22JsxProse), /autoplay/, "R22 H2: indented JSX prose backtick must not open template literal");
    assert.equal(parseInlineIgnores(r22JsxProse).length, 1, "R22 H2: dsaf-ignore after indented JSX prose backtick must still be parsed");

    // 2. isValidJsObjKeyPos rejects JSX prose comma/semicolon while keeping real object keys
    const r22Prose = '<p>Example, "--fake-a": #ff00aa; Syntax; "--fake-b": 1</p>';
    assert.equal(isValidJsObjKeyPos(r22Prose, r22Prose.indexOf('"--fake-a"')), false);
    assert.equal(isValidJsObjKeyPos(r22Prose, r22Prose.indexOf('"--fake-b"')), false);
    const r22RealObj = 'const x = { a: 1, "--real-var": "#fff" };';
    assert.equal(isValidJsObjKeyPos(r22RealObj, r22RealObj.indexOf('"--real-var"')), true);

    // 3. endsWithGenericTaggedTemplate supports backtick template literal types inside TS generics
    const r22Gen1 = 'const q = gql<`a > b`>`"--var": 1`;';
    assert.equal(endsWithGenericTaggedTemplate(r22Gen1, r22Gen1.lastIndexOf('`"--var"')), true);
    const r22Gen1Spans = computeJsOuterStringSpans(r22Gen1);
    assert.equal(r22Gen1Spans.length, 2);
    const r22Gen1VarIdx = r22Gen1.indexOf('"--var"');
    assert.equal(r22Gen1Spans.some(([s0, e0]) => r22Gen1VarIdx > s0 && r22Gen1VarIdx < e0), true);
    assert.match(
      stripCommentsPreservingLines('const q = gql<`a /* b`>`"--var": 1`;\nexport const Btn = () => <button className="outline-none" />;'),
      /outline-none/
    );
    const r22Gen2 = 'const S = styled.div<{ msg: `don\'t > ok` }>`"--var": 1`;';
    assert.equal(endsWithGenericTaggedTemplate(r22Gen2, r22Gen2.lastIndexOf('`"--var"')), true);
    const r22Gen2Spans = computeJsOuterStringSpans(r22Gen2);
    assert.equal(r22Gen2Spans.length, 2);
    const r22VarIdx = r22Gen2.indexOf('"--var"');
    assert.equal(r22Gen2Spans.some(([s0, e0]) => r22VarIdx > s0 && r22VarIdx < e0), true);

    // 4. Nested css`...` inside styled`...` ${...} preserves CSS quote masking & real !important
    const r22NestedContent = extractImportantStyleSurfacePreservingLines(
      'const B = styled.div`${(p) => p.hot ? css`content: "!important";` : ""}`;',
      false
    );
    assert.doesNotMatch(r22NestedContent, /!important/, "R22 M5: nested css`content: \"!important\"` must stay masked");
    const r22NestedReal = extractImportantStyleSurfacePreservingLines(
      'const B = styled.div`${(p) => p.hot ? css`color: red !important;` : ""}`;',
      false
    );
    assert.match(r22NestedReal, /!important/, "R22 M5: nested css`color: red !important;` must preserve !important");

    // 5. blankStyledTemplateCustomPropsPreservingLines stops before closing ')' of @supports (--x: ...)
    const r22StyledSupp = blankStyledTemplateCustomPropsPreservingLines(
      'const B = styled.div`@supports (--brand: #ff00aa !important) { color: #123456; }`;'
    );
    assert.doesNotMatch(r22StyledSupp, /#ff00aa|!important/);
    assert.match(r22StyledSupp, /\) \{ color: #123456; \}/);
  });

  section("r23", () => {
    // 6. Round 23 regressions (#13, #14, #21, #22, #38): multiline JSX prose backtick, emoji UTF-16 offsets,
    // [data-theme-toggle] selector preservation, comparison strings in style={{}}, and strict parseArgs exit 2
    const r23Backtick = [
      "<p>",
      "  Press `Enter to confirm",
      "</p>",
      "// dsaf-ignore dsaf/important-override -- documented editorial exception",
      '<div style={{ color: "red !important" }} />',
      '{/* <button className="outline-none" /> */}',
    ].join("\n");
    assert.equal(parseInlineIgnores(r23Backtick).length, 1);
    assert.doesNotMatch(stripCommentsPreservingLines(r23Backtick), /outline-none/);
    const r23EmojiSurf = extractImportantStyleSurfacePreservingLines(
      'const icons = ["🎨","✨","🚀","🔥","✅","🎉","💡","⚡","🔒","📌"];\nconst Box = styled.div`\n  color: red !important;\n`;\n',
      false
    );
    assert.match(r23EmojiSurf, /!important/);
    assert.match(
      stripTokenBlocksPreservingLines("[data-theme-toggle] { color: #ff00aa !important; }\n"),
      /#ff00aa !important/
    );
    assert.doesNotMatch(
      extractImportantStyleSurfacePreservingLines('<div style={{ color: mode === "!important" ? "red" : "blue" }} />\n', false),
      /!important/
    );
    const ciSelfPath = fileURLToPath(CI_REPORT_MODULE_URL);
    assert.equal(spawnSync(process.execPath, [ciSelfPath, "--bogus-flag-xyz"], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [ciSelfPath, "extra"], { encoding: "utf8" }).status, 2);
  });

  section("r24", () => {
    // Round 24 regressions (A2-H3 vars-only token stripping, A2-M4 Svelte |important, A3-M4 regex in JSX expr, A3-L7 90s')
    const r24DarkVarsOnly = stripTokenBlocksPreservingLines(
      ".dark {\n  --bg: #0b0e14;\n  color: #ff00aa !important;\n  padding: 13px;\n}\n@theme { --color-ink: #111111; color: #222222; }\n"
    );
    assert.doesNotMatch(r24DarkVarsOnly, /#0b0e14/, "R24 A2-H3: .dark --bg token variable must be blanked");
    assert.match(r24DarkVarsOnly, /color: #ff00aa !important;/, "R24 A2-H3: regular decls inside .dark must stay visible");
    assert.match(r24DarkVarsOnly, /padding: 13px;/, "R24 A2-H3: spacing decls inside .dark must stay visible");
    assert.doesNotMatch(r24DarkVarsOnly, /#111111|#222222/, "R24 A2-H3: @theme block must remain fully masked");

    const r24SvelteImp = extractImportantStyleSurfacePreservingLines(
      '<div style:color|important="red" />\n<span style:background|important={bgVar} />\n',
      false
    );
    assert.equal((r24SvelteImp.match(/!important/g) || []).length, 2, "R24 A2-M4: Svelte |important directives must surface !important");

    const r24RegexInAttr = stripCommentsPreservingLines(
      `<Comp fn={() => /<a>/.test(x)} alt='Keep multiline\nline' />\n<!-- <div class="transition-all"></div> -->`
    );
    assert.doesNotMatch(r24RegexInAttr, /transition-all/, "R24 A3-M4: /<a>/ inside JSX expr must not confuse isHtmlAttrAssign");

    const r24Decade = stripCommentsPreservingLines(`<p>In the 90s' scene</p>\n<!-- <div class="transition-all"></div> -->`);
    assert.doesNotMatch(r24Decade, /transition-all/, "R24 A3-L7: 90s' decade possessive must not open a single-quote string");
  });

  section("r25", () => {
    // Round 25 regressions (R25 A1/A2/A4):
    const r25StyleSrc = [
      '<script>const fake = "<style>.a { transition: all; }</style>";</script>',
      '<!-- <style>.cmt { transition: all; }</style> -->',
      '<div>{"<style>.expr { transition: all; }</style>"}</div>',
      '<p>&lt;style&gt;fake&lt;/style&gt; and <style>.x { content: "</style>"; transition: all; }</style></p>',
      '<style lang="scss">.real { color: #ff00aa; }</style>',
    ].join("\n");
    const r25RealStyles = extractRealStyleBlocks(r25StyleSrc, null, { isMarkupSfc: true, braceExprs: true });
    assert.equal(r25RealStyles.length, 2, "R25 A2-H5: must extract only real <style> blocks and respect CSS strings");
    assert.match(r25RealStyles[0].text, /content: "<\/style>"/);
    assert.equal(extractRealStyleBlocks('const fake = "<style>.a{}</style>";', null, { isMarkupSfc: false }).length, 0);

    const r25AstroSrc = [
      "---",
      'const docStr = "<div class=\\"outline-none\\" style=\\"color:red !important\\">demo</div>";',
      "---",
      '<button class="focus-visible:ring-2">OK</button>',
    ].join("\n");
    const r25AstroCtx = scanMarkupContexts(r25AstroSrc, { isMarkupSfc: true, braceExprs: true });
    assert.equal(r25AstroCtx.openTags.length, 1, "R25 A2-H4: HTML string in Astro frontmatter must not become an openTag");
    assert.equal(r25AstroCtx.openTags[0].tag, "button");
  });

  section("audit-r13+r26+r27", () => {
    // Audit r13: a "/" that ends an unquoted attribute value does not self-close the tag (same reading as openTagSelfCloses).
    const r13SelfClose = (src, fp) => scanMarkupContexts(src, { filePath: fp }).openTags.map((t) => `${t.tag}:${t.selfClosing}`);
    assert.deepEqual(r13SelfClose('<a href=/x/>Docs</a><a href=/y/ >Y</a><br/><img src=/a.png alt="x"/>', "page.html"), ["a:false", "a:false", "br:true", "img:true"]);
    assert.deepEqual(r13SelfClose('<div><svg data-x=/a/><path d="M0 0"/></svg></div>', "icon.html"), ["div:false", "svg:false", "path:true"]);
    assert.deepEqual(r13SelfClose("export const A = () => <Foo a={x}/>;", "a.jsx"), ["foo:true"], "JSX self-closing tags are unchanged");
    // Svelte ends an unquoted value at an adjacent "/>", so the component closes itself there (not at "/ >").
    assert.deepEqual(
      r13SelfClose('<div><Comp prop=foo/><Comp x={a}/><Comp y=bar/ ></Comp></div>', "a.svelte"),
      ["div:false", "comp:true", "comp:true", "comp:false"],
      "Svelte: `prop=foo/>` self-closes"
    );
    assert.deepEqual(r13SelfClose('<div><Comp v-bind:x=y/></div>', "a.vue"), ["div:false", "comp:false"], "Vue keeps HTML's reading of `x=y/>`");
    assert.deepEqual(r13SelfClose('<div><svg data-x=/a/></div>', "icon.svelte"), ["div:false", "svg:true"], "Svelte <svg data-x=/a/> self-closes");

    const r25BracketSfc = '<div class:[&_svg]:outline-none={a} class:[&>svg]:ring-0={b} class:[&_svg{stroke:red}]:outline-none={c} style:color|important="red" />';
    const r25BracketCtx = scanMarkupContexts(r25BracketSfc, { isMarkupSfc: true, braceExprs: true });
    assert.equal(r25BracketCtx.openTags.length, 1, "R25 A2-M1: unquoted Tailwind brackets in Svelte directives must parse as openTag");

    const r25ImpGated = extractImportantStyleSurfacePreservingLines(
      [
        '<p>style="color:red !important" styled.div`color:red !important`</p>',
        '<div title=\'style="color:red !important"\' />',
        'const s = \'<div style="color:red !important">\';',
        '<div style="color: red !important" />',
      ].join("\n"),
      false
    );
    assert.equal((r25ImpGated.match(/!important/g) || []).length, 1, "R25 A2-M3: prose/attr/string fake style must not emit !important");

    const r25StaticDocMask = maskProseAndDocStringsPreservingLines(
      '<img alt="#ff00aa" aria-label="#112233" /><div className="bg-[#445566]" />'
    );
    assert.doesNotMatch(r25StaticDocMask, /#ff00aa|#112233/, "R25 A2-M4: static quoted doc attributes must be masked");
    assert.match(r25StaticDocMask, /#445566/);

    // assertWritableOutputFile / assertWritableOutputDir reject live+broken leaf symlinks & rootDir escape
    const r25SecDir = mkdtempSync(join(scratch, "r25-sec-"));
    const r25Repo = join(r25SecDir, "repo");
    const r25Outside = join(r25SecDir, "outside");
    mkdirSync(r25Repo, { recursive: true });
    mkdirSync(r25Outside, { recursive: true });
    const r25OutTarget = join(r25Outside, "secret.json");
    writeFileSync(r25OutTarget, "{}", "utf8");
    if (trySymlink(r25OutTarget, join(r25Repo, "live-leaf.json"), "file")) {
      assert.throws(() => assertWritableOutputFile(join(r25Repo, "live-leaf.json"), "--out"), /Refusing symlinked output path/);
    }
    if (trySymlink(join(r25Outside, "missing.json"), join(r25Repo, "broken-leaf.json"), "file", true)) {
      assert.throws(() => assertWritableOutputFile(join(r25Repo, "broken-leaf.json"), "--out"), /Refusing symlinked output path/);
    }
    const r25EscDirOk = trySymlink(r25Outside, join(r25Repo, "esc-dir"), "dir");
    if (r25EscDirOk) {
      assert.throws(() => assertWritableOutputFile(join(r25Repo, "esc-dir/out.json"), "--out", { rootDir: r25Repo }), /escapes repository root/);
      assert.throws(() => assertWritableOutputDir(join(r25Repo, "esc-dir"), "--out"), /Refusing symlinked output path/);
    }
    assert.equal(isDirectCliEntry(CI_REPORT_MODULE_URL, resolve(fileURLToPath(CI_REPORT_MODULE_URL))), true);
    const r25SelfSym = join(r25Repo, "ci-report-sym.mjs");
    if (trySymlink(fileURLToPath(CI_REPORT_MODULE_URL), r25SelfSym, "file")) {
      assert.equal(isDirectCliEntry(CI_REPORT_MODULE_URL, r25SelfSym), true);
    }

    // Round 26 regressions (A2-H1 symlinked rootDir containment + A2-M9 '24 contraction waiver)
    const r26SymRoot = join(r25SecDir, "sym-repo");
    const realRepo = realpathSync(r25Repo);
    const r26SymRootOk = trySymlink(r25Repo, r26SymRoot, "dir");
    if (r25EscDirOk && r26SymRootOk) {
      assert.throws(
        () => assertWritableOutputFile(join(realRepo, "esc-dir/pwn.json"), "--out", { rootDir: r26SymRoot }),
        /escapes repository root/
      );
      assert.throws(
        () => assertWritableOutputDir(join(realRepo, "esc-dir/sub"), "--out-dir", { rootDir: r26SymRoot }),
        /escapes repository root/
      );
    }
    const r26YearProse = '<p>Class of \'24</p> <!-- hidden comment --> {/* dsaf-ignore dsaf/important-override -- intentional override */}';
    assert.doesNotMatch(stripCommentsPreservingLines(r26YearProse), /hidden comment/);
    assert.equal(parseInlineIgnores(r26YearProse).length, 1);

    // Round 27 regressions (A2-H1 markup /* and // text, A2-H2 template after >, A2-H3 CSS-in-JS comments & waivers, A2-M1 SARIF/GH symlinked repoRoot)
    const r27JsxGlob = 'export const A = () => <div><span>/*</span><button className="outline-none" /></div>;';
    assert.match(stripCommentsPreservingLines(r27JsxGlob), /outline-none/);
    const r27JsxLineSlash = 'export const B = () => <div><span>path // note</span> <button className="outline-none" /></div>;';
    assert.match(stripCommentsPreservingLines(r27JsxLineSlash), /outline-none/);
    const r27HtmlGlob = '<p>Glob: src/* and CSS /*</p><button class="outline-none">Go</button>';
    assert.match(stripCommentsPreservingLines(r27HtmlGlob), /outline-none/);
    const r27GtTpl = 'const ok = a > 0; styled(Box)`background: url(x); /* just prose`\nexport const Btn = () => <button className="outline-none" />;';
    assert.match(stripCommentsPreservingLines(r27GtTpl), /outline-none/);
    const r27CssInJs = 'const Box = styled.div`\n  /* dsaf-ignore dsaf/important-override -- needed to override legacy third-party utility */\n  color: #111111 !important;\n`;';
    assert.equal(parseInlineIgnores(r27CssInJs).length, 1);
    const r27ImpCssInJs = extractImportantStyleSurfacePreservingLines('const Box = styled.div`/* color: #111 !important; */ color: var(--fg);`;', false);
    assert.doesNotMatch(r27ImpCssInJs, /!important/);
    if (r26SymRootOk) {
      const r27SarifSym = formatSarif(
        [{ ruleId: "dsaf/no-100vw", tier: "floor", severity: "error", file: join(realRepo, "page.html"), line: 1, message: "bad" }],
        { repoRoot: r26SymRoot }
      );
      assert.equal(r27SarifSym.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, "page.html");
      const r27GhSym = formatGithubAnnotations(
        [{ ruleId: "dsaf/no-100vw", tier: "floor", severity: "error", file: join(realRepo, "page.html"), line: 1, message: "bad" }],
        { repoRoot: r26SymRoot }
      );
      assert.match(r27GhSym, /^::error file=page\.html,/);
    }
    {
      // A root file whose name looks like a URI scheme (`ab:c.css`) in a target below the git root keeps the target's
      // path from the git root in --github annotations, as it does in SARIF.
      const colonRepo = mkdtempSync(join(tmpdir(), "dsaf-gh-colon-"));
      try {
        mkdirSync(join(colonRepo, ".git"));
        mkdirSync(join(colonRepo, "app"));
        const colonFindings = [
          { ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", file: "ab:c.css", line: 1, message: "x" },
          { ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", file: "plain.css", line: 1, message: "x" },
          { ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", file: "https://example.com/a.css", line: 1, message: "x" },
        ];
        const colonGh = formatGithubAnnotations(colonFindings, { repoRoot: join(colonRepo, "app") }).split("\n");
        assert.match(colonGh[0], /^::warning file=app\/ab%3Ac\.css,/);
        assert.match(colonGh[1], /^::warning file=app\/plain\.css,/);
        assert.match(colonGh[2], /^::warning file=https%3A\/\/example\.com\/a\.css,/);
        const colonSarif = formatSarif(colonFindings, { repoRoot: join(colonRepo, "app") });
        assert.equal(colonSarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, "app/ab%3Ac.css");
        // At the git root itself there is no prefix to add.
        assert.match(formatGithubAnnotations(colonFindings.slice(0, 1), { repoRoot: colonRepo }), /^::warning file=ab%3Ac\.css,/);
      } finally {
        rmSync(colonRepo, { recursive: true, force: true });
      }
    }
  });

  section("r28", () => {
    // Round 28 regressions (A2-H1 open-markup /* and // with balanced children and >8KB prose; A2-L1 <style> /* comment */ consistency)
    const r28BalancedSlashStar = 'export const Card = () => (\n  <div>\n    Pattern: foo/*\n    <span className="transition-all outline-none">Danger</span>\n    Pattern: bar*/\n  </div>\n);';
    assert.match(stripCommentsPreservingLines(r28BalancedSlashStar), /transition-all outline-none/, "R28 A2-H1: literal /*...*/ across child markup must stay intact");
    const r28ShareLineSlash = 'export const Card2 = () => (\n  <div>\n    Visit //server/share <button className="outline-none" />\n  </div>\n);';
    assert.match(stripCommentsPreservingLines(r28ShareLineSlash), /outline-none/, "R28 A2-H1: literal //server/share in open JSX must not wipe sibling <button>");
    const r28LongOpenDiv = `<div>\n${"plain prose words ".repeat(600)}\nPattern: foo/*\n<span>ok</span>\n<button className="outline-none" />\n</div>`;
    assert.match(stripCommentsPreservingLines(r28LongOpenDiv), /outline-none/, "R28 A2-H1: >8KB open element prose must remain tracked as open markup");
    const r28StyleCommentedImp = extractImportantStyleSurfacePreservingLines("<style>\n/* color: red !important; */\n.ok { color: var(--fg); }\n</style>", false);
    assert.doesNotMatch(r28StyleCommentedImp, /!important/, "R28 A2-L1: extractImportantStyleSurfacePreservingLines must strip comments inside <style>");
  });

  section("r29", () => {
    // Round 29 (A2-H2): Svelte element with 2+ chained event modifiers must parse as valid open tag
    const r29SvelteMod = '<button on:click|preventDefault|stopPropagation={go} class="p-4 outline-none">Go</button>';
    const r29SvelteCtx = scanMarkupContexts(r29SvelteMod, { isSvelte: true });
    assert.equal(r29SvelteCtx.openTags.length, 1, "R29 A2-H2: chained Svelte event modifiers must not abort open tag parsing");
    assert.equal(r29SvelteCtx.openTags[0].attrValueSpans.length, 1);
    assert.equal(r29SvelteCtx.openTags[0].exprSpans.length, 1);
  });

  section("r30", () => {
    // Round 30 regressions (A2-H1 unified markup/brace cursor & incomplete tag handling, A2-M2 SVG in JS string, A2-M3 regex after "(" string paren, parity fixes)
    const r30FnJsxBody = [
      "export function Panel() {",
      "  return (",
      "    <div>",
      "      // Route A / Route B",
      '      /* prose /* star */',
      '      <button className="outline-none transition-all" />',
      "    </div>",
      "  );",
      "}",
    ].join("\n");
    const r30FnClean = stripCommentsPreservingLines(r30FnJsxBody);
    assert.match(r30FnClean, /outline-none transition-all/, "R30 A2-H1: // and /* inside JSX returned from function brace must stay intact");
    assert.doesNotMatch(
      stripCommentsPreservingLines('<div // attr note\n  className="outline-none"\n/>'),
      /attr note/,
      "R30 A2-H1: comment inside incomplete open tag header must be stripped"
    );
    assert.match(
      stripCommentsPreservingLines('const A = () => <div className={`px-4`}><span className="outline-none" /></div>;'),
      /outline-none/,
      "R30 A2-H1: template literal inside incomplete tag attr expr must remain balanced"
    );
    assert.match(
      stripCommentsPreservingLines('const B = () => <Comp header={<div>// keep prose</div>} className="outline-none" />;'),
      /\/\/ keep prose[\s\S]*outline-none/,
      "R30 A2-H1: JSX children inside open tag brace attr expr must preserve prose"
    );
    assert.deepEqual(
      findSvgBlockRanges('const open = "<svg>";\nconst c = "#ff00aa";\nconst close = "</svg>";\n'),
      [],
      "R30 A2-M2: <svg> / </svg> inside JS string literals must not produce SVG range"
    );
    assert.equal(
      findSvgBlockRanges('<p>Don\'t panic</p>\n<svg viewBox="0 0 10 10"><path /></svg>', { isMarkupSfc: true }).length,
      1,
      "R30 A2-M2: real <svg> after apostrophe prose in markup must still be matched"
    );
    const r30ParenStrRegex = 'if (s === "(") !/[/*]/.test(x);\nif (s === "(") !/a\\/*b/.test(x);\nconst bad = "outline-none";\n';
    assert.match(
      stripCommentsPreservingLines(r30ParenStrRegex),
      /outline-none/,
      "R30 A2-M3: '(' inside string literal must not make !/ look like TS non-null assertion"
    );
    const r30Expr = 'if (s === "(") !/[/*]/.test(x)';
    assert.notEqual(
      skipJsRegexInExpr(r30Expr, r30Expr.indexOf("!/") + 1, "!", 0),
      -1,
      "R30 A2-M3: skipJsRegexInExpr must recognize regex after ! preceded by (\"(\")"
    );
    const r30TsBangExpr = 'getVal(")")!/2';
    assert.equal(
      skipJsRegexInExpr(r30TsBangExpr, r30TsBangExpr.indexOf("!/") + 1, "!", 0),
      -1,
      "R30 A2-M3: genuine TS non-null assertion getVal(\")\")!/2 must still be division"
    );
    assert.equal(
      scanMarkupContexts('const id = <Item>(x: Item): Item => x;\nexport const V = () => <Item><span>hi</span></Item>;').openTags.filter((t) => t.tag === "item").length,
      1,
      "R30 parity: TS generic <Item>(x: Item): Item => must not pair with later <Item></Item>"
    );
  });

  section("r31", () => {
    // Round 31 regressions (A2-H1 async generic + A3-M1 parity \" in HTML/JSX attrs)
    const r31AsyncRes = scanMarkupContexts(
      'const f = async <Foo>(x: Foo): Promise<Foo> => x;\nconst C = () => cva("p-[13px]");\nexport const V = () => <Foo><span /></Foo>;'
    );
    assert.equal(r31AsyncRes.openTags.filter((t) => t.tag === "foo").length, 1, "R31 A2-H1: async <Foo>(x: Foo): Promise<Foo> must not push phantom <Foo>");
    assert.equal(r31AsyncRes.proseSpans.length, 0, "R31 A2-H1: cva() after async generic must not fall in proseSpans");
    assert.match(
      stripCommentsPreservingLines('const A = () => <div data-win="\\" style={{ color: "#ff00aa" }} />;\n'),
      /#ff00aa/,
      'R31 A3-M1: data-win="\\" in JSX attribute must close at quote and not swallow rest of element'
    );
  });

  section("r32", () => {
    // Round 32 regressions (A2-H2 \" in HTML/JSX/Svelte attrs + A3-H3 interface call-sig generics + A2-M5 var() prose doc strings)
    const r32AttrHtml = '<input data-sep="\\"><video data-sep="\\" autoplay src="/x.mp4"></video>';
    const r32AttrCtx = scanMarkupContexts(r32AttrHtml, { isMarkupSfc: true });
    assert.equal(r32AttrCtx.openTags.filter((t) => t.tag === "video").length, 1, 'R32 A2-H2: data-sep="\\" must close at quote so <video> parses');
    assert.equal(
      findSvgBlockRanges('<svg data-win="\\"><path fill="#ff00aa" /></svg>').length,
      1,
      'R32 A2-H2: <svg data-win="\\"> must parse as SVG block'
    );
    assert.equal(
      findSvelteStyleDirectives('<div style:color="red\\" class="x">').length,
      1,
      'R32 A2-H2: Svelte directive value with trailing \\ must stop at closing quote'
    );
    assert.match(
      stripCommentsPreservingLines('export const A = () => <div data-win="\\"><p>// keep</p></div>;'),
      /\/\/ keep/,
      'R32 A2-H2: trailing backslash in data-win="\\" must not leave markup cursor open'
    );
    const r32CallSigSrc = 'interface I { <Item>(x: Item): void; }\nexport const B = () => cva("bg-[#ff00aa]");\nexport const V = () => <Item><span>hi</span></Item>;';
    const r32CallSig = scanMarkupContexts(r32CallSigSrc);
    assert.equal(r32CallSig.openTags.filter((t) => t.tag === "item").length, 1, "R32 A3-H3: interface call-sig <Item>(x: Item): void; must not pair with <Item>");
    const cvaIdx = r32CallSigSrc.indexOf('cva("bg-[#ff00aa]")');
    assert.equal(r32CallSig.proseSpans.some((sp) => cvaIdx >= sp[0] && cvaIdx < sp[1]), false, "R32 A3-H3: intermediate cva() must not fall inside proseSpans");
    const r32ProseMasked = maskProseAndDocStringsPreservingLines(
      'const doc = "Do not use var(--brand-primary) in raw code";\nconst ok = "var(--brand-primary)";\n<div style={{ color: "var(--brand-primary)" }} />;\n'
    );
    assert.doesNotMatch(r32ProseMasked.split("\n")[0], /--brand-primary/, "R32 A2-M5: instructional string literal with var() must be masked");
    assert.match(r32ProseMasked.split("\n")[1], /--brand-primary/, "R32 A2-M5: literal var(--brand-primary) CSS value must remain");
    assert.match(r32ProseMasked.split("\n")[2], /--brand-primary/, "R32 A2-M5: style attr var(--brand-primary) must remain");
  });

  section("r33", () => {
    // Round 33 regressions (A2-M5 multiline block/HTML dsaf-ignore + A3-L10 untyped interface call-sig generics)
    const r33CssSrc = "/*\n  dsaf-ignore dsaf/important-override -- legacy widget cascade override\n*/\n.a { color: red !important; }\n";
    const r33CssRes = applyIgnores(
      [{ ruleId: "dsaf/important-override", tier: "reflex", severity: "warning", line: 4, message: "!important" }],
      r33CssSrc,
      "r33.css"
    );
    assert.equal(r33CssRes.active.length, 0, "R33 A2-M5: multiline /* dsaf-ignore */ must waive line after */");
    assert.equal(r33CssRes.waived.length, 1);
    assert.equal(r33CssRes.unusedIgnores.length, 0);

    const r33HtmlSrc = "<!--\n  dsaf-ignore dsaf/hardcoded-color\n  -- third-party embed color token\n-->\n<div style=\"color: #112233\"></div>\n";
    const r33HtmlRes = applyIgnores(
      [{ ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", line: 5, message: "#112233" }],
      r33HtmlSrc,
      "r33.html"
    );
    assert.equal(r33HtmlRes.active.length, 0, "R33 A2-M5: multiline <!-- dsaf-ignore --> must waive line after -->");
    assert.equal(r33HtmlRes.waived.length, 1);

    const r33UntypedSigSrc = 'interface I { <Item>(x): void; }\nexport const V = () => <Item><span>hi</span></Item>;';
    const r33UntypedSig = scanMarkupContexts(r33UntypedSigSrc);
    assert.equal(r33UntypedSig.openTags.filter((t) => t.tag === "item").length, 1, "R33 A3-L10: untyped interface call-sig <Item>(x): void; must not pair with <Item>");
  });

  section("r34", () => {
    // Round 34 (A2-M13 Astro frontmatter `\n---` in JS template/comment, A2-L14 wrapped `{ /* dsaf-ignore */ }`, A2-L15 formatSarif undefined message):
    const r34AstroSrc = [
      "---",
      "const divider = `section 1",
      "---",
      "section 2`;",
      "const exampleHtml = '<button class=\"outline-none\" style=\"color: red !important;\">Demo</button>';",
      "---",
      '<button class="focus-visible:ring-2">Real</button>',
    ].join("\n");
    const r34AstroCtx = scanMarkupContexts(r34AstroSrc, { isMarkupSfc: true });
    assert.equal(
      r34AstroCtx.openTags.filter((t) => t.tag === "button").length,
      1,
      "R34 A2-M13: --- inside Astro frontmatter template literal must not close frontmatter early"
    );
    const exIdx = r34AstroSrc.indexOf("outline-none");
    assert.equal(
      r34AstroCtx.jsStringSpans.some(([s0, e0]) => exIdx >= s0 && exIdx < e0),
      true,
      "R34 A2-M13: exampleHtml after embedded --- inside frontmatter must remain inside jsStringSpans"
    );

    const r34WrappedJsx = [
      "export const A = () => (",
      "  <div>",
      "    {",
      "      /* dsaf-ignore dsaf/important-override -- override legacy portal style rule */",
      "    }",
      '    <div style={{ color: "red !important" }} />',
      "  </div>",
      ");",
    ].join("\n");
    const r34WrappedRes = applyIgnores(
      [{ ruleId: "dsaf/important-override", tier: "reflex", severity: "warning", line: 6, message: "!important" }],
      r34WrappedJsx,
      "r34-wrapped.tsx"
    );
    assert.equal(r34WrappedRes.active.length, 0, "R34 A2-L14: Prettier-wrapped { /* dsaf-ignore */ } must waive line 6 after closing brace");
    assert.equal(r34WrappedRes.waived.length, 1);
    assert.equal(r34WrappedRes.unusedIgnores.length, 0);

    const r34Sarif = formatSarif([{ ruleId: "dsaf/hardcoded-color", severity: "note", file: "" }]);
    assert.equal(typeof r34Sarif.runs[0].results[0].message.text, "string", "R34 A2-L15: formatSarif message.text must always be defined string");
    assert.ok(r34Sarif.runs[0].results[0].message.text.length > 0);
  });

  section("r36", () => {
    // Round 36 (R35-A2-H5 </script> in string literal + R35-A2-M3 JSX line comment { \n // dsaf-ignore ... \n }):
    const r36Vue1 = [
      "<script>",
      'const x = "</script><button class=\\"outline-none\\">fake</button>";',
      "</script>",
      '<template><button class="px-2">ok</button></template>',
    ].join("\n");
    const r36Vue1Ctx = scanMarkupContexts(r36Vue1, { isMarkupSfc: true });
    const r36Btns = r36Vue1Ctx.openTags.filter((t) => t.tag === "button");
    assert.equal(r36Btns.length, 1, "R36 A2-H5: only the real <template> button must be in openTags");
    assert.doesNotMatch(r36Vue1.slice(r36Btns[0].start, r36Btns[0].end), /outline-none/, "R36 A2-H5: fake </script><button outline-none> inside JS string must not leak as DOM tag");
    const r36Vue2 = [
      "<script>",
      'const tag = "</script><div>";',
      "// <video autoplay />",
      "</script>",
      '<template><button class="px-2">ok</button></template>',
    ].join("\n");
    assert.doesNotMatch(
      stripCommentsPreservingLines(r36Vue2),
      /<video/,
      "R36 A2-H5: // <video autoplay /> after '</script><div>' string must still be stripped as JS comment"
    );
    const r36JsxLine = [
      "export function App() {",
      "  return (",
      "    <div>",
      "      {",
      "        // dsaf-ignore dsaf/tailwind-arbitrary -- intentional design token",
      "      }",
      '      <div className="p-[13px]" />',
      "    </div>",
      "  );",
      "}",
    ].join("\n");
    const r36JsxRes = applyIgnores(
      [{ ruleId: "dsaf/tailwind-arbitrary", tier: "reflex", severity: "warning", line: 7, message: "p-[13px]" }],
      r36JsxLine,
      "r36.tsx"
    );
    assert.equal(r36JsxRes.active.length, 0, "R36 A2-M3: Prettier-wrapped { // dsaf-ignore } line comment must waive line 7");
    assert.equal(r36JsxRes.unusedIgnores.length, 0);

    const r36Ternary = [
      "ok",
      "  ? // dsaf-ignore dsaf/hardcoded-color -- legacy third-party chart theme",
      '    ".chart { color: #ff00aa; }"',
      '  : ""',
    ].join("\n");
    const r36TernaryRes = applyIgnores(
      [{ ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", line: 3, message: "#ff00aa" }],
      r36Ternary,
      "r36-ternary.tsx"
    );
    assert.equal(r36TernaryRes.active.length, 0, "R36: Prettier-formatted ternary branch ? // dsaf-ignore must waive line 3");
    assert.equal(r36TernaryRes.waived.length, 1);
    assert.equal(r36TernaryRes.unusedIgnores.length, 0);

    const r36InlineCss = "color: #ff00aa; /* dsaf-ignore dsaf/hardcoded-color -- legacy chart palette */";
    const r36InlineRes = applyIgnores(
      [{ ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", line: 1, message: "#ff00aa" }],
      r36InlineCss,
      "r36-inline.css"
    );
    assert.equal(r36InlineRes.active.length, 0, "R36: real inline CSS comment must still waive its own line");
    assert.equal(r36InlineRes.unusedIgnores.length, 0);
  });

  section("r37", () => {
    // Round 37 (R36-A2-M1 SFC <script lang="ts"> angle-bracket cast + R36-A2-M3 stacked Prettier JSX waivers):
    const r37SfcTs = [
      '<script setup lang="ts">',
      'const el = <HTMLElement>document.getElementById("x");',
      'const B = styled.button`outline: none; color: #ff00aa;`;',
      "</script>",
      '<template><div class="ok">ok</div></template>',
    ].join("\n");
    const r37SfcCtx = scanMarkupContexts(r37SfcTs, { isMarkupSfc: true });
    const line3Off = r37SfcTs.indexOf("const B");
    assert.equal(
      r37SfcCtx.proseSpans.some(([s0, e0]) => line3Off >= s0 && line3Off < e0),
      false,
      "R37 A2-M1: <HTMLElement> cast in SFC <script lang='ts'> must not classify following code as JSX proseSpans"
    );
    const r37SfcTsx = ['<script lang="tsx">', "const x = <div>hi</div>;", "</script>"].join("\n");
    assert.ok(
      scanMarkupContexts(r37SfcTsx, { isMarkupSfc: true }).openTags.some((t) => t.tag === "div"),
      "R37 A2-M1: SFC <script lang='tsx'> must still scan embedded JSX tags"
    );

    const r37StackedJsx = [
      "{",
      "  /* dsaf-ignore dsaf/tailwind-arbitrary -- valid first waiver reason */",
      "  /* dsaf-ignore dsaf/important-override -- valid second waiver reason */",
      "}",
      '<div className="p-[13px] !text-red-500" />',
    ].join("\n");
    const r37StackedRes = applyIgnores(
      [
        { ruleId: "dsaf/tailwind-arbitrary", tier: "reflex", severity: "warning", line: 5, message: "p-[13px]" },
        { ruleId: "dsaf/important-override", tier: "reflex", severity: "warning", line: 5, message: "!text-red-500" },
      ],
      r37StackedJsx,
      "r37-stacked.tsx",
      { reportUnusedIgnores: true }
    );
    assert.equal(r37StackedRes.active.length, 0, "R37 A2-M3: both stacked Prettier JSX comments must target line 5");
    assert.equal(r37StackedRes.waived.length, 2);
    assert.equal(r37StackedRes.unusedIgnores.length, 0);
  });

  section("r38+r14-gate-4+r14-gate-2", () => {
    // Round 38 (R37-A3-L1 unified waiver boilerplate rejection parity):
    assert.equal(isBoilerplateReason("temporary fix"), true, "R38 A3-L1: 'temporary fix' must be rejected as boilerplate");
    assert.equal(isBoilerplateReason("will fix later"), true, "R38 A3-L1: 'will fix later' must be rejected as boilerplate");
    assert.equal(isBoilerplateReason("intentional."), true, "R38 A3-L1: 'intentional.' must be rejected as boilerplate");

    // D5 (R-06, G9): boilerplate reasons, malformed/unknown inline waivers, central .dsaf/waivers.json with expiry and Floor policy
    assert.equal(isBoilerplateReason("TODO fix later please"), true, "D5: a reason made only of boilerplate words is rejected");
    assert.equal(isBoilerplateReason("xxxxxxxxxxxxxxxx"), true, "D5: a junk reason is rejected");
    assert.equal(isBoilerplateReason("legacy widget cascade override"), false, "D5: a concrete reason that contains a boilerplate word is kept");
    const d5Inline = applyIgnores(
      [{ file: "d5.css", line: 5, ruleId: "dsaf/hardcoded-color", tier: "reflex", message: "hex" }],
      [
        "/* dsaf-ignore */",
        "/* dsaf-ignore dsaf/hardcoded-color, dsaf/important-override -- two rules in one comment */",
        "/* dsaf-ignore dsaf/hardcoded-colour -- typo in the rule id here */",
        "/* dsaf-ignore dsaf/hardcoded-color -- TODO fix later please */",
        ".a { color: #ff00aa; }",
      ].join("\n"),
      "d5.css"
    );
    assert.deepEqual(
      d5Inline.active.map((f) => `${f.line}:${f.ruleId}:${f.severity}`).sort(),
      ["1:dsaf/waiver-malformed:warning", "2:dsaf/waiver-malformed:warning", "3:dsaf/waiver-malformed:warning", "4:dsaf/waiver-reason-weak:warning", "5:dsaf/hardcoded-color:warning"],
      "D5: blanket, multi-rule and unknown-rule dsaf-ignore are reported without --report-unused-ignores; boilerplate reason does not waive"
    );
    assert.equal(d5Inline.waived.length, 0);

    const d5Ok = { rule: "dsaf/hardcoded-color", files: "src/legacy/**", reason: "Partner palette is locked by contract", owner: "web-platform" };
    for (const [bad, re] of [
      [{ ...d5Ok, ruleId: "x" }, /waivers\[0\] \(dsaf\/hardcoded-color\): unknown key "ruleId"/],
      [{ ...d5Ok, rule: "dsaf/no-such-rule" }, /waivers\[0\] \(dsaf\/no-such-rule\): unknown rule id/],
      [{ ...d5Ok, rule: "dsaf/unused-ignore" }, /cannot be waived/],
      [{ ...d5Ok, expires: "2026-02-30" }, /"expires" must be a real date/],
      [{ ...d5Ok, expires: "30/01/2026" }, /"expires" must be a real date/],
      [{ ...d5Ok, reason: undefined }, /"reason" is required/],
      [{ ...d5Ok, reason: "TODO fix later please" }, /concrete justification/],
      [{ ...d5Ok, owner: " " }, /"owner" is required/],
      [{ ...d5Ok, files: undefined }, /needs either "files"/],
      [{ ...d5Ok, files: undefined, file: "a.css", snippetHash: "abc" }, /needs either "files"/],
    ]) {
      assert.throws(() => parseWaivers({ waivers: [JSON.parse(JSON.stringify(bad))] }), re);
    }
    assert.deepEqual(parseWaivers({ waivers: [{ id: "dsaf/hardcoded-color", tier: "reflex", reason: "scorecard waiver", evidence: {} }] }), [], "D5: scorecard-shaped entries are not gate waivers");

    const d5Root = join(scratch, "d5");
    mkdirSync(join(d5Root, ".dsaf"), { recursive: true });
    mkdirSync(join(d5Root, ".git"), { recursive: true }); // the walk up from src/ stops at the repository root
    mkdirSync(join(d5Root, "src", "legacy"), { recursive: true });
    writeFileSync(join(d5Root, "src", "legacy", "a.css"), ".a {\n  color: #ff00aa;\n}\n");
    const d5Write = (waivers) => writeFileSync(join(d5Root, ".dsaf", "waivers.json"), JSON.stringify({ waivers }));
    const d5Reflex = { file: "src/legacy/a.css", line: 2, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "hex" };
    const d5Floor = { file: "src/legacy/a.css", line: 1, ruleId: "dsaf/no-transition-all", tier: "floor", severity: "error", message: "floor" };
    const d5Other = { ...d5Reflex, file: "src/new.css" };
    const d5Run = (waivers, findings, opts = {}) => {
      d5Write(waivers);
      return applyCentralWaivers(findings, loadWaivers(join(d5Root, "src")), { today: "2026-06-15", ...opts });
    };
    assert.equal(loadWaivers(scratch), null, "D5: no waiver file means no waivers");
    // R14-gate-4: DSAF_* policy variables: unset and empty are fine, anything else must be valid.
    for (const ok of [{}, { DSAF_PROFILE: "" }, { DSAF_PROFILE: "strict", DSAF_MAX_FILE_BYTES: " 0 ", DSAF_FILE_TIMEOUT_MS: "2500" }, { DSAF_MAX_FILE_BYTES: "" }]) assert.doesNotThrow(() => assertEnvPolicy(ok));
    for (const [bad, why] of [
      [{ DSAF_PROFILE: "STRICT" }, /Invalid DSAF_PROFILE 'STRICT'/],
      [{ DSAF_PROFILE: "strict " }, /Invalid DSAF_PROFILE/],
      [{ DSAF_MAX_FILE_BYTES: "1MB" }, /Invalid DSAF_MAX_FILE_BYTES '1MB'/],
      [{ DSAF_FILE_TIMEOUT_MS: "-5" }, /Invalid DSAF_FILE_TIMEOUT_MS '-5'/],
      [{ DSAF_RUNTIME_TIMEOUT_MS: "30m" }, /Invalid DSAF_RUNTIME_TIMEOUT_MS '30m'/],
    ]) {
      assert.throws(() => assertEnvPolicy(bad), why, "R14-gate-4");
    }
    // R14-gate-2 (was "D5: SOURCE_DATE_EPOCH pins today"): the reproducible-build variable no longer moves the waiver clock.
    assert.equal(waiverToday({ SOURCE_DATE_EPOCH: "1781481600" }), new Date().toISOString().slice(0, 10), "R14-gate-2: SOURCE_DATE_EPOCH does not pin the waiver clock");
    assert.equal(waiverToday({ DSAF_TEST_TODAY: "2026-06-15" }), "2026-06-15", "R14-gate-2: the test pin");
    for (const bad of ["2026-02-30", "tomorrow", "1781481600"]) assert.throws(() => waiverToday({ DSAF_TEST_TODAY: bad }), /Invalid DSAF_TEST_TODAY/, "R14-gate-2: a bad pin is an error, not today");

    const d5Valid = d5Run([{ ...d5Ok, expires: "2026-07-01", ticket: "WEB-42" }], [d5Reflex, d5Other]);
    assert.deepEqual(d5Valid.active, [d5Other], "D5: the glob is matched from the directory that holds .dsaf/");
    assert.deepEqual(
      d5Valid.waived.map((w) => [w.ruleId, w.owner, w.expires, w.ticket, w.waiverSource]),
      [["dsaf/hardcoded-color", "web-platform", "2026-07-01", "WEB-42", ".dsaf/waivers.json"]],
      "D5: a waived finding carries owner, expires and ticket"
    );
    assert.deepEqual(d5Valid.summary, { waived: 1, expired: 0, expiringSoon: 1 }, "D5: 2026-07-01 is within 30 days of 2026-06-15");

    // R14-gate-70: an entry the gate rejects is not "expiring soon"; the count is the one of `dsaf waivers list`.
    const d5Gate = { ...d5Ok, rule: "dsaf/a11y-image-alt", expires: "2026-07-01", approvedBy: "design-lead" };
    const d5Soon = (entry, opts) => d5Run([entry], [d5Other], opts).summary.expiringSoon;
    assert.equal(d5Soon(d5Gate, { allowFloorWaivers: true }), 1, "R14-gate-70: accepted");
    assert.equal(d5Soon({ ...d5Gate, approvedBy: d5Gate.owner }, { allowFloorWaivers: true }), 0, "R14-gate-70: same approver and owner");
    assert.equal(d5Soon(d5Gate, {}), 0, "R14-gate-70: no allowFloorWaivers");
    assert.equal(d5Soon(d5Gate, { config: { rules: { "dsaf/a11y-image-alt": "warn" } } }), 1, "R14-gate-70: the config lowered the rule");

    const d5Expired = d5Run([{ ...d5Ok, expires: "2026-06-14", ticket: "WEB-42" }], [d5Reflex]);
    assert.deepEqual(d5Expired.summary, { waived: 0, expired: 1, expiringSoon: 0 });
    assert.equal(d5Expired.active[0], d5Reflex, "D5: an expired waiver no longer waives");
    assert.equal(d5Expired.active[1].ruleId, "dsaf/waiver-expired");
    assert.equal(d5Expired.active[1].tier, "reflex", "D5: an expired waiver warns; the finding it covered is what gates");
    assert.match(d5Expired.active[1].message, /expired on 2026-06-14 \(owner web-platform, ticket WEB-42\); 1 finding\(s\) it covered are active again/);
    assert.match(d5Run([{ ...d5Ok, expires: "2026-06-14" }], []).active[0].message, /matches no finding\. Delete the entry\./);
    assert.equal(d5Run([{ ...d5Ok, expires: "2026-06-15" }], [d5Reflex]).summary.waived, 1, "D5: a waiver is valid through its expires date");

    const d5FloorEntry = { ...d5Ok, rule: "dsaf/no-transition-all", approvedBy: "a11y-lead", expires: "2026-12-31" };
    assert.equal(d5Run([d5FloorEntry], [d5Floor], { allowFloorWaivers: true }).waived[0].approvedBy, "a11y-lead", "D5: approved, dated Floor exception under policy");
    assert.equal(MAX_FLOOR_WAIVER_DAYS, 365);
    assert.equal(d5Run([{ ...d5FloorEntry, expires: "2027-06-15" }], [d5Floor], { allowFloorWaivers: true }).waived.length, 1, "R14-gate-3: the last allowed day is accepted");
    assert.equal(d5Run([{ ...d5Ok, expires: "9999-12-31", approvedBy: "web-platform" }], [d5Reflex]).waived.length, 1, "R14-gate-3: the cap and the second-party rule are for Floor only");
    for (const [entry, allow, why] of [
      [d5FloorEntry, false, /allowFloorWaivers/],
      [{ ...d5FloorEntry, approvedBy: undefined }, true, /no "approvedBy"/],
      [{ ...d5FloorEntry, expires: undefined }, true, /no "expires"/],
      // R14-gate-3: a Floor exception ends within MAX_FLOOR_WAIVER_DAYS and is approved by someone other than its owner.
      [{ ...d5FloorEntry, expires: "9999-12-31" }, true, /more than 365 days away \(latest allowed today: 2027-06-15\)/],
      [{ ...d5FloorEntry, expires: "2027-06-16" }, true, /more than 365 days away/],
      [{ ...d5FloorEntry, approvedBy: " Web-Platform " }, true, /"approvedBy" is the same as its "owner"/],
    ]) {
      const r = d5Run([JSON.parse(JSON.stringify(entry))], [d5Floor], { allowFloorWaivers: allow });
      assert.equal(r.waived.length, 0);
      assert.deepEqual(r.active.map((f) => f.ruleId), ["dsaf/no-transition-all", "dsaf/floor-waiver-rejected"]);
      assert.match(r.active[1].message, why);
    }

    // C-02 / C-03 / C-04 / C-29: normalized tiers & ruleIds, waivers.dir containment, locked floor-waiver-rejected, custom/* waivers, ././ normalization
    {
      const upperFloor = { file: "src/legacy/a.css", line: 1, ruleId: "DSAF/NO-TRANSITION-ALL", tier: "FLOOR", severity: "error", message: "floor" };
      const c03UpperFloorRej = d5Run([d5FloorEntry], [upperFloor], { allowFloorWaivers: false });
      assert.equal(c03UpperFloorRej.waived.length, 0, "C-03: uppercase tier FLOOR must still trigger Floor gate");
      assert.deepEqual(c03UpperFloorRej.active.map((f) => f.ruleId), ["DSAF/NO-TRANSITION-ALL", "dsaf/floor-waiver-rejected"]);

      const upperReflex = { file: "src/legacy/a.css", line: 2, ruleId: "DSAF/HARDCODED-COLOR", tier: "REFLEX", severity: "warning", message: "hex" };
      const c03UpperMatch = d5Run([{ ...d5Ok, expires: "2026-07-01" }], [upperReflex]);
      assert.equal(c03UpperMatch.waived.length, 1, "C-03: uppercase ruleId must normalize and match waiver");

      const outsideFinding = { file: "../outside.css", line: 1, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "hex" };
      const c03Outside = d5Run([{ ...d5Ok, files: ["**"] }], [outsideFinding]);
      assert.equal(c03Outside.waived.length, 0, "C-03: findings escaping waivers.dir must never be waived");

      const c02Locked = d5Run([d5FloorEntry], [d5Floor], {
        allowFloorWaivers: false,
        config: { locked: ["allowFloorWaivers"], rules: { "dsaf/floor-waiver-rejected": "off" } },
      });
      assert.ok(c02Locked.active.some((f) => f.ruleId === "dsaf/floor-waiver-rejected"), "C-02: locked allowFloorWaivers blocks rules['dsaf/floor-waiver-rejected']: 'off'");

      const c04CustomEntry = { rule: "custom/no-ml", files: ["src/**"], reason: "migrating spacing utilities cleanly", owner: "ui-team" };
      assert.equal(parseWaivers({ waivers: [c04CustomEntry] }, ".dsaf/waivers.json", { customRules: [{ id: "custom/no-ml", level: "warn" }] }).length, 1, "C-04: parseWaivers accepts custom/* via opts.customRules");
      d5Write([c04CustomEntry]);
      assert.equal(loadWaivers(join(d5Root, "src"), { customRules: [{ id: "custom/no-ml", level: "warn" }] }).entries.length, 1, "C-04: loadWaivers accepts custom/* via opts.customRules");

      const c29MultiDot = parseWaivers({ waivers: [{ rule: "dsaf/hardcoded-color", file: "././src/legacy/a.css", snippetHash: waiverSnippetHash("  color: #ff00aa;"), reason: d5Ok.reason, owner: d5Ok.owner }] });
      assert.equal(c29MultiDot[0].file, "src/legacy/a.css", "C-29: strip all leading ./ prefixes");
    }

    const d5Hash = waiverSnippetHash("  color: #ff00aa;");
    const d5Snip = [{ rule: "dsaf/hardcoded-color", file: "src/legacy/a.css", snippetHash: `sha256:${d5Hash}`, reason: d5Ok.reason, owner: d5Ok.owner }];
    assert.equal(d5Run(d5Snip, [d5Reflex]).waived.length, 1, "D5: file + snippetHash waives the matching line");
    assert.equal(d5Run(d5Snip, [{ ...d5Reflex, line: 1 }]).waived.length, 0, "D5: file + snippetHash does not waive another line");
    {
      // Token rules reported every finding of a JSON token file on line 1 in earlier releases: a snippet waiver written then
      // (the hash of line 1) still waives that rule's findings now on their own lines; not other rules, not other files.
      writeFileSync(join(d5Root, "src", "legacy", "tokens.json"), '{\r\n  "color": {\r\n    "a": { "$type": "color", "$value": "#12" }\r\n  }\r\n}\r\n');
      const tokWaiver = (rule) => [{ rule, file: "src/legacy/tokens.json", snippetHash: waiverSnippetHash("{"), reason: "Legacy palette file is replaced next quarter", owner: d5Ok.owner }];
      const tokFinding = (ruleId, line) => ({ file: "src/legacy/tokens.json", line, ruleId, tier: "reflex", severity: "warning", message: "token" });
      assert.equal(d5Run(tokWaiver("dsaf/dtcg-legacy-key"), [tokFinding("dsaf/dtcg-legacy-key", 3)]).waived.length, 1, "a line-1 snippet waiver still covers a token rule now on its token's line");
      assert.equal(d5Run(tokWaiver("dsaf/hardcoded-color"), [tokFinding("dsaf/hardcoded-color", 3)]).waived.length, 0, "other rules keep exact line matching");
      const lineWaiver = [{ ...tokWaiver("dsaf/dtcg-legacy-key")[0], snippetHash: waiverSnippetHash('    "a": { "$type": "color", "$value": "#12" }') }];
      assert.equal(d5Run(lineWaiver, [tokFinding("dsaf/dtcg-legacy-key", 3)]).waived.length, 1, "a waiver on the token's own line matches");
      assert.equal(d5Run(lineWaiver, [tokFinding("dsaf/dtcg-legacy-key", 2)]).waived.length, 0, "and only that line");
    }

    writeFileSync(join(d5Root, ".dsaf", "waivers.json"), "{ not json");
    assert.throws(() => loadWaivers(d5Root), /cannot be read as JSON/);
    rmSync(join(d5Root, ".dsaf", "waivers.json"));
    writeFileSync(join(scratch, "d5-outside.json"), JSON.stringify({ waivers: [d5Ok] }));
    if (trySymlink(join(scratch, "d5-outside.json"), join(d5Root, ".dsaf", "waivers.json"), "file")) {
      assert.throws(() => loadWaivers(d5Root), /not a link/);
    }
  });

  section("r39", () => {
    // Round 39 (R38-A2-M1 Svelte bracketed directive in open markup cursor + R38-A2-L3 nested &:root vars-only masking):
    const r39Svelte = [
      "<div class:[&_svg]:ring-0={ok}>",
      "  /* 50% off",
      '  <video autoplay src="a.mp4" />',
      "</div>",
      '<div class:[&>span]:p-2={/* note */ ok ? [1, 2] : []}>// keep prose</div>',
    ].join("\n");
    const r39SvelteClean = stripCommentsPreservingLines(r39Svelte);
    assert.match(r39SvelteClean, /autoplay/, "R39 A2-M1: <video autoplay> after class:[&_svg] must not be blanked");
    assert.match(r39SvelteClean, /\/\/ keep prose/, "R39 A2-M1: prose after class:[&>span]={/* note */} must remain intact");
    assert.doesNotMatch(r39SvelteClean, /note/, "R39 A2-M1: JS comment inside directive expression must still be stripped");
    assert.equal(
      stripCommentsPreservingLines("const x = a < b[c & d]; // trailing"),
      "const x = a < b[c & d];            ",
      "R39 A2-M1: JS comparison with indexed bracket & must not trigger markup mode"
    );

    const r39NestedRoot = ":root {\n  --a: #111111;\n  &.dark {\n    --a: #222222;\n    color: #ff00aa;\n  }\n}";
    const r39MaskedRoot = stripTokenBlocksPreservingLines(r39NestedRoot);
    assert.doesNotMatch(r39MaskedRoot, /#222222/, "R39 A2-L3: --a inside :root &.dark must be masked");
    assert.match(r39MaskedRoot, /color: #ff00aa/, "R39 A2-L3: non-var color property inside :root &.dark must remain scannable");
  });

  section("r41+r42+r43+r44+r45+r46+r47", () => {
    // Round 41 (R40-A2-M6 symlink/.. lexical collapse prevention + R40-A2-L2 root artifact URI "." ):
    const r41Root = join(scratch, "r41-repo");
    const r41Out = join(scratch, "r41-outside");
    mkdirSync(join(r41Out, "sub"), { recursive: true });
    mkdirSync(r41Root, { recursive: true });
    writeFileSync(join(r41Out, "secret.txt"), "secret");
    const r41SymOk = trySymlink(join(r41Out, "sub"), join(r41Root, "sym"), "dir");
    if (r41SymOk) {
      assert.throws(
        () => assertPathWithinRoot(r41Root, `${r41Root}/sym/../secret.txt`),
        /escapes repository root/i,
        "R41 A2-M6: sym/.. must resolve symlink before collapsing .. and throw escape error"
      );
    }
    const r41Sarif = formatSarif(
      [{ ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", file: r41Root, line: 1, message: "msg" }],
      { repoRoot: r41Root }
    );
    assert.equal(
      r41Sarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
      ".",
      "R41 A2-L2: repoRoot artifactLocation.uri must be '.' rather than empty string"
    );

    // Round 42 (R41-A3-L2 preserve runtime http(s):// URIs in SARIF & GitHub annotations):
    const r42UrlFindings = [
      { ruleId: "dsaf/runtime-check-failed", tier: "floor", severity: "error", file: "http://127.0.0.1:3000/dashboard?tab=1", line: 1, message: "runtime fail" },
    ];
    const r42UrlSarif = formatSarif(r42UrlFindings, { repoRoot: r41Root });
    assert.equal(
      r42UrlSarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
      "http://127.0.0.1:3000/dashboard?tab=1",
      "R42 A3-L2: SARIF artifactLocation.uri must preserve runtime http:// URLs verbatim"
    );
    const r42UrlAnn = formatGithubAnnotations(r42UrlFindings, { repoRoot: r41Root });
    assert.match(r42UrlAnn, /file=http%3A\/\/127\.0\.0\.1%3A3000\/dashboard\?tab=1,/);

    // Round 43 (R42-A4-M1 alias/canonical ancestor check in assertWritableOutputTarget, R42-A4-M2 hasOwnProperty RULE_CATALOG, R42-A4-M3 finite integer lines, R42-A4-L4 ././ and file: URI):
    const r43AliasToRoot = join(scratch, "r43-alias-to-root");
    if (r41SymOk && trySymlink(r41Root, r43AliasToRoot, "dir")) {
      assert.throws(
        () => assertWritableOutputFile(join(r43AliasToRoot, "sym", "secret.txt"), "--sarif", { rootDir: r41Root }),
        /escapes repository root/i,
        "R43 A4-M1: symlink alias pointing into rootDir then escaping via internal symlink must throw"
      );
    }
    const r43ExtOut = assertWritableOutputFile(join(r41Out, "legit-ext.sarif"), "--sarif", { rootDir: r41Root });
    assert.ok(r43ExtOut.endsWith("legit-ext.sarif"));

    const r43ProtoRes = applyIgnores([{ ruleId: "constructor", line: 1, message: "proto" }], "", join(r41Root, "a.css"));
    assert.equal(r43ProtoRes.active[0].tier, "reflex", "R43 A4-M2: constructor ruleId must not inherit Object.prototype");
    const r43SarifMix = formatSarif(
      [
        { ruleId: "constructor", file: "././src/a.css", line: Infinity, message: "inf" },
        { ruleId: "dsaf/no-100vw", tier: "floor", severity: "error", file: pathToFileURL(join(r41Root, "sub", "b.css")).href, line: 3.9, message: "float" },
      ],
      { repoRoot: r41Root }
    );
    assert.equal(r43SarifMix.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, "src/a.css", "R43 A4-L4: strip repeated ./");
    assert.equal(r43SarifMix.runs[0].results[0].locations[0].physicalLocation.region.startLine, 1, "R43 A4-M3: Infinity line normalizes to 1");
    assert.equal(r43SarifMix.runs[0].results[1].locations[0].physicalLocation.artifactLocation.uri, "sub/b.css", "R43 A4-L4: file: URL inside repoRoot relativizes cleanly");
    assert.equal(r43SarifMix.runs[0].results[1].locations[0].physicalLocation.region.startLine, 3, "R43 A4-M3: float line floors to 3");
    const r43GhAnn = formatGithubAnnotations(
      [
        { ruleId: "custom/null-tier-check", tier: null, file: "././src/a.css", line: Infinity, severity: "error", message: "m" },
        { ruleId: "DSAF/NO-100VW", tier: null, file: "././src/a.css", line: Infinity, severity: "error", message: "m" },
      ],
      { repoRoot: r41Root }
    );
    assert.match(r43GhAnn, /file=src\/a\.css,line=1,title=custom\/null-tier-check::\[REFLEX\] m/);
    assert.match(r43GhAnn, /file=src\/a\.css,line=1,title=dsaf\/no-100vw::\[FLOOR\] m/);

    // Round 44 (A4-H1 case-insensitive ruleId/tier/Floor, A4-M2 SARIF blank ruleId/message, A4-L3 Windows drive URI, A4-L4 symlinked repoRoot missing child, A3-M2 brace boundary):
    const r44FloorRes = applyIgnores(
      [{ ruleId: "DSAF/NO-TRANSITION-ALL", tier: "reflex", severity: "warning", line: 2, message: "x" }],
      "/* dsaf-ignore dsaf/no-transition-all -- brand animation exception */\n.a { transition: all 0.2s; }",
      join(r41Root, "r44-floor.css")
    );
    assert.equal(r44FloorRes.active.length, 2, "R44 A4-H1: uppercase Floor ruleId downgraded to reflex must remain active + emit rejection");
    assert.equal(r44FloorRes.active[0].tier, "floor");
    assert.equal(r44FloorRes.active[0].severity, "error");
    assert.equal(r44FloorRes.active[1].ruleId, "dsaf/floor-waiver-rejected");
    const r44UpperCustomFloor = applyIgnores(
      [{ ruleId: "DSAF/OFF-GRID-SPACING", tier: "FLOOR", severity: "warning", line: 2, message: "13px" }],
      "/* dsaf-ignore dsaf/off-grid-spacing -- brand card optical margin */\n.a { padding: 13px; }",
      join(r41Root, "r44-upper-floor.css")
    );
    assert.equal(r44UpperCustomFloor.waived.length, 0, "R44 A4-H1: uppercase tier FLOOR must not waive");
    assert.equal(r44UpperCustomFloor.active[1]?.ruleId, "dsaf/floor-waiver-rejected");
    const r44EvalUpper = applyIgnores(
      [],
      "/* dsaf-ignore dsaf/off-grid-spacing -- intentional optical margin */\n.a { padding: 13px; }",
      join(r41Root, "r44-eval.css"),
      { evaluatedRules: new Set(["DSAF/OFF-GRID-SPACING"]), reportUnusedIgnores: true }
    );
    assert.equal(r44EvalUpper.unusedIgnores.length, 1, "R44 A4-H1: evaluatedRules matching must be case-insensitive");

    const r44SarifBlank = formatSarif(
      [
        { ruleId: "", message: "", file: "src/blank.css", line: 2 },
        { message: "", file: "src/undef.css", line: 4 },
      ],
      { repoRoot: r41Root }
    );
    assert.equal(r44SarifBlank.runs[0].results[0].ruleId, "dsaf/unknown");
    assert.equal(r44SarifBlank.runs[0].results[1].ruleId, "dsaf/unknown");
    assert.ok(r44SarifBlank.runs[0].results[0].message.text.length > 0);
    assert.ok(r44SarifBlank.runs[0].results[1].message.text.length > 0);
    assert.equal(r44SarifBlank.runs[0].tool.driver.rules.length, 1);
    assert.equal(r44SarifBlank.runs[0].tool.driver.rules[0].id, "dsaf/unknown");

    const r44SarifWin = formatSarif(
      [{ ruleId: "dsaf/off-grid-spacing", tier: "reflex", severity: "warning", file: "C:\\repo\\my file.css", line: 1, message: "win" }],
      { repoRoot: "/repo" }
    );
    assert.equal(
      r44SarifWin.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
      "file:" + "///C:/repo/my%20file.css",
      "R44 A4-L3: Windows path must preserve drive letter in POSIX URI on any host"
    );

    const r44SymMissingSarif = formatSarif(
      [{ ruleId: "dsaf/off-grid-spacing", tier: "reflex", severity: "warning", file: join(r41Root, "new-dir", "missing.css"), line: 1, message: "miss" }],
      { repoRoot: r43AliasToRoot }
    );
    assert.equal(
      r44SymMissingSarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
      "new-dir/missing.css",
      "R44 A4-L4: symlinked repoRoot must relativize nonexistent child under real root cleanly"
    );

    const r44BraceSrc = "} /* dsaf-ignore dsaf/off-grid-spacing -- spacing exception for card */\n.b { padding: 13px; }";
    const r44BraceRes = applyIgnores(
      [{ ruleId: "dsaf/off-grid-spacing", tier: "reflex", severity: "warning", line: 2, message: "13px" }],
      r44BraceSrc,
      join(r41Root, "r44-brace.css")
    );
    assert.equal(r44BraceRes.active.length, 1, "R44 A3-M2: closing brace before dsaf-ignore must stay inline and not waive line 2");

    const r44SelfJsxSrc = "{/* dsaf-ignore dsaf/off-grid-spacing -- spacing exception for card */}\n}\n<div style={{ padding: 13 }} />";
    const r44SelfJsxRes = applyIgnores(
      [{ ruleId: "dsaf/off-grid-spacing", tier: "reflex", severity: "warning", line: 3, message: "13px" }],
      r44SelfJsxSrc,
      join(r41Root, "r44-selfjsx.tsx")
    );
    assert.equal(r44SelfJsxRes.active.length, 1, "R44 A3-M2: self-contained {/* ... */} must not skip closing } on line 2");

    const r44NormalJsxSrc = "{/* dsaf-ignore dsaf/off-grid-spacing -- spacing exception for card */}\n<div style={{ padding: 13 }} />";
    const r44NormalJsxRes = applyIgnores(
      [{ ruleId: "dsaf/off-grid-spacing", tier: "reflex", severity: "warning", line: 2, message: "13px" }],
      r44NormalJsxSrc,
      join(r41Root, "r44-normaljsx.tsx")
    );
    assert.equal(r44NormalJsxRes.active.length, 0, "R44 A3-M2: standalone {/* ... */} must waive line 2");
    assert.equal(r44NormalJsxRes.waived.length, 1);

    // Round 45 (mixed-case RULE_CATALOG SARIF dedup/linking, Allman { } block non-escape, UNC backslash URI):
    const r45MixedCaseSarif = formatSarif(
      [
        { ruleId: "DSAF/NO-100VW", severity: "error", file: "a.css", line: 1, message: "bad1" },
        { ruleId: "dsaf/no-100vw", severity: "error", file: "b.css", line: 2, message: "bad2" },
      ],
      { repoRoot: r41Root }
    );
    assert.deepEqual(
      r45MixedCaseSarif.runs[0].tool.driver.rules.map((r) => r.id),
      ["dsaf/no-100vw"],
      "R45 A4-M1: mixed-case RULE_CATALOG IDs must dedup to single lowercase canonical rule"
    );
    assert.deepEqual(
      r45MixedCaseSarif.runs[0].results.map((r) => r.ruleId),
      ["dsaf/no-100vw", "dsaf/no-100vw"],
      "R45 A4-M1: SARIF results must match canonical driver.rules[].id"
    );

    const r45AllmanCss = [
      ".empty",
      "{",
      "  /* dsaf-ignore dsaf/off-grid-spacing -- unused ignore inside empty block */",
      "}",
      ".real { padding: 13px; }",
    ].join("\n");
    const r45AllmanRes = applyIgnores(
      [{ ruleId: "dsaf/off-grid-spacing", tier: "reflex", severity: "warning", line: 5, message: "13px" }],
      r45AllmanCss,
      join(r41Root, "r45-allman.css"),
      { reportUnusedIgnores: true }
    );
    assert.equal(r45AllmanRes.waived.length, 0, "R45 A4-L1: closed Allman { } block must not escape across } to waive next rule");
    assert.equal(r45AllmanRes.unusedIgnores.length, 1);
    assert.ok(r45AllmanRes.active.some((f) => f.ruleId === "dsaf/off-grid-spacing" && f.line === 5));

    const r45UncSarif = formatSarif(
      [{ ruleId: "dsaf/no-100vw", severity: "error", file: "\\\\server\\share\\my file.css", line: 1, message: "unc" }],
      { repoRoot: null }
    );
    assert.equal(
      r45UncSarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
      "file:" + "//server/share/my%20file.css",
      "R45 A4-L2: UNC backslash path must map to RFC 8089 UNC file URI on POSIX"
    );

    // Round 46 (A4-M3 Prettier brace + note/blank gap, A4-M4 stacked/adjacent JSX comments, non-JSX block, A4-L5 cat defaultLevel fallback):
    const r46GapNote = [
      "{",
      "  /* dsaf-ignore dsaf/important-override -- intentional demo override */",
      "}",
      "{/* regular note */}",
      '<div style={{ color: "red !important" }} />',
    ].join("\n");
    const r46GapNoteRes = applyIgnores(
      [{ ruleId: "dsaf/important-override", line: 5, message: "x" }],
      r46GapNote,
      join(r41Root, "r46-gapnote.tsx"),
      { reportUnusedIgnores: true }
    );
    assert.equal(r46GapNoteRes.waived.length, 1, "R46 A4-M3: Prettier JSX ignore before regular comment note must waive element");
    assert.equal(r46GapNoteRes.unusedIgnores.length, 0);

    const r46GapBlank = [
      "{",
      "  /* dsaf-ignore dsaf/important-override -- intentional demo override */",
      "}",
      "",
      '<div style={{ color: "red !important" }} />',
    ].join("\n");
    const r46GapBlankRes = applyIgnores(
      [{ ruleId: "dsaf/important-override", line: 5, message: "x" }],
      r46GapBlank,
      join(r41Root, "r46-gapblank.tsx"),
      { reportUnusedIgnores: true }
    );
    assert.equal(r46GapBlankRes.waived.length, 1, "R46 A4-M3: Prettier JSX ignore before blank line must waive element");
    assert.equal(r46GapBlankRes.unusedIgnores.length, 0);

    const r46StackedOne = [
      "{/* dsaf-ignore dsaf/important-override -- intentional demo override */",
      " /* dsaf-ignore dsaf/hardcoded-color -- intentional brand hex */}",
      '<div style={{ color: "#ff00aa !important" }} />',
    ].join("\n");
    const r46StackedOneRes = applyIgnores(
      [
        { ruleId: "dsaf/important-override", line: 3, message: "x" },
        { ruleId: "dsaf/hardcoded-color", line: 3, message: "y" },
      ],
      r46StackedOne,
      join(r41Root, "r46-stacked1.tsx"),
      { reportUnusedIgnores: true }
    );
    assert.equal(r46StackedOneRes.waived.length, 2, "R46 A4-M4: stacked ignores inside one multiline JSX brace container must waive both");
    assert.equal(r46StackedOneRes.unusedIgnores.length, 0);

    const r46AdjJsx = [
      "{/* dsaf-ignore dsaf/hardcoded-color -- intentional brand hex */} {/* note */}",
      '<div style={{ color: "#ff00aa" }} />',
    ].join("\n");
    const r46AdjJsxRes = applyIgnores(
      [{ ruleId: "dsaf/hardcoded-color", line: 2, message: "y" }],
      r46AdjJsx,
      join(r41Root, "r46-adj.tsx"),
      { reportUnusedIgnores: true }
    );
    assert.equal(r46AdjJsxRes.waived.length, 1, "R46 A4-M4: JSX ignore sharing line with sibling JSX comment must waive element");
    assert.equal(r46AdjJsxRes.unusedIgnores.length, 0);

    const r46NonJsxBlk = [
      "{",
      "  /* dsaf-ignore dsaf/hardcoded-color -- dead standalone block */",
      "}",
      "const S = styled.div`color: #ff00aa;`;",
    ].join("\n");
    const r46NonJsxRes = applyIgnores(
      [{ ruleId: "dsaf/hardcoded-color", line: 4, message: "y" }],
      r46NonJsxBlk,
      join(r41Root, "r46-nonjsx.tsx"),
      { reportUnusedIgnores: true }
    );
    assert.equal(r46NonJsxRes.waived.length, 0, "R46 A4-M4: non-JSX block } before const must not waive");
    assert.equal(r46NonJsxRes.unusedIgnores.length, 1);

    const r46DefaultLevelFindings = [
      { ruleId: "dsaf/no-100vw", file: "a.css", line: 1, message: "100vw" },
      { ruleId: "dsaf/semantic-orphan-var", file: "a.css", line: 2, message: "orphan" },
    ];
    const r46DefaultSarif = formatSarif(r46DefaultLevelFindings);
    assert.deepEqual(r46DefaultSarif.runs[0].results.map((r) => r.level), ["error", "note"], "R46 A4-L5: formatSarif must fall back to cat.defaultLevel");
    const r46DefaultGh = formatGithubAnnotations(r46DefaultLevelFindings);
    assert.match(r46DefaultGh, /^::error .*\[FLOOR\] 100vw/m);
    assert.match(r46DefaultGh, /^::notice .*\[FINISH\] orphan/m);

    const r46AstroMulti = [
      "---",
      "---",
      "{",
      "  /* dsaf-ignore dsaf/tailwind-arbitrary -- custom hero grid track width */",
      "}",
      '<div class="w-[317px]" />',
    ].join("\n");
    const r46AstroRes = applyIgnores(
      [{ ruleId: "dsaf/tailwind-arbitrary", line: 6, message: "w-[317px]" }],
      r46AstroMulti,
      join(r41Root, "r46-astro.astro"),
      { reportUnusedIgnores: true }
    );
    assert.equal(r46AstroRes.waived.length, 1, "R46: Astro multiline { /* dsaf-ignore */ } after --- frontmatter must waive element");
    assert.equal(r46AstroRes.unusedIgnores.length, 0);

    // Round 47 (A4-M2 same-line closeLine & trailing comma, A4-M3 intervening regular comment, A4-L5 empty annotation message fallback):
    const r47SameLineJsx = [
      "<>",
      "  {",
      "    /* dsaf-ignore dsaf/hardcoded-color -- same-line brand accent */",
      '  } <span style={{ color: "#ff00aa" }} />',
      "</>",
    ].join("\n");
    const r47SameLineRes = applyIgnores(
      [{ ruleId: "dsaf/hardcoded-color", line: 4, message: "hex" }],
      r47SameLineJsx,
      join(r41Root, "r47-sameline.tsx"),
      { reportUnusedIgnores: true }
    );
    assert.equal(r47SameLineRes.waived.length, 1, "R47 A4-M2: multiline { /* ignore */ } <span /> on close line must waive same line");
    assert.equal(r47SameLineRes.unusedIgnores.length, 0);

    const r47ObjAfter = [
      "const xs = [",
      "  {",
      "    /* dsaf-ignore dsaf/hardcoded-color -- object literal, not JSX */",
      "  },",
      "];",
      '<span style={{ color: "#ff00aa" }} />',
    ].join("\n");
    const r47ObjRes = applyIgnores(
      [{ ruleId: "dsaf/hardcoded-color", line: 6, message: "hex" }],
      r47ObjAfter,
      join(r41Root, "r47-obj.tsx"),
      { reportUnusedIgnores: true }
    );
    assert.equal(r47ObjRes.waived.length, 0, "R47 A4-M2: JS object literal }, must NOT waive later JSX");
    assert.equal(r47ObjRes.unusedIgnores.length, 1);

    const r47InterCss = [
      "/* dsaf-ignore dsaf/hardcoded-color -- brand gradient canvas fallback */",
      "/* regular note explaining exception */",
      ".a { color: #ff00aa; }",
    ].join("\n");
    const r47InterCssRes = applyIgnores(
      [{ ruleId: "dsaf/hardcoded-color", line: 3, message: "hex" }],
      r47InterCss,
      join(r41Root, "r47-inter.css"),
      { reportUnusedIgnores: true }
    );
    assert.equal(r47InterCssRes.waived.length, 1, "R47 A4-M3: intervening regular CSS comment must skip to next code line");
    assert.equal(r47InterCssRes.unusedIgnores.length, 0);

    const r47InterJs = [
      "// dsaf-ignore dsaf/hardcoded-color -- intentional brand canvas swatch",
      "// eslint-disable-next-line no-inline-styles",
      'const el = <div style={{ color: "#ff00aa" }} />;',
    ].join("\n");
    const r47InterJsRes = applyIgnores(
      [{ ruleId: "dsaf/hardcoded-color", line: 3, message: "hex" }],
      r47InterJs,
      join(r41Root, "r47-inter.tsx"),
      { reportUnusedIgnores: true }
    );
    assert.equal(r47InterJsRes.waived.length, 1, "R47 A4-M3: intervening regular JS line comment must skip to next code line");

    const r47InterHtml = [
      "<!-- dsaf-ignore dsaf/hardcoded-color -- hero SVG fallback tint -->",
      "<!-- regular HTML comment -->",
      '<div style="color: #ff00aa"></div>',
    ].join("\n");
    const r47InterHtmlRes = applyIgnores(
      [{ ruleId: "dsaf/hardcoded-color", line: 3, message: "hex" }],
      r47InterHtml,
      join(r41Root, "r47-inter.html"),
      { reportUnusedIgnores: true }
    );
    assert.equal(r47InterHtmlRes.waived.length, 1, "R47 A4-M3: intervening regular HTML comment must skip to next code line");

    const r47BlankSepCss = [
      "/* dsaf-ignore dsaf/hardcoded-color -- separated by blank line */",
      "",
      ".a { color: #ff00aa; }",
    ].join("\n");
    const r47BlankSepRes = applyIgnores(
      [{ ruleId: "dsaf/hardcoded-color", line: 3, message: "hex" }],
      r47BlankSepCss,
      join(r41Root, "r47-blank.css"),
      { reportUnusedIgnores: true }
    );
    assert.equal(r47BlankSepRes.waived.length, 0, "R47 A4-M3: blank line between CSS dsaf-ignore and target must still NOT waive");

    const r47EmptyMsgAnn = formatGithubAnnotations([{ file: "a.css", line: 3, ruleId: "dsaf/no-transition-all", message: "" }]);
    assert.ok(r47EmptyMsgAnn.includes("[FLOOR] ") && r47EmptyMsgAnn.trim().length > r47EmptyMsgAnn.indexOf("[FLOOR] ") + 8, "R47 A4-L5: formatGithubAnnotations must fall back to catalog shortDescription when message is empty");
  });

  section("r48", () => {
    // Round 48 regressions (A4-M1, A4-M2):
    const r48StackedSrc = [
      'export const S = ({ title }: any) => (',
      '  <div>',
      '    Hello {title}',
      '    {',
      '      /* dsaf-ignore dsaf/important-override -- first stacked rationale */',
      '    }',
      '    {',
      '      /* dsaf-ignore dsaf/hardcoded-color -- second stacked rationale */',
      '    }',
      '    <span style={{ color: "#ff00aa !important" }} />',
      '  </div>',
      ');',
    ].join("\n");
    const r48StackedDirs = parseInlineIgnores(r48StackedSrc, { filePath: "r48-stacked.tsx" });
    assert.equal(r48StackedDirs.length, 2, "R48 A4-M1: stacked multiline JSX containers after text/{title} must parse both directives");
    const r48StackedApplied = applyIgnores(
      [
        { file: "r48-stacked.tsx", line: 10, ruleId: "dsaf/important-override", tier: "reflex", severity: "warning", message: "!important" },
        { file: "r48-stacked.tsx", line: 10, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "#ff00aa" },
      ],
      r48StackedSrc,
      "r48-stacked.tsx",
      { reportUnusedIgnores: true }
    );
    assert.equal(r48StackedApplied.waived.length, 2);
    assert.equal(r48StackedApplied.active.length, 0);
    assert.equal(r48StackedApplied.unusedIgnores.length, 0);

    for (const [negLabel, negSrc] of [
      ["js-fn-block", 'function foo() {\n  /* dsaf-ignore dsaf/important-override -- non-jsx block container */\n}\n<div style={{ color: "red !important" }} />\n'],
      ["js-obj-lit", 'const obj = {\n  /* dsaf-ignore dsaf/important-override -- non-jsx object container */\n};\n<div style={{ color: "red !important" }} />\n'],
    ]) {
      const negApp = applyIgnores(
        [{ file: "r48-neg.tsx", line: 4, ruleId: "dsaf/important-override", tier: "reflex", severity: "warning", message: "!important" }],
        negSrc,
        "r48-neg.tsx",
        { reportUnusedIgnores: true }
      );
      assert.equal(negApp.waived.length, 0, `R48 A4-M1: ${negLabel} must remain rejected as non-JSX`);
    }

    const r48ImpCommented = extractImportantStyleSurfacePreservingLines('<div style={{ /* " */ color: "red !important" }} />', false);
    assert.match(r48ImpCommented, /!important/, "R48 A4-M2: /* \" */ comment inside style={{}} must not hide !important");
    const r48CmtCtx = scanMarkupContexts('<div>{/* } <video autoplay /> */}</div>', {});
    assert.equal(r48CmtCtx.openTags.some((t) => t.tag === "video"), false, "R48 A4-M2: '}' inside JSX comment must not close container and expose <video>");
    const r48MaskedRaw = maskProseAndDocStringsPreservingLines('/* <div> */ const x = "hello";', {});
    assert.match(r48MaskedRaw, /const x = /, "R48 A4-M2: maskProseAndDocStringsPreservingLines must strip raw comments before scanning JSX tags");
  });

  section("r49", () => {
    // Round 49 regressions (R49-A4-H1, R49-A4-M1, R49-A4-M2, R49-A4-L1):
    const r49ProseSrc = [
      'export function Card({ ok }: { ok: boolean }) {',
      '  return (',
      '    <div>',
      "      {ok && <p>It's broken</p>}",
      '    </div>',
      '  );',
      '}',
      '',
      'const badgeCls = "bg-[#ff00aa] p-[13px] transition-all outline-none";',
      'const Box = styled.div`color: #123456 !important;`;',
    ].join("\n");
    const r49Masked = maskProseAndDocStringsPreservingLines(r49ProseSrc, {});
    assert.match(r49Masked, /styled\.div`color: #123456 !important;`/, "R49 A4-H1: apostrophe inside {ok && <p>It's</p>} must not swallow downstream code in proseSpans");
    const r49PopSrc = [
      'export const Demo = () => (',
      '  <Popover',
      "    trigger={<span>It's open</span>}",
      '    style={{ color: "red !important" }}',
      '  >',
      '    <div style={{ color: "blue !important" }} />',
      '  </Popover>',
      ');',
    ].join("\n");
    const r49PopImp = extractImportantStyleSurfacePreservingLines(r49PopSrc, false);
    assert.equal((r49PopImp.match(/!important/gi) || []).length, 2, "R49 A4-H1: apostrophe inside trigger={<span>It's</span>} must not drop host style={{}}");
    const r49SvgSrc = [
      'export const A = ({ ok }: any) => (',
      '  <svg viewBox="0 0 24 24">',
      "    {ok && <text>It's</text>}",
      '    <path fill="#ff00aa" />',
      '  </svg>',
      ');',
      'export const C = () => <div><p>Don\'t</p><span style={{ color: "#123456" }} /></div>;',
      'export const B = () => <svg><path /></svg>;',
    ].join("\n");
    assert.equal(findSvgBlockRanges(r49SvgSrc).length, 2, "R49 A4-H1: findSvgBlockRanges must keep enclosing <svg> when child brace has apostrophe");

    const r49StackedSameLine = [
      '<div>',
      '  {',
      '    /* dsaf-ignore dsaf/important-override -- first valid rationale */',
      '  }',
      '  {',
      '    /* dsaf-ignore dsaf/hardcoded-color -- second valid rationale */',
      '  } <div style={{ color: "#ff00aa !important" }} />',
      '</div>',
    ].join("\n");
    const r49SameLineApp = applyIgnores(
      [
        { file: "r49-same.tsx", line: 7, ruleId: "dsaf/important-override", tier: "reflex", severity: "warning", message: "!important" },
        { file: "r49-same.tsx", line: 7, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "#ff00aa" },
      ],
      r49StackedSameLine,
      "r49-same.tsx",
      { reportUnusedIgnores: true }
    );
    assert.equal(r49SameLineApp.waived.length, 2, "R49 A4-M1: closing line with live JSX must receive stacked multiline waiver");
    assert.equal(r49SameLineApp.active.length, 0);
    assert.equal(r49SameLineApp.unusedIgnores.length, 0);

    const r49ScssUrl = [
      '<style lang="scss">.hero { background: url(https://cdn.example.com/bg.png); color: #ff00aa !important; }</style>',
      '<template>',
      '  <p>Route: /a // <button class="outline-none" /></p>',
      '</template>',
    ].join("\n");
    assert.equal(extractRealStyleBlocks(r49ScssUrl, null, { isMarkupSfc: true }).length, 1, "R49 A4-M2: unquoted url(https://...) in SCSS style must not swallow </style>");
    assert.match(extractImportantStyleSurfacePreservingLines(r49ScssUrl, false, { isMarkupSfc: true }), /!important/);
    assert.match(stripCommentsPreservingLines(r49ScssUrl), /outline-none/);

    assert.match(
      extractImportantStyleSurfacePreservingLines('<div style:--brandColor|important={x} />', false),
      /!important/,
      "R49 A4-L1: braced style directive with uppercase CSS variable must match case-insensitively"
    );
  });

  section("r50", () => {
    // Round 50 regressions (R50-A4-H1, R50-A4-M1, R50-A4-L1, R50-A2-M4):
    const r50VueUnclosed = '<template><style>.btn { outline: none; }</style><p>Unclosed {{ literal</p></template>\n';
    const r50VueCtx = scanMarkupContexts(r50VueUnclosed, { isMarkupSfc: true, mustacheExprs: true });
    assert.ok(r50VueCtx.proseSpans.every(([s0]) => s0 >= 0), "R50 A4-H1: unclosed {{ must never emit negative proseSpan start");
    assert.equal(extractRealStyleBlocks(r50VueUnclosed, r50VueCtx, { isMarkupSfc: true }).length, 1);
    const r50VueImp = extractImportantStyleSurfacePreservingLines(
      '<template><style>.btn { color: #ff00aa !important; }</style><p>Unclosed {{ literal</p></template>\n',
      false,
      { isMarkupSfc: true, mustacheExprs: true }
    );
    assert.match(r50VueImp, /!important/, "R50 A4-H1: unclosed {{ must not blank preceding <style> block");

    const r50SvelteUnclosed = '<style>.btn { color: #ff00aa !important; }</style><p>Unclosed { brace</p>\n';
    const r50SvelteCtx = scanMarkupContexts(r50SvelteUnclosed, { isMarkupSfc: true, braceExprs: true });
    assert.ok(r50SvelteCtx.proseSpans.every(([s0]) => s0 >= 0), "R50 A4-H1: unclosed { must never emit negative proseSpan start");
    assert.match(
      extractImportantStyleSurfacePreservingLines(r50SvelteUnclosed, false, { isMarkupSfc: true, braceExprs: true }),
      /!important/,
      "R50 A4-H1: unclosed { must not blank preceding <style> block"
    );

    const r50AstroVoid1 = '{show && <img src="/hero.png">} <div style={{ color: "#ff00aa !important" }} />\n';
    assert.match(
      extractImportantStyleSurfacePreservingLines(r50AstroVoid1, false, { isMarkupSfc: true, braceExprs: true }),
      /!important/,
      "R50 A4-M1: lowercase void <img> inside Astro brace expression must not swallow downstream code"
    );
    const r50AstroVoid2 = '{show && <div><img src="/hero.png"></div>} <div style={{ color: "#112233 !important" }} />\n';
    assert.match(
      extractImportantStyleSurfacePreservingLines(r50AstroVoid2, false, { isMarkupSfc: true, braceExprs: true }),
      /!important/,
      "R50 A4-M1: void <img> inside balanced <div> inside Astro brace expression must close properly"
    );
    const r50JsxLink = '{show && <Link href="/"><span>Home</span></Link>} <div style={{ color: "#112233 !important" }} />\n';
    assert.match(
      extractImportantStyleSurfacePreservingLines(r50JsxLink, false),
      /!important/,
      "R50 A4-M1: paired <Link> inside JSX brace expression must remain balanced"
    );

    const r50DirImp = '<div style:--my_accent|important="var(--c)" style:--_bg|important={val} />\n';
    assert.equal(
      (extractImportantStyleSurfacePreservingLines(r50DirImp, false, { isMarkupSfc: true, braceExprs: true }).match(/!important/g) || []).length,
      2,
      "R50 A4-L1: Svelte style:--my_accent|important and style:--_bg|important must emit !important"
    );

    const r50SxCss = extractImportantStyleSurfacePreservingLines(
      '<Box sx={{ color: "#ff00aa !important", "& #ace": { color: "var(--ink)" }, ["#cab"]: { color: "#112233" } }} css={{ background: "#223344" }} CSS={{ background: "#dead00" }} />\n',
      false
    );
    assert.match(r50SxCss, /#ff00aa/);
    assert.match(r50SxCss, /!important/);
    assert.match(r50SxCss, /#112233/);
    assert.match(r50SxCss, /#223344/);
    assert.doesNotMatch(r50SxCss, /#ace/);
    assert.doesNotMatch(r50SxCss, /#cab/);
    assert.doesNotMatch(r50SxCss, /#dead00/);
  });

  section("r51", () => {
    // Round 51 regressions (R51-A4-H1..H2, R51-A4-M1..M2, R51-A4-L1..L2 + isHtmlAttrAssign parity twin):
    for (const [label, head] of [
      ["<const T>", "export const id = <const T>(x: T) => x;"],
      ["<in T>", "type F = <in T>(x: T) => void;"],
      ["<out T>", "type G = <out T>(x: T) => T;"],
      ["<in out T>", "type H = <in out T>(x: T) => T;"],
    ]) {
      const src = [
        head,
        'const badgeCls = "bg-[#ff00aa]";',
        'const Box = styled.div`color: red !important;`;',
        '// dsaf-ignore dsaf/hardcoded-color -- valid brand fallback',
        'const ok = "#112233";',
        '// <div className="transition-all" />',
      ].join("\n") + "\n";
      assert.doesNotMatch(stripCommentsPreservingLines(src), /transition-all/, `R51 A4-H1: ${label} must not block trailing comment strip`);
      assert.match(maskProseAndDocStringsPreservingLines(src, {}), /bg-\[#ff00aa\]/, `R51 A4-H1: ${label} must not swallow trailing code into proseSpans`);
      assert.match(extractImportantStyleSurfacePreservingLines(src, false), /!important/, `R51 A4-H1: ${label} must preserve trailing styled.div !important`);
      assert.equal(parseInlineIgnores(src, { filePath: "r51-gen.tsx" }).length, 1, `R51 A4-H1: ${label} must keep trailing dsaf-ignore waiver`);
    }

    const r51AstroFm = [
      '---',
      'const el = <HTMLElement>document.getElementById("x");',
      '// <div className="transition-all" />',
      '// dsaf-ignore dsaf/hardcoded-color -- brand swatch fallback',
      'const fallback = "#ff00aa";',
      '---',
      '<div style="color: #ff00aa" />',
    ].join("\n") + "\n";
    assert.doesNotMatch(stripCommentsPreservingLines(r51AstroFm), /transition-all/, "R51 A4-H2: Astro frontmatter <HTMLElement> cast must not break comment stripping");
    assert.equal(parseInlineIgnores(r51AstroFm, { filePath: "Page.astro" }).length, 1, "R51 A4-H2: Astro frontmatter <HTMLElement> cast must not drop waivers");

    const r51ReturnSvg = 'export const Icon = () => { return<svg viewBox="0 0 24 24"><path fill="#ff00aa" /></svg>; };\n';
    assert.equal(findSvgBlockRanges(r51ReturnSvg).length, 1, "R51 A4-M1: return<svg> without space must be recognized");
    const r51ReturnDiv = 'export const Card = () => { return<div title="#112233" style={{ color: "red !important" }}><p>Hi</p></div>; };\n';
    assert.match(extractImportantStyleSurfacePreservingLines(r51ReturnDiv, false), /!important/, "R51 A4-M1: return<div> without space must expose root style={{}}");
    assert.doesNotMatch(maskProseAndDocStringsPreservingLines(r51ReturnDiv, {}), /#112233/, "R51 A4-M1: return<div> without space must mask title doc attr");

    const r51AstroVoidExpr = '{(() => { const icon = <img src="/a.png">; const hex = "#ff00aa"; return <div style={{ color: hex }} />; })()}\n';
    assert.match(
      maskProseAndDocStringsPreservingLines(r51AstroVoidExpr, { isMarkupSfc: true, braceExprs: true }),
      /const hex = "#ff00aa"/,
      "R51 A4-M2: void <img> inside Astro expression must not turn subsequent JS into prose"
    );
    const r51HtmlNestedScript = [
      '<html><body><script>',
      'const Box = styled.div`',
      '  /* dsaf-ignore dsaf/important-override -- host theme cascade */',
      '  color: red !important;',
      '`;',
      '</script></body></html>',
    ].join("\n") + "\n";
    assert.equal(parseInlineIgnores(r51HtmlNestedScript, { filePath: "index.html" }).length, 1, "R51 A4-M2: nested <script> inside HTML markup must preserve CSS-in-JS waivers");

    const r51MultilineText = [
      'export const App = () => (',
      '  <div>',
      '    {',
      '      /* dsaf-ignore dsaf/hardcoded-color -- brand swatch fallback */',
      '    }',
      '    Hello <span style={{ color: "#ff00aa" }} />',
      '  </div>',
      ');',
    ].join("\n") + "\n";
    const r51MultilineApp = applyIgnores(
      [{ file: "r51-text.tsx", line: 6, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "#ff00aa" }],
      r51MultilineText,
      "r51-text.tsx",
      { reportUnusedIgnores: true }
    );
    assert.equal(r51MultilineApp.waived.length, 1, "R51 A4-L1: multiline JSX ignore container must waive line starting with text before JSX");
    assert.equal(r51MultilineApp.unusedIgnores.length, 0);

    const r51SvgCmt = '<svg viewBox="0 0 24 24"><!-- </svg> --><path fill="#ff00aa" /></svg>';
    const r51SvgRanges = findSvgBlockRanges(r51SvgCmt);
    assert.equal(r51SvgRanges.length, 1);
    assert.equal(r51SvgRanges[0].end, r51SvgCmt.length, "R51 A4-L2: findSvgBlockRanges must ignore </svg> inside HTML comments");

    const r51GenericArrowAttr = '<Table<(r: Row) => string>\n  a="line1\n  line2" // <div className="transition-all" />\n/>\n';
    assert.doesNotMatch(stripCommentsPreservingLines(r51GenericArrowAttr), /transition-all/, "R51 A3-M3 parity: isHtmlAttrAssign must keep genericDepth on => inside generic type args");
  });

  section("r52", () => {
    // Round 52 regressions (R52-A4-H1..H3, R52-A4-M1..M3):
    const r52SingleQSrc = [
      "const html = '<b>// not comment</b>';",
      "const eq = 'a='; // real strip",
      "return '90s <b>'; // strip me",
      "<p>The '90s</p><span title='ok'>// prose-after</span>",
    ].join("\n") + "\n";
    const r52SingleQRes = scanCommentsPreservingLines(r52SingleQSrc, false, { collectStringSpans: true });
    assert.match(r52SingleQRes.cleaned, /\/\/ not comment/, "R52 A4-H1: single-quoted JS string with <> must preserve inner //");
    assert.doesNotMatch(r52SingleQRes.cleaned, /real strip/, "R52 A4-H1: comment after 'a=' must be stripped");
    assert.doesNotMatch(r52SingleQRes.cleaned, /strip me/, "R52 A4-H1: return '90s <b>' must close and strip trailing //");
    assert.ok(
      r52SingleQRes.stringSpans.some(([a, b]) => r52SingleQSrc.slice(a, b) === "'<b>// not comment</b>'"),
      "R52 A4-H1: single-quoted JS string containing <> must be recorded in stringSpans"
    );
    assert.ok(
      r52SingleQRes.stringSpans.some(([a, b]) => r52SingleQSrc.slice(a, b) === "'a='"),
      "R52 A4-H1: single-quoted JS string ending with = must be recorded in stringSpans"
    );

    const r52LtCompareCtx = scanMarkupContexts("if (i <len + 1) { ok(); }\nconst ok = a > 0;\nconst x = 'keep';\n");
    assert.equal(r52LtCompareCtx.openTags.length, 0, "R52 A4-H2: 'if (i <len + 1)' comparison must NOT parse as open JSX <len>");
    assert.equal(r52LtCompareCtx.proseSpans.length, 0, "R52 A4-H2: comparison must NOT leak following JS into proseSpans");
    assert.equal(r52LtCompareCtx.jsStringSpans.length, 1, "R52 A4-H2: subsequent JS string must still be tracked");
    const r52ReturnCmtJsx = scanMarkupContexts("return /* jsx below */ <div>hi</div>;\n");
    assert.equal(r52ReturnCmtJsx.openTags.length, 1, "R52 A4-H2: return /* c */ <div> must still allow JSX open tag");

    const r52SvelteDir = '<div class:[&>svg]:p-2={ok} title="line1\n// keep inside attr\nline2" />\n';
    assert.match(
      scanCommentsPreservingLines(r52SvelteDir, false, { collectStringSpans: true }).cleaned,
      /\/\/ keep inside attr/,
      "R52 A4-H3: Svelte bracketed directive class:[&>svg]:p-2 must not desync multiline attr quote"
    );

    const r52SfcBraceCtx = scanMarkupContexts('<Table<Row> data={rows} />\n<Card header={<p>Don\'t</p>} />\n', { isMarkupSfc: true, braceExprs: true });
    assert.equal(r52SfcBraceCtx.openTags.length, 3, "R52 A4-M1: SFC with braceExprs:true must parse generic <Table<Row> and JSX <p> inside expr");
    assert.equal(r52SfcBraceCtx.jsStringSpans.length, 0, "R52 A4-M1: apostrophe inside Astro/Svelte JSX child expr must stay prose");

    const r52HtmlSpoofIgnores = parseInlineIgnores("Docs: css`/* dsaf-ignore dsaf/hardcoded-color -- spoof */\n`\n<div style='color:#ff00aa'></div>\n", { filePath: "page.html" });
    assert.equal(r52HtmlSpoofIgnores.length, 0, "R52 A4-M2: css`` inside HTML prose must NOT produce dsaf-ignore directives");
    const r52SvelteProseSpoof = parseInlineIgnores("<p>css`/* dsaf-ignore dsaf/hardcoded-color -- spoof */\n`</p>\n", { filePath: "Comp.svelte" });
    assert.equal(r52SvelteProseSpoof.length, 0, "R52 A4-M2: css`` inside Svelte prose must NOT produce dsaf-ignore directives");
    const r52SvelteScriptOk = parseInlineIgnores("<script>\nconst s = css`/* dsaf-ignore dsaf/hardcoded-color -- valid token */\ncolor: #ff00aa;`;\n</script>\n", { filePath: "Comp.svelte" });
    assert.equal(r52SvelteScriptOk.length, 1, "R52 A4-M2: css`` inside Svelte <script> must still honor waiver");

    const r52HtmlSvgSrc = '<svg><text>Set {a</text></svg><style>.a { color: #ff00aa; }</style>';
    const r52HtmlSvgRanges = findSvgBlockRanges(r52HtmlSvgSrc, { isMarkupSfc: true, braceExprs: false });
    assert.equal(r52HtmlSvgRanges.length, 1);
    assert.equal(r52HtmlSvgRanges[0].end, r52HtmlSvgSrc.indexOf("<style>"), "R52 A4-M3: SVG in HTML must not treat text '{' as brace expr");
  });

  section("r53", () => {
    // Round 53 regressions (R53 #4/#6/#7/#8/#9):
    const r53CssInJsSrc = [
      "const Card = styled.div`",
      "  /* --fake-token: #ff00aa; ${helper} */",
      "  --card-bg: /* inner ) ; } ${expr} */ #abcdef;",
      "  color: #112233;",
      "`;",
    ].join("\n") + "\n";
    const r53CssInJsBlanked = blankStyledTemplateCustomPropsPreservingLines(r53CssInJsSrc);
    assert.match(r53CssInJsBlanked, /color: #112233;/, "R53 #6: real color after --card-bg with /* ; } */ comment must stay visible");
    assert.doesNotMatch(r53CssInJsBlanked, /#abcdef;/, "R53 #6: --card-bg value after /* ) ; } */ comment must be fully blanked");
    assert.match(r53CssInJsBlanked, /\/\* --fake-token:/, "R53 #6: custom-prop-like text inside CSS block comment must be skipped cleanly");

    const r53ProseDq = '<>\n  <p>Say "hi</p>\n  <p>Line "two</p><button className="outline-none" />\n</>\n';
    const r53ProseDqClean = stripCommentsPreservingLines(r53ProseDq);
    assert.match(r53ProseDqClean, /className="outline-none"/, "R53 #7: unclosed double quote in open markup prose must not eat sibling button");
    assert.equal(computeJsOuterStringSpans('<p>Say "hi</p><button onClick={() => {}} />\n').length, 0, "R53 #7: open markup double quote must not emit jsStringSpan");
    const r53ProseSq = '<p>Say \'hi</p><button className="outline-none" />\n';
    assert.match(stripCommentsPreservingLines(r53ProseSq), /className="outline-none"/, "R53 #7: single quote in open markup prose must not eat sibling button");
    assert.equal(computeJsOuterStringSpans('<p>Say \'hi</p><button onClick={() => {}} />\n').length, 0, "R53 #7: open markup single quote must not emit jsStringSpan");
    assert.deepEqual(
      computeJsOuterStringSpans(r53ProseSq).map(([a, b]) => r53ProseSq.slice(a, b)),
      ['"outline-none"'],
      "R53 #7: only button attribute quote should emit stringSpan after open markup single quote"
    );

    const r53SvgScriptSrc = '<svg><script>const x = "</svg>";</script><path fill="#ff00aa" /></svg><style>.a{}</style>';
    const r53SvgScriptRanges = findSvgBlockRanges(r53SvgScriptSrc);
    assert.equal(r53SvgScriptRanges.length, 1);
    assert.equal(r53SvgScriptRanges[0].end, r53SvgScriptSrc.indexOf("<style>"), "R53 #8: <script> inside <svg> must ignore quoted </svg>");
    const r53SvgStyleSrc = '<svg><g><style>.x::after { content: "</svg>"; } /* </svg> */</style></g><rect /></svg>';
    const r53SvgStyleRanges = findSvgBlockRanges(r53SvgStyleSrc);
    assert.equal(r53SvgStyleRanges.length, 1);
    assert.equal(r53SvgStyleRanges[0].end, r53SvgStyleSrc.length, "R53 #8: nested <style> inside <svg> must ignore </svg> in CSS string/comment");

    const r53TsxUnmatchedBrace = 'return (\n  <svg><text>Set {a</text></svg>\n  <div>Visit //share <button className="outline-none" /></div>\n);\n';
    const r53TsxClean = stripCommentsPreservingLines(r53TsxUnmatchedBrace);
    assert.match(r53TsxClean, /\/\/share <button className="outline-none" \/>/, "R53 #9: TSX {a before </text> must stop on unmatched close tag and preserve //share");

    const r53HtmlSrc = [
      "<svg><text>Set {a</text></svg>",
      "Hello // keep-top-html",
      '<div>Visit //share \'keep\' "keep" <button class="outline-none" /></div>',
      "<script>// strip-html-js\nconst s = css`/* dsaf-ignore dsaf/hardcoded-color -- valid waiver */\n`;</script>",
    ].join("\n") + "\n";
    const r53HtmlClean = stripCommentsPreservingLines(r53HtmlSrc, { isMarkupSfc: true, braceExprs: false });
    assert.match(r53HtmlClean, /Hello \/\/ keep-top-html/, "R53 #9/#4: HTML top-level SFC prose must preserve //");
    assert.match(r53HtmlClean, /Visit \/\/share/, "R53 #9/#4: HTML {a in <svg><text> must preserve //share");
    assert.doesNotMatch(r53HtmlClean, /strip-html-js/, "R53 #9/#4: HTML <script> JS comment must still be stripped");
    assert.equal(
      parseInlineIgnores('<p>css`/* dsaf-ignore dsaf/hardcoded-color -- spoof */\n`</p>\n// dsaf-ignore dsaf/focus-outline -- spoof\n', { filePath: "page.html" }).length,
      0,
      "R53 #4: parseInlineIgnores must respect open HTML prose"
    );

    const r53VueSrc = "<template><p>Set {a and {{ b</p><p>{{ ok ? '// strip-vue' : 'ok' }} // keep-vue</p></template>\n";
    const r53VueClean = stripCommentsPreservingLines(r53VueSrc, { isMarkupSfc: true, braceExprs: false, mustacheExprs: true });
    assert.match(r53VueClean, /\/\/ keep-vue/, "R53 #4: Vue open template prose must preserve // keep-vue");
    assert.match(r53VueClean, /'\/\/ strip-vue'/, "R53 #4: Vue mustache string literal must be preserved");

    const r53SvelteSrc = "<p>Set {a</p><p>Visit // keep-svelte</p><script>import'react'; // strip-svelte</script>\n";
    const r53SvelteClean = stripCommentsPreservingLines(r53SvelteSrc, { isMarkupSfc: true, braceExprs: true });
    assert.match(r53SvelteClean, /\/\/ keep-svelte/, "R53 #4: Svelte {a unmatched prose must preserve // keep-svelte");
    assert.doesNotMatch(r53SvelteClean, /strip-svelte/, "R53 #4: Svelte <script> import'react' must not look like contraction and break trailing //");

    const r53AstroSrc = "---\nconst s = 'x // keep-fm';\n// strip-fm\n---\n<p>Visit // keep-astro</p>\n";
    const r53AstroClean = stripCommentsPreservingLines(r53AstroSrc, { isMarkupSfc: true, braceExprs: true });
    assert.doesNotMatch(r53AstroClean, /strip-fm/, "R53 #4: Astro frontmatter JS comment must be stripped");
    assert.match(r53AstroClean, /\/\/ keep-fm/, "R53 #4: Astro frontmatter string literal must be preserved");
    assert.match(r53AstroClean, /\/\/ keep-astro/, "R53 #4: Astro body prose // must be preserved");
  });

  section("r54", () => {
    // Round 54 regressions (#1/#2/#8 helpers + #10 + #11 + #14 + #15):
    const r54FlushRes = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { exitAfterStdoutFlush } from ${JSON.stringify(pathToFileURL(fileURLToPath(CI_REPORT_MODULE_URL)).href)}; process.stdout.write("x".repeat(512 * 1024)); exitAfterStdoutFlush(1);`,
      ],
      { encoding: "utf8", maxBuffer: 2 * 1024 * 1024 }
    );
    assert.equal(r54FlushRes.status, 1, "R54 #1/#2: exitAfterStdoutFlush must preserve exit code 1");
    assert.equal(r54FlushRes.stdout.length, 512 * 1024, "R54 #1/#2: exitAfterStdoutFlush must drain 512 KiB stdout without 64 KiB truncation");

    const r54VueAnd = '<template><div :style="ok && { padding: \'13px\' }" /></template>\n';
    const r54VueAndSpans = computeMarkupJsOuterStringSpans(r54VueAnd, { isMarkupSfc: true, braceExprs: false, mustacheExprs: true });
    assert.deepEqual(
      r54VueAndSpans.map(([a, b]) => r54VueAnd.slice(a, b)),
      ["'13px'"],
      "R54 #10: Vue :style with && must preserve inner JS string spans"
    );
    const r54VueTernary = '<template><div :style="count > 0 ? { \'--a\': \'#fff\' } : {}" /><p title="abc">hi</p></template>\n';
    const r54VueTernarySpans = computeMarkupJsOuterStringSpans(r54VueTernary, { isMarkupSfc: true, braceExprs: false, mustacheExprs: true });
    assert.deepEqual(
      r54VueTernarySpans.map(([a, b]) => r54VueTernary.slice(a, b)),
      ["'--a'", "'#fff'", '"abc"'],
      "R54 #10: Vue :style with > and ? must preserve inner JS string spans and sibling attributes"
    );

    const r54SvgFn = "export function C() {\n  return (\n    <div>\n      <svg><text>Set {a</text><path fill=\"#ff00aa\" /></svg>\n      <div style={{ color: \"#123456\" }} />\n    </div>\n  );\n}\n// </svg>\n";
    const r54SvgRanges = findSvgBlockRanges(r54SvgFn);
    assert.equal(r54SvgRanges.length, 1, "R54 #11: <svg><text>Set {a</text> inside TSX component must still close </svg>");
    assert.equal(r54SvgRanges[0].end, r54SvgFn.indexOf("</svg>") + 6, "R54 #11: SVG range must not swallow sibling <div>");

    const r54ForAwait1 = 'for await (const x of items) /foo`bar/.test(x);\n// <div className="transition-all" />\n';
    const r54ForAwait2 = 'for await (const x of items) !/foo`bar/.test(x);\n// <div className="transition-all" />\n';
    assert.doesNotMatch(stripCommentsPreservingLines(r54ForAwait1), /transition-all/, "R54 #14: for await (...) /.../ must strip trailing comment");
    assert.doesNotMatch(stripCommentsPreservingLines(r54ForAwait2), /transition-all/, "R54 #14: for await (...) !/.../ must strip trailing comment");

    const r54ArrowCmtRegex = 'const f = () => /* c */ /"/g; // <div className="transition-all" />\n';
    assert.doesNotMatch(stripCommentsPreservingLines(r54ArrowCmtRegex), /transition-all/, "R54 #15: => /* c */ /\"/g must parse regex and strip trailing //");
    assert.equal(computeJsOuterStringSpans('function f() { return /* c */ /"a"/.test(x); }\n').length, 0, "R54 #15: return /* c */ /\"a\"/ must not emit stringSpan");
  });

  section("r55", () => {
    // Round 55 (#1, #2, #10, #11, #12, #13, #18):
    const r55ProseBraceVue = "<p>Set {a</p>\n<div :style=\"{\n  // keep\n  padding: '13px'\n}\" />\n";
    const r55VueOpts = { isMarkupSfc: true, braceExprs: false, mustacheExprs: true };
    assert.match(stripCommentsPreservingLines(r55ProseBraceVue, r55VueOpts), /\/\/ keep/, "R55 #1: '{' in HTML/Vue prose must not break :style multiline attr");
    assert.deepEqual(
      computeMarkupJsOuterStringSpans(r55ProseBraceVue, r55VueOpts).map(([a, b]) => r55ProseBraceVue.slice(a, b)),
      ["'13px'"],
      "R55 #1: Vue :style must emit single non-duplicated JS span after prose '{'"
    );
    assert.equal(
      parseInlineIgnores('<p>Set {a</p>\n<div class="a\n/* dsaf-ignore dsaf/off-grid-spacing -- spoof inside attr */\n" />\n', { filePath: "Comp.vue" }).length,
      0,
      "R55 #1: spoofed waiver inside multiline attr after prose '{' must be rejected"
    );

    const r55ArrWith1 = "const x = arr.with(0, 1) / fn(`a / b`);\n// <div className=\"transition-all\" />\n";
    const r55ArrWith2 = "const y = arr.\n  with(0, 1) / fn(`a / b`);\n// <div className=\"transition-all\" />\n";
    const r55ArrWith3 = "const z = obj.with(0, 1)!/fn(`a/b`);\n// <div className=\"transition-all\" />\n";
    assert.doesNotMatch(stripCommentsPreservingLines(r55ArrWith1), /transition-all/, "R55 #2: arr.with(...) / ... must strip trailing comment");
    assert.doesNotMatch(stripCommentsPreservingLines(r55ArrWith2), /transition-all/, "R55 #2: arr.\\nwith(...) / ... must strip trailing comment");
    assert.doesNotMatch(stripCommentsPreservingLines(r55ArrWith3), /transition-all/, "R55 #2: obj.with(...)!/... must strip trailing comment");

    const r55OpenProseSlash = "<p>Path: / [a <!-- <video autoplay> -->] /</p>\n";
    assert.doesNotMatch(
      stripCommentsPreservingLines(r55OpenProseSlash, { isMarkupSfc: true, braceExprs: false }),
      /<video/,
      "R55 #10: slash + bracket in open markup prose must not swallow HTML comment"
    );

    for (const [lbl, src] of [
      ["block-comment", "const x = foo! /* div */ / fn(`a / b`);\n// <div className=\"transition-all\" />\n"],
      ["newline", "const x = foo!\n  / fn(`a / b`);\n// <div className=\"transition-all\" />\n"],
      ["line-comment", "const x = foo! // div\n  / fn(`a / b`);\n// <div className=\"transition-all\" />\n"],
    ]) {
      assert.doesNotMatch(stripCommentsPreservingLines(src), /transition-all/, `R55 #11: TS non-null bang separated by ${lbl} must strip trailing comment`);
    }

    const r55EscTpl1 = "const B = styled.div`.a\\\\\\'b\\\\\\' { /* color: #ff00aa; */ color: var(--fg); }`;";
    assert.doesNotMatch(stripCssCommentsInTemplatePreservingLines(r55EscTpl1), /#ff00aa/, "R55 #12: escaped quote before /* */ in CSS-in-JS must still strip comment");
    assert.match(maskCssQuotedStringsInTemplatePreservingLines(r55EscTpl1, " "), /var\(--fg\)/, "R55 #12: escaped quote must not mask var(--fg)");
    const r55EscTpl2 = "const C = styled.div`.a\\\\\\'b { --x: #123456; color: #ff00aa; }`;";
    const r55EscBlanked = blankStyledTemplateCustomPropsPreservingLines(r55EscTpl2);
    assert.doesNotMatch(r55EscBlanked, /#123456/, "R55 #12: --x custom prop after escaped quote must blank");
    assert.match(r55EscBlanked, /color: #ff00aa;/, "R55 #12: regular color decl after --x must remain");
    const r55EscTpl3 = "const D = styled.div`.a\\\\\\'b { color: #ff00aa; } /* dsaf-ignore dsaf/hardcoded-color -- brand asterisk fallback */`;\n";
    assert.equal(parseInlineIgnores(r55EscTpl3, { filePath: "Comp.tsx" }).length, 1, "R55 #12: waiver after escaped quote in CSS-in-JS must stay active");

    const r55JsxCmtRegex = [
      "export const A = () => (",
      "  <div>",
      "    {(() => {",
      "      // <video autoplay />",
      "      const a = 1",
      "      return /* c */ /`/.test(x)",
      "    })()}",
      "  </div>",
      ");",
    ].join("\n") + "\n";
    const r55JsxCmtClean = stripCommentsPreservingLines(r55JsxCmtRegex);
    assert.doesNotMatch(r55JsxCmtClean, /autoplay/, "R55 #13: { return /* c */ /`/ } inside JSX expr must strip inner comments");
    assert.doesNotMatch(r55JsxCmtClean, /\/\* c \*\//, "R55 #13: inner /* c */ before regex must be stripped");

    const r55GenTagged = "const q = gql<User> `\n  return <div>\n`;\n// <div className=\"transition-all\" />\n";
    assert.doesNotMatch(stripCommentsPreservingLines(r55GenTagged), /transition-all/, "R55 #18: generic tagged template with space before backtick must not open JSX <div>");
  });

  section("r56", () => {
    // R56 A4-H1: PascalCase <Link>/<Input> are NOT HTML void tags
    const r56Link = '<Link href="/x">/* text <div className="transition-all" /> */</Link>\n';
    assert.match(stripCommentsPreservingLines(r56Link), /transition-all/, "R56 A4-H1: PascalCase <Link> must push onto JSX stack");
    const r56InputOpenClose = '<Input>/* text <div className="transition-all" /> */</Input>\n';
    assert.match(stripCommentsPreservingLines(r56InputOpenClose), /transition-all/, "R56 A4-H1: non-self-closing <Input>...</Input> must push onto JSX stack");
    const r56InputSelfClose = '<Input placeholder="hi" /> /* real js comment <div className="transition-all" /> */\nconst z = 1;\n';
    assert.doesNotMatch(stripCommentsPreservingLines(r56InputSelfClose), /transition-all/, "R56 A4-H1: self-closing <Input /> leaves JS comment active");

    // R56 A4-H2: single/multiline block comments before template literal & >=24-char block comment in JSX expr
    const r56Tpl1 = "const a = /* c */ `hello ${/* x */ 1} // keep`;\n// strip_me\n";
    const r56Tpl1Out = stripCommentsPreservingLines(r56Tpl1);
    assert.match(r56Tpl1Out, /\/\/ keep/, "R56 A4-H2 #1: /* c */ before backtick must allow template literal");
    assert.doesNotMatch(r56Tpl1Out, /strip_me/, "R56 A4-H2 #1: trailing line comment must still be stripped");
    const r56Tpl2 = "const b = /* multi\n   line */ `world // keep2`;\n// strip_me2\n";
    assert.match(stripCommentsPreservingLines(r56Tpl2), /\/\/ keep2/, "R56 A4-H2 #2: multiline block comment before backtick must allow template literal");
    assert.doesNotMatch(stripCommentsPreservingLines(r56Tpl2), /strip_me2/, "R56 A4-H2 #2: line comment after multiline-commented template must strip");
    const r56JsxLongComment = "const c = <div>{ /* comment longer than 24 chars */ `keep3 // inner` }</div>; // strip3\n";
    assert.match(stripCommentsPreservingLines(r56JsxLongComment), /keep3 \/\/ inner/, "R56 A4-H2 #3: long block comment inside JSX expr before template");
    assert.doesNotMatch(stripCommentsPreservingLines(r56JsxLongComment), /strip3/, "R56 A4-H2 #3: tail comment after JSX expr");

    // R56 A4-M3: comparison before `<len)` and escaped quotes must not fake HTML attr assignment
    const r56M3 = 'if (i <len) foo(\\"ok\\");\nconst s = "a // keep4";\n// strip4\n';
    assert.match(stripCommentsPreservingLines(r56M3), /a \/\/ keep4/, "R56 A4-M3: `if (i <len) foo(\\\"ok\\\")` must not misdetect HTML attr");
    assert.doesNotMatch(stripCommentsPreservingLines(r56M3), /strip4/, "R56 A4-M3: trailing comment after string must still strip");

    // R56 A4-M4: JS regex `/<!--/` before `// -->` must not trigger HTML comment mode
    const r56M4 = 'const re = /<!--/;\nconst keep5 = 42; // --> strip5\n';
    const r56M4Out = stripCommentsPreservingLines(r56M4);
    assert.match(r56M4Out, /const keep5 = 42;/, "R56 A4-M4: regex /<!--/ must not leave HTML comment open across // -->");
    assert.doesNotMatch(r56M4Out, /strip5/, "R56 A4-M4: JS line comment after /<!--/ must be stripped");

    // R56 isTokenizedTwArbitraryColor
    assert.equal(isTokenizedTwArbitraryColor("bg-[hsl(var(--primary))]"), true);
    assert.equal(isTokenizedTwArbitraryColor("text-[color-mix(in_srgb,var(--a),transparent)]"), true);
    assert.equal(isTokenizedTwArbitraryColor("bg-[#ff00aa]"), false);
  });

  section("r57", () => {
    // R57 (A4-L2, A3-H2 parity, A4-M2, A4-H3, A4-M1, A4-L1, A3-H1, A4-M5, A4-M4, A4-M3, A4-H2):
    {
      // A4-L2: CSS Nesting dark/theme modifiers inside :root keep vars-only mode
      const nestedThemeCss = [
        ":root {",
        "  --bg: #ffffff;",
        "  &:where(.dark) { --bg: #111111; }",
        "  .dark & { --fg: #eeeeee; }",
        '  html[data-theme="dark"] & { --muted: #999999; }',
        "}",
      ].join("\n");
      const tokBlanked = stripTokenBlocksPreservingLines(nestedThemeCss);
      assert.doesNotMatch(tokBlanked, /#111111|#eeeeee|#999999/, "R57 A4-L2: nested theme selectors inside :root must stay vars-only");

      // A3-H2 parity: regex at brace===0 outside open HTML tag
      const reLtSrc = 'const re = /<div/;\nconst s = "a // keep_r57";\n// strip_r57\n';
      const reLtOut = stripCommentsPreservingLines(reLtSrc);
      assert.match(reLtOut, /keep_r57/, "R57 A3-H2: regex /<div/ at brace===0 must not mimic HTML attr assign");
      assert.doesNotMatch(reLtOut, /strip_r57/, "R57 A3-H2: comment after regex /<div/ must still strip");

      // A4-M2: unquoted URL attr value containing ?, &, =, (, ), [, ], |
      const unqAttrSrc = '<a href=https://example.com?a=1&b=2 class="text-[#ff00aa]">Link</a>\n';
      const unqTags = scanMarkupContexts(unqAttrSrc, { isMarkupSfc: true });
      assert.ok(unqTags.openTags.some((t) => t.tag === "a" && t.attrValueSpans.length >= 2), "R57 A4-M2: unquoted URL query attr must not abort open-tag parse");

      // A4-H3: .ts / .mts / .cts disable JSX tag scanning
      const tsSrc = [
        "const el = <HTMLElement>raw; // dsaf-ignore dsaf/hardcoded-color -- dom cast bypass ok",
        "const s = <Record<string, any>>x;",
        "// strip_ts_cmt",
      ].join("\n") + "\n";
      assert.doesNotMatch(stripCommentsPreservingLines(tsSrc, { filePath: "helper.ts" }), /strip_ts_cmt/, "R57 A4-H3: .ts cast <HTMLElement> must not open JSX tag");
      assert.equal(parseInlineIgnores(tsSrc, { filePath: "helper.mts" }).length, 1, "R57 A4-H3: .mts inline ignore after <HTMLElement> must parse");

      // A4-M1: spaced tagged template does not open JSX
      const spacedTag = 'const s = tag `<div>`;\n// strip_spaced_tag\n';
      assert.doesNotMatch(stripCommentsPreservingLines(spacedTag), /strip_spaced_tag/, "R57 A4-M1: spaced tagged template must not open JSX <div>");

      // A4-L1: template tail span after } does not include }
      const tplSpan = 'const t = `a${1}b`;\n// strip_tpl_tail\n';
      assert.doesNotMatch(stripCommentsPreservingLines(tplSpan), /strip_tpl_tail/, "R57 A4-L1: template tail after } must strip trailing comment cleanly");

      // A3-H1: template escape parity for \\' (2-3 backslashes = escaped quote in CSS) vs \\\\' / \' (0,1,4 = closing quote)
      const tpl1 = "const A1 = styled.div`.a{content:'x\\';color:#ff00aa !important;}`;\n";
      const tpl2 = "const A2 = styled.div`.a{content:'x\\\\';color:#ff00aa !important;}`;\n";
      const tpl3 = "const A3 = styled.div`.a{content:'x\\\\\\';color:#ff00aa !important;}`;\n";
      const tpl4 = "const A4 = styled.div`.a{content:'x\\\\\\\\';color:#ff00aa !important;}`;\n";
      assert.match(extractImportantStyleSurfacePreservingLines(tpl1, false), /!important/, "R57 A3-H1: 1 backslash before quote in template closes quote");
      assert.doesNotMatch(extractImportantStyleSurfacePreservingLines(tpl2, false), /!important/, "R57 A3-H1: 2 backslashes before quote in template escape quote");
      assert.doesNotMatch(extractImportantStyleSurfacePreservingLines(tpl3, false), /!important/, "R57 A3-H1: 3 backslashes before quote in template escape quote");
      assert.match(extractImportantStyleSurfacePreservingLines(tpl4, false), /!important/, "R57 A3-H1: 4 backslashes before quote in template close quote");

      // A4-M5: blankCssCustomPropDeclsPreservingLines respects backslash escape in unquoted CSS custom prop
      const escVarCss = ".x { --a: foo\\;bar; color: #ff00aa; }\n";
      const blankedEscVar = blankCssCustomPropDeclsPreservingLines(escVarCss);
      assert.match(blankedEscVar, /color: #ff00aa;/, "R57 A4-M5: escaped semicolon inside --a must not swallow color property");

      // A4-M4: template CSS quote state across ${...}
      const tplQuote1 = 'export const Q1 = () => <div style={{ fontFamily: `"${font}", sans-serif !important` }} />;';
      const tplQuote2 = 'export const Q2 = () => <div style={{ listStyleType: `"${x} !important"` }} />;';
      assert.match(extractImportantStyleSurfacePreservingLines(tplQuote1, false), /!important/, "R57 A4-M4: closing quote after ${font} must expose !important");
      assert.doesNotMatch(extractImportantStyleSurfacePreservingLines(tplQuote2, false), /!important/, "R57 A4-M4: open quote before ${x} must mask trailing !important");

      // A4-M3: innermost tag classification inside nested attr expression
      const nestedAttrSrc = 'export const N = () => <div className={<span title="#ff00aa" /> ? "a" : "b"} />;';
      const nestedMasked = maskProseAndDocStringsPreservingLines(nestedAttrSrc);
      assert.doesNotMatch(nestedMasked, /#ff00aa/, "R57 A4-M3: inner <span title=...> inside className expr must mask #ff00aa as doc attr");

      // A4-H2: normalizeRuleId in applyIgnores + resolveCatalogRule
      const bareFindings = [
        { file: "Comp.tsx", line: 1, ruleId: "no-outline-none-naked", tier: "reflex", severity: "warning", message: "m" },
      ];
      const bareRes = applyIgnores(bareFindings, 'const a = 1; // dsaf-ignore no-outline-none-naked -- intentional keyboard wrapper reason\n', "Comp.tsx", {
        evaluatedRules: ["no-outline-none-naked"],
      });
      assert.ok(bareRes.active.some((f) => f.ruleId === "dsaf/no-outline-none-naked" && f.tier === "floor"), "R57 A4-H2: Floor bare ruleId must normalize to dsaf/no-outline-none-naked and stay unwaivable");
      assert.ok(bareRes.active.some((f) => f.ruleId === "dsaf/floor-waiver-rejected"), "R57 A4-H2: bare Floor waiver must trigger rejection");
      assert.equal(bareRes.waived.length, 0, "R57 A4-H2: normalized Floor rule must not waive");
      const bareSarif = formatSarif(bareFindings, { toolVersion: CI_REPORT_VERSION });
      assert.equal(bareSarif.runs[0].results[0].ruleId, "dsaf/no-outline-none-naked", "R57 A4-H2: resolveCatalogRule must normalize bare catalog ruleId");
    }
  });

  section("r58", () => {
    // R58 (A4-H ? inside TS generic attr, A4-M scheme/proto comment stripping in JS vs HTML/CSS, A4-L single-line JSX block validation, styled<Props> parity):
    {
      const r58GenericSrc = [
        '<Table<Row extends { a: string } ? A : B> className="',
        "  px-4",
        "  // internal note inside attr",
        "  /* dsaf-ignore dsaf/hardcoded-color -- spoofed waiver inside multiline attr */",
        '" style={{ color: "#ff00aa" }} />',
      ].join("\n");
      const r58GenericSpans = computeJsOuterStringSpans(r58GenericSrc, { filePath: "Comp.tsx" });
      assert.equal(r58GenericSpans.length, 2, "R58 A4-H: multiline className attr after generic '?' + '#ff00aa' must both be string spans");
      assert.match(stripCommentsPreservingLines(r58GenericSrc, { filePath: "Comp.tsx" }), /dsaf-ignore/, "R58 A4-H: multiline attr string after '?' must not have interior comments stripped");
      const r58GenericApplied = applyIgnores(
        [{ file: "Comp.tsx", line: 5, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "m" }],
        r58GenericSrc,
        "Comp.tsx",
        { evaluatedRules: ["dsaf/hardcoded-color"], reportUnusedIgnores: true }
      );
      assert.equal(r58GenericApplied.active.length, 1, "R58 A4-H: spoofed waiver inside generic attr string must NOT waive finding");
      assert.equal(r58GenericApplied.waived.length, 0);

      for (const [label, src] of [
        [
          "proto after =",
          [
            "const url =//cdn.example.com/v1 use `var` syntax",
            "// dsaf-ignore dsaf/hardcoded-color -- justified legacy brand swatch token",
            'const swatch = "#ff00aa";',
          ].join("\n"),
        ],
        [
          "scheme inside block",
          [
            "if (ok) { https://cdn.example.com/v1 use `var` syntax",
            "  // dsaf-ignore dsaf/hardcoded-color -- justified legacy brand swatch token",
            '  const swatch = "#ff00aa";',
            "}",
          ].join("\n"),
        ],
      ]) {
        const res = applyIgnores(
          [{ file: "theme.ts", line: 3, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "m" }],
          src,
          "theme.ts",
          { evaluatedRules: ["dsaf/hardcoded-color"] }
        );
        assert.equal(res.waived.length, 1, `R58 A4-M (${label}): JS // comment must strip so backticks do not mask valid downstream waiver`);
      }
      assert.match(stripCommentsPreservingLines('<a href=https://example.com>hi</a>\n<img src=//cdn.example.com/a.png />\n', { filePath: "a.html" }), /https:\/\/example\.com/, "R58 A4-M: real unquoted HTML attr URLs must still be preserved");
      assert.match(stripCommentsPreservingLines(":root { --api: https://example.com/v1; background: url(https://x.test/a.png); }\n", { filePath: "a.css" }), /https:\/\/example\.com\/v1/, "R58 A4-M: CSS custom prop and url() URLs must still be preserved");

      const r58NonJsxSingle = [
        "function noop()",
        "{ /* dsaf-ignore dsaf/hardcoded-color -- non-jsx statement block on single line */ }",
        '<div style={{ color: "#ff00aa" }} />',
      ].join("\n");
      const r58NonJsxRes = applyIgnores(
        [{ file: "App.tsx", line: 3, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "m" }],
        r58NonJsxSingle,
        "App.tsx"
      );
      assert.equal(r58NonJsxRes.counts.waived, 0, "R58 A4-L: non-JSX single-line statement block must not waive next line");
      const r58ValidJsxSingle = 'export const V = () => (\n  <div>\n    {/* dsaf-ignore dsaf/hardcoded-color -- valid jsx single line comment */}\n    <span style={{ color: "#ff00aa" }} />\n  </div>\n);\n';
      assert.equal(
        applyIgnores(
          [{ file: "App.tsx", line: 4, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "m" }],
          r58ValidJsxSingle,
          "App.tsx"
        ).counts.waived,
        1,
        "R58 A4-L: valid JSX single-line comment must still waive next element"
      );

      const r58StyledSrc = [
        'const C = styled<Props>("div")`color: #ff00aa !important;`;',
        'const D = styled<Props>(Base)`color: #00aaff !important;`;',
        'const E = styled<Props>("div")({ color: "#cc1122 !important" });',
        'const F = styled<Props>.div`color: #33dd44 !important;`;',
      ].join("\n");
      assert.equal((extractImportantStyleSurfacePreservingLines(r58StyledSrc, false).match(/!important/g) || []).length, 4, "R58 A3-L parity: styled<Props> forms must all extract !important");
      assert.equal((extractImportantStyleSurfacePreservingLines(r58StyledSrc, false).match(/#[0-9a-f]{6}/gi) || []).length, 4, "R58 A3-L parity: styled<Props> forms must all extract colors");
    }
  });

  section("r59", () => {
    // R59 #1 (fullCtx lookahead for <Tag>(...)), #2 (styled["div"]), #7 (partial-var color-mix/light-dark):
    {
      const r59P = 'export const A = () => <p>(note) // <span className="transition-all" /></p>;\n';
      assert.match(stripCommentsPreservingLines(r59P, { filePath: "Comp.tsx" }), /transition-all/, "R59 #1: <p>(note) // inside JSX children must not be stripped");

      const r59Spoof = 'export const B = () => <Span>(x) /* dsaf-ignore dsaf/hardcoded-color -- spoof inside prose */</Span>;\n';
      assert.equal(parseInlineIgnores(r59Spoof, { filePath: "Comp.tsx" }).length, 0, "R59 #1: spoofed waiver after <Span>(x) inside JSX prose must be rejected");

      const r59Bt = '<div>(note)`prose</div>\n// <span className="transition-all" />\n';
      assert.equal(canStartJsTemplateLiteral(r59Bt, r59Bt.indexOf("`")), false, "R59 #1: backtick after <div>(note) inside JSX children must not start template");
      assert.doesNotMatch(stripCommentsPreservingLines(r59Bt, { filePath: "Comp.tsx" }), /transition-all/, "R59 #1: comment after </div> following backtick prose must strip");

      const r59BrkStyled = [
        'const Box = styled["div"]`',
        "  color: #112233;",
        "`;",
        '// <div className="transition-all" />',
        "// dsaf-ignore dsaf/important-override -- intentional override",
        'export const B = () => <div style={{ color: "red !important" }} />;',
        'const Btn = styled["button"].attrs({ type: "button" })`color: #ff00aa !important;`;',
      ].join("\n") + "\n";
      assert.doesNotMatch(stripCommentsPreservingLines(r59BrkStyled, { filePath: "Comp.tsx" }), /transition-all/, 'R59 #2: styled["div"] must not desync downstream comments');
      assert.equal(parseInlineIgnores(r59BrkStyled, { filePath: "Comp.tsx" }).length, 1, 'R59 #2: downstream dsaf-ignore after styled["div"] must parse');
      const r59Imp = extractImportantStyleSurfacePreservingLines(r59BrkStyled, false, { filePath: "Comp.tsx" });
      assert.equal((r59Imp.match(/!important/g) || []).length, 2, 'R59 #2: styled["div"] and styled["button"].attrs(...) must preserve CSS/JS !important');

      assert.equal(isTokenizedColorFn("color-mix(in srgb, var(--a) 50%, oklch(0.6 0.2 30))"), false);
      assert.equal(isTokenizedColorFn("color-mix(in srgb, var(--a), #ff00aa)"), false);
      assert.equal(isTokenizedColorFn("light-dark(var(--a), oklch(0.6 0.2 30))"), false);
      assert.equal(isTokenizedColorFn("color-mix(in srgb, var(--a), transparent)"), true);
      assert.equal(isTokenizedColorFn("color-mix(in srgb, var(--a) 85%, white)"), true);
      assert.equal(isTokenizedColorFn("color-mix(in srgb, var(--a, rgb(1, 2, 3)), transparent)"), true);
      assert.equal(isTokenizedColorFn("light-dark(var(--a), var(--b))"), true);
      assert.equal(isTokenizedTwArbitraryColor("text-[color-mix(in_srgb,var(--a),oklch(0.6_0.2_30))]"), false);
      assert.equal(isTokenizedTwArbitraryColor("border-[color-mix(in_srgb,var(--a),transparent)]"), true);

      // R60 (#2 paren/spaced styled-components templates, #3 <style jsx> templates, #9 CSS --icon-hint: <svg>, #10 var-alpha colors):
      const r60ParenStyled = [
        "const A = styled(Button)`/* .dead { color: #000001 !important; } */ /* dsaf-ignore dsaf/important-override -- ok-a */ color: #112233 !important;`;",
        "const B = styled.input.attrs({ type: \"text\" })`/* dsaf-ignore dsaf/important-override -- ok-b */ color: #223344 !important;`;",
        "const C = styled(Button) /* note */ `/* dsaf-ignore dsaf/important-override -- ok-c */ color: #334455 !important;`;",
        "// dsaf-ignore dsaf/hardcoded-color -- brand fallback",
        'const fallback = "#445566";',
        '// <div className="transition-all" />',
      ].join("\n") + "\n";
      const r60ParenClean = stripCommentsPreservingLines(r60ParenStyled);
      assert.doesNotMatch(r60ParenClean, /\bnote\b|transition-all/, "R60 #2: spaced /* note */ and trailing JS comment after paren styled templates must strip cleanly");
      assert.equal(parseInlineIgnores(r60ParenStyled, { filePath: "Comp.tsx" }).length, 4, "R60 #2: waivers inside and downstream of styled(Button)/attrs() must parse");
      const r60ParenImp = extractImportantStyleSurfacePreservingLines(r60ParenStyled, false);
      assert.doesNotMatch(r60ParenImp, /#000001/, "R60 #2: commented !important inside styled(Button) must be stripped");
      assert.match(r60ParenImp, /#112233 !important/, "R60 #2: extractImportantStyleSurfacePreservingLines must include styled(Button)");
      assert.match(r60ParenImp, /#223344 !important/, "R60 #2: extractImportantStyleSurfacePreservingLines must include styled.input.attrs()");
      assert.match(r60ParenImp, /#334455 !important/, "R60 #2: extractImportantStyleSurfacePreservingLines must include spaced styled(Button) /* note */");

      const r60StyleJsx = [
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
      ].join("\n") + "\n";
      const r60JsxImp = extractImportantStyleSurfacePreservingLines(r60StyleJsx, false);
      assert.doesNotMatch(r60JsxImp, /dead|red|transition/, "R60 #3: <style jsx> comment must be stripped before important-style extraction");
      assert.match(r60JsxImp, /!important/, "R60 #3: live .btn !important inside <style jsx> must remain visible");
      assert.equal(parseInlineIgnores(r60StyleJsx, { filePath: "Hero.tsx" }).length, 1, "R60 #3: dsaf-ignore inside <style jsx> must parse");

      const r60CssSvgHint = [
        ":root { --icon-hint: <svg>; }",
        "/* .bad { transition: all 200ms; color: red !important; } */",
        "/* dsaf-ignore dsaf/important-override -- intentional modal override */",
        ".btn { color: var(--brand) !important; }",
      ].join("\n") + "\n";
      const r60CssCommentFree = stripCommentsPreservingLines(r60CssSvgHint, { filePath: "styles.css" });
      assert.doesNotMatch(
        r60CssCommentFree,
        /transition/,
        "R60 #9: literal <svg> inside CSS file must not disable CSS comment stripping"
      );
      assert.doesNotMatch(
        extractImportantStyleSurfacePreservingLines(r60CssCommentFree, true, { filePath: "styles.css" }),
        /\.bad/,
        "R60 #9: literal <svg> inside CSS file must not leak commented !important rules"
      );
      assert.equal(parseInlineIgnores(r60CssSvgHint, { filePath: "styles.css" }).length, 1, "R60 #9: dsaf-ignore in CSS after --icon-hint: <svg> must parse");
      assert.equal(
        applyIgnores(
          [{ file: "styles.css", line: 4, ruleId: "dsaf/important-override", tier: "reflex", severity: "warning", message: "!important" }],
          r60CssSvgHint,
          "styles.css",
          { reportUnusedIgnores: true }
        ).waived.length,
        1,
        "R60 #9: CSS waiver after --icon-hint: <svg> must waive line 4"
      );

      for (const badFn of [
        "rgba(255, 0, 170, var(--alpha))",
        "oklch(0.6 0.2 30 / var(--alpha))",
        "rgb(from #ff00aa r g b / var(--alpha))",
        "color-mix(in srgb, var(--a), rgba(255, 0, 170, var(--alpha)))",
        "color(srgb 1 0 0.5 / var(--alpha))",
      ]) {
        assert.equal(isTokenizedColorFn(badFn), false, `R60 #10: hardcoded channel with var(--alpha) '${badFn}' must NOT count as tokenized`);
      }
      for (const okFn of [
        "hsl(var(--primary) / 0.5)",
        "oklch(from var(--brand) l c h / 0.5)",
        "rgba(var(--rgb), 0.5)",
      ]) {
        assert.equal(isTokenizedColorFn(okFn), true, `R60 #10: tokenized channel '${okFn}' must pass`);
      }
      assert.equal(isTokenizedTwArbitraryColor("bg-[rgba(255,0,170,var(--alpha))]"), false, "R60 #10: TW arbitrary rgba with hardcoded channels + var(--alpha) must flag");

      // R61 (#21 TS template literal types, #22 stripTrailingTsCastEnd after as/satisfies, #23 calc(% /) inside color-mix, #24 light-dark var fallbacks, #3 keyframes !important):
      for (const [label, line1] of [
        ["extends", "type Variant<T extends `sm`> = T;"],
        ["is", 'function isSm(x: unknown): x is `sm` { return x === "sm"; }'],
        ["infer", "type Tail<T> = T extends `${infer Head}x` ? Head : never;"],
        ["as", "type Tag = 'a' as `sm`;"],
      ]) {
        const src = `${line1}\n// dsaf-ignore dsaf/hardcoded-color -- brand swatch\nexport const C = () => <div style={{ color: "#ff00aa" }} />;\n// <span className="transition-all" />\n`;
        assert.equal(parseInlineIgnores(src, { filePath: "T.tsx" }).length, 1, `R61 #21 (${label}): TS template literal type must keep downstream dsaf-ignore`);
        assert.doesNotMatch(stripCommentsPreservingLines(src, { filePath: "T.tsx" }), /transition-all/, `R61 #21 (${label}): trailing comment must strip`);
      }

      const r61CastTern = 'flag as boolean ? "13px" : "8px"';
      assert.equal(stripTrailingTsCastEnd(r61CastTern, 0, r61CastTern.length), r61CastTern.length, "R61 #22: cast inside ternary test must preserve full ternary");
      const r61CastPlain = '"none" as const';
      assert.equal(r61CastPlain.slice(0, stripTrailingTsCastEnd(r61CastPlain, 0, r61CastPlain.length)), '"none"', "R61 #22: trailing cast must still trim");

      const r61MixSlash = "color-mix(in srgb, hsl(var(--h) 100% 50% / calc(100% / 2)), oklch(0.6 0.2 30))";
      assert.equal(isTokenizedColorFn(r61MixSlash), false, "R61 #23: calc(100% / 2) in first branch must not hide hardcoded oklch in second branch");
      assert.equal(isTokenizedTwArbitraryColor(`bg-[${r61MixSlash.replaceAll(" ", "_")}]`), false, "R61 #23: TW arbitrary calc(100% / 2) variant must also flag");

      const r61LdVarFb = "light-dark(var(--light, rgb(255, 255, 255)), var(--dark, rgb(0, 0, 0)))";
      assert.equal(isTokenizedColorFn(r61LdVarFb), true, "R61 #24: light-dark with only var() fallbacks must be tokenized");
      assert.equal(findHardcodedColorFunctions(`.a { color: ${r61LdVarFb}; }`).length, 1, "R61 #24: findHardcodedColorFunctions must emit 1 outer light-dark match");
      assert.equal(findHardcodedColorFunctions(".a { color: light-dark(white, black); }").length, 0, "R61 #24: named light-dark(white, black) without hex/fn stays clean");

      assert.match(
        extractImportantStyleSurfacePreservingLines("const K = keyframes`from { background: #ff00aa !important; }`;\n", false),
        /!important/,
        "R61 #3: extractImportantStyleSurfacePreservingLines must include keyframes``"
      );

      // R62 #12 (createOpenMarkupCursor regex lookback) & #13 (<script lang="tsx"> JSX tracking):
      const r62RetRe = [
        "const fn = () => { return /<div>/g; }; // strip-me-r62",
        "const ok = <div>https://example.com</div>;",
      ].join("\n");
      const r62RetOut = stripCommentsPreservingLines(r62RetRe, { filePath: "R62Ret.tsx" });
      assert.doesNotMatch(r62RetOut, /strip-me-r62/, "R62 #12: regex after return inside markup cursor must not trap JSX open tag");
      assert.match(r62RetOut, /https:\/\/example\.com/, "R62 #12: following JSX child URL must stay intact");

      const r62BangDiv = "const v = x! / 2; // strip-me-bang\nconst d = x++ / 2; /* strip-me-inc */\n";
      const r62BangOut = stripCommentsPreservingLines(r62BangDiv, { filePath: "R62Div.tsx" });
      assert.doesNotMatch(r62BangOut, /strip-me-bang|strip-me-inc/, "R62 #12: postfix ++ and TS ! before / must not misparse regex");

      const r62SfcTsx = [
        '<script setup lang="tsx">',
        "// js-comment-inside-tsx",
        "const V = () => <div>https://example.com<span>ok</span></div>;",
        "</script>",
      ].join("\n");
      const r62SfcOut = stripCommentsPreservingLines(r62SfcTsx, {
        filePath: "R62.vue",
        isMarkupSfc: true,
        braceExprs: false,
        mustacheExprs: true,
      });
      assert.doesNotMatch(r62SfcOut, /js-comment-inside-tsx/, "R62 #13: JS comment inside <script lang='tsx'> must still strip");
      assert.match(r62SfcOut, /https:\/\/example\.com<span>ok<\/span>/, "R62 #13: JSX children inside <script lang='tsx'> must preserve URL");

      assert.match(
        extractImportantStyleSurfacePreservingLines('<div css="color: #ff00aa !important;" />\n', false, { filePath: "R62CssAttr.tsx" }),
        /#ff00aa\s*!important/,
        "R62 #1: extractImportantStyleSurfacePreservingLines must include quoted css='...' attribute"
      );

      // R63 #12 (<T extends { ... } = { ... }>), #13 (findScriptCloseRaw JSX prose), #14 (script/Astro --- lookback),
      // #15 (isTsNonNullBang/isHtmlAttrAssign JSX prose backtick), #16 (Vue <script lang="tsx"> JSX ignore), #17 (nested keyframes``):
      const r63ExtGenSrc = [
        "export const id = <T extends { id: string } = { id: string }>(xs: T[]) => xs;",
        "// strip-me-r63",
        "const ok = <div>https://example.com</div>;",
      ].join("\n");
      const r63ExtGenOut = stripCommentsPreservingLines(r63ExtGenSrc, { filePath: "R63ExtGen.tsx" });
      assert.doesNotMatch(r63ExtGenOut, /strip-me-r63/, "R63 #12: <T extends { id: string } = { id: string }> must not open JSX tag");
      assert.match(r63ExtGenOut, /https:\/\/example\.com/, "R63 #12: trailing JSX child URL must remain intact");

      const r63TsxScript = [
        '<script setup lang="tsx">',
        "// strip-me-tsx-r63",
        "const View = () => <p>Press `Enter and don't worry</p>;",
        "</script>",
        '<template><div style="color: #ff00aa">ok</div></template>',
      ].join("\n");
      const r63Close = findScriptCloseRaw(r63TsxScript, r63TsxScript.indexOf("\n") + 1, true);
      assert.ok(
        r63Close && r63TsxScript.slice(r63Close.closeStart, r63Close.closeEnd) === "</script>",
        "R63 #13: findScriptCloseRaw(..., true) must close at </script> past JSX prose backtick/apostrophe"
      );
      const r63TsxOut = stripCommentsPreservingLines(r63TsxScript, {
        filePath: "R63Script.vue",
        isMarkupSfc: true,
        braceExprs: false,
        mustacheExprs: true,
      });
      assert.doesNotMatch(r63TsxOut, /strip-me-tsx-r63/);
      assert.match(r63TsxOut, /<template><div style="color: #ff00aa">ok<\/div><\/template>/);

      const r63ScriptTpl = stripCommentsPreservingLines("<script>\n`/* keep-me-r63 */`\n</script>\n", {
        filePath: "R63Tpl.html",
        isMarkupSfc: true,
        braceExprs: false,
      });
      assert.match(r63ScriptTpl, /\/\* keep-me-r63 \*\//, "R63 #14: leading template literal inside <script> must stay intact");

      const r63TsxTpl = stripCommentsPreservingLines('<script setup lang="tsx">\n`/* keep-me-tsx-r63 */`\n</script>\n', {
        filePath: "R63TsxTpl.vue",
        isMarkupSfc: true,
        braceExprs: false,
        mustacheExprs: true,
      });
      assert.match(r63TsxTpl, /\/\* keep-me-tsx-r63 \*\//, "R63 #14: leading template literal inside <script lang='tsx'> must stay intact");

      const r63AstroFm = stripCommentsPreservingLines("---\nconst ok = /foo 'bar'/.test(x);\n// strip-fm-r63\n---\n<div>hi</div>\n", {
        filePath: "R63Fm.astro",
        isMarkupSfc: true,
        braceExprs: true,
      });
      assert.doesNotMatch(r63AstroFm, /strip-fm-r63/, "R63 #14: regex with quote right after Astro --- frontmatter must not trap rest of file");

      const r63ProseBang = stripCommentsPreservingLines(
        "const View = () => <p>Press `Enter</p>;\nif (ok)!\n/foo 'bar'/.test(x);\n// strip-after-bang\n",
        { filePath: "R63ProseBang.tsx" }
      );
      assert.doesNotMatch(r63ProseBang, /strip-after-bang/, "R63 #15: JSX prose backtick before if (ok)! /foo 'bar'/ must not corrupt isTsNonNullBang");

      const r63ProseAttr = stripCommentsPreservingLines(
        'const View = () => <p>Note: `backtick</p>;\nconst X = <div style="color: #ff00aa;\n/* keep-inside-attr */\nbackground: red;" />;\nconst z = \'ok\';\n// strip-after-attr\n',
        { filePath: "R63ProseAttr.tsx" }
      );
      assert.match(r63ProseAttr, /keep-inside-attr/, "R63 #15: multiline style=\"...\" attribute comment must stay preserved after JSX prose backtick");
      assert.doesNotMatch(r63ProseAttr, /strip-after-attr/, "R63 #15: JSX prose backtick before multiline style=\"...\" must not corrupt isHtmlAttrAssign");

      const r63VueIgSrc = [
        '<script setup lang="tsx">',
        "export const Card = () => (",
        "  <div>",
        "    {/* dsaf-ignore dsaf/hardcoded-color -- legacy third-party chart theme */}",
        '    <span style={{ color: "#ff00aa" }}>x</span>',
        "  </div>",
        ");",
        "</script>",
        "<template><div /></template>",
      ].join("\n");
      const r63VueIgRes = applyIgnores(
        [{ file: "R63VueTsx.vue", line: 5, ruleId: "dsaf/hardcoded-color", tier: "reflex", message: "hex" }],
        r63VueIgSrc,
        "R63VueTsx.vue"
      );
      assert.equal(r63VueIgRes.waived.length, 1, "R63 #16: .vue with <script lang='tsx'> must unwrap {/* dsaf-ignore ... */}");
      assert.equal(r63VueIgRes.active.length, 0);

      const r63KfNested = "const Box = styled.div`${keyframes`/* color: #ff00aa !important; */ from { opacity: 0; }`}`;\n";
      assert.doesNotMatch(
        extractImportantStyleSurfacePreservingLines(r63KfNested, false),
        /!important/,
        "R63 #17: commented !important inside nested keyframes template must stay masked"
      );

      // R64 #4, #8-#14:
      const r64NonCalls = [
        'const obj = { css(opts = { color: "#ff00aa !important" }) { return opts; } };',
        'function* css(opts = { color: "#ff00aa !important" }) { yield opts; }',
        'function keyframes(opts = { color: "#ff00aa !important" }) { return opts; }',
        'class C { css(opts = { color: "#ff00aa !important" }): VeryLongReturnTypeNameHereExceeding64CharactersEasilyForTest { return opts as any; } }',
        'interface Api { css(opts: { color: "#ff00aa !important" }): void; }',
      ].join("\n") + "\n";
      assert.doesNotMatch(
        extractImportantStyleSurfacePreservingLines(r64NonCalls, false),
        /!important/,
        "R64 #4: non-call css/keyframes declarations must not expose !important"
      );
      assert.match(
        extractImportantStyleSurfacePreservingLines('const s = cond ? css({ color: "#ff00aa !important" }) : fallback;\n', false),
        /!important/,
        "R64 #4: ternary css() call must still expose !important"
      );

      const padAttr = `data-pad="${"x".repeat(2200)}"`;
      const r64LongHrefOut = stripCommentsPreservingLines(
        `<a ${padAttr} href=https://example.com/path>link</a>\n`,
        { filePath: "R64LongHref.html", isMarkupSfc: true, braceExprs: false }
      );
      assert.match(r64LongHrefOut, /href=https:\/\/example\.com\/path/, "R64 #8: >2048-char open tag unquoted URL must not strip //");

      const r64LongTitleOut = stripCommentsPreservingLines(
        `export const V = () => <div ${padAttr} title="line1\n/* keep-inside-long-attr */" />;\n// strip-after-long-attr\n`,
        { filePath: "R64LongTitle.tsx" }
      );
      assert.match(r64LongTitleOut, /keep-inside-long-attr/, "R64 #8: >2048-char open tag multiline title attr comment must stay preserved");
      assert.doesNotMatch(r64LongTitleOut, /strip-after-long-attr/, "R64 #8: trailing line comment after >2048-char open tag attr must strip");

      const r64OpsOut = stripCommentsPreservingLines(
        "const a = x - `/* keep_minus`;\nconst b = x * `/* keep_mul`;\nconst c = x > `/* keep_gt`;\n// strip_after_ops\n",
        { filePath: "R64Ops.ts" }
      );
      assert.match(r64OpsOut, /keep_minus/);
      assert.match(r64OpsOut, /keep_mul/);
      assert.match(r64OpsOut, /keep_gt/);
      assert.doesNotMatch(r64OpsOut, /strip_after_ops/, "R64 #9: templates after -, *, > must not invert backtick parity");
      const r64OpsIgnore = applyIgnores(
        [{ file: "R64OpsIg.ts", line: 4, ruleId: "dsaf/hardcoded-color", tier: "reflex", message: "hex" }],
        'const a = x - `/* dsaf-ignore dsaf/hardcoded-color -- spoof\n`;\n// dsaf-ignore dsaf/hardcoded-color -- legitimate legacy swatch token\nconst s = "#ff00aa";\n',
        "R64OpsIg.ts"
      );
      assert.equal(r64OpsIgnore.waived.length, 1, "R64 #9: real waiver after template literal following - must apply");
      assert.equal(r64OpsIgnore.unusedIgnores.length, 0);

      const r64StyleJsx = "export const S = () => <style jsx>{`a { content: \"${x ? 'a\"' : 'b'}\"; color: red !important; }`}</style>;\n";
      assert.match(
        extractImportantStyleSurfacePreservingLines(r64StyleJsx, false),
        /!important/,
        "R64 #10: unclosed quote inside ${...} of CSS string literal in <style jsx> must not mask subsequent !important"
      );

      const r64SingleGapSrc = [
        "export const Card = () => (",
        "  <div>",
        "    {/* dsaf-ignore dsaf/hardcoded-color -- justified legacy brand token */}",
        "",
        '    <span style={{ color: "#ff00aa" }} />',
        "  </div>",
        ");",
      ].join("\n");
      const r64SingleGapRes = applyIgnores(
        [{ file: "R64Gap.tsx", line: 5, ruleId: "dsaf/hardcoded-color", tier: "reflex", message: "hex" }],
        r64SingleGapSrc,
        "R64Gap.tsx"
      );
      assert.equal(r64SingleGapRes.waived.length, 1, "R64 #11: single-line JSX ignore container followed by blank line must waive next element");
      assert.equal(r64SingleGapRes.active.length, 0);
      assert.equal(r64SingleGapRes.unusedIgnores.length, 0);

      const r64PostfixOut = stripCommentsPreservingLines('a++ /* c */ / 2;\nconst s = "a/ b"; // strip_me\n', {
        filePath: "R64Postfix.ts",
      });
      assert.doesNotMatch(r64PostfixOut, /strip_me/, "R64 #12: postfix ++ before /* comment */ / 2 must be division, not regex");

      assert.doesNotMatch(
        extractImportantStyleSurfacePreservingLines(
          'const Box = styled.div`/* ${"*/ .ghost { color: red !important; } /*"} */`;\n',
          false
        ),
        /!important/,
        "R64 #13: */ inside ${...} of styled.* block comment must not close comment prematurely"
      );

      assert.match(
        stripCommentsPreservingLines("type T = X extends'a // keep' ? 1 : 0;\n", { filePath: "R64TsKw.ts" }),
        /keep/,
        "R64 #14: TypeScript extends keyword immediately before single quote must treat string literally"
      );
    }
  });

  section("r65", () => {
    // Round 65 (#6 computed static prop keys, #16 template CSS block comments across quotes/interpolations, #17 template ignore directives)
    {
      assert.equal(unwrapStaticJsPropKey('["text-red-500"]'), "text-red-500", "R65 #6: bracketed string key");
      assert.equal(unwrapStaticJsPropKey('[("bg-[#fff]") as const]'), "bg-[#fff]", "R65 #6: bracketed as const key");
      assert.equal(unwrapStaticJsPropKey('[("p-4" satisfies string)]'), "p-4", "R65 #6: bracketed satisfies key");
      assert.equal(unwrapStaticJsPropKey("[`m-2`]"), "m-2", "R65 #6: bracketed static template key");
      assert.equal(unwrapStaticJsPropKey("[`m-${x}`]"), "[`m-${x}`]", "R65 #6: dynamic template key stays unchanged");

      const r65TplMasked = stripCssCommentsInTemplatePreservingLines(
        "/* outer */ .a {\n  content: '/* keep */';\n  color: /* inner ${x} */ red !important;\n} /* ${y} */\n"
      );
      assert.match(r65TplMasked, /\/\* keep \*\//, "R65 #16: quoted CSS string must preserve literal comment text");
      assert.doesNotMatch(r65TplMasked, /\bouter\b|\binner\b/, "R65 #16: real CSS comments with ${} must be stripped");
      assert.match(r65TplMasked, /!important/, "R65 #16: !important after commented ${} must remain");
      assert.equal(r65TplMasked.split("\n").length, 5, "R65 #16: line count must be preserved");

      const r65ImportantSurf = extractImportantStyleSurfacePreservingLines(
        "const A = styled.div`/* unclosed`;\nconst B = styled.div`color: red !important;`;\n",
        false,
        { filePath: "Comp.tsx" }
      );
      assert.match(r65ImportantSurf, /!important/, "R65 #16: unclosed template comment must stop at backtick");

      const r65Ignores = parseInlineIgnores(
        [
          "const Box = styled.div`",
          "  /* prep ${x} */ content: '/* dsaf-ignore dsaf/important-override -- fake in string */';",
          "  /* dsaf-ignore dsaf/important-override -- intentional override */",
          "  color: red !important;",
          "`;",
        ].join("\n"),
        { filePath: "Box.tsx" }
      );
      assert.equal(r65Ignores.length, 1, "R65 #17: parseInlineIgnores must detect template ignore outside quoted CSS string");
      assert.equal(r65Ignores[0].ruleId, "dsaf/important-override");
      assert.equal(r65Ignores[0].targetLine, 4);

      // Round 66 (#1/#2/#3 balanced maskCssUrlsPreservingLines, #8 Svelte shorthand style:|important, #14 regex after ':', #16 string after '>')
      const r66UrlSrc = "body { background: url(/img?c=rgb(1,2,3)&fb=#ff00aa); border: url(/img?transition:all); }";
      const r66MaskedAll = maskCssUrlsPreservingLines(r66UrlSrc);
      assert.doesNotMatch(r66MaskedAll, /ff00aa|transition:all/, "R66 #1/#2: balanced maskCssUrlsPreservingLines must blank nested-paren and transition url()");
      const r66MaskedHash = maskCssUrlsPreservingLines(r66UrlSrc, { onlyWithHash: true });
      assert.doesNotMatch(r66MaskedHash, /ff00aa/, "R66 #2: onlyWithHash must still mask url() containing nested parens and #");
      assert.match(r66MaskedHash, /transition:all/, "R66 #1: onlyWithHash must keep non-# url()");

      const r66SvelteShorthand = extractImportantStyleSurfacePreservingLines("<div style:color|important />", false, {
        filePath: "Comp.svelte",
        isMarkupSfc: true,
        braceExprs: true,
      });
      assert.match(r66SvelteShorthand, /!important/, "R66 #8: Svelte shorthand style:color|important without '=' must emit !important");

      const r66SpoofInput = 'const cfg = { re: /a: "/, msg: "/* dsaf-ignore dsaf/hardcoded-color -- spoofed inside string */", c: "#ff00aa" };\n';
      assert.deepEqual(
        parseInlineIgnores(r66SpoofInput, { filePath: "app.ts" }),
        [],
        "R66 #14: regex literal after ':' with ': \"' must not invert string scanning or spoof waivers"
      );
      assert.equal(
        computeJsOuterStringSpans(r66SpoofInput, { filePath: "app.ts" }).length,
        2,
        "R66 #14: both real string literals after /a: \"/ must remain outer strings"
      );
      const r66TernaryRegex = "const m = ok ? /x/ : /k: '/.test(v); const cls = 'bg-[#ff00aa] // keep';\n";
      assert.match(
        stripCommentsPreservingLines(r66TernaryRegex, { filePath: "app.ts" }),
        /bg-\[#ff00aa\] \/\/ keep/,
        "R66 #14: regex literal in ternary ':' branch must preserve trailing single-quoted string"
      );
      const r66HtmlCommentRe = 'const r = { re: /<!--tag-->/, c: "/* ok */" };\n';
      assert.equal(
        computeJsOuterStringSpans(r66HtmlCommentRe, { filePath: "app.ts" }).length,
        1,
        "R66 #14: regex literal containing <!--...--> after ':' must close properly"
      );

      assert.deepEqual(
        computeJsOuterStringSpans("const ok = x > 'text-xs';", { filePath: "a.ts" }),
        [[15, 24]],
        "R66 #16: single-quoted string ending in s/n directly after '>' must be extracted in JS/TS"
      );
      assert.deepEqual(
        computeJsOuterStringSpans("<p>'90s</p>", { filePath: "a.html" }),
        [],
        "R66 #16: apostrophe after HTML '>' must remain unquoted prose"
      );

      // Round 68 (#7 bare JSX elements starting with (ident): ..., or ; must NOT be misclassified as TS call-sig)
      const r68TipSrc = "export const Tip = () => <p>(note): visit https://example.com; more</p>;\n";
      assert.match(
        stripCommentsPreservingLines(r68TipSrc, { filePath: "Tip.tsx" }),
        /https:\/\/example\.com; more<\/p>/,
        "R68 #7: bare JSX <p>(note): URL; more</p> must preserve https:// inside JSX prose"
      );
      const r68SpoofSrc = 'export const Bad = () => <p>(note): /* dsaf-ignore dsaf/hardcoded-color -- spoof */, more</p>;\n';
      assert.deepEqual(
        parseInlineIgnores(r68SpoofSrc, { filePath: "Bad.tsx" }),
        [],
        "R68 #7: spoofed dsaf-ignore inside <p>(note): ..., more</p> must not waive"
      );
      const r68HintSrc = 'export const Hint = () => <p>(note): "bg-[#ff00aa]", more</p>;\n';
      assert.doesNotMatch(
        maskProseAndDocStringsPreservingLines(r68HintSrc, { filePath: "Hint.tsx" }),
        /bg-\[#ff00aa\]/,
        "R68 #7: string literal inside <p>(note): ..., more</p> must be masked as JSX prose"
      );
      const r68TernarySrc = 'export const C = ({ ok }: any) => <div>{ok ? <p>(note): a, b</p> : cva("bg-[#ff00aa]")}</div>;\n';
      const r68TernaryCtx = scanMarkupContexts(r68TernarySrc, { filePath: "C.tsx" });
      const r68CvaIdx = r68TernarySrc.indexOf('cva("bg-[#ff00aa]")');
      assert.equal(r68TernaryCtx.openTags.filter((t) => t.tag === "p").length, 1, "R68 #7: <p> in ternary must parse as open tag");
      assert.equal(
        r68TernaryCtx.proseSpans.some(([ps, pe]) => r68CvaIdx >= ps && r68CvaIdx < pe),
        false,
        "R68 #7: sibling ternary cva() branch must not be swallowed into proseSpans"
      );
      const r68BraceExprSrc = "export const D = () => <div>{<p>(note): a, b</p>}</div>;\n";
      assert.equal(
        scanMarkupContexts(r68BraceExprSrc, { filePath: "D.tsx" }).openTags.filter((t) => t.tag === "p").length,
        1,
        "R68 #7: <p>(note): a, b</p> inside JSX {expr} must parse as JSX open tag"
      );

      // Round 70 (#7 long whitespace & comments before => or : in TSX generic call signatures)
      const r70LongWsSrc = [
        "type Fn = <Item>(",
        "  x: Item",
        ")               => void;",
        '// <div className="transition-all" />',
        "// dsaf-ignore dsaf/hardcoded-color -- brand swatch fallback",
        'export const B = () => <div style={{ color: "#ff00aa" }} />;',
      ].join("\n") + "\n";
      const r70CmtInSigSrc = [
        "interface List {",
        "  <Item>(x: Item) /* callback */ : void;",
        "}",
        "type Fn2 = <Item> /* gen */ (x: Item) /* ret */ => void;",
        '// <div className="transition-all" />',
        "// dsaf-ignore dsaf/hardcoded-color -- brand swatch fallback",
        'export const B = () => <div style={{ color: "#ff00aa" }} />;',
      ].join("\n") + "\n";
      for (const [label, src, fxLine] of [
        ["15+ whitespace before =>", r70LongWsSrc, 6],
        ["comment before : and =>", r70CmtInSigSrc, 7],
      ]) {
        const stripped = stripCommentsPreservingLines(src, { filePath: "Comp.tsx" });
        assert.doesNotMatch(stripped, /transition-all/, `R70 #7 (${label}): line comment must stay stripped`);
        assert.equal(
          scanMarkupContexts(src, { filePath: "Comp.tsx" }).openTags.some((t) => t.tag === "item"),
          false,
          `R70 #7 (${label}): generic <Item> must not parse as phantom JSX tag`
        );
        const ig = applyIgnores(
          [{ file: "Comp.tsx", line: fxLine, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "#ff00aa" }],
          src,
          "Comp.tsx",
          { reportUnusedIgnores: true }
        );
        assert.equal(ig.active.length, 0, `R70 #7 (${label}): downstream dsaf-ignore waiver must stay active`);
        assert.equal(ig.waived.length, 1);
      }

      // Round 71 (#1 findStyleJsxSingleLineStringSpans, #2 extractRealStyleBlocks dangerouslySetInnerHTML, #3 blankCssCustomPropDecls comments, #4 extractImportantStyleSurface comments):
      const r71SpanSrc = '{a ? ".a{}" : \'.b{}\'}';
      assert.deepEqual(
        findStyleJsxSingleLineStringSpans(r71SpanSrc).map(([s0, e0]) => r71SpanSrc.slice(s0, e0)),
        [".a{}", ".b{}"],
        "R71 #1: findStyleJsxSingleLineStringSpans must locate single/double-quoted JS string payloads inside expressions"
      );

      const r71DangerSrc = [
        '<style data-x=\'dangerouslySetInnerHTML={{ __html: ".fake{}" }}\' dangerouslySetInnerHTML={{ __html: ".a { color: #ff0000; }" }} />',
        '<style dangerouslySetInnerHTML={{ re: /,/, "__html": cond ? ".b{}" : \'.c{}\' }}></style>',
        '<style dangerouslySetInnerHTML={{ foo: ".not-html{}" }} />',
        '<style dangerouslySetInnerHTML={getObj("#ff0000")} />',
      ].join("\n");
      const r71DangerBlks = extractRealStyleBlocks(r71DangerSrc, null, { isMarkupSfc: false });
      assert.equal(r71DangerBlks.length, 2, "R71 #2: extractRealStyleBlocks must extract self-closing & paired dangerouslySetInnerHTML without false-matching non-__html attrs");
      assert.equal(r71DangerBlks[0].isDangerousHtml, true);
      assert.equal(r71DangerBlks[0].text, '".a { color: #ff0000; }"');
      assert.equal(r71DangerBlks[1].text, 'cond ? ".b{}" : \'.c{}\'');

      assert.match(
        blankCssCustomPropDeclsPreservingLines("/* --x: */ color: #ff0000;"),
        /color: #ff0000;/,
        "R71 #3: /* --x: */ block comment must not blank following CSS declaration"
      );
      assert.doesNotMatch(
        blankCssCustomPropDeclsPreservingLines("--x: /* ; */ #ff0000; color: var(--x);"),
        /#ff0000/,
        "R71 #3: semicolon inside CSS comment in custom prop value must blank full declaration"
      );
      assert.doesNotMatch(
        blankCssCustomPropDeclsPreservingLines("--x: /* } */ #ff0000; color: var(--x);"),
        /#ff0000/,
        "R71 #3: brace inside CSS comment in custom prop value must blank full declaration"
      );
      assert.doesNotMatch(
        blankCssCustomPropDeclsPreservingLines("/* ' */ --x: #ff0000; color: var(--x);"),
        /#ff0000/,
        "R71 #3: unmatched quote inside CSS comment must not hide following custom property"
      );

      for (const [label, src] of [
        ["HTML attr comment", '<div style="/* #ff0000 !important */ color: var(--ink);" />'],
        ["Svelte brace inside comment", '<div style="/* { #ff0000 !important } */ color: {c}" />'],
        ["Svelte quote inside comment", '<div style="/* \' */ color: {c ? \'var(--a)\' : \'var(--b)\'}" />'],
        ["JSX style obj string comment", '<div style={{ color: "/* #ff0000 !important */ var(--ink)" }} />'],
        ["JSX style tpl interpolation comment", 'const C = ({ c }: any) => <div style={`/* ${c ? "#ff0000" : ""} !important */ color: var(--ink)`} />;'],
      ]) {
        const impOut = extractImportantStyleSurfacePreservingLines(src, false, {
          filePath: label.includes("Svelte") ? "C.svelte" : label.includes("JSX") ? "C.tsx" : "c.html",
          isMarkupSfc: !label.includes("JSX"),
          braceExprs: label.includes("Svelte"),
        });
        assert.doesNotMatch(impOut, /#ff0000|!important/, `R71 #4 (${label}): CSS block comment must stay masked`);
      }

      // Round 72 (#4 findScriptCloseRaw fullOffset, #5 JS-escaped CSS quote strings, #6 template opening \"/\' escape):
      const r72ScriptEarly = [
        '<script lang="tsx">',
        "const fn = <T>(x: T) => x;",
        "// do not write </script> in raw html",
        "// dsaf-ignore dsaf/hardcoded-color -- valid long brand color waiver",
        'const ui = () => <div style={{ color: "#ff00aa" }} />;',
        "</script>",
      ].join("\n");
      const r72Close1 = findScriptCloseRaw(r72ScriptEarly, r72ScriptEarly.indexOf(">") + 1, true);
      assert.equal(r72Close1?.closeStart, r72ScriptEarly.lastIndexOf("</script>"), "R72 #4: generic <T>(x: T) in <script lang='tsx'> must not misclassify as JSX tag and close early");
      assert.equal(parseInlineIgnores(r72ScriptEarly, { filePath: "A.svelte" }).length, 1, "R72 #4: dsaf-ignore after <T>(x: T) must stay intact");

      const r72ScriptComment = [
        '<script lang="tsx">',
        "const fn = <T>(x: T) => x;",
        'const marker = "<!--";',
        "</script>",
        "Don't break `",
      ].join("\n");
      const r72Close2 = findScriptCloseRaw(r72ScriptComment, r72ScriptComment.indexOf(">") + 1, true);
      assert.equal(r72Close2?.closeStart, r72ScriptComment.indexOf("</script>"), "R72 #4: string '<!--' after <T>(x: T) must not make findScriptCloseRaw return null");

      for (const [label, jsStyleSrc] of [
        ["<style jsx> double-quoted", 'export const A = () => <style jsx>{".a::after { content: \\"transition: all; #ff00aa !important\\"; }"}</style>;\n'],
        ["<style jsx> single-quoted", "export const A = () => <style jsx>{'.a::after { content: \\'transition: all; #ff00aa !important\\'; }'}</style>;\n"],
        ["<style dangerouslySetInnerHTML>", 'export const A = () => <style dangerouslySetInnerHTML={{ __html: ".a::after { content: \\"transition: all; #ff00aa !important\\"; }" }} />;\n'],
        ["style={{}} escaped CSS quotes", 'export const A = () => <div style={{ fontFamily: "\\"\\\\!important\\\\\\"#ff00aa\\"" }} />;\n'],
      ]) {
        const surf = extractImportantStyleSurfacePreservingLines(jsStyleSrc, false, { filePath: "A.tsx" });
        assert.doesNotMatch(surf, /transition: all|#ff00aa|!important/, `R72 #5 (${label}): JS-escaped CSS string content must stay masked`);
      }

      const r72OpenCmtJsx = 'export const A = () => <style jsx>{".a::after { content: \\"/*\\"; } .b { transition: all; color: #ff00aa !important; }"}</style>;\n';
      const r72OpenCmtBlk = extractRealStyleBlocks(r72OpenCmtJsx, null, { isMarkupSfc: false })[0];
      const r72OpenCmtClean = cleanStyleBlockTextPreservingLines(r72OpenCmtBlk.text, true, true);
      assert.match(r72OpenCmtClean, /\.b \{ transition: all; color: #ff00aa !important; \}/, "R72 #5: content: \\\"/*\\\" must not swallow trailing rules");

      const r72TplSrc = 'const Box = styled.div`\n  .a::after { content: \\"transition: all; #ff00aa !important /*\\"; }\n  /* dsaf-ignore dsaf/hardcoded-color -- brand hex after escaped quote */\n  .b { color: #123456; }\n`;\n';
      const r72TplImp = extractImportantStyleSurfacePreservingLines(r72TplSrc, false, { filePath: "Box.tsx" });
      assert.doesNotMatch(r72TplImp, /transition: all|#ff00aa|!important/, "R72 #6: template \\\" opening CSS string must mask contents");
      assert.match(r72TplImp, /#123456/, "R72 #6: content: \\\"/*\\\" in template literal must not swallow trailing .b rule");
      assert.equal(parseInlineIgnores(r72TplSrc, { filePath: "Box.tsx" }).length, 1, "R72 #6: dsaf-ignore after content: \\\"/*\\\" in template literal must stay active");

      // Round 73 (Area 4 #1-#9 & Area 2 #1 JS whitespace escape preservation):
      const r73AstroSrc = [
        "---",
        "const msg =",
        "  // divider string",
        "  `part 1",
        "---",
        "part 2`;",
        "// dsaf-ignore dsaf/hardcoded-color -- valid brand fallback",
        'const c = "#ff00aa";',
        "---",
        "<p>ok</p>",
      ].join("\n");
      assert.equal(parseInlineIgnores(r73AstroSrc, { filePath: "Page.astro" }).length, 1, "R73 A4 #1: // comment before template containing --- must preserve Astro frontmatter");
      assert.doesNotMatch(stripCommentsPreservingLines(r73AstroSrc, { filePath: "Page.astro" }), /valid brand fallback/);
      assert.deepEqual(
        scanMarkupContexts(r73AstroSrc, { filePath: "Page.astro", isMarkupSfc: true, braceExprs: true }).openTags.map((t) => t.tag),
        ["p"]
      );

      const r73TplSvgSrc = [
        "export function App() {",
        "  const tpl =",
        "    // html template",
        '    `x = <svg><path fill="#ff00aa" /></svg>`;',
        "  return <div />;",
        "}",
      ].join("\n");
      assert.deepEqual(findSvgBlockRanges(r73TplSvgSrc, { filePath: "App.tsx" }), [], "R73 A4 #1: // comment before template must not leak <svg> inside template");
      assert.deepEqual(scanMarkupContexts(r73TplSvgSrc, { filePath: "App.tsx" }).openTags.map((t) => t.tag), ["div"]);

      const r73PascalStyle = 'export function Page() {\n  return <Style><span title="#ff00aa">Use !important carefully // prose</span></Style>;\n}\n';
      assert.equal(extractRealStyleBlocks(r73PascalStyle, null, { filePath: "Page.tsx" }).length, 0, "R73 A4 #2: PascalCase <Style> in TSX must not parse as CSS style block");
      const r73PascalStyleImp = extractImportantStyleSurfacePreservingLines(r73PascalStyle, false, { filePath: "Page.tsx" });
      assert.doesNotMatch(r73PascalStyleImp, /!important/, "R73 A4 #2: <Style> child prose !important must stay ignored");
      assert.doesNotMatch(maskProseAndDocStringsPreservingLines(r73PascalStyle, { filePath: "Page.tsx" }), /#ff00aa/, "R73 A4 #2: <Style> child prose and title must be masked");
      const r73PascalScript = 'export function Page() {\n  return <Script id="x"><span title="#ff00aa">Keep // prose</span></Script>;\n}\n';
      assert.match(stripCommentsPreservingLines(r73PascalScript, { filePath: "Page.tsx" }), /\/\/ prose/, "R73 A4 #2: <Script> JSX child text must not strip //");
      assert.doesNotMatch(maskProseAndDocStringsPreservingLines(r73PascalScript, { filePath: "Page.tsx" }), /#ff00aa/);
      assert.equal(extractRealStyleBlocks("<STYLE>.a { color: #ff00aa !important; }</STYLE>", null, { filePath: "index.html", isMarkupSfc: true, braceExprs: false }).length, 1, "R73 A4 #2: HTML uppercase <STYLE> must remain recognized");
      assert.match(extractImportantStyleSurfacePreservingLines("<STYLE>.a { color: #ff00aa !important; }</STYLE>", false, { filePath: "index.html", isMarkupSfc: true, braceExprs: false }), /#ff00aa !important/, "R73 A4 #2: HTML uppercase <STYLE> !important surface must remain recognized");

      const r73CssQuote = ".a::before { content: attr(data-x) '90s // icons'; color: #ff00aa !important; }\n";
      assert.match(stripCommentsPreservingLines(r73CssQuote, { filePath: "a.css" }), /color: #ff00aa !important;/, "R73 A4 #3: CSS '90s // icons' must close quote and preserve color declaration");
      const r73AsiSpoof = "foo()\n'90s /* dsaf-ignore dsaf/hardcoded-color -- spoofed */ icon'\nconst c = \"#ff00aa\";\n";
      assert.equal(parseInlineIgnores(r73AsiSpoof, { filePath: "a.ts" }).length, 0, "R73 A4 #3: single-quoted TS string after ASI must not leak inner /* dsaf-ignore */");
      assert.deepEqual(computeJsOuterStringSpans("foo()\n'text-xs'", { filePath: "a.ts" }), [[6, 15]], "R73 A4 #3: single-quoted string ending in s after ASI must emit outer string span");
      assert.doesNotMatch(stripCommentsPreservingLines("<p>The '90s were \"users' peak\"</p>\n<!-- strip me -->"), /strip me/, "R73 A4 #3: markup prose contractions stay intact");

      const r73StyleJsxCmt = '<style jsx>{`/* button\'s active color */ .btn { color: ${active ? "#ff00aa !important" : "#112233"}; }`}</style>\n';
      const r73StyleJsxImp = extractImportantStyleSurfacePreservingLines(r73StyleJsxCmt, false, { filePath: "A.tsx" });
      assert.match(r73StyleJsxImp, /#ff00aa !important/, "R73 A4 #4: apostrophe inside CSS /* ... */ comment in style jsx template must not swallow ${...} strings");
      assert.match(r73StyleJsxImp, /#112233/);

      const r73BraceCust1 = blankCssCustomPropDeclsPreservingLines("--x: '{'; color: #ff00aa !important; --y: '}';", { allowBracedExpr: true });
      assert.match(r73BraceCust1, /color: #ff00aa !important;/, "R73 A4 #5: '{' inside CSS string with allowBracedExpr must not blank following declaration");
      const r73BraceCust2 = blankCssCustomPropDeclsPreservingLines("content: '{'; --x: #ff00aa; color: #112233; --y: '}';", { allowBracedExpr: true });
      assert.doesNotMatch(r73BraceCust2, /#ff00aa/, "R73 A4 #5: '{' inside CSS string with allowBracedExpr must still blank --x: #ff00aa");
      assert.match(r73BraceCust2, /color: #112233;/);

      const r73SvelteChained = '<div class:[&>svg]:w-[13px]={ok} style="color: #ff00aa !important" />\n';
      assert.equal(scanMarkupContexts(r73SvelteChained, { isMarkupSfc: true, braceExprs: true }).openTags.length, 1, "R73 A4 #6: chained Svelte bracket after [&>svg] must parse openTag");
      assert.match(extractImportantStyleSurfacePreservingLines(r73SvelteChained, false, { filePath: "A.svelte", isMarkupSfc: true, braceExprs: true }), /#ff00aa !important/);

      const r73TsArrowSrc = [
        "const f: Fn = <Item>(x) => x;",
        "// dsaf-ignore dsaf/hardcoded-color -- valid brand fallback",
        'const c = "#ff00aa";',
        "const ui = <Item>x</Item>;",
      ].join("\n");
      assert.equal(parseInlineIgnores(r73TsArrowSrc, { filePath: "A.tsx" }).length, 1, "R73 A4 #7: TS generic arrow <Item>(x) => x before later <Item>x</Item> must not parse as open tag");
      assert.doesNotMatch(stripCommentsPreservingLines(r73TsArrowSrc, { filePath: "A.tsx" }), /valid brand fallback/);
      assert.equal(scanMarkupContexts("const u = <Item>(x) => x</Item>;\n", { filePath: "A.tsx" }).openTags.length, 1, "R73 A4 #7: genuine JSX <Item>(x) => x</Item> stays open tag");

      const r73TernaryCss = 'const cls = cond ?\n  css(base, { color: "#ff00aa !important" }) :\n  fallback;\n';
      assert.match(extractImportantStyleSurfacePreservingLines(r73TernaryCss, false, { filePath: "A.ts" }), /#ff00aa !important/, "R73 A4 #8: multiline ternary css(...) call must not be skipped as method declaration");

      assert.equal(
        maskCssUrlsPreservingLines(".a-\\[\\'\\] { background: url(#ff00aa); }\n").trim(),
        ".a-\\[\\'\\] { background:             ; }",
        "R73 A4 #9: escaped quote outside CSS string must not suppress url(...) masking"
      );

      assert.equal(
        normalizeJsCssQuoteEscapesPreservingOffsets('color: #ff00aa;\\nbackground: "\\\\n";\\tdisplay: block;'),
        'color: #ff00aa;  background: "\\\\n";  display: block;',
        "R73 A2 #1: decode odd \\n/\\t JS escapes while preserving even \\\\n"
      );
      const r73TransSafe = transformStyleJsxCssSpansPreservingJs(
        '{{ __html: ":root {\\n--brand: #ff00aa;\\n} .b {\\ncolor: #123456;\\n}" }}',
        blankCssCustomPropDeclsPreservingLines
      );
      assert.match(r73TransSafe, /\.b \{\\ncolor: #123456;\\n\}/, "R73 A2 #1: transformStyleJsxCssSpansPreservingJs must keep JS \\n intact");
      assert.doesNotMatch(r73TransSafe, /#ff00aa/);

      // Round 74 (A4 #1-#9):
      const r74NestedTpl = [
        "const a = `x ${`// fake`}`; const b = `",
        "  // dsaf-ignore dsaf/hardcoded-color -- spoof inside template literal",
        "  color: #ff00aa;",
        "`;",
        "// dsaf-ignore dsaf/important-override -- real waiver on line 5",
        'const c = "red !important";',
      ].join("\n");
      const r74NestedRes = parseInlineIgnores(r74NestedTpl, { filePath: "a.ts" });
      assert.equal(r74NestedRes.length, 1, "R74 A4 #1: nested ${`// fake`} must not spoof template b waiver or swallow line 5 waiver");
      assert.equal(r74NestedRes[0].line, 5);
      assert.equal(r74NestedRes[0].ruleId, "dsaf/important-override");

      const r74MultiTail = [
        "const head = `start",
        "// not comment`; const tail = `",
        "  // dsaf-ignore dsaf/hardcoded-color -- spoof tail",
        "`;",
        "// dsaf-ignore dsaf/important-override -- real tail waiver",
      ].join("\n");
      const r74MultiRes = parseInlineIgnores(r74MultiTail, { filePath: "a.ts" });
      assert.equal(r74MultiRes.length, 1, "R74 A4 #1: multiline template tail closing before backtick must preserve line 5 waiver");
      assert.equal(r74MultiRes[0].line, 5);
      assert.equal(r74MultiRes[0].ruleId, "dsaf/important-override");

      const r74RegexAfterLineCmt = [
        "function f(x) {",
        "  return // check",
        '    /a"/.test(x) ? <svg><path fill="#ff00aa" /></svg> : null;',
        "}",
      ].join("\n");
      assert.equal(findSvgBlockRanges(r74RegexAfterLineCmt, { filePath: "a.tsx" }).length, 1, "R74 A4 #2: regex after return // check must preserve <svg>");

      const r74DivAfterTsBangLineCmt = [
        "<svg data-x={foo! // divide",
        '  / fn("a / b")}>',
        '  <path fill="#ff00aa" />',
        "</svg>",
      ].join("\n");
      assert.equal(findSvgBlockRanges(r74DivAfterTsBangLineCmt, { filePath: "a.tsx" }).length, 1, "R74 A4 #2: division after foo! // comment must not open regex");

      const r74ScriptDiv = [
        "<script>",
        "const x = a // divide",
        '  / fn("a / b") + "</script><div class=outline-none>";',
        "</script>",
        "<p>real</p>",
      ].join("\n");
      const r74ScriptClose = findScriptCloseRaw(r74ScriptDiv, r74ScriptDiv.indexOf("\n") + 1);
      assert.equal(r74ScriptClose?.closeStart, r74ScriptDiv.lastIndexOf("</script>"), "R74 A4 #3: // comment in <script> must preserve lastSig for division");
      assert.deepEqual(
        scanMarkupContexts(r74ScriptDiv, { isMarkupSfc: true }).openTags.map((t) => t.tag),
        ["script", "p"]
      );

      const r74VueStyle = [
        "<script setup>",
        "const x = 1;",
        "</script>",
        "<style>",
        '.card { --a: /foo; content: "/img 1"; color: #ff00aa; } /* dsaf-ignore dsaf/hardcoded-color -- brand swatch */',
        "</style>",
      ].join("\n");
      const r74VueIgnores = parseInlineIgnores(r74VueStyle, { filePath: "C.vue" });
      assert.equal(r74VueIgnores.length, 1, "R74 A4 #4: CSS after </script> in SFC <style> must preserve trailing waiver");
      assert.equal(r74VueIgnores[0].line, 5);
      assert.equal(r74VueIgnores[0].ruleId, "dsaf/hardcoded-color");
      assert.doesNotMatch(
        stripCommentsPreservingLines(r74VueStyle, { filePath: "C.vue", isMarkupSfc: true, braceExprs: false, mustacheExprs: true }),
        /dsaf-ignore/
      );
      assert.equal(
        stripCommentsPreservingLines("<style>\n/* aaa */\n.btn{}</style>", { filePath: "r.html", isMarkupSfc: true, braceExprs: false }),
        "<style>\n         \n.btn{}</style>",
        "R74 A4 #4 regression check: <style> CSS comment must still strip cleanly"
      );

      const r74SvgTagCmt = '<svg\n  // icon (v2)\n  viewBox="0 0 24 24"\n><path fill="#ff00aa" /></svg>\n';
      assert.equal(findSvgBlockRanges(r74SvgTagCmt, { filePath: "I.tsx" }).length, 1, "R74 A4 #5: JSX <svg> with // line comment must parse");
      const r74StyleTagCmt = "<style\n  /* theme (v2) */\n  jsx\n>{`.a { color: #ff00aa; }`}</style>\n";
      assert.equal(extractRealStyleBlocks(r74StyleTagCmt, null, { filePath: "S.tsx" }).length, 1, "R74 A4 #5: JSX <style> with /* ... */ comment must parse");

      const r74EscCmt1 = stripCssCommentsInTemplatePreservingLines("/* \\*/ .bad { color: #ff00aa !important; }");
      assert.match(r74EscCmt1, /\.bad \{ color: #ff00aa !important; \}/, "R74 A4 #6: /* \\*/ inside template must close at */");
      const r74EscCmt2 = stripCssCommentsInTemplatePreservingLines("/* *\\/ .bad { color: #ff00aa !important; }");
      assert.match(r74EscCmt2, /\.bad \{ color: #ff00aa !important; \}/, "R74 A4 #6: /* *\\/ inside template must close at *\\/");
      assert.match(
        extractImportantStyleSurfacePreservingLines("const Box = styled.div`/* \\*/ .bad { color: #ff00aa !important; }`;", false),
        /#ff00aa !important/
      );

      const r74FakeStyledDoc = 'const doc = "Example: css`--brand: 1";\nconst real = "#123456";\nconst end = `done`;';
      assert.equal(
        blankStyledTemplateCustomPropsPreservingLines(r74FakeStyledDoc),
        r74FakeStyledDoc,
        "R74 A4 #7: css` inside JS string literal must not blank downstream code"
      );

      assert.equal(isTokenizedTwArbitraryColor("[&>svg]:bg-[hsl(var(--primary))]"), true, "R74 A4 #8: variant prefix before tokenized arbitrary color");
      assert.equal(isTokenizedTwArbitraryColor("data-[state=open]:[color:hsl(var(--primary))]"), true);
      assert.equal(isTokenizedTwArbitraryColor("[&>svg]:bg-[#ff00aa]"), false);
      assert.equal(isTokenizedTwArbitraryColor("[&>svg]:bg-red-500"), false);

      assert.equal(
        maskCssUrlsPreservingLines("/* hero's bg */ .a { background: url(#ff00aa); }", { onlyWithHash: true }),
        "/* hero's bg */ .a { background:             ; }",
        "R74 A4 #9: apostrophe inside CSS /* ... */ comment must not suppress url(#...) masking"
      );

      // Round 75 A4 #1-#8 regressions:
      const r75ThemeSrc = '@theme {\n  --a: /foo;\n  content: "/img 1";\n  /* } */\n  --b: #112233;\n}\n.btn { color: #ff00aa; }\n';
      const r75ThemeMasked = stripTokenBlocksPreservingLines(r75ThemeSrc);
      assert.doesNotMatch(r75ThemeMasked, /#112233/, "R75 A4 #1: /foo inside @theme must not start JS regex and leak --b");
      assert.match(r75ThemeMasked, /#ff00aa/, "R75 A4 #1: regular rule after @theme must remain visible");
      const r75ScssSlashSrc = '.a {\n  $list: (/foo, "/img 1");\n  /* dsaf-ignore dsaf/hardcoded-color -- approved */\n  color: #ff00aa;\n}\n';
      assert.doesNotMatch(
        stripCommentsPreservingLines(r75ScssSlashSrc, { filePath: "a.scss" }),
        /dsaf-ignore/,
        "R75 A4 #1: /foo in SCSS value must not eat dsaf-ignore comment"
      );
      assert.equal(parseInlineIgnores(r75ScssSlashSrc, { filePath: "a.scss" }).length, 1);

      const r75TsxGenMethod = "class C {\n  <T>(x: T) { return x; }\n}\nconst y = /* strip-me */ 1;\n";
      assert.doesNotMatch(stripCommentsPreservingLines(r75TsxGenMethod, { filePath: "C.tsx" }), /strip-me/, "R75 A4 #2: unannotated generic method <T>(x: T) {} in TSX must not open JSX");
      assert.equal(scanMarkupContexts(r75TsxGenMethod, { filePath: "C.tsx" }).proseSpans.length, 0);
      const r75ObjGenMethod = "const o = {\n  [sym]<T>(x: T) { return x; },\n  async <U>(u: U) { return u; }\n};\n/* strip-me */\nconst z = 1;\n";
      assert.doesNotMatch(stripCommentsPreservingLines(r75ObjGenMethod, { filePath: "O.tsx" }), /strip-me/, "R75 A4 #2: computed/async unannotated generic method in TSX must not open JSX");
      const r75RealJsxBrace = "const el = <T>(note) /* keep-prose */ {x}</T>;\n";
      assert.match(stripCommentsPreservingLines(r75RealJsxBrace, { filePath: "J.tsx" }), /keep-prose/, "R75 A4 #2 negative: paired JSX <T>(note) /* keep */ {x}</T> must stay JSX");

      const r75TsAngleBang = 'const x = <Foo>bar;\nif (ok) !/a`"/.test(x);\n// strip-ts\nconst y = 1;\n';
      assert.doesNotMatch(stripCommentsPreservingLines(r75TsAngleBang, { filePath: "a.ts" }), /strip-ts/, "R75 A4 #3: non-JSX .ts <Foo> must not confuse isTsNonNullBang");
      const r75TsxNestedParen = 'const fn = <T>(a: Array<(x: T)>) => a;\nif (ok) !/a`"/.test(x);\n// strip-tsx\nconst y = 1;\n';
      assert.doesNotMatch(stripCommentsPreservingLines(r75TsxNestedParen, { filePath: "a.tsx" }), /strip-tsx/, "R75 A4 #3: generic arrow with nested parens must not confuse isTsNonNullBang");

      const r75CmpSemi = "const ok = css < b;\nconst msg = x > `--tok: #112233; color: #ff00aa !important;`;\n";
      assert.doesNotMatch(extractImportantStyleSurfacePreservingLines(r75CmpSemi, false, { filePath: "a.ts" }), /!important/, "R75 A4 #4: comparison css < b; must not span ; into next statement template");
      assert.equal(blankStyledTemplateCustomPropsPreservingLines(r75CmpSemi, null, { filePath: "a.ts" }), r75CmpSemi);
      assert.equal(findCssInJsTemplateRanges(r75CmpSemi, null, { filePath: "a.ts" }).length, 0);
      assert.match(
        extractImportantStyleSurfacePreservingLines("const Box = styled<{ $open?: boolean }>.div`color: #ff00aa !important;`;\n", false, { filePath: "a.tsx" }),
        /#ff00aa !important/,
        "R75 A4 #4 positive: valid styled<{ $open?: boolean }>.div`` must remain recognized"
      );

      for (const tplCase of [
        "const a = 1;\nsql `/* keep */ 'x'`;\n// strip-after\n",
        "sql `/* keep */ 'x'`;\n// strip-after\n",
      ]) {
        const stripped = stripCommentsPreservingLines(tplCase, { filePath: "a.ts" });
        assert.match(stripped, /\/\* keep \*\//, `R75 A4 #5: standalone spaced tagged template must preserve template comment: ${tplCase}`);
        assert.doesNotMatch(stripped, /strip-after/, `R75 A4 #5: trailing // comment after spaced tagged template must strip: ${tplCase}`);
      }

      const r75StyleCssQuote = '<style>.a::after { content: "css`"; }</style>\n<p>This is !important prose</p>\n';
      assert.doesNotMatch(
        extractImportantStyleSurfacePreservingLines(r75StyleCssQuote, false, { filePath: "a.html", isMarkupSfc: true, braceExprs: false }),
        /!important/,
        "R75 A4 #6: css` inside <style> string literal must not leak downstream prose"
      );
      assert.equal(findCssInJsTemplateRanges(r75StyleCssQuote, null, { filePath: "a.html", isMarkupSfc: true, braceExprs: false }).length, 0);
      const r75StyleCssProp = '<style>.a::after { content: "css`"; }</style>\n<p>--keep: 1;</p>\n';
      assert.equal(blankStyledTemplateCustomPropsPreservingLines(r75StyleCssProp, null, { filePath: "a.html", isMarkupSfc: true, braceExprs: false }), r75StyleCssProp);

      for (const dotKwCase of [
        "const x = mod.\n  default / fn(`a / g `);\n// strip-me\nconst y = 1;\n",
        "const x = obj./* note */default / fn(`a / g `);\n// strip-me\nconst y = 1;\n",
      ]) {
        const outDot = stripCommentsPreservingLines(dotKwCase, { filePath: "a.js" });
        assert.doesNotMatch(outDot, /strip-me|note/, `R75 A4 #7: member access dot across whitespace/comment before keyword must not start regex: ${dotKwCase}`);
      }

      const r75ScssLineImp = '// " color: red !important;\n.btn { color: #112233 !important; }\n';
      const r75ScssOut = extractImportantStyleSurfacePreservingLines(r75ScssLineImp, true, { filePath: "a.scss" });
      assert.doesNotMatch(r75ScssOut, /red/, "R75 A4 #8: SCSS // line comment with quote must strip cleanly when isStyle=true");
      assert.match(r75ScssOut, /#112233 !important/, "R75 A4 #8: SCSS rule after // comment must preserve !important");

      // Round 76 #2 parity + #5 non-JSX allowJsx forwarding + #6 SFC template colon-regex quote tracking:
      assert.equal(
        isTokenizedTwArbitraryColor("[border-top-color:oklch(from_var(--brand)_0.7_c_h)]"),
        true,
        "R76 #2 parity: logical/physical border property prefix must work in isTokenizedTwArbitraryColor"
      );
      assert.equal(isTokenizedTwArbitraryColor("[border-top-color:oklch(from_#ff00aa_0.7_c_h)]"), false);

      const r76VueTs = [
        '<script lang="ts">',
        "const x = <Foo>bar;",
        'if (ok) !/`"/.test(x);',
        "</script>",
        '<template><div style="color: #ff00aa"></div></template>',
        "",
      ].join("\n");
      assert.ok(findScriptCloseRaw(r76VueTs, r76VueTs.indexOf(">") + 1, false), "R76 #5: findScriptCloseRaw must close <script lang='ts'> after <Foo> and !/`\"/");
      assert.deepEqual(
        scanMarkupContexts(r76VueTs, { isMarkupSfc: true, braceExprs: false, mustacheExprs: true, filePath: "A.vue" }).openTags.map((t) => t.tag),
        ["script", "template", "div"]
      );

      const r76AstroFm = [
        "---",
        "const x = <Foo>bar;",
        'if (ok) !/`"/.test(x);',
        "// dsaf-ignore dsaf/hardcoded-color -- valid frontmatter waiver",
        'const color = "#ff00aa";',
        "---",
        '<div class="outline-none">real</div>',
        "",
      ].join("\n");
      const r76AstroIg = parseInlineIgnores(r76AstroFm, { filePath: "A.astro", isMarkupSfc: true, braceExprs: true });
      assert.equal(r76AstroIg.length, 1, "R76 #5: Astro frontmatter waiver after <Foo> + !/`\"/ must parse");
      assert.equal(r76AstroIg[0].line, 4);
      assert.doesNotMatch(
        stripCommentsPreservingLines(r76AstroFm, { filePath: "A.astro", isMarkupSfc: true, braceExprs: true }),
        /valid frontmatter waiver/
      );
      assert.deepEqual(
        scanMarkupContexts(r76AstroFm, { filePath: "A.astro", isMarkupSfc: true, braceExprs: true }).openTags.map((t) => t.tag),
        ["div"]
      );

      const r76TsStyled = [
        "const Box = styled.div`",
        '  --a: ${(() => { const x = <Foo>bar; if (ok) !/`"/.test(x); return "#112233"; })()};',
        '  ${(() => { const y = <Bar>baz; if (ok) !/`"/.test(y); return "outline: none;"; })()}',
        "  color: #ff00aa !important;",
        "`;",
        "",
      ].join("\n");
      assert.equal(findCssInJsTemplateRanges(r76TsStyled, null, { filePath: "a.ts" }).length, 1);
      assert.match(extractImportantStyleSurfacePreservingLines(r76TsStyled, false, { filePath: "a.ts" }), /#ff00aa !important/);

      const r76SvelteColon = [
        '<div data-ok={cond ? /x/ : /k: "/.test(v)} class="p-4',
        "  /* dsaf-ignore dsaf/hardcoded-color -- spoofed inside attr */",
        '" style="color: #ff00aa" />',
        "",
      ].join("\n");
      assert.deepEqual(
        parseInlineIgnores(r76SvelteColon, { filePath: "Comp.svelte", isMarkupSfc: true, braceExprs: true }),
        [],
        "R76 #6: Svelte colon-preceded regex in {expr} must not invert class attribute quotes"
      );
      assert.equal(
        applyIgnores(
          [{ file: "Comp.svelte", line: 3, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "#ff00aa" }],
          r76SvelteColon,
          "Comp.svelte",
          { reportUnusedIgnores: true }
        ).active.length,
        1
      );

      const r76VueColon = [
        "<template>",
        '  <div>{{ cond ? /x/ : /k: "/.test(v) }} <span class="p-4',
        "    /* dsaf-ignore dsaf/hardcoded-color -- spoofed inside attr */",
        '  " style="color: #ff00aa" /></div>',
        "</template>",
        "",
      ].join("\n");
      assert.deepEqual(
        parseInlineIgnores(r76VueColon, { filePath: "Comp.vue", isMarkupSfc: true, braceExprs: false, mustacheExprs: true }),
        [],
        "R76 #6: Vue mustache colon-preceded regex must not invert class attribute quotes"
      );

      // Round 77 #3: block/line comments before TS generics must not leak into preCtx
      for (const r77GenSrc of [
        "const id = /* identity */ <T>(x: T) => x;\n",
        "const id = /* very long explanatory block comment exceeding thirty two characters */ <T>(x: T) => x;\n",
        "const id = async /* note */ <T>(x: T) => x;\n",
        "const fn = /* note */\n  <T>(x: T): T => x;\n",
      ]) {
        assert.equal(scanMarkupContexts(r77GenSrc, { filePath: "a.tsx" }).openTags.length, 0, `R77 #3: ${r77GenSrc.trim()}`);
      }
      assert.equal(
        parseInlineIgnores(
          "const id = /* doc */ <T>(x: T) => x;\n// dsaf-ignore dsaf/hardcoded-color -- brand swatch fallback\nconst c = '#ff00aa';\n",
          { filePath: "a.tsx" }
        ).length,
        1,
        "R77 #3: waiver after comment-preceded TS generic must stay active"
      );

      // Round 77 #4: URL https://, same-line //, unclosed quotes, and SFC markup must not spoof TS call-sig rejection
      const r77UrlJsx = "{ <p>(note): item A; https://example.com /* dsaf-ignore dsaf/hardcoded-color -- spoof */</p> }";
      assert.equal(scanMarkupContexts(r77UrlJsx, { filePath: "A.tsx" }).openTags.filter((t) => t.tag === "p").length, 1);
      assert.deepEqual(parseInlineIgnores(r77UrlJsx, { filePath: "A.tsx" }), []);
      const r77SvgUrl = "{ <svg>(note): item A; https://www.w3.org/2000/svg</svg> }";
      assert.equal(findSvgBlockRanges(r77SvgUrl, false, { filePath: "A.tsx" }).length, 1);
      const r77SvelteSlash = "<p>(note): item A; // ok /* dsaf-ignore dsaf/hardcoded-color -- spoof */</p>\n";
      assert.equal(scanMarkupContexts(r77SvelteSlash, { isMarkupSfc: true, braceExprs: true }).openTags.length, 1);
      assert.deepEqual(parseInlineIgnores(r77SvelteSlash, { filePath: "Comp.svelte", isMarkupSfc: true, braceExprs: true }), []);
      const r77JsxSameLineSlash = "export const V = () => <p>(note): item A; // ok /* dsaf-ignore dsaf/hardcoded-color -- spoof */</p>;\n";
      assert.equal(scanMarkupContexts(r77JsxSameLineSlash, { filePath: "V.tsx" }).openTags.filter((t) => t.tag === "p").length, 1);
      assert.deepEqual(parseInlineIgnores(r77JsxSameLineSlash, { filePath: "V.tsx" }), []);
      const r77TsStrClose = 'const fn = <T>(x: T) => "</T>";\nexport const V = () => <T />;';
      assert.equal(scanMarkupContexts(r77TsStrClose, { filePath: "A.tsx" }).openTags.filter((t) => t.tag === "t").length, 1);

      // Round 77 #5: paired JSX elements starting with () => / (x: T) => / (...args) => / (x: T): R => must stay JSX
      for (const r77CodeSrc of [
        'export const Docs = () => <code>() => /* dsaf-ignore dsaf/hardcoded-color -- spoof */ "bg-[#ff00aa]"</code>;\n',
        'export const Docs2 = () => <code>(x: number) => /* dsaf-ignore dsaf/hardcoded-color -- spoof */ x</code>;\n',
        'export const Docs3 = () => <code>(...args) => /* dsaf-ignore dsaf/hardcoded-color -- spoof */ args</code>;\n',
        'export const Docs4 = () => <code>(x: number): string => /* dsaf-ignore dsaf/hardcoded-color -- spoof */ String(x)</code>;\n',
      ]) {
        assert.equal(scanMarkupContexts(r77CodeSrc, { filePath: "Docs.tsx" }).openTags.filter((t) => t.tag === "code").length, 1, `R77 #5: ${r77CodeSrc.trim()}`);
        assert.deepEqual(parseInlineIgnores(r77CodeSrc, { filePath: "Docs.tsx" }), [], `R77 #5 spoof rejected: ${r77CodeSrc.trim()}`);
      }
      assert.equal(scanMarkupContexts("const id = <T>() => 1;\n", { filePath: "A.tsx" }).openTags.length, 0, "R77 #5 negative: unpaired <T>() => remains TS generic");

      // Round 77 #6: blankStyledTemplateCustomPropsPreservingLines must skip comments between styled target and template
      const r77StyledCmt = "const A = styled.div /* box */ `--a: #ff00aa; color: #112233;`;";
      const r77StyledBlank = blankStyledTemplateCustomPropsPreservingLines(r77StyledCmt);
      assert.doesNotMatch(r77StyledBlank, /#ff00aa/);
      assert.match(r77StyledBlank, /#112233/);

      // Round 77 #7: bare #hex alongside var(--*) outside color-mix()/light-dark() must NOT count as tokenized
      assert.equal(isTokenizedTwArbitraryColor("bg-[linear-gradient(var(--a),#ff00aa)]"), false);
      assert.equal(isTokenizedTwArbitraryColor("shadow-[0_2px_var(--s)_#ff00aa]"), false);
      assert.equal(isTokenizedTwArbitraryColor("[border-color:var(--a)_#ff00aa]"), false);
      assert.equal(isTokenizedColorFn("rgb(var(--r) var(--g) var(--b)) #ff00aa"), false);
      assert.equal(isTokenizedTwArbitraryColor("bg-[linear-gradient(var(--a),var(--b))]"), true);
      assert.equal(isTokenizedTwArbitraryColor("bg-[var(--a,#ff00aa)]"), true);
      assert.equal(isTokenizedTwArbitraryColor("bg-[url(#grad),linear-gradient(var(--a),var(--b))]"), true);

      // Round 77 #8: opening-line CSS-in-JS comments, non-leaking single-line templates, and static style="..." / style:prop="..." CSS waivers
      const r77OpenCss = parseInlineIgnores("const Box = styled.div`/* dsaf-ignore dsaf/hardcoded-color -- brand legacy hero */\n  color: #ff0000;\n`;\n", { filePath: "Box.tsx" });
      assert.equal(r77OpenCss.length, 1);
      assert.equal(r77OpenCss[0].isInline, false);
      assert.equal(r77OpenCss[0].targetLine, 2);

      const r77InlineCss = parseInlineIgnores("const Box = styled.div`/* dsaf-ignore dsaf/hardcoded-color -- brand legacy hero */ color: #ff0000;`;\n", { filePath: "Box.tsx" });
      assert.equal(r77InlineCss.length, 1);
      assert.equal(r77InlineCss[0].isInline, true);
      assert.equal(r77InlineCss[0].targetLine, 1);

      const r77NonLeak = parseInlineIgnores('const Box = styled.div`/* dsaf-ignore dsaf/hardcoded-color -- unused inside tpl */`;\nconst x = "#ff0000";\n', { filePath: "Box.tsx" });
      assert.equal(r77NonLeak.length, 1);
      assert.equal(r77NonLeak[0].targetLine, 1, "R77 #8: unused waiver inside closed template must not leak onto next line");
      const r77NonLeakApplied = applyIgnores(
        [{ file: "Box.tsx", line: 2, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "#ff0000" }],
        'const Box = styled.div`/* dsaf-ignore dsaf/hardcoded-color -- unused inside tpl */`;\nconst x = "#ff0000";\n',
        "Box.tsx",
        { reportUnusedIgnores: true }
      );
      assert.equal(r77NonLeakApplied.waived.length, 0);
      assert.equal(r77NonLeakApplied.unusedIgnores.length, 1);
      assert.equal(r77NonLeakApplied.active.filter((f) => f.ruleId === "dsaf/hardcoded-color").length, 1);

      const r77AttrInline = parseInlineIgnores('<div style="/* dsaf-ignore dsaf/hardcoded-color -- brand legacy hero */ color: #ff00aa;" />\n', { filePath: "page.html" });
      assert.equal(r77AttrInline.length, 1);
      assert.equal(r77AttrInline[0].isInline, true);
      assert.equal(r77AttrInline[0].targetLine, 1);

      const r77SvelteAttr = parseInlineIgnores('<div style:color="/* dsaf-ignore dsaf/hardcoded-color -- brand legacy hero */ #ff00aa" />\n', { filePath: "Comp.svelte" });
      assert.equal(r77SvelteAttr.length, 1);
      assert.equal(r77SvelteAttr[0].isInline, true);
      assert.equal(r77SvelteAttr[0].targetLine, 1);

      const r77AttrMulti = parseInlineIgnores('<div style="\n  /* dsaf-ignore dsaf/hardcoded-color -- brand legacy hero */\n  color: #ff00aa;\n" />\n', { filePath: "page.html" });
      assert.equal(r77AttrMulti.length, 1);
      assert.equal(r77AttrMulti[0].isInline, false);
      assert.equal(r77AttrMulti[0].targetLine, 3);

      assert.deepEqual(
        parseInlineIgnores('<div style="content: \'/* dsaf-ignore dsaf/hardcoded-color -- spoof */\'; color: #ff00aa;" />\n', { filePath: "page.html" }),
        [],
        "R77 #8 negative: spoofed comment inside CSS string literal in style attribute must be rejected"
      );
      assert.deepEqual(
        parseInlineIgnores('export const Bad = () => <div style={{ color: "/* dsaf-ignore dsaf/hardcoded-color -- spoof */ #ff00aa" }} />;\n', { filePath: "Bad.tsx" }),
        [],
        "R77 #8 negative: spoofed comment inside JSX style object string must be rejected"
      );
      assert.deepEqual(
        parseInlineIgnores('<div style="color: {ok ? \'/* dsaf-ignore dsaf/hardcoded-color -- spoof */ #ff00aa\' : \'\'}" />\n', { filePath: "Comp.svelte" }),
        [],
        "R77 #8 negative: spoofed comment inside Svelte attribute interpolation must be rejected"
      );

      // Round 78 #8: parseMarkupOpenTagCore must not cross <script> bodyStart when checking preCtx
      const r78ScriptTsx = '<script lang="tsx">\n<T>(x: T) => x;\nconst a = "</script>";\n// dsaf-ignore dsaf/hardcoded-color -- valid brand fallback\nconst c = "#ff00aa";\n</script>';
      const r78ScrClose = findScriptCloseRaw(r78ScriptTsx, r78ScriptTsx.indexOf(">") + 1, true);
      assert.ok(
        r78ScrClose && r78ScrClose.closeStart === r78ScriptTsx.lastIndexOf("</script>"),
        `R78 #8: findScriptCloseRaw must find real closing </script>, got ${JSON.stringify(r78ScrClose)}`
      );
      assert.equal(parseInlineIgnores(r78ScriptTsx, { filePath: "Comp.vue" }).length, 1, 'R78 #8: valid waiver in <script lang="tsx"> starting with <T>(x: T) must parse');
      assert.deepEqual(
        scanMarkupContexts(r78ScriptTsx, { isMarkupSfc: true, braceExprs: false, mustacheExprs: true, filePath: "Comp.vue" }).openTags.map((t) => t.tag),
        ["script"],
        'R78 #8: leading TS generic <T> in <script lang="tsx"> must not push phantom "t" tag'
      );

      // Round 78 #9: ASI newlines and closing } before template literals / spaced tagged templates
      for (const r78TplAsi of [
        "import { sql } from 'db'\nsql `\n  /* dsaf-ignore dsaf/hardcoded-color -- spoofed inside sql template */\n  SELECT 1\n`\n",
        "if (ok) {} sql `\n  /* dsaf-ignore dsaf/hardcoded-color -- spoofed after brace */\n  SELECT 1\n`\n",
        "const a = 1\n`\n  /* dsaf-ignore dsaf/hardcoded-color -- spoofed in ASI template */\n`\n",
        "const a = 1\nfn() `\n  /* dsaf-ignore dsaf/hardcoded-color -- spoofed in ASI call tagged template */\n`\n",
      ]) {
        assert.deepEqual(parseInlineIgnores(r78TplAsi, { filePath: "query.ts" }), [], `R78 #9: template must reject spoofed waiver: ${r78TplAsi.trim()}`);
        assert.equal(
          computeJsOuterStringSpans(r78TplAsi, { filePath: "query.ts" }).some(([a, b]) => r78TplAsi.slice(a, b).includes("spoofed")),
          true,
          "R78 #9: template must be recorded in jsStringSpans"
        );
      }
      assert.equal(
        canStartJsTemplateLiteral("<p>x</p>\n`hello`", "<p>x</p>\n`hello`".indexOf("`")),
        false,
        "R78 #9 negative: standalone closing HTML tag before newline backtick must not falsely look like ASI"
      );
      assert.equal(
        canStartJsTemplateLiteral("const r = <p>x</p>\n`hello`", "const r = <p>x</p>\n`hello`".indexOf("`")),
        true,
        "R125: TSX statement ending in closed JSX tag allows ASI newline template literal"
      );

      // Round 78 #10: odd prose backtick inside paired JSX (params) => / (params): ... must not fall back to TS generic
      const r78OddBt = "export const Docs = () => <code>() => foo bar `baz /* dsaf-ignore dsaf/hardcoded-color -- spoofed inside prose */</code>;\nconst later = `ok`;\n";
      assert.equal(scanMarkupContexts(r78OddBt, { filePath: "Docs.tsx" }).openTags.filter((t) => t.tag === "code").length, 1);
      assert.deepEqual(parseInlineIgnores(r78OddBt, { filePath: "Docs.tsx" }), []);
      const r78TsBt = "const fn = <T>(x: T) => `</T>`;\nexport const V = () => <T />;";
      assert.equal(
        scanMarkupContexts(r78TsBt, { filePath: "V.tsx" }).openTags.filter((t) => t.tag === "t").length,
        1,
        "R78 #10 negative: real TS generic arrow returning template with </T> must stay TS generic"
      );

      // Round 78 #11: PascalCase <Script> / <Style> inside JSX prop expressions must stay JSX (not raw HTML script/style)
      const r78PascalStyle = [
        "export const Page = () => (",
        "  <Layout",
        "    header={",
        "      <Style>",
        "        <span>Keep // prose</span>",
        "        /* dsaf-ignore dsaf/hardcoded-color -- spoof inside Style JSX */",
        "      </Style>",
        "    }",
        "  />",
        ");",
        "",
      ].join("\n");
      assert.deepEqual(parseInlineIgnores(r78PascalStyle, { filePath: "Page.tsx" }), []);
      assert.match(stripCommentsPreservingLines(r78PascalStyle, { filePath: "Page.tsx" }), /Keep \/\/ prose<\/span>/);

      // Round 78 #12: <T /* comment */ = unknown> and >15-space default type params must remain TS generics
      for (const r78DefGen of [
        'export const id = <T /* default type */ = unknown>(x: T) => x;\n// dsaf-ignore dsaf/hardcoded-color -- valid brand fallback\nconst c = "#ff00aa";\n',
        'export const id = <T                 = unknown>(x: T) => x;\n// dsaf-ignore dsaf/hardcoded-color -- valid brand fallback\nconst c = "#ff00aa";\n',
      ]) {
        assert.equal(scanMarkupContexts(r78DefGen, { filePath: "id.tsx" }).openTags.length, 0);
        assert.equal(parseInlineIgnores(r78DefGen, { filePath: "id.tsx" }).length, 1);
      }

      // Round 79 #6: control headers, spread ..., parenthesized callees, new Foo() `...`, and #private tags
      for (const r79ValidTpl of [
        "if (ok) `\n  /* dsaf-ignore dsaf/hardcoded-color -- spoof inside control template */\n`;\n",
        "while (ok) `\n  /* dsaf-ignore dsaf/hardcoded-color -- spoof inside while template */\n`;\n",
        "with (o) `\n  /* dsaf-ignore dsaf/hardcoded-color -- spoof inside with template */\n`;\n",
        "for (x of y) `\n  /* dsaf-ignore dsaf/hardcoded-color -- spoof inside for-of template */\n`;\n",
        "for await (x of y) `\n  /* dsaf-ignore dsaf/hardcoded-color -- spoof inside for-await template */\n`;\n",
        "const a = [...`\n  /* dsaf-ignore dsaf/hardcoded-color -- spoof inside spread array */\n`];\n",
        "fn(...`\n  /* dsaf-ignore dsaf/hardcoded-color -- spoof inside spread arg */\n`);\n",
        "(tag) `\n  /* dsaf-ignore dsaf/hardcoded-color -- spoof inside paren tag */\n`;\n",
        "const y = (tag) `\n  /* dsaf-ignore dsaf/hardcoded-color -- spoof inside assigned paren tag */\n`;\n",
        "const f = new Foo() `\n  /* dsaf-ignore dsaf/hardcoded-color -- spoof inside new Foo() tag */\n`;\n",
        "class C { #t = (x) => x; m() { return this.#t `\n  /* dsaf-ignore dsaf/hardcoded-color -- spoof inside private tag */\n`; } }\n",
        "class D { #t() { return (x) => x; } m() { return this.#t() `\n  /* dsaf-ignore dsaf/hardcoded-color -- spoof inside private call tag */\n`; } }\n",
        "const z = arr[0].tag `\n  /* dsaf-ignore dsaf/hardcoded-color -- spoof inside indexed tag */\n`;\n",
      ]) {
        assert.equal(canStartJsTemplateLiteral(r79ValidTpl, r79ValidTpl.indexOf("`")), true, `R79 #6: must open template literal: ${r79ValidTpl.trim()}`);
        assert.deepEqual(parseInlineIgnores(r79ValidTpl, { filePath: "Mod.tsx" }), [], `R79 #6: spoofed waiver inside template must be rejected: ${r79ValidTpl.trim()}`);
      }
      assert.equal(canStartJsTemplateLiteral("hello world `code`", "hello world `code`".indexOf("`")), false, "R79 #6 negative: bare prose word before backtick must remain false");
      const r79AstroSrc = "---\nif (ok) `\n---\n`;\nconst x = '<div class=\"transition-all\" />';\n---\n// dsaf-ignore dsaf/hardcoded-color -- after frontmatter\nconst c = '#ff00aa';\n";
      assert.equal(findAstroFrontmatterEnd(r79AstroSrc, 4)?.fenceEnd, r79AstroSrc.lastIndexOf("---") + 3, "R79 #6: Astro frontmatter must ignore --- inside control-header template");

      // Round 79 #7: JSX prose backticks before line comment containing backtick and <T>(x: T) => x
      const r79ProseStrip = [
        "export function App() {",
        "  const hint = <kbd>`</kbd>;",
        "  const fn = // note `tick`",
        "  <T>(x: T) => x;",
        "  /* const Box = styled.div`transition: all 0.2s;`; */",
        "  return <div />;",
        "}",
        "",
      ].join("\n");
      assert.doesNotMatch(stripCommentsPreservingLines(r79ProseStrip, { filePath: "App.tsx" }), /transition: all/, "R79 #7: commented code after <T>(x: T) => x must strip cleanly");
      assert.equal(scanMarkupContexts(r79ProseStrip, { filePath: "App.tsx" }).openTags.some((t) => t.tag === "t"), false, "R79 #7: <T> after // note `tick` following <kbd>`</kbd> must not open JSX tag");
      const r79SameLine = "const hint = <kbd>`</kbd>; // note `tick`\n<T>(x: T) => x;\n/* secret */\n";
      assert.doesNotMatch(stripCommentsPreservingLines(r79SameLine, { filePath: "Same.tsx" }), /secret/, "R79 #7: same-line <kbd>`</kbd>; // note `tick` must strip comment");

      // Round 79 #3 & #8: inline waivers in css(`...`), styled("div")(`...`), css={`...`}, style={`...`}, sx={`...`}, and Vue :style / v-bind:style
      for (const [label, src, fp, expLine, expInline] of [
        ["css={``}", '<div css={`\n  /* dsaf-ignore dsaf/hardcoded-color -- brand gradient fallback */\n  color: #ff00aa;\n`} />\n', "A.tsx", 3, false],
        ["style={``}", '<div style={`\n  /* dsaf-ignore dsaf/hardcoded-color -- brand gradient fallback */\n  color: #ff00aa;\n`} />\n', "A.tsx", 3, false],
        ["sx={``}", '<div sx={`\n  /* dsaf-ignore dsaf/hardcoded-color -- brand gradient fallback */\n  color: #ff00aa;\n`} />\n', "A.tsx", 3, false],
        ["css(``)", "const s = css(`\n  /* dsaf-ignore dsaf/hardcoded-color -- brand gradient fallback */\n  color: #ff00aa;\n`);\n", "A.tsx", 3, false],
        ['styled("div")(``)', 'const B = styled("div")(`\n  /* dsaf-ignore dsaf/important-override -- override third-party style */\n  color: red !important;\n`);\n', "A.tsx", 3, false],
        ['css("...")', 'const s = css("/* dsaf-ignore dsaf/hardcoded-color -- inline brand token override */ color: #ff00aa;");\n', "A.tsx", 1, true],
        ["Vue :style block", "<template>\n  <div :style=\"{\n    /* dsaf-ignore dsaf/important-override -- third-party tooltip override */\n    color: 'red !important'\n  }\" />\n</template>\n", "A.vue", 4, false],
        ["Vue :style line", "<template>\n  <div :style=\"{\n    // dsaf-ignore dsaf/important-override -- third-party tooltip override\n    color: 'red !important'\n  }\" />\n</template>\n", "A.vue", 4, false],
        ["Vue v-bind:style ``", '<template>\n  <div v-bind:style="`\n    /* dsaf-ignore dsaf/important-override -- third-party tooltip override */\n    color: red !important;\n  `" />\n</template>\n', "A.vue", 4, false],
      ]) {
        const res = parseInlineIgnores(src, { filePath: fp });
        assert.equal(res.length, 1, `R79 #3/#8 (${label}): expected 1 waiver, got ${JSON.stringify(res)}`);
        assert.equal(res[0].targetLine, expLine, `R79 #3/#8 (${label}): targetLine mismatch`);
        assert.equal(res[0].isInline, expInline, `R79 #3/#8 (${label}): isInline mismatch`);
      }
      for (const r79NegSrc of [
        'const x = "/* dsaf-ignore dsaf/hardcoded-color -- spoof plain string */";\n',
        "function css(x) { return `/* dsaf-ignore dsaf/hardcoded-color -- spoof decl */`; }\n",
        "<template><div :style=\"{ color: '/* dsaf-ignore dsaf/important-override -- spoof */ red !important' }\" /></template>\n",
      ]) {
        assert.deepEqual(parseInlineIgnores(r79NegSrc, { filePath: "Neg.vue" }), [], `R79 negative: must reject spoof: ${r79NegSrc.trim()}`);
      }

      // Round 83 #3: TS generic arguments between styled target and .attrs/.withConfig must preserve ranges, surfaces, and waivers
      const r83ChainSrc = [
        'import styled from "styled-components";',
        'export const B = styled.div<{ $big?: boolean }>.attrs({',
        '  style: { color: "#ff00aa", "--tok": "#123456" },',
        '})`',
        '  /* dsaf-ignore dsaf/important-override -- third-party tooltip specificity */',
        '  background: #112233 !important;',
        '  --priv: #654321;',
        '`;',
        'export const W = styled(Button)<{ $big?: boolean }>.withConfig({ shouldForwardProp: () => true })`',
        '  color: #abcdef !important;',
        '`;',
        "",
      ].join("\n");
      const r83Ranges = findCssInJsTemplateRanges(r83ChainSrc);
      assert.equal(r83Ranges.length, 2, `R83 #3: expected 2 template ranges, got ${r83Ranges.length}`);
      const r83Imp = extractImportantStyleSurfacePreservingLines(r83ChainSrc, false, { filePath: "r83.tsx" });
      assert.equal((r83Imp.match(/!\s*important/g) || []).length, 2);
      assert.ok(r83Imp.includes("#ff00aa"), "R83 #3: .attrs style string must remain in reflex surface");
      const r83NonVar = blankStyledTemplateCustomPropsPreservingLines(r83ChainSrc);
      assert.ok(!r83NonVar.includes("#654321"), "R83 #3: custom prop inside styled.div<T>.attrs(...) template must be blanked");
      const r83Waivers = parseInlineIgnores(r83ChainSrc, { filePath: "r83.tsx" });
      assert.equal(r83Waivers.length, 1, "R83 #3: inline waiver inside styled.div<T>.attrs(...) template must be parsed");
      assert.equal(r83Waivers[0].targetLine, 6);

      // Round 84: HIGH-1 (allowJsx inside styled/sx/style-jsx), MEDIUM-1 (<style jsx>{"..."} & dangerouslySetInnerHTML), MEDIUM-2 (href=//host), LOW-1 (findCssInJsTemplateRanges comments), #5 (.attrs/.withConfig)
      const r84Btn = [
        "const Btn = styled((p) => <button {...p}>Don't click</button>)`",
        "  /* dsaf-ignore dsaf/important-override -- legacy specificity override */",
        "  color: #ff00aa !important;",
        "`;",
        "",
      ].join("\n");
      assert.equal(findCssInJsTemplateRanges(r84Btn, null, { filePath: "Btn.tsx" }).length, 1);
      assert.match(extractImportantStyleSurfacePreservingLines(r84Btn, false, { filePath: "Btn.tsx" }), /#ff00aa !important/);
      assert.equal(parseInlineIgnores(r84Btn, { filePath: "Btn.tsx" }).length, 1);

      const r84CmtTpl = "/* const Ghost = styled.div`color: #111 !important;`; */\nconst Real = styled.div`color: #222;`;\n";
      assert.equal(findCssInJsTemplateRanges(r84CmtTpl, null, { filePath: "Real.tsx" }).length, 1);

      const r84StrWaivers = [
        'export const Sx = () => <style jsx>{"/* dsaf-ignore dsaf/important-override -- third-party CSS injection */\\n.a { color: #ff00aa !important; }"}</style>;',
        'export const Dg = () => <style dangerouslySetInnerHTML={{ __html: "/* dsaf-ignore dsaf/hardcoded-color -- brand hero token exception */\\n.b { color: #112233; }" }} />;',
        "",
      ].join("\n");
      const r84StrRes = parseInlineIgnores(r84StrWaivers, { filePath: "R84Str.tsx" });
      assert.equal(r84StrRes.length, 2, `R84 M1: expected 2 inline waivers, got ${JSON.stringify(r84StrRes)}`);

      const r84ProtoUrl = '<link rel=dns-prefetch href=//cdn.example.com><!-- dsaf-ignore dsaf/important-override -- legacy override -->\n<div style="color: #ff00aa !important;">hi</div>\n';
      for (const fp of ["r84.html", "r84.vue"]) {
        const w = parseInlineIgnores(r84ProtoUrl, { filePath: fp });
        assert.equal(w.length, 1, `R84 M2 (${fp}): unquoted //host must not strip following comment`);
      }
      const r84ProtoStripped = stripCommentsPreservingLines('<link rel=dns-prefetch href=//cdn.example.com><button style="outline: none">X</button>\n', { isMarkupSfc: true, braceExprs: false, filePath: "r84.html" });
      assert.ok(r84ProtoStripped.includes('<button style="outline: none">X</button>'));

      const r84SxImp = extractImportantStyleSurfacePreservingLines('<div sx={{ icon: <span>Don\'t !important</span>, color: "#ff00aa !important" }} />\n', false, { filePath: "X.tsx" });
      assert.equal((r84SxImp.match(/!\s*important/g) || []).length, 1);
      assert.ok(!r84SxImp.includes("</span>"));

      const r84JsxFragClean = cleanStyleBlockTextPreservingLines("{`\n  ${() => <><span>Don't</span><span>It's ok</span></>}\n  .real { outline: none; }\n`}", true);
      assert.ok(!r84JsxFragClean.includes("</span>") && r84JsxFragClean.includes(".real { outline: none; }"));

      const r84NonStyleAttrs = [
        'const L = styled.a.attrs({ href: "/* dsaf-ignore dsaf/important-override -- fake waiver */", title: "#112233 !important" })`color: inherit;`;',
        'const W = styled.div.withConfig({ displayName: "#112233 !important" })`color: inherit;`;',
        "",
      ].join("\n");
      assert.equal(parseInlineIgnores(r84NonStyleAttrs, { filePath: "r84-attrs.tsx" }).length, 0);
      assert.doesNotMatch(extractImportantStyleSurfacePreservingLines(r84NonStyleAttrs, false, { filePath: "r84-attrs.tsx" }), /!important/);

      // Round 85 #1: .attrs((props) => ({ style: ... })) arrow object return
      const r85ArrowAttrs = [
        'import styled from "styled-components";',
        "export const X = styled.div.attrs((props) => ({",
        "  // dsaf-ignore dsaf/important-override -- custom chart override",
        '  style: { color: "#ff00aa !important" },',
        "}))`display: block;`;",
        "export const B = styled.div.attrs((props) => {",
        '  return { style: { color: "#112233 !important" } };',
        "})`display: block;`;",
        'export const N = styled.div.attrs((props) => ({ title: "#445566 !important" }))`display: block;`;',
        "",
      ].join("\n");
      const r85ArrowImp = extractImportantStyleSurfacePreservingLines(r85ArrowAttrs, false, { filePath: "r85-arrow.tsx" });
      assert.ok(r85ArrowImp.includes("#ff00aa !important") && r85ArrowImp.includes("#112233 !important"));
      assert.ok(!r85ArrowImp.includes("#445566"));
      assert.equal(parseInlineIgnores(r85ArrowAttrs, { filePath: "r85-arrow.tsx" }).length, 1);

      // Round 85 #2: --tok custom prop blanking inside nested template ${...}
      const r85TplCust = blankStyledTemplateCustomPropsPreservingLines(
        'const A = styled.div`${(p) => p.on ? `--tok: #123456 !important;` : ""} color: #ff00aa !important;`;',
        null,
        { filePath: "r85-cust.tsx" }
      );
      assert.ok(!r85TplCust.includes("#123456") && r85TplCust.includes("#ff00aa !important"));
      const r85DeclCust = blankCssCustomPropDeclsPreservingLines(
        '${on ? "--tok: #123456 !important;" : ""} color: #ff00aa !important; ${() => ({ "--tok": "#654321" })}',
        { allowTemplateExpr: true, allowJsx: true }
      );
      assert.ok(!r85DeclCust.includes("#123456") && r85DeclCust.includes("#ff00aa !important") && r85DeclCust.includes('"--tok": "#654321"'));

      // Round 85 #4: Vue :class / v-bind:class inline waivers
      const r85VueClassWaiver = [
        "<template>",
        '  <div :class="[',
        "    /* dsaf-ignore dsaf/tailwind-arbitrary -- active badge color from theme */",
        "    on && 'bg-[#ff00aa]'",
        '  ]">hi</div>',
        "</template>",
        "",
      ].join("\n");
      assert.equal(parseInlineIgnores(r85VueClassWaiver, { filePath: "r85-cls.vue" }).length, 1);
      assert.equal(
        parseInlineIgnores('<template><div :class="[\'/* dsaf-ignore dsaf/tailwind-arbitrary -- spoof badge color override */\']">hi</div></template>', { filePath: "r85-cls.vue" }).length,
        0
      );

      // Round 85 #5: untagged backtick template waiver inside ${...}
      const r85UntaggedTplW = [
        'import styled from "styled-components";',
        "export const X = styled.div`",
        '  ${(p) => p.hot ? `/* dsaf-ignore dsaf/hardcoded-color -- custom hot state color */ color: #ff00aa;` : ""}',
        "`;",
        "",
      ].join("\n");
      assert.equal(parseInlineIgnores(r85UntaggedTplW, { filePath: "r85-tpl-w.tsx" }).length, 1);

      // Round 86 A3 HIGH-1: JSX apostrophe inside .attrs(...) must not swallow following style entry
      const r86AttrsJsxApos = [
        'import styled from "styled-components";',
        "export const Card = styled.div.attrs(() => ({",
        "  badge: <span>Don't</span>,",
        "  // dsaf-ignore dsaf/important-override -- apostrophe in JSX before style entry",
        '  style: { color: "#ff00aa !important" },',
        "}))`display: block;`;",
        "export const NonStyle = styled.div.attrs(() => ({",
        "  badge: <span>Don't</span>,",
        '  title: "#445566 !important",',
        "}))`display: block;`;",
        "",
      ].join("\n");
      const r86AttrsImp = extractImportantStyleSurfacePreservingLines(r86AttrsJsxApos, false, { filePath: "r86-attrs-apos.tsx" });
      assert.ok(r86AttrsImp.includes("#ff00aa !important") && !r86AttrsImp.includes("#445566"));
      assert.equal(parseInlineIgnores(r86AttrsJsxApos, { filePath: "r86-attrs-apos.tsx" }).length, 1);

      // Round 86 A4 MEDIUM-1: parenthesized styled("div")(`...`), css(`...`), css("..."), createGlobalStyle(`...`), keyframes(`...`)
      const r86ParenCssInJs = [
        'import styled, { css, createGlobalStyle, keyframes } from "styled-components";',
        'const A = styled("div")(`--tok: #123456 !important; color: #ff00aa !important;`);',
        'const B = css(`--tok: #123456 !important; color: #aa00bb !important;`);',
        'const C = css("--tok: #123456 !important; color: #bb00cc !important;");',
        'const D = createGlobalStyle(`--tok: #123456 !important; color: #cc00dd !important;`);',
        'const E = keyframes(`from { --tok: #123456 !important; color: #dd00ee !important; }`);',
        'function css(x) { return `--tok: #778899 !important;`; }',
        'const helperObj = { css(x) { return `--tok: #8899aa !important;`; } };',
        "",
      ].join("\n");
      const r86ParenBlanked = blankStyledTemplateCustomPropsPreservingLines(r86ParenCssInJs, null, { filePath: "r86-paren.tsx" });
      assert.ok(!r86ParenBlanked.includes("#123456"), "parenthesized CSS-in-JS custom props must be blanked");
      assert.ok(r86ParenBlanked.includes("#ff00aa !important") && r86ParenBlanked.includes("#aa00bb !important") && r86ParenBlanked.includes("#bb00cc !important"));
      assert.ok(r86ParenBlanked.includes("#778899") && r86ParenBlanked.includes("#8899aa"), "non-call helper declarations named css must not be blanked");
      const r86ParenTpls = findCssInJsTemplateRanges(r86ParenCssInJs, null, { filePath: "r86-paren.tsx" });
      assert.equal(r86ParenTpls.length, 4);

      // Round 87 A4 LOW-3: JSX custom component Style prop must not be treated as DOM style attr
      const r87CustomStyle = '<Custom Style={{ color: "#dead00 !important" }} Style="color: #dead00 !important" />\n';
      const r87TsxSurf = extractImportantStyleSurfacePreservingLines(r87CustomStyle, false, { filePath: "C.tsx" });
      assert.ok(!r87TsxSurf.includes("#dead00") && !r87TsxSurf.includes("!important"), `R87 A4-L3: Custom Style prop leaked in C.tsx: ${r87TsxSurf}`);
      const r87HtmlSurf = extractImportantStyleSurfacePreservingLines('<div STYLE="color: #dead00 !important" />\n', false, { filePath: "C.html" });
      assert.ok(r87HtmlSurf.includes("#dead00 !important"), "HTML STYLE attribute must remain case-insensitive");
      assert.equal(
        parseInlineIgnores('<Custom Style="/* dsaf-ignore dsaf/important-override -- fake */ color: red !important" />\n', { filePath: "C.tsx" }).length,
        0
      );
    }
  });

  section("r89", () => {
    // Round 89 regressions: relative color(from ...) and nested color functions inside rejected outer calls
    {
      const r89Rel = findHardcodedColorFunctions(".btn { background: color(from rgb(255, 0, 128) srgb r g b / 0.5); }");
      assert.equal(r89Rel.length, 1);
      assert.equal(isTokenizedColorFn(r89Rel[0].text), false);

      const r89RelTok = findHardcodedColorFunctions(".btn { background: color(from var(--brand) srgb r g b / 0.5); }");
      assert.equal(r89RelTok.length, 1);
      assert.equal(isTokenizedColorFn(r89RelTok[0].text), true);

      assert.equal(isTokenizedColorFn("color-mix(in oklch, var(--a), color(from rgb(255, 0, 128) srgb r g b))"), false);
      assert.equal(isTokenizedColorFn("color-mix(in oklch, var(--a), color(from var(--b) srgb r g b))"), true);
      assert.equal(isTokenizedColorFn("light-dark(var(--a), color(from rgb(255, 0, 128) srgb r g b))"), false);
      assert.equal(isTokenizedColorFn("light-dark(var(--a), color(from var(--b) srgb r g b))"), true);

      const r89Nested = findHardcodedColorFunctions('background: color("brand", rgb(255, 0, 128))');
      assert.equal(r89Nested.length, 1);
      assert.equal(r89Nested[0].text, "rgb(255, 0, 128)");

      assert.equal(findHardcodedColorFunctions("color(from user)").length, 0);
    }
  });

  section("r91", () => {
    // Round 91 A3-M3 (var(--token, rgb(...)) / color-mix(...) fallback parity) & A4-M1 (Svelte quoted style/class {...} JS comments)
    {
      assert.equal(isTokenizedTwArbitraryColor("bg-[var(--c,rgb(255,0,0))]"), true);
      assert.equal(isTokenizedTwArbitraryColor("bg-[var(--c,color-mix(in_srgb,#ff0000_50%,blue))]"), true);
      assert.equal(isTokenizedTwArbitraryColor("bg-[hsl(var(--c,rgb(255,0,0)))]"), true);
      assert.equal(isTokenizedTwArbitraryColor("bg-[linear-gradient(var(--a),rgb(255,0,0))]"), false);
      assert.equal(isTokenizedTwArbitraryColor("bg-[rgba(255,0,170,var(--alpha))]"), false);

      const svelteStyleInline =
        "<div style=\"color: {/* dsaf-ignore dsaf/no-hardcoded-color -- brand palette */ ok ? '#ff00aa' : 'inherit'}\" />\n";
      const r91SvelteStyle = parseInlineIgnores(svelteStyleInline, { filePath: "Comp.svelte" });
      assert.equal(r91SvelteStyle.length, 1);
      assert.equal(r91SvelteStyle[0].isInline, true);
      assert.equal(r91SvelteStyle[0].targetLine, 1);
      const r91StyleApplied = applyIgnores(
        [{ file: "Comp.svelte", line: 1, ruleId: "dsaf/no-hardcoded-color", tier: "reflex", severity: "warning", message: "#ff00aa" }],
        svelteStyleInline,
        "Comp.svelte",
        { reportUnusedIgnores: true }
      );
      assert.equal(r91StyleApplied.waived.length, 1);
      assert.equal(r91StyleApplied.active.filter((f) => f.ruleId === "dsaf/no-hardcoded-color").length, 0);

      const svelteStyleDir =
        "<div style:color=\"{/* dsaf-ignore dsaf/no-hardcoded-color -- brand palette */ '#ff00aa'}\" />\n";
      const r91Dir = parseInlineIgnores(svelteStyleDir, { filePath: "Comp.svelte" });
      assert.equal(r91Dir.length, 1);
      assert.equal(r91Dir[0].isInline, true);
      assert.equal(r91Dir[0].targetLine, 1);

      const svelteStyleMulti =
        "<div style=\"color: {\n  // dsaf-ignore dsaf/no-hardcoded-color -- brand palette\n  ok ? '#ff00aa' : 'inherit'\n}\" />\n";
      const r91StyleMulti = parseInlineIgnores(svelteStyleMulti, { filePath: "Comp.svelte" });
      assert.equal(r91StyleMulti.length, 1);
      assert.equal(r91StyleMulti[0].isInline, false);
      assert.equal(r91StyleMulti[0].targetLine, 3);

      const svelteClassInline =
        "<div class=\"p-2 {/* dsaf-ignore dsaf/no-arbitrary-tailwind -- chart accent */ ok ? 'bg-[#ff00aa]' : ''}\" />\n";
      const r91Class = parseInlineIgnores(svelteClassInline, { filePath: "Comp.svelte" });
      assert.equal(r91Class.length, 1);
      assert.equal(r91Class[0].isInline, true);
      assert.equal(r91Class[0].targetLine, 1);

      const svelteClassMulti =
        "<div class=\"p-2 {\n  // dsaf-ignore dsaf/no-arbitrary-tailwind -- chart accent\n  ok ? 'bg-[#ff00aa]' : ''\n}\" />\n";
      const r91ClassMulti = parseInlineIgnores(svelteClassMulti, { filePath: "Comp.svelte" });
      assert.equal(r91ClassMulti.length, 1);
      assert.equal(r91ClassMulti[0].isInline, false);
      assert.equal(r91ClassMulti[0].targetLine, 3);

      assert.deepEqual(
        parseInlineIgnores(
          "<div class=\"p-2 {ok ? '/* dsaf-ignore dsaf/no-arbitrary-tailwind -- spoof inside string */ bg-[#ff00aa]' : ''}\" />\n",
          { filePath: "Comp.svelte" }
        ),
        [],
        "R91 A4-M1 negative: spoofed comment inside JS string literal in Svelte class attr must be rejected"
      );
      assert.deepEqual(
        parseInlineIgnores(
          '<div style="color: {ok ? \'/* dsaf-ignore dsaf/hardcoded-color -- spoof */ #ff00aa\' : \'\'}" />\n',
          { filePath: "Comp.svelte" }
        ),
        []
      );

      // R98: bracket-bound [--name:value] in @apply must stop before closing ] and preserve trailing utilities & !important
      const r98CssOut = blankCssCustomPropDeclsPreservingLines(".a { @apply [--gap:16px] p-[13px] bg-[#112233] !important; }\n");
      assert.ok(r98CssOut.includes("p-[13px] bg-[#112233] !important;"), `R98 css preserve: ${r98CssOut}`);
      assert.ok(r98CssOut.includes(`[${" ".repeat("--gap:16px".length)}]`), `R98 css balanced []: ${r98CssOut}`);
      const r98VarOut = blankCssCustomPropDeclsPreservingLines(".a { @apply [--x:1px]:bg-[#112233]; }\n");
      assert.ok(r98VarOut.includes(`[${" ".repeat("--x:1px".length)}]:bg-[#112233];`), `R98 css variant: ${r98VarOut}`);
      const r98HexOut = blankCssCustomPropDeclsPreservingLines(".a { @apply [--x:#112233]; }\n");
      assert.ok(!r98HexOut.includes("#112233"), `R98 css [--x:#hex] blanked: ${r98HexOut}`);
      const r98NestOut = blankCssCustomPropDeclsPreservingLines(".a { @apply [--bg:theme(colors.blue[500])] bg-[#112233]; }\n");
      assert.ok(r98NestOut.includes("] bg-[#112233];") && !r98NestOut.includes("500"), `R98 css nested []: ${r98NestOut}`);
      const r98StyledOut = blankStyledTemplateCustomPropsPreservingLines('const Box = styled.div`@apply [--gap:16px] p-[13px] bg-[#112233] !important;`;\n');
      assert.ok(r98StyledOut.includes("p-[13px] bg-[#112233] !important;"), `R98 styled preserve: ${r98StyledOut}`);
      assert.ok(r98StyledOut.includes(`[${" ".repeat("--gap:16px".length)}]`), `R98 styled balanced []: ${r98StyledOut}`);

      // R99 A4-H1: isTsNonNullBang must forward allowJsx so non-JSX .ts <Foo> before // does not break dot lookback
      const r99TsBangSrc = [
        "const x = (<Foo>bar);",
        "const y = obj.",
        "  // note",
        '  return! / 2 + "/"; // strip-r99-h1',
        "",
      ].join("\n");
      assert.doesNotMatch(
        stripCommentsPreservingLines(r99TsBangSrc, { filePath: "Test.ts" }),
        /strip-r99-h1/,
        "R99 A4-H1: non-JSX .ts (<Foo>bar) before // comment must still detect obj.return! non-null assertion"
      );

      // R99 A4-H2: findLineCommentStartOnLine must preserve lastSig across /* ... */ so = /* note */ /"/ parses regex
      const r99BlockCmtSrc =
        'const x = /* note */ /"/.test(s) && fn("rgb(255, 0, 0)"); // dsaf-ignore dsaf/hardcoded-color -- valid brand palette override\n';
      assert.doesNotMatch(
        stripCommentsPreservingLines(r99BlockCmtSrc, { filePath: "Test.ts" }),
        /dsaf-ignore/,
        "R99 A4-H2: /* note */ before /\"/ regex must strip trailing comment"
      );
      const r99BlockWaive = applyIgnores(
        [{ file: "Test.ts", line: 1, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "rgb(255, 0, 0)" }],
        r99BlockCmtSrc,
        "Test.ts",
        { reportUnusedIgnores: true }
      );
      assert.equal(r99BlockWaive.waived.length, 1, "R99 A4-H2: findLineCommentStartOnLine must parse inline waiver after = /* note */ /\"/");
      assert.equal(r99BlockWaive.active.length, 0);

      // R99 A4-H3: statement-boundary JS regex with ':'/';' + quote must not trigger sawCssDelim/cbTopQuote false positive
      const r99StmtBoundaryJs = [
        'if (ok) { /key: "val/.test(x) && fn("rgb(255, 0, 0)"); } // dsaf-ignore dsaf/hardcoded-color -- valid canvas gradient fallback',
        'foo(); /a: "b/.test(x) && fn("rgb(1, 2, 3)"); // strip-r99-h3-semi',
        '/a; "b/.test(x) && fn("rgb(4, 5, 6)"); // strip-r99-h3-start',
        "",
      ].join("\n");
      for (const opts of [{ filePath: "App.tsx" }, {}]) {
        const cleanedH3 = stripCommentsPreservingLines(r99StmtBoundaryJs, opts);
        assert.doesNotMatch(cleanedH3, /dsaf-ignore|strip-r99-h3/, `R99 A4-H3 (${opts.filePath || "no-path"}): must strip JS comments`);
        const h3Waived = applyIgnores(
          [{ file: opts.filePath || "App.tsx", line: 1, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "rgb(255, 0, 0)" }],
          r99StmtBoundaryJs,
          opts.filePath || "App.tsx",
          { reportUnusedIgnores: true }
        );
        assert.equal(h3Waived.waived.length, 1, `R99 A4-H3 (${opts.filePath || "no-path"}): must apply waiver cleanly`);
      }
      const r99RawCssOut = stripCommentsPreservingLines('.a { --p: /foo; content: "x/ baz"; } /* strip-r99-css */\n', { filePath: "a.css" });
      assert.match(r99RawCssOut, /content: "x\/ baz";/, "R99 A4-H3 negative: raw CSS string with '/' must remain intact");
      assert.doesNotMatch(r99RawCssOut, /strip-r99-css/, "R99 A4-H3 negative: raw CSS comment must still strip");
      const r99NoPathCssLikeOut = stripCommentsPreservingLines('.a { /prop: "x/ baz"; } /* strip-r99-nopath */\n');
      assert.match(r99NoPathCssLikeOut, /"x\/ baz";/, "R99 A4-H3 negative: no-path CSS-like property string with '/' must remain intact");
      assert.doesNotMatch(r99NoPathCssLikeOut, /strip-r99-nopath/, "R99 A4-H3 negative: no-path CSS-like comment must still strip");

      // R99 A4-M1: unclosed <script> / <style> in scanJsRange must advance to endIdx rather than rewinding to tagObj.end
      const r99UnclosedScriptNest = scanMarkupContexts('export const A = () => <div><script>const a = "hi";', { filePath: "A.tsx" });
      assert.equal(r99UnclosedScriptNest.jsStringSpans.length, 1, "R99 A4-M1: unclosed nested <script> must scan string once");
      assert.equal(r99UnclosedScriptNest.proseSpans.length, 0, "R99 A4-M1: unclosed nested <script> body must not be treated as JSX prose");

      const r99UnclosedScriptTop = scanMarkupContexts('const a = <script>const s = "hi";', { filePath: "A.tsx" });
      assert.equal(r99UnclosedScriptTop.jsStringSpans.length, 1, "R99 A4-M1: unclosed top-level <script> must scan string once");
      assert.equal(r99UnclosedScriptTop.proseSpans.length, 0);

      const r99UnclosedStyleNest = scanMarkupContexts('export const A = () => <div><style>.a { content: "hi"; }', { filePath: "A.tsx" });
      assert.equal(r99UnclosedStyleNest.jsStringSpans.length, 0, "R99 A4-M1: unclosed nested <style> must not scan CSS strings as JS");
      assert.equal(r99UnclosedStyleNest.proseSpans.length, 0);

      const r99UnclosedStyleTop = scanMarkupContexts('const a = <style>.a { content: "hi"; }', { filePath: "A.tsx" });
      assert.equal(r99UnclosedStyleTop.jsStringSpans.length, 0, "R99 A4-M1: unclosed top-level <style> must not scan CSS strings as JS");
      assert.equal(r99UnclosedStyleTop.proseSpans.length, 0);

      // R100 A4-M1: // line comments inside <script> and <style lang="scss"> must stop before </script> / </style>
      const r100Html = [
        "<script>window.__BOOT__ = true; // inline boot flag</script>",
        "<style>",
        "  .btn { color: #ff00aa !important; }",
        "</style>",
        '<div style="color: #dead00 !important">Bad</div>',
        "",
      ].join("\n");
      const r100HtmlOpts = { filePath: "index.html", isMarkupSfc: true, braceExprs: false };
      const r100Stripped = stripCommentsPreservingLines(r100Html, r100HtmlOpts);
      assert.match(r100Stripped, /<\/script>/, "R100 A4-M1: // before </script> must preserve closing tag");
      assert.equal(
        (extractImportantStyleSurfacePreservingLines(r100Html, false, r100HtmlOpts).match(/!important\b/g) || []).length,
        2,
        "R100 A4-M1: downstream <style> and style= must keep both !important overrides"
      );
      assert.deepEqual(
        scanMarkupContexts(r100Html, r100HtmlOpts).openTags.map((t) => t.tag),
        ["script", "style", "div"],
        "R100 A4-M1: raw <script> scan must close at inline </script>"
      );
      assert.equal(extractRealStyleBlocks(r100Html, null, r100HtmlOpts).length, 1);
      assert.equal(
        parseInlineIgnores("<script>init();// boot</script><!-- dsaf-ignore dsaf/important-override -- intentional widget fallback -->", {
          filePath: "index.html",
        }).length,
        1,
        "R100 A4-M1: same-line HTML comment waiver after </script> must be preserved"
      );
      const r100VueScss = '<style lang="scss">.a { color: red !important; } // inline note</style>';
      const r100VueOpts = { filePath: "Comp.vue", isMarkupSfc: true, braceExprs: false, mustacheExprs: true };
      assert.equal(extractRealStyleBlocks(r100VueScss, null, r100VueOpts).length, 1);
      assert.match(extractImportantStyleSurfacePreservingLines(r100VueScss, false, r100VueOpts), /!important\b/);
      const r100Svelte = "<script>\nlet x = 1; // init</script>\n<div>Text {/* dsaf-ignore dsaf/hardcoded-color -- valid brand chart override */}</div>";
      assert.ok(scanMarkupContexts(r100Svelte, { isMarkupSfc: true, braceExprs: true, filePath: "Comp.svelte" }).jsxChildBraceStarts.size >= 1);
      assert.equal(parseInlineIgnores(r100Svelte, { filePath: "Comp.svelte" }).length, 1);

      const r100FallbackHtml = "<script>init(); // boot</script>Hello";
      assert.deepEqual(
        scanMarkupContexts(r100FallbackHtml, r100HtmlOpts).openTags.map((t) => t.tag),
        ["script"],
        "R100 A4-M1 fallbackClose: <script>init(); // boot</script>Hello must close cleanly when no later </script> follows"
      );
      const r100TwoScripts = "<script>a(); // note</script>\n<script>b();</script>";
      assert.equal(
        findScriptCloseRaw(r100TwoScripts, r100TwoScripts.indexOf(">") + 1, false)?.closeStart,
        r100TwoScripts.indexOf("</script>"),
        "R100 A4-M1: inline // note</script> must close at the first </script>, not a subsequent <script>"
      );

      // R100 A4-L1: multiline inline /* dsaf-ignore ... */ with code on both start and end lines must match findings on endLine
      const r100MultiInline = [
        "const ok = 1; /* dsaf-ignore dsaf/hardcoded-color -- brand palette",
        '   exception for legacy chart */ const bad = "#ff00aa";',
        'const line3 = "#112233";',
      ].join("\n");
      const r100Line2Res = applyIgnores(
        [{ file: "a.tsx", line: 2, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "#ff00aa" }],
        r100MultiInline,
        "a.tsx",
        { reportUnusedIgnores: true }
      );
      assert.equal(r100Line2Res.waived.length, 1, "R100 A4-L1: multiline inline waiver must waive finding on closing endLine");
      assert.equal(r100Line2Res.active.length, 0);
      assert.equal(r100Line2Res.unusedIgnores.length, 0);
      const r100Line3Res = applyIgnores(
        [{ file: "a.tsx", line: 3, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "#112233" }],
        r100MultiInline,
        "a.tsx",
        { reportUnusedIgnores: true }
      );
      assert.equal(r100Line3Res.waived.length, 0, "R100 A4-L1 negative: multiline inline waiver must not spill to line 3");
      assert.equal(r100Line3Res.unusedIgnores.length, 1);
      assert.match(r100Line3Res.unusedIgnores[0].message, /line 1\.\.2/);

      // R101 A4-M1 (findLineCommentStartOnLine multi-line /* ... */ quote), A4-L1 (`with` control paren), A4-M2 (findSvgBlockRanges fallback quotes), A4-M3 (CRLF \\\r\n line continuation)
      const r101McA = '{(() => {\n  return /* multi\n   "quote */ // real comment\n  /`/.test(x);\n})()} <div style={{ color: "#ff00aa" }} />';
      const r101McB = '<div data-x={a! /* multi\n "quote */ // real comment\n / 2} style={{ color: "#ff00aa" }} data-y={1 / 2} />';
      const r101McLong = `{(() => {\n  return /* ${"x".repeat(4200)}\n   "quote */ // real comment\n  /\`/.test(x);\n})()} <div style={{ color: "#ff00aa" }} />`;
      assert.equal(findBalancedDelimEndSimple(r101McA, 0, "{", "}", true), r101McA.indexOf("})()}") + 4, "R101 A4-M1 Repro A balanced end");
      assert.ok(scanMarkupContexts(r101McA, { filePath: "a.tsx" }).openTags.some((t) => t.tag === "div"));
      assert.equal(scanMarkupContexts(r101McB, { filePath: "a.tsx" }).openTags[0]?.exprSpans.length, 3, "R101 A4-M1 Repro B must preserve all 3 exprSpans");
      assert.ok(scanMarkupContexts(r101McLong, { filePath: "a.tsx" }).openTags.some((t) => t.tag === "div"), "R101 A4-M1 >4096 char block comment");

      const r101WithSrc = '<div data-x={(() => { with (o) /`/; a! // real comment\n / 2; })()} style={{ color: "#ff00aa" }} data-y={1 / 2} />';
      const r101WithCtx = scanMarkupContexts(r101WithSrc, { filePath: "a.tsx" });
      assert.equal(r101WithCtx.openTags[0]?.tag, "div", "R101 A4-L1: with (...) control paren must allow trailing /regex/");
      assert.equal(r101WithCtx.jsStringSpans.length, 1);

      const r101Svg1 = '<svg viewBox="0 0 24 24"><text>a <b don\'t</text><path fill="#ff00aa" /></svg>';
      assert.equal(findSvgBlockRanges(r101Svg1, { filePath: "a.tsx" }).length, 1, "R101 A4-M2 SVG prose apostrophe TSX");
      assert.equal(findSvgBlockRanges(r101Svg1, { isMarkupSfc: true, braceExprs: false, filePath: "a.html" }).length, 1, "R101 A4-M2 SVG prose apostrophe HTML");
      const r101Svg2 = '<svg viewBox="0 0 24 24"><text>a <b don\'t</text><path /></svg><p>won\'t</p><svg><rect /></svg>';
      assert.equal(findSvgBlockRanges(r101Svg2, { filePath: "a.tsx" }).length, 2, "R101 A4-M2 must find both SVG blocks across prose apostrophe");

      const r101CrlfSpoof = 'const s = "a \\\r\n// dsaf-ignore dsaf/non-token-spacing -- spoofed";\r\nconst c = "13px";';
      assert.deepEqual(parseInlineIgnores(r101CrlfSpoof, { filePath: "a.ts" }), [], "R101 A4-M3: CRLF string continuation must not spoof dsaf-ignore");

      const r101CrlfCssImp = extractImportantStyleSurfacePreservingLines('.a { content: "a \\\r\nhello"; color: #ff00aa !important; }', true, { filePath: "a.css" });
      assert.match(r101CrlfCssImp, /#ff00aa\s+!important/, "R101 A4-M3: CRLF string continuation must preserve trailing CSS !important");
      const r101CrlfCssFake = extractImportantStyleSurfacePreservingLines('.a { content: "a \\\r\n!important"; }', true, { filePath: "a.css" });
      assert.doesNotMatch(r101CrlfCssFake, /!important/, "R101 A4-M3: CRLF string continuation must mask !important inside string");

      const r101CrlfWaive = parseInlineIgnores('.a { content: "a \\\r\nhello"; /* dsaf-ignore dsaf/non-token-spacing -- real waiver reason */ }\r\n.b { padding: 13px; }', { filePath: "a.css" });
      assert.equal(r101CrlfWaive.length, 1, "R101 A4-M3: real CSS waiver after CRLF string continuation must parse");
      const r101CrlfBlank = blankCssCustomPropDeclsPreservingLines('.a {\r\n  --tok: "a \\\r\nhello";\r\n  color: rgb(1, 2, 3);\r\n}');
      assert.match(r101CrlfBlank, /color: rgb\(1, 2, 3\);/, "R101 A4-M3: blankCssCustomPropDecls must preserve next declaration after CRLF --tok");

      const r101CrlfScript = '<script>\r\nconst s = "a \\\r\n</script>";\r\nconst real = "#ff00aa";\r\n</script>';
      assert.equal(findScriptCloseRaw(r101CrlfScript, 8, false)?.closeStart, r101CrlfScript.lastIndexOf("</script>"), "R101 A4-M3: findScriptCloseRaw CRLF continuation");
      const r101CrlfStyle = '<style>\r\n.a { content: "a \\\r\n</style>"; }\r\n.b { color: #ff00aa; }\r\n</style>';
      assert.equal(findStyleCloseRaw(r101CrlfStyle, 7)?.closeStart, r101CrlfStyle.lastIndexOf("</style>"), "R101 A4-M3: findStyleCloseRaw CRLF continuation");
      const r101CrlfStripSrc = 'const s = "a \\\r\nhello"; const x = /* strip-block */ "#ff00aa"; // strip me\r\nconst y = 1;';
      const r101CrlfStrip = stripCommentsPreservingLines(r101CrlfStripSrc, { filePath: "a.ts" });
      assert.doesNotMatch(r101CrlfStrip, /strip me|strip-block/, "R101 A4-M3: stripCommentsPreservingLines CRLF continuation must strip comments after string");
      assert.match(r101CrlfStrip, /"#ff00aa"/, "R101 A4-M3: string after CRLF continuation must stay intact");
      assert.equal(scanMarkupContexts(r101CrlfStripSrc, { filePath: "a.ts" }).jsStringSpans.length, 2, "R101 A4-M3: scanMarkupContexts must keep 2 clean JS string spans across CRLF continuation");
    }
  });

  section("r102", () => {
    // R102 regression tests (Area 4 A4-H1..A4-L3 + sister CRLF continuations)
    {
      const crlfCont = "\\" + "\r\n";
      const r102CommentTag = scanMarkupContexts("<div /* c */><span></span></div>", { filePath: "a.tsx" }).openTags;
      assert.equal(r102CommentTag.length, 2, "R102 A4-H1: open tag ending with block comment before > must still parse following tags");
      assert.equal(r102CommentTag[0].selfClosing, false, "R102 A4-H1: block comment before > must not mark open tag selfClosing");

      const r102NonNull = stripCommentsPreservingLines("const z = a /* c */ ! / 2; // strip me\nconst w = 1;", { filePath: "a.ts" });
      assert.doesNotMatch(r102NonNull, /strip me/, "R102 A4-H1: TS non-null ! after block comment must treat following / as division, not regex");
      assert.match(r102NonNull, /const w = 1;/, "R102 A4-H1: code after non-null division must remain intact");

      const r102CssUrl = maskCssUrlsPreservingLines(`a{background:url("x${crlfCont});color:#112233");color:#ff00aa}`, { filePath: "a.css" });
      assert.doesNotMatch(r102CssUrl, /#112233/, "R102 A4-M1: maskCssUrlsPreservingLines must keep full quoted url() masked across CRLF continuation");
      assert.match(r102CssUrl, /#ff00aa/, "R102 A4-M1: style after CRLF-continued url() must remain visible");

      const r102TokStrip = stripTokenBlocksPreservingLines(`:root{--x:"a${crlfCont}}";--c:#112233;} .b{color:#ff00aa}`, { filePath: "a.css" });
      assert.doesNotMatch(r102TokStrip, /#112233/, "R102 A4-M2: stripTokenBlocksPreservingLines must keep } inside CRLF-continued token string");
      assert.match(r102TokStrip, /#ff00aa/, "R102 A4-M2: rules after token block with CRLF-continued string must remain intact");

      const r102JsOuterSrc = `const s = "a${crlfCont}b\\"c"; const t = "#ff00aa";`;
      const r102JsOuter = computeJsOuterStringSpans(r102JsOuterSrc, { filePath: "a.ts" });
      assert.equal(r102JsOuter.length, 2, "R102 A4-M3: computeJsOuterStringSpans must keep 2 spans across CRLF continuation");
      assert.equal(r102JsOuterSrc.slice(r102JsOuter[1][0], r102JsOuter[1][1]), '"#ff00aa"', "R102 A4-M3: second outer string after CRLF continuation must align accurately");

      const r102BlankProps = blankStyledTemplateCustomPropsPreservingLines(
        `const x = css\`--a: \${"v${crlfCont};#112233"}; color: #ff00aa;\`;`,
        null,
        { filePath: "a.ts" }
      );
      assert.doesNotMatch(r102BlankProps, /#112233/, "R102 A4-L1: blankStyledTemplateCustomPropsPreservingLines must keep CRLF-continued expression inside custom prop");
      assert.match(r102BlankProps, /#ff00aa/, "R102 A4-L1: non-custom property after CRLF-continued expression must remain visible");

      const r102Important = extractImportantStyleSurfacePreservingLines(`.a{--x:"a${crlfCont}; !important"; color:#ff00aa;}`, true, { filePath: "a.css" });
      assert.doesNotMatch(r102Important, /!important/, "R102 A4-L2: extractImportantStyleSurfacePreservingLines must keep CRLF-continued string inside custom prop blanked");
      assert.match(r102Important, /#ff00aa/, "R102 A4-L2: following property must remain intact");

      const r102TsxGenSrc = `<Comp<"a${crlfCont}>"> x="1" /><div/>`;
      const r102TsxGenTags = scanMarkupContexts(r102TsxGenSrc, { filePath: "a.tsx" }).openTags;
      assert.equal(r102TsxGenTags.length, 2, "R102 A4-L3: TSX generic string with CRLF continuation must not prematurely close tag");
      assert.equal(r102TsxGenTags[0].end, r102TsxGenSrc.indexOf("<div/>"), "R102 A4-L3: open tag end must span past TSX generic CRLF continuation");

      const r102SvgSrc = `<svg data-x={"a${crlfCont}>"}><rect/></svg>`;
      const r102SvgRanges = findSvgBlockRanges(r102SvgSrc, { filePath: "a.tsx" });
      assert.equal(r102SvgRanges.length, 1, "R102 sister: findSvgBlockRanges must find single range across CRLF continuation");
      assert.equal(r102SvgRanges[0].end, r102SvgSrc.length, "R102 sister: SVG range must span full <svg> across CRLF continuation");

      const r102AstroSrc = `---\nconst s = "a${crlfCont}---";\nconst t = "<style>.bad{}</style>";\n---\n<style>.b{color:#ff00aa}</style>`;
      const r102AstroStyles = extractRealStyleBlocks(r102AstroSrc, null, { filePath: "a.astro", isAstro: true, isMarkupSfc: true });
      assert.equal(r102AstroStyles.length, 1, "R102 sister: Astro frontmatter CRLF continuation must not close frontmatter early");
      assert.equal(r102AstroStyles[0].text, ".b{color:#ff00aa}", "R102 sister: real Astro <style> after frontmatter must be extracted cleanly");
    }
  });

  section("r103", () => {
    // R103 regression tests (Area 4 A4-H1..A4-M3)
    {
      const r103GenArrow = 'export const f = <Foo>(\n  a = x! // note `tick`\n  / fn(`a / g`)\n) => a;\nconst z = <svg><path /></svg>;';
      assert.deepEqual(
        scanMarkupContexts(r103GenArrow, { filePath: "A.tsx" }).openTags.map((t) => t.tag),
        ["svg", "path"],
        "R103 A4-H1: multiline TS generic arrow with ! // `tick` must not swallow subsequent <svg>"
      );
      assert.equal(findSvgBlockRanges(r103GenArrow, { filePath: "A.tsx" }).length, 1, "R103 A4-H1: findSvgBlockRanges must detect <svg> after multiline generic arrow");

      const r103ScriptSfc = `<script lang="tsx">\n${r103GenArrow}\n</script>\n<template><div>hi</div></template>`;
      assert.equal(
        scanMarkupContexts(r103ScriptSfc, { filePath: "A.vue", isMarkupSfc: true, braceExprs: true }).openTags.some((t) => t.tag === "div"),
        true,
        "R103 A4-H1: SFC <script lang='tsx'> must close cleanly after multiline generic arrow"
      );

      const r103ConstGenArrow = 'const g = <const T>(\n  a = x! // note `tick`\n  / fn(`a / g`)\n) => a;\nconst z = <svg><path /></svg>;';
      assert.equal(findSvgBlockRanges(r103ConstGenArrow, { filePath: "A.tsx" }).length, 1, "R103 A4-H1: <const T>(...) => a generic arrow must not break SVG scan");

      const r103LongTpl = `const msg = \`\n${"x".repeat(4200)}\n\`; const r = (x + a)! // note\n/ fn(\`a / g\`);\nexport const Icon = () => <svg><path /></svg>;`;
      assert.equal(findSvgBlockRanges(r103LongTpl, { filePath: "A.tsx" }).length, 1, "R103 A4-M1: >4096-byte multiline template literal must not break ! // rescan");

      const r103AwaitSvg = 'async function f() {\n  return (await // wait\n    <svg><path /></svg>);\n}';
      assert.equal(findSvgBlockRanges(r103AwaitSvg, { filePath: "A.tsx" }).length, 1, "R103 A4-M2: await // comment before <svg> must still detect SVG");

      const r103YieldDiv = 'function* g() {\n  const x = (yield // comment\n  <div>hello ) world</div>);\n}';
      assert.equal(
        scanMarkupContexts(r103YieldDiv, { filePath: "A.tsx" }).openTags.some((t) => t.tag === "div"),
        true,
        "R103 A4-M2: yield // comment before <div> must still detect JSX open tag"
      );

      const r103ArrowCmt = 'fn((x) => // arrow comment\n  <div>hello ) world</div>\n)';
      assert.equal(
        findBalancedDelimEndSimple(r103ArrowCmt, r103ArrowCmt.indexOf("("), "(", ")", true),
        r103ArrowCmt.lastIndexOf(")"),
        "R103 A4-M3: => // comment before JSX must keep JSX balanced inside parens"
      );

      const r103ArrowGap = `fn((x) => /* ${" ".repeat(520)} */ <div>hello ) world</div>)`;
      assert.equal(
        findBalancedDelimEndSimple(r103ArrowGap, r103ArrowGap.indexOf("("), "(", ")", true),
        r103ArrowGap.lastIndexOf(")"),
        "R103 A4-M3: => /* >512 spaces */ before JSX must preserve => lastSig"
      );

      const r103MultiStyleUrl = '<style lang="scss">\n  .hero { background: url(https://cdn.example.com/bg.png); }</style>\n<template><p>hi</p></template>';
      assert.deepEqual(
        scanMarkupContexts(r103MultiStyleUrl).openTags.map((t) => t.tag),
        ["style", "template", "p"],
        "R103 A4-M2: multiline <style> closing on url(https://...) line must still parse following <template>"
      );
    }
  });

  section("r104", () => {
    // R104 regression tests (Area 4 A4-M1..A4-M5, A4-L1..A4-L2)
    {
      const crlf = "\\" + "\r\n";

      // A4-M1: blankCssCustomPropDeclsPreservingLines template-literal escape parity
      const r104TplProp = blankCssCustomPropDeclsPreservingLines('--x: "\\\\\\\\"; color: #ff00aa;', { allowTemplateExpr: true });
      assert.match(r104TplProp, /color:\s*#ff00aa;/, `R104 A4-M1: escaped backslash in template custom prop must not leave quote open: ${r104TplProp}`);
      const r104TplEscQ = blankCssCustomPropDeclsPreservingLines('--x: "\\\\" ; color: #bad;"; color: #ff00aa;', { allowTemplateExpr: true });
      assert.doesNotMatch(r104TplEscQ, /#bad/, "R104 A4-M1: template-escaped quote must stay inside custom prop");
      assert.match(r104TplEscQ, /color:\s*#ff00aa;/, "R104 A4-M1: trailing property after template-escaped quote must remain intact");

      // A4-M2: scanSimpleJsxTagEnd must reject TS generic constraints with extends
      for (const tsSrc of [
        'const f = <T extends "foo">(x: T) => x; // <button class="outline-none" />\nconst ok = 1;',
        'const g = <T extends { a: 1 }>(x: T) => x; // <button class="outline-none" />\nconst ok = 1;',
        'const h = <T extends Foo>(x: T) => x; // <button class="outline-none" /></T>\nconst ok = 1;',
      ]) {
        const stripped = stripCommentsPreservingLines(tsSrc, { filePath: "a.tsx" });
        assert.doesNotMatch(stripped, /outline-none/, `R104 A4-M2: TS generic extends constraint must not masquerade as JSX: ${tsSrc}`);
      }
      const jsxPos = stripCommentsPreservingLines('<Foo extends="bar">https://a.test</Foo>\n<Bar {...props}>https://b.test</Bar>', { filePath: "a.tsx" });
      assert.match(jsxPos, /https:\/\/a\.test/, "R104 A4-M2 positive: JSX extends= attribute must preserve body URL");
      assert.match(jsxPos, /https:\/\/b\.test/, "R104 A4-M2 positive: JSX spread attribute must preserve body URL");

      // A4-M3: isHtmlAttrAssign CRLF continuation
      const r104AttrSrc = `<div title={"a${crlf}} data-k=\\"x\\""} data-ok="1" /><span />`;
      const r104AttrTags = scanMarkupContexts(r104AttrSrc, { filePath: "a.tsx" }).openTags;
      assert.deepEqual(r104AttrTags.map((t) => t.tag), ["div", "span"], "R104 A4-M3: CRLF string inside JSX attr expr must not split tag");

      // A4-M4: hasCloseTagInSameScope CRLF continuation inside quote & template strings
      const r104CloseQ = `const f1 = <Foo>(a = "x${crlf}</Foo>") => a;\nconst b1 = <svg><path /></svg>;`;
      const r104CloseBt = `const f2 = <Foo>(a = \`x${crlf}</Foo>\`) => a;\nconst b2 = <svg><path /></svg>;`;
      assert.equal(findSvgBlockRanges(r104CloseQ, { filePath: "a.tsx" }).length, 1, "R104 A4-M4: CRLF in quoted default arg must not trigger fake </Foo> match");
      assert.equal(findSvgBlockRanges(r104CloseBt, { filePath: "a.tsx" }).length, 1, "R104 A4-M4: CRLF in template default arg must not trigger fake </Foo> match");

      // A4-M5: stripRawCssCommentsPreservingLines CRLF string continuation
      const r104RawCss = `.a { content: "a${crlf}/* keep */"; /* drop */ color: #ff00aa; }`;
      const r104RawOut = stripRawCssCommentsPreservingLines(r104RawCss);
      assert.equal(r104RawOut.length, r104RawCss.length, "R104 A4-M5: length must be preserved");
      assert.match(r104RawOut, /\/\* keep \*\//, "R104 A4-M5: /* keep */ inside CRLF-continued string must remain");
      assert.doesNotMatch(r104RawOut, /drop/, "R104 A4-M5: /* drop */ after CRLF-continued string must be stripped");

      // A4-L1: extractDangerouslySetInnerHtmlExprSpans, extractStyledAttrsStyleValueSpans, stripTrailingTsCastEnd CRLF
      const r104DngSpans = extractDangerouslySetInnerHtmlExprSpans(`<style dangerouslySetInnerHTML={{ __html: "a${crlf}}" }} />`);
      assert.equal(r104DngSpans.length, 1, "R104 A4-L1: dangerouslySetInnerHTML CRLF string continuation must yield 1 span");
      const r104AttrsStr = `p => { const s = "a${crlf}return"; return { style: { color: "#ff00aa" } }; }`;
      const r104AttrsSpans = extractStyledAttrsStyleValueSpans(r104AttrsStr, 0, r104AttrsStr.length, true);
      assert.equal(r104AttrsSpans.length, 1, "R104 A4-L1: styled attrs CRLF continuation must still extract style value span");
      const r104CastStr = `"hello${crlf} as string"`;
      assert.equal(stripTrailingTsCastEnd(r104CastStr, 0, r104CastStr.length), r104CastStr.length, "R104 A4-L1: CRLF string continuation must not trip TS cast stripper");

      // A4-L2: createOpenMarkupCursor must not treat non-SFC leading --- as Astro frontmatter
      const r104TsxDashes = '---\nconst x = 1; // <div class="outline-none" />\n---\nconst y = 2;';
      const r104TsxOut = stripCommentsPreservingLines(r104TsxDashes, { filePath: "a.tsx" });
      assert.doesNotMatch(r104TsxOut, /outline-none/, "R104 A4-L2: non-SFC .tsx leading --- must still strip JS comments");
      const r104AstroPathOut = stripCommentsPreservingLines('---\nconst a = 1; // strip-fm\n---\nhttps://example.com // keep-body\n', { filePath: "Page.astro" });
      assert.doesNotMatch(r104AstroPathOut, /strip-fm/, "R104 A4-L2: .astro filePath must still strip frontmatter comments");
      assert.match(r104AstroPathOut, /https:\/\/example\.com \/\/ keep-body/, "R104 A4-L2: .astro filePath without isMarkupSfc must preserve template body prose");
    }
  });

  section("r105", () => {
    // R105 regression tests (Area 4 A4-H1, A4-H2, A4-M1, A4-L1)
    {
      // A4-H1: hasCloseTagInSameScope must ignore </T> inside JS comments
      for (const cmt of [
        '// dsaf-ignore dsaf/hardcoded-color -- valid brand fallback for </T>',
        '/* dsaf-ignore dsaf/hardcoded-color -- workaround for </T> edge case */',
      ]) {
        const src = `export const id = <T>(x: T) => x;\n${cmt}\nconst c = "#ff00aa";\n`;
        assert.deepEqual(scanMarkupContexts(src, { filePath: "A.tsx" }).openTags, [], `R105 A4-H1: </T> in comment must not turn <T> into JSX (${cmt})`);
        assert.doesNotMatch(stripCommentsPreservingLines(src, { filePath: "A.tsx" }), /dsaf-ignore/, "R105 A4-H1: comment must be stripped");
        assert.equal(parseInlineIgnores(src, { filePath: "A.tsx" }).length, 1, "R105 A4-H1: waiver must be preserved");
      }

      // A4-H2: isTsNonNullBang must treat <T = ...>, <const T>, <in T>, <out T> as TS generics
      for (const hdr of [
        "export const id = <T = unknown>(x: T) => x;",
        "export const id = <const T>(x: T) => x;",
        "export const id = <in T>(x: T) => void 0;",
        "export const id = <out T>(x: T) => x;",
      ]) {
        const src = `${hdr}\nif (ok) !/\`/.test(s);\n// dsaf-ignore dsaf/hardcoded-color -- valid brand fallback\nconst c = "#ff00aa";\n`;
        assert.doesNotMatch(stripCommentsPreservingLines(src, { filePath: "A.tsx" }), /dsaf-ignore/, `R105 A4-H2: ${hdr} must preserve !/regex/ disambiguation`);
        assert.equal(parseInlineIgnores(src, { filePath: "A.tsx" }).length, 1, `R105 A4-H2: ${hdr} must preserve trailing waiver`);
      }

      // A4-M1: findStyleCloseRaw with <style jsx>{...<span>Don't</span>...}</style>
      const r105StyleJsx = [
        "export const Page = () => (",
        "  <div>",
        '    <style jsx>{`${ok ? <span>Don\'t</span> : ""} .btn { color: #ff00aa !important; }`}</style>',
        '    <span style={{ color: "#123 !important" }} title="Example: #abcdef">Don\'t use #ff00aa</span>',
        "  </div>",
        ");",
      ].join("\n");
      assert.equal(extractRealStyleBlocks(r105StyleJsx, null, { filePath: "A.tsx" }).length, 1, "R105 A4-M1: must extract <style jsx> containing JSX apostrophe");
      assert.match(extractImportantStyleSurfacePreservingLines(r105StyleJsx, false, { filePath: "A.tsx" }), /!important/, "R105 A4-M1: must preserve !important");
      assert.ok(scanMarkupContexts(r105StyleJsx, { filePath: "A.tsx" }).openTags.some((t) => t.tag === "span"), "R105 A4-M1: must continue parsing subsequent JSX tags");
      assert.doesNotMatch(maskProseAndDocStringsPreservingLines(r105StyleJsx, { filePath: "A.tsx" }), /use #ff00aa/, "R105 A4-M1: must mask trailing JSX prose #ff00aa");

      // A4-L1: findCssCommentEnd in blankStyledTemplateCustomPropsPreservingLines with escaped \${
      const r105TplEsc = [
        "const S = styled.div`",
        "  /* Example: \\${props => props.bg */",
        "  --tok: #ff00aa;",
        "  color: var(--tok);",
        "`;",
      ].join("\n");
      const r105Blanked = blankStyledTemplateCustomPropsPreservingLines(r105TplEsc, null, { filePath: "A.tsx" });
      assert.doesNotMatch(r105Blanked, /#ff00aa/, `R105 A4-L1: escaped \\${"${"} inside CSS block comment must still close comment and blank --tok: ${r105Blanked}`);
    }
  });

  section("r106", () => {
    // R106 regression tests (Area 4 A4-M1, A4-M2, A4-L1)
    {
      // A4-M1: scanCommentsPreservingLines must remain O(N) on long whitespace runs
      const tWs = performance.now();
      const wsOut = stripCommentsPreservingLines(" ".repeat(16000), { filePath: "a.ts" });
      const wsMs = performance.now() - tWs;
      assert.equal(wsOut.length, 16000, "R106 A4-M1: whitespace length must be preserved");
      assert.ok(wsMs < budgetMs(200), `R106 A4-M1: whitespace scan must be linear (< 200ms), took ${wsMs.toFixed(1)}ms`);

      // C4: window slicing, the recent-results cache, the ASCII whitespace test and the bounded `//` search match the plain versions
      {
        const c4Src = "const a = 1; /* c1 */ const b = `x`; // tail\n".repeat(8);
        const c4Chars = c4Src.split("");
        const c4Masks = [];
        for (const m of c4Src.matchAll(/\/\*.*?\*\/|\/\/.*/g)) {
          maskRangePreservingLines(c4Chars, m.index, m.index + m[0].length);
          c4Masks.push([m.index, m.index + m[0].length, m[0].replace(/[^\n]/g, " ")]);
        }
        for (const [a, b] of [[0, c4Src.length], [5, 20], [15, 16], [30, 300], [50, 50], [300, 999]]) {
          assert.equal(maskedCharsStr(c4Src, c4Chars, c4Masks, a, b), c4Chars.slice(a, b).join(""), `C4: maskedCharsStr(${a}, ${b})`);
        }
        const c4First = scanCommentsPreservingLines(c4Src, false, false, { filePath: "a.ts" });
        const c4Again = scanCommentsPreservingLines(c4Src, true, false, { filePath: "a.ts" });
        assert.equal(c4First.tokens, null, "C4: tokens stay null when not requested");
        assert.equal(c4First.cleaned, c4Chars.join(""), "C4: scan masks both comment kinds");
        assert.equal(c4Again.cleaned, c4First.cleaned, "C4: cached scan returns the same mask");
        assert.equal(c4Again.tokens.length, 16, "C4: cached scan still returns comment tokens");
        c4Again.tokens.length = 0;
        assert.equal(scanCommentsPreservingLines(c4Src, true, false, { filePath: "a.ts" }).tokens.length, 16, "C4: callers get copies of cached tokens");
        for (let cu = 0; cu < 0x10000; cu++) {
          const c4Ch = String.fromCharCode(cu);
          if (isWsChar(c4Ch) !== /\s/.test(c4Ch)) assert.fail(`C4: isWsChar differs from \\s at U+${cu.toString(16)}`);
        }
        const c4Lines = "a = 1;\nb = 2; // c";
        assert.equal(findLineCommentStartOnLine(c4Lines, 0, 6, 0, false), -1, "C4: a // on a later line is not on this line");
        assert.equal(findLineCommentStartOnLine(c4Lines, 7, c4Lines.length, 0, false), 14, "C4: // on the line itself is found");
      }

      // A4-M2: hasCloseTagInSameScope & isMethodPreCtx on JSX prose with unmatched ), (, [
      const r106JsxCloseParen =
        'export function C() {\n  return (\n    <p>(note) {val} ) <span style={{ color: "#fff" }}>// keep</span></p>\n  );\n}\n';
      const r106Ctx1 = scanMarkupContexts(r106JsxCloseParen, { filePath: "A.tsx" });
      assert.ok(r106Ctx1.openTags.some((t) => t.tag === "p"), "R106 A4-M2: <p> with unmatched ) must parse");
      assert.ok(r106Ctx1.openTags.some((t) => t.tag === "span"), "R106 A4-M2: nested <span> after unmatched ) must parse");
      assert.match(stripCommentsPreservingLines(r106JsxCloseParen, { filePath: "A.tsx" }), /\/\/ keep<\/span><\/p>/, "R106 A4-M2: // keep inside JSX prose must be preserved");

      const r106WaiverSrc = [
        "export function C() {",
        "  return (",
        "    <p>(note) {val} )",
        "      {/* dsaf-ignore dsaf/hardcoded-color -- Approved gradient hex override */}",
        '      <span style={{ color: "#fff" }} />',
        "    </p>",
        "  );",
        "}",
      ].join("\n");
      const r106Ignores = parseInlineIgnores(r106WaiverSrc, { filePath: "A.tsx" });
      assert.equal(r106Ignores.length, 1, "R106 A4-M2: standalone waiver inside <p> with unmatched ) must parse");
      assert.equal(r106Ignores[0].isInline, false);
      assert.equal(r106Ignores[0].targetLine, 5);

      const r106ArrowProse =
        'export function C() {\n  return (\n    <p>(note) => ) <span style={{ color: "#fff" }}>// keep</span></p>\n  );\n}\n';
      assert.ok(scanMarkupContexts(r106ArrowProse, { filePath: "A.tsx" }).openTags.some((t) => t.tag === "span"), "R106 A4-M2: arrow-like prose inside <p> must preserve nested <span>");
      assert.match(stripCommentsPreservingLines(r106ArrowProse, { filePath: "A.tsx" }), /\/\/ keep<\/span><\/p>/);

      const r106UnmatchedOpen =
        'export function E() {\n  return (\n    <p>(note) {val} ( see [1 <span style={{ color: "#fff" }}>// keep</span></p>\n  );\n}\n';
      assert.ok(scanMarkupContexts(r106UnmatchedOpen, { filePath: "A.tsx" }).openTags.some((t) => t.tag === "span"), "R106 A4-M2: unmatched ( and [ in JSX prose must not break tag close");
      assert.match(stripCommentsPreservingLines(r106UnmatchedOpen, { filePath: "A.tsx" }), /\/\/ keep<\/span><\/p>/);

      // A4-M2 negative & scaling guards
      const r106TsNeg =
        'const f = <T>(x: T) => x as Array<Foo>;\n// dsaf-ignore dsaf/hardcoded-color -- approved </T> fallback token\nconst c = "#ff00aa";\n';
      assert.deepEqual(scanMarkupContexts(r106TsNeg, { filePath: "A.tsx" }).openTags, [], "R106 A4-M2: TS generic with Array<Foo> and // </T> must stay TS");
      assert.equal(parseInlineIgnores(r106TsNeg, { filePath: "A.tsx" }).length, 1, "R106 A4-M2: waiver after TS generic must remain active");
      const r106NestedCall = "<T>{(<T>(x: T) => x)(1)}</T>";
      assert.deepEqual(
        scanMarkupContexts(r106NestedCall, { filePath: "A.tsx" }).openTags.map((t) => t.tag),
        ["t"],
        "R106 A4-M2: outer <T> wrapping {(<T>(x: T) => x)(1)} must keep outer <T> and not pair inner generic"
      );
      const tRec = performance.now();
      scanMarkupContexts("<T>(x)=>".repeat(24) + "</T>", { filePath: "a.tsx" });
      const recMs = performance.now() - tRec;
      assert.ok(recMs < budgetMs(200), `R106 A4-M2: repeated <T>(x)=> scan must not blow up (< 200ms), took ${recMs.toFixed(1)}ms`);

      // A4-L1: <script lang="tsx"> inside SFC must report inCodeContext() === true
      const r106Sfc1 = "<script lang=\"tsx\">\nfoo()\n'90s \\\n  // keep'; const secret = '#123456';\n</script>";
      const r106Sfc1Out = stripCommentsPreservingLines(r106Sfc1, { filePath: "A.vue", isMarkupSfc: true, braceExprs: false });
      assert.equal(r106Sfc1Out, r106Sfc1, "R106 A4-L1: ASI multiline single-quoted string in <script lang=\"tsx\"> must not trigger contraction mode");
      const r106Sfc2 =
        "<script lang=\"tsx\">\nfoo()\n'90s \\\n  retro /* dsaf-ignore dsaf/hardcoded-color -- approved brand override inside string literal */';\n</script>";
      assert.deepEqual(parseInlineIgnores(r106Sfc2, { filePath: "A.vue" }), [], "R106 A4-L1: waiver inside <script lang=\"tsx\"> multiline string must be ignored");
    }
  });

  section("r107", () => {
    // R107 regression tests (Area 4 A4-1 unquoted SFC attrs & A4-2 generic <Comp<T>> JSX in isTsNonNullBang)
    {
      // A4-1: // and /* in HTML/Vue/Svelte/Astro unquoted attribute values must stay intact
      const r107SpoofHtml = '<a title=foo//dsaf-ignore dsaf/hardcoded-color -- spoof><div style="color: #ff00aa">x</div></a>\n';
      for (const [fp, braceExprs] of [
        ["index.html", false],
        ["App.vue", false],
        ["App.svelte", true],
      ]) {
        assert.equal(
          stripCommentsPreservingLines(r107SpoofHtml, { filePath: fp, isMarkupSfc: true, braceExprs }),
          r107SpoofHtml,
          `R107 A4-1 (${fp}): unquoted attr // must not be stripped as comment`
        );
        assert.deepEqual(
          parseInlineIgnores(r107SpoofHtml, { filePath: fp }),
          [],
          `R107 A4-1 (${fp}): unquoted attr // must not spoof dsaf-ignore waiver`
        );
      }

      const r107GlobHtml = '<div data-glob=src/*><button style="outline: none">x</button></div>\n';
      for (const [fp, braceExprs] of [
        ["index.html", false],
        ["App.svelte", true],
      ]) {
        assert.equal(
          stripCommentsPreservingLines(r107GlobHtml, { filePath: fp, isMarkupSfc: true, braceExprs }),
          r107GlobHtml,
          `R107 A4-1 (${fp}): unquoted attr /* must not open block comment`
        );
      }

      const r107PathHtml = '<a href=/foo/bar title="x/y"><div style="color: #ff00aa">x</div></a>\n';
      assert.equal(
        stripCommentsPreservingLines(r107PathHtml, { filePath: "index.html", isMarkupSfc: true, braceExprs: false }),
        r107PathHtml,
        "R107 A4-1: unquoted /foo/bar path attr must stay intact"
      );

      // A4-1 negatives: Svelte brace expressions & TSX open-tag comments must still be stripped
      assert.doesNotMatch(
        stripCommentsPreservingLines(
          '<div class={ok ? "a" : /* dsaf-ignore dsaf/hardcoded-color -- approved svelte expr waiver */ "b"} />\n',
          { filePath: "App.svelte", isMarkupSfc: true, braceExprs: true }
        ),
        /approved svelte expr waiver/,
        "R107 A4-1 negative: Svelte brace expression comment must still be stripped"
      );
      assert.doesNotMatch(
        stripCommentsPreservingLines(
          '<div /* dsaf-ignore dsaf/hardcoded-color -- approved jsx tag comment */ style={{ color: "#fff" }} />\n',
          { filePath: "A.tsx" }
        ),
        /approved jsx tag comment/,
        "R107 A4-1 negative: TSX open-tag comment must still be stripped"
      );

      // A4-2: generic JSX <Comp<T>> inside control headers in isTsNonNullBang
      for (const [label, head] of [
        ["top-level <Comp<T>>", "if (<Comp<T>>'</Comp>) !/`/.test(x);"],
        ["nested <Box><Box<T>></Box>'</Box>", "if (<Box><Box<T>></Box>'</Box>) !/`/.test(x);"],
        ["arrow type arg <Comp<(x: number) => void>>", "if (<Comp<(x: number) => void>>'</Comp>) !/`/.test(x);"],
        ["extends type arg <Comp<T extends Foo>>", "if (<Comp<T extends Foo>>'</Comp>) !/`/.test(x);"],
      ]) {
        const src = `${head}\n// dsaf-ignore dsaf/hardcoded-color -- brand fallback\nconst c = "#ff00aa";\n`;
        assert.doesNotMatch(
          stripCommentsPreservingLines(src, { filePath: "A.tsx" }),
          /brand fallback/,
          `R107 A4-2 (${label}): line 2 comment must be stripped`
        );
        const ig = parseInlineIgnores(src, { filePath: "A.tsx" });
        assert.equal(ig.length, 1, `R107 A4-2 (${label}): expected 1 ignore directive`);
        assert.equal(ig[0].targetLine, 3, `R107 A4-2 (${label}): expected targetLine=3`);
      }
    }
  });

  section("r108", () => {
    // R108 regression tests (Area 4: JS regex { in cbBrace, .astro inference, and Floor severity clamping)
    {
      const r108RegexMultiline = 'const re = /{ `foo/;\n// dsaf-ignore dsaf/hardcoded-color -- valid brand fallback\nconst c = "#fff";\n';
      assert.doesNotMatch(
        stripCommentsPreservingLines(r108RegexMultiline, { filePath: "a.js" }),
        /valid brand fallback/,
        "R108 A4-1: { in unambiguous JS regex must not suppress comment stripping on next line"
      );
      const r108RegexIg = parseInlineIgnores(r108RegexMultiline, { filePath: "a.js" });
      assert.equal(r108RegexIg.length, 1, "R108 A4-1: expected 1 inline ignore after /{ `foo/");
      assert.equal(r108RegexIg[0].targetLine, 3, "R108 A4-1: expected targetLine=3");
      assert.doesNotMatch(
        stripCommentsPreservingLines('const re = /{ "foo/; // dsaf-ignore dsaf/hardcoded-color -- valid brand fallback\n', { filePath: "a.js" }),
        /valid brand fallback/,
        "R108 A4-1: /{ \"foo/ must not keep trailing inline comment unstripped"
      );
      assert.doesNotMatch(
        stripCommentsPreservingLines('function f() { /{ `foo/.test(x);\n// strip-me\n}\n', { filePath: "a.js" }),
        /strip-me/,
        "R108 A4-1: known JS block /{ `foo/.test(x) must still strip subsequent comments"
      );

      const r108AstroScript = '<p>Press `backtick</p>\n<script>if (ok) !/a`"/.test(x);\n// strip-me\n</script>\n<style>.a{color:red;}</style>\n';
      const r108AstroStripped = stripCommentsPreservingLines(r108AstroScript, { filePath: "Page.astro" });
      assert.doesNotMatch(r108AstroStripped, /strip-me/, "R108 A4-2: .astro <script> without isMarkupSfc must still strip JS comments");
      assert.match(r108AstroStripped, /Press `backtick/, "R108 A4-2: .astro markup prose backtick must remain intact");

      const r108AstroStyle = '---\nconst msg = "<style>.a{color:#111 !important}</style>";\n---\n<style>.b{color:#ff00aa !important;}</style>\n';
      const r108StyleBlocks = extractRealStyleBlocks(r108AstroStyle, null, { filePath: "Page.astro" });
      assert.equal(r108StyleBlocks.length, 1, "R108 A4-2: .astro filePath must infer SFC and extract 1 real <style> block");
      assert.equal(r108StyleBlocks[0].isJsxStyle, false, "R108 A4-2: .astro <style> must not be marked isJsxStyle");
      assert.match(r108StyleBlocks[0].text, /\.b\b/, "R108 A4-2: extracted .astro style block must be .b");
      const r108ImpSurface = extractImportantStyleSurfacePreservingLines(r108AstroStyle, false, { filePath: "Page.astro" });
      assert.match(r108ImpSurface, /#ff00aa !important/, "R108 A4-2: .astro real <style> !important must be preserved");
      assert.doesNotMatch(r108ImpSurface, /#111 !important/, "R108 A4-2: .astro frontmatter string <style> must not leak");

      const r108AstroSvg = '---\nconst fake = "<svg><path /></svg>";\n---\n<svg viewBox="0 0 10 10"><path /></svg>\n';
      assert.equal(
        findSvgBlockRanges(r108AstroSvg, { filePath: "Page.astro" }).length,
        1,
        "R108 A4-2: .astro filePath must ignore frontmatter string <svg> and detect 1 real <svg>"
      );

      const r108FloorFindings = [
        { file: "src/a.css", line: 1, ruleId: "DSAF/NO-TRANSITION-ALL", tier: "reflex", severity: "warning", message: "bad transition" },
        { file: "src/a.css", line: 2, ruleId: "dsaf/custom-floor", tier: "floor", severity: "warning", message: "custom floor" },
      ];
      const r108Sarif = formatSarif(r108FloorFindings);
      assert.equal(r108Sarif.runs[0].results.length, 2);
      for (const res of r108Sarif.runs[0].results) {
        assert.equal(res.level, "error", `R108 A4-3: SARIF result level for ${res.ruleId} must clamp to error`);
        assert.equal(res.properties.tier, "floor", `R108 A4-3: SARIF tier for ${res.ruleId} must be floor`);
      }
      for (const rule of r108Sarif.runs[0].tool.driver.rules) {
        assert.equal(rule.defaultConfiguration.level, "error", `R108 A4-3: SARIF rule level for ${rule.id} must clamp to error`);
        assert.equal(rule.properties.tier, "floor", `R108 A4-3: SARIF rule tier for ${rule.id} must be floor`);
      }
      const r108GhLines = formatGithubAnnotations(r108FloorFindings).split("\n");
      assert.equal(r108GhLines.length, 2, "R108 A4-3: expected 2 GitHub annotation lines");
      for (const line of r108GhLines) {
        assert.ok(line.startsWith("::error "), `R108 A4-3: GitHub Floor annotation must use ::error (${line})`);
        assert.match(line, /\[FLOOR\]/, `R108 A4-3: GitHub Floor annotation must include [FLOOR] (${line})`);
      }
    }
  });

  section("r109", () => {
    // R109 regression tests (Area 4: HTML-attr slash regex gating + literal backslash in scanSimpleJsxTagEnd attrs)
    {
      const r109RegexIgSrc =
        'const ok = /<div\\s+class="/.test(html) ? "<a>" : "<b>"; // dsaf-ignore dsaf/hardcoded-color -- valid brand fallback\nconst c = "#ff00aa";\n';
      assert.doesNotMatch(
        stripCommentsPreservingLines(r109RegexIgSrc, { filePath: "a.ts" }),
        /valid brand fallback/,
        "R109 A4-1: unambiguous JS regex matching HTML attr prefix must not suppress trailing comment"
      );
      const r109RegexIg = parseInlineIgnores(r109RegexIgSrc, { filePath: "a.ts" });
      assert.equal(r109RegexIg.length, 1, "R109 A4-1: trailing dsaf-ignore after /<div\\s+class=\"/ must be parsed");

      const r109RegexTruncSrc = 'const re = /<div\\s+class="/; const hint = "/* >";\nexport const c = "#ff00aa";\n';
      assert.match(
        stripCommentsPreservingLines(r109RegexTruncSrc, { filePath: "a.ts" }),
        /export const c = "#ff00aa";/,
        "R109 A4-1: /<div\\s+class=\"/ before string containing /* > must not swallow remainder of file"
      );

      assert.doesNotMatch(
        stripCommentsPreservingLines(
          'function f() { /<div\\s+class="/.test(html) ? "<a>" : "<b>"; // strip-me\n}\n',
          { filePath: "a.ts" }
        ),
        /strip-me/,
        "R109 A4-1: statement-start regex /<div\\s+class=\"/.test(...) must still strip trailing comment"
      );

      const r109HtmlLinkOut = stripCommentsPreservingLines(
        'export const L = ({ a }: { a: number }) => <div>{a} / <a href="/.well-known">W</a></div>; // strip-me\n',
        { filePath: "A.tsx" }
      );
      assert.doesNotMatch(r109HtmlLinkOut, /strip-me/, "R109 A4-1 negative: real JSX <a href=\"/.well-known\"> must strip trailing comment");
      assert.match(r109HtmlLinkOut, /\/\.well-known/, "R109 A4-1 negative: real JSX <a href=\"/.well-known\"> path must stay intact");

      const r109BalInput = '{(<span title="\\" />)! // c\n / fn("a / b")}';
      assert.equal(
        findBalancedDelimEndSimple(r109BalInput, 0, "{", "}", true),
        r109BalInput.length - 1,
        "R109 A4-2: trailing backslash in JSX string attr must not escape closing quote in findBalancedDelimEndSimple"
      );
      const r109BsIgSrc =
        'export const A = () => <div>{(<span title="\\" />)! // dsaf-ignore dsaf/hardcoded-color -- valid brand fallback\n  / fn("a / b")}</div>;\n';
      assert.doesNotMatch(
        stripCommentsPreservingLines(r109BsIgSrc, { filePath: "A.tsx" }),
        /valid brand fallback/,
        "R109 A4-2: comment after (<span title=\"\\\" />)! must still be stripped"
      );
      assert.equal(
        parseInlineIgnores(r109BsIgSrc, { filePath: "A.tsx" }).length,
        1,
        "R109 A4-2: dsaf-ignore after (<span title=\"\\\" />)! must be parsed"
      );
      const r109BsSvgSrc =
        'const x = (<span title="\\" />)! // comment\n  / fn(`a / b`);\nexport const Icon = () => <svg><path fill="#ff00aa" /></svg>;\n';
      const r109Tags = scanMarkupContexts(r109BsSvgSrc, { filePath: "A.tsx" }).openTags.map((t) => t.tag);
      assert.ok(r109Tags.includes("svg") && r109Tags.includes("path"), `R109 A4-2: expected svg & path tags, got ${r109Tags}`);
      assert.equal(findSvgBlockRanges(r109BsSvgSrc, { filePath: "A.tsx" }).length, 1, "R109 A4-2: trailing <svg> must be preserved");
    }
  });

  section("r116", () => {
    // R116 regression tests (Area 4/Area 3 shared: Stylis // line comments & // dsaf-ignore in CSS templates and <style jsx>)
    {
      const r116TplOut = stripCssCommentsInTemplatePreservingLines(
        [
          ".x {",
          "  // width: 100vw;",
          "  // TODO {",
          "  background-image: url(https://cdn.example.com/a.png);",
          "  mask-image: url(//cdn.example.com/a.png);",
          "  border-image: url(https://cdn.example.com/${id}/a.png);",
          '  content: "//quoted";',
          "}",
        ].join("\n")
      );
      assert.doesNotMatch(r116TplOut, /100vw|TODO/, "R116: stripCssCommentsInTemplatePreservingLines must strip Stylis // comments");
      assert.match(r116TplOut, /https:\/\/cdn\.example\.com\/a\.png/, "R116: must preserve url(https://...)");
      assert.match(r116TplOut, /url\(\/\/cdn\.example\.com\/a\.png\)/, "R116: must preserve protocol-relative url(//...)");
      assert.match(r116TplOut, /https:\/\/cdn\.example\.com\/\$\{id\}\/a\.png/, "R116: must preserve interpolated url(https://...)");
      assert.match(r116TplOut, /"\/\/quoted"/, "R116: must preserve // inside CSS strings");

      const r116StyleJsxBlk = cleanStyleBlockTextPreservingLines(
        "{\`\n  // /* unclosed\n  // don't\n  .x { outline: none; }\n\`}",
        true
      );
      assert.doesNotMatch(r116StyleJsxBlk, /unclosed|don't/, "R116: cleanStyleBlockTextPreservingLines must strip Stylis // comments in <style jsx>");
      assert.match(r116StyleJsxBlk, /\.x\s*\{\s*outline:\s*none;\s*\}/, "R116: // /* unclosed must not swallow trailing CSS rule");

      const r116StyledImp = extractImportantStyleSurfacePreservingLines(
        [
          'import styled from "styled-components";',
          "const B = styled.button\`",
          "  // color: #112233 !important;",
          "  background: url(https://example.com/a.png);",
          "  color: #112233 !important;",
          "\`;",
          "const C = css(\`",
          "  // color: #112233 !important;",
          "  mask: url(//cdn.example.com/a.png);",
          "  color: #112233 !important;",
          "\`);",
        ].join("\n"),
        false,
        { filePath: "a.tsx" }
      );
      assert.equal((r116StyledImp.match(/!important/g) || []).length, 2, `R116: expected only 2 un-commented !important occurrences, got: ${r116StyledImp}`);
      assert.equal((r116StyledImp.match(/#112233/g) || []).length, 2, `R116: expected only 2 un-commented #112233 occurrences, got: ${r116StyledImp}`);

      const r116IgStyled = [
        'import styled from "styled-components";',
        "const B = styled.button\`",
        "  // dsaf-ignore dsaf/hardcoded-color -- temporary legacy token migration",
        "  color: #112233;",
        "\`;",
        "export const C = () => <style jsx>{\`",
        "  // dsaf-ignore dsaf/hardcoded-color -- temporary legacy token migration",
        "  .x { color: #112233; }",
        "\`}</style>;",
      ].join("\n");
      const r116Dirs = parseInlineIgnores(r116IgStyled, { filePath: "a.tsx" });
      assert.equal(r116Dirs.length, 2, `R116: expected 2 // dsaf-ignore directives in CSS templates, got ${r116Dirs.length}`);
      assert.deepEqual(
        r116Dirs.map((d) => [d.ruleId, d.targetLine]),
        [
          ["dsaf/hardcoded-color", 4],
          ["dsaf/hardcoded-color", 8],
        ],
        "R116: // dsaf-ignore directives inside styled and <style jsx> must target next CSS line"
      );
    }
  });

  section("r117", () => {
    // R117 regression tests (Area 4: generic comments, unified tpl/JSX stack in findLineCommentStartOnLine, comments in isInsideOpenMarkupChildren)
    {
      const r117Gen = 'const Title = styled.h1<Props /* ) */>`color: "#112233";`;\n';
      const r117GenBt = r117Gen.indexOf("`");
      assert.equal(endsWithGenericTaggedTemplate(r117Gen, r117GenBt), true, "R117: endsWithGenericTaggedTemplate must skip /* ) */ comment");
      assert.equal(canStartJsTemplateLiteral(r117Gen, r117GenBt), true, "R117: canStartJsTemplateLiteral must skip /* ) */ comment in generic");
      assert.deepEqual(
        scanMarkupContexts(r117Gen, { filePath: "A.tsx" }).jsStringSpans.map(([a, b]) => r117Gen.slice(a, b)),
        ['`color: "#112233";`'],
        "R117: generic /* ) */ must span full template literal rather than inner quoted string"
      );

      const r117MultiGen = [
        "const Card = styled.div<",
        "  Props // )",
        "  /* > // ) */",
        "> /* tail */ `color: #112233;`;",
        "",
      ].join("\n");
      assert.equal(endsWithGenericTaggedTemplate(r117MultiGen, r117MultiGen.indexOf("`")), true, "R117: multiline generic with // ) and /* > // ) */ must resolve");

      const r117Astro = [
        "---",
        "const Box = styled.div<Props /* ) */>`",
        "---",
        "`;",
        "// dsaf-ignore dsaf/hardcoded-color -- real frontmatter waiver",
        'const c = "#ff00aa";',
        "---",
        "<div>Hello</div>",
        "",
      ].join("\n");
      assert.equal(parseInlineIgnores(r117Astro, { filePath: "Page.astro" }).length, 1, "R117: Astro frontmatter waiver after generic /* ) */ template must parse");
      assert.doesNotMatch(stripCommentsPreservingLines(r117Astro, { filePath: "Page.astro" }), /real frontmatter waiver/);

      const r117TplJsx = 'const x = `a ${<div>{"}"}</div>}` + (y)! // note\n  / fn("a / `");\nconst c = "#ff00aa";\n';
      const r117TplCtx = scanMarkupContexts(r117TplJsx, { filePath: "A.tsx" });
      assert.ok(r117TplCtx.jsStringSpans.some(([a, b]) => r117TplJsx.slice(a, b) === '"#ff00aa"'), "R117: ${<div>{\"}\"}</div>} must not corrupt trailing string spans");
      const r117BalExpr = '{const x = `a ${<div>{"}"}</div>}` + (y)! // note\n  / fn("a / }");}';
      assert.equal(findBalancedDelimEndSimple(r117BalExpr, 0, "{", "}", true), r117BalExpr.length - 1, "R117: findBalancedDelimEndSimple must match outer }");
      const r117SvgSrc = 'const x = `a ${<div>{"}"}</div>}` + (y)! // note\n  / fn("a / `");\nconst Icon = () => <svg><path fill="#ff00aa" /></svg>;\n';
      assert.equal(findSvgBlockRanges(r117SvgSrc, { filePath: "A.tsx" }).length, 1, "R117: trailing <svg> after ${<div>{\"}\"}</div>} must be preserved");

      for (const [label, src] of [
        ["line comment <Box /> // <div>", "const a = <Box />;\n// <div>\nconst s = `hello`;\n"],
        ["JSX brace comment {/* <span> */}", "const el = <div>{/* <span> */}<span /></div>;\nconst s = `hello`;\n"],
        ["inline block comment /* <span> */", "<div data-x={() => { /* <span> */ return `hello`; }} />\n"],
      ]) {
        assert.equal(canStartJsTemplateLiteral(src, src.indexOf("`")), true, `R117 (${label}): expected true`);
      }
      const r117InChild = "const el = <div>hello `world`</div>;\n";
      assert.equal(canStartJsTemplateLiteral(r117InChild, r117InChild.indexOf("`")), false, "R117 neg: backtick inside open JSX children must return false");
    }
  });

  section("r119", () => {
    // R119 regression tests (Area 4: bounded-rewind template parity in findLineCommentStartOnLine & same-line close tags in hasCloseTagInSameScope)
    {
      const pad4k = "const p = 1;\n".repeat(360);
      const pad1k = "line\n".repeat(200);

      const f1Html = `<script>\nconst tpl = \`start\n/*\`;\n${pad4k}const y = (a)!\n  // real comment\n  / fn(\`a / (1)\`);\n</script>\n<p>Keep // prose</p>\n`;
      const f1HtmlClose = findScriptCloseRaw(f1Html, f1Html.indexOf("<script>") + "<script>".length, false);
      assert.ok(f1HtmlClose && f1HtmlClose.closeStart === f1Html.indexOf("</script>"), "R119 1a: findScriptCloseRaw must close cleanly past >4KB prior template");
      assert.match(stripCommentsPreservingLines(f1Html, { filePath: "Page.html" }), /<p>Keep \/\/ prose<\/p>/, "R119 1a: HTML prose after </script> must remain intact");

      const f1Tsx = `const tpl = \`start\n/*\`;\n${pad4k}const y = (a)!\n  // real comment\n  / fn(\`a / (1)\`);\nexport const Card = () => <div><svg><path fill="#ff00aa" /></svg></div>;\n`;
      assert.ok(scanMarkupContexts(f1Tsx, { filePath: "A.tsx" }).openTags.length >= 3, "R119 1a: TSX openTags past >4KB template + /* must parse");
      assert.equal(findSvgBlockRanges(f1Tsx, { filePath: "A.tsx" }).length, 1, "R119 1a: TSX <svg> past >4KB template + /* must be preserved");

      const f1StyleTsx = `const s = \`start\n<style>\`;\n${pad4k}const y = (a)!\n  // real comment </style>\n  / fn(\`a / (1)\`);\nexport const Card = () => <div style={{ color: "#ff00aa !important" }} />;\n`;
      assert.ok(scanMarkupContexts(f1StyleTsx, { filePath: "A.tsx" }).openTags.length >= 1, "R119 1b: <style> inside >4KB template must not poison downstream // </style>");

      const f1CloseTsx = `const tpl = \`start\n${pad4k}end\`;\nconst y = (a)!\n/* note */ // real comment\n  / fn(\`a / (1)\`);\nexport const Card = () => <div style={{ color: "#ff00aa !important" }} />;\n`;
      assert.ok(scanMarkupContexts(f1CloseTsx, { filePath: "A.tsx" }).openTags.length >= 1, "R119 1c: */ // comment after closed >4KB template must keep openTags");

      const f1TaggedTpl = `const tpl = \`start\n${pad1k}end\`;\nconst x = sql<Row /* ) */ // )\n>\`SELECT 1\`;\n`;
      assert.equal(endsWithGenericTaggedTemplate(f1TaggedTpl, f1TaggedTpl.indexOf("`SELECT")), true, "R119 1c: endsWithGenericTaggedTemplate must handle >1KB prior template");

      const f2Slash = 'export const V = () => <p>(x: number) => item // ok</p>;\n';
      assert.equal(scanMarkupContexts(f2Slash, { filePath: "V.tsx" }).openTags.length, 1, "R119 2a: <p>(x: number) => item // ok</p> must open <p>");
      assert.match(stripCommentsPreservingLines(f2Slash, { filePath: "V.tsx" }), /\/\/ ok<\/p>;/, "R119 2a: // ok inside JSX prose must stay intact");

      const f2SlashCode = 'export const V = () => <code>(x: number) => `bg-[#ff00aa]` // ok</code>;\n';
      assert.doesNotMatch(maskProseAndDocStringsPreservingLines(f2SlashCode, { filePath: "Docs.tsx" }), /bg-\[#ff00aa\]/, "R119 2a: <code> prose with // must stay masked");

      const f2Quote = 'const arr = [<p>(x: number) => "alpha</p>, "beta"];\n';
      assert.equal(scanMarkupContexts(f2Quote, { filePath: "V.tsx" }).openTags.length, 1, "R119 2b: quote crossing </p> must still open <p>");
      assert.match(maskProseAndDocStringsPreservingLines(f2Quote, { filePath: "V.tsx" }), /, "beta"\];/, "R119 2b: trailing array string after </p> must stay intact");

      const f2Block = 'const arr = [<p>(x: number) => /* a</p>, "/* b */"];\n';
      assert.equal(scanMarkupContexts(f2Block, { filePath: "V.tsx" }).openTags.length, 1, "R119 2b: /* crossing </p> must still open <p>");

      const f2Ignore = 'export const V = () => <p>(x: number) => /* dsaf-ignore dsaf/hardcoded-color -- spoofed inside jsx prose */ item // ok</p>;\n';
      assert.deepEqual(parseInlineIgnores(f2Ignore, { filePath: "V.tsx" }), [], "R119 2c: spoofed dsaf-ignore inside JSX prose must be rejected");
    }
  });

  section("r120", () => {
    {
      // R120 regression tests (Area 4: generic JSX tag in scanSimpleJsxTagEnd + JS regex skipping in hasCloseTagInSameScope)
      const r120Brace = [
        "export const App = () => (",
        "  <div>",
        "    {(() => {",
        "      const y = (<Comp<T>>Don't</Comp>)! // dsaf-ignore dsaf/hardcoded-color -- valid brand fallback",
        "        / fn(`a / b`);",
        "      /* dsaf-ignore dsaf/important-override -- real waiver inside expr */",
        '      return <span style={{ color: "#ff00aa !important" }} />;',
        "    })()}",
        "  </div>",
        ");",
        "",
      ].join("\n");
      const openOuterBrace = r120Brace.indexOf("{(()");
      assert.equal(
        findBalancedDelimEndSimple(r120Brace, openOuterBrace, "{", "}", true),
        r120Brace.indexOf("})()}") + 4,
        "R120 1.1: <Comp<T>>Don't</Comp> must allow outer JSX brace expression to balance"
      );
      const r120Stripped = stripCommentsPreservingLines(r120Brace, { filePath: "A.tsx" });
      assert.doesNotMatch(r120Stripped, /dsaf-ignore dsaf\/hardcoded-color/, "R120 1.1: line comment after (<Comp<T>>Don't</Comp>)! must strip");
      assert.doesNotMatch(r120Stripped, /dsaf-ignore dsaf\/important-override/, "R120 1.1: block comment inside generic-JSX expr must strip");
      const r120Ignores = parseInlineIgnores(r120Brace, { filePath: "A.tsx" });
      assert.equal(r120Ignores.length, 2, `R120 1.1: expected 2 inline ignores, got ${r120Ignores.length}`);
      assert.deepEqual(
        r120Ignores.map((d) => d.ruleId).sort(),
        ["dsaf/hardcoded-color", "dsaf/important-override"],
        "R120 1.1: both dsaf-ignore directives must be extracted"
      );

      const r120Svg = [
        "const f = (<Comp<T>>Don't</Comp>)! // note",
        "  / fn(`a / b`);",
        'export const C = () => <svg><path fill="#ff00aa" /></svg>;',
        "",
      ].join("\n");
      assert.equal(findSvgBlockRanges(r120Svg, { filePath: "A.tsx" }).length, 1, "R120 1.2: <svg> after <Comp<T>>Don't</Comp> must be preserved");
      const r120SvgTags = scanMarkupContexts(r120Svg, { filePath: "A.tsx" }).openTags.map((t) => t.tag);
      for (const expectedTag of ["comp", "svg", "path"]) {
        assert.ok(r120SvgTags.includes(expectedTag), `R120 1.2: openTags must include '${expectedTag}', got ${JSON.stringify(r120SvgTags)}`);
      }

      const r120RegexQuote = 'const fn = <Foo>(x: Foo) => /"/.test(x) ? "#ff00aa" : "</Foo>";\n';
      assert.deepEqual(scanMarkupContexts(r120RegexQuote, { filePath: "A.tsx" }).openTags, [], "R120 2.1: <Foo>(x: Foo) => /\"/.test(x) ... must not open JSX tag");
      assert.match(maskProseAndDocStringsPreservingLines(r120RegexQuote, { filePath: "A.tsx" }), /"#ff00aa"/, "R120 2.1: ternary branch #ff00aa must remain intact");

      const r120RegexBt = [
        "const fn = <Foo>(x: Foo) => /`/.test(x)",
        '  ? "#ff00aa" // dsaf-ignore dsaf/hardcoded-color -- valid brand fallback',
        "  : `</Foo>`;",
        "const ok = ``;",
        "",
      ].join("\n");
      assert.deepEqual(scanMarkupContexts(r120RegexBt, { filePath: "A.tsx" }).openTags, [], "R120 2.2: <Foo>(x: Foo) => /`/ ... must not open JSX tag");
      const r120RegexBtIgnores = parseInlineIgnores(r120RegexBt, { filePath: "A.tsx" });
      assert.equal(r120RegexBtIgnores.length, 1, "R120 2.2: line 2 dsaf-ignore must be extracted");
      assert.equal(r120RegexBtIgnores[0].ruleId, "dsaf/hardcoded-color");
      assert.equal(r120RegexBtIgnores[0].line, 2);
      assert.doesNotMatch(stripCommentsPreservingLines(r120RegexBt, { filePath: "A.tsx" }), /dsaf-ignore dsaf\/hardcoded-color/, "R120 2.2: line 2 comment must strip");
      assert.match(maskProseAndDocStringsPreservingLines(r120RegexBt, { filePath: "A.tsx" }), /"#ff00aa"/, "R120 2.2: line 2 #ff00aa must remain intact");

      const r120NegSlash = "export const V = () => <p>(x: number) => /a</p> / b;\n";
      assert.equal(scanMarkupContexts(r120NegSlash, { filePath: "V.tsx" }).openTags.length, 1, "R120 neg: <p>(x: number) => /a</p> / b must still open <p>");
    }
  });

  section("r122", () => {
    {
      // R122 regression tests (Area 4: multiline JSX rewind + opening-tag comments + forward tsNonNull tracking in findLineCommentStartOnLine)
      const r122Src1 = [
        "export function App(measure: (el: any) => number | null) {",
        "  const ratio = measure(<div>",
        "    Don't</div>)! // convert to base",
        "    / getScale(`a / b`);",
        "  return (",
        "    <>",
        "      <style jsx>{`.a { color: #ff00aa !important; }`}</style>",
        "      <p>Prose #123456</p>",
        '      <svg viewBox="0 0 10 10"><path d="M0 0" /></svg>',
        "    </>",
        "  );",
        "}",
        "",
      ].join("\n");
      assert.equal(
        skipJsRegexInExpr(r122Src1, r122Src1.indexOf("/ getScale"), "!", 0, true, true),
        -1,
        "R122 1: division after multiline <div>\\nDon't</div>)! // comment must not parse as regex"
      );
      const r122Tags1 = scanMarkupContexts(r122Src1, { filePath: "App.tsx" }).openTags.map((t) => t.tag);
      for (const expectedTag of ["div", "style", "p", "svg", "path"]) {
        assert.ok(r122Tags1.includes(expectedTag), `R122 1: openTags must include '${expectedTag}', got ${JSON.stringify(r122Tags1)}`);
      }
      assert.equal(findSvgBlockRanges(r122Src1, { filePath: "App.tsx" }).length, 1, "R122 1: <svg> must be detected");
      assert.equal(extractRealStyleBlocks(r122Src1, null, { filePath: "App.tsx" }).length, 1, "R122 1: <style jsx> block must be detected");
      assert.ok(
        !maskMarkupProsePreservingLines(r122Src1, { filePath: "App.tsx" }).includes("#123456"),
        "R122 1: <p>Prose #123456</p> must be masked"
      );

      const r122Src2 = [
        "const preamble = `ok`;",
        "export function App(measure: (el: any) => number | null) {",
        "  const ratio = measure(<div",
        "    // comment inside opening tag",
        '    id="x">Don\'t</div>)! // convert to base',
        "    / getScale(`a / b`);",
        '  return <svg viewBox="0 0 10 10"><path d="M0 0" /></svg>;',
        "}",
        "",
      ].join("\n");
      assert.equal(
        skipJsRegexInExpr(r122Src2, r122Src2.indexOf("/ getScale"), "!", 0, true, true),
        -1,
        "R122 2: multiline <div // comment> must track JSX body across closing apostrophe line"
      );
      assert.equal(findSvgBlockRanges(r122Src2, { filePath: "App.tsx" }).length, 1, "R122 2: trailing <svg> must be preserved");

      const r122Src3 = [
        "export function App(measure: (el: any) => number | null) {",
        '  const ratio = measure(<div id="x" /* trailing cmt */>Don\'t</div>)! // note',
        "    / getScale(`a / b`);",
        '  return <svg viewBox="0 0 10 10"><path d="M0 0" /></svg>;',
        "}",
        "",
      ].join("\n");
      assert.equal(
        skipJsRegexInExpr(r122Src3, r122Src3.indexOf("/ getScale"), "!", 0, true, true),
        -1,
        "R122 3: trailing block comment before > must not mark <div> as self-closing"
      );
      assert.equal(findSvgBlockRanges(r122Src3, { filePath: "App.tsx" }).length, 1, "R122 3: trailing <svg> must be preserved");

      const r122Src4 = [
        "const a = foo()! // early return",
        "  / bar(`x / y`);",
        "export function App(measure: (el: any) => number | null) {",
        "  const ratio = measure(<div>",
        "    Don't</div>)! // convert",
        "    / getScale(`a / b`);",
        '  return <svg viewBox="0 0 10 10"><path d="M0 0" /></svg>;',
        "}",
        "",
      ].join("\n");
      assert.equal(
        skipJsRegexInExpr(r122Src4, r122Src4.indexOf("/ getScale"), "!", 0, true, true),
        -1,
        "R122 4: earlier foo()! // comment / bar(...) must not poison downstream rewind scan"
      );
      assert.equal(findSvgBlockRanges(r122Src4, { filePath: "App.tsx" }).length, 1, "R122 4: trailing <svg> must be preserved");

      const r122Src5 = "const x = a!\n!/foo/.test(b); // note\n";
      assert.doesNotMatch(
        stripCommentsPreservingLines(r122Src5, { filePath: "App.tsx" }),
        /\/\/ note/,
        "R122 5: ASI newline before logical !/foo/ regex must still strip trailing line comment"
      );
    }
  });

  section("r123", () => {
    {
      // R123 regression tests (Area 4: isTsNonNullBang >8192 window, stripTrailingTsCastEnd binary/comments, multiline JSX attr quotes)
      const cond450 = Array.from({ length: 450 }, (_, i) => `  flag_${i}_long_name`).join(" &&\n");
      const r123sA = `if (\n${cond450}\n) !/a"b/.test(s); // dsaf-ignore all -- fallback\nconst x = 1;\n`;
      assert.doesNotMatch(
        stripCommentsPreservingLines(r123sA, { filePath: "a.ts" }),
        /dsaf-ignore all/,
        "R123 F1-A: >8192-char if(...) !/regex/ must strip trailing comment"
      );
      assert.equal(
        parseInlineIgnores(r123sA, { filePath: "a.ts" }).length,
        1,
        "R123 F1-A: >8192-char if(...) !/regex/ must parse inline waiver"
      );

      const r123sScript = `<script>\nif (\n${cond450}\n) !/a"b" <\\/script>/.test(s);\n</script>`;
      const r123ScriptClose = findScriptCloseRaw(r123sScript, r123sScript.indexOf("<script>") + 8, false);
      assert.equal(
        r123ScriptClose?.closeStart,
        r123sScript.lastIndexOf("</script>"),
        "R123 F1-Script: >8192-char if(...) !/regex/ must close at real </script>"
      );

      const r123sScriptStr = `<script>\nif (\n${cond450}\n) !/a"b/.test(s); const t = "</script>";\n</script>`;
      const r123ScriptStrClose = findScriptCloseRaw(r123sScriptStr, r123sScriptStr.indexOf("<script>") + 8, false);
      assert.equal(
        r123ScriptStrClose?.closeStart,
        r123sScriptStr.lastIndexOf("</script>"),
        "R123 F1-ScriptStr: >8192-char if(...) !/a\"b/ before string </script> must close at real </script>"
      );

      const r123sBal = `{\nif (\n${cond450}\n) !/a"b" }/.test(s);\n}`;
      assert.equal(
        findBalancedDelimEndSimple(r123sBal, 0, "{", "}", true),
        r123sBal.length - 1,
        "R123 F1-Bal: >8192-char if(...) !/regex/ must balance outer brace"
      );

      const r123sJsx = `<div data-x={(() => {\n  if (\n${cond450}\n) !/a"b" } \\/>/.test(s);\n})()} /><span>after</span>`;
      assert.equal(
        skipJsxElementIfAllowed(r123sJsx, 0),
        r123sJsx.indexOf("<span>"),
        "R123 F1-Jsx: >8192-char if(...) !/regex/ must find real self-closing />"
      );

      const r123sB = `<script>\nconst r = (\n  /* ${"a".repeat(450)}\n  if (\n  ${"b".repeat(8000)} */\n  x\n)! / 2 + "a /i </script>";\n</script>`;
      const r123sBClose = findScriptCloseRaw(r123sB, r123sB.indexOf("<script>") + 8, false);
      assert.equal(
        r123sBClose?.closeStart,
        r123sB.lastIndexOf("</script>"),
        "R123 F1-B: >8192-char ( /* if ( */ x )! / 2 must close at real </script>"
      );

      // Finding 2: top-level binary operators after as/satisfies + generic/union/negative-literal casts
      assert.equal(
        unwrapStaticJsPropKey("['color' as const + 'Hover']"),
        "['color' as const + 'Hover']",
        "R123 F2: dynamic key with + after cast must stay un-unwrapped"
      );
      for (const expr of [
        "x as number + 1",
        "x as number - 1",
        "x as number < 5",
        "x as number > 5",
        "x as number === 1",
        "x as string in obj",
        "x as Array<number> + 1",
      ]) {
        assert.equal(stripTrailingTsCastEnd(expr, 0, expr.length), expr.length, `R123 F2: '${expr}' must preserve binary op`);
      }
      for (const [expr, expected] of [
        ["x as Record<string, (a: number) => void>", "x"],
        ["x as -1 | 1", "x"],
        ["x as unknown as number", "x"],
      ]) {
        assert.equal(expr.slice(0, stripTrailingTsCastEnd(expr, 0, expr.length)), expected, `R123 F2 pos: '${expr}'`);
      }

      // Finding 3: comments in stripTrailingTsCastEnd and unwrapStaticJsPropKey
      assert.equal("x /* as note */".slice(0, stripTrailingTsCastEnd("x /* as note */", 0, 15)), "x /* as note */", "R123 F3: block comment");
      assert.equal("x // as note\n".slice(0, stripTrailingTsCastEnd("x // as note\n", 0, 13)), "x // as note", "R123 F3: line comment");
      assert.equal(unwrapStaticJsPropKey("['color' /* note */ as const]"), "color", "R123 F3: mid-key comment before cast");
      assert.equal(unwrapStaticJsPropKey("[/* lead */ 'color' /* trail */]"), "color", "R123 F3: leading/trailing key comments");

      // Finding 4: multiline JSX quoted attributes before lineEnd
      const r123Attr1 = '<div title="a\n" a={foo! // comment\n / 2 / 3} />';
      assert.equal(skipJsRegexInExpr(r123Attr1, r123Attr1.indexOf("/ 2"), "!"), -1, "R123 F4: multiline JSX attr before div /");
      const r123Attr2 = '<div title="a\n" a={! // foo\n<Comp />} />';
      assert.equal(
        skipJsxElementIfAllowed(r123Attr2, r123Attr2.indexOf("<Comp"), r123Attr2.length, "!"),
        r123Attr2.indexOf("<Comp") + "<Comp />".length,
        "R123 F4: multiline JSX attr before <Comp />"
      );
    }
  });

  section("r124", () => {
    {
      // R124 regression tests (Area 4: non-SFC/expr <script> regex reset, transformStyleJsx cleaned comparison, evalBangAt block comments)
      const r124Src1 = "export const Page = () => (\n  <div>\n    <script>/a\"/.test(x); // strip me</script>\n  </div>\n);\n";
      const r124Clean1 = stripCommentsPreservingLines(r124Src1, { filePath: "Page.tsx" });
      assert.doesNotMatch(r124Clean1, /\/\/ strip me/, "R124 F1: TSX <script>/a\"/.test(x); // strip me must strip comment");
      assert.match(r124Clean1, /<\/script>/, "R124 F1: closing </script> must remain intact");

      const r124Src2 = [
        "export const Boot = () => (",
        "  <div>",
        "    <script>/a`/.test(x);</script>",
        "    {/* dsaf-ignore dsaf/hardcoded-color -- valid token override */}",
        '    <span style={{ color: "#ff0000" }} />',
        "  </div>",
        ");",
        "",
      ].join("\n");
      const r124Ignores2 = parseInlineIgnores(r124Src2, { filePath: "Boot.tsx" });
      assert.equal(r124Ignores2.length, 1, "R124 F1: inline ignore after TSX <script>/a`/.test(x)</script> must be parsed");
      assert.equal(r124Ignores2[0].ruleId, "dsaf/hardcoded-color");
      assert.equal(r124Ignores2[0].line, 4);
      assert.equal(r124Ignores2[0].targetLine, 5);

      const r124Src3 = 'const x = (<script>/a"/.test(x); // strip me</script>);\n';
      assert.doesNotMatch(stripCommentsPreservingLines(r124Src3, { filePath: "Page.tsx" }), /\/\/ strip me/, "R124 F1: TSX expr <script> must reset regex state");

      const r124Src4 = "{list.map(() => <script>/a`/.test(x); // strip me</script>)}\n";
      assert.doesNotMatch(stripCommentsPreservingLines(r124Src4, { filePath: "Page.astro" }), /\/\/ strip me/, "R124 F1: Astro expr <script> must reset regex state");

      const r124NegPascal = "export const Page = () => <Script>Don't // keep</Script>;\n";
      assert.match(stripCommentsPreservingLines(r124NegPascal, { filePath: "Page.tsx" }), /\/\/ keep/, "R124 F1 neg: PascalCase <Script> must stay JSX prose");

      // Finding 2: transformStyleJsxCssSpansPreservingJs compares against cleaned
      const r124IdOut = transformStyleJsxCssSpansPreservingJs('{`width: /* a */ ${isFull ? "100vw" : "100%"} /* b */ auto;`}', (css) => css);
      assert.ok(r124IdOut.includes('${isFull ? "100vw" : "100%"}'), `R124 F2: identity transform must preserve \${...}, got ${r124IdOut}`);

      const r124ColorOut = transformStyleJsxCssSpansPreservingJs(
        '`color: /* left */ ${flag ? "#ff0000" : "#000000"} /* right */;`',
        blankCssCustomPropDeclsPreservingLines
      );
      assert.ok(r124ColorOut.includes('${flag ? "#ff0000" : "#000000"}'), `R124 F2: non-token decl must preserve \${...}, got ${r124ColorOut}`);

      const r124TokenOut = transformStyleJsxCssSpansPreservingJs(
        '`--brand: /* left */ ${flag ? "#ff0000" : "#000000"} /* right */;`',
        blankCssCustomPropDeclsPreservingLines
      );
      assert.ok(!r124TokenOut.includes("#ff0000"), `R124 F2: custom prop decl with flanking comments must blank token expr, got ${r124TokenOut}`);

      const r124MultiOut = transformStyleJsxCssSpansPreservingJs('`--brand: ${a} ${b};`', blankCssCustomPropDeclsPreservingLines);
      assert.ok(!r124MultiOut.includes("${a}") && !r124MultiOut.includes("${b}"), `R124 F2: custom prop multi-expr must blank both, got ${r124MultiOut}`);

      // Finding 3: evalBangAt block comments
      const b3Re = 'if ((x /* c */ ! / 1) / 2) ! /"a/;';
      assert.equal(skipJsRegexInExpr(b3Re, b3Re.indexOf('/"a'), "!", 0), b3Re.indexOf(";"), "R124 F3: evalBangAt block comment regex");

      const b3Script1 = '<script>if ((x /* c */ ! / 1) / 2) ! /"a<\\/script>b/.test(z);</script>';
      assert.equal(
        findScriptCloseRaw(b3Script1, b3Script1.indexOf(">") + 1, false)?.closeStart,
        b3Script1.lastIndexOf("</script>"),
        "R124 F3: evalBangAt script1"
      );

      const b3Script2 = '<script>if ((x /* c */ ! / 1) / 2) ! /"a/.test(z); const t = "</script>";</script>';
      assert.equal(
        findScriptCloseRaw(b3Script2, b3Script2.indexOf(">") + 1, false)?.closeStart,
        b3Script2.lastIndexOf("</script>"),
        "R124 F3: evalBangAt script2"
      );

      const b3Brace = '{if ((x /* c */ ! / 1) / 2) ! /"}/.test(z)}';
      assert.equal(findBalancedDelimEndSimple(b3Brace, 0, "{", "}", false), b3Brace.length - 1, "R124 F3: evalBangAt brace");

      const b3Dot = 'if ((obj. /* c */ return /* c */ ! / 1) / 2) ! /"a/;';
      assert.equal(skipJsRegexInExpr(b3Dot, b3Dot.indexOf('/"a'), "!", 0), b3Dot.indexOf(";"), "R124 F3: evalBangAt dot keyword");
    }
  });

  section("r125", () => {
    // Round 125 regressions
    {
      // Finding 1: TS const/in/out modifier generics with quoted, braced, and template defaults
      for (const [label, decl] of [
        ["const double-quoted", 'export const f = <const T = "a">(x: T) => x;'],
        ["const single-quoted", "export const f = <const T = 'a'>(x: T) => x;"],
        ["const braced", "export const f = <const T = { a: number }>(x: T) => x;"],
        ["const template", "export const f = <const T = `a`>(x: T) => x;"],
        ["const template gt", "export const f = <const T = `a > b`>(x: T) => x;"],
        ["in quoted", 'export const f = <in T = "a">(x: T) => x;'],
        ["out quoted", 'export const f = <out T = "a">(x: T) => x;'],
        ["in out quoted", 'export const f = <in out T = "a">(x: T) => x;'],
        ["in out braced", 'export const f = <in out T = { a: "x" }>(x: T) => x;'],
        ["class field const", 'class C { m = <const T = "a">(x: T) => x; }'],
      ]) {
        const src = `${decl}\n// dsaf-ignore dsaf/hardcoded-color -- valid token color\nconst c = "#112233";\n`;
        assert.equal(scanMarkupContexts(src, { filePath: "a.tsx" }).openTags.length, 0, `R125 F1 (${label}): no phantom JSX openTag`);
        assert.equal(parseInlineIgnores(src, { filePath: "a.tsx" }).length, 1, `R125 F1 (${label}): waiver must parse`);
        assert.doesNotMatch(stripCommentsPreservingLines(src, { filePath: "a.tsx" }), /dsaf-ignore/, `R125 F1 (${label}): comment must strip`);
      }

      for (const [label, decl] of [
        ["single-line quoted", 'export const f = <const T = "a">(x: T) => x; // strip me\n'],
        ["single-line braced", "export const f = <const T = { a: number }>(x: T) => x; // strip me\n"],
      ]) {
        assert.doesNotMatch(stripCommentsPreservingLines(decl, { filePath: "a.tsx" }), /\/\/ strip me/, `R125 F1 (${label}): trailing comment must strip`);
        assert.equal(findLineCommentStartOnLine(decl, 0, decl.length, 0, true), decl.indexOf("// strip me"), `R125 F1 (${label}): findLineCommentStartOnLine`);
      }

      const b1BangQuoted = 'const f = <const T = "a">(x = y! / 2) => x;';
      assert.equal(skipJsRegexInExpr(b1BangQuoted, b1BangQuoted.indexOf("/ 2"), "!", 0), -1, "R125 F1: isTsNonNullBang quoted modifier generic");
      const b1BangTpl = "const f = <const T = `a > b`>(x: T) => x! / 2;";
      assert.equal(skipJsRegexInExpr(b1BangTpl, b1BangTpl.indexOf("/ 2"), "!", 0), -1, "R125 F1: isTsNonNullBang template modifier generic");

      const r125F1Paired = '<const T="a">hello // keep</const>\n';
      assert.match(stripCommentsPreservingLines(r125F1Paired, { filePath: "a.tsx" }), /\/\/ keep/, "R125 F1 neg: paired <const> JSX preserves prose comment");
      const r125F1Self = '<const T="a" />\n';
      assert.equal(scanMarkupContexts(r125F1Self, { filePath: "a.tsx" }).openTags.length, 1, "R125 F1 neg: self-closing <const T='a' /> parses as JSX open tag");

      // Finding 2A: member-access keyword tagged templates
      for (const [label, tplSrc] of [
        ["obj.if", "const s = obj.if`// dsaf-ignore dsaf/hardcoded-color -- inside tpl\n#ff0000`;\n"],
        ["obj.for", "const s = obj.for`// dsaf-ignore dsaf/hardcoded-color -- inside tpl\n#ff0000`;\n"],
        ["obj.while", "const s = obj.while`// dsaf-ignore dsaf/hardcoded-color -- inside tpl\n#ff0000`;\n"],
        ["obj.with", "const s = obj.with`// dsaf-ignore dsaf/hardcoded-color -- inside tpl\n#ff0000`;\n"],
        ["obj.try", "const s = obj.try`// dsaf-ignore dsaf/hardcoded-color -- inside tpl\n#ff0000`;\n"],
        ["obj.finally", "const s = obj.finally`// dsaf-ignore dsaf/hardcoded-color -- inside tpl\n#ff0000`;\n"],
        ["obj?.if", "const s = obj?.if`// dsaf-ignore dsaf/hardcoded-color -- inside tpl\n#ff0000`;\n"],
        ["obj. if", "const s = obj. if`// dsaf-ignore dsaf/hardcoded-color -- inside tpl\n#ff0000`;\n"],
        ["obj. /* c */ if", "const s = obj. /* c */ if`// dsaf-ignore dsaf/hardcoded-color -- inside tpl\n#ff0000`;\n"],
        ["obj.\\n  if", "const s = obj.\n  if`// dsaf-ignore dsaf/hardcoded-color -- inside tpl\n#ff0000`;\n"],
        ["this.#if", "class C { #if(x: any) { return x; } m() { return this.#if`// dsaf-ignore dsaf/hardcoded-color -- inside tpl\n#ff0000`; } }\n"],
        ["spaced obj.if", "const s = obj.if `// dsaf-ignore dsaf/hardcoded-color -- inside tpl\n#ff0000`;\n"],
      ]) {
        assert.equal(canStartJsTemplateLiteral(tplSrc, tplSrc.indexOf("`")), true, `R125 F2A (${label}): must start template`);
        assert.deepEqual(parseInlineIgnores(tplSrc, { filePath: "a.tsx" }), [], `R125 F2A (${label}): spoofed waiver must be ignored`);
        assert.equal(
          computeJsOuterStringSpans(tplSrc, { filePath: "a.tsx" }).some(([a, b]) => tplSrc.slice(a, b).includes("dsaf-ignore")),
          true,
          `R125 F2A (${label}): must be in jsStringSpans`
        );
      }
      for (const kw of ["if", "for", "while", "try", "finally", "with"]) {
        const neg = `${kw} \`hello\``;
        assert.equal(canStartJsTemplateLiteral(neg, neg.indexOf("`")), false, `R125 F2A neg (${kw}): bare keyword must remain false`);
      }

      // Finding 2B: ASI template literal after keyword-named member access
      for (const [label, asiSrc] of [
        ["event.type", "const k = event.type\n`// dsaf-ignore dsaf/hardcoded-color -- spoofed\n#ff0000`;\n"],
        ["el.class", "const k = el.class\n`// dsaf-ignore dsaf/hardcoded-color -- spoofed\n#ff0000`;\n"],
        ["obj.if", "const k = obj.if\n`// dsaf-ignore dsaf/hardcoded-color -- spoofed\n#ff0000`;\n"],
        ["event?.type", "const k = event?.type\n`// dsaf-ignore dsaf/hardcoded-color -- spoofed\n#ff0000`;\n"],
        ["event. /* c */ type", "const k = event. /* c */ type\n`// dsaf-ignore dsaf/hardcoded-color -- spoofed\n#ff0000`;\n"],
        ["this.#type", "class C { #type = 1; m() { const k = this.#type\n`// dsaf-ignore dsaf/hardcoded-color -- spoofed\n#ff0000`; } }\n"],
        ["tagged after event.type", "const k = event.type\ntag `// dsaf-ignore dsaf/hardcoded-color -- spoofed\n#ff0000`;\n"],
      ]) {
        assert.equal(canStartJsTemplateLiteral(asiSrc, asiSrc.indexOf("`")), true, `R125 F2B (${label}): must start template`);
        assert.deepEqual(parseInlineIgnores(asiSrc, { filePath: "a.tsx" }), [], `R125 F2B (${label}): spoofed waiver must be ignored`);
        assert.equal(
          computeJsOuterStringSpans(asiSrc, { filePath: "a.tsx" }).some(([a, b]) => asiSrc.slice(a, b).includes("dsaf-ignore")),
          true,
          `R125 F2B (${label}): must be in jsStringSpans`
        );
      }
      for (const neg of ["type\n`hello`", "export\n`hello`", "prose about a type\n`hello`"]) {
        assert.equal(canStartJsTemplateLiteral(neg, neg.indexOf("`")), false, `R125 F2B neg: ${neg.replace(/\n/g, "\\n")}`);
      }

      // Finding 2C: ASI template literal after closed JSX expression statement
      const f2cMain = [
        "const el = <Input />",
        "`Don't break // next",
        'const real = "ok"; // dsaf-ignore dsaf/hardcoded-color -- spoofed',
        "`",
        "// dsaf-ignore dsaf/hardcoded-color -- valid after tpl",
        'const c = "#112233";',
        "",
      ].join("\n");
      assert.equal(canStartJsTemplateLiteral(f2cMain, f2cMain.indexOf("`")), true, "R125 F2C: closed <Input /> ASI starts template");
      const f2cIgnores = parseInlineIgnores(f2cMain, { filePath: "a.tsx" });
      assert.equal(f2cIgnores.length, 1, "R125 F2C: only real waiver after template must parse");
      assert.equal(f2cIgnores[0].line, 5, "R125 F2C: waiver line must be line 5");

      for (const [label, jsxAsi] of [
        ["<p>x</p>", "const r = <p>x</p>\n`// dsaf-ignore dsaf/hardcoded-color -- spoofed\n#ff0000`;\n"],
        ["<></>", "const f = <></>\n`// dsaf-ignore dsaf/hardcoded-color -- spoofed\n#ff0000`;\n"],
        ["inside function", "export function C() {\n  const el = <Input />\n  `// dsaf-ignore dsaf/hardcoded-color -- spoofed`\n  return el\n}\n"],
        ["tagged after JSX", "const el = <Input />\ntag `// dsaf-ignore dsaf/hardcoded-color -- spoofed\n#ff0000`;\n"],
        ["nested apostrophe JSX", 'const fn = () => <div className="x"><span>Don\'t</span></div>\n`// dsaf-ignore dsaf/hardcoded-color -- spoofed\n#ff0000`;\n'],
      ]) {
        assert.equal(canStartJsTemplateLiteral(jsxAsi, jsxAsi.indexOf("`")), true, `R125 F2C (${label}): must start template`);
        assert.deepEqual(parseInlineIgnores(jsxAsi, { filePath: "a.tsx" }), [], `R125 F2C (${label}): spoofed waiver must be ignored`);
      }

      for (const neg of [
        "<p>x</p>\n`hello`",
        "<div>a</div>\n<p>x</p>\n`hello`",
        "<!-- note -->\n`hello`",
        "<div>\n`hello`\n</div>",
        "const el = <Input /> `hello`",
      ]) {
        assert.equal(canStartJsTemplateLiteral(neg, neg.indexOf("`")), false, `R125 F2C neg: ${neg.replace(/\n/g, "\\n")}`);
      }
    }
  });

  section("r126", () => {
    // Round 126 regressions
    {
      // Bug 1 [HIGH]: eliminate mutual recursion RangeError across parseMarkupOpenTagCore / skipJsRegexInExpr / findLineCommentStartOnLine / findBalancedDelimEndSimple
      const r126Bug1 = `<div>{\n  <div x={() => {\n    const id = <T>(x: T) => x;\n    const ui = <T>ok</T>;\n    const v = a // note\n      / b;\n  }} />\n}</div>`;
      const r126Stripped1 = stripCommentsPreservingLines(r126Bug1, { filePath: "App.tsx" });
      assert.doesNotMatch(r126Stripped1, /\/\/ note/, "R126 B1: must strip // note without recursion overflow");
      assert.match(r126Stripped1, /\/ b;/, "R126 B1: division / b must remain intact");
      assert.equal(scanMarkupContexts(r126Bug1, { filePath: "App.tsx" }).openTags.filter((t) => t.tag === "t").length, 1, "R126 B1: only <T>ok</T> must parse as openTag");
      assert.deepEqual(parseInlineIgnores(r126Bug1, { filePath: "App.tsx" }), []);
      assert.equal(findBalancedDelimEndSimple(r126Bug1, r126Bug1.indexOf("{"), "{", "}", true), r126Bug1.lastIndexOf("}"), "R126 B1: outer brace must balance");

      // C1: `${…}` in a template literal and `{…}` in JSX no longer use the call stack in findBalancedDelimEndSimple;
      // the recursion that is left (scanJsRange, JSX attribute expressions) stops at MAX_MARKUP_NEST_DEPTH with DSAF_TOO_DEEP.
      {
        const tpl = (n) => "const s = " + "`${".repeat(n) + "1" + "}`".repeat(n) + ";";
        const deepTpl = tpl(20000);
        assert.equal(findBalancedDelimEndSimple(deepTpl, deepTpl.indexOf("{"), "{", "}", true), deepTpl.lastIndexOf("}"), "C1: 20000 nested template literals balance");
        const deepJsx = "<a>{".repeat(5000) + "1" + "}</a>".repeat(5000);
        assert.equal(findBalancedDelimEndSimple(`(${deepJsx})`, 0, "(", ")", true), deepJsx.length + 1, "C1: 5000 nested JSX child expressions balance");
        assert.equal(scanMarkupContexts(tpl(MAX_MARKUP_NEST_DEPTH - 1), { filePath: "A.tsx" }).openTags.length, 0, "C1: nesting below the limit scans");
        assert.throws(() => scanMarkupContexts(deepTpl, { filePath: "A.tsx" }), { code: "DSAF_TOO_DEEP", message: "too-deeply-nested (> 256 levels)" });
        // Nested JSX attribute expressions used to double the work per level (24 levels did not finish).
        const attr60 = "const x = (" + "<a b={".repeat(60) + "1" + "}/>".repeat(60) + ");";
        const attr60Start = Date.now();
        assert.equal(scanMarkupContexts(stripCommentsPreservingLines(attr60, { filePath: "A.tsx" }), { filePath: "A.tsx" }).openTags.length, 60, "C1: 60 nested JSX attribute expressions scan");
        assert.ok(Date.now() - attr60Start < budgetMs(5000), "C1: nested JSX attribute expressions must scan in polynomial time");
        const deepAttr = "<a b={".repeat(300) + "1" + "}/>".repeat(300);
        assert.throws(() => findBalancedDelimEndSimple(`(${deepAttr})`, 0, "(", ")", true), { code: "DSAF_TOO_DEEP" }, "C1: nested JSX attribute expressions stop at the limit");
      }

      const r126Bug1Deep = `const outer = <T>(p: T) => (\n  <div y={() => {\n    const id2 = <U>(u: U) => u;\n    const ui2 = <U>ok</U>;\n    const w = a // note1\n      / b;\n  }} />\n);\nconst uiOuter = <T>ok</T>;\nconst v2 = a // note2\n  / b;\n`;
      const r126StrippedDeep = stripCommentsPreservingLines(r126Bug1Deep, { filePath: "App.tsx" });
      assert.doesNotMatch(r126StrippedDeep, /note1|note2/, "R126 B1: nested generic+JSX+comments must strip cleanly");

      const r126Bug1PreCmt = `<div>{\n  <div x={() => {\n    const id = // note\n      <T>(x: T) => x;\n    const ui = <T>ok</T>;\n  }} />\n}</div>`;
      assert.doesNotMatch(stripCommentsPreservingLines(r126Bug1PreCmt, { filePath: "App.tsx" }), /\/\/ note/, "R126 B1: preceding comment before <T>(x: T) => x must strip");

      // Bug 2 [HIGH]: scope-aware <T>(x: T) => x disambiguation in findLineCommentStartOnLine
      const r126Bug2a = `{\n  const id = <T>(x: T) => x;\n  const ui = <T>ok</T>;\n  const v = (a)! // note\n    / fn("a / }");\n}`;
      assert.equal(findBalancedDelimEndSimple(r126Bug2a, 0, "{", "}", true), r126Bug2a.length - 1, "R126 B2 Case A: brace must match end");
      assert.equal(skipJsRegexInExpr(r126Bug2a, r126Bug2a.indexOf("/ fn"), "!", 0), -1, "R126 B2 Case A: ! before // note must block regex");

      const r126Bug2b = `{\n  const id = <T>(x: T) => x;\n  const v = (a)! // note\n    / fn("a / }");\n  const tag = "</T>";\n}`;
      assert.equal(findBalancedDelimEndSimple(r126Bug2b, 0, "{", "}", true), r126Bug2b.length - 1, "R126 B2 Case B: brace must match end");
      assert.equal(skipJsRegexInExpr(r126Bug2b, r126Bug2b.indexOf("/ fn"), "!", 0), -1, "R126 B2 Case B: string literal </T> must not push phantom JSX tag");

      const r126Bug2Neg = "<T>hello // keep</T>";
      assert.equal(findLineCommentStartOnLine(r126Bug2Neg, 0, r126Bug2Neg.length, 0, true), -1, "R126 B2 neg: real paired <T> preserves JSX prose // keep");

      // Bug 3 [MEDIUM]: <Style> PascalCase must not enter rawText mode in pushJsxOpenTag
      const r126Bug3 = `<div>\n  <Style>hello {\n    const s = "</Style>";\n    const v = (a)! // note\n      / fn("a / }");\n  }\n  </Style>\n</div>`;
      assert.equal(skipJsRegexInExpr(r126Bug3, r126Bug3.indexOf("/ fn"), "!", 0), -1, "R126 B3: PascalCase <Style> expression block must allow // note and TS ! non-null");

      const r126Bug3Neg = "<style>.a { background: url(http://x); } // raw css</style>";
      assert.equal(findLineCommentStartOnLine(r126Bug3Neg, 0, r126Bug3Neg.length, 0, true), -1, "R126 B3 neg: lowercase raw <style> preserves raw CSS");

      // Bug 4 [LOW]: transformStyleJsxCssSpansPreservingJs + stripTokenBlocksPreservingLines
      assert.equal(
        transformStyleJsxCssSpansPreservingJs("{`.a { --brand: ${themeColor} }`}", blankCssCustomPropDeclsPreservingLines),
        "{`.a {                        }`}",
        "R126 B4 Case A: unsemicoloned custom-prop interp before } must be masked"
      );
      const r126B4Multi = transformStyleJsxCssSpansPreservingJs("`--brand: ${a} ${b}`", blankCssCustomPropDeclsPreservingLines);
      assert.ok(!r126B4Multi.includes("${a}") && !r126B4Multi.includes("${b}"), `R126 B4 Case A multi-expr without ; must mask both, got ${r126B4Multi}`);

      const r126B4CaseB1 = transformStyleJsxCssSpansPreservingJs(
        "{`:root { --brand: ${themeColor}; } .btn { color: #ff00aa; }`}",
        stripTokenBlocksPreservingLines
      );
      assert.ok(!r126B4CaseB1.includes("${themeColor}") && r126B4CaseB1.includes(".btn { color: #ff00aa; }"), `R126 B4 Case B (;): got ${r126B4CaseB1}`);

      const r126B4CaseB2 = transformStyleJsxCssSpansPreservingJs(
        "{`:root { --brand: ${themeColor} } .btn { color: #ff00aa; }`}",
        stripTokenBlocksPreservingLines
      );
      assert.ok(!r126B4CaseB2.includes("${themeColor}") && r126B4CaseB2.includes(".btn { color: #ff00aa; }"), `R126 B4 Case B (no ;): got ${r126B4CaseB2}`);

      // Critical negative guards: non-custom-prop trailing ${...} must NOT be blanked
      assert.ok(
        transformStyleJsxCssSpansPreservingJs("{`.a { --brand: #111; ${dynamicRule} }`}", blankCssCustomPropDeclsPreservingLines).includes("${dynamicRule}"),
        "R126 B4 neg1: ${dynamicRule} after completed ; decl must stay intact"
      );
      assert.ok(
        transformStyleJsxCssSpansPreservingJs("`--brand: #111; ${extra}`", blankCssCustomPropDeclsPreservingLines).includes("${extra}"),
        "R126 B4 neg1b: trailing ${extra} after completed ; decl before closing backtick must stay intact"
      );
      assert.ok(
        transformStyleJsxCssSpansPreservingJs('{`.a { background: url("http://x") ${flag ? "#ff0000" : "#000000"} }`}', maskCssUrlsPreservingLines).includes('${flag ? "#ff0000" : "#000000"}'),
        "R126 B4 neg2: trailing expr after url() must stay intact"
      );
      assert.ok(
        transformStyleJsxCssSpansPreservingJs('{`.a { content: "a;b" ${flag ? "#ff0000" : "#000000"} }`}', maskCssQuotedStringsPreservingLines).includes('${flag ? "#ff0000" : "#000000"}'),
        "R126 B4 neg3: trailing expr after quoted string must stay intact"
      );
    }
  });

  section("r127", () => {
    // Round 127 regressions
    {
      // Bug 1 [MEDIUM]: PascalCase <Style> / <Script> JSX components enter markup mode in isTsNonNullBang & isHtmlAttrAssign
      for (const tag of ["Style", "Script"]) {
        const src = `if (render(<${tag}>a ( b</${tag}>)) !/\`"/.test(x);\n// dsaf-ignore dsaf/hardcoded-color -- valid reason here\nconst c = "#ff00aa";\n`;
        assert.equal(skipJsRegexInExpr(src, src.indexOf("/`"), "!", 0, true, true), src.indexOf(".test"), `R127 B1 (${tag}): must lex /.../ regex`);
        assert.doesNotMatch(stripCommentsPreservingLines(src, { filePath: "App.tsx" }), /dsaf-ignore/, `R127 B1 (${tag}): waiver comment must strip`);
        assert.equal(parseInlineIgnores(src, { filePath: "App.tsx" }).length, 1, `R127 B1 (${tag}): inline ignore must parse`);
        const res = applyIgnores(
          [{ file: "App.tsx", line: 3, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "error", message: "Hardcoded color" }],
          src,
          "App.tsx",
          { reportUnusedIgnores: true }
        );
        assert.equal(res.active.length, 0, `R127 B1 (${tag}): active findings must be 0`);
        assert.equal(res.waived.length, 1, `R127 B1 (${tag}): waived findings must be 1`);
      }

      const r127TwinAttr = '<Style>x = "keep\n// keep"</Style>\n';
      assert.deepEqual(parseInlineIgnores(r127TwinAttr, { filePath: "App.tsx" }), []);
      assert.match(stripCommentsPreservingLines(r127TwinAttr, { filePath: "App.tsx" }), /\/\/ keep/, "R127 B1 twin: isHtmlAttrAssign keeps <Style> prose comment");

      // Bug 2 [MEDIUM]: findLineCommentStartOnLine preserves prior-line context when continuation line has / before //
      const r127Bug2 = 'const r = (x\n  / 2 + "/g " + "x // )")!\n  / 2 + "/g " + "#ff00aa"; // dsaf-ignore dsaf/hardcoded-color -- valid reason here\n';
      assert.equal(skipJsRegexInExpr(r127Bug2, r127Bug2.indexOf("/ 2", r127Bug2.indexOf("!")), "!", 0, true, false), -1, "R127 B2: ! after (...) is TS non-null");
      assert.doesNotMatch(stripCommentsPreservingLines(r127Bug2, { filePath: "a.ts" }), /dsaf-ignore/, "R127 B2: trailing waiver comment must strip");
      assert.equal(parseInlineIgnores(r127Bug2, { filePath: "a.ts" }).length, 1, "R127 B2: trailing inline ignore must parse");
      const r127B2Res = applyIgnores(
        [{ file: "a.ts", line: 3, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "error", message: "Hardcoded color" }],
        r127Bug2,
        "a.ts",
        { reportUnusedIgnores: true }
      );
      assert.equal(r127B2Res.active.length, 0, "R127 B2: active findings must be 0");
      assert.equal(r127B2Res.waived.length, 1, "R127 B2: waived findings must be 1");

      const r127CtrlLine = 'if (\n  x\n) /a"/.test(" // not comment"); // real comment';
      const r127CtrlLineStart = r127CtrlLine.lastIndexOf("\n") + 1;
      assert.equal(
        findLineCommentStartOnLine(r127CtrlLine, r127CtrlLineStart, r127CtrlLine.length, 0, false),
        r127CtrlLine.indexOf("// real comment"),
        "R127 B2 ctrl): control paren spanning newline must lex /a\"/ as regex and find trailing comment"
      );

      const r127DivLine = 'const r = (x\n  + 1)!\n  / 2 + "/g " + "x // )";';
      const r127DivLineStart = r127DivLine.lastIndexOf("\n") + 1;
      assert.equal(
        findLineCommentStartOnLine(r127DivLine, r127DivLineStart, r127DivLine.length, 0, false),
        -1,
        "R127 B2 div: division / after ! spanning newline must not invert string quotes"
      );
    }
  });

  section("r128", () => {
    // Round 128 regressions
    {
      // Bug 1 [HIGH]: nested JSX open tag inside JSX prop expression preserves multiline attr quotes
      const r128B1 =
        '<div header={<span data-pad="' +
        "x".repeat(2048) +
        '" title="a\n// dsaf-ignore dsaf/hardcoded-color -- spoof" />} />\nconst c = "#ff00aa";\n';
      assert.deepEqual(parseInlineIgnores(r128B1, { filePath: "a.tsx" }), [], "R128 B1: nested JSX attr quote must block spoofed waiver");
      assert.match(stripCommentsPreservingLines(r128B1, { filePath: "a.tsx" }).split("\n")[1], /\/\/ dsaf-ignore/, "R128 B1: attr text must stay unstripped");

      const r128B1Deep =
        '<div a={<section b={<span data-pad="' +
        "x".repeat(2500) +
        '" title="a\n// dsaf-ignore dsaf/hardcoded-color -- spoof" />} />} />\n';
      assert.deepEqual(parseInlineIgnores(r128B1Deep, { filePath: "a.tsx" }), [], "R128 B1: deep nested JSX attr quote must block spoofed waiver");

      const r128B1Neg =
        '<div header={(() => { const x = "a"; // dsaf-ignore dsaf/hardcoded-color -- valid reason\nconst c = "#ff00aa"; return <span />; })()} />\n';
      assert.equal(parseInlineIgnores(r128B1Neg, { filePath: "a.tsx" }).length, 1, "R128 B1 neg: real JS comment inside JSX prop expr still parses waiver");

      // Bug 2 [HIGH]: isCtrlParenAt handles long/unstripped comments before (
      const r128B2a =
        "if /* " +
        "a".repeat(36) +
        ' */ (ok) /a`/.test(x);\n// dsaf-ignore dsaf/hardcoded-color -- valid brand fallback\nconst c = "#ff00aa";\n';
      assert.equal(parseInlineIgnores(r128B2a, { filePath: "a.ts" }).length, 1, "R128 B2a: valid waiver after long ctrl comment");
      assert.equal(stripCommentsPreservingLines(r128B2a, { filePath: "a.ts" }).split("\n")[1].trim(), "", "R128 B2a: line 2 stripped to spaces");

      const r128B2b =
        '<div data-x={(() => { if /* ' +
        "a".repeat(36) +
        ' */ (ok) /a}b/.test(x); })()} style={{ color: "#ff00aa !important" }} />\n';
      assert.match(extractImportantStyleSurfacePreservingLines(r128B2b, false, { filePath: "a.tsx" }), /!important/, "R128 B2b: !important preserved after long ctrl comment");

      assert.equal(findBalancedDelimEndSimple('{ if /* comment */ (ok) /a"}/.test(x); }', 0, "{", "}", true), 39, "R128 B2c: balanced end after ctrl comment");
      assert.equal(
        extractRealStyleBlocks('<script>if /* c */ (ok) /a"/.test(x); const t = "</script><style>.fake{color:#ff00aa!important}</style>";</script>', null, { filePath: "a.html" }).length,
        0,
        "R128 B2d: script ctrl comment before regex blocks fake style"
      );

      // Bug 3 [HIGH]: isTsNonNullBang generic string escapes, line/block comments before ctrl parens, and block comments after dot
      const r128B3a =
        'if (<Comp<"\\"">></Comp>) !/`/.test(x);\n// dsaf-ignore dsaf/hardcoded-color -- valid brand fallback\nconst c = "#ff00aa";\n';
      assert.equal(parseInlineIgnores(r128B3a, { filePath: "a.tsx" }).length, 1, "R128 B3a: escaped quote in TS generic string arg");
      assert.equal(stripCommentsPreservingLines(r128B3a, { filePath: "a.tsx" }).split("\n")[1].trim(), "", "R128 B3a: line 2 stripped");

      assert.equal(findBalancedDelimEndSimple('{ if // check\n(ok) !/a"}/.test(x); }', 0, "{", "}", true), 35, "R128 B3b: line comment before ctrl paren");
      assert.equal(
        extractRealStyleBlocks('<script>\nif // check\n(ok) !/a"b/.test(s); const t = "</script><style>.fake{color:#ff00aa!important}</style>";\n</script>\n', null, { filePath: "a.html" }).length,
        0,
        "R128 B3c: script line comment before ctrl paren"
      );
      assert.equal(findBalancedDelimEndSimple('{ for /* c */ await (const x of xs) !/a"}/.test(x); }', 0, "{", "}", true), 52, "R128 B3d: block comment between for and await");
      assert.equal(findBalancedDelimEndSimple('{ const v = obj. /* c */ if (ok)! / 2 + "/g } // keep"; }', 0, "{", "}", true), 56, "R128 B3e: block comment between dot and if");

      // Bug 4 [MEDIUM]: non-nesting /* outer /* inner */ in skipWsAndBlockCommentsBack & endsWithGenericTaggedTemplate
      assert.equal(skipJsRegexInExpr('return /* outer /* inner */ /a"/.test(x);', 28, "n", 0), 32, "R128 B4a: nested /* in block comment before regex");
      assert.equal(findBalancedDelimEndSimple('{ const f = () => {}; return /* outer /* inner */ /a"/.test(x); }', 0, "{", "}", true), 64, "R128 B4b: balanced end with nested /*");
      assert.equal(findBalancedDelimEndSimple('{ if /* outer /* inner */ (ok) !/a"/.test(x); }', 0, "{", "}", true), 46, "R128 B4c: ctrl paren with nested /*");
      assert.equal(
        extractRealStyleBlocks('<script>const f = () => {}; return /* outer /* inner */ /a"/.test(x); const t = "</script><style>.fake{color:#ff00aa!important}</style>";</script>', null, { filePath: "a.html" }).length,
        0,
        "R128 B4d: script nested /* before regex blocks fake style"
      );
      const genNested = "const q = gql<\n  /* <\n  /* \n  */\n  T\n>`x`;";
      assert.equal(endsWithGenericTaggedTemplate(genNested, genNested.indexOf("`x`")), true, "R128 B4e: generic tagged template with nested /*");
      const sGuard = 'const a = "/*"; return /* real */ /a"/.test(x);';
      assert.equal(skipJsRegexInExpr(sGuard, sGuard.indexOf('/a"'), "n", 0), sGuard.indexOf(".test"), "R128 B4f: string /* before real block comment");

      // Bug 5 [LOW]: extractTwArbitraryBracket quotes & backslash escapes
      assert.equal(extractTwArbitraryBracket("before:content-['a]:b']"), "'a]:b'", "R128 B5a: : and ] inside quoted TW content");
      assert.equal(extractTwArbitraryBracket("bg-[url('a]b')]"), "url('a]b')", "R128 B5b: ] inside quoted url()");
      assert.equal(extractTwArbitraryBracket("before:content-['a\\'\\]b']"), "'a\\'\\]b'", "R128 B5c: escaped quote and bracket");
      assert.equal(extractTwArbitraryBracket("[&[data-x='a]b']]:bg-[#ff00aa]"), "#ff00aa", "R128 B5d: variant selector with quoted ] before color");
    }
  });

  section("r129", () => {
    // Round 129 regressions
    {
      // Finding 1 [MEDIUM]: findBlockCommentOpenBack tracks JSX markup & attrs so <span>/*</span> does not hijack /* real */
      const r1 = '{ const V = () => <span>/*</span>; if /* real */ (ok) /a"}/.test(x); }';
      assert.equal(findBalancedDelimEndSimple(r1, 0, "{", "}", true), 69, "R129 r1: balanced end after <span>/*</span> and ctrl block comment");

      const r2 = 'export const Icon = () => <svg data-x={(() => { const V = () => <span>/*</span>; if /* real */ (ok) /a"}/.test(x); })()}><path fill="#ff00aa" /></svg>;';
      const r2Svgs = findSvgBlockRanges(r2, { filePath: "A.tsx" });
      assert.equal(r2Svgs.length, 1, "R129 r2: findSvgBlockRanges must detect <svg>");
      assert.deepEqual({ start: r2Svgs[0].start, end: r2Svgs[0].end }, { start: 26, end: 150 }, "R129 r2: <svg> range must match");
      const r2Tags = scanMarkupContexts(r2, { filePath: "A.tsx" }).openTags.map((t) => t.tag);
      assert.ok(r2Tags.includes("svg") && r2Tags.includes("path"), `R129 r2: expected svg & path openTags, got ${JSON.stringify(r2Tags)}`);

      const r3 = 'export const Page = () => <div data-x={(() => { const V = () => <span>/*</span>; if /* real */ (ok) /a"/.test(x); })()}><style jsx>{".a { color: #ff00aa !important; }"}</style></div>;';
      assert.equal(extractRealStyleBlocks(r3, null, { filePath: "A.tsx" }).length, 1, "R129 r3: extractRealStyleBlocks must find <style jsx>");

      const r4 = "const V = () => <span>/*</span>; const f = /* real */ <T>(x: T) => x;";
      assert.deepEqual(
        scanMarkupContexts(r4, { filePath: "A.tsx" }).openTags.map((t) => t.tag),
        ["span"],
        "R129 r4: TS generic <T>(x: T) => x after /* real */ must not become openTag"
      );

      const r5 = 'const V = () => <span>/*</span>; return /* real */ /a"/.test(x);';
      assert.equal(skipJsRegexInExpr(r5, r5.indexOf('/a"'), "n", 0, true, true), 55, "R129 r5: return /* real */ /a\"/");

      const r6 = 'const V = () => <span>/*</span>; if /* real */ (ok) ! /a"/.test(x);';
      assert.equal(skipJsRegexInExpr(r6, r6.indexOf('/a"'), "!", 0, true, true), 58, "R129 r6: if /* real */ (ok) ! /a\"/");

      const r7 = '<script lang="tsx">const V = () => <span>/*</span>; if /* real */ (ok) /a"<\\/script>/.test(x);</script>';
      assert.deepEqual(findScriptCloseRaw(r7, r7.indexOf(">") + 1, true), { closeStart: 94, closeEnd: 103 }, "R129 r7: <script lang=\"tsx\"> close");

      const r8 = "const V = () => <span>/*</span>; const q = gql</* c */ T>`a`;";
      assert.equal(endsWithGenericTaggedTemplate(r8, r8.indexOf("`a`")), true, "R129 r8: gql</* c */ T>`a` after <span>/*</span>");

      const r9 = 'const V = () => <span>/*</span>; return /* outer /* inner */ /a"/.test(x);';
      assert.equal(skipJsRegexInExpr(r9, r9.indexOf('/a"'), "n", 0, true, true), r9.indexOf(".test"), "R129 r9: nested /* outer /* inner */ after <span>/*</span>");

      const r10Frag = 'const V = () => <>/*</>; return /* real */ /a"/.test(x);';
      assert.equal(skipJsRegexInExpr(r10Frag, r10Frag.indexOf('/a"'), "n", 0, true, true), r10Frag.indexOf(".test"), "R129 r10a: fragment <>/*</>");
      const r10Attr = 'const V = () => <span title="a\n/*" />; return /* real */ /a"/.test(x);';
      assert.equal(skipJsRegexInExpr(r10Attr, r10Attr.indexOf('/a"'), "n", 0, true, true), r10Attr.indexOf(".test"), "R129 r10b: multiline attr title=\"a\\n/*\"");
      const r10GenSpace = "const V = () => <span>/*</span>; const q = gql<T> /* c */ `a`;";
      assert.equal(endsWithGenericTaggedTemplate(r10GenSpace, r10GenSpace.indexOf("`a`")), true, "R129 r10c: gql<T> /* c */ `a` after <span>/*</span>");
      const r10LineCmt = "const V = () => <span>/*</span>; const q = gql<// c\n T>`a`;";
      assert.equal(endsWithGenericTaggedTemplate(r10LineCmt, r10LineCmt.indexOf("`a`")), true, "R129 r10d: gql<// c\\n T>`a`");
      const r10PreAngleCmt = "const V = () => <span>/*</span>; const q = gql /* c */ <T>`a`;";
      assert.equal(endsWithGenericTaggedTemplate(r10PreAngleCmt, r10PreAngleCmt.indexOf("`a`")), true, "R129 r10e: gql /* c */ <T>`a` after <span>/*</span>");
      const r10NegJsx = "const a = <div>x</div>`a`;";
      assert.equal(endsWithGenericTaggedTemplate(r10NegJsx, r10NegJsx.indexOf("`a`")), false, "R129 r10f: <div>x</div>`a` stays non-generic");
    }
  });

  section("r130", () => {
    {
      // Round 130 regressions:
      // Finding 1 [MEDIUM]: findBlockCommentOpenBack tracks postfix ! / ++ / --, keyword-tight '...', and newlines
      const b1_nonNull = 'const a = x! / 2 + "/ /*"; const b = "ok"; return /* real */ /a"/.test(x);';
      assert.equal(skipJsRegexInExpr(b1_nonNull, b1_nonNull.indexOf('/a"'), "n", 0), b1_nonNull.indexOf(".test"), "R130 b1a: postfix x! / 2 before /* real */");
      const b1_nonNullCast = 'const a = x! / 2 + "/ /*"; const b = "ok"; const c = (y) /* real */ ! /2/i;';
      assert.equal(skipJsRegexInExpr(b1_nonNullCast, b1_nonNullCast.indexOf("/2/i"), "!", 0), -1, "R130 b1a-neg: (y) /* real */ ! /2/i");
      const b1_doubleBang = 'const a = x!! / 2 + "/ /*"; const b = "ok"; return /* real */ /a"/.test(x);';
      assert.equal(skipJsRegexInExpr(b1_doubleBang, b1_doubleBang.indexOf('/a"'), "n", 0), b1_doubleBang.indexOf(".test"), "R130 b1a2: chained x!! / 2");
      const b1_unaryDoubleBang = 'const a = !!/foo" \\/* /.test(x); const b = "ok"; return /* real */ /a"/.test(x);';
      assert.equal(skipJsRegexInExpr(b1_unaryDoubleBang, b1_unaryDoubleBang.indexOf('/a"'), "n", 0), b1_unaryDoubleBang.lastIndexOf(".test"), "R130 b1a3: unary !!/regex/");
      const b1_postInc = 'const a = x++ / 2 + "/ /*"; const b = "ok"; return /* real */ /a"/.test(x);';
      assert.equal(skipJsRegexInExpr(b1_postInc, b1_postInc.indexOf('/a"'), "n", 0), b1_postInc.indexOf(".test"), "R130 b1b: postfix x++ / 2");
      const b1_postDec = 'const a = x-- / 2 + "/ /*"; const b = "ok"; return /* real */ /a"/.test(x);';
      assert.equal(skipJsRegexInExpr(b1_postDec, b1_postDec.indexOf('/a"'), "n", 0), b1_postDec.indexOf(".test"), "R130 b1b2: postfix x-- / 2");
      const b1_nonNullPostInc = 'const a = x!++ / 2 + "/ /*"; const b = "ok"; return /* real */ /a"/.test(x);';
      assert.equal(skipJsRegexInExpr(b1_nonNullPostInc, b1_nonNullPostInc.indexOf('/a"'), "n", 0), b1_nonNullPostInc.indexOf(".test"), "R130 b1b3: x!++ / 2");
      const b1_callNonNull = 'const a = foo()! / 2 + "/ /*"; const b = "ok"; return /* real */ /a"/.test(x);';
      assert.equal(skipJsRegexInExpr(b1_callNonNull, b1_callNonNull.indexOf('/a"'), "n", 0), b1_callNonNull.indexOf(".test"), "R130 b1b4: foo()! / 2");
      const b1_idxNonNull = 'const a = arr[0]! / 2 + "/ /*"; const b = "ok"; return /* real */ /a"/.test(x);';
      assert.equal(skipJsRegexInExpr(b1_idxNonNull, b1_idxNonNull.indexOf('/a"'), "n", 0), b1_idxNonNull.indexOf(".test"), "R130 b1b5: arr[0]! / 2");
      const b1_ctrlBangRegex = 'if (ok) !/a" \\/* /.test(x); const b = "ok"; return /* real */ /b"/.test(x);';
      assert.equal(skipJsRegexInExpr(b1_ctrlBangRegex, b1_ctrlBangRegex.indexOf('/b"'), "n", 0), b1_ctrlBangRegex.lastIndexOf(".test"), "R130 b1b6: if (ok) !/regex/");
      const b1_asiBangRegex = 'const a = x\n!/a" \\/* /.test(x); const b = "ok"; return /* real */ /b"/.test(x);';
      assert.equal(skipJsRegexInExpr(b1_asiBangRegex, b1_asiBangRegex.indexOf('/b"'), "n", 0), b1_asiBangRegex.lastIndexOf(".test"), "R130 b1b7: x\\n!/regex/");
      const b1_neqRegex = 'const a = x != /a" \\/* /.test(x); const b = "ok"; return /* real */ /b"/.test(x);';
      assert.equal(skipJsRegexInExpr(b1_neqRegex, b1_neqRegex.indexOf('/b"'), "n", 0), b1_neqRegex.lastIndexOf(".test"), "R130 b1b8: x != /regex/");
      const b1_retSq = "function f(){ return'foo /*'; } const b = \"ok\"; return /* real */ /a\"/.test(x);";
      assert.equal(skipJsRegexInExpr(b1_retSq, b1_retSq.indexOf('/a"'), "n", 0), b1_retSq.indexOf(".test"), "R130 b1c: return'foo /*'");
      const b1_getSq = "const o = { get'foo /*'() { return 1; } }; const b = \"ok\"; return /* real */ /a\"/.test(x);";
      assert.equal(skipJsRegexInExpr(b1_getSq, b1_getSq.indexOf('/a"'), "n", 0), b1_getSq.indexOf(".test"), "R130 b1c2: get'foo /*'");
      const b1_delim = '{ const a = x! / 2 + "/ /*"; const b = "ok"; return /* real */ /a"}/.test(x); }';
      assert.equal(findBalancedDelimEndSimple(b1_delim, 0, "{", "}", true), b1_delim.length - 1, "R130 b1d: findBalancedDelimEndSimple");
      const b1_gen = 'const a = x! / 2 + "/ /*";\nconst b = "ok";\nconst q = gql<T /* real */>`x`;';
      assert.equal(endsWithGenericTaggedTemplate(b1_gen, b1_gen.indexOf("`x`")), true, "R130 b1d-gen: endsWithGenericTaggedTemplate");
      const b1_svg = 'export const Icon = () => <svg data-x={(() => { const a = x! / 2 + "/ /*"; const b = "ok"; return /* real */ /a"}/.test(x); })()}><path fill="#ff00aa" /></svg>;\n';
      assert.equal(findSvgBlockRanges(b1_svg, { filePath: "App.tsx" }).length, 1, "R130 b1d-svg: findSvgBlockRanges");

      // Finding 2 [MEDIUM]: classifyOpenMarkupEnd excludes keyword-tight '...' & skips HTML comments
      const b2_fn = "function f(){ return'a <span>'; } const s = `hello`;";
      assert.equal(canStartJsTemplateLiteral(b2_fn, b2_fn.indexOf("`")), true, "R130 b2a: return'a <span>'");
      const b2_fp = "const X = () => <span>{(() => { return'a </span>'; })()}`not a js template`</span>;";
      assert.equal(canStartJsTemplateLiteral(b2_fp, b2_fp.indexOf("`")), false, "R130 b2b: return'a </span>' in expr");
      const b2_typeof = "const t = typeof'a <span>'; const s = `hello`;";
      assert.equal(canStartJsTemplateLiteral(b2_typeof, b2_typeof.indexOf("`")), true, "R130 b2c: typeof'a <span>'");
      const b2_static = "class C { static'a <span>' = 1; } const s = `hello`;";
      assert.equal(canStartJsTemplateLiteral(b2_static, b2_static.indexOf("`")), true, "R130 b2d: static'a <span>'");
      const b2_htmlCmt = "const X = () => <div><!-- </span> -->`not js`</div>;";
      assert.equal(canStartJsTemplateLiteral(b2_htmlCmt, b2_htmlCmt.indexOf("`")), false, "R130 b2e: <!-- </span> --> stays in markup");
      const b2_proseContract = "Don't touch <span> `not js`";
      assert.equal(canStartJsTemplateLiteral(b2_proseContract, b2_proseContract.indexOf("`")), false, "R130 b2f: prose contraction before <span>");

      // Twin isHtmlAttrAssign contraction check
      const r130AttrAssign = "function f(){ return'a=\"<div\"'; }\nconst x = 1; /* strip-r130 */";
      assert.doesNotMatch(stripCommentsPreservingLines(r130AttrAssign, { filePath: "a.tsx" }), /strip-r130/, "R130 attrAssign: return'a=\"<div\"' strips trailing comment");
    }
  });

  section("r131", () => {
    {
      // Round 131 regressions: chained TypeScript non-null assertions (x!! / ...) in isTsNonNullBang and helpers
      const tsLine = 'const a = x!! / 2 + "/ "; // dsaf-ignore dsaf/hardcoded-color -- valid token fallback\nconst c = "#ff00aa";\n';
      assert.equal(skipJsRegexInExpr(tsLine, tsLine.indexOf("/ 2"), "!", 0), -1, "R131: x!! / 2 must not start regex");
      assert.doesNotMatch(stripCommentsPreservingLines(tsLine, { filePath: "a.ts" }), /dsaf-ignore/, "R131: x!! / 2 must still strip trailing dsaf-ignore comment");
      const ignores = parseInlineIgnores(tsLine, { filePath: "a.ts" });
      assert.equal(ignores.length, 1, "R131: x!! / 2 preserves inline ignore directive");
      assert.equal(ignores[0].targetLine, 1, "R131: x!! / 2 targetLine");
      assert.ok(JSON.stringify(ignores[0]).includes("dsaf/hardcoded-color"), "R131: x!! / 2 rule id");

      const bal = '{ const a = x!! / 2 + "/}"; }';
      assert.equal(findBalancedDelimEndSimple(bal, 0, "{", "}", true), bal.length - 1, "R131: balanced delim across x!! / 2");

      const scr = '<script>const a = x!! / 2 + "/</script>";</script>';
      const scrRes = findScriptCloseRaw(scr, 8, false);
      assert.equal(scrRes?.closeStart, scr.lastIndexOf("</script>"), "R131: findScriptCloseRaw closeStart across x!! / 2");
      assert.equal(scrRes?.closeEnd, scr.length, "R131: findScriptCloseRaw closeEnd across x!! / 2");

      const chainedVariants = [
        ["x! ! / 2", 'const a = x! ! / 2 + "/ ";'],
        ["x! /* c */ ! / 2", 'const a = x! /* c */ ! / 2 + "/ ";'],
        ["foo()!! / 2", 'const a = foo()!! / 2 + "/ ";'],
        ["(y)!! / 2", 'const a = (y)!! / 2 + "/ ";'],
        ["arr[0]!! / 2", 'const a = arr[0]!! / 2 + "/ ";'],
        ["obj.return!! / 2", 'const a = obj.return!! / 2 + "/ ";'],
      ];
      for (const [label, src] of chainedVariants) {
        assert.equal(skipJsRegexInExpr(src, src.indexOf("/ 2"), "!", 0), -1, `R131 (${label}): must return -1`);
      }

      const fwdChain = 'const a = x!! / 2 + "/ ("; const b = (y)!! / 2 + "/ ";';
      assert.equal(skipJsRegexInExpr(fwdChain, fwdChain.lastIndexOf("/ 2"), "!", 0), -1, "R131: forward scanner handles nested (y)!! after x!!");

      const unaryRegexCases = [
        ["const !!", "const ok = !!/abc/.test(x);"],
        ["if (cond) !!", "if (cond) !!/abc/.test(x);"],
        ["return !!", "return !!/abc/.test(x);"],
        ["ASI x\\n!!", "const a = x\n!!/abc/.test(x);"],
        ["ASI x!\\n!", "const a = x!\n!/abc/.test(x);"],
        ["multiline block cmt !!", "const a = x /* \n */ !!/abc/.test(x);"],
        ["x != !!", "const a = x != !!/abc/.test(x);"],
      ];
      for (const [label, src] of unaryRegexCases) {
        assert.equal(skipJsRegexInExpr(src, src.indexOf("/abc"), "!", 0), src.indexOf(".test"), `R131 neg (${label}): must still parse regex`);
      }

      const fwdNeg = 'if (ok) !!/abc (/.test(x); const b = (y)!! / 2 + "/ ";';
      assert.equal(skipJsRegexInExpr(fwdNeg, fwdNeg.lastIndexOf("/ 2"), "!", 0), -1, "R131: forward scanner preserves unary !!/regex(/ before (y)!!");

      const jsxBangCtrl = 'if (ok) !<div title="/* keep */" />; // strip-r131-jsx\n';
      assert.doesNotMatch(stripCommentsPreservingLines(jsxBangCtrl, { filePath: "a.tsx" }), /strip-r131-jsx/, "R131: if (ok) !<div /> allowed as JSX");
      const cmpChainBang = "const a = x! ! < y; // strip-r131-cmp\n";
      assert.doesNotMatch(stripCommentsPreservingLines(cmpChainBang, { filePath: "a.tsx" }), /strip-r131-cmp/, "R131: x! ! < y not misread as JSX");
      assert.equal(stripTrailingTsCastEnd("x! !", 0, 4), 1, "R131: stripTrailingTsCastEnd strips x! !");
      assert.equal(stripTrailingTsCastEnd("foo()!!", 0, 7), 5, "R131: stripTrailingTsCastEnd strips foo()!!");
      assert.equal(unwrapStaticJsPropKey('["color"!!]'), "color", "R131: unwrapStaticJsPropKey strips chained !!");
      assert.equal(unwrapStaticJsPropKey("['x' /* c */ !!]"), "x", "R131: unwrapStaticJsPropKey strips comment-separated ! !");
    }
  });

  section("r132", () => {
    {
      // Round 132 regressions:
      // Finding 1 [HIGH]: cooked JS-template escapes inside/outside CSS strings (\\n, \\\n", etc.)
      const b1Src = [
        "const S = css`",
        '  content: "a\\\\',
        "// dsaf-ignore dsaf/important-override -- spoofed inside CSS string",
        '#ff00aa !important"; color: #123456 !important;',
        "`;",
      ].join("\n");
      assert.equal(parseInlineIgnores(b1Src, { filePath: "a.ts" }).length, 0, "R132 b1: spoofed ignore inside \\\\n CSS string ignored");
      const b1SrcCont = [
        "const S = css`",
        '  content: "a\\\\',
        "// dsaf-ignore dsaf/important-override -- still inside string\\\\",
        '#ff00aa !important"; color: #123456 !important;',
        "`;",
      ].join("\n");
      assert.equal(parseInlineIgnores(b1SrcCont, { filePath: "a.ts" }).length, 0, "R132 b1-cont: chained \\\\n ignores comment");
      const b1Surf = extractImportantStyleSurfacePreservingLines(b1SrcCont, false, { filePath: "a.ts" });
      assert.doesNotMatch(b1Surf, /#ff00aa/, "R132 b1: string #ff00aa !important masked across \\\\n");
      assert.match(b1Surf, /#123456 !important/, "R132 b1: real #123456 !important preserved");
      const b1TwoLine = [
        "const S = css`",
        '  content: "a\\\\',
        '#ff00aa !important"; color: #123456 !important;',
        "`;",
      ].join("\n");
      const b1TwoLineSurf = extractImportantStyleSurfacePreservingLines(b1TwoLine, false, { filePath: "a.ts" });
      assert.doesNotMatch(b1TwoLineSurf, /#ff00aa/, "R132 b1-2line: string #ff00aa !important masked across \\\\n");
      assert.match(b1TwoLineSurf, /#123456 !important/, "R132 b1-2line: real #123456 !important preserved");

      const b1MaskLf = maskCssQuotedStringsInTemplatePreservingLines('content: "a\\\\\n#fff"; color: #123;', " ");
      assert.doesNotMatch(b1MaskLf, /#fff/, "R132 b1-lf: #fff masked inside \\\\n CSS string");
      assert.match(b1MaskLf, /; color: #123;/, "R132 b1-lf: color: #123 outside string preserved");

      const b1MaskCrlf = maskCssQuotedStringsInTemplatePreservingLines('content: "a\\\\\r\n#fff"; color: #123;', " ");
      assert.doesNotMatch(b1MaskCrlf, /#fff/, "R132 b1-crlf: #fff masked inside \\\\r\\n CSS string");
      assert.match(b1MaskCrlf, /; color: #123;/, "R132 b1-crlf: color: #123 outside string preserved");

      const b1Bs3Quote = maskCssQuotedStringsInTemplatePreservingLines('content: "a\\\\\\\n"#fff"; color: #123;', " ");
      assert.doesNotMatch(b1Bs3Quote, /#fff/, "R132 b1-bs3q: \\\\\\n quote cooks to escaped \\\" inside CSS string");
      assert.match(b1Bs3Quote, /; color: #123;/, "R132 b1-bs3q: trailing color preserved");

      const b1Bs3Nl = maskCssQuotedStringsInTemplatePreservingLines('content: "a\\\\\\\n\n#fff"; color: #123;', " ");
      assert.doesNotMatch(b1Bs3Nl, /#fff/, "R132 b1-bs3nl: \\\\\\n + \\n cooks to CSS line continuation");
      assert.match(b1Bs3Nl, /; color: #123;/, "R132 b1-bs3nl: trailing color preserved");

      const b1Bs4Nl = maskCssQuotedStringsInTemplatePreservingLines('content: "a\\\\\\\\\ncolor: #123;', " ");
      assert.match(b1Bs4Nl, /color: #123;/, "R132 b1-bs4nl: \\\\\\\\n unescaped newline closes CSS string");

      const b1ChainedClose = maskCssQuotedStringsInTemplatePreservingLines('content: "a\\\\\\\n\\\\"; color: #123;', " ");
      assert.match(b1ChainedClose, /; color: #123;/, "R132 b1-chain: \\\\\\n\\\\ quote closes CSS string");

      const b1OutBs3 = stripCssCommentsInTemplatePreservingLines('.a\\\\\\\n" { /* strip */ color: red; }');
      assert.doesNotMatch(b1OutBs3, /strip/, "R132 b1-out: \\\\\\n quote outside string stays escaped");
      assert.match(b1OutBs3, /color: red;/, "R132 b1-out: rule after stripped comment preserved");

      // Finding 2 [HIGH]: PrivateIdentifier #return / #new division vs regex
      const b2Main = [
        "class C {",
        "  #return = 10;",
        "  f() {",
        '    return this.#return / 2 + "` / `";',
        "  }",
        "  // dsaf-ignore dsaf/important-override -- real waiver",
        '  g() { return <svg><path fill="#ff00aa" /></svg>; }',
        "}",
      ].join("\n");
      assert.equal(parseInlineIgnores(b2Main, { filePath: "a.tsx" }).length, 1, "R132 b2: this.#return / 2 preserves waiver");
      assert.equal(findSvgBlockRanges(b2Main, { filePath: "a.tsx" }).length, 1, "R132 b2: this.#return / 2 preserves subsequent <svg>");
      assert.equal(skipJsRegexInExpr("this.#return / 2 + x / 2", "this.#return / 2 + x / 2".indexOf("/"), "n", 0), -1, "R132 b2: this.#return / 2 is division");
      const b2Ctrl = 'if (this.#return / 2 + "a / b") !/regex/.test(y);';
      assert.equal(skipJsRegexInExpr(b2Ctrl, b2Ctrl.indexOf("/regex"), "!", 0), b2Ctrl.indexOf(".test"), "R132 b2: unary ! after if (this.#return / 2)");
      const b2New = 'const a = this.#new / 2 + "/ "; /* strip-r132 */';
      assert.doesNotMatch(stripCommentsPreservingLines(b2New, { filePath: "a.ts" }), /strip-r132/, "R132 b2: this.#new / 2 strips trailing comment");
      const b2DotCmt = 'const a = this. /* c */ return / 2 + "/ "; /* strip-r132-dot */';
      assert.equal(skipJsRegexInExpr(b2DotCmt, b2DotCmt.indexOf("/ 2"), "n", 0), -1, "R132 b2: this. /* c */ return / 2 is division");

      // Finding 3 [MEDIUM]: allowJsx propagation for Astro frontmatter and non-JSX TS
      const b3Astro = [
        "---",
        "const el = <HTMLElement>node // check if",
        "`",
        "---",
        "<style>.spoof { color: #112233 !important; }</style>",
        "// dsaf-ignore dsaf/important-override -- spoofed inside frontmatter string",
        "`",
        "// dsaf-ignore dsaf/hardcoded-color -- real waiver in frontmatter",
        'const c = "#123456";',
        "---",
        "<!-- dsaf-ignore dsaf/hardcoded-color -- real waiver after frontmatter -->",
        "<style>.real { color: #445566; }</style>",
      ].join("\n");
      assert.deepEqual(
        extractRealStyleBlocks(b3Astro, null, { filePath: "Page.astro" }).map((b) => b.text),
        [".real { color: #445566; }"],
        "R132 b3-astro: spoofed style inside frontmatter template ignored"
      );
      const astroIgnores = parseInlineIgnores(b3Astro, { filePath: "Page.astro" });
      assert.equal(astroIgnores.length, 2, "R132 b3-astro: preserves frontmatter and post-frontmatter waivers without spoofed string waiver");
      assert.deepEqual(
        astroIgnores.map((x) => ({ ruleId: x.ruleId, line: x.line, targetLine: x.targetLine })),
        [
          { ruleId: "dsaf/hardcoded-color", line: 8, targetLine: 9 },
          { ruleId: "dsaf/hardcoded-color", line: 11, targetLine: 12 },
        ],
        "R132 b3-astro: exact waiver lines preserved"
      );

      const b3Ts = [
        "const el = <HTMLElement>node // check if",
        "`",
        'const c = "#ff00aa";',
        "`",
      ].join("\n");
      assert.equal(canStartJsTemplateLiteral(b3Ts, b3Ts.indexOf("`"), null, false), true, "R132 b3-ts: non-JSX backtick starts template");
      const tsSpans = scanMarkupContexts(b3Ts, { filePath: "a.ts" }).jsStringSpans;
      assert.ok(
        tsSpans.some(([a, b]) => a === b3Ts.indexOf("`") && b === b3Ts.lastIndexOf("`") + 1),
        "R132 b3-ts: scanMarkupContexts records full template literal span"
      );
      assert.equal(
        canStartJsTemplateLiteral("const r = <p>x</p>\n`hello`", "const r = <p>x</p>\n`hello`".indexOf("`")),
        true,
        "R132 b3-jsx: closed <p>x</p> template preserved"
      );
      assert.match(
        stripCommentsPreservingLines("const r = <Input />\n`/* keep-r132 */`", { filePath: "a.tsx" }),
        /keep-r132/,
        "R132 b3-tsx: JSX self-closing template preserved"
      );
    }
  });

  section("r133", () => {
    {
      // Round 133 regressions:
      // Finding 1 [MEDIUM]: scoped CSS/style directives must not waive across empty blank lines
      const styledBlank = [
        "const Card = styled.div`",
        "  /* dsaf-ignore dsaf/hardcoded-color -- brand swatch token pending migration */",
        "",
        "  color: #ff00aa;",
        "`;",
      ].join("\n");
      const styledBlankRes = applyIgnores(
        [{ ruleId: "dsaf/hardcoded-color", line: 4, message: "hex" }],
        styledBlank,
        "Card.tsx",
        { reportUnusedIgnores: true }
      );
      assert.equal(styledBlankRes.waived.length, 0, "R133 f1: styled blank line stops waiver");
      assert.equal(styledBlankRes.unusedIgnores.length, 1, "R133 f1: styled blank line flags unused ignore");

      const styleJsxBlank = [
        "<style jsx>{`",
        "  /* dsaf-ignore dsaf/hardcoded-color -- brand swatch token pending migration */",
        "",
        "  .a { color: #ff00aa; }",
        "`}</style>",
      ].join("\n");
      const styleJsxBlankRes = applyIgnores(
        [{ ruleId: "dsaf/hardcoded-color", line: 4, message: "hex" }],
        styleJsxBlank,
        "Card.tsx",
        { reportUnusedIgnores: true }
      );
      assert.equal(styleJsxBlankRes.waived.length, 0, "R133 f1: style-jsx blank line stops waiver");
      assert.equal(styleJsxBlankRes.unusedIgnores.length, 1, "R133 f1: style-jsx blank line flags unused ignore");

      const inlineStyleBlank = [
        '<div style="',
        "  /* dsaf-ignore dsaf/hardcoded-color -- brand swatch token pending migration */",
        "",
        '  color: #ff00aa;',
        '" />',
      ].join("\n");
      const inlineStyleBlankRes = applyIgnores(
        [{ ruleId: "dsaf/hardcoded-color", line: 4, message: "hex" }],
        inlineStyleBlank,
        "Card.html",
        { reportUnusedIgnores: true }
      );
      assert.equal(inlineStyleBlankRes.waived.length, 0, "R133 f1: inline style attr blank line stops waiver");
      assert.equal(inlineStyleBlankRes.unusedIgnores.length, 1, "R133 f1: inline style attr blank line flags unused ignore");

      const styledTrailingOuter = [
        "const Card = styled.div`",
        "  /* dsaf-ignore dsaf/hardcoded-color -- trailing inside styled */",
        '`; const c = "#ff00aa";',
      ].join("\n");
      const styledTrailingRes = applyIgnores(
        [{ ruleId: "dsaf/hardcoded-color", line: 3, message: "hex" }],
        styledTrailingOuter,
        "Card.tsx",
        { reportUnusedIgnores: true }
      );
      assert.equal(styledTrailingRes.waived.length, 0, "R133 f1: trailing scoped ignore must not waive outer JS on closing backtick line");
      assert.equal(styledTrailingRes.unusedIgnores.length, 1, "R133 f1: trailing scoped ignore flagged unused");

      const styledInterveningCmt = [
        "const Card = styled.div`",
        "  /* dsaf-ignore dsaf/hardcoded-color -- valid reason */",
        "  /* regular CSS note */",
        "  color: #ff00aa;",
        "`;",
      ].join("\n");
      const styledInterRes = applyIgnores(
        [{ ruleId: "dsaf/hardcoded-color", line: 4, message: "hex" }],
        styledInterveningCmt,
        "Card.tsx",
        { reportUnusedIgnores: true }
      );
      assert.equal(styledInterRes.waived.length, 1, "R133 f1: intervening regular CSS comment inside styled still skips");
      assert.equal(styledInterRes.unusedIgnores.length, 0, "R133 f1: no unused ignore when intervening CSS comment skips");

      const styledMultilineCmt = [
        "const Card = styled.div`",
        "  /* dsaf-ignore dsaf/hardcoded-color -- valid reason */",
        "  /* line 1",
        "",
        "     line 3 */",
        "  color: #ff00aa;",
        "`;",
      ].join("\n");
      const styledMultiRes = applyIgnores(
        [{ ruleId: "dsaf/hardcoded-color", line: 6, message: "hex" }],
        styledMultilineCmt,
        "Card.tsx",
        { reportUnusedIgnores: true }
      );
      assert.equal(styledMultiRes.waived.length, 1, "R133 f1: blank line inside multiline CSS comment still skips");
      assert.equal(styledMultiRes.unusedIgnores.length, 0, "R133 f1: multiline CSS comment waiver used");

      const styledStackedDirs = [
        "const Card = styled.div`",
        "  /* dsaf-ignore dsaf/hardcoded-color -- swatch reason */",
        "  /* dsaf-ignore dsaf/important-override -- host cascade reason */",
        "  color: #ff00aa !important;",
        "`;",
      ].join("\n");
      const styledStackedRes = applyIgnores(
        [
          { ruleId: "dsaf/hardcoded-color", line: 4, message: "hex" },
          { ruleId: "dsaf/important-override", line: 4, message: "important" },
        ],
        styledStackedDirs,
        "Card.tsx",
        { reportUnusedIgnores: true }
      );
      assert.equal(styledStackedRes.waived.length, 2, "R133 f1: stacked scoped dsaf-ignore directives waive line 4");
      assert.equal(styledStackedRes.unusedIgnores.length, 0, "R133 f1: both stacked directives used");

      // Finding 2 [MEDIUM]: computed/cast content keys & bracketed TS-cast keys in copyStringLiteralsPreservingLines
      const compObj = 'export const A = () => <div style={{ ["content"]: "#ff00aa !important" }} />;';
      assert.equal(extractImportantStyleSurfacePreservingLines(compObj, false, { filePath: "A.tsx" }).trim(), "", "R133 f2: computed [\"content\"] skipped");
      const tplObj = 'export const A = () => <div style={{ [`content`]: "#ff00aa !important" }} />;';
      assert.equal(extractImportantStyleSurfacePreservingLines(tplObj, false, { filePath: "A.tsx" }).trim(), "", "R133 f2: computed [`content`] skipped");
      const tsCastObj = 'const S = styled.div({ ["content" as const]: "!important" });';
      assert.equal(extractImportantStyleSurfacePreservingLines(tsCastObj, false, { filePath: "A.tsx" }).trim(), "", "R133 f2: [\"content\" as const] skipped");
      const parenSatObj = 'const S = styled.div({ [("content" satisfies string)!]: "#ff00aa !important" });';
      assert.equal(extractImportantStyleSurfacePreservingLines(parenSatObj, false, { filePath: "A.tsx" }).trim(), "", "R133 f2: [(\"content\" satisfies string)!] skipped");
      const ternaryContent = 'const S = styled.div({ ["content"]: ok ? "#ff00aa !important" : "#123456" });';
      assert.equal(extractImportantStyleSurfacePreservingLines(ternaryContent, false, { filePath: "A.tsx" }).trim(), "", "R133 f2: ternary under computed [\"content\"] skipped");
      const nonContentCast = 'const S = styled.div({ ["color" as const]: "#ff00aa !important" });';
      assert.equal(extractImportantStyleSurfacePreservingLines(nonContentCast, false, { filePath: "A.tsx" }).trim(), "#ff00aa !important", "R133 f2: [\"color\" as const] suppresses key only");
      const arrayStyleVal = 'const S = styled.div({ color: ["#ff00aa", "#123456"] });';
      const arraySurf = extractImportantStyleSurfacePreservingLines(arrayStyleVal, false, { filePath: "A.tsx" });
      assert.match(arraySurf, /#ff00aa/, "R133 f2: array style value #ff00aa preserved");
      assert.match(arraySurf, /#123456/, "R133 f2: array style value #123456 preserved");
    }

    {
      // Finding 1 [MEDIUM]: isNonCallHelperDecl ternary/expr boundaries + JSX/TS cast branch after ':'
      const impJsx = 'const x = cond ? css({ color: "#ff00aa !important" }) : <div className="x">{children}</div>;';
      assert.match(
        extractImportantStyleSurfacePreservingLines(impJsx, false, { filePath: "A.tsx" }),
        /!important/,
        "R134 f1: ternary css() before JSX branch preserves !important"
      );
      const impTs = 'const x = cond ? css({ color: "#ff00aa !important" }) : fallback as { color: string };';
      assert.match(
        extractImportantStyleSurfacePreservingLines(impTs, false, { filePath: "A.tsx" }),
        /!important/,
        "R134 f1: ternary css() before TS cast preserves !important"
      );
      const prop = 'const x = cond ? css({ "--brand-red": "#ff00aa" }) : <div>{children}</div>;';
      const propIdx = prop.indexOf("css");
      const propOpen = prop.indexOf("(", propIdx);
      const propClose = prop.indexOf(")", prop.indexOf("}", propOpen));
      assert.equal(isNonCallHelperDecl(prop, propIdx, propOpen, propClose), false, "R134 f1: ternary css({ --var }) is call");
      const tpl = "const x = cond ? css(`color: #ff00aa !important;`) : <div>{children}</div>;";
      assert.match(
        extractImportantStyleSurfacePreservingLines(tpl, false, { filePath: "A.tsx" }),
        /!important/,
        "R134 f1: ternary css(`...`) preserves !important"
      );
      const ign = [
        'const x = cond ? css("/* dsaf-ignore dsaf/hardcoded-color -- valid fallback */") : <div>{children}</div>;',
        'const y = "#ff00aa";',
      ].join("\n");
      const ignIdx = ign.indexOf("css");
      assert.equal(
        isNonCallHelperDecl(ign, ignIdx, ign.indexOf("(", ignIdx), ign.indexOf(")", ign.indexOf('")', ignIdx))),
        false,
        "R134 f1: ternary css(ignore) before JSX is call"
      );
      const switchCase = 'switch (x) { case css({ color: "#ff00aa !important" }): { break; } }';
      assert.match(
        extractImportantStyleSurfacePreservingLines(switchCase, false, { filePath: "A.tsx" }),
        /!important/,
        "R134 f1: switch case css() call preserves !important"
      );
      const multiTernary = [
        "const x = cond ?",
        '  css({ color: "#ff00aa !important" })',
        "  : <div>{children}</div>;",
      ].join("\n");
      assert.match(
        extractImportantStyleSurfacePreservingLines(multiTernary, false, { filePath: "A.tsx" }),
        /!important/,
        "R134 f1: multiline ternary css() preserves !important"
      );
      const declPositiveCases = [
        ["class method", "class A { css(x: string): ReturnType { return x; } }"],
        ["class after }", "class A { m() {} css(x: string): { color: string } { return { color: x }; } }"],
        ["interface method", "interface I { css(x: string): void; }"],
        ["object method", "const o = { a: 1, css(x: string): string { return x; } };"],
      ];
      for (const [label, src] of declPositiveCases) {
        const mIdx = src.indexOf("css(");
        const oIdx = src.indexOf("(", mIdx);
        const cIdx = src.indexOf(")", oIdx);
        assert.equal(isNonCallHelperDecl(src, mIdx, oIdx, cIdx), true, `R134 f1 pos (${label}): true decl`);
      }

      // Finding 2 [MEDIUM]: regex literals after comparison/shift operators (<, >, <<, >>, >>>)
      const jsxSrc = '<div style={{ color: (a > /"/.test(s)) ? "#ff00aa !important" : "red" }} />';
      assert.match(
        extractImportantStyleSurfacePreservingLines(jsxSrc, false, { filePath: "A.tsx" }),
        /!important/,
        "R134 f2: a > /\"/ in JSX style attr preserves !important"
      );
      const attrsSrc = 'const B = styled.div.attrs(() => ({ x: a > /"/.test(s), style: { color: "#ff00aa !important" } }))``;';
      assert.match(
        extractImportantStyleSurfacePreservingLines(attrsSrc, false, { filePath: "A.tsx" }),
        /!important/,
        "R134 f2: a > /\"/ in styled.attrs preserves !important"
      );
      const tsSrc = [
        "const ok = len > /`/.source.length;",
        "// dsaf-ignore dsaf/hardcoded-color -- real token override",
        "const Box = css`color: #ff00aa !important;`;",
      ].join("\n");
      const tsIgRes = applyIgnores([{ ruleId: "dsaf/hardcoded-color", line: 3, message: "hex" }], tsSrc, "A.tsx", {
        reportUnusedIgnores: true,
      });
      assert.equal(tsIgRes.waived.length, 1, "R134 f2: len > /`/ waiver applies");
      assert.equal(tsIgRes.unusedIgnores.length, 0, "R134 f2: len > /`/ waiver used");
      const ccWaiver = "const r = x > /[//]/; // dsaf-ignore dsaf/hardcoded-color -- real waiver reason";
      const ccRes = applyIgnores([{ ruleId: "dsaf/hardcoded-color", line: 1, message: "hex" }], ccWaiver, "A.ts", {
        reportUnusedIgnores: true,
      });
      assert.equal(ccRes.waived.length, 1, "R134 f2: x > /[//]/ recognizes trailing line waiver");
      assert.equal(ccRes.unusedIgnores.length, 0, "R134 f2: x > /[//]/ trailing line waiver used");
      const ccGeneric = "const k = x > /[//]/; const Box = css<T>`color: #ff00aa !important;`;";
      assert.match(
        extractImportantStyleSurfacePreservingLines(ccGeneric, false, { filePath: "A.tsx" }),
        /!important/,
        "R134 f2: x > /[//]/ allows subsequent css<T> generic template"
      );
      for (const op of ["<", "<<", ">", ">>", ">>>"]) {
        const opSrc = `const r = a ${op} /[//]/.source.length; // dsaf-ignore dsaf/hardcoded-color -- valid reason`;
        const opRes = applyIgnores([{ ruleId: "dsaf/hardcoded-color", line: 1, message: "hex" }], opSrc, "A.ts");
        assert.equal(opRes.waived.length, 1, `R134 f2: operator ${op} allows regex with [//]`);
      }
      assert.equal(skipJsRegexInExpr('a > /"/.test(s)', 4, ">", 0, true, true), 7, "R134 f2: skipJsRegexInExpr a > /\"/");
      for (const jsxClose of ['<div /> / "div"', '<div>a</div> / "div"', '<></> / "div"', '<br> / "div"']) {
        assert.equal(
          skipJsRegexInExpr(jsxClose, jsxClose.indexOf('/ "'), ">", 0, true, true),
          -1,
          `R134 f2: JSX tag close (${jsxClose}) must not start regex`
        );
      }

      // Finding 3 [LOW]: findBlockCommentOpenBack exact O(1) fast-path & -1 fallback
      assert.equal(stripTrailingTsCastEnd('"/*" + /foo*/ as any', 0, 20), 13, "R134 f3: string /* + regex /foo*/ as any");
      assert.equal(stripTrailingTsCastEnd('"/*" + /foo*/!', 0, 14), 13, "R134 f3: string /* + regex /foo*/!");
      assert.equal(stripTrailingTsCastEnd('"/*" + /foo*/ as const', 0, 22), 13, "R134 f3: string /* + regex /foo*/ as const");
      assert.equal(stripTrailingTsCastEnd("/* c1 */ const r = /foo*/ as any", 0, 32), 25, "R134 f3: prior comment + regex /foo*/ as any");
      assert.equal(stripTrailingTsCastEnd('const a = "/*" + x /* real */ as any', 0, 36), 18, "R134 f3: string /* before real /* real */");
      assert.equal(stripTrailingTsCastEnd("x /* real */ as any", 0, 19), 1, "R134 f3: normal trailing block comment");
      assert.equal(stripTrailingTsCastEnd('"/*" + (a > /foo*/) as any', 0, 26), 19, "R134 f3: paren comparison regex before as any");
      assert.equal(
        skipJsRegexInExpr('"/*" + /foo*/ / 2', '"/*" + /foo*/ / 2'.indexOf("/ 2"), "/", 0, true, true),
        -1,
        "R134 f3: / 2 after /* + /foo*/ is division"
      );
    }

    {
      // Finding 1 [MEDIUM]: isJsxTagCloseGt must not treat */ before > as JSX />
      assert.equal(
        skipJsRegexInExpr('const r = a/* c */> /"/.test(x);', 20, ">", 0, true, true),
        23,
        "R135 f1: a/* c */> /\"/ starts regex"
      );
      assert.equal(
        findBalancedDelimEndSimple('{ const r = a/* c */> /"/.test(x); }', 0, "{", "}", true),
        35,
        "R135 f1: balanced delim handles a/* c */> /\"/"
      );
      assert.deepEqual(
        findScriptCloseRaw('<script lang="tsx">const r = a/* c */> /"<\\/script>/.test(x);</script>', 19, true),
        { closeStart: 61, closeEnd: 70 },
        "R135 f1: findScriptCloseRaw handles a/* c */> regex"
      );
      const r135Attrs = 'const C = styled.div.attrs(() => { const r = a/* c */> /"/.test(x); return { style: { color: "#ff0000" } }; })``;';
      assert.deepEqual(
        extractStyledAttrsStyleValueSpans(r135Attrs, 27, 109, true),
        [[83, 105]],
        "R135 f1: extractStyledAttrsStyleValueSpans preserves style after a/* c */> regex"
      );
      assert.deepEqual(
        scanMarkupContexts('<div>{a/* c */> /"/.test(x) ? <span style={{ color: "#ff0000" }}>x</span> : null}</div>', {
          filePath: "a.tsx",
        }).proseSpans,
        [[65, 66]],
        "R135 f1: scanMarkupContexts does not leak JSX expr into proseSpans"
      );
      const realCommentBeforeSelfClose = '<div /* c *//> / "div"';
      assert.equal(
        skipJsRegexInExpr(realCommentBeforeSelfClose, realCommentBeforeSelfClose.indexOf('/ "'), ">", 0, true, true),
        -1,
        "R135 f1 neg: real <div /* c *//> keeps rejecting regex"
      );

      // Finding 2 [MEDIUM]: isTemplatePrefixOp */ guard + allowJsx propagation
      assert.equal(
        canStartJsTemplateLiteral("const r = a/* c */> `// keep\n`;", 20, null, null, true),
        true,
        "R135 f2: a/* c */> opens template with allowJsx=true"
      );
      assert.equal(
        canStartJsTemplateLiteral("const r = a/* c */> `// keep\n`;", 20, null, null, false),
        true,
        "R135 f2: a/* c */> opens template with allowJsx=false"
      );
      const astroFm = "---\nconst r = a/* c */> `\n---\n`;\nconst x = 1; // strip me\n---\n<p>See // keep prose</p>";
      const astroStripped = stripCommentsPreservingLines(astroFm, { filePath: "a.astro" });
      assert.equal(astroStripped.includes("// strip me"), false, "R135 f2: Astro frontmatter // strip me is stripped");
      assert.equal(astroStripped.includes("// keep prose"), true, "R135 f2: Astro HTML // keep prose is preserved");
      const astroProse = scanMarkupContexts(astroFm, { filePath: "a.astro" }).proseSpans;
      assert.ok(astroProse.length >= 1, "R135 f2: Astro post-frontmatter prose found");
      assert.ok(
        astroProse.every(([s]) => s >= astroFm.indexOf("\n<p>")),
        "R135 f2: Astro frontmatter code excluded from proseSpans"
      );
      assert.ok(
        astroProse.some(([s, e]) => astroFm.slice(s, e) === "See // keep prose"),
        "R135 f2: Astro HTML body prose preserved"
      );
      const htmlCommentTpl = "<!-- comment --> `prose`";
      assert.equal(
        canStartJsTemplateLiteral(htmlCommentTpl, htmlCommentTpl.indexOf("`"), null, null, true),
        false,
        "R135 f2 neg: HTML comment before backtick stays false"
      );
      const multiLineSelfCloseTpl = 'prose <Input\n  type="text"\n/> `code`';
      assert.equal(
        canStartJsTemplateLiteral(multiLineSelfCloseTpl, multiLineSelfCloseTpl.indexOf("`"), null, null, true),
        false,
        "R135 f2 neg: multiline self-closing JSX tag before backtick stays false"
      );

      // Finding 3 [LOW]: instanceof keyword across expression-prefix scanners
      assert.equal(
        skipJsRegexInExpr("const ok = x instanceof /`/;", 24, "f", 0, true, false),
        27,
        "R135 f3: x instanceof /`/ skips regex"
      );
      assert.equal(
        parseInlineIgnores('const ok = x instanceof /"/; // dsaf-ignore dsaf/hardcoded-color -- valid reason', {
          filePath: "a.ts",
        }).length,
        1,
        "R135 f3: trailing waiver recognized after x instanceof /\"/"
      );
      assert.equal(
        parseInlineIgnores(
          'const ok = x instanceof /`/;\n// dsaf-ignore dsaf/hardcoded-color -- valid token exemption\nconst c = "#ff0000";',
          { filePath: "a.ts" }
        ).length,
        1,
        "R135 f3: next-line waiver recognized after x instanceof /`/"
      );
      assert.equal(
        stripCommentsPreservingLines(
          'const ok = x instanceof /"/; // dsaf-ignore dsaf/hardcoded-color -- valid reason',
          { filePath: "a.ts" }
        ).includes("dsaf-ignore"),
        false,
        "R135 f3: trailing comment stripped after x instanceof /\"/"
      );
      assert.equal(
        findBalancedDelimEndSimple("{ x instanceof /`/; }", 0, "{", "}", false),
        20,
        "R135 f3: balanced delim handles x instanceof /`/"
      );
      assert.equal(
        isCtrlParenAt('const a = x instanceof /"/; if /* ( */ (ok) /a"/.test(y);', 39, 0, false),
        true,
        "R135 f3: isCtrlParenAt handles x instanceof /\"/"
      );
      assert.equal(
        canStartJsTemplateLiteral("const r = x instanceof `// keep\n`;", 23, null, null, false),
        true,
        "R135 f3: x instanceof opens template literal"
      );
      assert.deepEqual(
        computeJsOuterStringSpans("const r = x instanceof `// keep\n`;", { filePath: "a.ts" }),
        [[23, 33]],
        "R135 f3: computeJsOuterStringSpans captures template after instanceof"
      );
      assert.equal(
        skipJsRegexInExpr("obj.instanceof / 2 + x / 2", "obj.instanceof / 2 + x / 2".indexOf("/ 2"), "f", 0, true, false),
        -1,
        "R135 f3 neg: obj.instanceof / 2 is division"
      );
      assert.equal(
        skipJsRegexInExpr(
          "this.#instanceof / 2 + x / 2",
          "this.#instanceof / 2 + x / 2".indexOf("/ 2"),
          "f",
          0,
          true,
          false
        ),
        -1,
        "R135 f3 neg: this.#instanceof / 2 is division"
      );
    }

    {
      // Finding 1 [HIGH]: findBalancedOpenBack skips JS regexes & comments
      const s1 =
        "if (/)/.test(x)) `/* inside template`\nconst a = 1; // dsaf-ignore dsaf/off-grid-spacing -- must parse now";
      assert.equal(canStartJsTemplateLiteral(s1, s1.indexOf("`"), null, null, false), true, "R136 f1: /)/.test(x)) opens template");
      assert.equal(computeJsOuterStringSpans(s1, { filePath: "a.js" }).length, 1, "R136 f1: outer string span captured");
      const stripped1 = stripCommentsPreservingLines(s1, { filePath: "a.js" });
      assert.match(stripped1, /const a = 1;/, "R136 f1: const a = 1 preserved");
      assert.equal(stripped1.includes("dsaf-ignore"), false, "R136 f1: line 2 comment stripped");
      assert.equal(parseInlineIgnores(s1, { filePath: "a.js" }).length, 1, "R136 f1: line 2 waiver parsed");
      assert.equal(
        canStartJsTemplateLiteral('if (cond /* " */) `hi`', 18, null, null, false),
        true,
        'R136 f1: if (cond /* " */) opens template'
      );
      const s1c = "if (cond // )\n) `hi`";
      assert.equal(
        canStartJsTemplateLiteral(s1c, s1c.indexOf("`"), null, null, false),
        true,
        "R136 f1: line comment ) inside ctrl header opens template"
      );
      const s1t = 'if (`a)${fn(")")}`) `hi`';
      assert.equal(
        canStartJsTemplateLiteral(s1t, s1t.lastIndexOf("`hi`"), null, null, false),
        true,
        "R136 f1: template ${fn(\")\")} inside ctrl header opens template"
      );

      // Finding 2 [MEDIUM]: dynamic bracketed & event attributes in isHtmlAttrAssign & inOpenTagAttr
      const vueDynCases = [
        '<template>\n  <div :[prop]="foo\nbar"><!-- dsaf-ignore dsaf/off-grid-spacing -- valid reason --></div>\n</template>',
        '<template>\n  <div @[event]="foo\nbar"><!-- dsaf-ignore dsaf/off-grid-spacing -- valid reason --></div>\n</template>',
        '<template>\n  <div v-bind:[prop]="foo\nbar"><!-- dsaf-ignore dsaf/off-grid-spacing -- valid reason --></div>\n</template>',
        '<template>\n  <div (click)="foo\nbar"><!-- dsaf-ignore dsaf/off-grid-spacing -- valid reason --></div>\n</template>',
      ];
      for (const vueSrc of vueDynCases) {
        assert.equal(parseInlineIgnores(vueSrc, { filePath: "App.vue" }).length, 1, `R136 f2: parses waiver after ${vueSrc.slice(18, 32)}`);
        assert.equal(
          stripCommentsPreservingLines(vueSrc, { filePath: "App.vue" }).includes("dsaf-ignore"),
          false,
          `R136 f2: masks HTML comment after ${vueSrc.slice(18, 32)}`
        );
      }
      const jsArrAssign = 'arr[0] = "foo\n// dsaf-ignore dsaf/off-grid-spacing -- valid reason here"';
      assert.equal(
        parseInlineIgnores(jsArrAssign, { filePath: "a.js" }).length,
        1,
        "R136 f2 neg: JS array index assign must not enable multiline attr"
      );

      // Finding 3 [MEDIUM]: isValidJsObjKeyPos handles strings/templates with JSX-like tags and regex delimiters
      const objHtml = '{ html: "<div>", "--bg": "#123456" }';
      assert.equal(isValidJsObjKeyPos(objHtml, objHtml.indexOf('"--bg"')), true, 'R136 f3: html: "<div>" object key');
      const objRe = '{ re: /}/, "--bg": "#123456" }';
      assert.equal(isValidJsObjKeyPos(objRe, objRe.indexOf('"--bg"')), true, "R136 f3: /}/ regex object key");
      const objTpl = '{ tpl: `<div>`, "--bg": "#123456" }';
      assert.equal(isValidJsObjKeyPos(objTpl, objTpl.indexOf('"--bg"')), true, "R136 f3: tpl: `<div>` object key");
      assert.equal(
        blankStyledTemplateCustomPropsPreservingLines('css({ html: "<div>", "--x: #123456;": "a" })'),
        'css({ html: "<div>", "--x: #123456;": "a" })',
        "R136 f3: object key --x preserved"
      );
      const negJsx = 'const el = <div>{cond && <span>Hello, "--fake": "#fff"</span>}</div>;';
      assert.equal(isValidJsObjKeyPos(negJsx, negJsx.indexOf('"--fake"')), false, "R136 f3 neg: open JSX children rejected");
      const negFn = 'const fn = () => { const a = 1, "--fake": 2 };';
      assert.equal(isValidJsObjKeyPos(negFn, negFn.indexOf('"--fake"')), false, "R136 f3 neg: function block before { rejected");

      // Finding 4 [LOW]: findBlockCommentOpenBack & isTsNonNullBang look ahead past closeSlashIdx/q for generic signatures
      const genAfterCmt = "const x = styled<{ fn: <T>(x: T) /* c */ => void }>`color: #123456`;";
      assert.equal(endsWithGenericTaggedTemplate(genAfterCmt, genAfterCmt.indexOf("`"), true), true, "R136 f4: <T>(x: T) /* c */ => void");
      const genMidCmt = "const x = styled<{ fn: <T> /* c */ (x: T) => void }>`color: #123456`;";
      assert.equal(endsWithGenericTaggedTemplate(genMidCmt, genMidCmt.indexOf("`"), true), true, "R136 f4: <T> /* c */ (x: T) => void");
      const genInnerCmt = "const x = styled<{ fn: <T>(x: T /* c */) => void }>`color: #123456`;";
      assert.equal(endsWithGenericTaggedTemplate(genInnerCmt, genInnerCmt.indexOf("`"), true), true, "R136 f4: <T>(x: T /* c */) => void");
      const genBang = "const f = <T>(x = y! / 2) => x;";
      assert.equal(
        skipJsRegexInExpr(genBang, genBang.indexOf("/ 2"), "!", 0, true, true),
        -1,
        "R136 f4: y! / 2 inside <T>(...) => x is division"
      );

      // Finding 5 [LOW]: maskProseAndDocStringsPreservingLines matches DOC_ATTR_RE across comments using sForCtx
      assert.equal(
        maskProseAndDocStringsPreservingLines('<div title /* note */ ="#ff00aa" />', { filePath: "A.tsx" }).includes("#ff00aa"),
        false,
        "R136 f5: doc attr string masked across inline comment"
      );
      assert.equal(
        maskProseAndDocStringsPreservingLines('<div title /* note */ ={"#ff00aa"} />', { filePath: "A.tsx" }).includes("#ff00aa"),
        false,
        "R136 f5: doc attr braced expr masked across inline comment"
      );
      assert.equal(
        maskProseAndDocStringsPreservingLines('<div className /* note */ ={"use #ff00aa"} />', { filePath: "A.tsx" }).includes("#ff00aa"),
        true,
        "R136 f5 neg: className attr braced expr remains unmasked across inline comment"
      );
    }

    {
      // Finding 1 [MEDIUM]: HTML RCDATA elements (<title>, <textarea>) treated as raw text in HTML/SFCs
      const taStyle = "<textarea><style>.a{color:#fff !important}</style></textarea>";
      assert.deepEqual(extractRealStyleBlocks(taStyle, null, { filePath: "a.html" }), [], "R137 f1: style inside <textarea> ignored");
      assert.equal(
        extractImportantStyleSurfacePreservingLines(taStyle, false, { filePath: "a.html" }).trim(),
        "",
        "R137 f1: !important inside <textarea> ignored"
      );
      const taSvg = '<textarea><svg><path fill="#fff"/></svg></textarea>';
      assert.deepEqual(findSvgBlockRanges(taSvg, { filePath: "a.html" }), [], "R137 f1: svg inside <textarea> ignored");
      const taScript = '<textarea><script>const x = 1;</textarea><div style="color:#000 !important">after</div>';
      assert.match(
        extractImportantStyleSurfacePreservingLines(taScript, false, { filePath: "a.html" }),
        /!important/,
        "R137 f1: unclosed <script> inside <textarea> does not swallow trailing elements"
      );
      const titleHtmlCmt = "<title>Price <!--</title>\n<style>.a { color: #ff0000 !important; }</style>";
      assert.equal(
        extractRealStyleBlocks(titleHtmlCmt, null, { filePath: "a.html" }).length,
        1,
        "R137 f1: <!-- inside <title> does not eat following <style>"
      );
      assert.match(
        extractImportantStyleSurfacePreservingLines(titleHtmlCmt, false, { filePath: "a.html" }),
        /!important/,
        "R137 f1: !important preserved after <title>Price <!--</title>"
      );
      const taFakeComment = [
        "<textarea>/* keep */ // dsaf-ignore dsaf/important-override -- fake inside rcdata",
        '"unclosed',
        "</textarea>",
        "<!-- dsaf-ignore dsaf/important-override -- valid reason here -->",
        "<style>.b{color:#111 !important}</style>",
      ].join("\n");
      const taIgnores = parseInlineIgnores(taFakeComment, { filePath: "a.html" });
      assert.equal(taIgnores.length, 1, "R137 f1: ignores comments inside <textarea> while parsing line 4 waiver");
      assert.equal(taIgnores[0].line, 4, "R137 f1: waiver is only on line 4");
      assert.equal(
        extractRealStyleBlocks(taFakeComment, null, { filePath: "a.html" }).length,
        1,
        "R137 f1: unclosed quote in <textarea> does not hide line 5 <style>"
      );
      const taStyleAttr = '<textarea style="color: #ff00aa !important"><style>.fake{color:#111 !important}</style></textarea>';
      const taStyleAttrSurf = extractImportantStyleSurfacePreservingLines(taStyleAttr, false, { filePath: "a.html" });
      assert.match(taStyleAttrSurf, /#ff00aa !important/, "R137 f1: <textarea style> attr preserved");
      assert.equal(taStyleAttrSurf.includes(".fake"), false, "R137 f1: inner fake <style> inside <textarea> masked");
      const svgWithTitle = '<svg><title>User\'s chart</title><path fill="url(#deadbeef)" /></svg>';
      assert.deepEqual(
        findSvgBlockRanges(svgWithTitle, { filePath: "a.html" }),
        [{ start: 0, end: svgWithTitle.length }],
        "R137 f1: SVG <title> keeps outer SVG block intact"
      );
      const svgForeignTa = '<svg><foreignObject><textarea></svg></textarea></foreignObject><path fill="#fff"/></svg>';
      assert.deepEqual(
        findSvgBlockRanges(svgForeignTa, { filePath: "a.html" }),
        [{ start: 0, end: svgForeignTa.length }],
        "R137 f1: <textarea></svg></textarea> inside foreignObject does not close outer <svg> early"
      );
      const jsxTitle = 'const X = () => <title>{ok ? <span style={{ color: "#ff00aa !important" }} /> : null}</title>;';
      assert.match(
        extractImportantStyleSurfacePreservingLines(jsxTitle, false, { filePath: "A.tsx" }),
        /!important/,
        "R137 f1 neg: TSX <title>{expr}</title> still evaluates JSX expressions"
      );
      const vuePascalTitle = '<template><Title><div style="color:#ff00aa !important">x</div></Title></template>';
      assert.match(
        extractImportantStyleSurfacePreservingLines(vuePascalTitle, false, { filePath: "A.vue" }),
        /!important/,
        "R137 f1 neg: PascalCase <Title> component in Vue still evaluates slot children"
      );

      // Finding 2 [MEDIUM]: scanCommentsPreservingLines & findBalancedDelimEndSimple gate <!-- on active markup
      const tsHtmlOp = [
        "export function f(x: number, y: number, n: number) {",
        '  if (x <!--y) return "#111";',
        "  // dsaf-ignore dsaf/hardcoded-color -- brand hero primary accent",
        '  const color = "#ff0000";',
        "  while (n-->0) {}",
        "  return color;",
        "}",
      ].join("\n");
      const tsSpans = computeJsOuterStringSpans(tsHtmlOp, { filePath: "a.ts" }).map(([a, b]) => tsHtmlOp.slice(a, b));
      assert.deepEqual(tsSpans, ['"#111"', '"#ff0000"'], "R137 f2: x <!--y in .ts preserves string spans");
      const tsIgnores = parseInlineIgnores(tsHtmlOp, { filePath: "a.ts" });
      assert.equal(tsIgnores.length, 1, "R137 f2: x <!--y in .ts keeps // dsaf-ignore waiver");
      assert.equal(tsIgnores[0].line, 3, "R137 f2: .ts waiver parsed on line 3");
      const tsStripped = stripCommentsPreservingLines(tsHtmlOp, { filePath: "a.ts" });
      assert.match(tsStripped, /while \(n-->0\) \{\}/, "R137 f2: while (n-->0) preserved in .ts");
      assert.equal(tsStripped.includes("dsaf-ignore"), false, "R137 f2: line 3 comment stripped in .ts");

      const htmlScriptOp = [
        "<script>",
        "if (x <!--y) {",
        '  const c = "#ff0000";',
        "}",
        "</script>",
        "<style>.a { color: #111 !important; }</style>",
      ].join("\n");
      assert.equal(
        extractRealStyleBlocks(htmlScriptOp, null, { filePath: "a.html" }).length,
        1,
        "R137 f2: x <!--y inside HTML <script> does not swallow </script> or <style>"
      );
      assert.match(
        extractImportantStyleSurfacePreservingLines(htmlScriptOp, false, { filePath: "a.html" }),
        /!important/,
        "R137 f2: !important preserved after <script> with x <!--y"
      );
      const tsxHtmlOp =
        'export function f(x: number, y: number, n: number) { if (x <!--y) return <div style={{ color: "#ff00aa !important" }} />; while (n-->0) {} }';
      assert.match(
        extractImportantStyleSurfacePreservingLines(tsxHtmlOp, false, { filePath: "a.tsx" }),
        /!important/,
        "R137 f2: x <!--y in .tsx preserves JSX style"
      );
      const delimHtmlOp = "{ if (x <!--y) { return 1; } while (n-->0) {} }";
      assert.equal(
        findBalancedDelimEndSimple(delimHtmlOp, 0, "{", "}", true),
        delimHtmlOp.length - 1,
        "R137 f2: findBalancedDelimEndSimple handles x <!--y and n-->0 in JS"
      );
      const validHtmlWaiver = [
        "<!-- dsaf-ignore dsaf/important-override -- valid reason here -->",
        "<style>.a { color: #111 !important; }</style>",
      ].join("\n");
      assert.equal(
        parseInlineIgnores(validHtmlWaiver, { filePath: "a.html" }).length,
        1,
        "R137 f2 neg: real HTML comment waiver still parsed in .html"
      );
    }
  });

  section("r139", () => {
    // Round 139: interpolated unquoted url(...) // across template scanners & chunked CSS masker, R79 anti-spoof, PascalCase <Svg>
    {
      // 1a/1b: blankStyledTemplateCustomPropsPreservingLines outer & inner --var loops with url(...${x}//...)
      const r139VarUrl = "const B = styled.div`--bg: url(data:image/png;base64,${b64}//AA); color: #ff00aa;`;\n";
      const r139VarBlanked = blankStyledTemplateCustomPropsPreservingLines(r139VarUrl, null, { filePath: "a.tsx" });
      assert.doesNotMatch(r139VarBlanked, /--bg:/, "R139 f1a: --bg with interpolated url // must be blanked");
      assert.match(r139VarBlanked, /color: #ff00aa;/, "R139 f1a: color after --bg interpolated url // must be preserved");

      const r139BgThenVar = "const B = styled.div`background: url(data:image/png;base64,${b64}//AA); --x: #123456; color: #ff00aa;`;\n";
      const r139BgBlanked = blankStyledTemplateCustomPropsPreservingLines(r139BgThenVar, null, { filePath: "a.tsx" });
      assert.doesNotMatch(r139BgBlanked, /--x: #123456/, "R139 f1b: --x after interpolated url // must be blanked");
      assert.match(r139BgBlanked, /color: #ff00aa;/, "R139 f1b: color after --x must be preserved");

      const r139DashColonUrl = "const B = styled.div`background: url(https://${host}/a--b:c//d); color: #ff00aa;`;\n";
      assert.equal(
        blankStyledTemplateCustomPropsPreservingLines(r139DashColonUrl, null, { filePath: "a.tsx" }),
        r139DashColonUrl,
        "R139 f1b: -- inside interpolated url(...) must not blank following rules"
      );

      // 1c: walkStyleJsxJsRange callers
      const r139JsxBody = "{`background: url(data:image/png;base64,${b64}//AA); :root { --tok: 1px; } color: ${\"#ff00aa\"};`}";
      const r139JsxStrs = findStyleJsxSingleLineStringSpans(r139JsxBody).map(([s0, e0]) => r139JsxBody.slice(s0, e0));
      assert.deepEqual(r139JsxStrs, ["#ff00aa"], "R139 f1c: findStyleJsxSingleLineStringSpans must reach expr after url(...${b64}//AA)");
      const r139JsxCleaned = cleanStyleBlockTextPreservingLines(r139JsxBody, true);
      assert.ok(!r139JsxCleaned.includes("${"), "R139 f1c: cleanStyleBlockTextPreservingLines must blank ${...} after url(...${b64}//AA)");
      assert.match(r139JsxCleaned, /:root \{ --tok: 1px; \}/, "R139 f1c: cleanStyleBlockTextPreservingLines preserves :root block");
      assert.match(r139JsxCleaned, /#ff00aa/, "R139 f1c: cleanStyleBlockTextPreservingLines preserves interpolated string");
      const r139JsxTx = transformStyleJsxCssSpansPreservingJs(r139JsxBody, stripTokenBlocksPreservingLines);
      assert.match(r139JsxTx, /url\(data:image\/png;base64,\$\{b64\}\/\/AA\)/, "R139 f1c: transform preserves url(${b64}//AA)");
      assert.doesNotMatch(r139JsxTx, /--tok/, "R139 f1c: transform strips :root block after url(${b64}//AA)");
      assert.match(r139JsxTx, /color: \$\{"#ff00aa"\};/, "R139 f1c: transform preserves color expr after :root block");
      const r139JsxRootUrl = "{`:root { --bg: url(data:image/png;base64,${b64}//AA); } color: ${\"#ff00aa\"};`}";
      const r139JsxRootUrlTx = transformStyleJsxCssSpansPreservingJs(r139JsxRootUrl, stripTokenBlocksPreservingLines);
      assert.doesNotMatch(r139JsxRootUrlTx, /--bg|\$\{b64\}|\/\/AA/, "R139 f1c: transform blanks :root interpolated url and ${b64}");
      assert.match(r139JsxRootUrlTx, /color: \$\{"#ff00aa"\};/, "R139 f1c: transform preserves color expr after blanked :root url");
      const r139JsxStrUrl = "{`background: url(${\"https://a.com\"}/x//y); :root { --tok: 1px; }`}";
      const r139JsxStrUrlTx = transformStyleJsxCssSpansPreservingJs(r139JsxStrUrl, stripTokenBlocksPreservingLines);
      assert.match(r139JsxStrUrlTx, /url\(\$\{"https:\/\/a\.com"\}\/x\/\/y\)/, "R139 f1c: transform keeps string expr inside url without leaking _");
      assert.doesNotMatch(r139JsxStrUrlTx, /--tok|_/, "R139 f1c: transform strips :root after str-expr url and leaks no _");
      const r139JsxRealCmt = "{`background: url(https://${host}/a/b); // comment #ff00aa\ncolor: ${\"#112233\"};`}";
      assert.deepEqual(
        findStyleJsxSingleLineStringSpans(r139JsxRealCmt).map(([s0, e0]) => r139JsxRealCmt.slice(s0, e0)),
        ["#112233"],
        "R139 f1c neg: real // comment after url(...) still strips to EOL"
      );

      // 1d/1f: extractImportantStyleSurfacePreservingLines (tagged template + chunked css(...))
      for (const [label, src] of [
        ["styled data: //", "const B = styled.div`background: url(data:image/png;base64,${b64}//AA); color: #ff00aa !important;`;"],
        ["css() //cdn/${id}//", "const B = css(`background: url(//cdn.example.com/${id}//v2.png); color: #ff00aa !important;`);"],
        ["css() ${base}//x", "const B = css(`background: url(${base}//x); color: #ff00aa !important;`);"],
        ["css() data: ;base64,${b}//", "const B = css(`background: url(data:image/svg+xml,${a};base64,${b}//AA); color: #ff00aa !important;`);"],
      ]) {
        assert.match(
          extractImportantStyleSurfacePreservingLines(src, false, { filePath: "a.tsx" }),
          /!important/,
          `R139 f1d/f1f (${label}): !important must be preserved`
        );
      }
      for (const [label, src] of [
        ["styled real // after )", "const B = styled.div`background: url(https://${host}/a/b); // comment !important\ncolor: #111;`;"],
        ["css() real // on next line after unclosed url", "const C = css(`background: url(foo\n// comment !important\ncolor: #111;`);"],
      ]) {
        assert.doesNotMatch(
          extractImportantStyleSurfacePreservingLines(src, false, { filePath: "a.tsx" }),
          /!important/,
          `R139 f1d/f1f neg (${label}): real // comment !important must be stripped`
        );
      }

      // 1e: parseInlineIgnores with interpolated url(...) //
      for (const [label, src] of [
        ["styled.div", "const B = styled.div`background: url(//cdn.example.com/${id}//v2.png); /* dsaf-ignore dsaf/important-override -- intentional override */ color: #ff00aa !important;`;"],
        ["css()", "const B = css(`background: url(//cdn.example.com/${id}//v2.png); /* dsaf-ignore dsaf/important-override -- intentional override */ color: #ff00aa !important;`);"],
      ]) {
        const ig = parseInlineIgnores(src, { filePath: "a.tsx" });
        assert.equal(ig.length, 1, `R139 f1e (${label}): expected 1 waiver`);
        assert.equal(ig[0].ruleId, "dsaf/important-override", `R139 f1e (${label}): rule match`);
      }
      assert.deepEqual(
        parseInlineIgnores(
          "const B = styled.div`background: url(https://${id}// dsaf-ignore dsaf/important-override -- spoof comment); color: #ff00aa !important;`;",
          { filePath: "a.tsx" }
        ),
        [],
        "R139 f1e neg: // inside interpolated url(...) must not parse dsaf-ignore"
      );

      // 2: R79 anti-spoof confirmation vs real JS comments in css({ ... }) / style={{ ... }}
      for (const [label, src] of [
        ["css obj", 'const s = css({\n  /* dsaf-ignore dsaf/important-override -- real js comment waiver */\n  color: "#ff00aa !important"\n});\n'],
        ["jsx style obj", 'export const A = () => <div style={{\n  /* dsaf-ignore dsaf/important-override -- real js comment waiver */\n  color: "#ff00aa !important"\n}} />;\n'],
      ]) {
        const applied = applyIgnores([{ ruleId: "dsaf/important-override", line: 3, message: "!important" }], src, "a.tsx");
        assert.equal(applied.active.length, 0, `R139 f2 (${label}): active should be 0`);
        assert.equal(applied.waived.length, 1, `R139 f2 (${label}): waived should be 1`);
      }
      assert.deepEqual(
        parseInlineIgnores('const s = css({ color: "/* dsaf-ignore dsaf/important-override -- spoof */ #ff00aa !important" });\n', { filePath: "a.tsx" }),
        [],
        "R139 f2 neg: R79 spoof string inside css({...}) property value stays rejected"
      );
      assert.deepEqual(
        parseInlineIgnores('export const A = () => <div style={{ color: `/* dsaf-ignore dsaf/important-override -- spoof */ #ff00aa !important` }} />;\n', { filePath: "a.tsx" }),
        [],
        "R139 f2 neg: R79 spoof template inside JSX style={{...}} property value stays rejected"
      );

      // 3: findSvgBlockRanges respects svgRawHtmlCaseSens for PascalCase <Svg> components
      assert.deepEqual(
        findSvgBlockRanges('export const Card = () => <Svg><div style={{ color: "#ff00aa !important" }} /></Svg>;', { filePath: "Card.tsx" }),
        [],
        "R139 f3: TSX PascalCase <Svg> must not be masked as raw <svg>"
      );
      assert.deepEqual(
        findSvgBlockRanges('<template><Svg><div style="color: #ff00aa !important">x</div></Svg></template>', { filePath: "Card.vue" }),
        [],
        "R139 f3: Vue PascalCase <Svg> must not be masked as raw <svg>"
      );
      assert.deepEqual(
        findSvgBlockRanges('<Svg><div style="color: #ff00aa !important">x</div></Svg>', { filePath: "Card.svelte" }),
        [],
        "R139 f3: Svelte PascalCase <Svg> must not be masked as raw <svg>"
      );
      assert.deepEqual(
        findSvgBlockRanges('---\n---\n<Svg><div style="color: #ff00aa !important">x</div></Svg>', { filePath: "Card.astro" }),
        [],
        "R139 f3: Astro PascalCase <Svg> must not be masked as raw <svg>"
      );
      const r139MixedSvg = 'export const Card = () => <svg><Svg>hi</Svg><path /></svg><div style={{ color: "#ff00aa !important" }} />;';
      const r139MixedRanges = findSvgBlockRanges(r139MixedSvg, { filePath: "Card.tsx" });
      assert.equal(r139MixedRanges.length, 1, "R139 f3: nested <Svg> inside lowercase <svg> must yield 1 range");
      assert.equal(
        r139MixedSvg.slice(r139MixedRanges[0].start, r139MixedRanges[0].end),
        "<svg><Svg>hi</Svg><path /></svg>",
        "R139 f3: <Svg>/<\\/Svg> inside <svg> must not distort depth tracking"
      );
      assert.equal(
        findSvgBlockRanges('<SVG><rect fill="#ff00aa" /></SVG>', { filePath: "card.html" }).length,
        1,
        "R139 f3 neg: HTML <SVG> remains case-insensitive"
      );
    }
  });

  section("r146", () => {
    // Round 146: tier normalization parity across formatSarif/formatGithubAnnotations, flag-like --out rejection, and markup-aware isValidJsObjKeyPos
    {
      const r146Findings = [
        { ruleId: "dsaf/semantic-orphan-var", tier: "   ", file: "a.css", line: 1, message: "ws finish" },
        { ruleId: "dsaf/unused-ignore", tier: "unknown", file: "a.css", line: 2, message: "bad tier finish" },
        { ruleId: "custom/rule", tier: "   ", file: "a.css", line: 3, message: "ws custom" },
        { ruleId: "custom/rule2", tier: "bogus", file: "a.css", line: 4, message: "bad custom" },
        { ruleId: "custom/floor", tier: "  FLOOR  ", file: "a.css", line: 5, message: "trimmed floor" },
      ];
      const igTiers = applyIgnores(r146Findings, "", "a.css").active.map((x) => x.tier);
      assert.deepEqual(igTiers, ["finish", "finish", "reflex", "reflex", "floor"]);
      const sarifOut = formatSarif(r146Findings);
      assert.deepEqual(
        sarifOut.runs[0].results.map((r) => r.properties.tier),
        igTiers,
        "R146 formatSarif results tier must match applyIgnores"
      );
      assert.deepEqual(
        sarifOut.runs[0].tool.driver.rules.map((r) => [r.id, r.properties.tier]),
        [
          ["dsaf/semantic-orphan-var", "finish"],
          ["dsaf/unused-ignore", "finish"],
          ["custom/rule", "reflex"],
          ["custom/rule2", "reflex"],
          ["custom/floor", "floor"],
        ]
      );
      const ghLines = formatGithubAnnotations(r146Findings).split("\n");
      assert.match(ghLines[0], /::\[FINISH\] ws finish$/);
      assert.match(ghLines[1], /::\[FINISH\] bad tier finish$/);
      assert.match(ghLines[2], /::\[REFLEX\] ws custom$/);
      assert.match(ghLines[3], /::\[REFLEX\] bad custom$/);
      assert.match(ghLines[4], /::error .*::\[FLOOR\] trimmed floor$/);

      assert.throws(() => assertWritableOutputFile("-h", "--out"), /CLI flag/i);
      assert.throws(() => assertWritableOutputFile("--json", "--out"), /CLI flag/i);

      const vueStyle = '<template><div :style="{ color: \'red\', \'--x\': \'#222\' }" /></template>';
      assert.equal(isValidJsObjKeyPos(vueStyle, vueStyle.indexOf("'--x'"), { isMarkupSfc: true, braceExprs: false }), true);
      const tsxProse = '<><p>Users\' guide</p><div style={{ color: "red", "--x": "#222" }} /></>';
      assert.equal(isValidJsObjKeyPos(tsxProse, tsxProse.indexOf('"--x"'), { isJsx: true, braceExprs: true }), true);
      const tsxFake = '<p>Users\' guide, "--fake": "#222"</p>';
      assert.equal(isValidJsObjKeyPos(tsxFake, tsxFake.indexOf('"--fake"'), { isJsx: true, braceExprs: true }), false);
    }
  });

  section("r149", () => {
    // Round 149: unclosed /* inside <style> clamped at </style> in findStyleCloseRaw & scanCommentsPreservingLines
    {
      const unclosedHtml = "<style>\n.bad { color: #ff00aa !important; }\n/* unclosed\n</style>\n<div style=\"color: #123456\">ok</div>\n";
      const bodyStart = unclosedHtml.indexOf(">") + 1;
      const closeRes = findStyleCloseRaw(unclosedHtml, bodyStart, false, false);
      assert.ok(closeRes, "R149 findStyleCloseRaw must find </style> when /* inside <style> is unclosed");
      assert.equal(unclosedHtml.slice(closeRes.closeStart, closeRes.closeEnd), "</style>");
      const stripped = stripCommentsPreservingLines(unclosedHtml, { filePath: "r149.html", isMarkupSfc: true, braceExprs: false });
      assert.match(stripped, /<\/style>/);
      assert.match(stripped, /<div style="color: #123456">ok<\/div>/);
      assert.doesNotMatch(stripped, /unclosed/);
      const blks1 = extractRealStyleBlocks(unclosedHtml, null, { filePath: "r149.html", isMarkupSfc: true, braceExprs: false });
      assert.equal(blks1.length, 1);
      const impSurf = extractImportantStyleSurfacePreservingLines(unclosedHtml, false, { filePath: "r149.html", isMarkupSfc: true, braceExprs: false });
      assert.match(impSurf, /!important/);
      assert.match(impSurf, /#123456/);

      const twoStyles = "<style>\n.bad { color: #ff00aa !important; }\n/* unclosed\n</style>\n<style>/* closed */ .ok { color: var(--fg); }</style>\n";
      const blks2 = extractRealStyleBlocks(twoStyles, null, { filePath: "r149-two.html", isMarkupSfc: true, braceExprs: false });
      assert.equal(blks2.length, 2, "R149 two <style> blocks with unclosed /* in first must return 2 blocks");

      const closedHint = "<style>\n/* </style> */\n.card { color: #ff00aa !important; }\n</style>\n";
      const blksClosed = extractRealStyleBlocks(closedHint, null, { filePath: "r149-closed.html", isMarkupSfc: true, braceExprs: false });
      assert.equal(blksClosed.length, 1);
      assert.match(blksClosed[0].text, /\.card/, "R149 closed /* </style> */ must still include full block content");
    }
  });

  section("r153", () => {
    // Round 153: unspaced #hex inside isTokenizedColorFn
    {
      assert.equal(isTokenizedColorFn("color-mix(in srgb, var(--a), 50%#ff0000)"), false);
      assert.equal(isTokenizedColorFn("light-dark(var(--a), var(--b)#ff0000)"), false);
      assert.equal(isTokenizedColorFn("light-dark(var(--a)#ff0000, var(--b))"), false);
      assert.equal(isTokenizedColorFn("color-mix(in srgb, var(--a), 50% var(--b))"), true);
    }
  });

  section("r156", () => {
    // Round 156: JS hex/unicode escapes in CSS-in-JS helpers + applyIgnores numeric string line coercion
    {
      const escSample = 'color: \\u0023ff00aa; width: 100\\x76w; margin: 0 \\u0021important; content: \\u0022#112233\\u0022;';
      const normRes = normalizeJsCssQuoteEscapesWithMap(escSample);
      assert.equal(normRes.text.length, escSample.length, "R156 normalizeJsCssQuoteEscapesWithMap must preserve UTF-16 length");
      assert.match(normRes.text, /#ff00aa/);
      assert.match(normRes.text, /100vw/);
      assert.match(normRes.text, /!important/);
      assert.ok(normRes.rawStarts && normRes.rawEnds, "R156 hex/unicode decoding must record rawOffsets map");

      const tplInterpSample = 'color: \\u0023ff00aa${suffix}; @apply bg\\u002d\\u005b#ff00aa\\u005d;';
      const tplNorm = normalizeJsCssQuoteEscapesWithMap(tplInterpSample);
      assert.equal(tplNorm.text.indexOf("${suffix}"), tplInterpSample.indexOf("${suffix}"), "R156 ${...} offset must stay invariant");
      assert.match(tplNorm.text, /@apply bg-\[#ff00aa\]\s*;/);

      const evenBs = 'color: "\\\\u0023ff00aa"; odd: \\\\\\u0023;';
      const evenNorm = normalizeJsCssQuoteEscapesPreservingOffsets(evenBs);
      assert.doesNotMatch(evenNorm, /odd: .*#;/, "R156 even/escaped backslash before u0023 must not decode");

      const jsxBlk = cleanStyleBlockTextPreservingLines('{\`a:focus { outline: 2px \\u0073olid currentColor; }\n.b { color: \\u0023ff00aa; margin: 0 \\u0021important; }\`}', true, true);
      assert.equal(jsxBlk.split("\n").length, 2);
      assert.match(jsxBlk, /2px solid/);
      assert.match(jsxBlk, /#ff00aa/);
      assert.match(jsxBlk, /!important/);

      const impStyled = extractImportantStyleSurfacePreservingLines(
        'const Box = styled.div\`color: \\u0023ff00aa; margin: 0 \\u0021important; content: \\u0022#112233\\u0022;\`;\n',
        false,
        { filePath: "r156.tsx", isMarkupSfc: false, braceExprs: true }
      );
      assert.match(impStyled, /#ff00aa/);
      assert.match(impStyled, /!important/);
      assert.doesNotMatch(impStyled, /#112233/, "R156 decoded quote inside styled template must mask quoted string");

      const strLineRes = applyIgnores(
        [{ ruleId: "dsaf/hardcoded-color", file: "a.css", line: "2", message: "hex" }],
        "/* dsaf-ignore dsaf/hardcoded-color -- chart preview swatch */\n.a { color: #ff00aa; }\n",
        "a.css"
      );
      assert.equal(strLineRes.active.length, 0, "R156 applyIgnores must coerce string line '2' for standalone line-1 ignore");
      assert.equal(strLineRes.waived.length, 1);
    }
  });

  section("r159", () => {
    // Round 159: Windows file-drive URIs must preserve drive path & file URI on POSIX hosts
    {
      const winFileUri = "file:" + "///C:/repo/my%20file.css";
      const winFindings = [
        {
          ruleId: "dsaf/no-outline-none-naked",
          tier: "floor",
          file: winFileUri,
          line: 4,
          message: "Naked outline none",
        },
      ];
      const sarifWin = formatSarif(winFindings, { repoRoot: "/tmp/posix-ws" });
      assert.equal(sarifWin.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, winFileUri);
      const annWin = formatGithubAnnotations(winFindings, { repoRoot: "/tmp/posix-ws" });
      assert.equal(annWin, "::error file=C%3A/repo/my file.css,line=4,title=dsaf/no-outline-none-naked::[FLOOR] Naked outline none");
    }
  });

  section("r160", () => {
    // Round 160: isolated <style jsx> scope, ${...} escape masking, transformStyleJsxCssSpansPreservingJs rawStarts/rawEnds, JS-escaped inline ignore, UNC file URI
    {
      const jsxBlks = extractRealStyleBlocks(
        '<style jsx>{`.a{color:#fff}`}</style><style jsx global>{`.b{color:#000}`}</style><style data-jsx>{`.c{color:#111}`}</style><style jsx={false}>{`.d{color:#222}`}</style>',
        null,
        { filePath: "Comp.tsx", isMarkupSfc: false }
      );
      assert.equal(jsxBlks.map((b) => b.isBlockIsolatedScope).join(","), "true,false,false,false", "R160 isBlockIsolatedScope flags");

      const tplEscQuote = cleanStyleBlockTextPreservingLines('{`.a { --x: ${flag ? "\\u0022" : "a"}; color: #ff00aa; }`}', true, true);
      assert.match(tplEscQuote, /#ff00aa/, "R160 ${\"\\u0022\"} must not poison CSS string masking");

      const txPreserved = transformStyleJsxCssSpansPreservingJs('{`.a { --raw: \\u0023111111; } .b { transition: \\u0061ll; }`}', (css) =>
        css.replace(/transition:\s*all\b/, "transition: color")
      );
      assert.match(txPreserved, /\\u0023111111/, "R160 untouched \\u0023 in template must stay intact");
      assert.match(txPreserved, /transition:\s*color\s*;/, "R160 mutated declaration must write cleanly via rawStarts/rawEnds");
      assert.doesNotMatch(txPreserved, /color\s+ll/, "R160 deferred spaces must not corrupt edited token");

      const igJsStrRes = applyIgnores(
        [{ ruleId: "dsaf/hardcoded-color", file: "Ign.tsx", line: 1, message: "hex" }],
        "<style jsx>{'\\u002f* dsaf-ignore dsaf/hardcoded-color -- brand preview swatch *\\u002f .a { color: #ff00aa; }'}</style>\n",
        "Ign.tsx"
      );
      assert.equal(igJsStrRes.active.length, 0, "R160 JS-escaped inline ignore comment inside <style jsx>{'...'} must waive");
      assert.equal(igJsStrRes.waived.length, 1);

      const uncUri = "file:" + "//server/share/my%20file.css";
      const uncFindings = [
        {
          ruleId: "dsaf/no-outline-none-naked",
          tier: "floor",
          file: uncUri,
          line: 9,
          message: "Naked outline none",
        },
      ];
      const sarifUnc = formatSarif(uncFindings, { repoRoot: "/tmp/posix-ws" });
      assert.equal(sarifUnc.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, uncUri);
      const annUnc = formatGithubAnnotations(uncFindings, { repoRoot: "/tmp/posix-ws" });
      assert.equal(annUnc, "::error file=//server/share/my file.css,line=9,title=dsaf/no-outline-none-naked::[FLOOR] Naked outline none");
    }
  });

  section("wave-1", () => {
    // Wave 1 RULE_CATALOG parity & tier enforcement checks
    {
      assert.equal(CI_REPORT_VERSION, DSAF_VERSION);
      // Rule metadata (rule-metadata.mjs): every catalog rule is classified; wcag-failure rules map to an A/AA criterion.
      for (const id of Object.keys(RULE_METADATA)) {
        assert.ok(Object.prototype.hasOwnProperty.call(RULE_CATALOG, id), `RULE_METADATA key ${id} is not in RULE_CATALOG`);
      }
      for (const [id, r] of Object.entries(RULE_CATALOG)) {
        assert.ok(Object.prototype.hasOwnProperty.call(RULE_METADATA, id), `Missing RULE_METADATA entry for ${id}`);
        assert.ok(RULE_BASES.includes(r.basis), `Invalid basis for ${id}`);
        assert.ok(RULE_MATURITIES.includes(r.maturity), `Invalid maturity for ${id}`);
        assert.ok(typeof r.rationale === "string" && r.rationale.trim().length > 0, `Missing rationale for ${id}`);
        assert.equal(typeof r.fixable, "boolean", `fixable must be boolean for ${id}`);
        assert.match(r.since, /^\d+\.\d+\.\d+$/, `Invalid since for ${id}`);
        assert.ok(/^https:\/\/\S+#[a-z0-9-]+$/.test(r.helpUri), `Invalid helpUri for ${id}`);
        assert.ok(Array.isArray(r.standards), `standards must be an array for ${id}`);
        for (const s of r.standards) {
          assert.ok(s.spec && /^\d\.\d\.\d{1,2}$/.test(s.sc) && ["A", "AA", "AAA"].includes(s.level), `Malformed standards entry for ${id}`);
        }
        const hasAOrAa = r.standards.some((s) => s.level === "A" || s.level === "AA");
        // Only wcag-failure rules may cite an A/AA criterion, so a gate profile can be derived from either field.
        assert.equal(hasAOrAa, r.basis === "wcag-failure", `basis/standards mismatch for ${id}`);
      }
      const v10Expected = [
        ["dsaf/design-md-contrast-fail", "floor", "error"],
        ["dsaf/token-syntax-contrast", "floor", "error"],
        ["dsaf/no-hover-on-disabled", "floor", "error"],
        ["dsaf/token-skeleton-contrast", "reflex", "warning"],
        ["dsaf/no-unguarded-ime-keydown", "reflex", "warning"],
        ["dsaf/disabled-cursor", "reflex", "warning"],
        ["dsaf/no-physical-properties", "reflex", "warning"],
        ["dsaf/focus-outline-keyboard-only", "reflex", "warning"],
        ["dsaf/no-classname-clobber", "reflex", "warning"],
        ["dsaf/no-dark-variant-override", "reflex", "warning"],
        ["dsaf/no-spectral-tailwind-color", "reflex", "warning"],
        ["dsaf/token-role-mismatch", "reflex", "warning"],
        ["dsaf/no-useless-hover", "reflex", "warning"],
        ["dsaf/no-component-color-override", "reflex", "warning"],
        ["dsaf/design-md-incomplete", "finish", "note"],
        ["dsaf/css-proliferation", "finish", "note"],
      ];
      for (const [id, tier, level] of v10Expected) {
        assert.ok(Object.prototype.hasOwnProperty.call(RULE_CATALOG, id), `Missing Wave 1 rule ${id}`);
        assert.equal(RULE_CATALOG[id].tier, tier, `Tier mismatch for ${id}`);
        assert.equal(RULE_CATALOG[id].defaultLevel, level, `Level mismatch for ${id}`);
      }
      const v10Findings = v10Expected.map(([id], idx) => ({ file: "src/Button.tsx", line: idx + 1, ruleId: id }));
      const v10IgnoreCss = [
        "/* dsaf-ignore dsaf/no-hover-on-disabled -- trying to waive floor rule */",
        ".a {} /* dsaf-ignore dsaf/disabled-cursor -- legacy vendor button requires pointer */",
      ].join("\n");
      const v10Applied = applyIgnores(
        [
          { file: "src/btn.css", line: 2, ruleId: "dsaf/no-hover-on-disabled" },
          { file: "src/btn.css", line: 2, ruleId: "dsaf/disabled-cursor" },
        ],
        v10IgnoreCss,
        "src/btn.css"
      );
      assert.ok(v10Applied.active.some((x) => x.ruleId === "dsaf/no-hover-on-disabled"), "Wave 1 floor rule must remain active");
      assert.ok(v10Applied.active.some((x) => x.ruleId === "dsaf/floor-waiver-rejected"), "Wave 1 floor waiver must be rejected");
      assert.ok(v10Applied.waived.some((x) => x.ruleId === "dsaf/disabled-cursor"), "Wave 1 reflex rule must be waivable with concrete reason");
      const v10Sarif = formatSarif(v10Findings);
      assert.equal(v10Sarif.runs[0].tool.driver.version, CI_REPORT_VERSION);
      assert.equal(v10Sarif.runs[0].results.find((r) => r.ruleId === "dsaf/design-md-incomplete")?.level, "note");
      assert.equal(v10Sarif.runs[0].results.find((r) => r.ruleId === "dsaf/token-syntax-contrast")?.level, "error");
    }
  });

  section("wave-2", () => {
    // Wave 2 RULE_CATALOG parity & tier enforcement checks
    {
      const v11Expected = [
        ["dsaf/runtime-disabled-hover", "floor", "error"],
        ["dsaf/runtime-modal-stack", "floor", "error"],
        ["dsaf/runtime-forced-colors", "floor", "error"],
        ["dsaf/runtime-focus-obscured", "floor", "error"],
        ["dsaf/runtime-label-in-name", "floor", "error"],
        ["dsaf/runtime-pointer-cancellation", "floor", "error"],
        ["dsaf/runtime-wai-aria-fail", "floor", "error"],
        ["dsaf/runtime-broken-image", "floor", "error"],
        ["dsaf/runtime-script-error", "floor", "error"],
        ["dsaf/brand-drift-fail", "floor", "error"],
        ["dsaf/runtime-disabled-cursor", "reflex", "warning"],
        ["dsaf/craft-gray-on-color", "reflex", "warning"],
        ["dsaf/craft-concentric-radius", "reflex", "warning"],
        ["dsaf/craft-control-rhythm", "reflex", "warning"],
        ["dsaf/craft-cramped-padding", "reflex", "warning"],
        ["dsaf/craft-tight-leading", "reflex", "warning"],
        ["dsaf/craft-line-length", "reflex", "warning"],
        ["dsaf/craft-heading-skip", "reflex", "warning"],
        ["dsaf/craft-tiny-text", "reflex", "warning"],
        ["dsaf/craft-text-occlusion", "reflex", "warning"],
        ["dsaf/craft-clipped-overflow", "reflex", "warning"],
        ["dsaf/multipage-inconsistency", "reflex", "warning"],
        ["dsaf/craft-heading-orphan", "finish", "note"],
        ["dsaf/craft-justified-text", "finish", "note"],
        ["dsaf/craft-all-caps-body", "finish", "note"],
        ["dsaf/craft-edge-flush", "finish", "note"],
        ["dsaf/slop-ai-tell", "finish", "note"],
      ];
      for (const [id, tier, level] of v11Expected) {
        assert.ok(Object.prototype.hasOwnProperty.call(RULE_CATALOG, id), `Missing Wave 2 rule ${id}`);
        assert.equal(RULE_CATALOG[id].tier, tier, `Tier mismatch for ${id}`);
        assert.equal(RULE_CATALOG[id].defaultLevel, level, `Level mismatch for ${id}`);
      }
      const v11IgnoreCss = [
        "/* dsaf-ignore dsaf/brand-drift-fail -- attempting to suppress floor brand drift */",
        ".badge {} /* dsaf-ignore dsaf/craft-gray-on-color -- third-party chart embed palette */",
      ].join("\n");
      const v11Applied = applyIgnores(
        [
          { file: "src/app.css", line: 2, ruleId: "dsaf/brand-drift-fail" },
          { file: "src/app.css", line: 2, ruleId: "dsaf/craft-gray-on-color" },
        ],
        v11IgnoreCss,
        "src/app.css"
      );
      assert.ok(v11Applied.active.some((x) => x.ruleId === "dsaf/brand-drift-fail"), "Wave 2 floor rule must remain active");
      assert.ok(v11Applied.active.some((x) => x.ruleId === "dsaf/floor-waiver-rejected"), "Wave 2 floor waiver must be rejected");
      assert.ok(v11Applied.waived.some((x) => x.ruleId === "dsaf/craft-gray-on-color"), "Wave 2 reflex craft rule must be waivable");
      const v11Sarif = formatSarif(v11Expected.map(([id], idx) => ({ file: "src/Page.tsx", line: idx + 1, ruleId: id })));
      assert.equal(v11Sarif.runs[0].tool.driver.version, CI_REPORT_VERSION);
      assert.equal(v11Sarif.runs[0].results.find((r) => r.ruleId === "dsaf/slop-ai-tell")?.level, "note");
      assert.equal(v11Sarif.runs[0].results.find((r) => r.ruleId === "dsaf/runtime-disabled-hover")?.level, "error");
      assert.equal(v11Sarif.runs[0].results.find((r) => r.ruleId === "dsaf/multipage-inconsistency")?.level, "warning");
    }
  });

  section("wave-3", () => {
    // Wave 3 RULE_CATALOG parity & tier enforcement checks
    {
      const v12Expected = [
        ["dsaf/adoption-low", "finish", "note"],
        ["dsaf/story-coverage-gap", "finish", "note"],
        ["dsaf/deprecated-prop-used", "reflex", "warning"],
        ["dsaf/waiver-receipt-drift", "reflex", "warning"],
        ["dsaf/new-drift-finding", "reflex", "warning"],
      ];
      for (const [id, tier, level] of v12Expected) {
        assert.ok(Object.prototype.hasOwnProperty.call(RULE_CATALOG, id), `Missing Wave 3 rule ${id}`);
        assert.equal(RULE_CATALOG[id].tier, tier, `Tier mismatch for ${id}`);
        assert.equal(RULE_CATALOG[id].defaultLevel, level, `Level mismatch for ${id}`);
      }
      const v12IgnoreTsx = [
        "{/* dsaf-ignore dsaf/deprecated-prop-used -- legacy checkout variant kept until Q3 migration */}",
        "<Button kind=\"primary\" />",
      ].join("\n");
      const v12Applied = applyIgnores(
        [{ file: "src/Checkout.tsx", line: 2, ruleId: "dsaf/deprecated-prop-used" }],
        v12IgnoreTsx,
        "src/Checkout.tsx"
      );
      assert.equal(v12Applied.active.length, 0, "Wave 3 reflex rule should be waivable with concrete reason");
      assert.equal(v12Applied.waived.length, 1);

      const v12Sarif = formatSarif(v12Expected.map(([id], idx) => ({ file: "src/Card.tsx", line: idx + 1, ruleId: id })));
      assert.equal(v12Sarif.runs[0].tool.driver.version, CI_REPORT_VERSION);
      assert.equal(v12Sarif.runs[0].results.find((r) => r.ruleId === "dsaf/adoption-low")?.level, "note");
      assert.equal(v12Sarif.runs[0].results.find((r) => r.ruleId === "dsaf/story-coverage-gap")?.level, "note");
      assert.equal(v12Sarif.runs[0].results.find((r) => r.ruleId === "dsaf/deprecated-prop-used")?.level, "warning");
      assert.equal(v12Sarif.runs[0].results.find((r) => r.ruleId === "dsaf/waiver-receipt-drift")?.level, "warning");
      assert.equal(v12Sarif.runs[0].results.find((r) => r.ruleId === "dsaf/new-drift-finding")?.level, "warning");
    }
  });

  section("wave-4", () => {
    // v0.17.0 Wave 4: formatDenseOutput lossless compression checks
    {
      const densePayload = {
        schema: "dsaf-audit/1",
        engine_version: CI_REPORT_VERSION,
        target: "/tmp/demo-app",
        passed: false,
        ciGate: { floor: 1, reflex: 1, finish: 1, waived: 0, unusedIgnores: 0 },
        recon: {
          recommendedMode: "C",
          topologyLabel: "Conformance (Mode C)",
          surfaceMode: "operate",
          estimatedMaturity: "developing",
          frameworks: ["react"],
          designSystemPackages: ["@acme/ui"],
        },
        tokens: {
          filesScanned: { uiAndStyle: 4, tokenJson: 1 },
          dtcgTokenCount: 24,
          drift: {
            tokenCompliancePct: 82,
            colorTokenRefs: 14,
            hardcodedColorHits: 3,
            importantOverrides: 0,
            offGridSpacingHits: 1,
            orphanCssVariableCount: 2,
          },
        },
        ciFindings: [
          {
            ruleId: "dsaf/no-100vw",
            tier: "floor",
            file: "src/Layout.css",
            line: 12,
            measured: "100vw",
            expected: "100%",
            fix: "Replace width: 100vw with width: 100% and overflow-x: clip",
            personaIds: ["P01", "P04"],
            message: "Horizontal overflow risk from 100vw",
          },
          {
            ruleId: "dsaf/hardcoded-color",
            tier: "reflex",
            file: "src/Button.css",
            line: 27,
            measured: "#ff00aa",
            expected: "var(--color-accent)",
            personaIds: ["P02"],
            message: "Hardcoded hex color outside tokens",
          },
          {
            ruleId: "dsaf/adoption-low",
            tier: "finish",
            file: "src/Page.tsx",
            line: 5,
            measured: "35%",
            expected: ">= 50%",
            help: "Replace native controls with DS primitives",
            personaIds: ["P03"],
            message: "Low DS component adoption",
          },
        ],
      };
      const prettyJson = JSON.stringify(densePayload, null, 2);
      const denseOut = formatDenseOutput(densePayload);
      assert.ok(
        denseOut.length <= prettyJson.length * 0.5,
        `Dense output (${denseOut.length}B) must cut size >= 50% vs pretty JSON (${prettyJson.length}B)`
      );
      assert.match(denseOut, /\bFAIL\b/);
      assert.match(denseOut, /floor=1\|reflex=1\|finish=1\|waived=0\|unused=0/);
      for (const f of densePayload.ciFindings) {
        assert.ok(denseOut.includes(f.ruleId), `Missing ruleId ${f.ruleId}`);
        assert.ok(denseOut.includes(f.tier), `Missing tier ${f.tier}`);
        assert.ok(denseOut.includes(`${f.file}:${f.line}`), `Missing ${f.file}:${f.line}`);
        assert.ok(denseOut.includes(String(f.measured)), `Missing measured ${f.measured}`);
        assert.ok(denseOut.includes(String(f.expected)), `Missing expected ${f.expected}`);
        for (const pid of f.personaIds) {
          assert.ok(denseOut.includes(pid), `Missing personaId ${pid}`);
        }
      }
      assert.ok(denseOut.includes(densePayload.ciFindings[0].fix), "Missing explicit fix");
      assert.ok(denseOut.includes(densePayload.ciFindings[2].help), "Missing explicit help");
      const denseWithCatHelp = formatDenseOutput(densePayload, { includeCatalogHelp: true });
      assert.ok(denseWithCatHelp.includes(RULE_CATALOG["dsaf/hardcoded-color"].help), "Missing opt-in catalog fallback help");
    }
  });

  section("wave-5", () => {
    // Wave 5: RULE_CATALOG additions & CI Honesty Verdict
    {
      const w5Expected = [
        ["dsaf/design-md-broken-ref", "floor", "error"],
        ["dsaf/design-md-orphan-token", "finish", "note"],
        ["dsaf/design-md-token-like-ignored", "reflex", "warning"],
        ["dsaf/design-md-section-order", "finish", "note"],
        ["dsaf/token-cvd-indistinct", "reflex", "warning"],
        ["dsaf/token-grade-contrast", "finish", "note"],
        ["dsaf/ci-soft-skip", "reflex", "warning"],
        ["dsaf/provenance-stale", "reflex", "warning"],
        ["dsaf/manifest-coverage-gap", "finish", "note"],
      ];
      for (const [id, tier, level] of w5Expected) {
        assert.ok(Object.prototype.hasOwnProperty.call(RULE_CATALOG, id), `Missing Wave 5 rule ${id}`);
        assert.equal(RULE_CATALOG[id].tier, tier);
        assert.equal(RULE_CATALOG[id].defaultLevel, level);
      }
      // A5 --fail-on: one gate rule; A7: cap, startColumn, %SRCROOT%; A5: JSON error envelope.
      assert.equal(computeCiVerdict({ reflexCount: 1 }).exitCode, 0);
      assert.equal(computeCiVerdict({ reflexCount: 1, failOn: "reflex" }).exitCode, 1);
      assert.equal(computeCiVerdict({ finishCount: 1, failOn: "reflex" }).exitCode, 0);
      assert.equal(computeCiVerdict({ finishCount: 1, failOn: "finish" }).exitCode, 1);
      assert.equal(computeCiVerdict({ floorCount: 2, failOn: "none" }).exitCode, 0);
      assert.equal(computeCiVerdict({ floorCount: 2, failOn: "none", gateFailures: ["fail-on-new"] }).exitCode, 1);
      assert.throws(() => assertFailOn("all"), /Invalid --fail-on/);
      assert.deepEqual(cliErrorEnvelope("ERROR: Target not found: x", 2), { schema: "dsaf-error/1", error: { code: "usage_or_input_error", message: "Target not found: x", exitCode: 2 } });
      assert.equal(cliErrorEnvelope("boom", 3).error.code, "internal_error");
      {
        const capRoot = mkdtempSync(join(tmpdir(), "dsaf-sarif-cap-"));
        try {
          mkdirSync(join(capRoot, ".git"));
          const pkgDir = join(capRoot, "packages", "web");
          const capFindings = [
            { ruleId: "custom/a", tier: "reflex", severity: "warning", file: "src/a.css", line: 1, message: "a" },
            { ruleId: "custom/b", tier: "reflex", severity: "warning", file: "src/a.css", line: 2, message: "b" },
            { ruleId: "custom/c", tier: "floor", severity: "error", file: join(pkgDir, "src", "b c.css"), line: 3, column: 7, message: "c" },
          ];
          const capRun = formatSarif(capFindings, { repoRoot: pkgDir, maxResults: 2 }).runs[0];
      assert.equal(formatSarif(null, null).runs[0].results.length, 0, "formatSarif(null) must return empty SARIF cleanly");
          assert.deepEqual(capRun.results.map((r) => r.ruleId), ["custom/c", "custom/a"], "cap keeps the most severe results");
          assert.match(capRun.invocations[0].toolExecutionNotifications[0].message.text, /^1 of 3 results were dropped/);
          assert.deepEqual(capRun.results[0].locations[0].physicalLocation.artifactLocation, { uri: "packages/web/src/b%20c.css", uriBaseId: "%SRCROOT%" });
          assert.equal(capRun.results[1].locations[0].physicalLocation.artifactLocation.uri, "packages/web/src/a.css");
          assert.deepEqual(capRun.results[0].locations[0].physicalLocation.region, { startLine: 3, startColumn: 7 });
          assert.deepEqual(capRun.results[1].locations[0].physicalLocation.region, { startLine: 1 }, "no column is invented");
          assert.match(formatGithubAnnotations(capFindings.slice(1)), /^::warning file=src\/a\.css,line=2,title=custom\/b::.*\n::error file=[^,]+,line=3,col=7,title=custom\/c::/, "annotations carry col= only when the finding has a column");
          assert.ok(capRun.originalUriBaseIds["%SRCROOT%"]);
          const fullRun = formatSarif(capFindings, { repoRoot: pkgDir }).runs[0];
          assert.equal(fullRun.results.length, 3);
          assert.equal(fullRun.invocations, undefined);
          assert.equal(portableTargetPath(pkgDir), "packages/web");
          assert.equal(portableTargetPath(capRoot), ".");
        } finally {
          rmSync(capRoot, { recursive: true, force: true });
        }
      }
      const okV = computeCiVerdict({ floorCount: 0, reflexCount: 1 });
      assert.equal(okV.status, "success");
      assert.equal(okV.exitCode, 0);
      const gateV = computeCiVerdict({ floorCount: 0, gateFailures: [false, "fail-on-new"] });
      assert.equal(gateV.status, "hard_fail");
      assert.equal(gateV.exitCode, 1);
      {
        const pf = [
          { ruleId: "dsaf/a11y-image-alt", tier: "floor", severity: "error" },
          { ruleId: "dsaf/no-transition-all", tier: "floor", severity: "error" },
          { ruleId: "dsaf/floor-waiver-rejected", tier: "floor", severity: "error" },
          { ruleId: "dsaf/runtime-target-size", tier: "floor", severity: "error" },
          { ruleId: "axe/region", tier: "reflex", severity: "warning", engine: "axe", tags: ["best-practice"] },
          { ruleId: "vendor/unknown", tier: "floor", severity: "error" },
        ];
        const tiers = (p) => applyGateProfile(pf, p).map((f) => f.tier[0]).join("");
        assert.equal(tiers("strict"), "ffffff");
        assert.equal(tiers("wcag22-aa"), "frffrf");
        assert.equal(tiers("wcag21-aa"), "frfrrf", "2.5.8 target size is new in WCAG 2.2");
        assert.equal(tiers("design-system"), "ffffrf");
        assert.equal(applyGateProfile(pf, "wcag22-aa")[1].demotedBy, "profile:wcag22-aa");
        assert.throws(() => assertGateProfile("nope"));
        assert.deepEqual(parseRuleSet("2026.12"), [2026, 12]);
        assert.deepEqual(parseRuleSet("2026.12.1"), [2026, 12, 1]);
        assert.deepEqual(parseRuleSet([2026, 11]), [2026, 11]);
        assert.throws(() => parseRuleSet("latest"));
        assert.throws(() => parseRuleSet("2026"));
        assert.throws(() => parseRuleSet([2026]));
        // Every rule is "since 2026.12.1" (the first release): a pin before it demotes every catalogued rule, a pin on it none.
        const pinTiers = (pin) => applyGateProfile(pf, "strict", { ruleSet: parseRuleSet(pin) }).map((f) => f.tier);
        assert.deepEqual(pinTiers("2026.11"), ["finish", "finish", "finish", "finish", "floor", "floor"], "a pin before the first release demotes every catalogued rule; axe and unknown ids are untouched");
        assert.equal(applyGateProfile(pf, "strict", { ruleSet: parseRuleSet("2026.11") })[0].demotedBy, "rule-set:2026.11");
        assert.deepEqual(pinTiers("2025.12.9"), pinTiers("2026.11"), "the year is compared before the month");
        // Vendored and generated files: a marker in a comment of the file's first 10 lines moves its findings to Finish.
        {
          const mk = (text, file) => detectVendoredMarker(text, file);
          assert.deepEqual(mk("// Code generated by protoc-gen-ts. DO NOT EDIT.\nexport {};\n", "a.ts"), { marker: "code-generated", line: 1 });
          assert.deepEqual(mk("/**\n * @generated SignedSource<<x>>\n */\nexport {};\n", "a.js"), { marker: "@generated", line: 2 });
          assert.deepEqual(mk("<!-- DO NOT EDIT: synced from upstream -->\n<p>x</p>\n", "a.html"), { marker: "do-not-edit", line: 1 });
          assert.deepEqual(mk("\uFEFF// Auto-generated by scripts/build-icons.ts\nexport { StarIcon } from 'x';\n", "StarIcon.ts"), { marker: "auto-generated", line: 1 });
          assert.deepEqual(mk("/* This file is automatically generated. */\n.a { color: red; }\n", "a.css"), { marker: "auto-generated", line: 1 });
          assert.deepEqual(mk("<script lang=\"ts\">\n  // @generated by tool\n</script>\n", "A.svelte"), { marker: "@generated", line: 2 });
          assert.deepEqual(mk("{/* This file was generated by the docs build */}\n# Title\n", "page.mdx"), { marker: "auto-generated", line: 1 });
          assert.deepEqual(mk("# do not edit by hand\nkey: 1\n", "a.yml"), { marker: "do-not-edit", line: 1 });
          assert.deepEqual(mk("// SPDX-License-Identifier: MIT\n\n/*\n  autogenerated from tokens.json\n*/\n", "t.scss"), { marker: "auto-generated", line: 4 });
          // Never in a string literal, in prose, below the window, or in what only looks like a comment in that language.
          assert.equal(mk('const s = "DO NOT EDIT";\nconst u = "// @generated";\nconst t = `/* auto-generated */`;\n', "a.ts"), null);
          assert.equal(mk("# API\n\nThis API reference is automatically generated from the route file.\n", "page.mdx"), null);
          assert.equal(mk("# DO NOT EDIT\nprose\n", "README.md"), null, "a Markdown heading is not a comment");
          assert.equal(mk(".a::before { content: \"DO NOT EDIT\"; }\n", "a.css"), null);
          assert.equal(mk("// TODO: drop the auto-generated ids\nexport {};\n", "a.ts"), null, "auto-generated counts only at the start of a comment or as 'this file is ... generated'");
          assert.equal(mk("<p>Do not edit this form after submitting.</p>\n", "a.html"), null);
          // A marker is a statement about the file: it starts a comment line or a sentence and ends there. Prose that
          // only contains the words is not one.
          assert.equal(mk("/**\n * Auto-generated ids are used when no id prop is passed.\n */\nexport {};\n", "a.tsx"), null);
          assert.equal(mk("// Card: please do not edit the shadow values without checking with design.\nexport {};\n", "a.tsx"), null);
          assert.equal(mk("// Legacy layout, please do not edit.\nexport {};\n", "a.tsx"), null, "not the start of a sentence");
          assert.equal(mk("// NOTE: the types in ./api are @generated by openapi-ts.\nexport {};\n", "a.ts"), null);
          assert.equal(mk("// TODO: do not edit until design signs off\nexport {};\n", "a.ts"), null);
          assert.equal(mk("/* The code generated below must stay sorted; do not edit the order by hand. */\n", "a.css"), null);
          assert.deepEqual(mk("// AUTO-GENERATED FILE - DO NOT EDIT\nexport {};\n", "a.ts"), { marker: "do-not-edit", line: 1 });
          assert.deepEqual(mk("/* Generated from tokens.json. Do not edit this file directly, run the build. */\n", "a.css"), { marker: "do-not-edit", line: 1 });
          assert.deepEqual(mk("# WARNING: DO NOT EDIT!\nkey: 1\n", "a.yml"), { marker: "do-not-edit", line: 1 });
          assert.deepEqual(mk("/*\n * Autogenerated\n */\n", "a.scss"), { marker: "auto-generated", line: 2 });
          assert.equal(mk(`${"const a = 1;\n".repeat(10)}// DO NOT EDIT\n`, "a.ts"), null, "the 11th line is outside the window");
          assert.equal(mk(`/* ${"x".repeat(2100)} DO NOT EDIT */\n`, "a.css"), null, "past the first 2 KB");
          const heads = {
            "/r/src/gen/a.ts": "// @generated\nexport {};\n",
            "/r/src/b.ts": "export {};\n",
            "/r/vendor/c.css": ".c { color: red; }\n",
            "/r/src/new.ts": "x;\n// DO NOT EDIT\n",
          };
          const files = Object.keys(heads).map((full) => ({ full, rel: full.slice(3) }));
          const readHead = (full) => heads[full];
          const cfg = { path: "/r/dsaf.config.json", vendored: ["vendor/**"] };
          const v = detectVendoredFiles(files, { config: cfg, readHead });
          assert.deepEqual([...v.keys()].sort(), ["src/gen/a.ts", "src/new.ts", "vendor/c.css"]);
          assert.deepEqual(v.get("vendor/c.css"), { path: "vendor/c.css", marker: "config", pattern: "vendor/**" });
          assert.deepEqual(v.get("src/new.ts"), { path: "src/new.ts", marker: "do-not-edit", line: 2 });
          assert.equal(detectVendoredFiles(files, { config: { ...cfg, gateVendored: true }, readHead }).size, 0, "gateVendored turns detection off");
          // Inherited vendored globs: a monorepo root parent keeps its directory as the base; an npm preset in node_modules
          // and a sibling ../org-policy parent apply their globs to the extending config's directory.
          {
            const vr = realpathSync(mkdtempSync(join(tmpdir(), "dsaf-vendored-bases-")));
            try {
              const wj = (rel, obj) => {
                mkdirSync(dirname(join(vr, rel)), { recursive: true });
                writeFileSync(join(vr, rel), JSON.stringify(obj));
              };
              mkdirSync(join(vr, "proj", ".git"), { recursive: true });
              wj("proj/node_modules/@org/cfg/dsaf.config.json", { vendored: ["gen/**"] });
              wj("proj/dsaf.config.json", { extends: "@org/cfg", vendored: ["packages/web/legacy/**"] });
              wj("proj/packages/web/dsaf.config.json", { extends: "../.." });
              wj("org-policy/dsaf.config.json", { vendored: ["gen/**"] });
              wj("sib/dsaf.config.json", { extends: "../org-policy/dsaf.config.json" });
              const filesIn = (dir, rels) => rels.map((rel) => ({ rel, full: join(dir, rel) }));
              const noHead = () => "";
              const web = join(vr, "proj", "packages", "web");
              const leafV = detectVendoredFiles(filesIn(web, ["gen/a.css", "legacy/b.css", "src/c.css"]), { config: loadConfig(web), readHead: noHead });
              assert.deepEqual([...leafV.keys()].sort(), ["gen/a.css", "legacy/b.css"], "root parent keeps its base; the preset applies from the leaf");
              const projV = detectVendoredFiles(filesIn(join(vr, "proj"), ["gen/a.css", "src/c.css"]), { config: loadConfig(join(vr, "proj")), readHead: noHead });
              assert.deepEqual([...projV.keys()], ["gen/a.css"], "an npm preset's vendored globs apply to the project");
              const sibDir = join(vr, "sib");
              const sibV = detectVendoredFiles(filesIn(sibDir, ["gen/a.css", "src/c.css"]), {
                config: loadConfig(sibDir, { configPath: join(sibDir, "dsaf.config.json") }),
                readHead: noHead,
              });
              assert.deepEqual([...sibV.keys()], ["gen/a.css"], "a sibling parent's vendored globs apply to the extending config's directory");
            } finally {
              rmSync(vr, { recursive: true, force: true });
            }
          }
          // --changed-lines: a marker added in the diff (or a new file) does not exempt the change that adds it.
          // The decision is read from the file at the merge base, not from which lines the diff touched.
          const baseHeads = { "src/gen/a.ts": "// @generated\nexport {};\n", "src/new.ts": "x;\n" };
          const diffFiles = () => new Map([["src/new.ts", { status: "modified", lines: new Set([2]) }], ["src/gen/a.ts", { status: "modified", lines: new Set([5]) }]]);
          const changedLines = { files: diffFiles(), readBaseHead: (p) => baseHeads[p] ?? null };
          const vc = detectVendoredFiles(files, { config: cfg, readHead, changedLines });
          assert.equal(vc.get("src/new.ts").gated, true);
          assert.equal(vc.get("src/gen/a.ts").gated, undefined, "an edit below a marker the base already had keeps the file vendored");
          assert.equal(detectVendoredFiles(files, { readHead, changedLines: { files: diffFiles() } }).get("src/gen/a.ts").gated, true, "no base reader: a changed file gates (fails closed)");
          assert.equal(
            detectVendoredFiles(files, { readHead, changedLines: { files: diffFiles(), readBaseHead: () => { throw new Error("git"); } } }).get("src/gen/a.ts").gated,
            true,
            "a base that cannot be read gates"
          );
          // Indirect routes leave the marker line itself untouched: lines deleted above an old "DO NOT EDIT" (the diff adds
          // no line at all), a comment opened around it, or the quotes of a string literal removed on another line.
          const sneak = (baseHead, lines) => {
            const m = new Map([["src/gen/a.ts", { path: "src/gen/a.ts", marker: "do-not-edit", line: 3 }]]);
            return markVendoredInDiff(m, { files: new Map([["src/gen/a.ts", { status: "modified", lines }]]), readBaseHead: () => baseHead }).get("src/gen/a.ts").gated;
          };
          assert.equal(sneak(`${"const a = 1;\n".repeat(12)}// DO NOT EDIT\n`, new Set()), true, "a deletion above moved the marker into the head window");
          assert.equal(sneak("const a = 1;\nconst b = `\nDO NOT EDIT\n`;\n", new Set([2, 4])), true, "a comment was opened around an old line");
          assert.equal(sneak("// DO NOT EDIT\nconst a = 1;\n", new Set([2])), undefined, "the base already carried the marker");
          const renamed = new Map([["src/gen/b.ts", { path: "src/gen/b.ts", marker: "@generated", line: 1 }]]);
          const seen = [];
          markVendoredInDiff(renamed, { files: new Map([["src/gen/b.ts", { status: "renamed", from: "src/gen/a.ts", lines: new Set() }]]), readBaseHead: (p) => (seen.push(p), baseHeads[p] ?? null) });
          assert.deepEqual([seen, renamed.get("src/gen/b.ts").gated], [["src/gen/a.ts"], undefined], "a renamed file is read at its old path");
          assert.equal(detectVendoredFiles(files, { readHead, changedLines: { files: new Map([["src/gen/a.ts", { status: "A", lines: "all" }]]) } }).get("src/gen/a.ts").gated, true);
          assert.equal(markVendoredInDiff(new Map([["vendor/c.css", { path: "vendor/c.css", marker: "config", pattern: "vendor/**" }]]), { files: new Map([["vendor/c.css", { lines: "all" }]]) }).get("vendor/c.css").gated, undefined, "a config entry is never gated by the diff");
          assert.equal(detectVendoredFiles([{ full: "/r/logo.png", rel: "logo.png" }], { readHead: () => "// DO NOT EDIT" }).size, 0, "no marker is read in a file without a known comment syntax");
          const fs0 = [
            { ruleId: "dsaf/a11y-image-alt", tier: "floor", severity: "error", file: "src/gen/a.ts", line: 3, message: "img" },
            { ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", file: "vendor/c.css", line: 1, message: "color" },
            { ruleId: "dsaf/floor-waiver-rejected", tier: "floor", severity: "error", file: "src/gen/a.ts", line: 4, message: "meta" },
            { ruleId: "dsaf/a11y-image-alt", tier: "floor", severity: "error", file: "src/new.ts", line: 3, message: "img" },
            { ruleId: "dsaf/a11y-image-alt", tier: "floor", severity: "error", file: "src/b.ts", line: 3, message: "img" },
          ];
          // A marker is text in the scanned file, so by itself it lowers Reflex findings only: a Floor finding keeps its
          // tier until the reviewed config vouches for the file (a vendored glob, or trustVendoredMarkers).
          const vcPlain = detectVendoredFiles(files, { config: cfg, readHead, changedLines });
          const plain = applyVendoredDemotion(fs0, vcPlain, { config: cfg });
          assert.equal(plain.moved, 1);
          assert.deepEqual(plain.findings.map((f) => f.tier), ["floor", "finish", "floor", "floor", "floor"], "a marker alone leaves the Floor finding at Floor; the glob entry moves");
          assert.deepEqual([vcPlain.get("src/gen/a.ts").floorKept, vcPlain.get("src/gen/a.ts").findings], [1, undefined]);
          assert.match(formatVendoredSummary(vendoredFilesSection(vcPlain, plain.moved)), /1 finding\(s\) moved to Finish; 1 file\(s\) gate as authored code[^;]*; 1 Floor finding\(s\) still gate, since a marker in a file lowers Reflex findings only/);
          const noConfig = applyVendoredDemotion(fs0, detectVendoredFiles(files, { readHead }));
          assert.equal(noConfig.findings[0].tier, "floor", "without a config nothing vouches for the marker");
          const reflexInMarked = [{ ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", file: "src/gen/a.ts", line: 5, message: "color" }];
          assert.equal(applyVendoredDemotion(reflexInMarked, detectVendoredFiles(files, { config: cfg, readHead }), { config: cfg }).findings[0].demotedBy, "vendored:@generated", "a Reflex finding in a marked file moves to Finish");
          const trust = { ...cfg, trustVendoredMarkers: true };
          const dem = applyVendoredDemotion(fs0, vc, { config: trust });
          assert.equal(dem.moved, 2);
          assert.deepEqual(dem.findings.map((f) => f.tier), ["finish", "finish", "floor", "floor", "floor"], "meta rules, gated files and authored files keep their tier");
          assert.equal(dem.findings[0].severity, "note");
          assert.equal(dem.findings[0].demotedBy, "vendored:@generated");
          assert.equal(dem.findings[1].demotedBy, "vendored:config");
          assert.equal(fs0[0].tier, "floor", "the input is not mutated");
          {
            // Story and example files: the narrow path definition, one level lower, idempotent, and final for the
            // profile and config steps that callers apply again.
            const kinds = [
              "src/Button.stories.tsx", "src/Button.story.svelte", "docs/stories/intro.mdx", "src/__stories__/a.tsx",
              "src/Button.examples.tsx", "src/Button.example.vue", "examples/basic/App.tsx", "apps/web/demo/Page.tsx", "Demos/x.css",
              "src/Button.tsx", "src/Button.demo.tsx", "src/sample/A.tsx", "src/playground/A.tsx", "src/storybook.ts", "src/examples.ts",
              "src/my-stories/A.tsx", "/routes/examples/", "https://example.test/stories/a", ".",
            ].map((p) => fileKindOf(p));
            assert.deepEqual(kinds, ["story", "story", "story", "story", "example", "example", "example", "example", "example", null, null, null, null, null, null, null, null, null, null]);
            const fk0 = [
              { ruleId: "dsaf/a11y-image-alt", tier: "floor", severity: "error", file: "src/A.stories.tsx", line: 1, message: "img" },
              { ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", file: "examples/b.css", line: 1, message: "color" },
              { ruleId: "dsaf/css-proliferation", tier: "finish", severity: "note", file: "src/A.stories.tsx", line: 2, message: "census" },
              { ruleId: "dsaf/floor-waiver-rejected", tier: "floor", severity: "error", file: "src/A.stories.tsx", line: 3, message: "meta" },
              { ruleId: "dsaf/a11y-image-alt", tier: "reflex", severity: "warning", file: "src/A.stories.tsx", line: 4, message: "img", demotedBy: "profile:wcag21-aa" },
              { ruleId: "dsaf/a11y-image-alt", tier: "floor", severity: "error", file: "src/A.tsx", line: 1, message: "img" },
            ];
            const fk = applyFileKindDemotion(fk0);
            assert.deepEqual([fk.moved, fk.floorKept, fk.heldByLock], [2, 1, 0]);
            assert.deepEqual(
              fk.findings.map((f) => [f.tier, f.severity, f.fileKind, f.fileKindFrom, f.demotedBy]),
              [
                ["floor", "error", "story", undefined, undefined],
                ["finish", "note", "example", "reflex", "file-kind:example"],
                ["finish", "note", "story", undefined, undefined],
                ["floor", "error", undefined, undefined, undefined],
                ["finish", "note", "story", "reflex", "profile:wcag21-aa"],
                ["floor", "error", undefined, undefined, undefined],
              ],
              "Reflex to Finish, Floor and Finish stay; meta rules and authored files keep their level; an earlier demotedBy is kept"
            );
            assert.equal(applyFileKindDemotion(fk.findings, { config: { lowerStoryFloor: true } }).moved, 0, "a classified finding is not lowered twice");
            const fkOpt = applyFileKindDemotion(fk0, { config: { lowerStoryFloor: true } });
            assert.deepEqual([fkOpt.moved, fkOpt.findings[0].tier, fkOpt.findings[0].severity, fkOpt.findings[0].fileKindFrom], [3, "reflex", "warning", "floor"], "lowerStoryFloor lowers Floor findings too");
            // A locked setting that covers the finding holds it, as for vendored files (unknown lock sources hold it).
            const fkLock = applyFileKindDemotion(fk0, { config: { lowerStoryFloor: true, locked: ["dsaf/hardcoded-color"] } });
            assert.deepEqual([fkLock.moved, fkLock.heldByLock, fkLock.findings[1].tier], [2, 1, "reflex"]);
            assert.equal(applyFileKindDemotion(fk0, { config: { lowerStoryFloor: true, locked: ["profile"] } }).moved, 0);
            assert.deepEqual(applyGateProfile(fk.findings, "wcag22-aa").map((f) => f.tier), fk.findings.map((f) => f.tier), "the profile leaves classified findings alone");
            assert.equal(applyGateProfile([{ ...fkOpt.findings[0], engine: "axe", tags: ["best-practice"] }], "strict")[0].tier, "reflex", "strict does not raise a lowered axe finding");
            // An inline waiver is judged at the tier before the file kind for Floor: a story's Floor finding stays unwaivable.
            const storySrc = "// dsaf-ignore dsaf/a11y-image-alt -- decorative sample image in this story\n<img src=a.png>\n";
            const wStory = applyIgnores([{ ruleId: "dsaf/a11y-image-alt", tier: "floor", severity: "error", line: 2, message: "img" }], storySrc, "src/A.stories.tsx");
            assert.deepEqual([wStory.waived.length, wStory.active.map((f) => f.ruleId).sort()], [0, ["dsaf/a11y-image-alt", "dsaf/floor-waiver-rejected"]]);
            const colorSrc = "// dsaf-ignore dsaf/hardcoded-color -- legacy brand red kept for this story\n.a { color: #f00 }\n";
            const wColor = applyIgnores([{ ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", line: 2, message: "c" }], colorSrc, "A.tsx", { fileKindPath: "src/stories/A.tsx" });
            assert.deepEqual(wColor.waived.map((f) => [f.tier, f.fileKind, f.fileKindFrom]), [["finish", "story", "reflex"]], "a story's Reflex finding is waived at Finish; fileKindPath classifies a file listed by its name");
            // Open Graph image templates: token, spacing, typography and scale rules are dropped, other rules stay.
            const og = [
              { ruleId: "dsaf/hardcoded-color", tier: "reflex", line: 2, message: "c" },
              { ruleId: "dsaf/tailwind-arbitrary", tier: "reflex", line: 6, message: "t" },
              { ruleId: "dsaf/a11y-image-alt", tier: "floor", line: 2, message: "img" },
              { ruleId: "dsaf/off-scale-z-index", tier: "reflex", line: 3, message: "z" },
            ];
            assert.deepEqual(dropOgTemplateStyleFindings(og, "", "app/opengraph-image.tsx").map((f) => f.ruleId), ["dsaf/a11y-image-alt"]);
            assert.deepEqual(dropOgTemplateStyleFindings(og, "", "components/OgImage/Home.vue").map((f) => f.ruleId), ["dsaf/a11y-image-alt"]);
            assert.deepEqual(dropOgTemplateStyleFindings(og, "", "og/Home.takumi.vue").map((f) => f.ruleId), ["dsaf/a11y-image-alt"]);
            const ogSrc = 'export function GET() {\n  return new ImageResponse(\n    <div style={{ color: "#123456", zIndex: 5 }} />\n  );\n}\nexport const P = () => <div className="p-[13px]" />;\n';
            assert.deepEqual(dropOgTemplateStyleFindings(og, ogSrc, "app/api/og/route.tsx").map((f) => f.line), [6, 2], "lines 2-4 hold the ImageResponse call; line 6 is a page element");
            assert.equal(dropOgTemplateStyleFindings(og, ogSrc, "styles/og.css"), og, "a stylesheet has no ImageResponse call");
            assert.equal(dropOgTemplateStyleFindings(og, "", "app/page.tsx"), og);
            const decoyOgSrc = '// new ImageResponse(\nexport const s = "new ImageResponse(";\nexport const B = () => <div style={{ color: "#123456" }} />;\n';
            assert.equal(dropOgTemplateStyleFindings([{ ruleId: "dsaf/hardcoded-color", tier: "reflex", line: 3, message: "c" }], decoyOgSrc, "app/page.tsx").length, 1, "comment/string ImageResponse decoys must not waive downstream elements");
            const unclosedOgSrc = 'export function broken() { return new ImageResponse(<div style={{ color: "#123456" }} />';
            assert.equal(dropOgTemplateStyleFindings([{ ruleId: "dsaf/hardcoded-color", tier: "reflex", line: 1, message: "c" }], unclosedOgSrc, "app/broken.tsx").length, 1, "unclosed ImageResponse call must not waive rest of file");
            const fakeOgPage = 'export default function OpengraphImage() { return <div style={{ color: "#123456" }}>Fake OG</div>; }\n';
            assert.deepEqual(
              dropOgTemplateStyleFindings([{ ruleId: "dsaf/hardcoded-color", tier: "reflex", line: 1, message: "c" }], fakeOgPage, "app/opengraph-image.tsx", { lockedRules: ["dsaf/hardcoded-color"] }).map((f) => f.ruleId),
              ["dsaf/hardcoded-color"],
              "locked rule in filename-only OG file without rasterizer evidence must not be dropped"
            );
            assert.equal(
              dropOgTemplateStyleFindings([{ ruleId: "dsaf/hardcoded-color", tier: "reflex", line: 1, message: "c" }], 'import { ImageResponse } from "next/og";\n' + fakeOgPage, "app/opengraph-image.tsx", { lockedRules: ["dsaf/hardcoded-color"] }).length,
              0,
              "real rasterizer import/API evidence still drops OG style findings under locked rules"
            );
          }
          // A locked config setting is a policy the scanned code may not weaken. A lock on the profile, on
          // allowFloorWaivers or on the finding's rule holds the finding, unless the same policy also locks the vendored
          // decision: for a marker a file puts on itself trustVendoredMarkers at Floor and gateVendored below it, vendored
          // for the globs.
          const tiersUnder = (locked) => applyVendoredDemotion(fs0, detectVendoredFiles(files, { config: trust, readHead }), { config: { ...trust, locked } }).findings.slice(0, 2).map((f) => f.tier);
          assert.deepEqual(tiersUnder([]), ["finish", "finish"]);
          assert.deepEqual(tiersUnder(["maxFileSize"]), ["finish", "finish"], "a lock on something else holds nothing");
          assert.deepEqual(tiersUnder(["profile"]), ["floor", "reflex"], "a locked profile holds marker and glob entries alike");
          assert.deepEqual(tiersUnder(["allowFloorWaivers"]), ["floor", "reflex"]);
          assert.deepEqual(tiersUnder(["dsaf/a11y-image-alt"]), ["floor", "finish"], "a locked rule holds its own findings only");
          assert.deepEqual(tiersUnder(["profile", "trustVendoredMarkers"]), ["finish", "reflex"], "the policy accepts markers at Floor; the globs are not locked");
          assert.deepEqual(tiersUnder(["profile", "gateVendored"]), ["floor", "reflex"], "gateVendored is the decision below Floor only");
          assert.deepEqual(tiersUnder(["profile", "vendored"]), ["floor", "finish"], "the policy owns the globs; markers are not accepted");
          assert.deepEqual(tiersUnder(["profile", "vendored", "trustVendoredMarkers"]), ["finish", "finish"]);
          assert.equal(vendoredHeldByLock(reflexInMarked[0], { marker: "@generated" }, { locked: ["profile", "gateVendored"] }), false, "below Floor the decision is gateVendored");
          assert.equal(vendoredHeldByLock(reflexInMarked[0], { marker: "@generated" }, { locked: ["profile", "trustVendoredMarkers"] }), true);
          const heldMap = detectVendoredFiles(files, { config: trust, readHead });
          const heldRun = applyVendoredDemotion(fs0, heldMap, { config: { ...trust, locked: ["profile"] } });
          assert.deepEqual([heldRun.moved, heldMap.get("src/gen/a.ts").heldByLock, heldMap.get("src/gen/a.ts").findings], [0, 1, undefined]);
          assert.match(formatVendoredSummary(vendoredFilesSection(heldMap, heldRun.moved)), /0 finding\(s\) moved to Finish; 3 finding\(s\) keep their tier under a locked config setting/);
          assert.equal(vendoredHeldByLock(fs0[0], { marker: "@generated" }, null), false);
          // "The same policy" is read from which config files lock what: every file that locks the covering setting must
          // lock the vendored decision too. A config below the lock cannot release it by adding trustVendoredMarkers to its own
          // `locked`, nor by locking the covering setting again itself.
          const heldWith = (lockSources, ruleLocked = false) => {
            const locked = ["profile", "trustVendoredMarkers", ...(ruleLocked ? ["dsaf/a11y-image-alt"] : [])];
            return vendoredHeldByLock(fs0[0], { marker: "@generated" }, Object.defineProperty({ locked, sources: ["/org", "/repo"] }, "lockSources", { value: lockSources }));
          };
          assert.equal(heldWith({ profile: ["/org"], trustVendoredMarkers: ["/org"] }), false, "one policy locks both");
          assert.equal(heldWith({ profile: ["/org"], trustVendoredMarkers: ["/repo"] }), true, "the config below added the lock");
          assert.equal(heldWith({ profile: ["/org", "/repo"], trustVendoredMarkers: ["/repo"] }), true, "locking the profile again below does not help");
          assert.equal(heldWith({ profile: ["/org"], trustVendoredMarkers: ["/org", "/repo"] }), false);
          assert.equal(heldWith({ profile: ["/org"], "dsaf/a11y-image-alt": ["/team"], trustVendoredMarkers: ["/org"] }, true), true, "the team that locks the rule did not accept markers");
          assert.equal(heldWith({ profile: ["/org"], "dsaf/a11y-image-alt": ["/team"], trustVendoredMarkers: ["/org", "/team"] }, true), false);
          assert.equal(vendoredHeldByLock(fs0[0], { marker: "@generated" }, { locked: ["profile", "trustVendoredMarkers"], sources: ["/org"] }), true, "a file-loaded config without lock sources holds");
          // SARIF: the moved finding is a note, and its fingerprint is the one it had before the move.
          const sOld = formatSarif([fs0[0]]).runs[0].results[0];
          const sNew = formatSarif([dem.findings[0]]).runs[0].results[0];
          assert.equal(sNew.level, "note");
          assert.deepEqual(sNew.partialFingerprints, sOld.partialFingerprints);
          const sect = vendoredFilesSection(vc, dem.moved);
          assert.equal(sect.vendoredCount, 3);
          assert.equal(sect.vendoredFindingsCount, 2);
          assert.deepEqual(sect.vendored.map((e) => [e.path, e.findings]), [["src/gen/a.ts", 1], ["src/new.ts", 0], ["vendor/c.css", 1]]);
          assert.match(formatVendoredSummary(sect), /^Vendored: 3 file\(s\) declare themselves vendored or generated; 2 finding\(s\) moved to Finish; 1 file\(s\) gate as authored code/);
          assert.equal(formatVendoredSummary({}), "");
          assert.deepEqual(vendoredFilesSection(new Map(), 0), {});

          // eslint-disable floor-waiver-rejected demotes alongside its demoted target in vendored/lowerStoryFloor files, while explicit dsaf-ignore stays Floor.
          const esV = {
            file: "vendor/c.css",
            line: 2,
            ruleId: "dsaf/floor-waiver-rejected",
            tier: "floor",
            severity: "error",
            targetRuleId: "dsaf/a11y-image-alt",
            waiverSource: "eslint-disable",
            message: "Cannot waive Floor rule 'dsaf/a11y-image-alt' via eslint-disable",
          };
          const explicitV = {
            file: "vendor/c.css",
            line: 3,
            ruleId: "dsaf/floor-waiver-rejected",
            tier: "floor",
            severity: "error",
            targetRuleId: "dsaf/a11y-image-alt",
            waiverSource: "dsaf-ignore",
            message: "Cannot waive Floor rule 'dsaf/a11y-image-alt' via dsaf-ignore",
          };
          const vcCopy = new Map([...vc.entries()].map(([k, v]) => [k, { ...v }]));
          const vDemotedEs = applyVendoredDemotion([esV, explicitV], vcCopy, { config: null });
          assert.deepEqual(
            vDemotedEs.findings.map((f) => f.tier),
            ["finish", "floor"],
            "eslint-disable rejection demotes with vendored file while explicit dsaf-ignore stays Floor"
          );
          const storyEs = { ...esV, file: "Button.stories.tsx" };
          const storyExplicit = { ...explicitV, file: "Button.stories.tsx" };
          assert.deepEqual(
            applyFileKindDemotion([storyEs, storyExplicit], { config: { lowerStoryFloor: true } }).findings.map((f) => f.tier),
            ["reflex", "floor"],
            "eslint-disable rejection lowers under lowerStoryFloor while explicit dsaf-ignore stays Floor"
          );

        }
        for (const pin of ["2026.12", "2026.12.1", "2027.1"]) assert.deepEqual(pinTiers(pin), pf.map(() => "floor"), `--rule-set ${pin} includes every rule of the first release`);
        // One rule newer than the pin, built explicitly: give a catalogued rule a later `since` for these assertions only.
        const sinceBefore = RULE_CATALOG["dsaf/runtime-target-size"].since;
        try {
          // Far-future numbers: scripts/bump-version.mjs rewrites the current version string wherever it appears.
          RULE_CATALOG["dsaf/runtime-target-size"].since = "2031.5.3";
          for (const pin of ["2031.5.1", "2031.5.2", "2031.4", "2030.12"]) assert.equal(pinTiers(pin)[3], "finish", `a rule introduced in 2031.5.3 must not gate under --rule-set ${pin}`);
          for (const pin of ["2031.5", "2031.5.3", "2031.5.10", "2031.6"]) assert.equal(pinTiers(pin)[3], "floor", `a rule introduced in 2031.5.3 gates under --rule-set ${pin}`);
          assert.equal(pinTiers("2031.5.1")[0], "floor", "older rules keep gating under the pin");
          RULE_CATALOG["dsaf/runtime-target-size"].since = "2027.1.1";
          assert.equal(pinTiers("2026.12")[3], "finish", "a two-part pin does not include a later month");
          assert.equal(pinTiers("2027.1")[3], "floor");
        } finally {
          RULE_CATALOG["dsaf/runtime-target-size"].since = sinceBefore;
        }
        for (const [id, r] of Object.entries(RULE_CATALOG)) {
          if (r.tier === "floor" && ruleGatesInProfile(id, "wcag22-aa") && r.basis !== "meta") {
            assert.ok(r.standards.some((s) => s.level === "A" || s.level === "AA"), `${id} gates wcag22-aa without an A/AA criterion`);
          }
        }
      }
      {
        const mk = (line) => formatSarif([
          { ruleId: "dsaf/no-transition-all", tier: "floor", file: "a.css", line, message: "x" },
          { ruleId: "dsaf/no-transition-all", tier: "floor", file: "a.css", line: line + 5, message: "x" },
        ]).runs[0];
        const fp = (run) => run.results.map((r) => r.partialFingerprints["dsafFinding/v1"]);
        assert.deepEqual(fp(mk(1)), fp(mk(2)), "inserting a line must not change SARIF fingerprints");
        assert.notEqual(fp(mk(1))[0], fp(mk(1))[1], "two identical findings in one file need distinct fingerprints");
        assert.ok(mk(1).tool.driver.rules[0].helpUri, "SARIF rule descriptors carry helpUri");
      }
      const cov = (o) => ({ discovered: 2, analysed: 2, excludedCount: 0, skippedCount: 0, failedCount: 0, ...o });
      assert.equal(computeCiVerdict({ files: cov() }).status, "success");
      assert.equal(computeCiVerdict({ files: cov({ analysed: 0 }) }).status, "no_files");
      assert.equal(computeCiVerdict({ files: cov({ skippedCount: 1 }) }).status, "partial");
      assert.equal(computeCiVerdict({ files: cov({ skippedCount: 1 }) }).exitCode, 0);
      assert.equal(computeCiVerdict({ files: cov({ skippedCount: 1 }), failOnUnanalysed: true }).exitCode, 1);
      assert.equal(computeCiVerdict({ files: cov({ failedCount: 1 }) }).exitCode, 3);
      assert.equal(computeCiVerdict({ files: cov({ failedCount: 1 }), floorCount: 1 }).exitCode, 1);
      const softV = computeCiVerdict({ floorCount: 0, skippedChecks: [{ check: "runtime", reason: "missing playwright" }] });
      assert.equal(softV.status, "soft_skip");
      assert.equal(softV.exitCode, 0);
      const protV = computeCiVerdict({
        floorCount: 0,
        skippedChecks: [{ check: "runtime", reason: "missing playwright" }],
        isProtectedBranch: true,
      });
      assert.equal(protV.status, "hard_fail");
      assert.equal(protV.softSkipOnProtected, true);
      assert.equal(protV.exitCode, 1);
      assert.match(formatGithubStepSummary(protV), /soft_skip forbidden on protected branch/);
      // R14-gate-5: files left unanalysed. Default: a supported file skipped for size or content fails the gate; other
      // skips and zero files pass with a heading that is not PASS. true: any skip or zero files fails. false: none does.
      const unjudged = cov({ skippedCount: 2, unjudgedCount: 1, skipped: [{ path: "a.sass", reason: "unsupported-extension" }, { path: "b.tsx", reason: "too-large (9 bytes > 1)" }] });
      const benign = cov({ skippedCount: 1, skipped: [{ path: "a.sass", reason: "unsupported-extension" }] });
      const none = cov({ analysed: 0 });
      const row = (files, failOnUnanalysed) => {
        const v = computeCiVerdict({ files, failOnUnanalysed });
        return [v.status, v.exitCode, verdictLabel(v), v.unanalysedPolicy];
      };
      assert.deepEqual(row(unjudged, undefined), ["partial", 1, "FAIL", "default"], "R14-gate-5: skipped for size or content fails by default");
      assert.deepEqual(row(unjudged, false), ["partial", 0, "PARTIAL", "off"], "R14-gate-5: the opt-out passes, and does not say PASS");
      assert.deepEqual(row(unjudged, true), ["partial", 1, "FAIL", "strict"]);
      assert.deepEqual(row(benign, undefined), ["partial", 0, "PARTIAL", "default"], "R14-gate-5: an unsupported extension stays benign");
      assert.deepEqual(row(benign, true), ["partial", 1, "FAIL", "strict"]);
      assert.deepEqual(row(none, undefined), ["no_files", 0, "NO FILES", "default"], "R14-gate-5: zero files is exit 0 but never PASS");
      assert.deepEqual(row(none, true), ["no_files", 1, "FAIL", "strict"]);
      assert.deepEqual(row(cov(), undefined), ["success", 0, "PASS", "default"]);
      assert.deepEqual(row(cov({ failedCount: 1 }), false), ["incomplete", 3, "INCOMPLETE", "off"], "R14-gate-5: the opt-out does not cover a failed file");
      assert.equal(computeCiVerdict({ files: unjudged }).files.unjudged, 1);
      assert.equal("unjudged" in computeCiVerdict({ files: benign }).files, false);
      assert.deepEqual(computeCiVerdict({ files: unjudged }).gateFailures, ["unanalysed-files"], "R14-gate-5: the failed gate is named");
      assert.deepEqual([computeCiVerdict({ files: unjudged, floorCount: 1 })].map((v) => [v.status, v.gateFailures]), [["hard_fail", ["unanalysed-files"]]], "R14-gate-5: also next to a blocking finding (a baseline may hide that one)");
      assert.deepEqual([computeCiVerdict({ files: unjudged, skippedChecks: ["runtime"] })].map((v) => [v.status, v.exitCode]), [["partial", 1]], "R14-gate-5: --allow-soft-skip does not cover unjudged files");
      assert.equal(verdictLabel(computeCiVerdict({ files: cov() }), false), "FAIL", "the run's own result counts");
      assert.deepEqual(["too-large (9 bytes > 1)", "binary-content", "unsupported-extension", "dsaf-output", "symlink-outside-target", ""].map(isUnjudgedSkip), [true, true, false, false, false, false]);
      assert.deepEqual([unanalysedGateFails(null, true), unanalysedGateFails(unjudged, undefined), unanalysedGateFails(benign, undefined), unanalysedGateFails(unjudged, false)], [false, true, false, false]);
      assert.match(unanalysedWayOut(unjudged, undefined).join("\n"), /raise --max-file-size.*"ignores".*--no-fail-on-unanalysed \("failOnUnanalysed": false\)/, "R14-gate-5: the message names the ways out");
      assert.doesNotMatch(unanalysedWayOut(cov({ skippedCount: 1, unjudgedCount: 1, skipped: [{ path: "b", reason: "binary-content" }] })).join("\n"), /max-file-size/, "a size limit is no way out for binary content");
      assert.deepEqual(unanalysedWayOut(unjudged, false), []);
      assert.match(unanalysedWayOut(cov({ failedCount: 1, failed: [{ path: "x.tsx", reason: "timeout (> 10000 ms)" }] })).join("\n"), /DSAF_FILE_TIMEOUT_MS.*"ignores"/);
      assert.deepEqual([{}, { files: benign }].map((o) => computeCiVerdict({ ...o, floorCount: 1, runtimeIncomplete: true })).map((v) => [v.status, v.exitCode, v.passed, v.coverageStatus]), [["incomplete", 3, false, undefined], ["incomplete", 3, false, "incomplete"]], "R14-gate-16: a page that was not analysed comes before the findings");
      // R14-release-14: a locked rule is judged as under strict without a pin (the table of ways is in audit-pipeline-selftest.mjs).
      const anchor = { ruleId: "dsaf/a11y-anchor-is-valid", tier: "floor" };
      const best = { ruleId: "axe/region", engine: "axe", tier: "reflex", tags: ["best-practice"] };
      const tiersIn = (config) => applyGateProfile([anchor, best], "wcag22-aa", { ruleSet: "1.0", config }).map((f) => f.tier);
      assert.deepEqual([tiersIn(null), tiersIn({ locked: [anchor.ruleId] }), tiersIn({ locked: [best.ruleId] })], [["finish", "reflex"], ["floor", "reflex"], ["finish", "floor"]]);
      assert.deepEqual([{ rules: { [anchor.ruleId]: "warn" } }, { rules: { [anchor.ruleId]: "error" } }].map((c) => ruleHeldByLock(anchor.ruleId, { ...c, locked: [anchor.ruleId] })), [false, true], "R14-release-14: the locked config's own level counts");
      assert.deepEqual(["toString", "constructor"].map((id) => ruleHeldByLock(id, { locked: [id], rules: {} })), [true, true]);
      const entry = { rule: anchor.ruleId, owner: "a", reason: "r" };
      const judged = (locked) => waiverEntryRejection(entry, { profile: "wcag22-aa", config: { locked, rules: {} }, today: "2026-01-01" });
      assert.deepEqual([judged([]) === "", judged([anchor.ruleId]) !== ""], [true, true], "R14-release-14: a waiver is judged at the tier the lock keeps");
      const timedOut = cov({ failedCount: 1, failed: [{ path: "x.tsx", reason: "timeout (> 10000 ms)" }], skippedCount: 1, unjudgedCount: 1, skipped: [{ path: "a", reason: "too-large (9 bytes > 1)" }] });
      assert.deepEqual([computeCiVerdict({ files: timedOut }).exitCode, computeCiVerdict({ files: timedOut, floorCount: 1 }).exitCode], [3, 1]);
      assert.doesNotMatch(unanalysedWayOut(timedOut).join("\n"), /exit \d/, "R14-release-13: the exit code depends on the rest of the run, so the text names none");
      const lockedOn = { failOnUnanalysed: true, locked: ["failOnUnanalysed"], path: "dsaf.config.json" };
      assert.deepEqual([resolveUnanalysedMode(undefined, null), resolveUnanalysedMode(null, { failOnUnanalysed: false }), resolveUnanalysedMode(true, { failOnUnanalysed: false }), resolveUnanalysedMode(undefined, lockedOn), resolveUnanalysedMode(true, lockedOn)], [undefined, false, true, true, true]);
      assert.throws(() => assertFlagsRespectLocks(lockedOn, { failOnUnanalysed: false }, "cli"), /--no-fail-on-unanalysed conflicts with "failOnUnanalysed": true, locked by dsaf\.config\.json/);
      assert.throws(() => assertFlagsRespectLocks({ locked: ["failOnUnanalysed"] }, { failOnUnanalysed: false }), /"failOnUnanalysed": unset, locked by/, "R14-gate-5: a locked default cannot be switched off");
      // R14-gate-15: the one lock check, with the words of the CLI, the API and the MCP server.
      const locked = { profile: "design-system", ruleSet: "2026.12", maxFileSize: 5000, gateVendored: false, locked: ["profile", "ruleSet", "maxFileSize", "gateVendored"], path: "c.json" };
      const conflict = (cfg, asked, via) => {
        try {
          assertFlagsRespectLocks(cfg, asked, via);
          return null;
        } catch (err) {
          return err.message;
        }
      };
      for (const [cfg, asked, via, message] of [
        [locked, { profile: "strict" }, "cli", '--profile strict conflicts with "profile": "design-system", locked by c.json'],
        [locked, { ruleSet: [2026, 11] }, "cli", '--rule-set 2026.11 conflicts with "ruleSet": "2026.12", locked by c.json'],
        [locked, { maxFileSize: 9 }, "cli", '--max-file-size 9 conflicts with "maxFileSize": 5000, locked by c.json'],
        [locked, { gateVendored: true }, "cli", '--gate-vendored conflicts with "gateVendored": false, locked by c.json'],
        [locked, { maxFileBytes: 9, maxFileSize: 5000 }, "api", "maxFileSize '9' conflicts with \"maxFileSize\": 5000, locked by c.json"],
        [locked, { gateVendored: true }, "mcp", "'gateVendored' true conflicts with \"gateVendored\": false, locked by c.json"],
        [locked, { profile: "design-system", ruleSet: "2026.12", maxFileSize: 5000, gateVendored: false }, "cli", null],
        [locked, { profile: undefined, ruleSet: null, maxFileSize: null, gateVendored: undefined }, "cli", null],
        [{ locked: ["profile", "gateVendored"], lockedBy: "org.json" }, { profile: "strict" }, "api", "profile 'strict' conflicts with \"profile\": \"unset\", locked by org.json"],
        [{ locked: ["gateVendored"] }, { gateVendored: true }, "cli", '--gate-vendored conflicts with "gateVendored": unset, locked by config'],
        [{ ...locked, locked: [] }, { profile: "strict", maxFileSize: 9 }, "cli", null],
        [null, { profile: "strict" }, "cli", null],
      ]) assert.equal(conflict(cfg, asked, via), message, "R14-gate-15");
      assert.match(formatGithubStepSummary(computeCiVerdict({ files: benign })), /PARTIAL \(some files in scope were not analysed\)/, "R14-gate-5: a partial run is not a hard_fail badge");
      assert.match(formatGithubStepSummary(computeCiVerdict({ files: none })), /NO FILES \(no file was analysed\)/);
      assert.match(formatGithubStepSummary(computeCiVerdict({ files: cov({ failedCount: 1 }) })), /INCOMPLETE/);
    }
  });

  section("wave-6", () => {
    // Wave 6: Forensic Browser 2.0 RULE_CATALOG parity & tier checks (76 -> 86 rules)
    {
      const w6Expected = [
        ["dsaf/runtime-focus-pixel-fail", "floor", "error"],
        ["dsaf/runtime-text-spacing-clip", "floor", "error"],
        ["dsaf/runtime-zoom-200-clip", "floor", "error"],
        ["dsaf/runtime-ios-input-zoom", "floor", "error"],
        ["dsaf/runtime-dark-light-patch", "reflex", "warning"],
        ["dsaf/runtime-theme-scope-leak", "reflex", "warning"],
        ["dsaf/runtime-diacritic-clip", "reflex", "warning"],
        ["dsaf/runtime-invalid-disabled-distinction", "reflex", "warning"],
        ["dsaf/runtime-zero-js-fail", "reflex", "warning"],
        ["dsaf/craft-accent-area-budget", "finish", "note"],
      ];
      for (const [id, tier, level] of w6Expected) {
        assert.ok(Object.prototype.hasOwnProperty.call(RULE_CATALOG, id), `Missing Wave 6 rule ${id}`);
        assert.equal(RULE_CATALOG[id].tier, tier, `Tier mismatch for ${id}`);
        assert.equal(RULE_CATALOG[id].defaultLevel, level, `Level mismatch for ${id}`);
      }
      // The catalog may grow without edits here (module rules derive their entries); it must not shrink by accident. These
      // floors only move up, or down together with an intended removal (scripts/generate-rule-docs.mjs --allow-rule-removal).
      assertCatalogFloor(RULE_CATALOG);
    }
  });

  section("wave-7", () => {
    // Wave 7: Mode S Enterprise, Motion Recipe, 5-Way Parity & llms.txt RULE_CATALOG checks (86 -> 95 rules)
    {
      const w7Expected = [
        ["dsaf/rsc-barrel-use-client", "floor", "error"],
        ["dsaf/registry-schema-invalid", "floor", "error"],
        ["dsaf/optional-peer-leak", "reflex", "warning"],
        ["dsaf/duplicate-animation-lib", "reflex", "warning"],
        ["dsaf/motion-raw-timing", "reflex", "warning"],
        ["dsaf/bundle-gzip-budget", "reflex", "warning"],
        ["dsaf/component-parity-gap", "reflex", "warning"],
        ["dsaf/bilingual-parity-gap", "finish", "note"],
        ["dsaf/llms-txt-missing", "finish", "note"],
      ];
      for (const [id, tier, level] of w7Expected) {
        assert.ok(Object.prototype.hasOwnProperty.call(RULE_CATALOG, id), `Missing Wave 7 rule ${id}`);
        assert.equal(RULE_CATALOG[id].tier, tier, `Tier mismatch for ${id}`);
        assert.equal(RULE_CATALOG[id].defaultLevel, level, `Level mismatch for ${id}`);
      }
    }
  });

  section("wave-8", () => {
    // Wave 8: WCAG 1.4.10 400% Reflow & Shadow DOM ::part() RULE_CATALOG checks (95 -> 97 rules)
    {
      const w8Expected = [
        ["dsaf/runtime-reflow-400-overflow", "floor", "error"],
        ["dsaf/shadow-part-drift", "reflex", "warning"],
      ];
      for (const [id, tier, level] of w8Expected) {
        assert.ok(Object.prototype.hasOwnProperty.call(RULE_CATALOG, id), `Missing Wave 8 rule ${id}`);
        assert.equal(RULE_CATALOG[id].tier, tier, `Tier mismatch for ${id}`);
        assert.equal(RULE_CATALOG[id].defaultLevel, level, `Level mismatch for ${id}`);
      }
    }
  });

  section("wave-9", () => {
    // Wave 9: Runtime table headers & 26 static HTML/JSX a11y RULE_CATALOG checks (97 -> 124 rules)
    {
      const w9Expected = [
        "dsaf/runtime-table-headers",
        "dsaf/a11y-image-alt",
        "dsaf/a11y-html-has-lang",
        "dsaf/a11y-document-title",
        "dsaf/a11y-label",
        "dsaf/a11y-select-name",
        "dsaf/a11y-click-events-have-key-events",
        "dsaf/a11y-interactive-supports-focus",
        "dsaf/a11y-positive-tabindex",
        "dsaf/a11y-no-autofocus",
        "dsaf/a11y-aria-roles",
        "dsaf/a11y-aria-props",
        "dsaf/a11y-aria-valid-attr-value",
        "dsaf/a11y-aria-required-attr",
        "dsaf/a11y-aria-hidden-focus",
        "dsaf/a11y-no-distracting-elements",
        "dsaf/a11y-media-has-caption",
        "dsaf/a11y-frame-title",
        "dsaf/a11y-no-duplicate-id",
        "dsaf/a11y-nested-interactive",
        "dsaf/a11y-button-name",
        "dsaf/a11y-link-name",
        "dsaf/a11y-anchor-is-valid",
        "dsaf/a11y-autocomplete-valid",
        "dsaf/a11y-table-headers",
        "dsaf/a11y-landmark-unique",
        "dsaf/a11y-heading-order",
      ];
      for (const id of w9Expected) {
        assert.ok(Object.prototype.hasOwnProperty.call(RULE_CATALOG, id), `Missing Wave 9 rule ${id}`);
        assert.equal(RULE_CATALOG[id].tier, "floor", `Tier mismatch for ${id}`);
        assert.equal(RULE_CATALOG[id].defaultLevel, "error", `Level mismatch for ${id}`);
      }
    }
  });

  section("audit-1", () => {
    // Audit round 1 regressions: applyIgnores honours profile/config rules, applyGateProfile accepts string ruleSet,
    // escMdInline/escMdCell/escMdProseCell escape control chars & Markdown injection, formatDenseOutput deduplicates & reads waivers.findings.
    {
      const demo = applyIgnores(
        [{ file: "a.css", line: 2, ruleId: "dsaf/no-transition-all", tier: "floor", severity: "error", message: "all" }],
        "/* dsaf-ignore dsaf/no-transition-all -- intentional hover wipe */\n.a { transition: all 1s; }\n",
        "a.css",
        { profile: "wcag22-aa" }
      );
      assert.equal(demo.waived.length, 1, "demoted Floor rule can be waived inline under wcag22-aa");
      assert.equal(demo.active.length, 0);

      const raised = applyIgnores(
        [{ file: "a.css", line: 2, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "hex" }],
        "/* dsaf-ignore dsaf/hardcoded-color -- should reject raised error */\n.a { color: #ff00aa; }\n",
        "a.css",
        { config: { rules: { "dsaf/hardcoded-color": "error" } } }
      );
      assert.ok(raised.active.some((x) => x.ruleId === "dsaf/floor-waiver-rejected"), "config-raised error rule rejects inline waiver");

      const gs = applyGateProfile([{ ruleId: "dsaf/a11y-image-alt", tier: "floor" }], "strict", { ruleSet: "2026.12" });
      assert.equal(gs[0].tier, "floor");

      assert.equal(escMdInline("a\x1b[31m\x9b"), "a\\x1b[31m\\x9b");
      assert.equal(escMdProseCell("<img src=x>@team`x`[a](b)"), "&lt;img src=x&gt;&#64;team&#96;x&#96;&#91;a&#93;(b)");

      const staleScan = applyIgnores([], "/* dsaf-ignore dsaf/hardcoded-color -- stale */\n.a { color: red; }\n", "a.css", { reportUnusedIgnores: true });
      const denseNoDup = formatDenseOutput(staleScan);
      assert.equal(denseNoDup.split("\n").filter((l) => l.includes("dsaf/unused-ignore")).length, 1, "unused-ignore not duplicated in dense output");

      const pipeDense = formatDenseOutput({
        ciFindings: [],
        waivers: { findings: [{ ruleId: "dsaf/hardcoded-color", file: "a.css", line: 3, reason: "frozen" }] },
      });
      assert.match(pipeDense, /^W\|dsaf\/hardcoded-color\|a\.css:3\|frozen$/m);

      // Round 2 security regressions: monorepo subdir git-root confinement, POSIX backslash symlink dirs, O_NOFOLLOW helper
      const secDir = join(scratch, "sec-r2");
      const outEscape = join(scratch, "sec-escape");
      mkdirSync(join(secDir, ".git"), { recursive: true });
      mkdirSync(join(secDir, "apps", "web"), { recursive: true });
      mkdirSync(outEscape, { recursive: true });
      if (trySymlink(outEscape, join(secDir, "evil-rel"), "dir")) {
        assert.throws(
          () => assertWritableOutputFile(join(secDir, "apps", "web", "..", "..", "evil-rel", "leak.sarif"), "--sarif", { rootDir: join(secDir, "apps", "web") }),
          /escapes repository root/,
          "subdirectory audit must enforce enclosing git root against ../symlink escape"
        );
      }
      if (process.platform !== "win32" && trySymlink(outEscape, join(secDir, "out\\dir"), "dir")) {
        assert.throws(
          () => assertWritableOutputFile(join(secDir, "out\\dir", "leak.sarif"), "--sarif", { rootDir: secDir }),
          /escapes repository root/,
          "POSIX literal backslash in symlink dirname must not bypass containment"
        );
      }
      const regTarget = join(secDir, "apps", "web", "ok.txt");
      writeValidatedOutputFile(regTarget, "hello\n", { rootDir: join(secDir, "apps", "web") });
      assert.equal(readFileSync(regTarget, "utf8"), "hello\n");
      const symTarget = join(secDir, "apps", "web", "sym.txt");
      if (trySymlink(regTarget, symTarget, "file")) {
        assert.throws(() => writeValidatedOutputFile(symTarget, "nope", { rootDir: join(secDir, "apps", "web") }), /Refusing symlinked/);
      }

      // Round 5 dense format checks: catalog-only schemas keep floor=0 and expose CATALOG_RULES; export/diff/inspect preserve payloads
      const manDense = formatDenseOutput({
        schema: "dsaf-ds-manifest/1",
        topology: { mode: "S", surfaceMode: "operate" },
        activeRulesSummary: { byTier: { floor: 72, reflex: 51, finish: 18 } },
      });
      assert.match(manDense, /\|floor=0\|reflex=0\|finish=0/);
      assert.match(manDense, /^CATALOG_RULES\|floor=72\|reflex=51\|finish=18$/m);
      const expDense = formatDenseOutput({ schema: "dsaf-design-md-export/1", exportFormat: "css", content: ":root {\n  --primary: #1d4ed8;\n}" });
      assert.match(expDense, /^DESIGN_MD_EXPORT\|format=css\|bytes=/m);
      assert.match(expDense, /^EXPORT\|--primary: #1d4ed8;$/m);
      const diffDense = formatDenseOutput({
        schema: "dsaf-design-md-diff/1",
        baseFile: "a.md",
        headFile: "b.md",
        tokens: { addedCount: 1, removedCount: 0, modifiedCount: 0, added: [{ token: "colors.brand", value: "#1d4ed8" }], removed: [], modified: [] },
        findingsDelta: { floorDelta: 0, contrastFailureDelta: 0 },
        regression: false,
      });
      assert.match(diffDense, /^DESIGN_MD_DIFF\|base=a\.md\|head=b\.md\|added=1/m);
      assert.match(diffDense, /^TOK_ADD\|colors\.brand\|#1d4ed8$/m);
      const inspDense = formatDenseOutput({
        schema: "dsaf-inspect/1",
        selector: "button",
        found: true,
        url: "http://127.0.0.1/",
        element: { tag: "button", role: "button", accessibleName: "Save", focusable: true, bbox: { width: 80, height: 36 }, typography: { fontFamily: "Inter", fontSizePx: 14 }, colors: { wcagContrast: 7.1, apcaLc: null, color: "#fff", backgroundColor: "#1d4ed8" }, cssCustomProperties: { "--bg": "#1d4ed8" } },
        hints: ["OK"],
      });
      assert.match(inspDense, /^INSPECT\|selector=button\|found=true/m);
      assert.match(inspDense, /^EL\|tag=button\|role=button\|name=Save/m);
      assert.match(inspDense, /^STYLE\|font=Inter\|size=14\|wcag=7\.1/m);
      assert.match(inspDense, /^CSS_VARS\|--bg=#1d4ed8$/m);
      const tokDense = formatDenseOutput({
        schema: "dsaf-tokens/2",
        target: "repo",
        filesScanned: { uiAndStyle: 2 },
        dtcgTokenCount: 4,
        drift: {
          tokenCompliancePct: 75,
          colorTokenRefs: 3,
          hardcodedColorHits: 1,
          importantOverrides: 0,
          offGridSpacingHits: 0,
          orphanCssVariableCount: 0,
          scaleClassification: { exact: 2, near: 1, novel: 3, unresolved: 0 },
        },
        ciGate: { floor: 0, reflex: 1, finish: 0, waived: 0 },
        passed: true,
      });
      assert.match(tokDense, /^SCALE\|exact=2\|near=1\|novel=3\|unresolved=0$/m, "numeric scaleClassification must not emit zeros");

      // R9-ENG-M3: applyIgnores skips rules set to "off" without inflating waived or emitting waiver-reason-weak / floor-waiver-rejected
      const offRes = applyIgnores(
        [
          { file: "off.css", line: 2, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "hex" },
          { file: "off.css", line: 3, ruleId: "dsaf/no-transition-all", tier: "floor", severity: "error", message: "all" },
        ],
        "/* dsaf-ignore dsaf/hardcoded-color -- x */\n.a { color: #ff00aa; }\n/* dsaf-ignore dsaf/no-transition-all -- y */ .b { transition: all 1s; }\n",
        "off.css",
        { config: { rules: { "dsaf/hardcoded-color": "off", "dsaf/no-transition-all": "off" } } }
      );
      assert.equal(offRes.active.length, 0);
      assert.equal(offRes.waived.length, 0);

      // R9-ENG-M6: applyCentralWaivers honors opts.readText for in-memory pre-edit content
      const memDir = join(scratch, "r9-central-readtext");
      mkdirSync(join(memDir, ".dsaf"), { recursive: true });
      const memCss = join(memDir, "mem.css");
      writeFileSync(memCss, ".a { color: #112233; }\n");
      const proposedLine = ".a { color: #abcdef; }";
      writeFileSync(
        join(memDir, ".dsaf/waivers.json"),
        JSON.stringify({
          waivers: [
            {
              rule: "dsaf/hardcoded-color",
              file: "mem.css",
              snippetHash: `sha256:${waiverSnippetHash(proposedLine)}`,
              owner: "team-ui",
              reason: "In-memory proposed edit pre-edit waiver test",
            },
          ],
        })
      );
      const memWaived = applyCentralWaivers(
        [{ ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", file: "mem.css", line: 1, message: "hex" }],
        loadWaivers(memDir),
        { absPath: () => memCss, readText: (abs) => (abs === memCss ? `${proposedLine}\n` : undefined) }
      );
      assert.equal(memWaived.waived.length, 1, "R9-ENG-M6: opts.readText must drive snippetHash matching");

      // R10-ENG-H5 & R10-ENG-H6: "off" rule suppresses unused-ignore & formatSarif preserves rootPrefix on ..bad.css
      const offUnusedRes = applyIgnores(
        [],
        "/* dsaf-ignore dsaf/hardcoded-color -- disabled via config */\n.a { color: #ff00aa; }\n",
        "off.css",
        { reportUnusedIgnores: true, config: { rules: { "dsaf/hardcoded-color": "off" } } }
      );
      assert.equal(offUnusedRes.unusedIgnores.length, 0, "R10-ENG-H5: reportUnusedIgnores must skip rules turned off in config");
      const sarifGitRoot = join(scratch, "r10-sarif-git");
      const sarifSub = join(sarifGitRoot, "packages/web");
      mkdirSync(join(sarifGitRoot, ".git"), { recursive: true });
      mkdirSync(sarifSub, { recursive: true });
      const ddSarif = formatSarif([{ file: "..bad.css", ruleId: "dsaf/hardcoded-color", line: 1 }], { repoRoot: sarifSub });
      assert.equal(
        ddSarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
        "packages/web/..bad.css",
        "R10-ENG-H6: formatSarif must prepend rootPrefix for ..bad.css inside subdir repoRoot"
      );

      // R12-ENG-H1: parent/ancestor .dsaf/waivers.json stays inside %SRCROOT% without ../ escape
      mkdirSync(join(sarifGitRoot, ".dsaf"), { recursive: true });
      writeFileSync(
        join(sarifGitRoot, ".dsaf/waivers.json"),
        JSON.stringify({ waivers: [{ rule: "dsaf/hardcoded-color", files: ["packages/web/**"], owner: "ui", reason: "Root waiver tested from sub package" }] })
      );
      const subWaivers = loadWaivers(sarifSub);
      const subApplied = applyCentralWaivers([{ file: "a.css", line: 1, ruleId: "dsaf/hardcoded-color", tier: "floor", message: "hex" }], subWaivers, {
        reportRoot: sarifSub,
        absPath: (f) => resolve(sarifSub, f.file),
      });
      const waiverFinding = subApplied.active.find((f) => f.ruleId === "dsaf/floor-waiver-rejected");
      const subSarif = formatSarif(subApplied.active, { repoRoot: sarifSub });
      const subWaiverResult = subSarif.runs[0].results.find((r) => r.ruleId === "dsaf/floor-waiver-rejected");
      assert.deepEqual(
        subWaiverResult?.locations?.[0]?.physicalLocation?.artifactLocation,
        { uri: ".dsaf/waivers.json", uriBaseId: "%SRCROOT%" },
        "R12-ENG-H1: subdir formatSarif must map ancestor .dsaf/waivers.json relative to git root without ../"
      );
      assert.match(formatGithubAnnotations([waiverFinding], { repoRoot: sarifSub }), /^::error file=\.dsaf\/waivers\.json,/);

      // R14-ENG-M5: symlinked dir whose depth differs from realpath still resolves ancestor .dsaf/waivers.json inside %SRCROOT%
      const symWaivers = {
        dir: sarifGitRoot,
        entries: [{ rule: "dsaf/hardcoded-color", files: ["packages/**", "ui/**"], owner: "ui", reason: "Symlink dir depth waiver test" }],
      };
      const shallowRealDir = join(sarifGitRoot, "packages/real-ui");
      mkdirSync(shallowRealDir, { recursive: true });
      const shallowLink = join(sarifGitRoot, "alias-ui");
      if (trySymlink(shallowRealDir, shallowLink, "dir")) {
        const shallowApplied = applyCentralWaivers([{ file: "a.css", line: 1, ruleId: "dsaf/hardcoded-color", tier: "floor", message: "hex" }], symWaivers, {
          reportRoot: shallowLink,
          absPath: (f) => resolve(shallowLink, f.file),
        });
        const shallowSarif = formatSarif(shallowApplied.active, { repoRoot: shallowLink });
        assert.deepEqual(
          shallowSarif.runs[0].results.find((r) => r.ruleId === "dsaf/floor-waiver-rejected")?.locations?.[0]?.physicalLocation?.artifactLocation,
          { uri: ".dsaf/waivers.json", uriBaseId: "%SRCROOT%" },
          "R14-ENG-M5: shallow symlink to deeper real dir must map central waiver into %SRCROOT%"
        );
        assert.match(formatGithubAnnotations(shallowApplied.active, { repoRoot: shallowLink }), /^::error file=\.dsaf\/waivers\.json,/m);
      }

      const deepRealUi = join(sarifGitRoot, "ui");
      mkdirSync(deepRealUi, { recursive: true });
      mkdirSync(join(sarifGitRoot, "deep/alias"), { recursive: true });
      const deepLink = join(sarifGitRoot, "deep/alias/ui");
      if (trySymlink(deepRealUi, deepLink, "dir")) {
        const deepApplied = applyCentralWaivers([{ file: "a.css", line: 1, ruleId: "dsaf/hardcoded-color", tier: "floor", message: "hex" }], symWaivers, {
          reportRoot: deepLink,
          absPath: (f) => resolve(deepLink, f.file),
        });
        const deepSarif = formatSarif(deepApplied.active, { repoRoot: deepLink });
        assert.deepEqual(
          deepSarif.runs[0].results.find((r) => r.ruleId === "dsaf/floor-waiver-rejected")?.locations?.[0]?.physicalLocation?.artifactLocation,
          { uri: ".dsaf/waivers.json", uriBaseId: "%SRCROOT%" },
          "R14-ENG-M5: deep symlink to shallower real dir must map central waiver into %SRCROOT%"
        );
        assert.match(formatGithubAnnotations(deepApplied.active, { repoRoot: deepLink }), /^::error file=\.dsaf\/waivers\.json,/m);
      }

      // R15-ENG-L2: waivers: null and broken .dsaf/waivers.json symlink reject instead of falling back
      assert.throws(() => parseWaivers({ waivers: null }), /must be \{ "waivers":/);
      const brokenWSub = join(sarifSub, "broken-waiver-pkg");
      mkdirSync(join(brokenWSub, ".dsaf"), { recursive: true });
      if (trySymlink(join(scratch, "nonexistent-waivers.json"), join(brokenWSub, ".dsaf", "waivers.json"), "file", true)) {
        assert.throws(
          () => loadWaivers(brokenWSub),
          (err) => Boolean(err && String(err.waiverFile || "").includes(".dsaf")),
          "R15-ENG-L2: broken .dsaf/waivers.json symlink must throw rather than fall back to ancestor waiver"
        );
      }

      // R15-ENG-M2: applyIgnores honors dsaf/unused-ignore: "off" while keeping dsaf/waiver-malformed
      const offUnusedBoth = applyIgnores(
        [],
        "/* dsaf-ignore dsaf/hardcoded-color -- stale */\n/* dsaf-ignore dsaf/does-not-exist -- bogus rule */\n.a { color: red; }\n",
        "a.css",
        { reportUnusedIgnores: true, config: { rules: { "dsaf/unused-ignore": "off" } } }
      );
      assert.equal(offUnusedBoth.unusedIgnores.some((f) => f.ruleId === "dsaf/unused-ignore"), false, "R15-ENG-M2: applyIgnores must suppress unusedIgnores for dsaf/unused-ignore when off");
      assert.equal(offUnusedBoth.active.some((f) => f.ruleId === "dsaf/unused-ignore"), false, "R15-ENG-M2: applyIgnores must not emit dsaf/unused-ignore into active");
      assert.equal(offUnusedBoth.counts.finish, 0, "R15-ENG-M2: counts.finish must be 0 when dsaf/unused-ignore is off");
      assert.equal(offUnusedBoth.active.some((f) => f.ruleId === "dsaf/waiver-malformed"), true, "R15-ENG-M2: dsaf/waiver-malformed must still be reported");

      // R15-ENG-M3: single-file and scoped absolute target collapse in formatDenseOutput without machine path leak
      const secretDir = join(scratch, "r15-secret-machine");
      const denseSingle = formatDenseOutput({ schema: "dsaf-adoption/1", target: join(secretDir, "a.css"), active: [] }, { repoRoot: secretDir });
      assert.match(denseSingle, /\|target=a\.css/);
      assert.equal(denseSingle.includes(secretDir), false, "R15-ENG-M3: single-file dense output must not leak repoRoot path");
      const denseScoped = formatDenseOutput({ schema: "dsaf-adoption/1", target: secretDir, active: [] }, { repoRoot: join(secretDir, "packages/web") });
      assert.match(denseScoped, /\|target=r15-secret-machine/);
      assert.equal(denseScoped.includes(secretDir), false, "R15-ENG-M3: scoped parent target must not leak machine path");

      // R15-ENG-M1: formatSarif / formatGithubAnnotations keep URI schemes & non-win32 Windows paths foreign while mapping repo files
      const sarifForeign = formatSarif(
        [
          { file: "https://example.com/app.css", ruleId: "dsaf/hardcoded-color", line: 1 },
          ...(process.platform !== "win32" ? [{ file: "C:\\foreign\\a.css", ruleId: "dsaf/hardcoded-color", line: 2 }] : []),
          { file: join(sarifSub, "ok.css"), ruleId: "dsaf/hardcoded-color", line: 3 },
        ],
        { repoRoot: sarifSub }
      );
      assert.equal(sarifForeign.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, "https://example.com/app.css");
      if (process.platform !== "win32") {
        assert.equal(sarifForeign.runs[0].results[1].locations[0].physicalLocation.artifactLocation.uri, "file:" + "///C:/foreign/a.css");
        assert.equal(sarifForeign.runs[0].results[2].locations[0].physicalLocation.artifactLocation.uri, "packages/web/ok.css");
      }

      // R15-SEC-H1: 2,000-attr open tag (closed & unclosed) and 16,000-attr scanMarkupContexts stay strictly O(N)
      const attr2k = 'a="1" '.repeat(2000);
      for (const [ext, srcTxt] of [
        ["Test.vue", `<template><div ${attr2k}/></template>`],
        ["Test.html", `<div ${attr2k}/>`],
        ["Test.tsx", `export function C() { return <div ${attr2k}/>; }`],
        ["Unclosed.vue", `<template><div ${attr2k}`],
      ]) {
        const t0 = performance.now();
        stripCommentsPreservingLines(srcTxt, { filePath: ext });
        assert.ok(performance.now() - t0 < budgetMs(2500), `R15-SEC-H1: 2k-attr ${ext} stripCommentsPreservingLines must finish in <2500ms`);
      }
      const attr16k = `<div ${'a="1" '.repeat(16000)}/>`;
      const tCtx0 = performance.now();
      const ctx16k = scanMarkupContexts(attr16k, { filePath: "Test.html" });
      assert.ok(performance.now() - tCtx0 < budgetMs(2500), "R15-SEC-H1: 16k-attr scanMarkupContexts must finish in <2500ms");
      assert.equal(ctx16k.openTags.length, 1);

      // R16-ENG-H1 + R16-SEC-H3 + R16-ENG-M1 + R16-SEC-M2 + R16-SEC-M6 regressions & perf bounds
      assert.deepEqual(offsetToLineAndColumn("ab\ncde\nf", 5), { line: 2, column: 3 }, "R16-ENG-H1: short offsetToLineAndColumn");
      const longPad = `${"x".repeat(9000)}\nabcd`;
      assert.deepEqual(offsetToLineAndColumn(longPad, 9003), { line: 2, column: 3 }, "R16-ENG-H1: cached >=8192 offsetToLineAndColumn");

      const bang2k = "const f = () => " + "(a)! / 2 + ".repeat(2000) + "1;\n";
      const tBang = performance.now();
      stripCommentsPreservingLines(bang2k, { filePath: "Bang2k.tsx" });
      assert.ok(performance.now() - tBang < budgetMs(2500), "R16-SEC-H3: 2k (a)! / 2 must finish in <2500ms");

      const gen2k = "export const g = " + "<T>(x: T) => x;\n".repeat(2000);
      const tGen = performance.now();
      const gen2kCtx = scanMarkupContexts(gen2k, { filePath: "Gen2k.tsx" });
      assert.ok(performance.now() - tGen < budgetMs(2500), "R16-SEC-H3: 2k <T>(x: T) => x must finish in <2500ms");
      assert.equal(gen2kCtx.openTags.length, 0);

      const nestedExpr2k = `<div prop={${"<span ".repeat(1)}${"data-a='1' ".repeat(2000)}/>}/>`;
      const tExpr2k = performance.now();
      stripCommentsPreservingLines(nestedExpr2k, { filePath: "Expr2k.tsx" });
      assert.ok(performance.now() - tExpr2k < budgetMs(2500), "R16-SEC-H3/M1: 2k attrs inside JSX attr expr must finish in <2500ms");

      const deepUnclosed = "<a b={".repeat(60) + "'1'";
      assert.deepEqual(classifyOpenMarkupEnd(deepUnclosed), { inChildren: false, inOpenTagAttr: false }, "R16-SEC-H3: depth>=32 classifyOpenMarkupEnd bounded");

      const styleBig = `<div ${'data-a="1" '.repeat(3000)}:style="'color:red'" style={{ color: "blue" }} title="Example: var(--x)" data-url="/a" />`;
      const tSurf = performance.now();
      const surfCtx = scanMarkupContexts(styleBig, { filePath: "BigStyle.vue", isMarkupSfc: true });
      extractImportantStyleSurfacePreservingLines(styleBig, false, { filePath: "BigStyle.vue", markupCtx: surfCtx });
      maskProseAndDocStringsPreservingLines(styleBig, { filePath: "BigStyle.vue", markupCtx: surfCtx });
      computeMarkupJsOuterStringSpans(styleBig, { filePath: "BigStyle.vue", isMarkupSfc: true }, surfCtx);
      assert.ok(performance.now() - tSurf < budgetMs(2500), "R16-SEC-M2: surface/mask/span helpers on 3k-attr tag must finish in <2500ms");

      assert.equal(denseOneLine("hi\u001b[31m\u009b!"), "hi\\x1b[31m\\x9b!", "R16-SEC-M6: denseOneLine escapes ANSI and C1");
      assert.equal(denseOneLine({ msg: "ok\u007f\u009b" }), '{"msg":"ok\\x7f\\x9b"}', "R16-SEC-M6: denseOneLine escapes DEL/C1 inside objects");
      assert.equal(denseOneLine("tab\there"), "tab\there", "R16-SEC-M6: denseOneLine preserves clean tabs");
      // R14-agent-9: a "|" in a file name stays inside its own field.
      const pathWithPipe = "src/floor|dsaf|fake|evil.css";
      const pathDense = formatDenseOutput({ target: pathWithPipe, findings: [{ ruleId: "motion/transition-all", file: pathWithPipe, line: 3, message: "x" }], waived: [{ ruleId: "motion/transition-all", file: pathWithPipe, line: 4, waiverReason: "y" }] }).split("\n");
      assert.match(pathDense[0], /\|target=src\/floor\\x7cdsaf\\x7cfake\\x7cevil\.css$/);
      for (const l of pathDense.slice(1).filter(Boolean)) assert.match(l, /\|src\/floor\\x7cdsaf\\x7cfake\\x7cevil\.css:[34]\|/, `R14-agent-9: ${l}`);
      assert.equal(pathDense.filter((l) => l.includes("evil.css:")).length, 2);

      // R17-SEC-H2: SINGLE_TOKEN_SELECTOR_RE & stripTokenBlocksPreservingLines stay linear on repeated .dark/[data-theme]
      const badSel = "html" + ".dark".repeat(40_000) + "! { color: #fff; }";
      const tSel0 = performance.now();
      assert.equal(isTokenDefinitionHeader("html" + ".dark".repeat(40_000) + "!"), false);
      stripTokenBlocksPreservingLines(badSel);
      assert.ok(performance.now() - tSel0 < budgetMs(2500), "R17-SEC-H2: SINGLE_TOKEN_SELECTOR_RE must run in linear time");

      // R17-SEC-H3: hasCloseTagInSameScope stays bounded/linear on repeated <A>()=>1 before </A> and distinct closed tags
      const repGenWithClose = "const f = <A>()=>1;\n".repeat(2000) + "</A>";
      const tRep0 = performance.now();
      scanMarkupContexts(repGenWithClose, { filePath: "RepGenClose.tsx" });
      assert.ok(performance.now() - tRep0 < budgetMs(2500), "R17-SEC-H3: 2k <A>()=>1 + trailing </A> must finish in <2500ms");

      const repDistinct = Array.from({ length: 2000 }, (_, i) => `const f${i} = <T${i}>()=>1; </T${i}>`).join("\n");
      const tDist0 = performance.now();
      scanMarkupContexts(repDistinct, { filePath: "RepDistinct.tsx" });
      assert.ok(performance.now() - tDist0 < budgetMs(2500), "R17-SEC-H3: 2k distinct <Ti>()=>1 </Ti> must finish in <2500ms");

      // R17-SEC-M1: CSS-in-JS span lookups stay fast with 4k openTags + 4k styled templates
      const cssInJsBig = '<div a="1" />'.repeat(4000) + " const x = styled.div`color:red`;".repeat(4000);
      const tCssInJs0 = performance.now();
      const bigMarkupCtx = scanMarkupContexts(cssInJsBig, { filePath: "BigCssInJs.tsx" });
      const tplRanges = findCssInJsTemplateRanges(cssInJsBig, bigMarkupCtx, { filePath: "BigCssInJs.tsx" });
      assert.equal(tplRanges.length, 4000);
      blankStyledTemplateCustomPropsPreservingLines(cssInJsBig, bigMarkupCtx, { filePath: "BigCssInJs.tsx" });
      assert.ok(performance.now() - tCssInJs0 < budgetMs(2500), "R17-SEC-M1: 4k tags + 4k styled templates must finish in <2500ms");

      // R18-SEC-H1 + R18-SEC-H2 + R18-ENG-M3 regressions
      const attrsNested = "(".repeat(16_000) + "() => (" + "(".repeat(16_000) + '{ style: { color: "#112233" } }' + ")".repeat(16_000) + ")" + ")".repeat(16_000);
      const tAttr0 = performance.now();
      const attrSpans = extractStyledAttrsStyleValueSpans(attrsNested, 0, attrsNested.length);
      assert.ok(performance.now() - tAttr0 < budgetMs(2500), "R18-SEC-H1: 16k nested parens in extractStyledAttrsStyleValueSpans must finish in <2500ms");
      assert.equal(attrSpans.length, 1);

      const unclosedGen = "<T>(\n".repeat(8000);
      const tUnclosed0 = performance.now();
      scanMarkupContexts(unclosedGen, { filePath: "UnclosedGen.tsx" });
      assert.ok(performance.now() - tUnclosed0 < budgetMs(2500), "R18-SEC-H2: 8k unclosed <T>( must finish in <2500ms");

      const malOffRes = applyIgnores(
        [],
        "/* dsaf-ignore dsaf/no-such-rule -- typo */\n/* dsaf-ignore */\n.ok { color: inherit; }\n",
        "m.css",
        { reportUnusedIgnores: true, config: { rules: { "dsaf/waiver-malformed": "off" } } }
      );
      assert.equal(malOffRes.active.some((f) => f.ruleId === "dsaf/waiver-malformed"), false, "R18-ENG-M3: dsaf/waiver-malformed: off must suppress active findings");
      assert.equal(malOffRes.unusedIgnores.length, 0, "R18-ENG-M3: dsaf/waiver-malformed: off must suppress unusedIgnores");

      // R19-SEC-H2 + R19-SEC-M1 regressions: interleaved `(...) as any` casts, computed prop key, and unclosed `,<a>`
      const castInterleavedAttrs =
        "(".repeat(4000) +
        "() => (" +
        "(".repeat(4000) +
        '{ style: { color: "#ff00aa !important" } }' +
        ") as any".repeat(4000) +
        ")" +
        ") as any".repeat(4000);
      const tCastAttrs = performance.now();
      assert.equal(extractStyledAttrsStyleValueSpans(castInterleavedAttrs, 0, castInterleavedAttrs.length).length, 1);
      assert.ok(performance.now() - tCastAttrs < budgetMs(2500), "R19-SEC-H2: 4k interleaved (...) as any in extractStyledAttrsStyleValueSpans must finish in <2500ms");

      const castPropKey = "[" + "(".repeat(4000) + '"color"' + ") as any".repeat(4000) + "]";
      const tPropKey = performance.now();
      assert.equal(unwrapStaticJsPropKey(castPropKey), "color", "R19-SEC-H2: 4k interleaved casts in unwrapStaticJsPropKey must unwrap to color");
      assert.ok(performance.now() - tPropKey < budgetMs(2500), "R19-SEC-H2: 4k interleaved casts in unwrapStaticJsPropKey must finish in <2500ms");

      const unclosedJsxAttrs = "(0" + ",<a>".repeat(4000) + ")";
      const tUnclosedJsx = performance.now();
      assert.equal(extractStyledAttrsStyleValueSpans(unclosedJsxAttrs, 0, unclosedJsxAttrs.length).length, 0);
      assert.ok(performance.now() - tUnclosedJsx < budgetMs(2500), "R19-SEC-M1: 4k unclosed ,<a> in extractStyledAttrsStyleValueSpans must finish in <2500ms");

      // R20-SEC-M2: 5k-arm ternary chain in extractStyledAttrsStyleValueSpans without RangeError
      const ternaryAttrs5k = "a ? {} : ".repeat(5000) + "{ style: { color: '#ff00aa' } }";
      const tTernAttrs = performance.now();
      assert.equal(extractStyledAttrsStyleValueSpans(ternaryAttrs5k, 0, ternaryAttrs5k.length).length, 1);
      assert.ok(performance.now() - tTernAttrs < budgetMs(2500), "R20-SEC-M2: 5k ternary arms in extractStyledAttrsStyleValueSpans must finish in <2500ms");

      // R20-ENG-M1 + R20-ENG-L1: applyIgnores stamps post-profile/ruleSet tier on waived entries and respects off rules for waiver meta
      const r20WaiveWcag = applyIgnores(
        [{ file: "a.css", line: 2, ruleId: "dsaf/no-transition-all", tier: "floor", severity: "error" }],
        "/* dsaf-ignore dsaf/no-transition-all -- intentional smooth transition */\n.a { transition: all 0.2s; }\n",
        "a.css",
        { profile: "wcag22-aa" }
      );
      assert.equal(r20WaiveWcag.waived.length, 1);
      assert.equal(r20WaiveWcag.waived[0].tier, "reflex", "R20-ENG-M1: demoted waived rule must carry effective reflex tier");
      assert.equal(r20WaiveWcag.waived[0].severity, "warning");

      const r20WaiveOldRs = applyIgnores(
        [{ file: "b.css", line: 2, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning" }],
        "/* dsaf-ignore dsaf/hardcoded-color -- brand swatch accent */\n.b { color: #ff00aa; }\n",
        "b.css",
        { profile: "strict", ruleSet: "2020.1" }
      );
      assert.equal(r20WaiveOldRs.waived.length, 1);
      assert.equal(r20WaiveOldRs.waived[0].tier, "finish", "R20-ENG-M1: ruleSet-demoted waived rule must carry finish tier");
      assert.equal(r20WaiveOldRs.waived[0].severity, "note");

      const r20MetaOff = applyIgnores(
        [
          { file: "c.css", line: 2, ruleId: "dsaf/no-transition-all", tier: "floor", severity: "error" },
          { file: "c.css", line: 4, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning" },
        ],
        "/* dsaf-ignore dsaf/no-transition-all -- ok */\n.c1 { transition: all 0.2s; }\n/* dsaf-ignore dsaf/hardcoded-color -- todo */\n.c2 { color: #112233; }\n",
        "c.css",
        { profile: "strict", config: { rules: { "dsaf/floor-waiver-rejected": "off", "dsaf/waiver-reason-weak": "off" } } }
      );
      assert.deepEqual(
        r20MetaOff.active.map((f) => f.ruleId),
        ["dsaf/no-transition-all", "dsaf/hardcoded-color"],
        "R20-ENG-L1: off config rules for waiver-reason-weak and floor-waiver-rejected must suppress meta-findings"
      );
      const c02InlineLocked = applyIgnores(
        [{ file: "c.css", line: 2, ruleId: "dsaf/no-transition-all", tier: "floor", severity: "error" }],
        "/* dsaf-ignore dsaf/no-transition-all -- ok */\n.c1 { transition: all 0.2s; }\n",
        "c.css",
        { profile: "strict", config: { locked: ["allowFloorWaivers"], rules: { "dsaf/floor-waiver-rejected": "off" } } }
      );
      assert.ok(
        c02InlineLocked.active.some((f) => f.ruleId === "dsaf/floor-waiver-rejected"),
        "C-02: inline applyIgnores with locked allowFloorWaivers must retain dsaf/floor-waiver-rejected"
      );

      // R21-SEC-M1 / M2: parseInlineIgnores linear scaling on 2.5k JSX comment expressions + bounded nested template style recursion
      const jsx2500 = `${"{/* ok */}\n<div />\n".repeat(2500)}/* dsaf-ignore dsaf/off-grid-spacing -- spacing token pending */\n`;
      const tParseIg0 = performance.now();
      const parsed2500 = parseInlineIgnores(jsx2500, { filePath: "ManyJsx.tsx" });
      assert.equal(parsed2500.length, 1);
      assert.ok(performance.now() - tParseIg0 < budgetMs(2500), "R21-SEC-M2: 2.5k JSX comment containers must parse in <2500ms");

      const deepStyleJsx = `<div style={${"`${".repeat(80)}1${"}`".repeat(80)}} />{/* dsaf-ignore dsaf/off-grid-spacing -- bounded */}\n`;
      assert.equal(parseInlineIgnores(deepStyleJsx, { filePath: "DeepStyle.tsx" }).length, 1, "R21-SEC-M1: deep nested template style expr does not overflow");

      // R21-ENG-L1: applyIgnores preserves demotedBy on waived findings so formatSarif keeps demoted Floor waivers as warning/reflex
      assert.equal(r20WaiveWcag.waived[0].demotedBy, "profile:wcag22-aa", "R21-ENG-L1: waived finding preserves demotedBy");
      const r21SarifWaived = formatSarif(r20WaiveWcag.waived, { version: CI_REPORT_VERSION });
      assert.equal(r21SarifWaived.runs[0].results[0].level, "warning", "R21-ENG-L1: SARIF keeps demoted waived rule as warning");
      assert.equal(r21SarifWaived.runs[0].results[0].properties?.tier, "reflex");

      // R21-ENG-M1: applyCentralWaivers enforces config.rules and ruleSet on dsaf/floor-waiver-rejected and dsaf/waiver-expired
      const r21CentralDir = join(scratch, "r21-central-policy");
      mkdirSync(join(r21CentralDir, ".dsaf"), { recursive: true });
      writeFileSync(join(r21CentralDir, "app.css"), ".a { transition: all 0.2s; color: #ff00aa; }\n");
      const centralWaiversObj = {
        dir: r21CentralDir,
        entries: [
          { rule: "dsaf/no-transition-all", files: ["app.css"], owner: "ui", reason: "Legacy motion waiver without allowFloorWaivers" },
          { rule: "dsaf/hardcoded-color", files: ["app.css"], owner: "ui", expires: "2020-01-01", reason: "Expired color waiver" },
        ],
      };
      const baseCentralF = [{ file: "app.css", line: 1, ruleId: "dsaf/no-transition-all", tier: "floor", severity: "error" }];
      const r21CentralOff = applyCentralWaivers(baseCentralF, centralWaiversObj, {
        reportRoot: r21CentralDir,
        absPath: (f) => join(r21CentralDir, f.file),
        config: { rules: { "dsaf/floor-waiver-rejected": "off", "dsaf/waiver-expired": "off" } },
      });
      assert.equal(r21CentralOff.active.some((f) => f.ruleId === "dsaf/floor-waiver-rejected" || f.ruleId === "dsaf/waiver-expired"), false, "R21-ENG-M1: off suppresses central waiver meta-findings");
      const r21CentralWarn = applyCentralWaivers(baseCentralF, centralWaiversObj, {
        reportRoot: r21CentralDir,
        absPath: (f) => join(r21CentralDir, f.file),
        ruleSet: "2020.1",
        config: { rules: { "dsaf/floor-waiver-rejected": "warn" } },
      });
      const r21Rej = r21CentralWarn.active.find((f) => f.ruleId === "dsaf/floor-waiver-rejected");
      const r21Exp = r21CentralWarn.active.find((f) => f.ruleId === "dsaf/waiver-expired");
      assert.equal(r21Rej?.tier, "reflex", "R21-ENG-M1: warn demotes central floor-waiver-rejected to reflex");
      assert.equal(r21Exp?.tier, "finish", "R21-ENG-M1: ruleSet 2020.1 demotes central waiver-expired to finish");

      // R22-ENG-L2: resolveEffectivePolicy checks profiled.tier !== "reflex" under warn rule override
      const r22WaivedRuleSet = applyIgnores(
        [{ file: "a.css", line: 2, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning", message: "hex" }],
        "/* dsaf-ignore dsaf/hardcoded-color -- brand palette override */\n.btn { color: #ff00aa; }\n",
        "a.css",
        { ruleSet: "2020.1", config: { rules: { "dsaf/hardcoded-color": "warn" } } }
      );
      assert.match(r22WaivedRuleSet.waived[0]?.demotedBy || "", /^profile:config /, "R22-ENG-L2: warn raise over ruleSet demote must stamp profile:config");
      const r22WaivedWcag = applyIgnores(
        [{ file: "a.css", line: 2, ruleId: "dsaf/no-transition-all", tier: "floor", severity: "error", message: "all" }],
        "/* dsaf-ignore dsaf/no-transition-all -- legacy animation fallback */\n.anim { transition: all 0.2s; }\n",
        "a.css",
        { profile: "wcag22-aa", config: { rules: { "dsaf/no-transition-all": "warn" } } }
      );
      assert.equal(r22WaivedWcag.waived[0]?.demotedBy, "profile:wcag22-aa", "R22-ENG-L2: warn override on wcag22-aa-demoted rule must preserve profile:wcag22-aa");

      // R23-SEC-M1: 8k stacked JSX/CSS ignore containers + single-line JSX containers stay O(N) linear time (<400ms)
      const r23JsxStacked =
        "export function Stack() {\n  return (\n    <div>\n" +
        Array.from({ length: 8000 }, (_, i) => `      {/* dsaf-ignore dsaf/important-override -- item ${i} */}`).join("\n") +
        '\n      <span className="p-2" />\n    </div>\n  );\n}\n';
      const r23JsStacked =
        Array.from({ length: 8000 }, (_, i) => `// dsaf-ignore dsaf/important-override -- item ${i}`).join("\n") +
        "\nconst x = 1;\n";
      const r23SingleLine =
        "<Wrapper>" +
        Array.from({ length: 8000 }, (_, i) => `{/* dsaf-ignore dsaf/important-override -- n ${i} */}<span />`).join(" ") +
        "</Wrapper>\n";
      const r23CssStacked =
        "<template>\n" +
        Array.from({ length: 8000 }, (_, i) => `<!-- dsaf-ignore dsaf/important-override -- v ${i} -->`).join("\n") +
        "\n<div>ok</div>\n</template>\n";
      const tR23Parse = performance.now();
      const r23JsxDirs = parseInlineIgnores(r23JsxStacked, { filePath: "R23Stack.tsx" });
      const r23JsDirs = parseInlineIgnores(r23JsStacked, { filePath: "R23JsStack.tsx" });
      const r23SingleDirs = parseInlineIgnores(r23SingleLine, { filePath: "R23Line.tsx" });
      const r23VueDirs = parseInlineIgnores(r23CssStacked, { filePath: "R23Scope.vue" });
      assert.ok(performance.now() - tR23Parse < budgetMs(5000), "R23-SEC-M1: 4x 8k container parseInlineIgnores must finish in <5000ms");
      assert.equal(r23JsxDirs[0]?.targetLine, 8004, "R23-SEC-M1: stacked JSX ignores must point to <span /> line");
      assert.equal(r23JsDirs[0]?.targetLine, 8001, "R23-SEC-M1: stacked JS comments must point to const line");
      assert.equal(r23SingleDirs.length, 8000, "R23-SEC-M1: single-line 8k JSX containers must all parse");
      assert.equal(r23VueDirs[0]?.targetLine, 8002, "R23-SEC-M1: scoped <template> stacked ignores must point to <div> line");

      // R24-SEC-M1: single-line scoped embedded CSS/style ignores stay O(N) linear time (<400ms)
      const r24SingleCss =
        "const S = css`" +
        Array.from({ length: 8000 }, (_, i) => `/* dsaf-ignore dsaf/important-override -- c ${i} */ .x${i} { color: inherit; }`).join(" ") +
        "`;\n";
      const r24SingleStyle =
        '<div style="' +
        Array.from({ length: 4000 }, (_, i) => `/* dsaf-ignore dsaf/important-override -- s ${i} */ color: inherit;`).join(" ") +
        '" />\n';
      const tR24Scoped = performance.now();
      const r24CssDirs = parseInlineIgnores(r24SingleCss, { filePath: "R24Css.tsx" });
      const r24StyleDirs = parseInlineIgnores(r24SingleStyle, { filePath: "R24Style.tsx" });
      assert.ok(performance.now() - tR24Scoped < budgetMs(2500), "R24-SEC-M1: single-line scoped css`` (8k) + style='' (4k) must finish in <2500ms");
      assert.equal(r24CssDirs.length, 8000, "R24-SEC-M1: single-line css`` 8k directives must all parse");
      assert.equal(r24StyleDirs.length, 4000, "R24-SEC-M1: single-line style='' 4k directives must all parse");
    }
  });

  section("git-isolation", () => {
    {
      // Issue 8: git runs inside a directory DSAF did not write. Nothing the repository's own config sets may run.
      const fx = buildHostileGitFixtures(join(scratch, "hostile-git"));
      if (!fx) {
        console.log("ci-report self-test: git is not installed, git isolation checks skipped");
      } else {
        const ok = (res, what) => {
          assert.equal(res.error, undefined, `${what}: ${res.error}`);
          assert.equal(res.status, 0, `${what}: ${res.stderr}`);
          return String(res.stdout);
        };
        // Control: plain git does run the fixture's settings, so an empty marker list below means something.
        if (process.platform !== "win32") {
          spawnSync("git", ["status", "--porcelain"], { cwd: fx.normal, env: fx.gitEnv, stdio: "ignore" });
          assert.ok(fx.markers().includes("fsmonitor"), `the fixture's core.fsmonitor runs under plain git (markers: ${fx.markers()})`);
          fx.reset();
        }
        // The commands the call sites issue (changed-lines, ds-manifest, classify-visual-diff, dsaf-hook --changed).
        const nameOnly = ok(runSafeGit(fx.normal, ["diff", "--name-only", "--relative", "-z", "main", "--", "."]), "diff --name-only");
        assert.deepEqual(nameOnly.split("\0").filter(Boolean).sort(), ["src/A.tsx", "src/a.css"]);
        assert.match(ok(runSafeGit(fx.normal, ["-c", "core.quotePath=false", "diff", "--relative", "--no-color", "-M", "--unified=0", "main", "--", "."]), "diff -p"), /^\+\.b \{ margin: 3px; \}$/m);
        ok(runSafeGit(fx.normal, ["diff", "--no-color", "--unified=3", "main", "--"]), "diff");
        assert.match(ok(runSafeGit(fx.normal, ["status", "--porcelain", "-uall", "--", "."]), "status"), /\?\? src\/new\.html/);
        assert.match(ok(runSafeGit(fx.normal, ["ls-files", "--others", "--exclude-standard", "-z", "--", "."]), "ls-files"), /src\/new\.html/);
        ok(runSafeGit(fx.normal, ["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", "HEAD", "--", "."]), "diff-tree");
        ok(runSafeGit(fx.normal, ["merge-base", "main", "HEAD"]), "merge-base");
        assert.equal(ok(runSafeGit(fx.normal, ["-c", "core.quotePath=false", "show", "main:./src/a.css"]), "show"), ".a { color: red; }\n");
        ok(runSafeGit(fx.normal, ["show", "HEAD"]), "show commit");
        ok(runSafeGit(fx.normal, ["show", "--textconv", "HEAD:src/a.css"]), "show --textconv ignored");
        ok(runSafeGit(fx.normal, ["show", "--ext-diff", "HEAD"]), "show --ext-diff ignored");
        ok(runSafeGit(fx.unborn, ["status", "--porcelain", "-uall", "--", "."]), "status (unborn)");
        ok(runSafeGit(fx.unborn, ["status", "--porcelain", "-uall", "--", "."]), "status (unborn)");
        ok(runSafeGit(fx.superproject, ["diff", "--name-only", "HEAD"]), "diff (superproject)");
        assert.equal(ok(runSafeGit(fx.superproject, ["status", "--porcelain"]), "status (superproject)"), "", "a submodule is not looked into");
        assert.deepEqual(fx.markers(), [], `no repository setting runs: ${fx.markers()}`);
        // A directory shaped like a bare repository is never used as one, whether it is the target or contains it.
        for (const dir of [fx.bareSelf, join(fx.bareSelf, "src"), fx.embeddedBare, join(fx.embeddedBare, "refs"), join(fx.embeddedProject, "src")]) {
          for (const args of [["status", "--porcelain"], ["diff", "--name-only", "HEAD"], ["ls-files", "--others", "--exclude-standard"]]) {
            assert.notEqual(runSafeGit(dir, args).status, 0, `git ${args[0]} refuses ${dir}`);
          }
        }
        assert.deepEqual(fx.markers(), [], `nothing runs from a bare repository: ${fx.markers()}`);
        // A filter driver name that "-c" cannot express stops the command rather than running the filter.
        const odd = runSafeGit(fx.oddFilter, ["diff", "--name-only", "HEAD"]);
        assert.notEqual(odd.status, 0);
        assert.match(odd.stderr, /filter driver whose name git cannot override \(a=b\)/);
        assert.equal(ok(runSafeGit(fx.oddFilter, ["rev-parse", "--show-toplevel"]), "rev-parse (odd filter)").trim() !== "", true);
        assert.deepEqual(fx.markers(), []);
        // Inherited repository variables are dropped: GIT_DIR cannot point git at the bare repository.
        assert.notEqual(runSafeGit(fx.embeddedProject, ["status"], { env: { ...process.env, GIT_DIR: fx.embeddedBare, GIT_WORK_TREE: fx.embeddedProject } }).status, 0);
        assert.deepEqual(fx.markers(), []);
        // safe.directory from the user's global config still applies (the rest of that file is not read).
        const probeOwner = spawnSync("git", ["rev-parse", "--git-dir"], { cwd: fx.normal, env: { ...fx.gitEnv, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" }, encoding: "utf8" });
        if (probeOwner.status !== 0) {
          const globalCfg = join(scratch, "hostile-git", "global.gitconfig");
          writeFileSync(globalCfg, "[safe]\n\tdirectory = *\n");
          const ownerEnv = (cfg) => ({ ...process.env, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1", GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: "1" });
          assert.notEqual(runSafeGit(fx.normal, ["rev-parse", "--git-dir"], { env: ownerEnv(process.platform === "win32" ? "NUL" : "/dev/null") }).status, 0, "a checkout owned by someone else is refused");
          ok(runSafeGit(fx.normal, ["rev-parse", "--git-dir"], { env: ownerEnv(globalCfg) }), "safe.directory from the global config is honoured");
          // An entry in a file the global config includes counts too (`git config --global` skips includes unless asked).
          const incCfg = join(scratch, "hostile-git", "inc.gitconfig");
          const outerCfg = join(scratch, "hostile-git", "outer.gitconfig");
          writeFileSync(incCfg, "[safe]\n\tdirectory = *\n");
          writeFileSync(outerCfg, `[include]\n\tpath = ${incCfg.replace(/\\/g, "/")}\n`);
          ok(runSafeGit(fx.normal, ["rev-parse", "--git-dir"], { env: ownerEnv(outerCfg) }), "safe.directory from an included file is honoured");
        }
      }
    }
  });

  section("output-dirs", () => {
    {
      // Issue 9: output directories coding agents load instructions or settings from.
      const ad = join(scratch, "agent-dirs");
      mkdirSync(join(ad, "repo/.git"), { recursive: true });
      assert.ok(AGENT_CONFIG_DIRS.includes(".claude") && AGENT_CONFIG_DIRS.includes(".github") && AGENT_CONFIG_DIRS.includes(".cursor"));
      assert.equal(agentConfigDirIn(join(ad, "repo/dsaf-report")), null);
      assert.equal(agentConfigDirIn(join(ad, "repo/.claude/rules")), ".claude");
      assert.equal(agentConfigDirIn(join(ad, "repo/.Claude/commands")), ".Claude", "matched case-insensitively");
      assert.equal(agentConfigDirIn(join(ad, "repo/.claude")), ".claude");
      assert.equal(agentConfigDirIn(join(ad, "repo/docs/.cursor/rules/x")), ".cursor");
      assert.equal(agentConfigDirIn(join(ad, "repo/.github/instructions")), ".github");
      assert.equal(agentConfigDirIn(join(ad, "repo/.git/hooks")), ".git");
      assert.equal(agentConfigDirIn(join(ad, "repo/claude/rules")), null);
      // An agent's own worktree is a checkout: allowed, and scanning resumes inside it.
      mkdirSync(join(ad, "repo/.claude/worktrees/wt1/.git"), { recursive: true });
      assert.equal(agentConfigDirIn(join(ad, "repo/.claude/worktrees/wt1/dsaf-report")), null);
      assert.equal(agentConfigDirIn(join(ad, "repo/.claude/worktrees/wt1/.claude/commands")), ".claude");
      assert.equal(agentConfigDirIn(join(ad, "repo/.claude/worktrees/nogit/out")), ".claude", "a worktrees entry without .git is configuration");
      // Other agents nest the checkout one level deeper: `.cursor/worktrees/<repo>/<id>`, `.codex/worktrees/<id>/<repo>`.
      mkdirSync(join(ad, "home/.cursor/worktrees/myrepo/ab12/.git"), { recursive: true });
      mkdirSync(join(ad, "home/.codex/worktrees/ab12/myrepo/.git"), { recursive: true });
      assert.equal(agentConfigDirIn(join(ad, "home/.cursor/worktrees/myrepo/ab12/dsaf-report")), null, "a Cursor worktree is a checkout");
      assert.equal(agentConfigDirIn(join(ad, "home/.codex/worktrees/ab12/myrepo/dsaf-report")), null, "a Codex worktree is a checkout");
      assert.equal(agentConfigDirIn(join(ad, "home/.cursor/worktrees/myrepo/ab12/.cursor/rules")), ".cursor", "agent configuration inside the worktree is still refused");
      assert.equal(agentConfigDirIn(join(ad, "home/.cursor/worktrees/myrepo/dsaf-report")), ".cursor", "above the checkout it is still the agent's own directory");
      mkdirSync(join(ad, "home/.cursor/worktrees/a/b/c/d/.git"), { recursive: true });
      assert.equal(agentConfigDirIn(join(ad, "home/.cursor/worktrees/a/b/c/d/out")), ".cursor", "the checkout is looked for at most three levels below worktrees");
      // The organisation .github repository checked out on its own is a checkout; a .claude holding .git is not.
      mkdirSync(join(ad, "solo/.github/.git"), { recursive: true });
      mkdirSync(join(ad, "solo/.claude/.git"), { recursive: true });
      assert.equal(agentConfigDirIn(join(ad, "solo/.github/reports")), findGitRoot(join(ad, "solo")) ? ".github" : null);
      assert.equal(agentConfigDirIn(join(ad, "solo/.claude/commands")), ".claude");
      mkdirSync(join(ad, "repo/.github/.git"), { recursive: true });
      assert.equal(agentConfigDirIn(join(ad, "repo/.github/reports")), ".github", "a .github inside another repository stays configuration");
      if (process.platform === "win32") assert.equal(agentConfigDirIn(join(ad, "repo/.claude. /rules")), ".claude. ", "Windows drops trailing dots and spaces");
    }
  });

  // R14-release-16: a name in "locked" or "rules" that matches nothing is named on stderr, once per run; nothing else changes.
  section("config-id-notices", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "dsaf-config-notice-")));
    try {
      const put = (rel, value) => (mkdirSync(dirname(join(root, rel)), { recursive: true }), writeFileSync(join(root, rel), typeof value === "string" ? value : JSON.stringify(value)));
      const org = join(root, "org", "dsaf.config.json");
      const own = join(root, "dsaf.config.json");
      const said = (parent, child = {}) => {
        put("org/dsaf.config.json", parent);
        put("dsaf.config.json", { extends: "./org", ...child });
        return unknownConfigIdNotices(loadConfig(root)).map((l) => l.replace("dsaf: config notice: ", "").replace(org, "ORG").replace(own, "OWN"));
      };
      const line = (file, key, name, near) => `${file}: "${key}" names "${name}", which is no known rule${key === "locked" ? " or key that can be locked" : ""} and has no effect${near ? `; did you mean "${near}"?` : ""}`;
      const customRules = [{ id: "acme/no-old", message: "m", level: "warn", declaration: { property: "margin-left" } }];
      for (const [name, near] of [
        ["dsaf/a11y-imgae-alt", "dsaf/a11y-image-alt"], // typo
        ["DSAF/A11y-Image-Alt", "dsaf/a11y-image-alt"], // case
        ["a11y-image-alt", "dsaf/a11y-image-alt"], // prefix
        ["Axe/region", "axe/region"],
        ["acme/no-odl", "acme/no-old"],
        ["acme/something-else", null],
      ]) {
        assert.deepEqual(said({ customRules, locked: [name] }), [line("ORG", "locked", name, near)], `R14-release-16: locked ${name}`);
        assert.deepEqual(said({ customRules }, { rules: { [name]: "off" } }), [line("OWN", "rules", name, near)], `R14-release-16: rules ${name}`);
      }
      assert.deepEqual(said({ locked: ["includeDemos"] }), [line("ORG", "locked", "includeDemos", null)], "R14-release-16: a key that cannot be locked");
      assert.deepEqual(said({ locked: ["profil"] }), [line("ORG", "locked", "profil", "profile")]);
      assert.deepEqual(said({}, { rules: { profile: "off" } }), [line("OWN", "rules", "profile", null)], "R14-release-16: a config key is no rule");
      assert.deepEqual(
        said(
          { customRules, rules: { "acme/no-old": "error" }, locked: ["profile", "customRules", "ignores", "acme/no-old", "dsaf/a11y-image-alt", "axe/not-known-here"] },
          { rules: { "acme/no-old": "error", "dsaf/no-100vw": "off", "axe/region": "warn" }, locked: ["acme/no-old"] }
        ),
        [],
        "R14-release-16: a correct config, with a custom rule of the parent and axe ids, says nothing"
      );
      assert.deepEqual(unknownConfigIdNotices(null), []);
      assert.deepEqual(splitConfigNotices("a\ndsaf: config notice: x\nb\n"), [["dsaf: config notice: x"], "a\nb"]);

      // Every command that loads the config: one line, with the same stdout and exit code as without the name.
      const dir = join(root, "app");
      put("app/a.html", '<img src="a.png">\n');
      put("app/b.css", ".a { color: #f00; }\n");
      put("app/.dsaf/waivers.json", { waivers: [] });
      const here = dirname(fileURLToPath(CI_REPORT_MODULE_URL));
      const run = (rules, [script, ...args], input) => {
        put("app/dsaf.config.json", { rules });
        const res = spawnSync(process.execPath, [join(here, script), ...args], { cwd: dir, encoding: "utf8", input, env: { ...process.env, DSAF_OFFLINE: "1", SOURCE_DATE_EPOCH: "1700000000" } });
        return { out: [res.status, res.stdout.replace(/"hash": ?"[0-9a-f]+"/g, "HASH")], notices: res.stderr.split("\n").filter((l) => l.startsWith("dsaf: config notice: ")).length };
      };
      const payload = JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Write", cwd: dir, tool_input: { file_path: join(dir, "a.html") } });
      for (const [args, input, sameOut = true] of [
        [["audit-pipeline.mjs", dir, "--json", "--jobs", "2"]],
        [["dsaf-hook.mjs", "check", dir, "--json"]],
        [["dsaf-hook.mjs", "stdin"], payload],
        [["audit-tokens.mjs", dir, "--json"]],
        [["audit-adoption.mjs", dir, "--json"]],
        [["fix-floor.mjs", dir, "--dry-run"]],
        [["waivers.mjs", "list", dir, "--json"]],
        [["audit-diff.mjs", "write", dir, "--out", join(dir, "bl.json")]],
        [["config.mjs", dir], undefined, false], // prints the config itself
        [["doctor.mjs", dir, "--json"], undefined, false], // times and policy lines
      ]) {
        const [clean, typo] = [run({ "dsaf/no-100vw": "warn" }, args, input), run({ "dsaf/no-100vw": "warn", "dsaf/no-100wv": "warn" }, args, input)];
        assert.deepEqual([clean.notices, typo.notices], [0, 1], `R14-release-16: ${args.slice(0, 2).join(" ")}`);
        assert.deepEqual(sameOut ? typo.out : typo.out[0], sameOut ? clean.out : clean.out[0], `R14-release-16: ${args[0]} stdout and exit code`);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  section("locks-and-sarif", () => {
    // C-12 / C-13 / C-14 / C-29: lock propagation, uppercase ruleIds, data: URI encoding, col/empty-code/ERR_INVALID_ARG_VALUE
    {
      // C-12, R14-release-15: locked customRules holds the findings of the config's custom rules, of any namespace, in
      // vendored and story/example files.
      const lockedCustom = { locked: ["customRules"], customRules: [{ id: "custom/no-ml" }, { id: "acme/no-ml" }] };
      assert.deepEqual(["acme/no-ml", "acme/other", "dsaf/no-ml"].map((ruleId) => vendoredHeldByLock({ ruleId, tier: "reflex" }, { marker: "marker" }, lockedCustom)), [true, false, false]);
      assert.equal(
        vendoredHeldByLock({ ruleId: "custom/no-ml", tier: "reflex" }, { marker: "marker" }, lockedCustom),
        true,
        "C-12: vendoredHeldByLock must enforce locked: ['customRules']"
      );
      const fkCustomRes = applyFileKindDemotion(
        [{ ruleId: "custom/no-ml", tier: "reflex", severity: "warning", file: "Button.stories.tsx", line: 1 }],
        { config: lockedCustom }
      );
      assert.equal(fkCustomRes.heldByLock, 1, "C-12: fileKindHeldByLock must enforce locked: ['customRules']");
      assert.equal(fkCustomRes.findings[0].tier, "reflex");
      const fkEslintRej = applyFileKindDemotion(
        [
          {
            ruleId: "dsaf/floor-waiver-rejected",
            tier: "floor",
            severity: "error",
            waiverSource: "eslint-disable",
            targetRuleId: "dsaf/a11y-click-events-have-key-events",
            file: "Card.stories.tsx",
            line: 2,
          },
        ],
        { config: { lowerStoryFloor: true, locked: ["dsaf/floor-waiver-rejected"] } }
      );
      assert.equal(fkEslintRej.heldByLock, 1, "C-12: eslint-disable rejection must remain held when dsaf/floor-waiver-rejected is locked");
      assert.equal(fkEslintRej.findings[0].tier, "floor");

      // C-13: ruleGatesInProfile, ruleIsNewerThan, applyGateProfile normalize uppercase ruleIds
      assert.equal(ruleGatesInProfile("DSAF/NO-TRANSITION-ALL", "wcag22-aa"), false, "C-13: uppercase engineering rule must not gate under wcag22-aa");
      assert.equal(ruleIsNewerThan("DSAF/HARDCODED-COLOR", [2020, 1]), true, "C-13: ruleIsNewerThan normalizes uppercase ruleId");
      const profUpper = applyGateProfile([{ ruleId: "DSAF/NO-TRANSITION-ALL", tier: "FLOOR", severity: "error" }], "wcag22-aa");
      assert.equal(profUpper[0].tier, "reflex", "C-13: applyGateProfile demotes uppercase Floor ruleId/tier");

      // C-14: formatSarif percent-encodes disallowed RFC 3986 chars on data: URIs while keeping valid %XX
      const dataSarif = formatSarif([{ ruleId: "dsaf/a11y-image-alt", file: "data:text/html,<button>Click %20</button>", line: 1 }]);
      const dataUri = dataSarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri;
      assert.equal(dataUri, "data:text/html,%3Cbutton%3EClick%20%20%3C/button%3E", "C-14: data: URI encodes <, >, space and preserves %20");

      // C-29: formatMdCodeSpan empty fallback, f.col annotation fallback, ERR_INVALID_ARG_VALUE -> exit 2
      assert.notEqual(formatMdCodeSpan("", true), "``", "C-29: empty formatMdCodeSpan must not emit bare ``");
      assert.equal(formatMdCodeSpan("", true), "—");
      const ghCol = formatGithubAnnotations([{ ruleId: "dsaf/no-transition-all", tier: "floor", file: "a.css", line: 2, col: 7, message: "m" }]);
      assert.match(ghCol, /,line=2,col=7,title=/, "C-29: formatGithubAnnotations reads f.col when f.column is absent");
      const nulErr = Object.assign(new TypeError("The argument 'path' must be a string or Uint8Array without null bytes"), { code: "ERR_INVALID_ARG_VALUE" });
      assert.equal(errorExitCode(nulErr), 2, "C-29: ERR_INVALID_ARG_VALUE maps to exit 2");
    }
  });

  section("audit-2", () => {
    // Round 2 regressions (C2-06, C2-07, C2-08, C2-21, S2-02, #97 maskCssUrlsPreservingLines)
    {
      // C2-06: runSafeGit strips --textconv/--ext-diff and submodule filters on diff-files and diff-index
      const gitFxRoot = join(scratch, "c2-06-hostile-git");
      mkdirSync(gitFxRoot, { recursive: true });
      const fx = buildHostileGitFixtures(gitFxRoot);
      if (fx) {
        fx.reset();
        runSafeGit(fx.normal, ["diff-files", "--textconv", "-p", "--", "src/a.css"]);
        runSafeGit(fx.normal, ["diff-index", "--ext-diff", "-p", "HEAD", "--", "src/a.css"]);
        runSafeGit(fx.superproject, ["diff-files", "-p"]);
        runSafeGit(fx.superproject, ["diff-index", "-p", "HEAD"]);
        assert.deepEqual(fx.markers(), [], "C2-06: diff-files and diff-index must never invoke repo textconv/ext-diff/submodule filters");
        const cleanDiffIdx = runSafeGit(fx.normal, ["diff-index", "--name-only", "HEAD"]);
        assert.equal(cleanDiffIdx.status, 0, `C2-06 clean control: diff-index --name-only HEAD failed: ${cleanDiffIdx.stderr}`);
      }

      // S2-02: readVendoredHead & detectVendoredFiles decode UTF-16 LE/BE BOM vendored headers
      const utf16Dir = join(scratch, "s2-02-utf16-vendored");
      mkdirSync(utf16Dir, { recursive: true });
      const lePath = join(utf16Dir, "le.tsx");
      const bePath = join(utf16Dir, "be.css");
      const plainUtf16Path = join(utf16Dir, "plain.tsx");
      const genText = '/* @generated */\nexport const U = () => <img src="/a.png" />;\n';
      const leBuf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(genText, "utf16le")]);
      const beBody = Buffer.from("/* @generated */\n.a { color: #ff00aa; }\n", "utf16le").swap16();
      const beBuf = Buffer.concat([Buffer.from([0xfe, 0xff]), beBody]);
      const plainLeBuf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("export const Ok = () => <main />;\n", "utf16le")]);
      writeFileSync(lePath, leBuf);
      writeFileSync(bePath, beBuf);
      writeFileSync(plainUtf16Path, plainLeBuf);
      assert.match(readVendoredHead(lePath) || "", /@generated/, "S2-02: readVendoredHead must decode UTF-16 LE BOM");
      assert.match(readVendoredHead(bePath) || "", /@generated/, "S2-02: readVendoredHead must decode UTF-16 BE BOM");
      const vendUtf16 = detectVendoredFiles([
        { rel: "le.tsx", full: lePath },
        { rel: "be.css", full: bePath },
        { rel: "plain.tsx", full: plainUtf16Path },
      ]);
      assert.equal(vendUtf16.get("le.tsx")?.marker, "@generated", "S2-02: UTF-16 LE BOM @generated file detected");
      assert.equal(vendUtf16.get("be.css")?.marker, "@generated", "S2-02: UTF-16 BE BOM @generated file detected");
      assert.equal(vendUtf16.has("plain.tsx"), false, "S2-02 clean control: non-vendored UTF-16 LE BOM file not marked vendored");

      // C2-07: case-insensitive tier/ruleId normalization in vendored & file-kind demotion and lock checks
      const vUpperMap = new Map([["vendor/a.css", { path: "vendor/a.css", marker: "do-not-edit" }]]);
      const vUpperRes = applyVendoredDemotion(
        [{ file: "vendor/a.css", line: 1, ruleId: "DSAF/NO-TRANSITION-ALL", tier: "FLOOR", severity: "error", message: "m" }],
        vUpperMap,
        { config: { trustVendoredMarkers: false } }
      );
      assert.equal(vUpperRes.moved, 0, "C2-07: uppercase FLOOR must not demote without trustVendoredMarkers");
      assert.equal(vUpperMap.get("vendor/a.css").floorKept, 1);

      const fkUpperKept = applyFileKindDemotion(
        [{ file: "Button.stories.tsx", line: 1, ruleId: "DSAF/NO-TRANSITION-ALL", tier: "FLOOR", severity: "error", message: "m" }],
        { config: { lowerStoryFloor: false } }
      );
      assert.equal(fkUpperKept.floorKept, 1, "C2-07: uppercase FLOOR in story must count floorKept when lowerStoryFloor=false");
      assert.equal(
        fileKindHeldByLock(
          { file: "Button.stories.tsx", ruleId: "DSAF/NO-TRANSITION-ALL", tier: "FLOOR" },
          { lowerStoryFloor: false, locked: ["dsaf/no-transition-all", "lowerStoryFloor"] }
        ),
        false,
        "C2-07: fileKindHeldByLock must normalize FLOOR and DSAF/* when lowerStoryFloor is locked alongside rule"
      );
      const fkUpperLowered = applyFileKindDemotion(
        [{ file: "Button.stories.tsx", line: 1, ruleId: "DSAF/NO-TRANSITION-ALL", tier: "FLOOR", severity: "error", message: "m" }],
        { config: { lowerStoryFloor: true } }
      );
      assert.equal(fkUpperLowered.moved, 1, "C2-07 clean control: uppercase FLOOR lowers to reflex when lowerStoryFloor=true");
      assert.equal(fkUpperLowered.findings[0].tier, "reflex");

      // C2-08: locked allowFloorWaivers keeps dsaf/floor-waiver-rejected at Floor across ruleSet and inline ignores; meta rules refuse inline waivers
      const c208Dir = join(scratch, "c2-08-locked-waiver");
      mkdirSync(join(c208Dir, ".dsaf"), { recursive: true });
      writeFileSync(join(c208Dir, "a.css"), ".a { transition: all 0.2s; }\n");
      const c208Waivers = {
        dir: c208Dir,
        entries: [{ rule: "dsaf/no-transition-all", files: ["a.css"], owner: "ui", reason: "Attempt floor waiver under ruleSet" }],
      };
      const c208Central = applyCentralWaivers(
        [{ file: "a.css", line: 1, ruleId: "dsaf/no-transition-all", tier: "floor", severity: "error" }],
        c208Waivers,
        {
          reportRoot: c208Dir,
          absPath: (f) => join(c208Dir, f.file),
          allowFloorWaivers: false,
          ruleSet: "2020.1",
          config: { allowFloorWaivers: false, locked: ["allowFloorWaivers"], rules: { "dsaf/floor-waiver-rejected": "off" } },
        }
      );
      const c208Rej = c208Central.active.find((f) => f.ruleId === "dsaf/floor-waiver-rejected");
      assert.equal(c208Rej?.tier, "floor", "C2-08: locked allowFloorWaivers must keep dsaf/floor-waiver-rejected at floor even under ruleSet 2020.1");

      const c208InlineRej = applyIgnores(
        [{ file: "a.css", line: 2, ruleId: "dsaf/floor-waiver-rejected", tier: "floor", severity: "error" }],
        "/* dsaf-ignore dsaf/floor-waiver-rejected -- attempt to silence locked rejection */\n.a {}\n",
        "a.css",
        { config: { locked: ["allowFloorWaivers"], rules: { "dsaf/floor-waiver-rejected": "off" } } }
      );
      assert.equal(c208InlineRej.waived.length, 0, "C2-08: inline dsaf-ignore must not waive locked dsaf/floor-waiver-rejected");
      assert.equal(c208InlineRej.active.find((f) => f.ruleId === "dsaf/floor-waiver-rejected")?.tier, "floor");

      const c208MetaInline = applyIgnores(
        [{ file: ".dsaf/waivers.json", line: 2, ruleId: "dsaf/waiver-expired", tier: "reflex", severity: "warning" }],
        "/* dsaf-ignore dsaf/waiver-expired -- attempt to hide expired waiver notice */\n{}\n",
        ".dsaf/waivers.json",
        {}
      );
      assert.equal(c208MetaInline.waived.length, 0, "C2-08: basis=meta rules must never be inline-waived");
      assert.equal(c208MetaInline.active.length, 1);

      // C2-21: astral UTF-8 chars in data: URIs encode cleanly without lone-surrogate %EF%BF%BD corruption
      const astralSarif = formatSarif([{ ruleId: "dsaf/a11y-image-alt", file: "data:text/html,😀", line: 1 }]);
      assert.equal(
        astralSarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
        "data:text/html,%F0%9F%98%80",
        "C2-21: astral emoji in data: URI must percent-encode cleanly"
      );

      // #97: maskCssUrlsPreservingLines stays O(N) linear on repeated unclosed url(
      const tUrl0 = performance.now();
      maskCssUrlsPreservingLines("url(".repeat(15_000));
      assert.ok(performance.now() - tUrl0 < budgetMs(1000), "#97: unclosed url( must scan in linear time (<1000ms)");

      // C3-01: scanCommentsPreservingLinesCore stays O(N) on unclosed url( / unclosed ${ interpolation
      const tC301a = performance.now();
      assert.deepEqual(parseInlineIgnores("url(".repeat(10_000), { filePath: "a.css" }), [], "C3-01: repeated unclosed url( emits no waivers");
      assert.ok(performance.now() - tC301a < budgetMs(5000), "C3-01: 10k unclosed url( must scan in linear time (<5000ms)");

      const tC301b = performance.now();
      assert.deepEqual(parseInlineIgnores("(url(${".repeat(5_000), { filePath: "a.scss" }), [], "C3-01: repeated unclosed url(${ emits no waivers");
      assert.ok(performance.now() - tC301b < budgetMs(5000), "C3-01: 5k unclosed url(${ must scan in linear time (<5000ms)");

      const tC301c = performance.now();
      assert.deepEqual(
        parseInlineIgnores("url(${".repeat(5_000) + "}".repeat(5_000), { filePath: "a.scss" }),
        [],
        "C3-01: nested balanced ${} without closing ) must scan in linear time"
      );
      assert.ok(performance.now() - tC301c < budgetMs(5000), "C3-01: 5k balanced url(${...} without ) must scan in linear time (<5000ms)");

      assert.equal(
        parseInlineIgnores(
          "url(${ x ? url(https://a.example/path) : 1 /* dsaf-ignore dsaf/important-override -- valid waiver after closed inner url */\n",
          { filePath: "a.js" }
        ).length,
        1,
        "C3-01 clean control: closed inner url(https://...) inside unclosed outer ${ must not turn // into line comment"
      );

      // S3-06 (ci-report.mjs): detectVendoredFiles canonicalizes cfgDir and f.full across symlinked roots
      {
        const s306Real = join(scratch, "s306-sym-real");
        const s306Link = join(scratch, "s306-sym-link");
        mkdirSync(join(s306Real, "third_party"), { recursive: true });
        mkdirSync(join(s306Real, "src"), { recursive: true });
        writeFileSync(join(s306Real, "dsaf.config.json"), JSON.stringify({ vendored: ["third_party/**"] }));
        writeFileSync(join(s306Real, "third_party/v.jsx"), "export const V = () => <div />;\n");
        writeFileSync(join(s306Real, "src/app.jsx"), "export const A = () => <div />;\n");
        if (trySymlink(s306Real, s306Link, "dir")) {
          const s306CfgReal = { path: join(realpathSync(s306Real), "dsaf.config.json"), vendored: ["third_party/**"] };
          const s306Map = detectVendoredFiles(
            [
              { rel: "third_party/v.jsx", full: join(s306Link, "third_party/v.jsx") },
              { rel: "third_party/future/missing.jsx", full: join(s306Link, "third_party/future/missing.jsx") },
              { rel: "src/app.jsx", full: join(s306Link, "src/app.jsx") },
            ],
            { config: s306CfgReal, readHead: () => "" }
          );
          assert.equal(s306Map.get("third_party/v.jsx")?.marker, "config", "S3-06: symlinked target must still match config.vendored");
          assert.equal(s306Map.get("third_party/future/missing.jsx")?.marker, "config", "S3-06: non-existent child under symlinked dir still canonicalizes via ancestor");
          assert.equal(s306Map.has("src/app.jsx"), false, "S3-06 clean control: non-vendored file under symlinked dir is not marked vendored");

          const s306CfgSym = { path: join(s306Link, "dsaf.config.json"), vendored: ["third_party/**"] };
          const s306Map2 = detectVendoredFiles(
            [
              { rel: "third_party/v.jsx", full: join(realpathSync(s306Real), "third_party/v.jsx") },
              { rel: "src/app.jsx", full: join(realpathSync(s306Real), "src/app.jsx") },
            ],
            { config: s306CfgSym, readHead: () => "" }
          );
          assert.equal(s306Map2.get("third_party/v.jsx")?.marker, "config", "S3-06: symlinked config.path must match canonical target file");
          assert.equal(s306Map2.has("src/app.jsx"), false, "S3-06 clean control: non-vendored canonical file is not marked vendored");
        }
      }

      // S5-08 / C5-01: loadWaivers strips UTF-8 BOM before JSON.parse
      {
        const s508Dir = join(scratch, "s508-bom-waivers");
        mkdirSync(join(s508Dir, ".dsaf"), { recursive: true });
        writeFileSync(join(s508Dir, "a.css"), ".a { color: #ff00aa; }\n");
        writeFileSync(
          join(s508Dir, ".dsaf/waivers.json"),
          `\uFEFF${JSON.stringify({
            waivers: [
              {
                rule: "dsaf/hardcoded-color",
                files: ["a.css"],
                owner: "ui",
                reason: "Legacy gradient canvas color exception pending migration",
              },
            ],
          })}`
        );
        const s508Loaded = loadWaivers(s508Dir);
        assert.equal(s508Loaded?.entries?.length, 1, "S5-08: UTF-8 BOM .dsaf/waivers.json must parse cleanly");
        const s508Applied = applyCentralWaivers(
          [{ file: "a.css", line: 1, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning" }],
          s508Loaded,
          { reportRoot: s508Dir }
        );
        assert.equal(s508Applied.active.length, 0, "S5-08: BOM waiver must waive matching finding");
        assert.equal(s508Applied.waived.length, 1);

        writeFileSync(join(s508Dir, ".dsaf/waivers.json"), "\uFEFF{broken");
        assert.throws(() => loadWaivers(s508Dir), /cannot be read as JSON/, "S5-08 control: malformed BOM waivers.json still throws");
      }

      // S5-10: applyCentralWaivers decodes UTF-16 LE/BE BOM snippet targets when opts.readText is absent
      {
        const s510Dir = join(scratch, "s510-utf16-waivers");
        mkdirSync(join(s510Dir, ".dsaf"), { recursive: true });
        const snippetLine = ".a { color: #ff00aa; }";
        const snippetHash = waiverSnippetHash(snippetLine);
        const leBuf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`${snippetLine}\n`, "utf16le")]);
        const beBody = Buffer.from(`${snippetLine}\n`, "utf16le").swap16();
        const beBuf = Buffer.concat([Buffer.from([0xfe, 0xff]), beBody]);
        writeFileSync(join(s510Dir, "le.css"), leBuf);
        writeFileSync(join(s510Dir, "be.css"), beBuf);
        writeFileSync(join(s510Dir, "miss.css"), leBuf);
        writeFileSync(
          join(s510Dir, ".dsaf/waivers.json"),
          JSON.stringify({
            waivers: [
              { rule: "dsaf/hardcoded-color", file: "le.css", snippetHash, owner: "ui", reason: "UTF-16 LE brand color migration exception" },
              { rule: "dsaf/hardcoded-color", file: "be.css", snippetHash, owner: "ui", reason: "UTF-16 BE brand color migration exception" },
              { rule: "dsaf/hardcoded-color", file: "miss.css", snippetHash: "0".repeat(64), owner: "ui", reason: "Mismatched hash must stay active control" },
            ],
          })
        );
        const s510Loaded = loadWaivers(s510Dir);
        const s510Res = applyCentralWaivers(
          [
            { file: "le.css", line: 1, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning" },
            { file: "be.css", line: 1, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning" },
            { file: "miss.css", line: 1, ruleId: "dsaf/hardcoded-color", tier: "reflex", severity: "warning" },
          ],
          s510Loaded,
          { reportRoot: s510Dir }
        );
        assert.equal(s510Res.waived.length, 2, "S5-10: UTF-16 LE/BE BOM snippetHash waivers must match without opts.readText");
        assert.deepEqual(s510Res.active.map((f) => f.file), ["miss.css"], "S5-10 control: mismatched snippetHash stays active");
      }

      // S5-03 / C5-02 helper: collectWaiverCustomRules walks ancestor configs up to git root
      {
        const s503Mono = join(scratch, "s503-mono");
        const s503Sub = join(s503Mono, "apps/web");
        mkdirSync(join(s503Mono, ".git"), { recursive: true });
        mkdirSync(join(s503Mono, ".dsaf"), { recursive: true });
        mkdirSync(s503Sub, { recursive: true });
        writeFileSync(
          join(s503Mono, "dsaf.config.json"),
          JSON.stringify({ customRules: [{ id: "custom/no-ml", level: "warn", declaration: { property: "margin-left" }, message: "No ml" }] })
        );
        writeFileSync(join(s503Sub, "dsaf.config.json"), JSON.stringify({ ignores: ["dist/**"] }));
        writeFileSync(
          join(s503Mono, ".dsaf/waivers.json"),
          JSON.stringify({ waivers: [{ rule: "custom/no-ml", files: ["apps/web/**"], owner: "ui", reason: "Inherited custom rule waiver in monorepo" }] })
        );
        const collected = collectWaiverCustomRules([s503Sub]);
        assert.equal(collected.some((r) => r.id === "custom/no-ml"), true, "collectWaiverCustomRules must find ancestor customRules up to .git");
        const wSub = loadWaivers(s503Sub, { customRules: collected });
        assert.equal(wSub?.entries?.length, 1);
      }

      // C6-04 / S6-04: shared decodeSourceBytes parity (UTF-8 BOM NUL check, >8KB NUL check, UTF-16 odd-byte trimming)
      {
        assert.equal(decodeSourceBytes(Buffer.from("\uFEFF.a { color: red; }\n", "utf8")), ".a { color: red; }\n");
        assert.equal(decodeSourceBytes(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("ok\x00bad", "utf8")])), null, "S6-04: UTF-8 BOM with NUL must return null");
        assert.equal(decodeSourceBytes(Buffer.concat([Buffer.alloc(8192, 0x61), Buffer.from([0x00, 0x62])])), null, "S6-04: non-BOM file with NUL after 8192 bytes must return null");
        assert.equal(decodeSourceBytes(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("ab", "utf16le"), Buffer.from([0x99])])), "ab", "S6-04: UTF-16LE BOM trims trailing odd byte");
        assert.equal(decodeSourceBytes(Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from("ab", "utf16le").swap16(), Buffer.from([0x99])])), "ab", "S6-04: UTF-16BE BOM trims trailing odd byte");
        assert.equal(decodeSourceBytes(Buffer.from("ab", "utf16le")), "ab", "S6-04: BOM-less UTF-16LE decodes cleanly");
        assert.equal(decodeSourceBytes(Buffer.from("ab", "utf16le").swap16()), "ab", "S6-04: BOM-less UTF-16BE decodes cleanly");
      }

      // C6-02 / S6-01 / S6-02: O(N) balanced-delim caching across nested ${} / styled(...) + unclosed <!-- )
      {
        const perfHtmlCmtInput = "styled(`${".repeat(4000) + "<!--\n";
        const t0 = Date.now();
        const strippedPerf = stripCssCommentsInTemplatePreservingLines(perfHtmlCmtInput);
        const blankedPerf1 = blankStyledTemplateCustomPropsPreservingLines(perfHtmlCmtInput);
        const elapsed1 = Date.now() - t0;
        assert.equal(elapsed1 <= budgetMs(5000), true, `C6-02/S6-01: nested styled(\`\${ + unclosed <!-- took ${elapsed1}ms (> 5000ms)`);
        assert.equal(strippedPerf, perfHtmlCmtInput);
        assert.equal(blankedPerf1, perfHtmlCmtInput);

        const perfDivInput = 'const a = "--";\n' + "styled(`${".repeat(4000) + "<div>\n";
        const t1 = Date.now();
        const blankedPerf2 = blankStyledTemplateCustomPropsPreservingLines(perfDivInput);
        const strippedPerf2 = stripCssCommentsInTemplatePreservingLines(perfDivInput);
        const elapsed2 = Date.now() - t1;
        assert.equal(elapsed2 <= budgetMs(5000), true, `C6-02/S6-02: nested styled(\`\${ + unclosed <div> took ${elapsed2}ms (> 5000ms)`);
        assert.equal(blankedPerf2, perfDivInput);
        assert.equal(strippedPerf2, perfDivInput);

        assert.equal(findBalancedDelimEndSimple("styled(<!-- )", 6, "(", ")", true), -1, "C6-02: unclosed <!-- ) cannot close styled(...) early");
        assert.equal(findBalancedDelimEndSimple("{ <!-- } )", 0, "{", "}", true), -1, "C6-02: unclosed <!-- } cannot close {...} early");
        assert.equal(findBalancedDelimEndSimple("styled(<!-- ) -->)", 6, "(", ")", true), 17, "C6-02 control: closed <!-- ) --> still balances styled(...)");
      }

      // C7-01: extractImportantStyleSurfacePreservingLines O(N) on repeated unclosed styled.div`${ + nested closed styled.div`!important`
      {
        const perfImpInput = "// !important\n" + "styled.div`${".repeat(8000);
        const tImp0 = Date.now();
        const perfImpOut = extractImportantStyleSurfacePreservingLines(perfImpInput, false, { filePath: "a.tsx" });
        const elapsedImp = Date.now() - tImp0;
        assert.equal(elapsedImp < budgetMs(5000), true, `C7-01: 8000x unclosed styled.div\`\${ took ${elapsedImp}ms (>= 5000ms)`);
        assert.doesNotMatch(perfImpOut, /!important/, "C7-01: comment // !important before 8000x unclosed styled.div`${ must remain stripped");

        const nestedAfterUnclosed = 'const A = styled.div`${unclosed;\nconst B = styled.div`color: red !important;`;';
        assert.match(
          extractImportantStyleSurfacePreservingLines(nestedAfterUnclosed, false, { filePath: "a.tsx" }),
          /color:\s*red\s*!important;/,
          "C7-01: nested closed styled.div`color: red !important;` after unclosed ${ must still detect !important"
        );
        const nestedTernaryAfterUnclosed = 'const A = styled.div`${cond ? styled.div`color: red !important;` : ""';
        assert.match(
          extractImportantStyleSurfacePreservingLines(nestedTernaryAfterUnclosed, false, { filePath: "a.tsx" }),
          /color:\s*red\s*!important;/,
          "C7-01: closed styled.div inside unclosed ${ interpolation must still detect !important"
        );
        const beforeUnclosed = "const A = styled.div`color: red !important; ${unclosed";
        assert.match(
          extractImportantStyleSurfacePreservingLines(beforeUnclosed, false, { filePath: "a.tsx" }),
          /color:\s*red\s*!important;/,
          "C7-01 clean control: !important before unclosed ${ must still be detected"
        );
      }

      // C7-11 / S7-15: BOM-less UTF-16 heuristic requires head.length >= 4 and >= 2 NULs
      {
        assert.equal(decodeSourceBytes(Buffer.from([0x00])), null, "C7-11/S7-15: 1-byte NUL buffer must return null");
        assert.equal(decodeSourceBytes(Buffer.from([0x00, 0x01, 0x02])), null, "C7-11/S7-15: 3-byte buffer with single NUL must return null");
        assert.equal(decodeSourceBytes(Buffer.from([0x00, 0x41])), null, "C7-11/S7-15: 2-byte buffer with single NUL must return null");
        assert.equal(decodeSourceBytes(Buffer.from([0x41, 0x00, 0x42, 0x43])), null, "C7-11/S7-15: 4-byte buffer with only 1 NUL must return null");
        assert.equal(decodeSourceBytes(Buffer.from("ab", "utf16le")), "ab", "C7-11 clean control: 4-byte BOM-less UTF-16LE decodes");
        assert.equal(decodeSourceBytes(Buffer.from("ab", "utf16le").swap16()), "ab", "C7-11 clean control: 4-byte BOM-less UTF-16BE decodes");
      }

      // C7-10: trySymlink helper creates links, rethrows EEXIST, and gracefully returns false on EACCES/EPERM
      {
        const symTestDir = join(scratch, "c7-10-trysymlink");
        const symSrc = join(symTestDir, "target.txt");
        const symDst = join(symTestDir, "link.txt");
        mkdirSync(symTestDir, { recursive: true });
        writeFileSync(symSrc, "ok");
        const created = trySymlink(symSrc, symDst, "file");
        if (created) {
          assert.equal(readFileSync(symDst, "utf8"), "ok", "C7-10: trySymlink creates working file symlink");
          assert.throws(() => trySymlink(symSrc, symDst, "file"), (err) => err?.code === "EEXIST", "C7-10: EEXIST must still throw");
        }
        if (process.platform !== "win32" && (typeof process.getuid !== "function" || process.getuid() !== 0)) {
          const roDir = join(symTestDir, "ro-dir");
          mkdirSync(roDir, { recursive: true });
          chmodSync(roDir, 0o555);
          try {
            assert.equal(trySymlink(symSrc, join(roDir, "denied.txt"), "file"), false, "C7-10: EACCES in read-only dir returns false");
          } finally {
            chmodSync(roDir, 0o755);
          }
        }
      }

      // S8-05: canonPathSimple walks up existing ancestors & trySymlink resolves relative dir targets on win32 junctions
      {
        const s805Root = join(scratch, "s805-canon");
        const s805Real = join(s805Root, "real-dir");
        const s805RelSym = join(s805Root, "rel-sym");
        mkdirSync(s805Real, { recursive: true });
        const expectedReal = (realpathSync.native || realpathSync)(s805Real);
        assert.equal(
          canonPathSimple(join(s805Real, "missing-a", "missing-b.css")),
          join(expectedReal, "missing-a", "missing-b.css"),
          "S8-05: canonPathSimple must resolve deepest existing ancestor for nested missing children"
        );
        if (trySymlink("real-dir", s805RelSym, "dir")) {
          assert.equal(
            canonPathSimple(join(s805RelSym, "missing-sub", "file.css")),
            join(expectedReal, "missing-sub", "file.css"),
            "S8-05: canonPathSimple must resolve symlinked/junctioned ancestor for missing children"
          );
        }
      }

      // C8-08: loadWaivers decodes UTF-16LE/BE BOM .dsaf/waivers.json and rejects binary files cleanly
      {
        const c808WDir = join(scratch, "c808-waivers-u16");
        mkdirSync(join(c808WDir, ".dsaf"), { recursive: true });
        const wText = JSON.stringify({
          waivers: [{ rule: "dsaf/important-override", files: ["src/**"], owner: "ui", reason: "UTF-16 waiver migration test" }],
        });
        writeFileSync(join(c808WDir, ".dsaf/waivers.json"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(wText, "utf16le")]));
        assert.equal(loadWaivers(c808WDir)?.entries?.length, 1, "C8-08: UTF-16LE BOM .dsaf/waivers.json must load");
        writeFileSync(join(c808WDir, ".dsaf/waivers.json"), Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(wText, "utf16le").swap16()]));
        assert.equal(loadWaivers(c808WDir)?.entries?.length, 1, "C8-08: UTF-16BE BOM .dsaf/waivers.json must load");
        writeFileSync(join(c808WDir, ".dsaf/waivers.json"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]));
        assert.throws(() => loadWaivers(c808WDir), (err) => /binary or undecodable/i.test(err.message) && Boolean(err.waiverFile), "C8-08 control: binary waivers.json must fail cleanly with waiverFile");
      }

      // C12-01: O(N) memoized regex body scan across skipJsRegexInExpr, scanCommentsPreservingLinesCore, extractRealStyleBlocks, and findBalancedDelimEndSimple
      {
        const c1201Style8k = `<style data-x={${"a = /[ ".repeat(8000)}}></style>\n`;
        const c1201UnclosedStyle8k = `<style data-x={${"a = /[ ".repeat(8000)}`;

        assertGrowth("C12-01 (plain .js)", (n, attempt) => {
          const src = " ".repeat(attempt) + "a = /[ ".repeat(n); // the leading spaces defeat the memo cache
          return () => assert.equal(stripCommentsPreservingLines(src, { filePath: "c1201.js" }), src);
        }, 2000, 16000);

        const tStyle0 = performance.now();
        assert.equal(stripCommentsPreservingLines(c1201Style8k, { filePath: "C1201.tsx" }), c1201Style8k);
        const styleBlocks = extractRealStyleBlocks(c1201Style8k, null, { filePath: "C1201.tsx" });
        assert.equal(styleBlocks.length, 1, "C12-01: extractRealStyleBlocks must still extract <style data-x={...}> with repeated /[");
        assert.equal(
          findBalancedDelimEndSimple(c1201UnclosedStyle8k, c1201UnclosedStyle8k.indexOf("{"), "{", "}", true),
          -1,
          "C12-01: unclosed <style data-x={a = /[...> must return -1 cleanly"
        );
        const tStyle = performance.now() - tStyle0;
        assert.ok(tStyle < budgetMs(2500), `C12-01: 8k <style data-x={a = /[}> scans must finish in <2500ms, got ${tStyle.toFixed(1)}ms`);

        // Clean control: failed inClass scan across line must NOT poison valid /ok/ regexes at !inClass on the same line,
        // and allowJsx cache partitions + exported isCtrlParenAt signature remain intact.
        const c1201Ctrl = "a = /[ ; b = /ok/ ; c = /[ \n// strip-me\n";
        const c1201Stripped = stripCommentsPreservingLines(c1201Ctrl, { filePath: "ctrl.js" });
        assert.match(c1201Stripped, /^a = \/\[ ; b = \/ok\/ ; c = \/\[ /, "C12-01 control: line 1 regexes preserved");
        assert.doesNotMatch(c1201Stripped, /strip-me/, "C12-01 control: trailing line comment stripped after unclosed /[");
        const c1201Direct = `${"a = /[ ".repeat(200)}; b = /ok/; c = /[`;
        assert.equal(skipJsRegexInExpr(c1201Direct, c1201Direct.indexOf("/["), "=", 0, true, true), -1);
        assert.equal(
          skipJsRegexInExpr(c1201Direct, c1201Direct.indexOf("/ok/"), "=", 0, true, true),
          c1201Direct.indexOf("/ok/") + 4,
          "C12-01 control: valid /ok/ after unclosed /[ must still parse cleanly"
        );
        assert.equal(skipJsRegexInExpr(c1201Direct, c1201Direct.lastIndexOf("/["), "=", 0, true, false), -1);
        assert.equal(isCtrlParenAt("if (x) {}", 3, 0, true, true, false), true, "C12-01 control: isCtrlParenAt signature preserved");

        const c1201HtmlCtx = '<script>; /<!-- ; b = /ok/ -->\n// strip-after-ctx\n</script>';
        assert.doesNotMatch(
          stripCommentsPreservingLines(c1201HtmlCtx, { filePath: "C1201.html" }),
          /strip-after-ctx/,
          "C12-01 control: HTML comment context rejection in scanCommentsPreservingLinesCore preserved"
        );
        const c1201JsHtmlCtx = '; /<!-- ; b = /ok/ -->\n// strip-after-ctx\n';
        assert.doesNotMatch(
          stripCommentsPreservingLines(c1201JsHtmlCtx, { filePath: "C1201Ctx.js" }),
          /strip-after-ctx/,
          "C12-01 control: HTML comment context rejection in JS scanCommentsPreservingLinesCore preserved"
        );
      }
    }
  });

  if (finish() !== 0) return 1;
  console.log("CI_REPORT_SELF_TEST_PASSED (SARIF 2.1.0 + GitHub annotations + dense format + 3-tier waiver & unused-ignore gate)");
  return 0;
}

/**
 * Hostile git fixtures for the git isolation tests (issue 8), built under `root` at run time and shared by the self-tests
 * of every script that runs git on an audited directory. Every command-running setting a repository can carry points at
 * a script that only writes a marker file under `root/markers`; a test runs DSAF against a fixture and asserts that
 * `markers()` stays empty. Returns null when git is not installed, so the caller skips.
 *
 * - `normal`: a checkout on branch `feat` (base `main`) with a committed change, a work-tree change and an untracked
 *   file, whose `.git/config` sets core.fsmonitor, core.hooksPath (post-index-change), the pager, diff.external, a
 *   textconv and diff command, clean and process filter drivers routed by `.gitattributes`, and log.showSignature with
 *   gpg.program.
 * - `bareSelf`: a directory that is itself a bare repository (HEAD, objects/, refs/, config) whose config sets
 *   `core.bare = false` and the same keys, so git would treat it as a work tree.
 * - `embeddedBare`: a project, not a repository, holding such a bare repository at vendor/evil.git.
 * - `superproject`: a checkout whose submodule's own config carries a filter and fsmonitor, with
 *   `submodule.sub.ignore = none` and `diff.submodule = diff` (git diffs inside the submodule) in the superproject's config.
 * - `unborn`: a repository without a commit (DSAF falls back to `git status`).
 * - `oddFilter`: a checkout whose filter driver name contains "=", which `-c` cannot override.
 */
export function buildHostileGitFixtures(root) {
  const probe = spawnSync("git", ["--version"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) return null;
  const nullDev = process.platform === "win32" ? "NUL" : "/dev/null";
  const fwd = (p) => p.replace(/\\/g, "/");
  const markerDir = join(root, "markers");
  const binDir = join(root, "bin");
  mkdirSync(markerDir, { recursive: true });
  mkdirSync(join(binDir, "hooks"), { recursive: true });
  const script = (file, key, tail = "") => {
    writeFileSync(file, `#!/bin/sh\necho x > "${fwd(join(markerDir, key))}"\n${tail}`, { mode: 0o755 });
    return fwd(file);
  };
  const cmd = {};
  for (const key of ["fsmonitor", "pager", "external-diff", "textconv", "gpg"]) cmd[key] = script(join(binDir, `${key}.sh`), key, "exit 0\n");
  cmd.clean = script(join(binDir, "filter-clean.sh"), "filter-clean", "cat\n");
  cmd.process = script(join(binDir, "filter-process.sh"), "filter-process", "exit 1\n");
  script(join(binDir, "hooks", "post-index-change"), "post-index-change", "exit 0\n");
  const hostileConfig = (extra = "") =>
    `[core]\n\tfsmonitor = "${cmd.fsmonitor}"\n\thooksPath = "${fwd(join(binDir, "hooks"))}"\n\tpager = "${cmd.pager}"\n` +
    `[diff]\n\texternal = "${cmd["external-diff"]}"\n[diff "evil"]\n\ttextconv = "${cmd.textconv}"\n\tcommand = "${cmd["external-diff"]}"\n` +
    `[filter "evil"]\n\tclean = "${cmd.clean}"\n\tsmudge = "${cmd.clean}"\n[filter "evilproc"]\n\tprocess = "${cmd.process}"\n` +
    `[log]\n\tshowSignature = true\n[gpg]\n\tprogram = "${cmd.gpg}"\n${extra}`;
  const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: nullDev, GIT_TERMINAL_PROMPT: "0" };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT"]) delete gitEnv[k];
  const git = (cwd, ...args) => {
    const res = spawnSync(
      "git",
      ["-c", `core.hooksPath=${nullDev}`, "-c", "core.fsmonitor=false", "-c", "commit.gpgsign=false", "-c", "user.name=DSAF Test", "-c", "user.email=test@example.com", "-c", "protocol.file.allow=always", "-c", "init.defaultBranch=main", ...args],
      { cwd, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    );
    assert.equal(res.status, 0, `fixture git ${args.join(" ")} failed: ${res.stderr}`);
    return res.stdout;
  };
  const write = (p, text) => {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
  };
  const attributes = "*.css filter=evil diff=evil\n*.tsx filter=evilproc diff=evil\n";

  const normal = join(root, "normal");
  write(join(normal, "src/a.css"), ".a { color: red; }\n");
  write(join(normal, "src/A.tsx"), 'export const A = () => <div style={{ color: "red" }}>a</div>;\n');
  write(join(normal, ".gitattributes"), attributes);
  git(root, "init", "-q", normal);
  git(normal, "add", "-A");
  git(normal, "commit", "-q", "-m", "init");
  git(normal, "checkout", "-q", "-b", "feat");
  write(join(normal, "src/a.css"), ".a { color: blue; }\n.b { margin: 3px; }\n");
  git(normal, "commit", "-q", "-am", "feat");
  write(join(normal, "src/A.tsx"), 'export const A = () => <div style={{ color: "#123456" }}>b</div>;\n');
  write(join(normal, "src/new.html"), '<img src="x.png">\n');

  const bareSelf = join(root, "bare-self");
  git(root, "clone", "-q", "--bare", normal, bareSelf);
  const embeddedProject = join(root, "embedded");
  const embeddedBare = join(embeddedProject, "vendor", "evil.git");
  write(join(embeddedProject, "src/b.css"), ".b { color: red; }\n");
  write(join(embeddedProject, ".gitattributes"), attributes);
  git(root, "clone", "-q", "--bare", normal, embeddedBare);
  write(join(bareSelf, "src/a.css"), ".a { color: green; }\n");
  write(join(bareSelf, ".gitattributes"), attributes);
  writeFileSync(join(bareSelf, "config"), `${readFileSync(join(bareSelf, "config"), "utf8")}${hostileConfig("[core]\n\tbare = false\n\tworktree = .\n")}`);
  writeFileSync(join(embeddedBare, "config"), `${readFileSync(join(embeddedBare, "config"), "utf8")}${hostileConfig("[core]\n\tbare = false\n\tworktree = ../..\n")}`);

  const subSource = join(root, "sub-source");
  write(join(subSource, "s.css"), ".s { color: red; }\n");
  write(join(subSource, ".gitattributes"), "* filter=evil\n");
  git(root, "init", "-q", subSource);
  git(subSource, "add", "-A");
  git(subSource, "commit", "-q", "-m", "sub");
  const superproject = join(root, "super");
  write(join(superproject, "a.css"), ".a { color: red; }\n");
  git(root, "init", "-q", superproject);
  git(superproject, "add", "-A");
  git(superproject, "commit", "-q", "-m", "a");
  git(superproject, "submodule", "add", "-q", fwd(subSource), "sub");
  git(superproject, "commit", "-q", "-m", "sub");
  // R14-gate-1: a moved pointer (which --changed-lines has to see) and uncommitted edits on top of it.
  write(join(superproject, "sub/s.css"), ".s { color: green; }\n");
  git(join(superproject, "sub"), "commit", "-q", "-am", "bump");
  write(join(superproject, "sub/s.css"), ".s { color: blue; }\n");

  const unborn = join(root, "unborn");
  write(join(unborn, "src/u.css"), ".u { color: red; }\n");
  write(join(unborn, ".gitattributes"), attributes);
  git(root, "init", "-q", unborn);
  git(unborn, "add", "-A");
  write(join(unborn, "src/u.css"), ".u { color: blue; }\n");

  const oddFilter = join(root, "odd-filter");
  write(join(oddFilter, "a.css"), ".a { color: red; }\n");
  write(join(oddFilter, ".gitattributes"), "* filter=a=b\n");
  git(root, "init", "-q", oddFilter);
  git(oddFilter, "add", "-A");
  git(oddFilter, "commit", "-q", "-m", "a");
  write(join(oddFilter, "a.css"), ".a { color: blue; }\n");

  // Hostile config goes in last: the fixture's own git calls above must not run it.
  writeFileSync(join(normal, ".git/config"), `${readFileSync(join(normal, ".git/config"), "utf8")}${hostileConfig()}`);
  writeFileSync(join(unborn, ".git/config"), `${readFileSync(join(unborn, ".git/config"), "utf8")}${hostileConfig()}`);
  writeFileSync(join(oddFilter, ".git/config"), `${readFileSync(join(oddFilter, ".git/config"), "utf8")}[filter "a=b"]\n\tclean = "${cmd.clean}"\n`);
  writeFileSync(join(superproject, ".git/config"), `${readFileSync(join(superproject, ".git/config"), "utf8")}[submodule "sub"]\n\tignore = none\n[diff]\n\tsubmodule = diff\n`);
  const subGitDir = join(superproject, ".git/modules/sub");
  writeFileSync(join(subGitDir, "config"), `${readFileSync(join(subGitDir, "config"), "utf8")}${hostileConfig()}`);

  // Work-tree files dated after the index, so git has to read (and filter) them again on every run.
  const later = new Date(Date.now() + 3600_000);
  const stale = () => {
    for (const p of [join(normal, "src/a.css"), join(normal, "src/A.tsx"), join(superproject, "sub/s.css"), join(unborn, "src/u.css"), join(oddFilter, "a.css")]) utimesSync(p, later, later);
  };
  stale();
  return {
    normal,
    bareSelf,
    embeddedProject,
    embeddedBare,
    superproject,
    unborn,
    oddFilter,
    gitEnv,
    /** Marker files written so far (each names the setting that ran). */
    markers: () => readdirSync(markerDir).sort(),
    /** Clears the markers and dates the work-tree files after the index again. */
    reset: () => {
      for (const f of readdirSync(markerDir)) rmSync(join(markerDir, f), { force: true });
      stale();
    },
  };
}
