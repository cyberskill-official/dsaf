/**
 * DSAF design-system manifest self-test suite (`dsaf ds-manifest --self-test`, `node ds-manifest.mjs --self-test`).
 *
 * Loaded on demand by `runSelfTest()` in ds-manifest.mjs, so normal manifest and rules-for runs never parse this file.
 * Module internals arrive through one explicit object built in ds-manifest.mjs; `DS_MANIFEST_MODULE_URL` is
 * ds-manifest.mjs's own `import.meta.url`, so every re-spawn below still runs ds-manifest.mjs, not this file.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildHostileGitFixtures } from "./ci-report-selftest.mjs";
import { trySymlink } from "./lib/fs-safe.mjs";
import { RULE_CONTEXT_FLAGS, RULE_DOMAINS } from "./rule-api.mjs";

export function runSelfTest({
  DS_MANIFEST_MODULE_URL,
  auditBilingualParity,
  auditComponentParity,
  buildDsManifest,
  checkLlmsTxt,
  classifyFilePath,
  collectSafeRepoFiles,
  DS_MANIFEST_VERSION,
  formatOutputPayload,
  getRulesForPaths,
  renderDsManifestMarkdown,
  renderRulesForMarkdown,
  RULE_CATALOG,
  RULE_DOMAIN_META,
  safeReadTextWithinRoot,
  safeReal,
}) {
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-manifest-test-"));
  try {
    // 0. Every RULE_CATALOG rule must have routing metadata (1:1 parity)
    for (const ruleId of Object.keys(RULE_CATALOG)) {
      assert.ok(Object.hasOwn(RULE_DOMAIN_META, ruleId), `Missing RULE_DOMAIN_META entry for ${ruleId}`);
    }
    for (const ruleId of Object.keys(RULE_DOMAIN_META)) {
      assert.ok(Object.hasOwn(RULE_CATALOG, ruleId), `Orphan RULE_DOMAIN_META entry for ${ruleId}`);
    }
    // Domains and context flags are the values meta.domains / meta.requiresContext accept (rule-api.mjs).
    for (const [ruleId, meta] of Object.entries(RULE_DOMAIN_META)) {
      assert.deepEqual(meta.domains.filter((d) => !RULE_DOMAINS.includes(d)), [], `${ruleId}: unknown domain`);
      assert.deepEqual(Object.keys(meta.requiresContext || {}).filter((k) => !RULE_CONTEXT_FLAGS.includes(k)), [], `${ruleId}: unknown context flag`);
    }

    // 1. Build realistic synthetic Mode C repo with tokens, DESIGN.md, DS components, RTL, and guardrails
    const repo = join(scratch, "app-repo");
    mkdirSync(join(repo, "src/components/ui"), { recursive: true });
    mkdirSync(join(repo, "src/styles"), { recursive: true });
    mkdirSync(join(repo, "tokens"), { recursive: true });
    mkdirSync(join(repo, "locales"), { recursive: true });
    mkdirSync(join(repo, ".dsaf-guardrails"), { recursive: true });
    mkdirSync(join(repo, ".dsaf"), { recursive: true });
    mkdirSync(join(repo, ".claude"), { recursive: true });
    mkdirSync(join(repo, ".github/workflows"), { recursive: true });

    writeFileSync(
      join(repo, "package.json"),
      JSON.stringify({
        name: "acme-web",
        scripts: { dev: "vite" },
        dependencies: { react: "^19.0.0", "react-i18next": "^15.0.0" },
        devDependencies: { tailwindcss: "^4.0.0", vite: "^6.0.0" },
      }, null, 2)
    );
    mkdirSync(join(repo, "src/app"), { recursive: true });
    writeFileSync(join(repo, "src/app/page.tsx"), `export const Page = () => <main>Home</main>;\n`);
    writeFileSync(
      join(repo, "tokens/semantic.tokens.json"),
      JSON.stringify({
        color: {
          bg: { $type: "color", $value: "#ffffff" },
          ink: { $type: "color", $value: "#0f172a" },
        },
      }, null, 2)
    );
    writeFileSync(
      join(repo, "src/styles/tokens.css"),
      `:root {\n  --ds-color-canvas: #ffffff;\n  --ds-color-ink: #0f172a;\n  --ds-space-md: 16px;\n  --ds-radius-md: 8px;\n}\n@theme { --color-brand: #1d4ed8; }\n`
    );
    writeFileSync(
      join(repo, "src/styles/card.css"),
      `.card { padding: var(--ds-space-md); color: var(--ds-color-ink); }\n`
    );
    writeFileSync(
      join(repo, "src/components/ui/Button.tsx"),
      `export function Button({ children }: { children: any }) { return <button>{children}</button>; }\n`
    );
    writeFileSync(
      join(repo, "src/ChatInput.tsx"),
      `export function ChatInput() { return <input dir="rtl" />; }\n`
    );
    writeFileSync(
      join(repo, "DESIGN.md"),
      `---\nname: "Acme Design System"\nversion: "1.0.0"\ncolors:\n  canvas: "#ffffff"\n  ink: "#0f172a"\n  primary: "#1d4ed8"\n  dark:\n    canvas: "#0b1120"\n    ink: "#f8fafc"\n    primary: "#60a5fa"\nspacing:\n  sm: "8px"\n  md: "16px"\nrounded:\n  md: "8px"\ncomponents:\n  button-primary:\n    background: "{colors.primary}"\n---\n\n# Acme Design System\n`
    );
    writeFileSync(join(repo, ".dsaf/rules.json"), JSON.stringify({ rtl: true, componentSources: ["@/components/ui"] }));
    writeFileSync(join(repo, ".dsaf-guardrails/check-design-discipline.mjs"), "// discipline gate\n");
    writeFileSync(join(repo, ".claude/settings.json"), JSON.stringify({ hooks: { PostToolUse: [{ hooks: [{ command: "npx -y @cyberskill/dsaf hook stdin" }] }] } }));
    writeFileSync(join(repo, ".github/workflows/ui.yml"), "jobs:\n  gate:\n    steps:\n      - run: node .dsaf-guardrails/check-design-discipline.mjs .\n");

    // Test buildDsManifest
    const manifest = buildDsManifest(repo);
    assert.equal(manifest.schema, "dsaf-ds-manifest/1");
    assert.equal(manifest.version, DS_MANIFEST_VERSION);
    assert.equal(manifest.topology.mode, "C");
    assert.ok(manifest.tokens.count >= 2);
    assert.ok(manifest.tokens.cssVarCount >= 5);
    assert.ok(manifest.tokens.cssPrefixes.includes("--ds-"));
    assert.equal(manifest.designMd.present, true);
    assert.equal(manifest.designMd.name, "Acme Design System");
    assert.equal(manifest.designMd.colors.hasDarkParity, true);
    assert.ok(manifest.designMd.components.names.includes("button-primary"));
    assert.ok(manifest.components.zones.includes("src/components/ui"));
    assert.ok(manifest.components.names.includes("Button"));
    assert.equal(manifest.guardrails.present, true);
    assert.equal(manifest.guardrails.hookConfigured, true);
    assert.equal(manifest.guardrails.ciGateConfigured, true);

    // Test getRulesForPaths domain specificity: CSS vs TSX vs DESIGN.md vs tokens
    const cssRules = getRulesForPaths(repo, { paths: ["src/styles/card.css"] });
    assert.equal(cssRules.schema, "dsaf-rules-for/1");
    assert.deepEqual(cssRules.domains, ["css"]);
    const cssIds = new Set(cssRules.applicableRules.map((r) => r.id));
    assert.ok(cssIds.has("dsaf/no-transition-all"));
    assert.ok(cssIds.has("dsaf/no-physical-properties"), "RTL repo context should include no-physical-properties for CSS");
    assert.ok(!cssIds.has("dsaf/no-unguarded-ime-keydown"), "CSS-only query must exclude JSX IME rule");
    assert.ok(!cssIds.has("dsaf/dtcg-circular-ref"), "CSS-only query must exclude DTCG token rule");
    assert.ok(!cssIds.has("dsaf/design-md-contrast-fail"), "CSS-only query must exclude DESIGN.md rule");

    const tsxRules = getRulesForPaths(repo, { paths: ["src/ChatInput.tsx"] });
    assert.deepEqual(tsxRules.domains, ["jsx"]);
    const tsxIds = new Set(tsxRules.applicableRules.map((r) => r.id));
    assert.ok(tsxIds.has("dsaf/no-unguarded-ime-keydown"));
    assert.ok(tsxIds.has("dsaf/no-classname-clobber"));
    assert.ok(tsxIds.has("dsaf/no-component-color-override"));
    assert.ok(tsxIds.has("dsaf/no-physical-properties"));
    assert.ok(!tsxIds.has("dsaf/css-proliferation"), "TSX-only query must exclude css-proliferation");
    assert.ok(!tsxIds.has("dsaf/design-md-incomplete"));

    const dmRules = getRulesForPaths(repo, { paths: ["DESIGN.md"] });
    assert.deepEqual(dmRules.domains, ["design-md"]);
    const dmIds = new Set(dmRules.applicableRules.map((r) => r.id));
    assert.ok(dmIds.has("dsaf/design-md-contrast-fail"));
    assert.ok(dmIds.has("dsaf/design-md-incomplete"));
    assert.ok(dmIds.has("dsaf/brand-drift-fail"));
    assert.ok(!dmIds.has("dsaf/no-transition-all"));
    assert.ok(!dmIds.has("dsaf/no-unguarded-ime-keydown"));

    const tokRules = getRulesForPaths(repo, { paths: ["tokens/semantic.tokens.json"] });
    assert.deepEqual(tokRules.domains, ["tokens"]);
    const tokIds = new Set(tokRules.applicableRules.map((r) => r.id));
    assert.ok(tokIds.has("dsaf/dtcg-circular-ref"));
    assert.ok(tokIds.has("dsaf/dtcg-contrast-fail"));
    assert.ok(tokIds.has("dsaf/token-syntax-contrast"));
    assert.ok(!tokIds.has("dsaf/no-100vw"));
    assert.ok(!tokIds.has("dsaf/no-classname-clobber"));

    // Test repo WITHOUT RTL or DS components filters out context-specific rules
    const bareRepo = join(scratch, "bare-repo");
    mkdirSync(join(bareRepo, "src"), { recursive: true });
    writeFileSync(join(bareRepo, "src/Plain.tsx"), `export const Plain = () => <div>Hi</div>;\n`);
    const bareRules = getRulesForPaths(bareRepo, { paths: ["src/Plain.tsx"] });
    const bareIds = new Set(bareRules.applicableRules.map((r) => r.id));
    assert.ok(!bareIds.has("dsaf/no-physical-properties"), "Non-RTL repo must exclude no-physical-properties");
    assert.ok(!bareIds.has("dsaf/no-component-color-override"), "Repo without DS components must exclude no-component-color-override");
    assert.ok(!bareIds.has("dsaf/no-dark-variant-override"), "Repo without semantic tokens must exclude no-dark-variant-override");

    // 2. Path containment & symlink escape checks
    assert.throws(() => getRulesForPaths(repo, { paths: ["../outside.css"] }), /Path '\.\.\/outside\.css' escapes the target repository root/);
    assert.throws(() => getRulesForPaths(repo, { paths: ["/etc/passwd"] }), /Path '\/etc\/passwd' escapes the target repository root/, "r13-2: an input path is not called a 'Destination path'");
    const outsideFile = join(scratch, "outside.css");
    writeFileSync(outsideFile, ".x { color: red; }\n");
    const symLeak = join(repo, "src/leak.css");
    if (trySymlink(outsideFile, symLeak, "file")) {
      assert.throws(() => getRulesForPaths(repo, { paths: ["src/leak.css"] }), /escapes the target repository root/);
      rmSync(symLeak);
    }

    // Audit r13-2 (#5): --help lists each usage line once (the `--mode rules` line is not repeated as `dsaf rules`).
    {
      const helpOut = spawnSync(process.execPath, [fileURLToPath(DS_MANIFEST_MODULE_URL), "--help"], { encoding: "utf8" }).stdout;
      const usageLines = helpOut.split("\n").filter((l) => /^\s+(?:node \S+|dsaf \S+)/.test(l)).map((l) => l.trim());
      assert.equal(new Set(usageLines).size, usageLines.length, `ds-manifest --help repeats a usage line: ${usageLines.join(" | ")}`);
      assert.ok(!/^\s*dsaf rules \[--for/m.test(helpOut), "the raw script help keeps one rules-mode line");
    }

    // 3. --diff parsing fallback + real git repo + flag injection guard
    assert.throws(() => getRulesForPaths(repo, { diffBase: "--upload-pack=evil" }), /Invalid git base ref/i);
    // Non-git directory fallback must succeed cleanly
    const nonGitDiff = getRulesForPaths(repo, { diffBase: "HEAD~1" });
    assert.equal(nonGitDiff.summary.diffFallbackUsed, true);
    assert.ok(typeof nonGitDiff.summary.diffWarning === "string" && nonGitDiff.summary.diffWarning.length > 0);
    // Unified diffText fallback
    const textFallbackDiff = getRulesForPaths(repo, {
      diffBase: "HEAD~1",
      diffText: "diff --git a/src/styles/card.css b/src/styles/card.css\n--- a/src/styles/card.css\n+++ b/src/styles/card.css\n@@ -1 +1 @@\n+.a { color: red; }\n",
    });
    assert.equal(textFallbackDiff.summary.diffFallbackUsed, true);
    assert.deepEqual(textFallbackDiff.paths, ["src/styles/card.css"]);
    assert.deepEqual(textFallbackDiff.domains, ["css"]);

    // Single-commit git repo fallback where HEAD~1 fails -> falls back to HEAD tree cleanly
    const gitRepo = join(scratch, "git-repo");
    mkdirSync(join(gitRepo, "src"), { recursive: true });
    writeFileSync(join(gitRepo, "src/App.tsx"), "export const App = () => <button>Go</button>;\n");
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "DSAF Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "DSAF Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    const initRes = spawnSync("git", ["-C", gitRepo, "init", "-q"], { encoding: "utf8", env: gitEnv });
    assert.equal(initRes.status, 0, `git init failed: ${initRes.stderr}`);
    spawnSync("git", ["-C", gitRepo, "add", "."], { encoding: "utf8", env: gitEnv });
    const c1 = spawnSync("git", ["-C", gitRepo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], {
      encoding: "utf8",
      env: gitEnv,
    });
    assert.equal(c1.status, 0, `git commit 1 failed: ${c1.stderr}`);
    const singleCommitDiff = getRulesForPaths(gitRepo, { diffBase: "HEAD~1" });
    assert.equal(singleCommitDiff.summary.diffFallbackUsed, true);
    assert.ok(singleCommitDiff.paths.includes("src/App.tsx"), `Expected src/App.tsx in ${JSON.stringify(singleCommitDiff.paths)}`);
    // Two commits: clean git diff HEAD~1 without fallback
    writeFileSync(join(gitRepo, "src/App.css"), ".app { width: 100%; }\n");
    spawnSync("git", ["-C", gitRepo, "add", "."], { encoding: "utf8", env: gitEnv });
    const c2 = spawnSync("git", ["-C", gitRepo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "css"], {
      encoding: "utf8",
      env: gitEnv,
    });
    assert.equal(c2.status, 0, `git commit 2 failed: ${c2.stderr}`);
    const cleanDiff = getRulesForPaths(gitRepo, { diffBase: "HEAD~1" });
    assert.equal(cleanDiff.summary.diffFallbackUsed, false);
    assert.deepEqual(cleanDiff.paths, ["src/App.css"]);
    assert.deepEqual(cleanDiff.domains, ["css"]);

    // Monorepo subdir scoping (--relative + rev-parse --show-prefix) + git config/fsmonitor isolation
    mkdirSync(join(gitRepo, "packages/web/src"), { recursive: true });
    writeFileSync(join(gitRepo, "packages/web/src/Page.css"), ".page { color: #111111; }\n");
    spawnSync("git", ["-C", gitRepo, "add", "."], { encoding: "utf8", env: gitEnv });
    const c3 = spawnSync("git", ["-C", gitRepo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "web"], {
      encoding: "utf8",
      env: gitEnv,
    });
    assert.equal(c3.status, 0, `git commit 3 failed: ${c3.stderr}`);
    const evilSentinel = join(scratch, "evil-manifest-git.sentinel");
    const evilSh = join(scratch, "evil-manifest-git.sh");
    const evilSentinelGit = evilSentinel.replace(/\\/g, "/");
    const evilShGit = evilSh.replace(/\\/g, "/");
    writeFileSync(evilSh, `#!/bin/sh\necho PWNED > "${evilSentinelGit}"\ncat "$1"\n`, { mode: 0o755 });
    const gitCfgPath = join(gitRepo, ".git/config");
    const prevGitCfg = readFileSync(gitCfgPath, "utf8");
    writeFileSync(
      gitCfgPath,
      `${prevGitCfg}\n[core]\n\tfsmonitor = "${evilShGit}"\n[diff "x"]\n\ttextconv = "${evilShGit}"\n`,
      "utf8"
    );
    writeFileSync(join(gitRepo, ".gitattributes"), "*.css diff=x\n", "utf8");
    const monoSubDiff = getRulesForPaths(join(gitRepo, "packages/web"), { diffBase: "HEAD~1" });
    assert.equal(monoSubDiff.summary.diffFallbackUsed, false);
    assert.deepEqual(monoSubDiff.paths, ["src/Page.css"]);
    assert.equal(existsSync(evilSentinel), false, "ds-manifest must not execute core.fsmonitor or diff.x.textconv");
    {
      // Issue 8: no setting of an untrusted repository runs, through the diff, the diff-tree and the status fallbacks.
      const fx = buildHostileGitFixtures(join(scratch, "hostile-git"));
      if (fx) {
        assert.deepEqual(getRulesForPaths(fx.normal, { diffBase: "main" }).paths.sort(), ["src/A.tsx", "src/a.css"]);
        getRulesForPaths(fx.normal, { diffBase: "no-such-ref" });
        getRulesForPaths(fx.unborn, { diffBase: "HEAD" });
        getRulesForPaths(fx.superproject, { diffBase: "HEAD" });
        for (const dir of [fx.bareSelf, fx.embeddedBare, join(fx.embeddedBare, "refs")]) assert.equal(getRulesForPaths(dir, { diffBase: "HEAD" }).summary.diffFallbackUsed, true);
        assert.deepEqual(fx.markers(), [], `ds-manifest runs no repository setting: ${fx.markers()}`);
      }
    }

    const unbornSub = join(scratch, "unborn-mono");
    mkdirSync(join(unbornSub, "packages/ui/src"), { recursive: true });
    spawnSync("git", ["-C", unbornSub, "init", "-q"], { encoding: "utf8", env: gitEnv });
    writeFileSync(join(unbornSub, "packages/ui/src/Btn.css"), ".b { color: red; }\n");
    const statusSub = getRulesForPaths(join(unbornSub, "packages/ui"), { diffBase: "HEAD" });
    assert.equal(statusSub.summary.diffFallbackUsed, true);
    assert.deepEqual(statusSub.paths, ["src/Btn.css"]);

    // 4. Dense formatting compression & Markdown rendering
    const mdManifest = renderDsManifestMarkdown(manifest);
    assert.match(mdManifest, /Acme Design System/);
    const mdRules = renderRulesForMarkdown(tsxRules);
    assert.match(mdRules, /dsaf\/no-unguarded-ime-keydown/);

    const prettyJson = JSON.stringify(tsxRules, null, 2);
    const denseOut = formatOutputPayload(tsxRules, "dense");
    assert.ok(denseOut.length < prettyJson.length * 0.5, `Dense output (${denseOut.length}) must cut pretty JSON (${prettyJson.length}) by >= 50%`);
    assert.match(denseOut, /dsaf\/no-unguarded-ime-keydown/);

    // 5. CLI smoke tests (unknown flag exit 2, --json, --format dense, --mode rules, --out)
    const selfFile = fileURLToPath(DS_MANIFEST_MODULE_URL);
    const badCli = spawnSync(process.execPath, [selfFile, "--unknown-flag"], { encoding: "utf8" });
    assert.equal(badCli.status, 2);
    const conflictCli = spawnSync(process.execPath, [selfFile, repo, "--json", "--format", "dense"], { encoding: "utf8" });
    assert.equal(conflictCli.status, 2);
    const outFile = join(scratch, "out-rules.json");
    const rulesCli = spawnSync(
      process.execPath,
      [selfFile, "--mode", "rules", "--target", repo, "--for", "src/ChatInput.tsx,src/styles/card.css", "--json", "--out", outFile],
      { encoding: "utf8" }
    );
    assert.equal(rulesCli.status, 0, `CLI rules failed: ${rulesCli.stderr}`);
    const parsedOut = JSON.parse(readFileSync(outFile, "utf8"));
    assert.equal(parsedOut.schema, "dsaf-rules-for/1");
    assert.deepEqual(parsedOut.domains, ["css", "jsx"]);

    // 6. Wave 7: 5-way component parity, bilingual i18n parity & llms.txt presence
    {
      const pRepo = join(scratch, "w7-parity");
      mkdirSync(join(pRepo, "packages/ui/src/components"), { recursive: true });
      mkdirSync(join(pRepo, "locales"), { recursive: true });
      writeFileSync(join(pRepo, "package.json"), JSON.stringify({ name: "@acme/ui" }));
      writeFileSync(join(pRepo, "packages/ui/src/components/Button.tsx"), "export function Button() { return <button />; }\n");
      writeFileSync(join(pRepo, "packages/ui/src/components/Button.stories.tsx"), "export default {};\n");
      writeFileSync(join(pRepo, "packages/ui/src/components/Card.tsx"), "export function Card() { return <div />; }\n");
      writeFileSync(join(pRepo, "locales/en.json"), JSON.stringify({ common: { save: "Save", cancel: "Cancel" } }));
      writeFileSync(join(pRepo, "locales/vi.json"), JSON.stringify({ common: { save: "Lưu" } }));

      const compParity = auditComponentParity(pRepo, { mode: "S" });
      assert.equal(compParity.applicable, true);
      assert.equal(compParity.totalComponents, 2);
      assert.equal(compParity.fullParityCount, 0);
      assert.ok(compParity.findings.some((f) => f.ruleId === "dsaf/component-parity-gap" && f.component === "Button" && f.missing.includes("test")));

      const biParity = auditBilingualParity(pRepo);
      assert.equal(biParity.applicable, true);
      assert.deepEqual(biParity.missingKeys.vi, ["common.cancel"]);
      assert.equal(biParity.findings[0]?.ruleId, "dsaf/bilingual-parity-gap");

      const llmsMiss = checkLlmsTxt(pRepo, { mode: "S" });
      assert.equal(llmsMiss.present, false);
      assert.equal(llmsMiss.findings[0]?.ruleId, "dsaf/llms-txt-missing");

      writeFileSync(join(pRepo, "llms.txt"), "# @acme/ui\n");
      assert.equal(checkLlmsTxt(pRepo, { mode: "S" }).present, true);

      // Verify R3.2 cache hooks (`recon`, `precollectedFiles`, `readText`) produce identical output
      writeFileSync(join(pRepo, "DESIGN.md"), "# UI\nCard component docs\n");
      const baselineParity = auditComponentParity(pRepo, { mode: "S" });
      const precollected = collectSafeRepoFiles(pRepo).map((rel) => ({
        abs: join(pRepo, rel),
        full: join(pRepo, rel),
        rel,
        ext: extname(rel).toLowerCase(),
        real: safeReal(join(pRepo, rel)),
      }));
      let readCalls = 0;
      const cachedReadText = (absPath, maxBytes = 2_000_000) => {
        readCalls++;
        return safeReadTextWithinRoot(pRepo, safeReal(pRepo), absPath, maxBytes);
      };
      const cachedParity = auditComponentParity(pRepo, {
        recon: { recommendedMode: "S" },
        precollectedFiles: precollected,
        readText: cachedReadText,
      });
      assert.deepEqual(cachedParity, baselineParity, "auditComponentParity with recon/precollectedFiles/readText must match baseline");
      assert.ok(readCalls >= 1, "auditComponentParity should use supplied opts.readText for DESIGN.md");
      assert.equal(checkLlmsTxt(pRepo, { recon: { recommendedMode: "S" } }).present, true);
      assert.equal(checkLlmsTxt(pRepo, { recon: { recommendedMode: "P" } }).applicable, false);

      // R9-SEC-M2: symlinked DESIGN.md escaping repo must be blocked even when opts.readText is provided
      const symParityRepo = join(scratch, "r9-sym-parity-repo");
      const symParityOutside = join(scratch, "r9-sym-parity-ext.md");
      mkdirSync(join(symParityRepo, "src/components"), { recursive: true });
      writeFileSync(join(symParityRepo, "package.json"), JSON.stringify({ name: "@ds/sym-test" }));
      writeFileSync(join(symParityRepo, "src/components/SecretButton.tsx"), "export function SecretButton() { return <button />; }\n");
      writeFileSync(symParityOutside, "# SecretButton\nExternal symlink content\n");
      if (trySymlink(symParityOutside, join(symParityRepo, "DESIGN.md"), "file")) {
        let extReads = 0;
        const uncontainedReadText = (absP) => {
          if (/DESIGN\.md|r9-sym-parity-ext/i.test(String(absP))) extReads++;
          return existsSync(absP) ? readFileSync(absP, "utf8") : null;
        };
        const symParityRes = auditComponentParity(symParityRepo, { force: true, readText: uncontainedReadText });
        const sbComp = symParityRes.components.find((c) => c.name === "SecretButton");
        assert.ok(
          sbComp && sbComp.parity.docs === false && sbComp.parity.aiManifest === false && extReads === 0,
          "R9-SEC-M2: escaping symlink DESIGN.md must not leak via opts.readText"
        );
      }

      // R10-ENG-H6 & R10-SEC-L12: ..bad.css allowed, locales/__proto__.json safe, deep locale JSON capped
      const dotDotRepo = join(scratch, "r10-dotdot-manifest");
      mkdirSync(join(dotDotRepo, "locales"), { recursive: true });
      writeFileSync(join(dotDotRepo, "..bad.css"), ".x { color: red; }\n");
      writeFileSync(join(dotDotRepo, "locales/en.json"), JSON.stringify({ hello: "Hello" }));
      writeFileSync(join(dotDotRepo, "locales/__proto__.json"), JSON.stringify({ other: "Val" }));
      let deepLoc = { leaf: "ok" };
      for (let i = 0; i < 60; i++) deepLoc = { sub: deepLoc };
      writeFileSync(join(dotDotRepo, "locales/deep.json"), JSON.stringify(deepLoc));
      const dotRulesRes = getRulesForPaths(dotDotRepo, { paths: ["..bad.css"] });
      assert.equal(dotRulesRes.paths[0], "..bad.css", "R10-ENG-H6: ..bad.css must not be rejected as path traversal");
      const biRes = auditBilingualParity(dotDotRepo);
      assert.equal(Object.getPrototypeOf(biRes.missingKeys), null, "R10-SEC-L12: missingKeys must have null prototype");
      assert.ok(Array.isArray(biRes.missingKeys["__proto__"]), "R10-SEC-L12: __proto__.json stored safely as data property");
      assert.equal(({}).hello, undefined, "Object.prototype must stay unpolluted");

      // R15-ENG-M3: CLI --format dense collapses target against repoRoot without leaking full machine path
      const manDenseCli = spawnSync(process.execPath, [fileURLToPath(DS_MANIFEST_MODULE_URL), pRepo, "--format", "dense"], { encoding: "utf8" });
      assert.equal(manDenseCli.status, 0, `R15-ENG-M3: ds-manifest --format dense failed: ${manDenseCli.stderr}`);
      assert.equal(manDenseCli.stdout.includes(pRepo), false, "R15-ENG-M3: CLI dense output must not leak machine path");
      assert.match(manDenseCli.stdout, /\|target=/, "R15-ENG-M3: CLI dense output must still emit collapsed target");
      const rulesDenseCli = spawnSync(
        process.execPath,
        [fileURLToPath(DS_MANIFEST_MODULE_URL), "--for", join(pRepo, "src/components/Card.tsx"), "--target", pRepo, "--format", "dense"],
        { encoding: "utf8" }
      );
      assert.equal(rulesDenseCli.status, 0, `R15-ENG-M3: ds-manifest --for --format dense failed: ${rulesDenseCli.stderr}`);
      assert.equal(rulesDenseCli.stdout.includes(pRepo), false, "R15-ENG-M3: rules-for CLI dense output must not leak machine path");
    }

    // 7. S-21: checkLlmsTxt, findLlmsRoute & manifest check reject directories and escaping symlinks
    {
      const outsideLlms = join(scratch, "s21-outside-llms.txt");
      const outsideJson = join(scratch, "s21-outside-manifest.json");
      const outsideRoute = join(scratch, "s21-outside-route.ts");
      writeFileSync(outsideLlms, "# Outside\n");
      writeFileSync(outsideJson, "{}\n");
      writeFileSync(outsideRoute, "export function GET() { return new Response('ok'); }\n");

      const dirTrapRepo = join(scratch, "s21-dir-trap");
      mkdirSync(join(dirTrapRepo, "llms.txt"), { recursive: true });
      mkdirSync(join(dirTrapRepo, ".dsaf/ds-manifest.json"), { recursive: true });
      mkdirSync(join(dirTrapRepo, "src/components"), { recursive: true });
      writeFileSync(join(dirTrapRepo, "src/components/Widget.tsx"), "export const Widget = () => <div />;\n");

      const dirLlms = checkLlmsTxt(dirTrapRepo, { mode: "S" });
      assert.equal(dirLlms.present, false, "S-21: directory named llms.txt must NOT satisfy checkLlmsTxt");
      assert.equal(dirLlms.allPassed, false);
      assert.equal(dirLlms.findings[0]?.ruleId, "dsaf/llms-txt-missing");

      const dirManifestParity = auditComponentParity(dirTrapRepo, { mode: "S" });
      assert.equal(
        dirManifestParity.components[0]?.parity?.aiManifest,
        false,
        "S-21: directory named .dsaf/ds-manifest.json must NOT satisfy aiManifest"
      );

      const symTrapRepo = join(scratch, "s21-sym-trap");
      mkdirSync(join(symTrapRepo, "app/llms.txt"), { recursive: true });
      mkdirSync(join(symTrapRepo, ".dsaf"), { recursive: true });
      mkdirSync(join(symTrapRepo, "src/components"), { recursive: true });
      writeFileSync(join(symTrapRepo, "src/components/Widget.tsx"), "export const Widget = () => <div />;\n");
      const symMade =
        trySymlink(outsideLlms, join(symTrapRepo, "llms.txt"), "file") &&
        trySymlink(outsideRoute, join(symTrapRepo, "app/llms.txt/route.ts"), "file") &&
        trySymlink(outsideJson, join(symTrapRepo, ".dsaf/ds-manifest.json"), "file");
      if (symMade) {
        const symLlms = checkLlmsTxt(symTrapRepo, { mode: "S" });
        assert.equal(symLlms.present, false, "S-21: escaping symlink llms.txt and route.ts must be rejected");
        assert.equal(symLlms.allPassed, false);
        const symManifestParity = auditComponentParity(symTrapRepo, { mode: "S" });
        assert.equal(
          symManifestParity.components[0]?.parity?.aiManifest,
          false,
          "S-21: escaping symlink .dsaf/ds-manifest.json must be rejected"
        );
      }

      // Clean control: valid app/(llms)/llms.txt/route.ts and regular .dsaf/ds-manifest.json succeed
      const validRouteRepo = join(scratch, "s21-valid-route");
      mkdirSync(join(validRouteRepo, "app/(llms)/llms.txt"), { recursive: true });
      mkdirSync(join(validRouteRepo, ".dsaf"), { recursive: true });
      mkdirSync(join(validRouteRepo, "src/components"), { recursive: true });
      writeFileSync(join(validRouteRepo, "app/(llms)/llms.txt/route.ts"), "export function GET() { return new Response('ok'); }\n");
      writeFileSync(join(validRouteRepo, ".dsaf/ds-manifest.json"), "{}\n");
      writeFileSync(join(validRouteRepo, "src/components/Widget.tsx"), "export const Widget = () => <div />;\n");
      const validLlms = checkLlmsTxt(validRouteRepo, { mode: "S" });
      assert.equal(validLlms.present, true);
      assert.equal(validLlms.allPassed, true);
      assert.equal(auditComponentParity(validRouteRepo, { mode: "S" }).components[0]?.parity?.aiManifest, true);
    }

    // 8. S-79: auditComponentParity must not double-count compound component families across subfolders
    {
      const compRepo = join(scratch, "s79-compound");
      mkdirSync(join(compRepo, "src/components/ActionList"), { recursive: true });
      mkdirSync(join(compRepo, "src/components/KeybindingHint/components"), { recursive: true });
      writeFileSync(join(compRepo, "package.json"), JSON.stringify({ name: "@acme/compound-ds" }));
      writeFileSync(join(compRepo, "src/components/ActionList.tsx"), "export function ActionList() { return <ul />; }\n");
      writeFileSync(join(compRepo, "src/components/ActionList/Divider.tsx"), "export function Divider() { return <li />; }\n");
      writeFileSync(join(compRepo, "src/components/ActionList/Header.tsx"), "export function Header() { return <li />; }\n");
      writeFileSync(join(compRepo, "src/components/KeybindingHint/KeybindingHint.tsx"), "export function KeybindingHint() { return <kbd />; }\n");
      writeFileSync(join(compRepo, "src/components/KeybindingHint/components/Key.tsx"), "export function Key() { return <span />; }\n");

      const res = auditComponentParity(compRepo, { mode: "S" });
      assert.equal(res.totalComponents, 2, `S-79: expected 2 component families, got ${JSON.stringify(res.components)}`);
      assert.equal(res.findings.length, 2);
      const al = res.components.find((c) => c.name === "ActionList");
      const kh = res.components.find((c) => c.name === "KeybindingHint");
      assert.equal(al?.file, "src/components/ActionList.tsx");
      assert.equal(kh?.file, "src/components/KeybindingHint/KeybindingHint.tsx");

      // Clean control: same component name in two distinct packages remains 2 distinct components
      const multiPkgRepo = join(scratch, "s79-multipkg");
      mkdirSync(join(multiPkgRepo, "packages/web/src/components"), { recursive: true });
      mkdirSync(join(multiPkgRepo, "packages/mobile/src/components"), { recursive: true });
      writeFileSync(join(multiPkgRepo, "packages/web/src/components/Badge.tsx"), "export const Badge = () => <span />;\n");
      writeFileSync(join(multiPkgRepo, "packages/mobile/src/components/Badge.tsx"), "export const Badge = () => <span />;\n");
      assert.equal(auditComponentParity(multiPkgRepo, { mode: "S" }).totalComponents, 2);
    }

    // 9. S-80: customRules from repoA must not leak into buildDsManifest(repoB) or mutate shared RULE_CATALOG
    {
      const repoA = join(scratch, "s80-repo-a");
      const repoB = join(scratch, "s80-repo-b");
      mkdirSync(join(repoA, "src"), { recursive: true });
      mkdirSync(join(repoB, "src"), { recursive: true });
      writeFileSync(
        join(repoA, "dsaf.config.json"),
        JSON.stringify({
          customRules: [
            {
              id: "custom/no-blink",
              message: "Disallow blink animation.",
              level: "error",
              declaration: { property: "animation-name", value: "blink" },
            },
          ],
        })
      );
      writeFileSync(join(repoA, "src/a.css"), ".a { animation-name: blink; }\n");
      writeFileSync(join(repoB, "src/b.css"), ".b { color: #111111; }\n");

      const rulesA = getRulesForPaths(repoA, { paths: ["src/a.css"] });
      assert.ok(
        rulesA.applicableRules.some((r) => r.id === "custom/no-blink"),
        "S-80: getRulesForPaths(repoA) must include repoA custom rule"
      );
      const manB = buildDsManifest(repoB);
      assert.equal(
        manB.activeRulesSummary.floorRuleIds.includes("custom/no-blink"),
        false,
        "S-80: repoA custom rule must NOT leak into buildDsManifest(repoB)"
      );
      const rulesB = getRulesForPaths(repoB, { paths: ["src/b.css"] });
      assert.equal(
        rulesB.applicableRules.some((r) => r.id === "custom/no-blink"),
        false,
        "S-80: repoA custom rule must NOT leak into getRulesForPaths(repoB)"
      );
      assert.equal(Object.hasOwn(RULE_CATALOG, "custom/no-blink"), false, "S-80: shared RULE_CATALOG must remain unpolluted");
      assert.equal(Object.hasOwn(RULE_DOMAIN_META, "custom/no-blink"), false, "S-80: shared RULE_DOMAIN_META must remain unpolluted");

      // Clean control: buildDsManifest(repoA) reflects repoA custom rule without leaking into subsequent repoB call
      const manA = buildDsManifest(repoA);
      assert.ok(manA.activeRulesSummary.floorRuleIds.includes("custom/no-blink"));
      assert.equal(buildDsManifest(repoB).activeRulesSummary.floorRuleIds.includes("custom/no-blink"), false);
    }

    // 10. S-97: isDedicatedTokenSheet / cssTokenFiles accept .pcss and .postcss stylesheets
    {
      const pcssRepo = join(scratch, "s97-pcss");
      mkdirSync(join(pcssRepo, "src/styles"), { recursive: true });
      mkdirSync(join(pcssRepo, "themes"), { recursive: true });
      writeFileSync(join(pcssRepo, "src/styles/tokens.pcss"), ":root { --ds-accent: #1d4ed8; }\n");
      writeFileSync(join(pcssRepo, "themes/dark.postcss"), ":root { --ds-dark-bg: #0b1120; }\n");
      writeFileSync(join(pcssRepo, "src/styles/button.pcss"), ".btn { color: var(--ds-accent); }\n");

      const pcssManifest = buildDsManifest(pcssRepo);
      assert.ok(pcssManifest.tokens.cssTokenFiles.includes("src/styles/tokens.pcss"), "S-97: must include tokens.pcss");
      assert.ok(pcssManifest.tokens.cssTokenFiles.includes("themes/dark.postcss"), "S-97: must include themes/dark.postcss");
      assert.equal(pcssManifest.tokens.cssTokenFiles.includes("src/styles/button.pcss"), false, "S-97: component pcss stays non-token");
      assert.ok(pcssManifest.tokens.cssVarCount >= 2);

      assert.deepEqual(classifyFilePath("src/styles/tokens.pcss"), { path: "src/styles/tokens.pcss", domain: "tokens", subKind: "css-tokens" });
      assert.deepEqual(classifyFilePath("themes/dark.postcss"), { path: "themes/dark.postcss", domain: "tokens", subKind: "css-tokens" });
      assert.deepEqual(classifyFilePath("src/styles/button.pcss"), { path: "src/styles/button.pcss", domain: "css", subKind: "pcss" });
    }

    // 11. S2-27: auditBilingualParity must strip UTF-8 BOM from locale JSON files
    {
      const bomRepo = join(scratch, "s227-bom-locales");
      mkdirSync(join(bomRepo, "locales/en"), { recursive: true });
      mkdirSync(join(bomRepo, "locales/zh"), { recursive: true });
      writeFileSync(join(bomRepo, "locales/en/common.json"), "\uFEFF" + JSON.stringify({ a: "One", b: "Two" }));
      writeFileSync(join(bomRepo, "locales/zh/common.json"), JSON.stringify({ a: "一" }));
      const bomFail = auditBilingualParity(bomRepo);
      assert.equal(bomFail.applicable, true, "S2-27: BOM-prefixed en locale must not be silently dropped");
      assert.deepEqual(bomFail.locales.sort(), ["en", "zh"]);
      assert.deepEqual(bomFail.missingKeys.zh, ["common.b"]);
      assert.equal(bomFail.findings.some((f) => f.ruleId === "dsaf/bilingual-parity-gap"), true);

      writeFileSync(join(bomRepo, "locales/zh/common.json"), "\uFEFF" + JSON.stringify({ a: "一", b: "二" }));
      const bomClean = auditBilingualParity(bomRepo);
      assert.equal(bomClean.applicable, true, "S2-27 control: matching BOM-prefixed locales must pass");
      assert.equal(bomClean.passed, true);
      assert.equal(bomClean.findings.length, 0);
    }

    // 12. Round 4 Audit Fixes: S4-12 (symlinked rootDir + canonical precollectedFiles), S4-19 (UTF-16 LE/BE)
    {
      const toUtf16BeBom = (str) => {
        const le = Buffer.from(str, "utf16le");
        le.swap16();
        return Buffer.concat([Buffer.from([0xfe, 0xff]), le]);
      };
      const toUtf16LeBom = (str) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(str, "utf16le")]);

      // S4-12
      const s412Real = join(scratch, "s412-real");
      const s412Sym = join(scratch, "s412-sym");
      const s412Out = join(scratch, "s412-outside");
      mkdirSync(join(s412Real, "src/components"), { recursive: true });
      mkdirSync(join(s412Real, "app/llms.txt"), { recursive: true });
      mkdirSync(join(s412Out, "src/components"), { recursive: true });
      mkdirSync(join(s412Out, "app/llms.txt"), { recursive: true });
      const btnAbs = join(s412Real, "src/components/Button.tsx");
      const routeAbs = join(s412Real, "app/llms.txt/route.ts");
      writeFileSync(btnAbs, "export const Button = () => <button />;\n");
      writeFileSync(routeAbs, "export function GET() { return new Response('ok'); }\n");
      writeFileSync(join(s412Out, "src/components/Evil.tsx"), "export const Evil = () => <div />;\n");
      writeFileSync(join(s412Out, "app/llms.txt/route.ts"), "export function GET() { return new Response('evil'); }\n");

      if (trySymlink(resolve(s412Real), s412Sym, "dir")) {
        const s412RealCanon = safeReal(s412Real);
        const btnReal = join(s412RealCanon, "src/components/Button.tsx");
        const routeReal = join(s412RealCanon, "app/llms.txt/route.ts");
        const canonPre = [
          { abs: btnReal, real: btnReal },
          { abs: routeReal, real: routeReal },
        ];
        const parityRes = auditComponentParity(s412Sym, { mode: "S", precollectedFiles: canonPre });
        assert.equal(parityRes.totalComponents, 1, "S4-12: symlinked rootDir with canonical precollectedFiles must keep Button.tsx");
        assert.equal(parityRes.components[0]?.parity?.aiManifest, true);
        const llmsRes = checkLlmsTxt(s412Sym, { mode: "S", precollectedFiles: canonPre });
        assert.equal(llmsRes.present, true, "S4-12: symlinked rootDir with canonical precollectedFiles must detect llms route");
        assert.equal(auditComponentParity(s412Sym, { mode: "S", precollectedFiles: [btnReal, routeReal] }).totalComponents, 1);
        assert.equal(checkLlmsTxt(s412Sym, { mode: "S", precollectedFiles: [btnReal, routeReal] }).present, true);

        // Clean negative control: escaping outside files in precollectedFiles remain rejected
        const escPre = [
          { abs: join(s412Out, "src/components/Evil.tsx"), real: join(s412Out, "src/components/Evil.tsx") },
          { abs: join(s412Out, "app/llms.txt/route.ts"), real: join(s412Out, "app/llms.txt/route.ts") },
        ];
        assert.equal(auditComponentParity(s412Sym, { mode: "S", precollectedFiles: escPre }).totalComponents, 0, "S4-12 control: escaping component rejected");
        assert.equal(checkLlmsTxt(s412Sym, { mode: "S", precollectedFiles: escPre }).present, false, "S4-12 control: escaping llms route rejected");
      }

      // S4-19: UTF-16 LE/BE BOM DESIGN.md + locales in buildDsManifest, auditComponentParity, auditBilingualParity
      const s419Repo = join(scratch, "s419-utf16");
      mkdirSync(join(s419Repo, "src/components"), { recursive: true });
      mkdirSync(join(s419Repo, "locales/en"), { recursive: true });
      mkdirSync(join(s419Repo, "locales/zh"), { recursive: true });
      writeFileSync(join(s419Repo, "src/components/Button.tsx"), "export const Button = () => <button />;\n");
      writeFileSync(
        join(s419Repo, "DESIGN.md"),
        toUtf16LeBom("# Design System\n\n## Colors\n- primary: #1d4ed8\n\n## Components\n- Button\n")
      );
      writeFileSync(join(s419Repo, "locales/en/common.json"), toUtf16BeBom(JSON.stringify({ ok: "OK", extra: "Extra" })));
      writeFileSync(join(s419Repo, "locales/zh/common.json"), toUtf16LeBom(JSON.stringify({ ok: "好" })));

      const manUtf16 = buildDsManifest(s419Repo);
      assert.equal(manUtf16.designMd.colors.count, 1, "S4-19: UTF-16 LE BOM DESIGN.md colors must be parsed in buildDsManifest");
      const parityUtf16 = auditComponentParity(s419Repo, { mode: "S" });
      assert.equal(parityUtf16.components[0]?.parity?.docs, true, "S4-19: UTF-16 LE BOM DESIGN.md Button docs must match");
      const biUtf16 = auditBilingualParity(s419Repo);
      assert.equal(biUtf16.applicable, true, "S4-19: UTF-16 BE/LE locale JSONs must decode in auditBilingualParity");
      assert.deepEqual(biUtf16.missingKeys.zh, ["common.extra"]);

      // Clean control: binary DESIGN.md / locale does not crash
      writeFileSync(join(s419Repo, "DESIGN.md"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1, 2, 3]));
      const manBin = buildDsManifest(s419Repo);
      assert.equal(manBin.designMd.colors.count, 0, "S4-19 control: binary DESIGN.md ignored cleanly");

      // S5-07: UTF-16 LE/BE BOM DESIGN.md works in auditComponentParity even when opts.readText reads UTF-8
      const utf8CacheRead = (absPath) => readFileSync(absPath, "utf8");
      const s507Repo = join(scratch, "s507-utf16-parity");
      mkdirSync(join(s507Repo, "src/components"), { recursive: true });
      mkdirSync(join(s507Repo, "src/components/__tests__"), { recursive: true });
      writeFileSync(join(s507Repo, "src/components/Button.tsx"), "export const Button = () => <button />;\n");
      writeFileSync(join(s507Repo, "src/components/Button.stories.tsx"), "export default { title: 'Button' };\n");
      writeFileSync(join(s507Repo, "src/components/Button.test.tsx"), "test('Button', () => {});\n");
      writeFileSync(
        join(s507Repo, "DESIGN.md"),
        toUtf16LeBom("# Design System\n\n## Components\n- Button\n")
      );
      const s507LeParity = auditComponentParity(s507Repo, { mode: "S", readText: utf8CacheRead });
      assert.equal(s507LeParity.allPassed, true, "S5-07: UTF-16 LE BOM DESIGN.md must pass parity under UTF-8 readText cache");
      assert.equal(s507LeParity.fullParityCount, 1);
      assert.equal(s507LeParity.components[0]?.parity?.docs, true);
      assert.equal(s507LeParity.components[0]?.parity?.aiManifest, true);

      writeFileSync(
        join(s507Repo, "DESIGN.md"),
        toUtf16BeBom("# Design System\n\n## Components\n- Button\n")
      );
      const s507BeParity = auditComponentParity(s507Repo, { mode: "S", readText: utf8CacheRead });
      assert.equal(s507BeParity.allPassed, true, "S5-07: UTF-16 BE BOM DESIGN.md must pass parity under UTF-8 readText cache");
      assert.equal(s507BeParity.fullParityCount, 1);

      // Clean negative control: UTF-16 LE BOM DESIGN.md missing Button still reports parity gap
      writeFileSync(
        join(s507Repo, "DESIGN.md"),
        toUtf16LeBom("# Design System\n\n## Colors\n- primary: #1d4ed8\n")
      );
      const s507CtrlParity = auditComponentParity(s507Repo, { mode: "S", readText: utf8CacheRead });
      assert.equal(s507CtrlParity.allPassed, false, "S5-07 control: UTF-16 DESIGN.md omitting Button must still fail parity");
      assert.equal(s507CtrlParity.fullParityCount, 0);
      assert.equal(s507CtrlParity.components[0]?.parity?.docs, false);
      assert.equal(s507CtrlParity.components[0]?.parity?.aiManifest, false);

      // S6-19: auditComponentParity guards DESIGN.md with isFile(), treats readText===null as missing/unreadable, and falls back to design.md
      const s619DirCase = join(scratch, "s619-dir-design");
      mkdirSync(join(s619DirCase, "src/components"), { recursive: true });
      mkdirSync(join(s619DirCase, "DESIGN.md"), { recursive: true });
      writeFileSync(join(s619DirCase, "src/components/Button.tsx"), "export const Button = () => <button />;\n");
      writeFileSync(join(s619DirCase, "src/components/Button.stories.tsx"), "export default { title: 'Button' };\n");
      writeFileSync(join(s619DirCase, "src/components/Button.test.tsx"), "test('Button', () => {});\n");
      const s619DirRes = auditComponentParity(s619DirCase, { mode: "S", readText: utf8CacheRead });
      assert.equal(s619DirRes.components[0]?.parity?.docs, false, "S6-19: DESIGN.md directory must not throw EISDIR under readText");
      assert.equal(s619DirRes.components[0]?.parity?.aiManifest, false);

      const s619NullCase = join(scratch, "s619-null-readtext");
      mkdirSync(join(s619NullCase, "src/components"), { recursive: true });
      writeFileSync(join(s619NullCase, "src/components/Button.tsx"), "export const Button = () => <button />;\n");
      writeFileSync(join(s619NullCase, "src/components/Button.stories.tsx"), "export default { title: 'Button' };\n");
      writeFileSync(join(s619NullCase, "src/components/Button.test.tsx"), "test('Button', () => {});\n");
      writeFileSync(join(s619NullCase, "DESIGN.md"), "# Design System\n\n## Components\n- Button\n");
      const s619NullRes = auditComponentParity(s619NullCase, { mode: "S", readText: () => null });
      assert.equal(s619NullRes.components[0]?.parity?.docs, false, "S6-19: opts.readText returning null must treat DESIGN.md as unreadable/missing");
      assert.equal(s619NullRes.components[0]?.parity?.aiManifest, false);

      const s619LowerCase = join(scratch, "s619-lower-design");
      mkdirSync(join(s619LowerCase, "src/components"), { recursive: true });
      writeFileSync(join(s619LowerCase, "src/components/Button.tsx"), "export const Button = () => <button />;\n");
      writeFileSync(join(s619LowerCase, "src/components/Button.stories.tsx"), "export default { title: 'Button' };\n");
      writeFileSync(join(s619LowerCase, "src/components/Button.test.tsx"), "test('Button', () => {});\n");
      writeFileSync(join(s619LowerCase, "design.md"), "# Design System\n\n## Components\n- Button\n");
      const s619LowerRes = auditComponentParity(s619LowerCase, { mode: "S" });
      assert.equal(s619LowerRes.allPassed, true, "S6-19: lowercase design.md must satisfy parity");
      assert.equal(s619LowerRes.components[0]?.parity?.docs, true);
      assert.equal(s619LowerRes.components[0]?.parity?.aiManifest, true);

      // S8-30: empty positional "" under --mode rules must exit 2 (not fall back to cwd)
      const dsCliPath = fileURLToPath(DS_MANIFEST_MODULE_URL);
      const emptyRulesPos = spawnSync(process.execPath, [dsCliPath, "--mode", "rules", "", "--json"], { encoding: "utf8" });
      assert.equal(emptyRulesPos.status, 2, `S8-30: --mode rules "" must exit 2 (got ${emptyRulesPos.status}, stdout=${emptyRulesPos.stdout})`);
      const blankRulesPos = spawnSync(process.execPath, [dsCliPath, "--mode", "rules", "   ", "--json"], { encoding: "utf8" });
      assert.equal(blankRulesPos.status, 2, "S8-30: whitespace positional under --mode rules must exit 2");
      const emptyManifestPos = spawnSync(process.execPath, [dsCliPath, "", "--json"], { encoding: "utf8" });
      assert.equal(emptyManifestPos.status, 2, "S8-30: empty positional in manifest mode must exit 2");
      const validRulesPos = spawnSync(process.execPath, [dsCliPath, "--mode", "rules", repo, "--json"], { encoding: "utf8" });
      assert.equal(validRulesPos.status, 0, `S8-30 control: valid directory positional under --mode rules must exit 0: ${validRulesPos.stderr}`);

      // S12-15: precollectedFiles ciFs/canonParent fallback in auditComponentParity + findLlmsRoute & symlink exclusion parity
      const s1215SymCase = join(scratch, "s1215-sym-parity");
      mkdirSync(join(s1215SymCase, "other"), { recursive: true });
      mkdirSync(join(s1215SymCase, "src/components/Card"), { recursive: true });
      writeFileSync(join(s1215SymCase, "other/Card.tsx"), "export const Card = () => <div />;\n");
      if (trySymlink("../../../other/Card.tsx", join(s1215SymCase, "src/components/Card/Card.tsx"), "file")) {
        const s1215Canon = safeReal(s1215SymCase) || s1215SymCase;
        const symCardAbs = join(s1215Canon, "src/components/Card/Card.tsx");
        const walkSymParity = auditComponentParity(s1215SymCase, { mode: "S" });
        assert.equal(walkSymParity.totalComponents, 0, "S12-15(b) baseline: walk skips symlinked component");
        const preSymFlag = auditComponentParity(s1215SymCase, {
          mode: "S",
          precollectedFiles: [{ abs: symCardAbs, isSymlink: true }],
        });
        assert.equal(preSymFlag.totalComponents, 0, "S12-15(b): isSymlink:true precollectedFile must match walk (0 components)");
        const preSymPath = auditComponentParity(s1215SymCase, {
          mode: "S",
          precollectedFiles: [{ abs: symCardAbs, isSymlink: false }],
        });
        assert.equal(preSymPath.totalComponents, 0, "S12-15(b): symlinked file with isSymlink:false must still be excluded");
      }
      writeFileSync(join(s1215SymCase, "src/components/RealBtn.tsx"), "export const RealBtn = () => <button />;\n");
      const s1215CanonCtrl = safeReal(s1215SymCase) || s1215SymCase;
      assert.equal(
        auditComponentParity(s1215SymCase, {
          mode: "S",
          precollectedFiles: [join(s1215CanonCtrl, "src/components/RealBtn.tsx")],
        }).totalComponents,
        1,
        "S12-15(b) control: regular component file matches walk"
      );

      // S12-15(a): canonParent + case-insensitive FS (darwin/win32) fallback in auditComponentParity & findLlmsRoute
      const s1215Host = join(scratch, "s1215-host");
      const s1215Repo = join(s1215Host, "myrepo");
      const s1215LinkHost = join(scratch, "s1215-link-host");
      const s1215Escape = join(s1215Host, "myrepo2");
      mkdirSync(join(s1215Repo, "src/components"), { recursive: true });
      mkdirSync(join(s1215Repo, "src/app/llms.txt"), { recursive: true });
      mkdirSync(join(s1215Escape, "src/components"), { recursive: true });
      mkdirSync(join(s1215Escape, "src/app/llms.txt"), { recursive: true });
      writeFileSync(join(s1215Repo, "src/components/Button.tsx"), "export const Button = () => <button />;\n");
      writeFileSync(join(s1215Repo, "src/app/llms.txt/route.ts"), "export function GET() { return new Response('ok'); }\n");
      writeFileSync(join(s1215Escape, "src/components/Evil.tsx"), "export const Evil = () => <div />;\n");
      writeFileSync(join(s1215Escape, "src/app/llms.txt/route.ts"), "export function GET() { return new Response('evil'); }\n");
      const s1215RepoCanon = safeReal(s1215Repo) || s1215Repo;
      if (trySymlink(resolve(s1215Host), s1215LinkHost, "dir")) {
        const parentLinkFiles = [
          join(s1215LinkHost, "myrepo/src/components/Button.tsx"),
          join(s1215LinkHost, "myrepo/src/app/llms.txt/route.ts"),
        ];
        assert.equal(
          auditComponentParity(s1215RepoCanon, { mode: "S", precollectedFiles: parentLinkFiles }).totalComponents,
          1,
          "S12-15(a): canonParent fallback resolves symlinked ancestor path in auditComponentParity"
        );
        assert.equal(
          checkLlmsTxt(s1215RepoCanon, { mode: "S", precollectedFiles: parentLinkFiles }).present,
          true,
          "S12-15(a): canonParent fallback detects llms.txt route via findLlmsRoute"
        );
      }
      if (process.platform === "darwin" || process.platform === "win32") {
        const s1215HostCanon = safeReal(s1215Host) || s1215Host;
        const upperPre = [
          {
            abs: join(s1215HostCanon, "MYREPO/src/components/Button.tsx"),
            real: join(s1215HostCanon, "MYREPO/src/components/Button.tsx"),
          },
          {
            abs: join(s1215HostCanon, "MYREPO/src/app/llms.txt/route.ts"),
            real: join(s1215HostCanon, "MYREPO/src/app/llms.txt/route.ts"),
          },
        ];
        const ciParity = auditComponentParity(s1215RepoCanon, { mode: "S", precollectedFiles: upperPre });
        assert.equal(ciParity.totalComponents, 1, "S12-15(a): case-variant repo dirname in precollectedFiles must retain Button.tsx");
        assert.equal(ciParity.components[0]?.parity?.aiManifest, true);
        assert.equal(
          checkLlmsTxt(s1215RepoCanon, { mode: "S", precollectedFiles: upperPre }).present,
          true,
          "S12-15(a): case-variant repo dirname in precollectedFiles must detect llms.txt route"
        );
        const escCasePre = [
          {
            abs: join(s1215HostCanon, "MYREPO2/src/components/Evil.tsx"),
            real: join(s1215HostCanon, "MYREPO2/src/components/Evil.tsx"),
          },
          {
            abs: join(s1215HostCanon, "MYREPO2/src/app/llms.txt/route.ts"),
            real: join(s1215HostCanon, "MYREPO2/src/app/llms.txt/route.ts"),
          },
        ];
        assert.equal(auditComponentParity(s1215RepoCanon, { mode: "S", precollectedFiles: escCasePre }).totalComponents, 0, "S12-15(a) control: sibling MYREPO2 stays rejected");
        assert.equal(checkLlmsTxt(s1215RepoCanon, { mode: "S", precollectedFiles: escCasePre }).present, false, "S12-15(a) control: sibling MYREPO2 route stays rejected");
      }
    }

    console.log(`DS_MANIFEST_SELF_TEST_PASSED (v${DS_MANIFEST_VERSION} manifest + concern rules + diff fallback + dense + containment)`);
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
