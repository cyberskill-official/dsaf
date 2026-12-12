export function FloorMap({ label }) {
  return (
    <map name="floor">
      <area shape="rect" coords="0,0,80,80" href="/kitchen" aria-label="Kitchen" />
      <area shape="rect" coords="80,0,160,80" href="/hall" alt={label} />
    </map>
  );
}
