export function Panel({ busy, failed, out }) {
  let head, foot;
  if (busy) {
    head = <p id="x">a</p>;
    foot = <p id="x">b</p>;
  }
  return <div>{head}{foot}</div>;
}
