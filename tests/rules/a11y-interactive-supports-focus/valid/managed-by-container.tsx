export const A = ({ a, items, onKey }) => (
  <ul role="listbox" tabIndex={0} aria-label="Items" aria-activedescendant={a} onKeyDown={onKey}>
    {items.map((x) => <li key={x} id={x} role="option" aria-selected={x === a}>{x}</li>)}
  </ul>
);
