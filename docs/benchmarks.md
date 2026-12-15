# Benchmarks & Accuracy

DSAF evaluates its detection accuracy transparently across four complementary benchmark suites included in the source repository:

1. **Browser Engine Comparison (`benchmarks/comparison/`):** Compares `dsaf runtime` against seven established accessibility tools across 78 pages in Chromium.
2. **W3C Accessibility Conformance Testing (ACT) Static Scorecard (`benchmarks/accuracy/`):** Measures the static checker (`dsaf hook check --tier all`) against all 1,195 official W3C ACT HTML test cases and 77 forensic cases.
3. **Design-system drift benchmark (`benchmarks/design-system/`):** Scores the CLI on a labelled corpus of token drift, Tailwind arbitrary values, static accessibility, DTCG token files, component adoption and DESIGN.md cases, with a CI ratchet and a comparison against other design-system tools.
4. **Offline Vibe Evals (`benchmarks/vibe-evals/`):** Benchmarks 12 paired user interface prompts (Baseline versus DSAF-Hardened) across all four Surface Modes without external language model APIs.

## 1. Empirical browser verification comparison (78 pages)

The comparison harness runs DSAF and seven other tools on the same machine, in the same Chromium binary, against identical URLs served locally:

- **21 forensic defect pages + 5 clean pages (`forensic/pkg2/`):** Rendered defects requiring real browser geometry, keyboard navigation, and theme inspection (keyboard traps, 200% zoom clipping, WAI-ARIA keyboard contracts, forced-colors failures, disabled hover paint mutations, obscured focus).
- **47 official W3C ACT Rules cases (`act`):** The first two `failed` and first two `passed` HTML cases across 12 W3C ACT rules (`24` defect pages, `23` clean pages).
- **5 clean control pages (`controls`):** Clean baseline patterns.

**Uniform scoring rule:** DSAF runs `dsaf runtime <url> --json --profile strict`. For the seven other tools (and `axe-core` findings run inside DSAF), a page counts as reported when a tool emits at least one error- or violation-level finding mapped to a WCAG Level A or AA requirement (`needsReview` and advisory/best-practice findings excluded). For DSAF's own rules, all `Floor` and `Reflex` findings count (including engineering and design-system checks beyond WCAG A or AA), while `Finish` findings and `needsReview` entries are excluded.

### Overall results (all 78 pages: 45 defect, 33 clean)

| Tool | True positives | False positives | False negatives | True negatives | Not scored | Recall | Precision | F1 |
|---|---|---|---|---|---|---|---|---|
| **DSAF (`2026.12.7`)** | **44** | 9 | 1 | 24 | 0 | **0.978** | 0.830 | **0.898** |
| pa11y 10.0.0 | 30 | 16 | 15 | 17 | 0 | 0.667 | 0.652 | 0.659 |
| axe-core 4.14.1 | 25 | 7 | 20 | 26 | 0 | 0.556 | 0.781 | 0.649 |
| Lighthouse 13.7.0 (accessibility) | 19 | 3 | 21 | 24 | 11 | 0.475 | **0.864** | 0.613 |
| Siteimprove Alfa 0.121.0 | 21 | 8 | 24 | 25 | 0 | 0.467 | 0.724 | 0.568 |
| QualWeb 0.9.5 | 20 | 6 | 25 | 27 | 0 | 0.444 | 0.769 | 0.563 |
| HTML_CodeSniffer 2.5.1 | 21 | 12 | 24 | 20 | 1 | 0.467 | 0.636 | 0.538 |
| IBM accessibility-checker 4.0.35 | 24 | 23 | 21 | 10 | 0 | 0.533 | 0.511 | 0.522 |

### Breakdown by test set

- **Forensic pages (21 defect, 5 clean):** DSAF achieves **0.976 F1** (20 of 21 defects detected, 0 false positives on the 5 clean pages). Next highest is `pa11y` at **0.429 F1** (6 detected, 1 false positive). The 1 missed forensic page (`f13-accent-area-budget.html`) is a visual craft check reported at DSAF's advisory `Finish` tier, which the strict error-level scoring rule excludes.
- **Official W3C ACT pages (24 defect, 23 clean):** DSAF finds **24 of 24 defects (1.000 recall)** and ranks **3rd of 8 by F1 (0.842)** because additional rendered-page checks (such as forced-colors boundaries and iOS input zoom thresholds) fire on minimal 3-to-5 line HTML test fragments that omit full page styling.
- **Clean control pages (5 clean):** DSAF reports **0 findings** across all 5 clean controls (`6` of `8` tools report `0` on all 5 pages; `HTML_CodeSniffer` reports `0` across `4` scored controls with `1` error; `pa11y` reports `1`).

### Important limitations

- The forensic set was authored around defects requiring rendered browser verification that DSAF specifically targets (`20` of `21` expected rules are DSAF rules), so overall rankings reflect DSAF's broader runtime scope rather than a neutral industry sample.
- W3C ACT `passed` cases test only a single rule per file and often omit `<title>` or `<html lang>`, causing strict full-page checkers to count clean single-rule snippets as false positives.
- Full methodology, strict-versus-loose sensitivity tables, and exact tool invocations are documented in [benchmarks/accuracy/COMPARISON.md](https://github.com/cyberskill-official/dsaf/blob/main/benchmarks/accuracy/COMPARISON.md) and [benchmarks/comparison/README.md](https://github.com/cyberskill-official/dsaf/blob/main/benchmarks/comparison/README.md).

## 2. Static checker W3C ACT scorecard (1,195 test cases)

In Continuous Integration (`accuracy` job in `.github/workflows/ci.yml`), DSAF enforces a strict accuracy ratchet across all 1,195 HTML test cases (`393` failed, `472` passed, `330` inapplicable) of the `w3c/wcag-act-rules` suite:

- **Mapped ACT rules (`29` rules):** `12` consistent, `11` partial, `5` inconsistent, `1` none (`0` inconsistent rules belong to the default gating profile `wcag22-aa`).
- **Default gate pass rate on clean ACT snippets:** **64.0%** (`513` of `802` non-failing pages pass cleanly; strict document-level Floor rules like `<title>` and `<html lang>` intentionally flag incomplete fragments).
- **Forensic browser runtime ratchet (`77` total cases):** **53 of 54** defect cases detected with their exact expected rule (`0` missed; `1` detected via a sibling rule), and **23 of 23** clean controls passing at both `wcag22-aa` and `strict` profiles.

## 3. Design-system drift benchmark

The suites above measure accessibility. This one measures design-system drift detection, the main thing DSAF is for. `benchmarks/design-system/` holds a labelled corpus of one-defect fixture files and clean controls, a zero-dependency runner that scores the working-tree CLI on it, and a ratchet (`run.mjs --check`, in the `accuracy` CI job) that fails when a task detects fewer defects, a detected case is missed, or a clean control starts being flagged. The rubric, the label rules and the corpus limits are in [benchmarks/design-system/README.md](https://github.com/cyberskill-official/dsaf/blob/main/benchmarks/design-system/README.md).

Tasks: T1 hard-coded color, spacing, type size, radius, z-index and `!important` in stylesheets and CSS-in-JS (28 defects, 18 clean controls); T2 Tailwind arbitrary values (7, 4); T3 static accessibility in JSX, HTML, Vue and Svelte (40, 26); T4 W3C DTCG token file validation (8, 4); T5 counting design-system component instances against raw HTML elements; T7 DESIGN.md lint (6, 1). Strict scoring counts warning-level findings and above (DSAF Floor and Reflex); loose scoring also counts notes.

### DSAF on this release line

From `benchmarks/design-system/scorecard.json`, strict scoring:

| Task | Detected | False positives on clean controls | Misses |
|---|---|---|---|
| T1 token drift | 27 of 28 | 0 of 18 | `t1-e05` (negative off-scale margin) |
| T2 Tailwind arbitrary values | 7 of 7 | 0 of 4 | none |
| T3 static accessibility | 40 of 40 | 0 of 26 | none |
| T4 DTCG token files | 8 of 8 | 0 of 4 | none |
| T5 component adoption | 9 of 9 instances, 7 of 7 raw elements | n/a | none |
| T7 DESIGN.md lint | 4 of 6 (6 of 6 loose) | 0 of 1 | `t7-d04`, `t7-d05` (section order and duplicate sections are reported as notes) |

These numbers are not a blind test. After the competitor measurement below, the developers who improved DSAF's detection were given descriptions and examples of the kinds of defect it missed (not the corpus files, clean controls or labels). The blind result is the published build's row in the next table.

### Comparison with other tools (measured 2026-12-12)

Same corpus, same scoring rule, good-faith configuration for every tool, one macOS arm64 machine. Cells give defects detected and false positives on clean controls under strict scoring. T4 clean controls are excluded here because their labels depend on the DTCG specification version (Terrazzo 2 and design-token-kit 4 reject the string value syntax they use). Contested cases are excluded. The data, with every package version, is in [competitors/results-2026-12-12.json](https://github.com/cyberskill-official/dsaf/blob/main/benchmarks/design-system/competitors/results-2026-12-12.json).

Direct competitors (tools a team could use instead of DSAF for an offline design-system audit gate in CI):

| Tool and version | T1 (28 defects, 18 clean) | T2 (7, 4) | T3 (40, 26) | T4 (8 defects) | T5 | Cold install (seconds / packages) |
|---|---|---|---|---|---|---|
| **DSAF (2026.12.5, published build, before the work on this release line)** | 19, FP 0 | 6, FP 0 | 27, FP 0 | 3 | 9 of 9 instances, 7 of 7 raw elements | 3.0 / 1 |
| Lint stack: Stylelint 18.2.0 + stylelint-declaration-strict-value 1.13.0, ESLint 9.39.5 + jsx-a11y 6.10.2 + eslint-plugin-tailwindcss 4.4.0 + @shadcn/lint 0.2.5 + eslint-plugin-design-tokens 1.6.0 + vuejs-accessibility 2.6.3 + @html-eslint 0.69.0 + eslint-plugin-svelte 3.24.1; Terrazzo 2.11.0 for T4; react-scanner 1.2.0 for T5 | 27, FP 0 | 7, FP 1 | 27, FP 1 | 6 (`tz check`) | 8 of 9 instances, no raw-element count | about 60 / about 550 |
| Axara (@axaraaudit/cli 0.13.0) | 20, FP 3 | 3, FP 1 | 27, FP 3 | not measured | not supported | 10.8 / 68 |
| design-warden 0.2.0 | 23, FP 1 | 4, FP 0 | 0 (no accessibility rules) | not supported | not measured | 14.5 / 54 |
| ds-drift 0.6.0 | 9, FP 1 | 2, FP 0 | 0 | not supported | not supported | 6.0 / 31 |
| Buoy (@buoy-design/cli 0.8.27) | 8, FP 0 (14 when info-level findings count) | 0 | 0 | not measured | 0 components found | 32.0 / 347 |

Partial-overlap tools, compared on their own task only:

| Task | Tool and version | Result |
|---|---|---|
| T3 | Biome 2.6.10 | 27 of 40, FP 2 |
| T3 | oxlint 1.97.0 | 20 of 40, FP 2 |
| T3 | html-validate 11.28.0 | 9 of 40, FP 1 |
| T4 | Style Dictionary 5.8.0 | 4 of 8, counted by build errors |
| T4 | @design-token-kit/cli 4.0.0 | rejects the whole corpus (string value syntax) |
| T7 | @google/design.md 0.5.0 (the reference DESIGN.md linter) | 6 of 6 |
| T7 | Buoy 0.8.27 | 5 of 6 |
| T7 | **DSAF (2026.12.5, published build)** | 2 of 6 strict, 4 of 6 loose |

Not measured: @lapidist/design-lint 8.0.0 (its tokens could not be loaded after five attempts), Fragments, Omlet, zeroheight, Supernova and Knapsack.

### Where DSAF trails

- T1 token drift: the lint stack detected 27 of 28 and the published DSAF build 19. This release line also detects 27, now that it reads Less files, so DSAF trails only on the blind measurement; it still misses the negative off-scale margin.
- T7 DESIGN.md lint: the reference linter found 6 of 6 and Buoy 5 of 6. The published DSAF build found 2 of 6 at warning level; this release line finds 4 of 6, because out-of-order and duplicated sections are still reported only as notes.
- T4 DTCG token files and T2 Tailwind: on the blind measurement the published DSAF build detected fewer defects than the lint stack (3 against 6 on T4, 6 against 7 on T2). This release line detects all of them, but that result is not blind.
- Speed: on the corpus, Biome and oxlint (written in Rust) finished in about 0.04 seconds against about 0.25 seconds for DSAF, and on a real repository oxlint (0.06 seconds) and Biome (0.37 seconds) were also faster than DSAF (3.5 seconds), though they check far fewer things.

The corpus has a few dozen cases per task, so a difference of one or two cases is not meaningful. The auditor wrote it after reading DSAF's documentation. These numbers compare tools on this corpus only; they are not an overall ranking.

## 4. Reproducing the benchmarks

From a clone of the repository:

```bash
# Static W3C ACT + forensic scorecard ratchets
node benchmarks/accuracy/run-act.mjs --check
node benchmarks/accuracy/run-forensic.mjs --check

# Design-system drift ratchet (a few seconds, no dependencies)
node benchmarks/design-system/run.mjs --check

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
