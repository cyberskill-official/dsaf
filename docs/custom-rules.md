# Custom rules

Custom rules let a project declare its own checks in `dsaf.config.json`, under `customRules`, without writing a rule module. Each rule is data: a message, a level, an optional file scope and one matcher (a CSS declaration, an element, or a token). DSAF compiles the rules when it loads the config and runs them in the same passes as its built-in rules.

The feature is experimental in this release. The config shape may still change, and changes will be listed in the release notes.

## Security

Custom rules are declarative JSON and never run code. DSAF does not load, import, require or evaluate anything named in a custom rule, and it has no key that points at a script or a module. The validator enforces this:

- Unknown keys are rejected, at every level. Keys such as `script`, `module`, `path`, `require`, `import`, `create`, `regex` or `plugin` get an explicit error that custom rules cannot load or evaluate code.
- A rule given as a string (such as `"./rules/no-margin.mjs"`) is rejected: a rule is always an object.
- Patterns are literal text with `*` wildcards only. There are no regular expressions, so a pattern cannot cause catastrophic backtracking. A value written as `/.../` is rejected, and so are `**` and patterns with more than 4 `*`.
- Every string has a length limit (see [Limits](#limits)), names are restricted to the characters a CSS property, element, attribute or token name can contain, and control characters are rejected.
- `help` must be an `http` or `https` URL. DSAF only prints it; it never fetches it.

A config that breaks any of these rules stops the run with exit code `2`, and the message names the rule index, the rule id when it is valid, the key and the reason, for example `customRules[0] (custom/no-margin-left).script: is not supported: custom rules are declarative JSON and cannot load, import or evaluate code`.

## A first rule

```json
{
  "customRules": [
    {
      "id": "custom/no-margin-left",
      "message": "Use margin-inline-start so the layout mirrors in right-to-left locales.",
      "level": "error",
      "files": ["src/**"],
      "declaration": { "property": ["margin-left", "padding-left"] }
    }
  ]
}
```

`dsaf check` then reports `margin-left: 4px` in `src/app.css` as `custom/no-margin-left`, with the message followed by the offending declaration.

## How custom rules behave

A custom rule behaves like a built-in rule everywhere a finding goes: the finding has the same shape (`file`, `line`, `column`, `ruleId`, `tier`, `severity`, `message`), plus `"source": "custom"`. It appears in text, JSON, SARIF (with a rule descriptor and the `help` URL as `helpUri`), JUnit, GitLab Code Quality and NDJSON output. `rules` overrides (`"custom/no-margin-left": "off"`), `dsaf-ignore` comments, `.dsaf/waivers.json`, finding baselines, `--changed-lines`, persona mapping and `dsaf rules --for` all apply to it. As for built-in rules, a `dsaf-ignore` comment cannot waive a finding at Floor (it is reported as `dsaf/floor-waiver-rejected`); Floor findings need a `.dsaf/waivers.json` entry with `allowFloorWaivers`. The edit-time hook (`dsaf hook check`, the agent hook and the MCP `dsaf_hook_check` tool) runs custom rules too, including on a single stylesheet.

Custom rules are not listed in the [Rule Reference](rules-reference.md) and do not change its rule counts. `dsaf doctor` lists the active custom rules in its `custom_rules` check, and `dsaf config` prints them as part of the resolved config.

### Level, tier and gate

| `level` | Tier | Severity |
|---|---|---|
| `error` | Floor | `error` |
| `warn` | Reflex | `warning` |
| `note` | Finish | `note` |

Custom rules are design-system rules. Under `--profile design-system` and `--profile strict`, an `error` rule is reported at Floor and fails the gate. Under the WCAG profiles (`wcag22-aa`, the default, and `wcag21-aa`) it is reported at Reflex with `demotedBy: "profile:wcag22-aa"`, like the built-in design-system rules, so it does not fail the default gate. To make a custom rule gate under every profile, raise it in `rules` (`"rules": { "custom/no-margin-left": "error" }`) or [lock it](#merging-with-extends-and-locked).

`maturity: "experimental"` marks a rule that is still being tuned: it fails a gate only under `--profile strict`. A `ruleSet` pin never demotes a custom rule.

## Rule keys

| Key | Type | Required | Description |
|---|---|---|---|
| `id` | string | yes | `<namespace>/<kebab-name>` in lowercase, such as `custom/no-margin-left` or `acme/icon-name`. The `dsaf/` and `axe/` namespaces are reserved. Unique within a config file. |
| `message` | string | yes | What is wrong and what to do instead. DSAF appends the matched code. |
| `help` | string | no | An `http(s)` URL with more guidance. Becomes the SARIF `helpUri`. |
| `level` | `"error"`, `"warn"`, `"note"` | yes | See [Level, tier and gate](#level-tier-and-gate). |
| `maturity` | `"stable"`, `"experimental"` | no | Default `"stable"`. |
| `files` | glob or glob array | no | Only files matching one of the globs are checked. |
| `ignores` | glob or glob array | no | Files matching one of the globs are not checked. |
| `declaration` | object | one matcher | Matches CSS declarations. |
| `element` | object | one matcher | Matches elements and components. |
| `token` | object | one matcher | Matches references to named tokens. |

`files` and `ignores` use the same globs as the config's top-level `ignores` (`*`, `**`, `?`, a trailing `/` for a directory), resolved relative to the directory of the config file that declares the rule, also when another config inherits the rule through `extends` from a parent directory; a rule inherited from anywhere else (an npm preset in `node_modules`, a sibling `../org-policy`) resolves from the extending config's directory. A leading `/` anchors a glob at that directory, as in `.gitignore`. `*` does not cross `/`: `*.css` matches only files directly in that directory, and `**/*.css` matches at any depth. Every rule needs exactly one of `declaration`, `element` and `token`.

### Patterns

Property, value, element, attribute and token patterns are literal text in which `*` matches any run of characters, including none. `margin-*` matches `margin-left` and `margin-inline-start`; `*Icon` matches `StarIcon` and `Icon`. A key that takes a pattern accepts one string or an array of strings (any one may match). Property and value patterns are compared without regard to case, element patterns with regard to case (see below).

### Declaration matcher

| Key | Type | Description |
|---|---|---|
| `property` | pattern(s), required | CSS property name in kebab-case, such as `z-index` or `margin-*`. JS style object keys are matched in their CSS form, so `zIndex` matches `z-index`. |
| `value` | pattern(s) | Report only when the value matches, such as `*px`. A number in a JS style object is matched as written, with no unit: `marginLeft: 11` has the value `11`, not `11px`. |
| `valueNot` | pattern(s) | Do not report when the value matches, such as `auto`. |
| `requireToken` | boolean | Report only values that use no token: no `var(--x)`, no Sass or Less variable, no `theme()` or `token()`. |
| `sources` | array | Where to look: `"stylesheet"` (CSS, SCSS, Less and PostCSS files), `"style-block"` (`<style>` in HTML, Vue, Svelte and Astro) and `"js-object"` (style objects in `.js`, `.jsx`, `.ts` and `.tsx` files, see [What a declaration rule reads](#what-a-declaration-rule-reads)). Default: all three. |

Custom property definitions (`--x: ...`), Sass and Less variable definitions, at-rule headers and the bodies of `@keyframes`, `@font-face`, `@property` and `@theme` are not declarations and never match. In stylesheets and style blocks, CSS-wide keywords (`inherit`, `initial`, `unset`, `revert`, `revert-layer`) are not reported.

#### What a declaration rule reads

| Source | Read |
|---|---|
| `stylesheet` | Every declaration of a `.css`, `.scss`, `.less`, `.pcss` or `.postcss` file. Indented Sass (`.sass`) and Stylus (`.styl`) files are not analysed. |
| `style-block` | Every declaration of a `<style>` block in an HTML, Vue, Svelte or Astro file, `lang="sass"` and `lang="stylus"` included. |
| `js-object` | In `.js`, `.jsx`, `.ts` and `.tsx` files: the object of an inline JSX `style={{ ... }}`, `sx={{ ... }}` or `css={{ ... }}` attribute, and any other object literal that looks like a style object. |

An object literal outside those three attributes counts as a style object only when every key is a CSS property, a nested selector (`"&:hover"`, `"@media ..."`) or a named group whose value is another object, and it has at least two CSS properties, or one CSS property next to a nested selector. `{ position: "fixed", zIndex: 9999 }` is read; `{ zIndex: 9999 }` on its own is not, and neither is `{ label: "Save", color: "red" }`, because one property, or a key that is not CSS, is what a data object looks like. The objects inside `StyleSheet.create({ box: { ... } })` or `{ root: { ... } }` are each judged on their own. An inline `style`, `sx` or `css` object is a style object whatever it holds, so one property is enough there, and keys that are not CSS properties (`"--gap"`, `sx` shorthands such as `p`) are passed over. An object nested in it (`"&:hover": { ... }`) is judged like any other object literal.

In a style object, a rule sees only values written as a literal:

- A string: `zIndex: "9999"`, `marginLeft: '11px'`, or a template literal without `${}`.
- A decimal number: `zIndex: 9999`, `marginLeft: -4`, `opacity: 0.5`. The value is the number as written. DSAF does not add `px`, because the unit depends on the property (`marginLeft: 11` is 11 pixels in React, `zIndex: 11` and `lineHeight: 1.5` are plain numbers). A `value` pattern of `*px` therefore does not match `marginLeft: 11`; leave `value` out, or exclude the values you allow with `valueNot`, to cover both spellings.

A declaration rule does not read:

- Computed values in a style object: a variable or a function call (`zIndex: theme.z.modal`, `zIndex: z("modal")`), a template literal with `${}`, a conditional or arithmetic expression, or a number written as `1e3`, `0x10` or `1_000`.
- Vue `:style="{ ... }"`, Svelte `style:` directives and the HTML `style="..."` attribute.
- Style objects in MDX files and in the `<script>` of an HTML, Vue, Svelte or Astro file.
- CSS-in-JS tagged templates (`` styled.div`...` ``, `` css`...` ``).
- Style objects in token and theme modules (such as `tokens.ts`, `theme/index.ts`, `colors.js` or `button.theme.ts`) and in `.d.ts` files, in the expected value of `expect(...).toHaveStyle({ ... })`, in a parameter default, and in a JSX attribute other than `style`, `sx` and `css`.

### Element matcher

| Key | Type | Description |
|---|---|---|
| `name` | pattern(s), required | Element or component name. An all-lowercase pattern (`img`, `button`) matches native elements and lowercase components; any other pattern (`Icon`, `*Button`, `ui.Card`) matches components only, with case. |
| `attributes` | array | Conditions that must all hold for the element to be reported. Each is `{ "name": "<attribute>", ... }` with exactly one of `"present": true`, `"absent": true`, `"equals": "<text>"` or `"oneOf": ["<text>", ...]`. |
| `requireAnyAttribute` | name(s) | Report the element when it has none of these attributes. |
| `fileKinds` | array | Only in these files: `"jsx"` (JS/TS and JSX/TSX), `"html"`, `"vue"`, `"svelte"`, `"astro"`, `"mdx"`. Default: all. |

Attribute names are compared without regard to case; `equals` and `oneOf` compare the value exactly. An element with a spread (`{...props}`) is never reported for a missing attribute, because the spread may supply it, and a dynamic value (`size={size}`) never matches `equals` or `oneOf`. With neither `attributes` nor `requireAnyAttribute`, every use of the element is reported.

### Token matcher

| Key | Type | Description |
|---|---|---|
| `name` | pattern(s), required | A CSS custom property (`--color-brand-old`, `--legacy-*`) or a Sass or Less variable (`$brand-old`, `@brand-old`). `$` and `@` match each other. |
| `replacement` | string | The token to use instead. Shown in the message. |

The token matcher finds `var(--x)` in declarations and style blocks, Tailwind arbitrary values (`bg-[var(--x)]`, `bg-(--x)`) and attribute values in markup, and `$x` / `@x` in SCSS and Less. A value that uses several of the named tokens gets one finding for each. It does not look inside custom property definitions or CSS-in-JS template strings.

## Merging with extends and locked

Custom rules from `extends` parents are merged before the child's own rules. A child rule with the same `id` replaces the parent's rule; any other rule is added. Order follows first definition.

An organisation config can protect its rules with `locked`. `"locked": ["customRules"]` locks every custom rule the config defines; `"locked": ["acme/icon-name"]` locks one. A child that redefines a locked rule with a different definition fails with exit code `2` (`custom rule "acme/icon-name" is locked by ... and cannot be redefined`); repeating the identical definition is allowed. A rule id in `locked` also keeps children from lowering the rule in `rules` (`"off"` or `"warn"`); raising it to `"error"` stays allowed, as for built-in rules. Both locks also hold the tier of the rule's findings against a profile, vendored files and story files ([what a rule lock covers](configuration.md#what-a-rule-lock-covers)), so a locked rule with the level `"error"` blocks under every profile. An explicit `--config` or MCP `config` that drops or redefines a locked custom rule is rejected too.

## Examples

Logical properties for right-to-left support, outside legacy code:

```json
{
  "id": "custom/logical-spacing",
  "message": "Use logical properties (margin-inline-start, padding-inline-end).",
  "level": "error",
  "files": ["src/**"],
  "ignores": ["src/legacy/**"],
  "declaration": { "property": ["margin-left", "margin-right", "padding-left", "padding-right"] }
}
```

z-index only from the token scale, in stylesheets and JS style objects:

```json
{
  "id": "custom/z-index-token",
  "message": "Take z-index from the --z-* scale.",
  "level": "warn",
  "declaration": { "property": "z-index", "valueNot": ["auto", "0", "-1"], "requireToken": true }
}
```

This reports `z-index: 9999` in a stylesheet, `{ position: "fixed", zIndex: 9999 }` and `{ position: "fixed", zIndex: "9999" }` in a TS module, and `<div style={{ zIndex: 9999 }} />`. It does not report `zIndex: 0`, `zIndex: -1` or `zIndex: "var(--z-modal)"`, and it does not see `const layer = { zIndex: 9999 }`, an object with a single property (see [What a declaration rule reads](#what-a-declaration-rule-reads)).

Every icon is labelled or hidden from assistive technology:

```json
{
  "id": "acme/icon-name",
  "message": "<Icon> needs aria-label, aria-labelledby or aria-hidden=\"true\".",
  "help": "https://design.example.com/components/icon#accessibility",
  "level": "warn",
  "element": { "name": ["Icon", "*Icon"], "requireAnyAttribute": ["aria-label", "aria-labelledby", "aria-hidden"] }
}
```

The deprecated button variant is gone:

```json
{
  "id": "acme/no-button-link-variant",
  "message": "variant=\"link\" is deprecated; use <TextLink>.",
  "level": "error",
  "element": { "name": "Button", "attributes": [{ "name": "variant", "equals": "link" }], "fileKinds": ["jsx", "mdx"] }
}
```

A renamed brand token, in CSS, SCSS and Tailwind classes:

```json
{
  "id": "acme/old-brand-token",
  "message": "The old brand colors were retired in the 2026 refresh.",
  "level": "warn",
  "token": { "name": ["--color-brand-old", "--brand-legacy-*", "$brand-old"], "replacement": "--color-brand" }
}
```

## Limits

| What | Limit |
|---|---|
| Custom rules per config file | 100 |
| Entries in any list (patterns, globs, conditions) | 32 |
| `id` | 80 characters |
| `message`, `help` | 300 characters |
| Property, element, attribute and token names, `replacement` | 100 characters |
| Values (`value`, `valueNot`, `equals`, `oneOf`) | 200 characters |
| Globs in `files` and `ignores` | 200 characters |
| `*` per pattern | 4 |

Write a rule module instead (see [Writing a Rule](writing-a-rule.md)) when the check needs more than matching one declaration, element or token: comparing values with the project's token scales, looking at a parent or sibling element, reading several files, computing contrast, fixing code with `dsaf fix`, or anything that should ship to every DSAF user.
