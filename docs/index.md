---
layout: home
title: 'DSAF: Design System Audit Framework'
titleTemplate: false

hero:
  name: DSAF
  text: Design System Audit Framework
  tagline: Audit design tokens, component adoption, dark-mode contrast, layout resilience, visual craft and live accessibility. Run it in the terminal, from AI coding agents, or as a pull request gate.
  actions:
    - theme: brand
      text: Get started
      link: /getting-started
    - theme: alt
      text: Core concepts
      link: /concepts
    - theme: alt
      text: Interactive Preview Shell
      link: /demo/preview-shell.html
      target: _self
    - theme: alt
      text: Sample audit report
      link: /demo/sample-report.html
      target: _self
---

## What DSAF checks

<div class="dsaf-features">
<article class="dsaf-feature">
<p class="dsaf-overline">Tokens</p>
<h3><a href="/design-system-auditing.html">Design tokens and contracts</a></h3>
<p>Validate W3C Design Tokens Community Group (DTCG) files, light and dark contrast parity, DESIGN.md specifications, and Figma-to-code drift across up to four sources.</p>
</article>
<article class="dsaf-feature">
<p class="dsaf-overline">Adoption</p>
<h3><a href="/design-system-auditing.html#_4-component-adoption-and-override-governance-dsaf-adoption">Component adoption</a></h3>
<p>Measure how often design system components replace native HTML elements, track property overrides and deprecated properties, and check Storybook coverage.</p>
</article>
<article class="dsaf-feature">
<p class="dsaf-overline">Browsers</p>
<h3><a href="/browser-verification.html">Browser verification</a></h3>
<p>Audit live pages and Storybook stories in a real browser (Chromium by default, WebKit or Firefox on request) for WCAG 2.2 Level AA, WAI-ARIA keyboard contracts and visual craft.</p>
</article>
<article class="dsaf-feature">
<p class="dsaf-overline">Policy</p>
<h3><a href="/configuration.html">Three-tier policy gates</a></h3>
<p>Block on Floor defects, review Reflex warnings and read Finish notes, with inherited <code>dsaf.config.json</code> policies, locked rules, waivers and finding baselines.</p>
</article>
<article class="dsaf-feature">
<p class="dsaf-overline">Agents</p>
<h3><a href="/ai-agents.html">AI coding agents and MCP</a></h3>
<p>Install from the Claude Plugin Marketplace, or connect Claude, Cursor, Codex and Antigravity through edit-time hooks and a 16-tool Model Context Protocol server.</p>
</article>
<article class="dsaf-feature">
<p class="dsaf-overline">Review</p>
<h3><a href="/ci-recipes.html">Previews and CI</a></h3>
<p>Compare Before, Track A (Pragmatic) and Track B (North-Star) prototypes in one offline shell, then gate pull requests with SARIF 2.1.0 uploads and persona summaries.</p>
</article>
</div>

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
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - uses: cyberskill-official/dsaf@v2026.12.15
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
| **DSAF (`2026.12.7`)** | **44** | 9 | **0.898** |
| pa11y 10.0.0 | 30 | 16 | 0.659 |
| axe-core 4.14.1 | 25 | 7 | 0.649 |
| Lighthouse 13.7.0 (accessibility, 11 pages not scored) | 19 | 3 | 0.613 |
| Siteimprove Alfa 0.121.0 | 21 | 8 | 0.568 |
| QualWeb 0.9.5 | 20 | 6 | 0.563 |
| HTML_CodeSniffer 2.5.1 (1 page not scored) | 21 | 12 | 0.538 |
| IBM accessibility-checker 4.0.35 | 24 | 23 | 0.522 |

The 21 forensic pages decide this ranking, and they are not a blind test: they come from a benchmark of DSAF `0.18.0`, and the rules were later fixed against them. The label notes show that `0.18.0` missed the expected rule on at least 5 of the 21 and wrongly reported at least 2 of the 5 clean pages of that set. On the 47 ACT pages alone DSAF ranks third of eight by F1.

See [Benchmarks & Accuracy](benchmarks.md) for the complete forensic, ACT, strict-versus-loose tables, static scorecard results, and methodology limits.

## Current release

| Version | Scope | Channel |
|---|---|---|
| **v2026.12.15** | **174 audit rules** (`91` Floor, `63` Reflex, `20` Finish) · **31 command-line commands** · **16 Model Context Protocol tools** · **33 versioned JSON Schemas** · Zero npm dependencies · Node.js 20 or later | Latest (`latest`) |

<p class="dsaf-link-row"><a href="https://github.com/cyberskill-official/dsaf/blob/main/RELEASE_NOTES.md">Read the full changelog in Release Notes</a></p>

DSAF is free and MIT licensed. If it saves you time, you can support its development on [Buy Me a Coffee](https://buymeacoffee.com/cyberskill).
