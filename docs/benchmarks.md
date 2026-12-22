# Benchmarks & Accuracy

Four benchmark suites in the source repository measure what DSAF detects:

1. **Browser Engine Comparison (`benchmarks/comparison/`):** Compares `dsaf runtime` against seven established accessibility tools across 78 pages in Chromium.
2. **W3C Accessibility Conformance Testing (ACT) Static Scorecard (`benchmarks/accuracy/`):** Measures the static checker (`dsaf hook check --tier all`) against all 1,195 official W3C ACT HTML test cases, plus the 6 forensic defects that need no browser and 23 clean pages. The browser verifier runs on all 77 forensic cases.
3. **Design-system drift benchmark (`benchmarks/design-system/`):** Scores the CLI on a labelled corpus of token drift, Tailwind arbitrary values, static accessibility, DTCG token files, component adoption and DESIGN.md cases, with a CI ratchet and a comparison against other design-system tools.
4. **Field precision (`benchmarks/field/`):** Runs the static checker on five public open-source apps (React, Vue, Angular, Svelte) and scores each Floor finding against a hand-made verdict.

`benchmarks/vibe-evals/` is not a detection benchmark. It holds 12 pairs of example interfaces ("Baseline" and "DSAF-Hardened"), and both sides of every pair were written in this repository, so a higher score for the second side shows that the analyzers respond to the difference and nothing about generated or real interfaces.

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

- **The forensic pages are not a blind test.** They come from two third-party benchmark packages that measured DSAF `0.18.0`, and DSAF's rules were later fixed against these same pages. The per-case notes in [labels.json](https://github.com/cyberskill-official/dsaf/blob/main/benchmarks/accuracy/forensic/labels.json) show that `0.18.0` did not report the expected rule on at least 5 of the 21 defect pages (`f01`, `f03`, `f07`, `f16`, `f19`) and wrongly reported at least 2 of the 5 clean ones, so the blind result was at most 16 of 21, against 20 of 21 now. No complete blind run was kept, so no exact blind score can be given. The other tools were not tuned to these pages.
- The forensic set was authored around defects requiring rendered browser verification that DSAF specifically targets (`20` of `21` expected rules are DSAF rules), so overall rankings reflect DSAF's broader runtime scope rather than a neutral industry sample.
- W3C ACT `passed` cases test only a single rule per file and often omit `<title>` or `<html lang>`, causing strict full-page checkers to count clean single-rule snippets as false positives.
- Full methodology, strict-versus-loose sensitivity tables, and exact tool invocations are documented in [benchmarks/accuracy/COMPARISON.md](https://github.com/cyberskill-official/dsaf/blob/main/benchmarks/accuracy/COMPARISON.md) and [benchmarks/comparison/README.md](https://github.com/cyberskill-official/dsaf/blob/main/benchmarks/comparison/README.md).

## 2. Static checker W3C ACT scorecard (1,195 test cases)

In Continuous Integration (`accuracy` job in `.github/workflows/ci.yml`), DSAF enforces a strict accuracy ratchet across all 1,195 HTML test cases (`393` failed, `472` passed, `330` inapplicable) of the `w3c/wcag-act-rules` suite:

- **What is scored:** only `140` of the `393` failed cases belong to an ACT rule with a mapped DSAF rule (`29` of `87` ACT rules). The other `253` are not scored, so these figures say nothing about them.
- **Detection:** of those `140`, a mapped rule reports `110` at any tier (`--tier all`) and `67` at Floor, the only tier that blocks the default gate. `9` of `265` clean cases of the same ACT rules are wrongly reported by a mapped rule, none of them at Floor.
- **Mapped ACT rules (`29` rules):** `12` consistent, `11` partial, `5` inconsistent, `1` none (`0` inconsistent rules belong to the default gating profile `wcag22-aa`).
- **Default gate pass rate on clean ACT snippets:** **64.0%** (`513` of `802` non-failing pages pass cleanly; strict document-level Floor rules like `<title>` and `<html lang>` intentionally flag incomplete fragments).
- **Forensic cases without a browser:** the static checker finds `4` of the `6` forensic defects that belong to one of its rules, and passes `23` of `23` clean controls. The other `48` defects need a browser and are not scored here.

The ratchets compare case by case: a defect that is no longer detected or a clean page that is newly reported fails the check even when another case improved and the totals are the same.

### Forensic browser ratchet (`runtime-playwright` job)

`run-forensic-runtime.mjs --check` runs `dsaf runtime` on all `77` forensic cases (`54` defects, `23` clean) in the `runtime-playwright` job.

| Engine | Defects detected with the expected rule | Detected by another rule only | Missed | Clean controls passing (`wcag22-aa` and `strict`) |
|---|---|---|---|---|
| Chromium | 53 of 54 | 1 | 0 | 23 of 23 |
| WebKit | 52 of 54 | 1 | 1 (`f17-disabled-hover-mutation`, reported as untested) | 23 of 23 |

WebKit was measured on macOS with `--browser webkit`; no benchmark runs in Firefox.

This is a regression check, not an accuracy estimate for pages DSAF has not seen. `13` of the `54` defects are DSAF's own self-test pages, written to be detected. The other `41` come from the two packages described in section 1 and are **not a blind test**: the label notes record at least `10` of them where DSAF `0.18.0` did not report the expected rule in the browser, and `3` of the `10` clean pages of those packages that it wrongly reported.

## 3. Design-system drift benchmark

The suites above measure accessibility. This one measures design-system drift detection, the main thing DSAF is for. `benchmarks/design-system/` holds a labelled corpus of one-defect fixture files and clean controls, a zero-dependency runner that scores the working-tree CLI on it, and a ratchet (`run.mjs --check`, in the `accuracy` CI job) that fails when a task detects fewer defects, a detected case is missed, or a clean control starts being flagged. The rubric, the label rules and the corpus limits are in [benchmarks/design-system/README.md](https://github.com/cyberskill-official/dsaf/blob/main/benchmarks/design-system/README.md).

Tasks: T1 hard-coded color, spacing, type size, radius, z-index and `!important` in stylesheets and CSS-in-JS (28 defects, 18 clean controls); T2 Tailwind arbitrary values (7, 4); T3 static accessibility in JSX, HTML, Vue and Svelte (40, 26); T4 W3C DTCG token file validation (8, 5); T5 counting design-system component instances against raw HTML elements; T7 DESIGN.md lint (6, 1). Strict scoring counts warning-level findings and above (DSAF Floor and Reflex); loose scoring also counts notes.

### DSAF on this release line

From `benchmarks/design-system/scorecard.json`, strict scoring:

| Task | Detected | False positives on clean controls | Misses |
|---|---|---|---|
| T1 token drift | 27 of 28 | 0 of 18 | `t1-e05` (negative off-scale margin) |
| T2 Tailwind arbitrary values | 7 of 7 | 0 of 4 | none |
| T3 static accessibility | 40 of 40 | 0 of 26 | none |
| T4 DTCG token files | 8 of 8 | 0 of 5 (1 of 5 loose) | none; the loose one is a `dsaf/dtcg-contrast-possible` note on `t4-c05` |
| T5 component adoption | 9 of 9 instances, 7 of 7 raw elements | n/a | none |
| T7 DESIGN.md lint | 4 of 6 (6 of 6 loose) | 0 of 1 | `t7-d04`, `t7-d05` (section order and duplicate sections are reported as notes) |

These numbers are not a blind test. After the competitor measurement below, the developers who improved DSAF's detection were given descriptions and examples of the kinds of defect it missed (not the corpus files, clean controls or labels). The blind result is the published build's row in the next table.

### Comparison with other tools (measured 2026-12-12)

Same corpus, same scoring rule, good-faith configuration for every tool, one macOS arm64 machine. Cells give defects detected and false positives on clean controls under strict scoring. T4 clean controls are excluded here because their labels depend on the DTCG specification version (Terrazzo 2 and design-token-kit 4 reject the string value syntax they use). Contested cases are excluded. The data, with every package version, is in [competitors/results-2026-12-12.json](https://github.com/cyberskill-official/dsaf/blob/main/benchmarks/design-system/competitors/results-2026-12-12.json).

**Rows and cells marked † are not reproducible.** Only their totals were kept: the exact command lines and the tools' own reports from that day are not in the repository, so nobody outside can check them case by case. Treat them as our statement, not as evidence. The unmarked rows for other tools can be run again with [the competitor runner](https://github.com/cyberskill-official/dsaf/blob/main/benchmarks/design-system/README.md#competitor-runs), which has their commands and configurations. Cold-install times are one measurement on one machine.

Direct competitors (tools a team could use instead of DSAF for an offline design-system audit gate in CI):

| Tool and version | T1 (28 defects, 18 clean) | T2 (7, 4) | T3 (40, 26) | T4 (8 defects) | T5 | Cold install (seconds / packages) |
|---|---|---|---|---|---|---|
| **DSAF (2026.12.5, published build, before the work on this release line)** | 19, FP 0 | 6, FP 0 | 27, FP 0 | 3 | 9 of 9 instances, 7 of 7 raw elements | 3.0 / 1 |
| Lint stack: Stylelint 18.2.0 + stylelint-declaration-strict-value 1.13.0, ESLint 9.39.5 + jsx-a11y 6.10.2 + eslint-plugin-tailwindcss 4.4.0 + @shadcn/lint 0.2.5 + eslint-plugin-design-tokens 1.6.0 + vuejs-accessibility 2.6.3 + @html-eslint 0.69.0 + eslint-plugin-svelte 3.24.1; Terrazzo 2.11.0 for T4; react-scanner 1.2.0 for T5 | 27, FP 0 | 7, FP 1 | 27, FP 1 | 6 (`tz check`) † | 8 of 9 instances, no raw-element count † | about 60 / about 550 |
| Axara (@axaraaudit/cli 0.13.0) † | 20, FP 3 | 3, FP 1 | 27, FP 3 | not measured | not supported | 10.8 / 68 |
| design-warden 0.2.0 † | 23, FP 1 | 4, FP 0 | 0 (no accessibility rules) | not supported | not measured | 14.5 / 54 |
| ds-drift 0.6.0 † | 9, FP 1 | 2, FP 0 | 0 | not supported | not supported | 6.0 / 31 |
| Buoy (@buoy-design/cli 0.8.27) † | 8, FP 0 (14 when info-level findings count) | 0 | 0 | not measured | 0 components found | 32.0 / 347 |

Partial-overlap tools, compared on their own task only:

| Task | Tool and version | Result |
|---|---|---|
| T3 | Biome 2.6.10 | 27 of 40, FP 2 |
| T3 | oxlint 1.97.0 | 20 of 40, FP 2 |
| T3 | html-validate 11.28.0 | 9 of 40, FP 1 |
| T4 | Style Dictionary 5.8.0 † | 4 of 8, counted by build errors |
| T4 | @design-token-kit/cli 4.0.0 † | rejects the whole corpus (string value syntax) |
| T7 | @google/design.md 0.5.0 (the reference DESIGN.md linter) † | 6 of 6 |
| T7 | Buoy 0.8.27 † | 5 of 6 |
| T7 | **DSAF (2026.12.5, published build)** | 2 of 6 strict, 4 of 6 loose |

Not measured: @lapidist/design-lint 8.0.0 (its tokens could not be loaded after five attempts), Fragments, Omlet, zeroheight, Supernova and Knapsack.

### Where DSAF trails

- T1 token drift: the lint stack detected 27 of 28 and the published DSAF build 19. This release line also detects 27, now that it reads Less files, so DSAF trails only on the blind measurement; it still misses the negative off-scale margin.
- T7 DESIGN.md lint: the reference linter found 6 of 6 and Buoy 5 of 6. The published DSAF build found 2 of 6 at warning level; this release line finds 4 of 6, because out-of-order and duplicated sections are still reported only as notes.
- T4 DTCG token files and T2 Tailwind: on the blind measurement the published DSAF build detected fewer defects than the lint stack (3 against 6 on T4, 6 against 7 on T2). This release line detects all of them, but that result is not blind.
- Speed: on the corpus, Biome and oxlint (written in Rust) finished in about 0.04 seconds against about 0.25 seconds for DSAF, and on a real repository oxlint (0.06 seconds) and Biome (0.37 seconds) were also faster than DSAF (3.5 seconds), though they check far fewer things.

The corpus has a few dozen cases per task, so a difference of one or two cases is not meaningful. The auditor wrote it after reading DSAF's documentation. These numbers compare tools on this corpus only; they are not an overall ranking.

## 4. Field precision on open-source apps

The suites above use pages written for tests. `benchmarks/field/` runs `dsaf hook check` on five public MIT-licensed apps at pinned commits (four RealWorld implementations in React, Vue, Angular and Svelte, and the Vue app Ping CRM) and asks how often a Floor finding, the tier that blocks the gate, is right. The repositories are fetched on demand and not copied into this one.

In the run of 2026-12-22 DSAF reported 31 Floor findings: 29 of the 30 that could be judged were right (**96.7%**), 1 was a false positive and 1 was left undecided. The false positive comes from `dsaf/a11y-click-events-have-key-events` (5 of 6 right): a wrapper around slotted content that DSAF cannot see. The first run gave 87.5% (28 of 32); three of its four false positives were then fixed, so this number is not a blind result either. The current numbers per rule, with every false positive and the reason, are in [benchmarks/field/SCORECARD.md](https://github.com/cyberskill-official/dsaf/blob/main/benchmarks/field/SCORECARD.md).

These numbers have clear limits. The verdicts were made by the maintainers' own tooling, which read the source at each finding and knew which rule had fired: they are neither blind nor independent. The sample is small, four of the five apps implement the same design, and only findings are judged, so nothing is said about defects DSAF misses. The verdict and reason for every finding are in [labels.json](https://github.com/cyberskill-official/dsaf/blob/main/benchmarks/field/labels.json), and the full list of limits is in [benchmarks/field/README.md](https://github.com/cyberskill-official/dsaf/blob/main/benchmarks/field/README.md).

## 5. Reproducing the benchmarks

From a clone of the repository:

```bash
# Static W3C ACT + forensic scorecard ratchets (the ACT run fetches about 8 MB of test cases from GitHub on the first run)
node benchmarks/accuracy/run-act.mjs --check
node benchmarks/accuracy/run-forensic.mjs --check

# Design-system drift ratchet (a few seconds, no dependencies)
node benchmarks/design-system/run.mjs --check

# Browser runtime forensic ratchet (requires Playwright and axe-core)
node benchmarks/accuracy/run-forensic-runtime.mjs --check
node benchmarks/accuracy/run-forensic-runtime.mjs --browser webkit --check

# Field precision ratchet (fetches about 2 MB of open-source code on the first run)
node benchmarks/field/run.mjs --check

# With DSAF_OFFLINE=1 the ACT and field runners never fetch: they use their cached copy, or stop if there is none

# Full 8-tool comparison harness (~21 minutes)
cd benchmarks/comparison
PUPPETEER_SKIP_DOWNLOAD=1 npm ci
npx playwright install chromium
node run.mjs

# Vibe evals: 12 example pairs written in this repository (not a detection benchmark)
node benchmarks/vibe-evals/evaluate.mjs --self-test
```
