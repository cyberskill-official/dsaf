---
name: "Acme UI"
colors:
  palette:
    blue-600: oklch(0.55 0.2 260)
  primary: "{colors.palette.blue-600}"
  on-primary: white
  canvas: rgb(255 255 255)
  ink: hsl(222 47% 11%)
  accent: rebeccapurple
  overlay: rgba(15, 23, 42, 0.5)
  themed: "light-dark(#ffffff, #0b1120)"
  brand-token: "var(--brand)"
  ghost: transparent
  withmeta:
    value: "#1d4ed8"
    description: "Not a color, and not checked."
components:
  button:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    borderColor: currentColor
  hero:
    background: "linear-gradient(90deg, #1d4ed8, #7c3aed)"
    color: inherit
  banner:
    background: "#ffffff url(banner.png) no-repeat"
    color: "#0f172a"
---
# Acme UI

Functional notations, named colors, references, light-dark(), var(), CSS-wide keywords and background shorthands.
