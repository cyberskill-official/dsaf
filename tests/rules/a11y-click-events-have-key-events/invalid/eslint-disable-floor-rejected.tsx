// expect: 1 (an eslint-disable naming the equivalent rule is a waiver like dsaf-ignore, and a Floor finding cannot be waived inline)
export const Row = ({ onPick }) => (
  // eslint-disable-next-line jsx-a11y/click-events-have-key-events -- pointer shortcut, Enter on the list handles it
  <div onClick={onPick}>Pick</div>
);
