export function Example(props: any) {
  return (
    <a href="/help" onMouseOver={props.showTip} onFocus={props.showTip} onMouseOut={props.hideTip} onBlur={props.hideTip}>Help</a>
  );
}
