---
name: "Acme UI"
colors:
  primary: "#1d4ed8"
  surface: "#f7f9fag"
  text: "#1b2a33"
components:
  card:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
---
# Acme UI

`surface` has a `g` in its hex. The card that references it is not reported again, and no contrast is computed from it.
