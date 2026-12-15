// expect: 1 (the page element after the ImageResponse call is rendered in the browser and still reported)
import { ImageResponse } from "next/og";
export function og() {
  return new ImageResponse(<div style={{ color: "#123456" }}>Card</div>);
}
export const Page = () => <div style={{ color: "#654321" }}>Card</div>;
