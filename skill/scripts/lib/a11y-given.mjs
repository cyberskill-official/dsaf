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
 *   element  the name of a tag; attr: the name of an attribute, with a value unless `isBare`
 *   comment  the start of a comment
 *   value    what is between the braces
 *   tail     the last word of the name of a component
 */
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
  { gives: "html", where: "Svelte", form: "{@NAME a}", names: "html", value: /^\s*@NAME\s/ },
  // ---- a text, which can be a name ----
  { gives: "text", where: "Vue; Alpine; DOM properties", form: '<div NAME="a">', names: "v-text v-t x-text innerText textContent", attr: true },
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
/** The row of an attribute, or undefined. */
export const givenAttr = (gives, name) => once(`attr ${gives}`, () => new Map(rowsOf(gives, "attr").flatMap((row) => row.names.map((n) => [n.toLowerCase(), row])))).get(name);
/** `NavLink`, `nav-link`, `router.Link`: does the name end with one of the words? */
export const endsAsSmallComponent = (tag) =>
  once("tail", () => {
    const words = rowsOf("nothing", "tail").flatMap((row) => row.names.map(escape));
    return new RegExp(`^(?:(?:.*(?:[a-z0-9]|[-_]))?(?:${words.join("|")})|(?:.*-)?(?:${words.join("|").toLowerCase()}))$`);
  }).test(tag);
