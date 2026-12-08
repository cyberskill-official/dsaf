---
name: dsaf
description: "DSAF v2026.12.2 — Unified Design System & Product UX/UI Audit Framework. Auto-detects target topology (Mode S Design System core, Mode C Product-on-DS conformance & drift, Mode P Product UX/UI) and Surface Mode (Persuade / Operate / Read / Experience); enforces mandatory Step 0 Read-Only Recon & Clarification Gate; runs deterministic Node ESM + Playwright verification (W3C DTCG validation + multi-platform export to dtcg/css/tailwind-v4/ios-swift/android-xml, Light/Dark/light-dark() contrast, Machado 2009 protan/deutan/tritan CVD & tonal grades, DESIGN.md interleaved YAML/export/diff/external-refs/WCAG+APCA/4-vertex Figma diff, 26 zero-dep static HTML/JSX a11y rules, Forensic Browser 2.0 with open Shadow DOM piercing, pixel-diff focus 2.4.7/2.4.13, 1.4.12/200% zoom/400% reflow/table-headers/dark-patch/diacritic/iOS-input+contenteditable/hover-invalid/Zero-JS across Chromium/Firefox/WebKit, 20-pattern behavioral WAI-ARIA APG, surface-calibrated accent budget, craft & AI-slop, Mode S RSC/registry/transitive peer graph/gzip/Shadow ::part() checks, 5-way & bilingual parity, llms.txt/llms-full.txt, motion token guard, churn-proof baselines, SHA-256 receipts, CI Honesty Verdict, PR diff classifier, SARIF 2.1.0, expanded Floor auto-fix); provides dsaf manifest, ds-manifest, rules --for, --format dense, dsaf guardrails --llms-txt/--llms-full/--plugin, dsaf inspect (--patch/--interactive), and lazy 16-tool stdio MCP (dsaf mcp); produces Dual-Track previews and enforces 3-tier Floor/Reflex/Finish gates (124 rules). Use whenever auditing, reviewing, scoring, validating, or redesigning any design system, token pipeline, component library, product UI/UX, accessibility, layout, or visual craft."
---

# DSAF — Design System & Product UX/UI Audit Framework (`v2026.12.2`)

Repo-adaptive, evidence-first audit and redesign workflow for AI coding agents and engineers across products with or without a formal design system — deriving density, visual identity, domain weights, and transformation ambition strictly from measured evidence.

**Response Language Mirroring Rule:** Mirror the **user's conversation language** in every clarification brief, report (unless overridden), and localized preview label.

---

## 1. Command Routing & Progressive Reference Loading

Supports natural-language prompts or `/dsaf [audit | system | conformance | product | usability | visual | full | scan | fix] [--auto] <target>` (CLI: `node ./scripts/audit-pipeline.mjs <target> --out <dir>` or `dsaf manifest --json` for machine-readable command discovery). Load **only** the references required for the active stage:

| Stage / Topology | Reference File(s) & Tooling | Purpose |
|---|---|---|
| **Step 0 — Fast Recon & Clarification Gate** *(mandatory first)* | [step0-intake.md](./references/step0-intake.md) + `recon.mjs`, `doctor.mjs`, `classify-visual-diff.mjs`, `ds-manifest.mjs` | 30s Tier 0 read-only recon (topology `S/C/P`, Surface Mode, live UI themes, `375px` clip, `T2-Mock`, Maturity `1–3`, `DESIGN.md`, SHA-256 `receipt_drift`, `--changed <baseRef>`, `ds-manifest`) + 1-turn Clarification Brief |
| **Unified Scoring & CI Gates** *(all modes)* | [scoring-model.md](./references/scoring-model.md) + `compute-scorecard.mjs`, `audit-diff.mjs`, `audit-pipeline.mjs`, `ci-report.mjs`, `dsaf-hook.mjs`, `classify-visual-diff.mjs` | `U01–U18`, `V01–V11`, `DS01–DS12` (`0/1/2/N/A`, prose cap `<= 40%`, FR5 `--strict-na`, WCAG 1.4.11 DR2), `Floor/Reflex/Finish` waivers & SHA-256 receipts, churn-proof `--finding-baseline`/`--scope new`/`--fail-on-new`, `--changed <baseRef>`, `--sarif`/`--github`, `--format dense`, `pre-edit`/`post-edit` hooks, No-Silent-Regression gate |
| **`Mode S` — Design System Core** | [mode-system.md](./references/mode-system.md) + `audit-tokens.mjs`, `audit-adoption.mjs`, `audit-design-md.mjs`, `audit-figma-diff.mjs`, `audit-runtime.mjs --storybook`, `audit-craft-slop.mjs` | DTCG & `light-dark()` contrast, CSS census, `storyCoveragePct`, RSC barrels, `registry.json`, transitive peer graph, gzip budgets, `::part()` tokens, 5-way & bilingual parity, `llms.txt`/`llms-full.txt`, `DESIGN.md`, 3/4-vertex Figma diff, 20 behavioral APG patterns, craft/AI-slop, `SCAN -> Owner Gate -> FIX -> VERIFY` |
| **`Mode C` — Product Conformance & Drift** | [mode-conformance.md](./references/mode-conformance.md) + `audit-tokens.mjs`, `audit-adoption.mjs`, `audit-design-md.mjs`, `audit-figma-diff.mjs`, `audit-runtime.mjs --live`, `audit-craft-slop.mjs` | Token compliance %, scale drift (`exact/near/novel`), CSS census, opportunity-weighted DS adoption % vs raw HTML, `{...props}` & overrides, `--brand <DESIGN.md>`, `--routes` consistency, `N-of-1` clusters, 4-vertex triangulation, runtime/craft probes |
| **`Mode P` / `C` — Round 1 Usability** | [mode-product-ux.md](./references/mode-product-ux.md) | Uncapped 5-axis personas (`8+`), uncompressed cognitive traces, 7-state + Agentic AI + reordering matrices, 5 edge datasets (`T2–T3`), AI-copy tells, WCAG 2.2/20-APG behavioral probes, flow previews, Visual UI Handoff Constraints |
| **`Mode P` / `C` — Round 2 Visual UI** | [mode-product-ui.md](./references/mode-product-ui.md) + `generate-guardrails.mjs`, `audit-design-md.mjs`, `audit-craft-slop.mjs` | 5-Line Brand Direction + Template Swap Test, Screen Anatomy, WCAG 2.2 + `pixelBehind` + APCA `Lc` + `forced-colors`, Modality Reduced Motion, Press-Only-Paints, Concentric Radii, craft & `0..100` AI-slop engine, 3-tier tokens, Starter DS Spec, `DESIGN.md`, `+SG` & `--plugin` |
| **Preview Shell & Runtime Verifier** | [preview-shell-contract.md](./references/preview-shell-contract.md) + [preview-shell.html](./resources/preview-shell.html) + `audit-runtime.mjs`, `audit-craft-slop.mjs` | Unified 1-file comparison shell (`View · Viewport · Theme · State · Pins`) + `chromium\|firefox\|webkit` Forensic Browser 2.0 (Shadow DOM piercing, pixel-diff focus `--focus-aaa`, `1.4.12`/`200%` zoom/`--reflow-400`, dark light-patch, diacritics/iOS/hover-invalid, `--zero-js`, surface `--max-accent-area`, `--annotate-failures`, `--inline-screenshots`, `--mask`, `--brand`, `--routes`, `N-of-1`, `--lighthouse`) |
| **Agent-Native CLI & Lazy 16-Tool MCP** | `command-manifest.mjs`, `ds-manifest.mjs`, `generate-guardrails.mjs`, `setup.mjs`, `update.mjs`, `generate-personas.mjs`, `fix-floor.mjs`, `mcp-server.mjs` | Single-source `dsaf manifest --json`, `dsaf ds-manifest` (`dsaf-ds-manifest/1`), concern-routed `dsaf rules --for <paths> \| --diff <baseRef>`, `--format dense` output, `dsaf guardrails --plugin` & `--llms-txt`/`--llms-full`, `dsaf inspect --patch/--interactive`, `design-md export/diff`, and lazy 16-tool `dsaf mcp` |

---

## 2. Mandatory Step 0 — Pre-flight Clarification Gate

Before executing ANY audit mode or creating `audit-output/` or `draft/`:

1. **Fast Read-Only Recon:** Run `node ./scripts/recon.mjs <target> --out <tmp/recon.json>` (plus live Tier 0 DOM check if URL running) to detect mode (`S/C/P`), Surface Mode, stack, live themes (never regex dead CSS), `375px` clipping, `T2-Mock` cloud write risk, and UI Maturity `1–3`.
2. **Pause ONCE on Missing/Ambiguous Parameters:** Confirm Target Mode (`S/C/P`), Scope (`US/UI/DS/Full`), Viewports (`1A–1D`), Data Tier (`T0–T3`), Ambition (`L1–L3/+SG`), and Depth/Baseline (`Q/D+diff`) using **Concrete Options · Trade-offs · Recommendations** in the user's language, saving ONLY recon output and the Brief beforehand.
3. **Bypass Safety Lock:** Skip pausing ONLY when complete parameters are given upfront or `--auto` is requested. If bypassed WITHOUT a confirmed Data Tier, **strictly lock to Tier 0 (Strict Read-Only) — even on `localhost`**.

---

## 3. Unified Execution Lifecycle

1. **Multi-File Dossier Default:** Emit `audit-output/<scope>/00-..04-*.md` + `draft/` + `scores.json`; never truncate Blocker/Major/Moderate specs or tail walkthrough traces.
2. **Mode Chaining:** `Mode S` (`audit-tokens.mjs` + `audit-adoption.mjs` + runtime -> `DS01–DS12` -> Owner Review -> `FIX` -> `audit-diff.mjs`); `Mode C` (`usability` -> Handoff Constraints -> `visual-ui` + conformance -> `draft/` + backlog); `Mode P` (`usability` -> sign-off -> `visual-ui` -> optional Starter DS Spec / `DESIGN.md` + Dual-Track `draft/`).
3. **Post-Signoff Handoff & Guardrails:** Edit repo source ONLY after explicit owner sign-off. Deliver target file edits, **Kept Wiring Inventory** (`a[href]`, `form`, `[name]`, `[id]`, `[data-testid]`), **Repo Lint & Test Scan**, and executable guardrails via `generate-guardrails.mjs` (`.dsaf-guardrails/` or `--plugin` standalone DS agent plugin).
4. **Re-Evaluation, Baselines & PR Diff Gate:** Block score drops via `audit-diff.mjs`, freeze legacy debt with churn-proof `dsaf-finding-baseline/2` (`dsaf baseline write` / `--finding-baseline` / `--scope new` / `--fail-on-new` reporting `resolvedBaselineEntries`), verify SHA-256 `evidence` receipts (`doctor --refresh-receipts`), and scope PRs via `dsaf classify-diff` / `--changed <baseRef>` + `dsaf rules --for` / `--diff`.

---

## 4. Non-Negotiable Guardrails

- **Rendered Evidence & Deterministic Script Proof First:** Never evaluate visual polish, contrast, or system compliance from static prose/filenames alone. Wait `>= 1s` (`waitForStoryReadiness` on Storybook) before measuring `pixelBehind`, WCAG 2.2 AA (`>= 4.5:1` text + `:hover`, `>= 3.00:1` UI borders) + APCA `Lc`, 5 zero-tolerance browser probes, WCAG 2.2 behavioral & WAI-ARIA probes, `audit-craft-slop.mjs`, `--brand <DESIGN.md>`, `--routes`, `--mask` stabilized screenshots, `>= 44.0 px` mobile targets, RTL, `--cdp`, `N-of-1`, and CWV (`tbtEstimateMs`, `--lighthouse`).
- **3-Band Anti-Prose Cap & FR5 `N/A`:** On `Mode S`/`Mode C`, prose alone (`bands.prose <= 40`) NEVER awards passing scores without verified artifacts or runtime/CI proof; scores `< 2` must link Finding IDs; `N/A` requires FR5 `{ reason, owner, verifiedBy }` (`--strict-na`).
- **4-Tier Data Safety & Draft Isolation:** Strictly honor `T0–T3` + `T2-Mock` (`realCloudWrites === 0`); zero real payments, zero external production/payment clicks, zero real PII, zero source edits prior to sign-off.
- **Zero Mega-Merging & Anti-"AI Slop":** Split distinct root causes into separate Finding IDs; include 3 separate rationales (`Severity`, `Confidence`, `Effort`) for 100% of findings; zero Sec 5 `<->` Appendix duplication; enforce CSS anti-slop (`overflow-x: clip`, zero `100vw`, no `transition: all`/layout transitions, `minmax(0, 1fr)`, `min-height: 1lh` error slots, equal inline control heights, zero `opacity: 0` at rest) and copy anti-slop.
- **Canonical Preview Shell & Cross-File Reconciliation:** Clone [preview-shell.html](./resources/preview-shell.html) for every `draft/<slug>.html`, verify 100% via `audit-runtime.mjs`, confirm disk artifacts exist, and reconcile scorecard deltas via `compute-scorecard.mjs`.
- **Anti-Anchoring Dual-Agent & Fresh-Context Review:** Isolate unanchored qualitative design/UX review (**Assessment A**) from deterministic scripts (**Assessment B**) when subagents exist, and review `draft/` in fresh context (`recapture | rebuild | fix | ship`); inline runs must declare `⚠️ DEGRADED: single-context (<reason>)` in `review_provenance`.
- **Three-Tier Gate & SHA-256 Receipts:** `Floor` findings are unwaivable; `Reflex` findings require `>= 12`-char concrete `dsaf-ignore` rationales or `.dsaf/waivers.json` SHA-256 `evidence` (`doctor --refresh-receipts` enforces repo containment); `Finish` cues are advisory (`--report-unused-ignores`).

---

## 5. Static Integrity Self-Check

```bash
node ./scripts/check-integrity.mjs
```
