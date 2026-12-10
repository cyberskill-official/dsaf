# Sample Conformance Mode Audit Report (`v2026.12.4`)

This example shows the audit report generated when running **DSAF (Design System Audit Framework)** in **Conformance Mode (`Mode C`)** against an application that consumes a design system. The target is the synthetic fixture `fixtures/synthetic/mode-c-app`; the static and manifest fixture commands below reproduce the measured values directly from the repository root, while the live runtime and prior-artifact template commands show the flags to pair against a running server or generated `audit-summary.json`.

The report covers five stages:

1. Step 0 read-only reconnaissance summary, including four-vertex triangulation status (`Defined <-> Designed <-> Shipped <-> DESIGN.md`).
2. Token and stylesheet drift baseline (`audit-tokens.mjs`) plus design system component adoption scan (`audit-adoption.mjs`).
3. Deterministic weighted scorecard (`dsaf-scores/2`).
4. Prioritized drift findings.
5. Dual-Track visual comparison, live runtime verification flags in `v2026.12.4` (single-source manifests via `dsaf manifest --json`, `dsaf ds-manifest`, `dsaf rules --for`, lossless `--format dense` output, runtime and visual craft checks, churn-proof finding baselines via `dsaf baseline write` and `--finding-baseline`, cryptographic SHA-256 receipts via `doctor --refresh-receipts`, and pull request diff classification via `dsaf classify-diff` and `dsaf check --changed`), and executable guardrails (`dsaf guardrails --plugin`).

## 1. Step 0: read-only reconnaissance summary

```bash
node bin/dsaf.mjs recon fixtures/synthetic/mode-c-app
```

- **Detected Mode & Maturity:** `Conformance Mode (Mode C) — Product-on-Design-System Conformance & Drift` · `tier_2_baseline`
- **Frameworks & Design System Dependencies:** `react` + `@radix-ui/react-dialog`, `acme-design-system`
- **Environment & Isolation Tier:** `T2` (`t2MockRequired: false`)
- **Triangulation Status:** `Static-only fixture — Defined (tokens/CSS) scanned via audit-tokens.mjs; Shipped (runtime computedVars via audit-runtime.mjs + audit-figma-diff.mjs --runtime): not tested (no HTML entry point or dev server); Designed (Figma MCP / Code Connect): not tested (not supplied)`

## 2. Token and stylesheet drift baseline (`audit-tokens.mjs`)

```bash
node bin/dsaf.mjs tokens fixtures/synthetic/mode-c-app --json
```

| Metric | Measured Baseline | Notes |
|---|---|---|
| Files Scanned | `tokenJson=0, uiAndStyle=2` | Feature TSX + stylesheet only |
| Token Compliance Ratio | **`40.0%`** (`varRefs=2` vs `hardcodedColorHits=3`) | Semantic tokens bypassed in `src/styles.css` |
| Defined vs Used CSS Variables | `defined=4`, `used=2`, **`orphan=2`** | Unused `--accent-action`, `--unused-legacy-badge` |
| Near-Duplicate Hex Clusters | **1 cluster** (`["#1c4cd6", "#1e4ed9"]`) | Visual drift (`deltaRGB < 18`) around primary blue |
| `!important` Overrides | **1 override** (`src/styles.css`) | Specificity escalation overriding design system styles |
| Scoped Off-Grid Spacing / Radius | **2 hits** (`src/styles.css`) | Off-grid literals on padding/margin/gap/border-radius |
| Tailwind Arbitrary / Primitive Drift | `arbColor=0`, `arbPx=0`, `primitive=0` | Plain stylesheet project |

The component adoption and property override census comes from `audit-adoption.mjs`:

```bash
node bin/dsaf.mjs adoption fixtures/synthetic/mode-c-app --json
```

This scan reports:

- the opportunity-weighted share of design system components versus raw native HTML elements (`<button>`, `<input>`, `<select>`, `<textarea>`, `<dialog>`, `<table>`);
- `{...props}` spreads, plus color and spacing overrides passed through inline `style` props and `className`;
- occurrences of `deprecatedProps` configured in `.dsaf/rules.json` (`dsaf/deprecated-prop-used`);
- in **Design System Mode (`Mode S`)**, Storybook `storyCoveragePct` (`dsaf/adoption-low`, `dsaf/story-coverage-gap`).

## 3. Weighted scorecard (`dsaf-scores/2`)

This table shows the pre-computed `dsaf-scores/2` calibration scorecard in `fixtures/calibration/mode-c-app.scores.json` (run `node bin/dsaf.mjs scorecard --input <raw-score-input.json> --format markdown` on raw `before`/`after_track_a`/`after_track_b` inputs to validate and summarize a scorecard):

| Pillar | Weight | Points/Step (+1) | Before | Track A (Pragmatic) | Track B (North-Star) |
|---|---|---|---|---|---|
| **P1 — Foundations & Token Architecture** | 20% | +10.00 | 20.00 / 20 (100.0%) | 20.00 / 20 (100.0%) | 20.00 / 20 (100.0%) |
| **P2 — Component Architecture & Accessibility** | 25% | +6.25 | 25.00 / 25 (100.0%) | 25.00 / 25 (100.0%) | 25.00 / 25 (100.0%) |
| **P3 — Product Conformance & Drift** | 35% | +5.83 | 11.67 / 35 (33.3%) | 29.17 / 35 (83.3%) | 35.00 / 35 (100.0%) |
| **P4 — Governance, Developer Experience & AI Readiness** | 20% | +10.00 | 0.00 / 20 (0.0%) | 0.00 / 20 (0.0%) | 20.00 / 20 (100.0%) |
| **TOTAL (0–100)** | **100%** | — | **56.67** | **74.17** (`+17.50`) | **100.00** (`+43.33`) |
| **Grade / Maturity** | — | — | `L2 — Defined Baseline` | `L3 — Built & Shipped` | `L5 — Optimizing & Agent-Ready (External verification required for public L4/L5)` |

## 4. Drift findings by priority

| Finding ID | Criterion | Severity | Confidence | Effort | Summary |
|---|---|---|---|---|---|
| `DRIFT-01` | `DS07` | **Major** — Drops token compliance to `40.0%` and fragments interactive brand blues | **High** — Observed directly via `audit-tokens.mjs` in `src/styles.css` | **Low (15m)** — Swap `#1c4cd6` / `#1e4ed9` cluster for `var(--accent-action)` | Replace hardcoded hex literals in `src/styles.css` with semantic design system tokens |
| `DRIFT-02` | `DS07`, `DS08` | **Major** — Specificity override (`!important`) and `2` off-grid spacing/radius literals break predictable composition | **High** — Measured directly in `src/styles.css` | **Low (15m)** — Remove `!important` and align spacing to 4/8px design system tokens | Remove `!important` override and align spacing/radius rules to design system scale |
| `DRIFT-03` | `DS07`, `DS09` | **Minor** — `2` defined CSS variables remain unreferenced | **High** — `orphanCssVariableCount=2` reported by `audit-tokens.mjs` | **Low (10m)** — Wire `--accent-action` and prune dead `--unused-legacy-badge` | Reconcile orphan variables between design system contract and stylesheet |
| `DRIFT-04` | `DS12` | **Moderate** — Zero automated Continuous Integration or AI-agent guardrails blocking future drift regressions | **High** — No discipline gate or agent rule file detected during `recon.mjs` | **Low (10m)** — Generate `+SG` guardrail pack and enable workflow | Install `.dsaf-guardrails/` discipline checks + `AGENTS-dsaf-rules.md` |

## 5. Dual-Track comparison and guardrails

Each approved remediation track renders inside DSAF's single-file Comparison Shell (`Before · Track A · Track B · Compare`). Browser verification checks Chromium and WebKit for:

- zero horizontal overflow, Accessible Perceptual Contrast Algorithm (`Lc`) compliance, and zero `axe-core` errors;
- `forced-colors: active` border retention and nested modal `Escape` dismissal stacks;
- zero hover paint mutations or pointer cursors on disabled controls;
- deterministic visual craft geometry and typography checks (`audit-craft-slop.mjs`) plus the advisory `0..100` AI-slop score, using `--mask` to stabilize dynamic regions between captures.

![Comparison shell: Before, Track A (Pragmatic) and Track B (North-Star)](../docs/public/assets/preview-shell-showcase.png)

To audit a live multi-route application against `DESIGN.md` in `v2026.12.4`, start with the reproducible fixture commands below (`manifest`, `ds-manifest`, `rules`, `doctor`), then run the live-server `runtime` and artifact-driven `baseline` / `--finding-baseline` commands against your running URL (`http://localhost:3000` here is an example) and generated `audit-summary.json` (supporting lossless `--format dense` compression from both the command-line tool and the 16-tool Model Context Protocol server):

```bash
# Reproducible directly against the synthetic fixture:
node bin/dsaf.mjs manifest --json
node bin/dsaf.mjs ds-manifest fixtures/synthetic/mode-c-app --format dense
node bin/dsaf.mjs rules --for src/styles.css --target fixtures/synthetic/mode-c-app --format dense
node bin/dsaf.mjs doctor . --refresh-receipts

# Templates for a live development server and generated audit artifacts:
# node bin/dsaf.mjs audit fixtures/synthetic/mode-c-app --out audit-output/conformance --json
# node bin/dsaf.mjs runtime http://localhost:3000 --live --routes /,/dashboard --brand DESIGN.md --browser webkit --mask ".timestamp" --out audit-output/conformance/runtime.json
# node bin/dsaf.mjs baseline write --findings audit-output/conformance/audit-summary.json --out .dsaf/finding-baseline.json
# node bin/dsaf.mjs check fixtures/synthetic/mode-c-app --changed origin/main --finding-baseline .dsaf/finding-baseline.json --scope new --fail-on-new --format dense
```

How these commands fit together:

- `dsaf manifest --json` emits the single-source command-line and 16-tool Model Context Protocol catalog (`command-manifest.mjs`).
- `dsaf ds-manifest` outputs the repository's non-scoring design system contract (`dsaf-ds-manifest/1`).
- `dsaf rules --for <paths>` or `--diff <baseRef>` filters rules, token guidance, and `DESIGN.md` constraints strictly for modified paths (`dsaf-rules-for/1`).
- `--format dense` reduces output volume by at least 50% without dropping finding fields.
- Finding baselines (`dsaf-finding-baseline/2`) store line-independent entry objects (`{ ruleId, tier, file, snippetHash, occurrence, preciseHash? }`), so refactoring never creates new findings. Findings not matched by a baseline entry keep their original `ruleId`s (and emit a summary `dsaf/new-drift-finding` `Reflex` finding whenever any new `Floor` or `Reflex` finding occurs), while fixed entries appear in `resolvedBaselineEntries`.
- `dsaf doctor` validates SHA-256 `evidence` receipt hashes in `.dsaf/waivers.json` and `scores.json`, reporting modified files as `receipt_drift` (`dsaf/waiver-receipt-drift`).
- `dsaf classify-diff` and `--changed` categorize diffs as `"logic-only"`, `"appearance-only"`, or `"interaction-affecting"`.

After sign-off, generate DSAF's `+SG` guardrail pack and run it against `fixtures/synthetic/mode-c-app/src` (or use `dsaf guardrails --plugin` to compile a standalone installable design system agent plugin):

```bash
node bin/dsaf.mjs guardrails --out .dsaf-guardrails --stack css --mode C
# Or compile a standalone installable design system plugin (plugin.json, SKILL.md, contrast-verified DESIGN.md, tokens.css, check-design-discipline.mjs):
# node bin/dsaf.mjs guardrails fixtures/synthetic/mode-c-app --plugin --out .dsaf-plugin
(cd fixtures/synthetic/mode-c-app && node ../../../.dsaf-guardrails/check-design-discipline.mjs src)
```

Before remediation, the guardrail gate detects and blocks the drift:

```text
DSAF_DISCIPLINE_SCAN: styleColors=3 (max 0), important=1 (max 0), twArbitrary=0 (max 0) | info: svgColors=0, swatchColors=0
  - styles.css: styleColors=3 important=1 twArbitrary=0 (svg=0, swatch=0)
DSAF_DISCIPLINE_GATE_FAILED
```
