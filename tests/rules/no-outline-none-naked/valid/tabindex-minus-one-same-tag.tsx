// The skip-link target and the chart node are out of the tab order (literal tabIndex -1 on the same tag).
export function SkipNavContent(props: { id?: string }) {
  return <div id={props.id ?? "main"} tabIndex={-1} style={{ outline: 0 }} />;
}
export function ChartLine() {
  return (
    <svg viewBox="0 0 24 24">
      <line x1="4" y1="6" x2="20" y2="6" className="outline-none" tabIndex={-1} />
    </svg>
  );
}
