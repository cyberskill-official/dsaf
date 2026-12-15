// expect: 1 (the block ends at eslint-enable; the element after it is reported)
/* eslint-disable jsx-a11y/click-events-have-key-events */
export const A = ({ go }) => <div onClick={go}>A</div>;
/* eslint-enable */
export const B = ({ go }) => <div onClick={go}>B</div>;
