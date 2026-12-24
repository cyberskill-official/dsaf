/**
 * Generated cases for the accessibility rules: [file name, expectation, source]. An expectation is a list of rules, `+` for
 * reported and `-` for not reported; other rules are not looked at. `-a11y` is "no accessibility rule".
 *
 * Part 1: every server template and framework, times every form of a statement, times every place it can stand in.
 * Part 2: every form of a value that a `return` or a variable of a React component can have.
 * Part 3: the comments of every engine, the event attributes of every syntax, and exclusive conditions in every syntax and place.
 * Part 4: "never together": pairs of conditions, times every syntax, times the scopes that bind their names.
 * Part 5: "missing": content and attributes from elsewhere, and hidden elements, times every rule that asks for a name.
 * Part 6: another element has the focus, reads the keys or gives the label.
 * Part 7: the clean side of a11y-still-reported.mjs, and defects that 6a797cd did not report.
 * Part 8: every form that the rules take as given; a11y-boundary.mjs: random forms next to them, which are defects.
 * Part 9: a control in a label without text, clicks that a container reads, headings in branches and loops.
 * Part 10: a part of the page in a branch, texts in an SVG, and nested templates of Lit.
 * a11y-patterns.mjs: public UI patterns that no rule may report. a11y-still-reported.mjs: real defects that a rule must report.
 */
import { patterns } from "./a11y-patterns.mjs";
import { stillReported } from "./a11y-still-reported.mjs";

const LABEL = "a11y-label";
const BUTTON = "a11y-button-name";
const LINK = "a11y-link-name";
const ALT = "a11y-image-alt";
const SELECT = "a11y-select-name";
const TITLE = "a11y-document-title";
const HEADING = "a11y-heading-order";
const MAIN = "a11y-landmark-main";
const NAV = "a11y-landmark-unique";
const ID = "a11y-no-duplicate-id";

export const cases = [...patterns, ...stillReported];
const add = (name, expected, source) => cases.push([name, expected, `${source}\n`]);
const page = (body, head = "<title>T</title>", attrs = "") => `<!doctype html>\n<html lang="en"${attrs}><head>${head}</head><body>${body}</body></html>`;

// ---- Part 1: engines whose statements are text in a `.html` file ----
// conds: [name, open, else, close]; loops: [name, open, close]; defs write nothing; outs write something.
const withEnd = (conds, elseTag, endTag) => conds.map(([name, open]) => [name, open, elseTag, endTag]);
const long = (part) => part.repeat(120);
const ENGINES = {
  jinja: {
    conds: withEnd(
      [
        ["mod", "{% if loop.index % 2 == 0 %}"],
        ["gt", "{% if a > 1 %}"],
        ["quote", '{% if a == "x" %}'],
        ["brace", "{% if a == {'b': 1} %}"],
        ["trim", "{%- if a -%}"],
        ["long", `{% if ${long("a and ")}b %}`],
        ["lines", "{% if a\n and b % 2 %}"],
      ],
      "{% else %}",
      "{% endif %}"
    ),
    loops: [
      ["for", "{% for a in b %}", "{% endfor %}"],
      ["for-if", "{% for a in b if a % 2 %}", "{% endfor %}"],
    ],
    defs: ["{% set a = b % 2 %}", "{% set a = '<b>' %}"],
    outs: ["{{ a }}", "{{ a % 2 }}", "{% include 'a.html' %}", "{{ {'a': 1}['a'] }}"],
  },
  handlebars: {
    conds: [
      ["plain", "{{#if a}}", "{{else}}", "{{/if}}"],
      ["gt", "{{#if (gt a 1)}}", "{{else}}", "{{/if}}"],
      ["quote", '{{#if (eq a "}")}}', "{{else}}", "{{/if}}"],
      ["mod", '{{#if (mod a "%")}}', "{{else}}", "{{/if}}"],
      ["trim", "{{~#if a~}}", "{{~else~}}", "{{~/if~}}"],
      ["unless", "{{#unless a}}", "{{else}}", "{{/unless}}"],
      ["long", `{{#if (or ${long("a ")})}}`, "{{else}}", "{{/if}}"],
    ],
    loops: [
      ["each", "{{#each a as |b i|}}", "{{/each}}"],
      ["section", "{{#a}}", "{{/a}}"],
    ],
    defs: [],
    outs: ["{{ a }}", "{{{ a }}}", "{{> a}}", '{{t "a}b"}}'],
  },
  go: {
    conds: withEnd(
      [
        ["plain", "{{ if .A }}"],
        ["gt", "{{ if gt .A 1 }}"],
        ["quote", '{{- if eq .A "%" -}}'],
        ["brace", '{{ if eq .A "{" }}'],
        ["with", "{{ with .A }}"],
      ],
      "{{ else }}",
      "{{ end }}"
    ),
    loops: [
      ["pair", "{{ range $i, $e := .B }}", "{{ end }}"],
      ["range", "{{ range .B }}", "{{ end }}"],
    ],
    defs: ["{{ $a := .B }}"],
    outs: ["{{ .A }}", '{{ template "a" . }}'],
  },
  php: {
    conds: [
      ["colon", "<?php if ($a % 2): ?>", "<?php else: ?>", "<?php endif; ?>"],
      ["brace", "<?php if ($a->b > 1) { ?>", "<?php } else { ?>", "<?php } ?>"],
      ["quote", '<?php if ($a["}"] == ";"): ?>', "<?php else : ?>", "<?php endif ?>"],
      ["elseif", "<?php if (f($a, g($b))): ?>", "<?php elseif ($c): ?>", "<?php endif; ?>"],
      ["short", "<? if ($a): ?>", "<? else: ?>", "<? endif; ?>"],
      ["comment", "<?php if ($a): // why; not ?>", "<?php else: /* b; */ ?>", "<?php endif; ?>"],
      ["constant", "<?php if ($a === A::B): ?>", "<?php else: ?>", "<?php endif; ?>"],
      ["long", `<?php if (${long("$a && ")}$b): ?>`, "<?php else: ?>", "<?php endif; ?>"],
    ],
    loops: [
      ["foreach", "<?php foreach ($a as $k => $b): ?>", "<?php endforeach; ?>"],
      ["for", "<?php for ($i = 0; $i < 3; $i++) { ?>", "<?php } ?>"],
      ["callback", "<?php $a->each(function ($b) use ($c) { ?>", "<?php }); ?>"],
      ["while", "<?php while ($a->next()): ?>", "<?php endwhile ?>"],
    ],
    defs: ["<?php $a = 1; ?>", "<?php $a = [1, 2]; $b = f($a); ?>", "<?php /* note */ ?>", '<?php $a->b = "x"; ?>'],
    outs: ["<?= $a ?>", "<?php echo $a; ?>", "<?php if ($a) echo $b; ?>", "<?php the_title(); ?>", "<?php if ($a) { the_x(); } ?>", "<?php include 'a.php'; ?>", "<?php $a = 1; include 'a.php'; ?>"],
  },
  erb: {
    conds: withEnd(
      [
        ["plain", "<% if a %>"],
        ["mod", "<% if i % 2 == 0 %>"],
        ["gt", "<% if a > 1 && b %>"],
        ["quote", '<% if a == "%" %>'],
        ["trim", "<%- if a -%>"],
        ["unless", "<% unless a? %>"],
        ["paren", "<% if (a) %>"],
        ["then", "<% if a then %>"],
        ["section", '<% if section == "x" %>'],
        ["long", `<% if ${long("a && ")}b %>`],
      ],
      "<% else %>",
      "<% end %>"
    ),
    loops: [
      ["each", "<% @items.each do |i| %>", "<% end %>"],
      ["index", "<% items.each_with_index do |a, i| -%>", "<% end -%>"],
      ["brace", "<% items.each { |i| %>", "<% } %>"],
      ["times", "<% 3.times do %>", "<% end %>"],
      ["for", "<% for a in b %>", "<% end %>"],
    ],
    defs: ["<% a = 1 %>", "<% @title = b % 2 %>"],
    outs: ["<%= a %>", "<%= a % 2 %>", "<%= render 'a' %>", "<% concat a %>"],
  },
  ejs: {
    conds: [
      ["plain", "<% if (a) { %>", "<% } else { %>", "<% } %>"],
      ["mod", "<% if (i % 2 === 0) { %>", "<% } else if (b) { %>", "<% } %>"],
      ["gt", "<% if (a > 1) { %>", "<% } else { %>", "<% } %>"],
      ["brace", '<% if (a["}"] === "{") { %>', "<% } else { %>", "<% } %>"],
      ["trim", "<%_ if (a) { _%>", "<%_ } else { _%>", "<%_ } -%>"],
      ["lines", "<%\n if (a &&\n b) { %>", "<% } else { %>", "<% } %>"],
    ],
    loops: [
      ["forEach", "<% items.forEach((i, n) => { %>", "<% }) %>"],
      ["function", "<% items.forEach(function (i) { %>", "<% }); %>"],
      ["for-of", "<% for (const a of b) { %>", "<% } %>"],
      ["for", "<% for (let i = 0; i < 3; i++) { %>", "<% } %>"],
      ["map", "<% Object.keys(a).map(k => { %>", "<% }) %>"],
    ],
    defs: ["<% const a = 1; %>", "<% let b = a % 2 %>", "<% var c = { d: 1 } %>"],
    outs: ["<%= a %>", "<%- a %>", "<%- include('a') %>", "<% include a %>"],
  },
};
const single = (tag) => tag.replace(/"/g, "'"); // for use in a value with double quotes
// Of the outputs only these bring a heading, a landmark or a title; the others can be a text (a11y-boundary.mjs).
const isInclude = (tag) => /\binclude\b.*'|\{\{>|\{\{ template|<%= render/.test(tag);
for (const [engine, { conds, loops, defs, outs }] of Object.entries(ENGINES)) {
  const t = (name, expected, source) => add(`${engine}-${name}.html`, expected, source);
  for (const [name, open, other, close] of conds) {
    t(`${name}-around`, `+${LABEL} +${BUTTON} +${ALT}`, `${open}<input type="text" name="q">${close}${open}<button class="a"></button>${other}<img src="a.png">${close}`);
    t(`${name}-in-tag`, `+${LABEL} +${BUTTON} +${ALT}`, `<input type="text" name="q" ${open}required${close}><button ${open}disabled${other}autofocus${close}></button><img ${open}loading="lazy"${close} src="a.png">`);
    t(`${name}-name-in-tag`, `-${LABEL}`, `<input type="text" ${open}aria-label="x"${other}title="y"${close}>`);
    t(`${name}-in-value`, `+${LABEL}`, `<input type="text" class="a ${single(open)}b${other}c${close}" name="q">`);
    t(`${name}-only-content`, `+${BUTTON} +${LINK}`, `<button type="button">${open}<i class="x"></i>${close}</button><a href="/a">${open}<i class="x"></i>${other}<i class="y"></i>${close}</a>`);
    t(`${name}-text`, `-${BUTTON}`, `<button type="button">${open}Save${other}Edit${close}</button>`);
    t(`${name}-page`, `+${HEADING} +${MAIN}`, page(`<div><h1>a</h1>${open}<p>q</p>${other}<p>r</p>${close}<h3>x</h3></div>`));
    t(`${name}-head`, `+${TITLE}`, page("<main><h1>a</h1></main>", `${open}<meta name="a" content="b">${close}`));
    t(`${name}-ids`, `-${ID}`, `${open}<p id="x">1</p>${other}<p id="x">2</p>${close}`);
    t(`${name}-ids-nested`, `-${ID}`, `${open}${open}<hr>${close}<p id="x">1</p>${other}${open}<hr>${other}<br>${close}<p id="x">2</p>${close}`);
    t(`${name}-ids-same-branch`, `+${ID}`, `${open}<p id="x">1</p>${open}<hr>${close}<p id="x">2</p>${close}`);
    t(`${name}-ids-after`, `+${ID}`, `${open}<p id="x">1</p>${other}<hr>${close}<p id="x">2</p>`);
    // One turn of a loop shows one branch, and the next turn the other: both ids are in the page. `{{#a}}` is the loop of Mustache.
    for (const [loop, start, end] of loops) t(`${name}-in-${loop}`, `+${HEADING} +${MAIN} +${ID}`, page(`<h1>a</h1>${start}${open}<p id="x">q</p>${other}<p id="x">r</p>${close}${end}<h3>x</h3>`));
  }
  for (const [name, start, end] of loops) {
    t(`loop-${name}-page`, `+${HEADING} +${MAIN}`, page(`<h1>a</h1>${start}<p>q</p>${end}<h3>x</h3>`));
    t(`loop-${name}-around`, `+${LABEL} +${BUTTON}`, `${start}<input type="text" name="q"><button><i class="x"></i></button>${end}`);
    t(`loop-${name}-only-content`, `+${BUTTON}`, `<button>${start}<i class="x"></i>${end}</button>`);
    t(`loop-${name}-ids`, `+${ID}`, `${start}<b>q</b>${end}<p id="x">1</p>${start}<i>q</i>${end}<p id="x">2</p>`);
  }
  defs.forEach((tag, i) => {
    t(`def-${i}-page`, `+${HEADING} +${MAIN}`, page(`<h1>a</h1>${tag}<h3>x</h3>`));
    t(`def-${i}-only-content`, `+${BUTTON}`, `<button>${tag}<i class="x"></i></button>`);
    t(`def-${i}-in-tag`, `+${LABEL}`, `<input type="text" ${tag} name="q">`);
  });
  outs.forEach((tag, i) => {
    t(`out-${i}-page`, isInclude(tag) ? `-${HEADING} -${MAIN}` : `+${HEADING} +${MAIN}`, page(`<div><h1>a</h1>${tag}<h3>x</h3></div>`));
    t(`out-${i}-only-content`, `-${BUTTON} -${LINK}`, `<button>${tag}</button><a href="/a"><i class="x"></i>${tag}</a>`);
    t(`out-${i}-in-tag`, `-${LABEL} -${BUTTON}`, `<input type="text" ${tag}><button ${tag}></button>`);
    t(`out-${i}-head`, `${isInclude(tag) ? "-" : "+"}${TITLE}`, page("<main><h1>a</h1></main>", tag));
    t(`out-${i}-in-value`, `-${LABEL} -${ID}`, `<input type="text" aria-label="${single(tag)}"><p id="a${single(tag)}"></p><p id="a${single(tag)}"></p>`);
  });
}

// ---- Part 1, Thymeleaf: statements are attributes ----
const thymeleaf = (name, expected, body) => add(`thymeleaf-${name}.html`, expected, page(body, undefined, ' xmlns:th="http://www.thymeleaf.org"'));
[
  'th:if="${a % 2 == 0}"',
  'th:unless="${a > 1}"',
  'th:each="i : ${b}"',
  'th:fragment="f(a)"',
  'th:object="${u}"',
  'th:with="a=${b % 2}"',
  "th:class=\"${a > 1 ? 'b' : 'c'}\"",
  'th:classappend="${a}"',
  'data-th-if="${a}"',
  'data-th-fragment="x"',
].forEach((attr, i) => {
  thymeleaf(`silent-${i}-names`, `+${BUTTON} +${ALT} +${LABEL}`, `<main><button ${attr} type="button"><i></i></button><img ${attr} src="a.png"><input type="text" ${attr}></main>`);
  thymeleaf(`silent-${i}-page`, `+${HEADING} +${MAIN}`, `<h1>a</h1><section ${attr}><h4>x</h4></section>`);
  thymeleaf(`silent-${i}-block`, `+${HEADING}`, `<main><h1>a</h1><th:block ${attr}><h4>x</h4></th:block></main>`);
});
['th:replace="~{a :: b}"', 'th:insert="~{a}"', 'th:include="a"', 'th:attr="aria-label=${x}"', 'data-th-replace="a"'].forEach((attr, i) => {
  thymeleaf(`writes-${i}-names`, `-${BUTTON} -${ALT} -${LABEL}`, `<main><button ${attr}></button><img ${attr}><input type="text" ${attr}></main>`);
  thymeleaf(`writes-${i}-page`, attr.startsWith("th:attr") ? `+${HEADING} +${MAIN}` : `-${HEADING} -${MAIN}`, `<h1>a</h1><div ${attr}></div><h4>x</h4>`);
});
thymeleaf("text", `-${BUTTON}`, '<main><button th:text="${a}"></button><button><i></i><b th:text="#{a}"></b></button></main>');
thymeleaf("ids-if-unless", `-${ID}`, '<main><p th:if="${a}" id="x">1</p><p th:unless="${a}" id="x">2</p></main>');
thymeleaf("ids-two-ifs", `+${ID}`, '<main><p th:if="${a}" id="x">1</p><p th:if="${b}" id="x">2</p></main>');
thymeleaf("ids-switch", `-${ID}`, '<main><div th:switch="${a}"><p th:case="1" id="x">1</p><p th:case="*" id="x">2</p></div></main>');
// `th:field` writes the id, the name and the value, never a label.
thymeleaf("field-no-label", `+${LABEL}`, '<main><form><span>Email</span><input type="text" th:field="*{email}"></form></main>');
thymeleaf("field-other-label", `+${LABEL}`, '<main><label for="name">N</label><input type="text" id="name"><input type="text" th:field="*{email}"></main>');
thymeleaf("field-label", `-${LABEL}`, '<main><label for="email">E</label><input type="text" th:field="*{email}"></main>');
thymeleaf("field-select", `-${SELECT}`, '<main><label for="c">C</label><select th:field="*{c}"></select></main>');
thymeleaf("field-checkbox", `-${LABEL}`, '<main><label for="t1">T</label><input type="checkbox" th:field="*{t}"></main>');
thymeleaf("field-path", `-${LABEL}`, '<main><label for="user.name">T</label><input type="text" th:field="*{user.name}"></main>');
thymeleaf("field-index", `-${LABEL}`, '<main><label for="items0.n">E</label><input type="text" th:field="*{items[__${i.index}__].n}"></main>');
thymeleaf("field-dynamic-label", `-${LABEL}`, "<main><label th:for=\"${#ids.prev('x')}\">E</label><input type=\"checkbox\" th:field=\"*{x}\"></main>");
thymeleaf("field-radios", `-${ID}`, '<main><input type="radio" th:field="*{email}" value="a"><input type="radio" th:field="*{email}" value="b"></main>');

// ---- Part 1, Angular, Svelte and Vue ----
const CONDITIONS = { mod: "a % 2 === 0", gt: "a > 1", quote: "a === '}'", object: "f({ a: 1 })", callback: "a.some((i) => { return i > 1; })" };
for (const [name, q] of Object.entries(CONDITIONS)) {
  const angular = (what, expected, source) => add(`angular-${name}-${what}.component.html`, expected, source);
  angular("names", `+${BUTTON} +${LABEL}`, `@if (${q}) { <button><i></i></button> } @else { <input type="text"> }`);
  angular("ids", `-${ID}`, `@if (${q}) { <p id="x">1</p> } @else { <p id="x">2</p> }`);
  angular("ids-after", `+${ID}`, `@if (${q}) { <p id="x">1</p> {{ {a: 1}.a }} } <p id="x">2</p>`);
  angular("page", `+${HEADING}`, `<h1>a</h1>@if (${q}) { <p>q</p> }<h3>x</h3>`);
  angular("only-content", `+${BUTTON}`, `<button>@if (${q}) { <i class="x"></i> }</button>`);
  angular("text", `-${BUTTON}`, `<button>@if (${q}) { Save } @else { Edit }</button>`);
  const svelte = (what, expected, source) => add(`svelte-${name}-${what}.svelte`, expected, source);
  svelte("names", `+${BUTTON} +${LABEL}`, `{#if ${q}}<button><i></i></button>{:else}<input type="text">{/if}`);
  svelte("ids", `-${ID}`, `{#if ${q}}<p id="x">1</p>{:else if b}<p id="x">2</p>{:else}<p id="x">3</p>{/if}`);
  svelte("ids-after", `+${ID}`, `{#if ${q}}<p id="x">1</p>{/if}<p id="x">2</p>`);
  svelte("page", `+${HEADING}`, `<h1>a</h1>{#if ${q}}<p>q</p>{/if}<h3>x</h3>`);
  svelte("only-content", `+${BUTTON}`, `<button>{#if ${q}}<i class="x"></i>{/if}</button>`);
  svelte("text", `-${BUTTON}`, `<button>{#if ${q}}Save{:else}Edit{/if}</button>`);
  svelte("output", `-${BUTTON}`, `<button>{${q}}</button>`);
  const vue = (what, expected, source) => add(`vue-${name}-${what}.vue`, expected, `<template><div>${source}</div></template>`);
  vue("names", `+${BUTTON} +${LABEL}`, `<button v-if="${q}"><i></i></button><input v-else type="text">`);
  vue("ids", `-${ID}`, `<p v-if="${q}" id="x">1</p><p v-else-if="b" id="x">2</p><p v-else id="x">3</p>`);
  vue("ids-after", `+${ID}`, `<p v-if="${q}" id="x">1</p><p id="x">2</p>`);
  vue("page", `+${HEADING}`, `<h1>a</h1><p v-if="${q}">q</p><p v-for="(i, k) in b" :key="k">r</p><h3>x</h3>`);
  vue("only-content", `+${BUTTON}`, `<button><template v-if="${q}"><i class="x"></i></template></button>`);
  vue("output", `-${BUTTON}`, `<button>{{ ${q} }}</button>`);
}
add("angular-loops.component.html", `+${HEADING}`, '<h1>a</h1>@for (i of b; track i.id) { <p *ngFor="let j of i; let n = index" [class.a]="n % 2 === 0">q</p> } @empty { <p>r</p> }<h3>x</h3>');
add("svelte-loops.svelte", `+${HEADING}`, "<h1>a</h1>{#each b as { c, d }, i (c)}{@const e = c % 2}<p>{e}</p>{:else}<p>r</p>{/each}<h3>x</h3>");
add("svelte-await.svelte", `-${ID}`, '{#await p}<p id="x">1</p>{:then v}<p id="x">2</p>{:catch e}<p id="x">3</p>{/await}');
add("svelte-render.svelte", `-${HEADING}`, "<h1>a</h1>{@render children()}<h3>x</h3>");
add("svelte-html.svelte", `+${HEADING}`, "<h1>a</h1><div>{@html a}</div><h3>x</h3>");
// An Angular value can have the name of a Go or Handlebars statement.
["range", "block", "template", "with", "if", "range | date", "range ? 1 : 2", "range.start"].forEach((value, i) => add(`angular-value-${i}.html`, `+${HEADING}`, `<h1>a</h1><p [title]="t" (click)="f()">{{ ${value} }}</p><h3>x</h3>`));
add("angular-like-go.html", `-${HEADING}`, '<h1>a</h1><p [title]="t">b</p>{{ template "x" . }}<h3>x</h3>');

// ---- Part 2: values of `return` and of a variable ----
const A = '<nav id="m">a</nav>';
const B = '<nav id="m">b</nav>';
const component = (body) => `export function View(p: P): JSX.Element {\n${body}\n}`;
const VALUES = {
  plain: A,
  and: `p.r && ${A}`,
  ternary: `p.r ? ${A} : ${B}`,
  "ternary-null": `p.a > 1 && p.b?.c ? ${A} : null`,
  "null-ternary": `p.a ? null : ${A}`,
  nullish: `p.x ?? ${A}`,
  or: `p.x || ${A}`,
  portal: `createPortal(${A}, document.body)`,
  "portal-lines": `ReactDOM.createPortal(\n    ${A},\n    document.body\n  )`,
  parentheses: `(\n    ${A}\n  )`,
  cast: `(${A}) as any`,
  "cast-element": `${A} as JSX.Element`,
  clone: `React.cloneElement(${A}, { a: 1 })`,
  wrap: `wrap({ a: 1 }, ${A})`,
  fragment: `<>${A}</>`,
  "call-condition": `p.t("a", { b: 1 }) && (\n    ${A}\n  )`,
  long: `p.r && <div>${A}${'\n<a className="text-sm font-medium text-slate-600" href="/item">Item</a>'.repeat(120)}</div>`,
};
const handlers = "  const onSave = async (x) => { if (x) { await go({ x }); } else { stop(); } };\n".repeat(80);
for (const [name, value] of Object.entries(VALUES)) {
  const t = (what, expected, source, ext = "tsx") => add(`return-${name}-${what}.${ext}`, expected, source);
  t("first", `-${ID} -${NAV}`, component(`  if (p.e) return ${value};\n  return ${B};`));
  t("block", `-${ID} -${NAV}`, component(`  if (p.e) {\n    return ${value};\n  }\n${handlers}  return ${B};`));
  t("last", `-${ID} -${NAV}`, component(`  if (p.e) {\n    return ${B};\n  }\n  const x = 1;\n  return ${value};`));
  t("no-semicolons", `-${ID}`, component(`  if (p.e) return ${value}\n  return ${value}`));
  t("two-components", `+${ID}`, `function One(p) { return ${value}; }\nfunction Two(p) { return ${B}; }`, "jsx");
  t("inner-function", `+${ID}`, component(`  const f = () => { return ${value}; };\n  return <div>{f()}${B}</div>;`));
  t("beside", `+${ID}`, component(`  return <div>{${value}}${B}</div>;`));
  t("variable", `-${ID}`, component(`  let c = null;\n  if (p.a) c = ${value}\n  else c = ${B}\n  return <div>{c}</div>;`));
  t("variable-used", `+${ID}`, component(`  let c = ${value};\n  p.push(c);\n  c = ${B};\n  return <div>{c}</div>;`));
}
for (const [name, expected, source] of [
  ["memo-forward-ref", "-", `export const V = memo(forwardRef<H, P>(function V(p, ref) {\n  if (p.e) return ${A};\n  return p.o && ${B};\n}));`],
  ["memo-switch", "-", `export const V = React.memo(({ a, b }: P) => {\n  if (a) { return b ? ${A} : null; }\n  switch (b) { case "x": return ${B}; case "y": { return ${B}; } default: return createPortal(${A}, x); }\n});`],
  ["hook-memo", "-", `export function useV(p) {\n  return useMemo(() => {\n    if (p.e) return ${A};\n    try { return ${B}; } catch { return ${A}; }\n  }, [p]);\n}`],
  ["hook-objects", "-", `export function useV(p) {\n  if (p.e) return { a: ${A}, b: 1 };\n  return { a: ${B} };\n}`],
  ["map-callback", "+", component(`  return <div>{p.a.map((i) => { if (i.x) return ${A}; return i.y && ${B}; })}</div>;`)],
  ["ternary-chain", "-", component(`  return p.a > 1 ? ${A} : p.b?.length > 0 ? ${B} : (p.c ?? 1) < 3 ? ${A} : ${B};`)],
  ["ternary-callback", "-", component(`  return <div>{p.a.some((x) => { return x.b; }) ? ${A} : ${B}}</div>;`)],
  ["one-value-two-tests", "-", component(`  return <div>{p.a === "x" && (${A})}{p.a === "y" && ${B}}</div>;`)],
  ["two-values", "+", component(`  return <div>{p.a === "x" && (${A})}{p.b === "y" && ${B}}</div>;`)],
  ["one-object", "+", `export function useV(p) {\n  return { a: ${A}, b: ${B} };\n}`],
  ["one-array", "+", component(`  if (p.x) return null;\n  return [${A}, ${B}];`)],
  ["variable-beside", "+", component(`  const h = p.a && ${A};\n  if (p.x) return null;\n  return <div>{h}${B}</div>;`)],
  ["variable-in-array", "+", component(`  let c = ${A};\n  c = [${B}, c];\n  return <div>{c}</div>;`)],
  ["one-variable-array", "+", component(`  let c;\n  c = [${A}, ${B}];\n  return <div>{c}</div>;`)],
  ["arrow-components", "+", `const One = () => { return ${A} };\nconst Two = () => { return ${B} };`],
  ["typed-components", "+", `function One(): JSX.Element { return ${A} }\nfunction Two(): JSX.Element { return ${B} }`],
  ["methods", "+", `class V extends C { a() { return ${A}; } b() { return ${B}; } render() { return <div>{this.a()}{this.b()}</div>; } }`],
  ["two-callbacks", "+", component(`  return <div>{p.a.map((i) => { return ${A}; })}{p.b.map((i) => { return ${B}; })}</div>;`)],
  ["word-in-text", "+", component(`  return <div>To return :( <p>please return</p>${A}<p>return</p>${B}</div>;`)],
]) add(`returns-${name}.tsx`, `${expected}${ID}`, source);

// ---- Part 3: comments write nothing, and what is in them is no markup ----
const COMMENTS = {
  html: "<!-- _ -->",
  go: "{{/* _ */}}",
  "go-trim": "{{- /* _ */ -}}",
  handlebars: "{{! _ }}",
  "handlebars-long": "{{!-- _ --}}",
  jinja: "{# _ #}",
  django: "{% comment %}_{% endcomment %}",
  liquid: "{% # _ %}",
  erb: "<%# _ %>",
  jsp: "<%-- _ --%>",
  "erb-code": "<% # _\n %>",
  "ejs-code": "<% /* _ */ %>",
  php: "<?php /* _ */ ?>",
  "php-line": "<?php // _\n ?>",
  "php-hash": "<?php # _\n ?>",
  "php-around": "<?php /* ?>_<?php */ ?>",
  razor: "@* _ *@",
  blade: "{{-- _ --}}",
  smarty: "{* _ *}",
  freemarker: "<#-- _ -->",
  "handlebars-trim": "{{~! _ ~}}",
  "handlebars-long-trim": "{{~!-- _ --~}}",
  "jinja-trim": "{#- _ -#}",
  "twig-trim": "{#~ _ ~#}",
  "django-trim": "{%- comment -%}_{%- endcomment -%}",
  "liquid-trim": "{%- # _ -%}",
  "erb-trim": "<%-# _ -%>",
};
const HAS = "a11y-heading-has-content";
for (const [name, form] of Object.entries(COMMENTS)) {
  const c = (text) => form.replace("_", () => text);
  add(`comment-${name}-writes-nothing.html`, `+${HEADING} +${MAIN} +${TITLE} +${BUTTON} +${HAS}`, page(`<h1>a</h1>${c("a note")}<h4>b</h4><button>${c("save")}<i></i></button><h2>${c("later")}</h2>`, c("the head")));
  add(`comment-${name}-is-no-markup.html`, `-${ALT} -${ID} -${LABEL}`, `<main><p id="x">a</p>${c('<img src="old.png"><p id="x">b</p><input type="text">')}</main>`);
  const tight = form.replace(" _", "_").replace("_ ", "_");
  if (!/_\n|^<\?/.test(form)) add(`comment-${name}-tight.html`, `-${ALT} -${LABEL}`, `<main><p>a</p>${tight.replace("_", () => '<img src="e.png"><input type="text">')}</main>`);
  add(`comment-${name}-ends.html`, `+${ALT}`, `<main>${c("don't")}<img src="a.png"></main>`);
}
for (const text of [" #page ", " #include note ", " app header ", " app-header ", " @todo tidy ", " #region meta ", " include the header here ", " partial list ", " ssr note "]) {
  add(`note${text.replace(/\W+/g, "-")}.html`, `+${HEADING} +${MAIN} +${TITLE} +${BUTTON}`, page(`<h1>a</h1><!--${text}--><h4>b</h4><button><!--${text}--><i></i></button>`, `<!--${text}-->`));
}
['#include virtual="x.html" ', '#echo var="x" ', " @include x.html ", " partial:x.partial.html ", " INCLUDE overall_header.html ", "app-html", "ssr-outlet", ' include file="x" '].forEach((text, i) =>
  // `#echo` writes a value: a name, and no heading.
  add(`directive-${i}.html`, text.startsWith("#echo") ? `+${HEADING} +${MAIN} +${TITLE} -${BUTTON}` : `-${HEADING} -${MAIN} -${TITLE} -${BUTTON}`, page(`<h1>a</h1><!--${text}--><h4>b</h4><button><!--${text}--><i></i></button>`, `<!--${text}-->`))
);
const MARKUP = { "a.tsx": (s) => component(`  return <main>${s}</main>;`), "a.jsx": (s) => `export const A = () => <main>${s}</main>;`, "a.astro": (s) => `<main>${s}</main>`, "a.svelte": (s) => `<main>${s}</main>` };
for (const [file, wrap] of Object.entries(MARKUP)) {
  const t = (name, expected, source) => add(`content-${name}-${file}`, expected, wrap(source));
  ["{/* close */}", "{\n/* a */ /* b */\n}", '{" "}', "{null}", "{a ? <svg /> : <MenuIcon />}", "{(a || b) && <XIcon />}", "{a > 1 ? (<svg />) : b ? <svg /> : null}"].forEach((v, i) =>
    t(`none-${i}`, `+${BUTTON} +${HAS}`, `<button onClick={f}>${v}<svg /></button><button><span>${v}</span></button><h2>{/* x */}</h2>`)
  );
  ["{x}", '{"a"}', "{f(<svg />)}", "{a || <svg />}", "{a ?? <svg />}", '{a ? "Open" : <svg />}', "{a ? <svg /> : b}", "{a ? <X /> : <Menu />}", "{a ? <b>Open</b> : <svg />}", "{a.map((x) => <i>{x}</i>)}"].forEach((v, i) =>
    t(`some-${i}`, `-${BUTTON} -${HAS}`, `<button onClick={f}>${v}<svg /></button><h2>${v}</h2>`)
  );
}

add("head-razor-output.html", `+${TITLE}`, page("<main><h1>a</h1></main>", "<meta name='a'>\n@* the head *@\n@vite('app.js')\n@inertiaHead"));

add("chain-ends-in-and.tsx", "-a11y-no-duplicate-id", `export const A = ({ s }) => <T empty={s === S.Loading ? <p id="e">1</p> : s === S.Error && <p id="e">2</p>} />;\n`);
add("ternary-next-to-and.tsx", "+a11y-no-duplicate-id", `export const A = ({ a, b }) => <T items={[a ? <p id="e">1</p> : null, b && <p id="e">2</p>]} />;\n`);

// ---- Part 3: `click` and a key, in every syntax. The hover rule and the click rule agree on what a handler is ----
const CLICK = "a11y-click-events-have-key-events";
const HOVER = "no-useless-hover";
const inVue = (s) => `<template><div>${s}</div></template>`;
const inJsx = (s) => `export const A = () => <div>${s}</div>;`;
const same = (s) => `<section>${s}</section>`;
[
  ["a.jsx", inJsx, "onClick={f}", "onKeyDown={g}"],
  ["a.vue", inVue, '@click="f"', '@keydown.enter="g"'],
  ["a.vue", inVue, 'v-on:click.prevent="f"', 'v-on:keyup="g"'],
  ["a.svelte", same, "on:click={f}", "on:keydown={g}"],
  ["a.svelte", same, "on:click", "on:keydown"],
  ["a.svelte", same, "on:click|stopPropagation", "on:keydown|preventDefault={g}"],
  ["a.svelte", same, "onclick={f}", "onkeydown={g}"],
  ["a.svelte", same, "{onclick}", "{onkeydown}"],
  ["a.component.html", same, '(click)="f()"', '(keydown.enter)="g()"'],
  ["a.component.html", same, 'on-click="f()"', 'on-keydown="g()"'],
  ["a.html", same, '@click="f()"', '@keydown.enter="g()"'],
  ["a.html", same, 'x-on:click="f()"', 'x-on:keydown.enter="g()"'],
  ["a.html", same, 'onclick="f()"', 'onkeydown="g()"'],
  ["a.astro", same, 'onclick="f()"', 'onkeydown="g()"'],
].forEach(([file, wrap, click, key], i) => {
  const cls = file === "a.jsx" ? "className" : "class";
  const t = (name, expected, attrs) => add(`event-${i}-${name}-${file}`, expected, wrap(`<div ${cls}="hover:bg-muted" ${attrs}>a</div>`));
  t("click", `+${CLICK} -${HOVER}`, click);
  t("click-key", `-${CLICK} -${HOVER}`, `${click} ${key}`);
  t("none", `-${CLICK} +${HOVER}`, "");
});
add("event-no-code.vue", `-${CLICK} +${HOVER}`, inVue('<div class="hover:bg-muted" @click.stop>a</div>'));
add("event-elsewhere.html", `-${CLICK}`, '<div x-on:click.outside="f()">a</div><div @click.window="f()">b</div>');
add("event-elsewhere.component.html", `-${CLICK}`, '<div (window:click)="f()">a</div><div (@x.done)="f()">b</div>');

// ---- Part 3: two conditions that never hold together (or can), in every syntax and place ----
const P1 = '<p id="x">1</p>';
const P2 = '<p id="x">2</p>';
const PAIRS = [
  ["-", "a", "!a"],
  ["-", "a", "!a && b"],
  ["-", 's === "a"', 's === "b"'],
  ["-", 's === "a"', 's !== "a"'],
  ["-", "s === Step.One", "s === Step.Two"],
  ["-", "s === Step.One", "s !== Step.One"],
  ["+", "a", "b"],
  ["+", "a", "a && b"],
  ["+", "a", "!(a && b)"],
  ["+", "a || b", "!a"],
  ["+", 's === "a"', 't === "b"'],
  ["+", 's !== "a"', 's !== "b"'],
  ["+", "s === Step.One", "s === Kind.Two"],
];
const PLACES = {
  "child.tsx": (x) => component(`  return <main>${x}</main>;`),
  "deep.tsx": (x) => component(`  return <main><ul>{a.map((i) => <li key={i}>${x}</li>)}</ul></main>;`),
  "attribute.tsx": (x) => component(`  return <Tile icon={<b>${x}</b>} />;`),
  "callback.tsx": (x) => component(`  return <List renderItem={(i) => <b>${x}</b>} onMove={() => { if (i) { go(); } }} />;`),
  "child.astro": (x) => `<main>${x}</main>`,
  "root.astro": (x) => `---\nconst { a, b, s, t } = Astro.props;\n---\n${x}`,
  "attribute.astro": (x) => `<Tile icon={<b>${x}</b>} />`,
};
PAIRS.forEach(([sign, one, two], i) => {
  for (const [place, wrap] of Object.entries(PLACES)) add(`pair-${i}-${place}`, `${place === "deep.tsx" ? "+" : sign}${ID}`, wrap(`{${one} && ${P1}}\n{${two} && ${P2}}`));
  add(`pair-${i}.svelte`, `${sign}${ID}`, `{#if ${one}}${P1}{/if}\n{#if ${two}}${P2}{/if}`);
  const vIf = (q, el) => el.replace("<p", `<p v-if='${q}'`);
  add(`pair-${i}.vue`, `${sign}${ID}`, `<template><div>${vIf(one, P1)}<b></b>${vIf(two, P2)}</div></template>`);
  add(`pair-${i}-in-dom.html`, `${sign}${ID}`, `<div id="app">${vIf(one, P1)}<b></b>${vIf(two, P2)}</div>`);
  add(`pair-${i}.component.html`, `${sign}${ID}`, `@if (${one}) { ${P1} }\n@if (${two}) { ${P2} }`);
});
const G1 = '<svg id="x" />';
const G2 = '<svg id="x" className="b" />';
const ONE_OF = {
  ternary: `c ? ${G1} : ${G2}`,
  "ternary-lines": `c.d > 1 ? (\n  ${G1}\n) : (\n  ${G2}\n)`,
  chain: `c ? ${G1} : d ? ${G2} : ${G1}`,
  returns: `((i) => { if (i.a) return ${G1}; return ${G2}; })`,
  "returns-and": `(i) => { if (i.a) { return i.b && ${G1}; } return ${G2}; }`,
  switch: `(i) => { switch (i) { case 1: return ${G1}; default: return ${G2}; } }`,
};
const BOTH = { array: `[${G1}, ${G2}]`, "two-ternaries": `[c ? ${G1} : null, d ? ${G2} : null]`, fragment: `<>${G1}${G2}</>`, object: `{ a: ${G1}, b: ${G2} }` };
const VALUE_PLACES = {
  "attribute.tsx": (v) => component(`  return <Tile icon={${v}} />;`),
  "second-attribute.tsx": (v) => component(`  return <Tile title="a" onOpen={() => { go(); }} item={${v}} b="c">x</Tile>;`),
  "deep-attribute.tsx": (v) => component(`  if (p.x) return null;\n  return <A>{p.y && <Tile icon={<B item={${v}} />} />}</A>;`),
  "variable.tsx": (v) => component(`  const icon = ${v};\n  return <Tile icon={icon} />;`),
  "child.tsx": (v) => component(`  return <Tile>{${v}}</Tile>;`),
  "attribute.astro": (v) => `<Tile icon={${v}} />`,
};
for (const [place, wrap] of Object.entries(VALUE_PLACES)) {
  for (const [name, value] of Object.entries(ONE_OF)) add(`one-of-${name}-${place}`, `-${ID}`, wrap(value));
  for (const [name, value] of Object.entries(BOTH)) add(`both-${name}-${place}`, `+${ID}`, wrap(value));
}
add("attributes-of-two-branches.tsx", `-${ID}`, component(`  return <main>{p.a ? <Tile icon={${G1}} /> : <Tile icon={${G2}} />}</main>;`));
add("attributes-of-one-tag.tsx", `+${ID}`, component(`  return <Tile icon={${G1}} end={${G2}} />;`));
add("attributes-exclusive.tsx", `-${ID}`, component(`  return <Tile icon={p.a && ${G1}} end={!p.a && ${G2}} />;`));
add("attribute-and-child.tsx", `+${ID}`, component(`  return <Tile icon={p.a ? ${G1} : null}>${G2}</Tile>;`));
add("root-ternary.astro", `-${ID}`, `{a ? ${P1} : ${P2}}`);
add("root-after-text.astro", `-${ID}`, `Hello {a && ${P1}} and {!a && ${P2}}`);
add("root-both.astro", `+${ID}`, `{a && ${P1}}\n${P2}`);
add("root-pair.mdx", `-${ID}`, `# T\n\n{a && ${P1}}\n\n{!a && ${P2}}`);
add("else-in-dom.html", `-${ID}`, '<div id="app"><p v-if="a" id="x">1</p>\n<p v-else-if="b" id="x">2</p>\n<p v-else id="x">3</p></div>');
add("else-in-dom-both.html", `+${ID}`, '<div id="app"><p v-if="a" id="x">1</p><p v-else id="y">2</p><p id="x">3</p></div>');

// `switch` of a server template, with the end of a case and the start of the next in one tag or in two.
const PHP = (code) => `<?php ${code} ?>`;
const EJS = (code) => `<% ${code} %>`;
[
  ["php-colon", PHP, "switch ($a): case 1:", ["break; case 2:", "break; default:", "$b = 1; break; case 2:"], "endswitch;"],
  ["php-brace", PHP, "switch ($a) { case 1:", ["break; case 2:", "break; default:", "break; case A::B:"], "}"],
  ["ejs", EJS, "switch (a) { case 1:", ["break; case 2:", "break\n default:", 'break; case "b:c":'], "}"],
  ["ejs-blocks", EJS, "switch (a) { case 1: {", ["break; } case 2: {", "break; } default: {"], "} }"],
].forEach(([name, tag, start, nexts, end]) => {
  nexts.forEach((next, i) => {
    add(`switch-${name}-${i}.html`, `-${ID}`, `${tag(start)}${P1}${tag(next)}${P2}${tag(end)}`);
    add(`switch-${name}-${i}-nested.html`, `-${ID}`, `${tag(start)}${tag("if (b) {")}<hr>${tag("}")}${P1}${tag(next)}${tag("if (b) {")}${P2}${tag("}")}${tag(end)}`);
    add(`switch-${name}-${i}-after.html`, `+${ID}`, `${tag(start)}${P1}${tag(next)}<hr>${tag(end)}${P2}`);
    add(`switch-${name}-${i}-page.html`, `+${HEADING} +${MAIN}`, page(`<h1>a</h1>${tag(start)}<p>1</p>${tag(next)}<p>2</p>${tag(end)}<h3>x</h3>`));
  });
  add(`switch-${name}-one-case.html`, `+${ID}`, `${tag(start)}${P1}${P2}${tag(nexts[0])}<hr>${tag(end)}`);
});
add("switch-php-two-tags.html", `-${ID}`, `<?php switch ($a): ?><?php case 1: ?>${P1}<?php break; ?><?php case 2: ?>${P2}<?php endswitch; ?>`);
add("switch-erb.html", `-${ID}`, `<% case a %><% when 1 %>${P1}<% when 2 %>${P2}<% else %>${P1}<% end %>`);
add("switch-jinja.html", `-${ID}`, `{% case a %}{% when 1 %}${P1}{% else %}${P2}{% endcase %}`);

// ---- Part 4: "never together" is one relation. Pairs of conditions, times every syntax, times where the names come from ----
const NESTED = "a11y-nested-interactive";
const X = '<p id="x">1</p>';
const Y = '<p id="x">2</p>';
// [never together, one, other] in JavaScript; the third part of a row is the same in the words of Jinja, when it has them.
const CONDITION_PAIRS = {
  negation: ["-", "a", "!a", ["a", "not a"]],
  null: ["-", "u === null", "u !== null", ["u is none", "u is not none"]],
  undefined: ["-", "u === undefined", "u !== undefined", ["u is defined", "u is not defined"]],
  "loose-null": ["-", "u == null", "u != null", ["u == none", "u != none"]],
  "null-then-truth": ["-", "u === null", "u"],
  booleans: ["-", "a === true", "a === false", ["a == true", "a == false"]],
  names: ["-", "a === b", "a !== b", ["a == b", "a != b"]],
  template: ["-", "q === `a`", "q === `b`"],
  "empty-list": ["-", "items.length === 0", "items.length > 0", ["items|length == 0", "items|length > 0"]],
  "missing-list": ["-", "!items", "items?.length > 0", ["not items", "items.length > 0"]],
  "missing-user": ["-", "!user", "user?.name", ["not user", "user.name"]],
  "no-value-or-one": ["-", "!q", "q === 'a'", ["not q", "q == 'a'"]],
  either: ["-", "(a || b)", "!a && !b", ["a or b", "not a and not b"]],
  "negated-compare": ["-", "!(q === 'a')", "q === 'a'", ["not q == 'a'", "q == 'a'"]],
  "negated-both": ["-", "!(a && b)", "a && b", ["not (a and b)", "a and b"]],
  "empty-text": ["-", "q !== ''", "!q"],
  "two-values": ["-", "q === 'a'", "q === 'b'", ["q == 'a'", "q == 'b'"]],
  "not-the-value": ["-", "q === 'a'", "q !== 'a'", ["q == 'a'", "q != 'a'"]],
  call: ["-", "f(a, 1)", "!f(a, 1)"],
  "two-names": ["+", "a", "b", ["a", "b"]],
  "two-names-negated": ["+", "a", "!b", ["a", "not b"]],
  "empty-text-is-false": ["+", "q === ''", "!q"],
  "zero-is-false": ["+", "u !== undefined", "!u"],
  "two-other-values": ["+", "q !== 'a'", "q !== 'b'", ["q != 'a'", "q != 'b'"]],
  "one-of-two": ["+", "a || b", "!a", ["a or b", "not a"]],
  "not-both": ["+", "!(a && b)", "a", ["not (a and b)", "a"]],
  "two-enums": ["+", "s === A.One", "s === B.One"],
  "two-calls": ["+", "f(a)", "!f(b)"],
  constants: ["-", "s === STATUS_OPEN", "s === STATUS_DONE"],
  "two-kinds-of-constants": ["+", "s === STATUS_OPEN", "s === KIND_OPEN"],
  ranges: ["+", "n > 1", "n < 9", ["n > 1", "n < 9"]],
};
const inPage = (s) => `<main>${s}</main>`;
const IF = {
  // name: [file, one condition around markup, a loop over a list that binds a name, the file, words]
  jsx: ["tsx", (q, s) => `{${/\|\|/.test(q) ? `(${q})` : q} && ${s}}`, (v, s) => `{list${v === "i" ? "" : "2"}.map((i) => <div key={i.id}>${s}</div>)}`, (s) => component(`  return <main>${s}</main>;`)],
  ternary: ["tsx", (q, s) => `{${q} ? ${s} : null}`, (v, s) => `{list.map((i) => (<div key={i.id}>${s}</div>))}`, (s) => component(`  return <main>${s}</main>;`)],
  "ternary-null": ["jsx", (q, s) => `{!(${q}) ? null : (\n  ${s}\n)}`, (v, s) => `{list.map(function (i) { return <div key={i.id}>${s}</div>; })}`, (s) => component(`  return <main>${s}</main>;`).replace("p: P): JSX.Element", "p)")],
  astro: ["astro", (q, s) => `{${/\|\|/.test(q) ? `(${q})` : q} && ${s}}`, (v, s) => `{list.map((i) => <div>${s}</div>)}`, inPage],
  vue: ["vue", (q, s) => `<div v-if="${q}">${s}</div>`, (v, s) => `<div v-for="(i, n) in list${v}" :key="n">${s}</div>`, (s) => `<template>${inPage(s)}</template>`],
  svelte: ["svelte", (q, s) => `{#if ${q}}${s}{/if}`, (v, s) => `{#each list as i, n (n)}${s}{/each}`, inPage],
  angular: ["component.html", (q, s) => `@if (${q}) { ${s} }`, (v, s) => `@for (i of list${v}; track i.id) { ${s} }`, inPage],
  "angular-star": ["component.html", (q, s) => `<div *ngIf="${q}">${s}</div>`, (v, s) => `<div *ngFor="let i of list${v}">${s}</div>`, inPage],
  alpine: ["html", (q, s) => `<template x-if="${q}"><div>${s}</div></template>`, (v, s) => `<template x-for="i in list${v}"><div>${s}</div></template>`, inPage],
  jinja: ["html", (q, s) => `{% if ${q} %}${s}{% endif %}`, (v, s) => `{% for i in list${v} %}${s}{% endfor %}`, inPage, true],
  "jinja-unless": ["html", (q, s) => `{% if ${q} %}<hr>{% else %}{% if ${q} %}${s}{% endif %}{% endif %}{% if ${q} %}${s}{% endif %}`, (v, s) => `{% for i in list${v} %}${s}{% endfor %}`, inPage, true],
};
for (const [syntax, [ext, when, loop, wrap, isWords]] of Object.entries(IF)) {
  const t = (name, expected, source) => add(`pair-${syntax}-${name}.${ext}`, expected, wrap(source));
  for (const [name, [sign, one, other, words]] of Object.entries(CONDITION_PAIRS)) {
    if (isWords && !words) continue;
    const [p, q] = isWords ? words : [one, other];
    t(name, `${sign}${ID}`, `${when(p, X)}${when(q, Y)}`);
    t(`${name}-turned`, `${sign}${ID}`, `${when(q, X)}<hr />${when(p, Y)}`);
  }
  const no = (q) => (isWords ? `not ${q}` : `!${q}`);
  t("one-loop", `+${ID}`, loop("", `${when("i.ok", X)}${when(no("i.ok"), Y)}`));
  t("two-loops", `+${ID}`, `${loop("", when("i.ok", X))}${loop("2", when(no("i.ok"), Y))}`);
  const nav = (n) => `<nav><a href="/${n}">a</a></nav>`;
  t("navs-one-loop", `+${NAV}`, loop("", `${when("i.ok", nav(1))}${when(no("i.ok"), nav(2))}`));
  t("navs-around-loops", `-${NAV}`, `${when("a", loop("", "<b>c</b>") + nav(1))}${when(no("a"), nav(2))}`);
  if (syntax !== "jinja-unless") t("two-loops-outer-name", `-${ID}`, `${loop("", when("open", X))}${loop("2", when(no("open"), Y))}`);
  t("nested", `-${ID}`, `${when("a", `<div>${when("b", X)}</div>`)}${when(no("a"), `<div>${when("b", Y)}</div>`)}`);
  t("navs", `-${NAV}`, `${when("a", nav(1))}${when(no("a"), nav(2))}`);
  t("navs-two-loops", `+${NAV}`, `${loop("", when("i.a", nav(1)))}${loop("2", when(no("i.a"), nav(2)))}`);
  t("headings", `-${HEADING}`, `<h1>a</h1>${when("a", "<h2>b</h2>")}<h2>c</h2>${when(no("a"), "<h3>d</h3>")}`);
}
// The names of two components are not one value; a constant of the module is.
for (const [name, sign, source] of [
  ["parameters", "+", `function M({ open }: P) { return <div>{open && ${X}}</div>; }\nfunction D({ open }: P) { return <div>{!open && ${Y}}</div>; }`],
  ["arrows", "+", `const M = ({ open }) => <div>{open && ${X}}</div>;\nconst D = ({ open }) => <div>{!open && ${Y}}</div>;`],
  ["arrows-no-semicolons", "+", `const M = ({ open }) => <div>{open && ${X}}</div>\nconst D = ({ open }) => <div>{!open && ${Y}}</div>`],
  ["props", "+", `const M = (p) => (<div>{p.open && ${X}}</div>);\nconst D = (p) => { return <div>{!p.open && ${Y}}</div>; };`],
  ["state", "+", `function M() { const [open, setOpen] = useState(false); return <div>{open && ${X}}</div>; }\nfunction D() { const { open } = useMenu(); return <div>{!open && ${Y}}</div>; }`],
  ["classes", "+", `class M extends C { render() { return <div>{this.state.open && ${X}}</div>; } }\nclass D extends C { render() { return <div>{!this.state.open && ${Y}}</div>; } }`],
  ["early-return", "-", component(`  const { data, error: { code } = {} } = p;\n  const [n] = data;\n  if (!data) {\n    return (\n      <div>${X}</div>\n    );\n  }\n  return (\n    <div>${Y}</div>\n  );`)],
  ["cast", "-", component(`  return <div>{p.q === ("a" as const) && ${X}}{(p.q as string) === "b" as const && ${Y}}</div>;`)],
  ["one-class", "-", `class M extends C { head() { return <div>{this.state.open && ${X}}</div>; } render() { return <div>{this.head()}{!this.state.open && ${Y}}</div>; } }`],
  ["module-constant", "-", `const isMobile = f();\nconst M = () => <div>{isMobile && ${X}}</div>;\nconst D = () => <div>{!isMobile && ${Y}}</div>;`],
  ["inner-function", "-", component(`  const { open } = p;\n  const head = () => <div>{open && ${X}}</div>;\n  return <div>{head()}{!open && ${Y}}</div>;`)],
  ["inner-function-parameter", "+", component(`  const { open } = p;\n  const head = (open) => <div>{open && ${X}}</div>;\n  return <div>{head(1)}{!open && ${Y}}</div>;`)],
  ["or", "-", component(`  return <div>{p.a || ${X}}{p.a && ${Y}}</div>;`)],
  ["nullish", "-", component(`  return <div>{p.a ?? ${X}}{p.a && ${Y}}</div>;`)],
  ["or-two", "+", component(`  return <div>{p.a || ${X}}{p.b && ${Y}}</div>;`)],
  ["and-or", "-", component(`  return <div>{(p.a && p.b) || ${X}}{p.a && p.b && ${Y}}</div>;`)],
  ["around-a-callback", "-", component(`  return <div>{p.a && list.map((i) => { return ${X}; })}{!p.a && ${Y}}</div>;`)],
  ["else-if-chain", "-", component(`  return <div>{p.a ? ${X} : p.b ? <hr /> : ${Y}}{!p.a && p.b && ${X}}</div>;`)],
  ["value-in-a-variable", "+", component(`  const h = p.a ? ${X} : null;\n  const f = p.b ? ${Y} : null;\n  return <div>{h}{f}</div>;`)],
  ["value-in-two-variables", "-", component(`  const h = p.a ? ${X} : null;\n  const f = p.a ? null : ${Y};\n  return <div>{h}{f}</div>;`)],
  ["text-with-signs", "+", component(`  return <div>{p.a && <b>is it a ? b : c && d</b>}{p.b && ${X}}<i>or || not</i>{p.c && ${Y}}</div>;`)],
  ["text-in-a-condition", "-", component(`  return <div>{p.a !== "x ? y : z" && ${X}}{p.a === "x ? y : z" && ${Y}}</div>;`)],
]) add(`scope-${name}.tsx`, `${sign}${ID}`, source);
add("scope-two-x-data.html", `+${ID}`, `<div x-data="{ open: false }"><template x-if="open">${X}</template></div><div x-data="{ open: true }"><template x-if="!open">${Y}</template></div>`);
add("scope-two-snippets.svelte", `+${ID}`, `{#snippet one(open)}{#if open}${X}{/if}{/snippet}{#snippet two(open)}{#if !open}${Y}{/if}{/snippet}{@render one(a)}{@render two(b)}`);
add("scope-two-macros.html", `+${ID}`, `{% macro one(open) %}{% if open %}${X}{% endif %}{% endmacro %}{% macro two(open) %}{% if not open %}${Y}{% endif %}{% endmacro %}{{ one(a) }}{{ two(b) }}`);

// Every engine: if, else if, else, the opposite in a second block, and two loops. [if, else if, else, end, if not, loop, end]
const BLOCKS = {
  go: ["{{ if .A }}", "{{ else if .B }}", "{{ else }}", "{{ end }}", "{{ if not .A }}", "{{ range .List }}", "{{ end }}"],
  "go-eq": ['{{ if eq .A "x" }}', '{{ else if eq .A "y" }}', "{{ else }}", "{{ end }}", '{{ if ne .A "x" }}', "{{ range $i, $e := .List }}", "{{ end }}"],
  handlebars: ["{{#if a}}", "{{else if b}}", "{{else}}", "{{/if}}", "{{#unless a}}", "{{#each list}}", "{{/each}}"],
  "handlebars-helper": ['{{#if (eq a "x")}}', '{{else if (eq a "y")}}', "{{else}}", "{{/if}}", '{{#if (not (eq a "x"))}}', "{{#each list as |a|}}", "{{/each}}"],
  liquid: ['{% if a == "x" %}', '{% elsif a == "y" %}', "{% else %}", "{% endif %}", '{% unless a == "x" %}', "{% for a in list %}", "{% endfor %}"],
  twig: ["{%- if a is not empty -%}", "{%- elseif b -%}", "{%- else -%}", "{%- endif -%}", "{% if a is empty %}", "{% for a in list %}", "{% endfor %}"],
  php: ["<?php if ($a): ?>", "<?php elseif ($b): ?>", "<?php else: ?>", "<?php endif; ?>", "<?php if (!$a): ?>", "<?php foreach ($list as $a): ?>", "<?php endforeach; ?>"],
  "php-braces": ["<?php if ($a->b === null) { ?>", "<?php } elseif ($b) { ?>", "<?php } else { ?>", "<?php } ?>", "<?php if ($a->b !== null) { ?>", "<?php foreach ($list as $k => $a) { ?>", "<?php } ?>"],
  erb: ["<% if a %>", "<% elsif b %>", "<% else %>", "<% end %>", "<% unless a %>", "<% list.each do |a| %>", "<% end %>"],
  ejs: ["<% if (a.b) { %>", "<% } else if (b) { %>", "<% } else { %>", "<% } %>", "<% if (!a.b) { %>", "<% list.forEach((a) => { %>", "<% }) %>"],
  blade: ["@if ($a) ", " @elseif ($b) ", " @else ", " @endif ", " @unless ($a) ", " @foreach ($list as $a) ", " @endforeach ", " @endunless "],
  razor: ["@if (Model.A) {", "} else if (Model.B) {", "} else {", "}", "@if (!Model.A) {", "@foreach (var Model in list) {", "}"],
  smarty: ["{if $a}", "{elseif $b}", "{else}", "{/if}", "{if !$a}", "{foreach $list as $a}", "{/foreach}"],
  freemarker: ["<#if a??>", "<#elseif b>", "<#else>", "</#if>", "<#if !a??>", "<#list list as a>", "</#list>"],
  jstl: ['<c:choose><c:when test="${a eq 1}">', '</c:when><c:when test="${b}">', "</c:when><c:otherwise>", "</c:otherwise></c:choose>", '<c:if test="${a ne 1}">', '<c:forEach items="${list}" var="a">', "</c:forEach>", "</c:if>"],
};
for (const [engine, [open, elif, other, close, not, loop, endLoop, closeNot]] of Object.entries(BLOCKS)) {
  const t = (name, expected, source) => add(`block-${engine}-${name}.html`, expected, inPage(source));
  const end = engine.startsWith("liquid") ? "{% endunless %}" : not === "{{#unless a}}" ? "{{/unless}}" : closeNot || close;
  const closeIf = engine === "jstl" ? "</c:when></c:choose>" : close;
  t("arms", `-${ID}`, `${open}${X}${elif}${Y}${other}${X}${close}`);
  t("arms-same", `+${ID}`, `${open}${X}${Y}${elif}<hr>${other}<hr>${close}`);
  t("after", `+${ID}`, `${open}${X}${elif}<hr>${other}<hr>${close}${Y}`);
  t("opposite", `-${ID}`, `${open}${X}${closeIf}<hr>${not}${Y}${end}`);
  t("else-and-if", `-${ID}`, `${open}<hr>${elif}<hr>${other}${X}${close}${open}${Y}${closeIf}`);
  t("else-and-not", `+${ID}`, `${open}<hr>${elif}<hr>${other}${X}${close}${not}${Y}${end}`);
  t("two-loops", `+${ID}`, `${loop}${open}${X}${closeIf}${endLoop}${loop}${not}${Y}${end}${endLoop}`);
  if (engine !== "jstl") t("open-tags", `-${NESTED} -${BUTTON} -${LINK}`, `${open}<a class="b" href="/x">${elif}<a class="c" href="/y">${other}<button class="b" type="button">${close}\nSave\n${open}</a>${elif}</a>${other}</button>${close}`);
  t("open-tags-same", `+${NESTED}`, `${open}<a class="b" href="/x"><button type="button">a</button></a>${closeIf}`);
}

// ---- Part 5: "something is missing" is said only when nothing in the element can come from a place this file does not show ----
const HEADERS = "a11y-table-headers";
const CAPTION = "a11y-media-has-caption";
const FRAME = "a11y-frame-title";
const ROLE_IMG = "a11y-role-img-name";
const OBJECT = "a11y-object-alt";
const jsxFile = (s) => component(`  return <main>${s}</main>;`);
const vueFile = (s) => `<template><main>${s}</main></template>`;
const litFile = (s) => `class A extends LitElement {\n  render() {\n    return html\`<main>${s}</main>\`;\n  }\n}`;
// syntax: [file, the file around markup, content from elsewhere, content that is all here]
const CONTENT = {
  jsx: ["tsx", jsxFile, ["{children}", "{p.children}", "{renderHead()}", "<Head />", "{p.a && head}", "{p.a ? <Head /> : null}", "<>{children}</>", "{list.map((i) => <Head key={i} />)}"], ["{/* a */}", "{null}", "{p.a && <hr />}", "{p.a ? <hr /> : <br />}", "{list.map((i) => <hr key={i} />)}", "{list.map((i, n) => i.a ? (<hr key={i} />) : (\n  <hr key={n} />\n))}", "{list.map((i) => {\n  const a = f(i);\n  return (\n    <hr key={i} />\n  );\n})}"]],
  vue: ["vue", vueFile, ["<slot />", '<slot name="head"></slot>', "<HeadRow />", '<component :is="c" />', '<b v-html="h"></b>'], ["<!-- a -->", '<hr v-if="a">', '<template v-if="a"><hr></template>', '<hr v-for="i in b" :key="i">']],
  svelte: ["svelte", inPage, ["<slot />", "{@render head()}", "{@render children?.()}", "{@html h}", "<Head />", "{#if a}{@render head()}{/if}"], ["<!-- a -->", "{#if a}<hr>{/if}", "{#each b as i}<hr>{/each}", "{@const c = 1}"]],
  astro: ["astro", inPage, ["<slot />", "<Head />", "{head}", "<Fragment set:html={h} />"], ["<!-- a -->", "{/* a */}", "{a && <hr />}", "{b.map((i) => <hr />)}"]],
  angular: ["component.html", inPage, ["<ng-content></ng-content>", "<app-head></app-head>", '<ng-container *ngTemplateOutlet="t"></ng-container>', '<b [innerHTML]="h"></b>', '@if (a) { <ng-content select="[x]" /> }'], ["<!-- a -->", "@if (a) { <hr> }", '<ng-container *ngIf="a"><hr></ng-container>', '<hr *ngFor="let i of b">']],
  lit: ["ts", litFile, ["${this.head()}", "<slot></slot>", "<x-head></x-head>", "${this.a ? html`<x-head></x-head>` : nothing}"], ["<!-- a -->"]],
  jinja: ["html", inPage, ['{% include "a.html" %}', "{{ head }}", "{% block head %}{% endblock %}", "{% if a %}{{ head }}{% endif %}", "{{ super() }}"], ["{# a #}", "{% if a %}<hr>{% endif %}", "{% for i in b %}<hr>{% endfor %}", "{% set a = 1 %}"]],
  handlebars: ["html", inPage, ["{{> head}}", "{{{ head }}}", "{{#if a}}{{> head}}{{/if}}"], ["{{! a }}", "{{#if a}}<hr>{{/if}}", "{{#each b}}<hr>{{/each}}"]],
  go: ["html", inPage, ['{{ template "a" . }}', "{{ .Head }}", '{{ block "a" . }}{{ end }}'], ["{{/* a */}}", "{{ if .A }}<hr>{{ end }}", "{{ range .B }}<hr>{{ end }}"]],
  php: ["html", inPage, ["<?php include 'a.php'; ?>", "<?= $head ?>", "<?php the_head(); ?>"], ["<?php /* a */ ?>", "<?php if ($a): ?><hr><?php endif; ?>", "<?php $a = 1; ?>"]],
  erb: ["html", inPage, ["<%= render 'a' %>", "<%= yield %>", "<%= yield :head %>"], ["<%# a %>", "<% if a %><hr><% end %>", "<% b.each do |i| %><hr><% end %>"]],
  blade: ["html", inPage, ["@include('a')", "@yield('head')", "{{ $slot }}", "{!! $h !!}", "<x-head />"], ["{{-- a --}}"]],
  thymeleaf: ["html", inPage, ['<b th:replace="~{a :: b}"></b>', '<th:block th:insert="~{a}"></th:block>', '<b th:utext="${h}"></b>'], ['<hr th:if="${a}">', "<!--/* a */-->"]],
  html: ["html", inPage, ['<!--#include virtual="a.html" -->', "<slot></slot>", "<my-head></my-head>", '<b x-html="h"></b>'], ["<!-- a -->", "<hr>"]],
};
// rule: [the element around the content, the place takes elements]
const ROWS = "<tr><td>1</td><td>2</td></tr>";
const HOLDERS = {
  label: [LABEL, (s) => `<label class="a">Name ${s}</label>`],
  "table-before": [HEADERS, (s) => `<table>${s}<tbody>${ROWS}</tbody></table>`],
  "table-after": [HEADERS, (s) => `<table><tbody>${ROWS}</tbody>${s}</table>`],
  thead: [HEADERS, (s) => `<table><thead>${s}</thead><tbody>${ROWS}</tbody></table>`],
  tbody: [HEADERS, (s) => `<table><tbody>${s}${ROWS}</tbody></table>`],
  row: [HEADERS, (s) => `<table><tbody><tr>${s}<td>1</td><td>2</td></tr></tbody></table>`],
  video: [CAPTION, (s) => `<video src="a.mp4" controls>${s}</video>`],
  button: [BUTTON, (s) => `<button type="button">${s}</button>`],
  link: [LINK, (s) => `<a href="/a">${s}</a>`],
  heading: [HAS, (s) => `<h2>${s}</h2>`],
  "role-img": [ROLE_IMG, (s) => `<svg role="img" viewBox="0 0 1 1">${s}<path d="M0 0" /></svg>`],
  "header-ids": ["a11y-td-headers-attr", (s) => `<table>${s}<tbody><tr><td headers="a">1</td><td>2</td></tr></tbody></table>`],
  object: [OBJECT, (s) => `<object data="a.svg">${s}</object>`],
};
// An output that is no include, block, slot or component gives a name, and stands for no `<th>`, `<title>`, `<track>` or control, as
// in 6a797cd. Where HTML allows no text, in `<table>`, `<thead>` and `<tr>`, a value of JSX, Astro and Lit can only be elements.
const isOnlyText = (s, holder) =>
  /^(?:label|table|thead|tbody|row|video|role-img|header-ids)/.test(holder) &&
  (/^(?:\{% if a %\})?\{\{\{? (?:\.?[Hh]ead|super\(\)) \}/.test(s) || /^(?:<\?(?:=|php the_)|\{!!)/.test(s) || (/^(?:tbody|video|role-img)$/.test(holder) && /^(?:\$\{|\{head\}|\{p\.a && head\})/.test(s)) || (/^(?:tbody|row)$/.test(holder) && s === "{@html h}"));
const inJsxNames = (s) => s.replace(/\bclass="/g, 'className="');
for (const [syntax, [ext, wrap, open, closed]] of Object.entries(CONTENT)) {
  const form = ext === "tsx" ? (s) => wrap(inJsxNames(s)) : wrap;
  for (const [holder, [rule, around]] of Object.entries(HOLDERS)) {
    open.forEach((s, i) => add(`elsewhere-${syntax}-${holder}-${i}.${ext}`, `${isOnlyText(s, holder) ? "+" : "-"}${rule}`, form(around(s))));
    closed.forEach((s, i) => {
      // `<hr>` is content of an `<object>`; a list of icons in a button are not looked into.
      if ((holder === "object" && /<hr/.test(s)) || (holder === "header-ids" && s.startsWith("<ng-")) || (/^(?:button|link|heading)$/.test(holder) && s.includes(".map("))) return;
      add(`all-here-${syntax}-${holder}-${i}.${ext}`, `+${rule}`, form(around(s)));
    });
  }
  // What is in the cells says nothing about the headers.
  if (syntax !== "html") open.forEach((s, i) => add(`cells-${syntax}-${i}.${ext}`, `+${HEADERS}`, form(`<table><tbody><tr><td>${s}</td><td>${s}</td></tr></tbody></table>`)));
}

// A `ref` lets a script write a text; it is no sign that rows, tracks or a control come from elsewhere.
for (const [file, wrap, ref] of [["a.tsx", jsxFile, "ref={r}"], ["a.vue", vueFile, 'ref="r"']]) {
  add(`ref-table-${file}`, `+${HEADERS}`, wrap(`<table ${ref}><tbody>${ROWS}</tbody></table>`));
  add(`ref-video-${file}`, `+${CAPTION}`, wrap(`<video ${ref} src="a.mp4" controls></video>`));
  add(`ref-label-${file}`, `+${LABEL}`, wrap(`<label ${ref}>Name</label>`));
  add(`ref-button-${file}`, `-${BUTTON} -${HAS}`, wrap(`<button type="button" ${ref}></button><h2 ${ref}></h2>`));
}

// Attributes from elsewhere, and elements outside the accessibility tree: every rule that asks for a name.
const UNNAMED = {
  [ALT]: (a) => `<img src="a.png" ${a} />`,
  [LABEL]: (a) => `<input type="text" ${a} />`,
  [SELECT]: (a) => `<select ${a}><option>a</option></select>`,
  [BUTTON]: (a) => `<button type="button" ${a}><i></i></button>`,
  [LINK]: (a) => `<a href="/a" ${a}><i></i></a>`,
  [FRAME]: (a) => `<iframe src="/a" ${a}></iframe>`,
  [CAPTION]: (a) => `<video src="a.mp4" controls ${a}></video>`,
  [HEADERS]: (a) => `<table ${a}><tbody>${ROWS}</tbody></table>`,
  [HAS]: (a) => `<h2 ${a}></h2>`,
  [ROLE_IMG]: (a) => `<span role="img" ${a}></span>`,
  [OBJECT]: (a) => `<object data="a.svg" ${a}></object>`,
  "a11y-area-alt": (a) => `<map name="m"><area href="/a" shape="default" ${a} /></map>`,
};
const SPREADS = { "a.tsx": [jsxFile, "{...p.a}"], "a.vue": [vueFile, 'v-bind="a"'], "a.svelte": [inPage, "{...a}"], "a.astro": [inPage, "{...a}"], "alpine.html": [inPage, 'x-bind="a"'], "knockout.html": [inPage, 'data-bind="attr: a"'], "jinja.html": [inPage, "{{ a }}"], "twig.html": [inPage, "{{ attributes|raw }}"], "erb.html": [inPage, "<%= a %>"] };
const HIDERS = ['aria-hidden="true"', "hidden", "inert", 'style="display: none"'];
for (const [rule, element] of Object.entries(UNNAMED)) {
  for (const [file, [wrap, spread]] of Object.entries(SPREADS)) {
    add(`spread-${rule}-${file}`, `-${rule}`, wrap(element(spread)));
    add(`no-spread-${rule}-${file}`, `+${rule}`, wrap(element("")));
  }
  for (const [file, wrap] of [["a.html", inPage], ["a.vue", vueFile], ["a.svelte", inPage], ["a.astro", inPage]]) {
    HIDERS.forEach((attr, i) => {
      if (rule === "a11y-area-alt" && i > 0) return; // an area is never drawn, and its image can be shown
      add(`hidden-${i}-own-${rule}-${file}`, `-${rule}`, wrap(element(attr)));
      add(`hidden-${i}-around-${rule}-${file}`, `-${rule}`, wrap(`<div ${attr}><p>${element("")}</p></div>`));
      add(`hidden-${i}-beside-${rule}-${file}`, `+${rule}`, wrap(`<div ${attr}><p>a</p></div>${element("")}`));
    });
    add(`shown-${rule}-${file}`, `+${rule}`, wrap(`<div aria-hidden="false">${element("")}</div>`));
  }
  add(`hidden-${rule}-a.tsx`, `-${rule}`, jsxFile(`<div aria-hidden><p>${element("")}</p></div>`));
  add(`hidden-perhaps-${rule}-a.tsx`, `+${rule}`, jsxFile(`<div aria-hidden={p.a}><p>${element("")}</p></div>`));
  // A dialog that a script opens: its content is judged as if it were open.
  add(`dialog-${rule}-a.html`, `+${rule}`, inPage(`<div class="modal fade" id="m" tabindex="-1" aria-hidden="true"><div class="modal-dialog">${element("")}</div></div>`));
}
const HIDDEN_FOCUS = "a11y-aria-hidden-focus";
[
  ["-", 'class="modal fade" id="m" tabindex="-1" aria-labelledby="t" aria-hidden="true"'],
  ["-", 'class="offcanvas offcanvas-start" tabindex="-1" id="o" aria-hidden="true"'],
  ["-", 'id="drawer-nav" class="fixed top-0" tabindex="-1" aria-hidden="true"'],
  ["-", 'role="dialog" aria-hidden="true"'],
  ["-", 'aria-modal="true" aria-hidden="true"'],
  ["-", 'class="modal micromodal-slide" id="m" aria-hidden="true"><div tabindex="-1" data-micromodal-close><section role="dialog"></section></div'],
  ["+", 'class="modal-backdrop" tabindex="-1" aria-hidden="true"'],
  ["+", 'class="card" tabindex="-1" aria-hidden="true"'],
  ["+", 'class="modal-title" aria-hidden="true"'],
  ["+", 'aria-hidden="true"'],
].forEach(([sign, attrs], i) => {
  add(`script-dialog-${i}.html`, `${sign}${HIDDEN_FOCUS}`, inPage(`<div ${attrs}><button type="button">Close</button></div>`));
  if (i === 9) add("script-dialog-backdrop.tsx", `-${CLICK}`, jsxFile('<div className="layer-back" onClick={p.close} aria-hidden="true" /><div className="layer-back" onClick={p.close} aria-hidden="true"></div><div role="dialog" aria-label="a">b</div>'));
  // A component writes the attribute again on each render: only a library that works on the DOM takes it away there.
  if (!attrs.includes("><")) add(`script-dialog-${i}.vue`, `${i === 0 ? "-" : "+"}${HIDDEN_FOCUS}`, vueFile(`<div ${attrs}><button type="button">Close</button></div>`));
});

// ---- Part 6: another element has the focus, reads the keys or gives the label ----
const FOCUS = "a11y-interactive-supports-focus";
const LISTS = {
  "a.tsx": [jsxFile, "aria-activedescendant={p.a}", "onKeyDown={k} tabIndex={0}", (s) => `{p.o.map((o) => ${s})}`, "onClick={() => f(o)}"],
  "a.vue": [vueFile, ':aria-activedescendant="a"', '@keydown="k" tabindex="0"', (s) => s.replace(" ", ' v-for="o in b" :key="o" '), '@click="f(o)"'],
  "a.svelte": [inPage, "aria-activedescendant={a}", 'onkeydown={k} tabindex="0"', (s) => `{#each b as o}${s}{/each}`, "onclick={() => f(o)}"],
  "a.component.html": [inPage, '[attr.aria-activedescendant]="a"', '(keydown)="k($event)" tabindex="0"', (s) => `@for (o of b; track o) { ${s} }`, '(click)="f(o)"'],
  "alpine.html": [inPage, ':aria-activedescendant="a"', '@keydown.down="k" tabindex="0"', (s) => `<template x-for="o in b">${s}</template>`, '@click="f(o)"'],
  "a.html": [inPage, 'aria-activedescendant="o1"', 'onkeydown="k(event)" tabindex="0"', (s) => s, 'onclick="f(this)"'],
};
for (const [file, [wrap, active, keys, each, click]] of Object.entries(LISTS)) {
  const t = (name, sign, source) => add(`active-${name}-${file}`, `${sign}${FOCUS} ${sign}${CLICK}`, wrap(source));
  const item = (role) => each(`<li role="${role}" aria-selected="false" ${click}>a</li>`);
  for (const [list, role] of [["listbox", "option"], ["tree", "treeitem"], ["menu", "menuitem"]]) {
    t(`${list}-managed`, "-", `<ul role="${list}" aria-label="a" ${active} ${keys}>${item(role)}</ul>`);
    t(`${list}-not-managed`, "+", `<ul role="${list}" aria-label="a">${item(role)}</ul>`);
  }
  add(`active-grid-${file}`, `-${CLICK}`, wrap(`<div role="grid" aria-label="a" ${active} ${keys}>${each(`<div role="row" ${click}>a</div>`)}</div>`));
  add(`active-no-grid-${file}`, `+${CLICK}`, wrap(`<div role="grid" aria-label="a">${each(`<div role="row" ${click}>a</div>`)}</div>`));
  const box = (more) => `<input role="combobox" aria-expanded="true" aria-label="a" ${active} ${keys} ${more} />`;
  t("combobox", "-", `${box('aria-controls="l"')}<div><ul id="l" role="listbox">${item("option")}</ul></div>`);
  t("combobox-owns", "-", `${box('aria-controls="l" aria-owns="l"')}<ul id="l" role="listbox">${item("option")}</ul>`);
  t("combobox-of-other-list", "+", `${box('aria-controls="other"')}<ul id="l" role="listbox">${item("option")}</ul>`);
  t("other-list", "+", `<ul role="listbox" aria-label="a" ${active} ${keys}></ul><ul role="listbox" aria-label="b">${item("option")}</ul>`);
  t("button", "+", `<ul role="listbox" aria-label="a" ${active} ${keys}><li role="button" ${click}>a</li></ul>`);
}
const DELEGATES = {
  "closest-return": ["-", 'const a = e.target.closest("a"); if (!a) return; e.preventDefault(); go(a.href);'],
  "closest-return-block": ["-", 'const a = e.target.closest("a[href]");\n  if (!a) {\n    return;\n  }\n  go(a.href);'],
  "closest-if": ["-", 'const b = e.target.closest("button"); if (b) { go(b.id); }'],
  "closest-in-if": ["-", 'if (e.target.closest("button, a")) { go(); }'],
  alias: ["-", 'const el = e.target; if (el.matches("a")) go(el.href);'],
  destructured: ["-", 'const { target } = e; const a = target.closest("a"); if (!a) return; go(a.href);'],
  "tag-name": ["-", 'if (e.target.tagName !== "A") return; go(e.target.href);'],
  // Nothing here shows a control with the attribute, or the field.
  data: ["+", 'const b = e.target.closest("[data-action]"); if (!b) return; go(b.dataset.action);'],
  focus: ["+", "input.focus();"],
  "current-target": ["+", "if (e.target === e.currentTarget) { close(); }"],
  "not-current-target": ["+", "if (e.target !== e.currentTarget) return; close();"],
  "and-then-more": ["+", 'e.target.matches("a") && track("link"); go();'],
  "and-a-list": ["+", 'e.target.matches("a") && track("link"), go();'],
  "and-or": ["+", 'e.target.matches("a") && track("link") || go();'],
  "and-only": ["-", 'e.target.matches("a") && track("link");'],
  "closest-then-more": ["+", 'const b = e.target.closest("button"); if (b) { go(b.id); } else { open(); }'],
  "not-in-a-button": ["+", 'if (e.target.closest("button")) return; open();'],
  "list-item": ["+", 'const li = e.target.closest("li"); if (!li) return; go(li.id);'],
  "own-tag": ["+", 'const d = e.target.closest("div"); if (!d) return; go(d.id);'],
  before: ["+", 'track("x"); const a = e.target.closest("a"); if (!a) return; go(a.href);'],
  plain: ["+", "open(e.target.id);"],
};
for (const [name, [sign, body]] of Object.entries(DELEGATES)) {
  const t = (file, source) => add(`delegate-${name}-${file}`, `${sign}${CLICK}`, source);
  t("inline.tsx", jsxFile(`<div className="prose" onClick={(e) => { ${body} }} dangerouslySetInnerHTML={{ __html: h }} />`));
  t("named.tsx", component(`  const onClick = (e: React.MouseEvent<HTMLDivElement>) => {\n  ${body.replace(/e\.target\./g, "(e.target as HTMLElement).")}\n  };\n  return <div className="prose" onClick={onClick}>{p.children}</div>;`));
  t("callback.tsx", component(`  const onClick = useCallback(async (e) => {\n  ${body}\n  }, [p]);\n  return <div className="prose" onClick={onClick}>{p.children}</div>;`));
  t("a.vue", `<script setup>\nfunction onClick(e) {\n  ${body}\n}\n</script>\n<template><div class="prose" @click="onClick" v-html="h"></div></template>`);
  t("options.vue", `<script>\nexport default {\n  methods: {\n    onClick(e) {\n  ${body}\n    },\n  },\n};\n</script>\n<template><div class="prose" @click="onClick($event)"><slot /></div></template>`);
  t("a.svelte", `<script>\n  function onClick(e) {\n  ${body}\n  }\n</script>\n<div class="prose" onclick={onClick}>{@html h}</div>`);
  t("a.html", `<div class="prose" onclick="${body.replace(/"/g, "'").replace(/\be\b(?=[.;])/g, "event")}"><p>a</p></div>`);
}
// The same handlers with the control in the element.
for (const [name, sign, body, inner] of [
  ["data", "-", 'const b = e.target.closest("[data-action]"); if (!b) return; go(b.dataset.action);', '<button type="button" data-action="a">a</button>'],
  ["data-on-item", "+", 'const b = e.target.closest("[data-action]"); if (!b) return; go(b.dataset.action);', '<ul><li data-action="a">a</li></ul>'],
  ["data-on-both", "+", 'const b = e.target.closest("[data-action]"); if (!b) return; go(b.dataset.action);', '<button type="button" data-action="a">a</button><span data-action="b">b</span>'],
  ["class", "-", 'if (e.target.closest(".copy")) copy();', '<button type="button" className="copy">a</button>'],
  ["class-of-component", "-", 'if (e.target.closest(".copy")) copy();', '<IconButton className="copy" />'],
  ["class-of-other-component", "+", 'if (e.target.closest(".copy")) copy();', '<Chip className="copy" />'],
  ["selector-in-a-constant", "+", "if (e.target.closest(SELECTOR)) copy();", '<button type="button" className="copy">a</button> text'],
  ["focus", "-", "input.current?.focus();", '<input ref={input} aria-label="a" />'],
  ["focus-component", "-", "input.current.focus();", '<div><TextField ref={input} /></div>'],
  ["focus-card", "+", "card.current?.focus();", '<div ref={card}>a</div>'],
  ["focus-other", "+", "other.current?.focus();", '<input ref={input} aria-label="a" />'],
]) add(`delegate-in-${name}.tsx`, `${sign}${CLICK}`, jsxFile(`<div onClick={(e) => { ${body} }}>${inner}</div>`));
add("delegate-in-focus.vue", `-${CLICK}`, vueFile('<div @click="$refs.input.focus()"><input ref="input" aria-label="a"></div>'));
add("delegate-in-focus.component.html", `-${CLICK}`, inPage('<div (click)="box.focus()"><input #box aria-label="a"></div>'));
add("delegate-in-focus.svelte", `-${CLICK}`, inPage('<div onclick={() => box.focus()}><input bind:this={box} aria-label="a" /></div>'));
const ANCHOR = "a11y-anchor-is-valid";
add("link-child.tsx", `-${ANCHOR} -${LINK}`, jsxFile('<Link href="/a" passHref legacyBehavior><a className="nav">About</a></Link><NextLink href={p.u}><a>b</a></NextLink>'));
add("link-child-no-name.tsx", `-${ANCHOR} +${LINK}`, jsxFile('<Link href="/a"><a className="nav"><i /></a></Link>'));
add("link-child-no-href.tsx", `+${ANCHOR}`, jsxFile("<Link><a>About</a></Link>"));
add("card-child.tsx", `+${ANCHOR}`, jsxFile('<Card href="/a"><a>About</a></Card>'));

// The label is written in another place than the control.
const FIELD = '<input type="text" name="a" />';
for (const [name, sign, source] of [
  ["variable", "-", component(`  const input = ${FIELD};\n  return <label>{input} <span>{p.label}</span></label>;`)],
  ["variable-or-bare", "+", component(`  const input = ${FIELD};\n  return p.label ? <label>{input}{p.label}</label> : input;`)],
  ["variable-condition", "-", component(`  let input = null;\n  if (p.a) input = <div>${FIELD}</div>;\n  return <label>{p.a && input} Name</label>;`)],
  ["variable-in-field", "-", component(`  const input = ${FIELD};\n  return <FormField label="a">{input}</FormField>;`)],
  ["function", "-", component(`  const renderInput = () => ${FIELD};\n  return <label>Name {renderInput()}</label>;`)],
  ["function-block", "-", component(`  function renderInput() {\n    return ${FIELD};\n  }\n  return <label>Name {renderInput()}</label>;`)],
  ["component", "-", `const Box = () => ${FIELD};\nexport const A = () => <label>Name <Box /></label>;`],
  ["variable-beside", "+", component(`  const input = ${FIELD};\n  return <div><label htmlFor="b">Name</label>{input}</div>;`)],
  ["variable-of-other-component", "+", `function A() { const input = ${FIELD}; return <div>{input}</div>; }\nfunction B({ input }) { return <label>{input}</label>; }`],
  ["word-in-label", "+", component(`  const input = ${FIELD};\n  return <div><label htmlFor="b">the input of {p.a}</label>{input}</div>;`)],
  ["component-beside", "+", `const Box = () => ${FIELD};\nexport const A = () => <div><label htmlFor="b">Name</label><Box /></div>;`],
]) add(`label-${name}.tsx`, `${sign}${LABEL}`, source);
add("label-snippet.svelte", `-${LABEL}`, `{#snippet input()}${FIELD}{/snippet}<label>Name {@render input()}</label>`);
add("label-snippet-beside.svelte", `+${LABEL}`, `{#snippet input()}${FIELD}{/snippet}<label for="b">Name</label>{@render input()}`);
const ROW = '<div><label htmlFor={id}>{label}</label>{children}</div>';
for (const [name, sign, source] of [
  ["row", "-", `function Row({ id, label, children }) { return ${ROW}; }\nexport const A = () => <Row id="name" label="Name"><input id="name" type="text" /></Row>;`],
  ["row-expression", "-", `const Row = ({ id, label, children }) => (${ROW});\nexport const A = ({ k }) => <Row id={k} label="Name"><input id={k} type="text" /></Row>;`],
  ["row-props", "-", `const Row = (props) => ${ROW.replace("{id}", "{props.id}")};\nexport const A = () => <><Row id="name" label="Name" /><input id="name" type="text" /></>;`],
  ["row-imported", "-", `import { Row } from "./row";\nexport const A = () => <Row id="name" label="Name"><p><input id="name" type="text" /></p></Row>;`],
  ["row-imported-expression", "-", `import { Row } from "./row";\nexport const A = ({ k }) => <Row inputId={k} label="Name"><input id={k} type="text" /></Row>;`],
  ["row-imported-name", "+", `import { Row } from "./row";\nexport const A = () => <Row name="name" label="Name"><input id="name" type="text" /></Row>;`],
  ["row-imported-other-id", "+", `import { Row } from "./row";\nexport const A = () => <Row id="mail" label="Name"><input id="name" type="text" /></Row>;`],
  ["row-other-id", "+", `function Row({ id, label, children }) { return ${ROW}; }\nexport const A = () => <Row id="name" label="Name"><input id="mail" type="text" /></Row>;`],
  ["row-no-label", "+", `function Row({ id, label, children }) { return <div id={id}>{label}{children}</div>; }\nexport const A = () => <Row id="name" label="Name"><input id="name" type="text" /></Row>;`],
]) add(`label-of-${name}.jsx`, `${sign}${LABEL}`, source);
for (const [name, sign, source] of [
  ["default", "-", 'const Icon = ({ title = "Close" }) => <svg><title>{title}</title></svg>;'],
  ["nullish", "-", 'const Icon = (props) => <svg role="img" aria-label={props.label ?? "Close"} />;'],
  ["or", "-", "const Icon = (props) => <svg role=\"img\" aria-label={props.label || 'Close'} />;"],
  ["empty-default", "+", 'const Icon = ({ title = "" }) => <svg><title>{title}</title></svg>;'],
  ["no-default", "+", "const Icon = ({ title }) => <svg><title>{title}</title></svg>;"],
  ["other-default", "+", 'const Icon = ({ size = "16", title }) => <svg width={size}><title>{title}</title></svg>;'],
]) add(`icon-${name}.jsx`, `${sign}${BUTTON}`, `${source}\nexport const A = () => <button type="button"><Icon /></button>;`);
for (const [name, sign, icon] of [["label", "-", '<Icon name="x" label="Close" />'], ["text", "-", '<XIcon text="Close" />'], ["no-label", "+", '<XIcon name="x" />'], ["empty-label", "+", '<XIcon label="" />']]) add(`icon-prop-${name}.tsx`, `${sign}${BUTTON}`, `import { Icon, XIcon } from "./icons";\nexport const A = () => <button type="button">${icon}</button>;`);

// A helper that writes the `<label for>` beside a control with an id.
const NAMED = '<input id="user_name" type="text" name="a" />';
[
  ["-", "a.html", inPage, "{{ field.label_tag }}"],
  ["-", "b.html", inPage, "{{ form_label(form.name) }}"],
  ["-", "c.html", inPage, "<%= f.label :name %>"],
  ["-", "d.html", inPage, '<%= label_tag "name" %>'],
  ["-", "e.html", inPage, "{!! Form::label('name') !!}"],
  ["-", "f.html", inPage, "@Html.LabelFor(m => m.Name)"],
  ["-", "g.html", inPage, "<?= $form->label($model, 'name') ?>"],
  ["-", "h.html", inPage, '{% include "parts/label.html" with for="user_name" %}'],
  ["-", "a.vue", vueFile, '<slot name="label" />'],
  ["-", "a.svelte", inPage, "{@render label()}"],
  ["-", "a.tsx", jsxFile, "{p.renderLabel()}"],
  ["+", "i.html", inPage, "{{ field.label }}"],
  ["+", "j.html", inPage, "<%= item.label %>"],
  ["+", "b.tsx", jsxFile, "{p.label}"],
  ["+", "k.html", inPage, "{% if label %}<b>a</b>{% endif %}"],
].forEach(([sign, file, wrap, output]) => {
  add(`label-helper-${file}`, `${sign}${LABEL}`, wrap(`<div>${output}${NAMED}</div>`));
  add(`label-helper-after-${file}`, `${sign}${LABEL}`, wrap(`<div><p>${NAMED}</p>${output}</div>`));
  add(`label-helper-of-other-control-${file}`, `+${LABEL}`, wrap(`<div>${output}<input id="b" type="text" aria-label="b" />${NAMED}</div>`));
  add(`label-helper-no-id-${file}`, `+${LABEL}`, wrap(`<div>${output}<input type="text" name="a" /></div>`));
});
// `<label for>` and its control in branches that exclude each other.
for (const [syntax, [ext, when, , wrap, isWords]] of Object.entries(IF)) {
  if (syntax === "jinja-unless") continue; // it writes each element twice
  const forAttr = /sx$/.test(ext) ? "htmlFor" : "for";
  const label = `<label ${forAttr}="q">a</label>`;
  const input = '<input id="q" type="text" />';
  const no = isWords ? "not a" : "!a";
  add(`label-branch-${syntax}-other.${ext}`, `+${LABEL}`, wrap(`${when("a", label)}${when(no, input)}`));
  add(`label-branch-${syntax}-same.${ext}`, `-${LABEL}`, wrap(`${when("a", label)}<hr />${when("a", input)}`));
  add(`label-branch-${syntax}-both.${ext}`, `-${LABEL}`, wrap(`${when("a", label)}${when(no, label)}${when(no, input)}`));
}

// The key is a modifier of the event: `.enter` on a text field is the key test of the IME rule.
const IME = "no-unguarded-ime-keydown";
for (const [file, wrap, attr] of [["a.vue", vueFile, "@keydown.enter"], ["b.vue", vueFile, "v-on:keydown.esc.prevent"], ["a.component.html", inPage, "(keydown.enter)"], ["a.html", inPage, "@keydown.enter.prevent"], ["b.html", inPage, "x-on:keydown.tab"]]) {
  const t = (name, sign, source) => add(`ime-${name}-${file}`, `${sign}${IME}`, wrap(source));
  t("input", "+", `<input type="text" aria-label="a" ${attr}="submit()">`);
  t("textarea", "+", `<textarea aria-label="a" ${attr}="submit(b)"></textarea>`);
  t("editable", "+", `<div contenteditable="true" ${attr}="submit()"></div>`);
  t("guarded", "-", `<input type="text" aria-label="a" ${attr}="$event.isComposing || submit()">`);
  t("event-passed", "-", `<input type="text" aria-label="a" ${attr}="submit($event)">`);
  t("checkbox", "-", `<input type="checkbox" aria-label="a" ${attr}="submit()">`);
  t("button", "-", `<button type="button" ${attr}="submit()">a</button>`);
  t("list", "-", `<div role="listbox" tabindex="0" aria-label="a" ${attr}="submit()"></div>`);
  t("other-key", "-", `<input type="text" aria-label="a" ${attr.replace(/enter|esc|tab/, "down")}="submit()">`);
}
add("ime-ctrl.vue", `-${IME}`, vueFile('<textarea aria-label="a" @keydown.ctrl.enter="submit()"></textarea>'));
add("ime-method.vue", `+${IME}`, `<script setup>\nfunction submit(e) { send(e); }\n</script>\n${vueFile('<input aria-label="a" @keydown.enter="submit">')}`);
add("ime-method-guarded.vue", `-${IME}`, `<script setup>\nfunction submit(e) { if (e.isComposing) return; send(e); }\n</script>\n${vueFile('<input aria-label="a" @keydown.enter="submit">')}`);

// ---- Part 7: exemptions, each on the element that it is for ----
const tsx = (name, expected, body) => add(`exempt-${name}.tsx`, expected, `export function View(p) {\n  ${body}\n}`);
const html = (name, expected, body) => add(`exempt-${name}.html`, expected, body);
const CLICK_KEY = "a11y-click-events-have-key-events";
const FOCUSABLE_HIDDEN = "a11y-aria-hidden-focus";
[
  ["own-keys", '".row"', '<div className="row" tabIndex={0} onKeyDown={p.k}>a</div>'],
  ["button", '".row"', '<button className="row">a</button>'],
  ["value", "'[data-act=\"x\"]'", '<button data-act="x">a</button><span data-act="y">b</span>'],
  ["not", '"a:not(.x)"', '<a href="/">a</a>'],
  ["label", '"label"', '<label><input type="checkbox" /> a</label>'],
  ["html", '".copy-btn"', "<div dangerouslySetInnerHTML={{ __html: p.h }} />"],
].forEach(([name, sel, content]) => tsx(`closest-${name}`, `-${CLICK_KEY}`, `return <div onClick={(e) => { const r = e.target.closest(${sel}); if (r) p.go(r.id); }}>${content}</div>;`));
tsx("closest-row-html", `+${CLICK_KEY}`, 'return <div onClick={(e) => { const r = e.target.closest(".row"); if (r) p.go(r.id); }} dangerouslySetInnerHTML={{ __html: p.h }} />;');
[["getMenuProps()", ""], ["getListboxProps()", ""]].forEach(([call], i) => tsx(`option-props-${i}`, `-${CLICK_KEY}`, `return <ul role="listbox" {...${call}}><li role="option" onClick={p.go}>a</li></ul>;`));
[['id={p.listId}', "{p.listId}"], ['id="q"', "{p.listId}"], ["id={p.listId}", "{p.open ? p.listId : undefined}"]].forEach(([id, target], i) => tsx(`option-list-${i}`, `-${CLICK_KEY}`, `return <div><input aria-label="a" aria-activedescendant={p.a} aria-controls=${target} /><ul role="listbox" ${id}><li role="option" onClick={p.go}>a</li></ul></div>;`));
[
  ["value", "return <label>{caption}{input}</label>;"],
  ["named-in-text", 'return <div><p>Use this input to search</p><Foo kind="input" /><label>Name {input}</label></div>;'],
  ["key", "const m = { input: 1 }; return <label>Name {input}</label>;"],
  ["after-hidden", 'return <label><input type="hidden" name="b" />{input}</label>;'],
].forEach(([name, body]) => tsx(`label-${name}`, `-${LABEL}`, `const caption = <span>{p.t}</span>; const input = <input name="a" />; ${body}`));
add("exempt-label-snippets.svelte", `-${LABEL}`, '{#snippet cap()}<b>N</b>{/snippet}{#snippet box()}<input type="text">{/snippet}<p>the box here</p><label>{@render cap()}{@render box()}</label>');
add("exempt-label-components.tsx", `-${LABEL}`, "const Caption = ({ children }) => <span>{children}</span>;\nconst Control = () => <input name=\"a\" />;\nexport const View = (p) => <label><Caption>{p.t}</Caption><Control /></label>;");
tsx("label-render", `-${LABEL}`, 'const renderLabel = () => { return <Label htmlFor="a">x</Label>; };\n  return <div>{renderLabel()}<input id="a" /></div>;');
// The label of JSX whose expressions are only texts.
['{p.required && "*"}', "{`${p.a} b`}", "{1}"].forEach((text, i) => tsx(`label-only-text-${i}`, `+${LABEL}`, `return <label>Name ${text}</label>;`));
// A value and what stands in for it: `form ?? <p/>`.
[
  ["nullish", "return form ?? <p id=\"a\">y</p>;"],
  ["or", 'return <div>{form || <p id="a">y</p>}</div>;'],
  ["ternary", 'return <div>{form ? form : <p id="a">y</p>}</div>;'],
].forEach(([name, body]) => tsx(`value-${name}`, `-${ID}`, `const form = p.a ? <p id="a">x</p> : null; ${body}`));
[
  ["beside", 'return <div>{form}<p id="a">y</p></div>;'],
  ["and", 'return <div>{form}{form && <p id="a">y</p>}</div>;'],
].forEach(([name, body]) => tsx(`value-${name}`, `+${ID}`, `const form = p.a ? <p id="a">x</p> : null; ${body}`));
tsx("value-label-in-other-arm", `+${LABEL}`, 'const form = p.a ? <div><label htmlFor="a">x</label></div> : null; return form ?? <div><input id="a" type="text" /></div>;');
['{% render_field form.name class="x" %}', '<%= check_box_tag "a" %> a', "<?= form_input('a') ?>", "<?= form_upload('a') ?>", "@Html.TextBoxFor(m => m.Name) Name", "@Html.EditorFor(m => m.Name) Name", "<%= f.check_box :a %>", "{{ form_widget(form.a) }} a", "{!! Form::checkbox('a', 1) !!} a", "{{ Form::text('a') }} a"].forEach((out, i) => html(`label-control-${i}`, `-${LABEL}`, `<label>${out}</label>`));
["{{ form.name }} A", '{{ field|add_class:"x" }}', "{{ option.tag }} {{ option.label }}", "<%= f.label :a %>", "<%= f.text_field(:a).size %>", "{% render_fields a %}", "@Html.DisplayFor(m => m.Name)"].forEach((out, i) => html(`label-no-control-${i}`, `+${LABEL}`, `<label>${out}</label>`));
// Several statements in one tag: X and Y exclude each other.
[
  "<?php foo(); if ($a): ?>X<?php else: ?>Y<?php endif; ?>",
  "<?php if ($a) { ?>X<?php foo(); } else { bar(); ?>Y<?php } baz(); ?>",
  "<?php if ($a): ?>X<?php endif; if (!$a): ?>Y<?php endif; ?>",
  "<?php switch ($t): case 1: ?>X<?php break; case 2: ?>Y<?php break; endswitch; ?>",
  "<?php foreach ($l as $i): ?><p>-</p><?php $n++; endforeach; if ($u): ?>X<?php else: ?>Y<?php endif; ?>",
  "<?php if ($a): foreach ($l as $i): ?>X<?php endforeach; else: ?>Y<?php endif; ?>",
  "<?php do_action(\"x\"); if ($a): ?>X<?php return; endif; ?><?php if (!$a) { ?>Y<?php } ?>",
  "<?php IF ($a): ?>X<?php ELSE: ?>Y<?php ENDIF; ?>",
  "<% n = 1; if a %>X<% n = 2 %><% else %>Y<% end %>",
  "<% foo(); if (a) { %>X<% bar(); } else { baz(); %>Y<% } %>",
  '{{#section "content"}}{{#if user}}X{{else}}Y{{/if}}{{/section}}',
].forEach((code, i) => html(`statements-${i}`, `-${ID}`, code.replace("X", '<p id="r">1</p>').replace("Y", '<p id="r">2</p>')));
// The tags of a template: -: X and Y are never there together, +: they can be.
[
  ["-", "<% if (a) { %>X<% } else foo(); %><% if (!a) { %>Y<% } %>"],
  ["+", "<% if (a) { %>.<% } else foo(); %>XY"],
  ["+", "<% if (b) { if (a) { %>.<% } else foo(); %>X<% } %>Y"],
  ["-", "<% if (b) { if (a) { %>.<% } else foo(); %>X<% } else { %>Y<% } %>"],
  ["-", "<?php if ($b) { if ($a) { ?>.<?php } else foo(); ?>X<?php } else { ?>Y<?php } ?>"],
  ["+", "<% unless a %>X<% end %><% x = if a then 1 else 2 end %>Y"],
  ["-", "<% if b %><% x = if a then 1 else 2 end %>X<% else %>Y<% end %>"],
  ["-", "<% if b %><% x = case a when 1 then 2 else 3 end %>X<% else %>Y<% end %>"],
  ["-", "<% if b %><% def foo(a) %>.<% end %>X<% else %>Y<% end %>"],
  ["-", "<% if b %><% def foo(a)\n a + 1\n end %>X<% else %>Y<% end %>"],
  ["-", "<% if b %><% x = begin %>.<% end %>X<% else %>Y<% end %>"],
  ["-", "<% if b %><% case foo(:a) %><% when 1 %>.<% end %>X<% else %>Y<% end %>"],
  ["-", "<% if b %><% case x ? :a : :b %><% when 1 %>.<% end %>X<% else %>Y<% end %>"],
  ["-", "<% switch(t){case 1:foo(); %>X<% break;case 2:bar(); %>Y<% } %>"],
  ["-", "<?php switch($t){case 1:foo(); ?>X<?php break;case 2:bar(); ?>Y<?php } ?>"],
  ["-", "<% if b %><% l.each do |a| puts a end %>X<% else %>Y<% end %>"],
  ["-", "<% if b %><% l.each do |a| x << a if a end %>X<% else %>Y<% end %>"],
  ["+", "<% unless a %>X<% end %><% if a then b else c end %>Y"],
  ["-", '<% if b %><%= l.map do |i| %>.<% end.join(", ") %>X<% else %>Y<% end %>'],
  ["-", "<% if b %><% x = case a when 1 then 2 else 3 end\n y = 1 %>X<% else %>Y<% end %>"],
  ["-", "{% switch a %}{% case 1 %}X{% default %}Y{% endswitch %}"],
  ["-", "{% switch a %}{% case 1 %}X{% case 2 %}Y{% endswitch %}"],
  ["-", "{% ifequal a b %}X{% else %}Y{% endifequal %}"],
  ["-", "{% ifequal a b %}X{% endifequal %}{% ifnotequal a b %}Y{% endifnotequal %}"],
  ["-", "{% ifequal a b %}X{% endifequal %}{% if a != b %}Y{% endif %}"],
  ["+", "{% ifequal a b %}X{% endifequal %}{% ifequal a b %}Y{% endifequal %}"],
  ["-", "{% ifchanged %}X{% else %}Y{% endifchanged %}"],
  ["-", "{% with a=1 %}{% if a %}X{% else %}Y{% endif %}{% endwith %}"],
  ["+", "{% with a=1 %}{% if a %}X{% endif %}{% endwith %}{% if not a %}Y{% endif %}"],
  ["+", "{% if a %}X{% endif %}{% with a=b %}{% if not a %}Y{% endif %}{% endwith %}"],
  ["-", "{{#switch a}}{{#case 1}}X{{/case}}{{#case 2}}Y{{/case}}{{/switch}}"],
  ["-", "{{#switch a}}{{#case 1}}X{{/case}}{{#default}}Y{{/default}}{{/switch}}"],
  ["-", "{{if(.A)}}X{{else}}Y{{end}}"],
  ["-", "{% if not l %}X{% endif %}{% for i in l %}Y{% endfor %}"],
  ["-", "{{ if not .L }}X{{ end }}{{ range .L }}Y{{ end }}"],
  ["-", "{{ if not .L }}X{{ end }}{{ range $i, $x := .L }}Y{{ end }}"],
  ["-", "{{#unless l}}X{{/unless}}{{#each l}}Y{{/each}}"],
  ["+", "<% switch (t) { case 1: %>X<% case 2: %>Y<% } %>"],
  ["+", "<?php switch ($t): case 1: ?>X<?php foo(); case 2: ?>Y<?php endswitch; ?>"],
  ["-", "<?php switch ($t): case 1: case 2: ?>X<?php break; case 3: case 4: ?>Y<?php endswitch; ?>"],
  ["+", "<?php switch ($t): case 1: ?>X<?php if ($a) { break; } case 2: ?>Y<?php endswitch; ?>"],
  ["+", "<?php switch ($t): case 1: ?>X<?php foreach ($l as $i) { ?>.<?php break; } case 2: ?>Y<?php endswitch; ?>"],
  ["+", "<% switch (t) { case 1: %>X<% // break\n case 2: %>Y<% } %>"],
  ["+", '{{#*inline "a"}}.{{/inline}}{{#if a}}X{{/if}}Y'],
  ["-", '{{#if a}}{{#*inline "a"}}.{{/inline}}X{{else}}Y{{/if}}'],
  ["-", "{% if a %}X{% else %}Y{% end %}"],
  ["+", "{% if a %}.{% end %}XY"],
  ["+", "{% for i in l if i.x %}X{% endfor %}{% for i in l if not i.x %}Y{% endfor %}"],
  ["+", "{% for i in l.a %}X{% endfor %}{% if not l.b %}Y{% endif %}"],
  ["-", "{% for i in a %}{% for a in a.b %}{% if a %}X{% endif %}{% endfor %}{% endfor %}{% if not a %}Y{% endif %}"],
  ["+", "{% with a as b %}{% if b %}X{% endif %}{% endwith %}{% if not b %}Y{% endif %}"],
  ["-", "{% with a=1 %}{% if b %}X{% endif %}{% endwith %}{% if not b %}Y{% endif %}"],
  ["+", "{% with {a: 1} %}{% if a %}X{% endif %}{% endwith %}{% if not a %}Y{% endif %}"],
  ["+", "{% with ctx %}{% if a %}X{% endif %}{% endwith %}{% if not a %}Y{% endif %}"],
  ["-", "{{ with .P }}{{ if $.A }}X{{ end }}{{ end }}{{ if not $.A }}Y{{ end }}"],
  ["+", "{% ifequal a b %}X{% endifequal %}{% ifequal a c %}Y{% endifequal %}"],
  ["+", "{{#default}}X{{/default}}Y"],
  ["-", "{% if a %}{{ start }} - {{ end }}X{% else %}Y{% endif %}"],
  ["-", "{% for i in l %}{% if b %}X{% endif %}{% endfor %}{% if not b %}Y{% endif %}"],
].forEach(([sign, code], i) => html(`tags-${i}`, `${sign}${ID}`, code.replace("X", '<p id="r">1</p>').replace("Y", '<p id="r">2</p>')));
// A condition in a loop that gives it no name is the one outside.
add("loop-and-outside.vue", `-${ID}`, '<template><div><div v-for="i in l" :key="i"><p v-if="b" id="r">1</p></div><p v-if="!b" id="r">2</p></div></template>');
add("loop-and-outside-name.vue", `+${ID}`, '<template><div><div v-for="b in l" :key="b"><p v-if="b" id="r">1</p></div><p v-if="!b" id="r">2</p></div></template>');
add("loop-and-outside.svelte", `-${ID}`, '{#each l as i}{#if b}<p id="r">1</p>{/if}{/each}{#if !b}<p id="r">2</p>{/if}');
add("loop-and-outside-name.svelte", `+${ID}`, '{#each l as b}{#if b}<p id="r">1</p>{/if}{/each}{#if !b}<p id="r">2</p>{/if}');
html("panel-anchor", "-a11y", '<a href="#usage">Usage</a><main><h1>T</h1><h2><a id="usage" class="anchor" aria-hidden="true" tabindex="-1" href="#usage"><span></span></a>Usage</h2></main>');
html("panel-opened", `+${BUTTON} -${ALT}`, '<button aria-controls="p">m</button><div id="p" aria-hidden="true"><i aria-hidden="true"><img src="a"></i><button><i></i></button></div>');
html("dialog-plain", `-${FOCUSABLE_HIDDEN}`, '<div x-data="{}"><div role="dialog" class="modal {{ size }}" aria-hidden="true"><button>x</button></div></div>');
tsx("dialog-plain", `-${FOCUSABLE_HIDDEN}`, 'return <div className="modal fade" ref={p.r} aria-hidden="true" tabIndex={-1}><button>x</button></div>;');
html("knockout-names", "-a11y", "<img data-bind=\"attr: { src: url, alt: t }\"><button data-bind=\"attr: { 'aria-label': t }\"><i></i></button><button data-bind=\"text: t\"></button><img data-bind=\"attr: a\">");
['hx-get="/x" hx-trigger="load"', 'data-hx-get="/x" data-hx-trigger="load delay:1s"', 'data-i18n-title="x"', 'data-i18n="x"', 'x-bind="{ \':aria-label\': go }"'].forEach((attrs, i) => html(`button-filled-${i}`, `-${BUTTON}`, `<button ${attrs}><i class="x"></i></button>`));
["{{ body|safe }}", "{{ x|date|safe }}", "{{ grid }}", "{{ account }}", "{{ count ? a : b }}", "<%= post.body %>", "{!! $post->date !!}", "By {{{ author }}}", "By <%- a %>", "@Model.Body", "{{ date_widget }}", "<%= date_select(:a) %>", "<?php foo(); ?>", "@if($a) {{ $body }} @endif", "@if($a)\n{{ $body }}\n@endif", "@if($a) {!! $body !!} @endif", "{{ body }}&nbsp;", "{if $a} {{ body }} {/if}"].forEach((out, i) => html(`heading-output-${i}`, `+${HEADING}`, `<main><h1>a</h1><div>${out}</div><h3>x</h3></main>`));
["<%= csrf_meta_tags %><%= yield :head %>", "<c:if test='a'><jsp:include page='a.jsp' /></c:if>", "<partial name='_Head' />"].forEach((out, i) => html(`title-include-${i}`, `-${TITLE}`, page("<main>x</main>", out)));
["@vite('a')\n@inertiaHead", "{{ seo }}", "<%= title_tag %>", "<c:if test='a'><link rel='a'></c:if>", '<style>{% include "a.css" %}</style>'].forEach((out, i) => html(`title-output-${i}`, `+${TITLE}`, page("<main>x</main>", out)));
['cardTitle={p.t}', 'titleText="x"', "header={<b>a</b>}", 'heading="A"'].forEach((prop, i) => tsx(`heading-prop-${i}`, `-${HEADING}`, `return <main><h1>a</h1><Card ${prop}><h3>b</h3></Card></main>;`));
[["{!p.open ? null : IT}", "-"], ["{p.open && IT}", "-"], ["{!p.open && IT}", "+"], ["{p.open ? null : IT}", "+"]].forEach(([wrap, sign], i) => tsx(`autofocus-${i}`, `${sign}a11y-no-autofocus`, `return <div>${wrap.replace("IT", '<input aria-label="x" autoFocus />')}</div>;`));

// ---- Part 8: what the rules take as given, one case for each form (docs/concepts.md); a11y-boundary.mjs has what is next to them ----
["{% include 'a' %}", "{%- include 'a' with a=b only -%}", "{% extends 'a' %}", "{% block a %}{% endblock %}", "{% embed 'a' %}{% endembed %}", "{% render 'a', b: c %}", "{% partial a %}", "{% component 'a' %}{% endcomponent %}", "{% slot a %}{% endslot %}", "{% section 'a' %}", "{{ include('a', {b: c(1)}) }}", "{{ block('a')|raw }}", "{{ component('a') }}", "{{ render(controller('a')) }}", "{{> a}}", "{{#> a b=c}}x{{/a}}", '{{ template "a" . }}', '{{- block "a" .B -}}{{ end }}', '{{ partial "a" (dict "b" .) }}', "{{yield}}", "{{outlet}}", "{{ $slot }}", "<%= render 'a', b: c %>", "<%= render(A.new) do %><% end %>", "<%= render @posts %>", "<%= yield %>", "<%= yield :a %>", "<%= yield(:a) if a %>", "<%= content_for :a %>", "<%= partial 'a' %>", "<%- include('a', { b: c }) %>", "<%- await include('a') -%>", '<%@ include file="a.jsp" %>', "<?php include 'a.php'; ?>", "<?php if ($a): require_once __DIR__ . '/a.php'; endif; ?>", "<?php get_header(); ?>", "<?php get_template_part('a', 'b'); ?>", "<?= $this->render('a', [$b]) ?>", "@include('a', ['b' => 1])", "@includeWhen($a, 'b')", "@@include('a.html')", "@yield('a')", "@extends('a')", "@component('a')", "@livewire('a')", "@RenderBody()", '@RenderSection("a", false)', '@await RenderSectionAsync("a")', '@Html.Partial("a")', '@await Html.PartialAsync("a")', '@await Component.InvokeAsync("a")', '<partial name="a" />', "<vc:a></vc:a>", "{include file='a.tpl'}", "{block name=a}{/block}", '<#include "a.ftl">', "<#nested>", '<jsp:include page="a.jsp" />', '<c:import url="a" />', '<tiles:insertAttribute name="a" />'].forEach((out, i) => {
  html(`include-${i}-heading`, `-${HEADING}`, `<main><h1>a</h1>${out}<h4>b</h4></main>`);
  html(`include-${i}-title`, `-${TITLE}`, page("<main>x</main>", out));
  html(`include-${i}-table`, "-a11y-table-headers", `<table>${out}<tr><td>1</td><td>2</td></tr></table>`);
});
["<c:out value='a' />", "<fmt:message key='a' />", "<c:if test='a'><i></i></c:if>", "<div {{ attrs }}></div>", '<div role="{{ r }}"></div>', '<div v-html="a"></div>', "<!--#exec cmd='a' -->"].forEach((out, i) => html(`no-include-${i}`, `+${HEADING}`, `<main><h1>a</h1>${out}<h4>b</h4></main>`));
html("no-include-video", `+${CAPTION}`, "<video controls src='a.mp4'><c:if test='a'><p>x</p></c:if><fmt:message key='a' /></video>");
html("include-video", `-${CAPTION}`, "<video controls src='a.mp4'><jsp:include page='a.jsp' /></video>");
["{children}", "{p.children}", "{slots.head}", "{slots.head?.(1)}", "{this.renderHead({ a: f(1) })}", "<Head />"].forEach((out, i) => tsx(`slot-${i}`, `-${HEADING}`, `return <main><h1>a</h1>${out}<h4>b</h4></main>;`));
["{children.length}", "{p.children && 1}", "{slotted}", "{slot === 1}", "{renderPrice() + 1}", "{head}"].forEach((out, i) => tsx(`no-slot-${i}`, `+${HEADING}`, `return <main><h1>a</h1>${out}<h4>b</h4></main>;`));

// The click of a delegated control: every form of the grammar, and what it does not accept.
const inRow = (handler, before = "") => `${before}export const Row = (p) => <div className="card" onClick={${handler}}><span>{p.name}</span><button type="button" onClick={p.remove}>x</button></div>;`;
[
  '(e) => { if (e.target.closest("button") !== null) open(); }',
  '(e) => { if (e.target.closest("button") === null) return; go(); }',
  '(e) => { if (!e.target.closest("button")) return; go(); }',
  '(e) => { const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button"); if (!b) return; go(b); }',
  '(e) => { const b = e.target.closest("button"); if (!b || b.disabled) return; go(b); }',
  '(e) => { const b = e.target.closest("button"); if (b) go(b); }',
  '(e) => e.target.matches("button") && go()',
  '(e) => e.target.tagName === "BUTTON" && go()',
  '(e) => { if (e.target.tagName !== "BUTTON") return; go(); }',
  '(e) => { const { target } = e; if (!target.closest("button")) return; go(); }',
  '({ target }) => { if (!target.closest("button")) { return; } go(); }',
  '(e) => { e.preventDefault(); const t = e.target as HTMLElement; const b = t.closest("button"); if (b === null) return; go(); }',
  '(e) => { if (e.target.closest("button") && a) { go(); } }',
  '(e) => { const b: HTMLElement | null = (e.target as Element).closest("button") as HTMLElement; if (b == null) return; go(); }',
  '(e) => { if (e.target.closest("button") != undefined) go(); }',
  '(e) => { const { target: t } = e; if (!t.matches("button")) return; go(); }',
].forEach((handler, i) => add(`delegate-${i}.tsx`, `-${CLICK}`, inRow(handler)));
[
  '(e) => { if (e.target.closest("button") === null) open(); }',
  '(e) => { const b = e.target.closest("button"); if (b === null) go() }',
  '(e) => { const b = e.target.closest("button"); if (null === b) go() }',
  '(e) => { const o = e.target.closest("button") === null; if (o) go() }',
  '(e) => e.target.closest("button") === null && go()',
  '(e) => { if (!(e.target.closest("button"))) go() }',
  '(e) => { if (Boolean(e.target.closest("button")) === false) go() }',
  '(e) => { if (e.target.matches("button") === false) go() }',
  '(e) => { if (!!e.target.closest("button")) return; go() }',
  '(e) => { const id = e.target.closest("button")?.dataset.id; if (id !== "x") go() }',
  '(e) => { const a = e.target.closest("button") ?? e.currentTarget; if (!a) return; go(a) }',
  '(e) => { const a = e.target.closest("button") || e.currentTarget; if (!a) return; go(a) }',
  '(e) => { if (e.target.closest("button")) return; go(); }',
  '(e) => { if (!e.target.closest("button") && a) return; go(); }',
  '(e) => { if (e.target.closest("button") || a) go(); }',
  '(e) => { if (e.target.closest("button")) a(); else go(); }',
  '(e) => { if (e.target.closest("button")) a(); go(); }',
  '(e) => { e.target.closest("button") && a(); go(); }',
  '(e) => { e.target.closest("button") && a()\n go(); }',
  '(e) => e.target.closest("button") ? 0 : go()',
  '(e) => { e.target.closest("button") && a(), go() }',
  '(e) => { if (go() || !e.target.closest("button")) return; }',
  '(e) => { go(); if (!e.target.closest("button")) return; }',
  '(e) => { if (!e.target.closest("div")) return; go(); }',
  '(e) => { if (!e.target.closest("button").disabled) return; go(); }',
  '(e) => { if (e.target.tagName !== "BUTTON") go(); }',
  '(e) => { if (!e.target.tagName === "BUTTON") return; go(); }',
  '(e) => { if (!e.target.closest("button")) return a && go(); }',
  '(e) => { if (e.target.closest("button") == a) go(); }',
  '(e) => { if (!e.currentTarget.closest("button")) return; go(); }',
  '(e) => { if (e.target.closest("button") !== null) return; go(); }',
  '(e) => { if (!e.target.closest("button") !== null) go(); }',
  '(e) => { const b = e.target.closest("button"); const c = go(); if (!b) return; }',
  '(e) => { if (e.target.matches("button") !== null) go(); }',
].forEach((handler, i) => add(`no-delegate-${i}.tsx`, `+${CLICK}`, inRow(handler)));
["const on: MouseEventHandler<HTMLDivElement> = (e) =>", "const on: React.MouseEventHandler = async (e: React.MouseEvent<HTMLDivElement>) =>", "function on(e) "].forEach((head, i) => {
  add(`delegate-named-${i}.tsx`, `-${CLICK}`, inRow("on", `${head} { if (!e.target.closest("button")) return; go(); };\n`));
  add(`no-delegate-named-${i}.tsx`, `+${CLICK}`, inRow("on", `${head} { if (e.target.closest("button")) return; go(); };\n`));
});
add("no-delegate-around.tsx", `+${CLICK}`, 'export const Row = () => <label className="x"><div onClick={(e) => { if (!e.target.closest("label")) return; go(); }}><b>a</b></div></label>;');

// What stands between two branches, and what a loop is: + is a duplicate id.
{
  const X = '<p id="r">1</p>';
  const Y = '<p id="r">2</p>';
  const php = (m, c = "$a") => `<?php if (${c}): ?>${X}<?php endif; ?>\n${m}\n<?php if (!${c}): ?>${Y}<?php endif; ?>`;
  const erb = (m) => `<% if a %>${X}<% end %>\n${m}\n<% unless a %>${Y}<% end %>`;
  const ejs = (m) => `<% if (a) { %>${X}<% } %>\n${m}\n<% if (!a) { %>${Y}<% } %>`;
  const jin = (m) => `{% if a %}${X}{% endif %}\n${m}\n{% if not a %}${Y}{% endif %}`;
  const hb = (m) => `{{#if a}}${X}{{/if}}\n${m}\n{{#unless a}}${Y}{{/unless}}`;
  const go = (m) => `{{ if $a }}${X}{{ end }}\n${m}\n{{ if not $a }}${Y}{{ end }}`;
  const sm = (m) => `{if $a}${X}{/if}\n${m}\n{if !$a}${Y}{/if}`;
  const ftl = (m) => `<#if a>${X}</#if>\n${m}\n<#if !a>${Y}</#if>`;
  const bl = (m) => `@if($a)\n${X}\n@endif\n${m}\n@if(!$a)\n${Y}\n@endif`;
  const loop = (o, c) => `${o}<% if u.admin? %>${X}<% else %>${Y}<% end %>${c}`;
  [
    ...["", "<?= $b ?>", "<?= $a ?>", "<?= $a->name ?>", "<?php $b = 1; ?>", "<?php foreach ($l as $i): ?><i></i><?php endforeach; ?>", "<?php foreach ($a as $i): ?><i></i><?php endforeach; ?>", "<?php if ($a): ?>x<?php endif; ?>", "<?php if (count($a) > 0) { ?>x<?php } ?>", "<?= $a ? 'x' : 'y' ?>", "<?php foo($b); ?>", "<?php $b['a'] = 1; ?>", "<?php $b = $a; ?>", "<?php foo($a); ?>", "<?php $a->next(); ?>", "<?= array_shift($a) ?>", "<?php foreach ($l as $a): ?><i></i><?php endforeach; ?>", "<?php foreach ($l as $k => $a) { ?><i></i><?php } ?>", "<?php $b = &$a; ?>", "<?php\nfoo(\n $a\n);\n?>"].map((m) => [false, php(m)]),
    ...["<?php $a = 1; ?>", "<?php $a++; ?>", "<?php ++$a; ?>", "<?php $a += 1; ?>", "<?php $a .= 'x'; ?>", "<?php $a[] = 1; ?>", "<?php $a['x'] = 1; ?>", "<?php $a->b = 1; ?>", "<?php [$a, $b] = $c; ?>", "<?php list($a) = $c; ?>", "<?php if ($x) $a = 1; ?>", "<?php if ($x): $a = 1; endif; ?>", "<?php while ($a = next()) { ?><i></i><?php } ?>", "<?php $a ??= 1; ?>", "<?php unset($a); ?>"].map((m) => [true, php(m)]),
    [true, `<?php if ($a): ?>${X}<?php endif; ?>\n<?php\n$a = f();\nif (!$a): ?>${Y}<?php endif ?>`],
    [true, `<?php if ($n == 1): ?>${X}<?php endif; $n++; if ($n == 2): ?>${Y}<?php endif ?>`],
    [true, `<?php if ($n == 1): ?>${X}<?php endif; $n += 1; ?><?php if ($n == 2): ?>${Y}<?php endif ?>`],
    [false, `<?php if ($n == 1): ?>${X}<?php endif; if ($n == 2): ?>${Y}<?php endif ?>`],
    ...["", "<%= a %>", "<%= b.name %>", "<% b.each do |i| %><i></i><% end %>", "<% if a %>x<% end %>", "<% a << 1 %>", "<% a.shift %>", "<%= a.shift %>", "<% foo a %>"].map((m) => [false, erb(m)]),
    ...["<% a = nil %>", "<% a ||= 1 %>", "<% a += 1 %>", "<% a, b = 1, 2 %>", "<% b, a = 1, 2 %>"].map((m) => [true, erb(m)]),
    [true, `<% if a %>${X}<% end; a = nil; unless a %>${Y}<% end %>`],
    [true, `@if (a) { ${X} }\n@{ a = f(new { b = 1 }); }\n@if (!a) { ${Y} }`],
    ...["", "<%= a %>", "<%= a.b %>", "<% b.forEach((i) => { %><i></i><% }) %>", "<% foo(a) %>", "<% a.pop() %>", "<%= a.pop() %>"].map((m) => [false, ejs(m)]),
    ...["<% a = false %>", "<% a++ %>", "<% i = 0; a -= 1; %>", "<% ({ a } = b) %>", "<% let { a } = b; %>"].map((m) => [true, ejs(m)]),
    [true, `<% if (a) { %>${X}<% } %><% a = false; if (!a) { %>${Y}<% } %>`],
    ...["", "{{ a }}", "{{ a.b }}", "{{ a|date }}", "{% for i in a %}<i></i>{% endfor %}", "{% if a.b %}x{% endif %}", "{% url 'x' b %}", "{% do a.append(1) %}", "{{ a.pop() }}", "{% foo a %}"].map((m) => [false, jin(m)]),
    ...["{% set a = 1 %}", "{% assign a = 1 %}", "{% capture a %}x{% endcapture %}", "{% foo as a %}", "{% set a, b = c %}"].map((m) => [true, jin(m)]),
    ...["", "{{a}}", "{{foo b}}", "{{a.b}}"].map((m) => [false, hb(m)]),
    ...["", "{{ $a }}", "{{ $b := 1 }}", "{{ range $i := .L }}<i></i>{{ end }}"].map((m) => [false, go(m)]),
    ...["{{ $a = 1 }}", "{{- $a = 1 }}"].map((m) => [true, go(m)]),
    ...["", "{$b = 1}", "{$a}", "{foreach $a as $b}<i></i>{/foreach}"].map((m) => [false, sm(m)]),
    ...["{$a = 1}", "{assign var='a' value=1}", "{assign var=a value=1}", "{$a++}", "{assign 'a' 1}"].map((m) => [true, sm(m)]),
    ...["", "<#list a as b><i></i></#list>", "<#assign b = a>", "<@foo a/>"].map((m) => [false, ftl(m)]),
    ...["<#assign a = 1>", "<#local a = 1>"].map((m) => [true, ftl(m)]),
    ...["", "{{ $a }}", "{{ $b }}", "{{ $a->name }}"].map((m) => [false, bl(m)]),
    ...["{{ $a = 1 }}", "@php $a = 1; @endphp", "@php($a = 1)", "@php\n$a++;\n@endphp"].map((m) => [true, bl(m)]),
    ...["@users.find_each do |u|", "@users.find_in_batches do |u|", "@l.in_groups_of(3) do |u|", "@l.reverse_each do |u|", "f.fields_for :a do |u|", "f.simple_fields_for :a do |u|", "@l.anything do |u|", "@l.each do |u|"].map((o) => [true, loop(`<% ${o} %>`,"<% end %>")]),
    [true, loop(`<%= collection_check_boxes(:a) do |u| %>`,"<% end %>")],
    ...["form_with(model: a) do |u|", "form_for a do |u|", "simple_form_for a do |u|", "content_tag :div do"].map((o) => [false, loop(`<%= ${o} %>`,"<% end %>")]),
    ...["array_map(function ($u) {", "array_walk($l, function ($u) {", "$l->each(function ($u) {"].map((o) => [true, `<?php ${o} ?><?php if ($u) { ?>${X}<?php } else { ?>${Y}<?php } ?><?php }, $l); ?>`]),
    [true, `<?php foreach ($l as $u) if ($u) { ?>${X}<?php } else { ?>${Y}<?php } ?>`],
    [false, `<?php foreach ($l as $u) f($u); if ($v) { ?>${X}<?php } else { ?>${Y}<?php } ?>`],
    ...["#each-in l as |k v|", "#list l", "#x as |u|", "#each l"].map((o) => [true, `{{${o}}}{{#if u}}${X}{{else}}${Y}{{/if}}{{/${o.slice(1).split(" ")[0]}}}`]),
    [false, `{{#if l}}{{#if u}}${X}{{else}}${Y}{{/if}}{{/if}}`],
    [false, `{{#with l as |u|}}{{#if u}}${X}{{else}}${Y}{{/if}}{{/with}}`],
  ].forEach(([isDuplicate, source], i) => html(`between-${i}`, `${isDuplicate ? "+" : "-"}${ID}`, source));
}

// A closed dialog takes no part in the headings and landmarks of the page; its controls are judged.
for (const [name, dialog] of [["modal", 'class="modal fade" id="m" aria-hidden="true"'], ["role", 'role="dialog" aria-hidden="true"']]) {
  html(`dialog-${name}`, `-${HEADING} -${NAV} +${BUTTON}`, `<main><h1>a</h1><nav>x</nav><div ${dialog}><h4>b</h4><nav>y</nav><button><i></i></button></div><h2>c</h2></main>`);
  html(`dialog-${name}-after`, `+${HEADING}`, `<main><h1>a</h1><div ${dialog}><h2>b</h2></div><h3>c</h3></main>`);
}
tsx("dialog-modal", `-${HEADING}`, 'return <main><h1>a</h1><div className="modal fade" aria-hidden="true"><h5 className="modal-title">b</h5></div></main>;');

// An attribute that fills an element brings only what can come into that element, and only when it has a value and needs no click.
[
  [HEADERS, `<table><tbody>${ROWS}<tr hx-get="/a" hx-trigger="load"><td>x</td></tr></tbody></table>`],
  [HEADERS, `<table>${ROWS}<tr hx-get="/a" hx-trigger="load"><td>x</td></tr></table>`],
  [HEADERS, `<table><tfoot><tr x-html="a"></tr></tfoot><tbody>${ROWS}</tbody></table>`],
  [HEADERS, `<table><tr><td><!--#include virtual="a.html" --></td><td>2</td></tr></table>`],
  ...["click, keyup[key=='l'] from:body", "revealed", "every 2s", "intersect once", "load, every 2s", "load from:body", "sse:a"].map((on) => [BUTTON, `<button hx-get="/a" hx-trigger="${on}"><i class="x"></i></button>`]),
  [BUTTON, '<button hx-post="/a" hx-trigger="load"><i class="x"></i></button>'],
  [HEADING, '<main><h1>a</h1><table><tr hx-get="/a" hx-trigger="load"></tr></table><h4>b</h4></main>'],
  ...['data-src="a.html"', 'data-include="a.html"', 'include="a.html"', 'data-url="a.php"', 'th:replace=""', "ng-include", 'layout:replace="a"'].map((a) => [HEADING, `<main><h1>a</h1><div ${a}></div><h4>b</h4></main>`]),
].forEach(([rule, source], i) => html(`no-fill-${i}`, `+${rule}`, source));
html("fill-first-row", `-${HEADERS}`, `<table><tr hx-get="/a" hx-trigger="load"></tr>${ROWS}</table>`);
// Lit: a slot or a render function by its name; every other value can be a text.
["${this.renderHead()}", "${children}", "${this.slots.head}"].forEach((out, i) => {
  add(`lit-slot-${i}.ts`, `-${HEADING} -${CAPTION} -${ROLE_IMG}`, litFile(`<h1>a</h1>${out}<h4>b</h4><video controls src="a.mp4">${out}</video><svg role="img">${out}</svg>`));
});
["${this.head}", "${this.price()}", "${this.renderHead().length}"].forEach((out, i) => add(`lit-value-${i}.ts`, `+${HEADING} +${CAPTION} +${ROLE_IMG}`, litFile(`<h1>a</h1>${out}<h4>b</h4><video controls src="a.mp4">${out}</video><svg role="img">${out}</svg>`)));
// A label names a control when the two ids are one text; in a component also when they can be one id.
[
  ["-", "html", '<label for="E-{{ s.id }}">E</label><input type="email" id="E-{{s.id}}">'],
  ["+", "html", '<label for="E-{{ s.id }}">E</label><input type="email" id="E-{{ s.id }}"><input type="text" id="N-{{ s.id }}">'],
  ["+", "html", '<label for="<?= $a ?>">E</label><input type="text" id="<?= $b ?>">'],
  ["+", "html", '<label for="E-{{ s.id }}">E</label><input type="text" id="E">'],
  ["-", "html", '<label for="rows0.name">E</label><input type="text" th:field="*{rows[0].name}">'],
  ["+", "html", '<label for="rows0.name">E</label><input type="text" th:field="*{rows[0].zip}">'],
  ["+", "html", "<label th:for=\"${#ids.next('a')}\">E</label><input type=\"text\" th:field=\"*{b}\">"],
  ["-", "tsx", "return <p><label htmlFor={id}>n</label><input id={p.id} /></p>;"],
  ["-", "tsx", "return <p><label htmlFor={`${p.a}-n`}>n</label><input id={`${id}-n`} /></p>;"],
  ["+", "tsx", "return <p><label htmlFor={`n-${id}`}>n</label><input id={`e-${id}`} /></p>;"],
  ["+", "tsx", "return <p><label htmlFor={`${id}-n`}>n</label><input id={`${id}-e`} /></p>;"],
  ["+", "tsx", 'return <p><Label htmlFor="a" /><input id="a" /></p>;'],
  ["-", "tsx", 'return <p><Label htmlFor="a" text="x" /><input id="a" /></p>;'],
  ["-", "tsx", 'return <p><EmailLabel htmlFor="a" /><input id="a" /></p>;'],
].forEach(([sign, ext, source], i) => (ext === "tsx" ? tsx : html)(`label-id-${i}`, `${sign}${LABEL}`, source));
["vue", "svelte", "astro"].forEach((ext) => add(`label-id-empty.${ext}`, `+${LABEL}`, `${ext === "vue" ? "<template><p>" : "<p>"}<Label for="a" /><input id="a" type="text" />${ext === "vue" ? "</p></template>" : "</p>"}`));
// Where the handler of a delegated click can stand.
{
  const body = '{\n const b = e.target.closest("button"); if (!b) return; go(b); }';
  const list = (on) => `<ul onClick={${on}}><li><span>x</span><button type="button">y</button></li></ul>`;
  const inClass = (field, on = "this.on") => `class List extends React.Component {\n  ${field}\n  render() { return ${list(on)}; }\n}`;
  const inVue = (method) => `<template><ul @click="on"><li><span>x</span><button type="button">y</button></li></ul></template>\n<script>\nexport default { methods: { ${method} } };\n</script>`;
  [
    ["-", "tsx", inClass(`on = (e) => ${body};`)],
    ["-", "tsx", inClass(`private on: React.MouseEventHandler = (e) => ${body};`)],
    ["-", "tsx", inClass(`on = function (e) ${body};`)],
    ["-", "tsx", inClass(`on(e) ${body}`)],
    ["+", "tsx", inClass(`on = (e) => ${body};`, "on")],
    ["+", "tsx", inClass(`on = (e) => { go(); };`)],
    ["-", "tsx", `const on = function (e) ${body};\nexport const A = () => ${list("on")};`],
    ["-", "tsx", `export const A = () => {\n  const on = useCallback(function (e) ${body}, []);\n  return ${list("on")};\n};`],
    ["+", "tsx", `export const A = ({\n  on = (e) => ${body}\n}) => ${list("on")};`],
    ["+", "tsx", `const api = { on: function (e) ${body} };\nexport const A = ({ on }) => ${list("on")};`],
    ["-", "vue", inVue(`on: function (e) ${body}`)],
    ["-", "vue", inVue(`on(e) ${body}`)],
    ["+", "vue", inVue("on: function (e) { go(); }")],
  ].forEach(([sign, ext, source], i) => add(`handler-at-${i}.${ext}`, `${sign}${CLICK}`, source));
}
// What an engine writes between two conditions: an assignment to the tested name (`!`), and what is none, a call and a loop too.
{
  const X = '<p id="r">1</p>';
  const Y = '<p id="r">2</p>';
  const ENGINE = {
    jstl: (m) => `<c:if test="\${a}">${X}</c:if>${m}<c:if test="\${!a}">${Y}</c:if>`,
    "jstl-in": (m) => `<c:if test="\${a}">${X}${m}</c:if><c:if test="\${!a}">${Y}</c:if>`,
    razor: (m) => `@if (a) {\n${X}\n}\n${m}\n@if (!a) {\n${Y}\n}`,
    "razor-in": (m) => `@if (a) {\n${X}\n${m}\n}\n@if (!a) {\n${Y}\n}`,
    blade: (m) => `@if($a)\n${X}\n@endif\n${m}\n@if(!$a)\n${Y}\n@endif`,
    smarty: (m) => `{if $a}${X}{/if}${m}{if !$a}${Y}{/if}`,
    ftl: (m) => `<#if a>${X}</#if>${m}<#if !a>${Y}</#if>`,
    hugo: (m) => `{{ if .Scratch.Get "a" }}${X}{{ end }}${m}{{ if not (.Scratch.Get "a") }}${Y}{{ end }}`,
    handlebars: (m) => `{{#if a}}${X}{{/if}}${m}{{#unless a}}${Y}{{/unless}}`,
    erb: (m) => `<% if a %>${X}<% end %>${m}<% unless a %>${Y}<% end %>`,
  };
  const CHANGES = {
    jstl: ["", "<c:out value='${a}'/>", "<c:url value='/x' var='u'/>", "<c:forEach items='${a}' var='b'>x</c:forEach>", "<c:set var='b' value='${a > 1}'/>", "!<c:set var='a' value='1'/>", '!<c:set var="a" value="${b > 1}"/>', "!<c:remove var='a'/>", "<c:forEach items='${l}' var='a'>x</c:forEach>", "!<fmt:message key='x' var='a'/>", "!<s:set name='a'>1</s:set>", "!<% a = 1; %>"],
    "jstl-in": ["", "!<c:set var='a' value='1'/>"],
    razor: ["", "<b>a &nbsp;</b>", "@a", "@Html.Raw(b)", "@foreach (var i in a) { <b>x</b> }", "!@{ a = 1; }", "@Foo(a)", "@foreach (var a in l) { <b>x</b> }", "@for (a = 0; b; c) { <b>x</b> }"],
    "razor-in": ["", "b = 1;", "<b title='a;'>x</b>", "!a = false;", "!a++;", "Toggle(ref a);", "!<b>x</b> a = 1;", "!a =\n 1;", "!b = 1; a = 2;"],
    blade: ["", "{{ $a }}", "@json($b)", "@foreach($a as $b)\nx\n@endforeach", "@while($a)\nx\n@endwhile", "@set($a, 1)", "@foreach($l as $a)\nx\n@endforeach", "@foreach($l as $k => $a)\nx\n@endforeach", "@for($a = 0; $a < 3; $a++)\nx\n@endfor", "!<?php $a = 1; ?>"],
    smarty: ["", "{$a}", "{foreach from=$a item=b}x{/foreach}", "{foreach $a as $b}x{/foreach}", "!{capture name='x' assign='a'}x{/capture}", "!{include file='x' assign='a'}", "{foreach $l as $a}x{/foreach}", "{foreach from=$l key=a item=b}x{/foreach}", "!{counter assign=a}", "{for $a=1 to 3}x{/for}"],
    ftl: ["", "${a}", "<#list a as b>x</#list>", "!<#assign a>x</#assign>", "!<#global a=1>", "!<#assign b=1 a=2>"],
    hugo: ["", '{{ .Scratch.Set "a" 1 }}', '{{ .Scratch.Add "a" 1 }}'],
    handlebars: ["", "{{a}}", "{{t 'x'}}", '{{assign "a" 1}}', "{{set 'a' 1}}"],
    erb: ["", "<%= a %>", "<% for a in l %>x<% end %>", "!<% while a = f %>x<% end %>", "!<% b.each { |x| a = x } %>"],
  };
  for (const [name, list] of Object.entries(CHANGES)) list.forEach((m, i) => html(`change-${name}-${i}`, `${m[0] === "!" ? "+" : "-"}${ID}`, ENGINE[name](m.replace(/^!/, ""))));
  ["{{#items}}|{{/items}}", "{{#a.b}}|{{/a.b}}", "{{#each l}}|{{/each}}"].forEach((loop, i) => {
    html(`section-loop-${i}`, `+${ID}`, loop.replace("|", `{{#u}}${X}{{/u}}{{^u}}${Y}{{/u}}`));
    html(`section-loop-else-${i}`, `+${ID}`, loop.replace("|", `{{#if u}}${X}{{else}}${Y}{{/if}}`));
  });
  html("section-branches", `-${ID}`, `{{#u}}${X}{{/u}}{{^u}}${Y}{{/u}}`);
  html("section-name", `-${ID}`, `{{#section "content"}}{{#if u}}${X}{{else}}${Y}{{/if}}{{/section}}`);
  ["c:forEach", "c:forTokens", "s:iterator", "ui:repeat"].forEach((tag) => html(`loop-${tag.replace(":", "-")}`, `+${ID}`, `<${tag} items="\${l}" var="i"><c:choose><c:when test="\${i}">${X}</c:when><c:otherwise>${Y}</c:otherwise></c:choose></${tag}>`));
}
// A combobox that does not name its list has the next one; the other list of the file needs its own focus and keys.
tsx("option-other-list", `+${CLICK_KEY}`, 'return <div><input aria-label="a" aria-activedescendant={p.a} /><ul role="listbox"><li role="option">a</li></ul><ul role="listbox"><li role="option" onClick={p.go}>b</li></ul></div>;');
tsx("option-next-list", `-${CLICK_KEY}`, 'return <div><input aria-label="a" aria-activedescendant={p.a} /><ul role="listbox"><li role="option" onClick={p.go}>a</li></ul><ul role="listbox"><li>b</li></ul></div>;');
tsx("option-named-list", `-${CLICK_KEY}`, 'return <div><input aria-label="a" aria-controls={p.listId} aria-activedescendant={p.a} /><ul role="listbox"><li>b</li></ul><ul role="listbox" id={p.listId}><li role="option" onClick={p.go}>a</li></ul></div>;');
tsx("option-list-in-branches", `-${CLICK_KEY}`, 'return <div><input aria-label="a" aria-activedescendant={p.a} />{p.x ? <ul role="listbox"><li>b</li></ul> : <ul role="listbox"><li role="option" onClick={p.go}>a</li></ul>}</div>;');
tsx("option-list-before", `-${CLICK_KEY}`, 'return <div><ul role="listbox"><li role="option" onClick={p.go}>a</li></ul><input aria-label="a" aria-activedescendant={p.a} /></div>;');
// An empty heading: the same attributes write a text into it.
tsx("heading-i18n", "-a11y-heading-has-content", 'return <h2 data-i18n="a" />;');
tsx("heading-id", "+a11y-heading-has-content", 'return <h2 id="a" />;');
// Two ids of a component: the fixed text at both ends, in every spelling. + has another id.
{
  const pair = (label, id) => `export const A = ({ l, id, name }) => <form>{l.map((o, i) => <p key={i}><label htmlFor={${label}}>A</label><input type="text" id={${id}} /></p>)}</form>;`;
  const inVue = (label, id) => `<template><p><label :for="${label}">A</label><input type="text" :id="${id}"></p></template>`;
  const inAngular = (label, id) => `<p><label ${label}>A</label><input type="text" ${id}></p>`;
  const inSvelte = (label, id) => `{#each l as i}<label for=${label}>A</label><input type="text" id=${id}>{/each}`;
  [
    ["+", '"a-" + i', '"b-" + i'], ["-", '"a-" + i', "`a-${i}`"], ["-", '"a-" + i', '("a-" + i)'], ["-", '"a-" + i', "id"], ["+", '"a?" + i', '"b?" + i'],
    ["+", '"a" + "-" + i', "`b-${i}`"], ["-", '"a" + "-" + i', "`a-${i}`"], ["+", 'id + "-a"', 'id + "-b"'], ["-", 'id + "-a"', "`${name}-a`"], ["+", "`${id}-a`", 'id + "-b"'],
    ["+", '"a" + i + "z"', '"a" + i + "y"'], ["-", '"a" + 1 + i', '"a" + (i + 1)'], ["-", '"" + i', '"b" + i'], ["-", "`a-` + i", '"a-" + i'], ["+", "`a-` + i", '"b-" + i'],
    ["+", '"a-".concat(i)', '"b-" + i'], ["-", '"a-".concat(i)', '"a-" + i'], ["+", '["a", i].join("-")', '["b", i].join("-")'], ["-", '["a", i].join("-")', "`a-${i}`"],
    ["-", 'id ? "a" : "b"', 'id ? "c" : "b"'], ["-", 'id || "a"', '"b-" + i'], ["-", 'f("a")', '"b-" + i'],
  ].forEach(([sign, a, b], i) => add(`label-ends-${i}.tsx`, `${sign}${LABEL}`, pair(a, b)));
  [["+", "'opt-' + o.id", "'name-' + o.id"], ["-", "'opt-' + o.id", "`opt-${o.id}`"]].forEach(([sign, a, b], i) => add(`label-ends-${i}.vue`, `${sign}${LABEL}`, inVue(a, b)));
  [["+", `[for]="'a-' + i"`, `[id]="'b-' + i"`], ["-", `[for]="'a-' + i"`, `[id]="'a-' + i"`], ["-", `[attr.for]="'a-' + i"`, 'id="a-{{i}}"'], ["-", 'for="a-{{ i }}"', `[id]="'a-' + i"`], ["+", 'for="a-{{ i }}"', `[id]="'b-' + i"`]].forEach(([sign, a, b], i) => add(`label-ends-${i}.component.html`, `${sign}${LABEL}`, inAngular(a, b)));
  [["+", '"a-{i}"', '"b-{i}"'], ["-", '"a-{i}"', "{`a-${i}`}"], ["+", '"a-{i}"', '{"b-" + i}'], ["+", '{"a-" + i}', '{"b-" + i}']].forEach(([sign, a, b], i) => add(`label-ends-${i}.svelte`, `${sign}${LABEL}`, inSvelte(a, b)));
  html("label-ends-alpine", `-${LABEL}`, `<p x-data><label :for="'x' + a.id">A</label><input type="text" :id="\`x\${a.id}\`"></p>`);
  html("label-ends-alpine-other", `+${LABEL}`, `<p x-data><label :for="'x' + a.id">A</label><input type="text" :id="\`y\${a.id}\`"></p>`);
}
// The id that Thymeleaf gives a field. + is another id.
[
  ["-", 'for="a.b"', "text", "*{a.b}"], ["+", 'for="b"', "text", "*{a.b}"], ["-", 'for="b"', "text", "${a.b}"], ["-", 'for="a.b"', "text", "${x.a.b}"], ["+", 'for="a.b"', "text", "${a.b}"],
  ["-", 'for="r0.v"', "text", "*{r[__${i.index}__].v}"], ["+", 'for="r0.w"', "text", "*{r[__${i.index}__].v}"], ["-", 'for="r0.v"', "text", "*{r[0].v}"],
  ["-", 'for="c1"', "checkbox", "*{c}"], ["+", 'for="c"', "checkbox", "*{c}"], ["-", 'for="c2"', "radio", "*{c}"], ["+", 'for="c1"', "text", "*{c}"],
  ["-", "th:for=\"${#ids.prev('c')}\"", "checkbox", "*{c}"], ["+", "th:for=\"${#ids.prev('d')}\"", "checkbox", "*{c}"], ["+", "th:for=\"${#ids.next('c')}\"", "text", "*{c}"],
  ["-", 'th:for="${name}"', "text", "*{__${name}__}"], ["+", 'th:for="${other}"', "text", "*{__${name}__}"], ["+", 'for="1"', "text", "*{__${name}__}"],
].forEach(([sign, label, type, field], i) => html(`th-field-${i}`, `${sign}${LABEL}`, `<label ${label}>A</label><input type="${type}" th:field="${field}">`));
// A `<thead>` of a table library, and one without a header cell.
{
  const BODY = "<tbody>{rows.map((r) => <tr key={r.id}><td>{r.a}</td><td>{r.b}</td></tr>)}</tbody>";
  const EACH = "<tbody>{#each rows as r}<tr><td>{r.a}</td><td>{r.b}</td></tr>{/each}</tbody>";
  const FLEX = "{flexRender(h.column.columnDef.header, h.getContext())}";
  const groups = (cell) => `{table.getHeaderGroups().map((g) => <tr key={g.id}>{g.headers.map((h) => ${cell})}</tr>)}`;
  [
    ["-", groups(`(<th key={h.id} colSpan={h.colSpan}>{h.isPlaceholder ? null : ${FLEX.slice(1)}</th>)`)], ["-", groups(`<TableHead key={h.id}>${FLEX}</TableHead>`)], ["+", groups(`<td key={h.id}>${FLEX}</td>`)],
    ["-", "<tr>{cols.map((c) => <th key={c}>{c}</th>)}</tr>"], ["+", "<tr>{cols.map((c) => <td key={c}>{c}</td>)}</tr>"], ["-", "<tr>{cols.map(renderHeader)}</tr>"], ["-", "{headers}"], ["-", "<tr>{headers}</tr>"], ["-", "{children}"], ["-", "<Head />"],
    ["-", "{groups.map((g) => <tr {...g.getHeaderGroupProps()}>{g.headers.map((c) => <th {...c.getHeaderProps()}>{c.render('Header')}</th>)}</tr>)}"], ["-", "<tr>{a ? <th>a</th> : <td>b</td>}</tr>"],
    ["+", '<tr><td>{t("a")}</td><td>{t("b")}</td></tr>'], ["+", "<tr><td className={s.th}>A</td><td className={s.th}>B</td></tr>"], ["+", "<tr>{/* head */}<td>a</td><td>b</td></tr>"], ["+", "<tr style={{ color: s.c }}><td>a</td><td>b</td></tr>"],
  ].forEach(([sign, head], i) => add(`thead-${i}.tsx`, `${sign}${HEADERS}`, `export const A = ({ table, cols, rows, s, t, a, headers, groups, children }) => <table><thead>${head}</thead>${BODY}</table>;`));
  [["-", "<tr>{@render head()}</tr>"], ["-", '<slot name="head" />'], ["-", "{@html head}"], ["+", "<tr>{#each cols as c}<td>{c}</td>{/each}</tr>"]].forEach(([sign, head], i) => add(`thead-${i}.svelte`, `${sign}${HEADERS}`, `<table><thead>${head}</thead>${EACH}</table>`));
  [["-", "<tr>{cols.map((c) => <th>{c}</th>)}</tr>"], ["-", '<tr><slot name="h" /></tr>'], ["+", "<tr class={s.a}><td>{a}</td><td>{b}</td></tr>"]].forEach(([sign, head], i) => add(`thead-${i}.astro`, `${sign}${HEADERS}`, `---\n---\n<table><thead>${head}</thead>${BODY}</table>`));
}
// A click that only passes the focus on: the whole code of the handler is that.
[
  ...["r.current.focus()", "r.current?.focus()", "r.current!.focus()", "r.current && r.current.focus()", "{ if (r.current) r.current.focus(); }", "{ if (r.current) { r.current.focus(); } }", "{ r.current?.focus({ preventScroll: true }); }"].map((code) => ["-", code]),
  ...["q.current && r.current.focus()", "{ go(); r.current.focus(); }", "r.current.focus() && go()", "go(r.current.focus())", "q.current?.focus()", "{ if (go()) r.current.focus(); }", "{ if (r.current) go(); }", "r.current ? r.current.focus() : go()", "r.current.focus(go())"].map((code) => ["+", code]),
].forEach(([sign, code], i) => add(`focus-code-${i}.tsx`, `${sign}${CLICK}`, `export const A = () => { const r = useRef(null); return <div onClick={() => ${code}}><input ref={r} aria-label="a" /></div>; };`));
// The name of a handler means the declaration that the element sees. + is a prop, or a value of the loop.
{
  const GUARDED = 'const on = (e) => { if (!e.target.closest("button")) return; go(); };';
  const row = '<div onClick={on}><p>x</p><button>a</button></div>';
  const template = row.replace("onClick={on}", '@click="on"');
  [
    ["-", `export const L = () => { ${GUARDED} return ${row}; };`], ["-", `${GUARDED}\nexport const L = () => ${row};`], ["+", `${GUARDED}\nexport function L({ on }) { return ${row}; }`],
    ["+", `export const L = () => { ${GUARDED} return <b onClick={on} />; };\nexport const C = ({ on }) => ${row};`],
    ...["({ on })", "({ a, on = f })", "({ go: on })", "({ a: { on } })", "({ on }: { on: () => void })", "(props, on)", "({ ...on })", "({ [k]: on })"].map((params) => ["+", `${GUARDED}\nexport const L = ${params} => ${row};`]),
    ...["({ on: x })", "({ a = on })", "({ a }: { on: string })", "({ a = { on: 1 } })"].map((params) => ["-", `${GUARDED}\nexport const L = ${params} => ${row};`]),
    ["+", `${GUARDED}\nexport const L = (props) => { const { on } = props; return ${row}; };`], ["+", `${GUARDED}\nexport const L = (p) => <div>{p.l.map((on) => ${row})}</div>;`],
    ["+", `class K {\n  ${GUARDED.slice(6)}\n}\nclass L extends C {\n  render() { return ${row.replace("{on}", "{this.on}")}; }\n}`],
  ].forEach(([sign, source], i) => add(`handler-scope-${i}.tsx`, `${sign}${CLICK}`, source));
  [
    ["-", `<script setup>\n${GUARDED}\n</script><template>${template}</template>`], ["+", `<script setup>\n${GUARDED}\n</script><template><i v-for="on in l">${template}</i></template>`],
    ["+", `<script setup>\ndefineProps(["on"]);\nfunction f() { ${GUARDED} }\n</script><template>${template}</template>`],
    ["+", `<script>\nexport default { props: { on: Function } };\nfunction f() { ${GUARDED} }\n</script><template>${template}</template>`],
  ].forEach(([sign, source], i) => add(`handler-scope-${i}.vue`, `${sign}${CLICK}`, source));
  add("handler-scope-0.svelte", `-${CLICK}`, `<script>\n${GUARDED}\n</script>${row.replace("onClick", "onclick")}`);
  add("handler-scope-1.svelte", `+${CLICK}`, `<script>\n${GUARDED}\n</script>{#each l as on}${row.replace("onClick", "onclick")}{/each}`);
  // A component by the name of a parameter is not the one of the module.
  const NOTE = "const Note = () => <b>a</b>;\n";
  add("component-scope.tsx", "-a11y-heading-order", `${NOTE}export const A = ({ Note }) => <main><h1>a</h1><Note /><h4>b</h4></main>;`);
  add("component-other-scope.tsx", "+a11y-heading-order", `${NOTE}export const B = ({ Note }) => <Note />;\nexport const A = () => <main><h1>a</h1><Note /><h4>b</h4></main>;`);
  add("component-module.tsx", "+a11y-heading-order", `${NOTE}export const A = () => <main><h1>a</h1><Note /><h4>b</h4></main>;`);
}

// ---- Part 9: a control in a label without text, clicks that a container reads, and headings in branches and loops ----
{
  const PAGE = (body, head = "<title>T</title>") => `<!DOCTYPE html>\n<html lang="en"><head>${head}</head><body>${body}</body></html>`;
  const BOX = '<input type="checkbox"/>';
  const JSX = (s) => `export const A = ({ l, a, t, children, props, go, compact }) => (${s});`;
  const label = (file, wrap, list) => list.forEach(([sign, s], i) => add(`label-silent-${i}.${file}`, `${sign}${LABEL}`, wrap(s)));
  label("tsx", JSX, [
    ...['<label className="s">BOX<span className="slider"/></label>', "<label>BOX</label>", '<label>BOX<svg viewBox="0 0 1 1"><path d="M0"/></svg></label>', '<label>BOX<b aria-hidden="true">x</b></label>', '<label>BOX<img src="a.png" alt=""/></label>', '<div><label htmlFor="a"></label><input id="a" type="checkbox"/></div>', '<div><label htmlFor="a"/><input id="a"/></div>', '<Label htmlFor="a"><i className="x"/></Label>'].map((s) => ["+", s.startsWith("<Label") ? `<p>${s}<input id="a"/></p>` : s]),
    ...["<label>BOX{t}</label>", "<label>BOX<Text/></label>", "<label>BOX{children}</label>", "<label>BOX{a && <b>x</b>}</label>", "<label {...props}>BOX</label>", '<label aria-label="x">BOX</label>', '<label title="x">BOX</label>', '<label>BOX<img src="a.png" alt={t}/></label>', "<label>BOX<svg><title>x</title></svg></label>", "<label>BOX<span dangerouslySetInnerHTML={{ __html: t }}/></label>", "<label>BOX<span ref={a}/></label>", '<label>BOX<span data-label="x"/></label>', "<label>BOX<span><b>x</b></span></label>", '<Field label="x"><label>BOX</label></Field>', "<Label>x<label>BOX</label></Label>", "<label><input type=\"checkbox\" aria-label=\"x\"/><span/></label>", '<label><input type="checkbox" {...props}/><span/></label>', '<label><input type="file" className="hidden"/><span/></label>', '<div><label htmlFor="a">x</label><label htmlFor="a"/><input id="a" type="checkbox"/></div>'].map((s) => ["-", s]),
  ].map(([sign, s]) => [sign, s.replace("BOX", BOX)]));
  label("html", (s) => s, [
    ["+", PAGE(`<main><label class="switch">${BOX}<span class="slider"></span></label></main>`)], ["-", PAGE(`<main><label>${BOX}<span id="k"></span></label></main><script src="a.js"></script>`)], ["-", `<label>${BOX}<span></span></label>`], ["-", PAGE(`<main><label>${BOX}{{ x }}</label></main>`)],
    // A hidden label still names its control.
    ["-", PAGE(`<main><label for="a" style="display:none">Name</label><input id="a"></main>`)], ["-", PAGE(`<main><label for="a" aria-hidden="true">Name</label><input id="a"></main>`)], ["+", PAGE('<main><label for="a"></label><input id="a"></main>')], ["+", PAGE('<main><label for="a"><i class="x"></i></label><input id="a"></main>')],
  ]);
  label("vue", (s) => `<template><div><label class="s"><input type="checkbox" v-model="a">${s}</label></div></template>`, [["+", '<span class="slider"/>'], ["-", "<slot/>"], ["-", "{{ a }}"], ["-", '<span v-text="a"/>']]);
  label("svelte", (s) => `<label class="s"><input type="checkbox" bind:checked={a}>${s}</label>`, [["+", '<span class="slider"></span>'], ["-", "{@render children()}"], ["-", "{a}"]]);

  // A handler that reads which element was clicked can leave out the buttons in the container.
  const bar = (on) => `<div id="box" onClick={${on}}><button type="button">Bold</button><button type="button">Italic</button></div>`;
  ["(e) => { if (e.target === e.currentTarget) go(); }", "(e) => { if (e.target !== e.currentTarget) return; go(); }", "(e) => e.currentTarget === e.target && go()", '(e) => { if (e.target.closest("button")) return; go(); }', "(e) => { if ((e.target as HTMLElement).tagName === 'BUTTON') return; go(); }", "({ target, currentTarget }) => { if (target === currentTarget) go(); }", "(e) => { if (e.target instanceof HTMLButtonElement) return; go(); }", "(e) => { if (a.current === e.target) go(); }", "(e) => { const el = e.target as Node; if (el !== a.current) return; go(); }", '(e) => { if (e.target.id !== "box") return; go(); }', "(e) => { if (a.current.contains(e.target)) return; go(); }"].forEach((on, i) => {
    add(`click-asks-target-${i}.tsx`, `+${CLICK}`, JSX(bar(on)));
    add(`click-asks-target-${i}-named.tsx`, `+${CLICK}`, `const on = ${on};\n${JSX(bar("on"))}`);
  });
  ["go", "() => go()", "(e) => go(e)", "(e) => go(e.target.dataset.id)", "(e) => { e.stopPropagation(); go(); }", "(e) => { if (e.target.value === 'a') go(); }", "(e) => { const b = e.target; go(b.value === 'a'); }", "(e) => { e.currentTarget.classList.toggle('open'); }", "() => { if (a.contains(b)) go(); }"].forEach((on, i) => add(`click-of-buttons-${i}.tsx`, `-${CLICK}`, JSX(bar(on))));
  [["+", "a.vue", '<template><div @click.self="go"><button>a</button></div></template>'], ["-", "a.vue", '<template><div @click="go"><button>a</button></div></template>'], ["+", "a.svelte", "<div on:click|self={go}><button>a</button></div>"], ["-", "a.svelte", "<div on:click={go}><button>a</button></div>"], ["+", "a.html", PAGE('<main><div onclick="if (event.target === this) go()"><button>a</button></div></main>')], ["-", "a.html", PAGE('<main><div onclick="go(this)"><button>a</button></div></main>')]].forEach(([sign, file, source]) => add(`click-self-${sign === "+" ? "only" : "all"}-${file}`, `${sign}${CLICK}`, source));

  // The props of a library have the role, the keys and the active item of the list that they are on.
  const ITEM = '<li role="option" aria-selected={a} onClick={go}>t</li>';
  [["-", `<ul {...getMenuProps()}>${ITEM}</ul>`], ["-", `<ul role="listbox" {...getMenuProps()}>${ITEM}</ul>`], ["-", `<ul {...combo.getListboxProps({ a })}>${ITEM}</ul>`], ["+", `<ul {...props}>${ITEM}</ul>`], ["+", `<div {...getMenuProps()}><ul role="listbox">${ITEM}</ul></div>`], ["+", `<ul {...getMenuItemProps()}>${ITEM}</ul>`]].forEach(([sign, s], i) => add(`list-props-${i}.tsx`, `${sign}${CLICK} ${sign}a11y-interactive-supports-focus`, JSX(s)));

  add("list-props-no-item.tsx", `+${CLICK}`, JSX("<ul {...getMenuProps()}><li onClick={go}>t</li></ul>"));

  // a11y-pages.mjs compares generated templates with all their pages; these are what it does not generate.
  const LOOPS = { tsx: (c, x, y) => JSX(`<main><h1>a</h1><h2>b</h2><h3>c</h3>{l.map((i) => <div key={i}>{${c} ? ${x} : ${y}}</div>)}</main>`), html: (c, x, y) => PAGE(`<main><h1>a</h1><h2>b</h2><h3>c</h3>{% for i in l %}{% if ${c} %}${x}{% else %}${y}{% endif %}{% endfor %}</main>`) };
  [["-", "tsx", "compact"], ["+", "tsx", "i.a"], ["+", "tsx", "f(i)"], ["-", "html", "compact"], ["+", "html", "i.a"], ["+", "html", "loop.first"]].forEach(([sign, ext, c], i) => add(`heading-turns-${i}.${ext}`, `${sign}${HEADING}`, LOOPS[ext](c, "<h2>x</h2>", "<h4>y</h4>")));
  add("heading-turns-set.tsx", `+${HEADING}`, 'export function A({ l }) {\nlet first = true;\nreturn <main><h1>a</h1><h2>b</h2><h3>c</h3>{l.map((i) => { const x = first ? <h2>x</h2> : <h4>y</h4>; first = false; return x; })}</main>;\n}');
  // The levels of a text that comes in blocks: each has the one above it in another branch.
  const LEVELS = [2, 3, 4];
  add("heading-blocks.tsx", `-${HEADING}`, JSX(`<main><h1>a</h1>{l.map((i) => <div key={i}>${LEVELS.map((n) => `{i.t === ${n} && <h${n}>x</h${n}>}`).join("")}</div>)}</main>`));
  add("heading-blocks-ternary.tsx", `-${HEADING}`, JSX("<main><h1>a</h1>{l.map((i) => <div key={i}>{i.a ? <h2>x</h2> : i.b ? <h3>y</h3> : <h4>z</h4>}</div>)}</main>"));
  add("heading-blocks.html", `-${HEADING}`, PAGE(`<main><h1>a</h1>{% for i in l %}${LEVELS.map((n, k) => `{% ${k ? "elif" : "if"} i.t == ${n} %}<h${n}>x</h${n}>`).join("")}{% endif %}{% endfor %}</main>`));
  add("heading-blocks-gap.html", `+${HEADING}`, PAGE('<main><h1>a</h1>{% for i in l %}{% if i.t == 2 %}<h2>x</h2>{% elif i.t == 4 %}<h4>x</h4>{% endif %}{% endfor %}</main>'));
  add("heading-other-arm.tsx", `+${HEADING}`, JSX("<main><h1>a</h1>{l.length > 0 ? <section><h2>x</h2></section> : <section><h3>y</h3></section>}</main>"));
  add("heading-other-arm-component.tsx", `+${HEADING}`, JSX("<main><h1>a</h1>{a ? <Foo/> : <h3>y</h3>}</main>"));
  add("heading-component-before.tsx", `-${HEADING}`, JSX("<main><h1>a</h1>{a && <Foo/>}<h3>y</h3></main>"));

  // The server puts something else in the place of the tag, also of one without an end tag.
  const PART = '<th:block th:replace="~{f :: x}"/>';
  [["-", TITLE, PAGE("<main>x</main>", PART)], ["-", TITLE, PAGE("<main>x</main>", '<meta th:replace="~{f :: x}">')], ["-", TITLE, PAGE("<main>x</main>", '<link data-th-replace="~{f :: x}"/>')], ["+", TITLE, PAGE("<main>x</main>", '<meta th:content="a">')], ["-", MAIN, PAGE(PART)], ["-", MAIN, PAGE('<div layout:fragment="x"/>')], ["+", MAIN, PAGE('<div th:text="a"/>')], ["-", HEADING, PAGE(`<main><h1>a</h1>${PART}<h3>b</h3></main>`)], ["+", HEADING, PAGE("<main><h1>a</h1><hr/><h3>b</h3></main>")]].forEach(([sign, rule, source], i) => add(`self-closed-${i}.html`, `${sign}${rule}`, source));
}

// ---- Part 10: a part of the page in a branch, texts in an SVG, and nested templates of Lit ----
{
  const PAGE = (body, head = "<title>T</title>") => `<!DOCTYPE html>\n<html lang="en"><head>${head}</head><body>${body}</body></html>`;
  // [if, else, end, a part of the page, if not]
  const ENGINES = {
    jinja: ["{% if a %}","{% else %}","{% endif %}",'{% include "a.html" %}',"{% if not a %}"],
    erb: ["<% if a %>","<% else %>","<% end %>",'<%= render "a" %>',"<% if !a %>"],
    php: ["<?php if ($a): ?>","<?php else: ?>","<?php endif; ?>","<?php include 'a.php'; ?>","<?php if (!$a): ?>"],
    wp: ["<?php if ($a) { ?>","<?php } else { ?>","<?php } ?>","<?php get_template_part('a'); ?>","<?php if (!$a) { ?>"],
    blade: ["@if($a)\n","\n@else\n","\n@endif\n","@include('a')","@if(!$a)\n"],
    yield: ["@if($a)\n","\n@else\n","\n@endif\n","@yield('a')","@if(!$a)\n"],
    go: ["{{ if .A }}","{{ else }}","{{ end }}",'{{ template "a" . }}',"{{ if not .A }}"],
    hbs: ["{{#if a}}","{{else}}","{{/if}}","{{> a}}","{{#unless a}}"],
    liquid: ["{% if a %}","{% else %}","{% endif %}","{% render 'a' %}","{% unless a %}"],
    ejs: ["<% if (a) { %>","<% } else { %>","<% } %>","<%- include('a') %>","<% if (!a) { %>"],
    razor: ["@if (a) {\n","\n} else {\n","\n}\n",'@Html.Partial("a")',"@if (!a) {\n"],
    smarty: ["{if $a}","{else}","{/if}","{include file='a.tpl'}","{if !$a}"],
    ftl: ["<#if a>","<#else>","</#if>",'<#include "a.ftl">',"<#if !a>"],
    ssi: ["{% if a %}","{% else %}","{% endif %}",'<!--#include virtual="a.html" -->',"{% if not a %}"],
  };
  const X = "<h3>x</h3>";
  for (const [name, [when, other, end, part, not]] of Object.entries(ENGINES)) {
    const endNot = { hbs: "{{/unless}}", liquid: "{% endunless %}" }[name] || end;
    [
      ["+", `${when}${part}${other}${X}${end}`], ["+", `${when}${X}${other}${part}${end}`], ["+", `${when}${part}${end}${not}${X}${endNot}`],
      ["-", `${when}${part}${end}${X}`], ["-", `${when}${part}${X}${end}`], ["-", `${part}${when}q${other}${X}${end}`], ["-", `${when}<div>${part}</div>${end}${when}${X}${end}`],
    ].forEach(([sign, s], i) => add(`part-in-branch-${name}-${i}.html`, `${sign}${HEADING}`, PAGE(`<main><h1>a</h1>${s}</main>`)));
    // A title, a landmark or a header that is missing has no branch: a part in one can bring it.
    [part, `${when}${part}${end}`, `${when}${part}${other}${end}`].forEach((s, i) => {
      add(`part-in-branch-${name}-title-${i}.html`, `-${TITLE}`, PAGE("<main>x</main>", s));
      add(`part-in-branch-${name}-main-${i}.html`, `-${MAIN}`, PAGE(s));
      add(`part-in-branch-${name}-table-${i}.html`, `-${HEADERS}`, `<table>${s}<tbody><tr><td>1</td><td>2</td></tr></tbody></table>`);
    });
  }
  const each = (name, file, wrap, list) => list.forEach(([expected, s], i) => add(`${name}-${i}.${file}`, expected, wrap(s)));
  each("part-in-branch", "svelte", (s) => `<h1>a</h1>${s}`, [[`+${HEADING}`, `{#if a}{@render children()}{:else}${X}{/if}`], [`+${HEADING}`, `{#if a}<div>{@render children()}</div>{:else}${X}{/if}`], [`+${HEADING}`, `{#if a}{@render children()}{/if}{#if !a}${X}{/if}`], [`-${HEADING}`, `{#if a}{@render children()}{/if}${X}`]]);
  const JSX = (s) => `export const A = ({ a, n, children }) => (${s});`;
  each("part-in-branch", "tsx", (s) => JSX(`<main><h1>a</h1>${s}</main>`), [[`+${HEADING}`, `{a ? (<div>\n{children}\n</div>) : (${X})}`], [`+${HEADING}`, `{a ? <>{children}</> : ${X}}`], [`-${HEADING}`, `{a ? <div>{children}</div> : null}${X}`], [`-${HEADING}`, `{children}{a ? <p>b</p> : ${X}}`]]);

  // `<text>` in an SVG is a text of the label. The name of the control itself is none.
  const RADIO = '<input type="radio" name="s"/>';
  each("label-svg", "tsx", JSX, [
    ...["<text>XL</text>", "<text>{n}</text>", "<g><text><tspan>XL</tspan></text></g>", "<title>x</title>"].map((t) => [`-${LABEL}`, `<label>${RADIO}<svg><circle/>${t}</svg></label>`]),
    [`-${LABEL}`, '<div><label htmlFor="q"><svg><text>XL</text></svg></label><input id="q"/></div>'], [`-${LABEL}`, `<label>${RADIO}<svg aria-label="x"/></label>`], [`-${LABEL}`, '<label><input aria-labelledby="e"/><span/></label>'],
    [`+${LABEL}`, `<label>${RADIO}<svg><text></text><path/></svg></label>`], [`+${LABEL}`, `<label>${RADIO}<svg aria-hidden="true"><text>XL</text></svg></label>`],
  ]);
  // A button and a link get the same answer.
  for (const [tag, rule] of [["button", BUTTON], ["a", LINK]]) {
    each(`svg-text-${tag}`, "tsx", (t) => JSX(`<${tag}${tag === "a" ? ' href="/x"' : ""}><svg><circle/>${t}</svg></${tag}>`), [[`-${rule}`, "<text>XL</text>"], [`-${rule}`, "<text>{n}</text>"], [`+${rule}`, "<text></text>"]]);
  }
  each("label-labelledby", "html", (s) => PAGE(`<main><p id="e">D</p><p id="empty"></p>${s}</main>`), [
    ...["no", "empty"].map((id) => [`+${LABEL}`, `<label class="switch"><input type="checkbox" aria-labelledby="${id}"><span class="slider"></span></label>`]), [`+${LABEL}`, '<label><textarea aria-labelledby="no"></textarea></label>'], [`+${SELECT}`, '<label><b><select aria-labelledby="no"><option>a</option></select></b></label>'],
    [`-${LABEL}`, '<label class="switch"><input type="checkbox" aria-labelledby="e"><span class="slider"></span></label>'], [`-${LABEL}`, '<label>x<input aria-labelledby="no"></label>'], [`-${LABEL}`, `<label>${RADIO}<svg><text>Dark</text></svg></label>`],
  ]);

  // Lit: a nested template is read alone. In the one around it, its place can hold a heading when it has one, or a component.
  each("lit-nested", "ts", (s) => `import { LitElement, html } from "lit";\nexport class A extends LitElement {\n  render() {\n    return html\`<main><h1>S</h1>${s}<h3>F</h3></main>\`;\n  }\n}`, [
    ...["${this.l ? html`<h2>L</h2>` : html`<h2>R</h2><p>${this.c}</p>`}", "${l.map((i) => html`<h2>${i}</h2>`)}", "${when(a, () => html`<div><h2>x</h2></div>`)}", '${a ? html`<my-card></my-card>` : ""}', '${a ? html`${this.renderIt()}` : ""}', '${a ? html`<div>${l.map((i) => html`<h2>x</h2>`)}</div>` : ""}'].map((s) => [`-${HEADING}`, s]),
    ...["${l.map((i) => html`<p>${i}</p>`)}", '${a ? html`<sl-icon></sl-icon>` : ""}', '<p>${a ? html`<h2>b</h2>` : ""}</p>', '${"<h2>"}'].map((s) => [`+${HEADING}`, s]),
  ]);
  add("lit-nested-table.ts", `+${HEADERS}`, 'import { html } from "lit";\nconst t = html`<table><tbody>${l.map((i) => html`<tr><td><my-a></my-a></td><td>${i}</td></tr>`)}<tr><td>1</td><td>2</td></tr></tbody></table>`;');
}
