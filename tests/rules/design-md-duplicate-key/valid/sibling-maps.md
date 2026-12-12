---
name: "Acme UI"
colors:
  primary: "#1d4ed8" # the same key appears in other maps below
  light:
    surface: "#ffffff"
    text: "#0f172a"
  dark:
    surface: "#0b1120"
    text: "#e2e8f0"
typography:
  primary:
    fontFamily: Inter
  secondary:
    fontFamily: Inter
components:
  button:
    textColor: "{colors.light.text}"
  card:
    textColor: "{colors.light.text}"
---
# Acme UI

`primary`, `surface`, `text`, `fontFamily` and `textColor` repeat only across sibling maps.
