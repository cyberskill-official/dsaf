// The role may be "presentation" at runtime: unknown, so a missing alt is not reported.
export const I = ({ role }) => <img src="/divider.png" role={role} />;
