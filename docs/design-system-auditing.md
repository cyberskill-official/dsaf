# Design System & Token Auditing

DSAF treats a design system as a verifiable engineering contract rather than static documentation. This guide covers how to validate token graphs, audit `DESIGN.md` intent contracts, run four-way Figma triangulation, measure component adoption, and compile executable guardrails.

## 1. W3C Design Tokens validation and drift analysis (`dsaf tokens`)

Run `dsaf tokens` against a token package, application directory, or single stylesheet:

```bash
npx @cyberskill/dsaf tokens .
npx @cyberskill/dsaf tokens . --json --out audit-output/tokens.json
```

### What `dsaf tokens` checks

- **W3C Design Tokens Community Group (DTCG) conformance:** Validates `$value` and `$type` schemas, resolves `{alias}` and `$ref` chains, and blocks circular (`dsaf/dtcg-circular-ref`) or unresolved (`dsaf/dtcg-unresolved-ref`) references at the `Floor` tier. Experimental value checks report color tokens that are not colors (`dsaf/dtcg-invalid-color`), dimension tokens that are not dimensions (`dsaf/dtcg-invalid-dimension`), aliases to a token of another `$type` (`dsaf/dtcg-type-mismatch`), tokens with no `$type` (`dsaf/dtcg-missing-type`), and un-prefixed `value`/`type` keys mixed into a DTCG file (`dsaf/dtcg-legacy-key`). Both the string syntax (`"#1d4ed8"`, `"16px"`) and the DTCG 2025.10 object syntax (`{ "colorSpace": "srgb", "components": [...] }`, `{ "value": 16, "unit": "px" }`) are accepted.
- **Light, dark, and `light-dark()` contrast parity:** Verifies semantic foreground-on-surface pairs meet Web Content Accessibility Guidelines (WCAG) 2.2 Level AA (`4.5:1` minimum for normal text, `3.0:1` for non-text boundaries) and reports Accessible Perceptual Contrast Algorithm (APCA) lightness contrast (`|Lc|`) warnings across both light and dark modes, including `light-dark(lightExpr, darkExpr)` expressions, `oklch()`, and `color(display-p3 ...)` wide-gamut colors.
- **Role-specific contrast checks:**
  - **Syntax punctuation (`dsaf/token-syntax-contrast`, `Floor`):** Syntax and code punctuation tokens must reach at least `4.5:1` contrast against code surfaces in light and dark themes.
  - **Skeleton loaders (`dsaf/token-skeleton-contrast`, `Reflex`):** Skeleton surface tokens are alpha-blended at `0.925` pulse peak opacity over card/body surfaces and checked against a `1.2:1` visibility threshold.
- **Scale-aware drift classification:** Classifies every hardcoded color or spacing value in application stylesheets as `exact` (matches a defined token value), `near` (within OKLab `Delta E <= 0.04` or `<= 2px` of an existing token — likely an accidental drift), or `novel`.
- **Tailwind CSS and component override drift:** Flags spectral palette utilities (`bg-blue-500`, `text-slate-700`) where semantic tokens exist (`dsaf/no-spectral-tailwind-color`), ad-hoc `dark:*` utility overrides bypassing theme tokens (`dsaf/no-dark-variant-override`), arbitrary bracket values (`bg-[#...]`, `p-[13px]`), `!important` overrides, and mismatched utility roles (`bg-*-foreground`, `dsaf/token-role-mismatch`).
- **Stylesheet proliferation census (`dsaf/css-proliferation`):** Tracks unique `z-index` values, box shadows, border radii, font sizes, font families, transition durations, timing functions, specificity spikes (`#id` selectors or compound depth `>= 4`), and opportunity-weighted token compliance percentage.
- **Color vision deficiency (CVD) distinction (`dsaf/token-cvd-indistinct`):** Simulates protanopia, deuteranopia, and tritanopia across semantic status tokens (`success`, `warning`, `danger`, `info`) to catch status colors that collapse into indistinguishable tones.

### Exporting normalized tokens

`dsaf tokens --export` compiles validated W3C Design Tokens into downstream formats:

```bash
npx @cyberskill/dsaf tokens tokens/ --export css --out dist/tokens.css
npx @cyberskill/dsaf tokens tokens/ --export tailwind-v4 --out src/theme.css
npx @cyberskill/dsaf tokens tokens/ --export ios-swift --out ios/Tokens.swift
npx @cyberskill/dsaf tokens tokens/ --export android-xml --out android/tokens.xml
```

Supported export targets: `dtcg`, `css`, `tailwind-v4`, `ios-swift`, and `android-xml`. Control characters inside token values are rejected with exit code `2` to prevent stylesheet or markup injection.

## 2. Auditing `DESIGN.md` intent specifications (`dsaf design-md`)

A root `DESIGN.md` file captures architectural intent that raw color tokens cannot express alone. `dsaf design-md` supports both YAML frontmatter (Schema A) and structured Markdown tables with an Agent Prompt Guide (Schema B).

```bash
npx @cyberskill/dsaf design-md .
npx @cyberskill/dsaf design-md . --fix-order
npx @cyberskill/dsaf design-md . --spec-only
npx @cyberskill/dsaf design-md export DESIGN.md --format tailwind-v4 --out src/tokens.css
npx @cyberskill/dsaf design-md diff main/DESIGN.md feature/DESIGN.md --json
```

Beyond frontmatter alias validation and WCAG/APCA contrast checks (`dsaf/design-md-contrast-fail` at `Floor`, covering semantic color pairs and every component that sets both `textColor` and `backgroundColor`; `dsaf/design-md-broken-ref` for invalid relative links or `#anchor` targets), DSAF warns when `colors` defines no `primary` (`dsaf/design-md-missing-primary`, experimental).

DSAF also runs checks that go beyond the DESIGN.md spec: light/dark parity, interactive state tokens, a reduced-motion contract, RTL guidance, a focus ring contract, and seven completeness dimensions. Each is reported as a `dsaf/design-md-incomplete` note that says it is a DSAF extension. Pass `--spec-only` (MCP: `specOnly: true`) to skip them when you only want conformance with the spec. The seven completeness dimensions are:

1. **Font Substitutes:** Fallback font stacks and optical size/spacing compensation metrics.
2. **Photography Geometry:** Aspect ratios, cropping (`object-fit`, `object-position`), edge radii, and text-over-image contrast contracts.
3. **Whitespace Philosophy:** Macro section spacing versus micro component density rules.
4. **Collapsing Strategy:** Breakpoint adaptation from desktop (`1440px`) through tablet (`768px`) to mobile (`375px`).
5. **Signature Components:** Clear separation between reusable system primitives and bespoke brand compositions.
6. **Known Gaps:** Explicit register of incomplete theme modes, temporary waivers, or pending states.
7. **Iteration & Agent Prompt Guide:** Guardrails for extending tokens and constraining AI code generation.

Pass `--brand DESIGN.md` to `dsaf runtime` to verify live rendered browser colors, font families, and border radii directly against `DESIGN.md` (`dsaf/brand-drift-fail` at `Floor`).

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
- Parses Figma Code Connect files (`*.figma.ts`, `*.figma.tsx`, `*.figma.batch.*`) to report component mapping coverage.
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
