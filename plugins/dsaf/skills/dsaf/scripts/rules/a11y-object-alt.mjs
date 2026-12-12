/** dsaf/a11y-object-alt: an embedded `<object>` needs an accessible name or fallback content (WCAG 1.1.1). */
import { attrHasValue, attrIsTrue, defineRule } from "../rule-api.mjs";

export default defineRule({
  meta: {
    id: "dsaf/a11y-object-alt",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "<object> has no accessible name and no fallback content.",
    help: "Name the embedded content with aria-label, aria-labelledby or title, or put a text alternative (or a link to the file) between <object> and </object>.",
    basis: "wcag-failure",
    standards: [{ spec: "WCAG 2.2", sc: "1.1.1", level: "A" }],
    rationale: "Screen readers announce an unnamed <object> as an unlabelled embedded object, so users cannot tell whether the PDF, video or image it shows matters to them.",
    fixable: false,
    maturity: "experimental",
    since: "2026.12.6",
    domains: ["jsx", "html"],
  },
  create(context) {
    return {
      element(node) {
        if (!node.isNative || node.tag !== "object" || node.hasSpread || node.notRendered) return;
        const { byBase } = node;
        if (!byBase.has("data") || byBase.has("role")) return;
        const hidden = byBase.get("aria-hidden");
        if (attrIsTrue(hidden) || (hidden && hidden.isDynamic)) return;
        if (["aria-label", "aria-labelledby", "title"].some((a) => attrHasValue(byBase.get(a)))) return;
        // Fallback content: text, an expression, or any child other than <param>.
        if ((node.children || []).some((ch) => !(ch.isNative && ch.tag === "param")) || context.hasTextContent(node)) return;
        context.report({ node, message: "`<object>` has no `aria-label`, `aria-labelledby` or `title` and no fallback content; name what it embeds." });
      },
    };
  },
});
