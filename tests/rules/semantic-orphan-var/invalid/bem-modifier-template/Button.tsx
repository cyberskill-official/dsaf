// `Button--color-${color}` is a BEM modifier class, not a custom property built at runtime.
export function Button({ color = "primary" }: { color?: string }) {
  return <button className={`Button Button--color-${color}`}>Go</button>;
}
