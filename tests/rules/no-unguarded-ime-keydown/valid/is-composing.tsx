export const S = ({ submit }: any) => (
  <input aria-label="q" onKeyDown={(e) => { if (e.nativeEvent.isComposing) return; if (e.key === "Enter") submit(); }} />
);
