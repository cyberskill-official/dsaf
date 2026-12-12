/**
 * Built-in rules that use the rule interface (rule-api.mjs). Register a rule file with ONE line:
 *   export { default as <camelCaseFileName> } from "./<file-name>.mjs";
 * Rules register in the code-unit order of those export names (the order of a module namespace), which is the order
 * their handlers run in a scan. Catalog entries, routing, personas and evaluated-rule lists derive from each rule's
 * `meta` (rule-registry.mjs, docs/writing-a-rule.md).
 */
import { registerRule } from "../rule-api.mjs";
import * as registered from "./index.mjs";

export { default as a11yAreaAlt } from "./a11y-area-alt.mjs";
export { default as a11yAriaAllowedAttr } from "./a11y-aria-allowed-attr.mjs";
export { default as a11yAriaHiddenBody } from "./a11y-aria-hidden-body.mjs";
export { default as a11yHeadingHasContent } from "./a11y-heading-has-content.mjs";
export { default as a11yHtmlLangValid } from "./a11y-html-lang-valid.mjs";
export { default as a11yListitem } from "./a11y-listitem.mjs";
export { default as a11yMetaRefresh } from "./a11y-meta-refresh.mjs";
export { default as a11yMetaViewport } from "./a11y-meta-viewport.mjs";
export { default as a11yMouseEventsHaveKeyEvents } from "./a11y-mouse-events-have-key-events.mjs";
export { default as a11yNoAutoplayAudio } from "./a11y-no-autoplay-audio.mjs";
export { default as a11yNoDistractingElements } from "./a11y-no-distracting-elements.mjs";
export { default as a11yObjectAlt } from "./a11y-object-alt.mjs";
export { default as a11yRoleImgName } from "./a11y-role-img-name.mjs";
export { default as a11yTdHeadersAttr } from "./a11y-td-headers-attr.mjs";
export { default as namedColor } from "./named-color.mjs";
export { default as offScaleFontSize } from "./off-scale-font-size.mjs";
export { default as offScaleRadius } from "./off-scale-radius.mjs";
export { default as offScaleSpacing } from "./off-scale-spacing.mjs";
export { default as offScaleZIndex } from "./off-scale-z-index.mjs";
export { default as styleObjectColor } from "./style-object-color.mjs";

// The module's own namespace lists the re-exported rules, sorted by export name. Reflect.ownKeys reads names only
// (Object.keys would read BUILTIN_RULES itself, which is still being defined).
export const BUILTIN_RULES = Reflect.ownKeys(registered)
  .filter((name) => typeof name === "string" && name !== "BUILTIN_RULES")
  .map((name) => registered[name]);
for (const rule of BUILTIN_RULES) registerRule(rule);
