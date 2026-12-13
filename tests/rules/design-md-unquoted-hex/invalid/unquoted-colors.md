---
name: "Acme UI"
colors:
  primary: #1b2a33
  surface: #fff # page background
  on-primary: "#ffffff"
components:
  button:
    backgroundColor: "{colors.primary}"
    textColor: #ffffff
---
# Acme UI

Strict YAML reads `#1b2a33`, `#fff` and `#ffffff` here as comments, so those keys have no value for other DESIGN.md tools. DSAF reads them as the colors they spell and asks for quotes.
