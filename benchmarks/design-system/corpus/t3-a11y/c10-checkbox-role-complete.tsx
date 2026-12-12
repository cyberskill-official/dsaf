export function Example(props: any) {
  return (
    <div role="checkbox" aria-checked={props.checked} tabIndex={0} onKeyDown={props.onKey} onClick={props.onClick}>Subscribe</div>
  );
}
