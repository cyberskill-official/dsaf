# Comparison with other tools

This page sets dsaf next to seven other accessibility tools on 78 pages. Every tool was run by the harness in
[../comparison/](../comparison/), on the same machine, in the same browser, on the same URLs, and scored with one
rule. The tables and the sentences with numbers are written by that harness from
[../comparison/results.json](../comparison/results.json). Read [the limits](#limits) before quoting a number.

<!-- generated:run:begin -->
Run of 2026-12-08 on darwin 27.2.0 (arm64, 10 cores, Apple M5), Node v24.20.0, Chromium 159.0.8154.6 (Playwright 1.65.1). 78 pages: 45 with a labelled defect, 33 without.
<!-- generated:run:end -->

## Summary

<!-- generated:summary:begin -->
- On all 78 pages dsaf has the highest F1, 0.871 (44 of 45 defects found, reports on 12 of 33 clean pages). Next is pa11y with 0.659 (30 found, 16 on clean pages).
- On the 26 forensic pages dsaf has the highest F1, 0.976 (20 of 21 defects found, reports on 0 of 5 clean pages). Next is pa11y with 0.429 (6 found, 1 on clean pages).
- On the 47 ACT pages dsaf has place 4 of 8 by F1, 0.800 (24 of 24 defects found, reports on 12 of 23 clean pages). First is Lighthouse (accessibility) with 0.900 (18 found, 3 on clean pages, 11 pages not scored).
- Fewest reports on the 33 clean pages: Lighthouse (accessibility) with 3. dsaf reports on 12.
<!-- generated:summary:end -->

<!-- generated:topline:begin -->
| Tool | Defects found (of 45) | Reports on clean pages (of 33) | F1 |
|---|---|---|---|
| dsaf 2026.12.4 | 44 | 12 | 0.871 |
| pa11y 10.0.0 | 30 | 16 | 0.659 |
| axe-core 4.14.1 | 25 | 7 | 0.649 |
| Lighthouse (accessibility) 13.7.0 | 19 | 3 | 0.613 |
| Siteimprove Alfa 0.121.0 | 21 | 8 | 0.568 |
| QualWeb 0.9.5 | 20 | 6 | 0.563 |
| HTML_CodeSniffer 2.5.1 | 21 | 12 | 0.538 |
| IBM accessibility-checker 4.0.35 | 24 | 23 | 0.522 |
<!-- generated:topline:end -->

The forensic pages decide the overall order. They were written around defects that need a rendered page and that
dsaf has rules for, so the first place there says what dsaf covers and the other tools do not attempt. On the ACT
pages, which test what mainstream checkers implement, dsaf finds every defect and is not first, because it reports
on more of the pages labelled clean.

## Pages and scoring

| Set | Pages | Source |
|---|---|---|
| forensic | 21 with a defect, 5 clean | [forensic/pkg2/](forensic/pkg2/), from a third-party benchmark package; labels in [forensic/labels.json](forensic/labels.json) |
| act | 24 with a defect, 23 clean | official W3C ACT rules test cases: for 12 rules, the first two `failed` and the first two `passed` cases by test case id |
| controls | 5 clean | the clean pages of [forensic/pkg1/](forensic/pkg1/) |

A page counts as reported when the tool emits at least one finding at its violation or error level that maps to a
WCAG A or AA requirement. Best-practice and advisory rules and the needs-review, cantTell, incomplete, warning and
notice levels do not count, for dsaf as for the others. For dsaf that means Floor and Reflex findings count, Finish
findings and `needsReview` entries do not, and an axe-core rule that dsaf runs counts only when it carries a WCAG A
or AA tag. A reported page with a labelled defect is a true positive (TP), a reported clean page a false positive
(FP). The tool does not have to name the labelled defect.

The 12 ACT rules, the way each tool's output is mapped to this rule, and the exact invocations are in the
[harness README](../comparison/README.md).

## All pages

<!-- generated:overall:begin -->
| Tool | TP | FP | FN | TN | Not scored | Recall | Precision | F1 |
|---|---|---|---|---|---|---|---|---|
| dsaf 2026.12.4 | 44 | 12 | 1 | 21 | 0 | 0.978 | 0.786 | 0.871 |
| pa11y 10.0.0 | 30 | 16 | 15 | 17 | 0 | 0.667 | 0.652 | 0.659 |
| axe-core 4.14.1 | 25 | 7 | 20 | 26 | 0 | 0.556 | 0.781 | 0.649 |
| Lighthouse (accessibility) 13.7.0 | 19 | 3 | 21 | 24 | 11 | 0.475 | 0.864 | 0.613 |
| Siteimprove Alfa 0.121.0 | 21 | 8 | 24 | 25 | 0 | 0.467 | 0.724 | 0.568 |
| QualWeb 0.9.5 | 20 | 6 | 25 | 27 | 0 | 0.444 | 0.769 | 0.563 |
| HTML_CodeSniffer 2.5.1 | 21 | 12 | 24 | 20 | 1 | 0.467 | 0.636 | 0.538 |
| IBM accessibility-checker 4.0.35 | 24 | 23 | 21 | 10 | 0 | 0.533 | 0.511 | 0.522 |
<!-- generated:overall:end -->

"Not scored" counts pages on which the tool itself failed. They are left out of that tool's figures.

## Forensic pages

Keyboard traps, zoom and reflow clipping, WAI-ARIA keyboard patterns, forced colours, focus visibility and similar
defects.

<!-- generated:forensic:begin -->
| Tool | TP | FP | FN | TN | Recall | Precision | F1 |
|---|---|---|---|---|---|---|---|
| dsaf 2026.12.4 | 20 | 0 | 1 | 5 | 0.952 | 1.000 | 0.976 |
| pa11y 10.0.0 | 6 | 1 | 15 | 4 | 0.286 | 0.857 | 0.429 |
| HTML_CodeSniffer 2.5.1 | 4 | 1 | 17 | 4 | 0.190 | 0.800 | 0.308 |
| Lighthouse (accessibility) 13.7.0 | 1 | 0 | 20 | 5 | 0.048 | 1.000 | 0.091 |
| axe-core 4.14.1 | 1 | 0 | 20 | 5 | 0.048 | 1.000 | 0.091 |
| QualWeb 0.9.5 | 0 | 0 | 21 | 5 | 0.000 | n/a | 0.000 |
| IBM accessibility-checker 4.0.35 | 0 | 1 | 21 | 4 | 0.000 | 0.000 | 0.000 |
| Siteimprove Alfa 0.121.0 | 0 | 1 | 21 | 4 | 0.000 | 0.000 | 0.000 |
<!-- generated:forensic:end -->

One of the 21 defects, `f13-accent-area-budget.html`, is a visual craft defect. dsaf reports it at the Finish
tier, which this scoring leaves out.

## ACT pages

<!-- generated:act:begin -->
| Tool | TP | FP | FN | TN | Not scored | Recall | Precision | F1 |
|---|---|---|---|---|---|---|---|---|
| Lighthouse (accessibility) 13.7.0 | 18 | 3 | 1 | 14 | 11 | 0.947 | 0.857 | 0.900 |
| axe-core 4.14.1 | 24 | 7 | 0 | 16 | 0 | 1.000 | 0.774 | 0.873 |
| Siteimprove Alfa 0.121.0 | 21 | 7 | 3 | 16 | 0 | 0.875 | 0.750 | 0.808 |
| QualWeb 0.9.5 | 20 | 6 | 4 | 17 | 0 | 0.833 | 0.769 | 0.800 |
| dsaf 2026.12.4 | 24 | 12 | 0 | 11 | 0 | 1.000 | 0.667 | 0.800 |
| pa11y 10.0.0 | 24 | 14 | 0 | 9 | 0 | 1.000 | 0.632 | 0.774 |
| IBM accessibility-checker 4.0.35 | 24 | 22 | 0 | 1 | 0 | 1.000 | 0.522 | 0.686 |
| HTML_CodeSniffer 2.5.1 | 17 | 11 | 7 | 12 | 0 | 0.708 | 0.607 | 0.654 |
<!-- generated:act:end -->

dsaf runs axe-core as part of its browser checks, so its detections on this set include axe-core's. Its additional
reports on pages labelled clean come from its own rendered-page rules (forced colours, input zoom on iOS, focus
visibility and others) firing on test snippets of a few lines.

An ACT `passed` case passes the one rule it belongs to. Some of these pages have no `lang` attribute or no title,
and a tool that says so is correct but is counted here as a false positive. The notes below say how many.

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
| dsaf 2026.12.4 | 0 |  |
| pa11y 10.0.0 | 1 | `htmlcs:WCAG2AA.Principle1.Guideline1_3.1_3_5.H98` |
<!-- generated:controls:end -->

## How much the scoring rule matters

The loose variant counts a page as reported when the tool emits any finding at error or warning level, mapped to
WCAG or not. Needs-review, cantTell, incomplete and notice levels still do not count.

<!-- generated:loose:begin -->
| Tool | Strict: found | Strict: on clean | Strict F1 | Loose: found | Loose: on clean | Loose F1 |
|---|---|---|---|---|---|---|
| dsaf 2026.12.4 | 44 | 12 | 0.871 | 45 | 24 | 0.789 |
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
- QualWeb: counting failed WCAG techniques (`QW-WCAG-T*`) as well as failed ACT rules would make it report on 45 of 45 pages with a defect and 33 of 33 clean pages.
- ACT pages labelled clean on which axe-core reports `html-has-lang` or `document-title`: 6 of 23.
<!-- generated:notes:end -->

## Tools

<!-- generated:tools:begin -->
| Tool | Version | How it was run |
|---|---|---|
| dsaf | 2026.12.4 | this checkout, `dsaf runtime <url> --json --profile strict`, with axe-core 4.14.1 |
| axe-core | 4.14.1 | default rule set, `violations` only |
| pa11y | 10.0.0 | standard WCAG2AA, runners htmlcs and axe |
| HTML_CodeSniffer | 2.5.1 | standard WCAG2AA |
| IBM accessibility-checker | 4.0.35 | policy WCAG_2_2, rule archive 13July2026 |
| QualWeb | 0.9.5 | act-rules 0.8.6, wcag-techniques 0.4.9, best-practices 0.7.13 |
| Siteimprove Alfa | 0.121.0 | alfa-rules, all rules, alfa-scraper 0.84.5 |
| Lighthouse (accessibility) | 13.7.0 | CLI, `--only-categories=accessibility`, default (mobile) emulation |
<!-- generated:tools:end -->

Each tool runs with its defaults apart from the conformance level (AA). Tools that start a browser of their own
(pa11y, QualWeb, Alfa, Lighthouse) were pointed at the same Chromium binary.

## Reproduce

```sh
cd benchmarks/comparison
PUPPETEER_SKIP_DOWNLOAD=1 npm ci
npx playwright install chromium
node run.mjs                # all tools, about 21 minutes
node run.mjs --only dsaf    # one tool, merged into results.json
```

Both commands rewrite the generated parts of this page. Details are in the
[harness README](../comparison/README.md).

## Limits

- The forensic pages come from a benchmark that was commissioned to evaluate dsaf. Its author wrote them, and 20 of
  the 21 expected rules are dsaf rules. The set shows what dsaf covers; it is not a neutral sample of accessibility
  defects.
- The harness, the scoring rule, the mapping of each tool's output to that rule and the choice of the 12 ACT rules
  were all made by the dsaf project. The ACT rules were fixed before any tool was run. Another fair choice of rule
  or mapping would give other numbers; the loose column shows how far they move.
- The scoring is per page, not per defect. A tool gets credit for a page with a defect when it reports anything
  countable on it, and is charged for a clean page in the same way.
- ACT labels are per rule (see above), so false positives on the ACT set are overstated for every tool.
- ACT pages are snippets of a few lines. Results on them say little about noise on finished product pages.
- For dsaf, every Floor and Reflex finding counts, although not every dsaf rule at those tiers is tied to a WCAG
  success criterion. For the other tools, rules outside WCAG A and AA are left out.
- QualWeb is scored on its ACT rules module only, because a failed WCAG technique is not a failure of the
  criterion. HTML_CodeSniffer and pa11y errors are technique based too and do count, because those tools present
  them as errors.
- Lighthouse cannot audit a page that paints nothing, which several ACT cases do. Its figures cover fewer pages.
- The sets are small. One page moves recall on the forensic set by almost 5 points, and the forensic false-positive
  figure rests on 5 pages.
- Two full runs on one machine gave the same outcome for every tool and page. No run was made on another machine
  or operating system.

## What changed from the earlier version of this page

The earlier version took the rows of the other tools from a third-party benchmark whose harness is not in this
repository, and re-ran only dsaf. Those rows are gone. The earlier page set differed: it included pages of the W3C
Before and After Demonstration and ACT-style pages written by the benchmark author, which are not used here, so
the old and new figures cannot be compared.

The static-linter and speed sections of the earlier version were removed. They were records of that third-party
benchmark, and this harness does not re-run them. dsaf's own static results on the official ACT cases and on the
forensic cases are in the [scorecard](SCORECARD.md).
