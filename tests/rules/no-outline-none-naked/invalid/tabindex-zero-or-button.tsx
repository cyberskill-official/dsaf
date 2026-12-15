// expect: 2
// tabIndex 0 puts the element in the tab order, and a button is focusable whatever its tabindex says here.
export function Box() {
  return <div tabIndex={0} style={{ outline: 0 }} />;
}
export function Go() {
  return <button className="outline-none">Go</button>;
}
