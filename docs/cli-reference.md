# Command-Line Reference

DSAF provides **31 commands** plus `dsaf version` (`-v`, `--version`) and `dsaf help` (`-h`, `--help`). Run `npx @cyberskill/dsaf <command> --help` for full flags on any command, or `npx @cyberskill/dsaf manifest --json` to inspect the machine-readable command and Model Context Protocol manifest.

Passing a directory path directly (`npx @cyberskill/dsaf ./apps/web`) acts as shorthand for `dsaf check ./apps/web`.

## 1. Core auditing and diagnostics

| Command | Usage & description |
|---|---|
| `check` | `dsaf check [path] [flags]` — Fast summary check (`dsaf audit --compact`). Accepts all `audit` flags and exits `1` when active findings reach `--fail-on` (default `floor`). |
| `audit` | `dsaf audit <target> [flags]` — Full read-only pipeline emitting HTML reports (`--html audit-output/report.html`), `--sarif`, `--junit`, `--gitlab-codequality`, `--metrics`, `--wcag-summary`, `--findings-ndjson`, `--out <dir>`, and optional `--url`, `--figma`, `--design-md`, `--rtl`. |
| `fix` | `dsaf fix <target> [--dry-run \| --apply --backup] [--rule <id>] [--allow-near] [--lang <tag>]` — Previews or applies deterministic Floor fixes (accessibility, CSS, Tailwind), `DESIGN.md` section ordering repairs, and token replacements that turn a hardcoded color into `var(--token)` (with the literal as fallback outside the token's own file) when exactly one token defined once at `:root` has that exact value (`--allow-near` also applies near matches). `--lang <tag>` sets the language of an `<html>` without one; without it that finding is listed as manual. Respects `.dsaf/rules.json` `protectedFiles`; a rule named with `--rule` is planned even when the profile reports it at Reflex. See [Apply safe automated fixes](getting-started.md#_5-apply-safe-automated-fixes). |
| `recon` | `dsaf recon <dir-or-url> [--json]` — Read-only reconnaissance detecting Audit Mode (`Mode S`, `Mode C`, `Mode P`), Surface Mode (`Persuade`, `Operate`, `Read`, `Experience`), stack, tokens, and `DESIGN.md`. |
| `doctor` | `dsaf doctor [dir] [--scope <subpath>] [--refresh-receipts] [--offline] [--json]` — Read-only 10-check workspace health diagnostic (`cli_and_guardrail_parity`, `tokens_and_docs_freshness`, `edit_time_hook`, `ci_regression_gate`, `runtime_deps`, `waiver_and_floor_hygiene`, `receipt_drift`, `artifact_provenance`, `manifest_coverage`, `cli_update_freshness`), plus 3 conditional checks when applicable (`mcp_entry`, `mcp_stale_config`, `custom_rules`). |
| `integrity` | `dsaf integrity [--json]` — Validates skill payload structure, relative links, preview shell markers, contamination guards, and script self-tests. The self-test suites kept in `skill/scripts/*-selftest.mjs` are not part of the published package: an install skips those scripts (listed under `selfTestsSkipped`), a repository checkout runs them all. |
| `verify` | `dsaf verify` — Full repository isolation, JSON Schema, rule fixture, public API, and cost-budget gate (available inside a source repository clone only). |

## 2. Design systems, tokens, and component adoption

| Command | Usage & description |
|---|---|
| `tokens` | `dsaf tokens <dir-or-file> [--fail-on <tier>] [--sarif <file>] [--format json\|sarif\|dense] [--export dtcg\|css\|tailwind-v4\|ios-swift\|android-xml] [--out <file>]` / `dsaf tokens export [dir-or-file] [--format dtcg\|css\|tailwind-v4\|ios-swift\|android-xml] [--out <file>]` — Validates W3C Design Tokens, light/dark parity, role contrast, scale-aware drift, and stylesheet proliferation. |
| `design-md` | `dsaf design-md <file-or-dir> [--spec-only] [--fix-order] [--json] [--out <file>]` / `design-md export <file> --format dtcg\|css\|tailwind-v4 [--out <file>]` / `design-md diff <base.md> <head.md> [--fail-on-regression] [--json] [--out <file>]` — Validates `DESIGN.md` frontmatter and 7 design-intent sections, resolves anchors, diffs versions, and exports token formats. `--spec-only` skips the DSAF extension checks that the DESIGN.md spec does not define (the `dsaf/design-md-incomplete` notes). |
| `figma-diff` | `dsaf figma-diff --tokens <file-or-dir> (--figma <file> \| --runtime <file>) [--design-md <file>] [--code-connect <dir>] [--prefix <str>] [--auto-design-md] [--format json\|markdown]` — Compares 2, 3, or 4 vertices between Figma variables, W3C tokens, `DESIGN.md`, and shipped runtime styles (requires `--figma`, `--runtime`, or both). |
| `adoption` | `dsaf adoption <target> [--scope <subpath>] [--config <file>] [--profile <name>] [--rule-set <ver>] [--max-file-size <bytes>] [--json] [--out <file>]` — Measures opportunity-weighted component adoption vs. native HTML elements, `{...props}` overrides, `deprecatedProps`, and Mode S `storyCoveragePct`. Also reports informational indirect adoption through local TSX/JSX wrapper components, one level deep (`indirect`, `adoptionIncludingWrappers`, and a list of local components that bypass the design system); gating keeps using `componentAdoptionPct`. See [indirect adoption through local wrappers](design-system-auditing.md#indirect-adoption-through-local-wrappers). |
| `ds-manifest` | `dsaf ds-manifest [target] [--format markdown\|json\|dense]` — Emits a non-scoring machine-readable design system contract (`dsaf-ds-manifest/1`). |
| `personas` | `dsaf personas [target] [--depth auto\|quick\|deep] [--json]` — Generates the signal-driven Multi-Axis Persona Matrix and merges `.dsaf/personas.custom.json`. |

## 3. Browser verification and visual craft

| Command | Usage & description |
|---|---|
| `runtime` | `dsaf runtime (<target-or-url>... \| --cdp <port\|url> [--target <match>] \| --storybook <url\|index.json> \| --wiring-before <a> --wiring-after <b>) [options]` — Launches Playwright verification in Chromium, or in WebKit or Firefox with `--browser` ([what each engine covers](browser-verification.md#browser-engines)), viewports (`--extended-viewports`), `--actions`, `--brand`, `--routes`, `--mask`, `--shard`, `--concurrency`, `--target-timeout`, `--lighthouse`, `--no-sandbox`, and `--same-origin-only` (`<target-or-url>` and `--cdp` are mutually exclusive). |
| `inspect` | `dsaf inspect (<target-or-url> \| --cdp <port\|url> [--target <match>]) [--selector <selector>] [--patch <css>] [--interactive] [--json]` — Inspects a single live DOM element or primary landmark/control (piercing open Shadow DOM) for box model, typography, WCAG contrast, CSS variables, and ARIA state (`<target-or-url>` and `--cdp` are mutually exclusive). |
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
| `update` | `dsaf update [target] [--check --fail-if-outdated] [--all-agents] [--scope project\|user] [--dry-run] [--offline] [--json]` — Refreshes installed skills, personas, guardrails, pinned workflows, and Model Context Protocol/hook pins. A `target` means that project only, also with `--all-agents`; installs in the home directory need `--scope user`, or `--all-agents` without a target. |
| `upgrade` | `dsaf upgrade [target] [flags]` — Alias for `dsaf update`. |
| `guardrails` | `dsaf guardrails [target] [--out <dir>] [--stack <stack>] [--mode S\|C\|P] [--design-md] [--llms-txt] [--llms-full] [--plugin [--plugin-name <slug>]] [--json]` — Generates executable CI checks, agent rule files, `llms.txt`, starter `DESIGN.md`, or standalone plugins. The generated workflow and `AGENTS-dsaf-rules.md` call the checker in the `--out` directory (`.dsaf-guardrails` when `--out` lies outside the target). Flags the chosen output would ignore exit `2`: `--stack`, `--mode`, `--design-md` or `--plugin-name` with `--llms-txt` / `--llms-full`, `--design-md` with `--plugin`, and `--plugin-name` without `--plugin`. |
| `hook` | `dsaf hook check <file-or-dir> [--tier floor\|reflex\|all] [--changed <ref>] [--jobs <n\|auto>] [--cache] [--sarif <file>]` / `hook stdin [--format claude\|cursor\|codex] [--report-unused-ignores]` / `hook install [--agent claude\|cursor\|codex] [--gate post-edit\|pre-edit\|both] [--dir <project>] [--local] [--track-latest]` — Runs fast static rules on files or live editor edits and installs client hooks. The hook runs the per-file source rules; `dsaf/named-color`, `dsaf/off-grid-spacing`, `dsaf/off-scale-font-size`, `dsaf/off-scale-radius`, `dsaf/off-scale-spacing`, `dsaf/off-scale-z-index` and `dsaf/tailwind-theme-contract` run only in the project token scan of `dsaf check` and `dsaf tokens`, as do the DTCG token-file rules and the project-level, DESIGN.md and craft rules. |
| `rules` | `dsaf rules [--for <paths>] [--diff <baseRef>] [--target <dir>] [--format markdown\|json\|dense] [--out <file>]` — Returns only the rules, token guidance, and `DESIGN.md` constraints applying to modified paths (defaults to `--diff HEAD` when omitted; `--for` and `--diff` may be combined). |
| `mcp` | `dsaf mcp` / `dsaf mcp install [--agent claude\|cursor\|codex\|antigravity\|all] [--scope project\|user] [--dir <path>] [--cwd <dir>] [--pin\|--track-latest\|--tag <ver>] [--dry-run] [--json]` — Runs the 16-tool stdio Model Context Protocol server or writes client configurations. |
| `install-skill` | `dsaf install-skill [--agent claude\|cursor\|codex\|antigravity\|agents\|all] [--scope user\|project] [--cwd <dir>] [--dir <path>] [--force] [--dry-run] [--json]` — Installs only the `dsaf` agent skill without modifying Model Context Protocol entries. An existing non-empty destination that is not a DSAF skill install (no `SKILL.md` with `name: dsaf`) is refused with exit code 2; pass `--force` to replace its contents. |
| `manifest` | `dsaf manifest [--json]` — Prints the single-source command-line interface and Model Context Protocol manifest (`dsaf-command-manifest/1`). |
| `version` | `dsaf version` (`-v`, `--version`) — Prints the installed DSAF version string. |
| `help` | `dsaf help` (`-h`, `--help`) — Prints the command summary. |

## 6. Key global and pipeline flags

| Flag | Applies to | Description |
|---|---|---|
| `--fail-on <floor\|reflex\|finish\|none>` | `check`, `audit`, `hook check`, `tokens`, `runtime` | Sets the minimum severity tier that fails the run with exit code `1` (default `floor`; `tokens` defaults to `none`). |
| `--profile <name>` | `check`, `audit`, `fix`, `doctor`, `hook check`, `hook stdin`, `tokens`, `adoption`, `runtime`, `baseline`, `diff` | Selects the gate profile: `wcag22-aa` (default), `wcag21-aa`, `design-system`, or `strict`. |
| `--rule-set <version>` | `check`, `audit`, `fix`, `doctor`, `hook check`, `hook stdin`, `tokens`, `adoption`, `runtime`, `baseline`, `diff` | Pins gating rules to those introduced in or before `<version>` (for example `2026.12`). |
| `--config <file>` | `check`, `audit`, `fix`, `doctor`, `hook check`, `hook stdin`, `tokens`, `adoption`, `runtime` (only for `externalVarPrefixes`) | Overrides upward discovery with an explicit `dsaf.config.json`. |
| `--format <fmt>` | `check`, `audit` (`markdown\|json\|sarif\|dense`), `tokens` (`json\|sarif\|dense`), `tokens export` (`dtcg\|css\|tailwind-v4\|ios-swift\|android-xml`), `design-md export` (`dtcg\|css\|tailwind-v4`), `figma-diff` (`json\|markdown`), `scorecard` (`markdown\|json`), `ds-manifest` (`markdown\|json\|dense`), `rules` (`markdown\|json\|dense`), `hook check` (`dense`), `hook stdin` (`claude\|cursor\|codex`) | Chooses the output format (`dense` cuts agent payload size by >= 50% without dropping finding fields). |
| `--jobs <n\|auto>` | `check`, `audit`, `hook check` | Enables multi-threaded worker execution. `auto` starts one worker per 200 files to scan, at most 4 and at most CPU cores minus one (under 400 files it runs sequentially); `<n>` starts exactly `n` workers (never more than files). See [Worker threads](#worker-threads). |
| `--cache`, `--cache-dir <dir>` | `check`, `audit`, `hook check` | Reuses keyed per-file scan results from `.dsaf/cache` or a custom directory. |
| `--fail-on-unanalysed` | `check`, `audit`, `hook check` | Exits `1` when zero files were analyzed or any file was skipped. |
| `--gate-vendored` | `check`, `audit`, `hook check` | Findings in files that declare themselves vendored or generated gate like authored code. Without it (the default under every profile, `strict` included) they are reported at `Finish` with `demotedBy: "vendored:<marker>"` and the files are listed in `files.vendored`; a marker comment alone moves `Reflex` findings only, and `Floor` findings move when the config lists the file under `vendored` or sets `trustVendoredMarkers`. Config key `gateVendored`; MCP `gateVendored`; GitHub Action input `gate-vendored`. See [Vendored and generated files](configuration.md#vendored-and-generated-files). |
| `--fail-on-unused-ignores`, `--report-unused-ignores` | `check`, `audit`, `hook check` (`--report-unused-ignores` also applies to `hook stdin` and `tokens`) | Reports or fails (`exit 1`) on `dsaf-ignore` comments that suppress nothing. |
| `--finding-baseline <file>`, `--scope-new`, `--fail-on-new` | `check`, `audit` | Compares active findings against a churn-proof baseline and fails only on unbaselined findings. |
| `--changed-lines <git-ref>` | `check`, `audit`, `hook check` | Gates only findings whose element or declaration the diff touched (lines added, modified or deleted) since the merge base of `<git-ref>` and `HEAD` (committed, staged, unstaged and untracked changes). Every other finding is still reported with `scope: "pre-existing"` and does not affect the exit code. No baseline file needed. See [Changed-lines gating](#changed-lines-gating). |
| `--out <dir>` | `check`, `audit` | Writes `audit-summary.json`, `audit-summary.md`, `recon.json` and `tokens.json` (plus the reports of the phases that ran) into `<dir>`. When `<dir>`, or the directory of any other report path (`--sarif`, `--html`, `--junit`, `--gitlab-codequality`, `--metrics`, `--wcag-summary`, `--findings-ndjson`), lies inside a directory coding agents or editors load instructions or settings from (`.claude`, `.cursor`, `.github`, `.codex`, `.agents`, `.windsurf`, `.git` and the others listed under [Report output directories](ai-agents.md#report-output-directories)), the run prints a warning on stderr and writes anyway: the path was typed by a person. The MCP tool `dsaf_audit` refuses the same locations. |
| `--allow-soft-skip`, `--fail-on-soft-skip` | `check`, `audit` | Controls behavior when browser flags (`--url`, `--storybook`, `--cdp`) are passed without Playwright installed. |
| `--sarif-max-results <n>` | `check`, `audit`, `hook check`, `tokens` | Caps total SARIF 2.1.0 results written to the report. |
| `--max-findings-in-summary <n>`, `--findings-ndjson <file>` | `check`, `audit` | Controls Markdown/summary finding limits and streams uncapped findings to newline-delimited JSON. |
| `--ds-css <path>`, `--include-demos` | `check`, `audit` | Passes external design-system stylesheet paths (`--ds-css`, repeatable) for cross-file custom property/token resolution or includes demo/sandbox folders normally skipped (`--include-demos`). |
| `--preview-href <href>` | `check`, `audit` | Links generated HTML audit reports (`--html`) to a live preview page. |
| `--axe <path>`, `--executable-path <path>`, `--theme-toggle <sel>`, `--no-hide-overlays` | `check`, `audit`, `runtime` | Configures local `axe-core` script injection, Chromium executable path, dark/light theme switcher selector, and overlay visibility during runtime screenshots. |
| `--zero-js`, `--focus-aaa`, `--reflow-400`, `--max-accent-area <n>` | `check`, `audit`, `runtime` | Enables zero-JS hydration check, AAA focus visibility check, 400%/320px reflow check, and accent-area craft threshold (`0 < n <= 1`). |
| `--annotate-failures`, `--inline-screenshots` | `check`, `audit`, `runtime` | Captures annotated Playwright element overlays (`--annotate-failures`) and embeds base64 screenshots in HTML reports (`--inline-screenshots`). |

### Changed-lines gating

`dsaf check . --changed-lines origin/main` fails a pull request only for problems in the code it adds, modifies or deletes. DSAF computes the merge base of the reference and `HEAD`, then diffs that commit against the working tree, so committed, staged and unstaged edits all count, and untracked files count as new. It runs a constant number of Git commands per run with the same hardened Git invocation as `--changed`, whatever the number of files (see [Git commands on the audited repository](network-and-privacy.md#_7-git-commands-on-the-audited-repository)). A line whose only difference is its line ending is not a changed line, so a checkout with LF in the repository and CRLF in the working tree (`core.autocrlf`, the Git for Windows default) is compared line by line like any other.

Each finding gets a `scope`:

| `scope` | Meaning | Gates? |
|---|---|---|
| `changed` | The diff touched the element or declaration the finding is about, or the file is new (added or untracked: every line is new). A line counts as changed when it was added or modified, or when it sits directly before or after removed lines. The finding's span runs from its line to the closing `>` of the opening tag (a finding on a line inside a multi-line opening tag spans the whole tag) or, for a declaration, to its `;` or `}`, at most 40 lines; an unclosed construct takes the whole 40 lines. The finding gates when any line of its span changed: deleting the `alt` line of a multi-line `<img>`, replacing the `aria-label` line of a multi-line `<button>`, or deleting the line just above a single-line element all gate. A file-level finding (no line, line 1 of a `.json` file, or, in a `.json` token file, a finding that depends on other tokens or on a group's `$type`: `dsaf/dtcg-unresolved-ref`, `dsaf/dtcg-circular-ref`, `dsaf/dtcg-type-mismatch`, `dsaf/dtcg-missing-type`, `dsaf/dtcg-invalid-color`, `dsaf/dtcg-invalid-dimension`, `dsaf/dtcg-invalid-font-weight`, `dsaf/dtcg-invalid-composite` and the colour pair rules `dsaf/dtcg-contrast-fail`, `dsaf/token-skeleton-contrast`, `dsaf/token-syntax-contrast`, `dsaf/token-cvd-indistinct`, `dsaf/token-grade-contrast`) is `changed` when its file has at least one changed hunk. The DTCG findings that read only their own key (`dsaf/dtcg-legacy-key`, `dsaf/dtcg-invalid-name`) sit on the line of their token and gate when that token changed. | Yes |
| `pre-existing` | The finding sits in an existing file and no line of its span changed (an edit or deletion further away, for example), including every line of a file that was only renamed. | No |
| `project` | The finding is about the project rather than a source line: `dsaf/new-drift-finding`, `dsaf/regression-detected`, `dsaf/ci-soft-skip`, runtime (browser) findings, `dsaf/waiver-receipt-drift`, `dsaf/provenance-stale`, `dsaf/manifest-coverage-gap`, central waiver findings in `.dsaf/waivers.json`, and any finding whose path is not a file under the target (adoption totals, for example). This mode never demotes them. | Yes |

`ciGate` counts only gating findings and adds `ciGate.preExisting` (by tier); `changedLines` in the JSON summary gives the base reference, merge base and the count per scope. Every finding stays in every output: JSON and `--findings-ndjson` carry `scope`; SARIF sets `baselineState` (`unchanged` for pre-existing, `new` otherwise) and `properties.scope`; JUnit does not report a pre-existing finding as a `<failure>`, whatever tier `--fail-on` gates; GitLab Code Quality entries carry `scope`; `--github` annotations turn pre-existing findings into notices; `--format dense` adds a `CHANGED_LINES|...` line and `scope=pre-existing` on those findings; the text summary prints how many findings were on changed lines and how many were pre-existing.

With `--finding-baseline`, a finding gates only when it is both on a changed line and not baselined: `--fail-on-new` fails only for new findings on changed lines (`findingBaselineDiff.newOnChangedLinesCount`), and `dsaf/new-drift-finding` counts only those. `--scope-new` still drops baselined findings from the output. Without `--changed-lines`, nothing changes and no finding has a `scope` field.

The mode fails with exit `2` and a message, before any scan, when the target is not inside a Git work tree, the reference is unknown or invalid, or no merge base is reachable (a shallow clone: fetch the base branch with enough history, for example `actions/checkout` with `fetch-depth: 0`). It never falls back to gating nothing.

Limits: the span is derived from the source text, not from a parser, so it errs toward gating a finding near a change. A finding whose cause is outside its own element (a label removed from another element, or a token changed in another file) is reported as pre-existing. A file renamed without `git mv` or `git add` shows up as a new untracked file, so all of its findings gate.

`dsaf hook check` takes the same option with the same rules, exit codes and errors: findings get a `scope`, `dsaf-hook/1` JSON gains the `changedLines` block, text output adds a `DSAF_HOOK_CHANGED_LINES:` line and tags pre-existing findings, `--format dense` adds the `CHANGED_LINES` line and SARIF sets `baselineState`. Combined with `--changed <git-ref>`, it scans only the changed files and gates only on their changed lines, which is the fast path for a pre-commit or agent hook: `dsaf hook check . --changed origin/main --changed-lines origin/main`. The stdin editor-hook mode (`dsaf hook stdin`) does not take it: it checks the one file the editor sends and has no base reference. The MCP tools `dsaf_audit` and `dsaf_hook_check` take it as `changedLines`, and the GitHub Action as its `changed-lines` input.

### Worker threads

`--jobs` runs the per-file part of `check`, `audit` and `hook check` in worker threads. Findings and their order are the same for every job count. Each worker is a separate V8 heap that loads the scanners, so it adds roughly 80 to 100 MB of peak memory, and discovery, the whole-repository token and adoption phases and the report stay on one thread, so the speed-up levels off after a few workers.

`--jobs auto` therefore sizes the pool by the workload: one worker per 200 files to scan, at most 4, and at most CPU cores minus one. A project under 400 files runs sequentially, and a 2-core CI runner always does. The token scan of `check` reuses the threads the hook phase already started instead of starting its own. `--jobs <n>` starts exactly `n` workers (never more than there are files), whatever the core count.

As an example, not a guarantee: on a 12-core Apple-silicon laptop scanning a public repository with 714 analysed files, one job took about 3.8 s with about 0.48 GB peak memory, `--jobs auto` (3 workers) about 2.1 s with about 0.7 GB, and 11 workers (what `auto` used to start on that machine) about 2.5 s with 1.4 GB. On four copies of the same repository (about 2,900 files), one job took about 12 s and 0.5 GB, 4 workers about 5.8 s and 0.9 GB, and 6 workers about 5.5 s and 1.2 GB.

## 7. Environment variables

| Variable | Effect |
|---|---|
| `DSAF_PROFILE` | Sets the default gate profile when `--profile` and `dsaf.config.json` do not specify one. |
| `DSAF_OFFLINE=1` | Disables all npm registry version checks and the `git ls-remote` release tag check across every command, including `dsaf update` and `dsaf doctor`. |
| `DSAF_NO_UPDATE_CHECK=1` | Suppresses interactive post-command update notices and `dsaf doctor` / GitHub Action registry lookups. |
| `DSAF_MAX_FILE_BYTES` | Overrides the per-file byte size limit (default `1000000`), including in the generated `check-design-discipline.mjs` guardrail checker, where `0` disables the limit. |
| `DSAF_FAIL_ON_SKIPPED=1` | Makes the generated `check-design-discipline.mjs` checker exit `1` when it skips an in-scope file. Every skipped file is listed on `DSAF_DISCIPLINE_SKIPPED` output with its path and reason (too large, binary, minified, or unreadable) whether or not this is set. |
| `DSAF_FILE_TIMEOUT_MS` | Overrides the per-file analysis timeout in milliseconds (default `10000`). |
| `DSAF_TARGET_TIMEOUT=<seconds>` | Time limit for one page in a browser run (default `120`, `0` turns it off; `--target-timeout` on `dsaf runtime` and `dsaf inspect`). Also applies to the browser part of `dsaf check` and `dsaf audit`. |
| `DSAF_NO_SANDBOX=1` | Starts Chromium without its operating system sandbox (equivalent to `--no-sandbox`). |
| `DSAF_MCP_ROOTS` | Directories the Model Context Protocol server may read, separated by `:` (`;` on Windows). Replaces the roots the client lists and the start directory ([Workspace roots](ai-agents.md#workspace-roots-which-paths-a-tool-call-may-name)). |
| `DSAF_MCP_CALL_TIMEOUT_MS` | Time limit of one Model Context Protocol tool call in milliseconds (default `120000`). |
| `DSAF_CACHE_KEY` | Explicit cache namespace key for sharing `--cache` entries across Continuous Integration runners. |
| `DSAF_UPDATE_CACHE`, `DSAF_UPDATE_CACHE_DIR` | Overrides the file or directory path for `~/.dsaf/update-check.json`. |
| `DSAF_DEBUG=1` | Prints full stack traces on exit code `3` internal failures. |
| `SOURCE_DATE_EPOCH` | Fixes `generated` timestamps to a deterministic Unix epoch seconds value. |
| `NODE_PATH` | Additional module search path used when resolving `playwright`, `axe-core`, or `lighthouse`. |
