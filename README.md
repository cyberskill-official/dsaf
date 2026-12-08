# DSAF — UI, Accessibility & Design Token Audit Toolkit (`v2026.12.3`)

[![Website](https://img.shields.io/badge/site-cyberskill-official.github.io%2Fdsaf-14243D)](https://cyberskill-official.github.io/dsaf/)
[![CI](https://github.com/cyberskill-official/dsaf/actions/workflows/ci.yml/badge.svg)](https://github.com/cyberskill-official/dsaf/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@cyberskill/dsaf)](https://www.npmjs.com/package/@cyberskill/dsaf)
[![Release](https://img.shields.io/github/v/release/cyberskill-official/dsaf)](https://github.com/cyberskill-official/dsaf/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](package.json)

**Website:** [cyberskill-official.github.io/dsaf](https://cyberskill-official.github.io/dsaf/) · **Preview Shell Demo:** [Live Comparison](https://cyberskill-official.github.io/dsaf/demo/preview-shell.html) · **Sample Audit Report:** [Interactive HTML Report](https://cyberskill-official.github.io/dsaf/demo/sample-report.html)

**DSAF** is a zero-dependency Node CLI (Node 20 or later) that catches accessibility blockers, keyboard focus bugs, dark-mode contrast failures, layout clipping, and design token drift — in your terminal, inside your AI coding agent, or on GitHub pull requests. It has 141 rules ([rule reference](docs/rules-reference.md)) and 31 commands (`dsaf help`). The static checks need nothing but Node; the browser checks (`dsaf runtime`, `--url`) use Playwright when your project has it installed.

---

## Quick Start (30 Seconds)

### 1. Check any repository with one command

```bash
npx @cyberskill/dsaf check .
# Or pass a path directly:
npx @cyberskill/dsaf ./apps/web
```

The summary prints the verdict (`PASS` / `FAIL`), the Floor (blocking) and Reflex (warning) counts, a `Files:` line with how many files were analysed, and the top findings. The exit code is `0` when the gate passed and `1` when it failed; `2` and `3` mean the run itself had a problem ([exit codes](#exit-codes-and-coverage-019)). Add `--json` for the full result.

Export an offline HTML audit report (Findings, Persona Matrix, and Tokens & Telemetry tabs):

```bash
npx @cyberskill/dsaf audit . --html audit-output/report.html --out ./audit-output
```

`--out <dir>` writes `audit-summary.json`, `audit-summary.md`, `recon.json` and `tokens.json` (plus `runtime.json`, `figma-diff.json` / `.md` and `audit-diff.md` when those phases ran). Keep the HTML report inside that directory: `audit-output/` is excluded from later runs, while an `.html` file left elsewhere in the project is scanned like any other page.

### 2. Install AI Agent Skill & MCP Server (Zero Config Edits)

`dsaf setup` installs the `dsaf` skill into Claude, Cursor, Codex, Antigravity, or generic `.agents` clients, and adds the MCP server (`dsaf mcp`, 16 tools, stdio) to the MCP config of Claude, Cursor, Codex, and Antigravity. The MCP tools are read-only on project files unless `dsaf_audit` receives `outDir`. `dsaf_doctor` caches the npm version lookup in `~/.dsaf/update-check.json` unless it is called with `offline: true` or `DSAF_NO_UPDATE_CHECK=1` is set.

```bash
npx @cyberskill/dsaf setup --agent claude
# Or configure all supported clients at once:
npx @cyberskill/dsaf setup --agent all --scope user
```

Generated project-scope MCP, hook and CI configs pin the exact installed version (`@cyberskill/dsaf@2026.12.3`); `dsaf update` moves the pin. The user-scope MCP entry (the default for `dsaf setup`) points at the installed `bin/dsaf.mjs` by absolute path, so the project an agent is opened in cannot choose the code that runs. Pass `--track-latest` to `setup`, `mcp install` or `hook install` to follow the registry instead. See [network and privacy](docs/network-and-privacy.md).

### 3. Preview Before/After Fixes or Enforce on GitHub PRs

```bash
# Preview or apply safe Floor CSS/a11y fixes
npx @cyberskill/dsaf fix src --dry-run
npx @cyberskill/dsaf fix src --apply --backup
```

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
      - uses: cyberskill-official/dsaf@v2026.12.3
        with:
          target: .
          fail-on-floor: "true"
          upload-sarif: "true"
```

The action also comments on the pull request (`comment-pr`, on by default). All inputs, the plain-CLI variant and GitLab CI, Azure DevOps and Jenkins are in [CI recipes](docs/ci-recipes.md).

### 4. Keeping DSAF up to date

- **Update check.** Interactive commands look up the latest npm version at most once per 24 hours (cached in `~/.dsaf/update-check.json`) and print a notice when a newer one exists. The lookup never blocks or fails a run. It is skipped when `CI` is set, with `--json` / `--sarif`, in `dsaf mcp` and `dsaf hook`, and when `DSAF_NO_UPDATE_CHECK=1` or `DSAF_OFFLINE=1` is set. `dsaf doctor` reports an outdated CLI.
- **`dsaf update`.** Refreshes installed skills, `.dsaf/personas.json`, `.dsaf-guardrails/`, version-pinned workflows, and pinned MCP and hook configs. It keeps `.dsaf/personas.custom.json` and floating `@v2026` pins as they are. In CI, `dsaf update --check --fail-if-outdated` fails when the repository is behind.
- **Weekly update pull request.** `dsaf setup --with-ci --with-auto-update` writes `.github/workflows/dsaf-gate.yml` and `.github/workflows/dsaf-auto-update.yml`. The second is the one generated file that follows the registry: once a week it runs `npx -y @cyberskill/dsaf@latest update . --all-agents` and opens or updates a pull request with `gh`. Dependabot or Renovate can track the `cyberskill-official/dsaf@v2026.12.3` pin instead.

---

## Documentation

- [Rule reference](docs/rules-reference.md): every rule with its basis, success criteria, examples and how to configure or waive it
- [Configuration](docs/configuration.md): `dsaf.config.json` keys, `extends`, `locked`, precedence with flags and environment
- [Exit codes](docs/exit-codes.md) and [CI recipes](docs/ci-recipes.md): GitHub Actions, GitLab CI, Azure DevOps, Jenkins
- [Network and privacy](docs/network-and-privacy.md): every network access, how to turn it off, what is written outside the repository
- [Releasing](docs/releasing.md): pre-release train, tags, the floating `v2026` tag, rollback

---

## Live Preview Shell & Editorial Reports

![DSAF Canonical Preview Shell — Before, Track A Pragmatic & Track B North-Star Comparison](docs/assets/preview-shell-showcase.png)

- **Comparison Shell ([preview-shell.html](docs/demo/preview-shell.html)):** Side-by-side `Before`, `Track A` (minimal safe patch), and `Track B` (North-Star layout) rendered inside `@container` responsive frames (`1440px`, `768px`, `390px`), Light/Dark modes, 4 UI states, and design review pins.
- **Standalone HTML Audit Report (`dsaf audit --html`):** Self-contained report ([sample](docs/demo/sample-report.html)) mapping every Floor/Reflex defect to impacted user personas (`dsaf personas`).

---

## Auto-Detected Modes & Core Toolchain

| Topology | Detected When | Primary Checks |
|---|---|---|
| **`Mode S` — Design System** | DTCG `tokens/*.json`, Storybook, `DESIGN.md`, or DS package exports | W3C DTCG validation, Light/Dark & `light-dark()` role contrast matrix, CSS census, `dsaf adoption` story coverage (`storyCoveragePct`, `missingStories[]`) & `deprecatedProps` census, `DESIGN.md` audit, Storybook stories audited once they have rendered, 5 zero-tolerance browser probes, WCAG 2.2 behavioral & WAI-ARIA probes, craft/AI-slop engine, 2/3/4-vertex Figma/`DESIGN.md` diff |
| **`Mode C` — Product on DS** | App consuming an internal/external DS package | Token compliance %, scale-aware drift (`exact`/`near`/`novel`), CSS census, `dsaf adoption` opportunity-weighted DS adoption % (vs raw `<button>/<input>/<select>/<textarea>/<dialog>/<table>`), `{...props}` & override/`deprecatedProps` census, hardcoded/arbitrary/spectral/dark-variant drift, `!important` overrides, live `--brand <DESIGN.md>` verification, multi-page route consistency (`--routes`), live `N-of-1` clusters, `--ds-css` focus check |
| **`Mode P` — Product UI (No DS)** | Web/mobile app or prototype with custom CSS/Tailwind | Accessibility (`WCAG 2.2 AA` + DR2 suppression + `2.4.11`/`2.5.3`/`2.5.2` + `forced-colors` + `APCA-W3 Lc`), mobile `44x44` targets, header/table/badge clipping, raw HTML interactive element inventory, deterministic visual craft & advisory `0..100` AI-slop engine, Dual-Track drafts + contrast-verified `DESIGN.md` (`guardrails --design-md`) |

### Exit codes and coverage

| Exit | Meaning |
|---|---|
| `0` | Gate passed. Read the `Files:` line (or `files` in `--json`): `no_files` and `partial` are reported, not failed, unless you pass `--fail-on-unanalysed`. |
| `1` | Gate failed: a Floor finding, a runtime / regression / `--fail-on-new` failure, or unanalysed files under `--fail-on-unanalysed`. |
| `2` | Usage, configuration or input error (unknown flag, missing target, unreadable input, unwritable output, invalid token file). |
| `3` | The tool could not finish: an in-scope file could not be analysed, an internal error, or a worker that died. Never treat this as a pass. Set `DSAF_DEBUG=1` for a stack trace. |

Every run reports `files: { discovered, analysed, excluded[], skipped[{path, reason}], failed[{path, reason}] }` with exact `excludedCount`, `skippedCount` and `failedCount` (the lists stop at 200 entries). Files are skipped, with a reason, when they are larger than the size limit (default 1 MB; set it with `maxFileSize` in `dsaf.config.json`, the `DSAF_MAX_FILE_BYTES` environment variable, or `--max-file-size <bytes>` on `dsaf hook check`), exceed the per-file time budget (10 s, `DSAF_FILE_TIMEOUT_MS`), are binary, or use a UI file type DSAF does not parse (`.less`, `.sass`, `.styl`, `.pcss`, `.mdx`, `.hbs`, `.erb`, `.php`, `.twig`, `.cshtml`, `.razor`, `.xhtml`). UTF-16 sources are decoded. Set `SOURCE_DATE_EPOCH` for byte-identical JSON output.

Attribute values that only exist at runtime (`aria-label={props.label}`) are not judged: the run prints an `Unknown values:` line and `unknownValues: { count, byRule }` in `--json` ([details](docs/exit-codes.md)). Constants in the same file or behind a relative import are followed.

### Scale, reports and policy flags

| Flag | Commands | What it does |
|---|---|---|
| `--fail-on <floor\|reflex\|finish\|none>` | `check`, `audit`, `hook check`, `tokens`, `runtime` | The one gate rule: exit 1 when a finding at that tier or a more severe one is active (default `floor`; `tokens` defaults to `none`). |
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

Waivers with an owner and an expiry live in `.dsaf/waivers.json` ([format](docs/configuration.md#waivers)). `dsaf waivers list` prints every entry as `active`, `expiring` or `expired`; `--expiring` keeps the entries that have expired or expire within `--days <n>` (default 30). Every JSON output carries a `schema` field with a published JSON Schema in `schemas/` ([`docs/schemas.md`](docs/schemas.md)). To call DSAF from Node (`import { check } from "@cyberskill/dsaf"`), see [`docs/api.md`](docs/api.md). Writing a rule: [`docs/writing-a-rule.md`](docs/writing-a-rule.md).

### Gate profiles

`--profile` (or `DSAF_PROFILE`) decides which findings may fail the gate. Findings that do not gate are still reported, at Reflex, with `demotedBy`.

| Profile | Blocks the gate on |
|---|---|
| `wcag22-aa` (default) | WCAG 2.2 Level A/AA failures, plus tool-integrity rules (rejected waivers, regressions) |
| `wcag21-aa` | the same, without the criteria that are new in WCAG 2.2 |
| `design-system` | `wcag22-aa` plus design-system and engineering rules |
| `strict` | every Floor rule and axe best-practice rules |

**Policy file.** `dsaf.config.json` holds the policy for a repository; the nearest one from the target up to the repository root is used (never above it), and `--config <file>` overrides the search.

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

`extends` takes a relative path or an installed package that ships a `dsaf.config.json`. `rules` sets a rule to `off`, `warn` or `error`. Names in `locked` cannot be changed by a config that extends this one (a locked rule can be raised, never lowered) and a locked `profile` cannot be overridden by `--profile`. An unknown key, an unresolved `extends` or a broken lock is exit `2`. When a config applies, the JSON result of `check`, `audit` and `hook check` carries `config: { path, hash }` so an auditor can tell which policy produced it. Print the effective policy with `dsaf config <dir>`. All keys are described in [configuration](docs/configuration.md).

**Compatibility contract.** `--rule-set <version>` (for example `--rule-set 2026.12`) pins the gate to the rules that existed in that version: findings of newer rules are reported at Finish and never fail the build, so upgrading DSAF cannot turn a green build red until you move the pin. New gate rules ship as `maturity: experimental` (non-gating) for one release before they may block. A release that changes the default gate says so under "Behaviour change" in the release notes. The floating Action tag `@v2026` follows the latest stable release — pin `@v2026.x.y` or a commit SHA for a reproducible gate.

Each rule states its `basis` and success criteria in [`docs/rules-reference.md`](docs/rules-reference.md). Accuracy against the W3C ACT test cases is measured in [`benchmarks/accuracy/SCORECARD.md`](benchmarks/accuracy/SCORECARD.md) and checked in CI.

Release notes: [RELEASE_NOTES.md](RELEASE_NOTES.md).

### Full CLI Reference (`dsaf help`)

31 commands, plus `dsaf version` and `dsaf help`. `dsaf <command> --help` prints the flags of a command; `dsaf manifest --json` prints the same list for tools.

| Command | Role |
|---|---|
| `dsaf check [path]` | Fast summary check: `dsaf audit --compact` with the same flags (`--profile`, `--rule-set`, `--config`, `--fail-on`, `--jobs`, `--cache`, `--changed <baseRef>`, `--finding-baseline`, `--scope-new`, `--fail-on-new`, `--fail-on-unanalysed`, `--fail-on-unused-ignores`, `--fail-on-soft-skip`, `--cross-os-ratchet`, `--json`, `--format dense`) |
| `dsaf audit <target>` | Full Tier 0 pipeline (`--html`, `--sarif`, `--junit`, `--gitlab-codequality`, `--metrics`, `--wcag-summary`, `--findings-ndjson`, `--format markdown\|json\|sarif\|dense`, `--out`, `--url`, `--figma`, `--design-md`, `--rtl`, plus every `check` flag) |
| `dsaf fix <target>` | Preview (`--dry-run`) or apply (`--apply --backup`) safe Floor, interactive CSS/Tailwind, and `DESIGN.md` section-order patches |
| `dsaf setup [target]` | One-command Skill + MCP installer (`--agent`, `--scope`, `--with-hook`, `--with-ci`, `--with-auto-update`, `--track-latest`, `--dry-run`) |
| `dsaf update` / `dsaf upgrade [target]` | Check (`--check` / `--fail-if-outdated`) or refresh skills, personas, guardrails, workflows & MCP |
| `dsaf hook check <file-or-dir>` / `hook stdin` / `hook install` | Static rules on files or a directory (`--tier`, `--changed <git-ref>`, `--jobs`, `--cache`, `--max-file-size`, `--profile`, `--rule-set`, `--config`, `--fail-on`, `--sarif`, `--json`, `--format dense`); edit-time checker for agents; hook installer |
| `dsaf baseline write [dir]` / `baseline prune [dir]` | Write churn-proof `dsaf-finding-baseline/2` finding baselines (`--out`, or `--write-baseline` with `--findings`) keyed by rule + normalised source snippet (survives reformatting, renames and moves; `dsaf-baseline/1` files are still read). Writing over a baseline never adds findings without `--allow-increase`; `--profile` / `--rule-set` record the gate the baseline was written under, and a later diff under another gate warns once; `dsaf baseline prune --finding-baseline <file>` drops resolved entries |
| `dsaf diff` | Compare two audit results (`--baseline <old.json> --current <new.json>`) or a findings file against a baseline (`--finding-baseline`, `--findings`, `--fail-on-new`); regression gate |
| `dsaf waivers list [dir] [--expiring] [--days <n>] [--json]` | List `.dsaf/waivers.json` entries as `active`, `expiring` or `expired` (`dsaf-waivers-list/1`) |
| `dsaf config [dir]` | Print the resolved `dsaf.config.json` (after `extends` and `locked`) with its path and hash, or `null` when there is none; exit 2 on an invalid policy |
| `dsaf runtime <target-or-url>` | Playwright + `axe-core` verifier (browser probes, WCAG 2.2 behavioral & WAI-ARIA probes, craft/AI-slop engine, `--actions`, `--fail-on-unreachable-action`, `--storybook`, `--max-stories`, `--shard`, `--concurrency`, `--profile`, `--rule-set`, `--fail-on`, `--browser webkit`, `--brand <DESIGN.md>`, `--mask`, `--routes`, optional `--lighthouse`, APCA, keyboard map, `44px` targets, `--cdp`) |
| `dsaf inspect [url] --selector <sel>` | Live-inspect DOM box model, typography, WCAG+APCA contrast, CSS custom properties & ARIA state (`dsaf-inspect/1`) |
| `dsaf tokens <dir-or-file>` | W3C DTCG validation, Light/Dark parity, CSS/Tailwind drift (`--fail-on`, `--sarif`, `--format json\|sarif\|dense`, `--export dtcg\|css\|tailwind-v4\|ios-swift\|android-xml`) |
| `dsaf design-md <file-or-dir>` | Validate Schema A/B + interleaved YAML `DESIGN.md`, `export` (DTCG/CSS/Tailwind v4), `diff`, `--fix-order`, external `#anchor` refs, and WCAG/APCA/CVD contrast |
| `dsaf figma-diff` | 2/3/4-vertex `Designed <-> Defined <-> Shipped <-> DESIGN.md` diff (`--tokens`, `--figma`, `--runtime`, `--design-md`, `--auto-design-md`) |
| `dsaf craft-slop [snapshot.json]` | Visual craft checks (concentric radius, control rhythm) and the advisory AI-slop score on a runtime snapshot (`--brand <DESIGN.md>`) |
| `dsaf adoption <target>` | Opportunity-weighted DS component adoption %, raw HTML element detection, `{...props}` & override census, `deprecatedProps`, and Mode S `storyCoveragePct` |
| `dsaf personas [target]` | Uncapped signal-driven Persona Matrix + `.dsaf/personas.custom.json` merge |
| `dsaf recon <dir-or-url>` | Read-only topology and Surface Mode detection (Mode S / C / P) |
| `dsaf classify-diff` | Classify unified git diffs (`--base <ref>` / `--diff <file>`) into `"logic-only"`, `"appearance-only"`, or `"interaction-affecting"` PR scopes |
| `dsaf rules --for <paths> \| --diff <baseRef>` | Concern-routed rules, token guidance, and `DESIGN.md` constraints filtered to touched paths (`dsaf-rules-for/1`, `--format dense`) |
| `dsaf ds-manifest [target]` | Non-scoring machine-readable DS contract (`dsaf-ds-manifest/1`) covering topology, tokens, `DESIGN.md`, components & guardrails |
| `dsaf manifest [--json]` | The CLI command list and the 16-tool MCP schema registry, from one source |
| `dsaf guardrails [target]` | Generate the CI check script, regression-gate workflow and agent rules file (`--out <dir>`, `--stack`, `--mode`, `--design-md`, `--llms-txt`, `--llms-full`, `--plugin`, `--json`) |
| `dsaf scorecard --input <file>` | Deterministic weighted scorecard and blocker calculator (`--strict-na`) |
| `dsaf mcp` / `dsaf mcp install` | Run the 16-tool stdio MCP server, or write the client MCP config |
| `dsaf doctor [dir]` | 10-point read-only diagnostic (CLI/guardrail parity, tokens and docs, hooks, CI, runtime deps, waivers, SHA-256 `receipt_drift` / `artifact_provenance`, `manifest_coverage`, npm freshness; `--offline`) |
| `dsaf install-skill` / `integrity` / `verify` | Install Tier 1 skill packages, run Tier 1 self-tests, or run the repository parity and startup-budget gate (`verify` works in a clone of this repository only) |
| `dsaf version` / `dsaf help` | Print installed CLI version or command reference |

---

## Development & Verification

The npm package (`package.json#files`) contains only `bin/`, `skill/`, `schemas/`, `README.md`, `RELEASE_NOTES.md`, and `LICENSE`. `docs/`, `scripts/`, `benchmarks/`, `fixtures/`, `examples/` and `tests/` are in the repository only, so the links to `docs/` in this file work on GitHub, not inside `node_modules`. To run the full test suite (about two minutes, Node 20 or later, no install step) and the optional offline Vibe Evals from a clone:

```bash
git clone https://github.com/cyberskill-official/dsaf.git
cd dsaf
npm test
node benchmarks/vibe-evals/evaluate.mjs --self-test
```

## License

[MIT](LICENSE) — Copyright (c) 2026 Stephen Cheng.
