// `accent` maps to --accent, but no utility uses the name: --accent is reported.
module.exports = {
  theme: {
    extend: {
      colors: {
        background: "hsl(var(--background))",
        accent: "hsl(var(--accent))",
      },
    },
  },
};
