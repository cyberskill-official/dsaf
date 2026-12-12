// "Good faith": strict a11y presets plus the token and Tailwind rules a design-system team would turn on.
import jsxA11y from "eslint-plugin-jsx-a11y";
import tailwind from "eslint-plugin-tailwindcss";
import vueA11y from "eslint-plugin-vuejs-accessibility";
import html from "@html-eslint/eslint-plugin";
import svelte from "eslint-plugin-svelte";
import designTokens from "eslint-plugin-design-tokens";
import { plugin as shadcn } from "@shadcn/lint";
import { TS, VUE, SVELTE, HTML, IGNORES, TW_SETTINGS } from "./eslint.common.mjs";
const only = (files, cfgs) => [cfgs].flat().map((c) => ({ ...c, files }));
const htmlA11y = Object.fromEntries(Object.entries(html.rules).filter(([, r]) => /accessib/i.test(r.meta?.docs?.category || "") ).map(([n]) => [`@html-eslint/${n}`, "error"]));
export default [
  IGNORES, TS,
  ...only(["**/*.{tsx,jsx}"], jsxA11y.flatConfigs.strict),
  ...only(["**/*.{tsx,jsx,ts,js}"], designTokens.configs["flat/all"]),
  { files: ["**/*.{tsx,jsx,ts,js,vue}"], plugins: { tailwindcss: tailwind, shadcn }, rules: { "tailwindcss/no-arbitrary-value": "error", "shadcn/no-raw-colors": "error", "shadcn/no-arbitrary-values": "error", "shadcn/no-inline-styles": "error" } },
  ...vueA11y.configs["flat/recommended"], VUE,
  ...only(["**/*.html"], html.configs["flat/recommended"]), HTML,
  { files: ["**/*.html"], rules: { ...htmlA11y, "@html-eslint/indent": "off", "@html-eslint/element-newline": "off", "@html-eslint/attrs-newline": "off" } },
  ...svelte.configs["flat/recommended"] ?? svelte.configs.recommended, SVELTE,
  { files: ["**/*.svelte"], rules: { "svelte/valid-compile": ["error", { ignoreWarnings: false }] } },
  { settings: TW_SETTINGS },
];
