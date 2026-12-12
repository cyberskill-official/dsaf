#!/usr/bin/env node
/**
 * DSAF — One-Command Onboarding Setup (`dsaf setup`).
 * Installs the Tier 1 agent skill, wires MCP JSON config for AI coding clients,
 * and optionally adds edit-time hooks, CI guardrails, `.github/workflows/dsaf-gate.yml`,
 * and `.github/workflows/dsaf-auto-update.yml`. Zero external dependencies.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { assertPathWithinRoot, errorExitCode, writeValidatedOutputFile } from "./ci-report.mjs";
import { agentHookCommand, installAgentHook } from "./dsaf-hook.mjs";
import { generateGuardrails } from "./generate-guardrails.mjs";
import { installSkills } from "./install-skill.mjs";
import { installMcpConfig, isStableInstallPath } from "./mcp-server.mjs";
import { analyzeDirectory } from "./recon.mjs";
import { safeErr } from "./term-safe.mjs";
import { DSAF_VERSION } from "./version.mjs";

export const SETUP_VERSION = DSAF_VERSION;

const VALID_AGENTS = new Set(["claude", "cursor", "codex", "antigravity", "agents", "all"]);

function hasDsafHookConfigured(filePath, agent, trackLatest = false) {
  let rawCfg;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size > 2_000_000) return false;
    rawCfg = readFileSync(filePath, "utf8").trim();
  } catch {
    return false;
  }
  if (!rawCfg) return false;
  let cfg;
  try {
    cfg = JSON.parse(rawCfg);
  } catch {
    return false;
  }
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return false;
  if (agent === "cursor") {
    const isDsafCmd = (s) => typeof s === "string" && (s.includes("dsaf-hook.mjs") || /@cyberskill\/dsaf(?:@[^\s"']+)? hook/.test(s));
    const hasLegacyPostToolUse =
      Array.isArray(cfg?.hooks?.PostToolUse) &&
      cfg.hooks.PostToolUse.some((entry) => Array.isArray(entry?.hooks) && entry.hooks.every((h) => isDsafCmd(h?.command)));
    if (hasLegacyPostToolUse) return false;
    return (
      typeof cfg.version === "number" &&
      Array.isArray(cfg?.hooks?.postToolUse) &&
      cfg.hooks.postToolUse.some(
        (entry) =>
          entry?.type === "command" &&
          entry?.command === agentHookCommand("cursor", { trackLatest }) &&
          entry?.matcher === "Write" &&
          entry?.timeout === 5
      )
    );
  }
  const isDsafCmd = (s) => typeof s === "string" && (s.includes("dsaf-hook.mjs") || /@cyberskill\/dsaf(?:@[^\s"']+)? hook/.test(s));
  const matchingEntries = Array.isArray(cfg?.hooks?.PostToolUse)
    ? cfg.hooks.PostToolUse.filter((entry) => Array.isArray(entry?.hooks) && entry.hooks.some((h) => isDsafCmd(h?.command)))
    : [];
  if (matchingEntries.length === 0) return false;
  const firstEntry = matchingEntries[0];
  const dsafHooks = firstEntry.hooks.filter((h) => isDsafCmd(h?.command));
  if (dsafHooks.length !== 1) return false;
  const h = dsafHooks[0];
  if (
    h?.type !== "command" ||
    h?.command !== agentHookCommand(agent, { trackLatest }) ||
    h?.timeout !== 5 ||
    h?.statusMessage !== "DSAF edit-time Floor check"
  ) {
    return false;
  }
  if (dsafHooks.length === firstEntry.hooks.length && firstEntry.matcher !== "Edit|Write") return false;
  return true;
}

function validateHookConfigFiles(absTarget, agents = []) {
  const hookFileMap = {
    claude: ".claude/settings.json",
    cursor: ".cursor/hooks.json",
    codex: ".codex/hooks.json",
  };
  for (const ag of agents) {
    if (!Object.prototype.hasOwnProperty.call(hookFileMap, ag)) continue;
    const rel = hookFileMap[ag];
    const cfgPath = join(absTarget, rel);
    let lst = null;
    try {
      lst = lstatSync(cfgPath);
    } catch (err) {
      if (err?.code === "ENOENT") continue;
      if (err?.code === "ENOTDIR") {
        throw new Error(`Hook config parent for '${rel}' is not a directory: ${dirname(cfgPath)}`);
      }
      throw err;
    }
    if (lst.isSymbolicLink()) {
      throw new Error(`Refusing symlinked hook config '${rel}': ${cfgPath}`);
    }
    assertPathWithinRoot(absTarget, cfgPath, rel, { allowEqual: false });
    const cfgSt = statSync(cfgPath);
    if (!cfgSt.isFile()) {
      throw new Error(`Existing hook config '${rel}' is not a regular file: ${cfgPath}`);
    }
    if (cfgSt.size > 2_000_000) {
      throw new Error(`Existing hook config '${rel}' exceeds 2 MB safety limit: ${cfgPath}`);
    }
    const raw = readFileSync(cfgPath, "utf8");
    if (!raw.trim()) continue;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Invalid JSON in existing ${rel}: ${safeErr(err)}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Existing ${rel} must contain a JSON object.`);
    }
  }
}

function assertPathAvailable(absPath, expectDir, label, stopDir) {
  const checkSegWithin = (segPath, allowEqual) => {
    if (stopDir) assertPathWithinRoot(stopDir, segPath, label, { allowEqual });
  };
  if (stopDir) {
    const lexRel = relative(resolve(stopDir), resolve(absPath));
    if (!lexRel || lexRel === ".." || lexRel.startsWith(`..${sep}`) || isAbsolute(lexRel)) {
      throw new Error(`Destination path '${label}' escapes repository root: ${absPath}`);
    }
    const segs = lexRel.split(/[\\/]+/).filter(Boolean);
    let curSeg = resolve(stopDir);
    for (let idx = 0; idx < segs.length - 1; idx++) {
      curSeg = join(curSeg, segs[idx]);
      let pLst = null;
      try {
        pLst = lstatSync(curSeg);
      } catch (err) {
        if (err?.code === "ENOTDIR") {
          throw new Error(`Destination parent for '${label}' is not a directory: ${dirname(curSeg)}`);
        }
        if (err?.code !== "ENOENT") throw err;
      }
      if (!pLst) break;
      if (pLst.isSymbolicLink()) {
        if (!existsSync(curSeg)) {
          throw new Error(`Destination parent for '${label}' is a broken symlink: ${curSeg}`);
        }
        checkSegWithin(curSeg, true);
        if (!statSync(curSeg).isDirectory()) {
          throw new Error(`Destination parent for '${label}' is not a directory: ${curSeg}`);
        }
      } else if (!pLst.isDirectory()) {
        throw new Error(`Destination parent for '${label}' is not a directory: ${curSeg}`);
      }
    }
  }
  let targetLst = null;
  try {
    targetLst = lstatSync(absPath);
  } catch (err) {
    if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") throw err;
  }
  if (targetLst) {
    if (targetLst.isSymbolicLink()) {
      if (!existsSync(absPath)) {
        throw new Error(`Destination path '${label}' is a broken symlink: ${absPath}`);
      }
      throw new Error(
        expectDir
          ? `Refusing symlinked destination directory '${label}': ${absPath}`
          : `Refusing symlinked destination file '${label}': ${absPath}`
      );
    }
    checkSegWithin(absPath, false);
    const st = statSync(absPath);
    if (expectDir && !st.isDirectory()) {
      throw new Error(`Destination directory '${label}' is blocked by an existing file: ${absPath}`);
    }
    if (!expectDir && !st.isFile()) {
      throw new Error(`Destination file '${label}' is not a regular file: ${absPath}`);
    }
  }
}

function buildCiWorkflowYml(trackLatest = false) {
  return [
    `# Generated by @cyberskill/dsaf v${SETUP_VERSION}`,
    "name: DSAF Gate",
    "on:",
    "  pull_request:",
    "  push:",
    "    branches: [main]",
    "permissions:",
    "  contents: read",
    "  security-events: write",
    "  pull-requests: write",
    "jobs:",
    "  dsaf:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - uses: actions/checkout@v7",
    `      - uses: cyberskill-official/dsaf@${trackLatest ? `v${SETUP_VERSION.split(".")[0]}` : `v${SETUP_VERSION}`}`,
    "        with:",
    "          target: .",
    '          fail-on-floor: "true"',
    '          upload-sarif: "true"',
    "",
  ].join("\n");
}

function buildAutoUpdateWorkflowYml() {
  return [
    `# Generated by @cyberskill/dsaf v${SETUP_VERSION}`,
    "name: DSAF Auto-Update",
    "",
    "on:",
    "  schedule:",
    '    - cron: "17 3 * * 1"',
    "  workflow_dispatch:",
    "",
    "permissions:",
    "  contents: write",
    "  pull-requests: write",
    "",
    "jobs:",
    "  dsaf-update:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - uses: actions/checkout@v7",
    "      - uses: actions/setup-node@v7",
    "        with:",
    '          node-version: "22"',
    "      # The one place that follows the registry on purpose: `update` rewrites the pinned @cyberskill/dsaf@<version> in hook, MCP and workflow configs.",
    "      - name: Check and apply DSAF guardrail, persona, skill & version-pin updates",
    "        run: npx -y @cyberskill/dsaf@latest update . --all-agents --json",
    "      - name: Open or update pull request if DSAF files changed",
    "        env:",
    "          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}",
    "        run: |",
    '          PATHS=()',
    '          for p in .dsaf .dsaf-guardrails .claude .cursor .codex .agent .agents .mcp.json; do',
    '            [ -e "$p" ] && ! git check-ignore -q -- "$p" && PATHS+=("$p")',
    '          done',
    '          if [ "${#PATHS[@]}" -eq 0 ] || [ -z "$(git status --porcelain -- "${PATHS[@]}")" ]; then',
    '            echo "DSAF configuration is already up to date."',
    "            exit 0",
    "          fi",
    "          # Note: .github/workflows is excluded because default GITHUB_TOKEN lacks 'workflows' permission.",
    '          BASE_BRANCH="$(gh repo view --json defaultBranchRef --jq .defaultBranchRef.name 2>/dev/null || echo "${GITHUB_REF_NAME:-}")"',
    '          git config user.name "github-actions[bot]"',
    '          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"',
    '          BRANCH="chore/dsaf-auto-update"',
    '          git checkout -B "$BRANCH"',
    '          git add -- "${PATHS[@]}"',
    '          if git diff --cached --quiet; then',
    '            echo "No staged DSAF changes to commit."',
    "            exit 0",
    "          fi",
    '          git commit -m "chore(dsaf): update DSAF guardrails, personas & skills"',
    '          git fetch origin "$BRANCH" 2>/dev/null || true',
    '          git push -u origin "$BRANCH" --force-with-lease',
    '          if [ -n "$(gh pr list --state open --head "$BRANCH" --json number --jq \'.[0].number\')" ]; then',
    '            echo "Existing DSAF auto-update PR updated."',
    "          else",
    '            if [ -n "$BASE_BRANCH" ]; then',
    '              gh pr create --base "$BASE_BRANCH" --head "$BRANCH" \\',
    '                --title "chore(dsaf): update DSAF guardrails, personas & skills" \\',
    '                --body "Automated weekly sync via \\`dsaf update --all-agents\\`. Custom personas in \\`.dsaf/personas.custom.json\\` were preserved."',
    "            else",
    '              gh pr create --head "$BRANCH" \\',
    '                --title "chore(dsaf): update DSAF guardrails, personas & skills" \\',
    '                --body "Automated weekly sync via \\`dsaf update --all-agents\\`. Custom personas in \\`.dsaf/personas.custom.json\\` were preserved."',
    "            fi",
    "          fi",
    "",
  ].join("\n");
}

export function runSetup(options = {}) {
  if (options.targetDir !== undefined && (typeof options.targetDir !== "string" || options.targetDir.trim().length === 0)) {
    throw new Error("Target directory must be a non-empty path.");
  }
  const rawScope = options.scope === undefined ? "user" : options.scope;
  const scope = typeof rawScope === "string" ? rawScope.trim().toLowerCase() : rawScope;
  if (scope !== "user" && scope !== "project") {
    throw new Error(`Unsupported --scope '${rawScope}'. Expected 'user' or 'project'.`);
  }
  const cwd = resolve(options.targetDir ?? process.cwd());
  const rawHome = options.home !== undefined ? options.home : homedir();
  const hasHome = typeof rawHome === "string" && rawHome.trim().length > 0;
  if (scope === "user" && !hasHome) {
    throw new Error("User home directory could not be resolved (HOME is empty).");
  }
  const home = hasHome ? resolve(rawHome) : undefined;
  const agent = options.agent === undefined ? "claude" : options.agent;
  if (typeof agent !== "string" || agent.trim().length === 0) {
    throw new Error(`Unsupported --agent '${agent}'. Expected claude|cursor|codex|antigravity|agents|all.`);
  }
  const agentList = agent.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (agentList.length === 0 || agentList.some((a) => !VALID_AGENTS.has(a))) {
    throw new Error(`Unsupported --agent '${agent}'. Expected claude|cursor|codex|antigravity|agents|all.`);
  }
  const dryRun = Boolean(options.dryRun);
  const trackLatest = Boolean(options.trackLatest);
  const withHook = Boolean(options.withHook);
  const withCi = Boolean(options.withCi);
  const withAutoUpdate = Boolean(options.withAutoUpdate);
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
    throw new Error(`Target directory not found: ${cwd}`);
  }

  const mcpList = agentList.filter((a) => a !== "agents");
  const mcpAgent = mcpList.length === 0 ? null : mcpList.join(",");
  if (!dryRun && !options.noSkill) {
    installSkills({
      agent,
      scope,
      cwd,
      home,
      dryRun: true,
    });
  }
  if (!dryRun && !options.noMcp && mcpAgent) {
    installMcpConfig({
      agent: mcpAgent,
      scope,
      cwd,
      home,
      trackLatest,
      dryRun: true,
    });
  }

  const hookAgents = withHook
    ? agentList.includes("all")
      ? ["claude", "cursor", "codex"]
      : [...new Set(agentList.filter((a) => ["claude", "cursor", "codex"].includes(a)))]
    : [];
  if (withHook) {
    validateHookConfigFiles(cwd, hookAgents);
    for (const ha of hookAgents) {
      const previewPath = ha === "claude" ? ".claude/settings.json" : ha === "cursor" ? ".cursor/hooks.json" : ".codex/hooks.json";
      assertPathAvailable(join(cwd, previewPath), false, previewPath, cwd);
    }
  }
  const guardDir = join(cwd, ".dsaf-guardrails");
  const expectedGuardNames = ["check-design-discipline.mjs", "dsaf-regression-gate.yml", "AGENTS-dsaf-rules.md"];
  if (withCi) {
    assertPathAvailable(guardDir, true, ".dsaf-guardrails", cwd);
    for (const f of expectedGuardNames) {
      assertPathAvailable(join(guardDir, f), false, `.dsaf-guardrails/${f}`, cwd);
    }
    assertPathAvailable(join(cwd, ".github/workflows/dsaf-gate.yml"), false, ".github/workflows/dsaf-gate.yml", cwd);
  }
  if (withAutoUpdate) {
    assertPathAvailable(join(cwd, ".github/workflows/dsaf-auto-update.yml"), false, ".github/workflows/dsaf-auto-update.yml", cwd);
  }

  const skillResults = options.noSkill
    ? []
    : installSkills({
        agent,
        scope,
        cwd,
        home,
        dryRun,
      });

  const mcpResults =
    options.noMcp || !mcpAgent
      ? []
      : installMcpConfig({
          agent: mcpAgent,
          scope,
          cwd,
          home,
          trackLatest,
          dryRun,
          dsafBin: options.dsafBin,
          tmpRoots: options.tmpRoots,
        });

  let ciResult = null;
  if (withHook || withCi || withAutoUpdate) {
    const recon = analyzeDirectory(cwd);
    const mode = recon.recommendedMode || "P";
    const surfaceMode = recon.surfaceMode || "persuade";
    const created = [];
    const updated = [];
    const skipped = [];

    if (withHook) {
      for (const ha of hookAgents) {
        const previewPath = ha === "claude" ? ".claude/settings.json" : ha === "cursor" ? ".cursor/hooks.json" : ".codex/hooks.json";
        const absHook = join(cwd, previewPath);
        const existedBefore = existsSync(absHook);
        const alreadyConfigured = existedBefore && hasDsafHookConfigured(absHook, ha, trackLatest);
        if (dryRun) {
          (!existedBefore ? created : alreadyConfigured ? skipped : updated).push(previewPath);
        } else if (alreadyConfigured) {
          skipped.push(previewPath);
        } else {
          const hr = installAgentHook({ agent: ha, dir: cwd, trackLatest });
          const relHook = relative(cwd, hr.file).replace(/\\/g, "/");
          (!existedBefore ? created : updated).push(relHook);
        }
      }
    }

    let workflowFile = null;
    if (withCi) {
      const missingGuardNames = expectedGuardNames.filter((f) => !existsSync(join(guardDir, f)));
      if (!dryRun && missingGuardNames.length > 0) {
        const frameworks = (recon.stack?.frameworks || []).map((f) => String(f).toLowerCase());
        const stack =
          Boolean(recon.stack?.hasTailwindTheme) || frameworks.some((f) => f.includes("tailwind"))
            ? "tailwind"
            : "css";
        const tmpGuard = mkdtempSync(join(tmpdir(), "dsaf-guard-merge-"));
        try {
          generateGuardrails({ outDir: tmpGuard, stack, mode });
          mkdirSync(guardDir, { recursive: true });
          for (const f of missingGuardNames) {
            const dest = join(guardDir, f);
            writeValidatedOutputFile(dest, readFileSync(join(tmpGuard, f), "utf8"), { label: `.dsaf-guardrails/${f}`, rootDir: cwd });
            created.push(`.dsaf-guardrails/${f}`);
          }
          for (const f of expectedGuardNames) {
            if (!missingGuardNames.includes(f)) skipped.push(`.dsaf-guardrails/${f}`);
          }
        } finally {
          rmSync(tmpGuard, { recursive: true, force: true });
        }
      } else {
        for (const f of expectedGuardNames) {
          const relG = `.dsaf-guardrails/${f}`;
          if (missingGuardNames.includes(f)) created.push(relG);
          else skipped.push(relG);
        }
      }
      const wfRel = ".github/workflows/dsaf-gate.yml";
      const wfPath = join(cwd, wfRel);
      if (existsSync(wfPath)) {
        skipped.push(wfRel);
      } else {
        if (!dryRun) {
          writeValidatedOutputFile(wfPath, buildCiWorkflowYml(trackLatest), { label: wfRel, rootDir: cwd });
        }
        created.push(wfRel);
      }
      workflowFile = wfRel;
    }

    let autoUpdateWorkflowFile = null;
    if (withAutoUpdate) {
      const auRel = ".github/workflows/dsaf-auto-update.yml";
      const auPath = join(cwd, auRel);
      if (existsSync(auPath)) {
        skipped.push(auRel);
      } else {
        if (!dryRun) {
          writeValidatedOutputFile(auPath, buildAutoUpdateWorkflowYml(), { label: auRel, rootDir: cwd });
        }
        created.push(auRel);
      }
      autoUpdateWorkflowFile = auRel;
    }

    ciResult = {
      mode,
      surfaceMode,
      created,
      updated,
      skipped,
      workflowFile,
      autoUpdateWorkflowFile,
    };
  }

  return {
    schema: "dsaf-setup/1",
    version: SETUP_VERSION,
    agent,
    scope,
    target: cwd,
    dryRun,
    skills: skillResults,
    mcp: mcpResults,
    ci: ciResult,
  };
}

function printUsage() {
  console.log(
    [
      `DSAF v${SETUP_VERSION} — One-Command Onboarding Setup`,
      "Usage:",
      "  dsaf setup [target] [--agent claude|cursor|codex|antigravity|agents|all] [--scope user|project] [--with-hook] [--with-ci] [--with-auto-update] [--track-latest] [--no-skill] [--no-mcp] [--dry-run] [--json] [--help]",
      "  dsaf setup --self-test",
    ].join("\n")
  );
}

function runSelfTest() {
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-setup-test-"));
  try {
    const fakeHome = join(scratch, "home");
    const repoDir = join(scratch, "app");
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(join(repoDir, "src"), { recursive: true });
    writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "demo", dependencies: { react: "^19.0.0" } }));
    writeFileSync(join(repoDir, "src/Button.tsx"), "export function Button() { return <button type=\"button\">Save</button>; }\n");

    const dryRes = runSetup({ targetDir: repoDir, home: fakeHome, agent: "claude", scope: "user", withHook: true, withCi: true, dryRun: true });
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.skills.length, 1);
    assert.equal(dryRes.mcp.length, 1);
    assert.ok(dryRes.ci && dryRes.ci.created.includes(".claude/settings.json"));
    assert.equal(existsSync(join(fakeHome, ".claude/skills/dsaf/SKILL.md")), false);
    assert.equal(existsSync(join(repoDir, ".github/workflows/dsaf-gate.yml")), false);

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
    assert.match(buildCiWorkflowYml(true), /uses: cyberskill-official\/dsaf@v2026\n/);
    const trackRepo = join(scratch, "f5-track-latest");
    mkdirSync(trackRepo, { recursive: true });
    runSetup({ targetDir: trackRepo, home: fakeHome, agent: "claude", scope: "project", noSkill: true, withHook: true, trackLatest: true });
    assert.deepEqual(JSON.parse(readFileSync(join(trackRepo, ".mcp.json"), "utf8")).mcpServers.dsaf.args, ["-y", "@cyberskill/dsaf@latest", "mcp"]);
    assert.ok(readFileSync(join(trackRepo, ".claude/settings.json"), "utf8").includes('"npx -y @cyberskill/dsaf hook stdin"'));
    assert.equal(existsSync(join(repoDir, ".dsaf/STRATEGY.md")), false, "Auto-evolve STRATEGY.md must not be created");
    assert.throws(() => runSetup({ targetDir: repoDir, home: fakeHome, scope: "projct" }), /Unsupported --scope/);

    // Case-normalized --scope
    const caseRes = runSetup({ targetDir: repoDir, home: fakeHome, agent: "claude", scope: "USER", dryRun: true });
    assert.equal(caseRes.scope, "user");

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
    const setupSelfPath = fileURLToPath(import.meta.url);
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

    // Round 27 (A1-L1): partial .dsaf-guardrails/* reports pre-existing files in ci.skipped for both dryRun=true and dryRun=false
    const r27PartialCiRepo = join(scratch, "r27-partial-ci");
    mkdirSync(join(r27PartialCiRepo, ".dsaf-guardrails"), { recursive: true });
    writeFileSync(join(r27PartialCiRepo, ".dsaf-guardrails/check-design-discipline.mjs"), "// existing\n");
    const r27CiDry = runSetup({ targetDir: r27PartialCiRepo, home: fakeHome, agent: "claude", scope: "project", noSkill: true, noMcp: true, withCi: true, dryRun: true });
    const r27CiApply = runSetup({ targetDir: r27PartialCiRepo, home: fakeHome, agent: "claude", scope: "project", noSkill: true, noMcp: true, withCi: true, dryRun: false });
    assert.deepEqual(r27CiDry.ci.skipped, [".dsaf-guardrails/check-design-discipline.mjs"]);
    assert.deepEqual(r27CiApply.ci.skipped, [".dsaf-guardrails/check-design-discipline.mjs"]);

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

    // Round 43 (R42-A1-L3): setup --dry-run text output must say 'would be created'
    const r43DryProj = join(scratch, "r43-dry-proj");
    mkdirSync(r43DryProj, { recursive: true });
    writeFileSync(join(r43DryProj, "package.json"), JSON.stringify({ name: "r43-dry" }));
    const r43DryCli = spawnSync(
      process.execPath,
      [fileURLToPath(import.meta.url), r43DryProj, "--scope", "project", "--with-hook", "--with-ci", "--dry-run"],
      { encoding: "utf8", env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome } }
    );
    assert.equal(r43DryCli.status, 0, r43DryCli.stderr);
    assert.match(r43DryCli.stdout, /would be created/);
    assert.doesNotMatch(r43DryCli.stdout, /\bfiles created\b/);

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
      [fileURLToPath(import.meta.url), r57HookRepo, "--scope", "project", "--no-skill", "--no-mcp", "--with-hook", "--dry-run"],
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
      [fileURLToPath(import.meta.url), r57HookRepo, "--scope", "project", "--no-skill", "--no-mcp", "--with-hook", "--dry-run"],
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
    const legacyDry = runSetup({ targetDir: legacyHookRepo, home: fakeHome, agent: "claude", scope: "project", noSkill: true, noMcp: true, withHook: true, dryRun: true });
    assert.deepEqual(legacyDry.ci.updated, [".claude/settings.json"], "R160: hook with matcher='Write' and missing statusMessage must be reported updated");
    const legacyApply = runSetup({ targetDir: legacyHookRepo, home: fakeHome, agent: "claude", scope: "project", noSkill: true, noMcp: true, withHook: true, dryRun: false });
    assert.deepEqual(legacyApply.ci.updated, [".claude/settings.json"]);
    const upgradedCfg = JSON.parse(readFileSync(join(legacyHookRepo, ".claude/settings.json"), "utf8"));
    assert.equal(upgradedCfg.hooks.PostToolUse[0].matcher, "Edit|Write");
    assert.equal(upgradedCfg.hooks.PostToolUse[0].hooks[0].statusMessage, "DSAF edit-time Floor check");

    assert.match(buildAutoUpdateWorkflowYml(), /! git check-ignore -q -- "\$p"/, "R57 A1-M2: auto-update workflow must skip gitignored paths before git add");
    assert.throws(() => runSetup({ targetDir: r57HookRepo, home: "", agent: "claude", scope: "user" }), /HOME is empty/, "R57 A1-M4: user scope must reject empty home");
    const r57ProjNoHome = runSetup({ targetDir: r57HookRepo, home: "", agent: "claude", scope: "project", noSkill: true, noMcp: true, dryRun: true });
    assert.equal(r57ProjNoHome.scope, "project");

    // Security: a malformed repo hook config never reaches the terminal with raw control characters.
    {
      const ctlRepo = join(scratch, "ctl-hook-repo");
      mkdirSync(join(ctlRepo, ".git"), { recursive: true });
      mkdirSync(join(ctlRepo, ".claude"), { recursive: true });
      writeFileSync(join(ctlRepo, ".claude", "settings.json"), `x\n::error::T${String.fromCharCode(27)}]0;t`, "utf8");
      const ctlRun = spawnSync(
        process.execPath,
        [fileURLToPath(import.meta.url), ctlRepo, "--with-hook", "--agent", "claude", "--scope", "project", "--no-skill", "--no-mcp", "--dry-run"],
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
        [fileURLToPath(import.meta.url), bigHookRepo, "--with-hook", "--agent", "claude", "--scope", "project", "--no-skill", "--no-mcp", "--dry-run"],
        { env: { ...process.env, HOME: join(scratch, "ctl-home"), USERPROFILE: join(scratch, "ctl-home") }, encoding: "utf8" }
      );
      assert.equal(bigHookRun.status, 2, "R21-SEC-L1: >2 MB hook config must fail closed with exit 2");
      assert.match(bigHookRun.stderr, /2 MB/);
    }

    console.log("DSAF_SETUP_SELF_TEST_PASSED (skill + mcp + optional hooks & CI)");
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function canonPath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

const isEntry = Boolean(process.argv[1]) && canonPath(process.argv[1]) === canonPath(fileURLToPath(import.meta.url));
if (isEntry) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        agent: { type: "string", default: "claude" },
        scope: { type: "string", default: "user" },
        "no-skill": { type: "boolean", default: false },
        "no-mcp": { type: "boolean", default: false },
        "with-hook": { type: "boolean", default: false },
        "with-ci": { type: "boolean", default: false },
        "with-auto-update": { type: "boolean", default: false },
        "track-latest": { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        "self-test": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });

    if (values.help) {
      printUsage();
      process.exit(0);
    }
    if (values["self-test"]) {
      process.exit(runSelfTest());
    }

    if (positionals.length > 1) {
      throw new Error(`Unexpected extra positional argument '${positionals[1]}'. Pass a single [target].`);
    }
    if (positionals.length > 0 && positionals[0].trim().length === 0) {
      throw new Error("Target directory must be a non-empty path.");
    }
    const res = runSetup({
      targetDir: positionals.length > 0 ? positionals[0] : process.cwd(),
      agent: values.agent,
      scope: values.scope,
      noSkill: values["no-skill"],
      noMcp: values["no-mcp"],
      withHook: values["with-hook"],
      withCi: values["with-ci"],
      withAutoUpdate: values["with-auto-update"],
      trackLatest: values["track-latest"],
      dryRun: values["dry-run"],
    });

    if (values.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    } else {
      console.log(`DSAF Setup v${res.version}${res.dryRun ? " (DRY RUN)" : ""}`);
      for (const s of res.skills) console.log(`  Skill (${s.agent}/${s.scope}): ${s.path}`);
      for (const m of res.mcp) console.log(`  MCP (${m.agent}/${m.scope}): ${m.path}`);
      if (res.mcp.some((m) => m.launch === "npx-prefix")) {
        console.log("  MCP note: dsaf is running from npx or a temp directory, so the user-scope entry starts it through npx. Install it (`npm i -g @cyberskill/dsaf`, or as a devDependency), then re-run `dsaf setup` to get an entry that starts the installed copy by path.");
      }
      if (res.ci) {
        const updateNote = (res.ci.updated?.length || 0) > 0
          ? `, ${res.ci.updated.length} ${res.dryRun ? "would be updated" : "updated"}`
          : "";
        const skipNote = res.ci.skipped.length > 0 ? `, ${res.ci.skipped.length} skipped` : "";
        console.log(`  CI & hooks: Mode ${res.ci.mode} (${res.ci.created.length} files ${res.dryRun ? "would be created" : "created"}${updateNote}${skipNote})`);
      }
      console.log("Next: run `npx @cyberskill/dsaf check` inside your project directory.");
    }
  } catch (err) {
    console.error("ERROR:", safeErr(err));
    process.exit(errorExitCode(err));
  }
}
