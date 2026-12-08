# DSAF vibe evals (`v2026.12.3`)

This benchmark compares pairs of generated UI: a Baseline output and a DSAF-Hardened output written for the same prompt. It scores both with the same DSAF engines and reports the difference. The built-in corpus has 12 pairs and covers the four Surface Modes (`Persuade`, `Operate`, `Read`, `Experience`), light and dark themes, RTL layout, IME input, and the agent states `thinking`, `streaming`, `waiting-for-approval` and `stop`.

The harness lives only in this repository. It is not part of the npm package.

## Run it

Run the built-in corpus:

```bash
node benchmarks/vibe-evals/evaluate.mjs [--json] [--out <file>] [--self-test] [--help|-h]
```

Evaluate your own paired suite:

```bash
node benchmarks/vibe-evals/evaluate.mjs --suite <dir> [--json] [--out <file>]
```

| Flag | Description |
|---|---|
| `--suite <dir>` | Evaluate an external paired corpus instead of the built-in 12-pair corpus |
| `--json` | Print JSON (`schema: "dsaf-vibe-evals/1"`) instead of Markdown |
| `--out <file>` | Write the Markdown or JSON report to `<file>` as well as to stdout |
| `--self-test` | Run the self-tests over `prompts.json`, the built-in corpus, inline snippets, external suites and the CLI flags |
| `--help`, `-h` | Print usage and exit `0` |

Exit codes:

| Code | Meaning |
|---|---|
| `0` | `summary.passed === true`: the DSAF-Hardened outputs have no Floor findings and are a strict improvement over Baseline |
| `1` | The run completed and `summary.passed` is `false` |
| `2` | Unknown flag or invalid argument |

## Evaluation rules

Every evaluation follows five rules. `evaluate.mjs` exports them as `FAIR_EVALUATOR_INVARIANTS`.

1. Both outputs of a pair answer the same prompt and the same `expectedConstraints` from [`prompts.json`](./prompts.json).
2. Both outputs are scored by the same engines (see the table below).
3. Prompts state product and engineering requirements only. They do not mention DSAF rule ids, validator internals or scorecard formulas.
4. Scoring is deterministic and runs offline in Node ESM (`node >= 20`). It needs no npm dependencies, no network access and no LLM API keys.
5. `benchmarks/` is outside the `files` list in `package.json` (`bin/`, `skill/`, `schemas/`, `README.md`, `RELEASE_NOTES.md`, `LICENSE`), so `npm pack` and the `@cyberskill/dsaf` tarball do not contain the benchmark.

The scoring engines:

| Engine | Functions used | What it scores |
|---|---|---|
| [`dsaf-hook.mjs`](../../skill/scripts/dsaf-hook.mjs) | `scanUiContent`, `checkTarget` | Floor and Reflex static rules: IME keydown composition guards, disabled `:hover` and `cursor: pointer`, naked `outline: none`, `100vw`, `transition: all`, layout transitions, hidden-at-rest `.reveal`, unmuted `<video autoplay>`, `:focus-visible`, RTL logical properties |
| [`audit-tokens.mjs`](../../skill/scripts/audit-tokens.mjs) | `scanTarget` | Hardcoded colour drift, `!important` overrides, off-grid spacing, Tailwind arbitrary and primitive drift, semantic variable orphans, Token Compliance % |
| [`audit-design-md.mjs`](../../skill/scripts/audit-design-md.mjs) | `auditDesignMd` | `DESIGN.md` Schema A/B alias validation, WCAG 2.2 AA and APCA-W3 contrast pairs, light and dark parity, state tokens, the motion, RTL and focus contracts, and 7 design-intent completeness checks |
| [`audit-craft-slop.mjs`](../../skill/scripts/audit-craft-slop.mjs) | `evaluateTypographyCraft`, `scoreAiSlop` | 13 visual and typography craft checks, and an advisory AI-slop score from 0 to 100 (including the square-callout exception on `border-accent-on-rounded`) |

## External suite layout (`--suite <dir>`)

An external suite is either one directory per case, as below, or a `suite.json` or `pairs.json` manifest.

```text
<suite-dir>/
  <case-id>/
    meta.json              # optional { surfaceMode, category, complexity, rtl, expectedConstraints }
    baseline/
      src/...              # UI / CSS / HTML / tokens files
      DESIGN.md            # optional DESIGN.md
      craft-snapshot.json  # optional runtime DOM craft/slop snapshot
    hardened/
      src/...
      DESIGN.md
      craft-snapshot.json
```

When `craft-snapshot.json` is absent, [`evaluate.mjs`](./evaluate.mjs) derives a static craft and slop snapshot from the scanned markup and stylesheets.

## Prompts (`prompts.json`)

[`prompts.json`](./prompts.json) (`dsaf-vibe-prompts/1`) defines 12 prompts:

| Surface Mode | Count | Prompt ids |
|---|---|---|
| Persuade | 3 | `persuade-pricing-hero`, `persuade-launch-showcase`, `persuade-ds-contract` |
| Operate | 4 | `operate-agent-chat` (IME Enter guard and the `thinking`, `streaming`, `waiting-for-approval` and `stop` states), `operate-data-grid`, `operate-rtl-settings` (`dir="rtl"` with logical CSS and Tailwind), `operate-command-modal` |
| Read | 3 | `read-api-docs`, `read-release-changelog`, `read-audit-dossier` |
| Experience | 2 | `experience-canvas-studio`, `experience-spatial-timeline` |

## ESM API

[`evaluate.mjs`](./evaluate.mjs) exports:

| Export | Description |
|---|---|
| `VIBE_EVALS_VERSION` | `"2026.12.3"` |
| `VIBE_EVALS_SCHEMA` | `"dsaf-vibe-evals/1"` |
| `FAIR_EVALUATOR_INVARIANTS` | The five evaluation rules, each with an `id` and a `description` |
| `loadVibePrompts(promptsPath)` | Loads and validates the prompts file (default: `prompts.json` next to the module) |
| `evaluateVibePair(pair, opts)` | Evaluates one `{ id, surfaceMode, rtl, baseline, hardened }` pair and returns the findings of each engine and the improvement deltas |
| `runVibeEvals(opts)` | Runs the built-in corpus, or the suite in `{ suiteDir }`, and returns the aggregated `dsaf-vibe-evals/1` report |
| `renderVibeMarkdown(report)` | Renders the Markdown scorecard, which compares Floor, Reflex, Finish, Craft, AI-slop, Token Compliance % and `DESIGN.md` results |
