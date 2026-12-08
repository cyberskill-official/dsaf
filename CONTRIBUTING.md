# Contributing

## Before you start

- Bugs and false positives: open an issue with the smallest input that reproduces it. For a false positive, say why the code is correct (a WCAG technique, an ACT example, or the design-system rule it follows).
- A new gate rule ships as `maturity: experimental` for one release first: it is reported and does not block outside `--profile strict`. [Writing a rule](docs/writing-a-rule.md) describes the steps.

## Development

DSAF has no dependencies. You need Node 20 or newer.

```bash
npm test                                   # every self-test and repo check (about two minutes)
node skill/scripts/<script>.mjs --self-test # one script
node benchmarks/accuracy/run-act.mjs --check # accuracy must not get worse
```

Runtime checks need a browser: install `playwright` and `axe-core` anywhere and point `NODE_PATH` at that `node_modules`.

The website is a VitePress project in `docs/` with its own `package.json`; the root package stays free of dependencies. Run `npm ci` and `npm run dev` in `docs/` to preview it, and `npm run build` to check for dead links. Files under `docs/public/` are served as they are.

## What a change needs

1. One failing case and one clean control for every rule change, added to the script's self-test or to `benchmarks/accuracy/`.
2. Rule metadata in `skill/scripts/rule-metadata.mjs` (`basis`, success criteria, `since`) for a new rule id, and `node scripts/generate-rule-docs.mjs`.
3. A line in `RELEASE_NOTES.md`. Changes to what fails the gate go under "Behaviour change".
4. `npm test` and the accuracy check pass.

## Releases

Versions follow the compatibility policy in [docs/releasing.md](docs/releasing.md), which also describes the publish workflow. Versions published before general availability go to the npm dist-tag `next`. The publish workflow re-runs CI on the commit and refuses to publish if it fails, then creates the tag on the released commit.
