# Command-Line Reference

DSAF provides **31 commands** plus `dsaf version` (`-v`, `--version`) and `dsaf help` (`-h`, `--help`). Run `npx @cyberskill/dsaf <command> --help` for full flags on any command, or `npx @cyberskill/dsaf manifest --json` to inspect the machine-readable command and Model Context Protocol manifest.

Passing a directory path directly (`npx @cyberskill/dsaf ./apps/web`) acts as shorthand for `dsaf check ./apps/web`.

## 1. Core auditing and diagnostics

| Command | Usage & description |
|---|---|
| `check` | `dsaf check [path] [flags]` — Fast summary check (`dsaf audit --compact`). Accepts all `audit` flags and exits `1` when active findings reach `--fail-on` (default `floor`). |
| `audit` | `dsaf audit <target> [flags]` — Full read-only pipeline emitting HTML reports (`--html audit-output/report.html`), `--sarif`, `--junit`, `--gitlab-codequality`, `--metrics`, `--wcag-summary`, `--findings-ndjson`, `--out <dir>`, and optional `--url`, `--figma`, `--design-md`, `--rtl`. |
| `fix` | `dsaf fix <target> [--dry-run \| --apply --backup] [--rule <id>] [--allow-near]` — Previews or applies deterministic Floor fixes (accessibility, CSS, Tailwind), `DESIGN.md` section ordering repairs, and token replacements that turn a hardcoded color into `var(--token)` when exactly one token defined once at `:root` has that exact value (`--allow-near` also applies near matches). Respects `.dsaf/rules.json` `protectedFiles`; a rule named with `--rule` is planned even when the profile reports it at Reflex. See [Apply safe automated fixes](getting-started.md#_5-apply-safe-automated-fixes). |
| `recon` | `dsaf recon <dir-or-url> [--json]` — Read-only reconnaissance detecting Audit Mode (`Mode S`, `Mode C`, `Mode P`), Surface Mode (`Persuade`, `Operate`, `Read`, `Experience`), stack, tokens, and `DESIGN.md`. |
| `doctor` | `dsaf doctor [dir] [--scope <subpath>] [--refresh-receipts] [--offline] [--json]` — Read-only 10-check workspace health diagnostic (`cli_and_guardrail_parity`, `tokens_and_docs_freshness`, `edit_time_hook`, `ci_regression_gate`, `runtime_deps`, `waiver_and_floor_hygiene`, `receipt_drift`, `artifact_provenance`, `manifest_coverage`, `cli_update_freshness`), plus an 11th `mcp_entry` check when a path-based user-scope Model Context Protocol entry is present. |
| `integrity` | `dsaf integrity [--json]` — Validates skill payload structure, relative links, preview shell markers, contamination guards, and embedded script self-tests. |
| `verify` | `dsaf verify` — Full repository isolation, JSON Schema, rule fixture, public API, and cost-budget gate (available inside a source repository clone only). |

## 2. Design systems, tokens, and component adoption

| Command | Usage & description |
|---|---|
| `tokens` | `dsaf tokens <dir-or-file> [--fail-on <tier>] [--sarif <file>] [--format json\|sarif\|dense] [--export dtcg\|css\|tailwind-v4\|ios-swift\|android-xml] [--out <file>]` / `dsaf tokens export [dir-or-file] [--format dtcg\|css\|tailwind-v4\|ios-swift\|android-xml] [--out <file>]` — Validates W3C Design Tokens, light/dark parity, role contrast, scale-aware drift, and stylesheet proliferation. |
| `design-md` | `dsaf design-md <file-or-dir> [--spec-only] [--fix-order] [--json] [--out <file>]` / `design-md export <file> --format dtcg\|css\|tailwind-v4 [--out <file>]` / `design-md diff <base.md> <head.md> [--fail-on-regression] [--json] [--out <file>]` — Validates `DESIGN.md` frontmatter and 7 design-intent sections, resolves anchors, diffs versions, and exports token formats. `--spec-only` skips the DSAF extension checks that the DESIGN.md spec does not define (the `dsaf/design-md-incomplete` notes). |
| `figma-diff` | `dsaf figma-diff --tokens <file-or-dir> (--figma <file> \| --runtime <file>) [--design-md <file>] [--code-connect <dir>] [--prefix <str>] [--auto-design-md] [--format json\|markdown]` — Compares 2, 3, or 4 vertices between Figma variables, W3C tokens, `DESIGN.md`, and shipped runtime styles (requires `--figma`, `--runtime`, or both). |
| `adoption` | `dsaf adoption <target> [--scope <subpath>] [--config <file>] [--profile <name>] [--rule-set <ver>] [--max-file-size <bytes>] [--json] [--out <file>]` — Measures opportunity-weighted component adoption vs. native HTML elements, `{...props}` overrides, `deprecatedProps`, and Mode S `storyCoveragePct`. |
| `ds-manifest` | `dsaf ds-manifest [target] [--format markdown\|json\|dense]` — Emits a non-scoring machine-readable design system contract (`dsaf-ds-manifest/1`). |
| `personas` | `dsaf personas [target] [--depth auto\|quick\|deep] [--json]` — Generates the signal-driven Multi-Axis Persona Matrix and merges `.dsaf/personas.custom.json`. |

## 3. Browser verification and visual craft

| Command | Usage & description |
|---|---|
| `runtime` | `dsaf runtime (<target-or-url>... \| --cdp <port\|url> [--target <match>] \| --storybook <url\|index.json> \| --wiring-before <a> --wiring-after <b>) [options]` — Launches Playwright verification across Chromium, Firefox, or WebKit (`--browser`), viewports (`--extended-viewports`), `--actions`, `--brand`, `--routes`, `--mask`, `--shard`, `--concurrency`, `--lighthouse`, `--no-sandbox`, and `--same-origin-only` (`<target-or-url>` and `--cdp` are mutually exclusive). |
| `inspect` | `dsaf inspect (<target-or-url> \| --cdp <port\|url> [--target <match>]) [--selector <selector>] [--patch <css>] [--interactive] [--json]` — Inspects a single live DOM element or primary landmark/control (piercing open Shadow DOM) for box model, typography, WCAG/APCA contrast, CSS variables, and ARIA state (`<target-or-url>` and `--cdp` are mutually exclusive). |
| `craft-slop` | `dsaf craft-slop <snapshot.json> [--brand <DESIGN.md>] [--out <file>] [--json]` — Evaluates deterministic visual craft checks (concentric radii, sibling control rhythm, typography) and the advisory `0..100` AI-slop score. |

## 4. Governance, baselines, and diffs

| Command | Usage & description |
|---|---|
| `config` | `dsaf config [dir] [--json]` — Prints the resolved `dsaf.config.json` (after `extends` and `locked`) with source paths and SHA-256 hash, or `null` when absent. Exits `2` on invalid policies. |
| `waivers` | `dsaf waivers list [dir] [--expiring] [--days <n>] [--json]` — Lists `.dsaf/waivers.json` entries as `active`, `expiring`, or `expired` (`dsaf-waivers-list/1`). |
| `baseline` | `dsaf baseline write [dir] [--out <file> (default: .dsaf/baseline.json)] [--scope <subdir>] [--profile <gate-profile>] [--rule-set <version>] [--allow-increase] [--json]` / `dsaf baseline prune [dir] --finding-baseline <file> [--out <file>] [--scope <subdir>] [--profile <gate-profile>] [--rule-set <version>] [--json]` / `dsaf baseline --write-baseline <file> --findings <file> [--repo-root\|--target <dir>] [--allow-increase]` — Creates churn-proof `dsaf-finding-baseline/2` snapshots keyed without line numbers and prunes resolved entries. |
| `diff` | `dsaf diff --baseline <old.json> --current <new.json> [--phase before\|after_track_a\|after_track_b] [--allow-regressions] [--ratchet-tolerance <n>] [--cross-os-ratchet] [--out <diff.md>] [--json]` or `--finding-baseline <file> --findings <file> [--repo-root\|--target <dir>] [--profile <gate-profile>] [--rule-set <version>] [--cross-os-ratchet] [--fail-on-new] [--json] [--out <file>]` — Enforces no-silent-regression gates on scorecards or findings. |
| `classify-diff` | `dsaf classify-diff [--base <ref>] [--diff <file>] [--json]` — Classifies a Git diff as `logic-only`, `appearance-only`, or `interaction-affecting`. |
| `scorecard` | `dsaf scorecard --input <file> [--format markdown\|json] [--strict-na]` — Computes weighted scorecards (`U01–U18`, `V01–V11`, `DS01–DS12`) and enforces Hard Floors. |

## 5. AI coding agents, hooks, and maintenance

| Command | Usage & description |
|---|---|
| `setup` | `dsaf setup [target] [--agent claude\|cursor\|codex\|antigravity\|agents\|all] [--scope user\|project] [--with-hook] [--with-ci] [--with-auto-update] [--track-latest] [--no-skill] [--no-mcp] [--dry-run] [--json]` — Installs skills, Model Context Protocol server entries, hooks, and Continuous Integration workflows. |
| `update` | `dsaf update [target] [--check --fail-if-outdated] [--all-agents] [--scope project\|user] [--dry-run] [--offline] [--json]` — Refreshes installed skills, personas, guardrails, pinned workflows, and Model Context Protocol/hook pins. |
| `upgrade` | `dsaf upgrade [target] [flags]` — Alias for `dsaf update`. |
| `guardrails` | `dsaf guardrails [target] [--out <dir>] [--stack <stack>] [--mode S\|C\|P] [--design-md] [--llms-txt] [--llms-full] [--plugin] [--json]` — Generates executable CI checks, agent rule files, `llms.txt`, starter `DESIGN.md`, or standalone plugins. |
| `hook` | `dsaf hook check <file-or-dir> [--tier floor\|reflex\|all] [--changed <ref>] [--jobs <n\|auto>] [--cache] [--sarif <file>]` / `hook stdin [--format claude\|cursor\|codex] [--report-unused-ignores]` / `hook install [--agent claude\|cursor\|codex] [--gate post-edit\|pre-edit\|both] [--dir <project>] [--local] [--track-latest]` — Runs fast static rules on files or live editor edits and installs client hooks. |
| `rules` | `dsaf rules [--for <paths>] [--diff <baseRef>] [--target <dir>] [--format markdown\|json\|dense] [--out <file>]` — Returns only the rules, token guidance, and `DESIGN.md` constraints applying to modified paths (defaults to `--diff HEAD` when omitted; `--for` and `--diff` may be combined). |
| `mcp` | `dsaf mcp` / `dsaf mcp install [--agent claude\|cursor\|codex\|antigravity\|all] [--scope project\|user] [--dir <path>] [--cwd <dir>] [--pin\|--track-latest\|--tag <ver>] [--dry-run] [--json]` — Runs the 16-tool stdio Model Context Protocol server or writes client configurations. |
| `install-skill` | `dsaf install-skill [--agent claude\|cursor\|codex\|antigravity\|agents\|all] [--scope user\|project] [--cwd <dir>] [--dir <path>] [--dry-run] [--json]` — Installs only the `dsaf` agent skill without modifying Model Context Protocol entries. |
| `manifest` | `dsaf manifest [--json]` — Prints the single-source command-line interface and Model Context Protocol manifest (`dsaf-command-manifest/1`). |
| `version` | `dsaf version` (`-v`, `--version`) — Prints the installed DSAF version string. |
| `help` | `dsaf help` (`-h`, `--help`) — Prints the command summary. |

## 6. Key global and pipeline flags

| Flag | Applies to | Description |
|---|---|---|
| `--fail-on <floor\|reflex\|finish\|none>` | `check`, `audit`, `hook check`, `tokens`, `runtime` | Sets the minimum severity tier that fails the run with exit code `1` (default `floor`; `tokens` defaults to `none`). |
| `--profile <name>` | `check`, `audit`, `fix`, `doctor`, `hook check`, `hook stdin`, `tokens`, `adoption`, `runtime`, `baseline`, `diff` | Selects the gate profile: `wcag22-aa` (default), `wcag21-aa`, `design-system`, or `strict`. |
| `--rule-set <version>` | `check`, `audit`, `fix`, `doctor`, `hook check`, `hook stdin`, `tokens`, `adoption`, `runtime`, `baseline`, `diff` | Pins gating rules to those introduced in or before `<version>` (for example `2026.12`). |
| `--config <file>` | `check`, `audit`, `fix`, `doctor`, `hook check`, `hook stdin`, `tokens`, `adoption` | Overrides upward discovery with an explicit `dsaf.config.json`. |
| `--format <fmt>` | `check`, `audit` (`markdown\|json\|sarif\|dense`), `tokens` (`json\|sarif\|dense`), `tokens export` (`dtcg\|css\|tailwind-v4\|ios-swift\|android-xml`), `design-md export` (`dtcg\|css\|tailwind-v4`), `figma-diff` (`json\|markdown`), `scorecard` (`markdown\|json`), `ds-manifest` (`markdown\|json\|dense`), `rules` (`markdown\|json\|dense`), `hook check` (`dense`), `hook stdin` (`claude\|cursor\|codex`) | Chooses the output format (`dense` cuts agent payload size by >= 50% without dropping finding fields). |
| `--jobs <n\|auto>` | `check`, `audit`, `hook check` | Enables multi-threaded worker execution (`auto` = cores minus one). |
| `--cache`, `--cache-dir <dir>` | `check`, `audit`, `hook check` | Reuses keyed per-file scan results from `.dsaf/cache` or a custom directory. |
| `--fail-on-unanalysed` | `check`, `audit`, `hook check` | Exits `1` when zero files were analyzed or any file was skipped. |
| `--fail-on-unused-ignores`, `--report-unused-ignores` | `check`, `audit`, `hook check` (`--report-unused-ignores` also applies to `hook stdin` and `tokens`) | Reports or fails (`exit 1`) on `dsaf-ignore` comments that suppress nothing. |
| `--finding-baseline <file>`, `--scope-new`, `--fail-on-new` | `check`, `audit` | Compares active findings against a churn-proof baseline and fails only on unbaselined findings. |
| `--allow-soft-skip`, `--fail-on-soft-skip` | `check`, `audit` | Controls behavior when browser flags (`--url`, `--storybook`, `--cdp`) are passed without Playwright installed. |
| `--sarif-max-results <n>` | `check`, `audit`, `hook check`, `tokens` | Caps total SARIF 2.1.0 results written to the report. |
| `--max-findings-in-summary <n>`, `--findings-ndjson <file>` | `check`, `audit` | Controls Markdown/summary finding limits and streams uncapped findings to newline-delimited JSON. |

## 7. Environment variables

| Variable | Effect |
|---|---|
| `DSAF_PROFILE` | Sets the default gate profile when `--profile` and `dsaf.config.json` do not specify one. |
| `DSAF_OFFLINE=1` | Disables all npm registry version checks across every command, including `dsaf update` and `dsaf doctor`. |
| `DSAF_NO_UPDATE_CHECK=1` | Suppresses interactive post-command update notices and `dsaf doctor` / GitHub Action registry lookups. |
| `DSAF_MAX_FILE_BYTES` | Overrides the per-file byte size limit (default `1000000`). |
| `DSAF_FILE_TIMEOUT_MS` | Overrides the per-file analysis timeout in milliseconds (default `10000`). |
| `DSAF_NO_SANDBOX=1` | Starts Chromium without its operating system sandbox (equivalent to `--no-sandbox`). |
| `DSAF_CACHE_KEY` | Explicit cache namespace key for sharing `--cache` entries across Continuous Integration runners. |
| `DSAF_UPDATE_CACHE`, `DSAF_UPDATE_CACHE_DIR` | Overrides the file or directory path for `~/.dsaf/update-check.json`. |
| `DSAF_DEBUG=1` | Prints full stack traces on exit code `3` internal failures. |
| `SOURCE_DATE_EPOCH` | Fixes `generated` timestamps to a deterministic Unix epoch seconds value. |
| `NODE_PATH` | Additional module search path used when resolving `playwright`, `axe-core`, or `lighthouse`. |
