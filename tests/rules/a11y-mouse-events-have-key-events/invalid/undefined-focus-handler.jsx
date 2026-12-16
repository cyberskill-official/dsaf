// expect: 1
export function Card({ onHover }) {
  return <div onMouseOver={onHover} onFocus={undefined}>Hover</div>;
}
