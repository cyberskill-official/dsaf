// expect: 2 (both imported values are empty strings)
import { EMPTY_LABEL, labels } from "../_lib/labels.js";
export const B = () => (
  <div>
    <button aria-label={EMPTY_LABEL} />
    <button aria-label={labels.blank} />
  </div>
);
