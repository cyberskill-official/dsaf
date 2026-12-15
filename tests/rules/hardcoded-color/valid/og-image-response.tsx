// The markup handed to `new ImageResponse(...)` is rasterised to a PNG by satori; it cannot read design tokens.
import { ImageResponse } from "next/og";
export async function GET() {
  return new ImageResponse(
    <div style={{ display: "flex", background: "#0b1021", color: "#f5f5f5" }}>Launch week</div>,
    { width: 1200, height: 630 },
  );
}
