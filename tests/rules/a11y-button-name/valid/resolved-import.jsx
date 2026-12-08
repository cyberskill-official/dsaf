// Named import of an `export const` object from a relative module (one hop): labels.close is "Close".
import { labels } from "../_lib/labels.js";
export const B = () => <button aria-label={labels.close} />;
