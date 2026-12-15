// Tailwind classes inside `new ImageResponse(...)` are read by satori, not by the page's theme.
import { ImageResponse } from "next/og";
export function GET() {
  return new ImageResponse(<div tw="flex" className="p-[48px] text-[64px] bg-[#111111]">Hello</div>);
}
