# Exit codes

The exit codes of each `dsaf` command and what a CI job should do with them. This page describes DSAF `2026.12.3` and was checked against `computeCiVerdict` in `skill/scripts/ci-report.mjs`, the `hook check` entry in `skill/scripts/dsaf-hook.mjs` and `bin/dsaf.mjs`, and by running the cases in the table under "Cases that were run" below.

## `dsaf check`, `dsaf audit`, `dsaf hook check`

| Code | Meaning | What to do in CI |
|---|---|---|
| `0` | Pass. No finding at the gated level. | Continue. |
| `1` | The gate failed: findings at the gated level, or one of the opt-in conditions below. | Fail the job. The report says what to fix. |
| `2` | Usage, configuration or input error: unknown flag, invalid flag value, missing target, invalid `dsaf.config.json` or `.dsaf/waivers.json`, a locked setting overridden, `--fail-on-new` without `--finding-baseline`. Nothing was analysed. | Fail the job. Fix the command or the config. |
| `3` | The tool could not finish: a file in scope could not be read, crashed the analyser or is nested deeper than 256 levels, a token JSON file could not be parsed, or the worker process died. The files that were analysed are still reported, but the result is not a pass. | Fail the job. The cause is the tool or a file it could not process, and the audited code may be fine. The file and the reason are in `files.failed`. |
| `130`, `143` | Interrupted by SIGINT or SIGTERM (forwarded to the worker). | The job was cancelled. |

A gate failure wins over an incomplete run: findings at the gated level plus an unreadable file exits `1`.

With `--json`, a run that ends with `2` or `3` before it has a result prints `{ "schema": "dsaf-error/1", "error": { "code", "message", "exitCode" } }` on stdout (`code` is `usage_or_input_error` or `internal_error`). A run that ends with `3` because of a failed file prints its normal document, with the file under `files.failed`.

### What the gate is

`--fail-on floor|reflex|finish|none` sets the lowest tier that fails the build. The default is `floor`.

| `--fail-on` | Exits `1` when there are |
|---|---|
| `floor` | Floor findings |
| `reflex` | Floor or Reflex findings |
| `finish` | Floor, Reflex or Finish findings |
| `none` | never, because of findings |

Which findings are Floor depends on the gate profile (`--profile`, default `wcag22-aa`) and on `rules` in [`dsaf.config.json`](configuration.md). On `dsaf hook check` without `--fail-on`, the gate is the `--tier` selection (default `floor`).

### Opt-in conditions that also exit `1`

| Flag | Condition |
|---|---|
| `--fail-on-unused-ignores` (`check`, `audit`, `hook check`) | A `dsaf-ignore` comment suppresses nothing (stale waiver). Implies `--report-unused-ignores`. |
| `--fail-on-unanalysed` (`check`, `audit`, `hook check`; or `failOnUnanalysed` in the config) | No file was analysed, or at least one file was skipped (too large, binary, unsupported type). |
| `--fail-on-new` with `--finding-baseline <file>` (`check`, `audit`) | A finding that is not in the baseline. Without `--finding-baseline` the flag is a usage error (exit `2`). |
| `--fail-on-soft-skip` (`check`, `audit`) | A check was skipped (verdict `soft_skip`). The only check that can be skipped: browser checks were asked for (`--url`, `--storybook`, `--cdp`) with `--allow-soft-skip`, and Playwright or its browser is missing. |

These conditions are independent of `--fail-on`: `--fail-on none` turns off the finding gate only.

A baseline by itself does not change the gate: with `--finding-baseline` and the default `--fail-on floor`, baselined Floor findings still exit `1`. To fail only on new findings, add `--scope-new --fail-on-new` (see [CI recipes](ci-recipes.md)).

A soft skip also exits `1` without the flag when the run is on a protected branch: `GITHUB_REF_PROTECTED=true`, or `GITHUB_REF_NAME` is `main`, `master` or `release/...`.

### When Playwright is missing

A missing browser stops the run unless you allow the skip.

| Command | Result |
|---|---|
| `dsaf runtime`, `dsaf inspect` | Exit `2`, message `Playwright not found`. |
| `dsaf check` / `dsaf audit` with `--url`, `--storybook` or `--cdp` | Exit `2`, message `runtime audit failed: … Playwright not found`. With `--allow-soft-skip`: the static checks run, the verdict is `soft_skip`, exit `0` (exit `1` on a protected branch, see above). |

### Coverage status

JSON output carries a `files` object with the discovered and analysed counts and the excluded, skipped and failed files (each with a `reason`), and a `coverageStatus`: at the top level in `dsaf hook check --json`, under `ciVerdict` in `dsaf check --json` and `dsaf audit --json`.

| `coverageStatus` | Meaning | Exit code by itself |
|---|---|---|
| `complete` | Every file in scope was analysed. | `0` |
| `partial` | Some files were skipped (for example larger than the size limit, 1000000 bytes by default). | `0`, or `1` with `--fail-on-unanalysed` |
| `no_files` | Nothing was analysed. | `0`, or `1` with `--fail-on-unanalysed` |
| `incomplete` | A file could not be read, crashed the analyser, or is nested deeper than 256 levels (`too-deeply-nested (> 256 levels)`). The other files are analysed and reported. | `3` |

### Values that only exist at runtime (`unknownValues`)

The static scanner reads nine attributes beyond the literal in the tag: `alt`, `aria-label`, `aria-labelledby`, `role`, `href`, `type`, `autocomplete`, `lang`, `title`. When the value is a name or a dotted member read (`alt={altText}`, `aria-label={labels.close}`, `:title="frameTitle"`) it is resolved if that is certain:

- one `const` in the same file whose initializer is a string, a template without `${}`, a number, a boolean or an object literal of those (at the top level of a `.jsx`/`.tsx`/`.js`/`.ts` file; anywhere in the script of a `.vue`/`.svelte`/`.astro` file), or
- a named import of such an `export const` from a relative module in the same repository, with at most one `export { x } from "./y"` in between (never `node_modules`, default or namespace imports, `export *`, dynamic imports),

and only when the name has no other binding in the file: every other occurrence must be an attribute name or the start of an attribute value. A name that is also a parameter, a destructured prop, a call argument or plain text is not resolved.

Everything else (props, state, call results, conditional expressions, `{alt}` shorthand, and `{...spread}` on an element a naming rule reads) is unknown. The rule that would have read the value does not report it and does not treat it as a pass; an `<input>` whose `type` is unknown is not checked for a label, and an `<img>` whose `role` is unknown is not checked for `alt`. The count is in the JSON of `dsaf hook check` and `dsaf check` / `dsaf audit`:

```json
"unknownValues": { "count": 3, "byRule": { "dsaf/a11y-button-name": 2, "dsaf/a11y-label": 1 } }
```

`dsaf hook check` also prints one `DSAF_HOOK_UNKNOWN:` line on stderr when the count is above zero, and the check summary and `audit-summary.md` carry one "Unknown values" line. The count never changes the exit code. A file whose result depended on another module is not stored by `--cache`.

### Verdict

`ciVerdict` in `check` and `audit` JSON (`dsaf-ci-verdict/1`) carries `status` and `exitCode`. The first row that applies wins.

| `status` | When | `exitCode` |
|---|---|---|
| `dry_run` | The run was a dry run. | `0` |
| `hard_fail` | Findings at the gated level, or an opt-in condition above (`gateFailures` names it). | `1` |
| `incomplete` | A file in scope failed. | `3` |
| `soft_skip` | A check was skipped. | `0`; `1` (reported as `hard_fail`, `softSkipOnProtected: true`) with `--fail-on-soft-skip` or on a protected branch |
| `no_files`, `partial` | Nothing was analysed, or some files were skipped. | `0`, or `1` with `--fail-on-unanalysed` |
| `success` | None of the above. | `0` |

`dsaf hook check --json` has no `ciVerdict`; read `passed`, `coverageStatus` and the process exit code.

When the worker process is killed and `--json` was passed, the wrapper prints `{ "schema": "dsaf-error/1", "error": { "code": "internal_error", "exitCode": 3, ... } }` so a parser never sees empty output.

## `dsaf runtime` and `dsaf tokens`

Both use the same four codes and accept `--fail-on floor|reflex|finish|none`.

| Command | `0` | `1` | `2` | `3` |
|---|---|---|---|---|
| `dsaf runtime <page>` | Every page passed | A page failed (default `--fail-on floor`) | Usage or input error; Playwright not found | The tool could not finish |
| `dsaf tokens <dir>` | Default: always, when the token files could be read (`--fail-on none`) | Only with `--fail-on floor\|reflex\|finish`, when a finding at that level is active | Usage or input error | A token file is unreadable or not valid JSON (`invalidTokenFiles`, `coverageStatus: "incomplete"`) |

## Other commands

| Command | `0` | `1` | `2` |
|---|---|---|---|
| `dsaf waivers list [dir]` | Waivers listed (or none found); expired entries do not change the code | not used | Malformed `.dsaf/waivers.json`, usage error |
| `dsaf config [dir]` | Config printed (or `null`) | not used | Invalid config |
| `dsaf doctor` | Every check passed | A check failed | Usage or input error |
| `dsaf update --check` | Checked | Only with `--fail-if-outdated`, when something is outdated | Usage or input error |
| `dsaf baseline write` | Baseline written | not used | Would add entries without `--allow-increase`, or usage error |
| `dsaf setup`, `dsaf mcp install`, `dsaf hook install` | Files written (or listed with `--dry-run`) | not used | Usage or input error |
| Unknown command | | | `2` |

## Cases that were run

Each line was run with this version in an empty temporary directory.

| Case | `hook check` | `check` / `audit` |
|---|---|---|
| Empty directory | `0`, `coverageStatus: "no_files"` | `0`, `status: "no_files"` |
| Empty directory, `--fail-on-unanalysed` | `1` | `1` |
| One HTML file with an `<img>` without `alt` (Floor) | `1` | `1`, `status: "hard_fail"` |
| The same, `--fail-on none` | `0` | `0` |
| Unknown flag | `2` | `2` (`dsaf-error/1` with `--json`) |
| Invalid `--fail-on` or `--profile` value, missing target, unknown key in `dsaf.config.json`, malformed `.dsaf/waivers.json` | `2` | `2` |
| One CSS file of 1.68 MB next to a clean page | `0`, `partial`, file under `files.skipped` with `too-large (1680000 bytes > 1000000)` | `0`, `status: "partial"` |
| The same, `--fail-on-unanalysed` | `1` | `1` |
| One file without read permission | `3`, `incomplete`, file under `files.failed` with `unreadable (EACCES)` | `3`, `status: "incomplete"` |
| A Floor finding and an unreadable file | `1` | `1` |
| One `.jsx` file with JSX nested 300 levels deep | `3`, one entry in `files.failed`: `too-deeply-nested (> 256 levels)`; the other file is analysed | `3`, `status: "incomplete"` |
| A `dsaf-ignore` comment that suppresses nothing | `0` | `0` |
| The same, `--fail-on-unused-ignores` (also with `--fail-on none`) | `1` | `1`, `gateFailures: ["unused-ignores"]` |
| `--fail-on-new` without `--finding-baseline` | `2` (flag not accepted) | `2` |
| `--finding-baseline` + `--fail-on none --fail-on-new`, nothing new | not applicable | `0` |
| The same after adding a file with a new finding | not applicable | `1` |
| Expired entry in `.dsaf/waivers.json` | | `0` (one Reflex finding `dsaf/waiver-expired`); `1` with `--fail-on reflex` |
| Token JSON that does not parse | | `3` (`dsaf tokens`: `3`) |
| `--changed HEAD` with a logic-only diff | | `0`: the diff class is reported, nothing is skipped |
| `--url index.html` without Playwright installed | | `2`; `0` with `--allow-soft-skip` (`status: "soft_skip"`) (`dsaf runtime`: `2`) |

## Reading the code in a shell

```bash
set +e
npx -y @cyberskill/dsaf@2026.12.3 check . --sarif dsaf.sarif
code=$?
set -e
case "$code" in
  0) echo "DSAF: pass" ;;
  1) echo "DSAF: gate failed, see the findings"; exit 1 ;;
  2) echo "DSAF: usage or configuration error"; exit 2 ;;
  3) echo "DSAF: analysis did not finish, the result is not a pass"; exit 3 ;;
  *) echo "DSAF: stopped with code $code"; exit "$code" ;;
esac
```

Platform snippets are in [CI recipes](ci-recipes.md).
