# Design-system drift benchmark

This suite measures what DSAF is for: finding drift from a design system in a web repository. It runs the working-tree CLI on a labelled corpus of small fixtures, scores every case against its label and records the result in [SCORECARD.md](SCORECARD.md) and `scorecard.json`. CI runs it as a ratchet, so a change that makes detection worse fails the build.

The accessibility suites in [../accuracy/](../accuracy/) and [../comparison/](../comparison/) measure accessibility checks only. This one covers token drift, Tailwind arbitrary values, DTCG token files, component adoption and DESIGN.md, plus a static accessibility task so the numbers can be read next to linters that only do accessibility.

## What is measured

| Task | Corpus | What a defect is | DSAF command |
|---|---|---|---|
| T1 CSS token drift | `corpus/t1-css/`, `corpus/t1-css-ext/` | A hard-coded color, off-scale spacing, type size, radius or z-index, or `!important`, in CSS, SCSS, Less, CSS modules, styled-components, Emotion, MUI `sx`, JSX inline styles, Vue and Svelte style blocks | `dsaf check .` |
| T2 Tailwind arbitrary values | `corpus/t2-tailwind/` | `bg-[#hex]`, `p-[13px]` and similar in class strings, `cn()` calls, template literals and Vue templates | `dsaf check .` |
| T3 Static accessibility | `corpus/t3-a11y/`, `corpus/t3-a11y-ext/` | One accessibility defect per file in JSX, HTML, Vue or Svelte | `dsaf check .` |
| T4 DTCG token files | `corpus/t4-dtcg/<id>/tokens.json` | A broken or circular alias, an invalid value, a type mismatch, a failing contrast pair, a missing `$type`, legacy keys without `$` | `dsaf check .` in each fixture directory |
| T5 Component adoption | `corpus/t5-adoption/` | Not a defect task: count design-system component instances and raw HTML elements | `dsaf adoption . --json` |
| T7 DESIGN.md lint | `corpus/t7-designmd/<id>/DESIGN.md` | A broken reference, low contrast, no primary color, sections out of order, a duplicated section, an unknown key | `dsaf design-md DESIGN.md --json` |

There is no T6: runtime accessibility in a browser is covered by [../comparison/](../comparison/).

Each defect file carries exactly one labelled defect. Clean controls contain nothing of the task's kinds, and several of them are traps: a hex value in a comment, an id selector such as `#fab`, a data URI, `color-mix()` over tokens, hex-like strings in non-style TypeScript. The labels are in [corpus/labels.json](corpus/labels.json): one entry per case with `id`, `task`, `set` (`core`, or `ext` for the extension sets), `kind` (`defect` or `clean`), `category`, `file`, the expected `line` where it applies, `contested` and a note. The T5 ground truth, counted by hand, is in `t5truth`.

## Scoring rubric

The rubric was fixed before any tool was run on the corpus. In short:

- The unit is a case (one file, or one fixture directory for T4 and T7).
- Strict scoring counts findings at warning level and above: DSAF Floor and Reflex, linter `error` and `warning`. Loose scoring also counts notes (DSAF Finish, linter `info`).
- A defect case is detected when at least one counted finding on that file belongs to the labelled family. A clean control is a false positive when it gets any counted finding of the task's families.
- Families come from words in the rule id, never from results: for example `color`, `hex` or `shadow` is the color family, `spacing`, `radius` or `z-index` is the dimension family, `a11y` or `aria` is accessibility, `arbitrary` is Tailwind. The map is in [lib.mjs](lib.mjs) and applies to every tool the same way.
- "Located" means a detected case also has a finding within 2 lines of the labelled line.
- Contested cases (file names starting with `x`) are labels that design-system teams disagree on, for example an on-scale literal `padding: 16px` or a `var(--x, #333)` fallback. They are reported but never scored.
- A file format a tool cannot read counts as a miss. DSAF's skipped files are listed per task in the scorecard.
- T5 count accuracy is 1 minus the mean relative error over the per-component design-system counts and the per-tag raw HTML counts in the truth (10 counts). A count the tool does not report is an error of 1.
- Every tool is scored in its good-faith configuration: the best setup its own documentation describes for the task. DSAF runs with no configuration at all.

## Running it

```sh
node benchmarks/design-system/run.mjs            # print the per-task summary, write nothing
node benchmarks/design-system/run.mjs --write    # rewrite scorecard.json and SCORECARD.md
node benchmarks/design-system/run.mjs --check    # ratchet against the committed scorecard.json
node benchmarks/design-system/run.mjs --json     # print the scorecard JSON
```

Requires Node.js 20 or later and nothing else. The runner copies the corpus to a temporary directory and runs `bin/dsaf.mjs` from this working tree there, so repository configuration and path filters do not affect the result. A full run takes a few seconds.

`--check` exits 1 when, compared with the committed `scorecard.json`, any task detects fewer defects under strict scoring, a case the scorecard lists as detected is now missed, a clean control the scorecard does not list as a false positive is now flagged, or T5 count accuracy drops. When the result is different but not worse, it exits 0 and prints the cases that changed with the refresh command. `--baseline <file>` compares against another scorecard file instead.

The scorecard holds no timestamp beyond the date of the run and no machine-specific data, and case lists are sorted, so a refresh is a small diff.

## Competitor runs

[competitors/results-2026-12-12.json](competitors/results-2026-12-12.json) holds the numbers measured on 2026-12-12 for DSAF's published build at that date and for the other tools, with versions. [docs/benchmarks.md](../../docs/benchmarks.md) publishes them. To reproduce the linter part, install the pinned versions in a directory of your choice, one npm prefix per tool, and point the runner at it:

```sh
TOOLS=/path/to/bench-tools
npm install --prefix "$TOOLS/stylelint" stylelint@18.2.0 stylelint-declaration-strict-value@1.13.0 postcss-html@2.0.1 postcss-scss@4.0.9 postcss-less@8.1.0 postcss-styled-syntax@0.7.4
npm install --prefix "$TOOLS/eslint" eslint@9.39.5 eslint-plugin-jsx-a11y@6.10.2 typescript-eslint@8.75.0 typescript@5.9.3 eslint-plugin-tailwindcss@4.4.0 tailwindcss@4.3.5 eslint-plugin-vuejs-accessibility@2.6.3 vue-eslint-parser@10.5.1 @html-eslint/eslint-plugin@0.69.0 @html-eslint/parser@0.69.0 eslint-plugin-svelte@3.24.1 svelte@5.60.2 @shadcn/lint@0.2.5 eslint-plugin-design-tokens@1.6.0
npm install --prefix "$TOOLS/biome" @biomejs/biome@2.6.10
npm install --prefix "$TOOLS/oxlint" oxlint@1.97.0
npm install --prefix "$TOOLS/htmlvalidate" html-validate@11.28.0 html-validate-vue@9.3.1
node benchmarks/design-system/competitors/run-competitors.mjs --tools-dir "$TOOLS"
```

The runner never installs anything and is not part of CI. A tool that is not installed is reported as skipped with its install command, and a version that differs from the pinned one is reported as a note. The configs it uses are in [competitors/configs/](competitors/configs/); the shared token files that some of them read are in [competitors/tokens/](competitors/tokens/).

The direct design-system competitors (Axara `@axaraaudit/cli@0.13.0`, `ds-drift@0.6.0`, `design-warden@0.2.0`, Buoy `@buoy-design/cli@0.8.27`) need project setup of their own: `configs/ds-drift.config.ts`, `configs/design-warden.policy.json` and `configs/buoy.yaml` are the configurations that were used, written for a project root that holds `corpus/` with the token files at `corpus/_tokens/`. Run each tool on such a copy, save its JSON report as `axara.json`, `dsdrift.json`, `designwarden.json` or `buoy.json` in one directory and pass it with `--raw-dir <dir>`; the runner normalizes and scores those reports with the same rubric. The exact command lines of the 2026-12-12 run for these four tools, and for Terrazzo (T4), react-scanner (T5, `configs/react-scanner.config.js`) and the DESIGN.md reference linter (T7), were not kept, so the runner does not drive them. The normalizers were checked against the saved 2026-12-12 reports and reproduce the published numbers.

## Adding a case

1. Add one file per case under the task directory. Name defects `dNN-...` (or `eNN-...` in an extension set), clean controls `cNN-...` (or `ecNN-...`), contested cases `xNN-...`.
2. A defect file contains exactly one defect of one labelled category and nothing else a tool could flag in that task. A clean control contains nothing of the task's kinds; make it a realistic near miss where you can.
3. Add the entry to `corpus/labels.json` with the line of the defect. Write the label from the specification or the design-system convention, before running any tool on the file.
4. If reasonable teams would label the case differently, mark it `"contested": true`. It is then reported but not scored.
5. Run `node benchmarks/design-system/run.mjs --write` and commit the corpus file, `labels.json`, `scorecard.json` and `SCORECARD.md` together. If DSAF misses the new case, it is a recorded miss, which is the point.

Do not change a label to match a tool's output. If a label turns out to be wrong, say why in the commit message.

## Limits and bias

- The auditor wrote the corpus after reading DSAF's documentation. To counter that, defect kinds were taken from the union of the rule lists of all tools compared, including kinds DSAF had no rule for at the time (type size, z-index and radius literals). After DSAF's first run, and before any competitor ran, two extension sets were added to check for selection bias: T3 ext (16 defects, 6 clean) from the rule lists of jsx-a11y, axe-core and Biome, and T1 ext (8 defects, 6 clean) with Less, object-style CSS-in-JS, `rem` values, a CSS module, an SVG asset and Markdown.
- The corpus is small: a few dozen cases per task. A difference of one or two cases, or an F1 difference below about 0.1, is not meaningful.
- One machine, one operating system (macOS arm64).
- The T4 clean controls use the string value syntax for colors and dimensions that Terrazzo 2 and design-token-kit 4 reject (they follow the DTCG 2025.10 object syntax). Whether those files are clean depends on the specification version, so T4 false positives are left out of the cross-tool comparison. DSAF's own T4 false positives are still in its scorecard and ratchet.
- After the 2026-12-12 measurement, the developers who improved DSAF on the branch that added this benchmark were given descriptions and examples of the kinds of defect DSAF missed. They were not given the corpus files, the clean controls or the labels. DSAF's numbers in `scorecard.json` after that work are therefore not a blind test; the 2026-12-12 numbers for the published build are.
- The competitor numbers are for the versions and configurations listed, on this corpus, on that date. They do not rank tools overall.

## Files

- `run.mjs`: the DSAF runner and ratchet.
- `lib.mjs`: labels, the rule-family map and the scorer, shared with the competitor runner.
- `corpus/`: the fixtures and `labels.json`.
- `scorecard.json`, `SCORECARD.md`: generated by `run.mjs --write`.
- `competitors/run-competitors.mjs`, `competitors/normalize.mjs`, `competitors/configs/`, `competitors/tokens/`: the competitor harness.
- `competitors/results-2026-12-12.json`: the measured competitor numbers.
