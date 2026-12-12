import { defineRule } from "../rule-api.mjs";

// Color-bearing CSS properties as js-style-objects.mjs reports them (kebab-case).
const COLOR_PROPERTIES = [
  "color", "background", "background-color", "background-image", "border", "border-color", "border-top",
  "border-right", "border-bottom", "border-left", "border-top-color", "border-right-color", "border-bottom-color",
  "border-left-color", "border-block", "border-block-color", "border-inline", "border-inline-color", "outline",
  "outline-color", "box-shadow", "text-shadow", "text-decoration", "text-decoration-color", "fill", "stroke",
  "caret-color", "accent-color", "column-rule", "column-rule-color", "stop-color", "flood-color", "lighting-color",
  "scrollbar-color", "-webkit-text-fill-color", "-webkit-text-stroke-color",
];

const HEX_RE = /(?<![\w&#-])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![\w-])/;
const COLOR_FN_RE = /(?<![\w-])(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(\s*([^()]*)\)/i;

/** The first hard-coded color literal in a style value, or null (named colors and var() are not literals here). */
export function colorLiteralIn(value) {
  const s = String(value || "");
  const hex = HEX_RE.exec(s);
  if (hex) return hex[0];
  const fn = COLOR_FN_RE.exec(s);
  if (fn && !/\bvar\s*\(|--/.test(fn[1]) && /\d/.test(fn[1])) return fn[0];
  return null;
}

export default defineRule({
  meta: {
    id: "dsaf/style-object-color",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Hardcoded color in a plain JS/TS style object.",
    help:
      "Replace the hex or rgb()/hsl()/oklch() literal with a token reference (var(--color-*) or the theme object). An object counts as a style object only when every key is a CSS property or nested selector and it holds at least two CSS properties; values already reported as dsaf/hardcoded-color (style={{}}, sx, styled, css) are not reported again.",
    basis: "design-system",
    standards: [],
    rationale:
      "A style object exported from a .ts or .js module is applied to components like any stylesheet, so a literal color in it bypasses the token system and does not follow theme or dark-mode changes.",
    fixable: false,
    maturity: "experimental",
    since: "2026.12.6",
    domains: ["jsx"],
    personaGroup: "color-token",
  },
  properties: COLOR_PROPERTIES,
  sources: ["js-object"],
  create(context) {
    return {
      declaration(decl) {
        if (!COLOR_PROPERTIES.includes(decl.property)) return;
        const literal = colorLiteralIn(decl.value);
        if (!literal) return;
        const scale = context.matchScale("color", literal);
        context.report({
          decl,
          message: `Hardcoded color \`${literal}\` in style object property \`${decl.rawProperty || decl.property}\`; bind to a color token.${scale?.note || ""}`,
          scale,
        });
      },
    };
  },
});
