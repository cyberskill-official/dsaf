export function Example(props: any) {
  return (
    <a href="/help" onMouseOver={props.showTip} onMouseOut={props.hideTip}>Help</a>
  );
}
