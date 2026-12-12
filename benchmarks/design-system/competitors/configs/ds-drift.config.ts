import { defineConfig } from 'ds-drift'

export default defineConfig({
  // Design token sources: .css/.scss (custom properties, $variables),
  // W3C .json, or JS/TS theme modules. Paths are relative to this file;
  // these files are never analyzed for drift.
  tokens: ['corpus/t2-tailwind/src/app.css', 'corpus/t1-css/tokens.css', 'corpus/t1-css-ext/tokens.css'],

  // Exit with code 1 when the drift score (0-100) drops below this.
  failUnder: 80,

  // Scan Tailwind arbitrary values (bg-[#3b82f6], p-[13px]) in class attributes and @apply.
  tailwind: true,

  // Design system package patterns; component/off-ds-import only runs when set.
  // dsPackages: ['@acme/ui', '@acme/ui/*'],

  // Glob patterns of files to skip entirely.
  // ignore: ['**/*.stories.tsx', 'legacy/**'],

  // Base ref for the diff: lines added since the merge-base with this ref.
  // base: 'origin/main',

  // Max CIEDE2000 distance for color/hardcoded-near-token.
  // colorDeltaE: 5,

  // Tolerance in px when snapping lengths to the spacing scale.
  // spacingTolerancePx: 0.5,

  // Score subtracted per finding (defaults shown).
  // weights: {
  //   'color/hardcoded-exact-token': 5,
  //   'color/hardcoded-near-token': 3,
  //   'spacing/off-scale': 2,
  //   'component/off-ds-import': 4,
  // },

  // Disable individual rules.
  // rules: { 'spacing/off-scale': false },

  // Read $variables from .scss token files (on by default).
  // sass: { variables: false },
})
