// expect: 1 (no-static-element-interactions is a different check)
// eslint-disable-next-line jsx-a11y/no-static-element-interactions
export const A = ({ go }) => <div onClick={go}>A</div>;
