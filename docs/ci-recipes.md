# CI recipes

DSAF `2026.12.3`. Each recipe pins the version, uploads the reports the platform can show, and fails the job on the [exit codes](exit-codes.md) `1`, `2` and `3`.

Flags used below (all on `dsaf check` and `dsaf audit`):

| Flag | Output |
|---|---|
| `--sarif <file>` | SARIF 2.1.0 with `partialFingerprints`, rule `helpUri` and tags |
| `--junit <file>` | JUnit XML, one test case per finding |
| `--gitlab-codequality <file>` | GitLab Code Quality JSON |
| `--metrics <file>` | `dsaf-metrics/1` JSON: verdict, file coverage, finding counts |
| `--wcag-summary <file.json\|file.md>` | Findings per WCAG success criterion, with the criteria DSAF does not test |
| `--fail-on floor\|reflex\|finish\|none` | The lowest tier that fails the job (default `floor`) |

The static check needs Node 20 or later and nothing else. The update lookup is off when `CI=true`; the recipes for platforms that do not set it use `DSAF_OFFLINE=1` (see [network and privacy](network-and-privacy.md)). To install from an internal registry instead of `npx`, add `@cyberskill/dsaf` as a dev dependency and replace `npx -y @cyberskill/dsaf@2026.12.3` with `npx dsaf`.

## GitHub Actions

With the action (`action.yml`). It writes the job summary, uploads SARIF to code scanning and comments on the pull request.

```yaml
name: DSAF Gate
on:
  pull_request:
  push:
    branches: [main]
permissions:
  contents: read
  security-events: write   # SARIF upload
  pull-requests: write     # PR comment
jobs:
  dsaf:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: cyberskill-official/dsaf@v2026.12.3
        with:
          target: .
          profile: wcag22-aa
          fail-on-floor: "true"
          upload-sarif: "true"
          comment-pr: "true"
```

`dsaf setup --with-ci` writes this workflow with the installed version, without the `profile` and `comment-pr` lines (both are the defaults); `--track-latest` writes `cyberskill-official/dsaf@v2026` instead of the exact version. The action writes `audit-summary.json` and `audit-summary.md` into `out-dir` (default `dsaf-audit-output`) and the SARIF file to `sarif-file` (default `dsaf.sarif`).

Other inputs: `scope`, `out-dir`, `sarif-file`, `rule-set`, `extra-reports` (`"true"` also writes `junit.xml`, `gl-code-quality-report.json`, `metrics.json` and `wcag-summary.md` into `out-dir`), `run-doctor`, `node-version` (default `22`), `dsaf-version` (default `bundled`: the CLI of the action's own tag). Outputs: `summary-json`, `summary-md`, `sarif-path`, `floor-count`, `reflex-count`. With `fail-on-floor: "true"` the action exits `1` when the audit (or `doctor`, with `run-doctor`) exited non-zero or reported a Floor finding; the audit's own exit code is in the error message.

With the CLI, when you want JUnit or your own upload step:

```yaml
jobs:
  dsaf:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      security-events: write
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 22
      - name: DSAF check
        run: npx -y @cyberskill/dsaf@2026.12.3 check . --sarif dsaf.sarif --junit dsaf-junit.xml --metrics dsaf-metrics.json
      - name: Upload SARIF
        if: always()
        uses: github/codeql-action/upload-sarif@v4
        with:
          sarif_file: dsaf.sarif
      - name: Keep reports
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: dsaf-reports
          path: |
            dsaf-junit.xml
            dsaf-metrics.json
```

The `run` step fails on any non-zero exit code; `if: always()` keeps the uploads.

## GitLab CI

```yaml
dsaf:
  image: node:22
  script:
    - npx -y @cyberskill/dsaf@2026.12.3 check . --junit dsaf-junit.xml --gitlab-codequality gl-code-quality-report.json --sarif dsaf.sarif --metrics dsaf-metrics.json
  artifacts:
    when: always
    reports:
      junit: dsaf-junit.xml
      codequality: gl-code-quality-report.json
    paths:
      - dsaf.sarif
      - dsaf-metrics.json
```

- The job fails on exit `1`, `2` and `3`. `artifacts: when: always` keeps the reports.
- GitLab shows the JUnit report on the pipeline and merge request, and the Code Quality report in the merge request widget. GitLab does not ingest SARIF, so the SARIF file is kept as a plain artifact.
- To report findings without failing the pipeline, add `--fail-on none`. Exit `2` and `3` still fail the job, which is what you want.
- To let only tool problems pass as warnings, use `allow_failure: { exit_codes: [3] }`.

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
  - script: npx -y @cyberskill/dsaf@2026.12.3 check . --junit $(Build.ArtifactStagingDirectory)/dsaf-junit.xml --sarif $(Build.ArtifactStagingDirectory)/dsaf.sarif --metrics $(Build.ArtifactStagingDirectory)/dsaf-metrics.json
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

- The `script` step fails on any non-zero exit code. `succeededOrFailed()` publishes the reports after a failed check.
- Findings appear on the Tests tab. The artifact name `CodeAnalysisLogs` is the one the "SARIF SAST Scans Tab" extension reads, if you have it installed.
- Azure DevOps does not set `CI=true`, hence `DSAF_OFFLINE: "1"`.

## Jenkins

Declarative pipeline. It needs Node 20 or later on the agent and the JUnit plugin.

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
            script: 'npx -y @cyberskill/dsaf@2026.12.3 check . --junit dsaf-junit.xml --sarif dsaf.sarif --metrics dsaf-metrics.json'
          )
          if (code == 1) {
            error('DSAF: gate failed, see the test report')
          } else if (code == 2) {
            error('DSAF: usage or configuration error')
          } else if (code != 0) {
            error("DSAF: analysis did not finish (exit ${code}); the result is not a pass")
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

- `returnStatus: true` gives the pipeline the exit code, so each code gets its own message.
- With the Warnings Next Generation plugin, add `recordIssues tool: sarif(pattern: 'dsaf.sarif')` to the `post` block to show the SARIF findings.
- Jenkins does not set `CI=true`, hence `DSAF_OFFLINE = '1'`.

## Common additions

| Goal | Add |
|---|---|
| Keep today's rules as the gate after upgrading | `--rule-set 2026.12` keeps rules added later from blocking |
| Fail only on findings that are new | `--finding-baseline .dsaf/baseline.json --scope-new --fail-on-new` (create the file with `dsaf baseline write . --out .dsaf/baseline.json`). Without `--scope-new`, baselined Floor findings still fail the gate. |
| Write the baseline under a non-default gate | `dsaf baseline write . --out .dsaf/baseline.json --profile strict` (or `--rule-set 2026.12`). The file records both, and a check under another gate prints a warning. `dsaf baseline prune . --finding-baseline .dsaf/baseline.json` drops resolved entries. |
| Fail on stale `dsaf-ignore` comments | `--fail-on-unused-ignores` |
| See waivers that have expired or expire soon | `dsaf waivers list --expiring --days 30` (add `--json` for `dsaf-waivers-list/1`). It always exits `0` on a readable file: it reports, it does not gate. |
| Use more cores on a large repository | `--jobs auto` (cores minus one) or `--jobs <n>`. The findings are the same as without it. |
| Reuse results of unchanged files between runs | `--cache`, and keep `.dsaf/cache` between jobs with your CI's cache step (`--cache-dir <dir>` puts it elsewhere). Set `DSAF_CACHE_KEY` from a CI secret so jobs on fresh runners can read each other's entries; without it each runner starts cold. Do not commit the directory. |
| Check only the files a pull request changed | `dsaf hook check . --changed origin/main` (static rules only; needs the base ref in the clone, so fetch with enough depth). On `dsaf check` / `dsaf audit`, `--changed <baseRef>` still analyses every file; it only classifies the diff (`logic-only`, `appearance-only`, `interaction-affecting`) in the result. |
| Fail when files were skipped or nothing was analysed | `--fail-on-unanalysed` |
| Fail on warnings too | `--fail-on reflex` |
| Reproducible `generated` timestamp | `SOURCE_DATE_EPOCH=<seconds>` |
| Browser checks | Install `playwright` (and optionally `axe-core`) in the project, run `npx playwright install chromium`, pass `--url <dir or URL>`. A missing browser stops the job (exit 2) unless you pass `--allow-soft-skip` |
| Audit dialogs, menus and other states behind an interaction | `dsaf runtime <page or URL> --actions states.json` ([format](configuration.md#action-states-for-dsaf-runtime)). Add `--fail-on-unreachable-action` so a state whose steps cannot be done fails the page instead of being reported as advice. |
| Audit several pages at once | `dsaf runtime ... --concurrency 4` |
| Run browser checks in a container that runs as root | Set `DSAF_NO_SANDBOX=1` (or pass `--no-sandbox` to `dsaf runtime`). Chromium cannot start in its sandbox as root; the launch error names both. |
| Split a Storybook over parallel jobs | `dsaf runtime --storybook <url or index.json> --max-stories 500 --shard 1/4` in job 1, `--shard 2/4` in job 2, and so on. The shards are disjoint and together cover the first `--max-stories` stories (default 8). |
