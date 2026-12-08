# Release Notes

Version highlights for **DSAF (`@cyberskill/dsaf`)**. Versions are `YYYY.M.N`: the year and month of the release, then a counter `N` that only goes up and does not restart with a new month (`2026.12.1`, `2026.12.2`, `2027.1.3`).

---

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
