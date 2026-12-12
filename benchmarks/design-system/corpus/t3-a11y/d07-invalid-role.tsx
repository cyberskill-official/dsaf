export function Example(props: any) {
  return (
    <div role="buton" tabIndex={0} onKeyDown={props.onKey} onClick={props.onClick}>Go</div>
  );
}
