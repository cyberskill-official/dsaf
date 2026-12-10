# Releasing & Compatibility

This document defines `@cyberskill/dsaf`'s versioning policy, distribution channels, automated Continuous Integration gates, OpenID Connect (OIDC) publishing pipeline, and rollback procedures.

## Compatibility policy

- **Calendar-counter versioning (`YYYY.M.N`):** Year and month of release followed by a strictly monotonic counter `N` (`2026.12.1`, `2026.12.2`, `2027.1.3`). Months omit leading zeros per npm semver rules. Use `node scripts/bump-version.mjs <version>` to update all synchronized version markers cleanly.
- **Gate stability (`--rule-set`):** Pinning `--rule-set <version>` (for example `2026.12`) freezes blocking rules to that release; rules introduced later report at `Finish` and never fail the build until the pin moves.
- **Experimental grace period:** New gating rules enter with `maturity: "experimental"` for at least one release before becoming blocking on default profiles. Default gate changes are documented explicitly under "Behaviour change" in `RELEASE_NOTES.md`.
- **Reproducible pins:** Generated repository configurations pin exact versions (`@cyberskill/dsaf@2026.12.4`). Only the floating GitHub Action tag (`cyberskill-official/dsaf@v2026`) and npm dist-tags advance across releases.

## Distribution channels

| Channel | Purpose | Updated by |
|---|---|---|
| npm dist-tag `next` | Pre-general-availability releases | Publish workflow while `publishConfig.tag` in `package.json` is `next` |
| npm dist-tag `latest` | Default install channel (`npx @cyberskill/dsaf`) | Publish workflow on stable releases (also mirrored during `next` pre-releases so plain installs pull current fixes) |
| npm dist-tag `maintenance-v<major>` | Backported fixes to older annual lines | Publish workflow when publishing an older major version |
| Git tag `vX.Y.Z` | Immutable per-release tag | Publish workflow after npm publication succeeds |
| Git tag `v2026` | Floating major Action reference (`@v2026`) | Publish workflow following stable `latest` releases on the active annual line |

## Continuous Integration and branch protection

Every push to `main` or `release/**` and every pull request targeting `main` runs 12 required jobs defined in `.github/workflows/ci.yml`:

| Job | Parallel matrix | Scope |
|---|---|---|
| `verify` | `9` (`ubuntu`, `macos`, `windows` × Node `20`, `22`, `24`) | Full `npm test` isolation suite, VitePress theme dogfooding, and packed tarball install test |
| `runtime-playwright` | `1` | Live browser verification across sample demos and fixtures, VitePress build and home, getting-started, and rules-reference browser audits, runtime rule coverage, Ajv + Playwright JSON Schema suite (`tests/schemas/run.mjs`), forensic runtime ratchet, and TypeScript public API type check |
| `action-smoke` | `1` | Composite GitHub Action (`action.yml`) end-to-end execution |
| `accuracy` | `1` | W3C Accessibility Conformance Testing (ACT) and static forensic accuracy ratchets (`benchmarks/accuracy/run-act.mjs --check` and `benchmarks/accuracy/run-forensic.mjs --check`) |

Repository rulesets require all 12 checks to pass via pull request before merging into `main`.

## Automated release pipeline (`publish.yml`)

Publishing runs via `.github/workflows/publish.yml` whenever a commit merged to `main` updates `package.json` (or via manual dispatch on `main`). Releases proceed only when no `v<version>` Git tag exists yet.

1. **`plan`:** Confirms `v<version>` does not yet exist; skips cleanly if already tagged.
2. **`ci`:** Re-runs the complete 12-job `ci.yml` matrix on the target commit.
3. **`publish`:** Waits for manual reviewer approval on the `npm-release` GitHub environment, then:
   - Executes `npm test` and verifies `package.json#files` excludes repository-only folders (`docs/`, `fixtures/`, `scripts/`, `examples/`, `benchmarks/`, `tests/`, `.github/`, `.claude-plugin/`, `plugins/`, `action.yml`).
   - Resolves the target npm dist-tag (`next`, `maintenance-v<major>`, or `latest`) and checks whether the floating major tag should advance.
   - Publishes via npm `11.5.1+` trusted publishing (`npm publish --provenance --access public --tag <dist-tag>`) using OpenID Connect (OIDC) without stored npm tokens.
   - During the pre-release period, aligns the `latest` dist-tag to the newly published version.
4. **`tag-and-release`:** Creates tag `v<version>` and publishes the GitHub Release using the matching `RELEASE_NOTES.md` entry.
5. **`update-floating-tag`:** Moves `v<major>` (`v2026`) forward on eligible stable releases.
6. **`notify-plugins`:** Dispatches update notifications to downstream plugin registries after tagging and publishing.

Manual local publishing via `npm publish` ignores `publishConfig.tag` on npm 12 — always pass `--tag next` explicitly if running manually during pre-release.

## Release workflow

### 1. Pre-release (`next`)

1. Bump the version across all markers with `node scripts/bump-version.mjs <version>` and add the `## v<version>` section in `RELEASE_NOTES.md`.
2. Verify `npm test` finishes with `ALL_DSAF_ISOLATION_AND_INTEGRITY_CHECKS_PASSED`.
3. Merge to `main` via pull request, then approve the `npm-release` deployment in GitHub Actions.
4. Confirm `npm view @cyberskill/dsaf dist-tags` reflects the new version.

### 2. Soak period

Pre-release versions soak on `next` for at least 7 days with zero open `regression`-labeled issues and green accuracy checks before promoting to general availability.

### 3. Stable general availability (`latest`)

1. Update `publishConfig.tag` in `package.json` to `"latest"` (or remove it), bump the version, update `RELEASE_NOTES.md`, verify `npm test`, and merge to `main`.
2. Approve the `npm-release` deployment; the workflow publishes to `latest`, creates the GitHub Release, and advances `v2026`.
3. Verify `npm view @cyberskill/dsaf dist-tags` and `git ls-remote origin refs/tags/v2026`.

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

Before promoting `@cyberskill/dsaf` from the `next` channel to general availability, the following readiness criteria apply:

| Criterion | Completion standard |
|---|---|
| **Full codebase security review** | Complete audit across all CLI, MCP, hook, and GitHub Action scripts with zero unresolved high/critical findings recorded. |
| **APCA licensing verification** | Legal confirmation covering Accessible Perceptual Contrast Algorithm (`Lc`) metric output in commercial contexts, or removal if restricted. |
| **Legal copyright & governance** | Verified legal entity listed in `LICENSE` and multi-maintainer team ownership configured in `.github/CODEOWNERS`. |
| **Trusted publishing verification** | OpenID Connect (OIDC) npm trusted publisher linked to `.github/workflows/publish.yml` with a verified `next` publication. |
| **Early adopter triage** | False positives and accuracy reports from pre-release evaluations triaged and reflected in `benchmarks/accuracy/`. |
