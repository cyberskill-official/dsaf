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
    const normFont = v.replace(/(?<=(?:\d+(?:\.\d+)?|\.\d+)(?:px|rem))\s*\/\s*/gi, "/");
    const sizes = normFont
      .split(/\s+/)
      .map((tok) => LENGTH_RE.exec(tok.split("/")[0]))
      .filter(Boolean);
    if (sizes.length !== 1) return null;
    return { text: sizes[0][0], px: Number.parseFloat(sizes[0][1]) * (sizes[0][2].toLowerCase() === "rem" ? 16 : 1) };
  }
  return null;
}

// A type scale step: --font-size-sm, --fs-12, $font-size-lg, --text-xl (Tailwind v4 @theme), --type-size-2. A component
// variable that ends in the property name (--va-checkbox-font-size, --card-font-size) is not a step of a scale. Tokens from
// a DTCG file or a Tailwind config theme (source dtcg / tailwind-config) are scale steps whatever their name.
const SCALE_STEP_NAME_RE = /(?:^|[-_$.])(?:font-?size|fs|text-?size|type-?size|typography-size|text)s?[-_.][a-z0-9]/i;
/** Fewest distinct font sizes that make a type scale, as for dsaf/off-scale-spacing; one stray variable is not a contract. */
export const MIN_SCALE_STEPS = 3;

/** The project's type scale: token-like entries only, distinct px values sorted; null when it has fewer than MIN_SCALE_STEPS. */
export function fontSizeScaleOf(entries) {
  const byPx = new Map();
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e || !Number.isFinite(e.px) || e.px <= 0) continue;
    const tokenLike = e.source === "dtcg" || e.source === "tailwind-config" || SCALE_STEP_NAME_RE.test(String(e.name || ""));
    if (!tokenLike) continue;
    if (!byPx.has(e.px)) byPx.set(e.px, e);
  }
  const steps = [...byPx.values()].sort((a, b) => a.px - b.px);
  return steps.length >= MIN_SCALE_STEPS ? steps : null;
}

export default defineRule({
  meta: {
    id: "dsaf/off-scale-font-size",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Raw font-size literal that is not on the project's type scale.",
    help:
      "Use a font-size token (var(--font-size-*) or the theme's text scale). Reported only when the project defines a type scale of at least 3 distinct sizes (named steps such as --font-size-sm, --fs-12, $font-size-lg or Tailwind v4 --text-*, DTCG fontSize tokens, or the fontSize scale of a Tailwind config theme, string and [size, { lineHeight }] forms) and the px or rem value matches none of them; a component variable such as --card-font-size is not a scale step. Relative sizes (em, %, keywords), var(), calc() and clamp() are not reported.",
    basis: "design-system",
    standards: [],
    rationale:
      "A font size between the steps of the type scale breaks the typographic hierarchy and multiplies one-off sizes that do not follow scale changes.",
    fixable: false,
    maturity: "experimental",
    since: "2026.12.6",
    domains: ["css", "jsx", "html"],
  },
  properties: ["font-size", "font"],
  sources: ["stylesheet", "style-block", "css-template"],
  create(context) {
    const scale = fontSizeScaleOf(context.scales?.fontSizes);
    return {
      declaration(decl) {
        if (!scale) return; // no type scale, no contract to drift from
        const size = absoluteFontSize(decl.property, decl.value);
        if (!size || size.px === 0) return;
        if (scale.some((t) => Math.abs(t.px - size.px) <= 0.01)) return; // on the scale: a duplicate, not drift
        const below = [...scale].reverse().find((t) => t.px < size.px);
        const above = scale.find((t) => t.px > size.px);
        const nearest = [below, above].filter(Boolean).sort((a, b) => Math.abs(a.px - size.px) - Math.abs(b.px - size.px))[0];
        const px = Number(size.px.toFixed(2));
        const distance = Number(Math.abs(nearest.px - size.px).toFixed(2));
        context.report({
          decl,
          message: `Font size \`${size.text}\`${size.text.toLowerCase().endsWith("px") ? "" : ` (${px}px)`} is not on the type scale (nearest ${nearest.name}: ${nearest.px}px); use a font-size token.`,
          scale: {
            scaleClass: distance <= 2 ? "near" : "novel",
            nearestToken: nearest.name,
            scaleCandidates: [below, above].filter(Boolean).map((t) => t.name),
            scaleDistancePx: distance,
          },
        });
      },
    };
  },
});
