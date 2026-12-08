# Release Notes

Version highlights for **DSAF (`@cyberskill/dsaf`)**. Versions are `YYYY.M.N`: the year and month of the release, then a counter `N` that only goes up and does not restart with a new month (`2026.12.1`, `2026.12.2`, `2027.1.3`).

---

## v2026.12.2 (unreleased, dist-tag `next`) — security fixes

Fixes for the 23 findings of the first whole-codebase security review (3 medium, 20 low; none high or critical). Upgrade from `2026.12.1`.

### Behaviour change

- **Where Playwright, axe-core and Lighthouse are loaded from.** The order is now: DSAF's own install or `NODE_PATH`, then the project of the current directory, then the project of the audited target (CLI `runtime`, `inspect`, `check` / `audit --url` only). The search stops at the first directory with a `package.json` or `.git` and skips directories that are world-writable or owned by another user. In a monorepo where the package is hoisted above the nearest `package.json`, run from the repository root or set `NODE_PATH`. axe-core from DSAF's own install or `NODE_PATH` is preferred over the project's copy.
- **`dsaf doctor` and the MCP tools never run code from the audited repository.** `doctor` only checks that Playwright is present. The MCP tool `dsaf_inspect` loads Playwright from DSAF's install, `NODE_PATH` or the server's own project, not from the inspected file's project.
- **`--cdp` picks the tab you name.** With more than one open tab, `--target` is required; it matches a URL prefix, a host such as `localhost:3000`, or the exact page title. `dsaf_inspect` with `cdp` now honours `target`.
- **Result cache (`--cache`).** Entries are named with a key (`DSAF_CACHE_KEY`, else `~/.dsaf/cache-key`, created once), so cache files that arrive with a checkout can no longer change the verdict. Existing caches are not reused. On CI set `DSAF_CACHE_KEY` from a secret to share a cache between jobs. A cache directory inside the project that is a symlink is refused (exit 2).
- **`dsaf.config.json` locks hold across parents.** A name locked by one `extends` parent can no longer be changed or lowered by another parent in the same list (exit 2, naming the locking file).
- **Writes stay inside the repository.** `audit` / `check` refuse an output path that leaves the repository through a symlink; `design-md` and `design-md --fix-order` refuse a `DESIGN.md` symlink that resolves outside the target (exit 2).
- **Exports.** `tokens --export css|tailwind-v4|android-xml` exits 2 when a token value contains a control character, naming the token; `design-md export` writes such characters as CSS escapes. With `--out`, `tokens` and `design-md` exports write the file only and no longer also print it.
- **GitHub Action.** With `dsaf-version` set, the CLI is installed outside the checkout; a `.npmrc` or `node_modules` in the audited repository no longer chooses the code that runs.

### Fixes

- Text output and error messages show control characters from repository content (file names, JSON keys and values, parser messages) as visible `\xNN` escapes, so a repository cannot inject CI workflow commands or terminal escape sequences. Output for content without control characters is unchanged.
- A Playwright or Lighthouse package that is found but throws while loading is reported as `found but failed to load (<path>: <error>)` instead of "not found".
- Browser contexts are created with downloads disabled.

## v2026.12.1 (2026-12-08, dist-tag `next`) — first release

The first release of `@cyberskill/dsaf` and of the GitHub Action `cyberskill-official/dsaf`. It is published under the npm dist-tag `next` until general availability (see `docs/releasing.md`).

### What is in it

- **One CLI, no runtime dependencies.** 31 commands on Node 20 or later. `dsaf check` gives a fast verdict, `dsaf audit` the full report, `dsaf fix` previews or applies safe fixes, `dsaf doctor` checks the installation and its receipts.
- **141 rules in three tiers.** Floor findings block the gate, Reflex findings warn, Finish findings advise. Every rule states its basis and success criteria in `docs/rules-reference.md`. Static rules cover CSS, Tailwind, JSX/TSX, HTML, Vue, Svelte, Astro and Lit templates, W3C DTCG tokens and `DESIGN.md`.
- **Browser checks (optional, need Playwright).** `dsaf runtime` audits a URL or a Storybook build in Chromium, Firefox or WebKit: contrast, focus, keyboard contracts for the WAI-ARIA APG patterns, reflow, zoom, text spacing, and states reached by interaction (`--actions`).
- **Gate policy.** Profiles `wcag22-aa` (default), `wcag21-aa`, `design-system` and `strict`; `--fail-on <floor|reflex|finish|none>`; `--rule-set <version>` so rules added later never block; `dsaf.config.json` with `extends` and `locked`; waivers with an owner and an expiry in `.dsaf/waivers.json`; finding baselines with `--scope-new --fail-on-new`.
- **Honest results.** Exit codes separate findings (1), usage errors (2) and incomplete analysis (3); files that could not be analysed are counted and named; a skipped check is reported as a soft skip and can fail the run (`--fail-on-soft-skip`, `--fail-on-unanalysed`).
- **Reports.** HTML, Markdown, JSON, SARIF 2.1.0, JUnit, GitLab Code Quality, metrics, a WCAG summary and NDJSON findings. 33 JSON Schemas ship in `schemas/` and are validated against real output on every test run.
- **CI and agents.** The GitHub Action uploads SARIF and comments on pull requests. `dsaf setup` installs the skill and a 16-tool MCP server for Claude, Cursor, Codex and Antigravity, and can write the CI gate, an edit-time hook and an auto-update workflow. Generated configuration pins the exact installed version.
- **Design tokens.** `dsaf tokens` measures token coverage and drift and exports to DTCG, CSS, Tailwind v4, iOS Swift and Android XML.
- **Programmatic API.** `import { check, audit, formatSarif, loadConfig, RULE_CATALOG, RULE_METADATA } from "@cyberskill/dsaf"`, with TypeScript types (`docs/api.md`).

### Known limits

- Files nested deeper than 256 levels of JSX or template expressions are reported as not analysed.
- `dsaf runtime --shard` splits only the first `--max-stories` stories (default 8).
- Some secondary commands print absolute paths in `--json` output outside a git checkout.
- Rule metadata carries `since` values from before the calendar version scheme (`0.18.0`, `0.19.0`); `--rule-set 2026.12` includes all of them.
