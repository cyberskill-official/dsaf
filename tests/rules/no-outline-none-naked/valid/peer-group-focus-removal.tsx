// While the peer or the group has focus this element does not, so its own focus ring is not what these classes remove.
export const Field = () => (
  <div className="group" tabIndex={0}>
    <input aria-label="Name" className="peer" />
    <button type="button" className="peer-focus:outline-none group-focus-visible/row:outline-none in-focus:outline-hidden">Clear</button>
  </div>
);
