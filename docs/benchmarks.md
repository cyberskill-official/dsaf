# Benchmarks & Accuracy

DSAF evaluates its detection accuracy transparently across three complementary benchmark suites included in the source repository:

1. **Browser Engine Comparison (`benchmarks/comparison/`):** Compares `dsaf runtime` against seven established accessibility tools across 78 pages in Chromium.
2. **W3C Accessibility Conformance Testing (ACT) Static Scorecard (`benchmarks/accuracy/`):** Measures the static checker (`dsaf hook check --tier all`) against all 1,195 official W3C ACT HTML test cases and 77 forensic cases.
3. **Offline Vibe Evals (`benchmarks/vibe-evals/`):** Benchmarks 12 paired user interface prompts (Baseline versus DSAF-Hardened) across all four Surface Modes without external language model APIs.

## 1. Empirical browser verification comparison (78 pages)

The comparison harness runs DSAF and seven other tools on the same machine, in the same Chromium binary, against identical URLs served locally:

- **21 forensic defect pages + 5 clean pages (`forensic/pkg2/`):** Rendered defects requiring real browser geometry, keyboard navigation, and theme inspection (keyboard traps, 200% zoom clipping, WAI-ARIA keyboard contracts, forced-colors failures, disabled hover paint mutations, obscured focus).
- **47 official W3C ACT Rules cases (`act`):** The first two `failed` and first two `passed` HTML cases across 12 W3C ACT rules (`24` defect pages, `23` clean pages).
- **5 clean control pages (`controls`):** Clean baseline patterns.

**Uniform scoring rule:** DSAF runs `dsaf runtime <url> --json --profile strict`. For the seven other tools (and `axe-core` findings run inside DSAF), a page counts as reported when a tool emits at least one error- or violation-level finding mapped to a WCAG Level A or AA requirement (`needsReview` and advisory/best-practice findings excluded). For DSAF's own rules, all `Floor` and `Reflex` findings count (including engineering and design-system checks beyond WCAG A or AA), while `Finish` findings and `needsReview` entries are excluded.

### Overall results (all 78 pages: 45 defect, 33 clean)

| Tool | True positives | False positives | False negatives | True negatives | Not scored | Recall | Precision | F1 |
|---|---|---|---|---|---|---|---|---|
| **DSAF (`2026.12.4`)** | **44** | 12 | 1 | 21 | 0 | **0.978** | 0.786 | **0.871** |
| pa11y 10.0.0 | 30 | 16 | 15 | 17 | 0 | 0.667 | 0.652 | 0.659 |
| axe-core 4.14.1 | 25 | 7 | 20 | 26 | 0 | 0.556 | 0.781 | 0.649 |
| Lighthouse 13.7.0 (accessibility) | 19 | 3 | 21 | 24 | 11 | 0.475 | **0.864** | 0.613 |
| Siteimprove Alfa 0.121.0 | 21 | 8 | 24 | 25 | 0 | 0.467 | 0.724 | 0.568 |
| QualWeb 0.9.5 | 20 | 6 | 25 | 27 | 0 | 0.444 | 0.769 | 0.563 |
| HTML_CodeSniffer 2.5.1 | 21 | 12 | 24 | 20 | 1 | 0.467 | 0.636 | 0.538 |
| IBM accessibility-checker 4.0.35 | 24 | 23 | 21 | 10 | 0 | 0.533 | 0.511 | 0.522 |

### Breakdown by test set

- **Forensic pages (21 defect, 5 clean):** DSAF achieves **0.976 F1** (20 of 21 defects detected, 0 false positives on the 5 clean pages). Next highest is `pa11y` at **0.429 F1** (6 detected, 1 false positive). The 1 missed forensic page (`f13-accent-area-budget.html`) is a visual craft check reported at DSAF's advisory `Finish` tier, which the strict error-level scoring rule excludes.
- **Official W3C ACT pages (24 defect, 23 clean):** DSAF finds **24 of 24 defects (1.000 recall)** and ranks **4th of 8 by F1 (0.800)** because additional rendered-page checks (such as forced-colors boundaries and iOS input zoom thresholds) fire on minimal 3-to-5 line HTML test fragments that omit full page styling.
- **Clean control pages (5 clean):** DSAF reports **0 findings** across all 5 clean controls (`6` of `8` tools report `0` on all 5 pages; `HTML_CodeSniffer` reports `0` across `4` scored controls with `1` error; `pa11y` reports `1`).

### Important limitations

- The forensic set was authored around defects requiring rendered browser verification that DSAF specifically targets (`20` of `21` expected rules are DSAF rules), so overall rankings reflect DSAF's broader runtime scope rather than a neutral industry sample.
- W3C ACT `passed` cases test only a single rule per file and often omit `<title>` or `<html lang>`, causing strict full-page checkers to count clean single-rule snippets as false positives.
- Full methodology, strict-versus-loose sensitivity tables, and exact tool invocations are documented in [benchmarks/accuracy/COMPARISON.md](https://github.com/cyberskill-official/dsaf/blob/main/benchmarks/accuracy/COMPARISON.md) and [benchmarks/comparison/README.md](https://github.com/cyberskill-official/dsaf/blob/main/benchmarks/comparison/README.md).

## 2. Static checker W3C ACT scorecard (1,195 test cases)

In Continuous Integration (`accuracy` job in `.github/workflows/ci.yml`), DSAF enforces a strict accuracy ratchet across all 1,195 HTML test cases (`393` failed, `472` passed, `330` inapplicable) of the `w3c/wcag-act-rules` suite:

- **Mapped ACT rules (`22` rules):** `7` consistent, `9` partial, `5` inconsistent, `1` none (`0` inconsistent rules belong to the default gating profile `wcag22-aa`).
- **Default gate pass rate on clean ACT snippets:** **64.0%** (`513` of `802` non-failing pages pass cleanly; strict document-level rules like `<main>` landmark, `<title>`, and `<html lang>` intentionally flag incomplete fragments).
- **Forensic browser runtime ratchet (`77` total cases):** **53 of 54** defect cases detected with their exact expected rule (`0` missed; `1` detected via a sibling rule), and **23 of 23** clean controls passing at both `wcag22-aa` and `strict` profiles.

## 3. Reproducing the benchmarks

From a clone of the repository:

```bash
# Static W3C ACT + forensic scorecard ratchets
node benchmarks/accuracy/run-act.mjs --check
node benchmarks/accuracy/run-forensic.mjs --check

# Browser runtime forensic ratchet (requires Playwright and axe-core)
node benchmarks/accuracy/run-forensic-runtime.mjs --check

# Full 8-tool comparison harness (~21 minutes)
cd benchmarks/comparison
PUPPETEER_SKIP_DOWNLOAD=1 npm ci
npx playwright install chromium
node run.mjs

# Offline Vibe Evals (12 paired Surface Mode prompts)
node benchmarks/vibe-evals/evaluate.mjs --self-test
```
