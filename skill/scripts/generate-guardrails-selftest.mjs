/**
 * DSAF guardrail generator self-test suite (`dsaf guardrails --self-test`, `node generate-guardrails.mjs --self-test`).
 *
 * Loaded on demand by `runSelfTest()` in generate-guardrails.mjs, so normal guardrails runs never parse this file.
 * Module internals arrive through one explicit object built in generate-guardrails.mjs; `GUARDRAILS_MODULE_URL` is
 * generate-guardrails.mjs's own `import.meta.url`, so every re-spawn below still runs generate-guardrails.mjs, not this file.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isBoilerplateReason } from "./ci-report.mjs";
import { auditDesignMd } from "./audit-design-md.mjs";
import { budgetMs } from "./timing-budget-selftest.mjs";

function trySymlink(target, linkPath, type = "file", allowBroken = false) {
  const linkType = process.platform === "win32" && type === "dir" ? "junction" : type;
  const resolvedTarget = linkType === "junction" && !isAbsolute(target) ? resolve(dirname(linkPath), target) : target;
  try {
    symlinkSync(resolvedTarget, linkPath, linkType);
    return true;
  } catch (err) {
    if (
      err?.code === "EPERM" ||
      err?.code === "EACCES" ||
      (process.platform === "win32" && allowBroken && err?.code === "ENOENT")
    ) {
      return false;
    }
    throw err;
  }
}

export async function runSelfTest({
  GUARDRAILS_MODULE_URL,
  compileLlmsTxt,
  generateGuardrails,
  GENERATOR_VERSION,
  runGate,
  WEAK_WAIVER_REASON_SRC,
}) {
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-guardrails-test-"));
  try {
    const outDir = join(scratch, ".dsaf-guardrails");
    const appDir = join(scratch, "src");
    mkdirSync(appDir, { recursive: true });

    const created = generateGuardrails({ outDir, stack: "tailwind", mode: "C" });
    assert.equal(created.length, 3);
    for (const p of created) assert.ok(existsSync(p), `Missing generated guardrail ${p}`);

    // Syntax check emitted ESM scanner & version banner parity
    const checker = join(outDir, "check-design-discipline.mjs");
    execFileSync(process.execPath, ["--check", checker], { stdio: "pipe" });
    const checkerSrc = readFileSync(checker, "utf8");
    const ymlSrc = readFileSync(join(outDir, "dsaf-regression-gate.yml"), "utf8");
    const rules = readFileSync(join(outDir, "AGENTS-dsaf-rules.md"), "utf8");
    assert.match(checkerSrc, new RegExp(`v${GENERATOR_VERSION.replaceAll(".", "\\.")}`));
    assert.match(ymlSrc, new RegExp(`v${GENERATOR_VERSION.replaceAll(".", "\\.")}`));
    assert.match(rules, new RegExp(`v${GENERATOR_VERSION.replaceAll(".", "\\.")}`));
    assert.doesNotMatch(checkerSrc, /v0\.1\.0/);
    assert.match(rules, /44x44px/);
    assert.match(rules, /dsaf doctor/);
    assert.match(ymlSrc, /sarif_file/);

    // 1. Clean tokens + SVG presentation hex + swatch array + 5-digit prose ID (#01585) MUST PASS
    writeFileSync(join(appDir, "tokens.css"), ":root { --surface: #ffffff; --ink: #111827; }\n.card { color: var(--ink); }\n");
    writeFileSync(
      join(appDir, "Logo.tsx"),
      `export const PALETTE = ["#e5484d", "#f5902a"];
export const Logo = () => (
  <div>
    <span>Draw #01585</span>
    <svg viewBox="0 0 24 24"><path fill="#EA4335" stroke="#4285F4" d="M0 0h24v24H0z" /></svg>
  </div>
);`
    );
    const cleanRun = runGate(checker, appDir);
    assert.equal(cleanRun.status, 0, `Clean SVG + swatch codebase must pass: ${cleanRun.stdout}\n${cleanRun.stderr}`);
    assert.match(cleanRun.stdout, /styleColors=0 \(max 0\).*twArbitrary=0 \(max 0\) \| info: svgColors=2, swatchColors=2/);
    const singleClean = runGate(checker, join(appDir, "tokens.css"));
    assert.equal(singleClean.status, 0, "Single clean CSS file target must pass");

    // 2. Optional DSAF_MAX_SVG_COLORS=0 MUST FAIL when SVG hexes exist
    const strictSvgRun = runGate(checker, appDir, { DSAF_MAX_SVG_COLORS: "0" });
    assert.equal(strictSvgRun.status, 1, "DSAF_MAX_SVG_COLORS=0 must fail when SVG hexes exist");

    // 3. Inline JSX style={{ backgroundColor: "#ff00aa" }} MUST FAIL (styleColors=1)
    const jsxFile = join(appDir, "InlineBad.tsx");
    writeFileSync(jsxFile, `export const InlineBad = () => <div style={{ backgroundColor: "#ff00aa" }} />;`);
    const jsxRun = runGate(checker, appDir);
    assert.equal(jsxRun.status, 1, "Inline JSX hex style must fail");
    assert.match(jsxRun.stdout, /styleColors=1 \(max 0\)/);
    rmSync(jsxFile);

    // 4. CSS feature rule .badge { background: #fef3c7; } MUST FAIL (styleColors=1)
    const cssFile = join(appDir, "badge.css");
    writeFileSync(cssFile, `.badge { background: #fef3c7; }`);
    const cssRun = runGate(checker, appDir);
    assert.equal(cssRun.status, 1, "CSS hex outside token block must fail");
    assert.match(cssRun.stdout, /styleColors=1 \(max 0\)/);
    const singleCssFail = runGate(checker, cssFile);
    assert.equal(singleCssFail.status, 1, "Single bad CSS file target must fail");
    assert.match(singleCssFail.stdout, /styleColors=1 \(max 0\)/);
    rmSync(cssFile);

    // 5. Tailwind arbitrary brackets MUST FAIL (twArbitrary=2, styleColors=0)
    const twFile = join(appDir, "BadTw.tsx");
    writeFileSync(twFile, `export const BadTw = () => <div className="bg-[#ff00aa] p-[13px]" />;`);
    const twRun = runGate(checker, appDir);
    assert.equal(twRun.status, 1, "Generated discipline checker must fail on bg-[#ff00aa] p-[13px]");
    assert.match(twRun.stdout, /styleColors=0 \(max 0\).*twArbitrary=2 \(max 0\)/);
    rmSync(twFile);

    // 6. Round 1 regressions: valid top-level YAML jobs:, descendant theme rules & single-line custom prop + hex caught
    assert.match(ymlSrc, /^jobs:\n  design-discipline:/m, "Workflow YAML must have top-level jobs: key");
    assert.doesNotMatch(ymlSrc, /^[ \t]+jobs:/m);
    const themeDescCss = join(appDir, "theme-desc.css");
    writeFileSync(themeDescCss, `[data-theme="dark"] .card { background: #ff00aa !important; }\n`);
    assert.equal(runGate(checker, themeDescCss).status, 1, "Descendant dark theme rules must not bypass checker");
    const singleLineJsx = join(appDir, "SingleLineJsx.tsx");
    writeFileSync(singleLineJsx, `export const X = () => <div style={{ "--gap": "8px", backgroundColor: "#ff00aa" }} />;\n`);
    assert.equal(runGate(checker, singleLineJsx).status, 1, "Single-line JSX style with --var + hex must fail");
    const spacedJsx = join(appDir, "SpacedJsx.tsx");
    writeFileSync(spacedJsx, `export const Y = () => <div style={ { backgroundColor: "#ff00aa" } } />;\n`);
    assert.equal(runGate(checker, spacedJsx).status, 1, "Spaced style={ { ... } } must fail");
    const commentSafeJsx = join(appDir, "CommentSafe.tsx");
    writeFileSync(commentSafeJsx, `// color: #ff00aa !important\n/* bg-[#ff00aa] !important */\nexport const Z = () => <div>{String.raw\`ok\`}</div>;\n`);
    assert.equal(runGate(checker, commentSafeJsx).status, 0, "Comments with !important or tw arbitrary must be ignored");
    assert.match(strictSvgRun.stdout, /Logo\.tsx:.*svg=2/, "Strict SVG cap must include file breakdown");
    const badCapRun = runGate(checker, join(appDir, "tokens.css"), { DSAF_MAX_HARDCODED_COLORS: "notanumber" });
    assert.equal(badCapRun.status, 2, "Invalid numeric env cap must exit 2 instead of silently turning into NaN");

    // 7. Round 2 regressions: JSX apostrophes + HTML <!-- --> comments stripped, excluded single-file & uppercase .CSS
    const apostropheJsx = join(appDir, "Apostrophe.tsx");
    writeFileSync(apostropheJsx, `export const A = () => <div><p>Don't use hardcoded colors</p>\n{/* Legacy: bg-[#ff00aa] !important */}</div>;\n`);
    assert.equal(runGate(checker, apostropheJsx).status, 0, "Apostrophe in JSX text must not disable comment stripping");
    const htmlCmt = join(appDir, "HtmlComment.html");
    writeFileSync(htmlCmt, `<div><!-- <span style="color: #ff00aa">old</span> bg-[#ff00aa] !important --></div>\n`);
    assert.equal(runGate(checker, htmlCmt).status, 0, "HTML <!-- ... --> comments must be stripped cleanly");
    const testSingle = join(appDir, "Btn.test.tsx");
    writeFileSync(testSingle, `export const t = <div className="bg-[#ff00aa]" />;\n`);
    assert.equal(runGate(checker, testSingle).status, 0, "Single-file .test.tsx must obey exclusions");
    assert.equal(runGate(checker, join(outDir, "AGENTS-dsaf-rules.md")).status, 0, "Non-UI .md target must skip cleanly");
    const upperCss = join(appDir, "Theme.CSS");
    writeFileSync(upperCss, `:root { --ok: #ffffff; }\n.ok { color: var(--ok); }\n`);
    assert.equal(runGate(checker, upperCss).status, 0, "Uppercase .CSS extension must use stylesheet path");

    // 8. Round 3 regressions: no-semi var brace retention, quoted } in :root, #add-btn / url(#fade) IDs,
    // regex backtick before comment, single-file inside ancestor /test/ directory
    const r3NoSemi = join(appDir, "no-semi.css");
    writeFileSync(r3NoSemi, `.card { --gap: 8px }\n.bad { background: #ff00aa; }\n`);
    assert.equal(runGate(checker, r3NoSemi).status, 1, "Custom prop without trailing semicolon must not swallow next rule's hex");
    const r3CleanCss = join(appDir, "r3-clean.css");
    writeFileSync(
      r3CleanCss,
      `:root { --icon: "}"; --brand: #1d4ed8; }\n#add-btn { display: flex; }\n.mask { clip-path: url("#fade-mask"); }\n`
    );
    assert.equal(runGate(checker, r3CleanCss).status, 0, "Quoted } in :root, #add-btn selector, and url(#fade-mask) must pass");
    const r3RegexCmt = join(appDir, "RegexBacktick.tsx");
    writeFileSync(r3RegexCmt, "const RE = /`/;\n/* legacy: bg-[#ff00aa] !important */\nexport const X = () => <div />;\n");
    assert.equal(runGate(checker, r3RegexCmt).status, 0, "Regex backtick literal must not disable block comment stripping");
    const ancestorTestApp = join(scratch, "test/app");
    mkdirSync(join(ancestorTestApp, "src"), { recursive: true });
    writeFileSync(join(ancestorTestApp, "src/badge.css"), `.badge { background: #ff00aa; }\n`);
    let ancestorExit = 0;
    try {
      execFileSync(process.execPath, [checker, "src/badge.css"], { cwd: ancestorTestApp, stdio: "ignore" });
    } catch (e) {
      ancestorExit = e.status ?? 1;
    }
    assert.equal(ancestorExit, 1, "Single file inside ancestor /test/ directory must still be checked relative to CWD");

    // 9. Round 4 regressions: BEM --modifier:pseudo selector, JSX style={{ ... }} nested conditional brace, SCSS // comments
    const r4Bem = join(appDir, "r4-bem.css");
    writeFileSync(
      r4Bem,
      [
        ".btn--primary:hover { background: #ff00aa; }",
        ".other { color: #123456; }",
      ].join("\n")
    );
    assert.equal(runGate(checker, r4Bem).status, 1, "BEM --modifier:hover selector must not swallow CSS rule blocks");

    const r4Jsx = join(appDir, "R4Card.tsx");
    writeFileSync(
      r4Jsx,
      'export const R4Card = ({ active }: { active: boolean }) => <div style={{ color: "#ff00aa", ...(active ? { opacity: 1 } : {}) }} />;\n'
    );
    assert.equal(runGate(checker, r4Jsx).status, 1, "JSX style={{ ... }} conditional brace must not mask hex literal");

    const r4Scss = join(appDir, "r4-clean.scss");
    writeFileSync(
      r4Scss,
      [
        ".card {",
        "  // Legacy fallback was #ff00aa !important",
        "  background: url(//cdn.example.com/a.svg);",
        "  color: var(--ink);",
        "}",
      ].join("\n")
    );
    assert.equal(runGate(checker, r4Scss).status, 0, "SCSS // comments must be stripped cleanly without flagging hex or !important");

    // 10. Round 5 regressions: @container style(--var) / @supports(--var), SCSS #{...} interpolation, template ${ /* ... */ } comments
    const r5ContainerCss = join(appDir, "r5-container.css");
    writeFileSync(
      r5ContainerCss,
      [
        "@container style(--theme: dark) { .badge { background: #ff00aa; } }",
        "@supports ( --foo: 0 ) { .card { border-color: #123456; } }",
      ].join("\n")
    );
    assert.equal(runGate(checker, r5ContainerCss).status, 1, "@container style(--var) and @supports(--var) must not swallow CSS rules");

    const r5ScssInterp = join(appDir, "r5-interp.scss");
    writeFileSync(r5ScssInterp, ".card { background: linear-gradient(#ff00aa, #{$end-color}); }\n");
    assert.equal(runGate(checker, r5ScssInterp).status, 1, "SCSS #{} interpolation must not mask preceding hex colors");

    const r5TplTsx = join(appDir, "R5Tpl.tsx");
    writeFileSync(
      r5TplTsx,
      [
        "export const R5Tpl = ({ active }: { active: boolean }) => (",
        '  <div className={`card ${',
        '    /* legacy: bg-[#ff00aa] !important */',
        '    active ? "is-active" : ""',
        "  }`} />",
        ");",
      ].join("\n")
    );
    assert.equal(runGate(checker, r5TplTsx).status, 0, "Comments inside TSX template ${...} must be stripped cleanly");

    // 11. Round 6 regressions: styled.button<Props> with nested backticks + ${...} interp + /* !important */ comment exclusion,
    // JSX style prop with backtick apostrophe, Users' settings, postfix x++ / 2, control-paren if (a) /`/ , JSX / <Link to={`/x`}>
    const r6Styled = join(appDir, "R6Styled.tsx");
    writeFileSync(
      r6Styled,
      [
        "interface Props { active?: boolean; }",
        "export const Btn = styled.button<Props>`",
        "  /* !important must be ignored inside CSS comment */",
        "  color: ${(p) => `${p.active ? 'var(--accent)' : 'var(--ink)'}`};",
        "  background: linear-gradient(#ff00aa, ${(p) => p.active ? 'var(--bg)' : 'var(--card)'});",
        "`;",
      ].join("\n")
    );
    const r6StyledRun = runGate(checker, r6Styled);
    assert.equal(r6StyledRun.status, 1, "styled.button<Props> gradient #ff00aa must fail");
    assert.match(r6StyledRun.stdout, /styleColors=1\s+important=0\b/, "/* !important */ in styled template must yield 0 important hits while finding gradient #ff00aa");

    const r6JsxProp = join(appDir, "R6JsxProp.tsx");
    writeFileSync(
      r6JsxProp,
      `export const C = ({ name }: { name: string }) => <div style={{ "--label": \`\${name}'s card\`, backgroundColor: "#ff00aa" }} />;\n`
    );
    assert.equal(runGate(checker, r6JsxProp).status, 1, "Template apostrophe in --label must not mask backgroundColor #ff00aa");

    const r6CleanLex = join(appDir, "R6CleanLex.tsx");
    writeFileSync(
      r6CleanLex,
      [
        "export function View({ users, n }: { users: number; n: number }) {",
        "  const ratio = n++ / 2;",
        "  const hit = ifCond(n);",
        "  if (n > 0) /`/.test('a');",
        "  return (",
        "    <div>",
        "      <p>Users' settings</p>",
        "      <div>{ratio} / <Link to={`/x`}>X</Link> {/* bg-[#ff00aa] !important */}</div>",
        "      // legacy bg-[#ff00aa] !important",
        "    </div>",
        "  );",
        "}",
        "/* bg-[#ff00aa] !important */",
        "function ifCond(v: number) { return v; }",
      ].join("\n")
    );
    assert.equal(runGate(checker, r6CleanLex).status, 0, "Users', postfix ++ division, control-paren regex, and JSX / <Link> must strip comments cleanly");

    // 12. Round 7 regressions: quoted --var in content, interpSpan before &:hover, /}}/ & nested `a}b` brace balance,
    // nested rules inside [data-theme="dark"], @apply tw in <style> without custom-prop leak, HTML multiline class= + <!-- regex,
    // styled.button.attrs() / styled().withConfig(), comments & single quotes inside HTML style="..."
    const r7QuotedVarCss = join(appDir, "r7-quoted-var.css");
    writeFileSync(
      r7QuotedVarCss,
      [
        '.note::after { content: "--status: ok"; color: #ff00aa; }',
        '[data-theme="dark"] { --bg: #0b111b; .card { background: #ff00aa !important; } }',
      ].join("\n")
    );
    const r7QuotedRun = runGate(checker, r7QuotedVarCss);
    assert.equal(r7QuotedRun.status, 1);
    assert.match(r7QuotedRun.stdout, /styleColors=2\s+important=1\b/, "Quoted --var and nested rule in [data-theme=dark] must both emit real drift");

    const r7StyledInterp = join(appDir, "R7StyledInterp.tsx");
    writeFileSync(
      r7StyledInterp,
      [
        "export const S1 = styled.div.attrs({ type: 'button' })<Props>`",
        "  ${(p) => p.ok ? 'color: #ff00aa;' : ''}",
        "  &:hover { opacity: 0.9; }",
        "`;",
        "export const S2 = styled(Card).withConfig({ shouldForwardProp: () => true })`color: #123456;`;",
        "export const S3 = () => <div style={{ color: '#ff00aa', ok: /}}/.test('}}'), label: `a}b` }} />;",
      ].join("\n")
    );
    const r7StyledRun = runGate(checker, r7StyledInterp);
    assert.equal(r7StyledRun.status, 1);
    assert.match(r7StyledRun.stdout, /styleColors=3\b/, "All 3 styled/attrs/withConfig/brace-edge hexes must be detected");

    const r7Html = join(appDir, "R7Edge.html");
    writeFileSync(
      r7Html,
      [
        '<style>.a { --tok: bg-[#123456]; @apply bg-[#ff00aa]; }</style>',
        '<div style="font-family: \'Inter\', sans-serif; color: /* #111 */ #ff00aa;">x</div>',
        '<button class="\n  p-4\n">x</button><!-- bg-[#ff00aa] -->',
        '<script>const re = /^<!--/.test(s) && /<!--.*?-->/g.test(s); if (ok) { /* bg-[#ff00aa] */ }</script>',
      ].join("\n")
    );
    const r7HtmlRun = runGate(checker, r7Html);
    assert.equal(r7HtmlRun.status, 1);
    assert.match(r7HtmlRun.stdout, /styleColors=1.*twArbitrary=1/, "HTML style comment & quote, custom prop TW suppression, multiline attr, and <!-- regex must parse accurately");

    // 13. Round 8 regressions: .css @apply twArbitrary, !important/-spacing TW arbitrary, masked comment before style={{}},
    // array custom prop value in JSX, .html <script> // comments, backticks in styled ${...}, JSX / <a href="/img">
    const r8CssTw = join(appDir, "r8-apply-tw.css");
    writeFileSync(r8CssTw, ".btn { @apply bg-[#ff00aa] hover:!text-[#123456] -m-[13px]; }\n");
    const r8CssTwRun = runGate(checker, r8CssTw);
    assert.equal(r8CssTwRun.status, 1);
    assert.match(r8CssTwRun.stdout, /styleColors=0.*twArbitrary=3\b/, "@apply arbitrary TW hex and negative spacing in .css must count under twArbitrary");

    const r8Tsx = join(appDir, "R8Edge.tsx");
    writeFileSync(
      r8Tsx,
      [
        'export const SafeDiv = ({ a, i }: { a: number; i: number }) => (',
        '  <div style={{ "--accent": ["#111111", "#222222"][i] }}>',
        '    <div>{a} / <a href="/img/hero.png">Hero</a> {/* bg-[#ff00aa] !important */}</div>',
        '  </div>',
        ');',
        'export const StyledSafe = styled.div`background: ${(p) => `a // b`}; color: var(--fg);`;',
        'export const StyledComment = styled.div`/* style={{ color: \'#ff00aa\' }} */ color: var(--fg);`;',
      ].join("\n")
    );
    assert.equal(runGate(checker, r8Tsx).status, 0, "Array custom prop, JSX / <a href=\"/img\">, styled backtick //, and masked comment must yield 0 hits");

    const r8TsxBadTw = join(appDir, "R8BadTw.tsx");
    writeFileSync(r8TsxBadTw, 'export const T = () => <div className="!bg-[#ff00aa] -mt-[7px] -space-x-[9px]" />;\n');
    const r8TsxBadRun = runGate(checker, r8TsxBadTw);
    assert.equal(r8TsxBadRun.status, 1);
    assert.match(r8TsxBadRun.stdout, /styleColors=0.*twArbitrary=3.*swatchColors=0/);

    const r8Html = join(appDir, "R8Script.html");
    writeFileSync(r8Html, '<script>// const hex = "#ff00aa";\n</script><div class="p-4">ok</div>\n');
    assert.equal(runGate(checker, r8Html).status, 0, "HTML <script> // line comments must be stripped cleanly");

    // 14. Round 9 regressions (R9-A3-02, R9-A3-06, R9-A3-07, R9-A3-08): single-pass HTML <script> comment split,
    // extended TW arbitrary color prefixes (border-t/shadow/divide), backtick apostrophe in styled custom prop, data-style exclusion
    const r9Html1 = join(appDir, "R9HtmlScript1.html");
    writeFileSync(r9Html1, '<script>\n// TODO: check /* legacy\nconst x = 1;\n</script>\n<div style="color: #ff00aa" class="bg-[#ff00aa]">Real</div>\n');
    const r9Html1Run = runGate(checker, r9Html1);
    assert.equal(r9Html1Run.status, 1);
    assert.match(r9Html1Run.stdout, /styleColors=1.*twArbitrary=1/, "// /* inside <script> must not swallow rest of HTML file");

    const r9Html2 = join(appDir, "R9HtmlScript2.html");
    writeFileSync(r9Html2, '<script>\n// <!-- legacy note\nconst x = 1;\n</script>\n<div style="color: #ff00aa">Real</div>\n');
    assert.equal(runGate(checker, r9Html2).status, 1, "// <!-- inside <script> must not swallow rest of HTML file");

    const r9Html3 = join(appDir, "R9HtmlScript3.html");
    writeFileSync(r9Html3, '<script>\n// Use `var(--ink)\nconst x = 1;\n</script>\n<!-- <div style="color: #ff00aa">commented out</div> -->\n');
    assert.equal(runGate(checker, r9Html3).status, 0, "// ` inside <script> must not leave trailing HTML comments unstripped");

    const r9TwExt = join(appDir, "R9TwExt.tsx");
    writeFileSync(r9TwExt, 'export const X = () => <div className="border-t-[#ff00aa] shadow-[#123456] divide-[#abcdef]" />;\n');
    const r9TwExtRun = runGate(checker, r9TwExt);
    assert.equal(r9TwExtRun.status, 1);
    assert.match(r9TwExtRun.stdout, /twArbitrary=3\b/);

    const r9StyledBt = join(appDir, "R9StyledBacktick.tsx");
    writeFileSync(r9StyledBt, "export const Card = styled.div`\n  --label: ${(p) => `${p.name}'s card`};\n  background: #ff00aa;\n`;\n");
    assert.equal(runGate(checker, r9StyledBt).status, 1, "Backtick apostrophe inside styled custom property must not swallow background: #ff00aa");

    const r9DataStyle = join(appDir, "R9DataStyle.tsx");
    writeFileSync(r9DataStyle, 'export const Ok = () => <div data-style="color: #ff00aa">ok</div>;\n');
    assert.equal(runGate(checker, r9DataStyle).status, 0, "data-style attribute must not be treated as inline style");

    // 15. Round 10 regressions (R10-A3-02, R10-A3-03, R10-A3-04): HTML single-pass without CSS strip on prose (images/*, <!-- in attr, /* <!-- */ in <style>, </script >),
    // nested backticks in styled stripTokenBlocks + maskCssNonColorHashes, nested css`--var` & Vue :style="{ '--var': ... }"
    const r10HtmlGlob = join(appDir, "R10HtmlGlob.html");
    writeFileSync(
      r10HtmlGlob,
      '<p>Allow <code>images/*</code> uploads</p>\n<style>.card { background: #ff00aa !important; }</style>\n<div style="color: #123456" class="bg-[#ff00aa]">Real</div>\n'
    );
    const r10HtmlGlobRun = runGate(checker, r10HtmlGlob);
    assert.equal(r10HtmlGlobRun.status, 1);
    assert.match(r10HtmlGlobRun.stdout, /styleColors=2\s+important=1\s+twArbitrary=1/, "HTML text images/* must not erase trailing styles");

    const r10HtmlStyleCmt = join(appDir, "R10HtmlStyleComment.html");
    writeFileSync(r10HtmlStyleCmt, '<style>/* <!-- */ .card { background: #ff00aa; }</style>\n<!-- footer -->\n');
    const r10HtmlStyleCmtRun = runGate(checker, r10HtmlStyleCmt);
    assert.equal(r10HtmlStyleCmtRun.status, 1);
    assert.match(r10HtmlStyleCmtRun.stdout, /styleColors=1\b/, "<!-- inside <style> block comment must not eat through footer HTML comment");

    const r10HtmlSpacedScript = join(appDir, "R10HtmlSpacedScript.html");
    writeFileSync(r10HtmlSpacedScript, '<script>\n// /* unclosed\nconst x = 1;\n</script >\n<div style="color: #ff00aa">Real</div>\n');
    assert.equal(runGate(checker, r10HtmlSpacedScript).status, 1, "</script > with trailing space must close cleanly");

    const r10HtmlAttrComment = join(appDir, "R10HtmlAttrComment.html");
    writeFileSync(r10HtmlAttrComment, '<div data-note="<!--"></div><div style="color:#ff00aa" class="bg-[#ff00aa]">Real</div><!-- end -->\n');
    const r10HtmlAttrRun = runGate(checker, r10HtmlAttrComment);
    assert.equal(r10HtmlAttrRun.status, 1);
    assert.match(r10HtmlAttrRun.stdout, /styleColors=1.*twArbitrary=1/);

    const r10StyledNested = join(appDir, "R10StyledNested.tsx");
    writeFileSync(
      r10StyledNested,
      [
        "export const A = styled.div`",
        "  :root { --label: ${(p) => `${p.name}'s`}; }",
        "  [data-theme=\"dark\"] { --bg: ${(p) => `${p.name}'s`}; }",
        "  @supports (color: oklch(0 0 0)) { background: #ff00aa !important; }",
        "  color: #123456;",
        "`;",
        "export const B = styled.div`",
        "  ${(p) => `a}b color: #ff00aa`}",
        "  &:hover { opacity: 0.9; }",
        "`;",
        "export const C = styled.div`",
        "  ${(p) => p.dark && css`",
        "    --accent: #1d4ed8;",
        "  `}",
        "  border-color: #ff00aa;",
        "`;",
      ].join("\n") + "\n"
    );
    const r10StyledRun = runGate(checker, r10StyledNested);
    assert.equal(r10StyledRun.status, 1);
    assert.match(r10StyledRun.stdout, /styleColors=4\s+important=1\b/, "Styled backticks in :root/[data-theme], maskCssNonColorHashes, and nested css`--accent` must resolve accurately");

    const r10VueCustom = join(appDir, "R10VueCustom.vue");
    writeFileSync(r10VueCustom, '<template><div :style="{ \'--accent\': \'#1d4ed8\' }">hi</div></template>\n');
    assert.equal(runGate(checker, r10VueCustom).status, 0, "Vue :style custom property '--accent' must not trigger styleColors");

    // 16. Round 11 regressions (R11-A3-03, R11-A3-05, R11-A3-06, R11-A3-07, R11-A3-08):
    const r11Vue = join(appDir, "R11Upload.vue");
    writeFileSync(
      r11Vue,
      '<template>\n  <p>Allowed types: image/*</p>\n  <div style="color: #ff00aa" class="bg-[#123456]">Real</div>\n</template>\n<style>.card { background: #abcdef !important; }</style>\n'
    );
    const r11VueRun = runGate(checker, r11Vue);
    assert.equal(r11VueRun.status, 1);
    assert.match(r11VueRun.stdout, /styleColors=2\s+important=1\s+twArbitrary=1/, "Vue prose image/* must not erase template/style violations");

    const r11Svelte = join(appDir, "R11Upload.svelte");
    writeFileSync(
      r11Svelte,
      '<script>let accept = "image/*";</script>\n<p>Upload image/* files</p>\n<div style="color: #ff00aa" class="bg-[#123456]">Real</div>\n<style>.card { background: #abcdef !important; }</style>\n'
    );
    const r11SvelteRun = runGate(checker, r11Svelte);
    assert.equal(r11SvelteRun.status, 1);
    assert.match(r11SvelteRun.stdout, /styleColors=2\s+important=1\s+twArbitrary=1/, "Svelte image/* must not erase template/style violations");

    const r11Tsx = join(appDir, "R11Upload.tsx");
    writeFileSync(
      r11Tsx,
      'export const Upload = () => (\n  <div>\n    <p>Allowed types: image/*</p>\n    <div style={{ color: "#ff00aa" }} className="bg-[#123456]">Real</div>\n  </div>\n);\n'
    );
    const r11TsxRun = runGate(checker, r11Tsx);
    assert.equal(r11TsxRun.status, 1);
    assert.match(r11TsxRun.stdout, /styleColors=1\s+important=0\s+twArbitrary=1/, "TSX image/* without closing */ must not erase following JSX");

    const r11NestedCss = join(appDir, "R11NestedCss.tsx");
    writeFileSync(
      r11NestedCss,
      [
        "export const Card = styled.div`",
        "  ${(p) => p.dark && css`",
        "    /* legacy #ff00aa !important */",
        "    // line #123456 !important",
        "    #bad { color: var(--fg); }",
        "    background: var(--bg);",
        "  `}",
        "  ${(p) => p.alt && css<{ onClick?: () => void }>`",
        "    /* #abcdef !important */",
        "    #alt { color: var(--fg); }",
        "  `}",
        "`;",
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r11NestedCss).status, 0, "Nested css`...` comments and #id selectors must be cleanly masked");

    const r11CondStyle = join(appDir, "R11CondStyle.tsx");
    writeFileSync(r11CondStyle, 'export const T = ({ active }: { active: boolean }) => (<div style={active ? { backgroundColor: "#ff00aa" } : undefined} />);\n');
    const r11CondRun = runGate(checker, r11CondStyle);
    assert.equal(r11CondRun.status, 1);
    assert.match(r11CondRun.stdout, /styleColors=1\b.*swatchColors=0/, "Conditional single-brace JSX style={} must extract styleColors");

    const r11Ternary = join(appDir, "R11TernaryDark.tsx");
    writeFileSync(r11Ternary, 'export const T = ({ dark }: { dark: boolean }) => (<div style={{ backgroundColor: dark ? "--dark" : "#ff00aa" }} />);\n');
    const r11TernaryRun = runGate(checker, r11Ternary);
    assert.equal(r11TernaryRun.status, 1);
    assert.match(r11TernaryRun.stdout, /styleColors=1\b/, "Ternary branch '--dark' must not mask false branch '#ff00aa'");

    const r11SpacedStyle = join(appDir, "R11SpacedStyle.html");
    writeFileSync(r11SpacedStyle, "<style>.card { background: #ff00aa; }</style >\n");
    const r11SpacedRun = runGate(checker, r11SpacedStyle);
    assert.equal(r11SpacedRun.status, 1);
    assert.match(r11SpacedRun.stdout, /styleColors=1\b/, "Closing </style > with whitespace must still extract style");

    // 17. Round 12 regressions (R12-A3-03, R12-A3-06, R12-A3-07, R12-A3-08, R12-A3-09):
    const r12UploadWithCmt = join(appDir, "UploadWithComment.tsx");
    writeFileSync(
      r12UploadWithCmt,
      'export const Upload = () => (\n  <div>\n    <p>Allowed types: image/*</p>\n    <div style={{ color: "#ff00aa" }} className="bg-[#123456]">Real</div>\n    {/* footer note */}\n  </div>\n);\n'
    );
    const r12UploadRun = runGate(checker, r12UploadWithCmt);
    assert.equal(r12UploadRun.status, 1);
    assert.match(r12UploadRun.stdout, /styleColors=1\b.*twArbitrary=1\b/, "JSX image/* before later */ comment must not erase style or Tailwind defects");

    const r12StyledBrace = join(appDir, "StyledRegexBrace.tsx");
    writeFileSync(
      r12StyledBrace,
      'export const Card = styled.div<{ v: string }>`\n  ${(p) => (/}/.test(p.v) ? "color: #ff00aa;" : "")}\n  &:hover { opacity: 0.9; }\n`;\n'
    );
    const r12BraceRun = runGate(checker, r12StyledBrace);
    assert.equal(r12BraceRun.status, 1);
    assert.match(r12BraceRun.stdout, /styleColors=1\b/, "Regex /}/ inside styled interpolation must not prematurely pop expr frame");

    const r12StyledBt = join(appDir, "StyledRegexBacktick.tsx");
    writeFileSync(
      r12StyledBt,
      'export const Card = styled.div<{ v: string }>`\n  color: ${(p) => (/`/.test(p.v) ? "var(--a)" : "var(--b)")};\n  /* #ff00aa !important */\n`;\n'
    );
    assert.equal(runGate(checker, r12StyledBt).status, 0, "Regex /`/ inside styled interpolation must not open opaque template mode");

    const r12NestedGen = join(appDir, "NestedCssGeneric.tsx");
    writeFileSync(
      r12NestedGen,
      'export const Card = styled.div`\n  ${(p) => p.alt && css<{ onClick?: () => void }>`\n    :root { --tok: #111111; }\n    --accent: #1d4ed8;\n    color: var(--fg);\n  `}\n  ${(p) => p.next && css<Record<string, boolean>>`\n    :root { --tok2: #222222; }\n    --accent2: #16a34a;\n    color: var(--fg);\n  `}\n`;\n'
    );
    assert.equal(runGate(checker, r12NestedGen).status, 0, "Nested css<...> with => and nested <> generics must strip :root and custom props cleanly");

    const r12SvelteCmt1 = join(appDir, "SvelteStyleWithComment.svelte");
    writeFileSync(r12SvelteCmt1, '<div style={/* #ff00aa */ "color: #123456"}>hi</div>\n');
    const r12SvelteRun1 = runGate(checker, r12SvelteCmt1);
    assert.equal(r12SvelteRun1.status, 1);
    assert.match(r12SvelteRun1.stdout, /styleColors=1\b/, "Svelte style={/*...*/ ...} must not lose closing } via */ -> regex confusion");

    const r12SvelteCmt2 = join(appDir, "SvelteMultilineCmt.svelte");
    writeFileSync(r12SvelteCmt2, '<div style={\n  /* legacy #ff00aa */\n  "color: var(--fg)"\n}>hi</div>\n');
    assert.equal(runGate(checker, r12SvelteCmt2).status, 0, "Comments inside Svelte style={...} must be stripped cleanly");

    const r12ScssInterp = join(appDir, "ScssRootRgbaInterp.scss");
    writeFileSync(r12ScssInterp, ":root {\n  --brand-soft: #{rgba(#1d4ed8, 0.5)};\n  --ink: #111111;\n}\n.card { color: var(--ink); }\n");
    assert.equal(runGate(checker, r12ScssInterp).status, 0, "SCSS #{...} interpolation inside :root token block must remain stripped");

    // 18. Round 13 regressions (R13-A3-03..06):
    const r13JsxRegexStyle = join(appDir, "R13JsxRegexStyle.tsx");
    writeFileSync(
      r13JsxRegexStyle,
      [
        'export const C1 = ({ s }: any) => <div style={{ "--a": /"/.test(s) ? "1" : "2", backgroundColor: "#ff00aa" }} />;',
        'export const C2 = styled.div`\n  --x: ${(p: any) => (/`/.test(p.v) ? "1" : "2")};\n  background: #ff00aa;\n`;',
        'export const C3 = ({ s }: any) => <div style={{ opacity: /`/.test(s) ? 1 : 0.5, "--accent": "#1d4ed8" }} />;',
        'export const C4 = styled.div`\n  --x: ${(p: any) => (/}/.test(p.v)) ? "#1d4ed8" : "#16a34a"};\n`;',
      ].join("\n") + "\n"
    );
    const r13JsxRun = runGate(checker, r13JsxRegexStyle);
    assert.equal(r13JsxRun.status, 1);
    assert.match(r13JsxRun.stdout, /styleColors=2\b/, "Top-level and vTpl regex literals inside stripCssCustomPropDefs must isolate #ff00aa without flagging custom props");

    const r13ChainedParen = join(appDir, "R13ChainedParen.tsx");
    writeFileSync(
      r13ChainedParen,
      [
        'export const B1 = styled.div.withConfig({ shouldForwardProp: (p) => !/[\'"]/.test(p) })`background: #ff00aa;`;',
        'export const B2 = styled.div.attrs(() => ({ re: /)/ }))`background: #ff00aa;`;',
        'export const B3 = styled.div.attrs((p: any) => ({ title: `${p.ok ? `)` : `x`}` }))`background: #ff00aa;`;',
      ].join("\n") + "\n"
    );
    const r13ParenRun = runGate(checker, r13ChainedParen);
    assert.equal(r13ParenRun.status, 1);
    assert.match(r13ParenRun.stdout, /styleColors=3\b/, "Chained .withConfig/.attrs regex and nested template backticks must still extract styled CSS blocks");

    const r13SvelteOk = join(appDir, "R13SvelteCustomOk.svelte");
    writeFileSync(
      r13SvelteOk,
      '<div style={`--accent: #1d4ed8; color: var(--accent);`}>hi</div>\n<div style={"--accent2: #16a34a; color: var(--accent2);"}>ok</div>\n'
    );
    assert.equal(runGate(checker, r13SvelteOk).status, 0, "Svelte style={...} CSS custom properties must be exempt");

    const r13SvelteBad = join(appDir, "R13SvelteCustomBad.svelte");
    writeFileSync(r13SvelteBad, '<div style={`--accent: #1d4ed8; color: #ff00aa;`}>hi</div>\n');
    const r13SvelteBadRun = runGate(checker, r13SvelteBad);
    assert.equal(r13SvelteBadRun.status, 1);
    assert.match(r13SvelteBadRun.stdout, /styleColors=1\b/, "Svelte style={...} must still flag non-var hardcoded colors after custom props");

    const r13MultilineWildcard = join(appDir, "R13MultilineWildcard.tsx");
    writeFileSync(
      r13MultilineWildcard,
      [
        'export const Cron = () => (',
        '  <div>',
        '    <p>',
        '      Allowed: image/*',
        '    </p>',
        '    <div style={{ color: "#ff00aa" }} className="bg-[#123456]">Real</div>',
        '    <span>Every */5 min</span>',
        '  </div>',
        ');',
      ].join("\n") + "\n"
    );
    const r13CronRun = runGate(checker, r13MultilineWildcard);
    assert.equal(r13CronRun.status, 1);
    assert.match(r13CronRun.stdout, /styleColors=1\b.*twArbitrary=1\b/, "Multiline JSX image/* before later */5 must not swallow violations");

    const r13UsersPoss = join(appDir, "R13UsersPossessive.tsx");
    writeFileSync(r13UsersPoss, "export const U = () => <div><span>Users'</span>{/* bg-[#ff00aa] !important */}</div>;\n");
    assert.equal(runGate(checker, r13UsersPoss).status, 0, "Users' immediately before </tag> must not break comment stripping");

    // Round 14 regressions (R14-A3-02, R14-A3-05, R14-A3-06, R14-A3-07):
    const r14StyledInterp = join(appDir, "R14StyledInterp.tsx");
    writeFileSync(
      r14StyledInterp,
      'export const Card = styled.div`\n  [data-theme="dark"] ${Child} {\n    background: #ff00aa !important;\n  }\n  transition: opacity ${active && css`& > .dot { color: #123456; }`};\n`;\n'
    );
    const r14StyledRun = runGate(checker, r14StyledInterp);
    assert.equal(r14StyledRun.status, 1, "Dark-theme descendant rule with ${Child} interpolation must not be stripped as token def");
    assert.match(r14StyledRun.stdout, /styleColors=2\b.*important=1\b/, "Both descendant and nested css template hardcoded hexes must be flagged");

    const r14SvelteArrow = join(appDir, "R14SvelteArrow.svelte");
    writeFileSync(
      r14SvelteArrow,
      '<button on:click={() => count++} data-note="<!--">Click</button>\n<div style="color: #ff00aa" class="bg-[#123456]">Real</div>\n<!-- footer -->\n'
    );
    const r14SvelteArrowRun = runGate(checker, r14SvelteArrow);
    assert.equal(r14SvelteArrowRun.status, 1);
    assert.match(r14SvelteArrowRun.stdout, /styleColors=1\b.*twArbitrary=1\b/, "Svelte on:click={() => ...} before data-note='<!--' must not trigger comment swallowing");

    const r14MultilineProse = join(appDir, "R14MultilineProse.tsx");
    writeFileSync(
      r14MultilineProse,
      [
        'export const Cron2 = () => (',
        '  <div>',
        '    <p>',
        '      Allowed: image/*',
        '      for profile avatars',
        '    </p>',
        '    <div style={{ color: "#ff00aa" }} className="bg-[#123456]">Real</div>',
        '    <span>Every */5 min</span>',
        '  </div>',
        ');',
      ].join("\n") + "\n"
    );
    const r14ProseRun = runGate(checker, r14MultilineProse);
    assert.equal(r14ProseRun.status, 1);
    assert.match(r14ProseRun.stdout, /styleColors=1\b.*twArbitrary=1\b/, "Multiline image/* with extra text before </p> must not swallow later code");

    const r14SveltePropsOk = join(appDir, "R14SveltePropsOk.svelte");
    writeFileSync(
      r14SveltePropsOk,
      [
        `<div style={\`--note: "a;#111111"; color: var(--fg);\`}>hi</div>`,
        `<div style={\`--label: \${ok ? \`\${x ? \`}\` : \`a\`}\` : "#111111"}; color: var(--fg);\`}>hi2</div>`,
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r14SveltePropsOk).status, 0, "Quoted semicolons and nested ${...} templates inside Svelte CSS custom props must remain exempt");

    // Round 15 regressions (R15-A3-02, R15-A3-03, R15-A3-06, R15-A3-07, R15-A3-08, R15-A3-09):
    const r15SvelteQuotedProp = join(appDir, "R15SvelteQuotedProp.svelte");
    writeFileSync(
      r15SvelteQuotedProp,
      [
        `<div style={\`content: "--note: ok"; color: #ff00aa;\`}>hi</div>`,
        `<div style={'content: "--note: ok"; color: #ff00aa;'}>hi2</div>`,
        `<div style={"content: '--note: ok'; color: #ff00aa;"}>hi3</div>`,
      ].join("\n") + "\n"
    );
    const r15QuotedPropRun = runGate(checker, r15SvelteQuotedProp);
    assert.equal(r15QuotedPropRun.status, 1);
    assert.match(r15QuotedPropRun.stdout, /styleColors=3\b/, "Quoted --note: inside Svelte style={...} must not swallow trailing hex colors");

    const r15SvelteCommentOk = join(appDir, "R15SvelteCommentOk.svelte");
    writeFileSync(
      r15SvelteCommentOk,
      [
        `<div style={\`/* #ff00aa !important */ color: var(--fg);\`}>hi</div>`,
        `<div style={"/* #ff00aa !important */ color: var(--fg);"}>hi2</div>`,
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r15SvelteCommentOk).status, 0, "CSS /* ... */ comments inside Svelte style strings/templates must be stripped");

    const r15ScssAtRules = join(appDir, "R15ScssAtRules.scss");
    writeFileSync(
      r15ScssAtRules,
      [
        "@mixin badge($bg: #ff00aa) { background: $bg; }",
        "@each $c in #ff00aa, #123456 { .c { color: $c; } }",
        "@if $bg == #ff00aa { .c { color: var(--fg); } }",
        "@function darken-brand($c: #ff00aa) { @return $c; }",
      ].join("\n") + "\n"
    );
    const r15ScssAtRun = runGate(checker, r15ScssAtRules);
    assert.equal(r15ScssAtRun.status, 1);
    assert.match(r15ScssAtRun.stdout, /styleColors=5\b/, "SCSS @mixin/@each/@if/@function headers must preserve hardcoded hex colors");

    const r15VueOk = join(appDir, "R15VueStyleOk.vue");
    writeFileSync(
      r15VueOk,
      [
        "<template>",
        '  <div :style="`--accent: #1d4ed8; color: var(--accent)`">a</div>',
        `  <div :style="isDark ? '--accent: #1d4ed8' : '--accent: #16a34a'">b</div>`,
        `  <div :style="[{ '--a': '#1d4ed8' }, '--b: #16a34a']">c</div>`,
        "</template>",
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r15VueOk).status, 0, "Vue :style string/template/array CSS custom props must remain exempt");

    const r15SvelteDirBad = join(appDir, "R15SvelteDirBad.svelte");
    writeFileSync(
      r15SvelteDirBad,
      '<div style:color="#ff00aa">a</div>\n<div style:background-color={active ? "#123456" : "var(--bg)"}>b</div>\n'
    );
    const r15SvelteDirRun = runGate(checker, r15SvelteDirBad, { DSAF_MAX_SWATCH_COLORS: "0" });
    assert.equal(r15SvelteDirRun.status, 1);
    assert.match(r15SvelteDirRun.stdout, /styleColors=2\b/, "Svelte style:prop hex colors must flag styleColors rather than swatchColors");

    const r15SvelteVarDirOk = join(appDir, "R15SvelteVarDirOk.svelte");
    writeFileSync(r15SvelteVarDirOk, '<div style:--accent="#1d4ed8">hi</div>\n');
    assert.equal(runGate(checker, r15SvelteVarDirOk, { DSAF_MAX_SWATCH_COLORS: "0" }).status, 0, "Svelte style:--var directives must be exempt under strict swatch cap");

    const r15MultilineCont = join(appDir, "R15MultilineCont.css");
    writeFileSync(r15MultilineCont, '@theme {\n  --a: "x \\\n} y";\n  background: #111111;\n}\n:root {\n  --b: "x \\\n} y";\n  --c: #111111;\n}\n.ok { color: var(--a); }\n');
    assert.equal(runGate(checker, r15MultilineCont).status, 0, "CSS string line-continuation \\\\ + \\n inside @theme/:root must keep string open");

    // Round 16 regressions (R16-A3-02..08 + R16-A2-01/12):
    const r16CrlfCss1 = join(appDir, "R16Crlf1.css");
    writeFileSync(r16CrlfCss1, '@theme {\r\n  --a: "x \\\r\n} y";\r\n  background: #111111;\r\n}\r\n:root {\r\n  --b: "x \\\r\n} y";\r\n  --c: #111111;\r\n}\r\n.ok { color: var(--a); }\r\n');
    assert.equal(runGate(checker, r16CrlfCss1).status, 0, "CRLF CSS \\\\\\r\\n string continuation in @theme/:root must keep string open");

    const r16CrlfCss2 = join(appDir, "R16Crlf2.css");
    writeFileSync(r16CrlfCss2, '.card {\r\n  content: "hello \\\r\n  /*";\r\n  color: #ff00aa;\r\n}\r\n/* end */\r\n');
    assert.match(runGate(checker, r16CrlfCss2).stdout, /styleColors=1\b/, "CRLF CSS \\\\\\r\\n before /* must keep string open");

    const r16CrlfTsx = join(appDir, "R16CrlfTsx.tsx");
    writeFileSync(
      r16CrlfTsx,
      'export const X = () => {\r\n  const msgs = ["line1 \\\r\n  /*"];\r\n  return <div style={{ color: "#ff00aa" }} className="bg-[#123456]" />;\r\n  /* end */\r\n};\r\n'
    );
    assert.match(runGate(checker, r16CrlfTsx).stdout, /styleColors=1\b.*twArbitrary=1\b/, "CRLF TSX \\\\\\r\\n must not swallow trailing JSX");

    const r16SvelteHtml = join(appDir, "R16SvelteExpr.svelte");
    writeFileSync(r16SvelteHtml, '<div>{isCmt ? "<!--" : "ok"}</div>\n<div style="color: #ff00aa" class="bg-[#123456]">Real</div>\n<!-- footer -->\n');
    assert.match(runGate(checker, r16SvelteHtml).stdout, /styleColors=1\b.*twArbitrary=1\b/);

    const r16VueHtml = join(appDir, "R16VueExpr.vue");
    writeFileSync(r16VueHtml, '<template>\n  <div>{{ isCmt ? "<!--" : "ok" }}</div>\n  <div style="color: #ff00aa" class="bg-[#123456]">Real</div>\n  <!-- footer -->\n</template>\n');
    assert.match(runGate(checker, r16VueHtml).stdout, /styleColors=1\b.*twArbitrary=1\b/);

    const r16SvelteOk = join(appDir, "R16SvelteExprOk.svelte");
    writeFileSync(r16SvelteOk, '<div>{/* legacy: bg-[#ff00aa] !important */ label}</div>\n{#if a<b} Don\'t {/if}\n<!-- old: <div style="color: #ff00aa" class="bg-[#123456]">stale</div> -->\n');
    assert.equal(runGate(checker, r16SvelteOk).status, 0);

    const r16VueOk = join(appDir, "R16VueExprOk.vue");
    writeFileSync(r16VueOk, '<template>\n  <div>{{ /* legacy: bg-[#ff00aa] !important */ label }}</div>\n  <p>{{ a<b ? \'yes\' : \'no\' }} Don\'t</p>\n  <!-- old: <div style="color: #ff00aa" class="bg-[#123456]">stale</div> -->\n</template>\n');
    assert.equal(runGate(checker, r16VueOk).status, 0);

    const r16Globstar = join(appDir, "R16Globstar.tsx");
    writeFileSync(r16Globstar, 'export const Docs = () => (\n  <div>\n    <p>Watch files in src/**</p>\n    <div style={{ color: "#ff00aa" }} className="bg-[#123456]">Real</div>\n    {/* footer */}\n  </div>\n);\n');
    assert.match(runGate(checker, r16Globstar).stdout, /styleColors=1\b.*twArbitrary=1\b/);

    const r16ScssInc = join(appDir, "R16Include.scss");
    writeFileSync(r16ScssInc, "@include button-variant(#ff00aa) {\n  color: var(--fg);\n}\n");
    assert.match(runGate(checker, r16ScssInc).stdout, /styleColors=1\b/);

    const r16Container = join(appDir, "R16Container.css");
    writeFileSync(r16Container, "@container style(color: #ff00aa) {\n  .card { opacity: 1; }\n}\n@property --brand-glow { syntax: \"<color>\"; inherits: false; initial-value: #1d4ed8; }\n");
    assert.match(runGate(checker, r16Container).stdout, /styleColors=1\b/, "@container style(#hex) flagged while @property initial-value exempt");

    const r16RegexLt = join(appDir, "R16RegexLt.tsx");
    writeFileSync(
      r16RegexLt,
      [
        "const re1 = /`</g;\n/* legacy bg-[#ff00aa] !important */",
        "const re2 = /'</g; /* legacy bg-[#ff00aa] !important */",
        'export const X = ({ s }: any) => <div data-open={/<!--/.test(s)} style={{ color: "#ff00aa" }} data-close={/-->/.test(s)} />;',
      ].join("\n") + "\n"
    );
    assert.match(runGate(checker, r16RegexLt).stdout, /styleColors=1\s+important=0\s+twArbitrary=0/);

    const r16SvelteEscOk = join(appDir, "R16SvelteEscOk.svelte");
    writeFileSync(
      r16SvelteEscOk,
      [
        '<div style={"--note: \\"a; #111111\\"; --accent: #1d4ed8; color: var(--accent);"}>hi</div>',
        '<div style={`--a: 1 /* ${note}; #111111 */; color: var(--fg);`}>hi2</div>',
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r16SvelteEscOk).status, 0);

    const r16SvelteEscBad = join(appDir, "R16SvelteEscBad.svelte");
    writeFileSync(r16SvelteEscBad, '<div style={"content: \'Don\\\\\'t --note: ok\'; color: #ff00aa;"}>hi</div>\n');
    assert.match(runGate(checker, r16SvelteEscBad).stdout, /styleColors=1\b/);

    const r16UrlParens = join(appDir, "R16UrlParens.css");
    writeFileSync(r16UrlParens, '.icon { background: url("sprite(2x).svg#add"); }\n');
    assert.equal(runGate(checker, r16UrlParens).status, 0);

    // Round 17 regressions (HIGH-1..4, MEDIUM-1..3):
    const r17ImpTsx = join(appDir, "R17ImpBool.tsx");
    writeFileSync(
      r17ImpTsx,
      [
        "export const X1 = ({ important }: { important: boolean }) => <div>{!important && <span>ok</span>}</div>;",
        "export const X2 = ({ important }: { important: boolean }) => <div style={{ opacity: !important ? 0.5 : 1 }} />;",
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r17ImpTsx).status, 0, "TSX !important boolean negations must not trigger important=1");

    const r17ImpVue = join(appDir, "R17ImpBool.vue");
    writeFileSync(r17ImpVue, '<template><div v-if="!important">ok</div></template>\n');
    assert.equal(runGate(checker, r17ImpVue).status, 0, "Vue v-if=\"!important\" must not trigger important=1");

    const r17ImpCssReal = join(appDir, "R17ImpStyleReal.tsx");
    writeFileSync(
      r17ImpCssReal,
      'export const Imp = ({ active }: any) => <div style={{ color: active ? "red !important" : "blue" }} />;\n'
    );
    assert.match(runGate(checker, r17ImpCssReal).stdout, /important=1\b/, "Genuine CSS !important inside JSX style string must still fail");

    const r17DanglingHdr = join(appDir, "R17DanglingHdr.css");
    writeFileSync(
      r17DanglingHdr,
      [
        ":root { --a: #111111; }",
        "@container style(color: #ff00aa) { .card { opacity: 1; } }",
        '@property --c { syntax: "<color>"; inherits: false; initial-value: #1d4ed8; }',
        "@container style(color: #ff00aa) { .a { opacity: 1; } }",
      ].join("\n") + "\n"
    );
    assert.match(runGate(checker, r17DanglingHdr).stdout, /styleColors=2\b/, "Dangling :root/@property headers must not mask following @container rules");

    const r17DanglingScss = join(appDir, "R17DanglingScss.scss");
    writeFileSync(
      r17DanglingScss,
      [
        ":root { --a: #111111; }",
        "@include badge(#ff00aa) { color: var(--a); }",
        "@mixin pill($c: #ff00aa) { color: $c; }",
      ].join("\n") + "\n"
    );
    assert.match(runGate(checker, r17DanglingScss).stdout, /styleColors=2\b/, "Dangling :root header must not mask following SCSS @include/@mixin");

    const r17EscCss1 = join(appDir, "R17Esc1.css");
    writeFileSync(r17EscCss1, ".before\\:content-\\[\\'\\*\\'\\] { color: #ff00aa; }\n.next { color: var(--fg); }\n");
    assert.match(runGate(checker, r17EscCss1).stdout, /styleColors=1\b/, "Escaped \\' inside selector must not swallow following #ff00aa");

    const r17EscCss2 = join(appDir, "R17Esc2.css");
    writeFileSync(r17EscCss2, ":root {\n  --a: #111111;\n  & .before\\:content-\\[\\'\\*\\'\\] { color: #ff00aa; }\n}\n");
    assert.match(runGate(checker, r17EscCss2).stdout, /styleColors=1\b/, "Escaped \\' inside nested :root rule must preserve rule opening");

    const r17EscCss3 = join(appDir, "R17Esc3.css");
    writeFileSync(r17EscCss3, ".before\\:content-\\[\\'\\*\\'\\] { /* legacy #ff00aa !important */ color: var(--fg); }\n");
    assert.equal(runGate(checker, r17EscCss3).status, 0, "Escaped \\' inside selector must allow block comment stripping");

    const r17StyledGlobals = join(appDir, "R17StyledGlobals.tsx");
    writeFileSync(
      r17StyledGlobals,
      [
        'import { createGlobalStyle, keyframes } from "styled-components";',
        "export const G = createGlobalStyle`body { color: #ff00aa; }`;",
        "export const K = keyframes`from { color: #ff00aa; } to { color: #123456; }`;",
      ].join("\n") + "\n"
    );
    assert.match(runGate(checker, r17StyledGlobals).stdout, /styleColors=3\b/, "createGlobalStyle and keyframes templates must be scanned");

    const r17UnquotedUrlScss = join(appDir, "R17UnquotedUrl.scss");
    writeFileSync(
      r17UnquotedUrlScss,
      [
        ".h1 { background: url(data:image/png;base64,abc//def); color: #ff00aa; }",
        ".h2 { background: url(https://cdn.example.com/a//b.svg); color: #ff00aa; }",
        ".h3 { background: url(     //cdn.example.com/a.png); color: #ff00aa; }",
      ].join("\n") + "\n"
    );
    assert.match(runGate(checker, r17UnquotedUrlScss).stdout, /styleColors=3\b/, "Unquoted url(...//...) in SCSS must preserve trailing hex");

    const r17UnquotedUrlTsx = join(appDir, "R17UnquotedUrl.tsx");
    writeFileSync(
      r17UnquotedUrlTsx,
      'export const Hero = styled.div`background: url(https://cdn.example.com/a//b.svg); color: #ff00aa;`;\n'
    );
    assert.match(runGate(checker, r17UnquotedUrlTsx).stdout, /styleColors=1\b/, "Unquoted url(...//...) in styled template must preserve trailing hex");

    const r17SvelteAttrCmt = join(appDir, "R17SvelteAttrCmt.svelte");
    writeFileSync(r17SvelteAttrCmt, '<div class={/* bg-[#ff00aa] !important */ "p-4"}>hi</div>\n');
    assert.equal(runGate(checker, r17SvelteAttrCmt).status, 0, "JS comments inside Svelte attribute {expr} must be stripped");

    const r17TsxSafe = join(appDir, "R17TsxSafe.tsx");
    writeFileSync(
      r17TsxSafe,
      [
        'export const Nav1 = ({ a }: any) => <div>{a} / <Link onClick={() => go()} to="/s/b">X</Link> {/* bg-[#ff00aa] !important */}</div>;',
        'export const Nav2 = ({ a }: any) => <div>{a} / <Link to={"/ui/v1"}>X</Link> {/* bg-[#ff00aa] !important */}</div>;',
        "export const Docs = () => <div><p>The '90s era</p>{/* bg-[#ff00aa] !important */}</div>;",
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r17TsxSafe).status, 0, "JSX arrow props, braced URL props, and '90s apostrophes must preserve {/* ... */} comment stripping");

    const r17CodeWildcard = join(appDir, "R17CodeWildcard.tsx");
    writeFileSync(
      r17CodeWildcard,
      'export const Docs = () => (\n  <div>\n    <p>Pattern: <code>/*</code></p>\n    <div style={{ color: "#ff00aa" }} />\n    {/* end */}\n  </div>\n);\n'
    );
    assert.match(runGate(checker, r17CodeWildcard).stdout, /styleColors=1\b/, "Prose <code>/*</code> must not eat through trailing styleColors");

    // Round 18 regressions (A3 #1,#2,#3,#4,#7,#8,#9,#10,#11,#12,#13 + A4 #1):
    const r18SvgRegex = join(appDir, "R18SvgRegex.tsx");
    writeFileSync(
      r18SvgRegex,
      'export const Icon = ({ x }: any) => <svg onClick={() => /"/.test(x)} viewBox="0 0 24 24"><path data-raw="</svg>" fill={x ? "#ff00aa" : "#123456"} /></svg>;\n'
    );
    assert.match(runGate(checker, r18SvgRegex).stdout, /svgColors=2,\s*swatchColors=0/, "SVG JSX regex quote and attr </svg> must keep svg=2, swatch=0");

    const r18UrlComment = join(appDir, "R18UrlCmt.css");
    writeFileSync(r18UrlComment, '.card { background: url(/* #ff00aa !important */ "https://example.com/a.png"); color: var(--fg); }\n');
    assert.equal(runGate(checker, r18UrlComment).status, 0, "CSS url(/* !important */ ...) must strip comment cleanly");

    const r18ImpCustom = join(appDir, "R18ImpCustom.vue");
    writeFileSync(r18ImpCustom, '<template><div :style="/* old: \'color: #ff00aa !important\' */ { color: \'var(--fg)\' }">hi</div></template>\n');
    assert.equal(runGate(checker, r18ImpCustom).status, 0, "Vue :style comment must strip !important");

    const r18SvelteLineCmt = join(appDir, "R18SvelteLineCmt.svelte");
    writeFileSync(r18SvelteLineCmt, '<div style="color: {// \'red !important\'\n active ? \'var(--a)\' : \'var(--b)\'}">hi</div>\n');
    assert.equal(runGate(checker, r18SvelteLineCmt).status, 0, "Svelte style={...} // comment must strip !important");

    const r18TsxVar = join(appDir, "R18TsxVar.tsx");
    writeFileSync(r18TsxVar, 'export const X = () => <div style={{ "--note": "avoid !important", color: "var(--fg)" }} />;\n');
    assert.equal(runGate(checker, r18TsxVar).status, 0, "TSX --custom-prop string with !important must be ignored");

    const r18ExportDefRe = join(appDir, "R18ExpDef.tsx");
    writeFileSync(r18ExportDefRe, 'export default /`/;\n// <div className="bg-[#ff00aa]" style={{ color: "red !important" }} />\nexport const X = () => <div className="p-4" />;\n');
    assert.equal(runGate(checker, r18ExportDefRe).status, 0, "export default /`/ must be scanned as regex literal");

    const r18JsxWildFn = join(appDir, "R18JsxWildFn.tsx");
    writeFileSync(r18JsxWildFn, 'export const W = () => (\n  <p>\n    Use /* for globs\n    <br />\n    <div style={{ color: "#ff00aa" }} />\n    Every */5 min\n  </p>\n);\n');
    assert.match(runGate(checker, r18JsxWildFn).stdout, /styleColors=1\b/, "JSX prose /* with <br /> before */5 must preserve interior styleColors");

    const r18JsCommentTags = join(appDir, "R18JsCommentTags.tsx");
    writeFileSync(r18JsCommentTags, '/* </div> <div style={{ color: "#ff00aa" }} className="bg-[#123456]" /> */\nexport const Ok = () => <div className="p-4" />;\n');
    assert.equal(runGate(checker, r18JsCommentTags).status, 0, "Top-level JS /* </div> ... */ comment must remain stripped");

    const r18StyleCmtClose = join(appDir, "R18StyleCmtClose.html");
    writeFileSync(r18StyleCmtClose, "<style>\n  /* </style> */\n  .card { color: #ff00aa !important; }\n</style>\n");
    assert.match(runGate(checker, r18StyleCmtClose).stdout, /styleColors=1\s+important=1\b/, "/* </style> */ inside <style> must not truncate style extraction");

    const r18CssUrlStr = join(appDir, "R18CssUrlStr.css");
    writeFileSync(r18CssUrlStr, '.card { content: "url(#foo"; color: #ff00aa; }\n.btn { padding: calc(8px + 4px); }\n');
    assert.match(runGate(checker, r18CssUrlStr).stdout, /styleColors=1\b/, "Quoted url(#foo must not swallow color: #ff00aa");

    const r18ColonSlash = join(appDir, "R18ColonSlash.scss");
    writeFileSync(r18ColonSlash, ".card {\n  color:// #ff00aa !important\n  var(--fg);\n}\n");
    assert.equal(runGate(checker, r18ColonSlash).status, 0, "SCSS property colon followed by // comment must strip line comment");

    const r18Apos90 = join(appDir, "R18Apos90.tsx");
    writeFileSync(r18Apos90, "export const Docs = () => <div><p>The '90s-style Chillin' vibe</p> {/* bg-[#ff00aa] !important */}</div>;\n");
    assert.equal(runGate(checker, r18Apos90).status, 0, "'90s-style and n' apostrophes must preserve JSX comment stripping");

    const r18EscTpl = join(appDir, "R18EscTpl.tsx");
    writeFileSync(r18EscTpl, 'import styled from "styled-components";\nexport const C = styled.div<{ important: boolean }>`content: "\\${foo"; color: ${(p) => (!p.important ? "var(--a)" : "var(--b)")}; border-color: ${(p) => (!important ? "#ff00aa" : "#123456")};`;\n');
    assert.match(runGate(checker, r18EscTpl).stdout, /styleColors=2\s+important=0\b/, "Escaped \\${ inside styled template must not expose JS !important");

    const r18StrStyled = join(appDir, "R18StrStyled.tsx");
    writeFileSync(r18StrStyled, 'export const Example = () => <pre>{"const B = styled.div`color: #ff00aa !important;`;"}</pre>;\n');
    assert.equal(runGate(checker, r18StrStyled).status, 0, "styled.* inside JS string literal must be ignored");

    const r18SkipDir = join(scratch, "r18-skip-root");
    mkdirSync(join(r18SkipDir, "playwright-report"), { recursive: true });
    mkdirSync(join(r18SkipDir, "src"), { recursive: true });
    writeFileSync(join(r18SkipDir, "playwright-report/index.html"), '<style>.x { color: #ff00aa !important; }</style>\n');
    writeFileSync(join(r18SkipDir, "src/App.tsx"), 'export const App = () => <div className="p-4" />;\n');
    assert.equal(runGate(checker, r18SkipDir).status, 0, "playwright-report must be excluded by zero-arg check-design-discipline");

    // Round 19 regressions (R19-A3-01..08, R19-A3-11, R19-A4-MED-1):
    const r19ScssUrl = join(appDir, "R19ScssUrl.vue");
    writeFileSync(r19ScssUrl, '<template><div /></template>\n<style lang="scss">.a { background: url(https://cdn.example.com/a.svg); color: #ff00aa !important; }</style>\n');
    assert.match(runGate(checker, r19ScssUrl).stdout, /styleColors=1\s+important=1\b/, "R19 #1: single-line <style lang=scss> with https:// must preserve styleColors & important");

    const r19TplQuote = join(appDir, "R19TplQuote.tsx");
    writeFileSync(r19TplQuote, 'const x = `a"b`; export const C = styled.div`color: #ff00aa !important;`; const y = "z";\n');
    assert.match(runGate(checker, r19TplQuote).stdout, /styleColors=1\s+important=1\b/, "R19 #2: odd quote inside backtick template must not mask styled.div");

    const r19StrStyle = join(appDir, "R19StrStyle.tsx");
    writeFileSync(r19StrStyle, 'export const Ex = () => <pre>{\'\\x3cdiv style="color: #ff00aa !important" />\'}</pre>;\nexport const Ex2 = () => <pre>{"<div style={{ color: \'#ff00aa\' }} />"}</pre>;\n');
    assert.equal(runGate(checker, r19StrStyle).status, 0, "R19 #3: style attrs inside JS string literals must be ignored");

    const r19TsGen = join(appDir, "R19TsGen.tsx");
    writeFileSync(r19TsGen, 'export const f = <T extends Foo>(x: T) => <div>ok</div>;\n/* </div> <div style={{ color: "#ff00aa" }} /> */\n');
    assert.equal(runGate(checker, r19TsGen).status, 0, "R19 #4: TSX <T extends Foo> generic must not look like open <t> JSX tag");

    const r19JsClip = join(appDir, "R19JsClip.tsx");
    writeFileSync(r19JsClip, 'export const X = () => <div style={{ clipPath: "url(#fade)" }} />;\n');
    assert.equal(runGate(checker, r19JsClip).status, 0, "R19 #5: url(#fade) inside JS style string must be masked");

    const r19SvComment = join(appDir, "R19SvComment.svelte");
    writeFileSync(r19SvComment, "<div style=\"color: {// legacy #ff00aa\n active ? 'var(--a)' : 'var(--b)'}\">hi</div>\n");
    assert.equal(runGate(checker, r19SvComment).status, 0, "R19 #6: Svelte quoted style JS // comment hex must be stripped");

    const r19Def90 = join(appDir, "R19Def90.tsx");
    writeFileSync(r19Def90, "export default '90s'; /* bg-[#ff00aa] !important */\nexport const X = () => <div><p>Rock 'n' Roll</p> {/* bg-[#ff00aa] !important */}</div>;\n");
    assert.equal(runGate(checker, r19Def90).status, 0, "R19 #7: export default '90s' and standalone 'n' in Rock 'n' Roll must strip comments");

    const r19UrlPad = join(appDir, "R19UrlPad.scss");
    writeFileSync(r19UrlPad, '.card { background: url(/* note */ //cdn.example.com/a.svg); color: #ff00aa; }\n.pad { background: url(             /* #ff00aa !important */ "https://example.com/a.png"); color: var(--fg); }\n');
    assert.match(runGate(checker, r19UrlPad).stdout, /styleColors=1\s+important=0\b/, "R19 #8: url(/* note */ //...) and 13-space padded url(/* ... */) must work");

    const r19TplEsc = join(appDir, "R19TplEsc.tsx");
    writeFileSync(r19TplEsc, "export const X = () => <div style={{ fontFamily: `Don\\'t /* !important */` }} />;\n");
    assert.equal(runGate(checker, r19TplEsc).status, 0, "R19 #11: escaped apostrophe inside template literal must preserve backslash before CSS comment strip");

    mkdirSync(join(r18SkipDir, ".vercel-static"), { recursive: true });
    mkdirSync(join(r18SkipDir, ".storybook-public"), { recursive: true });
    writeFileSync(join(r18SkipDir, ".vercel-static/built.html"), '<style>.x { color: #ff00aa !important; }</style>\n');
    writeFileSync(join(r18SkipDir, ".storybook-public/built.html"), '<style>.x { color: #ff00aa !important; }</style>\n');
    assert.match(execFileSync(process.execPath, [checker, ".vercel-static/built.html"], { cwd: r18SkipDir, encoding: "utf8" }), /styleColors=0/);
    assert.match(execFileSync(process.execPath, [checker, ".storybook-public/built.html"], { cwd: r18SkipDir, encoding: "utf8" }), /styleColors=0/);

    // Round 20 regressions (R20-A3-H1,M2,M3,M4,M5,M6,M7,L9,L10 & A4-M1,L5):
    const r20H1Tsx = join(appDir, "R20H1.tsx");
    writeFileSync(r20H1Tsx, 'export const C = () => <div><span>Users\'</span><div style={{ color: "#ff00aa !important" }} /><span>Don\'t</span></div>;\n');
    assert.match(runGate(checker, r20H1Tsx).stdout, /styleColors=1\s+important=1\b/, "R20 H1: JSX Users'/Don't must not swallow style");

    const r20H1Html = join(appDir, "r20h1.html");
    writeFileSync(r20H1Html, '<p>Users\'</p><div style="color: #ff00aa !important">Real</div><p>Don\'t</p>\n');
    assert.match(runGate(checker, r20H1Html).stdout, /styleColors=1\s+important=1\b/, "R20 H1: HTML Users'/Don't must not swallow style");

    const r20H1Bt = join(appDir, "r20bt.html");
    writeFileSync(r20H1Bt, '<p>Press ` key</p><div style="color: #ff00aa !important">Real</div><p>or ` key</p>\n');
    assert.match(runGate(checker, r20H1Bt).stdout, /styleColors=1\s+important=1\b/, "R20 H1: HTML backticks must not swallow style");

    const r20M2Tsx = join(appDir, "R20M2.tsx");
    writeFileSync(
      r20M2Tsx,
      [
        "export const X = () => <div><p>Back in '90s</p> {/* bg-[#ff00aa] !important */}<p>Best of '90s</p> {/* bg-[#ff00aa] !important */}<p>Era = '90s</p> {/* bg-[#ff00aa] !important */}</div>;",
        "type Era<T> = T extends '90s' ? 1 : 2; /* bg-[#ff00aa] !important */",
        "import '90s'; /* bg-[#ff00aa] !important */",
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r20M2Tsx).status, 0, "R20 M2: '90s in JSX prose and extends/import must strip comments cleanly");

    const r20M3Tsx = join(appDir, "R20M3.tsx");
    writeFileSync(r20M3Tsx, 'const x = obj.in! / 2; const s = "/ "; // bg-[#ff00aa] !important\n');
    assert.equal(runGate(checker, r20M3Tsx).status, 0, "R20 M3: obj.in! / 2 must not open bogus regex literal");

    const r20M4Tsx = join(appDir, "R20M4.tsx");
    writeFileSync(r20M4Tsx, 'const a = getUrl( // legacy bg-[#ff00aa] !important\n  "ok"\n);\n');
    assert.equal(runGate(checker, r20M4Tsx).status, 0, "R20 M4: getUrl( must not disable line comment stripping");

    const r20M5Sv = join(appDir, "R20M5.svelte");
    writeFileSync(
      r20M5Sv,
      '<div style="{baseStyle}; --accent: #1d4ed8; color: var(--accent);">hi</div>\n<div style="font-family: \'Font {variant}\'; /* !important #ff00aa */ color: var(--fg);">hi</div>\n'
    );
    assert.equal(runGate(checker, r20M5Sv).status, 0, "R20 M5: Svelte quoted style leading {expr} custom prop & continuous cssQuote across {expr} must pass");

    const r20M6Dir = join(scratch, "r20-m6");
    mkdirSync(r20M6Dir, { recursive: true });
    writeFileSync(r20M6Dir + "/A.tsx", "export const X = () => <div style={{ fontFamily: `Don\\'t /* #ff00aa !important */` }} />;\n");
    writeFileSync(r20M6Dir + "/B.css", '.tip::after { content: "!important"; }\n');
    writeFileSync(r20M6Dir + "/C.tsx", 'export const B = styled.div`content: "!important";`;\n');
    assert.equal(runGate(checker, r20M6Dir).status, 0, "R20 M6: JSX style CSS comment and CSS/styled content '!important' must pass");

    const r20M7Tsx = join(appDir, "R20M7.tsx");
    writeFileSync(r20M7Tsx, 'const f: <T>(x: T) => void = (x) => {};\n/* </div> <div style={{ color: "#ff00aa" }} /> */\n');
    assert.equal(runGate(checker, r20M7Tsx).status, 0, "R20 M7: TS generic <T>(x: T) => void must not open <t> JSX tag");

    const r20L9Tsx = join(appDir, "R20L9.tsx");
    writeFileSync(r20L9Tsx, 'export const a = "<svg>";\nexport const PALETTE = ["#ff00aa"];\nexport const b = "</svg>";\n');
    assert.match(runGate(checker, r20L9Tsx).stdout, /svgColors=0,\s*swatchColors=1/, "R20 L9: string '<svg>' must not reclassify swatch array");

    assert.equal(execFileSync(process.execPath, [checker, join(r18SkipDir, ".vercel-static")], { cwd: scratch, encoding: "utf8" }).includes("styleColors=0"), true);
    assert.match(
      execFileSync(process.execPath, [checker, join(r18SkipDir, ".vercel-static/built.html")], { cwd: tmpdir(), encoding: "utf8" }),
      /styleColors=0/
    );
    mkdirSync(join(r18SkipDir, "dist"), { recursive: true });
    writeFileSync(join(r18SkipDir, "dist/bundle.css"), ".x { color: #ff00aa !important; }\n");
    assert.match(execFileSync(process.execPath, [checker, join(r18SkipDir, "dist")], { cwd: scratch, encoding: "utf8" }), /styleColors=0/);
    assert.match(execFileSync(process.execPath, [checker, join(r18SkipDir, "dist/bundle.css")], { cwd: scratch, encoding: "utf8" }), /styleColors=0/);
    assert.equal(readFileSync(checker, "utf8").includes("parseOptionalCap"), false, "R20 A4-L5: dead parseOptionalCap must be removed");

    // Round 21 regressions (R21-A3-H1, R21-A4-M2, R21-A3-M1..M5, R21-A3-L1..L3):
    const r21BuildRoot = join(scratch, "build/my-app");
    mkdirSync(join(r21BuildRoot, "src"), { recursive: true });
    writeFileSync(join(r21BuildRoot, "src/Bad.css"), ".bad { color: #ff00aa !important; }\n");
    const r21DotRun = spawnSync(process.execPath, [checker, "."], { cwd: r21BuildRoot, encoding: "utf8" });
    assert.equal(r21DotRun.status, 1, "R21 H1: repo checked out under build/ must still scan '.'");
    assert.match(r21DotRun.stdout, /styleColors=1.*important=1/);
    const r21FileRun = spawnSync(process.execPath, [checker, "src/Bad.css"], { cwd: r21BuildRoot, encoding: "utf8" });
    assert.equal(r21FileRun.status, 1, "R21 H1: file under build/my-app/src must scan");

    const r21SymDir = join(scratch, "r21-sym-app");
    const r21ExtDs = join(scratch, "r21-ext-ds");
    mkdirSync(join(r21SymDir, "src"), { recursive: true });
    mkdirSync(join(r21SymDir, "dist"), { recursive: true });
    mkdirSync(r21ExtDs, { recursive: true });
    writeFileSync(join(r21SymDir, "dist/bundle.css"), ".x { color: #ff00aa !important; }\n");
    const r21AliasOk = trySymlink(join(r21SymDir, "dist/bundle.css"), join(r21SymDir, "src/alias-dist.css"), "file");
    const r21BrokenOk = trySymlink(join(r21SymDir, "missing.css"), join(r21SymDir, "src/broken.css"), "file", true);
    if (r21AliasOk || r21BrokenOk) {
      assert.equal(runGate(checker, r21SymDir).status, 0, "R21 A4-M2: symlink into dist & broken symlink must not fail or crash");
    }
    writeFileSync(join(r21ExtDs, "Ext.css"), ".ext { color: #ff00aa; }\n");
    if (trySymlink(r21ExtDs, join(r21SymDir, "src/linked-ds"), "dir")) {
      const r21EscRun = runGate(checker, r21SymDir);
      assert.equal(r21EscRun.status, 0, "C-10: escaping symlink outside root must be skipped");
      assert.match(r21EscRun.stdout, /styleColors=0\b/);
    }
    mkdirSync(join(r21SymDir, "packages/ui"), { recursive: true });
    writeFileSync(join(r21SymDir, "packages/ui/InTree.css"), ".in-tree { color: #ff00aa; }\n");
    if (trySymlink(join(r21SymDir, "packages/ui"), join(r21SymDir, "src/in-tree-ds"), "dir")) {
      const r21ExtRun = runGate(checker, r21SymDir);
      assert.equal(r21ExtRun.status, 1, "R21 A4-M2: in-tree symlinked component dir must be traversed");
      assert.match(r21ExtRun.stdout, /styleColors=1\b/);
    }

    const r21BangFn = join(appDir, "R21M1Fn.tsx");
    writeFileSync(r21BangFn, 'if (check(x)) !/`/.test(s);\nexport const Card = styled.div`color: #ff00aa !important;`;\n');
    assert.equal(runGate(checker, r21BangFn).status, 1, "R21 M1: if (check(x)) !/`/ must not swallow trailing styled-components");
    const r21BangOk = join(appDir, "R21M1Ok.tsx");
    writeFileSync(r21BangOk, 'if (check(x)) !/`/.test(s);\n/* bg-[#ff00aa] !important */\nexport const Ok = () => <div />;\n');
    assert.equal(runGate(checker, r21BangOk).status, 0, "R21 M1: if (check(x)) !/`/ must keep block comment stripped");

    const r21M2Dir = join(scratch, "r21-m2-jsx");
    mkdirSync(r21M2Dir, { recursive: true });
    writeFileSync(
      join(r21M2Dir, "Generics.tsx"),
      [
        "type Factory = { <T>(x: T): void };",
        "type F = (<T>(x: T) => void);",
        "export default <T>(x: T) => x;",
        '/* </div> <div style={{ color: "#ff00aa" }} /> */',
        'export const Doc = () => <div data-doc=\'style="color: #ff00aa"\' data-a="<svg>" data-p="#123456" data-b="</svg>" />;',
      ].join("\n")
    );
    const r21M2Run = runGate(checker, r21M2Dir);
    assert.equal(r21M2Run.status, 0, "R21 M2: TS generics and JSX attribute strings must pass");
    assert.match(r21M2Run.stdout, /svgColors=0\b/);
    const r21M2TxtFn = join(appDir, "R21M2Txt.tsx");
    writeFileSync(r21M2TxtFn, 'export const Txt = () => <div>(click): Use /* glob <span style={{ color: "#ff00aa" }} /> */5</div>;\n');
    const r21M2TxtRun = runGate(checker, r21M2TxtFn);
    assert.equal(r21M2TxtRun.status, 1, "R21 M2: real <div> with (click): JSX text must preserve child style={{}} check");
    assert.match(r21M2TxtRun.stdout, /styleColors=1\b/);

    const r21M3 = join(appDir, "R21M3.tsx");
    writeFileSync(r21M3, "const x = /* some descriptive comment */ '90s' /* bg-[#ff00aa] !important */;\n");
    assert.equal(runGate(checker, r21M3).status, 0, "R21 M3: comment before '90s must not disable isJsValCtx");

    const r21M4 = join(appDir, "R21M4.tsx");
    writeFileSync(r21M4, 'const endpoint = helper.url( // legacy bg-[#ff00aa]\n  "/api"\n);\n');
    assert.equal(runGate(checker, r21M4).status, 0, "R21 M4: helper.url( line comment in TSX must strip cleanly");

    const r21M5 = join(appDir, "R21M5.svelte");
    writeFileSync(r21M5, "<div style=\"--note: {ok ? 'a !important' : 'b'}; color: var(--fg);\">hi</div>\n");
    assert.equal(runGate(checker, r21M5).status, 0, "R21 M5: Svelte style --note: {expr} must not leak !important");

    const r21L1 = join(appDir, "R21L1.svelte");
    writeFileSync(r21L1, '<script>\nconst a = "<svg>";\nconst PALETTE = ["#ff00aa"];\nconst b = "</svg>";\n</script>\n');
    assert.match(runGate(checker, r21L1).stdout, /svgColors=0,\s*swatchColors=1/, "R21 L1: SFC <script> '<svg>' string must not reclassify swatchColors");

    const r21L2Dir = join(scratch, "r21-l2");
    mkdirSync(r21L2Dir, { recursive: true });
    writeFileSync(join(r21L2Dir, "VueRx.vue"), '<template><div :style="{ opacity: /#ff00aa/.test(s) ? 1 : 0 }" /></template>\n');
    writeFileSync(join(r21L2Dir, "JsxImp.tsx"), 'export const Q = () => <div style={{ content: \'"!important"\' }} />;\n');
    assert.equal(runGate(checker, r21L2Dir).status, 0, "R21 L2: Vue :style regex & JSX style quoted content !important must pass");

    const guardSelfPath = fileURLToPath(GUARDRAILS_MODULE_URL);
    assert.equal(spawnSync(process.execPath, [guardSelfPath, "--unknown-flag"], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [guardSelfPath, "--out", scratch, "--stack", "bogus"], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [guardSelfPath, "--out", scratch, "--mode", "Z"], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [guardSelfPath, "--out", "   "], { encoding: "utf8" }).status, 2);

    // Round 22 regressions (R22-A3-M1..M4, R22-A3-L2):
    // 1. Multiline JSX string attribute + unclosed apostrophe guard
    const r22JsxMulti = join(scratch, "r22-jsx-multi");
    mkdirSync(r22JsxMulti, { recursive: true });
    writeFileSync(
      join(r22JsxMulti, "MultiAttr.tsx"),
      [
        'export const Doc = () => <div data-doc="\n  <span style={{ color: \'#ff00aa\' }} />\n" />;',
        'export const MultiTw = () => <button className="\n  p-[13px]\n">Hi</button>;',
      ].join("\n")
    );
    const r22JsxMultiRun = runGate(checker, r22JsxMulti);
    assert.equal(r22JsxMultiRun.status, 1, "R22 M1: multiline JSX attribute must scan tw-[13px] and suppress style inside data-doc");
    assert.match(r22JsxMultiRun.stdout, /styleColors=0.*twArbitrary=1/);

    // 2. isTsNonNullBang backward template literal & regex literal skipping
    const r22BangTpl = join(appDir, "R22BangTpl.tsx");
    writeFileSync(
      r22BangTpl,
      [
        'if (s === `)`) !/`/.test(s);',
        'if (/[)]/.test(s)) !/`/.test(s);',
        '/* bg-[#ff00aa] !important */',
        'export const Ok = () => <div />;',
      ].join("\n")
    );
    assert.equal(runGate(checker, r22BangTpl).status, 0, "R22 M2: template/regex ')' inside if(...) must not break !/`/ detection");

    // 3. isMarkupSfc HTML/Vue/Svelte attribute isolation & </script  > whitespace close tag
    const r22HtmlAttr = join(scratch, "r22-html-attr");
    mkdirSync(r22HtmlAttr, { recursive: true });
    writeFileSync(
      join(r22HtmlAttr, "Doc.html"),
      '<div data-doc=\'style="color: #ff00aa"\' data-a="<svg>" data-p="#123456" data-b="</svg>">hi</div>\n<script>\nconst a = "<svg>";\nconst PALETTE = ["#ffffff"];\nconst b = "</svg>";\n</script  >\n'
    );
    const r22HtmlRun = runGate(checker, r22HtmlAttr);
    assert.equal(r22HtmlRun.status, 0, "R22 M3: HTML data-* style/svg strings & </script  > must pass cleanly");
    assert.match(r22HtmlRun.stdout, /styleColors=0.*svgColors=0,\s*swatchColors=2/);

    // 4. styled-components custom prop interpolation & quoted content in ${...} must not leak !important
    const r22StyledImp = join(appDir, "R22StyledImp.tsx");
    writeFileSync(
      r22StyledImp,
      [
        'const A = styled.div`--note: ${(p) => p.ok ? "avoid !important" : "ok"};`;',
        'const B = styled.div`content: ${(p) => \'"!important"\'};`;',
      ].join("\n")
    );
    assert.equal(runGate(checker, r22StyledImp).status, 0, "R22 M4: styled-components --note & quoted !important in ${...} must pass");

    // 5. External nested symlink into dist/sub must be skipped cleanly via full path segments
    trySymlink(join(r21SymDir, "dist"), join(r21ExtDs, "sub-link"), "dir");
    mkdirSync(join(r21SymDir, "dist/sub"), { recursive: true });
    writeFileSync(join(r21SymDir, "dist/sub/Leak.css"), ".leak { color: #ff00aa !important; }\n");
    const r22SymExt = join(scratch, "r22-sym-ext");
    mkdirSync(join(r22SymExt, "src"), { recursive: true });
    if (trySymlink(join(r21SymDir, "dist/sub"), join(r22SymExt, "src/linked-dist-sub"), "dir")) {
      assert.equal(runGate(checker, r22SymExt).status, 0, "R22 L2: external symlink to ../dist/sub must be skipped cleanly");
    }

    // 6. Round 23 regressions (#29-#33, #35-#37, #46):
    // (#29) escaped quote inside <style>, (#30) Svelte/Vue child exprs, (#31) JSX prose '=',
    // (#32/#35) <Select<Option>> multiline attr & \s regex escape, (#33) symlink to repo root under build/,
    // (#36) backward /* ) */ in isTsNonNullBang, (#37) tests/ directory CLI target exclusion, (#46) non-dir --out exit 2
    const r23StyleEsc = join(appDir, "R23StyleEsc.html");
    writeFileSync(r23StyleEsc, "<style>.foo\\'bar { color: #ff00aa !important; }</style>\n");
    const r23StyleRun = runGate(checker, r23StyleEsc);
    assert.equal(r23StyleRun.status, 1);
    assert.match(r23StyleRun.stdout, /styleColors=1.*important=1/);

    const r23SvelteExpr = join(appDir, "R23Svelte.svelte");
    const r23VueExpr = join(appDir, "R23Vue.vue");
    writeFileSync(r23SvelteExpr, '<pre>{\'<div style="color: #ff00aa !important" />\'}</pre>\n');
    writeFileSync(r23VueExpr, '<template><pre>{{ \'<div style="color: #ff00aa !important" />\' }}</pre></template>\n');
    assert.equal(runGate(checker, r23SvelteExpr).status, 0);
    assert.equal(runGate(checker, r23VueExpr).status, 0);

    const r23ProseEq = join(appDir, "R23ProseEq.tsx");
    writeFileSync(r23ProseEq, "export const Doc = () => (\n  <div>\n    <p>Syntax: key = 'value</p>\n    {/* bg-[#ff00aa] !important */}\n  </div>\n);\n");
    assert.equal(runGate(checker, r23ProseEq).status, 0);

    const r23GenericAttr = join(appDir, "R23Generic.tsx");
    writeFileSync(r23GenericAttr, 'export const T = () => (\n  <Select<Option>\n    data-doc="\n      <span style={{ color: \'#ff00aa\' }} />\n    "\n  />\n);\n');
    assert.equal(runGate(checker, r23GenericAttr).status, 0);
    assert.doesNotMatch(checkerSrc, /\/\[\:\?=\]\|\^s\*\$/);
    assert.match(checkerSrc, /\/\[\:\?=\]\|\^\\s\*\$/);

    const r23BuildExt = join(scratch, "build/ext-repo");
    mkdirSync(join(r23BuildExt, "src"), { recursive: true });
    writeFileSync(join(r23BuildExt, "package.json"), "{}");
    writeFileSync(join(r23BuildExt, "src/Bad.css"), ".bad { color: #ff00aa; }\n");
    const r23MainApp = join(scratch, "deep/nested/main-app");
    mkdirSync(join(r23MainApp, "src"), { recursive: true });
    if (trySymlink(r23BuildExt, join(r23MainApp, "src/linked-ext"), "dir")) {
      assert.equal(runGate(checker, r23MainApp).status, 0, "C-10: symlink escaping root into external package must be skipped");
    }
    assert.equal(runGate(checker, r23BuildExt).status, 1, "repo checked out under build/ext-repo must still scan directly");

    const r23BangComment = join(appDir, "R23BangComment.tsx");
    writeFileSync(r23BangComment, "if (x /* ) */) !/`/.test(s);\n/* bg-[#ff00aa] !important */\nexport const Ok = () => <div />;\n");
    assert.equal(runGate(checker, r23BangComment).status, 0);

    const r23TestsDir = join(scratch, "r23-tests-dir/tests");
    mkdirSync(r23TestsDir, { recursive: true });
    writeFileSync(join(r23TestsDir, "bad.css"), ".bad { color: #ff00aa; }\n");
    assert.equal(runGate(checker, r23TestsDir).status, 0);

    const ggSelfPath = fileURLToPath(GUARDRAILS_MODULE_URL);
    assert.equal(spawnSync(process.execPath, [ggSelfPath, "--out", r23StyleEsc], { encoding: "utf8" }).status, 2);

    // 7. Round 24 regressions (A3-M1..M4, A3-L5..L7 + node --check on emitted checker)
    assert.equal(spawnSync(process.execPath, ["--check", checker], { encoding: "utf8" }).status, 0, "Generated checker must pass node --check");

    const r24SafeDir = join(scratch, "r24-safe");
    mkdirSync(r24SafeDir, { recursive: true });
    writeFileSync(
      join(r24SafeDir, "StyleInStr.tsx"),
      [
        'export const doc = "<style>.a { color: #ff00aa !important; }</style>";',
        'export const svgDoc = \'<path fill="#ff00aa" />\';',
        'export const rxAttr = <Comp fn={() => /<a>/.test(x)} alt=\'Keep\nline\' />;',
        'export const parenBang = (() => { if (a ? (b) : c /* ) */) !/foo/.test(x); return foo(1)! / 2; })();',
        'export const decade = <p>In the 90s\' era</p>;',
        '/* bg-[#ff00aa] !important */',
      ].join("\n") + "\n"
    );
    writeFileSync(
      join(r24SafeDir, "DocHtml.html"),
      '<div data-doc="<style>.x { color: #ff00aa !important; }</style>" data-s=\'fill="#ff00aa"\'>90s\' scene</div>\n<!-- bg-[#ff00aa] !important -->\n'
    );
    const r24SafeRun = runGate(checker, r24SafeDir);
    assert.equal(r24SafeRun.status, 0, `R24 safe samples must pass: ${r24SafeRun.stdout}`);

    const r24QuoteStyle = join(appDir, "R24QuoteStyle.svelte");
    writeFileSync(r24QuoteStyle, '<style data-note=">" lang="scss">\n.bad { color: #ff00aa !important; }\n</style>\n');
    const r24QsRun = runGate(checker, r24QuoteStyle);
    assert.equal(r24QsRun.status, 1);
    assert.match(r24QsRun.stdout, /styleColors=1.*important=1/);

    const r24FixStandaloneDir = join(scratch, "r24-standalone-root/fixtures");
    mkdirSync(r24FixStandaloneDir, { recursive: true });
    const r24FixFile = join(r24FixStandaloneDir, "StandaloneBad.css");
    writeFileSync(r24FixFile, ".bad { color: #ff00aa !important; }\n");
    assert.equal(runGate(checker, r24FixFile).status, 0, "R24 A3-L6: standalone file inside excluded fixtures/ parent dir must be skipped");

    // 8. Round 25 regressions (A3-M1..M2, A3-L1..L2, A4-H1/L1 + node --check across all stacks)
    for (const stName of ["css", "tailwind", "react"]) {
      const stDir = join(scratch, `r25-stack-${stName}`);
      generateGuardrails({ outDir: stDir, stack: stName, mode: "C" });
      assert.equal(
        spawnSync(process.execPath, ["--check", join(stDir, "check-design-discipline.mjs")], { encoding: "utf8" }).status,
        0,
        `Emitted checker for stack=${stName} must pass node --check`
      );
    }
    const r25SelfCloseHtml = join(appDir, "R25SelfClose.html");
    writeFileSync(
      r25SelfCloseHtml,
      '<script src="a.js" />\n<style />\n<style>\n.bad { color: #ff00aa !important; }\n</style>\n'
    );
    const r25SelfCloseRun = runGate(checker, r25SelfCloseHtml);
    assert.equal(r25SelfCloseRun.status, 1, "R25 A3-M1: self-closing <script /> / <style /> must not swallow following <style> block");
    assert.match(r25SelfCloseRun.stdout, /styleColors=1.*important=1/);

    const r25JsRegexDir = join(scratch, "r25-js-regex");
    mkdirSync(r25JsRegexDir, { recursive: true });
    writeFileSync(
      join(r25JsRegexDir, "RegexStyle.tsx"),
      'export const hasStyle = (s: string) => /<style>[\\s\\S]*<\\/style>/i.test(s);\nexport const ok = "<style>.a { color: #ff00aa !important; }</style>";\nexport const El = () => <div />;\n'
    );
    assert.equal(runGate(checker, r25JsRegexDir).status, 0, "R25 A3-M2: /<style>...<\\/style>/ regex literal must not suppress TSX style scanning or trigger false positives");

    const r25StyleJsxOk = join(appDir, "R25StyleJsxOk.tsx");
    writeFileSync(
      r25StyleJsxOk,
      'export function Page() {\n  return (\n    <div>\n      <style jsx global>{`\n        :root { --brand: #ff00aa; }\n      `}</style>\n    </div>\n  );\n}\n'
    );
    assert.equal(runGate(checker, r25StyleJsxOk).status, 0, "R25 A3-L1: <style jsx> :root tokens must pass cleanly");

    const r25StyleJsxBad = join(appDir, "R25StyleJsxBad.tsx");
    writeFileSync(
      r25StyleJsxBad,
      'export function BadPage() {\n  return (\n    <div>\n      <style jsx>{`\n        :root { --brand: #112233; }\n        .bad { color: #ff00aa !important; }\n      `}</style>\n    </div>\n  );\n}\n'
    );
    const r25JsxBadRun = runGate(checker, r25StyleJsxBad);
    assert.equal(r25JsxBadRun.status, 1, "R25 A3-L1: <style jsx> feature hex and !important must fail");
    assert.match(r25JsxBadRun.stdout, /styleColors=1.*important=1/);

    const r25Apostrophe = join(r25JsRegexDir, "Apostrophe.tsx");
    writeFileSync(
      r25Apostrophe,
      "export const UsersGuide = () => (\n  <div>\n    <p>Users'-guide and \"Users'\" tip</p>\n    {/* bg-[#ff00aa] !important */}\n  </div>\n);\n"
    );
    assert.equal(runGate(checker, r25JsRegexDir).status, 0, "R25 A3-L2: Users'-guide and quoted Users' must not swallow following JSX comment");

    const r25LiveTargetDir = join(scratch, "r25-real-dir");
    mkdirSync(r25LiveTargetDir, { recursive: true });
    const r25OutSym = join(scratch, "r25-out-sym");
    if (trySymlink(r25LiveTargetDir, r25OutSym, "dir")) {
      assert.equal(spawnSync(process.execPath, [ggSelfPath, "--out", r25OutSym], { encoding: "utf8" }).status, 2);
    }

    const r25PartialDir = join(scratch, "r25-partial-dir");
    const r25SecretFile = join(scratch, "r25-secret.mjs");
    mkdirSync(r25PartialDir, { recursive: true });
    writeFileSync(r25SecretFile, "// untouched\n");
    if (trySymlink(r25SecretFile, join(r25PartialDir, "check-design-discipline.mjs"), "file")) {
      assert.equal(spawnSync(process.execPath, [ggSelfPath, "--out", r25PartialDir], { encoding: "utf8" }).status, 2);
      assert.equal(readFileSync(r25SecretFile, "utf8"), "// untouched\n");
    }

    const r25CliSym = join(scratch, "r25-gg-sym.mjs");
    if (trySymlink(ggSelfPath, r25CliSym, "file")) {
      assert.equal(spawnSync(process.execPath, [r25CliSym, "--help"], { encoding: "utf8" }).status, 0);
    }

    // 9. Round 26 regressions (A3-H1..H3, A3-M4..M8, A3-L11..L13)
    const r26SvelteArbBad = join(appDir, "R26SvelteArbBad.svelte");
    writeFileSync(
      r26SvelteArbBad,
      '<div class:[&>svg]:outline-none={a} data-note="<!--" />\n<div style="color: #ff00aa" class="bg-[#123456]">Real</div>\n<!-- footer -->\n'
    );
    const r26ArbBadRun = runGate(checker, r26SvelteArbBad);
    assert.equal(r26ArbBadRun.status, 1, "R26 A3-H1: Svelte [&>svg] must not let data-note='<!--' swallow trailing violations");
    assert.match(r26ArbBadRun.stdout, /styleColors=1.*twArbitrary=1/);

    const r26SvelteArbOk = join(appDir, "R26SvelteArbOk.svelte");
    writeFileSync(r26SvelteArbOk, '<div class:[&>svg]:outline-none={a} data-doc=\'style="color: #ff00aa"\' />\n');
    assert.equal(runGate(checker, r26SvelteArbOk).status, 0, "R26 A3-H1: Svelte [&>svg] + data-doc style string must pass");

    const r26StyleJsxInterp = join(appDir, "R26StyleJsxInterp.tsx");
    writeFileSync(
      r26StyleJsxInterp,
      'export const P = ({ c }: any) => <div><style jsx>{`.a { color: ${c ? "#ff00aa" : "#123456"}; }`}</style></div>;\nexport const Q = ({ d }: any) => <div><style jsx>{`${d ? ".a { color: #ff00aa !important; }" : ""}`}</style></div>;\n'
    );
    const r26StyleJsxInterpRun = runGate(checker, r26StyleJsxInterp);
    assert.equal(r26StyleJsxInterpRun.status, 1, "R26 A3-H2: <style jsx> ${...} interpolations must be scanned");
    assert.match(r26StyleJsxInterpRun.stdout, /styleColors=3.*important=1/);

    const r26HtmlLtApos = join(appDir, "R26HtmlLtApos.html");
    writeFileSync(
      r26HtmlLtApos,
      '<p>When a<b it\'s broken</p>\n<!-- <div style="color: #ff00aa !important" class="bg-[#123456]">comment</div> -->\n'
    );
    assert.equal(runGate(checker, r26HtmlLtApos).status, 0, "R26 A3-H3: a<b + apostrophe must not disable HTML comment stripping");

    const r26JsxWildcard = join(appDir, "R26JsxWildcard.tsx");
    writeFileSync(r26JsxWildcard, 'export const D = () => <div><p>Glob:/*</p><div style={{ color: "#ff00aa" }} />{/* end */}</div>;\n');
    const r26JsxWildcardRun = runGate(checker, r26JsxWildcard);
    assert.equal(r26JsxWildcardRun.status, 1, "R26 A3-M4: JSX prose Glob:/* must not pair with {/* end */}");
    assert.match(r26JsxWildcardRun.stdout, /styleColors=1\b/);

    const r26ProseDir = join(scratch, "r26-prose-dir");
    mkdirSync(r26ProseDir, { recursive: true });
    writeFileSync(
      join(r26ProseDir, "Doc.tsx"),
      'export const Doc = () => <p>Avoid style="color: #ff00aa !important"</p>;\nexport const Doc2 = () => <p>Avoid styled.div`color: #ff00aa !important`</p>;\nexport const Pos = () => <div><p>Users\' guide and \'Save\'</p>{/* bg-[#ff00aa] !important */}</div>;\nexport const Cmp = ({ mode }: any) => <div style={{ color: mode === "!important" ? "var(--a)" : "var(--b)" }} />;\nexport const Pas = () => <Style><svg><path fill="#ff00aa" /></svg></Style>;\n'
    );
    writeFileSync(join(r26ProseDir, "Doc.html"), '<p>Avoid style="color: #ff00aa !important" and styled.div`color: #ff00aa`</p>\n');
    writeFileSync(
      join(r26ProseDir, "Container.css"),
      "@container style(--theme: #ff00aa) { .a { color: var(--fg); } }\n.card { --legacy: #ff00aa !important; color: var(--legacy); }\n"
    );
    writeFileSync(
      join(r26ProseDir, "Directive.svelte"),
      '<div style:background={/#ff00aa/.test(s) ? "var(--a)" : "var(--b)"} />\n'
    );
    const r26ProseRun = runGate(checker, r26ProseDir);
    assert.equal(r26ProseRun.status, 0, `R26 M5/M6/M7/M8/L11/L12 clean cases must pass: ${r26ProseRun.stdout}`);
    assert.match(r26ProseRun.stdout, /styleColors=0.*important=0.*twArbitrary=0.*svgColors=1\b/);

    const r26SvelteImpMod = join(appDir, "R26SvelteImpMod.svelte");
    writeFileSync(r26SvelteImpMod, '<div style:color|important="var(--fg)" />\n');
    const r26SvelteImpRun = runGate(checker, r26SvelteImpMod);
    assert.equal(r26SvelteImpRun.status, 1, "R26 A3-L11: Svelte style:color|important must count as !important");
    assert.match(r26SvelteImpRun.stdout, /important=1\b/);

    const r26JsxStyleBtClose = join(appDir, "R26JsxStyleBtClose.tsx");
    writeFileSync(
      r26JsxStyleBtClose,
      'export const P = ({ x }: any) => <div><style jsx>{`${x ? `</style>` : `.a { color: #ff00aa; }`}`}</style></div>;\n'
    );
    const r26BtCloseRun = runGate(checker, r26JsxStyleBtClose);
    assert.equal(r26BtCloseRun.status, 1, "R26 A3-L13: nested backtick </style> inside <style jsx> must not close early");
    assert.match(r26BtCloseRun.stdout, /styleColors=1\b/);

    // Round 27 regressions (A3-H1..H6, A3-M7..M11)
    const r27AstroBad = join(appDir, "R27Case1.astro");
    writeFileSync(r27AstroBad, "---\nconst cls = 'p-4';\n---\n<style>\n.card { color: #ff00aa !important; }\n</style>\n<div class=\"bg-[#ff00aa]\">Hi</div>\n");
    const r27AstroRun = runGate(checker, r27AstroBad);
    assert.equal(r27AstroRun.status, 1, "R27 A3-H1: .astro files must be scanned");
    assert.match(r27AstroRun.stdout, /styleColors=1.*important=1.*twArbitrary=1/);

    const r27HtmBad = join(appDir, "R27Case.htm");
    writeFileSync(r27HtmBad, '<div style="color: #ff00aa" class="bg-[#123456]">Hi</div>\n');
    assert.equal(runGate(checker, r27HtmBad).status, 1, "R27 A3-H1: .htm files must be scanned");

    const r27TwDir = join(scratch, "r27-tw-false-pos");
    mkdirSync(r27TwDir, { recursive: true });
    writeFileSync(
      join(r27TwDir, "TwSafe.tsx"),
      [
        'export const Doc = () => <p>Avoid bg-[#ff00aa] and p-[13px] in components.</p>;',
        'export const MSG = "Never write bg-[#ff00aa] or p-[13px]";',
        'export const check = (c: string) => c === "bg-[#ff00aa]";',
        'export const AttrDoc = () => <div data-example="bg-[#ff00aa]" title="p-[13px]">ok</div>;',
      ].join("\n") + "\n"
    );
    writeFileSync(join(r27TwDir, "TwSafe.html"), '<p>Do not use bg-[#ff00aa] or p-[13px]</p>\n');
    writeFileSync(join(r27TwDir, "TwSafe.css"), '.tip::after { content: "Avoid bg-[#ff00aa] #123456"; }\n');
    const r27TwSafeRun = runGate(checker, r27TwDir);
    assert.equal(r27TwSafeRun.status, 0, `R27 A3-H2/M10: non-class TW & quoted CSS content must pass: ${r27TwSafeRun.stdout}`);
    assert.match(r27TwSafeRun.stdout, /styleColors=0.*important=0.*twArbitrary=0/);

    const r27TwCva = join(appDir, "R27TwCva.tsx");
    writeFileSync(r27TwCva, 'const v = cva("px-2", { variants: { tone: { bad: "bg-[#ff00aa] p-[13px]" } } });\n');
    const r27TwCvaRun = runGate(checker, r27TwCva);
    assert.equal(r27TwCvaRun.status, 1);
    assert.match(r27TwCvaRun.stdout, /twArbitrary=2\b/);

    const r27AttrSlashTsx = join(appDir, "R27Slash.tsx");
    writeFileSync(r27AttrSlashTsx, 'export const C = () => <input pattern="\\" style={{ color: "#ff00aa" }} />;\n');
    assert.match(runGate(checker, r27AttrSlashTsx).stdout, /styleColors=1\b/, "R27 A3-H3: TSX attr quote must not escape with \\");
    const r27AttrSlashHtml = join(appDir, "R27Slash.html");
    writeFileSync(r27AttrSlashHtml, '<div data-win="\\" style="color: #ff00aa"></div>\n');
    assert.match(runGate(checker, r27AttrSlashHtml).stdout, /styleColors=1\b/, "R27 A3-H3: HTML attr quote must not escape with \\");

    const r27RootDeclCss = join(appDir, "R27RootDecls.css");
    writeFileSync(r27RootDeclCss, "body.dark { background: #ff00aa !important; }\n:root { color: #123456 !important; }\n");
    const r27RootDeclRun = runGate(checker, r27RootDeclCss);
    assert.equal(r27RootDeclRun.status, 1);
    assert.match(r27RootDeclRun.stdout, /styleColors=2.*important=2/, "R27 A3-H4: non-custom-prop decls in body.dark/:root must fail");

    const r27HtmlOp = join(appDir, "R27HtmlOp.tsx");
    writeFileSync(r27HtmlOp, 'export function f(a: number, b: number) { if (a <!-- b) { return 1; } return <div style={{ color: "#ff00aa" }} />; }\n');
    assert.match(runGate(checker, r27HtmlOp).stdout, /styleColors=1\b/, "R27 A3-H5: a <!-- b in JS must not open HTML comment");

    const r27WildcardJsx = join(appDir, "R27Wildcard.tsx");
    writeFileSync(r27WildcardJsx, 'export const Docs = () => <div><p>Glob: /* <span style={{ color: "#ff00aa" }}>bad</span> */ </p></div>;\n');
    assert.match(runGate(checker, r27WildcardJsx).stdout, /styleColors=1\b/, "R27 A3-H6: space after */ in open JSX must not delete real JSX child");

    const r27ProseQuotesOk = join(appDir, "R27ProseQuotesOk.tsx");
    writeFileSync(
      r27ProseQuotesOk,
      [
        'export const Help = () => <div><p>Press ` key</p>{/* bg-[#ff00aa] !important */}</div>;',
        'export const Q = () => { const a = <p>Say "hi</p>; // <div style={{ color: "#ff00aa" }} />\nreturn a; };',
        'export const D = () => <div><p>f\'(x) and 12\'</p>{/* bg-[#ff00aa] !important */}</div>;',
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r27ProseQuotesOk).status, 0, "R27 A3-M7: backtick, double quote, and prime apostrophe in JSX prose must pass");

    const r27UnclosedTpl = join(appDir, "R27UnclosedTpl.tsx");
    writeFileSync(r27UnclosedTpl, 'export const B = styled.div`color: ${unclosed; background: #ff00aa;`;\nexport const C = () => <div style={{ color: "#123456" }} />;\n');
    assert.match(runGate(checker, r27UnclosedTpl).stdout, /styleColors=2\b/, "R27 A3-M8: unclosed ${ in styled.div must not swallow subsequent JSX style");

    const r27UnclosedAttrHtml = join(appDir, "R27UnclosedAttr.html");
    writeFileSync(r27UnclosedAttrHtml, '<div style="color: #ff00aa>\n<div style="color: #123456">Real</div>\n');
    assert.match(runGate(checker, r27UnclosedAttrHtml).stdout, /styleColors=1\b/, "R27 A3-M8: unclosed HTML style quote must not swallow next line element");

    const r27BareStyleJsx = join(appDir, "R27BareStyle.tsx");
    writeFileSync(
      r27BareStyleJsx,
      [
        'export const P = ({ x }: any) => <style>{`${x ? `</style>` : `.a { color: #ff00aa !important; }`}`}</style>;',
        'export const Q = () => <style>{`@property --c { syntax: "<color>"; inherits: false; initial-value: #1d4ed8; }`}</style>;',
        'export const R = ({ cond, p }: any) => <style jsx>{cond ? `.a { color: ${p.color || "#123456"}; }` : ""}</style>;',
      ].join("\n") + "\n"
    );
    const r27BareStyleRun = runGate(checker, r27BareStyleJsx);
    assert.equal(r27BareStyleRun.status, 1);
    assert.match(r27BareStyleRun.stdout, /styleColors=2.*important=1/, "R27 A3-M9: bare <style>{...}</style>, @property exemption, and conditional fallback hex");

    const r27StyledContentOk = join(appDir, "R27StyledContentOk.tsx");
    writeFileSync(r27StyledContentOk, 'export const Tip = styled.div`&::after { content: "#ff00aa"; }`;\n');
    assert.equal(runGate(checker, r27StyledContentOk).status, 0, "R27 A3-M10: quoted CSS content '#hex' inside styled.div must pass");

    const r27SvelteExprOk = join(appDir, "R27SvelteExprOk.svelte");
    writeFileSync(
      r27SvelteExprOk,
      '<div style="color: {mode === \'#ff00aa\' ? \'var(--a)\' : \'var(--b)\'}">hi</div>\n<div style="color: {/#ff00aa/.test(s) ? \'var(--a)\' : \'var(--b)\'}">hi</div>\n'
    );
    assert.equal(runGate(checker, r27SvelteExprOk).status, 0, "R27 A3-M11: Svelte quoted style comparison & regex must not flag styleColors");

    const r28ProseOk = join(appDir, "R28H1ProseOk.tsx");
    writeFileSync(
      r28ProseOk,
      [
        'export const A = () => { const a = <p>a = "hi</p>; // <div style={{ color: "#ff00aa" }} />\nreturn a; };',
        'export const B = () => <div><p>x < 2 ? "yes" : "no"</p>{/* bg-[#ff00aa] !important */}</div>;',
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r28ProseOk).status, 0, "R28 A3-H1: JSX prose quotes with = or < must not leak outside closing tag");

    const r28TplCss = join(appDir, "R28H2TplCss.tsx");
    writeFileSync(
      r28TplCss,
      [
        "import styled from 'styled-components';",
        'export const Box = styled.div`&::after { content: "${x ? "#ff00aa" : "#112233"}"; } color: ${p => p.c || "#123456"};`;',
        'export const S1 = ({ ok }: any) => <style>{`&::after { content: "${ok ? "#ff00aa" : "#112233"}"; } .a { color: ${ok ? "#abcdef" : "var(--fg)"}; }`}</style>;',
        'export const S2 = () => <style>{`${":root { --brand: #ff00aa; } .x { content: \'#112233\'; color: #223344; }"}`}</style>;',
      ].join("\n") + "\n"
    );
    const r28TplCssRun = runGate(checker, r28TplCss);
    assert.equal(r28TplCssRun.status, 1);
    assert.match(r28TplCssRun.stdout, /styleColors=3\b/, "R28 A3-H2: extractColorsFromTplCss must catch unquoted/nested interpolations while masking quoted CSS content");

    const r28AstroJsx = join(appDir, "R28H3Astro.astro");
    writeFileSync(
      r28AstroJsx,
      '---\n---\n<div title={a < b && <span>Say \'hi</span>}><div style="color: #ff00aa">x</div></div>\n'
    );
    const r28AstroJsxRun = runGate(checker, r28AstroJsx);
    assert.equal(r28AstroJsxRun.status, 1);
    assert.match(r28AstroJsxRun.stdout, /styleColors=1\b/, "R28 A3-H3: Astro expression JSX prose apostrophe must not swallow later style");

    const r28BackslashTpl = join(appDir, "R28M4Escape.tsx");
    writeFileSync(
      r28BackslashTpl,
      'export const A = () => <div><span>{`win\\\\`}</span><div style={{ color: "#ff00aa" }} /></div>;\nexport const B = () => <div><span>{"\\\\"}</span><div style={{ color: "#123456" }} /></div>;\n'
    );
    const r28BackslashRun = runGate(checker, r28BackslashTpl);
    assert.equal(r28BackslashRun.status, 1);
    assert.match(r28BackslashRun.stdout, /styleColors=2\b/, "R28 A3-M4: escaped trailing backslashes in JS quotes/templates must close cleanly");

    const r28TwDedup = join(appDir, "R28M5TwDedup.tsx");
    writeFileSync(
      r28TwDedup,
      'export const D = ({ ok }: any) => <div className={`p-4 ${ok ? "bg-[#ff00aa]" : "p-[13px]"}`} />;\n'
    );
    const r28TwDedupRun = runGate(checker, r28TwDedup);
    assert.equal(r28TwDedupRun.status, 1);
    assert.match(r28TwDedupRun.stdout, /twArbitrary=2\b/, "R28 A3-M5: template-wrapped Tailwind arbitrary classes must not double-count");
    assert.match(r28TwDedupRun.stdout, /styleColors=0\b/, "R28 A3-M5: template-wrapped Tailwind arbitrary colors must not trigger styleColors");

    const r28SvelteAttr = join(appDir, "R28M6SvelteAttr.svelte");
    writeFileSync(
      r28SvelteAttr,
      '<div class="p-4 {ok ? "bg-[#ff00aa]" : ""}" style="color: #123456">hi</div>\n'
    );
    const r28SvelteAttrRun = runGate(checker, r28SvelteAttr);
    assert.equal(r28SvelteAttrRun.status, 1);
    assert.match(r28SvelteAttrRun.stdout, /styleColors=1\b/, "R28 A3-M6: Svelte {...} with double quotes inside quoted attr must preserve style check");
    assert.match(r28SvelteAttrRun.stdout, /twArbitrary=1\b/, "R28 A3-M6: Svelte {...} inside quoted attr still catches Tailwind arbitrary color");

    const r28GenericArrow = join(appDir, "R28M7GenericArrow.tsx");
    writeFileSync(
      r28GenericArrow,
      'export const fn = <T,>(x: T): string => String(x);\nexport const fn2 = <T extends { a: string }>(x: T): string => x.a;\nexport const C = () => <div style={{ color: "#ff00aa" }} />;\n'
    );
    const r28GenericArrowRun = runGate(checker, r28GenericArrow);
    assert.equal(r28GenericArrowRun.status, 1);
    assert.match(r28GenericArrowRun.stdout, /styleColors=1\b/, "R28 A3-M7: generic arrow functions <T>(x): Type => must not swallow JSX");

    const r28SvgBackslash = join(appDir, "R28L8SvgAttr.html");
    writeFileSync(
      r28SvgBackslash,
      '<svg data-path="C:\\"><rect fill="#ff00aa" /></svg>\n<div data-path="C:\\" style="color: #123456">hi</div>\n'
    );
    const r28SvgBackslashRun = runGate(checker, r28SvgBackslash);
    assert.equal(r28SvgBackslashRun.status, 1);
    assert.match(r28SvgBackslashRun.stdout, /styleColors=1\b/, "R28 A3-L8: backslash at end of HTML quoted attribute must not escape closing quote");

    const r28AstroRegex = join(appDir, "R28L9AstroRegex.astro");
    writeFileSync(
      r28AstroRegex,
      '---\nconst re = /^---$/m;\nconst n = 1 / 2;\n---\n<div style="color: #ff00aa">hi</div>\n'
    );
    const r28AstroRegexRun = runGate(checker, r28AstroRegex);
    assert.equal(r28AstroRegexRun.status, 1);
    assert.match(r28AstroRegexRun.stdout, /styleColors=1\b/, "R28 A3-L9: Astro frontmatter regex matching --- must not close frontmatter early");

    // Round 29 regressions (A3-H1, A3-H2, A3-M4, A3-M5, A3-M6, A3-M7, A3-L9, A3-L10, !important parity)
    const r29H1a = join(appDir, "R29H1a.tsx");
    writeFileSync(r29H1a, 'export const R1 = () => (<p>Option A // Option B <span style={{ color: "#ff00aa" }} className="bg-[#123456]">bad</span></p>);\n');
    assert.match(runGate(checker, r29H1a).stdout, /styleColors=1.*twArbitrary=1/, "R29 A3-H1: // in open JSX text must not strip trailing JSX");

    const r29H1b = join(appDir, "R29H1b.tsx");
    writeFileSync(
      r29H1b,
      'export const R2 = () => (\n  <div>\n    <p>Visit //server/share</p>\n    <div style={{ color: "#ff00aa" }} className="bg-[#123456]" />\n  </div>\n);\n/* <div style={{ color: "#abcdef" }} /> */\n'
    );
    assert.match(runGate(checker, r29H1b).stdout, /styleColors=1.*twArbitrary=1/, "R29 A3-H1: //server/share in open JSX must preserve </p> balance");

    const r29H1c = join(appDir, "R29H1c.tsx");
    writeFileSync(r29H1c, 'export const R3 = () => (<p>foo/*bar <span style={{ color: "#ff00aa" }} /> baz*/</p>);\n');
    assert.match(runGate(checker, r29H1c).stdout, /styleColors=1\b/, "R29 A3-H1: /*word inside open JSX must stay literal");

    const r29H2 = join(appDir, "r29-theme-kf.css");
    writeFileSync(r29H2, "@theme {\n  --animate-wiggle: wiggle 1s ease;\n  @keyframes wiggle {\n    0% { color: #ff00aa; }\n    100% { color: #123456; }\n  }\n}\n");
    assert.equal(runGate(checker, r29H2).status, 0, "R29 A3-H2: nested @keyframes inside @theme must stay in full-skip token mode");

    const r29M4 = join(appDir, "R29M4.tsx");
    writeFileSync(r29M4, 'export const Card = ({ a }: { a: number }) => (<div><Button disabled={a > 0}\n/* <span style={{ color: "#ff00aa" }} /> */\nclassName="p-4" /></div>);\n');
    assert.equal(runGate(checker, r29M4).status, 0, "R29 A3-M4: > inside prop expr must not turn open tag prop comment into JSX children");

    const r29M5 = join(appDir, "R29M5.svelte");
    writeFileSync(r29M5, '<div class:[&>svg]:bg-[#ff00aa]={active} class:group-hover/btn:bg-[#123456]={active} />\n');
    assert.match(runGate(checker, r29M5).stdout, /twArbitrary=2\b/, "R29 A3-M5: Svelte class: directive with [&>svg] and /name modifiers must be caught");

    const r29M6 = join(appDir, "R29M6.svelte");
    writeFileSync(r29M6, '<div style:color="/* #ff00aa */ {active ? \'var(--a)\' : \'var(--b)\'}" />\n');
    assert.equal(runGate(checker, r29M6).status, 0, "R29 A3-M6: comment inside quoted interpolated Svelte style:color must be stripped");

    const r29M7a = join(appDir, "R29M7a.astro");
    writeFileSync(r29M7a, '---\n---\n<div style={`--accent: #1d4ed8; color: var(--accent);`}>hi</div>\n');
    assert.equal(runGate(checker, r29M7a).status, 0, "R29 A3-M7: Astro style={`--accent: #...`} custom property must be skipped");

    const r29M7b = join(appDir, "R29M7b.tsx");
    writeFileSync(r29M7b, 'export const C = () => <div style={{ ["--accent"]: "#1d4ed8" } as React.CSSProperties} />;\n');
    assert.equal(runGate(checker, r29M7b).status, 0, "R29 A3-M7: TSX computed style property [\"--accent\"] must be skipped");

    const r29L9 = join(appDir, "R29L9.tsx");
    writeFileSync(r29L9, 'const btn = cva<Variants>("p-4", { variants: { tone: { bad: "bg-[#ff00aa]" } } });\n');
    assert.match(runGate(checker, r29L9).stdout, /twArbitrary=1\b/, "R29 A3-L9: generic cva<T>(...) must be scanned for Tailwind arbitrary classes");

    const r29L10 = join(appDir, "R29L10.tsx");
    writeFileSync(r29L10, 'export const Icon = ({ ok }: any) => (<svg\n  data-note="line1\n  />"\n  viewBox="0 0 24 24"\n><path fill={ok ? "#ff00aa" : "#123456"} /></svg>);\n');
    const r29L10Run = runGate(checker, r29L10);
    assert.equal(r29L10Run.status, 0);
    assert.match(r29L10Run.stdout, /svgColors=2, swatchColors=0/, "R29 A3-L10: multiline <svg attr=\"...\\n/>\"> must stay svgColors");

    const r29Imp = join(appDir, "r29-imp.css");
    writeFileSync(r29Imp, ".a { color: var(--fg) ! important; background: var(--bg) !IMPORTANT; }\n");
    assert.match(runGate(checker, r29Imp).stdout, /important=2\b/, "R29 parity: ! important whitespace and case variants caught");

    // Round 30 regressions (A3-H1 >4KB JSX cursor, A3-H2 Svelte attr backticks, A3-H3 TS generic vs later </Tag>, A3-M5 a<b escape, A3-M6 Svelte quoted style: inner ", A3-L8 adjacent className)
    const r30H1Big = join(appDir, "R30H1Big.tsx");
    writeFileSync(
      r30H1Big,
      `export const Page = () => (\n  <div>\n    ${"<section><span>item</span></section>\n    ".repeat(140)}Route A // Route B <div style={{ color: "#ff00aa" }} className="bg-[#123456]" />\n    <p>foo /* bar <span style={{ color: "#654321" }} /> baz */</p>\n  </div>\n);\n`
    );
    assert.match(runGate(checker, r30H1Big).stdout, /styleColors=2.*twArbitrary=1/, "R30 A3-H1: >4KB component must preserve enclosing JSX context");

    const r30H2Svelte = join(appDir, "R30H2.svelte");
    writeFileSync(
      r30H2Svelte,
      "<div class={`bg-[#ff00aa] // note`} />\n<div style={`color: #123456 // note`} />\n"
    );
    assert.match(runGate(checker, r30H2Svelte).stdout, /styleColors=1.*twArbitrary=1/, "R30 A3-H2: Svelte attr {} backtick tracking with // must keep violations");

    const r30H3Generic = join(appDir, "R30H3.tsx");
    writeFileSync(
      r30H3Generic,
      'const identity = <Item>(x: Item): Item => x;\nexport const badge = cva("bg-[#ff00aa]");\nexport const Card = styled.div`color: #123456;`;\nexport const View = () => <Item><span>hi</span></Item>;\n'
    );
    assert.match(runGate(checker, r30H3Generic).stdout, /styleColors=1.*twArbitrary=1/, "R30 A3-H3: TS generic <Item>(x: Item): Item => must not swallow intermediate styled/cva before </Item>");

    const r30M5Comp = join(appDir, "R30M5.tsx");
    writeFileSync(
      r30M5Comp,
      'const ok = a<b;\nconst q = "12\\""; /* export const Card = styled.div`color: #ff00aa;`; */\n'
    );
    assert.equal(runGate(checker, r30M5Comp).status, 0, "R30 A3-M5: a<b comparison must not disable escaped quotes and leak comments");

    const r30M6SvelteQuote = join(appDir, "R30M6.svelte");
    writeFileSync(
      r30M6SvelteQuote,
      '<div style:color="/* #123456 */ {active ? "#ff00aa" : "var(--fg)"}" />\n'
    );
    const r30M6Run = runGate(checker, r30M6SvelteQuote);
    assert.match(r30M6Run.stdout, /styleColors=1\b/, "R30 A3-M6: Svelte quoted style: with inner double quotes must catch #ff00aa and strip comment");

    const r30L8AdjClass = join(appDir, "R30L8.tsx");
    writeFileSync(
      r30L8AdjClass,
      'export const A = (props: any) => <div {...props}className="bg-[#ff00aa]" />;\nexport const B = () => <div id="x"className="p-[13px]" />;\n'
    );
    assert.match(runGate(checker, r30L8AdjClass).stdout, /twArbitrary=2\b/, "R30 A3-L8: className immediately after } or \" must still be scanned");

    // Round 31 regressions (A3-M1 \" in HTML/JSX attrs, A3-M2 .astro/.tsx <style {expr}> open tag, A2-H1 async generic parity, A3-L5 dead helpers removed)
    const r31M1Tsx = join(appDir, "R31M1.tsx");
    writeFileSync(
      r31M1Tsx,
      'export const A = () => <div data-win="\\" style={{ color: "#ff00aa" }} />;\nexport const B = () => <span data-win="\\" className="bg-[#123456]" />;\n'
    );
    assert.match(runGate(checker, r31M1Tsx).stdout, /styleColors=1.*twArbitrary=1/, 'R31 A3-M1: data-win="\\" in JSX must close cleanly');
    const r31M1Html = join(appDir, "r31-m1.html");
    writeFileSync(r31M1Html, '<div data-win="\\" style="color: #ff00aa" class="bg-[#123456]">x</div>\n');
    assert.match(runGate(checker, r31M1Html).stdout, /styleColors=1.*twArbitrary=1/, 'R31 A3-M1: data-win="\\" in HTML must close cleanly');

    const r31M2Astro = join(appDir, "R31M2.astro");
    writeFileSync(
      r31M2Astro,
      '<style define:vars={{ note: x > 0 ? "a" : "b" }}>\n.x { color: #ff00aa; }\n</style>\n'
    );
    assert.match(runGate(checker, r31M2Astro).stdout, /styleColors=1\b/, "R31 A3-M2: .astro <style define:vars={{ x > 0 }}> must parse style body");
    const r31M2Tsx = join(appDir, "R31M2.tsx");
    writeFileSync(
      r31M2Tsx,
      'export const S = ({ x }: { x: number }) => <style jsx={x > 0}>{`.x { color: #ff00aa; }`}</style>;\n'
    );
    assert.match(runGate(checker, r31M2Tsx).stdout, /styleColors=1\b/, "R31 A3-M2: JSX <style jsx={x > 0}> must parse style body");

    const r31H1Async = join(appDir, "R31H1Async.tsx");
    writeFileSync(
      r31H1Async,
      'const f = async <Foo>(x: Foo): Promise<Foo> => x;\nexport const badge = cva("bg-[#ff00aa]");\nexport const V = () => <Foo><span /></Foo>;\n'
    );
    assert.match(runGate(checker, r31H1Async).stdout, /twArbitrary=1\b/, "R31 A2-H1 parity: async generic <Foo> must not swallow intermediate cva()");

    const r31CheckerSrc = readFileSync(checker, "utf8");
    for (const deadName of [
      "isOpenJsxTagAttrString",
      "hasUnmatchedClosingTagBeforeClose",
      "isUnclosedJsxOpenTagToEnd",
      "maskCssQuotedStringsInTpl",
    ]) {
      assert.equal(r31CheckerSrc.includes(deadName), false, `R31 A3-L5: dead helper ${deadName} must not be emitted`);
    }

    // Round 32 regressions (A3-H1..H3, A3-M4..M6, A3-L8)
    const r32H1Vue = join(appDir, "R32H1.vue");
    writeFileSync(
      r32H1Vue,
      '<script setup lang="ts">\nconst x = <string>val;\n// const bad = styled.div`color: #ff00aa !important;`;\n/* const cls = cva("bg-[#ff00aa]"); */\n</script>\n<template><div class="bg-surface">ok</div></template>\n'
    );
    assert.equal(runGate(checker, r32H1Vue).status, 0, "R32 A3-H1: TS angle-bracket cast inside Vue <script> must not disable comment stripping");
    const r32H1Astro = join(appDir, "R32H1.astro");
    writeFileSync(
      r32H1Astro,
      '---\nconst x = <string>val;\n// const cls = cva("bg-[#ff00aa]");\n/* const s = styled.div`color: #ff00aa !important;`; */\n---\n<div class="bg-surface">ok</div>\n'
    );
    assert.equal(runGate(checker, r32H1Astro).status, 0, "R32 A3-H1: TS angle-bracket cast in Astro frontmatter must not disable comment stripping");
    const r32H1Svelte = join(appDir, "R32H1.svelte");
    writeFileSync(
      r32H1Svelte,
      '<script lang="ts">\nconst x = <string>val;\n// const cls = cva("bg-[#ff00aa]");\n</script>\n<div class="bg-surface">ok</div>\n'
    );
    assert.equal(runGate(checker, r32H1Svelte).status, 0, "R32 A3-H1: TS angle-bracket cast in Svelte <script> must not disable comment stripping");
    const r32H1Ts = join(appDir, "r32-h1.ts");
    writeFileSync(
      r32H1Ts,
      'const x = <string>val;\n// const bad = styled.div`color: #ff00aa !important;`;\nexport const ok = 1;\n'
    );
    assert.equal(runGate(checker, r32H1Ts).status, 0, "R32 A3-H1: TS angle-bracket cast in .ts file must not disable comment stripping");

    const r32H2Dangerous = join(appDir, "R32H2Dangerous.tsx");
    writeFileSync(
      r32H2Dangerous,
      'export const S1 = () => <style dangerouslySetInnerHTML={{ __html: ".card { color: #ff00aa !important; }" }} />;\nexport const S2 = () => <style dangerouslySetInnerHTML={{ __html: `.b { color: #123456 !important; }` }}></style>;\n'
    );
    assert.match(runGate(checker, r32H2Dangerous).stdout, /styleColors=2.*important=2/, "R32 A3-H2: React <style dangerouslySetInnerHTML> must be scanned");

    const r32H3CallSig = join(appDir, "R32H3CallSig.tsx");
    writeFileSync(
      r32H3CallSig,
      'interface I { <Item>(x: Item): void; }\nexport const Card = styled.div`color: #ff00aa !important;`;\nexport const badge = cva("bg-[#ff00aa]");\nexport const V = () => <Item><span>hi</span></Item>;\n'
    );
    assert.match(runGate(checker, r32H3CallSig).stdout, /styleColors=1.*important=1.*twArbitrary=1/, "R32 A3-H3: interface call signature must not swallow intermediate styled/cva");

    const r32M4Dont = join(appDir, "R32M4Dont.tsx");
    writeFileSync(
      r32M4Dont,
      'export const A = () => <div style={{ fontFamily: "Don\'t", color: "red !important" }} />;\nexport const C = styled.div`color: ${(p: any) => p.ok ? "Don\'t" : "#ff00aa"};`;\n'
    );
    assert.match(runGate(checker, r32M4Dont).stdout, /styleColors=1.*important=1/, "R32 A3-M4: apostrophe in Don't must not mask subsequent JS string literals");

    const r32M5Astro = join(appDir, "R32M5.astro");
    writeFileSync(r32M5Astro, '<div data-a="{foo" class="bg-[#ff00aa]" data-b="bar}" />\n');
    assert.match(runGate(checker, r32M5Astro).stdout, /twArbitrary=1\b/, "R32 A3-M5: Astro quoted attr with { must not swallow following class");

    const r32M6Quoted = join(appDir, "R32M6.tsx");
    writeFileSync(r32M6Quoted, 'export const Q = () => <div style={{ content: \'"#ff00aa"\' }} />;\nexport const QEsc = () => <div style={{ content: "\\"#ff00aa\\"" }} />;\n');
    assert.equal(runGate(checker, r32M6Quoted).status, 0, "R32 A3-M6: quoted content in TSX style={{}} must not count as styleColors");
    const r32M6Svelte = join(appDir, "R32M6.svelte");
    writeFileSync(r32M6Svelte, '<div style={`content: "#ff00aa"; color: var(--fg);`}>hi</div>\n');
    assert.equal(runGate(checker, r32M6Svelte).status, 0, "R32 A3-M6: quoted content in Svelte style={``} must not count as styleColors");

    const r32L8Interp = join(appDir, "R32L8.tsx");
    writeFileSync(
      r32L8Interp,
      'export const C = styled.div`${(p: any) => p.ok ? "--note: avoid !important;" : ""}`;\n'
    );
    assert.equal(runGate(checker, r32L8Interp).status, 0, "R32 A3-L8: custom property !important inside template interpolation must be ignored");

    // Round 33 regressions (H2 nested JSX prose inside attr={...}, H3 styled()/css() object/call syntax, M7 .ts/.js scanning, M8 cssQ across template ${...}, L10 untyped call-sig, L11 TS computed var cast, L12 SCSS // before </style>)
    const r33H2JsxAttr = join(appDir, "R33H2.tsx");
    writeFileSync(
      r33H2JsxAttr,
      'export const A = () => <Panel header={<span>Don\'t // skip</span>} footer={<div style={{ color: "#ff00aa !important" }} />} />;\nexport const B = () => <div style={{ ["--tok" as string]: "#112233", color: "#abcdef" }} />;\n'
    );
    assert.match(runGate(checker, r33H2JsxAttr).stdout, /styleColors=2.*important=1/, "R33 A3-H2/L11: nested JSX apostrophe & // inside header={...} must not blind footer, and ['--tok' as string] must be stripped");

    const r33H3StyledCall = join(appDir, "R33H3.ts");
    writeFileSync(
      r33H3StyledCall,
      [
        'export const Box = styled.div({ color: "#ff00aa !important", "--tok": "#112233" });',
        'export const dynCss = css`&::after { content: "${(p: any) => p.ok ? \'#ff00aa\' : \'#112233\'}"; color: var(--fg); }`;',
        'export const quotedCall = css(`&::after { content: "${(p: any) => p.ok ? \'#ff00aa\' : \'#112233\'}"; color: var(--fg); }`);',
        'export function css(x: any) { return "#000"; }',
        'export const helperCall = obj.css("#999");',
      ].join("\n") + "\n"
    );
    assert.match(runGate(checker, r33H3StyledCall).stdout, /styleColors=1.*important=1/, "R33 A3-H3/M7/M8: .ts must scan styled.div({}) while ignoring css``/css() quoted ${} and helper obj.css");

    const r33JsFile = join(appDir, "r33-plain.js");
    writeFileSync(
      r33JsFile,
      'export const badge = cva("bg-[#ff00aa]");\nexport const box = styled.button({ backgroundColor: "#112233" });\n'
    );
    assert.match(runGate(checker, r33JsFile).stdout, /styleColors=1.*twArbitrary=1/, "R33 A3-M7: .js file with cva() and styled() must be scanned");

    const r33L10Sig = join(appDir, "R33L10.tsx");
    writeFileSync(
      r33L10Sig,
      'interface I { <Item>(x): void; }\nexport const card = styled.div`color: #ff00aa;`;\nexport const badge = cva("bg-[#ff00aa]");\nexport const V = () => <Item><span>hi</span></Item>;\n'
    );
    assert.match(runGate(checker, r33L10Sig).stdout, /styleColors=1.*twArbitrary=1/, "R33 A3-L10: untyped call-sig <Item>(x): void; must not swallow styled/cva");

    const r33L12Scss = join(appDir, "R33L12.vue");
    writeFileSync(
      r33L12Scss,
      '<style lang="scss">.a { color: #ff00aa; } // comment </style><template><div class="bg-[#123456]" /></template>\n'
    );
    assert.match(runGate(checker, r33L12Scss).stdout, /styleColors=1.*twArbitrary=1/, "R33 A3-L12: SCSS // same-line </style> must close cleanly so <template> is scanned");

    // Round 34 regressions (A3-M1..M4 & A3-L8: call-form template custom props, css/sx JSX props, extended TW_ARB_RE, dsaf-ignore waiver parity, hex ID keys):
    const r34M1Tpl = join(appDir, "R34M1.tsx");
    writeFileSync(
      r34M1Tpl,
      [
        'export const B1 = styled.div({ "--x": `${p.name}\'s`, color: "#ff00aa" });',
        'export const B2 = styled.div((p: any) => ({ "--x": `${p.name}\'s`, color: "#ff00aa" }));',
        'export const B3 = css({ "--x": "ok", "&:hover": { "--y": `${a}; b`, color: "#ff00aa" } });',
      ].join("\n") + "\n"
    );
    assert.match(runGate(checker, r34M1Tpl).stdout, /styleColors=3\b/, "R34 A3-M1: template literal custom props with apostrophe or ; must not hide #ff00aa");

    const r34M2CssSx = join(appDir, "R34M2.tsx");
    writeFileSync(
      r34M2CssSx,
      'export const C = () => (\n  <>\n    <div css={{ color: "#ff00aa !important" }} />\n    <Box sx={{ color: "#ff00aa !important" }} />\n  </>\n);\n'
    );
    assert.match(runGate(checker, r34M2CssSx).stdout, /styleColors=2.*important=2/, "R34 A3-M2: Emotion css={{}} and MUI sx={{}} props must flag colors & !important");

    const r34M3Tw = join(appDir, "R34M3.tsx");
    writeFileSync(
      r34M3Tw,
      '<div className="bg-[oklch(0.6_0.2_250)] text-[rgb(255,0,0)] [color:#112233] w-[317px] min-h-[53px] inset-x-[13px] [padding-inline:15px] [width:200px]" />\n'
    );
    assert.match(runGate(checker, r34M3Tw).stdout, /styleColors=0.*twArbitrary=8/, "R34 A3-M3: extended TW_ARB_RE parity with audit-tokens.mjs");

    const r34L8Id = join(appDir, "R34L8.tsx");
    writeFileSync(
      r34L8Id,
      'export const c1 = css({ "#bad": { color: "var(--fg)" } });\nexport const c2 = css({ color: "#bad" });\n'
    );
    assert.match(runGate(checker, r34L8Id).stdout, /styleColors=1\b/, "R34 A3-L8: object-form hex ID selector key must pass while hex value fails");

    const r34M4CssOk = join(appDir, "R34M4Ok.css");
    writeFileSync(
      r34M4CssOk,
      "/* dsaf-ignore dsaf/hardcoded-color -- brand legacy hero exception */\n/* dsaf-ignore dsaf/important-override -- third-party modal z-index override */\n.a { color: #ff00aa !important; }\n"
    );
    assert.equal(runGate(checker, r34M4CssOk).status, 0, "R34 A3-M4: valid dsaf-ignore stacked waivers in CSS must pass");

    const r34M4TsxOk = join(appDir, "R34M4Ok.tsx");
    writeFileSync(
      r34M4TsxOk,
      [
        "export const C = () => (",
        "  <>",
        "    {/* dsaf-ignore dsaf/tailwind-arbitrary -- third-party portal z-offset workaround */}",
        '    <div className="bg-[#ff00aa]" />',
        "  </>",
        ");",
        "export const D = () => (",
        "  <>",
        "    {",
        "      /* dsaf-ignore dsaf/important-override -- override legacy portal style rule */",
        "    }",
        '    <div style={{ color: "red !important" }} />',
        "  </>",
        ");",
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r34M4TsxOk).status, 0, "R34 A3-M4: JSX {/* ... */} and wrapped { /* ... */ } Reflex waivers must pass");

    const r34M4Weak = join(appDir, "R34M4Weak.css");
    writeFileSync(r34M4Weak, "/* dsaf-ignore dsaf/hardcoded-color -- todo */\n.a { color: #ff00aa; }\n");
    assert.match(runGate(checker, r34M4Weak).stdout, /styleColors=1\b/, "R34 A3-M4: weak/short waiver reason must NOT waive Reflex hit");
    assert.match(runGate(checker, r34M4Weak).stdout, /R34M4Weak\.css:1: dsaf-ignore dsaf\/hardcoded-color not honoured/, "E3: a rejected waiver is explained in the output");

    // Round 36 regressions (A3-M1..M5 & A2-M3: styled template waivers, nested JSX in expr, <svg + \" escape, Svelte |important expr, style jsx/dangerouslySetInnerHTML line alignment, JSX line waiver):
    const r36M1StyledWaive = join(appDir, "R36M1.tsx");
    writeFileSync(
      r36M1StyledWaive,
      'import styled from "styled-components";\nexport const Card = styled.div`\n  /* dsaf-ignore dsaf/hardcoded-color -- brand legacy hero gradient fallback */\n  color: #ff00aa;\n`;\n'
    );
    assert.equal(runGate(checker, r36M1StyledWaive).status, 0, "R36 A3-M1: dsaf-ignore inside styled.div template literal must waive");

    const r36M2NestedJsx = join(appDir, "R36M2.tsx");
    writeFileSync(
      r36M2NestedJsx,
      'export const Page = ({ ok }: { ok: boolean }) => (\n  <Card header={<div>{ok && <div>nested Don\'t</div>}</div>} className="bg-[#ff00aa]" style={{ color: "#ff00aa" }} />\n);\n'
    );
    assert.match(runGate(checker, r36M2NestedJsx).stdout, /styleColors=1.*twArbitrary=1/, "R36 A3-M2: nested JSX inside {ok && <div>...</div>} must not hide className/style");

    const r36M3OpenLt = join(appDir, "R36M3.tsx");
    writeFileSync(
      r36M3OpenLt,
      'const open = "<svg";\nconst esc = "\\""; // <div className="bg-[#ff00aa]" style={{ color: "#ff00aa !important" }} />\nexport const Ok = () => <div className="p-4" />;\n'
    );
    assert.equal(runGate(checker, r36M3OpenLt).status, 0, "R36 A3-M3: JS string containing '<svg' must not disable \\\" escapes on next line");

    const r36M4SvelteImp = join(appDir, "R36M4.svelte");
    writeFileSync(
      r36M4SvelteImp,
      '<script>\n  export let textColor = "var(--fg)";\n  export let cond = true;\n</script>\n<div style:color|important={textColor}>Hi</div>\n<span style:border-color|important={cond ? "var(--a)" : "var(--b)"}>Yo</span>\n'
    );
    assert.match(runGate(checker, r36M4SvelteImp).stdout, /important=2\b/, "R36 A3-M4: Svelte style:prop|important={ident} must emit 1 !important and ternary must emit 1 !important");

    const r36M5WaiverAlign = join(appDir, "R36M5.tsx");
    writeFileSync(
      r36M5WaiverAlign,
      [
        "export const S = ({ ok }: { ok: boolean }) => (",
        "  <style jsx>{",
        "    ok",
        "      ? // dsaf-ignore dsaf/hardcoded-color -- legacy third-party chart theme",
        '        ".chart { color: #ff00aa; }"',
        '      : ""',
        "  }</style>",
        ");",
        "export const D = () => (",
        "  <style",
        '    id="legacy"',
        "    dangerouslySetInnerHTML={{",
        "      __html:",
        "        // dsaf-ignore dsaf/hardcoded-color -- embedded third-party chart palette",
        '        ".box { border-color: #112233; }",',
        "    }}",
        "  />",
        ");",
        "// dsaf-ignore dsaf/hardcoded-color -- single-line escaped legacy rule",
        'export const Esc = () => <style>{".a { color: red; }\\n.b { color: #ff00aa; }"}</style>;',
        "export const JsxLine = () => (",
        "  <div>",
        "    {",
        "      // dsaf-ignore dsaf/tailwind-arbitrary -- intentional design token",
        "    }",
        '    <div className="p-[13px]" />',
        "  </div>",
        ");",
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r36M5WaiverAlign).status, 0, "R36 A3-M5/A2-M3: conditional <style jsx>, multiline dangerouslySetInnerHTML, \\n-escaped style, and { // dsaf-ignore } waivers must align on exact line numbers");

    // Round 37 regressions (R36-A3-M1..M3, R36-A3-L1, R36-A2-M3 parity):
    const r37M1 = join(appDir, "R37M1.tsx");
    writeFileSync(
      r37M1,
      [
        'import styled from "styled-components";',
        "export const Card = styled.div`",
        "  ${(p: any) =>",
        "    p.active",
        '      ? "opacity: 0.9;"',
        '      : "opacity: 0.5;"',
        "  }",
        "  /* dsaf-ignore dsaf/hardcoded-color -- brand legacy hero exception */",
        "  color: #ff00aa;",
        "  /* dsaf-ignore dsaf/important-override -- brand legacy hero exception */",
        "  padding: 8px !important;",
        "`;",
        "export const Card2 = styled.div`",
        "  ${(p: any) =>",
        "    // dsaf-ignore dsaf/hardcoded-color -- brand legacy hero exception",
        '    p.active ? "color: #ff00aa;" : "color: var(--fg);"',
        "  }",
        "`;",
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r37M1).status, 0, "R37 A3-M1: multi-line ${...} interpolations must preserve line numbers for downstream & inner waivers");

    const r37M2 = join(appDir, "R37M2.tsx");
    writeFileSync(
      r37M2,
      [
        "export const S = ({ ok }: { ok: boolean }) => (",
        "  <style jsx>{ok ? `",
        "    /* dsaf-ignore dsaf/hardcoded-color -- legacy third-party chart theme */",
        "    .chart { color: #ff00aa; }",
        '  ` : ""}</style>',
        ");",
        "export const D = ({ ok }: { ok: boolean }) => (",
        "  <style",
        "    dangerouslySetInnerHTML={{",
        "      __html: ok",
        "        ? `/* dsaf-ignore dsaf/hardcoded-color -- legacy chart theme override */ .a { color: #ff00aa; }`",
        '        : "",',
        "    }}",
        "  />",
        ");",
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r37M2).status, 0, "R37 A3-M2: CSS /* dsaf-ignore */ inside conditional <style jsx> and dangerouslySetInnerHTML must waive");

    const r37M3 = join(appDir, "R37M3.tsx");
    writeFileSync(
      r37M3,
      [
        'import styled from "styled-components";',
        "export const Box = styled.div({",
        '  content: `"line1\\n#ff00aa"`,',
        "});",
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r37M3).status, 0, "R37 A3-M3: \\n escape inside template literal CSS-in-JS string must not break CSS quote masking");

    const r37L1 = join(appDir, "R37L1.tsx");
    writeFileSync(
      r37L1,
      [
        "export const C = () => (",
        "  <div style={{",
        "    [",
        '      "--tok"',
        '    ]: "#1d4ed8",',
        "    // dsaf-ignore dsaf/hardcoded-color -- brand legacy hero exception",
        '    color: "#ff00aa",',
        "  } as any} />",
        ");",
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r37L1).status, 0, "R37 A3-L1: multi-line computed custom property key must preserve newlines");

    const r37Stacked = join(appDir, "R37Stacked.tsx");
    writeFileSync(
      r37Stacked,
      [
        "export const P = () => (",
        "  <>",
        "    {",
        "      /* dsaf-ignore dsaf/tailwind-arbitrary -- valid first waiver reason */",
        "      /* dsaf-ignore dsaf/important-override -- valid second waiver reason */",
        "    }",
        '    <div className="p-[13px] !text-red-500" />',
        "  </>",
        ");",
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r37Stacked).status, 0, "R37 A2-M3: stacked Prettier JSX waivers inside one { ... } block must both apply");

    // Round 38 regressions (R37-A3-M1..M3 & R37-A3-L1):
    const r38M1 = join(appDir, "R38M1.tsx");
    writeFileSync(
      r38M1,
      [
        "const msg = '90s -> foo'; // const c = styled.div`color: #ff00aa !important;`;",
        "const r = '90s < 2000'; // const b = cva(\"bg-[#ff00aa]\");",
        "const ok = '90s -> foo'; /* dsaf-ignore dsaf/hardcoded-color -- brand legacy hero */ export const C = styled.div`color: #ff00aa;`;",
        "const ok2 = '90s -> bar';",
        "/* dsaf-ignore dsaf/hardcoded-color -- brand legacy hero line */",
        "export const C2 = styled.div`color: #ff00aa;`;",
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r38M1).status, 0, "R38 A3-M1: '90s string with < or > in .tsx must not invert trailing comments or waivers");

    const r38M2 = join(appDir, "R38M2.svelte");
    writeFileSync(
      r38M2,
      [
        "<script>",
        'const s = "</script>";',
        '// <div style="color: #123456 !important" class="bg-[#abcdef]">x</div>',
        "</script>",
        '<div class="p-4" />',
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r38M2).status, 0, "R38 A3-M2: '</script>' inside JS string must not close SFC <script> early");

    const r38M3Tsx = join(appDir, "R38M3.tsx");
    writeFileSync(
      r38M3Tsx,
      [
        'import styled from "styled-components";',
        'export const A = styled.div({ "& #feed": { color: "var(--fg)" }, "#feed:hover": { color: "var(--fg)" } });',
        'export const B = () => <div style={{ "& > #cafe": { color: "var(--fg)" } } as any} />;',
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r38M3Tsx).status, 0, "R38 A3-M3: compound CSS-in-JS selector keys with #id must not trigger hardcoded-color");

    const r38M3Vue = join(appDir, "R38M3.vue");
    writeFileSync(r38M3Vue, `<template><div :style="{ '& #feed': { color: 'var(--fg)' } }" /></template>\n`);
    assert.equal(runGate(checker, r38M3Vue).status, 0, "R38 A3-M3: Vue :style compound #id selector key must not trigger hardcoded-color");

    const r38M3Ternary = join(appDir, "R38M3Ternary.tsx");
    writeFileSync(
      r38M3Ternary,
      [
        'import styled from "styled-components";',
        'export const Bad1 = styled.div((p: any) => p.ok ? { color: "#ff00aa" } : { color: "var(--fg)" });',
        'export const Bad2 = ({ ok }: { ok: boolean }) => <div style={ok ? { color: "#112233" } : { color: "var(--fg)" }} />;',
      ].join("\n") + "\n"
    );
    assert.match(runGate(checker, r38M3Ternary).stdout, /styleColors=2\b/, "R38 A3-M3: ternary property values must NOT be masked by selector key masking");

    const r38L1Weak = join(appDir, "r38-weak.css");
    writeFileSync(r38L1Weak, "/* dsaf-ignore dsaf/hardcoded-color -- intentional. */\n.a { color: #ff00aa; }\n");
    assert.equal(runGate(checker, r38L1Weak).status, 1, "R38 A3-L1: 'intentional.' must be rejected consistently with ci-report.mjs");

    // Round 39 (R38-A3-M1 multiline ${...} inside CSS-in-JS quoted strings + R38-A3-M2 call-form css()/styled() waivers):
    const r39M1Ok = join(appDir, "R39M1Ok.tsx");
    writeFileSync(
      r39M1Ok,
      [
        'import styled, { css } from "styled-components";',
        "export const a = css`",
        '  .x { content: "${',
        '    p ? "1" : "2"',
        '  }"; /* #ff00aa !important */ }',
        "`;",
        "export const b = css`",
        '  .x { content: "${',
        "    a",
        '  }"; --tok: #ff00aa; }',
        "`;",
        "export const c = css`",
        '  .x { --tok: "${',
        "    a",
        '  }"; }',
        "`;",
        "export const d = css`:root { &.dark { --a: #ff00aa; } }`;",
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r39M1Ok).status, 0, "R39 A3-M1: multiline ${...} in CSS-in-JS strings and &.dark custom props must pass");

    const r39M1Bad = join(appDir, "R39M1Bad.tsx");
    writeFileSync(
      r39M1Bad,
      [
        'import { css } from "styled-components";',
        "export const s = css`",
        '  @theme { --x: "${',
        "    a",
        '  }"; } .bad { color: #ff00aa !important; }',
        "`;",
      ].join("\n") + "\n"
    );
    const r39M1BadRes = runGate(checker, r39M1Bad);
    assert.equal(r39M1BadRes.status, 1);
    assert.match(r39M1BadRes.stdout, /styleColors=1\b/, "R39 A3-M1: .bad after @theme with multiline ${...} must catch hardcoded color");
    assert.match(r39M1BadRes.stdout, /important=1\b/, "R39 A3-M1: .bad after @theme with multiline ${...} must catch !important");

    const r39M2Call = join(appDir, "R39M2Call.tsx");
    writeFileSync(
      r39M2Call,
      [
        'import styled, { css } from "styled-components";',
        "export const s = css(`",
        "  /* dsaf-ignore dsaf/hardcoded-color -- brand legacy hero gradient fallback */",
        "  .hero { color: #ff00aa; }",
        "`);",
        "export const Box = styled.div(`",
        "  /* dsaf-ignore dsaf/hardcoded-color -- brand legacy hero gradient fallback */",
        "  color: #ff00aa;",
        "`);",
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r39M2Call).status, 0, "R39 A3-M2: call-form css(...) and styled.div(...) CSS waivers must be honored");

    // Round 40 (R39-A3-H1, M1..M4, L1..L2):
    const r40SameLineScript = join(appDir, "R40Script.svelte");
    writeFileSync(
      r40SameLineScript,
      [
        "<script>const x = 1; // comment </script>",
        "<style>.bad { color: #ff00aa; }</style>",
        "<div />",
      ].join("\n") + "\n"
    );
    assert.match(runGate(checker, r40SameLineScript).stdout, /styleColors=1\b/, "R40 A3-H1: // ... </script> on same line must close script cleanly");

    const r40Generics = join(appDir, "R40Generics.tsx");
    writeFileSync(
      r40Generics,
      [
        'export const f = <T extends { a: string } = { a: "x" }>(x: T) => x; /* color: #ff00aa */',
        'export const g = <Item>(x = 1) => [x];',
        "// color: #ff00aa",
        "export const App = () => <Item>ok</Item>;",
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r40Generics).status, 0, "R40 A3-M1: TS generic object default constraint and default param arrow fn must not leave trailing comments unstripped");

    const r40WaiversDir = join(scratch, "r40-waivers");
    mkdirSync(r40WaiversDir, { recursive: true });
    writeFileSync(
      join(r40WaiversDir, "App.vue"),
      [
        "<template>",
        '  <div style="/* dsaf-ignore dsaf/hardcoded-color -- brand legacy gradient fallback */ color: #ff00aa;" />',
        '  <div :style="{\n    /* dsaf-ignore dsaf/hardcoded-color -- brand legacy gradient fallback */\n    color: \'#ff00aa\'\n  }" />',
        '  <div :class="[\n    // dsaf-ignore dsaf/tailwind-arbitrary -- custom hero layout grid\n    \'w-[317px]\'\n  ]" />',
        "</template>",
      ].join("\n") + "\n"
    );
    writeFileSync(
      join(r40WaiversDir, "Dir.svelte"),
      [
        '<div style:color="/* dsaf-ignore dsaf/hardcoded-color -- brand legacy gradient fallback */ #ff00aa" />',
        '<div style:color={/* dsaf-ignore dsaf/hardcoded-color -- brand legacy gradient fallback */ \'#ff00aa\'} />',
        '<div class="p-2 {/* dsaf-ignore dsaf/tailwind-arbitrary -- custom hero layout grid */ \'w-[317px]\'}" />',
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r40WaiversDir).status, 0, "R40 A3-M2: waivers inside style/:style/:class/style:prop attrs must be honored");

    const r40SvgQuotes = join(appDir, "R40Svg.tsx");
    writeFileSync(
      r40SvgQuotes,
      [
        'export const Icon = () => <><svg><text>a<b\'s</text><path fill="#ff00aa" /></svg><div>\'</div></>;',
        'export const After = () => <div className="bg-[#ff00aa]" />;',
      ].join("\n") + "\n"
    );
    const r40SvgRun = runGate(checker, r40SvgQuotes);
    assert.equal(r40SvgRun.status, 1);
    assert.match(r40SvgRun.stdout, /twArbitrary=1\b.*svgColors=1\b/, "R40 A3-M3: <b's in <svg><text> must not drop </svg> block");

    const r40CondStyleJsx = join(appDir, "R40CondStyleJsx.tsx");
    writeFileSync(
      r40CondStyleJsx,
      [
        'export const S = ({ cond, x }: any) => (',
        `  <style jsx>${" ".repeat(70)}{cond ? \`@property --c { syntax: \${x}; initial-value: #ff00aa; }\` : ""}</style>`,
        ");",
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r40CondStyleJsx).status, 0, "R40 A3-M4: conditional <style jsx> after >64 spaces with @property + ${x} must preserve @property block");

    const r40WithMethod = join(appDir, "R40WithMethod.ts");
    writeFileSync(r40WithMethod, 'export const v = [1, 2].with(0, 1) / 2; /* "#ff00aa" */\n');
    assert.equal(runGate(checker, r40WithMethod, { DSAF_MAX_SWATCH_COLORS: "0" }).status, 0, "R40 A3-L1: .with() member call before / 2 must not be parsed as regex literal");

    const r40AttrNoise = join(appDir, "R40AttrNoise.tsx");
    writeFileSync(
      r40AttrNoise,
      'export const Page = () => <div data-doc=\'fill="#ff00aa"\'><a href="#abc">Go</a><form action="#123"><button formaction="#456">Go</button></form></div>;\n'
    );
    const r40AttrRun = runGate(checker, r40AttrNoise, { DSAF_MAX_SVG_COLORS: "0", DSAF_MAX_SWATCH_COLORS: "0" });
    assert.equal(r40AttrRun.status, 0, `R40 A3-L2: data-doc/href/action/formaction must emit svgColors=0, swatchColors=0: ${r40AttrRun.stdout}`);
    assert.match(r40AttrRun.stdout, /svgColors=0,\s*swatchColors=0/);

    const r40Backfill = join(appDir, "R40Backfill.tsx");
    writeFileSync(
      r40Backfill,
      'export const Page = () => <div backfill="#ff00aa" data-fill="#112233" />;\n'
    );
    const r40BackfillRun = runGate(checker, r40Backfill, { DSAF_MAX_SVG_COLORS: "0" });
    assert.equal(r40BackfillRun.status, 0, `R40 A3-L2: backfill/data-fill must not match SVG_PROP_HEX_RE (svgColors=0): ${r40BackfillRun.stdout}`);
    assert.match(r40BackfillRun.stdout, /svgColors=0\b/);

    // Round 41 (R40-A3-H1 JSX prop expression attr false positive, R40-A3-H2 CSS custom prop unquoted escape,
    // R40-A3-M1 SVG JSX expression apostrophe, R40-A3-M2 Svelte quoted style inline waiver, R40-A3-M3 PascalCase <Script> tag):
    const r41JsxExpr = join(appDir, "R41JsxExpr.tsx");
    writeFileSync(
      r41JsxExpr,
      [
        "export const C = () => (",
        '  <div title={(() => { let t = "\\\" /*"; return t; })()}>',
        '    <span style={{ color: "#ff00aa" }}>bad</span>',
        "  </div>",
        ");",
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r41JsxExpr).status, 1, "R41 A3-H1: string inside JSX prop expression must not become multiline attr and swallow /*");

    const r41CssEsc = join(appDir, "R41CssEsc.css");
    writeFileSync(
      r41CssEsc,
      [
        ".ok { --x: \\{; --note: \\\"; }",
        ".bad { color: #ff00aa; }",
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r41CssEsc).status, 1, "R41 A3-H2: escaped brace/quote in unquoted CSS custom prop value must not swallow next rule");

    const r41SvgJsx = join(appDir, "R41SvgJsx.tsx");
    writeFileSync(
      r41SvgJsx,
      [
        "export const Icon = ({ show }: { show: boolean }) => (",
        "  <div>",
        "    <svg>{show && <text>Don't panic</text>}</svg>",
        '    <div style={{ color: "#ff00aa" }}>real</div>',
        "  </div>",
        ");",
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r41SvgJsx).status, 1, "R41 A3-M1: apostrophe inside SVG JSX expression must not swallow following component style violation");

    const r41SvelteWaiver = join(appDir, "R41SvelteWaiver.svelte");
    writeFileSync(
      r41SvelteWaiver,
      [
        '<div style="/* dsaf-ignore dsaf/hardcoded-color -- approved brand swatch token */ {ok ? \'color: #ff00aa\' : \'\'}" />',
        '<div style="color: #abcdef" />',
      ].join("\n") + "\n"
    );
    const r41SvRes = runGate(checker, r41SvelteWaiver);
    assert.equal(r41SvRes.status, 1, "R41 A3-M2: inline Svelte style waiver before {...} must waive line 1 ONLY, leaving line 2 active");
    assert.match(r41SvRes.stdout, /styleColors=1\b/);

    for (const [fname, content] of [
      ["R41Script.svelte", '<Script>\n<div style="color: #ff00aa" />\n</Script>\n'],
      ["R41Script.vue", '<template><Script><div style="color: #ff00aa" /></Script></template>\n'],
      ["R41Script.astro", '<Script><div style="color: #ff00aa" /></Script>\n'],
    ]) {
      const fp = join(appDir, fname);
      writeFileSync(fp, content);
      assert.equal(runGate(checker, fp).status, 1, `R41 A3-M3: PascalCase <Script> in ${fname} must not suppress inner markup violation`);
    }

    // Round 42 (R41-A3-H1 .astro quoted attrs, R41-A3-H2 call-form regex/', R41-A3-M1 <svg> bracket depth, R41-A3-M2 uppercase HTML STYLE/CLASS):
    const r42AstroOpen = join(appDir, "R42AstroOpen.astro");
    writeFileSync(r42AstroOpen, '---\n---\n<div data-a="open { //" style="color: #ff00aa" />\n');
    const r42AstroOpenRes = runGate(checker, r42AstroOpen);
    assert.equal(r42AstroOpenRes.status, 1, "R42 A3-H1: literal { // inside .astro double-quoted attr must not suppress style attr");
    assert.match(r42AstroOpenRes.stdout, /styleColors=1\b/);

    const r42AstroFakeWaive = join(appDir, "R42AstroFakeWaive.astro");
    writeFileSync(
      r42AstroFakeWaive,
      '---\n---\n<div title="x {/* dsaf-ignore dsaf/hardcoded-color -- fake string */}" style="color: #ff00aa" />\n<div class="bg-[#ff00aa] {ok}" />\n'
    );
    const r42AstroFakeRes = runGate(checker, r42AstroFakeWaive);
    assert.equal(r42AstroFakeRes.status, 1, "R42 A3-H1: fake comment inside .astro quoted attr must not waive & literal bg-[#ff00aa] must catch");
    assert.match(r42AstroFakeRes.stdout, /styleColors=1\b.*twArbitrary=1\b/);

    const r42StyledRegexWaived = join(appDir, "R42StyledRegexOk.ts");
    writeFileSync(
      r42StyledRegexWaived,
      [
        'import styled from "styled-components";',
        "export const Box = styled.div((p: any) => /'/.test(p.x) ? `",
        "  /* dsaf-ignore dsaf/hardcoded-color -- approved brand swatch tint */",
        "  color: #ff00aa;",
        '` : "");',
      ].join("\n") + "\n"
    );
    assert.equal(
      runGate(checker, r42StyledRegexWaived).status,
      0,
      "R42 A3-H2: regex literal /'/ inside call-form styled.div() must not hide template waiver"
    );

    const r42StyledRegexBad = join(appDir, "R42StyledRegexBad.ts");
    writeFileSync(
      r42StyledRegexBad,
      [
        'import styled from "styled-components";',
        'export const Box = styled.div((p: any) => /\'/.test(p.x) ? `color: #ff00aa;` : "");',
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r42StyledRegexBad).status, 1, "R42 A3-H2: unwaived color after regex literal /'/ must still fail");

    const r42SvgBrack = join(appDir, "R42SvgBrack.svelte");
    writeFileSync(
      r42SvgBrack,
      '<svg class:[&>path]:hidden={ok} color="#ff00aa" />\n<svg class:[&>path]:hidden={ok}><path fill="#112233" /></svg>\n'
    );
    assert.equal(runGate(checker, r42SvgBrack).status, 0, "R42 A3-M1: <svg class:[&>path]:hidden> must not close <svg> tag early at >");

    const r42HtmlUpper = join(appDir, "R42Upper.html");
    writeFileSync(r42HtmlUpper, '<div STYLE="color: #ff00aa" CLASS="bg-[#112233]">hi</div>\n');
    const r42HtmlUpperRes = runGate(checker, r42HtmlUpper);
    assert.equal(r42HtmlUpperRes.status, 1, "R42 A3-M2: uppercase STYLE/CLASS in .html must fail both checks");
    assert.match(r42HtmlUpperRes.stdout, /styleColors=1\b.*twArbitrary=1\b/);

    // Round 43 (R42-A3-H1 string waiver spoofing, R42-A3-H2 SVG style/attr classification, R42-A3-M3 whitespace/bracket styled, R42-A3-M4 CSS brace waiver boundary):
    const r43SpoofTw = join(appDir, "R43SpoofTw.tsx");
    writeFileSync(
      r43SpoofTw,
      'export const A = () => <div className={ok ? "/* dsaf-ignore dsaf/tailwind-arbitrary -- spoof */ bg-[#112233]" : ""} />;\n'
    );
    assert.equal(runGate(checker, r43SpoofTw).status, 1, "R43 A3-H1: string literal inside className expression must NOT waive");

    const r43SpoofStyleObj = join(appDir, "R43SpoofStyle.tsx");
    writeFileSync(
      r43SpoofStyleObj,
      'export const B = () => <div style={{ color: "/* dsaf-ignore dsaf/hardcoded-color -- spoof */ #ff00aa" }} />;\n'
    );
    assert.equal(runGate(checker, r43SpoofStyleObj).status, 1, "R43 A3-H1: string literal inside JSX style={} must NOT waive");

    const r43SpoofStyledObj = join(appDir, "R43SpoofStyledObj.ts");
    writeFileSync(
      r43SpoofStyledObj,
      'import styled from "styled-components";\nexport const C = styled.div({ color: "/* dsaf-ignore dsaf/hardcoded-color -- spoof */ #ff00aa" });\n'
    );
    assert.equal(runGate(checker, r43SpoofStyledObj).status, 1, "R43 A3-H1: property value string inside styled.div({}) must NOT waive");

    const r43SpoofSvelteDir = join(appDir, "R43SpoofDir.svelte");
    writeFileSync(
      r43SpoofSvelteDir,
      "<div style:color={'/* dsaf-ignore dsaf/hardcoded-color -- spoof */ #ff00aa'} />\n"
    );
    assert.equal(runGate(checker, r43SpoofSvelteDir).status, 1, "R43 A3-H1: string literal inside Svelte style:color={} must NOT waive");

    const r43SvgStyle = join(appDir, "R43SvgStyle.html");
    writeFileSync(
      r43SvgStyle,
      '<svg viewBox="0 0 10 10"><style>.icon{fill:#ff00aa}</style><rect style="fill:#112233" width="10" height="10"/></svg>\n'
    );
    const r43SvgRes = runGate(checker, r43SvgStyle);
    assert.equal(r43SvgRes.status, 0, "R43 A3-H2: <svg><style> and inline SVG style= must be classified as svgColors, not styleColors");
    assert.match(r43SvgRes.stdout, /styleColors=0\b/);

    const r43StyledForms = join(appDir, "R43StyledForms.ts");
    writeFileSync(
      r43StyledForms,
      'import styled from "styled-components";\nexport const A = styled .div`color: #ff00aa;`;\nexport const B = styled["button"]`background: #112233;`;\nexport const C = styled (Base)`border-color: #223344;`;\n'
    );
    const r43StyledFormsRes = runGate(checker, r43StyledForms);
    assert.equal(r43StyledFormsRes.status, 1, "R43 A3-M3: styled .div / styled['button'] / styled (Base) must be detected");
    assert.match(r43StyledFormsRes.stdout, /styleColors=3\b/);

    const r43CssBrace = join(appDir, "R43CssBrace.css");
    writeFileSync(
      r43CssBrace,
      ".a {\n/* dsaf-ignore dsaf/hardcoded-color -- should not cross closing brace */\n}\n.b { color: #ff00aa; }\n"
    );
    assert.equal(runGate(checker, r43CssBrace).status, 1, "R43 A3-M4: CSS block comment followed by closing brace must NOT waive next rule");

    // Round 44 (R43-A3-H1 embedded JS string waivers, R43-A3-M2 brace inline comment, R43-A3-M3 css() custom prop interpolation, R43-A3-L4 svg style comments):
    const r44SpoofTplExpr = join(appDir, "R44SpoofTplExpr.tsx");
    writeFileSync(
      r44SpoofTplExpr,
      [
        'import styled from "styled-components";',
        'export const A = styled.div`',
        '  ${(p: any) => (p.ok ? "/* dsaf-ignore dsaf/hardcoded-color -- spoof */" : "")}',
        '  color: #ff00aa;',
        '`;',
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r44SpoofTplExpr).status, 1, "R44 A3-H1: string inside styled-components ${} must NOT waive");

    const r44SpoofCallLocal = join(appDir, "R44SpoofCallLocal.tsx");
    writeFileSync(
      r44SpoofCallLocal,
      [
        'import styled from "styled-components";',
        'export const B = styled.div(() => {',
        '  const fake = "/* dsaf-ignore dsaf/hardcoded-color -- spoof local */";',
        '  const fakeTpl = `/* dsaf-ignore dsaf/hardcoded-color -- spoof local tpl */`;',
        '  return { color: "#ff00aa" };',
        '});',
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r44SpoofCallLocal).status, 1, "R44 A3-H1: local var string/template inside call-form styled must NOT waive");

    const r44SpoofDanger = join(appDir, "R44SpoofDanger.tsx");
    writeFileSync(
      r44SpoofDanger,
      [
        'export const D = ({ s }: any) => (',
        '  <style dangerouslySetInnerHTML={{',
        '    __html: `${s} "/* dsaf-ignore dsaf/hardcoded-color -- spoof */" color: #ff00aa;`',
        '  }} />',
        ');',
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r44SpoofDanger).status, 1, "R44 A3-H1: string inside dangerouslySetInnerHTML expression must NOT waive");

    const r44BraceInline = join(appDir, "R44BraceInline.css");
    writeFileSync(r44BraceInline, ".a { color: inherit; } /* dsaf-ignore dsaf/hardcoded-color -- inline on closing brace */\n.b { color: #ff00aa; }\n");
    assert.equal(runGate(checker, r44BraceInline).status, 1, "R44 A3-M2: comment on line with '}' must NOT waive next rule");

    const r44CallCustomProp = join(appDir, "R44CallCustomProp.ts");
    writeFileSync(
      r44CallCustomProp,
      'import { css } from "@emotion/react";\nexport const A = (ok: boolean) => css(`--accent: ${ok ? "#112233" : "#445566"};`);\n'
    );
    const r44CustomPropRes = runGate(checker, r44CallCustomProp);
    assert.equal(r44CustomPropRes.status, 0, "R44 A3-M3: call-form css() custom property interpolation must not fail");
    assert.match(r44CustomPropRes.stdout, /styleColors=0\b/);

    const r44SvgCmt = join(appDir, "R44SvgStyleCmt.html");
    writeFileSync(r44SvgCmt, '<svg><style>/* #123456 */ path { fill: #abcdef; }</style></svg>\n');
    const r44SvgCmtRes = runGate(checker, r44SvgCmt);
    assert.equal(r44SvgCmtRes.status, 0);
    assert.match(r44SvgCmtRes.stdout, /svgColors=1\b/);

    // Round 45 (Astro {/* dsaf-ignore */}, <svg><style> embedded </style>, JSX prose inside ${}, @supports selector(#id)):
    const r45AstroSingle = join(appDir, "R45AstroSingle.astro");
    writeFileSync(
      r45AstroSingle,
      "---\n---\n{/* dsaf-ignore dsaf/tailwind-arbitrary -- custom hero grid track width */}\n<div class=\"w-[317px]\" />\n"
    );
    assert.equal(runGate(checker, r45AstroSingle).status, 0, "R45 A3-M1: Astro single-line {/* dsaf-ignore */} must waive next element");

    const r45AstroMulti = join(appDir, "R45AstroMulti.astro");
    writeFileSync(
      r45AstroMulti,
      "---\n---\n{\n  /* dsaf-ignore dsaf/tailwind-arbitrary -- custom hero grid track width */\n}\n<div class=\"w-[317px]\" />\n"
    );
    assert.equal(runGate(checker, r45AstroMulti).status, 0, "R45 A3-M1: Astro multiline { /* dsaf-ignore */ } must waive next element");

    const r45SvgTsx = join(appDir, "R45SvgEmbed.tsx");
    writeFileSync(r45SvgTsx, 'export const I = () => <svg><style>{`/* </style> #111111 */`}</style></svg>;\n');
    const r45SvgTsxRes = runGate(checker, r45SvgTsx, { DSAF_MAX_SVG_COLORS: "0" });
    assert.equal(r45SvgTsxRes.status, 0, "R45 A3-M2: TSX <svg><style> embedded </style> comment must be stripped");
    assert.match(r45SvgTsxRes.stdout, /svgColors=0\b/);

    const r45SvgVue = join(appDir, "R45SvgEmbed.vue");
    writeFileSync(r45SvgVue, '<template><svg><style>.a { content: "</style>"; } /* #111111 */ path { fill: #abcdef; }</style></svg></template>\n');
    const r45SvgVueRes = runGate(checker, r45SvgVue);
    assert.equal(r45SvgVueRes.status, 0);
    assert.match(r45SvgVueRes.stdout, /svgColors=1\b/, "R45 A3-M2: Vue <svg><style> string </style> must skip comment while counting real fill hex");

    const r45JsxTplProse = join(appDir, "R45JsxTplProse.tsx");
    writeFileSync(
      r45JsxTplProse,
      [
        'const ok1 = `${<div>12" {/* dsaf-ignore dsaf/hardcoded-color -- valid screen size label */}<span style={{ color: "#ff00aa" }} /></div>}`;',
        'const ok2 = `${<div>12" {/* <span style={{ color: "#ff00aa" }} /> */}</div>}`;',
      ].join("\n") + "\n"
    );
    const r45JsxTplRes = runGate(checker, r45JsxTplProse, { DSAF_MAX_SWATCH_COLORS: "0" });
    assert.equal(r45JsxTplRes.status, 0, "R45 A3-L1: JSX prose quote inside ${<div>...</div>} must not swallow comments or waivers");

    const r45Supports = join(appDir, "R45Supports.css");
    writeFileSync(
      r45Supports,
      "@supports selector(#abcdef) { .a { color: var(--fg); } }\n"
    );
    assert.equal(runGate(checker, r45Supports).status, 0, "R45 A3-L2: @supports selector(#abcdef) must not flag ID as hardcoded hex");
    const r45SupportsColor = join(appDir, "R45SupportsColor.css");
    writeFileSync(r45SupportsColor, "@supports (color: #abcdef) { .a { color: var(--fg); } }\n");
    assert.equal(runGate(checker, r45SupportsColor).status, 0, "R65 #4: @supports (color: #abcdef) capability probe prelude must match hook/rgb behavior");
    const r45SupportsBodyFail = join(appDir, "R45SupportsBodyFail.css");
    writeFileSync(r45SupportsBodyFail, "@supports (color: #abcdef) { .a { color: #123456; } }\n");
    assert.match(runGate(checker, r45SupportsBodyFail).stdout, /styleColors=1\b/, "R65 #4: hardcoded hex in @supports body must still fail");

    // Round 46 (A3-H2 nested template waivers, A3-M3 call-form object-prop css`` waivers, A3-M4 non-JSX block }, A2-M3 TW arb color/light-dark):
    const r46CondTpl = join(appDir, "R46CondTpl.tsx");
    writeFileSync(
      r46CondTpl,
      [
        'import styled from "styled-components";',
        "export const Box = styled.div`",
        "  color: var(--fg);",
        '  ${(p: any) => (p.active ? `/* dsaf-ignore dsaf/hardcoded-color -- active brand pill surface */ background: #ff00aa;` : "")}',
        '  ${(p: any) => (p.force ? `/* dsaf-ignore dsaf/important-override -- override third-party tooltip */ color: red !important;` : "")}',
        "`;",
      ].join("\n") + "\n"
    );
    const r46CondRes = runGate(checker, r46CondTpl);
    assert.equal(r46CondRes.status, 0, "R46 A3-H2: waivers inside conditional nested template literals must waive styleColors and important");

    const r46ObjProp = join(appDir, "R46ObjPropCss.tsx");
    writeFileSync(
      r46ObjProp,
      [
        'import styled, { css } from "styled-components";',
        "export const Box = styled.div({",
        '  "&:hover": css`',
        "    /* dsaf-ignore dsaf/hardcoded-color -- brand hover spotlight color */",
        "    color: #ff00aa;",
        "  `,",
        "});",
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r46ObjProp).status, 0, "R46 A3-M3: call-form styled({...}) object-property css`` waiver must pass");

    const r46NonJsxBlk = join(appDir, "R46NonJsxBlock.tsx");
    writeFileSync(
      r46NonJsxBlk,
      [
        'import styled from "styled-components";',
        "{",
        "  /* dsaf-ignore dsaf/hardcoded-color -- dead standalone block before styled def */",
        "}",
        "const S = styled.div`color: #ff00aa;`;",
        "export const App = () => <S />;",
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r46NonJsxBlk).status, 1, "R46 A3-M4: non-JSX block } must NOT waive following const statement");

    const r46IfNewline = join(appDir, "R46IfNewline.tsx");
    writeFileSync(
      r46IfNewline,
      [
        'import styled from "styled-components";',
        "if (true)",
        "{",
        "  /* dsaf-ignore dsaf/hardcoded-color -- inside dead if block */",
        "}",
        "const S = styled.div`color: #ff00aa;`;",
        "export const App = () => <S />;",
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r46IfNewline).status, 1, "R46 A3-M4: if-block } must NOT waive following const statement");

    const r46TwArb = join(appDir, "R46TwArb.tsx");
    writeFileSync(
      r46TwArb,
      'export const A = () => <div className="bg-[color(display-p3_1_0.2_0.1)] bg-[light-dark(red,blue)]" />;\n'
    );
    const r46TwArbRes = runGate(checker, r46TwArb);
    assert.equal(r46TwArbRes.status, 1, "R46 A2-M3: guardrail TW_ARB_RE must flag color() and light-dark()");
    assert.match(r46TwArbRes.stdout, /twArbitrary=2\b/);

    // Round 47 (A3-H1 svg<style>, A3-H2 unspaced keyword'str', A3-M3 css={`/* dsaf-ignore */`}, A3-L4 long-comment regex, A4-M2/M3 waiver parity):
    const r47SvgStyle = join(appDir, "R47SvgStyle.tsx");
    writeFileSync(
      r47SvgStyle,
      [
        "export const Icon = () => (",
        "  <svg>",
        '    <style>{"/* </svg> */ .x { content: \\"</svg>\\"; } /* { */"}</style>',
        '    <path fill="#ff00aa" />',
        "  </svg>",
        ");",
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r47SvgStyle).status, 0, "R47 A3-H1: <style> inside <svg> must not break SVG range boundaries");

    const r47UnspacedKw = join(appDir, "R47UnspacedKw.tsx");
    writeFileSync(
      r47UnspacedKw,
      [
        "import'react';",
        "export const A = ({ k }: { k: string }) => {",
        "  switch (k) {",
        "    case'x': return <div style={{ color: '#ff00aa' }} />;",
        "    default: return <p>Someone else's card</p>;",
        "  }",
        "};",
      ].join("\n") + "\n"
    );
    const r47UnspacedRes = runGate(checker, r47UnspacedKw);
    assert.equal(r47UnspacedRes.status, 1, "R47 A3-H2: import'react'/case'x' must not be misparsed as apostrophes");
    assert.match(r47UnspacedRes.stdout, /styleColors=1\b/);

    const r47CssAttr = join(appDir, "R47CssAttrWaiver.tsx");
    writeFileSync(
      r47CssAttr,
      [
        "export const Ok = () => (",
        "  <div",
        "    css={`",
        "      /* dsaf-ignore dsaf/hardcoded-color -- brand gradient fallback for canvas */",
        "      color: #ff00aa;",
        "    `}",
        "  />",
        ");",
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r47CssAttr).status, 0, "R47 A3-M3: CSS waiver inside css={`...`} template attribute must waive");

    const r47CssSpoof = join(appDir, "R47CssAttrSpoof.tsx");
    writeFileSync(
      r47CssSpoof,
      'export const Bad = () => <div style={{ color: "/* dsaf-ignore dsaf/hardcoded-color -- spoof */ #ff00aa" }} />;\n'
    );
    assert.equal(runGate(checker, r47CssSpoof).status, 1, "R47 A3-M3: quoted string inside style={{}} must NOT waive");

    const r47LongCmtRe = join(appDir, "R47LongCommentRegex.tsx");
    writeFileSync(
      r47LongCmtRe,
      [
        "export const fn = () => { return /* comment exceeding 24 characters before regex literal */ /'/; };",
        'export const B = () => <div style={{ color: "#ff00aa" }} />;',
      ].join("\n") + "\n"
    );
    const r47LongCmtRes = runGate(checker, r47LongCmtRe);
    assert.equal(r47LongCmtRes.status, 1, "R47 A3-L4: long block comment between return and regex /'/ must still close regex");
    assert.match(r47LongCmtRes.stdout, /styleColors=1\b/);

    const r47SameLineClose = join(appDir, "R47SameLineClose.tsx");
    writeFileSync(
      r47SameLineClose,
      [
        "export const C = () => (",
        "  <>",
        "    {",
        "      /* dsaf-ignore dsaf/hardcoded-color -- same-line brand gradient accent */",
        '    } <span style={{ color: "#ff00aa" }} />',
        "  </>",
        ");",
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r47SameLineClose).status, 0, "R47 A4-M2: multiline { /* dsaf-ignore */ } <span /> on close line must waive");

    const r47ObjAfterClose = join(appDir, "R47ObjAfterClose.tsx");
    writeFileSync(
      r47ObjAfterClose,
      [
        "const xs = [",
        "  {",
        "    /* dsaf-ignore dsaf/hardcoded-color -- object literal, not JSX */",
        "  },",
        "];",
        'export const D = () => <span style={{ color: "#ff00aa" }} />;',
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r47ObjAfterClose).status, 1, "R47 A4-M2: JS object literal }, must NOT waive later JSX");

    const r47Intervening = join(appDir, "R47Intervening.css");
    writeFileSync(
      r47Intervening,
      [
        "/* dsaf-ignore dsaf/hardcoded-color -- brand gradient fallback for canvas */",
        "/* regular comment explaining reason */",
        ".a { color: #ff00aa; }",
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r47Intervening).status, 0, "R47 A4-M3: intervening regular comment between dsaf-ignore and target must waive");

    // Round 48 (A3-M1, A3-M2, A3-M3, A3-L1, A4-M1):
    const r48Dir = join(scratch, "r48-tests");
    mkdirSync(r48Dir, { recursive: true });
    // A3-M1: token blocks, custom prop defs & #id headers masked inside JSX style/css & Vue :style
    const r48JsxCssAttr = join(r48Dir, "R48JsxCssAttr.tsx");
    writeFileSync(
      r48JsxCssAttr,
      [
        'export const A = () => <div css=":root { --a: #ff00aa; } #hero { color: var(--fg); }" style={{ "--x": "#112233 !important" }} />;',
      ].join("\n") + "\n"
    );
    const r48M1JsxRes = runGate(checker, r48JsxCssAttr);
    assert.equal(r48M1JsxRes.status, 0, "R48 A3-M1: token block, custom prop def, and #hero header inside JSX css/style must not flag");
    assert.match(r48M1JsxRes.stdout, /styleColors=0\b.*important=0\b|important=0\b.*styleColors=0\b/);

    const r48VueBoundStyle = join(r48Dir, "R48VueBoundStyle.vue");
    writeFileSync(
      r48VueBoundStyle,
      '<template><div :style="\':root { --a: #ff00aa; } #card { --b: #112233 !important; color: var(--fg); }\'" /></template>\n'
    );
    assert.equal(runGate(checker, r48VueBoundStyle).status, 0, "R48 A3-M1: Vue bound :style token/custom-prop/#id masking");

    // A3-M2: waiver immediately before ${expr} inside styled template preserves following expr target
    const r48TplBeforeExpr = join(r48Dir, "R48TplBeforeExpr.tsx");
    writeFileSync(
      r48TplBeforeExpr,
      [
        'import styled from "styled-components";',
        'const prop = "color";',
        'export const Box = styled.div`',
        '  /* dsaf-ignore dsaf/hardcoded-color -- approved dynamic palette swatch */',
        '  ${prop}: #ff00aa;',
        '`;',
      ].join("\n") + "\n"
    );
    const r48M2Res = runGate(checker, r48TplBeforeExpr);
    assert.equal(r48M2Res.status, 0, "R48 A3-M2: waiver directly before ${prop}: #ff00aa must waive following line");
    assert.match(r48M2Res.stdout, /styleColors=0\b/);

    // A3-M3: stray '{' in .html/.vue <svg> and {{ "</svg>" }} Vue mustache inside <svg>
    const r48HtmlSvg = join(r48Dir, "R48HtmlSvg.html");
    writeFileSync(r48HtmlSvg, '<svg><text>{literal</text></svg><div style="color: #ff00aa" />\n');
    const r48M3HtmlRes = runGate(checker, r48HtmlSvg);
    assert.equal(r48M3HtmlRes.status, 1, "R48 A3-M3: stray '{' in HTML <svg> must not swallow following <div style>");
    assert.match(r48M3HtmlRes.stdout, /styleColors=1\b/);

    const r48VueSvg = join(r48Dir, "R48VueSvg.vue");
    writeFileSync(r48VueSvg, '<template><svg><text>{literal {{ a < b ? "</svg>" : "" }}</text></svg><div style="color: #ff00aa" /></template>\n');
    const r48M3VueRes = runGate(checker, r48VueSvg);
    assert.equal(r48M3VueRes.status, 1, "R48 A3-M3: Vue <svg> stray '{' and mustache '</svg>' must close properly");
    assert.match(r48M3VueRes.stdout, /styleColors=1\b/);

    // A3-L1: comparison 'a <b && <div style=...>' with space before '<' must still detect JSX element
    const r48CmpJsx = join(r48Dir, "R48CmpJsx.tsx");
    writeFileSync(r48CmpJsx, 'export const C = ({ a, b }: any) => (a <b && <div style={{ color: "#ff00aa" }} />);\n');
    const r48L1Res = runGate(checker, r48CmpJsx);
    assert.equal(r48L1Res.status, 1, "R48 A3-L1: 'a <b && <div style=...>' must parse JSX attribute");
    assert.match(r48L1Res.stdout, /styleColors=1\b/);

    // A4-M1: stacked multiline JSX comment containers & JSX text/{expr} before container
    const r48StackedJsx = join(r48Dir, "R48StackedJsx.tsx");
    writeFileSync(
      r48StackedJsx,
      [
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
      ].join("\n") + "\n"
    );
    const r48M1StackRes = runGate(checker, r48StackedJsx);
    assert.equal(r48M1StackRes.status, 0, "R48 A4-M1: stacked multiline JSX containers after JSX text/{title} must waive following element");
    assert.match(r48M1StackRes.stdout, /styleColors=0\b.*important=0\b/);

    // Round 49 (A3-M2 ++/! before <, A3-M3 style/css/sx/:style templates, A3-M4 Svelte <svg> {expr}, A3-L1 #hex keys before []/arrow, A4-M1 closing line code):
    for (const [label, src] of [
      ["r49-m2-pp", 'export const F = (i: number, n: number) => i++ <n && n > 0;\n/* <div style={{ color: "#ff00aa" }} /> */\n'],
      ["r49-m2-bang", 'export const F = (count: number | undefined, max: number) => count! <max && max > 0;\n/* <div style={{ color: "#ff00aa" }} /> */\n'],
    ]) {
      const f = join(r48Dir, `${label}.tsx`);
      writeFileSync(f, src);
      assert.equal(runGate(checker, f).status, 0, `R49 A3-M2: ${label} must not trigger comment leak`);
    }
    const r49M2Fn = join(r48Dir, "R49M2Fn.tsx");
    writeFileSync(
      r49M2Fn,
      'export const F = (i: number, n: number) => { if (i++ <n && n > 0) return null; };\nexport const Bad = styled.div`color: #ff00aa;`;\n'
    );
    const r49M2FnRes = runGate(checker, r49M2Fn);
    assert.equal(r49M2FnRes.status, 1, "R49 A3-M2: ++ < must not swallow downstream styled.div");
    assert.match(r49M2FnRes.stdout, /styleColors=1\b/);

    for (const [label, fname, src] of [
      ["jsx-css-var", "R49M3CssVar.tsx", 'export const A = ({ c }: any) => <div css={`--accent: ${c || "#112233"}; color: var(--accent);`} />;\n'],
      ["jsx-css-theme", "R49M3CssTheme.tsx", 'export const A = ({ c }: any) => <div css={`@theme { --a: ${c || "#112233"}; }`} />;\n'],
      ["jsx-css-url", "R49M3CssUrl.tsx", 'export const A = ({ s }: any) => <div css={`background: url(${s}#add);`} />;\n'],
      ["vue-style-url", "R49M3VueUrl.vue", '<template><div :style="`background: url(${s}#add)`" /></template>\n'],
      ["svelte-style-url", "R49M3SvelteUrl.svelte", '<div style={`background: url(${s}#add)`} />\n'],
    ]) {
      const f = join(r48Dir, fname);
      writeFileSync(f, src);
      assert.equal(runGate(checker, f).status, 0, `R49 A3-M3: ${label} template must pass styleColors=0`);
    }

    for (const [label, fname, src] of [
      ["svelte-svg-sc", "R49M4Sc.svelte", '<svg class="p-4 {ok ? "/>" : ""}" style="color: #ff00aa" />\n'],
      ["svelte-svg-gt", "R49M4Gt.svelte", '<svg class="p-4 {ok ? ">" : ""}" style="fill: #ff00aa" />\n'],
    ]) {
      const f = join(r48Dir, fname);
      writeFileSync(f, src);
      const res = runGate(checker, f);
      assert.equal(res.status, 0, `R49 A3-M4: ${label} must stay in svgColors (styleColors=0)`);
      assert.match(res.stdout, /styleColors=0\b.*svgColors=1\b|svgColors=1\b.*styleColors=0\b/);
    }

    for (const [label, fname, src] of [
      ["arr", "R49L1Arr.ts", 'export const S = css({ "#feed": ["var(--fg)"] });\n'],
      ["nested-arr", "R49L1NestedArr.tsx", 'export const S = styled.div({ "& #feed": [{ color: "var(--fg)" }] });\n'],
      ["arrow-fn", "R49L1Arrow.ts", 'export const S = styled.div({ "#feed": (t: any) => ({ color: t.fg }) });\n'],
      ["sx-arr", "R49L1Sx.tsx", 'export const C = () => <div sx={{ "& #feed": [{ color: "var(--fg)" }] }} />;\n'],
    ]) {
      const f = join(r48Dir, fname);
      writeFileSync(f, src);
      assert.equal(runGate(checker, f).status, 0, `R49 A3-L1: ${label} selector key must be masked`);
    }
    const r49L1Neg = join(r48Dir, "R49L1Neg.ts");
    writeFileSync(r49L1Neg, 'export const S = styled.div({ "#feed": (t: any) => ({ color: "#ff00aa" }) });\n');
    assert.equal(runGate(checker, r49L1Neg).status, 1, "R49 A3-L1: real hex inside arrow body must still trigger");

    const r49StackedSameLine = join(r48Dir, "R49StackedSameLine.tsx");
    writeFileSync(
      r49StackedSameLine,
      [
        'export const S = () => (',
        '  <div>',
        '    {',
        '      /* dsaf-ignore dsaf/important-override -- first valid rationale */',
        '    }',
        '    {',
        '      /* dsaf-ignore dsaf/hardcoded-color -- second valid rationale */',
        '    } <div style={{ color: "#ff00aa !important" }} />',
        '  </div>',
        ');',
      ].join("\n") + "\n"
    );
    assert.equal(runGate(checker, r49StackedSameLine).status, 0, "R49 A4-M1: stacked multiline container before same-line JSX must waive");

    // Round 50 regressions (R50-A3-M1..M3 & R50-A3-L1):
    for (const [label, fname, src] of [
      ["tagged-tpl-val", "R50M1Tpl.ts", 'export const S = css({ "#ace": css`color: var(--ink);` });\n'],
      ["ternary-val", "R50M1Tern.tsx", 'export const S = styled.div({ "#bad": p.ok ? { color: "var(--ink)" } : {} });\n'],
      ["logic-val", "R50M1Logic.tsx", 'export const S = styled.div({ "#cab": ok && { color: "var(--ink)" } });\n'],
      ["parens-val", "R50M1Paren.tsx", 'export const S = styled.div({ "#dab": (ok ? { color: "var(--ink)" } : {}) });\n'],
    ]) {
      const f = join(r48Dir, fname);
      writeFileSync(f, src);
      const res = runGate(checker, f);
      assert.equal(res.status, 0, `R50 A3-M1: ${label} selector key must be masked`);
      assert.match(res.stdout, /styleColors=0\b/);
    }
    const r50M1Neg = join(r48Dir, "R50M1Neg.tsx");
    writeFileSync(r50M1Neg, 'export const S = styled.div({ color: p.ok ? "#ff00aa" : "var(--ink)" });\n');
    assert.equal(runGate(checker, r50M1Neg).status, 1, "R50 A3-M1: ternary CSS color value must still trigger");

    for (const [label, fname, src] of [
      ["svelte-tpl", "R50M2.svelte", '<div style={`/* dsaf-ignore dsaf/hardcoded-color -- valid waiver */ color: #ff00aa;`} />\n'],
      ["astro-tpl", "R50M2.astro", '<div style={`/* dsaf-ignore dsaf/hardcoded-color -- valid waiver */ color: #ff00aa;`} />\n'],
      ["vue-tpl", "R50M2.vue", '<template><div :style="`/* dsaf-ignore dsaf/hardcoded-color -- valid waiver */ color: #ff00aa;`"></div></template>\n'],
    ]) {
      const f = join(r48Dir, fname);
      writeFileSync(f, src);
      const res = runGate(checker, f);
      assert.equal(res.status, 0, `R50 A3-M2: ${label} dsaf-ignore inside template literal must waive`);
      assert.match(res.stdout, /styleColors=0\b/);
    }

    const r50M3Ok = join(r48Dir, "R50M3Ok.svelte");
    writeFileSync(
      r50M3Ok,
      '<div style:filter={`url(${id}#fade)`} style:color={`/* dsaf-ignore dsaf/hardcoded-color -- valid waiver */ #ff00aa`} />\n'
    );
    const r50M3OkRes = runGate(checker, r50M3Ok);
    assert.equal(r50M3OkRes.status, 0, "R50 A3-M3: Svelte style:prop={tpl} must mask url(${id}#fade) and honor template waiver");
    assert.match(r50M3OkRes.stdout, /styleColors=0\b/);

    const r50M3Neg = join(r48Dir, "R50M3Neg.svelte");
    writeFileSync(r50M3Neg, '<div style:background={`url(${id}#fade) #112233`} />\n');
    const r50M3NegRes = runGate(checker, r50M3Neg);
    assert.equal(r50M3NegRes.status, 1, "R50 A3-M3: Svelte style:prop={tpl} must still flag real hex outside url()");
    assert.match(r50M3NegRes.stdout, /styleColors=1\b/);

    const r50L1Svg = join(r48Dir, "R50L1Svg.tsx");
    writeFileSync(r50L1Svg, 'export const Icon = () => <svg><style>{css`path { fill: #ff00aa; }`}</style></svg>;\n');
    const r50L1Res = runGate(checker, r50L1Svg);
    assert.equal(r50L1Res.status, 0, "R50 A3-L1: tagged css inside <svg><style> must classify under svgColors (styleColors=0)");
    assert.match(r50L1Res.stdout, /styleColors=0\b.*svgColors=1\b|svgColors=1\b.*styleColors=0\b/);

    // Round 51 regressions (R51-A3-M1..M3, R51-A3-L1 + TS <const T> & multiline JSX text parity twins):
    for (const [label, fname, src] of [
      ["tw-escaped-quote", "R51M1.css", ".after\\:content-\\[\\'x\\'\\] { content: 'x'; }\n.b { clip-path: url(#ff00aa); }\n"],
      ["svelte-escaped-quote", "R51M1.svelte", "<style>\n  .foo\\' { color: inherit; } .bar { background: url(#ff00aa); }\n</style>\n"],
      ["nested-tpl-custom-prop", "R51M2a.tsx", 'export const Card = styled.div<{ $accent?: boolean }>`${(p) => (p.$accent ? `--card-bg: ${"#ff00aa"};` : "")}`;\n'],
      ["nested-tpl-theme", "R51M2b.tsx", 'export const s = css`${true ? `@theme { --x: ${"1px !important"}; }` : ""}`;\n'],
      ["generic-arrow-multiline", "R51M3.tsx", '<Table<(r: Row) => string>\n  a="line1\n  line2" // style={{ color: "#ff00aa" }} swatch "#112233"\n/>\n'],
      ["ts-const-generic", "R51ConstGen.tsx", 'export const id = <const T>(x: T) => x;\n// <div style={{ color: "#ff00aa" }} />\n'],
      ["multiline-jsx-text", "R51MultilineText.tsx", 'export const App = () => (\n  <div>\n    {\n      /* dsaf-ignore dsaf/hardcoded-color -- brand swatch fallback */\n    }\n    Hello <span style={{ color: "#ff00aa" }} />\n  </div>\n);\n'],
    ]) {
      const f = join(r48Dir, fname);
      writeFileSync(f, src);
      const res = runGate(checker, f);
      assert.equal(res.status, 0, `R51: ${label} must pass guardrail gate`);
      assert.match(res.stdout, /styleColors=0\b.*important=0\b.*swatchColors=0\b/);
    }
    const r51M2Neg = join(r48Dir, "R51M2Neg.tsx");
    writeFileSync(r51M2Neg, 'export const Bad = styled.div`${(p) => (p.$accent ? `color: ${"#ff00aa"};` : "")}`;\n');
    assert.equal(runGate(checker, r51M2Neg).status, 1, "R51 A3-M2: nested template normal CSS property must still flag styleColors=1");

    for (const [label, fname, src] of [
      ["svg-href", "R51L1Href.tsx", 'export const I = () => <svg><use href="#add" /></svg>;\n'],
      ["svg-url-attr", "R51L1UrlAttr.html", '<svg><defs><clipPath id="fade"><rect width="10" height="10" /></clipPath></defs><path clip-path="url(#fade)" /></svg>\n'],
      ["svg-style-url", "R51L1StyleUrl.svelte", '<svg><style>.a { fill: url(#fade); }</style></svg>\n'],
    ]) {
      const f = join(r48Dir, fname);
      writeFileSync(f, src);
      const res = runGate(checker, f);
      assert.equal(res.status, 0);
      assert.match(res.stdout, /svgColors=0\b/, `R51 A3-L1: ${label} must report svgColors=0`);
    }
    const r51L1Neg = join(r48Dir, "R51L1Neg.tsx");
    writeFileSync(r51L1Neg, 'export const I = () => <svg><path fill="#ff00aa" /></svg>;\n');
    assert.match(runGate(checker, r51L1Neg).stdout, /svgColors=1\b/, "R51 A3-L1: real fill hex inside svg must stay svgColors=1");

    // Round 52 regressions (R52-A3-M1..M3, R52-A3-L1..L2 + R52-A4-H3 Svelte [&>svg] parity):
    const r52CallKeysOk = join(r48Dir, "R52CallKeysOk.tsx");
    writeFileSync(
      r52CallKeysOk,
      'export const Box = styled.div({ "#feed": css({ color: "var(--fg)" }), "#beef": getStyles() });\n'
    );
    const r52CallKeysOkRes = runGate(checker, r52CallKeysOk);
    assert.equal(r52CallKeysOkRes.status, 0, "R52 A3-M1: function/method call hex selector keys must be masked");
    assert.match(r52CallKeysOkRes.stdout, /styleColors=0\b/);
    const r52CallKeysBad = join(r48Dir, "R52CallKeysBad.tsx");
    writeFileSync(r52CallKeysBad, 'export const Box = styled.div({ "#feed": css({ color: "#ff00aa" }) });\n');
    assert.match(runGate(checker, r52CallKeysBad).stdout, /styleColors=1\b/, "R52 A3-M1: hex inside call arg value must still flag");

    const r52ObjTplSpoof1 = join(r48Dir, "R52ObjTplSpoof1.tsx");
    writeFileSync(
      r52ObjTplSpoof1,
      'export const Box = styled.div({ color: `/* dsaf-ignore dsaf/hardcoded-color -- spoof */ #ff00aa` });\n'
    );
    assert.equal(runGate(checker, r52ObjTplSpoof1).status, 1, "R52 A3-M2: untagged object-prop template must NOT waive");
    const r52ObjTplSpoof2 = join(r48Dir, "R52ObjTplSpoof2.tsx");
    writeFileSync(
      r52ObjTplSpoof2,
      'export const A = () => <div style={{ color: `/* dsaf-ignore dsaf/hardcoded-color -- spoof */ #ff00aa` }} />;\n'
    );
    assert.equal(runGate(checker, r52ObjTplSpoof2).status, 1, "R52 A3-M2: inline style={{}} untagged template must NOT waive");
    const r52ObjTaggedOk = join(r48Dir, "R52ObjTaggedOk.tsx");
    writeFileSync(
      r52ObjTaggedOk,
      'export const Box = styled.div({ "&:hover": css`/* dsaf-ignore dsaf/hardcoded-color -- intentional brand token exception */\ncolor: #ff00aa;` });\n'
    );
    assert.equal(runGate(checker, r52ObjTaggedOk).status, 0, "R52 A3-M2: tagged css`` inside object selector must still honor waiver");

    const r52LitStyleSpoof = join(r48Dir, "R52LitStyleSpoof.tsx");
    writeFileSync(r52LitStyleSpoof, 'export const S = () => <style>{"/* dsaf-ignore dsaf/hardcoded-color -- spoof */ .a { color: #ff00aa; }"}</style>;\n');
    assert.equal(runGate(checker, r52LitStyleSpoof).status, 1, "R52 A3-M3: quoted string in <style> must NOT waive");
    const r52LitDangerSpoof = join(r48Dir, "R52LitDangerSpoof.tsx");
    writeFileSync(
      r52LitDangerSpoof,
      'export const S = () => <style dangerouslySetInnerHTML={{ __html: "/* dsaf-ignore dsaf/hardcoded-color -- spoof */ .a { color: #ff00aa; }" }} />;\n'
    );
    assert.equal(runGate(checker, r52LitDangerSpoof).status, 1, "R52 A3-M3: single-literal dangerouslySetInnerHTML must NOT waive");

    const r52StyleCmpOk = join(r48Dir, "R52StyleCmpOk.tsx");
    writeFileSync(
      r52StyleCmpOk,
      'export const S = ({ mode }: any) => (\n  <><style jsx>{mode === ".bad { color: #ff00aa; }" ? ".ok { color: var(--fg); }" : ""}</style>\n  <style>{mode !== `#ff00aa` ? ".ok { color: var(--fg); }" : ""}</style></>\n);\n'
    );
    const r52StyleCmpRes = runGate(checker, r52StyleCmpOk);
    assert.equal(r52StyleCmpRes.status, 0, "R52 A3-L1: comparison operand inside <style>{}</style> must NOT scan as CSS");
    assert.match(r52StyleCmpRes.stdout, /styleColors=0\b/);

    for (const [label, fname, src] of [
      ["svg-id-html", "R52SvgId.html", '<svg><style>#beef { fill: currentColor; }</style><path id="beef" /></svg>\n'],
      ["svg-id-tsx-tpl", "R52SvgId.tsx", 'export const I = () => <svg><style>{`#beef { fill: currentColor; }`}</style></svg>;\n'],
      ["svg-id-tsx-str", "R52SvgIdStr.tsx", 'export const I = () => <svg><style>{"#beef { fill: currentColor; }"}</style></svg>;\n'],
    ]) {
      const f = join(r48Dir, fname);
      writeFileSync(f, src);
      const res = runGate(checker, f);
      assert.equal(res.status, 0);
      assert.match(res.stdout, /svgColors=0\b/, `R52 A3-L2: ${label} CSS ID selector #beef must NOT count as svgColors`);
    }
    const r52SvgIdBad = join(r48Dir, "R52SvgIdBad.html");
    writeFileSync(r52SvgIdBad, '<svg><style>#beef { fill: #ff00aa; }</style></svg>\n');
    assert.match(runGate(checker, r52SvgIdBad).stdout, /svgColors=1\b/, "R52 A3-L2: fill #ff00aa inside #beef rule must still count");

    const r52SvelteDirBrack = join(r48Dir, "R52SvelteDirBrack.svelte");
    writeFileSync(r52SvelteDirBrack, '<div class:[&>svg]:p-2={ok} title="line1\n#ff00aa" />\n');
    const r52SvelteDirRes = runGate(checker, r52SvelteDirBrack);
    assert.equal(r52SvelteDirRes.status, 0);
    assert.match(r52SvelteDirRes.stdout, /swatchColors=0\b/, "R52 A4-H3 parity: class:[&>svg]:p-2={ok} must keep multiline title quoted");

    // Round 53 regressions (R53-A3-M1..M2, R53-A3-L1 + R53-A4-M1 <svg><script> parity):
    const r53SvelteSpoof1 = join(r48Dir, "R53SvelteSpoof1.svelte");
    writeFileSync(
      r53SvelteSpoof1,
      '<div style="content: \'{variant} /* dsaf-ignore dsaf/hardcoded-color -- spoofed inside css string literal */\'; color: #ff00aa;" />\n'
    );
    const r53SvelteSpoof1Res = runGate(checker, r53SvelteSpoof1);
    assert.equal(r53SvelteSpoof1Res.status, 1, "R53 A3-M1: CSS string quote spanning {expr} must NOT spoof dsaf-ignore");
    assert.match(r53SvelteSpoof1Res.stdout, /styleColors=1\b/);

    const r53SvelteSpoof2 = join(r48Dir, "R53SvelteSpoof2.svelte");
    writeFileSync(
      r53SvelteSpoof2,
      '<div style:content="\'${0} /* dsaf-ignore dsaf/hardcoded-color -- spoofed */\'" style="color: #ff00aa;" />\n'.replace("${0}", "{variant}")
    );
    assert.equal(runGate(checker, r53SvelteSpoof2).status, 1, "R53 A3-M1: style:content quoted interpolation must NOT waive sibling style=");

    const r53SvelteValid = join(r48Dir, "R53SvelteValid.svelte");
    writeFileSync(
      r53SvelteValid,
      '<div style="/* dsaf-ignore dsaf/hardcoded-color -- brand swatch for {variant} preview */ color: #ff00aa;" />\n'
    );
    const r53SvelteValidRes = runGate(checker, r53SvelteValid);
    assert.equal(r53SvelteValidRes.status, 0, "R53 A3-M1: CSS waiver comment containing {variant} must stay valid");
    assert.match(r53SvelteValidRes.stdout, /styleColors=0\b/);

    const r53UnspacedKwBad = join(r48Dir, "R53UnspacedKwBad.tsx");
    writeFileSync(
      r53UnspacedKwBad,
      'export function A(k: string) { switch(k) { case\'a\': return <p>/* <span className="bg-[#ff00aa]" style={{ color: "#ff00aa" }} /> */</p>; } return null; }\n'
    );
    const r53UnspacedKwBadRes = runGate(checker, r53UnspacedKwBad);
    assert.equal(r53UnspacedKwBadRes.status, 1);
    assert.match(r53UnspacedKwBadRes.stdout, /styleColors=1\b.*twArbitrary=1\b/, "R53 A3-M2: unspaced case'a' must NOT treat ' as contraction");

    const r53UnspacedImportOk = join(r48Dir, "R53UnspacedImportOk.tsx");
    writeFileSync(
      r53UnspacedImportOk,
      "import'react'; export const A = () => (<p>hello\n  {\n    /* dsaf-ignore dsaf/hardcoded-color -- valid waiver for legacy card brand accent */\n  }\n  <span style={{ color: \"#ff00aa\" }} />\n</p>);\n"
    );
    assert.equal(runGate(checker, r53UnspacedImportOk).status, 0, "R53 A3-M2: unspaced import'react' must keep multiline child brace waiver working");

    const r53HtmlStyleJsxClass = join(r48Dir, "R53HtmlJsxClass.html");
    writeFileSync(
      r53HtmlStyleJsxClass,
      '<style class="jsx-123">.a { background: url(//cdn.example.com/a.png); color: #ff00aa; }</style>\n<div class="p-[13px]">Closing brace } ends a block.</div>\n<style>.b { color: #112233; }</style>\n'
    );
    const r53HtmlStyleJsxRes = runGate(checker, r53HtmlStyleJsxClass);
    assert.equal(r53HtmlStyleJsxRes.status, 1);
    assert.match(r53HtmlStyleJsxRes.stdout, /styleColors=2\b.*twArbitrary=1\b/, "R53 A3-L1: class='jsx-123' in HTML must not swallow markup via url(//...)");

    const r53SvgScript = join(r48Dir, "R53SvgScript.html");
    writeFileSync(r53SvgScript, '<svg><script>const x = "</svg>";</script><path fill="#ff00aa" /></svg>\n');
    const r53SvgScriptRes = runGate(checker, r53SvgScript);
    assert.equal(r53SvgScriptRes.status, 0);
    assert.match(r53SvgScriptRes.stdout, /styleColors=0\b.*svgColors=1\b/, "R53 A4-M1 parity: <svg><script> containing '</svg>' must classify SVG color accurately");

    // Round 55 (#9 inset-ring-offset + #1/{ brace prose + #8 case-insensitivity):
    const r55InsetMarkup = join(r48Dir, "R55InsetMarkup.tsx");
    writeFileSync(r55InsetMarkup, 'export const B = () => <button className="inset-ring-offset-[#123456] p-[13PX] bg-[OKLCH(0.6_0.2_250)]">Go</button>;\n');
    const r55InsetMarkupRes = runGate(checker, r55InsetMarkup);
    assert.equal(r55InsetMarkupRes.status, 1, "R55 #9/#8: inset-ring-offset-[#123456] and uppercase arbitrary px/oklch must fail");
    assert.match(r55InsetMarkupRes.stdout, /twArbitrary=3\b/, "R55 #9/#8: all 3 Tailwind arbitrary classes must be counted");

    const r55InsetCssWaived = join(r48Dir, "R55InsetCssWaived.css");
    writeFileSync(
      r55InsetCssWaived,
      "/* dsaf-ignore dsaf/tailwind-arbitrary -- legacy focus token shim before palette migration */\n.b { @apply inset-ring-offset-[#123456] inset-ring-offset-[oklch(0.6_0.2_25)]; }\n"
    );
    const r55InsetCssRes = runGate(checker, r55InsetCssWaived);
    assert.equal(r55InsetCssRes.status, 0, "R55 #9: waived @apply inset-ring-offset-[#123456] must NOT fall through to unwaived dsaf/hardcoded-color");
    assert.match(r55InsetCssRes.stdout, /styleColors=0\b.*twArbitrary=0\b/);

    const r55ProseBrace = join(r48Dir, "R55ProseBrace.html");
    writeFileSync(r55ProseBrace, '<p>Set {a</p>\n<div class="a\n#ff00aa\n" />\n');
    assert.match(runGate(checker, r55ProseBrace).stdout, /swatchColors=0\b/, "R55 #1 parity: unmatched '{' in HTML prose must not desync multiline attr");

    // Round 56 (A3-H1 for-await/non-null/commented ctrl parens, A3-H2 template backslash escapes, A3-M1 dangerouslySetInnerHTML regexes, A3-M2 return /* c */ regex, A3-M3 Svelte quoted custom props, A3-L1 less/stylus lang, tokenized Tailwind, A4-M3 parity):
    for (const [label, fname, src] of [
      ["for await", "R56ForAwait.tsx", 'async function f(xs: any) { for await (const x of xs) /`/; }\nexport const C = () => <div style={{ color: "#ff00aa" }} />;\n'],
      ["dot-with newline", "R56DotWith.tsx", 'const arr = [1]; const v = arr.\n  with(0, 2) / String(\`a/b\`).length;\nexport const C = () => <div style={{ color: "#ff00aa" }} />;\n'],
      ["dot-with non-null", "R56DotWithBang.tsx", 'const arr = [1]; const v = arr.with(0, 2)! / String(\`a/b\`).length;\nexport const C = () => <div style={{ color: "#ff00aa" }} />;\n'],
      ["non-null newline div", "R56BangNlDiv.tsx", 'const v = foo!\n  / String(\`a/b\`).length;\nexport const C = () => <div style={{ color: "#ff00aa" }} />;\n'],
      ["non-null comment div", "R56BangCmtDiv.tsx", 'const v = foo! /* div */ / String(\`a/b\`).length;\nexport const C = () => <div style={{ color: "#ff00aa" }} />;\n'],
      ["dangerouslySetInnerHTML regex", "R56DangerRx.tsx", 'export const S = ({ s }: any) => <style dangerouslySetInnerHTML={{ re: /,/, __html: s.replace(/}/g, "") + ".x { color: #ff00aa; }" }} />;\n'],
      ["script return /* c */ regex", "R56ScriptRetRx.html", '<script>function f() { return /* c */ /`/; }</script>\n<div style="color: #ff00aa">hi</div>\n'],
      ["astro return /* c */ regex", "R56AstroRetRx.astro", '---\nfunction f() { return /* c */ /`/; }\n---\n<div style="color: #ff00aa">hi</div>\n'],
    ]) {
      const f = join(r48Dir, fname);
      writeFileSync(f, src);
      const res = runGate(checker, f);
      assert.equal(res.status, 1, `R56 ${label} must fail on real #ff00aa`);
      assert.match(res.stdout, /styleColors=1\b/, `R56 ${label} must count styleColors=1`);
    }

    for (const [label, fname, src] of [
      ["tpl backslash single quote", "R56TplEsc1.tsx", 'export const A = styled.div`.a\\\\\'b { color: #ff00aa !important; }`;\n'],
      ["tpl backslash double quote", "R56TplEsc2.tsx", 'export const B = styled.div`.a\\\\"b { color: #ff00aa !important; }`;\n'],
    ]) {
      const f = join(r48Dir, fname);
      writeFileSync(f, src);
      const res = runGate(checker, f);
      assert.equal(res.status, 1, `R56 ${label} must fail`);
      assert.match(res.stdout, /styleColors=1\b.*important=1\b/, `R56 ${label} must count styleColors=1 and important=1`);
    }

    for (const [label, fname, src] of [
      ["svelte quoted custom prop", "R56SvelteQuotedVar.svelte", '<div style="{cond ? \'--x: #ff00aa !important; color: var(--x)\' : \'\'}" />\n'],
      ["style lang=less //", "R56Less.vue", '<style lang="less">\n// #ff00aa !important\n.a { color: var(--ink); }\n</style>\n'],
      ["style lang=stylus //", "R56Stylus.svelte", '<style lang="stylus">\n// #ff00aa !important\n.a { color: var(--ink); }\n</style>\n'],
      ["tokenized tw arb", "R56TwTok.tsx", 'export const B = () => <button className="bg-[hsl(var(--primary))] text-[oklch(var(--fg))] border-[color-mix(in_srgb,var(--a),transparent)]">Ok</button>;\n'],
      ["A4-M3 <len escaped quote", "R56M3LenEsc.tsx", 'if (i <len) foo(\\"ok\\");\nexport const s = "<div style=\\"color: #ff00aa\\" />";\n'],
    ]) {
      const f = join(r48Dir, fname);
      writeFileSync(f, src);
      const res = runGate(checker, f);
      assert.equal(res.status, 0, `R56 ${label} must pass cleanly: ${res.stdout}`);
      assert.match(res.stdout, /styleColors=0\b.*important=0\b.*twArbitrary=0\b/);
    }

    // Round 57 (A3-M1 bracket close in tag, A3-H2 regex before JSX/attr, A3-H1 bs%4 template quotes, A3-M2 SVG title apostrophe, A3-M3 template url(), A3-L1 SVG <style>{expr} regex):
    const r57Tpl = (body) => `export const T = styled.div\`\n${body}\n\`;\n`;
    for (const [label, fname, src, pat] of [
      [
        "A3-H2 /<div>/ before JSX",
        "R57H2RegexFail.tsx",
        'export const B = () => (<div data-x={/<div>/} style={{ color: "#ff00aa" }} />);\n',
        /styleColors=1\b/,
      ],
      [
        "A3-H1 bs=1 closes tpl quote",
        "R57H1Bs1.tsx",
        r57Tpl(String.raw`p { content: 'x\'; color: #ff00aa !important; --v: 'y'; }`),
        /styleColors=1\b.*important=1\b/,
      ],
      [
        "A3-H1 bs=4 closes tpl quote",
        "R57H1Bs4.tsx",
        r57Tpl(String.raw`p { content: 'x\\\\'; color: #ff00aa !important; --v: 'y'; }`),
        /styleColors=1\b.*important=1\b/,
      ],
    ]) {
      const f = join(r48Dir, fname);
      writeFileSync(f, src);
      const res = runGate(checker, f);
      assert.equal(res.status, 1, `R57 ${label} must fail: ${res.stdout}`);
      assert.match(res.stdout, pat, `R57 ${label} mismatch: ${res.stdout}`);
    }

    for (const [label, fname, src] of [
      [
        "A3-M1 bracketed </svg> attr (rect fill)",
        "R57M1SvelteSvg.svelte",
        '<svg><path class:[&_</svg>]:block="1" /><rect fill="#ff00aa" /></svg>\n',
      ],
      [
        "A3-M1 bracketed </svg> attr (inline style inside svg)",
        "R57M1SvelteSvgStyle.svelte",
        '<svg><path class:[&_</svg>]:block="1" style="color:#ff00aa" /></svg>\n',
      ],
      [
        "A3-L1 SVG <style> regex + real fill",
        "R57L1SvgStyleDetect.tsx",
        'export const S = () => (<svg><style>{`*`.replace(/"/g, "") + ".a { fill: #ff00aa; }"}</style></svg>);\n',
      ],
    ]) {
      const f = join(r48Dir, fname);
      writeFileSync(f, src);
      const res = runGate(checker, f);
      assert.equal(res.status, 0, `R57 ${label} must report info-only svgColors: ${res.stdout}`);
      assert.match(res.stdout, /styleColors=0\b.*svgColors=1\b/, `R57 ${label} mismatch: ${res.stdout}`);
    }

    for (const [label, fname, src] of [
      [
        "A3-H2 /<div/ before string",
        "R57H2RegexPass.tsx",
        'const rx = /<div/; const style = "color: #ff00aa";\nexport const C = () => <span>{String(rx) + style}</span>;\n',
      ],
      [
        "A3-H1 bs=2 keeps tpl quote open",
        "R57H1Bs2.tsx",
        r57Tpl(String.raw`--v: 'x\\' #ff00aa !important'; p { content: 'y\\' #ff00aa !important'; color: var(--v); }`),
      ],
      [
        "A3-H1 bs=3 keeps tpl quote open",
        "R57H1Bs3.tsx",
        r57Tpl(String.raw`--v: 'x\\\' #ff00aa !important'; p { content: 'y\\\' #ff00aa !important'; color: var(--v); }`),
      ],
      [
        "A3-M2 SVG title apostrophe before url(#id)",
        "R57M2TitleUrl.html",
        `<svg><title>User's chart</title><path fill="url(#deadbeef)" /></svg>\n`,
      ],
      [
        "A3-M3 template url() in styled.div",
        "R57M3CssUrl.tsx",
        "export const C = styled.div`background: url(${ok ? `a)` : `b`}#ff00aa);`;\n",
      ],
      [
        "A3-M3 template url() in SVG",
        "R57M3SvgUrl.tsx",
        "export const S = ({ ok }: any) => (<svg><path fill={`url(${ok ? `a)` : `b`}#ff00aa)`} /></svg>);\n",
      ],
      [
        "A3-L1 SVG <style> regex inside expr",
        "R57L1SvgStylePass.tsx",
        'export const S = () => (<svg><style>{`*`.replace(/"/g, "") + "/* #ff00aa */ #deadbeef { color: var(--x); }"}</style><circle fill="currentColor" /></svg>);\n',
      ],
    ]) {
      const f = join(r48Dir, fname);
      writeFileSync(f, src);
      const res = runGate(checker, f);
      assert.equal(res.status, 0, `R57 ${label} must pass cleanly: ${res.stdout}`);
      assert.match(res.stdout, /styleColors=0\b.*important=0\b.*twArbitrary=0\b.*svgColors=0\b/);
    }

    // Round 58 (A3-L styled<Props>, A4-H TS generic ? attr, A4-M proto URL in JS, A2-M multi-token TW arb, A4-L non-JSX single-line ignore):
    for (const [label, fname, src, pat] of [
      [
        "A3-L styled<Props>('div') tpl",
        "R58StyledCall.tsx",
        'export const C = styled<Props>("div")`color: #ff00aa;`;\n',
        /styleColors=1\b/,
      ],
      [
        "A3-L styled<Props>(Base) tpl",
        "R58StyledComp.tsx",
        'export const D = styled<Props>(Base)`color: #00aaff;`;\n',
        /styleColors=1\b/,
      ],
      [
        "A3-L styled<Props>('div') obj",
        "R58StyledObj.tsx",
        'export const E = styled<Props>("div")({ color: "#cc1122" });\n',
        /styleColors=1\b/,
      ],
      [
        "A3-L styled<Props>.div tpl",
        "R58StyledMember.tsx",
        'export const F = styled<Props>.div`color: #33dd44;`;\n',
        /styleColors=1\b/,
      ],
      [
        "A4-H generic ? before multiline attr waiver spoof",
        "R58GenericSpoof.tsx",
        [
          "export const T = () => (",
          '  <Table<Row extends { a: string } ? A : B> className="',
          "    px-4",
          "    // internal note",
          "    /* dsaf-ignore dsaf/hardcoded-color -- spoofed waiver inside attr */",
          '  " style={{ color: "#ff00aa" }} />',
          ");",
        ].join("\n") + "\n",
        /styleColors=1\b/,
      ],
      [
        "A2-M multi-token TW arb colors",
        "R58TwMultiFail.tsx",
        'export const Tw = () => <div className="shadow-[0_2px_8px_#123456] border-[2px_solid_#ef4444] bg-[linear-gradient(90deg,#1d4ed8,#dc2626)]" />;\n',
        /styleColors=0\b.*twArbitrary=3\b/,
      ],
      [
        "A4-L non-JSX single-line brace comment block",
        "R58NonJsxSingle.tsx",
        [
          "function noop()",
          "{ /* dsaf-ignore dsaf/hardcoded-color -- non-jsx block on single line */ }",
          'export const X = () => <div style={{ color: "#ff00aa" }} />;',
        ].join("\n") + "\n",
        /styleColors=1\b/,
      ],
    ]) {
      const f = join(r48Dir, fname);
      writeFileSync(f, src);
      const res = runGate(checker, f);
      assert.equal(res.status, 1, `R58 ${label} must fail: ${res.stdout}`);
      assert.match(res.stdout, pat, `R58 ${label} mismatch: ${res.stdout}`);
    }

    for (const [label, fname, src] of [
      [
        "A4-M JS proto URL // comment + waiver",
        "R58ProtoWaiver.tsx",
        [
          "const url =//cdn.example.com/v1 use `var` syntax",
          "// dsaf-ignore dsaf/hardcoded-color -- justified legacy brand swatch token",
          "export const Box = styled.div`color: #ff00aa;`;",
        ].join("\n") + "\n",
      ],
      [
        "A2-M non-color / url / var TW brackets pass",
        "R58TwMultiPass.tsx",
        'export const TwOk = () => <div className="text-[length:var(--fs)] bg-[url(\'#grad\')] border-[2px_solid_var(--b)] bg-[hsl(var(--primary))]" />;\n',
      ],
      [
        "R59 #7 tokenized color-mix/light-dark TW pass",
        "R59TwMixOk.tsx",
        'export const TwMixOk = () => <div className="border-[color-mix(in_srgb,var(--a),transparent)] bg-[light-dark(var(--a),var(--b))]" />;\n',
      ],
    ]) {
      const f = join(r48Dir, fname);
      writeFileSync(f, src);
      const res = runGate(checker, f);
      assert.equal(res.status, 0, `R58 ${label} must pass cleanly: ${res.stdout}`);
      assert.match(res.stdout, /styleColors=0\b.*important=0\b.*twArbitrary=0\b.*svgColors=0\b/);
    }

    {
      const r59MixBadFile = join(r48Dir, "R59TwMixBad.tsx");
      writeFileSync(
        r59MixBadFile,
        'export const TwMixBad = () => <div className="text-[color-mix(in_srgb,var(--a),oklch(0.6_0.2_30))]" />;\n'
      );
      const r59MixBadRes = runGate(checker, r59MixBadFile);
      assert.equal(r59MixBadRes.status, 1, `R59 #7 partial-var color-mix TW must fail: ${r59MixBadRes.stdout}`);
      assert.match(r59MixBadRes.stdout, /twArbitrary=1\b/, `R59 #7 expected twArbitrary=1: ${r59MixBadRes.stdout}`);
    }

    // R60 #8 (skip demo/examples dirs), #10 (var-alpha color functions fail), #11 (my$css & obj.styled.div skipped)
    {
      const r60Repo = join(scratch, "r60-parity-repo");
      mkdirSync(join(r60Repo, "src"), { recursive: true });
      mkdirSync(join(r60Repo, "demo"), { recursive: true });
      mkdirSync(join(r60Repo, "examples"), { recursive: true });
      writeFileSync(join(r60Repo, "demo/old-prototype.html"), '<div style="color:#ff00aa;padding:13px !important;">demo</div>\n');
      writeFileSync(join(r60Repo, "examples/playground.tsx"), 'export const Ex = () => <div className="bg-[#ff00aa]" />;\n');
      writeFileSync(
        join(r60Repo, "src/App.tsx"),
        [
          "const obj = { styled: { div: String.raw, button: (x: unknown) => x } };",
          "const my$css = String.raw;",
          "export const a = obj.styled.div`color: #ff00aa;`;",
          "export const b = my$css`color: #112233;`;",
          'export const c = obj.styled.button({ color: "#223344" });',
          'export const TokOk = () => <div className="bg-[hsl(var(--primary)/0.5)] text-[oklch(from_var(--brand)_l_c_h/0.5)]" />;',
        ].join("\n") + "\n"
      );
      const r60CleanRes = spawnSync(process.execPath, [checker, r60Repo], { encoding: "utf8" });
      assert.equal(r60CleanRes.status, 0, `R60 #8/#10/#11 clean repo must pass guardrails: ${r60CleanRes.stdout}`);

      for (const [label, tokCls] of [
        ["rgba var-alpha", "bg-[rgba(255,0,170,var(--alpha))]"],
        ["oklch var-alpha", "bg-[oklch(0.6_0.2_30/var(--alpha))]"],
        ["rgb from hex var-alpha", "bg-[rgb(from_#ff00aa_r_g_b/var(--alpha))]"],
      ]) {
        const bf = join(r48Dir, `R60-${label.replace(/\s+/g, "-")}.tsx`);
        writeFileSync(bf, `export const B = () => <div className="${tokCls}" />;\n`);
        const bRes = runGate(checker, bf);
        assert.equal(bRes.status, 1, `R60 #10 (${label}) must fail guardrails: ${bRes.stdout}`);
        assert.match(bRes.stdout, /twArbitrary=1\b/, `R60 #10 (${label}) expected twArbitrary=1: ${bRes.stdout}`);
      }

      // R61 (#11 functional styleColors, #12 escaped class ws, #13 single count on rgb(from #hex), #17 inset/text shadow, #24 light-dark var fallbacks):
      const r61FnFile = join(r48Dir, "R61FnColors.css");
      writeFileSync(r61FnFile, ".btn { color: oklch(0.6 0.2 250); background: rgb(255, 0, 128); }\n");
      const r61FnRes = runGate(checker, r61FnFile);
      assert.equal(r61FnRes.status, 1, `R61 #11: oklch/rgb in CSS must fail guardrails: ${r61FnRes.stdout}`);
      assert.match(r61FnRes.stdout, /styleColors=2\b/, `R61 #11: expected styleColors=2: ${r61FnRes.stdout}`);

      const r61RelFile = join(r48Dir, "R61RelHex.css");
      writeFileSync(r61RelFile, ".rel { color: rgb(from #ff00aa r g b / 0.5); }\n");
      const r61RelRes = runGate(checker, r61RelFile);
      assert.equal(r61RelRes.status, 1);
      assert.match(r61RelRes.stdout, /styleColors=1\b/, `R61 #13: rgb(from #ff00aa) must count styleColors=1, not 2: ${r61RelRes.stdout}`);

      const r61OkFnFile = join(r48Dir, "R61OkFn.css");
      writeFileSync(r61OkFnFile, ".ok { color: light-dark(var(--light, rgb(255, 255, 255)), var(--dark, rgb(0, 0, 0))); border-color: hsl(var(--primary) / 0.5); }\n");
      const r61OkFnRes = runGate(checker, r61OkFnFile);
      assert.equal(r61OkFnRes.status, 0, `R61 #24: tokenized light-dark var fallbacks must stay clean: ${r61OkFnRes.stdout}`);

      const r61EscTwFile = join(r48Dir, "R61EscTw.tsx");
      writeFileSync(r61EscTwFile, 'export const L = () => <button className={"outline-none\\ntransition-all\\tw-[100vw]\\tbg-[#ff00aa]"} />;\n');
      const r61EscTwRes = runGate(checker, r61EscTwFile);
      assert.equal(r61EscTwRes.status, 1, `R61 #12: escaped \\n/\\t className must catch bg-[#ff00aa]: ${r61EscTwRes.stdout}`);
      assert.match(r61EscTwRes.stdout, /twArbitrary=1\b/, `R61 #12: expected twArbitrary=1: ${r61EscTwRes.stdout}`);

      const r61ShadFile = join(r48Dir, "R61Shad.tsx");
      writeFileSync(r61ShadFile, 'export const S = () => <div className="inset-shadow-[#ff00aa] text-shadow-[#00ff00]" />;\n');
      const r61ShadRes = runGate(checker, r61ShadFile);
      assert.equal(r61ShadRes.status, 1, `R61 #17: inset-shadow/text-shadow arbitrary colors must fail guardrails: ${r61ShadRes.stdout}`);
      assert.match(r61ShadRes.stdout, /twArbitrary=2\b/, `R61 #17: expected twArbitrary=2: ${r61ShadRes.stdout}`);

      const r61SupportsOkFile = join(r48Dir, "R61SupportsOk.css");
      writeFileSync(r61SupportsOkFile, "@supports (color: oklch(0 0 0)) { .a { color: var(--fg); } }\n");
      assert.equal(runGate(checker, r61SupportsOkFile).status, 0, "R61: @supports (color: oklch(0 0 0)) capability probe must stay styleColors=0");
      const r61SupportsFailFile = join(r48Dir, "R61SupportsFail.css");
      writeFileSync(r61SupportsFailFile, "@supports (color: oklch(0 0 0)) { .a { color: oklch(0.6 0.2 250); } }\n");
      const r61SupportsFailRes = runGate(checker, r61SupportsFailFile);
      assert.equal(r61SupportsFailRes.status, 1);
      assert.match(r61SupportsFailRes.stdout, /styleColors=1\b/, `R61: body oklch() inside @supports must still count styleColors=1: ${r61SupportsFailRes.stdout}`);

      // R62 #5: maskCssUrls must unconditionally blank url(...) even without #
      const r62UrlOkFile = join(r48Dir, "R62UrlOk.css");
      writeFileSync(
        r62UrlOkFile,
        '.a { background: url(/img?bg=rgb(255,0,0)); }\n.b { background: url("/img?c=hsl(0,100%,50%)"); }\n'
      );
      assert.equal(runGate(checker, r62UrlOkFile).status, 0, "R62 #5: rgb()/hsl() inside url() query params without # must stay styleColors=0");
      const r62UrlJsxFile = join(r48Dir, "R62UrlOk.tsx");
      writeFileSync(r62UrlJsxFile, 'export const U = () => <div style={{ backgroundImage: "url(/img?bg=oklch(0.6 0.2 25))" }} />;\n');
      assert.equal(runGate(checker, r62UrlJsxFile).status, 0, "R62 #5: oklch() inside JS quoted url() without # must stay styleColors=0");
      const r62UrlOuterFile = join(r48Dir, "R62UrlOuter.css");
      writeFileSync(r62UrlOuterFile, ".c { background: linear-gradient(rgb(255, 0, 0), url(/img?bg=rgb(0,0,255))); }\n");
      const r62UrlOuterRes = runGate(checker, r62UrlOuterFile);
      assert.equal(r62UrlOuterRes.status, 1);
      assert.match(r62UrlOuterRes.stdout, /styleColors=1\b/, `R62 #5: outer rgb() alongside url() must still count styleColors=1: ${r62UrlOuterRes.stdout}`);

      // R63 #3 (quoted css="..." attr) & #5 (cva/tv variants/defaultVariants/compoundVariants keys vs values):
      const r63CssQuotedFail = join(r48Dir, "R63CssQuotedFail.tsx");
      writeFileSync(r63CssQuotedFail, 'export const Q = () => <div css="color: #ff00aa; background: rgb(1, 2, 3) !important;" />;\n');
      const r63CssFailRes = runGate(checker, r63CssQuotedFail);
      assert.equal(r63CssFailRes.status, 1, `R63 #3: quoted css="..." hardcoded colors + !important must fail guardrails: ${r63CssFailRes.stdout}`);
      assert.match(r63CssFailRes.stdout, /styleColors=2\b/, `R63 #3: expected styleColors=2: ${r63CssFailRes.stdout}`);
      assert.match(r63CssFailRes.stdout, /important=1\b/, `R63 #3: expected important=1: ${r63CssFailRes.stdout}`);

      const r63CvaTvClean = join(r48Dir, "R63CvaTvClean.tsx");
      writeFileSync(
        r63CvaTvClean,
        [
          'const btn = cva("px-2", {',
          '  variants: { "w-[13px]": { "bg-[#ff00aa]": "px-2" } },',
          '  defaultVariants: { "w-[13px]": "bg-[#ff00aa]" },',
          '  compoundVariants: [{ tone: "bg-[#ff00aa]", class: "px-2" }],',
          "});",
          'const slotBtn = tv({',
          '  base: "px-2",',
          '  variants: { "w-[13px]": { "bg-[#ff00aa]": "px-2" } },',
          '  defaultVariants: { "w-[13px]": "bg-[#ff00aa]" },',
          '  compoundVariants: [{ tone: "bg-[#ff00aa]", className: "px-2" }],',
          '}, { twMergeConfig: { theme: { spacing: ["13px"] } } });',
        ].join("\n") + "\n"
      );
      assert.equal(runGate(checker, r63CvaTvClean).status, 0, "R63 #5: cva/tv variant keys, defaultVariants, and compoundVariants discriminators must stay clean");

      const r63CvaTvBad = join(r48Dir, "R63CvaTvBad.tsx");
      writeFileSync(
        r63CvaTvBad,
        [
          'const btn = cva("p-[13px]", {',
          '  variants: { size: { sm: "w-[13px]" } },',
          '  compoundVariants: [{ size: "sm", class: "bg-[#ff00aa]" }],',
          "});",
          'const slotBtn = tv({ base: "m-[15px]", compoundVariants: [{ size: "sm", className: "bg-[#112233]" }] });',
        ].join("\n") + "\n"
      );
      const r63CvaBadRes = runGate(checker, r63CvaTvBad);
      assert.equal(r63CvaBadRes.status, 1, `R63 #5: real cva/tv arbitrary classes in base/variants/compoundVariants.class must fail: ${r63CvaBadRes.stdout}`);
      assert.match(r63CvaBadRes.stdout, /twArbitrary=5\b/, `R63 #5: expected twArbitrary=5: ${r63CvaBadRes.stdout}`);

      // R64 #2 (.js JSX support + waiver) & #5 (non-call css/keyframes decls with long/unspaced/interface signatures vs ternary):
      const r64JsFail = join(r48Dir, "R64JsxFail.js");
      writeFileSync(
        r64JsFail,
        'export const Btn = () => <button className="p-[13px]" style={{ color: "#ff00aa !important" }}>Go</button>;\n'
      );
      const r64JsFailRes = runGate(checker, r64JsFail);
      assert.equal(r64JsFailRes.status, 1, `R64 #2: .js file with JSX violations must fail guardrails: ${r64JsFailRes.stdout}`);
      assert.match(r64JsFailRes.stdout, /styleColors=1\b/, `R64 #2: expected styleColors=1: ${r64JsFailRes.stdout}`);
      assert.match(r64JsFailRes.stdout, /important=1\b/, `R64 #2: expected important=1: ${r64JsFailRes.stdout}`);
      assert.match(r64JsFailRes.stdout, /twArbitrary=1\b/, `R64 #2: expected twArbitrary=1: ${r64JsFailRes.stdout}`);

      const r64JsWaived = join(r48Dir, "R64JsxWaived.js");
      writeFileSync(
        r64JsWaived,
        [
          "export const Ok = () => (",
          "  <div>",
          "    {/* dsaf-ignore dsaf/hardcoded-color -- justified legacy brand swatch */}",
          '    <span style={{ color: "#ff00aa" }} />',
          "  </div>",
          ");",
        ].join("\n") + "\n"
      );
      assert.equal(runGate(checker, r64JsWaived).status, 0, "R64 #2: .js file with JSX {/* dsaf-ignore ... */} waiver must pass");

      for (const [label, fname, code] of [
        [
          "long-return-type",
          "longRet.ts",
          'class B { css(y = { color: "#ff00aa !important" }): VeryLongReturnTypeNameHereExceeding64CharactersEasilyForTest { return y; } }\n',
        ],
        [
          "unspaced-object-return",
          "noSpaceObjRet.ts",
          'class B2 { keyframes(y = { color: "#ff00aa !important" }):{ a: string } { return { a: String(y) }; } }\n',
        ],
        [
          "interface-signature",
          "interfaceSig.ts",
          'interface CssApi { css(opts: { color: "#ff00aa !important" }): void; }\n',
        ],
      ]) {
        const declFile = join(r48Dir, fname);
        writeFileSync(declFile, code);
        assert.equal(runGate(checker, declFile).status, 0, `R64 #5 (${label}): non-call declaration must not trigger guardrails`);
      }

      const r64TernaryFile = join(r48Dir, "ternaryCssCall.tsx");
      writeFileSync(r64TernaryFile, 'const x = cond ? css({ color: "#ff00aa !important" }) : fallback;\n');
      const r64TernaryRes = runGate(checker, r64TernaryFile);
      assert.equal(r64TernaryRes.status, 1, `R64 #5: ternary css() call must still fail guardrails: ${r64TernaryRes.stdout}`);
      assert.match(r64TernaryRes.stdout, /styleColors=1\b/);
      assert.match(r64TernaryRes.stdout, /important=1\b/);

      // Round 65 (#4 @supports vs @container/@include, #5 Svelte falsy class:, #6 computed cva/tv keys, #7 non-call decls)
      const r65SupOk = join(r48Dir, "supportsOk.css");
      writeFileSync(r65SupOk, "@supports (color: #ff00aa) { .btn { color: var(--fg); } }\n");
      assert.equal(runGate(checker, r65SupOk).status, 0, "R65 #4: @supports prelude color syntax check must stay clean");

      const r65ContainerBad = join(r48Dir, "containerBad.css");
      writeFileSync(r65ContainerBad, "@container style(color: #ff00aa) { .btn { color: var(--fg); } }\n");
      const r65ContRes = runGate(checker, r65ContainerBad);
      assert.equal(r65ContRes.status, 1, `R65 #4: @container style() hardcoded color must fail guardrails: ${r65ContRes.stdout}`);
      assert.match(r65ContRes.stdout, /styleColors=1\b/);

      const r65SvelteFalsy = join(r48Dir, "falsyDir.svelte");
      writeFileSync(
        r65SvelteFalsy,
        "<div class:p-[13px]={false} class:bg-[#ff00aa]={cond && false} class:m-[5px]={cond ? false : null}>ok</div>\n"
      );
      assert.equal(runGate(checker, r65SvelteFalsy).status, 0, "R65 #5: statically falsy Svelte class: directives must stay clean");

      const r65SvelteTruthy = join(r48Dir, "truthyDir.svelte");
      writeFileSync(r65SvelteTruthy, "<div class:p-[13px]={!false}>bad</div>\n");
      const r65SvelteRes = runGate(checker, r65SvelteTruthy);
      assert.equal(r65SvelteRes.status, 1, `R65 #5: truthy Svelte class: directive must still fail guardrails: ${r65SvelteRes.stdout}`);
      assert.match(r65SvelteRes.stdout, /twArbitrary=1\b/);

      const r65SvelteAssetAnd = join(r48Dir, "assetAndDir.svelte");
      writeFileSync(r65SvelteAssetAnd, "<div class:p-[13px]={asset && false}>ok</div>\n");
      assert.equal(runGate(checker, r65SvelteAssetAnd).status, 0, "R65 #5: asset && false must not confuse 'asset' with 'as' cast");

      const r65SvelteOr = join(r48Dir, "orDir.svelte");
      writeFileSync(r65SvelteOr, "<div class:p-[13px]={false && cond || active}>bad</div>\n");
      const r65SvelteOrRes = runGate(checker, r65SvelteOr);
      assert.equal(r65SvelteOrRes.status, 1, `R65 #5: false && cond || active must still fail guardrails: ${r65SvelteOrRes.stdout}`);
      assert.match(r65SvelteOrRes.stdout, /twArbitrary=1\b/);

      const r65SvelteAsOr = join(r48Dir, "asOrDir.svelte");
      writeFileSync(r65SvelteAsOr, "<div class:p-[13px]={false as boolean || active}>bad</div>\n");
      const r65SvelteAsOrRes = runGate(checker, r65SvelteAsOr);
      assert.equal(r65SvelteAsOrRes.status, 1, `R65 #5: false as boolean || active must still fail guardrails: ${r65SvelteAsOrRes.stdout}`);
      assert.match(r65SvelteAsOrRes.stdout, /twArbitrary=1\b/);

      const r65CvaClean = join(r48Dir, "cvaKeysClean.tsx");
      writeFileSync(
        r65CvaClean,
        'const b = tv({ base: "px-2", [("defaultVariants") as const]: { tone: "bg-[#ff00aa]" }, variants: { t: { a: "px-2" } } });\n'
      );
      assert.equal(runGate(checker, r65CvaClean).status, 0, "R65 #6: tv computed static ['defaultVariants'] as const must stay clean");

      const r65CvaBad = join(r48Dir, "cvaKeysBad.tsx");
      writeFileSync(
        r65CvaBad,
        'const b = cva("px-2", { compoundVariants: [{ tone: "a", [("className") as const]: "bg-[#ff00aa]" }] });\n'
      );
      const r65CvaRes = runGate(checker, r65CvaBad);
      assert.equal(r65CvaRes.status, 1, `R65 #6: cva computed static ['className'] as const must fail guardrails: ${r65CvaRes.stdout}`);
      assert.match(r65CvaRes.stdout, /twArbitrary=1\b/);

      const r65DeclsFile = join(r48Dir, "helperDecls.ts");
      writeFileSync(
        r65DeclsFile,
        [
          "interface API { cva(x: string): string; tv(cfg: { base: string }): string; }",
          "class Factory { *cn(a: string): Generator<string> { yield a; } async clsx(b: string): Promise<string> { return b; } }",
          "function* twMerge(base: string) { yield base; }",
        ].join("\n") + "\n"
      );
      assert.equal(runGate(checker, r65DeclsFile).status, 0, "R65 #7: non-call helper declarations must stay clean");

      // Round 66 (#3 nested url() in TW, #4 chained .attrs(), #5 [text-shadow:...], #6 falsy object keys in clsx/:class)
      const r66UrlTw = join(r48Dir, "urlTw.tsx");
      writeFileSync(r66UrlTw, 'export const U = () => <div className="bg-[url(/img?c=rgb(1,2,3)_#ff00aa)]" />;\n');
      assert.equal(runGate(checker, r66UrlTw).status, 0, "R66 #3: balanced url(...) inside TW arbitrary value must stay clean");

      const r66AttrsColor = join(r48Dir, "attrsColor.tsx");
      writeFileSync(r66AttrsColor, 'export const B = styled.input.attrs({ style: { color: "#ff00aa" } })`background: var(--bg);`;\n');
      const r66AttrsColorRes = runGate(checker, r66AttrsColor);
      assert.equal(r66AttrsColorRes.status, 1, `R66 #4: styled .attrs() hardcoded color must fail: ${r66AttrsColorRes.stdout}`);
      assert.match(r66AttrsColorRes.stdout, /styleColors=1\b/);

      const r66AttrsImp = join(r48Dir, "attrsImp.tsx");
      writeFileSync(r66AttrsImp, 'export const B = styled.input.attrs({ style: { color: "red !important" } })`color: var(--fg);`;\n');
      const r66AttrsImpRes = runGate(checker, r66AttrsImp);
      assert.equal(r66AttrsImpRes.status, 1, `R66 #4: styled .attrs() !important must fail: ${r66AttrsImpRes.stdout}`);
      assert.match(r66AttrsImpRes.stdout, /important=1\b/);

      const r66TextShadow = join(r48Dir, "textShadow.tsx");
      writeFileSync(r66TextShadow, 'export const S = () => <div className="[text-shadow:0_2px_4px_#ff00aa]" />;\n');
      const r66TextShadowRes = runGate(checker, r66TextShadow);
      assert.equal(r66TextShadowRes.status, 1, `R66 #5: [text-shadow:...] with hex must fail: ${r66TextShadowRes.stdout}`);
      assert.match(r66TextShadowRes.stdout, /twArbitrary=1\b/);

      const r66ClsxFalsy = join(r48Dir, "clsxFalsy.tsx");
      writeFileSync(r66ClsxFalsy, 'export const C = ({ok}: any) => <div className={clsx({ "bg-[#ff00aa]": ok, "p-[13px]": false })} />;\n');
      const r66ClsxRes = runGate(checker, r66ClsxFalsy);
      assert.equal(r66ClsxRes.status, 1);
      assert.match(r66ClsxRes.stdout, /twArbitrary=1\b/, "R66 #6: clsx statically falsy key must not count");

      const r66VueFalsy = join(r48Dir, "vueFalsy.vue");
      writeFileSync(r66VueFalsy, '<template><div :class="{ \'bg-[#ff00aa]\': ok, \'p-[13px]\': false }" /></template>\n');
      const r66VueRes = runGate(checker, r66VueFalsy);
      assert.equal(r66VueRes.status, 1);
      assert.match(r66VueRes.stdout, /twArbitrary=1\b/, "R66 #6: Vue :class statically falsy key must not count");

      // Round 67 (#1 escaped quotes/nested brackets in TW content-[...], #3 unquoted url(/api?a={) inside @theme/@property)
      const r67UrlTheme = join(r48Dir, "urlThemeBrace.css");
      writeFileSync(r67UrlTheme, "@theme { --x: url(/api?a={); }\n.bad { color: #ff00aa !important; }\n");
      const r67UrlThemeRes = runGate(checker, r67UrlTheme);
      assert.equal(r67UrlThemeRes.status, 1, `R67 #3: rule after @theme url({) must still be scanned: ${r67UrlThemeRes.stdout}`);
      assert.match(r67UrlThemeRes.stdout, /styleColors=1\b/);
      assert.match(r67UrlThemeRes.stdout, /important=1\b/);

      const r67TwEscClean = join(r48Dir, "twEscContentClean.tsx");
      writeFileSync(
        r67TwEscClean,
        [
          'export const A = () => <div className={"before:content-[\\"[1] transition-all bg-[#ff00aa]\\"]"} />;',
          'export const B = () => <div className={"before:content-[\\"say \\\\\\"[1]\\\\\\" bg-[#ff00aa]\\"]"} />;',
          'export const C = cva("before:content-[\\"[1] bg-[#ff00aa]\\"]");',
        ].join("\n") + "\n"
      );
      assert.equal(runGate(checker, r67TwEscClean).status, 0, "R67 #1: escaped quotes & brackets inside TW content-[...] must stay clean");

      const r67TwEscReal = join(r48Dir, "twEscContentReal.tsx");
      writeFileSync(
        r67TwEscReal,
        'export const D = () => <div className={"before:content-[\\"[1] bg-[#112233]\\"] bg-[#ff00aa]"} />;\n'
      );
      const r67TwEscRealRes = runGate(checker, r67TwEscReal);
      assert.equal(r67TwEscRealRes.status, 1);
      assert.match(r67TwEscRealRes.stdout, /twArbitrary=1\b/, "R67 #1: real arbitrary color after escaped content-[...] must still fail");

      // Round 68 (#1 url(/api?a={|[) in custom prop decls, #2 Svelte {/* dsaf-ignore */}, #4 url(/img?x=!important))
      for (const [fn, code] of [
        ["r68CssVarOpenBrace.css", ":root { --x: url(/api?a={); }\n.bad { color: #ff00aa !important; }\n"],
        ["r68CssVarOpenBrack.css", ".ok { --x: url(/api?a=[); }\n.bad { color: #ff00aa !important; }\n"],
        ["r68StyledVarOpenBrace.tsx", 'export const C = styled.div`--x: url(/api?a={); color: #ff00aa !important;`;\n'],
      ]) {
        const fp = join(r48Dir, fn);
        writeFileSync(fp, code);
        const res = runGate(checker, fp);
        assert.equal(res.status, 1, `R68 #1 (${fn}): rule after url({|[) custom prop must still fail: ${res.stdout}`);
        assert.match(res.stdout, /styleColors=1\b/, `R68 #1 (${fn}): expected styleColors=1`);
        assert.match(res.stdout, /important=1\b/, `R68 #1 (${fn}): expected important=1`);
      }

      const r68SvelteSingle = join(r48Dir, "r68SvelteIgnoreSingle.svelte");
      writeFileSync(
        r68SvelteSingle,
        '{/* dsaf-ignore dsaf/tailwind-arbitrary -- brand canvas color token pending */}\n<div class="bg-[#ff00aa]" />\n'
      );
      assert.equal(runGate(checker, r68SvelteSingle).status, 0, "R68 #2: Svelte {/* dsaf-ignore ... */} waiver must apply cleanly");

      const r68SvelteMulti = join(r48Dir, "r68SvelteIgnoreMulti.svelte");
      writeFileSync(
        r68SvelteMulti,
        '{/*\n  dsaf-ignore dsaf/tailwind-arbitrary -- brand canvas color token pending\n*/}\n<div class="bg-[#ff00aa]" />\n'
      );
      assert.equal(runGate(checker, r68SvelteMulti).status, 0, "R68 #2: Svelte multiline {/* dsaf-ignore ... */} waiver must apply cleanly");

      for (const [fn, code] of [
        ["r68ImpUrl.css", ".a { background: url(/img?x=!important); }\n"],
        ["r68ImpUrl.html", '<div style="background: url(/img?x=!important)"></div>\n'],
        ["r68ImpUrl.tsx", 'export const A = () => <div style={{ background: "url(/img?x=!important)" }} />;\n'],
      ]) {
        const fp = join(r48Dir, fn);
        writeFileSync(fp, code);
        const res = runGate(checker, fp);
        assert.equal(res.status, 0, `R68 #4 (${fn}): url(/img?x=!important) must stay clean: ${res.stdout}`);
      }

      // Round 69 (#3 quoted CSS literals inside Tailwind arbitrary variants, #4 single-line {/* dsaf-ignore ... */} + blank line)
      const r69TwDir = join(r48Dir, "r69-tw-quoted");
      mkdirSync(r69TwDir, { recursive: true });
      const twReactDir = join(scratch, "r69-react-guardrails");
      generateGuardrails({ outDir: twReactDir, stack: "react", mode: "C" });
      const reactChecker = join(twReactDir, "check-design-discipline.mjs");
      for (const [fn, code] of [
        ["A.tsx", 'export const A = () => <div className="data-[msg=\'p-[13px]\']:flex" />;\n'],
        ["B.tsx", 'export const B = () => <div className="data-[msg=\'bg-[#ff00aa]\']:flex" />;\n'],
        ["C.html", '<div class=\'data-[msg="p-[13px]"]:flex\'></div>\n'],
        ["D.tsx", 'export const D = ({ clsx }: any) => <div className={clsx("data-[msg=\\"p-[13px] bg-[#ff00aa]\\"]:flex")} />;\n'],
        ["E.tsx", 'export const E = () => <div className="has-[>[data-x=\'p-[13px]\']]:flex" />;\n'],
      ]) {
        const fp = join(r69TwDir, fn);
        writeFileSync(fp, code);
        assert.equal(runGate(reactChecker, fp).status, 0, `R69 #3 (${fn}): quoted literal in Tailwind variant must stay clean`);
        assert.equal(runGate(checker, fp).status, 0, `R69 #3 tailwind stack (${fn}): quoted literal in Tailwind variant must stay clean`);
      }
      const r69Neg = join(r69TwDir, "Neg.tsx");
      writeFileSync(r69Neg, 'export const Neg = () => <div className="data-[msg=\'ok\']:flex p-[13px]" />;\n');
      assert.equal(runGate(reactChecker, r69Neg).status, 1, "R69 #3 negative: real p-[13px] after quoted variant must still fail");

      const r69SingleTsx = join(r69TwDir, "Single.tsx");
      writeFileSync(
        r69SingleTsx,
        'export const X = () => (\n  <div>\n    {/* dsaf-ignore dsaf/hardcoded-color -- valid waiver for legacy card brand accent */}\n\n    <span style={{ color: "#ff00aa" }} />\n  </div>\n);\n'
      );
      assert.equal(runGate(reactChecker, r69SingleTsx).status, 0, "R69 #4: single-line {/* dsaf-ignore ... */} + blank line must waive JSX style");

      const r69SingleSvelte = join(r69TwDir, "Single.svelte");
      writeFileSync(
        r69SingleSvelte,
        '<div>\n  {/* dsaf-ignore dsaf/tailwind-arbitrary -- valid waiver for legacy card brand accent */}\n\n  <span class="bg-[#ff00aa]" />\n</div>\n'
      );
      assert.equal(runGate(checker, r69SingleSvelte).status, 0, "R69 #4: single-line {/* dsaf-ignore ... */} + blank line must waive Svelte class");

      // Round 72 (#1 CSS @apply with [&_svg{stroke:red}] and unquoted url(data:...;...)):
      const r72Dir = join(scratch, "r72-apply");
      mkdirSync(r72Dir, { recursive: true });
      const r72BraceCss = join(r72Dir, "brace.css");
      writeFileSync(r72BraceCss, ".btn { @apply [&_svg{stroke:red}]:text-sm p-[13px] bg-[#ff00aa]; }\n");
      assert.match(runGate(checker, r72BraceCss).stdout, /styleColors=0.*twArbitrary=2/, "R72 #1: @apply with [&_svg{stroke:red}] must classify p-[13px] and bg-[#ff00aa] under twArbitrary");

      const r72UrlCss = join(r72Dir, "url.css");
      writeFileSync(r72UrlCss, ".btn { @apply bg-[url(data:image/svg+xml;utf8,<svg/>)] p-[13px]; }\n");
      assert.match(runGate(checker, r72UrlCss).stdout, /styleColors=0.*twArbitrary=1/, "R72 #1: @apply with unquoted url(data:...;...) must not truncate at semicolon");

      const r72WaivedCss = join(r72Dir, "waived.css");
      writeFileSync(r72WaivedCss, "/* dsaf-ignore dsaf/tailwind-arbitrary -- custom gradient badge color */\n.btn { @apply [&_svg{stroke:red}]:bg-[#ff00aa]; }\n");
      assert.equal(runGate(checker, r72WaivedCss).status, 0, "R72 #1: waived @apply [&_svg{stroke:red}]:bg-[#ff00aa] must pass without leaking to styleColors");

      const r72WaivedSfc = join(r72Dir, "waived.vue");
      writeFileSync(r72WaivedSfc, "<template><div /></template>\n<style>\n/* dsaf-ignore dsaf/tailwind-arbitrary -- custom gradient badge color */\n.btn { @apply [&_svg{stroke:red}]:bg-[#ff00aa]; }\n</style>\n");
      assert.equal(runGate(checker, r72WaivedSfc).status, 0, "R72 #1: SFC waived @apply [&_svg{stroke:red}]:bg-[#ff00aa] must pass");

      // Round 73 (#2 Tailwind apostrophe / escaped-quote scoping, #4 underscore arbitrary spacing):
      const r73ApostropheTsx = join(r72Dir, "r73-apostrophe.tsx");
      writeFileSync(
        r73ApostropheTsx,
        [
          'export const A = () => <div className="a\'b bg-[#ff00aa]" />;',
          'export const B = () => <div className={"it\'s bg-[#112233]"} />;',
          'export const C = () => <div className={"a\\"b bg-[#445566]"} />;',
          "",
        ].join("\n")
      );
      assert.match(runGate(reactChecker, r73ApostropheTsx).stdout, /styleColors=0.*twArbitrary=3/, "R73 A2 #2: apostrophes and escaped quotes outside [...] must not mask trailing TW arbitrary tokens");

      const r73UnderscorePx = join(r72Dir, "r73-underscore-px.tsx");
      writeFileSync(
        r73UnderscorePx,
        'export const A = () => <div className="[padding:_13px] [margin:_10px] [gap:_8px] [width:_50px] [border-radius:_4px]" />;\n'
      );
      assert.match(runGate(reactChecker, r73UnderscorePx).stdout, /twArbitrary=5/, "R73 A2 #4: underscore-spaced arbitrary px properties must match TW_ARB_SPACE_RE");

      // Round 74 (A2 #1 .astro <svg><style> url(https://...) masking, A4 #8 variant-prefixed TW arbitrary colors):
      const r74AstroSvg = join(r72Dir, "r74-astro-svg-style.astro");
      writeFileSync(
        r74AstroSvg,
        '<svg viewBox="0 0 100 100">\n  <style>.a { background: url(https://example.com); } #deadbe { fill: currentColor; }</style>\n  <text>}</text>\n</svg>\n'
      );
      const r74AstroRes = runGate(checker, r74AstroSvg, { DSAF_MAX_SVG_COLORS: "0" });
      assert.equal(r74AstroRes.status, 0, `R74 A2 #1: .astro <svg><style> non-color ID selector after url(https://...) must pass: ${r74AstroRes.stdout}`);
      assert.match(r74AstroRes.stdout, /svgColors=0\b/);

      const r74TwVarTok = join(r72Dir, "r74-tw-variant-tok.tsx");
      writeFileSync(
        r74TwVarTok,
        'export const Ok = () => <div className="[&>svg]:bg-[hsl(var(--primary))] data-[state=open]:[color:hsl(var(--primary))]" />;\n'
      );
      assert.equal(runGate(reactChecker, r74TwVarTok).status, 0, "R74 A4 #8 parity: variant-prefixed tokenized TW colors must pass");

      const r74TwVarBad1 = join(r72Dir, "r74-tw-variant-bad1.tsx");
      writeFileSync(r74TwVarBad1, 'export const Bad1 = () => <div className="[&>svg]:bg-[#ff00aa]" />;\n');
      const r74TwVarBad1Res = runGate(reactChecker, r74TwVarBad1);
      assert.equal(r74TwVarBad1Res.status, 1);
      assert.match(r74TwVarBad1Res.stdout, /twArbitrary=1\b/);

      const r74TwVarBad2 = join(r72Dir, "r74-tw-variant-bad2.tsx");
      writeFileSync(r74TwVarBad2, 'export const Bad2 = () => <div className="data-[state=open]:bg-[rgb(255,0,0)]" />;\n');
      const r74TwVarBad2Res = runGate(reactChecker, r74TwVarBad2);
      assert.equal(r74TwVarBad2Res.status, 1);
      assert.match(r74TwVarBad2Res.stdout, /twArbitrary=1\b/);

      // Round 75 A2 #4: single-argument cva({ ... }) must treat defaultVariants and compoundVariants discriminators as non-TW config
      const r75CvaSingleObj = join(r72Dir, "r75-cva-single.tsx");
      writeFileSync(
        r75CvaSingleObj,
        [
          "export const badge = cva({",
          '  base: "p-[13px]",',
          "  variants: {",
          '    tone: { warn: "bg-[#ff00aa]" },',
          "  },",
          '  defaultVariants: { tone: "p-[13px]" },',
          '  compoundVariants: [{ tone: "p-[17px]", class: "m-[19px]" }],',
          "});",
          "",
        ].join("\n")
      );
      const r75CvaRes = runGate(reactChecker, r75CvaSingleObj);
      assert.equal(r75CvaRes.status, 1, "R75 A2 #4: single-arg cva object config must still flag base/variants/compoundVariants class");
      assert.match(r75CvaRes.stdout, /twArbitrary=3\b/, `Expected exact twArbitrary=3 (skipping defaultVariants & compound discriminator), got: ${r75CvaRes.stdout}`);
      assert.doesNotMatch(r75CvaRes.stdout, /p-\[17px\]/, "R75 A2 #4: compoundVariants discriminator token must not be reported");

      // Round 76 #2: tokenized Tailwind @apply arbitrary color utilities must be masked before countStyleColorsUnwaived
      const r76TwApplyToks = [
        [join(r72Dir, "src/t1.css"), ".card { @apply bg-[oklch(from_var(--brand)_0.7_c_h)]; }\n"],
        [join(r72Dir, "src/t2.css"), ".card { @apply bg-[hsl(from_var(--brand)_h_s_50%)]; }\n"],
        [join(r72Dir, "src/a3.vue"), "<template><style>.x { @apply bg-[oklch(from_var(--brand)_0.7_c_h)]; }</style></template>\n"],
        [join(r72Dir, "src/a4.tsx"), "export const C = styled.div`@apply bg-[hsl(from_var(--brand)_h_s_50%)];`;\n"],
        [join(r72Dir, "src/a5.css"), ".x { @apply [border-top-color:oklch(from_var(--brand)_0.7_c_h)]; }\n"],
      ];
      mkdirSync(join(r72Dir, "src"), { recursive: true });
      for (const [fp, content] of r76TwApplyToks) {
        writeFileSync(fp, content);
        const res = runGate(checker, fp);
        assert.equal(res.status, 0, `R76 #2 (${fp}): tokenized Tailwind @apply color must pass with styleColors=0: ${res.stdout}`);
        assert.match(res.stdout, /styleColors=0\b/);
        assert.match(res.stdout, /twArbitrary=0\b/);
      }
      const r76TwApplyBad = join(r72Dir, "src/bad.css");
      writeFileSync(r76TwApplyBad, ".bad { @apply bg-[oklch(from_#ff00aa_0.7_c_h)]; }\n");
      const r76TwApplyBadRes = runGate(checker, r76TwApplyBad);
      assert.equal(r76TwApplyBadRes.status, 1);
      assert.match(r76TwApplyBadRes.stdout, /twArbitrary=1\b/);

      // Round 77 #2: clsx-style conditional class object keys inside cva/tv & array variants
      const r77CvaClsxCases = [
        ["r77-cva-obj.tsx", 'export const a = cva({ "bg-[#ff0000]": isReady });\n', 1],
        ["r77-cva-arr.tsx", 'export const b = cva(["flex", { "bg-[#ff0000]": isReady }]);\n', 1],
        ["r77-cva-base.tsx", 'export const c = cva({ base: { "bg-[#ff0000]": isReady } });\n', 1],
        ["r77-tv-base.tsx", 'export const d = tv({ base: { "bg-[#ff0000]": isReady } });\n', 1],
        [
          "r77-cva-var.tsx",
          'export const e = cva("flex", { variants: { tone: { alert: ["p-2", { "bg-[#ff0000]": isReady }], warn: { "bg-[#112233]": isReady } } }, compoundVariants: [{ tone: "alert", class: { "bg-[#223344]": isReady } }] });\n',
          3,
        ],
        [
          "r77-tv-slots.tsx",
          'export const f = tv({ slots: { base: "flex", icon: "w-4" }, variants: { size: { sm: { base: "bg-[#334455]", icon: { "p-[13px]": ok } } } } });\n',
          2,
        ],
      ];
      for (const [fn, srcCode, expectedArb] of r77CvaClsxCases) {
        const fp = join(r72Dir, fn);
        writeFileSync(fp, srcCode);
        const res = runGate(reactChecker, fp);
        assert.equal(res.status, 1, `R77 #2 (${fn}): clsx object keys in cva/tv must fail: ${res.stdout}`);
        assert.match(res.stdout, new RegExp(`twArbitrary=${expectedArb}\\b`), `R77 #2 (${fn}): expected twArbitrary=${expectedArb}, got ${res.stdout}`);
      }
      const r77CvaFalsy = join(r72Dir, "r77-cva-falsy.tsx");
      writeFileSync(r77CvaFalsy, 'export const g = cva({ "bg-[#ff0000]": false });\nexport const h = cva("flex", { defaultVariants: { tone: "bg-[#ff0000]" } });\n');
      assert.equal(runGate(reactChecker, r77CvaFalsy).status, 0, "R77 #2 negative: falsy clsx keys and defaultVariants must pass");

      // Round 77 #7 parity: var(--*) must not mask bare #hex literals in arbitrary/gradient/shadow utilities
      for (const [fn, cls] of [
        ["r77-tok-grad.tsx", "bg-[linear-gradient(var(--a),#ff00aa)]"],
        ["r77-tok-shad.tsx", "shadow-[0_2px_var(--s)_#ff00aa]"],
        ["r77-tok-bord.tsx", "[border-color:var(--a)_#ff00aa]"],
      ]) {
        const fp = join(r72Dir, fn);
        writeFileSync(fp, `export const C = () => <div className="${cls}" />;\n`);
        const res = runGate(reactChecker, fp);
        assert.equal(res.status, 1, `R77 #7 parity (${cls}): bare #hex alongside var(--*) must fail`);
        assert.match(res.stdout, /twArbitrary=1\b/);
      }
      const r77TokOk = join(r72Dir, "r77-tok-ok.tsx");
      writeFileSync(r77TokOk, 'export const Ok = () => <div className="bg-[linear-gradient(var(--a),var(--b))] bg-[color-mix(in_srgb,var(--a),transparent)]" />;\n');
      assert.equal(runGate(reactChecker, r77TokOk).status, 0, "R77 #7 negative: pure var(--*) and color-mix with var(--*) must stay tokenized");

      // Round 80 #1: template literal escape sequences (\n, \t, \r) inside class expressions must remain intact for unescapeJsTwChunk
      for (const [fn, tplSrc] of [
        ["r80-tpl-nl.tsx", "export const A = () => <div className={`p-4\\nbg-[#ff00aa]`} />;\n"],
        ["r80-tpl-tab.tsx", "export const B = () => <div className={cn(`p-4\\tp-[13px]`)} />;\n"],
        ["r80-tpl-cva.tsx", "export const C = cva(`flex\\np-[13px]`);\n"],
      ]) {
        const fp = join(r72Dir, fn);
        writeFileSync(fp, tplSrc);
        const res = runGate(checker, fp);
        assert.equal(res.status, 1, `R80 #1 (${fn}): template literal escape must fail twArbitrary: ${res.stdout}`);
        assert.match(res.stdout, /twArbitrary=1\b/, `R80 #1 (${fn}): expected twArbitrary=1, got ${res.stdout}`);
      }

      // Round 80 #2: maskTwInRemainder must normalize JS escapes so SVG class arbitrary hexes are not double-counted under svgColors
      for (const [fn, svgSrc] of [
        ["r80-svg-str.tsx", 'export const S = () => <svg className={"p-4\\nbg-[#ff00aa]"} />;\n'],
        ["r80-svg-tpl.tsx", "export const S2 = () => <svg className={`p-4\\tbg-[#ff00aa]`} />;\n"],
        ["r80-svg-cn.tsx", 'export const S3 = () => <svg className={cn("p-4\\nbg-[#ff00aa]")} />;\n'],
      ]) {
        const fp = join(r72Dir, fn);
        writeFileSync(fp, svgSrc);
        const res = runGate(checker, fp, { DSAF_MAX_TW_ARBITRARY: "5", DSAF_MAX_SVG_COLORS: "0" });
        assert.equal(res.status, 0, `R80 #2 (${fn}): escaped SVG class arbitrary color must not double-count in svgColors: ${res.stdout}`);
        assert.match(res.stdout, /twArbitrary=1\b/);
        assert.match(res.stdout, /svgColors=0\b/);
      }

      // Round 81 #2: [...${expr}...] in templates and Svelte class="[...{expr}...]" must not split into unmatchable twChunks fragments
      for (const [fn, code] of [
        ["r81-tpl-cmix.tsx", "export const A = ({ c }) => <div className={`bg-[color-mix(in_oklch,${c},#ff00aa)]`} />;\n"],
        ["r81-tpl-shd.tsx", "export const B = ({ x }) => <div className={`shadow-[0_0_${x}px_#ff00aa]`} />;\n"],
        ["r81-svelte-cmix.svelte", '<div class="bg-[color-mix(in_oklch,{c},#ff00aa)]"></div>\n'],
      ]) {
        const fp = join(r72Dir, fn);
        writeFileSync(fp, code);
        const res = runGate(checker, fp);
        assert.equal(res.status, 1, `R81 #2 (${fn}): interpolated arbitrary hex must fail gate: ${res.stdout}`);
        assert.match(res.stdout, /twArbitrary=1\b/, `R81 #2 (${fn}): expected twArbitrary=1, got ${res.stdout}`);
      }
      const r81SvgTpl = join(r72Dir, "r81-svg-cmix.tsx");
      writeFileSync(r81SvgTpl, "export const S = ({ a, b }) => <svg className={`bg-[color-mix(in_oklch,${a + b},#ff00aa)]`} />;\n");
      const r81SvgRes = runGate(checker, r81SvgTpl, { DSAF_MAX_TW_ARBITRARY: "5", DSAF_MAX_SVG_COLORS: "0" });
      assert.equal(r81SvgRes.status, 0, `R81 #2 SVG: interpolated arbitrary hex must not double-count in svgColors: ${r81SvgRes.stdout}`);
      assert.match(r81SvgRes.stdout, /twArbitrary=1\b/);
      assert.match(r81SvgRes.stdout, /svgColors=0\b/);

      const r81NegTpl = join(r72Dir, "r81-tpl-neg.tsx");
      writeFileSync(r81NegTpl, "export const Ok = ({ c, pad }) => <div className={`bg-[${c}] p-[${pad}px]`} />;\n");
      const r81NegRes = runGate(checker, r81NegTpl);
      assert.equal(r81NegRes.status, 0, `R81 #2 negative: dynamic non-hex interpolations must pass: ${r81NegRes.stdout}`);
      assert.match(r81NegRes.stdout, /twArbitrary=0\b/);

      // Round 83 #1: @apply arbitrary brackets with quoted url("...") must not break into spaces
      const r83ApplyWaivedCss = join(r72Dir, "r83-apply-waived.css");
      writeFileSync(
        r83ApplyWaivedCss,
        '/* dsaf-ignore dsaf/tailwind-arbitrary -- ticket #42 legacy sprite fallback */\n.btn { @apply bg-[url("sprite.png")_#ff00aa]; }\n'
      );
      const r83ApplyWaivedRes = runGate(checker, r83ApplyWaivedCss, { DSAF_MAX_TW_ARBITRARY: "0", DSAF_MAX_HARDCODED_COLORS: "0" });
      assert.equal(r83ApplyWaivedRes.status, 0, `R83 #1 waived CSS: expected pass, got ${r83ApplyWaivedRes.stdout}`);
      assert.match(r83ApplyWaivedRes.stdout, /styleColors=0\b/);
      assert.match(r83ApplyWaivedRes.stdout, /twArbitrary=0\b/);

      for (const [label, fname, src] of [
        ["css", "r83-apply.css", '.btn { @apply bg-[url("sprite.png")_#ff00aa]; }\n'],
        ["vue", "r83-apply.vue", '<template><div /></template>\n<style>\n.btn { @apply [background:url("x.png")_#ff00aa]; }\n</style>\n'],
        ["jsx", "r83-apply-jsx.tsx", 'export const C = () => <style jsx>{`@apply bg-[url("x.png")_#ff00aa];`}</style>;\n'],
        ["styled", "r83-apply-styled.tsx", 'export const B = styled.button`@apply bg-[url("x.png")_#ff00aa];`;\n'],
        ["cssCall", "r83-apply-csscall.tsx", 'export const c = css(\'@apply bg-[url("x.png")_#ff00aa];\');\n'],
      ]) {
        const fp = join(r72Dir, fname);
        writeFileSync(fp, src);
        const res = runGate(checker, fp, { DSAF_MAX_TW_ARBITRARY: "1", DSAF_MAX_HARDCODED_COLORS: "0" });
        assert.equal(res.status, 0, `R83 #1 (${label}): expected twArbitrary=1 & styleColors=0, got ${res.stdout}`);
        assert.match(res.stdout, /twArbitrary=1\b/);
        assert.match(res.stdout, /styleColors=0\b/);
      }

      const r83ApplyNeg = join(r72Dir, "r83-apply-neg.css");
      writeFileSync(r83ApplyNeg, '.ok { @apply content-["#ff00aa"] bg-[url("x.png#ff00aa")]; }\n');
      const r83ApplyNegRes = runGate(checker, r83ApplyNeg, { DSAF_MAX_TW_ARBITRARY: "0", DSAF_MAX_HARDCODED_COLORS: "0" });
      assert.equal(r83ApplyNegRes.status, 0, `R83 #1 negative: content/url hash must pass: ${r83ApplyNegRes.stdout}`);
      assert.match(r83ApplyNegRes.stdout, /twArbitrary=0\b/);
      assert.match(r83ApplyNegRes.stdout, /styleColors=0\b/);

      // Round 83 #3: TS generics before .attrs/.withConfig must not abort styled chain parsing
      const r83TsGenChain = join(r72Dir, "r83-tsgen-chain.tsx");
      writeFileSync(
        r83TsGenChain,
        [
          'import styled from "styled-components";',
          'export const B = styled.div<{ $big?: boolean }>.attrs({ style: { color: "#ff00aa" } })`background: #112233 !important;`;',
          'export const W = styled(Button)<{ $big?: boolean }>.withConfig({ shouldForwardProp: () => true })`color: #abcdef !important;`;',
          "",
        ].join("\n")
      );
      const r83TsGenRes = runGate(checker, r83TsGenChain, { DSAF_MAX_HARDCODED_COLORS: "3", DSAF_MAX_IMPORTANT: "2" });
      assert.equal(r83TsGenRes.status, 0, `R83 #3 TS generic chain: ${r83TsGenRes.stdout}`);
      assert.match(r83TsGenRes.stdout, /styleColors=3\b/);
      assert.match(r83TsGenRes.stdout, /important=2\b/);

      // Round 84 #5: Reflex/Guardrails must ignore .withConfig metadata and non-style keys in .attrs(...)
      const r84AttrsNonStyle = join(r72Dir, "r84-attrs-nonstyle.tsx");
      writeFileSync(
        r84AttrsNonStyle,
        [
          'const Link = styled.a.attrs({ href: "#bad", title: "Urgent !important" })`color: inherit;`;',
          'const Card = styled.div.withConfig({ displayName: "Card #bad", componentId: "sc-#123456" })`display: block;`;',
          'const Box = styled.div.attrs({ className: "bg-[#112233] p-[12px]" })`display: block;`;',
          "",
        ].join("\n")
      );
      const r84NonStyleRes = runGate(checker, r84AttrsNonStyle, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_IMPORTANT: "0", DSAF_MAX_TW_ARBITRARY: "0" });
      assert.equal(r84NonStyleRes.status, 0, `R84 #5: expected 0 findings on non-style attrs/withConfig, got ${r84NonStyleRes.stdout}`);

      // Aligned with R133/R155: deferred CSS-in-JS / HTML style waivers must NOT bridge empty blank lines (only adjacent lines / stacked comments)
      for (const [label, fname, blankSrc, adjSrc, stackedSrc] of [
        [
          "styled blank line stops waiver",
          "r84-waive-styled",
          'const X = styled.div`\n  /* dsaf-ignore dsaf/hardcoded-color -- brand hero backdrop tint */\n\n  color: #123456;\n`;\n',
          'const X = styled.div`\n  /* dsaf-ignore dsaf/hardcoded-color -- brand hero backdrop tint */\n  color: #123456;\n`;\n',
          'const X = styled.div`\n  /* dsaf-ignore dsaf/hardcoded-color -- brand hero backdrop tint */\n  /* secondary note */\n  color: #123456;\n`;\n',
        ],
        [
          "css apply blank line stops waiver",
          "r84-waive-apply",
          'const s = css`\n  /* dsaf-ignore dsaf/tailwind-arbitrary -- custom hero padding */\n\n  @apply p-[13px];\n`;\n',
          'const s = css`\n  /* dsaf-ignore dsaf/tailwind-arbitrary -- custom hero padding */\n  @apply p-[13px];\n`;\n',
          'const s = css`\n  /* dsaf-ignore dsaf/tailwind-arbitrary -- custom hero padding */\n  /* note */\n  @apply p-[13px];\n`;\n',
        ],
        [
          "html style blank line stops waiver",
          "r84-waive-style",
          '<div style="\n  /* dsaf-ignore dsaf/hardcoded-color -- brand swatch token */\n\n  color: #123456;\n"></div>\n',
          '<div style="\n  /* dsaf-ignore dsaf/hardcoded-color -- brand swatch token */\n  color: #123456;\n"></div>\n',
          '<div style="\n  /* dsaf-ignore dsaf/hardcoded-color -- brand swatch token */\n  /* note */\n  color: #123456;\n"></div>\n',
        ],
      ]) {
        const extName = fname.endsWith("style") ? ".html" : ".tsx";
        const blankFile = join(r72Dir, `${fname}-blank${extName}`);
        writeFileSync(blankFile, blankSrc);
        const blankRes = runGate(checker, blankFile, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_TW_ARBITRARY: "0" });
        assert.equal(blankRes.status, 1, `R155 (${label}): blank line must fail gate, got ${blankRes.stdout}`);

        const adjFile = join(r72Dir, `${fname}-adj${extName}`);
        writeFileSync(adjFile, adjSrc);
        const adjRes = runGate(checker, adjFile, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_TW_ARBITRARY: "0" });
        assert.equal(adjRes.status, 0, `R155 (${label} adjacent): expected pass, got ${adjRes.stdout}`);

        const stackFile = join(r72Dir, `${fname}-stack${extName}`);
        writeFileSync(stackFile, stackedSrc);
        const stackRes = runGate(checker, stackFile, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_TW_ARBITRARY: "0" });
        assert.equal(stackRes.status, 0, `R155 (${label} stacked): expected pass, got ${stackRes.stdout}`);
      }

      // Round 85 #1 & #3: .attrs((props) => ({ style: ... })) arrow object return and custom-prop / hex-key masking in template ${...}
      const r85ArrowPos = join(r72Dir, "r85-arrow-pos.tsx");
      writeFileSync(
        r85ArrowPos,
        'import styled from "styled-components";\nexport const X = styled.div.attrs((props) => ({ style: { color: "#ff00aa !important" } }))`display: block;`;\n'
      );
      const r85ArrowPosRes = runGate(checker, r85ArrowPos, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_IMPORTANT: "0" });
      assert.equal(r85ArrowPosRes.status, 1, `R85 #1 pos: expected gate failure, got ${r85ArrowPosRes.stdout}`);
      assert.match(r85ArrowPosRes.stdout, /styleColors=1\s+important=1/);

      const r85ArrowNeg = join(r72Dir, "r85-arrow-neg.tsx");
      writeFileSync(
        r85ArrowNeg,
        'import styled from "styled-components";\nexport const X = styled.div.attrs((props) => ({ title: "#ff00aa !important" }))`display: block;`;\n'
      );
      const r85ArrowNegRes = runGate(checker, r85ArrowNeg, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_IMPORTANT: "0" });
      assert.equal(r85ArrowNegRes.status, 0, `R85 #1 neg: expected pass, got ${r85ArrowNegRes.stdout}`);

      for (const [label, fn, src] of [
        ["styled obj --tok", "r85-tok-a.tsx", 'const A = styled.div`${({on}) => ({ "--tok": "#123456 !important" })}`;'],
        ["styled jsx --tok", "r85-tok-b.tsx", 'const C = styled.div`${() => <span style={{ "--tok": "#123456 !important" }} />}`;'],
        ["styled hex key", "r85-tok-c.tsx", 'const B = styled.div`${({on}) => ({ "#ff00aa": { color: "var(--fg)" } })}`;'],
      ]) {
        const tf = join(r72Dir, fn);
        writeFileSync(tf, src);
        const res = runGate(checker, tf, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_IMPORTANT: "0" });
        assert.equal(res.status, 0, `R85 #3 (${label}): expected pass, got ${res.stdout}`);
      }

      // Round 86 A3 HIGH-2 & MEDIUM-3: JSX apostrophes inside sx/style/css props, styled/css/keyframes/.attrs(), and template ${...}
      for (const [label, fn, src] of [
        ["sx prop jsx apos", "r86-sx.tsx", 'export const C = () => <div sx={{ badge: <span>Don\'t</span>, color: "#ff00aa !important" }} />;'],
        ["style prop jsx apos", "r86-style.tsx", 'export const C = () => <div style={{ badge: <span>Don\'t</span>, color: "#ff00aa !important" }} />;'],
        ["css prop jsx apos", "r86-css.tsx", 'export const C = () => <div css={{ badge: <span>Don\'t</span>, color: "#ff00aa !important" }} />;'],
        ["styled call jsx apos", "r86-styled-call.tsx", 'export const C = styled.div(() => ({ badge: <span>Don\'t</span>, color: "#ff00aa !important" }));'],
        ["css call jsx apos", "r86-css-call.tsx", 'export const C = css(() => ({ badge: <span>Don\'t</span>, color: "#ff00aa !important" }));'],
        ["keyframes call jsx apos", "r86-kf-call.tsx", 'export const C = keyframes(() => ({ from: { badge: <span>Don\'t</span>, color: "#ff00aa !important" } }));'],
        ["attrs jsx apos", "r86-attrs.tsx", 'export const C = styled.div.attrs(() => ({ badge: <span>Don\'t</span>, style: { color: "#ff00aa !important" } }))`display: block;`;'],
        ["styled tpl interp jsx apos", "r86-tpl-jsx.tsx", 'export const C = styled.div`${() => <span>Don\'t</span>} color: #ff00aa !important;`;'],
        ["css tpl var+interp jsx apos", "r86-tpl-var.tsx", 'export const C = css`--tok: ${() => <span>Don\'t</span>}; color: #ff00aa !important;`;'],
        ["nested tpl interp jsx apos", "r86-nested-tpl.tsx", 'export const C = styled.div`${(p) => p.ok ? `/* x */ color: ${<span>Don\'t</span>} #ff00aa !important;` : ""}`;'],
      ]) {
        const tf = join(r72Dir, fn);
        writeFileSync(tf, src);
        const colorRes = runGate(checker, tf, { DSAF_MAX_HARDCODED_COLORS: "0" });
        assert.equal(colorRes.status, 1, `R86 (${label}): expected hardcoded color failure, got ${colorRes.stdout}`);
        const impRes = runGate(checker, tf, { DSAF_MAX_IMPORTANT: "0" });
        assert.equal(impRes.status, 1, `R86 (${label}): expected !important failure, got ${impRes.stdout}`);
      }

      for (const [label, fn, src] of [
        ["styled tpl --tok after jsx apos", "r86-neg-tok.tsx", 'export const C = styled.div`${() => <span>Don\'t</span>} --tok: #123456 !important;`;'],
        ["attrs non-style after jsx apos", "r86-neg-attrs.tsx", 'export const C = styled.div.attrs(() => ({ badge: <span>Don\'t</span>, title: "#445566 !important" }))`display: block;`;'],
      ]) {
        const tf = join(r72Dir, fn);
        writeFileSync(tf, src);
        const res = runGate(checker, tf, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_IMPORTANT: "0" });
        assert.equal(res.status, 0, `R86 neg (${label}): expected pass, got ${res.stdout}`);
      }

      // Round 87 A3 MEDIUM-4 & A2 LOW-3 parity: maskCssNonColorHashes/stripTokenBlocks JSX awareness in ${...} + @import supports()
      for (const [label, fn, src] of [
        ["styled #facade after jsx apos", "r87-facade.tsx", "export const X = styled.div`\n  ${() => <span>Don't</span>}\n  #facade { color: var(--fg); }\n`;"],
        ["global @property after jsx apos", "r87-prop.tsx", 'export const G = createGlobalStyle`\n  ${() => <span>Don\'t</span>};\n  @property --x { syntax: "<color>"; inherits: false; initial-value: #ff00aa; }\n`;'],
        ["styled waiver after jsx apos", "r87-waiver.tsx", "export const W = styled.div`\n  ${() => <span>Don't</span>}\n  /* dsaf-ignore dsaf/hardcoded-color -- brand override */\n  color: #ff00aa;\n`;"],
        ["css #facade+@property after jsx apos", "r87-css-both.tsx", 'export const C = css`\n  ${() => <span>Don\'t</span>}\n  #facade { color: var(--fg); }\n  @property --y { syntax: "<color>"; inherits: false; initial-value: #112233; }\n`;'],
        ["css @import supports color", "r87-import.css", '@import "./wide-gamut.css" supports(color: oklch(0.7 0.2 240));\n@import "./hex.css" supports(color: #ff0000);\n'],
      ]) {
        const tf = join(r72Dir, fn);
        writeFileSync(tf, src);
        const res = runGate(checker, tf, { DSAF_MAX_HARDCODED_COLORS: "0" });
        assert.equal(res.status, 0, `R87 (${label}): expected pass, got ${res.stdout}`);
      }

      // Round 89 A3-L1 (SVG Tailwind non-color masking) & A4-M1 parity (color(from ...) + nested color calls)
      const r89SvgSafe = join(r72Dir, "r89-svg-safe.tsx");
      writeFileSync(
        r89SvgSafe,
        'export const I = () => <svg className="before:content-[\'#ff00aa\'] data-[color=\'#ff00aa\']:bg-surface [&>#ff00aa]:fill-current"><path /></svg>;\n'
      );
      for (const [label, ch] of [
        ["tailwind", checker],
        ["react", reactChecker],
      ]) {
        const res = runGate(ch, r89SvgSafe, { DSAF_MAX_SVG_COLORS: "0", DSAF_MAX_TW_ARBITRARY: "0" });
        assert.equal(res.status, 0, `R89 A3-L1 (${label}): expected svgColors=0 pass, got ${res.stdout}`);
        assert.match(res.stdout, /svgColors=0\b/);
      }

      const r89SvgReal = join(r72Dir, "r89-svg-real.tsx");
      writeFileSync(r89SvgReal, 'export const J = () => <svg className="before:content-[\'#ff00aa\']"><path fill="#00ff00" /></svg>;\n');
      const r89SvgRealRes = runGate(checker, r89SvgReal, { DSAF_MAX_SVG_COLORS: "0", DSAF_MAX_TW_ARBITRARY: "0" });
      assert.equal(r89SvgRealRes.status, 1);
      assert.match(r89SvgRealRes.stdout, /svgColors=1\b/);

      for (const [label, fn, src] of [
        ["rel color hardcoded", "r89-rel-bad.css", ".btn { background: color(from rgb(255, 0, 128) srgb r g b / 0.5); }\n"],
        ["mix rel color hardcoded", "r89-rel-mix.css", ".mix { background: color-mix(in oklch, var(--a), color(from rgb(255, 0, 128) srgb r g b)); }\n"],
        ["nested quoted color helper", "r89-nested-bad.tsx", 'export const s = css`background: color("brand", rgb(255, 0, 128));`;\n'],
        ["nested unquoted color call", "r89-nested-bad.css", ".nested { background: color(user, rgb(255, 0, 128)); }\n"],
      ]) {
        const fp = join(r72Dir, fn);
        writeFileSync(fp, src);
        const res = runGate(checker, fp, { DSAF_MAX_HARDCODED_COLORS: "0" });
        assert.equal(res.status, 1, `R89 A4-M1 parity (${label}): expected hardcoded color failure, got ${res.stdout}`);
      }
      const r89RelOk = join(r72Dir, "r89-rel-ok.css");
      writeFileSync(r89RelOk, ".ok { background: color(from var(--brand) srgb r g b / 0.5); }\n");
      assert.equal(runGate(checker, r89RelOk, { DSAF_MAX_HARDCODED_COLORS: "0" }).status, 0);

      // Round 90 A3-M5: Tailwind helpers in .attrs(), styled template ${...}, and styled(...) calls without breaking R84 #5 or double-counting style:
      const r90AttrsCn = join(r72Dir, "r90-attrs-cn.tsx");
      writeFileSync(
        r90AttrsCn,
        [
          'import styled from "styled-components";',
          'export const A = styled.div.attrs({ className: cn("p-[13px]", "bg-[#112233]") })`color: var(--c);`;',
          "",
        ].join("\n")
      );
      const r90AttrsCnRes = runGate(checker, r90AttrsCn, { DSAF_MAX_TW_ARBITRARY: "1", DSAF_MAX_HARDCODED_COLORS: "0" });
      assert.equal(r90AttrsCnRes.status, 1, `R90 A3-M5 attrs cn: ${r90AttrsCnRes.stdout}`);
      assert.match(r90AttrsCnRes.stdout, /twArbitrary=2\b/);
      assert.match(r90AttrsCnRes.stdout, /styleColors=0\b/);

      const r90TplJsx = join(r72Dir, "r90-tpl-jsx.tsx");
      writeFileSync(r90TplJsx, 'export const B = styled.div`${() => <div className="p-[13px]" />}`;\n');
      const r90TplRes = runGate(checker, r90TplJsx, { DSAF_MAX_TW_ARBITRARY: "0" });
      assert.equal(r90TplRes.status, 1, `R90 A3-M5 tpl jsx: ${r90TplRes.stdout}`);
      assert.match(r90TplRes.stdout, /twArbitrary=1\b/);

      const r90CallJsx = join(r72Dir, "r90-call-jsx.tsx");
      writeFileSync(r90CallJsx, 'export const C = styled.div(() => <span className="bg-[#112233]" />);\n');
      const r90CallRes = runGate(checker, r90CallJsx, { DSAF_MAX_TW_ARBITRARY: "0", DSAF_MAX_HARDCODED_COLORS: "0" });
      assert.equal(r90CallRes.status, 1, `R90 A3-M5 call jsx: ${r90CallRes.stdout}`);
      assert.match(r90CallRes.stdout, /twArbitrary=1\b/);
      assert.match(r90CallRes.stdout, /styleColors=0\b/);

      const r90AttrsStyle = join(r72Dir, "r90-attrs-style.tsx");
      writeFileSync(r90AttrsStyle, 'export const D = styled.div.attrs({ style: "color: #112233;" })`color: var(--c);`;\n');
      const r90AttrsStyleRes = runGate(checker, r90AttrsStyle, { DSAF_MAX_TW_ARBITRARY: "0", DSAF_MAX_HARDCODED_COLORS: "1" });
      assert.equal(r90AttrsStyleRes.status, 0, `R90 A3-M5 attrs style no-tw: ${r90AttrsStyleRes.stdout}`);
      assert.match(r90AttrsStyleRes.stdout, /twArbitrary=0\b/);
      assert.match(r90AttrsStyleRes.stdout, /styleColors=1\b/);

      // Round 91 A3-M3: Tailwind arbitrary var(--token, #hex) & var(--token, rgb(...)) fallback parity
      for (const [label, fn, cls] of [
        ["var hex fallback", "r91-tok-hex.tsx", "bg-[var(--brand,#ff00aa)]"],
        ["var rgb fallback", "r91-tok-rgb.tsx", "bg-[var(--brand,rgb(255,0,0))]"],
        ["var color-mix fallback", "r91-tok-mix.tsx", "bg-[var(--brand,color-mix(in_srgb,#ff0000_50%,blue))]"],
        ["hsl var hex fallback", "r91-tok-hsl.tsx", "bg-[hsl(var(--primary,#ff00aa))]"],
        ["color-mix var rgb fallback", "r91-tok-cmix-rgb.tsx", "bg-[color-mix(in_srgb,var(--brand,rgb(255,0,0)),transparent)]"],
      ]) {
        const fp = join(r72Dir, fn);
        writeFileSync(fp, `export const Ok = () => <div className="${cls}" />;\n`);
        const res = runGate(checker, fp, { DSAF_MAX_TW_ARBITRARY: "0", DSAF_MAX_HARDCODED_COLORS: "0" });
        assert.equal(res.status, 0, `R91 A3-M3 allowed (${label}): ${res.stdout}`);
        assert.match(res.stdout, /twArbitrary=0\b/);
        assert.match(res.stdout, /styleColors=0\b/);
      }

      for (const [label, fn, cls] of [
        ["bare hex", "r91-bad-hex.tsx", "bg-[#ff00aa]"],
        ["gradient var+hex", "r91-bad-grad-hex.tsx", "bg-[linear-gradient(var(--a),#ff00aa)]"],
        ["gradient var+rgb", "r91-bad-grad-rgb.tsx", "bg-[linear-gradient(var(--a),rgb(255,0,0))]"],
        ["rgba var alpha", "r91-bad-rgba-alpha.tsx", "bg-[rgba(255,0,170,var(--alpha))]"],
        ["color-mix hardcoded rgb", "r91-bad-cmix-rgb.tsx", "bg-[color-mix(in_srgb,var(--a),rgb(255,0,0))]"],
      ]) {
        const fp = join(r72Dir, fn);
        writeFileSync(fp, `export const Bad = () => <div className="${cls}" />;\n`);
        const res = runGate(checker, fp, { DSAF_MAX_TW_ARBITRARY: "0", DSAF_MAX_HARDCODED_COLORS: "0" });
        assert.equal(res.status, 1, `R91 A3-M3 flagged (${label}): ${res.stdout}`);
        assert.match(res.stdout, /twArbitrary=1\b/, `R91 A3-M3 flagged (${label}): expected twArbitrary=1, got ${res.stdout}`);
      }

      // Round 92 A3-M1: JSX embedded in styled/css templates, calls, .attrs(), and styled(Target) must extract inline styles, !important, and <svg>
      for (const [label, fn, src, expRegex] of [
        [
          "styled tpl jsx style",
          "r92-tpl-jsx-style.tsx",
          'export const B = styled.div`${() => <div style={{ color: "#ff00aa" }} />}`;\n',
          /styleColors=1\b/,
        ],
        [
          "styled tpl jsx important",
          "r92-tpl-jsx-imp.tsx",
          'export const C = styled.div`${() => <div style={{ color: "var(--c) !important" }} />}`;\n',
          /styleColors=0\s+important=1\b/,
        ],
        [
          "styled call jsx style",
          "r92-call-jsx-style.tsx",
          'export const D = styled.div(() => <div style={{ color: "#ff00aa" }} />);\n',
          /styleColors=1\b/,
        ],
        [
          "attrs children jsx style",
          "r92-attrs-jsx-style.tsx",
          'export const E = styled.div.attrs({ children: <div style={{ color: "#ff00aa" }} /> })`color: var(--c);`;\n',
          /styleColors=1\b/,
        ],
        [
          "styled target fn jsx style",
          "r92-target-jsx-style.tsx",
          'export const F = styled((p) => <button style={{ color: "#ff00aa" }} {...p} />)`color: var(--c);`;\n',
          /styleColors=1\b/,
        ],
        [
          "styled tpl jsx svg+tw",
          "r92-tpl-jsx-svg.tsx",
          'export const G = styled.div`${() => <svg className="bg-[#ff00aa]" fill="#112233" />}`;\n',
          /styleColors=0\b.*twArbitrary=1\b.*svgColors=1\b/,
        ],
      ]) {
        const fp = join(r72Dir, fn);
        writeFileSync(fp, src);
        const res = runGate(checker, fp, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_IMPORTANT: "0", DSAF_MAX_TW_ARBITRARY: "0", DSAF_MAX_SVG_COLORS: "0" });
        assert.equal(res.status, 1, `R92 A3-M1 (${label}): expected failure, got ${res.stdout}`);
        assert.match(res.stdout, expRegex, `R92 A3-M1 (${label}): expected ${expRegex}, got ${res.stdout}`);
      }

      const r92ProseOk = join(r72Dir, "r92-prose-ok.tsx");
      writeFileSync(r92ProseOk, 'export const OkProse = styled.div`${() => <div style={{ color: "var(--c)" }}>#ff00aa !important</div>}`;\n');
      const r92ProseRes = runGate(checker, r92ProseOk, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_IMPORTANT: "0" });
      assert.equal(r92ProseRes.status, 0, `R92 A3-M1 negative prose: ${r92ProseRes.stdout}`);

      const r92WaivedOk = join(r72Dir, "r92-waived-ok.tsx");
      writeFileSync(
        r92WaivedOk,
        [
          "export const OkWaived = styled.div`",
          "  ${() => <div style={{",
          "    /* dsaf-ignore dsaf/hardcoded-color -- brand palette swatch */",
          '    color: "#ff00aa"',
          "  }} />}",
          "`;",
          "",
        ].join("\n")
      );
      const r92WaivedRes = runGate(checker, r92WaivedOk, { DSAF_MAX_HARDCODED_COLORS: "0" });
      assert.equal(r92WaivedRes.status, 0, `R92 A3-M1 negative waived: ${r92WaivedRes.stdout}`);

      // Round 93 A3-L1: hasUntokenizedColorFnExpr must match style-scanner / hook filter for symbolic args
      for (const [label, fn, cls] of [
        ["symbolic rgb", "r93-sym-rgb.tsx", "bg-[rgb(x,y,z)]"],
        ["symbolic hsl", "r93-sym-hsl.tsx", "bg-[hsl(token)]"],
        ["symbolic oklch", "r93-sym-oklch.tsx", "bg-[oklch(l_c_h)]"],
      ]) {
        const fp = join(r72Dir, fn);
        writeFileSync(fp, `export const Ok = () => <div className="${cls}" />;\n`);
        const res = runGate(checker, fp, { DSAF_MAX_TW_ARBITRARY: "0", DSAF_MAX_HARDCODED_COLORS: "0" });
        assert.equal(res.status, 0, `R93 A3-L1 allowed (${label}): ${res.stdout}`);
        assert.match(res.stdout, /twArbitrary=0\b/);
      }

      for (const [label, fn, cls] of [
        ["numeric rgb", "r93-bad-rgb.tsx", "bg-[rgb(255,0,0)]"],
        ["numeric oklch", "r93-bad-oklch.tsx", "bg-[oklch(0.6_0.2_240)]"],
        ["hex light-dark", "r93-bad-ld.tsx", "bg-[light-dark(#fff,#000)]"],
        ["named light-dark", "r93-bad-ld-named.tsx", "bg-[light-dark(red,blue)]"],
      ]) {
        const fp = join(r72Dir, fn);
        writeFileSync(fp, `export const Bad = () => <div className="${cls}" />;\n`);
        const res = runGate(checker, fp, { DSAF_MAX_TW_ARBITRARY: "0", DSAF_MAX_HARDCODED_COLORS: "0" });
        assert.equal(res.status, 1, `R93 A3-L1 flagged (${label}): ${res.stdout}`);
        assert.match(res.stdout, /twArbitrary=1\b/, `R93 A3-L1 flagged (${label}): expected twArbitrary=1, got ${res.stdout}`);
      }

      // Round 95 A3-M1: nested bracket Tailwind arbitrary colors (e.g. theme(colors.blue[500]))
      for (const [label, fn, cls, expStatus, expRe] of [
        ["nested grad hex-first", "r95-nest-1.tsx", "bg-[linear-gradient(#ff0000,theme(colors.blue[500]))]", 1, /twArbitrary=1\b/],
        ["nested grad theme-first", "r95-nest-2.tsx", "bg-[linear-gradient(theme(colors.blue[500]),#ff0000)]", 1, /twArbitrary=1\b/],
        ["nested theme only", "r95-nest-ok.tsx", "bg-[theme(colors.blue[500])]", 0, /twArbitrary=0\b/],
      ]) {
        const fp = join(r72Dir, fn);
        writeFileSync(fp, `export const X = () => <div className="${cls}" />;\n`);
        const res = runGate(checker, fp, { DSAF_MAX_TW_ARBITRARY: "0", DSAF_MAX_HARDCODED_COLORS: "0" });
        assert.equal(res.status, expStatus, `R95 A3-M1 (${label}): ${res.stdout}`);
        assert.match(res.stdout, expRe, `R95 A3-M1 (${label}): expected ${expRe}, got ${res.stdout}`);
      }

      // Round 95 A3-M3: numeric tpl interp vs dynamic Svelte quoted attr brace interp
      for (const [label, fn, src, expStatus, expRe] of [
        ["numeric rgb interp in tpl", "r95-num-tpl.tsx", "export const A = () => <div style={{ color: `rgb(${255}, 0, 0)` }} />;\n", 1, /styleColors=1\b/],
        ["dynamic svelte style attr", "r95-sv-dyn1.svelte", '<script>export let r;</script><div style="color: rgb({r}, 0, 0)">hi</div>\n', 0, /styleColors=0\b/],
        ["dynamic svelte style dir", "r95-sv-dyn2.svelte", '<script>export let r;</script><div style:color="rgb({r}, 0, 0)">hi</div>\n', 0, /styleColors=0\b/],
        ["numeric rgb svelte attr", "r95-sv-num.svelte", '<div style="color: rgb({255}, 0, 0)">hi</div>\n', 1, /styleColors=1\b/],
      ]) {
        const fp = join(r72Dir, fn);
        writeFileSync(fp, src);
        const res = runGate(checker, fp, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_TW_ARBITRARY: "0" });
        assert.equal(res.status, expStatus, `R95 A3-M3 (${label}): ${res.stdout}`);
        assert.match(res.stdout, expRe, `R95 A3-M3 (${label}): expected ${expRe}, got ${res.stdout}`);
      }

      // Round 98 A3-M2: bracket-bound [--name:value] inside @apply must not erase subsequent twArbitrary or !important findings
      for (const [label, fn, src, expStatus, expRe] of [
        ["css gap+important", "r98-gap.css", ".a { @apply [--gap:16px] p-[13px] bg-[#112233] !important; }\n", 1, /styleColors=0.*important=1.*twArbitrary=2\b/],
        ["css [--x:1px]:bg", "r98-varbg.css", ".a { @apply [--x:1px]:bg-[#112233]; }\n", 1, /styleColors=0.*twArbitrary=1\b/],
        ["css [--x:#hex] ok", "r98-hex-ok.css", ".a { @apply [--x:#112233]; }\n", 0, /styleColors=0.*important=0.*twArbitrary=0\b/],
        ["css multiline", "r98-multi.css", ".a {\n  @apply [--gap:16px]\n    p-[13px]\n    bg-[#112233] !important;\n}\n", 1, /important=1.*twArbitrary=2\b/],
        ["css nested bracket", "r98-nested.css", ".a { @apply [--bg:theme(colors.blue[500])] bg-[#112233]; }\n", 1, /twArbitrary=1\b/],
        ["html style", "r98-style.html", "<style>\n.a { @apply [--gap:16px] p-[13px] bg-[#112233] !important; }\n</style>\n", 1, /styleColors=0.*important=1.*twArbitrary=2\b/],
        ["jsx style", "r98-jsx.tsx", 'export const C = () => <style jsx>{`.a { @apply [--gap:16px] p-[13px] bg-[#112233] !important; }`}</style>;\n', 1, /styleColors=0.*important=1.*twArbitrary=2\b/],
        ["styled.div", "r98-styled.tsx", 'const Box = styled.div`@apply [--gap:16px] p-[13px] bg-[#112233] !important;`;\n', 1, /styleColors=0.*important=1.*twArbitrary=2\b/],
      ]) {
        const fp = join(r72Dir, fn);
        writeFileSync(fp, src);
        const res = runGate(checker, fp, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_TW_ARBITRARY: "0", DSAF_MAX_IMPORTANT: "0" });
        assert.equal(res.status, expStatus, `R98 A3-M2 (${label}): ${res.stdout}`);
        assert.match(res.stdout, expRe, `R98 A3-M2 (${label}): expected ${expRe}, got ${res.stdout}`);
      }

      // Round 99 A3-L1: case-insensitive Style= attribute matching in .vue templates (matching HTML and dsaf-hook)
      const r99VueFp = join(r72Dir, "r99-style-case.vue");
      writeFileSync(r99VueFp, '<template><div Style="color: #ff00aa !important">Hello</div></template>\n');
      const r99VueRes = runGate(checker, r99VueFp, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_IMPORTANT: "0" });
      assert.equal(r99VueRes.status, 1, `R99 A3-L1 vue Style=: ${r99VueRes.stdout}`);
      assert.match(r99VueRes.stdout, /styleColors=1\b.*important=1\b/, `R99 A3-L1 expected styleColors=1 and important=1, got ${r99VueRes.stdout}`);

      const r99TsxFp = join(r72Dir, "r99-jsx-prop.tsx");
      writeFileSync(r99TsxFp, 'export const Comp = () => <Card Style="color: #ff00aa !important">Hello</Card>;\n');
      const r99TsxRes = runGate(checker, r99TsxFp, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_IMPORTANT: "0" });
      assert.equal(r99TsxRes.status, 0, `R99 A3-L1 TSX PascalCase Style prop must stay case-sensitive: ${r99TsxRes.stdout}`);

      // Round 100 A3-M3: static & dynamic functional colors across '+' concatenation must match dsaf-hook parity
      for (const [label, fn, src, expStatus, expRe] of [
        ["split rgb str", "r100-split.tsx", 'export const X = () => <div style={{ color: "rgb(255, " + "0, 0)" }} />;\n', 1, /styleColors=1\b/],
        ["split hsl num", "r100-num.tsx", 'export const Y = () => <div style={{ color: "hsl(" + 210 + ", 50%, 50%)" }} />;\n', 1, /styleColors=1\b/],
        ["vue split rgb", "r100-vue.vue", '<template><div :style="{ color: \'rgb(255, \' + \'0, 0)\' }"></div></template>\n', 1, /styleColors=1\b/],
        ["partial alpha concat", "r100-alpha.tsx", 'export const A = ({ alpha }: any) => <div style={{ color: "rgba(255, 0, 0, " + alpha + ")" }} />;\n', 1, /styleColors=1\b/],
        ["quoted ternary concat", "r100-tern.tsx", 'export const T = ({ ok }: any) => <div style={{ color: "#112233" + (ok ? " !important" : "") }} />;\n', 1, /styleColors=1.*important=1\b/],
        ["dynamic rgb concat", "r100-dyn1.tsx", 'export const D1 = ({ r }: any) => <div style={{ color: "rgb(" + r + ", 0, 0)" }} />;\n', 0, /styleColors=0\b/],
        ["vue dynamic hsl concat", "r100-dyn2.vue", '<template><div :style="{ color: \'hsl(\' + h + \', 50%, 50%)\' }"></div></template>\n', 0, /styleColors=0\b/],
        ["dynamic oklch concat", "r100-dyn3.tsx", 'export const D3 = ({ l }: any) => <div style={{ color: "oklch(" + l + " 0.2 240)" }} />;\n', 0, /styleColors=0\b/],
      ]) {
        const fp = join(r72Dir, fn);
        writeFileSync(fp, src);
        const res = runGate(checker, fp, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_TW_ARBITRARY: "0", DSAF_MAX_IMPORTANT: "0" });
        assert.equal(res.status, expStatus, `R100 A3-M3 (${label}): ${res.stdout}`);
        assert.match(res.stdout, expRe, `R100 A3-M3 (${label}): expected ${expRe}, got ${res.stdout}`);
      }

      // Round 101 A3-H2 (skipOptionalTsGeneric brace/semicolon boundaries) & A3-M1 (@apply #id variant masking)
      for (const [label, fn, src, expStatus, expRe] of [
        ["css<{1>0}>", "r101-gen-css.tsx", "const Box = css<{ ok: 1 > 0 }>`color: #123456;`;\n", 1, /styleColors=1\b/],
        ["cn<{1>0}>", "r101-gen-cn.tsx", 'const cls = cn<{ ok: 1 > 0 }>("bg-[#123456]");\n', 1, /twArbitrary=1\b/],
        ["css < cmp ;", "r101-cmp-css.tsx", "const a = css < 1;\nconst b = x > (`color: #123456;`);\n", 0, /styleColors=0\b/],
        ["cn < cmp ;", "r101-cmp-cn.tsx", 'const c = cn < 1;\nconst d = y > ("bg-[#123456]");\n', 0, /twArbitrary=0\b/],
        ["css @apply #id variant", "r101-apply-id.css", ".card { @apply [&>#bad]:p-4 has-[#bad]:flex [&>#dad]:block; }\n", 0, /styleColors=0\b/],
        ["vue style @apply #id", "r101-apply-id.vue", "<template><div/></template>\n<style>.card { @apply [&>#bad]:p-4; }</style>\n", 0, /styleColors=0\b/],
        ["css real #bad + @apply #id", "r101-apply-real.css", ".card { color: #bad; @apply [&>#bad]:p-4; }\n", 1, /styleColors=1\b/],
      ]) {
        const fp = join(r72Dir, fn);
        writeFileSync(fp, src);
        const res = runGate(checker, fp, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_TW_ARBITRARY: "0", DSAF_MAX_IMPORTANT: "0" });
        assert.equal(res.status, expStatus, `R101 (${label}): ${res.stdout}`);
        assert.match(res.stdout, expRe, `R101 (${label}): expected ${expRe}, got ${res.stdout}`);
      }

      // Round 102 A3-M1 (quoted concat inside JS expr), A3-M2 (mixed literal + var(--*) ternary), A3-L1 (JS \u/\x escapes in className)
      for (const [label, fn, src, expStatus, expRe] of [
        ["M1 tsx rgb quoted ternary concat", "r102-m1-rgb.tsx", 'export const A = ({ ok, tok }: any) => <div style={{ color: "rgb(" + (ok ? "255, 0, 0" : tok) + ")" }} />;\n', 1, /styleColors=1\b/],
        ["M1 css fn oklch quoted ternary concat", "r102-m1-oklch.tsx", 'export const s = css({ color: "oklch(" + (ok ? "0.7 0.2 120" : tok) + ")" });\n', 1, /styleColors=1\b/],
        ["M1 vue :style quoted ternary concat", "r102-m1-vue.vue", '<template><div :style="{ color: \'hsl(\' + (ok ? \'120, 100%, 50%\' : tok) + \')\' }"></div></template>\n', 1, /styleColors=1\b/],
        ["M1 svelte style:color quoted ternary concat", "r102-m1-svelte.svelte", '<div style:color={"rgb(" + (ok ? "255, 0, 0" : tok) + ")"}>x</div>\n', 1, /styleColors=1\b/],
        ["M1 negative var/tok concat", "r102-m1-ok.tsx", 'export const Ok = ({ ok, tok }: any) => <div style={{ color: "rgb(" + (ok ? "var(--a)" : tok) + ")" }} />;\n', 0, /styleColors=0\b/],
        ["M2 tpl rgb mixed literal/var", "r102-m2-rgb.tsx", 'export const A = ({ x }: any) => <div style={{ color: `rgb(${x ? "255, 0, 0" : "var(--a)"})` }} />;\n', 1, /styleColors=1\b/],
        ["M2 tpl oklch mixed literal/var", "r102-m2-oklch.tsx", 'export const B = ({ x }: any) => <div style={{ color: `oklch(${x ? "0.7 0.2 120" : "var(--a)"})` }} />;\n', 1, /styleColors=1\b/],
        ["M2 negative both var", "r102-m2-ok1.tsx", 'export const Ok1 = ({ x }: any) => <div style={{ color: `rgb(${x ? "var(--a)" : "var(--b)"})` }} />;\n', 0, /styleColors=0\b/],
        ["M2 negative rgba(var(--rgb), alpha)", "r102-m2-ok2.tsx", 'export const Ok2 = ({ ok }: any) => <div style={{ color: `rgba(var(--rgb), ${ok ? "0.5" : "var(--a)"})` }} />;\n', 0, /styleColors=0\b/],
        ["L1 \\u0020 className p-[13px]", "r102-l1-a.tsx", 'export const L1a = () => <div className={"\\u0020outline-none \\u0020p-[13px]"} />;\n', 1, /twArbitrary=1\b/],
        ["L1 \\x20 \\u002d \\u{20} + no color double-count", "r102-l1-b.tsx", 'export const L1b = () => <div className={"\\x20p\\u002d[13px] \\u{20}bg\\u002d[#ff00aa]"} />;\n', 1, /styleColors=0.*twArbitrary=2|twArbitrary=2.*styleColors=0/],
      ]) {
        const fp = join(r72Dir, fn);
        writeFileSync(fp, src);
        const res = runGate(checker, fp, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_TW_ARBITRARY: "0", DSAF_MAX_IMPORTANT: "0" });
        assert.equal(res.status, expStatus, `R102 (${label}): ${res.stdout}`);
        assert.match(res.stdout, expRe, `R102 (${label}): expected ${expRe}, got ${res.stdout}`);
      }

      // Round 104 A3-M3: nested bracket #id selector variants inside SVG className & CSS @apply must mask cleanly
      for (const [label, fn, src, expStatus, env, expRe] of [
        [
          "svg nested #id variant",
          "r104-svg-nested.tsx",
          'export const S = () => <svg className="[&[data-open]#bad]:opacity-50 has-[[data-open]#bad]:opacity-50 [&:has(>a[data-x]):is(#bad)]:opacity-50" viewBox="0 0 24 24" />;\n',
          0,
          { DSAF_MAX_SVG_COLORS: "0" },
          /svgColors=0\b/,
        ],
        [
          "svg nested #id + real fill=#bad",
          "r104-svg-real.tsx",
          'export const S2 = () => <svg className="[&[data-open]#bad]:opacity-50" fill="#bad" viewBox="0 0 24 24" />;\n',
          1,
          { DSAF_MAX_SVG_COLORS: "0" },
          /svgColors=1\b/,
        ],
        [
          "css nested @apply #id variant",
          "r104-css-nested.css",
          ".c { @apply [&[data-open]#bad]:opacity-50 has-[[data-open]#bad]:opacity-50 [&:has(>a[data-x]):is(#bad)]:opacity-50; }\n",
          0,
          { DSAF_MAX_HARDCODED_COLORS: "0" },
          /styleColors=0\b/,
        ],
        [
          "vue <style> nested @apply #id variant",
          "r104-vue-nested.vue",
          "<template><div /></template>\n<style>.c { @apply [&[data-open]#bad]:opacity-50 has-[[data-open]#bad]:opacity-50; }</style>\n",
          0,
          { DSAF_MAX_HARDCODED_COLORS: "0" },
          /styleColors=0\b/,
        ],
      ]) {
        const fp = join(r72Dir, fn);
        writeFileSync(fp, src);
        const res = runGate(checker, fp, env);
        assert.equal(res.status, expStatus, `R104 (${label}): ${res.stdout}`);
        assert.match(res.stdout, expRe, `R104 (${label}): expected ${expRe}, got ${res.stdout}`);
      }

      // Round 105 A3-H1 (large JSX open tag O(N) performance & multiline attr quote parity), A3-M3 (JS LineContinuation), A3-L1 (tokenized SVG utility)
      const dosFp = join(r72Dir, "r105-dos.tsx");
      writeFileSync(dosFp, `export const Huge = () => <div ${'a="1" '.repeat(1200)}/>;\n`);
      const dosT0 = performance.now();
      const dosRes = runGate(checker, dosFp, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_TW_ARBITRARY: "0" });
      const dosMs = performance.now() - dosT0;
      assert.equal(dosRes.status, 0, `R105 A3-H1 DoS repro failed: ${dosRes.stdout}`);
      assert.ok(dosMs < budgetMs(15000), `R105 A3-H1 expected linear time (< 15000ms incl. spawn), took ${dosMs.toFixed(1)}ms`);

      for (const [label, fn, src, expStatus, env, expRe] of [
        [
          "large open tag multiline attr bypass",
          "r105-huge-attr.tsx",
          `<div data-x={"${"x".repeat(2500)}"}\n  title="foo\n// hello"\n  className="p-[13px]"\n  style={{ color: "#112233" }} />\n`,
          1,
          { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_TW_ARBITRARY: "0" },
          /styleColors=1.*twArbitrary=1|twArbitrary=1.*styleColors=1/,
        ],
        [
          "line-cont className twArb",
          "r105-lc-tw.tsx",
          'export const A = () => <div className={"bg-[\\\n#112233]"} />;\n',
          1,
          { DSAF_MAX_TW_ARBITRARY: "0" },
          /twArbitrary=1\b/,
        ],
        [
          "line-cont style color",
          "r105-lc-col.tsx",
          'export const B = () => <div style={{ color: "#1\\\n12233" }} />;\n',
          1,
          { DSAF_MAX_HARDCODED_COLORS: "0" },
          /styleColors=1\b/,
        ],
        [
          "line-cont !important",
          "r105-lc-imp.tsx",
          'export const C = () => <div style={{ color: "var(--a) !impor\\\ntant" }} />;\n',
          1,
          { DSAF_MAX_IMPORTANT: "0" },
          /important=1\b/,
        ],
        [
          "line-cont svg className twArb without false svgColors",
          "r105-lc-svg-tw.tsx",
          'export const D = () => <svg className={"bg-[\\\n#112233]"} viewBox="0 0 24 24"><path d="M0 0" /></svg>;\n',
          1,
          { DSAF_MAX_TW_ARBITRARY: "0", DSAF_MAX_SVG_COLORS: "0" },
          /twArbitrary=1.*svgColors=0|svgColors=0.*twArbitrary=1/,
        ],
        [
          "tokenized TW fill-[var(--c,#112233)] on <svg>",
          "r105-svg-tok.tsx",
          'export const E = () => <svg className="fill-[var(--c,#112233)]"><path d="M0 0" /></svg>;\n',
          0,
          { DSAF_MAX_SVG_COLORS: "0" },
          /svgColors=0\b/,
        ],
      ]) {
        const fp = join(r72Dir, fn);
        writeFileSync(fp, src);
        const res = runGate(checker, fp, env);
        assert.equal(res.status, expStatus, `R105 (${label}): ${res.stdout}`);
        assert.match(res.stdout, expRe, `R105 (${label}): expected ${expRe}, got ${res.stdout}`);
      }

      // Round 106 A3-5 (nested functional colors inside waived-hex color-mix/light-dark) & LineContinuation line number parity
      for (const [label, fn, src, expStatus, env, expRe] of [
        [
          "color-mix waived hex + unwaived rgb",
          "r106-cmix-rgb.css",
          ".x {\n  color: color-mix(in srgb,\n    #111111, /* dsaf-ignore dsaf/hardcoded-color -- brand mix edge contrast */\n    rgb(1, 2, 3)\n  );\n}\n",
          1,
          { DSAF_MAX_HARDCODED_COLORS: "0" },
          /styleColors=1\b/,
        ],
        [
          "light-dark waived hex + unwaived rgb",
          "r106-ld-rgb.css",
          ".x {\n  color: light-dark(\n    #111111, /* dsaf-ignore dsaf/hardcoded-color -- brand mix edge contrast */\n    rgb(1, 2, 3)\n  );\n}\n",
          1,
          { DSAF_MAX_HARDCODED_COLORS: "0" },
          /styleColors=1\b/,
        ],
        [
          "color-mix waived hex + tokenized var fallback",
          "r106-cmix-var-tok.css",
          ".x {\n  color: color-mix(in srgb,\n    #111111, /* dsaf-ignore dsaf/hardcoded-color -- brand mix edge contrast */\n    var(--accent, rgb(1, 2, 3))\n  );\n}\n",
          0,
          { DSAF_MAX_HARDCODED_COLORS: "0" },
          /styleColors=0\b/,
        ],
        [
          "nested color-mix + light-dark waived hexes + unwaived oklch",
          "r106-nested-oklch.css",
          ".x {\n  color: color-mix(in srgb,\n    #111111, /* dsaf-ignore dsaf/hardcoded-color -- brand mix edge contrast */\n    light-dark(\n      #222222, /* dsaf-ignore dsaf/hardcoded-color -- secondary mix contrast */\n      oklch(0.6 0.2 250)\n    )\n  );\n}\n",
          1,
          { DSAF_MAX_HARDCODED_COLORS: "0" },
          /styleColors=1\b/,
        ],
        [
          "line-cont p-[12px] waived on line 2 passes",
          "r106-lc-pass.tsx",
          'export const A = () => (\n  <div className={"text-sm \\\n    p-[12px]"} /> // dsaf-ignore dsaf/tailwind-arbitrary -- approved legacy spacing override\n);\n',
          0,
          { DSAF_MAX_TW_ARBITRARY: "0" },
          /twArbitrary=0\b/,
        ],
        [
          "line-cont p-[12px] waived on line 1 fails",
          "r106-lc-fail.tsx",
          'export const A = () => (\n  // dsaf-ignore dsaf/tailwind-arbitrary -- approved legacy spacing override\n  <div className={"text-sm \\\n    p-[12px]"} />\n);\n',
          1,
          { DSAF_MAX_TW_ARBITRARY: "0" },
          /twArbitrary=1\b/,
        ],
      ]) {
        const fp = join(r72Dir, fn);
        writeFileSync(fp, src);
        const res = runGate(checker, fp, env);
        assert.equal(res.status, expStatus, `R106 (${label}): ${res.stdout}`);
        assert.match(res.stdout, expRe, `R106 (${label}): expected ${expRe}, got ${res.stdout}`);
      }

      // Round 107 A3-1 (scanFnSlice recursive baseOff must be baseOff + openIdx + 1, not absIdx + openIdx + 1)
      for (const [label, fn, src, expStatus, env, expRe] of [
        [
          "nested light-dark after long selector must not double-count",
          "r107-nested-ld.css",
          ".very-long-selector-class-name { color: light-dark(#111111, light-dark(#222222, #333333)); }\n",
          1,
          { DSAF_MAX_HARDCODED_COLORS: "0" },
          /styleColors=3\b/,
        ],
        [
          "color-mix waived nested rgb with non-zero fm.index",
          "r107-cmix-waive.css",
          [
            ".selector-on-line-1 {",
            "  color: color-mix(in srgb,",
            "    /* dsaf-ignore dsaf/hardcoded-color -- brand fallback stop approved */",
            "    rgb(10, 20, 30) 50%,",
            "    #ff0000);",
            "}",
          ].join("\n") + "\n",
          1,
          { DSAF_MAX_HARDCODED_COLORS: "0" },
          /styleColors=1\b/,
        ],
      ]) {
        const fp = join(r72Dir, fn);
        writeFileSync(fp, src);
        const res = runGate(checker, fp, env);
        assert.equal(res.status, expStatus, `R107 (${label}): ${res.stdout}`);
        assert.match(res.stdout, expRe, `R107 (${label}): expected ${expRe}, got ${res.stdout}`);
      }

      // Round 108 (Area 3: unified template/JSX stack in findBalancedDelimEnd + allowJsx in Tailwind expr extraction)
      for (const [label, fn, src, expStatus, env, checks] of [
        [
          "template interpolation containing JSX child expr {y} inside className",
          "r108-tpl-jsx-tw.tsx",
          'export const A = () => <div className={`bg-[#111111] ${cond ? <span>{y}</span> : "text-[#222222]"}`} />;\n',
          1,
          { DSAF_MAX_TW_ARBITRARY: "0" },
          [/twArbitrary=2\b/],
        ],
        [
          "template interpolation containing JSX child expr {y} before style",
          "r108-tpl-jsx-style.tsx",
          'export const A = () => <div title={`x ${cond ? <span>{y}</span> : ""}`} style={{ color: "#ff0000" }} />;\n',
          1,
          { DSAF_MAX_HARDCODED_COLORS: "0" },
          [/styleColors=1\b/, /swatchColors=0\b/],
        ],
        [
          "nested JSX non-class attribute inside className expr must not false-positive",
          "r108-nested-title.tsx",
          'export const A = () => <div className={cond ? <span title="bg-[#ff0000]" /> : "p-2"} />;\n',
          0,
          { DSAF_MAX_TW_ARBITRARY: "0" },
          [/twArbitrary=0\b/],
        ],
        [
          "nested JSX className inside className expr must count once",
          "r108-nested-cls.tsx",
          'export const A = () => <div className={cond ? <span className="bg-[#ff0000]" /> : "p-2"} />;\n',
          1,
          { DSAF_MAX_TW_ARBITRARY: "0" },
          [/twArbitrary=1\b/],
        ],
        [
          "nested JSX style inside className expr must stay in styleColors and fallback TW preserved",
          "r108-nested-style.tsx",
          'export const A = () => <div className={cond ? <span style={{ color: "#ff0000" }} title="bg-[#00ff00]" /> : "bg-[#111111]"} />;\n',
          1,
          { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_TW_ARBITRARY: "0" },
          [/styleColors=1\b/, /twArbitrary=1\b/],
        ],
        [
          "astro nested class inside braced class expr must count once",
          "r108-nested.astro",
          '<div class={cond ? <span class="bg-[#ff0000]" /> : "p-2"} />\n',
          1,
          { DSAF_MAX_TW_ARBITRARY: "0" },
          [/twArbitrary=1\b/],
        ],
      ]) {
        const fp = join(r72Dir, fn);
        writeFileSync(fp, src);
        const res = runGate(checker, fp, env);
        assert.equal(res.status, expStatus, `R108 (${label}): ${res.stdout}`);
        for (const expRe of checks) {
          assert.match(res.stdout, expRe, `R108 (${label}): expected ${expRe}, got ${res.stdout}`);
        }
      }

      // Round 110 (Area 3: identity-escaped Tailwind utilities in maskTwInRemainder + \b/\0 controls)
      for (const [label, fn, src, expStatus, env, checks] of [
        [
          "identity-escaped Tailwind arbitrary color on <svg> must be masked out of svgColors",
          "r110-id-esc.tsx",
          '<svg className={"bg\\-[#ff0000]"} />\n',
          1,
          { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_TW_ARBITRARY: "0" },
          [/twArbitrary=1\b/, /svgColors=0\b/],
        ],
        [
          "mixed identity-escaped + hex-escaped Tailwind arbitrary color on <svg>",
          "r110-id-esc-hex.tsx",
          '<svg className={"bg\\-[#ff0000]\\x20text-white"} />\n',
          1,
          { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_TW_ARBITRARY: "0" },
          [/twArbitrary=1\b/, /svgColors=0\b/],
        ],
        [
          "backspace \\b escape must not trigger false positive twArbitrary",
          "r110-esc-b.tsx",
          '<svg className={"\\bg-[#ff0000]"} />\n',
          0,
          { DSAF_MAX_TW_ARBITRARY: "0" },
          [/twArbitrary=0\b/],
        ],
      ]) {
        const fp = join(r72Dir, fn);
        writeFileSync(fp, src);
        const res = runGate(checker, fp, env);
        assert.equal(res.status, expStatus, `R110 (${label}): ${res.stdout}`);
        for (const expRe of checks) {
          assert.match(res.stdout, expRe, `R110 (${label}): expected ${expRe}, got ${res.stdout}`);
        }
      }

      // Round 113 (Area 3: CSS /* dsaf-ignore */ waivers in quoted CSS strings across JSX/SFC contexts)
      for (const [label, fn, src, expStatus, checks] of [
        [
          "<style jsx>{\"...\"} quoted CSS waiver",
          "r113-style-jsx-str.tsx",
          'export const P = () => <style jsx>{"/* dsaf-ignore dsaf/hardcoded-color -- inline pdf canvas fallback */ .a { color: #ff00aa; }"}</style>;\n',
          0,
          [/styleColors=0\b/],
        ],
        [
          "<style jsx>{cond ? \"...\" : \"\"} conditional CSS string waiver",
          "r113-style-jsx-cond.tsx",
          'export const P = ({ cond }: any) => <style jsx>{cond ? "/* dsaf-ignore dsaf/hardcoded-color -- conditional pdf canvas fallback */ .a { color: #ff00aa; }" : ""}</style>;\n',
          0,
          [/styleColors=0\b/],
        ],
        [
          "dangerouslySetInnerHTML single string literal waiver",
          "r113-danger-str.tsx",
          'export const P = () => <style dangerouslySetInnerHTML={{ __html: "/* dsaf-ignore dsaf/hardcoded-color -- ssr pdf canvas fallback */ .a { color: #ff00aa; }" }} />;\n',
          0,
          [/styleColors=0\b/],
        ],
        [
          "dangerouslySetInnerHTML conditional string literal waiver",
          "r113-danger-cond.tsx",
          'export const P = ({ cond }: any) => <style dangerouslySetInnerHTML={{ __html: cond ? "/* dsaf-ignore dsaf/hardcoded-color -- ssr cond pdf fallback */ .a { color: #ff00aa; }" : "" }} />;\n',
          0,
          [/styleColors=0\b/],
        ],
        [
          "css(\"...\") call quoted string waiver",
          "r113-css-call-str.tsx",
          'export const A = css("/* dsaf-ignore dsaf/hardcoded-color -- pdf export fallback color */ color: #ff00aa;");\n',
          0,
          [/styleColors=0\b/],
        ],
        [
          "<div css={\"...\"} /> quoted string waiver",
          "r113-css-attr-str.tsx",
          'export const B = () => <div css={"/* dsaf-ignore dsaf/hardcoded-color -- inline css attr fallback */ color: #ff00aa;"} />;\n',
          0,
          [/styleColors=0\b/],
        ],
        [
          "Vue :style=\"'...'\" bound CSS string waiver",
          "R113VueStr.vue",
          '<template><div :style="\'/* dsaf-ignore dsaf/hardcoded-color -- vue bound css string fallback */ color: #ff00aa;\'" /></template>\n',
          0,
          [/styleColors=0\b/],
        ],
        [
          "neg: styled.div({ color: \"/* dsaf-ignore ... */ #ff00aa\" }) must NOT waive",
          "r113-neg-styled-obj.tsx",
          'export const Obj1 = styled.div({ color: "/* dsaf-ignore dsaf/hardcoded-color -- invalid object prop waiver */ #ff00aa" });\n',
          1,
          [/styleColors=1\b/],
        ],
        [
          "neg: <div style={{ color: \"/* dsaf-ignore ... */ #ff00aa\" }} /> must NOT waive",
          "r113-neg-jsx-obj.tsx",
          'export const Obj2 = () => <div style={{ color: "/* dsaf-ignore dsaf/hardcoded-color -- invalid inline obj waiver */ #ff00aa" }} />;\n',
          1,
          [/styleColors=1\b/],
        ],
        [
          "neg: Vue :style=\"{ color: '...' }\" must NOT waive",
          "R113VueObj.vue",
          '<template><div :style="{ color: \'/* dsaf-ignore dsaf/hardcoded-color -- invalid vue obj prop waiver */ #ff00aa\' }" /></template>\n',
          1,
          [/styleColors=1\b/],
        ],
      ]) {
        const fp = join(r72Dir, fn);
        writeFileSync(fp, src);
        const res = runGate(checker, fp, { DSAF_MAX_HARDCODED_COLORS: "0" });
        assert.equal(res.status, expStatus, `R113 (${label}): ${res.stdout}`);
        for (const expRe of checks) {
          assert.match(res.stdout, expRe, `R113 (${label}): expected ${expRe}, got ${res.stdout}`);
        }
      }

      // Round 114 (Area 3: inline multiline dsaf-ignore spans must waive [d.line .. d.endLine])
      for (const [label, fn, src, env, expStatus, checks] of [
        [
          "CSS inline multiline directive waives closing line",
          "r114-css-closing.css",
          ".a { /* dsaf-ignore dsaf/hardcoded-color --\n  brand tint override */ color: #123456; }\n",
          { DSAF_MAX_HARDCODED_COLORS: "0" },
          0,
          [/styleColors=0\b/],
        ],
        [
          "CSS inline multiline directive waives both opening and closing lines",
          "r114-css-both.css",
          ".a { color: #111; /* dsaf-ignore dsaf/hardcoded-color --\n  brand tint override */ border-color: #222; }\n",
          { DSAF_MAX_HARDCODED_COLORS: "0" },
          0,
          [/styleColors=0\b/],
        ],
        [
          "TSX inline style multiline directive waives closing line",
          "r114-tsx-style.tsx",
          'export const X = () => <div style={{ /* dsaf-ignore dsaf/hardcoded-color --\n  custom brand tint required */ color: "#123456" }} />;\n',
          { DSAF_MAX_HARDCODED_COLORS: "0" },
          0,
          [/styleColors=0\b/],
        ],
        [
          "HTML inline multiline directive waives opening and closing lines",
          "r114-html-both.html",
          '<div class="w-[123px]" /><!-- dsaf-ignore dsaf/tailwind-arbitrary --\n  custom layout spacing override --><span class="h-[45px]" />\n',
          { DSAF_MAX_TW_ARBITRARY: "0" },
          0,
          [/twArbitrary=0\b/],
        ],
        [
          "Deferred CSS template string multiline directive waives closing line",
          "r114-styled-tpl.tsx",
          'import styled from "styled-components";\nexport const C = styled.div`.a { /* dsaf-ignore dsaf/hardcoded-color --\n  legacy chart theme override */ color: #123456; }`;\n',
          { DSAF_MAX_HARDCODED_COLORS: "0" },
          0,
          [/styleColors=0\b/],
        ],
        [
          "neg: line AFTER inline multiline directive must NOT be waived",
          "r114-neg-after.css",
          ".a { /* dsaf-ignore dsaf/hardcoded-color --\n  brand tint override */ color: #123456; }\n.b { color: #abcdef; }\n",
          { DSAF_MAX_HARDCODED_COLORS: "0" },
          1,
          [/styleColors=1\b/],
        ],
      ]) {
        const fp = join(r72Dir, fn);
        writeFileSync(fp, src);
        const res = runGate(checker, fp, env);
        assert.equal(res.status, expStatus, `R114 (${label}): ${res.stdout}`);
        for (const expRe of checks) {
          assert.match(res.stdout, expRe, `R114 (${label}): expected ${expRe}, got ${res.stdout}`);
        }
      }

      // Round 142 (Area 3: generated walk() must skip symlinks resolving into hidden dot-directories)
      {
        const symProj = join(scratch, "r142-dot-symlink");
        mkdirSync(join(symProj, ".hidden", "sub"), { recursive: true });
        mkdirSync(join(symProj, "src"), { recursive: true });
        writeFileSync(join(symProj, ".hidden", "bad.css"), ".bad { color: #ff00aa; }\n");
        writeFileSync(join(symProj, ".hidden", "sub", "deep.css"), ".deep { color: #123456; }\n");
        writeFileSync(join(symProj, "src", "ok.css"), ".ok { color: var(--brand); }\n");
        const symDirOk =
          trySymlink("../.hidden", join(symProj, "src", "link"), "dir") &&
          trySymlink("../.hidden/sub", join(symProj, "src", "sub"), "dir");
        const symFileOk = trySymlink("../.hidden/bad.css", join(symProj, "src", "alias.css"), "file");
        if (symDirOk || symFileOk) {
          const okRes = runGate(checker, symProj, { DSAF_MAX_HARDCODED_COLORS: "0" });
          assert.equal(okRes.status, 0, `R142 symlink dot-dir must be skipped: ${okRes.stdout}`);
          assert.match(okRes.stdout, /styleColors=0\b/, `R142 expected styleColors=0: ${okRes.stdout}`);
          writeFileSync(join(symProj, "src", "real-bad.css"), ".real { color: #ff00aa; }\n");
          const badRes = runGate(checker, symProj, { DSAF_MAX_HARDCODED_COLORS: "0" });
          assert.equal(badRes.status, 1, `R142 real src file must still fail: ${badRes.stdout}`);
          assert.match(badRes.stdout, /styleColors=1\b/, `R142 expected styleColors=1: ${badRes.stdout}`);
        }
      }

      // Round 143 (Area 3: excluded dir symlinks must not poison seenDirs and skip canonical src/)
      {
        const shadowProj = join(scratch, "r143-excluded-symlink-shadow");
        mkdirSync(join(shadowProj, "src"), { recursive: true });
        writeFileSync(join(shadowProj, "src", "App.tsx"), 'export const App = () => <div style={{ color: "#ff00aa" }} />;\n');
        const symlinkOk =
          trySymlink("src", join(shadowProj, "examples"), "dir") &&
          trySymlink("src", join(shadowProj, "demos"), "dir");
        if (symlinkOk) {
          const resShadow = runGate(checker, shadowProj, { DSAF_MAX_HARDCODED_COLORS: "0" });
          assert.equal(resShadow.status, 1, `R143 canonical src/ must not be skipped behind examples->src symlink: ${resShadow.stdout}`);
          assert.match(resShadow.stdout, /styleColors=1\b/, `R143 expected styleColors=1: ${resShadow.stdout}`);
        }
      }

      // Round 145 (Area 3: generated walk() must deduplicate file symlinks & prioritize canonical files)
      {
        const dedupeProj = join(scratch, "r145-sym-file-dedupe");
        mkdirSync(join(dedupeProj, "src"), { recursive: true });
        writeFileSync(join(dedupeProj, "src", "bad.css"), ".a { color: #ff0000; }\n");
        const symDirOk = trySymlink("src", join(dedupeProj, "a-dir-alias"), "dir");
        const symFileOk =
          trySymlink("bad.css", join(dedupeProj, "src", "a-alias.css"), "file") &&
          trySymlink("src/bad.css", join(dedupeProj, "a-root-alias.css"), "file");
        if (symDirOk || symFileOk) {
          const okRes = runGate(checker, dedupeProj, { DSAF_MAX_HARDCODED_COLORS: "1" });
          assert.equal(okRes.status, 0, `R145 symlink file dedupe expected pass with max=1: ${okRes.stdout}`);
          assert.match(okRes.stdout, /styleColors=1\b/, `R145 expected styleColors=1: ${okRes.stdout}`);
          const failRes = runGate(checker, dedupeProj, { DSAF_MAX_HARDCODED_COLORS: "0" });
          assert.equal(failRes.status, 1, `R145 canonical bad.css must fail max=0: ${failRes.stdout}`);
          assert.match(failRes.stdout, /styleColors=1\b/, `R145 expected styleColors=1: ${failRes.stdout}`);
        }
      }
      // Round 149: unclosed /* inside <style> in findStyleTagClose & CSS EOF unclosed /* in stripComments
      {
        const htmlBad = join(scratch, "r149-unclosed-style.html");
        writeFileSync(
          htmlBad,
          "<style>\n.bad { @apply p-[13px]; color: #ff00aa !important; }\n/* unclosed comment\n</style>\n<div style=\"color: #123456\">ok</div>\n"
        );
        const resHtml = runGate(checker, htmlBad, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_IMPORTANT: "0" });
        assert.equal(resHtml.status, 1, `R149 html unclosed /* expected fail: ${resHtml.stdout}`);
        assert.match(resHtml.stdout, /styleColors=2 \(max \d+\), important=1 \(max \d+\), twArbitrary=1 \(max \d+\)/, `R149 html counts: ${resHtml.stdout}`);

        const vueBad = join(scratch, "r149-unclosed-style.vue");
        writeFileSync(
          vueBad,
          "<template><div style=\"color: #123456\">ok</div></template>\n<style>\n.bad { @apply p-[13px]; color: #ff00aa !important; }\n/* unclosed comment\n</style>\n"
        );
        const resVue = runGate(checker, vueBad, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_IMPORTANT: "0" });
        assert.equal(resVue.status, 1, `R149 vue unclosed /* expected fail: ${resVue.stdout}`);
        assert.match(resVue.stdout, /styleColors=2 \(max \d+\), important=1 \(max \d+\), twArbitrary=1 \(max \d+\)/, `R149 vue counts: ${resVue.stdout}`);

        const twoStyles = join(scratch, "r149-two-styles.html");
        writeFileSync(
          twoStyles,
          "<style>\n.bad { color: #ff00aa !important; }\n/* unclosed in first\n</style>\n<style>/* closed */ .ok { color: var(--fg); }</style>\n"
        );
        const resTwo = runGate(checker, twoStyles, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_IMPORTANT: "0" });
        assert.equal(resTwo.status, 1, `R149 two <style> expected fail: ${resTwo.stdout}`);
        assert.match(resTwo.stdout, /styleColors=1 \(max \d+\), important=1 \(max \d+\)/, `R149 two <style> counts: ${resTwo.stdout}`);

        const cssEofCmt = join(scratch, "r149-eof-comment.css");
        writeFileSync(
          cssEofCmt,
          ".ok { color: var(--ink); }\n/* unclosed note\n.card { @apply bg-[#ff00aa]; color: #112233 !important; }\n"
        );
        const resCss = runGate(checker, cssEofCmt, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_IMPORTANT: "0" });
        assert.equal(resCss.status, 0, `R149 CSS EOF unclosed /* expected pass: ${resCss.stdout}`);
        assert.match(resCss.stdout, /styleColors=0 \(max 0\), important=0 \(max 0\), twArbitrary=0 \(max 0\)/, `R149 CSS EOF counts: ${resCss.stdout}`);
      }

      // Round 153: unspaced #hex in Tailwind arbitrary brackets and conditional var(--*)#hex branches
      {
        const twDir1 = join(scratch, "r153-tw1");
        mkdirSync(twDir1, { recursive: true });
        writeFileSync(join(twDir1, "A.tsx"), 'export const A = () => <div className="border-[1px_solid#ff0000]" />;\n');
        const r1 = runGate(checker, twDir1, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_TW_ARBITRARY: "0" });
        assert.equal(r1.status, 1, `R153 border-[1px_solid#ff0000] expected fail: ${r1.stdout}`);
        assert.match(r1.stdout, /styleColors=0 \(max 0\), important=0 \(max 0\), twArbitrary=1 \(max 0\)/, `R153 tw1 counts: ${r1.stdout}`);

        const twDir2 = join(scratch, "r153-tw2");
        mkdirSync(twDir2, { recursive: true });
        writeFileSync(join(twDir2, "X.tsx"), 'export const X = () => <div className="bg-[color-mix(in_srgb,var(--a),50%#ff0000)]" />;\n');
        const r2 = runGate(checker, twDir2, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_TW_ARBITRARY: "0" });
        assert.equal(r2.status, 1, `R153 50%#ff0000 in arbitrary color-mix expected fail: ${r2.stdout}`);
        assert.match(r2.stdout, /styleColors=0 \(max 0\), important=0 \(max 0\), twArbitrary=1 \(max 0\)/, `R153 tw2 counts: ${r2.stdout}`);

        const cssApply = join(scratch, "r153-apply.css");
        writeFileSync(cssApply, ".a { @apply border-[1px_solid#ff0000]; }\n");
        const r3 = runGate(checker, cssApply, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_TW_ARBITRARY: "0" });
        assert.equal(r3.status, 1, `R153 @apply border-[1px_solid#ff0000] expected fail: ${r3.stdout}`);
        assert.match(r3.stdout, /styleColors=0 \(max 0\), important=0 \(max 0\), twArbitrary=1 \(max 0\)/, `R153 @apply counts: ${r3.stdout}`);

        const condStyleDir = join(scratch, "r153-cond-style");
        mkdirSync(condStyleDir, { recursive: true });
        writeFileSync(
          join(condStyleDir, "B.tsx"),
          [
            "export const B = ({ ok }: any) => (",
            "  <>",
            '    <div style={{ border: "1px solid " + (ok ? "var(--b)" : "var(--a)#ff0000") }} />',
            '    <div style={{ border: `1px solid ${ok ? "var(--a)#ff0000" : "1px"}` }} />',
            "  </>",
            ");",
          ].join("\n") + "\n"
        );
        const r4 = runGate(checker, condStyleDir, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_TW_ARBITRARY: "0" });
        assert.equal(r4.status, 1, `R153 conditional var(--a)#ff0000 branches expected fail: ${r4.stdout}`);
        assert.match(r4.stdout, /styleColors=2 \(max 0\)/, `R153 cond style counts: ${r4.stdout}`);

        const okDir = join(scratch, "r153-neg-ok");
        mkdirSync(okDir, { recursive: true });
        writeFileSync(
          join(okDir, "Ok.tsx"),
          [
            'export const Ok = ({ ok }: any) => (',
            '  <div className="bg-[color-mix(in_srgb,var(--a),50%_var(--b))]" style={{ border: "1px solid " + (ok ? "var(--b)" : "var(--a)") }} />',
            ");",
          ].join("\n") + "\n"
        );
        const r5 = runGate(checker, okDir, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_TW_ARBITRARY: "0" });
        assert.equal(r5.status, 0, `R153 tokenized controls expected pass: ${r5.stdout}`);
        assert.match(r5.stdout, /styleColors=0 \(max 0\), important=0 \(max 0\), twArbitrary=0 \(max 0\)/, `R153 neg counts: ${r5.stdout}`);
      }

      // Round 154: preserve var(--*) inside sibling color functions when recursing color-mix / light-dark
      {
        const r154a = join(scratch, "r154-a.css");
        writeFileSync(r154a, ".a { color: light-dark(rgb(var(--a) / 0.5), #ff0000); }\n");
        const gr1a = runGate(checker, r154a, { DSAF_MAX_HARDCODED_COLORS: "0" });
        assert.equal(gr1a.status, 1);
        assert.match(gr1a.stdout, /styleColors=1 \(max 0\)/, `R154a counts: ${gr1a.stdout}`);

        const r154b = join(scratch, "r154-b.css");
        writeFileSync(
          r154b,
          [
            ".b {",
            "  color: color-mix(",
            "    in srgb,",
            "    oklch(from var(--brand) l c h),",
            "    #ff0000 /* dsaf-ignore dsaf/hardcoded-color -- fallback dark contrast */",
            "  );",
            "}",
          ].join("\n") + "\n"
        );
        const gr1b = runGate(checker, r154b, { DSAF_MAX_HARDCODED_COLORS: "0" });
        assert.equal(gr1b.status, 0, `R154b expected pass: ${gr1b.stdout}`);
        assert.match(gr1b.stdout, /styleColors=0 \(max 0\)/, `R154b counts: ${gr1b.stdout}`);

        const r154c = join(scratch, "r154-c.tsx");
        writeFileSync(
          r154c,
          'export const X = ({ok}: any) => <div style={{ color: `color-mix(in srgb, rgb(${ok ? "var(--a)" : "var(--b)"} / 0.5), #ff0000)` }} />;\n'
        );
        const gr1c = runGate(checker, r154c, { DSAF_MAX_HARDCODED_COLORS: "0" });
        assert.equal(gr1c.status, 1);
        assert.match(gr1c.stdout, /styleColors=1 \(max 0\)/, `R154c counts: ${gr1c.stdout}`);

        const r154d = join(scratch, "r154-d.css");
        writeFileSync(
          r154d,
          [
            ".d {",
            "  color: color-mix(",
            "    in srgb,",
            "    var(--accent, rgb(1, 2, 3)),",
            "    #ff0000 /* dsaf-ignore dsaf/hardcoded-color -- fallback dark contrast */",
            "  );",
            "}",
          ].join("\n") + "\n"
        );
        const gr1d = runGate(checker, r154d, { DSAF_MAX_HARDCODED_COLORS: "0" });
        assert.equal(gr1d.status, 0, `R154d expected pass: ${gr1d.stdout}`);
        assert.match(gr1d.stdout, /styleColors=0 \(max 0\)/, `R154d counts: ${gr1d.stdout}`);

        const r154e = join(scratch, "r154-e.css");
        writeFileSync(
          r154e,
          [
            ".e {",
            "  color: color-mix(",
            "    in srgb,",
            "    rgb(1, 2, 3),",
            "    #ff0000 /* dsaf-ignore dsaf/hardcoded-color -- fallback dark contrast */",
            "  );",
            "}",
          ].join("\n") + "\n"
        );
        const gr1e = runGate(checker, r154e, { DSAF_MAX_HARDCODED_COLORS: "0" });
        assert.equal(gr1e.status, 1, `R154e unwaived rgb(1,2,3) expected fail: ${gr1e.stdout}`);
        assert.match(gr1e.stdout, /styleColors=1 \(max 0\)/, `R154e counts: ${gr1e.stdout}`);
      }

      // Round 155: deferredCssWaivers / deferredTwWaivers must NOT waive across blank lines (matching .css and dsaf-hook.mjs)
      {
        const blankGapTsx = join(scratch, "r155-blank-gap.tsx");
        writeFileSync(
          blankGapTsx,
          [
            "const Card = styled.div`",
            "  /* dsaf-ignore dsaf/hardcoded-color -- chart preview swatch color */",
            "",
            "  color: #123456;",
            "`;",
          ].join("\n") + "\n"
        );
        const bgRes = runGate(checker, blankGapTsx, { DSAF_MAX_HARDCODED_COLORS: "0" });
        assert.equal(bgRes.status, 1, `R155 blank-line gap in styled.div must not waive: ${bgRes.stdout}`);
        assert.match(bgRes.stdout, /styleColors=1 \(max 0\)/, `R155 blank-gap counts: ${bgRes.stdout}`);

        const adjOkTsx = join(scratch, "r155-adj-ok.tsx");
        writeFileSync(
          adjOkTsx,
          [
            "const Card = styled.div`",
            "  /* dsaf-ignore dsaf/hardcoded-color -- chart preview swatch color */",
            "  color: #123456;",
            "`;",
          ].join("\n") + "\n"
        );
        const adjRes = runGate(checker, adjOkTsx, { DSAF_MAX_HARDCODED_COLORS: "0" });
        assert.equal(adjRes.status, 0, `R155 adjacent-line waiver in styled.div must still waive: ${adjRes.stdout}`);
        assert.match(adjRes.stdout, /styleColors=0 \(max 0\)/);

        const blankGapTw = join(scratch, "r155-blank-tw.tsx");
        writeFileSync(
          blankGapTw,
          [
            "const B = cva(",
            "  /* dsaf-ignore dsaf/tailwind-arbitrary -- chart preview pill spacing */",
            "",
            '  "p-[13px]"',
            ");",
          ].join("\n") + "\n"
        );
        const twBgRes = runGate(checker, blankGapTw, { DSAF_MAX_TW_ARBITRARY: "0" });
        assert.equal(twBgRes.status, 1, `R155 blank-line gap in cva() deferredTwWaivers must not waive: ${twBgRes.stdout}`);
        assert.match(twBgRes.stdout, /twArbitrary=1 \(max 0\)/, `R155 blank-tw counts: ${twBgRes.stdout}`);
      }

      // Round 156: HTML5 RCDATA (<title>, <textarea>) handling & JS hex/unicode escape decoding in CSS-in-JS/JSX/templates
      {
        const rcTitleHtml = join(scratch, "r156-title.html");
        writeFileSync(
          rcTitleHtml,
          '<title>Order <!--</title><div class="bg-[#ff00aa]">x</div>\n'
        );
        const rcTitleRes = runGate(checker, rcTitleHtml, { DSAF_MAX_TW_ARBITRARY: "0" });
        assert.equal(rcTitleRes.status, 1, `R156 <title> RCDATA with <!-- must still flag following TW arbitrary: ${rcTitleRes.stdout}`);
        assert.match(rcTitleRes.stdout, /twArbitrary=1 \(max 0\)/, `R156 <title> counts: ${rcTitleRes.stdout}`);

        const rcTextareaHtml = join(scratch, "r156-textarea.html");
        writeFileSync(
          rcTextareaHtml,
          '<textarea><style>.a { color: #ff00aa !important; }</style><div class="bg-[#112233]"></div><svg><path fill="#223344"/></svg></textarea>\n'
        );
        const rcTaRes = runGate(checker, rcTextareaHtml, {
          DSAF_MAX_HARDCODED_COLORS: "0",
          DSAF_MAX_IMPORTANT: "0",
          DSAF_MAX_TW_ARBITRARY: "0",
        });
        assert.equal(rcTaRes.status, 0, `R156 <textarea> RCDATA must ignore embedded style/TW/SVG: ${rcTaRes.stdout}`);
        assert.match(rcTaRes.stdout, /styleColors=0 \(max 0\), important=0 \(max 0\), twArbitrary=0 \(max 0\) \| info: svgColors=0/, `R156 <textarea> counts: ${rcTaRes.stdout}`);

        const escInlineTsx = join(scratch, "r156-esc-inline.tsx");
        writeFileSync(
          escInlineTsx,
          'export const X = () => <div style={{ color: "\\u0023ff00aa", margin: "0 \\u0021important" }} />;\n'
        );
        const escInlRes = runGate(checker, escInlineTsx, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_IMPORTANT: "0" });
        assert.equal(escInlRes.status, 1);
        assert.match(escInlRes.stdout, /styleColors=1 \(max 0\), important=1 \(max 0\)/, `R156 inline esc counts: ${escInlRes.stdout}`);

        const escJsxLitTsx = join(scratch, "r156-esc-jsx-lit.tsx");
        writeFileSync(
          escJsxLitTsx,
          'export const Y = () => <style jsx>{"a { color: \\u0023ff00aa; margin: 0 \\u0021important; }"}</style>;\n'
        );
        const escJsxLitRes = runGate(checker, escJsxLitTsx, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_IMPORTANT: "0" });
        assert.equal(escJsxLitRes.status, 1);
        assert.match(escJsxLitRes.stdout, /styleColors=1 \(max 0\), important=1 \(max 0\)/, `R156 style-jsx quoted esc counts: ${escJsxLitRes.stdout}`);

        const escStyledTsx = join(scratch, "r156-esc-styled.tsx");
        writeFileSync(
          escStyledTsx,
          'const Card = styled.div\`color: \\u0023ff00aa; margin: 0 \\u0021important; @apply bg\\u002d\\u005b#112233\\u005d;\`;\n'
        );
        const escStyledRes = runGate(checker, escStyledTsx, {
          DSAF_MAX_HARDCODED_COLORS: "0",
          DSAF_MAX_IMPORTANT: "0",
          DSAF_MAX_TW_ARBITRARY: "0",
        });
        assert.equal(escStyledRes.status, 1);
        assert.match(escStyledRes.stdout, /styleColors=1 \(max 0\), important=1 \(max 0\), twArbitrary=1 \(max 0\)/, `R156 styled esc counts: ${escStyledRes.stdout}`);

        const escJsxTwTsx = join(scratch, "r156-esc-jsx-tw.tsx");
        writeFileSync(
          escJsxTwTsx,
          'export const Z = () => <style jsx>{\`.b { @apply bg\\u002d\\u005b#ff00aa\\u005d; }\`}</style>;\n'
        );
        const escJsxTwRes = runGate(checker, escJsxTwTsx, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_TW_ARBITRARY: "0" });
        assert.equal(escJsxTwRes.status, 1);
        assert.match(escJsxTwRes.stdout, /styleColors=0 \(max 0\), important=0 \(max 0\), twArbitrary=1 \(max 0\)/, `R156 style-jsx tw esc counts: ${escJsxTwRes.stdout}`);
      }

      // Round 157: JS hex/unicode escapes in branch literals (quoted + backtick) & nested raw template literals
      {
        const brEscQuoted = join(scratch, "r157-branch-esc-quoted.tsx");
        writeFileSync(
          brEscQuoted,
          'export const BrQ = ({ ok }: any) => <div style={{ border: "1px solid " + (ok ? "\\u0023ff0000" : "var(--a)"), color: "var(--a) " + (ok ? "\\u0021important" : "") }} />;\n'
        );
        const brQRes = runGate(checker, brEscQuoted, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_IMPORTANT: "0" });
        assert.equal(brQRes.status, 1, `R157 quoted branch escapes must fail: ${brQRes.stdout}`);
        assert.match(brQRes.stdout, /styleColors=1 \(max 0\), important=1 \(max 0\)/, `R157 quoted branch esc counts: ${brQRes.stdout}`);

        const brEscBacktick = join(scratch, "r157-branch-esc-backtick.tsx");
        writeFileSync(
          brEscBacktick,
          'export const BrB = ({ ok }: any) => <div style={{ border: "1px solid " + (ok ? `\\x23ff0000` : "var(--a)"), color: "var(--a) " + (ok ? `\\u{21}important` : "") }} />;\n'
        );
        const brBRes = runGate(checker, brEscBacktick, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_IMPORTANT: "0" });
        assert.equal(brBRes.status, 1, `R157 backtick branch escapes must fail: ${brBRes.stdout}`);
        assert.match(brBRes.stdout, /styleColors=1 \(max 0\), important=1 \(max 0\)/, `R157 backtick branch esc counts: ${brBRes.stdout}`);

        const nestedTplEsc = join(scratch, "r157-nested-tpl-esc.tsx");
        writeFileSync(
          nestedTplEsc,
          'const Box = styled.div`color: ${`\\u0023ff0000`}; border-color: ${ok ? `\\x2300ff00` : "var(--a)"}; background: var(--a) ${`\\u0021important`};`;\n'
        );
        const nestedRes = runGate(checker, nestedTplEsc, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_IMPORTANT: "0" });
        assert.equal(nestedRes.status, 1, `R157 nested template escapes must fail: ${nestedRes.stdout}`);
        assert.match(nestedRes.stdout, /styleColors=2 \(max 0\), important=1 \(max 0\)/, `R157 nested tpl esc counts: ${nestedRes.stdout}`);

        const mixedTokEscQ = join(scratch, "r157-mixed-tok-q.tsx");
        writeFileSync(
          mixedTokEscQ,
          'const MixQ = styled.div`color: ${ok ? "var(--a) \\u0023ff0000" : "var(--b)"};`;\n'
        );
        const mixQRes = runGate(checker, mixedTokEscQ, { DSAF_MAX_HARDCODED_COLORS: "0" });
        assert.equal(mixQRes.status, 1, `R157 mixed quoted branch with escaped hex must fail: ${mixQRes.stdout}`);
        assert.match(mixQRes.stdout, /styleColors=1 \(max 0\)/, `R157 mixed q counts: ${mixQRes.stdout}`);

        const mixedTokEscB = join(scratch, "r157-mixed-tok-b.tsx");
        writeFileSync(
          mixedTokEscB,
          'const MixB = styled.div`color: ${ok ? `var(--a) \\u0023ff0000` : "var(--b)"};`;\n'
        );
        const mixBRes = runGate(checker, mixedTokEscB, { DSAF_MAX_HARDCODED_COLORS: "0" });
        assert.equal(mixBRes.status, 1, `R157 mixed backtick branch with escaped hex must fail: ${mixBRes.stdout}`);
        assert.match(mixBRes.stdout, /styleColors=1 \(max 0\)/, `R157 mixed bt counts: ${mixBRes.stdout}`);

        const safeEscNeg = join(scratch, "r157-safe-esc-neg.tsx");
        writeFileSync(
          safeEscNeg,
          [
            'export const S1 = ({ ok }: any) => <div style={{ color: "var(--a) " + (ok ? "\\\\u0023ff0000" : "\\\\u0021important") }} />;',
            'const Safe1 = styled.div`border-color: ${`\\\\u0023ff0000`}; color: ${ok ? "\\\\u0021important" : "var(--a)"};`;',
            'const Safe2 = styled.div`content: ${`"\\u0023ff0000 \\u0021important"`};`;',
          ].join("\n") + "\n"
        );
        const safeRes = runGate(checker, safeEscNeg, { DSAF_MAX_HARDCODED_COLORS: "0", DSAF_MAX_IMPORTANT: "0" });
        assert.equal(safeRes.status, 0, `R157 safe CSS string / double-backslash literals must pass: ${safeRes.stdout}`);
        assert.match(safeRes.stdout, /styleColors=0 \(max 0\), important=0 \(max 0\)/, `R157 safe neg counts: ${safeRes.stdout}`);
      }

      // Round 159: HTML5 comment closers (--!>, <!-->, <!--->) & deferredCssWaivers/deferredTwWaivers closing-backtick leak guard
      {
        for (const [ext, body] of [
          [".html", '<!-- bang --!><div style="color: #ff00aa"></div>\n<!--><div class="bg-[#112233]"></div>\n<!---><div style="margin: 0 !important"></div>\n'],
          [".vue", '<template><!-- bang --!><div style="color: #ff00aa"></div><!--><div class="bg-[#112233]"></div><!---><span style="padding: 1px !important"></span></template>\n'],
          [".svelte", '<!-- bang --!><div style="color: #ff00aa"></div><!--><div class="bg-[#112233]"></div><!---><span style="padding: 1px !important"></span>\n'],
          [".astro", '---\nconst title = "x";\n---\n<!-- bang --!><div style="color: #ff00aa"></div><!--><div class="bg-[#112233]"></div><!---><span style="padding: 1px !important"></span>\n'],
        ]) {
          const f = join(scratch, `r159-html5-comments${ext}`);
          writeFileSync(f, body);
          const res = runGate(checker, f, {
            DSAF_MAX_HARDCODED_COLORS: "0",
            DSAF_MAX_IMPORTANT: "0",
            DSAF_MAX_TW_ARBITRARY: "0",
          });
          assert.equal(res.status, 1, `R159 HTML5 comment closers (${ext}) must fail: ${res.stdout}`);
          assert.match(res.stdout, /styleColors=1 \(max 0\), important=1 \(max 0\), twArbitrary=1 \(max 0\)/, `R159 HTML5 comment counts (${ext}): ${res.stdout}`);
        }

        const htmlBangWaive = join(scratch, "r159-html-bang-waive.html");
        writeFileSync(
          htmlBangWaive,
          '<!-- dsaf-ignore dsaf/hardcoded-color -- legacy brand token --!>\n<div style="color: #ff00aa"></div>\n'
        );
        const hbwRes = runGate(checker, htmlBangWaive, { DSAF_MAX_HARDCODED_COLORS: "0" });
        assert.equal(hbwRes.status, 0, `R159 --!> HTML waiver must still waive: ${hbwRes.stdout}`);

        const leakMulti = join(scratch, "r159-leak-multi.tsx");
        writeFileSync(
          leakMulti,
          [
            "const Box = styled.div`",
            "  /* dsaf-ignore dsaf/hardcoded-color -- trailing waiver test */",
            "`; export const X = () => <div style={{ color: '#ff00aa' }} />;",
          ].join("\n") + "\n"
        );
        const lmRes = runGate(checker, leakMulti, { DSAF_MAX_HARDCODED_COLORS: "0" });
        assert.equal(lmRes.status, 1, `R159 trailing waiver before closing backtick line must not waive sibling JSX: ${lmRes.stdout}`);
        assert.match(lmRes.stdout, /styleColors=1 \(max 0\)/, `R159 leak multi counts: ${lmRes.stdout}`);

        const leakInline = join(scratch, "r159-leak-inline.tsx");
        writeFileSync(
          leakInline,
          [
            "const Box = styled.div`",
            "  /* dsaf-ignore dsaf/hardcoded-color -- trailing waiver test */`; export const X = () => <div style={{ color: '#ff00aa' }} />;",
          ].join("\n") + "\n"
        );
        const liRes = runGate(checker, leakInline, { DSAF_MAX_HARDCODED_COLORS: "0" });
        assert.equal(liRes.status, 1, `R159 trailing waiver on closing backtick line must not waive sibling JSX: ${liRes.stdout}`);
        assert.match(liRes.stdout, /styleColors=1 \(max 0\)/, `R159 leak inline counts: ${liRes.stdout}`);

        const validInsideTpl = join(scratch, "r159-valid-tpl-waive.tsx");
        writeFileSync(
          validInsideTpl,
          [
            "const Box = styled.div`",
            "  /* dsaf-ignore dsaf/hardcoded-color -- brand hero token */",
            "  color: #ff00aa;",
            "`;",
          ].join("\n") + "\n"
        );
        const vitRes = runGate(checker, validInsideTpl, { DSAF_MAX_HARDCODED_COLORS: "0" });
        assert.equal(vitRes.status, 0, `R159 valid interior template waiver must pass: ${vitRes.stdout}`);
      }
    }

    // Check generated syntax across all stacks (css, react, tailwind)
    for (const st of ["css", "react", "tailwind"]) {
      const stDir = join(scratch, `stack-${st}`);
      generateGuardrails({ outDir: stDir, stack: st, mode: "C" });
      assert.equal(spawnSync(process.execPath, ["--check", join(stDir, "check-design-discipline.mjs")], { encoding: "utf8" }).status, 0);
    }

    // Check --design-md / emitDesignMd generation & audit verification
    {
      const dmDir = join(scratch, "guardrails-with-design-md");
      const dmFiles = generateGuardrails({ outDir: dmDir, stack: "tailwind", mode: "C", emitDesignMd: true });
      assert.equal(dmFiles.length, 4);
      const dmPath = join(dmDir, "DESIGN.md");
      assert.ok(existsSync(dmPath), "DESIGN.md must be emitted when emitDesignMd=true");
      const dmSrc = readFileSync(dmPath, "utf8");
      assert.match(dmSrc, /button-primary/);
      assert.match(dmSrc, /text-input/);
      assert.match(dmSrc, /\bcard\b/);
      assert.match(dmSrc, /\{colors\.primary\}/);
      assert.match(dmSrc, /Note on Font Substitutes/);
      assert.match(dmSrc, /Photography Geometry/);
      assert.match(dmSrc, /Whitespace Philosophy/);
      assert.match(dmSrc, /Collapsing Strategy/);
      assert.match(dmSrc, /Signature Components/);
      assert.match(dmSrc, /Known Gaps/);
      assert.match(dmSrc, /Iteration Guide/);
      assert.match(dmSrc, /Agent Prompt Guide/);

      const dmAudit = auditDesignMd(dmPath);
      assert.equal(dmAudit.passed, true, `Generated DESIGN.md must pass contrast audit: ${JSON.stringify(dmAudit.findings)}`);
      assert.equal(dmAudit.summary.contrastFailures, 0);
      assert.equal(dmAudit.summary.completenessGaps, 0);
      assert.equal(dmAudit.aliases.unresolvedCount, 0);

      const dmDirAlias = join(scratch, "guardrails-designmd-alias");
      const dmAliasFiles = generateGuardrails({ outDir: dmDirAlias, stack: "react", mode: "S", designMd: true });
      assert.equal(dmAliasFiles.length, 4);
      assert.equal(auditDesignMd(join(dmDirAlias, "DESIGN.md")).passed, true);

      const cliOutDir = join(scratch, "cli-design-md");
      const selfFile = fileURLToPath(GUARDRAILS_MODULE_URL);
      const cliRun = spawnSync(process.execPath, [selfFile, "--out", cliOutDir, "--stack", "css", "--mode", "P", "--design-md"], {
        encoding: "utf8",
      });
      assert.equal(cliRun.status, 0, `CLI --design-md failed: ${cliRun.stderr}`);
      assert.ok(existsSync(join(cliOutDir, "DESIGN.md")));
      assert.equal(auditDesignMd(join(cliOutDir, "DESIGN.md")).summary.finishFindings, 0);
    }

    // Check --plugin standalone DS Agent Plugin compilation & zero contamination
    {
      const targetRepo = join(scratch, "plugin-source-repo");
      mkdirSync(join(targetRepo, "src/components/ui"), { recursive: true });
      mkdirSync(join(targetRepo, "src/styles"), { recursive: true });
      writeFileSync(
        join(targetRepo, "package.json"),
        JSON.stringify({ name: "@acme/aurora-ui", devDependencies: { tailwindcss: "^4.0.0" } })
      );
      writeFileSync(
        join(targetRepo, "src/styles/tokens.css"),
        `:root {\n  --aurora-glow: 0 0 12px rgba(29, 78, 216, 0.2);\n  --color-canvas: #ffffff;\n}\n`
      );
      writeFileSync(
        join(targetRepo, "src/components/ui/Button.tsx"),
        `export const Button = ({ children }: { children: any }) => <button>{children}</button>;\n`
      );
      writeFileSync(
        join(targetRepo, "DESIGN.md"),
        `---\nname: "Aurora UI"\ncolors:\n  canvas: "#ffffff"\n  ink: "#0f172a"\n  primary: "#1e40af"\n  dark:\n    canvas: "#0b1120"\n    ink: "#f8fafc"\n    primary: "#93c5fd"\n---\n# Aurora UI\n`
      );

      // Programmatic generateGuardrails(targetDir, opts) signature
      const pluginFiles = generateGuardrails(targetRepo, { plugin: true, pluginName: "Aurora UI" });
      assert.equal(pluginFiles.length, 5, "Plugin compiler must emit exactly 5 files");
      const defaultPluginDir = join(targetRepo, ".dsaf-plugin");
      const pluginJsonPath = join(defaultPluginDir, "plugin.json");
      const skillMdPath = join(defaultPluginDir, "skills/aurora-ui-design/SKILL.md");
      const designMdPath = join(defaultPluginDir, "skills/aurora-ui-design/references/DESIGN.md");
      const tokensCssPath = join(defaultPluginDir, "skills/aurora-ui-design/references/tokens.css");
      const pluginCheckerPath = join(defaultPluginDir, "scripts/check-design-discipline.mjs");
      for (const p of [pluginJsonPath, skillMdPath, designMdPath, tokensCssPath, pluginCheckerPath]) {
        assert.ok(existsSync(p), `Missing compiled plugin file: ${p}`);
      }

      const pluginJson = JSON.parse(readFileSync(pluginJsonPath, "utf8"));
      assert.equal(pluginJson.name, "aurora-ui");
      assert.equal(pluginJson.version, GENERATOR_VERSION);
      assert.ok(typeof pluginJson.description === "string" && pluginJson.description.length > 0);
      assert.deepEqual(pluginJson.skills, ["skills/aurora-ui-design"]);
      assert.deepEqual(pluginJson.scripts, ["scripts/check-design-discipline.mjs"]);

      const skillSrc = readFileSync(skillMdPath, "utf8");
      assert.match(skillSrc, /^---\nname: aurora-ui-design\n/);
      assert.match(skillSrc, /references\/DESIGN\.md/);
      assert.match(skillSrc, /references\/tokens\.css/);
      assert.match(skillSrc, /scripts\/check-design-discipline\.mjs/);

      const tokensSrc = readFileSync(tokensCssPath, "utf8");
      assert.match(tokensSrc, /--color-canvas:\s*#ffffff;/i);
      assert.match(tokensSrc, /--color-primary:\s*#1e40af;/i);
      assert.match(tokensSrc, /--space-md:\s*16px;/i);
      assert.match(tokensSrc, /--radius-md:\s*8px;/i);
      assert.match(tokensSrc, /\[data-theme="dark"\]/);
      assert.match(tokensSrc, /--aurora-glow:/);

      // Contrast-verified DESIGN.md check
      const pluginDmAudit = auditDesignMd(designMdPath);
      assert.equal(pluginDmAudit.passed, true, `Plugin DESIGN.md must pass contrast audit: ${JSON.stringify(pluginDmAudit.findings)}`);
      assert.equal(pluginDmAudit.summary.contrastFailures, 0);
      assert.equal(pluginDmAudit.summary.completenessGaps, 0);

      // Zero contamination check across all 5 generated files
      for (const p of [pluginJsonPath, skillMdPath, designMdPath, tokensCssPath, pluginCheckerPath]) {
        const txt = readFileSync(p, "utf8");
        assert.doesNotMatch(txt, /\/Users\/|\/home\/|file:\/\/|benchmark\.md|\.evolve\//i, `Contamination found in ${p}`);
      }

      // Runnable check-design-discipline.mjs syntax & clean execution on the generated plugin itself
      execFileSync(process.execPath, ["--check", pluginCheckerPath], { stdio: "pipe" });
      const selfGateRun = runGate(pluginCheckerPath, defaultPluginDir);
      assert.equal(selfGateRun.status, 0, `Plugin check-design-discipline.mjs failed on plugin dir: ${selfGateRun.stdout}`);
      assert.match(selfGateRun.stdout, /DSAF_DISCIPLINE_GATE_PASSED/);

      // CLI --plugin with explicit --out
      const explicitPluginOut = join(scratch, "custom-plugin-out");
      const selfFile = fileURLToPath(GUARDRAILS_MODULE_URL);
      const pluginCliRun = spawnSync(
        process.execPath,
        [selfFile, targetRepo, "--plugin", "--out", explicitPluginOut, "--plugin-name", "custom-brand"],
        { encoding: "utf8" }
      );
      assert.equal(pluginCliRun.status, 0, `CLI --plugin failed: ${pluginCliRun.stderr}`);
      assert.ok(existsSync(join(explicitPluginOut, "plugin.json")));
      assert.ok(existsSync(join(explicitPluginOut, "skills/custom-brand-design/SKILL.md")));
      assert.ok(existsSync(join(explicitPluginOut, "skills/custom-brand-design/references/DESIGN.md")));
      assert.ok(existsSync(join(explicitPluginOut, "skills/custom-brand-design/references/tokens.css")));
      assert.ok(existsSync(join(explicitPluginOut, "scripts/check-design-discipline.mjs")));

      // Wave 7 & 8: --llms-txt & --llms-full compilers
      const llmsOut = join(scratch, "out-llms.txt");
      const llmsCliRun = spawnSync(
        process.execPath,
        [selfFile, targetRepo, "--llms-txt", "--llms-full", "--out", llmsOut],
        { encoding: "utf8" }
      );
      assert.equal(llmsCliRun.status, 0, `CLI --llms-txt --llms-full failed: ${llmsCliRun.stderr}`);
      const llmsContent = readFileSync(llmsOut, "utf8");
      assert.match(llmsContent, /## Architecture & Topology/);
      assert.match(llmsContent, /dsaf inspect/);
      const llmsFullOut = join(scratch, "llms-full.txt");
      assert.ok(existsSync(llmsFullOut), "Expected sibling llms-full.txt when combining --llms-txt and --llms-full");
      const llmsFullContent = readFileSync(llmsFullOut, "utf8");
      assert.match(llmsFullContent, /Active Rule Catalog/);
      assert.match(llmsFullContent, /dsaf\/runtime-reflow-400-overflow/);
      assert.match(llmsFullContent, /dsaf\/shadow-part-drift/);
      assert.match(llmsFullContent, /dsaf inspect --cdp 9222 \[--target <match>\] --interactive/);
      assert.match(llmsFullContent, /dsaf check <target> --url <url> --reflow-400 --annotate-failures --html report\.html --inline-screenshots/);
    }

    // E3 symmetry / drift check: the emitted checker is a hand-maintained program inside the template literal above, not
    // the real scanner. On the repository fixtures both must report the same count per (file, rule) for the three rules
    // the checker gates on. A new difference fails here; fix the copy or, if it is intended, add it to the ledger.
    // Only in a source checkout: an installed package ships neither fixtures/ nor tests/.
    {
      const repoRoot = resolve(dirname(fileURLToPath(GUARDRAILS_MODULE_URL)), "../..");
      const symRoots = [["fx", join(repoRoot, "fixtures")], ["rules", join(repoRoot, "tests/rules")]].filter(([, src]) => existsSync(src));
      if (symRoots.length === 2) {
        // Known differences, each one a place where the copy has drifted from dsaf-hook.mjs. Empty since 2026.12.4
        // (weak waiver reasons are rejected by both); any entry or new difference fails the assertions below.
        const KNOWN_CHECKER_DRIFT = [];
        // The checker's copy of the weak-reason test must agree with the scanner's isBoilerplateReason.
        const isWeakWaiverReason = new Function(`${WEAK_WAIVER_REASON_SRC}; return isWeakWaiverReason;`)();
        for (const r of ["", "todo", "brand pink1", "brand pink 12", "intentional.", "N/A", "temporary fix", "will fix later", "TODO fix later please", "needed here for now", "xxxxxxxxxxxxxxxx", "aaaabbbbcccc", "legacy widget cascade override", "brand legacy hero exception", "third-party chart palette", "bảng màu biểu đồ bên thứ ba", "see JIRA-1234 / vendor css"]) {
          assert.equal(isWeakWaiverReason(r), isBoilerplateReason(r), `generated checker and scanner disagree on waiver reason ${JSON.stringify(r)}`);
        }
        assert.match(checkerSrc, /const isWeakWaiverReason = isBoilerplateReason;/, "the generated checker must carry the weak-reason test");
        const SYM_RULES = { styleColors: "dsaf/hardcoded-color", important: "dsaf/important-override", twArbitrary: "dsaf/tailwind-arbitrary" };
        // Neutral directory names: both checkers skip paths called fixtures/ or tests/.
        const symDir = join(scratch, "symmetry");
        for (const [name, src] of symRoots) cpSync(src, join(symDir, name), { recursive: true });
        // The checker prints its first 20 files only; the comparison needs all of them.
        const symChecker = join(scratch, "symmetry-checker.mjs");
        assert.ok(checkerSrc.includes("findings.slice(0, 20)"), "symmetry test relies on the checker's per-file listing");
        writeFileSync(symChecker, checkerSrc.replace("findings.slice(0, 20)", "findings"));
        const genRun = spawnSync(process.execPath, [symChecker, symDir], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
        // The whole listing must arrive: the checker used to call process.exit(1) after printing, and on macOS a pipe
        // then delivered the first 8192 bytes only, which made the last files look like differences.
        assert.equal(genRun.status, 1, `generated checker: unexpected exit ${genRun.status}: ${genRun.stderr}`);
        assert.match(genRun.stderr, /DSAF_DISCIPLINE_GATE_FAILED/);
        assert.doesNotMatch(checkerSrc, /console\.(?:log|error)\([^;]*\);\s*process\.exit\(1\)/, "the generated checker must not exit right after printing its result");
        assert.match(checkerSrc, /process\.exitCode = 1;/);
        const hookRun = spawnSync(
          process.execPath,
          [join(dirname(fileURLToPath(GUARDRAILS_MODULE_URL)), "dsaf-hook.mjs"), "check", symDir, "--tier", "all", "--profile", "strict", "--json"],
          { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, DSAF_NO_UPDATE_CHECK: "1" } }
        );
        assert.ok([0, 1].includes(hookRun.status), `dsaf hook check failed (${hookRun.status}): ${hookRun.stderr}`);
        const cell = new Map();
        const bump = (file, rule, side, n) => {
          const key = `${file} ${rule}`;
          const c = cell.get(key) || { generated: 0, hook: 0 };
          c[side] += n;
          cell.set(key, c);
        };
        for (const m of genRun.stdout.matchAll(/^  - (.+): styleColors=(\d+) important=(\d+) twArbitrary=(\d+) /gm)) {
          bump(m[1], SYM_RULES.styleColors, "generated", Number(m[2]));
          bump(m[1], SYM_RULES.important, "generated", Number(m[3]));
          bump(m[1], SYM_RULES.twArbitrary, "generated", Number(m[4]));
        }
        const hookDoc = JSON.parse(hookRun.stdout);
        assert.equal(hookDoc.files.failedCount, 0, "dsaf hook check could not analyse every fixture");
        // The generated checker does not read the dialect files that dsaf-hook.mjs scans through a projection (Less,
        // PostCSS, MDX), so only the file types both read are compared.
        for (const f of hookDoc.active) if (Object.values(SYM_RULES).includes(f.ruleId)) bump(f.file, f.ruleId, "hook", 1);
        const drift = [...cell].filter(([, c]) => c.generated !== c.hook).map(([key, c]) => `${key} generated=${c.generated} hook=${c.hook}`).sort();
        const agreeing = [...cell.values()].filter((c) => c.generated === c.hook && c.hook > 0).length;
        assert.ok(agreeing >= 40, `symmetry test compared too little (${agreeing} agreeing file/rule pairs)`);
        console.log(`CHECKER_SYMMETRY: ${cell.size - drift.length}/${cell.size} (file, rule) cells agree with dsaf hook check`);
        assert.equal(KNOWN_CHECKER_DRIFT.length, 0, "the drift ledger must stay empty: fix the copy in buildDisciplineChecker instead of recording a difference");
        assert.deepEqual(
          drift,
          [...KNOWN_CHECKER_DRIFT].sort(),
          "generated checker and dsaf hook check disagree on the repository fixtures (update the copy in buildDisciplineChecker, or the ledger)"
        );
      }
    }

    // Round 3 security regressions: repo symlink --out escape and CSS comment/backslash injection in tokens.css
    {
      const secRepo = join(scratch, "sec-guard-repo");
      const secOutOutside = join(scratch, "sec-guard-outside");
      mkdirSync(secRepo, { recursive: true });
      mkdirSync(secOutOutside, { recursive: true });
      writeFileSync(
        join(secRepo, "package.json"),
        JSON.stringify({ name: "acme */ @import url('https://evil.example/x.css'); /*" })
      );
      const pluginCleanOut = join(scratch, "sec-plugin-out");
      const pluginFiles = generateGuardrails({ targetDir: secRepo, outDir: pluginCleanOut, plugin: true });
      const tokensCssFile = pluginFiles.find((p) => p.endsWith("tokens.css"));
      assert.ok(tokensCssFile, "plugin must emit tokens.css");
      const emittedTokensCss = readFileSync(tokensCssFile, "utf8");
      const headerLine = emittedTokensCss.split("\n")[0];
      assert.equal(headerLine.indexOf("*/"), headerLine.length - 2, "CSS comment breakout in package name must not close comment header early");
      assert.equal(headerLine.slice(2, -2).includes("/*"), false);
      if (trySymlink(secOutOutside, join(secRepo, "sym"), "dir")) {
        assert.throws(() => generateGuardrails({ targetDir: secRepo, outDir: join(secRepo, "sym/guardrails") }), /escapes|symlink/i);
        assert.throws(() => generateGuardrails({ targetDir: secRepo, outDir: join(secRepo, "sym/plugin"), plugin: true }), /escapes|symlink/i);
        assert.throws(() => generateGuardrails({ targetDir: secRepo, outFile: join(secRepo, "sym/llms.txt"), llmsTxt: true }), /escapes|symlink/i);
        assert.equal(existsSync(join(secOutOutside, "llms.txt")), false);
      }

      // Round 4: multi-pass comment breakout strip (e.g. **// ... //**)
      const multiPassRepo = join(scratch, "sec-multipass-repo");
      mkdirSync(multiPassRepo, { recursive: true });
      writeFileSync(
        join(multiPassRepo, "package.json"),
        JSON.stringify({ name: "acme **// @import url('https://evil.example/x.css'); //**" })
      );
      const mpFiles = generateGuardrails({ targetDir: multiPassRepo, outDir: join(scratch, "sec-multipass-out"), plugin: true });
      const mpHeader = readFileSync(mpFiles.find((p) => p.endsWith("tokens.css")), "utf8").split("\n")[0];
      assert.equal(mpHeader.indexOf("*/"), mpHeader.length - 2);
      assert.equal(mpHeader.slice(2, -2).includes("/*"), false);

      // R16-SEC-H4 + R16-SEC-M6 + R16-SEC-L2 regressions
      const r16GenDir = join(scratch, "r16-gen-out");
      const r16RepoDir = join(scratch, "r16-gen-repo");
      mkdirSync(r16RepoDir, { recursive: true });
      generateGuardrails({ targetDir: r16RepoDir, outDir: r16GenDir, stack: "react", mode: "C" });
      const checkerPath = join(r16GenDir, "check-design-discipline.mjs");
      writeFileSync(join(r16RepoDir, "GenArrows.tsx"), "export const f = " + "<T>(x: T) => x;\n".repeat(2000) + 'const c = "#123456";\n');
      writeFileSync(join(r16RepoDir, "BigMultiline.tsx"), "const x = 1;\n".repeat(300_000));
      const ansiFilenameSupported = process.platform !== "win32";
      writeFileSync(join(r16RepoDir, ansiFilenameSupported ? "ok\x1b[31m.css" : "ok.css"), ".a { color: #ff00aa; }\n");
      const tChk0 = performance.now();
      const chkOut = spawnSync(process.execPath, [checkerPath, r16RepoDir], { encoding: "utf8" });
      assert.ok(performance.now() - tChk0 < budgetMs(15000), "R16-SEC-H4: generated checker handles 2k generics + >2MB multiline file fast");
      assert.equal(chkOut.status, 1);
      if (ansiFilenameSupported) {
        assert.match(chkOut.stdout, /\\x1b\[31m/, "R16-SEC-H4/M6: generated checker escapes ANSI sequences in logged filenames");
      }

      const mdInjRepo = join(scratch, "r16-md-inj");
      mkdirSync(mdInjRepo, { recursive: true });
      writeFileSync(join(mdInjRepo, "package.json"), JSON.stringify({ name: "Evil <img src=x> [link](https://bad.invalid)" }));
      const injPluginFiles = generateGuardrails({ targetDir: mdInjRepo, outDir: join(scratch, "r16-md-inj-plugin"), plugin: true });
      const injSkill = readFileSync(injPluginFiles.find((p) => p.endsWith("SKILL.md")), "utf8");
      const injSkillHeading = injSkill.split("\n").find((line) => line.startsWith("# ")) || "";
      assert.equal(injSkill.includes("<img"), false, "R16-SEC-L2: SKILL.md escapes raw HTML tags");
      assert.equal(injSkillHeading.includes("[link]"), false, "R16-SEC-L2: SKILL.md heading escapes unescaped Markdown links");
      assert.ok(injSkillHeading.includes("\\[link\\]"), "R16-SEC-L2: SKILL.md heading preserves escaped brackets");
      const injLlms = compileLlmsTxt({ targetDir: mdInjRepo }).content;
      assert.equal(injLlms.includes("<img"), false, "R16-SEC-L2: llms.txt escapes raw HTML tags");

      // R17-SEC-H3 + R17-ENG-M2: 4k <A>()=>1; before </A> and 16k swatch attribute hexes finish fast
      const r17PerfDir = join(scratch, "r17-gen-perf");
      mkdirSync(r17PerfDir, { recursive: true });
      writeFileSync(
        join(r17PerfDir, "GenBeforeClose.tsx"),
        "export const f = " + "<A>() => 1;\n".repeat(4000) + "export const el = <A>ok</A>;\n"
      );
      writeFileSync(
        join(r17PerfDir, "ManyAttrHex.tsx"),
        "export const Row = () => (<div>" + '<span data-x="label #111111" />\n'.repeat(16000) + "</div>);\n"
      );
      const tR170 = performance.now();
      const r17ChkOut = spawnSync(process.execPath, [checkerPath, r17PerfDir], { encoding: "utf8" });
      assert.ok(performance.now() - tR170 < budgetMs(15000), "R17-SEC-H3/ENG-M2: 4k <A>()=>1; before </A> and 16k swatch attrs finish in <15000ms");
      assert.equal(r17ChkOut.status, 0, "R17-SEC-H3/ENG-M2: clean perf fixtures should pass");

      // R18-SEC-H1 + R18-SEC-H2 + R18-SEC-M3 regressions
      const r18PerfDir = join(scratch, "r18-gen-perf");
      mkdirSync(r18PerfDir, { recursive: true });
      writeFileSync(join(r18PerfDir, "UnclosedGen.tsx"), "<T>(\n".repeat(8000));
      writeFileSync(
        join(r18PerfDir, "NestedParens.tsx"),
        [
          `export const Box = styled.div.attrs(${"(".repeat(8000)}() => (${"(".repeat(8000)}{ style: { color: "var(--ink)" } }${")".repeat(8000)})${")".repeat(8000)})\`color: var(--ink);\`;`,
          `export const v = cva("base", ${"(".repeat(8000)}{ compoundVariants: [${"(".repeat(8000)}{ class: "p-[13px]" }${")".repeat(8000)}] }${")".repeat(8000)});`,
          `export const el = <div className={${"(".repeat(8000)}"p-[13px]"${")".repeat(8000)}} />;`,
        ].join("\n")
      );
      const tR18Gen = performance.now();
      const r18ChkOut = spawnSync(process.execPath, [checkerPath, r18PerfDir], { encoding: "utf8" });
      assert.ok(performance.now() - tR18Gen < budgetMs(15000), "R18-SEC-H1/H2: 8k unclosed <T>( + 8k nested parens must finish in <15000ms");
      assert.equal(r18ChkOut.status, 1, "R18-SEC-H1/H2: p-[13px] in NestedParens.tsx still flags");

      const r18SlashRepo = join(scratch, "r18-slash-repo");
      mkdirSync(r18SlashRepo, { recursive: true });
      writeFileSync(join(r18SlashRepo, "package.json"), JSON.stringify({ name: "/".repeat(40_000) + "*".repeat(40_000) }));
      const tR18Slash = performance.now();
      const r18SlashFiles = generateGuardrails({ targetDir: r18SlashRepo, outDir: join(scratch, "r18-slash-out"), plugin: true });
      assert.ok(performance.now() - tR18Slash < budgetMs(2500), "R18-SEC-M3: 40k /* seam in package.json name must finish in <2500ms");
      const r18Header = readFileSync(r18SlashFiles.find((p) => p.endsWith("tokens.css")), "utf8").split("\n")[0];
      assert.equal(r18Header.slice(2, -2).includes("/*"), false);
      assert.equal(r18Header.slice(2, -2).includes("*/"), false);

      // R19-SEC-H2 + R19-SEC-M2b + R19-SEC-M3 + R19-ENG-M3 regressions
      const r19GenDir = join(scratch, "r19-gen-perf");
      mkdirSync(r19GenDir, { recursive: true });
      writeFileSync(
        join(r19GenDir, "SvelteInterleaved.svelte"),
        `<div class:hidden={${"(".repeat(4000)}false${") as any".repeat(4000)}} />\n`
      );
      writeFileSync(
        join(r19GenDir, "ManyDivCn.tsx"),
        `${'<div className="flex" />\n'.repeat(4000)}${'cn("flex");\n'.repeat(4000)}`
      );
      writeFileSync(
        join(r19GenDir, "DeepClassOp.tsx"),
        `<div className={"flex " + ${"(".repeat(4000)}"flex"${")".repeat(4000)}} />\n`
      );
      writeFileSync(
        join(r19GenDir, "UnclosedComment.tsx"),
        `const a = ${"(".repeat(2000)}"ok"${")".repeat(2000)};\n` + "/* unclosed comment )\n".repeat(400)
      );
      const tR19Gen = performance.now();
      const r19GenOut = spawnSync(process.execPath, [checkerPath, r19GenDir], { encoding: "utf8" });
      assert.ok(performance.now() - tR19Gen < budgetMs(15000), "R19-SEC-H2/M2/M3: generated checker finishes interleaved Svelte casts, 4k helpers, deep ops & unclosed /* in <15000ms");
      assert.equal(r19GenOut.status, 0, `R19-SEC/ENG-M3: expected pass on clean R19 perf fixtures, got ${r19GenOut.status}`);

      // R20-SEC-L1 + R20-SEC-M1 + R20-SEC-M2 + R20-SEC-M5 regressions
      const r20GenDir = join(scratch, "r20-gen-perf");
      mkdirSync(r20GenDir, { recursive: true });
      writeFileSync(
        join(r20GenDir, "SvelteFalsyParen.svelte"),
        `<div class:p-[13px]={(cond && false)} />\n<div class:hidden={${"true && (".repeat(4000)}false${")".repeat(4000)}} />\n`
      );
      writeFileSync(
        join(r20GenDir, "StyledAttrs5k.tsx"),
        `import styled from 'styled-components';\nexport const X = styled.div.attrs(${"a ? () => ({ style: {} }) : ".repeat(5000)}() => ({ style: { color: "var(--ink)" } }))\`\`;\n`
      );
      writeFileSync(
        join(r20GenDir, "SvgTw3k.tsx"),
        `${"<svg><path /></svg>\n".repeat(3000)}${'export const A = () => <div className={"p-4"} />;\n'.repeat(3000)}`
      );
      const tR20Gen = performance.now();
      const r20GenOut = spawnSync(process.execPath, [checkerPath, r20GenDir], { encoding: "utf8" });
      assert.ok(performance.now() - tR20Gen < budgetMs(15000), `R20-SEC-M1/M2/M5: generated checker must finish in <15000ms, got ${Math.round(performance.now() - tR20Gen)}ms`);
      assert.equal(r20GenOut.status, 0, `R20-SEC-L1/M1/M2/M5: expected clean pass on R20 Svelte falsy paren + perf fixtures, got ${r20GenOut.status}: ${r20GenOut.stdout}`);

      // R21-SEC-M1 / M4: deep nested ${...} / object literals in className + 1500 div className elements scan cleanly
      const r21GenDir = join(scratch, "r21-gen-perf");
      mkdirSync(r21GenDir, { recursive: true });
      writeFileSync(
        join(r21GenDir, "DeepClassTpl.tsx"),
        `export const D = () => <div className={${"`${".repeat(75)}"p-2"${"}`".repeat(75)}} />;\n`
      );
      writeFileSync(
        join(r21GenDir, "ManyDivTw1500.tsx"),
        Array.from({ length: 1500 }, () => `<div className="p-2" />`).join("\n") + "\n"
      );
      const tR21Gen = performance.now();
      const r21GenOut = spawnSync(process.execPath, [checkerPath, r21GenDir], { encoding: "utf8" });
      assert.ok(performance.now() - tR21Gen < budgetMs(15000), `R21-SEC-M1/M4: generated checker must finish in <15000ms, got ${Math.round(performance.now() - tR21Gen)}ms`);
      assert.equal(r21GenOut.status, 0, `R21-SEC-M1/M4: expected clean pass, got ${r21GenOut.status}: ${r21GenOut.stdout}`);

      // R22-SEC-M2: wrapper open-tag + dense SVG/ignore containers stay linear
      const r22GenDir = join(scratch, "r22-gen-perf");
      mkdirSync(r22GenDir, { recursive: true });
      writeFileSync(
        join(r22GenDir, "WrappedTags8k.tsx"),
        "<Wrapper prop={{ items: [\n" +
          Array.from({ length: 8000 }, (_, i) => `{/* note ${i} */}<span style={{ color: "inherit" }} />`).join(",\n") +
          "\n] }} />\n"
      );
      writeFileSync(
        join(r22GenDir, "DenseSvgIgnore.tsx"),
        `${"<svg><path /></svg>\n".repeat(2500)}${Array.from({ length: 2000 }, (_, i) => `/* dsaf-ignore dsaf/important-override -- override ${i} */\n.c${i} { color: inherit !important; }`).join("\n")}\n`
      );
      const tR22Gen = performance.now();
      const r22GenOut = spawnSync(process.execPath, [checkerPath, r22GenDir], { encoding: "utf8" });
      assert.ok(performance.now() - tR22Gen < budgetMs(15000), `R22-SEC-M2: generated checker must finish in <15000ms, got ${Math.round(performance.now() - tR22Gen)}ms`);
      assert.equal(r22GenOut.status, 0, `R22-SEC-M2: expected clean pass, got ${r22GenOut.status}: ${r22GenOut.stdout}`);

      // R23-SEC-M1: 8k stacked JSX + JS comment waiver containers stay O(N) linear time (<600ms)
      const r23GenDir = join(scratch, "r23-gen-perf");
      mkdirSync(r23GenDir, { recursive: true });
      writeFileSync(
        join(r23GenDir, "StackedWaivers8k.tsx"),
        "export function Stack() {\n  return (\n    <div>\n" +
          Array.from({ length: 8000 }, (_, i) => `      {/* dsaf-ignore dsaf/important-override -- item ${i} */}`).join("\n") +
          '\n      <span className="p-2" />\n    </div>\n  );\n}\n'
      );
      writeFileSync(
        join(r23GenDir, "StackedJsWaivers8k.tsx"),
        Array.from({ length: 8000 }, (_, i) => `// dsaf-ignore dsaf/important-override -- note ${i}`).join("\n") + "\nexport const x = 1;\n"
      );
      writeFileSync(
        join(r23GenDir, "SingleLineWaivers8k.tsx"),
        "<Wrapper>" +
          Array.from({ length: 8000 }, (_, i) => `{/* dsaf-ignore dsaf/important-override -- n ${i} */}<span />`).join(" ") +
          "</Wrapper>\n"
      );
      const tR23Gen = performance.now();
      const r23GenOut = spawnSync(process.execPath, [checkerPath, r23GenDir], { encoding: "utf8" });
      assert.ok(performance.now() - tR23Gen < budgetMs(15000), `R23-SEC-M1: 8k stacked + single-line waiver containers in generated checker must finish in <15000ms, got ${Math.round(performance.now() - tR23Gen)}ms`);
      assert.equal(r23GenOut.status, 0, `R23-SEC-M1: expected clean pass on R23 stacked containers, got ${r23GenOut.status}: ${r23GenOut.stdout}`);

      // R24-ENG-L1: multi-line { /* dsaf-ignore ... */ } above inline { /* dsaf-ignore ... */ } <span /> waives that <span />
      const r24ParityDir = join(scratch, "r24-eng-l1");
      mkdirSync(r24ParityDir, { recursive: true });
      writeFileSync(
        join(r24ParityDir, "Demo.tsx"),
        [
          "export function Demo() {",
          "  return (",
          "    <div>",
          "      {",
          "        /* dsaf-ignore dsaf/important-override -- outer important waiver */",
          "      }",
          '      {/* dsaf-ignore dsaf/hardcoded-color -- inner color waiver */} <span style={{ color: "#ff0000 !important" }} />',
          '      <p style={{ outline: "none" }}>x</p>',
          "    </div>",
          "  );",
          "}",
        ].join("\n") + "\n"
      );
      const r24ParityOut = spawnSync(process.execPath, [checkerPath, r24ParityDir], { encoding: "utf8" });
      assert.equal(r24ParityOut.status, 0, `R24-ENG-L1: outer + inline waiver parity must pass, got ${r24ParityOut.status}: ${r24ParityOut.stdout}`);
    }

    // Round 1 regressions (C-09/S-93, C-10, C-11, C-24, C-25, C-38, #19-1..11)
    {
      const r1SelfFile = fileURLToPath(GUARDRAILS_MODULE_URL);
      const r1Dir = join(scratch, "r1-dialects");
      mkdirSync(join(r1Dir, "src"), { recursive: true });

      // C-09 / S-93 / #19-1: .less, .pcss, .postcss, .mdx scanning parity
      const r1LessDir = join(scratch, "r1-less");
      mkdirSync(r1LessDir, { recursive: true });
      writeFileSync(join(r1LessDir, "Button.less"), "@brand: #ff00aa;\n@apply bg-[#ff00aa];\n.btn { color: #ff00aa !important; }\n");
      const r1LessRun = runGate(checker, r1LessDir);
      assert.equal(r1LessRun.status, 1, `C-09: .less must fail checker: ${r1LessRun.stdout}`);
      assert.match(r1LessRun.stdout, /styleColors=1 .*important=1 .*twArbitrary=1/);

      const r1PcssDir = join(scratch, "r1-pcss");
      mkdirSync(r1PcssDir, { recursive: true });
      writeFileSync(join(r1PcssDir, "Card.pcss"), ".x { color: #ff00aa !important; }\n");
      writeFileSync(join(r1PcssDir, "Panel.postcss"), ".y { background: #123456; }\n");
      const r1PcssRun = runGate(checker, r1PcssDir);
      assert.equal(r1PcssRun.status, 1, `C-09: .pcss/.postcss must fail checker: ${r1PcssRun.stdout}`);
      assert.match(r1PcssRun.stdout, /styleColors=2 .*important=1/);

      const r1MdxDir = join(scratch, "r1-mdx");
      mkdirSync(r1MdxDir, { recursive: true });
      writeFileSync(join(r1MdxDir, "Guide.mdx"), "Don't\n<div style={{ color: \"#ff00aa\" }} className=\"bg-[#123456]\" />\n");
      const r1MdxRun = runGate(checker, r1MdxDir);
      assert.equal(r1MdxRun.status, 1, `C-09: .mdx must fail checker even with prose apostrophes: ${r1MdxRun.stdout}`);
      assert.match(r1MdxRun.stdout, /styleColors=1 .*twArbitrary=1/);

      // #19-4: ImageResponse exemption with JSX apostrophe and regex literal
      const r1OgDir = join(scratch, "r1-og-jsx");
      mkdirSync(r1OgDir, { recursive: true });
      writeFileSync(join(r1OgDir, "og2.tsx"), "export const Note = () => <p>Don't fail</p>;\nconst r = /'/;\nexport function GET() { return new ImageResponse(<div style={{ color: \"#ff00aa\" }} />); }\n");
      const r1OgRun = runGate(checker, r1OgDir);
      assert.equal(r1OgRun.status, 0, `#19-4: ImageResponse must tolerate JSX apostrophes & regexes: ${r1OgRun.stdout}`);

      // #19-5: HEX_RE lookbehind (?<![&\\#.])
      const r1HexLbDir = join(scratch, "r1-hex-lb");
      mkdirSync(r1HexLbDir, { recursive: true });
      writeFileSync(join(r1HexLbDir, "HexLookbehind.css"), ".a { content: \\#abc; }\n.c { color: &#123; }\n");
      writeFileSync(join(r1HexLbDir, "Icon.tsx"), "export const I = () => <svg><text>&#123;</text></svg>;\n");
      const r1HexLbRun = runGate(checker, r1HexLbDir);
      assert.equal(r1HexLbRun.status, 0, `#19-5: escaped \\#abc and HTML entity &#123; must not trigger HEX_RE: ${r1HexLbRun.stdout}`);

      // #19-6: my.min.tsx must still scan (not skipped by EXCLUDED_REL_RE)
      const r1MinTsxDir = join(scratch, "r1-min-tsx");
      mkdirSync(r1MinTsxDir, { recursive: true });
      writeFileSync(join(r1MinTsxDir, "my.min.tsx"), 'export const X = () => <div style={{ color: "#ff00aa" }} />;\n');
      const r1MinTsxRun = runGate(checker, r1MinTsxDir);
      assert.equal(r1MinTsxRun.status, 1, "#19-6: *.min.tsx source component must not be skipped");

      // C-10 / #19-7: non-git root symlink escaping outside root
      const r1NoGit = join(scratch, "r1-nogit/src");
      const r1OutSecret = join(scratch, "r1-outside-gr");
      mkdirSync(r1NoGit, { recursive: true });
      mkdirSync(r1OutSecret, { recursive: true });
      writeFileSync(join(r1OutSecret, "bad.css"), ".x { color: #ff00aa; }\n");
      if (trySymlink(r1OutSecret, join(r1NoGit, "escape"), "dir")) {
        assert.equal(runGate(checker, join(scratch, "r1-nogit")).status, 0, "C-10: non-git symlink escape must be skipped");
      }

      // C-11 / #19-2: --plugin partial dark palette and conflicting mid-gray canvas both produce 0 contrastFailures
      for (const [label, colorsBody] of [
        ["dark-partial", "- `--color-canvas`: `#0f172a`\n- `--color-ink`: `#f8fafc`\n- `--color-primary`: `#60a5fa`\n"],
        ["midgray-canvas", "- `--color-canvas`: `#64748b`\n"],
      ]) {
        const pRepo = join(scratch, `r1-dm-${label}`);
        const pOut = join(scratch, `r1-dm-out-${label}`);
        mkdirSync(pRepo, { recursive: true });
        writeFileSync(join(pRepo, "package.json"), JSON.stringify({ name: `p-${label}`, dependencies: { react: "^19.0.0" } }));
        writeFileSync(join(pRepo, "DESIGN.md"), `# ${label}\n\n## Colors\n${colorsBody}`);
        const files = generateGuardrails({ targetDir: pRepo, outDir: pOut, plugin: true, pluginName: `p-${label}` });
        const dmFile = files.find((f) => f.endsWith("DESIGN.md"));
        const dmAudit = auditDesignMd(dmFile);
        assert.equal(dmAudit.summary.contrastFailures, 0, `C-11 (${label}): plugin DESIGN.md must have 0 contrastFailures: ${JSON.stringify(dmAudit.findings)}`);
      }

      // #19-8: @tailwindcss/vite infers tailwind stack in --plugin
      const r1TwV4 = join(scratch, "r1-tw-v4");
      const r1TwV4Out = join(scratch, "r1-tw-v4-out");
      mkdirSync(r1TwV4, { recursive: true });
      writeFileSync(join(r1TwV4, "package.json"), JSON.stringify({ name: "tw-v4", devDependencies: { "@tailwindcss/vite": "^4.0.0" } }));
      writeFileSync(join(r1TwV4, "Card.tsx"), 'export const Card = () => <div className="bg-[#ff00aa]" />;\n');
      const twV4Files = generateGuardrails({ targetDir: r1TwV4, outDir: r1TwV4Out, plugin: true });
      const twV4Checker = twV4Files.find((f) => f.endsWith("check-design-discipline.mjs"));
      assert.equal(runGate(twV4Checker, r1TwV4).status, 1, "#19-8: @tailwindcss/vite plugin checker must gate Tailwind arbitrary classes");

      // C-25 / #19-3: --out . and --plugin --out <targetDir> succeed
      const r1DotTarget = join(scratch, "r1-dot-target");
      const r1DotOut = join(scratch, "r1-dot-out");
      mkdirSync(r1DotTarget, { recursive: true });
      mkdirSync(r1DotOut, { recursive: true });
      const r1DotCli = spawnSync(process.execPath, [r1SelfFile, r1DotTarget, "--out", "."], { cwd: r1DotOut, encoding: "utf8" });
      assert.equal(r1DotCli.status, 0, `C-25: --out . must succeed: ${r1DotCli.stderr}`);
      const r1SameTarget = join(scratch, "r1-same-plugin");
      mkdirSync(r1SameTarget, { recursive: true });
      writeFileSync(join(r1SameTarget, "package.json"), JSON.stringify({ name: "same-plugin" }));
      const r1SameCli = spawnSync(process.execPath, [r1SelfFile, r1SameTarget, "--plugin", "--out", r1SameTarget], { encoding: "utf8" });
      assert.equal(r1SameCli.status, 0, `C-25: --plugin --out <targetDir> must succeed: ${r1SameCli.stderr}`);

      // C-24 / #19-10: DSAF_MAX_FILE_BYTES=0 disables cap (scans >2MB file)
      const r1BigDir = join(scratch, "r1-big-zero");
      mkdirSync(r1BigDir, { recursive: true });
      writeFileSync(join(r1BigDir, "big.css"), `.bad { color: #ff00aa; }\n${"/* pad */\n".repeat(250_000)}`);
      assert.equal(runGate(checker, r1BigDir, { DSAF_MAX_FILE_BYTES: "0" }).status, 1, "C-24: DSAF_MAX_FILE_BYTES=0 must disable size cap");

      // #19-9: atomic pre-validation on guardrails & --llms-txt --llms-full
      const r1SymOut = join(scratch, "r1-sym-atomic");
      mkdirSync(r1SymOut, { recursive: true });
      const r1SecYml = join(scratch, "r1-secret.yml");
      writeFileSync(r1SecYml, "keep: true\n");
      if (trySymlink(r1SecYml, join(r1SymOut, "dsaf-regression-gate.yml"), "file")) {
        assert.throws(() => generateGuardrails({ targetDir: r1DotTarget, outDir: r1SymOut }), /symlink/i);
        assert.equal(existsSync(join(r1SymOut, "check-design-discipline.mjs")), false, "#19-9: check-design-discipline.mjs must not be written when sibling is symlink");
      }

      const r1LlmsOut = join(scratch, "r1-llms-atomic");
      mkdirSync(r1LlmsOut, { recursive: true });
      const r1SecFull = join(scratch, "r1-secret-full.txt");
      writeFileSync(r1SecFull, "keep\n");
      if (trySymlink(r1SecFull, join(r1LlmsOut, "llms-full.txt"), "file")) {
        assert.throws(() => generateGuardrails({ targetDir: r1DotTarget, outDir: r1LlmsOut, llmsTxt: true, llmsFull: true }), /symlink/i);
        assert.equal(existsSync(join(r1LlmsOut, "llms.txt")), false, "#19-9: llms.txt must not be written when llms-full.txt is symlink");
      }

      // #19-11 & C-38: CLI arg sanitization, regular-file target rejection, --plugin+--llms-txt rejection, @apply under css stack, EACCES exit 2
      const escFlagRun = spawnSync(process.execPath, [r1SelfFile, `--bad\x1b[31mflag`], { encoding: "utf8" });
      assert.equal(escFlagRun.status, 2);
      assert.equal(escFlagRun.stderr.includes("\x1b"), false, "#19-11a: CLI parse error must escape ANSI");
      const r1FileTarget = join(scratch, "r1-file-target.txt");
      writeFileSync(r1FileTarget, "not a dir\n");
      assert.equal(spawnSync(process.execPath, [r1SelfFile, r1FileTarget, "--out", r1DotOut], { encoding: "utf8" }).status, 2, "#19-11b: regular file target must exit 2");
      assert.equal(spawnSync(process.execPath, [r1SelfFile, r1DotTarget, "--plugin", "--llms-txt"], { encoding: "utf8" }).status, 2, "#19-11c: --plugin + --llms-txt must exit 2");
      // Flags the selected output would ignore are refused with exit 2, not dropped.
      for (const extra of [
        ["--llms-txt", "--stack", "css"],
        ["--llms-full", "--mode", "P"],
        ["--llms-txt", "--design-md"],
        ["--llms-txt", "--plugin-name", "x"],
        ["--plugin", "--design-md", "--out", join(scratch, "ign-plugin-out")],
        ["--out", join(scratch, "ign-pn-out"), "--plugin-name", "x"],
      ]) {
        const ignRun = spawnSync(process.execPath, [r1SelfFile, r1DotTarget, ...extra], { encoding: "utf8" });
        assert.equal(ignRun.status, 2, `ignored flag combination must exit 2: ${extra.join(" ")}`);
        assert.match(ignRun.stderr, /cannot be combined|requires --plugin/);
      }

      // The generated workflow and rules call the checker in the actual --out directory (relative to the target,
      // POSIX separators); an --out outside the target keeps the default .dsaf-guardrails.
      {
        const wfTarget = join(scratch, "wf-out-target");
        mkdirSync(wfTarget, { recursive: true });
        for (const [outRel, expectRun, expectDoc] of [
          [".dsaf-guardrails", "run: node .dsaf-guardrails/check-design-discipline.mjs .", "`node .dsaf-guardrails/check-design-discipline.mjs`"],
          [join("tools", "guard"), "run: node tools/guard/check-design-discipline.mjs .", "`node tools/guard/check-design-discipline.mjs`"],
          ["my guard", "run: |\n          node 'my guard/check-design-discipline.mjs' .", "`node 'my guard/check-design-discipline.mjs'`"],
        ]) {
          generateGuardrails({ targetDir: wfTarget, outDir: join(wfTarget, outRel) });
          const wfYml = readFileSync(join(wfTarget, outRel, "dsaf-regression-gate.yml"), "utf8");
          assert.ok(wfYml.includes(expectRun), `workflow uses the --out path (${outRel}): ${wfYml}`);
          assert.ok(readFileSync(join(wfTarget, outRel, "AGENTS-dsaf-rules.md"), "utf8").includes(expectDoc), `rules use the --out path (${outRel})`);
        }
        const wfOutside = join(scratch, "wf-out-outside");
        generateGuardrails({ targetDir: wfTarget, outDir: wfOutside });
        assert.ok(readFileSync(join(wfOutside, "dsaf-regression-gate.yml"), "utf8").includes("run: node .dsaf-guardrails/check-design-discipline.mjs ."), "an --out outside the target keeps the default path");
      }

      // The generated checker lists every in-scope file it did not analyse, and DSAF_FAIL_ON_SKIPPED=1 makes that fail.
      {
        const skDir = join(scratch, "skip-report");
        const skOut = join(scratch, "skip-report-out");
        mkdirSync(skDir, { recursive: true });
        writeFileSync(join(skDir, "big.css"), ".a{color:#ff0000}\n/*" + "x".repeat(1_100_000) + "*/\n");
        writeFileSync(join(skDir, "min.css"), ".a{color:#ff0000}" + ".b{margin:0}".repeat(10_000) + "\n");
        writeFileSync(join(skDir, "bin.css"), Buffer.concat([Buffer.from(".a{color:#ff0000}\n"), Buffer.alloc(3), Buffer.from("x".repeat(9000))]));
        generateGuardrails({ targetDir: skDir, outDir: skOut, stack: "css" });
        const skChecker = join(skOut, "check-design-discipline.mjs");
        const skRun = runGate(skChecker, skDir);
        assert.equal(skRun.status, 0, "skips alone do not fail the gate by default");
        assert.match(skRun.stdout, /DSAF_DISCIPLINE_SKIPPED: 3 file\(s\) not analysed/);
        assert.match(skRun.stdout, /~ big\.css: too-large \(\d+ bytes > 1000000, DSAF_MAX_FILE_BYTES\)/, "default size cap matches the documented 1000000");
        assert.match(skRun.stdout, /~ min\.css: minified/);
        assert.match(skRun.stdout, /~ bin\.css: binary-content/);
        const skFail = runGate(skChecker, skDir, { DSAF_FAIL_ON_SKIPPED: "1" });
        assert.equal(skFail.status, 1, "DSAF_FAIL_ON_SKIPPED=1 fails the gate on skipped files");
        assert.match(skFail.stderr, /DSAF_DISCIPLINE_GATE_FAILED/);
        writeFileSync(join(skDir, "ok.css"), ".a{color:var(--c)}\n");
        for (const f of ["big.css", "min.css", "bin.css"]) rmSync(join(skDir, f));
        const skClean = runGate(skChecker, skDir, { DSAF_FAIL_ON_SKIPPED: "1" });
        assert.equal(skClean.status, 0, "nothing skipped: DSAF_FAIL_ON_SKIPPED=1 passes");
        assert.doesNotMatch(skClean.stdout, /DSAF_DISCIPLINE_SKIPPED/);
      }

      const r1CssStackDir = join(scratch, "r1-css-stack");
      const r1CssStackOut = join(scratch, "r1-css-stack-out");
      mkdirSync(r1CssStackDir, { recursive: true });
      mkdirSync(r1CssStackOut, { recursive: true });
      writeFileSync(join(r1CssStackDir, "a.css"), "@apply bg-[#123456];\n");
      const [cssStackChecker] = generateGuardrails({ targetDir: r1CssStackDir, outDir: r1CssStackOut, stack: "css" });
      const cssStackRun = runGate(cssStackChecker, r1CssStackDir);
      assert.equal(cssStackRun.status, 0, `#19-11d: @apply arbitrary color must be masked from styleColors under --stack css: ${cssStackRun.stdout}`);

      if (process.platform !== "win32" && (typeof process.getuid !== "function" || process.getuid() !== 0)) {
        const r1Unreadable = join(scratch, "r1-eacces");
        mkdirSync(r1Unreadable, { recursive: true });
        const unrdFile = join(r1Unreadable, "locked.css");
        writeFileSync(unrdFile, ".a { color: #ff00aa; }\n");
        chmodSync(unrdFile, 0o000);
        try {
          const eaccesRun = runGate(checker, r1Unreadable);
          assert.equal(eaccesRun.status, 2, "C-38: unreadable file must exit 2 cleanly instead of uncaught throw");
          assert.doesNotMatch(eaccesRun.stderr, /at readFileSync/);
        } finally {
          chmodSync(unrdFile, 0o644);
        }

        // C2-14: unreadable subdirectory must fail closed with exit 2 (not exit 0)
        const r2UnreadableDir = join(scratch, "r2-eacces-dir");
        const r2LockedSub = join(r2UnreadableDir, "locked-sub");
        mkdirSync(r2LockedSub, { recursive: true });
        writeFileSync(join(r2LockedSub, "bad.css"), ".a { color: #ff00aa; }\n");
        chmodSync(r2LockedSub, 0o000);
        try {
          const dirErrRun = runGate(checker, r2UnreadableDir);
          assert.equal(dirErrRun.status, 2, `C2-14: unreadable directory must exit 2: ${dirErrRun.stdout}\n${dirErrRun.stderr}`);
          assert.match(dirErrRun.stderr, /Failed to read directory/);
        } finally {
          chmodSync(r2LockedSub, 0o755);
        }
        const dirOkRun = runGate(checker, r2UnreadableDir);
        assert.equal(dirOkRun.status, 1, "C2-14 control: restored readable subdir reveals bad.css");
      }

      // C2-01: .mdx regex-literal skipping & template ${...} nesting in projectMdxAsAstro
      {
        const r2MdxDir = join(scratch, "r2-mdx-regex");
        const r2MdxOut = join(scratch, "r2-mdx-out");
        mkdirSync(r2MdxDir, { recursive: true });
        mkdirSync(r2MdxOut, { recursive: true });
        const [mdxChecker] = generateGuardrails({ targetDir: r2MdxDir, outDir: r2MdxOut, stack: "react" });
        writeFileSync(join(r2MdxDir, "Doc.mdx"), 'export const re = /`/;\n\n<div style={{ color: "#ff00aa" }} />\n');
        writeFileSync(join(r2MdxDir, "Cmt.mdx"), 'export const x = `a ${/* ` */ 1}`;\n\n<div style={{ color: "#ff00aa" }} />\n');
        writeFileSync(join(r2MdxDir, "Doc3.mdx"), '<Widget re={/["}]/} style={{ color: "#ff00aa" }} />\n<div style={{ color: "#123456" }} />\n');
        const r2MdxFail = runGate(mdxChecker, r2MdxDir);
        assert.equal(r2MdxFail.status, 1, `C2-01: .mdx files with regex/template traps must fail: ${r2MdxFail.stdout}`);
        assert.match(r2MdxFail.stdout, /styleColors=4 \(max 0\)/, `C2-01: expected all 4 style colors across Doc/Cmt/Doc3: ${r2MdxFail.stdout}`);
        const r2MdxClean = join(scratch, "r2-mdx-clean");
        mkdirSync(r2MdxClean, { recursive: true });
        writeFileSync(join(r2MdxClean, "Clean.mdx"), 'export const re = /`/;\nexport const x = `a ${/* ` */ 1}`;\n\n<div className="text-fg" />\n');
        assert.equal(runGate(mdxChecker, r2MdxClean).status, 0, "C2-01 clean control: clean .mdx with regex/template must pass");
      }

      // C2-02: --plugin normalizes case-variant & mode-prefixed DESIGN.md palette keys before contrast check
      {
        for (const [tag, yamlColors] of [
          ["case", '  Canvas: "#000000"\n  Ink: "#000000"'],
          ["light-prefix", '  light-ink: "#ffffff"\n  light-canvas: "#ffffff"'],
          ["dark-case", '  dark:\n    Canvas: "#ffffff"\n    Ink: "#ffffff"'],
        ]) {
          const r2PlugRepo = join(scratch, `r2-plug-${tag}`);
          const r2PlugOut = join(scratch, `r2-plug-out-${tag}`);
          mkdirSync(r2PlugRepo, { recursive: true });
          writeFileSync(join(r2PlugRepo, "DESIGN.md"), `---\nname: Demo\ncolors:\n${yamlColors}\n---\n\n# Demo\n`);
          const plugFiles = generateGuardrails({ targetDir: r2PlugRepo, outDir: r2PlugOut, plugin: true });
          const dmOut = plugFiles.find((p) => p.endsWith("DESIGN.md"));
          assert.ok(dmOut, `C2-02 (${tag}): plugin must emit DESIGN.md`);
          const dmRes = auditDesignMd(dmOut, { skipExternalRefs: true });
          assert.equal(dmRes.summary.contrastFailures, 0, `C2-02 (${tag}): emitted DESIGN.md must have 0 contrastFailures, got ${dmRes.summary.contrastFailures}: ${JSON.stringify(dmRes.findings)}`);
        }
        const r2PlugGood = join(scratch, "r2-plug-good");
        const r2PlugGoodOut = join(scratch, "r2-plug-good-out");
        mkdirSync(r2PlugGood, { recursive: true });
        writeFileSync(join(r2PlugGood, "DESIGN.md"), '---\nname: Good\ncolors:\n  Canvas: "#ffffff"\n  Ink: "#0f172a"\n  light-primary: "#1e40af"\n---\n\n# Good\n');
        const goodFiles = generateGuardrails({ targetDir: r2PlugGood, outDir: r2PlugGoodOut, plugin: true });
        const goodDm = goodFiles.find((p) => p.endsWith("DESIGN.md"));
        const goodDmRes = auditDesignMd(goodDm, { skipExternalRefs: true });
        assert.equal(goodDmRes.summary.contrastFailures, 0, "C2-02 clean control: valid case/light-prefixed palette emits 0 contrastFailures");
        assert.match(readFileSync(goodDm, "utf8"), /primary:\s*"#1e40af"/i, "C2-02 clean control: valid light-primary is preserved");
      }

      // C2-13: .mjs and .cjs files participate in markup/style/waiver scanning under react/tailwind
      {
        const r2MjsDir = join(scratch, "r2-mjs-cjs");
        const r2MjsOut = join(scratch, "r2-mjs-cjs-out");
        mkdirSync(r2MjsDir, { recursive: true });
        mkdirSync(r2MjsOut, { recursive: true });
        const [reactChecker] = generateGuardrails({ targetDir: r2MjsDir, outDir: r2MjsOut, stack: "react" });
        writeFileSync(join(r2MjsDir, "Card.mjs"), 'export const Card = () => <div className="bg-[#123456]" style={{ color: "#ff00aa" }} />;\n');
        writeFileSync(join(r2MjsDir, "Box.cjs"), 'module.exports = () => <div className="bg-[#123456]" style={{ color: "#ff00aa" }} />;\n');
        const mjsFail = runGate(reactChecker, r2MjsDir);
        assert.equal(mjsFail.status, 1, `C2-13: .mjs and .cjs JSX drift must fail: ${mjsFail.stdout}`);
        assert.match(mjsFail.stdout, /styleColors=2 \(max 0\).*twArbitrary=2 \(max 0\)/, `C2-13: expected 2 styleColors & 2 twArbitrary: ${mjsFail.stdout}`);
        const r2MjsClean = join(scratch, "r2-mjs-clean");
        mkdirSync(r2MjsClean, { recursive: true });
        writeFileSync(join(r2MjsClean, "Clean.mjs"), "export const Clean = () => <div title=\"don't\" className=\"text-fg\" />;\n");
        assert.equal(runGate(reactChecker, r2MjsClean).status, 0, "C2-13 clean control: .mjs apostrophe & tokenized classes must pass");
      }

      // C2-23 & C2-24: CRLF DESIGN.md in llms-full.txt has no \x0d, and case-colliding --llms-txt --llms-full --out rejects on darwin/win32
      {
        const r2LlmsDir = join(scratch, "r2-llms-crlf");
        mkdirSync(r2LlmsDir, { recursive: true });
        writeFileSync(join(r2LlmsDir, "DESIGN.md"), "---\r\nname: Demo\r\n---\r\n\r\n# Demo\r\n\r\nBody line\r\n");
        const crlfFullOut = join(scratch, "r2-llms-full-crlf.txt");
        const crlfRes = spawnSync(process.execPath, [r1SelfFile, r2LlmsDir, "--llms-full", "--out", crlfFullOut], { encoding: "utf8" });
        assert.equal(crlfRes.status, 0, `C2-23: --llms-full failed: ${crlfRes.stderr}`);
        const crlfText = readFileSync(crlfFullOut, "utf8");
        assert.equal(crlfText.includes("\\x0d"), false, "C2-23: CRLF DESIGN.md must not emit literal \\x0d in llms-full.txt");
        assert.match(crlfText, /name: Demo\n/);

        const colOutDir = join(scratch, "r2-llms-col");
        mkdirSync(colOutDir, { recursive: true });
        if (process.platform === "darwin" || process.platform === "win32") {
          const colRun = spawnSync(process.execPath, [r1SelfFile, r2LlmsDir, "--llms-txt", "--llms-full", "--out", join(colOutDir, "LLMS-FULL.TXT")], { encoding: "utf8" });
          assert.equal(colRun.status, 2, `C2-24: case-colliding --llms-txt --llms-full --out must exit 2: ${colRun.stdout}\n${colRun.stderr}`);
          assert.match(colRun.stderr, /collide/i);
        }
        const okLlmsRun = spawnSync(process.execPath, [r1SelfFile, r2LlmsDir, "--llms-txt", "--llms-full", "--out", join(colOutDir, "custom-llms.txt")], { encoding: "utf8" });
        assert.equal(okLlmsRun.status, 0, `C2-24 clean control: distinct --out must exit 0: ${okLlmsRun.stderr}`);
      }

      // C3-08: skipJsRegexLiteral & stripComments alignment (<, >, instanceof, // line comment before regex, <div> / 2 arithmetic)
      {
        const r3MdxDir = join(scratch, "r3-c308-fail");
        const r3MdxOut = join(scratch, "r3-c308-out");
        mkdirSync(r3MdxDir, { recursive: true });
        mkdirSync(r3MdxOut, { recursive: true });
        const [r3Checker] = generateGuardrails({ targetDir: r3MdxDir, outDir: r3MdxOut, stack: "react" });
        writeFileSync(join(r3MdxDir, "MdxGt.mdx"), 'export const a = x > /`/;\n\n<div style={{ color: "#ff00aa" }} />\n');
        writeFileSync(join(r3MdxDir, "MdxLineCmt.mdx"), 'export function f() {\n  return // note\n  /`/;\n}\n\n<div style={{ color: "#ff00aa" }} />\n');
        writeFileSync(join(r3MdxDir, "MdxInstanceof.mdx"), 'export const a = x instanceof /`/;\n\n<div style={{ color: "#ff00aa" }} />\n');
        writeFileSync(join(r3MdxDir, "MdxDivSlash.mdx"), 'export const a = <div> / 2 + ` / 1`;\n\n<div style={{ color: "#ff00aa" }} />\n');
        writeFileSync(join(r3MdxDir, "MdxDivExpr.mdx"), '<Widget x={<div> / 2 + ` / 1`} />\n\n<div style={{ color: "#ff00aa" }} />\n');
        writeFileSync(join(r3MdxDir, "MdxDotKw.mdx"), 'export const a = obj.instanceof / 2 + ` / 1`;\n\n<div style={{ color: "#ff00aa" }} />\n');
        const c308Fail = runGate(r3Checker, r3MdxDir);
        assert.equal(c308Fail.status, 1, `C3-08: MDX regex/div edge cases must fail gate: ${c308Fail.stdout}`);
        assert.match(c308Fail.stdout, /styleColors=6 \(max 0\)/, `C3-08: expected all 6 styleColors across MDX cases: ${c308Fail.stdout}`);

        const r3CleanDir = join(scratch, "r3-c308-clean");
        mkdirSync(r3CleanDir, { recursive: true });
        writeFileSync(
          join(r3CleanDir, "TsxGtComment.tsx"),
          'export const a = x > /`/.test(y);\nexport const b = x < /`/.test(y);\n/* style={{ color: "#ff00aa" }} */\nexport const Ok = () => <div className="text-fg" />;\n'
        );
        writeFileSync(
          join(r3CleanDir, "TsxDivClean.tsx"),
          'export const A = () => <div>{1}</div> / 2 / 3;\n/* style={{ color: "#ff00aa" }} */\nexport const Ok2 = () => <div className="text-fg" />;\n'
        );
        const c308Clean = runGate(r3Checker, r3CleanDir);
        assert.equal(c308Clean.status, 0, `C3-08 clean control: TSX >/< regex and </div> / 2 must strip comments cleanly: ${c308Clean.stdout}`);
      }

      // C3-09: O(N) unclosed-delimiter caching for url(, findColorFnParenEnd, and maskSupportsPreludesForFn
      {
        const perfOut = join(scratch, "r3-c309-out");
        mkdirSync(perfOut, { recursive: true });
        const [perfChecker] = generateGuardrails({ targetDir: appDir, outDir: perfOut, stack: "tailwind" });
        const perfFixtures = [
          ["unclosed-url.css", "url(".repeat(8000) + "\n.bad { color: #ff00aa; }\n", 1],
          ["unclosed-apply-url.css", "@apply url(".repeat(5000) + "\n.bad { color: #ff00aa; }\n", 1],
          ["unclosed-apply-semi.css", "@apply url(x; ".repeat(5000) + "\n.bad { color: #ff00aa; }\n", 1],
          ["unclosed-supports.css", "@supports (".repeat(8000) + "\n@supports (color: red) { .bad { color: rgb(255, 0, 170); } }\n", 1],
          ["unclosed-supports-close.css", "@supports (".repeat(5000) + ")".repeat(5000) + " {}\n", 0],
          ["unclosed-rgb.css", "rgb(".repeat(8000) + "\n.bad { color: #ff00aa; }\n", 1],
          ["unclosed-url-token.css", "@theme { --a: url(\n}\n".repeat(2500) + ".bad { color: #ff00aa; }\n", 1],
          ["unclosed-url-token-clean.css", "@theme { --a: url(".repeat(2500) + "\n", 0],
          ["unclosed-url-cprop.css", ".bad { color: #ff00aa; }\n--a: " + "url(".repeat(8000) + "\n", 1],
          ["unclosed-url-cprop-clean.css", "--a: url(".repeat(8000) + "\n", 0],
          ["unclosed-quoted-url.css", '"'.concat("url(".repeat(5000), '"\n.bad { color: #ff00aa; }\n'), 1],
          ["supports-prelude-clean.css", "@supports (color: rgb(255, 0, 170)) { .ok { color: var(--fg); } }\n", 0],
        ];
        for (const [fname, body, expStatus] of perfFixtures) {
          const pDir = join(scratch, `r3-c309-${fname}`);
          mkdirSync(pDir, { recursive: true });
          writeFileSync(join(pDir, fname), body);
          const t0 = performance.now();
          const res = runGate(perfChecker, pDir);
          const dt = performance.now() - t0;
          assert.equal(res.status, expStatus, `C3-09 (${fname}): expected exit ${expStatus}, got ${res.status}: ${res.stdout}`);
          assert.ok(dt < 15000, `C3-09 (${fname}): expected < 15000ms (O(N)), took ${dt.toFixed(1)}ms`);
        }
      }

      // C3-12: --plugin strips UTF-8 BOM from package.json before JSON.parse
      {
        const bomPlugRepo = join(scratch, "r3-bom-plug");
        const bomPlugOut = join(scratch, "r3-bom-plug-out");
        mkdirSync(bomPlugRepo, { recursive: true });
        writeFileSync(join(bomPlugRepo, "package.json"), `\uFEFF${JSON.stringify({ name: "@acme/ui-tokens" })}`);
        const plugFiles = generateGuardrails({ targetDir: bomPlugRepo, outDir: bomPlugOut, plugin: true });
        const plugManifest = plugFiles.find((f) => f.endsWith("plugin.json"));
        assert.ok(plugManifest, "C3-12: plugin manifest must be generated");
        assert.equal(JSON.parse(readFileSync(plugManifest, "utf8")).name, "acme-ui-tokens-ds-plugin", "C3-12: BOM-prefixed package.json#name must drive plugin name");

        const plainPlugRepo = join(scratch, "r3-plain-plug");
        const plainPlugOut = join(scratch, "r3-plain-plug-out");
        mkdirSync(plainPlugRepo, { recursive: true });
        writeFileSync(join(plainPlugRepo, "package.json"), JSON.stringify({ name: "@acme/ui-tokens" }));
        const plainFiles = generateGuardrails({ targetDir: plainPlugRepo, outDir: plainPlugOut, plugin: true });
        const plainManifest = plainFiles.find((f) => f.endsWith("plugin.json"));
        assert.equal(JSON.parse(readFileSync(plainManifest, "utf8")).name, "acme-ui-tokens-ds-plugin", "C3-12 clean control: non-BOM package.json#name matches");
      }

      // C4-01: projectMdxAsAstro exprEnd skips // line comments inside MDX {...} expressions
      {
        const c401Out = join(scratch, "r4-c401-out");
        mkdirSync(c401Out, { recursive: true });
        const [c401Checker] = generateGuardrails({ targetDir: appDir, outDir: c401Out, stack: "react" });

        const c401FailDir = join(scratch, "r4-c401-fail");
        mkdirSync(c401FailDir, { recursive: true });
        writeFileSync(join(c401FailDir, "A1.mdx"), '<Widget\n  x={fn(\n    // it\'s fine\n    1\n  )}\n  className="bg-[#ff00aa]"\n/>\n');
        writeFileSync(join(c401FailDir, "A7.mdx"), '<div style={{ color: "#ff00aa" }} x={fn(\n  // it\'s fine\n  1\n)} />\n');
        writeFileSync(join(c401FailDir, "M1.mdx"), '<Widget x={x > // note\n  /`/.test(y)} style={{ color: "#ff00aa" }} />\n');
        const c401Fail = runGate(c401Checker, c401FailDir);
        assert.equal(c401Fail.status, 1, `C4-01: MDX expr // comment cases must fail gate: ${c401Fail.stdout}`);
        assert.match(c401Fail.stdout, /styleColors=2 \(max 0\).*twArbitrary=1 \(max 0\)/, `C4-01: expected 2 styleColors & 1 twArbitrary: ${c401Fail.stdout}`);

        const c401CleanDir = join(scratch, "r4-c401-clean");
        mkdirSync(c401CleanDir, { recursive: true });
        writeFileSync(
          join(c401CleanDir, "Clean.mdx"),
          '<Widget x={fn(\n  // it\'s fine\n  1\n)} y={x > // note\n  /`/.test(y)} className="text-fg" />\n'
        );
        assert.equal(runGate(c401Checker, c401CleanDir).status, 0, "C4-01 clean control: MDX expr // comments with clean styling must pass");
      }

      // C4-02: skipJsRegexLiteral + isTsNonNullBang handle lastSig === "kw" across // line comments
      {
        const c402Out = join(scratch, "r4-c402-out");
        mkdirSync(c402Out, { recursive: true });
        const [c402Checker] = generateGuardrails({ targetDir: appDir, outDir: c402Out, stack: "react" });

        const c402FailDir = join(scratch, "r4-c402-fail");
        mkdirSync(c402FailDir, { recursive: true });
        writeFileSync(
          join(c402FailDir, "Unwaived.tsx"),
          'function helper(y: string) {\n  return // note\n  /`/.test(y);\n}\n(helper("a"))! // trailing comment\n/ 2 + ` / 1`;\nexport const Hero = () => <div style={{ color: "#ff00aa" }} />;\n'
        );
        const c402Fail = runGate(c402Checker, c402FailDir);
        assert.equal(c402Fail.status, 1, `C4-02: unwaived TSX after kw+//+regex must fail: ${c402Fail.stdout}`);
        assert.match(c402Fail.stdout, /styleColors=1 \(max 0\)/, `C4-02: expected 1 styleColor: ${c402Fail.stdout}`);

        const c402CleanDir = join(scratch, "r4-c402-clean");
        mkdirSync(c402CleanDir, { recursive: true });
        writeFileSync(
          join(c402CleanDir, "Waived.tsx"),
          'function helper(y: string) {\n  return // note\n  /`/.test(y);\n}\n(helper("a"))! // trailing comment\n/ 2 + ` / 1`;\n// dsaf-ignore dsaf/hardcoded-color -- brand legacy hero exception\nexport const Hero = () => <div style={{ color: "#ff00aa" }} />;\n'
        );
        writeFileSync(
          join(c402CleanDir, "WaivedBang.tsx"),
          'function helper(y: string) {\n  return // note\n  /`/.test(y);\n}\nif (true) {\n  const z = (helper(return // note\n    /`/.test("a") ? "a" : "b"))! // trailing\n  / 2 + ` / 1`;\n}\n// dsaf-ignore dsaf/tailwind-arbitrary -- brand legacy hero exception\nexport const Hero = () => <div className="bg-[#ff00aa]" />;\n'
        );
        writeFileSync(
          join(c402CleanDir, "MemberKw.tsx"),
          'const obj = { return: 10 };\nexport const x = obj.return // note\n  / 2 / 3 + ` / 1`;\n// dsaf-ignore dsaf/hardcoded-color -- brand legacy hero exception\nexport const Hero = () => <div style={{ color: "#ff00aa" }} />;\n'
        );
        const c402Clean = runGate(c402Checker, c402CleanDir);
        assert.equal(c402Clean.status, 0, `C4-02 clean control: waived TSX after return // + regex and member .return must pass: ${c402Clean.stdout}`);
      }

      // C4-03: findBalancedDelimEnd ignores void HTML tags & skips <!-- ... --> inside jsxCtxStack
      {
        const c403Out = join(scratch, "r4-c403-out");
        mkdirSync(c403Out, { recursive: true });
        const [c403Checker] = generateGuardrails({ targetDir: appDir, outDir: c403Out, stack: "react" });

        const c403FailDir = join(scratch, "r4-c403-fail");
        mkdirSync(c403FailDir, { recursive: true });
        writeFileSync(join(c403FailDir, "Void.mdx"), '<Widget prop={cond ? <hr> : <span />} className="bg-[#ff00aa]" />\n');
        writeFileSync(
          join(c403FailDir, "VoidComment.astro"),
          '---\n---\n<Widget prop={<div><!-- } --><span><br>}</span></div>} style={{ color: "#ff00aa" }} />\n'
        );
        writeFileSync(
          join(c403FailDir, "VoidLinkComp.astro"),
          '---\n---\n<Widget prop={<Link>don\'t</Link>} style={{ color: "#112233" }} />\n'
        );
        const c403Fail = runGate(c403Checker, c403FailDir);
        assert.equal(c403Fail.status, 1, `C4-03: JSX prop with void HTML tag / HTML comment must still catch trailing drift: ${c403Fail.stdout}`);
        assert.match(c403Fail.stdout, /styleColors=2 \(max 0\).*twArbitrary=1 \(max 0\)/, `C4-03: expected 2 styleColors & 1 twArbitrary: ${c403Fail.stdout}`);

        const c403CleanDir = join(scratch, "r4-c403-clean");
        mkdirSync(c403CleanDir, { recursive: true });
        writeFileSync(join(c403CleanDir, "Clean.mdx"), '<Widget prop={cond ? <hr> : <span />} className="text-fg" />\n');
        writeFileSync(
          join(c403CleanDir, "CleanComment.astro"),
          '---\n---\n<Widget prop={<div><!-- } --><span><br>}</span></div>} class="text-fg" />\n'
        );
        writeFileSync(join(c403CleanDir, "CleanLinkComp.astro"), '---\n---\n<Widget prop={<Link>don\'t</Link>} class="text-fg" />\n');
        assert.equal(runGate(c403Checker, c403CleanDir).status, 0, "C4-03 clean control: clean JSX void/comment props must pass");
      }

      // C4-04: O(N) scaling in findLineCommentStartOnLine / isTsNonNullBang and projectLessAsScss handleStmt
      {
        const c404Out = join(scratch, "r4-c404-out");
        mkdirSync(c404Out, { recursive: true });
        const [c404Checker] = generateGuardrails({ targetDir: appDir, outDir: c404Out, stack: "react" });
        const c404Cases = [
          ["tsx-id.tsx", '"/*"\n' + "a // c\n / 2\n".repeat(12000) + '\n// dsaf-ignore dsaf/hardcoded-color -- brand legacy hero exception\nexport const Ok = () => <div style={{ color: "#ff00aa" }} />;\n', 0],
          ["tsx-kw.tsx", '"/*"\n' + "return // c\n / 2\n".repeat(10000) + '\nexport const Bad = () => <div style={{ color: "#ff00aa" }} />;\n', 1],
          ["tsx-bang.tsx", '"/*"\n' + "(a)! // c\n / 2\n".repeat(8000) + '\nexport const Bad = () => <div style={{ color: "#ff00aa" }} />;\n', 1],
          ["less-clean.less", ".a(\n".repeat(15000) + ")".repeat(15000) + "{}\n", 0],
          ["less-bad.less", ".a(\n".repeat(15000) + ")".repeat(15000) + "{}\n.bad { color: #ff00aa; }\n", 1],
        ];
        for (const [fname, body, expStatus] of c404Cases) {
          const pDir = join(scratch, `r4-c404-${fname}`);
          mkdirSync(pDir, { recursive: true });
          writeFileSync(join(pDir, fname), body);
          const t0 = performance.now();
          const res = runGate(c404Checker, pDir);
          const dt = performance.now() - t0;
          assert.equal(res.status, expStatus, `C4-04 (${fname}): expected exit ${expStatus}, got ${res.status}: ${res.stdout}`);
          assert.ok(dt < 15000, `C4-04 (${fname}): expected < 15000ms (O(N)), took ${dt.toFixed(1)}ms`);
        }
      }

      // C4-10: generated checker decodes UTF-16 LE/BE BOMs and strips leading \uFEFF
      {
        const c410Out = join(scratch, "r4-c410-out");
        mkdirSync(c410Out, { recursive: true });
        const [c410Checker] = generateGuardrails({ targetDir: appDir, outDir: c410Out, stack: "react" });
        const toUtf16Be = (text) => {
          const body = Buffer.from(text, "utf16le");
          body.swap16();
          return Buffer.concat([Buffer.from([0xfe, 0xff]), body]);
        };
        const toUtf16Le = (text) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);

        const c410FailDir = join(scratch, "r4-c410-fail");
        mkdirSync(c410FailDir, { recursive: true });
        writeFileSync(join(c410FailDir, "BadLe.css"), toUtf16Le(".bad { color: #ff00aa; }\n"));
        writeFileSync(join(c410FailDir, "BadBe.css"), toUtf16Be(".bad2 { color: #112233; }\n"));
        writeFileSync(join(c410FailDir, "BomBad.mdx"), '\uFEFFexport const re = /`/;\n\n<div style={{ color: "#ff00aa" }} />\n');
        const c410Fail = runGate(c410Checker, c410FailDir);
        assert.equal(c410Fail.status, 1, `C4-10: UTF-16 BOM / UTF-8 BOM violations must fail gate: ${c410Fail.stdout}`);
        assert.match(c410Fail.stdout, /styleColors=3 \(max 0\)/, `C4-10: expected 3 styleColors: ${c410Fail.stdout}`);

        const c410CleanDir = join(scratch, "r4-c410-clean");
        mkdirSync(c410CleanDir, { recursive: true });
        writeFileSync(join(c410CleanDir, "BomClean.mdx"), '\uFEFFexport const re = /`/;\nconst s = `<div style={{ color: "#ff00aa" }} />`;\n');
        writeFileSync(join(c410CleanDir, "CleanLe.css"), toUtf16Le(".ok { color: var(--fg); }\n"));
        writeFileSync(join(c410CleanDir, "CleanBe.css"), toUtf16Be(".ok2 { color: var(--fg); }\n"));
        const c410Clean = runGate(c410Checker, c410CleanDir);
        assert.equal(c410Clean.status, 0, `C4-10 clean control: BOM-prefixed clean MDX/UTF-16 CSS must pass: ${c410Clean.stdout}`);
      }

      // Round 5 regressions (C5-07..C5-12)
      {
        const r5Out = join(scratch, "r5-out");
        mkdirSync(r5Out, { recursive: true });
        const [r5Checker] = generateGuardrails({ targetDir: appDir, outDir: r5Out, stack: "react" });

        // C5-07: projectMdxAsAstro skips JSX elements in exprEnd & import/export so child // and ' do not swallow } or blank <X
        const c507FailDir = join(scratch, "r5-c507-fail");
        mkdirSync(c507FailDir, { recursive: true });
        writeFileSync(join(c507FailDir, "UrlProp.mdx"), '<X prop={() => <a>https://example.com</a>} style={{ color: "#ff00aa" }} />\n');
        writeFileSync(join(c507FailDir, "AposProp.mdx"), '<X prop={() => <a>don\'t</a>} style={{ color: "#ff00aa" }} className="p-[13px]" />\n');
        writeFileSync(
          join(c507FailDir, "NestedProp.mdx"),
          '<X prop={() => <div>{fn("https://a.example", { msg: <span>it\'s</span> })} // note\n</div>} style={{ color: "#ff00aa" }} />\n'
        );
        writeFileSync(join(c507FailDir, "ExportApos.mdx"), 'export const fn = () => (<a>don\'t</a>);\n\n<div style={{ color: "#ff00aa" }} />\n');
        writeFileSync(join(c507FailDir, "ExportUrl.mdx"), 'export const fn = () => (<a>https://example.com</a>);\n\n<div style={{ color: "#ff00aa" }} />\n');
        const c507Fail = runGate(r5Checker, c507FailDir);
        assert.equal(c507Fail.status, 1, `C5-07: MDX JSX children // and ' must not mask trailing drift: ${c507Fail.stdout}`);
        assert.match(c507Fail.stdout, /styleColors=5 \(max 0\).*twArbitrary=1 \(max 0\)/, `C5-07: expected 5 styleColors & 1 twArbitrary: ${c507Fail.stdout}`);

        const c507CleanDir = join(scratch, "r5-c507-clean");
        mkdirSync(c507CleanDir, { recursive: true });
        writeFileSync(
          join(c507CleanDir, "CleanProp.mdx"),
          '<X prop={() => <a>https://example.com</a>} y={() => <a>don\'t</a>} className="text-fg" />\n'
        );
        writeFileSync(
          join(c507CleanDir, "CleanExport.mdx"),
          'export const fn = () => (<a>don\'t https://example.com</a>);\n\n<div className="text-fg" />\n'
        );
        const c507Clean = runGate(r5Checker, c507CleanDir);
        assert.equal(c507Clean.status, 0, `C5-07 clean control: clean MDX JSX child URLs & apostrophes must pass: ${c507Clean.stdout}`);

        // C5-08: chained TS non-null assertions (a!!, (a)!!, (a)!!!) in isTsNonNullBang & evalBangAt
        const c508FailDir = join(scratch, "r5-c508-fail");
        mkdirSync(c508FailDir, { recursive: true });
        writeFileSync(
          join(c508FailDir, "ChainedIdFail.tsx"),
          'declare const a: number | null;\nexport const x = a!! / 2 + ` / 1`;\nexport const Bad = () => <div style={{ color: "#ff00aa" }} />;\n'
        );
        writeFileSync(
          join(c508FailDir, "ChainedParenFail.tsx"),
          'declare const a: number | null;\nexport const x = (a)!! / 2 + ` / 1`;\nexport const Bad = () => <div style={{ color: "#ff00aa" }} />;\n'
        );
        const c508Fail = runGate(r5Checker, c508FailDir);
        assert.equal(c508Fail.status, 1, `C5-08: unwaived drift after chained !! must fail: ${c508Fail.stdout}`);
        assert.match(c508Fail.stdout, /styleColors=2 \(max 0\)/, `C5-08: expected 2 styleColors: ${c508Fail.stdout}`);

        const c508CleanDir = join(scratch, "r5-c508-clean");
        mkdirSync(c508CleanDir, { recursive: true });
        writeFileSync(
          join(c508CleanDir, "ChainedIdWaived.tsx"),
          'declare const a: number | null;\nexport const x = a!! / 2 + ` / 1`;\n// dsaf-ignore dsaf/hardcoded-color -- brand legacy hero exception\nexport const Ok = () => <div style={{ color: "#ff00aa" }} />;\n'
        );
        writeFileSync(
          join(c508CleanDir, "ChainedParenWaived.tsx"),
          'declare const a: number | null;\nexport const x = (a)!! / 2 + ` / 1`;\nexport const y = (a)!!! / 2 + ` / 1`;\n// dsaf-ignore dsaf/hardcoded-color -- brand legacy hero exception\nexport const Ok = () => <div style={{ color: "#ff00aa" }} />;\n'
        );
        writeFileSync(
          join(c508CleanDir, "ChainedCtrlNegWaived.tsx"),
          'export function f(cond: boolean, s: string) {\n  if (cond) !!/`/.test(s);\n  return !! /`/.test(s);\n}\n// dsaf-ignore dsaf/hardcoded-color -- brand legacy hero exception\nexport const Ok = () => <div style={{ color: "#ff00aa" }} />;\n'
        );
        const c508Clean = runGate(r5Checker, c508CleanDir);
        assert.equal(c508Clean.status, 0, `C5-08 clean control: waived chained !! and ctrl-paren !! regex must pass: ${c508Clean.stdout}`);

        // C5-09: runLineCommentScan tracks tsNonNull, postIncDec, sawNewline & canRegex guard on >= 2048B files
        const pad200 = "// pad line\n".repeat(200);
        const c509FailDir = join(scratch, "r5-c509-fail");
        mkdirSync(c509FailDir, { recursive: true });
        writeFileSync(
          join(c509FailDir, "LongNonNullFail.tsx"),
          pad200 + 'declare function h(): number | null;\nexport const x = (h())! // ign\n / 2; const t = ` / 1`;\nexport const Bad = () => <div style={{ color: "#ff00aa" }} />;\n'
        );
        writeFileSync(
          join(c509FailDir, "LongPostIncFail.tsx"),
          pad200 + 'let n = 1;\nexport const x = n++ // ign\n / 2; const t = ` / 1`;\nexport const Bad = () => <div style={{ color: "#ff00aa" }} />;\n'
        );
        const c509Fail = runGate(r5Checker, c509FailDir);
        assert.equal(c509Fail.status, 1, `C5-09: unwaived drift in >=2048B file must fail: ${c509Fail.stdout}`);
        assert.match(c509Fail.stdout, /styleColors=2 \(max 0\)/, `C5-09: expected 2 styleColors: ${c509Fail.stdout}`);

        const c509CleanDir = join(scratch, "r5-c509-clean");
        mkdirSync(c509CleanDir, { recursive: true });
        writeFileSync(
          join(c509CleanDir, "LongNonNullWaived.tsx"),
          pad200 + 'declare function h(): number | null;\nexport const x = (h())! // ign\n / 2; const t = ` / 1`;\n// dsaf-ignore dsaf/hardcoded-color -- brand legacy hero exception\nexport const Ok = () => <div style={{ color: "#ff00aa" }} />;\n'
        );
        writeFileSync(
          join(c509CleanDir, "LongPostIncWaived.tsx"),
          pad200 + 'let n = 1;\nexport const x = n++ // ign\n / 2; const t = ` / 1`;\nexport const y = n-- // ign\n / 2; const u = ` / 1`;\n// dsaf-ignore dsaf/hardcoded-color -- brand legacy hero exception\nexport const Ok = () => <div style={{ color: "#ff00aa" }} />;\n'
        );
        writeFileSync(
          join(c509CleanDir, "LongNewlineAsiWaived.tsx"),
          pad200 + 'let a = 1, b = 2;\na\n++b;\nconst r = a!\n! /`/.test("x");\n// dsaf-ignore dsaf/hardcoded-color -- brand legacy hero exception\nexport const Ok = () => <div style={{ color: "#ff00aa" }} />;\n'
        );
        const c509Clean = runGate(r5Checker, c509CleanDir);
        assert.equal(c509Clean.status, 0, `C5-09 clean control: >=2048B waived tsNonNull/postIncDec/newline ASI must pass: ${c509Clean.stdout}`);

        // C5-10: createJsxChildrenCursor & computeMarkupRegions skip lowercase GUARDRAIL_VOID_HTML_TAGS
        const c510FailDir = join(scratch, "r5-c510-fail");
        mkdirSync(c510FailDir, { recursive: true });
        writeFileSync(join(c510FailDir, "VoidTw.mdx"), '<Widget prop={cond ? <hr> : cn("bg-[#ff00aa]")} />\n');
        writeFileSync(join(c510FailDir, "VoidCss.mdx"), '<Widget prop={cond ? <hr> : css`color: #ff00aa;`} />\n');
        writeFileSync(
          join(c510FailDir, "VoidAstro.astro"),
          '---\n---\n<Widget prop={cond ? <hr> : cn("bg-[#ff00aa]")} style={{ color: "#123456" }} />\n'
        );
        const c510Fail = runGate(r5Checker, c510FailDir);
        assert.equal(c510Fail.status, 1, `C5-10: drift after <hr> in JSX/Astro expressions must fail: ${c510Fail.stdout}`);
        assert.match(c510Fail.stdout, /styleColors=2 \(max 0\).*twArbitrary=2 \(max 0\)/, `C5-10: expected 2 styleColors & 2 twArbitrary: ${c510Fail.stdout}`);

        const c510CleanDir = join(scratch, "r5-c510-clean");
        mkdirSync(c510CleanDir, { recursive: true });
        writeFileSync(
          join(c510CleanDir, "VoidCommentClean.mdx"),
          '<Widget prop={cond ? <hr> : /* <span style={{ color: "#ff00aa" }} /> */ <span />} class="text-fg" />\n'
        );
        writeFileSync(
          join(c510CleanDir, "VoidCommentAstro.astro"),
          '---\n---\n<Widget prop={cond ? <br> : /* <div className="bg-[#ff00aa]" /> */ <Link>don\'t</Link>} class="text-fg" />\n'
        );
        const c510Clean = runGate(r5Checker, c510CleanDir);
        assert.equal(c510Clean.status, 0, `C5-10 clean control: comments & <Link> after <hr>/<br> must pass without false positives: ${c510Clean.stdout}`);

        // C5-11: O(N) unclosed-regex EOL cache & tpl_expr memoization in findBalancedDelimEnd
        const c511Cases = [
          ["rx-unclosed-clean.tsx", "const x = /[".repeat(7800), 0, null],
          ["rx-unclosed-bad.tsx", "const x = /[".repeat(7800) + '\nexport const Bad = () => <div style={{ color: "#ff00aa" }} />;\n', 1, /styleColors=1 \(max 0\)/],
          ["rx-bracket-end-clean.tsx", "const x = /[".repeat(7800) + "]", 0, null],
          ["tpl-styled-clean.tsx", "styled(`${".repeat(8000) + "<div>", 0, null],
          ["tpl-styled-bad.tsx", 'export const Bad = () => <div style={{ color: "#ff00aa" }} />;\n' + "styled(`${".repeat(8000) + "<div>", 1, /styleColors=1 \(max 0\)/],
          ["tpl-nested-clean.tsx", "`" + "${`".repeat(8000) + "<div>", 0, null],
          ["rx-inclass-control.tsx", 'const a = /[ /"/; /* style={{ color: "#ff00aa" }} */\nexport const Ok = () => <div className="text-fg" />;\n', 0, null],
        ];
        for (const [fname, body, expStatus, outRe] of c511Cases) {
          const pDir = join(scratch, `r5-c511-${fname}`);
          mkdirSync(pDir, { recursive: true });
          writeFileSync(join(pDir, fname), body);
          const t0 = performance.now();
          const res = runGate(r5Checker, pDir);
          const dt = performance.now() - t0;
          assert.equal(res.status, expStatus, `C5-11 (${fname}): expected exit ${expStatus}, got ${res.status}: ${res.stdout}`);
          if (outRe) assert.match(res.stdout, outRe, `C5-11 (${fname}): unexpected output: ${res.stdout}`);
          assert.ok(dt < 15000, `C5-11 (${fname}): expected < 15000ms (O(N)), took ${dt.toFixed(1)}ms`);
        }

        // C5-12: isJsxStartAllowedAt (=> + comment skipping) and lastSig="=>" in findBalancedDelimEnd & computeMarkupRegions
        const c512FailDir = join(scratch, "r5-c512-fail");
        mkdirSync(c512FailDir, { recursive: true });
        writeFileSync(
          join(c512FailDir, "ArrowComment.astro"),
          '---\n---\n<Widget render={() => /* c */ <Link>don\'t</Link>} style={{ color: "#ff00aa" }} />\n'
        );
        writeFileSync(
          join(c512FailDir, "ArrowLineComment.astro"),
          '---\n---\n<Widget render={() => // c\n<Link>don\'t</Link>} class="bg-[#123456]" />\n'
        );
        writeFileSync(
          join(c512FailDir, "ArrowComment.tsx"),
          'export const X = () => <Widget render={() => /* c */ <Link>don\'t</Link>} style={{ color: "#ff00aa" }} />;\n'
        );
        writeFileSync(
          join(c512FailDir, "DoubleBangCmp.tsx"),
          'declare const a: number | null;\ndeclare const div: number;\nexport const x = a!! <div > 0;\nexport const Bad = () => <span style={{ color: "#ff00aa" }} />;\n'
        );
        const c512Fail = runGate(r5Checker, c512FailDir);
        assert.equal(c512Fail.status, 1, `C5-12: arrow+comment JSX and a!! < div comparison must expose trailing drift: ${c512Fail.stdout}`);
        assert.match(c512Fail.stdout, /styleColors=3 \(max 0\).*twArbitrary=1 \(max 0\)/, `C5-12: expected 3 styleColors & 1 twArbitrary: ${c512Fail.stdout}`);

        const c512CleanDir = join(scratch, "r5-c512-clean");
        mkdirSync(c512CleanDir, { recursive: true });
        writeFileSync(
          join(c512CleanDir, "ArrowCommentClean.astro"),
          '---\n---\n<Widget render={() => /* c */ <Link>don\'t</Link>} class="text-fg" />\n'
        );
        writeFileSync(
          join(c512CleanDir, "ArrowCommentClean.tsx"),
          'export const X = () => <Widget render={() => // c\n<Link>don\'t</Link>} className="text-fg" />;\n'
        );
        writeFileSync(
          join(c512CleanDir, "DoubleBangCmpClean.tsx"),
          'declare const a: number | null;\ndeclare const div: number;\nexport const x = a!! <div > 0;\nexport const Ok = () => <span className="text-fg" />;\n'
        );
        const c512Clean = runGate(r5Checker, c512CleanDir);
        assert.equal(c512Clean.status, 0, `C5-12 clean control: clean arrow+comment JSX and a!! comparison must pass: ${c512Clean.stdout}`);
      }

      // Round 6 regressions (C6-09..C6-13)
      {
        const r6Out = join(scratch, "r6-out");
        mkdirSync(r6Out, { recursive: true });
        const [r6Checker] = generateGuardrails({ targetDir: appDir, outDir: r6Out, stack: "react" });

        // C6-09: projectMdxAsAstro keeps JSX children of capitalized <Link>, <Input>, <Code>, <Img> while masking lowercase <code> / void tags
        const c609FailDir = join(scratch, "r6-c609-fail");
        mkdirSync(c609FailDir, { recursive: true });
        writeFileSync(join(c609FailDir, "Link.mdx"), '<Link href="/a">\n\n    <span style={{ color: "#ff00aa" }} />\n</Link>\n');
        writeFileSync(join(c609FailDir, "Input.mdx"), '<Input>\n\n    <span style={{ color: "#112233" }} />\n</Input>\n');
        writeFileSync(join(c609FailDir, "Code.mdx"), '<Code><span style={{ color: "#445566" }} /></Code>\n');
        writeFileSync(join(c609FailDir, "Img.mdx"), '<Img>\n\n    <span style={{ color: "#778899" }} />\n</Img>\n');
        const c609Fail = runGate(r6Checker, c609FailDir);
        assert.equal(c609Fail.status, 1, `C6-09: capitalized MDX components must retain JSX children: ${c609Fail.stdout}`);
        assert.match(c609Fail.stdout, /styleColors=4 \(max 0\)/, `C6-09: expected 4 styleColors: ${c609Fail.stdout}`);

        const c609CleanDir = join(scratch, "r6-c609-clean");
        mkdirSync(c609CleanDir, { recursive: true });
        writeFileSync(join(c609CleanDir, "LowerCode.mdx"), '<code><span style={{ color: "#ff00aa" }} /></code>\n');
        writeFileSync(join(c609CleanDir, "LowerVoid.mdx"), '<input />\n\n    <span style={{ color: "#ff00aa" }} />\n');
        writeFileSync(join(c609CleanDir, "LinkClean.mdx"), '<Link href="/a">\n\n    <span className="text-fg" />\n</Link>\n');
        const c609Clean = runGate(r6Checker, c609CleanDir);
        assert.equal(c609Clean.status, 0, `C6-09 clean control: lowercase <code>, void <input>, and clean <Link> must pass: ${c609Clean.stdout}`);

        // C6-10: O(N) per-line fail cache on early-break regex scans (</tag>, </>, bad flags, HTML attr slash) + positive controls
        const c610PerfCases = [
          ["rx-close-div.tsx", "//1\n//2\n//3\n//4\n" + "x = /[".repeat(30000) + "]</div>\n", 0, null],
          ["rx-close-frag.tsx", "//1\n//2\n//3\n//4\n" + "x = /[".repeat(15000) + "]</>\n", 0, null],
          ["rx-bad-flag.tsx", "//1\n//2\n//3\n//4\n" + "x = /[".repeat(16000) + "]/z\n", 0, null],
          ["rx-html-attr.tsx", "//1\n//2\n//3\n//4\n" + "x = /[".repeat(15000) + '<a href="]/">\n', 0, null],
          [
            "rx-multi-bad.tsx",
            "//1\n//2\n//3\n//4\n" +
              "x = /[".repeat(8000) +
              "]</div>; " +
              "x = /[".repeat(8000) +
              ']/z;\nexport const Bad = () => <div style={{ color: "#ff00aa" }} />;\n',
            1,
            /styleColors=1 \(max 0\)/,
          ],
          [
            "rx-positive-controls.tsx",
            'const r1 = /<a href="[ / ] /g">/; const r2 = /[ ] /gz /; const r3 = /[ ] /z /;\n/* style={{ color: "#ff00aa" }} */\nexport const Ok = () => <div className="text-fg" />;\n',
            0,
            null,
          ],
        ];
        for (const [fname, body, expStatus, outRe] of c610PerfCases) {
          const pDir = join(scratch, `r6-c610-${fname}`);
          mkdirSync(pDir, { recursive: true });
          writeFileSync(join(pDir, fname), body);
          const t0 = performance.now();
          const res = runGate(r6Checker, pDir);
          const dt = performance.now() - t0;
          assert.equal(res.status, expStatus, `C6-10 (${fname}): expected exit ${expStatus}, got ${res.status}: ${res.stdout}`);
          if (outRe) assert.match(res.stdout, outRe, `C6-10 (${fname}): unexpected output: ${res.stdout}`);
          assert.ok(dt < 15000, `C6-10 (${fname}): expected < 15000ms (O(N)), took ${dt.toFixed(1)}ms`);
        }

        // C6-11: findBalancedDelimEnd O(N) memoization across nested JSX {/(/\${ + unclosed <!-- failAll()
        const c611Cases = [
          ["deep-jsx.mdx", "{" + "<div>{".repeat(8000) + "\n", 0, null],
          ["deep-jsx.tsx", "export const X = {" + "<div>{".repeat(8000) + "\n", 0, null],
          ["styled-tpl-jsx.tsx", "const X = styled.div`${" + "<div>{".repeat(8000) + "}`;\n", 0, null],
          ["paren-in-jsx.tsx", "foo(" + "<div>{(".repeat(8000) + "\n", 0, null],
          ["tpl-in-jsx.tsx", "<Widget prop={" + "<div>{`${".repeat(4000) + "\n", 0, null],
          [
            "deep-jsx-bad.tsx",
            'export const Bad = () => <div style={{ color: "#ff00aa" }} />;\nexport const X = {' + "<div>{".repeat(8000) + "\n",
            1,
            /styleColors=1 \(max 0\)/,
          ],
          [
            "unclosed-html-cmt.tsx",
            'styled("div")(<!-- \n;<div style={{ color: "#ff00aa" }} />\nconst y = fn();\n',
            1,
            /styleColors=1 \(max 0\)/,
          ],
          [
            "closed-html-cmt-styled.tsx",
            'styled("div")(<!-- ) -->\n, { padding: "7px", color: "#ff00aa" });\n',
            1,
            /styleColors=1 \(max 0\)/,
          ],
          [
            "widget-unclosed-html-cmt.tsx",
            '<Widget prop={fn(<!-- )\n} />\n;<div style={{ color: "#ff00aa" }} />\n',
            1,
            /styleColors=1 \(max 0\)/,
          ],
        ];
        for (const [fname, body, expStatus, outRe] of c611Cases) {
          const pDir = join(scratch, `r6-c611-${fname}`);
          mkdirSync(pDir, { recursive: true });
          writeFileSync(join(pDir, fname), body);
          const t0 = performance.now();
          const res = runGate(r6Checker, pDir);
          const dt = performance.now() - t0;
          assert.equal(res.status, expStatus, `C6-11 (${fname}): expected exit ${expStatus}, got ${res.status}: ${res.stdout}`);
          if (outRe) assert.match(res.stdout, outRe, `C6-11 (${fname}): unexpected output: ${res.stdout}`);
          assert.ok(dt < 15000, `C6-11 (${fname}): expected < 15000ms (O(N)), took ${dt.toFixed(1)}ms`);
        }

        // C6-12: isTsNonNullBang tracks ctxStackF JSX tags/text so apostrophes & parens inside JSX text never break ! /regex/ or waivers
        const c612FailDir = join(scratch, "r6-c612-fail");
        mkdirSync(c612FailDir, { recursive: true });
        writeFileSync(
          join(c612FailDir, "UnwaivedJsxApos.tsx"),
          'export const A = () => <div>it\'s ok</div>; if (true)! /`/.test("x");\nexport const Bad = () => <div style={{ color: "#ff00aa" }} />;\n'
        );
        writeFileSync(
          join(c612FailDir, "UnwaivedJsxParen.tsx"),
          'export const X = (c: boolean) => {\n  if (<div>)</div> && c)! /`/.test("x");\n  return <div style={{ color: "#ff00aa" }} />;\n};\n'
        );
        const c612Fail = runGate(r6Checker, c612FailDir);
        assert.equal(c612Fail.status, 1, `C6-12: unwaived drift after JSX apostrophe/paren must fail: ${c612Fail.stdout}`);
        assert.match(c612Fail.stdout, /styleColors=2 \(max 0\)/, `C6-12: expected 2 styleColors: ${c612Fail.stdout}`);

        const c612CleanDir = join(scratch, "r6-c612-clean");
        mkdirSync(c612CleanDir, { recursive: true });
        writeFileSync(
          join(c612CleanDir, "ShortJsxApos.tsx"),
          'export const A = () => <div>it\'s ok</div>; if (true)! /`/.test("x");\n// dsaf-ignore dsaf/hardcoded-color -- brand legacy hero exception\nexport const Ok = () => <div style={{ color: "#ff00aa" }} />;\n'
        );
        writeFileSync(
          join(c612CleanDir, "CachedJsxApos.tsx"),
          "// pad\n".repeat(45) +
            'export const A = () => <div>it\'s ok</div>;\nif (true)! /`/.test("x");\n// next\nif (false)! /`/.test("y");\n// dsaf-ignore dsaf/hardcoded-color -- brand legacy hero exception\nexport const Ok = () => <div style={{ color: "#ff00aa" }} />;\n'
        );
        writeFileSync(
          join(c612CleanDir, "ParenInJsx.tsx"),
          'export const X = (c: boolean) => {\n  if (<div>)</div> && c)! /`/.test("x");\n// dsaf-ignore dsaf/hardcoded-color -- brand legacy hero exception\n  return <div style={{ color: "#ff00aa" }} />;\n};\n'
        );
        writeFileSync(
          join(c612CleanDir, "NestedExprApos.tsx"),
          'export const A = () => <div>it\'s <span>{"don\'t" + (\'a\')}</span> and (more)</div>; if (true)! /`/.test("x");\n// dsaf-ignore dsaf/hardcoded-color -- brand legacy hero exception\nexport const Ok = () => <div style={{ color: "#ff00aa" }} />;\n'
        );
        writeFileSync(
          join(c612CleanDir, "TsGenericBeforeBang.tsx"),
          'const f = <const T,>(x: T) => x;\nif (true)! /`/.test("x");\n// dsaf-ignore dsaf/hardcoded-color -- brand legacy hero exception\nexport const Ok = () => <div style={{ color: "#ff00aa" }} />;\n'
        );
        const c612Clean = runGate(r6Checker, c612CleanDir);
        assert.equal(c612Clean.status, 0, `C6-12 clean control: waived JSX apostrophe/paren/generic cases must pass: ${c612Clean.stdout}`);

        // C6-13: UTF-16LE/BE package.json, DESIGN.md & CSS decoding in compileDsPlugin & compileLlmsFullTxt + embedded decodeSourceBytes S6-04 parity
        const toU16Le = (s) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, "utf16le")]);
        const toU16Be = (s) => {
          const b = Buffer.from(s, "utf16le");
          b.swap16();
          return Buffer.concat([Buffer.from([0xfe, 0xff]), b]);
        };
        const u16Repo = join(scratch, "r6-c613-u16-repo");
        const u16PlugOut = join(scratch, "r6-c613-u16-plugin");
        const u16LlmsOut = join(scratch, "r6-c613-llms-full.txt");
        mkdirSync(join(u16Repo, "src"), { recursive: true });
        writeFileSync(join(u16Repo, "package.json"), toU16Le(JSON.stringify({ name: "@u16/brand-ui", dependencies: { react: "^19.0.0" } })));
        writeFileSync(
          join(u16Repo, "DESIGN.md"),
          toU16Be('---\nname: "U16 Brand"\ncolors:\n  canvas: "#ffffff"\n  ink: "#0f172a"\n  primary: "#7c2d12"\n---\n# U16 Brand\n')
        );
        writeFileSync(join(u16Repo, "src/tokens.css"), toU16Le(":root {\n  --brand-accent: #7c2d12;\n}\n"));
        const u16Files = generateGuardrails({ targetDir: u16Repo, outDir: u16PlugOut, plugin: true });
        const u16PluginJson = JSON.parse(readFileSync(u16Files.find((f) => f.endsWith("plugin.json")), "utf8"));
        assert.equal(u16PluginJson.name, "u16-brand-ds-plugin", "C6-13: UTF-16BE DESIGN.md / UTF-16LE package.json must drive plugin.json name");
        const u16TokensCss = readFileSync(u16Files.find((f) => f.endsWith("tokens.css")), "utf8");
        assert.ok(u16TokensCss.includes("--brand-accent: #7c2d12"), "C6-13: UTF-16LE CSS vars must be extracted into tokens.css");
        const u16DmRes = auditDesignMd(u16Files.find((f) => f.endsWith("DESIGN.md")), { skipExternalRefs: true });
        assert.equal(u16DmRes.summary.contrastFailures, 0, "C6-13: UTF-16 plugin DESIGN.md must have 0 contrastFailures");

        generateGuardrails({ targetDir: u16Repo, outFile: u16LlmsOut, llmsFull: true });
        const u16LlmsText = readFileSync(u16LlmsOut, "utf8");
        assert.ok(u16LlmsText.includes("#7c2d12"), "C6-13: llms-full.txt must decode UTF-16BE DESIGN.md");
        assert.equal(u16LlmsText.includes("\uFFFD"), false, "C6-13: llms-full.txt must not emit replacement char from UTF-16");
        assert.equal(u16LlmsText.includes("\u0000"), false, "C6-13: llms-full.txt must not emit NUL bytes from UTF-16");
        assert.equal(u16LlmsText.includes("\\x00"), false, "C6-13: llms-full.txt must not emit escaped NUL bytes");

        // Binary package.json / DESIGN.md / CSS skipped cleanly without corrupting outputs
        const binRepo = join(scratch, "r6-c613-bin-repo");
        const binPlugOut = join(scratch, "r6-c613-bin-plugin");
        const binLlmsOut = join(scratch, "r6-c613-bin-llms-full.txt");
        mkdirSync(join(binRepo, "src"), { recursive: true });
        writeFileSync(join(binRepo, "package.json"), Buffer.from([0x7b, 0x00, 0x00, 0x01, 0x02, 0x7d]));
        writeFileSync(join(binRepo, "DESIGN.md"), Buffer.from([0x23, 0x20, 0x00, 0x00, 0x01, 0x02, 0x62, 0x69, 0x6e]));
        writeFileSync(join(binRepo, "src/bad.css"), Buffer.from([0x2e, 0x61, 0x00, 0x00, 0x01, 0x02, 0x7b, 0x7d]));
        const binFiles = generateGuardrails({ targetDir: binRepo, outDir: binPlugOut, plugin: true });
        assert.equal(binFiles.length, 5, "C6-13: binary repo files must be skipped cleanly in compileDsPlugin");
        generateGuardrails({ targetDir: binRepo, outFile: binLlmsOut, llmsFull: true });
        const binLlmsText = readFileSync(binLlmsOut, "utf8");
        assert.equal(binLlmsText.includes("\uFFFD"), false);
        assert.equal(binLlmsText.includes("\u0000"), false);

        // Embedded decodeSourceBytes S6-04 parity: UTF-8 BOM + NUL, NUL > 8 KiB, BOM-less UTF-16LE odd byte, clean > 8 KiB UTF-8
        const decDir = join(scratch, "r6-c613-decode");
        mkdirSync(decDir, { recursive: true });
        writeFileSync(join(decDir, "BomNul.css"), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(".a { color: #ff00aa; }\0")]));
        writeFileSync(join(decDir, "LateNul.css"), Buffer.concat([Buffer.from(".b { color: #ff00aa; }\n" + " ".repeat(9000)), Buffer.from([0x00, 0x01])]));
        writeFileSync(join(decDir, "OddU16Le.css"), Buffer.concat([Buffer.from(".c { color: #112233; }\n", "utf16le"), Buffer.from([0x21])]));
        writeFileSync(join(decDir, "LongCleanUtf8.css"), Buffer.from(".d { color: #445566; }\n" + " ".repeat(9000)));
        const decRun = runGate(r6Checker, decDir);
        assert.equal(decRun.status, 1, `C6-13 embedded decode: expected exit 1: ${decRun.stdout}`);
        assert.match(decRun.stdout, /styleColors=2 \(max 0\)/, `C6-13 embedded decode: expected 2 styleColors (OddU16Le + LongCleanUtf8), skipping BomNul & LateNul: ${decRun.stdout}`);
      }

      // Round 7 regressions (C7-02, C7-03, C7-07, C7-08, C7-09, S7-15)
      {
        const r7Out = join(scratch, "r7-out");
        mkdirSync(r7Out, { recursive: true });
        const [r7Checker] = generateGuardrails({ targetDir: appDir, outDir: r7Out, stack: "react" });
        const r7CheckerSrc = readFileSync(r7Checker, "utf8");

        // C7-02: findBalancedDelimEnd caches -1 before discarding unclosed openStack entries on expr/tpl_expr/</>/</tag> close
        const c702Cases = [
          ["cn-jsx-unclosed-clean.tsx", "cn(" + "<div>{cn(".repeat(4000) + "}</div>".repeat(4000), 0, null],
          [
            "cn-jsx-unclosed-bad.tsx",
            'export const Bad = () => <div style={{ color: "#ff00aa" }} />;\n' + "cn(" + "<div>{cn(".repeat(4000) + "}</div>".repeat(4000),
            1,
            /styleColors=1 \(max 0\)/,
          ],
          ["styled-cn-jsx-clean.tsx", "styled.div`" + "${cn(<div>".repeat(4000) + "}</div>".repeat(4000), 0, null],
          ["styled-cn-nested-clean.tsx", "styled.div`${cn(" + "<div>{cn(".repeat(4000) + "}</div>".repeat(4000) + "}`", 0, null],
          ["cn-tpl-unclosed-clean.tsx", "cn(" + "<div>{`${cn(1}`}`</div>".repeat(4000), 0, null],
          ["cn-tpl-nested-clean.tsx", "cn(`" + "<div>{`${cn(".repeat(300) + "}`</div>".repeat(300), 0, null],
        ];
        for (const [fname, body, expStatus, outRe] of c702Cases) {
          const pDir = join(scratch, `r7-c702-${fname}`);
          mkdirSync(pDir, { recursive: true });
          writeFileSync(join(pDir, fname), body);
          const t0 = performance.now();
          const res = runGate(r7Checker, pDir);
          const dt = performance.now() - t0;
          assert.equal(res.status, expStatus, `C7-02 (${fname}): expected exit ${expStatus}, got ${res.status}: ${res.stdout}`);
          if (outRe) assert.match(res.stdout, outRe, `C7-02 (${fname}): unexpected output: ${res.stdout}`);
          assert.ok(dt < 15000, `C7-02 (${fname}): expected < 15000ms (O(N)), took ${dt.toFixed(1)}ms`);
        }

        // C7-03: isTsNonNullBang skipFwdRegex per-line fail cache & bracket failure spans
        const c703Cases = [
          ["bang-rx-close-div-clean.tsx", "x = /[".repeat(15000) + "]</div>; const y = (a)! /`/;\n", 0, null],
          [
            "bang-rx-close-div-bad.tsx",
            "x = /[".repeat(15000) + ']</div>; const y = (a)! /`/; const z = (b)! /`/;\nexport const Bad = () => <div style={{ color: "#ff00aa" }} />;\n',
            1,
            /styleColors=1 \(max 0\)/,
          ],
          [
            "bang-rx-close-div-waived.tsx",
            "x = /[".repeat(15000) + ']</div>; const y = (a)! / 2 + ` / 1`;\n// dsaf-ignore dsaf/hardcoded-color -- brand legacy hero exception\nexport const Ok = () => <div style={{ color: "#ff00aa" }} />;\n',
            0,
            null,
          ],
          ["bang-rx-soft-pbound-clean.tsx", "x = /[".repeat(15000) + "; const y = (a)! /`/;\n", 0, null],
          [
            "bang-rx-positive-ctrl.tsx",
            'const r = /[ ]/g; if (a)! /`/.test("x");\n/* style={{ color: "#ff00aa" }} */\nexport const Ok = () => <div className="text-fg" />;\n',
            0,
            null,
          ],
        ];
        for (const [fname, body, expStatus, outRe] of c703Cases) {
          const pDir = join(scratch, `r7-c703-${fname}`);
          mkdirSync(pDir, { recursive: true });
          writeFileSync(join(pDir, fname), body);
          const t0 = performance.now();
          const res = runGate(r7Checker, pDir);
          const dt = performance.now() - t0;
          assert.equal(res.status, expStatus, `C7-03 (${fname}): expected exit ${expStatus}, got ${res.status}: ${res.stdout}`);
          if (outRe) assert.match(res.stdout, outRe, `C7-03 (${fname}): unexpected output: ${res.stdout}`);
          assert.ok(dt < 15000, `C7-03 (${fname}): expected < 15000ms (O(N)), took ${dt.toFixed(1)}ms`);
        }

        // C7-07: isTsNonNullBang guards isGenericAfterParen on ":" via classifyAfterReturnType + hasCloseTagAfter
        const c707FailDir = join(scratch, "r7-c707-fail");
        mkdirSync(c707FailDir, { recursive: true });
        writeFileSync(
          join(c707FailDir, "LinkColonAposFail.tsx"),
          'export const X = () => (<Link>(a): don\'t</Link>);\nif (true) !/`/.test("x");\nexport const Bad = () => <div style={{ color: "#ff00aa" }} />;\n'
        );
        const c707Fail = runGate(r7Checker, c707FailDir);
        assert.equal(c707Fail.status, 1, `C7-07: unwaived drift after (<Link>(a): don't</Link>) must fail: ${c707Fail.stdout}`);
        assert.match(c707Fail.stdout, /styleColors=1 \(max 0\)/);

        const c707CleanDir = join(scratch, "r7-c707-clean");
        mkdirSync(c707CleanDir, { recursive: true });
        writeFileSync(
          join(c707CleanDir, "LinkColonAposClean.tsx"),
          'export const X = () => (<Link>(a): don\'t</Link>);\nif (true) !/`/.test("x");\n/* style={{ color: "#ff00aa" }} */\nexport const Ok = () => <div className="text-fg" />;\n'
        );
        writeFileSync(
          join(c707CleanDir, "IfLinkColonAposClean.tsx"),
          'if ((<Link>(a): don\'t</Link>)) !/`/.test("x");\n/* style={{ color: "#ff00aa" }} */\nexport const Ok = () => <div className="text-fg" />;\n'
        );
        writeFileSync(
          join(c707CleanDir, "TsGenericReturnColonClean.tsx"),
          'const f = <T>(x: T): string => "a";\nif (true) !/`/.test("x");\n/* style={{ color: "#ff00aa" }} */\nexport const Ok = () => <div className="text-fg" />;\n'
        );
        const c707Clean = runGate(r7Checker, c707CleanDir);
        assert.equal(c707Clean.status, 0, `C7-07 clean control: (<Link>(a): don't</Link>) and TS generic return types must pass: ${c707Clean.stdout}`);

        // C7-08: isTsNonNullBang distinguishes TS generic string escapes <T extends "a\"b"> from JSX attribute quotes
        const c708FailDir = join(scratch, "r7-c708-fail");
        mkdirSync(c708FailDir, { recursive: true });
        writeFileSync(
          join(c708FailDir, "GenericExtendsEscFail.tsx"),
          'const f = <T extends "a\\"b">(x: T) => x;\nif (true) !/`/.test("x");\nexport const Bad = () => <div style={{ color: "#ff00aa" }} />;\n'
        );
        writeFileSync(
          join(c708FailDir, "JsxAttrTrailingBsFail.tsx"),
          'export const A = () => <div title="a\\" />;\nexport const Bad = () => <div style={{ color: "#ff00aa" }} />;\n'
        );
        const c708Fail = runGate(r7Checker, c708FailDir);
        assert.equal(c708Fail.status, 1, `C7-08: unwaived drift after <T extends "a\\"b"> and JSX attr trailing backslash must fail: ${c708Fail.stdout}`);
        assert.match(c708Fail.stdout, /styleColors=2 \(max 0\)/, `C7-08: expected 2 styleColors: ${c708Fail.stdout}`);

        const c708CleanDir = join(scratch, "r7-c708-clean");
        mkdirSync(c708CleanDir, { recursive: true });
        writeFileSync(
          join(c708CleanDir, "GenericEscClean.tsx"),
          [
            'const f = <T extends "a\\"b">(x: T) => x;',
            'const g = <T = "a\\"b">(x: T) => x;',
            'const h = <const T = "a\\"b">(x: T) => x;',
            'if (true) !/`/.test("x");',
            '/* style={{ color: "#ff00aa" }} */',
            'export const Ok = () => <div title="a\\" />;',
          ].join("\n") + "\n"
        );
        const c708Clean = runGate(r7Checker, c708CleanDir);
        assert.equal(c708Clean.status, 0, `C7-08 clean control: escaped quotes inside TS generics & literal backslash in JSX attr must pass: ${c708Clean.stdout}`);

        // C7-09: projectMdxAsAstro matches </code> case-sensitively with lastIndex=i and EOF cache
        const c709FailDir = join(scratch, "r7-c709-fail");
        mkdirSync(c709FailDir, { recursive: true });
        writeFileSync(join(c709FailDir, "CapitalCodeChild.mdx"), '<Code><code>x</code><span style={{ color: "#ff00aa" }} /></Code>\n');
        writeFileSync(join(c709FailDir, "AfterCode.mdx"), '<code><Code>x</Code>a</code>\n<div style={{ color: "#ff00aa" }} />\n');
        const c709Fail = runGate(r7Checker, c709FailDir);
        assert.equal(c709Fail.status, 1, `C7-09: drift outside <code>...</code> must fail: ${c709Fail.stdout}`);
        assert.match(c709Fail.stdout, /styleColors=2 \(max 0\)/, `C7-09: expected 2 styleColors: ${c709Fail.stdout}`);

        const c709CleanDir = join(scratch, "r7-c709-clean");
        mkdirSync(c709CleanDir, { recursive: true });
        writeFileSync(join(c709CleanDir, "NestedCapitalCode.mdx"), '<code><Code>x</Code><span style={{ color: "#ff00aa" }} /></code>\n');
        const c709Clean = runGate(r7Checker, c709CleanDir);
        assert.equal(c709Clean.status, 0, `C7-09 clean control: <code><Code>x</Code>...</code> must stay masked inside <code>: ${c709Clean.stdout}`);

        const c709PerfCases = [
          ["unclosed-code-clean.mdx", "<code>".repeat(15000) + '\n<div className="text-fg" />\n', 0, null],
          ["unclosed-code-bad.mdx", "<code>".repeat(15000) + '\n<div style={{ color: "#ff00aa" }} />\n', 1, /styleColors=1 \(max 0\)/],
        ];
        for (const [fname, body, expStatus, outRe] of c709PerfCases) {
          const pDir = join(scratch, `r7-c709-${fname}`);
          mkdirSync(pDir, { recursive: true });
          writeFileSync(join(pDir, fname), body);
          const t0 = performance.now();
          const res = runGate(r7Checker, pDir);
          const dt = performance.now() - t0;
          assert.equal(res.status, expStatus, `C7-09 (${fname}): expected exit ${expStatus}, got ${res.status}: ${res.stdout}`);
          if (outRe) assert.match(res.stdout, outRe, `C7-09 (${fname}): unexpected output: ${res.stdout}`);
          assert.ok(dt < 15000, `C7-09 (${fname}): expected < 15000ms (O(N)), took ${dt.toFixed(1)}ms`);
        }

        // S7-15 parity: embedded decodeSourceBytes requires head.length >= 4 and oddNul >= 2 / evenNul >= 2
        const decMatch = r7CheckerSrc.match(/function decodeSourceBytes\(buf\) \{[\s\S]*?\n\}/);
        assert.ok(decMatch, "S7-15: embedded decodeSourceBytes must exist in emitted checker");
        const embeddedDecode = new Function("Buffer", `${decMatch[0]}; return decodeSourceBytes;`)(Buffer);
        assert.equal(embeddedDecode(Buffer.from([0x00])), null, "S7-15: 1-byte [0x00] must return null");
        assert.equal(embeddedDecode(Buffer.from([0x00, 0x01, 0x02])), null, "S7-15: 3-byte [0x00, 0x01, 0x02] must return null");
        assert.equal(embeddedDecode(Buffer.from([0x61, 0x00])), null, "S7-15: 2-byte [0x61, 0x00] must return null");
        assert.equal(embeddedDecode(Buffer.from([0x61, 0x00, 0x62, 0x00])), "ab", "S7-15: 4-byte BOM-less UTF-16LE decodes");
        assert.equal(embeddedDecode(Buffer.from([0x00, 0x61, 0x00, 0x62])), "ab", "S7-15: 4-byte BOM-less UTF-16BE decodes");
        const s715Dir = join(scratch, "r7-s715-decode");
        mkdirSync(s715Dir, { recursive: true });
        writeFileSync(join(s715Dir, "OneByte.css"), Buffer.from([0x00]));
        writeFileSync(join(s715Dir, "ThreeByte.css"), Buffer.from([0x00, 0x01, 0x02]));
        writeFileSync(join(s715Dir, "Bad.css"), Buffer.from(".ok { color: #ff00aa; }\n", "utf16le"));
        const s715Res = runGate(r7Checker, s715Dir);
        assert.equal(s715Res.status, 1, `S7-15 gate run failed: ${s715Res.stdout}`);
        assert.match(s715Res.stdout, /styleColors=1 \(max 0\)/);
      }
    }

    // Round 8 regressions & performance assertions (C8-01..C8-05, C8-09, #323-7)
    {
      const r8Proj = join(scratch, "r8-proj");
      const r8Out = join(scratch, "r8-out");
      mkdirSync(join(r8Proj, "src"), { recursive: true });
      mkdirSync(r8Out, { recursive: true });
      writeFileSync(
        join(r8Proj, "package.json"),
        JSON.stringify({ name: "r8-selftest", dependencies: { react: "^19.0.0", tailwindcss: "^4.0.0" } })
      );
      writeFileSync(join(r8Proj, "DESIGN.md"), "# Tokens\n--accent: #112233;\n");
      const tGen0 = performance.now();
      generateGuardrails({ targetDir: r8Proj, outDir: r8Out, stack: "tailwind" });
      const genDt = performance.now() - tGen0;
      assert.ok(genDt <= 5000, `R8: in-process generateGuardrails took ${genDt.toFixed(1)}ms (> 5000ms)`);
      const r8Checker = join(r8Out, "check-design-discipline.mjs");

      const runR8 = (caseName, files) => {
        const cDir = join(r8Proj, "src", caseName);
        mkdirSync(cDir, { recursive: true });
        for (const [fname, body] of Object.entries(files)) {
          writeFileSync(join(cDir, fname), body);
        }
        const t0 = performance.now();
        const res = spawnSync(process.execPath, [r8Checker, cDir], { encoding: "utf8" });
        return { ...res, dt: performance.now() - t0 };
      };

      // C8-01: bounded recursion depth prevents RangeError on deeply nested JSX attr exprs & template interpolations
      const c801Cases = [
        ["c801-div", { "C801Div.tsx": "<div a={\n".repeat(4000) + "1" + "\n} />".repeat(4000) }],
        ["c801-tpl", { "C801Tpl.tsx": "cn(`\n" + "<div>{`${cn(\n".repeat(4000) + "}`</div>\n".repeat(4000) }],
        ["c801-cn", { "C801ClassName.tsx": "<div className={\n".repeat(2000) + '"p-1"' + "\n} />".repeat(2000) }],
      ];
      for (const [name, files] of c801Cases) {
        const res = runR8(name, files);
        assert.notEqual(res.status, null, `C8-01 (${name}) crashed: ${res.stderr}`);
        assert.ok(!/RangeError/i.test(res.stderr || ""), `C8-01 (${name}) RangeError: ${res.stderr}`);
        assert.ok(res.dt <= 15000, `C8-01 (${name}) took ${res.dt.toFixed(1)}ms (> 15000ms)`);
      }

      // C8-02: O(N) disjoint non-JSX segments, memoized failed delim spans inside attr={...}, O(1) scanRange stack pops
      const c802Cases = [
        ["c802-attr-cn", { "AttrCn.tsx": "<div x={cn(} />\n".repeat(4000) }, 0, null],
        ["c802-attr-cn-rp", { "AttrCnRp.tsx": "const A = () => (\n" + "<div x={cn(} />\n".repeat(4000) + ");\n" }, 0, null],
        ["c802-valid-cn-clean", { "ValidCnClean.tsx": "cn(" + "<div>{cn(".repeat(2000) + '"p-1"' + ")}</div>".repeat(2000) + ");\n" }, 0, null],
        [
          "c802-valid-cn-arb",
          { "ValidCnArb.tsx": "export function C() { return cn(" + "<div>{cn(".repeat(500) + '"w-[12px]"' + ")}</div>".repeat(500) + "); }\n" },
          1,
          /twArbitrary=1\b/,
        ],
        ["c802-valid-cva-arb", { "ValidCvaArb.tsx": "const b = " + "cva(".repeat(500) + '"w-[12px]"' + ")".repeat(500) + ";\n" }, 1, /twArbitrary=1\b/],
        ["c802-cva-jsx-mid", { "CvaJsxMid.tsx": 'const b = cva(<div>{cn("w-[12px]")}</div>, { variants: {} });\n' }, 1, /twArbitrary=1\b/],
        ["c802-scanrange-stack", { "ScanRangeStack.tsx": "cn(\n" + "<div>{cn(\n".repeat(8000) + "}</div>\n".repeat(8000) }, 0, null],
        ["c802-styled-stack", { "StyledStack.tsx": "const x = styled.div`" + "${a".repeat(2000) + "`\n" }, 0, null],
      ];
      for (const [name, files, expStatus, outRe] of c802Cases) {
        const res = runR8(name, files);
        assert.equal(res.status, expStatus, `C8-02 (${name}) expected ${expStatus}, got ${res.status}: ${res.stdout} ${res.stderr}`);
        if (outRe) assert.match(res.stdout, outRe, `C8-02 (${name}) unexpected stdout: ${res.stdout}`);
        assert.ok(res.dt <= 15000, `C8-02 (${name}) took ${res.dt.toFixed(1)}ms (> 15000ms)`);
      }

      // C8-03: modifier generic quoted/template defaults <const|in|out T = "..."> / `...` with escape & !hasCloseTagAfter parity
      const c803Clean = runR8("c803-clean", {
        "ModDefaultsClean.tsx": [
          'export const f1 = <const T = "a">(x: T) => x;',
          'export const f2 = <in T = "a">(x: T) => x;',
          'export const f3 = <out T = "a">(x: T) => x;',
          'export const f4 = <in out T = "a">(x: T) => x;',
          'export const f5 = <const T = "a\\">">(x: T) => x;',
          "export const f6 = <const T = `a`>(x: T) => x;",
          '/* <div style={{ color: "#ff00aa" }} /> */',
          'if (true) !/`/.test("x");',
        ].join("\n") + "\n",
      });
      assert.equal(c803Clean.status, 0, `C8-03 clean failed: ${c803Clean.stdout} ${c803Clean.stderr}`);
      const c803Fail = runR8("c803-fail", {
        "ModDefaultsAfterFail.tsx": [
          'export const f1 = <const T = "a\\">">(x: T) => x;',
          "export const f2 = <const T = `a`>(x: T) => x;",
          'if (true) !/`/.test("x");',
          'export const Bad = () => <div style={{ color: "#ff00aa" }} />;',
        ].join("\n") + "\n",
        "JsxConstTagFail.tsx": 'export const X = () => <const T="a"><span style={{ color: "#ff00aa" }} /></const>;\n',
      });
      assert.equal(c803Fail.status, 1, `C8-03 fail expected exit 1: ${c803Fail.stdout}`);
      assert.match(c803Fail.stdout, /styleColors=2 \(max 0\)/, `C8-03 fail stdout: ${c803Fail.stdout}`);

      // C8-04: plain-id rtKind === "call-sig" gated on !hasCloseTag + preCtx guard parity
      const c804Clean = runR8("c804-clean", {
        "CallSigProseClean.tsx": [
          "export const C1 = () => (<Link>(a): bar, don't</Link>);",
          "export const C2 = () => (<Link>(a): bar; don't</Link>);",
          '/* <div style={{ color: "#ff00aa" }} /> */',
        ].join("\n") + "\n",
        "PreCtxArrowClean.tsx": [
          "export const P = () => (<div><Link>(a) => don't</Link></div>);",
          '/* <div style={{ color: "#ff00aa" }} /> */',
        ].join("\n") + "\n",
        "TsCallSigGenericClean.tsx": [
          "interface Fn { <T>(a): string; }",
          'if (true) !/`/.test("x");',
          '/* <div style={{ color: "#ff00aa" }} /> */',
        ].join("\n") + "\n",
      });
      assert.equal(c804Clean.status, 0, `C8-04 clean failed: ${c804Clean.stdout} ${c804Clean.stderr}`);
      const c804Fail = runR8("c804-fail", {
        "CallSigProseFail.tsx": [
          "export const C = () => (<Link>(a): bar, don't</Link>);",
          'export const Bad = () => <div style={{ color: "#ff00aa" }} />;',
          "export const Ok = 'safe';",
        ].join("\n") + "\n",
        "PreCtxArrowFail.tsx": [
          "export const P = () => (<div><Link>(a) => don't</Link><span style={{ color: \"#ff00aa\" }} /></div>);",
          "export const Ok = 'safe';",
        ].join("\n") + "\n",
      });
      assert.equal(c804Fail.status, 1, `C8-04 fail expected exit 1: ${c804Fail.stdout}`);
      assert.match(c804Fail.stdout, /styleColors=2 \(max 0\)/, `C8-04 fail stdout: ${c804Fail.stdout}`);

      // C8-05: projectMdxAsAstro balances nested lowercase <code>...</code> tags while keeping O(N) noCloseCodeFrom caching
      const c805Clean = runR8("c805-clean", {
        "NestedCode.mdx": '<code><code>x</code><span style={{ color: "#ff00aa" }} /></code>\n',
        "SelfClosingCode.mdx": '<code><code /><span style={{ color: "#ff00aa" }} /></code>\n',
      });
      assert.equal(c805Clean.status, 0, `C8-05 clean failed: ${c805Clean.stdout} ${c805Clean.stderr}`);
      const c805Fail = runR8("c805-fail", {
        "OutsideCode.mdx": '<code><code>x</code>y</code>\n<span style={{ color: "#ff00aa" }} />\n',
      });
      assert.equal(c805Fail.status, 1, `C8-05 fail expected exit 1: ${c805Fail.stdout}`);
      assert.match(c805Fail.stdout, /styleColors=1 \(max 0\)/, `C8-05 fail stdout: ${c805Fail.stdout}`);
      const c805Perf = runR8("c805-perf", {
        "NestedPerf.mdx": "<code>".repeat(15000) + "</code>\n",
      });
      assert.equal(c805Perf.status, 0, `C8-05 perf failed: ${c805Perf.stdout} ${c805Perf.stderr}`);
      assert.ok(c805Perf.dt <= 15000, `C8-05 perf took ${c805Perf.dt.toFixed(1)}ms (> 15000ms)`);

      // C8-09: trySymlink resolves relative targets against dirname(linkPath) for win32 junctions (also verified on POSIX)
      const c809Target = join(scratch, "r8-c809-target");
      const c809Parent = join(scratch, "r8-c809-sub");
      mkdirSync(c809Target, { recursive: true });
      mkdirSync(c809Parent, { recursive: true });
      writeFileSync(join(c809Target, "ok.txt"), "ok");
      const c809Link = join(c809Parent, "rel-dir-link");
      if (trySymlink("../r8-c809-target", c809Link, "dir")) {
        assert.ok(existsSync(join(c809Link, "ok.txt")), "C8-09: relative dir link must resolve to target");
      }

      // #323 item 7: compileLlmsFullTxt applies darwin/win32 case-insensitive containment on relative(realRoot, realDm)
      const mixedProj = join(scratch, "r8-MixCase-Proj");
      mkdirSync(mixedProj, { recursive: true });
      writeFileSync(join(mixedProj, "package.json"), JSON.stringify({ name: "r8-mixcase" }));
      writeFileSync(join(mixedProj, "DESIGN.md"), "# Design Tokens\n--brand: #abcdef;\n");
      const llmsTarget =
        process.platform === "darwin" || process.platform === "win32"
          ? join(scratch, "r8-mixcase-proj")
          : mixedProj;
      const llmsFullOut = join(scratch, "r8-llms-full.txt");
      const tLlms0 = performance.now();
      generateGuardrails({ targetDir: llmsTarget, outFile: llmsFullOut, llmsFull: true });
      const llmsDt = performance.now() - tLlms0;
      assert.ok(llmsDt <= budgetMs(5000), `R8 #323-7: llms-full generation took ${llmsDt.toFixed(1)}ms (> 5000ms)`);
      const llmsBody = readFileSync(llmsFullOut, "utf8");
      assert.match(llmsBody, /--brand: #abcdef/, "R8 #323-7: llms-full.txt must embed DESIGN.md");
      assert.ok(llmsBody.includes(`v${GENERATOR_VERSION}`), "R8 #323-7: expected GENERATOR_VERSION parity in llms-full.txt");
    }

    // Round 9 regressions & performance assertions (C9-01..C9-10, C9-14)
    {
      const r9Out = join(scratch, "r9-out");
      mkdirSync(r9Out, { recursive: true });
      generateGuardrails({ outDir: r9Out, stack: "tailwind", mode: "C" });
      const r9Checker = join(r9Out, "check-design-discipline.mjs");
      const r9CheckerSrc = readFileSync(r9Checker, "utf8");

      const runR9File = (name, fname, body, env = {}) => {
        const sub = join(scratch, "r9-" + name);
        mkdirSync(sub, { recursive: true });
        const fp = join(sub, fname);
        writeFileSync(fp, body);
        const t0 = performance.now();
        const res = spawnSync(process.execPath, [r9Checker, fp], { encoding: "utf8", env: { ...process.env, ...env } });
        return { ...res, dt: performance.now() - t0 };
      };

      // Extract pure helper slice from emitted checker for direct in-process unit + <= 5000ms perf checks
      const preHelperEnd = r9CheckerSrc.indexOf("const escLog =");
      const swHitsMarker = "let swHits = 0;\n";
      const swHitsIdx = r9CheckerSrc.indexOf(swHitsMarker);
      const midHelperStart = swHitsIdx === -1 ? -1 : swHitsIdx + swHitsMarker.length;
      const midHelperEnd = r9CheckerSrc.indexOf("if (isStyle) {");
      assert.ok(preHelperEnd !== -1 && midHelperStart !== -1 && midHelperEnd > midHelperStart, "R9: checker helper boundaries present");
      const r9LibPath = join(scratch, "r9-checker-helpers.mjs");
      const r9LibSrc =
        r9CheckerSrc.slice(0, preHelperEnd) +
        "\nconst weakWaivers = new Map();\nlet scanRel = \"\";\n" +
        r9CheckerSrc.slice(midHelperStart, midHelperEnd) +
        "\nexport { GUARDRAIL_DELIM_CACHE, findBalancedDelimEnd, extractJsStringChunks, extractJsValueBranches, isTokenizedColorFnExpr, hasUntokenizedColorFnExpr, findSvgBlockRanges, stripComments, getJsNonCodeSpans, maskCssNonColorHashes, extractTailwindClassAnalysis, countStyleColorsUnwaived, collectWaivedReflexLines, parseJsxOpenTagAt, scanNonRecursiveJsxOpenTag, computeMarkupRegions };\n";
      writeFileSync(r9LibPath, r9LibSrc);
      const r9Lib = await import(pathToFileURL(r9LibPath).href);

      // C9-01: findBalancedDelimEnd keys cache strictly without limit and enforces hit < limit
      {
        const pad = "x".repeat(260);
        const s = `${pad}(({ ${"y".repeat(80)} }))`;
        const p0 = s.indexOf("(");
        const p1 = p0 + 1;
        const bIdx = s.indexOf("{");
        assert.equal(r9Lib.findBalancedDelimEnd(s, p0, "(", ")", true, bIdx + 5), -1, "C9-01: bounded endLimit before close returns -1");
        assert.equal(r9Lib.findBalancedDelimEnd(s, p0, "(", ")", true), s.length - 1, "C9-01: unbounded call after bounded miss still returns full close");
        assert.equal(r9Lib.findBalancedDelimEnd(s, p1, "(", ")", true, s.length - 1), s.length - 2, "C9-01: cached intermediate opener hit < limit succeeds");
        assert.equal(r9Lib.findBalancedDelimEnd(s, p1, "(", ")", true, s.length - 2), -1, "C9-01: cached intermediate opener enforces hit < limit");
        assert.equal(r9Lib.findBalancedDelimEnd(s, bIdx, "{", "}", true, s.length - 1), s.length - 3, "C9-01: bounded brace call >= 64 chars finds close");
        assert.equal(r9Lib.findBalancedDelimEnd(s, bIdx, "{", "}", true, s.length - 3), -1, "C9-01: cached brace opener enforces hit < limit");
        const cacheModes = r9Lib.GUARDRAIL_DELIM_CACHE.get(s);
        assert.ok(cacheModes && cacheModes.has("()1") && cacheModes.has("{}1"), "C9-01: modeKey uses unbounded openCh+closeCh+allowJsx");
        assert.equal(cacheModes.size, 2, "C9-01: cache must not create per-limit modeKeys");

        const divCn16k = "<div a={cn(\n".repeat(16000);
        const tIn0 = performance.now();
        for (let k = 0; k < 200; k++) {
          const pos = divCn16k.indexOf("{", k * 12);
          assert.equal(r9Lib.findBalancedDelimEnd(divCn16k, pos, "{", "}", true, pos + 2048), -1);
        }
        const dtIn0 = performance.now() - tIn0;
        assert.ok(dtIn0 <= 5000, `C9-01: in-process 16k <div a={cn(\\n took ${dtIn0.toFixed(1)}ms (> 5000ms)`);
        assert.equal(r9Lib.GUARDRAIL_DELIM_CACHE.get(divCn16k).size, 1, "C9-01: 200 varying endLimits share 1 modeMap");

        const r901a = runR9File("c901-divcn", "DivCn16k.tsx", divCn16k);
        assert.equal(r901a.status, 0, `C9-01 divCn16k failed: ${r901a.stdout} ${r901a.stderr}`);
        assert.ok(r901a.dt <= 15000, `C9-01 divCn16k took ${r901a.dt.toFixed(1)}ms (> 15000ms)`);
        const r901b = runR9File("c901-tagbal", "TagBal16k.tsx", "interface F { <div>(a): string; }\n" + divCn16k + "/* c */\n</div>");
        assert.equal(r901b.status, 0, `C9-01 tagBal16k failed: ${r901b.stdout} ${r901b.stderr}`);
        assert.ok(r901b.dt <= 15000, `C9-01 tagBal16k took ${r901b.dt.toFixed(1)}ms (> 15000ms)`);
        const r901CleanCtrl = runR9File("c901-ctrl", "Ctrl.tsx", 'export const C = () => <div a={cn("p-[13px]")} />;\n');
        assert.equal(r901CleanCtrl.status, 1, "C9-01 control: cn(\"p-[13px]\") must still flag twArbitrary=1");
        assert.match(r901CleanCtrl.stdout, /twArbitrary=1\b/);
      }

      // C9-02: extractJsStringChunks / scanTpl depth cap (6000 deep ${...})
      {
        const bt = String.fromCharCode(96);
        const deep6k = `${bt}\${`.repeat(6000) + `${bt}p-1${bt}` + `}${bt}`.repeat(6000);
        const t02 = performance.now();
        const chunks = r9Lib.extractJsStringChunks(deep6k, false, null, false, { allowJsx: true });
        const dt02 = performance.now() - t02;
        assert.ok(Array.isArray(chunks) && dt02 <= 5000, `C9-02: in-process 6000-deep template took ${dt02.toFixed(1)}ms (> 5000ms)`);

        const r902Clean = runR9File("c902-clean", "DeepTpl6k.tsx", `export const x = cn(${deep6k});\n`);
        assert.equal(r902Clean.status, 0, `C9-02 clean 6k template failed: ${r902Clean.stderr}`);
        assert.ok(!/RangeError/i.test(r902Clean.stderr || ""), `C9-02 RangeError: ${r902Clean.stderr}`);
        assert.ok(r902Clean.dt <= 15000, `C9-02 child took ${r902Clean.dt.toFixed(1)}ms (> 15000ms)`);

        const r902Ctrl = runR9File("c902-ctrl", "CtrlTpl.tsx", `export const y = cn(${bt}\${${bt}\${"bg-[#ff00aa]"}${bt}}${bt});\n`);
        assert.equal(r902Ctrl.status, 1, "C9-02 control: nested template arbitrary class must still flag");
        assert.match(r902Ctrl.stdout, /twArbitrary=1\b/);
      }

      // C9-03: iterative extractJsValueBranches (8000 chained ?: ternaries)
      {
        const tern8kClean = "a ? 'var(--a)' :\n".repeat(8000) + "'var(--b)'";
        const t03 = performance.now();
        const brRes = r9Lib.extractJsValueBranches(tern8kClean, true);
        const dt03 = performance.now() - t03;
        assert.equal(brRes.isConditional, true);
        assert.equal(brRes.branches.length, 8001, "C9-03: 8000 chained ternaries must yield all 8001 branches");
        assert.ok(dt03 <= 5000, `C9-03: in-process 8k ternaries took ${dt03.toFixed(1)}ms (> 5000ms)`);

        const r903Clean = runR9File("c903-clean", "Tern8kClean.tsx", `export const C = styled.div\`color: \${${tern8kClean}}\`;\n`);
        assert.equal(r903Clean.status, 0, `C9-03 clean 8k ternary failed: ${r903Clean.stdout} ${r903Clean.stderr}`);
        assert.ok(r903Clean.dt <= 15000, `C9-03 clean child took ${r903Clean.dt.toFixed(1)}ms (> 15000ms)`);

        const tern8kBad = "a ? 'var(--a)' :\n".repeat(8000) + "'#ff00aa'";
        const r903Bad = runR9File("c903-bad", "Tern8kBad.tsx", `export const B = styled.div\`color: \${${tern8kBad}}\`;\n`);
        assert.equal(r903Bad.status, 1, "C9-03 control: 8001st '#ff00aa' branch must still flag styleColors=1");
        assert.match(r903Bad.stdout, /styleColors=1\b/);
        assert.ok(r903Bad.dt <= 15000, `C9-03 bad child took ${r903Bad.dt.toFixed(1)}ms (> 15000ms)`);
      }

      // C9-04: mutual-recursion depth guard in isTokenizedColorFnExpr / hasUntokenizedColorFnExpr (3000 nested color-mix)
      {
        const mix3k = "color-mix(in oklch, var(--a), ".repeat(3000) + "var(--b)" + ")".repeat(3000);
        const t04 = performance.now();
        assert.equal(r9Lib.isTokenizedColorFnExpr(mix3k), true, "C9-04: 3000 nested tokenized color-mix must return true");
        assert.equal(r9Lib.hasUntokenizedColorFnExpr(mix3k), false, "C9-04: 3000 nested tokenized color-mix must not be untokenized");
        const dt04 = performance.now() - t04;
        assert.ok(dt04 <= 5000, `C9-04: in-process 3000 nested color-mix took ${dt04.toFixed(1)}ms (> 5000ms)`);

        const r904Css = runR9File("c904-css", "Mix3k.css", `.a { color: ${mix3k}; }\n`);
        assert.equal(r904Css.status, 0, `C9-04 CSS 3k failed: ${r904Css.stderr}`);
        assert.ok(r904Css.dt <= 15000, `C9-04 CSS child took ${r904Css.dt.toFixed(1)}ms (> 15000ms)`);

        const r904Bad = runR9File("c904-bad", "MixBad.css", ".bad { color: color-mix(in oklch, var(--a), rgb(255, 0, 0)); }\n");
        assert.equal(r904Bad.status, 1, "C9-04 control: untokenized inner rgb() must still flag");
        assert.match(r904Bad.stdout, /styleColors=1\b/);
      }

      // C9-05: O(N) findSvgBlockRanges on 16k unclosed <svg> and <svg a
      {
        const svg16k = "<svg>\n".repeat(16000);
        const svgA16k = "<svg a \n".repeat(16000);
        const t05 = performance.now();
        assert.deepEqual(r9Lib.findSvgBlockRanges(svg16k, false, ".tsx"), []);
        assert.deepEqual(r9Lib.findSvgBlockRanges(svgA16k, false, ".tsx"), []);
        const dt05 = performance.now() - t05;
        assert.ok(dt05 <= 5000, `C9-05: in-process 16k unclosed <svg>/<svg a took ${dt05.toFixed(1)}ms (> 5000ms)`);

        const r905a = runR9File("c905-svg", "Svg16k.tsx", svg16k);
        assert.equal(r905a.status, 0);
        assert.ok(r905a.dt <= 15000, `C9-05 svg16k child took ${r905a.dt.toFixed(1)}ms (> 15000ms)`);
        const r905b = runR9File("c905-svga", "SvgA16k.tsx", svgA16k);
        assert.equal(r905b.status, 0);
        assert.ok(r905b.dt <= 15000, `C9-05 svgA16k child took ${r905b.dt.toFixed(1)}ms (> 15000ms)`);

        const r905Ctrl = runR9File("c905-ctrl", "SvgNested.tsx", 'export const S = () => <svg><svg><path fill="#112233" /></svg>\n');
        assert.equal(r905Ctrl.status, 0);
        assert.match(r905Ctrl.stdout, /styleColors=0 \(max 0\).*svgColors=1/, "C9-05 control: closed inner <svg> inside unclosed outer <svg> counts as svgColors=1");
      }

      // C9-06: O(N) stripComments on 16k don't contractions in .tsx
      {
        const dont16k = "don't ".repeat(16000) + "\n";
        const t06 = performance.now();
        const stripped = r9Lib.stripComments(dont16k, false, true, true, true);
        const dt06 = performance.now() - t06;
        assert.equal(stripped, dont16k, "C9-06: 16k don't contractions must preserve text");
        assert.ok(dt06 <= 5000, `C9-06: in-process 16k don't took ${dt06.toFixed(1)}ms (> 5000ms)`);

        const r906 = runR9File("c906-dont", "Dont16k.tsx", dont16k);
        assert.equal(r906.status, 0);
        assert.ok(r906.dt <= 15000, `C9-06 child took ${r906.dt.toFixed(1)}ms (> 15000ms)`);
        const r906Ctrl = runR9File("c906-ctrl", "DontCtrl.tsx", 'export const B = () => <div>don\'t <span style={{ color: "#ff00aa" }} /></div>;\n');
        assert.equal(r906Ctrl.status, 1);
        assert.match(r906Ctrl.stdout, /styleColors=1\b/);
      }

      // C9-07: O(N log N) countStyleColorsUnwaived over 32k hex+rgb pairs
      {
        const hexRgb32k = ".a { color: #112233; background: rgb(1, 2, 3); }\n".repeat(32000);
        const t07 = performance.now();
        const cnt07 = r9Lib.countStyleColorsUnwaived([{ text: hexRgb32k, baseLine: 1 }], new Map(), "a.css");
        const dt07 = performance.now() - t07;
        assert.equal(cnt07, 64000);
        assert.ok(dt07 <= 5000, `C9-07: in-process 32k hex+rgb pairs took ${dt07.toFixed(1)}ms (> 5000ms)`);

        // 1.66 MB: above the default 1 MB cap, so the perf check raises it to have the file analysed.
        const r907 = runR9File("c907-32k", "HexRgb32k.css", hexRgb32k, { DSAF_MAX_FILE_BYTES: "2000000" });
        assert.equal(r907.status, 1);
        assert.match(r907.stdout, /styleColors=64000\b/);
        assert.ok(r907.dt <= 15000, `C9-07 child took ${r907.dt.toFixed(1)}ms (> 15000ms)`);

        const r907Ctrl = runR9File("c907-ctrl", "HexMix.css", ".a { color: color-mix(in oklch, #112233, var(--a)); border-color: rgb(1, 2, 3); }\n");
        assert.equal(r907Ctrl.status, 1);
        assert.match(r907Ctrl.stdout, /styleColors=2\b/, "C9-07 control: hex inside color-mix must not be double-counted");
      }

      // C9-08: O(N) maskCssNonColorHashes on 16k #id #{ $a } {} in .scss
      {
        const scss16k = "#id #{ $a } {}\n".repeat(16000);
        const t08 = performance.now();
        const m08 = r9Lib.maskCssNonColorHashes(scss16k, false, false);
        const dt08 = performance.now() - t08;
        assert.equal(m08.includes("#id"), false, "C9-08: #id selector hash must be masked");
        assert.equal(m08.includes("{ $a }"), true, "C9-08: SCSS #{ $a } interpolation body must remain intact");
        assert.equal(r9Lib.maskCssNonColorHashes("#id #{ #ff00aa } {}\n", false, false), "     { #ff00aa } {}\n", "C9-08: #id masked while #{ #ff00aa } body preserved");
        assert.ok(dt08 <= 5000, `C9-08: in-process 16k .scss took ${dt08.toFixed(1)}ms (> 5000ms)`);

        const r908 = runR9File("c908-scss", "Interp16k.scss", scss16k);
        assert.equal(r908.status, 0);
        assert.ok(r908.dt <= 15000, `C9-08 child took ${r908.dt.toFixed(1)}ms (> 15000ms)`);
        const r908Ctrl = runR9File("c908-ctrl", "InterpCtrl.scss", "#id #{ $a } { color: #ff00aa; }\n");
        assert.equal(r908Ctrl.status, 1);
        assert.match(r908Ctrl.stdout, /styleColors=1\b/);
      }

      // C9-09: O(N log N) scanCvaClassExpr over 16k cva variants with JSX
      {
        const cva16k =
          "export const X = cva(<div>1</div>, { variants: { k: {\n" +
          Array.from({ length: 16000 }, (_, i) => `k${i}: ${i % 2 === 0 ? "<div>x</div>" : '"p-1"'}`).join(",\n") +
          "\n} } });\n";
        const t09 = performance.now();
        const twRes = r9Lib.extractTailwindClassAnalysis(cva16k, [], false, ".tsx", []);
        const dt09 = performance.now() - t09;
        assert.ok(twRes.twChunks.length >= 8000 && dt09 <= 5000, `C9-09: in-process 16k cva+JSX took ${dt09.toFixed(1)}ms (> 5000ms)`);

        const r909 = runR9File("c909-cva", "CvaJsx16k.tsx", cva16k);
        assert.equal(r909.status, 0);
        assert.ok(r909.dt <= 15000, `C9-09 child took ${r909.dt.toFixed(1)}ms (> 15000ms)`);

        const r909Ctrl = runR9File("c909-ctrl", "CvaJsxBad.tsx", 'export const X = cva(<div>1</div>, { base: "p-[13px]", variants: { s: { a: <span>x</span>, b: "bg-[#ff00aa]" } } });\n');
        assert.equal(r909Ctrl.status, 1);
        assert.match(r909Ctrl.stdout, /twArbitrary=2\b/);
      }

      // C9-10: attribute-tokenized <style>/<script> lang= extraction (quoted + unquoted, ignoring quoted data-note)
      {
        const r910Scss = runR9File("c910-vue-scss", "StyleUnquotedScss.vue", "<style lang=scss>\n// #ff00aa !important\n.ok { color: var(--ink); }\n</style>\n<template><div /></template>\n");
        assert.equal(r910Scss.status, 0, `C9-10 .vue <style lang=scss> must suppress SCSS line comment: ${r910Scss.stdout}`);

        const r910Tsx = runR9File("c910-vue-tsx", "ScriptUnquotedTsx.vue", '<script setup lang=tsx>\nexport const Bad = () => <div style={{ color: "#ff00aa" }} />;\n</script>\n<template><div /></template>\n');
        assert.equal(r910Tsx.status, 1, `C9-10 .vue <script lang=tsx> must detect inline JSX hex: ${r910Tsx.stdout}`);
        assert.match(r910Tsx.stdout, /styleColors=1\b/);

        const r910Trap = runR9File("c910-trap", "DataNoteTrap.vue", '<style data-note=\'lang="scss"\'>\n.ok { color: var(--ink); }\n// #ff00aa\n</style>\n<template><div /></template>\n');
        assert.equal(r910Trap.status, 1, `C9-10 data-note='lang="scss"' must NOT suppress CSS line hex: ${r910Trap.stdout}`);
        assert.match(r910Trap.stdout, /styleColors=1\b/);

        const r910ScriptTrap = runR9File("c910-strap", "DataNoteScriptTrap.vue", '<script data-note=\'lang="tsx"\'>\n/* <div style={{ color: "#ff00aa" }} /> */\n</script>\n<template><div /></template>\n');
        assert.equal(r910ScriptTrap.status, 0, "C9-10 data-note='lang=\"tsx\"' control must stay clean");
      }

      // C9-14: createJsxChildrenCursor fallback scan ignores comments/strings after TS interface call-sigs
      {
        const r914Line = runR9File("c914-line", "CallSigLineClose.tsx", 'interface Fn { <Link>(a): string; }\n/* <div style={{ color: "#ff00aa" }} /> bg-[#ff00aa] !important */\n// </Link>\n');
        assert.equal(r914Line.status, 0, `C9-14 /* ... */ before // </Link> must suppress inJsxCmt cleanly: ${r914Line.stdout}`);

        const r914Str = runR9File("c914-str", "CallSigStrClose.tsx", 'interface Fn { <Link>(a): string; }\n/* <div style={{ color: "#ff00aa" }} /> */\nconst s = "</Link>";\n');
        assert.equal(r914Str.status, 0, `C9-14 /* ... */ before "</Link>" string must stay clean: ${r914Str.stdout}`);

        const r914Blk = runR9File("c914-blk", "CallSigBlkClose.tsx", 'interface Fn { <Link>(a): string; }\n/* <div style={{ color: "#ff00aa" }} /> */\n/* </Link> */\n');
        assert.equal(r914Blk.status, 0, `C9-14 /* ... */ before /* </Link> */ must stay clean: ${r914Blk.stdout}`);

        const r914CtrlOk = runR9File("c914-ctrl-ok", "RealLinkOk.tsx", "export const C = () => (<Link>(a): bar, don't</Link>);\n/* <div style={{ color: \"#ff00aa\" }} /> */\n");
        assert.equal(r914CtrlOk.status, 0, "C9-14 control: real <Link> with prose still closes cleanly");

        const r914CtrlBad = runR9File("c914-ctrl-bad", "RealLinkBad.tsx", 'export const C = () => (<Link>(a): bar<span style={{ color: "#ff00aa" }} /></Link>);\n');
        assert.equal(r914CtrlBad.status, 1, "C9-14 control: live violation inside real <Link> still flags");
        assert.match(r914CtrlBad.stdout, /styleColors=1\b/);
      }

      // Round 10 regressions, clean controls & performance assertions (C10-01..C10-06, C10-09, C10-10)
      {
        const bt = String.fromCharCode(96);

        // C10-01: O(N) iterative workstack for nested color-mix / color fns (depth 65 & 3000, fail-closed, CSS + Tailwind)
        {
          const mix65Bad = "color-mix(in oklch, var(--a), ".repeat(65) + "rgb(255, 0, 0)" + ")".repeat(65);
          const mix3kBad = "color-mix(in oklch, var(--a), ".repeat(3000) + "rgb(255, 0, 0)" + ")".repeat(3000);
          const mix3kOk = "color-mix(in oklch, var(--a), ".repeat(3000) + "var(--b)" + ")".repeat(3000);
          const twMix65Bad = mix65Bad.replace(/ /g, "_");
          const twMix3kBad = mix3kBad.replace(/ /g, "_");
          const twMix3kOk = mix3kOk.replace(/ /g, "_");

          const t01 = performance.now();
          assert.equal(r9Lib.isTokenizedColorFnExpr(mix65Bad), false, "C10-01: depth-65 untokenized color-mix must return false");
          assert.equal(r9Lib.hasUntokenizedColorFnExpr(mix65Bad), true, "C10-01: depth-65 untokenized color-mix must flag untokenized");
          assert.equal(r9Lib.isTokenizedColorFnExpr(mix3kBad), false, "C10-01: depth-3000 untokenized color-mix must return false");
          assert.equal(r9Lib.hasUntokenizedColorFnExpr(mix3kBad), true, "C10-01: depth-3000 untokenized color-mix must flag untokenized");
          assert.equal(r9Lib.isTokenizedColorFnExpr(mix3kOk), true, "C10-01 control: depth-3000 tokenized color-mix must return true");
          assert.equal(r9Lib.hasUntokenizedColorFnExpr(mix3kOk), false, "C10-01 control: depth-3000 tokenized color-mix must not flag untokenized");
          const dt01 = performance.now() - t01;
          assert.ok(dt01 <= 5000, `C10-01: in-process nested color-mix checks took ${dt01.toFixed(1)}ms (> 5000ms)`);

          const r1001Css65 = runR9File("c1001-css65", "Mix65Bad.css", `.bad { color: ${mix65Bad}; }\n`);
          assert.equal(r1001Css65.status, 1, "C10-01: depth-65 CSS color-mix with rgb() must flag styleColors=1");
          assert.match(r1001Css65.stdout, /styleColors=1\b/);
          assert.ok(r1001Css65.dt <= 15000, `C10-01 css65 took ${r1001Css65.dt.toFixed(1)}ms (> 15000ms)`);

          const r1001Css3k = runR9File("c1001-css3k", "Mix3kBad.css", `.bad { color: ${mix3kBad}; }\n`);
          assert.equal(r1001Css3k.status, 1, `C10-01: depth-3000 CSS color-mix with rgb() must flag styleColors=1: ${r1001Css3k.stderr}`);
          assert.match(r1001Css3k.stdout, /styleColors=1\b/);
          assert.ok(!/RangeError/i.test(r1001Css3k.stderr || ""), `C10-01 css3k RangeError: ${r1001Css3k.stderr}`);
          assert.ok(r1001Css3k.dt <= 15000, `C10-01 css3k took ${r1001Css3k.dt.toFixed(1)}ms (> 15000ms)`);

          const r1001Tw65 = runR9File("c1001-tw65", "TwMix65Bad.tsx", `export const A = () => <div className="bg-[${twMix65Bad}]" />;\n`);
          assert.equal(r1001Tw65.status, 1, "C10-01: depth-65 Tailwind color-mix with rgb() must flag twArbitrary=1");
          assert.match(r1001Tw65.stdout, /twArbitrary=1\b/);
          assert.ok(r1001Tw65.dt <= 15000, `C10-01 tw65 took ${r1001Tw65.dt.toFixed(1)}ms (> 15000ms)`);

          const r1001Tw3k = runR9File("c1001-tw3k", "TwMix3kBad.tsx", `export const B = () => <div className="bg-[${twMix3kBad}]" />;\n`);
          assert.equal(r1001Tw3k.status, 1, `C10-01: depth-3000 Tailwind color-mix with rgb() must flag twArbitrary=1: ${r1001Tw3k.stderr}`);
          assert.match(r1001Tw3k.stdout, /twArbitrary=1\b/);
          assert.ok(!/RangeError/i.test(r1001Tw3k.stderr || ""), `C10-01 tw3k RangeError: ${r1001Tw3k.stderr}`);
          assert.ok(r1001Tw3k.dt <= 15000, `C10-01 tw3k took ${r1001Tw3k.dt.toFixed(1)}ms (> 15000ms)`);

          const r1001CtrlCss = runR9File("c1001-ctrl-css", "Mix3kOk.css", `.ok { color: ${mix3kOk}; }\n`);
          assert.equal(r1001CtrlCss.status, 0, `C10-01 control: depth-3000 all-tokenized CSS must pass: ${r1001CtrlCss.stdout} ${r1001CtrlCss.stderr}`);
          assert.ok(r1001CtrlCss.dt <= 15000, `C10-01 ctrl css took ${r1001CtrlCss.dt.toFixed(1)}ms (> 15000ms)`);

          const r1001CtrlTw = runR9File("c1001-ctrl-tw", "TwMix3kOk.tsx", `export const C = () => <div className="bg-[${twMix3kOk}]" />;\n`);
          assert.equal(r1001CtrlTw.status, 0, `C10-01 control: depth-3000 all-tokenized Tailwind must pass: ${r1001CtrlTw.stdout} ${r1001CtrlTw.stderr}`);
          assert.ok(r1001CtrlTw.dt <= 15000, `C10-01 ctrl tw took ${r1001CtrlTw.dt.toFixed(1)}ms (> 15000ms)`);
        }

        // C10-02 / C11-01: findBalancedDelimEnd cache integrity when JSX { ... } discards unclosed ( / [
        {
          const pad = "x".repeat(260);
          const sParen = pad + "foo(<div>{ (1 }</div>)";
          const pOpen = sParen.indexOf("(");
          const pInner = sParen.indexOf("(", pOpen + 1);
          const sParenUnclosed = pad + "foo(<div>{ (1 }</div>";
          const sBrack = pad + "foo[<div>{ [1 }</div>]";
          const bOpen = sBrack.indexOf("[");
          const bInner = sBrack.indexOf("[", bOpen + 1);
          const sNested = pad + "foo( (<div>{ (1 }</div>) )";
          const nOpen = sNested.indexOf("(");
          const nMid = sNested.indexOf("(", nOpen + 1);
          const nInner = sNested.lastIndexOf("(");

          const t02 = performance.now();
          assert.equal(r9Lib.findBalancedDelimEnd(sParen, pOpen, "(", ")", true), sParen.length - 1, "C10-02: call 1 outer '(' closes after JSX '}' discards inner '('");
          assert.equal(r9Lib.findBalancedDelimEnd(sParen, pOpen, "(", ")", true), sParen.length - 1, "C10-02: call 2 cached outer '(' matches call 1");
          assert.equal(r9Lib.findBalancedDelimEnd(sParen, pOpen, "(", ")", true), sParen.length - 1, "C10-02: call 3 cached outer '(' matches call 1");
          assert.equal(r9Lib.findBalancedDelimEnd(sParen + " ", pOpen, "(", ")", true), sParen.length - 1, "C10-02: uncached outer '(' matches cached");
          assert.equal(r9Lib.findBalancedDelimEnd(sParen, pInner, "(", ")", true), -1, "C10-02: call 1 cached-by-outer inner unclosed JSX '(' returns -1");
          assert.equal(r9Lib.findBalancedDelimEnd(sParen, pInner, "(", ")", true), -1, "C10-02: call 2 cached inner unclosed JSX '(' returns -1");
          assert.equal(r9Lib.findBalancedDelimEnd(sParen + " ", pInner, "(", ")", true), -1, "C12-17: cache-hit inner unclosed JSX '(' from outer scan returns -1");
          const sParenUnclosedFresh = sParenUnclosed + "  ";
          assert.equal(r9Lib.GUARDRAIL_DELIM_CACHE.has(sParenUnclosedFresh), false, "C12-17: fresh unclosed '(' string is genuinely uncached");
          assert.equal(r9Lib.findBalancedDelimEnd(sParenUnclosedFresh, pInner, "(", ")", true), -1, "C12-17: genuinely uncached unclosed '(' returns -1");
          assert.equal(r9Lib.findBalancedDelimEnd(sParenUnclosed, pOpen, "(", ")", true), -1, "C10-02: call 1 unclosed outer '(' returns -1");
          assert.equal(r9Lib.findBalancedDelimEnd(sParenUnclosed, pOpen, "(", ")", true), -1, "C10-02: call 2 cached unclosed outer '(' returns -1");
          assert.equal(r9Lib.findBalancedDelimEnd(sParenUnclosed + " ", pOpen, "(", ")", true), -1, "C10-02: uncached unclosed outer '(' returns -1");

          assert.equal(r9Lib.findBalancedDelimEnd(sBrack, bOpen, "[", "]", true), sBrack.length - 1, "C10-02: call 1 outer '[' closes after JSX '}' discards inner '['");
          assert.equal(r9Lib.findBalancedDelimEnd(sBrack, bOpen, "[", "]", true), sBrack.length - 1, "C10-02: call 2 cached outer '[' matches call 1");
          assert.equal(r9Lib.findBalancedDelimEnd(sBrack + " ", bOpen, "[", "]", true), sBrack.length - 1, "C10-02: uncached outer '[' matches cached");
          assert.equal(r9Lib.findBalancedDelimEnd(sBrack, bInner, "[", "]", true), -1, "C10-02: call 1 cached-by-outer inner unclosed JSX '[' returns -1");
          assert.equal(r9Lib.findBalancedDelimEnd(sBrack, bInner, "[", "]", true), -1, "C10-02: call 2 cached inner unclosed JSX '[' returns -1");
          assert.equal(r9Lib.findBalancedDelimEnd(sBrack + " ", bInner, "[", "]", true), -1, "C12-17: cache-hit inner unclosed JSX '[' from outer scan returns -1");
          const sBrackUnclosedFresh = pad + "foo[<div>{ [1 }</div>  ";
          assert.equal(r9Lib.GUARDRAIL_DELIM_CACHE.has(sBrackUnclosedFresh), false, "C12-17: fresh unclosed '[' string is genuinely uncached");
          assert.equal(r9Lib.findBalancedDelimEnd(sBrackUnclosedFresh, bInner, "[", "]", true), -1, "C12-17: genuinely uncached unclosed '[' returns -1");

          assert.equal(r9Lib.findBalancedDelimEnd(sNested, nOpen, "(", ")", true), sNested.length - 1, "C10-02: call 1 nested outer '(' closes cleanly");
          assert.equal(r9Lib.findBalancedDelimEnd(sNested, nOpen, "(", ")", true), sNested.length - 1, "C10-02: call 2 cached nested outer '(' matches call 1");
          assert.equal(r9Lib.findBalancedDelimEnd(sNested + " ", nOpen, "(", ")", true), sNested.length - 1, "C10-02: uncached nested outer '(' matches cached");
          assert.equal(r9Lib.findBalancedDelimEnd(sNested, nMid, "(", ")", true), sNested.length - 3, "C10-02: cached middle '(' closes cleanly");
          assert.equal(r9Lib.findBalancedDelimEnd(sNested + " ", nMid, "(", ")", true), sNested.length - 3, "C12-17: cache-hit middle '(' from outer scan matches cached");
          assert.equal(r9Lib.findBalancedDelimEnd(sNested, nInner, "(", ")", true), -1, "C10-02: cached-by-outer inner unclosed JSX '(' returns -1");
          assert.equal(r9Lib.findBalancedDelimEnd(sNested + " ", nInner, "(", ")", true), -1, "C12-17: cache-hit inner unclosed JSX '(' from outer scan returns -1");
          const sNestedUnclosedFresh = pad + "foo( (<div>{ (1 }</div>  ";
          assert.equal(r9Lib.GUARDRAIL_DELIM_CACHE.has(sNestedUnclosedFresh), false, "C12-17: fresh unclosed nested '(' string is genuinely uncached");
          assert.equal(r9Lib.findBalancedDelimEnd(sNestedUnclosedFresh, nInner, "(", ")", true), -1, "C12-17: genuinely uncached unclosed nested '(' returns -1");

          const sParenOk = pad + "foo(<div>{ (1) }</div>)";
          const sBrackOk = pad + "foo[<div>{ [1] }</div>]";
          assert.equal(r9Lib.findBalancedDelimEnd(sParenOk, sParenOk.indexOf("("), "(", ")", true), sParenOk.length - 1, "C10-02 control: balanced JSX '(' call 1 closes cleanly");
          assert.equal(r9Lib.findBalancedDelimEnd(sParenOk, sParenOk.indexOf("("), "(", ")", true), sParenOk.length - 1, "C10-02 control: balanced JSX '(' call 2 cached closes cleanly");
          assert.equal(r9Lib.findBalancedDelimEnd(sBrackOk, sBrackOk.indexOf("["), "[", "]", true), sBrackOk.length - 1, "C10-02 control: balanced JSX '[' call 1 closes cleanly");
          assert.equal(r9Lib.findBalancedDelimEnd(sBrackOk, sBrackOk.indexOf("["), "[", "]", true), sBrackOk.length - 1, "C10-02 control: balanced JSX '[' call 2 cached closes cleanly");
          const dt02 = performance.now() - t02;
          assert.ok(dt02 <= 5000, `C10-02: in-process checks took ${dt02.toFixed(1)}ms (> 5000ms)`);

          const r1002CtrlOk = runR9File("c1002-ctrl-ok", "BalJsxOk.tsx", "export const C = () => <div a={fn(<div>{ (1) }</div>)} />;\n");
          assert.equal(r1002CtrlOk.status, 0, "C10-02 control: clean balanced JSX expr passes");
          assert.ok(r1002CtrlOk.dt <= 15000, `C10-02 ctrl ok took ${r1002CtrlOk.dt.toFixed(1)}ms (> 15000ms)`);

          const r1002CtrlBad = runR9File("c1002-ctrl-bad", "BalJsxBad.tsx", 'export const D = () => <div a={fn(<div>{ (1) }</div>)} style={{ color: "#ff00aa" }} />;\n');
          assert.equal(r1002CtrlBad.status, 1, "C10-02 control: style color alongside balanced JSX expr still flags");
          assert.match(r1002CtrlBad.stdout, /styleColors=1\b/);
        }

        // C10-03: iterative extractJsStringChunks / scanTpl preserves depth 129 and depth 6000 nested ${...}
        {
          const deep129Bad = `${bt}\${`.repeat(129) + '"bg-[#ff00aa]"' + `}${bt}`.repeat(129);
          const deep6kBad = `${bt}\${`.repeat(6000) + '"bg-[#ff00aa]"' + `}${bt}`.repeat(6000);
          const deep6kClean = `${bt}\${`.repeat(6000) + '"p-1"' + `}${bt}`.repeat(6000);

          const t03 = performance.now();
          const ch129 = r9Lib.extractJsStringChunks(deep129Bad, false, null, false, { allowJsx: true });
          const ch6k = r9Lib.extractJsStringChunks(deep6kBad, false, null, false, { allowJsx: true });
          const ch6kOk = r9Lib.extractJsStringChunks(deep6kClean, false, null, false, { allowJsx: true });
          const dt03 = performance.now() - t03;
          assert.ok(ch129.some((c) => c.text === "bg-[#ff00aa]"), "C10-03: depth-129 nested template must extract inner class");
          assert.ok(ch6k.some((c) => c.text === "bg-[#ff00aa]"), "C10-03: depth-6000 nested template must extract inner class");
          assert.ok(ch6kOk.some((c) => c.text === "p-1") && !ch6kOk.some((c) => c.text.includes("#ff00aa")), "C10-03 control: depth-6000 clean template extracts p-1");
          assert.ok(dt03 <= 5000, `C10-03: in-process 129+6000 nested templates took ${dt03.toFixed(1)}ms (> 5000ms)`);

          const r1003Bad129 = runR9File("c1003-129", "DeepTpl129Bad.tsx", `export const a = cn(${deep129Bad});\n`);
          assert.equal(r1003Bad129.status, 1, `C10-03: depth-129 nested template with bg-[#ff00aa] must flag twArbitrary=1: ${r1003Bad129.stderr}`);
          assert.match(r1003Bad129.stdout, /twArbitrary=1\b/);
          assert.ok(r1003Bad129.dt <= 15000, `C10-03 129 child took ${r1003Bad129.dt.toFixed(1)}ms (> 15000ms)`);

          const r1003Bad6k = runR9File("c1003-6k", "DeepTpl6kBad.tsx", `export const b = cn(${deep6kBad});\n`);
          assert.equal(r1003Bad6k.status, 1, `C10-03: depth-6000 nested template with bg-[#ff00aa] must flag twArbitrary=1: ${r1003Bad6k.stderr}`);
          assert.match(r1003Bad6k.stdout, /twArbitrary=1\b/);
          assert.ok(!/RangeError/i.test(r1003Bad6k.stderr || ""), `C10-03 6k RangeError: ${r1003Bad6k.stderr}`);
          assert.ok(r1003Bad6k.dt <= 15000, `C10-03 6k child took ${r1003Bad6k.dt.toFixed(1)}ms (> 15000ms)`);

          const r1003Ctrl = runR9File("c1003-ctrl", "DeepTpl6kCtrlClean.tsx", `export const ok = cn(${deep6kClean});\n`);
          assert.equal(r1003Ctrl.status, 0, `C10-03 control: depth-6000 clean template must pass: ${r1003Ctrl.stdout} ${r1003Ctrl.stderr}`);
          assert.ok(r1003Ctrl.dt <= 15000, `C10-03 ctrl child took ${r1003Ctrl.dt.toFixed(1)}ms (> 15000ms)`);
        }

        // C10-04: O(N) unclosed <!-- / .vue {{ inside <svg>, and aborting scanOpenSvgEnd on unquoted <
        {
          const svgHtmlCmt16k = "<svg>\n" + "<!-- ".repeat(16000);
          const svgVueMust16k = "<template><svg>\n" + "{{ ".repeat(16000);
          const unclosedSvgDiv = '<svg a\n<div style={{ color: "#ff00aa" }} />\n';

          const t04 = performance.now();
          assert.deepEqual(r9Lib.findSvgBlockRanges(svgHtmlCmt16k, false, ".tsx"), [], "C10-04: unclosed <!-- inside <svg> returns []");
          assert.deepEqual(r9Lib.findSvgBlockRanges(svgVueMust16k, true, ".vue"), [], "C10-04: unclosed {{ inside .vue <svg> returns []");
          assert.deepEqual(r9Lib.findSvgBlockRanges(unclosedSvgDiv, false, ".tsx"), [], "C10-04: unquoted <div breaks <svg a open tag without range");
          const dt04 = performance.now() - t04;
          assert.ok(dt04 <= 5000, `C10-04: in-process 16k <!-- + {{ scans took ${dt04.toFixed(1)}ms (> 5000ms)`);

          const r1004Html = runR9File("c1004-cmt", "SvgHtmlCmt16k.tsx", svgHtmlCmt16k);
          assert.equal(r1004Html.status, 0, `C10-04 16k <!-- failed: ${r1004Html.stderr}`);
          assert.ok(r1004Html.dt <= 15000, `C10-04 16k <!-- child took ${r1004Html.dt.toFixed(1)}ms (> 15000ms)`);

          const r1004VueMust = runR9File("c1004-must", "SvgVueMust16k.vue", svgVueMust16k);
          assert.equal(r1004VueMust.status, 0, `C10-04 16k .vue {{ failed: ${r1004VueMust.stderr}`);
          assert.ok(r1004VueMust.dt <= 15000, `C10-04 16k .vue {{ child took ${r1004VueMust.dt.toFixed(1)}ms (> 15000ms)`);

          const r1004AbortJsx = runR9File("c1004-abort-jsx", "SvgAbortDiv.tsx", 'export const X = () => <div><svg a\n<div style={{ color: "#ff00aa" }} /></div>;\n');
          assert.equal(r1004AbortJsx.status, 1, `C10-04: <svg a before <div style=...> in TSX must flag styleColors=1: ${r1004AbortJsx.stdout}`);
          assert.match(r1004AbortJsx.stdout, /styleColors=1\b.*\bsvgColors=0\b/);

          const r1004AbortAttr = runR9File("c1004-abort-attr", "SvgAbortAttrDiv.tsx", 'export const X = () => <svg a={1}\n<div style={{ color: "#ff00aa" }} />;\n');
          assert.equal(r1004AbortAttr.status, 1, `C10-04: <svg a={1} before <div style=...> must flag styleColors=1: ${r1004AbortAttr.stdout}`);
          assert.match(r1004AbortAttr.stdout, /styleColors=1\b.*\bsvgColors=0\b/);

          const r1004AbortVue = runR9File("c1004-abort-vue", "SvgAbortDiv.vue", '<template><svg a\n<div style="color: #ff00aa" /></template>\n');
          assert.equal(r1004AbortVue.status, 1, `C10-04: <svg a before <div style=...> in Vue must flag styleColors=1: ${r1004AbortVue.stdout}`);
          assert.match(r1004AbortVue.stdout, /styleColors=1\b.*\bsvgColors=0\b/);

          const r1004Ctrl = runR9File("c1004-ctrl", "SvgQuotedLt.tsx", 'export const S = () => <svg data-x="<" a={1 < 2}><path fill="#112233" /></svg>;\n');
          assert.equal(r1004Ctrl.status, 0, "C10-04 control: quoted '<' and expr '<' inside valid <svg> must stay SVG");
          assert.match(r1004Ctrl.stdout, /styleColors=0 \(max 0\).*svgColors=1/);
        }

        // C10-05: stripComments O(N) on 'tis / '90s apostrophes & keyof keyword before quote
        {
          const tis16k = "'tis ".repeat(16000) + "\n";
          const ninetiesLine16k = "<div>{'90s " + "foo ".repeat(16000) + "}</div>\n";
          const ninetiesMulti = "<div>{'90s bar}</div>\n".repeat(4000);

          const t05 = performance.now();
          assert.equal(r9Lib.stripComments(tis16k, false, true, true, true), tis16k, "C10-05: 16k 'tis preserved");
          assert.equal(r9Lib.stripComments(ninetiesLine16k, false, true, true, true), ninetiesLine16k, "C10-05: 16k {'90s ...} preserved");
          assert.equal(r9Lib.stripComments(ninetiesMulti, false, true, true, true), ninetiesMulti, "C10-05: multi-line {'90s bar} preserved");
          const dt05 = performance.now() - t05;
          assert.ok(dt05 <= 5000, `C10-05: in-process 16k apostrophes took ${dt05.toFixed(1)}ms (> 5000ms)`);

          const r1005Tis = runR9File("c1005-tis", "Tis16k.tsx", tis16k);
          assert.equal(r1005Tis.status, 0);
          assert.ok(r1005Tis.dt <= 15000, `C10-05 'tis child took ${r1005Tis.dt.toFixed(1)}ms (> 15000ms)`);

          const r1005Nineties = runR9File("c1005-90s", "Nineties16k.tsx", ninetiesLine16k);
          assert.equal(r1005Nineties.status, 0);
          assert.ok(r1005Nineties.dt <= 15000, `C10-05 '90s child took ${r1005Nineties.dt.toFixed(1)}ms (> 15000ms)`);

          const r1005KeyofBad = runR9File("c1005-keyof-bad", "KeyofBad.tsx", 'type T = keyof\'a\'; const bad = <div style={{ color: "#ff00aa" }} />; const z = \'1\';\n');
          assert.equal(r1005KeyofBad.status, 1, `C10-05: keyof'a' must close string before JSX div: ${r1005KeyofBad.stdout}`);
          assert.match(r1005KeyofBad.stdout, /styleColors=1\b/);

          const r1005KeyofCtrl = runR9File("c1005-keyof-ctrl", "KeyofOk.tsx", 'type T = keyof\'a\'; const ok = <div style={{ color: "var(--c)" }} />; const z = \'1\';\n');
          assert.equal(r1005KeyofCtrl.status, 0, `C10-05 control: keyof'a' with tokenized color must pass: ${r1005KeyofCtrl.stdout}`);
        }

        // C10-06: O(N) getJsNonCodeSpans on unclosed ` ${ x 16k & skipping JSX prose backticks
        {
          const unclosedTpl16k = "interface Fn { <Link>(a): string; }\n" + `${bt} \${ `.repeat(16000);
          const t06 = performance.now();
          const spans06 = r9Lib.getJsNonCodeSpans(unclosedTpl16k);
          const dt06 = performance.now() - t06;
          assert.ok(spans06 && dt06 <= 5000, `C10-06: in-process 16k unclosed \` \${ took ${dt06.toFixed(1)}ms (> 5000ms)`);

          const r1006Tpl16k = runR9File("c1006-tpl16k", "UnclosedTpl16k.tsx", unclosedTpl16k);
          assert.equal(r1006Tpl16k.status, 0, `C10-06 16k unclosed template failed: ${r1006Tpl16k.stderr}`);
          assert.ok(r1006Tpl16k.dt <= 15000, `C10-06 16k child took ${r1006Tpl16k.dt.toFixed(1)}ms (> 15000ms)`);

          const jsxProseClean =
            "<div>Use " + bt + "code</div>;\n" +
            "interface Fn { <Link>(a, b): string; }\n" +
            '/* <div style={{ color: "#ff00aa" }} /> */\n' +
            "const s = " + bt + "</Link>" + bt + ";\n";
          const r1006Clean = runR9File("c1006-prose-clean", "JsxProseBtClean.tsx", jsxProseClean);
          assert.equal(r1006Clean.status, 0, `C10-06: JSX prose backtick must not pair across statements to uncomment violation: ${r1006Clean.stdout}`);

          const jsxProseBadCtrl =
            "<div>Use " + bt + "code</div>;\n" +
            "interface Fn { <Link>(a, b): string; }\n" +
            '<div style={{ color: "#ff00aa" }} />\n' +
            "const s = " + bt + "</Link>" + bt + ";\n";
          const r1006Ctrl = runR9File("c1006-prose-ctrl", "JsxProseBtBadCtrl.tsx", jsxProseBadCtrl);
          assert.equal(r1006Ctrl.status, 1, "C10-06 control: live un-commented JSX violation after JSX prose backtick must flag");
          assert.match(r1006Ctrl.stdout, /styleColors=1\b/);
        }

        // C10-09: extractJsValueBranches emits unsplit tail / truncated flag at MAX_BRANCHES on 17k ternaries
        {
          const tern17kBad = "a ? 'var(--a)' :\n".repeat(17000) + "'#ff00aa'";
          const tern17kClean = "a ? 'var(--a)' :\n".repeat(17000) + "'var(--b)'";

          const t09 = performance.now();
          const brBad = r9Lib.extractJsValueBranches(tern17kBad, true);
          const brClean = r9Lib.extractJsValueBranches(tern17kClean, true);
          const dt09 = performance.now() - t09;
          assert.equal(brBad.truncated, true, "C10-09: 17k ternaries must mark truncated=true");
          assert.ok(brBad.branches.some((b) => String((b && (b.text || b.rawText)) || b || "").includes("#ff00aa")), "C10-09: 17k ternaries must keep trailing '#ff00aa' branch");
          assert.equal(brClean.truncated, true, "C10-09 control: 17k clean ternaries marks truncated=true");
          assert.ok(dt09 <= 5000, `C10-09: in-process 17k ternaries took ${dt09.toFixed(1)}ms (> 5000ms)`);

          const r1009TplBad = runR9File("c1009-tpl-bad", "Tern17kBad.tsx", `export const B = styled.div\`color: \${${tern17kBad}}\`;\n`);
          assert.equal(r1009TplBad.status, 1, "C10-09: 17001st '#ff00aa' branch in styled.div template must flag styleColors=1");
          assert.match(r1009TplBad.stdout, /styleColors=1\b/);
          assert.ok(r1009TplBad.dt <= 15000, `C10-09 tpl bad child took ${r1009TplBad.dt.toFixed(1)}ms (> 15000ms)`);

          const r1009CatBad = runR9File("c1009-cat-bad", "Tern17kCatBad.tsx", `export const C = styled.div("color: " + (${tern17kBad}));\n`);
          assert.equal(r1009CatBad.status, 1, "C10-09: 17001st '#ff00aa' branch in concatenated style expr must flag styleColors=1");
          assert.match(r1009CatBad.stdout, /styleColors=1\b/);
          assert.ok(r1009CatBad.dt <= 15000, `C10-09 concat bad child took ${r1009CatBad.dt.toFixed(1)}ms (> 15000ms)`);

          const r1009Ctrl = runR9File("c1009-ctrl", "Tern17kClean.tsx", `export const Ok = styled.div\`color: \${${tern17kClean}}\`;\n`);
          assert.equal(r1009Ctrl.status, 0, `C10-09 control: 17k tokenized ternaries must pass: ${r1009Ctrl.stdout}`);
          assert.ok(r1009Ctrl.dt <= 15000, `C10-09 ctrl child took ${r1009Ctrl.dt.toFixed(1)}ms (> 15000ms)`);
        }

        // C10-10: scanCvaClassExpr mapLineDelta maps seg0 on line 2 (0 newlines before multiline JSX) to line 2 (not seg1.baseLine=4)
        {
          const cvaLine2ZeroNlWaived =
            "export const btn = cva(\n" +
            '  ["bg-[#ff00aa]", /* dsaf-ignore dsaf/tailwind-arbitrary -- waived line 2 */ <div>\n' +
            "    multiline\n" +
            '  </div>, "p-1"]\n' +
            ");\n";
          const twRes10a = r9Lib.extractTailwindClassAnalysis(cvaLine2ZeroNlWaived, [], false, ".tsx", []);
          const badChunkA = twRes10a.twChunks.find((c) => c.text.includes("bg-[#ff00aa]"));
          assert.ok(badChunkA && badChunkA.baseLine === 2, `C10-10: zero-nl seg0 before multiline JSX must map to baseLine=2 (got ${badChunkA && badChunkA.baseLine})`);

          const r1010ZeroNlWaived = runR9File("c1010-zeronl-waived", "CvaZeroNlLine2Waived.tsx", cvaLine2ZeroNlWaived);
          assert.equal(r1010ZeroNlWaived.status, 0, `C10-10: line-2 dsaf-ignore must waive zero-nl line-2 seg0 before multiline JSX (seg1=4): ${r1010ZeroNlWaived.stdout}`);

          const cvaLine2Waived =
            "export const btn = cva([\n" +
            '  "bg-[#ff00aa]", // dsaf-ignore dsaf/tailwind-arbitrary -- waived line 2\n' +
            "  <div>\n" +
            "    multiline\n" +
            "  </div>,\n" +
            '  "p-1",\n' +
            "]);\n";
          const twRes10 = r9Lib.extractTailwindClassAnalysis(cvaLine2Waived, [], false, ".tsx", []);
          const badChunk = twRes10.twChunks.find((c) => c.text.includes("bg-[#ff00aa]"));
          assert.ok(badChunk && badChunk.baseLine === 2, `C10-10: seg0 before multiline JSX must map to baseLine=2 (got ${badChunk && badChunk.baseLine})`);

          const r1010Waived = runR9File("c1010-waived", "CvaLine2Waived.tsx", cvaLine2Waived);
          assert.equal(r1010Waived.status, 0, `C10-10: line-2 dsaf-ignore must waive line-2 seg0: ${r1010Waived.stdout}`);

          const cvaWrongLine4Waiver =
            "export const btn = cva(\n" +
            '  ["bg-[#ff00aa]", <div>\n' +
            "    multiline\n" +
            '  </div>, "p-1"] // dsaf-ignore dsaf/tailwind-arbitrary -- wrong line 4\n' +
            ");\n";
          const r1010CtrlWrong = runR9File("c1010-ctrl-wrong", "CvaWrongLine4Waiver.tsx", cvaWrongLine4Waiver);
          assert.equal(r1010CtrlWrong.status, 1, "C10-10 control: line-4 dsaf-ignore must NOT waive line-2 bg-[#ff00aa]");
          assert.match(r1010CtrlWrong.stdout, /twArbitrary=1\b/);

          const cvaSplitLine2And4 =
            "export const btn = cva({\n" +
            '  base: ["bg-[#ff00aa]", /* dsaf-ignore dsaf/tailwind-arbitrary -- waived line 2 */ <div>\n' +
            "    multiline\n" +
            '  </div>, "text-[#112233]"],\n' +
            "});\n";
          const twRes10Split = r9Lib.extractTailwindClassAnalysis(cvaSplitLine2And4, [], false, ".tsx", []);
          const c2 = twRes10Split.twChunks.find((c) => c.text.includes("bg-[#ff00aa]"));
          const c4 = twRes10Split.twChunks.find((c) => c.text.includes("text-[#112233]"));
          assert.ok(c2 && c2.baseLine === 2 && c4 && c4.baseLine === 4, `C10-10 split segments must map to lines 2 and 4 (got ${c2 && c2.baseLine}, ${c4 && c4.baseLine})`);
          const r1010Split = runR9File("c1010-split", "CvaSplit2And4.tsx", cvaSplitLine2And4);
          assert.equal(r1010Split.status, 1, "C10-10 control: line-2 waiver waives line 2 only while unwaived line-4 class flags twArbitrary=1");
          assert.match(r1010Split.stdout, /twArbitrary=1\b/);
        }
      }

      // Round 11 regressions, clean controls & performance assertions (C11-01..C11-03, C11-07..C11-10)
      {
        // C11-01: findBalancedDelimEnd depth === openStack.length invariant + frame.innerOpenCount parity (never stealing post-'}' delimiters)
        {
          const pad = "x".repeat(260);
          const s1Short = 'cn(<div>{ (1 }</div>, ("bg-[#ff00aa]"))';
          const s1Long = pad + s1Short;
          const s1Open = s1Long.indexOf("(");
          const s1InnerPost = s1Long.indexOf("(", s1Long.indexOf("</div>"));
          const s2Long = pad + 'cn(<div>{ ((1 }</div>, cva("p-1"), { defaultVariants: { a: "bg-[#ff00aa]" } })';
          const s2WrapLong = pad + 'cn((<div>{ ((1 }</div>), cva("p-1"), { defaultVariants: { a: "bg-[#ff00aa]" } })';
          const sStrayClose = pad + 'cn(<div>{ ) }</div>, ("bg-[#ff00aa]"))';

          const t1101 = performance.now();
          assert.equal(r9Lib.findBalancedDelimEnd(s1Short, s1Short.indexOf("("), "(", ")", true), s1Short.length - 1, "C11-01: uncached short (<256, openStack===null) closes outer cn()");
          assert.equal(r9Lib.findBalancedDelimEnd(s1Long, s1Open, "(", ")", true), s1Long.length - 1, "C11-01: call 1 outer cn() closes cleanly after discarded JSX '('");
          assert.equal(r9Lib.findBalancedDelimEnd(s1Long, s1Open, "(", ")", true), s1Long.length - 1, "C11-01: call 2 cached outer cn() matches call 1");
          assert.equal(r9Lib.findBalancedDelimEnd(s1Long + " ", s1Open, "(", ")", true), s1Long.length - 1, "C11-01: uncached outer cn() matches cached");
          assert.equal(r9Lib.findBalancedDelimEnd(s1Long, s1InnerPost, "(", ")", true), s1Long.length - 2, "C11-01: post-'}' inner '(' closes at its own ')' (never stolen)");
          assert.equal(r9Lib.findBalancedDelimEnd(s2Long, s2Long.indexOf("("), "(", ")", true), s2Long.length - 1, "C11-01: double unclosed '(' inside JSX '{}' does not break outer cn()");
          assert.equal(r9Lib.findBalancedDelimEnd(s2WrapLong, s2WrapLong.indexOf("("), "(", ")", true), s2WrapLong.length - 1, "C11-01: wrapped JSX double unclosed '(' closes outer cn()");
          assert.equal(r9Lib.findBalancedDelimEnd(sStrayClose, sStrayClose.indexOf("("), "(", ")", true), sStrayClose.length - 1, "C11-01: stray ')' inside JSX '{}' does not close outer cn()");
          const dt1101 = performance.now() - t1101;
          assert.ok(dt1101 <= 5000, `C11-01: in-process checks took ${dt1101.toFixed(1)}ms (> 5000ms)`);

          const r1101a = runR9File("c1101-a", "C1101a.tsx", 'export const A = cn(<div>{ (1 }</div>, ("bg-[#ff00aa]"));\n');
          assert.equal(r1101a.status, 1, `C11-01 repro 1 must exit 1: ${r1101a.stdout} ${r1101a.stderr}`);
          assert.match(r1101a.stdout, /twArbitrary=1\b/);
          assert.ok(r1101a.dt <= 15000, `C11-01 repro 1 took ${r1101a.dt.toFixed(1)}ms (> 15000ms)`);

          const r1101b = runR9File("c1101-b", "C1101b.tsx", 'export const B = cn(<div>{ ((1 }</div>, cva("p-1"), { defaultVariants: { a: "bg-[#ff00aa]" } });\n');
          assert.equal(r1101b.status, 1, `C11-01 repro 2 must exit 1: ${r1101b.stdout} ${r1101b.stderr}`);
          assert.match(r1101b.stdout, /twArbitrary=1\b/);
          assert.ok(r1101b.dt <= 15000, `C11-01 repro 2 took ${r1101b.dt.toFixed(1)}ms (> 15000ms)`);

          const r1101bWrap = runR9File("c1101-bwrap", "C1101bWrap.tsx", 'export const BW = cn((<div>{ ((1 }</div>), cva("p-1"), { defaultVariants: { a: "bg-[#ff00aa]" } });\n');
          assert.equal(r1101bWrap.status, 1, `C11-01 repro 2 wrapped must exit 1: ${r1101bWrap.stdout} ${r1101bWrap.stderr}`);
          assert.match(r1101bWrap.stdout, /twArbitrary=1\b/);
          assert.ok(r1101bWrap.dt <= 15000, `C11-01 repro 2 wrapped took ${r1101bWrap.dt.toFixed(1)}ms (> 15000ms)`);

          const r1101CtrlClean = runR9File("c1101-ctrl-clean", "C1101CtrlClean.tsx", 'export const Ok = cn(<div>{ (1 }</div>, ("p-1"));\n');
          assert.equal(r1101CtrlClean.status, 0, `C11-01 control clean must exit 0: ${r1101CtrlClean.stdout}`);

          const r1101CtrlCva = runR9File("c1101-ctrl-cva", "C1101CtrlCva.tsx", 'export const Ok2 = cn(<div>{ ((1 }</div>), cva("p-1", { defaultVariants: { a: "bg-[#ff00aa]" } });\n');
          assert.equal(r1101CtrlCva.status, 0, `C11-01 control post-close cva defaultVariants must exit 0: ${r1101CtrlCva.stdout}`);
        }

        // C11-02: O(N) skipVueMustache noCloseMustacheBefore caching up to quote enclosing }}
        {
          const svgVue16k = "<svg>" + '{{ "a" '.repeat(16000) + '"}}</svg>';
          const svgVue16kClosedQ = "<svg>" + '{{ "}}" '.repeat(16000) + "</svg>";
          const svgVueInnerMustache = '<svg>{{ "a{{b" "}}</svg>';

          const t1102 = performance.now();
          assert.deepEqual(r9Lib.findSvgBlockRanges(svgVue16k, true, ".vue"), [{ start: 0, end: svgVue16k.length }], "C11-02: 16k vue mustache before quoted }} finds SVG range");
          assert.deepEqual(r9Lib.findSvgBlockRanges(svgVue16kClosedQ, true, ".vue"), [{ start: 0, end: svgVue16kClosedQ.length }], "C11-02: 16k vue quoted }} finds SVG range");
          assert.deepEqual(r9Lib.findSvgBlockRanges(svgVueInnerMustache, true, ".vue"), [{ start: 0, end: svgVueInnerMustache.length }], "C11-02 control: quoted {{ inside vue mustache finds SVG range");
          const dt1102 = performance.now() - t1102;
          assert.ok(dt1102 <= 5000, `C11-02: in-process 16k vue mustache scans took ${dt1102.toFixed(1)}ms (> 5000ms)`);

          const r1102Clean = runR9File("c1102-clean", "VueMust16kClean.vue", `<template>\n\n\n\n${svgVue16k}\n<div style="color: var(--c)" /></template>\n`);
          assert.equal(r1102Clean.status, 0, `C11-02 control clean must exit 0: ${r1102Clean.stdout} ${r1102Clean.stderr}`);
          assert.ok(r1102Clean.dt <= 15000, `C11-02 clean child took ${r1102Clean.dt.toFixed(1)}ms (> 15000ms)`);

          const r1102CtrlBad = runR9File("c1102-ctrl-bad", "VueMust16kBad.vue", `<template>\n\n\n\n${svgVue16k}\n<div style="color: #ff00aa" /></template>\n`);
          assert.equal(r1102CtrlBad.status, 1, `C11-02 control violation after </svg> must flag styleColors=1: ${r1102CtrlBad.stdout}`);
          assert.match(r1102CtrlBad.stdout, /styleColors=1\b/);
          assert.ok(r1102CtrlBad.dt <= 15000, `C11-02 bad child took ${r1102CtrlBad.dt.toFixed(1)}ms (> 15000ms)`);
        }

        // C11-03: stripComments O(N) single-quote candidate caching independent of sawTailOrCand
        {
          const sq8k = "foo('90s ".repeat(8000) + " <div x='1'>";
          const sq8kOneQ = "foo('90s ".repeat(8000) + " <div x='";

          const t1103 = performance.now();
          const out03a = r9Lib.stripComments(sq8k, false, true, true, true);
          const out03b = r9Lib.stripComments(sq8kOneQ, false, true, true, true);
          const dt1103 = performance.now() - t1103;
          assert.equal(out03a, sq8k, "C11-03: 8k foo('90s + <div x='1'> preserved in O(N)");
          assert.equal(out03b, sq8kOneQ, "C11-03: 8k foo('90s + <div x=' preserved in O(N)");
          assert.ok(dt1103 <= 5000, `C11-03: in-process 8k single-quote scans took ${dt1103.toFixed(1)}ms (> 5000ms)`);

          const r1103Clean = runR9File("c1103-clean", "Sq8kClean.tsx", `${sq8k}\n`);
          assert.equal(r1103Clean.status, 0, `C11-03 clean must pass: ${r1103Clean.stderr}`);
          assert.ok(r1103Clean.dt <= 15000, `C11-03 clean child took ${r1103Clean.dt.toFixed(1)}ms (> 15000ms)`);

          const r1103OneQ = runR9File("c1103-oneq", "Sq8kOneQ.tsx", `${sq8kOneQ}\n`);
          assert.equal(r1103OneQ.status, 0, `C11-03 one-quote must pass: ${r1103OneQ.stderr}`);
          assert.ok(r1103OneQ.dt <= 15000, `C11-03 one-quote child took ${r1103OneQ.dt.toFixed(1)}ms (> 15000ms)`);

          const r1103CtrlBad = runR9File("c1103-ctrl-bad", "Sq8kBad.tsx", `${sq8k}\nexport const Bad = () => <div style={{ color: "#ff00aa" }} />;\n`);
          assert.equal(r1103CtrlBad.status, 1, "C11-03 control: live style violation after 8k line still flags");
          assert.match(r1103CtrlBad.stdout, /styleColors=1\b/);
        }

        // C11-07: iterative countStyleColorsUnwaived catches unwaived inner rgb() inside 17x+ waived color-mix()
        {
          const makeNestedMixCss = (depth, tailExpr) =>
            "/* dsaf-ignore dsaf/hardcoded-color -- brand legacy hero palette gradient */\n" +
            ".x { color: " + "color-mix(in oklch, var(--a), ".repeat(depth) + "#ff00aa, " + tailExpr + ")".repeat(depth) + "; }\n";
          const css20Bad = makeNestedMixCss(20, "\nrgb(255, 0, 0)");
          const css3kBad = makeNestedMixCss(3000, "\nrgb(255, 0, 0)");
          const css20Clean = makeNestedMixCss(20, "var(--b)");

          const waived20 = new Map([["dsaf/hardcoded-color", new Set([2])]]);
          const waived3k = new Map([["dsaf/hardcoded-color", new Set([2])]]);
          const t1107 = performance.now();
          assert.equal(r9Lib.countStyleColorsUnwaived([{ text: css20Bad, baseLine: 1 }], waived20, "a.css"), 1, "C11-07: depth-20 waived #ff00aa still catches unwaived inner rgb()");
          assert.equal(r9Lib.countStyleColorsUnwaived([{ text: css3kBad, baseLine: 1 }], waived3k, "a.css"), 1, "C11-07: depth-3000 waived #ff00aa still catches unwaived inner rgb()");
          assert.equal(r9Lib.countStyleColorsUnwaived([{ text: css20Clean, baseLine: 1 }], waived20, "a.css"), 0, "C11-07 control: depth-20 waived #ff00aa + var(--b) returns 0");
          const dt1107 = performance.now() - t1107;
          assert.ok(dt1107 <= 5000, `C11-07: in-process nested color-mix checks took ${dt1107.toFixed(1)}ms (> 5000ms)`);

          const r1107Css20 = runR9File("c1107-20", "Mix20WaivedOuter.css", css20Bad);
          assert.equal(r1107Css20.status, 1, `C11-07: depth-20 CSS must exit 1 for unwaived inner rgb(): ${r1107Css20.stdout}`);
          assert.match(r1107Css20.stdout, /styleColors=1\b/);
          assert.ok(r1107Css20.dt <= 15000, `C11-07 20x took ${r1107Css20.dt.toFixed(1)}ms (> 15000ms)`);

          const r1107Css3k = runR9File("c1107-3k", "Mix3kWaivedOuter.css", css3kBad);
          assert.equal(r1107Css3k.status, 1, `C11-07: depth-3000 CSS must exit 1 for unwaived inner rgb(): ${r1107Css3k.stdout}`);
          assert.match(r1107Css3k.stdout, /styleColors=1\b/);
          assert.ok(r1107Css3k.dt <= 15000, `C11-07 3k took ${r1107Css3k.dt.toFixed(1)}ms (> 15000ms)`);

          const r1107Ctrl = runR9File("c1107-ctrl", "Mix20Clean.css", css20Clean);
          assert.equal(r1107Ctrl.status, 0, `C11-07 control: waived #ff00aa + var(--b) passes: ${r1107Ctrl.stdout}`);
        }

        // C11-08: getJsNonCodeSpans resets noJsxOpenTagFrom per work item
        {
          const s08Bad = '<Outer a={<div x} b={<div>/*\n<span style={{ color: "#ff00aa" }} />\n*/</div>} />';
          const sp08 = r9Lib.getJsNonCodeSpans(s08Bad);
          assert.deepEqual(sp08.cmtMerged, [], "C11-08: unclosed <div inside attr a must not leak noJsxOpenTagFrom to treat JSX prose /*...*/ in attr b as comment");

          const s08Attr = '<Outer a={<div x} b={<span title="line1\nline2" />} />';
          const sp08Attr = r9Lib.getJsNonCodeSpans(s08Attr);
          assert.equal(sp08Attr.strMerged.length, 1, "C11-08: attr b multiline JSX string must still be recorded in strMerged");

          const s08Ctrl = '<Outer a={<div x} b={/* real comment */ <span />} />';
          const sp08Ctrl = r9Lib.getJsNonCodeSpans(s08Ctrl);
          assert.equal(sp08Ctrl.cmtMerged.length, 1, "C11-08 control: real JS comment inside attr b is recorded in cmtMerged");
        }

        // C11-09: scanCvaClassExpr maps segClean offsets back to segRaw coordinates when comments shift offsets
        {
          const cvaCommentSingle = 'export const b = cva("p-1", { variants: { a: { /* c */ x: "bg-[#ff00aa]", y: "p-2" } } });\n';
          const tw09Single = r9Lib.extractTailwindClassAnalysis(cvaCommentSingle, [], false, ".tsx", []);
          assert.ok(tw09Single.twChunks.some((c) => c.text.includes("bg-[#ff00aa]")), "C11-09: extracts bg-[#ff00aa] after comment");
          assert.ok(!tw09Single.maskTwInRemainder(true).includes("#ff00aa"), "C11-09: maskTwInRemainder masks full bg-[#ff00aa] using raw coordinates");

          const cvaCommentMulti = 'export const b = cva("p-1", { variants: { a: { /* c */ x: "bg-[#ff00aa]", z: <div>ok</div>, y: "p-2" } } });\n';
          const tw09Multi = r9Lib.extractTailwindClassAnalysis(cvaCommentMulti, [], false, ".tsx", []);
          assert.ok(tw09Multi.twChunks.some((c) => c.text.includes("bg-[#ff00aa]")), "C11-09: multi-seg extracts bg-[#ff00aa] after comment");
          const masked09Multi = tw09Multi.maskTwInRemainder(true);
          assert.ok(!masked09Multi.includes("#ff00aa"), "C11-09: multi-seg maskTwInRemainder masks full bg-[#ff00aa] using raw coordinates");
          assert.ok(masked09Multi.includes("<div>ok</div>"), "C11-09: multi-seg maskTwInRemainder preserves JSX sibling span intact");

          const cvaCtrlShift = 'export const b = cva("p-1", { variants: { a: { /* long comment shifting offsets */ x: "p-[13px]" } }, defaultVariants: { a: "bg-[#ff00aa]" } });\n';
          const tw09Ctrl = r9Lib.extractTailwindClassAnalysis(cvaCtrlShift, [], false, ".tsx", []);
          assert.ok(!tw09Ctrl.twChunks.some((c) => c.text.includes("bg-[#ff00aa]")), "C11-09 control: defaultVariants stays excluded");
          const masked09Ctrl = tw09Ctrl.maskTwInRemainder(true);
          assert.ok(!masked09Ctrl.includes("p-[13px]") && masked09Ctrl.includes("bg-[#ff00aa]"), "C11-09 control: masks p-[13px] at raw offset without corrupting defaultVariants");

          const r1109Bad = runR9File("c1109-bad", "CvaCmtBad.tsx", cvaCommentSingle);
          assert.equal(r1109Bad.status, 1, `C11-09: cva with comment and bg-[#ff00aa] flags twArbitrary=1: ${r1109Bad.stdout}`);
          assert.match(r1109Bad.stdout, /twArbitrary=1\b.*\bswatchColors=0\b/);

          const r1109CtrlClean = runR9File(
            "c1109-ctrl-clean",
            "CvaCmtCtrlClean.tsx",
            'export const ok = cva("p-1", { variants: { a: { /* c */ x: "p-2" } }, defaultVariants: { a: "bg-[#ff00aa]" } });\n'
          );
          assert.equal(r1109CtrlClean.status, 0, `C11-09 control: cva defaultVariants after comment stays waived: ${r1109CtrlClean.stdout}`);
        }

        // C11-10: stripComments treats relational '>' (not closing JSX tag) as valid isJsValCtx
        {
          const relGtLine = 'const x = a > \'til\'; // don\'t drop "#ff00aa"\n';
          const stripped10 = r9Lib.stripComments(relGtLine, false, true, true, true);
          assert.ok(!stripped10.includes("#ff00aa"), `C11-10: trailing comment after a > 'til' must be stripped (got ${JSON.stringify(stripped10)})`);

          const r1110Clean = runR9File("c1110-clean", "RelGtTilClean.tsx", relGtLine);
          assert.equal(r1110Clean.status, 0, `C11-10: a > 'til'; // ... must pass with swatchColors=0: ${r1110Clean.stdout}`);
          assert.match(r1110Clean.stdout, /swatchColors=0\b/);

          const r1110CtrlJsxProse = runR9File("c1110-ctrl-jsx", "JsxGtTilProse.tsx", 'export const Q = () => <div>{a} > \'til today<span style={{ color: "#ff00aa" }} /></div>;\n');
          assert.equal(r1110CtrlJsxProse.status, 1, "C11-10 control: JSX child prose 'til after > still preserves following <span /> detection");
          assert.match(r1110CtrlJsxProse.stdout, /styleColors=1\b/);

          const r1110CtrlLive = runR9File("c1110-ctrl-live", "RelGtLiveSwatch.tsx", 'const x = a > \'til\'; const c = "#ff00aa";\n');
          assert.equal(r1110CtrlLive.status, 0, "C11-10 control: live swatch after a > 'til' exits 0 (info metric)");
          assert.match(r1110CtrlLive.stdout, /swatchColors=1\b/);

          const r1110CtrlStyle = runR9File("c1110-ctrl-style", "RelGtLiveStyle.tsx", 'const x = a > \'til\'; export const C = () => <div style={{ color: "#ff00aa" }} />;\n');
          assert.equal(r1110CtrlStyle.status, 1, "C11-10 control: live style color after a > 'til' still flags styleColors=1");
          assert.match(r1110CtrlStyle.stdout, /styleColors=1\b/);
        }
      }

      // Round 12 regressions, clean controls & performance assertions (C12-04..C12-07, C12-14..C12-15)
      {
        // C12-04: O(N) skipVueMustache on closed quote with {{ + trailing different-quote "}} and escaped backticks
        {
          const bt = String.fromCharCode(96);
          const vueNl16k = "<svg>" + "{{ '{{a\n".repeat(16000) + '"}}</svg>';
          const vueClosed16k = "<svg>" + "{{ '{{a' ".repeat(16000) + '"}}</svg>';
          const vueEscBt16k = `<svg>{{ ${bt} ` + `\\${bt} {{ `.repeat(16000) + '"}}</svg>';
          const t1204 = performance.now();
          assert.deepEqual(r9Lib.findSvgBlockRanges(vueNl16k, true, ".vue"), [{ start: 0, end: vueNl16k.length }], "C12-04: 16k newline-closed quote with {{ before trailing \"}} finds SVG range");
          assert.deepEqual(r9Lib.findSvgBlockRanges(vueClosed16k, true, ".vue"), [{ start: 0, end: vueClosed16k.length }], "C12-04: 16k closed quote with {{ before trailing \"}} finds SVG range");
          assert.deepEqual(r9Lib.findSvgBlockRanges(vueEscBt16k, true, ".vue"), [{ start: 0, end: vueEscBt16k.length }], "C12-04: 16k escaped backtick {{ before trailing \"}} finds SVG range");
          const dt1204 = performance.now() - t1204;
          assert.ok(dt1204 <= 5000, `C12-04: in-process 16k vue mustache scans took ${dt1204.toFixed(1)}ms (> 5000ms)`);

          const r1204Bad = runR9File("c1204-bad", "VueClosedQuoteMust16kBad.vue", `<template>\n${vueNl16k}\n<div style="color: #ff00aa" /></template>\n`);
          assert.equal(r1204Bad.status, 1, `C12-04: violation after closed-quote mustache SVG must flag styleColors=1: ${r1204Bad.stdout}`);
          assert.match(r1204Bad.stdout, /styleColors=1\b/);
          assert.ok(r1204Bad.dt <= 15000, `C12-04 bad child took ${r1204Bad.dt.toFixed(1)}ms (> 15000ms)`);

          const r1204Clean = runR9File("c1204-clean", "VueClosedQuoteMust16kClean.vue", `<template>\n${vueNl16k}\n<div style="color: var(--c)" /></template>\n`);
          assert.equal(r1204Clean.status, 0, `C12-04 control: tokenized div after 16k mustache SVG passes: ${r1204Clean.stdout}`);
          assert.ok(r1204Clean.dt <= 15000, `C12-04 clean child took ${r1204Clean.dt.toFixed(1)}ms (> 15000ms)`);

          const r1204CtrlClose = runR9File("c1204-ctrl-close", "VueQuotedSvgClose.vue", '<template><svg>{{ "</svg>" }}</svg><div style="color: #ff00aa" /></template>\n');
          assert.equal(r1204CtrlClose.status, 1, "C12-04 control: quoted </svg> inside {{ ... }} must stay inside SVG while following div flags");
          assert.match(r1204CtrlClose.stdout, /styleColors=1\b.*\bsvgColors=0\b/);
        }

        // C12-05: O(N log N) countStyleColorsUnwaived on depth-2500/3000 color-mix / light-dark with var(--a, #hex)
        {
          const makeVarHexMixCss = (depth, tailExpr) =>
            "/* dsaf-ignore dsaf/hardcoded-color -- brand legacy hero palette gradient */\n" +
            ".x { color: " + "color-mix(in oklch, var(--a, #ff00aa), ".repeat(depth) + tailExpr + ")".repeat(depth) + "; }\n\n\n\n";
          const makeVarHexLdCss = (depth, tailExpr) =>
            "/* dsaf-ignore dsaf/hardcoded-color -- brand legacy hero palette gradient */\n" +
            ".x { color: " + "light-dark(var(--a, #ff00aa), ".repeat(depth) + tailExpr + ")".repeat(depth) + "; }\n\n\n\n";

          const mix3kVarHexBad = makeVarHexMixCss(3000, "\nrgb(255, 0, 0)");
          const mix3kVarHexClean = makeVarHexMixCss(3000, "var(--b)");
          const mix2kSameLineWaived = makeVarHexMixCss(2000, "rgb(255, 0, 0)");
          const ld2500VarHexBad = makeVarHexLdCss(2500, "\nrgb(255, 0, 0)");
          const ld16kNoColor = ".x { color: " + "light-dark(a, b) ".repeat(16000) + "; }\n";
          const waivedL2 = new Map([["dsaf/hardcoded-color", new Set([2])]]);

          const t1205 = performance.now();
          assert.equal(r9Lib.countStyleColorsUnwaived([{ text: mix3kVarHexBad, baseLine: 1 }], waivedL2, "a.css"), 1, "C12-05: depth-3000 color-mix with var(--a, #ff00aa) catches unwaived inner rgb()");
          assert.equal(r9Lib.countStyleColorsUnwaived([{ text: ld2500VarHexBad, baseLine: 1 }], waivedL2, "a.css"), 1, "C12-05: depth-2500 light-dark with var(--a, #ff00aa) catches unwaived inner rgb()");
          assert.equal(r9Lib.countStyleColorsUnwaived([{ text: mix3kVarHexClean, baseLine: 1 }], waivedL2, "a.css"), 0, "C12-05 control: depth-3000 color-mix with var(--a, #ff00aa) + var(--b) returns 0");
          assert.equal(r9Lib.countStyleColorsUnwaived([{ text: mix2kSameLineWaived, baseLine: 1 }], waivedL2, "a.css"), 0, "C12-05 parity: same-line waiver waives depth-2000 color-mix + var(--a, #ff00aa) + rgb()");
          assert.equal(r9Lib.countStyleColorsUnwaived([{ text: ld16kNoColor, baseLine: 1 }], new Map(), "a.css"), 0, "C12-05: 16k light-dark(a, b) scans in O(N)");
          const dt1205 = performance.now() - t1205;
          assert.ok(dt1205 <= 5000, `C12-05: in-process nested var(--a, #hex) checks took ${dt1205.toFixed(1)}ms (> 5000ms)`);

          const r1205Bad = runR9File("c1205-bad", "Mix3kVarHexBad.css", mix3kVarHexBad);
          assert.equal(r1205Bad.status, 1, `C12-05: depth-3000 color-mix var(--a, #ff00aa) + rgb() must flag styleColors=1: ${r1205Bad.stdout}`);
          assert.match(r1205Bad.stdout, /styleColors=1\b/);
          assert.ok(r1205Bad.dt <= 15000, `C12-05 bad child took ${r1205Bad.dt.toFixed(1)}ms (> 15000ms)`);

          const r1205LdBad = runR9File("c1205-ld-bad", "Ld2500VarHexBad.css", ld2500VarHexBad);
          assert.equal(r1205LdBad.status, 1, `C12-05: depth-2500 light-dark var(--a, #ff00aa) + rgb() must flag styleColors=1: ${r1205LdBad.stdout}`);
          assert.match(r1205LdBad.stdout, /styleColors=1\b/);
          assert.ok(r1205LdBad.dt <= 15000, `C12-05 ld bad child took ${r1205LdBad.dt.toFixed(1)}ms (> 15000ms)`);

          const r1205SameLine = runR9File("c1205-sameline", "Mix2kSameLineWaived.css", mix2kSameLineWaived);
          assert.equal(r1205SameLine.status, 0, `C12-05 parity control: same-line waiver exits 0: ${r1205SameLine.stdout}`);
          assert.ok(r1205SameLine.dt <= 15000, `C12-05 same-line child took ${r1205SameLine.dt.toFixed(1)}ms (> 15000ms)`);

          const r1205Clean = runR9File("c1205-clean", "Mix3kVarHexClean.css", mix3kVarHexClean);
          assert.equal(r1205Clean.status, 0, `C12-05 control: depth-3000 var(--a, #ff00aa) + var(--b) exits 0: ${r1205Clean.stdout}`);
          assert.ok(r1205Clean.dt <= 15000, `C12-05 clean child took ${r1205Clean.dt.toFixed(1)}ms (> 15000ms)`);
        }

        // C12-06: O(N) unclosed <style> / <script> across findSvgBlockRanges, stripCommentsInSvgStyleTags, computeMarkupRegions, extractStyleRegions
        {
          const svgStyle16k = "<svg>" + "<style>".repeat(16000);
          const svgScript16k = "<svg>" + "<script>".repeat(16000);
          const svgStyleClosed16k = "<svg>" + "<style>".repeat(16000) + "</svg>";
          const svgStyleMulti8k = "<svg><style>a</svg>".repeat(8000);
          const svgStyleBrace = '<svg><style>{ "<svg>" }</svg>';
          const svgScriptBrace = '<svg><script>{ "<svg>" }</svg>';

          const t1206 = performance.now();
          assert.deepEqual(r9Lib.findSvgBlockRanges(svgStyle16k, false, ".tsx"), [], "C12-06: 16k unclosed <style> inside <svg> completes cleanly");
          assert.deepEqual(r9Lib.findSvgBlockRanges(svgScript16k, false, ".tsx"), [], "C12-06: 16k unclosed <script> inside <svg> completes cleanly");
          assert.deepEqual(r9Lib.findSvgBlockRanges(svgStyleClosed16k, false, ".tsx"), [{ start: 0, end: svgStyleClosed16k.length }], "C12-06: 16k unclosed <style> inside closed <svg> finds range");
          assert.equal(r9Lib.findSvgBlockRanges(svgStyleMulti8k, false, ".tsx").length, 8000, "C12-06: 8k <svg><style>a</svg> blocks all close cleanly");
          assert.deepEqual(r9Lib.findSvgBlockRanges(svgStyleBrace, false, ".tsx"), [{ start: 0, end: svgStyleBrace.length }], "C12-06 control: JSX { \"<svg>\" } after unclosed <style> is preserved");
          assert.deepEqual(r9Lib.findSvgBlockRanges(svgScriptBrace, false, ".tsx"), [{ start: 0, end: svgScriptBrace.length }], "C12-06 control: JSX { \"<svg>\" } after unclosed <script> is preserved");
          assert.ok(r9Lib.computeMarkupRegions("<style>".repeat(16000), true, ".html"), "C12-06: computeMarkupRegions handles 16k unclosed <style> in HTML");
          const dt1206 = performance.now() - t1206;
          assert.ok(dt1206 <= 5000, `C12-06: in-process unclosed style/script scans took ${dt1206.toFixed(1)}ms (> 5000ms)`);

          const r1206Tsx = runR9File("c1206-tsx", "UnclosedStyle16k.tsx", "<style>\n".repeat(16000) + 'export const C = () => <div style={{ color: "#ff00aa" }} />;\n');
          assert.equal(r1206Tsx.status, 1, `C12-06: unclosed <style> x 16k in TSX must still flag following JSX style: ${r1206Tsx.stdout}`);
          assert.match(r1206Tsx.stdout, /styleColors=1\b/);
          assert.ok(r1206Tsx.dt <= 15000, `C12-06 tsx child took ${r1206Tsx.dt.toFixed(1)}ms (> 15000ms)`);

          const r1206HtmlSvg = runR9File("c1206-html-svg", "UnclosedStyleInSvg16k.html", "<svg>\n" + "<style>\n".repeat(16000) + "</svg>\n");
          assert.equal(r1206HtmlSvg.status, 0, `C12-06: 16k unclosed <style> in HTML <svg> exits 0: ${r1206HtmlSvg.stderr}`);
          assert.ok(r1206HtmlSvg.dt <= 15000, `C12-06 html svg child took ${r1206HtmlSvg.dt.toFixed(1)}ms (> 15000ms)`);

          const r1206Vue = runR9File("c1206-vue", "UnclosedStyle16k.vue", "<template>\n" + "<style>\n".repeat(16000) + "</template>\n");
          assert.equal(r1206Vue.status, 0, `C12-06 control: 16k unclosed <style> in Vue exits 0: ${r1206Vue.stderr}`);
          assert.ok(r1206Vue.dt <= 15000, `C12-06 vue child took ${r1206Vue.dt.toFixed(1)}ms (> 15000ms)`);
        }

        // C12-07: '}' abort and maxEnd bounding in scanNonRecursiveJsxOpenTag & parseJsxOpenTagAt
        {
          const sParenBrace = "foo(<div>{ <span }</div>)";
          const sAttrUnclosed = 'export const C = () => <Outer a={<div x} b={<span style={{ color: "#ff00aa" }} />} />;\n';
          const sManyUnclosed = "const x = \n" + "{ <div }\n".repeat(16000) + ">;\n";

          const t1207 = performance.now();
          assert.equal(r9Lib.findBalancedDelimEnd(sParenBrace, sParenBrace.indexOf("("), "(", ")", true), sParenBrace.length - 1, "C12-07: '{ <span }' inside JSX aborts open tag at '}' and closes outer '('");
          assert.equal(r9Lib.scanNonRecursiveJsxOpenTag(sParenBrace, sParenBrace.indexOf("<span"), sParenBrace.length, false, false), null, "C12-07: scanNonRecursiveJsxOpenTag aborts on '}'");
          assert.equal(r9Lib.parseJsxOpenTagAt(sParenBrace, sParenBrace.indexOf("<span"), 0, sParenBrace.length), null, "C12-07: parseJsxOpenTagAt aborts on '}'");
          assert.equal(r9Lib.parseJsxOpenTagAt(sAttrUnclosed, sAttrUnclosed.indexOf("<div"), 0, sAttrUnclosed.indexOf("}")), null, "C12-07: parseJsxOpenTagAt respects maxEnd bound before '}'");
          const reg1207 = r9Lib.computeMarkupRegions(sAttrUnclosed, false, ".tsx");
          assert.ok(reg1207.openTags.some((t) => t.tag === "span"), "C12-07: computeMarkupRegions with maxEnd discovers sibling b={<span ... />}");
          assert.ok(r9Lib.getJsNonCodeSpans(sManyUnclosed), "C12-07: 16k '{ <div }' completes in O(N)");
          const dt1207 = performance.now() - t1207;
          assert.ok(dt1207 <= 5000, `C12-07: in-process checks took ${dt1207.toFixed(1)}ms (> 5000ms)`);

          const r1207Bad = runR9File("c1207-bad", "AttrUnclosedBraceBad.tsx", sAttrUnclosed);
          assert.equal(r1207Bad.status, 1, `C12-07: unclosed <div x inside a={...} must not swallow b={<span style=...>}: ${r1207Bad.stdout}`);
          assert.match(r1207Bad.stdout, /styleColors=1\b/);

          const r1207SiblingBad = runR9File("c1207-sib-bad", "ChildBraceAbortBad.tsx", 'export const D = () => <div>{ <span }<span style={{ color: "#ff00aa" }} /></div>;\n');
          assert.equal(r1207SiblingBad.status, 1, `C12-07: <span } inside child expr must not swallow sibling <span style=...>: ${r1207SiblingBad.stdout}`);
          assert.match(r1207SiblingBad.stdout, /styleColors=1\b/);

          const r1207Scale = runR9File("c1207-scale", "ManyBraceTag16k.tsx", sManyUnclosed);
          assert.equal(r1207Scale.status, 0, `C12-07 scaling: 16k '{ <div }' exits 0: ${r1207Scale.stderr}`);
          assert.ok(r1207Scale.dt <= 15000, `C12-07 scale child took ${r1207Scale.dt.toFixed(1)}ms (> 15000ms)`);

          const r1207CtrlClean = runR9File("c1207-ctrl-clean", "AttrUnclosedBraceOk.tsx", 'export const Ok = () => <Outer a={<div x} b={<span style={{ color: "var(--c)" }} />} />;\n');
          assert.equal(r1207CtrlClean.status, 0, `C12-07 control: tokenized sibling after <div x} passes: ${r1207CtrlClean.stdout}`);
        }

        // C12-14: stripComments skips trailing whitespace before slicing recentOut/prevCtx for >=24 ws chars
        {
          const ws28 = "\n" + " ".repeat(28);
          const gtWsLine = `const x = a >${ws28}'til'; // don't drop "#ff00aa"\n`;
          const eqWsLine = `const x = a =${ws28}'til'; // don't drop "#ff00aa"\n`;
          const retWsLine = `function f() { return${ws28}'til'; } // don't drop "#ff00aa"\n`;

          for (const [label, line] of [["gt", gtWsLine], ["eq", eqWsLine], ["ret", retWsLine]]) {
            const stripped = r9Lib.stripComments(line, false, true, true, true);
            assert.ok(!stripped.includes("#ff00aa"), `C12-14 (${label}): trailing comment across >=24 ws must be stripped (got ${JSON.stringify(stripped)})`);
          }

          const r1214Gt = runR9File("c1214-gt", "GtWs28TilClean.tsx", gtWsLine);
          assert.equal(r1214Gt.status, 0, `C12-14 gt: a > + 28 ws + 'til' must pass with swatchColors=0: ${r1214Gt.stdout}`);
          assert.match(r1214Gt.stdout, /swatchColors=0\b/);

          const r1214Eq = runR9File("c1214-eq", "EqWs28TilClean.tsx", eqWsLine);
          assert.equal(r1214Eq.status, 0, `C12-14 eq: a = + 28 ws + 'til' must pass with swatchColors=0: ${r1214Eq.stdout}`);
          assert.match(r1214Eq.stdout, /swatchColors=0\b/);

          const r1214Ret = runR9File("c1214-ret", "RetWs28TilClean.tsx", retWsLine);
          assert.equal(r1214Ret.status, 0, `C12-14 ret: return + 28 ws + 'til' must pass with swatchColors=0: ${r1214Ret.stdout}`);
          assert.match(r1214Ret.stdout, /swatchColors=0\b/);

          const r1214CtrlJsx = runR9File("c1214-ctrl-jsx", "JsxGtWs28Prose.tsx", `export const Q = () => <div>{a} >${ws28}'til today<span style={{ color: "#ff00aa" }} /></div>;\n`);
          assert.equal(r1214CtrlJsx.status, 1, "C12-14 control: JSX prose 'til after > + 28 ws still preserves following <span /> detection");
          assert.match(r1214CtrlJsx.stdout, /styleColors=1\b/);

          const r1214CtrlUnclosed = runR9File("c1214-ctrl-unclosed", "GtWs28Nineties.tsx", `const x = a >${ws28}'90s\nexport const C = () => <div style={{ color: "#ff00aa" }} />;\n`);
          assert.equal(r1214CtrlUnclosed.status, 1, "C12-14 control: unclosed '90s apostrophe after > + 28 ws must not swallow next line");
          assert.match(r1214CtrlUnclosed.stdout, /styleColors=1\b/);
        }

        // C12-15: linear collectWaivedReflexLines astroTail masking for <script>/<style>
        {
          const astroScript16k =
            "---\nconst x = 1;\n---\n" +
            "<script>".repeat(16000) +
            '\n{\n  /* dsaf-ignore dsaf/hardcoded-color -- astro waived */\n  <span style="color: #ff00aa" />\n}\n';
          const astroStyle16k =
            "---\nconst x = 1;\n---\n" +
            "<style>".repeat(16000) +
            '\n{\n  /* dsaf-ignore dsaf/hardcoded-color -- astro waived */\n  <span style="color: #ff00aa" />\n}\n';
          const cmtPos1 = astroScript16k.indexOf("/* dsaf-ignore");
          const cmtEnd1 = astroScript16k.indexOf("*/", cmtPos1) + 2;
          const cmtPos2 = astroStyle16k.indexOf("/* dsaf-ignore");
          const cmtEnd2 = astroStyle16k.indexOf("*/", cmtPos2) + 2;

          const t1215 = performance.now();
          const w15a = r9Lib.collectWaivedReflexLines(
            astroScript16k,
            [{ kind: "block", start: cmtPos1, end: cmtEnd1, text: astroScript16k.slice(cmtPos1, cmtEnd1) }],
            true,
            true
          );
          const w15b = r9Lib.collectWaivedReflexLines(
            astroStyle16k,
            [{ kind: "block", start: cmtPos2, end: cmtEnd2, text: astroStyle16k.slice(cmtPos2, cmtEnd2) }],
            true,
            true
          );
          const dt1215 = performance.now() - t1215;
          assert.ok(w15a.get("dsaf/hardcoded-color")?.has(7), "C12-15: 16k <script> in Astro still waives JSX child target line");
          assert.ok(w15b.get("dsaf/hardcoded-color")?.has(7), "C12-15: 16k <style> in Astro still waives JSX child target line");
          assert.ok(dt1215 <= 5000, `C12-15: in-process 16k astro script/style masking took ${dt1215.toFixed(1)}ms (> 5000ms)`);

          const astroClosedOk =
            "---\nconst x = 1;\n---\n" +
            "<script>const obj = { a: 1 };</script>\n" +
            "<style>.ok { color: var(--fg); }</style>\n" +
            '<div>{ const s = "<script>"; }\n' +
            "<div>{\n" +
            "  /* dsaf-ignore dsaf/hardcoded-color -- astro legacy banner exception */\n" +
            '  <span style="color: #ff00aa" />\n' +
            "}</div></div>\n";
          const r1215Ok = runR9File("c1215-ok", "AstroScriptStyleWaived.astro", astroClosedOk);
          assert.equal(r1215Ok.status, 0, `C12-15 control: closed <script>/<style> + quoted '<script>' in Astro preserves waiver: ${r1215Ok.stdout}`);

          const r1215Bad = runR9File(
            "c1215-bad",
            "AstroScriptStyleUnwaived.astro",
            astroClosedOk + '<div style="color: #112233" />\n'
          );
          assert.equal(r1215Bad.status, 1, "C12-15 control: unwaived element after Astro script/style still flags styleColors=1");
          assert.match(r1215Bad.stdout, /styleColors=1\b/);
        }
      }
    }

    console.log(`GENERATE_GUARDRAILS_SELF_TEST_PASSED (v${GENERATOR_VERSION} style/SVG/swatch separation + single-file + Tailwind + 3-tier + SARIF + DESIGN.md + plugin)`);
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
