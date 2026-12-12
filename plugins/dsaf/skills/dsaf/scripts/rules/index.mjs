/** Built-in rules that use the rule interface (rule-api.mjs). Add one import and one array entry per rule file. */
import { registerRule } from "../rule-api.mjs";
import a11yNoDistractingElements from "./a11y-no-distracting-elements.mjs";
import namedColor from "./named-color.mjs";
import offScaleFontSize from "./off-scale-font-size.mjs";
import offScaleZIndex from "./off-scale-z-index.mjs";
import styleObjectColor from "./style-object-color.mjs";

export const BUILTIN_RULES = [a11yNoDistractingElements, namedColor, offScaleFontSize, offScaleZIndex, styleObjectColor];
for (const rule of BUILTIN_RULES) registerRule(rule);
