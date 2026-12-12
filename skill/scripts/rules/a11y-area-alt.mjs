/** dsaf/a11y-area-alt: an image-map `<area href>` is a link and needs a text alternative (WCAG 1.1.1, 2.4.4). */
import { attrHasValue, attrIsTrue, defineRule } from "../rule-api.mjs";

export default defineRule({
  meta: {
    id: "dsaf/a11y-area-alt",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Image-map <area href> has no alt text or accessible name.",
    help: "Give each linked <area> an alt attribute that names its destination (or aria-label / aria-labelledby).",
    basis: "wcag-failure",
    standards: [
      { spec: "WCAG 2.2", sc: "1.1.1", level: "A" },
      { spec: "WCAG 2.2", sc: "2.4.4", level: "A" },
    ],
    rationale: "Each linked region of an image map is announced as a link; without alt text screen readers read the URL or nothing, so users cannot tell where it goes.",
    fixable: false,
    maturity: "experimental",
    since: "2026.12.5",
    domains: ["jsx", "html"],
  },
  create(context) {
    return {
      element(node) {
        if (!node.isNative || node.tag !== "area" || node.hasSpread) return;
        const { byBase } = node;
        if (!byBase.has("href") || attrIsTrue(byBase.get("aria-hidden"))) return;
        if (["alt", "aria-label", "aria-labelledby", "title"].some((a) => attrHasValue(byBase.get(a)))) return;
        context.report({ node, message: "Linked `<area>` has no `alt` text; describe where the region links to." });
      },
    };
  },
});
