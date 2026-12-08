export const S = ({ submit }: any) => (
  <input aria-label="q" onKeyDown={(e) => { if (e.key === "Enter") submit(); }} />
);
