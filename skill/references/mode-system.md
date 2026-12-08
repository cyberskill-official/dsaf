# Mode S — Design System Core Audit (`v2026.12.2`)

Load this playbook when Step 0 confirms **`Mode S` (Design System Core)** — auditing an existing design system library, token package, or component system repository. Pair with [scoring-model.md](./scoring-model.md) and always follow the user's conversation language.

---

## 1. Operating Discipline (`SCAN -> AWAITING_REVIEW -> FIX -> VERIFY`)

1. **`SCAN` Mode (No Product Source Edits):** Collect deterministic token, build, Storybook, runtime a11y, optional `DESIGN.md` intent/contrast audit (`audit-design-md.mjs`), optional Figma 3/4-vertex diff (`audit-figma-diff.mjs`, supporting `--design-md <path>`, `--prefix <str>` or auto-detected CSS token prefix, CSS `var()` aliases, `@media (prefers-color-scheme: dark)` preservation, `px`/`rem` equivalence, and Code Connect v2 templates/batches), and governance evidence; score `DS01–DS12` (`system` scorecard with 3-band evidence cap); enumerate findings tagged `@Agent[fix]`, `@Agent[research]`, `@Human[decide]`, or `@Human[manual]`. **PAUSE at `AWAITING_REVIEW`** for owner triage (`approve` / `reject` / `defer`).
2. **`FIX` Mode (Only After Owner Approval):** Apply approved token/doc/lint/component fixes within confirmed permissions, rebuild derived outputs (token builds, Storybook static build, manifests), re-run deterministic scripts, recompute `scores.json`, and run `audit-diff.mjs` to enforce **No-Silent-Regression**.

---

## 2. Step-by-Step Execution Procedure

### Step 1. Static Token, Manifest & Architecture Audit (`audit-tokens.mjs` + `ds-manifest.mjs`)
Run:
```bash
node ./scripts/audit-tokens.mjs <ds-root> --json --out <audit-output/system/tokens-audit.json>
node ./scripts/ds-manifest.mjs <ds-root> --json
```
*(Add `--format dense` on `audit-tokens.mjs`, `audit-pipeline.mjs`, `dsaf-hook.mjs`, `ds-manifest.mjs`, or MCP `format: "dense"` for lossless agent-compressed output.)*
Record verbatim `audit-tokens.mjs` metrics and pair them with manual DS domain checks:
- **Script-verified DTCG, Role Contrast & Census metrics (`DS01–DS03`, `DS06–DS08`):** `tokenCount`, `typedCount`, `describedCount`, `aliasCount`, `componentScopedCount`, `modernColorCount`, `blockingIssues` (`{alias}` & `$ref` unresolved/circular counts), `dtcgModes` Light/Dark parity & `light-dark()` wide-gamut (`oklch()`/`color(display-p3 ...)`) evaluation, `semanticOrphanCount` / `paletteScaleUnusedCount`, `tokenCompliancePct`, `drift.scaleClassification` (`exact` / `near` <= 0.04 ΔE or <= 2px / `novel` / `unresolved`), and `drift.cssCensus`.
- **Role-Specific Contrast Matrix (`DS02` / `DS03` / `DS06`):**
  - `skeleton` tokens (`*skeleton*` over `*body*`/`*surface*`/`*card*`): simulate **`0.925` pulse peak alpha-blended over surface** and enforce **`>= 1.2:1`** in Light and Dark (`dsaf/token-skeleton-contrast`, `tier: "reflex"`).
  - `syntax-punctuation` tokens (`*syntax*punctuation*` / `*code*punctuation*` over code/page surface): enforce **WCAG AA `>= 4.5:1`** in Light and Dark (`dsaf/token-syntax-contrast`, `tier: "floor"`).
  - Semantic `badge` / `toast` / `status` foreground-on-fill pairs (`>= 4.5:1`) and `muted` / `subtle` / `selected` text roles (`>= 4.5:1` + APCA `Lc` tracking), plus `light-dark(lightExpr, darkExpr)` branch-specific Light/Dark resolution.
- **CSS Proliferation Census (`DS01` / `DS07` / `DS08` via `drift.cssCensus`):** Inspect deduplicated stylesheet counts for `uniqueZIndexes` (flagging arbitrary spikes `>= 9999` or `> 10` unique layers), `uniqueBoxShadows`, `uniqueBorderRadii`, `uniqueFontSizes`, `uniqueFontFamilies`, `uniqueDurations`, `uniqueTimingFunctions`, `specificitySpikes` (`#id` selectors or compound depth `>= 4`), and **`opportunityWeightedCompliancePct`** (tokenized vs total tokenizable color/spacing/radius/font-size/shadow declarations), flagging `dsaf/css-proliferation` (`tier: "finish"`).
- **`DESIGN.md` Governance & 4-Vertex Triangulation (`DS01` / `DS09` / `DS10` / `DS12`):** When `DESIGN.md` is present, run `node ./scripts/audit-design-md.mjs DESIGN.md --json` (validating Schema A YAML frontmatter `{colors.*}`/`{spacing.*}`/`{rounded.*}` aliases or Schema B Markdown + `Agent Prompt Guide`, `dsaf/design-md-contrast-fail` Floor, and `dsaf/design-md-incomplete` Finish across Light/Dark parity, interactive state tokens, motion/RTL/focus, and the 7 design-intent sections) and include `--design-md DESIGN.md` in `audit-figma-diff.mjs` for 4-vertex triangulation (*Defined <-> Designed <-> Shipped <-> Documented Intent*).
- **Component Adoption, Prop Census & Story Coverage (`audit-adoption.mjs`, `DS04` / `DS07` / `DS08` / `DS10`):** Run `node ./scripts/audit-adoption.mjs <ds-root> --json` alongside `audit-tokens.mjs` to measure Mode S **`storyCoveragePct`** (`exportedComponentsCount`, `coveredComponentsCount`, `missingStories[]` matching `src/components/**` and `packages/*/src/**` exports against `*.stories.(js|jsx|ts|tsx|mdx)` files -> `dsaf/story-coverage-gap` Finish when `< 80%`), `.dsaf/rules.json` `deprecatedProps` usage (`dsaf/deprecated-prop-used` Reflex), and `{...props}` spread / inline-style / className override telemetry.
- **Manual DS architecture & parity checks:** 7-domain tier coverage (colors, typography, spacing, elevation/radius, motion, iconography, grid tokens) and High-Contrast / `forced-colors` mode parity.
- Record **Live CSS & Token Pairs** alongside DTCG token files (comparing CSS var consumers against `semanticOrphanCount` / orphan findings).

### Step 2. Live Component & Storybook Runtime Audit (`audit-runtime.mjs` + `audit-craft-slop.mjs`)
Never rely solely on counting `*.stories.*` filenames! When Storybook, docs preview, or local test harness is available:
- Start or target the local Storybook / showcase server read-only (Tier 0/2 per Step 0 confirmation).
- Run `node ./scripts/audit-runtime.mjs <storybook-or-preview-url> --live [--storybook <url|index.json>] [--routes /,/components] [--brand DESIGN.md] [--browser chromium|webkit] [--mask "<selectors>"] [--lighthouse] [--axe <path>] --json` across desktop (`1440px`), 200% zoom (`720x450`), mobile (`375px`), Light & Dark themes, `forced-colors: active`, and `prefers-reduced-motion`.
- **Outcome-Driven Storybook Readiness (`waitForStoryReadiness`):** Uses a deterministic pure-policy readiness gate evaluating `urlMatches`, `errorVisible`, `mainVisible && hasContent`, ended `renderPhase` with empty root, `pageLoaded && !previewStarted`, and explicit `storyId`-named backstop timeouts instead of brittle static sleeps.
- **5 Zero-Tolerance Browser Probes & WCAG 2.2 Behavioral Contracts:**
  - `auditDisabledHoverViaCdp` (`dsaf/runtime-disabled-hover`, Floor): forces `:hover` individually via Chromium CDP `CSS.forcePseudoState` on visible `:disabled` / `[aria-disabled="true"]` controls (skipping `pointer-events: none` subtrees) and diffs computed paint properties on the element, descendants, and `::before`/`::after`.
  - `auditDisabledCursorHitTest` (`dsaf/runtime-disabled-cursor`, Reflex): hit-tests center/quadrant sample points with `document.elementFromPoint(x, y)` on disabled controls, flagging resolved `cursor !== "default"` while tracking `pointer-events: none` sealed controls separately.
  - `auditModalEscapeStack` + `--browser webkit` (`dsaf/runtime-modal-stack`, Floor): tests `<dialog>`, `[role="dialog"]`, and `[role="alertdialog"]` across Chromium & WebKit for `aria-modal`/top-layer presence, nested `Escape` dismissal order, and focus restoration to the opening trigger.
  - `auditForcedColors` (`dsaf/runtime-forced-colors`, Floor): emulates `forced-colors: active` and verifies interactive controls and focus indicators retain non-empty borders/outlines.
  - **WCAG 2.2 & WAI-ARIA Behavioral Probes:** `2.4.11 Focus Not Obscured` (`evaluateFocusNotObscured` -> `dsaf/runtime-focus-obscured` Floor), `2.5.3 Label in Name` (`evaluateLabelInName` -> `dsaf/runtime-label-in-name` Floor), `2.5.2 Pointer Cancellation` (`evaluatePointerCancellation` -> `dsaf/runtime-pointer-cancellation` Floor), and `auditWaiAriaBehaviors` (`dialog`, `tabs`, `menu`, `combobox`, `switch`, `accordion` -> `dsaf/runtime-wai-aria-fail` Floor).
- **Deterministic Visual Craft, Multi-Page Consistency, Brand Drift & CWV Telemetry:** Inspect `craftQuality` & advisory `0..100` `slopScore` (`audit-craft-slop.mjs`: gray-on-color, concentric nested radii, sibling control height/centerline rhythm, typography craft checks, square-callout exception on `border-accent-on-rounded`), live `--brand <DESIGN.md>` verification (`dsaf/brand-drift-fail` Floor), multi-route `--routes` consistency (`dsaf/multipage-inconsistency` Reflex), anti-flaky screenshot stabilization (`--mask`, animation/transition/caret freeze, `document.fonts.ready`), core Top-20 component state coverage (`default`, `hover`, `focus-visible`, `active`, `disabled`, `error`, `loading`), minimum WCAG/APCA contrast (`>= 60` body, `>= 45` large, `>= 3.00:1` UI borders), `axe-core` count, `>= 44.0 px` mobile tap targets, `N-of-1` signatures, and expanded `captureWebVitals` (`tbtEstimateMs`, `renderBlockingCount`, `oversizedImages`, `fontDisplayIssues`, optional `--lighthouse`).

### Step 3. Governance, DX, Bundle & AI-Readiness Verification
Inspect directly (no guessed scores):
- Documentation quality & **Single-Owner Knowledge Hygiene (`DS08` / `DS10`)**:
  - Verify explicit *When to use / When NOT to use*, live code examples, content voice & tone, and a structured **`Design decisions`** table (`Decision | Chosen Pattern/Token | Rejected Alternatives | Owner | Rationale / Invariant | Revisit Trigger`) recording non-obvious architectural tradeoffs so settled decisions never silently drift.
  - **Single-Owner Knowledge Hygiene (`DS08` / `DS10`):** Confirm every canonical fact has **one single authoritative owner** (DTCG JSON owns token values; `DESIGN.md` owns visual intent & agent prompt constraints; component MDX/Storybook owns props & usage; CI guardrails own lint thresholds) — cross-link rather than copy-pasting drifting duplicate tables across multiple docs.
- Governance & distribution (`DS11`): Semver (`package.json`, `CHANGELOG.md`), RFC/proposal workflow, `CODEOWNERS`, deprecation/breaking-change policy, `exports` / `sideEffects` tree-shaking, bundle size budget checks, CI workflows, FR5 `N/A` ownership (`na_justifications` `{ reason, owner, verifiedBy, evidence? }`), and cryptographic SHA-256 `evidence` receipts in `.dsaf/waivers.json` / `scores.json` verified via `doctor.mjs` (`receipt_drift` / `--refresh-receipts`).
- AI readiness, standalone DS plugins & smart PR gating (`DS12`): `DESIGN.md` (emittable via `generate-guardrails.mjs --design-md`), installable DS Agent Plugin export (`dsaf guardrails --plugin` compiling `plugin.json`, `skills/<slug>-design/SKILL.md`, contrast-verified `DESIGN.md`, `tokens.css`, and `scripts/check-design-discipline.mjs`), `dsaf ds-manifest` (`dsaf-ds-manifest/1`), concern-routed `dsaf rules --for <paths> | --diff <baseRef>` (`dsaf-rules-for/1`), `AGENTS.md` / `CLAUDE.md` / `llms.txt` / Figma Code Connect mappings, `dsaf-hook.mjs` (`--gate pre-edit` / `post-edit`), lazy 13-tool MCP (`mcp-server.mjs` + `dsaf manifest --json`), churn-proof finding baselines (`dsaf baseline write`, `--finding-baseline`, `--scope new`, `--fail-on-new` + `resolvedBaselineEntries`), and 4-signal PR visual-impact diff classification (`dsaf classify-diff`, `dsaf check --changed <baseRef>` separating `"logic-only"`, `"appearance-only"`, and `"interaction-affecting"` diffs).

### Step 4. Synthesize Findings & Compute 3-Band `system` Scorecard
Run:
```bash
node ./scripts/compute-scorecard.mjs --input <audit-output/system/scorecard-input.json> --format markdown [--strict-na]
```
Enforce these mandatory integrity rules:
- **3-Band Anti-Prose Cap (`prose <= 40`):** Every criterion `DS01–DS12` optionally specifies (and is recommended to include) `bands: { prose, artifacts, verification }` (`0..40`, `0..40`, `0..20`); whenever supplied, `compute-scorecard.mjs` strictly enforces the cap so prose alone without at least one of shipped artifacts or verification proof (`artifacts === 0 && verification === 0`) caps score at `<= 1` (`max 40%`).
- **`AUTO` vs `MANUAL` & Volatility Tagging:** Tag every row `AUTO`, `MANUAL`, or `AUTO+MANUAL` and `FIXED` or `DYNAMIC`. Human-only proof (e.g., assistive-tech screen-reader usability testing, adoption survey, design review rituals) stays `MANUAL` / `"not tested"` until attached.
- **Root-Cause Splitting:** Link multiple independent Finding IDs per criterion (`DS01–DS12`) rather than merging distinct component or token bugs into one Finding ID. Record `Severity (reason)`, `Confidence (reason)`, `Effort (concrete basis)`, revert safety/command for `@Agent[fix]`, and `DS01–DS12` criterion IDs.
- **Self-Audit Publication Cap Notice:** Note clearly that unverified self-audits cap public maturity claims at **`L3`** (`L4–L5` require independent verification plus measured production telemetry).

### Step 5. Pause at `AWAITING_REVIEW` -> Execute Approved `FIX` -> Gate with `audit-diff.mjs`
- Write the 5-file dossier (`audit-output/system/00-..04-*.md`) + `scores.json` (`--format json`). If creating visual component specimen previews, clone `../resources/preview-shell.html` into isolated `draft/` and verify via `audit-runtime.mjs`.
- **Stop and request owner triage** on `@Human[decide]`, `@Human[manual]`, and `@Agent[fix]` rows before modifying any DS source file.
- After approved fixes land, re-run `audit-tokens.mjs`, `audit-adoption.mjs`, `audit-runtime.mjs`, `doctor.mjs` (verifying zero `receipt_drift` on SHA-256 `evidence` maps), and `compute-scorecard.mjs` (`after-scores.json`), then run:
```bash
node ./scripts/audit-diff.mjs --baseline <before-scores.json> --current <after-scores.json>
# Or gate PR findings without line-number churn against a dsaf-finding-baseline/2 snapshot:
node ./scripts/audit-diff.mjs --finding-baseline <baseline.json> --findings <audit-summary.json> --fail-on-new --json
```
Resolve or sign every regression row (`D-RT`, `OVRD-FSE`, `OVRD-EDC`, `OVRD-DPT`), clear any `dsaf/new-drift-finding` failures, and prune reported `resolvedBaselineEntries` before marking the audit complete.
