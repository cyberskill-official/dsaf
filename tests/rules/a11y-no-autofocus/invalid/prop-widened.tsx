// expect: 1 (`||` turns the forwarded prop into a hard-coded default)
export const Search = ({ autoFocus }: { autoFocus?: boolean }) => <input aria-label="Search" autoFocus={autoFocus || true} />;
