# Core Concepts & Architecture

DSAF (Design System Audit Framework) combines static source analysis, design token verification, component adoption telemetry, live browser verification, and policy governance into one cohesive system. Rather than enforcing a single checklist on every codebase, DSAF classifies the repository first and applies matching standards.

## 1. Three adaptive audit modes

Run `dsaf recon <directory-or-url>` to inspect what DSAF detects before running an audit.

| Audit Mode | Code | When DSAF selects it | Primary audit focus |
|---|---|---|---|
| **Design System Mode** | `Mode S` | The repository exports UI components or design system packages, defines W3C Design Tokens (`tokens/*.json`), includes Storybook stories, or carries a root `DESIGN.md`. | Token graph integrity, light/dark parity, semantic role contrast, stylesheet proliferation, Storybook story coverage, React Server Component barrel safety, `DESIGN.md` completeness, four-way Figma triangulation, and live component verification. |
| **Conformance Mode** | `Mode C` | An application consumes an internal or external design system package, structured token package, Tailwind `@theme` contract, or Figma Code Connect mappings. | Token compliance percentage, scale-aware drift (`exact`, `near`, `novel`), design system component adoption versus raw HTML elements, property overrides and `deprecatedProps`, inconsistent one-off component variants (`N-of-1` clusters), multi-route consistency, and live `--brand DESIGN.md` checks. |
| **Product Mode** | `Mode P` | A web application or prototype uses custom stylesheets or utility classes without a formal design system. | Web Content Accessibility Guidelines (WCAG) 2.2 Level AA compliance, `44x44` pixel mobile touch targets, overflow clipping, interactive keyboard behaviors, deterministic visual craft, advisory AI-slop detection, and optional starter `DESIGN.md` generation. |

## 2. Four Surface Modes

In addition to architectural topology, `dsaf recon` identifies the product's primary **Surface Mode** so visual and usability criteria reflect what the interface is built to accomplish:

- **`Persuade`:** Marketing, pricing, and launch pages evaluated for focal hierarchy, call-to-action clarity, and visual restraint.
- **`Operate`:** Dashboards, editors, settings screens, and data tables evaluated for scanability, layout density, keyboard efficiency, and sibling control consistency.
- **`Read`:** Documentation sites, articles, and release logs evaluated for typographic hierarchy, comfortable line length (`45ch` to `75ch`), and findability.
- **`Experience`:** Interactive canvases, galleries, and spatial showcases where the primary artifact leads the visual composition.

## 3. Three-tier enforcement model (`Floor`, `Reflex`, `Finish`)

Every one of DSAF's 174 rules belongs to an operational tier ([Rule Reference](rules-reference.md)):

| Tier | Default severity | Can it be waived? | Role in quality gates |
|---|---|---|---|
| **Floor** | `error` | Inline `dsaf-ignore` comments are rejected (`dsaf/floor-waiver-rejected`). Central waivers require `allowFloorWaivers: true` plus `approvedBy` and `expires` in `.dsaf/waivers.json`. | Non-negotiable accessibility, keyboard focus, contrast, motion safety, broken-image, runtime script error, and policy integrity checks. Blocks the default gate with exit code `1`. |
| **Reflex** | `warning` | Inline `/* dsaf-ignore <rule-id> -- <concrete reason >= 12 chars> */` or central waiver with SHA-256 `evidence` receipt. | Design system drift, hardcoded colors, `!important` overrides, off-grid spacing, deprecated property usage, disabled cursor hints, and visual craft heuristics. Fails when `--fail-on reflex` is set. |
| **Finish** | `note` | Advisory (`--report-unused-ignores` flags obsolete `dsaf-ignore` comments). | Story coverage cues, low component adoption cues, orphan semantic variables, stylesheet proliferation census, heading orphan balance, and the advisory `0..100` AI-slop score. |

### Gate profiles

`--profile <name>` (or `DSAF_PROFILE` / `"profile"` in `dsaf.config.json`) determines which Floor rules are enforced as blockers in a given environment. Demoted Floor findings remain visible at `Reflex` with a `demotedBy` metadata tag.

- **`wcag22-aa` (default):** Enforces Web Content Accessibility Guidelines 2.2 Level A and AA Floor rules plus tool-integrity rules (rejected waivers, scorecard regressions).
- **`wcag21-aa`:** Same baseline as `wcag22-aa`, excluding criteria introduced specifically in WCAG 2.2 (such as Focus Not Obscured (Minimum) `2.4.11` and Target Size (Minimum) `2.5.8` checks where mapped).
- **`design-system`:** Enforces everything in `wcag22-aa` plus design system governance, token contrast, React Server Component barrel safety, and engineering hygiene rules.
- **`strict`:** Enforces every Floor rule across the entire catalog alongside `axe-core` best-practice rules.

### Vendored and generated files

A file that declares itself vendored or generated (a `DO NOT EDIT`, `@generated` or `auto-generated` marker in a comment of its first 10 lines, or a path in the `vendored` key of `dsaf.config.json`) is still analysed, and its findings are still listed, but at `Finish` with `demotedBy: "vendored:<marker>"`, so a copy of upstream code nobody edits by hand does not fail the gate. A marker comment alone moves `Reflex` findings only: a `Floor` finding in such a file keeps gating until the config lists the file under `vendored` or sets `"trustVendoredMarkers": true`, because a comment in the scanned file should not be able to switch off the accessibility gate. The file is listed in `files.vendored` and the text summary says how many findings were moved. This holds under every profile, `strict` included; `--gate-vendored` (or `"gateVendored": true`) makes these files gate like authored code. A finding that a locked config setting covers (`profile`, `allowFloorWaivers` or its rule in `locked`) keeps its tier unless that config locks the vendored decision too. See [Vendored and generated files](configuration.md#vendored-and-generated-files).

### Story and example files

Findings in Storybook stories and usage examples (`*.stories.*`, `*.story.*`, `*.example.*`, `*.examples.*`, and files under `stories/`, `__stories__/`, `examples/`, `demo/` or `demos/`) are still reported. Their `Reflex` findings are reported one level lower, at `Finish`; their `Floor` findings keep gating, because a file's name and place are part of the change, unless the reviewed config sets `"lowerStoryFloor": true` (then `Floor` becomes `Reflex`). Each finding carries `fileKind`, a lowered one also `fileKindFrom`, and the gate follows the reported tier in every output. See [Story and example files](configuration.md#story-and-example-files).

### What the static accessibility rules take as given

The static rules read one file at a time. When something is missing in the file, these are the only things that excuse it. Everything else is reported, also when a person can see that it is fine, and can be [waived](configuration.md).

| Rules | What excuses the element | Where |
|---|---|---|
| `a11y-heading-order`, `a11y-document-title`, `a11y-landmark-main`, `a11y-table-headers`, `a11y-td-headers-attr`, `a11y-media-has-caption`, `a11y-role-img-name` (an `<svg>` without a `<title>`), `a11y-label` (a `<label>` without a control) | A component, a `<slot>`, or `{children}`, `{slots.name}`, `{@render name()}` and `{renderName()}` as the whole value | React, Vue, Svelte, Astro, Lit |
| The same | `{% include %}`, `extends`, `block`, `embed`, `render`, `partial`, `component`, `slot`, `section`; `{{ include() }}`, `block()`, `component()`, `render()`, also with `\|raw` | Jinja, Django, Nunjucks, Twig, Liquid |
| The same | `{{> name}}`, `{{yield}}`, `{{outlet}}`; `{{ template "name" }}`, `block "name"`, `partial "name"` | Handlebars, Mustache, Ember; Go, Hugo |
| The same | `<%= render %>`, `yield`, `content_for`, `partial`; `<%- include() %>`; `<%@ include %>`, `<jsp:include>`, `<c:import>`, `<tiles:insertAttribute>` | ERB; EJS; JSP |
| The same | `include`, `require`, `get_header()`, `get_footer()`, `get_sidebar()`, `get_template_part()`, `$view->render()`, `->include()`, `->partial()` | PHP |
| The same | `@include()` and its variants, `@yield()`, `@extends()`, `@component()`, `@livewire()`, `{{ $slot }}`; `@RenderBody()`, `@RenderSection()`, `@RenderPage()`, `@Html.Partial()`, `@await Component.InvokeAsync()`, `<partial>`, `<vc:name>` | Blade; Razor |
| The same | `{include file=…}`, `extends`, `block`; `<#include>`, `<#nested>`; `<!--#include -->`, `<!-- @include -->`, `@@include()` | Smarty; FreeMarker; server-side includes and build tools |
| The same | `th:replace`, `th:insert`, `th:include`, `layout:decorate`, `layout:fragment`, `ng-include`, `ng-view`, `ui-view`, `w3-include-html`, and `hx-get` with `hx-trigger="load"` | Thymeleaf, AngularJS, htmx |
| `a11y-label` (a `<label>` without a control) | Also `{% render_field %}`, `{{ form_widget() }}`, `Form::text()` and the other field helpers of Laravel, `f.text_field` and the other field helpers of Rails, `form_input()` of CodeIgniter, `$form->field()`, `@Html.TextBoxFor()` and the other field helpers of Razor | Server templates |
| `a11y-table-headers`, `a11y-td-headers-attr`, `a11y-media-has-caption`, `a11y-role-img-name` (an `<svg>`), `a11y-label` | An attribute or tag that writes HTML into the element or an element in it (`v-html`, `x-html`, `innerHTML`, `dangerouslySetInnerHTML`, `th:utext`, `ng-bind-html`; `{@html}`), but not on a `<tbody>` | React, Vue, Svelte, Astro, Alpine, Thymeleaf, AngularJS |
| `a11y-table-headers`, `a11y-td-headers-attr` | A value directly in `<table>`, `<thead>` or `<tr>` (`<tr>{cells}</tr>`); a call for a text such as `{t("x")}` is none | React, Astro, Lit |
| `a11y-label` (a `<label>` without a control) | Any value that is not only a written text (`{field}`, `{t("x")}`) | React, Svelte, Astro, Lit |
| `a11y-click-events-have-key-events` | A handler that starts with a test that the click came from a control of the element (`if (!event.target.closest("button")) return;`, `=== null`, `.matches()`, `.classList.contains()`, `.tagName`), or does nothing but `if (…) { … }` or `… && f()` with the opposite test, or only moves the focus to a field in the element. The handler is in the attribute or is a function of the same file; in Lit, it is in the template | All |
| `a11y-no-duplicate-id`, `a11y-landmark-unique`, `a11y-heading-order` | Two branches that exclude each other, unless a statement between them mentions a name of the condition (a condition, a loop head and an output without a call do not count), or both are in one loop. A block that gets a value (`find_each do \|user\|`, `{{#list users}}`) is a loop | Server templates in `.html` |
| `a11y-heading-order`, `a11y-landmark-unique` | The inside of a closed dialog (`aria-hidden="true"`) is not compared with the page | All |

An output such as `{{ title }}`, `{!! $html !!}`, `<%= t("x") %>` or `{{ x \| safe }}`, a condition and any other call or directive give a button, a link or a heading its text, but stand for none of the missing things above. What is in a table cell or a `<caption>` cannot be the header row, and what is in a `<p>`, `<a>`, `<span>` or `<div>` of a `<video>` cannot be its track.

## 4. Four-vertex design system triangulation

Design systems break silently when design tools, token packages, documentation, and production stylesheets drift apart. DSAF verifies alignment across up to four vertices using `dsaf figma-diff` and `dsaf design-md`:

1. **Defined:** W3C Design Tokens (`tokens/*.json`) and CSS custom properties (`var(--*)`).
2. **Designed:** Exported Figma variables and Code Connect mappings (`*.figma.ts`, `*.figma.tsx`).
3. **Shipped:** Computed CSS custom properties (`computedVars`) and rendered elements captured from live browsers (`dsaf runtime`).
4. **Documented Intent:** Contrast-verified `DESIGN.md` specifications (`dsaf design-md` and `--brand DESIGN.md`).

When Figma exports are unavailable, DSAF automatically degrades to two-vertex (**Defined vs. Shipped**) or three-vertex (**Defined vs. Shipped vs. Documented Intent**) verification without fabricating design data.

### Scale-aware drift: `exact`, `near`, `novel`

Each hardcoded color, spacing, or radius finding is compared with the values the project already defines (CSS custom properties and design tokens) and gets a `scaleClass`. Findings in the `near` and `exact` classes also carry `nearestToken`, and the message shows the distance, for example `(near --color-primary, ΔE_OK=0.0017)`.

Color distance is ΔE<sub>OK</sub>: the Euclidean distance between the two colors in the OKLab color space, with lightness `L` on its native `0` to `1` scale. Identical colors give `0`, black against white gives `1`, and most visibly different pairs fall between `0.02` and `0.5`. Tools that report CIE ΔE values (ΔE76 or CIEDE2000) put lightness on a `0` to `100` scale, so their numbers are roughly 100 times larger and are computed with different formulas: DSAF's `0.0017` and another tool's `0.2` can describe the same pair. Compare DSAF values only with other DSAF values.

| `scaleClass` | Color | Spacing and radius |
|---|---|---|
| `exact` | ΔE<sub>OK</sub> at most `0.0001` (or the same 8-bit sRGB value, when both colors are inside sRGB) and alpha within `0.01` of a defined color. | Within `0.01px` of a defined value. |
| `near` | The closest defined color with ΔE<sub>OK</sub> at most `0.04` and alpha within `0.05`; the message shows `ΔE_OK=<distance>`. | The closest defined value within `2px`; the message shows `Δ=<n>px`. |
| `novel` | No defined color within ΔE<sub>OK</sub> `0.04`. | No defined value within `2px`. |
| `unresolved` | The value could not be read as a static color (for example it depends on a runtime variable). | The value could not be converted to pixels. |

A `near` finding usually means the token exists and the hardcoded value is a copy that drifted. A `novel` finding is a value the design system does not have yet.

Files DSAF wrote itself never count as project source or as a token source, but the generator marker alone (a `<meta name="generator" content="dsaf ...">` tag in an HTML file, a first `"schema": "dsaf-..."` key in a JSON file) is one line anyone can add, so it never exempts a file by itself. A marked file is left out only when it lies under the current run's `--out` directory or under a directory named `audit-output` or `dsaf-audit-output`, or when its content has the full shape of DSAF output (the exact head and page structure of the HTML report, or a complete document of a DSAF schema with every required key) and another file in the same directory is a DSAF run artifact with the full shape too, one of the two being an `--out` artifact name (`audit-summary.json`, `recon.json`, `tokens.json`, `runtime.json`, `figma-diff.json`) holding the schema of that name. Any other marked file is scanned like the rest of the project. The current run's own `--out`, `--html`, `--sarif` and other report paths are always left out. Left-out files are counted as `files.generatedCount` and listed in `files.generated` of the JSON output, and the `dsaf check` summary reports them as `N DSAF report files ignored`. Those not under the current run's output directory are also listed in `files.skipped` with reason `dsaf-output` and counted in `files.generatedUnanalysedCount`: they make coverage `partial`, so `--fail-on-unanalysed` fails on them. A hand-made page with a copied report head next to a copied summary is therefore left out of the findings, but it is never a silent pass. The question whether something else in the project sets a token (see [Replacing hardcoded colors with tokens](getting-started.md#replacing-hardcoded-colors-with-tokens)) needs no such evidence: there the marker, the `.sarif` or the `.dsaf.bak` name is enough.

### Source file types

The static checks read `.css`, `.scss`, `.less`, `.pcss`, `.postcss`, `.html`, `.htm`, `.js`, `.jsx`, `.ts`, `.tsx`, `.vue`, `.svelte`, `.astro` and `.mdx` files. The token scan (`dsaf tokens` and the `drift` figures such as `tokenCompliancePct`) audits the same set except plain `.js` and `.ts` modules, which it reads only to find custom-property consumers. Three of the file types are read through the scanner of a language they resemble, with every line and column kept:

| Type | Read as | What is checked | What is not |
|---|---|---|---|
| Less (`.less`, `<style lang="less">`) | SCSS: `@name: value` is a variable definition like `$name: value`, `@name` a variable reference, `@{name}` interpolation | The stylesheet rules of `.css` and `.scss` files: hardcoded and named colors, off-grid and off-scale spacing, font size, radius and z-index, `!important`, outlines, transitions, physical properties and the rest. Less variables join the token scale. | Mixin and detached-ruleset calls, `:extend`, guards, mixin parameters, maps and detached rulesets, and `~"..."` escapes are skipped. `dsaf fix` does not edit Less files. |
| PostCSS (`.pcss`, `.postcss`) | CSS | Everything a `.css` file gets. | Plugin syntax that is not CSS (such as `$var` from postcss-simple-vars) is read as plain CSS. |
| MDX (`.mdx`) | Astro-style markup | The JSX and HTML elements and their attributes: accessibility rules, inline `style` objects and attributes, and `class`/`className` Tailwind checks. | Markdown is not code: frontmatter, `import`/`export` blocks, fenced, indented and inline code, the content of `<code>` elements, autolinks and escapes are skipped, so a code sample showing `<img src="x">` or `color: #fff` is not a finding. `dsaf fix` does not edit MDX. |

Two kinds of markup need more than the plain HTML attributes:

- **Angular:** in `.html` templates, `[class]`, `[ngClass]`, `[style]`, `[ngStyle]` and `[style.color]` are read like Vue's `:class` and `:style`. The file scan also reads the inline CSS of `@Component({ styles: [...] })`; the token scan does not, because it skips plain `.ts` modules. Not read: an inline `template:`, `[class.name]`, a binding with a unit (`[style.width.px]`), and a value that comes from a component property. `dsaf fix` does not edit these bindings.
- **Server templates in `.html`** (Jinja, Django, Liquid, Handlebars, Mustache, ERB, PHP, Go and Hugo): a class next to a condition or a loop (`{% if a %}p-4{% endif %}`, `{{ if .A }}p-4{{ end }}`) is a class of its own; inside a word (`btn-{% if a %}red{% endif %}`) it is not judged. The same holds for a declaration or a value in a `style` attribute or a `<style>` block (`width: {% if a %}100vw{% else %}50%{% endif %}`), and for the strings of a condition in an output tag (`color: <%= a ? '#333' : '#444' %>`). The style rules, the custom rules included, never read two branches of one condition together: `outline-none` in one branch and a `focus-visible:` ring in the other is a finding. A condition has one answer on the whole page: `{% if a %}` in a class list, `{% if not a %}` next to it and `{% if a %}` in a `<style>` block, or around the element, go together. `and`, `or`, `not`, parentheses, `elif`, `unless`, `switch` and ternaries are read, and two comparisons of one name with different values (`size == "sm"`, `size == "lg"`) are never both true. A branch for several values (`{% when "sm" or "md" %}`, `size in ["sm", "md"]`, `eq .Size "sm" "md"`) is a comparison with each of them. A condition that the scan cannot read, such as a function call, is one question of its own, with the same answer wherever the same text stands. A loop, and a Mustache section without its opposite, counts as rendered unless it has a branch for the empty case (`{% empty %}`), or a condition in the same element, around it or in a `<style>` block asks about the same list (`{{^items}}`). When the conditions give up to 16 different texts of the page, each of them is read. With more, 16 are chosen: each opening tag is read in its own ways, together with those of the `<style>` blocks, as far as the 16 texts can hold them; then the branches that are still left are read together, as one more text. So on such a page each branch that can be rendered is read, but a finding that needs a certain combination of conditions can be missed. What a comment of the template engine holds is not checked. An attribute, a value or a text that the template writes counts as unknown, not as missing.

Sass indented syntax (`.sass`) and Stylus (`.styl`) have no braces or semicolons, which the scanners rely on, so they are reported as skipped (`unsupported-extension`), as are template languages such as `.hbs`, `.erb`, `.php`, `.twig`, `.cshtml`, `.razor`, `.xhtml`, `.jsp`, `.ejs`, `.njk`, `.liquid`, `.mustache`, `.handlebars`, `.pug`, `.haml`, `.slim`, `.gohtml`, `.ftl`, `.heex`, `.leex`, `.latte`, `.aspx`, `.shtml`, `.jspx`, `.svx` and `.marko`. `.j2`, `.jinja`, `.jinja2`, `.tmpl` and `.tpl` files are not listed: they are templates for any kind of file, not only for pages. A `<template lang="pug">` of a `.vue` file is listed as `unsupported-template-language`; the script and the styles of that file are checked.

A `<style lang="sass">` or `<style lang="stylus">` block of a Vue, Svelte or Astro file is checked: the scan reads the braces and semicolons from its indentation. `dsaf fix` does not edit these blocks.

## 5. Deterministic scorecards, maturity ladder, and anti-prose cap

For full design system, usability, and visual audits (`dsaf scorecard`), every criterion (`U01–U18`, `V01–V11`, `DS01–DS12`) uses a discrete `0 / 1 / 2 / N/A` scale:

- **`2` (Pass):** Verified with zero active Blocker, Major, or Moderate findings.
- **`1` (Partial):** Fundamentally functional with Minor/Moderate findings or incomplete runtime proof; must cite linked Finding identifiers.
- **`0` (Fail):** Active Blocker, systemic Major finding, or missing required evidence.
- **`N/A` (Not Applicable):** Excluded from the pillar denominator only when accompanied by explicit ownership metadata (`reason`, `owner`, `verifiedBy`; enforced strictly with `--strict-na`).

In **Design System Mode (`Mode S`)**, `dsaf scorecard` enforces a **three-band anti-prose cap**: documentation claims (`prose`, up to 40%) can never yield a passing score of `2` if shipped code artifacts (`artifacts`, 40%) and automated or CI verification proof (`verification`, 20%) are both zero.

### Design system maturity ladder

| Level | Score range | Operational threshold |
|---|---|---|
| **L0 — Ad-Hoc** | `0 – 19.9` | Inline styles and arbitrary values without shared tokens or components. |
| **L1 — Documented** | `20 – 39.9` | Static style guides only (capped by the 40% anti-prose rule). |
| **L2 — Defined Baseline** | `40 – 59.9` | Core tokens and base primitives exist with manual governance. |
| **L3 — Built & Shipped** | `60 – 74.9` | Automated token pipeline, core components, Storybook/previews, and runtime WCAG AA verification. Maximum level permitted for unverified self-audits. |
| **L4 — Measured & Enforced** | `75 – 89.9` | Zero unresolved regressions, Continuous Integration drift gates, and measured adoption telemetry. |
| **L5 — Optimizing & Agent-Ready** | `90 – 100` | Multi-platform token parity, automated four-vertex triangulation, external verification, and executable AI guardrails. |

## 6. Dual-Track Preview Shell and Persona Matrix

- **Dual-Track Preview Shell ([live demo](/demo/preview-shell.html)):** Rather than proposing abstract redesigns, DSAF workflows generate single-file HTML comparisons containing `Before`, `Track A` (minimal safe fix within the existing architecture), and `Track B` (structural upgrade). Every preview runs inside CSS `@container` frames (`1440px`, `768px`, `390px`) across light and dark modes, four data states (`default`, `empty`, `stress`, `error`), and interactive finding pins — and is itself verified by `dsaf runtime`.
- **Signal-Driven Persona Matrix (`dsaf personas`):** Automatically synthesizes user personas from repository signals (such as high-density tables, right-to-left styles, form complexity, or AI agent states) merged with custom team definitions in `.dsaf/personas.custom.json`. Every defect in `dsaf audit --html` maps directly to the affected personas.

## 7. Churn-proof baselines and cryptographic receipts

- **Finding Baselines (`dsaf baseline write`):** An entry of a `dsaf-finding-baseline/2` document has the fields `ruleId`, `tier`, `file`, `snippetHash` and `occurrence`, and never a line number. A finding is new unless an entry is proven to be its own. When DSAF cannot tell, the finding is new, or the comparison stops with exit code 2.
  - **What a finding is known by.** `snippetHash` stands for what the finding is about:

    | Findings | Known by |
    | --- | --- |
    | Rules that check source code, and custom rules | The declaration, selector, statement or element at the line and column of the finding |
    | Token files and `DESIGN.md` | The token with its value, and the names in the message: both tokens of a contrast pair, and the mode |
    | A component, a locale, a package or a file as a whole (`component-parity-gap`, `rsc-barrel-use-client`, `a11y-document-title`) | The file and the name of the component, the locale or the package. A component that lacks one more part is the same finding |
    | The adoption of the design system (`adoption-low`, `story-coverage-gap`) | The scanned directory. The totals of `css-proliferation` are of the whole project |
    | The browser audit | The page, route or component, and the selector or the name that the check gives the element |
    | Waiver comments | The comment and the rule that it names |
    | All others, and every finding for which the above is not certain | The rule, the file and the whole message |

  - **What formatting keeps.** The hash of source code leaves out what formatters such as Prettier and minifiers such as esbuild rewrite: line breaks, and white space around punctuation; comments; the kind of quotes, and the backslash in front of a quote; semicolons, and the last comma of a list; `/>` or `>`; the case of hex colours and of units, `#aabbcc` or `#abc`, `.5` or `0.50`, `0px` or `0`. In scripts it also leaves out the braces of `src={"a.png"}`, the brackets of `(e) => go(e)`, and brackets around a whole expression, around an element, and around `a && b` in an `||`. Everything else is part of the code: the order of attributes and declarations, the case of names, a selector or an attribute that a tool merges, splits or drops, other brackets, and HTML entities. After such a rewrite the finding is new.
  - **One entry, one finding.** While the finding of an entry is still in the project (active, waived or pre-existing), the entry answers for that finding and for no other. An entry can answer at another path (`movedFindings`) only for a finding of source code or of a token file, and only when its own file no longer exists, or was checked and no longer has that code. So moving, renaming or splitting files gives no new findings of these rules, and a copy of a baselined finding is new. All other findings are new when their file or page has another name. Two identical findings of one file differ only in their order, so the entry answers for the first of them: a copy inserted above an accepted finding, with a waiver or without, takes its entry, and the accepted one below it is reported as new.
  - **What a run did not check stays.** An entry whose file is outside `--scope`, covered by `ignores`, excluded or not analysed, or whose page was not opened, is reported in `notJudgedCount`, and every text output names the count. The same goes for a check that the run did not make: a browser audit or an option such as `--zero-js` or `--rtl` that was not asked for, another `DESIGN.md`, or a rule that is off in the config. It is never called resolved, and `write` and `prune` keep it. When a file no longer exists, its entries are resolved only when the run read every file in which the code can be now: with `--scope`, or when a file that was ignored or not analysed has the same code or cannot be read, they stay. Code that moves from a file that still exists into one that the run did not read counts as resolved. When a file is renamed to an ignored path and also copied to one that is read, the entry answers for the copy.
  - **Reports.** `dsaf baseline --findings` takes the reports of `dsaf audit`, `dsaf hook check`, `dsaf tokens`, `dsaf adoption` and `dsaf runtime`. Each speaks for its own rules only. `dsaf hook check` without `--tier all` speaks for the entries of the tier that it lists, as long as its profile and rule set are those of the baseline. The scans of `hook check` and of `tokens` both find `dsaf/hardcoded-color`, `dsaf/important-override` and `dsaf/tailwind-arbitrary`, so neither report alone calls an entry of these rules resolved; `dsaf audit` does. Write the report with the same release as the baseline: one of an earlier release has no columns for the findings of the token scan. A report that was cut (`--max-findings-in-summary`) or written with `--scope-new` cannot be compared at all: `dsaf baseline` stops with exit code 2. So does it when a report names only 200 of the files it left out and an entry depends on the others: write it with `--max-findings-in-summary 0`.
  - **The same directory.** A baseline of a project takes reports of that project. For a part of it, use `dsaf audit . --scope src`, not `dsaf audit src`: there the paths start at `src`. An audit or a report of `src` with the baseline of the directory above stops with exit code 2, and so do `write` and `prune` with it. DSAF knows the directory above from the Git repository, the current directory and the files of the findings. Outside a Git repository a report does not name its directory, so there it cannot tell for a report without a finding in a source file.
  - **With `--scope`.** A run with `--scope` sees the files of the scope only, and every finding it has there counts. Some can be wrong because a file outside of the scope is missing: `semantic-orphan-var` (another package uses the variable), `tailwind-theme-contract` (another package has the theme), `off-scale-*` (another package has more steps of the scale) and `dtcg-unresolved-ref` (another package has the token). When one of these is new, `dsaf audit` scans the whole project once more and drops it if that scan read the same file and does not have the finding; `dsaf baseline write --scope` does the same. A report of a scope with such a new finding is refused by `dsaf baseline --findings`. What only the whole project shows, such as a spacing that is off a scale of another package, needs a run without `--scope`. The other way round, a baseline of the whole project does not have what only a scan of the scope finds: `adoption-low` and `story-coverage-gap`, which count the files of the scanned directory (the result then has a `notice`), and findings about tokens or components whose names several packages use, as the scan of the whole project takes them together. Read these and accept them once with `dsaf baseline write . --scope <dir> --allow-increase`. A file that is renamed and leaves the scope keeps its entries until a run of the whole project.
  - **When to rewrite a baseline.** Baselines written by earlier releases keep working for the code that they were written for, also when comments are added or a file is renamed. Their hashes stand for a line, though: rewrite such a baseline before you format or minify the code, or the findings on the changed lines are new. An entry of an earlier release matches in its own file, or in another one when its own no longer exists. Rewrite one with `dsaf baseline write` when it holds findings of the browser audit: its entries name the page but not the element, so they match on their own page only, by count (the result then has a `notice`), and after renaming the page they do not match. Give `write` a report of the same pages with `--findings`. Rewrite it also when the project has waived findings: only a new baseline records which findings were waived when it was written. DTCG token findings in `.json` files reported line 1 in earlier releases and now report the line of their token; an entry written for one of them still matches it in the same file. Selectors that count siblings (`:nth-child`) change when an element is inserted before them, and the finding is then new.
- **SHA-256 Receipts (`dsaf doctor --refresh-receipts`):** Waivers and `N/A` justifications can attach cryptographic `sha256:<64-hex>` file hashes in `evidence`. `dsaf doctor` and `dsaf check` detect modified or deleted evidence files as `dsaf/waiver-receipt-drift`.
- **Visual-Impact Diff Classification (`dsaf classify-diff`):** Classifies unified Git diffs into `logic-only`, `appearance-only`, or `interaction-affecting` buckets so Continuous Integration workflows can route full browser and keyboard verification strictly when interaction or layout behavior changes.
