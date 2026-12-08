// expect: 2
export const B = ({ a, b }) => (
  <section>
    <div onClick={a}>A</div>
    <span onClick={b}>B</span>
  </section>
);
