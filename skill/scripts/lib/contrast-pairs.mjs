/**
 * Which text and fill of a token file are drawn together, by their names alone. dsaf/dtcg-contrast-fail gates these pairs
 * (and the declared ones); every other failing pair is a possible one. The data is also the table in
 * docs/design-system-auditing.md, which tests/rules/contrast-pairs.mjs compares with it.
 */

const list = (text) => text.split(" ");
/** Words that say nothing about the pair, wherever they stand. */
export const IGNORED_WORDS = list("color colors colour colours component components semantic semantics theme themes token tokens sys system alias aliases core global ui ds ref foundation foundations");
/** Words for the normal state: "button.bg.default" is "button.bg". */
export const NORMAL_WORDS = list("default rest base");
/** A text without a state is also the text of its fill in these states, unless the state has a text of its own. */
export const STATE_WORDS = list("hover hovered active pressed focus focused");
/** The words that say that a name is a fill. "container" is none: in Material 3 "primary-container" is another fill than "primary". */
export const FILL_ROLES = list("bg background surface fill");

/** The words that say that a name is a text. `bare`: also the text of a fill without a fill word ("card"); `role`: of one with a fill word ("card-bg"). */
export const TEXT_ROLES = [
  { words: ["on"], bare: true, role: true, from: "Material 3: `on-primary` on `primary`" },
  { words: ["foreground"], bare: true, role: true, from: "shadcn/ui, HeroUI: `card-foreground` on `card`" },
  { words: ["contrast-text"], bare: true, role: true, from: "MUI: `primary.contrastText`" },
  { words: list("text fg ink title heading subtitle caption copy"), bare: false, role: true, from: "Primer: `fgColor-muted` on `bgColor-muted`; Atlassian: `color.text.danger` on `color.background.danger`" },
  { words: ["content"], bare: true, role: false, from: "daisyUI: `success-content` on `success`" },
  { words: ["contrast"], bare: true, role: false, from: "Radix Themes: `accent-contrast`" },
  { words: ["color"], bare: false, role: true, from: "Bootstrap: `btn-color` on `btn-bg`; Carbon: `tag-color-red` on `tag-background-red`" },
];

/** Text names that say how the text looks or ranks, not what it stands on: "text.white" is not for "bg.white", nor "text.primary" for "bg.primary". */
export const TEXT_LOOKS = list("white black light dark");
export const TEXT_RANKS = list("primary secondary tertiary quaternary");

/** Pairs of well-known systems whose names differ in another word. X stands for one or more words. */
export const SYSTEM_PAIRS = [
  { system: "shadcn/ui", text: ["muted-foreground"], fill: list("card popover") },
  { system: "a `brand` group", text: ["on-X"], fill: ["brand-X"] },
  { system: "Material 3", text: list("on-surface on-surface-variant"), fill: list("surface surface-dim surface-bright surface-container surface-container-lowest surface-container-low surface-container-high surface-container-highest") },
  { system: "Material 3", text: ["on-X-fixed-variant"], fill: ["X-fixed"] },
  { system: "MUI", text: ["X-contrast-text"], fill: ["X-main"] },
  { system: "Radix Themes", text: ["X-contrast"], fill: ["X-9"] },
  { system: "Chakra UI", text: ["X-contrast"], fill: ["X-solid"] },
  { system: "Chakra UI", text: ["X-fg"], fill: ["X-subtle"] },
  { system: "Mantine", text: ["X-contrast"], fill: ["X-filled"] },
  { system: "Mantine", text: ["X-light-color"], fill: ["X-light"] },
  { system: "daisyUI", text: ["base-content"], fill: list("base-100 base-200 base-300") },
  { system: "Bootstrap", text: ["X-text-emphasis"], fill: ["X-bg-subtle"] },
  { system: "Primer", text: ["fg-on-emphasis"], fill: list("bg-emphasis bg-X-emphasis") },
  { system: "Primer", text: ["fg-X"], fill: ["bg-X-muted"] },
  { system: "Fluent UI", text: ["neutral-foreground-on-X"], fill: ["X-background"] },
  { system: "Atlassian", text: ["text-inverse"], fill: ["background-X-bold"] },
  { system: "Atlassian", text: ["text-X-inverse"], fill: ["background-X-bold"] },
  { system: "Atlassian", text: ["text-accent-X-bolder"], fill: ["background-accent-X-subtle"] },
];
/** Names of well-known systems that have the same words and are not drawn together. */
export const SYSTEM_NO_PAIRS = [
  { system: "Atlassian", text: ["text-accent-X-bolder"], fill: ["background-accent-X-bolder"] }, // text for the "subtle" fill
  { system: "Atlassian", text: ["text-inverse"], fill: ["background-warning-bold"] }, // it has "text.warning.inverse"
  { system: "Bootstrap", text: ["tertiary-color"], fill: ["tertiary-bg"] }, // two ranks: the lightest text and the lightest fill
  { system: "Fluent UI", text: ["neutral-foreground-4"], fill: ["neutral-background-4"] }, // the numbers are ranks
  { system: "Fluent UI", text: ["status-X-foreground-3", "palette-X-foreground-3"], fill: ["status-X-background-3", "palette-X-background-3"] }, // one color for both
  { system: "Fluent UI", text: ["brand-foreground-inverted"], fill: ["brand-background-inverted"] }, // text for the inverted neutral fill
];

/** Text for the page, and the page with its plain surfaces: a noun with any of the words, or one of the names. A page text is not used on a surface that has a text of its own ("card-foreground" on "card"). The noun of a text stands first ("text.link"), and "text" also last ("link-text"). */
export const PAGE_TEXT = {
  nouns: list("text fg foreground ink title heading subtitle caption copy"),
  words: list(
    "default base main neutral body paragraph label content primary secondary tertiary quaternary muted subtle subtlest subdued weak faint strong emphasis link links hover visited " +
      "accent brand danger error critical destructive attention warning warn success positive negative info notice help helper hint placeholder"
  ),
  names: list("muted-foreground on-surface on-background"),
};
export const PAGE_FILL = {
  nouns: list("bg background surface canvas card panel layer"),
  words: list("default base main page body app root screen site content paper elevation raised sunken elevated overlay container lowest lower low high higher highest variant dim bright 1 2 3 4 5"),
};

const [ignored, normal, states, fillRoles] = [IGNORED_WORDS, NORMAL_WORDS, STATE_WORDS, FILL_ROLES].map((words) => new Set(words));
/** A fill that is a surface by its name alone: "card-text" is on "card", "danger-text" is as often danger-colored text for the page as text on "danger". */
const isSurfaceWord = (w) => fillRoles.has(w) || /^(?:card|panel|canvas)$/.test(w);
const isColorWord = (w) => /^colou?r$/.test(w);
/** Shades of a scale ("gray-900") are no names for a pair, but for "on-gray-900". */
const isShade = (w) => /^(?:25|50|75|[1-9]00|950)$/.test(w);

/** The words of a token name: path, dashes, camel case and digits. "accent1Text" is accent, 1, text. */
export const nameWords = (path) =>
  String(path)
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .replace(/(^|[^a-z])on(?=(?:primary|secondary|accent|brand|danger|error|warning|success|info|surface|background|bg|card|panel|inverse|dark|light)(?![a-z]))/g, "$1on ")
    .replace(/\d+/g, (n) => ` ${Number(n)} `)
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/** The words of a name without its state and the words for "normal", in any order, and the state. */
function restOf(words) {
  const own = words.filter((w) => !ignored.has(w) && !states.has(w));
  const named = own.filter((w) => !normal.has(w));
  return { rest: (named.length > 0 ? named : own).sort().join(" "), state: words.filter((w) => states.has(w)).sort().join(" ") };
}

/** What a text says about its fill: the words that are left without the word for "text", or null for a name that is no text. */
function textOf(words, plain) {
  const own = words.filter((w) => !ignored.has(w));
  // "card-title-bg" is a fill, and so is Ant Design's "bg-text-hover".
  const last = own.findLast((w) => !states.has(w) && !normal.has(w) && !/^\d+$/.test(w));
  if ((fillRoles.has(last) || /^(?:bg|background)$/.test(own[0])) && !own.includes("on")) return null;
  for (const { words: roles, bare, role } of TEXT_ROLES) {
    for (const name of roles) {
      if (name === "color") {
        // "btn-color" is a text; the "color" of "theme.color.card" is a group.
        if (words.some((w, i) => isColorWord(w) && words.slice(0, i).some((x) => !ignored.has(x)))) return { ...restOf(own), bare, role };
        continue;
      }
      const parts = name.split("-");
      const at = own.findLastIndex((_, i) => parts.every((p, k) => own[i + k] === p));
      const isLast = own.slice(at + parts.length).every((w) => states.has(w) || normal.has(w));
      if (at === -1 || (name === "on" ? isLast : /^cont(?:ent|rast)$/.test(name) && !isLast)) continue;
      let left = own.toSpliced(at, parts.length);
      // "text.on-primary" says twice that it is a text.
      if (name === "on") left = left.filter((w) => !/^(?:text|fg|foreground)$/.test(w));
      const isLook = /^(?:text|fg)$/.test(name) && plain.length === 2 && (TEXT_LOOKS.some((w) => plain.includes(w)) || (plain[0] === name && TEXT_RANKS.includes(plain[1])));
      if (isLook || (name !== "on" && left.some(isShade))) return { rest: "", state: "", bare: false, role: false };
      return { ...restOf(left), bare, role };
    }
  }
  return null;
}

/** The names that a fill goes by: as it stands, and without each one of its fill words. */
function fillsOf(words) {
  const own = words.filter((w) => !ignored.has(w));
  const names = [{ ...restOf(own), role: own.some(isSurfaceWord) }];
  own.forEach((w, i) => fillRoles.has(w) && names.push({ ...restOf(own.toSpliced(i, 1)), role: true }));
  return names;
}

const [systemPairs, systemNoPairs] = [SYSTEM_PAIRS, SYSTEM_NO_PAIRS].map((rows) => rows.map(({ text, fill }) => [text, fill].map((names) => names.map((name) => name.split("-")))));
const cached = (fn) => {
  const known = new Map();
  return (key) => known.get(key) ?? known.set(key, fn(key)).get(key);
};
/** The words that X stands for, "" for a name without X, or null when the name is another one. */
function matchName(pattern, words) {
  const at = pattern.indexOf("X");
  if (at === -1) return pattern.join(" ") === words.join(" ") ? "" : null;
  const [head, tail] = [pattern.slice(0, at), pattern.slice(at + 1)];
  if (words.length <= head.length + tail.length || !head.every((w, i) => w === words[i]) || !tail.every((w, i) => w === words[words.length - tail.length + i])) return null;
  const x = words.slice(head.length, words.length - tail.length).join(" ");
  return isColorWord(x) ? null : x;
}
/** The rows that a name matches on one side (0 the text, 1 the fill), each with what X stands for. */
const rowsOf = (rows, side, spellings) =>
  rows.flatMap((row, i) => {
    const xs = row[side].flatMap((name) => spellings.map((words) => matchName(name, words))).filter((x) => x !== null);
    return xs.length > 0 ? [[i, xs]] : [];
  });
const shareRow = (textRows, fillRows) => textRows.some(([i, xs]) => fillRows.some(([k, ys]) => i === k && (xs.includes("") || ys.some((y) => y === "" || xs.includes(y)))));

/** "text.on-X" is "on-X". */
const withoutTextNoun = (name) => (name[1] === "on" && /^(?:text|fg|foreground)$/.test(name[0]) ? name.slice(1) : name);
function isPageText(name) {
  const { nouns, words, names } = PAGE_TEXT;
  const [noun, ...rest] = name.at(-1) === "text" ? ["text", ...name.slice(0, -1)] : name;
  if (names.includes(withoutTextNoun(name).join("-"))) return true;
  // "text-hover" is the text of something that has a state, and that is not the page.
  return nouns.includes(noun) && rest.every((w) => nouns.includes(w) || words.includes(w)) && (rest.length === 0 || rest.some((w) => !states.has(w)));
}
/** Tests the words of a name: is it the page or one of its plain surfaces? */
export const isPageFill = (name) => name.some((w) => PAGE_FILL.nouns.includes(w)) && name.every((w) => PAGE_FILL.nouns.includes(w) || PAGE_FILL.words.includes(w));

/**
 * Tests for the names in `paths` (all colors of one mode). `isText` is true for a name that says that it is a text, and
 * `isTaken` for one that has a partner of its own; `reason` says why a text is drawn on a fill: "name" (the same words), "system" (a pair of a known system), "page"
 * (text for the page on the page), or null.
 */
export function contrastPairTest(paths) {
  const parsed = new Map();
  const all = paths.map(nameWords);
  // "--bs-body-color" next to "--bs-body-bg": a word that all names start with is the prefix of the file.
  let prefix = 0;
  while (all.length > 2 && all.every((w) => w.length > prefix + 1 && w[prefix] === all[0][prefix])) prefix++;
  const parse = (path) => {
    if (!parsed.has(path)) {
      const words = nameWords(path);
      const [full, bare] = [words, words.slice(prefix)].map((n) => n.filter((w) => !ignored.has(w) || isColorWord(w)));
      const plain = bare.filter((w) => !isColorWord(w));
      // The rows of known systems name some words that this rule leaves out ("light-color", "base-content"), and write "on-X" for "text.on-X".
      const forRows = [full, bare, plain, withoutTextNoun(plain)].map((n) => n.filter((w) => !states.has(w))).flatMap((n) => [n, n.filter((w) => !normal.has(w))]);
      parsed.set(path, { text: textOf(words, plain), fills: fillsOf(words), isPageText: isPageText(plain), isPageFill: isPageFill(plain), state: restOf(words).state });
      for (const [key, rows] of [["pairs", systemPairs], ["noPairs", systemNoPairs]]) parsed.get(path)[key] = [0, 1].map((side) => rowsOf(rows, side, forRows));
    }
    return parsed.get(path);
  };
  const names = [...new Set(paths)].map(parse);
  const texts = names.filter((n) => n.text);
  const isSameName = ({ text }, { fills: [full] }) => text.rest !== "" && full.rest === text.rest && (text.bare || (text.role && full.role));
  /** "on-primary" is the text of "primary"; of "surface-primary" only when there is no "primary". */
  const hasPlainFill = cached((text) => names.some((n) => !n.text && (isSameName(text, n) || shareRow(text.pairs[0], n.pairs[1]))));
  /** Why the names pair when their states are left out. */
  const reasonOf = (text, fill) => {
    if (shareRow(text.noPairs[0], fill.noPairs[1])) return null;
    if (isSameName(text, fill)) return "name";
    if (shareRow(text.pairs[0], fill.pairs[1])) return "system";
    const { rest, role } = text.text;
    return rest && role && fill.fills.some((f, i) => i > 0 && f.rest === rest) && !hasPlainFill(text) ? "name" : null;
  };
  const hasOwnText = cached((fill) => texts.some((t) => !t.isPageText && reasonOf(t, fill)));
  const reason = (textPath, fillPath) => {
    const [text, fill] = [parse(textPath), parse(fillPath)];
    if (!text.text || text === fill) return null;
    const isSameState = text.state === fill.state;
    const why = isSameState || !text.state ? reasonOf(text, fill) : null;
    if (why && (isSameState || !texts.some((t) => t.state === fill.state && reasonOf(t, fill)))) return why;
    return text.isPageText && fill.isPageFill && !hasOwnText(fill) ? "page" : null;
  };
  /** Does a name have a partner of its own ("button.ink" and "button.bg")? The text of the page has none. */
  const isTaken = cached((path) => {
    const name = parse(path);
    return name.text ? !name.isPageText && names.some((n) => reasonOf(name, n)) : hasOwnText(name);
  });
  return { isText: (path) => parse(path).text !== null, isTaken, reason };
}
