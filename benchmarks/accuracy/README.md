# Accuracy Benchmark — DSAF (Design System Audit Framework)

This suite measures the detection accuracy of DSAF's static scanner (`dsaf hook check --tier all`) and browser verification engine (`dsaf runtime`). Results are recorded in [SCORECARD.md](SCORECARD.md) and `scorecard.json`, which the `accuracy` Continuous Integration job regenerates and checks against regression ratchets.

[COMPARISON.md](COMPARISON.md) benchmarks DSAF against seven established accessibility tools across 78 pages using the harness in [../comparison/](../comparison/).

## What is measured

1. **W3C Accessibility Conformance Testing (ACT) Rules (`run-act.mjs`):** Runs every HTML test case in the official W3C ACT test suite (`1,195` cases across `87` rules) through DSAF's static analyzer. Each mapped ACT rule ([act-map.json](act-map.json)) receives a standard ACT implementation verdict:

   | Verdict | Meaning |
   |---|---|
   | `consistent` | Every `failed` case is reported, and zero `passed` or `inapplicable` cases are reported. |
   | `partial` | Some `failed` cases are reported, and zero `passed` or `inapplicable` cases are reported. |
   | `inconsistent` | At least one `passed` or `inapplicable` case is falsely flagged. |
   | `none` | Zero cases reported. |

   The scorecard gives detections twice: at any tier, and at Floor, the only tier that blocks the default gate. Only `140` of the `393` failed cases (`29` of `87` ACT rules) have a mapped DSAF rule and are scored.

   The headline gate metric is the percentage of non-failing ACT pages (`passed` + `inapplicable`) on which the default gate exits `0`. Because ACT fixtures are minimal isolated HTML fragments, this measures gate noise on small components rather than full-page false-positive rates.

2. **Forensic cases (`run-forensic.mjs` & `run-forensic-runtime.mjs`):** Evaluates `54` labeled defect fixtures and `23` clean controls in [forensic/](forensic/) using ground truth labels in [forensic/labels.json](forensic/labels.json). Static checks mark browser-only defects as `needs-runtime` rather than misses; browser runs evaluate all `77` cases, in Chromium by default and in WebKit with `--browser webkit`. A clean control passes when the gate exits `0`.

   **This is not a blind test.** `41` of the `54` defects come from two packages that measured DSAF `0.18.0`, and the rules were later fixed against them. The notes in `labels.json` record at least `10` of the `41` where `0.18.0` did not report the expected rule in the browser (`apg-dialog`, `apg-menu`, `diacritic`, `keyboard-trap`, `rtl`, `f01`, `f03`, `f07`, `f16`, `f19`), and `3` of the `10` clean pages it wrongly reported (`reversible`, `govuk-pattern-clean`, `tailwind-dashboard-clean`; a fourth is disputed). The other `13` defects are DSAF's own self-test pages, written to be detected. The number is a regression ratchet, not an estimate of accuracy on unseen pages; for that see [../field/](../field/).

## Reproducing results

```sh
node benchmarks/accuracy/run-act.mjs                       # Regenerate the static W3C ACT section
node benchmarks/accuracy/run-forensic.mjs                  # Regenerate the static forensic section
node benchmarks/accuracy/run-act.mjs --check               # Ratchet: fail if static ACT accuracy regresses
node benchmarks/accuracy/run-forensic.mjs --check          # Ratchet: fail if static forensic accuracy regresses
node benchmarks/accuracy/run-forensic-runtime.mjs          # Browser run (requires Playwright + axe-core)
node benchmarks/accuracy/run-forensic-runtime.mjs --check  # Ratchet: fail if browser accuracy regresses
node benchmarks/accuracy/run-forensic-runtime.mjs --browser webkit [--check]  # The same in WebKit, with its own scorecard section
```

Requires **Node.js 20 or later** and `git`. The initial ACT run downloads the pinned `w3c/wcag-act-rules` commit (`~8 MB`) from GitHub into `.cache/`, and later runs use that copy. With `DSAF_OFFLINE=1` nothing is fetched and a run without that copy stops with exit code `2`; pass `--act-dir <path>` to use an existing local checkout.

`--check` compares case by case with `scorecard.json` and exits `1` when a defect that was detected no longer is (at any tier, or at Floor), a clean case is newly reported, or a clean page is newly blocked, even when another case improved and the totals are the same. It also fails on worse totals.

## Rule mapping

`dsaf/a11y-<name>` rules map via their matching `axe-core` 4.14.1 rule and its official `actIds`. Rules lacking a direct `axe-core` namesake map by semantic equivalence. Mappings were locked prior to scoring by the benchmark author; unmapped ACT rules are excluded from scoring.

## Sources and licenses

- **W3C ACT test cases:** W3C ACT Task Force, repository `w3c/wcag-act-rules`, commit `aa98c8d1c58fccf910f82b58de4b0f64b793ea4d`, copyright W3C under the [W3C Document License](https://www.w3.org/copyright/document-license/). Downloaded at runtime and not redistributed in this repository.
- **Forensic fixtures (`pkg1/`, `pkg2/`):** Copied unchanged from two third-party benchmark packages evaluating DSAF `0.18.0` (`pkg1`: `20` defect cases, `5` clean pages; `pkg2`: `21` defect cases, `5` clean pages), with adjudication notes documented per case in `labels.json`.
- **Self-test fixtures (`forensic/dsaf/`):** `13` paired defect and clean pages maintained in-repo to verify coverage of runtime rules exercised by `audit-runtime.mjs --self-test`, including optional `runtimeArgs` (such as `--zero-js`) and `runtimeBaseline` screenshot comparisons.
