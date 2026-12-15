// The name starts with a parameter, so the prefix comes from each call site: getSize(size, "pill-height").
export function getSize(size: string, prefix = "size") {
  return `var(--${prefix}-${size})`;
}
