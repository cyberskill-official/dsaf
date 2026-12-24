/**
 * Which token names are a contrast pair (skill/scripts/lib/contrast-pairs.mjs). `docsTables()` is the two tables of
 * docs/design-system-auditing.md, made from the code, and run.mjs compares the texts. `node tests/rules/contrast-pairs.mjs`
 * prints them. `wrongPairs()` makes names from every row. `PUBLISHED` has names and values of the published tokens of known systems (light mode, a selection for the
 * large ones), with the pairs that the system draws. `failing` are the pairs that are below 4.5:1 as published.
 */
import * as data from "../../skill/scripts/lib/contrast-pairs.mjs";
import { analyzeDtcgModesAndContrast } from "../../skill/scripts/audit-tokens.mjs";

const code = (names) => names.map((n) => `\`${n}\``).join(", ");
const note = ({ next, when, only, except, ownText, no, possible, from }) =>
  [no && "**No pair**, also in a group", possible && "**Possible pair** for a text without a fill of its own", from, next && `without such a fill also ${code(next)}`, when && `only in a file with ${code(when)}`, only && `X ends in ${code(only)}`, except === "X" && "X is no word for a look or rank",
    except === "Y" && "Y is a word for a look or rank only when X names a component" + (possible ? ", but it can be a number" : ", and a number also when X ends in a word of `TONE`"), ownText && "possible only when the fill has an `on-` text"].filter(Boolean).join("; ");
export const docsTables = () => [
  [
    "| Text | Fill | Known from, conditions |",
    "|---|---|---|",
    ...data.PAIR_ROWS.map((row) => `| ${code(row.text)} | ${code(row.fill)} | ${note(row)} |`),
    `| ${code(data.PAGE_TEXT)} | ${code(data.PAGE_FILL)} | Page text on the page and its plain surfaces |`,
  ].join("\n"),
  [
    "| Words | |",
    "|---|---|",
    ...Object.entries(data.SETS).map(([set, words]) => `| ${code(words)} | \`${set}\` in the table above |`),
    `| ${code(data.LOOKS)}, a shade such as \`900\` | Looks and ranks: alone after \`text\` they do not name a fill |`,
    `| ${code(data.STATE_WORDS)} | States |`,
    `| ${code(data.NORMAL_WORDS)} | The normal state, left out after another word |`,
    `| ${code(data.IGNORED_WORDS)} | Left out |`,
    `| ${code(data.COMPONENT_WORDS)} | Components: never left out as the prefix of a file |`,
  ].join("\n"),
];

/** Names made from a pattern, one for each word of its sets, with X and Y filled in. */
const namesOf = (pattern, X, Y) => {
  const parts = pattern.split("-");
  const count = Math.max(...parts.map((p) => data.SETS[p]?.length ?? 1));
  return Array.from({ length: count }, (_, i) => parts.map((p) => (p === "X" ? X : p === "Y" ? Y : data.SETS[p]?.[i % data.SETS[p].length] ?? p)).join("-"));
};
const SPELLINGS = {
  dashed: (n) => [n],
  nested: (n) => [n.replaceAll("-", ".")],
  camelCase: (n) => [n.replace(/-(\w)/g, (_, c) => c.toUpperCase())],
  group: (n) => [`color.${n}`],
  prefix: (n) => [`acme-${n}`],
  "mode last": (n) => [`${n}.light`, `${n}.dark`],
  "mode first": (n) => [`light.${n}`, `dark.${n}`],
};
/** Only for names that are no pair: a page text of one brand is not known as one. */
const NEAR_MISS_SPELLINGS = { ...SPELLINGS, "brand group": (n) => [`brandA.${n}`, `brandB.${n}`], "nested prefix": (n) => [`acme.color.${n.replaceAll("-", ".")}`] };
// Only after such a word "light" and "dark" at the end are modes and no shades.
const ROLE_RE = new RegExp(`(?:^|-)(?:${[...data.SETS.TEXT, ...data.SETS.NOUN, ...data.SETS.SURFACE, "card", "panel", "layer", "body-color"].join("|")})(?:-|$)`);
const gates = (names, spelling) => {
  const colors = names.flatMap(NEAR_MISS_SPELLINGS[spelling]).map((path) => ({ path, value: "#777777", type: "color" }));
  const [text, fill] = names.map((n) => NEAR_MISS_SPELLINGS[spelling](n));
  return analyzeDtcgModesAndContrast(colors).contrast.failingPairs.some((p) => text.includes(p.fg) && fill.includes(p.bg));
};
/** Every row with made-up names, in every spelling and state: the cases with a wrong answer. */
export function wrongPairs() {
  const wrong = [];
  let count = 0;
  const [texts, fills] = [data.PAGE_TEXT, data.PAGE_FILL].map((patterns) => patterns.flatMap((p) => namesOf(p)));
  const check = (want, names, spellings = Object.keys(want ? SPELLINGS : NEAR_MISS_SPELLINGS)) => {
    for (const spelling of spellings) {
      count++;
      if (gates([...names, "zork-ring", "quux-line"], spelling) !== want) wrong.push(`${spelling}: ${names.join(", ")}: ${want ? "not gated" : "gated"}`);
    }
  };
  const checkStates = (text, fill, more) => {
    check(true, [text, fill, ...more], Object.keys(SPELLINGS).filter((s) => s !== "mode last" || ROLE_RE.test(text) && ROLE_RE.test(fill)));
    check(true, [`${text}-hover`, `${fill}-hover`, ...more], ["dashed", "nested"]);
    check(true, [text, `${fill}-hover`, ...more], ["dashed", "nested"]);
    if (["bg-container", "bg-elevated"].includes(fill)) return; // page text, by its own list in any state
    check(false, [`${text}-hover`, fill, ...more], ["dashed"]);
    check(false, [text, `${fill}-hover`, `${text}-hover`, ...more], ["dashed"]);
  };
  for (const row of data.PAIR_ROWS) {
    for (const X of row.only ? row.only.map((w) => `violet-${w}`) : ["violet", "alert-violet", "plum"]) {
      const more = (row.when ?? []).slice(0, 1).flatMap((p) => namesOf(p, X, "loud"));
      for (const textPattern of row.text) {
        for (const fillPattern of [...row.fill, ...(row.next ?? [])]) {
          const [texts, fills] = [textPattern, fillPattern].map((p) => namesOf(p, X, "loud"));
          const isBound = [textPattern, fillPattern].every((p) => /(?:^|-)X(?:-|$)/.test(p));
          for (let i = 0; i < Math.max(texts.length, fills.length); i++) {
            const [text, fill] = [texts[i % texts.length], fills[i % fills.length]];
            if (row.no || row.possible) check(false, [text, fill, ...more]);
            else if (text !== fill && !more.includes(fill) && !/-surface-color$/.test(text)) checkStates(text, fill, more);
            if (!row.no && !row.possible) check(false, [text, isBound ? namesOf(fillPattern, `zork-${X}`, "loud")[i % fills.length] : fill.replace(/[^-]+$/, "zork"), ...more]);
            if (row.next?.includes(fillPattern)) check(false, [text, fill, ...namesOf(row.fill[0], X, "loud")], ["dashed"]);
          }
        }
      }
    }
  }
  for (const text of texts) for (const fill of fills.filter((_, i) => i % 7 === texts.indexOf(text) % 7)) check(true, [text, fill], ["dashed", "nested", "group", "mode last"]);
  for (const text of texts) check(false, [text, "bg-zork"]);
  // Two names that share only a rank, a look or a shade; and a fill that has an "on-" text of its own.
  for (const [i, text] of data.SETS.TEXT.entries()) {
    const fill = data.SETS.FILL[i];
    for (const look of ["primary", "secondary", "red", "4", "gray-900", "blue-4"]) check(false, [`${text}-${look}`, `${fill}-${look}`]);
    for (const [X, on] of [["violet", "violet"], ["violet-emphasis", "emphasis"]]) {
      for (const more of [`on-${on}`, `${text}-on-${on}`]) {
        check(true, [`${text}-${X}`, `${fill}-${X}`]);
        check(false, [`${text}-${X}`, `${fill}-${X}`, more]);
        check(false, [`${text}-${X}`, `${fill}-${X}-default`, more], ["dashed", "nested", "prefix", "brand group"]);
        if (X === on && /text|ink/.test(text)) check(false, [`${X}-${text}`, `${X}-${fill}`, more]);
      }
    }
  }
  for (const fill of fills) check(false, ["text", fill, `${fill}-foreground`], ["dashed"]);
  return { count, wrong };
}

const shadcn = `foreground > background; muted-foreground > background card popover muted
  ${"card popover primary secondary accent sidebar sidebar-primary sidebar-accent".replace(/\S+/g, "$&-foreground > $&;")}`;
export const PUBLISHED = [
  {
    system: "shadcn/ui",
    tokens: `background oklch(1 0 0), foreground oklch(0.145 0 0), card oklch(1 0 0), card-foreground oklch(0.145 0 0), popover oklch(1 0 0), popover-foreground oklch(0.145 0 0),
      primary oklch(0.205 0 0), primary-foreground oklch(0.985 0 0), secondary oklch(0.97 0 0), secondary-foreground oklch(0.205 0 0), muted oklch(0.97 0 0), muted-foreground oklch(0.556 0 0),
      accent oklch(0.97 0 0), accent-foreground oklch(0.205 0 0), destructive oklch(0.577 0.245 27.325), border oklch(0.922 0 0), input oklch(0.922 0 0), ring oklch(0.708 0 0),
      chart-1 oklch(0.87 0 0), chart-2 oklch(0.556 0 0), sidebar oklch(0.985 0 0), sidebar-foreground oklch(0.145 0 0), sidebar-primary oklch(0.205 0 0), sidebar-primary-foreground oklch(0.985 0 0),
      sidebar-accent oklch(0.97 0 0), sidebar-accent-foreground oklch(0.205 0 0), sidebar-border oklch(0.922 0 0), sidebar-ring oklch(0.708 0 0)`,
    pairs: shadcn,
    failing: "muted-foreground > muted",
  },
  {
    system: "Radix Themes 3.3.0",
    tokens: `accent-1 #fdfdfe, accent-3 #edf2fe, accent-9 #3e63dd, accent-10 #3358d4, accent-11 #3a5bc7, accent-12 #1f2d5c, accent-surface #f5f8ffcc, accent-contrast white,
      gray-1 #fcfcfc, gray-3 #f0f0f0, gray-9 #8d8d8d, gray-10 #838383, gray-11 #646464, gray-12 #202020, gray-surface #ffffffcc, gray-contrast white`,
    pairs: "accent-contrast > accent-9; gray-contrast > gray-9",
    failing: "gray-contrast > gray-9",
  },
  {
    system: "Material Web 2.5.0",
    tokens: `primary #6750a4, on-primary #fff, primary-container #eaddff, on-primary-container #4f378b, primary-fixed #eaddff, primary-fixed-dim #d0bcff, on-primary-fixed #21005d, on-primary-fixed-variant #4f378b,
      error #b3261e, on-error #fff, error-container #f9dedc, on-error-container #8c1d18, surface #fef7ff, surface-dim #ded8e1, surface-bright #fef7ff, surface-container-lowest #fff, surface-container #f3edf7,
      surface-container-highest #e6e0e9, on-surface #1d1b20, on-surface-variant #49454f, outline #79747e, inverse-surface #322f35, inverse-on-surface #f5eff7, inverse-primary #d0bcff, scrim #000`,
    pairs: `on-primary > primary; on-primary-container > primary-container; on-primary-fixed on-primary-fixed-variant > primary-fixed; on-error > error; on-error-container > error-container;
      on-surface on-surface-variant > surface surface-dim surface-bright surface-container-lowest surface-container surface-container-highest; inverse-on-surface > inverse-surface`,
  },
  {
    system: "daisyUI 5.8.3",
    tokens: `base-100 oklch(100% 0 0), base-200 oklch(98% 0 0), base-300 oklch(95% 0 0), base-content oklch(21% 0.006 285.885), primary oklch(45% 0.24 277.023), primary-content oklch(93% 0.034 272.788),
      secondary oklch(65% 0.241 354.308), secondary-content oklch(94% 0.028 342.258), success oklch(76% 0.177 163.223), success-content oklch(37% 0.077 168.94)`,
    pairs: "base-content > base-100 base-200 base-300; primary-content > primary; secondary-content > secondary; success-content > success",
    failing: "secondary-content > secondary",
  },
  {
    system: "Bootstrap 5.3.9",
    tokens: `bs-primary #0d6efd, bs-danger #dc3545, bs-light #f8f9fa, bs-primary-text-emphasis #052c65, bs-danger-text-emphasis #58151c, bs-primary-bg-subtle #cfe2ff, bs-danger-bg-subtle #f8d7da,
      bs-primary-border-subtle #9ec5fe, bs-body-color #212529, bs-body-bg #fff, bs-emphasis-color #000, bs-secondary-color rgba(33, 37, 41, 0.75), bs-secondary-bg #e9ecef, bs-tertiary-color rgba(33, 37, 41, 0.5),
      bs-tertiary-bg #f8f9fa, bs-link-color #0d6efd, bs-link-hover-color #0a58ca, bs-highlight-color #212529, bs-highlight-bg #fff3cd, bs-border-color #dee2e6, bs-form-valid-color #198754`,
    pairs: `bs-primary-text-emphasis > bs-primary-bg-subtle; bs-danger-text-emphasis > bs-danger-bg-subtle; bs-body-color > bs-body-bg; bs-secondary-color > bs-secondary-bg; bs-highlight-color > bs-highlight-bg`,
  },
  {
    system: "Primer 11.10.1",
    tokens: `fgColor-default #1f2328, fgColor-muted #59636e, fgColor-danger #d1242f, fgColor-attention #9a6700, fgColor-link #0969da, fgColor-onEmphasis #ffffff, fgColor-white #ffffff,
      bgColor-default #ffffff, bgColor-muted #f6f8fa, bgColor-inset #f6f8fa, bgColor-emphasis #25292e, bgColor-white #ffffff, bgColor-black #1f2328, bgColor-danger-muted #ffebe9, bgColor-danger-emphasis #cf222e,
      bgColor-attention-muted #fff8c5, bgColor-attention-emphasis #9a6700, button-danger-fgColor-rest #d1242f, button-danger-fgColor-hover #ffffff, button-danger-fgColor-active #ffffff,
      button-danger-bgColor-rest #f6f8fa, button-danger-bgColor-hover #cf222e, button-danger-bgColor-active #a40e26, button-primary-fgColor-rest #ffffff, button-primary-bgColor-rest #1f883d, button-primary-bgColor-hover #1c8139`,
    pairs: `fgColor-default fgColor-muted fgColor-danger fgColor-attention fgColor-link > bgColor-default; fgColor-muted > bgColor-muted; fgColor-danger > bgColor-danger-muted; fgColor-attention > bgColor-attention-muted;
      fgColor-onEmphasis > bgColor-emphasis bgColor-danger-emphasis bgColor-attention-emphasis; button-danger-fgColor-rest > button-danger-bgColor-rest; button-danger-fgColor-hover > button-danger-bgColor-hover;
      button-danger-fgColor-active > button-danger-bgColor-active; button-primary-fgColor-rest > button-primary-bgColor-rest button-primary-bgColor-hover`,
  },
  {
    system: "Carbon 11.88.0",
    tokens: `background #ffffff, background-brand #0f62fe, background-inverse #393939, background-inverse-hover #474747, layer-01 #f4f4f4, layer-02 #ffffff, layer-hover-01 #e8e8e8, layer-selected-01 #e0e0e0, layer-accent-01 #e0e0e0,
      text-primary #161616, text-secondary #525252, text-error #da1e28, text-inverse #ffffff, text-on-color #ffffff, tag-background-red #ffd7d9, tag-color-red #a2191f, tag-background-blue #d0e2ff, tag-color-blue #0043ce, button-primary #0f62fe`,
    pairs: "text-primary text-secondary text-error > background layer-01 layer-02; text-inverse > background-inverse background-inverse-hover; tag-color-red > tag-background-red; tag-color-blue > tag-background-blue",
  },
  {
    system: "Open Props 1.7.23",
    tokens: "link #4263eb, link-visited #ae3ec9, text-1 #030507, text-2 #495057, surface-1 #f8f9fa, surface-2 #e9ecef, surface-3 #dee2e6, surface-4 #ced4da",
    pairs: "text-1 > surface-1; text-2 > surface-2",
  },
  // Names of Arco Design: "4" is the lightest text and the strongest fill.
  {
    system: "Arco Design names",
    tokens: "color-text-1 #1d2129, color-text-4 #c9cdd4, color-fill-1 #f7f8fa, color-fill-4 #c9cdd4, color-bg-1 #ffffff, color-bg-4 #ffffff",
  },
  {
    system: "MUI theme",
    tokens: `palette.primary.main #1976d2, palette.primary.contrastText #fff, palette.warning.main #ed6c02, palette.warning.contrastText #fff, palette.text.primary rgba(0,0,0,0.87), palette.text.secondary rgba(0,0,0,0.6),
      palette.background.default #fff, palette.background.paper #fff, palette.grey.50 #fafafa, palette.grey.900 #212121, palette.common.black #000, palette.common.white #fff, palette.action.active rgba(0,0,0,0.54)`,
    pairs: "palette.primary.contrastText > palette.primary.main; palette.warning.contrastText > palette.warning.main; palette.text.primary palette.text.secondary > palette.background.default palette.background.paper",
    failing: "palette.warning.contrastText > palette.warning.main",
  },
  {
    system: "Zendesk Garden names",
    tokens: `foreground.default #293239, foreground.danger #cd3642, foreground.dangerEmphasis #8c232c, foreground.onEmphasis #ffffff, background.default #ffffff, background.danger #fff0f1, background.dangerEmphasis #cd3642`,
    pairs: "foreground.default foreground.danger foreground.dangerEmphasis > background.default; foreground.danger > background.danger",
  },
  {
    system: "Polaris 9.4.2",
    tokens: `bg rgba(241, 241, 241, 1), bg-inverse rgba(26, 26, 26, 1), bg-surface rgba(255, 255, 255, 1), bg-surface-critical rgba(254, 232, 235, 1), bg-fill rgba(255, 255, 255, 1), bg-fill-brand rgba(48, 48, 48, 1),
      bg-fill-brand-hover rgba(26, 26, 26, 1), bg-fill-critical rgba(199, 10, 36, 1), bg-fill-critical-hover rgba(163, 10, 36, 1), bg-fill-info rgba(145, 208, 255, 1), bg-fill-info-secondary rgba(213, 235, 255, 1),
      text rgba(48, 48, 48, 1), text-secondary rgba(97, 97, 97, 1), text-info rgba(0, 58, 90, 1), text-info-secondary rgba(0, 124, 180, 1), text-info-on-bg-fill rgba(0, 33, 51, 1), text-critical rgba(142, 11, 33, 1),
      text-critical-on-bg-fill rgba(255, 250, 251, 1), text-brand-on-bg-fill rgba(255, 255, 255, 1), text-brand-on-bg-fill-hover rgba(227, 227, 227, 1), text-inverse rgba(227, 227, 227, 1)`,
    pairs: `text text-secondary text-info text-info-secondary text-critical > bg bg-surface; text-info-on-bg-fill > bg-fill-info; text-critical-on-bg-fill > bg-fill-critical bg-fill-critical-hover;
      text-brand-on-bg-fill > bg-fill-brand; text-brand-on-bg-fill-hover > bg-fill-brand-hover; text-inverse > bg-inverse`,
    failing: "text-info-secondary > bg",
  },
  {
    system: "Atlassian 20.17.0",
    tokens: `text #292A2E, text.subtle #505258, text.subtlest #6B6E76, text.inverse #FFFFFF, text.accent.red #AE2E24, text.accent.red.bolder #5D1F1A, text.warning #9E4C00, text.warning.inverse #292A2E,
      background.accent.red.subtlest #FFECEB, background.accent.red.subtle #F87168, background.accent.red.bolder #C9372C, background.brand.bold #1868DB, background.danger.bold #C9372C, background.danger.bold.hovered #AE2E24,
      background.warning #FFF5DB, background.warning.hovered #FCE4A6, background.warning.bold #FBC828, elevation.surface #FFFFFF, elevation.surface.raised #FFFFFF, elevation.surface.sunken #F8F8F8`,
    pairs: `text text.subtle text.subtlest text.warning > elevation.surface elevation.surface.raised elevation.surface.sunken; text.warning > background.warning background.warning.hovered;
      text.inverse > background.brand.bold background.danger.bold background.danger.bold.hovered; text.warning.inverse > background.warning.bold; text.accent.red.bolder > background.accent.red.subtle`,
  },
  {
    system: "Fluent UI 1.0.0-alpha.25",
    tokens: `NeutralForeground1 #242424, NeutralForeground2 #424242, NeutralForeground4 #707070, NeutralForegroundOnBrand #ffffff, NeutralForegroundInverted #ffffff, BrandForeground1 #0f6cbd, BrandForeground2 #115ea3,
      BrandForeground2Hover #0f548c, BrandForegroundInverted #479ef5, CompoundBrandForeground1 #0f6cbd, NeutralBackground1 #ffffff, NeutralBackground2 #fafafa, NeutralBackground4 #f0f0f0, NeutralBackgroundInverted #292929,
      BrandBackground #0f6cbd, BrandBackgroundHover #115ea3, BrandBackground2 #ebf3fc, BrandBackground2Hover #cfe4fa, BrandBackgroundInverted #ffffff, CompoundBrandBackground #0f6cbd,
      StatusDangerBackground1 #fdf3f4, StatusDangerBackground2 #eeacb2, StatusDangerBackground3 #c50f1f, StatusDangerForeground1 #b10e1c, StatusDangerForeground2 #6e0811, StatusDangerForeground3 #c50f1f`,
    pairs: `NeutralForeground1 > NeutralBackground1; NeutralForeground2 > NeutralBackground2; NeutralForegroundOnBrand > BrandBackground BrandBackgroundHover; NeutralForegroundInverted > NeutralBackgroundInverted;
      BrandForeground2 > BrandBackground2; BrandForeground2Hover > BrandBackground2Hover; StatusDangerForeground1 > StatusDangerBackground1; StatusDangerForeground2 > StatusDangerBackground2`,
  },
  {
    system: "Ant Design 6.7.4",
    tokens: `primary #1677ff, text rgba(0,0,0,0.88), text-secondary rgba(0,0,0,0.65), text-light-solid #fff, bg-container #ffffff, bg-layout #f5f5f5, bg-spotlight rgba(0,0,0,0.85), bg-text-hover rgba(0,0,0,0.06),
      primary-bg #e6f4ff, primary-bg-hover #bae0ff, primary-text #1677ff, primary-text-hover #4096ff, primary-text-active #0958d9`,
    pairs: "text text-secondary primary-text > bg-container; primary-text > primary-bg; primary-text-hover > primary-bg-hover",
    failing: "primary-text > bg-container primary-bg; primary-text-hover > primary-bg-hover",
  },
  {
    system: "Chakra UI 3.38.0",
    tokens: `bg.DEFAULT #FFFFFF, bg.subtle #fafafa, bg.muted #f4f4f5, bg.inverted #09090B, bg.panel #FFFFFF, bg.error #fef2f2, fg.DEFAULT #09090B, fg.muted #52525b, fg.inverted #fafafa, fg.error #ef4444,
      red.contrast white, red.fg #991919, red.subtle #fee2e2, red.muted #fecaca, red.solid #dc2626, orange.contrast white, orange.fg #92310a, orange.subtle #ffedd5, orange.solid #ea580c`,
    pairs: `fg.DEFAULT fg.muted fg.error > bg.DEFAULT bg.panel; fg.muted > bg.muted; fg.error > bg.error; fg.inverted > bg.inverted; red.contrast > red.solid; red.fg > red.subtle; orange.contrast > orange.solid; orange.fg > orange.subtle`,
    failing: "fg.error > bg.DEFAULT bg.panel bg.error; orange.contrast > orange.solid",
  },
  {
    system: "HeroUI 2.4.26",
    tokens: `background.DEFAULT #FFFFFF, foreground.DEFAULT #11181C, content1.DEFAULT #FFFFFF, content1.foreground #11181C, primary.DEFAULT #006FEE, primary.foreground #fff, danger.DEFAULT #f31260, danger.foreground #ffffff`,
    pairs: "foreground.DEFAULT > background.DEFAULT; content1.foreground > content1.DEFAULT; primary.foreground > primary.DEFAULT; danger.foreground > danger.DEFAULT",
    failing: "danger.foreground > danger.DEFAULT",
  },
  {
    system: "Mantine 9.9.1",
    tokens: `primary-color-filled #228be6, primary-color-light #d0ebff, primary-color-light-color #1864ab, primary-color-contrast #fff, color-text #000, color-body #fff, color-dimmed #868e96,
      color-blue-text #228be6, color-blue-filled #228be6, color-blue-light #d0ebff, color-blue-light-hover #a5d8ff, color-blue-light-color #1864ab`,
    pairs: "primary-color-contrast > primary-color-filled; primary-color-light-color > primary-color-light; color-blue-light-color > color-blue-light color-blue-light-hover",
    failing: "primary-color-contrast > primary-color-filled; color-blue-light-color > color-blue-light-hover",
  },
  // Colored text and fills whose names do not say what is drawn on what: every pair is a possible one.
  {
    system: "Flowbite 5.0.0",
    tokens: `body oklch(44.6% 0.03 256.802), heading oklch(21% 0.034 264.665), fg-brand oklch(48.8% 0.243 264.376), fg-danger oklch(51.4% 0.222 16.935), neutral-primary #fff, brand oklch(48.8% 0.243 264.376),
      danger oklch(51.4% 0.222 16.935), danger-soft oklch(96.9% 0.015 12.422)`,
  },
  {
    system: "Spectrum 15.9.1",
    tokens: `accent-background-color-default rgb(59, 99, 251), accent-content-color-default rgb(59, 99, 251), background-base-color rgb(255, 255, 255), negative-background-color-default rgb(215, 50, 32), negative-content-color-default rgb(215, 50, 32)`,
  },
];

const pairList = (text = "") =>
  text.split(/;|\n/).filter((line) => line.trim()).flatMap((line) => {
    const [texts, fills] = line.split(">").map((side) => side.trim().split(/\s+/));
    return texts.flatMap((t) => fills.map((f) => `${t} > ${f}`));
  }).sort();
/** The failing pairs of a set, with its values or with one color for all: [got, expected]. */
export function publishedPairs({ tokens, pairs, failing }, isEqual) {
  const list = tokens.split(/,\s+(?=[\w.-]+ )(?![\d.]+[,)%])/).map((line) => /^(\S+) (.*)$/.exec(line.trim()).slice(1));
  const got = analyzeDtcgModesAndContrast(list.map(([path, value]) => ({ path, value: isEqual ? "#777777" : value, type: "color" }))).contrast.failingPairs;
  return [got.map((p) => `${p.fg} > ${p.bg}`).sort(), pairList(isEqual ? pairs : failing)];
}
if (process.argv[1]?.endsWith("contrast-pairs.mjs")) console.log(docsTables().join("\n\n"));
