/** @jsxImportSource @emotion/react */
export function Tip({ children }: { children: React.ReactNode }) {
  return <aside css={{ backgroundColor: "#fef3c7", padding: "var(--space-3)" }}>{children}</aside>;
}
