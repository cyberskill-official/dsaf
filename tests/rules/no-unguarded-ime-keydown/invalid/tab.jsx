export const S = ({ next }) => (
  <input aria-label="q" onKeyDown={(e) => { if (e.key === "Tab") next(); }} />
);
