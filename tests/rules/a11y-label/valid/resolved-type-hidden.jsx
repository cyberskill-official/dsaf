// Was reported before B7: the const says type="hidden", and a hidden input needs no label.
const FIELD_TYPE = "hidden";
export const F = () => <input type={FIELD_TYPE} name="csrf" value="t" />;
