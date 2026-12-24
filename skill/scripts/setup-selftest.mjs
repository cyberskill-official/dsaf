/**
 * DSAF setup self-test suite (`dsaf setup --self-test`, `node setup.mjs --self-test`).
 *
 * Loaded on demand by `runSelfTest()` in setup.mjs, so normal setup runs never parse this file.
 * Module internals arrive through one explicit object built in setup.mjs; `SETUP_MODULE_URL` is
 * setup.mjs's own `import.meta.url`, so every re-spawn below still runs setup.mjs, not this file.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { installAgentHook } from "./dsaf-hook.mjs";
import { WORKFLOW_ACTIONS, generateGuardrails } from "./generate-guardrails.mjs";
import { isStableInstallPath } from "./mcp-server.mjs";
import { createSections } from "./sections-selftest.mjs";

// These name the real directories of the clients: the tests write only below a home of their own.
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.CODEX_HOME;

export function runSelfTest({
  SETUP_MODULE_URL,
  buildAutoUpdateWorkflowYml,
  buildCiWorkflowYml,
  hasDsafHookConfigured,
  runSetup,
  SETUP_VERSION,
}) {
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-setup-test-"));
  process.once("exit", () => rmSync(scratch, { recursive: true, force: true }));
  // Sections: every one runs even after a failure, and `--filter <id>` runs a part (sections-selftest.mjs).
  const { section, finish } = createSections();
  const fakeHome = join(scratch, "home");
  const repoDir = join(scratch, "app");
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "demo", dependencies: { react: "^19.0.0" } }));
  writeFileSync(join(repoDir, "src/Button.tsx"), "export function Button() { return <button type=\"button\">Save</button>; }\n");

  section("dry-run", () => {
    const dryRes = runSetup({ targetDir: repoDir, home: fakeHome, agent: "claude", scope: "user", withHook: true, withCi: true, dryRun: true });
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.skills.length, 1);
    assert.equal(dryRes.mcp.length, 1);
    assert.ok(dryRes.ci && dryRes.ci.created.includes(".claude/settings.json"));
    assert.equal(existsSync(join(fakeHome, ".claude/skills/dsaf/SKILL.md")), false);
    assert.equal(existsSync(join(repoDir, ".github/workflows/dsaf-gate.yml")), false);
  });

  section("mcp-entry+ci-version-pin", () => {
    // User-scope MCP entry: a stable install is launched by absolute path, never resolved from the opened project.
    const stableBin = join(scratch, "inst/node_modules/@cyberskill/dsaf/bin/dsaf.mjs");
    const npxBin = join(scratch, "_npx/abc123/node_modules/@cyberskill/dsaf/bin/dsaf.mjs");
    for (const b of [stableBin, npxBin]) {
      mkdirSync(dirname(b), { recursive: true });
      writeFileSync(b, "");
    }
    const noTmp = [join(scratch, "not-the-temp-dir")];
    assert.equal(isStableInstallPath(stableBin, noTmp), true);
    assert.equal(isStableInstallPath(npxBin, noTmp), false, "a path under an _npx cache is not a stable install");
    assert.equal(isStableInstallPath(stableBin), false, "a path under the OS temp dir is not a stable install");
    assert.equal(isStableInstallPath(join(scratch, "missing/bin/dsaf.mjs"), noTmp), false);
    const applied = runSetup({
      targetDir: repoDir,
      home: fakeHome,
      agent: "claude",
      scope: "user",
      withHook: true,
      withCi: true,
      withAutoUpdate: true,
      dsafBin: stableBin,
      tmpRoots: noTmp,
    });
    assert.equal(applied.schema, "dsaf-setup/1");
    assert.equal(applied.version, SETUP_VERSION);
    assert.ok(existsSync(join(fakeHome, ".claude/skills/dsaf/SKILL.md")));
    const mcpCfg = JSON.parse(readFileSync(join(fakeHome, ".claude.json"), "utf8"));
    assert.deepEqual(mcpCfg.mcpServers.dsaf, { command: "node", args: [stableBin, "mcp"] });
    assert.equal(applied.mcp[0].launch, "path");
    assert.equal(existsSync(join(fakeHome, ".dsaf/npx")), false);
    // npx cache / temp run: pinned npx kept, resolved from a directory outside any project; other config keys survive
    const npxHome = join(scratch, "home-npx");
    mkdirSync(npxHome, { recursive: true });
    writeFileSync(join(npxHome, ".claude.json"), JSON.stringify({ keep: 1, mcpServers: { other: { command: "x" } } }));
    for (const [bin, roots] of [[npxBin, noTmp], [stableBin, undefined]]) {
      const npxRes = runSetup({ targetDir: repoDir, home: npxHome, agent: "claude", scope: "user", noSkill: true, dsafBin: bin, tmpRoots: roots });
      const npxCfg = JSON.parse(readFileSync(join(npxHome, ".claude.json"), "utf8"));
      assert.deepEqual(npxCfg.mcpServers.dsaf, { command: "npx", args: ["--prefix", join(npxHome, ".dsaf", "npx"), "-y", `@cyberskill/dsaf@${SETUP_VERSION}`, "mcp"] });
      assert.equal(npxCfg.keep, 1);
      assert.deepEqual(npxCfg.mcpServers.other, { command: "x" });
      assert.equal(npxRes.mcp[0].launch, "npx-prefix");
      assert.ok(statSync(join(npxHome, ".dsaf/npx")).isDirectory());
    }
    // --track-latest (user scope) and project scope keep their npx forms; a dry run writes nothing
    runSetup({ targetDir: repoDir, home: npxHome, agent: "claude", scope: "user", noSkill: true, trackLatest: true, dsafBin: stableBin, tmpRoots: noTmp });
    assert.deepEqual(JSON.parse(readFileSync(join(npxHome, ".claude.json"), "utf8")).mcpServers.dsaf, { command: "npx", args: ["-y", "@cyberskill/dsaf@latest", "mcp"] });
    const projRepo = join(scratch, "mcp-project-scope");
    mkdirSync(projRepo, { recursive: true });
    const projRes = runSetup({ targetDir: projRepo, home: fakeHome, agent: "claude", scope: "project", noSkill: true, dsafBin: stableBin, tmpRoots: noTmp });
    assert.deepEqual(JSON.parse(readFileSync(join(projRepo, ".mcp.json"), "utf8")).mcpServers.dsaf, { command: "npx", args: ["-y", `@cyberskill/dsaf@${SETUP_VERSION}`, "mcp"] });
    assert.equal(projRes.mcp[0].launch, undefined);
    const dryHome = join(scratch, "home-dry");
    mkdirSync(dryHome, { recursive: true });
    const dryMcp = runSetup({ targetDir: repoDir, home: dryHome, agent: "claude", scope: "user", noSkill: true, dryRun: true, dsafBin: npxBin, tmpRoots: noTmp });
    assert.equal(dryMcp.mcp[0].launch, "npx-prefix");
    assert.equal(existsSync(join(dryHome, ".claude.json")), false);
    assert.equal(existsSync(join(dryHome, ".dsaf")), false);
    assert.ok(existsSync(join(repoDir, ".claude/settings.json")));
    assert.ok(existsSync(join(repoDir, ".dsaf-guardrails/check-design-discipline.mjs")));
    assert.ok(existsSync(join(repoDir, ".github/workflows/dsaf-gate.yml")));
    assert.ok(existsSync(join(repoDir, ".github/workflows/dsaf-auto-update.yml")));
    // F5: generated CI gate pins the exact version; only the auto-update workflow follows the registry; --track-latest restores the floating forms
    assert.ok(readFileSync(join(repoDir, ".github/workflows/dsaf-gate.yml"), "utf8").includes(`uses: cyberskill-official/dsaf@v${SETUP_VERSION}\n`));
    assert.match(readFileSync(join(repoDir, ".github/workflows/dsaf-auto-update.yml"), "utf8"), /npx -y @cyberskill\/dsaf@latest update \. --all-agents --json/);
    const setupMajor = String(SETUP_VERSION).split(".")[0];
    assert.match(buildCiWorkflowYml(true), new RegExp(`uses: cyberskill-official\\/dsaf@v${setupMajor}\\n`));
    const trackRepo = join(scratch, "f5-track-latest");
    mkdirSync(trackRepo, { recursive: true });
    runSetup({ targetDir: trackRepo, home: fakeHome, agent: "claude", scope: "project", noSkill: true, withHook: true, trackLatest: true });
    assert.deepEqual(JSON.parse(readFileSync(join(trackRepo, ".mcp.json"), "utf8")).mcpServers.dsaf.args, ["-y", "@cyberskill/dsaf@latest", "mcp"]);
    assert.ok(readFileSync(join(trackRepo, ".claude/settings.json"), "utf8").includes('"npx -y @cyberskill/dsaf hook stdin"'));
    assert.equal(existsSync(join(repoDir, ".dsaf/STRATEGY.md")), false, "Auto-evolve STRATEGY.md must not be created");
    assert.throws(() => runSetup({ targetDir: repoDir, home: fakeHome, scope: "projct" }), /Unsupported --scope/);
  });

  section("scope-case", () => {
    // Case-normalized --scope
    const caseRes = runSetup({ targetDir: repoDir, home: fakeHome, agent: "claude", scope: "USER", dryRun: true });
    assert.equal(caseRes.scope, "user");
  });

  section("agents-and-ci", () => {
    // Multi-agent hook + CI setup
    const agCursorDir = join(scratch, "ag-cursor");
    mkdirSync(join(agCursorDir, "src"), { recursive: true });
    writeFileSync(join(agCursorDir, "src/App.tsx"), "export const App = () => null;\n");
    const agCursor = runSetup({ targetDir: agCursorDir, home: fakeHome, agent: "antigravity,cursor", scope: "project", withHook: true, withCi: true });
    assert.equal(existsSync(join(agCursorDir, ".cursor/hooks.json")), true, "cursor hook must be installed");
    assert.equal(existsSync(join(agCursorDir, ".claude/settings.json")), false, "unrequested claude hook must not be installed");
    assert.equal(agCursor.skills.length, 2);

    const claudeCursorDir = join(scratch, "claude-cursor");
    mkdirSync(join(claudeCursorDir, "src"), { recursive: true });
    writeFileSync(join(claudeCursorDir, "src/App.tsx"), "export const App = () => null;\n");
    const ccRes = runSetup({ targetDir: claudeCursorDir, home: fakeHome, agent: "claude,cursor", scope: "project", withHook: true });
    assert.equal(existsSync(join(claudeCursorDir, ".claude/settings.json")), true);
    assert.equal(existsSync(join(claudeCursorDir, ".cursor/hooks.json")), true);
    assert.ok(ccRes.ci.created.includes(".claude/settings.json") && ccRes.ci.created.includes(".cursor/hooks.json"));

    const threeDir = join(scratch, "three-hooks");
    mkdirSync(join(threeDir, "src"), { recursive: true });
    writeFileSync(join(threeDir, "src/App.tsx"), "export const App = () => null;\n");
    runSetup({ targetDir: threeDir, home: fakeHome, agent: "claude,cursor,codex", scope: "project", withHook: true });
    assert.equal(existsSync(join(threeDir, ".codex/hooks.json")), true, "3-agent setup must install codex hook too");

    const cleanHome = join(scratch, "untouched-home");
    mkdirSync(cleanHome, { recursive: true });
    assert.throws(
      () => runSetup({ targetDir: join(scratch, "does-not-exist"), home: cleanHome, agent: "claude", scope: "user", withCi: true }),
      /Target directory not found/
    );
    assert.equal(existsSync(join(cleanHome, ".claude")), false, "Invalid targetDir must not mutate home");

    const allDry = runSetup({ targetDir: claudeCursorDir, home: fakeHome, agent: "claude,all", scope: "project", dryRun: true });
    assert.equal(allDry.skills.length, 5);

    const r4FileTarget = join(scratch, "regular-file.txt");
    writeFileSync(r4FileTarget, "not a dir");
    assert.throws(
      () => runSetup({ targetDir: join(scratch, "missing-proj"), home: fakeHome, agent: "claude", scope: "project" }),
      /Target directory not found/
    );
    assert.throws(
      () => runSetup({ targetDir: r4FileTarget, home: fakeHome, agent: "claude", scope: "project" }),
      /Target directory not found/
    );
    const badMcpProj = join(scratch, "bad-mcp-proj");
    mkdirSync(badMcpProj, { recursive: true });
    writeFileSync(join(badMcpProj, ".mcp.json"), "{ invalid json");
    assert.throws(
      () => runSetup({ targetDir: badMcpProj, home: fakeHome, agent: "claude", scope: "project" }),
      /Existing MCP config is not valid JSON/
    );
    assert.equal(existsSync(join(badMcpProj, ".claude")), false, "Malformed .mcp.json must abort before writing skills");

    const badHookSetup = join(scratch, "bad-hook-setup");
    mkdirSync(join(badHookSetup, ".cursor"), { recursive: true });
    writeFileSync(join(badHookSetup, ".cursor/hooks.json"), "{ invalid");
    assert.throws(
      () => runSetup({ targetDir: badHookSetup, home: fakeHome, agent: "claude,cursor", scope: "project", withHook: true }),
      /Invalid JSON in existing \.cursor\/hooks\.json/
    );
    assert.equal(existsSync(join(badHookSetup, ".claude")), false);
    assert.equal(existsSync(join(badHookSetup, ".mcp.json")), false);

    assert.throws(() => runSetup({ targetDir: repoDir, home: fakeHome, agent: "" }), /Unsupported --agent/);
    assert.throws(() => runSetup({ targetDir: repoDir, home: fakeHome, scope: "" }), /Unsupported --scope/);
    const setupSelfPath = fileURLToPath(SETUP_MODULE_URL);
    assert.equal(spawnSync(process.execPath, [setupSelfPath, repoDir, "--agent", "", "--dry-run"], { env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome }, encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [setupSelfPath, repoDir, "--scope", "", "--dry-run"], { env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome }, encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [setupSelfPath, "", "--dry-run"], { env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome }, encoding: "utf8" }).status, 2);

    const r18UserHome = join(scratch, "r18-user-home");
    mkdirSync(r18UserHome, { recursive: true });
    for (const badTarget of [join(scratch, "missing-user-target"), r4FileTarget]) {
      assert.throws(() => runSetup({ targetDir: badTarget, home: r18UserHome, agent: "claude", scope: "user" }), /Target directory not found/);
      assert.equal(spawnSync(process.execPath, [setupSelfPath, badTarget, "--agent", "claude", "--scope", "user"], { env: { ...process.env, HOME: r18UserHome, USERPROFILE: r18UserHome }, encoding: "utf8" }).status, 2);
    }
    assert.equal(existsSync(join(r18UserHome, ".claude")), false);
    assert.equal(existsSync(join(r18UserHome, ".claude.json")), false);
    assert.equal(spawnSync(process.execPath, [setupSelfPath, repoDir, repoDir, "--dry-run"], { env: { ...process.env, HOME: r18UserHome, USERPROFILE: r18UserHome }, encoding: "utf8" }).status, 2);

    const r19Home = join(scratch, "r19-home");
    const r19Repo = join(scratch, "r19-broken-hook-repo");
    mkdirSync(r19Home, { recursive: true });
    mkdirSync(join(r19Repo, "src"), { recursive: true });
    writeFileSync(join(r19Repo, "src/app.css"), ".ok { opacity: 1; }\n");
    symlinkSync(join(scratch, "missing-cursor-target"), join(r19Repo, ".cursor"));
    for (const dr of [true, false]) {
      assert.throws(
        () => runSetup({ targetDir: r19Repo, home: r19Home, agent: "claude,cursor", scope: "user", withHook: true, dryRun: dr }),
        /broken/
      );
    }
    assert.equal(existsSync(join(r19Home, ".claude")), false);
    assert.equal(existsSync(join(r19Home, ".claude.json")), false);
    const helpOut = spawnSync(process.execPath, [setupSelfPath, "--help"], { encoding: "utf8" }).stdout;
    assert.match(helpOut, /antigravity\|agents\|all/);

    const r22BlockedRepo = join(scratch, "r22-blocked-repo");
    mkdirSync(r22BlockedRepo, { recursive: true });
    writeFileSync(join(r22BlockedRepo, ".claude"), "blocking file\n");
    assert.throws(
      () => runSetup({ targetDir: r22BlockedRepo, agent: "claude", scope: "project" }),
      /non-directory ancestor/
    );
  });

  section("r24", () => {
    // Round 24 (A1 HIGH-2): project-scope symlink escape via .agents -> outside must fail before writing outside
    const r24Proj = join(scratch, "r24-symlink-proj");
    const r24Ext = join(scratch, "r24-ext");
    mkdirSync(r24Proj, { recursive: true });
    mkdirSync(r24Ext, { recursive: true });
    symlinkSync(r24Ext, join(r24Proj, ".agents"));
    assert.throws(
      () => runSetup({ targetDir: r24Proj, home: fakeHome, agent: "agents", scope: "project" }),
      /escapes/i
    );
    assert.equal(existsSync(join(r24Ext, "skills")), false, "Project-scope .agents symlink escape must not write outside targetDir");
  });

  section("r27", () => {
    // Round 27 (A1-L1): partial .dsaf-guardrails/* reports pre-existing files in ci.skipped for both dryRun=true and dryRun=false
    const r27PartialCiRepo = join(scratch, "r27-partial-ci");
    mkdirSync(join(r27PartialCiRepo, ".dsaf-guardrails"), { recursive: true });
    writeFileSync(join(r27PartialCiRepo, ".dsaf-guardrails/check-design-discipline.mjs"), "// existing\n");
    const r27CiDry = runSetup({ targetDir: r27PartialCiRepo, home: fakeHome, agent: "claude", scope: "project", noSkill: true, noMcp: true, withCi: true, dryRun: true });
    const r27CiApply = runSetup({ targetDir: r27PartialCiRepo, home: fakeHome, agent: "claude", scope: "project", noSkill: true, noMcp: true, withCi: true, dryRun: false });
    assert.deepEqual(r27CiDry.ci.skipped, [".dsaf-guardrails/check-design-discipline.mjs"]);
    assert.deepEqual(r27CiApply.ci.skipped, [".dsaf-guardrails/check-design-discipline.mjs"]);
  });

  section("r28", () => {
    // Round 28 (A1-M1): intra-repo symlinked hook config must fail upfront in both --dry-run and apply before mutating HOME or earlier hooks
    const r28SymProj = join(scratch, "r28-sym-proj");
    const r28Home = join(scratch, "r28-sym-home");
    mkdirSync(join(r28SymProj, ".claude"), { recursive: true });
    mkdirSync(join(r28SymProj, ".cursor"), { recursive: true });
    mkdirSync(r28Home, { recursive: true });
    writeFileSync(join(r28SymProj, "shared-hooks.json"), "{}\n");
    symlinkSync(join(r28SymProj, "shared-hooks.json"), join(r28SymProj, ".cursor/hooks.json"));
    assert.throws(
      () => runSetup({ targetDir: r28SymProj, agent: "claude,cursor", scope: "user", home: r28Home, withHook: true, dryRun: true }),
      /symlink/i,
      "R28 A1-M1: --dry-run must reject intra-repo symlinked hook config upfront"
    );
    assert.throws(
      () => runSetup({ targetDir: r28SymProj, agent: "claude,cursor", scope: "user", home: r28Home, withHook: true, dryRun: false }),
      /symlink/i,
      "R28 A1-M1: apply must reject intra-repo symlinked hook config before mutating HOME or .claude/settings.json"
    );
    assert.equal(existsSync(join(r28Home, ".claude/skills/dsaf/SKILL.md")), false, "R28 A1-M1: HOME must stay clean on pre-flight failure");
    assert.equal(existsSync(join(r28SymProj, ".claude/settings.json")), false, "R28 A1-M1: earlier hook config must not be written on pre-flight failure");
  });

  section("r30", () => {
    // R30 (A1-M1 & A1-L2): intra-repo leaf symlink at .mcp.json and intra-repo directory symlink at .dsaf-guardrails must fail upfront in dryRun and apply
    const r30SymMcpProj = join(scratch, "r30-sym-mcp-proj");
    mkdirSync(r30SymMcpProj, { recursive: true });
    writeFileSync(join(r30SymMcpProj, "package.json"), '{"name":"r30-app"}\n');
    symlinkSync(join(r30SymMcpProj, "package.json"), join(r30SymMcpProj, ".mcp.json"));
    for (const dr of [true, false]) {
      assert.throws(
        () => runSetup({ targetDir: r30SymMcpProj, home: fakeHome, agent: "claude", scope: "project", withHook: true, dryRun: dr }),
        /symlink/i
      );
    }
    assert.equal(readFileSync(join(r30SymMcpProj, "package.json"), "utf8"), '{"name":"r30-app"}\n');
    assert.equal(existsSync(join(r30SymMcpProj, ".claude/settings.json")), false);

    const r30SymGuardProj = join(scratch, "r30-sym-guard-proj");
    mkdirSync(join(r30SymGuardProj, "src"), { recursive: true });
    writeFileSync(join(r30SymGuardProj, "package.json"), '{"name":"r30-guard-app"}\n');
    symlinkSync(join(r30SymGuardProj, "src"), join(r30SymGuardProj, ".dsaf-guardrails"));
    for (const dr of [true, false]) {
      assert.throws(
        () => runSetup({ targetDir: r30SymGuardProj, home: fakeHome, agent: "claude", scope: "project", noSkill: true, noMcp: true, withCi: true, dryRun: dr }),
        /symlinked destination directory/i
      );
    }
    assert.equal(existsSync(join(r30SymGuardProj, "src/check-design-discipline.mjs")), false);
  });

  section("r14-agent-35", () => {
    // R14-agent-35: CLAUDE_CONFIG_DIR and CODEX_HOME say where the user files of these clients are: every command follows them.
    const home = join(scratch, "r14-moved-home");
    const [claude, codex] = [join(scratch, "r14 claude"), join(scratch, "r14-codex-home")];
    const project = join(home, "app");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "package.json"), "{}");
    const env = { ...process.env, HOME: home, USERPROFILE: home, DSAF_OFFLINE: "1", CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex };
    const dsaf = (...args) => {
      const run = spawnSync(process.execPath, [join(dirname(fileURLToPath(SETUP_MODULE_URL)), "../../bin/dsaf.mjs"), ...args], { cwd: project, encoding: "utf8", env });
      assert.ok([0, 1].includes(run.status), `${args}: ${run.stderr}`);
      return run.stdout;
    };
    dsaf("install-skill", "--scope", "user", "--agent", "claude");
    assert.ok(existsSync(join(claude, "skills/dsaf/SKILL.md")), "install-skill");
    dsaf("mcp", "install", "--scope", "user", "--agent", "claude");
    assert.ok(JSON.parse(readFileSync(join(claude, ".claude.json"), "utf8")).mcpServers.dsaf, "mcp install");
    dsaf("setup", project, "--scope", "user", "--agent", "claude,codex");
    assert.ok(existsSync(join(codex, "skills/dsaf/SKILL.md")), "setup, skill");
    assert.match(readFileSync(join(codex, "config.toml"), "utf8"), /\[mcp_servers\.dsaf\]/, "setup, mcp");
    for (const agent of ["claude", "codex"]) dsaf("hook", "install", "--agent", agent, "--dir", home);
    assert.ok(existsSync(join(claude, "settings.json")) && existsSync(join(codex, "hooks.json")), "hook install");
    const { checks } = JSON.parse(dsaf("doctor", project, "--json", "--offline"));
    const hook = checks.find((c) => c.id === "edit_time_hook");
    assert.deepEqual([hook.status, hook.detail.includes("$CLAUDE_CONFIG_DIR/settings.json")], ["OK", true], `doctor: ${hook.detail}`);
    const seen = dsaf("update", project, "--check", "--offline", "--scope", "user", "--json");
    for (const path of [join(claude, "skills/dsaf"), join(codex, "skills/dsaf"), join(claude, ".claude.json"), join(codex, "config.toml")]) assert.ok(seen.includes(JSON.stringify(path)), `update: ${path}: ${seen.slice(0, 500)}`);
    // An entry of an older release is looked for there too.
    writeFileSync(join(codex, "mcp.json"), '{"mcpServers":{"dsaf":{"command":"npx"}}}');
    assert.ok(dsaf("doctor", project, "--json", "--offline").includes(JSON.stringify(join(codex, "mcp.json")).slice(1, -1)), "doctor, entry of an older release");
    // Nothing is written to the usual places, and a project is not affected.
    assert.deepEqual([".claude", ".claude.json", ".codex"].filter((name) => existsSync(join(home, name))), []);
    dsaf("hook", "install", "--agent", "claude", "--dir", project);
    assert.ok(existsSync(join(project, ".claude/settings.json")));
  });

  section("r14-agent-40", () => {
    // R14-agent-40: every command finds the hook file of the user in the same place, for each client, with CLAUDE_CONFIG_DIR and
    // CODEX_HOME set or not, through a linked home, and whatever way the home directory is written.
    const dir = join(scratch, "r14-chain");
    mkdirSync(dir);
    const script = `
      const [dir, scripts] = process.argv.slice(1);
      const { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } = await import("node:fs");
      const { dirname, join } = await import("node:path");
      const load = (name) => import(new URL(name, scripts));
      const [{ runSetup }, { installAgentHook }, { runDoctor }, { runUpdate }, { HOOK_FILES }] = await Promise.all(["setup.mjs", "dsaf-hook.mjs", "doctor.mjs", "update.mjs", "lib/config-files.mjs"].map(load));
      const wrong = [];
      let n = 0;
      for (const agent of Object.keys(HOOK_FILES)) for (const isMoved of [false, true]) for (const isLinked of [false, true]) for (const spelled of ["~", ".", "absolute"]) {
        const base = join(realpathSync(dir), String(n++));
        const name = [agent, isMoved ? "moved" : "usual", isLinked ? "linked home" : "home", spelled].join(", ");
        const check = (what, ok, info) => { if (!ok) wrong.push(name + ": " + what + ": " + JSON.stringify(info)); };
        mkdirSync(join(base, "real/app"), { recursive: true });
        writeFileSync(join(base, "real/app/package.json"), "{}");
        const home = join(base, isLinked ? "link" : "real");
        if (isLinked) symlinkSync(join(base, "real"), home, process.platform === "win32" ? "junction" : "dir");
        process.env.HOME = process.env.USERPROFILE = home;
        delete process.env.CLAUDE_CONFIG_DIR;
        delete process.env.CODEX_HOME;
        if (isMoved) Object.assign(process.env, { CLAUDE_CONFIG_DIR: join(base, "my claude"), CODEX_HOME: join(base, "codex") });
        process.chdir(home);
        const target = { "~": home, ".": ".", absolute: join(base, "real") }[spelled];
        const usual = join(base, "real", HOOK_FILES[agent]);
        const file = !isMoved ? usual : agent === "claude" ? join(base, "my claude/settings.json") : agent === "codex" ? join(base, "codex/hooks.json") : usual;
        const setup = () => runSetup({ targetDir: target, agent, scope: "user", home, withHook: true, noSkill: true, noMcp: true }).ci;
        const first = setup();
        check("setup", first.created.length === 1 && existsSync(file) && (file === usual || !existsSync(usual)), first);
        const bytes = readFileSync(file, "utf8");
        const second = setup();
        check("second setup", second.skipped.length === 1 && second.created.length + second.updated.length === 0, second);
        installAgentHook({ agent, dir: target });
        check("hook install", readFileSync(file, "utf8") === bytes, file);
        for (const at of [target, join(base, "real/app")]) {
          const hook = runDoctor(at, { home, offline: true }).checks.find((c) => c.id === "edit_time_hook");
          check("doctor", hook.status === "OK" && hook.detail.split(HOOK_FILES[agent].split("/")[1]).length === 2, [at, hook]);
        }
        const old = bytes.replace(/dsaf@[0-9.]+/, "dsaf@2020.1.1");
        writeFileSync(file, old);
        const opts = { home, offline: true, scope: "project", cachePath: join(base, "cache.json") };
        const seen = await runUpdate(target, { ...opts, check: true });
        check("update --check", seen.hooks.length === 1 && seen.hooks[0].status === "outdated", seen.hooks);
        await runUpdate(target, opts);
        check("update", old !== bytes && readFileSync(file, "utf8") === bytes, file);
        // One that cannot be read stops setup before it writes anything.
        writeFileSync(file, "{ not json");
        const listed = () => readdirSync(base, { recursive: true }).filter((f) => !/^(?:link)/.test(f)).sort().join();
        const before = listed();
        let error = null;
        try { runSetup({ targetDir: target, agent, scope: "user", home, withHook: true }); } catch (err) { error = err; }
        check("setup with a broken file", /Invalid JSON/.test(error?.message) && listed() === before, error?.message);
        // A gone path in the hook of the user is said.
        writeFileSync(file, bytes.replace(/npx -y @cyberskill[^" ]+ hook/, "node " + join(base, "gone").replaceAll("\\\\", "/") + "/dsaf-hook.mjs"));
        const hook = runDoctor(join(base, "real/app"), { home, offline: true }).checks.find((c) => c.id === "edit_time_hook");
        check("doctor, a path that is gone", hook.status === "WARN" && hook.detail.replaceAll("\\\\", "/").includes("/gone/dsaf-hook.mjs") && hook.fix.endsWith("hook install --agent " + agent + " --dir ~"), hook);
      }
      console.log(JSON.stringify({ n, wrong }));
    `;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", script, dir, new URL(".", SETUP_MODULE_URL).href], { encoding: "utf8", env: { ...process.env, DSAF_OFFLINE: "1" } });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout.trim().split("\n").at(-1)), { n: 36, wrong: [] }, "R14-agent-40");
  });

  section("r43", () => {
    // Round 43 (R42-A1-L3): setup --dry-run text output must say 'would be created'
    const r43DryProj = join(scratch, "r43-dry-proj");
    mkdirSync(r43DryProj, { recursive: true });
    writeFileSync(join(r43DryProj, "package.json"), JSON.stringify({ name: "r43-dry" }));
    const r43DryCli = spawnSync(
      process.execPath,
      [fileURLToPath(SETUP_MODULE_URL), r43DryProj, "--scope", "project", "--with-hook", "--with-ci", "--dry-run"],
      { encoding: "utf8", env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome } }
    );
    assert.equal(r43DryCli.status, 0, r43DryCli.stderr);
    assert.match(r43DryCli.stdout, /would be created/);
    assert.doesNotMatch(r43DryCli.stdout, /\bfiles created\b/);
  });

  section("r57+hook-version-pin+r160+r14-agent-5+r14-agent-8+r14-agent-7", () => {
    // Round 57 & R159 (A1-L1/R159 existing hook without DSAF -> updated, existing hook with DSAF -> skipped, A1-M2, A1-M4):
    const r57HookRepo = join(scratch, "r57-existing-hook");
    mkdirSync(join(r57HookRepo, ".claude"), { recursive: true });
    writeFileSync(join(r57HookRepo, "package.json"), JSON.stringify({ name: "r57-hook" }));
    const r57OrigHook = JSON.stringify({ hooks: {} }, null, 2);
    writeFileSync(join(r57HookRepo, ".claude/settings.json"), r57OrigHook);
    const r57HookDry = runSetup({ targetDir: r57HookRepo, home: fakeHome, agent: "claude", scope: "project", noSkill: true, noMcp: true, withHook: true, dryRun: true });
    assert.deepEqual(r57HookDry.ci.created, []);
    assert.deepEqual(r57HookDry.ci.updated, [".claude/settings.json"]);
    assert.deepEqual(r57HookDry.ci.skipped, []);
    assert.equal(readFileSync(join(r57HookRepo, ".claude/settings.json"), "utf8"), r57OrigHook, "R159: dry-run must not mutate existing hook config");
    const r57HookDryCli = spawnSync(
      process.execPath,
      [fileURLToPath(SETUP_MODULE_URL), r57HookRepo, "--scope", "project", "--no-skill", "--no-mcp", "--with-hook", "--dry-run"],
      { encoding: "utf8", env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome } }
    );
    assert.equal(r57HookDryCli.status, 0, r57HookDryCli.stderr);
    assert.match(r57HookDryCli.stdout, /0 files would be created, 1 would be updated/);

    const r57HookApply = runSetup({ targetDir: r57HookRepo, home: fakeHome, agent: "claude", scope: "project", noSkill: true, noMcp: true, withHook: true, dryRun: false });
    assert.deepEqual(r57HookApply.ci.created, []);
    assert.deepEqual(r57HookApply.ci.updated, [".claude/settings.json"]);
    assert.deepEqual(r57HookApply.ci.skipped, []);
    // F5: generated hook pins the exact installed version
    assert.ok(readFileSync(join(r57HookRepo, ".claude/settings.json"), "utf8").includes(`npx -y @cyberskill/dsaf@${SETUP_VERSION} hook stdin`));

    const r57HookReDry = runSetup({ targetDir: r57HookRepo, home: fakeHome, agent: "claude", scope: "project", noSkill: true, noMcp: true, withHook: true, dryRun: true });
    assert.deepEqual(r57HookReDry.ci.created, []);
    assert.deepEqual(r57HookReDry.ci.updated, []);
    assert.deepEqual(r57HookReDry.ci.skipped, [".claude/settings.json"]);
    const r57HookReApply = runSetup({ targetDir: r57HookRepo, home: fakeHome, agent: "claude", scope: "project", noSkill: true, noMcp: true, withHook: true, dryRun: false });
    assert.deepEqual(r57HookReApply.ci.created, []);
    assert.deepEqual(r57HookReApply.ci.updated, []);
    assert.deepEqual(r57HookReApply.ci.skipped, [".claude/settings.json"]);
    const r57HookCli = spawnSync(
      process.execPath,
      [fileURLToPath(SETUP_MODULE_URL), r57HookRepo, "--scope", "project", "--no-skill", "--no-mcp", "--with-hook", "--dry-run"],
      { encoding: "utf8", env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome } }
    );
    assert.equal(r57HookCli.status, 0, r57HookCli.stderr);
    assert.match(r57HookCli.stdout, /0 files would be created, 1 skipped/);

    // Round 160: hasDsafHookConfigured validates matcher & statusMessage, and alreadyConfigured skips installAgentHook
    const hookCfgPath = join(r57HookRepo, ".claude/settings.json");
    const fixedTime = 1_700_000_000;
    utimesSync(hookCfgPath, fixedTime, fixedTime);
    const beforeSkipBytes = readFileSync(hookCfgPath, "utf8");
    const skipRes = runSetup({ targetDir: r57HookRepo, home: fakeHome, agent: "claude", scope: "project", noSkill: true, noMcp: true, withHook: true, dryRun: false });
    assert.deepEqual(skipRes.ci.skipped, [".claude/settings.json"]);
    assert.equal(Math.trunc(statSync(hookCfgPath).mtimeMs / 1000), fixedTime, "R160: alreadyConfigured hook must not be rewritten on disk");
    assert.equal(readFileSync(hookCfgPath, "utf8"), beforeSkipBytes);

    const legacyHookRepo = join(scratch, "r160-legacy-hook");
    mkdirSync(join(legacyHookRepo, ".claude"), { recursive: true });
    writeFileSync(join(legacyHookRepo, "package.json"), JSON.stringify({ name: "r160-legacy-hook" }));
    writeFileSync(
      join(legacyHookRepo, ".claude/settings.json"),
      JSON.stringify({
        hooks: {
          PostToolUse: [
            { matcher: "Write", hooks: [{ type: "command", command: "npx -y @cyberskill/dsaf hook stdin", timeout: 5 }] },
          ],
        },
      })
    );
    // R14-agent-5: one DSAF entry is the user's. An unpinned command has no version to move, so the file is left alone.
    const legacyText = readFileSync(join(legacyHookRepo, ".claude/settings.json"), "utf8");
    const legacyApply = runSetup({ targetDir: legacyHookRepo, home: fakeHome, agent: "claude", scope: "project", noSkill: true, noMcp: true, withHook: true });
    assert.deepEqual([legacyApply.ci.updated, legacyApply.ci.skipped], [[], [".claude/settings.json"]]);
    assert.equal(readFileSync(join(legacyHookRepo, ".claude/settings.json"), "utf8"), legacyText, "R14-agent-5: an edited matcher and a missing statusMessage are not reset");
    // R14-agent-5: re-running setup moves the version pin and nothing else.
    for (const [ag, rel, make, cmdOf] of [
      ["claude", ".claude/settings.json", (command) => ({ model: "x", hooks: { PostToolUse: [{ matcher: "Edit|Write|MultiEdit", hooks: [{ type: "command", command, timeout: 30, statusMessage: "mine" }, { type: "command", command: "echo other" }] }] } }), (c) => c.hooks.PostToolUse[0].hooks[0].command],
      ["codex", ".codex/hooks.json", (command) => ({ hooks: { PreToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command, timeout: 30 }] }] } }), (c) => c.hooks.PreToolUse[0].hooks[0].command],
      ["cursor", ".cursor/hooks.json", (command) => ({ version: 1, hooks: { postToolUse: [{ type: "command", command, matcher: "Write|Edit", timeout: 30 }] } }), (c) => c.hooks.postToolUse[0].command],
    ]) {
      const editedRepo = join(scratch, `r14-edited-hook-${ag}`);
      mkdirSync(dirname(join(editedRepo, rel)), { recursive: true });
      const tail = "hook stdin --tier all --ds-css src/ds.css";
      const read = () => JSON.parse(readFileSync(join(editedRepo, rel), "utf8"));
      writeFileSync(join(editedRepo, rel), JSON.stringify(make(`npx -y @cyberskill/dsaf@0.9.1 ${tail}`)));
      const again = (extra) => runSetup({ targetDir: editedRepo, home: fakeHome, agent: ag, scope: "project", noSkill: true, noMcp: true, withHook: true, ...extra }).ci;
      assert.deepEqual(again({ dryRun: true }).updated, [rel]);
      assert.equal(cmdOf(read()).includes("@0.9.1"), true, "R14-agent-5: --dry-run writes nothing");
      assert.deepEqual(again().updated, [rel]);
      assert.deepEqual(read(), make(`npx -y @cyberskill/dsaf@${SETUP_VERSION} ${tail}`), `R14-agent-5 ${ag}: tier, timeout, matcher and other hooks stay`);
      assert.deepEqual(again().skipped, [rel], `R14-agent-5 ${ag}: a current pin is left alone`);
      writeFileSync(join(editedRepo, rel), JSON.stringify(make(`npx -y \`@cyberskill/dsaf\` ${tail}`)));
      assert.deepEqual(again().updated, [rel]);
      assert.deepEqual(read(), make(`npx -y @cyberskill/dsaf@${SETUP_VERSION} ${tail}`), `R14-agent-10 ${ag}: a backtick-quoted package name, which no shell can run, is repaired`);
      // R14-agent-12: a hook whose script is gone is not "already configured": it is reported and gets a command that runs.
      const gone = join(editedRepo, "gone/2026.1.1/dsaf-hook.mjs");
      writeFileSync(join(editedRepo, rel), JSON.stringify(make(`node ${JSON.stringify(gone)} ${tail.slice(5)}`)));
      assert.deepEqual(again({ dryRun: true }).updated, [rel]);
      assert.deepEqual(again().updated, [rel]);
      assert.deepEqual(read(), make(`npx -y @cyberskill/dsaf@${SETUP_VERSION} ${tail}`), `R14-agent-12 ${ag}: the dead path goes, the rest stays`);
      assert.deepEqual(again({ trackLatest: true }).updated, [rel]);
      assert.deepEqual(read(), make(`npx -y @cyberskill/dsaf ${tail}`), `R14-agent-5 ${ag}: --track-latest only drops the pin`);
      // R14-agent-18: --track-latest also changes a hook that starts a local file; one that is not understood is named.
      const live = JSON.stringify(join(dirname(fileURLToPath(SETUP_MODULE_URL)), "dsaf-hook.mjs"));
      writeFileSync(join(editedRepo, rel), JSON.stringify(make(`node --no-warnings ${live} ${tail.slice(5)}`)));
      assert.deepEqual(again().skipped, [rel], `R14-agent-18 ${ag}: a local hook that runs is left alone`);
      assert.deepEqual(again({ trackLatest: true }).updated, [rel]);
      assert.deepEqual(read(), make(`npx -y @cyberskill/dsaf ${tail}`), `R14-agent-18 ${ag}: --track-latest changes a local hook`);
      writeFileSync(join(editedRepo, rel), JSON.stringify(make(`npx tsx ${gone} ${tail.slice(5)}`)));
      assert.equal(again().notes.filter((n) => n.includes("does not change")).length, 1, `R14-agent-18 ${ag}: named in a note`);
      assert.deepEqual(again().skipped, [rel], `R14-agent-18 ${ag}: a working entry was added once`);
      // R14-agent-23: a number that JavaScript would change stops the run before the first write, also with --dry-run.
      const bigText = `{"id": 12345678901234567890, ${JSON.stringify(make(`npx -y @cyberskill/dsaf@0.9.1 ${tail}`)).slice(1)}`;
      writeFileSync(join(editedRepo, rel), bigText);
      for (const dryRun of [true, false]) {
        assert.throws(() => again({ dryRun, noSkill: false, withCi: true }), /12345678901234567890/, `R14-agent-23 ${ag}`);
        assert.deepEqual([readFileSync(join(editedRepo, rel), "utf8"), existsSync(join(editedRepo, ".dsaf-guardrails")), existsSync(join(editedRepo, ".claude/skills")), existsSync(join(editedRepo, ".agents"))], [bigText, false, false, false], "nothing is written");
      }
      writeFileSync(join(editedRepo, rel), bigText.replace("@0.9.1", `@${SETUP_VERSION}`));
      assert.deepEqual(again().skipped, [rel], "a file that needs no change does not stop the run");
    }

    // R14-agent-8: the text output names every file that --dry-run reports, not only how many there are.
    {
      const pathRepo = join(scratch, "r14-dry-paths");
      mkdirSync(pathRepo);
      const args = [fileURLToPath(SETUP_MODULE_URL), pathRepo, "--scope", "project", "--with-hook", "--with-ci", "--with-auto-update", "--dry-run"];
      const run = (...extra) => spawnSync(process.execPath, [...args, ...extra], { cwd: scratch, encoding: "utf8", env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome } }).stdout;
      const text = run();
      const { ci, skills, mcp } = JSON.parse(run("--json"));
      assert.ok(ci.created.includes(".github/workflows/dsaf-auto-update.yml"));
      for (const p of ci.created) assert.ok(text.includes(`    create ${p}\n`), `R14-agent-8: ${p} is listed`);
      for (const { path } of [...skills, ...mcp]) assert.ok(text.includes(path), `R14-agent-8: ${path} is listed`);
    }

    // R14-agent-7: generated workflows leave no token in .git/config, hand it to the push step only, run no install
    // scripts and use the action commits this repository uses itself.
    {
      const guardOut = join(scratch, "r14-guard-out");
      generateGuardrails({ targetDir: legacyHookRepo, outDir: guardOut, stack: "css", mode: "P" });
      const auto = buildAutoUpdateWorkflowYml();
      const generated = { gate: buildCiWorkflowYml(), auto, guard: readFileSync(join(guardOut, "dsaf-regression-gate.yml"), "utf8") };
      for (const [name, yml] of Object.entries(generated)) {
        const uses = [...yml.matchAll(/uses:\s*(\S+)@(\S+)/g)].filter((m) => m[1] !== "cyberskill-official/dsaf");
        assert.ok(uses.length > 0 && uses.every((m) => /^[0-9a-f]{40}$/.test(m[2])), `R14-agent-7 ${name}: actions are pinned by commit`);
        assert.equal(yml.split("actions/checkout@").length, yml.split("persist-credentials: false").length, `R14-agent-7 ${name}: every checkout drops its credentials`);
      }
      const [, updateStep, pushStep] = auto.split("      - name: ");
      assert.match(updateStep, /npm_config_ignore_scripts: "true"\n        run: npx -y @cyberskill\/dsaf@latest update \. /);
      assert.equal(/GH_TOKEN|secrets\./.test(updateStep), false, "R14-agent-7: the step that runs the package sees no token");
      assert.match(pushStep, /GH_TOKEN[\s\S]*gh auth setup-git[\s\S]*git push -u origin/);
      const repoRoot = resolve(dirname(fileURLToPath(SETUP_MODULE_URL)), "../..");
      const ownFiles = [".github/workflows/ci.yml", ".github/workflows/publish.yml", "action.yml"].map((f) => join(repoRoot, f)).filter((f) => existsSync(f));
      const own = ownFiles.map((f) => readFileSync(f, "utf8")).join("\n");
      if (ownFiles.length === 3) {
        for (const spec of Object.values(WORKFLOW_ACTIONS)) {
          assert.ok(own.includes(spec.split(" ")[0]), `R14-agent-7: ${spec} is not what this repository uses: update WORKFLOW_ACTIONS in generate-guardrails.mjs`);
        }
        for (const f of ["README.md", "docs/index.md", "docs/ci-recipes.md"]) {
          const uses = [...readFileSync(join(repoRoot, f), "utf8").matchAll(/^[ \t#-]*uses: *(.+?)\r?$/gm)].map((m) => m[1]).filter((u) => !/^(?:cyberskill-official\/|\.\/)/.test(u));
          assert.ok(uses.length > 0, `R14-agent-11: ${f} has examples to check`);
          for (const u of uses) assert.ok(Object.values(WORKFLOW_ACTIONS).includes(u), `R14-agent-11: ${f} shows '${u}'; use the entry of WORKFLOW_ACTIONS in generate-guardrails.mjs`);
        }
      }
    }

    assert.match(buildAutoUpdateWorkflowYml(), /! git check-ignore -q -- "\$p"/, "R57 A1-M2: auto-update workflow must skip gitignored paths before git add");
    assert.throws(() => runSetup({ targetDir: r57HookRepo, home: "", agent: "claude", scope: "user" }), /HOME is empty/, "R57 A1-M4: user scope must reject empty home");
    const r57ProjNoHome = runSetup({ targetDir: r57HookRepo, home: "", agent: "claude", scope: "project", noSkill: true, noMcp: true, dryRun: true });
    assert.equal(r57ProjNoHome.scope, "project");
  });

  section("malformed-repo-hooks", () => {
    // Security: a malformed repo hook config never reaches the terminal with raw control characters.
    {
      const ctlRepo = join(scratch, "ctl-hook-repo");
      mkdirSync(join(ctlRepo, ".git"), { recursive: true });
      mkdirSync(join(ctlRepo, ".claude"), { recursive: true });
      writeFileSync(join(ctlRepo, ".claude", "settings.json"), `x\n::error::T${String.fromCharCode(27)}]0;t`, "utf8");
      const ctlRun = spawnSync(
        process.execPath,
        [fileURLToPath(SETUP_MODULE_URL), ctlRepo, "--with-hook", "--agent", "claude", "--scope", "project", "--no-skill", "--no-mcp", "--dry-run"],
        { env: { ...process.env, HOME: join(scratch, "ctl-home"), USERPROFILE: join(scratch, "ctl-home") }, encoding: "utf8" }
      );
      assert.equal(ctlRun.status, 2);
      assert.match(ctlRun.stderr, /Invalid JSON in existing /);
      assert.doesNotMatch(ctlRun.stderr.trimEnd(), /[\u0000-\u001f\u007f-\u009f]/, "setup fatal printer must print one line without control characters");
      assert.throws(
        () => runSetup({ targetDir: ctlRepo, home: join(scratch, "ctl-home"), agent: "claude", scope: "project", noSkill: true, noMcp: true, withHook: true, dryRun: true }),
        (err) => /Invalid JSON in existing /.test(err.message) && !/[\u0000-\u001f\u007f-\u009f]/.test(err.message)
      );

      const bigHookRepo = join(scratch, "big-hook-repo");
      mkdirSync(join(bigHookRepo, ".git"), { recursive: true });
      mkdirSync(join(bigHookRepo, ".claude"), { recursive: true });
      writeFileSync(join(bigHookRepo, ".claude", "settings.json"), `{"pad":"${"a".repeat(2_100_000)}"}`, "utf8");
      const bigHookRun = spawnSync(
        process.execPath,
        [fileURLToPath(SETUP_MODULE_URL), bigHookRepo, "--with-hook", "--agent", "claude", "--scope", "project", "--no-skill", "--no-mcp", "--dry-run"],
        { env: { ...process.env, HOME: join(scratch, "ctl-home"), USERPROFILE: join(scratch, "ctl-home") }, encoding: "utf8" }
      );
      assert.equal(bigHookRun.status, 2, "R21-SEC-L1: >2 MB hook config must fail closed with exit 2");
      assert.match(bigHookRun.stderr, /2 MB/);
    }
  });

  section("codex-config", () => {
    // Codex reads MCP servers from config.toml ([mcp_servers.<name>]), never from mcp.json; Antigravity from
    // ~/.gemini/config/mcp_config.json and <workspace>/.agents/mcp_config.json.
    {
      const cxHome = join(scratch, "codex-home");
      const cxRepo = join(scratch, "codex-repo");
      mkdirSync(join(cxHome, ".codex"), { recursive: true });
      mkdirSync(join(cxRepo, ".codex"), { recursive: true });
      const userToml = '# my codex config\nmodel = "gpt-5"\n\n[mcp_servers.github]\ncommand = "gh-mcp" # keep me\nargs = ["--stdio"]\n';
      writeFileSync(join(cxHome, ".codex/config.toml"), userToml);
      const legacyJson = JSON.stringify({ mcpServers: { dsaf: { command: "npx", args: ["-y", "@cyberskill/dsaf@2026.1.1", "mcp"] } } });
      writeFileSync(join(cxHome, ".codex/mcp.json"), legacyJson);
      const cxUser = runSetup({ targetDir: cxRepo, home: cxHome, agent: "codex", scope: "user", noSkill: true, dsafBin: join(scratch, "no-such/bin/dsaf.mjs") });
      assert.equal(cxUser.mcp.length, 1);
      assert.equal(cxUser.mcp[0].path, join(cxHome, ".codex/config.toml"));
      assert.equal(cxUser.mcp[0].format, "toml");
      const userAfter = readFileSync(join(cxHome, ".codex/config.toml"), "utf8");
      assert.ok(userAfter.startsWith(userToml), "codex user config.toml: every existing byte must be kept");
      assert.match(userAfter.slice(userToml.length), /^\n\[mcp_servers\.dsaf\]\ncommand = "npx"\nargs = \["--prefix", ".+", "-y", "@cyberskill\/dsaf@[^"]+", "mcp"\]\n$/);
      assert.equal(readFileSync(join(cxHome, ".codex/mcp.json"), "utf8"), legacyJson, "the stale mcp.json must never be edited or deleted");
      assert.equal(cxUser.mcp[0].stale.length, 1);
      assert.equal(cxUser.mcp[0].stale[0].path, join(cxHome, ".codex/mcp.json"));
      assert.match(cxUser.mcp[0].stale[0].fix, /config\.toml/);
      const cxAgain = runSetup({ targetDir: cxRepo, home: cxHome, agent: "codex", scope: "user", noSkill: true, dsafBin: join(scratch, "no-such/bin/dsaf.mjs") });
      assert.equal(cxAgain.mcp[0].unchanged, true, "second setup run must leave config.toml as it is");
      assert.equal(readFileSync(join(cxHome, ".codex/config.toml"), "utf8"), userAfter);

      const cxProj = runSetup({ targetDir: cxRepo, home: cxHome, agent: "codex,antigravity", scope: "project", noSkill: true });
      assert.deepEqual(cxProj.mcp.map((m) => m.path), [join(cxRepo, ".codex/config.toml"), join(cxRepo, ".agents/mcp_config.json")]);
      assert.equal(
        readFileSync(join(cxRepo, ".codex/config.toml"), "utf8"),
        `[mcp_servers.dsaf]\ncommand = "npx"\nargs = ["-y", "@cyberskill/dsaf@${SETUP_VERSION}", "mcp"]\n`
      );
      assert.equal(existsSync(join(cxRepo, ".codex/mcp.json")), false);
      assert.equal(existsSync(join(cxRepo, ".agent/mcp.json")), false);
      const agHome = join(scratch, "ag-home");
      mkdirSync(agHome, { recursive: true });
      const agUser = runSetup({ targetDir: cxRepo, home: agHome, agent: "antigravity", scope: "user", noSkill: true });
      assert.equal(agUser.mcp[0].path, join(agHome, ".gemini/config/mcp_config.json"));
      assert.ok(JSON.parse(readFileSync(join(agHome, ".gemini/config/mcp_config.json"), "utf8")).mcpServers.dsaf);

      // A dsaf server written as dotted keys is refused, the file is left alone, and the error says what to write.
      const dottedRepo = join(scratch, "codex-dotted");
      mkdirSync(join(dottedRepo, ".codex"), { recursive: true });
      const dotted = 'mcp_servers.dsaf.command = "npx"\n';
      writeFileSync(join(dottedRepo, ".codex/config.toml"), dotted);
      assert.throws(() => runSetup({ targetDir: dottedRepo, home: cxHome, agent: "codex", scope: "project", noSkill: true }), /Refusing to edit[\s\S]*dotted keys[\s\S]*\[mcp_servers\.dsaf\]/);
      assert.equal(readFileSync(join(dottedRepo, ".codex/config.toml"), "utf8"), dotted);

      // Text output names the stale file.
      const cliRun = spawnSync(
        process.execPath,
        [fileURLToPath(SETUP_MODULE_URL), cxRepo, "--agent", "codex", "--scope", "user", "--no-skill", "--dry-run"],
        { env: { ...process.env, HOME: cxHome, USERPROFILE: cxHome }, encoding: "utf8" }
      );
      assert.equal(cliRun.status, 0, cliRun.stderr);
      assert.ok(cliRun.stdout.includes(`stale entry in ${join(cxHome, ".codex/mcp.json")}`), cliRun.stdout);
    }
  });

  section("r-20", () => {
    // R-20: Cursor pre-edit / both hook preservation & outdated preToolUse detection
    {
      const curPreRepo = join(scratch, "r20-cursor-pre");
      mkdirSync(join(curPreRepo, ".cursor"), { recursive: true });
      writeFileSync(join(curPreRepo, "package.json"), '{"name":"r20"}\n');
      installAgentHook({ agent: "cursor", dir: curPreRepo, gate: "both" });
      assert.equal(hasDsafHookConfigured(join(curPreRepo, ".cursor/hooks.json"), "cursor"), true);
      const curDry = runSetup({ targetDir: curPreRepo, home: fakeHome, agent: "cursor", scope: "project", noSkill: true, noMcp: true, withHook: true, dryRun: true });
      assert.deepEqual(curDry.ci.skipped, [".cursor/hooks.json"]);

      // Outdated preToolUse only (pre-edit): setup must update preToolUse without deleting it
      writeFileSync(
        join(curPreRepo, ".cursor/hooks.json"),
        JSON.stringify({
          version: 1,
          hooks: {
            preToolUse: [{ type: "command", command: "npx -y @cyberskill/dsaf@0.9.1 hook stdin --format cursor --gate pre-edit", matcher: "Write", timeout: 5 }],
          },
        })
      );
      assert.equal(hasDsafHookConfigured(join(curPreRepo, ".cursor/hooks.json"), "cursor"), false);
      const curUp = runSetup({ targetDir: curPreRepo, home: fakeHome, agent: "cursor", scope: "project", noSkill: true, noMcp: true, withHook: true });
      assert.deepEqual(curUp.ci.updated, [".cursor/hooks.json"]);
      const afterPre = JSON.parse(readFileSync(join(curPreRepo, ".cursor/hooks.json"), "utf8"));
      assert.equal(afterPre.hooks.preToolUse.length, 1);
      assert.match(afterPre.hooks.preToolUse[0].command, new RegExp(`@cyberskill/dsaf@${SETUP_VERSION.replaceAll(".", "\\.")} hook stdin --format cursor --gate pre-edit`));
      assert.equal(afterPre.hooks.postToolUse, undefined, "R-20: pre-edit-only Cursor config must stay pre-edit-only");

      // Valid postToolUse + outdated preToolUse: must detect as not configured and update preToolUse preserving both
      writeFileSync(
        join(curPreRepo, ".cursor/hooks.json"),
        JSON.stringify({
          version: 1,
          hooks: {
            postToolUse: [{ type: "command", command: `npx -y @cyberskill/dsaf@${SETUP_VERSION} hook stdin --format cursor`, matcher: "Write", timeout: 5 }],
            preToolUse: [{ type: "command", command: "npx -y @cyberskill/dsaf@0.9.1 hook stdin --format cursor --gate pre-edit", matcher: "Write", timeout: 5 }],
          },
        })
      );
      assert.equal(hasDsafHookConfigured(join(curPreRepo, ".cursor/hooks.json"), "cursor"), false, "R-20: outdated preToolUse with current postToolUse must not report configured");
      runSetup({ targetDir: curPreRepo, home: fakeHome, agent: "cursor", scope: "project", noSkill: true, noMcp: true, withHook: true });
      const afterBoth = JSON.parse(readFileSync(join(curPreRepo, ".cursor/hooks.json"), "utf8"));
      assert.equal(afterBoth.hooks.postToolUse.length, 1);
      assert.equal(afterBoth.hooks.preToolUse.length, 1);
      assert.match(afterBoth.hooks.preToolUse[0].command, new RegExp(`@cyberskill/dsaf@${SETUP_VERSION.replaceAll(".", "\\.")}`));
    }
  });

  section("r-34", () => {
    // R-34: Quoted "@cyberskill/dsaf@<ver>" hook detection & duplicate stale slot rejection
    {
      const qRepo = join(scratch, "r34-quoted-dup");
      mkdirSync(join(qRepo, ".claude"), { recursive: true });
      writeFileSync(
        join(qRepo, ".claude/settings.json"),
        JSON.stringify({
          hooks: {
            PostToolUse: [
              {
                matcher: "Edit|Write",
                hooks: [{ type: "command", command: `npx -y "@cyberskill/dsaf@${SETUP_VERSION}" hook stdin`, timeout: 5, statusMessage: "DSAF edit-time Floor check" }],
              },
              {
                matcher: "Edit|Write",
                hooks: [{ type: "command", command: "npx -y @cyberskill/dsaf@0.9.1 hook stdin", timeout: 5, statusMessage: "DSAF edit-time Floor check" }],
              },
            ],
          },
        })
      );
      assert.equal(hasDsafHookConfigured(join(qRepo, ".claude/settings.json"), "claude"), false, "R-34: duplicate DSAF entries in same slot must not report configured");
      writeFileSync(
        join(qRepo, ".claude/settings.json"),
        JSON.stringify({
          hooks: {
            PostToolUse: [
              {
                matcher: "Edit|Write",
                hooks: [{ type: "command", command: 'npx -y "@cyberskill/dsaf@0.9.1" hook stdin', timeout: 5, statusMessage: "DSAF edit-time Floor check" }],
              },
            ],
          },
        })
      );
      const qHookState = hasDsafHookConfigured(join(qRepo, ".claude/settings.json"), "claude");
      assert.equal(qHookState, false);

      // R2-10: runSetup deduplicates quoted "@cyberskill/dsaf@..." & duplicate slot entries in Claude and Cursor
      const claudeQuoted = JSON.stringify({
        hooks: {
          PostToolUse: [
            {
              matcher: "Edit|Write",
              hooks: [{ type: "command", command: 'npx -y "@cyberskill/dsaf@0.9.1" hook stdin', timeout: 5, statusMessage: "DSAF edit-time Floor check" }],
            },
          ],
        },
      });
      writeFileSync(join(qRepo, ".claude/settings.json"), claudeQuoted);
      const qUp1 = runSetup({ targetDir: qRepo, home: fakeHome, agent: "claude", scope: "project", noSkill: true, noMcp: true, withHook: true });
      assert.deepEqual(qUp1.ci.updated, [".claude/settings.json"]);
      const qCfg1 = JSON.parse(readFileSync(join(qRepo, ".claude/settings.json"), "utf8"));
      assert.equal(qCfg1.hooks.PostToolUse.length, 1, "R2-10: quoted hook command must update in-place without duplicating entry");
      const qUp2 = runSetup({ targetDir: qRepo, home: fakeHome, agent: "claude", scope: "project", noSkill: true, noMcp: true, withHook: true });
      assert.deepEqual(qUp2.ci.skipped, [".claude/settings.json"], "R2-10: second runSetup must be idempotent");

      writeFileSync(
        join(qRepo, ".claude/settings.json"),
        JSON.stringify({
          hooks: {
            PostToolUse: [
              {
                matcher: "Edit|Write",
                hooks: [{ type: "command", command: `npx -y @cyberskill/dsaf@${SETUP_VERSION} hook stdin`, timeout: 5, statusMessage: "DSAF edit-time Floor check" }],
              },
              {
                matcher: "Edit|Write",
                hooks: [{ type: "command", command: "npx -y @cyberskill/dsaf@0.9.1 hook stdin", timeout: 5, statusMessage: "DSAF edit-time Floor check" }],
              },
            ],
          },
        })
      );
      const qDupUp = runSetup({ targetDir: qRepo, home: fakeHome, agent: "claude", scope: "project", noSkill: true, noMcp: true, withHook: true });
      assert.deepEqual(qDupUp.ci.updated, [".claude/settings.json"]);
      const qDupCfg = JSON.parse(readFileSync(join(qRepo, ".claude/settings.json"), "utf8"));
      assert.equal(qDupCfg.hooks.PostToolUse.length, 1, "R2-10: duplicate Claude hook entries must be deduplicated");
      const qDupSkip = runSetup({ targetDir: qRepo, home: fakeHome, agent: "claude", scope: "project", noSkill: true, noMcp: true, withHook: true });
      assert.deepEqual(qDupSkip.ci.skipped, [".claude/settings.json"]);

      mkdirSync(join(qRepo, ".cursor"), { recursive: true });
      writeFileSync(
        join(qRepo, ".cursor/hooks.json"),
        JSON.stringify({
          version: 1,
          hooks: {
            postToolUse: [
              { type: "command", command: 'npx -y "@cyberskill/dsaf@0.9.1" hook stdin --format cursor', matcher: "Write", timeout: 5 },
              { type: "command", command: "npx -y @cyberskill/dsaf@0.9.2 hook stdin --format cursor", matcher: "Write", timeout: 5 },
            ],
          },
        })
      );
      const curQUp = runSetup({ targetDir: qRepo, home: fakeHome, agent: "cursor", scope: "project", noSkill: true, noMcp: true, withHook: true });
      assert.deepEqual(curQUp.ci.updated, [".cursor/hooks.json"]);
      const curQCfg = JSON.parse(readFileSync(join(qRepo, ".cursor/hooks.json"), "utf8"));
      assert.equal(curQCfg.hooks.postToolUse.length, 1, "R2-10: quoted/duplicate Cursor hook entries must collapse to 1");
      const curQSkip = runSetup({ targetDir: qRepo, home: fakeHome, agent: "cursor", scope: "project", noSkill: true, noMcp: true, withHook: true });
      assert.deepEqual(curQSkip.ci.skipped, [".cursor/hooks.json"]);
    }
  });

  section("r2-11", () => {
    // R2-11: setup --scope user must validate npx-prefix dir in dry-run & pre-flight before writing skills
    {
      const r211NpxDir = join(scratch, "_npx", "pkg", "bin");
      mkdirSync(r211NpxDir, { recursive: true });
      const r211NpxBin = join(r211NpxDir, "dsaf.mjs");
      writeFileSync(r211NpxBin, "#!/usr/bin/env node\n");
      const r211BadHome = join(scratch, "r211-setup-bad-home");
      mkdirSync(join(r211BadHome, ".dsaf"), { recursive: true });
      writeFileSync(join(r211BadHome, ".dsaf", "npx"), "blocked-file");
      const r211Repo = join(scratch, "r211-setup-repo");
      mkdirSync(r211Repo, { recursive: true });
      writeFileSync(join(r211Repo, "package.json"), '{"name":"r211-setup"}\n');
      for (const dr of [true, false]) {
        assert.throws(
          () => runSetup({ targetDir: r211Repo, home: r211BadHome, agent: "claude", scope: "user", dryRun: dr, dsafBin: r211NpxBin }),
          /Refusing unsafe npx --prefix directory/i,
          `R2-11: setup must reject unsafe npx-prefix dir in dryRun=${dr}`
        );
      }
      assert.equal(existsSync(join(r211BadHome, ".claude/skills/dsaf/SKILL.md")), false, "R2-11: skill must not be written when npx-prefix pre-flight fails");
      const r211GoodHome = join(scratch, "r211-setup-good-home");
      mkdirSync(r211GoodHome, { recursive: true });
      const okDry = runSetup({ targetDir: r211Repo, home: r211GoodHome, agent: "claude", scope: "user", dryRun: true, dsafBin: r211NpxBin });
      assert.equal(okDry.mcp[0].launch, "npx-prefix");
    }
  });

  section("r-22", () => {
    // R-22: Hardlink pre-flight rejection in --dry-run and apply before mutating earlier targets
    {
      const hlRepo = join(scratch, "r22-hardlink");
      mkdirSync(join(hlRepo, ".cursor"), { recursive: true });
      writeFileSync(join(hlRepo, "package.json"), '{"name":"r22"}\n');
      const hlSrc = join(scratch, "r22-hl-src.json");
      writeFileSync(hlSrc, '{"version":1,"hooks":{}}\n');
      linkSync(hlSrc, join(hlRepo, ".cursor/hooks.json"));
      for (const dr of [true, false]) {
        assert.throws(
          () => runSetup({ targetDir: hlRepo, home: fakeHome, agent: "cursor", scope: "project", withHook: true, dryRun: dr }),
          /hardlink/i,
          `R-22: hardlinked hook config must fail pre-flight in dryRun=${dr}`
        );
      }
      assert.equal(existsSync(join(hlRepo, ".cursor/skills/dsaf/SKILL.md")), false, "R-22: skill must not be written when hook pre-flight fails");
    }
  });

  section("r14-agent-26", () => {
    // R14-agent-26: a config whose hooks or servers are not of the type the client reads stops every installer before the first
    // write, also with --dry-run: DSAF would have to drop what the user has there.
    const hook = { matcher: "Bash", hooks: [{ type: "command", command: "echo mine" }] };
    const slots = { claude: ["PostToolUse", "PreToolUse"], codex: ["PostToolUse", "PreToolUse"], cursor: ["postToolUse", "preToolUse", "PostToolUse", "PreToolUse"] };
    const files = { claude: ".claude/settings.json", codex: ".codex/hooks.json", cursor: ".cursor/hooks.json" };
    const cases = Object.entries(slots).flatMap(([agent, keys]) => [
      ...[[hook], "mine", null].map((hooks) => [agent, files[agent], { hooks }, /'hooks' must be an object/]),
      ...keys.flatMap((key) => [hook, "mine", null].map((slot) => [agent, files[agent], { version: 1, hooks: { [key]: slot } }, new RegExp(`'hooks\\.${key}' must be an array`)])),
    ]);
    cases.push(["cursor", files.cursor, { version: "2", hooks: {} }, /'version' must be a number/]);
    for (const [agent, rel] of [["claude", ".mcp.json"], ["cursor", ".cursor/mcp.json"], ["antigravity", ".agents/mcp_config.json"]]) {
      for (const servers of [[hook], "mine", null]) cases.push([agent, rel, { mcpServers: servers }, /'mcpServers' must be a JSON object/]);
      for (const own of [[hook], "mine", null]) cases.push([agent, rel, { mcpServers: { dsaf: own } }, /'mcpServers\.dsaf' must be a JSON object/]);
    }
    for (const [i, [agent, rel, config, message]] of cases.entries()) {
      const targetDir = join(scratch, `r14-types-${i}`);
      const text = JSON.stringify(config);
      mkdirSync(dirname(join(targetDir, rel)), { recursive: true });
      writeFileSync(join(targetDir, rel), text);
      const label = `R14-agent-26: ${agent} ${rel} ${text}`;
      const runs = [true, false].map((dryRun) => () => runSetup({ targetDir, home: fakeHome, agent, scope: "project", withHook: true, withCi: true, dryRun }));
      if (rel === files[agent]) runs.push(...[undefined, "pre-edit"].map((gate) => () => installAgentHook({ agent, dir: targetDir, gate })));
      for (const run of runs) assert.throws(run, message, label);
      const left = readdirSync(targetDir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
      assert.deepEqual([left.length, readFileSync(join(targetDir, rel), "utf8")], [1, text], `${label}: nothing is written`);
    }
    // R14-agent-27: with --dry-run the note about project-scoped hooks does not say that they were written.
    const note = (dryRun) => runSetup({ targetDir: join(scratch, "r14-note"), home: fakeHome, agent: "claude", scope: "user", noSkill: true, noMcp: true, withHook: true, dryRun }).ci.notes.join();
    mkdirSync(join(scratch, "r14-note"));
    assert.match(note(true), /hooks are project-scoped and would be written inside/);
    assert.equal(existsSync(join(scratch, "r14-note/.claude")), false);
    assert.match(note(false), /hooks are project-scoped and were written inside/);
  });

  section("r5-18", () => {
    // R5-18: UTF-8 BOM on existing .claude/settings.json must parse cleanly in validateHookConfigFiles & inspectDsafHookState
    {
      const bomHookRepo = join(scratch, "r518-bom-hook");
      mkdirSync(join(bomHookRepo, ".claude"), { recursive: true });
      writeFileSync(join(bomHookRepo, "package.json"), '{"name":"r518-bom-hook"}\n');
      writeFileSync(
        join(bomHookRepo, ".claude/settings.json"),
        `\uFEFF${JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command", command: "echo ok" }] }] } })}`
      );
      const bomRes = runSetup({ targetDir: bomHookRepo, home: fakeHome, agent: "claude", scope: "project", noSkill: true, noMcp: true, withHook: true });
      assert.deepEqual(bomRes.ci.updated, [".claude/settings.json"], "R5-18: runSetup withHook must accept UTF-8 BOM .claude/settings.json");
      const bomSkip = runSetup({ targetDir: bomHookRepo, home: fakeHome, agent: "claude", scope: "project", noSkill: true, noMcp: true, withHook: true });
      assert.deepEqual(bomSkip.ci.skipped, [".claude/settings.json"], "R5-18 control: subsequent runSetup reports skipped when hook is already configured");
    }
  });

  section("c7-05", () => {
    // C7-05 / R7-13: isDsafCmd recognizes \[nrt], \\\n, and optional `--` before hook in inspectDsafHookState / hasDsafHookConfigured
    {
      const c7SetupRepo = join(scratch, "c7-05-setup-hooks");
      mkdirSync(join(c7SetupRepo, ".claude"), { recursive: true });
      mkdirSync(join(c7SetupRepo, ".cursor"), { recursive: true });
      writeFileSync(join(c7SetupRepo, "package.json"), '{"name":"c7-05-setup"}\n');

      for (const cmd of [
        "echo hi\n@cyberskill/dsaf@0.9.1 -- hook stdin --gate pre-edit",
        "npx -y @cyberskill/dsaf@0.9.1\thook stdin --gate pre-edit",
        "npx -y @cyberskill/dsaf@0.9.1 \\\n  -- hook stdin --gate pre-edit",
      ]) {
        writeFileSync(
          join(c7SetupRepo, ".claude/settings.json"),
          JSON.stringify({
            hooks: {
              PostToolUse: [
                {
                  matcher: "Edit|Write",
                  hooks: [{ type: "command", command: `npx -y @cyberskill/dsaf@${SETUP_VERSION} hook stdin`, timeout: 5, statusMessage: "DSAF edit-time Floor check" }],
                },
              ],
              PreToolUse: [
                {
                  matcher: "Edit|Write",
                  hooks: [{ type: "command", command: cmd, timeout: 5, statusMessage: "DSAF pre-edit Floor blocking gate" }],
                },
              ],
            },
          })
        );
        assert.equal(hasDsafHookConfigured(join(c7SetupRepo, ".claude/settings.json"), "claude"), false, `C7-05: must recognize stale PreToolUse command: ${cmd}`);
      }

      // runSetup updates when stale PreToolUse uses -- hook and preserves pre-edit slot (gate: "both")
      const c7Dry = runSetup({ targetDir: c7SetupRepo, home: fakeHome, agent: "claude", scope: "project", noSkill: true, noMcp: true, withHook: true, dryRun: true });
      assert.deepEqual(c7Dry.ci.updated, [".claude/settings.json"], "C7-05: dryRun must mark stale \\\n -- hook PreToolUse as updated, not skipped");
      const c7Apply = runSetup({ targetDir: c7SetupRepo, home: fakeHome, agent: "claude", scope: "project", noSkill: true, noMcp: true, withHook: true });
      assert.deepEqual(c7Apply.ci.updated, [".claude/settings.json"]);
      const claudeCfg = JSON.parse(readFileSync(join(c7SetupRepo, ".claude/settings.json"), "utf8"));
      assert.ok(Array.isArray(claudeCfg.hooks.PreToolUse) && claudeCfg.hooks.PreToolUse.length === 1, "C7-05: PreToolUse gate must be preserved via hasPre without duplicating");
      assert.equal(claudeCfg.hooks.PreToolUse[0].hooks[0].command, `npx -y @cyberskill/dsaf@${SETUP_VERSION} \\\n  -- hook stdin --gate pre-edit`);
      assert.equal(hasDsafHookConfigured(join(c7SetupRepo, ".claude/settings.json"), "claude"), true, "C7-05: upgraded Claude -- hook config must report configured");

      // Control: non-matching --hook flag does not trigger false DSAF hook recognition
      writeFileSync(
        join(c7SetupRepo, ".claude/settings.json"),
        JSON.stringify({
          hooks: {
            PostToolUse: [
              {
                matcher: "Edit|Write",
                hooks: [{ type: "command", command: `npx -y @cyberskill/dsaf@${SETUP_VERSION} hook stdin`, timeout: 5, statusMessage: "DSAF edit-time Floor check" }],
              },
            ],
            PreToolUse: [
              {
                matcher: "CustomOther",
                hooks: [{ type: "command", command: "npx -y @cyberskill/dsaf@0.9.1 --hook stdin", timeout: 5 }],
              },
            ],
          },
        })
      );
      assert.equal(hasDsafHookConfigured(join(c7SetupRepo, ".claude/settings.json"), "claude"), true, "C7-05 control: --hook flag must not be matched by isDsafCmd");

      // Cursor: stale preToolUse with \t and \\\n -- hook must mark configured=false
      for (const curCmd of [
        "npx -y @cyberskill/dsaf@0.9.1\thook stdin --format cursor --gate pre-edit",
        "npx -y @cyberskill/dsaf@0.9.1 \\\n  -- hook stdin --format cursor --gate pre-edit",
      ]) {
        writeFileSync(
          join(c7SetupRepo, ".cursor/hooks.json"),
          JSON.stringify({
            version: 1,
            hooks: {
              postToolUse: [
                { type: "command", command: `npx -y @cyberskill/dsaf@${SETUP_VERSION} hook stdin --format cursor`, matcher: "Write", timeout: 5 },
              ],
              preToolUse: [
                { type: "command", command: curCmd, matcher: "Write", timeout: 5 },
              ],
            },
          })
        );
        assert.equal(hasDsafHookConfigured(join(c7SetupRepo, ".cursor/hooks.json"), "cursor"), false, `C7-05 cursor: must detect stale preToolUse: ${curCmd}`);
      }

      // R8-11: isDsafCmd operates on decoded JSON.parse strings only (rejects literal \n/\t escapes and @ver/subpath)
      for (const nonDsafCmd of [
        "echo hi\\n@cyberskill/dsaf@0.9.1 hook stdin",
        "npx -y @cyberskill/dsaf@0.9.1\\nhook stdin",
        "npx -y @cyberskill/dsaf@0.9.1\\thook stdin",
        "npx -y @cyberskill/dsaf@0.9.1/subpath hook stdin",
      ]) {
        writeFileSync(
          join(c7SetupRepo, ".claude/settings.json"),
          JSON.stringify({
            hooks: {
              PostToolUse: [
                {
                  matcher: "Edit|Write",
                  hooks: [{ type: "command", command: `npx -y @cyberskill/dsaf@${SETUP_VERSION} hook stdin`, timeout: 5, statusMessage: "DSAF edit-time Floor check" }],
                },
              ],
              PreToolUse: [
                {
                  matcher: "CustomOther",
                  hooks: [{ type: "command", command: nonDsafCmd, timeout: 5 }],
                },
              ],
            },
          })
        );
        assert.equal(hasDsafHookConfigured(join(c7SetupRepo, ".claude/settings.json"), "claude"), true, `R8-11 claude: literal escapes/@ver subpath must not match isDsafCmd: ${nonDsafCmd}`);

        writeFileSync(
          join(c7SetupRepo, ".cursor/hooks.json"),
          JSON.stringify({
            version: 1,
            hooks: {
              postToolUse: [
                { type: "command", command: `npx -y @cyberskill/dsaf@${SETUP_VERSION} hook stdin --format cursor`, matcher: "Write", timeout: 5 },
              ],
              preToolUse: [
                { type: "command", command: nonDsafCmd, matcher: "Write", timeout: 5 },
              ],
            },
          })
        );
        assert.equal(hasDsafHookConfigured(join(c7SetupRepo, ".cursor/hooks.json"), "cursor"), true, `R8-11 cursor: literal escapes/@ver subpath must not match isDsafCmd: ${nonDsafCmd}`);
      }
    }
  });

  section("s9-06", () => {
    // S9-06 + R9-10: Single SSOT isDsafHookCmd parity across Claude/Cursor/Codex (-- hook, ""..."" + \\\n, ''...'', evil prefix, printf preservation)
    {
      const r9Repo = join(scratch, "r9-hook-parity");
      mkdirSync(join(r9Repo, ".claude"), { recursive: true });
      mkdirSync(join(r9Repo, ".cursor"), { recursive: true });
      mkdirSync(join(r9Repo, ".codex"), { recursive: true });
      writeFileSync(join(r9Repo, "package.json"), '{"name":"r9-hook-parity"}\n');

      // Claude: ""..."" + \\\n + -- hook + preserved custom commands (evil@cyberskill/dsaf and printf "foo\n@cyberskill/dsaf@1.0.0 hook")
      const evilCmd = "npx evil@cyberskill/dsaf hook stdin";
      const printfCmd = 'printf "foo\n@cyberskill/dsaf@1.0.0 hook"';
      writeFileSync(
        join(r9Repo, ".claude/settings.json"),
        JSON.stringify({
          hooks: {
            PostToolUse: [
              { matcher: "Edit|Write", hooks: [{ type: "command", command: 'npx -y ""@cyberskill/dsaf@0.9.1"" \\\n  -- hook stdin' }] },
              { matcher: "Write", hooks: [{ type: "command", command: evilCmd }] },
              { matcher: "Edit", hooks: [{ type: "command", command: printfCmd }] },
            ],
          },
        })
      );
      assert.equal(hasDsafHookConfigured(join(r9Repo, ".claude/settings.json"), "claude"), false, "R9-10 claude: stale doubled-quote continuation -- hook must be detected");
      const r9ClaudeRes = runSetup({ targetDir: r9Repo, home: fakeHome, agent: "claude", scope: "project", noSkill: true, noMcp: true, withHook: true });
      assert.deepEqual(r9ClaudeRes.ci.updated, [".claude/settings.json"]);
      const r9ClaudeCfg = JSON.parse(readFileSync(join(r9Repo, ".claude/settings.json"), "utf8"));
      assert.equal(r9ClaudeCfg.hooks.PostToolUse.length, 3, "R9-10 claude: updated DSAF hook + preserved evil & printf custom hooks");
      assert.equal(r9ClaudeCfg.hooks.PostToolUse[0].hooks[0].command, `npx -y ""@cyberskill/dsaf@${SETUP_VERSION}"" \\\n  -- hook stdin`);
      assert.equal(r9ClaudeCfg.hooks.PostToolUse[1].hooks[0].command, evilCmd);
      assert.equal(r9ClaudeCfg.hooks.PostToolUse[2].hooks[0].command, printfCmd);
      assert.equal(hasDsafHookConfigured(join(r9Repo, ".claude/settings.json"), "claude"), true, "R9-10 claude: configured after update while ignoring custom evil/printf hooks");

      // Cursor: postToolUse -- hook + custom printf preserved
      writeFileSync(
        join(r9Repo, ".cursor/hooks.json"),
        JSON.stringify({
          version: 1,
          hooks: {
            postToolUse: [
              { type: "command", command: "npx -y @cyberskill/dsaf@0.9.1 -- hook stdin --format cursor", matcher: "Write", timeout: 5 },
              { type: "command", command: printfCmd, matcher: "Write", timeout: 5 },
            ],
          },
        })
      );
      assert.equal(hasDsafHookConfigured(join(r9Repo, ".cursor/hooks.json"), "cursor"), false, "R9-10 cursor: stale postToolUse -- hook detected");
      const r9CursorRes = runSetup({ targetDir: r9Repo, home: fakeHome, agent: "cursor", scope: "project", noSkill: true, noMcp: true, withHook: true });
      assert.deepEqual(r9CursorRes.ci.updated, [".cursor/hooks.json"]);
      const r9CursorCfg = JSON.parse(readFileSync(join(r9Repo, ".cursor/hooks.json"), "utf8"));
      assert.equal(r9CursorCfg.hooks.postToolUse.length, 2, "R9-10 cursor: collapsed DSAF entry + preserved printf entry");
      assert.equal(r9CursorCfg.hooks.postToolUse[0].command, `npx -y @cyberskill/dsaf@${SETUP_VERSION} -- hook stdin --format cursor`);
      assert.equal(r9CursorCfg.hooks.postToolUse[1].command, printfCmd);
      assert.equal(hasDsafHookConfigured(join(r9Repo, ".cursor/hooks.json"), "cursor"), true);

      // Codex: ''@cyberskill/dsaf@0.9.1'' + evil prefix preserved
      writeFileSync(
        join(r9Repo, ".codex/hooks.json"),
        JSON.stringify({
          hooks: {
            PostToolUse: [
              { matcher: "Edit|Write", hooks: [{ type: "command", command: "npx -y ''@cyberskill/dsaf@0.9.1'' hook stdin" }] },
              { matcher: "Write", hooks: [{ type: "command", command: evilCmd }] },
            ],
          },
        })
      );
      assert.equal(hasDsafHookConfigured(join(r9Repo, ".codex/hooks.json"), "codex"), false, "R9-10 codex: stale ''...'' hook detected");
      const r9CodexRes = runSetup({ targetDir: r9Repo, home: fakeHome, agent: "codex", scope: "project", noSkill: true, noMcp: true, withHook: true });
      assert.deepEqual(r9CodexRes.ci.updated, [".codex/hooks.json"]);
      const r9CodexCfg = JSON.parse(readFileSync(join(r9Repo, ".codex/hooks.json"), "utf8"));
      assert.equal(r9CodexCfg.hooks.PostToolUse.length, 2, "R9-10 codex: replaced ''...'' entry + preserved evil prefix entry");
      assert.equal(r9CodexCfg.hooks.PostToolUse[0].hooks[0].command, `npx -y ''@cyberskill/dsaf@${SETUP_VERSION}'' hook stdin`);
      assert.equal(r9CodexCfg.hooks.PostToolUse[1].hooks[0].command, evilCmd);
      assert.equal(hasDsafHookConfigured(join(r9Repo, ".codex/hooks.json"), "codex"), true);
    }
  });

  section("r9-12", () => {
    // R9-12[setup]: UTF-16LE/BE BOM hook configs decode via decodeSourceBytes; binary NUL content fails cleanly
    {
      const r9BomRepo = join(scratch, "r912-utf16-hooks");
      mkdirSync(join(r9BomRepo, ".claude"), { recursive: true });
      mkdirSync(join(r9BomRepo, ".cursor"), { recursive: true });
      mkdirSync(join(r9BomRepo, ".codex"), { recursive: true });
      writeFileSync(join(r9BomRepo, "package.json"), '{"name":"r912-utf16"}\n');

      const toUtf16BeBom = (txt) => Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(txt, "utf16le").swap16()]);
      const toUtf16LeBom = (txt) => Buffer.from(`\ufeff${txt}`, "utf16le");

      const claudeUtf16 = JSON.stringify({
        hooks: { PostToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command", command: "echo custom-claude" }] }] },
      });
      const cursorUtf16 = JSON.stringify({
        version: 1,
        hooks: { postToolUse: [{ type: "command", command: "echo custom-cursor", matcher: "Write", timeout: 5 }] },
      });
      const codexUtf16 = JSON.stringify({
        hooks: { PostToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command", command: "echo custom-codex" }] }] },
      });

      writeFileSync(join(r9BomRepo, ".claude/settings.json"), toUtf16LeBom(claudeUtf16));
      writeFileSync(join(r9BomRepo, ".cursor/hooks.json"), toUtf16BeBom(cursorUtf16));
      writeFileSync(join(r9BomRepo, ".codex/hooks.json"), toUtf16LeBom(codexUtf16));

      const r912Res = runSetup({ targetDir: r9BomRepo, home: fakeHome, agent: "claude,cursor,codex", scope: "project", noSkill: true, noMcp: true, withHook: true });
      assert.deepEqual(r912Res.ci.updated, [".claude/settings.json", ".cursor/hooks.json", ".codex/hooks.json"]);
      assert.equal(hasDsafHookConfigured(join(r9BomRepo, ".claude/settings.json"), "claude"), true);
      assert.equal(hasDsafHookConfigured(join(r9BomRepo, ".cursor/hooks.json"), "cursor"), true);
      assert.equal(hasDsafHookConfigured(join(r9BomRepo, ".codex/hooks.json"), "codex"), true);

      // Re-encode configured Claude settings as UTF-16BE BOM and confirm inspectDsafHookState recognizes it as skipped
      const claudeDoneTxt = readFileSync(join(r9BomRepo, ".claude/settings.json"), "utf8");
      writeFileSync(join(r9BomRepo, ".claude/settings.json"), toUtf16BeBom(claudeDoneTxt));
      assert.equal(hasDsafHookConfigured(join(r9BomRepo, ".claude/settings.json"), "claude"), true, "R9-12: UTF-16BE BOM configured settings recognized");
      const r912Skip = runSetup({ targetDir: r9BomRepo, home: fakeHome, agent: "claude", scope: "project", noSkill: true, noMcp: true, withHook: true });
      assert.deepEqual(r912Skip.ci.skipped, [".claude/settings.json"]);

      // Binary NUL payload fails cleanly
      writeFileSync(join(r9BomRepo, ".claude/settings.json"), Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff]));
      assert.equal(hasDsafHookConfigured(join(r9BomRepo, ".claude/settings.json"), "claude"), false);
      assert.throws(
        () => runSetup({ targetDir: r9BomRepo, home: fakeHome, agent: "claude", scope: "project", noSkill: true, noMcp: true, withHook: true }),
        /Invalid JSON in existing \.claude\/settings\.json/,
        "R9-12 control: binary hook config must be rejected"
      );
    }
  });

  section("r12-08", () => {
    // R12-08 / C12-11 / S12-06: installAgentHook deduplicates timeout 5 / sh -ce while preserving sh -C / timeout (no duration)
    {
      const r12HookRepo = join(scratch, "r12-hook-dedup");
      mkdirSync(join(r12HookRepo, ".claude"), { recursive: true });
      mkdirSync(join(r12HookRepo, ".cursor"), { recursive: true });
      mkdirSync(join(r12HookRepo, ".codex"), { recursive: true });

      const keepNoClobber = 'sh -C "npx -y @cyberskill/dsaf@0.9.1 hook stdin"';
      const keepTimeoutNoDur = "timeout npx -y @cyberskill/dsaf@0.9.1 hook stdin";
      const dupTimeout5 = "timeout 5 npx -y @cyberskill/dsaf@0.9.1 hook stdin";
      const dupShCe = 'sh -ce "npx -y @cyberskill/dsaf@0.9.1 hook stdin"';
      const dupCursorTimeout5 = "timeout 5 npx -y @cyberskill/dsaf@0.9.1 hook stdin --format cursor";
      const dupCursorShCe = 'sh -ce "npx -y @cyberskill/dsaf@0.9.1 hook stdin --format cursor"';

      writeFileSync(
        join(r12HookRepo, ".claude/settings.json"),
        JSON.stringify({
          hooks: {
            PostToolUse: [
              { matcher: "Edit|Write", hooks: [{ type: "command", command: dupTimeout5 }] },
              { matcher: "Edit|Write", hooks: [{ type: "command", command: dupShCe }] },
              { matcher: "Write", hooks: [{ type: "command", command: keepNoClobber }] },
              { matcher: "Write", hooks: [{ type: "command", command: keepTimeoutNoDur }] },
            ],
          },
        })
      );
      writeFileSync(
        join(r12HookRepo, ".cursor/hooks.json"),
        JSON.stringify({
          version: 1,
          hooks: {
            postToolUse: [
              { type: "command", command: dupCursorTimeout5 },
              { type: "command", command: dupCursorShCe },
              { type: "command", command: keepNoClobber },
              { type: "command", command: keepTimeoutNoDur },
            ],
          },
        })
      );
      writeFileSync(
        join(r12HookRepo, ".codex/hooks.json"),
        JSON.stringify({
          hooks: {
            PostToolUse: [
              { matcher: "Edit|Write", hooks: [{ type: "command", command: dupTimeout5 }] },
              { matcher: "Edit|Write", hooks: [{ type: "command", command: dupShCe }] },
              { matcher: "Write", hooks: [{ type: "command", command: keepNoClobber }] },
              { matcher: "Write", hooks: [{ type: "command", command: keepTimeoutNoDur }] },
            ],
          },
        })
      );

      for (const ag of ["claude", "cursor", "codex"]) {
        installAgentHook({ agent: ag, dir: r12HookRepo });
      }

      const claudeAfter = JSON.parse(readFileSync(join(r12HookRepo, ".claude/settings.json"), "utf8"));
      assert.deepEqual(
        claudeAfter.hooks.PostToolUse.map((e) => e.hooks[0].command),
        [dupTimeout5, dupShCe].map((c) => c.replace("0.9.1", SETUP_VERSION)).concat(keepNoClobber, keepTimeoutNoDur),
        "R12-08 claude: timeout 5 and sh -ce are DSAF hooks and get the current pin; sh -C and timeout-no-dur are not"
      );

      const cursorAfter = JSON.parse(readFileSync(join(r12HookRepo, ".cursor/hooks.json"), "utf8"));
      assert.deepEqual(
        cursorAfter.hooks.postToolUse.map((e) => e.command),
        [dupCursorTimeout5, dupCursorShCe].map((c) => c.replace("0.9.1", SETUP_VERSION)).concat(keepNoClobber, keepTimeoutNoDur),
        "R12-08 cursor: timeout 5 and sh -ce are DSAF hooks and get the current pin; sh -C and timeout-no-dur are not"
      );

      const codexAfter = JSON.parse(readFileSync(join(r12HookRepo, ".codex/hooks.json"), "utf8"));
      assert.deepEqual(
        codexAfter.hooks.PostToolUse.map((e) => e.hooks[0].command),
        [dupTimeout5, dupShCe].map((c) => c.replace("0.9.1", SETUP_VERSION)).concat(keepNoClobber, keepTimeoutNoDur),
        "R12-08 codex: timeout 5 and sh -ce are DSAF hooks and get the current pin; sh -C and timeout-no-dur are not"
      );
    }
  });

  section("r14-agent-72", () => {
    // R14-agent-72: a file that is not valid UTF-8 is not written back, by any command, and no other file is written first.
    const [home, app] = ["home", "app"].map((name) => join(scratch, "latin1", name));
    const dsaf = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL("../../bin/dsaf.mjs", SETUP_MODULE_URL)), ...args], { cwd: app, encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"), DSAF_OFFLINE: "1" } });
    const tree = () => [home, app].flatMap((dir) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath ?? e.path, e.name)).sort().map((file) => `${file} ${readFileSync(file, "latin1")}`));
    const latin1 = (files) => {
      for (const dir of [home, app]) {
        rmSync(dir, { recursive: true, force: true });
        mkdirSync(dir, { recursive: true });
      }
      for (const [path, text] of Object.entries(files)) {
        const file = join(scratch, "latin1", path);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, text, "latin1");
      }
    };
    const allow = '{ "permissions": { "allow": ["Read(/srv/jos\u00e9/**)"] } }\n';
    const servers = '{ "projects": { "/srv/jos\u00e9": {} } }\n';
    const old = "npx -y @cyberskill/dsaf@2026.1.1";
    const oldServer = `{ "mcpServers": { "dsaf": { "command": "npx", "args": ["-y", "@cyberskill/dsaf@2026.1.1", "mcp"], "note": "jos\u00e9" } } }\n`;
    const oldHook = `{ "hooks": { "PostToolUse": [{ "matcher": "Edit|Write", "hooks": [{ "type": "command", "command": "${old} hook stdin", "statusMessage": "\u00e9" }] }] } }\n`;
    const workflow = "# jos\u00e9\nsteps:\n  - uses: cyberskill-official/dsaf@v2026.1.1\n";
    const page = '<!doctype html>\n<html lang="en"><head><title>t</title></head><body><main><h1>\u00e9</h1><img src="a.png"></main></body></html>\n';
    const design = "---\nname: \u00e9\n---\n## Colors\n\nRed.\n\n## Overview\n\nText.\n";
    const baseline = '{ "schema": "dsaf-finding-baseline/2", "version": 2, "entries": [{ "ruleId": "dsaf/a11y-image-alt", "tier": "floor", "file": "jos\u00e9.html", "snippetHash": "a", "occurrence": 0 }] }\n';
    const table = [
      [{ "home/.codex/config.toml": '[projects."/srv/jos\u00e9/app"]\ntrust_level = "trusted"\n' }, "setup", "--agent", "codex"],
      [{ "home/.claude.json": servers }, "setup", "--agent", "claude", "--with-hook"],
      [{ "app/.claude/settings.json": allow }, "setup", ".", "--agent", "claude", "--with-hook", "--with-ci"],
      [{ "home/.claude.json": servers }, "mcp", "install", "--agent", "claude", "--scope", "user"],
      [{ "home/.codex/config.toml": "# jos\u00e9\n" }, "mcp", "install", "--agent", "claude,codex", "--scope", "user"],
      [{ "app/.claude/settings.json": allow }, "hook", "install"],
      [{ "home/.claude/settings.json": allow }, "hook", "install", "--dir", home],
      [{ "app/.cursor/hooks.json": '{ "version": 1, "hooks": {}, "note": "\u00e9" }\n' }, "hook", "install", "--agent", "cursor"],
      [{ "app/.claude/settings.json": oldHook, "app/.github/workflows/dsaf-gate.yml": workflow.replace("\u00e9", "e") }, "update", "."],
      [{ "app/.mcp.json": oldServer }, "update", "."],
      [{ "app/.github/workflows/dsaf-gate.yml": workflow, "app/.mcp.json": oldServer.replace("\u00e9", "e") }, "update", "."],
      [{ "app/DESIGN.md": design }, "design-md", ".", "--fix-order"],
      [{ "app/a.html": page, "app/.dsaf/baseline.json": baseline }, "baseline", "write", ".", "--out", ".dsaf/baseline.json", "--allow-increase"],
      [{ "app/a.html": page, "app/.dsaf/baseline.json": baseline }, "baseline", "prune", ".", "--finding-baseline", ".dsaf/baseline.json"],
      [{ "app/a.css": "/* \u00e9 */\n.a:focus {\n  outline: none;\n}\n" }, "fix", ".", "--apply"], // names the file and goes on with the others
    ];
    const wrong = [];
    for (const [files, ...args] of table) {
      latin1(files);
      const before = tree();
      const { status, stdout, stderr } = dsaf(...args);
      const isSaid = args[0] === "fix" ? /non-UTF-8 byte sequence/.test(stdout) : status === 2 && /not valid UTF-8.*UTF-8, /.test(stderr);
      if (!isSaid || JSON.stringify(tree()) !== JSON.stringify(before)) wrong.push(`${args.join(" ")} ${Object.keys(files)}: exit ${status} ${stderr || stdout}`);
      // The same with the letter in UTF-8 is written.
      if (["design-md", "baseline", "fix"].includes(args[0])) continue;
      for (const file of Object.keys(files)) writeFileSync(join(scratch, "latin1", file), files[file]);
      const good = dsaf(...args);
      if (good.status !== 0 || Object.entries(files).some(([file, text]) => { const now = readFileSync(join(scratch, "latin1", file), "utf8"); return now === text || (text.includes("\u00e9") && !now.includes("\u00e9")); })) wrong.push(`${args.join(" ")}: UTF-8: exit ${good.status} ${good.stderr}`);
    }
    // A file that needs no change is not written, so its bytes do not matter.
    latin1({ "home/.claude.json": servers });
    writeFileSync(join(home, ".claude.json"), servers);
    dsaf("mcp", "install", "--agent", "claude", "--scope", "user");
    writeFileSync(join(home, ".claude.json"), readFileSync(join(home, ".claude.json"), "utf8"), "latin1");
    const same = tree();
    if (dsaf("mcp", "install", "--agent", "claude", "--scope", "user").status !== 0 || JSON.stringify(tree()) !== JSON.stringify(same)) wrong.push("mcp install: a file that needs no change");
    assert.deepEqual(wrong, [], "R14-agent-72");
  });

  if (finish() !== 0) return 1;
  console.log("DSAF_SETUP_SELF_TEST_PASSED (skill + mcp + optional hooks & CI)");
  return 0;
}
