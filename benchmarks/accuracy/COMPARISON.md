# Comparison with other tools

This page reports how DSAF 2026.12.3 scores on the cases of a third-party benchmark that compared DSAF with other accessibility and lint tools. It says where DSAF scores highest and where it does not. Read [the limits](#limits-of-this-comparison) before quoting a number.

## Summary

- On 62 browser cases, DSAF has the highest F1 of the eight tools measured: 0.927. The next tool, pa11y, has 0.606. DSAF finds all 38 defects and reports a finding on 6 of the 24 pages that have none.
- DSAF does not have the fewest false positives. QualWeb reports nothing on the 24 pages without a defect, and axe-core and Lighthouse report on 4. DSAF reports on 6.
- On 28 static cases, DSAF has an F1 of 0.966 for accessibility findings with no false positive. Four linters score 1.0 on the 2 to 6 cases of their own file type.
- DSAF is not the fastest tool. On 5,000 files it takes about 1.5 s; linters written in Rust take 0.07 to 0.23 s on their share of those files.

## Where the cases come from

In December 2026 an independent agent benchmarked DSAF 0.18.0 against 99 other tools in six groups. It ran 57 of those tools and collected public data for the rest. That benchmark gives no overall rank for the 100 tools, because the groups measure different tasks. The tables below use the two groups that score detection case by case.

The competitor rows are the results that benchmark recorded on 2026-12-07. The DSAF rows are a re-run of DSAF 2026.12.3 on 2026-12-08 with the benchmark's own case lists, commands and scoring code, on the same Chromium revision (141.0.7390.37) and axe-core version (4.14.1). The 0.18.0 row is the benchmark's original measurement.

A case is one page. A page with a defect counts as detected (TP) when the tool reports a finding of the scored kind on it, and as missed (FN) otherwise. A page without a defect counts as a false positive (FP) when the tool reports such a finding, and as a true negative (TN) otherwise.

## Browser checks, 62 cases

The set has 41 neutral cases (8 pages of the W3C Before and After Demonstration, 24 pages modelled on W3C ACT rules, 4 open-source and documentation pages, 5 clean controls) and 21 forensic cases (keyboard traps, zoom and reflow clipping, WAI-ARIA keyboard patterns, forced colours, focus visibility and similar defects that need a rendered page).

| Tool | TP | FP | FN | TN | Recall | Precision | F1 |
|---|---|---|---|---|---|---|---|
| DSAF 2026.12.3 | 38 | 6 | 0 | 18 | 1.000 | 0.864 | 0.927 |
| DSAF 0.18.0 | 35 | 7 | 3 | 17 | 0.921 | 0.833 | 0.875 |
| pa11y 10.0.0 | 20 | 8 | 18 | 16 | 0.526 | 0.714 | 0.606 |
| axe-core 4.14.1 | 16 | 4 | 22 | 20 | 0.421 | 0.800 | 0.552 |
| Lighthouse 13.7.0 (accessibility) | 16 | 4 | 22 | 20 | 0.421 | 0.800 | 0.552 |
| IBM accessibility-checker 4.0.35 | 16 | 7 | 22 | 17 | 0.421 | 0.696 | 0.525 |
| Siteimprove Alfa 0.121.0 | 15 | 5 | 23 | 19 | 0.395 | 0.750 | 0.517 |
| HTML_CodeSniffer 2.5.1 | 15 | 6 | 23 | 18 | 0.395 | 0.714 | 0.508 |
| QualWeb 0.9.5 | 12 | 0 | 26 | 24 | 0.316 | 1.000 | 0.480 |

### The 41 neutral cases

| Tool | TP | FP | FN | TN | Recall | Precision | F1 |
|---|---|---|---|---|---|---|---|
| DSAF 2026.12.3 | 17 | 6 | 0 | 18 | 1.000 | 0.739 | 0.850 |
| axe-core 4.14.1 | 15 | 4 | 2 | 20 | 0.882 | 0.790 | 0.833 |
| Lighthouse 13.7.0 (accessibility) | 15 | 4 | 2 | 20 | 0.882 | 0.790 | 0.833 |
| QualWeb 0.9.5 | 12 | 0 | 5 | 24 | 0.706 | 1.000 | 0.828 |
| Siteimprove Alfa 0.121.0 | 15 | 5 | 2 | 19 | 0.882 | 0.750 | 0.811 |
| DSAF 0.18.0 | 16 | 7 | 1 | 17 | 0.941 | 0.696 | 0.800 |
| IBM accessibility-checker 4.0.35 | 16 | 7 | 1 | 17 | 0.941 | 0.696 | 0.800 |
| pa11y 10.0.0 | 14 | 8 | 3 | 16 | 0.824 | 0.636 | 0.718 |
| HTML_CodeSniffer 2.5.1 | 11 | 6 | 6 | 18 | 0.647 | 0.647 | 0.647 |

DSAF runs axe-core as part of its browser checks, so its result on this set includes axe-core's. One of its 17 detections comes from an axe-core rule alone.

The six pages on which DSAF reports without a defect being labelled are four "after" pages of the W3C demonstration (findings such as target size, reflow at 400% and a missing `main` landmark), one ACT-style page, and one clean control. On the clean control the finding is a contrast warning at the Reflex tier, and the page passes DSAF's default gate.

### The 21 forensic cases

| Tool | Detected | Finding on the clean control |
|---|---|---|
| DSAF 2026.12.3 | 21 of 21 | yes |
| DSAF 0.18.0 | 19 of 21 | no |
| pa11y 10.0.0 | 6 of 21 | yes |
| HTML_CodeSniffer 2.5.1 | 4 of 21 | yes |
| axe-core 4.14.1 | 1 of 21 | no |
| Lighthouse 13.7.0 (accessibility) | 1 of 21 | no |
| IBM accessibility-checker 4.0.35 | 0 of 21 | no |
| QualWeb 0.9.5 | 0 of 21 | no |
| Siteimprove Alfa 0.121.0 | 0 of 21 | yes |

DSAF reports the rule the case expects in 19 of the 21 cases. The fixtures are in [forensic/pkg2/](forensic/pkg2/), and `run-forensic-runtime.mjs` runs DSAF on them ([README](README.md)).

## Static checks, 28 cases

The benchmark ran DSAF on 28 source files (HTML, CSS, JSX, TSX, Vue, Svelte, Lit) and each linter on the files of its own type, so the rows cover different numbers of cases. The figures are for accessibility findings.

| Tool | Cases | TP | FP | FN | TN | F1 |
|---|---|---|---|---|---|---|
| eslint with jsx-a11y | 6 | 4 | 0 | 0 | 2 | 1.000 |
| oxlint | 6 | 4 | 0 | 0 | 2 | 1.000 |
| eslint-plugin-vuejs-accessibility | 2 | 1 | 0 | 0 | 1 | 1.000 |
| svelte-check | 2 | 1 | 0 | 0 | 1 | 1.000 |
| DSAF 2026.12.3 | 28 | 14 | 0 | 1 | 13 | 0.966 |
| markuplint | 18 | 9 | 1 | 0 | 8 | 0.947 |
| DSAF 0.18.0 | 28 | 13 | 0 | 2 | 13 | 0.929 |
| html-validate | 12 | 5 | 1 | 0 | 6 | 0.909 |
| Semgrep | 23 | 9 | 0 | 4 | 10 | 0.818 |
| stylelint with plugins | 13 | 4 | 1 | 1 | 7 | 0.800 |
| biome | 10 | 4 | 0 | 3 | 3 | 0.727 |
| htmlhint | 12 | 2 | 0 | 3 | 7 | 0.571 |
| HTML Tidy | 12 | 2 | 0 | 3 | 7 | 0.571 |

When style and design-system findings are counted as well, DSAF detects all 15 defect files and reports on 4 of the 13 clean files. The benchmark passes `--rtl` for every file, which turns on the physical-property rule that causes those 4 reports.

## Speed

The benchmark timed tools on generated corpora of 100, 1,000 and 5,000 files. On 5,000 files it recorded a median of 1.33 s for `dsaf check` and 0.89 s for `dsaf hook check` (DSAF 0.18.0). The re-run of 2026.12.3 measured 1.52 s and 0.95 s on a different, busier machine, so the two versions cannot be compared from these figures.

Linters written in Rust are faster on the files they handle: oxlint took 0.07 s on 2,000 TSX files, lightningcss 0.08 s on 1,500 CSS files and biome 0.23 s on 4,000 files. eslint took 1.17 s on 2,000 files and markuplint 14.2 s on 3,000.

## Limits of this comparison

- The competitors were not run again. Their rows were measured one day earlier on another machine, with the same Chromium revision and axe-core version.
- The benchmark was commissioned to evaluate DSAF. Its author wrote the forensic cases, and 20 of the 21 expected rules are DSAF rules, so that set shows what DSAF covers and other tools do not. It is not a neutral sample of accessibility defects.
- The 24 ACT-style pages and the open-source pages were written by the benchmark author from templates. They are not the official ACT test cases. DSAF's results on the 1,195 official cases are in the [scorecard](SCORECARD.md).
- One of the expected-clean pages is a copy of DSAF's own documentation site.
- For DSAF, every reported finding that is not purely advisory counts as a detection, including axe-core best-practice rules. For the axe-core row the benchmark leaves those rules out.
- The sets are small. One page changes recall on the forensic set by almost 5 points, and the forensic false-positive figure rests on one clean page.
- The harness that ran the other tools is not in this repository, so only the DSAF rows can be reproduced from here.
