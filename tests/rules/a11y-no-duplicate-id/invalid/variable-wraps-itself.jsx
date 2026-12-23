export function Panel({ busy, failed, out }) {
  let row = <p id="row">a</p>;
  if (busy) row = <div>{failed > 1 && row}<p id="row">b</p></div>;
  return row;
}
