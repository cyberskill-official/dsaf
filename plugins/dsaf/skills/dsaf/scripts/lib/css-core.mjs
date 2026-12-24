/**
 * Shared CSS token-header, property, and var()-masking helpers (zero external dependencies).
 */

export const COLOR_PROPERTIES = Object.freeze([
  "color",
  "background-color",
  "border-color",
  "border-top-color",
  "border-right-color",
  "border-bottom-color",
  "border-left-color",
  "border-inline-color",
  "border-inline-start-color",
  "border-inline-end-color",
  "border-block-color",
  "border-block-start-color",
  "border-block-end-color",
  "outline-color",
  "fill",
  "stroke",
  "caret-color",
  "accent-color",
  "text-decoration-color",
  "text-emphasis-color",
  "column-rule-color",
  "stop-color",
  "flood-color",
  "lighting-color",
  "scrollbar-color",
  "-webkit-text-fill-color",
  "-webkit-text-stroke-color",
  "background",
  "background-image",
  "border",
  "border-top",
  "border-right",
  "border-bottom",
  "border-left",
  "border-inline",
  "border-inline-start",
  "border-inline-end",
  "border-block",
  "border-block-start",
  "border-block-end",
  "outline",
  "box-shadow",
  "text-shadow",
  "text-decoration",
  "column-rule",
  "filter",
  "backdrop-filter",
]);

export function splitTopLevelCommas(selStr) {
  const parts = [];
  let start = 0;
  let paren = 0;
  let brack = 0;
  let q = null;
  for (let i = 0; i < selStr.length; i++) {
    const ch = selStr[i];
    if (q) {
      if (ch === "\\" && i + 1 < selStr.length) {
        i += i + 2 < selStr.length && selStr[i + 1] === "\r" && selStr[i + 2] === "\n" ? 2 : 1;
      } else if (ch === q) q = null;
      continue;
    }
    if (ch === "\\" && i + 1 < selStr.length) {
      i += i + 2 < selStr.length && selStr[i + 1] === "\r" && selStr[i + 2] === "\n" ? 2 : 1;
      continue;
    }
    if (ch === '"' || ch === "'") q = ch;
    else if (ch === "(") paren++;
    else if (ch === ")" && paren > 0) paren--;
    else if (ch === "[") brack++;
    else if (ch === "]" && brack > 0) brack--;
    else if (ch === "," && paren === 0 && brack === 0) {
      parts.push(selStr.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = selStr.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

export const SINGLE_THEME_ATTR_OR_CLASS =
  "(?:\\[data-(?:uxs-)?theme(?:\\s*(?:[~|^$*]?=[^\\]]*))?\\]|\\.(?:dark|light))";
export const HOST_THEME_ARGS =
  "(?:\\.(?:dark|light)|\\[data-(?:uxs-)?theme(?:\\s*(?:[~|^$*]?=[^\\]]*))?\\])(?:\\s*,\\s*(?:\\.(?:dark|light)|\\[data-(?:uxs-)?theme(?:\\s*(?:[~|^$*]?=[^\\]]*))?\\]))*";
export const SINGLE_TOKEN_SELECTOR_RE = new RegExp(
  `^(?:@theme(?:\\s+(?:inline|static|reference|default))*|@property\\s+--[a-zA-Z0-9_-]+|(?::root|:host)${SINGLE_THEME_ATTR_OR_CLASS}*|:host\\(\\s*${HOST_THEME_ARGS}\\s*\\)|(?:html|body)?${SINGLE_THEME_ATTR_OR_CLASS}+)$`,
  "i"
);

export function isTokenDefinitionHeader(hdr) {
  const clean = String(hdr || "").trim();
  if (!clean) return false;
  const branches = splitTopLevelCommas(clean);
  return branches.length > 0 && branches.every((b) => SINGLE_TOKEN_SELECTOR_RE.test(b.trim().replace(/\s+/g, " ")));
}

export const NESTED_THEME_PART = "(?:\\.(?:dark|light)|\\[data-(?:uxs-)?theme(?:\\s*(?:[~|^$*]?=[^\\]]*))?\\])";
export const NESTED_THEME_ANCESTOR_RE = new RegExp(`^(?:(?:html|body)${NESTED_THEME_PART}+|${NESTED_THEME_PART}+)$`, "i");
export const NESTED_TOKEN_MODIFIER_RE = new RegExp(
  `^(?:&(?:${NESTED_THEME_PART}|:(?:where|is)\\([^()]+\\))*|(?:(?:html|body)${NESTED_THEME_PART}+|${NESTED_THEME_PART}+|:(?:where|is)\\([^()]+\\))\\s+&)$`,
  "i"
);

export function areValidNestedThemePseudos(branch) {
  for (const pm of branch.matchAll(/:(?:where|is)\(([^()]+)\)/gi)) {
    const innerBranches = splitTopLevelCommas(pm[1]);
    if (innerBranches.length === 0 || !innerBranches.every((ib) => NESTED_THEME_ANCESTOR_RE.test(ib.trim()))) {
      return false;
    }
  }
  return true;
}

export function isNestedTokenModifierHeader(hdr) {
  const clean = String(hdr || "").trim();
  if (!clean) return false;
  const branches = splitTopLevelCommas(clean);
  return (
    branches.length > 0 &&
    branches.every((b) => {
      const tb = b.trim().replace(/\s+/g, " ");
      return NESTED_TOKEN_MODIFIER_RE.test(tb) && areValidNestedThemePseudos(tb);
    })
  );
}

const cssEscAdvance = (str, i) => (i + 2 < str.length && str[i + 1] === "\r" && str[i + 2] === "\n" ? 2 : 1);

/** Find matching `)` index for `(` at `openIdx` inside a CSS value string. */
export function findBalancedCssParenEnd(str, openIdx) {
  if (openIdx < 0 || str[openIdx] !== "(") return -1;
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === "\\" && i + 1 < str.length) {
        i += cssEscAdvance(str, i);
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < str.length) {
      i += cssEscAdvance(str, i);
      continue;
    }
    if (ch === "/" && str[i + 1] === "*") {
      const ce = str.indexOf("*/", i + 2);
      if (ce === -1) return -1;
      i = ce + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * The branches of a selector list, with those of each `:is(…)` and `:where(…)` as branches of their own: `:is(.a, .b):focus` is
 * `.a:focus` and `.b:focus`. One of a `:where(…)` keeps it, for its specificity.
 */
export function selectorBranches(list) {
  const written = (branch) => {
    for (const at of branch.length > 4096 ? [] : branch.matchAll(/:(is|where|matches)\(/gi)) {
      const from = at.index + at[0].length;
      const end = findBalancedCssParenEnd(branch, from - 1);
      const inner = end === -1 ? [] : splitTopLevelCommas(branch.slice(from, end));
      if (inner.length < 2) continue;
      return inner.map((x) => branch.slice(0, at.index) + (at[1].toLowerCase() === "where" ? `:where(${x})` : x) + branch.slice(end + 1));
    }
    return [branch];
  };
  let all = splitTopLevelCommas(list);
  for (let next = all, depth = 0; depth < 9; depth++, all = next) {
    next = all.flatMap(written);
    if (next.length === all.length || next.length > 1024) break;
  }
  return all;
}

/**
 * The key, in a finding about a selector list, of `{ size, get }`: `get()` gives the selectors that have the defect, `.a:focus` alone
 * when `.b:focus` has a ring, and judges `size` selectors for that. Each is `{ selector, at, of }`: number `at` of the `of` in the
 * list. The pre-edit gate asks for them, and a report for their number (countBadBranches). A symbol, so it goes with a copy of the finding and no report prints it.
 */
export const BAD_BRANCHES = Symbol("dsaf.badBranches");
const MAX_JUDGED_BRANCHES = 64;
/**
 * `{ [BAD_BRANCHES] }` for a finding about `list` when `isBad` holds for one of its selectors, each judged alone, as in rules of
 * their own. Null when it holds for none. A whole `:is(…)` has the defect when none of its selectors has it alone, for they all have
 * the specificity of the strongest one.
 */
export function badBranches(list, isBad) {
  const branches = splitTopLevelCommas(String(list || "")).map((branch) => branch.trim()).filter(Boolean);
  const all = branches.map((branch) => selectorBranches(branch));
  const size = all.flat().length;
  // Not judged one by one.
  if (size === 0 || size > MAX_JUDGED_BRANCHES || list.includes(".dsaf-nested-parent-")) return isBad(list) ? {} : null;
  if (!branches.some(isBad)) return null;
  let n = 0;
  const places = all.map((inner) => inner.map((selector) => ({ selector, at: n++, of: size })));
  const get = () =>
    places.filter((_, i) => branches.length === 1 || isBad(branches[i])).flatMap((inner) => {
      const bad = inner.length > 1 ? inner.filter((one) => isBad(one.selector)) : inner;
      return bad.length > 0 ? bad : inner;
    });
  return { [BAD_BRANCHES]: { size: size > 1 ? size : 0, get } };
}

/** Keeps the selectors of a finding that is dropped because `kept` is at the same place. Not judged in one of them: not judged. */
export function keepBadBranches(kept, dropped) {
  const [a, b] = [kept[BAD_BRANCHES], dropped[BAD_BRANCHES]];
  if (a && b) {
    // By its text, for the two can stand in different lists, one for each branch of a condition.
    const get = () => {
      const all = a.get();
      return [...all, ...b.get().filter((y) => !all.some((x) => x.selector === y.selector))];
    };
    kept[BAD_BRANCHES] = { size: Math.max(a.size, b.size), get };
  } else delete kept[BAD_BRANCHES];
}

const MAX_COUNTED_BRANCHES = 1000; // in one file; each takes up to a millisecond in a large one
/**
 * Puts the number of selectors with the defect in `defectCount` of each finding of a file, for the report, in place of BAD_BRANCHES.
 * A list of one selector gets a 1, so that a baseline can tell that a second one is new. Findings that are not judged one by one get none.
 */
export function countBadBranches(findings) {
  const lists = findings.filter((f) => f[BAD_BRANCHES]);
  const isCounted = lists.reduce((n, f) => n + f[BAD_BRANCHES].size, 0) <= MAX_COUNTED_BRANCHES;
  for (const f of lists) {
    const { size, get } = f[BAD_BRANCHES];
    delete f[BAD_BRANCHES];
    if (isCounted || size === 0) f.defectCount = get().length;
  }
}

/** Replace balanced `var(...)` calls with ` __TOKEN__ ` in a single O(N) stack pass. */
export function replaceCssVarCallsWithTokenMarker(valStr) {
  const s = String(valStr || "");
  if (!s.includes("(") || (!s.includes("v") && !s.includes("V"))) {
    return { masked: s, hasVar: false };
  }
  const frames = [];
  const spans = [];
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === "\\" && i + 1 < s.length) {
        i += cssEscAdvance(s, i);
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < s.length) {
      i += cssEscAdvance(s, i);
      continue;
    }
    if (ch === "/" && s[i + 1] === "*") {
      const ce = s.indexOf("*/", i + 2);
      if (ce === -1) break;
      i = ce + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (
      (ch === "v" || ch === "V") &&
      (s[i + 1] === "a" || s[i + 1] === "A") &&
      (s[i + 2] === "r" || s[i + 2] === "R") &&
      (i === 0 || !/[a-zA-Z0-9_-]/.test(s[i - 1]))
    ) {
      let k = i + 3;
      while (k < s.length && /\s/.test(s[k])) k++;
      if (s[k] === "(") {
        frames.push({ varStart: i });
        i = k;
        continue;
      }
    }
    if (ch === "(") {
      frames.push({ varStart: -1 });
    } else if (ch === ")" && frames.length > 0) {
      const frame = frames.pop();
      if (frame.varStart !== -1) {
        // An enclosing balanced var(...) closes after any nested var(...) inside it, so drop enclosed spans.
        while (spans.length > 0 && spans[spans.length - 1][0] >= frame.varStart) {
          spans.pop();
        }
        spans.push([frame.varStart, i]);
      }
    }
  }
  if (spans.length === 0) return { masked: s, hasVar: false };
  let out = "";
  let pos = 0;
  for (const [start, end] of spans) {
    out += s.slice(pos, start) + " __TOKEN__ ";
    pos = end + 1;
  }
  return { masked: out + s.slice(pos), hasVar: true };
}

/**
 * Custom properties that a library, and not the project, defines or reads. Every entry is the prefix the library really
 * emits, with its hyphen, so that `--twitter-blue` or `--nextStep` stays a project variable: Tailwind (`--tw-`), Next
 * (`--next-`, `--nextjs-`), Ant Design (`--ant-`), WordPress (`--wp--preset--*`, `--wpds-*`), VitePress (`--vp-`),
 * Bootstrap (`--bs-`), Material Components (`--mdc-`) and so on. `--_x` and `--a_x` are private by convention.
 */
export const LIBRARY_VAR_RE =
  /^--(?:(?:tw|radix|next|nextjs|vite|sb|storybook|chakra|mui|mantine|ant|antd|wp|wpds|vp|shiki|bs|mdc|swiper)-|_|[a-z]{1,2}_)/i;

export const CSS_NAMED_COLORS = Object.freeze({
  aliceblue: "f0f8ff", antiquewhite: "faebd7", aqua: "00ffff", aquamarine: "7fffd4", azure: "f0ffff",
  beige: "f5f5dc", bisque: "ffe4c4", black: "000000", blanchedalmond: "ffebcd", blue: "0000ff",
  blueviolet: "8a2be2", brown: "a52a2a", burlywood: "deb887", cadetblue: "5f9ea0", chartreuse: "7fff00",
  chocolate: "d2691e", coral: "ff7f50", cornflowerblue: "6495ed", cornsilk: "fff8dc", crimson: "dc143c",
  cyan: "00ffff", darkblue: "00008b", darkcyan: "008b8b", darkgoldenrod: "b8860b", darkgray: "a9a9a9",
  darkgreen: "006400", darkgrey: "a9a9a9", darkkhaki: "bdb76b", darkmagenta: "8b008b", darkolivegreen: "556b2f",
  darkorange: "ff8c00", darkorchid: "9932cc", darkred: "8b0000", darksalmon: "e9967a", darkseagreen: "8fbc8f",
  darkslateblue: "483d8b", darkslategray: "2f4f4f", darkslategrey: "2f4f4f", darkturquoise: "00ced1", darkviolet: "9400d3",
  deeppink: "ff1493", deepskyblue: "00bfff", dimgray: "696969", dimgrey: "696969", dodgerblue: "1e90ff",
  firebrick: "b22222", floralwhite: "fffaf0", forestgreen: "228b22", fuchsia: "ff00ff", gainsboro: "dcdcdc",
  ghostwhite: "f8f8ff", gold: "ffd700", goldenrod: "daa520", gray: "808080", green: "008000",
  greenyellow: "adff2f", grey: "808080", honeydew: "f0fff0", hotpink: "ff69b4", indianred: "cd5c5c",
  indigo: "4b0082", ivory: "fffff0", khaki: "f0e68c", lavender: "e6e6fa", lavenderblush: "fff0f5",
  lawngreen: "7cfc00", lemonchiffon: "fffacd", lightblue: "add8e6", lightcoral: "f08080", lightcyan: "e0ffff",
  lightgoldenrodyellow: "fafad2", lightgray: "d3d3d3", lightgreen: "90ee90", lightgrey: "d3d3d3", lightpink: "ffb6c1",
  lightsalmon: "ffa07a", lightseagreen: "20b2aa", lightskyblue: "87cefa", lightslategray: "778899", lightslategrey: "778899",
  lightsteelblue: "b0c4de", lightyellow: "ffffe0", lime: "00ff00", limegreen: "32cd32", linen: "faf0e6",
  magenta: "ff00ff", maroon: "800000", mediumaquamarine: "66cdaa", mediumblue: "0000cd", mediumorchid: "ba55d3",
  mediumpurple: "9370db", mediumseagreen: "3cb371", mediumslateblue: "7b68ee", mediumspringgreen: "00fa9a", mediumturquoise: "48d1cc",
  mediumvioletred: "c71585", midnightblue: "191970", mintcream: "f5fffa", mistyrose: "ffe4e1", moccasin: "ffe4b5",
  navajowhite: "ffdead", navy: "000080", oldlace: "fdf5e6", olive: "808000", olivedrab: "6b8e23",
  orange: "ffa500", orangered: "ff4500", orchid: "da70d6", palegoldenrod: "eee8aa", palegreen: "98fb98",
  paleturquoise: "afeeee", palevioletred: "db7093", papayawhip: "ffefd5", peachpuff: "ffdab9", peru: "cd853f",
  pink: "ffc0cb", plum: "dda0dd", powderblue: "b0e0e6", purple: "800080", rebeccapurple: "663399",
  red: "ff0000", rosybrown: "bc8f8f", royalblue: "4169e1", saddlebrown: "8b4513", salmon: "fa8072",
  sandybrown: "f4a460", seagreen: "2e8b57", seashell: "fff5ee", sienna: "a0522d", silver: "c0c0c0",
  skyblue: "87ceeb", slateblue: "6a5acd", slategray: "708090", slategrey: "708090", snow: "fffafa",
  springgreen: "00ff7f", steelblue: "4682b4", tan: "d2b48c", teal: "008080", thistle: "d8bfd8",
  tomato: "ff6347", turquoise: "40e0d0", violet: "ee82ee", wheat: "f5deb3", white: "ffffff",
  whitesmoke: "f5f5f5", yellow: "ffff00", yellowgreen: "9acd32",
});
