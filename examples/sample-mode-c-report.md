# Sample Mode C conformance and drift report (`v2026.12.3`)

This is an example of the report an agent writes when it runs the DSAF Mode C workflow (a product built on a design system). The target is the synthetic fixture `fixtures/synthetic/mode-c-app`, and every command below can be run from the repository root to reproduce the numbers.

The report has five parts:

1. The Step 0 read-only recon summary, including the triangulation status (`Defined <-> Designed <-> Shipped <-> DESIGN.md`).
2. The token and style drift baseline (`audit-tokens.mjs`) and the component adoption scan (`audit-adoption.mjs`).
3. The weighted scorecard (`dsaf-scores/2`).
4. The drift findings in priority order.
5. The Dual-Track comparison, the options for checking a live application with `v2026.12.3` (manifests with `dsaf manifest --json`, `dsaf ds-manifest` and `dsaf rules --for`, `--format dense` output, runtime and craft checks, finding baselines with `dsaf baseline write` and `--finding-baseline`, SHA-256 receipts with `doctor --refresh-receipts`, and diff classification with `dsaf classify-diff` and `dsaf check --changed`), and the `+SG` guardrail pack or plugin (`dsaf guardrails --plugin`).

## 1. Step 0: read-only recon summary

```bash
node bin/dsaf.mjs recon fixtures/synthetic/mode-c-app
```

- **Detected Topology & Maturity:** `Mode C — Product-on-DS Conformance & Drift` · `tier_2_baseline`
- **Frameworks & DS Dependencies:** `react` + `@radix-ui/react-dialog`, `acme-design-system`
- **Environment & Isolation Tier:** `T2` (`t2MockRequired: false`)
- **3-Vertex Triangulation Status:** `Static-only fixture — Defined (tokens/CSS) scanned via audit-tokens.mjs; Shipped (runtime computedVars via audit-runtime.mjs + audit-figma-diff.mjs --runtime): not tested (no HTML entry point or dev server); Designed (Figma MCP / Code Connect): not tested (not supplied)`

## 2. Token and style drift baseline (`audit-tokens.mjs`)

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

The component adoption and prop override census comes from `audit-adoption.mjs`:

```bash
node bin/dsaf.mjs adoption fixtures/synthetic/mode-c-app --json
```

It reports:

- the opportunity-weighted share of design-system components against raw native HTML (`<button>`, `<input>`, `<select>`, `<textarea>`, `<dialog>`, `<table>`);
- `{...props}` spreads, and colour and spacing overrides through inline `style={{...}}` and `className`;
- uses of the `deprecatedProps` listed in `.dsaf/rules.json` (`dsaf/deprecated-prop-used`);
- for Mode S, `storyCoveragePct` (`dsaf/adoption-low`, `dsaf/story-coverage-gap`).

## 3. Weighted scorecard (`dsaf-scores/2`)

This table is the output of `node bin/dsaf.mjs scorecard --input <cal-c.json> --format markdown`. The same scores are stored in `fixtures/calibration/mode-c-app.scores.json`.

| Pillar | Weight | Pts/Step (+1) | Before | Track A (Pragmatic) | Track B (North-Star) |
|---|---|---|---|---|---|
| **P1 — Foundations & Token Architecture** | 20% | +10.00 | 20.00 / 20 (100.0%) | 20.00 / 20 (100.0%) | 20.00 / 20 (100.0%) |
| **P2 — Component Architecture & Accessibility** | 25% | +6.25 | 25.00 / 25 (100.0%) | 25.00 / 25 (100.0%) | 25.00 / 25 (100.0%) |
| **P3 — Product Conformance & Drift** | 35% | +5.83 | 11.67 / 35 (33.3%) | 29.17 / 35 (83.3%) | 35.00 / 35 (100.0%) |
| **P4 — Governance, DX & AI Readiness** | 20% | +10.00 | 0.00 / 20 (0.0%) | 0.00 / 20 (0.0%) | 20.00 / 20 (100.0%) |
| **TOTAL (0–100)** | **100%** | — | **56.67** | **74.17** (`+17.50`) | **100.00** (`+43.33`) |
| **Grade / Maturity** | — | — | `L2 — Defined Baseline` | `L3 — Built & Shipped` | `L5 — Optimizing & Agent-Ready (External verification required for public L4/L5)` |

## 4. Drift findings by priority

| Finding ID | Criterion | Severity | Confidence | Effort | Summary |
|---|---|---|---|---|---|
| `DRIFT-01` | `DS07` | **Major** — Drops token compliance to `40.0%` and fragments interactive brand blues | **High** — Observed directly via `audit-tokens.mjs` in `src/styles.css` | **Low (15m)** — Swap `#1c4cd6` / `#1e4ed9` cluster for `var(--accent-action)` | Replace hardcoded hex literals in `src/styles.css` with semantic DS tokens |
| `DRIFT-02` | `DS07`, `DS08` | **Major** — Specificity override (`!important`) and `2` off-grid spacing/radius literals break predictable composition | **High** — Measured directly in `src/styles.css` | **Low (15m)** — Remove `!important` and snap spacing to 4/8px DS tokens | Remove `!important` override and align spacing/radius rules to DS scale |
| `DRIFT-03` | `DS07`, `DS09` | **Minor** — `2` defined CSS variables remain unreferenced | **High** — `orphanCssVariableCount=2` reported by `audit-tokens.mjs` | **Low (10m)** — Wire `--accent-action` and prune dead `--unused-legacy-badge` | Reconcile orphan variables between DS contract and stylesheet |
| `DRIFT-04` | `DS12` | **Moderate** — Zero automated CI or AI-agent guardrails blocking future drift regressions | **High** — No discipline gate or agent rule file detected at `recon.mjs` | **Low (10m)** — Generate `+SG` pack and enable CI workflow | Install `.dsaf-guardrails/` discipline checks + `AGENTS-dsaf-rules.md` |

## 5. Dual-Track comparison and guardrails

Each approved fix path is rendered in DSAF's single-file comparison shell (`Before · Track A · Track B · Compare`). The shell is verified in Chromium and WebKit for:

- `0` overflow, APCA `Lc` contrast and `0` `axe-core` violations;
- `forced-colors: active` and the Escape stack of nested modals;
- no disabled `:hover` or cursor defects;
- the geometry and typography craft checks of `audit-craft-slop.mjs` and its advisory `0..100` AI-slop score, with `--mask` to hide content that changes between runs.

![Comparison shell: Before, Track A (Pragmatic) and Track B (North-Star)](../docs/assets/preview-shell-showcase.png)

To check a live application with several routes against `DESIGN.md` in `v2026.12.3`, combine the static drift and adoption scans with the commands below. They print the manifests, select the rules that apply to a path, run the browser checks, write a finding baseline and check only what changed against it. `--lighthouse` adds Lighthouse scores only when the run is attached to a browser with `--cdp`. `--format dense` is available from the CLI and from the 16-tool MCP server.

```bash
node bin/dsaf.mjs manifest --json
node bin/dsaf.mjs ds-manifest fixtures/synthetic/mode-c-app --format dense
node bin/dsaf.mjs rules --for src/styles.css --target fixtures/synthetic/mode-c-app --format dense
node bin/dsaf.mjs runtime http://localhost:3000 --live --routes /,/dashboard --brand DESIGN.md --browser webkit --mask ".timestamp" --lighthouse --out audit-output/conformance/runtime.json
node bin/dsaf.mjs baseline write --findings audit-output/conformance/audit-summary.json --out .dsaf/finding-baseline.json
node bin/dsaf.mjs check fixtures/synthetic/mode-c-app --changed origin/main --finding-baseline .dsaf/finding-baseline.json --scope new --fail-on-new --format dense
node bin/dsaf.mjs doctor . --refresh-receipts
```

What these commands do:

- `dsaf manifest --json` prints the CLI commands and the 16 MCP tools from one source (`command-manifest.mjs`). The MCP tools are loaded on first use.
- `dsaf ds-manifest` prints the repository's design-system contract (`dsaf-ds-manifest/1`). It does not score anything.
- `dsaf rules --for <paths>` or `--diff <baseRef>` returns the rules, tokens and `DESIGN.md` constraints that apply to those paths (`dsaf-rules-for/1`).
- `--format dense` prints the same data in a compact form at least 50% smaller.
- Finding baselines use keys without line numbers (`relPath::ruleId::normalizedValue`, `componentOrRoute::storyId::ruleId`), so moving code does not create new findings. Findings that are not in the baseline are reported as `dsaf/new-drift-finding`, and baseline entries that no longer occur are listed in `resolvedBaselineEntries`.
- `doctor.mjs` checks the SHA-256 `evidence` hash maps in `.dsaf/waivers.json` and `scores.json` and reports a mismatch as `receipt_drift` (`dsaf/waiver-receipt-drift`).
- `dsaf classify-diff` and `--changed` classify a diff as `"logic-only"`, `"appearance-only"` or `"interaction-affecting"`.

After sign-off, generate DSAF's `+SG` guardrail pack and run it against `fixtures/synthetic/mode-c-app/src`. `dsaf guardrails --plugin` compiles a standalone design-system agent plugin instead.

```bash
node bin/dsaf.mjs guardrails --out .dsaf-guardrails --stack css --mode C
# Or compile a standalone installable DS plugin (plugin.json, SKILL.md, contrast-verified DESIGN.md, tokens.css, check-design-discipline.mjs):
# node bin/dsaf.mjs guardrails fixtures/synthetic/mode-c-app --plugin --out .dsaf-plugin
(cd fixtures/synthetic/mode-c-app && node ../../../.dsaf-guardrails/check-design-discipline.mjs src)
```

Before any fix is applied the guardrail check fails with the output below. In CI the same check blocks a regression.

```text
DSAF_DISCIPLINE_SCAN: styleColors=3 (max 0), important=1 (max 0), twArbitrary=0 (max 0) | info: svgColors=0, swatchColors=0
  - styles.css: styleColors=3 important=1 twArbitrary=0 (svg=0, swatch=0)
DSAF_DISCIPLINE_GATE_FAILED
```
