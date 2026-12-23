/**
 * Generated cases for the accessibility rules: [file name, expectation, source]. An expectation is a list of rules, `+` for
 * reported and `-` for not reported; other rules are not looked at.
 *
 * Part 1: every server template and framework, times every form of a statement, times every place it can stand in.
 * Part 2: every form of a value that a `return` or a variable of a React component can have.
 * Part 3: the comments of every engine, the event attributes of every syntax, and exclusive conditions in every syntax and place.
 */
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

export const cases = [];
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
    for (const [loop, start, end] of loops) t(`${name}-in-${loop}`, `+${HEADING} +${MAIN} -${ID}`, page(`<h1>a</h1>${start}${open}<p id="x">q</p>${other}<p id="x">r</p>${close}${end}<h3>x</h3>`));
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
    t(`out-${i}-page`, `-${HEADING} -${MAIN}`, page(`<div><h1>a</h1>${tag}<h3>x</h3></div>`));
    t(`out-${i}-only-content`, `-${BUTTON} -${LINK}`, `<button>${tag}</button><a href="/a"><i class="x"></i>${tag}</a>`);
    t(`out-${i}-in-tag`, `-${LABEL} -${BUTTON}`, `<input type="text" ${tag}><button ${tag}></button>`);
    t(`out-${i}-head`, `-${TITLE}`, page("<main><h1>a</h1></main>", tag));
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
  thymeleaf(`writes-${i}-page`, `-${HEADING} -${MAIN}`, `<h1>a</h1><div ${attr}></div><h4>x</h4>`);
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
thymeleaf("field-dynamic-label", `-${LABEL}`, "<main><label th:for=\"${#ids.prev('x')}\">E</label><input type=\"text\" th:field=\"*{x}\"></main>");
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
add("svelte-html.svelte", `-${HEADING}`, "<h1>a</h1><div>{@html a}</div><h3>x</h3>");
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
  ["map-callback", "-", component(`  return <div>{p.a.map((i) => { if (i.x) return ${A}; return i.y && ${B}; })}</div>;`)],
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
};
const HAS = "a11y-heading-has-content";
for (const [name, form] of Object.entries(COMMENTS)) {
  const c = (text) => form.replace("_", () => text);
  add(`comment-${name}-writes-nothing.html`, `+${HEADING} +${MAIN} +${TITLE} +${BUTTON} +${HAS}`, page(`<h1>a</h1>${c("a note")}<h4>b</h4><button>${c("save")}<i></i></button><h2>${c("later")}</h2>`, c("the head")));
  add(`comment-${name}-is-no-markup.html`, `-${ALT} -${ID} -${LABEL}`, `<main><p id="x">a</p>${c('<img src="old.png"><p id="x">b</p><input type="text">')}</main>`);
  add(`comment-${name}-ends.html`, `+${ALT}`, `<main>${c("don't")}<img src="a.png"></main>`);
}
for (const text of [" #page ", " #include note ", " app header ", " app-header ", " @todo tidy ", " #region meta ", " include the header here ", " partial list ", " ssr note "]) {
  add(`note${text.replace(/\W+/g, "-")}.html`, `+${HEADING} +${MAIN} +${TITLE} +${BUTTON}`, page(`<h1>a</h1><!--${text}--><h4>b</h4><button><!--${text}--><i></i></button>`, `<!--${text}-->`));
}
['#include virtual="x.html" ', '#echo var="x" ', " @include x.html ", " partial:x.partial.html ", " INCLUDE overall_header.html ", "app-html", "ssr-outlet", ' include file="x" '].forEach((text, i) =>
  add(`directive-${i}.html`, `-${HEADING} -${MAIN} -${TITLE} -${BUTTON}`, page(`<h1>a</h1><!--${text}--><h4>b</h4><button><!--${text}--><i></i></button>`, `<!--${text}-->`))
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

add("head-razor-output.html", `-${TITLE}`, page("<main><h1>a</h1></main>", "<meta name='a'>\n@* the head *@\n@vite('app.js')\n@inertiaHead"));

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
  for (const [place, wrap] of Object.entries(PLACES)) add(`pair-${i}-${place}`, `${sign}${ID}`, wrap(`{${one} && ${P1}}\n{${two} && ${P2}}`));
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
  ["ejs-blocks", EJS, "switch (a) { case 1: {", ["break; } case 2: {", "} default: {"], "} }"],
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
