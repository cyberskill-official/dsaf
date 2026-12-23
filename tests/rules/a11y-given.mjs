/**
 * The forms that the accessibility rules take as given (skill/scripts/lib/a11y-given.mjs) and the table "The forms" of
 * docs/concepts.md are one list: `docsTable()` is that table, made from the code, and run.mjs compares the two texts.
 * `node tests/rules/a11y-given.mjs` prints it. `given` runs every name of every form: [file name, expectation, source], in the
 * place where the form counts and in the one where it does not.
 */
import { GIVEN } from "../../skill/scripts/lib/a11y-given.mjs";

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

const component = (s) => `export const A = (p) => <main>${s}</main>;`;
// [file name, the file around markup]
const fileOf = ({ where, form, value }) =>
  where === "Svelte" ? ["a.svelte", (s) => s] : value || /^(?:Name|Last)/.test(where) ? ["a.tsx", component] : ["a.html", (s) => `<main>${s}</main>`];
const ROWS = "<tr><td>1</td><td>2</td></tr>";
const HEADERS = "a11y-table-headers";
/** What a rule says when the form stands in a place: [name, sign, rule, markup]. */
function placesOf({ gives: brings, attr }, form) {
  const isInclude = /^\{% include/.test(form); // `{% include "label.html" %}` is a label and a part of the page
  const gives = isInclude ? "part" : brings;
  // An attribute is on the element that it fills; every other form is in it.
  const el = (tag, own = "") => (attr ? form.replace("<div", `<${tag}${own}`).replace(/>$/, `></${tag}>`) : `<${tag}${own}>${form}</${tag}>`);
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
    for (const [place, sign, rule, markup] of placesOf(row, form)) {
      if (row.value && place === "beside") continue; // `{children}` beside a control is not a label, and `{…}` in `<label>` is any value
      given.push([file, `${sign}${rule}`, `${around(file.endsWith("x") ? markup.replaceAll("'a.mp4'", '"a.mp4"').replace("<input type=\"text\" id=\"a\" name=\"a\">", "<input id=\"a\" />") : markup)}\n`]);
    }
  }
}
if (process.argv[1]?.endsWith("a11y-given.mjs")) console.log(docsTable());
