export const S = ({ submit }: any) => (
  <input aria-label="q" onKeyUp={(e) => { if (e.key === "Enter") submit(); }} />
);
