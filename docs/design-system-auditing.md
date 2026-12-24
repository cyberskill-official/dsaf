# Design System & Token Auditing

DSAF treats a design system as a verifiable engineering contract rather than static documentation. This guide covers how to validate token graphs, audit `DESIGN.md` intent contracts, run four-way Figma triangulation, measure component adoption, and compile executable guardrails.

## 1. W3C Design Tokens validation and drift analysis (`dsaf tokens`)

Run `dsaf tokens` against a token package, application directory, or single stylesheet:

```bash
npx @cyberskill/dsaf tokens .
npx @cyberskill/dsaf tokens . --json --out audit-output/tokens.json
```

### What `dsaf tokens` checks

- **W3C Design Tokens Community Group (DTCG) conformance:** Validates `$value` and `$type` schemas, resolves `{alias}` and `$ref` chains, and blocks circular (`dsaf/dtcg-circular-ref`) or unresolved (`dsaf/dtcg-unresolved-ref`) references at the `Floor` tier. Experimental value checks report color tokens that are not colors, or whose components are outside the range of their color space (`dsaf/dtcg-invalid-color`), dimension tokens that are not dimensions (`dsaf/dtcg-invalid-dimension`), aliases to a token of another `$type` (`dsaf/dtcg-type-mismatch`), tokens with no `$type` (`dsaf/dtcg-missing-type`), un-prefixed `value`/`type` keys mixed into a DTCG file (`dsaf/dtcg-legacy-key`), font weights outside 1 to 1000 or outside the DTCG keyword list (`dsaf/dtcg-invalid-font-weight`), shadow, border, transition, typography, gradient and stroke style tokens with a missing or wrongly typed sub-value and duration, cubicBezier, number and fontFamily tokens that are not one (`dsaf/dtcg-invalid-composite`), and token or group names that contain `.`, `{` or `}` or are `$`-keys the format does not define (`dsaf/dtcg-invalid-name`). Both the string syntax (`"#1d4ed8"`, `"16px"`) and the DTCG 2025.10 object syntax (`{ "colorSpace": "srgb", "components": [...] }`, `{ "value": 16, "unit": "px" }`) are accepted.
- **Light, dark, and `light-dark()` contrast parity:** Verifies semantic foreground-on-surface pairs meet Web Content Accessibility Guidelines (WCAG) 2.2 Level AA (`4.5:1` minimum for normal text, `3.0:1` for non-text boundaries) across both light and dark modes, including `light-dark(lightExpr, darkExpr)` expressions, `oklch()`, and `color(display-p3 ...)` wide-gamut colors. A color outside sRGB is measured by its real luminance, not by the hex it clips to. Which pairs gate is described in [Which text and surface tokens are a pair](#which-text-and-surface-tokens-are-a-pair).
- **Role-specific contrast checks:**
  - **Syntax punctuation (`dsaf/token-syntax-contrast`, `Floor`):** Syntax and code punctuation tokens must reach at least `4.5:1` contrast against code surfaces in light and dark themes.
  - **Skeleton loaders (`dsaf/token-skeleton-contrast`, `Reflex`):** Skeleton surface tokens are alpha-blended at `0.925` pulse peak opacity over card/body surfaces and checked against a `1.2:1` visibility threshold.
- **Scale-aware drift classification:** Classifies every hardcoded color or spacing value in application stylesheets as `exact` (matches a defined token value), `near` (within OKLab `Delta E <= 0.04` or `<= 2px` of an existing token — likely an accidental drift), or `novel`.
- **Tailwind CSS and component override drift:** Flags spectral palette utilities (`bg-blue-500`, `text-slate-700`) where semantic tokens exist (`dsaf/no-spectral-tailwind-color`), `dark:*` color utilities set to a raw palette color or literal instead of a theme token (`dsaf/no-dark-variant-override`), arbitrary bracket values (`bg-[#...]`, `p-[13px]`), `!important` overrides, and mismatched utility roles (`bg-*-foreground`, `dsaf/token-role-mismatch`).
- **Token compliance percentage (`drift.tokenCompliancePct`):** The share of colour values bound to a token: `colorTokenRefs / (colorTokenRefs + hardcodedColorHits + tailwind.arbitraryColors)`. A token reference counts only in a colour-bearing place, the same places where a literal counts as a hardcoded colour: a colour property (`color`, `background`, `border` and its colour longhands, `outline`, `box-shadow`, `text-shadow`, `fill`, `stroke`, `caret-color`, `accent-color` and similar, in stylesheets, `style` attributes and objects, `sx` and CSS-in-JS), a Tailwind colour utility (`bg-[var(--x)]`, `text-(--x)`, `bg-brand` from `@theme`) or a `color:` type hint. In a styled-components or emotion template, a `${...}` interpolation that reads `theme`, `tokens`, `vars`, `colors` or `palette` in a colour property counts as a token reference. `var(--space-2)` in `padding` or `-mt-(--offset)` is a spacing token and does not count. SVG artwork fills are reported separately as `svgPaletteHits` and are not in the ratio. The value is `null` when the target has no colour values.
- **Stylesheet proliferation census (`dsaf/css-proliferation`):** Tracks unique `z-index` values, box shadows, border radii, font sizes, font families, transition durations, timing functions, specificity spikes (`#id` selectors or compound depth `>= 4`; a leading theme or direction compound such as `[data-theme="dark"]`, `[dir="rtl"]`, `:root[dir="rtl"]` or `.dark` adds no level), and opportunity-weighted token compliance percentage.
- **Color vision deficiency (CVD) distinction (`dsaf/token-cvd-indistinct`):** Simulates protanopia, deuteranopia, and tritanopia across semantic status tokens (`success`, `warning`, `danger`, `info`) to catch status colors that collapse into indistinguishable tones.

### Which text and surface tokens are a pair

A token file lists text colors and surface colors but rarely says which are drawn together. `dsaf/dtcg-contrast-fail` (`Floor`) fails only for a pair that something shows to be used:

- **The same name.** DSAF splits both names into words (group path, dashes, camel case, digits). It takes away the word that says "text", the word that says "fill" and the words for the normal state. When the words that are left are the same, in any order, the two are a pair: `card-foreground` on `card`, `onPrimary` on `primary`, `text.button.primary` on `bg.button.primary`, `accent-1-foreground` on `accent-1`. Names that differ in any other word are at most possible pairs: `text.button.primary` on `bg.button.secondary`, or `brand-foreground-1` on `brand-background`.
- **The same state.** `button-text-hover` is text on `button-bg-hover` only. A text without a state is also text on the hover, active, pressed and focus fill, unless this state has a text of its own.
- **A pair of a known system.** The second table below has the pairs of well-known systems whose names differ, such as `red.contrast` on `red.solid`.
- **Page text on the page.** `text.default`, `text.link` or `muted-foreground` on `bg.page`, `surface.raised` and other plain surfaces, by the lists in the first table. A surface that has a text of its own, such as `card` with `card-foreground`, takes no page text, unless the second table says so.
- **A declaration.** When the names do not say it, list the surfaces in the text token (or the texts in the surface token):

```json
{
  "color": {
    "$type": "color",
    "text": {
      "link": {
        "$value": "#2563eb",
        "$extensions": { "world.cyberskill.dsaf": { "contrastWith": ["{color.bg.selected}"] } }
      }
    }
  }
}
```

A declared token that does not exist is reported as `dsaf/dtcg-unresolved-ref`.

The words that DSAF knows:

| Words | Used for |
|---|---|
| `on` | A text, on a fill with or without a fill word. Material 3: `on-primary` on `primary` |
| `foreground` | A text, on a fill with or without a fill word. shadcn/ui, HeroUI: `card-foreground` on `card` |
| `contrast-text` | A text, on a fill with or without a fill word. MUI: `primary.contrastText` |
| `text`, `fg`, `ink`, `title`, `heading`, `subtitle`, `caption`, `copy` | A text, on a fill with a fill word. Primer: `fgColor-muted` on `bgColor-muted`; Atlassian: `color.text.danger` on `color.background.danger` |
| `content` | A text, on a fill without a fill word. daisyUI: `success-content` on `success` |
| `contrast` | A text, on a fill without a fill word. Radix Themes: `accent-contrast` |
| `color` | A text, on a fill with a fill word. Bootstrap: `btn-color` on `btn-bg`; Carbon: `tag-color-red` on `tag-background-red` |
| `bg`, `background`, `surface`, `fill` | A fill |
| `default`, `rest`, `base` | The normal state, left out |
| `hover`, `hovered`, `active`, `pressed`, `focus`, `focused` | States |
| `color`, `colors`, `colour`, `colours`, `component`, `components`, `semantic`, `semantics`, `theme`, `themes`, `token`, `tokens`, `sys`, `system`, `alias`, `aliases`, `core`, `global`, `ui`, `ds`, `ref`, `foundation`, `foundations` | Left out |
| `white`, `black`, `light`, `dark`, `primary`, `secondary`, `tertiary`, `quaternary` | Alone after `text` or `fg`: how the text looks or ranks, not its fill |
| `muted-foreground`, `on-surface`, `on-background`; `text`, `fg`, `foreground`, `ink`, `title`, `heading`, `subtitle`, `caption`, `copy`, alone or with `default`, `base`, `main`, `neutral`, `body`, `paragraph`, `label`, `content`, `primary`, `secondary`, `tertiary`, `quaternary`, `muted`, `subtle`, `subtlest`, `subdued`, `weak`, `faint`, `strong`, `emphasis`, `link`, `links`, `hover`, `visited`, `accent`, `brand`, `danger`, `error`, `critical`, `destructive`, `attention`, `warning`, `warn`, `success`, `positive`, `negative`, `info`, `notice`, `help`, `helper`, `hint`, `placeholder` | Page text |
| `bg`, `background`, `surface`, `canvas`, `card`, `panel`, `layer`, alone or with `default`, `base`, `main`, `page`, `body`, `app`, `root`, `screen`, `site`, `content`, `paper`, `elevation`, `raised`, `sunken`, `elevated`, `overlay`, `container`, `lowest`, `lower`, `low`, `high`, `higher`, `highest`, `variant`, `dim`, `bright`, `1`, `2`, `3`, `4`, `5` | Page surface |

The pairs of known systems, where X stands for one or more words:

| System | Text | Fill | |
|---|---|---|---|
| shadcn/ui | `muted-foreground` | `card`, `popover` | a pair |
| a `brand` group | `on-X` | `brand-X` | a pair |
| Material 3 | `on-surface`, `on-surface-variant` | `surface`, `surface-dim`, `surface-bright`, `surface-container`, `surface-container-lowest`, `surface-container-low`, `surface-container-high`, `surface-container-highest` | a pair |
| Material 3 | `on-X-fixed-variant` | `X-fixed` | a pair |
| MUI | `X-contrast-text` | `X-main` | a pair |
| Radix Themes | `X-contrast` | `X-9` | a pair |
| Chakra UI | `X-contrast` | `X-solid` | a pair |
| Chakra UI | `X-fg` | `X-subtle` | a pair |
| Mantine | `X-contrast` | `X-filled` | a pair |
| Mantine | `X-light-color` | `X-light` | a pair |
| daisyUI | `base-content` | `base-100`, `base-200`, `base-300` | a pair |
| Bootstrap | `X-text-emphasis` | `X-bg-subtle` | a pair |
| Primer | `fg-on-emphasis` | `bg-emphasis`, `bg-X-emphasis` | a pair |
| Primer | `fg-X` | `bg-X-muted` | a pair |
| Fluent UI | `neutral-foreground-on-X` | `X-background` | a pair |
| Atlassian | `text-inverse` | `background-X-bold` | a pair |
| Atlassian | `text-X-inverse` | `background-X-bold` | a pair |
| Atlassian | `text-accent-X-bolder` | `background-accent-X-subtle` | a pair |
| Atlassian | `text-accent-X-bolder` | `background-accent-X-bolder` | no pair |
| Atlassian | `text-inverse` | `background-warning-bold` | no pair |
| Bootstrap | `tertiary-color` | `tertiary-bg` | no pair |
| Fluent UI | `neutral-foreground-4` | `neutral-background-4` | no pair |
| Fluent UI | `status-X-foreground-3`, `palette-X-foreground-3` | `status-X-background-3`, `palette-X-background-3` | no pair |
| Fluent UI | `brand-foreground-inverted` | `brand-background-inverted` | no pair |

Every other text and surface combination below `4.5:1`, such as `text.primary` on `bg.danger`, is a possible pair, unless one of the two already has a partner by its name (`button.ink` with `button.bg`), or the text names another component or fill. `dsaf/dtcg-contrast-possible` lists them as one `Finish` note per text token, and the JSON report has them in `dtcgModes.contrast.possiblePairs`. They never gate. `dsaf/token-syntax-contrast` uses the same page surfaces when the file defines no code surface.

### Exporting normalized tokens

`dsaf tokens --export` compiles validated W3C Design Tokens into downstream formats:

```bash
npx @cyberskill/dsaf tokens tokens/ --export css --out dist/tokens.css
npx @cyberskill/dsaf tokens tokens/ --export tailwind-v4 --out src/theme.css
npx @cyberskill/dsaf tokens tokens/ --export ios-swift --out ios/Tokens.swift
npx @cyberskill/dsaf tokens tokens/ --export android-xml --out android/tokens.xml
```

Supported export targets: `dtcg`, `css`, `tailwind-v4`, `ios-swift`, and `android-xml`. Control characters inside token values are rejected with exit code `2` to prevent stylesheet or markup injection.

The export leaves out a color that no browser can read (`#12345`, `oklch(.5, .1, 20)`), also when it comes through an alias or is part of a shadow, border or gradient. It writes the rest, names each token that it left out on stderr and exits `1`. Other values that `dsaf tokens` reports, such as a font weight of `5000` or an `rgb()` channel above 255, are written as they are, with a note on stderr. When two tokens get the same name in the chosen format (`x-y` and `xY`), the second one gets a number (`--x-y-2`), and a note on stderr names it.

In the CSS, Tailwind, Swift and Android targets, a `transition` token becomes the shorthand `<duration> <timing function> <delay>`. A `gradient` token has no direction, so it becomes its list of stops, for use as `linear-gradient(90deg, var(--your-gradient))`. A `strokeStyle` with a dash pattern becomes `dashed`. A font weight name (`semi-bold`) becomes its number (`600`). In the CSS and Tailwind targets, a font name that CSS cannot read without quotes (`Exo 2`) is quoted.

## 2. Auditing `DESIGN.md` intent specifications (`dsaf design-md`)

A root `DESIGN.md` file captures architectural intent that raw color tokens cannot express alone. `dsaf design-md` supports both YAML frontmatter (Schema A) and structured Markdown tables with an Agent Prompt Guide (Schema B).

```bash
npx @cyberskill/dsaf design-md .
npx @cyberskill/dsaf design-md . --fix-order
npx @cyberskill/dsaf design-md . --spec-only
npx @cyberskill/dsaf design-md export DESIGN.md --format tailwind-v4 --out src/tokens.css
npx @cyberskill/dsaf design-md diff main/DESIGN.md feature/DESIGN.md --json
```

`--fix-order` moves top-level `##` sections into the specification's order; a section is one of the specification's when its title opens with the subject (`Colors`, `2. Color Palette & Roles`, `Note on Font Substitutes`), and any other section is custom and moves with the section before it. When sections need to move while an HTML comment or code fence is left open, moving them would hide or swallow the ones after it, so `--fix-order` (and `dsaf fix --rule design-md-section-order`) leaves the file unchanged and says why. `design-md --fix-order` then exits `2`.

Beyond frontmatter alias validation and WCAG contrast checks (`dsaf/design-md-contrast-fail` at `Floor`, covering semantic color pairs and every component that sets both `textColor` and `backgroundColor`; `dsaf/design-md-broken-ref` for invalid relative links or `#anchor` targets), DSAF warns when `colors` defines no `primary` (`dsaf/design-md-missing-primary`, experimental). It reports a `colors` entry or a component color property (`textColor`, `backgroundColor`, `color`, `background`, `borderColor` and their kebab-case spellings) whose value is neither a CSS color nor a reference, such as `"#f7f9fag"`, a 5-digit hex, an `rgb()` channel above 255 or an unquoted invalid hex such as `#12g` that YAML reads as a comment (`dsaf/design-md-invalid-color`, experimental `Floor`); contrast pairs that involve such a color are skipped rather than measured. People often write a hex without quotes (`primary: #1b2a33`), which strict YAML reads as a comment, leaving the key empty. Where a color is expected (a `colors` entry or a component color property), DSAF reads such a value as the color it spells when the comment starts with a valid hex of 3, 4, 6 or 8 digits followed by the end of the line or a further ` # comment`, so contrast checks, token export and the other DESIGN.md rules see the intended color. Real comments keep working: a `# note` line, `key: value # note` and a hex followed by other words (`#abc dark`) are read as YAML reads them. Because other DESIGN.md tools still see an empty value, each such occurrence is reported with a request to quote it (`dsaf/design-md-unquoted-hex`, experimental `Reflex`, also under `--spec-only`). It also warns about a key defined twice in the same YAML mapping at any depth, or a color name given two different values in the same Markdown table (`dsaf/design-md-duplicate-key`, experimental `Reflex`), because YAML parsers disagree on which duplicate wins.

In a `colors` group, an entry called `title`, `label`, `role`, `type`, `name` or another metadata word is a role when it holds a color, a size or a reference, and metadata when it holds prose (`description: "Our palette"`). Inside a token (`$value`, or `value` next to metadata only) and with a `$` prefix it is always metadata. A token cannot hold roles: in `on-surface: { $value: "#0F172A", muted: "#EEEEEE" }`, `muted` is reported as `dsaf/design-md-invalid-color`. The contrast pairs of a DESIGN.md are fixed role pairs (ink on canvas, on-primary on primary and so on) and the text and background of one component, so they need no declaration.

`design-md export` leaves out every color that is not usable, writes the rest, names each one on stderr and exits `1`. When two keys give the same name (`a b` and `a-b`), a note on stderr says so, and the last one counts. The MCP tool returns them in `skipped`. In the `dtcg` format, each `typography`, `spacing` and `rounded` value gets the type that its key and value have (`lineHeight: 1.1` is a `number`, `lineHeight: 24px` a `dimension`). A value that DTCG has no type for, such as `letterSpacing: normal`, gets the type `string`.

DSAF also runs checks that go beyond the DESIGN.md spec: light/dark parity, interactive state tokens, a reduced-motion contract, RTL guidance, a focus ring contract, and seven completeness dimensions. Each is reported as a `dsaf/design-md-incomplete` note that says it is a DSAF extension. Pass `--spec-only` (MCP: `specOnly: true`) to skip them when you only want conformance with the spec. The seven completeness dimensions are:

1. **Font Substitutes:** Fallback font stacks and optical size/spacing compensation metrics.
2. **Photography Geometry:** Aspect ratios, cropping (`object-fit`, `object-position`), edge radii, and text-over-image contrast contracts.
3. **Whitespace Philosophy:** Macro section spacing versus micro component density rules.
4. **Collapsing Strategy:** Breakpoint adaptation from desktop (`1440px`) through tablet (`768px`) to mobile (`375px`).
5. **Signature Components:** Clear separation between reusable system primitives and bespoke brand compositions.
6. **Known Gaps:** Explicit register of incomplete theme modes, temporary waivers, or pending states.
7. **Iteration & Agent Prompt Guide:** Guardrails for extending tokens and constraining AI code generation.

Pass `--brand DESIGN.md` to `dsaf runtime` to verify live rendered browser colors, font families, and border radii directly against `DESIGN.md` (`dsaf/brand-drift-fail` at `Floor`).

Colors drawn inside a theme scope are compared against that theme's palette: an element under a `data-theme`, `data-uxs-theme` or `data-mode` of `dark` or `light`, a `.dark` or `.light` class, or an element whose computed `color-scheme` switches to a single scheme, is checked against `colors.dark.*` (or the light set) whatever the page theme is. An unnamed panel whose opaque surface flips the page theme, such as a dark panel with light text on a light page, may match either that theme's palette or the page palette, so an inverse footer or code block built from light-palette colors does not drift; name the scope to make the check strict. The body ink role is the page's default text color (inherited from `main` or `body`) when it carries at least a quarter of the running text, and otherwise the color carrying the most running text, so a muted subtitle or a dark card is not read as body copy. The palette comes from `DESIGN.md` only, front matter and any YAML blocks in the body: list every color role the system uses there, because colors the page declares for itself are never treated as brand colors.

## 3. Four-vertex Figma-to-code triangulation (`dsaf figma-diff`)

Compare what designers specified in Figma against what developers defined in tokens, documented in `DESIGN.md`, and shipped to the browser:

```bash
# Four-vertex triangulation (Figma + DTCG Tokens + DESIGN.md + Live Runtime)
npx @cyberskill/dsaf figma-diff \
  --figma figma-variables.json \
  --tokens tokens/ \
  --design-md DESIGN.md \
  --runtime audit-output/runtime.json \
  --code-connect src/ \
  --format markdown
```

Key capabilities:
- Strips or normalizes collection names and CSS variable prefixes (`--prefix` or auto-detected).
- Resolves CSS `var()` aliases, preserves `@media (prefers-color-scheme: dark)` branches, and equates equivalent `px` and `rem` lengths and font stacks.
- Reads Figma numbers in the unit that Figma has for them: a line height of `4` or more is in px (`24` is `24px` or `1.5rem`), and an opacity can be from 0 to 100 (`50` is `0.5` or `50%`).
- Parses Figma Code Connect files (`*.figma.ts`, `*.figma.tsx`, `*.figma.batch.*`) to report component mapping coverage.
- Lists Figma variables whose value cannot be compared (a `COLOR` without numeric `r`, `g` and `b` channels or with a non-numeric alpha, or any other object or array value) under `malformedFigmaVariables` (`name`, `mode`, `reason`), and in a "Malformed Figma Variables (Not Compared)" section of the Markdown report, instead of reporting them as drift.
- Reads the default value of a CSS custom property: a value from a conditional block (`@media (prefers-reduced-motion: reduce)`, `@media print`, a width, `@supports`, `@container`) counts only for a token that has no other value, and a cascade layer gives way to rules outside layers.
- Works seamlessly in two-vertex (`--tokens` + `--runtime`) or three-vertex (`--tokens` + `--design-md` + `--runtime`) mode when a Figma export is omitted.

## 4. Component adoption and override governance (`dsaf adoption`)

High token compliance means little if engineers bypass design system components with raw HTML elements or destructive style overrides.

```bash
npx @cyberskill/dsaf adoption . --json
```

`dsaf adoption` scans `.jsx`, `.tsx`, `.vue`, and `.svelte` files (respecting `componentSources`, `deprecatedProps`, and `protectedFiles` configured in `.dsaf/rules.json`) and reports:

- **Opportunity-weighted component adoption (`componentAdoptionPct`):** Measures actual design system component instances against raw native HTML `<button>`, `<input>`, `<select>`, `<textarea>`, `<dialog>`, and `<table>` elements. Emits `dsaf/adoption-low` (`Finish`) when total opportunities are `>= 10` and adoption falls below `50%`.
- **Override and spread census:** Counts `{...props}` spreads, inline `style` overrides, and color/spacing utility `className` overrides applied directly onto imported system components, plus `className` clobbering (`dsaf/no-classname-clobber`).
- **Deprecated property tracking:** Surfaces active uses of deprecated component properties declared in `.dsaf/rules.json` (`dsaf/deprecated-prop-used` at `Reflex`).
- **Storybook coverage (Design System Mode):** Compares exported components under `src/components/**` and `packages/*/src/**` against `*.stories.*` files to compute `storyCoveragePct` and `missingStories[]` (`dsaf/story-coverage-gap` at `Finish` when below `80%`).
- **Indirect adoption through local wrappers (informational):** See below. Reported in `indirect` and `adoptionIncludingWrappers`; it never changes `componentAdoptionPct` or `dsaf/adoption-low`.

### Indirect adoption through local wrappers

Many teams wrap design-system components in their own components, for example `export function PrimaryButton(props) { return <Button variant="primary" {...props} />; }`, and then use `<PrimaryButton>` across the app. The direct count sees the one `<Button>` inside the wrapper and nothing at the use sites. `dsaf adoption` now also follows these wrappers, one level deep, and reports the result separately so the headline number stays as it was.

A local component is classified by the root of the JSX it returns:

- It is a design-system wrapper when that root is a design-system component, resolved the same way as direct uses (named, aliased and namespace imports of a design-system source).
- It is a raw wrapper when that root is a native `<button>`, `<input>`, `<select>`, `<textarea>`, `<dialog>` or `<table>`, for example a local `Button` built on `<button>`. These are listed as local components that bypass the design system, which is usually the part worth acting on.
- Otherwise it is neither. A component whose root is a `<div>`, `<main>` or other layout element is not a wrapper, however many design-system components it contains further down.

The root may sit inside transparent wrappers that have exactly one element child and no text or expression children: a fragment, `Fragment`, `Suspense`, `StrictMode`, an `ErrorBoundary`, any `*Provider`, `Tooltip` or `TooltipTrigger`. Components can be function declarations, arrow functions or function expressions, optionally inside `memo()` or `forwardRef()`, exported by name, by default, or not at all. When the body has several `return` statements or a ternary (`cond ? <A /> : <B />`), every branch must render the same design-system component or the same native element; `null`, `false` and `undefined` branches are ignored. Returns inside nested functions (callbacks, `map`) do not count.

Uses are counted wherever the wrapper is rendered as JSX in a scanned `.jsx` or `.tsx` file: in its own file, or after an import through a relative path, the `@/`, `~/`, `#/` and `$lib/` aliases, a custom alias from `compilerOptions.paths`, or barrel re-exports (`export { X } from`, `export { default as X } from`, `export * from`). Each use adds one indirect instance attributed to the underlying design-system component, or one indirect raw element for a raw wrapper.

The JSON gains two fields, additive in `dsaf-adoption/1`:

- `indirect`: `wrappers[]` (`name`, `file`, `line`, `component`, `source`, `instances`, `files`), `rawWrappers[]` (with `element` instead of `component`), `unresolved[]` (with a `reason`), `byComponent[]`, the totals `dsInstances` and `rawHtmlInstances`, `localComponentsAnalysed`, `filesSkipped` and `depth` (always `1`).
- `adoptionIncludingWrappers`: `(dsInstances + indirect.dsInstances) / (totalOpportunities + indirect.dsInstances + indirect.rawHtmlInstances)` as a percentage, or `null` with no opportunities. The direct counts already include each wrapper's own root element once, and that is kept.

The text report adds an "Indirect adoption through local wrappers (informational)" section when any wrapper is found. The wrapper-inclusive number is informational for now: gating, `dsaf/adoption-low`, `summary` and the audit pipeline still use `componentAdoptionPct`.

Limits, chosen for precision over recall:

- One level only. A wrapper of a wrapper (`DangerButton` rendering `<PrimaryButton>`) is listed under `unresolved` with its use count and is not attributed. The inner wrapper's use inside it is still counted.
- Components whose branches disagree, or with a `return` value that is not JSX, `null` or a ternary of those (`return children`, `return renderItem()`), are `unresolved` when another branch renders a design-system component or raw element, and are ignored otherwise.
- TSX and JSX only. Vue and Svelte single-file components are not analysed as wrappers, and kebab-case uses in Vue templates are not counted. Class components, higher-order components other than `memo` and `forwardRef`, `React.createElement` calls and dynamic re-exports are not followed.
- An alias resolves against the importing file's own project: the nearest directory, up to the target, that holds a `tsconfig.json`, `jsconfig.json` or `package.json`. Its `compilerOptions.baseUrl` and `paths` are honoured (comments, trailing commas and relative `extends` are allowed), so in a monorepo `@/x` in `apps/web/src/page.tsx` means what `apps/web/tsconfig.json` says. When neither finds the file, `@/`, `~/` and `#/` are tried in that project's directory and its `src/` (`$lib/` in `src/lib/` and `lib/`), then in the same places at the target root. A path that leaves the target, or goes through `node_modules`, is not followed. With `--scope` only files inside the scope are read.
- Files inside design-system directories (such as `components/ui/`) are part of the design system itself; imports from them already count as direct design-system uses.

## 5. Executable guardrails, `llms.txt`, and standalone plugins (`dsaf guardrails`)

Turn audit rules into automated enforcement and agent-readable documentation:

```bash
# Generate .dsaf-guardrails/ (discipline check script, starter CI workflow, AGENTS-dsaf-rules.md)
npx @cyberskill/dsaf guardrails . --out .dsaf-guardrails --stack tailwind --mode C --design-md

# Generate llms.txt and llms-full.txt agent documentation indexes
npx @cyberskill/dsaf guardrails . --llms-txt --llms-full

# Compile an installable standalone design system plugin bundle
npx @cyberskill/dsaf guardrails . --plugin --out .dsaf-plugin
```

`--plugin` packages `plugin.json`, `skills/<name>-design/SKILL.md`, contrast-verified `skills/<name>-design/references/DESIGN.md` and `skills/<name>-design/references/tokens.css`, and a standalone `scripts/check-design-discipline.mjs` script so consumer teams can install your organization's design system rules directly into their AI coding agents.

For a machine-readable overview of your design system topology without scoring, run `dsaf ds-manifest . --json` (`dsaf-ds-manifest/1`).
