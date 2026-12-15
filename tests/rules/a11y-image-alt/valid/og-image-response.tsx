// Markup handed to `new ImageResponse(...)` (satori) is rasterised to a PNG, never rendered as DOM.
import { ImageResponse } from "next/og";
export async function GET() {
  return new ImageResponse(
    (
      <div style={{ display: "flex", width: 1200, height: 630 }}>
        <img src="https://example.com/bg.png" width={1200} height={630} />
      </div>
    ),
    { width: 1200, height: 630 },
  );
}
