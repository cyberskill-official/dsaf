// expect: 1 (the const is an empty string, so the button has no name)
const CLOSE_LABEL = "";
export const B = () => <button aria-label={CLOSE_LABEL} />;
