export function Sketch({ onPaint }) {
  return <canvas width={300} height={200} onClick={onPaint} />;
}
