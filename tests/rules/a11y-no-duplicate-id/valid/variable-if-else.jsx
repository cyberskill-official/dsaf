export function Panel({ busy, failed, out }) {
  let content = null;
  if (busy) {
    content = <p id="panel-body">Loading</p>;
  } else if (failed) {
    // the content of an error
    content = (
      <div role="alert"><p id="panel-body">Your content did not load</p></div>
    );
  } else content = <p id="panel-body">Ready</p>;
  return <div>{content}</div>;
}
