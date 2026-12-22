# Contributing to DSAF — Design System Audit Framework

Thank you for helping improve DSAF. Please review the guidelines below before submitting bugs, rule updates, or pull requests.

## Reporting bugs and false positives

- Open an issue with the smallest input snippet that reproduces the behavior.
- For a false positive, state why the flagged code is valid — citing a Web Content Accessibility Guidelines (WCAG) technique, an official W3C Accessibility Conformance Testing (ACT) rule example, or the design system specification it follows.

## Development environment

DSAF has zero npm runtime dependencies in the root package and requires **Node.js 20 or later**.

```bash
npm test                                    # Full repository integrity and test suite (~4 minutes)
npm test -- --jobs 1                        # The same with one self-test suite at a time (default: 4 at once)
node skill/scripts/<script>.mjs --self-test # Run a single script's self-test suite
node skill/scripts/<script>.mjs --self-test --filter <section> # Run part of a suite that is split into sections
node benchmarks/accuracy/run-act.mjs --check # Verify W3C ACT accuracy does not regress
node benchmarks/accuracy/run-forensic.mjs --check # Verify forensic static accuracy does not regress
node benchmarks/design-system/run.mjs --check # Verify design-system drift detection does not regress
```

Most scripts keep their `--self-test` suite inside the script. Several scripts keep it in a sibling file instead, loaded only for `--self-test` so normal runs never parse it: `dsaf-hook.mjs` (suite in `dsaf-hook-selftest.mjs`), `fix-floor.mjs` (`fix-floor-selftest.mjs`), `generate-guardrails.mjs` (`generate-guardrails-selftest.mjs`), `audit-figma-diff.mjs` (`audit-figma-diff-selftest.mjs`), `audit-runtime.mjs` (`audit-runtime-selftest.mjs`), `audit-tokens.mjs` (`audit-tokens-selftest.mjs`), `recon.mjs` (`recon-selftest.mjs`), `doctor.mjs` (`doctor-selftest.mjs`), `audit-adoption.mjs` (`audit-adoption-selftest.mjs`), `audit-design-md.mjs` (`audit-design-md-selftest.mjs`), `ds-manifest.mjs` (`ds-manifest-selftest.mjs`), `audit-craft-slop.mjs` (`audit-craft-slop-selftest.mjs`), `generate-html-report.mjs` (`generate-html-report-selftest.mjs`), `ci-report.mjs` (`ci-report-selftest.mjs`), `audit-pipeline.mjs` (`audit-pipeline-selftest.mjs`), `audit-diff.mjs` (`audit-diff-selftest.mjs`), `compute-scorecard.mjs` (`compute-scorecard-selftest.mjs`), `update.mjs` (`update-selftest.mjs`), `classify-visual-diff.mjs` (`classify-visual-diff-selftest.mjs`), `setup.mjs` (`setup-selftest.mjs`), and `mcp-server.mjs` (`mcp-server-selftest.mjs`), all in `skill/scripts/`. Add assertions for these scripts to the sibling file. The suite receives the script's internal functions through the object built in `runSelfTest()` in the script, so a new internal a test needs is added to that object and to the destructured parameter list; node builtins and other modules are imported by the test file itself. The script's own `import.meta.url` is handed over too (for example `HOOK_MODULE_URL`), so tests that re-spawn the CLI still run the script, not the test file. The sibling suites are development assets: `package.json#files` leaves `skill/scripts/*-selftest.mjs` out of the npm package and `scripts/sync-claude-plugin.mjs` leaves them out of the Claude plugin. In a repository checkout `dsaf integrity` requires every suite and runs it; in an install it skips the scripts whose suite is absent and lists them under `selfTestsSkipped`. Running such a script's `--self-test` from an install prints one line saying the suites are not part of the published package and exits `2`.

A suite can be split into named sections with `createSections()` from `skill/scripts/sections-selftest.mjs`: `section("<id>", () => { ... })` around each group of assertions, and `if (finish() !== 0) return 1;` before the suite prints its success line. Every section then runs even when an earlier one failed, each failed one prints its id, its time and its error, the failures are listed together at the end, and `--filter <text>` (or `DSAF_SELFTEST_FILTER=<text>`; comma-separated, matched against the section ids, case ignored) runs only the matching sections and prints the id and the time of each. The suites of `audit-tokens`, `ci-report`, `dsaf-hook`, `fix-floor`, `generate-html-report`, `mcp-server`, `setup` and `worker-pool` are split; the others are still single functions and move to sections one at a time. Statements between the sections of a suite are what several sections read. Three rules: a section must not depend on an earlier section having run, so fixtures that several sections read are built outside them; an async section returns a promise and is awaited (`await section(...)`); and a script that parses its arguments strictly declares `filter` as a string option, only together with `--self-test` when users run the script too. `npm test` always runs every section (`check-integrity.mjs` drops the filter from the environment of the suites it starts).

Wall-clock assertions in a suite use `budgetMs(<ms>)` from `skill/scripts/timing-budget-selftest.mjs`, never a bare number: it allows four times the written budget (at least two seconds) so that a loaded machine cannot fail the build, and enforces the written number under `DSAF_TIMING_STRICT=1`, which one Linux CI job sets while it runs the suites one at a time.

The Claude plugin mirror (`plugins/dsaf/`, `.claude-plugin/marketplace.json`) is regenerated from `skill/` in the release commit only, by `scripts/bump-version.mjs`. Do not run `scripts/sync-claude-plugin.mjs` in a feature or fix pull request and do not edit the mirror by hand: between releases it stays the copy of `skill/` from the last release, and `npm test` does not compare the two. The release preflight in `publish.yml` checks the mirror and runs its `check-integrity.mjs`.

The static file scan, `scanUiContent` in `skill/scripts/dsaf-hook.mjs`, is a short orchestrator: it builds one per-file `ctx` object and calls named phase functions in a fixed order (`scanCssSlicesFloor`, `scanTailwindFloor`, `scanSvelteClassFloor`, `scanStyleSurfacesFloor`, `scanVideoAutoplayFloor`, `scanReflexChecks`, `scanCssMotionAndPartReflex`, `scanMarkupWave1AndA11y`, `scanJsObjectDeclarationsReflex`, then `finalizeScanResult`). The largest phase, `scanStyleSurfacesFloor` (CSS-in-JS and inline styles), is itself split into helper factories and drivers that share a per-file `styleScan` state object. A new or changed inline check belongs in the phase that already scans the same surface and tier, never in the orchestrator; [Legacy inline rules](docs/writing-a-rule.md#legacy-inline-rules) says which phase that is. Do not reorder phases or checks: findings order and dedupe depend on it.

The `check-design-discipline.mjs` that `dsaf guardrails` writes is generated from that scan, so there is no second scanner to keep in step: `skill/scripts/lib/discipline-checker.mjs` is the program (limits and output; the scanner selects the files), and `skill/scripts/lib/bundle-module.mjs` bundles it with the scanner source it reaches. `CHECKER_REPLACEMENTS` in `skill/scripts/generate-guardrails.mjs` names the scan phases and config functions that are left out because the checker does not need them. Renaming one of them stops the generation until the list is updated, and `node skill/scripts/generate-guardrails.mjs --self-test` compares the generated checker with `dsaf hook check` on every fixture and on `tests/guardrails/cases.json`. A new finding of `dsaf/hardcoded-color`, `dsaf/important-override` or `dsaf/tailwind-arbitrary` reaches the checker without further work.

Browser verification tests resolve `playwright` and `axe-core` externally (set `NODE_PATH` to a directory containing both packages).

The documentation website is a standalone VitePress application under `docs/` with its own `package.json`, keeping the root package dependency-free. Run `npm ci` and `npm run dev` inside `docs/` to preview locally, and run `npm run build` to verify there are zero dead links or template errors. Static assets under `docs/public/` are copied verbatim during builds.

## Pull request requirements

1. **Test coverage:** Include at least one failing fixture and one clean control fixture for any rule change (in `tests/rules/`, the script's `--self-test`, or `benchmarks/accuracy/`).
2. **New rule maturity:** New gating rules ship with `maturity: "experimental"` for at least one release before blocking outside `--profile strict`. The pull request that promotes a rule to `maturity: "stable"` adds `stableSince: "<the release it ships in>"` next to `since`, so that a `--rule-set` pin written before the promotion does not start to block on the rule. See [Writing a Rule](docs/writing-a-rule.md).
3. **Rule metadata and reference docs:** A rule module (`skill/scripts/rules/`) carries its own metadata in `meta` and is registered with one line in `skill/scripts/rules/index.mjs`; legacy inline rules have one record each in `skill/scripts/legacy-rules.mjs`. Then regenerate `docs/rules-reference.md` and the quoted rule counts via `node scripts/generate-rule-docs.mjs`.
4. **Release notes:** Add an entry in `RELEASE_NOTES.md`; changes affecting what blocks a gate belong under "Behaviour change".
5. **Checks passing:** `npm test`, `node benchmarks/accuracy/run-act.mjs --check`, `node benchmarks/accuracy/run-forensic.mjs --check`, and `node benchmarks/design-system/run.mjs --check` must pass cleanly.

## Contributor License Agreement

Contributions to DSAF are governed by the [CyberSkill Individual Contributor License Agreement](https://github.com/cyberskill-official/.github/blob/main/docs/CLA.md). CyberSkill organization members (same-repository branches or public `OWNER` / `MEMBER` association) and allowlisted automation bots pass the read-only `cla` check automatically; external contributors confirm agreement by checking the CLA box in the pull request description (see [Org-Wide CLA Workflow Standard](https://github.com/cyberskill-official/.github/blob/main/docs/standards/cla-workflow.md)).

## Releases

Versioning and OpenID Connect (OIDC) publishing follow [Releasing & Compatibility](docs/releasing.md) and the org-wide [CyberSkill Unified Release Standard](https://github.com/cyberskill-official/.github/blob/main/docs/standards/release.md). GA releases publish to the `latest` npm dist-tag when manually triggering **Release (npm, Tag, Pages & Plugins)** (`.github/workflows/publish.yml`), which runs full CI, creates the release tag/assets, invokes `.github/workflows/pages.yml` via `workflow_call`, and dispatches sync to `cyberskill-official/plugins`.
