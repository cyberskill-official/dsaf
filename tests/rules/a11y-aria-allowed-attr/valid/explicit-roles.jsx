export function Tabs({ active, items }) {
  return (
    <div role="tablist" aria-orientation="horizontal">
      {items.map((it) => (
        <button key={it.id} role="tab" aria-selected={active === it.id}>
          {it.label}
        </button>
      ))}
      <div role="checkbox" aria-checked="false" tabIndex={0}>Remember me</div>
    </div>
  );
}
