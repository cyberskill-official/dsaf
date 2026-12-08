# Contributing

## Before you start

- Bugs and false positives: open an issue with the smallest input that reproduces it. For a false positive, say why the code is correct (a WCAG technique, an ACT example, or the design-system rule it follows).
- New gate rules are not accepted in a patch release. A new rule ships as `maturity: experimental` (non-gating) for one minor release first.

## Development

DSAF has no dependencies. You need Node 20 or newer.

```bash
npm test                                   # every self-test and repo check (about 90 s)
node skill/scripts/<script>.mjs --self-test # one script
node benchmarks/accuracy/run-act.mjs --check # accuracy must not get worse
```

Runtime checks need a browser: install `playwright` and `axe-core` anywhere and point `NODE_PATH` at that `node_modules`.

## What a change needs

1. One failing case and one clean control for every rule change, added to the script's self-test or to `benchmarks/accuracy/`.
2. Rule metadata in `skill/scripts/rule-metadata.mjs` (`basis`, success criteria, `since`) for a new rule id, and `node scripts/generate-rule-docs.mjs`.
3. A line in `RELEASE_NOTES.md`. Changes to what fails the gate go under "Behaviour change".
4. `npm test` and the accuracy check pass.

## Releases

Versions follow the compatibility contract in the README. Pre-releases are published on the npm dist-tag `next`. A release is tagged from a commit whose CI is green; the publish workflow re-runs CI and refuses otherwise.
