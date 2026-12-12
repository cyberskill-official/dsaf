# DSAF Vibe Evals

Offline paired prompt benchmark for **DSAF (Design System Audit Framework)**. Evaluates pairs of generated user interface implementations — a **Baseline** output versus a **DSAF-Hardened** output answering the exact same prompt — using DSAF's deterministic analyzers. The built-in corpus contains `12` pairs spanning all four Surface Modes (`Persuade`, `Operate`, `Read`, `Experience`), light and dark themes, right-to-left (`RTL`) layouts, Input Method Editor (`IME`) composition handling, and autonomous AI agent lifecycle states (`thinking`, `streaming`, `waiting-for-approval`, `stop`).

This benchmark lives exclusively in the source repository and is excluded from the published npm package.

## Usage

Run the built-in 12-pair corpus:

```bash
node benchmarks/vibe-evals/evaluate.mjs [--json] [--out <file>] [--self-test] [--help|-h]
```

Evaluate a custom external corpus:

```bash
node benchmarks/vibe-evals/evaluate.mjs --suite <directory> [--json] [--out <file>]
```

| Flag | Description |
|---|---|
| `--suite <directory>` | Evaluates an external paired suite instead of the built-in 12-pair corpus. |
| `--json` | Outputs structured JSON (`schema: "dsaf-vibe-evals/1"`) instead of Markdown. |
| `--out <file>` | Writes the Markdown or JSON report to `<file>` alongside stdout. |
| `--self-test` | Runs self-tests covering `prompts.json`, built-in pairs, inline snippets, external suites, and command-line flags. |
| `--help`, `-h` | Prints usage information and exits `0`. |

### Exit codes

| Code | Meaning |
|---|---|
| `0` | `summary.passed === true`: every DSAF-Hardened implementation has zero `Floor` findings and improves strictly over Baseline. |
| `1` | Evaluation completed with `summary.passed === false`. |
| `2` | Unknown flag or invalid argument. |

## Evaluator invariants (`FAIR_EVALUATOR_INVARIANTS`)

1. Both implementations in a pair respond to the identical prompt and `expectedConstraints` in [`prompts.json`](./prompts.json).
2. Both outputs are scored identically by the same DSAF engines listed below.
3. Prompts describe product and engineering goals only — never mentioning DSAF rule identifiers, internal validator logic, or scorecard formulas.
4. Scoring is completely deterministic and offline in Node.js 20+ ECMAScript Modules with zero npm dependencies, zero network access, and zero language model API calls.
5. `benchmarks/` is excluded from `package.json#files`, keeping benchmark corpora out of published npm tarballs.

### Scoring engines

| Engine | Exported functions | Evaluated dimensions |
|---|---|---|
| [`dsaf-hook.mjs`](../../skill/scripts/dsaf-hook.mjs) | `scanUiContent`, `checkTarget` | `Floor` and `Reflex` static rules: Input Method Editor composition guards, disabled `:hover` and `cursor: pointer`, naked `outline: none`, `100vw`, `transition: all`, layout property animations, hidden-at-rest `.reveal`, unmuted `<video autoplay>`, `:focus-visible`, right-to-left logical properties. |
| [`audit-tokens.mjs`](../../skill/scripts/audit-tokens.mjs) | `scanTarget` | Hardcoded color drift, `!important` overrides, off-grid spacing, Tailwind arbitrary/spectral drift, semantic orphan variables, and token compliance percentage. |
| [`audit-design-md.mjs`](../../skill/scripts/audit-design-md.mjs) | `auditDesignMd` | `DESIGN.md` Schema A/B alias validation, WCAG 2.2 Level AA and APCA contrast pairs, light/dark parity, state tokens, motion/RTL/focus contracts, and 7 design-intent completeness checks. |
| [`audit-craft-slop.mjs`](../../skill/scripts/audit-craft-slop.mjs) | `evaluateTypographyCraft`, `scoreAiSlop` | 13 visual and typography craft checks plus the advisory `0..100` AI-slop score (preserving the square-callout exception on `border-accent-on-rounded`). |

## External suite directory layout (`--suite <directory>`)

External suites use either per-case directories or a `suite.json` / `pairs.json` manifest:

```text
<suite-dir>/
  <case-id>/
    meta.json              # Optional { surfaceMode, category, complexity, rtl, expectedConstraints }
    baseline/
      src/...              # Markup, stylesheet, and token files
      DESIGN.md            # Optional DESIGN.md specification
      craft-snapshot.json  # Optional runtime craft/slop snapshot
    hardened/
      src/...
      DESIGN.md
      craft-snapshot.json
```

When `craft-snapshot.json` is omitted, [`evaluate.mjs`](./evaluate.mjs) derives a deterministic static craft snapshot from scanned markup and stylesheets.

## Built-in prompt corpus (`prompts.json`)

[`prompts.json`](./prompts.json) (`dsaf-vibe-prompts/1`) defines 12 evaluation prompts across all four Surface Modes:

| Surface Mode | Count | Prompt identifiers |
|---|---|---|
| `Persuade` | 3 | `persuade-pricing-hero`, `persuade-launch-showcase`, `persuade-ds-contract` |
| `Operate` | 4 | `operate-agent-chat` (Input Method Editor Enter guard + `thinking`, `streaming`, `waiting-for-approval`, `stop` states), `operate-data-grid`, `operate-rtl-settings` (`dir="rtl"` logical CSS and Tailwind), `operate-command-modal` |
| `Read` | 3 | `read-api-docs`, `read-release-changelog`, `read-audit-dossier` |
| `Experience` | 2 | `experience-canvas-studio`, `experience-spatial-timeline` |

## Programmatic ESM exports

[`evaluate.mjs`](./evaluate.mjs) exports:

| Export | Description |
|---|---|
| `VIBE_EVALS_VERSION` | `DSAF_VERSION` from `skill/scripts/version.mjs` |
| `VIBE_EVALS_SCHEMA` | `"dsaf-vibe-evals/1"` |
| `FAIR_EVALUATOR_INVARIANTS` | Array of the five evaluator invariants (`id`, `description`). |
| `loadVibePrompts(promptsPath)` | Loads and validates the prompt corpus (defaults to sibling `prompts.json`). |
| `evaluateVibePair(pair, opts)` | Scores one `{ id, surfaceMode, rtl, baseline, hardened }` pair and returns per-engine findings and deltas. |
| `runVibeEvals(opts)` | Runs the built-in corpus or `{ suiteDir }` and returns the aggregated `dsaf-vibe-evals/1` report. |
| `renderVibeMarkdown(report)` | Renders the Markdown comparison scorecard across Floor, Reflex, Finish, Craft, AI-slop, Token Compliance %, and `DESIGN.md`. |
