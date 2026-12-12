/** Built-in rules that use the rule interface (rule-api.mjs). Add one import and one array entry per rule file. */
import { registerRule } from "../rule-api.mjs";
import a11yAreaAlt from "./a11y-area-alt.mjs";
import a11yAriaAllowedAttr from "./a11y-aria-allowed-attr.mjs";
import a11yAriaHiddenBody from "./a11y-aria-hidden-body.mjs";
import a11yHeadingHasContent from "./a11y-heading-has-content.mjs";
import a11yHtmlLangValid from "./a11y-html-lang-valid.mjs";
import a11yListitem from "./a11y-listitem.mjs";
import a11yMetaRefresh from "./a11y-meta-refresh.mjs";
import a11yMetaViewport from "./a11y-meta-viewport.mjs";
import a11yMouseEventsHaveKeyEvents from "./a11y-mouse-events-have-key-events.mjs";
import a11yNoDistractingElements from "./a11y-no-distracting-elements.mjs";
import a11yObjectAlt from "./a11y-object-alt.mjs";
import a11yRoleImgName from "./a11y-role-img-name.mjs";
import a11yTdHeadersAttr from "./a11y-td-headers-attr.mjs";
import namedColor from "./named-color.mjs";
import offScaleFontSize from "./off-scale-font-size.mjs";
import offScaleSpacing from "./off-scale-spacing.mjs";
import offScaleZIndex from "./off-scale-z-index.mjs";
import styleObjectColor from "./style-object-color.mjs";

export const BUILTIN_RULES = [
  a11yAreaAlt,
  a11yAriaAllowedAttr,
  a11yAriaHiddenBody,
  a11yHeadingHasContent,
  a11yHtmlLangValid,
  a11yListitem,
  a11yMetaRefresh,
  a11yMetaViewport,
  a11yMouseEventsHaveKeyEvents,
  a11yNoDistractingElements,
  a11yObjectAlt,
  a11yRoleImgName,
  a11yTdHeadersAttr,
  namedColor, offScaleFontSize, offScaleSpacing, offScaleZIndex, styleObjectColor];
for (const rule of BUILTIN_RULES) registerRule(rule);
