export const S = ({ close }: any) => (
  <input aria-label="q" onKeyDown={(e) => { if (e.key === "Escape") close(); }} />
);
