// expect: 1 (the prop role is unknown; the const role is judged)
const ROLE = "buton";
export const S = (props) => (
  <div>
    <div role={props.role}>A</div>
    <div role={ROLE}>B</div>
  </div>
);
