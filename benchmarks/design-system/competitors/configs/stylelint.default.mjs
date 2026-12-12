// "Default": the recommended shareable config, plus only the syntaxes needed to parse the files.
export default {
  extends: ["stylelint-config-standard"],
  overrides: [
    { files: ["**/*.vue", "**/*.svelte", "**/*.html"], customSyntax: "postcss-html" },
    { files: ["**/*.scss"], customSyntax: "postcss-scss" },
    { files: ["**/*.less"], customSyntax: "postcss-less" },
    { files: ["**/*.tsx", "**/*.ts"], customSyntax: "postcss-styled-syntax" },
  ],
};
