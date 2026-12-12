export function Nav({ links }) {
  return (
    <nav>
      {links.map((l) => (
        <li key={l.href}>
          <a href={l.href}>{l.label}</a>
        </li>
      ))}
    </nav>
  );
}
