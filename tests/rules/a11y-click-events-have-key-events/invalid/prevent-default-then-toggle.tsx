// expect: 1 (the handler also toggles, so a keyboard path is needed)
export const Row = ({ toggle }: { toggle: () => void }) => (
  <div
    onClick={(e) => {
      e.preventDefault();
      toggle();
    }}
  >
    Details
  </div>
);
