export const S = ({ submit }: any) => (
  <input aria-label="q" onKeyDown={(e) => { if (e.keyCode === 229) return; if (e.key === "Enter") submit(); }} />
);
