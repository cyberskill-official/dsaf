# Releasing & Compatibility

This document defines `@cyberskill/dsaf`'s versioning policy, distribution channels, automated Continuous Integration gates, OpenID Connect (OIDC) publishing pipeline, and rollback procedures, aligned with the org-wide [**CyberSkill Unified Release Standard**](https://github.com/cyberskill-official/.github/blob/main/docs/standards/release.md).

## Compatibility policy

- **Calendar-counter versioning (`YYYY.M.N`):** Year and month of release followed by a strictly monotonic counter `N` (`2026.12.1`, `2026.12.2`, `2027.1.3`). Months omit leading zeros per npm semver rules. Use `node scripts/bump-version.mjs <version>` to update all synchronized version markers cleanly. Code under `skill/scripts/` reads the version from one literal, `DSAF_VERSION` in `skill/scripts/version.mjs` (the standalone skill has no `package.json`); every `*_VERSION` constant aliases it. Outside code, the current version is a literal in 12 files, listed with their reasons in `VERSION_LITERAL_FILES` in `scripts/bump-version.mjs`: `package.json` (npm), `skill/scripts/version.mjs` (code), `skill/SKILL.md` (`dsaf update` reads the `DSAF v<version>` in its description to detect an installed skill), copy-paste pins in `README.md`, `docs/index.md`, `docs/ci-recipes.md`, `docs/configuration.md`, `docs/exit-codes.md`, `docs/ai-agents.md` and `docs/network-and-privacy.md`, the rule-count sentence in `docs/getting-started.md`, and the demo report `docs/public/demo/sample-report.html`. The bump rewrites only those files. The version sentences in `README.md`, `docs/index.md` and `docs/getting-started.md` are written by `scripts/generate-rule-docs.mjs`, and `plugins/` and `.claude-plugin/` by `scripts/sync-claude-plugin.mjs`; the bump runs both unless `--no-sync` is given. Fixtures record the release they were written for and are not bumped. `node scripts/bump-version.mjs --check` fails when the files that contain the current version differ from that list, when `version.mjs` differs from `package.json`, or when any `*_VERSION` constant in `skill/scripts/` is not `DSAF_VERSION`. In a git work tree it reads the files from `git ls-files` (tracked plus untracked, not ignored), so ignored output such as `audit-output/` does not count; outside git it walks the directory.
- **Gate stability (`--rule-set`):** Pinning `--rule-set <version>` (for example `2026.12`) freezes blocking rules to that release; rules introduced later report at `Finish` and never fail the build until the pin moves.
- **Experimental grace period:** New gating rules enter with `maturity: "experimental"` for at least one release before becoming blocking on default profiles. Default gate changes are documented explicitly under "Behaviour change" in `RELEASE_NOTES.md`.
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

Every push to `main` or `chore/release-*` and every pull request targeting `main` runs 16 required jobs defined in `.github/workflows/ci.yml`:

| Job | Parallel matrix | Scope |
|---|---|---|
| `verify` | `12` (`ubuntu`, `macos`, `windows` × Node `20`, `22`, `24`, `26`) | Full `npm test` isolation suite, VitePress theme dogfooding, and packed tarball install test |
| `runtime-playwright` | `1` | Live browser verification across sample demos and fixtures, VitePress build and home, getting-started, and rules-reference browser audits, runtime rule coverage, Ajv + Playwright JSON Schema suite (`tests/schemas/run.mjs`), forensic runtime ratchet, and TypeScript public API type check |
| `action-smoke` | `1` | Composite GitHub Action (`action.yml`) end-to-end execution on Ubuntu (including `run-doctor`) |
| `action-smoke-windows` | `1` | Composite GitHub Action (`action.yml`) end-to-end execution on Windows |
| `accuracy` | `1` | W3C Accessibility Conformance Testing (ACT), static forensic and design-system drift accuracy ratchets (`benchmarks/accuracy/run-act.mjs --check`, `benchmarks/accuracy/run-forensic.mjs --check` and `benchmarks/design-system/run.mjs --check`) |

Repository rulesets require all 16 checks to pass via pull request before merging into `main`.

## Manual release pipeline (`publish.yml`)

Merging pull requests into `main` runs `ci.yml` only — **never** npm publish, tag creation, GitHub Pages deployment, or `cyberskill-official/plugins` dispatch. Releases run exclusively via manual `workflow_dispatch` on **`Release (npm, Tag, Pages & Plugins)`** (filename `.github/workflows/publish.yml`, retained for npm OIDC Trusted Publishing).

### Inputs (`workflow_dispatch`)

- `version` (optional): explicit `YYYY.M.N` version to bump to. Leave blank to release an already-bumped untagged `package.json` version, or automatically compute the next monotonic CalVer `YYYY.M.(INT+1)` when `package.json`'s version is already tagged.
- `dry_run` (default `false`): verifies version bump/preflight or CI without opening PRs, publishing npm, tagging, or deploying Pages.
- `skip_pages` (default `false`): skips the `deploy-pages` (`workflow_call`) job for this release.

### Pipeline stages

1. **`plan`:** Confirms `refs/heads/main`. If `version` is supplied or `v<current>` already exists on `origin`, selects `mode=prepare`; otherwise selects `mode=release` and fails fast unless `bump-version.mjs --check`, `sync-claude-plugin.mjs --check`, and `RELEASE_NOTES.md` (`## v<version>`) all pass.
2. **`prepare` (`mode=prepare` — Run #1):** Runs `node scripts/bump-version.mjs <target> --release-notes` (updating all version pins, `plugins/dsaf/`, generated rule docs, and `RELEASE_NOTES.md`), creates a GitHub-verified signed commit via `cyberskill-official/.github/actions/signed-commit@main` (`createCommitOnBranch`), opens PR `chore(release): v<target>`, waits for `commit-identity` and merges (merge commit) via the `CyberSkill Plugins Sync` GitHub App, and dispatches Run #2 (`publish.yml` on the new `main` SHA). Falls back cleanly to leaving the signed PR open if the App lacks repo write/actions access.
3. **`ci` (`mode=release` — Run #2):** Re-runs the complete 16-job `ci.yml` matrix on the exact release commit SHA.
4. **`publish`:** Waits for manual reviewer approval on the `npm-release` GitHub environment, then:
   - Executes `npm test` and verifies `package.json#files` excludes repository-only folders (`docs/`, `fixtures/`, `scripts/`, `examples/`, `benchmarks/`, `tests/`, `.github/`, `.claude-plugin/`, `plugins/`, `action.yml`).
   - Resolves the target npm dist-tag (`latest`, `next`, or `maintenance-v<major>`) and checks whether the floating major tag should advance.
   - Publishes via npm `11.5.1+` trusted publishing (`npm publish --provenance --access public --tag <dist-tag>`) using OpenID Connect (OIDC) without stored npm tokens.
5. **`finalize`:** Calls the central `cyberskill-official/.github/.github/workflows/release-finalize.yml@main` reusable workflow, which creates tag `v<version>`, publishes the GitHub Release with `dsaf-v<version>.plugin`, `dsaf-v<version>-plugin.zip`, and `SHA256SUMS.txt` from the matching `RELEASE_NOTES.md` entry, moves the floating major tag `v<major>` (`v2026`) forward on eligible `latest` releases, and dispatches `sync-plugin` to `cyberskill-official/plugins`. The `lock-tags` ruleset lets only organisation admins move tags, so the floating-tag step needs the `FLOATING_TAG_TOKEN` secret (a fine-grained admin token, Contents and Workflows: read and write, this repository only); without it, or when the token is refused, the tag stays where it was and a warning prints the command to move it by hand, while the release itself still succeeds.
6. **`deploy-pages`:** Runs after `finalize` and calls `.github/workflows/pages.yml` (`workflow_call`) to build and deploy `https://dsaf.cyberskill.world/`. Skip it with the `skip_pages` input. `pages.yml` also supports manual `workflow_dispatch` for docs-only hotfixes and has no `push: [main]` trigger.
7. **`summary`:** Writes release links and job statuses to `$GITHUB_STEP_SUMMARY`.

## Releasing a new version

1. Merge feature/fix PRs to `main` (merges stay silent: CI only).
2. Open **Actions → Release (npm, Tag, Pages & Plugins) → Run workflow** on `main`:
   - **1-click flow:** leave `version` blank (or enter an explicit `YYYY.M.N`) and click **Run workflow**. Run #1 creates/merges the signed version-bump PR and triggers Run #2; approve `npm-release` when prompted.
   - **Manual PR prep flow (when editing `RELEASE_NOTES.md` by hand):** run `node scripts/bump-version.mjs --next --release-notes`, refine `RELEASE_NOTES.md`, verify `npm test`, merge via PR, then run **`Release (npm, Tag, Pages & Plugins)`** on `main` and approve `npm-release`.
3. Verify `npm view @cyberskill/dsaf dist-tags` and `https://dsaf.cyberskill.world/`.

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
