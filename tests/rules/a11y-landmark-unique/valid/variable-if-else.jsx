export function Panel({ busy, failed, out }) {
  let nav;
  if (busy) nav = <nav><a href="/a">A</a></nav>;
  else nav = <nav><a href="/b">B</a></nav>;
  return <div>{nav}</div>;
}
