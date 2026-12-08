---
layout: home
title: 'DSAF: accessibility, UI and design token audits from the command line'
titleTemplate: false

hero:
  name: DSAF
  text: Catch UI, accessibility, and token bugs before they ship.
  tagline: DSAF checks keyboard focus, light and dark contrast, mobile layout and design token drift. Run it in your terminal, inside Claude, Cursor, Codex or Antigravity, or on GitHub pull requests.
  actions:
    - theme: brand
      text: Quick start
      link: '#quick-start'
    - theme: alt
      text: Sample audit report
      link: /demo/sample-report.html
      target: _self
    - theme: alt
      text: Preview shell demo
      link: /demo/preview-shell.html
      target: _self
    - theme: alt
      text: npm
      link: https://www.npmjs.com/package/@cyberskill/dsaf
---

## How it works

It works on a design system, on an app built with one, and on an app with plain CSS or Tailwind.

<div class="dsaf-steps">
<div>

### Step 1: scan a repository or a URL

DSAF detects your stack, then checks DTCG tokens, CSS focus rings and dark-mode contrast. Each defect is mapped to the user personas it affects.

</div>
<div>

### Step 2: preview the fixes

Compare the current screen with a minimal patch and a full redesign draft in an offline preview shell, or apply the safe CSS fixes with `dsaf fix`.

</div>
<div>

### Step 3: gate pull requests

The GitHub Action fails a pull request that has a blocking finding and uploads a SARIF report. `dsaf update` keeps installed skills, guardrails and workflows on the current version.

</div>
</div>

## Quick start

```sh
# 1. Check a project directory
npx @cyberskill/dsaf check .

# 2. Install the agent skill and the MCP config
npx @cyberskill/dsaf setup --agent claude

# 3. Write an HTML report
npx @cyberskill/dsaf audit . --html report.html
```

Needs Node 20 or later and has no npm dependencies. The browser checks are optional and use Playwright when your project has it. [Getting started](getting-started.md) explains how to read the result.

Commands for local checks, AI agents and CI:

::: code-group

```sh [Local check]
npx @cyberskill/dsaf check . --changed origin/main --format dense
npx @cyberskill/dsaf ds-manifest . --json
npx @cyberskill/dsaf rules --for src/styles.css,src/Button.tsx --format dense
npx @cyberskill/dsaf audit . --html audit-report.html --out ./audit-output
npx @cyberskill/dsaf doctor . --refresh-receipts
# Browser checks need Playwright in the project (npm i -D playwright)
npx @cyberskill/dsaf runtime https://your-site.example.com --live --brand DESIGN.md --browser webkit
```

```sh [AI agents and MCP]
# Claude, Cursor, Codex, Antigravity, or all at once
npx @cyberskill/dsaf setup --agent all --scope user

# Print the CLI and MCP manifest, or compile a design-system plugin
npx @cyberskill/dsaf manifest --json
npx @cyberskill/dsaf guardrails . --plugin --out .dsaf-plugin

# Or install only the MCP server entry into the current project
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
      - uses: cyberskill-official/dsaf@v2026.12.4
        with:
          target: .
          fail-on-floor: "true"
          upload-sarif: "true"
          comment-pr: "true"
```

```sh [Fix and update]
npx @cyberskill/dsaf fix src --dry-run
npx @cyberskill/dsaf fix src --apply --backup
npx @cyberskill/dsaf setup . --with-hook --with-ci --with-auto-update
npx @cyberskill/dsaf update .
```

:::

What each tab does:

- Local check. The summary lists Floor (blocking) and Reflex (warning) findings, token compliance % and the personas affected. `audit --html` writes the same result as an offline HTML report.
- AI agents and MCP. `dsaf setup` installs the skill and registers the MCP server (16 tools) without overwriting your existing config. The tools load on first use and do not write to project files unless `dsaf_audit` receives `outDir`. `dsaf guardrails --plugin` compiles your repository's design system into an installable agent plugin.
- GitHub Actions. The file is `.github/workflows/dsaf-gate.yml`. `dsaf setup --with-ci` writes it for you, pinned to the exact version. The action uploads SARIF 2.1.0 results to GitHub code scanning and keeps one comment on the pull request with the personas affected.
- Fix and update. `dsaf fix` previews or applies the safe CSS fixes. `dsaf setup` adds the edit-time hook, the CI workflow and a weekly update pull request, and `dsaf update` refreshes what is installed.

## Demos

The preview shell compares a screen before and after a redesign. The sample report is what `dsaf audit --html` writes. Both are single HTML files with no external framework.

<p><a href="/dsaf/demo/preview-shell.html" target="_self">Open the preview shell</a> or <a href="/dsaf/demo/sample-report.html" target="_self">open the sample report</a>.</p>

<p class="dsaf-showcase">
  <img class="light-only" src="/assets/preview-shell-showcase.png" alt="DSAF Preview Shell in Light mode comparing Before, Track A Pragmatic, and Track B North-Star UI on a workspace billing screen" width="1440" height="900" decoding="async">
  <img class="dark-only" src="/assets/preview-shell-showcase-dark.png" alt="DSAF Preview Shell in Dark mode comparing Before, Track A Pragmatic, and Track B North-Star UI on a workspace billing screen" width="1440" height="900" decoding="async">
</p>

## Benchmark

The repository has a harness that runs DSAF and seven other accessibility tools on the same 78 pages, in the same browser, with one scoring rule. The pages are 21 pages with defects that need a rendered page (keyboard traps, clipping at 200% zoom, broken WAI-ARIA keyboard patterns and similar) with 10 clean controls, and 47 official W3C ACT test cases (24 failing, 23 passing). 45 pages have a labelled defect and 33 have none.

| Tool | Defects found (of 45) | Reports on pages without a defect (of 33) | F1 |
|---|---|---|---|
| DSAF | 44 | 12 | 0.871 |
| pa11y 10.0.0 | 30 | 16 | 0.659 |
| axe-core 4.14.1 | 25 | 7 | 0.649 |
| Lighthouse 13.7.0 (accessibility), 11 pages not scored | 19 | 3 | 0.613 |
| Siteimprove Alfa 0.121.0 | 21 | 8 | 0.568 |
| QualWeb 0.9.5 | 20 | 6 | 0.563 |
| HTML_CodeSniffer 2.5.1, 1 page not scored | 21 | 12 | 0.538 |
| IBM accessibility-checker 4.0.35 | 24 | 23 | 0.522 |

DSAF finds the most defects and has the highest F1 over all 78 pages. On the 47 ACT pages alone it is fourth of eight by F1, and four tools report on fewer clean pages. The 21 defect pages were written around the rules DSAF has, and the DSAF project wrote the harness and chose the ACT rules.

[Method, limits and all tables](https://github.com/cyberskill-official/dsaf/blob/main/benchmarks/accuracy/COMPARISON.md)

## Current release

The current release of `@cyberskill/dsaf`.

| Version | Highlights | Status |
|---|---|---|
| v2026.12.4 | The documentation, this site and `dsaf help` are rewritten in plain language, and a comparison with other tools on a third-party benchmark is published. Releases are tagged and published by a workflow after approval. No rule or gate changed: 141 rules. | Pre-release (next) |

[Release notes](https://github.com/cyberskill-official/dsaf/blob/main/RELEASE_NOTES.md)
