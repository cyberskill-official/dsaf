/** dsaf/a11y-role-img-name: an element with `role="img"` (including `<svg role="img">`) needs an accessible name (WCAG 1.1.1). */
import { attrHasValue, attrIsTrue, attrValue, defineRule } from "../rule-api.mjs";

export default defineRule({
  meta: {
    id: "dsaf/a11y-role-img-name",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Element with role='img' (including <svg role='img'>) has no accessible name.",
    help: "Name it with aria-label or aria-labelledby (an <svg> may use a non-empty <title> child); if the image is decorative, drop role='img' and add aria-hidden='true'.",
    basis: "wcag-failure",
    standards: [{ spec: "WCAG 2.2", sc: "1.1.1", level: "A" }],
    rationale: "role='img' tells screen readers there is an image to describe; it does not take its name from its content, so without a label users hear only 'image'.",
    fixable: false,
    maturity: "experimental",
    since: "2026.12.6",
    domains: ["jsx", "html"],
  },
  create(context) {
    return {
      element(node) {
        // <img> has its own rule (dsaf/a11y-image-alt).
        if (!node.isNative || node.tag === "img" || node.hasSpread || node.notRendered) return;
        const { byBase } = node;
        const role = attrValue(byBase.get("role"));
        if (role === null || role.trim().toLowerCase().split(/\s+/)[0] !== "img") return;
        const hidden = byBase.get("aria-hidden");
        if (attrIsTrue(hidden) || (hidden && hidden.isDynamic)) return;
        if (attrHasValue(byBase.get("aria-label")) || attrHasValue(byBase.get("aria-labelledby")) || attrHasValue(byBase.get("title"))) return;
        if (node.tag === "svg") {
          const kids = node.children || [];
          if (kids.some((ch) => !ch.isNative || ch.hasSpread)) return; // a component child may render the <title>
          if (kids.some((ch) => ch.tag === "title" && context.hasTextContent(ch))) return;
        }
        const what = node.tag === "svg" ? "`<svg role=\"img\">` has no `<title>`, `aria-label` or `aria-labelledby`" : `\`<${node.tag} role="img">\` has no \`aria-label\` or \`aria-labelledby\``;
        context.report({ node, message: `${what}; name the image, or mark a decorative one \`aria-hidden="true"\` without \`role="img"\`.` });
      },
    };
  },
});
