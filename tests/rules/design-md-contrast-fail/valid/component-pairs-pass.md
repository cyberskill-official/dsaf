---
name: "Acme UI"
colors:
  primary: "#1d4ed8"
  on-primary: "#ffffff"
  surface: "#ffffff"
  ink: "#0f172a"
components:
  button-primary:
    textColor: "{colors.on-primary}"
    backgroundColor: "{colors.primary}"
  card:
    textColor: "{colors.ink}"
    backgroundColor: "{colors.surface}"
  chip:
    backgroundColor: "{colors.surface}"
    rounded: "8px"
---
# Acme UI

Every component that sets both a text and a background color meets 4.5:1; `chip` sets only a background and is not paired.
