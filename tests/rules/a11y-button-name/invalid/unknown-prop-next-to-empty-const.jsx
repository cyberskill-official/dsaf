// expect: 1 (only the const is judged; the prop on the first button is unknown and stays unreported)
const NO_LABEL = "";
export const B = (props) => (
  <div>
    <button aria-label={props.label} />
    <button aria-label={NO_LABEL} />
  </div>
);
