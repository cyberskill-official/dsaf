export function Example(props: any) {
  return (
    <div>
      <div tabIndex={-1} id="panel">Panel</div>
      <button type="button" tabIndex={0}>Skip</button>
    </div>
  );
}
