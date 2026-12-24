// expect: 1
export const A = ({ a, items, onKey }) => (
  <div>
    <ul role="listbox" tabIndex={0} aria-label="One" aria-activedescendant={a} onKeyDown={onKey} />
    <ul role="listbox" aria-label="Two">{items.map((x) => <li key={x} role="option" aria-selected={x === a}>{x}</li>)}</ul>
  </div>
);
