#!/usr/bin/env node
/**
 * DSAF — One-Command Onboarding Setup (`dsaf setup`).
 * Installs the Tier 1 agent skill, wires MCP JSON config for AI coding clients,
 * and optionally adds edit-time hooks, CI guardrails, `.github/workflows/dsaf-gate.yml`,
 * and `.github/workflows/dsaf-auto-update.yml`. Zero external dependencies.
 */

import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { assertPathWithinRoot, errorExitCode, writeValidatedOutputFile } from "./ci-report.mjs";
import { agentHookCommand, installAgentHook } from "./dsaf-hook.mjs";
import { generateGuardrails } from "./generate-guardrails.mjs";
import { installSkills } from "./install-skill.mjs";
import { installMcpConfig, safeHomedir } from "./mcp-server.mjs";
import { analyzeDirectory } from "./recon.mjs";
import { escCtl, safeErr } from "./term-safe.mjs";
import { DSAF_VERSION } from "./version.mjs";

export const SETUP_VERSION = DSAF_VERSION;

const VALID_AGENTS = new Set(["claude", "cursor", "codex", "antigravity", "agents", "all"]);

function matchesHookSlot(entries, expectedCmd, expectedMsg, isDsafCmd) {
  const matchingEntries = Array.isArray(entries)
    ? entries.filter((entry) => Array.isArray(entry?.hooks) && entry.hooks.some((h) => isDsafCmd(h?.command)))
    : [];
  if (matchingEntries.length === 0) return { present: false, valid: false };
  if (matchingEntries.length !== 1) return { present: true, valid: false };
  const firstEntry = matchingEntries[0];
  const dsafHooks = firstEntry.hooks.filter((h) => isDsafCmd(h?.command));
  if (dsafHooks.length !== 1) return { present: true, valid: false };
  const h = dsafHooks[0];
  const valid =
    h?.type === "command" &&
    h?.command === expectedCmd &&
    h?.timeout === 5 &&
    h?.statusMessage === expectedMsg &&
    (dsafHooks.length !== firstEntry.hooks.length || firstEntry.matcher === "Edit|Write");
  return { present: true, valid };
}

function inspectDsafHookState(filePath, agent, trackLatest = false) {
  let rawCfg;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size > 2_000_000) return { configured: false, hasPre: false, hasPost: false };
    rawCfg = readFileSync(filePath, "utf8").replace(/^\uFEFF/, "").trim();
  } catch {
    return { configured: false, hasPre: false, hasPost: false };
  }
  if (!rawCfg) return { configured: false, hasPre: false, hasPost: false };
  let cfg;
  try {
    cfg = JSON.parse(rawCfg);
  } catch {
    return { configured: false, hasPre: false, hasPost: false };
  }
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return { configured: false, hasPre: false, hasPost: false };
  const isDsafCmd = (s) =>
    typeof s === "string" &&
    (s.includes("dsaf-hook.mjs") ||
      /(?:(?<![A-Za-z0-9_@./\\-])|(?<=(?:^|[^\\])(?:\\\\)*\\[nrt]))@cyberskill\/dsaf(?:@[^\s"'`\\]+)?(?:(?:\\*"){1,2}|''|\\*['`]|\\(?=\r?\n))?(?:\\\\(?:\\r)?\\n|\\[nrt]|\\\r?\n|\s)+(?:--(?:\\\\(?:\\r)?\\n|\\[nrt]|\\\r?\n|\s)+)?hook\b/.test(
        s
      ));
  if (agent === "cursor") {
    const hasLegacyMatch = (slotKey) =>
      Array.isArray(cfg?.hooks?.[slotKey]) &&
      cfg.hooks[slotKey].some((entry) => Array.isArray(entry?.hooks) && entry.hooks.length > 0 && entry.hooks.every((h) => isDsafCmd(h?.command)));
    const hasLegacyPost = hasLegacyMatch("PostToolUse");
    const hasLegacyPre = hasLegacyMatch("PreToolUse");
    const postCmd = agentHookCommand("cursor", { trackLatest });
    const preCmd = `${postCmd} --gate pre-edit`;
    const inspectCursorSlot = (entries, expectedCmd) => {
      const dsafEntries = Array.isArray(entries) ? entries.filter((entry) => isDsafCmd(entry?.command)) : [];
      if (dsafEntries.length === 0) return { present: false, valid: false };
      if (dsafEntries.length !== 1) return { present: true, valid: false };
      const entry = dsafEntries[0];
      const valid =
        entry?.type === "command" &&
        entry?.command === expectedCmd &&
        entry?.matcher === "Write" &&
        entry?.timeout === 5;
      return { present: true, valid };
    };
    const post = inspectCursorSlot(cfg?.hooks?.postToolUse, postCmd);
    const pre = inspectCursorSlot(cfg?.hooks?.preToolUse, preCmd);
    const configured =
      !hasLegacyPost &&
      !hasLegacyPre &&
      typeof cfg.version === "number" &&
      (pre.present ? pre.valid && (!post.present || post.valid) : post.valid);
    return { configured, hasPre: pre.present || hasLegacyPre, hasPost: post.present || hasLegacyPost };
  }
  const postCmd = agentHookCommand(agent, { trackLatest });
  const preCmd = `${postCmd} --gate pre-edit`;
  const post = matchesHookSlot(cfg?.hooks?.PostToolUse, postCmd, "DSAF edit-time Floor check", isDsafCmd);
  const pre = matchesHookSlot(cfg?.hooks?.PreToolUse, preCmd, "DSAF pre-edit Floor blocking gate", isDsafCmd);
  const configured = pre.present ? pre.valid && (!post.present || post.valid) : post.valid;
  return { configured, hasPre: pre.present, hasPost: post.present };
}

function hasDsafHookConfigured(filePath, agent, trackLatest = false) {
  return inspectDsafHookState(filePath, agent, trackLatest).configured;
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
    if (lst.isFile() && lst.nlink > 1) {
      throw new Error(`Refusing hardlinked hook config '${rel}': ${cfgPath}`);
    }
    if (cfgSt.size > 2_000_000) {
      throw new Error(`Existing hook config '${rel}' exceeds 2 MB safety limit: ${cfgPath}`);
    }
    const raw = readFileSync(cfgPath, "utf8").replace(/^\uFEFF/, "");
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
    if (!expectDir && targetLst.isFile() && targetLst.nlink > 1) {
      throw new Error(`Refusing hardlinked output path '${label}': ${absPath}`);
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
  const rawHome = options.home !== undefined ? options.home : scope === "user" ? safeHomedir() : null;
  const hasHome = typeof rawHome === "string" && rawHome.trim().length > 0;
  if (scope === "user" && !hasHome) {
    throw new Error("User home directory could not be resolved (HOME is empty).");
  }
  const home = hasHome ? resolve(rawHome) : null;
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
      dsafBin: options.dsafBin,
      tmpRoots: options.tmpRoots,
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

    const hookNotes = [];
    if (withHook) {
      if (scope === "user" && hookAgents.length > 0) {
        hookNotes.push(`Hook note: hooks are project-scoped and were written inside '${cwd}' even with --scope user.`);
      }
      if (agentList.includes("antigravity")) {
        hookNotes.push("Hook note: antigravity has no edit-time hook support; skipped hook installation for antigravity.");
      }
      for (const ha of hookAgents) {
        const previewPath = ha === "claude" ? ".claude/settings.json" : ha === "cursor" ? ".cursor/hooks.json" : ".codex/hooks.json";
        const absHook = join(cwd, previewPath);
        const existedBefore = existsSync(absHook);
        const hookState = existedBefore ? inspectDsafHookState(absHook, ha, trackLatest) : null;
        const alreadyConfigured = Boolean(hookState?.configured);
        if (dryRun) {
          (!existedBefore ? created : alreadyConfigured ? skipped : updated).push(previewPath);
        } else if (alreadyConfigured) {
          skipped.push(previewPath);
        } else {
          const gate = hookState?.hasPre ? (hookState.hasPost ? "both" : "pre-edit") : "post-edit";
          const hr = installAgentHook({ agent: ha, dir: cwd, trackLatest, gate });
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
      ...(hookNotes.length > 0 ? { notes: hookNotes } : {}),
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

// The self-test suite lives in setup-selftest.mjs and is loaded only for --self-test, so normal setup runs never parse it.
async function runSelfTest() {
  let selfTest;
  try {
    selfTest = await import("./setup-selftest.mjs");
  } catch (err) {
    if (err?.code !== "ERR_MODULE_NOT_FOUND" || !String(err.message).includes("setup-selftest.mjs")) throw err;
    console.error("ERROR: dsaf setup --self-test needs setup-selftest.mjs, and the self-test suites are not part of the published package. Run them from a repository checkout of cyberskill-official/dsaf.");
    return 2;
  }
  return selfTest.runSelfTest({
    SETUP_MODULE_URL: import.meta.url,
    buildAutoUpdateWorkflowYml,
    buildCiWorkflowYml,
    hasDsafHookConfigured,
    runSetup,
    SETUP_VERSION,
  });
}

function canonPath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

const isEntry = Boolean(process.argv[1]) && canonPath(process.argv[1]) === canonPath(fileURLToPath(import.meta.url));
// The CLI body is an async function, not a module-level block: a top-level await here would make this module
// asynchronous, and `require()` of an ES module fails for asynchronous modules.
async function runCli() {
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
      process.exit(await runSelfTest());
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
      for (const s of res.skills) console.log(`  Skill (${s.agent}/${s.scope}): ${escCtl(s.path)}`);
      for (const m of res.mcp) {
        console.log(`  MCP (${m.agent}/${m.scope}): ${escCtl(m.path)}${m.unchanged ? " (already up to date)" : ""}`);
        for (const st of m.stale || []) console.log(`  MCP note: stale entry in ${escCtl(st.path)}. ${escCtl(st.fix)}`);
      }
      if (res.mcp.some((m) => m.launch === "npx-prefix")) {
        console.log("  MCP note: dsaf is running from npx or a temp directory, so the user-scope entry starts it through npx. Install it (`npm i -g @cyberskill/dsaf`, or as a devDependency), then re-run `dsaf setup` to get an entry that starts the installed copy by path.");
      }
      if (res.ci) {
        const updateNote = (res.ci.updated?.length || 0) > 0
          ? `, ${res.ci.updated.length} ${res.dryRun ? "would be updated" : "updated"}`
          : "";
        const skipNote = res.ci.skipped.length > 0 ? `, ${res.ci.skipped.length} skipped` : "";
        console.log(`  CI & hooks: Mode ${res.ci.mode} (${res.ci.created.length} files ${res.dryRun ? "would be created" : "created"}${updateNote}${skipNote})`);
        for (const n of res.ci.notes || []) console.log(`  ${escCtl(n)}`);
      }
      console.log("Next: run `npx @cyberskill/dsaf check` inside your project directory.");
    }
  } catch (err) {
    console.error("ERROR:", safeErr(err));
    process.exit(errorExitCode(err));
  }
}

if (isEntry) {
  runCli().catch((err) => process.nextTick(() => { throw err; }));
}
