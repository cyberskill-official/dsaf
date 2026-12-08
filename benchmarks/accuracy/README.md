# Accuracy benchmark

This benchmark measures the accuracy of dsaf's static checker (`dsaf hook check --tier all`) and can be
reproduced with the commands below. Results are in [SCORECARD.md](SCORECARD.md) and `scorecard.json`, which
the `accuracy` CI job regenerates and checks. Browser (runtime) checks are scored only by the forensic runtime
run; the ACT and static forensic runs do not start a browser.

[COMPARISON.md](COMPARISON.md) sets DSAF next to seven other tools. The harness that runs all of them is in [../comparison/](../comparison/).

## What is measured

1. W3C ACT rules (`run-act.mjs`). Every HTML test case of the official ACT rules test suite
   (1,195 cases, 87 rules) is run through the static checker. For each ACT rule that a dsaf rule claims
   to cover ([act-map.json](act-map.json)) the result gets a verdict using the ACT implementation convention:

   | Verdict | Meaning |
   |---|---|
   | consistent | every failed case is reported, no passed or inapplicable case is reported |
   | partial | some but not all failed cases are reported, no passed or inapplicable case is reported |
   | inconsistent | at least one passed or inapplicable case is reported (a false positive) |
   | none | nothing is reported on any case |

   The headline gate metric is the share of ACT pages with no expected failure (passed + inapplicable)
   on which the gate exits 0. ACT pages are minimal snippets, so this measures how noisy the gate is on
   fragments and components, not the false-positive rate on finished product pages.

2. Forensic cases (`run-forensic.mjs`). 54 hand-labelled defect fixtures and 23 clean controls in
   [forensic/](forensic/), labelled in [forensic/labels.json](forensic/labels.json). Defects that only a
   browser can observe are reported as `needs-runtime`, not as misses. A clean control counts as passing
   when the gate would exit 0 on it.

## Reproduce

```sh
node benchmarks/accuracy/run-act.mjs          # writes the ACT section of the scorecard
node benchmarks/accuracy/run-forensic.mjs     # writes the Forensic section
node benchmarks/accuracy/run-act.mjs --check  # ratchet: exit 1 if worse than the committed scorecard
node benchmarks/accuracy/run-forensic-runtime.mjs          # browser run (needs Playwright + axe-core): writes the Forensic runtime section
node benchmarks/accuracy/run-forensic-runtime.mjs --check  # ratchet: exit 1 if fewer defects detected or fewer clean controls pass
```

The runs need Node 20 or later and `git`. A full run takes a few seconds. The ACT test cases are not vendored: the first
run fetches the pinned commit of `w3c/wcag-act-rules` (test cases only, about 8 MB) into `.cache/`. To
use an existing checkout of that commit instead, pass `--act-dir <path>`.

`--check` fails when there are more inconsistent rules, or a lower clean-page pass share, than in the
committed `scorecard.json`. When the result is better it passes and asks for the scorecard to be refreshed.

## Rule mapping

`dsaf/a11y-<name>` rules are mapped through the axe-core rule of the same name and that rule's official
`actIds` (axe-core 4.14.1). A few rules without an axe namesake are mapped by meaning. The mapping was
fixed before looking at results and was drawn up by the benchmark author; a narrower mapping would
score differently. ACT rules with no mapped dsaf rule are not scored.

## Sources and licence

- ACT test cases: W3C ACT Task Force, repository `w3c/wcag-act-rules`, commit
  `aa98c8d1c58fccf910f82b58de4b0f64b793ea4d`. Copyright W3C, published under the
  [W3C Document License](https://www.w3.org/copyright/document-license/). They are downloaded at run
  time and not redistributed here.
- Forensic cases: copied unchanged from two third-party benchmark packages that evaluated dsaf 0.18.0
  (`pkg1`: 25 pages, labelled here as 20 defect cases and 5 clean pages; `pkg2`: 21 defect cases and 5 clean
  pages). Expected rules come from each package's own ground truth, refined by our adjudication of the
  cases where the two packages disagreed; the note on each case in `labels.json` records that.
- `forensic/dsaf/` (source `dsaf`): 13 defect pages and 13 clean controls written for this repository, one pair
  per runtime rule the two packages do not exercise. They are the pages the `audit-runtime.mjs` self-test
  asserts, so they measure coverage of those rule ids, not accuracy on independent material. A case may carry
  `runtimeArgs` (extra `dsaf runtime` flags such as `--zero-js`) or `runtimeBaseline` (a page the runtime scorer
  screenshots on the same machine and passes as `--screenshot-diff`).
