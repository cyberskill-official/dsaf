# Writing a Rule

Modular static markup rules live individually in `skill/scripts/rules/` and export `defineRule({ meta, create })`. Legacy stylesheet and token rules inside `skill/scripts/dsaf-hook.mjs` migrate into standalone rule modules incrementally whenever modified. Use `skill/scripts/rules/a11y-no-distracting-elements.mjs` as a working reference.

Every new gating rule enters with `maturity: "experimental"` (reported without failing builds outside `--profile strict`) for at least one release cycle; see [CONTRIBUTING.md](https://github.com/cyberskill-official/dsaf/blob/main/CONTRIBUTING.md).

## 1. Create the rule module

Create `skill/scripts/rules/<id-without-dsaf-prefix>.mjs`:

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
    maturity: "stable",            // Use "experimental" for newly introduced rules
    since: "2026.12.1",            // Release introducing the rule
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

`create(context)` runs once per scanned file and returns element visitor handlers:

| Handler | When invoked | Node fields |
|---|---|---|
| `element(node)` | Once per native HTML element across HTML, JSX/TSX, Vue, and Svelte templates in document order (custom components and raw `<script>` contents are skipped). | `node.tag` (lowercase native HTML tag name), `node.byBase` (`Map` from attribute name to parsed attribute), `node.start` (character offset), `node.isNative` (`true` for visited native elements), `node.hasSpread` (whether JSX spread props exist), `node.notRendered`. |

`context.filePath` holds the normalized file path, and `context.report({ node, message })` emits a finding anchored at the element's line (pass `offset` instead of `node` to target another location). Rule identifier, tier, and severity always derive from `meta`. Returning an unknown handler throws an error; dedicated CSS declaration and token visitors are not yet exposed via `defineRule` and live inside the token and hook scanners.

Register the new file in:
- `skill/scripts/rules/index.mjs` (import and array entry)
- `REQUIRED_FILES` in `skill/scripts/check-integrity.mjs`

## 2. Register rule metadata

The Rule Reference, SARIF 2.1.0 generator, and gate profiles synchronize from single-source catalogs:

- **`RULE_CATALOG`** in `skill/scripts/ci-report.mjs`: `id`, `tier`, `defaultLevel`, `shortDescription`, `help`.
- **`RULE_METADATA`** in `skill/scripts/rule-metadata.mjs`: `basis`, `standards`, `rationale`, `fixable`, `maturity`, `since`.
- **`RULE_DOMAIN_META`** in `skill/scripts/ds-manifest.mjs`: applicable file domains and context flags (enforced by self-test).
- **`mapFindingToPersonas`** in `skill/scripts/audit-pipeline.mjs`: persona mapping (`a11y-`, `runtime-`, `tailwind-`, and related prefixes); add explicit mapping if no prefix matches.

`node skill/scripts/rule-api.mjs --self-test` verifies exact parity between each rule module's `meta` and the centralized catalogs. Adding a rule also increments explicit rule count assertions in `skill/scripts/ci-report.mjs` and documentation counts; `npm test` identifies every affected check.

## 3. Add test fixtures

Create `tests/rules/<id-without-dsaf-prefix>/valid/` and `invalid/` with **at least three cases each**. Valid fixtures must emit zero findings of the rule; invalid fixtures must emit at least one (or exactly `N` when line 1 contains `expect: N`). Use descriptive bare filenames (such as `marquee.jsx` and `component-name.jsx`).

- Rules emitted by scanners outside `dsaf hook check` declare their scanner (`tokens`, `design-md`, `craft`, `pipeline`, and so on — see `tests/rules/run.mjs`) in a one-word `_scanner` file inside the rule fixture directory.
- Browser-only rules list a one-line justification in `tests/rules/NOT_STATIC.json` and assert detection inside `skill/scripts/audit-runtime.mjs --self-test`.
- Every catalog rule must appear in exactly one of those two locations. Once all three valid and invalid fixtures are added, increment `MIN_COMPLETE_RULES` in `tests/rules/run.mjs`.

```bash
npm run test:rules
```

## 4. Regenerate rule documentation and verify

```bash
node scripts/generate-rule-docs.mjs            # Regenerates docs/rules-reference.md from catalog and fixtures
node skill/scripts/rule-api.mjs --self-test
node skill/scripts/dsaf-hook.mjs --self-test
node benchmarks/accuracy/run-act.mjs --check   # Must not regress W3C ACT accuracy
DSAF_NO_UPDATE_CHECK=1 npm test
```

Record the change in `RELEASE_NOTES.md`; any rule capable of failing a gate must appear under "Behaviour change".

## Custom project rules

Loading third-party or repository-local custom rules from `dsaf.config.json` is not currently supported. While `registerRule` accepts rule objects programmatically, the CLI executes only the rules registered in `skill/scripts/rules/index.mjs`.
