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
  dark:
    canvas: "#0b1120"
    surface: "#111827"
    ink: "#f8fafc"
    ink-muted: "#cbd5e1"
    primary: "#60a5fa"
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

## 1. Note on Font Substitutes
Fallback metric matching.
## 2. Photography Geometry
16:9 hero frames.
## 3. Whitespace Philosophy
8px grid.
## 4. Collapsing Strategy
Stack below 768px.
## 5. Signature Components
button-primary, text-input, card.
## 6. Known Gaps
None yet.
## 7. Iteration Guide
Verify prefers-reduced-motion, dir="rtl" RTL logical properties, and :focus-visible focus ring.
