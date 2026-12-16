export function InformativeImgAllowedAria() {
  return (
    <>
      <img src="/a.png" alt="Chart" aria-describedby="chart-note" />
      <p id="chart-note">Quarterly totals.</p>
    </>
  );
}
