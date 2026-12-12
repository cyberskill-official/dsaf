export default {
  content: ["./src/**/*.{vue,ts}"],
  theme: {
    extend: {
      fontSize: {
        tag: ["0.5625rem", "0.875rem"],
        regularSmall: ["0.8125rem", { lineHeight: "1rem" }],
        regularMedium: "0.875rem",
        "regular-large": ["1.125rem", "1.625rem"],
      },
    },
  },
};
