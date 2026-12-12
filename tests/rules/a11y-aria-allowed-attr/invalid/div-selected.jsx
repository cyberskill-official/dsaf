export function Item({ selected, children }) {
  return <div aria-selected={selected}>{children}</div>;
}
