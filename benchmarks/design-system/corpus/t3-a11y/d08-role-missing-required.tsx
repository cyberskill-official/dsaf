export function Example(props: any) {
  return (
    <div role="checkbox" tabIndex={0} onKeyDown={props.onKey} onClick={props.onClick}>Subscribe</div>
  );
}
