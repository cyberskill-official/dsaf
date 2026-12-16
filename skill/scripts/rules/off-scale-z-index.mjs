import { defineRule } from "../rule-api.mjs";

export default defineRule({
  meta: {
    id: "dsaf/off-scale-z-index",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Raw z-index literal that is not on the project's z-index scale.",
    help:
      "Use a z-index token (var(--z-*)). Reported only when the project defines z-index tokens and the integer matches none of them. Integers whose absolute value is below 100 (and auto) order elements inside one component's stacking context and are not reported; 100 and above off the scale are. Values of 9999 or more are reported here too, and then replace the dsaf/css-proliferation z-index spike note for that line; without a z-index scale only that note remains.",
    basis: "design-system",
    standards: [],
    rationale:
      "A magic z-index outside the layer scale wins or loses against overlays, menus and toasts by accident, and the next fix escalates the number again.",
    fixable: false,
    maturity: "experimental",
    since: "2026.12.6",
    domains: ["css", "jsx", "html"],
  },
  properties: ["z-index"],
  sources: ["stylesheet", "style-block", "css-template"],
  create(context) {
    return {
      declaration(decl) {
        if (decl.property !== "z-index") return;
        const scale = context.scales?.zIndex;
        if (!Array.isArray(scale) || scale.length === 0) return; // no layer tokens, no contract to drift from
        if (!/^[-+]?\d+$/.test(decl.value)) return;
        const n = Number(decl.value);
        // |n| < 100 is local stacking: it orders elements inside one component's stacking context, below the layer scale.
        if (Math.abs(n) < 100) return;
        if (scale.some((t) => t.value === n)) return; // on the scale: a duplicate, not drift
        let nearest = null;
        for (const t of scale) if (!nearest || Math.abs(t.value - n) < Math.abs(nearest.value - n)) nearest = t;
        context.report({
          decl,
          message: `z-index \`${n}\` is not on the z-index scale (nearest ${nearest.name}: ${nearest.value}); use a z-index token.`,
          scale: context.matchScale("zIndex", n),
        });
      },
    };
  },
});
