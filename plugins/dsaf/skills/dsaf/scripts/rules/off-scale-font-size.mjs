import { defineRule } from "../rule-api.mjs";

const LENGTH_RE = /^(\d+(?:\.\d+)?|\.\d+)(px|rem)$/i;

/** The absolute font size a declaration sets, in px, or null (relative units, keywords, functions, variables). */
export function absoluteFontSize(property, value) {
  const v = String(value || "").trim();
  if (property === "font-size") {
    const m = LENGTH_RE.exec(v);
    return m ? { text: v, px: Number.parseFloat(m[1]) * (m[2].toLowerCase() === "rem" ? 16 : 1) } : null;
  }
  if (property === "font") {
    if (/[($#@]/.test(v)) return null; // var(), calc(), Sass/Less variables, interpolation
    const sizes = v
      .split(/\s+/)
      .map((tok) => LENGTH_RE.exec(tok.split("/")[0]))
      .filter(Boolean);
    if (sizes.length !== 1) return null;
    return { text: sizes[0][0], px: Number.parseFloat(sizes[0][1]) * (sizes[0][2].toLowerCase() === "rem" ? 16 : 1) };
  }
  return null;
}

export default defineRule({
  meta: {
    id: "dsaf/off-scale-font-size",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Raw font-size literal that is not on the project's type scale.",
    help:
      "Use a font-size token (var(--font-size-*) or the theme's text scale). Reported only when the project defines font-size tokens and the px or rem value matches none of them; relative sizes (em, %, keywords), var(), calc() and clamp() are not reported.",
    basis: "design-system",
    standards: [],
    rationale:
      "A font size between the steps of the type scale breaks the typographic hierarchy and multiplies one-off sizes that do not follow scale changes.",
    fixable: false,
    maturity: "experimental",
    since: "2026.12.5",
    domains: ["css", "html"],
  },
  properties: ["font-size", "font"],
  sources: ["stylesheet", "style-block"],
  create(context) {
    return {
      declaration(decl) {
        const scale = context.scales?.fontSizes;
        if (!Array.isArray(scale) || scale.length === 0) return; // no type scale, no contract to drift from
        const size = absoluteFontSize(decl.property, decl.value);
        if (!size || size.px === 0) return;
        if (scale.some((t) => Math.abs(t.px - size.px) <= 0.01)) return; // on the scale: a duplicate, not drift
        let nearest = null;
        for (const t of scale) if (!nearest || Math.abs(t.px - size.px) < Math.abs(nearest.px - size.px)) nearest = t;
        const px = Number(size.px.toFixed(2));
        context.report({
          decl,
          message: `Font size \`${size.text}\`${size.text.endsWith("px") ? "" : ` (${px}px)`} is not on the type scale (nearest ${nearest.name}: ${nearest.px}px); use a font-size token.`,
          scale: context.matchScale("fontSize", size.px),
        });
      },
    };
  },
});
