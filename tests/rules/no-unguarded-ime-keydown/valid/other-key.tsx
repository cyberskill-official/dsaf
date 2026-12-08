export const S = ({ next }: any) => (
  <input aria-label="q" onKeyDown={(e) => { if (e.key === "ArrowDown") next(); }} />
);
