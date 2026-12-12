---
layout: home
title: 'DSAF — Design System Audit Framework'
titleTemplate: false

hero:
  name: DSAF
  text: Design System Audit Framework
  tagline: End-to-end auditing for design tokens, component adoption, dark-mode contrast, layout resilience, visual craft, and live accessibility — from the terminal, AI coding agents, or pull request gates.
  actions:
    - theme: brand
      text: Get Started
      link: /getting-started
    - theme: alt
      text: Core Concepts
      link: /concepts
    - theme: alt
      text: Interactive Preview Shell
      link: /demo/preview-shell.html
      target: _self
    - theme: alt
      text: Sample Audit Report
      link: /demo/sample-report.html
      target: _self

features:
  - title: Design Tokens & Contract Governance
    details: Validate W3C Design Tokens Community Group (DTCG) schemas, light and dark contrast parity, DESIGN.md specifications, and up to four-way Figma-to-code triangulation.
    link: /design-system-auditing
    linkText: Token & contract guide
  - title: Component Adoption Telemetry
    details: Measure opportunity-weighted design system component adoption against native HTML elements, track property overrides, audit deprecated properties, and verify Storybook coverage.
    link: /design-system-auditing#_4-component-adoption-and-override-governance-dsaf-adoption
    linkText: Adoption & override auditing
  - title: Forensic Browser Verification
    details: Audit live pages and Storybook stories across Chromium, Firefox, and WebKit for WCAG 2.2 Level AA, APCA lightness contrast, WAI-ARIA keyboard contracts, and visual craft.
    link: /browser-verification
    linkText: Browser verification guide
  - title: Three-Tier Policy Gates
    details: Enforce blocking Floor defects, reviewable Reflex warnings, and advisory Finish notes with inherited dsaf.config.json policies, locked rules, waivers, and churn-proof baselines.
    link: /configuration
    linkText: Configuration & policy
  - title: AI Coding Agents & MCP
    details: Install directly from the Claude Plugin Marketplace or connect across Claude, Cursor, Codex, and Antigravity with edit-time hooks and a 16-tool Model Context Protocol server.
    link: /ai-agents
    linkText: AI agents & MCP guide
  - title: Dual-Track Preview & CI Automation
    details: Compare Before, Track A (Pragmatic), and Track B (North-Star) prototypes inside a single offline shell and gate pull requests with SARIF 2.1.0 uploads and persona summaries.
    link: /ci-recipes
    linkText: Continuous integration recipes
---

## How the framework works

DSAF adapts automatically to design system packages (**Design System Mode**), applications consuming a design system (**Conformance Mode**), and standalone web products (**Product Mode**).

<div class="dsaf-steps">
<div>

### 1. Detect and audit

DSAF inspects your repository stack (`dsaf recon`), validates W3C Design Tokens and `DESIGN.md` specifications, checks component adoption and stylesheet drift, and audits live accessibility and contrast in rendered browsers.

</div>
<div>

### 2. Review and remediate

Inspect every finding mapped to affected user personas in an offline HTML report, preview side-by-side Before, Track A, and Track B improvements inside the responsive Preview Shell, or apply safe fixes with `dsaf fix`.

</div>
<div>

### 3. Govern and enforce

Gate pull requests using inherited `dsaf.config.json` rules, churn-proof finding baselines, and Static Analysis Results Interchange Format (SARIF 2.1.0) uploads. Keep agent skills, hooks, and workflows current with `dsaf update`.

</div>
</div>

## Quick start

Run static audits with zero npm dependencies on Node.js 20 or later; add Playwright when you want live browser verification.

```sh
# 1. Run a fast repository gate check
npx @cyberskill/dsaf check .

# 2. Install the agent skill and Model Context Protocol configuration
npx @cyberskill/dsaf setup --agent claude

# 3. Write a self-contained HTML audit report and JSON/Markdown artifacts
npx @cyberskill/dsaf audit . --html audit-output/report.html --out ./audit-output
```

See [Getting Started](getting-started.md) to interpret verdicts, exit codes, and report tabs, or switch between common workflows below:

::: code-group

```sh [Local Audit]
npx @cyberskill/dsaf recon .
npx @cyberskill/dsaf check . --changed origin/main --format dense
npx @cyberskill/dsaf audit . --html audit-output/report.html --out ./audit-output
npx @cyberskill/dsaf ds-manifest . --json
npx @cyberskill/dsaf rules --for src/styles.css,src/Button.tsx --format dense
npx @cyberskill/dsaf doctor . --refresh-receipts
# Browser verification uses Playwright when installed (npm i -D playwright)
npx @cyberskill/dsaf runtime https://your-site.example.com --live --brand DESIGN.md --browser webkit
```

```sh [Claude & AI Agents]
# Install via terminal CLI (or inside Claude Code after `/plugin marketplace add cyberskill-official/dsaf`):
# claude plugin install dsaf --marketplace cyberskill-official/dsaf

# Or configure skills and the 16-tool Model Context Protocol server across clients:
npx @cyberskill/dsaf setup --agent all --scope user

# Print the single-source command manifest or compile a standalone design system plugin:
npx @cyberskill/dsaf manifest --json
npx @cyberskill/dsaf guardrails . --plugin --out .dsaf-plugin

# Register only the Model Context Protocol server in the current repository:
npx @cyberskill/dsaf mcp install --agent cursor --scope project
```

```yaml [GitHub Actions]
name: DSAF Gate
on: [pull_request]
permissions:
  contents: read
  security-events: write
  pull-requests: write
jobs:
  dsaf:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: cyberskill-official/dsaf@v2026.12.5
        with:
          target: .
          fail-on-floor: "true"
          upload-sarif: "true"
          comment-pr: "true"
```

```sh [Fix & Maintain]
npx @cyberskill/dsaf fix src --dry-run
npx @cyberskill/dsaf fix src --apply --backup
npx @cyberskill/dsaf setup . --with-hook --with-ci --with-auto-update
npx @cyberskill/dsaf update .
```

:::

- **Local Audit:** Summarizes blocking (`Floor`) and warning (`Reflex`) defects, token compliance percentage, and affected user personas. Keeping HTML reports inside `audit-output/` excludes them automatically from subsequent runs.
- **Claude & AI Agents:** `dsaf setup` registers the `dsaf` skill and 16-tool stdio Model Context Protocol server without disturbing existing client entries. `dsaf guardrails --plugin` compiles your design system into a standalone installable plugin.
- **GitHub Actions:** `dsaf setup --with-ci` generates `.github/workflows/dsaf-gate.yml` pinned to the exact installed release, uploading SARIF 2.1.0 results to GitHub Code Scanning and posting one sticky pull request summary.
- **Fix & Maintain:** `dsaf fix` previews or applies deterministic CSS and accessibility patches, while `dsaf update` synchronizes installed skills, personas, guardrails, hooks, and pinned workflows.

## Interactive demos

Both artifacts below are self-contained HTML files with zero external runtime frameworks:

<p class="dsaf-demo-links"><a href="/demo/preview-shell.html" target="_self">Open the Interactive Preview Shell</a><a href="/demo/sample-report.html" target="_self">Open the Sample Audit Report</a></p>

<p class="dsaf-showcase">
  <img class="light-only" src="/assets/preview-shell-showcase.png" alt="DSAF Preview Shell in Light mode comparing Before, Track A Pragmatic, and Track B North-Star UI on a workspace billing screen" width="1440" height="900" decoding="async">
  <img class="dark-only" src="/assets/preview-shell-showcase-dark.png" alt="DSAF Preview Shell in Dark mode comparing Before, Track A Pragmatic, and Track B North-Star UI on a workspace billing screen" width="1440" height="900" decoding="async">
</p>

## Empirical browser benchmark

DSAF's rendered browser verification engine (`dsaf runtime`) is evaluated reproducibly against seven established accessibility tools across 78 pages in Chromium (for the other tools and for `axe/*` findings in DSAF, strict scoring counts Web Content Accessibility Guidelines Level A/AA errors, while all DSAF `Floor` and `Reflex` findings count): 21 forensic defect pages (keyboard traps, 200% zoom clipping, WAI-ARIA keyboard contracts, forced-colors failures) plus 10 clean controls, alongside 47 official W3C Accessibility Conformance Testing (ACT) Rules cases (24 failing, 23 passing).

| Tool | Defects found (of 45) | Reports on clean pages (of 33) | F1 |
|---|---|---|---|
| **DSAF (`2026.12.4`)** | **44** | 12 | **0.871** |
| pa11y 10.0.0 | 30 | 16 | 0.659 |
| axe-core 4.14.1 | 25 | 7 | 0.649 |
| Lighthouse 13.7.0 (accessibility, 11 pages not scored) | 19 | 3 | 0.613 |
| Siteimprove Alfa 0.121.0 | 21 | 8 | 0.568 |
| QualWeb 0.9.5 | 20 | 6 | 0.563 |
| HTML_CodeSniffer 2.5.1 (1 page not scored) | 21 | 12 | 0.538 |
| IBM accessibility-checker 4.0.35 | 24 | 23 | 0.522 |

See [Benchmarks & Accuracy](benchmarks.md) for the complete forensic, ACT, strict-versus-loose tables, static scorecard results, and methodology limits.

## Current release

| Version | Scope | Channel |
|---|---|---|
| **v2026.12.5** | **151 audit rules** (`75` Floor, `58` Reflex, `18` Finish) · **31 command-line commands** · **16 Model Context Protocol tools** · **33 versioned JSON Schemas** · Zero npm dependencies · Node.js 20 or later | Pre-release (`next`) |

On `main` / upcoming release (`Unreleased`), DSAF adds this VitePress documentation site and standalone Claude plugin bundle, replaces the third-party benchmark rows with the repeatable 78-page comparison harness above, moves `dsaf/runtime-contrast` labeled-control borders from `Reflex` to `Finish`, and hardens path containment, config/rule-set propagation, and Continuous Integration workflows.

<p class="dsaf-link-row"><a href="https://github.com/cyberskill-official/dsaf/blob/main/RELEASE_NOTES.md">Read the full changelog in Release Notes</a></p>

DSAF is free and MIT licensed. If it saves you time, you can support its development on [Buy Me a Coffee](https://buymeacoffee.com/cyberskill).
