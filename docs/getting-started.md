# Getting Started

**DSAF (Design System Audit Framework)** audits web front ends across every layer of UI engineering: W3C Design Tokens, component adoption and overrides, `DESIGN.md` intent specifications, live accessibility, dark-mode contrast, layout resilience, and visual craft. Run it from your terminal, inside an AI coding agent over Model Context Protocol (MCP), or on pull requests in Continuous Integration.

## Prerequisites and installation

DSAF requires **Node.js 20 or later** and ships with **zero npm runtime dependencies**. Run it immediately without installing packages globally:

```bash
npx @cyberskill/dsaf check .
```

Static checks analyze source code and stylesheets using Node.js alone. Browser verification commands (`dsaf runtime`, `dsaf inspect`, and `--url` / `--storybook` flags) use Playwright when present in your environment ([Browser Verification](browser-verification.md)). Version `2026.12.16` includes **174 audit rules** ([Rule Reference](rules-reference.md)) and **31 commands** ([Command-Line Reference](cli-reference.md)).

## 1. Run a quick repository check

```bash
npx @cyberskill/dsaf check .
# Or pass a target directory directly:
npx @cyberskill/dsaf ./apps/web
```

DSAF automatically detects whether your repository is a standalone design system (**Design System Mode**), an application consuming a design system (**Conformance Mode**), or an application without a formal system (**Product Mode**) and selects relevant checks automatically.

## 2. Generate an offline HTML audit report

Write an interactive HTML dossier containing Findings, Persona Matrix impact, and Tokens & Telemetry tabs alongside machine-readable outputs:

```bash
npx @cyberskill/dsaf audit . --html audit-output/report.html --out ./audit-output
```

`--out <dir>` writes `audit-summary.json`, `audit-summary.md`, `recon.json`, and `tokens.json`, plus `runtime.json`, `figma-diff.json` / `.md`, and `audit-diff.md` when those phases execute.

::: tip Keep HTML reports inside `audit-output/`
`audit-output/` is not scanned on later runs; reports of an earlier run are listed as skipped (see [exit codes](exit-codes.md)). Writing an HTML report file outside that directory causes subsequent `dsaf check` or `dsaf audit` runs to scan the report itself as an application page.
:::

## 3. Read the verdict and exit codes

The terminal summary prints the gate verdict (`PASS` or `FAIL`; `PARTIAL` or `NO FILES` when files were left out; `INCOMPLETE` when a runtime target of `--url`, `--routes` or `--storybook` was not analysed; `audit-summary.md` then reads `Pipeline Status: INCOMPLETE`), active blocking (`Floor`) and warning (`Reflex`) finding counts, a `Files:` coverage summary showing how many files were analyzed, and the top five findings with their messages. When more findings exist, the summary says how many are hidden and prints the `--format dense` command that lists them all. The `Next:` line suggests `dsaf fix --dry-run` only when a reported finding has an automatic fix, and otherwise points to the [rule reference](rules-reference.md). Pass `--json` for full structured output or `--format dense` for compact agent-ready text.

| Exit code | Meaning |
|---|---|
| `0` | No gate failure. The heading says `PASS` only when every file in scope was judged; `PARTIAL` and `NO FILES` mean files were left out (see `Files:` or `files` in `--json`). |
| `1` | Gate failed: an active `Floor` finding, runtime failure, regression, `--fail-on-new` match, a supported file skipped for its size or binary content (allow with `--no-fail-on-unanalysed`), or any unanalyzed file under `--fail-on-unanalysed`. |
| `2` | Usage, configuration, or input error (unknown flag, missing target, invalid `dsaf.config.json` or `.dsaf/waivers.json`, unwritable output). |
| `3` | Incomplete execution: an in-scope file failed to read or analyze, a token JSON file failed to parse, or analysis crashed, exceeded nesting limits, or terminated a worker. Never treat exit `3` as a pass; set `DSAF_DEBUG=1` for stack traces. |

See [Exit Codes & Coverage](exit-codes.md) for every status rule and [Rule Reference](rules-reference.md) for rule-level fixes.

## 4. Connect to AI coding agents

### Claude Plugin Marketplace

Install via terminal CLI (auto-adds the marketplace):

```sh
# Standalone public plugin:
claude plugin install dsaf --marketplace cyberskill-official/dsaf

# Or CyberSkill internal unified hub (org members — installs cyberskill:dsaf and sibling skills):
claude plugin install cyberskill --marketplace cyberskill-official/plugins
```

*(In-session slash commands: run `/plugin marketplace add cyberskill-official/dsaf` then `/plugin install dsaf@dsaf`, or `/plugin marketplace add cyberskill-official/plugins` then `/plugin install cyberskill@cyberskill-plugins`.)*

For Claude.ai, Claude Desktop, or Claude Team without command-line access, download `dsaf-v*.plugin` (or `*-plugin.zip`) from [GitHub Releases](https://github.com/cyberskill-official/dsaf/releases) and upload it under **Plugins -> Add plugins -> Upload a file**.

### Configure skills and Model Context Protocol (`dsaf setup`)

```bash
npx @cyberskill/dsaf setup --agent claude
# Or configure Claude, Cursor, Codex, Antigravity, and .agents clients together:
npx @cyberskill/dsaf setup --agent all --scope user
```

`dsaf setup` installs the `dsaf` skill and registers the 16-tool stdio Model Context Protocol server (`dsaf mcp`). Model Context Protocol tools do not write files into your project unless `dsaf_audit` receives an explicit `outDir`. See [AI Coding Agents & MCP](ai-agents.md) and [Network and Privacy](network-and-privacy.md).

## 5. Apply safe automated fixes

```bash
# Preview deterministic Floor accessibility and stylesheet repairs
npx @cyberskill/dsaf fix src --dry-run

# Apply repairs with automatic file backups
npx @cyberskill/dsaf fix src --apply --backup
```

`dsaf fix` plans every Floor finding it can patch, plus every finding of a fixable rule that the gate profile did not demote. Name a rule with `--rule <id>` (repeatable) to plan only that rule; a named rule is planned even when the profile reports it at Reflex, so `--rule dsaf/a11y-positive-tabindex` fixes `tabindex="5"` and JSX `tabIndex={5}` under the default `wcag22-aa` profile. `--max-files`, `--backup`, `.dsaf/rules.json` `protectedFiles`, `--profile` and `--config` apply to every fix, and the dry run lists each finding it does not patch with the reason (in `--json` under `manualSkipped`).

Which forms each fixable rule patches:

| Rule | Patched | Listed as manual |
|---|---|---|
| `dsaf/a11y-positive-tabindex` | A number in HTML, JSX/TSX (`tabIndex={5}`, `tabIndex="5"`), Vue and Svelte templates | Nothing |
| `dsaf/a11y-no-autofocus` | Nothing | Every finding that `dsaf fix` plans for (see above), with advice. The focus can be the point, as in a search dialog or a field that the user just opened |
| `dsaf/a11y-html-has-lang` | With `--lang <tag>` (for example `--lang vi`): `<html>` without `lang` in HTML and in JSX/TSX layouts gets that language | Without `--lang`, because the language of the page is not guessed |
| `dsaf/no-transition-all` | Nothing | Every finding that `dsaf fix` plans for (see above), with the usual properties to choose from. Which properties change depends on scripts, frameworks and other rules, so add what the states of the element change |
| `dsaf/no-100vw` | Nothing | Every finding that `dsaf fix` plans for (see above), with advice. Whether `100%` can replace `100vw` depends on every ancestor of the box, and those can be in other files |
| `dsaf/no-outline-none-naked` | Stylesheets, `<style>` blocks; `@apply`; Tailwind classes in HTML, JSX/TSX, Vue and Svelte; an `!important` reset that is alone in a focus rule. The added `:focus-visible` outline uses `currentColor`, or `var(--focus, currentColor)` when every `--focus` in the target is an opaque color | Any other `!important` reset (`.e { outline: none !important; }`, or next to other declarations); a reset that a later focus rule keeps; a reset for an element that may show the focus style of another rule (`button:focus-visible` with `.btn`); inline style objects and CSS-in-JS |
| `dsaf/no-hover-on-disabled` | Stylesheets and `<style>` blocks, where the rule styles the hovered control itself: `:hover` gets `:where(:not(:disabled):not([aria-disabled="true"]))`, which does not change the specificity | Tailwind `hover:` classes, also with `@apply`, with the classes to write: `enabled:hover:` has a higher specificity, so it can override the pressed or focus style of a rule in another file or package; a rule that styles something else than the hovered control (`button:hover .tip`, `button:hover + .tip`, `button:hover::after`, `:has()`), such as a tooltip that says why the control is disabled |
| `dsaf/disabled-cursor` | Stylesheets, `<style>` blocks; `@apply`; Tailwind classes in HTML, JSX/TSX, Vue and Svelte | A rule whose selector list also matches enabled controls (`.btn, .btn:disabled`) |
| `dsaf/focus-outline-keyboard-only` | Tailwind `focus:ring-*` classes, also with `@apply` (rewritten to `focus-visible:`, with the `focus:ring-offset-*` and `focus:ring-inset` next to them) | CSS `:focus` rules; other `focus:` utilities |
| `dsaf/no-autoplay-unmuted` | Nothing | Every finding that `dsaf fix` plans for (see above), with advice. The sound of the video can be the point |
| `dsaf/hardcoded-color`, `dsaf/named-color` | Only with `--rule` for that rule, see below | Without `--rule`, every candidate, with the token to write; with it, every candidate that fails a safety rule |

The "Next: run fix" hint that `dsaf check` prints counts a finding only when `dsaf fix` would patch it. For `dsaf/focus-outline-keyboard-only` and `dsaf/no-hover-on-disabled` that is decided per finding, so a CSS `:focus` rule, a Tailwind `hover:` class or a rule such as `button:hover .tip` is not counted. A color is never counted, because it needs `--rule`. For the other rules the hint goes by the rule, because one message covers both their patched and their manual forms, so it can count an inline style object that the dry run then lists as manual.

DSAF does not prove that these edits look right everywhere: other files or packages may style the same element, so look at the diff.

A file that changes, or is removed, between the plan and the write is left as it is and listed with "changed since planning"; run `dsaf fix` again. A hardlinked file, a `.less` or `.mdx` file and a `<style lang="stylus">`, `lang="sass"` or `lang="less"` block are never edited, in the dry run and with `--apply` alike; their findings are listed as manual.

After the outline fix, an element that showed no focus style shows the ring on keyboard focus, also in place of an outline that it has in every state. A focus ring that another rule draws and that wins keeps its look; it can take the `outline-offset` of the added rule. Rules whose class names have nothing in common (`.btn` and `.primary:focus-visible`) are taken for different elements: when one element has both classes, look at its ring after the fix.

Before a file is written, and in the dry run, DSAF compares the planned text with the file: the same rules in the same order, the same selector branches (apart from `:hover:where(…)` and `:focus:where(:not(:focus-visible))`, which the fixes write and which do not change the specificity), and each declaration unchanged unless a patch names it; in markup, the same attributes of each tag, apart from those that a patch adds or changes. Only the `:focus-visible` rule of the outline fix may be new. If that does not hold, no patch of the file is made and each one is listed as manual with that reason. After `--apply`, a second run plans nothing.

### Replacing hardcoded colors with tokens

`dsaf fix <target> --rule dsaf/hardcoded-color` (or `--rule dsaf/named-color`) replaces a hardcoded color with `var(--token)`. Without `--rule` the finding is only listed, with the token to write, because an equal value does not show that the token has the meaning that the color has there. The replacement is made only when every safety rule holds:

1. The literal equals the token's value (`scaleClass: "exact"`, see [Scale-aware drift](concepts.md#scale-aware-drift-exact-near-novel)). A `near` match changes the rendered color, so it is applied only with `--allow-near` as well; without the flag the dry run lists it as skipped and names the flag.
2. Exactly one token has that value. When `--text-color`, `--spinner-color` and `--back-color` are all white, the literal is skipped as ambiguous.
3. The token is a CSS custom property defined at `:root`, `html`, `:host` or in a Tailwind `@theme` block, to a static color, and its name occurs nowhere else in the project except where it is read (`var(--name)`, `getPropertyValue("--name")`, Tailwind `bg-(--name)`) or gets the same color. The project is the git repository that holds the target (without git, the outermost folder with a `package.json`), and every text file in it counts: stylesheets, components, scripts, and templates such as `.html`, `.php` or `.erb`. Of a Markdown page, the front matter, the HTML tags and the `<style>` and `<script>` blocks count, because they reach the browser; the prose and the code samples do not (of MDX, everything but the code samples counts). Comments, dependencies, build output and the files that DSAF wrote (reports, SARIF files, `.dsaf.bak` copies, the generated discipline checker, preview clones) do not count either. Any other occurrence (a theme block, a media query, `{{ }}` after the name, an inline style, a class such as `[--name:red]`, `@property`, a string in a script) can give the token another value in one theme or state, so the literal is skipped, and the reason names the file and line. The same holds for a name that is put together and can match (Sass `--#{$name}`, `` `--${name}` ``, `"--" + name`; a `"--"` that is not joined to anything, such as a placeholder or a command-line flag, does not count, and neither does a TypeScript type such as `` `--${string}` ``, where the code around it shows that it is a type), for every token when a script calls `setProperty()` with a variable as the name, and for a token whose value is `var()` or `light-dark()`. Sass variables and tokens that exist only in a DTCG file are not written. In the stylesheet or the `<style>` element that defines the token the replacement is `var(--token)`; everywhere else, also in another `<style>` element of the same page, it is `var(--token, <literal>)`, because nothing shows that both apply. A token that a template or a component defines only under a condition or in a loop (`:root { {% if brand %}--brand: #05c;{% endif %} }`, `{dark && <style>…</style>}`, a `<style>` returned after `if (…) return null`, Svelte `{#if}`, Sass `@if`, a Less guard) is not used, like one that is defined only under `@media`. A component that another file renders under a condition is not seen as conditional. A token defined under `:host` is used only in the stylesheet or `<style>` element that defines it. A Tailwind `@theme` token always gets the fallback, and is skipped when the project uses `prefix()`, which renames the variable. A name that comes from outside the project (an API, a package) is not seen.
4. The literal is a plain property value in a `.css`, `.scss`, `.pcss` or `.postcss` file or in a `<style>` block of a `.vue`, `.svelte` or `.html` file. Strings (`content: "#fff"`), comments, `url()`, `var(--x, #fff)` fallbacks, token or theme blocks (a block that defines custom properties), `@theme`, `@mixin` and other at-rule bodies, and arguments of functions other than CSS gradients, `color-mix()`, `light-dark()` and `drop-shadow()` are never touched, so Sass or Less `darken(#fff, 10%)`, `rgba(#fff, 0.5)`, `mix()` and `color.adjust()` keep the literal they need at compile time. The browser must certainly keep the declaration as it is, because one with a `var()` is never ignored and would hide the fallback before it: a vendor prefix (`-moz-linear-gradient()`), the old gradient syntax (`linear-gradient(top, …)`), a hack (`\9`), a form that DSAF does not know, and a property that the block sets more than once are skipped. Less and MDX files are checked but never edited: their findings are listed as skipped with that reason.

JSX/TSX, CSS-in-JS templates, inline style attributes and objects, and Tailwind arbitrary values (`bg-[#fff]`) are not edited. Definitions in packages (`node_modules`) and in build output, and colors set at runtime from other sources, are not seen, so review the dry run before `--apply`. The same check runs inside `dsaf check`: a color finding carries a `tokenFix` object in `--json` output.

## Next steps

- [Core Concepts & Architecture](concepts.md): Audit modes, three-tier enforcement, scorecards, and Dual-Track previews
- [Design System & Token Auditing](design-system-auditing.md): W3C Design Tokens, `DESIGN.md`, Figma triangulation, and component adoption
- [Browser Verification & Visual Craft](browser-verification.md): Playwright verification, WCAG 2.2 probes, and visual craft checks
- [Configuration & Policy](configuration.md): `dsaf.config.json`, `extends`, `locked`, precedence, and `.dsaf/waivers.json`
- [Continuous Integration Recipes](ci-recipes.md): GitHub Actions, GitLab CI, Azure DevOps, and Jenkins pipelines
