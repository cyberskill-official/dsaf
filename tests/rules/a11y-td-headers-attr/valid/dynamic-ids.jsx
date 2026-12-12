export function Grid({ cols, rows }) {
  return (
    <table>
      <thead>
        <tr>{cols.map((c) => <th key={c} id={`col-${c}`}>{c}</th>)}</tr>
      </thead>
      <tbody>
        <tr>
          <th id="row-1">Row</th>
          <td headers="col-a row-1">1</td>
        </tr>
      </tbody>
    </table>
  );
}
