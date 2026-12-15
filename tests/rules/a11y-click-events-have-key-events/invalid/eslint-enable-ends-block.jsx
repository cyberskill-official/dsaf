// expect: 2 (a block disable never waives a Floor finding, and the element after eslint-enable is outside the block anyway)
/* eslint-disable jsx-a11y/click-events-have-key-events */
export const A = ({ go }) => <div onClick={go}>A</div>;
/* eslint-enable */
export const B = ({ go }) => <div onClick={go}>B</div>;
