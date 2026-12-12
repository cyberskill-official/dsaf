export function Shell({ children }: { children: React.ReactNode }) {
  return <div className="grid grid-cols-[240px_1fr] min-h-[calc(100vh-4rem)]">{children}</div>;
}
