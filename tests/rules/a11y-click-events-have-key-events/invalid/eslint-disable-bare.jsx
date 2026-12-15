// expect: 1 (a bare eslint-disable names no rule, so it waives nothing in DSAF)
// eslint-disable-next-line
export const A = ({ go }) => <div onClick={go}>A</div>;
