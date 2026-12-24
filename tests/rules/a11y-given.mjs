/**
 * The forms that the accessibility rules take as given (skill/scripts/lib/a11y-given.mjs) and the table "The forms" of
 * docs/concepts.md are one list: `docsTable()` is that table, made from the code, and run.mjs compares the two texts.
 * `node tests/rules/a11y-given.mjs` prints it. `given` runs every name of every form: [file name, expectation, source], in the
 * place where the form counts and in the one where it does not.
 */
import { ASSIGNED, FIELD_NAMES, GIVEN, assignedNames } from "../../skill/scripts/lib/a11y-given.mjs";

const GIVES = {
  part: "A part of the page",
  html: "HTML",
  text: "A text",
  control: "A form control",
  label: "A label",
  nothing: "No part of the page",
};
const code = (text) => (text.includes("`") ? `\`\` ${text} \`\`` : `\`${text}\``).replaceAll("|", "\\|");
export const docsTable = () =>
  ["| Brings | Where | Form | NAME |", "|---|---|---|---|", ...GIVEN.map((row) => `| ${GIVES[row.gives]} | ${row.where} | ${code(row.form)} | ${row.names.map(code).join(", ")} |`)].join("\n");
/** The tables "Assignments" and "Fields" of the same page. */
export const assignedTable = () =>
  ["| Where | An assignment to NAME |", "|---|---|", ...ASSIGNED.map((row) => `| ${row.where} | ${row.forms.map(code).join(", ")} |`)].join("\n");
export const fieldTable = () =>
  ["| Where | The field | The handler reads it as |", "|---|---|---|", ...FIELD_NAMES.map((row) => `| ${row.where} | ${code(row.form)} | ${row.read.map(code).join(", ")} |`)].join("\n");

const component = (s) => `export const A = (p) => <main>${s}</main>;`;
// [file name, the file around markup]
const fileOf = ({ where, form, value }) =>
  /^(?:Svelte|Astro)$/.test(where) ? [`a.${where.toLowerCase()}`, (s) => s] : where.startsWith("Angular (") ? ["a.component.html", (s) => s] : value || /^(?:Name|Last)/.test(where) ? ["a.tsx", component] : ["a.html", (s) => `<main>${s}</main>`];
const ROWS = "<tr><td>1</td><td>2</td></tr>";
const HEADERS = "a11y-table-headers";
/** What a rule says when the form stands in a place: [name, sign, rule, markup]. */
function placesOf({ gives: brings, attr }, form, isSelfClosed) {
  const isInclude = /^\{% include/.test(form); // `{% include "label.html" %}` is a label and a part of the page
  const gives = isInclude ? "part" : brings;
  // An attribute is on the element that it fills; every other form is in it.
  const el = (tag, own = "") => (attr ? form.replace("<div", `<${tag}${own}`).replace(/>$/, isSelfClosed ? "/>" : `></${tag}>`) : `<${tag}${own}>${form}</${tag}>`);
  const isPart = gives === "part" ? "-" : "+";
  const isElements = /^(?:part|html)$/.test(gives) ? "-" : "+";
  return [
    ["heading", isPart, "a11y-heading-order", `<h1>a</h1>${el("div")}<h4>b</h4>`],
    ["heading-in-text", "+", "a11y-heading-order", `<h1>a</h1><p>${el("span")}</p><h4>b</h4>`],
    ["heading-before", "+", "a11y-heading-order", `${el("div")}<h1>a</h1><h4>b</h4>`],
    ["table", isElements, HEADERS, attr ? `<table>${el("thead")}<tbody>${ROWS}</tbody></table>` : `<table>${form}<tbody>${ROWS}</tbody></table>`],
    ["cell", "+", HEADERS, `<table><tr><td>${el("b")}</td><td>2</td></tr></table>`],
    ["video", isElements, "a11y-media-has-caption", el("video", " controls src='a.mp4'")],
    ["video-text", "+", "a11y-media-has-caption", `<video controls src="a.mp4">${el("p")}</video>`],
    ["svg", isElements, "a11y-role-img-name", el("svg", ' role="img"')],
    ["label", /^(?:part|html|control)$/.test(gives) ? "-" : "+", "a11y-label", `<label>a ${el("b")}</label>`],
    ...(attr ? [["body", "+", HEADERS, `<table>${el("tbody")}${ROWS}</table>`], ["row", "+", HEADERS, `<table><tbody>${ROWS}${el("tr")}</tbody></table>`], ["later-row", "+", HEADERS, `<table>${ROWS}${el("tr")}</table>`]] : []),
    ...(gives === "html" && !attr ? [["body", "+", HEADERS, `<table><tbody>${form}${ROWS}</tbody></table>`]] : []),
    ...(form.startsWith("{% extends") ? [] : [["button", "-", "a11y-button-name", el("button")]]), // it writes nothing where it stands
    ["beside", brings === "label" ? "-" : "+", "a11y-label", `<div>${attr ? el("p") : form}<input type="text" id="a" name="a"></div>`],
    ["attr", "+", "a11y-heading-order", `<h1>a</h1><div title="${form.replace(/["<>]/g, "'")}"></div><h4>b</h4>`],
  ];
}
export const given = [];
for (const row of GIVEN) {
  const [file, around] = fileOf(row);
  for (const name of row.names) {
    const form = row.form.replace("NAME", name.replace("*", "A"));
    if (row.gives === "nothing") {
      given.push([file, "+a11y-heading-order", `${around(`<h1>a</h1>${form}<h4>b</h4>`)}\n`]);
      continue;
    }
    // `<div th:insert="a"/>` is `<div th:insert="a"></div>`.
    for (const [place, sign, rule, markup] of [...placesOf(row, form), ...(row.attr ? placesOf(row, form, true) : [])]) {
      if (row.value && place === "beside") continue; // `{children}` beside a control is not a label, and `{…}` in `<label>` is any value
      given.push([file, `${sign}${rule}`, `${around(file.endsWith("x") ? markup.replaceAll("'a.mp4'", '"a.mp4"').replace("<input type=\"text\" id=\"a\" name=\"a\">", "<input id=\"a\" />") : markup)}\n`]);
    }
  }
}
/**
 * Nothing but the table excuses: every word in a string or a regular expression of the scanner is run as an attribute, a tag and a
 * call, in every syntax and against every rule. A form that the code takes and the table does not have is in the answer.
 */
// What an attribute says itself, by HTML and ARIA; docs/concepts.md has them in the sentence above the table.
const OWN_ATTRS = {
  "": "hidden inert v-bind x-bind",
  "a11y-button-name": "title aria-label aria-labelledby ref",
  "a11y-link-name": "title aria-label aria-labelledby ref",
  "a11y-heading-has-content": "title aria-label aria-labelledby aria-hidden role ref this bind:this contenteditable id data-* hx-*",
  "a11y-media-has-caption": "muted",
  "a11y-role-img-name": "title aria-label aria-labelledby aria-hidden role",
  "a11y-image-alt": "title aria-label aria-labelledby aria-hidden role alt",
  "a11y-label": "title aria-label aria-labelledby placeholder type for htmlfor",
};
const THYMELEAF_ATTRS = "attr attrappend attrprepend insert replace include remove alt-title text utext errors";
const isIn = (names, word) => names.some((name) => (name.endsWith("*") ? word.startsWith(name.slice(0, -1).toLowerCase()) : word === name.toLowerCase()));
const namesOf = (test) => GIVEN.filter(test).flatMap((row) => row.names);
export function takenBeyondTable(scan, sources) {
  const code = sources.join("\n").replace(/^\s*(?:\/\/|\*|\/\*).*$/gm, "");
  const literals = code.match(/"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`|\/(?![/*])(?:[^/\\\n[]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/|'(?:[^'\\\n]|\\.)*'/g);
  const words = [...new Set(literals.flatMap((text) => text.match(/[a-z][\w.:-]{0,28}\w/gi) || []))];
  const table = (head) => `<table>${head}<tbody>${ROWS}</tbody></table>`;
  const page = (s) => s;
  const inHtml = (a) => `<button ${a}><i></i></button><a href="/x" ${a}><i></i></a><h2 ${a}></h2>${table(`<thead ${a}></thead>`)}<video controls src="a.mp4" ${a}></video><svg role="img" ${a}></svg><img src="a.png" ${a} /><input type="text" ${a} />`;
  const ATTR_RULES = ["button-name", "link-name", "heading-has-content", "table-headers", "media-has-caption", "role-img-name", "image-alt", "label"].map((rule) => `a11y-${rule}`);
  const between = (form) => `<div><h1>a</h1>${form}<h4>b</h4>${table(form)}</div>`;
  const PART_RULES = ["a11y-heading-order", "a11y-table-headers"];
  const inVue = (s) => `<template><div>\n${s}\n</div></template>`;
  const inJsx = (s) => `export const A = () => <div>\n${s}\n</div>;`;
  // [file, around, line, rules, the names that the table gives to the form]
  const attrs = namesOf((row) => row.attr);
  const RUNS = [
    ["a.html", page, (w) => inHtml(`${w}="a"`), ATTR_RULES, attrs],
    ["a.html", page, (w) => inHtml(`th:${w}="a"`), ATTR_RULES, [...attrs, ...THYMELEAF_ATTRS.split(" ")]],
    ["a.component.html", page, (w) => inHtml(`[${w}]="a"`), ATTR_RULES, attrs],
    ["a.vue", inVue, (w) => inHtml(`:${w}="a"`), ATTR_RULES, attrs],
    ["a.svelte", page, (w) => inHtml(`${w}={a}`), ATTR_RULES, attrs],
    ["a.tsx", inJsx, (w) => inHtml(`${w}={a}`), ATTR_RULES, attrs],
    ["a.html", page, (w) => between(`{% ${w} "a" %}{% end${w} %}`), PART_RULES, namesOf((row) => row.form.startsWith("{%"))],
    ["a.html", page, (w) => between(`{{ ${w} }}`), PART_RULES, namesOf((row) => row.form.startsWith("{{"))],
    ["a.html", page, (w) => between(`{{ ${w}("a") }}`), PART_RULES, namesOf((row) => row.form.startsWith("{{"))],
    ["a.html", page, (w) => between(`<%= ${w} "a" %>`), PART_RULES, namesOf((row) => row.form.startsWith("<%"))],
    ["a.html", page, (w) => between(`@${w}("a")`), PART_RULES, namesOf((row) => row.form.startsWith("@"))],
    ["a.html", page, (w) => between(`{${w} file="a"}`), PART_RULES, namesOf((row) => row.where === "Smarty")],
    ["a.html", page, (w) => between(`<?php ${w}("a"); ?>`), PART_RULES, namesOf((row) => row.form.startsWith("<?"))],
    ["a.html", page, (w) => between(`<#${w} "a">`), PART_RULES, namesOf((row) => row.form.startsWith("<#"))],
    ["a.html", page, (w) => between(`<!--${w} "a"-->`), PART_RULES, namesOf((row) => row.form.startsWith("<!--"))],
  ];
  const taken = [];
  for (const [file, around, line, rules, given] of RUNS) {
    const before = around("\u0001").split("\u0001")[0].split("\n").length;
    const isSilentAlone = (rule, word) => !scan(around(line(word)), file).some((f) => f.ruleId === `dsaf/${rule}`);
    for (let from = 0; from < words.length; from += 500) {
      const part = words.slice(from, from + 500);
      const found = new Set(scan(around(part.map(line).join("\n")), file).map((f) => `${f.line - before} ${f.ruleId.replace(/^dsaf\//, "")}`));
      part.forEach((word, i) => {
        const silent = rules.filter((rule) => !found.has(`${i} ${rule}`));
        const own = (rule) => `${OWN_ATTRS[""]} ${OWN_ATTRS[rule] || ""}`.split(" ");
        const name = word.toLowerCase();
        // Alone too: a word such as `else` on another line can put this line in a branch.
        for (const rule of silent) if (!isIn(given, name) && !(rules === ATTR_RULES && isIn(own(rule), name)) && isSilentAlone(rule, word)) taken.push(`${rule}: ${file} ${line(word).slice(0, 60)}`);
      });
    }
  }
  return taken;
}

// Two conditions on one name exclude each other until an assignment to it. Every form of the table, and the same with another name.
{
  const ONE = '<p id="r">1</p>';
  const TWO = '<p id="r">2</p>';
  const JINJA = ["{% if a %}", "{% endif %}", "{% if not a %}"];
  const ENGINES = {
    PHP: ["<?php if ($a): ?>", "<?php endif; ?>", "<?php if (!$a): ?>"],
    ERB: ["<% if a %>", "<% end %>", "<% unless a %>"],
    Blade: ["@if($a)\n", "\n@endif\n", "\n@if(!$a)\n"],
    Razor: ["@if (a) {\n", "\n}\n", "\n@if (!a) {\n"],
    Jinja: JINJA,
    Django: JINJA,
    Liquid: ["{% if a %}", "{% endif %}", "{% unless a %}"],
    Go: ["{{ if $a }}", "{{ end }}", "{{ if not $a }}"],
    Smarty: ["{if $a}", "{/if}", "{if !$a}"],
    FreeMarker: ["<#if a>", "</#if>", "<#if !a>"],
    JSTL: ['<c:if test="${a}">', "</c:if>", '<c:if test="${!a}">'],
  };
  // An output, a call, a condition, a loop, an include and a URL are no assignment, also when they have the name.
  const OTHER = {
    PHP: ["<?= $a ?>", "<?= f($a) ?>", "<?php f($a); ?>", "<?php $b = $a; ?>", "<?php if ($a == 1): ?>x<?php endif; ?>", "<?php foreach ($a as $b): ?>x<?php endforeach; ?>", "<?php include 'a.php'; ?>", "<?php $b[$a] = 1; ?>", "<?php f(['a' => $a]); ?>", "<?php // $a = 1 ?>", "<?php f('$a = 1'); ?>"],
    ERB: ["<%= a %>", "<%= a.b(1) %>", "<% f(a) %>", "<% b = a %>", "<% if a == 1 %>x<% end %>", "<% a.each do |b| %>x<% end %>", '<%= render "a" %>', "<%= link_to a, a_path(a) %>", "<%= f a: 1 %>"],
    Blade: ["{{ $a }}", "{!! f($a) !!}", "@json($a)", "@include('x', ['a' => $a])", "@foreach($a as $b)\nx\n@endforeach", "@if($a == 1)\nx\n@endif"],
    Razor: ["@a", "@a.B(1)", "@Foo(a)", "<b>a = 1; b</b>", "@Html.Raw(a)", '@Url.Action("a", new { a = 1 })', "@if (a == 1) { <b>x</b> }", "@foreach (var b in a) { <b>x</b> }", "<b title='a = 1;'>x</b>", "<script>a = 1;</script>"],
    Jinja: ["{{ a }}", "{{ f(a) }}", "{% include 'a' %}", "{% if a == 1 %}x{% endif %}", "{% for b in a %}x{% endfor %}", "{% set b = a %}", "{% set b = 1 if a == 1 else 2 %}"],
    Django: ["{% url 'a' a.pk %}", "{% trans 'a' %}", "{% blocktrans with b=a %}x{% endblocktrans %}", "{% url 'a' as b %}", "{% include 'x' with a=1 %}", "{{ a|date:'Y' }}"],
    Liquid: ["{{ a | f }}", "{% assign b = a %}", "{% render 'x', a: a %}", "{% for b in a %}x{% endfor %}"],
    Go: ["{{ $a }}", "{{ $b := $a }}", "{{ f $a }}", '{{ .Date.Format "2006" }}', "{{ range $b := $a }}x{{ end }}", '{{ partial "x" $a }}', "{{ with $a }}x{{ end }}"],
    Smarty: ["{$a}", "{$b = $a}", "{f a=$a}", "{include file='x' a=1}", "{foreach $a as $b}x{/foreach}", "{if $a == 1}x{/if}"],
    FreeMarker: ["${a}", "<#assign b = a>", "<@f a/>", "<@f a=1/>", "<#list a as b>x</#list>", "<#if a == 1>x</#if>"],
    JSTL: ['<c:out value="${a}"/>', '<fmt:message key="a"/>', '<c:url value="/a" var="b"/>', '<c:set var="b" value="${a}"/>', '<c:forEach items="${a}" var="b">x</c:forEach>', '<f:x a="${a}"/>'],
  };
  const engineOf = (where) => /^\w+/.exec(where)[0];
  const page = (where, between) => {
    const [open, close, not] = ENGINES[engineOf(where)];
    // A statement of Razor stands in the block.
    return where.includes("in `@if") ? `${open}${ONE}\n${between}${close}${not}${TWO}${close}` : `${open}${ONE}${close}\n${between}\n${not}${TWO}${close}`;
  };
  const push = (sign, where, between) => given.push(["a.html", `${sign}a11y-no-duplicate-id`, `<main>\n${page(where, between)}\n</main>\n`]);
  for (const { where, forms } of ASSIGNED) {
    push("-", where, "");
    for (const form of forms) for (const [name, sign] of [["a", "+"], ["b", "-"], ["aa", "-"]]) push(sign, where, form.replace("NAME", name));
  }
  for (const [where, list] of Object.entries(OTHER)) for (const form of list) push("-", where, form);
  // Angular: a template cannot give a value to a name of the component.
  for (const form of ["{{ a = 1 }}", "@for (b of a; track b.id) { <b>x</b> }", "@let b = a;", "@if (a.x; as b) { <b>x</b> }", '<b (click)="a = 1"></b>']) given.push(["a.component.html", "-a11y-no-duplicate-id", `@if (a) { ${ONE} }\n${form}\n@if (!a) { ${TWO} }\n`]);
}
// A click that only gives the focus to a field: every way to name the field and to read it, and another name.
{
  const FILES = { React: ["a.tsx", component], Solid: ["a.tsx", component], Vue: ["a.vue", (s) => `<template>${s}</template>`], Svelte: ["a.svelte", (s) => s], Angular: ["a.component.html", (s) => s], Alpine: ["a.html", (s) => `<main>${s}</main>`], HTML: ["a.html", (s) => `<main>${s}</main>`] };
  const ON = { "a.tsx": (c) => `onClick={() => ${c}}`, "a.vue": (c) => `@click="${c}"`, "a.svelte": (c) => `onclick={() => ${c}}`, "a.component.html": (c) => `(click)="${c}"` };
  for (const { where, form, read } of FIELD_NAMES) {
    const [file, around] = FILES[/^\w+/.exec(where)[0]];
    for (const text of read) {
      for (const [name, sign] of [["a", "-"], ["b", "+"]]) {
        const field = text.replace("NAME", name).replaceAll('"', "'");
        for (const body of [`${field}.focus()`, `${field} && ${field}.focus()`, `${field}?.focus()`]) {
          const handler = where === "HTML" ? `onclick="${body}"` : (ON[file] || ((c) => `@click="${c}"`))(body);
          given.push([file, `${sign}a11y-click-events-have-key-events`, `${around(`<div ${handler}><input ${form.replace("NAME", "a")} aria-label="x" /></div>`)}\n`]);
        }
      }
    }
  }
}
/** Every pattern of the tables on a long run of one piece of code: [milliseconds, head, piece], the slowest first. */
export function timesOfPatterns(n) {
  const LONG = " ".repeat(40);
  const PIECES = ["a, ", "$a, ", "a.", "a[", "(", "[", "{", "{{ ", "{% ", "<", "<% ", "<c:set a='b' ", "a = ", "a\n", ";\n", '"', "\t"].concat(["", "$a,", "10001,", "a = 1;", "'a' => 1,", "a", ", a", "{% set a"].map((text) => `${LONG}${text}\n`), `a${LONG}=${LONG}1;`);
  const patterns = GIVEN.flatMap((row) => ["call", "comment", "value"].filter((key) => row[key] instanceof RegExp).map((key) => new RegExp(row[key].source.replaceAll("NAME", "(?:include|render)"), `${row[key].flags.replace("g", "")}g`)));
  const times = [];
  for (const head of ["", "@if (a) { ", "<?php $b = array(", "<% ", "{% set ", "{{ ", "<c:set ", "@php ", "<#assign "]) {
    for (const piece of PIECES) {
      const text = `${head}${piece.repeat(n)}\nend`;
      const from = performance.now();
      assignedNames(text, () => false);
      for (const re of patterns) text.match(re);
      times.push([Math.round(performance.now() - from), head, piece]);
    }
  }
  return times.sort((a, b) => b[0] - a[0]);
}

if (process.argv[1]?.endsWith("a11y-given.mjs")) console.log([docsTable(), assignedTable(), fieldTable()].join("\n\n"));
