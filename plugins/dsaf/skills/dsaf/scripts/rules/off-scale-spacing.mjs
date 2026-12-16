import { defineRule } from "../rule-api.mjs";

const SIDES = ["", "-top", "-right", "-bottom", "-left", "-inline", "-block", "-inline-start", "-inline-end", "-block-start", "-block-end"];
export const SPACING_PROPERTIES = Object.freeze([
  ...SIDES.map((s) => `padding${s}`),
  ...SIDES.map((s) => `margin${s}`),
  "gap",
  "row-gap",
  "column-gap",
  "grid-gap",
  "grid-row-gap",
  "grid-column-gap",
]);

// A spacing scale step: --space-2, --spacing-md, $spacer-3, spacing.4 (DTCG), --gap-sm, --gutter-lg. Component variables such
// as --card-padding or --toolbar-gap are not steps of a scale.
const STEP = String.raw`(?:\d+(?:[._]\d+)?|\d*x[sl]|xxs|xxl|xs|sm|md|lg|xl|none|px|base|half)`;
const SCALE_STEP_NAME_RE = new RegExp(String.raw`(?:^|[-_$.])(?:spac(?:e|es|ing|er)|gap|gutter)[-_.]${STEP}$`, "i");
/** Fewest distinct non-zero spacing steps that make a scale; one stray --gap variable is not a contract. */
export const MIN_SCALE_STEPS = 3;

const LENGTH_RE = /^-?(\d+(?:\.\d+)?|\.\d+)(px|rem)$/i;

/** Same test as dsaf/off-grid-spacing (audit-tokens isOffGridPxValue): that rule reports these, so this one stays silent. */
export function isOffGridPx(n) {
  return Number.isFinite(n) && n > 4 && n < 200 && n % 4 !== 0 && n !== 6 && n !== 10 && n !== 14;
}

/** The project's spacing scale: named steps only, sorted by px, distinct values; null when it has fewer than MIN_SCALE_STEPS. */
export function spacingScaleOf(entries) {
  const byPx = new Map();
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e || !Number.isFinite(e.px) || e.px <= 0) continue;
    const tokenLike = e.source === "dtcg" || e.source === "tailwind-config" || SCALE_STEP_NAME_RE.test(String(e.name || ""));
    if (!tokenLike) continue;
    if (!byPx.has(e.px)) byPx.set(e.px, e);
  }
  const steps = [...byPx.values()].sort((a, b) => a.px - b.px);
  return steps.length >= MIN_SCALE_STEPS ? steps : null;
}

/** Absolute lengths of a spacing value in px, or null when the value is built from variables or functions. */
export function spacingLiterals(value) {
  const v = String(value || "").trim();
  if (!v || /[($@#]/.test(v)) return null; // var(), calc(), clamp(), Sass/Less variables, interpolation
  const out = [];
  for (const tok of v.split(/\s+/)) {
    const m = LENGTH_RE.exec(tok);
    if (m) out.push({ text: tok, px: Number.parseFloat(m[1]) * (m[2].toLowerCase() === "rem" ? 16 : 1) });
  }
  return out;
}

export default defineRule({
  meta: {
    id: "dsaf/off-scale-spacing",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Spacing literal that is on the 4px grid but not on the project's own spacing scale.",
    help:
      "Use a spacing token (var(--space-*)). Reported only when the project defines a spacing scale of at least 3 named steps (--space-*, --spacing-*, $spacer-*, --gap-*, --gutter-*, DTCG spacing.*) and a px or rem padding, margin or gap value matches none of them, naming the neighbouring steps. Not reported: values on the scale, 0, auto, percentages and other relative units, values built from var(), calc() or other functions, values below the smallest step (hairline nudges such as margin-top: -3px with a 4px base) or above the largest step (the scale makes no claim there), and declarations that dsaf/off-grid-spacing already reports.",
    basis: "design-system",
    standards: [],
    rationale:
      "A grid-aligned value between two steps of the spacing scale (10px between 8px and 12px) still forks the rhythm the scale defines and does not follow scale changes.",
    fixable: false,
    maturity: "experimental",
    since: "2026.12.6",
    domains: ["css", "jsx", "html"],
  },
  properties: SPACING_PROPERTIES,
  sources: ["stylesheet", "style-block", "css-template"],
  create(context) {
    const steps = spacingScaleOf(context.scales?.spacing);
    return {
      declaration(decl) {
        if (!steps) return; // no spacing scale, no contract to drift from
        const lits = spacingLiterals(decl.value);
        if (!lits || lits.length === 0) return;
        if (lits.some((l) => isOffGridPx(l.px))) return; // one finding per declaration: the grid rule has it
        // Only values inside the scale's range: below the smallest step is a hairline nudge, above the largest the scale
        // makes no claim (page gutters, hero padding).
        const smallest = steps[0].px;
        const largest = steps[steps.length - 1].px;
        const off = lits.filter((l) => l.px > smallest && l.px < largest && !steps.some((t) => Math.abs(t.px - l.px) <= 0.01));
        if (off.length === 0) return;
        const first = off[0];
        const below = [...steps].reverse().find((t) => t.px < first.px);
        const above = steps.find((t) => t.px > first.px);
        const nearest = [below, above].filter(Boolean).sort((a, b) => Math.abs(a.px - first.px) - Math.abs(b.px - first.px))[0];
        const where = below && above ? `between ${below.name} (${below.px}px) and ${above.name} (${above.px}px)` : `nearest ${nearest.name} (${nearest.px}px)`;
        const shown = off.map((l) => (l.text.toLowerCase().endsWith("rem") ? `${l.text} (${Number(l.px.toFixed(2))}px)` : l.text)).join(", ");
        const distance = Number(Math.abs(nearest.px - first.px).toFixed(2));
        context.report({
          decl,
          message:
            off.length === 1 && first.text === decl.value
              ? `Spacing \`${decl.property}: ${shown}\` is off the spacing scale, ${where}; use a spacing token.`
              : `Spacing \`${decl.property}: ${decl.value}\` is off the spacing scale: ${shown}, ${where}; use a spacing token.`,
          scale: {
            scaleClass: distance <= 2 ? "near" : "novel",
            nearestToken: nearest.name,
            scaleCandidates: [below, above].filter(Boolean).map((t) => t.name),
            scaleDistancePx: distance,
          },
        });
      },
    };
  },
});
