# DSAF Vibe Evals (`v2026.12.1`)

Repo-only deterministic benchmark harness for paired **Baseline** vs **DSAF-Hardened** UI and Design System evaluations across all four Surface Modes (`Persuade`, `Operate`, `Read`, `Experience`), Light/Dark theming, RTL/IME input safety, and Agentic AI states (`thinking`, `streaming`, `waiting-for-approval`, `stop`).

---

## 1. The 5 Fair Evaluator Invariants

Every evaluation in `benchmarks/vibe-evals/` strictly enforces five invariants:

1. **Same Prompt Across Baseline vs DSAF-Hardened Configs:** Each paired sample evaluates against the exact same prompt specification and `expectedConstraints` in [`prompts.json`](./prompts.json).
2. **Identical Deterministic Scoring Engines:** Both Baseline and DSAF-Hardened outputs pass through the exact same internal DSAF engines:
   - [`dsaf-hook.mjs`](../../skill/scripts/dsaf-hook.mjs) (`scanUiContent` / `checkTarget`) — Floor and Reflex static rules (IME keydown composition guards, disabled `:hover` / `cursor: pointer`, naked `outline: none`, `100vw`, `transition: all`, layout transitions, hidden-at-rest `.reveal`, unmuted `<video autoplay>`, `:focus-visible`, RTL logical properties).
   - [`audit-tokens.mjs`](../../skill/scripts/audit-tokens.mjs) (`scanTarget`) — hardcoded color drift, `!important` overrides, off-grid spacing, Tailwind arbitrary/primitive drift, semantic variable orphans, and Token Compliance %.
   - [`audit-design-md.mjs`](../../skill/scripts/audit-design-md.mjs) (`auditDesignMd`) — `DESIGN.md` Schema A/B alias validation, WCAG 2.2 AA & APCA-W3 contrast pairs, Light/Dark parity, state tokens, motion/RTL/focus contracts, and 7 design-intent completeness checks.
   - [`audit-craft-slop.mjs`](../../skill/scripts/audit-craft-slop.mjs) (`evaluateTypographyCraft` & `scoreAiSlop`) — 13 visual/typography craft checks and advisory `0..100` AI-slop tell scoring (including the square-callout exception on `border-accent-on-rounded`).
3. **Zero Target-Leakage in Prompts:** Prompts in [`prompts.json`](./prompts.json) state user-facing product and engineering requirements only—never referencing DSAF rule IDs, validator internals, or scorecard formulas.
4. **Reproducible Offline Scoring Without LLM API Keys:** All evaluation runs deterministically offline in Node ESM (`node >= 20`) with zero external npm dependencies, zero network access, and zero LLM API keys.
5. **Strictly Excluded from Published npm Tarballs:** `benchmarks/` sits outside the `package.json` `files` whitelist (`bin/`, `skill/`, `README.md`, `RELEASE_NOTES.md`, `LICENSE`), so `npm pack` / `@cyberskill/dsaf` tarballs never ship benchmark artifacts.

---

## 2. CLI Usage

Run the built-in 12-pair benchmark corpus or evaluate an external paired suite:

```bash
node benchmarks/vibe-evals/evaluate.mjs [--json] [--out <file>] [--self-test] [--help|-h]
```

With an external suite directory (`--suite <dir>`):

```bash
node benchmarks/vibe-evals/evaluate.mjs --suite <dir> [--json] [--out <file>]
```

### Flags

| Flag | Description |
|---|---|
| `--suite <dir>` | Evaluate an external paired corpus instead of the built-in 12-pair corpus |
| `--json` | Emit machine-readable JSON (`schema: "dsaf-vibe-evals/1"`) |
| `--out <file>` | Write the Markdown or JSON report to `<file>` in addition to stdout |
| `--self-test` | Run deterministic self-tests over `prompts.json`, built-in corpus, inline snippets, external suites, and CLI flags |
| `--help`, `-h` | Print CLI usage and exit `0` |

Unknown flags or invalid arguments exit with code `2`. Normal runs exit `0` when `summary.passed === true` (zero Floor defects on DSAF-Hardened and strict improvement over Baseline) and `1` otherwise.

---

## 3. External Suite Directory Layout (`--suite <dir>`)

External suites can use either per-case directories or a `suite.json` / `pairs.json` manifest:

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

When `craft-snapshot.json` is omitted, [`evaluate.mjs`](./evaluate.mjs) derives a deterministic static craft/slop snapshot directly from the scanned markup and stylesheets.

---

## 4. Standardized Prompt Coverage (`prompts.json`)

[`prompts.json`](./prompts.json) defines 12 prompts (`dsaf-vibe-prompts/1`) spanning:

- **Persuade (3):** `persuade-pricing-hero`, `persuade-launch-showcase`, `persuade-ds-contract`
- **Operate (4):** `operate-agent-chat` (IME Enter guard + `thinking` / `streaming` / `waiting-for-approval` / `stop`), `operate-data-grid`, `operate-rtl-settings` (`dir="rtl"` logical CSS/Tailwind), `operate-command-modal`
- **Read (3):** `read-api-docs`, `read-release-changelog`, `read-audit-dossier`
- **Experience (2):** `experience-canvas-studio`, `experience-spatial-timeline`

---

## 5. Programmatic ESM API

[`evaluate.mjs`](./evaluate.mjs) exports:

- `VIBE_EVALS_VERSION` (`"2026.12.1"`)
- `VIBE_EVALS_SCHEMA` (`"dsaf-vibe-evals/1"`)
- `evaluateVibePair(pair, opts)` — evaluates one `{ id, surfaceMode, rtl, baseline, hardened }` pair and returns per-engine findings plus improvement deltas
- `runVibeEvals(opts)` — runs the full built-in corpus or `{ suiteDir }` and returns the aggregated `dsaf-vibe-evals/1` report
- `renderVibeMarkdown(report)` — renders the Markdown comparison scorecard covering Floor, Reflex, Finish, Craft, AI-Slop, Token Compliance %, and `DESIGN.md` deltas
