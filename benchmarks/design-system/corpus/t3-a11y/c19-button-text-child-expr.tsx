export function Example(props: any) {
  return (
    <button type="button" onClick={props.onSave}>{props.label}</button>
  );
}
