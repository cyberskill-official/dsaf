// Values built from tokens: var(), interpolation, theme lookups.
export const styles = {
  root: { backgroundColor: "var(--color-surface)", color: `${theme.fg}`, borderColor: tokens.border },
  mix: { color: "color-mix(in oklab, var(--a), var(--b))", background: "rgb(var(--rgb) / 0.5)" },
};
