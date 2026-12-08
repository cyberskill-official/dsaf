# Releasing

This page describes how a version of `@cyberskill/dsaf` is published, when the floating `v2026` tag moves, and how to roll back a release. The workflows it refers to are `.github/workflows/publish.yml` and `.github/workflows/ci.yml`.

## Compatibility policy

- Versions are `YYYY.M.N` (see "Version numbers"). A release that changes the default gate says so under "Behaviour change" in `RELEASE_NOTES.md`.
- `--rule-set <version>` pins the gate to the rules of that version: newer rules are reported at Finish and never block. A repository that is green on `2026.12` stays green on a later version with the same `--profile` and `--rule-set 2026.12`.
- A new rule enters with `maturity: experimental` and stays there for one release before it is promoted to `stable`.
- Generated configuration pins an exact version. Only `cyberskill-official/dsaf@v2026` and the npm dist-tags move.

## Channels

| Channel | What it is | Who moves it |
|---|---|---|
| npm dist-tag `next` | Versions published before general availability | The publish workflow, while `publishConfig.tag` in `package.json` is `next` |
| npm dist-tag `latest` | The newest stable version | The publish workflow, for a stable version that is not older than an existing stable tag. Before general availability there is no stable version, so the workflow also points `latest` at each `next` release |
| npm dist-tag `maintenance-v<major>` | A stable patch to an older line | The publish workflow, for a stable version older than an existing stable tag |
| Git tag `vX.Y.Z` | One per published version, never moved, never reused | The publish workflow, right after the publish |
| Git tag `v2026` | Floating: what `uses: cyberskill-official/dsaf@v2026` runs | The publish workflow, right after a stable publish (see below) |

## CI and branch protection

`ci.yml` runs on every push to `main` and `release/**`, on every pull request to `main`, and as the `ci` job of `publish.yml`. It has 12 jobs:

| Job | Count | What it runs |
|---|---|---|
| `verify` | 9 | `npm test` on `ubuntu-latest`, `macos-latest` and `windows-latest`, each with Node 20, 22 and 24; then a static check of the site's custom theme (`docs/.vitepress/theme`) and a smoke test of the packed tarball |
| `runtime-playwright` | 1 | The browser checks, the build of the documentation site (`docs/`, VitePress) with a browser check of its home page, the browser self-test, the runtime accuracy check, and the type check of the public API |
| `action-smoke` | 1 | The composite GitHub Action against `docs/.vitepress/theme` |
| `accuracy` | 1 | The W3C ACT accuracy check (`benchmarks/accuracy/run-act.mjs --check`) |

All 12 are required, the three Windows jobs included; none is allowed to fail.

`main` is protected by a repository ruleset: a change reaches `main` only through a pull request, the 12 jobs must pass on it, and force pushes and deletion are blocked. No approving review is required. `release/**` branches are not protected, so work on a release line is pushed directly and merged to `main` by pull request.

## What `publish.yml` does

It runs when a commit on `main` changes `package.json`, or by hand (`workflow_dispatch`, on `main` only). A release happens only when the version in `package.json` has no git tag yet; otherwise the run ends after the first job. The maintainer never pushes a `v*.*.*` tag: the workflow creates it after the publish.

The `publish` job runs in the GitHub environment `npm-release`. With required reviewers on that environment (Settings, then Environments), the run waits for approval before anything is published; the npm trusted publisher should name the same environment. Approving is the only manual step of a release.

1. The `plan` job reads the version and checks whether `v<version>` exists. If it does, the remaining jobs are skipped and nobody is asked to approve.
2. The `ci` job runs the whole of `ci.yml` for the same commit. Nothing is published unless it passes.
3. The `publish` job, after approval:
   1. Runs `npm test`.
   2. Checks the packed file list: `docs/`, `fixtures/`, `scripts/`, `examples/`, `.github/`, `action.yml`, `.evolve` directories and `.DS_Store` files must not be in the tarball.
   3. Chooses the dist-tag: the value of `publishConfig.tag` in `package.json` when it is set and is not `latest` (today `next`); otherwise `maintenance-v<major>` for a version older than an existing tag; otherwise `latest`.
   4. Decides whether the floating tag may move: only for a `latest` publish that is not older than another tag of the same major.
   5. Checks that npm is 11.5.1 or later (needed for trusted publishing).
   6. Checks that the commit is on `main`. A maintenance line needs its branch added to this check first.
   7. Runs `npm publish --provenance --access public --tag <dist-tag>` with an OIDC identity; no npm token is stored. If the version is already on npm (a re-run), this step is skipped.
   8. While the channel is `next`: waits until the registry lists the version, then runs `npm dist-tag add @cyberskill/dsaf@<version> latest`. This needs the dist-tag permission on the npm trusted publisher. If it fails, the step prints a warning with the command to run by hand and the release continues.
4. The `tag-and-release` job creates the tag `v<version>` on the released commit and a GitHub Release whose text is that version's section of `RELEASE_NOTES.md` (marked pre-release unless the dist-tag is `latest`). The tag is created with the workflow token, so it is not signed by a maintainer and does not start another run.
5. The `update-floating-tag` job runs when step 3.4 allowed it. It force-moves `v<major>` (today `v2026`; the major is the year, so the floating tag changes name each January) to the released commit.

If a ruleset protects `v*` tags, GitHub Actions needs to be on its bypass list, or steps 4 and 5 fail after the package is already published (re-run the failed jobs once the ruleset is fixed).

A manual `npm publish` from a laptop does not read `publishConfig.tag` (npm 12 dry run reports `latest`), so pass the channel yourself: `npm publish --tag next`.

The workflow does not wait for a soak period and does not roll anything back. Both are manual and are described below.

## The release train

### 1. Pre-release on `next`

1. Set the version (for example `2026.12.4`) with `node scripts/bump-version.mjs <version>` (it rewrites every copy of the current version), and add the `## v<version>` entry to `RELEASE_NOTES.md`.
2. `npm test` must end with `ALL_DSAF_ISOLATION_AND_INTEGRITY_CHECKS_PASSED`.
3. Commit and merge to `main` through a pull request.
4. Approve the `npm-release` deployment of the "Publish to npm" run that the merge starts (Actions tab, open the run, then Review deployments).
5. The workflow publishes to `next`, then creates the tag and a pre-release GitHub Release. `latest` is pointed at the same version, and `v2026` does not move.
6. Check: `npm view @cyberskill/dsaf dist-tags` shows the version under `next` and `latest`.

### 2. Soak

A version stays on `next` for at least 7 days. It becomes stable only when, at the end of that time:

- no regression against the previous stable version is open (an issue labelled `regression`), and
- CI on the release branch is green, including the accuracy check.

A regression found during the soak is fixed in a new version, and the 7 days start again.

### 3. Stable

1. Set `publishConfig.tag` to `latest` (or remove it), set the next version, update `RELEASE_NOTES.md`, run `npm test`, and merge to `main` through a pull request (the 12 CI jobs must pass; see "CI and branch protection").
2. Approve the `npm-release` deployment of the run that the merge starts.
3. The workflow publishes to `latest`, creates the tag and the GitHub Release, and moves `v2026` to this commit.
4. Check: `npm view @cyberskill/dsaf dist-tags`, and `git ls-remote origin refs/tags/v2026` shows the new commit.

### When `v2026` moves

`v2026` moves in the same workflow run that publishes a stable version. There is no separate delay after a stable publish, so the soak in step 2 is the gate: a version is tagged stable only after the version before it has soaked with no open regression. Pre-release tags never move `v2026`. A stable patch to an older line (published as `maintenance-v<major>`) does not move it either.

Every version in `RELEASE_NOTES.md` gets its own `vX.Y.Z` tag and a GitHub Release.

## Rollback

Use this when a published version has a regression. Do the steps in order; each one is safe to repeat.

1. Point users back at the last good version.
   ```bash
   npm dist-tag add @cyberskill/dsaf@<good> latest     # or: next, for a bad pre-release
   npm view @cyberskill/dsaf dist-tags                 # confirm
   ```
2. Warn people who pinned the bad version.
   ```bash
   npm deprecate @cyberskill/dsaf@<bad> "Regression: <one line>. Use <good> or wait for <fix>."
   ```
   Do not `npm unpublish`: it breaks everyone who pinned the version, and the version number can never be used again either way.
3. Move the floating Action tag back (only if the bad version was stable, so `v2026` moved).
   ```bash
   git fetch --tags origin
   git tag -f v2026 v<good>
   git push origin refs/tags/v2026 --force
   git ls-remote origin refs/tags/v2026                # confirm it equals v<good>
   ```
4. Leave the version tag in place. Do not delete or move `v<bad>`: it is the record of what was published. Edit its GitHub Release to say it is withdrawn and link the fix.
5. Fix forward: publish the fix as a new patch version through the train above. Publishing it moves `latest` and `v2026` forward again. A stable fix for a regression may skip the 7-day soak when the previous stable version is the comparison and CI is green.
6. Undo the deprecation message only if it was wrong: `npm deprecate @cyberskill/dsaf@<bad> ""`.

Users whose generated configs pin an exact version are not affected by a bad release until they run `dsaf update`. Users on `@latest`, `--track-latest` or `cyberskill-official/dsaf@v2026` are back on the good version after steps 1 and 3.

## Version numbers

Versions are `YYYY.M.N`: year and month of the release, then a counter `N` that only goes up and never restarts
(`2026.12.1`, `2026.12.2`, `2027.1.3`). The month has no leading zero, because npm rejects one. Change the version
with `node scripts/bump-version.mjs <version>`.

- There are no `-alpha` / `-rc` suffixes. While `publishConfig.tag` in `package.json` is `next`, every publish goes
  to the dist-tag `next` and the floating Action tag does not move.
- General availability: set `publishConfig.tag` to `latest` (or remove it), bump, merge and approve the publish. From then on `latest` and the
  floating tag move with each release.
- The floating Action tag is `v<major>`, and the major is the year: `cyberskill-official/dsaf@v2026`. Workflows that track it
  need the new name each January; `dsaf setup --track-latest` writes the current one.

## General-availability checklist (owner)

Engineering work for this release is finished. The items below belong to the owner. They block general
availability; publishing to `next` does not depend on them.

| Item | Done when |
|---|---|
| Whole-codebase security review | A review of all scripts (not only the release diff) has no open finding at or above the agreed severity, and its result is recorded in the repository. |
| APCA licence review | Legal has confirmed the terms under which the APCA contrast figures (`Lc`) may ship in a commercially supported product, or the APCA output is removed. |
| Copyright holder | `LICENSE` names the legal entity that owns the code. |
| CODEOWNERS | `.github/CODEOWNERS` names a team of the organisation, with at least two maintainers. |
| npm trusted publishing | The npm package is linked to `publish.yml` of `cyberskill-official/dsaf` (OIDC), and a `next` publish has succeeded. |
| Trial feedback | False positives and misses reported by the trial users are triaged. |
