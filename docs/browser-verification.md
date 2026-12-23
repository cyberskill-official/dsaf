# Browser Verification & Visual Craft

Static analysis catches code-level accessibility and token mistakes immediately, yet critical failures only appear after stylesheets cascade, fonts load, and layout geometry renders. DSAF's runtime engine (`dsaf runtime`, `dsaf inspect`, and `dsaf craft-slop`) verifies rendered pages and Storybook builds directly in real browsers.

## 1. Browser runtime setup

DSAF has zero bundled browser dependencies and never downloads binaries silently. When running `dsaf runtime`, `dsaf inspect`, or `dsaf check` / `dsaf audit` with `--url`, `--storybook`, or `--cdp`, DSAF searches for `playwright` (and optionally `axe-core`) in this exact security order:

1. DSAF's own installation or `NODE_PATH`
2. The current working directory's `node_modules/`
3. The audited target project's `node_modules/` (skipped in `dsaf mcp` and `dsaf doctor` so untrusted repositories never execute arbitrary code under agent sessions)

Directories owned by another user or marked world-writable are skipped.

```bash
# Install Playwright in your project (or globally / via NODE_PATH)
npm install --save-dev playwright axe-core
npx playwright install chromium

# Run browser verification on a local file, dev server, or Storybook build
npx @cyberskill/dsaf runtime http://localhost:3000 --live
npx @cyberskill/dsaf runtime --storybook http://localhost:6006 --max-stories 100
```

See [Network and Privacy](network-and-privacy.md) for navigation policies and [Exit Codes](exit-codes.md) for `--allow-soft-skip` behavior when Playwright is absent.

## 2. Live verification options (`dsaf runtime`)

| Flag | Purpose |
|---|---|
| `--live` | Verify a running HTTP(S) application URL across viewports and themes. |
| `--browser <chromium\|firefox\|webkit>` | Choose the rendering engine (defaults to Chromium). See [Browser engines](#browser-engines) for what each engine covers. |
| `--routes </a,/b>` | Audit multiple routes and evaluate cross-page color, typography, radius, and spacing consistency (`dsaf/multipage-inconsistency`). |
| `--brand <DESIGN.md>` | Compare live rendered colors, font families, and border radii against `DESIGN.md` tokens (`dsaf/brand-drift-fail`). |
| `--actions <file.json>` | Execute declarative interaction scripts (`click`, `hover`, `focus`, `fill`, `press`, `waitFor`, `expect`) to audit open dialogs, menus, and tabs; see [Action States](configuration.md#action-states-for-dsaf-runtime). |
| `--fail-on-unreachable-action` | Treat unreachable `--actions` states as page failures rather than `needsReview` warnings. |
| `--storybook <url\|index.json>` | Audit rendered Storybook stories with deterministic readiness checks rather than fixed sleeps. |
| `--max-stories <n>`, `--shard <i/n>` | Cap story count (default `8`) and split Storybook audits deterministically across parallel Continuous Integration workers. |
| `--concurrency <n>` | Audit up to `n` pages concurrently (forced to `1` when using `--cdp` or `--lighthouse`). |
| `--target-timeout <seconds>` | Time limit for one page (default `120`, or `DSAF_TARGET_TIMEOUT`; `0` turns it off). A page that has not finished by then, for example because its script blocks the main thread, is closed and listed under `unanalysedTargets`; the other pages still run and the command exits `3`. An attached `--cdp` tab is reported the same way and left open. |
| `--cdp <port-or-url> [--target <match>]` | Attach to an already-running Chrome DevTools Protocol instance without reloading or mutating tabs. |
| `--mask <selectors>` | Mask dynamic regions (timestamps, avatars, counters) before screenshot comparison (`--screenshot-diff`). |
| `--lighthouse` | Collect Lighthouse category scores on HTTP(S) targets attached via `--cdp` when `lighthouse` is installed. |
| `--reflow-400` | Verify WCAG `1.4.10` 400% reflow at `320x256` with horizontal overflow checks (`dsaf/runtime-reflow-400-overflow`). |
| `--no-sandbox` | Disable the Chromium operating system sandbox inside root containers (or set `DSAF_NO_SANDBOX=1`). |
| `--same-origin-only` | Block navigation away from the starting origin (cross-scheme navigation to `file:` or `data:` and popups are always blocked). |
| `--extended-viewports` | Add extra viewports (`320x640` narrow mobile and `1920x1080` wide desktop) beyond default desktop (`1440px`), 200% zoom (`720x450`), and mobile (`375px`). |

### Browser engines

Chromium is the engine DSAF is developed and measured on: the self-tests, the browser comparison and the forensic runtime benchmark run in Chromium, and the forensic runtime benchmark also runs in WebKit (`node benchmarks/accuracy/run-forensic-runtime.mjs --browser webkit`, see [Benchmarks](benchmarks.md)). `--browser firefox` is accepted, but no test or benchmark in this repository runs the probes in Firefox, so treat a Firefox result as unverified.

A probe that an engine cannot run is never counted as a pass. It is listed for that page under `needsReview` and in `probeCoverage` (with `"unavailable": true`), and the report has `coverageStatus: "partial"`:

- **Disabled control hover (`dsaf/runtime-disabled-hover`)** forces `:hover` through the Chrome DevTools Protocol, which only Chromium provides. In WebKit and Firefox, a page that has a visible disabled control reports this probe as untested.
- **Keyboard trap (`dsaf/runtime-keyboard-trap`)** walks the Tab order. WebKit on macOS, like Safari, moves to links and buttons only with Option+Tab, so the probe presses that there. If the Tab key still does not move focus between the page's elements, the probe reports that it tested nothing.
- **axe-core** is evaluated through the browser's automation protocol and not as a `<script>` element, so a page Content-Security-Policy does not block it. If axe-core still cannot run on a page (for example the page locks `window.axe`), the axe checks are reported as untested for that page, not as an accessibility failure.

## 3. Zero-tolerance browser and accessibility probes

Across every audited viewport, light/dark theme, and `forced-colors: active` state, `dsaf runtime` executes specialized checks beyond standard DOM linters:

### Rendering, contrast, and layout probes

- **Rendered contrast (`dsaf/runtime-contrast`):** Computes text contrast (`>= 4.5:1` for normal text, `>= 3.0:1` for large text) and boundary contrast (`>= 3.0:1` on form inputs and icon-only controls per WCAG `1.4.11`) directly against rendered pixels (`pixelBehind`), including gradient or photographic backgrounds. In the `:hover` state it measures the first six `button.primary`, `[data-primary-cta]` and `button[aria-pressed="true"]` elements of a page, and no check measures other hovered text. Text-labeled buttons and link buttons rely on their text label and emit an advisory `Finish`-tier note when border/fill contrast is below `3.0:1`. A color outside sRGB, such as `color(display-p3 1 0 0)`, is measured by its real luminance with the formula of the token audit, and ratios are cut to two decimals, never rounded up. The screenshot check covers `h1` and `[data-pixel-behind]` elements and text over an image, a gradient or a backdrop filter, at most 8 elements; axe-core measures the other text. Text that is wholly on its first line is measured here in the color of its `::first-line`. Where a `::first-line` or `::first-letter` paints only a part of the text, or paints a background, the text is listed under `needsReview` with the reason. DSAF's own checks do not measure the text of an enabled field: axe-core measures its value, and nothing measures its `::placeholder`, for which `dsaf inspect` gives the contrast or the reason why there is none. axe-core does not read `::first-line` either: it measures the color of the element, so a paragraph on a plain background whose `::first-line` is too faint is not found. `dsaf inspect` gives the reason instead of a number there. In a disabled field, DSAF measures the value or the visible placeholder (`dsaf/runtime-disabled-contrast`, advice). Where the background is read from a screenshot it is the sRGB pixel, except on a plain surface whose computed color is known.
- **Disabled control hover and cursor checks (`dsaf/runtime-disabled-hover`, `dsaf/runtime-disabled-cursor`):** Forces `:hover` on `:disabled` and `[aria-disabled="true"]` controls via Chrome DevTools Protocol (`CSS.forcePseudoState`, Chromium only) to confirm zero painted style changes, and hit-tests coordinates via `document.elementFromPoint` to catch misleading `cursor: pointer` styling on disabled controls.
- **Windows High Contrast / Forced Colors (`dsaf/runtime-forced-colors`):** Emulates `forced-colors: active` to confirm interactive controls and focus indicators retain visible boundaries and outlines.
- **Zoom, 400% reflow, RTL, and mobile target checks:** Tests `200%` text scaling (`720x450`) and `375px` mobile checks by default, opt-in `320px` 400% reflow (`--reflow-400`) and extended viewports (`--extended-viewports` adding `320x640` and `1920x1080`), automatic right-to-left directional layout checks when a page sets `dir="rtl"` (static checking uses `--rtl` on `dsaf check`/`audit`/`hook check`), `>= 16px` mobile input font sizes (preventing iOS Safari auto-zoom), diacritic clipping, broken images (`naturalWidth === 0`), covered text (`dsaf/runtime-covered-text`), and `>= 44x44` pixel mobile touch targets (crediting `::before` and `::after` hit-target expanders).
- **One-off inconsistent component variants (`N-of-1` clusters):** Collects rendered button and input signatures (`height`, `borderRadius`, `fontSize`, `borderWidth`) across pages to surface fragmented one-off implementations.

### WCAG 2.2 behavioral and WAI-ARIA keyboard probes

- **Focus Not Obscured (`2.4.11`):** Verifies that keyboard-focused controls are not hidden behind sticky headers, footers, or floating toolbars (`dsaf/runtime-focus-obscured`).
- **Label in Name (`2.5.3`):** Confirms every control's accessible name contains its visible text label (`dsaf/runtime-label-in-name`).
- **Pointer Cancellation (`2.5.2`):** Detects actions triggered prematurely on `pointerdown` / `mousedown` instead of release (`dsaf/runtime-pointer-cancellation`).
- **Nested modal Escape stack (`dsaf/runtime-modal-stack`):** Tests `<dialog>`, `[role="dialog"]`, and `[role="alertdialog"]` dismissal order on `Escape` and confirms keyboard focus returns to the opening trigger control.
- **20 WAI-ARIA Authoring Practices Guide patterns (`dsaf/runtime-wai-aria-fail`):** Validates roles, required states, and live keyboard navigation across 14 interactive keyboard patterns (`tabs`, `menu`, `menubar`, `combobox`, `listbox`, `switch`, `checkbox`, `radiogroup`, `accordion`, `disclosure`, `toolbar`, `grid`, `slider`, `spinbutton`) plus structural and dialog contracts.

## 4. Live element inspection (`dsaf inspect`)

Inspect a single rendered element (piercing open Shadow DOM) to debug box model geometry, matched CSS custom properties, typography, WCAG contrast, ARIA attributes, and keyboard focusability:

```bash
npx @cyberskill/dsaf inspect http://localhost:3000 --selector "button.primary" --json
npx @cyberskill/dsaf inspect http://localhost:3000 --selector ".card-title" --patch "color: #0f172a"
npx @cyberskill/dsaf inspect --cdp 9222 --interactive
```

- `wcagContrast` is the contrast that the page paints: alpha, `opacity` and translucent ancestors are composited. There is a number only when DSAF knows every layer at the text: the text is visible in the computed color of the element, and down to the first solid background there are only the element, its ancestors and boxes that paint nothing. Otherwise it is `null`, with the reason in `wcagContrastReason`: for example an image, a gradient, a filter, a blend mode, a mask, a `::before` or `::after` or another element behind the text, a translucent layer or a shadow over it, a `text-shadow`, an animation that keeps changing the colors, a button that the browser draws in colors of its own, letters that something else paints (a `::first-line`, a `::first-letter`, a placeholder in its own color, a selection, a `::highlight()`, autofill, forced colors, or a link that the browser paints as visited), or a background that is not the same behind all of the text. For an element without text of its own, DSAF measures the first text in it that has the same color. It looks at points along up to eight line boxes of the text, so a layer that covers only a few pixels between them is not seen, and neither are layers in a closed shadow root. Text outside the viewport is scrolled into view for the measurement, and the page is scrolled back.
- `--patch "<declarations>"` previews the contrast and layout impact of CSS changes non-destructively without modifying source files. It measures the state after the element's transitions end.
- `--interactive` attaches a click-to-inspect overlay to an already-open tab when paired with `--cdp` (without `--cdp`, `dsaf inspect` launches headless Chromium and closes once inspection completes; CLI only, disabled over Model Context Protocol for security).

## 5. Visual craft and advisory AI-slop engine (`dsaf craft-slop`)

DSAF runs deterministic geometric and typographic craft checks automatically inside `dsaf runtime`, or standalone against a snapshot via `dsaf craft-slop`:

- **Concentric nested radii (`dsaf/craft-concentric-radius`):** Flags nested rounded elements whose inner radius fails `outerRadius - padding` concentricity.
- **Sibling control rhythm (`dsaf/craft-control-rhythm`):** Flags inline sibling controls (such as an input next to a submit button) whose height differs by more than `2px` or vertical centerline differs by more than `3px`.
- **Gray-on-color (`dsaf/craft-gray-on-color`):** Flags low-chroma gray text rendered directly on chromatic surfaces.
- **Typography and spacing hygiene:** Detects tight line height (`< 1.35` on prose), overly narrow or wide line lengths (`< 35ch` or `> 80ch`), skipped heading levels, single-word heading orphans, cramped padding, tiny text (`< 11px`), body copy in all-caps, justified body text, and edge-flush cards.
- **Advisory AI-slop score (`dsaf/slop-ai-tell`, `0..100`):** Measures generic generated-UI patterns (nested box-in-box cards, stacked gradient icon tiles, gradient body text, spotlight dark glows, marquee strips, hero eyebrow chips, excessive em-dashes) while preserving rectangular callout borders (`border-accent-on-rounded` exception). Always advisory (`Finish` tier), never blocking.
