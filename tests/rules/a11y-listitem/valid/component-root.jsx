export function NavItem({ href, label }) {
  return (
    <li>
      <a href={href}>{label}</a>
    </li>
  );
}
export function Items({ items }) {
  return (
    <>
      {items.map((i) => (
        <li key={i}>{i}</li>
      ))}
    </>
  );
}
