# Release notes

Release notes for DSAF (`@cyberskill/dsaf`), newest first. Versions are `YYYY.M.N`: the year and month of the release, then a counter `N` that only goes up and does not restart with a new month (`2026.12.1`, `2026.12.2`, `2027.1.3`).

## Unreleased

### Behaviour change

- `dsaf/runtime-contrast` on a control with its own text label. A button or link whose border is below 3:1 but which has a text label is not a WCAG 1.4.11 failure, and the finding already said so in its message. It was reported at the Reflex tier with severity `warning`, which read as a defect. It is now reported at the Finish tier with severity `note`. It still never fails the default gate. It no longer counts under `--fail-on reflex` and counts under `--fail-on finish` instead. Real contrast failures (text, hover text, and the boundary of an input, select or textarea) stay at Floor.

### Releases

- Until general availability the release workflow also points the npm dist-tag `latest` at each version it publishes to `next`, so the npm page and a plain `npm install` show the current version.

### Benchmark

- `benchmarks/comparison/` is a harness that installs pinned versions of seven other accessibility tools, runs them and DSAF on the same 78 pages (the 21 forensic defect pages, clean controls and 47 official W3C ACT test cases) and scores them with one rule. `benchmarks/accuracy/COMPARISON.md` is generated from its results and replaces the earlier comparison, which used results recorded by a third party. The static-linter and speed tables of the earlier comparison were not re-run and are removed.

### Hardening and fixes

- Hardened security and repo-containment boundaries across runtime output flags (`--screenshot`, `--annotate-failures`, `--out`), `DSAF_NO_TARGET_PEERS=1` `process.cwd()` peer lookup, `node_modules` symlink/`main` path validation, `file://` realpath checks, POSIX backslash normalization in output containment checks, atomic `O_NOFOLLOW` output writers (`writeValidatedOutputFile`, `writeValidatedBinaryFile`) and cache writes, external symlink containment across `DESIGN.md` (`audit`, `--fix-order`, `export`, `diff`), `generate-guardrails`, `dsaf-hook` CSS/static-ref scanning, `audit-pipeline` directory inputs, `--write-baseline --findings`, locale JSON, CODEOWNERS, `.dsaf/rules.json`, linear-time glob/regex matchers across `config.mjs`, `dsaf-hook`, `audit-adoption`, `recon`, and `audit-tokens`, Markdown inline escaping in `generate-personas`, and multi-pass CSS/backtick/YAML export sanitization.
- Hardened gate and pipeline reliability: `ci-report`, `audit-pipeline`, `audit-tokens`, `audit-adoption`, `audit-diff`, `audit-craft-slop`, `compute-scorecard`, `doctor`, `dsaf-hook`, `fix-floor`, `mcp-server`, `worker-pool`, `report-formats`, `rule-api`, `config.mjs` (linear-time glob NFA + CLI errors), and `bin/dsaf.mjs` (`config.ignores` enforcement across tokens/adoption/pipeline/doctor, profile-aware `--tier reflex`/`--tier floor` and Reflex-to-Floor `config.rules` promotion in `dsaf-hook`, pre-edit stdin hook fail-closed `deny` across corrupt/empty/symlink/missing-content payloads and pre-scan config/`--ds-css` failures, bounded regular-file/streaming input checks across HTML report / Storybook / `--actions` / `craft-slop` / setup / update cache / `fix-floor` / `ci-report`, $O(N \log N)$ sweep-line open-tag, span, bracket, and directive scanners across `ci-report` / `dsaf-hook` / `generate-guardrails` / `audit-tokens`, `applyCentralWaivers` policy-gating across all callers, `audit-adoption` malformed `dsaf-ignore` reporting, `doctor` promoted-unused-ignore floor accounting, plugin-layout `command-manifest` / `verify-repo` integrity verification, benchmark ratchet & CI hardening, `dsaf fix` / MCP `dsaf_fix_preview` policy and `locked` enforcement, `doctor --scope` Check 6 waiver hygiene, `--profile`/`--rule-set`/`--config`/waiver propagation across MCP and `hook stdin`, `--allow-soft-skip --fail-on-soft-skip` exit `1` verdict parity, lossless dense MCP output across catalog/export/diff/inspect tools, `--rule-set` array serialization, strict exit codes including `ERR_PARSE_ARGS_*`, `dsaf-error/1` envelopes, and JS API `config`/`waivers` validation).
- Hardened CI, action, and release tooling: unchecked `mktemp -d`, temp prefix cleanup across `audit` and `doctor`, and stale artifact guards in `action.yml`, update notice sanitization, `persist-credentials: false` on Pages deploy, resilient localhost preview polling in `ci.yml`, `Object.hasOwn`/containment and CLI entrypoint guard in `benchmarks/comparison/run.mjs`, strict forensic/comparison argument and capture checks in benchmark runners with `COMPARISON.md` scoring alignment, and strict semver line matching (`+` prerelease/build support) in `scripts/bump-version.mjs`.
- Aligned 17 JSON schemas (`dsaf-adoption-1`, `dsaf-tokens-2`, `dsaf-audit-1`, `dsaf-doctor-1`, `dsaf-scores-2`, `dsaf-runtime-2`, `dsaf-runtime-actions-1`, `dsaf-figma-diff-1`, `dsaf-inspect-1`, `dsaf-update-1`, `dsaf-finding-baseline-2`, `dsaf-baseline-prune-1`, `dsaf-design-md-1`, `dsaf-ds-manifest-1`, `dsaf-craft-slop-1`, `dsaf-personas-1`, `dsaf-waivers-list-1` plus `docs/public/schemas/` parity), updated documentation (`README.md`, `ci-recipes.md`, `configuration.md`, `docs/index.md`, `docs/getting-started.md`, `docs/network-and-privacy.md`, `docs/api.md`, `docs/exit-codes.md`, `docs/releasing.md`, `schemas.md`, `skill/SKILL.md`, `skill/references/mode-conformance.md`, `skill/references/scoring-model.md`), and fixed VitePress button/link focus rings, prose/list code-block overflow, outline scrollbar margin, and nav `activeMatch` in `docs/.vitepress/theme/custom.css` and `docs/.vitepress/config.mjs`.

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
