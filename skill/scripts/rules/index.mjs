/** Built-in rules that use the rule interface (rule-api.mjs). Add one import and one array entry per rule file. */
import { registerRule } from "../rule-api.mjs";
import a11yNoDistractingElements from "./a11y-no-distracting-elements.mjs";

export const BUILTIN_RULES = [a11yNoDistractingElements];
for (const rule of BUILTIN_RULES) registerRule(rule);
