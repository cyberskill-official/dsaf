export function Panel({ busy, failed, out }) {
  let body: React.ReactNode = <p id="panel-body">Ready</p>;
  switch (busy) {
    case "a": body = <p id="panel-body">A</p>; break;
    default: { body = <p id="panel-body">B</p>; }
  }
  let foot;
  try { foot = <p id="panel-foot">{out()}</p>; } catch { foot = <p id="panel-foot">None</p>; }
  return <div>{body}{foot}</div>;
}
