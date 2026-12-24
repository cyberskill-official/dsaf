# Continuous Integration Recipes

Every Continuous Integration recipe below pins `@cyberskill/dsaf@2026.12.16`, archives standard machine-readable reports, and fails the pipeline cleanly on [exit codes](exit-codes.md) `1`, `2`, and `3`.

## Common reporting flags (`dsaf check` and `dsaf audit`)

| Flag | Generated artifact |
|---|---|
| `--sarif <file>` | Static Analysis Results Interchange Format (SARIF 2.1.0) with `partialFingerprints`, rule `helpUri` links, and taxonomy tags. For the same reasons as the `DSAF gate` suite of `--junit`, `invocations` has `executionSuccessful: false`, the exit code and one `toolExecutionNotifications` entry per reason. |
| `--junit <file>` | JUnit XML report with one test case per active finding. A test case is a `<failure>` when its tier gates under `--fail-on` (default `floor`), so the failure count agrees with the exit code. A run that stops or fails for another reason adds a `DSAF gate` suite: an `<error>` when the analysis is incomplete (exit `3`), a `<failure>` for each gate that is not a finding (files not analysed, `--fail-on-new`, unused ignores, a failed browser audit, a refused soft skip). |
| `--gitlab-codequality <file>` | GitLab Code Quality JSON report. |
| `--metrics <file>` | `dsaf-metrics/1` JSON summary (verdict, file coverage, finding counts without source paths). |
| `--wcag-summary <file.json\|file.md>` | Breakdown by Web Content Accessibility Guidelines (WCAG) success criterion, noting untested criteria explicitly. |
| `--fail-on floor\|reflex\|finish\|none` | Minimum severity tier that fails the pipeline (default `floor`). |

Static audits require **Node.js 20 or later** and nothing else. npm update checks are disabled automatically when `CI=true`; for platforms that do not export `CI=true`, set `DSAF_OFFLINE=1` ([Network and Privacy](network-and-privacy.md)). When installing from an internal registry, add `@cyberskill/dsaf` as a dev dependency and invoke `npx dsaf` instead of `npx -y @cyberskill/dsaf@2026.12.16`.

## GitHub Actions

### Composite GitHub Action (`action.yml`)

The official GitHub Action writes job summaries, uploads SARIF 2.1.0 results to GitHub Code Scanning, and posts one updated summary comment on pull requests:

```yaml
name: DSAF Gate
on:
  pull_request:
  push:
    branches: [main]
permissions:
  contents: read
  security-events: write   # Upload SARIF to Code Scanning
  pull-requests: write     # Post and update pull request summary
jobs:
  dsaf:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - uses: cyberskill-official/dsaf@v2026.12.16
        with:
          target: .
          profile: wcag22-aa
          fail-on-floor: "true"
          upload-sarif: "true"
          comment-pr: "true"
```

Run `dsaf setup --with-ci` to generate `.github/workflows/dsaf-gate.yml` pinned to the exact installed release (pass `--track-latest` to use the floating `@v2026` tag instead). The floating tag follows one annual release line, so when a newer line exists (`@v2027` once npm `latest` is a 2027 release, or the running CLI is), `dsaf update` rewrites `@v<year>` to the newer `@v<year>` and lists the change. Prerelease versions never count, and the rewrite happens only after `git ls-remote` confirms the newer tag exists on `cyberskill-official/dsaf`; offline, or when that check fails, the workflow is left as it is. Outputs `audit-summary.json` and `audit-summary.md` are placed in `out-dir` (default `dsaf-audit-output`), and the SARIF report is written to `sarif-file` (default `dsaf.sarif`).

Additional Action inputs: `scope` (monorepo subdirectory or `"new"` to scope to unbaselined findings), `out-dir`, `sarif-file`, `rule-set`, `fail-on`, `config`, `finding-baseline`, `fail-on-new` (automatically passes `--scope-new` when supported so baselined Floor findings do not fail the gate), `scope-new` (drops baselined findings from reports and Floor gate counts when `finding-baseline` is set), `jobs`, `changed-lines` (a git ref such as `origin/main`: only findings whose element or declaration the pull request adds, modifies or deletes lines in fail the gate, the rest are reported as pre-existing; needs `fetch-depth: 0` and dsaf since 2026.12.6, and the step fails early with a clear message on an older pinned `dsaf-version`, see [Pull request gating on changed lines](#pull-request-gating-on-changed-lines)), `gate-vendored` (`"true"` makes findings in files that declare themselves vendored or generated gate like authored code; default `"false"` reports them at Finish, see [Vendored and generated files](configuration.md#vendored-and-generated-files)), `extra-reports` (`"true"` adds `junit.xml`, `gl-code-quality-report.json`, `metrics.json`, and `wcag-summary.md` inside `out-dir`), `run-doctor`, `fail-on-doctor` (default `"false"`), `node-version` (default `22`), and `dsaf-version` (default `bundled`). Action outputs: `summary-json`, `summary-md`, `sarif-path`, `floor-count`, `reflex-count`. Fatal failures (`audit-exit` or `doctor-exit` `>= 2`, or a missing `audit-summary.json` / `doctor.json`) fail immediately with exit code `2` or `3` before SARIF upload, pull request comment, or the final Floor gate step; exit `3` means that some files or pages could not be analysed, and the job log and the job summary name them. With `fail-on-floor: "true"` (the default), the final gate step fails when the audit exits non-zero: the exit code of the CLI is the verdict. Only an older pinned `dsaf-version` without `--scope-new` is judged from its summary, so that baselined findings do not fail `fail-on-new`. True/false inputs accept `true` and `false` in any case; an empty value is the default, and any other value stops the run with exit code `2`; set `fail-on-doctor: "true"` with `run-doctor: "true"` to also fail on non-zero doctor diagnostics.

Three more inputs:

- `fail-on-unanalysed`: empty by default, so `failOnUnanalysed` in the config or the default of the dsaf version decides. `"true"` fails the gate on any skipped file or zero analysed files; `"false"` passes `--no-fail-on-unanalysed`, so no skipped file fails it (older pinned `dsaf-version` values never fail on skipped files by default and ignore it).
- `sarif-category`: the Code Scanning category of the upload. Code Scanning keeps one set of results per category for a commit, and every run of the action without this input uploads as `dsaf`, so with more than one run for a commit (a monorepo with one job per `scope`) the last upload replaces the others; a second run in the same job does not upload at all. Give each run its own, for example `sarif-category: dsaf/apps-web` and `sarif-category: dsaf/apps-admin`. Alerts belong to their category: after you set or change it, the alerts of the old category stay open until you delete the old analyses in the repository's Code Scanning settings (or through the REST API).
- `node-version`: the Node.js the action installs (default `22`); the steps after it in the same job run on that version too. `node-version: ""` installs nothing and uses the Node.js already on `PATH` (20 or later).

#### Pull requests from forks

A `pull_request` run for a fork gets a read-only token whatever `permissions:` asks for, so the summary comment cannot be posted. The SARIF upload works: [GitHub accepts Code Scanning results from every `pull_request` run](https://docs.github.com/en/code-security/code-scanning/troubleshooting-code-scanning/resource-not-accessible), with or without `security-events: write`. The audit, the job summary, the annotations and the gate work as usual. Both steps continue on error, and the action prints one warning for each that failed: for the comment, also when a pull request from the repository itself runs without `pull-requests: write`; for the upload, when Code Scanning is not enabled or a run on another event (such as `push`) lacks `security-events: write`.

Do not move the gate to `pull_request_target` to get a write token: that event runs with the base repository's token and secrets, and the gate would read the fork's files and its `dsaf.config.json` with them. To post a comment on fork pull requests, upload the reports as an artifact in the `pull_request` run and post them from a separate `workflow_run` workflow that does not check out the fork's code.

### Direct command-line workflow (custom report uploads)

```yaml
jobs:
  dsaf:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      security-events: write
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: 22
      - name: DSAF check
        run: npx -y @cyberskill/dsaf@2026.12.16 check . --sarif dsaf.sarif --junit dsaf-junit.xml --metrics dsaf-metrics.json
      - name: Upload SARIF
        if: always()
        uses: github/codeql-action/upload-sarif@915412ff23e8b7659517e607487dbeae018f2934 # v4
        with:
          sarif_file: dsaf.sarif
      - name: Archive reports
        if: always()
        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: dsaf-reports
          path: |
            dsaf-junit.xml
            dsaf-metrics.json
```

`if: always()` ensures reports remain downloadable even when the gate fails.

## GitLab CI

```yaml
dsaf:
  image: node:22
  script:
    - npx -y @cyberskill/dsaf@2026.12.16 check . --junit dsaf-junit.xml --gitlab-codequality gl-code-quality-report.json --sarif dsaf.sarif --metrics dsaf-metrics.json
  artifacts:
    when: always
    reports:
      junit: dsaf-junit.xml
      codequality: gl-code-quality-report.json
    paths:
      - dsaf.sarif
      - dsaf-metrics.json
```

- Fails on exit codes `1`, `2`, and `3`, while `artifacts: when: always` preserves reports on failure.
- Displays JUnit findings in the pipeline Tests view and Code Quality diffs inside the merge request widget.
- Pass `--fail-on none` to report findings advisory-only while keeping exit codes `2` and `3` blocking, or configure `allow_failure: { exit_codes: [3] }` if incomplete runs should warn without blocking.

## Azure DevOps

```yaml
trigger:
  - main
pr:
  - main
pool:
  vmImage: ubuntu-latest
variables:
  DSAF_OFFLINE: "1"
steps:
  - task: UseNode@1
    inputs:
      version: "22.x"
  - script: npx -y @cyberskill/dsaf@2026.12.16 check . --junit $(Build.ArtifactStagingDirectory)/dsaf-junit.xml --sarif $(Build.ArtifactStagingDirectory)/dsaf.sarif --metrics $(Build.ArtifactStagingDirectory)/dsaf-metrics.json
    displayName: DSAF check
  - task: PublishTestResults@2
    condition: succeededOrFailed()
    inputs:
      testResultsFormat: JUnit
      testResultsFiles: $(Build.ArtifactStagingDirectory)/dsaf-junit.xml
      testRunTitle: DSAF
  - task: PublishBuildArtifacts@1
    condition: succeededOrFailed()
    inputs:
      PathtoPublish: $(Build.ArtifactStagingDirectory)
      ArtifactName: CodeAnalysisLogs
```

- Findings surface in the **Tests** tab; publishing to `CodeAnalysisLogs` integrates with the Azure DevOps SARIF SAST Scans Tab extension.
- Azure DevOps does not set `CI=true`, so `DSAF_OFFLINE: "1"` prevents remote registry lookups.

## Jenkins

Requires Node.js 20 or later on the agent and the JUnit plugin:

```groovy
pipeline {
  agent any
  environment {
    DSAF_OFFLINE = '1'
  }
  stages {
    stage('DSAF') {
      steps {
        script {
          def code = sh(
            returnStatus: true,
            script: 'npx -y @cyberskill/dsaf@2026.12.16 check . --junit dsaf-junit.xml --sarif dsaf.sarif --metrics dsaf-metrics.json'
          )
          if (code == 1) {
            error('DSAF: gate failed — review findings report')
          } else if (code == 2) {
            error('DSAF: usage or configuration error')
          } else if (code != 0) {
            error("DSAF: analysis did not finish (exit ${code}); not a pass")
          }
        }
      }
    }
  }
  post {
    always {
      junit testResults: 'dsaf-junit.xml', allowEmptyResults: true
      archiveArtifacts artifacts: 'dsaf.sarif, dsaf-metrics.json', allowEmptyArchive: true
    }
  }
}
```

With the Warnings Next Generation plugin installed, add `recordIssues tool: sarif(pattern: 'dsaf.sarif')` in `post.always` to display SARIF annotations directly on builds.

## Pull request gating on changed lines

`--changed-lines <git-ref>` gates only findings whose element or declaration the pull request touches (added, modified or deleted lines); a finding elsewhere in a changed file gates too when the merge base did not have it, and every other finding is still reported, marked `pre-existing` ([details](cli-reference.md#changed-lines-gating)). It needs the base branch and enough history to compute the merge base, so set `fetch-depth: 0` (a shallow clone fails with exit `2` instead of gating nothing).

```yaml
name: DSAF changed lines
on: pull_request

jobs:
  dsaf:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: 22
      - name: DSAF check (changed lines only)
        env:
          BASE_REF: ${{ github.base_ref }}
        run: npx -y @cyberskill/dsaf@2026.12.16 check . --changed-lines "origin/$BASE_REF" --sarif dsaf.sarif
```

The composite Action takes the same option as its `changed-lines` input. It passes the value to `dsaf audit` through an environment variable, and the checkout still needs the full history:

```yaml
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0
      - uses: cyberskill-official/dsaf@v2026.12.16
        with:
          target: .
          changed-lines: origin/${{ github.base_ref }}
```

Under `--changed-lines`, a changed file is treated as vendored only when it already carried its `DO NOT EDIT` or `@generated` marker comment at the merge base (a new file never is), so a pull request cannot exempt its own change by adding a marker ([details](configuration.md#vendored-and-generated-files)).

For a pre-commit or agent hook, `dsaf hook check <dir> --changed <git-ref> --changed-lines <git-ref>` is the fast path: `--changed` scans only the changed files (and what a changed link or a moved submodule now leads to), and `--changed-lines` gates in them what it gates in a full run.

On GitLab CI, set `GIT_DEPTH: 0` and pass `--changed-lines "origin/$CI_MERGE_REQUEST_TARGET_BRANCH_NAME"`. The flag combines with `--finding-baseline <file> --scope-new --fail-on-new`: a finding then gates only when it is on a changed line and not baselined.

## Keep the policy outside the pull request

A pull request can edit `dsaf.config.json`, `.dsaf/waivers.json` and the finding baseline next to the code they apply to. DSAF shows such an edit in two ways:

- With `--changed-lines`, every policy file in the diff is reported as [`dsaf/policy-changed`](rules-reference.md#policy-changed) (`Finish`, so it does not fail the gate at the default `--fail-on floor`). This covers the configuration in force, the files it extends inside the repository, the waiver file and the `--finding-baseline` file. Rule levels, `ignores`, waivers and baselines cannot remove the finding.
- `dsaf check` and the Markdown report of `dsaf audit` have a `Policy` line: the rules that are off and how many findings that removed, the `ignores` globs and how many paths they left out, and the waived findings with their `Floor` count.

To enforce a policy that the pull request cannot change, read it from outside the checked-out branch and pass it with `--config`. The configuration in the branch is then not used, except for its `locked` settings, which can only make the run fail. This example reads the policy from the base branch:

```yaml
      - name: DSAF check (policy from the base branch)
        env:
          BASE_REF: ${{ github.base_ref }}
        run: |
          git show "origin/$BASE_REF:dsaf.config.json" > "$RUNNER_TEMP/dsaf.config.json"
          npx -y @cyberskill/dsaf@2026.12.16 check . --changed-lines "origin/$BASE_REF" --config "$RUNNER_TEMP/dsaf.config.json"
```

A few limits apply:

- Relative `extends` paths and the globs in `ignores` and `vendored` are resolved from the directory of the file passed with `--config`. A configuration outside the repository therefore cannot ignore paths inside it, so keep it to `profile`, `ruleSet`, `rules` and the boolean keys.
- `.dsaf/waivers.json` and `dsaf-ignore` comments are still read from the branch. `Floor` findings stay out of their reach while `"allowFloorWaivers"` is not `true` in the policy you pass.
- Protect the workflow file itself, for example with a `CODEOWNERS` entry or an organization ruleset that requires the workflow.

## Common pipeline enhancements

| Goal | Recommended flag or command |
|---|---|
| Keep existing rules steady across CLI upgrades | Pass `--rule-set 2026.12` (or set `"ruleSet"` in `dsaf.config.json`) so newly added rules never block existing builds. |
| Fail only on findings a pull request introduces, with no baseline file | Pass `--changed-lines origin/<base-branch>` and check out enough history to reach the merge base ([recipe](#pull-request-gating-on-changed-lines)). |
| Fail only on newly introduced findings | Generate a baseline with `dsaf baseline write . --out .dsaf/baseline.json`, then pass `--finding-baseline .dsaf/baseline.json --scope-new --fail-on-new`. |
| Write a baseline under a non-default gate | Pass `--profile strict` or `--rule-set 2026.12` to `dsaf baseline write`; prune resolved entries with `dsaf baseline prune . --finding-baseline .dsaf/baseline.json`. |
| Update one package of a shared baseline | Run `dsaf baseline write . --scope packages/<name> --out .dsaf/baseline.json`: entries outside the scope stay, and new findings inside it still need `--allow-increase`. When a new finding can come from what is missing outside the scope, such as a use of a token, it scans the whole project too. |
| Gate one package against a shared baseline | Pass `--scope packages/<name>` with the baseline of the whole project; an audit of `packages/<name>` alone stops with exit code `2`. A baseline of the whole project does not have what only a scan of the scope finds, such as `dsaf/adoption-low` of that package, the checks of a design-system package, or a token whose name another package uses too ([the full list](concepts.md#_7-churn-proof-baselines-and-cryptographic-receipts)). The result then has a `notice`. Accept that for each scope once; later runs of `baseline write` and `prune` for the whole project keep it: `dsaf baseline write . --scope packages/<name> --allow-increase`. |
| Fail on stale `dsaf-ignore` comments | Add `--fail-on-unused-ignores`. |
| Keep upstream copies and generated files from failing the gate | List them in `"vendored"` in `dsaf.config.json`: their findings are reported at Finish and listed in `files.vendored`. A file with a `DO NOT EDIT`, `@generated` or `auto-generated` comment at the top is recognised by itself, but the comment moves its `Reflex` findings only; set `"trustVendoredMarkers": true` to let markers move `Floor` findings too. Pass `--gate-vendored` (Action input `gate-vendored: "true"`) to gate them like authored code ([details](configuration.md#vendored-and-generated-files)). |
| Audit expiring or expired waivers | Run `dsaf waivers list --expiring --days 30` (or add `--json`). |
| Speed up large monorepos | Pass `--jobs auto` (one worker per 200 files, at most 4 and at most cores minus one; each worker adds about 80 to 100 MB of memory) or `--jobs <n>`. |
| Cache per-file scan results between runs | Pass `--cache`, persist `.dsaf/cache` in your CI cache step (never commit it), and set a secret `DSAF_CACHE_KEY` across runners. |
| Scope fast hooks to changed files | Run `dsaf hook check . --changed origin/main` (requires sufficient Git fetch depth). On `check`/`audit`, `--changed <baseRef>` scans all files and reports visual-impact diff classification. |
| Fail on any skipped file or zero analyzed files | Add `--fail-on-unanalysed`. Without it, only supported files skipped for size or binary content fail the gate. |
| Gate on warnings as well as blockers | Add `--fail-on reflex`. |
| Reproducible timestamps | Set `SOURCE_DATE_EPOCH=<unix-seconds>`. Waiver expiry still uses the real date. |
| Enable browser verification | Install `playwright` (and `axe-core`), run `npx playwright install chromium`, and pass `--url <dir-or-url>` (add `--allow-soft-skip` if Playwright is optional). |
| Audit interactive UI states | Run `dsaf runtime <target> --actions states.json` ([Action States](configuration.md#action-states-for-dsaf-runtime)); add `--fail-on-unreachable-action` to fail unreachable steps. |
| Run browser checks inside root containers | Set `DSAF_NO_SANDBOX=1` or pass `--no-sandbox` to `dsaf runtime`. |
| Shard Storybook across parallel jobs | Pass `dsaf runtime --storybook <url-or-index> --max-stories 500 --shard 1/4`, `--shard 2/4`, etc. across runners. |
