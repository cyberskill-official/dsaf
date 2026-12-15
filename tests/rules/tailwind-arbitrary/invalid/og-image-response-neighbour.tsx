// expect: 1 (only the page element outside the ImageResponse call is reported)
import { ImageResponse } from "next/og";
export const og = () => new ImageResponse(<div className="p-[48px]">Hello</div>);
export const Page = () => <div className="p-[13px]">Hello</div>;
