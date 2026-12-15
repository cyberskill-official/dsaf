// expect: 1 (text inside a string literal is not a comment)
const note = "// eslint-disable-next-line jsx-a11y/click-events-have-key-events -- not a real comment at all";
export const A = ({ go }) => <div onClick={go} title={note}>A</div>;
