import { defineRule } from "../rule-api.mjs";
import { COLOR_PROPERTIES, replaceCssVarCallsWithTokenMarker } from "../lib/css-core.mjs";

const HEX_RE = /(?<![\w&#-])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![\w-])/;
const COLOR_FN_START_RE = /(?<![\w-])(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/gi;

function matchParens(s) {
  const closeMap = new Map();
  const stack = [];
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === "\\" && i + 1 < s.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < s.length) {
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(") stack.push(i);
    else if (ch === ")" && stack.length > 0) closeMap.set(stack.pop(), i);
  }
  return closeMap;
}

function maskUrlCalls(str) {
  if (!str.includes("(")) return str;
  let out = "";
  let pos = 0;
  let parens = null;
  for (let i = 0; i < str.length; i++) {
    if (
      (str[i] === "u" || str[i] === "U") &&
      (str[i + 1] === "r" || str[i + 1] === "R") &&
      (str[i + 2] === "l" || str[i + 2] === "L") &&
      (i === 0 || !/[a-zA-Z0-9_-]/.test(str[i - 1]))
    ) {
      let k = i + 3;
      while (k < str.length && /\s/.test(str[k])) k++;
      if (str[k] === "(") {
        parens ??= matchParens(str);
        const closeIdx = parens.get(k);
        if (closeIdx !== undefined) {
          out += str.slice(pos, i) + " __URL__ ";
          pos = closeIdx + 1;
          i = closeIdx;
          continue;
        }
      }
    }
  }
  return pos === 0 ? str : out + str.slice(pos);
}

/** The first hard-coded color literal in a style value, or null (named colors and var() are not literals here). */
export function colorLiteralIn(value) {
  const { masked: noVar } = replaceCssVarCallsWithTokenMarker(String(value || ""));
  const s = maskUrlCalls(noVar);
  const hex = HEX_RE.exec(s);
  if (hex) return hex[0];
  COLOR_FN_START_RE.lastIndex = 0;
  let m;
  let parens = null;
  while ((m = COLOR_FN_START_RE.exec(s)) !== null) {
    parens ??= matchParens(s);
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = parens.get(openIdx);
    if (closeIdx === undefined) continue;
    const inner = s.slice(openIdx + 1, closeIdx);
    if (!/\bvar\s*\(|__TOKEN__|--/.test(inner) && /\d/.test(inner)) return s.slice(m.index, closeIdx + 1);
    COLOR_FN_START_RE.lastIndex = openIdx + 1;
  }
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
  properties: [...COLOR_PROPERTIES],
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
