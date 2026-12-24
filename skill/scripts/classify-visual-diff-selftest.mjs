/**
 * DSAF visual-diff classifier self-test suite (`dsaf classify-diff --self-test`, `node classify-visual-diff.mjs --self-test`).
 *
 * Loaded on demand by `runSelfTest()` in classify-visual-diff.mjs, so normal classify-diff runs never parse this file.
 * Module internals arrive through one explicit object built in classify-visual-diff.mjs; `CLASSIFY_MODULE_URL` is
 * classify-visual-diff.mjs's own `import.meta.url`, so every re-spawn below still runs classify-visual-diff.mjs, not this file.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildHostileGitFixtures } from "./ci-report-selftest.mjs";
import { trySymlink } from "./lib/fs-safe.mjs";
import { budgetMs } from "./timing-budget-selftest.mjs";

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
    assert.ok(performance.now() - tNfa < budgetMs(2500), "R7-ENG-M3: NFA glob matching must remain strictly linear");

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
    assert.ok(performance.now() - tCss0 < budgetMs(2500), "R10-SEC-M7: repeated css( / styled( / cn( calls must parse in <2500ms");

    const cliBaseMdRes = spawnSync(
      process.execPath,
      [selfScript, "--target", repoDir, "--base", "HEAD"],
      { encoding: "utf8" }
    );
    assert.equal(cliBaseMdRes.status, 0, `CLI --base markdown failed: ${cliBaseMdRes.stderr}`);
    assert.match(cliBaseMdRes.stdout, /DSAF Visual-Impact Diff Classification/);
    assert.match(cliBaseMdRes.stdout, /interaction-affecting/);

    // R8-16: Gate symlink test on trySymlink for win32 EPERM safety
    const symOut = join(repoDir, "sym-out.json");
    const symOutside = join(scratch, "outside.json");
    writeFileSync(symOutside, "{}", "utf8");
    if (trySymlink(symOutside, symOut, "file")) {
      assert.equal(
        spawnSync(process.execPath, [selfScript, "--diff", diffPath, "--target", repoDir, "--out", symOut], { encoding: "utf8" }).status,
        2,
        "CLI must reject symlinked --out"
      );
    }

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
    assert.equal(r25Res.bucket, "appearance-only", "R-25: nested template backticks inside styled.div must extract content without leaking CSS mode to emailBody");
    assert.ok(r25Res.evidence.cssPropertyHits.some((h) => h.properties.includes("content")), "R-25: single-line styled.div content declaration must be extracted");
    assert.equal(r25Res.evidence.interactionProperties.length, 0, "R-25: emailBody must not leak position/display interaction properties");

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
    assert.ok(performance.now() - tR41 < budgetMs(500), "R-41: deeply nested cn(...) calls must scan linearly");
    assert.equal(r41Res.bucket, "interaction-affecting", "R-41: outer cn(...) must still extract inner 'flex' token");

    // R2-03: Multi-line className={cn(...)} continuation lines extract quoted & conditional Tailwind utilities
    {
      const r203Diff = [
        "diff --git a/src/Modal.tsx b/src/Modal.tsx",
        "+++ b/src/Modal.tsx",
        "@@ -1,4 +1,6 @@",
        " export const Modal = ({ active }: { active: boolean }) => (",
        "   <div className={cn(",
        '     "px-4 py-2",',
        '+    "fixed",',
        '+    active && "hidden z-50",',
        "   )} />",
        " );",
      ].join("\n");
      const r203Res = classifyVisualDiff(r203Diff);
      assert.equal(r203Res.bucket, "interaction-affecting", "R2-03: multi-line cn() quoted & conditional utilities must classify as interaction-affecting");
      const twProps = r203Res.evidence.interactionProperties.map((p) => p.property);
      assert.ok(twProps.includes("position") && twProps.includes("display") && twProps.includes("z-index"), `R2-03: missing expected properties: ${JSON.stringify(twProps)}`);

      const r203Clean = [
        "diff --git a/src/Modal.tsx b/src/Modal.tsx",
        "+++ b/src/Modal.tsx",
        "@@ -1,4 +1,5 @@",
        " export const Modal = () => (",
        "   <div className={cn(",
        '     "px-4 py-2",',
        '+    "text-sm bg-white",',
        "   )} />",
        " );",
      ].join("\n");
      assert.equal(classifyVisualDiff(r203Clean).bucket, "appearance-only", "R2-03 control: appearance-only multi-line cn() stays appearance-only");
    }

    // R2-12: JSX open-tag tracking across closing }, multi-line string/template props, and generic JSX tags
    {
      const r212CloseBrace = [
        "diff --git a/src/Btn.tsx b/src/Btn.tsx",
        "+++ b/src/Btn.tsx",
        "@@ -1,5 +1,5 @@",
        " <button",
        "   style={{",
        '     color: "red",',
        "-  }}",
        "+  }} disabled",
        " />",
      ].join("\n");
      assert.equal(classifyVisualDiff(r212CloseBrace).bucket, "interaction-affecting", "R2-12a: attr on closing }} line must be detected");

      const r212TplProp = [
        "diff --git a/src/Btn.tsx b/src/Btn.tsx",
        "+++ b/src/Btn.tsx",
        "@@ -1,5 +1,6 @@",
        " <Button",
        "   title={`multi",
        "   line`}",
        "+  disabled",
        " />",
      ].join("\n");
      assert.equal(classifyVisualDiff(r212TplProp).bucket, "interaction-affecting", "R2-12b: multi-line template prop must not trap braceDepth");

      const r212QuotedFalsePos = [
        "diff --git a/src/Btn.tsx b/src/Btn.tsx",
        "+++ b/src/Btn.tsx",
        "@@ -1,4 +1,4 @@",
        " <Button",
        '   title="This action is',
        '-  enabled for now"',
        '+  disabled for now"',
        " />",
      ].join("\n");
      assert.equal(classifyVisualDiff(r212QuotedFalsePos).bucket, "logic-only", "R2-12b control: word 'disabled' inside multi-line string prop must not false-positive");

      const r212Generic = [
        "diff --git a/src/Select.tsx b/src/Select.tsx",
        "+++ b/src/Select.tsx",
        "@@ -1 +1 @@",
        "+<Select<User> disabled />",
      ].join("\n");
      assert.equal(classifyVisualDiff(r212Generic).bucket, "interaction-affecting", "R2-12c: generic JSX tag <Select<User> disabled /> must be detected");
    }

    // R2-13: StyleX CSS-property-named subblocks, Vanilla Extract style(...), css={{...}}, makeStyles(t => ({...}))
    {
      const r213Stylex = [
        "diff --git a/src/sx.ts b/src/sx.ts",
        "+++ b/src/sx.ts",
        "@@ -1 +1 @@",
        '+const s = stylex.create({ content: { pointerEvents: "none", cursor: "not-allowed" } });',
      ].join("\n");
      assert.equal(classifyVisualDiff(r213Stylex).bucket, "interaction-affecting", "R2-13: stylex content subblock must recurse to extract pointer-events & cursor");

      const r213Ve = [
        "diff --git a/src/btn.css.ts b/src/btn.css.ts",
        "+++ b/src/btn.css.ts",
        "@@ -1 +1 @@",
        '+export const btn = style({ pointerEvents: "none", cursor: "not-allowed" });',
      ].join("\n");
      assert.equal(classifyVisualDiff(r213Ve).bucket, "interaction-affecting", "R2-13: single-line Vanilla Extract style({...}) must classify as interaction-affecting");

      const r213CssProp = [
        "diff --git a/src/Box.tsx b/src/Box.tsx",
        "+++ b/src/Box.tsx",
        "@@ -1 +1 @@",
        '+export const B = () => <div css={{ pointerEvents: "none" }} />;',
      ].join("\n");
      assert.equal(classifyVisualDiff(r213CssProp).bucket, "interaction-affecting", "R2-13: css={{...}} prop must classify as interaction-affecting");

      const r213MakeStyles = [
        "diff --git a/src/hook.ts b/src/hook.ts",
        "+++ b/src/hook.ts",
        "@@ -1 +1 @@",
        '+const useStyles = makeStyles((t) => ({ root: { pointerEvents: "none" } }));',
      ].join("\n");
      assert.equal(classifyVisualDiff(r213MakeStyles).bucket, "interaction-affecting", "R2-13: makeStyles((t) => ({...})) must classify as interaction-affecting");

      const r213Control = [
        "diff --git a/src/sx.ts b/src/sx.ts",
        "+++ b/src/sx.ts",
        "@@ -1 +1 @@",
        '+const s = stylex.create({ root: { color: { default: "#111", ":hover": "#222" } } });',
      ].join("\n");
      assert.equal(classifyVisualDiff(r213Control).bucket, "appearance-only", "R2-13 control: StyleX conditional color remains appearance-only");
    }

    // R2-14: Nested css`...` inside multi-line styled.* must not clear outer styledTplStack
    {
      const r214Diff = [
        "diff --git a/src/Card.tsx b/src/Card.tsx",
        "+++ b/src/Card.tsx",
        "@@ -1,6 +1,7 @@",
        " const Card = styled.div`",
        "   color: red;",
        "   ${(p) => css`",
        "     font-size: 14px;",
        "   `}",
        "+  .overlay { pointer-events: none; }",
        " `;",
      ].join("\n");
      assert.equal(classifyVisualDiff(r214Diff).bucket, "interaction-affecting", "R2-14: nested css`...` inside styled.div`...` must preserve CSS mode");
    }

    // R2-15: Linear O(N) scanning for deeply nested styled(...) and <A className={...}/>
    {
      const r215Styled = [
        "diff --git a/src/Bomb.tsx b/src/Bomb.tsx",
        "+++ b/src/Bomb.tsx",
        "@@ -1 +1 @@",
        `+export const X = ${"styled(".repeat(5000)}div${")".repeat(5000)};`,
      ].join("\n");
      const tSt = performance.now();
      classifyVisualDiff(r215Styled);
      assert.ok(performance.now() - tSt < budgetMs(500), "R2-15: nested styled(...) calls must scan linearly");

      const r215Attr = [
        "diff --git a/src/AttrBomb.tsx b/src/AttrBomb.tsx",
        "+++ b/src/AttrBomb.tsx",
        "@@ -1 +1 @@",
        `+export const A = ${"<A className={".repeat(3000)}"flex"${"}/>".repeat(3000)};`,
      ].join("\n");
      const tAt = performance.now();
      const attrRes = classifyVisualDiff(r215Attr);
      assert.ok(performance.now() - tAt < budgetMs(500), "R2-15: nested className={...} must scan linearly");
      assert.equal(attrRes.bucket, "interaction-affecting");
    }

    // R2-20, R2-21, R2-22: Tailwind [prop:val], Webkit*/Moz*/O* camelCase props, and escaped --target error
    {
      const r220Diff = [
        "diff --git a/src/Tw.tsx b/src/Tw.tsx",
        "+++ b/src/Tw.tsx",
        "@@ -1 +1 @@",
        '+export const T = () => <div className="[pointer-events:none] hover:[position:fixed]" />;',
      ].join("\n");
      const r220Res = classifyVisualDiff(r220Diff);
      assert.equal(r220Res.bucket, "interaction-affecting", "R2-20: Tailwind arbitrary [prop:val] utilities must classify as interaction-affecting");
      assert.ok(r220Res.evidence.interactionProperties.some((p) => p.property === "pointer-events"));
      assert.ok(r220Res.evidence.interactionProperties.some((p) => p.property === "position"));

      const r220Control = [
        "diff --git a/src/Tw.tsx b/src/Tw.tsx",
        "+++ b/src/Tw.tsx",
        "@@ -1 +1 @@",
        '+export const T = () => <div className="md:[color:#ff0000]" />;',
      ].join("\n");
      assert.equal(classifyVisualDiff(r220Control).bucket, "appearance-only", "R2-20 control: [color:#ff0000] remains appearance-only");

      const r221Diff = [
        "diff --git a/src/Pref.tsx b/src/Pref.tsx",
        "+++ b/src/Pref.tsx",
        "@@ -1 +1 @@",
        '+export const P = () => <div style={{ WebkitUserSelect: "none", MozUserSelect: "none", OTransition: "none" }} />;',
      ].join("\n");
      const r221Res = classifyVisualDiff(r221Diff);
      assert.equal(r221Res.bucket, "appearance-only", "R2-21: Webkit*/Moz*/O* JS style properties must be recognized");
      assert.ok(r221Res.evidence.cssPropertyHits.some((h) => h.properties.includes("-webkit-user-select")));
      assert.ok(r221Res.evidence.cssPropertyHits.some((h) => h.properties.includes("-moz-user-select")));
      assert.ok(r221Res.evidence.cssPropertyHits.some((h) => h.properties.includes("-o-transition")));

      const r222Res = spawnSync(process.execPath, [selfScript, "--target", join(scratch, "nope\n::error::pwn")], { encoding: "utf8" });
      assert.equal(r222Res.status, 2);
      assert.equal(r222Res.stderr.includes("\n::error::pwn"), false, "R2-22: --target error must escape newlines");
      assert.ok(r222Res.stderr.includes("\\x0a::error::pwn"));
    }

    // R3-10..R3-15, R3-20, R3-21: Round 3 regressions + clean controls
    {
      // R3-10: Tailwind utilities inside ${...} of single-line template literals + linear O(N) safety
      const r310Fail = [
        "diff --git a/src/D.tsx b/src/D.tsx",
        "+++ b/src/D.tsx",
        "@@ -1 +1 @@",
        '+export const D = ({o}:{o:boolean}) => <div className={`px-4 ${o ? "fixed z-50" : "hidden"}`} />;',
      ].join("\n");
      assert.equal(classifyVisualDiff(r310Fail).bucket, "interaction-affecting", "R3-10: interpolated Tailwind fixed/z-50/hidden must classify as interaction-affecting");

      const r310Nested = [
        "diff --git a/src/D2.tsx b/src/D2.tsx",
        "+++ b/src/D2.tsx",
        "@@ -1 +1 @@",
        '+export const D2 = ({a,b}:{a:boolean;b:boolean}) => <div className={`px-4 ${a ? `py-2 ${b ? "pointer-events-none" : ""}` : "text-sm"}`} />;',
      ].join("\n");
      assert.equal(classifyVisualDiff(r310Nested).bucket, "interaction-affecting", "R3-10: nested template inside ${...} must extract pointer-events-none");

      const r310Control = [
        "diff --git a/src/D3.tsx b/src/D3.tsx",
        "+++ b/src/D3.tsx",
        "@@ -1 +1 @@",
        '+export const D3 = ({o}:{o:boolean}) => <div className={`px-4 ${o ? "bg-blue-500 text-white" : "bg-gray-200"}`} />;',
      ].join("\n");
      assert.equal(classifyVisualDiff(r310Control).bucket, "appearance-only", "R3-10 control: interpolated color-only Tailwind stays appearance-only");

      const r310Bomb = [
        "diff --git a/src/BombTpl.tsx b/src/BombTpl.tsx",
        "+++ b/src/BombTpl.tsx",
        "@@ -1 +1 @@",
        `+export const B = <div className={${"`${`".repeat(5000)}} />;`,
      ].join("\n");
      const tTpl0 = performance.now();
      classifyVisualDiff(r310Bomb);
      assert.ok(performance.now() - tTpl0 < budgetMs(1000), "R3-10: unclosed template interpolations must scan linearly");

      // R3-11: TS generics & nested parens in styled / css / makeStyles
      const r311GenTpl = [
        "diff --git a/src/B.tsx b/src/B.tsx",
        "+++ b/src/B.tsx",
        "@@ -1 +1,4 @@",
        "+const B = styled.button<{ onClick: () => void }>`",
        '+  cursor: ${(p)=>p.d?"not-allowed":"pointer"};',
        "+  &[disabled]{pointer-events:none;}",
        "+`;",
      ].join("\n");
      assert.equal(classifyVisualDiff(r311GenTpl).bucket, "interaction-affecting", "R3-11: styled.button<Props>`...` with => inside generic must classify as interaction-affecting");

      const r311GenObj = [
        "diff --git a/src/C.tsx b/src/C.tsx",
        "+++ b/src/C.tsx",
        "@@ -1 +1 @@",
        '+const C = css<{ a: number }>({ pointerEvents: "none" });',
      ].join("\n");
      assert.equal(classifyVisualDiff(r311GenObj).bucket, "interaction-affecting", "R3-11: single-line css<Props>({...}) must classify as interaction-affecting");

      const r311NestedParen = [
        "diff --git a/src/P.tsx b/src/P.tsx",
        "+++ b/src/P.tsx",
        "@@ -1,3 +1,4 @@",
        ' const P = styled(memo(() => <div />))({ color: "red",',
        '+  pointerEvents: "none",',
        " });",
      ].join("\n");
      assert.equal(classifyVisualDiff(r311NestedParen).bucket, "interaction-affecting", "R3-11: multi-line styled(memo(() => <div />))({...}) must preserve objStyleMode");

      const r311NestedSingle = [
        "diff --git a/src/Ps.tsx b/src/Ps.tsx",
        "+++ b/src/Ps.tsx",
        "@@ -1 +1 @@",
        '+const Ps = styled(memo(() => { return <div />; }))<{ x: number }>({ pointerEvents: "none" });',
      ].join("\n");
      assert.equal(classifyVisualDiff(r311NestedSingle).bucket, "interaction-affecting", "R3-11: single-line styled(memo(...))<Props>({...}) must strip prefix cleanly");

      const r311Control = [
        "diff --git a/src/Pc.tsx b/src/Pc.tsx",
        "+++ b/src/Pc.tsx",
        "@@ -1,3 +1,4 @@",
        ' const Pc = styled(memo(() => <div />))<Props>({ color: "red",',
        '+  backgroundColor: "blue",',
        " });",
      ].join("\n");
      assert.equal(classifyVisualDiff(r311Control).bucket, "appearance-only", "R3-11 control: appearance-only edit inside generic/nested styled stays appearance-only");

      // R3-12: Multi-line Vue :style="{ ... }"
      const r312Fail = [
        "diff --git a/src/C.vue b/src/C.vue",
        "+++ b/src/C.vue",
        "@@ -1,5 +1,6 @@",
        " <template>",
        "   <div",
        '     :style="{',
        "+      pointerEvents: 'none',",
        '     }"',
        "   />",
      ].join("\n");
      assert.equal(classifyVisualDiff(r312Fail).bucket, "interaction-affecting", "R3-12: multi-line Vue :style='{...}' must track obj depth");

      const r312Control = [
        "diff --git a/src/C2.vue b/src/C2.vue",
        "+++ b/src/C2.vue",
        "@@ -1,5 +1,6 @@",
        " <template>",
        "   <div",
        '     :style="{',
        "+      color: 'red',",
        '     }"',
        "   />",
      ].join("\n");
      assert.equal(classifyVisualDiff(r312Control).bucket, "appearance-only", "R3-12 control: appearance-only Vue :style stays appearance-only");

      // R3-13: Multi-line OTransition JS style property
      const r313Multi = [
        "diff --git a/src/Op.tsx b/src/Op.tsx",
        "+++ b/src/Op.tsx",
        "@@ -1,3 +1,4 @@",
        " export const Op = () => <div style={{",
        '+  OTransition: "none",',
        " }} />;",
      ].join("\n");
      const r313Res = classifyVisualDiff(r313Multi);
      assert.equal(r313Res.bucket, "appearance-only", "R3-13: multi-line OTransition must be appearance-only");
      assert.ok(r313Res.evidence.cssPropertyHits.some((h) => h.properties.includes("-o-transition")), "R3-13: OTransition must map to -o-transition");

      // R3-14: Unchanged interaction-affecting CSS decls on edited single-line rule must symmetric-diff per hunk
      const r314Control = [
        "diff --git a/src/B.css b/src/B.css",
        "+++ b/src/B.css",
        "@@ -1 +1 @@",
        "-.btn { color: red; cursor: pointer; pointer-events: none; }",
        "+.btn { color: blue; cursor: pointer; pointer-events: none; }",
      ].join("\n");
      const r314ControlRes = classifyVisualDiff(r314Control);
      assert.equal(r314ControlRes.bucket, "appearance-only", "R3-14 control: unchanged cursor/pointer-events on color-edited line must stay appearance-only");
      assert.deepEqual(r314ControlRes.evidence.interactionProperties, []);

      const r314Changed = [
        "diff --git a/src/B.css b/src/B.css",
        "+++ b/src/B.css",
        "@@ -1 +1 @@",
        "-.btn { color: red; cursor: pointer; }",
        "+.btn { color: red; cursor: not-allowed; }",
      ].join("\n");
      assert.equal(classifyVisualDiff(r314Changed).bucket, "interaction-affecting", "R3-14: changed cursor value must stay interaction-affecting");

      // R3-15: Single-line styled.div`...` / css`...` declarations
      const r315Fail = [
        "diff --git a/src/B15.tsx b/src/B15.tsx",
        "+++ b/src/B15.tsx",
        "@@ -1 +1 @@",
        "+const Box = styled.div`pointer-events: none;`;",
      ].join("\n");
      assert.equal(classifyVisualDiff(r315Fail).bucket, "interaction-affecting", "R3-15: single-line styled.div`pointer-events: none;` must extract declaration");

      const r315Control = [
        "diff --git a/src/B15c.tsx b/src/B15c.tsx",
        "+++ b/src/B15c.tsx",
        "@@ -1 +1 @@",
        "+const Box = styled.div`color: red;`;",
      ].join("\n");
      assert.equal(classifyVisualDiff(r315Control).bucket, "appearance-only", "R3-15 control: single-line styled.div`color: red;` must be appearance-only");

      // R3-20: Literal $value / value edits in DTCG token JSON
      const r320Fail = [
        "diff --git a/tokens/p.tokens.json b/tokens/p.tokens.json",
        "+++ b/tokens/p.tokens.json",
        "@@ -1,3 +1,3 @@",
        ' "brand": {',
        '-"$value": "#1d4ed8"',
        '+"$value": "#1e40af"',
        " }",
      ].join("\n");
      assert.equal(classifyVisualDiff(r320Fail).bucket, "appearance-only", "R3-20: literal $value edit in tokens.json must classify as appearance-only");

      const r320Control = [
        "diff --git a/tokens/p.tokens.json b/tokens/p.tokens.json",
        "+++ b/tokens/p.tokens.json",
        "@@ -1,3 +1,3 @@",
        ' "brand": {',
        '-"$description": "old"',
        '+"$description": "new"',
        " }",
      ].join("\n");
      assert.equal(classifyVisualDiff(r320Control).bucket, "logic-only", "R3-20 control: $description-only edit in tokens.json stays logic-only");

      // R3-21: cursor-[grab] Tailwind arbitrary cursor & .sass pseudo-selector +button:hover
      const r321Tw = [
        "diff --git a/src/Grab.tsx b/src/Grab.tsx",
        "+++ b/src/Grab.tsx",
        "@@ -1 +1 @@",
        '+export const G = () => <div className="cursor-[grab]" />;',
      ].join("\n");
      assert.equal(classifyVisualDiff(r321Tw).bucket, "interaction-affecting", "R3-21: cursor-[grab] must classify as interaction-affecting");

      const r321SassPseudo = [
        "diff --git a/src/a.sass b/src/a.sass",
        "+++ b/src/a.sass",
        "@@ -1 +1 @@",
        "+button:hover",
      ].join("\n");
      const r321SassPseudoRes = classifyVisualDiff(r321SassPseudo);
      assert.equal(r321SassPseudoRes.bucket, "logic-only", "R3-21: .sass +button:hover selector must not parse button as CSS property");
      assert.deepEqual(r321SassPseudoRes.evidence.cssPropertyHits, []);

      const r321SassProp = [
        "diff --git a/src/a.sass b/src/a.sass",
        "+++ b/src/a.sass",
        "@@ -1 +1,2 @@",
        "+button:hover",
        "+  color: red",
      ].join("\n");
      const r321SassPropRes = classifyVisualDiff(r321SassProp);
      assert.equal(r321SassPropRes.bucket, "appearance-only", "R3-21 control: .sass property declaration stays appearance-only");
      assert.deepEqual(r321SassPropRes.evidence.cssPropertyHits[0]?.properties, ["color"]);
    }

    // R4-01..R4-05, R4-07: Round 4 regressions + clean controls
    {
      // R4-01: Destructured and typed single-line arrow style callbacks
      for (const line of [
        '+const Box = styled("div")(({ theme }) => ({ pointerEvents: "none" }));',
        '+const useStyles = makeStyles(({ palette }) => ({ root: { pointerEvents: "none" } }));',
        '+const Box2 = styled.div((p: { open: boolean }) => ({ pointerEvents: "none" }));',
      ]) {
        const diff = `diff --git a/src/A.tsx b/src/A.tsx\n+++ b/src/A.tsx\n@@ -1 +1 @@\n${line}`;
        assert.equal(classifyVisualDiff(diff).bucket, "interaction-affecting", `R4-01: must classify ${line} as interaction-affecting`);
      }

      const r401Control = [
        "diff --git a/src/A.tsx b/src/A.tsx",
        "+++ b/src/A.tsx",
        "@@ -1 +1 @@",
        '-const Box = styled("div")(({ theme }) => ({ color: "red", pointerEvents: "none" }));',
        '+const Box = styled("div")(({ theme }) => ({ color: "blue", pointerEvents: "none" }));',
      ].join("\n");
      assert.equal(classifyVisualDiff(r401Control).bucket, "appearance-only", "R4-01 control: unchanged pointerEvents on color-edited arrow style callback stays appearance-only");

      // R4-02: Balanced inline style extraction without trailing attr leakage & multiple inline styles on one line
      const r402JsxControl = [
        "diff --git a/src/A.tsx b/src/A.tsx",
        "+++ b/src/A.tsx",
        "@@ -1 +1 @@",
        '-export const B = () => <button type="button" style={{ cursor: "pointer" }} className="bg-red-500">Go</button>;',
        '+export const B = () => <button type="button" style={{ cursor: "pointer" }} className="bg-blue-500">Go</button>;',
      ].join("\n");
      assert.equal(classifyVisualDiff(r402JsxControl).bucket, "appearance-only", "R4-02 control: trailing className edit must not break symmetric diffing on unchanged JSX cursor");

      const r402VueControl = [
        "diff --git a/src/A.vue b/src/A.vue",
        "+++ b/src/A.vue",
        "@@ -1 +1 @@",
        '-<div :style="{ cursor: \'pointer\' }" class="bg-red-500" />',
        '+<div :style="{ cursor: \'pointer\' }" class="bg-blue-500" />',
      ].join("\n");
      assert.equal(classifyVisualDiff(r402VueControl).bucket, "appearance-only", "R4-02 control: trailing class edit must not break symmetric diffing on unchanged Vue :style cursor");

      const r402MultiInline = [
        "diff --git a/src/A.tsx b/src/A.tsx",
        "+++ b/src/A.tsx",
        "@@ -1 +1 @@",
        '+export const M = () => <div style={{ color: "red" }}><span style={{ pointerEvents: "none" }} /></div>;',
      ].join("\n");
      assert.equal(classifyVisualDiff(r402MultiInline).bucket, "interaction-affecting", "R4-02: second inline style={{ pointerEvents: 'none' }} on same line must not be swallowed");

      const r402MultilineClose = [
        "diff --git a/src/A.tsx b/src/A.tsx",
        "+++ b/src/A.tsx",
        "@@ -1,2 +1,2 @@",
        " <button style={{",
        '-  cursor: "pointer" }} className="bg-red-500">',
        '+  cursor: "pointer" }} className="bg-blue-500">',
      ].join("\n");
      assert.equal(classifyVisualDiff(r402MultilineClose).bucket, "appearance-only", "R4-02 control: multi-line style={{ closing line with trailing className change stays appearance-only");

      // R4-03: Linear O(N) angle scanning on repeated unclosed <A< tokens + JSX control
      for (const payload of [
        `+const x = ${" <A<".repeat(10000)}`,
        `+const x = ${" <A<".repeat(10000)}>`,
        `+const x = ${'<A< \\" '.repeat(5000)}>`,
      ]) {
        const tAng0 = performance.now();
        classifyVisualDiff(`diff --git a/src/B.tsx b/src/B.tsx\n+++ b/src/B.tsx\n@@ -1 +1 @@\n${payload}`);
        assert.ok(performance.now() - tAng0 < budgetMs(5000), "R4-03: repeated unclosed <A< tokens must scan linearly (<5000ms)");
      }
      assert.equal(
        classifyVisualDiff("diff --git a/src/A.tsx b/src/A.tsx\n+++ b/src/A.tsx\n@@ -1 +1 @@\n+<div /><span disabled />").bucket,
        "interaction-affecting",
        "R4-03 control: adjacent tag after /> must still detect disabled attribute"
      );
      assert.equal(
        classifyVisualDiff("diff --git a/src/A.tsx b/src/A.tsx\n+++ b/src/A.tsx\n@@ -1 +1 @@\n+const f = <Array<string>>(x) => x;").bucket,
        "logic-only",
        "R4-03 control: TS generic arrow <Array<string>>(x) => x remains logic-only"
      );

      // R4-04: Multi-line TS generics on styled.*<{...}>`...` and css<{...}>({...})
      const r404Tpl = [
        "diff --git a/src/A.tsx b/src/A.tsx",
        "+++ b/src/A.tsx",
        "@@ -1 +1,5 @@",
        "+const B = styled.button<{",
        "+  onClick: () => void;",
        "+}>`",
        "+  &:disabled { pointer-events: none; }",
        "+`;",
      ].join("\n");
      assert.equal(classifyVisualDiff(r404Tpl).bucket, "interaction-affecting", "R4-04: multi-line TS generic on styled.button<{...}>`...` must classify as interaction-affecting");

      const r404Call = [
        "diff --git a/src/A.tsx b/src/A.tsx",
        "+++ b/src/A.tsx",
        "@@ -1 +1,5 @@",
        "+const C = css<{",
        "+  a: number;",
        "+}>({",
        '+  pointerEvents: "none",',
        "+});",
      ].join("\n");
      assert.equal(classifyVisualDiff(r404Call).bucket, "interaction-affecting", "R4-04: multi-line TS generic on css<{...}>({...}) must classify as interaction-affecting");

      const r404Control = [
        "diff --git a/src/A.tsx b/src/A.tsx",
        "+++ b/src/A.tsx",
        "@@ -1 +1,5 @@",
        "+const B = styled.button<{",
        "+  items: Array<string>;",
        "+}>`",
        "+  color: red;",
        "+`;",
      ].join("\n");
      assert.equal(classifyVisualDiff(r404Control).bucket, "appearance-only", "R4-04 control: multi-line TS generic with appearance-only CSS stays appearance-only");

      const r404AbortControl = [
        "diff --git a/src/A.tsx b/src/A.tsx",
        "+++ b/src/A.tsx",
        "@@ -1 +1,3 @@",
        '+const s = "css < 10";',
        "+const ok = css <",
        "+  maxCount;",
      ].join("\n");
      assert.equal(classifyVisualDiff(r404AbortControl).bucket, "logic-only", "R4-04 control: comparison and string literal < stay logic-only");

      // R4-05: Nested ${`https://...`} URLs & CSS /* ... */ comments on single-line styled.*`...`
      const r405UrlLeak = [
        "diff --git a/src/M.tsx b/src/M.tsx",
        "+++ b/src/M.tsx",
        "@@ -1 +1,4 @@",
        "+const B = styled.div`background: url(${`https://a.com`});`;",
        "+const e = `",
        "+  .n { position: fixed; }",
        "+`;",
      ].join("\n");
      const r405UrlRes = classifyVisualDiff(r405UrlLeak);
      assert.equal(r405UrlRes.bucket, "appearance-only", "R4-05: nested ${`https://...`} inside styled.div must not leak CSS mode to subsequent JS");
      assert.deepEqual(r405UrlRes.evidence.interactionProperties, []);

      const r405LeadComment = [
        "diff --git a/src/A.tsx b/src/A.tsx",
        "+++ b/src/A.tsx",
        "@@ -1 +1 @@",
        "+const B = styled.div`/* c */ pointer-events: none;`;",
      ].join("\n");
      assert.equal(classifyVisualDiff(r405LeadComment).bucket, "interaction-affecting", "R4-05: leading CSS comment inside single-line styled.div must be stripped before parsing");

      const r405CommentFalsePos = [
        "diff --git a/src/A.tsx b/src/A.tsx",
        "+++ b/src/A.tsx",
        "@@ -1 +1 @@",
        "+const B = styled.div`color: red; /*; pointer-events: none; */`;",
      ].join("\n");
      assert.equal(classifyVisualDiff(r405CommentFalsePos).bucket, "appearance-only", "R4-05 control: semicolon-split CSS comment inside single-line styled.div must not false-positive");

      // R4-07: Continue past unbalanced < comparisons (`style < 10`, `css < 10`)
      const r407Ve = [
        "diff --git a/src/a.css.ts b/src/a.css.ts",
        "+++ b/src/a.css.ts",
        "@@ -1 +1 @@",
        '+const ok = style < 10; export const b = style({ pointerEvents: "none" });',
      ].join("\n");
      assert.equal(classifyVisualDiff(r407Ve).bucket, "interaction-affecting", "R4-07: unbalanced style < 10 must not abort style(...) detection later on the line");

      const r407Css = [
        "diff --git a/src/A.tsx b/src/A.tsx",
        "+++ b/src/A.tsx",
        "@@ -1 +1 @@",
        "+const ok = css < 10; const B = styled.div`pointer-events: none;`;",
      ].join("\n");
      assert.equal(classifyVisualDiff(r407Css).bucket, "interaction-affecting", "R4-07: unbalanced css < 10 must not abort styled.div`...` detection later on the line");

      const r407Control = [
        "diff --git a/src/a.css.ts b/src/a.css.ts",
        "+++ b/src/a.css.ts",
        "@@ -1 +1 @@",
        "+const ok = style < 10; const x = 20;",
      ].join("\n");
      assert.equal(classifyVisualDiff(r407Control).bucket, "logic-only", "R4-07 control: plain comparison style < 10 without style call stays logic-only");

      const r407Perf = `+const ok = ${"style < 10 && css < 10 && ".repeat(5000)}a > b;`;
      const t407 = performance.now();
      classifyVisualDiff(`diff --git a/src/a.css.ts b/src/a.css.ts\n+++ b/src/a.css.ts\n@@ -1 +1 @@\n${r407Perf}`);
      assert.ok(performance.now() - t407 < budgetMs(5000), "R4-07: repeated < comparisons must stay linear (<5000ms)");
    }

    // R5-01..R5-11, R5-15..R5-17: Round 5 regressions + clean controls
    {
      const mkDiff = (file, lines) => `diff --git a/${file} b/${file}\n+++ b/${file}\n@@ -1 +1 @@\n${lines}`;

      // R5-01: TS return types on arrow style callbacks, single-line block-body return {...}, and Prettier-wrapped multi-line calls
      for (const [label, line] of [
        ["TS return type on styled", '+const Box = styled("div")((): CSSObject => ({ pointerEvents: "none" }));'],
        ["TS return type on makeStyles", '+const useStyles = makeStyles<{ a: number }>((t): CSSObject => ({ root: { pointerEvents: "none" } }));'],
        ["Single-line block-body arrow", '+const Box2 = styled("div")((t) => { return { pointerEvents: "none" }; });'],
        ["Multi-line Prettier-wrapped arrow", '+const Box3 = styled("div")(\n+  ({ theme }) => ({\n+    pointerEvents: "none",\n+  })\n+);'],
        ["Multi-line Prettier globalStyle", '+globalStyle(\n+  "body",\n+  {\n+    pointerEvents: "none",\n+  }\n+);'],
      ]) {
        assert.equal(classifyVisualDiff(mkDiff("src/A.tsx", line)).bucket, "interaction-affecting", `R5-01 (${label}): must classify as interaction-affecting`);
      }
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", '+const Box = styled("div")((t) => {\n+  const helper = () => ({ position: "top" });\n+  return { color: "red" };\n+});')).bucket,
        "appearance-only",
        "R5-01 control: nested helper return with appearance-only return object stays appearance-only"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", '+const Box = styled("div")(\n+  helper({ position: "top" })\n+);')).bucket,
        "logic-only",
        "R5-01 control: non-style-object helper call inside Prettier-wrapped styled() stays logic-only"
      );

      // R5-02: Ignore ` and ${ inside CSS /* ... */ comments on opening line and inside styled templates
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+const B = styled.div`/* ` */ pointer-events: none;`;")).bucket,
        "interaction-affecting",
        "R5-02: backtick inside CSS comment on opening styled.* line must not truncate template"
      );
      const r502Leak = classifyVisualDiff(mkDiff("src/A.tsx", '+const B = styled.div`/* ${ */ color: red;`;\n+const cfg = { position: "top" };'));
      assert.equal(r502Leak.bucket, "appearance-only", "R5-02: ${ inside CSS comment must not leak inStyledTemplate onto following JS");
      assert.deepEqual(r502Leak.evidence.interactionProperties, []);
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", '+const B = styled.div`content: "/*"; pointer-events: none;`;')).bucket,
        "interaction-affecting",
        "R5-02 control: /* inside CSS double-quoted string must not swallow following declaration"
      );

      // R5-03: Arrow-callback sx={...} and css={...} props (single-line & multi-line)
      for (const line of [
        '+<Box sx={(t) => ({ pointerEvents: "none" })} />',
        '+<div css={(t) => ({ pointerEvents: "none" })} />',
        '+<Box sx={(t): SystemStyleObject<Theme> => ({ pointerEvents: "none" })} />',
        '+<Box sx={(t) => { return { pointerEvents: "none" }; }} />',
        '+<Box\n+  sx={(t) => ({\n+    pointerEvents: "none",\n+  })}\n+/>',
      ]) {
        assert.equal(classifyVisualDiff(mkDiff("src/A.tsx", line)).bucket, "interaction-affecting", `R5-03: must classify ${line} as interaction-affecting`);
      }
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", '-<Box sx={(t) => ({ color: "red", pointerEvents: "none" })} />\n+<Box sx={(t) => ({ color: "blue", pointerEvents: "none" })} />')).bucket,
        "appearance-only",
        "R5-03 control: unchanged pointerEvents in arrow sx stays appearance-only"
      );

      // R5-04: Cap opening/closing style object brace depth + stepJsStringOrTpl in countBraceDelta
      {
        // The added onClick handler is itself interaction-affecting (audit r13-7); the pointerEvents in its body must not be.
        const r = classifyVisualDiff(mkDiff("src/A.tsx", '+<div style={{ color: "red" }} onClick={() => {\n+  const cfg = { pointerEvents: "none" };\n+}} />'));
        assert.ok(
          r.interactionAffectingReasons.length > 0 && r.interactionAffectingReasons.every((x) => /'on:click'/.test(x)),
          `R5-04: trailing onClick arrow { after style={{...}} must not leak objStyleModeForLine: ${JSON.stringify(r.interactionAffectingReasons)}`
        );
      }
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", '+const Box = css({ color: "red" }); function f() {\n+  const cfg = { pointerEvents: "none" };\n+}')).bucket,
        "appearance-only",
        "R5-04: trailing function f() { after css({...}) must not leak objStyleModeForLine"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", ' const A = css({\n+  color: "red" }); function f() {\n+  const cfg = { pointerEvents: "none" };\n+}')).bucket,
        "appearance-only",
        "R5-04 control: trailing function f() { on closing line of multi-line css({ must not leak"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", '+const Box = css({\n+  content: `${`}`}`,\n+  pointerEvents: "none",\n+});')).bucket,
        "interaction-affecting",
        "R5-04: nested ${`}`} template inside css({ must keep inStyleCallObjDepth > 0"
      );

      // R5-05: Closing line of open multi-line style object followed by later inline/call span on same line
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", ' <div style={{\n+  pointerEvents: "none" }} sx={{ color: "blue" }} />')).bucket,
        "interaction-affecting",
        "R5-05: continuing style={{ prefix before }} sx={{...}} must be extracted"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", ' const A = css({\n+  pointerEvents: "none" }); const B = css({ color: "blue" });')).bucket,
        "interaction-affecting",
        "R5-05: continuing css({ prefix before }); css({ must be extracted"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", ' <div style={{\n-  cursor: "pointer" }} sx={{ color: "red" }} />\n+  cursor: "pointer" }} sx={{ color: "blue" }} />')).bucket,
        "appearance-only",
        "R5-05 control: unchanged cursor before }} sx={{ stays appearance-only"
      );

      // R5-06: styled<T>(Comp)`...`, newline after > before `/(, and leading comparison < before genericHead<
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+const B = styled<{ theme: any }>(Comp)`pointer-events: none;`;")).bucket,
        "interaction-affecting",
        "R5-06: styled<...>(Comp)`...` must skip (Comp) and extract CSS"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", '+const B = styled<{ theme: any }>(Comp)({ pointerEvents: "none" });')).bucket,
        "interaction-affecting",
        "R5-06: styled<...>(Comp)({...}) must skip (Comp) and extract JS style object"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+const B = styled.button<{\n+  open: boolean;\n+}>\n+`pointer-events: none;`;")).bucket,
        "interaction-affecting",
        "R5-06: newline between }> and ` must preserve styled template detection"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+const ok = css < 10 && styled.button<{\n+  a: number;\n+}>\n+`pointer-events: none;`;")).bucket,
        "interaction-affecting",
        "R5-06: earlier css < 10 comparison must not pollute angleDepth of styled.button<{"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+const ok = css < 10 && styled.button<{\n+  a: number;\n+}>\n+`color: red;`;")).bucket,
        "appearance-only",
        "R5-06 control: appearance-only CSS after css < 10 && styled.button<{...}> stays appearance-only"
      );

      // R5-07: url("...") quotes before urlDepth, outer CSS vs inner JS tplStack, and cssModeForLine gated on !inStyledExpr
      assert.equal(
        classifyVisualDiff(mkDiff("src/a.css", '+.a { background: url("a)b /*"); }\n+.b { pointer-events: none; }')).bucket,
        "interaction-affecting",
        "R5-07: ) /* inside quoted url() must not trigger block comment"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/a.css", '+.a { background: url("foo("); /*; pointer-events: none; */ }\n+.b { color: red; }')).bucket,
        "appearance-only",
        "R5-07 control: ( inside quoted url() must not keep urlDepth>0 across trailing comment"
      );
      const r507Url = classifyVisualDiff(
        mkDiff("src/A.tsx", '+const B = styled.div`\n+  background: url(${(p) => `prefix\n+  https://example.com`});\n+`;\n+const cfg = { position: "top" };')
      );
      assert.equal(r507Url.bucket, "appearance-only", "R5-07: multi-line nested JS template with https:// must not strip closing ` at //");
      assert.deepEqual(r507Url.evidence.interactionProperties, []);
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", '+const B = styled.div`\n+  ${(p) => {\n+    const cfg = { position: "top" };\n+    return p.ok ? "color: red;" : "";\n+  }}\n+`;')).bucket,
        "logic-only",
        "R5-07: JS object inside multi-line ${...} expression must not parse as CSS"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+const B = styled.div`\n+  color: ${(p) =>\n+    p.c}; pointer-events: none;\n+`;")).bucket,
        "interaction-affecting",
        "R5-07 control: CSS declaration after closing } of multi-line ${...} still extracts"
      );

      // R5-08: Multiple single-line styled.* templates on the same line
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+const A = styled.div`color: red;`; const B = styled.div`pointer-events: none;`;")).bucket,
        "interaction-affecting",
        "R5-08: second single-line styled.* on the same line must be parsed"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+const A = styled.div`/* ` */ color: red;`; const B = styled.div`pointer-events: none;`;")).bucket,
        "interaction-affecting",
        "R5-08: second styled.* after first with CSS comment backtick must be parsed"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+const A = styled.div`color: red;`; const B = styled.div`opacity: 0.5;`;")).bucket,
        "appearance-only",
        "R5-08 control: multiple appearance-only styled.* on one line stay appearance-only"
      );

      // R5-09: Strings/templates skipped, no break on unclosed (, and no pairing < across ;/exprs
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", '+const s = "styled("; const B = styled.div`pointer-events: none;`;')).bucket,
        "interaction-affecting",
        "R5-09: styled( inside string literal must not abort styled.div on same line"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/a.css.ts", '+const s = "styled("; const b = style({ pointerEvents: "none" });')).bucket,
        "interaction-affecting",
        "R5-09: styled( inside string literal must not abort style() on same line"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+const ok = css < 10; const B = styled.div`pointer-events: none;`; const z = x > 0;")).bucket,
        "interaction-affecting",
        "R5-09: css < 10 ; ... x > 0 must not skip intervening styled.div`"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/a.css.ts", '+const ok = style < 10; const b = style({ pointerEvents: "none" }); const z = x > 0;')).bucket,
        "interaction-affecting",
        "R5-09: style < 10 ; ... x > 0 must not skip intervening style()"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+const ok = fn(css < 10, styled.div`pointer-events: none;`, x > 0);")).bucket,
        "interaction-affecting",
        "R5-09 control: comparison inside call args must not swallow styled.div"
      );

      // R5-10: Skip JS regex literals in stripLineComments when !isCssMode
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", '+const clean = s.replace(/[/*]/g, "");\n+export const B = () => <button disabled>Go</button>;')).bucket,
        "interaction-affecting",
        "R5-10: /* inside JS regex literal /[/*]/g must not enter block comment"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", '+const x = a / b; /* comment */\n+export const B = () => <button disabled>Go</button>;')).bucket,
        "interaction-affecting",
        "R5-10 control: division a / b followed by real /* comment */ keeps comment stripped"
      );
      const t510 = performance.now();
      classifyVisualDiff(mkDiff("src/A.tsx", `+const x = ${"a = /[; ".repeat(10000)}`));
      assert.ok(performance.now() - t510 < budgetMs(5000), "R5-10: repeated unclosed /[ regex candidates must stay linear (<5000ms)");

      // R5-11: Exclude .tsx/.jsx from markup CSS semicolon mode so TS interface fields don't false-positive
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", '+interface ModalProps {\n+  position: ModalPosition;\n+  cursor: "pointer" | "default";\n+  top: Modal.Top;\n+}')).bucket,
        "logic-only",
        "R5-11: TS interface fields in .tsx must stay logic-only"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.vue", " <style>\n+  pointer-events: none;\n </style>")).bucket,
        "interaction-affecting",
        "R5-11 control: .vue <style> CSS declaration stays interaction-affecting"
      );

      // R5-15: Svelte style:prop={...} balanced braces & Vue :style="[..., {...}]" array elements
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.svelte", "-<div style:pointer-events={cond ? { a: 1 }.a : 'none'} />\n+<div style:pointer-events={cond ? { a: 1 }.a : 'auto'} />")).bucket,
        "interaction-affecting",
        "R5-15: Svelte style:prop={...} with nested {} must extract full expression"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.svelte", '-<div style:pointer-events={cond ? { a: 1 }.a : \'none\'} class="bg-red-500" />\n+<div style:pointer-events={cond ? { a: 1 }.a : \'none\'} class="bg-blue-500" />')).bucket,
        "appearance-only",
        "R5-15 control: unchanged Svelte style:pointer-events={...} stays appearance-only"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.vue", '+<div :style="[baseStyle, { pointerEvents: \'none\' }]" />')).bucket,
        "interaction-affecting",
        "R5-15: Vue :style array object element must classify as interaction-affecting"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.vue", '+<div\n+  :style="[\n+    baseStyle,\n+    {\n+      pointerEvents: \'none\',\n+    },\n+  ]"\n+/>')).bucket,
        "interaction-affecting",
        "R5-15: multi-line Vue :style array object element must classify as interaction-affecting"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.vue", '+<div :style="[getCfg({ position: \'top\' }), { color: \'red\' }]" />')).bucket,
        "appearance-only",
        "R5-15 control: helper call arg inside Vue :style array does not false-positive"
      );

      // R5-16: Skip TS generic arrow declarations (<T = string>(x: T) => x) in hasStructuralMarkupTagDiff
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+const fn = <T = string>(x: T) => x;")).bucket,
        "logic-only",
        "R5-16: TS generic arrow <T = string>(x: T) => x must stay logic-only"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+const fn = <T, U>(x: T, y: U) => x;")).bucket,
        "logic-only",
        "R5-16: TS generic arrow <T, U>(x: T, y: U) => x must stay logic-only"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+const el = <Modal>(Hi)</Modal>;")).bucket,
        "appearance-only",
        "R5-16 control: JSX component with parenthesized child <Modal>(Hi)</Modal> stays appearance-only"
      );

      // R5-17: O(N) precomputed quoted ranges in findTokenRefsOnLine & no duplicate helperRe inside attrHeadRe {...}
      const t517 = performance.now();
      classifyVisualDiff(mkDiff("src/A.tsx", `+const x = ${"{colors.map} ".repeat(40000)}`));
      assert.ok(performance.now() - t517 < budgetMs(5000), "R5-17: 40k unquoted {colors.map} matches must stay linear (<5000ms)");
      const r517Tw = classifyVisualDiff(mkDiff("src/A.tsx", '+<div className={cn("fixed")} />'));
      assert.equal(r517Tw.evidence.interactionProperties.length, 1, "R5-17: className={cn('fixed')} must emit exactly 1 interactionProperties entry");
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.vue", '+<div :class="cn(\'fixed\')" />')).evidence.interactionProperties.length,
        1,
        "R5-17 control: Vue :class=\"cn('fixed')\" still detects fixed once"
      );
    }

    // R6-02..R6-10, R6-13..R6-17: Round 6 regressions, controls & linear O(N) perf bounds
    {
      const mkDiff = (file, lines) => `diff --git a/${file} b/${file}\n+++ b/${file}\n@@ -1 +1 @@\n${lines}`;

      // R6-02: No .trim() offset shift on indented style calls, generics, sx, Vue :style, and masked prefixes
      for (const [label, file, diffBody] of [
        ["indented styled arrow", "src/A.tsx", '+  const Box = styled("div")(\n+    ({ theme }) => ({ pointerEvents: "none" })\n+  );'],
        ["indented generic call", "src/A.tsx", '+  const Box = styled.button<\n+    { a: number }\n+  >({ pointerEvents: "none" });'],
        ["indented sx arrow", "src/A.tsx", '+  <Box\n+    sx={\n+      (t) => ({ pointerEvents: "none" })\n+    }\n+  />'],
        ["indented Vue :style array", "src/A.vue", "+  <div\n+    :style=\"[\n+      baseStyle, { pointerEvents: 'none' }\n+    ]\"\n+  />"],
        ["indented masked string before styled", "src/A.tsx", '+          const x = "123456789012345";styled("div")({ pointerEvents: "none" });'],
      ]) {
        assert.equal(classifyVisualDiff(mkDiff(file, diffBody)).bucket, "interaction-affecting", `R6-02 (${label})`);
      }

      // R6-03: Linear O(N) guarantees across all 4 single-line DoS vectors
      for (const [label, file, payload] of [
        ["5k styled.div`a`", "src/A.tsx", `+const x = ${"styled.div`a`;".repeat(5000)}`],
        ["5k styled.div`/**/`", "src/A.tsx", `+const x = ${"styled.div`/**/`;".repeat(5000)}`],
        ["5k styled.div`/* ` */`", "src/A.tsx", `+const x = ${"styled.div`/* ` */`;".repeat(5000)}`],
        ["5k unclosed styled(", "src/A.tsx", `+const x = ${"styled(a ".repeat(5000)}`],
        ["5k unclosed sx={t=>", "src/A.tsx", `+const x = ${"sx={t=>".repeat(5000)}`],
        ["5k unclosed style={a", "src/A.tsx", `+const x = ${"style={a ".repeat(5000)}`],
        ["5k unclosed Vue :style=\"{", "src/A.vue", `+const x = ${'<div :style="{'.repeat(5000)}`],
        ["10k className={a} + cn(b)", "src/A.tsx", `+const x = ${"<div className={a} /> cn(b) ".repeat(10000)}`],
        ["5k unclosed regex in className={", "src/A.tsx", `+const x = ${"<div className={a = /[; } /> ".repeat(5000)}`],
      ]) {
        const t0 = performance.now();
        classifyVisualDiff(mkDiff(file, payload));
        assert.ok(performance.now() - t0 < budgetMs(5000), `R6-03 (${label}) must finish in <5000ms`);
      }

      // R6-04: Exit CSS comment mode at root ` and </style> mid-line
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", '+const A = styled.div`\n+  color: red;\n+`; const clean = s.replace(/[/*]/g, "");\n+export const B = () => <button disabled>Go</button>;')).bucket,
        "interaction-affecting",
        "R6-04: regex /[/*]/g after multi-line styled template close must not enter block comment"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+const A = styled.div`\n+  color: red;\n+`; const s = `/*`;\n+const B = styled.div`pointer-events: none;`;")).bucket,
        "interaction-affecting",
        "R6-04: template `/*` after multi-line styled template close must not enter block comment"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.vue", "+<style>\n+.a { color: red; }\n+</style><script>const r = /[/*]/;\n+const B = styled.div`pointer-events: none;`;</script>")).bucket,
        "interaction-affecting",
        "R6-04: regex /[/*]/ after </style> mid-line close must not enter block comment"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.vue", "+<style>\n+.a { color: red; }\n+</style><div disabled />")).bucket,
        "interaction-affecting",
        "R6-04 control: markup attribute after mid-line </style> close still detected"
      );

      // R6-05: Unify savedCssQuote & carry cssQuote across lines inside styled.* templates
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", '+const B = styled.div`\n+  content: "${(p) =>\n+    p.x} /*";\n+  pointer-events: none;\n+`;')).bucket,
        "interaction-affecting",
        "R6-05: CSS double quote restored after multi-line ${...} prevents /* comment leak"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+const B = styled.div`\n+  content: '${(p) =>\n+    p.x} `';\n+  pointer-events: none;\n+`;")).bucket,
        "interaction-affecting",
        "R6-05: CSS single quote restored after multi-line ${...} prevents backtick close"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", '+const B = styled.div`\n+  content: "line1\n+  ` /*";\n+  pointer-events: none;\n+`;')).bucket,
        "interaction-affecting",
        "R6-05: multi-line CSS quote without ${...} carries across lines"
      );

      // R6-06: Multi-arg & array-first style calls (single-line and multi-line)
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", '+const B = styled("div")({ color: "red" }, { pointerEvents: "none" });')).bucket,
        "interaction-affecting",
        "R6-06: second object arg in styled('div')({ ... }, { ... }) must be extracted"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", '+const B = styled("div")(\n+  ({ theme }) => ({ color: "red" }),\n+  ({ disabled }) => ({ pointerEvents: "none" })\n+);')).bucket,
        "interaction-affecting",
        "R6-06: pendingStyleCallParen stays active for second callback arg"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", '+const B = styled("div")([{ pointerEvents: "none" }, base]);')).bucket,
        "interaction-affecting",
        "R6-06: array-first styled('div')([{ ... }, base]) must be extracted"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/a.css.ts", '+export const s = style([{ pointerEvents: "none" }, base]);')).bucket,
        "interaction-affecting",
        "R6-06: Vanilla Extract style([{ ... }, base]) must be extracted"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/a.css.ts", '+export const s = style([\n+  base,\n+  {\n+    pointerEvents: "none",\n+  }\n+]);')).bucket,
        "interaction-affecting",
        "R6-06: multi-line Vanilla Extract style([base, { ... }]) must be extracted"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", '+const B = styled("div")(\n+  ({ theme }) => ({ color: "red" }),\n+  helper({ position: "top" })\n+);')).bucket,
        "appearance-only",
        "R6-06 control: helper call arg after callback inside multi-arg styled() stays appearance-only"
      );

      // R6-07: Vue :style multi-line helper call arg must not leak objStyleModeForLine
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.vue", "+<div :style=\"[\n+  getCfg({\n+    position: 'top',\n+  }),\n+  { color: 'red' }\n+]\" />")).bucket,
        "appearance-only",
        "R6-07: multi-line getCfg({ position: 'top' }) inside Vue :style array stays appearance-only"
      );

      // R6-08: Explicit skipSelfAtStart lets column-0 styled.button<{ abort previous comparison <
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+const ok = css < 10 + 1\n+styled.button<{\n+  open: boolean;\n+}>`pointer-events: none;`;")).bucket,
        "interaction-affecting",
        "R6-08: column-0 styled.button<{ after unbalanced comparison < must classify as interaction-affecting"
      );

      // R6-09: Bound inClassAttrBraceDepth & collect top-level strings outside helper spans on inClassAttr lines
      {
        // The added onClick handler is itself interaction-affecting (audit r13-7); the "hidden" string in its body must not be.
        const r = classifyVisualDiff(mkDiff("src/A.tsx", '+<button className={cn("bg-blue-500")} onClick={() => {\n+  const status = "hidden";\n+}} />'));
        assert.ok(
          r.interactionAffectingReasons.length > 0 && r.interactionAffectingReasons.every((x) => /'on:click'/.test(x)),
          `R6-09: trailing onClick={() => { after className={...} must not leak inClassAttrBraceDepth: ${JSON.stringify(r.interactionAffectingReasons)}`
        );
      }
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", '+<div className={cn(\n+  clsx("bg-red-500"), "pointer-events-none",\n+)} />')).bucket,
        "interaction-affecting",
        "R6-09: sibling top-level string alongside clsx(...) inside multi-line className={ must be extracted"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", '+<div className={\n+  clsx("bg-red-500")} title="hidden" />')).bucket,
        "appearance-only",
        "R6-09 control: trailing attr after closing } of multi-line className={ must not false-positive"
      );

      // R6-10: Skip JS regex literals across delimiter/mask/template/JSX scanners
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+const r = /`/; const B = styled.div`pointer-events: none;`;")).bucket,
        "interaction-affecting",
        "R6-10: /`/ regex literal must not mask following styled.div template"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", '+<div className={s.replace(/}/, "") && "fixed"} />')).bucket,
        "interaction-affecting",
        "R6-10: /}/ regex literal inside className={...} must not close brace early"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", '+<Box sx={{ content: s.replace(/}/, ""), pointerEvents: "none" }} />')).bucket,
        "interaction-affecting",
        "R6-10: /}/ regex literal inside sx={{...}} must not close brace early"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", '+<button data-x={s.replace(/}/, "")} disabled />')).bucket,
        "interaction-affecting",
        "R6-10: /}/ regex literal inside JSX attr {...} must not drop disabled"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", '+const B = styled.div`\n+  content: "${(p) => p.s.replace(/`/, \'\')}";\n+  pointer-events: none;\n+`;')).bucket,
        "interaction-affecting",
        "R6-10: /`/ regex literal inside styled.div ${...} must not break template slicing"
      );

      // R6-13: TS <const T,>, interface call sigs, and multi-line return type arrows stay logic-only
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+const fn = <const T,>(x: T) => x;")).bucket,
        "logic-only",
        "R6-13: TS <const T,>(x: T) => x stays logic-only"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+interface I { <T>(x: T): void; }")).bucket,
        "logic-only",
        "R6-13: TS interface call signature <T>(x: T): void stays logic-only"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+const fn = <T = string>(x: T):\n+  Foo => x;")).bucket,
        "logic-only",
        "R6-13: TS multi-line return type generic arrow stays logic-only"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+const el = <Modal>(Hi): ok</Modal>;")).bucket,
        "appearance-only",
        "R6-13 control: JSX element with parenthesized child and colon remains appearance-only"
      );

      // R6-14: Vue :style array parenthesized ternary style objects
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.vue", "+<div :style=\"[(ok ? { pointerEvents: 'none' } : { color: 'red' })]\" />")).bucket,
        "interaction-affecting",
        "R6-14: parenthesized ternary inside Vue :style array must extract { pointerEvents: 'none' }"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.vue", "+<div :style=\"[(ok ? getCfg({ position: 'top' }) : { color: 'red' })]\" />")).bucket,
        "appearance-only",
        "R6-14 control: helper call inside parenthesized ternary still excluded"
      );

      // R6-15: Nested template literal in findTopLevelComma
      assert.equal(
        classifyVisualDiff(mkDiff("src/a.css.ts", '+globalStyle(`a ${`x, y`}`, { pointerEvents: "none" });')).bucket,
        "interaction-affecting",
        "R6-15: nested template comma inside globalStyle first arg must not break arg split"
      );

      // R6-16: Earliest template start on line (styled.* before <style jsx>)
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+const B = styled.div`pointer-events: none;`; const C = () => <style jsx>{`color: red;`}</style>;")).bucket,
        "interaction-affecting",
        "R6-16: earlier styled.div template must not be skipped when <style jsx> follows"
      );

      // R6-17: Strip leading UTF-8 BOM from diff text in parseUnifiedDiff
      assert.deepEqual(
        extractChangedFiles("\uFEFFdiff --git a/src/a.css b/src/a.css\nnew file mode 100644"),
        ["src/a.css"],
        "R6-17: BOM-prefixed diff --git line-1 header must parse file path"
      );
    }

    // R7-01..R7-11, R7-15, R7-16: Round 7 regressions, controls & linear O(N) perf bounds (<5000ms)
    {
      const mkDiff = (file, lines) => `diff --git a/${file} b/${file}\n+++ b/${file}\n@@ -1 +1 @@\n${lines}`;

      // R7-01: Linear O(N) in isTsGenericArrowAt / isTsReturnTypeOrCallSigAt
      for (const [label, payload] of [
        ["5k <A>(x): ", `+const x = ${"<A>(x): ".repeat(5000)}`],
        ["5k <A>(", `+const x = ${"<A>(".repeat(5000)}`],
        ["5k <A>(x): (", `+const x = ${"<A>(x): (".repeat(5000)}`],
        ["5k <A>(x): (<B>(y): )", `+const x = ${"<A>(x): (<B>(y): ".repeat(5000)}${")".repeat(5000)}`],
        ["5k <A>(x): </A>", `+const x = ${"<A>(x): ".repeat(5000)}</A>`],
      ]) {
        const t0 = performance.now();
        classifyVisualDiff(mkDiff("src/A.tsx", payload));
        assert.ok(performance.now() - t0 < budgetMs(5000), `R7-01 (${label}) must finish in <5000ms`);
      }
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", `+const x = ${"<A>(x): ".repeat(500)}<Modal>(Hi): ok</Modal>`)).bucket,
        "appearance-only",
        "R7-01 control: JSX <Modal>(Hi): ok</Modal> after TS generic arrows stays appearance-only"
      );

      // R7-02: Linear O(N) failed bracketed regex spans in stripLineComments & trySkipJsRegexFast
      for (const [label, payload] of [
        ['5k a = /[; + ]/"', `+const x = ${"a = /[; ".repeat(5000)}]/\"`],
        ['5k className = /[; + ]/"', `+const x = ${"<div className={a = /[; } /> ".repeat(5000)}]/\"`],
        ['5k styled(a = /[; + ]/"', `+const x = ${"styled(a = /[; ".repeat(5000)}]/\"`],
      ]) {
        const t0 = performance.now();
        classifyVisualDiff(mkDiff("src/A.tsx", payload));
        assert.ok(performance.now() - t0 < budgetMs(5000), `R7-02 (${label}) must finish in <5000ms`);
      }
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", '+const a = /[; ]/"; const b = /[/*]/; const c = <div className={"fixed"} />;')).bucket,
        "interaction-affecting",
        "R7-02 control: valid regex and JSX after failed bracketed regex still parse accurately"
      );

      // R7-03: CLI --diff <file> and --diff - decode UTF-16LE/BE via decodeSourceBytes and reject binary with exit 2
      const r703Dir = join(scratch, "r7-03");
      mkdirSync(r703Dir, { recursive: true });
      try {
        const utf16Diff = "diff --git a/src/Modal.css b/src/Modal.css\n+++ b/src/Modal.css\n@@ -1 +1 @@\n+.m { pointer-events: none; }\n";
        const u16LeBuf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(utf16Diff, "utf16le")]);
        const u16BeBuf = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(utf16Diff, "utf16le").swap16()]);
        const u16LePath = join(r703Dir, "le.diff");
        const u16BePath = join(r703Dir, "be.diff");
        const binPath = join(r703Dir, "bin.diff");
        writeFileSync(u16LePath, u16LeBuf);
        writeFileSync(u16BePath, u16BeBuf);
        writeFileSync(binPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]));

        const leRes = spawnSync(process.execPath, [selfScript, "--diff", u16LePath, "--json"], { encoding: "utf8" });
        assert.equal(leRes.status, 0, `R7-03 UTF-16LE --diff file failed: ${leRes.stderr}`);
        assert.equal(JSON.parse(leRes.stdout).bucket, "interaction-affecting");

        const beRes = spawnSync(process.execPath, [selfScript, "--diff", u16BePath, "--json"], { encoding: "utf8" });
        assert.equal(beRes.status, 0, `R7-03 UTF-16BE --diff file failed: ${beRes.stderr}`);
        assert.equal(JSON.parse(beRes.stdout).bucket, "interaction-affecting");

        const stdinRes = spawnSync(process.execPath, [selfScript, "--diff", "-", "--json"], { input: u16LeBuf });
        assert.equal(stdinRes.status, 0, `R7-03 UTF-16LE --diff - failed: ${stdinRes.stderr?.toString("utf8")}`);
        assert.equal(JSON.parse(stdinRes.stdout.toString("utf8")).bucket, "interaction-affecting");

        const binRes = spawnSync(process.execPath, [selfScript, "--diff", binPath, "--json"], { encoding: "utf8" });
        assert.equal(binRes.status, 2, "R7-03 binary --diff file must exit 2");
        const binStdinRes = spawnSync(process.execPath, [selfScript, "--diff", "-", "--json"], {
          input: Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04]),
        });
        assert.equal(binStdinRes.status, 2, "R7-03 binary --diff - must exit 2");
      } finally {
        rmSync(r703Dir, { recursive: true, force: true });
      }

      // R7-04: diff.mnemonicPrefix (i/w/c/o) normalization on diff --git, ---, and +++ headers
      const r704Unquoted = classifyVisualDiff(
        "diff --git i/.storybook/preview.css w/.storybook/preview.css\n--- i/.storybook/preview.css\n+++ w/.storybook/preview.css\n@@ -1 +1 @@\n+.sb { pointer-events: none; }"
      );
      assert.deepEqual(r704Unquoted.changedFiles, [".storybook/preview.css"], "R7-04: strip i/w mnemonic prefixes");
      assert.equal(r704Unquoted.bucket, "logic-only", "R7-04: normalized .storybook/ path must be ignored");
      assert.equal(r704Unquoted.evidence.ignoredFiles.length, 1);

      const r704Quoted = classifyVisualDiff(
        'diff --git "i/.storybook/a b.css" "w/.storybook/a b.css"\n--- "i/.storybook/a b.css"\n+++ "w/.storybook/a b.css"\n@@ -1 +1 @@\n+.sb { pointer-events: none; }'
      );
      assert.deepEqual(r704Quoted.changedFiles, [".storybook/a b.css"], "R7-04: quoted mnemonic prefixes must strip i/w");
      assert.equal(r704Quoted.bucket, "logic-only");
      assert.deepEqual(
        extractChangedFiles("diff --git c/src/a.css i/src/a.css\n--- c/src/a.css\n+++ i/src/a.css\n@@ -1 +1 @@\n+.a { color: red; }"),
        ["src/a.css"],
        "R7-04: c/ -> i/ cached mnemonic prefixes"
      );
      assert.deepEqual(
        extractChangedFiles("diff --git c/btn.css c/btn.css\n--- c/btn.css\n+++ c/btn.css\n@@ -1 +1 @@\n+.a { color: red; }"),
        ["c/btn.css"],
        "R7-04 control: --no-prefix path starting with c/ must not be stripped"
      );

      // R7-05: Nested selector / at-rule keys in extractCssDeclsFromJsStyleObjText
      for (const [label, file, line] of [
        ['css &:hover', "src/A.tsx", '+const s = css({ "&:hover": { cursor: "not-allowed" } });'],
        ['style selectors', "src/a.css.ts", '+export const s = style({ selectors: { "&:disabled": { pointerEvents: "none" } } });'],
        ['style @media', "src/a.css.ts", '+export const s = style({ "@media": { "(min-width: 768px)": { display: "none" } } });'],
        ['sx &:hover', "src/A.tsx", '+<Box sx={{ "&:hover": { pointerEvents: "none" } }} />'],
        ['sx computed breakpoint', "src/A.tsx", '+<Box sx={{ [theme.breakpoints.up("md")]: { display: "none" } }} />'],
      ]) {
        assert.equal(classifyVisualDiff(mkDiff(file, line)).bucket, "interaction-affecting", `R7-05 (${label})`);
      }
      const r705Control = classifyVisualDiff(mkDiff("src/a.css.ts", '+export const s = style({ "&:hover": { color: "red" } });'));
      assert.equal(r705Control.bucket, "appearance-only", "R7-05 control: nested color-only selector stays appearance-only");
      assert.deepEqual(r705Control.evidence.appearanceProperties, ["color"]);

      // R7-06: Single-line & multi-line Vue :class / v-bind:class JS expressions
      for (const [label, lines] of [
        ['single-line array', "+<div :class=\"['fixed', ok && 'z-50']\" />"],
        ['single-line object', "+<div :class=\"{ fixed: ok, 'z-50': ready }\" />"],
        ['multi-line array', "+<div\n+  :class=\"[\n+    ok && 'fixed z-50',\n+  ]\"\n+/>"],
        ['multi-line v-bind:class object', "+<div\n+  v-bind:class=\"{\n+    fixed: ok,\n+    'z-50': ready,\n+  }\"\n+/>"],
      ]) {
        assert.equal(classifyVisualDiff(mkDiff("src/A.vue", lines)).bucket, "interaction-affecting", `R7-06 (${label})`);
      }
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.vue", "+<div\n+  :class=\"[\n+    hidden,\n+  ]\"\n+/>")).bucket,
        "appearance-only",
        "R7-06 control: unquoted variable name in multi-line Vue :class stays appearance-only"
      );

      // R7-07: Multi-line StyleX conditional property edits
      assert.equal(
        classifyVisualDiff(
          mkDiff(
            "src/a.stylex.ts",
            ' const styles = stylex.create({\n   root: {\n     cursor: {\n-      default: "pointer",\n+      default: "not-allowed",\n     },\n   },\n });'
          )
        ).bucket,
        "interaction-affecting",
        "R7-07: multi-line StyleX cursor conditional edit must classify as interaction-affecting"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff(
            "src/a.stylex.ts",
            ' const styles = stylex.create({\n   root: {\n     cursor: {\n       "@media (hover: hover)": {\n-        default: "pointer",\n+        default: "not-allowed",\n       },\n     },\n   },\n });'
          )
        ).bucket,
        "interaction-affecting",
        "R7-07: nested @media inside multi-line StyleX cursor must classify as interaction-affecting"
      );
      const r707Color = classifyVisualDiff(
        mkDiff("src/a.stylex.ts", '   color: {\n-    default: "#111",\n+    default: "#222",\n   },')
      );
      assert.equal(r707Color.bucket, "appearance-only", "R7-07 control: StyleX conditional color stays appearance-only");
      assert.ok(r707Color.evidence.appearanceProperties.includes("color"));
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/a.stylex.ts", ' const styles = stylex.create({\n   left: {\n-    color: "red",\n+    color: "blue",\n   },\n });')
        ).bucket,
        "appearance-only",
        "R7-07 control: CSS edit inside style slot named left stays appearance-only"
      );

      // R7-08: Persistent lex state in advanceBraceDepthToZero for inline/call style objects
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", '+const A = css({\n+  content: `hello\n+  }`,\n+  pointerEvents: "none",\n+});')).bucket,
        "interaction-affecting",
        "R7-08: multi-line template containing } inside css({ must keep inStyleCallObjDepth > 0"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", '+<div style={{\n+  content: `hello\n+  }`,\n+  pointerEvents: "none",\n+}} />')).bucket,
        "interaction-affecting",
        "R7-08: multi-line template containing } inside style={{ must keep inInlineStyleObjDepth > 0"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", ' const A = css({\n+  content: `hello\n+  }`, pointerEvents: "none"\n });')).bucket,
        "interaction-affecting",
        "R7-08: property after closing template } on same line must still extract"
      );

      // R7-09: continuingOpenStyleObj extracts gaps/trailing props when nested spans exist
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", ' const A = css({\n+  "&:hover": css({ color: "red" }), pointerEvents: "none"\n });')).bucket,
        "interaction-affecting",
        "R7-09: trailing pointerEvents after nested css() span in continuingOpenStyleObj"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", ' const A = css({\n+  "&:hover": css({ color: "red" }), color: "blue" }); const cfg = { position: "top" };')).bucket,
        "appearance-only",
        "R7-09 control: trailing code after closing }); must not leak into style object"
      );

      // R7-10: Same-line <style>...</style> opening and closing preserves trailing markup
      const r710Res = classifyVisualDiff(mkDiff("src/A.vue", "+<style>.a { color: red; }</style><div disabled />"));
      assert.equal(r710Res.bucket, "interaction-affecting", "R7-10: trailing <div disabled /> after same-line <style>...</style>");
      assert.ok(r710Res.evidence.interactionProperties.some((p) => p.property === "disabled"));
      assert.ok(r710Res.evidence.appearanceProperties.includes("color"));
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.vue", '+<style>.a { color: red; }</style><div class="bg-blue-500" />')).bucket,
        "appearance-only",
        "R7-10 control: same-line <style>...</style> with appearance-only trailing div"
      );

      // R7-11: Non-JSX .ts/.js masking & TS <Type>expr type assertions
      for (const [label, file, line] of [
        ['ts string disabled button', "src/a.ts", '+const err = "Invalid <button disabled> state";'],
        ['ts string angle tag', "src/a.ts", '+const s = "See <user> docs";'],
        ['ts regex script tag', "src/a.ts", "+const re = /(<script>)/;"],
        ['ts angle type cast', "src/a.ts", "+const el = <HTMLElement>node;"],
        ['ts generic type cast', "src/a.ts", "+const el = <Record<string, unknown>>obj;"],
        ['ts union type cast', "src/a.ts", "+const el = <HTMLElement | null>node;"],
        ['tsx string disabled button', "src/a.tsx", '+const err = "Invalid <button disabled> state";'],
        ['tsx regex script tag', "src/a.tsx", "+const re = /(<script>)/;"],
      ]) {
        assert.equal(classifyVisualDiff(mkDiff(file, line)).bucket, "logic-only", `R7-11 (${label})`);
      }
      assert.equal(
        classifyVisualDiff(mkDiff("src/a.tsx", "+export const B = () => <div>It's <button disabled /></div>;")).bucket,
        "interaction-affecting",
        "R7-11 control: JSX apostrophe contraction must not mask following <button disabled />"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/a.js", "+export const B = () => <button disabled>Go</button>;")).bucket,
        "interaction-affecting",
        "R7-11 control: real JSX inside .js file remains interaction-affecting"
      );

      // R7-15: Multi-line template inside className={`...`} preserves prefix tokens before ${...}
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", '+<div className={`\n+  fixed ${ok ? "text-sm" : ""}\n+`} />')).bucket,
        "interaction-affecting",
        "R7-15: unquoted prefix token before ${...} in multi-line template className"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", '+<div className={`\n+  ${ok ? "text-sm" : ""} fixed\n+`} />')).bucket,
        "interaction-affecting",
        "R7-15 control: suffix token after ${...} in multi-line template className"
      );

      // R7-16: </style> inside CSS string does not exit <style> mode early
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.vue", ' <style>\n+  a { content: "</style>"; pointer-events: none; }\n </style>')).bucket,
        "interaction-affecting",
        'R7-16: content: "</style>" must not truncate style slice or exit <style> mode'
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.vue", ' <style>\n+  a { content: "</style>"; color: red; }\n </style>')).bucket,
        "appearance-only",
        'R7-16 control: appearance-only CSS with content: "</style>" stays appearance-only'
      );
    }

    // R8-01..R8-10, R8-17: Round 8 regressions, controls & linear O(N) perf bounds (<5000ms)
    {
      const mkDiff = (file, lines) => `diff --git a/${file} b/${file}\n+++ b/${file}\n@@ -1 +1 @@\n${lines}`;

      // R8-01: O(N) createTsReturnSigChecker rawSolver fallback & pre-indexed </Tag> map
      let tags20k = "+";
      for (let i = 0; i < 20_000; i++) tags20k += `<T${i}>(x): `;
      tags20k += "</Z>";
      for (const [label, file, payload] of [
        ["6k vue unquoted <A>(x): (", "src/A.vue", `+  " ${"<A>(x): (".repeat(6000)}"`],
        ["6k tsx multiline attr tail <A>(x): (", "src/A.tsx", `+<div title="\n+hello">${"<A>(x): (".repeat(6000)}`],
        ["20k distinct <Ti>(x): + </Z>", "src/A.tsx", tags20k],
      ]) {
        const t0 = performance.now();
        classifyVisualDiff(mkDiff(file, payload));
        assert.ok(performance.now() - t0 < budgetMs(5000), `R8-01 (${label}) must finish in <5000ms`);
      }

      // R8-02: extractTailwindClassTokens object-key advance & O(N) bound
      const r802Unfixed = classifyVisualDiff(mkDiff("src/A.tsx", "+<div className={{ unfixed: ok }} />"));
      assert.deepEqual(
        r802Unfixed.interactionAffectingReasons,
        [],
        "R8-02: object key 'unfixed' must not emit suffix utility 'fixed'"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+<div className={{ unfixed: ok, fixed: ready }} />")).interactionAffectingReasons.length,
        1,
        "R8-02 control: real key 'fixed' alongside 'unfixed' still triggers once"
      );
      const tR802 = performance.now();
      classifyVisualDiff(mkDiff("src/A.tsx", `+<div className={{ ${"a".repeat(20_000)}: 1 }} />`));
      assert.ok(performance.now() - tR802 < budgetMs(5000), "R8-02: 20k object key in className must finish in <5000ms");

      // R8-03: continuingOpenStyleObj preserves trailing props at depth >= 2
      assert.equal(
        classifyVisualDiff(
          mkDiff(
            "src/a.css.ts",
            ' export const s = style({\n   selectors: {\n     "&:hover": { color: "red" }\n+  }, pointerEvents: "none"\n });'
          )
        ).bucket,
        "interaction-affecting",
        "R8-03: Vanilla Extract depth-2 closing line keeps trailing pointerEvents"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff(
            "src/A.tsx",
            ' <Box sx={{\n   selectors: {\n     "&:hover": { color: "red" }\n+  }, pointerEvents: "none"\n }} />'
          )
        ).bucket,
        "interaction-affecting",
        "R8-03: JSX sx={{ depth-2 closing line keeps trailing pointerEvents"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff(
            "src/a.css.ts",
            ' export const s = style({\n   selectors: {\n     "&:hover": { color: "red" }\n+  }, color: "blue" }); const cfg = { position: "top" };'
          )
        ).bucket,
        "appearance-only",
        "R8-03 control: trailing code after outer closing }); remains excluded"
      );

      // R8-04: Object key `type: "button"` does not disable StyleX tracking; export interface stays excluded
      assert.equal(
        classifyVisualDiff(
          mkDiff(
            "src/a.stylex.ts",
            ' const s = stylex.create({\n   btn: {\n     type: "button",\n     cursor: {\n-      default: "pointer",\n+      default: "not-allowed",\n     },\n   },\n });'
          )
        ).bucket,
        "interaction-affecting",
        "R8-04: object property type: 'button' must not disable StyleX conditional tracking"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff(
            "src/a.stylex.ts",
            ' type Alias = string\n const s = stylex.create({\n   btn: {\n     cursor: {\n-      default: "pointer",\n+      default: "not-allowed",\n     },\n   },\n });'
          )
        ).bucket,
        "interaction-affecting",
        "R8-04: ASI type alias without semicolon must clear pendingTsType before stylex.create"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff(
            "src/a.stylex.ts",
            ' export interface Props {\n   cursor: {\n-    default: "pointer",\n+    default: "not-allowed",\n   };\n }'
          )
        ).bucket,
        "logic-only",
        "R8-04 control: export interface block remains excluded from StyleX tracking"
      );

      // R8-05: Multi-line JSX style={\n  {...}\n} and Vue :style="\n  {...}\n"
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", ' <div style={\n   {\n+    pointerEvents: "none"\n   }\n } />')).bucket,
        "interaction-affecting",
        "R8-05: multi-line JSX style={\\n  { ... }\\n} extracts pointerEvents"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.vue", " <div :style=\"\n   {\n+    pointerEvents: 'none'\n   }\n \" />")).bucket,
        "interaction-affecting",
        "R8-05: multi-line Vue :style=\"\\n  { ... }\\n\" extracts pointerEvents"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", ' <div style={\n   [\n     {\n+      color: "red"\n     }\n   ]\n } />')).bucket,
        "appearance-only",
        "R8-05 control: multi-line JSX style array with appearance prop stays appearance-only"
      );

      // R8-06: "return" string inside nested style object does not drop trailing props
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/a.css.ts", '+export const s = style({ "&:hover": { content: "return home", pointerEvents: "none" } });')
        ).bucket,
        "interaction-affecting",
        'R8-06: content: "return home" must not drop pointerEvents: "none"'
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/a.css.ts", '+export const s = style({ "&:hover": { content: "return home" } }); const cfg = { pointerEvents: "none" };')
        ).bucket,
        "appearance-only",
        'R8-06 control: trailing non-style code after content: "return home" stays excluded'
      );

      // R8-07: stripLineComments contraction guard strips {/* ... */} after apostrophes
      assert.equal(
        classifyVisualDiff(mkDiff("src/a.tsx", "+const B = () => <div>It's {/* <button disabled /> */}</div>;")).bucket,
        "appearance-only",
        "R8-07: contraction apostrophe before {/* <button disabled /> */} strips JSX comment"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/a.tsx", "+const B = () => <div>It's {/* safe */} <button disabled /></div>;")).bucket,
        "interaction-affecting",
        "R8-07 control: real <button disabled /> after stripped JSX comment still detected"
      );

      // R8-08: Same-line <style> url(https://...) and closing </script> scriptRanges masking
      const r808Style = classifyVisualDiff(
        mkDiff("src/A.vue", "+<style>.a { background: url(https://x.co/a); }</style><button disabled />")
      );
      assert.equal(r808Style.bucket, "interaction-affecting", "R8-08: same-line <style> url(https://...) must not strip </style><button disabled />");
      assert.ok(r808Style.evidence.appearanceProperties.includes("background"));
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.vue", ' <script>\n+const err = "Invalid <button disabled> state"; </script>')).bucket,
        "appearance-only",
        "R8-08: string literal on </script> closing line must not leak <button disabled>"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.vue", ' <script>\n+const err = "Invalid <button disabled> state"; </script><button disabled />')).bucket,
        "interaction-affecting",
        "R8-08 control: real <button disabled /> after </script> still detected"
      );

      // R8-09: TS keyword/chained casts, </T> in strings, and .ts/.tsx/.js style=/class= strings
      for (const [label, file, line] of [
        ["ts typeof cast", "src/a.ts", "+const x = <typeof foo>bar;"],
        ["ts keyof cast", "src/a.ts", "+const x = <keyof typeof foo>bar;"],
        ["ts readonly cast", "src/a.ts", "+const x = <readonly string[]>bar;"],
        ["ts chained cast", "src/a.ts", "+const el = <HTMLElement><unknown>node;"],
        ["ts chained generic cast", "src/a.ts", "+const el = <Record<string, unknown>><unknown>node;"],
        ["tsx </T> in string", "src/a.tsx", '+const fn = <T>(x: T): string => "</T>";'],
        ["tsx </T> in template", "src/a.tsx", "+const fn = <T>(x: T): string => `</T>`;"],
        ["ts style= string", "src/a.ts", '+const err = \'Invalid style="pointer-events: none"\';'],
        ["ts class= string", "src/a.ts", '+const err = \'Invalid class="fixed"\';'],
        ["ts var className", "src/a.ts", '+let className = "fixed";'],
        ["tsx style= string", "src/a.tsx", '+const err = \'Invalid style="pointer-events: none"\';'],
        ["tsx class= string", "src/a.tsx", '+const err = \'Invalid class="fixed"\';'],
        ["js class= string", "src/a.js", '+const err = \'Invalid class="fixed"\';'],
      ]) {
        assert.equal(classifyVisualDiff(mkDiff(file, line)).bucket, "logic-only", `R8-09 (${label})`);
      }
      assert.equal(
        classifyVisualDiff(mkDiff("src/a.tsx", "+const fn = <T>(x: T): JSX.Element => <T>{x}</T>;")).bucket,
        "appearance-only",
        "R8-09 control: real <T>{x}</T> remains appearance-only"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/a.ts", '+const cls = cn("fixed");')).bucket,
        "interaction-affecting",
        "R8-09 control: real cn('fixed') in .ts remains interaction-affecting"
      );

      // R8-10: React fragment close </> and open <>
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+export const F = () => <>hi</>;")).bucket,
        "appearance-only",
        "R8-10: inline React fragment <>hi</> classifies as appearance-only"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+export const F = () => (\n+  <>\n+    hi\n+  </>\n+);")).bucket,
        "appearance-only",
        "R8-10: multi-line React fragment <> and </> classify as appearance-only"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/a.ts", '+const s = "<>hi</>";')).bucket,
        "logic-only",
        "R8-10 control: <>hi</> inside .ts string remains logic-only"
      );

      // R8-17: Unquoted --no-prefix paths with spaces when ---/+++ absent
      assert.deepEqual(
        extractChangedFiles("diff --git src/a b.css src/a b.css\nnew file mode 100644"),
        ["src/a b.css"],
        "R8-17: unquoted --no-prefix path with spaces parses cleanly without ---/+++"
      );
      assert.deepEqual(
        extractChangedFiles("diff --git a/my file.css a/my file.css\nnew file mode 100644"),
        ["a/my file.css"],
        "R8-17 control: --no-prefix path starting with a/ preserves full path"
      );
    }

    // R9-01..R9-09, R9-14, R9-15: Round 9 regressions, controls & linear O(N) perf bounds (<= 5000ms)
    {
      const mkDiff = (file, lines) => `diff --git a/${file} b/${file}\n+++ b/${file}\n@@ -1 +1 @@\n${lines}`;

      // R9-01: O(N) findHtmlOpenTagEnd memoization in stripLineComments for unclosed <script / <style
      for (const [label, payload] of [
        ["10k unclosed <script ", `+${"<script ".repeat(10_000)}`],
        ["10k unclosed <style ", `+${"<style ".repeat(10_000)}`],
        ["10k <script a=\">\" ", `+${'<script a=">" '.repeat(10_000)}`],
      ]) {
        const t0 = performance.now();
        classifyVisualDiff(mkDiff("src/A.vue", payload));
        assert.ok(performance.now() - t0 <= budgetMs(5000), `R9-01 (${label}) must finish in <=5000ms`);
      }
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.vue", '+<script>const x = 1;</script><div class="bg-blue-500" />')).bucket,
        "appearance-only",
        "R9-01 control: closed <script>...</script> followed by appearance class stays appearance-only"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.vue", "+<style>.a { color: red; }</style><button disabled />")).bucket,
        "interaction-affecting",
        "R9-01 control: closed <style>...</style> followed by <button disabled /> stays interaction-affecting"
      );

      // R9-02: O(N) nested .ts <A <A ...>a>a in isTsTypeAssertionAt / hasStructuralMarkupTagDiff
      {
        const nestedTs = `+${"<A ".repeat(10_000)}${">a".repeat(10_000)}`;
        const t0 = performance.now();
        const res = classifyVisualDiff(mkDiff("src/a.ts", nestedTs));
        assert.ok(performance.now() - t0 <= budgetMs(5000), "R9-02: 10k nested <A in .ts must finish in <=5000ms");
        assert.equal(res.bucket, "logic-only", "R9-02: nested TS type assertion <A <A ...>a>a must classify as logic-only");
        assert.equal(
          classifyVisualDiff(mkDiff("src/a.ts", "+const el = <A x=1>hi</A>;")).bucket,
          "appearance-only",
          "R9-02 control: .ts tag with attribute-like = and closing tag stays appearance-only"
        );
      }

      // R9-03: Guard inStyleTag initialization from hunkContext against .tsx/.jsx comments and </style>
      assert.equal(
        classifyVisualDiff(
          "diff --git a/src/A.tsx b/src/A.tsx\n+++ b/src/A.tsx\n@@ -10,3 +10,3 @@ // <style>\n+return <div className=\"bg-blue-500\" />;"
        ).bucket,
        "appearance-only",
        "R9-03: .tsx hunk header with // <style> must not suppress JSX markup as raw CSS"
      );
      assert.equal(
        classifyVisualDiff(
          "diff --git a/src/A.jsx b/src/A.jsx\n+++ b/src/A.jsx\n@@ -10,3 +10,3 @@ // <style>\n+return <button disabled>Go</button>;"
        ).bucket,
        "interaction-affecting",
        "R9-03: .jsx hunk header with // <style> must still detect <button disabled>"
      );
      assert.equal(
        classifyVisualDiff(
          "diff --git a/src/A.vue b/src/A.vue\n+++ b/src/A.vue\n@@ -10,3 +10,3 @@ <style>.a{color:red}</style>\n+<button disabled>Go</button>"
        ).bucket,
        "interaction-affecting",
        "R9-03: .vue hunk header containing </style> must not enter raw CSS mode"
      );
      const r903Control = classifyVisualDiff(
        "diff --git a/src/A.vue b/src/A.vue\n+++ b/src/A.vue\n@@ -10,3 +10,3 @@ <style scoped>\n+.btn { color: red; }"
      );
      assert.equal(r903Control.bucket, "appearance-only", "R9-03 control: .vue <style scoped> hunk header enters CSS mode");
      assert.ok(r903Control.evidence.appearanceProperties.includes("color"));

      // R9-04: Unprefixed closing tags world</>, {b}</>, world</div> in hasStructuralMarkupTagDiff
      for (const [label, line] of [
        ["world</>", "+  world</>"],
        ["{b}</>", "+  {b}</>"],
        ["world</div>", "+  world</div>"],
        ["{b}</Foo>", "+  {b}</Foo>"],
      ]) {
        assert.equal(classifyVisualDiff(mkDiff("src/A.tsx", line)).bucket, "appearance-only", `R9-04 (${label})`);
      }
      assert.equal(
        classifyVisualDiff(mkDiff("src/a.ts", '+  const s = "world</>";')).bucket,
        "logic-only",
        "R9-04 control: quoted world</> in .ts remains logic-only"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", '+  const s = "world</div>";')).bucket,
        "logic-only",
        "R9-04 control: quoted world</div> in .tsx remains logic-only"
      );

      // R9-05: advanceClassExprDelimState tracks nested { / } inside ${...} on delimStack
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.tsx", " <div className={`px-4 ${clsx({\n+  fixed: isOpen,\n })}`} />")
        ).bucket,
        "interaction-affecting",
        "R9-05: multi-line object literal inside template ${clsx({...})} detects fixed key"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.tsx", " <div className={`px-4 ${clsx({\n+  rounded: isOpen,\n })}`} />")
        ).bucket,
        "appearance-only",
        "R9-05 control: appearance-only key inside template ${clsx({...})} stays appearance-only"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.tsx", " <div className={`px-4 ${(() => {\n+  const fixed = 1;\n+  return fixed ? 'text-sm' : '';\n })()}`} />")
        ).bucket,
        "appearance-only",
        "R9-05 control: arrow block { } inside ${...} does not treat const fixed as object key"
      );

      // R9-06: Cross-line template/expression prop mask tail & partial classMask unmask
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", ' <div\n   title={`hello\n+  class="fixed"\n   `}\n />')).bucket,
        "logic-only",
        "R9-06(a): multi-line template prop keeps class=\"fixed\" masked"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", " <div\n   title={`hello\n+  <button disabled />\n   `}\n />")).bucket,
        "logic-only",
        "R9-06(a): multi-line template prop keeps <button disabled /> masked"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", " <div\n   title={`hello\n+  `} data-err='class=\"fixed\"'\n />")).bucket,
        "logic-only",
        "R9-06(a): trailing string prop after cross-line template prop close stays masked"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.tsx", ' <div\n   className={\n     "px-4"\n+  } title=\'Invalid class="fixed"\' />\n')
        ).bucket,
        "appearance-only",
        "R9-06(b): trailing title='Invalid class=\"fixed\"' after className close stays masked"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.tsx", " <div\n   className={`\n     px-4\n+  `} title='Invalid class=\"fixed\"' />\n")
        ).bucket,
        "appearance-only",
        "R9-06(b): trailing title='Invalid class=\"fixed\"' after template className close stays masked"
      );
      const r906Control = classifyVisualDiff(
        mkDiff("src/A.tsx", " <div\n   className={clsx({\n     \"px-4\": true,\n+    fixed: isOpen,\n+  })} title='Invalid class=\"hidden\"' />\n")
      );
      assert.equal(r906Control.bucket, "interaction-affecting", "R9-06 control: real fixed in className triggers");
      assert.deepEqual(
        r906Control.evidence.interactionProperties.map((p) => p.value),
        ["fixed"],
        "R9-06 control: only real className token is extracted, not masked title string"
      );

      // R9-07: TS array suffixes, tuple types, and nested balanced generics in TS_TYPE_VALUE_RE / cssDeclLookahead
      for (const file of ["src/a.ts", "src/A.tsx"]) {
        assert.equal(
          classifyVisualDiff(
            mkDiff(
              file,
              "+interface Props {\n+  overflow: boolean[];\n+  position: string[][];\n+  cursor: [number, number];\n+  display: Record<string, Array<string>>;\n+  visibility: Array<Record<string, boolean>>;\n+  inset: Partial<Record<string, number>>;\n+}"
            )
          ).bucket,
          "logic-only",
          `R9-07 (${file}): TS array/tuple/nested generic fields stay logic-only`
        );
      }
      assert.equal(
        classifyVisualDiff(mkDiff("src/a.css.ts", '+export const s = style({ display: ["flex", "grid"] });')).bucket,
        "interaction-affecting",
        "R9-07 control: Vanilla Extract array fallback display: ['flex', 'grid'] stays interaction-affecting"
      );

      // R9-08: TS constraint {, &/| intersection/union continuations, and multiline type Name<\n T\n> = {
      assert.equal(
        classifyVisualDiff(
          mkDiff(
            "src/a.stylex.ts",
            ' type Foo<T extends { a: string }> = {\n   cursor: {\n-    default: "pointer",\n+    default: "not-allowed",\n   };\n };'
          )
        ).bucket,
        "logic-only",
        "R9-08: generic constraint { inside type Foo<T extends { a: string }> = { does not latch early"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff(
            "src/a.stylex.ts",
            ' type Props = { a: string } & {\n   cursor: {\n-    default: "pointer",\n+    default: "not-allowed",\n   };\n };'
          )
        ).bucket,
        "logic-only",
        "R9-08: single-line type intersection & { stays excluded from StyleX tracking"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff(
            "src/a.stylex.ts",
            ' type Props = {\n   a: string;\n } & {\n   cursor: {\n-    default: "pointer",\n+    default: "not-allowed",\n   };\n };'
          )
        ).bucket,
        "logic-only",
        "R9-08: multi-line type intersection } & { stays excluded from StyleX tracking"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff(
            "src/a.stylex.ts",
            ' type Props =\n   | { a: string }\n   | {\n       cursor: {\n-        default: "pointer",\n+        default: "not-allowed",\n       };\n     };'
          )
        ).bucket,
        "logic-only",
        "R9-08: multi-line type union | { stays excluded from StyleX tracking"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff(
            "src/a.stylex.ts",
            ' type Name<\n   T extends { a: string }\n > = {\n   cursor: {\n-    default: "pointer",\n+    default: "not-allowed",\n   };\n };'
          )
        ).bucket,
        "logic-only",
        "R9-08: multiline type Name<\\n  T\\n> = { header stays excluded from StyleX tracking"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff(
            "src/a.stylex.ts",
            ' type Props = { a: string } & { b: number };\n const styles = stylex.create({\n   btn: {\n     cursor: {\n-      default: "pointer",\n+      default: "not-allowed",\n     },\n   },\n });'
          )
        ).bucket,
        "interaction-affecting",
        "R9-08 control: stylex.create after TS intersection type still tracks interaction edit"
      );

      // R9-09: Arrow callback property values in extractCssDeclsFromJsStyleObjText
      for (const [label, file, line] of [
        ["selector TS arrow", "src/a.css.ts", '+export const s = style({ "&:hover": ({ theme }): CSSObject => ({ pointerEvents: "none" }) });'],
        ["selector simple arrow", "src/A.tsx", '+const s = css({ "&:hover": (t) => ({ pointerEvents: "none" }) });'],
        ["slot TS arrow", "src/A.tsx", '+const useStyles = makeStyles({ root: ({ theme }): CSSObject => ({ pointerEvents: "none" }) });'],
        ["slot simple arrow", "src/A.tsx", '+const useStyles = makeStyles({ root: (t) => ({ pointerEvents: "none" }) });'],
      ]) {
        assert.equal(classifyVisualDiff(mkDiff(file, line)).bucket, "interaction-affecting", `R9-09 (${label})`);
      }
      const r909Control = classifyVisualDiff(
        mkDiff("src/a.css.ts", '+export const s = style({ "&:hover": ({ theme }): CSSObject => ({ color: "red" }) });')
      );
      assert.equal(r909Control.bucket, "appearance-only", "R9-09 control: arrow callback with color stays appearance-only");
      assert.ok(r909Control.evidence.appearanceProperties.includes("color"));

      // R9-14: .astro frontmatter --- ... --- masking
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/Page.astro", ' ---\n+const err = "Invalid <button disabled> state";\n+const cls = \'class="fixed"\';\n ---\n <div>ok</div>')
        ).bucket,
        "logic-only",
        "R9-14: JS strings inside .astro frontmatter must stay logic-only"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/Page.astro", ' ---\n const tpl = `\n+  <button disabled>fake</button>\n `;\n ---\n <div>ok</div>')
        ).bucket,
        "logic-only",
        "R9-14: multi-line template inside .astro frontmatter must stay logic-only"
      );
      assert.equal(
        classifyVisualDiff(
          "diff --git a/src/Page.astro b/src/Page.astro\n+++ b/src/Page.astro\n@@ -4,3 +4,4 @@\n const a = 1;\n+const err = \"Invalid <button disabled> state\";\n ---\n <div>ok</div>"
        ).bucket,
        "logic-only",
        "R9-14: partial hunk inside .astro frontmatter stays logic-only"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/Page.astro", ' ---\n const a = 1;\n ---\n+<button disabled>Submit</button>')
        ).bucket,
        "interaction-affecting",
        "R9-14 control: real <button disabled> after closing --- in .astro stays interaction-affecting"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/Page.astro", ' ---\n+const cls = cn("fixed");\n ---\n <div>ok</div>')
        ).bucket,
        "interaction-affecting",
        "R9-14 control: real cn('fixed') inside .astro frontmatter stays interaction-affecting"
      );

      // R9-15: parseDiffGitLine equal-halves --no-prefix check before twoDiffMatch
      assert.deepEqual(
        extractChangedFiles("diff --git a/x b/y.css a/x b/y.css\nnew file mode 100644"),
        ["a/x b/y.css"],
        "R9-15: --no-prefix file named a/x b/y.css parses cleanly without splitting on inner b/"
      );
      assert.deepEqual(
        extractChangedFiles("diff --git a/x b/y.css b/x b/y.css\nnew file mode 100644"),
        ["x b/y.css"],
        "R9-15 control: prefixed file named x b/y.css strips a/ and b/ prefixes"
      );
    }

    // R10-01..R10-05, R10-09, R10-10: Round 10 regressions & controls
    {
      const mkDiff = (file, lines) => `diff --git a/${file} b/${file}\n+++ b/${file}\n@@ -1 +1 @@\n${lines}`;

      // R10-01: pushFromStringExpr only pops delimStack on '}' inside ${...} when top.depth > 0
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.tsx", '+<div className={clsx({ a: `${x}`, fixed: isOpen })} />')
        ).bucket,
        "interaction-affecting",
        "R10-01: .tsx clsx({ a: `${x}`, fixed: isOpen }) keeps outer object frame and detects fixed"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.vue", '+<div :class="{ a: `${x}`, fixed: isOpen }" />')
        ).bucket,
        "interaction-affecting",
        "R10-01: .vue :class=\"{ a: `${x}`, fixed: isOpen }\" keeps outer object frame and detects fixed"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.tsx", '+<div className={clsx({ a: `${x}`, rounded: isOpen })} />')
        ).bucket,
        "appearance-only",
        "R10-01 control: .tsx clsx({ a: `${x}`, rounded: isOpen }) remains appearance-only"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.vue", '+<div :class="{ a: `${x}`, rounded: isOpen }" />')
        ).bucket,
        "appearance-only",
        "R10-01 control: .vue :class=\"{ a: `${x}`, rounded: isOpen }\" remains appearance-only"
      );

      // R10-02: Pass astroFrontmatterLex.tplStack into stripLineComments & track multi-line non-styled JS templates
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/Page.astro", " ---\n const s = `\n /* not a block comment\n `;\n ---\n+<button disabled>Submit</button>")
        ).bucket,
        "interaction-affecting",
        "R10-02: /* inside .astro frontmatter multi-line template must not trap frontmatter"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/Page.astro", " ---\n const s = `\n // `\n const ok = 1;\n ---\n+<button disabled>Submit</button>")
        ).bucket,
        "interaction-affecting",
        "R10-02: // ` inside .astro frontmatter multi-line template must not strip closing backtick"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.tsx", " const s = `\n /* not a block comment\n `;\n+<button disabled>Submit</button>")
        ).bucket,
        "interaction-affecting",
        "R10-02: /* inside .tsx multi-line template must not hide following <button disabled>"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/a.ts", " const html = `\n+<button disabled>Submit</button>\n `;")
        ).bucket,
        "logic-only",
        "R10-02: <button disabled> inside .ts multi-line template must stay masked as logic-only"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/a.js", " const html = `\n+<button disabled>Submit</button>\n `;")
        ).bucket,
        "logic-only",
        "R10-02: <button disabled> inside .js multi-line template must stay masked as logic-only"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/Page.astro", " ---\n /*\n+<button disabled>hidden</button>\n */\n ---\n <div>ok</div>")
        ).bucket,
        "logic-only",
        "R10-02 control: real /* ... */ comment in .astro frontmatter still strips <button disabled>"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.tsx", " const s = `\n ${/*\n+<button disabled>hidden</button>\n */ 1}\n `;")
        ).bucket,
        "logic-only",
        "R10-02 control: real /* ... */ inside ${...} of .tsx template still strips <button disabled>"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.tsx", " const s = `\n ${<div>\n+<button disabled>Submit</button>\n </div>}\n `;")
        ).bucket,
        "interaction-affecting",
        "R10-02 control: real <button disabled> inside ${...} of .tsx template stays interaction-affecting"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/a.ts", " const html = `\n ok\n `;\n+const btn = <button disabled>Submit</button>;")
        ).bucket,
        "interaction-affecting",
        "R10-02 control: real <button disabled> after .ts multi-line template closes stays interaction-affecting"
      );

      // R10-03: Quote-aware open tag masking & post-classAttrEndIdx tail masking for non-JS markup files
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.vue", " <div\n   title=\"hello\n+  class='fixed'\n   \"\n />")
        ).bucket,
        "logic-only",
        "R10-03: .vue multi-line quoted attribute keeps class='fixed' masked as logic-only"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.vue", " <div\n   :class=\"[\n     'px-4'\n+  ]\" title='Invalid class=\"fixed\"' />\n")
        ).bucket,
        "appearance-only",
        "R10-03: .vue trailing title='Invalid class=\"fixed\"' after :class close stays masked"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/a.html", " <div\n   title=\"hello\n+  class='fixed'\n   \"\n />")
        ).bucket,
        "logic-only",
        "R10-03: .html multi-line quoted attribute keeps class='fixed' masked as logic-only"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/Page.astro", " <div\n   class:list={[\n     \"px-4\",\n+  ]} title='Invalid class=\"fixed\"' />\n")
        ).bucket,
        "appearance-only",
        "R10-03: .astro trailing title='Invalid class=\"fixed\"' after class:list close stays masked"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.vue", " <div\n   :class=\"[\n     'px-4'\n+  ]\" class=\"fixed\" />\n")
        ).bucket,
        "interaction-affecting",
        "R10-03 control: real class='fixed' after :class close in .vue still triggers interaction-affecting"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.vue", " <div\n   title=\"hello\n+  \">5\" <button disabled /></div>")
        ).bucket,
        "interaction-affecting",
        "R10-03 control: quote in HTML text after closing > in .vue does not mask <button disabled />"
      );

      // R10-04: TS tuple/fn params, export default/declare prefixes, and blank/comment-only stripped lines
      assert.equal(
        classifyVisualDiff(
          mkDiff(
            "src/a.stylex.ts",
            ' type Props = [\n   { a: string },\n   {\n     cursor: {\n-      default: "pointer",\n+      default: "not-allowed",\n     },\n   }\n ];'
          )
        ).bucket,
        "logic-only",
        "R10-04: multi-line tuple type Props = [ { a: string }, { cursor: ... } ] stays excluded"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff(
            "src/a.stylex.ts",
            ' type Fn = (\n   a: { x: number },\n   b: {\n     cursor: {\n-      default: "pointer",\n+      default: "not-allowed",\n     },\n   }\n ) => void;'
          )
        ).bucket,
        "logic-only",
        "R10-04: multi-line fn params type Fn = ( a: { ... }, b: { cursor: ... } ) => void stays excluded"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff(
            "src/a.stylex.ts",
            ' export declare interface Props {\n   cursor: {\n-    default: "pointer",\n+    default: "not-allowed",\n   };\n }'
          )
        ).bucket,
        "logic-only",
        "R10-04: export declare interface Props stays excluded from StyleX tracking"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff(
            "src/a.stylex.ts",
            ' export default interface Props {\n   cursor: {\n-    default: "pointer",\n+    default: "not-allowed",\n   };\n }'
          )
        ).bucket,
        "logic-only",
        "R10-04: export default interface Props stays excluded from StyleX tracking"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff(
            "src/a.stylex.ts",
            ' declare type Props = {\n   cursor: {\n-    default: "pointer",\n+    default: "not-allowed",\n   };\n };'
          )
        ).bucket,
        "logic-only",
        "R10-04: declare type Props stays excluded from StyleX tracking"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff(
            "src/a.stylex.ts",
            ' type Props = { a: string; }\n // comment\n\n & {\n   cursor: {\n-    default: "pointer",\n+    default: "not-allowed",\n   };\n };'
          )
        ).bucket,
        "logic-only",
        "R10-04: pendingTsType survives blank/comment-only stripped lines before & {"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff(
            "src/a.stylex.ts",
            ' export declare interface Props {\n   a: string;\n }\n // comment\n const styles = stylex.create({\n   btn: {\n     cursor: {\n-      default: "pointer",\n+      default: "not-allowed",\n     },\n   },\n });'
          )
        ).bucket,
        "interaction-affecting",
        "R10-04 control: stylex.create after export declare interface and comment still tracks interaction edit"
      );

      // R10-05: Tighten closeTagRe lookahead against regex literals x</div/i
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+const ok = x</div/i.test(s);")).bucket,
        "logic-only",
        "R10-05: x</div/i.test(s) in .tsx stays logic-only"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/a.ts", "+const ok = x</Foo/i.test(s);")).bucket,
        "logic-only",
        "R10-05: x</Foo/i.test(s) in .ts stays logic-only"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+  world</div>")).bucket,
        "appearance-only",
        "R10-05 control: real world</div> closing tag remains appearance-only"
      );

      // R10-09: Strip comments/strings on hunkContext and compare last unclosed <style> vs </style>
      assert.equal(
        classifyVisualDiff(
          "diff --git a/src/A.vue b/src/A.vue\n+++ b/src/A.vue\n@@ -10,3 +10,3 @@ // <style>\n+<button disabled>Go</button>"
        ).bucket,
        "interaction-affecting",
        "R10-09: .vue hunk header with // <style> must not lock raw CSS mode"
      );
      assert.equal(
        classifyVisualDiff(
          "diff --git a/src/a.html b/src/a.html\n+++ b/src/a.html\n@@ -10,3 +10,3 @@ <!-- <style> -->\n+<button disabled>Go</button>"
        ).bucket,
        "interaction-affecting",
        "R10-09: .html hunk header with <!-- <style> --> must not lock raw CSS mode"
      );
      assert.equal(
        classifyVisualDiff(
          "diff --git a/src/A.vue b/src/A.vue\n+++ b/src/A.vue\n@@ -10,3 +10,3 @@ <style jsx>\n+<button disabled>Go</button>"
        ).bucket,
        "interaction-affecting",
        "R10-09: .vue hunk header with <style jsx> must not lock raw CSS mode"
      );
      const r1009Scoped = classifyVisualDiff(
        "diff --git a/src/A.vue b/src/A.vue\n+++ b/src/A.vue\n@@ -10,3 +10,3 @@ <style scoped>\n+.btn { color: red; }"
      );
      assert.equal(r1009Scoped.bucket, "appearance-only", "R10-09 control: .vue <style scoped> hunk header enters raw CSS mode");
      assert.ok(r1009Scoped.evidence.appearanceProperties.includes("color"));
      const r1009Reopen = classifyVisualDiff(
        "diff --git a/src/A.vue b/src/A.vue\n+++ b/src/A.vue\n@@ -10,3 +10,3 @@ </style><style scoped>\n+.btn { color: red; }"
      );
      assert.equal(r1009Reopen.bucket, "appearance-only", "R10-09 control: .vue </style><style scoped> enters raw CSS mode");
      assert.ok(r1009Reopen.evidence.appearanceProperties.includes("color"));

      // R10-10: Astro class:list={...} support & Svelte class:list exclusion
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/Page.astro", '+<div class:list={["px-4", { fixed: isOpen }]} />')
        ).bucket,
        "interaction-affecting",
        "R10-10: Astro class:list={[\"px-4\", { fixed: isOpen }]} detects fixed"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/Page.astro", " <div\n   class:list={[\n     \"px-4\",\n+    { fixed: isOpen },\n   ]}\n />")
        ).bucket,
        "interaction-affecting",
        "R10-10: multi-line Astro class:list={[...]} detects fixed"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/Page.astro", '+<div class:list={["px-4", { rounded: isOpen }]} />')
        ).bucket,
        "appearance-only",
        "R10-10 control: Astro class:list={[\"px-4\", { rounded: isOpen }]} remains appearance-only"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/Page.astro", " <div\n   class:list={[\n     \"px-4\",\n+    { rounded: isOpen },\n   ]}\n />")
        ).bucket,
        "appearance-only",
        "R10-10 control: multi-line Astro class:list={[...]} with rounded remains appearance-only"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.svelte", "+<div class:fixed={isOpen} />")
        ).bucket,
        "interaction-affecting",
        "R10-10 control: Svelte class:fixed={isOpen} still triggers interaction-affecting"
      );
    }

    // R11-01..R11-08, R11-13: Round 11 regressions, controls & perf ratchets
    {
      const mkDiff = (file, lines, hunkCtx = "") =>
        `diff --git a/${file} b/${file}\n+++ b/${file}\n@@ -1 +1 @@${hunkCtx ? ` ${hunkCtx}` : ""}\n${lines}`;

      // R11-01: classAttrRe must consult markupNonCodeMask || tplSearchMask
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/Page.astro", ' <div\n   title="hello\n   class:list={[\n+   \'fixed\'\n   ]}\n   "\n />')
        ).bucket,
        "logic-only",
        "R11-01: .astro class:list inside open multi-line attribute quote stays logic-only"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.tsx", ' <div\n   title="hello\n   " className={[\n+   \'fixed\'\n   ]}\n />')
        ).bucket,
        "interaction-affecting",
        "R11-01: .tsx className after closing multi-line attribute quote detects fixed"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/Page.astro", ' <div\n   title="hello\n   " class:list={[\n+   \'fixed\'\n   ]}\n />')
        ).bucket,
        "interaction-affecting",
        "R11-01 control: .astro class:list after closing attribute quote detects fixed"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.tsx", ' <div\n   title="hello\n   className={[\n+   \'fixed\'\n   ]}\n   "\n />')
        ).bucket,
        "logic-only",
        "R11-01 control: .tsx className inside open multi-line attribute quote stays logic-only"
      );

      // R11-02: Gate class:list= expression handling on fileMeta.isAstroFile
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.svelte", '+<div class:list={mode === "fixed"} />')
        ).bucket,
        "appearance-only",
        "R11-02: Svelte <div class:list={mode === \"fixed\"} /> stays appearance-only"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.svelte", ' <div\n+  class:list={mode === "fixed"}\n />')
        ).bucket,
        "appearance-only",
        "R11-02: Svelte multi-line tag class:list={mode === \"fixed\"} stays appearance-only"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.svelte", ' <div\n   class:list={\n+    mode === "fixed"\n   }\n />')
        ).bucket,
        "logic-only",
        "R11-02: Svelte multi-line class:list expression body does not open Astro classAttrState"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/Page.astro", '+<div class:list={[mode === "fixed" ? "fixed" : "px-4"]} />')
        ).bucket,
        "interaction-affecting",
        "R11-02 control: Astro class:list={...} still parses expression tokens"
      );

      // R11-03: Mask string/template/regex spans inside markup { ... } / {{ ... }} expressions
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.svelte", '+{cond ? " <button disabled>" : "ok"}')
        ).bucket,
        "logic-only",
        "R11-03: Svelte {cond ? \" <button disabled>\" : \"ok\"} stays logic-only"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/Page.astro", '+{cond ? " <button disabled>" : "ok"}')
        ).bucket,
        "logic-only",
        "R11-03: Astro {cond ? \" <button disabled>\" : \"ok\"} stays logic-only"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.vue", '+{{ cond ? " <button disabled>" : "ok" }}')
        ).bucket,
        "logic-only",
        "R11-03: Vue {{ cond ? \" <button disabled>\" : \"ok\" }} stays logic-only"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.svelte", '+{cond ? ` <button disabled>` : "ok"}')
        ).bucket,
        "logic-only",
        "R11-03: Svelte template literal inside { ... } stays logic-only"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.svelte", '+{/ <button disabled>/.test(x) ? "a" : "b"}')
        ).bucket,
        "logic-only",
        "R11-03: Svelte regex literal inside { ... } stays logic-only"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.svelte", '+{cond ? "ok" : ""} <button disabled>Go</button>')
        ).bucket,
        "interaction-affecting",
        "R11-03 control: real <button disabled> after Svelte { ... } still triggers interaction-affecting"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/Page.astro", '+{cond ? <button disabled>Go</button> : "ok"}')
        ).bucket,
        "interaction-affecting",
        "R11-03 control: real JSX <button disabled> inside Astro { ... } triggers interaction-affecting"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.vue", '+<p>{ "unclosed</p><button disabled>Go</button>')
        ).bucket,
        "interaction-affecting",
        "R11-03 control: single { in Vue text does not suppress <button disabled>"
      );

      // R11-04: Self-closing <style ... /> and <script ... /> never lock style/script mode
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.vue", ' <style src="./a.css" scoped />\n+<button disabled>Go</button>')
        ).bucket,
        "interaction-affecting",
        "R11-04: self-closing <style src=\"./a.css\" scoped /> does not lock style mode"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.vue", "+<button disabled>Go</button>", '<style src="./a.css" scoped />')
        ).bucket,
        "interaction-affecting",
        "R11-04: self-closing <style ... /> in hunk header does not lock style mode"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.vue", ' <script src="./a.js" />\n <style scoped>\n+.btn { pointer-events: none; }\n </style>')
        ).bucket,
        "interaction-affecting",
        "R11-04: self-closing <script src=\"./a.js\" /> does not block following <style scoped>"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/a.html", ' <script src="./a.js" />\n+<button disabled>Go</button>')
        ).bucket,
        "interaction-affecting",
        "R11-04: self-closing <script src=\"./a.js\" /> in .html does not lock script mode"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.vue", " <style scoped>\n+.btn { color: red; }\n </style>")
        ).bucket,
        "appearance-only",
        "R11-04 control: non-self-closing <style scoped> still enters CSS mode"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.vue", " <style scoped>\n+<button disabled>Go</button>\n </style>")
        ).bucket,
        "logic-only",
        "R11-04 control: non-self-closing <style scoped> still masks HTML-like tokens as CSS"
      );

      // R11-05: nonCodeMask in extractInlineStyleObjectSpans & inlineAttrRe, plus disable cssDeclLookahead in tpl frames
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.tsx", '+const s = \'<div style={{ pointerEvents: "none" }} />\';')
        ).bucket,
        "logic-only",
        "R11-05: inline style={{ pointerEvents: \"none\" }} inside string literal stays logic-only"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/a.stylex.ts", '+const s = \'<div style={{ pointerEvents: "none" }} />\';')
        ).bucket,
        "logic-only",
        "R11-05: inline style={{ ... }} inside .stylex.ts string literal stays logic-only"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.tsx", " const s = `\n <div style={{\n+  pointerEvents: \"none\"\n }} />\n `;")
        ).bucket,
        "logic-only",
        "R11-05: multi-line template containing <div style={{ ... }} does not enter inline style mode"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.tsx", " const s = `\n+  cursor: pointer;\n `;")
        ).bucket,
        "logic-only",
        "R11-05: multi-line template containing cursor: pointer; disables cssDeclLookahead"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/Page.astro", " ---\n const s = `\n+  cursor: pointer;\n `;\n ---")
        ).bucket,
        "logic-only",
        "R11-05: .astro frontmatter multi-line template containing cursor: pointer; stays logic-only"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.tsx", ' <div\n   title="hello\n+  " style={{ pointerEvents: \'none\' }}\n />')
        ).bucket,
        "interaction-affecting",
        "R11-05 control: real style={{ pointerEvents: 'none' }} after closing attr quote triggers interaction-affecting"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.tsx", '+<div style={{ pointerEvents: "none" }} />')
        ).bucket,
        "interaction-affecting",
        "R11-05 control: real inline style={{ pointerEvents: \"none\" }} triggers interaction-affecting"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.tsx", " const S = styled.div`\n   ${x}\n+  cursor: pointer;\n `;")
        ).bucket,
        "interaction-affecting",
        "R11-05 control: styled.div template cursor: pointer; still triggers interaction-affecting"
      );

      // R11-06: Persist scriptTplLex in <script> and pass open markup expr template frames into stripLineComments
      for (const ext of ["vue", "svelte", "html", "astro"]) {
        assert.equal(
          classifyVisualDiff(
            mkDiff(`src/A.${ext}`, " <script>\n const s = `\n /*\n `;\n </script>\n+<button disabled>Go</button>")
          ).bucket,
          "interaction-affecting",
          `R11-06 (${ext}): /* inside <script> multi-line template must not swallow </script>`
        );
      }
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/Page.astro", " <div title={`\n /*\n `}>\n+<button disabled>Go</button>")
        ).bucket,
        "interaction-affecting",
        "R11-06: /* inside .astro open-tag template attr must not swallow closing > or following button"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.svelte", " <div>\n {`\n /*\n `}\n </div>\n+<button disabled>Go</button>")
        ).bucket,
        "interaction-affecting",
        "R11-06: /* inside .svelte markup { ... } template must not swallow following button"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.vue", " <template>\n <div>{{\n `\n /*\n `\n }}</div>\n+<button disabled>Go</button>\n </template>")
        ).bucket,
        "interaction-affecting",
        "R11-06: /* inside .vue {{ ... }} template must not swallow following button"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.vue", " <script>\n /*\n+<button disabled>hidden</button>\n */\n </script>\n <div>ok</div>")
        ).bucket,
        "logic-only",
        "R11-06 control: real /* ... */ inside <script> still strips <button disabled>"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.vue", " <script>\n const s = `\n+<button disabled>hidden</button>\n `;\n </script>")
        ).bucket,
        "logic-only",
        "R11-06 control: <button disabled> inside <script> multi-line template stays masked"
      );

      // R11-07: Track declare const/let/var/function/class/namespace, class ... implements, multiline type Ident\n =, lowercase cursorType
      assert.equal(
        classifyVisualDiff(
          mkDiff(
            "src/a.stylex.ts",
            ' declare const x: {\n   cursor: {\n-    default: "pointer",\n+    default: "not-allowed",\n   };\n };'
          )
        ).bucket,
        "logic-only",
        "R11-07: declare const x: { cursor: ... } stays excluded from StyleX tracking"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/a.ts", " declare const x: {\n+  cursor: pointer;\n };")
        ).bucket,
        "logic-only",
        "R11-07: declare const x: { cursor: ... } suppresses cssDeclLookahead"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/a.ts", " declare function f(\n   opts: {\n+    cursor: pointer;\n   }\n ): {\n+  pointerEvents: string;\n };")
        ).bucket,
        "logic-only",
        "R11-07: declare function param/return object types suppress cssDeclLookahead"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/a.ts", " declare class Widget {\n+  cursor: pointer;\n }")
        ).bucket,
        "logic-only",
        "R11-07: declare class fields suppress cssDeclLookahead"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/a.ts", ' declare namespace NS {\n   const x = {\n+    cursor: "pointer",\n   };\n }')
        ).bucket,
        "logic-only",
        "R11-07: declare namespace body suppresses cssDeclLookahead"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff(
            "src/a.stylex.ts",
            ' class Widget implements Bar<{\n+  cursor: { default: "pointer" };\n }> {\n   ok = 1;\n }'
          )
        ).bucket,
        "logic-only",
        "R11-07: class ... implements generic type arg stays excluded"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff(
            "src/a.stylex.ts",
            ' type Props\n   = {\n     cursor: {\n-      default: "pointer",\n+      default: "not-allowed",\n     },\n   };'
          )
        ).bucket,
        "logic-only",
        "R11-07: multi-line type Ident\\n = ... stays excluded from StyleX tracking"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/a.ts", "+interface Props {\n+  cursor: cursorType;\n+}")
        ).bucket,
        "logic-only",
        "R11-07: lowercase cursor: cursorType; inside TS interface stays logic-only"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/a.ts", "+  cursor: cursorType;")
        ).bucket,
        "logic-only",
        "R11-07: standalone lowercase camelCase type cursor: cursorType; stays logic-only"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff(
            "src/a.stylex.ts",
            ' class Widget implements Bar {\n   styles = stylex.create({\n     btn: {\n+      cursor: "pointer",\n     },\n   });\n }'
          )
        ).bucket,
        "interaction-affecting",
        "R11-07 control: runtime stylex.create inside class ... implements body still triggers"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/a.ts", " declare const x: { a: string };\n+  cursor: pointer;")
        ).bucket,
        "interaction-affecting",
        "R11-07 control: cursor: pointer; after declare const still triggers cssDeclLookahead"
      );

      // R11-08: Persistent/CoW stacks + lazy offset resets keep 10k `${` frames + 5k lines <= 5000ms
      const t1108Tpl = performance.now();
      const deepTplDiff = mkDiff(
        "src/a.ts",
        ` const s = ${"`${".repeat(10_000)}\`\n${Array(5_000).fill(" line").join("\n")}\n ${"`}".repeat(10_000)}\`;`
      );
      assert.equal(classifyVisualDiff(deepTplDiff).bucket, "logic-only", "R11-08: 10k nested template frames stay logic-only");
      assert.ok(performance.now() - t1108Tpl <= budgetMs(5000), "R11-08: 10k `${` frames + 5k lines must finish <= 5000ms");

      const t1108Styled = performance.now();
      const deepStyledDiff = mkDiff(
        "src/A.tsx",
        ` const S = styled.div\`\${${"foo + `${".repeat(10_000)}a\n${Array(5_000).fill(" + x").join("\n")}\n }${"`}".repeat(10_000)}\n+  pointer-events: none;\n \`;`
      );
      assert.equal(
        classifyVisualDiff(deepStyledDiff).bucket,
        "interaction-affecting",
        "R11-08 control: 10k styled template frames unwind cleanly back to CSS mode"
      );
      assert.ok(performance.now() - t1108Styled <= budgetMs(5000), "R11-08 control: 10k styled `${` frames + 5k lines must finish <= 5000ms");

      // R11-13: Allow trySkipJsRegexFast across < /.../flags without breaking real closing tags
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+const ok = a</p>/i.test(s);")).bucket,
        "logic-only",
        "R11-13: const ok = a</p>/i.test(s); in .tsx stays logic-only"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/a.ts", "+const ok = a</p>/i.test(s);")).bucket,
        "logic-only",
        "R11-13: const ok = a</p>/i.test(s); in .ts stays logic-only"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+  world</p>")).bucket,
        "appearance-only",
        "R11-13 control: real world</p> closing tag stays appearance-only"
      );

      // R12-01: Multi-line <style ... /> and <script ... /> self-closing headers
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/Page.astro", ' <style\n   lang="scss"\n />\n+<button className="a" />')
        ).bucket,
        "appearance-only",
        "R12-01: .astro multi-line self-closing <style ... /> does not lock style mode"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/Page.astro", ' <style\n   lang="scss"\n />\n+<button disabled>Go</button>')
        ).bucket,
        "interaction-affecting",
        "R12-01: .astro multi-line self-closing <style ... /> preserves interaction detection"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/Page.astro", ' <script\n   type="module"\n />\n+<button className="a" />')
        ).bucket,
        "appearance-only",
        "R12-01: .astro multi-line self-closing <script ... /> does not lock script mode"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/Page.astro", ' <script\n   type="module"\n />\n+<button disabled>Go</button>')
        ).bucket,
        "interaction-affecting",
        "R12-01: .astro multi-line self-closing <script ... /> preserves interaction detection"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.vue", ' <style\n   src="./a.css"\n   scoped\n />\n+<button disabled>Go</button>')
        ).bucket,
        "interaction-affecting",
        "R12-01: .vue multi-line self-closing <style ... /> does not lock style mode"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/a.html", ' <script\n   src="./a.js"\n />\n+<button disabled>Go</button>')
        ).bucket,
        "interaction-affecting",
        "R12-01: .html multi-line self-closing <script ... /> does not lock script mode"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/Page.astro", ' <style\n   data-x="/>"\n >\n+  .btn { color: red; }\n </style>')
        ).bucket,
        "appearance-only",
        "R12-01 control: quoted /> inside multi-line <style> header still enters CSS mode"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/Page.astro", ' <style\n   data-x="/>"\n >\n+  <button disabled>fake</button>\n </style>')
        ).bucket,
        "logic-only",
        "R12-01 control: quoted /> inside multi-line <style> header masks HTML-like tokens as CSS"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/Page.astro", ' <style\n   lang="scss"\n+> .a { background: url(https://x.com/a); pointer-events: none; }\n </style>')
        ).bucket,
        "interaction-affecting",
        "R12-01 control: multi-line <style> closing with > preserves url(https://...) and detects pointer-events"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/Page.astro", ' <script\n   data-x="/>"\n >\n+  const s = "<button disabled>fake</button>";\n </script>')
        ).bucket,
        "logic-only",
        "R12-01 control: quoted /> inside multi-line <script> header enters script mode"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/Page.astro", " <style\n   jsx\n >\n+  <button disabled>Go</button>\n </style>")
        ).bucket,
        "interaction-affecting",
        "R12-01 control: multi-line <style jsx> stays excluded from CSS mode"
      );

      // R12-02: jsxTagState.quote / expr handling in scanLineJsMaskAndStyledTemplates & evalNonCodeMask at iterStyleCallArgOpenParens
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.tsx", ' <span data-s="a\n+css({\n+  pointerEvents: \'none\'\n+})"\n />')
        ).bucket,
        "logic-only",
        "R12-02: multi-line css({...}) inside JSX quoted attr stays logic-only"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.tsx", ' <span data-s="a\n+styled.div`pointer-events: none;`\n+"\n />')
        ).bucket,
        "logic-only",
        "R12-02: styled.div template inside multi-line JSX quoted attr stays logic-only"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.tsx", ' <span data-s="a\n+styled.div<Props>`\n+  pointer-events: none;\n+`"\n />')
        ).bucket,
        "logic-only",
        "R12-02: generic styled.div<Props> template inside multi-line JSX quoted attr stays logic-only"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.tsx", ' <span data-s="a\n+x" className="p-4"\n />')
        ).bucket,
        "appearance-only",
        "R12-02: closing multi-line JSX attr quote followed by className='p-4' detects appearance-only"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.tsx", ' <span data-s="a\n+b">{css`pointer-events: none;`}</span>')
        ).bucket,
        "interaction-affecting",
        "R12-02: closing multi-line JSX attr quote followed by {css`pointer-events: none;`} detects interaction-affecting"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.tsx", ' <span data-s="a\n+b">{css`color: red`}</span>')
        ).bucket,
        "appearance-only",
        "R12-02: closing multi-line JSX attr quote followed by {css`color: red`} detects appearance-only"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.tsx", ' <span data-s={`a\n+styled.div`pointer-events: none;`\n+`}\n />')
        ).bucket,
        "logic-only",
        "R12-02: styled.div inside multi-line JSX template attr expression stays logic-only"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.tsx", " <span data-s={\n+styled.div`pointer-events: none;`\n+}>\n </span>")
        ).bucket,
        "interaction-affecting",
        "R12-02 control: real styled.div inside multi-line JSX expression attr triggers interaction-affecting"
      );

      // R12-03: O(N) getRegexLtContext pre-index + require />/ immediately after closing >
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+</div> + a / b")).bucket,
        "appearance-only",
        "R12-03: </div> + a / b in .tsx does not treat </div> as regex start"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+</div> <span/> + 1 / 2")).bucket,
        "appearance-only",
        "R12-03: </div> <span/> + 1 / 2 in .tsx stays appearance-only"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+</div> <span disabled/> + 1 / 2")).bucket,
        "interaction-affecting",
        "R12-03: </div> <span disabled/> + 1 / 2 detects disabled attribute"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", " <div>\n+</div> + a / b")).bucket,
        "appearance-only",
        "R12-03: </div> opened on prior line followed by + a / b stays appearance-only"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+<p>hi</p>/i")).bucket,
        "appearance-only",
        "R12-03: <p>hi</p>/i with matching open <p> on same line stays appearance-only"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.tsx", "+const ok = a</p>/i.test(s);")).bucket,
        "logic-only",
        "R12-03 control: a</p>/i.test(s) in .tsx stays logic-only"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/a.ts", "+const ok = a</p>/i.test(s);")).bucket,
        "logic-only",
        "R12-03 control: a</p>/i.test(s) in .ts stays logic-only"
      );
      for (const [label, payload, expectedBucket] of [
        ["20k </p>", `+${"</p>".repeat(20_000)}`, "appearance-only"],
        ["20k a</p>/i;", `+${"a</p>/i;".repeat(20_000)}`, "logic-only"],
        ["20k <p></p>/i;", `+${"<p></p>/i;".repeat(20_000)}`, "appearance-only"],
      ]) {
        const t1203 = performance.now();
        const r1203 = classifyVisualDiff(mkDiff("src/A.tsx", payload));
        assert.equal(r1203.bucket, expectedBucket, `R12-03 (${label}) bucket`);
        assert.ok(performance.now() - t1203 <= budgetMs(2000), `R12-03 (${label}) must scale O(N) <= 2000ms`);
      }

      // R12-04: Suppress bare cssModeForLine / cssDeclLookahead inside markup exprs & non-style quotes while keeping style="..."
      assert.equal(
        classifyVisualDiff(mkDiff("src/Page.astro", " <div title={`\n+  color: red;\n `}>")).bucket,
        "logic-only",
        "R12-04: .astro title={`\\ncolor: red;\\n`} stays logic-only"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/Page.astro", " <div title={\n+  pointer-events: none;\n }>")).bucket,
        "logic-only",
        "R12-04: .astro title={\\npointer-events: none;\\n} stays logic-only"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.svelte", " <div>{\n+  color: red;\n }</div>")).bucket,
        "logic-only",
        "R12-04: .svelte {\\ncolor: red;\\n} stays logic-only"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.svelte", " <div>{`\n+  pointer-events: none;\n `}</div>")).bucket,
        "logic-only",
        "R12-04: .svelte {`\\npointer-events: none;\\n`} stays logic-only"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.vue", ' <div title="a\n+  color: red;\n ">')).bucket,
        "logic-only",
        "R12-04: .vue non-style quoted attr color: red; stays logic-only"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.vue", " <div>{{\n+  pointer-events: none;\n }}</div>")).bucket,
        "logic-only",
        "R12-04: .vue mustache {{\\npointer-events: none;\\n}} stays logic-only"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/A.vue", ' <div style="\n+  color: red;\n ">')).bucket,
        "appearance-only",
        "R12-04 control: .vue multi-line style='...' attr still detects appearance-only"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/a.html", ' <div style="\n+  pointer-events: none;\n ">')).bucket,
        "interaction-affecting",
        "R12-04 control: .html multi-line style='...' attr still detects interaction-affecting"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/Page.astro", ' {cond && (\n   <div style="\n+    pointer-events: none;\n   " />\n )}')).bucket,
        "interaction-affecting",
        "R12-04 control: .astro multi-line style='...' inside {cond && (...)} still detects interaction-affecting"
      );

      // R12-05: initialAttrQuote in stripLineComments + openTag/attrQuote/expr masking in scanMarkupStyleAndScriptTags
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.tsx", ' <div title="a\n+  /*\n   " />\n+<button disabled>Go</button>')
        ).bucket,
        "interaction-affecting",
        "R12-05: .tsx /* inside multi-line attr quote does not swallow following <button disabled>"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.vue", ' <div title="a\n+  <style>\n   " />\n+<button disabled>Go</button>')
        ).bucket,
        "interaction-affecting",
        "R12-05: .vue <style> inside multi-line attr quote does not toggle style mode"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.svelte", '+<div>{"<style>"}</div>\n+<button disabled>Go</button>')
        ).bucket,
        "interaction-affecting",
        "R12-05: .svelte {\"<style>\"} does not toggle style mode"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.svelte", " <div>{`\n+  <style>\n `}</div>\n+<button disabled>Go</button>")
        ).bucket,
        "interaction-affecting",
        "R12-05: .svelte multi-line {`<style>`} does not toggle style mode"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.vue", " <div>{{\n+  `<style>`\n }}</div>\n+<button disabled>Go</button>")
        ).bucket,
        "interaction-affecting",
        "R12-05: .vue multi-line {{`<style>`}} does not toggle style mode"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.tsx", ' <div title="a" />\n /*\n+<button disabled>hidden</button>\n */')
        ).bucket,
        "logic-only",
        "R12-05 control: real /* ... */ outside .tsx attr quote still strips <button disabled>"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff("src/A.vue", " <style>\n+<button disabled>hidden</button>\n </style>")
        ).bucket,
        "logic-only",
        "R12-05 control: real <style> still masks <button disabled> as CSS"
      );

      // R12-06: Multi-interface implements comma guard & SVG/CSS camelCase keyword exemptions in isTsTypeValue
      assert.equal(
        classifyVisualDiff(
          mkDiff(
            "src/a.stylex.ts",
            ' class Widget implements Foo, Bar<{\n+  cursor: { default: "pointer" };\n }> {\n   ok = 1;\n }'
          )
        ).bucket,
        "logic-only",
        "R12-06: class Widget implements Foo, Bar<{...}> keeps pendingTsType across comma"
      );
      assert.equal(
        classifyVisualDiff(
          mkDiff(
            "src/a.stylex.ts",
            ' class Widget implements Foo, Bar {\n   styles = stylex.create({\n     btn: {\n+      cursor: "pointer",\n     },\n   });\n }'
          )
        ).bucket,
        "interaction-affecting",
        "R12-06 control: stylex.create inside class Widget implements Foo, Bar still triggers"
      );
      for (const kw of ["visiblePainted", "visibleFill", "visibleStroke"]) {
        assert.equal(
          classifyVisualDiff(mkDiff("src/a.ts", `+  pointer-events: ${kw};`)).bucket,
          "interaction-affecting",
          `R12-06: pointer-events: ${kw}; is classified as interaction-affecting`
        );
      }
      assert.equal(
        classifyVisualDiff(mkDiff("src/a.ts", "+  shape-rendering: crispEdges;")).bucket,
        "appearance-only",
        "R12-06: shape-rendering: crispEdges; is classified as appearance-only"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/a.ts", "+  text-rendering: optimizeLegibility;")).bucket,
        "appearance-only",
        "R12-06: text-rendering: optimizeLegibility; is classified as appearance-only"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/a.ts", "+  cursor: cursorType;")).bucket,
        "logic-only",
        "R12-06 control: cursor: cursorType; remains logic-only TS type"
      );
      assert.equal(
        classifyVisualDiff(mkDiff("src/a.ts", "+  pointer-events: visiblePainted[];")).bucket,
        "logic-only",
        "R12-06 control: pointer-events: visiblePainted[]; remains logic-only TS array type"
      );
    }

    // Owner identity regression matrix (audits r13, r13-3, r13-4, r13-5, r13-6, r13-7, r13-8, r13-9, r13-10, r13-11, r13-12, r13-13, r13-14, r13-15). Every historical case lives here, one row each:
    // [case, file, hunk, expected bucket]. A declaration, attribute or utility moved to another rule, block or element
    // is interaction-affecting; a reorder, re-indent or text edit inside the same owner is not. When siblings are added
    // or removed and an element cannot be paired uniquely by its text without interaction attributes and utilities, the
    // classifier fails toward interaction-affecting (the edited-class insertSibling row): a false positive only runs extra
    // runtime checks, a false negative skips them.
    {
      const mk = (file, body) => `diff --git a/${file} b/${file}\nindex 1111111..2222222 100644\n--- a/${file}\n+++ b/${file}\n${body}`;
      const OWNER_MATRIX = [
        ["r13 pointer-events .overlay -> .submit-button", "src/app.css", "@@ -1,6 +1,6 @@\n .overlay {\n-  pointer-events: none;\n }\n .submit-button {\n+  pointer-events: none;\n }\n", "interaction-affecting"],
        ["r13 disabled Save -> Cancel (adjacent single-line siblings)", "src/Button.tsx", "@@ -1,4 +1,4 @@\n export const A = () => <div>\n-  <button disabled>Save</button>\n-  <button>Cancel</button>\n+  <button>Save</button>\n+  <button disabled>Cancel</button>\n </div>;\n", "interaction-affecting"],
        ["r13 control: reorder within one rule", "src/app.css", "@@ -1,4 +1,4 @@\n .a {\n-  pointer-events: none;\n-  color: red;\n+  color: red;\n+  pointer-events: none;\n }\n", "logic-only"],
        ["r13 control: re-indented block", "src/app.css", "@@ -1,3 +1,3 @@\n-.a {\n-  pointer-events: none;\n-}\n+  .a {\n+    pointer-events: none;\n+  }\n", "logic-only"],
        ["r13 control: text edit on a disabled button", "src/Button.tsx", "@@ -1,3 +1,3 @@\n export const A = () => <div>\n-  <button disabled>Save</button>\n+  <button disabled>Save changes</button>\n </div>;\n", "appearance-only"],
        ["r13-3 control: declaration reordered past a context declaration", "src/app.css", "@@ -1,4 +1,4 @@\n .a {\n-  pointer-events: none;\n   color: red;\n+  pointer-events: none;\n }\n", "logic-only"],
        ["r13-3 control: attribute reordered past a context attribute", "src/B.tsx", "@@ -1,5 +1,5 @@\n export const A = () => <button\n-  disabled\n   onClick={x}\n+  disabled\n >Save</button>;\n", "logic-only"],
        ["r13-3 control: element moved past an unrelated sibling keeps its utilities", "src/B.tsx", "@@ -1,4 +1,4 @@\n export const A = () => <div>\n-  <button className=\"pointer-events-none\">a</button>\n   <span>x</span>\n+  <button className=\"pointer-events-none\">a</button>\n </div>;\n", "logic-only"],
        ["r13-3 control: sibling inserted before an edited disabled input (text matches)", "src/B.tsx", "@@ -1,3 +1,4 @@\n export const A = () => <div>\n-  <input disabled className=\"a\" />\n+  <input className=\"n\" />\n+  <input disabled className=\"a\" />\n </div>;\n", "appearance-only"],
        ["r13-3 insertSibling with an edited class: no unique match, fails toward interaction", "src/B.tsx", "@@ -1,3 +1,4 @@\n export const A = () => <div>\n-  <input disabled className=\"a\" />\n+  <input className=\"n\" />\n+  <input disabled className=\"b\" />\n </div>;\n", "interaction-affecting"],
        ["r13-3 disabled moved between two multi-line <button openers", "src/B.tsx", "@@ -1,8 +1,8 @@\n export const A = () => <div>\n   <button\n-    disabled\n   >Save</button>\n   <button\n+    disabled\n   >Cancel</button>\n </div>;\n", "interaction-affecting"],
        ["r13-4 pointer-events moved out of &:hover into the parent rule", "src/app.css", "@@ -1,6 +1,6 @@\n .a {\n   &:hover {\n-    pointer-events: none;\n     color: red;\n   }\n+  pointer-events: none;\n }\n", "interaction-affecting"],
        ["r13-4 pointer-events moved out of @media to a following rule", "src/app.css", "@@ -1,7 +1,7 @@\n @media (hover: hover) {\n   .a {\n-    pointer-events: none;\n     color: red;\n   }\n }\n+.a { pointer-events: none; }\n", "interaction-affecting"],
        ["r13-4 pointer-events moved from .a to a following single-line .b", "src/app.css", "@@ -1,4 +1,4 @@\n .a {\n-  pointer-events: none;\n   color: red;\n }\n+.b { pointer-events: none; }\n", "interaction-affecting"],
        ["r13-4 pointer-events moved between two single-line rules", "src/app.css", "@@ -1,2 +1,2 @@\n-.a { pointer-events: none; }\n-.b { color: red; }\n+.a { color: red; }\n+.b { pointer-events: none; }\n", "interaction-affecting"],
        ["r13-4 disabled Save -> Cancel while a third button is added", "src/B.tsx", "@@ -1,4 +1,5 @@\n export const A = () => <div>\n-  <button disabled>Save</button>\n-  <button>Cancel</button>\n+  <button>Save</button>\n+  <button disabled>Cancel</button>\n+  <button>Help</button>\n </div>;\n", "interaction-affecting"],
        ["r13-4 Tailwind pointer-events-none moved while a third link is added", "src/B.tsx", "@@ -1,4 +1,5 @@\n export const A = () => <div>\n-  <a className=\"pointer-events-none\">x</a>\n-  <a className=\"\">y</a>\n+  <a className=\"\">x</a>\n+  <a className=\"pointer-events-none\">y</a>\n+  <a className=\"\">z</a>\n </div>;\n", "interaction-affecting"],
        ["r13-4 disabled sibling deleted and the remaining button gains disabled", "src/B.tsx", "@@ -1,4 +1,3 @@\n export const A = () => <div>\n-  <button disabled>Save</button>\n-  <button>Cancel</button>\n+  <button disabled>Cancel</button>\n </div>;\n", "interaction-affecting"],
        ["r13-4 pointer-events moved between &:hover blocks of two parents", "src/app.css", "@@ -1,8 +1,8 @@\n .a {\n   &:hover {\n-    pointer-events: none;\n   }\n }\n .b {\n   &:hover {\n+    pointer-events: none;\n   }\n }\n", "interaction-affecting"],
        ["r13-4 pointer-events moved from a context rule to a renamed rule", "src/app.css", "@@ -1,6 +1,6 @@\n .a {\n-  pointer-events: none;\n }\n-.b {\n+.c {\n+  pointer-events: none;\n }\n", "interaction-affecting"],
        ["r13-4 Vue :disabled moved to the sibling button", "src/C.vue", "@@ -1,5 +1,5 @@\n <template>\n   <div>\n-    <button :disabled=\"x\">a</button>\n-    <button>b</button>\n+    <button>a</button>\n+    <button :disabled=\"x\">b</button>\n   </div>\n", "interaction-affecting"],
        ["r13-4 Svelte disabled moved to the sibling button", "src/C.svelte", "@@ -1,4 +1,4 @@\n <div>\n-  <button disabled={x}>a</button>\n-  <button>b</button>\n+  <button>a</button>\n+  <button disabled={x}>b</button>\n </div>\n", "interaction-affecting"],
        ["r13-4 utility moved from a multi-line opener to a following element", "src/B.tsx", "@@ -1,6 +1,6 @@\n export const A = () => <div>\n   <button\n-    className=\"pointer-events-none\"\n     onClick={x}\n   >Save</button>\n+  <span className=\"pointer-events-none\">hint</span>\n </div>;\n", "interaction-affecting"],
        ["r13-4 disabled moved to an existing button nested one level deeper", "src/B.tsx", "@@ -1,6 +1,6 @@\n export const A = () => <div>\n-  <button disabled>Save</button>\n   <section>\n-    <button>Save</button>\n+    <button disabled>Save</button>\n   </section>\n </div>;\n", "interaction-affecting"],
        ["r13-5 control: unchanged disabled button re-nested one level deeper", "src/B.tsx", "@@ -1,6 +1,6 @@\n export const A = () => <div>\n-  <button disabled>Save</button>\n   <section>\n+    <button disabled>Save</button>\n   </section>\n </div>;\n", "logic-only"],
        ["r13-5 bare disabled line moved between multi-line <Button openers with handlers", "src/B.tsx", "@@ -1,11 +1,11 @@\n export const A = () => <div>\n   <Button\n     onClick={save}\n-    disabled\n   />\n   <Button\n     onClick={cancel}\n+    disabled\n   />\n </div>;\n", "interaction-affecting"],
        ["r13-5 bare aria-hidden line moved between multi-line <div openers", "src/B.tsx", "@@ -1,11 +1,11 @@\n export const A = () => <section>\n   <div\n     id=\"a\"\n-    aria-hidden\n   >A</div>\n   <div\n     id=\"b\"\n+    aria-hidden\n   >B</div>\n </section>;\n", "interaction-affecting"],
        ["r13-5 control: disabled button wrapped in a new div", "src/B.tsx", "@@ -1,3 +1,5 @@\n export const A = () => <form>\n-  <button disabled={busy}>Save</button>\n+  <div className=\"row\">\n+    <button disabled={busy}>Save</button>\n+  </div>\n </form>;\n", "appearance-only"],
        ["r13-5 button wrapped in a new div and disabled={busy} -> disabled={!busy}", "src/B.tsx", "@@ -1,3 +1,5 @@\n export const A = () => <form>\n-  <button disabled={busy}>Save</button>\n+  <div className=\"row\">\n+    <button disabled={!busy}>Save</button>\n+  </div>\n </form>;\n", "interaction-affecting"],
        ["r13-6 multi-line <button disabled>Save deleted, <button>Cancel gains disabled (openers alike, bodies differ)", "src/A.html", "@@ -1,9 +1,6 @@\n <div>\n-  <button disabled>\n-    Save\n-  </button>\n-  <button>\n-    Cancel\n-  </button>\n+  <button disabled>\n+    Cancel\n+  </button>\n </div>\n", "interaction-affecting"],
        ["r13-6 single-line: one of two identical Go buttons deleted, the other gains disabled", "src/A.html", "@@ -1,5 +1,4 @@\n <div>\n-  <button disabled>Go</button>\n-  <button>Go</button>\n+  <button disabled>Go</button>\n </div>\n <p>x</p>\n", "interaction-affecting"],
        ["r13-6 control: unchanged multi-line disabled button wrapped in a new div", "src/A.html", "@@ -1,5 +1,7 @@\n <form>\n-  <button disabled>\n-    Save\n-  </button>\n+  <div class=\"row\">\n+    <button disabled>\n+      Save\n+    </button>\n+  </div>\n </form>\n", "appearance-only"],
        ["r13-4 control: swapped siblings keep their own disabled", "src/B.tsx", "@@ -1,4 +1,4 @@\n export const A = () => <div>\n-  <button disabled>Save</button>\n-  <button>Cancel</button>\n+  <button>Cancel</button>\n+  <button disabled>Save</button>\n </div>;\n", "logic-only"],
        ["r13-4 control: reorder inside a nested &:hover", "src/app.css", "@@ -1,6 +1,6 @@\n .a {\n   &:hover {\n-    pointer-events: none;\n     color: red;\n+    pointer-events: none;\n   }\n }\n", "logic-only"],
        ["r13-4 control: attribute reordered in a multi-line opener with an arrow handler", "src/B.tsx", "@@ -1,7 +1,7 @@\n export const A = () => <div>\n   <button\n-    disabled\n     onClick={() => {\n       go();\n     }}\n+    disabled\n   >Save</button>\n </div>;\n", "logic-only"],
        ["r13-4 control: sibling inserted, edited element still matches by stripped text", "src/B.tsx", "@@ -1,4 +1,5 @@\n export const A = () => <div>\n-  <button disabled>Save</button>\n+  <button>New</button>\n+  <button disabled>Save</button>\n   <button>Cancel</button>\n </div>;\n", "appearance-only"],
        ["r13-7 aria-disabled added", "src/B.tsx", "@@ -1,3 +1,3 @@\n export const A = () => <div>\n-  <button>Save</button>\n+  <button aria-disabled=\"true\">Save</button>\n </div>;\n", "interaction-affecting"],
        ["r13-7 inert added", "src/A.html", "@@ -1,3 +1,3 @@\n <div>\n-  <section>x</section>\n+  <section inert>x</section>\n </div>\n", "interaction-affecting"],
        ["r13-7 hidden attribute added", "src/A.html", "@@ -1,3 +1,3 @@\n <div>\n-  <button>Save</button>\n+  <button hidden>Save</button>\n </div>\n", "interaction-affecting"],
        ["r13-7 aria-readonly added", "src/A.html", "@@ -1,3 +1,3 @@\n <div>\n-  <input type=\"text\">\n+  <input type=\"text\" aria-readonly=\"true\">\n </div>\n", "interaction-affecting"],
        ["r13-7 onClick handler added", "src/B.tsx", "@@ -1,3 +1,3 @@\n export const A = () => <div>\n-  <div>Save</div>\n+  <div onClick={save}>Save</div>\n </div>;\n", "interaction-affecting"],
        ["r13-7 HTML onclick handler removed", "src/A.html", "@@ -1,3 +1,3 @@\n <div>\n-  <span onclick=\"go()\">Go</span>\n+  <span>Go</span>\n </div>\n", "interaction-affecting"],
        ["r13-7 Vue @click moved between multi-line openers", "src/C.vue", "@@ -1,12 +1,12 @@\n <template>\n   <div>\n     <button\n-      @click=\"save\"\n       class=\"a\"\n     >A</button>\n     <button\n       class=\"b\"\n+      @click=\"save\"\n     >B</button>\n   </div>\n </template>\n", "interaction-affecting"],
        ["r13-7 Svelte on:click moved to the sibling button", "src/C.svelte", "@@ -1,4 +1,4 @@\n <div>\n-  <button on:click={go}>a</button>\n-  <button>b</button>\n+  <button>a</button>\n+  <button on:click={go}>b</button>\n </div>\n", "interaction-affecting"],
        ["r13-7 aria-disabled moved between items of two cards", "src/B.tsx", "@@ -1,14 +1,14 @@\n export const A = () => <div>\n   <Card>\n-    <Item aria-disabled>\n+    <Item>\n       x\n     </Item>\n   </Card>\n   <Card>\n-    <Item>\n+    <Item aria-disabled>\n       y\n     </Item>\n   </Card>\n </div>;\n", "interaction-affecting"],
        ["r13-7 control: handler expression changed only (onClick={a} -> onClick={b})", "src/B.tsx", "@@ -1,3 +1,3 @@\n export const A = () => <div>\n-  <button onClick={save}>Save</button>\n+  <button onClick={saveDraft}>Save</button>\n </div>;\n", "appearance-only"],
        ["r13-7 control: open / once are not handlers", "src/A.html", "@@ -1,3 +1,3 @@\n <div>\n-  <details>x</details>\n+  <details open>x</details>\n </div>\n", "appearance-only"],
        ["r13-7 disabled moved between two buttons on one line", "src/B.tsx", "@@ -1,3 +1,3 @@\n export const A = () => <div>\n-  <button disabled>A</button><button>B</button>\n+  <button>A</button><button disabled>B</button>\n </div>;\n", "interaction-affecting"],
        ["r13-7 tabindex moved between two links on one line", "src/A.html", "@@ -1,3 +1,3 @@\n <nav>\n-  <a href=\"/a\" tabindex=\"-1\">A</a> | <a href=\"/b\">B</a>\n+  <a href=\"/a\">A</a> | <a href=\"/b\" tabindex=\"-1\">B</a>\n </nav>\n", "interaction-affecting"],
        ["r13-7 pointer-events-none moved between two links on one line", "src/B.tsx", "@@ -1,3 +1,3 @@\n export const A = () => <div>\n-  <a className=\"pointer-events-none\">A</a><a className=\"\">B</a>\n+  <a className=\"\">A</a><a className=\"pointer-events-none\">B</a>\n </div>;\n", "interaction-affecting"],
        ["r13-7 unchanged button moved into an existing inert container", "src/B.tsx", "@@ -1,6 +1,6 @@\n export const A = () => <div>\n-  <button onClick={go}>Save</button>\n   <div inert>\n+    <button onClick={go}>Save</button>\n   </div>\n </div>;\n", "interaction-affecting"],
        ["r13-7 unchanged button moved into an existing aria-hidden container", "src/B.tsx", "@@ -1,6 +1,6 @@\n export const A = () => <div>\n-  <button tabIndex={0}>Save</button>\n   <div aria-hidden=\"true\">\n+    <button tabIndex={0}>Save</button>\n   </div>\n </div>;\n", "interaction-affecting"],
        ["r13-7 plain button moved into an existing pointer-events-none container", "src/B.tsx", "@@ -1,6 +1,6 @@\n export const A = () => <div>\n-  <button>Save</button>\n   <div className=\"pointer-events-none\">\n+    <button>Save</button>\n   </div>\n </div>;\n", "interaction-affecting"],
        ["r13-7 plain button moved out of a disabled fieldset", "src/A.html", "@@ -1,6 +1,6 @@\n <form>\n   <fieldset disabled>\n-    <button>Save</button>\n   </fieldset>\n+  <button>Save</button>\n </form>\n", "interaction-affecting"],
        ["r13-7 control: Prettier collapses a multi-line opener with expression attributes", "src/B.tsx", "@@ -1,9 +1,3 @@\n export const A = () => <form>\n-  <button\n-    disabled={busy}\n-    tabIndex={-1}\n-    onClick={go}\n-  >\n-    Save\n-  </button>\n+  <button disabled={busy} tabIndex={-1} onClick={go}>Save</button>\n </form>;\n", "appearance-only"],
        ["r13-7 control: Prettier expands a single-line opener with expression attributes", "src/B.tsx", "@@ -1,3 +1,9 @@\n export const A = () => <form>\n-  <button disabled={busy} aria-hidden={true} onClick={go}>Save</button>\n+  <button\n+    disabled={busy}\n+    aria-hidden={true}\n+    onClick={go}\n+  >\n+    Save\n+  </button>\n </form>;\n", "appearance-only"],
        ["r13-8 control: <Icon /> inserted before a button with a handler on one line", "src/B.tsx", "@@ -1,3 +1,3 @@\n export const A = () => <ul>\n-  <li><button onClick={go}>Save</button></li>\n+  <li><Icon /><button onClick={go}>Save</button></li>\n </ul>;\n", "appearance-only"],
        ["r13-8 control: <Icon /> inserted before a cursor-pointer link on one line", "src/B.tsx", "@@ -1,3 +1,3 @@\n export const A = () => <ul>\n-  <li><a className=\"cursor-pointer\">Go</a></li>\n+  <li><Icon /><a className=\"cursor-pointer\">Go</a></li>\n </ul>;\n", "appearance-only"],
        ["r13-8 control: text and a tag inserted before a disabled button on one line", "src/A.html", "@@ -1,3 +1,3 @@\n <div>\n-  <p>Hi <b>x</b> <button disabled>Go</button></p>\n+  <p>Hi <b>x</b> <i>y</i> <button disabled>Go</button></p>\n </div>\n", "appearance-only"],
        ["r13-8 control: class renamed on a later element of the line", "src/B.tsx", "@@ -1,3 +1,3 @@\n export const A = () => <ul>\n-  <li><b className=\"a\" disabled>x</b></li>\n+  <li><b className=\"b\" disabled>x</b></li>\n </ul>;\n", "appearance-only"],
        ["r13-8 disabled moved between identical siblings on one line", "src/B.tsx", "@@ -1,3 +1,3 @@\n export const A = () => <ul>\n-  <li><b disabled>x</b><b>x</b></li>\n+  <li><b>x</b><b disabled>x</b></li>\n </ul>;\n", "interaction-affecting"],
        ["r13-8 cursor-pointer moved between identical siblings on one line", "src/B.tsx", "@@ -1,3 +1,3 @@\n export const A = () => <ul>\n-  <li><b className=\"cursor-pointer\">x</b><b>x</b></li>\n+  <li><b>x</b><b className=\"cursor-pointer\">x</b></li>\n </ul>;\n", "interaction-affecting"],
        ["r13-8 pointer-events-none moved from a continued opener to a child on the same line", "src/B.tsx", "@@ -1,4 +1,4 @@\n export const A = () => <div\n-  className=\"pointer-events-none\"><span className=\"x\">t</span>\n+  className=\"x\"><span className=\"pointer-events-none\">t</span>\n </div>;\n", "interaction-affecting"],
        ["r13-8 one of two identical links moved into an existing inert container", "src/B.tsx", "@@ -1,7 +1,7 @@\n export const A = () => <main>\n   <div>\n-    <a href=\"/x\">Go</a>\n     <a href=\"/x\">Go</a>\n   </div>\n   <div inert>\n+    <a href=\"/x\">Go</a>\n   </div>\n </main>;\n", "interaction-affecting"],
        ["r13-8 one of two identical buttons moved out of a disabled fieldset", "src/A.html", "@@ -1,7 +1,7 @@\n <form>\n   <fieldset disabled>\n-    <button>Save</button>\n     <button>Save</button>\n   </fieldset>\n+  <button>Save</button>\n </form>\n", "interaction-affecting"],
        ["r13-9 control: Prettier splits an inline button with a handler onto its own line","src/B.tsx","@@ -1,3 +1,5 @@\n export const A = () => <ul>\n-  <li><button onClick={go}>A</button></li>\n+  <li>\n+    <button onClick={go}>A</button>\n+  </li>\n </ul>;\n","appearance-only"],
        ["r13-9 control: Prettier joins an own-line button with a handler into its parent's line","src/B.tsx","@@ -1,5 +1,3 @@\n export const A = () => <ul>\n-  <li>\n-    <button onClick={go}>A</button>\n-  </li>\n+  <li><button onClick={go}>A</button></li>\n </ul>;\n","appearance-only"],
        ["r13-9 control: <Icon /> prepended before a top-level disabled button","src/B.tsx","@@ -1,3 +1,3 @@\n export const A = () => <ul>\n-  <button disabled>Go</button>\n+  <Icon /><button disabled>Go</button>\n </ul>;\n","appearance-only"],
        ["r13-9 control: Prettier splits two siblings, one with a multi-line opener","src/B.tsx","@@ -1,3 +1,8 @@\n export const A = () => <ul>\n-  <li><button onClick={go} disabled>A</button><a className=\"cursor-pointer\">B</a></li>\n+  <li>\n+    <button onClick={go} disabled>\n+      A\n+    </button>\n+    <a className=\"cursor-pointer\">B</a>\n+  </li>\n </ul>;\n","appearance-only"],
        ["r13-9 control: copy of an identical link removed and another added in the same list","src/A.html","@@ -1,4 +1,4 @@\n <ul>\n-  <li>Item</li>\n  <li>Item</li>\n+  <li>Item</li>\n </ul>\n","appearance-only"],
        ["r13-9 Prettier split with disabled added","src/B.tsx","@@ -1,3 +1,5 @@\n export const A = () => <ul>\n-  <li><button onClick={go}>A</button></li>\n+  <li>\n+    <button onClick={go} disabled>A</button>\n+  </li>\n </ul>;\n","interaction-affecting"],
        ["r13-9 Prettier join with the handler dropped","src/B.tsx","@@ -1,5 +1,3 @@\n export const A = () => <ul>\n-  <li>\n-    <button onClick={go}>A</button>\n-  </li>\n+  <li><button>A</button></li>\n </ul>;\n","interaction-affecting"],
        ["r13-9 Prettier split with disabled moved to the sibling","src/B.tsx","@@ -1,3 +1,6 @@\n export const A = () => <ul>\n-  <li><button disabled>A</button><button>B</button></li>\n+  <li>\n+    <button>A</button>\n+    <button disabled>B</button>\n+  </li>\n </ul>;\n","interaction-affecting"],
        ["r13-9 <Icon /> prepended and disabled dropped","src/B.tsx","@@ -1,3 +1,3 @@\n export const A = () => <ul>\n-  <button disabled>Go</button>\n+  <Icon /><button>Go</button>\n </ul>;\n","interaction-affecting"],
        ["r13-9 inline button moved onto its own line inside an existing inert container","src/B.tsx","@@ -1,5 +1,5 @@\n export const A = () => <main>\n-  <ul><li><button onClick={go}>A</button></li></ul>\n  <div inert>\n+    <button onClick={go}>A</button>\n  </div>\n </main>;\n","interaction-affecting"],
        ["r13-9 hidden moved to a sibling after an overflow-hidden token","src/B.tsx","@@ -1,3 +1,3 @@\n export const A = () => <ul>\n-  <li><span className=\"overflow-hidden hidden\">a</span><span>b</span></li>\n+  <li><span className=\"overflow-hidden\">a</span><span className=\"hidden\">b</span></li>\n </ul>;\n","interaction-affecting"],
        ["r13-9 hidden moved to a sibling when the element's text says hidden","src/B.tsx","@@ -1,3 +1,3 @@\n export const A = () => <ul>\n-  <li><b className=\"hidden\">hidden</b><b>x</b></li>\n+  <li><b>hidden</b><b className=\"hidden\">x</b></li>\n </ul>;\n","interaction-affecting"],
        ["r13-9 one of two identical links moved into an inert container that already holds a copy","src/B.tsx","@@ -1,9 +1,9 @@\n export const A = () => <main>\n  <div>\n-    <a href=\"/x\">Go</a>\n    <a href=\"/x\">Go</a>\n  </div>\n  <div inert>\n    <a href=\"/x\">Go</a>\n+    <a href=\"/x\">Go</a>\n  </div>\n </main>;\n","interaction-affecting"],
        ["r13-9 button moved into a disabled fieldset with its class changed","src/A.html","@@ -1,5 +1,5 @@\n <form>\n-  <button>Save</button>\n   <fieldset disabled>\n+    <button class=\"a\">Save</button>\n   </fieldset>\n </form>\n","interaction-affecting"],
        ["r13-9 button inline on a line inside a disabled fieldset moved onto its own line outside","src/A.html","@@ -1,5 +1,5 @@\n <form>\n   <fieldset disabled>\n-    <p><button>Go</button></p>\n   </fieldset>\n+  <button>Go</button>\n </form>\n","interaction-affecting"],
        ["r13-9 control: class renamed and text edited inside an inert container","src/B.tsx","@@ -1,3 +1,3 @@\n export const A = () => <div inert>\n-  <button className=\"a\">Save</button>\n+  <button className=\"b\">Save it</button>\n </div>;\n","appearance-only"],
        ["r13-9 control: plain wrap inside a disabled fieldset","src/A.html","@@ -1,5 +1,7 @@\n <form>\n   <fieldset disabled>\n-    <button>Go</button>\n+    <div>\n+      <button>Go</button>\n+    </div>\n   </fieldset>\n </form>\n","appearance-only"],
        ["r13-9 control: <Icon /> inserted before a button inside a disabled fieldset","src/A.html","@@ -1,5 +1,5 @@\n <form>\n   <fieldset disabled>\n-    <button>Go</button>\n+    <Icon /><button>Go</button>\n   </fieldset>\n </form>\n","appearance-only"],
        ["r13-10 <button> renamed <Button> and moved into an aria-hidden container", "src/B.tsx", "@@ -1,5 +1,5 @@\n export const A = () => <div>\n-  <button>Go</button>\n   <div aria-hidden=\"true\">\n+    <Button>Go</Button>\n   </div>\n </div>;\n", "interaction-affecting"],
        ["r13-10 <a> renamed <Link> and moved into an inert container", "src/B.tsx", "@@ -1,5 +1,5 @@\n export const A = () => <div>\n-  <a href=\"/x\">Go</a>\n   <div inert>\n+    <Link href=\"/x\">Go</Link>\n   </div>\n </div>;\n", "interaction-affecting"],
        ["r13-10 <a> renamed <Link> and moved into a pointer-events-none container", "src/B.tsx", "@@ -1,5 +1,5 @@\n export const A = () => <div>\n-  <a href=\"/x\">Go</a>\n   <div className=\"pointer-events-none\">\n+    <Link href=\"/x\">Go</Link>\n   </div>\n </div>;\n", "interaction-affecting"],
        ["r13-10 <img> renamed <Image> and moved into a hidden container", "src/B.tsx", "@@ -1,5 +1,5 @@\n export const A = () => <div>\n-  <img src=\"/a.png\" />\n   <div className=\"hidden\">\n+    <Image src=\"/a.png\" />\n   </div>\n </div>;\n", "interaction-affecting"],
        ["r13-10 control: <button> renamed <Button> in place", "src/B.tsx", "@@ -1,3 +1,3 @@\n export const A = () => <div>\n+  <Button>Go</Button>\n-  <button>Go</button>\n </div>;\n", "appearance-only"],
        ["r13-10 control: <a> renamed <Link> in place", "src/B.tsx", "@@ -1,3 +1,3 @@\n export const A = () => <div>\n+  <Link href=\"/x\">Go</Link>\n-  <a href=\"/x\">Go</a>\n </div>;\n", "appearance-only"],
        ["r13-10 control: link deleted from a flex nav while a footer link's text is edited", "src/L.tsx", "@@ -1,9 +1,8 @@\n export const L = () => <div>\n   <nav className=\"flex gap-4\">\n     <a href=\"/a\">A</a>\n-    <a href=\"/b\">B</a>\n   </nav>\n   <footer>\n+    <a href=\"/c\">Contact us</a>\n-    <a href=\"/c\">Contact</a>\n   </footer>\n </div>;\n", "appearance-only"],
        ["r13-10 control: link added to a flex nav while a header link's class is renamed", "src/L.tsx", "@@ -1,8 +1,9 @@\n export const L = () => <div>\n   <header>\n+    <a href=\"/\" className=\"logo-lg\">Home</a>\n-    <a href=\"/\" className=\"logo\">Home</a>\n   </header>\n   <nav className=\"flex gap-4\">\n     <a href=\"/a\">A</a>\n+    <a href=\"/b\">B</a>\n   </nav>\n </div>;\n", "appearance-only"],
        ["r13-10 control: Vue li added to a flex list while another list's li text is edited", "src/C.vue", "@@ -1,10 +1,11 @@\n <template>\n   <div>\n     <ul class=\"flex\">\n       <li>One</li>\n+      <li>Two</li>\n     </ul>\n     <ol>\n+      <li>First item</li>\n-      <li>First</li>\n     </ol>\n   </div>\n </template>\n", "appearance-only"],
        ["r13-10 control: link moved from a flex row into a grid column", "src/B.tsx", "@@ -1,7 +1,7 @@\n export const A = () => <nav>\n   <div className=\"flex\">\n-    <a href=\"/a\">A</a>\n   </div>\n   <div className=\"grid\">\n+    <a href=\"/a\">A</a>\n   </div>\n </nav>;\n", "logic-only"],
        ["r13-10 control: button wrapped in a div with an inline marginTop style", "src/B.tsx", "@@ -1,3 +1,5 @@\n export const A = () => <section>\n+  <div style={{ marginTop: 8 }}>\n+    <button onClick={go}>Go</button>\n+  </div>\n-  <button onClick={go}>Go</button>\n </section>;\n", "appearance-only"],
        ["r13-10 control: link moved into an existing div with an inline marginTop style", "src/B.tsx", "@@ -1,5 +1,5 @@\n export const A = () => <div>\n-  <a href=\"/x\">Go</a>\n   <div style={{ marginTop: 8 }}>\n+    <a href=\"/x\">Go</a>\n   </div>\n </div>;\n", "logic-only"],
        ["r13-10 link moved into a div styled display: none (JSX object)", "src/B.tsx", "@@ -1,5 +1,5 @@\n export const A = () => <div>\n-  <a href=\"/x\">Go</a>\n   <div style={{ display: \"none\" }}>\n+    <a href=\"/x\">Go</a>\n   </div>\n </div>;\n", "interaction-affecting"],
        ["r13-10 link moved into a div styled pointer-events: none (inline CSS)", "src/A.html", "@@ -1,5 +1,5 @@\n <div>\n-  <a href=\"/x\">Go</a>\n   <div style=\"pointer-events: none\">\n+    <a href=\"/x\">Go</a>\n   </div>\n </div>\n", "interaction-affecting"],
        ["r13-10 link moved into a div styled visibility: hidden", "src/B.tsx", "@@ -1,5 +1,5 @@\n export const A = () => <div>\n-  <a href=\"/x\">Go</a>\n   <div style={{ visibility: \"hidden\" }}>\n+    <a href=\"/x\">Go</a>\n   </div>\n </div>;\n", "interaction-affecting"],
        ["r13-10 <button> changed to <div>", "src/B.tsx", "@@ -1,3 +1,3 @@\n export const A = () => <div>\n+  <div className=\"btn\">Save</div>\n-  <button className=\"btn\">Save</button>\n </div>;\n", "interaction-affecting"],
        ["r13-10 <div> changed to <button>", "src/B.tsx", "@@ -1,3 +1,3 @@\n export const A = () => <div>\n+  <button className=\"btn\">Save</button>\n-  <div className=\"btn\">Save</div>\n </div>;\n", "interaction-affecting"],
        ["r13-10 <a href> changed to <span>", "src/B.tsx", "@@ -1,3 +1,3 @@\n export const A = () => <div>\n+  <span>Go</span>\n-  <a href=\"/x\">Go</a>\n </div>;\n", "interaction-affecting"],
        ["r13-10 Vue <button> changed to <div>", "src/C.vue", "@@ -1,5 +1,5 @@\n <template>\n   <div>\n+    <div class=\"b\">Go</div>\n-    <button class=\"b\">Go</button>\n   </div>\n </template>\n", "interaction-affecting"],
        ["r13-10 HTML <select> changed to <div>", "src/A.html", "@@ -1,3 +1,3 @@\n <form>\n+  <div name=\"a\"></div>\n-  <select name=\"a\"></select>\n </form>\n", "interaction-affecting"],
        ["r13-10 control: <div> changed to <section>", "src/B.tsx", "@@ -1,3 +1,3 @@\n export const A = () => <div>\n+  <section className=\"a\">x</section>\n-  <div className=\"a\">x</div>\n </div>;\n", "appearance-only"],
        ["r13-10 control: <span> changed to <a> without href", "src/B.tsx", "@@ -1,3 +1,3 @@\n export const A = () => <div>\n+  <a>Go</a>\n-  <span>Go</span>\n </div>;\n", "appearance-only"],
        ["r13-10 isDisabled added", "src/B.tsx", "@@ -1,3 +1,3 @@\n export const A = () => <div>\n+  <Button isDisabled>Go</Button>\n-  <Button>Go</Button>\n </div>;\n", "interaction-affecting"],
        ["r13-10 isReadOnly added", "src/B.tsx", "@@ -1,3 +1,3 @@\n export const A = () => <div>\n+  <Input isReadOnly />\n-  <Input />\n </div>;\n", "interaction-affecting"],
        ["r13-10 isInert added", "src/B.tsx", "@@ -1,3 +1,3 @@\n export const A = () => <div>\n+  <Panel isInert>x</Panel>\n-  <Panel>x</Panel>\n </div>;\n", "interaction-affecting"],
        ["r13-10 link moved into an existing isDisabled fieldset", "src/B.tsx", "@@ -1,5 +1,5 @@\n export const A = () => <div>\n-  <a href=\"/x\">Go</a>\n   <Fieldset isDisabled>\n+    <a href=\"/x\">Go</a>\n   </Fieldset>\n </div>;\n", "interaction-affecting"],
        ["r13-11 rename fallback: icon deleted in a hidden container while a Badge is added elsewhere (control)", "src/B.tsx", "@@ -1,5 +1,5 @@\n export const A = () => <header>\n+  <Badge>New</Badge>\n   <div className=\"hidden md:flex\">\n-    <MenuIcon />\n   </div>\n </header>;\n", "appearance-only"],
        ["r13-11 rename fallback: Spinner deleted in aria-hidden while an Avatar is added elsewhere (control)", "src/B.tsx", "@@ -1,5 +1,5 @@\n export const A = () => <div>\n   <span aria-hidden=\"true\">\n-    <Spinner />\n   </span>\n+  <Avatar user={u} />\n </div>;\n", "appearance-only"],
        ["r13-11 <a href> renamed <Link to> with the same text and moved into an inert container", "src/B.tsx", "@@ -1,5 +1,5 @@\n export const A = () => <div>\n-  <a href=\"/x\">Go</a>\n   <div inert>\n+    <Link to=\"/x\">Go</Link>\n   </div>\n </div>;\n", "interaction-affecting"],
        ["r13-11 control: a -> Link with span -> strong, link first", "src/B.tsx", "@@ -1,4 +1,4 @@\n export const A = () => <div>\n-  <a href=\"/\">Go</a>\n-  <span>Hi</span>\n+  <Link href=\"/\">Go</Link>\n+  <strong>Hi</strong>\n </div>;\n", "appearance-only"],
        ["r13-11 control: a -> Link with span -> strong on one line", "src/B.tsx", "@@ -1,3 +1,3 @@\n export const A = () => <p>\n-  <a href=\"/\">Go</a> <span>Hi</span>\n+  <Link href=\"/\">Go</Link> <strong>Hi</strong>\n </p>;\n", "appearance-only"],
        ["r13-11 control: link deleted while a div becomes a section", "src/B.tsx", "@@ -1,4 +1,3 @@\n export const A = () => <div>\n-  <a href=\"/b\">B</a>\n-  <div className=\"x\">t</div>\n+  <section className=\"x\">t</section>\n </div>;\n", "appearance-only"],
        ["r13-11 control: button deleted while a div becomes a section", "src/B.tsx", "@@ -1,4 +1,3 @@\n export const A = () => <div>\n-  <button>B</button>\n-  <div className=\"x\">t</div>\n+  <section className=\"x\">t</section>\n </div>;\n", "appearance-only"],
        ["r13-11 control: lone <a> renamed <Link>", "src/B.tsx", "@@ -1,3 +1,3 @@\n export const A = () => <nav>\n-  <a href=\"/x\">Go</a>\n+  <Link href=\"/x\">Go</Link>\n </nav>;\n", "appearance-only"],
        ["r13-11 control: lone <div> changed to <section>", "src/B.tsx", "@@ -1,3 +1,3 @@\n export const A = () => <main>\n-  <div className=\"a\">x</div>\n+  <section className=\"a\">x</section>\n </main>;\n", "appearance-only"],
        ["r13-11 link moved into a div with a multi-line style object (pointerEvents none)", "src/B.tsx", "@@ -1,7 +1,7 @@\n export const A = () => <div>\n-  <a href=\"/x\">Go</a>\n   <div style={{\n     pointerEvents: 'none',\n   }}>\n+    <a href=\"/x\">Go</a>\n   </div>\n </div>;\n", "interaction-affecting"],
        ["r13-11 link moved into a multi-line opener whose style object spans lines (display none)", "src/B.tsx", "@@ -1,9 +1,9 @@\n export const A = () => <div>\n-  <a href=\"/x\">Go</a>\n   <div\n     style={{\n       display: 'none',\n     }}\n   >\n+    <a href=\"/x\">Go</a>\n   </div>\n </div>;\n", "interaction-affecting"],
        ["r13-11 control: link moved into a div with a multi-line style object (marginTop)", "src/B.tsx", "@@ -1,7 +1,7 @@\n export const A = () => <div>\n-  <a href=\"/x\">Go</a>\n   <div style={{\n     marginTop: 8,\n   }}>\n+    <a href=\"/x\">Go</a>\n   </div>\n </div>;\n", "logic-only"],
        ["r13-11 link moved into a div with a ternary pointerEvents style", "src/B.tsx", "@@ -1,5 +1,5 @@\n export const A = () => <div>\n-  <a href=\"/x\">Go</a>\n   <div style={{ pointerEvents: busy ? 'none' : 'auto' }}>\n+    <a href=\"/x\">Go</a>\n   </div>\n </div>;\n", "interaction-affecting"],
        ["r13-11 link moved into a div with a ternary display style", "src/B.tsx", "@@ -1,5 +1,5 @@\n export const A = () => <div>\n-  <a href=\"/x\">Go</a>\n   <div style={{ display: open ? \"block\" : \"none\" }}>\n+    <a href=\"/x\">Go</a>\n   </div>\n </div>;\n", "interaction-affecting"],
        ["r13-11 link moved into an MUI Box with a breakpoint display none", "src/B.tsx", "@@ -1,5 +1,5 @@\n export const A = () => <Box>\n-  <a href=\"/x\">Go</a>\n   <Box sx={{ display: { xs: 'none', md: 'block' } }}>\n+    <a href=\"/x\">Go</a>\n   </Box>\n </Box>;\n", "interaction-affecting"],
        ["r13-11 control: link moved into a div styled with a display variable", "src/B.tsx", "@@ -1,5 +1,5 @@\n export const A = () => <div>\n-  <a href=\"/x\">Go</a>\n   <div style={{ display: noneOrBlock }}>\n+    <a href=\"/x\">Go</a>\n   </div>\n </div>;\n", "logic-only"],
        ["r13-11 <a> gains href", "src/B.tsx", "@@ -1,3 +1,3 @@\n export const A = () => <nav>\n-  <a>Go</a>\n+  <a href=\"/x\">Go</a>\n </nav>;\n", "interaction-affecting"],
        ["r13-11 <a> loses href", "src/B.tsx", "@@ -1,3 +1,3 @@\n export const A = () => <nav>\n-  <a href=\"/x\">Go</a>\n+  <a>Go</a>\n </nav>;\n", "interaction-affecting"],
        ["r13-11 control: <a> href value changed", "src/B.tsx", "@@ -1,3 +1,3 @@\n export const A = () => <nav>\n-  <a href=\"/x\">Go</a>\n+  <a href=\"/y\">Go</a>\n </nav>;\n", "appearance-only"],
        ["r13-11 svg <a xlink:href> changed to <g>", "src/A.html", "@@ -1,3 +1,3 @@\n <svg>\n-  <a xlink:href=\"#x\"><circle r=\"2\"/></a>\n+  <g><circle r=\"2\"/></g>\n </svg>\n", "interaction-affecting"],
        ["r13-11 svg <g> changed to <a xlinkHref>", "src/B.tsx", "@@ -1,3 +1,3 @@\n export const I = () => <svg>\n-  <g><circle r=\"2\" /></g>\n+  <a xlinkHref=\"#x\"><circle r=\"2\" /></a>\n </svg>;\n", "interaction-affecting"],
        ["r13-11 <div> changed to <video controls>", "src/A.html", "@@ -1,3 +1,3 @@\n <main>\n-  <div>v</div>\n+  <video controls>v</video>\n </main>\n", "interaction-affecting"],
        ["r13-11 control: <div> changed to <video> without controls", "src/A.html", "@@ -1,3 +1,3 @@\n <main>\n-  <div>v</div>\n+  <video>v</video>\n </main>\n", "appearance-only"],
        ["r13-11 <p> changed to a contenteditable <div>", "src/A.html", "@@ -1,3 +1,3 @@\n <main>\n-  <p>v</p>\n+  <div contenteditable>v</div>\n </main>\n", "interaction-affecting"],
        ["r13-11 <label> changed to <span>", "src/A.html", "@@ -1,3 +1,3 @@\n <form>\n-  <label for=\"q\">Q</label>\n+  <span>Q</span>\n </form>\n", "interaction-affecting"],
        ["r13-12 <button> replaced by two divs","src/B.tsx","@@ -1,3 +1,4 @@\n export const A = () => <div className=\"bar\">\n-  <button type=\"button\">Save</button>\n+  <div className=\"label\">Save</div>\n+  <div className=\"hint\">Ctrl+S</div>\n </div>;\n","interaction-affecting"],
        ["r13-12 <button> replaced by a span and an icon span","src/B.tsx","@@ -1,3 +1,4 @@\n export const A = () => <div className=\"bar\">\n-  <button className=\"btn\">Save</button>\n+  <span className=\"btn\">Saved</span>\n+  <span className=\"icon\" />\n </div>;\n","interaction-affecting"],
        ["r13-12 HTML <a href> replaced by two spans","src/A.html","@@ -1,3 +1,4 @@\n <nav>\n-  <a href=\"/docs\">Docs</a>\n+  <span class=\"muted\">Docs</span>\n+  <span class=\"badge\">soon</span>\n </nav>\n","interaction-affecting"],
        ["r13-12 Vue <a href> replaced by two spans","src/C.vue","@@ -1,5 +1,6 @@\n <template>\n   <nav>\n-    <a href=\"/docs\" class=\"l\">Docs</a>\n+    <span class=\"l\">Docs (soon)</span>\n+    <span class=\"tag\">new</span>\n   </nav>\n </template>\n","interaction-affecting"],
        ["r13-12 two buttons replaced by one div","src/B.tsx","@@ -1,4 +1,3 @@\n export const A = () => <div className=\"bar\">\n-  <button className=\"a\">Save</button>\n-  <button className=\"b\">Cancel</button>\n+  <div className=\"c\">Read only</div>\n </div>;\n","interaction-affecting"],
        ["r13-12 HTML <input> replaced by two paragraphs","src/A.html","@@ -1,3 +1,4 @@\n <form>\n-  <input name=\"q\" placeholder=\"Search\">\n+  <p class=\"q\">Search disabled</p>\n+  <p class=\"note\">later</p>\n </form>\n","interaction-affecting"],
        ["r13-12 control: color edit in a multi-line style with a display ternary, child text edited","src/B.tsx","@@ -1,8 +1,8 @@\n export const A = () => <div\n   style={{\n     display: open ? 'block' : 'none',\n-    color: 'red',\n+    color: 'blue',\n   }}\n >\n-  <p>Hello</p>\n+  <p>Hello there</p>\n </div>;\n","appearance-only"],
        ["r13-12 control: color edit beside a display ternary on one line, child text edited","src/B.tsx","@@ -1,3 +1,3 @@\n-export const A = () => <div style={{ display: open ? 'block' : 'none', color: 'red' }}>\n+export const A = () => <div style={{ display: open ? 'block' : 'none', color: 'blue' }}>\n-  <p>Hello</p>\n+  <p>Hello there</p>\n </div>;\n","appearance-only"],
        ["r13-12 control: MUI sx padding edit beside a breakpoint display, child text edited","src/B.tsx","@@ -1,6 +1,6 @@\n export const A = () => <Box sx={{\n   display: { xs: 'none', md: 'flex' },\n-  p: 2,\n+  p: 3,\n }}>\n-  <Typography>Hi</Typography>\n+  <Typography>Hello</Typography>\n </Box>;\n","appearance-only"],
        ["r13-12 control: Vue :style color edit beside a display ternary, child text edited","src/C.vue","@@ -1,5 +1,5 @@\n <template>\n-  <div :style=\"{ display: open ? 'block' : 'none', color: a }\">\n+  <div :style=\"{ display: open ? 'block' : 'none', color: b }\">\n-    <p>Hi</p>\n+    <p>Hello</p>\n   </div>\n </template>\n","appearance-only"],
        ["r13-12 display ternary turned to a fixed none beside a color edit","src/B.tsx","@@ -1,3 +1,3 @@\n-export const A = () => <div style={{ display: open ? 'block' : 'flex', color: 'red' }}>\n+export const A = () => <div style={{ display: 'none', color: 'blue' }}>\n-  <button onClick={go}>Go</button>\n+  <button onClick={go}>Go now</button>\n </div>;\n","interaction-affecting"],
        ["r13-12 <button> changed to <div> while a same-identity span is deleted in another parent","src/B.tsx","@@ -1,8 +1,7 @@\n export const A = () => <div>\n   <main>\n-    <button type=\"button\">Save</button>\n+    <div className=\"x\">Save</div>\n   </main>\n   <aside>\n-    <span className=\"x\">Save</span>\n   </aside>\n </div>;\n","interaction-affecting"],
        ["r13-12 <div> changed to <button> while a same-identity p is added in another parent","src/B.tsx","@@ -1,7 +1,8 @@\n export const A = () => <div>\n   <main>\n-    <div className=\"y\">Save</div>\n+    <button className=\"x\">Save</button>\n   </main>\n   <aside>\n+    <p className=\"y\">Save</p>\n   </aside>\n </div>;\n","interaction-affecting"],
        ["r13-12 <video> loses controls","src/A.html","@@ -1,3 +1,3 @@\n <main>\n-  <video controls src=\"a.mp4\"></video>\n+  <video src=\"a.mp4\"></video>\n </main>\n","interaction-affecting"],
        ["r13-12 <audio> gains controls","src/C.vue","@@ -1,3 +1,3 @@\n <template>\n-  <audio :src=\"s\"></audio>\n+  <audio controls :src=\"s\"></audio>\n </template>\n","interaction-affecting"],
        ["r13-12 contentEditable removed","src/B.tsx","@@ -1,3 +1,3 @@\n export const A = () => <main>\n-  <div contentEditable>x</div>\n+  <div>x</div>\n </main>;\n","interaction-affecting"],
        ["r13-12 contentEditable false to true","src/B.tsx","@@ -1,3 +1,3 @@\n export const A = () => <main>\n-  <div contentEditable={false}>x</div>\n+  <div contentEditable={true}>x</div>\n </main>;\n","interaction-affecting"],
        ["r13-12 HTML contenteditable added","src/A.html","@@ -1,3 +1,3 @@\n <main>\n-  <p class=\"note\">x</p>\n+  <p class=\"note\" contenteditable>x</p>\n </main>\n","interaction-affecting"],
        ["r13-12 <area> loses href","src/A.html","@@ -1,3 +1,3 @@\n <map name=\"m\">\n-  <area shape=\"rect\" coords=\"0,0,9,9\" href=\"/x\">\n+  <area shape=\"rect\" coords=\"0,0,9,9\">\n </map>\n","interaction-affecting"],
        ["r13-12 control: <video controls> source changed","src/A.html","@@ -1,3 +1,3 @@\n <main>\n-  <video controls src=\"a.mp4\"></video>\n+  <video controls src=\"b.mp4\"></video>\n </main>\n","appearance-only"],
        ["r13-12 control: text edited in a contentEditable div","src/B.tsx","@@ -1,3 +1,3 @@\n export const A = () => <main>\n-  <div contentEditable className=\"note\">Draft</div>\n+  <div contentEditable className=\"note\">Draft 2</div>\n </main>;\n","appearance-only"],
        ["r13-12 control: <area> href value changed","src/A.html","@@ -1,3 +1,3 @@\n <map name=\"m\">\n-  <area shape=\"rect\" coords=\"0,0,9,9\" href=\"/x\">\n+  <area shape=\"rect\" coords=\"0,0,9,9\" href=\"/y\">\n </map>\n","appearance-only"],
        ["r13-12 control: <div> replaced by two spans","src/B.tsx","@@ -1,3 +1,4 @@\n export const A = () => <div className=\"bar\">\n-  <div className=\"a\">Save</div>\n+  <span className=\"b\">Save</span>\n+  <span className=\"c\">Now</span>\n </div>;\n","appearance-only"],
        ["r13-12 control: span moved between parents while a sibling div's text is edited","src/B.tsx","@@ -1,7 +1,8 @@\n export const A = () => <div>\n   <main>\n-    <div className=\"y\">Hi</div>\n+    <div className=\"y\">Hello</div>\n   </main>\n   <aside>\n+    <span className=\"z\">Note</span>\n   </aside>\n </div>;\n","appearance-only"],
        ["r13-12 href moved from one link to its sibling", "src/B.tsx", "@@ -1,4 +1,4 @@\n export const A = () => <nav>\n-  <a href=\"/x\">One</a>\n-  <a>Two</a>\n+  <a>One</a>\n+  <a href=\"/y\">Two</a>\n </nav>;\n", "interaction-affecting"],
        ["r13-12 button and div swapped", "src/B.tsx", "@@ -1,4 +1,4 @@\n export const A = () => <main>\n-  <button>A</button>\n-  <div>B</div>\n+  <span>A</span>\n+  <button>B</button>\n </main>;\n", "interaction-affecting"],
        ["r13-12 link turned span while a same-text span is deleted elsewhere", "src/B.tsx", "@@ -1,8 +1,7 @@\n export const A = () => <div>\n   <nav>\n-    <a href=\"/s\">Save</a>\n+    <span>Save</span>\n   </nav>\n   <p>\n-    <span>Save</span>\n   </p>\n </div>;\n", "interaction-affecting"],
        ["r13-12 hunk starts inside a multi-line style object: pointerEvents changed", "src/B.tsx", "@@ -20,4 +20,4 @@\n     color: 'red',\n-    pointerEvents: 'auto',\n+    pointerEvents: 'none',\n   }}>\n     <button onClick={go}>Go</button>\n", "interaction-affecting"],
        ["r13-12 hunk starts inside a Vue :style object: display changed", "src/C.vue", "@@ -20,5 +20,5 @@\n       color: c,\n-      display: 'block',\n+      display: shown ? 'block' : 'none',\n     }\"\n   >\n     <button @click=\"go\">Go</button>\n", "interaction-affecting"],
        ["r13-12 control: two links reordered", "src/B.tsx", "@@ -1,4 +1,4 @@\n export const A = () => <nav>\n-  <a href=\"/a\">A</a>\n   <a href=\"/b\">B</a>\n+  <a href=\"/a\">A</a>\n </nav>;\n", "logic-only"],
        ["r13-12 control: button class and a same-text span class edited", "src/B.tsx", "@@ -1,4 +1,4 @@\n export const A = () => <div>\n-  <button className=\"a\">Save</button>\n+  <button className=\"b\">Save</button>\n-  <span>Save</span>\n+  <span className=\"x\">Save</span>\n </div>;\n", "appearance-only"],
        ["r13-12 control: <a> renamed <Link> while a same-text span is deleted", "src/B.tsx", "@@ -1,4 +1,3 @@\n export const A = () => <div>\n-  <a href=\"/d\">Docs</a>\n+  <Link href=\"/d\">Docs</Link>\n-  <span>Docs</span>\n </div>;\n", "appearance-only"],
        ["r13-12 control: hunk starts inside an sx object: color changed", "src/B.tsx", "@@ -20,4 +20,4 @@\n     p: 2,\n-    color: 'red',\n+    color: 'blue',\n   }}>\n     <Button onClick={go}>Go</Button>\n", "logic-only"],
        ["r13-12 control: hunk starts inside a Vue :style object: fontSize changed", "src/C.vue", "@@ -20,5 +20,5 @@\n       color: c,\n-      fontSize: '12px',\n+      fontSize: '13px',\n     }\"\n   >\n     <button @click=\"go\">Go</button>\n", "logic-only"],
        ["r13-13 control: <button> -> <Button> while a same-text h1 is restyled","src/B.tsx","@@ -1,5 +1,5 @@\n export const A = () => <form>\n-  <h1 className=\"text-2xl\">Sign up</h1>\n+  <h1 className=\"text-3xl\">Sign up</h1>\n   <input name=\"e\" />\n-  <button type=\"submit\">Sign up</button>\n+  <Button type=\"submit\">Sign up</Button>\n </form>;\n","appearance-only"],
        ["r13-13 control: <a> -> <Link> while a same-text span is restyled","src/B.tsx","@@ -1,4 +1,4 @@\n export const A = () => <nav>\n-  <span className=\"crumb\">Settings</span>\n+  <span className=\"crumb font-medium\">Settings</span>\n-  <a href=\"/settings\">Settings</a>\n+  <Link href=\"/settings\">Settings</Link>\n </nav>;\n","appearance-only"],
        ["r13-13 control: button relabelled to the text of a restyled paragraph","src/B.tsx","@@ -1,4 +1,4 @@\n export const A = () => <div>\n-  <button onClick={s}>Submit</button>\n+  <button onClick={s}>OK</button>\n-  <p>OK</p>\n+  <p className=\"m\">OK</p>\n </div>;\n","appearance-only"],
        ["r13-13 control: hunk starts inside an inline Chart.js options object: grid display toggled","src/B.tsx","@@ -20,7 +20,7 @@\n       scales: {\n         x: {\n-          grid: { display: true },\n+          grid: { display: false },\n         },\n       },\n     }}\n   />\n","logic-only"],
        ["r13-13 hunk starts inside an sx object: pointerEvents changed under '&:hover'","src/B.tsx","@@ -20,6 +20,6 @@\n     p: 2,\n     '&:hover': {\n-      pointerEvents: 'auto',\n+      pointerEvents: 'none',\n     },\n   }}>\n     <Button onClick={go}>Go</Button>\n","interaction-affecting"],
        ["r13-14 link turned span while a same-text span is deleted, a same-text Tooltip restyled","src/B.tsx","@@ -1,9 +1,8 @@\n export const A = () => <div>\n   <nav>\n-    <a href=\"/s\">Save</a>\n+    <span>Save</span>\n   </nav>\n   <p>\n-    <span>Save</span>\n   </p>\n-  <Tooltip a=\"1\">Save</Tooltip>\n+  <Tooltip a=\"2\">Save</Tooltip>\n </div>;\n","interaction-affecting"],
        ["r13-14 href moved to a sibling link, same-text Badges restyled","src/B.tsx","@@ -1,6 +1,6 @@\n export const A = () => <nav>\n-  <a href=\"/x\">One</a>\n-  <a>Two</a>\n+  <a>One</a>\n+  <a href=\"/y\">Two</a>\n-  <Badge>One</Badge>\n-  <Badge>Two</Badge>\n+  <Badge v>One</Badge>\n+  <Badge v>Two</Badge>\n </nav>;\n","interaction-affecting"],
        ["r13-14 button and div swapped, same-text Kbd restyled","src/B.tsx","@@ -1,6 +1,6 @@\n export const A = () => <main>\n-  <button>A</button>\n-  <div>B</div>\n+  <span>A</span>\n+  <button>B</button>\n-  <Kbd>A</Kbd>\n+  <Kbd x>A</Kbd>\n-  <Kbd>B</Kbd>\n+  <Kbd x>B</Kbd>\n </main>;\n","interaction-affecting"],
        ["r13-14 <button> changed to <div> while a same-text span is deleted and an unrelated button added","src/B.tsx","@@ -1,8 +1,8 @@\n export const A = () => <div>\n   <main>\n-    <button type=\"button\">Save</button>\n+    <div className=\"x\">Save</div>\n   </main>\n   <aside>\n-    <span className=\"x\">Save</span>\n   </aside>\n+  <button>Help</button>\n </div>;\n","interaction-affecting"],
        ["r13-14 hunk starts inside an sx object: display changed in a ...(collapsed && { block","src/B.tsx","@@ -20,6 +20,6 @@\n     p: 2,\n     ...(collapsed && {\n-      display: 'block',\n+      display: 'none',\n     }),\n   }}>\n     <Button onClick={go}>Go</Button>\n","interaction-affecting"],
        ["r13-14 hunk starts inside an sx object: display changed in a one-line ...(open ? {...} : {...})","src/B.tsx","@@ -20,4 +20,4 @@\n     p: 2,\n-    ...(open ? { display: 'flex' } : {}),\n+    ...(open ? { display: 'flex' } : { display: 'none' }),\n   }}>\n     <Button onClick={go}>Go</Button>\n","interaction-affecting"],
        ["r13-14 hunk starts inside an sx object: pointerEvents changed under '&:hover': open ? {","src/B.tsx","@@ -20,6 +20,6 @@\n     p: 2,\n     '&:hover': open ? {\n-      pointerEvents: 'auto',\n+      pointerEvents: 'none',\n     } : {},\n   }}>\n     <Button onClick={go}>Go</Button>\n","interaction-affecting"],
        ["r13-14 control: hunk starts inside an onClick handler: setStyle({ display }) value changed","src/B.tsx","@@ -20,6 +20,6 @@\n       setOpen(false);\n-      setStyle({ display: 'flex' });\n+      setStyle({ display: 'grid' });\n     }}\n   >\n     Close\n   </button>\n","logic-only"],
        ["r13-14 control: hunk starts inside Chart.js v2 options: xAxes[0].display toggled","src/B.tsx","@@ -20,7 +20,7 @@\n       scales: {\n         xAxes: [{\n-          display: true,\n+          display: false,\n         }],\n       },\n     }}\n   />\n","logic-only"],
        ["r13-15 link turned span while a sibling link (distinct href) is relabelled and a same-text span deleted","src/B.tsx","@@ -1,9 +1,8 @@\n export const A = () => <div>\n   <nav>\n-    <a className=\"l\" href=\"/save\">Save</a>\n-    <a className=\"l\" href=\"/docs\">Docs</a>\n+    <span className=\"l\">Save</span>\n+    <a className=\"l\" href=\"/docs\">Help</a>\n   </nav>\n   <p>\n-    <span>Save</span>\n   </p>\n </div>;\n","interaction-affecting"],
        ["r13-15 link turned span while a sibling link (identical opener) is relabelled and a same-text span deleted","src/B.tsx","@@ -1,9 +1,8 @@\n export const A = () => <div>\n   <nav>\n-    <a href=\"/s\">Save</a>\n-    <a href=\"/s\">Docs</a>\n+    <span>Save</span>\n+    <a href=\"/s\">Help</a>\n   </nav>\n   <p>\n-    <span>Save</span>\n   </p>\n </div>;\n","interaction-affecting"],
        ["r13-15 control: link relabelled to the text of a restyled span","src/B.tsx","@@ -1,6 +1,6 @@\n export const A = () => <div>\n   <nav>\n-    <a className=\"l\" href=\"/docs\">Docs</a>\n+    <a className=\"l\" href=\"/docs\">Help</a>\n   </nav>\n-  <span>Help</span>\n+  <span className=\"b\">Help</span>\n </div>;\n","appearance-only"],
        ["r13-16 control: button relabelled beside a new identical-opener sibling, same-text heading restyled", "src/B.tsx", "@@ -1,6 +1,7 @@\n export const A = () => <div>\n-  <h2 className=\"title\">Delete</h2>\n+  <h2 className=\"title lg\">Delete</h2>\n   <footer>\n-    <button className=\"btn\">Delete</button>\n+    <button className=\"btn\">Remove</button>\n+    <button className=\"btn\">Cancel</button>\n   </footer>\n </div>;\n", "appearance-only"],
        ["r13-16 control: button relabelled beside a deleted identical-opener sibling, same-text heading restyled", "src/B.tsx", "@@ -1,7 +1,6 @@\n export const A = () => <div>\n-  <h2 className=\"title\">Delete</h2>\n+  <h2 className=\"title lg\">Delete</h2>\n   <footer>\n-    <button className=\"btn\">Delete</button>\n-    <button className=\"btn\">Cancel</button>\n+    <button className=\"btn\">Remove</button>\n   </footer>\n </div>;\n", "appearance-only"],
        ["r13-16 button turned span beside a restyled same-text span in its parent while a sibling is relabelled", "src/B.tsx", "@@ -1,7 +1,7 @@\n export const A = () => <div>\n   <main>\n-    <span className=\"x\">Save</span>\n-    <button className=\"btn\">Save</button>\n-    <button className=\"btn\">Edit</button>\n+    <span className=\"x y\">Save</span>\n+    <span className=\"x\">Save</span>\n+    <button className=\"btn\">Edit now</button>\n   </main>\n </div>;\n", "interaction-affecting"],
        ["r13-17 link turned span while an identical-opener sibling is relabelled and a same-text span in its own parent deleted", "src/B.tsx", "@@ -1,7 +1,6 @@\n export const A = () => <div>\n   <nav>\n-    <a href=\"/s\">Save</a>\n-    <a href=\"/s\">Docs</a>\n-    <span className=\"hint\">Save</span>\n+    <span>Save</span>\n+    <a href=\"/s\">Help</a>\n   </nav>\n </div>;\n", "interaction-affecting"],
        ["r13-17 button turned same-text h2 while a sibling button is relabelled and the old h2 in its parent deleted", "src/B.tsx", "@@ -1,7 +1,6 @@\n export const A = () => (\n   <div>\n-    <button className=\"b\">Delete</button>\n-    <button className=\"b\">Save</button>\n-    <h2 className=\"t\">Delete</h2>\n+    <h2 className=\"b\">Delete</h2>\n+    <button className=\"b\">Edit</button>\n   </div>\n );\n", "interaction-affecting"],
        ["r13-17 button deleted beside a restyled same-text h2 in its own parent while a sibling is relabelled", "src/B.tsx", "@@ -1,7 +1,6 @@\n export const A = () => (\n   <div>\n-    <button className=\"b\">Delete</button>\n-    <button className=\"b\">Save</button>\n-    <h2 className=\"t\">Delete</h2>\n+    <button className=\"b\">Edit</button>\n+    <h2 className=\"t2\">Delete</h2>\n   </div>\n );\n", "interaction-affecting"],
        ["r13-17 two buttons deleted beside a restyled same-text h2 in their parent while a sibling is relabelled", "src/B.tsx", "@@ -1,8 +1,6 @@\n export const A = () => (\n   <div>\n-    <button className=\"b\">Delete</button>\n-    <button className=\"b\">Delete</button>\n-    <button className=\"b\">Save</button>\n-    <h2 className=\"t\">Delete</h2>\n+    <button className=\"b\">Edit</button>\n+    <h2 className=\"t2\">Delete</h2>\n   </div>\n );\n", "interaction-affecting"],
        ["r13-18 control: button relabelled beside a deleted identical-opener sibling and a deleted same-text hint in its parent, same-text heading restyled", "src/B.tsx", "@@ -1,9 +1,7 @@\n export const A = () => <section>\n-  <h2 className=\"title\">Delete</h2>\n+  <h2 className=\"title lg\">Delete</h2>\n   <footer>\n-    <button className=\"btn\">Delete</button>\n-    <button className=\"btn\">Cancel</button>\n+    <button className=\"btn\">Remove</button>\n     <Spacer />\n-    <span className=\"hint\">Delete</span>\n   </footer>\n </section>;\n", "appearance-only"],
        ["r13-19 link turned span in nav (its hint replaced) while a footer button of the text is relabelled beside a deleted sibling and same-text hint", "src/B.tsx", "@@ -1,13 +1,10 @@\n export const A = () => <section>\n   <footer>\n-    <button className=\"btn\">Save</button>\n-    <button className=\"btn\">Cancel</button>\n+    <button className=\"btn\">Remove</button>\n     <Spacer />\n-    <span className=\"hint\">Save</span>\n   </footer>\n   <nav>\n-    <a href=\"/s\">Save</a>\n-    <span className=\"hint\">Save</span>\n+    <span className=\"hint\">Save</span>\n     <Spacer />\n   </nav>\n </section>;\n", "interaction-affecting"],
        ["r13-19 link turned span in nav (its hint replaced) while a footer button of the text is relabelled beside a deleted sibling", "src/B.tsx", "@@ -1,12 +1,10 @@\n export const A = () => <section>\n   <footer>\n-    <button className=\"btn\">Save</button>\n-    <button className=\"btn\">Cancel</button>\n+    <button className=\"btn\">Remove</button>\n     <Spacer />\n   </footer>\n   <nav>\n-    <a href=\"/s\">Save</a>\n-    <span className=\"hint\">Save</span>\n+    <span className=\"hint\">Save</span>\n     <Spacer />\n   </nav>\n </section>;\n", "interaction-affecting"],
        ["r13-19 link turned bare span in nav while a footer button of the text is relabelled beside a deleted sibling and same-text hint", "src/B.tsx", "@@ -1,11 +1,8 @@\n export const A = () => <section>\n   <footer>\n-    <button className=\"btn\">Save</button>\n-    <button className=\"btn\">Cancel</button>\n+    <button className=\"btn\">Done</button>\n-    <span className=\"hint\">Save</span>\n   </footer>\n   <nav>\n-    <a href=\"/save\">Save</a>\n-    <span className=\"hint\">Save</span>\n+    <span>Save</span>\n   </nav>\n </section>;\n", "interaction-affecting"],
        ["r13-19 link turned bare span in nav while a footer button of the text is relabelled beside a deleted sibling", "src/B.tsx", "@@ -1,10 +1,8 @@\n export const A = () => <section>\n   <footer>\n-    <button className=\"btn\">Save</button>\n-    <button className=\"btn\">Cancel</button>\n+    <button className=\"btn\">Done</button>\n   </footer>\n   <nav>\n-    <a href=\"/save\">Save</a>\n-    <span className=\"hint\">Save</span>\n+    <span>Save</span>\n   </nav>\n </section>;\n", "interaction-affecting"],
        ["r13-19 link deleted beside a restyled same-text span in nav while a footer button of the text is relabelled", "src/B.tsx", "@@ -1,11 +1,8 @@\n export const A = () => <section>\n   <footer>\n-    <button className=\"btn\">Save</button>\n-    <button className=\"btn\">Cancel</button>\n+    <button className=\"btn\">Done</button>\n-    <span className=\"hint\">Save</span>\n   </footer>\n   <nav>\n-    <a href=\"/save\">Save</a>\n-    <span className=\"hint\">Save</span>\n+    <span className=\"hint lg\">Save</span>\n   </nav>\n </section>;\n", "interaction-affecting"],
        ["r13-19 link turned span in nav while a footer button of the text is relabelled one-for-one beside a deleted hint", "src/B.tsx", "@@ -1,10 +1,8 @@\n export const A = () => <section>\n   <footer>\n-    <button className=\"btn\">Save</button>\n+    <button className=\"btn\">Done</button>\n-    <span className=\"hint\">Save</span>\n   </footer>\n   <nav>\n-    <a href=\"/save\">Save</a>\n-    <span className=\"hint\">Save</span>\n+    <span>Save</span>\n   </nav>\n </section>;\n", "interaction-affecting"],
        ["r13-19 control: two buttons of the text both relabelled, same-text heading restyled", "src/B.tsx", "@@ -1,10 +1,9 @@\n export const A = () => <main>\n-  <h2 className=\"t\">Save</h2>\n+  <h2 className=\"t lg\">Save</h2>\n   <header>\n-    <button className=\"b\">Save</button>\n+    <button className=\"b\">Submit</button>\n   </header>\n   <footer>\n-    <button className=\"b\">Save</button>\n-    <button className=\"b\">Cancel</button>\n+    <button className=\"b\">Submit</button>\n   </footer>\n </main>;\n", "appearance-only"],
        ["r13-19 button turned span written inline on its parent's opener line while a sibling is relabelled and same-text spans deleted", "src/B.tsx", "@@ -1,8 +1,5 @@\n export const A = () => <section>\n-  <span className=\"t\">Save</span>\n-  <footer>\n-    <button className=\"btn\">Save</button>\n-    <button className=\"btn\">Cancel</button>\n-    <span className=\"hint\">Save</span>\n+  <footer><span className=\"btn\">Save</span>\n+    <button className=\"btn\">Remove</button>\n   </footer>\n </section>;\n", "interaction-affecting"],
        ["r13-19 control: same-text span inline on the parent's opener line restyled while the button is relabelled one-for-one", "src/B.tsx", "@@ -1,5 +1,5 @@\n export const A = () => <section>\n-  <footer><span className=\"t\">Save</span>\n-    <button className=\"btn\">Save</button>\n+  <footer><span className=\"t lg\">Save</span>\n+    <button className=\"btn\">Done</button>\n   </footer>\n </section>;\n", "appearance-only"],
        ["r13-20 i18n relabel of links inline in list items, one item added, same-text crumb restyled","src/B.tsx","@@ -1,7 +1,8 @@\n export const A = () => <div>\n-  <span className=\"crumb\">Home</span>\n+  <span className=\"crumb bold\">Home</span>\n   <ul>\n-    <li><a href=\"/\">Home</a></li>\n-    <li><a href=\"/about\">About</a></li>\n+    <li><a href=\"/\">Accueil</a></li>\n+    <li><a href=\"/about\">A propos</a></li>\n+    <li><a href=\"/blog\">Blog</a></li>\n   </ul>\n </div>;\n","appearance-only"],
        ["r13-20 wrapper div migrated to Box with a relabelled button inline on its opener line, same-text span restyled","src/B.tsx","@@ -1,5 +1,5 @@\n export const A = () => <section>\n-  <div className=\"a\"><button className=\"b\">Save</button>\n-    <span className=\"h\">Save</span>\n+  <Box className=\"a\"><button className=\"b\">Done</button>\n+    <span className=\"h lg\">Save</span>\n-  </div>\n+  </Box>\n </section>;\n","appearance-only"],
        ["r13-20 wrapper footer renamed div with a relabelled button inline on its opener line, same-text span restyled","src/B.tsx","@@ -1,5 +1,5 @@\n export const A = () => <section>\n-  <footer className=\"a\"><button className=\"b\">Save</button>\n-    <span className=\"h\">Save</span>\n+  <div className=\"a\"><button className=\"b\">Done</button>\n+    <span className=\"h lg\">Save</span>\n-  </footer>\n+  </div>\n </section>;\n","appearance-only"],
        ["r13-20 link relabelled and restyled beside a restyled same-text span in its parent","src/B.tsx","@@ -1,6 +1,6 @@\n export const A = () => <div>\n   <nav>\n-    <span className=\"hint\">Help</span>\n-    <a className=\"l\" href=\"/x\">OK</a>\n+    <span className=\"hint lg\">Help</span>\n+    <a className=\"m\" href=\"/x\">Help</a>\n   </nav>\n </div>;\n","appearance-only"],
        ["r13-20 button relabelled and restyled while a same-text heading elsewhere is restyled","src/B.tsx","@@ -1,6 +1,6 @@\n export const A = () => <main>\n-  <h2 className=\"t\">Save</h2>\n+  <h2 className=\"t lg\">Save</h2>\n   <footer>\n-    <button className=\"b\">Save</button>\n+    <button className=\"c\">Submit</button>\n   </footer>\n </main>;\n","appearance-only"],
        ["r13-20b i18n relabel of links on their own lines in list items, one item added, same-text crumb restyled", "src/B.tsx", "@@ -1,11 +1,12 @@\n export const A = () => <div>\n-  <span className=\"crumb\">Home</span>\n+  <span className=\"crumb bold\">Home</span>\n   <ul>\n     <li>\n-      <a href=\"/\">Home</a>\n+      <a href=\"/\">Accueil</a>\n     </li>\n     <li>\n-      <a href=\"/about\">About</a>\n+      <a href=\"/about\">A propos</a>\n     </li>\n+    <li><a href=\"/blog\">Blog</a></li>\n   </ul>\n </div>;\n", "appearance-only"],
        ["r13-20b wrapper div migrated to Box with a relabelled button on its own line, same-text span restyled", "src/B.tsx", "@@ -1,6 +1,6 @@\n export const A = () => <section>\n-  <div className=\"a\">\n-    <button className=\"b\">Save</button>\n-    <span className=\"h\">Save</span>\n+  <Box className=\"a\">\n+    <button className=\"b\">Done</button>\n+    <span className=\"h lg\">Save</span>\n-  </div>\n+  </Box>\n </section>;\n", "appearance-only"],
        ["r13-20b control: wrapper div migrated to Box, its button on its own line turned span beside a restyled same-text span", "src/B.tsx", "@@ -1,6 +1,6 @@\n export const A = () => <section>\n-  <div className=\"a\">\n-    <button className=\"b\">Save</button>\n-    <span className=\"h\">Save</span>\n+  <Box className=\"a\">\n+    <span className=\"b\">Save</span>\n+    <span className=\"h lg\">Save</span>\n-  </div>\n+  </Box>\n </section>;\n", "interaction-affecting"],
        ["r13-20b control: link on its own line in a list item turned span, one item added, same-text crumb restyled", "src/B.tsx", "@@ -1,11 +1,12 @@\n export const A = () => <div>\n-  <span className=\"crumb\">Home</span>\n+  <span className=\"crumb bold\">Home</span>\n   <ul>\n     <li>\n-      <a href=\"/\">Home</a>\n+      <span>Home</span>\n     </li>\n     <li>\n-      <a href=\"/about\">About</a>\n+      <a href=\"/about\">A propos</a>\n     </li>\n+    <li><a href=\"/blog\">Blog</a></li>\n   </ul>\n </div>;\n", "interaction-affecting"],
        ["r13-20b several wrappers migrated div to Box alike, each with a relabelled button on its own line and a restyled same-text span", "src/B.tsx", "@@ -1,10 +1,10 @@\n export const A = () => <section>\n-  <div className=\"a\">\n-    <button className=\"b\">Save</button>\n-    <span className=\"h\">Save</span>\n-  </div>\n-  <div className=\"c\">\n-    <button className=\"b\">Edit</button>\n-    <span className=\"h\">Edit</span>\n-  </div>\n+  <Box className=\"a\">\n+    <button className=\"b\">Done</button>\n+    <span className=\"h lg\">Save</span>\n+  </Box>\n+  <Box className=\"c\">\n+    <button className=\"b\">Change</button>\n+    <span className=\"h lg\">Edit</span>\n+  </Box>\n </section>;\n", "appearance-only"],
        ["r13-20b control: two wrappers migrated to Box, the button of one turned span, the other gains a button of that opener", "src/B.tsx", "@@ -1,9 +1,9 @@\n export const A = () => <section>\n-  <div className=\"a\">\n-    <button className=\"b\">Save</button>\n-    <span className=\"h\">Save</span>\n-  </div>\n-  <div className=\"c\">\n-    <span>x</span>\n-  </div>\n+  <Box className=\"a\">\n+    <span className=\"b\">Save</span>\n+    <span className=\"h lg\">Save</span>\n+  </Box>\n+  <Box className=\"c\">\n+    <button className=\"b\">Done</button>\n+  </Box>\n </section>;\n", "interaction-affecting"],
        ["r13-21 control: two wrappers migrated to Box, the button of one turned span while the other's same-text span became a new-text button", "src/B.tsx", "@@ -1,8 +1,8 @@\n export const A = () => <section>\n-  <div className=\"a\">\n-    <button>Save</button>\n-  </div>\n-  <div className=\"b\">\n-    <span>Save</span>\n-  </div>\n+  <Box className=\"a\">\n+    <span>Save</span>\n+  </Box>\n+  <Box className=\"b\">\n+    <button>Cancel</button>\n+  </Box>\n </section>;\n", "interaction-affecting"],
        ["r13-21 control: own-line list items, the button of one turned span while the other's same-text span became a new-text button, one item added", "src/B.tsx", "@@ -1,8 +1,9 @@\n export const A = () => <ul>\n   <li>\n-    <button>Save</button>\n+    <span>Save</span>\n   </li>\n   <li>\n-    <span>Save</span>\n+    <button>Cancel</button>\n   </li>\n+  <li>x</li>\n </ul>;\n", "interaction-affecting"],
        ["r13-21 wrapper div migrated to Box with its button on its own line relabelled", "src/B.tsx", "@@ -1,5 +1,5 @@\n export const A = () => <section>\n-  <div className=\"a\">\n-    <button>Save</button>\n-  </div>\n+  <Box className=\"a\">\n+    <button>Cancel</button>\n+  </Box>\n </section>;\n", "appearance-only"],
        ["r13-22 two cards migrated div to Card, the link of one relabelled, a same-text heading stays in the other", "src/B.tsx", "@@ -1,8 +1,8 @@\n export const A = () => <main>\n-  <div className=\"card\">\n-    <h3>Settings</h3>\n-  </div>\n-  <div className=\"card\">\n-    <a href=\"/settings\">Settings</a>\n-  </div>\n+  <Card className=\"card\">\n+    <h3>Settings</h3>\n+  </Card>\n+  <Card className=\"card\">\n+    <a href=\"/settings\">Open settings</a>\n+  </Card>\n </main>;\n", "appearance-only"],
        ["r13-22 control: two wrappers migrated div to Stack, a same-text tip moved into the other wrapper while the button was relabelled", "src/B.tsx", "@@ -1,8 +1,8 @@\n export const A = () => <section>\n-  <div className=\"row\">\n-    <button className=\"b\">Save</button>\n-  </div>\n-  <div className=\"row\">\n-    <span className=\"tip\">Save</span>\n-  </div>\n+  <Stack className=\"row\">\n+    <span className=\"tip\">Save</span>\n+  </Stack>\n+  <Stack className=\"row\">\n+    <button className=\"b\">Submit</button>\n+  </Stack>\n </section>;\n", "interaction-affecting"],
        ["r13-22 control: two cards migrated div to Card, the link of one turned a same-text heading", "src/B.tsx", "@@ -1,8 +1,8 @@\n export const A = () => <main>\n-  <div className=\"card\">\n-    <h3>Settings</h3>\n-  </div>\n-  <div className=\"card\">\n-    <a href=\"/settings\">Settings</a>\n-  </div>\n+  <Card className=\"card\">\n+    <h3>Settings</h3>\n+  </Card>\n+  <Card className=\"card\">\n+    <h3>Settings</h3>\n+  </Card>\n </main>;\n", "interaction-affecting"],
        ["r13-23 control: a card migrated to Box lost its button to a same-text span while a new card with a new-text button was added in front and a same-text info card deleted", "src/B.tsx", "@@ -1,8 +1,8 @@\n export const A = () => <section>\n-  <div className=\"save\">\n-    <button>Save</button>\n-  </div>\n-  <div className=\"info\">\n-    <span>Save</span>\n-  </div>\n+  <Box className=\"extra\">\n+    <button>Home</button>\n+  </Box>\n+  <Box className=\"save\">\n+    <span>Save</span>\n+  </Box>\n </section>;\n", "interaction-affecting"],
        ["r13-23 control: a wrapper with a same-text span removed in front, the next wrapper's button turned that span while a new-text button moved to a new wrapper", "src/B.tsx", "@@ -1,8 +1,8 @@\n export const A = () => <section>\n-  <div className=\"x\">\n-    <span>Save</span>\n-  </div>\n-  <div className=\"a\">\n-    <button>Save</button>\n-  </div>\n+  <Box className=\"a\">\n+    <span>Save</span>\n+  </Box>\n+  <Box className=\"b\">\n+    <button>Home</button>\n+  </Box>\n </section>;\n", "interaction-affecting"],
      ];
      for (const [label, file, body, expected] of OWNER_MATRIX) {
        const res = classifyVisualDiff(mk(file, body));
        assert.equal(res.bucket, expected, `owner matrix: ${label}`);
        if (expected === "interaction-affecting") {
          assert.ok(res.interactionAffectingReasons.length > 0, `owner matrix: ${label} names its reason`);
        }
      }
      // Audit r13-11: 16k links renamed and moved into an inert container, half under unclosed openers (thousands deep),
      // plus 16k unrelated components: the ancestor context is memoized per node, so this stays linear.
      {
        const N = 16_000;
        const L = [" <div>"];
        for (let i = 0; i < N; i++) L.push(`-  <a href="/">a${i}</a>`);
        L.push("   <div inert>");
        for (let i = 0; i < N; i++) L.push(`+    <Link${i % 2 ? "" : "X"} href="/">a${i}</Link>`);
        L.push("   </div>");
        for (let i = 0; i < N; i++) L.push(`+  <Foo${i} />`);
        L.push(" </div>");
        const o = L.filter((l) => l[0] !== "+").length;
        const n = L.filter((l) => l[0] !== "-").length;
        const tDeep = performance.now();
        const rDeep = classifyVisualDiff(mk("src/Deep.tsx", `@@ -1,${o} +1,${n} @@\n${L.join("\n")}\n`));
        assert.equal(rDeep.bucket, "interaction-affecting", "r13-11: 16k links moved into an inert container");
        assert.ok(performance.now() - tDeep < budgetMs(10000), "r13-11: 16k renamed and deeply nested elements must classify in <10000ms (was 71 s when quadratic; the wide margin keeps loaded CI runners from flaking)");
      }
      // R14-gate-30: a moved submodule and a repointed link are one-line diffs that say nothing about what is shown now.
      for (const [mode, line, what] of [["160000", "Subproject commit ", "submodule"], ["120000", "../shared/", "symbolic link"]]) {
        const res = classifyVisualDiff(`diff --git a/ui b/ui\nindex 1111111..2222222 ${mode}\n--- a/ui\n+++ b/ui\n@@ -1 +1 @@\n-${line}1\n+${line}2\n`);
        assert.deepEqual([res.bucket, res.interactionAffectingReasons.some((r) => r.includes(`a ${what} changed`))], ["interaction-affecting", true], "R14-gate-30");
      }
      const attrMove = classifyVisualDiff(mk(OWNER_MATRIX[1][1], OWNER_MATRIX[1][2]));
      assert.ok(attrMove.interactionAffectingReasons.some((r) => /'disabled' added/.test(r)), "owner matrix: disabled move reports the added side");
      // Audit r13-5: owner matching is iterative, so a hunk thousands of owners deep (optional end tags never close)
      // completes instead of overflowing the stack.
      {
        const depth = 5000;
        const removed = Array.from({ length: depth }, (_, i) => `-<tr><td>${i}`).join("\n");
        const added = Array.from({ length: depth }, (_, i) => `+<tr><td>${i} </td>`).join("\n");
        const deep = mk("src/page.html", `@@ -1,${depth + 2} +1,${depth + 2} @@\n <table>\n${removed}\n${added}\n </table>\n`);
        const deepRes = classifyVisualDiff(deep);
        assert.ok(["logic-only", "appearance-only", "interaction-affecting"].includes(deepRes.bucket), "r13-5: a 5000-level unclosed <tr><td> hunk classifies without a crash");
      }
    }

    console.log(`CLASSIFY_VISUAL_DIFF_SELF_TEST_PASSED (v${CLASSIFIER_VERSION} logic-only + appearance-only + interaction-affecting)`);
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
