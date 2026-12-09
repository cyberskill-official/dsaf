# DSAF

[![Website](https://img.shields.io/badge/site-dsaf.cyberskill.world-14243D)](https://dsaf.cyberskill.world/)
[![CI](https://github.com/cyberskill-official/dsaf/actions/workflows/ci.yml/badge.svg)](https://github.com/cyberskill-official/dsaf/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@cyberskill/dsaf)](https://www.npmjs.com/package/@cyberskill/dsaf)
[![Release](https://img.shields.io/github/v/release/cyberskill-official/dsaf)](https://github.com/cyberskill-official/dsaf/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](package.json)

DSAF is a command-line tool that audits a web front end for accessibility failures, keyboard focus bugs, dark-mode contrast failures, layout clipping and design token drift. You can run it in a terminal, inside an AI coding agent (as a skill and an MCP server), or on GitHub pull requests.

It has no npm dependencies and needs Node 20 or later. The static checks run on source files with Node alone. The browser checks (`dsaf runtime`, `--url`) use Playwright when your project has it installed. This version, `v2026.12.4`, has 141 rules ([rule reference](docs/rules-reference.md)) and 31 commands (`dsaf help`).

See it before you install it: [website](https://dsaf.cyberskill.world/), [sample audit report](https://dsaf.cyberskill.world/demo/sample-report.html), [preview shell demo](https://dsaf.cyberskill.world/demo/preview-shell.html).

## Quick start

### Check a project

```bash
npx @cyberskill/dsaf check .
# Or pass a path directly:
npx @cyberskill/dsaf ./apps/web
```

The summary prints the verdict (`PASS` or `FAIL`), the number of Floor (blocking) and Reflex (warning) findings, a `Files:` line with how many files were analysed, and the top findings. The exit code is `0` when the gate passed and `1` when it failed. `2` and `3` mean the run itself had a problem ([exit codes](#exit-codes-and-coverage)). Add `--json` for the full result.

To write an offline HTML report with Findings, Persona Matrix, and Tokens & Telemetry tabs:

```bash
npx @cyberskill/dsaf audit . --html audit-output/report.html --out ./audit-output
```

`--out <dir>` writes `audit-summary.json`, `audit-summary.md`, `recon.json` and `tokens.json`, plus `runtime.json`, `figma-diff.json` / `.md` and `audit-diff.md` when those phases ran. Keep the HTML report inside that directory: `audit-output/` is excluded from later runs, while an `.html` file left elsewhere in the project is scanned like any other page.

### Use it from an AI coding agent

Install via the **Claude plugin marketplace** (standalone or via the unified CyberSkill marketplace):

```text
/plugin install dsaf --marketplace cyberskill-official/dsaf
# Or via the unified CyberSkill plugins hub (dsaf + umlimator):
/plugin install dsaf --marketplace cyberskill-official/plugins
```

For Claude.ai, Claude Desktop, or Claude Team without CLI access, download `dsaf-v*.plugin` (or `-plugin.zip`) from [GitHub Releases](https://github.com/cyberskill-official/dsaf/releases) and import it via **Plugins → Add plugins → Upload a file**.

Or configure the CLI skill and 16-tool stdio MCP server across Claude, Cursor, Codex, Antigravity, or generic `.agents` clients:

```bash
npx @cyberskill/dsaf setup --agent claude
# Or configure all supported clients at once:
npx @cyberskill/dsaf setup --agent all --scope user
```

`dsaf setup` installs the `dsaf` skill into Claude, Cursor, Codex, Antigravity, or generic `.agents` clients. It also adds the MCP server (`dsaf mcp`, 16 tools, stdio) to the MCP config of Claude, Cursor, Codex and Antigravity. The MCP tools do not write to project files unless `dsaf_audit` receives `outDir`. `dsaf_doctor` caches the npm version lookup in `~/.dsaf/update-check.json` unless it is called with `offline: true` or `DSAF_NO_UPDATE_CHECK=1` is set.

Generated project-scope MCP, hook and CI configs pin the exact installed version (`@cyberskill/dsaf@2026.12.4`), and `dsaf update` moves the pin. The user-scope MCP entry, which is the default for `dsaf setup`, points at the installed `bin/dsaf.mjs` by absolute path, so the project an agent is opened in cannot choose the code that runs. Pass `--track-latest` to `setup`, `mcp install` or `hook install` to follow the registry instead. See [network and privacy](docs/network-and-privacy.md).

### Fix findings

```bash
# Preview or apply safe Floor CSS/a11y fixes
npx @cyberskill/dsaf fix src --dry-run
npx @cyberskill/dsaf fix src --apply --backup
```

### Gate pull requests

```yaml
# .github/workflows/dsaf-gate.yml as `dsaf setup --with-ci` writes it: pinned to the installed version.
# `--track-latest` writes the floating @v2026 instead, which follows every stable release of that year, including behaviour changes.
name: DSAF Gate
on:
  pull_request:
  push:
    branches: [main]
permissions:
  contents: read
  security-events: write
  pull-requests: write
jobs:
  dsaf:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: cyberskill-official/dsaf@v2026.12.4
        with:
          target: .
          fail-on-floor: "true"
          upload-sarif: "true"
```

The action also comments on the pull request (`comment-pr`, on by default). [CI recipes](docs/ci-recipes.md) lists every input and has the plain-CLI variant and examples for GitLab CI, Azure DevOps and Jenkins.

### Keep it up to date

Interactive commands look up the latest npm version at most once per 24 hours (cached in `~/.dsaf/update-check.json`) and print a notice when a newer one exists. The lookup never blocks or fails a run. It is skipped when `CI` is set, with `--json` / `--sarif`, in `dsaf mcp` and `dsaf hook`, and when `DSAF_NO_UPDATE_CHECK=1` or `DSAF_OFFLINE=1` is set. `dsaf doctor` reports an outdated CLI.

`dsaf update` refreshes installed skills, `.dsaf/personas.json`, `.dsaf-guardrails/`, version-pinned workflows, and pinned MCP and hook configs. It leaves `.dsaf/personas.custom.json` and floating `@v2026` pins as they are. In CI, `dsaf update --check --fail-if-outdated` fails when the repository is behind.

For a weekly update pull request, run `dsaf setup --with-ci --with-auto-update`. It writes `.github/workflows/dsaf-gate.yml` and `.github/workflows/dsaf-auto-update.yml`. The second is the one generated file that follows the registry: once a week it runs `npx -y @cyberskill/dsaf@latest update . --all-agents` and opens or updates a pull request with `gh`. Dependabot or Renovate can track the `cyberskill-official/dsaf@v2026.12.4` pin instead.

## Documentation

- [Rule reference](docs/rules-reference.md): every rule with its basis, success criteria, examples and how to configure or waive it
- [Configuration](docs/configuration.md): `dsaf.config.json` keys, `extends`, `locked`, precedence with flags and environment
- [Exit codes](docs/exit-codes.md) and [CI recipes](docs/ci-recipes.md): GitHub Actions, GitLab CI, Azure DevOps, Jenkins
- [Network and privacy](docs/network-and-privacy.md): every network access, how to turn it off, what is written outside the repository
- [JSON Schemas](docs/schemas.md) for every versioned output, the [Node API](docs/api.md), and [writing a rule](docs/writing-a-rule.md)
- [Releasing](docs/releasing.md): pre-release train, tags, the floating `v2026` tag, rollback
- [Release notes](RELEASE_NOTES.md)

## How it compares

The repository has a harness that runs DSAF and seven other accessibility tools on the same 78 pages, in the same browser, with one scoring rule. The pages are 21 pages with defects that need a rendered page (keyboard traps, clipping at 200% zoom, broken WAI-ARIA keyboard patterns and similar) with 10 clean controls, and 47 official W3C ACT test cases (24 failing, 23 passing). 45 pages have a labelled defect and 33 have none.

| Tool | Defects found (of 45) | Reports on pages without a defect (of 33) | F1 |
|---|---|---|---|
| DSAF | 44 | 12 | 0.871 |
| pa11y 10.0.0 | 30 | 16 | 0.659 |
| axe-core 4.14.1 | 25 | 7 | 0.649 |
| Lighthouse 13.7.0 (accessibility), 11 pages not scored | 19 | 3 | 0.613 |
| Siteimprove Alfa 0.121.0 | 21 | 8 | 0.568 |
| QualWeb 0.9.5 | 20 | 6 | 0.563 |
| HTML_CodeSniffer 2.5.1, 1 page not scored | 21 | 12 | 0.538 |
| IBM accessibility-checker 4.0.35 | 24 | 23 | 0.522 |

DSAF finds the most defects and has the highest F1 over all 78 pages. On the 47 ACT pages alone it is fourth of eight by F1, and four tools report on fewer clean pages. The 21 defect pages were written around the rules DSAF has, and the DSAF project wrote the harness and chose the ACT rules. [The full comparison](benchmarks/accuracy/COMPARISON.md) has every table, the method and the limits, and [benchmarks/comparison/](benchmarks/comparison/) has the commands to repeat the run. The results of DSAF on the 1,195 official W3C ACT test cases with its static checker are in the [scorecard](benchmarks/accuracy/SCORECARD.md).

## What it checks

DSAF detects what kind of project it is looking at and chooses its checks to match. `dsaf recon <dir-or-url>` prints the detected mode.

| Mode | Detected when | Main checks |
|---|---|---|
| `Mode S`, a design system | The project has DTCG `tokens/*.json`, Storybook, a `DESIGN.md`, or design-system package exports | W3C DTCG token validation; a light, dark and `light-dark()` contrast matrix by role; a CSS census; story coverage (`storyCoveragePct`, `missingStories[]`) and a `deprecatedProps` census from `dsaf adoption`; a `DESIGN.md` audit; Storybook stories audited once they have rendered; 5 zero-tolerance browser probes; WCAG 2.2 behavioural and WAI-ARIA probes; visual craft checks and the AI-slop score; a 2, 3 or 4-way diff between Figma, tokens, shipped CSS and `DESIGN.md` |
| `Mode C`, a product built on a design system | The app consumes an internal or external design-system package | Token compliance %; scale-aware drift (`exact`, `near`, `novel`); a CSS census; design-system adoption % from `dsaf adoption`, weighted by opportunity and measured against raw `<button>`, `<input>`, `<select>`, `<textarea>`, `<dialog>` and `<table>`; a census of `{...props}` spreads, overrides and `deprecatedProps`; hardcoded, arbitrary, spectral and dark-variant drift; `!important` overrides; live verification against `--brand <DESIGN.md>`; consistency across pages (`--routes`); live `N-of-1` clusters; a focus check with `--ds-css` |
| `Mode P`, a product without a design system | A web or mobile app or prototype with custom CSS or Tailwind | Accessibility (WCAG 2.2 AA with DR2 suppression, `2.4.11`, `2.5.3`, `2.5.2`, `forced-colors`, APCA-W3 `Lc`); `44x44` mobile targets; header, table and badge clipping; an inventory of raw HTML interactive elements; deterministic visual craft checks and an advisory `0..100` AI-slop score; Dual-Track drafts and a contrast-verified `DESIGN.md` (`guardrails --design-md`) |

### Exit codes and coverage

| Exit | Meaning |
|---|---|
| `0` | Gate passed. Read the `Files:` line (or `files` in `--json`): `no_files` and `partial` are reported, not failed, unless you pass `--fail-on-unanalysed`. |
| `1` | Gate failed: a Floor finding, a runtime / regression / `--fail-on-new` failure, or unanalysed files under `--fail-on-unanalysed`. |
| `2` | Usage, configuration or input error (unknown flag, missing target, unreadable input, unwritable output, invalid token file). |
| `3` | The tool could not finish: an in-scope file could not be analysed, an internal error, or a worker that died. Never treat this as a pass. Set `DSAF_DEBUG=1` for a stack trace. |

Every run reports `files: { discovered, analysed, excluded[], skipped[{path, reason}], failed[{path, reason}] }` with exact `excludedCount`, `skippedCount` and `failedCount` (the lists stop at 200 entries). A file is skipped, with a reason, when it:

- is larger than the size limit (default 1 MB; set it with `maxFileSize` in `dsaf.config.json`, the `DSAF_MAX_FILE_BYTES` environment variable, or `--max-file-size <bytes>` on `dsaf hook check`);
- exceeds the per-file time budget (10 s, `DSAF_FILE_TIMEOUT_MS`);
- is binary;
- uses a UI file type DSAF does not parse (`.less`, `.sass`, `.styl`, `.pcss`, `.mdx`, `.hbs`, `.erb`, `.php`, `.twig`, `.cshtml`, `.razor`, `.xhtml`).

UTF-16 sources are decoded. Set `SOURCE_DATE_EPOCH` for byte-identical JSON output.

Attribute values that only exist at runtime (`aria-label={props.label}`) are not judged: the run prints an `Unknown values:` line and `unknownValues: { count, byRule }` in `--json` ([details](docs/exit-codes.md)). Constants in the same file or behind a relative import are followed.

### Scale, report and policy flags

| Flag | Commands | What it does |
|---|---|---|
| `--fail-on <floor\|reflex\|finish\|none>` | `check`, `audit`, `hook check`, `tokens`, `runtime` | Sets the gate: exit 1 when a finding at that tier or a more severe one is active (default `floor`; `tokens` defaults to `none`). |
| `--profile <name>`, `--rule-set <version>` | `check`, `audit`, `hook check`, `runtime`, `baseline write`, `baseline prune` | Which findings may fail the gate, see [gate profiles](#gate-profiles). A baseline records the profile and rule set it was written under. |
| `--config <file>` | `check`, `audit`, `hook check` | Use this `dsaf.config.json` instead of searching for one. |
| `--fail-on-unanalysed` | `check`, `audit`, `hook check` | Exit 1 when no file was analysed or a file was skipped. |
| `--jobs <n\|auto>` | `check`, `audit`, `hook check` | Run the per-file phases (static rules and token drift) in worker threads (default 1; `auto` is the number of cores minus one). Same output as the sequential run. Each worker heap is capped at 1536 MB; if a worker runs out, that phase is redone sequentially. |
| `--findings-ndjson <file>` | `check`, `audit` | Complete finding list, one JSON object per line. |
| `--max-findings-in-summary <n>` | `check`, `audit` | Cap on findings in JSON summaries (default 1000, `0` = no cap); beyond it the summary carries `truncated`. |
| `--changed <git-ref>` | `hook check` | Only files changed since the ref. On `check` / `audit`, `--changed <baseRef>` does something else: every file is still analysed, the diff against the ref is classified (`logic-only`, `appearance-only`, `interaction-affecting`) and reported. |
| `--cache`, `--cache-dir <dir>` | `hook check`, `check`, `audit` | Reuse per-file results from `.dsaf/cache` (add it to `.gitignore`), or from the directory given with `--cache-dir`. In `check` / `audit` only the per-file phase is cached. |
| `--fail-on-unused-ignores` | `check`, `audit`, `hook check` | Exit 1 when a `dsaf-ignore` comment suppresses nothing. `--report-unused-ignores` lists them without failing. |
| `--max-file-size <bytes>` | `hook check` | Size above which a file is skipped (default 1000000, `0` = no limit). |
| `--junit`, `--gitlab-codequality`, `--metrics`, `--wcag-summary <file>` | `check`, `audit` | JUnit XML, GitLab Code Quality JSON, `dsaf-metrics/1`, and a per-success-criterion WCAG summary (not a conformance claim). |
| `--sarif-max-results <n>` | `check`, `audit`, `hook check`, `tokens` | SARIF result cap (default 5000, `0` = no cap) with a truncation notice. |
| `--actions <file.json>` | `runtime` | Audit named page states reached by declared steps (`click`, `hover`, `focus`, `fill`, `press`, `waitFor`, `expect`; no scripts); findings carry `action:<name>`. A state that cannot be reached is advice by default; `--fail-on-unreachable-action` makes it fail the page. |
| `--concurrency <n>` | `runtime` | Audit up to `n` pages at the same time (default 1; always 1 with `--cdp` or `--lighthouse`). |
| `--no-sandbox` (or `DSAF_NO_SANDBOX=1`) | `runtime`, `inspect` | Start Chromium without its OS sandbox. Needed in containers and CI jobs that run as root; the launch error says so. |
| `--same-origin-only` | `runtime`, `inspect` | Also block navigation away from the origin the page landed on. Navigation to `file:`, `data:` and other non-web schemes is always blocked, and popups are closed. |
| `--shard <i/n>` | `runtime` | With `--storybook`: audit part `i` of `n` of the stories. The split is by sorted story id, so the shards are disjoint and together cover the list. The list is the first `--max-stories` stories (default 8), so raise `--max-stories` to cover a whole Storybook. |
| `--json` | `guardrails` | Print `dsaf-guardrails/1` JSON with the paths of the generated files. |

Waivers with an owner and an expiry live in `.dsaf/waivers.json` ([format](docs/configuration.md#waivers)). `dsaf waivers list` prints every entry as `active`, `expiring` or `expired`; `--expiring` keeps the entries that have expired or expire within `--days <n>` (default 30).

Every JSON output carries a `schema` field with a published JSON Schema in `schemas/` ([`docs/schemas.md`](docs/schemas.md)). To call DSAF from Node (`import { check } from "@cyberskill/dsaf"`), see [`docs/api.md`](docs/api.md).

### Gate profiles

`--profile` (or `DSAF_PROFILE`) decides which findings may fail the gate. Findings that do not gate are still reported, at Reflex, with `demotedBy`.

| Profile | Blocks the gate on |
|---|---|
| `wcag22-aa` (default) | WCAG 2.2 Level A/AA failures, plus tool-integrity rules (rejected waivers, regressions) |
| `wcag21-aa` | the same, without the criteria that are new in WCAG 2.2 |
| `design-system` | `wcag22-aa` plus design-system and engineering rules |
| `strict` | every Floor rule and axe best-practice rules |

### Policy file

`dsaf.config.json` holds the policy for a repository. DSAF uses the nearest one from the target up to the repository root (never above it), and `--config <file>` overrides the search.

```json
{
  "extends": "@your-org/dsaf-policy",
  "profile": "wcag22-aa",
  "ruleSet": "2026.12",
  "rules": { "dsaf/hardcoded-color": "error", "dsaf/craft-tiny-text": "off" },
  "ignores": ["legacy/**", "**/*.generated.css"],
  "failOnUnanalysed": true,
  "locked": ["profile", "dsaf/a11y-image-alt"]
}
```

`extends` takes a relative path or an installed package that ships a `dsaf.config.json`. `rules` sets a rule to `off`, `warn` or `error`. Names in `locked` cannot be changed by a config that extends this one (a locked rule can be raised, never lowered), and a locked `profile` cannot be overridden by `--profile`. An unknown key, an unresolved `extends` or a broken lock is exit `2`.

When a config applies, the JSON result of `check`, `audit` and `hook check` carries `config: { path, hash }`, so an auditor can tell which policy produced it. `dsaf config <dir>` prints the effective policy. [Configuration](docs/configuration.md) describes every key.

### Compatibility

`--rule-set <version>` (for example `--rule-set 2026.12`) pins the gate to the rules that existed in that version. Findings of newer rules are reported at Finish and never fail the build, so upgrading DSAF cannot turn a green build red until you move the pin.

New gate rules ship as `maturity: experimental` (non-gating) for one release before they may block. A release that changes the default gate says so under "Behaviour change" in the release notes. The floating Action tag `@v2026` follows the latest stable release. For a reproducible gate, pin `@v2026.x.y` or a commit SHA.

Each rule states its `basis` and success criteria in the [rule reference](docs/rules-reference.md). Accuracy against the W3C ACT test cases is measured in [`benchmarks/accuracy/SCORECARD.md`](benchmarks/accuracy/SCORECARD.md) and checked in CI.

## Commands

There are 31 commands, plus `dsaf version` and `dsaf help`. `dsaf <command> --help` prints the flags of a command, and `dsaf manifest --json` prints the same list for tools.

| Command | What it does |
|---|---|
| `dsaf check [path]` | Fast summary check. It is `dsaf audit --compact` and takes the same flags (`--profile`, `--rule-set`, `--config`, `--fail-on`, `--jobs`, `--cache`, `--changed <baseRef>`, `--finding-baseline`, `--scope-new`, `--fail-on-new`, `--fail-on-unanalysed`, `--fail-on-unused-ignores`, `--fail-on-soft-skip`, `--cross-os-ratchet`, `--json`, `--format dense`). |
| `dsaf audit <target>` | The full read-only pipeline, with reports (`--html`, `--sarif`, `--junit`, `--gitlab-codequality`, `--metrics`, `--wcag-summary`, `--findings-ndjson`, `--format markdown\|json\|sarif\|dense`, `--out`), optional inputs (`--url`, `--figma`, `--design-md`, `--rtl`) and every `check` flag. |
| `dsaf fix <target>` | Preview (`--dry-run`) or apply (`--apply --backup`) safe Floor fixes, interactive CSS/Tailwind patches and `DESIGN.md` section-order patches. |
| `dsaf setup [target]` | Install the skill and the MCP config in one step (`--agent`, `--scope`, `--with-hook`, `--with-ci`, `--with-auto-update`, `--track-latest`, `--dry-run`). |
| `dsaf update` / `dsaf upgrade [target]` | Check (`--check`, `--fail-if-outdated`) or refresh skills, personas, guardrails, workflows and MCP configs. |
| `dsaf hook check <file-or-dir>` / `hook stdin` / `hook install` | Run the static rules on files or a directory (`--tier`, `--changed <git-ref>`, `--jobs`, `--cache`, `--max-file-size`, `--profile`, `--rule-set`, `--config`, `--fail-on`, `--sarif`, `--json`, `--format dense`); check an edit as an agent makes it; install the hook. |
| `dsaf baseline write [dir]` / `baseline prune [dir]` | Write a `dsaf-finding-baseline/2` finding baseline (`--out`, or `--write-baseline` with `--findings`). Entries are keyed by rule and normalised source snippet, so they survive reformatting, renames and moves; `dsaf-baseline/1` files are still read. Writing over a baseline never adds findings without `--allow-increase`. `--profile` / `--rule-set` record the gate the baseline was written under, and a later diff under another gate warns once. `dsaf baseline prune --finding-baseline <file>` drops resolved entries. |
| `dsaf diff` | Compare two audit results (`--baseline <old.json> --current <new.json>`) or a findings file against a baseline (`--finding-baseline`, `--findings`, `--fail-on-new`). This is the regression gate. |
| `dsaf waivers list [dir] [--expiring] [--days <n>] [--json]` | List `.dsaf/waivers.json` entries as `active`, `expiring` or `expired` (`dsaf-waivers-list/1`). |
| `dsaf config [dir]` | Print the resolved `dsaf.config.json` (after `extends` and `locked`) with its path and hash, or `null` when there is none. Exit 2 on an invalid policy. |
| `dsaf runtime <target-or-url>` | Audit rendered pages with Playwright and `axe-core`: browser probes, WCAG 2.2 behavioural and WAI-ARIA probes, visual craft checks, APCA, a keyboard map and `44px` targets. Options include `--actions`, `--fail-on-unreachable-action`, `--storybook`, `--max-stories`, `--shard`, `--concurrency`, `--profile`, `--rule-set`, `--fail-on`, `--browser webkit`, `--brand <DESIGN.md>`, `--mask`, `--routes`, `--lighthouse` and `--cdp`. |
| `dsaf inspect [url] --selector <sel>` | Inspect one live element: box model, typography, WCAG and APCA contrast, CSS custom properties and ARIA state (`dsaf-inspect/1`). |
| `dsaf tokens <dir-or-file>` | Validate W3C DTCG tokens, check light/dark parity and CSS/Tailwind drift (`--fail-on`, `--sarif`, `--format json\|sarif\|dense`, `--export dtcg\|css\|tailwind-v4\|ios-swift\|android-xml`). |
| `dsaf design-md <file-or-dir>` | Validate a `DESIGN.md` (Schema A/B and interleaved YAML), `export` it (DTCG, CSS, Tailwind v4), `diff` two versions, fix section order (`--fix-order`), resolve external `#anchor` refs, and check WCAG, APCA and CVD contrast. |
| `dsaf figma-diff` | Diff what was designed, defined and shipped, and the `DESIGN.md`, across 2, 3 or 4 sources (`--tokens`, `--figma`, `--runtime`, `--design-md`, `--auto-design-md`). |
| `dsaf craft-slop [snapshot.json]` | Visual craft checks (concentric radius, control rhythm) and the advisory AI-slop score on a runtime snapshot (`--brand <DESIGN.md>`). |
| `dsaf adoption <target>` | Design-system component adoption %, weighted by opportunity; raw HTML element detection; a census of `{...props}` spreads and overrides; `deprecatedProps`; and `storyCoveragePct` in Mode S. |
| `dsaf personas [target]` | Generate the Persona Matrix from signals in the project and merge `.dsaf/personas.custom.json`. |
| `dsaf recon <dir-or-url>` | Read-only detection of the mode (S, C or P) and the Surface Mode. |
| `dsaf classify-diff` | Classify a unified git diff (`--base <ref>` / `--diff <file>`) as `"logic-only"`, `"appearance-only"` or `"interaction-affecting"`. |
| `dsaf rules --for <paths> \| --diff <baseRef>` | The rules, token guidance and `DESIGN.md` constraints that apply to the touched paths (`dsaf-rules-for/1`, `--format dense`). |
| `dsaf ds-manifest [target]` | A machine-readable design-system contract (`dsaf-ds-manifest/1`) covering topology, tokens, `DESIGN.md`, components and guardrails. It does not score anything. |
| `dsaf manifest [--json]` | The CLI command list and the schemas of the 16 MCP tools, from one source. |
| `dsaf guardrails [target]` | Generate the CI check script, the regression-gate workflow and the agent rules file (`--out <dir>`, `--stack`, `--mode`, `--design-md`, `--llms-txt`, `--llms-full`, `--plugin`, `--json`). |
| `dsaf scorecard --input <file>` | Deterministic weighted scorecard and blocker calculator (`--strict-na`). |
| `dsaf mcp` / `dsaf mcp install` | Run the stdio MCP server (16 tools), or write the client MCP config. |
| `dsaf doctor [dir]` | A 10-point read-only diagnostic: CLI and guardrail parity, tokens and docs, hooks, CI, runtime dependencies, waivers, SHA-256 `receipt_drift` / `artifact_provenance`, `manifest_coverage` and npm freshness (`--offline`). |
| `dsaf install-skill` / `integrity` / `verify` | Install the skill packages, run the skill self-tests, or run the repository parity and startup-budget gate (`verify` works in a clone of this repository only). |
| `dsaf version` / `dsaf help` | Print the installed CLI version or the command reference. |

## Preview shell and HTML report

![DSAF preview shell comparing Before, Track A and Track B](docs/public/assets/preview-shell-showcase.png)

The preview shell ([preview-shell.html](docs/public/demo/preview-shell.html)) shows `Before`, `Track A` (a minimal safe patch) and `Track B` (a North-Star layout) side by side. Each is rendered in `@container` responsive frames (`1440px`, `768px`, `390px`), in light and dark mode, in 4 UI states, with design review pins.

`dsaf audit --html` writes a self-contained report ([sample](docs/public/demo/sample-report.html)) that maps every Floor and Reflex defect to the user personas it affects (`dsaf personas`).

## Development

The npm package (`package.json#files`) contains only `bin/`, `skill/`, `schemas/`, `README.md`, `RELEASE_NOTES.md` and `LICENSE`. `docs/`, `scripts/`, `benchmarks/`, `fixtures/`, `examples/` and `tests/` are in the repository only, so the links to `docs/` in this file work on GitHub and not inside `node_modules`.

To run the full test suite (about two minutes, Node 20 or later, no install step) and the optional offline Vibe Evals from a clone:

```bash
git clone https://github.com/cyberskill-official/dsaf.git
cd dsaf
npm test
node benchmarks/vibe-evals/evaluate.mjs --self-test
```

## License

[MIT](LICENSE). Copyright (c) 2026 CyberSkill.
