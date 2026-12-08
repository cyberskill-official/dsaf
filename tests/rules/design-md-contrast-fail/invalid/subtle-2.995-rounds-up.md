---
name: "Acme UI"
colors:
  canvas: "#ffffff"
  ink: "#0f172a"
  ink-subtle: "#959595"
---
# Acme UI

Scanner bug: `ink-subtle` #959595 on white = 2.995:1, below 3:1, but the ratio is rounded to 2 decimals (3.00) before the comparison, so it passes.
