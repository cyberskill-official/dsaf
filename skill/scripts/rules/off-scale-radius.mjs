import { defineRule } from "../rule-api.mjs";
import { isOffGridPx } from "./off-scale-spacing.mjs";

const CORNERS = ["top-left", "top-right", "bottom-left", "bottom-right", "start-start", "start-end", "end-start", "end-end"];
export const RADIUS_PROPERTIES = Object.freeze(["border-radius", ...CORNERS.map((c) => `border-${c}-radius`)]);

// A radius scale step: --radius-sm, --radius-2, --rounded-lg, $radius-md, $border-radius-lg (Bootstrap), radii.3 or
// radius.card (DTCG). A component variable that ends in the word (--card-radius, --button-border-radius) is not a step.
// Tokens from a DTCG file or a Tailwind config theme (source dtcg / tailwind-config) are steps whatever their name.
const SCALE_STEP_NAME_RE = /(?:^|[-_$.])(?:radius|radii|rounded)[-_.][a-z0-9]/i;
/** Fewest distinct radii that make a scale. Radius scales are short (often sm, md, lg), so two named steps already state a contract. */
export const MIN_SCALE_STEPS = 2;
/** A radius at or above this is a pill or circle cap, never a step of the scale. */
export const PILL_MIN_PX = 999;
const PILL_NAME_RE = /(?:^|[-_.])(?:full|pill|round|circle|capsule)$/i;

const LENGTH_RE = /^(\d+(?:\.\d+)?|\.\d+)(px|rem)$/i;

/** The project's radius scale: token-like steps below the pill size, distinct px values sorted; null below MIN_SCALE_STEPS. */
export function radiusScaleOf(entries) {
  const byPx = new Map();
  let hasPill = false;
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e || !Number.isFinite(e.px) || e.px < 0) continue;
    const name = String(e.name || "");
    const tokenLike = e.source === "dtcg" || e.source === "tailwind-config" || SCALE_STEP_NAME_RE.test(name);
    if (!tokenLike) continue;
    if (e.px >= PILL_MIN_PX || PILL_NAME_RE.test(name)) {
      hasPill = true;
      continue;
    }
    if (e.px === 0) continue;
    if (!byPx.has(e.px)) byPx.set(e.px, e);
  }
  const steps = [...byPx.values()].sort((a, b) => a.px - b.px);
  return steps.length >= MIN_SCALE_STEPS ? { steps, hasPill } : null;
}

/**
 * Absolute lengths of a radius value in px (each component of the shorthand, both sides of `/`), or null when the value
 * is built from variables or functions. Percentages, em and keywords are left out of the list.
 */
export function radiusLiterals(value) {
  const v = String(value || "").trim();
  if (!v || /[($@#]/.test(v)) return null; // var(), calc(), Sass/Less variables, interpolation
  const out = [];
  for (const tok of v.split(/[\s/]+/)) {
    const m = LENGTH_RE.exec(tok);
    if (m) out.push({ text: tok, px: Number.parseFloat(m[1]) * (m[2].toLowerCase() === "rem" ? 16 : 1) });
  }
  return out;
}

export default defineRule({
  meta: {
    id: "dsaf/off-scale-radius",
    tier: "reflex",
    defaultLevel: "warning",
    shortDescription: "Border radius literal that is not on the project's radius scale.",
    help:
      "Use a radius token (var(--radius-*) or the theme's borderRadius scale). Reported only when the project defines a radius scale of at least 2 distinct sizes (named steps such as --radius-sm, --rounded-lg or $radius-md, DTCG radius tokens, or the borderRadius scale of a Tailwind config theme) and a px or rem component of border-radius or one of its corner longhands (physical or logical) matches none of them, naming the neighbouring steps. Not reported: 0, percentages, em, keywords (inherit, initial, unset), values built from var(), calc() or other functions, pill caps of 999px or more, values of 100px or more when the scale has a pill token, a radius of at least half the smaller literal width or height set in the same rule (a circle or pill), radii off the 4px grid (dsaf/off-grid-spacing reports those), and the token definitions themselves; a component variable such as --card-radius is not a scale step.",
    basis: "design-system",
    standards: [],
    rationale:
      "A corner radius between the steps of the radius scale (6px between 4px and 8px) makes neighbouring surfaces look almost but not quite alike and does not follow scale changes.",
    fixable: false,
    maturity: "experimental",
    since: "2026.12.6",
    domains: ["css", "jsx", "html"],
  },
  properties: RADIUS_PROPERTIES,
  sources: ["stylesheet", "style-block", "css-template"],
  create(context) {
    const scale = radiusScaleOf(context.scales?.radii);
    return {
      declaration(decl) {
        if (!scale) return; // no radius scale, no contract to drift from
        const lits = radiusLiterals(decl.value);
        if (!lits || lits.length === 0) return;
        if (lits.some((l) => isOffGridPx(l.px))) return; // one finding per declaration: dsaf/off-grid-spacing has it
        const { steps, hasPill } = scale;
        // A radius of at least half the box's smaller side (width / height set in the same rule) rounds it fully into a
        // circle or pill: that is a shape, not a corner between two steps of the scale.
        const pillOfBox = (l) => Number.isFinite(decl.boxMinPx) && decl.boxMinPx > 0 && l.px * 2 >= decl.boxMinPx;
        const off = lits.filter(
          (l) =>
            l.px > 0 &&
            l.px < PILL_MIN_PX &&
            !(hasPill && l.px >= 100) &&
            !pillOfBox(l) &&
            !steps.some((t) => Math.abs(t.px - l.px) <= 0.01)
        );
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
              ? `Border radius \`${decl.property}: ${shown}\` is off the radius scale, ${where}; use a radius token.`
              : `Border radius \`${decl.property}: ${decl.value}\` is off the radius scale: ${shown}, ${where}; use a radius token.`,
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
