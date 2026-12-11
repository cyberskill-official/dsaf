# Step 0: Read-Only Reconnaissance and Clarification Gate (`v2026.12.5`)

Always execute this gate at the start of every DSAF (Design System Audit Framework) run BEFORE creating `audit-output/`, scoring criteria, writing `draft/` previews, or running state-mutating interactions.

**Language Rule:** Mirror the requester's conversation language across the summary, decision table, trade-offs, recommendations, and fast reply cue.

## 1. Purpose

Audits fail when an agent silently assumes incorrect constraints: treating an established design system repository like a consumer application, judging an early prototype lacking a design system against enterprise governance rules, auditing desktop-only when users are mobile-first, or triggering real cloud or host side effects on `localhost`.

**Golden Rule:** Discover everything objective in a ~30-second Tier 0 read-only reconnaissance scan (`recon.mjs` plus live Tier 0 DOM inspection when a URL is running), then **PAUSE ONCE** to confirm missing or ambiguous parameters using **Concrete Options · Trade-offs · Evidence-Backed Recommendations**.

## 2. Read-only reconnaissance checklist (strictly Tier 0 safe)

Run `node ./scripts/recon.mjs <repo-or-url> --out <tmp-dir/recon.json>` (plus read-only Playwright inspection when a live URL or build is provided):

1. **Audit Mode Detection (`Mode S` vs. `Mode C` vs. `Mode P`):**
   - **Design System Mode (`Mode S`):** Repository exports UI components or design system packages, ships a token catalog (`*.tokens.json`, `tokens.css`), includes Storybook (`.storybook/`, `*.stories.*`), or maintains component contracts/docs without primary product routes.
   - **Conformance Mode (`Mode C`):** Application repository consuming an internal or external design system dependency, structured W3C Design Tokens Community Group (DTCG) token package, Tailwind `@theme` contract, Figma Code Connect files, or a dedicated token stylesheet (`tokens.css` / `variables.css`). *(Local feature CSS custom properties alone do NOT promote an ad-hoc application to `Mode C`.)*
   - **Product Mode (`Mode P`):** Application or website with product routes and screens using ad-hoc styling without a formal design system or token pipeline.
2. **Stack, Responsive Capabilities & Rendered Display Modes:**
   - Traverse live `cssRules` recursively (including nested `@layer` / `@supports`) when inspecting a live application.
   - **Dead-CSS Guard:** Verify supported themes (Light/Dark/High-Contrast), font-size toggles, and languages directly on the **rendered user interface** (opening read-only theme menus without saving is Tier 0 safe); NEVER infer theme counts via regex scraping over unused CSS stylesheets.
   - **True Narrow-Viewport Clipping (`375px`):** Measure `document.body.scrollWidth`, visible child wrapper `scrollWidth > clientWidth`, and element bounding boxes (`rect.left < 0 || rect.right > innerWidth`); never trust `documentElement.scrollWidth` alone when `overflow: hidden` masks clipping.
3. **Environment & Cloud / Host-OS Isolation Check:**
   - Identify production domains (`Tier 0`), staging/preview URLs (`Tier 1`), or local sandboxes (`localhost` / `127.0.0.1` -> candidate for `Tier 2`).
   - Inspect environment configuration keys read-only (never log secret values!) and monitor browser network traffic on `localhost` to detect whether local builds write to real host files, local shared databases, or live **remote cloud backends** (such as REST/RPC/GraphQL services). Whenever remote persistence exists on `localhost`, default to **`T2-Mock`** (browser route interception blocking remote `POST`/`PUT`/`PATCH`/`DELETE` requests so `realCloudWrites === 0`).
4. **Scale, `DESIGN.md`, Machine Manifest, Adoption, Diff Scope & Guardrail Context Snapshot:** Gather rough screen/route/story counts (for multi-route `--routes` consistency grading and Mode S `audit-adoption.mjs` `storyCoveragePct`), CSS/token counts and design system component adoption signals (`.dsaf/rules.json` `componentSources` / `deprecatedProps`), machine-readable design system contract via `dsaf ds-manifest` (`dsaf-ds-manifest/1` in `ds-manifest.mjs`) and command/Model Context Protocol (MCP) registry via `dsaf manifest --json` (`command-manifest.mjs`), concern-routed rules for changed paths (`dsaf rules [--for <paths>] [--diff <baseRef>]` -> `dsaf-rules-for/1`, plus lossless `--format dense` compression), existing lint/test scripts, prior `scores.json` or churn-proof finding baselines (`--finding-baseline` / `--scope new`), `.dsaf/waivers.json` / `scores.json` SHA-256 `evidence` receipts (`doctor.mjs` `receipt_drift` alert), whether a regular `DESIGN.md` file exists at repository root (for fourth-vertex design-intent governance, live `--brand DESIGN.md` checks, and read-only `audit-design-md.mjs` / `doctor.mjs` checks, ignoring symlinks escaping root), pull request diff impact (`dsaf classify-diff` / `--changed <baseRef>` separating `"logic-only"`, `"appearance-only"`, and `"interaction-affecting"` changes), whether WebKit (`--browser webkit`), screenshot masking (`--mask <selectors>`), or optional `--lighthouse` Core Web Vitals audits apply, and whether active agent hooks enforce **`pre-edit`** (`PreToolUse` Floor blocking) vs. **`post-edit`** (advisory `PostToolUse` warnings) or an installable design system plugin (`dsaf guardrails --plugin`).
5. **Surface Mode & UI Maturity Classification (`Persuade · Operate · Read · Experience`):**
   - **Surface Mode (`recon.mjs`):** `Persuade` (landing/pricing: judge hierarchy, call-to-action clarity & narrative restraint), `Operate` (dashboards/editors/tables: judge scanability, density, keyboard efficiency & consistency), `Read` (docs/articles/changelogs: judge typography, measure `45–75ch`, findability), or `Experience` (portfolios/galleries/WebGL: let primary artifact lead). Never penalize `Operate`/`Read` surfaces for landing-page tropes or vice versa.
   - **Maturity Tier 1 (Crude / Ad-Hoc):** Weak hierarchy, patchwork controls, fragmented styling -> recommend Ambition `L3` Dual-Track + Starter Design System Specification if `Mode P`.
   - **Maturity Tier 2 (Functional Baseline):** Working flows/tokens with visible drift, friction, or partial coverage -> recommend `L2` Structured Upgrade (or `L3` when structural bottlenecks exist).
   - **Maturity Tier 3 (Mature System/Product):** Coherent system and flows -> recommend `L1` Surgical Polish + strict `audit-diff` regression gating.
   - **No-Slop Restraint Guard:** If `Mode P` inspection finds **Tier 3 Mature**, `0` Floor/Blocker defects, and high craft alignment, state clearly (*"Already clean — no redesign recommended"*) and offer at most 2 to 3 surgical refinements instead of inventing churn.

## 3. When to pause and when to bypass

- **PAUSE at Step 0 (Default):** Whenever ANY of the 6 dimensions below is missing or ambiguous in the request. Present one Clarification Brief and wait for confirmation before Step 1.
  - **Pause Hygiene Invariant:** Save ONLY read-only `recon.json`, reconnaissance screenshots (in temp/scratch), and the Clarification Brief; NEVER create `audit-output/`, scorecards, findings, or `draft/*.html` prior to confirmation.
- **BYPASS Step 0:** Only when (a) the user explicitly supplied all critical parameters upfront, OR (b) the user explicitly requested `--auto` / proceeding directly with recommended defaults.
- **Mandatory Bypass Safety Lock:** If Step 0 is bypassed WITHOUT an explicitly confirmed data mutation tier, **strictly lock execution to `T0` (Strict Read-Only), even on `localhost`**. Never escalate to `T1/T2/T3` without explicit confirmation.

## 4. Standardized Clarification Brief format (1 turn)

Translate headings, labels, trade-offs, and recommendations naturally into the user's language, keep ONLY rows that are missing or ambiguous, and use compact reply codes (`S/C/P`, `US/UI/DS/Full`, `1A–1D`, `T0–T3`, `L1–L3/+SG`, `Q/D+diff`) so a single-line reply works:

```markdown
### Step 0 — Read-Only Reconnaissance & Clarification Gate (Before Auditing)

**Read-Only Reconnaissance Summary (Tier 0):**
- **Detected Audit Mode, Surface Mode & Maturity:** <Design System Mode S / Conformance Mode C / Product Mode P> · <Persuade / Operate / Read / Experience> · <Tier 1 Crude / Tier 2 Baseline / Tier 3 Mature> — <1-sentence measured reconnaissance evidence>
- **Product / System & Stack:** <framework, styling/token files, regular `DESIGN.md` presence / `--brand` target, Storybook/Code Connect signals, approximate screen/route/story count>
- **Verified Runtime Capabilities & Guardrail Context:** <desktop/mobile responsiveness, Chromium/WebKit engine target (`--browser`), live verified themes + `forced-colors` support, `375px` check, dynamic regions needing `--mask`, pull request visual-impact scope (`--changed <baseRef>`), `.dsaf/waivers.json` / `scores.json` SHA-256 receipt status (`receipt_drift`), existing lint/test contracts, `pre-edit` vs `post-edit` hook posture>
- **Environment & Isolation Risk:** <localhost / staging / production — explicit note on remote cloud API `T2-Mock` or host safety>

Before starting the audit, please confirm the parameters below:

| Parameter | Options | Trade-offs | Recommendation |
|---|---|---|---|
| **1. Audit Mode** | `(S)` Design System Mode · `(C)` Conformance Mode (Product + Design System Drift) · `(P)` Product Mode (No Design System) | Mode S judges library maturity (`DS01–DS12`); Mode C adds token/override/`N-of-1` drift to UX/UI; Mode P skips corporate design system overhead while optionally designing a starter system | **`<S / C / P>`** — <reconnaissance evidence> |
| **2. Audit Scope** | `(US)` Usability · `(UI)` Visual UI · `(DS)` Tokens/Components/Drift · `(Full)` Full Chained Suite | Focused modules finish faster; chaining Usability -> Handoff Constraints -> Visual UI/System prevents visual polish from breaking workflows | **`<US / UI / DS / Full>`** — <scope rationale> |
| **3. Platform & Viewports** | `(1A)` Desktop (`1440px`) · `(1B)` Mobile (`375px`) · `(1C)` Both (Desktop-first) · `(1D)` Both (Mobile-first) | Single viewport deepens platform ergonomics; testing both catches responsive overflow & `< 44px` tap failures | **`<1A..1D>`** — <viewport rationale> |
| **4. Data Mutation Tier** | `(T0)` Strict Read-Only · `(T1)` Staging Safe-Create · `(T2)` Local Sandbox + `T2-Mock` + 5 Synthetic Datasets · `(T3)` Isolated Worktree | `T0` guarantees zero mutation but skips post-submit/edge tests; `T2 + T2-Mock` tests `100+` rows & `422/500` faults safely with zero cloud writes | **`<T0..T3>`** — <isolation rationale> |
| **5. Ambition & Deliverables** | `(L1)` Surgical Polish · `(L2)` Structured Upgrade · `(L3)` Breakthrough Dual-Track (`draft/` HTML) · `(+SG)` Add Starter Design System Specification, `DESIGN.md`, Executable CI/Hook Guardrails (`pre-edit` or `post-edit`), or Standalone Design System Plugin (`--plugin`) | `L1` minimizes code churn; `L3` compares Pragmatic vs North-Star side by side in HTML; `+SG` outputs runnable lint/token rules, optional `DESIGN.md`, `pre-edit` Floor-blocking or `post-edit` advisory hooks, and optionally a standalone installable plugin (`dsaf guardrails --plugin`) | **`<L1..L3 [+SG]>`** — <maturity rationale> |
| **6. Depth & Baseline Diff** | `(Q)` Quick (`--depth quick` / `5+` baseline personas) · `(D)` Deep-Dive (`--depth deep` / `8+` signal-driven uncapped personas, 5-file dossier) · `(+Diff)` Enforce `audit-diff` against prior `scores.json`, churn-proof `--finding-baseline` (`--scope new` / `--fail-on-new`), or `--changed <baseRef>` | Deep-Dive prevents report compression and uncovers edge/accessibility flaws; `+Diff` blocks silent scorecard regressions and isolates genuinely new drift without line-number churn | **`<Q / D [+Diff]>`** — <depth rationale> |

*Quick 1-line reply example (in your language): "Accept all recommendations" or "Proceed with recommendations, but use 1C, T2, L3+SG".*
```

## 5. Reference definitions: 4 data tiers and 5 synthetic edge datasets

### Absolute invariants across ALL tiers (`T0–T3`)
- NEVER modify committed product source code or repository configurations prior to explicit owner sign-off and implementation approval.
- Write all interactive HTML/CSS prototypes solely inside an isolated `draft/` folder outside product source code.
- NEVER execute real financial transactions, NEVER click external payment/donation/production links (inspect `href` and labels read-only), NEVER send real emails/SMS/notifications, and NEVER enter real personally identifiable information (PII).

### Data mutation matrix
| Tier | Name | Allowed Actions | Forbidden Actions |
|---|---|---|---|
| **Tier 0** | Production / Unknown (`Read-Only`) | Navigate, read, measure DOM/CSS/pixels, Tab focus inspection, read-only accordions/menus without saving | Any form submit (including browser `localStorage`), create/edit/delete/cancel, external links, auth bypass |
| **Tier 1** | Shared Staging (`Safe-Create`) | Submit non-destructive forms with clearly labeled synthetic test records to inspect post-submit UI | Deleting/editing pre-existing records, irreversible actions, payments |
| **Tier 2** | Local Sandbox (`Full CRUD + T2-Mock + 5 Edge Datasets`) | Full create/edit/delete lifecycle, fake test accounts, delete/undo verification, `T2-Mock` route interception blocking remote `POST`/`PUT`/`PATCH`/`DELETE` when `localhost` talks to cloud backends (`realCloudWrites === 0`), and synthetic edge seeding | Real payments, clicking external links, real emails/notifications, unmocked remote cloud writes, real PII |
| **Tier 3** | Isolated Branch / Worktree | All Tier 2 permissions + temporary local fixture scripts/mock servers inside an isolated worktree copy | Modifying main/production branch, real external side effects |

### 5 synthetic edge-case datasets (seeded in `T2` / `T3`)
1. **Empty (`0 items`):** First-run activation and empty-state clarity.
2. **Minimal (`1 item`):** Singular copy, layout balance, delete-last-item recovery.
3. **Heavy Stress (`100+ items`):** Pagination, virtual scroll, search latency (verifying rendered text changes after `>= 1s` stability, not fixed row counts), sticky headers, and density crowding.
4. **Typography & Internationalization Torture:** 60 to 100+ character names with heavy diacritics/accents, unbroken strings/URLs, 12+ digit numbers/currency, special characters (`<>&"'—`) testing truncation, wrapping, `tabular-nums`, and overflow.
5. **Fault Injection:** Route interception / offline emulation simulating 3s latency skeletons, HTTP `422` validation errors, HTTP `500` failures, offline drops, and `401` session expiry confirming input preservation and recovery paths.
