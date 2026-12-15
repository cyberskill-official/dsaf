// The team waived this line in ESLint with the rule that makes the same check, so DSAF lists it as waived.
export const Row = ({ onPick }) => (
  // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- pointer shortcut, Enter on the list handles it
  <div onClick={onPick}>Pick</div>
);
