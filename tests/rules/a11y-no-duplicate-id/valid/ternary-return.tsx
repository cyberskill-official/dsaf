export const A = ({ a, b }) => a ? <p id="x">1</p> : b ? <p id="x">2</p> : <p id="x">3</p>;
export const B = ({ a }) => { if (a) return <p id="y">1</p>; return <p id="y">2</p>; };
