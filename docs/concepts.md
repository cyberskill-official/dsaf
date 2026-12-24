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

The static rules read one file at a time. When something is missing in the file, only what this section lists excuses it. Everything else is reported, also when a person can see that it is fine, and can be [waived](configuration.md). **A part of the page**, **HTML**, **a form control**, **a label** and **a text** mean the forms in [the table below](#the-forms), and no others. A component is also a custom element (`<x-hero>`), and, in a table, an `<svg>` or a `<label>`, any tag of a tag library (`<form:input>`).

| Rules | What is missing | What excuses it | What does not |
|---|---|---|---|
| `a11y-heading-order` | A heading level between two headings | A part of the page, a component or a `<slot>` between the two | A component that brings no part of the page (the last two rows of the forms, and icons: `PlusIcon`, `IconPlus`, `SvgPlus`), unless `as`, `component`, `is` or `tag` is an expression or a heading (`as="h2"`), or a box gets a title (`<Container title="Plans">`). A component declared at the top level of the same file that shows no heading and no other content. What is in a text element such as `<p>`, `<span>` or `<button>` |
| `a11y-landmark-main` | `<main>` | The same as for a heading, in the `<body>` of an HTML file; an empty element with an `id`, `%sveltekit.body%` or `{{ APP }}`, when the `<body>` has nothing else but empty elements and scripts; a file without `</body>` and `</html>` that leaves a `<div>`, `<section>` or `<article>` open. In React, Svelte and Astro any component, `<slot>` or `{…}` in the `<body>` | What is in a `<header>`, `<footer>`, `<nav>`, `<aside>`, a link, a list item or a table cell of an HTML file |
| `a11y-document-title` | `<title>` | A part of the page or a component in the `<head>`, or on the `<head>` or `<html>` itself; `%sveltekit.head%`, `{{ HEAD }}`; in React, Svelte and Astro also a `{…}` or a `<slot>` in the `<head>`; in Next.js `export const metadata` with a `title`, or `generateMetadata` | What is in a `<style>`, `<noscript>` or `<template>` |
| `a11y-table-headers`, `a11y-td-headers-attr` | A header cell | A part of the page, HTML, any component or a `<slot>` in the table; in React, Astro and Lit also a `{…}` directly in `<table>`, `<thead>` or `<tr>` | What is in a cell, an attribute of a cell, a `<caption>` or a `<colgroup>`. HTML, or an attribute that fills the element, in a `<tbody>` or `<tfoot>` or in a row that is not the first of the table or in a `<thead>`. A text: `{t("x")}`, `{rows.length}` |
| `a11y-media-has-caption` | `<track>` | A part of the page, HTML, any component or a `<slot>` in the `<video>` | What is in a `<p>`, `<a>`, `<span>`, `<div>` or a tag of a tag library (`<c:out>`) |
| `a11y-role-img-name` | `<title>` of an `<svg>` | A part of the page, HTML or any component in the `<svg>` | |
| `a11y-label` | The control in a `<label>` | A part of the page, HTML, a form control, any component or a `<slot>` in the `<label>`; in React, Svelte and Astro any `{…}` that is not only a written text (`{"*"}`, `{required && "*"}`); in Lit any `${…}` | An output of a server template or of Vue: `{{ x }}` |
| `a11y-label`, `a11y-select-name` | The label of a control | See [the label of a control](#the-label-of-a-control) | |
| `a11y-button-name`, `a11y-link-name`, `a11y-heading-has-content` | A name | Any output, include, call or statement that writes; a part of the page, HTML or a text; a `ref`; `{...props}`; a component that is no icon; an icon with a name (`<PlusIcon title="Add">`); for a heading also any component, a `contenteditable`, an image without an `alt` (`a11y-image-alt` reports it), and, but not in React, an `id`, a `data-*` or an `hx-*` attribute on it | A comment, a condition or a loop without content, in a button or a link `<PlusIcon />` |
| `a11y-click-events-have-key-events` | A key handler | See [clicks for a control in the element](#clicks-for-a-control-in-the-element) | |

#### The label of a control

- **`<label for>` and `id`.** In a server template the two values have to be the same text; blanks do not count: `for="mail-{{ s.id }}"` is the label of `id="mail-{{s.id}}"`, and not of `id="name-{{ s.id }}"` or `id="{{ x }}"`. In a component, and in Alpine's `:id`, two expressions that are written in another way can be one id (`htmlFor={id}` and `id={props.id}`), unless the fixed text at their start or end differs. That text is read in `` `name-${i}` ``, `"name-" + i`, `"name-".concat(i)`, `["name", i].join("-")`, `name-{i}` (Svelte) and `name-{{ i }}` (Angular). When it cannot be read, as in `id`, `f(i)` or `a ? "x" : "y"`, the two can be one id, so nothing is reported.
- **Thymeleaf's `th:field`** writes the `id`, when the element has no own one: `*{a.b}` gives `a.b`, `${bean.a.b}` gives `a.b`, and `[` and `]` are left out (`*{rows[0].a}` gives `rows0.a`). A checkbox and a radio button get a number behind it (`a1`). The `for` has to be that id. In `*{rows[__${i}__].a}`, any text can stand for the part in `__`. A `th:for` with `#ids.next('a')` or `#ids.prev('a')` names a checkbox or a radio button of the field `a`; another `th:for` has to have the last word of the field.
- **`<Label htmlFor="a" />` without content** names nothing, in any framework.
- **A `<label>` without a text** names nothing, around the control or with `for`: `<label class="switch"><input type="checkbox"><span class="slider"></span></label>`. That is a label of elements that have no text, no name and no attributes but `class`, `style`, `id`, `for`, `key` and events; what is hidden in it, an `<svg>` without content in a `<title>` or `<text>` and without an `aria-label`, and an image with `alt=""` count as no text. The `aria-labelledby` of the control itself is no text of the label. A label that is hidden itself is not judged. A component, a slot, a `{…}`, another attribute, or a second control in the label can bring one, so nothing is reported. In a `.html` file, only a complete page without template tags and external scripts is judged.
- **A label beside a control with an `id`**, in the same element, or in the row around an element that has only this control: a label of the forms, `<slot name="label">`, `{renderLabel()}` or `{@render label()}`. When it names a field (`{{ form.email.label_tag }}`), it is the label only of the control with that `id` or `name`. `{label}` is a text.
- **A field component around the control**, such as `<FormField>` or `<Form.Item>`, with a `label`, or with a label component in it.

#### Clicks for a control in the element

A click handler needs no key handler when it does nothing unless the click came from a control in the element. It starts with that test (`if (!event.target.closest("button")) return;`, also `=== null`, `.matches()`, `.classList.contains()` or `.tagName`), or it is only `if (…) { … }` or `… && f()` with the opposite test. A handler that only moves the focus to a field in the element needs none either: `a.focus()`, `a && a.focus()` or `if (a) a.focus()`, and nothing else. `this.` can stand before it, and `?` or `!` behind a name. The field gets its name, and the handler reads it, in one of these ways:

| Where | The field | The handler reads it as |
|---|---|---|
| React, Preact | `ref={NAME}` | `NAME.current` |
| React, a function | `ref={(el) => (this.NAME = el)}` | `this.NAME` |
| Solid | `ref={NAME}` | `NAME` |
| Vue | `ref="NAME"` | `NAME.value`, `$refs.NAME`, `NAME` |
| Svelte | `bind:this={NAME}` | `NAME` |
| Angular | `#NAME` | `NAME`, `NAME.nativeElement` |
| Alpine | `x-ref="NAME"` | `$refs.NAME` |
| HTML | `id="NAME"` | `document.getElementById("NAME")`, `document.querySelector("#NAME")` |

A container needs no key handler either when all of its content is `<button>`, `<a href>` and `<input>` of the types `checkbox`, `radio`, `button`, `submit`, `reset` and `image`, directly in it and without a click handler of their own: the click of the key reaches it. That ends when the handler asks which element was clicked (`event.target === event.currentTarget`, `event.target.closest("button")`, `@click.self`), since it can leave out those controls. A handler that is not in the file cannot be read, so such a container is not reported.

The handler is written in the attribute, or is one function of the same file: `function on(e) {}`, `const on = (e) => {}` or `= function (e) {}`, also in `useCallback`; in a Vue component also a method `on(e) {}` or `on: function (e) {}`; in a React class, with `onClick={this.on}`, a method or a class field `on = (e) => {}`. A method of a Lit class (`@click=${this.on}`), a function that is imported and one that comes as a prop are not read, so the click is reported when the element has other content than such controls. A name that a component or a function around the element takes as a parameter, or that a loop around it gives, is that value, and not the function of the same name elsewhere in the file.

An option, a tree item, a row or a grid cell needs no key handler when another element has the focus and tells the active item with `aria-activedescendant`: the list around it, or a field whose `aria-controls` or `aria-owns` names that list. A field that names none answers for the next list in the file, or for the last one when none follows. When the item has no list around it in the file, one such field in the file is enough. A list with the props of a library (`<ul {...getMenuProps()}>`, `{...getListboxProps()}`) has the role, the keys and the active item from there, so no `role` has to be written on it.

#### Branches, ids and dialogs

- In a server template, two elements are never on the page together (`a11y-no-duplicate-id`, `a11y-landmark-unique`, `a11y-heading-order`) when their conditions exclude each other, such as `if a` and `if not a`. That ends when [an assignment](#assignments) to a name of the condition stands between the two. Nothing else ends it, so one limit remains: a call, an include or a loop variable of the same name that changes the value between the two is not seen. Two branches in one loop are both on the page: two turns of the loop can show both. A block or a section with a value (`find_each do |user|`, `{{#list users}}`, `{{#items}}`) is a loop.
- `a11y-heading-order` compares a heading with the nearest one before it that can stand right before it on a page, also a heading of another branch in the turn of the loop before. Two branches on a name from outside the loop (`items.map((item) => compact ? <h2/> : <h4/>)`) are never both there. A part of the page or a component counts as the level between two headings only when it can be on the page together with the second one.
- In Lit, each `html` template is read alone. A nested one that has a heading, a component or a `<slot>` counts as the level between two headings of the template around it. One limit remains: a skipped level between a heading in a nested template and one outside it, and equal ids in the two, are not seen.
- The inside of a closed dialog (`aria-hidden="true"`) is not compared with the page (`a11y-heading-order`, `a11y-landmark-unique`).

#### Assignments

For `$user->name` or `user.name` in a condition, an assignment to `user` counts, and one to `user.age` too. `+=`, `||=` and the like count as `=`. A template of Angular has no assignment.

| Where | An assignment to NAME |
|---|---|
| PHP | `<?php $NAME = 1; ?>`, `<?php $NAME++; ?>`, `<?php [$NAME, $z] = f(); ?>`, `<?php unset($NAME); ?>` |
| ERB, EJS, JSP | `<% NAME = 1 %>`, `<% NAME += 1 %>` |
| Blade | `@php $NAME = 1; @endphp`, `@php($NAME = 1)` |
| Razor | `@{ NAME = 1; }` |
| Razor, in `@if (b) { … }` | `NAME = 1;`, `NAME++;` |
| Jinja, Nunjucks, Twig | `{% set NAME = 1 %}`, `{% set NAME %}` |
| Liquid | `{% assign NAME = 1 %}`, `{% capture NAME %}`, `{% increment NAME %}`, `{% decrement NAME %}` |
| Django | `{% url "a" as NAME %}` |
| Go, Hugo | `{{ $NAME = 1 }}`, `{{ $NAME := 1 }}` |
| Smarty | `{$NAME = 1}`, `{assign var=NAME value=1}`, `{include file="a" assign=NAME}` |
| FreeMarker | `<#assign NAME = 1>`, `<#global NAME = 1>`, `<#local NAME = 1>` |
| JSTL, Struts | `<c:set var="NAME" value="1"/>`, `<c:remove var="NAME"/>`, `<fmt:message key="a" var="NAME"/>`, `<s:set name="NAME">1</s:set>` |

#### The forms

`NAME` stands for each name in the last column, and `*` for a word (after `render`, with a capital letter). An attribute counts only with a value, and it fills its own element. `translate="no"` and `translate="yes"` are HTML and bring nothing. `hx-get` counts only with `hx-trigger="load"`, with nothing after `load` but `once` and `delay:`, and when the content goes into the element itself. Other template tags, such as `{{ title }}`, `{!! $html !!}`, `<%= t("x") %>` and `{{ x | safe }}`, can give a button, a link or a heading its name, and are nothing else.

| Brings | Where | Form | NAME |
|---|---|---|---|
| A part of the page | React, Astro, Lit | `{NAME}` | `children`, `slot`, `slots`, `slots.*`, `slots.*()`, `render()`, `render*()` |
| A part of the page | Svelte | `{@NAME a()}` | `render` |
| A part of the page | Django, Jinja, Liquid, Nunjucks, Twig | `{% NAME "a" %}` | `block`, `component`, `embed`, `extends`, `include`, `partial`, `render`, `section`, `slot` |
| A part of the page | Twig | `{{ NAME("a") }}` | `block`, `component`, `include`, `render` |
| A part of the page | Twig | `{{ NAME("a")\|raw }}` | `block`, `component`, `include`, `render` |
| A part of the page | Handlebars, Mustache | `{{NAME a}}` | `>`, `#>` |
| A part of the page | Ember, Handlebars; Blade | `{{ NAME }}` | `yield`, `outlet`, `$slot` |
| A part of the page | Go, Hugo | `{{ NAME "a" . }}` | `block`, `partial`, `template` |
| A part of the page | ERB | `<%= NAME "a" %>` | `content_for`, `partial`, `render`, `yield` |
| A part of the page | EJS | `<%- NAME("a") %>` | `include` |
| A part of the page | EJS | `<%- await NAME("a") %>` | `include` |
| A part of the page | JSP | `<%@ NAME file="a" %>` | `include` |
| A part of the page | PHP | `<?php NAME "a.php"; ?>` | `include`, `include_once`, `require`, `require_once` |
| A part of the page | WordPress | `<?php NAME(); ?>` | `get_footer`, `get_header`, `get_sidebar`, `get_template_part` |
| A part of the page | PHP | `<?= $view->NAME("a") ?>` | `include`, `partial`, `render` |
| A part of the page | Blade | `@NAME("a")` | `component`, `extends`, `include`, `includeFirst`, `includeIf`, `includeUnless`, `includeWhen`, `livewire`, `yield` |
| A part of the page | Razor | `@NAME("a")` | `Html.Partial`, `RenderBody`, `RenderPage`, `RenderSection` |
| A part of the page | Razor | `@await NAME("a")` | `Component.InvokeAsync`, `Html.PartialAsync`, `RenderSectionAsync` |
| A part of the page | gulp-file-include | `@@NAME("a")` | `include` |
| A part of the page | Smarty | `{NAME file="a"}` | `block`, `extends`, `include` |
| A part of the page | FreeMarker | `<#NAME "a">` | `include`, `nested` |
| A part of the page | JSP, Tiles, JSF, ESI | `<NAME a="b"/>` | `c:import`, `esi:include`, `jsp:include`, `tiles:insertAttribute`, `tiles:insertDefinition`, `tiles:insertTemplate`, `ui:include`, `ui:insert` |
| A part of the page | Razor | `<NAME name="a" />` | `partial`, `vc:*` |
| A part of the page | Server-side includes and build tools | `<!--NAME "a.html"-->` | `#include`, `@extends`, `@include`, `@partial`, `TMPL_INCLUDE`, `include`, `partial` |
| A part of the page | Build tools | `<!--NAME:a.html-->` | `include`, `partial` |
| A part of the page | Vite | `<!--NAME-->` | `app-head`, `app-html`, `ssr-outlet` |
| A part of the page | Thymeleaf | `<div NAME="a">` | `data-layout-decorate`, `data-layout-fragment`, `data-th-include`, `data-th-insert`, `data-th-replace`, `layout:decorate`, `layout:fragment`, `th:include`, `th:insert`, `th:replace` |
| A part of the page | AngularJS, W3.JS | `<div NAME="a">` | `data-ng-include`, `ng-include`, `w3-include-html` |
| A part of the page | AngularJS | `<div NAME>` | `data-ng-view`, `ng-view`, `ui-view` |
| A part of the page | htmx | `<div NAME="a" hx-trigger="load">` | `data-hx-get`, `hx-get` |
| HTML | Vue; Alpine; React; Angular; Lit | `<div NAME="a">` | `v-html`, `x-html`, `children`, `dangerouslySetInnerHTML`, `innerHTML` |
| HTML | Thymeleaf, AngularJS | `<div NAME="a">` | `data-ng-bind-html`, `data-th-utext`, `ng-bind-html`, `th:utext` |
| HTML | Astro | `<div NAME={a}>` | `set:html` |
| HTML | Svelte | `{@NAME a}` | `html` |
| A text | Vue; Alpine; DOM properties | `<div NAME="a">` | `v-text`, `v-t`, `x-text`, `innerText`, `textContent` |
| A text | Astro | `<div NAME={a}>` | `set:text` |
| A text | Thymeleaf, AngularJS | `<div NAME="a">` | `data-ng-bind`, `data-th-errors`, `data-th-text`, `ng-bind`, `th:errors`, `th:text` |
| A text | Angular (ngx-translate, Transloco) | `<div NAME="a">` | `translate`, `transloco` |
| A text | Angular (ngx-translate, Transloco) | `<div [NAME]="a">` | `translate`, `transloco` |
| A text | i18next, Fluent | `<div NAME="a">` | `data-i18n`, `data-i18n-aria-label`, `data-i18n-html`, `data-i18n-key`, `data-i18n-text`, `data-i18n-title`, `data-l10n-id` |
| A form control | Django (widget tweaks) | `{% NAME form.a %}` | `render_field` |
| A form control | Twig | `{{ NAME(form.a) }}` | `form_widget` |
| A form control | Laravel | `{{ NAME("a") }}` | `Form::checkbox`, `Form::color`, `Form::date`, `Form::datetime`, `Form::datetimeLocal`, `Form::email`, `Form::file`, `Form::input`, `Form::month`, `Form::number`, `Form::password`, `Form::radio`, `Form::range`, `Form::search`, `Form::select`, `Form::selectMonth`, `Form::selectRange`, `Form::selectYear`, `Form::tel`, `Form::text`, `Form::textarea`, `Form::time`, `Form::url`, `Form::week` |
| A form control | Laravel | `{!! NAME("a") !!}` | `Form::checkbox`, `Form::color`, `Form::date`, `Form::datetime`, `Form::datetimeLocal`, `Form::email`, `Form::file`, `Form::input`, `Form::month`, `Form::number`, `Form::password`, `Form::radio`, `Form::range`, `Form::search`, `Form::select`, `Form::selectMonth`, `Form::selectRange`, `Form::selectYear`, `Form::tel`, `Form::text`, `Form::textarea`, `Form::time`, `Form::url`, `Form::week` |
| A form control | Rails | `<%= f.NAME :a %>` | `check_box`, `checkbox`, `collection_check_boxes`, `collection_checkboxes`, `collection_radio_buttons`, `collection_select`, `color_field`, `date_field`, `date_select`, `datetime_field`, `datetime_local_field`, `datetime_select`, `email_field`, `file_field`, `grouped_collection_select`, `month_field`, `number_field`, `password_field`, `phone_field`, `radio_button`, `range_field`, `rich_text_area`, `rich_textarea`, `search_field`, `select`, `telephone_field`, `text_area`, `text_field`, `textarea`, `time_field`, `time_select`, `time_zone_select`, `url_field`, `week_field`, `weekday_select` |
| A form control | Rails | `<%= NAME :a, :b %>` | `check_box`, `checkbox`, `collection_check_boxes`, `collection_checkboxes`, `collection_radio_buttons`, `collection_select`, `color_field`, `date_field`, `date_select`, `datetime_field`, `datetime_local_field`, `datetime_select`, `email_field`, `file_field`, `grouped_collection_select`, `month_field`, `number_field`, `password_field`, `phone_field`, `radio_button`, `range_field`, `rich_text_area`, `rich_textarea`, `search_field`, `select`, `telephone_field`, `text_area`, `text_field`, `textarea`, `time_field`, `time_select`, `time_zone_select`, `url_field`, `week_field`, `weekday_select`, `check_box_tag`, `checkbox_tag`, `color_field_tag`, `date_field_tag`, `datetime_field_tag`, `datetime_local_field_tag`, `email_field_tag`, `file_field_tag`, `month_field_tag`, `number_field_tag`, `password_field_tag`, `phone_field_tag`, `radio_button_tag`, `range_field_tag`, `search_field_tag`, `select_tag`, `telephone_field_tag`, `text_area_tag`, `text_field_tag`, `textarea_tag`, `time_field_tag`, `url_field_tag`, `week_field_tag`, `select_date`, `select_datetime`, `select_day`, `select_hour`, `select_minute`, `select_month`, `select_second`, `select_time`, `select_year` |
| A form control | Razor | `@NAME("a")` | `Html.CheckBox`, `Html.CheckBoxFor`, `Html.DropDownList`, `Html.DropDownListFor`, `Html.Editor`, `Html.EditorFor`, `Html.EnumDropDownListFor`, `Html.ListBox`, `Html.ListBoxFor`, `Html.Password`, `Html.PasswordFor`, `Html.RadioButton`, `Html.RadioButtonFor`, `Html.TextArea`, `Html.TextAreaFor`, `Html.TextBox`, `Html.TextBoxFor` |
| A form control | CodeIgniter | `<?= NAME("a") ?>` | `form_checkbox`, `form_dropdown`, `form_input`, `form_multiselect`, `form_password`, `form_radio`, `form_textarea`, `form_upload` |
| A label | Django | `{{ form.a.NAME }}` | `label_tag` |
| A label | Django, Jinja, Liquid, Nunjucks, Twig | `{% NAME "a/label.html" %}` | `include` |
| A label | Twig | `{{ NAME(form.a) }}` | `form_label` |
| A label | Laravel | `{{ NAME("a") }}` | `Form::label` |
| A label | Laravel | `{!! NAME("a") !!}` | `Form::label` |
| A label | Rails | `<%= f.NAME :a %>` | `label` |
| A label | Rails | `<%= NAME :a %>` | `label`, `label_tag` |
| A label | Razor | `@NAME("a")` | `Html.Label`, `Html.LabelFor` |
| A label | Yii | `<?= $form->NAME($model, "a") ?>` | `label` |
| A label | CodeIgniter | `<?= NAME("A", "a") ?>` | `form_label` |
| No part of the page | Name of a component; `motion.h1` to `motion.h6` are headings | `<NAME />` | `*Provider`, `Box`, `Center`, `Col`, `Column`, `Container`, `Flex`, `Fragment`, `Grid`, `HStack`, `KeepAlive`, `Profiler`, `React.Fragment`, `React.Profiler`, `React.StrictMode`, `React.Suspense`, `Row`, `Stack`, `StrictMode`, `Suspense`, `Teleport`, `Transition`, `TransitionGroup`, `VStack`, `animated.*`, `chakra.*`, `keep-alive`, `m.*`, `motion.*`, `ng-container`, `ng-template`, `transition-group` |
| No part of the page | Last word of the name of a component | `<NAME />` | `Avatar`, `Badge`, `Button`, `Checkbox`, `Chip`, `Divider`, `Image`, `Img`, `Input`, `Label`, `Link`, `Loader`, `Picture`, `Select`, `Separator`, `Skeleton`, `Spacer`, `Spinner`, `Switch`, `Textarea`, `FormattedMessage`, `Trans`, `Translation`, `i18n-t` |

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
- **Server templates in `.html`** (Jinja, Django, Liquid, Handlebars, Mustache, ERB, PHP, Go and Hugo): a class next to a condition or a loop (`{% if a %}p-4{% endif %}`, `{{ if .A }}p-4{{ end }}`) is a class of its own; inside a word (`btn-{% if a %}red{% endif %}`) it is not judged. The same holds for a declaration or a value in a `style` attribute or a `<style>` block (`width: {% if a %}100vw{% else %}50%{% endif %}`), and for the strings of a condition in an output tag (`color: <%= a ? '#333' : '#444' %>`). The style rules, the custom rules included, never read two branches of one condition together: `outline-none` in one branch and a `focus-visible:` ring in the other is a finding. A condition has one answer on the whole page: `{% if a %}` in a class list, `{% if not a %}` next to it and `{% if a %}` in a `<style>` block, or around the element, go together. `and`, `or`, `not`, parentheses, `elif`, `unless`, `switch` and ternaries are read, and two comparisons of one name with different values (`size == "sm"`, `size == "lg"`) are never both true. A branch for several values (`{% when "sm" or "md" %}`, `size in ["sm", "md"]`, `eq .Size "sm" "md"`) is a comparison with each of them. A condition that the scan cannot read, such as a function call, is one question of its own, with the same answer wherever the same text stands. A loop, and a Mustache section without its opposite, counts as rendered unless it has a branch for the empty case (`{% empty %}`), or a condition in the same element, around it or in a `<style>` block asks about the same list (`{{^items}}`). When the conditions give up to 16 different texts of the page, each of them is read. With more, 16 are chosen: each opening tag is read in its own ways, together with those of the `<style>` blocks, as far as the 16 texts can hold them. The branches that are still left are read in further texts, each of which the page can render. So on such a page each branch that can be rendered is read, but a finding that needs a certain combination of conditions can be missed. There are at most 16 further texts, or more on a small page (one million characters in all); only when a condition has more branches than that, the rest of them is read together. What a comment of the template engine holds is not checked. An attribute, a value or a text that the template writes counts as unknown, not as missing.

Sass indented syntax (`.sass`) and Stylus (`.styl`) have no braces or semicolons, which the scanners rely on, so they are reported as skipped (`unsupported-extension`), as are template languages such as `.hbs`, `.erb`, `.php`, `.twig`, `.cshtml`, `.razor`, `.xhtml`, `.jsp`, `.ejs`, `.njk`, `.liquid`, `.mustache`, `.handlebars`, `.pug`, `.haml`, `.slim`, `.gohtml`, `.ftl`, `.heex`, `.leex`, `.latte`, `.aspx`, `.shtml`, `.jspx`, `.svx` and `.marko`. `.j2`, `.jinja`, `.jinja2`, `.tmpl` and `.tpl` files are not listed: they are templates for any kind of file, not only for pages. A `<template lang="pug">` of a `.vue` file is listed as `unsupported-template-language`; the script and the styles of that file are checked.

A `<style lang="sass">` or `<style lang="stylus">` block of a Vue, Svelte or Astro file is checked: the scan reads the braces and semicolons from its indentation. `dsaf fix` does not edit these blocks.

### What counts as a focus or hover style

`dsaf/no-outline-none-naked`, `dsaf/focus-outline-keyboard-only` and `dsaf/no-hover-on-disabled` compare a state with the same element at rest. A border, box shadow or background shows the focus only when its value differs from the value without the focus. A border color needs a border with a width and a style. A hover style is a finding on a disabled control only when it changes the control. The rules read the declarations of the file by the cascade (`!important`, layers, specificity, and the place in the file, also of nested rules and of declarations after them), and they judge each selector of a list alone, so a list and the same rules written one by one give the same findings:

| Stylesheet | Result |
|---|---|
| `.x:hover, .x:focus { border-color: navy; outline: 0; }` | Clean. The focus differs from rest; that the hover looks the same does not matter. |
| `.x { border: 1px solid navy; } .x:focus { border-color: navy; outline: 0; }` | `no-outline-none-naked`: the border is there without the focus too. |
| `.x.selected, .x:focus { border-color: navy; outline: 0; }` | `no-outline-none-naked` for both selectors: nothing shows the focus on a selected `.x`. |
| `.x:focus { box-shadow: 0 0 0 2px red; outline: 0; } .x.on:focus { box-shadow: none; background: navy; }` | Clean. `.x.on` loses the ring, and the background shows the focus instead. With `.x.on { background: navy; }` in the file it is a finding. |
| `button:hover, button:disabled { color: navy; }` | Clean. The disabled button has the color without the hover. |
| `button:hover, button:disabled:hover { color: navy; }` | `no-hover-on-disabled` for both selectors: the first has no guard, and the second gives the disabled button the look of the hover. With `button:enabled:hover` the second stays a finding. |
| `button { color: gray; } button:disabled:hover { color: navy; }` | `no-hover-on-disabled`: the disabled button changes on hover. With `color: gray`, the value at rest, it is clean. |

- **Variants that are compared:** the element itself, and the same element with more classes, ids or attributes in a rule of the file, with or without the tag (`.x.selected`, `.x[aria-selected=true]` with or without quotes), also when they are written on `:focus`. In Tailwind classes these are the utilities without a variant and those with one `aria-*:` or `data-*:` variant.
- **Not compared:** an element with other ancestors (`.panel .x` for `.x:focus`), two variants together that no selector joins, states such as `:checked`, a class or attribute whose name tells a focus, hover, drag or press (`.is-focused`, `.drag-over`, `[data-active]`), and rest rules in another file. A rest rule in an `@media` block is compared only with the focus and hover rules in the same block. A focus rule in such a block that takes the focus style away is a finding for the rule that removes the outline, except in `@media print`. A selector with more than 256 variants is compared with the first 256. A list of more than 64 selectors is judged as a whole.
- **A state other than the focus:** `.x:hover:focus` is compared with `.x:hover`, so it is clean when it has a ring of its own. An outline that is removed only in a state (`.x:hover { outline: none; }`, `.x.on`, `.x[aria-pressed=true]`) is judged in that state in the same way: `.x:hover:focus-visible { outline: 2px solid navy; }` covers it, and so does a focus look that the element has without the hover too, but not one that the hover replaces.
- **A component in a selector of a styled template** (`${Icon}:focus`, `&${Icon}`, `.${size}`) is an element of its own, as a class would be: a ring for `${Label}` or for `&` does not cover `${Icon}`, and one in the template of `Icon` in the same file does. A name that can also be a mixin or a media query (`${mixin}` at the end of a line, `${tablet} { … }`, `${TABLET} { … }`, a member of an object such as `media`, `mq` or `breakpoints`) and any other expression (`${(p) => …}`) are not read as a selector.
- **Guards in a focus selector:** a disabled control cannot take the focus, so `.x:not(:disabled):focus-visible`, `:not([disabled])`, `:enabled` and the Tailwind variants `enabled:` and `not-disabled:` stand for `.x:focus-visible`. `:not(.disabled)` and `:not([aria-disabled])` do not: such an element can have the focus, and an `outline` there does not cover a reset on `.x`.
- **A focus rule for a tag and a reset on a class** (`button:focus-visible { outline: 2px solid navy; }` and `.btn { outline: none; }`): a stylesheet does not tell which elements `.btn` stands for, so the reset is a finding there, although the ring can win. It is clean where the file shows that the rule covers every element with the class: in a complete HTML page without template tags, components or scripts that add elements, and in a component whose styles are its own (Vue `scoped`, Svelte, Astro). Elsewhere, write the tag in the reset (`button.btn { outline: none; }`) or give the class its own ring (`.btn:focus-visible`). The focus rule can have tags and ancestors (`main :focus-visible`); one with `>` or `:not()` is not followed. A rule without a tag, `:focus-visible { … }`, covers every element when it comes after the reset.
- **When the file does not tell the value at rest**, a focus style and a plain hover style count as a change. This holds for a property that no rest rule sets, a value from an interpolation, another variable or function of SCSS or Less than at rest (`background: $b` over `background: $a`), a custom property that the focus rule sets itself, and a focus rule with a border, shadow or background and a mixin call, an `@extend` or an interpolated property. In `@apply`, a focus border color counts when the rule itself gives the element a border, or when it is written on `:focus`.
- **A selector for the disabled control itself** (`button:disabled:hover`, `disabled:hover:`) is a finding when it sets another value than the disabled control has at rest. When the file does not tell that value, it is a finding only when all its values are those of the hover, with or without a guard. So these stay unknown and are not reported: `button:disabled:hover { color: navy; }` when the file has no `color` for the button and no hover with one, a rest rule in another file or behind a mixin, and a value that only a variant (`.btn.primary`) has at rest. `cursor`, `pointer-events` and `transition` do not count as a change here.
- `dsaf/no-hover-on-disabled` reads stylesheets, `<style>` blocks and Tailwind classes, not CSS-in-JS. `dsaf/disabled-cursor` and `dsaf/no-hidden-at-rest` judge one state each and compare nothing.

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

- **Finding Baselines (`dsaf baseline write`):** An entry of a `dsaf-finding-baseline/2` document has the fields `ruleId`, `tier`, `file`, `snippetHash` and `occurrence`, for some rules `defectCount`, and never a line number. A finding is new unless an entry is proven to be its own. When DSAF cannot tell, the finding is new, or the comparison stops with exit code 2.
  - **What a finding is known by.** `snippetHash` stands for what the finding is about:

    | Findings | Known by |
    | --- | --- |
    | Rules that check source code, and custom rules | The declaration, selector, statement or element at the line and column of the finding |
    | Token files and `DESIGN.md` | The token with the value that is wrong, and the names in the message: both tokens of a contrast pair, the target of a reference, and the theme. The light theme and the default one are the same, and a theme that only the name of the file says (`dark.json`) is left out |
    | A component, a locale, a package or a file as a whole (`component-parity-gap`, `rsc-barrel-use-client`, `a11y-document-title`) | The file and the name of the component, the locale or the package. A component that lacks one more part is the same finding |
    | A gap in `DESIGN.md`, an expired waiver, a skipped check, the regressions and the animation libraries (`design-md-incomplete`, `waiver-expired`, `ci-soft-skip`, `regression-detected`, `duplicate-animation-lib`) | The file, and what is missing, the waiver with its date, or the check. The number of things is in `defectCount` |
    | The adoption of the design system (`adoption-low`, `story-coverage-gap`) | The scanned directory. The totals of `css-proliferation` are of the whole project |
    | The browser audit | The page, route or component, and the selector or the name that the check gives the element |
    | Waiver comments | The comment and the rule that it names |
    | All others (`registry-schema-invalid`, `waiver-receipt-drift`, `provenance-stale`), and every finding for which the above is not certain | The rule, the file and the whole message, without the place in a list (`items[3]`) |

  - **What formatting keeps.** The hash of source code leaves out what formatters such as Prettier and minifiers such as esbuild rewrite: line breaks, and white space around punctuation; comments; the kind of quotes, and the backslash in front of a quote; semicolons, and the last comma of a list; `/>` or `>`; the case of hex colours and of units, `#aabbcc` or `#abc`, `.5` or `0.50`, `0px` or `0`. In scripts it also leaves out the braces of `src={"a.png"}`, the brackets of `(e) => go(e)`, and brackets around a whole expression, around an element, and around `a && b` in an `||`. Everything else is part of the code: the order of attributes and declarations, the case of names, a selector or an attribute that a tool merges, splits or drops, other brackets, and HTML entities. After such a rewrite the finding is new.
  - **One entry, one finding.** While the finding of an entry is still in the project (active, waived or pre-existing), the entry answers for that finding and for no other. An entry can answer at another path (`movedFindings`) only for a finding of source code or of a token file, and only when its own file no longer exists, or was checked and no longer has that code. A file no longer exists when its directory has no entry with exactly that name, so a name that differs only in upper and lower case is another file on every system; a symbolic link in its place counts as gone too. So moving, renaming or splitting files gives no new findings of these rules, and a copy of a baselined finding is new. All other findings are new when their file or page has another name. Two identical findings of one file differ only in their order, so the entry answers for the first of them: a copy inserted above an accepted finding, with a waiver or without, takes its entry, and the accepted one below it is reported as new. When the accepted one below has a waiver since, nothing is left to report, and the copy passes. `--changed-lines` knows which of them was there.
  - **With `--changed-lines`.** The merge base says which entry belongs to which finding: its code is compared with the baseline file as it was there. A finding that the change adds does not get an entry of the base branch, whatever became of the accepted finding there since the baseline was written (moved, fixed, waived, or grown to more defects). It gets one only when the change itself took the accepted finding away, because its code can have moved, or when the change wrote the entry into the baseline file. So a change that fixes an accepted finding and adds the same one at another place passes, as moved. When a copy on the base branch took the entry of the accepted finding below it, the accepted one is new as soon as a change moves it: write the baseline again on the base branch. The same happens when one change moves the accepted finding and adds an identical one with a waiver: nothing tells which of the two was accepted, so the one without a waiver can be new. A baseline file that is not in Git (untracked, ignored, or outside of the repository) counts as one from before the change, so its entries do not accept what the change adds: add it to Git.
  - **One finding for several defects.** Some rules report once for several things. The finding then has their number in `defectCount`, and the entry keeps it. A finding with a higher number than its entry is new, also under `--changed-lines`; the entry stays, and the result has a `notice`. A lower number is the same finding, and the next `write` or `prune` records it. The number is there for:

    - the selectors of a list in `no-outline-none-naked`, `focus-outline-keyboard-only`, `no-hidden-at-rest`, `no-hover-on-disabled` and `disabled-cursor`, also when the list has one selector;
    - the `<nav>` elements without a name of their own in `a11y-landmark-unique`, the unknown ids of one `headers` attribute in `a11y-td-headers-attr`, the missing keys of a locale in `bilingual-parity-gap`, and the keys of a token in `dtcg-legacy-key`;
    - the missing states and the missing dark colours in `design-md-incomplete`, the findings of an expired waiver in `waiver-expired`, the open regressions in `regression-detected`, the libraries in `duplicate-animation-lib`, and the wrong parts of a value in `dtcg-invalid-composite`.

    What it does not show:

    - The number does not say which ones. When the focus style of `.a` goes to `.b` in `.a:focus, .b:focus { outline: none; }`, or one key is translated and another one is lost, the finding is the same.
    - A pair of tokens without a dark value is checked in the dark theme too, as soon as the project has one. So the first dark theme gives a new finding for each accepted pair that it does not override.
    - When two findings with different numbers change places, as when a list of one selector goes into the file that a list of two leaves, both can be new.
    - Selectors are not counted in a list of more than 64, in very large nested rules, and in a file where the lists with such a finding have more than 1,000 selectors together. Such a finding, and an entry without the number, such as one of an earlier release, matches whatever the number is.
    - These stay the same finding when it gets worse: a component that lacks one more part, a total that gets worse (`adoption-low`, `story-coverage-gap`, `css-proliferation`), a bundle that grows (`bundle-gzip-budget`), one more import path to the same package (`optional-peer-leak`), a contrast ratio that falls because the background changes (`dtcg-contrast-fail`, `design-md-contrast-fail`: the finding is known by the value of the text and the name of the background; run `dsaf check` without a baseline to see the ratio), one more surface in `dtcg-contrast-possible`, and one more selector on a declaration that is wrong for every selector, such as a hard-coded colour.
  - **What a run did not check stays.** An entry whose file is outside `--scope`, covered by `ignores`, excluded or not analysed, or whose page was not opened, is reported in `notJudgedCount`, and every text output names the count. The same goes for a check that the run did not make: a browser audit or an option such as `--zero-js` or `--rtl` that was not asked for, another `DESIGN.md`, or a rule that is off in the config. It is never called resolved, and `write` and `prune` keep it. When a file no longer exists, its entries are resolved only when the run read every file in which the code can be now: with `--scope`, or when a file that was ignored or not analysed has the same code or cannot be read, they stay. Entries that cannot answer for a finding in another file, such as those about a component, are resolved with their file, and with its directory also when the run did not look for the rule. Code that moves from a file that still exists into one that the run did not read counts as resolved. When a file is renamed to an ignored path and also copied to one that is read, the entry answers for the copy.
  - **Reports.** `dsaf baseline --findings` takes the reports of `dsaf audit`, `dsaf hook check`, `dsaf tokens`, `dsaf adoption` and `dsaf runtime`. Each speaks for its own rules only. `dsaf hook check` without `--tier all` speaks for the entries of the tier that it lists, as long as its profile and rule set are those of the baseline. The scans of `hook check` and of `tokens` both find `dsaf/hardcoded-color`, `dsaf/important-override` and `dsaf/tailwind-arbitrary`, so neither report alone calls an entry of these rules resolved; `dsaf audit` does. Write the report with the same release as the baseline: one of an earlier release has no columns for the findings of the token scan. A report that was cut (`--max-findings-in-summary`) or written with `--scope-new` cannot be compared at all: `dsaf baseline` stops with exit code 2. So does it when a report names only 200 of the files it left out and an entry depends on the others: write it with `--max-findings-in-summary 0`.
  - **The same directory.** A baseline of a project takes reports of that project. For a part of it, use `dsaf audit . --scope src`, not `dsaf audit src`: there the paths start at `src`. An audit or a report of `src` with the baseline of the directory above stops with exit code 2, and so do `write` and `prune` with it. DSAF knows the directory above from the Git repository, the current directory and the files of the findings. In a Git repository, `write` records the directory in the field `root` of the baseline, from the root of the repository, and a run of any other directory of the repository stops. The message names the commands that work. A package that is copied or renamed together with the baseline in it (`baseline.json` in the package or in its `.dsaf`) needs none: the run accepts the baseline, and the next `write` records the new directory. So do not copy only the baseline file from one package to another: findings with the same file name and code would count as accepted there. A baseline without the field, such as one of an earlier release, or for a directory that no longer exists, is for the directory that it lies in, unless its entries start with the path of that directory. When it lies elsewhere, its entries have to show that it is for the scanned directory: more of their files are only here than are only in the directory above. A file name that both have proves nothing, so when all are of that kind, the run stops as well. Outside a Git repository a report does not name its directory, so there it cannot tell for a report without a finding in a source file.
  - **With `--scope`.** A run with `--scope` sees the files of the scope only, and every finding it has there counts. Some can be wrong because a file outside of the scope is missing: `semantic-orphan-var` (another package uses the variable), `tailwind-theme-contract` (another package has the theme), `off-scale-*` (another package has more steps of the scale) and `dtcg-unresolved-ref` (another package has the token). When one of these is new, `dsaf audit` scans the whole project once more and drops it if that scan read the same file and does not have the finding; `dsaf baseline write --scope` does the same. A report of a scope with such a new finding is refused by `dsaf baseline --findings`. What only the whole project shows, such as a spacing that is off a scale of another package, needs a run without `--scope`. The other way round, a baseline of the whole project does not have what only a scan of the scope finds:

    | Only a scan of the scope can find | Rules |
    | --- | --- |
    | Totals of the scanned directory | `adoption-low`, `story-coverage-gap`, `css-proliferation` |
    | The checks of a design system as a package, when the whole project is not one (Mode S) | `component-parity-gap`, `llms-txt-missing`, `registry-schema-invalid`, `rsc-barrel-use-client`, `optional-peer-leak`, `duplicate-animation-lib`, `bundle-gzip-budget` |
    | What DSAF reads in the scanned directory: `DESIGN.md`, locale folders, component manifests, generated bundles, `.dsaf/waivers.json` | `design-md-*`, `bilingual-parity-gap`, `deprecated-prop-used`, `manifest-coverage-gap`, `provenance-stale`, `waiver-receipt-drift` |
    | Tokens whose names several packages use, which a scan of the whole project takes together | `dtcg-*`, `token-cvd-indistinct`, `token-grade-contrast`, `token-skeleton-contrast`, `token-syntax-contrast`, `semantic-orphan-var` |

    When one of these is new with `--scope`, the result has a `notice`. Read the findings and accept them once with `dsaf baseline write . --scope <dir> --allow-increase`. Such an entry has the directory in its field `scope`: a run of the whole project that does not have the finding counts it in `notJudgedCount` and keeps it, also in `write` and `prune`. It is resolved when a run with the same scope no longer has the finding, or when the directory no longer exists. Then its rule does not matter, and neither does what the run looked for. Only for source code and tokens it takes `dsaf audit`, `write` or `prune` of the whole project, because these can be in another directory now. A renamed directory is another one: what is known by its component, package or directory is new there. In the same way, a run that does not take the project for a design system keeps the entries of the rules for Mode S.

    With `--scope`, the entry of a file that no longer exists can belong to a file outside of the scope now. When a finding of the scope could take such an entry, `dsaf audit`, `write` and `prune` scan the whole project once more to decide; `write` also does so when it accepts a new finding, to know whether only the scope has it. A report of a scope is refused by `dsaf baseline --findings` then.
  - **When to rewrite a baseline.** Baselines written by earlier releases keep working for the code that they were written for, also when comments are added or a file is renamed. Their hashes stand for a line, though: rewrite such a baseline before you format or minify the code, or the findings on the changed lines are new. An entry of an earlier release matches in its own file, or in another one when its own no longer exists. Rewrite one with `dsaf baseline write` when it holds findings of the browser audit: its entries name the page but not the element, so they match on their own page only, by count (the result then has a `notice`), and after renaming the page they do not match. Give `write` a report of the same pages with `--findings`. Rewrite it also when the project has waived findings: only a new baseline records which findings were waived when it was written. DTCG token findings in `.json` files reported line 1 in earlier releases and now report the line of their token; an entry written for one of them still matches it in the same file. Selectors that count siblings (`:nth-child`) change when an element is inserted before them, and the finding is then new.
- **SHA-256 Receipts (`dsaf doctor --refresh-receipts`):** Waivers and `N/A` justifications can attach cryptographic `sha256:<64-hex>` file hashes in `evidence`. `dsaf doctor` and `dsaf check` detect modified or deleted evidence files as `dsaf/waiver-receipt-drift`.
- **Visual-Impact Diff Classification (`dsaf classify-diff`):** Classifies unified Git diffs into `logic-only`, `appearance-only`, or `interaction-affecting` buckets so Continuous Integration workflows can route full browser and keyboard verification strictly when interaction or layout behavior changes.
