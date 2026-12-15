// expect: 2 (a block eslint-disable does not waive Floor findings either)
/* eslint-disable jsx-a11y/click-events-have-key-events -- legacy grid, keyboard handled by the roving focus helper */
export const A = ({ go }) => <div onClick={go}>A</div>;
export const B = ({ go }) => <span onClick={go}>B</span>;
/* eslint-enable jsx-a11y/click-events-have-key-events */
