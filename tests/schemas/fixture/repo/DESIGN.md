---
version: "1.0.0"
name: "Acme UI"
description: "Editorial workspace system"
colors:
  palette:
    blue-600: "#1d4ed8"
    blue-700: "#1e40af"
  canvas: "#ffffff"
  surface: "#f8fafc"
  ink: "#0f172a"
  ink-muted: "#475569"
  ink-subtle: "#52525b"
  primary: "{colors.palette.blue-600}"
  primary-hover: "{colors.palette.blue-700}"
  primary-focus: "#1e3a8a"
  primary-pressed: "#172554"
  primary-disabled: "#e2e8f0"
  on-primary: "#ffffff"
  focus-ring: "{colors.primary}"
  error: "#b91c1c"
  success: "#0f766e"
  dark:
    palette:
      blue-400: "#60a5fa"
    canvas: "#0b1120"
    surface: "#111827"
    ink: "#f8fafc"
    ink-muted: "#cbd5e1"
    ink-subtle: "#a1a1aa"
    primary: "{colors.dark.palette.blue-400}"
    primary-hover: "#93c5fd"
    primary-focus: "#3b82f6"
    primary-pressed: "#bfdbfe"
    primary-disabled: "#1e293b"
    on-primary: "#0b1120"
    focus-ring: "#93c5fd"
    error: "#f87171"
    success: "#2dd4bf"
typography:
  font-sans: "Inter, system-ui, sans-serif"
  scale-body: "1rem"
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
    font-family: "{typography.font-sans}"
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
