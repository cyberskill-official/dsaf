/**
 * The border of what the accessibility rules take as given (docs/concepts.md): random calls, filters, directives, operators and
 * statements that look like the exempt ones and are not. Commit 6a797cd, from before these exemptions, reports the rule in every
 * one of them (measured on 16 seeds, 100,000 cases), and so must the rules here. The seed is fixed, so each run has the same cases.
 *
 * Each case: [file name, rule that must report, source].
 */
import { GIVEN } from "../../skill/scripts/lib/a11y-given.mjs";

let seed = 20261;
const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
const pick = (list) => list[random(list.length)];
const some = (n, make) => Array.from({ length: n }, make);

// Names that hold the name of an include, a field or a slot, and names that do not.
const NAMES = ["title", "price", "body", "head", "includes", "included", "include_path", "blocks", "block_title", "blocktrans", "renders", "render_price", "rendered", "partials", "partial_url", "yields", "yield_value", "slots_left", "slot_count", "components", "component_name", "templates", "outlets", "sections", "extends_to", "text", "my_field", "field_name", "widget_id", "select_all", "input_value", "check_boxes"];
const KEYS = ["include", "block", "render", "partial", "component", "slot", "yield", "content_for", "template"];
const STRINGS = ['"a"', "'b'", '"include"', "'render(a)'", '"{x}"', "'yield'"];
const OPERATORS = ["+", "-", "*", "==", "!=", ">", "&&", "||"];
const value = (depth = 0) => {
  const kind = random(depth > 2 ? 3 : 8);
  if (kind < 2) return pick(NAMES);
  if (kind === 2) return pick(STRINGS);
  if (kind === 3) return `${pick(NAMES)}.${pick([...NAMES, ...KEYS])}`;
  if (kind === 4) return `${pick(NAMES)}(${value(depth + 1)})`;
  if (kind === 5) return `${pick(NAMES)}.${pick(NAMES)}(${value(depth + 1)}, ${value(depth + 1)})`;
  if (kind === 6) return `${value(depth + 1)} ${pick(OPERATORS)} ${value(depth + 1)}`;
  return `${pick(NAMES)} ? ${value(depth + 1)} : ${value(depth + 1)}`;
};
// An exempt call with something beside it, which makes a value of it.
const nearly = (call) => pick([() => `${call}.${pick(NAMES)}`, () => `${call} ${pick(OPERATORS)} ${value(1)}`, () => `${pick(NAMES)}(${call})`, () => `${value(1)} ${pick(OPERATORS)} ${call}`, () => `${call} ? ${value(1)} : ${value(1)}`, () => `${call}[0]`])();
const filter = () => pick(["upper", "trans", "date('Y')", "safe", "raw", "t", "default('include')", "length", "asset_url", "render_it", "include"]);

const OUTPUTS = {
  mustache: () => pick([() => `{{ ${value()} }}`, () => `{{ ${value()} | ${filter()} }}`, () => `{{{ ${pick(NAMES)} }}}`, () => `{{ ${nearly(pick(["include('a')", "block('a')", "render(a)", "component('a')"]))} }}`, () => `{{ ${pick(KEYS)}.${pick(NAMES)} }}`, () => `{{ ${pick(NAMES)} ${pick(NAMES)} ${pick(STRINGS)} }}`, () => `$\{{ ${pick(NAMES)} }}`])(),
  tag: () => pick([() => `{% ${pick(NAMES)} ${value()} %}`, () => `{% ${pick(["blocktrans", "blocktranslate"])} %}a{% end${"blocktrans"} %}`, () => `{% ${pick(NAMES)} %}`, () => `{% ${pick(["set", "assign"])} ${pick(NAMES)} = ${pick(STRINGS)} %}`, () => `{% if ${value()} %}<i></i>{% endif %}`, () => `{% trans ${pick(STRINGS)} %}`])(),
  erb: () => pick([() => `<%= ${value()} %>`, () => `<%= ${nearly(pick(["render('a')", "yield(:a)", "content_for(:a)", "f.text_field(:a)", "partial('a')"]))} %>`, () => `<%- ${value()} %>`, () => `<%= ${pick(NAMES)} :a, b: 1 %>`, () => `<% ${pick(NAMES)} = ${value()} %>`, () => `<% if ${pick(NAMES)} %><i></i><% end %>`, () => `<%= ${pick(KEYS)}.${pick(NAMES)} %>`])(),
  php: () => pick([() => `<?= ${value()} ?>`, () => `<?php echo ${value()}; ?>`, () => `<?php ${pick(NAMES)}(${value()}); ?>`, () => `<?php $a = include 'a.php'; ?>`, () => `<?= ${nearly("$this->render('a')")} ?>`, () => `<?php if ($${pick(NAMES)}): ?><i></i><?php endif; ?>`, () => `<?= $${pick(NAMES)}['${pick(KEYS)}'] ?>`, () => `<?php the_${pick(NAMES)}(); ?>`])(),
  at: () => pick([() => `@${pick(NAMES)}(${value()})`, () => `@${pick(["Model", "ViewBag", "Html", "Url"])}.${pick([...NAMES, "Raw", "DisplayFor", "Encode"])}(${pick(STRINGS)})`, () => `@{ var a = ${pick(STRINGS)}; }`, () => `@${pick(["can", "error", "role", "env", "csrf", "json", "lang", "class", "section", "push"])}('a')`, () => `@await ${pick(["Foo", "Db.Load", "Html.PartialCount"])}("a")`, () => `{!! $${pick(NAMES)} !!}`, () => `{{ $${pick(["slots", "slot_name", "title"])} }}`, () => `{{ Form::${pick(["label", "open", "close", "token"])}('a') }}`])(),
  angle: () => pick([() => `<#if ${pick(NAMES)}><i></i></#if>`, () => `<#assign ${pick(NAMES)} = 1>`, () => `<#list ${pick(NAMES)} as a><i></i></#list>`, () => `<#${pick(["setting a=1", "import 'a' as b", "flush", "local a=1"])}>`, () => `<@${pick(NAMES)}.${pick(NAMES)} a="b" />`, () => `$\{${pick(NAMES)}.${pick(KEYS)}}`, () => `[[$\{${pick(NAMES)}}]]`, () => `[(${"$"}{${pick(NAMES)}})]`])(),
  brace: () => pick([() => `{$${pick(NAMES)}}`, () => `{$${pick(NAMES)}.${pick(KEYS)}|upper}`, () => `{${pick(NAMES)} file='a'}`, () => `{if $${pick(NAMES)}}<i></i>{/if}`, () => `%${pick(["title", "body", "main", "content"])}%`])(),
};
// rule: the page in which it is reported, with a place for the output
const PLACES = {
  "a11y-heading-order": (s) => `<main><h1>a</h1><div>${s}</div><h4>b</h4></main>`,
  "a11y-document-title": (s) => `<!doctype html>\n<html lang="en"><head>${s}</head><body><main>a</main></body></html>`,
  "a11y-landmark-main": (s) => `<!doctype html>\n<html lang="en"><head><title>a</title></head><body><div>${s}</div></body></html>`,
  "a11y-table-headers": (s) => `<table>${s}<tr><td>1</td><td>2</td></tr></table>`,
  "a11y-media-has-caption": (s) => `<video controls src="a.mp4">${s}</video>`,
  "a11y-label": (s) => `<label>a ${s}</label>`,
};
export const boundary = [];
for (const make of Object.values(OUTPUTS)) for (const out of some(120, make)) for (const [rule, form] of Object.entries(PLACES)) boundary.push(["a.html", rule, `${form(out)}\n`]);
// JSX, Svelte and Lit: only `children`, slots and `render…()` as the whole value, or as an arm of `a ? b : c`, `&&` and `||`,
// stand for a heading or a track.
const noArm = (make) => {
  for (;;) {
    const code = make();
    if (!/[?|&]/.test(code)) return code;
  }
};
const VALUES = () => pick([() => value().replaceAll(".slot", ".slotted"), () => noArm(() => nearly(pick(["children", "props.children", "slots.head", "renderHead()", "this.renderHead(a)"]))), () => `${pick(NAMES)}.${pick(["length", "map(f)"])}`, () => `${pick(NAMES)} && ${pick(NAMES)}`])();
for (const code of some(200, VALUES)) {
  boundary.push(["a.tsx", "a11y-heading-order", `export const A = (p) => <main><h1>a</h1><div>{${code}}</div><h4>b</h4></main>;\n`]);
  boundary.push(["a.tsx", "a11y-media-has-caption", `export const A = (p) => <video controls src="a.mp4">{${code}}</video>;\n`]);
  boundary.push(["a.svelte", "a11y-heading-order", `<main><h1>a</h1><div>{${code}}</div><h4>b</h4></main>\n`]);
  boundary.push(["a.svelte", "a11y-heading-order", `<main><h1>a</h1><div>{@html ${code}}</div><h4>b</h4></main>\n`]);
}

// Each name of lib/a11y-given.mjs with a letter more, at its start or end, and attributes that look like the ones that fill an element.
for (const { gives, form, names, value, element } of GIVEN) {
  if (gives === "text" || gives === "nothing") continue;
  for (const name of names) {
    if (name.includes("*") || /^[>#$]/.test(name)) continue;
    const word = name.replace(/[()]/g, "");
    const near = value ? `${word}z${name.endsWith(")") ? "()" : ""}` : pick([() => `${word}z`, () => word.replace(/([\w-]+)$/, "z$1")])();
    const out = form.replace("NAME", near);
    if (value) boundary.push(["a.tsx", "a11y-heading-order", `export const A = (p) => <main><h1>a</h1><div>${out}</div><h4>b</h4></main>;\n`]);
    // Another tag of a tag library is a component in a label and a table: `<form:input>`.
    else for (const rule of element ? ["a11y-heading-order"] : ["a11y-heading-order", "a11y-label", "a11y-table-headers"]) boundary.push(["a.html", rule, `${PLACES[rule](out.startsWith("<div") ? `${out}</div>` : out)}\n`]);
  }
}
const TRIGGER = () => pick(["click", "revealed", "every 2s", "intersect", "load, click", "load from:body", "load[a]", "loaded", "keyup changed delay:1s", "sse:a", "submit"]);
const ATTR = () =>
  pick([
    () => `hx-get="/a" hx-trigger="${TRIGGER()}"`,
    () => 'hx-get="/a"',
    () => `hx-${pick(["post", "put", "boost", "swap", "vals"])}="/a" hx-trigger="load"`,
    () => `data-${pick(["src", "load", "remote", "url", "include", "content", "page", "view"])}="${pick(["a.html", "/a", "a.php"])}"`,
    () => `${pick(["include", "src", "href", "load", "th:object", "th:with", "ng-model", "ng-init", "x-data"])}="a.html"`,
    () => `${pick(["th:replace", "th:insert", "ng-include", "layout:fragment", "w3-include-html"])}=""`,
  ])();
for (const attr of some(120, ATTR)) {
  boundary.push(["a.html", "a11y-heading-order", `<main><h1>a</h1><div ${attr}></div><h4>b</h4></main>\n`]);
  boundary.push(["a.html", "a11y-table-headers", `<table><thead ${attr}></thead><tr><td>1</td><td>2</td></tr></table>\n`]);
  boundary.push(["a.html", "a11y-button-name", `<button type="button" ${attr}><i class="x"></i></button>\n`]);
}
// A label whose `for` is another text than the id.
const ID = () => pick([() => `${pick(["a", "b"])}-{{ ${value(2)} }}`, () => `{{ ${value(2)} }}`, () => `<?= $${pick(NAMES)} ?>`, () => `${pick(["a", "b"])}<%= ${pick(NAMES)} %>`])().replaceAll('"', "'");
for (const [a, b] of some(200, () => [ID(), ID()])) if (a.replace(/\s/g, "") !== b.replace(/\s/g, "")) boundary.push(["a.html", "a11y-label", `<p><label for="${a}">a</label><input type="text" id="${b}"></p>\n`]);

// Clicks: a test on the target with an operator, a comparison or a statement that makes it another one.
const T = () => pick(["e.target", "(e.target as HTMLElement)", "e.target!"]);
const FIND = () => `${T()}.closest("button")`;
const TEST = () => pick([FIND, () => `${T()}.matches("button")`, () => 'e.target.tagName === "BUTTON"'])();
const HANDLERS = [
  () => pick([() => `if (${FIND()} !== ${pick(["undefined", "false", "a"])}) go();`, () => `if (${FIND()} === ${pick(["undefined", "false", "a"])}) return; go();`])(),
  () => `if (${FIND()} ${pick(["===", "=="])} ${pick(["null", "undefined", "false", "a"])}) go();`,
  () => `if (${pick(["!(", "!!(", "Boolean(", "!Boolean("])}${FIND()})) ${pick(["go()", "return a && go()", "{ go(); }"])};`,
  () => `if (${TEST()}) ${pick(["return", "{ return; }"])}; go();`,
  () => `if (${TEST()} ${pick(["||", "??", ", ", "? 0 :", "|", "^", "+"])} ${value()}) go();`,
  () => `if (!${FIND()} ${pick(["&&", "??", "=== null &&", "!== null &&", "&", "|"])} ${value()}) return; go();`,
  () => `const b = ${FIND()} ${pick(["?? e.currentTarget", "|| e.currentTarget", "=== null", "?? a", "? 0 : 1", "|| go()"])}; if (!b) return; go();`,
  () => `const b = ${FIND()}${pick(["?.dataset.id", ".parentElement", "?.disabled"])}; if (b ${pick(["!==", "==="])} ${pick(STRINGS)}) go();`,
  () => `const b = ${FIND()}; if (${pick(["b === null", "null === b", "!b", "b == undefined", "typeof b", "b === a", "a || b", "!!b === false"])}) go();`,
  () => `const b = ${FIND()}; if (${pick(["b", "b !== null", "b != null", "b && a"])}) ${pick(["return; go()", "a(); go()", "a(); else go()", "{ a(); } go()", "{ a(); } else { go(); }"])};`,
  () => `${TEST()} ${pick(["|| go()", "&& a(), go()", "&& a(); go()", "&& a() || go()", "? a() : go()", "&& a()\n go()"])};`,
  () => `${pick(["go()", "const c = go()", "a.b = 1", "await go()", "if (a) go()"])}; if (!${FIND()}) return; go();`,
  () => `if (!${pick(["e.currentTarget", "a", "e.target.parentElement", "e.relatedTarget"])}.closest("button")) return; go();`,
  () => `if (!e.target.closest(${pick(['"div"', '".card"', "a", '"button, div"', '"*"', '"span"', "`${a}`"])})) return; go();`,
];
for (const make of HANDLERS) for (const code of some(40, make)) boundary.push(["a.tsx", "a11y-click-events-have-key-events", `export const A = (p) => <div className="card" onClick={(e) => { ${code} }}><span>{p.a}</span><button type="button" onClick={p.f}>x</button></div>;\n`]);

// Conditions: between the two branches stands something that can change `a`; loops: the block gets a value.
const ONE = '<p id="r">1</p>';
const TWO = '<p id="r">2</p>';
const between = {
  php: [(s) => `<?php if ($a): ?>${ONE}<?php endif; ${s}; if (!$a): ?>${TWO}<?php endif; ?>`, () => pick([() => `$a ${pick(["=", "+=", ".=", "??=", "-=", "*="])} ${value()}`, () => pick(["$a++", "--$a", "$a[] = 1", "[$a, $b] = $c", "list($b, $a) = $c", "foreach ($c as $a) { }", "$b = &$a"]), () => `${pick(NAMES)}(${value()}, $a)`, () => `$a->${pick(NAMES)}(${value()})`, () => `$b = ${pick(NAMES)}($a)`])()],
  ejs: [(s) => `<% if (a) { %>${ONE}<% } ${s}; if (!a) { %>${TWO}<% } %>`, () => pick([() => `a ${pick(["=", "+=", "||=", "??=", "-="])} ${value()}`, () => pick(["a++", "--a", "[a, b] = c", "({ a } = c)", "var a = 1"]), () => `${pick(NAMES)}(${value()}, a)`, () => `a.${pick(NAMES)}(${value()})`])()],
  jstl: [(s) => `<c:if test="\${a}">${ONE}${s}</c:if><c:if test="\${!a}">${TWO}</c:if>`, () => pick([() => `<c:set var="a" value="${pick(["1", "${b > 1}", "${a}"])}"/>`, () => `<${pick(["c:remove", "c:catch", "fmt:message", "x:parse", "s:set"])} ${pick(["var", "name"])}='a'/>`, () => `<c:import url="${pick(["/x", "a.jsp"])}" var="a"/>`])()],
  razor: [(s) => `@if (a) {\n${ONE}\n${s}\n}\n@if (!a) {\n${TWO}\n}`, () => pick([() => `a ${pick(["=", "+=", "??=", "-="])} ${pick(NAMES)};`, () => pick(["a++;", "--a;", "Toggle(ref a);", "a.Clear();", "var b = a;", "<b>x</b> a = 1;"]), () => `@{ a = ${pick(NAMES)}; }`])()],
  jinja: [(s) => `{% if a %}${ONE}{% endif %}${s}{% if not a %}${TWO}{% endif %}`, () => pick([() => `{% ${pick(["set", "assign"])} a = ${value()} %}`, () => `{% ${pick(NAMES)} a %}`, () => `{% ${pick(NAMES)} ${value()} as a %}`, () => `{{ a.${pick(["pop", "append", "update"])}(${value()}) }}`, () => `{% do a.append(${value()}) %}`])()],
};
for (const [form, make] of Object.values(between)) for (const code of some(80, make)) boundary.push(["a.html", "a11y-no-duplicate-id", `${form(code)}\n`]);
for (const name of [...NAMES, "find_each", "in_groups_of(3)", "reverse_each", "f.fields_for :a,", "collection_check_boxes(:a)"]) {
  boundary.push(["a.html", "a11y-no-duplicate-id", `<% b.${name} do |a| %><% if a %>${ONE}<% else %>${TWO}<% end %><% end %>\n`]);
  if (/^\w+$/.test(name)) boundary.push(["a.html", "a11y-no-duplicate-id", `<?php ${name}(function ($a) { ?><?php if ($a) { ?>${ONE}<?php } else { ?>${TWO}<?php } ?><?php }, $b); ?>\n`], ["a.html", "a11y-no-duplicate-id", `{{#${name} b as |a|}}{{#if a}}${ONE}{{else}}${TWO}{{/if}}{{/${name}}}\n`]);
}
