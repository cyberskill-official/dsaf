/**
 * Which token names are a contrast pair (skill/scripts/lib/contrast-pairs.mjs). `docsTable()` is the two tables of
 * docs/design-system-auditing.md, made from the code, and run.mjs compares the texts. `node tests/rules/contrast-pairs.mjs`
 * prints them. `PUBLISHED` has names and values of the published tokens of known systems (light mode, a selection for the
 * large ones), with the pairs that the system draws. `failing` are the pairs that are below 4.5:1 as published.
 */
import * as data from "../../skill/scripts/lib/contrast-pairs.mjs";
import { analyzeDtcgModesAndContrast } from "../../skill/scripts/audit-tokens.mjs";

const code = (names) => names.map((n) => `\`${n}\``).join(", ");
export const docsTables = () => [
  [
    "| Words | Used for |",
    "|---|---|",
    ...data.TEXT_ROLES.map(({ words, bare, role, from }) => `| ${code(words)} | A text, on a fill ${bare && role ? "with or without a fill word" : bare ? "without a fill word" : "with a fill word"}. ${from} |`),
    `| ${code(data.FILL_ROLES)} | A fill |`,
    `| ${code(data.NORMAL_WORDS)} | The normal state, left out |`,
    `| ${code(data.STATE_WORDS)} | States |`,
    `| ${code(data.IGNORED_WORDS)} | Left out |`,
    `| ${code([...data.TEXT_LOOKS, ...data.TEXT_RANKS])} | Alone after \`text\` or \`fg\`: how the text looks or ranks, not its fill |`,
    `| ${code(data.PAGE_TEXT.names)}; ${code(data.PAGE_TEXT.nouns)}, alone or with ${code(data.PAGE_TEXT.words)} | Page text |`,
    `| ${code(data.PAGE_FILL.nouns)}, alone or with ${code(data.PAGE_FILL.words)} | Page surface |`,
  ].join("\n"),
  [
    "| System | Text | Fill | |",
    "|---|---|---|---|",
    ...[[data.SYSTEM_PAIRS, "a pair"], [data.SYSTEM_NO_PAIRS, "no pair"]].flatMap(([rows, kind]) => rows.map(({ system, text, fill }) => `| ${system} | ${code(text)} | ${code(fill)} | ${kind} |`)),
  ].join("\n"),
];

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
