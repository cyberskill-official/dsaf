# Releasing

How a version of `@cyberskill/dsaf` gets out, when the floating `v2026` tag moves, and how to roll back. The description of the workflows was checked against `.github/workflows/publish.yml` and `.github/workflows/ci.yml`.

## Compatibility policy

- Versions follow semver. While DSAF is `0.x`, a minor release may change the default gate; the change is announced under "Behaviour change" in `RELEASE_NOTES.md`. A patch release never adds a rule that gates.
- `--rule-set <version>` pins the gate to the rules of that version: newer rules are reported at Finish and never block. A repository that is green on `0.18` stays green on `0.19` with `--profile strict --rule-set 0.18`.
- A new rule enters with `maturity: experimental` and stays there for one full minor release before it is promoted to `stable`.
- Generated configuration pins an exact version. Only `cyberskill-official/dsaf@v2026` and the npm dist-tags move.

## Channels

| Channel | What it is | Who moves it |
|---|---|---|
| npm dist-tag `next` | Pre-releases: `X.Y.Z-alpha.N`, `-beta.N`, `-rc.N` | The publish workflow, for any version with a pre-release part |
| npm dist-tag `latest` | The newest stable version | The publish workflow, for a stable version that is not older than an existing stable tag |
| npm dist-tag `maintenance-v<major>` | A stable patch to an older line | The publish workflow, for a stable version older than an existing stable tag |
| Git tag `vX.Y.Z` | One per published version from `0.18.0` on, never moved, never reused. Versions `0.10.0` to `0.17.0` have no git tag (see below) | The maintainer |
| Git tag `v2026` | Floating: what `uses: cyberskill-official/dsaf@v2026` runs | The publish workflow, right after a stable publish (see below) |

## CI and branch protection

`ci.yml` runs on every push to `main` and `release/**`, on every pull request to `main`, and as the first job of `publish.yml`. It has 12 jobs:

| Job | Count | What it runs |
|---|---|---|
| `verify` | 9 | `npm test` on `ubuntu-latest`, `macos-latest` and `windows-latest`, each with Node 20, 22 and 24; then a static check of `docs/` and a smoke test of the packed tarball |
| `runtime-playwright` | 1 | The browser checks, the browser self-test, the runtime accuracy check, and the type check of the public API |
| `action-smoke` | 1 | The composite GitHub Action against `docs/` |
| `accuracy` | 1 | The W3C ACT accuracy check (`benchmarks/accuracy/run-act.mjs --check`) |

All 12 are required, the three Windows jobs included; none is allowed to fail.

`main` is protected by a repository ruleset: a change reaches `main` only through a pull request, the 12 jobs must pass on it, and force pushes and deletion are blocked. No approving review is required. `release/**` branches are not protected, so work on a release line is pushed directly and merged to `main` by pull request.

## What `publish.yml` does

It runs on a push of a tag matching `v*.*.*`, or by hand (`workflow_dispatch`).

1. **`ci` job.** Runs the whole of `ci.yml` for the same commit. Nothing is published unless it passes.
2. **`publish` job.**
   1. Runs `npm test`.
   2. Checks that the tag equals `v` + the version in `package.json`. For a manual run, the tag `v<version>` must already exist and point at the commit being built.
   3. Checks the packed file list: `docs/`, `fixtures/`, `scripts/`, `examples/`, `.github/` and `action.yml` must not be in the tarball.
   4. Chooses the dist-tag: the value of `publishConfig.tag` in `package.json` when it is set and is not `latest` (today `next`); otherwise `next` for a pre-release; `maintenance-v<major>` for a stable version older than an existing stable tag; otherwise `latest`.
   5. Decides whether the floating tag may move: only for a tag push of a stable version that is not older than another stable tag of the same major.
   6. Checks that npm is 11.5.1 or later (needed for trusted publishing).
   7. Runs `npm publish --provenance --access public --tag <dist-tag>` with an OIDC identity; no npm token is stored.
3. **`update-floating-tag` job.** When step 5 allowed it, force-moves `v<major>` (today `v2026`; the major is the year, so the floating tag changes name each January) to the released commit.

A manual `npm publish` from a laptop does not read `publishConfig.tag` (npm 12 dry run reports `latest`), so pass the channel yourself: `npm publish --tag next`.

The workflow does not create a GitHub Release, does not wait for a soak period, and does not roll anything back. Those are the manual steps below.

## The release train

### 1. Pre-release on `next`

1. Set the version (for example `2026.12.1`) with `node scripts/bump-version.mjs <version>` (it rewrites every copy of the current version), and add the `## v<version>` entry to `RELEASE_NOTES.md`.
2. `npm test` must end with `ALL_DSAF_ISOLATION_AND_INTEGRITY_CHECKS_PASSED`.
3. Commit, then tag and push:
   ```bash
   git tag v2026.12.1
   git push origin release/0.19 v2026.12.1
   ```
4. The workflow publishes to `next`. `latest` and `v2026` do not move.
5. Create the GitHub Release, marked as a pre-release:
   ```bash
   gh release create v2026.12.1 --prerelease --title "v2026.12.1" --notes "See RELEASE_NOTES.md"
   ```
6. Check: `npm view @cyberskill/dsaf dist-tags` shows the version under `next`.

Order: `alpha` (features still landing), `beta` (feature complete, behaviour may still change), `rc` (only regression fixes). Each one is a new version, tag and GitHub Release.

### 2. Soak

A release candidate stays on `next` for at least 7 days. It becomes stable only when, at the end of that time:

- no regression against the previous stable version is open (an issue labelled `regression`), and
- CI on the release branch is green, including the accuracy check.

A regression found during the soak is fixed in a new `rc`, and the 7 days start again.

### 3. Stable

1. Set the version without a pre-release part (`0.19.0`), update `RELEASE_NOTES.md`, run `npm test`, and merge to `main` through a pull request (the 12 CI jobs must pass; see "CI and branch protection").
2. Tag and push `v0.19.0`.
3. The workflow publishes to `latest` and moves `v2026` to this commit.
4. Create the GitHub Release (no `--prerelease`).
5. Check: `npm view @cyberskill/dsaf dist-tags`, and `git ls-remote origin refs/tags/v2026` shows the new commit.

### When `v2026` moves

`v2026` moves in the same workflow run that publishes a stable version. There is no separate delay after a stable publish, so the soak in step 2 is the gate: a version is tagged stable only after its release candidate has soaked with no open regression. Pre-release tags never move `v2026`. A stable patch to an older line (published as `maintenance-v0`) does not move it either.

From `0.18.0` on, every version in `RELEASE_NOTES.md` gets its own `vX.Y.Z` tag and a GitHub Release. Versions `0.10.0` to `0.17.0` are in `RELEASE_NOTES.md` but have no git tag, and none will be added: the tags in the repository go from `v0.9.7` to `v0.18.0`.

## Rollback

Use this when a published version has a regression. Do the steps in order; each one is safe to repeat.

1. **Point users back at the last good version.**
   ```bash
   npm dist-tag add @cyberskill/dsaf@<good> latest     # or: next, for a bad pre-release
   npm view @cyberskill/dsaf dist-tags                 # confirm
   ```
2. **Warn people who pinned the bad version.**
   ```bash
   npm deprecate @cyberskill/dsaf@<bad> "Regression: <one line>. Use <good> or wait for <fix>."
   ```
   Do not `npm unpublish`: it breaks everyone who pinned the version, and the version number can never be used again either way.
3. **Move the floating Action tag back** (only if the bad version was stable, so `v2026` moved).
   ```bash
   git fetch --tags origin
   git tag -f v2026 v<good>
   git push origin refs/tags/v2026 --force
   git ls-remote origin refs/tags/v2026                # confirm it equals v<good>
   ```
4. **Leave the version tag in place.** Do not delete or move `v<bad>`: it is the record of what was published. Edit its GitHub Release to say it is withdrawn and link the fix.
5. **Fix forward.** Publish the fix as a new patch version through the train above. Publishing it moves `latest` and `v2026` forward again. A stable fix for a regression may skip the 7-day soak when the previous stable version is the comparison and CI is green.
6. **Undo the deprecation message only if it was wrong:** `npm deprecate @cyberskill/dsaf@<bad> ""`.

Users whose generated configs pin an exact version are not affected by a bad release until they run `dsaf update`. Users on `@latest`, `--track-latest` or `cyberskill-official/dsaf@v2026` are back on the good version after steps 1 and 3.

## Version numbers

Versions are `YYYY.M.N`: year and month of the release, then a counter `N` that only goes up and never restarts
(`2026.12.1`, `2026.12.2`, `2027.1.3`). The month has no leading zero, because npm rejects one. Change the version
with `node scripts/bump-version.mjs <version>`.

- There are no `-alpha` / `-rc` suffixes. While `publishConfig.tag` in `package.json` is `next`, every publish goes
  to the dist-tag `next` and the floating Action tag does not move.
- General availability: set `publishConfig.tag` to `latest` (or remove it), bump, tag. From then on `latest` and the
  floating tag move with each release.
- The floating Action tag is `v<major>`, and the major is the year: `cyberskill-official/dsaf@v2026`. Workflows that track it
  need the new name each January; `dsaf setup --track-latest` writes the current one.
- `since` in the rule metadata and `--rule-set` keep the pre-2026.12 numbers (`0.18`, `0.19`) for older rules.

## General-availability checklist (owner)

Engineering work for this release is finished. These items are the owner's and block general availability, not
the `next` channel:

| Item | Done when |
|---|---|
| Whole-codebase security review | A review of all scripts (not only the release diff) has no open finding at or above the agreed severity, and its result is recorded in the repository. |
| APCA licence review | Legal has confirmed the terms under which the APCA contrast figures (`Lc`) may ship in a commercially supported product, or the APCA output is removed. |
| Copyright holder | `LICENSE` names the legal entity that owns the code. |
| CODEOWNERS | `.github/CODEOWNERS` names a team of the organisation, with at least two maintainers. |
| npm trusted publishing | The npm package is linked to `publish.yml` of the new repository (OIDC), and a `next` publish has succeeded. |
| Trial feedback | False positives and misses reported by the trial users are triaged. |
