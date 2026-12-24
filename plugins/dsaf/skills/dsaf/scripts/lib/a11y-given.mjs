/**
 * What the static accessibility rules take as given: the forms that can bring something into a page from a place the file does not
 * show. When a heading, a title, a header row, a track, a control, a label or a name is missing, a rule asks here, and reports it
 * when none of these forms is in that place. docs/concepts.md has the same list ("The forms"), and tests/rules/a11y-given.mjs
 * compares the two and runs every form. A form that is not here excuses nothing.
 *
 * A row: `gives` says what the form can bring, `where` is the engine or framework, `form` is how it is written, with NAME in the
 * place of each of the `names`, `*` in a name being any word. How the rules find it, one of:
 *   code     a tag of a server template that starts as `form` does. Tested on its statements without comments, with `""` for
 *            a string and `()` for what is in parentheses.
 *   call     a pattern for the text of the file, where the form has no closing sign of its own
 *   element  the name of a tag; attr: the name of an attribute, with a value unless `isBare` (isFilled)
 *   comment  the start of a comment
 *   value    what is between the braces
 *   tail     the last word of the name of a component
 */
import { CODE_PART_RE } from "./source-lexer.mjs";

const RAILS_FIELDS =
  "check_box checkbox collection_check_boxes collection_checkboxes collection_radio_buttons collection_select color_field date_field date_select datetime_field datetime_local_field datetime_select email_field file_field grouped_collection_select month_field number_field password_field phone_field radio_button range_field rich_text_area rich_textarea search_field select telephone_field text_area text_field textarea time_field time_select time_zone_select url_field week_field weekday_select";
const RAILS_TAGS =
  "check_box_tag checkbox_tag color_field_tag date_field_tag datetime_field_tag datetime_local_field_tag email_field_tag file_field_tag month_field_tag number_field_tag password_field_tag phone_field_tag radio_button_tag range_field_tag search_field_tag select_tag telephone_field_tag text_area_tag text_field_tag textarea_tag time_field_tag url_field_tag week_field_tag select_date select_datetime select_day select_hour select_minute select_month select_second select_time select_year";
const LARAVEL_FIELDS =
  "Form::checkbox Form::color Form::date Form::datetime Form::datetimeLocal Form::email Form::file Form::input Form::month Form::number Form::password Form::radio Form::range Form::search Form::select Form::selectMonth Form::selectRange Form::selectYear Form::tel Form::text Form::textarea Form::time Form::url Form::week";
const RAZOR_FIELDS =
  "Html.CheckBox Html.CheckBoxFor Html.DropDownList Html.DropDownListFor Html.Editor Html.EditorFor Html.EnumDropDownListFor Html.ListBox Html.ListBoxFor Html.Password Html.PasswordFor Html.RadioButton Html.RadioButtonFor Html.TextArea Html.TextAreaFor Html.TextBox Html.TextBoxFor";
// What can follow the name of a Ruby helper: `render "a"`, `yield`, `yield(:a) if b`.
const RUBY_ARGS = /(?:$| ?\(\)(?:$| (?:if|unless|do)\b)| (?!and\b|or\b)[":@\w])/.source;
// The same where it needs an argument: `f.label :a`, and not `item.label`.
const RUBY_CALL = /(?: ?\(\)(?:$| (?:if|unless|do)\b)| (?!and\b|or\b)[":@\w])/.source;
const CALL_START = /(?<![\w."'@])/.source;

export const GIVEN = [
  // ---- a part of the page: anything can be in it ----
  { gives: "part", where: "React, Astro, Lit", form: "{NAME}", names: ["children", "slot", "slots", "slots.*", "slots.*()", "render()", "render*()"], value: /^\s*(?:[\w$]+\??\.)*(?:children|slots?(?:\??\.\w+)?(?:\??\.?\([^()]*\))?|render(?:[A-Z]\w*)?(?:\?\.)?\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))\s*$/ },
  { gives: "part", where: "Svelte", form: "{@NAME a()}", names: ["render"], value: /^\s*@NAME\s/ },
  { gives: "part", where: "Django, Jinja, Liquid, Nunjucks, Twig", form: '{% NAME "a" %}', names: "block component embed extends include partial render section slot", code: /^NAME(?: |$)/ },
  { gives: "part", where: "Twig", form: '{{ NAME("a") }}', names: "block component include render", code: /^NAME ?\(\)$/ },
  { gives: "part", where: "Twig", form: '{{ NAME("a")|raw }}', names: "block component include render", code: /^NAME ?\(\) ?\| ?raw$/ },
  { gives: "part", where: "Handlebars, Mustache", form: "{{NAME a}}", names: "> #>", code: /^NAME ?[^\s}]/ },
  { gives: "part", where: "Ember, Handlebars; Blade", form: "{{ NAME }}", names: "yield outlet $slot", code: /^NAME$/ },
  { gives: "part", where: "Go, Hugo", form: '{{ NAME "a" . }}', names: "block partial template", code: /^NAME ""[\w.$ ()"]*$/ },
  { gives: "part", where: "ERB", form: '<%= NAME "a" %>', names: "content_for partial render yield", code: new RegExp(`^NAME${RUBY_ARGS}`) },
  { gives: "part", where: "EJS", form: '<%- NAME("a") %>', names: "include", code: /^NAME ?\(\)$/ },
  { gives: "part", where: "EJS", form: '<%- await NAME("a") %>', names: "include", code: /^await NAME ?\(\)$/ },
  { gives: "part", where: "JSP", form: '<%@ NAME file="a" %>', names: "include", code: /^NAME / },
  { gives: "part", where: "PHP", form: '<?php NAME "a.php"; ?>', names: "include include_once require require_once", code: /^NAME(?: ?["($]| \w)/ },
  { gives: "part", where: "WordPress", form: "<?php NAME(); ?>", names: "get_footer get_header get_sidebar get_template_part", code: /^NAME ?\(\)$/ },
  { gives: "part", where: "PHP", form: '<?= $view->NAME("a") ?>', names: "include partial render", code: /^(?:(?:=|echo) ?)?\$\w+->NAME ?\(\)$/ },
  { gives: "part", where: "Blade", form: '@NAME("a")', names: "component extends include includeFirst includeIf includeUnless includeWhen livewire yield", call: new RegExp(`${CALL_START}@NAME\\s*\\(`) },
  { gives: "part", where: "Razor", form: '@NAME("a")', names: "Html.Partial RenderBody RenderPage RenderSection", call: new RegExp(`${CALL_START}@NAME\\s*\\(`) },
  { gives: "part", where: "Razor", form: '@await NAME("a")', names: "Component.InvokeAsync Html.PartialAsync RenderSectionAsync", call: new RegExp(`${CALL_START}@await\\s+NAME\\s*\\(`) },
  { gives: "part", where: "gulp-file-include", form: '@@NAME("a")', names: "include", call: new RegExp(`${CALL_START}@@NAME\\s*\\(`) },
  { gives: "part", where: "Smarty", form: '{NAME file="a"}', names: "block extends include", call: /\{NAME\s+(?:\w+=|["'])[^{}]*\}/ },
  { gives: "part", where: "FreeMarker", form: '<#NAME "a">', names: "include nested", call: /<#NAME\b[^<>]*>/ },
  { gives: "part", where: "JSP, Tiles, JSF, ESI", form: '<NAME a="b"/>', names: "c:import esi:include jsp:include tiles:insertAttribute tiles:insertDefinition tiles:insertTemplate ui:include ui:insert", element: true },
  { gives: "part", where: "Razor", form: '<NAME name="a" />', names: "partial vc:*", element: true },
  { gives: "part", where: "Server-side includes and build tools", form: '<!--NAME "a.html"-->', names: "#include @extends @include @partial TMPL_INCLUDE include partial", comment: /^<!--\s*NAME(?![\w-])/i },
  { gives: "part", where: "Build tools", form: "<!--NAME:a.html-->", names: "include partial", comment: /^<!--\s*NAME:/i },
  { gives: "part", where: "Vite", form: "<!--NAME-->", names: "app-head app-html ssr-outlet", comment: /^<!--\s*NAME\s*-->/i },
  { gives: "part", where: "Thymeleaf", form: '<div NAME="a">', names: "data-layout-decorate data-layout-fragment data-th-include data-th-insert data-th-replace layout:decorate layout:fragment th:include th:insert th:replace", attr: true },
  { gives: "part", where: "AngularJS, W3.JS", form: '<div NAME="a">', names: "data-ng-include ng-include w3-include-html", attr: true },
  { gives: "part", where: "AngularJS", form: "<div NAME>", names: "data-ng-view ng-view ui-view", attr: true, isBare: true },
  { gives: "part", where: "htmx", form: '<div NAME="a" hx-trigger="load">', names: "data-hx-get hx-get", attr: true, isLoad: true },
  // ---- HTML, but no part of the page: no heading and no landmark is expected in it ----
  { gives: "html", where: "Vue; Alpine; React; Angular; Lit", form: '<div NAME="a">', names: "v-html x-html children dangerouslySetInnerHTML innerHTML", attr: true },
  { gives: "html", where: "Thymeleaf, AngularJS", form: '<div NAME="a">', names: "data-ng-bind-html data-th-utext ng-bind-html th:utext", attr: true },
  { gives: "html", where: "Astro", form: "<div NAME={a}>", names: "set:html", attr: true },
  { gives: "html", where: "Svelte", form: "{@NAME a}", names: "html", value: /^\s*@NAME\s/ },
  // ---- a text, which can be a name ----
  { gives: "text", where: "Vue; Alpine; DOM properties", form: '<div NAME="a">', names: "v-text v-t x-text innerText textContent", attr: true },
  { gives: "text", where: "Astro", form: "<div NAME={a}>", names: "set:text", attr: true },
  { gives: "text", where: "Thymeleaf, AngularJS", form: '<div NAME="a">', names: "data-ng-bind data-th-errors data-th-text ng-bind th:errors th:text", attr: true },
  { gives: "text", where: "Angular (ngx-translate, Transloco)", form: '<div NAME="a">', names: "translate transloco", attr: true, isDirective: true },
  { gives: "text", where: "Angular (ngx-translate, Transloco)", form: '<div [NAME]="a">', names: "translate transloco", attr: true, isDirective: true },
  { gives: "text", where: "i18next, Fluent", form: '<div NAME="a">', names: "data-i18n data-i18n-aria-label data-i18n-html data-i18n-key data-i18n-text data-i18n-title data-l10n-id", attr: true },
  // ---- a form control, for the `<label>` around it ----
  { gives: "control", where: "Django (widget tweaks)", form: "{% NAME form.a %}", names: "render_field", code: /^NAME / },
  { gives: "control", where: "Twig", form: "{{ NAME(form.a) }}", names: "form_widget", code: /^NAME ?\(\)$/ },
  { gives: "control", where: "Laravel", form: '{{ NAME("a") }}', names: LARAVEL_FIELDS, code: /^NAME ?\(\)$/ },
  { gives: "control", where: "Laravel", form: '{!! NAME("a") !!}', names: LARAVEL_FIELDS, call: /\{!!\s*NAME\s*\(/ },
  { gives: "control", where: "Rails", form: "<%= f.NAME :a %>", names: RAILS_FIELDS, code: new RegExp(`^\\w+\\.NAME${RUBY_CALL}`) },
  { gives: "control", where: "Rails", form: "<%= NAME :a, :b %>", names: `${RAILS_FIELDS} ${RAILS_TAGS}`, code: new RegExp(`^NAME${RUBY_CALL}`) },
  { gives: "control", where: "Razor", form: '@NAME("a")', names: RAZOR_FIELDS, call: new RegExp(`${CALL_START}@NAME\\s*\\(`) },
  { gives: "control", where: "CodeIgniter", form: '<?= NAME("a") ?>', names: "form_checkbox form_dropdown form_input form_multiselect form_password form_radio form_textarea form_upload", code: /^(?:=|echo) ?NAME ?\(\)$/ },
  // ---- a label, for the control beside it ----
  { gives: "label", where: "Django", form: "{{ form.a.NAME }}", names: "label_tag", code: /^[\w.]+\.NAME(?: ?\(\))?$/ },
  { gives: "label", where: "Django, Jinja, Liquid, Nunjucks, Twig", form: '{% NAME "a/label.html" %}', names: "include", call: /\{%-?\s*NAME\s+["'](?:[^"'%{}]*\/)?label(?:\.\w+)*["'][^%{}]*%\}/ },
  { gives: "label", where: "Twig", form: "{{ NAME(form.a) }}", names: "form_label", code: /^NAME ?\(\)$/ },
  { gives: "label", where: "Laravel", form: '{{ NAME("a") }}', names: "Form::label", code: /^NAME ?\(\)$/ },
  { gives: "label", where: "Laravel", form: '{!! NAME("a") !!}', names: "Form::label", call: /\{!!\s*NAME\s*\([^{}]*\}/ },
  { gives: "label", where: "Rails", form: "<%= f.NAME :a %>", names: "label", code: new RegExp(`^\\w+\\.NAME${RUBY_CALL}`) },
  { gives: "label", where: "Rails", form: "<%= NAME :a %>", names: "label label_tag", code: new RegExp(`^NAME${RUBY_CALL}`) },
  { gives: "label", where: "Razor", form: '@NAME("a")', names: "Html.Label Html.LabelFor", call: new RegExp(`${CALL_START}@NAME\\s*\\([^()]{0,400}(?:\\([^()]*\\)[^()]{0,400})*\\)`) },
  { gives: "label", where: "Yii", form: '<?= $form->NAME($model, "a") ?>', names: "label", code: /^(?:=|echo) ?\$\w+->NAME ?\(\)$/ },
  { gives: "label", where: "CodeIgniter", form: '<?= NAME("A", "a") ?>', names: "form_label", code: /^(?:=|echo) ?NAME ?\(\)$/ },
  // ---- components that bring no part of the page: a box around their children, a control, a picture ----
  { gives: "nothing", where: "Name of a component; `motion.h1` to `motion.h6` are headings", form: "<NAME />", names: "*Provider Box Center Col Column Container Flex Fragment Grid HStack KeepAlive Profiler React.Fragment React.Profiler React.StrictMode React.Suspense Row Stack StrictMode Suspense Teleport Transition TransitionGroup VStack animated.* chakra.* keep-alive m.* motion.* ng-container ng-template transition-group", element: true },
  { gives: "nothing", where: "Last word of the name of a component", form: "<NAME />", names: "Avatar Badge Button Checkbox Chip Divider Image Img Input Label Link Loader Picture Select Separator Skeleton Spacer Spinner Switch Textarea FormattedMessage Trans Translation i18n-t", tail: true },
].map((row) => ({ ...row, names: Array.isArray(row.names) ? row.names : row.names.split(" ") }));

const escape = (name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll("\\*", "[\\w$-]+");
const rowsOf = (gives, how) => GIVEN.filter((row) => row.gives === gives && row[how]);
const pattern = (row, how, flags = "", nameOf = (n) => n) => new RegExp(row[how].source.replace("NAME", `(?:${row.names.map((n) => escape(nameOf(n))).join("|")})`), row[how].flags + flags);
const memo = new Map();
const once = (key, make) => memo.get(key) ?? memo.set(key, make()).get(key);

/** The tags of a server template: [{ opener, code }], `::` being `.` in the code. */
export const tagForms = (gives) => once(`tag ${gives}`, () => rowsOf(gives, "code").map((row) => ({ opener: /^(?:\{[{%]|<%[=@-]|<\?)/.exec(row.form)[0], code: pattern(row, "code", "", (n) => n.replace("::", ".")) })));
export const callForms = (gives) => once(`call ${gives}`, () => rowsOf(gives, "call").map((row) => pattern(row, "call", "g")));
export const isGivenComment = (text) => once("comment", () => rowsOf("part", "comment").map((row) => pattern(row, "comment"))).some((re) => re.test(text));
export const isGivenValue = (gives, text) => once(`value ${gives}`, () => rowsOf(gives, "value").map((row) => pattern(row, "value"))).some((re) => re.test(text));
export const isGivenElement = (gives, tag) => once(`element ${gives}`, () => new RegExp(`^(?:${rowsOf(gives, "element").flatMap((row) => row.names.map(escape)).join("|")})$`, "i")).test(tag);
const givenAttr = (gives, name) => once(`attr ${gives}`, () => new Map(rowsOf(gives, "attr").flatMap((row) => row.names.map((n) => [n.toLowerCase(), row])))).get(name);
/** `NavLink`, `nav-link`, `router.Link`: does the name end with one of the words? */
export const endsAsSmallComponent = (tag) =>
  once("tail", () => {
    const words = rowsOf("nothing", "tail").flatMap((row) => row.names.map(escape));
    return new RegExp(`^(?:(?:.*(?:[a-z0-9]|[-_]))?(?:${words.join("|")})|(?:.*-)?(?:${words.join("|").toLowerCase()}))$`);
  }).test(tag);
/**
 * Do the attributes of an element bring this into it? `attrs` are those of parseA11yTagAttributes. htmx only when the element loads
 * itself (`hx-trigger="load delay:1s"`) and the content goes into it, and not into another (`hx-target="#list"`).
 */
export function isFilled(nd, ...gives) {
  return nd.attrs.some((a) =>
    gives.some((what) => {
      const row = givenAttr(what, a.lowerName) ?? givenAttr(what, a.baseName);
      const value = a.kind === "boolean" ? "" : String((a.isDynamic ? a.expr : a.staticVal) ?? "").trim();
      if (!row || !(row.isBare || value)) return false;
      // `translate="no"` is HTML, and `translate={x}` of a component too.
      if (row.isDirective) return !/^(?:yes|no)$/i.test(value) && (a.rawName[0] === "[" || a.isStatic);
      return !row.isLoad || loadsItself(nd);
    })
  );
}
function loadsItself(nd) {
  const read = (el, name) => String((el.byBase.get(name) || el.byBase.get(`data-${name}`))?.staticVal ?? "");
  if (!/^\s*load(?:\s+(?:once|delay:[\w.]+))*\s*$/.test(read(nd, "hx-trigger")) || /^\s*(?:none|delete|beforebegin|afterend)/.test(read(nd, "hx-swap"))) return false;
  let from = nd;
  while (from && !read(from, "hx-target")) from = from.parent;
  return !from || (from === nd && /^\s*this\s*$/.test(read(nd, "hx-target")));
}

/**
 * How a server template gives a name another value. Two conditions on one name exclude each other until one of these stands between
 * them; nothing else ends that, not an output, a call, a loop or an include. A row: `forms` with NAME for the docs and the tests,
 * `find` for the text around the names (group 1). With `isCode`, only what the assignment signs of CODE_ASSIGN_RE name in it counts.
 */
const PATH = /([$@]{0,2}[A-Za-z_]\w*)(?:(?:\??\.|->|::)\$?\w+|\[[^\][]*\])*/.source;
const SIGN = /\s*(?:(?:\|\||&&|\?\?|\*\*|<<|>>|[-+*/%.&|^])?=(?![=>~])|\+\+|--)/.source;
const CODE_ASSIGN_RE = new RegExp(
  `(?<![\\w$@.>:])${PATH}${SIGN}|(?:\\+\\+|--)${PATH}|(?:\\blist\\s*|(?<![\\w)\\]]))[[({]((?:[^\\][(){}=;]|=>)*)[\\])}]\\s*=(?![=>~])|\\bunset\\s*\\(([^()]*)\\)`,
  "g"
);
/** The names in front of the one at `at`, in a list that is assigned: `a, b, c = 1`. Read backwards, so each part is read once. */
function namesBefore(code, at) {
  const names = [];
  let i = at;
  const back = (re) => {
    const end = i;
    while (i > 0 && re.test(code[i - 1])) i--;
    return code.slice(i, end);
  };
  for (;;) {
    back(/\s/);
    if (code[i - 1] !== ",") return names;
    i--;
    back(/\s/);
    const name = back(/[$@\w]/);
    if (!name) return names;
    names.push(name);
  }
}
export const ASSIGNED = [
  { where: "PHP", forms: ["<?php $NAME = 1; ?>", "<?php $NAME++; ?>", "<?php [$NAME, $z] = f(); ?>", "<?php unset($NAME); ?>"], isCode: true, find: /<\?(?!xml)(?:php\b|=)?([\s\S]*?)(?:\?>|$)/g },
  { where: "ERB, EJS, JSP", forms: ["<% NAME = 1 %>", "<% NAME += 1 %>"], isCode: true, find: /<%(?![@%])([\s\S]*?)%>/g },
  { where: "Blade", forms: ["@php $NAME = 1; @endphp", "@php($NAME = 1)"], isCode: true, find: /@php\b(?:\s*\(([^\n]*)\)|([\s\S]*?)@endphp)/g },
  { where: "Razor", forms: ["@{ NAME = 1; }"], isCode: true, find: /@\{((?:[^{}]|\{[^{}]*\})*)\}/g },
  { where: "Razor, in `@if (b) { … }`", forms: ["NAME = 1;", "NAME++;"], isText: true, find: new RegExp(`(?<=^|[{};]|</\\w+>|/>)[ \\t]*(?:(?:[\\w<>?[\\].,]+[ \\t]+)?${PATH}${SIGN}[^<>{};]{0,400}|(?:\\+\\+|--)${PATH}\\s*);`, "gm") },
  { where: "Jinja, Nunjucks, Twig", forms: ["{% set NAME = 1 %}", "{% set NAME %}"], find: /\{%[-~]?\s*set\s+([\w.,\s]+)/g },
  { where: "Liquid", forms: ["{% assign NAME = 1 %}", "{% capture NAME %}", "{% increment NAME %}", "{% decrement NAME %}"], find: /(?:\{%-?\s*|\n[^\S\n]*)(?:liquid\s+)?(?:assign|capture|increment|decrement)\s+["']?([\w.-]+)/g },
  { where: "Django", forms: ['{% url "a" as NAME %}'], find: /\{%\s*(?!with\b|include\b|for\b)\w+(?:\s(?:(?!%\}|\{%)[\s\S])*?)?\sas(?:var)?\s+(\w+)(?:\s+silent)?\s*%\}/g },
  { where: "Go, Hugo", forms: ["{{ $NAME = 1 }}", "{{ $NAME := 1 }}"], find: /\{\{-?\s*(\$\w+)\s*:?=/g },
  { where: "Smarty", forms: ["{$NAME = 1}", "{assign var=NAME value=1}", '{include file="a" assign=NAME}'], find: /(?<!\{)\{(?:(\$\w+)[\w.[\]>$-]*\s*(?:[-+*/.]?=(?!=)|\+\+|--)|(?:assign|append)\s+(?:[^{}\n]*\bvar\s*=\s*)?["']?(\w+)|\w+\b[^{}\n]*\sassign\s*=\s*["']?(\w+))/g },
  { where: "FreeMarker", forms: ["<#assign NAME = 1>", "<#global NAME = 1>", "<#local NAME = 1>"], isCode: true, find: /<#(?:assign|global|local)\s([^<>]*)>/g },
  { where: "JSTL, Struts", forms: ['<c:set var="NAME" value="1"/>', '<c:remove var="NAME"/>', '<fmt:message key="a" var="NAME"/>', '<s:set name="NAME">1</s:set>'], find: /<(?!\w+:(?:forEach|forTokens|iterator)\b)\w+:(?:set\s(?:[^<>"']|"[^"]*"|'[^']*')*?\b(?:var|name)|\w+\s(?:[^<>"']|"[^"]*"|'[^']*')*?\bvar)\s*=\s*["']([\w.]+)/g },
];
/** The assignments of a server template: name -> [{ at }] in order. `isInTag(pos)`: the place is in a tag or a script of the page. */
export function assignedNames(src, isInTag) {
  const out = new Map();
  const add = (text, at) => {
    for (const [name] of String(text ?? "").matchAll(/(?<![\w.>$@])[$@]*[A-Za-z_]\w*/g)) {
      // The condition can write it with or without its sign: Smarty's `var=a` is `$a`.
      const bare = name.replace(/^[$@]+/, "");
      for (const one of new Set([name, bare, `$${bare}`])) out.has(one) ? out.get(one).push({ at }) : out.set(one, [{ at }]);
    }
  };
  const isRazor = /(?<![\w.])@(?:if|for|foreach|while|switch|using|lock)\s*\(/.test(src);
  for (const { find, isCode, isText } of ASSIGNED) {
    if (isText && !isRazor) continue;
    for (const m of src.matchAll(find)) {
      const text = m.slice(1).find((g) => g !== undefined);
      if (isText && isInTag(m.index + m[0].search(/[\w$@]/))) continue;
      if (!isCode) add(text, m.index);
      else {
        const code = text.replace(CODE_PART_RE, (part) => " ".repeat(part.length));
        if (m[0][1] === "#") add(/^\s*\w+/.exec(code)?.[0], m.index); // `<#assign a>x</#assign>`
        const from = m.index + m[0].indexOf(text);
        for (const c of code.matchAll(CODE_ASSIGN_RE)) {
          add(c.slice(1).find((g) => g !== undefined), from + c.index);
          if (c[1] && c[0].endsWith("=")) add(namesBefore(code, c.index).join(" "), from + c.index);
        }
      }
    }
  }
  for (const list of out.values()) list.sort((a, b) => a.at - b.at);
  return out;
}

/** How a field gets a name for a script, and how a handler reads the field by it: for a click that only passes the focus on. */
export const FIELD_NAMES = [
  { where: "React, Preact", form: "ref={NAME}", attr: /^ref$/, read: ["NAME.current"] },
  { where: "React, a function", form: "ref={(el) => (this.NAME = el)}", attr: /^ref$/, read: ["this.NAME"] },
  { where: "Solid", form: "ref={NAME}", attr: /^ref$/, read: ["NAME"] },
  { where: "Vue", form: 'ref="NAME"', attr: /^ref$/, read: ["NAME.value", "$refs.NAME", "NAME"] },
  { where: "Svelte", form: "bind:this={NAME}", attr: /^bind:this$/, read: ["NAME"] },
  { where: "Angular", form: "#NAME", attr: /^#/, read: ["NAME", "NAME.nativeElement"] },
  { where: "Alpine", form: 'x-ref="NAME"', attr: /^x-ref$/, read: ["$refs.NAME"] },
  { where: "HTML", form: 'id="NAME"', attr: /^id$/, read: ['document.getElementById("NAME")', 'document.querySelector("#NAME")'] },
];
const FIELD_READ_RE = new RegExp(
  `^(?:this\\.)?(?:${[...new Set(FIELD_NAMES.flatMap((row) => row.read))]
    .sort((a, b) => b.length - a.length)
    .map((read) => escape(read).replace(/^this\\\./, "").replaceAll("\\.", "(?:\\?|!)?\\.").replaceAll('"', "[\"'`]").replace("NAME", '([^\\s"\'`.()?!#]+)'))
    .join("|")})$`
);
/** The rows and the name of the field that a piece of code reads: `r.current`, `$refs.a`. */
export function fieldRead(code) {
  const text = code.trim().replace(/[?!]$/, "");
  const name = FIELD_READ_RE.exec(text)?.slice(1).find(Boolean);
  if (!name) return null;
  const plain = text.replace(/^this\./, "").replace(/[?!](?=\.)/g, "").replace(/['`]/g, '"');
  const rows = FIELD_NAMES.filter((row) => row.read.some((read) => read.replace(/^this\./, "").replace("NAME", () => name) === plain));
  return { name, rows };
}
