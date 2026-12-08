---
name: "Acme UI"
description: "Editorial workspace system"
colors:
  canvas: "#ffffff"
  surface: "#f8fafc"
  ink: "#0f172a"
  ink-muted: "#475569"
  primary: "#1d4ed8"
  primary-hover: "#1e40af"
  primary-focus: "#1e3a8a"
  primary-pressed: "#172554"
  primary-disabled: "#e2e8f0"
  on-primary: "#ffffff"
  focus-ring: "#1d4ed8"
  error: "#b91c1c"
  success: "#0f766e"
typography:
  font-sans: "Inter, system-ui, sans-serif"
rounded:
  md: "8px"
spacing:
  sm: "8px"
  md: "16px"
components:
  button-primary:
    background: "{colors.primary}"
    color: "{colors.on-primary}"
    border-radius: "{rounded.md}"
    padding: "{spacing.sm} {spacing.md}"
---
# Acme UI

## Note on Font Substitutes
Fallback metric matching.
## Photography Geometry
16:9 hero frames.
## Whitespace Philosophy
8px grid.
## Collapsing Strategy
Stack below 768px.
## Signature Components
button-primary, text-input, card.
## Known Gaps
None yet.
## Iteration Guide
Verify prefers-reduced-motion, dir="rtl" RTL logical properties, and :focus-visible focus ring.
