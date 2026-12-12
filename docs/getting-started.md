# Getting Started

**DSAF (Design System Audit Framework)** audits web front ends across every layer of UI engineering: W3C Design Tokens, component adoption and overrides, `DESIGN.md` intent specifications, live accessibility, dark-mode contrast, layout resilience, and visual craft. Run it from your terminal, inside an AI coding agent over Model Context Protocol (MCP), or on pull requests in Continuous Integration.

## Prerequisites and installation

DSAF requires **Node.js 20 or later** and ships with **zero npm runtime dependencies**. Run it immediately without installing packages globally:

```bash
npx @cyberskill/dsaf check .
```

Static checks analyze source code and stylesheets using Node.js alone. Browser verification commands (`dsaf runtime`, `dsaf inspect`, and `--url` / `--storybook` flags) use Playwright when present in your environment ([Browser Verification](browser-verification.md)). Version `2026.12.5` includes **151 audit rules** ([Rule Reference](rules-reference.md)) and **31 commands** ([Command-Line Reference](cli-reference.md)).

## 1. Run a quick repository check

```bash
npx @cyberskill/dsaf check .
# Or pass a target directory directly:
npx @cyberskill/dsaf ./apps/web
```

DSAF automatically detects whether your repository is a standalone design system (**Design System Mode**), an application consuming a design system (**Conformance Mode**), or an application without a formal system (**Product Mode**) and selects relevant checks automatically.

## 2. Generate an offline HTML audit report

Write an interactive HTML dossier containing Findings, Persona Matrix impact, and Tokens & Telemetry tabs alongside machine-readable outputs:

```bash
npx @cyberskill/dsaf audit . --html audit-output/report.html --out ./audit-output
```

`--out <dir>` writes `audit-summary.json`, `audit-summary.md`, `recon.json`, and `tokens.json`, plus `runtime.json`, `figma-diff.json` / `.md`, and `audit-diff.md` when those phases execute.

::: tip Keep HTML reports inside `audit-output/`
`audit-output/` is excluded automatically from later scans. Writing an HTML report file outside that directory causes subsequent `dsaf check` or `dsaf audit` runs to scan the report itself as an application page.
:::

## 3. Read the verdict and exit codes

The terminal summary prints the gate verdict (`PASS` or `FAIL`), active blocking (`Floor`) and warning (`Reflex`) finding counts, a `Files:` coverage summary showing how many files were analyzed, and the top five findings with their messages. When more findings exist, the summary says how many are hidden and prints the `--format dense` command that lists them all. The `Next:` line suggests `dsaf fix --dry-run` only when a reported finding has an automatic fix, and otherwise points to the [rule reference](rules-reference.md). Pass `--json` for full structured output or `--format dense` for compact agent-ready text.

| Exit code | Meaning |
|---|---|
| `0` | Gate passed. Inspect `Files:` (or `files` in `--json`): `no_files` and `partial` statuses pass unless `--fail-on-unanalysed` is set. |
| `1` | Gate failed: an active `Floor` finding, runtime failure, regression, `--fail-on-new` match, or unanalyzed files under `--fail-on-unanalysed`. |
| `2` | Usage, configuration, or input error (unknown flag, missing target, invalid `dsaf.config.json` or `.dsaf/waivers.json`, unwritable output). |
| `3` | Incomplete execution: an in-scope file failed to read or analyze, a token JSON file failed to parse, or analysis crashed, exceeded nesting limits, or terminated a worker. Never treat exit `3` as a pass; set `DSAF_DEBUG=1` for stack traces. |

See [Exit Codes & Coverage](exit-codes.md) for every status rule and [Rule Reference](rules-reference.md) for rule-level fixes.

## 4. Connect to AI coding agents

### Claude Plugin Marketplace

Install via terminal CLI (auto-adds the marketplace):

```sh
# Standalone public plugin:
claude plugin install dsaf --marketplace cyberskill-official/dsaf

# Or CyberSkill internal unified hub (org members — installs cyberskill:dsaf and sibling skills):
claude plugin install cyberskill --marketplace cyberskill-official/plugins
```

*(In-session slash commands: run `/plugin marketplace add cyberskill-official/dsaf` then `/plugin install dsaf@dsaf`, or `/plugin marketplace add cyberskill-official/plugins` then `/plugin install cyberskill@cyberskill-plugins`.)*

For Claude.ai, Claude Desktop, or Claude Team without command-line access, download `dsaf-v*.plugin` (or `*-plugin.zip`) from [GitHub Releases](https://github.com/cyberskill-official/dsaf/releases) and upload it under **Plugins -> Add plugins -> Upload a file**.

### Configure skills and Model Context Protocol (`dsaf setup`)

```bash
npx @cyberskill/dsaf setup --agent claude
# Or configure Claude, Cursor, Codex, Antigravity, and .agents clients together:
npx @cyberskill/dsaf setup --agent all --scope user
```

`dsaf setup` installs the `dsaf` skill and registers the 16-tool stdio Model Context Protocol server (`dsaf mcp`). Model Context Protocol tools do not write files into your project unless `dsaf_audit` receives an explicit `outDir`. See [AI Coding Agents & MCP](ai-agents.md) and [Network and Privacy](network-and-privacy.md).

## 5. Apply safe automated fixes

```bash
# Preview deterministic Floor accessibility and stylesheet repairs
npx @cyberskill/dsaf fix src --dry-run

# Apply repairs with automatic file backups
npx @cyberskill/dsaf fix src --apply --backup
```

## Next steps

- [Core Concepts & Architecture](concepts.md): Audit modes, three-tier enforcement, scorecards, and Dual-Track previews
- [Design System & Token Auditing](design-system-auditing.md): W3C Design Tokens, `DESIGN.md`, Figma triangulation, and component adoption
- [Browser Verification & Visual Craft](browser-verification.md): Playwright verification, WCAG 2.2 probes, and visual craft checks
- [Configuration & Policy](configuration.md): `dsaf.config.json`, `extends`, `locked`, precedence, and `.dsaf/waivers.json`
- [Continuous Integration Recipes](ci-recipes.md): GitHub Actions, GitLab CI, Azure DevOps, and Jenkins pipelines
