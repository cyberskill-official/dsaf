---
name: dsaf
description: "DSAF v2026.12.15 (Design System Audit Framework). Audits design systems (Mode S), product conformance (Mode C), and standalone product UI/UX (Mode P) across Persuade, Operate, Read, and Experience Surface Modes, starting with Step 0 read-only reconnaissance. Verifies with deterministic Node.js scripts and optional Playwright: W3C Design Tokens (DTCG), light/dark contrast, color vision deficiency simulation, DESIGN.md validation/export/diff, Figma triangulation, static accessibility, browser focus/zoom/reflow/WAI-ARIA probes, visual craft, baselines, SARIF 2.1.0, and safe fixes across 174 Floor/Reflex/Finish rules, Dual-Track previews, and a 16-tool stdio Model Context Protocol server."
---

# DSAF — Design System Audit Framework

Repository-adaptive, evidence-first audit and remediation workflow for AI coding agents and engineers across design system packages, design-system-backed products, and standalone applications — deriving density, visual direction, rubric weights, and remediation scope directly from measured evidence.

**Response Language Mirroring Rule:** Mirror the **user's conversation language** across every clarification brief, audit report (unless explicitly overridden), and localized preview label.

---

## 1. Command routing and progressive reference loading

Supports natural-language prompts or `/dsaf [audit | system | conformance | product | usability | visual | full | scan | fix] [--auto] <target>` (command-line interface: `node ./scripts/audit-pipeline.mjs <target> --out <dir>` or `dsaf manifest --json` for machine-readable command discovery). Load **only** the reference documents required for the active stage:

| Stage / Audit Mode | Reference File(s) & Scripts | Purpose |
|---|---|---|
| **Step 0 — Read-Only Reconnaissance & Clarification Gate** *(mandatory first)* | [step0-intake.md](./references/step0-intake.md) + `recon.mjs`, `doctor.mjs`, `classify-visual-diff.mjs`, `ds-manifest.mjs` | 30-second Tier 0 read-only reconnaissance (mode `S`/`C`/`P`, Surface Mode, live themes, `375px` clipping, `T2-Mock` write safety, maturity `1–3`, `DESIGN.md`, SHA-256 `receipt_drift`, `--changed <baseRef>`, `ds-manifest`) + 1-turn Clarification Brief |
| **Unified Scoring & Quality Gates** *(all modes)* | [scoring-model.md](./references/scoring-model.md) + `compute-scorecard.mjs`, `audit-diff.mjs`, `audit-pipeline.mjs`, `ci-report.mjs`, `dsaf-hook.mjs`, `classify-visual-diff.mjs` | `U01–U18`, `V01–V11`, `DS01–DS12` (`0`/`1`/`2`/`N/A`, `40%` anti-prose cap, `FR5` `--strict-na`, Non-Text Contrast `1.4.11` independent-cue check), `Floor`/`Reflex`/`Finish` waivers & SHA-256 receipts, `--html <report.html> --inline-screenshots`, churn-proof `--finding-baseline`/`--scope new`/`--fail-on-new`, `--changed <baseRef>`, `--sarif <file>`/`--github`, `--format dense`, `pre-edit`/`post-edit` hooks, No-Silent-Regression gate |
| **Design System Mode (`Mode S`)** | [mode-system.md](./references/mode-system.md) + `audit-tokens.mjs`, `audit-adoption.mjs`, `audit-design-md.mjs`, `audit-figma-diff.mjs`, `audit-runtime.mjs --storybook`, `audit-craft-slop.mjs` | W3C Design Tokens (DTCG) & `light-dark()` contrast, stylesheet census, `storyCoveragePct`, React Server Component barrels, `registry.json`, transitive peer graph, gzip budgets, `::part()` tokens, 5-way & bilingual parity, `llms.txt`/`llms-full.txt`, `DESIGN.md`, 3/4-vertex Figma triangulation, 20 WAI-ARIA Authoring Practices patterns, visual craft/AI-slop, `SCAN -> Owner Gate -> FIX -> VERIFY` |
| **Conformance Mode (`Mode C`)** | [mode-conformance.md](./references/mode-conformance.md) + `audit-tokens.mjs`, `audit-adoption.mjs`, `audit-design-md.mjs`, `audit-figma-diff.mjs`, `audit-runtime.mjs --live`, `audit-craft-slop.mjs` | Token compliance percentage, scale-aware drift (`exact`/`near`/`novel`), stylesheet census, opportunity-weighted component adoption vs. native HTML, `{...props}` & overrides, `--brand <DESIGN.md>`, `--routes` consistency, `N-of-1` variant clusters, 4-vertex triangulation, runtime/craft probes |
| **Product Mode (`Mode P`) / `Mode C` — Round 1 Usability** | [mode-product-ux.md](./references/mode-product-ux.md) | Uncapped 5-axis personas (`8+`), uncompressed cognitive traces, 7-state + AI agent + reordering matrices, 5 edge datasets (`T2–T3`), AI-copy tells, Web Content Accessibility Guidelines (WCAG) 2.2 / 20 WAI-ARIA probes, flow previews, Visual UI Handoff Constraints |
| **Product Mode (`Mode P`) / `Mode C` — Round 2 Visual Craft & Systems** | [mode-product-ui.md](./references/mode-product-ui.md) + `generate-guardrails.mjs`, `audit-design-md.mjs`, `audit-craft-slop.mjs` | 5-Line Brand Direction + Template Swap Test, Screen Anatomy, WCAG 2.2 + `pixelBehind` + `forced-colors`, modality reduced motion, press-only-paints, concentric radii, craft & `0..100` AI-slop engine, 3-tier tokens, Starter Design System specification, `DESIGN.md`, `+SG` & `--plugin` |
| **Preview Shell & Browser Verifier** | [preview-shell-contract.md](./references/preview-shell-contract.md) + [preview-shell.html](./resources/preview-shell.html) + `audit-runtime.mjs`, `audit-craft-slop.mjs` | Unified 1-file comparison shell (`View · Viewport · Theme · State · Pins`) + `chromium\|firefox\|webkit` browser engine (Shadow DOM piercing, pixel-diff focus `--focus-aaa`, `1.4.12`/200% zoom/`--reflow-400`, dark light-patch, diacritics/iOS/hover-invalid, `--zero-js`, `--max-accent-area`, `--annotate-failures`, `--mask`, `--brand`, `--routes`, `N-of-1`, `--lighthouse`) |
| **Agent-Native Commands & Lazy 16-Tool MCP** | `command-manifest.mjs`, `ds-manifest.mjs`, `generate-guardrails.mjs`, `setup.mjs`, `update.mjs`, `generate-personas.mjs`, `fix-floor.mjs`, `mcp-server.mjs` | Single-source `dsaf manifest --json`, `dsaf ds-manifest` (`dsaf-ds-manifest/1`), concern-routed `dsaf rules [--for <paths>] [--diff <baseRef>]`, lossless `--format dense`, `dsaf guardrails --plugin` or `--llms-txt`/`--llms-full`, `dsaf inspect --patch/--interactive`, `design-md export/diff`, and lazy 16-tool Model Context Protocol (`dsaf mcp`) |

---

## 2. Mandatory Step 0 — Pre-flight clarification gate

Before executing any audit mode or creating `audit-output/` or `draft/`:

1. **Fast Read-Only Reconnaissance:** Run `node ./scripts/recon.mjs <target> --out <tmp/recon.json>` (plus live Tier 0 DOM inspection if a URL is running) to detect mode (`S`/`C`/`P`), Surface Mode, stack, live themes (never infer themes via regex over unused CSS), `375px` clipping, `T2-Mock` remote write risk, and maturity `1–3`.
2. **Pause ONCE on Missing or Ambiguous Parameters:** Confirm Target Mode (`S`/`C`/`P`), Scope (`US`/`UI`/`DS`/`Full`), Viewports (`1A–1D`), Data Tier (`T0–T3`), Ambition (`L1–L3/+SG`), and Depth/Baseline (`Q`/`D+diff`) using **Concrete Options · Trade-offs · Recommendations** in the user's language, saving ONLY reconnaissance output and the Clarification Brief beforehand.
3. **Bypass Safety Lock:** Skip pausing ONLY when complete parameters are supplied upfront or `--auto` is requested. If bypassed WITHOUT an explicitly confirmed Data Tier, **strictly lock execution to Tier 0 (Strict Read-Only) — even on `localhost`**.

---

## 3. Unified execution lifecycle

1. **Multi-File Dossier Default:** Emit `audit-output/<scope>/00-..04-*.md` + `draft/` + `scores.json`; never truncate Blocker/Major/Moderate specifications or tail walkthrough traces.
2. **Mode Chaining:** Design System Mode (`Mode S`: `audit-tokens.mjs` + `audit-adoption.mjs` + runtime -> `DS01–DS12` -> Owner Review -> `FIX` -> `audit-diff.mjs`); Conformance Mode (`Mode C`: `usability` -> Handoff Constraints -> `visual-ui` + conformance -> `draft/` + backlog); Product Mode (`Mode P`: `usability` -> sign-off -> `visual-ui` -> optional Starter Design System Specification / `DESIGN.md` + Dual-Track `draft/`).
3. **Post-Signoff Handoff & Guardrails:** Edit product source code ONLY after explicit owner sign-off. Deliver file-level implementation specs, **Kept Wiring Inventory** (`a[href]`, `form`, `[name]`, `[id]`, `[data-testid]`), **Repository Lint & Test Scan**, and executable guardrails via `generate-guardrails.mjs` (`.dsaf-guardrails/` or `--plugin` standalone design system agent plugin).
4. **Re-Evaluation, Baselines & Pull Request Gates:** Block scorecard drops via `audit-diff.mjs`, freeze legacy debt with churn-proof `dsaf-finding-baseline/2` (`dsaf baseline write` / `--finding-baseline` / `--scope new` / `--fail-on-new` reporting `resolvedBaselineEntries`), verify SHA-256 `evidence` receipts (`dsaf doctor`; recompute updated receipts after review via `dsaf doctor --refresh-receipts`), and scope pull requests via `dsaf classify-diff` / `--changed <baseRef>` + `dsaf rules --for` / `--diff`.

---

## 4. Non-negotiable guardrails

- **Rendered Evidence & Deterministic Script Proof First:** Never evaluate visual polish, contrast, or system compliance from static prose or filenames alone. Use outcome-driven readiness polling (`waitForStoryReadiness` on Storybook; `waitForSettled` on pages) before measuring `pixelBehind`, WCAG 2.2 Level AA (`>= 4.5:1` text + `:hover`, `>= 3.00:1` UI borders), 5 zero-tolerance browser probes, WCAG 2.2 behavioral & WAI-ARIA probes, `audit-craft-slop.mjs`, `--brand <DESIGN.md>`, `--routes`, `--mask` stabilized screenshots, `>= 44.0 px` mobile targets, right-to-left checks (`--rtl` for static/pipeline audits; automatic `dir="rtl"` detection in `audit-runtime.mjs`), Chrome DevTools Protocol (`--cdp`), `N-of-1` clusters, and Core Web Vitals (`tbtEstimateMs`, `--lighthouse`).
- **3-Band Anti-Prose Cap & `FR5` `N/A`:** In `Mode S` and `Mode C`, prose alone (`bands.prose <= 40`) NEVER awards passing scores (`2`) without verified artifacts or runtime/CI proof; scores `< 2` must link Finding identifiers; `N/A` requires `FR5` `{ reason, owner, verifiedBy }` (`--strict-na`).
- **4-Tier Data Safety & Draft Isolation:** Strictly honor `T0–T3` + `T2-Mock` (`realCloudWrites === 0`); zero real payments, zero external production/payment clicks, zero real personally identifiable information, and zero product source edits prior to owner sign-off.
- **Zero Mega-Merging & Anti-"AI Slop":** Split distinct root causes into separate Finding identifiers; include 3 separate rationales (`Severity`, `Confidence`, `Effort`) for 100% of findings; zero Section 5 `<->` Appendix duplication; enforce CSS anti-slop (`overflow-x: clip`, zero `100vw`, zero `transition: all`/layout transitions, `minmax(0, 1fr)`, `min-height: 1lh` error slots, equal inline control heights, zero `opacity: 0` at rest) and copy anti-slop.
- **Canonical Preview Shell & Cross-File Reconciliation:** Clone [preview-shell.html](./resources/preview-shell.html) for every `draft/<slug>.html`, verify 100% via `audit-runtime.mjs`, confirm disk artifacts exist, and reconcile scorecard deltas via `compute-scorecard.mjs`.
- **Anti-Anchoring Dual-Agent & Fresh-Context Review:** Isolate unanchored qualitative design/UX review (**Assessment A**) from deterministic scripts (**Assessment B**) when subagents exist, and review `draft/` in fresh context (`recapture | rebuild | fix | ship`); inline runs must declare `⚠️ DEGRADED: single-context (<reason>)` in `review_provenance`.
- **Three-Tier Gate & Waivers:** Inline `dsaf-ignore` comments never waive `Floor` findings. Central waivers in `.dsaf/waivers.json` (keyed by either `files` [globs] or `file` + `snippetHash` — mutually exclusive — with required `owner` and `>= 12`-character concrete rationales) waive non-`meta` `Floor` rules only when `dsaf.config.json` sets `"allowFloorWaivers": true` and the waiver entry includes `approvedBy`, `owner`, and a non-expired `expires` (`YYYY-MM-DD >= today`); scorecard `waivers`/`na_justifications` carry optional SHA-256 `evidence` receipts verified by `dsaf doctor` (`receipt_drift` / `dsaf/waiver-receipt-drift`; recompute updated receipts after review with `dsaf doctor --refresh-receipts`) within the repository boundary; `Finish` cues are advisory under the default gate, and unused `dsaf-ignore` directives are reported with `--report-unused-ignores`.

---

## 5. Static integrity self-check

```bash
node ./scripts/check-integrity.mjs
```
