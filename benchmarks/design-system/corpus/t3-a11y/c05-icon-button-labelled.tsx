export function Example(props: any) {
  return (
    <button type="button" aria-label="Close dialog" onClick={props.onClose}>
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 2l12 12" /></svg>
    </button>
  );
}
