// "Default": each plugin's own recommended preset, nothing tuned.
import jsxA11y from "eslint-plugin-jsx-a11y";
import tailwind from "eslint-plugin-tailwindcss";
import vueA11y from "eslint-plugin-vuejs-accessibility";
import html from "@html-eslint/eslint-plugin";
import svelte from "eslint-plugin-svelte";
import { TS, VUE, SVELTE, HTML, IGNORES, TW_SETTINGS } from "./eslint.common.mjs";
const only = (files, cfgs) => [cfgs].flat().map((c) => ({ ...c, files }));
export default [
  IGNORES, TS,
  ...only(["**/*.{tsx,jsx}"], jsxA11y.flatConfigs.recommended),
  ...only(["**/*.{tsx,jsx,ts,js,vue}"], tailwind.configs["flat/recommended"] || tailwind.configs.recommended),
  ...vueA11y.configs["flat/recommended"], VUE,
  ...only(["**/*.html"], html.configs["flat/recommended"]), HTML,
  ...svelte.configs["flat/recommended"] ?? svelte.configs.recommended, SVELTE,
  { settings: TW_SETTINGS },
];
