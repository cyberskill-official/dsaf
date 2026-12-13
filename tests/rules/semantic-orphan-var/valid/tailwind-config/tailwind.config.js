module.exports = {
  content: ["./**/*.tsx"],
  theme: {
    extend: {
      colors: {
        background: "hsl(var(--background))",
        primary: {
          DEFAULT: "hsl(var(--primary))",
          foreground: "hsl(var(--primary-foreground))",
        },
      },
      borderRadius: {
        lg: `var(--radius)`,
      },
      fontFamily: {
        sans: ["var(--font-sans)"],
      },
    },
  },
};
