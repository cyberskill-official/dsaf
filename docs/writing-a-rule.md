# Writing a rule

From 0.19 a rule is one file in `skill/scripts/rules/` that exports `defineRule({ meta, create })`. Rules written
before 0.19 are still branches inside `skill/scripts/dsaf-hook.mjs`; they move to this shape when they are next
changed, one at a time. `skill/scripts/rules/a11y-no-distracting-elements.mjs` is the worked example.

A new gate rule is not accepted in a patch release, and ships as `maturity: "experimental"` (reported, never blocks
outside `--profile strict`) for one minor release first. See CONTRIBUTING.md.

## 1. The rule file

`skill/scripts/rules/<id-without-dsaf-prefix>.mjs`:

```js
import { defineRule } from "../rule-api.mjs";

export default defineRule({
  meta: {
    id: "dsaf/a11y-no-distracting-elements",
    tier: "floor",                 // floor | reflex | finish
    defaultLevel: "error",         // error | warning | note
    shortDescription: "Deprecated distracting element (<marquee> or <blink>) detected.",
    help: "Remove <marquee> and <blink>; use calm static presentation or prefers-reduced-motion-guarded transitions.",
    basis: "wcag-failure",         // wcag-failure | design-system | engineering | best-practice | meta
    standards: [{ spec: "WCAG 2.2", sc: "2.2.2", level: "A" }],
    rationale: "Marquee and blink content moves or flashes with no way to stop it, ...",
    fixable: false,
    maturity: "stable",            // experimental for a new rule
    since: "0.18.0",               // the release that introduces the rule
  },
  create(context) {
    return {
      element(node) {
        if (node.tag === "marquee" || node.tag === "blink") {
          context.report({ node, message: `Avoid distracting \`<${node.tag}>\` element.` });
        }
      },
    };
  },
});
```

`create(context)` runs once per scanned file and returns handlers. One handler exists today:

| Handler | Called | Argument |
|---|---|---|
| `element(node)` | once per markup element in HTML, JSX/TSX and Vue/Svelte templates, in document order; elements inside raw `<script>` are skipped | `node.tag` (lower-case for native elements), `node.byBase` (a `Map` from attribute name to the parsed attribute), `node.start` (offset of the tag), `node.isNative`, `node.hasSpread` (JSX spread present, so attributes may be incomplete), `node.notRendered` |

`context.filePath` is the path the finding will carry. `context.report({ node, message })` adds a finding at the
element's line; pass `offset` instead of `node` to point somewhere else. The finding's rule id, tier and severity come
from `meta`, so a rule cannot report under another id.

Returning a handler name that does not exist is an error. CSS declarations, class lists and tokens have no handler
yet; a rule that needs them is still written inside the scanner.

Then add the rule to `skill/scripts/rules/index.mjs` (one import, one array entry) and to `REQUIRED_FILES` in
`skill/scripts/check-integrity.mjs`.

## 2. Metadata

The rule reference, SARIF output and gate profiles read the catalogue, so the same values are registered there too:

- `RULE_CATALOG` in `skill/scripts/ci-report.mjs`: `id`, `tier`, `defaultLevel`, `shortDescription`, `help`.
- `RULE_METADATA` in `skill/scripts/rule-metadata.mjs`: `basis`, `standards`, `rationale`, `fixable`, `maturity`, `since`.
- `RULE_DOMAIN_META` in `skill/scripts/ds-manifest.mjs`: the rule's file domains. Its self-test fails on a catalogue
  rule without an entry and on an entry without a catalogue rule.
- `mapFindingToPersonas` in `skill/scripts/audit-pipeline.mjs`: which personas a finding of the rule affects. The map
  matches rule ids by pattern (`a11y-`, `runtime-`, `tailwind-`, ...); add the new id to the right group when no pattern
  covers it, otherwise its findings carry no persona.

`node skill/scripts/rule-api.mjs --self-test` fails when a rule file's `meta` differs from the catalogue. A new rule id
also changes the literal rule counts that self-tests assert (`Object.keys(RULE_CATALOG).length` in
`skill/scripts/ci-report.mjs`, and the counts printed in the README and the rule reference); `npm test` names each one.

## 3. Fixtures

`tests/rules/<id-without-dsaf-prefix>/valid/` and `invalid/`, at least three files each. A valid file must produce no
finding of the rule; an invalid file at least one, or exactly N when its first line says `expect: N`. Use bare file
names that say what the case is (`marquee.jsx`, `component-name.jsx`).

A rule that is not emitted by `dsaf hook check` names its scanner in a one-word `_scanner` file in the rule's fixture
directory (`tokens`, `design-md`, `craft`, `pipeline`, ...; the list is at the top of `tests/rules/run.mjs`).

A rule that needs a browser has no fixture directory. List it in `tests/rules/NOT_STATIC.json` with a one-line reason
instead, and assert it in the browser self-test of `skill/scripts/audit-runtime.mjs`.

Every catalogue rule must be in exactly one of the two places; the fixture run fails otherwise. When the new rule has
its three valid and three invalid files, raise `MIN_COMPLETE_RULES` in `tests/rules/run.mjs` by one.

```bash
npm run test:rules
```

## 4. Docs and checks

```bash
node scripts/generate-rule-docs.mjs            # regenerates docs/rules-reference.md from the catalogue and fixtures
node skill/scripts/rule-api.mjs --self-test
node skill/scripts/dsaf-hook.mjs --self-test
node benchmarks/accuracy/run-act.mjs --check   # accuracy must not get worse
DSAF_NO_UPDATE_CHECK=1 npm test
```

Add a line to `RELEASE_NOTES.md`; a rule that can fail the gate goes under "Behaviour change".

## Not supported yet

Rules loaded from a project's own config or package. The registry (`registerRule`) accepts any rule object, but the
CLI only loads the files listed in `skill/scripts/rules/index.mjs`.
