---
name: Acme
colors:
  primary: "#1D4ED8"
  surface: "#FFFFFF"
  on-surface: "#0F172A"
  muted: "#475569"
typography:
  body-md:
    fontFamily: Inter
    fontSize: 1rem
  h1:
    fontFamily: Inter
    fontSize: 2.5rem
rounded:
  sm: 4px
  md: 8px
spacing:
  sm: 8px
  md: 16px
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.surface}"
    rounded: "{rounded.md}"
    padding: "{spacing.md}"
  card:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.on-surface}"
  caption:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.muted}"
---

## Overview

Calm, dense, utilitarian product UI.

## Colors

- **Primary:** actions.
- **Surface:** page background.

## Typography

Inter for everything.

## Colors

- **Primary:** actions.
- **Surface:** page background.

## Layout

8px grid.

## Shapes

Soft 8px corners.

## Components

Buttons, cards, captions.

## Do's and Don'ts

- Do use tokens.
- Don't hardcode hex.
