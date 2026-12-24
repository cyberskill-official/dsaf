/**
 * The table "Which forms each fixable rule patches" of docs/getting-started.md, made from inputs: each statement of a cell
 * has the files that prove it, and run.mjs runs `dsaf fix` on each one and compares the table with the docs.
 * `node tests/rules/fix-table.mjs` prints the table.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyFloorFixes } from "../../skill/scripts/fix-floor.mjs";

const jsx = (markup) => ["a.tsx", `export const A = ({ open }) => ${markup};`];
const vue = (markup) => ["a.vue", `<template>${markup}</template>`];
const html = (markup) => ["a.html", markup];
const svelte = (markup) => ["a.svelte", markup];
const css = (text) => ["a.css", text];
const styleBlocks = (text) => [html(`<style>${text}</style>`), ["a.vue", `<template><b /></template>\n<style>${text}</style>`], svelte(`<style>${text}</style>`)];
const classes = (names) => [html(`<button class="${names}">x</button>`), jsx(`<button className="${names}">x</button>`), vue(`<button class="${names}">x</button>`), svelte(`<button class="${names}">x</button>`)];
const styled = (text) => ["a.tsx", `import styled from "styled-components";\nexport const B = styled.button\`${text}\`;`];
const page = "<head><title>t</title></head><body></body></html>";
const hover = "hover:bg-red-500 disabled:opacity-50";
const CSS_IN_JS = "inline style objects and CSS-in-JS";

/** [the rules, [[statement, files that `dsaf fix` patches]], [[statement, files that it lists]]]; a file may name the `lang` option. */
export const FIX_TABLE = [
  [
    ["a11y-positive-tabindex"],
    [["A number in HTML, JSX/TSX (`tabIndex={5}`, `tabIndex=\"5\"`), Vue and Svelte templates", [html('<b tabindex="5">x</b>'), jsx("<b tabIndex={5}>x</b>"), jsx('<b tabIndex="5">x</b>'), vue('<b tabindex="5">x</b>'), vue('<b :tabindex="5">x</b>'), svelte("<b tabindex={5}>x</b>")]]],
    [],
  ],
  [
    ["a11y-no-autofocus"],
    [],
    [["Every finding that `dsaf fix` plans for (see above), with advice. The focus can be the point, as in a search dialog or a field that the user just opened", [html('<input aria-label="q" autofocus>'), jsx('<input aria-label="q" autoFocus />'), vue('<input aria-label="q" autofocus>'), svelte('<input aria-label="q" autofocus>'), jsx('<input aria-label="q" autoFocus={open} />')]]],
  ],
  [
    ["a11y-html-has-lang"],
    [["With `--lang <tag>` (for example `--lang vi`): `<html>` without `lang` in HTML and in JSX/TSX layouts gets that language", [[...html(`<!doctype html><html>${page}`), "vi"], [...html(`<!doctype html><html lang="">${page}`), "vi"], [...jsx("<html><body /></html>"), "vi"]]]],
    [["Without `--lang`, because the language of the page is not guessed", [html(`<!doctype html><html>${page}`), jsx("<html><body /></html>")]]],
  ],
  [
    ["no-transition-all"],
    [],
    [["Every finding that `dsaf fix` plans for (see above), with the usual properties to choose from. Which properties change depends on scripts, frameworks and other rules, so add what the states of the element change", [css(".a { transition: all .2s; }"), jsx('<b className="transition-all" />')]]],
  ],
  [
    ["no-100vw"],
    [],
    [["Every finding that `dsaf fix` plans for (see above), with advice. Whether `100%` can replace `100vw` depends on every ancestor of the box, and those can be in other files", [css(".a { width: 100vw; }"), jsx('<b className="w-screen" />')]]],
  ],
  [
    ["no-outline-none-naked"],
    [
      ["Stylesheets, `<style>` blocks", [css(".e { outline: none; }"), css(".e:focus { outline: none; }"), ...styleBlocks(".e:focus { outline: none; }")]],
      ["`@apply`", [css(".e { @apply outline-none; }")]],
      ["Tailwind classes in HTML, JSX/TSX, Vue and Svelte", classes("outline-none")],
      ["an `!important` reset that is alone in a focus rule. The added `:focus-visible` outline uses `currentColor`, or `var(--focus, currentColor)` when every `--focus` in the target is an opaque color", [css(".e:focus { outline: none !important; }"), css(".e:focus-visible { outline: none !important; }")]],
    ],
    [
      ["Any other `!important` reset (`.e { outline: none !important; }`, or next to other declarations)", [css(".e { outline: none !important; }"), css(".e:focus { outline: none !important; color: red; }")]],
      ["a reset that a later focus rule keeps", [css(".b { outline: none; }\n.a .b:focus { outline: 0; background: #eee; }")]],
      ["a reset for an element that may show the focus style of another rule (`button:focus-visible` with `.btn`)", [css("button:focus-visible { outline: 3px solid lime; }\n.btn { outline: none; }"), css("button:focus-visible { box-shadow: 0 0 0 3px lime; }\n.btn { outline: none; }")]],
      [CSS_IN_JS, [jsx('<button style={{ outline: "none" }}>x</button>'), styled("outline: none;")]],
    ],
  ],
  [
    ["no-hover-on-disabled"],
    [["Stylesheets and `<style>` blocks, where the rule styles the hovered control itself: `:hover` gets `:where(:not(:disabled):not([aria-disabled=\"true\"]))`, which does not change the specificity", [css(".btn:disabled { opacity: .5; }\n.btn:hover { color: red; }"), ...styleBlocks(".btn:disabled { opacity: .5; }\n.btn:hover { color: red; }")]]],
    [
      ["Tailwind `hover:` classes, also with `@apply`, with the classes to write: `enabled:hover:` has a higher specificity, so it can override the pressed or focus style of a rule in another file or package", [...classes(hover), ["a.tsx", `const b = cva("${hover}");`], css(`.btn { @apply ${hover}; }`)]],
      ["a rule that styles something else than the hovered control (`button:hover .tip`, `button:hover + .tip`, `button:hover::after`, `:has()`), such as a tooltip that says why the control is disabled", ["button:hover .tip", "button:hover + .tip", "button:hover::after", "button:has(svg:hover)", ".card:hover > button"].map((sel) => css(`button:disabled { opacity: .5; }\n${sel} { color: red; }`))],
    ],
  ],
  [
    ["disabled-cursor"],
    [["Stylesheets, `<style>` blocks", [css(".btn:disabled { cursor: pointer; }"), ...styleBlocks(".btn:disabled { cursor: pointer; }")]], ["`@apply`", [css(".btn { @apply disabled:cursor-pointer; }")]], ["Tailwind classes in HTML, JSX/TSX, Vue and Svelte", classes("disabled:cursor-pointer")]],
    [["A rule whose selector list also matches enabled controls (`.btn, .btn:disabled`)", [css(".btn, .btn:disabled { cursor: pointer; }")]]],
  ],
  [
    ["focus-outline-keyboard-only"],
    [["Tailwind `focus:ring-*` classes, also with `@apply` (rewritten to `focus-visible:`, with the `focus:ring-offset-*` and `focus:ring-inset` next to them)", [...classes("focus:ring-2"), ...classes("focus:ring-2 focus:ring-offset-2"), css(".b { @apply focus:ring-2; }")]]],
    [["CSS `:focus` rules", [css(".b:focus { outline: 2px solid red; }")]], ["other `focus:` utilities", classes("focus:outline-2")]],
  ],
  [
    ["no-autoplay-unmuted"],
    [],
    [["Every finding that `dsaf fix` plans for (see above), with advice. The sound of the video can be the point", [html('<video autoplay src="a.mp4"></video>'), jsx('<video autoPlay src="a.mp4" />'), vue('<video autoplay src="a.mp4" />'), svelte('<video autoplay src="a.mp4" />'), jsx('<video autoPlay muted={false} src="a.mp4" />')]]],
  ],
];

const cell = (statements) => {
  const text = statements.map(([statement]) => statement).join("; ");
  return text ? text[0].toUpperCase() + text.slice(1) : null;
};
export const docsTable = () =>
  [
    "| Rule | Patched | Listed as manual |",
    "|---|---|---|",
    ...FIX_TABLE.map(([rules, patched, manual]) => `| ${rules.map((r) => `\`dsaf/${r}\``).join(", ")} | ${cell(patched) ?? "Nothing"} | ${cell(manual) ?? "Nothing"} |`),
    "| `dsaf/hardcoded-color`, `dsaf/named-color` | Only with `--rule` for that rule, see below | Without `--rule`, every candidate, with the token to write; with it, every candidate that fails a safety rule |",
  ].join("\n");

/** The statements whose files do not get what the table says. */
export function wrongStatements() {
  const wrong = [];
  for (const [rules, patched, manual] of FIX_TABLE) {
    for (const [isPatched, statements] of [[true, patched], [false, manual]]) {
      for (const [statement, files] of statements) {
        for (const [name, text, lang] of files) {
          const dir = mkdtempSync(join(tmpdir(), "dsaf-fix-table-"));
          mkdirSync(join(dir, ".git"));
          writeFileSync(join(dir, name), `${text}\n`);
          const out = applyFloorFixes(dir, { dryRun: true, dsCss: false, rules, ...(lang ? { lang } : {}) });
          rmSync(dir, { recursive: true, force: true });
          if (out.patchesPlanned > 0 !== isPatched || out.manualSkipped.length > 0 === isPatched) wrong.push([statement, text]);
        }
      }
    }
  }
  return wrong;
}
if (process.argv[1]?.endsWith("fix-table.mjs")) console.log(docsTable());
