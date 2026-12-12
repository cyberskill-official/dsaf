export function Example(props: any) {
  return (
    <div role="button" tabIndex={0} onClick={props.onSelect} onKeyDown={props.onKey}>Select plan</div>
  );
}
