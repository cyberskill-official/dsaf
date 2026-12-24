# Releasing & Compatibility

This document defines `@cyberskill/dsaf`'s versioning policy, distribution channels, automated Continuous Integration gates, OpenID Connect (OIDC) publishing pipeline, and rollback procedures, aligned with the org-wide [**CyberSkill Unified Release Standard**](https://github.com/cyberskill-official/.github/blob/main/docs/standards/release.md).

## Compatibility policy

- **Calendar-counter versioning (`YYYY.M.N`):** Year and month of release followed by a strictly monotonic counter `N` (`2026.12.1`, `2026.12.2`, `2027.1.3`). Months omit leading zeros per npm semver rules. Use `node scripts/bump-version.mjs <version>` to update all synchronized version markers cleanly. Code under `skill/scripts/` reads the version from one literal, `DSAF_VERSION` in `skill/scripts/version.mjs` (the standalone skill has no `package.json`); every `*_VERSION` constant aliases it. Outside code, the current version is a literal in 12 files, listed with their reasons in `VERSION_LITERAL_FILES` in `scripts/bump-version.mjs`: `package.json` (npm), `skill/scripts/version.mjs` (code), `skill/SKILL.md` (`dsaf update` reads the `DSAF v<version>` in its description to detect an installed skill), copy-paste pins in `README.md`, `docs/index.md`, `docs/ci-recipes.md`, `docs/configuration.md`, `docs/exit-codes.md`, `docs/ai-agents.md` and `docs/network-and-privacy.md`, the rule-count sentence in `docs/getting-started.md`, and the demo report `docs/public/demo/sample-report.html`. The bump rewrites only those files. The version sentences in `README.md`, `docs/index.md` and `docs/getting-started.md` are written by `scripts/generate-rule-docs.mjs`, and `plugins/` and `.claude-plugin/` by `scripts/sync-claude-plugin.mjs`; the bump runs both unless `--no-sync` is given. The plugin mirror is regenerated only there, in the release commit: between releases `plugins/dsaf/` is the copy of `skill/` from the last release, and a pull request neither regenerates nor checks it. Fixtures record the release they were written for and are not bumped. `node scripts/bump-version.mjs --check` fails when the files that contain the current version differ from that list, when `version.mjs` differs from `package.json`, or when any `*_VERSION` constant in `skill/scripts/` is not `DSAF_VERSION`, or when a file names a version a coming release may get (newer, with a higher counter), because the bump to that version would then stop. An example of a future version uses a counter that is already past, such as `2027.1.3`. In a git work tree it reads the files from `git ls-files` (tracked plus untracked, not ignored), so ignored output such as `audit-output/` does not count; outside git it walks the directory.
- **Gate stability (`--rule-set`):** Pinning `--rule-set <version>` (for example `2026.12`) freezes which rules may block: a rule that could not block in the pinned release reports at `Finish` and never fails the build until the pin moves. That covers a rule introduced later and a rule that was experimental in the pinned release and became stable later (outside `--profile strict`, which blocks on experimental rules from their first release). The pin does not freeze what a rule detects: a later release can make an existing rule find more, or less, and each such change is listed under "Behaviour change" in `RELEASE_NOTES.md`. To hold the findings themselves steady across an upgrade, use a finding baseline or `--changed-lines`.
- **Experimental grace period:** New gating rules enter with `maturity: "experimental"` for at least one release before becoming blocking on default profiles. The release that changes a rule to `maturity: "stable"` also sets `stableSince: "<that release>"` in its metadata, next to `since`; `--rule-set` compares `stableSince` when a rule has one, and the catalog refuses to load with a `stableSince` on an experimental rule or one that is not later than `since`. Default gate changes are documented explicitly under "Behaviour change" in `RELEASE_NOTES.md`.
- **Reproducible pins:** Generated repository configurations pin exact versions (`@cyberskill/dsaf@<version>`). Only the floating GitHub Action tag (`cyberskill-official/dsaf@v2026`) and npm dist-tags advance across releases. A floating tag stays on its annual line: when a newer line exists, `dsaf update` rewrites a workflow's `@v<year>` to the newer `@v<year>` and reports it. It takes the newer year from npm `latest` (or from the running CLI's own version), ignores prerelease versions and a year more than one past the current calendar year, and rewrites only after `git ls-remote` confirms the tag `v<year>` exists on this repository. Offline, or when that check fails or times out, it leaves the tag alone.

## Distribution channels

| Channel | Purpose | Updated by |
|---|---|---|
| npm dist-tag `latest` | Default general-availability install channel (`npx @cyberskill/dsaf`) | Manual release workflow (`publish.yml`) |
| npm dist-tag `next` | Optional pre-releases (`-next.N` or `publishConfig.tag: "next"`) | Manual release workflow (`publish.yml`) |
| npm dist-tag `maintenance-v<major>` | Backported fixes to older annual lines | Manual release workflow (`publish.yml`) |
| Git tag `vX.Y.Z` | Immutable per-release tag | Manual release workflow (`publish.yml`) after npm publication succeeds |
| Git tag `v2026` | Floating major Action reference (`@v2026`) | Manual release workflow (`publish.yml`) following `latest` releases on the active annual line |

## Continuous Integration and branch protection

`.github/workflows/ci.yml` runs on every pull request targeting `main` (8 jobs), on every push to `main` and in every release run (16 jobs each). A `chore/release-*` branch has no push trigger of its own: the release pull request runs the workflow, and the release run repeats it on the merge commit.

| Job | Parallel matrix | Scope |
|---|---|---|
| `verify` | Pull request: `4` (`ubuntu`, `macos`, `windows` on Node `20`, plus `ubuntu` on Node `26`). Push to `main` and release run: `12` (`ubuntu`, `macos`, `windows` × Node `20`, `22`, `24`, `26`) | Full `npm test` isolation suite, VitePress theme dogfooding, and packed tarball install test. The `ubuntu` / Node `20` job sets `DSAF_TIMING_STRICT=1` and runs the suites one at a time (`npm test -- --jobs 1`), so the wall-clock budgets in the self-tests are enforced as written there; every other job allows four times the written budget |
| `runtime-playwright` | `1` | Live browser verification across sample demos and fixtures, VitePress build and home, getting-started, and rules-reference browser audits, runtime rule coverage, Ajv + Playwright JSON Schema suite (`tests/schemas/run.mjs`; the `dsaf integrity --json` report is validated against its schema by `npm test` in the `verify` jobs instead), forensic runtime ratchet, and TypeScript public API type check |
| `action-smoke` | `1` | Composite GitHub Action (`action.yml`) end-to-end execution on Ubuntu with the bundled CLI (including `run-doctor`, `sarif-category` and `node-version: ""`) |
| `action-smoke-windows` | `1` | Composite GitHub Action (`action.yml`) end-to-end execution on Windows with the bundled CLI and every default |
| `accuracy` | `1` | W3C Accessibility Conformance Testing (ACT), static forensic and design-system drift accuracy ratchets (`benchmarks/accuracy/run-act.mjs --check`, `benchmarks/accuracy/run-forensic.mjs --check` and `benchmarks/design-system/run.mjs --check`) |

No ruleset makes these jobs required status checks, so GitHub does not block a merge on a failed or still running CI job: whoever merges reads the checks first. What the rulesets on `main` do enforce is a pull request (no direct push; zero approvals required), verified signed commits, and the organisation's `commit-identity` workflow. What a release cannot pass without is the release run itself: its `ci` job runs all 16 jobs on the exact commit to be published, the `publish` job needs that job and runs `npm test` again, and the `npm-release` environment waits for a reviewer before anything is published.

## Manual release pipeline (`publish.yml`)

Merging pull requests into `main` runs `ci.yml` only — **never** npm publish, tag creation, GitHub Pages deployment, or `cyberskill-official/plugins` dispatch. Releases run exclusively via manual `workflow_dispatch` on **`Release (npm, Tag, Pages & Plugins)`** (filename `.github/workflows/publish.yml`, retained for npm OIDC Trusted Publishing).

### Inputs (`workflow_dispatch`)

- `version` (optional): explicit `YYYY.M.N` version to bump to. Leave blank to release an already-bumped untagged `package.json` version, or automatically compute the next monotonic CalVer `YYYY.M.(INT+1)` when `package.json`'s version is already tagged.
- `dry_run` (default `false`): verifies version bump/preflight or CI without opening PRs, publishing npm, tagging, or deploying Pages.
- `skip_pages` (default `false`): skips the `deploy-pages` (`workflow_call`) job for this release.

### Pipeline stages

1. **`plan`:** Confirms `refs/heads/main`. If `version` is supplied and differs from the version in `package.json`, or `v<current>` already exists on `origin`, selects `mode=prepare`; otherwise selects `mode=release` and fails fast unless `bump-version.mjs --check`, `sync-claude-plugin.mjs --check`, the plugin mirror's own `check-integrity.mjs` (`plugins/dsaf/skills/dsaf/scripts/`), and `RELEASE_NOTES.md` (`## v<version>`) all pass. This preflight and the same two commands at the end of `prepare` are the only place the mirror is checked.
2. **`prepare` (`mode=prepare` — Run #1):** Runs `node scripts/bump-version.mjs <target> --release-notes` (updating all version pins, `plugins/dsaf/`, generated rule docs, and `RELEASE_NOTES.md`), then checks the regenerated mirror (`sync-claude-plugin.mjs --check` and the mirror's `check-integrity.mjs`), creates a GitHub-verified signed commit via `cyberskill-official/.github/actions/signed-commit@main` (`createCommitOnBranch`), opens PR `chore(release): v<target>`, waits up to two minutes for `commit-identity` and merges (merge commit) via the `CyberSkill Plugins Sync` GitHub App, and dispatches Run #2 (`publish.yml` on the new `main` SHA). The merge does not wait for the pull request's own CI run, because Run #2 repeats all of it on the merge commit before anything is published. The release commit carries every change to `skill/` since the last release into the mirror; `signed-commit` writes at most 80 files per commit, so a larger release arrives as two or more signed commits marked `(part 1/2)`, `(part 2/2)`. The signed PR stays open when the App credentials are missing or lack repo write/actions access, or when the rulesets still refuse the merge after the two minutes: merge the PR by hand, then dispatch the workflow again on `main`. Without the App the PR is opened with `GITHUB_TOKEN`, for which GitHub does not start the pull request workflows by itself: if no checks appear, close and reopen the PR.
3. **`ci` (`mode=release` — Run #2):** Runs the complete 16-job `ci.yml` matrix on the exact release commit SHA.
4. **`publish`:** Waits for manual reviewer approval on the `npm-release` GitHub environment, then:
   - Executes `npm test` and verifies `package.json#files` excludes repository-only folders (`docs/`, `fixtures/`, `scripts/`, `examples/`, `benchmarks/`, `tests/`, `.github/`, `.claude-plugin/`, `plugins/`, `action.yml`).
   - Resolves the target npm dist-tag (`latest`, `next`, or `maintenance-v<major>`) and checks whether the floating major tag should advance.
   - Publishes via npm `11.5.1+` trusted publishing (`npm publish --provenance --access public --tag <dist-tag>`) using OpenID Connect (OIDC) without stored npm tokens. The job holds `id-token: write`, so `publish.yml` pins the action that publishes (`cyberskill-official/.github/actions/release-npm-publish`) to a full commit SHA instead of `@main`; the comment next to the pin says how to move it.
5. **`finalize`:** Calls the central `cyberskill-official/.github/.github/workflows/release-finalize.yml@main` reusable workflow, which creates tag `v<version>`, publishes the GitHub Release with `dsaf-v<version>.plugin`, `dsaf-v<version>-plugin.zip`, and `SHA256SUMS.txt` from the matching `RELEASE_NOTES.md` entry, moves the floating major tag `v<major>` (`v2026`) forward on eligible `latest` releases, and dispatches `sync-plugin` to `cyberskill-official/plugins`. The `lock-tags` ruleset lets only organisation admins move tags, so the floating-tag step needs the `FLOATING_TAG_TOKEN` secret (a fine-grained admin token, Contents and Workflows: read and write, this repository only); without it, or when the token is refused, the tag stays where it was and a warning prints the command to move it by hand, while the release itself still succeeds.
6. **`deploy-pages`:** Runs after `finalize` and calls `.github/workflows/pages.yml` (`workflow_call`) to build and deploy `https://dsaf.cyberskill.world/`. Skip it with the `skip_pages` input. `pages.yml` also supports manual `workflow_dispatch` for docs-only hotfixes and has no `push: [main]` trigger.
7. **`summary`:** Writes release links and job statuses to `$GITHUB_STEP_SUMMARY`.

## Releasing a new version

1. Merge feature/fix PRs to `main` (merges stay silent: CI only).
2. Open **Actions → Release (npm, Tag, Pages & Plugins) → Run workflow** on `main`:
   - **1-click flow:** leave `version` blank (or enter an explicit `YYYY.M.N`) and click **Run workflow**. Run #1 creates/merges the signed version-bump PR and triggers Run #2; approve `npm-release` when prompted.
   - **Manual PR prep flow (when editing `RELEASE_NOTES.md` by hand):** run `node scripts/bump-version.mjs --next --release-notes`, refine `RELEASE_NOTES.md`, verify `npm test`, merge via PR, then run **`Release (npm, Tag, Pages & Plugins)`** on `main` and approve `npm-release`.
3. Verify `npm view @cyberskill/dsaf dist-tags` and `https://dsaf.cyberskill.world/`.

If a change to `skill/` is merged after the release commit and before the release run publishes it (a fix for a failed Run #2, for example), the `plan` preflight stops the next run with `drifted plugins/dsaf/...`: run `node scripts/sync-claude-plugin.mjs`, merge the regenerated mirror through a pull request, and dispatch the workflow again. The same applies to a version bumped by hand with `--no-sync`. These are the only cases in which the sync is run outside `bump-version.mjs`.

## Rollback procedure

If a published release introduces a regression, execute these recovery steps in order without running `npm unpublish`:

1. **Restore the npm dist-tag** to the last known good version:
   ```bash
   npm dist-tag add @cyberskill/dsaf@<good> latest   # Or `next` for pre-releases
   npm view @cyberskill/dsaf dist-tags
   ```
2. **Deprecate the affected version** so pinned consumers receive a clear warning:
   ```bash
   npm deprecate @cyberskill/dsaf@<bad> "Regression: <summary>. Upgrade to <good>."
   ```
3. **Revert the floating Action tag** (only if a stable release moved `v2026`):
   ```bash
   git fetch --tags origin
   git tag -f v2026 v<good>
   git push origin refs/tags/v2026 --force
   git ls-remote origin refs/tags/v2026
   ```
4. **Annotate the GitHub Release** for `v<bad>` as withdrawn and link the recovery release without deleting the historical tag.
5. **Fix forward** by shipping a new patch release through the standard workflow.

## General Availability Readiness Criteria

`@cyberskill/dsaf` shipped to general availability on the `latest` npm dist-tag after meeting the following completed criteria:

| Criterion | Status |
|---|---|
| **Full codebase security review** | Completed: audit across CLI, MCP, hook, and GitHub Action scripts with path containment, atomic writes, and regression coverage. |
| **APCA licensing verification** | Resolved: DSAF removed the APCA contrast code, whose licence is not compatible with MIT redistribution; WCAG 2 contrast checks remain. |
| **Legal copyright & governance** | Completed: `LICENSE` names the legal entity, `.github/CODEOWNERS` names the maintainer team, and org branch/tag rulesets enforce commit identity and signed commits. |
| **Trusted publishing verification** | Completed: OpenID Connect (OIDC) npm trusted publisher linked to `.github/workflows/publish.yml`. |
| **Early adopter triage** | Ongoing: false positives and accuracy reports are tracked in `benchmarks/accuracy/` and `benchmarks/design-system/`. |
