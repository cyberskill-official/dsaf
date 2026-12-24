# Exit Codes & Coverage

Every DSAF command distinguishes cleanly between a passing check, a policy gate failure, a configuration or usage error, and an incomplete analysis so Continuous Integration pipelines never misinterpret a broken run as green.

## 1. Exit codes for `dsaf check`, `dsaf audit`, and `dsaf hook check`

| Code | Meaning | Recommended pipeline action |
|---|---|---|
| `0` | **No gate failure.** Zero findings active at or above the gated tier, and no supported file was left out for its size or content. The text heading says `PASS` only when every file in scope was judged; otherwise it says `PARTIAL` or `NO FILES` ([section 3](#_3-coverage-reporting-files-and-coveragestatus)). | Continue pipeline. Inspect `coverageStatus` if strict coverage is required. |
| `1` | **Gate failed.** Active findings at or above the gated tier, a supported file skipped for its size or binary content, or an opt-in failure condition triggered. | Fail the job and inspect the findings report. |
| `2` | **Usage, configuration, or input error.** Unknown flag, invalid flag value, missing target, malformed `dsaf.config.json` or `.dsaf/waivers.json`, overridden lock, or `--fail-on-new` without `--finding-baseline`. Zero files analyzed. | Fail the job and fix the invocation or policy file. |
| `3` | **Incomplete execution.** An in-scope file was unreadable, crashed the parser, ran past the per-file time limit, nested attribute expressions deeper than 256 levels, contained invalid token JSON, or terminated a worker process, or a runtime target of `--url`, `--routes` or `--storybook` could not be loaded. `dsaf fix --apply` could not write a file (it lists the file and applies the other fixes). Analyzed files are still reported, but the run is not a pass. | Fail the job. Inspect `files.failed` or run with `DSAF_DEBUG=1` for stack traces. |
| `129`, `130`, `143` | **Interrupted** by `SIGHUP`, `SIGINT`, or `SIGTERM` (forwarded to worker processes). | Treat as canceled run. |

A gate failure takes precedence over an incomplete static run: active gated findings alongside an unreadable file exit with `1`. A runtime target that could not be loaded is the exception: it exits `3` even when findings fail the gate (see [section 6](#_6-exit-codes-for-dsaf-runtime-dsaf-tokens-and-utility-commands)).

With `--json`, runs exiting `2` or `3` prior to producing results print `{ "schema": "dsaf-error/1", "error": { "code", "message", "exitCode" } }` (`code` is `usage_or_input_error` or `internal_error`). Runs exiting `3` because individual files failed emit their normal result document with failing entries listed under `files.failed`.

### Gate tier threshold (`--fail-on`)

`--fail-on floor|reflex|finish|none` configures the lowest finding tier that triggers exit code `1` (default `floor`).

| `--fail-on` value | Fails with exit code `1` when active |
|---|---|
| `floor` | `Floor` findings |
| `reflex` | `Floor` or `Reflex` findings |
| `finish` | `Floor`, `Reflex`, or `Finish` findings |
| `none` | Never fails on findings (opt-in conditions below still apply) |

Which rules count as `Floor` depends on `--profile` (default `wcag22-aa`) and `rules` in [`dsaf.config.json`](configuration.md). On `dsaf hook check` without `--fail-on`, the `--tier` flag determines the gate (`floor` by default).

### Files that were not analysed

A file DSAF supports but did not read is not a pass on that file. By default the gate fails (exit `1`) when a file with a supported extension is skipped because it is over the size limit (`too-large`) or holds binary content (`binary-content`); the message names the ways out.

| Setting | Effect |
|---|---|
| Default (no flag, `failOnUnanalysed` unset) | Exit `1` when a supported file is skipped as `too-large` or `binary-content`. Other skipped files (`unsupported-extension`, `unsupported-template-language`, `dsaf-output`, `symlink-outside-target`, `symlink-to-excluded`) and a run that analysed zero files exit `0`, under a `PARTIAL` or `NO FILES` heading. |
| `--fail-on-unanalysed` or `"failOnUnanalysed": true` | Stricter: exit `1` when zero files were analysed or any file was skipped, whatever the reason. |
| `--no-fail-on-unanalysed` or `"failOnUnanalysed": false` | No skipped file fails the gate. The heading still says `PARTIAL` or `NO FILES`, and `files.skipped` still lists them. |

A flag overrides the config value unless the config locks `failOnUnanalysed`; passing both flags is a usage error (exit `2`). Ways out for a file that should not be analysed: raise the limit (`--max-file-size`, `maxFileSize`), list the file in `ignores`, or accept unanalysed files as above. A file that ran past the per-file time limit (`DSAF_FILE_TIMEOUT_MS`, default 10 seconds) is a failed file, not a skipped one: the run is incomplete and exits `3` under every setting.

### Opt-in failure conditions (also exit `1`)

| Flag / configuration | Trigger condition |
|---|---|
| `--fail-on-unused-ignores` (`check`, `audit`, `hook check`) | An inline `dsaf-ignore` comment suppresses zero findings (implies `--report-unused-ignores`). |
| `--fail-on-unanalysed` (`check`, `audit`, `hook check`; or `failOnUnanalysed: true`) | Zero files were analyzed, or at least one file was skipped for any reason (see [Files that were not analysed](#files-that-were-not-analysed)). |
| `--fail-on-new` with `--finding-baseline <file>` (`check`, `audit`) | One or more active findings are absent from the baseline (`--fail-on-new` alone exits `2`). |
| `--fail-on-soft-skip` (`check`, `audit`) | Browser checks were requested with `--allow-soft-skip` while Playwright was missing (`soft_skip`). |

Opt-in conditions operate independently of `--fail-on`: passing `--fail-on none` suppresses only finding-tier failures.

Passing `--finding-baseline` without `--scope-new` still fails on baselined `Floor` findings under `--fail-on floor`. To gate strictly on newly introduced findings, pass `--finding-baseline <file> --scope-new --fail-on-new` ([Continuous Integration Recipes](ci-recipes.md)).

With `--changed-lines <git-ref>` (`check`, `audit`, `hook check`), findings on lines the change did not touch, and that the merge base had too, are marked `pre-existing` and do not count toward `--fail-on`, `--fail-on-unused-ignores` or `--fail-on-new`; project-level findings still count. The mode exits `2` before scanning when the target is not in a Git work tree, the reference is unknown or names two different commits (a tag and a branch of one name), the clone is too shallow to reach the merge base, or a partial clone cannot fetch the old contents of the changed files ([Changed-lines gating](cli-reference.md#changed-lines-gating)).

A soft skip also exits `1` automatically on protected branches (`GITHUB_REF_PROTECTED=true`, or `GITHUB_REF_NAME` matching `main`, `master`, or `release/...`), and on pull requests into such a branch (`GITHUB_BASE_REF`).

Only a missing browser is a soft skip: Playwright or the browser is not installed, or the system libraries it needs are missing. A browser that is installed and crashes, or a browser audit that fails or runs past its time limit, stops the run with exit `2` or `3` even with `--allow-soft-skip`.

## 2. Behavior when Playwright is absent

| Command | Result without Playwright |
|---|---|
| `dsaf runtime`, `dsaf inspect` | Exits `2` with `Playwright not found`, or when the browser is not installed. A browser that is installed but fails to start (for example a sandbox or profile error) exits `3`: nothing was audited, and the invocation is not at fault. |
| `dsaf runtime` without `axe-core` | Runs the other probes and prints a warning on stderr. The axe-core WCAG checks do not run, so the report is `coverageStatus: "partial"`, each page lists the `axe` probe under `needsReview`, and a passing page reads `PASS (incomplete: axe-core not installed)`. The exit code does not change. The same holds, per page, when axe-core is installed but cannot run on a page, or when a probe needs a browser engine other than the one in use. |
| `dsaf check` / `dsaf audit` with `--url`, `--storybook`, or `--cdp` | Exits `2` (`3` when the browser is installed but fails to start) unless `--allow-soft-skip` is set, in which case static checks run and the verdict becomes `soft_skip` (exits `0`, or `1` with `--fail-on-soft-skip` or on protected branches). |

## 3. Coverage reporting (`files` and `coverageStatus`)

JSON outputs include a `files` object with exact counts and lists (`discovered`, `analysed`, `excluded`, `skipped`, `failed`, each skipped/failed entry carrying `reason`), paired with `coverageStatus` (top-level in `dsaf hook check --json`, under `ciVerdict` in `check --json` and `audit --json`).

| `coverageStatus` | Meaning | Default exit code |
|---|---|---|
| `complete` | Every in-scope file was analyzed. | `0` |
| `partial` | One or more files were skipped. `files.unjudgedCount` (present when above zero) counts the supported files skipped as `too-large` or `binary-content`. | `1` when `files.unjudgedCount` is above zero, unless `--no-fail-on-unanalysed`; otherwise `0` (`1` with `--fail-on-unanalysed`) |
| `no_files` | Zero files in scope were analyzed. | `0` (`1` with `--fail-on-unanalysed`, or when a supported file was skipped as above) |
| `incomplete` | A file was unreadable, crashed analysis, ran past the per-file time limit (`timeout (> 10000 ms)`), or nested attribute expressions or `${...}` ranges more than 256 levels deep (`too-deeply-nested (> 256 levels)`; the depth of elements is not limited). | `3` |

The text heading of `check` and the `Pipeline Status` of the Markdown report follow the same states: `PASS` (gate passed, coverage `complete`), `PARTIAL`, `NO FILES`, `FAIL` (exit `1`), `INCOMPLETE` (exit `3`). `dsaf hook check` ends its text output with `DSAF_HOOK_PASSED`, `DSAF_HOOK_PARTIAL`, `DSAF_HOOK_NO_FILES` or `DSAF_HOOK_FAILED`.

### Links

A symbolic link that stays inside the scanned directory is followed, and its target is analysed once. A link to a UI file or a directory outside the scanned directory is not followed: it is listed in `files.skipped` with `symlink-outside-target`, so coverage is `partial`. A link whose own path is in scope, but whose target a default exclusion or an `ignores` entry leaves out, is not analysed either and is listed with `symlink-to-excluded`. A broken link named like a UI file is listed in `files.failed` with `broken-symlink` (exit `3`); a broken link without a file extension may stand for a directory and is listed as skipped. Broken links with other names, and links to outside files DSAF does not read, are not reported. To accept a link, list it in `ignores`.

### Default exclusions

`check`, `audit`, `hook check`, `tokens` and `adoption` leave these paths out. They count as excluded, not as skipped, with one exception: `check` and `audit` list DSAF reports that an earlier run left in such a directory (for example `audit-output/`) as skipped (`dsaf-output`). The heading then reads `PARTIAL`, and `--fail-on-unanalysed` fails until the reports are removed. `doctor` (token files), `figma-diff` (`--tokens` directory), `recon` and `ds-manifest` use the same list, with the difference noted below.

The `check-design-discipline.mjs` checker that `dsaf guardrails` writes leaves the same paths out. It reads no `dsaf.config.json`, so `defaultIgnores` and `ignores` do not change what it reads. See [what else differs](cli-reference.md#the-generated-guardrail-checker).

| Where | Names |
|---|---|
| Anywhere | `node_modules/`; every directory whose name starts with a dot; `__tests__/`, `__fixtures__/`; `*.test.*`, `*.spec.*`; `*.min.css`, `*.min.js`, `*.bundle.css`, `*.bundle.js`, `*.bundle.mjs`; `storybook-static/`, `_audit/`, `_vendor/`, `_site/`, `src-tauri/`, `playwright-report/`, `test-results/`, `audit-output/`, `dsaf-audit-output/`, `__pycache__/`; `docs/status/`, `public/assets/`, `static/chunks/`, `ios/App/App/public/`, `android/app/src/main/assets/public/` |
| Directly in the scanned directory, directly in a directory that has a `package.json`, or ignored by Git and not tracked | `build/`, `dist/`, `coverage/`, `draft/`, `test/`, `tests/`, `fixtures/`, `vendor/`, `sample/`, `samples/`, `example/`, `examples/`, `demo/`, `demos/`, `demo1/` (any number) |

The second row holds ordinary words that also name product code, so `src/app/coverage/page.tsx` is analysed. `--include-demos` analyses the `demo`, `example` and `sample` directories. `dsaf adoption` counts usage in demos, and reports test and vendor files as skipped. `recon`, `ds-manifest`, the Mode S parity checks and the `--code-connect` scan keep test, story and demo files, because there they are part of the answer; they leave out only output, dependencies and `vendor/`. To analyse everything except `node_modules` and dot-directories, set [`"defaultIgnores": false`](configuration.md#configuration-keys).

## 4. Runtime-only attribute expressions (`unknownValues`)

The static scanner resolves nine markup attributes beyond raw string literals (`alt`, `aria-label`, `aria-labelledby`, `role`, `href`, `type`, `autocomplete`, `lang`, `title`) whenever a variable or dotted member expression (`alt={altText}`, `aria-label={labels.close}`, `:title="frameTitle"`) resolves unambiguously to:

- a single local `const` initializer holding a literal string, non-interpolated template, number, boolean, or nested object literal of those types, or
- a named import of such an `export const` from a relative module in the same repository (allowing at most one intermediate `export { x } from "./y"` re-export; never `node_modules`, default/namespace imports, `export *`, or dynamic imports),

provided the identifier has no conflicting local bindings (parameters, destructured properties, call arguments).

Expressions resolved only at runtime (props, component state, function calls, conditionals, JSX `{...spread}`) are recorded in `unknownValues: { count, byRule }` rather than producing false positives or false passes. For example, an `<input>` with a dynamic `type` is not checked for a missing label statically, and `dsaf hook check` emits a `DSAF_HOOK_UNKNOWN:` notice on `stderr`. Files whose results depend on relative imports bypass `--cache`.

## 5. Verdict resolution (`ciVerdict`)

`ciVerdict` (`dsaf-ci-verdict/1`) in `dsaf check --json` and `dsaf audit --json` resolves `status` and `exitCode` in priority order (first match wins):

| `status` | Condition | `exitCode` |
|---|---|---|
| `dry_run` | Dry run requested. | `0` |
| `hard_fail` | Active findings at or above the gated tier, or an opt-in `gateFailures` trigger. | `1` |
| `incomplete` | One or more in-scope files failed analysis. A runtime target of `--url`, `--routes` or `--storybook` that could not be loaded also sets `incomplete`, ahead of `hard_fail`. | `3` |
| `soft_skip` | Browser verification skipped under `--allow-soft-skip`. | `0` (`1` as `hard_fail` with `--fail-on-soft-skip` or on protected branches) |
| `no_files`, `partial` | Zero files analyzed, or some files skipped. `ciVerdict.unanalysedPolicy` is `default`, `strict` (`--fail-on-unanalysed`) or `off` (`--no-fail-on-unanalysed`). | `default`: `1` when a supported file was skipped as `too-large` or `binary-content` (`ciVerdict.files.unjudged`), else `0`. `strict`: `1`. `off`: `0`. When these files fail the gate, `gateFailures` holds `unanalysed-files` and the row applies ahead of `soft_skip`. |
| `success` | Clean, complete pass. | `0` |

`dsaf hook check --json` reports top-level `passed`, `coverageStatus`, and the process exit code instead of `ciVerdict`; the priority order is the same. If a worker process terminates unexpectedly under `--json`, DSAF prints a valid `dsaf-error/1` JSON envelope (`exitCode: 3`).

## 6. Exit codes for `dsaf runtime`, `dsaf tokens`, and utility commands

| Command | Exit `0` | Exit `1` | Exit `2` | Exit `3` |
|---|---|---|---|---|
| `dsaf runtime <page>` | All pages passed | Active findings at `--fail-on` (default `floor`) | Usage/input error, Playwright or the browser not installed, or the `--cdp` endpoint not reachable | Incomplete execution: the browser failed to start, or a target could not be loaded or did not finish in time (see below) |
| `dsaf inspect <target>` | Element inspected cleanly | Target element not found | Usage/input error, or Playwright or the browser not installed | Incomplete execution: the browser failed to start, or the page did not finish within `--target-timeout` |
| `dsaf fix <target>` | Dry run, or fixes applied with zero remaining Floor findings (with `--rule`, zero remaining findings of the named rules) | Remaining Floor findings after `--apply`; with `--rule`, remaining findings of the named rules, whatever their tier | Usage/input or config policy error | A file could not be written, or internal runtime error |
| `dsaf tokens <dir>` | Token files valid (`--fail-on none` default) | Active findings when `--fail-on floor\|reflex\|finish` is passed, or an `--export` that left out a color | Usage/input or I/O error | Unreadable or invalid JSON token file (`coverageStatus: "incomplete"`) or internal runtime error |
| `dsaf design-md <target>` | Validated, exported, or diff passed | `DESIGN.md` validation failed, an export left out a value, or diff regressed with `--fail-on-regression` | Usage/input or I/O error | Internal runtime error |
| `dsaf adoption <dir>` | Report generated with zero Floor findings | One or more Floor findings detected | Usage/input, I/O, or config policy error | Internal runtime error |
| `dsaf craft-slop <snapshot.json>` | Passed (zero Floor findings) | One or more Floor findings detected | Usage/input or I/O error | Internal runtime error |
| `dsaf diff` | No blocking regressions or new findings | Regressions without `--allow-regressions`, or new findings with `--fail-on-new` | Usage/input or I/O error | Internal runtime error |
| `dsaf scorecard` | Computed cleanly | Unowned N/A criteria under `--strict-na` | Usage, JSON, I/O, or schema error | Internal runtime error |
| `dsaf waivers list [dir]` | Listed (expired entries do not fail) | — | Malformed `.dsaf/waivers.json`, I/O, or usage error | — |
| `dsaf config [dir]` | Resolved policy printed (or `null`) | — | Invalid `dsaf.config.json`, broken lock, or I/O error | — |
| `dsaf doctor` | All diagnostics `OK` or `WARN` | One or more checks returned `ACTION` | Usage/input or I/O error | Internal runtime error |
| `dsaf update --check` | Checked | Outdated with `--fail-if-outdated` | Usage/input or I/O error | Internal runtime error |
| `dsaf baseline write` / `baseline prune` | Baseline written or pruned | — | Usage/input or I/O error, or would increase entries without `--allow-increase` | Underlying pipeline incomplete (a file failed, or was skipped as `too-large` or `binary-content` without `"failOnUnanalysed": false`) or internal runtime error. `write` then changes nothing; `prune` still removes resolved entries and keeps those of the files that were not analysed |
| `dsaf baseline --finding-baseline <file> --findings <report>` (also `dsaf diff`) | Compared; with `--fail-on-new`, no new findings | New findings with `--fail-on-new` | Usage/input or I/O error, or a report that was cut (write it with `--max-findings-in-summary 0`), written with `--scope-new`, written with `--scope` when a file outside of it decides, such as for a new finding that depends on one, or for the entry of a file that is gone (write it without `--scope`), or of another directory than the baseline (write it with `dsaf audit . --scope <dir>`, or pass `--repo-root`); the same holds for `--findings` of `write` and `prune` | The report says that files or pages could not be analysed |
| `dsaf setup`, `mcp install`, `hook install` | Configuration written or previewed | — | Usage/input or I/O error | Internal runtime error |
| `dsaf integrity` | All integrity checks and self-tests passed | Integrity check or self-test failed | Usage error | — |
| `dsaf <command> --self-test` | Self-test passed | Self-test failed | Usage error, or the command's self-test suite is not installed: the suites are not part of the published package, so run them from a repository checkout | - |

A `dsaf runtime` target that cannot be loaded (connection refused, DNS failure, navigation timeout, page closed, page crashed) or that has not finished within `--target-timeout` (default 120 seconds; or `DSAF_TARGET_TIMEOUT`) does not stop the run: the other targets are still audited and the report is still written. The failed target is listed in `unanalysedTargets` with its `reason`, appears under `needsReview` as `dsaf/runtime-check-failed`, and the report has `coverageStatus: "incomplete"`. The run then exits `3`, even when the pages that were audited passed or failed the gate. With `--cdp` the single attached tab is the whole run, so its errors keep their usual exit code; only the `--target-timeout` limit is reported as an unanalysed target there too. A runtime run with an unanalysed target always has `allPassed: false`.

`dsaf check` and `dsaf audit` with `--url`, `--routes` or `--storybook` follow the same rule: when a runtime target cannot be loaded or does not finish within `--target-timeout`, the run exits `3` with `ciVerdict.status: "incomplete"`, ahead of a gate failure (`1`). Every report is still written, and `summary.runtime.unanalysedTargets`, `summary.runtime.coverageStatus` and `summary.runtime.needsReview` name what was not analysed. The text output reads `DSAF Check (INCOMPLETE)` and `audit-summary.md` reads `Pipeline Status: INCOMPLETE`. The browser audit as a whole, all pages together, has a second limit of 30 minutes ([`DSAF_RUNTIME_TIMEOUT_MS`](cli-reference.md#_7-environment-variables)). Past it the browser audit is stopped and the command exits `3` with an error message. `audit-summary.*`, `--sarif`, `--junit` and the other report files are then not written, because no page result was handed over.

## 7. Verified exit code behavior matrix

| Scenario | `hook check` | `check` / `audit` |
|---|---|---|
| Empty directory | `0`, `coverageStatus: "no_files"`, `DSAF_HOOK_NO_FILES` | `0`, `status: "no_files"`, heading `NO FILES` |
| Empty directory with `--fail-on-unanalysed` | `1` | `1` |
| HTML `<img>` missing `alt` (`Floor`) | `1` | `1`, `status: "hard_fail"` |
| Same input with `--fail-on none` | `0` | `0` |
| Unknown flag | `2` (`dsaf-error/1` under `--json`) | `2` (`dsaf-error/1` under `--json`) |
| Invalid `--fail-on` / `--profile`, missing target, unknown configuration key, malformed waiver | `2` | `2` |
| 1.68 MB stylesheet next to a clean page | `1`, `partial`, `too-large (1680000 bytes > 1000000)` | `1`, `status: "partial"` |
| Same input with `--no-fail-on-unanalysed` | `0`, `DSAF_HOOK_PARTIAL` | `0`, heading `PARTIAL` |
| Same input with `--fail-on-unanalysed` | `1` | `1` |
| A `.sass` file (unsupported type) next to a clean page | `0`, `partial` | `0`, heading `PARTIAL` (`1` with `--fail-on-unanalysed`) |
| A file that ran past the per-file time limit | `3`, `incomplete`, `timeout (> 10000 ms)` | `3`, `status: "incomplete"` |
| File lacking read permission | `3`, `incomplete`, `unreadable (EACCES)` | `3`, `status: "incomplete"` |
| The same, for a changed file with `--changed-lines` | `2` (Git cannot compare it; no report) | `2` |
| Floor finding alongside unreadable file | `1` | `1` |
| `.jsx` with attribute expressions nested > 256 levels (`<a b={<a b={...}/>}/>`) | `3`, `too-deeply-nested (> 256 levels)` (other files still analyzed) | `3`, `status: "incomplete"` |
| Unused `dsaf-ignore` comment | `0` | `0` |
| Same input with `--fail-on-unused-ignores` (even with `--fail-on none`) | `1` | `1`, `gateFailures: ["unused-ignores"]` |
| `--fail-on-new` without `--finding-baseline` | `2` (unsupported flag) | `2` |
| `--finding-baseline` + `--fail-on none --fail-on-new` (no new findings) | Not applicable | `0` |
| Same setup after introducing a new finding | Not applicable | `1` |
| Expired entry in `.dsaf/waivers.json` | — | `0` (`dsaf/waiver-expired` Reflex); `1` with `--fail-on reflex` |
| Unparseable token JSON | — | `3` (`dsaf tokens`: `3`) |
| `--changed HEAD` on a `logic-only` diff | — | `0` (classifies diff without skipping files) |
| `--changed-lines main` with Floor findings only on untouched lines | `0` (findings reported as `pre-existing`) | `0` (findings reported as `pre-existing`) |
| `--changed-lines main` with a Floor finding on an added line | `1` | `1` |
| `--changed-lines` outside a Git work tree, with an unknown or ambiguous reference, or without a reachable merge base | `2` | `2` |
| `--url index.html` without Playwright | — | `2`; `0` with `--allow-soft-skip` (`status: "soft_skip"`) (`dsaf runtime`: `2`) |

## 8. Handling exit codes in shell scripts

```bash
set +e
npx -y @cyberskill/dsaf@2026.12.15 check . --sarif dsaf.sarif
code=$?
set -e
case "$code" in
  0) echo "DSAF: gate passed" ;;
  1) echo "DSAF: gate failed — review findings"; exit 1 ;;
  2) echo "DSAF: usage or configuration error"; exit 2 ;;
  3) echo "DSAF: analysis incomplete — not a pass"; exit 3 ;;
  *) echo "DSAF: exited unexpectedly with code $code"; exit "$code" ;;
esac
```

Platform workflow snippets are in [Continuous Integration Recipes](ci-recipes.md).
