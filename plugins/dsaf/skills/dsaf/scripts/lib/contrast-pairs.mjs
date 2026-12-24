/**
 * Which text and fill of a token file are drawn together, by their names alone. dsaf/dtcg-contrast-fail gates these pairs
 * (and the declared ones); every other failing pair is a possible one. A pair needs one row of PAIR_ROWS that has both
 * names, or a name of PAGE_TEXT and one of PAGE_FILL. docs/design-system-auditing.md prints the data, and
 * tests/rules/contrast-pairs.mjs compares it and makes names from every row.
 */

const list = (text) => text.split(" ");
/** Words that are left out wherever they stand. */
export const IGNORED_WORDS = list("component components semantic semantics theme themes token tokens sys system alias aliases core global ui ds ref foundation foundations");
/** Words for the normal state, left out after another word: "button.bg.default" is "button.bg". */
export const NORMAL_WORDS = list("default rest base");
/** A text without a state is also the text of its fill in these states, unless the state has a text of its own. */
export const STATE_WORDS = list("hover hovered active pressed focus focused");
/** A first word that all names of a file share is its prefix ("acme-body-bg") and left out, but not when it is one of these. */
export const COMPONENT_WORDS = list(
  "accordion alert avatar badge banner breadcrumb btn button callout card checkbox chip dialog drawer dropdown field footer form header hero input item label link list menu modal nav navbar notification " +
    "pagination panel pill popover progress radio row section select sidebar slider snackbar stepper switch tab table tabs tag textarea tile toast toggle toolbar tooltip"
);

/** Words that a pattern names together: `TEXT-X` stands for "text-X", "fg-X" and so on. */
export const SETS = {
  TEXT: list("text fg foreground ink"),
  NOUN: list("title heading subtitle caption copy"),
  FILL: list("bg background surface fill"),
  SURFACE: list("bg background surface canvas"),
  PLACE: list("default base main page body app root screen site content paper elevation layer surface container card panel raised sunken elevated overlay lowest lower low high higher highest variant dim bright 1 2 3 4 5"),
  TONE: list(
    "main neutral body paragraph label content title heading subtitle caption copy primary secondary tertiary quaternary muted subtle subtlest subdued weak faint strong emphasis link links visited " +
      "accent brand danger error critical destructive attention warning warn success positive negative info notice help helper hint placeholder"
  ),
};
/** "text-white" on "bg-white": such an X says how the text looks or ranks, not what it stands on. */
export const LOOKS = list("white black light dark gray grey red orange yellow green teal cyan blue purple pink primary secondary tertiary quaternary");

/**
 * X and Y stand for one or more words, the same in both names. `next`: fills of the text only when the file has none of
 * `fill` for the same X. `when`: the row counts only in a file with one of these names. `except`: X (or Y) is not only LOOKS
 * and numbers, and has no shade ("gray-900"). Such a Y is right after a component, and a number also after a word of TONE
 * or in a possible pair. Y never is a word of TEXT ("text-on-x" on "text-x"). `only`: the last word of X, without a number, is one of these. `ownText`: a possible pair at
 * most when the fill has an "on-" text of its own. `possible`: a possible pair at most, for a text without a fill of its own. `no`:
 * such names are no pair, whatever another row says.
 */
export const PAIR_ROWS = [
  { text: ["on-X", "TEXT-on-X"], fill: ["X", "X-color", "brand-X"], next: ["FILL-X", "X-FILL"], from: "Material 3: `on-primary` on `primary`" },
  { text: ["Y-on-X"], fill: ["Y-X"], next: ["Y-FILL-X"], from: "`button.on-primary` on `button.primary`; Material 3: `inverse-on-surface` on `inverse-surface`" },
  { text: ["X-foreground", "X-fg"], fill: ["X", "X-color"], next: ["X-FILL", "FILL-X"], from: "shadcn/ui, HeroUI: `card-foreground` on `card`" },
  { text: ["X-contrast", "X-contrast-text", "X-contrast-color"], fill: ["X", "X-color", "X-main", "X-9", "X-solid", "X-filled"], next: ["X-FILL"], from: "MUI (`main`), Radix Themes (`9`), Chakra UI (`solid`), Mantine (`filled`), PrimeVue" },
  { text: ["X-content"], fill: ["X"], from: "daisyUI: `success-content` on `success`" },
  { text: ["X-text", "X-ink", "X-color", "X-NOUN", "X-NOUN-color"], fill: ["X-FILL"], ownText: true, from: "Bootstrap: `btn-color` on `btn-bg`" },
  { text: ["X-text", "X-ink", "X-color", "X-NOUN", "X-NOUN-color"], fill: ["X"], only: list("card panel canvas surface layer page"), from: "`card-text` on `card`; `danger-text` is as often a text for the page" },
  { text: ["X-TEXT-Y", "X-color-Y"], fill: ["X-FILL-Y"], except: "Y", ownText: true, from: "Carbon: `tag-color-red` on `tag-background-red`; Fluent UI: `neutral-foreground-1` on `neutral-background-1`" },
  { text: ["palette-X-foreground-Y"], fill: ["palette-X-background-Y"], from: "Fluent UI" },
  { text: ["X-TEXT-Y", "X-color-Y"], fill: ["X-FILL"], except: "Y", possible: true, from: "`card-text-2` on `card-bg`" },
  { text: ["TEXT-X"], fill: ["FILL-X"], except: "X", ownText: true, from: "Primer: `fgColor-muted` on `bgColor-muted`" },
  { text: ["text-1"], fill: ["surface-1"], from: "Open Props" },
  { text: ["text-2"], fill: ["surface-2"], from: "Open Props" },
  { text: ["muted-foreground"], fill: ["background", "card", "popover"], from: "shadcn/ui" },
  {
    text: ["on-surface", "on-surface-variant"],
    fill: ["surface", "surface-dim", "surface-bright", "surface-container", "surface-container-lowest", "surface-container-low", "surface-container-high", "surface-container-highest"],
    when: ["primary-container", "surface-container"],
    from: "Material 3",
  },
  { text: ["on-X-fixed-variant"], fill: ["X-fixed"], from: "Material 3" },
  { text: ["X-fg"], fill: ["X-subtle"], from: "Chakra UI" },
  { text: ["X-light-color"], fill: ["X-light"], from: "Mantine" },
  { text: ["base-content"], fill: ["base-100", "base-200", "base-300"], from: "daisyUI" },
  { text: ["X-text-emphasis"], fill: ["X-bg-subtle"], from: "Bootstrap" },
  { text: ["fg-on-emphasis"], fill: ["bg-X-emphasis"], from: "Primer" },
  { text: ["fg-X"], fill: ["bg-X-muted"], from: "Primer" },
  { text: ["neutral-foreground-on-X"], fill: ["X-background"], from: "Fluent UI" },
  { text: ["text-X-on-bg-fill"], fill: ["bg-fill-X"], from: "Polaris" },
  { text: ["text", "text-TONE", "X-text"], fill: ["bg-container", "bg-elevated"], when: ["bg-layout"], from: "Ant Design" },
  { text: ["text-inverse", "text-X-inverse"], fill: ["background-X-bold"], from: "Atlassian" },
  { text: ["text-accent-X-bolder"], fill: ["background-accent-X-subtle"], from: "Atlassian" },
  { text: ["text-accent-X-bolder"], fill: ["background-accent-X-bolder"], no: true, from: "Atlassian: the text is for the `subtle` fill" },
  { text: ["text-inverse"], fill: ["background-warning-bold"], no: true, from: "Atlassian: it has `text.warning.inverse`" },
  { text: ["tertiary-color"], fill: ["tertiary-bg"], no: true, from: "Bootstrap: two ranks, the lightest text and the lightest fill" },
  { text: ["neutral-foreground-4"], fill: ["neutral-background-4"], no: true, from: "Fluent UI: the numbers are ranks" },
  { text: ["status-X-foreground-3", "palette-X-foreground-3"], fill: ["status-X-background-3", "palette-X-background-3"], no: true, from: "Fluent UI: one color for both" },
  { text: ["brand-foreground-inverted"], fill: ["brand-background-inverted"], no: true, from: "Fluent UI: text for the inverted neutral fill" },
];
/** Text for the page, and the page with its plain surfaces. A surface that has a text of its own takes no page text. */
export const PAGE_TEXT = list("TEXT TEXT-TEXT NOUN on-SURFACE TEXT-on-SURFACE TEXT-TONE TEXT-TONE-TONE NOUN-TONE body-TEXT body-color default-TEXT base-TEXT main-TEXT page-TEXT muted-TEXT link-TEXT TEXT-TONE-hover TEXT-link-active link-TEXT-hover link-TEXT-active");
export const PAGE_FILL = list("SURFACE card panel layer SURFACE-PLACE SURFACE-PLACE-PLACE PLACE-SURFACE PLACE-SURFACE-PLACE SURFACE-SURFACE SURFACE-PLACE-SURFACE layer-PLACE card-PLACE panel-PLACE");

const SHADE_RE = /(?:^|-)(?:25|50|75|[1-9]00|950)(?:-|$)/;
/** A pattern as a test of a name: what X and Y stand for, or null. X and Y that are known stand for themselves. */
const compile = (pattern) => {
  const parts = pattern.split("-").map((p) => (p === "X" || p === "Y" ? `(?<${p}>.+)` : SETS[p] ? `(?:${SETS[p].join("|")})` : p));
  const re = new RegExp(`^${parts.join("-")}$`);
  return (name) => {
    const m = re.exec(name);
    return m && { X: m.groups?.X, Y: m.groups?.Y };
  };
};
/** The names that a fill pattern stands for when X and Y are known: "X-FILL" is "card-bg", "card-background" and so on. */
const namesFor = (pattern, known) => pattern.split("-").reduce((names, p) => names.flatMap((n) => (known[p] ? [known[p]] : SETS[p] ?? [p]).map((w) => (n ? `${n}-${w}` : w))), [""]);
const hasUnknown = (pattern, known) => /(?:^|-)[XY](?:-|$)/.test(pattern.replace(/(^|-)([XY])(?=-|$)/g, (m, dash, p) => (known[p] ? dash : m)));
/** A row for no pair also counts in a group, such as "brandA.tertiary-color". */
const inGroup = (row, patterns) => (row.no ? patterns.flatMap((p) => [p, `Y-${p}`]) : patterns);
const rows = PAIR_ROWS.map((row) => ({ ...row, fill: inGroup(row, row.fill), test: inGroup(row, row.text).map(compile), when: row.when?.map(compile) }));
const [pageText, pageFill] = [PAGE_TEXT, PAGE_FILL].map((patterns) => patterns.map(compile));

const [ignored, normal, states, components] = [IGNORED_WORDS, NORMAL_WORDS, STATE_WORDS, COMPONENT_WORDS].map((words) => new Set(words));
const roleWords = new Set([...SETS.TEXT, ...SETS.FILL]);
/** Nothing but words for a look or rank ("primary", "4", "primary-light"), or a shade. */
const isLook = (name) => name.split("-").every((w) => LOOKS.includes(w) || /^\d+$/.test(w)) || SHADE_RE.test(name);

/** The words of a token name: path, dashes, camel case and digits. "accent1Text" is accent, 1, text. */
const nameWords = (path) =>
  String(path)
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .replace(/(^|[^a-z])on(?=(?:primary|secondary|accent|brand|danger|error|warning|success|info|surface|background|bg|card|panel|inverse|dark|light)(?![a-z]))/g, "$1on ")
    .replace(/\d+/g, (n) => ` ${Number(n)} `)
    .split(/[^a-z0-9]+/)
    .filter((w) => w && !ignored.has(w))
    .map((w) => (/^colou?rs?$/.test(w) ? "color" : w));
const withoutColorGroup = (words) => words.slice(words.findIndex((w) => w !== "color"));

const textEndRe = new RegExp(`(?:^|-)(?:${SETS.TEXT.join("|")})$`);
const cached = (fn) => {
  const known = new Map();
  return (key) => known.get(key) ?? known.set(key, fn(key)).get(key);
};

/**
 * Tests for the colors of one mode, each `{ path, roleBasePath }`: the second is the name without its mode. `isText` is
 * true for a name that says that it is a text, `isPageFill` for the page and its plain surfaces, and `isTaken` for a name that
 * has a partner of its own. `pair` is "yes" for a text that is drawn on a fill, "next" when only a better fill stops it, or null.
 */
export function contrastPairTest(entries) {
  const baseOf = (entry) => entry.roleBasePath ?? entry.path;
  const all = entries.map((e) => withoutColorGroup(nameWords(baseOf(e))));
  const prefix = [];
  for (let w; all.length > 2 && (w = all[0][prefix.length]) && !components.has(w) && !roleWords.has(w); prefix.push(w)) {
    if (!all.every((words) => words.length > prefix.length + 1 && words[prefix.length] === w)) break;
  }

  /** The name of a path as the patterns read it. "color" is a word after another one ("btn-color"), but not in "bg-color". */
  const nameOf = (words) => {
    const kept = words.filter((w, i) => i === 0 || !normal.has(w)).filter((w, i, all) => i === 0 || w !== "color" || !roleWords.has(all[i - 1]));
    return { full: kept.join("-").slice(0, 300), name: kept.filter((w) => !states.has(w)).join("-").slice(0, 300), state: kept.filter((w) => states.has(w)).join("-") };
  };
  const parse = cached((key) => {
    // "bg.dark" next to "bg.light" can be two modes of "bg" or two fills: "on-dark" is for the second reading.
    const paths = key.split("\0").map((path) => withoutColorGroup(nameWords(path)));
    const read = paths.map((words) => nameOf(prefix.length > 0 && prefix.every((w, i) => words[i] === w) ? withoutColorGroup(words.slice(prefix.length)) : words));
    const { full, state } = read[0];
    return { readings: [...new Set([...read, ...paths.map(nameOf)].map((r) => r.name))], state, isPageText: pageText.some((test) => test(full)), isPageFill: pageFill.some((test) => test(full)) };
  });
  const get = (entry) => parse(`${baseOf(entry)}\0${entry.path}`);
  const names = [...new Set(entries.map(get))];
  const byName = new Map();
  for (const n of names) for (const r of n.readings) (byName.get(r) ?? byName.set(r, []).get(r)).push(n);
  const readings = [...byName.keys()];

  const activeRows = rows.filter((row) => !row.when || readings.some((r) => row.when.some((test) => test(r.replace(/-(?:light|dark)$/, "")))));
  const allFills = cached((pattern) => readings.filter(compile(pattern)).flatMap((r) => byName.get(r)));
  // Without a component, "acme.text.primary" is a brand or a mode and a rank.
  const isRank = (row, { X, Y }) =>
    row.except === "X" ? isLook(X) : isLook(Y) && !X.split("-").some((w) => components.has(w)) && !(/^\d+$/.test(Y) && (row.possible || SETS.TONE.includes(X.split("-").at(-1))));
  const isTextOfRow = (row, { X, Y }) => !SETS.TEXT.includes(Y) && !(row.except && isRank(row, { X, Y })) && !(row.only && !row.only.includes(X.replace(/-\d+$/, "").split("-").at(-1)));
  const matchesOf = (text, row) => row.test.flatMap((test) => text.readings.map(test)).filter((m) => m && isTextOfRow(row, m));
  /** What the rows give for a name as the text: for each row its fills, and the fills of `next`. */
  const hits = cached((text) =>
    activeRows.map((row) => {
      const found = matchesOf(text, row);
      return [row.fill, row.next ?? []].map((patterns) =>
        found.flatMap((known) => patterns.flatMap((p) => (hasUnknown(p, known) ? allFills(p) : namesFor(p, known).flatMap((name) => byName.get(name) ?? [])))).filter((n) => n !== text)
      );
    })
  );
  const texts = new Set(names.filter((n) => activeRows.some((row) => !row.no && !row.possible && matchesOf(n, row).length > 0)));
  /** A token that is itself the text of another one ("card-color" with "card-bg") is no fill. */
  const isFill = cached((n) => !n.isPageText && !hits(n).some((found, i) => !activeRows[i].no && found.flat().length > 0));
  // What an "on-" text stands on, as "group|name": "text-on-danger" is for "bg-danger" and "danger-bg", "text-on-emphasis" for "bg-danger-emphasis", "tag-on-red" for "tag-bg-red".
  const onTexts = new Set(
    readings.map((r) => /^(?:(.+)-)?on-(.+)$/.exec(r)).filter(Boolean).map(([, group = "", name]) => `${group.replace(textEndRe, "")}|${name}`)
  );
  const hasOnText = cached((n) => {
    const words = n.readings[0].split("-");
    const at = words.findIndex((w) => SETS.FILL.includes(w));
    const [before, after] = [words.slice(0, Math.max(at, 0)), words.slice(at + 1)];
    const isOwn = (group, name) => onTexts.has(`${group.join("-")}|${name.join("-")}`);
    return at !== -1 && (after.length > 0 ? after.some((_, i) => isOwn(before, after.slice(i))) : before.some((_, i) => isOwn(before.slice(0, i), before.slice(i))));
  });
  /** The fills of a text, each "yes" or "next", when the states are left out. */
  const fillsOf = cached((text) => {
    const fills = new Map();
    const found = hits(text).map((lists) => lists.map((list) => list.filter(isFill)));
    activeRows.forEach((row, i) => {
      const [first, next] = found[i];
      if (row.no || row.possible) return;
      for (const n of next) if (first.length === 0 || !fills.has(n)) fills.set(n, first.length === 0 ? "yes" : "next");
      for (const n of first) fills.set(n, row.ownText && hasOnText(n) ? fills.get(n) ?? "next" : "yes");
    });
    if (fills.size === 0) for (const n of found.filter((_, i) => activeRows[i].possible).flat(2)) fills.set(n, "next");
    for (const n of found.filter((_, i) => activeRows[i].no).flat(2)) fills.delete(n);
    return fills;
  });
  const ownTexts = new Set();
  for (const t of [...texts].filter((n) => !n.isPageText)) for (const [n, found] of fillsOf(t)) if (found === "yes") ownTexts.add(n);
  const pair = (textEntry, fillEntry) => {
    const [text, fill] = [get(textEntry), get(fillEntry)];
    if (text === fill) return null;
    const isSameState = text.state === fill.state;
    let found = isSameState || !text.state ? fillsOf(text).get(fill) : null;
    if (!isSameState && found && [...texts].some((t) => t.state === fill.state && fillsOf(t).get(fill) === "yes")) found = null;
    return found === "yes" || (text.isPageText && fill.isPageFill && !ownTexts.has(fill)) ? "yes" : found ?? null;
  };
  const isTaken = (entry) => {
    const name = get(entry);
    return texts.has(name) && !name.isPageText ? [...fillsOf(name).values()].includes("yes") : ownTexts.has(name);
  };
  return { isText: (entry) => get(entry).isPageText || texts.has(get(entry)), isPageFill: (entry) => get(entry).isPageFill, isTaken, pair };
}
