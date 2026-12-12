# Release notes

Release notes for DSAF (`@cyberskill/dsaf`), newest first. Versions are `YYYY.M.N`: the year and month of the release, then a counter `N` that only goes up and does not restart with a new month (`2026.12.1`, `2026.12.2`, `2027.1.3`).

## Unreleased

### Behaviour change

- `dsaf/runtime-contrast` on a control with its own text label. A button or link whose border is below 3:1 but which has a text label is not a WCAG 1.4.11 failure, and the finding already said so in its message. It was reported at the Reflex tier with severity `warning`, which read as a defect. It is now reported at the Finish tier with severity `note`. It still never fails the default gate. It no longer counts under `--fail-on reflex` and counts under `--fail-on finish` instead. Real contrast failures (text, hover text, and the boundary of an input, select or textarea) stay at Floor.
- `dsaf/design-md-contrast-fail` now also checks DESIGN.md components. A component that sets both `textColor` and `backgroundColor` (also `color` with `background` or `background-color`), directly or through `{colors.x}` references, fails below WCAG 2.2 AA 4.5:1, as the reference DESIGN.md linter reports. Before, only semantic color pairs such as `ink` on `canvas` were checked, so `textColor: "{colors.muted}"` on `backgroundColor: "{colors.surface}"` passed silently. The rule is stable, so a DESIGN.md with such a component now fails `dsaf design-md` and can fail the gate.
- New experimental DTCG rules in `dsaf tokens` and `dsaf check`. They report at their tier, but like every experimental rule they only fail a gate under `--profile strict`. `dsaf/dtcg-invalid-color` (Floor): a color token whose value is not a color, such as a 5-digit hex, an empty string, an `rgb()` channel above 255, or a DTCG 2025.10 color object with an unknown `colorSpace` or without 3 numeric components. `dsaf/dtcg-invalid-dimension` (Floor): a dimension token that is not a number with a unit, or a dimension object whose `value` is not a number or whose `unit` is not `px` or `rem`. `dsaf/dtcg-type-mismatch` (Floor): an alias or `$ref` that points at a token of another `$type`. `dsaf/dtcg-missing-type` (Reflex): a token with no `$type` on itself or any ancestor group; this used to appear only as the `missingTypeIssues` counter. `dsaf/dtcg-legacy-key` (Reflex): un-prefixed `value` or `type` keys in a file that otherwise uses `$value`. The string syntax and the DTCG 2025.10 object syntax are both accepted, also mixed in one file. `dsaf tokens` text output now lists the DTCG findings, and its JSON gains `dtcg.valueIssues` (additive in `dsaf-tokens/2`).
- `dsaf/off-grid-spacing` also reads `rem` lengths, at the 16px root: `padding: 0.8125rem` is reported as `0.8125rem (13px)`, `gap: 0.5rem` is not. It also covers `grid-gap`, `grid-row-gap` and `grid-column-gap` (`gridGap` and the others in JS style objects), the legacy names of `gap`, `row-gap` and `column-gap`. Negative values were already reported; `margin-top: -3px` and `gap: 10px` stay clean, as before, under the documented hairline (up to 4px) and half-step (6, 10, 14) allowances. A project that passed the gate can now fail it on `rem` spacing.
- `dsaf/tailwind-arbitrary` also reports arbitrary px font sizes: `text-[11px]`, `text-[length:11px]`, `text-[13px]/5` and `[font-size:11px]`. Theme sizes (`text-sm`), `text-[length:var(--x)]`, `text-(--x)` and `rem` sizes stay clean, as for spacing. With a type scale the finding names the nearest font-size token.
- New experimental declaration rules (Reflex, `warning`). Like every experimental rule they only fail a gate under `--profile strict`, and under `--rule-set 2026.12.4` they are reported at Finish. `dsaf/named-color`: a CSS named color (`color: red`, `outline: 2px solid blue`) in a stylesheet or `<style>` block; `white` and `black` are reported only when a color token has exactly that value, and keywords (`inherit`, `transparent`, `currentColor` ...), strings, selectors, custom properties and function arguments are not colors. `dsaf/off-scale-font-size`: a px or rem `font-size` (or `font` shorthand size) that is not on the project's font-size token scale, with the nearest token; a project without font-size tokens gets none. `dsaf/off-scale-z-index`: an integer `z-index` that is not on the `--z-*` / `--z-index-*` / `--zIndex-*` token scale; -1 to 1 are left alone, 9999 and above stay with `dsaf/css-proliferation`, and a project without z-index tokens gets none. `dsaf/style-object-color`: a hex or functional color in a plain JS/TS style object such as `export const styles = { root: { backgroundColor: "#f1f5f9" } }`, which no rule saw before; token and theme modules, data records with non-CSS keys, JSX props and lines already reported as `dsaf/hardcoded-color` are skipped.
- `rule-api.mjs` gains a `declaration` surface for `defineRule` (`properties`, `sources`, `context.scales`, `context.matchScale`), documented in `docs/writing-a-rule.md`. The four rules above are written on it.
- New experimental rule `dsaf/design-md-missing-primary` (Reflex): DESIGN.md `colors` define no `primary` color, which the reference DESIGN.md linter warns about.
- `dsaf design-md --spec-only` (MCP `dsaf_design_md`: `specOnly: true`) skips the `dsaf/design-md-incomplete` notes, which check things the DESIGN.md spec does not define (light/dark parity, interactive state tokens, reduced motion, RTL, focus ring, and the seven design-intent sections). Without the flag nothing changes, except that each of those notes now says it is a DSAF extension beyond the DESIGN.md spec. The JSON report gains `specOnly` (additive in `dsaf-design-md/1`).
- DSAF no longer scans its own output. An HTML report written to a directory other than `audit-output` was discovered as a project file on the next run, and its CSS variables joined the project's token set, so a hardcoded color could turn from `novel` into `near` a report variable such as `--warn-fg`. The HTML report now carries `<meta name="generator" content="dsaf <version>">`, and file discovery and token extraction (`check`, `audit`, `tokens`, `hook check`, `recon`, `adoption`) skip every file with that marker, every JSON artifact whose first key is a `"schema": "dsaf-..."` value, and the current run's own `--out`, `--html`, `--sarif`, `--junit`, `--gitlab-codequality`, `--metrics`, `--wcag-summary`, `--findings-ndjson` and `--cache-dir` paths. Findings, token data and the `discovered`/`analysed` counts are the same before and after an audit; the skipped files are counted in the new optional `files.generatedCount` and `files.generated` fields (`dsaf-audit/1`, `dsaf-hook/1`) and as `N DSAF report files ignored` on the `Files:` line.

### Releases

- Until general availability the release workflow also points the npm dist-tag `latest` at each version it publishes to `next`, so the npm page and a plain `npm install` show the current version.

### Benchmark

- `benchmarks/comparison/` is a harness that installs pinned versions of seven other accessibility tools, runs them and DSAF on the same 78 pages (the 21 forensic defect pages, clean controls and 47 official W3C ACT test cases) and scores them with one rule. `benchmarks/accuracy/COMPARISON.md` is generated from its results and replaces the earlier comparison, which used results recorded by a third party. The static-linter and speed tables of the earlier comparison were not re-run and are removed.

### Hardening and fixes

- Hardened security and repo-containment boundaries across runtime output flags (`--screenshot`, `--annotate-failures`, `--out`), `DSAF_NO_TARGET_PEERS=1` `process.cwd()` peer lookup, `node_modules` symlink/`main` path validation, `file://` realpath checks, POSIX backslash normalization in output containment checks, atomic `O_NOFOLLOW` output writers (`writeValidatedOutputFile`, `writeValidatedBinaryFile`) and cache writes, external symlink containment across `DESIGN.md` (`audit`, `--fix-order`, `export`, `diff`), `generate-guardrails`, `dsaf-hook` CSS/static-ref scanning, `audit-pipeline` directory inputs, `--write-baseline --findings`, locale JSON, CODEOWNERS, `.dsaf/rules.json`, linear-time glob/regex matchers across `config.mjs`, `dsaf-hook`, `audit-adoption`, `recon`, and `audit-tokens`, Markdown inline escaping in `generate-personas`, and multi-pass CSS/backtick/YAML export sanitization.
- Hardened gate and pipeline reliability: `ci-report`, `audit-pipeline`, `audit-tokens`, `audit-adoption`, `audit-diff`, `audit-craft-slop`, `compute-scorecard`, `doctor`, `dsaf-hook`, `fix-floor`, `mcp-server`, `worker-pool`, `report-formats`, `rule-api`, `config.mjs` (linear-time glob NFA + CLI errors), and `bin/dsaf.mjs` (`config.ignores` enforcement across tokens/adoption/pipeline/doctor, profile-aware `--tier reflex`/`--tier floor` and Reflex-to-Floor `config.rules` promotion in `dsaf-hook`, pre-edit stdin hook fail-closed `deny` across corrupt/empty/symlink/missing-content payloads and pre-scan config/`--ds-css` failures, bounded regular-file/streaming input checks across HTML report / Storybook / `--actions` / `craft-slop` / setup / update cache / `fix-floor` / `ci-report`, $O(N \log N)$ sweep-line open-tag, span, bracket, and directive scanners across `ci-report` / `dsaf-hook` / `generate-guardrails` / `audit-tokens`, `applyCentralWaivers` policy-gating across all callers, `audit-adoption` malformed `dsaf-ignore` reporting, `doctor` promoted-unused-ignore floor accounting, plugin-layout `command-manifest` / `verify-repo` integrity verification, benchmark ratchet & CI hardening, `dsaf fix` / MCP `dsaf_fix_preview` policy and `locked` enforcement, `doctor --scope` Check 6 waiver hygiene, `--profile`/`--rule-set`/`--config`/waiver propagation across MCP and `hook stdin`, `--allow-soft-skip --fail-on-soft-skip` exit `1` verdict parity, lossless dense MCP output across catalog/export/diff/inspect tools, `--rule-set` array serialization, strict exit codes including `ERR_PARSE_ARGS_*`, `dsaf-error/1` envelopes, and JS API `config`/`waivers` validation).
- Hardened CI, action, and release tooling: unchecked `mktemp -d`, temp prefix cleanup across `audit` and `doctor`, and stale artifact guards in `action.yml`, update notice sanitization, `persist-credentials: false` on Pages deploy, resilient localhost preview polling in `ci.yml`, `Object.hasOwn`/containment and CLI entrypoint guard in `benchmarks/comparison/run.mjs`, strict forensic/comparison argument and capture checks in benchmark runners with `COMPARISON.md` scoring alignment, and strict semver line matching (`+` prerelease/build support) in `scripts/bump-version.mjs`.
- Aligned 17 JSON schemas (`dsaf-adoption-1`, `dsaf-tokens-2`, `dsaf-audit-1`, `dsaf-doctor-1`, `dsaf-scores-2`, `dsaf-runtime-2`, `dsaf-runtime-actions-1`, `dsaf-figma-diff-1`, `dsaf-inspect-1`, `dsaf-update-1`, `dsaf-finding-baseline-2`, `dsaf-baseline-prune-1`, `dsaf-design-md-1`, `dsaf-ds-manifest-1`, `dsaf-craft-slop-1`, `dsaf-personas-1`, `dsaf-waivers-list-1` plus `docs/public/schemas/` parity), updated documentation (`README.md`, `ci-recipes.md`, `configuration.md`, `docs/index.md`, `docs/getting-started.md`, `docs/network-and-privacy.md`, `docs/api.md`, `docs/exit-codes.md`, `docs/releasing.md`, `schemas.md`, `skill/SKILL.md`, `skill/references/mode-conformance.md`, `skill/references/scoring-model.md`), and fixed VitePress button/link focus rings, prose/list code-block overflow, outline scrollbar margin, and nav `activeMatch` in `docs/.vitepress/theme/custom.css` and `docs/.vitepress/config.mjs`.
- The `dsaf check` summary shows each listed finding's message after its location (one line, long messages cut with `...`), so the offending value and the nearest token are visible without `--json`. When findings are hidden it prints how many and the `dsaf check <target> --format dense` command that lists all of them. Machine-readable outputs (`--json`, `--format dense`, NDJSON, SARIF, JUnit, GitLab) are unchanged.
- The `Next:` hint of `dsaf check` suggests `dsaf fix <target> --dry-run` only when a reported finding would be planned by it (its rule is `fixable` in the rule metadata and the finding is Floor or not demoted by the profile or config); it adds `--profile` when the run used a non-default profile. Otherwise Floor failures point to the rule reference instead of a dry run that plans nothing. `check` still does not run the fix planner.
- `dsaf <command> --help` shows `dsaf <command> ...` instead of the internal `node skill/scripts/<file>.mjs ...` form for every command (bin/dsaf.mjs sets `DSAF_CLI_COMMAND`, read by `cliUsage()` in `command-manifest.mjs`); running a script directly with `node` keeps the script form. `dsaf integrity` checks every command's help.
- `docs/concepts.md` documents the color distance in drift messages (`ΔE=...`): ΔE<sub>OK</sub>, the Euclidean distance in OKLab with lightness on a `0` to `1` scale, and the `exact` (at most `0.0001`), `near` (at most `0.04`) and `novel` thresholds, plus the `2px` spacing and radius threshold.

### Documentation

- Comprehensive documentation overhaul positioning DSAF as the **Design System Audit Framework**, standardizing on American English, and eliminating unnecessary abbreviations across `README.md`, VitePress `docs/`, CLI help/manifests, Claude plugin docs, community templates, benchmarks, and `skill/` references.
- Added six new VitePress guides (`concepts.md`, `design-system-auditing.md`, `browser-verification.md`, `ai-agents.md`, `cli-reference.md`, and `benchmarks.md`), refreshed `docs/public/assets/og-card.png`, and added VitePress subpage accessibility polish (`forced-colors` sidebar group borders and desktop WCAG 2.4.11 navbar/sidebar positioning).
- Standardized HTML report guidance to `--html audit-output/report.html --out ./audit-output` across documentation, `dsaf help`, and `audit-pipeline.mjs`.
- The skill references name Firefox next to Chromium and WebKit for `--browser` and list the 20 WAI-ARIA patterns that are checked, 14 of them with keyboard probes.
- The website is built with VitePress from `docs/`. The reference pages (configuration, exit codes, CI recipes, network and privacy, Node API, JSON Schemas, rule reference, writing a rule, releasing) are now on the site with a sidebar and search, next to a new getting started page. The demo pages, the schema URLs and the images keep their addresses; their files moved to `docs/public/`.

## v2026.12.5 (2026-12-11)

- Merge pull request #30 from cyberskill-official/chore/merge-commits-only
- chore(ci): switch release PR merges to merge commits only
- fix(ci): replace deprecated app-id input with client-id in publish.yml (#29)
- docs(agents): add root AGENTS.md and CLAUDE.md instructions (#28)
- feat(cla): add org-wide read-only cla-check workflow and CLA docs (#26)
- feat(release): unify manual publish.yml release flow, GA latest, and signed bump PRs (#25)
- Improvement (#24)
- docs: overhaul documentation for Design System Audit Framework (#23)
- feat(plugin): pass directory profile, cap SKILL.md description <=1024, package release zips (#22)
- feat(plugin): add standalone Claude plugin manifest and plugins hub dispatch (#21)
- fix(docs): configure VitePress base and site URLs for dsaf.cyberskill.world (#20)
- docs: VitePress site; benchmark: reproducible comparison harness; fix: contrast advice on labelled controls is Finish; ci: latest follows next until GA; docs follow-ups (#15, #16, #17, #18) (#19)

## v2026.12.4 (2026-12-08, dist-tag `next`): documentation and benchmark

No rule, gate or exit code changed in this release.

- Documentation. The README, the website, the pages under `docs/`, the skill references and the descriptions in `dsaf help` and `dsaf manifest --json` are rewritten in plain language. Stale figures are corrected: the skill description and references said 124 rules and 13 MCP tools, and the tool has 141 rules and 16 MCP tools. `SECURITY.md` now lists the files written outside the repository and says that `DSAF_OFFLINE=1`, and not `DSAF_NO_UPDATE_CHECK=1`, stops the registry lookup of `dsaf update`.
- Benchmark. `benchmarks/accuracy/COMPARISON.md` sets DSAF 2026.12.3 next to seven other accessibility tools and a group of linters on the cases of a third-party benchmark, with the method and the limits of the comparison. The README and the website carry the main table.
- Releases. A version change on `main` starts the release workflow. After the `npm-release` environment is approved it publishes to npm, creates the tag and the GitHub Release (`docs/releasing.md`).
- The copyright line in the README names CyberSkill, as `LICENSE` does.

## v2026.12.3 (2026-12-08, dist-tag `next`): hardening

Hardening changes that the security review recommended and the owner decided to make.

### Behaviour change

- Chromium runs in its OS sandbox. `dsaf runtime`, `dsaf inspect` and the browser checks of `check` and `audit` start Chromium with the sandbox on. In a container or CI job that runs as root, or on a host that forbids unprivileged user namespaces, pass `--no-sandbox` to `runtime` or `inspect`, or set `DSAF_NO_SANDBOX=1`; the launch error names both.
- Audited pages cannot navigate away or open popups. A web page cannot take its tab to `file:`, `data:` or another non-web scheme, and a local file cannot navigate outside its own directory or to the web. Popups are closed. Cross-origin web navigation (login, SSO) is still allowed; `--same-origin-only` blocks it. Each blocked navigation or closed popup is listed once per page in `consoleErrors` (JSON) and under the `FILE` line (text), prefixed `dsaf navigation policy:`, and does not change the verdict. With `--cdp` only the audited tab is restricted.
- The MCP tool `dsaf_inspect` no longer accepts `interactive`. The click-to-inspect overlay can only be injected from the CLI (`dsaf inspect --interactive`). If an MCP client still sends the argument, it is ignored.
- The user-scope MCP entry points at the install. `dsaf setup` and `dsaf mcp install` with `--scope user` (the default for `setup`) write `node <absolute path>/bin/dsaf.mjs mcp` when DSAF is installed, so the project an agent is opened in can no longer choose the code that runs as the MCP server. Run through `npx`, they write `npx --prefix ~/.dsaf/npx -y @cyberskill/dsaf@<version> mcp` and say how to get the path-based entry. Project-scope configs and `--track-latest` are unchanged. `dsaf update` leaves a path-based entry alone and reports it as up to date, outdated or broken; `dsaf doctor` adds an `mcp_entry` check when one exists. Run `dsaf setup` again to migrate an existing entry.
- Every rule's `since` is `2026.12.1`. Pin the gate with `--rule-set 2026.12`. A three-part pin such as `2026.12.1` is compared in full, so rules added in a later release of the same month do not block; a two-part pin covers the whole month.

### Release process

- `publish.yml` runs in the GitHub environment `npm-release` and refuses a commit that is not on `main`.

## v2026.12.2 (2026-12-08, dist-tag `next`): security fixes

Fixes for the 23 findings of the first whole-codebase security review (3 medium, 20 low; none high or critical). Upgrade from `2026.12.1`.

### Behaviour change

- Playwright, axe-core and Lighthouse are loaded in a new order: DSAF's own install or `NODE_PATH`, then the project of the current directory, then the project of the audited target (CLI `runtime`, `inspect`, and `check` or `audit` with `--url` only). The search stops at the first directory with a `package.json` or `.git` and skips directories that are world-writable or owned by another user. In a monorepo where the package is hoisted above the nearest `package.json`, run from the repository root or set `NODE_PATH`. axe-core from DSAF's own install or `NODE_PATH` is preferred over the project's copy.
- `dsaf doctor` and the MCP tools never run code from the audited repository. `doctor` only checks that Playwright is present. The MCP tool `dsaf_inspect` loads Playwright from DSAF's install, `NODE_PATH` or the server's own project, not from the inspected file's project.
- `--cdp` picks the tab you name. With more than one open tab, `--target` is required; it matches a URL prefix, a host such as `localhost:3000`, or the exact page title. `dsaf_inspect` with `cdp` now honours `target`.
- Result cache (`--cache`): entries are named with a key (`DSAF_CACHE_KEY`, else `~/.dsaf/cache-key`, created once), so cache files that arrive with a checkout can no longer change the verdict. Existing caches are not reused. On CI set `DSAF_CACHE_KEY` from a secret to share a cache between jobs. A cache directory inside the project that is a symlink is refused (exit 2).
- `dsaf.config.json` locks hold across parents. A name locked by one `extends` parent can no longer be changed or lowered by another parent in the same list (exit 2, naming the locking file).
- Writes stay inside the repository. `audit` and `check` refuse an output path that leaves the repository through a symlink; `design-md` and `design-md --fix-order` refuse a `DESIGN.md` symlink that resolves outside the target (exit 2).
- Exports: `tokens --export css|tailwind-v4|android-xml` exits 2 when a token value contains a control character, naming the token; `design-md export` writes such characters as CSS escapes. With `--out`, `tokens` and `design-md` exports write the file only and no longer also print it.
- GitHub Action: with `dsaf-version` set, the CLI is installed outside the checkout; a `.npmrc` or `node_modules` in the audited repository no longer chooses the code that runs.

### Fixes

- Text output and error messages show control characters from repository content (file names, JSON keys and values, parser messages) as visible `\xNN` escapes, so a repository cannot inject CI workflow commands or terminal escape sequences. Output for content without control characters is unchanged.
- A Playwright or Lighthouse package that is found but throws while loading is reported as `found but failed to load (<path>: <error>)` instead of "not found".
- Browser contexts are created with downloads disabled.

## v2026.12.1 (2026-12-08, dist-tag `next`): first release

The first release of `@cyberskill/dsaf` and of the GitHub Action `cyberskill-official/dsaf`. It is published under the npm dist-tag `next` until general availability (see `docs/releasing.md`).

### What is in it

- One CLI with no runtime dependencies: 31 commands on Node 20 or later. `dsaf check` gives a fast verdict, `dsaf audit` the full report, `dsaf fix` previews or applies safe fixes, `dsaf doctor` checks the installation and its receipts.
- 141 rules in three tiers. Floor findings block the gate, Reflex findings warn, Finish findings advise. Every rule states its basis and success criteria in `docs/rules-reference.md`. Static rules cover CSS, Tailwind, JSX/TSX, HTML, Vue, Svelte, Astro and Lit templates, W3C DTCG tokens and `DESIGN.md`.
- Browser checks (optional, need Playwright). `dsaf runtime` audits a URL or a Storybook build in Chromium, Firefox or WebKit: contrast, focus, keyboard contracts for the WAI-ARIA APG patterns, reflow, zoom, text spacing, and states reached by interaction (`--actions`).
- Gate policy. Profiles `wcag22-aa` (default), `wcag21-aa`, `design-system` and `strict`; `--fail-on <floor|reflex|finish|none>`; `--rule-set <version>` so rules added later never block; `dsaf.config.json` with `extends` and `locked`; waivers with an owner and an expiry in `.dsaf/waivers.json`; finding baselines with `--scope-new --fail-on-new`.
- Reporting of incomplete runs. Exit codes separate findings (1), usage errors (2) and incomplete analysis (3); files that could not be analysed are counted and named; a skipped check is reported as a soft skip and can fail the run (`--fail-on-soft-skip`, `--fail-on-unanalysed`).
- Reports. HTML, Markdown, JSON, SARIF 2.1.0, JUnit, GitLab Code Quality, metrics, a WCAG summary and NDJSON findings. 33 JSON Schemas ship in `schemas/` and are validated against real output on every test run.
- CI and agents. The GitHub Action uploads SARIF and comments on pull requests. `dsaf setup` installs the skill and a 16-tool MCP server for Claude, Cursor, Codex and Antigravity, and can write the CI gate, an edit-time hook and an auto-update workflow. Generated configuration pins the exact installed version.
- Design tokens. `dsaf tokens` measures token coverage and drift and exports to DTCG, CSS, Tailwind v4, iOS Swift and Android XML.
- Programmatic API. `import { check, audit, formatSarif, loadConfig, RULE_CATALOG, RULE_METADATA } from "@cyberskill/dsaf"`, with TypeScript types (`docs/api.md`).

### Known limits

- Files nested deeper than 256 levels of JSX or template expressions are reported as not analysed.
- `dsaf runtime --shard` splits only the first `--max-stories` stories (default 8).
- Secondary commands (`config`, `recon`, `personas`, `ds-manifest`, `adoption`, `doctor`, `design-md`, `fix`, `rules --for`, `setup`, `update`, `install-skill`, `mcp install`, `guardrails`), `dsaf audit --out` (`audit-summary.json`, `tokens.json`, and `recon.json`), and auxiliary path fields (`config.path`, `sources[]`, `regressionDiff.reportFile`, `findingBaselineDiff.baselineFile`, `runtime.annotatedScreenshots[].path`, `runtime.files[].annotatedScreenshot`, `codeConnect.directory`, and external `designMd.file`) emit resolved filesystem paths in `--json` output (see [docs/schemas.md](docs/schemas.md)).
