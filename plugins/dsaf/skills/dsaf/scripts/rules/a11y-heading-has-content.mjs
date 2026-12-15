/** dsaf/a11y-heading-has-content: a heading must have text or an accessible name (WCAG 1.3.1, 2.4.6). */
import { attrHasValue, attrIsTrue, attrValue, defineRule } from "../rule-api.mjs";

// Attributes that fill an element's content at runtime: framework raw-HTML / text bindings and a JSX `children` prop.
const CONTENT_ATTR_RE = /^(?:dangerouslysetinnerhtml|innerhtml|innertext|textcontent|children|v-html|v-text|v-t|x-html|x-text|\[[^\]]+\])$/;
// In plain HTML, Vue and Svelte templates, an `id`, `data-*` or htmx attribute marks an element that script fills in.
const SCRIPT_TARGET_ATTR_RE = /^(?:id|data-[\w-]*|hx-[\w-]*)$/;
// In any file, an element handle (JSX `ref`, Vue `ref`/`:ref`, Svelte `bind:this`) or `contenteditable` means content
// can be written at runtime, so an empty heading in the markup is not evidence of an empty heading on the page.
const RUNTIME_FILLED_ATTR_RE = /^(?:ref|this|contenteditable)$/;
const PRESENTATIONAL = new Set(["presentation", "none"]);

function firstRole(node) {
  const role = node.byBase.get("role");
  if (!role) return "";
  const v = attrValue(role);
  return v === null ? null : v.trim().toLowerCase().split(/\s+/)[0] || "";
}

/** True when a descendant can give the heading a name: a component, slot, named element, or image with alt text. */
function hasNamedDescendant(node, context) {
  const stack = [...(node.children || [])];
  while (stack.length > 0) {
    const ch = stack.pop();
    if ((ch.isNative && attrIsTrue(ch.byBase.get("aria-hidden"))) || ch.notRendered) continue;
    if (!ch.isNative || ch.hasSpread || ch.tag === "slot") return true; // a component, fragment or spread can render text
    if ([...ch.byBase.keys()].some((k) => CONTENT_ATTR_RE.test(k))) return true;
    if (attrHasValue(ch.byBase.get("aria-label")) || attrHasValue(ch.byBase.get("aria-labelledby")) || attrHasValue(ch.byBase.get("title"))) return true;
    if (ch.tag === "img" || (ch.tag === "input" && (attrValue(ch.byBase.get("type")) || "").toLowerCase() === "image")) {
      const role = firstRole(ch);
      if (role === null) return true;
      const alt = ch.byBase.get("alt");
      if (!alt) return true; // no alt at all: dsaf/a11y-image-alt reports the image, the heading is not judged
      if (attrHasValue(alt) && !PRESENTATIONAL.has(role)) return true;
    }
    if (ch.tag === "svg" && (ch.children || []).some((g) => g.isNative && g.tag === "title" && context.hasTextContent(g))) return true;
    for (const g of ch.children || []) stack.push(g);
  }
  return false;
}

export default defineRule({
  meta: {
    id: "dsaf/a11y-heading-has-content",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Heading has no text content or accessible name.",
    help: "Give every <h1>-<h6> (and role='heading') visible text, or remove the empty heading; use CSS margins for spacing instead of empty headings.",
    basis: "wcag-failure",
    standards: [
      { spec: "WCAG 2.2", sc: "1.3.1", level: "A" },
      { spec: "WCAG 2.2", sc: "2.4.6", level: "AA" },
    ],
    rationale: "Screen-reader users move through a page heading by heading; an empty heading is announced as a heading with no name, which breaks the outline and wastes a stop.",
    fixable: false,
    maturity: "experimental",
    since: "2026.12.6",
    domains: ["jsx", "html"],
  },
  create(context) {
    const markupTemplate = /\.(?:html?|vue|svelte|astro)$/i.test(context.filePath || "");
    return {
      element(node) {
        if (!node.isNative || node.hasSpread || node.notRendered || node.hasHiddenAncestor) return;
        const role = firstRole(node);
        if (role === null) return;
        const isHeadingTag = /^h[1-6]$/.test(node.tag);
        if (!(isHeadingTag ? role === "" || role === "heading" : role === "heading")) return;
        const { byBase } = node;
        if (attrIsTrue(byBase.get("aria-hidden")) || byBase.get("aria-hidden")?.isDynamic) return;
        if (attrHasValue(byBase.get("aria-label")) || attrHasValue(byBase.get("aria-labelledby")) || attrHasValue(byBase.get("title"))) return;
        const names = [...byBase.keys()];
        if (names.some((k) => CONTENT_ATTR_RE.test(k) || RUNTIME_FILLED_ATTR_RE.test(k))) return;
        if (markupTemplate && names.some((k) => SCRIPT_TARGET_ATTR_RE.test(k))) return;
        if (context.hasTextContent(node) || hasNamedDescendant(node, context)) return;
        const label = isHeadingTag ? `<${node.tag}>` : `<${node.tag} role="heading">`;
        context.report({ node, message: `Heading \`${label}\` is empty; give it text or remove it.` });
      },
    };
  },
});
