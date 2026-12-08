# Getting started

DSAF is a command-line tool that audits a web front end for accessibility failures, keyboard focus bugs, dark-mode contrast failures, layout clipping and design token drift. You can run it in a terminal, inside an AI coding agent (as a skill and an MCP server), or on GitHub pull requests.

## Install

It has no npm dependencies and needs Node 20 or later. Run it with `npx`:

```bash
npx @cyberskill/dsaf check .
```

The static checks run on source files with Node alone. The browser checks (`dsaf runtime`, `--url`) use Playwright when your project has it installed. This version has 141 rules ([rule reference](rules-reference.md)) and 31 commands (`dsaf help`).

## Check a project

```bash
npx @cyberskill/dsaf check .
# Or pass a path directly:
npx @cyberskill/dsaf ./apps/web
```

To write an offline HTML report with Findings, Persona Matrix, and Tokens & Telemetry tabs:

```bash
npx @cyberskill/dsaf audit . --html audit-output/report.html --out ./audit-output
```

`--out <dir>` writes `audit-summary.json`, `audit-summary.md`, `recon.json` and `tokens.json`, plus `runtime.json`, `figma-diff.json` / `.md` and `audit-diff.md` when those phases ran. Keep the HTML report inside that directory: `audit-output/` is excluded from later runs, while an `.html` file left elsewhere in the project is scanned like any other page.

## Read the result

The summary prints the verdict (`PASS` or `FAIL`), the number of Floor (blocking) and Reflex (warning) findings, a `Files:` line with how many files were analysed, and the top findings. Add `--json` for the full result.

| Exit | Meaning |
|---|---|
| `0` | Gate passed. Read the `Files:` line (or `files` in `--json`): `no_files` and `partial` are reported, not failed, unless you pass `--fail-on-unanalysed`. |
| `1` | Gate failed: a Floor finding, a runtime / regression / `--fail-on-new` failure, or unanalysed files under `--fail-on-unanalysed`. |
| `2` | Usage, configuration or input error (unknown flag, missing target, unreadable input, unwritable output, invalid token file). |
| `3` | The tool could not finish: an in-scope file could not be analysed, an internal error, or a worker that died. Never treat this as a pass. Set `DSAF_DEBUG=1` for a stack trace. |

[Exit codes](exit-codes.md) has every case, and the [rule reference](rules-reference.md) describes each rule with its fix.

## Use it from an AI coding agent

```bash
npx @cyberskill/dsaf setup --agent claude
# Or configure all supported clients at once:
npx @cyberskill/dsaf setup --agent all --scope user
```

`dsaf setup` installs the `dsaf` skill into Claude, Cursor, Codex, Antigravity, or generic `.agents` clients. It also adds the MCP server (`dsaf mcp`, 16 tools, stdio) to the MCP config of Claude, Cursor, Codex and Antigravity. The MCP tools do not write to project files unless `dsaf_audit` receives `outDir`. See [network and privacy](network-and-privacy.md).

## Fix findings

```bash
# Preview or apply safe Floor CSS/a11y fixes
npx @cyberskill/dsaf fix src --dry-run
npx @cyberskill/dsaf fix src --apply --backup
```

## Next steps

- [Configuration](configuration.md): `dsaf.config.json` keys, `extends`, `locked`, precedence with flags and environment
- [CI recipes](ci-recipes.md): GitHub Actions, GitLab CI, Azure DevOps, Jenkins
