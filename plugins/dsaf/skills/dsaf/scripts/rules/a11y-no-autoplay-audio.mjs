/** dsaf/a11y-no-autoplay-audio: an autoplaying `<audio>` needs a way to stop it (WCAG 1.4.2 Audio Control). */
import { attrIsTrue, attrValue, defineRule } from "../rule-api.mjs";

// A statically false expression (`autoPlay={false}`, `:autoplay="false"`) turns the boolean attribute off; static string attributes (`autoplay="false"`) still autoplay in HTML/Vue/Svelte.
function isStaticallyOff(attr) {
  if (!attr || attr.isDynamic || attr.kind === "boolean" || attr.kind === "string") return false;
  if (attr.staticVal === false || attr.staticVal === 0 || attr.staticType === "nullish") return true;
  const v = attrValue(attr);
  return v !== null && /^(?:false|0|)$/i.test(v.trim());
}

// Present and not statically off; a dynamic value counts as present, since it may be on.
const isOnOrUnknown = (attr) => Boolean(attr) && !isStaticallyOff(attr);

// `clip.mp3#t=2,4` or `#t=0,.5`: a media fragment that caps playback at 3 seconds or less (WCAG 1.4.2 applies above 3 s).
function isShortFragment(url) {
  const m = /#t=(?:npt:)?(\d*\.?\d*),((?:\d+\.?\d*|\.\d+))$/.exec(String(url || "").trim());
  if (m === null) return false;
  const start = Number(m[1] || 0);
  const end = Number(m[2]);
  return end > start && end - start <= 3;
}

export default defineRule({
  meta: {
    id: "dsaf/a11y-no-autoplay-audio",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Autoplaying <audio> without controls or muted.",
    help: "Remove autoplay from <audio>, add the native controls attribute so users can pause or mute it, or start it muted.",
    basis: "wcag-failure",
    standards: [{ spec: "WCAG 2.2", sc: "1.4.2", level: "A" }],
    rationale: "Audio that starts on load and plays for more than 3 seconds with no way to pause it or set its volume talks over screen readers and cannot be silenced.",
    fixable: false,
    maturity: "experimental",
    since: "2026.12.6",
    domains: ["jsx", "html"],
    personaGroup: "motion-media",
  },
  create(context) {
    return {
      element(node) {
        if (node.tag !== "audio" || !node.isNative || node.hasSpread) return;
        const { byBase } = node;
        const autoplay = byBase.get("autoplay");
        // A dynamic autoplay value is not judged: only a present or statically true attribute is.
        if (!autoplay || (autoplay.isDynamic && !attrIsTrue(autoplay)) || isStaticallyOff(autoplay)) return;
        if (isOnOrUnknown(byBase.get("controls")) || isOnOrUnknown(byBase.get("muted"))) return;
        const isLooping = isOnOrUnknown(byBase.get("loop"));
        const rawSrcAttrs = [];
        if (byBase.get("src")) rawSrcAttrs.push(byBase.get("src"));
        for (const ch of node.children || []) {
          if (ch.isNative && ch.tag === "source" && ch.byBase.get("src")) rawSrcAttrs.push(ch.byBase.get("src"));
        }
        let hasUnknownSrc = false;
        const known = [];
        for (const sa of rawSrcAttrs) {
          const val = attrValue(sa);
          if (val === null) {
            hasUnknownSrc = true;
          } else if (val !== "") {
            known.push(val);
          }
        }
        if (!isLooping && !hasUnknownSrc && known.length > 0 && known.every(isShortFragment)) return;
        context.report({ node, message: "Autoplaying `<audio>` has no `controls` to pause it and is not `muted`; add `controls` or remove `autoplay`." });
      },
    };
  },
});
