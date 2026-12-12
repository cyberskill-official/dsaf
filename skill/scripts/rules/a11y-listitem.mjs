/** dsaf/a11y-listitem: `<li>` must be a child of `<ul>`, `<ol>`, `<menu>` or a `role="list"` element (WCAG 1.3.1). */
import { attrValue, defineRule } from "../rule-api.mjs";

const LIST_TAGS = new Set(["ul", "ol", "menu"]);
// Parents whose end tag is optional: an unclosed `<li>One<li>Two` parses as siblings, so this parent is unreliable.
// `template` and `slot` stand in for a parent that lives elsewhere.
const UNJUDGED_PARENTS = new Set(["li", "p", "dt", "dd", "option", "optgroup", "td", "th", "tr", "thead", "tbody", "tfoot", "colgroup", "rt", "rp", "template", "slot"]);

export default defineRule({
  meta: {
    id: "dsaf/a11y-listitem",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "<li> is not contained in a <ul>, <ol> or <menu>.",
    help: "Wrap list items in <ul>, <ol> or <menu> (or give the wrapper role='list'); use a <div> or <span> for content that is not a list item.",
    basis: "wcag-failure",
    standards: [{ spec: "WCAG 2.2", sc: "1.3.1", level: "A" }],
    rationale: "Outside a list, an <li> loses its list-item semantics, so screen readers announce neither the list nor how many items it has.",
    fixable: false,
    maturity: "experimental",
    since: "2026.12.6",
    domains: ["jsx", "html"],
  },
  create(context) {
    return {
      element(node) {
        if (!node.isNative || node.tag !== "li" || node.hasSpread || node.byBase.has("role")) return;
        const parent = node.parent;
        // Only a native parent in the same file is judged: a component or fragment parent may render the list itself.
        if (!parent || !parent.isNative || parent.hasSpread || parent.tag.includes("-") || UNJUDGED_PARENTS.has(parent.tag)) return;
        if (LIST_TAGS.has(parent.tag)) return;
        const roleAttr = parent.byBase.get("role");
        if (roleAttr) {
          const role = attrValue(roleAttr);
          if (role === null || ["list", "directory"].includes(role.trim().toLowerCase().split(/\s+/)[0])) return;
        }
        context.report({ node, message: `\`<li>\` is a direct child of \`<${parent.tag}>\`; wrap list items in \`<ul>\`, \`<ol>\` or \`<menu>\`.` });
      },
    };
  },
});
