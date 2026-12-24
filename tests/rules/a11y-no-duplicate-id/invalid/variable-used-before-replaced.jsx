export function Panel({ busy, failed, out }) {
  let row = <p id="row">a</p>;
  out.push(row);
  row = <p id="row">b</p>;
  return <div>{out}{row}</div>;
}
