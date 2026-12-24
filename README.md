<p align="center">
  <img src="docs/public/assets/plugin-icon.png" alt="DSAF — Design System Audit Framework emblem" width="72" height="72">
</p>

# DSAF — Design System Audit Framework

[![Website](https://img.shields.io/badge/docs-dsaf.cyberskill.world-14243D)](https://dsaf.cyberskill.world/)
[![CI](https://github.com/cyberskill-official/dsaf/actions/workflows/ci.yml/badge.svg)](https://github.com/cyberskill-official/dsaf/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@cyberskill/dsaf)](https://www.npmjs.com/package/@cyberskill/dsaf)
[![Release](https://img.shields.io/github/v/release/cyberskill-official/dsaf)](https://github.com/cyberskill-official/dsaf/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](package.json)
[![Buy Me a Coffee](https://img.shields.io/badge/Buy%20Me%20a%20Coffee-support-FFDD00?logo=buymeacoffee&logoColor=black)](https://buymeacoffee.com/cyberskill)

**DSAF** is the **Design System Audit Framework** — an end-to-end, zero-dependency framework for auditing design systems, design tokens, component adoption, visual craft, and live accessibility across web front ends. Run it directly from your terminal, inside AI coding agents as an agent skill and Model Context Protocol (MCP) server, or as an automated quality gate on pull requests.

Static analysis runs purely on source files using Node.js 20 or later with zero third-party npm runtime dependencies. Optional browser verification (`dsaf runtime`, `--url`, `--storybook`) uses Playwright and `axe-core` when present in your environment. Version `v2026.12.15` ships **174 audit rules** ([rule reference](docs/rules-reference.md)), **31 command-line interface commands** (`dsaf help`), **16 Model Context Protocol tools**, and **33 versioned JSON Schemas**.

Explore before installing: [Documentation Site](https://dsaf.cyberskill.world/) · [Sample HTML Audit Report](https://dsaf.cyberskill.world/demo/sample-report.html) · [Interactive Preview Shell Demo](https://dsaf.cyberskill.world/demo/preview-shell.html)

---

## Why a Design System Audit Framework?

Standalone linters catch isolated syntax errors while missing the structural failures that actually break design systems and user interfaces in production:

- **Token and specification drift:** Hardcoded colors, off-grid spacing, ad-hoc Tailwind arbitrary utilities, `!important` overrides, and divergence between Figma variables, W3C Design Tokens Community Group (DTCG) token files, `DESIGN.md` specifications, and shipped stylesheets.
- **Bypassed system components:** Product teams recreating raw `<button>`, `<input>`, `<select>`, `<dialog>`, and `<table>` elements instead of using design system primitives, or overriding component variants through inline styles and `className` clobbering.
- **Runtime accessibility and theme regressions:** Dark-mode contrast failures, missing visible keyboard focus indicators, disabled controls painted with hover styles, layout clipping at 200% zoom or `375px` mobile viewports, broken WAI-ARIA keyboard contracts, and overlapping sticky headers.
- **Unverified AI-generated user interfaces:** Generated components that look acceptable in static code review yet fail visual craft geometry, typography rhythm, or interactive focus safety on rendered screens.

DSAF unifies four pillars in one framework:

1. **Design Token and Contract Governance:** Validates W3C Design Tokens, light and dark theme parity, role-specific contrast pairs, `DESIGN.md` specifications, and up to 4-way design-to-code triangulation.
2. **Component Architecture and Adoption Telemetry:** Measures design system component adoption weighted by usage opportunity, property overrides, deprecated property usage, React Server Component barrel safety, and Storybook story coverage.
3. **Forensic Browser Verification and Visual Craft:** Audits live pages and Storybook stories in a real browser (Chromium by default, WebKit or Firefox with `--browser`) for Web Content Accessibility Guidelines (WCAG) 2.2 Level AA compliance, WAI-ARIA behavioral patterns, interactive action states, concentric radii, and control alignment.
4. **Three-Tier Policy Gates and Agent Guardrails:** Enforces blocking (`Floor`), reviewable (`Reflex`), and advisory (`Finish`) tiers via inherited `dsaf.config.json` policies, churn-proof baselines, cryptographic SHA-256 receipts, edit-time hooks, and installable design system agent plugins.

---

## Preview shell and HTML report

![DSAF Preview Shell comparing Before, Track A (Pragmatic), and Track B (North-Star) views](docs/public/assets/preview-shell-showcase.png)

- **Dual-Track Preview Shell ([live demo](https://dsaf.cyberskill.world/demo/preview-shell.html)):** Compares `Before`, `Track A` (minimal safe remediation), and `Track B` (full architectural upgrade) side by side inside a single offline HTML file. Every pane renders inside responsive CSS `@container` frames (`1440px`, `768px`, `390px`) across light and dark themes, four data states (`default`, `empty`, `stress`, `error`), and interactive finding pins.
- **Persona-Mapped HTML Report ([sample report](https://dsaf.cyberskill.world/demo/sample-report.html)):** Generated by `dsaf audit --html`, organizing Findings, Persona Matrix impact, and Tokens & Telemetry in a self-contained offline dashboard.

---

## What it checks: three adaptive audit modes

DSAF automatically inspects repository signals and selects the matching audit mode without manual boilerplate. Run `dsaf recon <directory-or-url>` to preview the detected topology and Surface Mode (`Persuade`, `Operate`, `Read`, or `Experience`).

| Audit mode | Detected when | Core framework checks |
|---|---|---|
| **Design System Mode (`Mode S`)** | The repository exports UI components or packages, W3C Design Tokens (`tokens/*.json`), Storybook stories, or a `DESIGN.md` specification | W3C Design Tokens validation; light, dark, and `light-dark()` contrast matrices by semantic role (including skeleton states and syntax punctuation); stylesheet proliferation census; Storybook story coverage (`storyCoveragePct`, `missingStories[]`) and `deprecatedProps` tracking; `DESIGN.md` specification audit; rendered Storybook verification; five zero-tolerance browser probes; WCAG 2.2 behavioral and WAI-ARIA keyboard probes; visual craft and advisory AI-slop scoring; 2-way, 3-way, or 4-way triangulation across Figma, tokens, shipped stylesheets, and `DESIGN.md` |
| **Conformance Mode (`Mode C`)** | An application consumes an internal or external design system package, token library, or structured theme contract | Token compliance percentage; scale-aware drift classification (`exact`, `near`, `novel`); stylesheet census; opportunity-weighted design system component adoption measured against native `<button>`, `<input>`, `<select>`, `<textarea>`, `<dialog>`, and `<table>` elements; `{...props}` spread, override, and `deprecatedProps` census; hardcoded, arbitrary, spectral palette, and dark-variant drift; `!important` overrides; live `--brand <DESIGN.md>` verification; multi-route visual consistency (`--routes`); inconsistent one-off component clusters (`N-of-1`); focus checks against external design system stylesheets (`--ds-css`) |
| **Product Mode (`Mode P`)** | A web application or prototype built with custom stylesheets or Tailwind CSS without a formal design system | Full WCAG 2.2 Level AA accessibility auditing (including independent-cue verification for Non-Text Contrast `1.4.11`, Focus Not Obscured `2.4.11`, Pointer Cancellation `2.5.2`, Label in Name `2.5.3`, and Windows High Contrast / `forced-colors`); `44x44` pixel mobile tap targets; header, table, and badge overflow clipping; native HTML interactive element inventory; deterministic visual craft checks and advisory `0..100` AI-slop score; Dual-Track preview drafts and contrast-verified starter `DESIGN.md` generation (`dsaf guardrails --design-md`) |

---

## Quick start

### 1. Audit a project directory

```bash
npx @cyberskill/dsaf check .
# Or pass a target directory directly:
npx @cyberskill/dsaf ./apps/web
```

`dsaf check` prints the gate verdict (`PASS` or `FAIL`; `PARTIAL` or `NO FILES` when files were left out; `INCOMPLETE` when a runtime target of `--url`, `--routes` or `--storybook` was not analysed; `audit-summary.md` then reads `Pipeline Status: INCOMPLETE`), active `Floor` (blocking) and `Reflex` (warning) finding counts, a `Files:` coverage summary, and the five highest-priority findings, each with its message (offending value and nearest token where there is one). When more findings exist it says how many are hidden and prints the `--format dense` command that lists them all, and it suggests `dsaf fix --dry-run` only when a reported finding has an automatic fix. Exit code `0` indicates the gate passed and `1` indicates a gate failure; `2` and `3` indicate input errors or incomplete analysis ([exit codes](#exit-codes-and-coverage)). Pass `--json` for full structured output or `--format dense` for compact agent-ready output.

To write an offline HTML report alongside structured JSON, Markdown, reconnaissance, and token outputs:

```bash
npx @cyberskill/dsaf audit . --html audit-output/report.html --out ./audit-output
```

Always keep generated HTML reports inside `audit-output/` (or pass `--out ./audit-output`): DSAF does not scan `audit-output/` on later runs (reports of an earlier run are listed as skipped, see [exit codes](docs/exit-codes.md)), whereas an HTML file saved at the repository root would be scanned as an application page on later runs.

### 2. Integrate with AI coding agents and Model Context Protocol

**Install via the Claude Plugin Marketplace** (standalone plugin or CyberSkill internal unified hub):

```sh
# Terminal CLI (1-line, auto-adds marketplace):
claude plugin install dsaf --marketplace cyberskill-official/dsaf

# Or CyberSkill internal unified hub (org members — installs cyberskill:dsaf and sibling skills):
claude plugin install cyberskill --marketplace cyberskill-official/plugins
```

*(In-session slash commands: run `/plugin marketplace add cyberskill-official/dsaf` then `/plugin install dsaf@dsaf`, or `/plugin marketplace add cyberskill-official/plugins` then `/plugin install cyberskill@cyberskill-plugins` for org members.)*

For Claude.ai, Claude Desktop, or Claude Team environments without command-line plugin support, download `dsaf-v*.plugin` (or `*-plugin.zip`) from [GitHub Releases](https://github.com/cyberskill-official/dsaf/releases) and import it via **Plugins -> Add plugins -> Upload a file**.

**Configure skills, hooks, and the 16-tool Model Context Protocol server** across Claude, Cursor, Codex, Antigravity, or generic `.agents` clients:

```bash
npx @cyberskill/dsaf setup --agent claude
# Or configure all supported clients at once:
npx @cyberskill/dsaf setup --agent all --scope user
```

- `dsaf setup` installs the `dsaf` skill and registers the stdio Model Context Protocol server (`dsaf mcp`, 16 tools) without overwriting unrelated client entries.
- Model Context Protocol tools never modify project files unless `dsaf_audit` receives an explicit `outDir`. (`dsaf_doctor` caches its npm version check in `~/.dsaf/update-check.json` unless `offline: true` or `DSAF_NO_UPDATE_CHECK=1` is set.)
- Project-scope Model Context Protocol, hook, and workflow configurations pin the exact installed version (`@cyberskill/dsaf@2026.12.15`), and `dsaf update` advances that pin. User-scope configurations (the default for `dsaf setup`) point directly to the installed `bin/dsaf.mjs` by absolute path so an untrusted repository cannot hijack which version runs. Pass `--track-latest` to `setup`, `mcp install`, or `hook install` to track `@latest` instead. See [Network and Privacy](docs/network-and-privacy.md).

### 3. Preview and apply safe fixes

```bash
# Preview safe blocking accessibility and stylesheet fixes
npx @cyberskill/dsaf fix src --dry-run

# Apply safe fixes with automatic file backups
npx @cyberskill/dsaf fix src --apply --backup
```

### 4. Gate pull requests in GitHub Actions

```yaml
# .github/workflows/dsaf-gate.yml generated by `dsaf setup --with-ci` (pinned to v2026.12.15).
# Pass --track-latest to use the floating @v2026 tag instead.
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
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - uses: cyberskill-official/dsaf@v2026.12.15
        with:
          target: .
          fail-on-floor: "true"
          upload-sarif: "true"
```

The action automatically posts and updates a pull request summary (`comment-pr: "true"` by default) and uploads Static Analysis Results Interchange Format (SARIF 2.1.0) findings to GitHub Code Scanning. See [Continuous Integration Recipes](docs/ci-recipes.md) for all Action inputs, plain command-line setups, GitLab CI, Azure DevOps, and Jenkins pipelines.

### 5. Keep installations and guardrails up to date

Interactive commands check npm for newer releases at most once every 24 hours (cached in `~/.dsaf/update-check.json`) and never block or fail a run. Version checks are skipped automatically when `CI` is set, when passing `--json` or `--sarif`, inside `dsaf mcp` and `dsaf hook`, and whenever `DSAF_NO_UPDATE_CHECK=1` or `DSAF_OFFLINE=1` is active.

- Run `dsaf update` to refresh installed skills, `.dsaf/personas.json`, `.dsaf-guardrails/`, version-pinned workflows, and pinned Model Context Protocol and hook configurations while preserving `.dsaf/personas.custom.json`. Floating `@v<year>` pins stay on their annual line; `dsaf update` moves one to a newer `@v<year>` only after confirming that tag exists ([Releasing](docs/releasing.md#compatibility-policy)).
- In Continuous Integration, run `dsaf update --check --fail-if-outdated` to detect out-of-date repositories.
- Run `dsaf setup --with-ci --with-auto-update` to add a weekly `.github/workflows/dsaf-auto-update.yml` workflow that updates pins and opens a pull request via `gh`, or track `@v2026.12.15` with Dependabot or Renovate.

---

## Governance, policy, and compatibility

### Gate profiles

`--profile` (or `DSAF_PROFILE`) controls which Floor findings block the gate. Rules outside the active profile remain visible at the `Reflex` tier with a `demotedBy` annotation.

| Profile | Blocking scope |
|---|---|
| `wcag22-aa` (default) | Web Content Accessibility Guidelines 2.2 Level A/AA failures plus framework integrity rules (rejected waivers, scorecard regressions) |
| `wcag21-aa` | Same as `wcag22-aa`, excluding criteria introduced in WCAG 2.2 |
| `design-system` | Everything in `wcag22-aa` plus design system token, conformance, and engineering rules |
| `strict` | Every Floor rule plus `axe-core` best-practice rules |

### Repository policy (`dsaf.config.json`)

DSAF searches upward from the target directory to the repository root (never above it) for the nearest `dsaf.config.json`, or loads an explicit file via `--config <file>`.

```json
{
  "extends": "@your-org/dsaf-policy",
  "profile": "wcag22-aa",
  "ruleSet": "2026.12",
  "rules": {
    "dsaf/hardcoded-color": "error",
    "dsaf/craft-tiny-text": "off"
  },
  "ignores": ["legacy/**", "**/*.generated.css"],
  "failOnUnanalysed": true,
  "locked": ["profile", "dsaf/a11y-image-alt"]
}
```

- `extends` resolves relative paths or installed packages shipping a `dsaf.config.json`.
- `rules` overrides individual rules to `"off"`, `"warn"`, or `"error"`.
- `customRules` (experimental) declares project rules as data, such as "no `margin-left` in `src/`", "every `<Icon>` needs a label" or "`--color-brand-old` is retired". They run like built-in rules in every report and in the edit-time hook, and never execute code. See [Custom rules](docs/custom-rules.md).
- `locked` prevents extending configurations (or `--profile`, `--rule-set`, `--max-file-size`, and explicit `--config` overrides on the command line or via Model Context Protocol) from weakening locked settings; a locked rule may be raised to `"error"`, never lowered.
- Every audit run embeds `config: { path, hash }` in its JSON output for reproducibility. Run `dsaf config <directory>` to inspect the resolved policy. See [Configuration & Policy](docs/configuration.md) for all keys, precedence rules, and `.dsaf/waivers.json` syntax.

### Backward compatibility and stability

- Pin `--rule-set <version>` (for example `--rule-set 2026.12`) or `"ruleSet"` in `dsaf.config.json` to freeze which rules may block the build; rules added in later releases report at `Finish` and never fail the gate until you update the pin.
- New gating rules ship with `maturity: experimental` (non-blocking outside `--profile strict`) for at least one release before promotion. Any default gate change is documented under "Behaviour change" in [RELEASE_NOTES.md](RELEASE_NOTES.md).
- Pin `@v2026.12.15` (or a commit hash) for reproducible builds, or `@v2026` to follow stable releases for the year.

### Exit codes and coverage

| Exit code | Meaning |
|---|---|
| `0` | No gate failure. The heading says `PASS` only when every file in scope was judged; `PARTIAL` and `NO FILES` mean files were left out (see `Files:` or `files` in `--json`). |
| `1` | Gate failed: active finding at or above `--fail-on`, runtime/regression/`--fail-on-new` failure, a supported file skipped for its size or binary content (allow with `--no-fail-on-unanalysed`), or any skipped/missing file under `--fail-on-unanalysed`. |
| `2` | Usage, configuration, or input error (unknown flag, missing target, invalid `dsaf.config.json` or `.dsaf/waivers.json`, unwritable output, broken configuration lock). |
| `3` | Incomplete execution: an in-scope file failed to read or analyze, a token JSON file failed to parse, a `dsaf runtime` target could not be loaded, or analysis crashed, exceeded depth limits, or terminated a worker. Never treat exit `3` as a pass; set `DSAF_DEBUG=1` for stack traces. |

Every audit reports `files: { discovered, analysed, excluded[], skipped[{path, reason}], failed[{path, reason}] }` with exact `excludedCount`, `skippedCount`, and `failedCount` totals (individual lists cap at 200 entries). Files are skipped with explicit reasons when they exceed the file size limit (default 1 MB via `maxFileSize`, `DSAF_MAX_FILE_BYTES`, or `--max-file-size`), are binary, or use unsupported formats (`.sass`, `.styl`, `.hbs`, `.erb`, `.php`, `.twig`, `.cshtml`, `.razor`, `.xhtml`, `.jsp`, `.ejs`, `.njk`, `.liquid`, `.mustache`, `.handlebars`, `.pug`, `.haml`, `.slim`, `.gohtml`, `.ftl`, `.heex`, `.leex`, `.latte`, `.aspx`, `.shtml`, `.jspx`, `.svx`, `.marko`). Less (`.less`, read as SCSS), PostCSS (`.pcss`, `.postcss`, read as CSS) and MDX (`.mdx`, its JSX and HTML elements only) are analysed; see [source file types](docs/concepts.md#source-file-types). A file that runs past the per-file timeout (`10s` / `DSAF_FILE_TIMEOUT_MS`) is listed under `failed` and the run exits `3`. UTF-16 sources are decoded automatically, and `SOURCE_DATE_EPOCH` yields byte-identical JSON timestamps. The generated `check-design-discipline.mjs` guardrail checker follows the same contract: it lists every file it does not analyse on `DSAF_DISCIPLINE_SKIPPED` lines with the path and reason, uses the same `DSAF_MAX_FILE_BYTES` default, and fails on files it could not judge unless `DSAF_FAIL_ON_SKIPPED=0` is set.

Attribute values resolved only at runtime (`aria-label={props.label}`) are not guessed: DSAF tracks them in `Unknown values:` (`unknownValues: { count, byRule }` in JSON) while following local constants and relative module exports ([details](docs/exit-codes.md)).

### Scale, reporting, and policy flags

| Flag | Commands | Purpose |
|---|---|---|
| `--fail-on <floor\|reflex\|finish\|none>` | `check`, `audit`, `hook check`, `tokens`, `runtime` | Fail with exit `1` when findings at or above this tier are active (default `floor`; `tokens` defaults to `none`). |
| `--profile <name>`, `--rule-set <version>` | `check`, `audit`, `hook check`, `hook stdin`, `fix`, `tokens`, `adoption`, `doctor`, `runtime`, `baseline write`, `baseline prune`, `diff` | Select the gate profile and rule-set compatibility pin; baselines record both values. |
| `--config <file>` | `check`, `audit`, `hook check`, `hook stdin`, `fix`, `tokens`, `adoption`, `doctor`, `runtime` (only for `externalVarPrefixes`) | Use an explicit `dsaf.config.json` path instead of upward discovery. |
| `--fail-on-unanalysed`, `--no-fail-on-unanalysed` | `check`, `audit`, `hook check` | Stricter: exit `1` if zero files were analyzed or any file was skipped. Looser: no skipped file fails the gate. Default: a supported file skipped for size or binary content fails. |
| `--jobs <n\|auto>` | `check`, `audit`, `hook check` | Run per-file static and token scans across worker threads (`auto` = one worker per 200 files, at most 4 and at most CPU cores minus one; sequential fallback on worker heap exhaustion). |
| `--findings-ndjson <file>` | `check`, `audit` | Stream the complete, uncapped finding list as newline-delimited JSON. |
| `--max-findings-in-summary <n>` | `check`, `audit` | Limit inline JSON summary findings (default `1000`; `0` for unlimited). |
| `--changed <git-ref>` | `hook check`, `check`, `audit` | On `hook check`, scans only files modified since the reference. On `check` and `audit`, scans all files and classifies the diff (`logic-only`, `appearance-only`, `interaction-affecting`). |
| `--changed-lines <git-ref>` | `check`, `audit`, `hook check` | Gate only findings whose element or declaration was touched (lines added, modified or deleted) since the merge base of the reference and `HEAD` (working tree and untracked files included); other findings stay in every report marked `pre-existing` and do not fail the run. Needs Git history back to the merge base. |
| `--cache`, `--cache-dir <dir>` | `hook check`, `check`, `audit` | Reuse keyed per-file scan results from `.dsaf/cache` (add to `.gitignore`) or a custom directory. |
| `--fail-on-unused-ignores`, `--report-unused-ignores` | `check`, `audit`, `hook check` (plus `hook stdin`, `tokens` for `--report-unused-ignores`) | `--report-unused-ignores` lists inline `dsaf-ignore` comments that suppress nothing (`dsaf/unused-ignore`); `--fail-on-unused-ignores` implies it and fails with exit `1` when any are active. |
| `--max-file-size <bytes>` | `check`, `audit`, `hook check`, `hook stdin`, `fix`, `tokens`, `adoption`, `doctor` | Override the per-file byte ceiling (default `1000000`; `0` for unlimited). |
| `--junit`, `--gitlab-codequality`, `--metrics`, `--wcag-summary <file>` | `check`, `audit` | Emit JUnit XML, GitLab Code Quality JSON, `dsaf-metrics/1`, or per-criterion WCAG summaries. |
| `--sarif-max-results <n>` | `check`, `audit`, `hook check`, `tokens` | Cap SARIF results (default `5000`; `0` for unlimited) with explicit truncation metadata. |
| `--actions <file.json>` | `runtime` | Audit interactive UI states (`click`, `hover`, `focus`, `fill`, `press`, `waitFor`, `expect`) with `action:<name>` tagging; `--fail-on-unreachable-action` fails unreachable states. |
| `--concurrency <n>` | `runtime` | Audit up to `n` rendered pages concurrently (forced to `1` with `--cdp` or `--lighthouse`). |
| `--target-timeout <seconds>` (or `DSAF_TARGET_TIMEOUT`) | `runtime`, `inspect`, `check`, `audit` | Time limit for one page (default `120`, `0` = none). A page that has not finished is closed and reported as not analysed, exit `3`. |
| `--no-sandbox` (or `DSAF_NO_SANDBOX=1`) | `runtime`, `inspect` | Disable the Chromium operating system sandbox inside root containers. |
| `--same-origin-only` | `runtime`, `inspect` | Block navigation outside the initial landing origin (non-web schemes and popups are always blocked). |
| `--shard <i/n>` | `runtime` | Partition `--storybook` audits into `n` deterministic slices across `--max-stories` (default `8`). |
| `--json` | `guardrails` | Print `dsaf-guardrails/1` JSON listing generated guardrail paths. |

Central waivers with accountable owners and expiration dates live in `.dsaf/waivers.json` ([format](docs/configuration.md#waivers)); inspect status with `dsaf waivers list [--expiring] [--days <n>]`. Every versioned JSON output validates against a published Draft 2020-12 JSON Schema in `schemas/` ([JSON Schemas](docs/schemas.md)). To invoke DSAF directly from Node.js (`import { check } from "@cyberskill/dsaf"`), see the [Node.js Programmatic API](docs/api.md).

---

## Empirical browser benchmark

While DSAF spans design tokens, component adoption, visual craft, and policy governance, its rendered **browser verification engine** (`dsaf runtime`) is benchmarked reproducibly against seven established accessibility tools across 78 pages in the same Chromium binary (for the other seven tools and for `axe/*` findings in DSAF, strict scoring counts Web Content Accessibility Guidelines Level A/AA errors; DSAF's own `Floor` and `Reflex` rules also count): 21 forensic pages with defects that require rendered browser inspection (keyboard traps, 200% zoom clipping, broken WAI-ARIA keyboard patterns, forced-colors failures) plus 10 clean control pages, alongside 47 official W3C Accessibility Conformance Testing (ACT) Rules test cases (24 failing, 23 passing).

| Tool | Defects found (of 45) | Reports on clean pages (of 33) | F1 |
|---|---|---|---|
| **DSAF (`2026.12.7`)** | **44** | 9 | **0.898** |
| pa11y 10.0.0 | 30 | 16 | 0.659 |
| axe-core 4.14.1 | 25 | 7 | 0.649 |
| Lighthouse 13.7.0 (accessibility, 11 pages not scored) | 19 | 3 | 0.613 |
| Siteimprove Alfa 0.121.0 | 21 | 8 | 0.568 |
| QualWeb 0.9.5 | 20 | 6 | 0.563 |
| HTML_CodeSniffer 2.5.1 (1 page not scored) | 21 | 12 | 0.538 |
| IBM accessibility-checker 4.0.35 | 24 | 23 | 0.522 |

**Scope and limits:** DSAF achieves the highest overall recall and F1 across all 78 pages primarily because the 21 forensic defect pages test rendered interaction and layout behaviors that static or DOM-only scanners do not attempt. These 21 pages are not a blind test: they come from a benchmark of DSAF `0.18.0`, and the rules were later fixed against them. The label notes show that `0.18.0` missed the expected rule on at least 5 of the 21 and wrongly reported at least 2 of the 5 clean pages of that set. On the 47 W3C ACT snippets alone, DSAF detects 24 of 24 defects and ranks third of eight by F1 because additional rendered-page rules fire on minimal fragment HTML. Full methodology, strict vs. loose scoring tables, and reproduction scripts live in [Benchmarks & Accuracy](docs/benchmarks.md), [benchmarks/accuracy/COMPARISON.md](benchmarks/accuracy/COMPARISON.md), [benchmarks/comparison/](benchmarks/comparison/), and the 1,195-case static [accuracy scorecard](benchmarks/accuracy/SCORECARD.md).

Design-system drift detection (token drift, Tailwind arbitrary values, DTCG token files, component adoption, DESIGN.md) has its own labelled benchmark and CI ratchet in [benchmarks/design-system/](benchmarks/design-system/), with a comparison against other design-system tools, including the tasks where DSAF trails, in [Benchmarks & Accuracy](docs/benchmarks.md).

---

## Commands overview

DSAF includes **31 commands** plus `dsaf version` and `dsaf help`. Run `dsaf <command> --help` for flags or `dsaf manifest --json` for the single-source machine manifest covering all CLI commands and all 16 Model Context Protocol tools. See the full [Command-Line Reference](docs/cli-reference.md) for detailed usage.

### Core auditing and diagnostics

| Command | Purpose |
|---|---|
| `dsaf check [path]` | Fast summary gate (`dsaf audit --compact`); supports profiles, rule-set pins, `--changed`, `--changed-lines`, `--finding-baseline`, `--jobs`, `--cache`, `--json`, and `--format dense`. |
| `dsaf audit <target>` | Complete read-only audit pipeline emitting HTML reports, SARIF 2.1.0, JUnit XML, GitLab Code Quality, metrics, WCAG summaries, and `--out` bundles. |
| `dsaf fix <target>` | Preview (`--dry-run`) or apply (`--apply --backup`) deterministic Floor fixes, `DESIGN.md` section ordering repairs, and, with `--rule hardcoded-color`, replacements of hardcoded colors with their token (`var(--token)`, exact single-token matches only; `--allow-near` for near matches). |
| `dsaf recon <dir-or-url>` | Read-only detection of Audit Mode (`Mode S`, `Mode C`, or `Mode P`), Surface Mode, stack, and themes. |
| `dsaf doctor [directory]` | 10-check read-only diagnostic (including `artifact_provenance`, plus 3 conditional checks `mcp_entry`, `mcp_stale_config`, and `custom_rules` when applicable; 13 check IDs total) verifying guardrails, tokens, hooks, Continuous Integration, active Floor defects, waivers, SHA-256 receipt parity, manifest coverage, and npm freshness (`--config`, `--profile`, `--rule-set`, `--max-file-size`, `--offline`). |
| `dsaf integrity` | Run skill payload integrity checks and the self-tests (the full set runs from a repository checkout). |

### Design systems, tokens, and component adoption

| Command | Purpose |
|---|---|
| `dsaf tokens <dir-or-file>` | Validate W3C Design Tokens, light/dark parity, role contrast, scale-aware drift, CSS census, and exports (`dtcg\|css\|tailwind-v4\|ios-swift\|android-xml`). |
| `dsaf design-md <file-or-dir>` | Validate `DESIGN.md` frontmatter and 7 design-intent sections, export token formats, diff versions, verify anchors, and fix section order. |
| `dsaf figma-diff` | Compare 2, 3, or 4 design system vertices across Figma exports, W3C tokens, `DESIGN.md`, and live shipped CSS (`--auto-design-md`). |
| `dsaf adoption <target>` | Measure opportunity-weighted component adoption vs. native HTML elements, `{...props}` overrides, `deprecatedProps`, and Mode S `storyCoveragePct`, plus informational indirect adoption through local wrapper components (one level deep, TSX/JSX). |
| `dsaf ds-manifest [target]` | Emit a non-scoring machine-readable design system contract (`dsaf-ds-manifest/1`). |
| `dsaf personas [target]` | Generate a signal-driven Persona Matrix and merge `.dsaf/personas.custom.json`. |

### Browser verification and visual craft

| Command | Purpose |
|---|---|
| `dsaf runtime (<target-or-url> \| --cdp <endpoint> \| --storybook <src> \| --wiring-before <a> --wiring-after <b>)` | Audit rendered pages and Storybook builds in Chromium (default), WebKit or Firefox for WCAG contrast, WAI-ARIA behaviors, zoom/reflow, `--actions`, `--brand`, `--routes`, and Lighthouse telemetry. |
| `dsaf inspect (<target-or-url> \| --cdp <endpoint> [--target <match>])` | Inspect a live element or primary landmark (box model, typography, WCAG contrast, CSS variables, ARIA state) via a positional target/URL or mutually exclusive `--cdp` endpoint (`--selector`, non-destructive `--patch`). |
| `dsaf craft-slop <snapshot.json>` | Evaluate deterministic visual craft metrics (concentric radii, control rhythm, typography) and the advisory `0..100` AI-slop score. |

### Governance, baselines, and diffs

| Command | Purpose |
|---|---|
| `dsaf config [directory]` | Resolve and print the effective `dsaf.config.json` (including `extends`, `locked`, path, and SHA-256 hash). |
| `dsaf waivers list [directory]` | List `.dsaf/waivers.json` entries as `active`, `expiring`, `expired`, or `rejected` (`--expiring`, `--days`). |
| `dsaf baseline write` / `baseline prune` | Create churn-proof `dsaf-finding-baseline/2` snapshots keyed without line numbers and prune resolved entries. |
| `dsaf diff` | Compare two scorecards (`dsaf-scores/2`) or check findings against a baseline (`--fail-on-new`) to enforce regression gates. |
| `dsaf classify-diff` | Classify a unified Git diff into `logic-only`, `appearance-only`, or `interaction-affecting` verification scopes. |
| `dsaf scorecard --input <file>` | Compute deterministic weighted scorecards and Hard Floor blockers (`--strict-na`). |

### AI agents, hooks, and maintenance

| Command | Purpose |
|---|---|
| `dsaf setup [target]` | Install the agent skill and Model Context Protocol server configuration (`--agent`, `--scope`, `--with-hook`, `--with-ci`, `--with-auto-update`, `--track-latest`). |
| `dsaf update` / `dsaf upgrade [target]` | Check (`--check --fail-if-outdated`) or synchronize skills, personas, guardrails, pinned workflows, and client configurations. |
| `dsaf guardrails [target] --out <dir>` | Generate CI discipline scripts, regression workflows, `AGENTS-dsaf-rules.md`, `llms.txt`/`llms-full.txt`, starter `DESIGN.md`, or standalone `--plugin` bundles. |
| `dsaf hook check` / `hook stdin` / `hook install` | Run static checks on files or live agent edits (`--tier`, `--changed`, `--cache`, `--sarif`) and install editor hooks. |
| `dsaf rules [--for <paths>] [--diff <ref>]` | Return only the rules, token guidance, and `DESIGN.md` constraints relevant to modified file paths (`--format dense`). |
| `dsaf mcp` / `dsaf mcp install` | Run the 16-tool stdio Model Context Protocol server or write client server configurations. |
| `dsaf install-skill` / `manifest` / `verify` / `version` / `help` | Install skill packages, emit the CLI/MCP manifest (`--json`), run repository integrity gates (source clone only), or print version/help info. |

---

## Documentation

Browse the full documentation site at **[dsaf.cyberskill.world](https://dsaf.cyberskill.world/)** or read the Markdown guides in `docs/`:

- **Guides:** [Getting Started](docs/getting-started.md) · [Core Concepts & Architecture](docs/concepts.md) · [Design System & Token Auditing](docs/design-system-auditing.md) · [Browser Verification & Visual Craft](docs/browser-verification.md) · [AI Coding Agents & Model Context Protocol](docs/ai-agents.md)
- **Governance & Automation:** [Configuration & Policy](docs/configuration.md) · [Custom Rules](docs/custom-rules.md) · [Exit Codes & Coverage](docs/exit-codes.md) · [Continuous Integration Recipes](docs/ci-recipes.md) · [Network & Privacy](docs/network-and-privacy.md)
- **Reference:** [Command-Line Reference](docs/cli-reference.md) · [Rule Reference (174 Rules)](docs/rules-reference.md) · [Node.js Programmatic API](docs/api.md) · [JSON Schemas (33 Contracts)](docs/schemas.md) · [Benchmarks & Accuracy](docs/benchmarks.md)
- **Contributing & Releases:** [Writing a Rule](docs/writing-a-rule.md) · [Releasing & Compatibility](docs/releasing.md) · [Release Notes](RELEASE_NOTES.md) · [Contributing](CONTRIBUTING.md) · [Security Policy](SECURITY.md)
- **Support:** [Support Guide](SUPPORT.md) · [Issues](https://github.com/cyberskill-official/dsaf/issues) · [Buy Me a Coffee](https://buymeacoffee.com/cyberskill)

---

## Development

The published npm package (`package.json#files`) ships only `bin/`, `skill/` (without the `skill/scripts/*-selftest.mjs` self-test suites), `schemas/`, `README.md`, `RELEASE_NOTES.md`, and `LICENSE`. Repository-only directories (`docs/`, `scripts/`, `benchmarks/`, `fixtures/`, `examples/`, `plugins/`, `tests/`) remain in Git so documentation links inside `docs/` resolve on GitHub and the documentation site rather than inside `node_modules/`.

Run the full integrity suite (5 to 10 minutes, depending on the machine, Node.js 20 or later, zero install required) and the offline paired prompt evaluations from a clone:

```bash
git clone https://github.com/cyberskill-official/dsaf.git
cd dsaf
npm test
node benchmarks/vibe-evals/evaluate.mjs --self-test
```

## License

[MIT](LICENSE). Copyright (c) 2026 CyberSkill.
