// "Good faith": token-enforcement rules a design-system team would configure, no stylistic rules.
const strict = [
  ["/^margin/", "/^padding/", "gap", "row-gap", "column-gap", "font-size", "z-index", "/radius$/"],
  { ignoreValues: ["0", "auto", "inherit", "initial", "unset", "revert", "none", "normal"], expandShorthand: true },
];
export default {
  plugins: ["stylelint-declaration-strict-value"],
  rules: {
    "color-no-hex": true,
    "color-named": "never",
    "function-disallowed-list": ["rgb", "rgba", "hsl", "hsla", "hwb", "lab", "lch", "oklab", "oklch"],
    "declaration-no-important": true,
    "scale-unlimited/declaration-strict-value": strict,
  },
  overrides: [
    { files: ["**/*.vue", "**/*.svelte", "**/*.html"], customSyntax: "postcss-html" },
    { files: ["**/*.scss"], customSyntax: "postcss-scss" },
    { files: ["**/*.less"], customSyntax: "postcss-less" },
    { files: ["**/*.tsx", "**/*.ts"], customSyntax: "postcss-styled-syntax" },
    // The token source file is where literals are supposed to live.
    { files: ["**/tokens.css"], rules: { "color-no-hex": null, "function-disallowed-list": null, "scale-unlimited/declaration-strict-value": null } },
  ],
};
