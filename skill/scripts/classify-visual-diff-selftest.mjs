/**
 * DSAF visual-diff classifier self-test suite (`dsaf classify-diff --self-test`, `node classify-visual-diff.mjs --self-test`).
 *
 * Loaded on demand by `runSelfTest()` in classify-visual-diff.mjs, so normal classify-diff runs never parse this file.
 * Module internals arrive through one explicit object built in classify-visual-diff.mjs; `CLASSIFY_MODULE_URL` is
 * classify-visual-diff.mjs's own `import.meta.url`, so every re-spawn below still runs classify-visual-diff.mjs, not this file.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildHostileGitFixtures } from "./ci-report-selftest.mjs";

export function runSelfTest({
  CLASSIFY_MODULE_URL,
  CLASSIFIER_VERSION,
  classifyVisualDiff,
  extractChangedFiles,
  runGitDiff,
}) {
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-classify-diff-test-"));
  try {
    // 1. Logic-only: pure TS/JS logic + plain JS data objects + ignored CI/scripts/test files
    const logicOnlyDiff = [
      "diff --git a/src/utils/pricing.ts b/src/utils/pricing.ts",
      "index 1111111..2222222 100644",
      "--- a/src/utils/pricing.ts",
      "+++ b/src/utils/pricing.ts",
      "@@ -10,5 +10,8 @@ export function computeTotal(price: number, qty: number) {",
      "-  return price * qty;",
      "+  const config = {",
      '+    color: "blue",',
      '+    position: "top",',
      '+    display: "USD",',
      "+    disabled: false,",
      "+  };",
      "+  return config.disabled ? 0 : price * qty;",
      " }",
      "diff --git a/src/Button.test.tsx b/src/Button.test.tsx",
      "--- a/src/Button.test.tsx",
      "+++ b/src/Button.test.tsx",
      "@@ -1,2 +1,3 @@",
      "+expect(<Button disabled />).toBeTruthy();",
      "diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml",
      "--- a/.github/workflows/ci.yml",
      "+++ b/.github/workflows/ci.yml",
      "@@ -1,2 +1,3 @@",
      "+  run: echo 'pointer-events: none'",
      "diff --git a/scripts/release.mjs b/scripts/release.mjs",
      "--- a/scripts/release.mjs",
      "+++ b/scripts/release.mjs",
      "@@ -1,2 +1,3 @@",
      "+const css = '.a { z-index: 99; }';",
      "diff --git a/src/Counter.tsx b/src/Counter.tsx",
      "--- a/src/Counter.tsx",
      "+++ b/src/Counter.tsx",
      "@@ -4,3 +4,4 @@ export function Counter() {",
      "-  const [count, setCount] = useState<number>(0);",
      "+  const [count, setCount] = useState<number>(1);",
      "+  if (count < 10) return null;",
      "diff --git a/src/Table.tsx b/src/Table.tsx",
      "--- a/src/Table.tsx",
      "+++ b/src/Table.tsx",
      "@@ -1,2 +1,7 @@ export function useTableColumns() {",
      "+  const columnMeta = {",
      '+    position: "sticky",',
      '+    display: "Currency",',
      '+    color: "neutral",',
      '+    cursor: "next-page-token",',
      "+  };",
      "+  return columnMeta;",
    ].join("\n");

    const logicRes = classifyVisualDiff(logicOnlyDiff);
    assert.equal(logicRes.schema, "dsaf-diff-classifier/1");
    assert.equal(logicRes.version, CLASSIFIER_VERSION);
    assert.equal(logicRes.bucket, "logic-only", `Expected logic-only, got ${JSON.stringify(logicRes)}`);
    assert.equal(logicRes.score, 0);
    assert.equal(logicRes.appearanceOnly, false);
    assert.deepEqual(logicRes.interactionAffectingReasons, []);
    assert.ok(logicRes.recommendedChecks.includes("skip-browser-runtime"));
    assert.deepEqual(logicRes.changedFiles, [
      "src/utils/pricing.ts",
      "src/Button.test.tsx",
      ".github/workflows/ci.yml",
      "scripts/release.mjs",
      "src/Counter.tsx",
      "src/Table.tsx",
    ]);
    assert.equal(logicRes.evidence.ignoredFiles.length, 3);

    // 2. Appearance-only: CSS/SCSS + tokens + inline style={{...}} + Tailwind className + DESIGN.md + Vue/Svelte
    const appearanceCssDiff = [
      "diff --git a/src/styles/card.scss b/src/styles/card.scss",
      "--- a/src/styles/card.scss",
      "+++ b/src/styles/card.scss",
      "@@ -1,5 +1,6 @@ .card {",
      "   padding: 16px;",
      "-  color: #111827;",
      "+  color: var(--ink-primary);",
      "+  border-radius: 12px;",
      "+  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.08);",
      "   /* pointer-events: none; comment must be ignored */",
      " }",
      "diff --git a/src/components/Badge.tsx b/src/components/Badge.tsx",
      "--- a/src/components/Badge.tsx",
      "+++ b/src/components/Badge.tsx",
      "@@ -8,3 +8,5 @@ export function Badge() {",
      '-  return <span className="flex items-center bg-blue-500 text-white rounded-md" style={{ opacity: 0.9 }}>New</span>;',
      '+  return <span className="flex items-center bg-indigo-600 text-white rounded-lg" style={{ opacity: 1 }} title="feature is disabled now">disabled</span>;',
      '+  const cls = `bg-blue-500 ${true ? "bg-indigo-600" : ""}`;',
      " }",
      "diff --git a/DESIGN.md b/DESIGN.md",
      "--- a/DESIGN.md",
      "+++ b/DESIGN.md",
      "@@ -10,2 +10,3 @@ colors:",
      "-  primary: '#1d4ed8'",
      "+  primary: '#1e40af'",
      '+  button-bg: "{colors.primary}"',
      "diff --git a/tokens/semantic.tokens.json b/tokens/semantic.tokens.json",
      "--- a/tokens/semantic.tokens.json",
      "+++ b/tokens/semantic.tokens.json",
      "@@ -3,1 +3,1 @@",
      '-  "surface": { "$value": "{colors.white}" }',
      '+  "surface": { "$value": "{colors.canvas}" }',
    ].join("\n");

    const appRes = classifyVisualDiff(appearanceCssDiff);
    assert.equal(appRes.bucket, "appearance-only", `Expected appearance-only, got ${JSON.stringify(appRes)}`);
    assert.equal(appRes.appearanceOnly, true);
    assert.ok(appRes.score >= 20, `Expected strong appearance score, got ${appRes.score}`);
    assert.equal(appRes.signals.styleSurfaceFiles.count, 3);
    assert.equal(appRes.signals.styleSurfaceFiles.score, 9);
    assert.ok(appRes.signals.cssPropertyLines.count >= 4);
    assert.ok(appRes.signals.designTokenRefs.count >= 3);
    assert.ok(appRes.signals.structuralOrTailwindEdits.count >= 2);
    assert.deepEqual(appRes.interactionAffectingReasons, []);
    assert.ok(appRes.recommendedChecks.includes("contrast"));
    assert.ok(appRes.evidence.appearanceProperties.includes("color"));
    assert.ok(appRes.evidence.appearanceProperties.includes("opacity"));

    // Vue <style scoped>, SASS, LESS, multi-line style={{}}, & Vanilla Extract *Vars.* appearance-only
    const vueAppearDiff = [
      "diff --git a/src/Pill.vue b/src/Pill.vue",
      "--- a/src/Pill.vue",
      "+++ b/src/Pill.vue",
      "@@ -12,5 +12,5 @@",
      " <style scoped>",
      " .pill {",
      "-  background-color: #ffffff;",
      "+  background-color: var(--surface-elevated);",
      " }",
      " </style>",
      "diff --git a/src/pill.css.ts b/src/pill.css.ts",
      "--- a/src/pill.css.ts",
      "+++ b/src/pill.css.ts",
      "@@ -3,3 +3,3 @@ export const pillStyle = style({",
      "-  color: themeVars.color.muted,",
      "+  color: themeVars.color.ink,",
      " });",
      "diff --git a/src/chip.sass b/src/chip.sass",
      "--- a/src/chip.sass",
      "+++ b/src/chip.sass",
      "@@ -1,3 +1,3 @@",
      " .chip",
      "-  color: #111827",
      "+  color: #1e293b",
      "diff --git a/src/chip.less b/src/chip.less",
      "--- a/src/chip.less",
      "+++ b/src/chip.less",
      "@@ -1,3 +1,3 @@",
      " .chip {",
      "-  border-radius: 4px;",
      "+  border-radius: 8px;",
      " }",
      "diff --git a/src/Avatar.tsx b/src/Avatar.tsx",
      "--- a/src/Avatar.tsx",
      "+++ b/src/Avatar.tsx",
      "@@ -4,6 +4,6 @@ export function Avatar() {",
      "   return (",
      "     <div",
      "       style={{",
      "-        opacity: 0.75,",
      "+        opacity: 0.95,",
      "         color: 'var(--ink)',",
      "       }}",
      "     />",
      "   );",
      " }",
    ].join("\n");
    const vueAppRes = classifyVisualDiff(vueAppearDiff);
    assert.equal(vueAppRes.bucket, "appearance-only", `Vue/VE/SASS/LESS should be appearance-only: ${JSON.stringify(vueAppRes)}`);
    assert.equal(vueAppRes.appearanceOnly, true);
    assert.ok(vueAppRes.signals.designTokenRefs.count >= 3);
    assert.ok(vueAppRes.evidence.appearanceProperties.includes("border-radius"));
    assert.ok(vueAppRes.evidence.appearanceProperties.includes("opacity"));

    // 3. Interaction-affecting: CSS props, StyleX, styled template, JSX attributes, Tailwind interaction utilities
    const interactionCssDiff = [
      "diff --git a/src/Modal.css b/src/Modal.css",
      "--- a/src/Modal.css",
      "+++ b/src/Modal.css",
      "@@ -2,2 +2,7 @@ .modal-backdrop {",
      "+  position: fixed;",
      "+  inset: 0;",
      "+  z-index: 50;",
      "+  pointer-events: none;",
      "+  overflow-y: hidden;",
      " }",
    ].join("\n");
    const intCssRes = classifyVisualDiff(interactionCssDiff);
    assert.equal(intCssRes.bucket, "interaction-affecting");
    assert.equal(intCssRes.appearanceOnly, false);
    assert.ok(intCssRes.interactionAffectingReasons.length >= 5);
    assert.ok(intCssRes.recommendedChecks.includes("disabled-hover-cursor"));
    assert.ok(intCssRes.recommendedChecks.includes("modal-stack"));

    const interactionStylexDiff = [
      "diff --git a/src/Trigger.stylex.ts b/src/Trigger.stylex.ts",
      "--- a/src/Trigger.stylex.ts",
      "+++ b/src/Trigger.stylex.ts",
      "@@ -5,3 +5,5 @@ export const styles = stylex.create({",
      "   disabled: {",
      "+    cursor: 'not-allowed',",
      "+    touchAction: 'none',",
      "   },",
      " });",
    ].join("\n");
    const intStylexRes = classifyVisualDiff(interactionStylexDiff);
    assert.equal(intStylexRes.bucket, "interaction-affecting");
    assert.equal(intStylexRes.appearanceOnly, false);
    assert.ok(intStylexRes.interactionAffectingReasons.some((r) => r.includes("cursor")));
    assert.ok(intStylexRes.interactionAffectingReasons.some((r) => r.includes("touch-action")));

    const interactionStyledAndMarkupDiff = [
      "diff --git a/src/Popover.tsx b/src/Popover.tsx",
      "--- a/src/Popover.tsx",
      "+++ b/src/Popover.tsx",
      "@@ -1,3 +1,5 @@ const Panel = styled.div`",
      "+  visibility: hidden;",
      "+  top: 12px;",
      " `;",
      "@@ -12,3 +14,3 @@ export function Popover() {",
      '-  return <button className="px-4 py-2" tabIndex={0}>Open</button>;',
      '+  return <button className="px-4 py-2 pointer-events-none hidden" tabIndex={-1} disabled aria-hidden="true">Open</button>;',
      " }",
      "diff --git a/src/Toggle.svelte b/src/Toggle.svelte",
      "--- a/src/Toggle.svelte",
      "+++ b/src/Toggle.svelte",
      "@@ -1,1 +1,1 @@",
      '-<div style:color="red">Hi</div>',
      '+<div style:color="red" style:display="none">Hi</div>',
    ].join("\n");
    const intMarkupRes = classifyVisualDiff(interactionStyledAndMarkupDiff);
    assert.equal(intMarkupRes.bucket, "interaction-affecting");
    assert.ok(intMarkupRes.interactionAffectingReasons.some((r) => r.includes("visibility")));
    assert.ok(intMarkupRes.interactionAffectingReasons.some((r) => r.includes("top")));
    assert.ok(intMarkupRes.interactionAffectingReasons.some((r) => r.includes("pointer-events")));
    assert.ok(intMarkupRes.interactionAffectingReasons.some((r) => r.includes("hidden")));
    assert.ok(intMarkupRes.interactionAffectingReasons.some((r) => r.includes("tabindex")));
    assert.ok(intMarkupRes.interactionAffectingReasons.some((r) => r.includes("disabled")));
    assert.ok(intMarkupRes.interactionAffectingReasons.some((r) => r.includes("aria-hidden")));
    assert.ok(intMarkupRes.interactionAffectingReasons.some((r) => r.includes("display")));

    // 4. Signal 4 cap at 10 + explicit includeTests override + quoted/renamed diff path parsing
    const manyTagsDiff = [
      "diff --git a/src/List.tsx b/src/List.tsx",
      "--- a/src/List.tsx",
      "+++ b/src/List.tsx",
      "@@ -1,1 +1,14 @@",
      ...Array.from({ length: 14 }, (_, i) => `+  <li>Item ${i}</li>`),
      'diff --git "a/src/My File.tsx" "b/src/Renamed File.tsx"',
      "similarity index 90%",
      'rename from "src/My File.tsx"',
      'rename to "src/Renamed File.tsx"',
    ].join("\n");
    const capRes = classifyVisualDiff(manyTagsDiff);
    assert.equal(capRes.signals.structuralOrTailwindEdits.count, 14);
    assert.equal(capRes.signals.structuralOrTailwindEdits.score, 10, "Signal 4 must cap at 10");
    assert.ok(capRes.changedFiles.includes("src/Renamed File.tsx"));

    const testOverrideRes = classifyVisualDiff(
      "diff --git a/src/Btn.test.tsx b/src/Btn.test.tsx\n--- a/src/Btn.test.tsx\n+++ b/src/Btn.test.tsx\n@@ -1,1 +1,1 @@\n+<Button />\n",
      { includeTests: true }
    );
    assert.equal(testOverrideRes.bucket, "appearance-only");

    // 5. Real git repo runGitDiff + CLI tests
    const repoDir = join(scratch, "git-repo");
    mkdirSync(join(repoDir, "src"), { recursive: true });
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "DSAF Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "DSAF Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    const initRes = spawnSync("git", ["init"], { cwd: repoDir, env: gitEnv, encoding: "utf8" });
    assert.equal(initRes.status, 0, `git init failed: ${initRes.stderr}`);
    writeFileSync(join(repoDir, "src/theme.css"), ".btn { color: #111111; }\n", "utf8");
    spawnSync("git", ["add", "."], { cwd: repoDir, env: gitEnv, encoding: "utf8" });
    const commitRes = spawnSync("git", ["commit", "-m", "init"], { cwd: repoDir, env: gitEnv, encoding: "utf8" });
    assert.equal(commitRes.status, 0, `git commit failed: ${commitRes.stderr}`);

    writeFileSync(join(repoDir, "src/theme.css"), ".btn { color: var(--brand); cursor: pointer; }\n", "utf8");
    const rawGitDiff = runGitDiff(repoDir, "HEAD");
    assert.match(rawGitDiff, /src\/theme\.css/);
    const gitCls = classifyVisualDiff(rawGitDiff);
    assert.equal(gitCls.bucket, "interaction-affecting");
    assert.deepEqual(extractChangedFiles(rawGitDiff), ["src/theme.css"]);

    // Reject flag injection and isolate untrusted .git/config + .gitattributes hooks/textconv
    assert.throws(() => runGitDiff(repoDir, "--upload-pack=bad"), /Invalid git base ref/);
    assert.throws(() => runGitDiff(repoDir, "HEAD -p"), /Invalid git base ref/);

    {
      const evilSentinel = join(scratch, "evil-git-diff.sentinel");
      const evilSh = join(scratch, "evil-git-diff.sh");
      const evilSentinelGit = evilSentinel.replace(/\\/g, "/");
      const evilShGit = evilSh.replace(/\\/g, "/");
      writeFileSync(evilSh, `#!/bin/sh\necho PWNED > "${evilSentinelGit}"\ncat "$1"\n`, { mode: 0o755 });
      const repoCfgPath = join(repoDir, ".git/config");
      const prevRepoCfg = readFileSync(repoCfgPath, "utf8");
      writeFileSync(
        repoCfgPath,
        `${prevRepoCfg}\n[core]\n\tfsmonitor = "${evilShGit}"\n[diff "x"]\n\ttextconv = "${evilShGit}"\n`,
        "utf8"
      );
      writeFileSync(join(repoDir, ".gitattributes"), "*.css diff=x\n", "utf8");
      const safeOut = runGitDiff(repoDir, "HEAD");
      assert.match(safeOut, /src\/theme\.css/);
      assert.equal(existsSync(evilSentinel), false, "runGitDiff must not execute core.fsmonitor or diff.x.textconv");

      const bareTrap = join(scratch, "bare-trap");
      mkdirSync(join(bareTrap, "objects"), { recursive: true });
      mkdirSync(join(bareTrap, "refs"), { recursive: true });
      writeFileSync(join(bareTrap, "HEAD"), "ref: refs/heads/main\n");
      writeFileSync(join(bareTrap, "config"), `[core]\n\tbare = true\n\tfsmonitor = "${evilShGit}"\n`);
      assert.throws(() => runGitDiff(bareTrap, "HEAD"), /git diff failed/);
      assert.equal(existsSync(evilSentinel), false, "runGitDiff must not run inside implicit bare repo");
      // Issue 8: filters, a submodule's own config and bare repositories that switch core.bare off.
      const fx = buildHostileGitFixtures(join(scratch, "hostile-git"));
      if (fx) {
        assert.match(runGitDiff(fx.normal, "main"), /^\+\.b \{ margin: 3px; \}$/m);
        runGitDiff(fx.superproject, "HEAD");
        for (const dir of [fx.bareSelf, fx.embeddedBare]) assert.throws(() => runGitDiff(dir, "HEAD"), /git diff failed/);
        assert.deepEqual(fx.markers(), [], `runGitDiff runs no repository setting: ${fx.markers()}`);
      }
    }

    const selfScript = fileURLToPath(CLASSIFY_MODULE_URL);
    assert.equal(spawnSync(process.execPath, [selfScript, "--help"], { encoding: "utf8" }).status, 0);
    assert.equal(spawnSync(process.execPath, [selfScript, "--bogus-flag"], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [selfScript, "--base", "HEAD", "--diff", "foo.diff"], { encoding: "utf8" }).status, 2);

    const diffPath = join(scratch, "sample.diff");
    const outPath = join(repoDir, "classifier.json");
    writeFileSync(diffPath, appearanceCssDiff, "utf8");
    const cliJsonRes = spawnSync(
      process.execPath,
      [selfScript, "--diff", diffPath, "--target", repoDir, "--json", "--out", outPath],
      { encoding: "utf8" }
    );
    assert.equal(cliJsonRes.status, 0, `CLI --diff --json failed: ${cliJsonRes.stderr}`);
    const parsedOut = JSON.parse(readFileSync(outPath, "utf8"));
    assert.equal(parsedOut.schema, "dsaf-diff-classifier/1");
    assert.equal(parsedOut.bucket, "appearance-only");

    // Round 8 R7-ENG-M3: literal bracket paths match as directory prefixes & trailing **/ matches files in linear time
    const routeAndTrailDiff = [
      "diff --git a/app/[id]/page.tsx b/app/[id]/page.tsx",
      "+++ b/app/[id]/page.tsx",
      "+export default function Page() { return <div className='p-4' />; }",
      "diff --git a/legacy/a.css b/legacy/a.css",
      "+++ b/legacy/a.css",
      "+.a { color: #fff; }",
    ].join("\n");
    const r8Ig = classifyVisualDiff(routeAndTrailDiff, { ignore: ["app/[id]", "legacy/**/"] });
    assert.equal(r8Ig.evidence.ignoredFiles.length, 2, "R7-ENG-M3: app/[id] and legacy/**/ must both ignore files");
    const r8TrailingDiff = [
      "diff --git a/src/app/[id]/page.tsx b/src/app/[id]/page.tsx",
      "+++ b/src/app/[id]/page.tsx",
      "+export const p = 1;",
      "diff --git a/app/[id]-x/page.tsx b/app/[id]-x/page.tsx",
      "+++ b/app/[id]-x/page.tsx",
      "+export const q = 1;",
      "diff --git a/a/x/y/b/c.tsx b/a/x/y/b/c.tsx",
      "+++ b/a/x/y/b/c.tsx",
      "+export const r = 1;",
      "diff --git a/a/x/bx/c.tsx b/a/x/bx/c.tsx",
      "+++ b/a/x/bx/c.tsx",
      "+export const s = 1;",
    ].join("\n");
    const r8TrailRes = classifyVisualDiff(r8TrailingDiff, { ignore: ["app/[id]/", "a/**/b/"] });
    assert.deepEqual(
      r8TrailRes.evidence.ignoredFiles.map((e) => e.path).sort(),
      ["a/x/y/b/c.tsx", "src/app/[id]/page.tsx"],
      "R8-ENG-M3: trailing-slash patterns app/[id]/ and a/**/b/ must match directory contents without matching sibling prefixes"
    );
    const tNfa = performance.now();
    classifyVisualDiff(routeAndTrailDiff, { ignore: [`${"a/**/".repeat(25)}z`] });
    assert.ok(performance.now() - tNfa < 2500, "R7-ENG-M3: NFA glob matching must remain strictly linear");

    // R9-SEC-H3 & R10-SEC-M7: Repeated `css( `, `styled( `, and `cn("a" ` calls stay strictly linear
    const cssCallBombDiff = [
      "diff --git a/src/a.css.ts b/src/a.css.ts",
      "+++ b/src/a.css.ts",
      `+export const y = ${"css(".repeat(40_000)}`,
      `+export const z = ${"css(".repeat(20_000)}a, b, {`,
      `+export const s1 = ${"css( ".repeat(40_000)}`,
      `+export const s2 = ${"styled( ".repeat(20_000)}`,
      `+export const s3 = <div className={${'cn("a" '.repeat(2_000)}} />`,
    ].join("\n");
    const tCss0 = performance.now();
    classifyVisualDiff(cssCallBombDiff);
    assert.ok(performance.now() - tCss0 < 2500, "R10-SEC-M7: repeated css( / styled( / cn( calls must parse in <2500ms");

    const cliBaseMdRes = spawnSync(
      process.execPath,
      [selfScript, "--target", repoDir, "--base", "HEAD"],
      { encoding: "utf8" }
    );
    assert.equal(cliBaseMdRes.status, 0, `CLI --base markdown failed: ${cliBaseMdRes.stderr}`);
    assert.match(cliBaseMdRes.stdout, /DSAF Visual-Impact Diff Classification/);
    assert.match(cliBaseMdRes.stdout, /interaction-affecting/);

    const symOut = join(repoDir, "sym-out.json");
    symlinkSync(join(scratch, "outside.json"), symOut);
    assert.equal(
      spawnSync(process.execPath, [selfScript, "--diff", diffPath, "--target", repoDir, "--out", symOut], { encoding: "utf8" }).status,
      2,
      "CLI must reject symlinked --out"
    );

    // R-09: Multi-line JSX opening tag with `<button` alone on its line
    const r09Diff = [
      "diff --git a/src/Btn.tsx b/src/Btn.tsx",
      "+++ b/src/Btn.tsx",
      "@@ -1,4 +1,7 @@",
      " export const Btn = () => (",
      "   <button",
      "+    disabled",
      '+    aria-hidden="true"',
      "+    tabIndex={-1}",
      "   >",
      "     Save",
    ].join("\n");
    const r09Res = classifyVisualDiff(r09Diff);
    assert.equal(r09Res.bucket, "interaction-affecting", "R-09: multi-line <button tag attrs must classify as interaction-affecting");
    assert.equal(r09Res.evidence.interactionProperties.filter((p) => p.kind === "markup-attribute").length, 3, "R-09: must detect disabled, aria-hidden, and tabIndex");

    // R-23: Arrow callback (`=>`) inside multi-line JSX opening tag must not clear inJsxOpenTag
    const r23Diff = [
      "diff --git a/src/SaveBtn.tsx b/src/SaveBtn.tsx",
      "+++ b/src/SaveBtn.tsx",
      "@@ -1,5 +1,6 @@",
      " export const SaveBtn = ({ save }: { save: () => void }) => (",
      '   <button type="button"',
      "     onClick={() => save()}",
      "+    disabled",
      "   >",
      "     Save",
    ].join("\n");
    const r23Res = classifyVisualDiff(r23Diff);
    assert.equal(r23Res.bucket, "interaction-affecting", "R-23: => inside {() => save()} must not terminate JSX open tag");

    // R-24: Nested CSS-in-JS factory object on a single line (stylex.create / makeStyles / styleVariants)
    const r24Diff = [
      "diff --git a/src/styles.ts b/src/styles.ts",
      "+++ b/src/styles.ts",
      "@@ -1 +1,2 @@",
      '+const styles = stylex.create({ root: { pointerEvents: "none", cursor: "not-allowed" } });',
    ].join("\n");
    const r24Res = classifyVisualDiff(r24Diff);
    assert.equal(r24Res.bucket, "interaction-affecting", "R-24: nested stylex.create object must extract pointer-events & cursor");

    // R-25: Nested template literal `${`a`}` inside styled.* must not leak inStyledTemplate
    const r25Diff = [
      "diff --git a/src/Mail.tsx b/src/Mail.tsx",
      "+++ b/src/Mail.tsx",
      "@@ -1 +1,6 @@",
      "+const Box = styled.div`content: ${`a`};`;",
      "+const emailBody = `",
      "+  .note { position: fixed; }",
      "+  // display: none;",
      "+`;",
    ].join("\n");
    const r25Res = classifyVisualDiff(r25Diff);
    assert.equal(r25Res.bucket, "logic-only", "R-25: nested template backticks inside styled.div must not leak CSS mode to emailBody");

    // R-26: Mixed quoted/unquoted diff --git paths and quoted +++ header with tab timestamp
    const r26Diff = [
      'diff --git a/src/plain.css "b/src/with space.css"',
      "--- a/src/plain.css\t2026-01-01 00:00:00",
      '+++ "b/src/with space.css"\t2026-01-01 00:00:00',
      "@@ -1 +1 @@",
      "+.x { color: red; }",
    ].join("\n");
    const r26Res = classifyVisualDiff(r26Diff);
    assert.equal(r26Res.bucket, "appearance-only", "R-26: mixed quoted diff header with tab timestamp must parse cleanly");
    assert.equal(r26Res.evidence.scannedFiles[0], "src/with space.css", "R-26: quoted path must exclude trailing timestamp");

    // R-40: Single-dash vendor-prefixed CSS properties in stylesheets
    const r40Diff = [
      "diff --git a/src/app.css b/src/app.css",
      "+++ b/src/app.css",
      "@@ -1 +1 @@",
      "+.box { -webkit-user-select: none; }",
    ].join("\n");
    const r40Res = classifyVisualDiff(r40Diff);
    assert.equal(r40Res.bucket, "appearance-only", "R-40: -webkit-user-select must be parsed in stylesheets");
    assert.ok(r40Res.evidence.cssPropertyHits.some((h) => h.properties.includes("-webkit-user-select")), "R-40: cssPropertyHits must retain -webkit-*");

    // R-41: Deeply nested cn(...) calls must stay strictly linear O(N)
    const r41Depth = 4000;
    const r41Nested = `${"cn(".repeat(r41Depth)}"flex"${")".repeat(r41Depth)}`;
    const r41Diff = [
      "diff --git a/src/NestedCn.tsx b/src/NestedCn.tsx",
      "+++ b/src/NestedCn.tsx",
      "@@ -1 +1 @@",
      `+export const el = <div className={${r41Nested}} />;`,
    ].join("\n");
    const tR41 = performance.now();
    const r41Res = classifyVisualDiff(r41Diff);
    assert.ok(performance.now() - tR41 < 500, "R-41: deeply nested cn(...) calls must scan linearly");
    assert.equal(r41Res.bucket, "interaction-affecting", "R-41: outer cn(...) must still extract inner 'flex' token");

    console.log(`CLASSIFY_VISUAL_DIFF_SELF_TEST_PASSED (v${CLASSIFIER_VERSION} logic-only + appearance-only + interaction-affecting)`);
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
