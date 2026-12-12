import { cn } from "./cn";

export function Status({ ok }: { ok: boolean }) {
  return <span className={cn("font-medium", ok ? "text-primary" : "text-[#b42318]")}>status</span>;
}
