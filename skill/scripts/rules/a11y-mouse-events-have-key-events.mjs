/** dsaf/a11y-mouse-events-have-key-events: hover handlers need focus/blur equivalents for keyboard users (WCAG 2.1.1). */
import { attrIsTrue, defineRule } from "../rule-api.mjs";

export default defineRule({
  meta: {
    id: "dsaf/a11y-mouse-events-have-key-events",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "onMouseOver/onMouseOut handler without a matching onFocus/onBlur handler.",
    help: "Pair onMouseOver with onFocus and onMouseOut with onBlur (on* attributes, @mouseover, on:mouseover) so keyboard users get the same hover behaviour.",
    basis: "wcag-failure",
    standards: [{ spec: "WCAG 2.2", sc: "2.1.1", level: "A" }],
    rationale: "Content or actions that appear only on mouse hover, such as tooltips and menus, never appear for keyboard and switch users unless focus triggers them too.",
    fixable: false,
    maturity: "experimental",
    since: "2026.12.5",
    domains: ["jsx", "html"],
  },
  create(context) {
    return {
      element(node) {
        if (!node.isNative || node.hasSpread) return;
        const { byBase } = node;
        if (attrIsTrue(byBase.get("aria-hidden"))) return;
        const missing = [];
        if (byBase.has("onmouseover") && !byBase.has("onfocus") && !byBase.has("onfocusin")) missing.push("`onMouseOver` without `onFocus`");
        if (byBase.has("onmouseout") && !byBase.has("onblur") && !byBase.has("onfocusout")) missing.push("`onMouseOut` without `onBlur`");
        if (missing.length > 0) {
          context.report({ node, message: `\`<${node.tag}>\` has ${missing.join(" and ")}; keyboard users never trigger the hover behaviour.` });
        }
      },
    };
  },
});
