export function Example(props: any) {
  return (
    <nav aria-label="Primary">
      <a href="/" aria-current="page">Home</a>
      <button type="button" aria-expanded={props.open} aria-controls="menu">Menu</button>
    </nav>
  );
}
