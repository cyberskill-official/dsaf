/**
 * dsaf/a11y-aria-allowed-attr: an ARIA state that the element's role does not support (WCAG 4.1.2).
 * Deliberately scoped: five widget attributes (aria-checked, aria-pressed, aria-selected, aria-sort, aria-orientation)
 * on native elements with no explicit role whose implicit role is unambiguous. Global ARIA attributes are allowed
 * everywhere and are not checked; elements whose implicit role depends on context (td, li, select, ...) are skipped.
 */
import { attrValue, defineRule } from "../rule-api.mjs";

// WAI-ARIA 1.2: roles that support each attribute.
const SUPPORTED_BY = {
  "aria-checked": new Set(["checkbox", "menuitemcheckbox", "menuitemradio", "option", "radio", "switch", "treeitem"]),
  "aria-pressed": new Set(["button"]),
  "aria-selected": new Set(["columnheader", "gridcell", "option", "row", "rowheader", "tab", "treeitem"]),
  "aria-sort": new Set(["columnheader", "rowheader"]),
  "aria-orientation": new Set(["listbox", "menu", "menubar", "radiogroup", "scrollbar", "select", "separator", "slider", "tablist", "toolbar", "tree", "treegrid"]),
};

// HTML-AAM implicit roles for elements whose mapping does not depend on context. "generic" and "none" roles
// (and elements with no corresponding role, such as <audio>) support global attributes only.
const FIXED_ROLE = {
  a: (n) => (n.byBase.has("href") ? "link" : "generic"),
  abbr: () => "none",
  address: () => "group",
  article: () => "article",
  aside: () => "complementary",
  audio: () => "none",
  b: () => "generic",
  blockquote: () => "blockquote",
  button: () => "button",
  code: () => "code",
  dialog: () => "dialog",
  div: () => "generic",
  em: () => "emphasis",
  fieldset: () => "group",
  figure: () => "figure",
  form: () => "form",
  h1: () => "heading",
  h2: () => "heading",
  h3: () => "heading",
  h4: () => "heading",
  h5: () => "heading",
  h6: () => "heading",
  hr: () => "separator",
  i: () => "generic",
  img: (n) => (attrValue(n.byBase.get("alt")) === "" ? "none" : "img"),
  label: () => "none",
  main: () => "main",
  nav: () => "navigation",
  ol: () => "list",
  p: () => "paragraph",
  pre: () => "generic",
  progress: () => "progressbar",
  span: () => "generic",
  strong: () => "strong",
  table: () => "table",
  ul: () => "list",
  video: () => "none",
};

export default defineRule({
  meta: {
    id: "dsaf/a11y-aria-allowed-attr",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "ARIA state (aria-checked, aria-pressed, aria-selected, aria-sort or aria-orientation) not supported by the element's role.",
    help: "Use an element or role that supports the state (a <button> for aria-pressed, role='checkbox' or 'switch' for aria-checked, role='tab' or 'option' for aria-selected), or remove the attribute.",
    basis: "wcag-failure",
    standards: [{ spec: "WCAG 2.2", sc: "4.1.2", level: "A" }],
    rationale: "Assistive technologies ignore or misreport a state that the role does not define, so the selected, pressed or checked state the author meant is never announced.",
    fixable: false,
    maturity: "experimental",
    since: "2026.12.6",
    domains: ["jsx", "html"],
  },
  create(context) {
    return {
      element(node) {
        if (!node.isNative || node.hasSpread || node.byBase.has("role")) return;
        const roleOf = FIXED_ROLE[node.tag];
        if (!roleOf) return;
        const role = roleOf(node);
        if (role === null) return;
        for (const [attrName, roles] of Object.entries(SUPPORTED_BY)) {
          const attr = node.byBase.get(attrName);
          if (!attr || roles.has(role)) continue;
          if (!attr.isDynamic && (attr.staticType === "nullish" || attr.staticVal === undefined)) continue; // `={null}`: React omits it
          const what = role === "generic" || role === "none" ? `\`<${node.tag}>\` (no widget role)` : `\`<${node.tag}>\` (role \`${role}\`)`;
          context.report({ offset: attr.offset, message: `\`${attrName}\` is not supported on ${what}; use an element or role that supports it, or remove the attribute.` });
        }
      },
    };
  },
});
