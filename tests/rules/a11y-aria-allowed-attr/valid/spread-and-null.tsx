export function Cell(props: Record<string, unknown>) {
  return (
    <>
      <div {...props} aria-selected={true}>x</div>
      <span aria-checked={null}>y</span>
    </>
  );
}
