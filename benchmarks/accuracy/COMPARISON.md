# Comparison with Other Accessibility Tools

This benchmark evaluates **DSAF (Design System Audit Framework)** alongside seven accessibility scanners across 78 pages. Every tool runs through the harness in [../comparison/](../comparison/) on the same machine, in the same Chromium binary, against identical URLs, and under one uniform scoring rule. Numeric tables and summary bullets are generated automatically from [../comparison/results.json](../comparison/results.json). Review [the methodology limits](#limits) before citing individual metrics.

<!-- generated:run:begin -->
Run of 2026-12-13 on darwin 27.2.0 (arm64, 12 cores, Apple M4 Pro), Node v26.14.0, Chromium 159.0.8154.6 (Playwright 1.65.1). 78 pages: 45 with a labelled defect, 33 without.
<!-- generated:run:end -->

## Summary

<!-- generated:summary:begin -->
- On all 78 pages dsaf has the highest F1, 0.898 (44 of 45 defects found, reports on 9 of 33 clean pages). Next is pa11y with 0.659 (30 found, 16 on clean pages).
- On the 26 forensic pages dsaf has the highest F1, 0.976 (20 of 21 defects found, reports on 0 of 5 clean pages). Next is pa11y with 0.429 (6 found, 1 on clean pages).
- On the 47 ACT pages dsaf has place 3 of 8 by F1, 0.842 (24 of 24 defects found, reports on 9 of 23 clean pages). First is Lighthouse (accessibility) with 0.900 (18 found, 3 on clean pages, 11 pages not scored).
- Fewest reports on the 33 clean pages: Lighthouse (accessibility) with 3. dsaf reports on 9.
<!-- generated:summary:end -->

<!-- generated:topline:begin -->
| Tool | Defects found (of 45) | Reports on clean pages (of 33) | F1 |
|---|---|---|---|
| dsaf 2026.12.7 | 44 | 9 | 0.898 |
| pa11y 10.0.0 | 30 | 16 | 0.659 |
| axe-core 4.14.1 | 25 | 7 | 0.649 |
| Lighthouse (accessibility) 13.7.0, 11 pages not scored | 19 | 3 | 0.613 |
| Siteimprove Alfa 0.121.0 | 21 | 8 | 0.568 |
| QualWeb 0.9.5 | 20 | 6 | 0.563 |
| HTML_CodeSniffer 2.5.1, 1 page not scored | 21 | 12 | 0.538 |
| IBM accessibility-checker 4.0.35 | 24 | 23 | 0.522 |
<!-- generated:topline:end -->

The forensic defect pages decide overall rankings. Because they test defects requiring rendered browser verification (keyboard traps, zoom clipping, interactive WAI-ARIA behaviors) that DSAF specifically targets and DOM-only scanners omit, DSAF's first-place result reflects its broader verification scope. On the official W3C Accessibility Conformance Testing (ACT) pages — which isolate mainstream accessibility rules — DSAF detects every defect while ranking third because additional full-page rules trigger on minimal fragment HTML.

**Not a blind test.** The forensic pages come from two third-party benchmark packages that measured DSAF `0.18.0`, and DSAF's rules were later fixed against these same pages. The per-case notes in [forensic/labels.json](forensic/labels.json) record what `0.18.0` did: of the 21 defect pages used here it did not report the expected rule on at least 5 (keyboard trap, `nowrap` zoom clipping, menu keyboard handling, diacritic clipping, focus hidden under a sticky header), and it wrongly reported at least 2 of the 5 clean pages. The blind result was therefore at most 16 of 21, against 20 of 21 now. No complete blind run was kept, so no exact blind score can be given.

## Pages and scoring

| Set | Pages | Source |
|---|---|---|
| `forensic` | `21` with a defect, `5` clean | [forensic/pkg2/](forensic/pkg2/), from a third-party benchmark package; labels in [forensic/labels.json](forensic/labels.json) |
| `act` | `24` with a defect, `23` clean | Official W3C ACT Rules test cases: the first two `failed` and first two `passed` HTML cases per test case identifier across 12 rules |
| `controls` | `5` clean | Clean control pages from [forensic/pkg1/](forensic/pkg1/) |

For the seven other tools (and for `axe-core` findings run inside DSAF), a page counts as reported when the tool emits at least one finding at its violation or error severity mapped to a Web Content Accessibility Guidelines (WCAG) Level A or AA requirement. Best-practice, advisory, `needs-review`, `cantTell`, `incomplete`, `warning`, and `notice` levels do not count. For DSAF's own rules, `Floor` and `Reflex` findings count (including engineering and design-system craft checks beyond WCAG Level A or AA), while `Finish` findings and `needsReview` entries do not. A reported page with a labeled defect counts as a true positive (TP), and a reported clean page counts as a false positive (FP), regardless of whether the finding names the exact labeled rule.

The 12 ACT rules, tool-by-tool mapping rules, and exact command invocations appear in the [harness README](../comparison/README.md).

## All pages

<!-- generated:overall:begin -->
| Tool | TP | FP | FN | TN | Not scored | Recall | Precision | F1 |
|---|---|---|---|---|---|---|---|---|
| dsaf 2026.12.7 | 44 | 9 | 1 | 24 | 0 | 0.978 | 0.830 | 0.898 |
| pa11y 10.0.0 | 30 | 16 | 15 | 17 | 0 | 0.667 | 0.652 | 0.659 |
| axe-core 4.14.1 | 25 | 7 | 20 | 26 | 0 | 0.556 | 0.781 | 0.649 |
| Lighthouse (accessibility) 13.7.0 | 19 | 3 | 21 | 24 | 11 | 0.475 | 0.864 | 0.613 |
| Siteimprove Alfa 0.121.0 | 21 | 8 | 24 | 25 | 0 | 0.467 | 0.724 | 0.568 |
| QualWeb 0.9.5 | 20 | 6 | 25 | 27 | 0 | 0.444 | 0.769 | 0.563 |
| HTML_CodeSniffer 2.5.1 | 21 | 12 | 24 | 20 | 1 | 0.467 | 0.636 | 0.538 |
| IBM accessibility-checker 4.0.35 | 24 | 23 | 21 | 10 | 0 | 0.533 | 0.511 | 0.522 |
<!-- generated:overall:end -->

"Not scored" counts pages where the tool crashed or timed out; those pages are excluded from that tool's recall, precision, and F1 totals (TP = true positives, FP = false positives, FN = false negatives, TN = true negatives).

## Forensic pages

Keyboard traps, 200% zoom and reflow clipping, WAI-ARIA keyboard contracts, forced-colors boundaries, focus visibility, and related runtime defects.

<!-- generated:forensic:begin -->
| Tool | TP | FP | FN | TN | Recall | Precision | F1 |
|---|---|---|---|---|---|---|---|
| dsaf 2026.12.7 | 20 | 0 | 1 | 5 | 0.952 | 1.000 | 0.976 |
| pa11y 10.0.0 | 6 | 1 | 15 | 4 | 0.286 | 0.857 | 0.429 |
| HTML_CodeSniffer 2.5.1 | 4 | 1 | 17 | 4 | 0.190 | 0.800 | 0.308 |
| Lighthouse (accessibility) 13.7.0 | 1 | 0 | 20 | 5 | 0.048 | 1.000 | 0.091 |
| axe-core 4.14.1 | 1 | 0 | 20 | 5 | 0.048 | 1.000 | 0.091 |
| QualWeb 0.9.5 | 0 | 0 | 21 | 5 | 0.000 | n/a | 0.000 |
| IBM accessibility-checker 4.0.35 | 0 | 1 | 21 | 4 | 0.000 | 0.000 | 0.000 |
| Siteimprove Alfa 0.121.0 | 0 | 1 | 21 | 4 | 0.000 | 0.000 | 0.000 |
<!-- generated:forensic:end -->

One of the 21 forensic cases (`f13-accent-area-budget.html`) tests a visual craft heuristic that DSAF classifies at the advisory `Finish` tier, which strict error-level scoring excludes.

## ACT pages

<!-- generated:act:begin -->
| Tool | TP | FP | FN | TN | Not scored | Recall | Precision | F1 |
|---|---|---|---|---|---|---|---|---|
| Lighthouse (accessibility) 13.7.0 | 18 | 3 | 1 | 14 | 11 | 0.947 | 0.857 | 0.900 |
| axe-core 4.14.1 | 24 | 7 | 0 | 16 | 0 | 1.000 | 0.774 | 0.873 |
| dsaf 2026.12.7 | 24 | 9 | 0 | 14 | 0 | 1.000 | 0.727 | 0.842 |
| Siteimprove Alfa 0.121.0 | 21 | 7 | 3 | 16 | 0 | 0.875 | 0.750 | 0.808 |
| QualWeb 0.9.5 | 20 | 6 | 4 | 17 | 0 | 0.833 | 0.769 | 0.800 |
| pa11y 10.0.0 | 24 | 14 | 0 | 9 | 0 | 1.000 | 0.632 | 0.774 |
| IBM accessibility-checker 4.0.35 | 24 | 22 | 0 | 1 | 0 | 1.000 | 0.522 | 0.686 |
| HTML_CodeSniffer 2.5.1 | 17 | 11 | 7 | 12 | 0 | 0.708 | 0.607 | 0.654 |
<!-- generated:act:end -->

DSAF executes `axe-core` as part of browser verification, so detections on this subset include `axe-core`'s rules. Additional reports on pages labeled clean come from DSAF's own rendered-page checks (forced-colors boundaries, iOS input font sizing, visible focus checks) evaluating minimal snippets lacking full page styles.

An ACT `passed` fixture validates only the single rule it tests; many omit `<html lang>` or `<title>`, causing full-page checkers to count them as false positives. Notes below detail those cases.

## Clean controls

<!-- generated:controls:begin -->
| Tool | Reports on the 5 pages | Rules reported |
|---|---|---|
| HTML_CodeSniffer 2.5.1 | 0 |  |
| IBM accessibility-checker 4.0.35 | 0 |  |
| Lighthouse (accessibility) 13.7.0 | 0 |  |
| QualWeb 0.9.5 | 0 |  |
| Siteimprove Alfa 0.121.0 | 0 |  |
| axe-core 4.14.1 | 0 |  |
| dsaf 2026.12.7 | 0 |  |
| pa11y 10.0.0 | 1 | `htmlcs:WCAG2AA.Principle1.Guideline1_3.1_3_5.H98` |
<!-- generated:controls:end -->

## Scoring rule sensitivity

The loose variant counts any page emitting an error- or warning-level finding regardless of WCAG A/AA mapping (`needs-review`, `cantTell`, `incomplete`, and `notice` levels remain excluded).

<!-- generated:loose:begin -->
| Tool | Strict: found | Strict: on clean | Strict F1 | Loose: found | Loose: on clean | Loose F1 |
|---|---|---|---|---|---|---|
| dsaf 2026.12.7 | 44 | 9 | 0.898 | 45 | 24 | 0.789 |
| pa11y 10.0.0 | 30 | 16 | 0.659 | 33 | 25 | 0.641 |
| axe-core 4.14.1 | 25 | 7 | 0.649 | 25 | 22 | 0.543 |
| Lighthouse (accessibility) 13.7.0 | 19 | 3 | 0.613 | 20 | 16 | 0.526 |
| Siteimprove Alfa 0.121.0 | 21 | 8 | 0.568 | 45 | 33 | 0.732 |
| QualWeb 0.9.5 | 20 | 6 | 0.563 | 45 | 33 | 0.732 |
| HTML_CodeSniffer 2.5.1 | 21 | 12 | 0.538 | 25 | 15 | 0.588 |
| IBM accessibility-checker 4.0.35 | 24 | 23 | 0.522 | 45 | 33 | 0.732 |
<!-- generated:loose:end -->

Notes on single tools:

<!-- generated:notes:begin -->
- dsaf: `dsaf/runtime-contrast` is among the counted rules on 3 pages (`pkg2/forensic/f08-invalid-disabled-light.html`, `pkg2/forensic/f09-dark-mode-collapse.html`, `pkg2/forensic/f19-focus-obscured-sticky.html`) and is the only counted rule on 0.
- HTML_CodeSniffer: 1 page(s) not scored because the tool failed on them (TypeError: Cannot read properties of undefined (reading 'replace')).
- Lighthouse (accessibility): 11 page(s) not scored because the tool failed on them (Runtime error encountered: The page did not paint any content. Please ensure you keep the browser window in the foreground during the load and try again. (NO_FCP)).
- Lighthouse ACT denominator: 36 of 47 ACT pages were scored (11 skipped due to NO_FCP on non-painting snippets).
- Loose adapter buckets include IBM `potentialviolation` and `recommendation` findings, plus QualWeb failed techniques and `warning` outcomes (potential failures needing confirmation).
- QualWeb: counting failed WCAG techniques (`QW-WCAG-T*`) as well as failed ACT rules would make it report on 45 of 45 pages with a defect and 33 of 33 clean pages.
- ACT pages labelled clean on which axe-core reports `html-has-lang` or `document-title`: 6 of 23.
<!-- generated:notes:end -->

## Tools

<!-- generated:tools:begin -->
| Tool | Version | How it was run |
|---|---|---|
| dsaf | 2026.12.7 | this checkout, `dsaf runtime <url> --json --profile strict`, with axe-core 4.14.1 |
| axe-core | 4.14.1 | default rule set, `violations` only |
| pa11y | 10.0.0 | standard WCAG2AA, runners htmlcs and axe |
| HTML_CodeSniffer | 2.5.1 | standard WCAG2AA |
| IBM accessibility-checker | 4.0.35 | policy WCAG_2_2, rule archive 13July2026 |
| QualWeb | 0.9.5 | act-rules 0.8.6, wcag-techniques 0.4.9, best-practices 0.7.13 |
| Siteimprove Alfa | 0.121.0 | alfa-rules, all rules, alfa-scraper 0.84.5 |
| Lighthouse (accessibility) | 13.7.0 | CLI, `--only-categories=accessibility`, default (mobile) emulation |
<!-- generated:tools:end -->

Each tool runs with its default settings configured for WCAG AA conformance. Tools that manage their own browser process (`pa11y`, `QualWeb`, `Siteimprove Alfa`, `Lighthouse`) pointed at the same Chromium binary.

## Reproducing results

```sh
cd benchmarks/comparison
PUPPETEER_SKIP_DOWNLOAD=1 npm ci
npx playwright install chromium
node run.mjs                # Run all tools (~21 minutes)
node run.mjs --only dsaf    # Re-run DSAF and merge into results.json
```

Both commands update the generated sections of this file. See the [harness README](../comparison/README.md) for details.

## Limits

- The forensic pages are not a blind test: DSAF's rules were fixed against them after the benchmark they come from (see [Summary](#summary)). The other seven tools were not tuned to them.
- The forensic pages come from a benchmark commissioned to evaluate DSAF (`20` of `21` expected rules correspond to DSAF runtime rules). They demonstrate what DSAF verifies rather than a neutral industry sample.
- The harness, scoring rule, mapping table, and selection of 12 ACT rules were authored by the DSAF project (with ACT rules locked before execution). Different rules or mappings shift scores as illustrated in the loose column.
- Scoring is per page rather than per defect: any countable finding marks a page reported.
- Because ACT ground truth labels only one rule per snippet, false positives on ACT `passed` cases reflect valid page-level defects (such as missing document titles) firing on minimal fragments.
- All DSAF `Floor` and `Reflex` findings count under strict scoring even when a check enforces visual craft or system rules beyond strict WCAG success criteria, whereas competitor tools filter strictly to WCAG A and AA rules.
- QualWeb scores on its ACT rules module only because failed WCAG techniques are advisory under ACT conventions, whereas HTML_CodeSniffer and pa11y technique failures count as errors because those tools report them as errors.
- Lighthouse skips pages that paint zero content (several ACT fragments), shrinking its scored denominator.
- Sample sizes are modest: a single forensic page shifts forensic recall by nearly 5 points, and forensic false positives rest on 5 clean pages.
- Results reflect deterministic repeated runs on one macOS ARM64 machine rather than cross-platform averages.

## History

Earlier revisions of this comparison mixed third-party benchmark snapshots with updated DSAF runs and included W3C Before and After Demonstration pages plus static linter timings. Those non-reproducible rows were replaced completely by the self-contained harness above; DSAF's static ACT and forensic scorecard remains published in [SCORECARD.md](SCORECARD.md).
