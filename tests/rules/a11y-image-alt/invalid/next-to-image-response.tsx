// expect: 1 (only the ImageResponse markup is exempt; the page image next to it is rendered)
import { ImageResponse } from "next/og";
export const og = () => new ImageResponse(<img src="/bg.png" width={1200} height={630} />);
export const Hero = () => <img src="/hero.png" width={600} height={300} />;
