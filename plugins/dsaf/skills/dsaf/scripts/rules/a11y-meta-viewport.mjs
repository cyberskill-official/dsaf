/** dsaf/a11y-meta-viewport: a viewport `<meta>` must not disable pinch zoom (WCAG 1.4.4). */
import { attrValue, defineRule } from "../rule-api.mjs";

// Value translation of the viewport META parsing algorithm (CSS Device Adaptation): keywords map to numbers,
// anything else is read as a leading number, and an unparseable value counts as 0.
function translate(raw) {
  const v = raw.toLowerCase();
  if (v === "yes") return 1;
  if (v === "no") return 0;
  if (v === "device-width" || v === "device-height") return 10;
  const n = Number.parseFloat(v);
  return Number.isFinite(n) ? n : 0;
}

/** The properties of a viewport `content` value that stop the user from zooming to 200%, as readable strings. */
export function zoomBlockers(content) {
  const latestByKey = new Map();
  for (const m of String(content).matchAll(/([A-Za-z-]+)\s*=\s*([^\s,;]*)/g)) {
    const key = m[1].toLowerCase();
    latestByKey.set(key, { rawKey: m[1], rawVal: m[2], value: translate(m[2]) });
  }
  const out = [];
  for (const [key, { rawKey, rawVal, value }] of latestByKey) {
    if (key === "user-scalable" && value >= 0 && value < 1) out.push(`${rawKey}=${rawVal}`);
    else if (key === "maximum-scale" && value >= 0 && value < 2) out.push(`${rawKey}=${rawVal}`);
  }
  return out;
}

export default defineRule({
  meta: {
    id: "dsaf/a11y-meta-viewport",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Viewport <meta> disables zoom (user-scalable=no or maximum-scale below 2).",
    help: "Remove user-scalable=no and any maximum-scale below 2 from <meta name='viewport'>; width=device-width, initial-scale=1 is enough.",
    basis: "wcag-failure",
    standards: [{ spec: "WCAG 2.2", sc: "1.4.4", level: "AA" }],
    rationale: "Low-vision users pinch-zoom text on phones; a viewport that disables zoom or caps it below 200% removes the only way some of them can read the page.",
    fixable: false,
    maturity: "experimental",
    since: "2026.12.6",
    domains: ["jsx", "html"],
    personaGroup: "zoom",
  },
  create(context) {
    return {
      element(node) {
        if (!node.isNative || node.tag !== "meta" || node.hasSpread) return;
        const name = attrValue(node.byBase.get("name"));
        if (name === null || name.trim().toLowerCase() !== "viewport") return;
        const contentAttr = node.byBase.get("content");
        const content = attrValue(contentAttr);
        if (content === null) return;
        const blockers = zoomBlockers(content);
        if (blockers.length > 0) {
          context.report({ offset: contentAttr.offset, message: `Viewport \`<meta>\` blocks zoom with \`${blockers.join(", ")}\`; let users zoom to at least 200%.` });
        }
      },
    };
  },
});
