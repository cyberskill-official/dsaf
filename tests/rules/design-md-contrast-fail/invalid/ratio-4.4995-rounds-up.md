---
name: "Acme UI"
colors:
  canvas: "#e2e2e2"
  ink: "#656565"
---
# Acme UI

Scanner bug: `ink` #656565 on `canvas` #e2e2e2 = 4.4995:1, below 4.5:1, but the ratio is rounded to 2 decimals (4.50) before the comparison, so it passes.
