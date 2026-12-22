// expect: 2 - `group-focus-within` also matches while the button itself has focus; `focus:` next to `peer-focus:` is a removal of its own
export const Field = () => (
  <div className="group">
    <button type="button" className="group-focus-within:outline-none">Clear</button>
    <button type="button" className="peer-focus:outline-none focus:outline-none">Reset</button>
  </div>
);
