export function Card({ children }: { children: React.ReactNode }) {
  return <div className="rounded-md bg-surface p-4 text-text shadow-md">{children}</div>;
}
