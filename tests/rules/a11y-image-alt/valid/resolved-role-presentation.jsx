// Was reported before B7: the const says role="presentation", which makes the image decorative.
const DECORATIVE = "presentation";
export const I = () => <img src="/divider.png" role={DECORATIVE} />;
