# Upgrading from 0.18 to 0.19

DSAF `2026.12.1`. Facts are from the `0.19.0-alpha.1` and `2026.12.1` sections of `RELEASE_NOTES.md`; the flags named here were run against this version.

## The short version

To upgrade without any change in what fails your build:

```bash
npx -y @cyberskill/dsaf@2026.12.1 check . --profile strict --rule-set 0.18
```

or commit the same thing as policy in `dsaf.config.json`:

```json
{ "profile": "strict", "ruleSet": "0.18" }
```

- `--profile strict` is the `0.18` gate: every Floor rule blocks.
- `--rule-set 0.18` reports rules that are new in `0.19` at Finish, so they never block.

This keeps the gate. It does not undo the changes marked "no switch" in the table below: rules that existed in `0.18` find some cases they missed before, and a few results are computed differently.

Then move to the new defaults when you are ready, one step at a time.

## What changes if you do nothing

| Area | 0.18 | 0.19 | Action |
|---|---|---|---|
| Default gate | Every Floor rule blocks. | Profile `wcag22-aa`: only WCAG 2.2 Level A/AA failures and tool-integrity rules block. Other Floor findings are reported at Reflex with `demotedBy`. | Builds can turn green that were red. If design-system rules must keep blocking, use `--profile design-system` or `strict`. |
| axe-core best-practice rules | Block. | Reported at Reflex as `axe/<id>`; do not block (except in `strict`). | None, unless you relied on them: use `strict`. |
| Exit codes | No separate code for a run that could not finish. | `0` pass, `1` gate failed, `2` usage, config or input error, `3` the tool could not finish. | Treat `3` as a failed job that is not about your code. See [exit codes](exit-codes.md). |
| Files that are not analysed | Not reported. | Every run reports files discovered, analysed, excluded, skipped and failed. Verdicts `no_files`, `partial`, `incomplete`. | Add `--fail-on-unanalysed` if a run that analysed nothing must fail. |
| Large or slow files | Could stall the run. | A file over 1000000 bytes or over 10 s is skipped with a reason. | Raise the limit if you have large generated files you want analysed: `maxFileSize` in `dsaf.config.json` or `DSAF_MAX_FILE_BYTES` for every command, `--max-file-size <bytes>` on `dsaf hook check` only. |
| Deeply nested source | Scanned up to a platform-dependent depth, then an internal error. | A file with template literals or JSX nested deeper than 256 levels is one failed file with the reason `too-deeply-nested (> 256 levels)`, and the run exits `3`. The other files are analysed. No switch. | Files nested 257 to about 1,600 levels were scanned before and fail now. Exclude such a file with `ignores` in `dsaf.config.json` if it is generated. |
| Runtime failures | Some failed without a rule id. | Every runtime failure is a finding with a rule id, a selector and the states it occurred in. | Baselines and waivers can now name them. |
| Faint control border | Floor. | Reflex when the control has a visible text label. | None. |
| `dsaf/a11y-landmark-unique` | Also reported a missing `main`. | Split: `dsaf/a11y-landmark-main` (Reflex) is its own rule. | Update waivers that named the old id for a missing `main`. |
| Generated checker `.dsaf-guardrails/check-design-discipline.mjs` | Honoured a `dsaf-ignore` whose reason was 12 or more characters of filler (`TODO fix later please`, `xxxxxxxxxxxxxxxx`). | Rejects the same weak reasons as `dsaf hook check`; the finding stays active and the output names the waiver. | After `dsaf update`, the checker can fail on waivers it accepted before. Write a concrete reason (at least 12 characters, not boilerplate) or fix the finding. |
| Contrast thresholds (tokens, `DESIGN.md`) | A ratio such as 4.4995:1 was rounded to 4.50 and passed 4.5:1. | Ratios are truncated to two decimals before the comparison. No switch. | A palette that sits just under a threshold fails now. Fix the colour. |
| Static scanner, rules that existed in `0.18` | | `no-transition-all` also reports a shorthand with no property (`transition: 200ms ease`); `a11y-no-autofocus` also reports `autofocus="false"`. Both are Floor. No switch. | Fix the findings, or baseline them. |
| Attribute values held in constants | `alt={NAME}`, `aria-label={NAME}` and seven more attributes were not read. | A `const` in the same file, or a named import of one from a relative module, is read as the literal. An empty or invalid constant is reported. Values that exist only at runtime are counted in `unknownValues`. No switch. | Expect a few new findings and a few fewer. See [exit codes](exit-codes.md#values-that-only-exist-at-runtime-unknownvalues). |
| JSON output | Absolute `target` path; every finding listed. | `target` is relative to the git root. Summaries list at most 1000 findings, with `truncated` beyond that. | Parsers that read all findings from the summary: use `--findings-ndjson <file>` or `--max-findings-in-summary 0`. |
| SARIF | | Artifact paths relative to the git root with `uriBaseId: "%SRCROOT%"`; at most 5000 results (`--sarif-max-results`). | Fingerprints change once for audits of a sub-directory; code-scanning alerts for those are re-created once. |
| Finding baseline written by `0.18` | | Still read. Every comparison prints one warning on stderr that the baseline was written by another version, and adds `baselineMismatch` to the diff JSON. Counts and exit code do not change. | Rewrite the baseline once (see "Baselines"). |
| `dsaf tokens --export tailwind-v4` | An untyped `dimension` token such as `gap` was written as `--gap`. | It is written as `--spacing-gap`, so Tailwind v4 builds utilities from it. Line widths, breakpoints, containers and sizes keep their name. | Regenerate the export and update references to the old variable names. |
| `dsaf runtime`: CSS transitions | A transition longer than the wait (150 ms after a theme switch, 1.2 s on hover) was measured part-way. | Running transitions are finished and the end state is measured. No switch. | A page whose hover or theme transition ends in a failing state can get a new finding. |
| Generated hook, MCP and CI configs | `npx -y @cyberskill/dsaf`, `@latest`, `@v2026`. | Pinned to the installed version. | Re-run `dsaf setup` to get pinned configs, or keep the old form with `--track-latest`. See [network and privacy](network-and-privacy.md). |

## Gate profiles

`--profile` on `check`, `audit` and `hook check`, `profile` in `dsaf.config.json`, or the `DSAF_PROFILE` environment variable.

| Profile | Blocks on |
|---|---|
| `wcag22-aa` (default) | WCAG 2.2 Level A/AA failures and tool-integrity rules |
| `wcag21-aa` | The same without the criteria that are new in WCAG 2.2 |
| `design-system` | `wcag22-aa` plus design-system and engineering rules |
| `strict` | Every Floor rule and axe best-practice rules: the `0.18` gate |

The [rule reference](rules-reference.md) lists, for each Floor rule, the profiles in which it blocks.

## `--rule-set`

`--rule-set 0.18` (or `"ruleSet": "0.18"`) pins the gate to the rules that existed in `0.18`. Findings of newer rules are still reported, at Finish, with `demotedBy: "rule-set:0.18"`. Remove the pin, or move it to `0.19`, to let the new rules gate.

## Rules

`0.18` had 124 rules. `0.19` adds:

- 11 runtime rules for failures that used to be anonymous: `dsaf/runtime-overflow`, `-layout-clip`, `-target-size`, `-contrast`, `-focus-leak`, `-covered-text`, `-rtl`, `-shell-contract`, `-interaction-fail`, `-screenshot-diff`, `-wiring-diff`
- `dsaf/runtime-keyboard-trap` (WCAG 2.1.2, experimental) and `dsaf/runtime-disabled-contrast` (advisory)
- `dsaf/a11y-landmark-main` (Reflex)
- `dsaf/waiver-expired` (Reflex, a warning) and `dsaf/waiver-malformed`, for waivers. An expired entry in `.dsaf/waivers.json` stops waiving: the findings it covered are active again and gate at their own tier, and the entry itself is reported as a warning that does not fail the default gate
- `dsaf/tailwind-theme-contract` (Reflex, experimental): in a repo with a Tailwind v4 `@theme` block, a utility that no theme variable of the right namespace generates

Four rules that `0.18` listed but never reported now fire in `dsaf check` / `dsaf audit` (experimental, Reflex or Finish, `since` 0.19.0): `dsaf/waiver-receipt-drift`, `dsaf/provenance-stale`, `dsaf/manifest-coverage-gap` and, with `--finding-baseline`, `dsaf/new-drift-finding`. They need an input file to report anything; see [configuration](configuration.md#integrity-files-read-by-dsaf-check-and-dsaf-audit).

The current count per tier is the first line of the [rule reference](rules-reference.md). Each rule there has `since`, so you can see what `--rule-set` holds back.

Static accuracy changed too: against the W3C ACT test cases, false positives went from 42 to 9 of 203 with no true positive lost. Expect fewer findings from the HTML and JSX accessibility rules.

## Baselines

- New schema `dsaf-finding-baseline/2`. Identity is the rule plus the normalised source snippet, so reformatting, renaming or moving a file no longer creates "new" findings. A moved finding is reported as `moved`. When one source line holds several declarations or tags, an entry also stores an optional `preciseHash` of the one under the finding's column, so editing one declaration does not re-key its neighbours on that line. Baselines without `preciseHash` match exactly as before; no rewrite is needed.
- `dsaf-baseline/1` files are still read. Rewrite once to get the new identity: `dsaf baseline write . --out <file>` (add `--allow-increase` if it refuses because entries would be added).
- A baseline cannot grow silently: writing over an existing baseline with more entries exits `2` unless `--allow-increase` is passed.
- `dsaf baseline prune` drops entries whose finding is resolved.
- Baselined Floor findings stay visible in the gate summary.
- A baseline records the tool version, the gate profile and the rule set of the run that wrote it. Comparing against a baseline written by another major.minor version (every `0.18` baseline), another profile or another rule set prints one warning on stderr and adds `baselineMismatch` to the diff JSON; counts, verdict and exit code do not change. Write the baseline with the gate your CI uses: `dsaf baseline write . --out <file> --profile strict --rule-set 0.18` if you keep the `0.18` gate.

## SARIF

- Each result has `partialFingerprints["dsafFinding/v1"]`. Code-scanning tools use it to match the same finding across commits.
- Rules carry `helpUri` (a link into the rule reference) and tags; results carry the selector and states for runtime findings; the run has `automationDetails`.

## New in CI

`--junit`, `--gitlab-codequality`, `--metrics`, `--wcag-summary` and `--fail-on floor|reflex|finish|none` on `check` and `audit`. See [CI recipes](ci-recipes.md).

## Policy file

`dsaf.config.json` is new: `extends`, `profile`, `ruleSet`, `rules`, `ignores`, `failOnUnanalysed`, `maxFileSize`, `allowFloorWaivers`, `locked`. See [configuration](configuration.md). The hash of the effective config is in every JSON result.

## Central waivers

`.dsaf/waivers.json` is read by `dsaf hook check`, `dsaf check` and `dsaf audit`: `rule`, `reason`, `owner`, and `files` or `file` + `snippetHash`; optional `expires`, `ticket`, `approvedBy`. An invalid entry stops the run with exit `2`. `dsaf waivers list` shows active, expiring and expired entries. See [configuration](configuration.md).

## Platforms

Node 20 or later. From `0.19` the test suite runs on Windows as well as Linux and macOS (Node 20, 22 and 24 on each) for every change; `0.18` was tested on Linux only.

## GitHub Action

- `cyberskill-official/dsaf@v2026` moves to `0.19` when `0.19.0` is released as stable. Pre-releases (`2026.12.1`) do not move it. To try the pre-release, pin `cyberskill-official/dsaf@v2026.12.1`.
- New inputs `profile` and `rule-set`. To keep the `0.18` gate: `profile: strict` and `rule-set: "0.18"`.

## Checklist

1. Pin `0.19` with `--profile strict --rule-set 0.18` and confirm the result matches `0.18`.
2. Make CI treat exit `3` as a failure with its own message.
3. Rewrite baselines to schema 2, with the same `--profile` and `--rule-set` as the gate. This also clears the version warning.
4. If you use `dsaf tokens --export tailwind-v4`, regenerate the export and update renamed variables.
5. Drop `--profile strict`. Review what moved from Floor to Reflex.
6. Drop `--rule-set 0.18`. Fix or waive findings of the new rules.
7. Commit the policy in `dsaf.config.json`.
