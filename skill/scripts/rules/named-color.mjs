import { defineRule } from "../rule-api.mjs";
import { COLOR_PROPERTIES } from "../lib/css-core.mjs";

export { COLOR_PROPERTIES };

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

// COLOR_PROPERTIES imported from ../lib/css-core.mjs (includes logical properties, filter, backdrop-filter).

// Functions whose arguments are colors written in place; every other function (var, env, url, theme, map-get, darken,
// calc ...) is skipped whole, so `var(--red)` and `map-get($c, red)` are not read as literals.
const COLOR_ARG_FUNCTIONS = /^(?:-webkit-|-moz-)?(?:repeating-)?(?:linear|radial|conic)-gradient$|^(?:color-mix|light-dark|drop-shadow)$/i;
const REL_COLOR_FUNCTIONS = /^(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)$/i;

/** Bare named colors in a CSS value, in order. Exported for the self-test in rule-api consumers. */
export function namedColorsInValue(value) {
  const s = String(value || "");
  const out = [];
  const isCssNewline = (ch) => ch === "\n" || ch === "\r" || ch === "\f";
  const isValidCssEscape = (idx) => idx < s.length && s[idx] === "\\" && idx + 1 < s.length && !isCssNewline(s[idx + 1]);
  const isCssIdentStartChar = (idx) => {
    if (idx >= s.length) return false;
    const code = s.charCodeAt(idx);
    return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code >= 0x80;
  };
  const wouldStartCssIdent = (idx) => {
    if (idx >= s.length) return false;
    if (isCssIdentStartChar(idx) || isValidCssEscape(idx)) return true;
    if (s[idx] === "-") {
      if (idx + 1 >= s.length) return false;
      return s[idx + 1] === "-" || isCssIdentStartChar(idx + 1) || isValidCssEscape(idx + 1);
    }
    return false;
  };
  const decodeCssEscapeAt = (idx) => {
    let p = idx + 1;
    if (p < s.length && /[0-9a-fA-F]/.test(s[p])) {
      let hexEnd = p;
      while (hexEnd < s.length && hexEnd - p < 6 && /[0-9a-fA-F]/.test(s[hexEnd])) hexEnd++;
      const cp = Number.parseInt(s.slice(p, hexEnd), 16);
      p = hexEnd;
      if (p < s.length) {
        if (s[p] === "\r" && s[p + 1] === "\n") p += 2;
        else if (s[p] === " " || s[p] === "\t" || s[p] === "\n" || s[p] === "\r" || s[p] === "\f") p++;
      }
      const ch = cp === 0 || (cp >= 0xd800 && cp <= 0xdfff) || cp > 0x10ffff ? "\uFFFD" : String.fromCodePoint(cp);
      return { ch, next: p };
    }
    return { ch: s[p], next: p + 1 };
  };
  const skipBalanced = (open) => {
    let depth = 0;
    for (let k = open; k < s.length; k++) {
      const c = s[k];
      if (c === "\\") {
        if (isValidCssEscape(k)) k = decodeCssEscapeAt(k).next - 1;
      } else if (c === '"' || c === "'") {
        for (k++; k < s.length && s[k] !== c; k++) {
          if (s[k] === "\\") {
            if (k + 1 < s.length && s[k + 1] === "\r" && s[k + 2] === "\n") k += 2;
            else k++;
          }
        }
      } else if (c === "(") depth++;
      else if (c === ")" && --depth === 0) return k + 1;
    }
    return s.length;
  };
  for (let i = 0; i < s.length; ) {
    const c = s[i];
    if (c === '"' || c === "'") {
      let k = i + 1;
      while (k < s.length && s[k] !== c) {
        if (s[k] === "\\") k += s[k + 1] === "\r" && s[k + 2] === "\n" ? 3 : 2;
        else k++;
      }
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
    if (wouldStartCssIdent(i)) {
      let k = i;
      let word = "";
      let endedWithEscSpace = false;
      while (k < s.length) {
        const ch = s[k];
        if (ch === "\\") {
          if (!isValidCssEscape(k)) break;
          const esc = decodeCssEscapeAt(k);
          endedWithEscSpace = esc.ch === " " || esc.ch === "\t";
          word += esc.ch;
          k = esc.next;
        } else if (/[A-Za-z0-9_-]/.test(ch) || s.charCodeAt(k) >= 0x80) {
          endedWithEscSpace = false;
          word += ch;
          k++;
        } else {
          break;
        }
      }
      const prev = i > 0 ? s[i - 1] : "";
      let next = k;
      if (!endedWithEscSpace) {
        while (next < s.length && s[next] === " ") next++;
      }
      if (!endedWithEscSpace && s[next] === "(") {
        let enter = COLOR_ARG_FUNCTIONS.test(word);
        if (!enter && REL_COLOR_FUNCTIONS.test(word)) {
          let p = next + 1;
          while (p < s.length && /\s/.test(s[p])) p++;
          enter = /^from(?=\s)/i.test(s.slice(p, p + 5));
        }
        i = enter ? next + 1 : skipBalanced(next);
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
      "Replace the named color with a color token (var(--color-*) or a theme variable). white and black are reported only when a project color token has exactly that value; transparent, currentColor and the CSS-wide keywords are never reported. Stylesheets, <style> blocks and CSS-in-JS tagged templates (styled-components, emotion) are read; a `${...}` interpolation is never read as a color. With `--rule named-color`, `dsaf fix` replaces the literal with var(--token) only for an exact match to exactly one CSS custom property that is defined at :root or in Tailwind @theme to a static color and that nothing else in the project can change, and only where the literal is a plain property value in a stylesheet or a .vue, .svelte or .html <style> block (not a string, comment, url(), var() fallback, token or theme block, or Sass or Less function argument); near matches need --allow-near, and every other finding is listed with the reason. Without `--rule` the finding is listed with the token to write.",
    basis: "design-system",
    standards: [],
    rationale:
      "A named color is a hard-coded color written as a word: it bypasses the token system like a hex literal, so it does not follow theme, dark-mode or brand changes.",
    fixable: true,
    maturity: "experimental",
    since: "2026.12.6",
    domains: ["css", "jsx", "html"],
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
