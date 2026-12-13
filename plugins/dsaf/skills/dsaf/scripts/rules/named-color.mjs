import { defineRule } from "../rule-api.mjs";

// CSS Color 4 named colors (transparent and currentColor are keywords, not literals, and are never reported).
export const NAMED_COLORS = new Set(
  (
    "aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown " +
    "burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan " +
    "darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred " +
    "darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink " +
    "deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold " +
    "goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush " +
    "lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey " +
    "lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow " +
    "lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen " +
    "mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin " +
    "navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise " +
    "palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue " +
    "saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow " +
    "springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen"
  ).split(" ")
);

// Properties whose value is (or contains) a color. Other properties (animation-name, grid-area, content, transition ...)
// can hold the same words as names and are not read.
export const COLOR_PROPERTIES = [
  "color", "background-color", "border-color", "border-top-color", "border-right-color", "border-bottom-color",
  "border-left-color", "border-inline-color", "border-inline-start-color", "border-inline-end-color", "border-block-color",
  "border-block-start-color", "border-block-end-color", "outline-color", "fill", "stroke", "caret-color", "accent-color",
  "text-decoration-color", "text-emphasis-color", "column-rule-color", "stop-color", "flood-color", "lighting-color",
  "scrollbar-color", "-webkit-text-fill-color", "-webkit-text-stroke-color", "background", "background-image", "border",
  "border-top", "border-right", "border-bottom", "border-left", "border-inline", "border-inline-start",
  "border-inline-end", "border-block", "border-block-start", "border-block-end", "outline", "box-shadow", "text-shadow",
  "text-decoration", "column-rule",
];

// Functions whose arguments are colors written in place; every other function (var, env, url, theme, map-get, darken,
// calc ...) is skipped whole, so `var(--red)` and `map-get($c, red)` are not read as literals.
const COLOR_ARG_FUNCTIONS = /^(?:-webkit-|-moz-)?(?:repeating-)?(?:linear|radial|conic)-gradient$|^(?:color-mix|light-dark|drop-shadow)$/i;

/** Bare named colors in a CSS value, in order. Exported for the self-test in rule-api consumers. */
export function namedColorsInValue(value) {
  const s = String(value || "");
  const out = [];
  const skipBalanced = (open) => {
    let depth = 0;
    for (let k = open; k < s.length; k++) {
      const c = s[k];
      if (c === '"' || c === "'") {
        for (k++; k < s.length && s[k] !== c; k++) if (s[k] === "\\") k++;
      } else if (c === "(") depth++;
      else if (c === ")" && --depth === 0) return k + 1;
    }
    return s.length;
  };
  for (let i = 0; i < s.length; ) {
    const c = s[i];
    if (c === '"' || c === "'") {
      let k = i + 1;
      while (k < s.length && s[k] !== c) k += s[k] === "\\" ? 2 : 1;
      i = k + 1;
      continue;
    }
    if (c === "#" && s[i + 1] === "{") {
      let depth = 0;
      let k = i + 1;
      for (; k < s.length; k++) {
        if (s[k] === "{") depth++;
        else if (s[k] === "}" && --depth === 0) break;
      }
      i = k + 1;
      continue;
    }
    if (/[A-Za-z_-]/.test(c)) {
      let k = i + 1;
      while (k < s.length && /[\w-]/.test(s[k])) k++;
      const word = s.slice(i, k);
      const prev = i > 0 ? s[i - 1] : "";
      let next = k;
      while (next < s.length && s[next] === " ") next++;
      if (s[next] === "(") {
        i = COLOR_ARG_FUNCTIONS.test(word) ? next + 1 : skipBalanced(next);
        continue;
      }
      // `$red` (Sass), `@red` (Less), `.red`, `#red` and `theme.red` are names, not color literals
      if (!/[$@.#\w]/.test(prev) && NAMED_COLORS.has(word.toLowerCase())) out.push({ word, index: i });
      i = k;
      continue;
    }
    i++;
  }
  return out;
}

export default defineRule({
  meta: {
    id: "dsaf/named-color",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Named CSS color (red, blue, ...) used as a value outside token definitions.",
    help:
      "Replace the named color with a color token (var(--color-*) or a theme variable). white and black are reported only when a project color token has exactly that value; transparent, currentColor and the CSS-wide keywords are never reported. Stylesheets, <style> blocks and CSS-in-JS tagged templates (styled-components, emotion) are read; a `${...}` interpolation is never read as a color. `dsaf fix` replaces the literal with var(--token) only for an exact match to exactly one CSS custom property that is defined once, at :root or in Tailwind @theme, to a static color, and only where the literal is a plain property value in a stylesheet or a .vue, .svelte or .html <style> block (not a string, comment, url(), var() fallback, token or theme block, or Sass or Less function argument); near matches need --allow-near, and every other finding is listed as skipped with the reason.",
    basis: "design-system",
    standards: [],
    rationale:
      "A named color is a hard-coded color written as a word: it bypasses the token system like a hex literal, so it does not follow theme, dark-mode or brand changes.",
    fixable: true,
    maturity: "experimental",
    since: "2026.12.6",
    domains: ["css", "html"],
    personaGroup: "color-token",
  },
  properties: COLOR_PROPERTIES,
  // CSS-in-JS tagged templates (styled.x`...`, css`...`) are read too; object values are often data, not styles (see
  // dsaf/style-object-color).
  sources: ["stylesheet", "style-block", "css-template"],
  create(context) {
    return {
      declaration(decl) {
        if (!COLOR_PROPERTIES.includes(decl.property)) return;
        for (const { word } of namedColorsInValue(decl.value)) {
          const low = word.toLowerCase();
          const scale = context.matchScale("color", low);
          // white and black are everywhere for good reasons (mask, print, contrast pairs); only a token with that exact
          // value makes the literal a duplicate of the design system.
          if ((low === "white" || low === "black") && scale?.scaleClass !== "exact") continue;
          context.report({
            decl,
            message: `Named color \`${word}\` in \`${decl.property}: ${decl.value}\`; bind to a color token.${scale?.note || ""}`,
            scale,
          });
        }
      },
    };
  },
});
