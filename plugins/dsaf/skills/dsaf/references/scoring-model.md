# Unified Deterministic Scoring Model and No-Silent-Regression Policy (`v2026.12.5`)

Load this reference during criterion scoring and baseline comparison in every mode (**Design System Mode (`Mode S`)**, **Conformance Mode (`Mode C`)**, **Product Mode (`Mode P`)**). Pair with `./scripts/compute-scorecard.mjs` and `./scripts/audit-diff.mjs` to guarantee zero arithmetic drift, strict evidence linkage, and mechanical regression blocking.

## 1. Discrete evidence scale (`0 / 1 / 2 / N/A`)

Every criterion across all three rubrics uses the same verifiable discrete scale:

| Score | Label | Exact Observable Requirement |
|---|---|---|
| **2** | **Pass** | Verified across audited scope with zero Blocker/Major/Moderate findings linked to this criterion (and for System `DS*` rows, at least one of `artifacts` or `verification > 0` is present; prose alone is blocked at score `<= 1`). |
| **1** | **Partial** | Works fundamentally or documented, with one or more verified **Moderate or Minor** findings (or capped due to missing runtime/Continuous Integration verification). **MUST cite linked Finding identifiers.** *(If citing a Blocker strictly as secondary impact rather than primary root cause, set `"secondary_impact": true` in JSON.)* |
| **0** | **Fail** | One or more verified **Blocker** or **systemic Major** findings (or complete absence of evidence across audited scope). **MUST cite linked Finding identifiers.** |
| **N/A** | **Not Applicable / Untested** | Does not apply to product topology OR blocked by confirmed Data Tier (for example post-submit flows at `T0`). Excluded from that pillar's denominator; **MUST supply `FR5` ownership metadata (`na_justifications[cid]: { reason, owner, verifiedBy, coversRemainderOnly? }`)**. |

### `FR5` mandatory `N/A` ownership contract (`v2026.12.5`)
Because `N/A` criteria are removed from a pillar's denominator and redistribute weight across remaining scored criteria, bare `"N/A"` entries can inflate scores. Every `"N/A"` score is governed by **`FR5`**:
- **`na_justifications` (`{ [cid]: { reason, owner, verifiedBy, coversRemainderOnly?, evidence? } }`):**
  - `reason`: Concrete, project-specific non-boilerplate justification (`>= 12` characters; rejects `"ok"`, `"n/a"`, `"not applicable"`, `"out of scope"`, `"todo"`, etc.).
  - `owner`: Named role or accountable person accepting the scope exclusion (non-boilerplate; rejects `"TBD"`, `"none"`, `"owner"`, etc.).
  - `verifiedBy`: Named reviewer, QA lead, or deterministic verification check confirming the exclusion applies (non-boilerplate).
  - `coversRemainderOnly?: boolean`: Optional flag marking exclusions covering only the unexamined remainder outside already-audited criteria, preventing broad `N/A` exclusions from masking uninspected product surfaces.
  - `evidence?: { [relPath]: "sha256:<64-hex>" }`: Optional cryptographic SHA-256 file hash map tying the `N/A` justification or waiver directly to verified source bytes. `doctor.mjs` & `audit-diff.mjs` enforce strict repository containment (`realpathSync`, rejecting traversal or external symlinks) and raise `receipt_drift` (`ACTION`) / `dsaf/waiver-receipt-drift` whenever an evidenced file changes or goes missing (`--refresh-receipts` previews updated hashes).
- **Warning vs. Strict Gate (`compute-scorecard.mjs`):**
  - **Default mode (backward-compatible):** Legacy or calibration inputs using bare `"N/A"` with only `reason` continue computing while emitting structured entries in `naWarnings` so unowned exclusions surface in review.
  - **`--strict-na` (`strictNa: true`):** Hard-rejects (`ScorecardError`, exit `1`) any `"N/A"` criterion lacking non-boilerplate `{ reason, owner, verifiedBy }` ownership metadata.

### Exact pillar and delta formula
For each pillar $p$ with assigned weight $W_p$ ($\sum W_p = 100$):
- $S_p = \sum$ numeric scores (`0`, `1`, `2`) of scored (non-`N/A`) criteria in pillar $p$.
- $M_p = 2 \times (\text{count of non-N/A criteria in } p)$.
- Pillar percentage $P_p = (S_p / M_p) \times 100\%$.
- Total normalized score (0 to 100): $\text{Total} = \frac{\sum (S_p / M_p) \times W_p}{\sum_{p \text{ scored}} W_p} \times 100$.
- **Per-Criterion Step Value (`+1` step = `0->1` or `1->2`):** $\Delta_{\text{step}}(p) = \frac{W_p}{M_p} \times \frac{100}{\sum_{q \text{ scored}} W_q}$. Roadmap point estimates MUST take exact values from `compute-scorecard.mjs` so track totals reconcile without double-counting shared criteria.

## 2. Grade bands, maturity ladder, and hard floors

### Grade bands (product and conformance readiness)
| Normalized Score (0–100) | Uncapped Grade | Meaning |
|---|---|---|
| **90.0 – 100.0** | **Grade A — Excellent / Production-Ready** | Class-leading usability, craft, or system conformance; minor polish only. |
| **75.0 – 89.9** | **Grade B — Good / Targeted Upgrades** | Solid foundation with clear, bounded improvement opportunities. |
| **60.0 – 74.9** | **Grade C — Fair / Noticeable Friction** | Usable, but clearly hurts efficiency, visual trust, or conformance. |
| **40.0 – 59.9** | **Grade D — Weak / Needs Restructuring** | Systemic structural, drift, or visual hierarchy failures. |
| **0.0 – 39.9** | **Grade F — Critical / Redesign Recommended** | Severe blockers or raw prototype quality. |

**Mandatory Hard Floor Cap (Product Usability & Visual UI):**
- **Usability:** Any verified **Blocker** in `U18` (Web Content Accessibility Guidelines — WCAG 2.2 Level AA) or causing **unrecoverable data loss / state corruption** caps readiness at `Hard Floor Capped — Remediation Required` regardless of numeric total.
- **Visual UI:** Any verified **Blocker** in `V05` (WCAG 2.2 Level AA `4.5:1` text / `3.00:1` UI borders), **horizontal overflow breaking usability**, or **mobile effective tap target `< 44.0 px`** caps readiness at `Hard Floor Capped — Remediation Required`.

### Design system maturity ladder (`Mode S` and conformance overview)
| Level | Score Range | Gate Requirements |
|---|---|---|
| **L0 — Ad-Hoc** | `0 – 19.9` | Inline styles / arbitrary values; no shared tokens or reusable primitives. |
| **L1 — Documented / Mentioned** | `20 – 39.9` | Style guides or docs exist (prose cap max `40%`), without automated tokens or Continuous Integration enforcement. |
| **L2 — Defined Baseline** | `40 – 59.9` | Core token files and base components exist, with manual governance and partial parity. |
| **L3 — Built & Shipped** | `60 – 74.9` | Token pipeline, core components, live Storybook/preview, and WCAG AA floor verified in runtime. *(Maximum public self-audit level without third-party verification.)* |
| **L4 — Measured & Enforced** | `75 – 89.9` | Zero unresolved regressions, W3C Design Tokens (DTCG) validation + drift lint + APCA/accessibility CI gates running on pull requests, measured adoption telemetry. |
| **L5 — Optimizing & Agent-Ready** | `90 – 100` | Multi-platform DTCG parity, automated design-to-code triangulation, live behavioral telemetry, external verification, and executable AI guardrails. |

### 3-band evidence cap (anti-prose-inflation rule for `system` audits)
Every `DS01–DS12` entry in `system` mode optionally records `bands: { prose, artifacts, verification }` (`0..40`, `0..40`, `0..20`):
- **Rule:** Documentation alone (`artifacts === 0 && verification === 0`) **CANNOT** score `2` (Pass): `compute-scorecard.mjs` rejects `score: 2` when structural artifacts and verification proof are both missing (`prose <= 40%` hard cap).
- Every `DS*` criterion additionally carries `check_type`: `"AUTO"` (verifiable via code, tokens, DOM, Storybook, CI), `"MANUAL"` (requiring human research, assistive-tech testing, counsel/design stewardship review), or `"AUTO+MANUAL"`, plus `volatility`: `"FIXED"` or `"DYNAMIC"`.

### 2b. Three-tier gate and controlled waiver model (`Floor` · `Reflex` · `Finish`)
Static, runtime browser/craft (`audit-runtime.mjs` + `audit-craft-slop.mjs`), edit-time hook (`dsaf hook`), and CI Static Analysis Results Interchange Format (SARIF 2.1.0 `--sarif` / `--github`) checks classify findings into three operational tiers:

| Tier | Policy | Inline Waiver Syntax | Rationale Requirement |
|---|---|---|---|
| **`Floor`** (`error`) | Non-negotiable baseline correctness, accessibility, focus, reduced motion, DTCG/`DESIGN.md` & live `--brand` drift (`dsaf/brand-drift-fail`), syntax punctuation contrast, static/Chrome DevTools Protocol disabled `:hover` (`dsaf/no-hover-on-disabled`, `dsaf/runtime-disabled-hover`), modal Escape stack & trigger focus restoration (`dsaf/runtime-modal-stack`), `forced-colors: active` borders/outlines (`dsaf/runtime-forced-colors`), WCAG 2.2 behavioral probes (`dsaf/runtime-focus-obscured` `2.4.11`, `dsaf/runtime-label-in-name` `2.5.3`, `dsaf/runtime-pointer-cancellation` `2.5.2`, `dsaf/runtime-wai-aria-fail`), broken images (`dsaf/runtime-broken-image`), and runtime script errors (`dsaf/runtime-script-error`). Inline `dsaf-ignore` never waives Floor; non-`meta` Floor rules can only be waived centrally when `dsaf.config.json` sets `"allowFloorWaivers": true` and the `.dsaf/waivers.json` entry includes `owner`, `approvedBy`, a non-expired `expires` (`YYYY-MM-DD >= today`), concrete rationale (`>= 12` characters), and either `files` (globs, without `file`/`snippetHash`) or `file` plus `snippetHash`. | Rejected (`dsaf/floor-waiver-rejected`) | Not applicable for inline ignores (central Floor waivers require `"allowFloorWaivers": true` in `dsaf.config.json` plus `owner`, `approvedBy`, non-expired `expires`, and concrete rationale `>= 12` characters in `.dsaf/waivers.json`) |
| **`Reflex`** (`warning`) | Model defaults, drift & runtime craft heuristics: static rules (hardcoded colors, `!important`, off-grid pixels, Tailwind brackets, skeleton contrast, Input Method Editor keydown guard, `disabled:cursor-pointer`, physical right-to-left properties, `:focus` without `:focus-visible`, `className` clobber, dark/spectral/component overrides, token-role mismatch, useless `hover:*`), adoption/baseline/receipt rules (`dsaf/deprecated-prop-used` from `.dsaf/rules.json` `deprecatedProps`, `dsaf/waiver-receipt-drift` when `.dsaf/waivers.json` / `scores.json` SHA-256 `evidence` hashes drift, `dsaf/new-drift-finding` on unbaselined findings under `--finding-baseline`), plus runtime craft/consistency rules (`dsaf/runtime-disabled-cursor`, `dsaf/craft-gray-on-color`, `dsaf/craft-concentric-radius`, `dsaf/craft-control-rhythm`, `dsaf/craft-cramped-padding`, `dsaf/craft-tight-leading`, `dsaf/craft-line-length`, `dsaf/craft-heading-skip`, `dsaf/craft-tiny-text`, `dsaf/craft-text-occlusion`, `dsaf/craft-clipped-overflow`, `dsaf/multipage-inconsistency`). | `/* dsaf-ignore <rule-id> -- <reason> */` (or `.dsaf/waivers.json` with `owner`, `reason >= 12` characters, and either `files` or `file` + `snippetHash`; SHA-256 `evidence` applies to scorecard `waivers` / `na_justifications`) | Concrete, project-specific rationale `>= 12` characters (boilerplate like `ok`/`todo`/`legacy` fails `dsaf/waiver-reason-weak`); verify scorecard SHA-256 receipts via `dsaf doctor` |
| **`Finish`** (`note`; `warning` for `dsaf/unused-ignore`) | Craft polish, adoption/story cues, advisory AI-slop tells & cleanup hygiene (semantic orphan tokens, `DESIGN.md` completeness gaps, stylesheet proliferation census spikes, `dsaf/adoption-low` when `totalOpportunities >= 10 && componentAdoptionPct < 50`, `dsaf/story-coverage-gap` when Mode S `storyCoveragePct < 80`, heading stragglers `dsaf/craft-heading-orphan`, `dsaf/craft-justified-text`, `dsaf/craft-all-caps-body`, `dsaf/craft-edge-flush`, advisory `0..100` `dsaf/slop-ai-tell` with square-callout exception on `border-accent-on-rounded`, stale waivers). Advisory under default profiles; can be promoted to `Reflex` (`"warn"`) or `Floor` (`"error"`) in `dsaf.config.json` `rules` (`"ruleId": "warn" \| "error"`). | Tracked by `--report-unused-ignores` | Remove stale `dsaf-ignore` directives once resolved |

## 3. Rubric 1: usability (`U01–U18` across 6 pillars)

| Pillar | ID | Criterion | Core Audit Anchors |
|---|---|---|---|
| **P1 Onboarding & Value Clarity** | **U01** | 5-Second Value Clarity | Purpose, audience, primary call-to-action unmistakable on first render. |
| | **U02** | First-Time Onboarding & Empty States | Actionable empty states, clear starting step, progressive disclosure. |
| | **U03** | Contextual Help & Self-Service | Inline hints, format examples, jargon explanation, rescue paths. |
| **P2 Information Architecture, Navigation & Mental Model** | **U04** | Information Architecture | Grouping, hierarchy depth, screen decomposition match user mental models. |
| | **U05** | Wayfinding & Information Scent | Labels predict destinations; active location and back/home paths clear. |
| | **U06** | Search, Filtering & Sorting | Accent/diacritic tolerance, clear zero-result states, quick filter reset. |
| **P3 Efficiency & UX Laws** | **U07** | Laws of UX (Fitts, Hick, Miller) | Reachable target sizing, controlled choices, chunked cognitive load. |
| | **U08** | Interaction Effort & Smart Defaults | Minimal step/field count, zero redundant re-entry, sensible defaults. |
| | **U09** | Power-User Ergonomics | Keyboard-first navigation, shortcuts, batch actions, quick copy, repeat accelerators. |
| **P4 Feedback, Errors & Recovery** | **U10** | Responsive Feedback (< 400 ms) | Perceived responsiveness, loading/progress indicators, clear confirmations. |
| | **U11** | Error Prevention & Validation | Constraints upfront, inline errors stating what/why/how to fix. |
| | **U12** | Data Preservation & Undo | Input retained across errors/navigation; clear confirmation & safe undo. |
| | **U13** | 7-State Edge Matrix Resilience | Empty, slow, 100+ dense, interrupted, server error, complete, offline/expired. |
| **P5 Consistency, Content & Trust** | **U14** | Language, Microcopy & Localization | User vocabulary, clean translations/dates/numbers, zero AI-copy slop. |
| | **U15** | Platform Conventions & Parity | Internal consistency, native platform norms, category parity. |
| | **U16** | Trust, Transparency & Control | Clear permissions/pricing/commitments, zero dark patterns, clean exits. |
| | **U17** | Cross-Session & Device Continuity | Draft persistence, resumable flows, link/device handoff. |
| **P6 Accessibility (Hard Floor)** | **U18** | WCAG 2.2 AA & Inclusive Context | Keyboard/focus, `2.4.11` Focus Not Obscured, `2.5.3` Label in Name, `2.5.2` Pointer Cancellation, modal Escape stack & WAI-ARIA behaviors, `forced-colors: active`, light/dark contrast, 200% reflow, `>= 44px` mobile targets, non-color cues. |

**Domain Weight Presets:** `dev_b2b` (10/20/25/20/10/15) · `consumer_mobile` (20/15/20/15/15/15) · `commerce_forms` (15/15/20/25/10/15) · `content_docs` (15/25/15/10/20/15) · `balanced` (15/18/20/18/14/15).

## 4. Rubric 2: visual UI (`V01–V11` across 6 pillars)

| Pillar | ID | Criterion | Core Audit Anchors |
|---|---|---|---|
| **P1 Hierarchy & Focal Clarity** | **V01** | 3-Second Focal & Grayscale Test | Primary focal anchor matches top user goal; hierarchy holds in grayscale. |
| | **V02** | Functional Zoning & Scanning Flow | Clear visual regions without border clutter; natural priority flow. |
| **P2 Typography & Rhythm** | **V03** | Typography, Modular Scale & Rhythm | Font/weight discipline, scale ratios, leading (`>= 1.35` prose), measure (`35–80ch`), heading hierarchy & orphan balance, diacritics, `tabular-nums`. |
| **P3 Color & Perceptual Contrast** | **V04** | Semantic Color Roles & Harmony | Clear canvas/surface/border/ink/accent/status roles without hue clashes or low-chroma gray text on chromatic fills. |
| | **V05** | WCAG 2.2 AA & APCA Contrast (Hard Floor) | `>= 4.5:1` text (incl. `:hover` & `pixelBehind`), `>= 3.00:1` UI borders (WCAG `1.4.11`), `forced-colors: active` preservation, APCA `Lc` targets, clean Light/Dark layering. |
| **P4 Grid, Spacing & Alignment** | **V06** | Grid Geometry & Gestalt Proximity | Consistent 4/8 px spacing, distinct macro/micro whitespace, non-cramped padding, zero edge-flush cards or box-in-box clutter. |
| | **V07** | Axis Alignment & Concentric Radii | Crisp axes/baselines, equal-height/centerline sibling controls, concentric nested radii, balanced visual weight. |
| **P5 Brand Craft & Motion** | **V08** | Authentic Craft & Anti-"AI Slop" | Passes 5-Line Brand Direction, `--brand DESIGN.md` live check & Template Swap Test; zero advisory AI-slop clusters (respecting square-callout exception) or numeric/copy slop. |
| | **V09** | Elevation, States & Motion | Coherent depth, hover/active/focus-visible (constant `border-width` + `outline`), zero disabled `:hover`/pointer cursor, zero `transition: all`/layout animation, `min-height: 1lh` error slots, zero `opacity: 0` at rest, 0 CLS, Core Web Vitals telemetry (`tbtEstimateMs`), reduced-motion. |
| **P6 Design System & Resilience** | **V10** | 3-Tier System & Component Consistency | Primitive -> Semantic -> Component tokens, 4-level button hierarchy, unified icon family & stroke weight. |
| | **V11** | Extreme Content & Viewport Resilience | Zero overflow/clipping under accented stress copy, 200% zoom, `375px` mobile; `overflow-x: clip`, no `100vw`, `minmax(0, 1fr)`. |

**Accessible Perceptual Contrast Algorithm (APCA) Reference (`audit-tokens.mjs` / `audit-runtime.mjs` vs. Craft Targets):** Automated scripts enforce WCAG 2.2 Level AA (`>= 4.5:1` text in DTCG/`axe` and `>= 3.00:1` UI borders) and report APCA warnings (`apcaWarnings` / `apca.lowWarnings`) when `|Lc| < 60` for body copy (12 to 16px) or `|Lc| < 45` for large headings (`>= 24px` or `18.66px` bold); `|Lc| >= 75` for 14 to 16px body prose and `APCA >= Lc 30` for non-text icons/borders are manual editorial/visual craft targets.

### WCAG 1.4.11 Non-Text Contrast and Independent-Cue Verification (`DR2` Suppression Test in `V05` / `DS06`)
Interactive UI components, boundaries, focus rings, and active/selected states must satisfy WCAG 2.2 SC `1.4.11` (`>= 3.00:1` against adjacent colors; `>= 4.5:1` for text cues):
- **Independent-Cue Verification (`DR2` Suppression Test):** Whenever evaluating a borderline boundary, focus indicator, or active state treatment, **suppress the treatment under review** in isolation (for instance hide or zero out that border, shadow, or surface fill) and verify that an **independent cue remains meeting `>= 3.00:1` (non-text) or `>= 4.5:1` (text)** against its adjacent background.
- **Non-Exemption Rule:** Multiple sub-threshold cues **never exempt each other**. Pairing a `1.5:1` input border with a `1.4:1` surface tint or soft `2.0:1` shadow still fails WCAG `1.4.11` unless at least one standalone visual cue clears the full `>= 3.00:1` (`>= 4.5:1` text) floor independently.

**Domain Weight Presets:** `dev_b2b` (20/20/18/20/10/12) · `consumer_brand` (20/15/18/17/20/10) · `content_docs` (18/27/18/15/10/12) · `balanced` (18/18/18/18/14/14).

## 5. Rubric 3: design system and product conformance (`DS01–DS12` across 4 pillars)

| Pillar | ID | Criterion | Core Evidence & Scope | Volatility / Check |
|---|---|---|---|---|
| **P1 Foundations & Tokens** | **DS01** | 3-Tier Token Architecture | Primitive -> Semantic -> Component hierarchy (`componentScopedCount`), spacing/type/elevation scales | `FIXED` / `AUTO` |
| | **DS02** | W3C DTCG Conformance & Reference Integrity | `$value`/`$type` conformance, `{alias}` & `$ref` resolution, zero circular/unresolved references (`blockingIssues`) | `DYNAMIC` / `AUTO` |
| | **DS03** | Modern Color & Multi-Mode Parity | OKLCH/P3 support (`modernColorCount`) + Light/Dark parity (`dtcgModes`); High-Contrast / `forced-colors` inspection | `DYNAMIC` / `AUTO` |
| **P2 Component Architecture & Accessibility** | **DS04** | Core Component Coverage & APIs | Coverage of core primitives (Button, Input, Select, Dialog, Table, Tabs, Toast, Nav), cohesive properties & `deprecatedProps` hygiene (`audit-adoption.mjs`) | `FIXED` / `AUTO` |
| | **DS05** | Variant & Interactive State Matrix | Complete hover, focus-visible, active, disabled, loading, error states across light/dark | `FIXED` / `AUTO` |
| | **DS06** | Baked-In WCAG 2.2 AA + APCA | Runtime verified `0` axe errors, WCAG `>= 4.5:1` / `>= 3.00:1`, APCA `Lc` floors, `forced-colors: active`, modal Escape stack, disabled `:hover`/cursor probes, WCAG 2.2 `2.4.11`/`2.5.3`/`2.5.2` + WAI-ARIA pattern probes, `>= 44px` touch & keyboard traps | `FIXED` / `AUTO` |
| **P3 Conformance & Drift** | **DS07** | Token Compliance & Component Adoption | High token compliance % + opportunity-weighted design system component adoption % (`dsInstances` vs raw HTML `<button>/<input>/<select>/<textarea>/<dialog>/<table>`), minimal rogue hex/rgb/off-grid spacing or orphan tokens | `FIXED` / `AUTO` |
| | **DS08** | Override Hygiene, Property Census & `N-of-1` Consolidation | Low `!important`, `{...props}` spread & color/spacing property overrides (`audit-adoption.mjs`); unified button/input/card DOM signatures | `FIXED` / `AUTO` |
| | **DS09** | Design-to-Code Triangulation | Parity across Defined (DTCG/docs) `<->` Designed (Figma/Code Connect) `<->` Shipped (DOM/Storybook) `<->` `DESIGN.md` | `FIXED` / `AUTO+MANUAL` |
| **P4 Governance, Developer Experience & AI Readiness** | **DS10** | Docs, Storybook & Story Coverage | Live Storybook/catalog, Mode S `storyCoveragePct` (`missingStories[]`), When-to-use / Do & Don't, content voice & tone | `FIXED` / `AUTO` |
| | **DS11** | Governance, Versioning, Receipts & Budgets | Semver discipline, RFC process, changelog, CI/CD, bundle size budgets, SHA-256 `evidence` receipts on waivers/`na_justifications` | `FIXED` / `AUTO+MANUAL` |
| | **DS12** | AI Guardrails, Plugins, Baselines & Pull Request Gates | Agent rule files (`AGENTS.md`, `llms.txt`), `dsaf ds-manifest` (`dsaf-ds-manifest/1`), concern-routed `dsaf rules --for` / `--diff`, installable design system agent plugin (`dsaf guardrails --plugin`), executable design/copy lint, `--format dense` / lazy 16-tool MCP, churn-proof finding baselines (`dsaf-finding-baseline/2`), 4-signal pull request visual-impact diff classifier (`--changed <baseRef>`), and mechanical `audit-diff` + CLI cost budgets (`scripts/command-costs.json`) | `DYNAMIC` / `AUTO` |

**Weight Presets (`P1..P4`):** `ds_core` (`30/30/20/20`) · `product_conformance` (`20/25/35/20`) · `balanced` (`25/25/25/25`).

**System Hard Floor:** Any verified Blocker in `DS06` (baked-in accessibility) or systemic circular/broken token compilation in `DS02` caps System Readiness at `Hard Floor Capped — Remediation Required`.

## 6. No-silent-regression policy (`audit-diff.mjs`)

Regressions between two runs (`baseline-scores.json` -> `current-scores.json` of matching engine major.minor version) are NEVER silently averaged away by gains elsewhere. Any criterion score drop is surfaced by `node ./scripts/audit-diff.mjs`:

| Cause Category | Tag | Eligible Criteria | Approver Required? |
|---|---|---|---|
| `rubric-tightened` | `D-RT` | `DYNAMIC` only | No (must cite updated external standard) |
| `fix-side-effect` | `OVRD-FSE` | `FIXED` or `DYNAMIC` | Yes (explicit human sign-off or rollback) |
| `external-dependency-change` | `OVRD-EDC` | `FIXED` or `DYNAMIC` | Yes |
| `deliberate-policy-tradeoff` | `OVRD-DPT` | `FIXED` or `DYNAMIC` | Yes (written rationale + follow-up) |
| `unresolved` | `UNRESOLVED` | Any | Blocks release (`exit 1`) |

Run `node ./scripts/audit-diff.mjs --baseline <old.json> --current <new.json>` (add `--allow-regressions` ONLY after recording signed override rows).

### Churn-proof finding baselines, SHA-256 receipts, visual-impact diff classification, and agent-native telemetry (`v2026.12.5`)
- **Churn-Proof Finding Baselines (`dsaf baseline write` / `--finding-baseline` / `--scope new` / `--fail-on-new`):** To prevent line-number churn from invalidating legacy debt baselines when blank lines or unrelated functions move, `audit-diff.mjs` derives line-number-free stable identities (`{ ruleId, tier, file, snippetHash, occurrence, preciseHash? }` in `dsaf-finding-baseline/2`, keyed by rule identifier, normalized snippet hash, and occurrence; legacy `dsaf-baseline/1` files using `::` keys remain readable):
  - Write a canonical `dsaf-finding-baseline/2` snapshot via `dsaf baseline write --out <path>` (or `node ./scripts/audit-diff.mjs --write-baseline <path> --findings <audit-summary.json>`), then filter pull request runs via `--finding-baseline <path> --scope new --fail-on-new` (`dsaf-baseline-diff/1`). Exits `1` whenever genuinely new unbaselined findings (`dsaf/new-drift-finding`) appear while reporting **`resolvedBaselineEntries`** so obsolete baseline rows can be pruned.
- **Cryptographic SHA-256 Receipts (`doctor.mjs`, `audit-diff.mjs`, `.dsaf/waivers.json`, `scores.json`):** `waivers` and `FR5` `na_justifications` entries may attach `evidence: { "<relPath>": "sha256:<64-hex>" }`. `computeFileReceipt` / `verifyReceiptMap` enforce strict `realpathSync` repository containment (rejecting absolute paths, `..` traversal, and external symlinks) and `doctor.mjs` flags `changed`, `missing`, or `malformed` receipts as **`receipt_drift`** (`ACTION`, rule `dsaf/waiver-receipt-drift`). Run `dsaf doctor --refresh-receipts` to preview refreshed receipt maps read-only before re-attesting intentional source edits.
- **Static Visual-Impact Diff Classifier (`dsaf classify-diff` / `dsaf check --changed <baseRef>`):** Evaluates unified `git diff` hunks across UI/style surfaces using 4 weighted signals: CSS property lines in style context (**×3**), design token references `var(--...)` / `*Vars.*` / `{colors.*}` (**×2**), style-surface files (`*.css`, `*.scss`, `*.stylex.*`, `tokens/**`, `DESIGN.md`) (**×3 per file**), and JSX/HTML/Vue/Svelte structural tags or Tailwind `className`/`class` edits (**×1**, capped at 10), while ignoring non-UI files (`.github/`, `scripts/`, `*.test.*`, `*.spec.*`). Routes pull requests into `"logic-only"` (skip heavy browser runtime), `"appearance-only"` (tokens + contrast + visual diff), or `"interaction-affecting"` (when `pointer-events`, `cursor`, `overflow`, `position`, `z-index`, `display`, `touch-action`, `visibility`, `inset`, `top`/`left`/`right`/`bottom`, `tabindex`, `disabled`, or `aria-hidden` change: run full runtime + keyboard + disabled hover/cursor + modal/hit-target probes).
- **Agent-Native Manifests, Concern-Routed Rules, Lossless Dense Output & Cost Budgets (`v2026.12.5`):**
  - **Single-Source Command & MCP Manifest (`command-manifest.mjs`, `dsaf manifest --json`):** Exposes canonical `CLI_COMMANDS` and all 16 `MCP_TOOL_DEFINITIONS` from a zero-heavy-import metadata module enforced against startup and import budgets by the repository's own test suite (`scripts/command-costs.json` and `scripts/verify-repo.mjs`, which are not in the npm package), alongside lazy-load async MCP execution (`mcp-server.mjs`).
  - **Design System Machine Contract & Concern-Routed Rules (`ds-manifest.mjs`, `dsaf ds-manifest`, `dsaf rules [--for <paths>] [--diff <baseRef>]`):** Emits non-scoring `dsaf-ds-manifest/1` repository state and concern-filtered `dsaf-rules-for/1` rule/token/`DESIGN.md` subsets scoped strictly to the touched file domains.
  - **Lossless `--format dense` Compression (`formatDenseOutput` in `ci-report.mjs`):** Cuts output size `>= 50%` vs. formatted JSON across `audit-pipeline.mjs`, `audit-tokens.mjs`, `dsaf-hook.mjs`, `ds-manifest.mjs`, and MCP (`format: "dense"`) while preserving 100% of `ruleId`, `tier`, `file:line`, `measured/expected`, `fix`/`help`, `personaIds`, and verdict counts.
  - **Installable Design System Plugin & Offline Vibe Evals:** `dsaf guardrails --plugin` compiles standalone agent plugins (`plugin.json`, `SKILL.md`, contrast-verified `DESIGN.md`, `tokens.css`, `check-design-discipline.mjs`), while repo-only `benchmarks/vibe-evals/` (excluded from npm tarballs) benchmarks 12 paired prompts across all 4 Surface Modes offline without language model API keys.
