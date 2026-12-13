#!/usr/bin/env node
/**
 * Synchronize `.claude-plugin/marketplace.json` and `plugins/dsaf/` from `skill/` and `package.json`.
 *
 * Usage:
 *   node scripts/sync-claude-plugin.mjs           # write/update plugin distribution files
 *   node scripts/sync-claude-plugin.mjs --check   # exit 0 if in sync, 1 if drifted
 */

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");
const SKILL_DIR = join(REPO_ROOT, "skill");
const MARKETPLACE_DIR = join(REPO_ROOT, ".claude-plugin");
const PLUGIN_DIR = join(REPO_ROOT, "plugins", "dsaf");
const ICON_SRC = join(REPO_ROOT, "docs", "public", "assets", "plugin-icon.png");

const TIER1_ITEMS = ["SKILL.md", "references", "resources", "scripts"];
const SKIP_NAMES = new Set([".DS_Store", "__pycache__", "node_modules"]);
// The --self-test suites (skill/scripts/*-selftest.mjs) are development assets: the plugin, like the npm package, leaves them out.
const SELF_TEST_SUITE_RE = /^skills\/dsaf\/scripts\/[^/]+-selftest\.mjs$/;
const KEYWORDS = ["design-system", "ux-audit", "ui-audit", "accessibility", "wcag", "apca", "design-tokens", "figma"];

function normalizeRepoUrl(rawRepo) {
  const raw = typeof rawRepo === "string" ? rawRepo : rawRepo?.url || "";
  return raw.replace(/^git\+/, "").replace(/\.git$/, "") || "https://github.com/cyberskill-official/dsaf";
}

function collectSkillEntries(absDir, relBase, out) {
  const lst = lstatSync(absDir);
  if (lst.isSymbolicLink()) {
    throw new Error(`Symlinks are not permitted in skill payload: ${relative(REPO_ROOT, absDir)}`);
  }
  if (lst.isFile()) {
    out.set(relBase, { buf: readFileSync(absDir), mode: lst.mode & 0o777 });
    return;
  }
  if (!lst.isDirectory()) return;
  for (const name of readdirSync(absDir).sort()) {
    if (SKIP_NAMES.has(name) || SELF_TEST_SUITE_RE.test(`${relBase}/${name}`)) continue;
    collectSkillEntries(join(absDir, name), `${relBase}/${name}`, out);
  }
}

function buildExpectedArtifacts() {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  const repoUrl = normalizeRepoUrl(pkg.repository);
  const homepage = pkg.homepage || "https://dsaf.cyberskill.world/";
  const license = pkg.license || "MIT";

  const pluginManifest = {
    name: "dsaf",
    version: pkg.version,
    description: pkg.description,
    author: {
      name: "CyberSkill",
      url: "https://github.com/cyberskill-official",
    },
    homepage,
    repository: repoUrl,
    license,
    keywords: KEYWORDS,
  };

  const mcpConfig = {
    mcpServers: {
      dsaf: {
        command: "node",
        args: ["${CLAUDE_PLUGIN_ROOT}/skills/dsaf/scripts/mcp-server.mjs"],
      },
    },
  };

  const marketplaceManifest = {
    $schema: "https://anthropic.com/claude-code/marketplace.schema.json",
    name: "dsaf",
    description: pkg.description,
    owner: {
      name: "CyberSkill",
      url: "https://github.com/cyberskill-official",
    },
    plugins: [
      {
        name: "dsaf",
        description: pkg.description,
        version: pkg.version,
        source: "./plugins/dsaf",
        category: "development",
        homepage,
      },
    ],
  };

  const pluginFiles = new Map();
  pluginFiles.set(".claude-plugin/plugin.json", {
    buf: Buffer.from(JSON.stringify(pluginManifest, null, 2) + "\n", "utf8"),
    mode: 0o644,
  });
  if (!existsSync(ICON_SRC)) {
    throw new Error(`Missing canonical plugin icon: ${relative(REPO_ROOT, ICON_SRC)}`);
  }
  const iconLst = lstatSync(ICON_SRC);
  if (iconLst.isSymbolicLink() || !iconLst.isFile()) {
    throw new Error(`Canonical plugin icon must be a regular non-symlink file: ${relative(REPO_ROOT, ICON_SRC)}`);
  }
  pluginFiles.set(".claude-plugin/icon.png", {
    buf: readFileSync(ICON_SRC),
    mode: 0o644,
  });
  pluginFiles.set(".mcp.json", {
    buf: Buffer.from(JSON.stringify(mcpConfig, null, 2) + "\n", "utf8"),
    mode: 0o644,
  });
  pluginFiles.set("README.md", {
    buf: Buffer.from(
      [
        "# DSAF — Design System Audit Framework (Claude Plugin)",
        "",
        "DSAF (Design System Audit Framework) audits design systems, design tokens, component adoption, accessibility, keyboard focus visibility, dark-mode contrast, layout resilience, and visual craft across web front ends.",
        "",
        "## What Is Included",
        "",
        "- **Agent Skill (`dsaf`)**: Guided, evidence-first workflow covering Step 0 read-only reconnaissance, Design System Mode (`Mode S`), Conformance Mode (`Mode C`), and Product Mode (`Mode P`), paired with deterministic Node.js analyzers and optional Playwright runtime verification.",
        "- **Model Context Protocol (MCP) Server (`dsaf`)**: Bundled 16-tool stdio Model Context Protocol server (`dsaf_recon`, `dsaf_tokens`, `dsaf_adoption`, `dsaf_figma_diff`, `dsaf_audit`, `dsaf_fix_preview`, `dsaf_inspect`, `dsaf_doctor`, and more) launched via `node` using `${CLAUDE_PLUGIN_ROOT}`.",
        "",
        "## Requirements & Setup",
        "",
        "- **Claude Code command-line interface**: `claude plugin install dsaf --marketplace cyberskill-official/dsaf`",
        "- **Claude.ai / Claude Desktop / Claude Team**: The `dsaf` skill works directly with zero extra setup. On local developer environments with Node.js 20 or later, the bundled stdio Model Context Protocol server runs automatically.",
        "- **Standalone command-line interface**: See [" + homepage + "](" + homepage + ") for zero-dependency installation and CLI usage.",
        "",
        "## Resources",
        "",
        `- **Documentation**: ${homepage}`,
        `- **Repository**: ${repoUrl}`,
        `- **License**: ${license}`,
        "",
      ].join("\n"),
      "utf8"
    ),
    mode: 0o644,
  });

  const skillDirLst = existsSync(SKILL_DIR) ? lstatSync(SKILL_DIR) : null;
  if (!skillDirLst || skillDirLst.isSymbolicLink() || !skillDirLst.isDirectory()) {
    throw new Error("Canonical skill directory must be a non-symlink directory: skill/");
  }
  const skillMdPath = join(SKILL_DIR, "SKILL.md");
  const skillMdLst = existsSync(skillMdPath) ? lstatSync(skillMdPath) : null;
  if (!skillMdLst || skillMdLst.isSymbolicLink() || !skillMdLst.isFile()) {
    throw new Error("Missing or symlinked skill/SKILL.md");
  }
  const skillMdRaw = readFileSync(skillMdPath, "utf8");
  const fmMatch = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(skillMdRaw);
  let skillDesc = "";
  if (fmMatch) {
    const fmLines = fmMatch[1].split(/\r?\n/);
    for (let i = 0; i < fmLines.length; i++) {
      const m = /^description:[ \t]*(.*)$/.exec(fmLines[i]);
      if (!m) continue;
      const inlineVal = m[1].trim();
      if (/^[|>][+-]?(?:\s+#.*)?$/.test(inlineVal)) {
        const blockLines = [];
        for (let j = i + 1; j < fmLines.length; j++) {
          if (!fmLines[j].trim()) {
            blockLines.push("");
            continue;
          }
          if (!/^[ \t]+/.test(fmLines[j])) break;
          blockLines.push(fmLines[j].trim());
        }
        skillDesc = (inlineVal.startsWith(">") ? blockLines.join(" ") : blockLines.join("\n")).trim();
      } else {
        const dq = /^"((?:\\.|[^"\\])*)"(?:\s+#.*)?$/.exec(inlineVal);
        const sq = /^'((?:''|[^'])*)'(?:\s+#.*)?$/.exec(inlineVal);
        if (dq) {
          skillDesc = dq[1].replace(/\\(["\\ntr])/g, (_, ch) => (ch === "n" ? "\n" : ch === "t" ? "\t" : ch === "r" ? "\r" : ch));
        } else if (sq) {
          skillDesc = sq[1].replace(/''/g, "'");
        } else {
          skillDesc = inlineVal.replace(/\s+#.*$/, "");
        }
      }
      break;
    }
  }
  if (!skillDesc || skillDesc.length > 1024) {
    throw new Error(`skill/SKILL.md frontmatter 'description' must be 1..1024 characters (got ${skillDesc.length})`);
  }

  for (const item of TIER1_ITEMS) {
    const srcPath = join(SKILL_DIR, item);
    if (!existsSync(srcPath)) {
      throw new Error(`Missing required Tier 1 skill entry: skill/${item}`);
    }
    collectSkillEntries(srcPath, `skills/dsaf/${item}`, pluginFiles);
  }

  return {
    marketplaceBuf: Buffer.from(JSON.stringify(marketplaceManifest, null, 2) + "\n", "utf8"),
    pluginFiles,
  };
}

function listActualPluginFiles(absDir, relBase = "", out = new Map(), dirs = new Set()) {
  if (!existsSync(absDir)) return { files: out, dirs };
  const lst = lstatSync(absDir);
  if (lst.isSymbolicLink()) {
    throw new Error(`Symlink not permitted inside plugins/dsaf/: ${relBase || "."}`);
  }
  if (!lst.isDirectory()) return { files: out, dirs };
  for (const name of readdirSync(absDir).sort()) {
    const full = join(absDir, name);
    const rel = relBase ? `${relBase}/${name}` : name;
    const childLst = lstatSync(full);
    if (childLst.isSymbolicLink()) {
      throw new Error(`Symlink not permitted inside plugins/dsaf/: ${rel}`);
    }
    if (childLst.isDirectory()) {
      dirs.add(rel);
      listActualPluginFiles(full, rel, out, dirs);
    } else if (childLst.isFile()) {
      out.set(rel, readFileSync(full));
    }
  }
  return { files: out, dirs };
}

function checkInSync() {
  const { marketplaceBuf, pluginFiles } = buildExpectedArtifacts();
  const problems = [];

  const marketplacePath = join(MARKETPLACE_DIR, "marketplace.json");
  if (!existsSync(marketplacePath)) {
    problems.push("missing .claude-plugin/marketplace.json");
  } else {
    const st = lstatSync(marketplacePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      problems.push(".claude-plugin/marketplace.json must be a regular file");
    } else if (Buffer.compare(readFileSync(marketplacePath), marketplaceBuf) !== 0) {
      problems.push(".claude-plugin/marketplace.json is out of sync with package.json");
    }
  }

  const expectedDirs = new Set();
  for (const rel of pluginFiles.keys()) {
    const segs = rel.split("/");
    for (let i = 1; i < segs.length; i++) {
      expectedDirs.add(segs.slice(0, i).join("/"));
    }
  }
  const { files: actualFiles, dirs: actualDirs } = listActualPluginFiles(PLUGIN_DIR);
  for (const [rel, expected] of pluginFiles) {
    const actualBuf = actualFiles.get(rel);
    if (!actualBuf) {
      problems.push(`missing plugins/dsaf/${rel}`);
    } else if (Buffer.compare(actualBuf, expected.buf) !== 0) {
      problems.push(`drifted plugins/dsaf/${rel}`);
    }
  }
  for (const rel of actualFiles.keys()) {
    if (!pluginFiles.has(rel)) {
      problems.push(`stale file plugins/dsaf/${rel}`);
    }
  }
  for (const dirRel of actualDirs) {
    if (!expectedDirs.has(dirRel)) {
      problems.push(`unexpected directory plugins/dsaf/${dirRel}/`);
    }
  }

  if (problems.length > 0) {
    console.error(`ERROR: Claude plugin bundle is out of sync (${problems.length} issue(s)):`);
    for (const p of problems.slice(0, 20)) console.error(`  - ${p}`);
    if (problems.length > 20) console.error(`  ... and ${problems.length - 20} more`);
    console.error("Run: node scripts/sync-claude-plugin.mjs");
    process.exit(1);
  }
  console.log(`CLAUDE_PLUGIN_SYNC_OK (${pluginFiles.size} plugin files + .claude-plugin/marketplace.json)`);
}

function writeSync() {
  const { marketplaceBuf, pluginFiles } = buildExpectedArtifacts();
  const assertNotSymlink = (targetPath, label) => {
    try {
      if (lstatSync(targetPath).isSymbolicLink()) {
        throw new Error(`Refusing to write through symlink at ${label}: ${relative(REPO_ROOT, targetPath)}`);
      }
    } catch (err) {
      if (err && err.code !== "ENOENT") throw err;
    }
  };
  assertNotSymlink(MARKETPLACE_DIR, ".claude-plugin");
  const marketplaceJsonPath = join(MARKETPLACE_DIR, "marketplace.json");
  assertNotSymlink(marketplaceJsonPath, ".claude-plugin/marketplace.json");
  assertNotSymlink(dirname(PLUGIN_DIR), "plugins");
  assertNotSymlink(PLUGIN_DIR, "plugins/dsaf");

  mkdirSync(MARKETPLACE_DIR, { recursive: true });
  writeFileSync(marketplaceJsonPath, marketplaceBuf);

  if (existsSync(PLUGIN_DIR)) {
    rmSync(PLUGIN_DIR, { recursive: true, force: true });
  }
  for (const [rel, entry] of pluginFiles) {
    const dest = join(PLUGIN_DIR, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, entry.buf, { mode: entry.mode });
  }
  console.log(`SYNCED_CLAUDE_PLUGIN (${pluginFiles.size} files in plugins/dsaf/ + .claude-plugin/marketplace.json)`);
}

function main() {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        check: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  if (values.help) {
    console.log("Usage: node scripts/sync-claude-plugin.mjs [--check] [--help]");
    process.exit(0);
  }
  if (positionals.length > 0) {
    console.error(`Error: unexpected argument '${positionals[0]}'.`);
    process.exit(2);
  }

  try {
    if (values.check) checkInSync();
    else writeSync();
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

function canonScriptPath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

if (process.argv[1] && canonScriptPath(process.argv[1]) === canonScriptPath(fileURLToPath(import.meta.url))) {
  main();
}
