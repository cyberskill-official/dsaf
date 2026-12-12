/** dsaf/a11y-no-distracting-elements: `<marquee>` and `<blink>` move or flash with no way to stop them (WCAG 2.2.2). */
import { defineRule } from "../rule-api.mjs";

export default defineRule({
  meta: {
    id: "dsaf/a11y-no-distracting-elements",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Deprecated distracting element (<marquee> or <blink>) detected.",
    help: "Remove <marquee> and <blink>; use calm static presentation or prefers-reduced-motion-guarded transitions.",
    basis: "wcag-failure",
    standards: [{ spec: "WCAG 2.2", sc: "2.2.2", level: "A" }],
    rationale: "Marquee and blink content moves or flashes with no way to stop it, distracting users with attention or cognitive disabilities.",
    fixable: false,
    maturity: "stable",
    since: "2026.12.1",
    domains: ["jsx", "html"],
    personaGroup: "motion-media",
  },
  create(context) {
    return {
      element(node) {
        if (node.tag === "marquee" || node.tag === "blink") {
          context.report({ node, message: `Avoid distracting \`<${node.tag}>\` element.` });
        }
      },
    };
  },
});
