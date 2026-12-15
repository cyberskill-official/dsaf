import { getSize } from "./get-size";
export function Pill({ size = "md" }: { size?: string }) {
  return <span className="pill" style={{ height: getSize(size, "pill-height") }}>Pill</span>;
}
