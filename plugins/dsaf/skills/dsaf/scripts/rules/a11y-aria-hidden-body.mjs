/** dsaf/a11y-aria-hidden-body: `aria-hidden="true"` on `<body>` hides the whole page from assistive technologies (WCAG 4.1.2). */
import { attrIsTrue, defineRule } from "../rule-api.mjs";

export default defineRule({
  meta: {
    id: "dsaf/a11y-aria-hidden-body",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "<body> has aria-hidden='true'.",
    help: "Remove aria-hidden from <body>; to hide background content behind a modal, use a native <dialog> or set inert / aria-hidden on sibling containers instead.",
    basis: "wcag-failure",
    standards: [
      { spec: "WCAG 2.2", sc: "1.3.1", level: "A" },
      { spec: "WCAG 2.2", sc: "4.1.2", level: "A" },
    ],
    rationale: "aria-hidden on <body> removes every element from the accessibility tree, so screen-reader users get an empty page while keyboard focus still moves through it.",
    fixable: false,
    maturity: "experimental",
    since: "2026.12.5",
    domains: ["jsx", "html"],
  },
  create(context) {
    return {
      element(node) {
        if (!node.isNative || node.tag !== "body") return;
        const attr = node.byBase.get("aria-hidden");
        if (attrIsTrue(attr)) context.report({ offset: attr.offset, message: "`<body aria-hidden=\"true\">` hides the whole page from screen readers; remove it." });
      },
    };
  },
});
