# Field precision benchmark

This suite measures one thing: when DSAF reports a Floor finding (the tier that blocks the gate) on real open-source application code, how often is it right? It runs the working-tree CLI on a few public repositories pinned by commit, keeps the Floor findings, and scores each one against a verdict that was made by reading the source. The result is in [SCORECARD.md](SCORECARD.md) and `scorecard.json`.

The other suites use synthetic input: [../accuracy/](../accuracy/) runs W3C test pages and hand-written cases, [../design-system/](../design-system/) runs small fixtures with one defect per file. Code that people wrote for a real app has patterns those fixtures do not, for example a wrapper that catches the click of a link inside it. This suite exists to find the false positives that only show up there.

## What is measured

- **Floor precision** = true positives / (true positives + false positives), over the judged Floor findings, overall and per rule.
- `unsure` findings (the verdict is debatable) are reported and not scored.
- `unlabelled` findings (a Floor finding with no verdict in `labels.json`) are listed and never counted as correct. `--check` fails while there is one.

The unit is a finding, not a defect. One defect can be two findings: a `<label>` that is not associated and the `<select>` next to it that therefore has no name are reported by two rules and judged separately.

Reflex and Finish findings are not judged. Recall is not measured at all: see "Limits and bias".

## Corpus

| Repository | Commit | Framework | Licence | Scanned paths |
|---|---|---|---|---|
| `gothinkster/react-redux-realworld-example-app` | `ee72eba4056392c95a27bc48d385d3f54ba38a18` | React | MIT | `public/index.html`, `src` |
| `realworld-apps/vue-realworld-example-app` | `d461064469586211b0d9c87457e47093e8e6116e` | Vue | MIT | `index.html`, `src` |
| `realworld-apps/angular-realworld-example-app` | `a7a19c511b0b25aab1d929a4c0fe6ba55aaeff5c` | Angular | MIT | `src` |
| `sveltejs/realworld` | `df796708040f5200ec572b28ab7f88ecee5794dd` | Svelte | MIT | `src`, `static` |
| `inertiajs/pingcrm` | `59c77d038f47758417119c28d840025caa9aac6d` | Vue | MIT | `resources/css`, `resources/js` |

The list is in [corpus.json](corpus.json). The licence of each repository was read from its `LICENSE` file at the pinned commit. Nothing from these repositories is committed here. The repository holds only the repository name, the commit, the licence, and for each finding the text of the one reported source line (or part of it) with our verdict.

How the corpus was chosen, in order:

1. The first four are implementations of the same application (RealWorld, a blogging app) in React, Vue, Angular and Svelte. They were picked before anything was run on them. The React one is archived and was last changed in 2021; the others were current at the end of 2026.
2. Those four gave 17 Floor findings, too few to say anything. A fifth app was added to get a larger sample. Four candidates were scanned and the one with the most Floor findings across the most rules was taken: `inertiajs/pingcrm`, a demo CRM (archived, last changed in 2025). This choice was made on the number of findings, before any finding was judged.

The scanned paths are the application source. Scanning the whole checkout of each repository instead gave the same Floor findings on the day the corpus was fixed.

## How the labels are made

[labels.json](labels.json) holds one entry per Floor finding:

```json
{ "repo": "owner/name", "file": "src/App.vue", "ruleId": "dsaf/a11y-image-alt", "match": "<img :src=\"avatar\" />", "verdict": "tp", "reason": "..." }
```

- `verdict` is `tp` when the source at that place shows the defect the rule describes in [docs/rules-reference.md](../../docs/rules-reference.md), `fp` when the rule is wrong there, `unsure` when competent reviewers could disagree. A finding that cannot be confirmed from the source is not a `tp`.
- `reason` is one sentence of evidence from the source.
- `match` is the text of the reported line, trimmed and with white space collapsed, or a part of it. A label judges a finding when repository, file and rule are equal and `match` occurs in the reported line. The line number plays no part, so labels survive lines moving. If the checker reports a different line or another rule for the same defect, the finding is unlabelled until someone judges it again.
- A label judges one finding. When identical lines of one file are each flagged, the label carries `"occurrences": 2` (or more); a further finding with the same text is unlabelled.

The verdict is about whether the defect exists, not how much it matters: an avatar image with no `alt` attribute next to the user's name is a `tp` for `dsaf/a11y-image-alt`, although the fix is only `alt=""`.

To judge a new finding, open the file at the pinned commit in `.cache/<owner>__<name>/`, read enough of the component to know what the element does (for a click handler: is there a keyboard path to the same action; for a control: is it rendered and focusable), read the rule's entry, then add the label. Do not change a verdict to improve the score. If a verdict turns out to be wrong, say why in the commit message.

## Running it

```sh
node benchmarks/field/run.mjs              # print the summary, write nothing
node benchmarks/field/run.mjs --write      # rewrite scorecard.json and SCORECARD.md
node benchmarks/field/run.mjs --check      # ratchet against the committed scorecard.json
node benchmarks/field/run.mjs --json       # print the scorecard JSON
node benchmarks/field/run.mjs --offline    # never fetch (as DSAF_OFFLINE=1); fail if a pinned commit is not in .cache/
node benchmarks/field/run.mjs --corpus-dir <dir>   # read <dir>/<owner>__<name>/ instead of .cache/
node benchmarks/field/run.mjs --self-test  # check the matcher, scorer and ratchet on made-up findings; no corpus
```

Requires Node.js 20 or later and `git`. The first run fetches each pinned commit from GitHub into `benchmarks/field/.cache/` (ignored by git): a shallow, blob-less, sparse fetch of the scanned paths only, about 2 MB in total. Later runs reuse the cache. The runner copies the scanned paths to a temporary directory with a neutral name and runs `bin/dsaf.mjs hook check . --tier all --json` from this working tree there, with no configuration. The neutral name matters: DSAF skips paths that look like tests, fixtures or examples, and three of the repositories have "example" in their name. Test files inside a repository are still skipped, as they would be for its maintainers.

`--check` exits 1 when, compared with the committed `scorecard.json`, the Floor precision of a rule is lower, a finding labelled `fp` appears that the scorecard does not list, or a Floor finding has no label. It prints what changed. When the result is different but not worse (a false positive is gone, a rule no longer fires), it exits 0 and prints the differences with the refresh command. A `--corpus-dir` copy that is a git checkout must be at the pinned commit; a plain copy is accepted for reading, but `--write` refuses it.

The scorecard holds no timestamp beyond the date of the run and no machine-specific data, and its lists are sorted, so a refresh is a small diff. The two scorecard files are only ever produced by `run.mjs --write`.

This suite is not part of `npm test` or CI, because it needs the network on its first run. Only `--self-test` works without the corpus.

## After a change to Floor detection

1. Run `node benchmarks/field/run.mjs`. New findings are listed as unlabelled, with file, line and text.
2. Judge each one as described above and add it to `labels.json`. Labels that no longer match a finding are listed too; delete them when the finding is gone for good.
3. Run `node benchmarks/field/run.mjs --write` and commit `labels.json`, `scorecard.json` and `SCORECARD.md` together.

## Limits and bias

- **The labels are not independent.** They were made by the maintainers' own tooling: an AI coding agent that read the source at each finding. No independent reviewer checked them, and the labelling was not blind: the labeller saw the rule id and DSAF's message before judging. A sample re-labelled by an outside accessibility reviewer would be worth more than this file.
- **Precision only, not recall.** Nobody enumerated the defects that DSAF misses in these apps. A tool that reports nothing has no false positives. Do not read this number as "DSAF finds the accessibility problems of an app".
- **Floor only.** Reflex and Finish findings on the same code were not judged.
- **Five small apps are not a representative sample.** Four of them implement the same application from the same HTML template, so their findings are correlated: the same avatar image without `alt` appears in two of them. The findings come from a handful of accessibility rules; most Floor rules, and all token and CSS-scale rules but one, never fired here, so the suite says nothing about them. With a few dozen judged findings, one verdict moves the overall precision by about three points, and each per-rule figure rests on a handful of findings.
- **The fifth app was chosen for its number of findings**, after a first run. It was not chosen on whether the findings were right, but a corpus picked this way is not a random draw.
- **Verdicts are made from source, not from a running app.** For example, a file input is judged hidden because it carries the Tailwind class `hidden`; nothing was rendered in a browser or tested with a screen reader.
- **A label is keyed by the text of the reported line.** If the checker stops flagging one line and starts flagging an identical line elsewhere in the same file under the same rule, the verdict carries over without anyone looking. `occurrences` only catches the case where the count grows.
- **It needs the network on first run**, and the pinned repositories must stay public. If one disappears, replace it and label the new findings from scratch.
- One machine, one operating system (macOS arm64).

## Files

- `run.mjs`: the runner and ratchet.
- `lib.mjs`: corpus fetch, the scan, the label matcher and the scorer.
- `corpus.json`: the pinned repositories.
- `labels.json`: the verdicts.
- `scorecard.json`, `SCORECARD.md`: generated by `run.mjs --write`.
- `.cache/`: fetched sources, ignored by git.
