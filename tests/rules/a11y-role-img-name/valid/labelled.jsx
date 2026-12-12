export function Trend({ label }) {
  return (
    <>
      <div role="img" aria-label="Revenue up 4% this week" className="sparkline" />
      <div role="img" aria-labelledby="trend-caption" className="sparkline" />
      <span role="img" aria-label={label}>🎉</span>
    </>
  );
}
