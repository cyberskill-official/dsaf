# Sample Mode C Conformance & Drift Report (`v2026.12.3`)

Reproducible walkthrough against the synthetic fixture `fixtures/synthetic/mode-c-app` demonstrating **Step 0 Fast Recon**, single-source agent manifests (`dsaf manifest --json`, `dsaf ds-manifest`, `dsaf rules --for`), deterministic token drift & component adoption scanning (`audit-tokens.mjs` + `audit-adoption.mjs`), **2/3/4-vertex triangulation status reporting** (`Defined <-> Designed <-> Shipped <-> DESIGN.md`), weighted scorecard calculation (`dsaf-scores/2`), live `v2026.12.3` runtime probe & craft verification options, lossless `--format dense` agent compression, churn-proof finding baselines (`dsaf baseline write` / `--finding-baseline`), SHA-256 waiver receipts (`doctor --refresh-receipts`), PR visual-impact classification (`dsaf classify-diff` / `dsaf check --changed`), and executable `+SG` CI guardrails / standalone DS plugins (`dsaf guardrails --plugin`).

---

## 1. Step 0 — Read-Only Recon Summary

```bash
node bin/dsaf.mjs recon fixtures/synthetic/mode-c-app
```

- **Detected Topology & Maturity:** `Mode C — Product-on-DS Conformance & Drift` · `tier_2_baseline`
- **Frameworks & DS Dependencies:** `react` + `@radix-ui/react-dialog`, `acme-design-system`
- **Environment & Isolation Tier:** `T2` (`t2MockRequired: false`)
- **3-Vertex Triangulation Status:** `Static-only fixture — Defined (tokens/CSS) scanned via audit-tokens.mjs; Shipped (runtime computedVars via audit-runtime.mjs + audit-figma-diff.mjs --runtime): not tested (no HTML entry point or dev server); Designed (Figma MCP / Code Connect): not tested (not supplied)`

---

## 2. Codebase Token & Style Drift Baseline (`audit-tokens.mjs`)

```bash
node bin/dsaf.mjs tokens fixtures/synthetic/mode-c-app --json
```

| Metric | Measured Baseline | Notes |
|---|---|---|
| Files Scanned | `tokenJson=0, uiAndStyle=2` | Feature TSX + stylesheet only |
| Token Compliance Ratio | **`40.0%`** (`varRefs=2` vs `hardcodedColorHits=3`) | Semantic tokens bypassed in `src/styles.css` |
| Defined vs Used CSS Variables | `defined=4`, `used=2`, **`orphan=2`** | Unused `--accent-action`, `--unused-legacy-badge` |
| Near-Duplicate Hex Clusters | **1 cluster** (`["#1c4cd6", "#1e4ed9"]`) | Visual drift (`deltaRGB < 18`) around primary blue |
| `!important` Overrides | **1 override** (`src/styles.css`) | Specificity escalation fighting DS styles |
| Scoped Off-Grid Spacing / Radius | **2 hits** (`src/styles.css`) | Off-grid literals on padding/margin/gap/border-radius |
| Tailwind Arbitrary / Primitive Drift | `arbColor=0`, `arbPx=0`, `primitive=0` | Clean CSS-based project |

Component adoption & prop override census (`audit-adoption.mjs`):

```bash
node bin/dsaf.mjs adoption fixtures/synthetic/mode-c-app --json
```

Tracks opportunity-weighted DS component adoption % vs raw native HTML (`<button>`, `<input>`, `<select>`, `<textarea>`, `<dialog>`, `<table>`), `{...props}` spreads, inline `style={{...}}` & `className` color/spacing overrides, `.dsaf/rules.json` `deprecatedProps` (`dsaf/deprecated-prop-used`), and Mode S `storyCoveragePct` (`dsaf/adoption-low`, `dsaf/story-coverage-gap`).

---

## 3. Deterministic Weighted Scorecard (`dsaf-scores/2`)

Generated programmatically via `node bin/dsaf.mjs scorecard --input <cal-c.json> --format markdown` and mirrored in `fixtures/calibration/mode-c-app.scores.json`:

| Pillar | Weight | Pts/Step (+1) | Before | Track A (Pragmatic) | Track B (North-Star) |
|---|---|---|---|---|---|
| **P1 — Foundations & Token Architecture** | 20% | +10.00 | 20.00 / 20 (100.0%) | 20.00 / 20 (100.0%) | 20.00 / 20 (100.0%) |
| **P2 — Component Architecture & Accessibility** | 25% | +6.25 | 25.00 / 25 (100.0%) | 25.00 / 25 (100.0%) | 25.00 / 25 (100.0%) |
| **P3 — Product Conformance & Drift** | 35% | +5.83 | 11.67 / 35 (33.3%) | 29.17 / 35 (83.3%) | 35.00 / 35 (100.0%) |
| **P4 — Governance, DX & AI Readiness** | 20% | +10.00 | 0.00 / 20 (0.0%) | 0.00 / 20 (0.0%) | 20.00 / 20 (100.0%) |
| **TOTAL (0–100)** | **100%** | — | **56.67** | **74.17** (`+17.50`) | **100.00** (`+43.33`) |
| **Grade / Maturity** | — | — | `L2 — Defined Baseline` | `L3 — Built & Shipped` | `L5 — Optimizing & Agent-Ready (External verification required for public L4/L5)` |

---

## 4. Prioritized Drift Findings

| Finding ID | Criterion | Severity | Confidence | Effort | Summary |
|---|---|---|---|---|---|
| `DRIFT-01` | `DS07` | **Major** — Drops token compliance to `40.0%` and fragments interactive brand blues | **High** — Observed directly via `audit-tokens.mjs` in `src/styles.css` | **Low (15m)** — Swap `#1c4cd6` / `#1e4ed9` cluster for `var(--accent-action)` | Replace hardcoded hex literals in `src/styles.css` with semantic DS tokens |
| `DRIFT-02` | `DS07`, `DS08` | **Major** — Specificity override (`!important`) and `2` off-grid spacing/radius literals break predictable composition | **High** — Measured directly in `src/styles.css` | **Low (15m)** — Remove `!important` and snap spacing to 4/8px DS tokens | Remove `!important` override and align spacing/radius rules to DS scale |
| `DRIFT-03` | `DS07`, `DS09` | **Minor** — `2` defined CSS variables remain unreferenced | **High** — `orphanCssVariableCount=2` reported by `audit-tokens.mjs` | **Low (10m)** — Wire `--accent-action` and prune dead `--unused-legacy-badge` | Reconcile orphan variables between DS contract and stylesheet |
| `DRIFT-04` | `DS12` | **Moderate** — Zero automated CI or AI-agent guardrails blocking future drift regressions | **High** — No discipline gate or agent rule file detected at `recon.mjs` | **Low (10m)** — Generate `+SG` pack and enable CI workflow | Install `.dsaf-guardrails/` discipline checks + `AGENTS-dsaf-rules.md` |

---

## 5. Dual-Track Interactive Comparison & Executable Guardrails

Every approved fix path renders inside DSAF's single-file comparison shell (`Before · Track A · Track B · Compare`) verified in Chromium and WebKit (`0` overflow, APCA `Lc` verified, `0` `axe-core` violations, `forced-colors: active`, nested Modal Escape stack, zero disabled `:hover`/cursor defects, deterministic `audit-craft-slop.mjs` geometry/typography craft & advisory `0..100` AI-slop score, plus `--mask` anti-flaky stabilization):

![Canonical Comparison Shell — Before, Track A Pragmatic & Track B North-Star](../docs/assets/preview-shell-showcase.png)

When verifying live multi-route applications alongside `DESIGN.md` in `v2026.12.3`, pair static drift & adoption scans with machine manifests, concern-routed rules, lossless `--format dense` compression (via CLI or lazy 16-tool MCP), runtime browser probes, expanded CWV telemetry, and smart PR/baseline gating:

```bash
node bin/dsaf.mjs manifest --json
node bin/dsaf.mjs ds-manifest fixtures/synthetic/mode-c-app --format dense
node bin/dsaf.mjs rules --for src/styles.css --target fixtures/synthetic/mode-c-app --format dense
node bin/dsaf.mjs runtime http://localhost:3000 --live --routes /,/dashboard --brand DESIGN.md --browser webkit --mask ".timestamp" --lighthouse --out audit-output/conformance/runtime.json
node bin/dsaf.mjs baseline write --findings audit-output/conformance/audit-summary.json --out .dsaf/finding-baseline.json
node bin/dsaf.mjs check fixtures/synthetic/mode-c-app --changed origin/main --finding-baseline .dsaf/finding-baseline.json --scope new --fail-on-new --format dense
node bin/dsaf.mjs doctor . --refresh-receipts
```

- **Agent-Native Manifests, Concern-Routed Rules & Dense Output:** `dsaf manifest --json` exposes single-source CLI commands and 13 lazy-load async MCP tools (`command-manifest.mjs`); `dsaf ds-manifest` emits non-scoring `dsaf-ds-manifest/1` repository contracts; `dsaf rules --for <paths> | --diff <baseRef>` filters applicable rules/tokens/`DESIGN.md` constraints (`dsaf-rules-for/1`); and `--format dense` cuts agent payload size `>= 50%` losslessly.
- **Churn-Proof Finding Baselines:** Line-number-free keys (`relPath::ruleId::normalizedValue`, `componentOrRoute::storyId::ruleId`) isolate genuinely new findings (`dsaf/new-drift-finding`) and automatically list resolved debt in `resolvedBaselineEntries`.
- **SHA-256 Receipts & Visual-Impact PR Classification:** `doctor.mjs` checks `.dsaf/waivers.json` and `scores.json` `evidence` hash maps (`receipt_drift` / `dsaf/waiver-receipt-drift`), while `dsaf classify-diff` / `--changed` classifies diffs into `"logic-only"`, `"appearance-only"`, or `"interaction-affecting"`.

After sign-off, generating and running DSAF's `+SG` guardrail pack (or compiling a standalone DS agent plugin via `dsaf guardrails --plugin`) against `fixtures/synthetic/mode-c-app/src`:

```bash
node bin/dsaf.mjs guardrails --out .dsaf-guardrails --stack css --mode C
# Or compile a standalone installable DS plugin (plugin.json, SKILL.md, contrast-verified DESIGN.md, tokens.css, check-design-discipline.mjs):
# node bin/dsaf.mjs guardrails fixtures/synthetic/mode-c-app --plugin --out .dsaf-plugin
(cd fixtures/synthetic/mode-c-app && node ../../../.dsaf-guardrails/check-design-discipline.mjs src)
```

Measured baseline failure before remediation (blocks regressions automatically in CI):

```text
DSAF_DISCIPLINE_SCAN: styleColors=3 (max 0), important=1 (max 0), twArbitrary=0 (max 0) | info: svgColors=0, swatchColors=0
  - styles.css: styleColors=3 important=1 twArbitrary=0 (svg=0, swatch=0)
DSAF_DISCIPLINE_GATE_FAILED
```
